// app-push-client 节点：推送点击载荷解析、来源控制台切换与失效提示。
import test from 'node:test';
import assert from 'node:assert/strict';
import { parsePushRoute, resolvePushRoute, applyPushRoute, PENDING_PUSH_ROUTE_KEY, stashPushRoute, takeStashedPushRoute } from '../mobile/src/features/push-registration/routing.mjs';

const A = 'https://a.example.com';
const B = 'https://b.example.com';
const consoles = [{ origin: A, name: 'A 控制台' }, { origin: B, name: 'B 控制台' }];

test('权限请求的标识穿过推送路由并交给会话页面', async () => {
  const route = parsePushRoute({ consoleOrigin: A, page: 'session', sessionId: 's1', permissionId: 'p1' });
  assert.equal(route.permissionId, 'p1');
  const h = harness();
  let opened;
  await applyPushRoute({ ...h.deps, openSession: (_win, click) => { opened = click; return true; }, raw: { consoleOrigin: A, ...route } });
  assert.equal(opened.permissionId, 'p1');
});

test('整链完成只带运行 ID 时仍可打开 DAG', async () => {
  const h = harness();
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: A, page: 'node-delivery', runId: 'r1' } });
  assert.deepEqual(h.log, [['tab', 'dag']]);
  assert.deepEqual(h.win.AutoloopPendingNode, { runId: 'r1', nodeId: undefined });
});

test('parsePushRoute：接受原生展平的 detail 与 Spec §3 的 data 对象，字段只取白名单', () => {
  assert.deepEqual(parsePushRoute({ consoleOrigin: A, page: 'session', sessionId: 's1', evil: 'x' }), { origin: A, page: 'session', sessionId: 's1' });
  assert.deepEqual(parsePushRoute({ consoleOrigin: A, route: { page: 'todos', cardId: 'c1' } }), { origin: A, page: 'todos', cardId: 'c1' });
  assert.deepEqual(parsePushRoute(JSON.stringify({ consoleOrigin: B, route: { page: 'node-delivery', runId: 'r', nodeId: 'n' } })), { origin: B, page: 'node-delivery', runId: 'r', nodeId: 'n' });
  assert.equal(parsePushRoute(null), null);
  assert.equal(parsePushRoute('not json'), null);
  assert.equal(parsePushRoute({ page: 'session', sessionId: 's1' }), null, '无来源标识的载荷不属于推送路由');
});

test('resolvePushRoute：来源在清单内且当前=来源 → 直接打开', () => {
  const route = parsePushRoute({ consoleOrigin: A, page: 'session', sessionId: 's1' });
  assert.deepEqual(resolvePushRoute({ route, consoles, current: A }), { action: 'open', route, switchTo: null });
});

test('resolvePushRoute：来源不是当前控制台 → 需要先切换', () => {
  const route = parsePushRoute({ consoleOrigin: B, page: 'todos', cardId: 'c1' });
  assert.deepEqual(resolvePushRoute({ route, consoles, current: A }), { action: 'open', route, switchTo: B });
});

test('resolvePushRoute：来源已解绑 → 提示，不误跳', () => {
  const route = parsePushRoute({ consoleOrigin: 'https://gone.example.com', page: 'session', sessionId: 's1' });
  const out = resolvePushRoute({ route, consoles, current: A });
  assert.equal(out.action, 'notice');
  assert.match(out.message, /解绑|不在/);
});

test('resolvePushRoute：未知页面或缺必要 id → 失效提示', () => {
  for (const raw of [
    { consoleOrigin: A, page: 'weird' },
    { consoleOrigin: A, page: 'session' },
    { consoleOrigin: A, page: 'todos' },
    { consoleOrigin: A, page: 'node-delivery' },
  ]) {
    const out = resolvePushRoute({ route: parsePushRoute(raw), consoles, current: A });
    assert.equal(out.action, 'notice', JSON.stringify(raw));
    assert.match(out.message, /失效/);
  }
});

function harness({ current = A } = {}) {
  const log = [];
  const store = new Map();
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  const win = {
    AutoloopNav: { selectTab: tab => log.push(['tab', tab]) },
    dispatchEvent() {}, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const deps = {
    win, storage, consoles, current: () => current,
    switchConsole: async origin => { log.push(['switch', origin]); },
    notice: text => log.push(['notice', text]),
    openSession: (w, click) => { log.push(['session', click.sessionId]); return true; },
  };
  return { log, deps, win, storage };
}

test('applyPushRoute：同一控制台的会话 → 复用 openSession', async () => {
  const h = harness();
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: A, page: 'session', sessionId: 's9' } });
  assert.deepEqual(h.log, [['session', 's9']]);
});

test('applyPushRoute：待办与节点交付 → 切到对应 Tab 并登记待定位对象', async () => {
  const h = harness();
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: A, page: 'todos', cardId: 'c7' } });
  assert.deepEqual(h.log, [['tab', 'todos']]);
  assert.equal(h.win.AutoloopPendingCard, 'c7');
  const h2 = harness();
  await applyPushRoute({ ...h2.deps, raw: { consoleOrigin: A, route: { page: 'node-delivery', runId: 'r1', nodeId: 'n1' } } });
  assert.deepEqual(h2.log, [['tab', 'dag']]);
  assert.deepEqual(h2.win.AutoloopPendingNode, { runId: 'r1', nodeId: 'n1' });
});

test('applyPushRoute：来源是另一台控制台 → 先暂存路由再切换，不在当前控制台误开', async () => {
  const h = harness({ current: A });
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: B, page: 'session', sessionId: 's9' } });
  assert.deepEqual(h.log, [['switch', B]]);
  assert.ok(h.storage.getItem(PENDING_PUSH_ROUTE_KEY));
});

test('无法暂存跨控制台路由时提示失败，不切换后丢失目标', async () => {
  const h = harness();
  const storage = { setItem() { throw new Error('unavailable'); } };
  await applyPushRoute({ ...h.deps, storage, raw: { consoleOrigin: B, page: 'session', sessionId: 's9' } });
  assert.deepEqual(h.log.map(entry => entry[0]), ['notice']);
});

test('暂存路由在切换完成后只取一次，并按已进入的控制台再次解析', async () => {
  const h = harness({ current: B });
  stashPushRoute(h.storage, parsePushRoute({ consoleOrigin: B, page: 'session', sessionId: 's9' }));
  const raw = takeStashedPushRoute(h.storage);
  assert.equal(takeStashedPushRoute(h.storage), null);
  await applyPushRoute({ ...h.deps, raw });
  assert.deepEqual(h.log, [['session', 's9']]);
});

test('applyPushRoute：来源已解绑或事项失效 → 只提示，不导航不切换', async () => {
  const h = harness();
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: 'https://gone.example.com', page: 'session', sessionId: 's1' } });
  await applyPushRoute({ ...h.deps, raw: { consoleOrigin: A, page: 'session' } });
  assert.deepEqual(h.log.map(e => e[0]), ['notice', 'notice']);
});

test('applyPushRoute：非推送载荷返回 false，交还给原有通知路径', async () => {
  const h = harness();
  assert.equal(await applyPushRoute({ ...h.deps, raw: { page: 'session', sessionId: 's1' } }), false);
  assert.deepEqual(h.log, []);
});

test('app.mjs 装配：经 attachPushClient 接线，不触碰 pages/notify.mjs', async () => {
  const { readFileSync } = await import('node:fs');
  const app = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /attachPushClient\(/);
  assert.match(app, /push\.unregister\(/);
  assert.match(app, /系统推送不可用/);
});

test('attachPushClient：带来源的 notify-open 被接管（捕获阶段拦截旧处理），无来源的放行', async () => {
  const { attachPushClient } = await import('../mobile/src/features/push-registration/index.mjs');
  const listeners = [];
  const win = { addEventListener: (t, fn, cap) => listeners.push({ t, fn, cap }), removeEventListener() {}, AutoloopNav: { selectTab() {} } };
  const log = [];
  const client = attachPushClient({
    win, storage: null, bridge: null, listConsoles: () => consoles, current: () => A, tokenFor: async () => null,
    switchConsole: async () => {}, isReady: () => true, notice: m => log.push(['notice', m]), openSession: (w, c) => { log.push(['session', c.sessionId]); return true; },
  });
  const open = listeners.find(l => l.t === 'autoloop:notify-open' && l.cap === true).fn;
  let stopped = false;
  open({ detail: { consoleOrigin: A, page: 'session', sessionId: 's1' }, stopImmediatePropagation() { stopped = true; } });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(stopped, true);
  assert.deepEqual(log, [['session', 's1']]);
  stopped = false;
  open({ detail: { page: 'session', sessionId: 's1' }, stopImmediatePropagation() { stopped = true; } });
  assert.equal(stopped, false);
  client.stop();
});
