// 手机 App 会话插件（MCP / MCP Apps）纯逻辑、设备鉴权客户端与「对话 ↔ 插件面板」双页横滑状态机。
// 不依赖 node: 内置模块，供浏览器（/mobile/src/features/session-plugins/index.mjs）与 Node 单测共用。
import { createSwipeGesture, SWIPE_RESULTS } from '../tab-swipe/gesture.mjs';
import { isHorizontallyScrollable } from '../tab-swipe/dom.mjs';

export const MOBILE_PLUGIN_PAGES = Object.freeze({
  CHAT: 'chat',
  PANEL: 'panel',
});

export const MOBILE_PLUGIN_SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";

export const ALLOWED_MOBILE_BRIDGE_METHODS = new Set([
  'ui/initialize',
  'ui/notifications/initialized',
  'ui/notifications/size-changed',
  'tools/call',
  'ui/message',
]);

export function enabledPanelPlugins(plugins) {
  return (Array.isArray(plugins) ? plugins : []).filter(item => Boolean(item && item.enabled === true && item.hasPanel === true));
}

export function hasEnabledPanelPlugin(plugins) {
  return enabledPanelPlugins(plugins).length > 0;
}

export function resolveActivePanelPlugin(plugins, currentId = null) {
  const list = enabledPanelPlugins(plugins);
  if (!list.length) return null;
  if (currentId) {
    const matched = list.find(item => item.id === currentId);
    if (matched) return matched;
  }
  return list[0];
}

// 客户端纵深防御：再次剥离插件自带 CSP meta 并注入严格无外连沙箱 CSP（配合 <iframe sandbox="allow-scripts" srcdoc="...">）。
export function sanitizePluginSrcdoc(rawHtml) {
  const cleaned = String(rawHtml ?? '').replace(
    /<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi,
    '',
  );
  const meta = `<meta http-equiv="Content-Security-Policy" content="${MOBILE_PLUGIN_SANDBOX_CSP}">`;
  if (/<head\b[^>]*>/i.test(cleaned)) return cleaned.replace(/<head\b[^>]*>/i, match => `${match}${meta}`);
  if (/<html\b[^>]*>/i.test(cleaned)) return cleaned.replace(/<html\b[^>]*>/i, match => `${match}<head>${meta}</head>`);
  return `<!doctype html><head>${meta}</head>${cleaned}`;
}

// 选择沙箱加载模式：同源移动网页（/mobile/ 顶层带 script-src 'self'，srcdoc 会继承父 CSP 拦截内联脚本）走一次性票据 frameUrl
// （由服务端 HTTP 头单独下发 sandbox + script-src 'unsafe-inline' + connect-src 'none'）；
// 随包 Android WebView（本地壳跨域连远端控制台，无父 HTTP CSP 且受 frame-ancestors 'self' 限制）走严格 CSP 注入后的 srcdoc。
export function resolveMobileFrameMode({ pageOrigin = '', apiOrigin = '', frameUrl = '', html = '' } = {}) {
  let sameOrigin = false;
  try {
    if (pageOrigin && apiOrigin) sameOrigin = new URL(pageOrigin).origin === new URL(apiOrigin).origin;
  } catch { sameOrigin = false; }
  if (sameOrigin && frameUrl) {
    return { mode: 'src', value: new URL(frameUrl, apiOrigin).toString() };
  }
  return { mode: 'srcdoc', value: sanitizePluginSrcdoc(html) };
}

// 手机端设备鉴权插件客户端：走 /api/mobile/session-plugins，绝不碰控制台 ownerKey。
export function createMobileSessionPluginsClient(client, { fetchImpl = globalThis.fetch } = {}) {
  async function request(pathname, { method = 'GET', body = null } = {}) {
    if (!client?.origin) throw new Error('控制台连接未就绪');
    const token = await client.tokenStore?.get?.();
    if (!token) throw new Error('设备未授权，请重新绑定');
    const headers = {
      'x-device-token': token,
      'x-console-request': '1',
      ...(method !== 'GET' ? { 'content-type': 'application/json' } : {}),
    };
    const response = await fetchImpl(new URL(pathname, client.origin).toString(), {
      method,
      headers,
      ...(method !== 'GET' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(data.error || `插件请求失败（${response.status}）`);
      error.status = response.status;
      if (data.code) error.code = data.code;
      throw error;
    }
    return data;
  }

  return {
    list: () => request('/api/mobile/session-plugins'),
    setEnabled: (id, enabled) => request(`/api/mobile/session-plugins/${encodeURIComponent(id)}`, { method: 'PUT', body: { enabled: Boolean(enabled) } }),
    discover: id => request(`/api/mobile/session-plugins/${encodeURIComponent(id)}/discover`, { method: 'POST', body: {} }),
    loadPanel: (id, { uri = null } = {}) => request(`/api/mobile/session-plugins/${encodeURIComponent(id)}/panel`, { method: 'POST', body: uri ? { uri } : {} }),
    callTool: (id, { name, arguments: args = {} } = {}) => request(`/api/mobile/session-plugins/${encodeURIComponent(id)}/call`, { method: 'POST', body: { name, arguments: args } }),
    reconnect: id => request(`/api/mobile/session-plugins/${encodeURIComponent(id)}/reconnect`, { method: 'POST', body: {} }),
  };
}

const isFn = (win, name) => typeof win?.[name] === 'function';
const TOUCH_ID = 'touch';
const PAGE_ORDER = [MOBILE_PLUGIN_PAGES.CHAT, MOBILE_PLUGIN_PAGES.PANEL];

// 会话详情「对话 ↔ 插件面板」双页横滑接线：
// - 无已启用带面板插件时（isEnabled() === false）完全不武装，绝不触发空滑回弹；
// - 复用 createSwipeGesture / isHorizontallyScrollable，自动放行横向滚动代码块与宽表格；
// - 支持挂在同时包含顶部双页胶囊与双页视口的容器上：仅平移 track，胶囊栏本身静止且可在插件页右滑秒回对话。
export function attachSessionPluginSwipe({
  surface,
  track,
  getPage,
  isEnabled = () => false,
  onPageChange = () => {},
  isBlocked = () => false,
  win = globalThis,
} = {}) {
  if (!surface || !track) return { detach() {}, supported: false, syncPosition() {} };
  const usePointer = isFn(win, 'PointerEvent');
  const useTouch = !usePointer && (isFn(win, 'TouchEvent') || 'ontouchstart' in win);
  if (!usePointer && !useTouch) return { detach() {}, supported: false, syncPosition() {} };

  const gesture = createSwipeGesture({
    count: PAGE_ORDER.length,
    getIndex: () => Math.max(0, PAGE_ORDER.indexOf(getPage())),
    width: () => surface.clientWidth || 360,
  });

  let activeId = null;
  let capturedId = null;
  let dragged = false;
  let suppressClick = false;
  let suppressTimer = null;

  const now = e => (typeof e?.timeStamp === 'number' ? e.timeStamp : Date.now());
  const idOf = e => (usePointer ? e.pointerId : TOUCH_ID);
  const pointOf = (e, phase) => {
    if (usePointer) return { x: e.clientX, y: e.clientY, target: e.target };
    const list = phase === 'end'
      ? (e.changedTouches?.length ? e.changedTouches : e.touches)
      : (e.touches?.length ? e.touches : e.changedTouches);
    if (!list || !list.length) return null;
    const t = list[0];
    return { x: t.clientX, y: t.clientY, target: e.target };
  };
  const preventNative = e => {
    if (typeof e?.preventDefault === 'function' && e.cancelable !== false) e.preventDefault();
  };
  const syncPosition = (animate = false, dragOffsetPx = 0) => {
    if (!isEnabled()) {
      track.style.transition = '';
      track.style.transform = '';
      return;
    }
    const pageIdx = getPage() === MOBILE_PLUGIN_PAGES.PANEL ? 1 : 0;
    const basePct = pageIdx === 1 ? -50 : 0;
    track.style.transition = animate ? 'transform 200ms cubic-bezier(0.22, 1, 0.36, 1)' : 'none';
    if (dragOffsetPx) {
      track.style.transform = `translate3d(calc(${basePct}% + ${Math.round(dragOffsetPx)}px), 0, 0)`;
    } else {
      track.style.transform = basePct ? `translate3d(${basePct}%, 0, 0)` : 'translate3d(0, 0, 0)';
    }
  };
  const capture = id => {
    if (!usePointer || capturedId === id || typeof surface.setPointerCapture !== 'function') return;
    try { surface.setPointerCapture(id); capturedId = id; } catch { /* 退化为无捕获 */ }
  };
  const releaseCapture = id => {
    if (!usePointer || id === null || capturedId !== id || typeof surface.releasePointerCapture !== 'function') return;
    capturedId = null;
    try { surface.releasePointerCapture(id); } catch { /* 节点移除后忽略 */ }
  };
  const armClickSuppression = () => {
    suppressClick = true;
    if (suppressTimer) clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => { suppressClick = false; suppressTimer = null; }, 0);
  };
  const clearClickSuppression = () => {
    suppressClick = false;
    if (suppressTimer) { clearTimeout(suppressTimer); suppressTimer = null; }
  };
  const reset = () => {
    const id = activeId;
    activeId = null;
    dragged = false;
    gesture.cancel();
    syncPosition(true, 0);
    releaseCapture(id);
  };
  const onClick = e => {
    if (!suppressClick) return;
    clearClickSuppression();
    e.preventDefault();
    e.stopPropagation();
  };
  const onDown = e => {
    if (activeId !== null || !isEnabled()) return;
    if (usePointer && e.pointerType === 'mouse' && e.button !== 0) return;
    if (!usePointer && e.touches && e.touches.length > 1) return;
    const p = pointOf(e, 'start');
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    const blocked = isHorizontallyScrollable(p.target, surface) || Boolean(isBlocked(p.target));
    if (!gesture.start({ x: p.x, y: p.y, t: now(e), blocked })) return;
    activeId = idOf(e);
  };
  const onMove = e => {
    if (idOf(e) !== activeId || activeId === null) return;
    if (!usePointer && e.touches && e.touches.length > 1) { reset(); return; }
    const p = pointOf(e, 'move');
    if (!p) return;
    const r = gesture.move({ x: p.x, y: p.y, t: now(e) });
    if (r.dragging) {
      dragged = true;
      capture(activeId);
      syncPosition(false, r.offset);
      if (!usePointer) preventNative(e);
    }
  };
  const onUp = e => {
    if (idOf(e) !== activeId || activeId === null) return;
    const p = pointOf(e, 'end');
    const wasDragged = dragged;
    const r = gesture.end(p ? { x: p.x, y: p.y, t: now(e) } : undefined);
    const id = activeId;
    activeId = null;
    if (r.result === SWIPE_RESULTS.SWITCH) {
      onPageChange(PAGE_ORDER[r.to]);
    }
    syncPosition(true, 0);
    if (r.result !== SWIPE_RESULTS.TAP) armClickSuppression();
    if (!usePointer && wasDragged && r.result !== SWIPE_RESULTS.TAP) preventNative(e);
    dragged = false;
    releaseCapture(id);
  };
  const onCancel = e => { if (idOf(e) === activeId && activeId !== null) reset(); };
  const onLostCapture = e => { if (usePointer && e.pointerId === activeId) reset(); };
  const onBlur = () => { if (activeId !== null) reset(); };

  if (usePointer) {
    surface.addEventListener('pointerdown', onDown);
    surface.addEventListener('pointermove', onMove);
    surface.addEventListener('pointerup', onUp);
    surface.addEventListener('pointercancel', onCancel);
    surface.addEventListener('lostpointercapture', onLostCapture);
  } else {
    surface.addEventListener('touchstart', onDown, { passive: false });
    surface.addEventListener('touchmove', onMove, { passive: false });
    surface.addEventListener('touchend', onUp, { passive: false });
    surface.addEventListener('touchcancel', onCancel, { passive: false });
  }
  surface.addEventListener('click', onClick, true);
  win.addEventListener?.('blur', onBlur);

  return {
    supported: true,
    syncPosition,
    detach() {
      if (usePointer) {
        surface.removeEventListener('pointerdown', onDown);
        surface.removeEventListener('pointermove', onMove);
        surface.removeEventListener('pointerup', onUp);
        surface.removeEventListener('pointercancel', onCancel);
        surface.removeEventListener('lostpointercapture', onLostCapture);
      } else {
        surface.removeEventListener('touchstart', onDown);
        surface.removeEventListener('touchmove', onMove);
        surface.removeEventListener('touchend', onUp);
        surface.removeEventListener('touchcancel', onCancel);
      }
      surface.removeEventListener('click', onClick, true);
      win.removeEventListener?.('blur', onBlur);
      clearClickSuppression();
      reset();
    },
  };
}
