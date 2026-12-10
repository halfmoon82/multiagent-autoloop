// Electron Preload 桥接：严格按加载来源隔离权限。
// - 桌面壳页面（shell.html）仅获得受白名单约束的 window.nomotoShell，绝不暴露明文设备令牌或原生 fs/ipcRenderer。
// - 各控制台 WebContentsView 页面仅获得最小 window.nomotoDesktop（通知权限状态与打开系统设置），无法访问壳状态或其他控制台。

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
    unbindConsole: consoleId => ipcRenderer.invoke('desktop:unbind-console', consoleId),
    renameConsole: (consoleId, name) => ipcRenderer.invoke('desktop:rename-console', { consoleId, name }),
    openTab: consoleId => ipcRenderer.invoke('desktop:open-tab', consoleId),
    switchTab: consoleId => ipcRenderer.invoke('desktop:switch-tab', consoleId),
    closeTab: consoleId => ipcRenderer.invoke('desktop:close-tab', consoleId),
    reconnectTab: consoleId => ipcRenderer.invoke('desktop:reconnect-tab', consoleId),
    showManageView: () => ipcRenderer.invoke('desktop:show-manage-view'),
    pickQrImage: () => ipcRenderer.invoke('desktop:pick-qr-image'),
    openNotificationSettings: () => ipcRenderer.invoke('desktop:open-notification-settings'),
    setLaunchAtLogin: enabled => ipcRenderer.invoke('desktop:set-launch-at-login', Boolean(enabled)),
    quitApp: () => ipcRenderer.invoke('desktop:quit'),
    getNotificationPermission: () => nomotoDesktop.getNotificationPermission(),
  });

  return { nomotoDesktop, nomotoShell };
}

// Electron 渲染进程自动装配（在 Node 单元测试环境下静默跳过）
if (typeof process !== 'undefined' && process.versions?.electron && typeof window !== 'undefined') {
  const electronMod = await import('electron');
  const electron = electronMod?.ipcRenderer ? electronMod : (electronMod?.default || electronMod);
  const href = String(window.location?.href || '');
  const isShell = href.startsWith('file:') && /\/shell\.html(?:[?#]|$)/.test(href);
  const api = createPreloadApi({ ipcRenderer: electron.ipcRenderer, isShell });
  electron.contextBridge.exposeInMainWorld('nomotoDesktop', api.nomotoDesktop);
  if (api.nomotoShell) {
    electron.contextBridge.exposeInMainWorld('nomotoShell', api.nomotoShell);
  }
}
