// N4 push-e2e-acceptance：契约级端到端回归矩阵
// 真链路：N1 分发器（createPushDispatcher，fake 华为 API）产出 data 载荷
//        → 载荷经 fake 原生桥交回 App
//        → N2 路由（parsePushRoute / resolvePushRoute / attachPushClient）解析来源控制台并定位。
// 覆盖：五类事件（含 2026-12-01 新增的 permission-request 待我允许）× 多设备 × 偏好矩阵 × 解绑失效 × 凭据清洗 × 重复抑制 × 多控制台来源标识贯通。
// 全程不调用真实华为 API、不需要真实凭据；凭据均为合成占位值。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushDispatcher } from '../src/push-dispatch.mjs';
import {
  buildTodoNotification, buildNodeDoneNotification, buildChainDoneNotification, buildSessionReplyNotification,
  buildPermissionNotification,
} from '../mobile/src/features/notifications/index.mjs';
import {
  parsePushRoute, resolvePushRoute, applyPushRoute, attachPushClient,
  PENDING_PUSH_ROUTE_KEY, PUSH_TOKEN_EVENT, PUSH_STATUS_EVENT,
} from '../mobile/src/features/push-registration/index.mjs';

const SECRET = 'synthetic-hw-secret-N4e2e-0123456789';
const HUAWEI = { clientId: 'cid-n4', clientSecret: SECRET, appId: 'app-n4', tokenUrl: 'https://oauth.fake/token', apiBase: 'https://push.fake' };
const A = 'https://desk.example.com';
const B = 'https://laptop.example.com';
const CONSOLES = [{ origin: A, name: '台式机' }, { origin: B, name: '笔记本' }];

// ---- fake 华为 API：记录 OAuth 与发送，可编排结果 ----
function fakeHuawei() {
  const calls = { oauth: 0, sends: [] };
  let clock = 1_000_000;
  let issued = 0;
  const fetchImpl = async (url, init) => {
    if (url === HUAWEI.tokenUrl) {
      calls.oauth += 1;
      return { status: 200, json: async () => ({ access_token: `access-${++issued}`, expires_in: 3600 }) };
    }
    const body = JSON.parse(init.body);
    calls.sends.push({ url, auth: init.headers.authorization, token: body.message.token[0], body });
    return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
  };
  return { fetchImpl, calls, now: () => clock };
}
// 每条发送记录 → App 侧收到的 data 对象（模拟 HMS 把 data 消息投递给 App）。
const deliveredData = send => JSON.parse(send.body.message.data);
const byToken = fake => Object.fromEntries(fake.calls.sends.map(s => [s.token, deliveredData(s)]));

let deviceSeq = 0;
function device(origin, prefs = undefined, label = '') {
  const id = `d${++deviceSeq}`;
  const target = { id, pushToken: `push-token-n4-${id}-xxxxxxxx`, platform: 'hms', origin, label };
  if (prefs !== undefined) target.prefs = prefs;
  return target;
}
const on = () => ({ master: true, console: true });

// 四类事件描述（含合成凭据载荷，供清洗断言）。
function descriptors() {
  return {
    todo: buildTodoNotification({ id: 7, createdAt: 'rev-1', title: '是否上线 token=sk-syntheticN4', text: 'password=hunter2secret', project: '/p/demo', options: ['上线', '暂缓'] }),
    nodeDone: buildNodeDoneNotification({ runId: 'r1', nodeId: 'n1', advanceId: 'a1', outcome: 'done', summary: '节点完成', project: '/p/demo', detail: { prUrl: 'https://x/pr/1', commit: 'deadbeef', tests: 'pass' } }),
    chainDone: buildChainDoneNotification({ type: 'dag.chain.complete', runId: 'r1', planName: 'plan', project: '/p/demo' }),
    sessionReply: buildSessionReplyNotification({ id: 's1', kind: 'normal', title: '会话 token=secret-abc', project: '/p/demo', messages: [{ role: 'agent', at: '2026-11-30T00:00:00Z' }] }),
    // 待我允许（decision-notify-permission-request-20261201）：command 含合成敏感参数，验证不进载荷。
    permissionRequest: { ...buildPermissionNotification({ id: 's2', kind: 'scheduling', title: '会话 token=secret-abc', project: '/p/demo', pendingPermissions: [{ id: 'p1', toolKind: 'shell', title: '运行命令', command: 'deploy --token=sk-syntheticN4cmd', paths: [], reason: '需要部署 password=hunter2secret', at: '2026-12-01T00:00:00Z' }] }), badgeCount: 2 },
  };
}
function makeDispatcher(fake, targets, extra = {}) {
  const logs = [];
  const dispatcher = createPushDispatcher({
    huawei: HUAWEI, consoleName: null, listTargets: () => targets,
    fetchImpl: fake.fetchImpl, now: fake.now, log: m => logs.push(m), ...extra,
  });
  return { dispatcher, logs };
}

// ---- fake 原生桥：模拟 HMS SDK，冷启动可交回点击来源载荷 ----
function fakeNativeBridge({ token = 'push-token-n4-bridge-xxxxxxxx', launch = null } = {}) {
  let pending = launch;
  return {
    start() {},
    currentToken: () => token,
    takeLaunchRoute() { const v = pending; pending = null; return v; },
    queueLaunch(data) { pending = typeof data === 'string' ? data : JSON.stringify(data); },
  };
}
function appHarness({ current = A, consoles = CONSOLES } = {}) {
  const log = [];
  const store = new Map();
  const storage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) };
  const win = {
    AutoloopNav: { selectTab: tab => log.push(['tab', tab]) },
    dispatchEvent() {}, CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  return { log, store, storage, win, current, consoles };
}

// ======================= N1 分发矩阵（fake 华为 API） =======================

test('五类事件 × 多设备 × 偏好矩阵：符合偏好的设备各收一条，来源标识随载荷逐设备贯通', async () => {
  const fake = fakeHuawei();
  const deskA = device(A, on());
  const laptopB = device(B);                       // 缺省偏好 = 开启
  const masterOff = device(A, { master: false, console: true });
  const consoleOff = device(A, { master: true, console: false });
  const { dispatcher } = makeDispatcher(fake, [deskA, laptopB, masterOff, consoleOff]);
  const ds = descriptors();
  for (const d of Object.values(ds)) {
    assert.deepEqual((await dispatcher.dispatch(d)).sort(), [deskA.id, laptopB.id].sort());
  }
  assert.equal(fake.calls.sends.length, 10, '5 类事件 × 2 台符合偏好设备');
  assert.equal(new Set(fake.calls.sends.map(s => deliveredData(s).kind)).size, 5);
  const data = byToken(fake);
  // 来源标识贯通：每台设备收到的是它注册时访问的那台控制台的地址。
  assert.equal(data[deskA.pushToken].consoleOrigin, A);
  assert.equal(data[laptopB.pushToken].consoleOrigin, B);
  for (const send of fake.calls.sends) {
    const origin = deliveredData(send).consoleOrigin;
    assert.ok(origin === A || origin === B, '每条载荷都带真实来源标识');
  }
});

test('凭据清洗：事件正文疑似凭据、client secret、push token、access token 均不进 data 载荷或日志', async () => {
  const fake = fakeHuawei();
  const target = device(A, on());
  const { dispatcher, logs } = makeDispatcher(fake, [target]);
  for (const d of Object.values(descriptors())) await dispatcher.dispatch(d);
  const payload = JSON.stringify(fake.calls.sends.map(s => deliveredData(s)));
  assert.ok(!payload.includes('sk-syntheticN4') && !payload.includes('hunter2secret') && !payload.includes('secret-abc'), '正文凭据被清洗');
  assert.ok(!payload.includes('sk-syntheticN4cmd') && !payload.includes('deploy'), 'permission-request 的完整 command 不进载荷');
  assert.ok(!payload.includes(SECRET) && !payload.includes('push-token-') && !payload.includes('access-'), '凭据/推送 token/access token 不入 data');
  assert.ok(!logs.join('\n').includes(SECRET) && !logs.join('\n').includes(target.pushToken), '日志脱敏');
});

test('待我允许端到端：permission-request 经 N1 派发带角标与来源标识，route 落到会话详情', async () => {
  const fake = fakeHuawei();
  const target = device(B, on());
  const { dispatcher } = makeDispatcher(fake, [target]);
  await dispatcher.dispatch(descriptors().permissionRequest);
  assert.equal(fake.calls.sends.length, 1);
  const send = fake.calls.sends[0];
  const data = deliveredData(send);
  assert.equal(data.kind, 'permission-request');
  assert.equal(data.consoleOrigin, B, '来源标识贯通');
  assert.deepEqual(data.route, { page: 'session', sessionId: 's2', permissionId: 'p1' }, '点击直达会话决策卡');
  assert.equal(send.body.message.android.notification.badge.set_num, 2, '未决权限计入角标（描述符 badgeCount）');
  // N2 路由解析：与 session-reply 同路（page=session）。
  const route = parsePushRoute(JSON.stringify(data));
  assert.ok(route, 'permission-request 载荷被 N2 识别');
  assert.equal(route.origin, B);
  // 对照：todo 带角标；node-done 不带。
  await dispatcher.dispatch({ ...descriptors().todo, badgeCount: 1 });
  assert.equal(fake.calls.sends.at(-1).body.message.android.notification.badge.set_num, 1);
  await dispatcher.dispatch(descriptors().nodeDone);
  assert.equal(fake.calls.sends.at(-1).body.message.android.notification.badge, undefined);
});

test('重复抑制：同 key 只推一次，revision 变化产生新 key 再推；并发同 key 不双推', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = makeDispatcher(fake, [device(A, on())]);
  const once = descriptors().todo;
  await dispatcher.dispatch(once);
  await dispatcher.dispatch(once);
  assert.equal(fake.calls.sends.length, 1);
  await Promise.all([dispatcher.dispatch(once), dispatcher.dispatch(once), dispatcher.dispatch(once)]);
  assert.equal(fake.calls.sends.length, 1, '并发同 key 被去重');
  const changed = buildTodoNotification({ id: 7, createdAt: 'rev-2', title: '重开', project: '/p/demo' });
  await dispatcher.dispatch(changed);
  assert.equal(fake.calls.sends.length, 2, '新 revision 是新事项');
});

test('解绑失效：设备从目标列表移除后不再收到任何推送', async () => {
  const fake = fakeHuawei();
  const gone = device(A, on());
  const kept = device(B, on());
  let targets = [gone, kept];
  const dispatcher = createPushDispatcher({ huawei: HUAWEI, listTargets: () => targets, fetchImpl: fake.fetchImpl, now: fake.now });
  await dispatcher.dispatch(descriptors().todo);
  assert.deepEqual(fake.calls.sends.map(s => s.token).sort(), [gone.pushToken, kept.pushToken].sort());
  fake.calls.sends.length = 0;
  targets = [kept]; // gone 解绑
  await dispatcher.dispatch(buildTodoNotification({ id: 8, createdAt: 'rev-1', title: '新事项', project: '/p/demo' }));
  assert.deepEqual(fake.calls.sends.map(s => s.token), [kept.pushToken]);
});

test('偏好缺省开启：完全无 prefs 字段的设备照常收到推送', async () => {
  const fake = fakeHuawei();
  const bare = device(A); // 不设 prefs
  const { dispatcher } = makeDispatcher(fake, [bare]);
  assert.deepEqual(await dispatcher.dispatch(descriptors().todo), [bare.id]);
  assert.equal(fake.calls.sends.length, 1);
});

// ========== N1 → 载荷 → N2 路由：多控制台来源标识贯通 ==========

test('来源标识贯通：N1 真实派发的载荷喂给 parsePushRoute，四事件均解析出正确来源控制台', async () => {
  const cases = {
    todo: () => descriptors().todo,
    nodeDone: () => descriptors().nodeDone,
    chainDone: () => descriptors().chainDone,
    sessionReply: () => descriptors().sessionReply,
    permissionRequest: () => descriptors().permissionRequest,
  };
  for (const [name, make] of Object.entries(cases)) {
    const fake = fakeHuawei();
    const target = device(name === 'nodeDone' || name === 'sessionReply' ? B : A, on());
    const { dispatcher } = makeDispatcher(fake, [target]);
    await dispatcher.dispatch(make());
    assert.equal(fake.calls.sends.length, 1, `${name} 应派发成功`);
    // 把 N1 真正产出的 data 载荷原样交给 N2，验证 consoleOrigin 贯通。
    const route = parsePushRoute(JSON.stringify(deliveredData(fake.calls.sends[0])));
    assert.ok(route, `${name} 的载荷应被识别为推送路由`);
    assert.equal(route.origin, target.origin, `${name} 的来源标识贯通到 N2`);
  }
});

test('N2 路由：来源机直开、异机先切后开、已解绑只提示，不误跳', async () => {
  const todo = descriptors().todo;
  const payload = { consoleOrigin: B, consoleName: '笔记本', kind: todo.kind, key: todo.key, title: todo.title, body: todo.body, route: { page: 'todos', cardId: '7' } };

  const same = appHarness({ current: A });
  await applyPushRoute({ ...{ win: same.win, storage: same.storage, consoles: same.consoles, current: () => same.current, switchConsole: async o => same.log.push(['switch', o]), notice: m => same.log.push(['notice', m]), openSession: () => true }, raw: payload });
  assert.deepEqual(same.log, [['switch', B]], '来源是笔记本、当前台式机 → 先切');
  assert.ok(same.storage.getItem(PENDING_PUSH_ROUTE_KEY), '切换前暂存路由');
  // 切换完成、进入笔记本后 drain 再定位。
  const stashed = { consoleOrigin: B, route: { page: 'todos', cardId: '7' } };
  await applyPushRoute({ win: same.win, storage: same.storage, consoles: same.consoles, current: () => B, switchConsole: async () => {}, notice: m => same.log.push(['notice', m]), openSession: () => true, raw: stashed });
  assert.ok(same.log.some(e => e[0] === 'tab' && e[1] === 'todos'), '进入来源后定位到待办');
  assert.equal(same.win.AutoloopPendingCard, '7');

  const direct = appHarness({ current: B });
  await applyPushRoute({ win: direct.win, storage: direct.storage, consoles: direct.consoles, current: () => direct.current, switchConsole: async () => assert.fail('不应切换'), notice: m => direct.log.push(['notice', m]), openSession: () => true, raw: { ...payload, consoleOrigin: B } });
  assert.ok(direct.log.some(e => e[0] === 'tab' && e[1] === 'todos'), '来源即当前 → 直达不切换');

  const unbound = appHarness({ current: A });
  await applyPushRoute({ win: unbound.win, storage: unbound.storage, consoles: unbound.consoles, current: () => unbound.current, switchConsole: async () => assert.fail('不应切换'), notice: m => unbound.log.push(['notice', m]), openSession: () => true, raw: { ...payload, consoleOrigin: 'https://gone.example.com' } });
  assert.deepEqual(unbound.log.map(e => e[0]), ['notice'], '已解绑来源只提示，不导航不切换');
});

test('fake 原生桥端到端：N1 派发 → 载荷经桥交回 App → attachPushClient.drain 完成来源切换与定位', async () => {
  const fake = fakeHuawei();
  const onB = device(B, on());
  const { dispatcher } = makeDispatcher(fake, [onB]);
  await dispatcher.dispatch(descriptors().nodeDone);
  assert.equal(fake.calls.sends.length, 1);
  const data = deliveredData(fake.calls.sends[0]);
  assert.equal(data.consoleOrigin, B);

  // 模拟 HMS 把该推送作为冷启动点击载荷交给原生桥。
  const bridge = fakeNativeBridge({ token: onB.pushToken, launch: JSON.stringify(data) });
  const h = appHarness({ current: A });
  const client = attachPushClient({
    win: h.win, storage: h.storage, bridge,
    fetchImpl: async () => ({ status: 200 }), listConsoles: () => h.consoles, current: () => h.current,
    tokenFor: async () => 'device-token', switchConsole: async origin => h.log.push(['switch', origin]),
    isReady: () => true, notice: m => h.log.push(['notice', m]),
    openSession: (w, click) => { h.log.push(['session', click.sessionId]); return true; },
  });
  await client.drain(); // 取走冷启动载荷并解析来源
  assert.ok(h.log.some(e => e[0] === 'switch' && e[1] === B), '冷启动点击 → 切到来源控制台');
  assert.equal(bridge.takeLaunchRoute(), null, '桥载荷只取一次');
  // 切换完成、当前控制台变为来源后再次进入：暂存路由被消费并定位，不再切换。
  h.current = B;
  await client.drain();
  assert.ok(h.log.some(e => e[0] === 'tab' && e[1] === 'dag'), '进入来源后定位到节点交付');
  assert.equal(h.log.filter(e => e[0] === 'switch').length, 1, '二次 drain 不重复切换');
  assert.equal(h.store.has(PENDING_PUSH_ROUTE_KEY), false, '暂存路由只消费一次');
  client.stop();
});

test('原生桥不可用：登记状态如实标注不可用，不阻塞 App 启动', async () => {
  const h = appHarness();
  const statuses = [];
  const client = attachPushClient({
    win: h.win, storage: h.storage, bridge: null,
    fetchImpl: async () => ({ status: 200 }), listConsoles: () => h.consoles, current: () => h.current,
    tokenFor: async () => null, switchConsole: async () => {}, isReady: () => true,
    notice: () => {}, onStatus: s => statuses.push(s),
  });
  const stop = client.start();
  assert.ok(statuses.some(s => s.available === false && s.reason === 'NO_BRIDGE'), '如实标注系统推送不可用');
  stop();
  client.stop();
});

test('token 事件经 fake 桥触发登记：合法 token 上报每个控制台，刷新后全部重传', async () => {
  const win = { addEventListener(type, fn) { (this._l ||= {})[type] = fn; }, removeEventListener() {} };
  const posted = [];
  const fetchImpl = async (url, init) => { posted.push({ url, method: init.method }); return { status: 200 }; };
  const { createPushRegistration } = await import('../mobile/src/features/push-registration/index.mjs');
  const reg = createPushRegistration({
    win, bridge: fakeNativeBridge({ token: 'push-token-n4-abc12345' }),
    listConsoles: () => CONSOLES, tokenFor: async origin => `device@${origin}`, fetchImpl,
  });
  reg.start();
  await reg.idle();
  assert.equal(posted.filter(p => p.method === 'POST').length, 2, '同一 token 上报台式机与笔记本');
  win._l[PUSH_TOKEN_EVENT]({ detail: { token: 'push-token-n4-refreshed' } });
  await reg.idle();
  assert.equal(posted.filter(p => p.method === 'POST').length, 4, 'token 刷新后两台控制台全部重传');
  win._l[PUSH_STATUS_EVENT]({ detail: { available: false, reason: 'NO_BRIDGE' } });
  assert.equal(reg.status.available, false);
});
