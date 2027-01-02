// 推送点击路由（纯逻辑）：载荷解析 → 对照控制台清单决策 → 导航。无 DOM 依赖，浏览器与 Node 通用。
// 载荷口径见 src/push-dispatch.mjs：data = { kind, key, consoleOrigin, consoleName, title, body, route }。
export const PENDING_PUSH_ROUTE_KEY = 'autoloop-pending-push-route';
const STASH_TTL_MS = 120000;
const ROUTE_FIELDS = ['page', 'sessionId', 'permissionId', 'cardId', 'runId', 'nodeId'];
export const MSG_UNBOUND = '这条通知来自已解绑的控制台，未跳转';
export const MSG_STALE = '这条通知对应的事项已失效，未跳转';

const text = value => (typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '');
const originOf = value => { try { return new URL(text(value)).origin; } catch { return ''; } };
const asObject = raw => {
  if (typeof raw === 'string') { try { raw = JSON.parse(raw); } catch { return null; } }
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
};

/** 解析原生回拨/暂存的载荷；没有来源控制台标识就不是推送路由（返回 null，交还给原有通知路径）。 */
export function parsePushRoute(raw) {
  let src = asObject(raw);
  if (!src) return null;
  if (src.data !== undefined && !src.consoleOrigin) src = asObject(src.data) || src;
  const origin = originOf(src.consoleOrigin);
  if (!origin) return null;
  const inner = asObject(src.route) || src;
  const route = { origin };
  if (/^con_[0-9a-f]{16}$/.test(text(src.consoleId))) route.consoleId = text(src.consoleId);
  for (const field of ROUTE_FIELDS) { const value = text(inner[field]); if (value) route[field] = value.slice(0, 120); }
  return route;
}

const REQUIRED = {
  session: ['sessionId'],
  todos: ['cardId'],
  'node-delivery': ['runId'],
};

/** 决策：open（可带 switchTo）/ notice（来源已解绑或事项失效，只提示不跳）/ ignore。 */
export function resolvePushRoute({ route, consoles = [], current = null } = {}) {
  if (!route) return { action: 'ignore' };
  const matches = (consoles || []).filter(entry => route.consoleId ? entry?.consoleId === route.consoleId : originOf(entry?.origin) === route.origin);
  if (matches.length !== 1) return { action: 'notice', message: MSG_UNBOUND };
  const required = REQUIRED[route.page];
  if (!required || required.some(field => !route[field])) return { action: 'notice', message: MSG_STALE };
  const target = matches[0].consoleId || originOf(matches[0].origin);
  return { action: 'open', route, switchTo: current === target || originOf(current) === target ? null : target };
}

export function stashPushRoute(storage, route, now = Date.now) {
  try { if (!storage?.setItem) return false; storage.setItem(PENDING_PUSH_ROUTE_KEY, JSON.stringify({ route, at: now() })); return true; } catch { return false; }
}

/** 取走暂存路由（只取一次，过期丢弃），返回可再次交给 parsePushRoute 的对象。 */
export function takeStashedPushRoute(storage, now = Date.now) {
  try {
    const raw = storage?.getItem?.(PENDING_PUSH_ROUTE_KEY);
    if (!raw) return null;
    storage.removeItem?.(PENDING_PUSH_ROUTE_KEY);
    const { route, at } = JSON.parse(raw);
    if (!route || now() - Number(at) > STASH_TTL_MS) return null;
    return { consoleOrigin: route.origin, ...(route.consoleId ? { consoleId: route.consoleId } : {}), route };
  } catch { return null; }
}

const resolveValue = value => (typeof value === 'function' ? value() : value);

/**
 * 执行推送点击：来源是另一台控制台 → 先暂存再切换（切换后由 drain 再进来）；已解绑/失效 → 只提示。
 * 返回 false 表示这不是推送载荷（调用方应继续走原有通知路径）。
 */
export async function applyPushRoute({ raw, win, storage, consoles, current, switchConsole, notice, openSession }) {
  const route = parsePushRoute(raw);
  if (!route) return false;
  const decision = resolvePushRoute({ route, consoles: resolveValue(consoles), current: resolveValue(current) });
  if (decision.action === 'notice') { notice?.(decision.message); return true; }
  if (decision.action !== 'open') return true;
  if (decision.switchTo) {
    if (!stashPushRoute(storage, route)) { notice?.('无法保存通知目标，请重试'); return true; }
    try { await switchConsole?.(decision.switchTo); }
    catch { takeStashedPushRoute(storage); notice?.(MSG_UNBOUND); }
    return true;
  }
  const emit = (name, detail) => {
    try { const Ctor = win?.CustomEvent || globalThis.CustomEvent; if (Ctor) win?.dispatchEvent?.(new Ctor(name, { detail })); } catch { /* 事件失败不影响导航 */ }
  };
  if (route.page === 'session') {
    if (!openSession?.(win, { page: 'session', sessionId: route.sessionId, ...(route.permissionId ? { permissionId: route.permissionId } : {}) })) notice?.(MSG_STALE);
  } else if (route.page === 'todos') {
    win.AutoloopPendingCard = route.cardId;
    try { win.AutoloopNav?.selectTab?.('todos'); } catch { /* 导航失败不影响通知 */ }
    emit('autoloop:push-open', { page: 'todos', cardId: route.cardId });
  } else if (route.page === 'node-delivery') {
    win.AutoloopPendingNode = { runId: route.runId, nodeId: route.nodeId };
    try { win.AutoloopNav?.selectTab?.('dag'); } catch { /* 同上 */ }
    emit('autoloop:push-open', { page: 'node-delivery', runId: route.runId, nodeId: route.nodeId });
  }
  return true;
}
