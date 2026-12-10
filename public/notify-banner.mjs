// 界面系统通知权限关闭时的可恢复提示与通知点击直达路由（Spec §2.2.4 / surface rich-notifications）。
// 全程使用 createElement + textContent 安全构建 DOM，零 innerHTML。

export const MACOS_NOTIFICATION_SETTINGS_URL = 'x-apple.systempreferences:com.apple.Notifications-Settings.extension';
export const NOTIFY_ROUTE_EVENT = 'nomoto:notification-route';

function isMacPlatform(platform = '') {
  return /mac|darwin/i.test(String(platform || ''));
}

export function evaluateNotifyPermissionState({ permission, bridgePermission = null, platform = '' } = {}) {
  const effective = bridgePermission === false || bridgePermission === 'denied'
    ? 'denied'
    : (bridgePermission === true || bridgePermission === 'granted' ? 'granted' : String(permission || 'default'));
  const denied = effective === 'denied';
  const mac = isMacPlatform(platform);
  return {
    state: effective,
    denied,
    title: '权限关闭时的可恢复提示：',
    message: mac ? 'Mac 通知权限已关闭，无法弹窗提醒。' : '系统通知权限已关闭，无法弹窗提醒。',
    actionLabel: '前往系统设置开启',
    settingsUrl: MACOS_NOTIFICATION_SETTINGS_URL,
  };
}

function escapeAttrValue(win, value) {
  const esc = win?.CSS?.escape || globalThis.CSS?.escape;
  return typeof esc === 'function' ? esc(String(value)) : String(value).replace(/["\\]/g, '\\$&');
}

export function routeFromNotificationClick(win, payload = {}) {
  if (!win || typeof win !== 'object') return false;
  const route = (payload && typeof payload === 'object' && (payload.route || payload.click)) || payload;
  if (!route || typeof route !== 'object') return false;
  const page = String(route.page || route.view || '').trim();
  const view = page === 'todos' || page === 'cards'
    ? 'cards'
    : (page === 'session' || page === 'sessions' ? 'sessions' : (page ? 'overview' : ''));
  if (!view) return false;
  const targetUrl = String(payload?.targetUrl || payload?.deepLink || `#${view}`);
  try {
    const doc = win.document;
    const navBtn = doc?.querySelector?.(`[data-view="${view}"]`);
    if (navBtn && typeof navBtn.click === 'function') navBtn.click();
    if (view === 'sessions' && route.sessionId && doc?.querySelector) {
      const sid = escapeAttrValue(win, route.sessionId);
      const item = doc.querySelector(`.session-item[data-session="${sid}"]`);
      const kind = item?.dataset?.kind;
      if (kind) doc.querySelector(`.session-kind-tabs [data-kind="${escapeAttrValue(win, kind)}"]`)?.click?.();
      doc.querySelector(`[data-action="select-session"][data-id="${sid}"]`)?.click?.();
    } else if (view === 'cards' && route.cardId !== undefined && route.cardId !== null && doc?.querySelector) {
      const cid = escapeAttrValue(win, route.cardId);
      doc.querySelector(`.decision-card[data-card="${cid}"]`)?.scrollIntoView?.({ block: 'nearest' });
    }
    if (win.location && typeof win.location === 'object') {
      const hashIndex = targetUrl.indexOf('#');
      win.location.hash = hashIndex >= 0 ? targetUrl.slice(hashIndex) : `#${view}`;
    }
    const Ctor = win.CustomEvent || globalThis.CustomEvent;
    if (Ctor && typeof win.dispatchEvent === 'function') {
      win.dispatchEvent(new Ctor(NOTIFY_ROUTE_EVENT, { detail: { view, route, targetUrl } }));
    }
  } catch {
    return false;
  }
  return true;
}

export function mountNotifyPermissionBanner({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  container = null,
  openSettings = null,
} = {}) {
  if (!doc || !win) return null;
  const host = container || doc.querySelector?.('main');
  if (!host) return null;
  const existing = doc.getElementById?.('notify-permission-banner');
  if (existing) existing.remove?.();

  const banner = doc.createElement('div');
  banner.className = 'notice';
  banner.setAttribute('id', 'notify-permission-banner');
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-notify-permission-banner', 'true');
  banner.style.display = 'none';
  banner.style.alignItems = 'center';
  banner.style.justifyContent = 'space-between';
  banner.style.gap = '12px';
  banner.style.flexWrap = 'wrap';
  banner.hidden = true;

  const copyWrap = doc.createElement('span');
  const strong = doc.createElement('strong');
  const textNode = doc.createElement('span');
  copyWrap.appendChild(strong);
  copyWrap.appendChild(textNode);

  const actionBtn = doc.createElement('button');
  actionBtn.className = 'button secondary';
  actionBtn.setAttribute('type', 'button');

  banner.appendChild(copyWrap);
  banner.appendChild(actionBtn);

  if (typeof host.insertBefore === 'function' && host.children?.length) {
    host.insertBefore(banner, host.children[0]);
  } else {
    host.appendChild(banner);
  }

  const readState = () => {
    const desktopBridge = win.nomotoDesktop || win.AutoloopDesktop || null;
    const bridgePermission = typeof desktopBridge?.getNotificationPermission === 'function'
      ? desktopBridge.getNotificationPermission()
      : (desktopBridge?.notificationPermission ?? null);
    const permission = win.Notification?.permission ?? 'default';
    const platform = win.navigator?.userAgentData?.platform || win.navigator?.platform || '';
    return evaluateNotifyPermissionState({ permission, bridgePermission, platform });
  };

  const refresh = () => {
    let status;
    try { status = readState(); } catch { status = { denied: false }; }
    if (!status.denied) {
      banner.hidden = true;
      banner.style.display = 'none';
      return status;
    }
    strong.textContent = status.title;
    textNode.textContent = status.message;
    actionBtn.textContent = status.actionLabel;
    banner.hidden = false;
    banner.style.display = 'flex';
    return status;
  };

  actionBtn.addEventListener('click', () => {
    try {
      if (typeof openSettings === 'function') { openSettings(MACOS_NOTIFICATION_SETTINGS_URL); return; }
      const desktopBridge = win.nomotoDesktop || win.AutoloopDesktop || null;
      if (typeof desktopBridge?.openNotificationSettings === 'function') {
        desktopBridge.openNotificationSettings();
        return;
      }
      if (typeof win.open === 'function') win.open(MACOS_NOTIFICATION_SETTINGS_URL, '_blank', 'noopener,noreferrer');
    } catch { /* 设置跳转失败不阻塞界面 */ }
  });

  refresh();
  return { element: banner, refresh };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try {
    const controller = mountNotifyPermissionBanner();
    window.addEventListener?.('focus', () => controller?.refresh());
    window.addEventListener?.('nomoto:notification-click', event => routeFromNotificationClick(window, event?.detail || {}));
  } catch { /* 浏览器自动挂载降级不阻断控制台 */ }
}
