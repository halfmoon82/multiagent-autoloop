// 界面系统通知权限关闭时的可恢复提示与通知点击直达路由（Spec §2.2.4 / surface rich-notifications）。
// 全程使用 createElement + textContent 安全构建 DOM，零 innerHTML。
import { t } from './i18n.mjs';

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
    title: t('权限关闭时的可恢复提示：'),
    message: mac ? t('Mac 通知权限已关闭，无法弹窗提醒。') : t('系统通知权限已关闭，无法弹窗提醒。'),
    actionLabel: t('前往系统设置开启'),
    settingsUrl: MACOS_NOTIFICATION_SETTINGS_URL,
  };
}

const VALID_SESSION_KINDS = new Set(['normal', 'scheduling', 'design']);
export const SESSION_KIND_SHORT_LABELS = Object.freeze({ normal: '普通', design: '设计', scheduling: '调度' }); // i18n-ignore: compatibility export
export const SESSION_KIND_BADGES = Object.freeze({ normal: '【普通】', design: '【设计】', scheduling: '【调度】' }); // i18n-key: translated when displayed

const WEB_SECRET_PATTERNS = Object.freeze([
  [/\b(token|password|passwd|secret|api[_-]?key|apikey|private[_-]?key|credentials?|authorization)\s*[:=]\s*\S+/gi, '$1=[已隐藏]'], // i18n-ignore: redaction sentinel
  [/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-)[A-Za-z0-9_\-]+/gi, '[已隐藏]'], // i18n-ignore: redaction sentinel
  [/\bBearer\s+[A-Za-z0-9._\-]+/gi, 'Bearer [已隐藏]'], // i18n-ignore: redaction sentinel
]);

const WEB_GRAPHEME_SEGMENTER = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh', { granularity: 'grapheme' })
  : null;

function toWellFormedWebText(value) {
  const raw = String(value ?? '');
  if (typeof raw.toWellFormed === 'function') return raw.toWellFormed();
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = raw.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { out += raw[i] + raw[i + 1]; i += 1; continue; }
      out += '\ufffd';
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else out += raw[i];
  }
  return out;
}

function cleanWebText(value, max = 240) {
  let text = toWellFormedWebText(value);
  for (const [pattern, replacement] of WEB_SECRET_PATTERNS) text = text.replace(pattern, replacement);
  text = text.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  const units = WEB_GRAPHEME_SEGMENTER
    ? Array.from(WEB_GRAPHEME_SEGMENTER.segment(text), item => item.segment)
    : Array.from(text);
  return units.length <= max ? text : units.slice(0, max).join('');
}

export function formatWebNotificationSubtitle(event = {}, fallbackConsole = '') {
  const src = event && typeof event === 'object' ? event : {};
  const consoleLabel = cleanWebText(src.consoleName, 60) || cleanWebText(fallbackConsole, 60) || t('本机控制台');
  const rawProject = String(src.project ?? src.cwd ?? '').trim().replace(/[/\\]+$/, '');
  const project = cleanWebText(rawProject ? (rawProject.split(/[/\\]/).filter(Boolean).pop() || rawProject) : '', 60) || t('未识别');
  if (String(src.kind || '') === 'session-reply') {
    const rawKind = String(src.sessionType ?? src.sessionKind ?? src.route?.sessionType ?? src.click?.sessionType ?? '').trim();
    const badge = t(SESSION_KIND_BADGES[VALID_SESSION_KINDS.has(rawKind) ? rawKind : 'normal']);
    return `${consoleLabel} · ${project} · ${badge}`;
  }
  const existing = cleanWebText(src.subtitle, 160);
  return existing || `${consoleLabel} · ${project}`;
}

export function renderNotificationBanner(doc, event = {}, { onClick = null, win = null } = {}) {
  if (!doc || typeof doc.createElement !== 'function') return null;
  const src = event && typeof event === 'object' ? event : {};
  const isReply = String(src.kind || '') === 'session-reply';
  const rawKind = String(src.sessionType ?? src.sessionKind ?? src.route?.sessionType ?? src.click?.sessionType ?? '').trim();
  const badge = isReply ? t(SESSION_KIND_BADGES[VALID_SESSION_KINDS.has(rawKind) ? rawKind : 'normal']) : '';
  const banner = doc.createElement('div');
  banner.className = 'notice notify-live-banner';
  banner.setAttribute('role', 'status');
  banner.setAttribute('data-live-notification-banner', 'true');
  if (src.kind) banner.setAttribute('data-notification-kind', String(src.kind));

  const titleEl = doc.createElement('strong');
  titleEl.className = 'notify-banner-title';
  titleEl.textContent = cleanWebText(src.title, 120) || t('NoMoTo 通知');

  const subtitleEl = doc.createElement('div');
  subtitleEl.className = 'notify-banner-subtitle';
  subtitleEl.textContent = formatWebNotificationSubtitle(src);
  if (badge) subtitleEl.setAttribute('data-session-kind-badge', badge);

  const bodyEl = doc.createElement('div');
  bodyEl.className = 'notify-banner-body';
  bodyEl.textContent = cleanWebText(src.shortBody || src.body || '', 240);

  banner.appendChild(titleEl);
  banner.appendChild(subtitleEl);
  banner.appendChild(bodyEl);
  banner.addEventListener('click', () => {
    try {
      if (typeof onClick === 'function') { onClick(src); return; }
      if (win) routeFromNotificationClick(win, src);
    } catch { /* 横幅点击异常不阻塞主界面 */ }
  });
  return banner;
}

function escapeAttrValue(win, value) {
  const esc = win?.CSS?.escape || globalThis.CSS?.escape;
  return typeof esc === 'function' ? esc(String(value)) : String(value).replace(/["\\]/g, '\\$&');
}

export function normalizeNotificationRoute(payload = {}) {
  if (!payload || typeof payload !== 'object') return null;
  const raw = (payload.route && typeof payload.route === 'object' && payload.route)
    || (payload.click && typeof payload.click === 'object' && payload.click)
    || payload;
  if (!raw || typeof raw !== 'object') return null;
  const page = String(raw.page || raw.view || '').trim();
  const view = page === 'todos' || page === 'cards'
    ? 'cards'
    : (page === 'session' || page === 'sessions' ? 'sessions' : (page ? 'overview' : ''));
  if (!view) return null;
  const rawKind = String(
    raw.sessionType ?? raw.sessionKind ?? raw.kind ?? payload.sessionType ?? payload.sessionKind ?? '',
  ).trim();
  const sessionType = VALID_SESSION_KINDS.has(rawKind) ? rawKind : '';
  const cleanId = val => (val !== undefined && val !== null && String(val).trim() !== '' ? String(val).trim() : '');
  const sessionId = cleanId(raw.sessionId ?? payload.sessionId);
  const permissionId = cleanId(raw.permissionId ?? payload.permissionId);
  const cardId = cleanId(raw.cardId ?? payload.cardId);
  const runId = cleanId(raw.runId ?? payload.runId);
  const nodeId = cleanId(raw.nodeId ?? payload.nodeId);
  const targetUrl = String(payload.targetUrl || payload.deepLink || `#${view}`);
  return {
    view,
    targetUrl,
    route: {
      ...raw,
      view,
      ...(sessionId ? { sessionId } : {}),
      ...(sessionType ? { sessionType } : {}),
      ...(permissionId ? { permissionId } : {}),
      ...(cardId ? { cardId } : {}),
      ...(runId ? { runId } : {}),
      ...(nodeId ? { nodeId } : {}),
    },
  };
}

function parseNotificationRouteFromHash(rawHash = '') {
  const hash = String(rawHash || '').trim();
  const qIndex = hash.indexOf('?');
  if (!hash.startsWith('#') || qIndex <= 1) return null;
  const viewPart = hash.slice(1, qIndex).trim();
  const params = new URLSearchParams(hash.slice(qIndex + 1));
  if (!['sessionId', 'cardId', 'runId', 'nodeId', 'permissionId', 'sessionType'].some(k => params.has(k))) {
    return null;
  }
  return {
    route: {
      page: params.get('page') || viewPart,
      view: viewPart,
      sessionId: params.get('sessionId') ?? undefined,
      sessionType: params.get('sessionType') ?? undefined,
      permissionId: params.get('permissionId') ?? undefined,
      cardId: params.get('cardId') ?? undefined,
      runId: params.get('runId') ?? undefined,
      nodeId: params.get('nodeId') ?? undefined,
    },
    targetUrl: `#${viewPart}`,
  };
}

function showFallbackNotice(doc, text) {
  const box = doc?.getElementById?.('notice') || doc?.querySelector?.('#notice');
  if (!box) return;
  box.classList?.remove?.('error');
  box.textContent = text;
  box.hidden = false;
}

function finalizeRouteEvent(win, finalView, route, targetUrl, extra = {}) {
  if (win.location && typeof win.location === 'object') {
    if (extra.fallback || (route?.view && finalView !== route.view)) {
      win.location.hash = `#${extra.fallback ? 'overview' : finalView}`;
    } else {
      const hashIndex = targetUrl.indexOf('#');
      win.location.hash = hashIndex >= 0 ? targetUrl.slice(hashIndex) : `#${finalView}`;
    }
  }
  const Ctor = win.CustomEvent || globalThis.CustomEvent;
  if (Ctor && typeof win.dispatchEvent === 'function') {
    win.dispatchEvent(new Ctor(NOTIFY_ROUTE_EVENT, {
      detail: { view: finalView, route, targetUrl, ...extra },
    }));
  }
}

export function routeFromNotificationClick(win, payload = {}) {
  if (!win || typeof win !== 'object') return false;
  if ('__nomotoPendingNotificationRoute' in win) win.__nomotoPendingNotificationRoute = null;
  const normalized = normalizeNotificationRoute(payload);
  if (!normalized) return false;
  const { view, route, targetUrl } = normalized;
  try {
    if (typeof win.__nomotoRouteNotification === 'function') {
      const outcome = win.__nomotoRouteNotification({ view, route, targetUrl, payload });
      if (outcome && outcome.pending && typeof outcome.promise?.then === 'function') {
        outcome.promise.then(
          res => {
            if (!res?.superseded) finalizeRouteEvent(win, res?.view || view, route, targetUrl, res || {});
          },
          () => finalizeRouteEvent(win, 'overview', route, targetUrl, { located: false, fallback: true }),
        );
      } else if (!outcome?.superseded) {
        finalizeRouteEvent(win, outcome?.view || view, route, targetUrl, outcome || {});
      }
      return true;
    }

    const doc = win.document;
    const navBtn = doc?.querySelector?.(`[data-view="${view}"]`);
    if (navBtn && typeof navBtn.click === 'function') navBtn.click();
    let finalView = view;
    let fallback = false;
    if (view === 'sessions' && route.sessionId && doc?.querySelector) {
      const sid = escapeAttrValue(win, route.sessionId);
      const kind = route.sessionType || doc.querySelector(`.session-item[data-session="${sid}"]`)?.dataset?.kind || '';
      if (kind) doc.querySelector(`.session-kind-tabs [data-kind="${escapeAttrValue(win, kind)}"]`)?.click?.();
      let selectBtn = doc.querySelector(`[data-action="select-session"][data-id="${sid}"]`);
      if (!selectBtn && typeof doc.querySelectorAll === 'function') {
        for (const tabBtn of doc.querySelectorAll('.session-kind-tabs [data-kind]') || []) {
          if (kind && tabBtn?.dataset?.kind === kind) continue;
          tabBtn?.click?.();
          selectBtn = doc.querySelector(`[data-action="select-session"][data-id="${sid}"]`);
          if (selectBtn) break;
        }
      }
      if (selectBtn) {
        selectBtn.click?.();
        if (route.permissionId) {
          const pid = escapeAttrValue(win, route.permissionId);
          doc.querySelector(`.permission-card[data-permission="${pid}"]`)?.scrollIntoView?.({ block: 'nearest' });
        }
      } else if (doc.querySelector('#session-items')) {
        finalView = 'overview';
        fallback = true;
        doc.querySelector('[data-view="overview"]')?.click?.();
        showFallbackNotice(doc, t('该通知对应的会话已结束或不存在，已返回总览。'));
      }
    } else if (view === 'cards' && route.cardId && doc?.querySelector) {
      const cid = escapeAttrValue(win, route.cardId);
      const cardEl = doc.querySelector(`.decision-card[data-card="${cid}"]`);
      if (cardEl) {
        cardEl.scrollIntoView?.({ block: 'nearest' });
      } else if (doc.querySelector('#cards-list')) {
        finalView = 'overview';
        fallback = true;
        doc.querySelector('[data-view="overview"]')?.click?.();
        showFallbackNotice(doc, t('该通知对应的待处理事项已处理或不存在，已返回总览。'));
      }
    }
    finalizeRouteEvent(win, finalView, route, targetUrl, { located: !fallback, fallback });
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

export function mountLiveNotificationBanner({
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  container = null,
  onClick = null,
} = {}) {
  if (!doc || !win) return null;
  const host = container || doc.querySelector?.('main');
  if (!host) return null;
  let current = null;
  const clear = () => {
    if (current) { current.remove?.(); current = null; }
  };
  const show = event => {
    clear();
    const banner = renderNotificationBanner(doc, event, { onClick, win });
    if (!banner) return null;
    if (typeof host.insertBefore === 'function' && host.children?.length) {
      host.insertBefore(banner, host.children[0]);
    } else {
      host.appendChild(banner);
    }
    current = banner;
    return banner;
  };
  const onNotify = ev => show(ev?.detail || {});
  win.addEventListener?.('nomoto:notification', onNotify);
  return {
    show,
    clear,
    dispose: () => {
      win.removeEventListener?.('nomoto:notification', onNotify);
      clear();
    },
  };
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  try {
    const controller = mountNotifyPermissionBanner();
    mountLiveNotificationBanner();
    window.addEventListener?.('focus', () => controller?.refresh());
    window.addEventListener?.('nomoto:notification-click', event => routeFromNotificationClick(window, event?.detail || {}));
    if (window.__nomotoPendingNotificationRoute) {
      const pending = window.__nomotoPendingNotificationRoute;
      window.__nomotoPendingNotificationRoute = null;
      routeFromNotificationClick(window, pending);
    } else {
      const hashRoute = parseNotificationRouteFromHash(window.location?.hash);
      if (hashRoute) routeFromNotificationClick(window, hashRoute);
    }
  } catch { /* 浏览器自动挂载降级不阻断控制台 */ }
}
