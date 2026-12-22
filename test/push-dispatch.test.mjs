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

test('取消 30 字上限并启用华为 BigText（style=1）：完整展示来源、项目、固定任务摘要与长文正文', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')], { consoleName: '公司主力机' });
  const replyText = '已完成两套结算卡片对比，推荐方案 B（增大主按钮间距至 14px，显著降低移动端误触，并保留金额明细一屏可见）。\n\n交互设计稿已生成并放入「产物」页，确认后立刻推进拆解与落盘。';
  const descriptor = buildSessionReplyNotification({
    id: 's',
    kind: 'design',
    title: '优化结算页视觉方案',
    project: '/p/multiagent-autoloop',
    messages: [{ role: 'agent', text: replyText, at: '2026-12-10T00:00:00Z' }],
  });
  await dispatcher.dispatch(descriptor);
  const msg = fake.calls.sends[0].body.message;
  const { title, body } = msg.notification;
  const androidNotif = msg.android.notification;
  assert.equal(title, '你有新会话回复');
  assert.ok([...title + body].length > 30, '彻底取消 30 字总预算限制');
  for (const part of ['【公司主力机】', '【multiagent-autoloop】', '优化结算页视觉方案', '已完成两套结算卡片对比']) {
    assert.ok(body.includes(part), `折叠摘要应完整包含 ${part}`);
  }
  assert.equal(androidNotif.style, 1, '启用华为推送大文本样式 style=1');
  assert.equal(androidNotif.big_title, title);
  assert.ok(androidNotif.big_body.includes('【公司主力机】【multiagent-autoloop】【设计】优化结算页视觉方案'));
  assert.ok(androidNotif.big_body.includes('\n\n'), 'big_body 保留多行段落');
  assert.ok(androidNotif.big_body.includes('确认后立刻推进拆解与落盘'));
});

test('待办长文推送：big_body 包含待办背景与选项列表，且严守 4096B 上限', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')], { consoleName: '公司主力机' });
  const card = buildTodoNotification({
    id: 312,
    createdAt: '2026-12-10T00:00:00Z',
    project: '/p/multiagent-autoloop',
    title: 'Mac 桌面版关闭窗口或彻底退出后，系统通知应怎样送达？',
    text: '影响：决定是否需要付费苹果开发者账号与云端转发服务。',
    options: ['关窗口常驻菜单栏持续收通知', '彻底退出也走远程推送'],
    recommend: 0,
  });
  await dispatcher.dispatch(card);
  const msg = fake.calls.sends[0].body.message;
  assert.equal(msg.android.notification.style, 1);
  assert.match(msg.android.notification.big_body, /影响：决定是否需要付费苹果开发者账号/);
  assert.match(msg.android.notification.big_body, /选项 1（推荐）：关窗口常驻菜单栏持续收通知/);
  assert.match(msg.android.notification.big_body, /选项 2：彻底退出也走远程推送/);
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

test('推送内容只含白名单清洗后的字段：长文脱敏展示，凭据值与 route 外泄不进载荷', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')]);
  await dispatcher.dispatch(buildTodoNotification({ id: 9, title: 'deploy token=sk-abcdef123456 now', text: '长正文说明 password=hunter2', createdAt: 't', project: '/p/demo', rawSecret: 'MUST_NOT_LEAK_FIELD' }));
  const raw = JSON.stringify(fake.calls.sends[0].body);
  assert.ok(!raw.includes('sk-abcdef123456') && !raw.includes('hunter2') && !raw.includes('MUST_NOT_LEAK_FIELD'));
  assert.ok(raw.includes('长正文说明'), '脱敏后的待办背景正文进入长文通知');
  const parsedData = JSON.parse(fake.calls.sends[0].body.message.data);
  assert.deepEqual(parsedData.route, { page: 'todos', cardId: '9' }, 'route 只带定位 id，不带正文');
});

test('推送载荷（Spec §3 & §2.2）：data 含 kind/key/consoleOrigin/consoleName/title/body/longBody/route，不含 token/凭据', async () => {
  const fake = fakeHuawei();
  const other = { ...device('b'), origin: 'http://127.0.0.1:4100' };
  const { dispatcher } = make(fake, [device('a'), other]);
  const d = nodeDone();
  await dispatcher.dispatch(d);
  const byToken = Object.fromEntries(fake.calls.sends.map(s => [s.token, JSON.parse(s.body.message.data)]));
  const data = byToken[device('a').pushToken];
  assert.deepEqual(Object.keys(data).sort(), ['body', 'consoleName', 'consoleOrigin', 'key', 'kind', 'longBody', 'route', 'title']);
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

test('Android 推送带已登记的控制台 ID 以区分共用中转的主机', async () => {
  const fake = fakeHuawei();
  const consoleId = 'con_0123456789abcdef';
  const { dispatcher } = make(fake, [{ ...device('a'), consoleId }]);
  await dispatcher.dispatch(nodeDone());
  const body = fake.calls.sends[0].body.message;
  assert.equal(JSON.parse(body.data).consoleId, consoleId);
  const intent = body.android.notification.click_action.intent;
  const encoded = /S\.data=([^;]+)/.exec(intent)?.[1];
  assert.equal(JSON.parse(decodeURIComponent(encoded)).consoleId, consoleId);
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
test('消息体大小护栏：超长中文、Emoji 簇、双重 JSON 转义与孤立代理项均严守华为 4096B 上限且不产生非法 UTF-16', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')], { consoleName: '公司主力控制台名称较长测试' });
  const cases = [
    { key: 'zh-5000', text: '决'.repeat(5000) },
    { key: 'emoji-zwj', text: '告警🚀👨‍👩‍👧‍👦🇨🇳✨'.repeat(800) },
    { key: 'json-escape', text: '第1行 "引用" \\反斜杠\\\n第2行\t内容 '.repeat(600) },
    { key: 'lone-surrogate', text: `起始\uD83D孤立\uDE80${'超长正文'.repeat(1200)}` },
  ];
  for (const item of cases) {
    const d = buildSessionReplyNotification({
      id: `s-${item.key}`,
      kind: 'normal',
      title: '长文边界压测任务标题'.repeat(4),
      project: '/p/multiagent-autoloop-enterprise',
      messages: [{ role: 'agent', text: item.text, at: '2026-12-10T01:00:00Z' }],
    });
    await dispatcher.dispatch(d);
    const sent = fake.calls.sends.at(-1).body;
    const serialized = JSON.stringify(sent);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    assert.ok(bytes < 4096, `${item.key} 消息体 ${bytes}B 超过华为 4096B 上限`);
    assert.equal(serialized.isWellFormed(), true, `${item.key} 序列化 JSON 不得含非法 UTF-16`);
    assert.equal(sent.message.notification.body.isWellFormed(), true);
    assert.equal(sent.message.android.notification.big_body.isWellFormed(), true);
    assert.ok(sent.message.android.notification.big_body.length > 100, `${item.key} 应在安全预算内尽量保留长文`);
  }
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

test('标题或摘要以【开头时，推送正文与 big_body 仍保留【控制台】【项目】来源前缀', async () => {
  const fake = fakeHuawei();
  const { dispatcher } = make(fake, [device('a')], { consoleName: '公司主力机' });
  const card = buildTodoNotification({
    id: 404,
    createdAt: '2026-12-10T03:00:00Z',
    project: '/p/multiagent-autoloop',
    title: '【紧急】是否回滚结算配置？',
    text: '【背景】线上监控发现异常波动。',
    options: ['立即回滚', '继续观察'],
    recommend: 0,
  });
  await dispatcher.dispatch(card);
  const msg = fake.calls.sends[0].body.message;
  assert.ok(msg.notification.body.startsWith('【公司主力机】【multiagent-autoloop】【紧急】是否回滚结算配置'),
    `折叠正文丢失来源前缀：${msg.notification.body}`);
  assert.ok(msg.android.notification.big_body.startsWith('【公司主力机】【multiagent-autoloop】【紧急】是否回滚结算配置'),
    `展开正文丢失来源前缀：${msg.android.notification.big_body}`);
});

test('字段边界与极端多中文字段：consoleName/route 跨代理对截断不产生非法 UTF-16，且极端元字段仍严守 4096B', async () => {
  const fake = fakeHuawei();
  const emojiBoundaryDevice = {
    ...device('emoji-dev'),
    consoleName: `${'A'.repeat(59)}🚀尾部`,
    origin: `https://console.example.com/${'p'.repeat(190)}🚀`,
  };
  const { dispatcher } = make(fake, [emojiBoundaryDevice]);
  await dispatcher.dispatch({
    kind: 'custom-alert',
    key: `${'键'.repeat(199)}🚀`,
    title: `${'标'.repeat(75)}🚀`,
    project: `${'项'.repeat(75)}🚀`,
    shortBody: `${'摘'.repeat(240)}🚀`,
    longBody: `${'长'.repeat(2000)}🚀`,
    click: { page: 'node-delivery', runId: `${'跑'.repeat(119)}🚀`, nodeId: `${'节'.repeat(119)}🚀` },
  });
  const sent = fake.calls.sends[0].body;
  const serialized = JSON.stringify(sent);
  const bytes = Buffer.byteLength(serialized, 'utf8');
  assert.ok(bytes < 4096, `极端多中文字段消息体 ${bytes}B 超过华为 4096B 上限`);
  assert.equal(serialized.isWellFormed(), true, '任何元字段截断均不得拆裂 UTF-16 代理对');
  assert.equal(JSON.parse(sent.message.data).consoleName.isWellFormed(), true);
});

// ---- HarmonyOS NEXT Push Kit REST v3 双平台分流与双应用隔离（#1188）----
const HARMONY_SECRET = 'hm-client-secret-ZYXWVUTSRQPONMLK';
const huaweiHarmony = {
  projectId: 'proj-hm-1',
  appId: 'hm-app-1',
  clientId: 'hm-cid-1',
  clientSecret: HARMONY_SECRET,
  tokenUrl: 'https://oauth-hm.fake/token',
  apiBase: 'https://push-hm.fake',
};

function fakeDualHuawei({ rejectHarmonyFirstSend = false } = {}) {
  const calls = { hmsOauth: 0, harmonyOauth: 0, hmsSends: [], harmonySends: [] };
  let clock = 2_000_000;
  let hmsIssued = 0;
  let hmIssued = 0;
  let hmRejected = false;
  const fetchImpl = async (url, init = {}) => {
    if (url === huawei.tokenUrl) {
      calls.hmsOauth += 1;
      hmsIssued += 1;
      return { status: 200, json: async () => ({ access_token: `hms-access-${hmsIssued}`, expires_in: 3600 }) };
    }
    if (url === huaweiHarmony.tokenUrl) {
      calls.harmonyOauth += 1;
      hmIssued += 1;
      return { status: 200, json: async () => ({ access_token: `hm-access-${hmIssued}`, expires_in: 3600 }) };
    }
    const body = JSON.parse(init.body);
    if (url.startsWith(`${huawei.apiBase}/v1/`)) {
      calls.hmsSends.push({ url, headers: init.headers, body });
      return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
    }
    if (url.startsWith(`${huaweiHarmony.apiBase}/v3/`)) {
      calls.harmonySends.push({ url, headers: init.headers, body });
      if (rejectHarmonyFirstSend && !hmRejected) {
        hmRejected = true;
        return { status: 401, json: async () => ({ code: '80200003' }) };
      }
      return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
    }
    throw new Error(`unexpected push url: ${url}`);
  };
  return { fetchImpl, calls, now: () => clock, tick: ms => { clock += ms; } };
}

const harmonyDevice = (id, extra = {}) => ({
  id,
  pushToken: `hm-push-token-${id}-yyyyyyyy`,
  platform: 'harmony',
  origin: ORIGIN,
  consoleId: 'con_0123456789abcdef',
  prefs: { master: true, console: true, ...(extra.prefs || {}) },
  ...extra,
});

test('device-auth 支持登记与更新 platform=harmony 推送令牌，既有 hms 零改动', async () => {
  const { createDeviceStore, PUSH_PLATFORMS } = await import('../src/device-auth.mjs');
  assert.deepEqual(PUSH_PLATFORMS, ['hms', 'harmony']);
  const store = createDeviceStore();
  const b1 = store.bindDevice({ token: store.createBinding().token, name: 'Pura X Max', platform: 'HarmonyOS NEXT' });
  const b2 = store.bindDevice({ token: store.createBinding().token, name: 'Mate 60', platform: 'Android' });
  store.setPushToken(b1.deviceToken, { token: 'hm-token-1234567890', platform: 'harmony', consoleName: '主力机' }, { origin: ORIGIN });
  store.setPushToken(b2.deviceToken, { token: 'hms-token-1234567890', platform: 'hms', consoleName: '主力机' }, { origin: ORIGIN });
  const targets = store.listPushTargets();
  assert.equal(targets.find(t => t.id === b1.device.id)?.platform, 'harmony');
  assert.equal(targets.find(t => t.id === b2.device.id)?.platform, 'hms');
  store.setPushToken(b1.deviceToken, { token: 'hm-token-updated-9999', platform: 'harmony' }, { origin: ORIGIN });
  assert.equal(store.listPushTargets().find(t => t.id === b1.device.id)?.pushToken, 'hm-token-updated-9999');
  assert.throws(() => store.setPushToken(b1.deviceToken, { token: 'hm-token-updated-9999', platform: 'apns' }), /不支持的推送通道/);
});

test('harmony Push Kit REST v3：通知 push-type=0 载荷、clickAction、4000B 预算脱敏与角标 push-type=6', async () => {
  const fake = fakeDualHuawei();
  const dispatcher = createPushDispatcher({
    huawei,
    huaweiHarmony,
    consoleName: '家里 Mac Studio',
    listTargets: () => [harmonyDevice('pura')],
    fetchImpl: fake.fetchImpl,
    now: fake.now,
  });
  const card = {
    ...buildTodoNotification({
      id: 88,
      createdAt: '2026-12-18T05:00:00Z',
      project: '/p/multiagent-autoloop',
      title: '确认鸿蒙推送 token=sk-secret999999 是否启用',
      text: `长说明 password=topsecret ${'阔屏体验测试🚀'.repeat(450)}`,
      options: ['启用鸿蒙原生推送', '仅保留应用内轮询'],
      recommend: 0,
    }),
    badgeCount: 7,
  };
  assert.deepEqual(await dispatcher.dispatch(card), ['pura']);
  assert.equal(fake.calls.hmsOauth, 0);
  assert.equal(fake.calls.harmonyOauth, 1);
  assert.equal(fake.calls.harmonySends.length, 2, 'todo 命中 BADGE_KINDS：1 条通知(push-type:0) + 1 条角标(push-type:6)');

  const [notifSend, badgeSend] = fake.calls.harmonySends;
  assert.equal(notifSend.url, `${huaweiHarmony.apiBase}/v3/${huaweiHarmony.projectId}/messages:send`);
  assert.equal(String(notifSend.headers['push-type']), '0');
  const serialized = JSON.stringify(notifSend.body);
  assert.ok(Buffer.byteLength(serialized, 'utf8') <= 4000, '严守 4000B UTF-8 预算');
  assert.equal(serialized.isWellFormed(), true);
  assert.ok(!serialized.includes('sk-secret999999') && !serialized.includes('topsecret'), '双层脱敏生效');

  const notif = notifSend.body.payload.notification;
  assert.equal(notif.category, 'WORK');
  assert.equal(notif.title, '有事项待决策');
  assert.ok(notif.body.startsWith('【家里 Mac Studio】【multiagent-autoloop】'));
  assert.equal(Number.isInteger(notif.notifyId) && notif.notifyId >= 0, true);
  assert.deepEqual(notif.clickAction, {
    actionType: 1,
    action: 'autoloop.intent.OPEN',
    data: {
      consoleOrigin: ORIGIN,
      consoleId: 'con_0123456789abcdef',
      route: { page: 'todos', cardId: '88' },
      tag: notif.clickAction.data.tag,
    },
  });
  assert.match(notif.clickAction.data.tag, /^todo:/);
  assert.deepEqual(notifSend.body.target, { token: ['hm-push-token-pura-yyyyyyyy'] });

  assert.equal(String(badgeSend.headers['push-type']), '6');
  assert.deepEqual(badgeSend.body, {
    payload: { badge: { setNum: 7 } },
    target: { token: ['hm-push-token-pura-yyyyyyyy'] },
  });

  // 非 BADGE_KINDS（如 session-reply）只发 push-type: 0，不发 push-type: 6
  fake.calls.harmonySends.length = 0;
  await dispatcher.dispatch(sessionReply());
  assert.equal(fake.calls.harmonySends.length, 1);
  assert.equal(String(fake.calls.harmonySends[0].headers['push-type']), '0');
});

test('双应用 OAuth 缓存严格隔离：hms 与 harmony 各自认证刷新，安卓 hms 报文零回归', async () => {
  const fake = fakeDualHuawei({ rejectHarmonyFirstSend: true });
  const dispatcher = createPushDispatcher({
    huawei,
    huaweiHarmony,
    consoleName: '主力机',
    listTargets: () => [device('mate-hms'), harmonyDevice('pura-hm')],
    fetchImpl: fake.fetchImpl,
    now: fake.now,
  });
  const sent = await dispatcher.dispatch(nodeDone());
  assert.deepEqual(sent.sort(), ['mate-hms', 'pura-hm']);
  assert.equal(fake.calls.hmsOauth, 1, '安卓 OAuth 不受鸿蒙 token 刷新影响');
  assert.equal(fake.calls.harmonyOauth, 2, '鸿蒙首次获取 + 401 后独立强制刷新一次');
  assert.equal(fake.calls.hmsSends.length, 1);
  assert.equal(fake.calls.hmsSends[0].headers.authorization, 'Bearer hms-access-1');
  assert.match(fake.calls.hmsSends[0].body.message.android.notification.click_action.intent, /#Intent;compo=cool\.autoloop\.console\/\.MainActivity;/);
  assert.equal(fake.calls.harmonySends.at(-1).headers.authorization, 'Bearer hm-access-2');
});

test('未配置 huaweiHarmony 凭据时仅鸿蒙静默降级、安卓照常推送，并暴露自分类状态字段', async () => {
  const fake = fakeDualHuawei();
  const hmsOnly = createPushDispatcher({
    huawei,
    huaweiHarmony: null,
    listTargets: () => [device('mate-hms'), harmonyDevice('pura-hm')],
    fetchImpl: fake.fetchImpl,
    now: fake.now,
  });
  assert.equal(hmsOnly.enabled, true);
  assert.equal(hmsOnly.harmonyPushConfigured, false);
  assert.equal(hmsOnly.harmonySelfClassification, 'unconfigured');
  assert.deepEqual(hmsOnly.status(), {
    enabled: true,
    hmsPushConfigured: true,
    harmonyPushConfigured: false,
    harmonySelfClassification: 'unconfigured',
  });
  assert.deepEqual(await hmsOnly.dispatch(nodeDone()), ['mate-hms']);
  assert.equal(fake.calls.harmonyOauth + fake.calls.harmonySends.length, 0, '未配鸿蒙凭据绝不发鸿蒙请求');
  assert.equal(fake.calls.hmsSends.length, 1, '安卓推送完全不受影响');

  const pendingHm = createPushDispatcher({
    huawei: null,
    huaweiHarmony,
    listTargets: () => [harmonyDevice('pura-hm')],
    fetchImpl: fake.fetchImpl,
    now: fake.now,
  });
  assert.equal(pendingHm.enabled, true);
  assert.equal(pendingHm.harmonyPushConfigured, true);
  assert.equal(pendingHm.harmonySelfClassification, 'pending');

  const approvedHm = createPushDispatcher({
    huawei,
    huaweiHarmony: { ...huaweiHarmony, selfClassification: 'approved' },
    listTargets: () => [],
    fetchImpl: fake.fetchImpl,
  });
  assert.equal(approvedHm.harmonyPushConfigured, true);
  assert.equal(approvedHm.harmonySelfClassification, 'approved');
});

test('server 集成与服务账号密钥：/api/mobile/push-token 接受 platform=harmony 并在会话状态暴露自分类权益', async t => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { createConsoleServer } = await import('../src/server.mjs');
  const { listen, close } = await import('./helpers.mjs');

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const harmonySaSends = [];
  const saDispatcher = createPushDispatcher({
    huaweiHarmony: {
      projectId: 'proj-sa-1',
      subAccount: 'sa-1@huawei',
      keyId: 'kid-1',
      privateKey,
      apiBase: 'https://push-hm.fake',
      selfClassification: 'approved',
    },
    listTargets: () => [harmonyDevice('pura-sa', { consoleId: undefined })],
    fetchImpl: async (url, init) => {
      harmonySaSends.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { status: 200, json: async () => ({ code: '80000000' }) };
    },
  });
  assert.deepEqual(await saDispatcher.dispatch({ kind: 'permission-request', key: 'perm:1', title: 't', body: 'b', badgeCount: 120, click: { page: 'session', sessionId: 's1' } }), ['pura-sa']);
  assert.equal(harmonySaSends.length, 2);
  assert.match(harmonySaSends[0].headers.authorization, /^Bearer eyJ/);
  assert.match(harmonySaSends[0].body.payload.notification.clickAction.data.consoleId, /^con_[0-9a-f]{16}$/);
  assert.deepEqual(harmonySaSends[1].body.payload.badge, { setNum: 99 });

  const root = mkdtempSync(path.join(tmpdir(), 'hm-push-srv-'));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: 'Pura X Max', platform: 'HarmonyOS NEXT' });
  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'secret',
    host: '127.0.0.1',
    root,
    deviceAuth: store,
    huaweiHarmony: { ...huaweiHarmony, selfClassification: 'pending' },
  }, false);
  const baseUrl = await listen(server);
  t.after(async () => { await close(server); rmSync(root, { recursive: true, force: true }); });

  const regRes = await fetch(`${baseUrl}/api/mobile/push-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-token': bound.deviceToken },
    body: JSON.stringify({ token: 'hm-live-token-12345678', platform: 'harmony', consoleName: 'Studio', consoleId: 'con_abcdef0123456789' }),
  });
  assert.equal(regRes.status, 200);
  const regBody = await regRes.json();
  assert.equal(regBody.harmonyPushConfigured, true);
  assert.equal(regBody.harmonySelfClassification, 'pending');

  const sessRes = await fetch(`${baseUrl}/api/mobile/session`, {
    headers: { 'x-device-token': bound.deviceToken },
  });
  const sessBody = await sessRes.json();
  assert.equal(sessBody.harmonyPushConfigured, true);
  assert.equal(sessBody.harmonySelfClassification, 'pending');
});
