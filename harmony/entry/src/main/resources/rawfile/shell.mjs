// 鸿蒙原生 Stage 顶层壳前端（零 innerHTML，全程 createElement + textContent，零自建语音麦克风）：
// 承载多控制台下拉、三合一新增绑定、下载内容弹窗与独立「设备与偏好」面板。

const SIX_DIGIT_RE = /^\d{6}$/;
const BARE_TOKEN_RE = /^[0-9a-f]{64}$/i;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function isSafeBindOrigin(raw, { allowTrailingSlash = false } = {}) {
  if (typeof raw !== 'string' || !raw || /[\s\\\x00-\x1f\x7f]/.test(raw)) return false;
  const normalized = allowTrailingSlash && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (typeof URL === 'function') {
    try {
      const url = new URL(normalized);
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/') return false;
      if (url.port && (Number(url.port) < 1 || Number(url.port) > 65535)) return false;
      if (normalized !== url.origin) return false;
      const local = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
      return url.protocol === 'https:' || (local && url.protocol === 'http:');
    } catch {
      return false;
    }
  }
  // ArkWeb 可能缺少全局 URL；仅接受规范 origin（https 或本机回环 http，端口 1..65535）。
  const match = /^(https?):\/\/([a-z0-9._-]+|\[[0-9a-f:]+\])(?::([0-9]{1,5}))?$/i.exec(normalized);
  if (!match) return false;
  if (match[3] !== undefined) {
    const port = Number(match[3]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  }
  const scheme = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  if (host.startsWith('.') || host.endsWith('.') || host.includes('..')) return false;
  return scheme === 'https' || (scheme === 'http' && LOOPBACK_HOSTS.has(host));
}

function sanitizeBindError(err, fallback) {
  const raw = typeof err === 'string' ? err : String(err?.message || '');
  const text = raw.trim();
  if (!text) return fallback;
  if (/autoloop:\/\/bind|#bind=|[0-9a-f]{64}/i.test(text)) {
    const cleaned = text
      .replace(/autoloop:\/\/bind\S*/gi, '[绑定码已隐藏]')
      .replace(/https?:\/\/\S*#bind=[0-9a-f]{64}\S*/gi, '[绑定码已隐藏]')
      .replace(/[0-9a-f]{64}/gi, '[令牌已隐藏]')
      .trim();
    return cleaned || fallback;
  }
  return text;
}

function formatQrUnavailableError(code, fallback) {
  if (code === 'SCAN_KIT_UNAVAILABLE') return '当前设备相机或扫码能力不可用';
  if (code === 'PHOTO_PICKER_UNAVAILABLE') return '当前设备相册或图片识码能力不可用';
  if (code === 'PICK_CANCELLED') return '已取消选择图片';
  return sanitizeBindError(code, fallback);
}

export function unbindConfirmStep(currentArmedId, clickedId) {
  if (currentArmedId === clickedId) return { armedId: null, confirmed: true };
  return { armedId: clickedId, confirmed: false };
}

export function isValidHarmonyBindInput(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (!value || /[\s\\\x00-\x1f\x7f]/.test(value)) return false;
  if (!value.startsWith('autoloop://bind?')) {
    const marker = '/mobile/#bind=';
    const idx = value.indexOf(marker);
    if (idx < 1) return false;
    const originPart = value.slice(0, idx);
    const tokenPart = value.slice(idx + marker.length);
    return BARE_TOKEN_RE.test(tokenPart) && isSafeBindOrigin(originPart);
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
    return fields.size === 4
      && isSafeBindOrigin(fields.get('route'), { allowTrailingSlash: true })
      && /^[A-Za-z0-9._:-]{1,128}$/.test(fields.get('peer') || '')
      && /^[A-Za-z0-9._:-]{1,128}$/.test(fields.get('fp') || '')
      && BARE_TOKEN_RE.test(fields.get('token') || '');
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

export function formatNotificationPermissionPill(enabled) {
  if (enabled === true) return { text: '通知', permission: 'granted' };
  if (enabled === false) return { text: '通知', permission: 'denied' };
  return { text: '通知', permission: 'unknown' };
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

export function formatDownloadProgressView(event) {
  if (!event || typeof event !== 'object') return null;
  const phase = ['downloading', 'saving', 'done', 'error'].includes(event.phase) ? event.phase : 'downloading';
  const loadedBytes = Math.max(0, Number(event.loadedBytes) || 0);
  const totalBytes = Math.max(0, Number(event.totalBytes) || 0);
  const rawPercent = phase === 'done'
    ? 100
    : (Number.isFinite(Number(event.percent)) ? Number(event.percent) : (totalBytes > 0 ? Math.floor((loadedBytes * 100) / totalBytes) : 0));
  const percent = Math.max(0, Math.min(100, Math.round(rawPercent)));
  const fileName = String(event.fileName || String(event.path || '').split('/').pop() || '未命名产物');
  const cancelled = event.error === 'SAVE_ARTIFACT_CANCELLED';
  let title = '正在下载到「下载」目录';
  let meta = totalBytes > 0
    ? `${percent}% · ${formatArtifactSize(loadedBytes)} / ${formatArtifactSize(totalBytes)}`
    : `${percent}% · ${formatArtifactSize(loadedBytes)}`;
  let hint = '完成后自动存入系统「下载」';
  if (phase === 'saving') {
    title = '正在写入系统「下载」目录…';
    hint = '正在保存到系统「下载」';
  } else if (phase === 'done') {
    title = '已保存到下载';
    meta = totalBytes > 0 ? `100% · ${formatArtifactSize(totalBytes)}` : '100% · 已完成';
    hint = event.savedPath ? '可直接打开、分享或在系统「下载」查看' : '可在系统「下载」查看或直接分享';
  } else if (phase === 'error') {
    title = cancelled ? '已取消保存' : '下载失败';
    meta = cancelled ? '保存权限已取消，点击重试继续保存' : String(event.error || '下载失败，请重试');
    hint = '支持重试，不阻塞当前页面';
  }
  const savedPath = String(event.savedPath || '');
  const canOpen = phase === 'done' && savedPath.startsWith('file://');
  if (phase === 'done') {
    hint = canOpen ? '可直接打开、分享或在系统「下载」查看' : '可在系统「下载」查看或直接分享';
  }
  return {
    phase,
    percent,
    fileName,
    title,
    meta,
    hint,
    savedPath,
    canOpen,
    canShare: phase === 'done',
    canRetry: phase === 'error',
    canClose: phase === 'done' || phase === 'error',
    consoleId: String(event.consoleId || ''),
    sessionId: String(event.sessionId || ''),
    path: String(event.path || ''),
  };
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

export function harmonyShellScreen(state) {
  if (!state || state.startupReady === false) return 'loading';
  if (state.startupGuideNeeded) return 'guide';
  if (!state.unlocked) return 'locked';
  return 'main';
}

export function createHarmonyShellController({ bridge }) {
  if (!bridge) throw new TypeError('createHarmonyShellController 需要原生壳桥接对象');
  return {
    syncFoldMode(widthVp) {
      return Number(widthVp) < 600 ? 'outer' : 'inner';
    },
    getShellState: () => (typeof bridge.getShellState === 'function' ? bridge.getShellState() : null),
    acknowledgeAddConsole: () => bridge.acknowledgeAddConsole?.(),
    acknowledgeSettings: () => bridge.acknowledgeSettings?.(),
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
    openArtifact: (uri, fileName, mimeType = '') => (typeof bridge.openArtifact === 'function'
      ? bridge.openArtifact(mimeType ? { uri, fileName, mimeType } : { uri, fileName })
      : Promise.resolve({ ok: false, opened: false, error: 'OPEN_ARTIFACT_UNAVAILABLE' })),
    shareArtifact: (consoleId, sessionId, relPath) => (typeof bridge.shareArtifact === 'function'
      ? bridge.shareArtifact(consoleId, { sessionId, path: relPath })
      : Promise.resolve({ ok: false, shared: false, error: '当前版本不支持分享' })),
    readArtifactPreview: (consoleId, sessionId, relPath) => bridge.readArtifactPreview(consoleId, { sessionId, path: relPath }),
    getLatestDownloadProgress: () => (typeof bridge.getLatestDownloadProgress === 'function'
      ? bridge.getLatestDownloadProgress()
      : null),
    clearDownloadProgress: () => bridge.clearDownloadProgress?.(),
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
  let lastPendingBindUri = '';
  let notificationEnabled = null;
  let notificationBusy = false;
  let consoleOptionsSig = '';
  let lastNativeProgressSig = null;
  let pendingUnbindId = null;
  let unbindConfirmTimer = null;
  const clearUnbindConfirm = () => {
    if (unbindConfirmTimer) clearTimeout(unbindConfirmTimer);
    unbindConfirmTimer = null;
  };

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

  function rememberPendingBindUri() {
    const pending = ctrl.getShellState()?.pendingBindUri;
    if (pending) lastPendingBindUri = String(pending);
  }

  function renderNotificationPill() {
    if (typeof document === 'undefined') return;
    const pill = $('btn-notify-perm');
    if (!pill) return;
    const view = formatNotificationPermissionPill(notificationEnabled);
    if (pill.textContent !== view.text) pill.textContent = view.text;
    if (pill.dataset.permission !== view.permission) pill.dataset.permission = view.permission;
    const title = view.permission === 'granted' ? '通知已开启' : view.permission === 'denied' ? '通知未开启' : '通知待核实';
    pill.setAttribute('aria-label', title);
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

    const bindInput = $('input-bind-code');
    if (state.pendingBindUri && state.pendingBindUri !== lastPendingBindUri && bindInput && document.activeElement !== bindInput) {
      // 正在输入/编辑绑定码时不覆盖用户草稿
      bindInput.value = state.pendingBindUri;
      lastPendingBindUri = state.pendingBindUri;
      showBindOverlay = true;
      setBindMode(true);
    }

    const screen = harmonyShellScreen(state);
    if (screen === 'main' && state.pendingAddConsole) {
      showBindOverlay = true;
      ctrl.acknowledgeAddConsole();
    }
    if (screen === 'main' && state.pendingSettings) {
      ctrl.acknowledgeSettings();
      if (prefsPanel?.hidden) $('btn-device-prefs')?.click();
    }
    const viewLoading = $('view-startup-loading');
    const viewGuide = $('view-startup-guide');
    const viewLocked = $('view-locked');
    const viewBind = $('view-bind-console');
    const hostSlot = $('arkweb-host-slot');
    if (viewLoading) viewLoading.hidden = screen !== 'loading';
    if (viewGuide) viewGuide.hidden = screen !== 'guide';
    if (viewLocked) viewLocked.hidden = screen !== 'locked';
    const shouldShowBind = screen === 'main' && (tabs.length === 0 || showBindOverlay);
    if (viewBind) viewBind.hidden = !shouldShowBind;
    if (hostSlot) hostSlot.hidden = screen !== 'main' || shouldShowBind || !activeTab;
    if (screen !== 'main') {
      if (prefsPanel) prefsPanel.hidden = true;
      if (downloadsPopup) downloadsPopup.hidden = true;
      if (previewPanel) previewPanel.hidden = true;
    }
    if (screen !== 'locked') {
      const lockStatus = $('unlock-status');
      if (lockStatus && screen !== 'loading') lockStatus.textContent = '';
    }
    syncOverlayExpansion();

    const consoleSelect = $('shell-console-select');
    if (consoleSelect && document.activeElement !== consoleSelect) {
      const optionsSig = JSON.stringify(tabs.map(tab => [tab.consoleId, tab.title]));
      if (optionsSig !== consoleOptionsSig) {
        const options = [newOption('', '控制台'), ...tabs.map(tab => newOption(tab.consoleId, tab.title)), newOption('+', '＋ 添加控制台')];
        consoleSelect.replaceChildren(...options);
        consoleOptionsSig = optionsSig;
      }
      consoleSelect.value = showBindOverlay ? '' : state.activeConsoleId || '';
    }
    const tabbar = $('tabbar');
    if (tabbar) tabbar.hidden = screen !== 'main' || Boolean(activeTab && !showBindOverlay && !state.shellOverlayExpanded);
    if (Object.prototype.hasOwnProperty.call(state, 'downloadProgress')) {
      const nextProgressSig = JSON.stringify(state.downloadProgress ?? null);
      if (nextProgressSig !== lastNativeProgressSig) {
        lastNativeProgressSig = nextProgressSig;
        renderDownloadProgress(state.downloadProgress);
      }
    }

    const offlineBanner = $('offline-banner');
    const offlineText = $('offline-banner-text');
    if (offlineBanner) {
      offlineBanner.hidden = screen !== 'main' || !activeTab || !activeTab.offline;
      if (activeTab?.offline && offlineText) {
        // 离线计时统一（PRD R1）：原生侧满约 15 秒才置 offline；按原因写手机网络不通或控制台没有回应。
        offlineText.textContent = globalThis.navigator?.onLine === false
          ? '手机网络不通：请检查 Wi-Fi 或移动数据，恢复后自动刷新'
          : `控制台没有回应：${activeTab.title || '当前控制台'} 已 15 秒无响应，可能休眠、断电或断网（其他在线控制台标签不受影响）`;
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
        const armed = pendingUnbindId === tab.consoleId;
        revokeBtn.dataset.confirm = armed ? '1' : '';
        revokeBtn.textContent = armed ? '确认解绑？' : '解绑';
        revokeBtn.addEventListener('click', async () => {
          const step = unbindConfirmStep(pendingUnbindId, tab.consoleId);
          clearUnbindConfirm();
          pendingUnbindId = step.armedId;
          if (!step.confirmed) {
            unbindConfirmTimer = setTimeout(() => {
              pendingUnbindId = null;
              unbindConfirmTimer = null;
              renderShellState();
            }, 4000);
            renderShellState();
            return;
          }
          try { await ctrl.unbindConsole(tab.consoleId); } catch { /* 撤销失败保留列表供重试 */ }
          renderShellState();
        });
        row.append(openBtn, revokeBtn);
        consoleList.appendChild(row);
      }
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

  function newOption(value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }

  function showConsolePicker() {
    showBindOverlay = true;
    renderShellState();
  }

  $('shell-console-select')?.addEventListener('change', event => {
    const id = event.target.value;
    if (id === '+') showConsolePicker();
    else if (id && ctrl.getShellState()?.tabs?.some(tab => tab.consoleId === id)) {
      showBindOverlay = false;
      ctrl.switchConsole(id);
      renderShellState();
    }
  });

  window.addEventListener('nomoto:topbar-action', event => {
    if (event.detail === 'add-console') showConsolePicker();
    if (event.detail === 'downloads') $('btn-downloads')?.click();
    if (event.detail === 'settings') $('btn-device-prefs')?.click();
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

  $('btn-switch-tab')?.addEventListener('click', showConsolePicker);

  $('btn-wifi-bind')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      if (!isValidSixDigitPin($('input-wifi-pin')?.value || '')) {
        throw new Error('请输入电脑屏幕上的 6 位数字对位码');
      }
      if (bindStatus) bindStatus.textContent = '正在查找同一 Wi-Fi 的控制台…';
      const found = await ctrl.discoverWifiConsoles();
      const host = found?.host || '';
      const tcpPort = Number(found?.tcpPort || 0);
      const consoleName = String(found?.consoleName || '');
      if (!host || !tcpPort) {
        throw new Error('未发现已开启配对的控制台');
      }
      await ctrl.bindByWifiPin({
        pairCode: $('input-wifi-pin')?.value || '',
        deviceName: $('input-device-name')?.value || 'HUAWEI Pura X Max',
        host,
        tcpPort,
        consoleName: ($('input-console-alias')?.value || '').trim() || consoleName,
      });
      if ($('input-wifi-pin')) $('input-wifi-pin').value = '';
      showBindOverlay = false;
      if (bindStatus) bindStatus.textContent = '同 Wi-Fi 6 位码绑定成功';
      renderShellState();
    } catch (err) {
      if (bindStatus) bindStatus.textContent = sanitizeBindError(err, '6 位码绑定失败');
    }
  });

  $('btn-paste-bind')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      const clip = await navigator.clipboard?.readText?.();
      const text = typeof clip === 'string' ? clip.trim() : '';
      if (text && $('input-bind-code')) {
        $('input-bind-code').value = text;
        rememberPendingBindUri();
        if (bindStatus) bindStatus.textContent = '已粘贴绑定码，点连接完成绑定';
      } else if (bindStatus) {
        bindStatus.textContent = '剪贴板为空，请先复制绑定码';
      }
    } catch {
      if (bindStatus) bindStatus.textContent = '剪贴板暂不可读，请长按输入框手动粘贴';
    }
  });

  $('btn-scan-qr')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      const scanned = await ctrl.scanQrCode();
      if (scanned?.ok && scanned.bindCode && $('input-bind-code')) {
        $('input-bind-code').value = scanned.bindCode;
        rememberPendingBindUri();
        setBindMode(true);
        if (bindStatus) bindStatus.textContent = '已识别绑定二维码';
      } else if (bindStatus) {
        bindStatus.textContent = `扫码未成功：${formatQrUnavailableError(scanned?.error, '未识别到有效绑定码')}`;
      }
    } catch (err) {
      if (bindStatus) bindStatus.textContent = `扫码未成功：${sanitizeBindError(err, '扫码能力不可用')}`;
    }
  });

  $('btn-pick-qr')?.addEventListener('click', async () => {
    const bindStatus = $('bind-status');
    try {
      const picked = await ctrl.pickQrFromGallery();
      if (picked?.ok && picked.bindCode && $('input-bind-code')) {
        $('input-bind-code').value = picked.bindCode;
        rememberPendingBindUri();
        setBindMode(true);
        if (bindStatus) bindStatus.textContent = '已从图片识别绑定二维码';
      } else if (bindStatus) {
        const reason = formatQrUnavailableError(picked?.error, '未识别到有效绑定码');
        bindStatus.textContent = picked?.error === 'PICK_CANCELLED' ? reason : `识码未成功：${reason}`;
      }
    } catch (err) {
      if (bindStatus) bindStatus.textContent = `识码未成功：${sanitizeBindError(err, '选图识码能力不可用')}`;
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
      if ($('input-bind-code')) $('input-bind-code').value = '';
      showBindOverlay = false;
      if (bindStatus) bindStatus.textContent = '绑定成功';
      renderShellState();
    } catch (err) {
      if (bindStatus) bindStatus.textContent = sanitizeBindError(err, '绑定失败');
    }
  });

  const downloadsPopup = $('downloads-popup');
  const prefsPanel = $('device-prefs-panel');
  const previewPanel = $('artifact-preview-panel');
  const progressDock = $('download-progress-dock');
  let previewTarget = null;
  let activeDownloadEvent = null;
  function renderDownloadProgress(event) {
    activeDownloadEvent = event || null;
    if (!progressDock) return;
    const view = formatDownloadProgressView(event);
    if (!view) {
      progressDock.hidden = true;
      progressDock.dataset.phase = 'idle';
      return;
    }
    progressDock.hidden = false;
    progressDock.dataset.phase = view.phase;
    const titleEl = $('download-progress-title');
    const nameEl = $('download-progress-name');
    const metaEl = $('download-progress-meta');
    const hintEl = $('download-progress-hint');
    const barEl = $('download-progress-bar');
    const fillEl = $('download-progress-fill');
    const openBtn = $('btn-download-progress-open');
    const shareBtn = $('btn-download-progress-share');
    const retryBtn = $('btn-download-progress-retry');
    const closeBtn = $('btn-download-progress-close');
    if (titleEl) titleEl.textContent = view.title;
    if (nameEl) nameEl.textContent = view.fileName;
    if (metaEl) metaEl.textContent = view.meta;
    if (hintEl) hintEl.textContent = view.hint;
    if (barEl) barEl.setAttribute('aria-valuenow', String(view.percent));
    if (fillEl) fillEl.style.width = `${view.percent}%`;
    if (openBtn) openBtn.hidden = !view.canOpen;
    if (shareBtn) shareBtn.hidden = !view.canShare;
    if (retryBtn) retryBtn.hidden = !view.canRetry;
    if (closeBtn) closeBtn.hidden = !view.canClose;
  }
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
    const activeId = String(item?.consoleId || bridge.getActiveConsoleId?.() || '');
    const sessionId = String(item?.sessionId || '');
    const relPath = String(item?.path || '');
    const fileName = String(item?.name || relPath.split('/').pop() || '未命名产物');
    if (!activeId) return;
    if (button) button.disabled = true;
    if (statusEl) statusEl.textContent = '正在下载到「下载」…';
    renderDownloadProgress({
      consoleId: activeId,
      sessionId,
      path: relPath,
      fileName,
      loadedBytes: 0,
      totalBytes: Number(item?.size) || 0,
      percent: 0,
      phase: 'downloading',
    });
    try {
      const res = await ctrl.downloadArtifact(activeId, sessionId, relPath);
      if (statusEl) statusEl.textContent = res?.cancelled ? '已取消保存' : (res?.ok ? `已保存到下载：${res.fileName || fileName}` : `下载失败：${res?.error || '请重试'}`);
      if (!activeDownloadEvent || activeDownloadEvent.phase === 'downloading' || activeDownloadEvent.phase === 'saving') {
        renderDownloadProgress(res?.ok ? {
          consoleId: activeId,
          sessionId,
          path: relPath,
          fileName: res.fileName || fileName,
          loadedBytes: Number(res.bytes) || Number(item?.size) || 0,
          totalBytes: Number(res.bytes) || Number(item?.size) || 0,
          percent: 100,
          phase: 'done',
          savedPath: res.savedPath || '',
        } : {
          consoleId: activeId,
          sessionId,
          path: relPath,
          fileName,
          loadedBytes: 0,
          totalBytes: Number(item?.size) || 0,
          percent: 0,
          phase: 'error',
          error: res?.cancelled ? 'SAVE_ARTIFACT_CANCELLED' : (res?.error || '下载失败，请重试'),
        });
      }
    } catch (err) {
      const msg = err?.message || '请重试';
      if (statusEl) statusEl.textContent = `下载失败：${msg}`;
      renderDownloadProgress({
        consoleId: activeId,
        sessionId,
        path: relPath,
        fileName,
        loadedBytes: 0,
        totalBytes: Number(item?.size) || 0,
        percent: 0,
        phase: 'error',
        error: msg,
      });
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
  $('btn-download-progress-open')?.addEventListener('click', async () => {
    const ev = activeDownloadEvent;
    if (!ev?.savedPath) return;
    const openBtn = $('btn-download-progress-open');
    const hintEl = $('download-progress-hint');
    if (openBtn) openBtn.disabled = true;
    try {
      const res = await ctrl.openArtifact(ev.savedPath, ev.fileName || '');
      if (hintEl) {
        hintEl.textContent = res?.ok
          ? '已调用系统应用打开'
          : (res?.error === 'OPEN_ARTIFACT_NO_APP'
            ? '没有找到可直接打开的应用，可点「分享」用其他应用查看'
            : '无法直接打开，可点「分享」用其他应用查看');
      }
    } catch {
      if (hintEl) hintEl.textContent = '无法直接打开，可点「分享」用其他应用查看';
    } finally {
      if (openBtn) openBtn.disabled = false;
    }
  });
  $('btn-download-progress-share')?.addEventListener('click', async () => {
    const ev = activeDownloadEvent;
    if (!ev?.consoleId || !ev?.sessionId || !ev?.path) return;
    const shareBtn = $('btn-download-progress-share');
    const hintEl = $('download-progress-hint');
    if (shareBtn) shareBtn.disabled = true;
    try {
      const res = await ctrl.shareArtifact(ev.consoleId, ev.sessionId, ev.path);
      if (hintEl) hintEl.textContent = res?.ok ? '已调起系统分享' : (res?.error || '分享失败，请重试');
    } catch (err) {
      if (hintEl) hintEl.textContent = err?.message || '分享失败，请重试';
    } finally {
      if (shareBtn) shareBtn.disabled = false;
    }
  });
  $('btn-download-progress-retry')?.addEventListener('click', () => {
    const ev = activeDownloadEvent;
    if (!ev?.consoleId || !ev?.sessionId || !ev?.path) return;
    downloadArtifactItem(
      { consoleId: ev.consoleId, sessionId: ev.sessionId, path: ev.path, name: ev.fileName, size: ev.totalBytes },
      null,
      $('btn-download-progress-retry'),
    );
  });
  $('btn-download-progress-close')?.addEventListener('click', () => {
    ctrl.clearDownloadProgress();
    renderDownloadProgress(null);
  });
  window.addEventListener('nomoto:download-progress', ev => {
    renderDownloadProgress(ev?.detail ?? null);
  });

  $('btn-device-prefs')?.addEventListener('click', async () => {
    if (!prefsPanel) return;
    prefsPanel.hidden = !prefsPanel.hidden;
    syncOverlayExpansion();
    if (!prefsPanel.hidden) {
      try {
        const prefs = await ctrl.getDevicePreferences();
        if ($('chk-startup-lock') && typeof prefs?.startupLockEnabled === 'boolean') {
          $('chk-startup-lock').checked = prefs.startupLockEnabled;
        }
        if ($('sel-font-scale') && typeof prefs?.fontScale === 'number') {
          $('sel-font-scale').value = String(prefs.fontScale);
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
  $('btn-startup-lock-enable')?.addEventListener('click', async () => {
    const statusEl = $('startup-guide-status');
    const btn = $('btn-startup-lock-enable');
    if (btn) btn.disabled = true;
    if (statusEl) statusEl.textContent = '正在调起系统验证…';
    try {
      const res = await ctrl.setDevicePreferences({ startupLockEnabled: true });
      if (!res?.ok) {
        if (statusEl) statusEl.textContent = res?.error || '未完成验证，启动锁未开启';
      } else {
        if (statusEl) statusEl.textContent = '';
        showBindOverlay = false;
      }
      renderShellState();
    } catch (err) {
      if (statusEl) statusEl.textContent = err?.message || '未完成验证，启动锁未开启';
    } finally { if (btn) btn.disabled = false; }
  });

  $('btn-startup-lock-skip')?.addEventListener('click', async () => {
    const btn = $('btn-startup-lock-skip');
    if (btn) btn.disabled = true;
    try {
      await ctrl.setDevicePreferences({ startupLockSkip: true });
      showBindOverlay = false;
      renderShellState();
    } catch (err) {
      const statusEl = $('startup-guide-status');
      if (statusEl) statusEl.textContent = err?.message || '保存失败，请重试';
    } finally { if (btn) btn.disabled = false; }
  });

  $('chk-startup-lock')?.addEventListener('change', async ev => {
    const checked = Boolean(ev.target?.checked);
    const res = await ctrl.setDevicePreferences({ startupLockEnabled: checked });
    const statusEl = $('startup-lock-pref-status');
    if (!res?.ok) {
      if (ev.target) ev.target.checked = !checked;
      if (statusEl) statusEl.textContent = res?.error || '未完成验证，启动锁未开启';
    } else if (statusEl) statusEl.textContent = '';
    renderShellState();
  });
  $('sel-font-scale')?.addEventListener('change', async ev => {
    const res = await ctrl.setDevicePreferences({ fontScale: Number(ev.target?.value || 1) });
    if (res?.fontScale && $('sel-font-scale')) $('sel-font-scale').value = String(res.fontScale);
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
      const uri = String(ev.detail);
      $('input-bind-code').value = uri;
      lastPendingBindUri = uri;
      showBindOverlay = true;
      setBindMode(true);
      renderShellState();
    }
  });

  renderShellState();
  const initialProgress = ctrl.getLatestDownloadProgress();
  if (initialProgress) renderDownloadProgress(initialProgress);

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
