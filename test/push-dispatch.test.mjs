import test from 'node:test';
import assert from 'node:assert/strict';
import { createPushDispatcher, withPush } from '../src/push-dispatch.mjs';
import { resolveHuaweiPush, resolveConsoleName } from '../src/config.mjs';
import {
  buildTodoNotification, buildNodeDoneNotification, buildChainDoneNotification, buildSessionReplyNotification,
} from '../mobile/src/features/notifications/index.mjs';

const SECRET = 'hw-client-secret-ABCDEFGHIJKLMNOP';
const huawei = { clientId: 'cid-1', clientSecret: SECRET, appId: 'app-1', tokenUrl: 'https://oauth.fake/token', apiBase: 'https://push.fake' };

// fake 华为 API：记录请求，可编排 OAuth/发送结果。
function fakeHuawei({ expiresIn = 3600, failTokens = new Set(), rejectFirstSend = false } = {}) {
  const calls = { oauth: 0, sends: [] };
  let clock = 1_000_000;
  let issued = 0;
  let rejected = false;
  const fetchImpl = async (url, init) => {
    if (url === huawei.tokenUrl) {
      calls.oauth += 1;
      issued += 1;
      return { status: 200, json: async () => ({ access_token: `access-${issued}`, expires_in: expiresIn }) };
    }
    const body = JSON.parse(init.body);
    const token = body.message.token[0];
    calls.sends.push({ url, auth: init.headers.authorization, token, body });
    if (rejectFirstSend && !rejected) { rejected = true; return { status: 401, json: async () => ({ code: '80200003' }) }; }
    if (failTokens.has(token)) throw new Error(`network down for ${token}`);
    return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
  };
  return { fetchImpl, calls, now: () => clock, tick: ms => { clock += ms; } };
}

const ORIGIN = 'https://laptop.example.com';
const device = (id, prefs = {}) => ({ id, pushToken: `push-token-${id}-xxxxxxxx`, platform: 'hms', origin: ORIGIN, prefs: { master: true, console: true, ...prefs } });
const todo = (id = 1, createdAt = 't1') => buildTodoNotification({ id, title: '要决策', createdAt, project: '/p/demo' });
const nodeDone = () => buildNodeDoneNotification({ runId: 'r1', nodeId: 'n1', advanceId: 'a1', outcome: 'done', summary: '完成', project: '/p/demo', detail: { prUrl: 'https://x/pr/1' } });
const chainDone = () => buildChainDoneNotification({ type: 'dag.chain.complete', runId: 'r1', planName: 'plan', project: '/p/demo' });
const sessionReply = () => buildSessionReplyNotification({ id: 's1', kind: 'normal', title: '会话', project: '/p/demo', messages: [{ role: 'agent', at: '2026-11-30T00:00:00Z' }] });

function make(fake, devices, extra = {}) {
  const logs = [];
  const dispatcher = createPushDispatcher({ huawei, consoleName: '笔记本', listTargets: () => devices, fetchImpl: fake.fetchImpl, now: fake.now, log: m => logs.push(m), ...extra });
  return { dispatcher, logs };
}

test('四类事件 × 多设备：每台符合偏好的设备各收一条', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a'), device('b')]);
  for (const d of [todo(), nodeDone(), chainDone(), sessionReply()]) {
    assert.ok(d, '描述构建成功');
    assert.deepEqual((await dispatcher.dispatch(d)).sort(), ['a', 'b']);
  }
  assert.equal(fake.calls.sends.length, 8);
  const kinds = new Set(fake.calls.sends.map(s => JSON.parse(s.body.message.data).kind));
  assert.equal(kinds.size, 4);
});

test('推送正文包含来源、项目、任务和回复开头且总长不超过30字', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  const descriptor = buildSessionReplyNotification({ id: 's', kind: 'normal', title: '修复登录', project: '/p/项目A', messages: [{ role: 'agent', text: '已完成测试并准备交付', at: '2026-12-07T00:00:00Z' }] });
  await dispatcher.dispatch(descriptor);
  const { title, body } = fake.calls.sends[0].body.message.notification;
  assert.ok([...title + body].length <= 30);
  for (const part of ['笔记本', '项目A', '修复登录', '已完成']) assert.ok(body.includes(part), part);
});

test('长项目名称优先保留可辨认前缀，同时保留任务和回复', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')], { consoleName: '公司' });
  const descriptor = buildSessionReplyNotification({ id: 's', kind: 'normal', title: '多平台通知格式', project: '/p/multiagent-autoloop', messages: [{ role: 'agent', text: '已完成修复和测试', at: '2026-12-07T00:00:00Z' }] });
  await dispatcher.dispatch(descriptor);
  const { title, body } = fake.calls.sends[0].body.message.notification;
  assert.ok([...title + body].length <= 30);
  assert.ok(body.includes('【公司】'));
  assert.ok(body.includes('multiage'));
  assert.ok(body.includes('多平台通'));
  assert.ok(body.includes('已完'));
});

test('正文格式（2026-12-08 主人定）：任务摘要固定优先，输出内容接在后面填满30字', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  const descriptor = buildSessionReplyNotification({ id: 's', kind: 'normal', title: '修复推送通知格式与字数分配', project: '/p/demo', messages: [{ role: 'agent', text: '已经按部门分别汇总完成，请查收确认', at: '2026-12-08T00:00:00Z' }] });
  await dispatcher.dispatch(descriptor);
  const { title, body } = fake.calls.sends[0].body.message.notification;
  assert.equal([...title + body].length, 30, '标题+正文满 30 字');
  // 预算 19 字 = 控制台 3 + 项目 4 + 摘要 8（≤12 且给内容留 4 字底）+ 内容 4，标题+正文满 30。
  assert.equal(body, '【笔记本】【demo】修复推送通知格式已经按部');
});

test('正文格式：短摘要时长内容自动占满剩余字数', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  const descriptor = buildSessionReplyNotification({ id: 's', kind: 'normal', title: '修复登录', project: '/p/项目A', messages: [{ role: 'agent', text: '已完成测试并准备交付，请确认后合并', at: '2026-12-08T00:00:00Z' }] });
  await dispatcher.dispatch(descriptor);
  const { title, body } = fake.calls.sends[0].body.message.notification;
  assert.equal([...title + body].length, 30, '标题+正文满 30 字');
  assert.ok(body.includes('修复登录'), '短摘要完整保留');
  assert.ok(body.endsWith('已完成测试并准备交'), '剩余字数全部给输出内容');
});

test('偏好过滤矩阵：全局关/本控制台关的设备不收推送，缺省开启', async () => {
  const fake = fakeHuawei();
  const devices = [device('on'), device('masterOff', { master: false }), device('consoleOff', { console: false }), { id: 'noprefs', pushToken: 'push-token-noprefs-xxxx', platform: 'hms', origin: ORIGIN }];
  const { dispatcher } = make(fake, devices);
  assert.deepEqual((await dispatcher.dispatch(todo())).sort(), ['noprefs', 'on']);
});

test('revision 去重：同 key 只推一次，重开产生新 revision 再推', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(todo(1, 't1'));
  await dispatcher.dispatch(todo(1, 't1'));
  assert.equal(fake.calls.sends.length, 1);
  await dispatcher.dispatch(todo(1, 't2'));
  assert.equal(fake.calls.sends.length, 2);
});

test('解绑即停推：设备从目标列表消失后不再收到推送', async () => {
  const fake = fakeHuawei();
  let devices = [device('a'), device('b')];
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => devices, fetchImpl: fake.fetchImpl, now: fake.now });
  await dispatcher.dispatch(todo(1));
  devices = [device('b')];
  const sent = await dispatcher.dispatch(todo(2));
  assert.deepEqual(sent, ['b']);
});

test('单设备失败静默隔离：其他设备照推，失败设备下次可重试，日志不含凭据与 token', async () => {
  const bad = device('bad');
  const fake = fakeHuawei({ failTokens: new Set([bad.pushToken]) });
  const { dispatcher, logs } = make(fake, [bad, device('good')]);
  assert.deepEqual(await dispatcher.dispatch(todo()), ['good']);
  // #520：失败与成功设备各落一条结构化投递记录（此前只有失败一条）。
  assert.equal(logs.length, 2);
  const failures = logs.filter(record => record.type === 'push' && !record.ok);
  const successes = logs.filter(record => record.type === 'push' && record.ok);
  assert.equal(failures.length, 1);
  assert.equal(successes.length, 1);
  const text = JSON.stringify(logs);
  assert.ok(!text.includes(SECRET) && !text.includes(bad.pushToken) && !text.includes('access-'), '日志不含凭据/token');
  fake.calls.sends.length = 0;
  await dispatcher.dispatch(todo());
  assert.deepEqual(fake.calls.sends.map(s => s.token), [bad.pushToken], '失败设备重试，成功设备不重复');
});

test('OAuth token 缓存：未到期复用，到期前提前刷新', async () => {
  const fake = fakeHuawei({ expiresIn: 3600 });
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(todo(1));
  await dispatcher.dispatch(todo(2));
  assert.equal(fake.calls.oauth, 1);
  fake.tick(3600 * 1000 - 30_000); // 距到期 <60s 提前量
  await dispatcher.dispatch(todo(3));
  assert.equal(fake.calls.oauth, 2);
  assert.equal(fake.calls.sends.at(-1).auth, 'Bearer access-2');
});

test('并发分发共用一次 OAuth；服务端拒绝 access token 时刷新后重试一次', async () => {
  const fake = fakeHuawei({ rejectFirstSend: true });
  const { dispatcher } = make(fake, [device('a'), device('b')]);
  await dispatcher.dispatch(todo());
  assert.equal(fake.calls.oauth, 2, '首次 + 被拒后的强制刷新');
  assert.equal(fake.calls.sends.length, 3);
});

test('凭据未配置：整体停用，不发任何请求', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei: null, listTargets: () => [device('a')], fetchImpl: fake.fetchImpl });
  assert.equal(dispatcher.enabled, false);
  assert.deepEqual(await dispatcher.dispatch(todo()), []);
  assert.equal(fake.calls.oauth + fake.calls.sends.length, 0);
});

test('OAuth 不可达：dispatch 不抛出、日志脱敏', async () => {
  const logs = [];
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device('a')], fetchImpl: async () => { throw new Error(`connect fail ${SECRET}`); }, log: m => logs.push(m) });
  assert.deepEqual(await dispatcher.dispatch(todo()), []);
  assert.ok(!logs.join('\n').includes(SECRET));
});

test('推送内容只含白名单清洗后的字段：凭据值与正文不进载荷', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(buildTodoNotification({ id: 9, title: 'deploy token=sk-abcdef123456 now', text: '长正文 password=hunter2', createdAt: 't', project: '/p/demo' }));
  const raw = JSON.stringify(fake.calls.sends[0].body);
  assert.ok(!raw.includes('sk-abcdef123456') && !raw.includes('hunter2') && !raw.includes('长正文'));
  assert.equal(JSON.parse(fake.calls.sends[0].body.message.data).route.cardId, '9');
});

test('推送载荷（Spec §3）：data 含 kind/key/consoleOrigin/consoleName/title/body/route，不含 token/凭据', async () => {
  const fake = fakeHuawei();
  const other = { ...device('b'), origin: 'http://127.0.0.1:4100' };
  const { dispatcher } = make(fake, [device('a'), other]);
  const d = nodeDone();
  await dispatcher.dispatch(d);
  const byToken = Object.fromEntries(fake.calls.sends.map(s => [s.token, JSON.parse(s.body.message.data)]));
  const data = byToken[device('a').pushToken];
  assert.deepEqual(Object.keys(data).sort(), ['body', 'consoleName', 'consoleOrigin', 'key', 'kind', 'route', 'title']);
  assert.equal(data.kind, d.kind);
  assert.equal(data.key, d.key);
  assert.equal(data.consoleOrigin, ORIGIN);
  assert.equal(data.consoleName, '笔记本');
  assert.equal(data.title, '节点已完成');
  assert.deepEqual(data.route, { page: d.click.page, runId: 'r1', ...(d.click.nodeId ? { nodeId: String(d.click.nodeId) } : {}) });
  assert.equal(byToken[other.pushToken].consoleOrigin, 'http://127.0.0.1:4100', '每台设备带它注册时访问本控制台的地址');
  const raw = JSON.stringify(fake.calls.sends.map(s => s.body.message.data));
  assert.ok(!raw.includes('push-token-') && !raw.includes(SECRET) && !raw.includes('access-'));
});

test('consoleName 缺省取来源地址的主机名，并做清洗截断', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device('a')], fetchImpl: fake.fetchImpl, now: fake.now });
  await dispatcher.dispatch(todo());
  assert.equal(JSON.parse(fake.calls.sends[0].body.message.data).consoleName, 'laptop.example.com');
});

test('设备名称优先，未命名时用公网域名，不影响点击来源', async () => {
  const fake = fakeHuawei();
  const devices = [{ ...device('a'), origin: 'http://127.0.0.1:50761', consoleName: '书房' }, { ...device('b'), origin: 'http://127.0.0.1:50761' }];
  const dispatcher = createPushDispatcher({ huawei, publicHost: 'public.example.com', listTargets: () => devices, fetchImpl: fake.fetchImpl, now: fake.now });
  await dispatcher.dispatch(todo());
  const payloads = fake.calls.sends.map(call => JSON.parse(call.body.message.data));
  assert.deepEqual(payloads.map(data => data.consoleName), ['书房', 'public.example.com']);
  assert.ok(payloads.every(data => data.consoleOrigin === 'http://127.0.0.1:50761'));
});

test('没有可用名称或公网域名时不把本机地址写进通知', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [{ ...device('a'), origin: 'http://127.0.0.1:50761' }], fetchImpl: fake.fetchImpl, now: fake.now });
  await dispatcher.dispatch(todo());
  const message = fake.calls.sends[0].body.message;
  assert.ok(message.notification.body.includes('【控制台】'));
  assert.ok(!message.notification.body.includes('127.0.0.1'));
});

test('点击跳转拉起本仓库 App（包名取 capacitor appId），不是臆造包名', async () => {
  const { readFileSync } = await import('node:fs');
  const appId = JSON.parse(readFileSync(new URL('../mobile/app/capacitor.config.json', import.meta.url), 'utf8')).appId;
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(todo());
  const click = fake.calls.sends[0].body.message.android.notification.click_action;
  assert.equal(click.type, 1);
  // 杀 App 冷启动点击直达（2026-12-02 A 组验收缺口）：HMS 的 data 透传仅 NC≥9.1.1 生效，
  // 官方可靠做法是把路由编进 intent URI 的 S.data extra（App 端 captureLaunchRoute 读同名 extra），
  // 并带 FLAG_ACTIVITY_CLEAR_TOP（0x04000000，官方要求，配合 singleTask 走 onNewIntent）。
  // 载荷瘦身（复审 P2-1）：App 端 parsePushRoute 只消费 consoleOrigin+route；全量复制 data 会让
  // 最长中文正文的消息体超华为 4096B 硬上限被确定性拒收，故 S.data 只带这两个字段。
  const intentRoute = JSON.stringify({ consoleOrigin: ORIGIN, route: { page: 'todos', cardId: '1' } });
  assert.equal(click.intent, `#Intent;compo=${appId}/.MainActivity;S.data=${encodeURIComponent(intentRoute)};launchFlags=0x04000000;end`);
  // App 端按 intent.getStringExtra("data") 还原路由：必须能解析出 consoleOrigin 与 route。
  const decoded = JSON.parse(decodeURIComponent(/S\.data=([^;]+);/.exec(click.intent)[1]));
  assert.equal(decoded.consoleOrigin, ORIGIN);
  assert.equal(decoded.route.page, 'todos');
  assert.equal(decoded.title, undefined, 'S.data 不复制 title/body（防消息体超 4096B）');
});

// 华为 Push Kit 消息体硬上限 4096B（不含 token）：最长中文正文（title 80 字 + body 200 字截断上限）
// 也不许超限——超限时 REST 直接拒收，表现为「API 报错、手机收不到」（复审 P2-1 的确定性回归护栏）。
test('消息体大小护栏：最长中文正文不触华为 4096B 上限', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  const zh = n => '决'.repeat(n);
  await dispatcher.dispatch({
    kind: 'permission-request', key: 'permission-request:s1:p1',
    title: zh(80), body: `${zh(60)} · execute · ${zh(120)} · 项目 demo`,
    click: { page: 'session', sessionId: 's1' }, badgeCount: 1,
  });
  assert.equal(fake.calls.sends.length, 1);
  const bytes = Buffer.byteLength(JSON.stringify(fake.calls.sends[0].body), 'utf8');
  assert.ok(bytes < 4096, `消息体 ${bytes}B 触达华为 4096B 上限，推送会被拒收`);
});

// ---- 桌面角标（#450）：Push Kit badge 字段，todo 与 permission-request 携带 ----
test('todo 推送带华为角标 badge：描述符带 badgeCount 时按 set_num 精确设置', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch({ ...todo(), badgeCount: 3 });
  const badge = fake.calls.sends[0].body.message.android.notification.badge;
  assert.ok(badge, 'todo 通知必须带 badge 字段');
  assert.equal(badge.set_num, 3, '角标数 = 该设备开放待办数（含未决权限，由描述符携带）');
  assert.equal(badge.class, 'cool.autoloop.console.MainActivity', '角标落在入口 Activity');
  assert.equal(badge.add_num, undefined, '有精确数时不用累加');
});

test('badgeCount 缺失时回退 add_num:1；非计数类通知（节点完成/会话回复/整链完成）不带 badge', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(todo());
  assert.deepEqual(fake.calls.sends[0].body.message.android.notification.badge, { class: 'cool.autoloop.console.MainActivity', add_num: 1 });
  for (const kind of ['node-done', 'session-reply', 'chain-done']) {
    const before = fake.calls.sends.length;
    await dispatcher.dispatch({ kind, key: `${kind}:x:1`, title: 't', body: 'b', click: { page: 'x' } });
    assert.equal(fake.calls.sends.length, before + 1);
    assert.equal(fake.calls.sends.at(-1).body.message.android.notification.badge, undefined, `${kind} 不占角标`);
  }
});

test('permission-request 推送同样带 badge（未决权限计入角标口径）', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch({ kind: 'permission-request', key: 'permission-request:s1:p1', title: 't', body: 'b', badgeCount: 2, click: { page: 'session', sessionId: 's1' } });
  const message = fake.calls.sends[0].body.message;
  assert.equal(message.android.notification.badge.set_num, 2);
  assert.deepEqual(JSON.parse(message.data).route, { page: 'session', sessionId: 's1' });
});

test('badge 数封顶 99（Push Kit set_num 上限），负数/非数按缺失回退', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch({ ...todo(), key: 'todo:big:1', badgeCount: 150 });
  assert.equal(fake.calls.sends[0].body.message.android.notification.badge.set_num, 99);
  await dispatcher.dispatch({ ...todo(), key: 'todo:neg:1', badgeCount: -2 });
  assert.deepEqual(fake.calls.sends[1].body.message.android.notification.badge, { class: 'cool.autoloop.console.MainActivity', add_num: 1 });
});

test('withPush：原通知先走，推送异常不影响原通知；停用时不触发', async () => {
  const seen = [];
  const calls = [];
  const dispatcher = { enabled: true, dispatch: async d => { calls.push(d.key); throw new Error('boom'); } };
  withPush(d => seen.push(d.key), dispatcher)(todo());
  await new Promise(r => setImmediate(r));
  assert.equal(seen.length, 1);
  assert.equal(calls.length, 1);
  const off = [];
  withPush(d => off.push(d.key), { enabled: false, dispatch: async () => assert.fail('不应调用') })(todo());
  assert.equal(off.length, 1);
});

test('resolveHuaweiPush：缺凭据返回 null，端点非法回退默认', () => {
  assert.equal(resolveHuaweiPush(undefined), null);
  assert.equal(resolveHuaweiPush({ clientId: 'x' }), null);
  const warn = console.warn; console.warn = () => {};
  try {
    const cfg = resolveHuaweiPush({ clientId: 'x', clientSecret: 'y', apiBase: 'http://evil.example.com' });
    assert.equal(cfg.apiBase, 'https://push-api.cloud.huawei.com');
    assert.equal(cfg.appId, 'x');
  } finally { console.warn = warn; }
});

test('resolveConsoleName：可选显示名，去控制字符并截断，空值为 null', () => {
  assert.equal(resolveConsoleName(undefined), null);
  assert.equal(resolveConsoleName('   '), null);
  assert.equal(resolveConsoleName(' 笔记本\n '), '笔记本');
  assert.equal(resolveConsoleName('x'.repeat(80)).length, 60);
});

// ---- 消息分类（2026-12-01 推送全灭事故；2026-12-02 更正字段层级）：不带 category 的消息被华为按资讯营销类频控（每设备每日 2~5 条），
// 超额异步丢弃且 REST 仍返回 80000000——表现为「API 成功但手机完全收不到」。主人已获批「工作事项提醒」自分类权益，
// 本控制台全部通知（待办/待我处理/会话回复/节点与整链完成）均属工作事项/流程提醒场景，统一携带 category=WORK。
test('全部通知种类携带华为消息分类 category=WORK（自分类权益生效前提）', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch({ ...todo(), badgeCount: 1 });
  await dispatcher.dispatch({ kind: 'permission-request', key: 'permission-request:s1:p1', title: 't', body: 'b', badgeCount: 1, click: { page: 'session', sessionId: 's1' } });
  for (const kind of ['node-done', 'session-reply', 'chain-done']) {
    await dispatcher.dispatch({ kind, key: `${kind}:x:1`, title: 't', body: 'b', click: { page: 'x' } });
  }
  assert.equal(fake.calls.sends.length, 5);
  for (const send of fake.calls.sends) {
    // category 必须是 AndroidConfig（message.android）层级字段——AndroidNotification 结构体没有 category，
    // 放错层级会被华为静默忽略，消息仍按 MARKETING 频控（官方文档：https-send-api AndroidConfig.category）。
    assert.equal(send.body.message.android.category, 'WORK',
      `kind=${JSON.parse(send.body.message.data).kind} 必须在 android 层级携带 category=WORK，否则被按营销类频控静默丢弃`);
    assert.equal(send.body.message.android.notification.category, undefined,
      'category 放在 android.notification 里会被华为当作未知字段忽略（2026-12-02 三次全灭事故根因）');
  }
});
