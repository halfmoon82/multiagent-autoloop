// 鸿蒙原生 Stage 顶层壳前端（零 innerHTML，全程 createElement + textContent，零自建语音麦克风）：
// 承载 >=600vp DMG 同款多控制台保活标签栏、<600vp 顶栏控制台快切胶囊、三合一新增绑定、下载内容弹窗与独立「设备与偏好」面板。

const SIX_DIGIT_RE = /^\d{6}$/;
const BARE_TOKEN_RE = /^[0-9a-f]{64}$/i;

export function isValidHarmonyBindInput(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (/[\s\\\x00-\x1f\x7f]/.test(value)) return false;
  if (!value.startsWith('autoloop://bind?')) {
    try {
      if (typeof URL === 'function') {
        const url = new URL(value);
        const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
        return /^#bind=[0-9a-f]{64}$/i.test(url.hash)
          && value === `${url.origin}/mobile/${url.hash}`
          && (url.protocol === 'https:' || (local && url.protocol === 'http:'));
      }
      // ArkWeb may lack URL; accept only the server's canonical origin/mobile/#bind payload.
      const custom = /^(https?):\/\/([a-z0-9._-]+|\[[0-9a-f:]+\])(?::([0-9]{1,5}))?\/mobile\/#bind=([0-9a-f]{64})$/i.exec(value);
      return Boolean(custom && (!custom[3] || Number(custom[3]) <= 65535)
        && (custom[1].toLowerCase() === 'https' || ['localhost', '127.0.0.1', '[::1]'].includes(custom[2].toLowerCase())));
    } catch { return false; }
  }
  if (value.includes('#')) return false;
  try {
    const fields = new Map();
    for (const item of value.slice('autoloop://bind?'.length).split('&')) {
      const split = item.indexOf('=');
      if (split < 1) return false;
      const key = decodeURIComponent(item.slice(0, split));
      if (!['route', 'peer', 'fp', 'token'].includes(key) || fields.has(key)) return false;
      fields.set(key, decodeURIComponent(item.slice(split + 1)));
    }
    return fields.size === 4 && /^https:\/\/[a-z0-9.-]+(?::[0-9]{1,5})?\/?$/i.test(fields.get('route'))
      && /^[A-Za-z0-9._:-]{1,128}$/.test(fields.get('peer') || '')
      && /^[A-Za-z0-9._:-]{1,128}$/.test(fields.get('fp') || '')
      && BARE_TOKEN_RE.test(fields.get('token') || '');
  } catch { return false; }
}

export function isValidSixDigitPin(raw) {
  return SIX_DIGIT_RE.test(String(raw ?? '').replace(/[\s-]+/g, ''));
}

export function formatSelfClassificationText(status) {
  if (status === 'approved') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：已生效';
  if (status === 'pending') return '平台标识：harmony · 华为「工作事项提醒」自分类权益：审核中（生效前每日通知受系统频控限制）';
  return '平台标识：harmony · 华为「工作事项提醒」自分类权益：未配置（未获批前每日通知受系统频控限制）';
}

export function formatNotificationPermissionPill(enabled) {
  if (enabled === true) return { text: '通知：已开启', permission: 'granted' };
  if (enabled === false) return { text: '通知：未开启', permission: 'denied' };
  return { text: '通知：待核实', permission: 'unknown' };
}

export function formatRouteBadgeText(routeState) {
  if (routeState === 'p2p') return '点对点直连';
  if (routeState === 'relay') return '官方中转在线';
  if (routeState === 'custom-domain') return '自有域名直连';
  return '控制台离线';
}


const IMAGE_MIME_BY_EXT = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export function artifactFileKind(fileOrPath) {
  const name = String(typeof fileOrPath === 'object' ? (fileOrPath?.path || fileOrPath?.name || '') : (fileOrPath || '')).toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot >= 0 ? name.slice(dot) : '';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (Object.prototype.hasOwnProperty.call(IMAGE_MIME_BY_EXT, ext)) return 'image';
  if (ext === '.md' || ext === '.markdown') return 'text';
  if (ext === '.pdf') return 'pdf';
  if (['.mp4', '.webm', '.mov', '.m4v'].includes(ext)) return 'video';
  return 'binary';
}

export function formatArtifactSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 ? v.toFixed(0) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`;
}

// 壳 WebView（resource://rawfile/shell.html）未注册 nomoto scheme handler，
// HTML 产物统一经原生桥读取后用 srcdoc 渲染，并注入与 sendPreviewHtml 等价的 CSP 限制外连。
export const ARTIFACT_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
export function buildArtifactPreviewSrcdoc(html) {
  const source = String(html ?? '');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${ARTIFACT_PREVIEW_CSP}">`;
  if (/<head\b[^>]*>/i.test(source)) return source.replace(/<head\b[^>]*>/i, tag => `${tag}${cspMeta}`);
  if (/<html\b[^>]*>/i.test(source)) return source.replace(/<html\b[^>]*>/i, tag => `${tag}<head>${cspMeta}</head>`);
  return `${cspMeta}${source}`;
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
    downloadArtifact: (consoleId, sessionId, relPath) => bridge.downloadArtifact(consoleId, { sessionId, path: relPath }),
    readArtifactPreview: (consoleId, sessionId, relPath) => bridge.readArtifactPreview(consoleId, { sessionId, path: relPath }),
    checkHarmonyUpdate: consoleId => bridge.checkHarmonyUpdate(consoleId),
    getDevicePreferences: () => bridge.getDevicePreferences(),
    setDevicePreferences: prefs => bridge.setDevicePreferences(prefs),
    getNotificationPermission: () => (typeof bridge.getNotificationPermission === 'function'
      ? bridge.getNotificationPermission()
      : Promise.resolve({ ok: false, enabled: null })),
    requestNotificationPermission: () => (typeof bridge.requestNotificationPermission === 'function'
      ? bridge.requestNotificationPermission()
      : Promise.resolve({ ok: false, enabled: null })),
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

export function mountHarmonyShellDom() {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const bridge = window.nomotoHarmonyShell;
  if (!bridge) return;
  const ctrl = createHarmonyShellController({ bridge });
  const $ = id => document.getElementById(id);

  let showBindOverlay = false;
  let discoveredWifiHost = { host: '', tcpPort: 0, consoleName: '' };
  let lastPendingBindUri = '';
  let notificationEnabled = null;
  let notificationBusy = false;

  function setBindMode(remote) {
    const wifi = $('bind-wifi');
    const form = $('bind-form');
    const wifiTab = $('bind-mode-wifi');
    const remoteTab = $('bind-mode-remote');
    if (wifi) wifi.hidden = remote;
    if (form) form.hidden = !remote;
    wifiTab?.setAttribute('aria-selected', String(!remote));
    remoteTab?.setAttribute('aria-selected', String(remote));
    wifiTab?.classList.toggle('active', !remote);
    remoteTab?.classList.toggle('active', remote);
  }
  $('bind-mode-wifi')?.addEventListener('click', () => setBindMode(false));
  $('bind-mode-remote')?.addEventListener('click', () => setBindMode(true));

  function renderNotificationPill() {
    if (typeof document === 'undefined') return;
    const pill = $('btn-notify-perm');
    if (!pill) return;
    const view = formatNotificationPermissionPill(notificationEnabled);
    if (pill.textContent !== view.text) pill.textContent = view.text;
    if (pill.dataset.permission !== view.permission) pill.dataset.permission = view.permission;
    pill.disabled = notificationBusy;
  }

  async function refreshNotificationPermission() {
    try {
      const res = await ctrl.getNotificationPermission();
      if (res && typeof res.enabled === 'boolean') {
        notificationEnabled = res.enabled;
      }
    } catch { /* 桥不可用时保持待核实 */ }
    renderNotificationPill();
  }

  renderNotificationPill();
  refreshNotificationPermission();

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
      // DOM 固化：按 consoleId 复用已有按钮，只更新变化属性，避免 800ms 状态同步打断按压/焦点
      const existing = new Map(Array.from(tabsList.children).map(el => [el.dataset.consoleId, el]));
      const keep = new Set();
      for (const tab of tabs) {
        keep.add(tab.consoleId);
        let btn = existing.get(tab.consoleId);
        if (!btn) {
          btn = document.createElement('button');
          btn.type = 'button';
          btn.dataset.consoleId = tab.consoleId;
          btn.setAttribute('role', 'tab');
          btn.addEventListener('click', () => {
            showBindOverlay = false;
            ctrl.switchConsole(tab.consoleId);
            renderShellState();
          });
        }
        const cls = `ctab${tab.consoleId === state.activeConsoleId ? ' active' : ''}`;
        if (btn.className !== cls) btn.className = cls;
        const selected = String(tab.consoleId === state.activeConsoleId);
        if (btn.getAttribute('aria-selected') !== selected) btn.setAttribute('aria-selected', selected);
        if (btn.textContent !== tab.title) btn.textContent = tab.title;
        tabsList.appendChild(btn);
      }
      for (const [id, el] of existing) { if (!keep.has(id)) el.remove(); }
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

    const bindInput = $('input-bind-code');
    if (state.pendingBindUri && state.pendingBindUri !== lastPendingBindUri && bindInput && document.activeElement !== bindInput) {
      // 正在输入/编辑绑定码时不覆盖用户草稿
      bindInput.value = state.pendingBindUri;
      lastPendingBindUri = state.pendingBindUri;
      showBindOverlay = true;
      setBindMode(true);
    }
  }

  $('btn-unlock-biometric')?.addEventListener('click', async () => {
    const statusEl = $('unlock-status');
    try {
      const res = await ctrl.authenticateBiometric();
      if (statusEl) statusEl.textContent = res?.ok ? '' : '生物识别未通过，请重试';
      if (res?.ok) refreshNotificationPermission();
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

  $('btn-notify-perm')?.addEventListener('click', async () => {
    if (notificationBusy) return;
    notificationBusy = true;
    renderNotificationPill();
    try {
      const res = await ctrl.requestNotificationPermission();
      if (res && typeof res.enabled === 'boolean') notificationEnabled = res.enabled;
    } catch {
      notificationEnabled = false;
    } finally {
      notificationBusy = false;
      renderNotificationPill();
    }
  });

  $('btn-retry-tab')?.addEventListener('click', async () => {
    const activeId = bridge.getActiveConsoleId?.() || '';
    if (!activeId) return;
    await ctrl.retryOfflineConsole(activeId);
    renderShellState();
  });

  $('btn-wifi-bind')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      if (!isValidSixDigitPin($('input-wifi-pin')?.value || '')) throw new Error('请输入电脑屏幕上的 6 位数字对位码');
      if (!discoveredWifiHost.host || !discoveredWifiHost.tcpPort) {
        if (bindStatus) bindStatus.textContent = '正在查找同一 Wi-Fi 的控制台…';
        const found = await ctrl.discoverWifiConsoles();
        discoveredWifiHost = { host: found?.host || '', tcpPort: Number(found?.tcpPort || 0), consoleName: String(found?.consoleName || '') };
        if (!discoveredWifiHost.host || !discoveredWifiHost.tcpPort) throw new Error('未发现已开启配对的控制台');
      }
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
      discoveredWifiHost = { host: '', tcpPort: 0, consoleName: '' };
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
  const previewPanel = $('artifact-preview-panel');
  let previewTarget = null;
  function syncOverlayExpansion() {
    const anyPopupOpen = Boolean(
      (downloadsPopup && !downloadsPopup.hidden)
      || (prefsPanel && !prefsPanel.hidden)
      || (previewPanel && !previewPanel.hidden),
    );
    ctrl.setShellOverlayExpanded(showBindOverlay || anyPopupOpen);
  }
  function showPreviewStatus(text, isError = false) {
    const statusEl = $('artifact-preview-status');
    if (!statusEl) return;
    statusEl.hidden = !text;
    statusEl.textContent = text || '';
    statusEl.classList.toggle('err', Boolean(isError));
  }
  async function downloadArtifactItem(item, statusEl, button) {
    const activeId = bridge.getActiveConsoleId?.() || '';
    if (!activeId) return;
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在下载…';
    try {
      const res = await ctrl.downloadArtifact(activeId, String(item?.sessionId || ''), String(item?.path || ''));
      if (statusEl) statusEl.textContent = res?.cancelled ? '已取消保存' : (res?.ok ? `已保存：${res.fileName || item?.name || ''}` : `下载失败：${res?.error || '请重试'}`);
    } catch (err) {
      if (statusEl) statusEl.textContent = `下载失败：${err?.message || '请重试'}`;
    } finally {
      if (button) button.disabled = false;
    }
  }
  async function previewArtifactItem(item) {
    const activeId = bridge.getActiveConsoleId?.() || '';
    if (!previewPanel || !activeId) return;
    previewTarget = item;
    const titleEl = $('artifact-preview-title');
    const frame = $('artifact-preview-frame');
    const img = $('artifact-preview-image');
    const pre = $('artifact-preview-text');
    if (titleEl) titleEl.textContent = String(item?.name || item?.path || '产物预览');
    if (frame) { frame.hidden = true; frame.removeAttribute('src'); frame.srcdoc = ''; }
    if (img) { img.hidden = true; img.removeAttribute('src'); }
    if (pre) { pre.hidden = true; pre.textContent = ''; }
    previewPanel.hidden = false;
    syncOverlayExpansion();
    showPreviewStatus('正在加载预览…');
    try {
      const res = await ctrl.readArtifactPreview(activeId, String(item?.sessionId || ''), String(item?.path || ''));
      if (!res?.ok) throw new Error(res?.error || '无法读取预览');
      if (res.kind === 'image' && img) {
        img.src = `data:${res.mimeType || 'image/png'};base64,${res.content}`;
        img.hidden = false;
      } else if (res.kind === 'video' && img) {
        // 视频在 ArkWeb 中用原生 video 标签播放；复用 img 槽位不安全，改为提示下载或用 iframe
        if (frame) {
          frame.src = `data:${res.mimeType || 'video/mp4'};base64,${res.content}`;
          frame.hidden = false;
        }
      } else if (res.kind === 'html' && frame) {
        frame.srcdoc = buildArtifactPreviewSrcdoc(res.content);
        frame.hidden = false;
      } else if (res.kind === 'pdf') {
        showPreviewStatus('PDF 请点右上角「下载此文件」保存后查看');
      } else if (pre) {
        pre.textContent = String(res.content ?? '');
        pre.hidden = false;
      }
      showPreviewStatus('');
    } catch (err) {
      showPreviewStatus(`预览失败：${err?.message || '可重试或下载查看'}`, true);
    }
  }
  async function renderDownloadsList() {
    const listEl = $('downloads-list');
    const activeId = bridge.getActiveConsoleId?.() || '';
    if (!listEl) return;
    const prevScrollTop = listEl.scrollTop;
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
        return;
      }
      for (const item of files) {
        const row = document.createElement('div');
        row.className = 'dl-item';
        const nameEl = document.createElement('div');
        nameEl.className = 'dl-item-name';
        nameEl.textContent = String(item?.name || String(item?.path || '').split('/').pop() || '未命名产物');
        const metaEl = document.createElement('div');
        metaEl.className = 'subtle';
        const parts = [String(item?.path || ''), item?.task ? String(item.task) : '', item?.size ? formatArtifactSize(item.size) : ''].filter(Boolean);
        metaEl.textContent = parts.join(' · ');
        const actions = document.createElement('div');
        actions.className = 'dl-item-actions';
        const statusEl = document.createElement('span');
        statusEl.className = 'dl-item-status';
        if (artifactFileKind(item) !== 'binary' && artifactFileKind(item) !== 'video') {
          const previewBtn = document.createElement('button');
          previewBtn.type = 'button';
          previewBtn.className = 'btn-sm';
          previewBtn.textContent = '预览';
          previewBtn.addEventListener('click', () => previewArtifactItem(item));
          actions.appendChild(previewBtn);
        }
        const dlBtn = document.createElement('button');
        dlBtn.type = 'button';
        dlBtn.className = 'btn-sm primary';
        dlBtn.textContent = '下载';
        dlBtn.addEventListener('click', () => downloadArtifactItem(item, statusEl, dlBtn));
        actions.append(dlBtn, statusEl);
        row.append(nameEl, metaEl, actions);
        listEl.appendChild(row);
      }
    } catch {
      const errEl = document.createElement('p');
      errEl.className = 'subtle';
      errEl.textContent = '读取下载列表失败';
      listEl.appendChild(errEl);
    }
    listEl.scrollTop = prevScrollTop;
  }
  $('btn-downloads')?.addEventListener('click', async () => {
    if (!downloadsPopup) return;
    downloadsPopup.hidden = !downloadsPopup.hidden;
    if (!downloadsPopup.hidden && previewPanel) previewPanel.hidden = true;
    syncOverlayExpansion();
    if (!downloadsPopup.hidden) await renderDownloadsList();
  });
  $('btn-downloads-close')?.addEventListener('click', () => {
    if (downloadsPopup) downloadsPopup.hidden = true;
    syncOverlayExpansion();
  });
  $('btn-artifact-preview-close')?.addEventListener('click', () => {
    if (previewPanel) previewPanel.hidden = true;
    syncOverlayExpansion();
  });
  $('btn-artifact-preview-download')?.addEventListener('click', () => {
    if (previewTarget) downloadArtifactItem(previewTarget, $('artifact-preview-status'), $('btn-artifact-preview-download'));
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
      setBindMode(true);
      renderShellState();
    }
  });

  renderShellState();

  // 原生侧状态（恢复控制台、偏好、标签离线等）变化不会主动通知壳页面，只在用户点页面按钮时才重绘，
  // 真机上表现为「状态已解锁却仍显示解锁页」。这里定期比对状态签名，变化才重绘。
  let lastStateSig = '';
  let notifyPollTick = 0;
  const syncShellState = () => {
    try {
      const sig = JSON.stringify(ctrl.getShellState());
      if (sig !== lastStateSig) { lastStateSig = sig; renderShellState(); }
      notifyPollTick += 1;
      if (notifyPollTick % 4 === 0) refreshNotificationPermission();
    } catch { /* 桥暂不可用时下一轮再试 */ }
  };
  if (typeof window.setInterval === 'function') window.setInterval(syncShellState, 800);
}

mountWhenBridgeReady();
