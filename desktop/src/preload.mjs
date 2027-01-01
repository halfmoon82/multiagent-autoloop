// Electron Preload 桥接：严格按加载来源隔离权限。
// - 桌面壳页面（shell.html）仅获得受白名单约束的 window.nomotoShell，绝不暴露明文设备令牌或原生 fs/ipcRenderer。
// - 各控制台 WebContentsView 页面仅获得最小 window.nomotoDesktop（通知权限状态与打开系统设置），无法访问壳状态或其他控制台。
import { createRequire } from 'node:module';
import { translateFor } from '../../mobile/src/core/i18n.mjs';

export function isShellLocation(href, moduleUrl = import.meta.url) {
  const raw = String(href || '').trim();
  if (!raw.startsWith('file:')) return false;
  const expected = new URL('./shell.html', moduleUrl).href;
  return raw.split(/[?#]/)[0] === expected;
}

export function createPreloadApi({ ipcRenderer, isShell = false, getPermission = null } = {}) {
  if (!ipcRenderer || typeof ipcRenderer.invoke !== 'function') {
    throw new TypeError('createPreloadApi 需要 ipcRenderer');
  }

  let cachedPermission = 'granted';

  const nomotoDesktop = Object.freeze({
    isDesktop: true,
    platform: 'darwin',
    getNotificationPermission() {
      if (typeof getPermission === 'function') return getPermission();
      return cachedPermission;
    },
    openNotificationSettings() {
      return ipcRenderer.invoke('desktop:open-notification-settings');
    },
    onLanguageChange(listener) {
      if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
      const wrapped = (_event, value) => { if (value === 'zh' || value === 'en') listener(value); };
      ipcRenderer.on('desktop:language', wrapped);
      return () => ipcRenderer.removeListener?.('desktop:language', wrapped);
    },
  });

  if (typeof ipcRenderer.on === 'function') {
    ipcRenderer.on('desktop:notification-permission', (_event, value) => {
      if (typeof value === 'string' && value) cachedPermission = value;
    });
  }

  if (!isShell) {
    return { nomotoDesktop };
  }

  const nomotoShell = Object.freeze({
    getState: () => ipcRenderer.invoke('desktop:get-state'),
    unlock: () => ipcRenderer.invoke('desktop:unlock'),
    setLocalPreferences: patch => ipcRenderer.invoke('desktop:set-local-prefs', patch || {}),
    setLanguage: language => ipcRenderer.invoke('desktop:set-language', language),
    onStateChange(listener) {
      if (typeof listener !== 'function' || typeof ipcRenderer.on !== 'function') return () => {};
      const wrapped = (_event, state) => listener(state);
      ipcRenderer.on('desktop:state-changed', wrapped);
      return () => {
        if (typeof ipcRenderer.removeListener === 'function') {
          ipcRenderer.removeListener('desktop:state-changed', wrapped);
        }
      };
    },
    bindConsole: payload => ipcRenderer.invoke('desktop:bind-console', payload),
    bindLocalConsole: payload => ipcRenderer.invoke('desktop:bind-local-console', payload),
    discoverWifiConsoles: opts => ipcRenderer.invoke('desktop:discover-wifi-consoles', opts),
    pairWifiConsole: payload => ipcRenderer.invoke('desktop:pair-wifi-console', payload),
    unbindConsole: consoleId => ipcRenderer.invoke('desktop:unbind-console', consoleId),
    renameConsole: (consoleId, name) => ipcRenderer.invoke('desktop:rename-console', { consoleId, name }),
    openTab: consoleId => ipcRenderer.invoke('desktop:open-tab', consoleId),
    switchTab: consoleId => ipcRenderer.invoke('desktop:switch-tab', consoleId),
    closeTab: consoleId => ipcRenderer.invoke('desktop:close-tab', consoleId),
    reconnectTab: consoleId => ipcRenderer.invoke('desktop:reconnect-tab', consoleId),
    showManageView: () => ipcRenderer.invoke('desktop:show-manage-view'),
    pickQrImage: () => ipcRenderer.invoke('desktop:pick-qr-image'),
    openNotificationSettings: () => ipcRenderer.invoke('desktop:open-notification-settings'),
    getDownloads: () => ipcRenderer.invoke('desktop:get-downloads'),
    setDownloadsPanelOpen: open => ipcRenderer.invoke('desktop:set-downloads-panel-open', Boolean(open)),
    cancelDownload: id => ipcRenderer.invoke('desktop:cancel-download', id),
    retryDownload: id => ipcRenderer.invoke('desktop:retry-download', id),
    openDownload: id => ipcRenderer.invoke('desktop:open-download', id),
    revealDownload: id => ipcRenderer.invoke('desktop:reveal-download', id),
    openDownloadsFolder: () => ipcRenderer.invoke('desktop:open-downloads-folder'),
    clearDownloads: () => ipcRenderer.invoke('desktop:clear-downloads'),
    checkDesktopUpdate: payload => ipcRenderer.invoke('desktop:check-update', payload),
    downloadDesktopUpdate: payload => ipcRenderer.invoke('desktop:download-update', payload),
    revealDesktopUpdate: () => ipcRenderer.invoke('desktop:reveal-update'),
    openDesktopReleaseUrl: url => ipcRenderer.invoke('desktop:open-release-url', url),
    setLaunchAtLogin: enabled => ipcRenderer.invoke('desktop:set-launch-at-login', Boolean(enabled)),
    quitApp: () => ipcRenderer.invoke('desktop:quit'),
    getNotificationPermission: () => nomotoDesktop.getNotificationPermission(),
  });

  return { nomotoDesktop, nomotoShell };
}

export function wireShellVpnUi({ doc, api }) {
  if (!doc || !api) return;
  const $ = id => doc.getElementById(id);
  const tr = (key, ...args) => translateFor(doc.documentElement?.lang === 'en' ? 'en' : 'zh', key, ...args);
  const localizedLines = new Map();

  function setLine(el, text, isErr = false) {
    if (!el) return;
    localizedLines.delete(el);
    el.textContent = text || '';
    el.classList?.toggle?.('error', Boolean(isErr));
  }
  function setLocalizedLine(el, key, args = [], isErr = false) {
    if (!el) return;
    setLine(el, tr(key, ...args), isErr);
    localizedLines.set(el, { key, args });
  }
  doc.defaultView?.addEventListener?.('console-langchange', () => {
    for (const [el, { key, args }] of localizedLines) el.textContent = tr(key, ...args);
  });

  function wireEntry(prefix) {
    const discoverBtn = $(`${prefix}-wifi-discover`);
    const discoverStatus = $(`${prefix}-wifi-status`);
    const pinInput = $(`${prefix}-wifi-pin`);
    const pinBtn = $(`${prefix}-wifi-bind`);
    const pasteBtn = $(`${prefix}-paste-bind`);
    const form = $(`${prefix}-bind-form`);
    const codeInput = $(`${prefix}-bind-code`);
    const originInput = $(`${prefix}-fallback-origin`);
    const deviceInput = $(`${prefix}-device-name`);
    const nameInput = $(`${prefix}-console-name`);
    const statusEl = $(`${prefix}-bind-status`);
    const tabWifi = $(`${prefix}-tab-wifi`);
    const tabRemote = $(`${prefix}-tab-remote`);
    const tabLocal = $(`${prefix}-tab-local`);
    const panelWifi = $(`${prefix}-panel-wifi`);
    const panelLocal = $(`${prefix}-panel-local`);
    const connectLocalBtn = $(`${prefix}-connect-local`) || $(`${prefix}-local-connect`);
    let discovered = null;

    const selectMode = mode => {
      for (const [key, tab] of [['wifi', tabWifi], ['remote', tabRemote], ['local', tabLocal]]) {
        if (!tab) continue;
        const active = key === mode;
        tab.setAttribute?.('aria-selected', active ? 'true' : 'false');
        tab.classList?.toggle?.('primary', active);
      }
      if (panelWifi) panelWifi.hidden = mode !== 'wifi';
      if (form) form.hidden = mode !== 'remote';
      if (panelLocal) panelLocal.hidden = mode !== 'local';
    };
    tabWifi?.addEventListener('click', () => selectMode('wifi'));
    tabRemote?.addEventListener('click', () => selectMode('remote'));
    tabLocal?.addEventListener('click', () => selectMode('local'));

    const connectLocal = async () => {
      setLocalizedLine(statusEl, '正在连接本机控制台…');
      try {
        await api.bindLocalConsole({
          origin: String(originInput?.value || '').trim(),
          deviceName: String(deviceInput?.value || '').trim(),
          consoleName: String(nameInput?.value || '').trim(),
        });
        setLocalizedLine(statusEl, '本机控制台已连接');
      } catch (err) {
        if (err?.message) setLine(statusEl, err.message, true); else setLocalizedLine(statusEl, '本机连接失败', [], true);
      }
    };
    connectLocalBtn?.addEventListener('click', connectLocal);
    originInput?.addEventListener?.('keydown', ev => {
      if (ev?.key === 'Enter') {
        ev.preventDefault?.();
        void connectLocal();
      }
    });

    discoverBtn?.addEventListener('click', async () => {
      setLocalizedLine(discoverStatus, '正在扫描同 Wi-Fi 控制台…');
      try {
        const res = await api.discoverWifiConsoles({});
        if (res?.found) {
          discovered = res;
          setLocalizedLine(discoverStatus, '已发现同 Wi-Fi 控制台：「{0}」，请输入 6 位对位码', [res.consoleName || 'NoMoTo 控制台']);
        } else {
          setLocalizedLine(discoverStatus, '未发现开启 10 分钟配对窗口的同 Wi-Fi 控制台');
        }
      } catch (err) {
        if (err?.message) setLine(discoverStatus, err.message, true); else setLocalizedLine(discoverStatus, '同 Wi-Fi 扫描失败', [], true);
      }
    });

    pinBtn?.addEventListener('click', async () => {
      const pairCode = String(pinInput?.value || '').trim();
      setLocalizedLine(statusEl, '正在通过同 Wi-Fi 6 位码加密配对…');
      try {
        await api.pairWifiConsole({
          pairCode,
          host: discovered?.host || '127.0.0.1',
          tcpPort: discovered?.tcpPort || null,
          udpPort: discovered?.udpPort || null,
          deviceName: String(deviceInput?.value || '').trim(),
          consoleName: String(nameInput?.value || '').trim(),
        });
        if (pinInput) pinInput.value = '';
        setLocalizedLine(statusEl, '同 Wi-Fi 6 位码绑定成功，已同时开通内外网凭证');
      } catch (err) {
        if (err?.message) setLine(statusEl, err.message, true); else setLocalizedLine(statusEl, '6 位码配对失败，请核对电脑屏幕数字', [], true);
      }
    });

    pasteBtn?.addEventListener('click', async () => {
      let code = String(codeInput?.value || '').trim();
      if (!code && typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
        try {
          code = (await navigator.clipboard.readText()).trim();
          if (code && codeInput) codeInput.value = code;
        } catch { /* ignore */ }
      }
      if (!code) {
        setLocalizedLine(statusEl, '请先复制并粘贴完整备用绑定码', [], true);
        return;
      }
      setLocalizedLine(statusEl, '正在通过备用完整绑定码连接…');
      try {
        await api.bindConsole({
          bindCode: code,
          fallbackOrigin: '',
          deviceName: String(deviceInput?.value || '').trim(),
          consoleName: String(nameInput?.value || '').trim(),
        });
        if (codeInput) codeInput.value = '';
        setLocalizedLine(statusEl, '绑定成功，已在新标签打开控制台');
      } catch (err) {
        if (err?.message) setLine(statusEl, err.message, true); else setLocalizedLine(statusEl, '备用绑定码连接失败', [], true);
      }
    });

    // 捕获阶段优先接管官方免域名通道绑定串（autoloop://bind?route=...），兼容旧版 shell.mjs 表单校验
    form?.addEventListener('submit', async ev => {
      const code = String(codeInput?.value || '').trim();
      if (!code.startsWith('autoloop://bind?') || !code.includes('route=')) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
      setLocalizedLine(statusEl, '正在连接官方免域名应用级 VPN 通道…');
      try {
        await api.bindConsole({
          bindCode: code,
          fallbackOrigin: '',
          deviceName: String(deviceInput?.value || '').trim(),
          consoleName: String(nameInput?.value || '').trim(),
        });
        if (codeInput) codeInput.value = '';
        setLocalizedLine(statusEl, '绑定成功，已在新标签打开控制台');
      } catch (err) {
        if (err?.message) setLine(statusEl, err.message, true); else setLocalizedLine(statusEl, '绑定失败，请检查绑定码是否有效', [], true);
      }
    }, true);
  }

  wireEntry('first');
  wireEntry('multi');

  const routeBadge = $('active-route-badge');
  const routeLabels = new Set(['点对点直连', '官方兜底中转', '目标电脑离线', '自有域名', '本机连接', '需要重新绑定']);
  let activeRouteLabel = '';
  const renderRoute = () => {
    if (routeBadge && activeRouteLabel) routeBadge.textContent = routeLabels.has(activeRouteLabel) ? tr(activeRouteLabel) : activeRouteLabel;
  };
  doc.defaultView?.addEventListener?.('console-langchange', renderRoute);
  api.onStateChange(state => {
    if (!routeBadge || !state) return;
    const activeTab = (state.tabs || []).find(t => t.active) || null;
    if (state.uiMode !== 'tabs' || !activeTab) {
      routeBadge.hidden = true;
      return;
    }
    routeBadge.hidden = false;
    activeRouteLabel = activeTab.routeLabel || '需要重新绑定';
    routeBadge.dataset.routeLabel = activeRouteLabel;
    renderRoute();
  });
}

// Electron 渲染进程同步装配（避免顶层 await 与 shell.mjs 竞态；Node 单元测试环境下静默跳过）
if (typeof process !== 'undefined' && process.versions?.electron && typeof window !== 'undefined') {
  const require = createRequire(import.meta.url);
  const electron = require('electron');
  const isShell = isShellLocation(window.location?.href, import.meta.url);
  const api = createPreloadApi({ ipcRenderer: electron.ipcRenderer, isShell });
  electron.contextBridge.exposeInMainWorld('nomotoDesktop', api.nomotoDesktop);
  if (api.nomotoShell) {
    electron.contextBridge.exposeInMainWorld('nomotoShell', api.nomotoShell);
    if (document.readyState === 'loading') {
      window.addEventListener('DOMContentLoaded', () => wireShellVpnUi({ doc: document, api: api.nomotoShell }), { once: true });
    } else {
      wireShellVpnUi({ doc: document, api: api.nomotoShell });
    }
  }
}
