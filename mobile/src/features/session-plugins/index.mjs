// 移动端会话标准插件（MCP / MCP Apps）纯逻辑与双页横滑交互：
// - 复用 tab-swipe 的 createSwipeGesture / isHorizontallyScrollable，仅在存在已启用带面板插件时武装；
// - 严格设备鉴权通道（/api/mobile/session-plugins），令牌只放请求头、绝不离开当前控制台源；
// - 严格白名单沙箱消息桥（只认 opaque origin === 'null' 与当前沙箱 iframe）。
import { createSwipeGesture, SWIPE_RESULTS, isHorizontallyScrollable } from '../tab-swipe/index.mjs';

export const DETAIL_PAGES = Object.freeze(['chat', 'plugin']);
export const MOBILE_PLUGIN_BRIDGE_METHODS = Object.freeze([
  'ui/initialize',
  'ui/notifications/initialized',
  'ui/notifications/size-changed',
  'tools/call',
  'ui/message',
]);
const ALLOWED_BRIDGE = new Set(MOBILE_PLUGIN_BRIDGE_METHODS);

export function enabledPanelPlugins(plugins) {
  return Array.isArray(plugins) ? plugins.filter(item => Boolean(item && item.enabled && item.hasPanel)) : [];
}

export function hasSwipeablePanel(plugins) {
  return enabledPanelPlugins(plugins).length > 0;
}

export function selectActivePanelPlugin(plugins, currentId = null) {
  const list = enabledPanelPlugins(plugins);
  if (!list.length) return null;
  if (currentId) {
    const matched = list.find(item => item.id === currentId);
    if (matched) return matched;
  }
  return list[0];
}

export function createMobileSessionPluginsClient(client, { fetchImpl } = {}) {
  if (!client || !client.tokenStore || !client.origin) {
    throw new TypeError('createMobileSessionPluginsClient 需要带 origin/tokenStore 的移动端客户端');
  }
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init));
  const request = async (method, pathname, body) => {
    const token = await client.tokenStore.get();
    if (typeof token !== 'string' || !token) throw new Error('尚未绑定设备，请重新绑定后再操作');
    const url = new URL(pathname, client.origin);
    if (url.origin !== client.origin) throw new Error('插件请求目标不是当前控制台');
    const headers = {
      'x-console-request': '1',
      'x-device-token': token,
      ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
    };
    let response;
    try {
      response = await doFetch(url.toString(), {
        method,
        headers,
        ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
      });
    } catch {
      throw new Error('无法连接控制台，请稍后重试');
    }
    let payload = {};
    try { payload = await response.json(); } catch { /* 非 JSON 回落通用错误 */ }
    if (!response.ok) {
      const error = new Error(String(payload?.error || `操作失败（${response.status}），请重试`));
      error.status = response.status;
      if (payload?.code) error.code = payload.code;
      throw error;
    }
    return payload;
  };

  return {
    list() { return request('GET', '/api/mobile/session-plugins'); },
    setEnabled(id, enabled) {
      return request('PUT', `/api/mobile/session-plugins/${encodeURIComponent(String(id))}`, { enabled: Boolean(enabled) });
    },
    discover(id) {
      return request('POST', `/api/mobile/session-plugins/${encodeURIComponent(String(id))}/discover`, {});
    },
    loadPanel(id, { uri = null } = {}) {
      return request('POST', `/api/mobile/session-plugins/${encodeURIComponent(String(id))}/panel`, uri ? { uri } : {});
    },
    callTool(id, { name, arguments: args = {} } = {}) {
      return request('POST', `/api/mobile/session-plugins/${encodeURIComponent(String(id))}/call`, {
        name: String(name || ''),
        arguments: args && typeof args === 'object' && !Array.isArray(args) ? args : {},
      });
    },
    reconnect(id) {
      return request('POST', `/api/mobile/session-plugins/${encodeURIComponent(String(id))}/reconnect`, {});
    },
  };
}

export async function handleMobileSandboxMessage({
  event,
  iframe,
  activePluginId,
  getSessionId = () => null,
  callTool,
  onPluginMessage = () => false,
  onError = () => {},
  onSizeChanged = () => {},
  isCurrent = () => true,
} = {}) {
  if (!event || !iframe || !iframe.contentWindow || event.source !== iframe.contentWindow) return false;
  // 严禁接受非 opaque null 源的消息，杜绝同源混用与跨源冒充。
  if (event.origin !== 'null') return false;
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return false;
  const { id, method, params } = msg;
  const validId = typeof id === 'string' || typeof id === 'number' ? id : undefined;
  const post = payload => {
    if (iframe?.contentWindow) iframe.contentWindow.postMessage(payload, '*');
  };

  if (!ALLOWED_BRIDGE.has(method)) {
    if (validId !== undefined) post({ jsonrpc: '2.0', id: validId, error: { code: -32601, message: '沙箱桥不允许的方法' } });
    return true;
  }
  if (method === 'ui/initialize') {
    if (validId !== undefined) {
      post({
        jsonrpc: '2.0',
        id: validId,
        result: {
          protocolVersion: '2026-01-26',
          hostInfo: { name: 'NoMoTo', version: '2.0.0' },
          hostCapabilities: { tools: { call: true }, message: { send: true } },
          hostContext: {
            theme: 'light',
            displayMode: 'fullscreen',
            pluginId: activePluginId || null,
            sessionId: getSessionId() || null,
          },
        },
      });
    }
    return true;
  }
  if (method === 'ui/notifications/initialized') return true;
  if (method === 'ui/notifications/size-changed') {
    const nextHeight = Number(params?.height);
    if (Number.isFinite(nextHeight)) onSizeChanged(Math.max(240, Math.min(1200, Math.round(nextHeight))));
    return true;
  }
  if (method === 'ui/message') {
    const rawText = typeof params?.text === 'string'
      ? params.text
      : Array.isArray(params?.content)
        ? params.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
        : '';
    const text = rawText.trim().slice(0, 4000);
    const accepted = text ? onPluginMessage(text) !== false : false;
    if (validId !== undefined) post({ jsonrpc: '2.0', id: validId, result: { accepted } });
    return true;
  }
  if (method === 'tools/call') {
    if (!activePluginId || typeof callTool !== 'function') return true;
    try {
      const safeArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments : {};
      const res = await callTool(activePluginId, { name: String(params?.name || ''), arguments: safeArgs });
      if (!isCurrent()) return true;
      if (validId !== undefined) post({ jsonrpc: '2.0', id: validId, result: res?.result ?? res });
    } catch (error) {
      if (!isCurrent()) return true;
      if (validId !== undefined) {
        post({ jsonrpc: '2.0', id: validId, error: { code: -32000, message: error?.message || '工具调用失败' } });
      }
      if ((error?.status || 0) >= 500) onError(error);
    }
    return true;
  }
  return false;
}

function isEditableTarget(el) {
  for (let node = el; node; node = node.parentElement) {
    const tag = String(node.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'INPUT' || tag === 'SELECT' || node.isContentEditable) return true;
  }
  return false;
}

const isFn = (win, name) => typeof win?.[name] === 'function';
const TOUCH_ID = 'touch';

// 会话详情页内「对话 ↔ 插件面板」左右滑动切换：
// 仅在 isEnabled() 为真（详情态且存在已启用带面板插件）时武装；无带面板插件时彻底不响应，零空滑回弹。
export function attachDetailPageSwipe({ surface, getPage, setPage, isEnabled = () => false, win = globalThis } = {}) {
  if (!surface) return { detach() {}, supported: false };
  const usePointer = isFn(win, 'PointerEvent');
  const useTouch = !usePointer && (isFn(win, 'TouchEvent') || 'ontouchstart' in win);
  if (!usePointer && !useTouch) return { detach() {}, supported: false };

  const gesture = createSwipeGesture({
    count: DETAIL_PAGES.length,
    getIndex: () => Math.max(0, DETAIL_PAGES.indexOf(getPage())),
    width: () => surface.clientWidth || 360,
  });
  let activeId = null;
  let dragged = false;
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
  const setOffset = (px, animate) => {
    if (!surface.style) return;
    surface.style.transition = animate ? 'transform 160ms ease-out' : 'none';
    surface.style.transform = px ? `translateX(${px}px)` : '';
  };
  const reset = () => {
    activeId = null;
    dragged = false;
    gesture.cancel();
    setOffset(0, true);
  };

  const onDown = e => {
    if (activeId !== null || !isEnabled()) return;
    if (usePointer && e.pointerType === 'mouse' && e.button !== 0) return;
    if (!usePointer && e.touches && e.touches.length > 1) return;
    const p = pointOf(e, 'start');
    if (!p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return;
    if (isEditableTarget(p.target)) return;
    const blocked = isHorizontallyScrollable(p.target, surface);
    if (!gesture.start({ x: p.x, y: p.y, t: now(e), blocked })) return;
    activeId = idOf(e);
  };
  const onMove = e => {
    if (activeId === null || idOf(e) !== activeId) return;
    if (!isEnabled()) { reset(); return; }
    if (!usePointer && e.touches && e.touches.length > 1) { reset(); return; }
    const p = pointOf(e, 'move');
    if (!p) return;
    const r = gesture.move({ x: p.x, y: p.y, t: now(e) });
    if (r.dragging) {
      dragged = true;
      setOffset(r.offset * 0.45, false);
      if (!usePointer && typeof e.preventDefault === 'function' && e.cancelable !== false) e.preventDefault();
    }
  };
  const onUp = e => {
    if (activeId === null || idOf(e) !== activeId) return;
    const p = pointOf(e, 'end');
    const r = gesture.end(p ? { x: p.x, y: p.y, t: now(e) } : undefined);
    activeId = null;
    dragged = false;
    setOffset(0, true);
    if (r.result === SWIPE_RESULTS.SWITCH && isEnabled()) {
      const next = DETAIL_PAGES[r.to];
      if (next && next !== getPage()) setPage(next);
    }
  };
  const onCancel = e => { if (activeId !== null && idOf(e) === activeId) reset(); };
  const onBlur = () => { if (activeId !== null) reset(); };

  if (usePointer) {
    surface.addEventListener('pointerdown', onDown);
    surface.addEventListener('pointermove', onMove);
    surface.addEventListener('pointerup', onUp);
    surface.addEventListener('pointercancel', onCancel);
  } else {
    surface.addEventListener('touchstart', onDown, { passive: false });
    surface.addEventListener('touchmove', onMove, { passive: false });
    surface.addEventListener('touchend', onUp, { passive: false });
    surface.addEventListener('touchcancel', onCancel, { passive: false });
  }
  win.addEventListener?.('blur', onBlur);
  return {
    supported: true,
    isDragging: () => dragged,
    detach() {
      if (usePointer) {
        surface.removeEventListener('pointerdown', onDown);
        surface.removeEventListener('pointermove', onMove);
        surface.removeEventListener('pointerup', onUp);
        surface.removeEventListener('pointercancel', onCancel);
      } else {
        surface.removeEventListener('touchstart', onDown);
        surface.removeEventListener('touchmove', onMove);
        surface.removeEventListener('touchend', onUp);
        surface.removeEventListener('touchcancel', onCancel);
      }
      win.removeEventListener?.('blur', onBlur);
      reset();
    },
  };
}
