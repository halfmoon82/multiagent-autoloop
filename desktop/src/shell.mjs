// NoMoTo Mac 桌面壳前端交互（零 innerHTML，全程 createElement + textContent）：
// - 首次未绑定门禁页（粘贴绑定码、选择/拖入二维码截图识别、摄像头扫码、设备名、备用地址）
// - 类浏览器多控制台保活标签栏、单台断线隔离重试条、权限关闭恢复提示条与多台绑定管理页

import { t, initI18n, mountLangButtons, onLangChange, getLang, setLang } from '../../mobile/src/core/i18n.mjs';

const BIND_SCHEME_RE = /^autoloop:\/\/bind\?token=([0-9a-f]{64})$/;
const BIND_BARE_RE = /^([0-9a-f]{64})$/;

export function isValidBindCodeText(raw) {
  if (typeof raw !== 'string') return false;
  const value = raw.trim();
  if (BIND_SCHEME_RE.test(value) || BIND_BARE_RE.test(value)) return true;
  try {
    const url = new URL(value);
    if (value.startsWith('autoloop://bind?')) {
      const keys = [...url.searchParams.keys()];
      const required = ['route', 'peer', 'fp', 'token'];
      if (!url.username && !url.password && !url.hash && keys.length === required.length
        && required.every(key => keys.filter(item => item === key).length === 1)
        && required.slice(0, 3).every(key => Boolean(url.searchParams.get(key)?.trim()))
        && /^[0-9a-f]{64}$/.test(url.searchParams.get('token') || '')) {
        const routeUrl = new URL(url.searchParams.get('route').trim().replace(/^wss:/i, 'https:').replace(/^ws:/i, 'http:'));
        return ['http:', 'https:'].includes(routeUrl.protocol) && !routeUrl.username && !routeUrl.password && routeUrl.pathname === '/' && !routeUrl.search && !routeUrl.hash;
      }
      return false;
    }
    const hashMatch = /^#bind=([0-9a-f]{64})$/.exec(url.hash);
    return Boolean(hashMatch && !url.username && !url.password && value === `${url.origin}/mobile/${url.hash}`);
  } catch {
    return false;
  }
}

// 从一张截图或相机帧识别出的全部二维码文本中提取唯一合法的 NoMoTo 绑定码；多码歧义直接拒绝。
export function decodeQrFromTextList(rawTexts = []) {
  const list = Array.isArray(rawTexts) ? rawTexts.filter(item => typeof item === 'string' && item.trim()) : [];
  if (!list.length) return { ok: false, error: 'NO_QR', message: t('未在图片中识别到二维码，请换一张清晰截图或手工粘贴绑定码') };
  const valid = new Set();
  for (const item of list) {
    const trimmed = item.trim();
    if (isValidBindCodeText(trimmed)) valid.add(trimmed);
  }
  if (valid.size === 0) return { ok: false, error: 'INVALID_BIND', message: t('识别到的二维码不是有效的 NoMoTo 绑定码') };
  if (valid.size > 1) return { ok: false, error: 'AMBIGUOUS', message: t('图片中包含多个绑定二维码，请只保留单个目标控制台的二维码截图') };
  return { ok: true, bindCode: [...valid][0] };
}

async function detectQrTextsFromBitmap(source) {
  if (typeof globalThis.BarcodeDetector === 'function') {
    const detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
    const barcodes = await detector.detect(source);
    return (Array.isArray(barcodes) ? barcodes : []).map(item => String(item?.rawValue || '')).filter(Boolean);
  }
  throw new Error('BARCODE_UNSUPPORTED');
}

export function unbindConfirmStep(currentArmedId, clickedId) {
  if (currentArmedId === clickedId) return { armedId: null, confirmed: true };
  return { armedId: clickedId, confirmed: false };
}

export function formatShellPermissionState(permission, uiMode = 'tabs', detail = null) {
  const state = permission === 'granted' ? 'granted' : (permission === 'denied' ? 'denied' : 'unknown');
  const alertStyle = String(detail?.alertStyle ?? '').trim().toLowerCase();
  if (state === 'granted') {
    const isTemporaryBanner = alertStyle === 'banner';
    return {
      state: 'granted',
      pillText: t('通知：已授权'),
      bannerText: isTemporaryBanner ? t('通知会自动消失，可在系统设置把 NoMoTo 改为常驻。') : '',
      actionLabel: t('打开系统通知设置'),
      showBanner: isTemporaryBanner,
    };
  }
  if (state === 'denied') {
    return {
      state: 'denied',
      pillText: t('通知：未授权'),
      bannerText: t('通知未授权，可能无法弹窗或响铃提醒。'),
      actionLabel: t('打开系统通知设置'),
      showBanner: true,
    };
  }
  return {
    state: 'unknown',
    pillText: t('无法确认通知权限'),
    bannerText: t('无法确认通知权限，请到系统设置核对通知与声音开关。'),
    actionLabel: t('打开系统通知设置'),
    showBanner: uiMode !== 'tabs',
  };
}

export function createShellController({
  api,
  decodeBitmap = detectQrTextsFromBitmap,
} = {}) {
  if (!api) throw new TypeError('createShellController 需要 nomotoShell API');

  return {
    async submitBind({ bindCode, fallbackOrigin = '', deviceName = '', consoleName = '' } = {}) {
      const code = String(bindCode || '').trim();
      if (!code) throw new Error(t('请先粘贴绑定码或识别二维码'));
      if (!isValidBindCodeText(code)) throw new Error(t('绑定码格式无效，请在目标控制台网页端重新生成'));
      return api.bindConsole({
        bindCode: code,
        fallbackOrigin: String(fallbackOrigin || '').trim(),
        deviceName: String(deviceName || '').trim(),
        consoleName: String(consoleName || '').trim(),
      });
    },

    async decodeQrBlob(blob) {
      if (!blob) return { ok: false, message: t('未读取到图片文件') };
      if (blob.size > 24 * 1024 * 1024) {
        return { ok: false, message: t('图片体积超过 24MB，请选择单张二维码截图') };
      }
      let bitmap = null;
      try {
        bitmap = await createImageBitmap(blob);
        const texts = await decodeBitmap(bitmap);
        return decodeQrFromTextList(texts);
      } catch (error) {
        if (error?.message === 'BARCODE_UNSUPPORTED') {
          return { ok: false, message: t('当前系统不支持本地图片扫码，请直接粘贴绑定码') };
        }
        return { ok: false, message: t('二维码图片识别失败，请重试或手工粘贴绑定码') };
      } finally {
        bitmap?.close?.();
      }
    },

    async pickAndDecodeQrImage() {
      const picked = await api.pickQrImage();
      if (!picked || picked.cancelled) return { cancelled: true };
      if (picked.error === 'IMAGE_TOO_LARGE') {
        return { ok: false, message: t('图片体积超过 24MB，请选择单张二维码截图') };
      }
      if (!picked.base64) return { ok: false, message: t('读取图片失败，请重试或手工粘贴绑定码') };
      const bin = atob(picked.base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: picked.mimeType || 'image/png' });
      return this.decodeQrBlob(blob);
    },

    openTab: consoleId => api.openTab(consoleId),
    switchTab: consoleId => api.switchTab(consoleId),
    closeTab: consoleId => api.closeTab(consoleId),
    unbindConsole: consoleId => api.unbindConsole(consoleId),
    reconnectTab: consoleId => api.reconnectTab(consoleId),
    showManageView: () => api.showManageView(),
    openNotificationSettings: () => api.openNotificationSettings(),
    sendTestNotification: () => api.sendTestNotification?.(),
    getDownloads: () => api.getDownloads?.(),
    setDownloadsPanelOpen: open => api.setDownloadsPanelOpen?.(Boolean(open)),
    cancelDownload: id => api.cancelDownload?.(id),
    retryDownload: id => api.retryDownload?.(id),
    openDownload: id => api.openDownload?.(id),
    revealDownload: id => api.revealDownload?.(id),
    openDownloadsFolder: () => api.openDownloadsFolder?.(),
    clearDownloads: () => api.clearDownloads?.(),
    checkDesktopUpdate: payload => api.checkDesktopUpdate(payload),
    downloadDesktopUpdate: payload => api.downloadDesktopUpdate(payload),
    revealDesktopUpdate: () => api.revealDesktopUpdate(),
    openDesktopReleaseUrl: url => api.openDesktopReleaseUrl(url),
    setLaunchAtLogin: enabled => api.setLaunchAtLogin(enabled),
    quitApp: () => api.quitApp(),
  };
}

function mountShellUi() {
  const api = window.nomotoShell;
  if (!api) return;
  initI18n();
  mountLangButtons(document.getElementById('lang-switch'));
  mountLangButtons(document.getElementById('startup-lang-switch'));
  mountLangButtons(document.getElementById('locked-lang-switch'));
  const controller = createShellController({ api });

  const $ = id => document.getElementById(id);
  const els = {
    tabbar: $('tabbar'),
    tabbarLogo: $('tabbar-logo'),
    tabsList: $('tabs-list'),
    btnDownloads: $('btn-downloads'),
    dlRingFg: $('dl-ring-fg'),
    downloadsBackdrop: $('downloads-backdrop'),
    downloadsPopup: $('downloads-popup'),
    downloadsSummary: $('downloads-summary'),
    downloadsFeedback: $('downloads-feedback'),
    downloadsList: $('downloads-list'),
    btnDownloadsClose: $('btn-downloads-close'),
    btnOpenDownloadFolder: $('btn-open-download-folder'),
    btnClearDownloads: $('btn-clear-downloads'),
    btnNotifyPerm: $('btn-notify-perm'),
    btnGoBind: $('btn-go-bind'),
    notifyBanner: $('notify-perm-banner'),
    notifyBannerText: $('notify-perm-banner-text'),
    btnOpenNotifySettings: $('btn-open-notify-settings'),
    offlineBanner: $('offline-banner'),
    offlineBannerText: $('offline-banner-text'),
    btnRetryTab: $('btn-retry-tab'),
    btnSwitchTab: $('btn-switch-tab'),
    stage: $('shell-stage'),
    viewLocked: $('view-locked'),
    viewStartupGuide: $('view-startup-guide'),
    startupGuideEnable: $('startup-guide-enable'),
    startupGuideSkip: $('startup-guide-skip'),
    startupGuideStatus: $('startup-guide-status'),
    chkStartupLock: $('chk-startup-lock'),
    selFontScale: $('sel-font-scale'),
    startupLockStatus: $('startup-lock-status'),
    unlock: $('unlock-app'),
    unlockStatus: $('unlock-status'),
    viewFirst: $('view-bind-first'),
    firstLogo: $('first-bind-logo'),
    firstForm: $('first-bind-form'),
    firstDeviceName: $('first-device-name'),
    firstBindCode: $('first-bind-code'),
    firstOrigin: $('first-fallback-origin'),
    firstConsoleName: $('first-console-name'),
    firstPickQr: $('first-pick-qr'),
    firstScanQr: $('first-scan-qr'),
    firstSubmit: $('first-bind-submit'),
    firstScanBox: $('first-scan-box'),
    firstScanVideo: $('first-scan-video'),
    firstScanStatus: $('first-scan-status'),
    firstScanCancel: $('first-scan-cancel'),
    firstStatus: $('first-bind-status'),
    viewMulti: $('view-bind-multi'),
    multiHeading: $('multi-console-heading'),
    consoleList: $('console-list'),
    multiForm: $('multi-bind-form'),
    multiDeviceName: $('multi-device-name'),
    multiBindCode: $('multi-bind-code'),
    multiOrigin: $('multi-fallback-origin'),
    multiConsoleName: $('multi-console-name'),
    multiPickQr: $('multi-pick-qr'),
    multiScanQr: $('multi-scan-qr'),
    multiSubmit: $('multi-bind-submit'),
    multiScanBox: $('multi-scan-box'),
    multiScanVideo: $('multi-scan-video'),
    multiScanStatus: $('multi-scan-status'),
    multiScanCancel: $('multi-scan-cancel'),
    multiStatus: $('multi-bind-status'),
    trayLogo: $('tray-preview-logo'),
    chkLaunchLogin: $('chk-launch-login'),
    btnQuitApp: $('btn-quit-app'),
    desktopUpdatePanel: $('desktop-update-panel'),
    menubarFooter: document.querySelector('#view-bind-multi .menubar-bar'),
    desktopUpdateBadge: $('desktop-update-badge'),
    desktopUpdateSub: $('desktop-update-sub'),
    desktopUpdateSource: $('desktop-update-source'),
    desktopUpdateNotes: $('desktop-update-notes'),
    btnDesktopCheckUpdate: $('btn-desktop-check-update'),
    btnDesktopDownloadDmg: $('btn-desktop-download-dmg'),
    btnDesktopSwitchSource: $('btn-desktop-switch-source'),
    btnDesktopRevealDmg: $('btn-desktop-reveal-dmg'),
    desktopUpdateStatus: $('desktop-update-status'),
  };

  let currentState = null;
  let applyingLanguage = false;
  let pendingUnbindId = null;
  let unbindConfirmTimer = null;
  const clearUnbindConfirm = () => {
    if (unbindConfirmTimer) clearTimeout(unbindConfirmTimer);
    unbindConfirmTimer = null;
  };
  let activeScanStop = null;
  let downloadsFeedbackTimer = null;
  let lastDownloadsStructureKey = '';

  function setStatus(el, text, isError = false) {
    el.textContent = text || '';
    el.classList.toggle('error', Boolean(isError));
  }

  function showDownloadsFeedback(text, isError = false) {
    if (!els.downloadsFeedback) return;
    if (downloadsFeedbackTimer) {
      clearTimeout(downloadsFeedbackTimer);
      downloadsFeedbackTimer = null;
    }
    if (!text) {
      els.downloadsFeedback.hidden = true;
      els.downloadsFeedback.textContent = '';
      els.downloadsFeedback.classList.remove('error');
      return;
    }
    els.downloadsFeedback.hidden = false;
    els.downloadsFeedback.textContent = text;
    els.downloadsFeedback.classList.toggle('error', Boolean(isError));
    downloadsFeedbackTimer = setTimeout(() => {
      downloadsFeedbackTimer = null;
      if (els.downloadsFeedback) {
        els.downloadsFeedback.hidden = true;
        els.downloadsFeedback.textContent = '';
      }
    }, 4500);
  }

  function fileTypeLabel(filename) {
    const name = String(filename || '').trim();
    const dot = name.lastIndexOf('.');
    if (dot > 0 && dot < name.length - 1) {
      const ext = name.slice(dot + 1).toUpperCase();
      if (/^[A-Z0-9]{1,5}$/.test(ext)) return ext;
    }
    return t('文件');
  }

  function renderDownloads(state) {
    const dl = state.downloads || { items: [], activeCount: 0, totalProgress: null, hasIndeterminate: false, panelOpen: false };
    const items = Array.isArray(dl.items) ? dl.items : [];
    const activeCount = Number(dl.activeCount) || 0;
    const isActive = activeCount > 0;
    const isOpen = Boolean(dl.panelOpen) && state.uiMode !== 'locked';

    if (els.btnDownloads) {
      els.btnDownloads.hidden = state.uiMode === 'locked';
      els.btnDownloads.setAttribute('aria-expanded', String(isOpen));
      els.btnDownloads.dataset.active = String(isActive);
      els.btnDownloads.dataset.indeterminate = String(Boolean(dl.hasIndeterminate));
      const pct = typeof dl.totalProgress === 'number' ? Math.round(Math.max(0, Math.min(1, dl.totalProgress)) * 100) : null;
      if (els.dlRingFg) {
        const dashOffset = !isActive ? 100 : (dl.hasIndeterminate || pct === null ? 72 : Math.max(0, 100 - Math.max(6, pct)));
        els.dlRingFg.setAttribute('stroke-dashoffset', String(dashOffset));
      }
      const aria = !isActive
        ? t('下载内容')
        : (pct !== null ? t('下载内容，进行中 {0}%', pct) : t('下载内容，{0} 项进行中', activeCount));
      els.btnDownloads.setAttribute('aria-label', aria);
      els.btnDownloads.title = aria;
    }

    if (els.downloadsBackdrop) els.downloadsBackdrop.hidden = !isOpen;
    if (els.downloadsPopup) {
      els.downloadsPopup.hidden = !isOpen;
      els.downloadsPopup.dataset.state = isOpen ? 'list-open' : 'list-closed';
    }
    if (els.downloadsSummary) {
      els.downloadsSummary.textContent = isActive ? t('{0} 项进行中', activeCount) : (items.length ? t('共 {0} 项', items.length) : '');
    }
    if (els.btnClearDownloads) {
      const clearable = items.some(item => item.status !== 'downloading');
      els.btnClearDownloads.disabled = !clearable;
    }
    if (!els.downloadsList) return;
    const structureKey = `${getLang()}\n${items.map(item => `${item.id}:${item.status}:${item.filename}:${item.consoleName}`).join('\n')}`;
    // 进行中高频进度刷新时就地更新进度条与状态文字，不重建 DOM 避免吞掉「取消」点击或重置滚动位置。
    if (items.length > 0 && structureKey === lastDownloadsStructureKey && els.downloadsList.children.length === items.length) {
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const row = els.downloadsList.children[i];
        const statusEl = row?.querySelector?.('.dl-status');
        if (statusEl) {
          statusEl.textContent = item.statusText || (item.status === 'file-deleted' ? t('文件已删除 · 原文件已移走或删除') : '');
        }
        if (item.status === 'downloading') {
          const progress = row?.querySelector?.('progress.dl-progress');
          if (progress) {
            if (typeof item.progress === 'number') {
              progress.value = Math.round(Math.max(0, Math.min(1, item.progress)) * 100);
            } else {
              progress.removeAttribute('value');
            }
          }
        }
      }
      return;
    }

    lastDownloadsStructureKey = structureKey;
    els.downloadsList.textContent = '';

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'dl-empty';
      empty.dataset.state = 'empty';
      empty.textContent = t('还没有下载内容');
      els.downloadsList.appendChild(empty);
      return;
    }

    for (const item of items) {
      const row = document.createElement('article');
      row.className = 'dl-row';
      row.dataset.fileId = item.id;
      row.dataset.state = item.status;

      const icon = document.createElement('span');
      icon.className = 'dl-file-icon';
      icon.textContent = fileTypeLabel(item.filename);
      row.appendChild(icon);

      const copy = document.createElement('div');
      copy.className = 'dl-file-copy';

      const nameEl = document.createElement('div');
      nameEl.className = 'dl-filename';
      nameEl.textContent = item.filename || 'download';
      copy.appendChild(nameEl);

      const sourceEl = document.createElement('div');
      sourceEl.className = 'dl-source';
      sourceEl.textContent = t('来源：{0}', item.consoleName || t('本机控制台'));
      copy.appendChild(sourceEl);

      if (item.status === 'downloading') {
        const progress = document.createElement('progress');
        progress.className = 'dl-progress';
        progress.max = 100;
        if (typeof item.progress === 'number') {
          progress.value = Math.round(Math.max(0, Math.min(1, item.progress)) * 100);
        }
        copy.appendChild(progress);
      }

      const statusEl = document.createElement('div');
      statusEl.className = `dl-status${item.status === 'failed' ? ' failed' : ''}`;
      statusEl.textContent = item.statusText || (item.status === 'file-deleted' ? t('文件已删除 · 原文件已移走或删除') : '');
      copy.appendChild(statusEl);

      const actions = document.createElement('div');
      actions.className = 'dl-actions';
      const addAction = (label, onClick, { disabled = false } = {}) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn-sm';
        btn.textContent = label;
        btn.disabled = Boolean(disabled);
        btn.addEventListener('click', onClick);
        actions.appendChild(btn);
      };

      if (item.status === 'downloading') {
        addAction(t('取消'), async () => {
          const res = await controller.cancelDownload(item.id);
          if (res && res.ok === false) showDownloadsFeedback(res.error || t('取消下载失败'), true);
        });
      } else if (item.status === 'failed' || item.status === 'cancelled') {
        addAction(t('重试'), async () => {
          const res = await controller.retryDownload(item.id);
          if (res && res.ok === false) showDownloadsFeedback(res.error || t('重试下载失败'), true);
        });
      } else if (item.status === 'completed' || item.status === 'file-deleted') {
        const deleted = item.status === 'file-deleted';
        addAction(t('打开'), async () => {
          const res = await controller.openDownload(item.id);
          if (res && res.ok === false) showDownloadsFeedback(res.message || res.error || t('无法打开文件'), true);
        }, { disabled: deleted });
        addAction(t('在 Finder 中显示'), async () => {
          const res = await controller.revealDownload(item.id);
          if (res && res.ok === false) showDownloadsFeedback(res.message || res.error || t('无法在 Finder 中显示'), true);
        }, { disabled: deleted });
      }

      copy.appendChild(actions);
      row.appendChild(copy);
      els.downloadsList.appendChild(row);
    }
  }

  function stopCameraScan() {
    if (typeof activeScanStop === 'function') {
      const fn = activeScanStop;
      activeScanStop = null;
      fn();
    }
  }

  async function startCameraScan({ box, video, statusEl, formStatusEl, inputEl, onRecognized }) {
    stopCameraScan();
    const visibleStatusEl = formStatusEl || statusEl;
    if (!navigator.mediaDevices?.getUserMedia || typeof globalThis.BarcodeDetector !== 'function') {
      setStatus(visibleStatusEl, t('当前环境不支持摄像头扫码，请改用截图识别或直接粘贴绑定码'), true);
      return;
    }
    setStatus(visibleStatusEl, '');
    box.hidden = false;
    statusEl.textContent = t('正在打开摄像头…');
    let stream = null;
    let timer = null;
    let stopped = false;
    let detecting = false;

    const cleanup = () => {
      if (stopped) return;
      stopped = true;
      if (timer) { clearInterval(timer); timer = null; }
      if (stream) {
        for (const track of stream.getTracks()) track.stop();
        stream = null;
      }
      video.srcObject = null;
      box.hidden = true;
    };
    activeScanStop = cleanup;

    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      if (stopped) { for (const t of stream.getTracks()) t.stop(); return; }
      video.srcObject = stream;
      await video.play();
      statusEl.textContent = t('请将目标控制台的绑定二维码对准摄像头…');
      const detector = new globalThis.BarcodeDetector({ formats: ['qr_code'] });
      timer = setInterval(async () => {
        if (stopped || detecting || !video.videoWidth) return;
        detecting = true;
        try {
          const codes = await detector.detect(video);
          const texts = (Array.isArray(codes) ? codes : []).map(c => String(c?.rawValue || '')).filter(Boolean);
          if (!texts.length) return;
          const decoded = decodeQrFromTextList(texts);
          if (decoded.ok) {
            cleanup();
            inputEl.value = decoded.bindCode;
            onRecognized(decoded.bindCode);
          } else if (decoded.error === 'INVALID_BIND' || decoded.error === 'AMBIGUOUS') {
            statusEl.textContent = decoded.message;
          }
        } catch { /* 单帧识别失败继续下一帧 */ }
        finally {
          detecting = false;
        }
      }, 220);
    } catch {
      cleanup();
      setStatus(visibleStatusEl, t('无法访问摄像头，请在系统设置开启相机权限，或改用截图识别/粘贴绑定码'), true);
    }
  }

  function renderTabs(state) {
    els.tabsList.textContent = '';
    for (const tab of state.tabs || []) {
      const tabEl = document.createElement('div');
      tabEl.className = `ctab${tab.active ? ' active' : ''}`;
      tabEl.setAttribute('role', 'tab');
      tabEl.setAttribute('aria-selected', String(Boolean(tab.active)));
      tabEl.dataset.console = tab.consoleId;

      const dot = document.createElement('span');
      dot.className = `dot ${tab.alert ? 'err' : 'ok'}`;
      tabEl.appendChild(dot);

      const label = document.createElement('span');
      label.textContent = tab.alert ? t('{0}（离线）', tab.name) : tab.name;
      tabEl.appendChild(label);

      if (tab.unreadCount > 0) {
        const cnt = document.createElement('span');
        cnt.className = 'cnt';
        cnt.textContent = String(tab.unreadCount);
        tabEl.appendChild(cnt);
      }

      const closeBtn = document.createElement('button');
      closeBtn.type = 'button';
      closeBtn.className = 'x';
      closeBtn.title = t('关闭标签（保留绑定）');
      closeBtn.textContent = '×';
      closeBtn.addEventListener('click', event => {
        event.stopPropagation();
        void controller.closeTab(tab.consoleId);
      });
      tabEl.appendChild(closeBtn);

      tabEl.addEventListener('click', () => {
        void controller.switchTab(tab.consoleId);
      });
      els.tabsList.appendChild(tabEl);
    }
  }

  function renderConsoleList(state) {
    const consoles = state.consoles || [];
    els.multiHeading.textContent = t('已绑定控制台（{0} 台）', consoles.length);
    els.consoleList.textContent = '';

    for (const item of consoles) {
      const row = document.createElement('div');
      row.className = 'p-row';

      const meta = document.createElement('div');
      meta.className = 'p-meta';

      const titleLine = document.createElement('div');
      titleLine.className = 'p-title-line';

      const dot = document.createElement('span');
      dot.className = `dot ${item.alert ? 'err' : item.tabOpen ? 'ok' : 'warn'}`;
      titleLine.appendChild(dot);

      const strong = document.createElement('strong');
      strong.textContent = item.name;
      titleLine.appendChild(strong);

      const badge = document.createElement('span');
      badge.className = `badge ${item.alert ? 'err' : item.tabOpen ? 'ok' : 'muted'}`;
      badge.textContent = item.alert ? t('离线') : (item.tabOpen ? t('已开标签') : t('未开标签'));
      titleLine.appendChild(badge);
      meta.appendChild(titleLine);

      const sub = document.createElement('div');
      sub.className = 'p-sub';
      sub.textContent = `${item.origin}${item.unreadCount > 0 ? t(' · {0} 项待处理', item.unreadCount) : ''}`;
      meta.appendChild(sub);

      const actions = document.createElement('div');
      actions.className = 'p-actions';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = item.tabOpen ? 'btn-sm' : 'btn-sm primary';
      openBtn.textContent = item.tabOpen ? t('切到标签') : t('新标签打开');
      openBtn.addEventListener('click', () => {
        void controller.openTab(item.id);
      });
      actions.appendChild(openBtn);

      const unbindBtn = document.createElement('button');
      unbindBtn.type = 'button';
      unbindBtn.className = 'btn-sm danger-text';
      const armed = pendingUnbindId === item.id;
      unbindBtn.dataset.confirm = armed ? '1' : '';
      unbindBtn.textContent = armed ? t('确认解绑？') : t('解绑');
      unbindBtn.addEventListener('click', async () => {
        const step = unbindConfirmStep(pendingUnbindId, item.id);
        clearUnbindConfirm();
        pendingUnbindId = step.armedId;
        if (!step.confirmed) {
          unbindConfirmTimer = setTimeout(() => {
            pendingUnbindId = null;
            unbindConfirmTimer = null;
            if (currentState) renderConsoleList(currentState);
          }, 4000);
          renderConsoleList(currentState);
          return;
        }
        try { await controller.unbindConsole(item.id); } catch { /* 解绑失败保留列表供重试 */ }
        if (currentState) renderConsoleList(currentState);
      });
      actions.appendChild(unbindBtn);

      row.appendChild(meta);
      row.appendChild(actions);
      els.consoleList.appendChild(row);
    }
  }

  function renderDesktopUpdate(state) {
    const upd = state.desktopUpdate;
    if (!upd || !els.desktopUpdateBadge) return;
    if (upd.current && els.desktopUpdateSub) {
      els.desktopUpdateSub.textContent = t('当前桌面端版本 v{0}（tag desktop-v*）· 国内默认 nomoto.socialmore.net，备用 github.com/halfmoon82/nomoto', upd.current);
    }
    const isNew = upd.status === 'update-available';
    const isLatest = upd.status === 'up-to-date';
    const isNoRelease = upd.status === 'no-release';
    const isChecking = upd.status === 'checking';
    const isError = upd.status === 'error';
    els.desktopUpdateBadge.className = `badge ${isNew || isLatest ? 'ok' : isError ? 'err' : 'muted'}`;
    els.desktopUpdateBadge.textContent = isChecking
      ? t('检查中…')
      : isNew
      ? t('发现 {0}', upd.tag)
      : isLatest
      ? t('已是最新')
      : isNoRelease
      ? t('暂无发布')
      : isError
      ? t('检查失败')
      : t('未检查');

    if (upd.source && (isNew || isLatest || isNoRelease)) {
      const hostLabel = upd.source === 'oss'
        ? t('nomoto.socialmore.net（国内默认 OSS）')
        : (upd.fallbackUsed ? t('github.com/halfmoon82/nomoto（首选源超时，已自动回退备用源）') : 'github.com/halfmoon82/nomoto（GitHub Releases）');
      els.desktopUpdateSource.hidden = false;
      els.desktopUpdateSource.textContent = t('实际更新源：{0}', hostLabel);
    } else {
      els.desktopUpdateSource.hidden = true;
      els.desktopUpdateSource.textContent = '';
    }

    if (isNew) {
      const assetLine = upd.dmg ? t('匹配产物：{0}（附 .dmg.sha256 校验）', upd.dmg.name) : t('该版本暂未上传 DMG 安装包');
      els.desktopUpdateNotes.hidden = false;
      els.desktopUpdateNotes.textContent = [assetLine, upd.notes].filter(Boolean).join(' ｜ ');
    } else {
      els.desktopUpdateNotes.hidden = true;
      els.desktopUpdateNotes.textContent = '';
    }

    if (els.btnDesktopCheckUpdate) {
      els.btnDesktopCheckUpdate.disabled = Boolean(isChecking || upd.downloading);
      els.btnDesktopCheckUpdate.textContent = isChecking ? t('检查中…') : t('检查桌面端更新');
    }
    if (els.btnDesktopDownloadDmg) {
      const installable = Boolean(isNew && upd.dmg?.url && upd.dmg?.sha256Url);
      els.btnDesktopDownloadDmg.hidden = !installable;
      els.btnDesktopDownloadDmg.disabled = Boolean(upd.downloading);
      els.btnDesktopDownloadDmg.textContent = upd.downloading ? t('正在下载并校验…') : t('下载并校验 DMG');
    }
    if (els.btnDesktopSwitchSource) {
      const canSwitch = Boolean(upd.source && (isNew || isLatest || isNoRelease || isError));
      els.btnDesktopSwitchSource.hidden = !canSwitch;
      els.btnDesktopSwitchSource.disabled = Boolean(isChecking || upd.downloading);
      els.btnDesktopSwitchSource.textContent = upd.source === 'oss' ? t('切至 GitHub 源') : t('重试 OSS 源');
    }
    if (els.btnDesktopRevealDmg) {
      els.btnDesktopRevealDmg.hidden = !upd.verifiedDmgPath;
    }
    if (els.desktopUpdateStatus) {
      const message = upd.message || '';
      const knownMessages = new Set([
        '正在流式下载并校验 DMG（SHA-256）…',
        '自有 OSS 更新源暂不可用。',
        '无法连接 GitHub 更新源。',
        '无法连接桌面更新源，请检查网络后重试。',
        'DMG 下载或校验失败',
      ]);
      const noRelease = `当前更新源暂无 desktop-v* 正式版发布（当前 v${upd.current}）。`;
      const verified = upd.verifiedDmgPath && message === `校验通过（SHA-256 一致）：已保存至 ${upd.verifiedDmgPath}`;
      const displayMessage = verified ? t('校验通过（SHA-256 一致）：已保存至 {0}', upd.verifiedDmgPath)
        : message === noRelease ? t('当前更新源暂无 desktop-v* 正式版发布（当前 v{0}）。', upd.current)
          : knownMessages.has(message) ? t(message) : message;
      setStatus(els.desktopUpdateStatus, displayMessage, isError);
    }
  }

  function render(state, { syncLanguage = true } = {}) {
    if (!state) return;
    currentState = state;
    const language = state.settings?.language;
    if (syncLanguage && (language === 'zh' || language === 'en') && language !== getLang()) {
      applyingLanguage = true;
      try { setLang(language); } finally { applyingLanguage = false; }
    }

    if (state.icons?.app) {
      els.tabbarLogo.src = state.icons.app;
      els.firstLogo.src = state.icons.app;
    }
    if (state.icons?.tray) {
      els.trayLogo.src = state.icons.tray;
    }

    const defaultDev = state.settings?.defaultDeviceName || '我的 MacBook Pro';
    if (!els.firstDeviceName.value) els.firstDeviceName.value = defaultDev;
    if (!els.multiDeviceName.value) els.multiDeviceName.value = defaultDev;
    els.chkLaunchLogin.checked = Boolean(state.settings?.launchAtLogin);

    const hasBindings = (state.consoles || []).length > 0;
    els.btnGoBind.hidden = !hasBindings || state.uiMode === 'locked' || state.uiMode === 'startup-guide';
    els.tabbar.hidden = state.uiMode === 'locked' || state.uiMode === 'startup-guide';
    if (els.chkStartupLock && document.activeElement !== els.chkStartupLock) els.chkStartupLock.checked = Boolean(state.settings?.startupLockEnabled);
    if (els.selFontScale && document.activeElement !== els.selFontScale) els.selFontScale.value = String(state.settings?.fontScale || 1);
    renderTabs(state);
    renderDownloads(state);

    const permView = formatShellPermissionState(
      state.notificationPermission,
      state.uiMode,
      state.notificationPermissionDetail,
    );
    if (els.btnNotifyPerm) {
      els.btnNotifyPerm.dataset.permission = permView.state;
      els.btnNotifyPerm.textContent = permView.pillText;
    }
    els.notifyBanner.dataset.state = permView.state;
    els.notifyBanner.hidden = !permView.showBanner || state.uiMode === 'locked' || state.uiMode === 'startup-guide';
    if (els.notifyBannerText && permView.bannerText) {
      els.notifyBannerText.textContent = permView.bannerText;
    }
    if (els.btnOpenNotifySettings) {
      els.btnOpenNotifySettings.textContent = permView.actionLabel;
    }

    const activeTab = (state.tabs || []).find(t => t.active) || null;
    // 离线计时统一（PRD R1）：连续约 15 秒没有成功响应才出横幅，按原因写这台电脑没有网络或控制台没有回应。
    const showOffline = state.uiMode === 'tabs' && activeTab && Boolean(activeTab.alert);
    els.offlineBanner.hidden = !showOffline;
    if (showOffline) {
      els.offlineBannerText.textContent = activeTab.alert === 'network'
        ? t('这台电脑没有网络：请检查 Wi-Fi 或网线，恢复后自动刷新。其他标签页不受影响。')
        : t('控制台没有回应：{0} 已 15 秒无响应，可能休眠、断电或断网。其他标签页不受影响。', activeTab.name);
    }

    els.viewFirst.hidden = state.uiMode !== 'bind-first';
    els.viewLocked.hidden = state.uiMode !== 'locked';
    els.viewStartupGuide.hidden = state.uiMode !== 'startup-guide';
    els.viewMulti.hidden = state.uiMode !== 'manage';
    els.stage.hidden = state.uiMode === 'tabs';
    if (state.uiMode === 'manage') {
      if (els.desktopUpdatePanel && els.desktopUpdatePanel.parentElement !== els.viewMulti) {
        els.viewMulti.insertBefore(els.desktopUpdatePanel, els.menubarFooter || null);
      }
      renderConsoleList(state);
      renderDesktopUpdate(state);
    } else if (state.uiMode === 'bind-first' && state.desktopUpdate && state.desktopUpdate.status !== 'idle') {
      if (els.desktopUpdatePanel && els.desktopUpdatePanel.parentElement !== els.viewFirst) {
        els.viewFirst.appendChild(els.desktopUpdatePanel);
      }
      renderDesktopUpdate(state);
    }
    if (state.uiMode === 'tabs') stopCameraScan();
  }

  els.unlock.addEventListener('click', async () => {
    els.unlock.disabled = true;
    els.unlockStatus.textContent = '';
    try {
      if (!(await api.unlock()).ok) els.unlockStatus.textContent = t('系统验证未通过，请重试。');
    } catch {
      els.unlockStatus.textContent = t('无法打开系统验证，请重试。');
    } finally {
      els.unlock.disabled = false;
    }
  });

  function wireBindForm({ form, deviceInput, codeInput, originInput, nameInput, pickBtn, scanBtn, submitBtn, scanBox, scanVideo, scanStatus, scanCancel, statusEl }) {
    const doSubmit = async () => {
      submitBtn.disabled = true;
      setStatus(statusEl, t('正在绑定控制台…'));
      try {
        await controller.submitBind({
          bindCode: codeInput.value,
          fallbackOrigin: '',
          deviceName: deviceInput.value,
          consoleName: nameInput.value,
        });
        codeInput.value = '';
        nameInput.value = '';
        setStatus(statusEl, t('绑定成功，已在新标签打开控制台'));
      } catch (error) {
        setStatus(statusEl, error?.message || t('绑定失败，请检查绑定码是否有效'), true);
      } finally {
        submitBtn.disabled = false;
      }
    };

    form.addEventListener('submit', event => {
      event.preventDefault();
      void doSubmit();
    });

    // 支持直接拖入二维码截图文件识别并绑定
    form.addEventListener('dragover', event => { event.preventDefault(); });
    form.addEventListener('drop', async event => {
      event.preventDefault();
      const file = event.dataTransfer?.files?.[0];
      const isImage = file && (String(file.type || '').startsWith('image/') || /\.(png|jpe?g|webp|gif)$/i.test(String(file.name || '')));
      if (!isImage) return;
      setStatus(statusEl, t('正在识别拖入的二维码图片…'));
      const res = await controller.decodeQrBlob(file);
      if (res?.ok && res.bindCode) {
        codeInput.value = res.bindCode;
        setStatus(statusEl, t('已识别绑定二维码，正在绑定…'));
        await doSubmit();
      } else {
        setStatus(statusEl, res?.message || t('二维码识别失败，请手工粘贴绑定码'), true);
      }
    });

    pickBtn.addEventListener('click', async () => {
      setStatus(statusEl, t('正在识别二维码图片…'));
      const res = await controller.pickAndDecodeQrImage();
      if (res?.cancelled) { setStatus(statusEl, ''); return; }
      if (res?.ok && res.bindCode) {
        codeInput.value = res.bindCode;
        setStatus(statusEl, t('已识别绑定二维码，正在绑定…'));
        await doSubmit();
      } else {
        setStatus(statusEl, res?.message || t('二维码识别失败，请手工粘贴绑定码'), true);
      }
    });

    scanBtn.addEventListener('click', () => {
      void startCameraScan({
        box: scanBox,
        video: scanVideo,
        statusEl: scanStatus,
        formStatusEl: statusEl,
        inputEl: codeInput,
        onRecognized: () => {
          setStatus(statusEl, t('摄像头已识别二维码，正在绑定…'));
          void doSubmit();
        },
      });
    });

    scanCancel.addEventListener('click', () => {
      stopCameraScan();
      setStatus(statusEl, t('已取消扫码'));
    });
  }

  wireBindForm({
    form: els.firstForm,
    deviceInput: els.firstDeviceName,
    codeInput: els.firstBindCode,
    originInput: els.firstOrigin,
    nameInput: els.firstConsoleName,
    pickBtn: els.firstPickQr,
    scanBtn: els.firstScanQr,
    submitBtn: els.firstSubmit,
    scanBox: els.firstScanBox,
    scanVideo: els.firstScanVideo,
    scanStatus: els.firstScanStatus,
    scanCancel: els.firstScanCancel,
    statusEl: els.firstStatus,
  });

  wireBindForm({
    form: els.multiForm,
    deviceInput: els.multiDeviceName,
    codeInput: els.multiBindCode,
    originInput: els.multiOrigin,
    nameInput: els.multiConsoleName,
    pickBtn: els.multiPickQr,
    scanBtn: els.multiScanQr,
    submitBtn: els.multiSubmit,
    scanBox: els.multiScanBox,
    scanVideo: els.multiScanVideo,
    scanStatus: els.multiScanStatus,
    scanCancel: els.multiScanCancel,
    statusEl: els.multiStatus,
  });

  els.btnGoBind.addEventListener('click', () => { void controller.showManageView(); });
  els.btnDownloads?.addEventListener('click', () => {
    const nextOpen = !Boolean(currentState?.downloads?.panelOpen);
    showDownloadsFeedback('');
    void controller.setDownloadsPanelOpen(nextOpen);
  });
  els.btnDownloadsClose?.addEventListener('click', () => {
    showDownloadsFeedback('');
    void controller.setDownloadsPanelOpen(false);
  });
  els.downloadsBackdrop?.addEventListener('click', () => {
    showDownloadsFeedback('');
    void controller.setDownloadsPanelOpen(false);
  });
  els.btnOpenDownloadFolder?.addEventListener('click', async () => {
    const res = await controller.openDownloadsFolder();
    if (res && res.ok === false) showDownloadsFeedback(res.error || t('无法打开下载文件夹'), true);
  });
  els.btnClearDownloads?.addEventListener('click', () => {
    showDownloadsFeedback('');
    void controller.clearDownloads();
  });
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape' && currentState?.downloads?.panelOpen) {
      showDownloadsFeedback('');
      void controller.setDownloadsPanelOpen(false);
    }
  });
  els.btnNotifyPerm?.addEventListener('click', () => { void controller.openNotificationSettings(); });
  els.btnOpenNotifySettings.addEventListener('click', () => { void controller.openNotificationSettings(); });
  els.btnRetryTab.addEventListener('click', () => {
    if (currentState?.activeConsoleId) void controller.reconnectTab(currentState.activeConsoleId);
  });
  els.btnSwitchTab?.addEventListener('click', () => { void controller.showManageView(); });
  els.startupGuideEnable?.addEventListener('click', async () => {
    els.startupGuideEnable.disabled = true;
    els.startupGuideSkip.disabled = true;
    setStatus(els.startupGuideStatus, t('正在调起系统验证…'));
    try {
      const res = await api.setLocalPreferences?.({ startupLockEnabled: true });
      if (!res?.ok) setStatus(els.startupGuideStatus, res?.code === 'AUTH_FAILED' ? t('未完成验证，启动锁未开启') : res?.error || t('未完成验证，启动锁未开启'), true);
      else setStatus(els.startupGuideStatus, '');
    } catch { setStatus(els.startupGuideStatus, t('无法打开系统验证，请重试。'), true); }
    finally { els.startupGuideEnable.disabled = false; els.startupGuideSkip.disabled = false; }
  });
  els.startupGuideSkip?.addEventListener('click', async () => {
    els.startupGuideSkip.disabled = true;
    try { await api.setLocalPreferences?.({ startupLockSkip: true }); }
    catch { setStatus(els.startupGuideStatus, t('保存本机偏好失败，请重试。'), true); }
    finally { els.startupGuideSkip.disabled = false; }
  });
  els.chkStartupLock?.addEventListener('change', async () => {
    setStatus(els.startupLockStatus, '');
    try {
      const res = await api.setLocalPreferences?.({ startupLockEnabled: Boolean(els.chkStartupLock.checked) });
      if (!res?.ok) {
        els.chkStartupLock.checked = Boolean(res?.settings?.startupLockEnabled);
        setStatus(els.startupLockStatus, res?.code === 'AUTH_FAILED' ? t('未完成验证，启动锁未开启') : res?.error || t('未完成验证，启动锁未开启'), true);
      }
    } catch { setStatus(els.startupLockStatus, t('设置失败，请重试。'), true); }
  });
  els.selFontScale?.addEventListener('change', async () => {
    try { await api.setLocalPreferences?.({ fontScale: Number(els.selFontScale.value) }); }
    catch { setStatus(els.startupLockStatus, t('字号设置失败，请重试。'), true); }
  });
  els.chkLaunchLogin.addEventListener('change', () => {
    void controller.setLaunchAtLogin(els.chkLaunchLogin.checked);
  });
  els.btnQuitApp.addEventListener('click', () => { void controller.quitApp(); });
  els.btnDesktopCheckUpdate?.addEventListener('click', () => { void controller.checkDesktopUpdate(); });
  els.btnDesktopDownloadDmg?.addEventListener('click', () => { void controller.downloadDesktopUpdate(); });
  els.btnDesktopSwitchSource?.addEventListener('click', () => {
    const nextSource = currentState?.desktopUpdate?.source === 'oss' ? 'github' : 'oss';
    void controller.checkDesktopUpdate({ source: nextSource });
  });
  els.btnDesktopRevealDmg?.addEventListener('click', () => { void controller.revealDesktopUpdate(); });

  // 阻止拖放文件落到表单外导致 Electron 壳窗口导航丢失界面
  window.addEventListener('dragover', event => { event.preventDefault(); });
  window.addEventListener('drop', event => { event.preventDefault(); });

  onLangChange(language => {
    if (!applyingLanguage) {
      const previous = currentState?.settings?.language;
      Promise.resolve().then(() => api.setLanguage(language)).then(result => {
        if (result?.ok === false) throw new Error(result.error || 'language preference rejected');
      }).catch(error => {
        if ((previous === 'zh' || previous === 'en') && getLang() === language) {
          applyingLanguage = true;
          try { setLang(previous); } finally { applyingLanguage = false; }
        }
        console.error('[language]', error);
        window.alert(t('无法保存语言设置，请重试。'));
      });
    }
    if (currentState) render(currentState, { syncLanguage: false });
  });
  api.onStateChange(render);
  void api.getState().then(render);
}

if (typeof document !== 'undefined' && typeof window !== 'undefined' && window.nomotoShell) {
  mountShellUi();
}
