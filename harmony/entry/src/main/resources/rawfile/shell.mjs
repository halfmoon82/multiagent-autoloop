// 鸿蒙原生 Stage 顶层壳前端（零 innerHTML，全程 createElement + textContent，零自建语音麦克风）：
// 承载 >=600vp DMG 同款多控制台保活标签栏、<600vp 顶栏控制台快切胶囊、三合一新增绑定、下载内容弹窗与独立「设备与偏好」面板。

const SIX_DIGIT_RE = /^\d{6}$/;
const BARE_TOKEN_RE = /^[0-9a-f]{64}$/i;

export function isValidHarmonyBindInput(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value) return false;
  if (BARE_TOKEN_RE.test(value)) return true;
  if (value.startsWith('autoloop://bind')) {
    try {
      const parsed = new URL(value);
      const token = (parsed.searchParams.get('token') || '').trim();
      return parsed.protocol === 'autoloop:' && parsed.hostname === 'bind' && BARE_TOKEN_RE.test(token);
    } catch {
      return false;
    }
  }
  try {
    const webUrl = new URL(value);
    return /^#bind=[0-9a-f]{64}$/i.test(webUrl.hash) && !webUrl.username && !webUrl.password;
  } catch {
    return false;
  }
}

export function isValidSixDigitPin(raw) {
  return SIX_DIGIT_RE.test(String(raw ?? '').replace(/[\s-]+/g, ''));
}

export function formatSelfClassificationText(status) {
  if (status === 'approved') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：已生效';
  if (status === 'pending') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：审核中（生效前每日通知受系统频控限制）';
  return '平台标识：harmony · 华为「工作事项提醒」自分类权益：未配置（未获批前每日通知受系统频控限制）';
}

export function formatRouteBadgeText(routeState) {
  if (routeState === 'p2p') return '点对点直连';
  if (routeState === 'relay') return '官方中转在线';
  if (routeState === 'custom-domain') return '自有域名直连';
  return '控制台离线';
}

export function createHarmonyShellController({ bridge }) {
  if (!bridge) throw new TypeError('createHarmonyShellController 需要原生壳桥接对象');
  return {
    syncFoldMode(widthVp) {
      return Number(widthVp) < 600 ? 'outer' : 'inner';
    },
    getShellState: () => (typeof bridge.getShellState === 'function' ? bridge.getShellState() : null),
    setShellOverlayExpanded: expanded => bridge.setShellOverlayExpanded?.(Boolean(expanded)),
    authenticateBiometric: () => bridge.authenticateBiometric(),
    async bindByCode({ bindCode, deviceName = '', consoleName = '' } = {}) {
      const clean = String(bindCode ?? '').trim();
      if (!isValidHarmonyBindInput(clean)) {
        throw new Error('绑定码格式无效，请在目标控制台重新生成完整备用绑定码或二维码');
      }
      return bridge.bindConsole({ bindCode: clean, deviceName: deviceName.trim(), consoleName: consoleName.trim() });
    },
    discoverWifiConsoles: () => bridge.discoverWifiConsoles(),
    async bindByWifiPin({ pairCode, deviceName = '', host = '', tcpPort = 0, consoleName = '' } = {}) {
      const cleanPin = String(pairCode ?? '').replace(/[\s-]+/g, '');
      if (!isValidSixDigitPin(cleanPin)) {
        throw new Error('请输入电脑屏幕上的 6 位数字对位码');
      }
      return bridge.pairWifiSixDigit({ pairCode: cleanPin, deviceName: deviceName.trim(), host, tcpPort, consoleName: String(consoleName ?? '').trim() });
    },
    scanQrCode: () => bridge.scanQrCode(),
    pickQrFromGallery: () => bridge.pickQrFromGallery(),
    switchConsole: consoleId => bridge.switchTab(consoleId),
    retryOfflineConsole: consoleId => bridge.retryTab(consoleId),
    unbindConsole: consoleId => bridge.revokeConsole(consoleId),
    listDownloads: consoleId => bridge.listDownloads(consoleId, { includeFiles: true }),
    checkHarmonyUpdate: consoleId => bridge.checkHarmonyUpdate(consoleId),
    getDevicePreferences: () => bridge.getDevicePreferences(),
    setDevicePreferences: prefs => bridge.setDevicePreferences(prefs),
  };
}

// ArkWeb 的 registerJavaScriptProxy 在页面加载之后才把桥注入 window（真机实测）；
// 脚本执行那一刻读不到就 return 会让整页按钮永远没有事件，所以必须等桥就绪再挂载。
const BRIDGE_WAIT_STEP_MS = 50;
const BRIDGE_WAIT_MAX_MS = 15000;

function mountWhenBridgeReady(waitedMs = 0) {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  if (window.nomotoHarmonyShell) { mountHarmonyShellDom(); return; }
  if (waitedMs >= BRIDGE_WAIT_MAX_MS) {
    const status = document.getElementById('bind-status') || document.getElementById('unlock-status');
    if (status) status.textContent = '原生桥未就绪，请退出并重新打开 NoMoTo；若反复出现请反馈。';
    return;
  }
  setTimeout(() => mountWhenBridgeReady(waitedMs + BRIDGE_WAIT_STEP_MS), BRIDGE_WAIT_STEP_MS);
}

function mountHarmonyShellDom() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const bridge = window.nomotoHarmonyShell;
  if (!bridge) return;
  const ctrl = createHarmonyShellController({ bridge });
  const $ = id => document.getElementById(id);

  let showBindOverlay = false;
  let discoveredWifiHost = { host: '', tcpPort: 0, consoleName: '' };

  const applyFold = () => {
    const mode = ctrl.syncFoldMode(window.innerWidth || 800);
    document.documentElement.dataset.foldMode = mode;
  };
  applyFold();
  window.addEventListener('resize', applyFold);

  function renderShellState() {
    const state = ctrl.getShellState();
    if (!state) return;
    const tabs = Array.isArray(state.tabs) ? state.tabs : [];
    const activeTab = tabs.find(t => t.consoleId === state.activeConsoleId) || null;

    const viewLocked = $('view-locked');
    const viewBind = $('view-bind-console');
    const hostSlot = $('arkweb-host-slot');
    if (viewLocked) viewLocked.hidden = Boolean(state.unlocked);
    const shouldShowBind = state.unlocked && (tabs.length === 0 || showBindOverlay);
    if (viewBind) viewBind.hidden = !shouldShowBind;
    if (hostSlot) hostSlot.hidden = !state.unlocked || shouldShowBind || !activeTab;
    syncOverlayExpansion();

    const capsule = $('outer-console-capsule');
    const capsuleLabel = $('outer-console-label');
    if (capsule) capsule.hidden = tabs.length === 0;
    if (capsuleLabel) capsuleLabel.textContent = activeTab ? activeTab.title : '未绑定控制台';

    const routeBadge = $('active-route-badge');
    if (routeBadge) {
      routeBadge.hidden = !activeTab;
      if (activeTab) routeBadge.textContent = formatRouteBadgeText(activeTab.routeState);
    }

    const offlineBanner = $('offline-banner');
    const offlineText = $('offline-banner-text');
    if (offlineBanner) {
      offlineBanner.hidden = !activeTab || !activeTab.offline;
      if (activeTab?.offline && offlineText) {
        offlineText.textContent = `${activeTab.offlineReason || '当前控制台离线'}（其他在线控制台标签不受影响）`;
      }
    }

    const tabsList = $('tabs-list');
    if (tabsList) {
      tabsList.replaceChildren();
      for (const tab of tabs) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `ctab${tab.consoleId === state.activeConsoleId ? ' active' : ''}`;
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(tab.consoleId === state.activeConsoleId));
        btn.textContent = tab.title;
        btn.addEventListener('click', () => {
          showBindOverlay = false;
          ctrl.switchConsole(tab.consoleId);
          renderShellState();
        });
        tabsList.appendChild(btn);
      }
    }

    const boundBox = $('bound-consoles-box');
    const consoleList = $('console-list');
    if (boundBox) boundBox.hidden = tabs.length === 0;
    if (consoleList) {
      consoleList.replaceChildren();
      for (const tab of tabs) {
        const row = document.createElement('div');
        row.className = 'toggle-row';
        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'btn-sm';
        openBtn.textContent = `打开 ${tab.title}`;
        openBtn.addEventListener('click', () => {
          showBindOverlay = false;
          ctrl.switchConsole(tab.consoleId);
          renderShellState();
        });
        const revokeBtn = document.createElement('button');
        revokeBtn.type = 'button';
        revokeBtn.className = 'btn-sm';
        revokeBtn.textContent = '解绑';
        revokeBtn.addEventListener('click', async () => {
          await ctrl.unbindConsole(tab.consoleId);
          renderShellState();
        });
        row.append(openBtn, revokeBtn);
        consoleList.appendChild(row);
      }
    }

    if (state.pendingBindUri && $('input-bind-code')) {
      $('input-bind-code').value = state.pendingBindUri;
      showBindOverlay = true;
    }
  }

  $('btn-unlock-biometric')?.addEventListener('click', async () => {
    const statusEl = $('unlock-status');
    try {
      const res = await ctrl.authenticateBiometric();
      if (statusEl) statusEl.textContent = res?.ok ? '' : '生物识别未通过，请重试';
      renderShellState();
    } catch (err) {
      if (statusEl) statusEl.textContent = err?.message || '生物识别暂不可用';
    }
  });

  $('btn-go-bind')?.addEventListener('click', () => {
    showBindOverlay = !showBindOverlay;
    renderShellState();
  });

  $('outer-console-capsule')?.addEventListener('click', () => {
    const state = ctrl.getShellState();
    const tabs = state?.tabs || [];
    if (tabs.length <= 1) {
      showBindOverlay = true;
    } else {
      const idx = tabs.findIndex(t => t.consoleId === state.activeConsoleId);
      const next = tabs[(idx + 1) % tabs.length];
      if (next) ctrl.switchConsole(next.consoleId);
    }
    renderShellState();
  });

  $('btn-retry-tab')?.addEventListener('click', async () => {
    const activeId = bridge.getActiveConsoleId?.() || '';
    if (!activeId) return;
    await ctrl.retryOfflineConsole(activeId);
    renderShellState();
  });

  $('btn-wifi-discover')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      const found = await ctrl.discoverWifiConsoles();
      discoveredWifiHost = { host: found?.host || '', tcpPort: Number(found?.tcpPort || 0), consoleName: String(found?.consoleName || '') };
      if (bindStatus) bindStatus.textContent = `已发现同 Wi-Fi 控制台 ${found?.consoleName || discoveredWifiHost.host}，请输入 6 位对位码`;
    } catch (err) {
      if (bindStatus) bindStatus.textContent = err?.message || '未发现已开启配对窗口的同 Wi-Fi 控制台';
    }
  });

  $('btn-wifi-bind')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      await ctrl.bindByWifiPin({
        pairCode: $('input-wifi-pin')?.value || '',
        deviceName: $('input-device-name')?.value || 'HUAWEI Pura X Max',
        host: discoveredWifiHost.host,
        tcpPort: discoveredWifiHost.tcpPort,
        consoleName: ($('input-console-alias')?.value || '').trim() || discoveredWifiHost.consoleName,
      });
      showBindOverlay = false;
      if (bindStatus) bindStatus.textContent = '同 Wi-Fi 6 位码绑定成功';
      renderShellState();
    } catch (err) {
      if (bindStatus) bindStatus.textContent = err?.message || '6 位码绑定失败';
    }
  });

  $('btn-paste-bind')?.addEventListener('click', async () => {
    try {
      const clip = await navigator.clipboard?.readText?.();
      if (clip && $('input-bind-code')) $('input-bind-code').value = clip.trim();
    } catch { /* 剪贴板不可读时保持手动粘贴 */ }
  });

  $('btn-scan-qr')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    const scanned = await ctrl.scanQrCode();
    if (scanned?.ok && scanned.bindCode && $('input-bind-code')) {
      $('input-bind-code').value = scanned.bindCode;
      if (bindStatus) bindStatus.textContent = '已识别绑定二维码';
    } else if (bindStatus) {
      bindStatus.textContent = `扫码未成功：${scanned?.error || '未识别到有效绑定码'}`;
    }
  });

  $('btn-pick-qr')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    const picked = await ctrl.pickQrFromGallery();
    if (picked?.ok && picked.bindCode && $('input-bind-code')) {
      $('input-bind-code').value = picked.bindCode;
      if (bindStatus) bindStatus.textContent = '已从图片识别绑定二维码';
    } else if (bindStatus) {
      bindStatus.textContent = `识码未成功：${picked?.error || '未识别到有效绑定码'}`;
    }
  });

  $('bind-form')?.addEventListener('submit', async ev => {
    ev.preventDefault();
    const bindStatus = $('bind-status');
    try {
      await ctrl.bindByCode({
        bindCode: $('input-bind-code')?.value || '',
        deviceName: $('input-device-name')?.value || 'HUAWEI Pura X Max',
        consoleName: $('input-console-alias')?.value || '',
      });
      showBindOverlay = false;
      if (bindStatus) bindStatus.textContent = '绑定成功';
      renderShellState();
    } catch (err) {
      if (bindStatus) bindStatus.textContent = err?.message || '绑定失败';
    }
  });

  const downloadsPopup = $('downloads-popup');
  const prefsPanel = $('device-prefs-panel');
  function syncOverlayExpansion() {
    const anyPopupOpen = Boolean((downloadsPopup && !downloadsPopup.hidden) || (prefsPanel && !prefsPanel.hidden));
    ctrl.setShellOverlayExpanded(showBindOverlay || anyPopupOpen);
  }
  $('btn-downloads')?.addEventListener('click', async () => {
    if (!downloadsPopup) return;
    downloadsPopup.hidden = !downloadsPopup.hidden;
    syncOverlayExpansion();
    if (!downloadsPopup.hidden) {
      const listEl = $('downloads-list');
      const activeId = bridge.getActiveConsoleId?.() || '';
      if (!listEl) return;
      listEl.replaceChildren();
      if (!activeId) {
        const empty = document.createElement('p');
        empty.className = 'subtle';
        empty.textContent = '请先绑定并打开控制台以查看产物与下载包';
        listEl.appendChild(empty);
        return;
      }
      try {
        const data = await ctrl.listDownloads(activeId);
        const files = Array.isArray(data?.files) ? data.files : (Array.isArray(data?.artifacts) ? data.artifacts : []);
        if (files.length === 0) {
          const empty = document.createElement('p');
          empty.className = 'subtle';
          empty.textContent = '暂无可下载产物';
          listEl.appendChild(empty);
        } else {
          for (const item of files) {
            const row = document.createElement('div');
            row.className = 'subtle';
            row.textContent = String(item?.path || item?.name || '');
            listEl.appendChild(row);
          }
        }
      } catch {
        const errEl = document.createElement('p');
        errEl.className = 'subtle';
        errEl.textContent = '读取下载列表失败';
        listEl.appendChild(errEl);
      }
    }
  });
  $('btn-downloads-close')?.addEventListener('click', () => {
    if (downloadsPopup) downloadsPopup.hidden = true;
    syncOverlayExpansion();
  });

  $('btn-device-prefs')?.addEventListener('click', async () => {
    if (!prefsPanel) return;
    prefsPanel.hidden = !prefsPanel.hidden;
    syncOverlayExpansion();
    if (!prefsPanel.hidden) {
      try {
        const prefs = await ctrl.getDevicePreferences();
        if ($('chk-biometric') && typeof prefs?.biometricEnabled === 'boolean') {
          $('chk-biometric').checked = prefs.biometricEnabled;
        }
        if ($('harmony-push-classification')) {
          $('harmony-push-classification').textContent = formatSelfClassificationText(prefs?.harmonySelfClassification);
        }
      } catch { /* ignore */ }
    }
  });
  $('btn-prefs-close')?.addEventListener('click', () => {
    if (prefsPanel) prefsPanel.hidden = true;
    syncOverlayExpansion();
  });
  $('chk-biometric')?.addEventListener('change', async ev => {
    await ctrl.setDevicePreferences({ biometricEnabled: Boolean(ev.target?.checked) });
  });
  $('sel-font-scale')?.addEventListener('change', async ev => {
    await ctrl.setDevicePreferences({ fontScale: Number(ev.target?.value || 1) });
  });
  $('btn-harmony-check-update')?.addEventListener('click', async () => {
    const statusEl = $('harmony-update-status');
    if (!statusEl) return;
    try {
      const res = await ctrl.checkHarmonyUpdate(bridge.getActiveConsoleId?.() || '');
      statusEl.textContent = res?.message || '当前为个人内部分发构建';
    } catch {
      statusEl.textContent = '当前为个人内部分发构建（暂未连接在线控制台或未发布公开 harmony-v 版本）';
    }
  });

  window.addEventListener('nomoto:bind-uri', ev => {
    if (ev?.detail && $('input-bind-code')) {
      $('input-bind-code').value = String(ev.detail);
      showBindOverlay = true;
      renderShellState();
    }
  });

  renderShellState();

  // 原生侧状态（恢复控制台、偏好、标签离线等）变化不会主动通知壳页面，只在用户点页面按钮时才重绘，
  // 真机上表现为「状态已解锁却仍显示解锁页」。这里定期比对状态签名，变化才重绘。
  let lastStateSig = '';
  const syncShellState = () => {
    try {
      const sig = JSON.stringify(ctrl.getShellState());
      if (sig !== lastStateSig) { lastStateSig = sig; renderShellState(); }
    } catch { /* 桥暂不可用时下一轮再试 */ }
  };
  if (typeof window.setInterval === 'function') window.setInterval(syncShellState, 800);
}

mountWhenBridgeReady();
