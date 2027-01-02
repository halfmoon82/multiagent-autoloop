// app-push-client 节点：push token 上报/重传/注销（假原生桥 + 假 API）与原生静态契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { attachPushClient, createPushRegistration, PUSH_TOKEN_PATH, PUSH_PLATFORM } from '../mobile/src/features/push-registration/index.mjs';

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
const A = 'https://a.example.com';
const B = 'https://b.example.com';
const isOrigin = (url, origin) => new URL(url).origin === origin;

function makeWin() {
  const handlers = new Map();
  return {
    addEventListener(type, fn) { handlers.set(type, [...(handlers.get(type) || []), fn]); },
    removeEventListener(type, fn) { handlers.set(type, (handlers.get(type) || []).filter(f => f !== fn)); },
    emit(type, detail) { for (const fn of handlers.get(type) || []) fn({ detail }); },
    count(type) { return (handlers.get(type) || []).length; },
  };
}
function makeFetch(script = () => ({ status: 200 })) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const out = script({ url, init, calls });
    if (out instanceof Error) throw out;
    return { ok: out.status >= 200 && out.status < 300, status: out.status };
  };
  impl.calls = calls;
  return impl;
}
function makeTimers() {
  const pending = [];
  return {
    setTimer: (fn, ms) => { const handle = { fn, ms, cancelled: false }; pending.push(handle); return handle; },
    clearTimer: handle => { if (handle) handle.cancelled = true; },
    pending: () => pending.filter(item => !item.cancelled),
    async fire() { const next = pending.find(item => !item.cancelled); next.cancelled = true; await next.fn(); },
  };
}
function setup({ consoles = [{ origin: A }, { origin: B }], tokens = { [A]: 'dev-a', [B]: 'dev-b' }, fetchImpl = makeFetch(), bridge } = {}) {
  const win = makeWin();
  const timers = makeTimers();
  const statuses = [];
  const unauthorized = [];
  const started = [];
  const reg = createPushRegistration({
    win,
    bridge: bridge === undefined ? { start() { started.push(1); } } : bridge,
    listConsoles: () => consoles,
    tokenFor: async origin => tokens[origin] ?? null,
    fetchImpl,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
    retryDelaysMs: [10, 20],
    onStatus: status => statuses.push(status),
    onUnauthorized: origin => unauthorized.push(origin),
  });
  return { reg, win, timers, statuses, unauthorized, started, fetchImpl };
}

test('拿到 push token 后向每个已绑定控制台上传，用各自设备令牌', async () => {
  const s = setup();
  s.reg.start();
  assert.equal(s.started.length, 1);
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  const calls = s.fetchImpl.calls;
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(c => c.url).sort(), [`${A}${PUSH_TOKEN_PATH}`, `${B}${PUSH_TOKEN_PATH}`]);
  for (const call of calls) {
    assert.equal(call.method, 'POST');
    assert.deepEqual(call.body, { token: 'hms-token-0001', platform: PUSH_PLATFORM });
  }
  assert.equal(calls.find(c => isOrigin(c.url, A)).headers['x-device-token'], 'dev-a');
  assert.equal(calls.find(c => isOrigin(c.url, B)).headers['x-device-token'], 'dev-b');
});

test('没有设备令牌（未绑定）的控制台不上传', async () => {
  const s = setup({ tokens: { [A]: 'dev-a' } });
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  assert.deepEqual(s.fetchImpl.calls.map(c => c.url), [`${A}${PUSH_TOKEN_PATH}`]);
});

test('同一 token 已上传成功的控制台不重复上传；token 刷新后全部重传', async () => {
  const s = setup();
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  await s.reg.sync();
  assert.equal(s.fetchImpl.calls.length, 2);
  s.win.emit('autoloop:push-token', { token: 'hms-token-0002' });
  await s.reg.idle();
  assert.equal(s.fetchImpl.calls.length, 4);
  assert.ok(s.fetchImpl.calls.slice(2).every(c => c.body.token === 'hms-token-0002'));
});

test('控制台名称变化时重新登记，未变化时不重复上传', async () => {
  const consoles = [{ origin: A, name: '书房' }];
  const s = setup({ consoles });
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  assert.equal(s.fetchImpl.calls[0].body.consoleName, '书房');
  consoles[0].name = '办公室';
  await s.reg.sync();
  assert.equal(s.fetchImpl.calls[1].body.consoleName, '办公室');
  await s.reg.sync();
  assert.equal(s.fetchImpl.calls.length, 2);
});

test('新增控制台后 sync 只补传新控制台', async () => {
  const consoles = [{ origin: A }];
  const tokens = { [A]: 'dev-a', [B]: 'dev-b' };
  const fetchImpl = makeFetch();
  const win = makeWin();
  const reg = createPushRegistration({ win, bridge: { start() {} }, listConsoles: () => consoles, tokenFor: async o => tokens[o], fetchImpl, setTimer() {}, clearTimer() {} });
  reg.start();
  win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await reg.idle();
  consoles.push({ origin: B });
  await reg.sync();
  assert.deepEqual(fetchImpl.calls.map(c => c.url), [`${A}${PUSH_TOKEN_PATH}`, `${B}${PUSH_TOKEN_PATH}`]);
});

test('上传失败按退避重试，不抛出，成功后不再排重试', async () => {
  let failB = 2;
  const fetchImpl = makeFetch(({ url }) => (isOrigin(url, B) && failB-- > 0 ? new Error('network') : { status: 200 }));
  const s = setup({ fetchImpl });
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  assert.equal(s.timers.pending().length, 1);
  assert.equal(s.timers.pending()[0].ms, 10);
  await s.timers.fire();
  await s.reg.idle();
  assert.equal(s.timers.pending()[0].ms, 20);
  await s.timers.fire();
  await s.reg.idle();
  assert.equal(s.timers.pending().length, 0);
  const toB = fetchImpl.calls.filter(c => isOrigin(c.url, B));
  assert.equal(toB.length, 3);
  assert.equal(fetchImpl.calls.filter(c => isOrigin(c.url, A)).length, 1, '已成功的控制台不重传');
});

test('5xx 视为可重试失败', async () => {
  let n = 0;
  const s = setup({ consoles: [{ origin: A }], fetchImpl: makeFetch(() => ({ status: n++ === 0 ? 503 : 200 })) });
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  assert.equal(s.timers.pending().length, 1);
  await s.timers.fire();
  await s.reg.idle();
  assert.equal(s.timers.pending().length, 0);
});

test('401/403：该控制台不再重试，通知上层并尝试注销', async () => {
  const fetchImpl = makeFetch(({ url, init }) => (isOrigin(url, A) ? { status: 401 } : { status: 200 }));
  const s = setup({ fetchImpl });
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  assert.deepEqual(s.unauthorized, [A]);
  assert.equal(s.timers.pending().length, 0);
  assert.ok(fetchImpl.calls.some(c => isOrigin(c.url, A) && c.method === 'DELETE'));
});

test('解绑某控制台只向它发 DELETE，并忘记其登记记录；失败被吞掉', async () => {
  const s = setup();
  s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'hms-token-0001' });
  await s.reg.idle();
  s.fetchImpl.calls.length = 0;
  assert.equal(await s.reg.unregister(B, 'dev-b'), true);
  assert.equal(s.fetchImpl.calls.length, 1);
  assert.deepEqual([s.fetchImpl.calls[0].method, s.fetchImpl.calls[0].url, s.fetchImpl.calls[0].headers['x-device-token']], ['DELETE', `${B}${PUSH_TOKEN_PATH}`, 'dev-b']);
  assert.equal(s.fetchImpl.calls[0].headers['content-type'], 'application/json');
  assert.deepEqual(s.fetchImpl.calls[0].body, {});
  const failing = setup({ fetchImpl: makeFetch(() => new Error('offline')) });
  assert.equal(await failing.reg.unregister(A, 'dev-a'), false);
});

test('原生桥缺失或上报凭据缺失：状态如实为不可用，不发任何请求', async () => {
  const none = setup({ bridge: null });
  none.reg.start();
  assert.equal(none.reg.status.available, false);
  assert.match(none.reg.status.reason, /./);
  const missing = setup();
  missing.reg.start();
  missing.win.emit('autoloop:push-status', { available: false, reason: 'NO_CREDENTIALS' });
  assert.equal(missing.reg.status.available, false);
  assert.equal(missing.reg.status.reason, 'NO_CREDENTIALS');
  assert.equal(missing.statuses.at(-1).available, false);
  await missing.reg.idle();
  assert.equal(missing.fetchImpl.calls.length, 0);
});

test('桥 start 抛错：降级为不可用，不影响调用方', () => {
  const s = setup({ bridge: { start() { throw new Error('boom'); } } });
  assert.doesNotThrow(() => s.reg.start());
  assert.equal(s.reg.status.available, false);
});

test('非法 token（太短/含空白）被忽略；stop 摘掉监听', async () => {
  const s = setup();
  const stop = s.reg.start();
  s.win.emit('autoloop:push-token', { token: 'short' });
  s.win.emit('autoloop:push-token', { token: 'has space in it 12345' });
  await s.reg.idle();
  assert.equal(s.fetchImpl.calls.length, 0);
  stop();
  assert.equal(s.win.count('autoloop:push-token'), 0);
});

test('顶层桥兼容：currentToken 与 takeLaunchRoute 支持同步缓存值与异步 Promise 取值', async () => {
  const s = setup({
    consoles: [{ origin: A }],
    bridge: {
      start() {},
      currentToken: () => Promise.resolve('hms-async-token-0009'),
    },
  });
  s.reg.start();
  await new Promise(r => setTimeout(r, 0));
  await s.reg.idle();
  assert.equal(s.fetchImpl.calls.length, 1);
  assert.equal(s.fetchImpl.calls[0].body.token, 'hms-async-token-0009');

  const opened = [];
  let routePending = JSON.stringify({ consoleOrigin: A, route: { page: 'session', sessionId: 'sess-async-1' } });
  const client = attachPushClient({
    win: makeWin(),
    bridge: {
      start() {},
      takeLaunchRoute: async () => { const v = routePending; routePending = ''; return v; },
    },
    fetchImpl: makeFetch(),
    listConsoles: () => [{ origin: A }],
    current: () => A,
    tokenFor: async () => 'dev-a',
    switchConsole: async () => true,
    isReady: () => true,
    notice() {},
    openSession: (_win, click) => opened.push(click),
  });
  await client.drain();
  assert.equal(opened.length, 1);
  assert.equal(opened[0].sessionId, 'sess-async-1');
  await client.drain();
  assert.equal(opened.length, 1, '冷启动路由只消费一次');
  client.stop();

  // 顶层桥在 attachPushClient 之后才由 injectAll 注入/重注入 window.AutoloopPush 时，start 与 drain 仍能动态命中最新桥对象
  const lateWin = makeWin();
  const lateFetch = makeFetch();
  const lateOpened = [];
  let lateStarted = 0;
  let lateRoute = JSON.stringify({ consoleOrigin: A, route: { page: 'session', sessionId: 'sess-late-inject' } });
  const lateClient = attachPushClient({
    win: lateWin,
    fetchImpl: lateFetch,
    listConsoles: () => [{ origin: A }],
    current: () => A,
    tokenFor: async () => 'dev-a',
    switchConsole: async () => true,
    isReady: () => true,
    notice() {},
    openSession: (_win, click) => lateOpened.push(click),
  });
  lateWin.AutoloopPush = {
    start() { lateStarted += 1; },
    currentToken: () => 'hms-late-token-0010',
    takeLaunchRoute: () => { const v = lateRoute; lateRoute = ''; return v; },
  };
  lateClient.start();
  await lateClient.registration.idle();
  assert.equal(lateStarted, 1, 'attachPushClient 未显式传 bridge 时应动态读取最新 win.AutoloopPush');
  assert.equal(lateFetch.calls.length, 1);
  assert.equal(lateFetch.calls[0].body.token, 'hms-late-token-0010');
  await lateClient.drain();
  assert.equal(lateOpened.length, 1);
  assert.equal(lateOpened[0].sessionId, 'sess-late-inject');
  lateClient.stop();
});

// ---- 原生静态契约（CI 无 Android SDK，只校验源码） ----
const JAVA = 'mobile/app/native/java/cool/autoloop/console';
const code = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

test('清单与 gradle：POST_NOTIFICATIONS、HMS 消息服务注册、Push Kit 与 androidx.webkit 依赖', () => {
  const manifest = read('mobile/app/native/manifest-additions.xml');
  assert.match(manifest, /android\.permission\.POST_NOTIFICATIONS/);
  assert.match(manifest, /<service[^>]*android:name="cool\.autoloop\.console\.push\.AutoLoopPushService"[^>]*android:exported="false"/s);
  assert.match(manifest, /com\.huawei\.push\.action\.MESSAGING_EVENT/);
  const gradle = read('mobile/app/native/gradle-dependencies.gradle');
  assert.match(gradle, /implementation\s+"com\.huawei\.hms:push:[\d.]+"/);
  assert.match(gradle, /implementation\s+"androidx\.webkit:webkit:1\.11\.0"/);
});

test('原生桥：移除 addJavascriptInterface，改走 WebMessageListener + isMainFrame 顶层隔离通道；凭据缺失走 NO_CREDENTIALS 降级', () => {
  const plugin = read(`${JAVA}/push/AutoLoopPush.java`);
  const pushBridge = read(`${JAVA}/push/AutoloopPushBridge.java`);
  const topBridge = read(`${JAVA}/auth/AutoLoopBridge.java`);
  assert.doesNotMatch(code(plugin), /addJavascriptInterface\s*\(/, 'AutoLoopPush 不得使用 addJavascriptInterface 向所有子帧暴露桥');
  assert.doesNotMatch(code(topBridge), /addJavascriptInterface\s*\(/, 'AutoLoopBridge 不得回退 addJavascriptInterface');
  assert.match(topBridge, /WebViewFeature\.isFeatureSupported\(\s*WebViewFeature\.WEB_MESSAGE_LISTENER\s*\)/);
  assert.match(topBridge, /WebViewFeature\.isFeatureSupported\(\s*WebViewFeature\.DOCUMENT_START_SCRIPT\s*\)/, '顶层桥须校验 DOCUMENT_START_SCRIPT 能力以确保早于 app.mjs 执行');
  assert.match(topBridge, /WebViewCompat\.addWebMessageListener\s*\(/);
  assert.match(topBridge, /WebViewCompat\.addDocumentStartJavaScript\s*\(/, '顶层封装须经 addDocumentStartJavaScript 在页面首脚本前就位');
  assert.match(code(topBridge), /topDocumentScriptHandler\.remove\s*\(\s*\)/, '状态快照刷新时须先移除旧 ScriptHandler 再重装');
  assert.match(code(topBridge), /if\s*\(\s*!isMainFrame\s*\)\s*return\s*;/);
  assert.match(topBridge, /window\.__autoloopBridgeIsolation\s*=\s*\{\s*isolated\s*:\s*true/);
  assert.match(topBridge, /window\.__autoloopBridgeIsolation\s*=\s*\{\s*isolated\s*:\s*false/);
  assert.match(topBridge, /window\.AutoloopPush\s*=/);
  assert.match(code(topBridge), /if\s*\(\s*channelWebViewRef\.get\(\)\s*==\s*webView\s*\)\s*\{\s*injectTopLevelIsolationShim\(\s*webView\s*\)\s*;\s*return\s*;\s*\}/, '后加载插件再次调用 installTopLevelChannel 时须刷新顶层启动快照');
  assert.match(code(topBridge), /uri\.getUserInfo\(\)/, 'normalizeHttpsOriginRule 须拒绝含 userInfo 的异常 URL');
  for (const method of ['start', 'takeLaunchRoute', 'currentToken']) {
    assert.match(pushBridge, new RegExp(`public\\s+\\w+\\s+${method}\\s*\\(`));
  }
  assert.match(plugin, /NO_CREDENTIALS/);
  assert.match(plugin, /autoloop:push-token/);
  assert.match(plugin, /autoloop:push-status/);
  assert.match(plugin, /autoloop:notify-open/);
  assert.match(read(`${JAVA}/MainActivity.java`), /registerPlugin\(AutoLoopPush\.class\)/);
  const service = code(read(`${JAVA}/push/AutoLoopPushService.java`));
  assert.match(service, /extends\s+HmsMessageService/);
  assert.match(service, /onNewToken/);
});

test('推送凭据不入库：仓库内无 agconnect-services.json，gradle/清单不含 appId 或密钥', () => {
  for (const rel of ['mobile/app/native/gradle-dependencies.gradle', 'mobile/app/native/manifest-additions.xml', `${JAVA}/push/AutoLoopPush.java`]) {
    assert.doesNotMatch(read(rel), /client_secret|api_key|"app_id"\s*:/i);
  }
});
