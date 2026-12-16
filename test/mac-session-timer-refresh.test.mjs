// mac-session-timer-refresh 节点回归（#943 / #936）：
// 覆盖：
// 1) desktop/src/device-view.mjs 转发 JSON 接口在统一超时信号保护下读完响应体返回，半截流挂起按超时返回 502 不卡死渲染进程；
// 2) public/app.mjs api() 为 fetch + response.json() 加客户端超时保护；
// 3) 模拟 /api/state 与 /api/project-usage 挂起 20 秒时，Mac/网页底部「已运行 mm:ss」仍每秒本地跳动，
//    且活跃会话状态切换、左侧 #session-items 就地状态标签（含选区冻结期间）与新回复在 1–2 秒内刷新；
// 4) 12 秒在途挂死强制接管闸生效，迟到的旧轮询结果不得倒退覆盖更新的会话状态。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const makeTmp = prefix => mkdtempSync(path.join(tmpdir(), prefix));
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = () => { try { return existsSync(chromium.executablePath()); } catch { return false; } };
const browserSkip = hasBundledChromium() || existsSync(CHROME_PATH) ? false : '未安装 Playwright Chromium，跳过浏览器回归';
let sharedBrowserPromise = null;
const getBrowser = () => {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium.launch({ headless: true, ...(hasBundledChromium() ? {} : { executablePath: CHROME_PATH }) });
  }
  return sharedBrowserPromise;
};

test('Mac 设备只读请求遇到一次瞬时网络错误会重试，写请求不会重复发送', async () => {
  let calls = 0;
  const view = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) throw new TypeError('connection reset');
      return Response.json({ ok: true });
    },
  });
  assert.equal((await view(new Request('nomoto://console/api/state'))).status, 200);
  assert.equal(calls, 2);
  calls = 0;
  assert.equal((await view(new Request('nomoto://console/api/scheduling-sessions', { method: 'POST' }))).status, 502);
  assert.equal(calls, 1);
  calls = 0;
  const rejected = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => { calls += 1; return Response.json({ error: 'unauthorized' }, { status: 401 }); },
  });
  assert.equal((await rejected(new Request('nomoto://console/api/state'))).status, 401);
  assert.equal(calls, 1);
});

test('Mac 只读 JSON 响应体中断仅重试一次，写操作及 HTTP 错误不重试', async () => {
  let calls = 0;
  const interrupted = status => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('connection reset')); },
  }), { status, headers: { 'content-type': 'application/json' } });
  const view = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => ++calls === 1 ? interrupted(200) : Response.json({ ok: true }),
  });
  const result = await view(new Request('nomoto://console/api/state'));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true });
  assert.equal(calls, 2);
  calls = 0;
  assert.equal((await view(new Request('nomoto://console/api/scheduling-sessions', { method: 'POST' }))).status, 502);
  assert.equal(calls, 1);
  calls = 0;
  const errorView = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => { calls++; return interrupted(503); },
  });
  assert.equal((await errorView(new Request('nomoto://console/api/state'))).status, 502);
  assert.equal(calls, 1);
  calls = 0;
  const invalidView = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => { calls++; return new Response('{', { headers: { 'content-type': 'application/json' } }); },
  });
  assert.equal((await invalidView(new Request('nomoto://console/api/state'))).status, 502);
  assert.equal(calls, 1, '无效 JSON 不属于可重试传输错误');
  calls = 0;
  const repeatedView = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async () => { calls++; return interrupted(200); },
  });
  assert.equal((await repeatedView(new Request('nomoto://console/api/state'))).status, 502);
  assert.equal(calls, 2, '传输连续失败时最多请求两次');
});

test('Mac 下载代理透传断点请求与分段响应信息', async () => {
  let received;
  const view = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async (_url, options) => {
      received = options.headers;
      return new Response('cdef', { status: 206, headers: { 'content-type': 'application/octet-stream', 'content-range': 'bytes 2-5/6', 'content-length': '4', 'accept-ranges': 'bytes', etag: '"v1"' } });
    },
  });
  const result = await view(new Request('nomoto://console/api/scheduling-sessions/s/download?path=x.zip', { headers: { range: 'bytes=2-', 'if-range': '"v1"' } }));
  assert.equal(received.range, 'bytes=2-');
  assert.equal(received['if-range'], '"v1"');
  assert.equal(result.status, 206);
  assert.equal(result.headers.get('content-range'), 'bytes 2-5/6');
  assert.equal(result.headers.get('etag'), '"v1"');
  assert.equal(await result.text(), 'cdef');
  const head = await view(new Request('nomoto://console/api/scheduling-sessions/s/download?path=x.zip', { method: 'HEAD' }));
  assert.equal(head.headers.get('etag'), '"v1"');
  assert.equal(head.headers.get('accept-ranges'), 'bytes');
});

test('Mac 大文件流不因固定时长自动中止，取消请求仍能中止', async () => {
  let captured;
  const view = createDeviceView({
    consoleId: 'mac-test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://console.example' }), getDeviceToken: () => 'test-token' },
    fetchImpl: async (_url, options) => { captured = options.signal; return new Response('ok', { headers: { 'content-type': 'application/octet-stream' } }); },
  });
  const controller = new AbortController();
  await view(new Request('nomoto://console/api/scheduling-sessions/s/download?path=x.zip', { signal: controller.signal }));
  controller.abort();
  assert.equal(captured.aborted, true);
});
after(async () => {
  if (sharedBrowserPromise) await (await sharedBrowserPromise).close().catch(() => {});
});

test('Mac 协议桥 createDeviceView：半截 JSON 流挂死在统一超时内中断回 502，完整 JSON 与上游结构化错误原样返回', async () => {
  let streamCancelled = false;
  const hangingView = createDeviceView({
    consoleId: 'mac-test',
    canAccess: () => true,
    jsonTimeoutMs: 120,
    bindingStore: {
      getConsole: () => ({ origin: 'https://console.example' }),
      getDeviceToken: () => 'tok-1',
    },
    fetchImpl: async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"sessions":['));
        // 故意不 close，模拟隧道/网络半截流停滞
      },
      cancel() { streamCancelled = true; },
    }), { status: 200, headers: { 'content-type': 'application/json; charset=utf-8' } }),
  });

  const t0 = Date.now();
  const stalledRes = await hangingView(new Request('nomoto://console/api/scheduling-sessions'));
  const elapsed = Date.now() - t0;
  assert.equal(stalledRes.status, 502, '半截流超时必须返回 502 JSON 而不是把半截流抛给渲染进程挂死');
  assert.ok(elapsed < 1500, `应在短超时内落定，实测 ${elapsed}ms`);
  const stalledJson = await stalledRes.json();
  assert.match(stalledJson.error, /无法连接|超时/);
  assert.equal(streamCancelled, true, '超时后应主动取消上游未完成流释放连接');

  const okView = createDeviceView({
    consoleId: 'mac-test',
    canAccess: () => true,
    jsonTimeoutMs: 1000,
    bindingStore: {
      getConsole: () => ({ origin: 'https://console.example' }),
      getDeviceToken: () => 'tok-1',
    },
    fetchImpl: async () => Response.json({ sessions: [{ id: 's1', status: 'running' }] }, { status: 200 }),
  });
  const okRes = await okView(new Request('nomoto://console/api/scheduling-sessions'));
  assert.equal(okRes.status, 200);
  assert.deepEqual(await okRes.json(), { sessions: [{ id: 's1', status: 'running' }] });
});

test('模拟 /api/state 与 /api/project-usage 挂起 20 秒时，底部「已运行 mm:ss」仍每秒跳动，活跃会话状态、左侧选区锁定栏状态标签与新回复在 1–2 秒内刷新', { skip: browserSkip }, async t => {
  const root = makeTmp('mac-timer-refresh-');
  const repo = path.join(root, 'demo-project');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const hub = await fakeHub((req, res) => json(res, { cards: [], runs: [], lines: [], spending: {} }));
  const sessionRecord = {
    id: 'sess-live',
    sessionId: 'acp-live',
    kind: 'scheduling',
    agent: 'Codex ACP',
    project: repo,
    status: 'running',
    statusText: '运行中',
    busy: true,
    turnStartedAt: new Date(Date.now() - 5000).toISOString(),
    activity: '正在读取文件',
    prompt: '检查线上状态',
    messages: [{ role: 'user', text: '检查线上状态', at: '2026-12-12T08:00:00Z' }],
    queued: [],
    queuedCount: 0,
    createdAt: '2026-12-12T08:00:00Z',
    updatedAt: new Date().toISOString(),
  };

  const sessionsStub = {
    async list() { return [{ ...sessionRecord, messages: [...sessionRecord.messages] }]; },
    async listArchived() { return []; },
  };
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac DMG', platform: 'macOS' });
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, projectRoots: [root], deviceAuth, sessionPlugins: false,
  }, sessionsStub);
  const url = await listen(server);
  const macView = createDeviceView({
    consoleId: 'mac-live',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ origin: url }),
      getDeviceToken: () => bound.deviceToken,
    },
  });
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const releaseHangs = [];
  t.after(async () => {
    while (releaseHangs.length) releaseHangs.pop()();
    await context.close().catch(() => {});
    server.closeAllConnections?.();
    hub.server.closeAllConnections?.();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  // 经真实 Mac createDeviceView（nomoto://console/）挂载控制台界面，与 DMG 渲染进程完全同构
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  let hangHeavyApis = false;
  let selectedReads = 0;
  await page.route('http://device.test/**', async route => {
    const reqUrl = new URL(route.request().url());
    if (reqUrl.pathname === '/api/scheduling-sessions' && reqUrl.searchParams.get('id') === sessionRecord.id) selectedReads++;
    if (hangHeavyApis && (reqUrl.pathname.startsWith('/api/state') || reqUrl.pathname.startsWith('/api/project-usage'))) {
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 20000);
        timer.unref?.();
        releaseHangs.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    const req = route.request();
    const method = req.method();
    const rawBody = ['GET', 'HEAD'].includes(method) ? undefined : req.postDataBuffer();
    const response = await macView(new Request(`nomoto://console${reqUrl.pathname}${reqUrl.search}`, {
      method,
      headers: req.headers(),
      ...(rawBody ? { body: rawBody } : {}),
    }));
    let body = Buffer.from(await response.arrayBuffer());
    if (reqUrl.pathname === '/app.mjs') {
      body = Buffer.from(body.toString().replace("const isMacDevice = location.protocol === 'nomoto:' && location.hostname === 'console';", 'const isMacDevice = true;'));
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body,
    }).catch(() => {});
  });

  // 首轮正常加载进入会话视图后，将 /api/state 与 /api/project-usage 挂起 20 秒
  await page.goto('http://device.test/');
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.waitForFunction(() => document.querySelector('.composer-status-line .composer-status-text')?.textContent?.includes('已运行 00:'));
  hangHeavyApis = true;

  // 在左侧 #session-items 内制造非折叠文本选区，且在输入框输入未发草稿钉住会话卡
  const firstTimerText = await page.evaluate(() => {
    const input = document.querySelector('form[data-action="session-message"][data-id="sess-live"] textarea[name="message"]');
    if (input) {
      input.focus();
      input.value = '等跑完继续追问的草稿';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    const titleNode = document.querySelector('#session-items .session-item[data-session="sess-live"] strong');
    if (titleNode) {
      const range = document.createRange();
      range.selectNodeContents(titleNode);
      const sel = document.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    }
    return document.querySelector('.composer-status-line .composer-status-text')?.textContent || '';
  });

  // 等待 2.2 秒（期间 /api/state 与 /api/project-usage 全程挂起！）：本地秒表必须已跳字至少 1–2 秒
  await page.waitForTimeout(2200);
  const secondTimerText = await page.evaluate(() => document.querySelector('.composer-status-line .composer-status-text')?.textContent || '');
  assert.notEqual(secondTimerText, firstTimerText, `重接口挂起期间底部「已运行 mm:ss」必须本地每秒跳字：${firstTimerText} -> ${secondTimerText}`);

  // 切换活跃会话状态并追加新回复（/api/state 与 /api/project-usage 仍挂起中！）
  const switchedAt = Date.now();
  sessionRecord.status = 'idle';
  sessionRecord.statusText = '待命';
  sessionRecord.busy = false;
  sessionRecord.turnStartedAt = null;
  sessionRecord.activity = '';
  sessionRecord.messages.push({ role: 'agent', text: '独立轻刷：新回复已送达', at: new Date().toISOString() });
  sessionRecord.updatedAt = new Date().toISOString();

  await page.waitForFunction(() => {
    const log = document.querySelector('#session-workspace-body .session-card[data-session="sess-live"] .chat-log')?.textContent || '';
    const line = document.querySelector('#session-workspace-body .composer-status-line');
    const topBadge = document.querySelector('#session-workspace-body .session-card[data-session="sess-live"] .run-top > .status')?.textContent || '';
    const itemStatus = document.querySelector('#session-items .session-item[data-session="sess-live"] [data-session-status]')?.textContent || '';
    const draftKept = document.querySelector('form[data-action="session-message"][data-id="sess-live"] textarea[name="message"]')?.value === '等跑完继续追问的草稿';
    const selectionKept = (document.getSelection()?.toString() || '').length > 0;
    return log.includes('独立轻刷：新回复已送达') && !line && topBadge.includes('待命') && itemStatus.includes('待命') && draftKept && selectionKept;
  }, null, { timeout: 2600 });
  const refreshLatency = Date.now() - switchedAt;
  assert.ok(refreshLatency < 2600, `活跃会话新回复与状态应在 1–2 秒内刷新，实测 ${refreshLatency}ms`);
  assert.ok(selectedReads > 0, 'Mac 的出字轮询只请求当前会话');

  hangHeavyApis = false;
  while (releaseHangs.length) releaseHangs.pop()();
  assert.deepEqual(pageErrors, []);
});

test('迟到的旧会话轮询结果（如 12 秒接管前挂起的旧请求晚归）不得倒退覆盖更新的会话状态', { skip: browserSkip }, async t => {
  const root = makeTmp('mac-stale-poll-');
  const repo = path.join(root, 'demo-project');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((req, res) => json(res, { cards: [], runs: [], lines: [], spending: {} }));

  const oldSnapshot = [{
    id: 'sess-order',
    sessionId: 'acp-order',
    kind: 'scheduling',
    agent: 'Codex ACP',
    project: repo,
    status: 'running',
    statusText: '运行中',
    busy: true,
    turnStartedAt: '2026-12-12T08:00:00.000Z',
    activity: '旧状态活动',
    prompt: '测试顺序',
    messages: [{ role: 'user', text: '测试顺序', at: '2026-12-12T08:00:00.000Z' }],
    queued: [],
    queuedCount: 0,
    createdAt: '2026-12-12T08:00:00.000Z',
    updatedAt: '2026-12-12T08:00:01.000Z',
  }];
  const freshSnapshot = [{
    ...oldSnapshot[0],
    status: 'idle',
    statusText: '待命',
    busy: false,
    turnStartedAt: null,
    activity: '',
    messages: [
      ...oldSnapshot[0].messages,
      { role: 'agent', text: '最新落定回复，绝不能被旧轮询抹掉', at: '2026-12-12T08:00:10.000Z' },
    ],
    updatedAt: '2026-12-12T08:00:10.000Z',
  }];

  let current = oldSnapshot;
  const sessionsStub = {
    async list() { return current; },
    async listArchived() { return []; },
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, projectRoots: [root], sessionPlugins: false,
  }, sessionsStub);
  const url = await listen(server);
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  let releaseDelayedOld = null;
  t.after(async () => {
    releaseDelayedOld?.();
    await context.close().catch(() => {});
    server.closeAllConnections?.();
    hub.server.closeAllConnections?.();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const page = await context.newPage();
  await page.goto(url);
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.waitForFunction(() => document.querySelector('#session-workspace-body .session-card[data-session="sess-order"]'));

  // 拦截下一次 /api/scheduling-sessions 让它成为挂起 12 秒以上的旧请求；验证 12 秒在途挂死自动接管闸与晚归丢弃
  let trappedOnce = false;
  await page.route('**/api/scheduling-sessions', async route => {
    if (!trappedOnce) {
      trappedOnce = true;
      await new Promise(resolve => { releaseDelayedOld = resolve; });
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(oldSnapshot) });
    }
    return route.continue();
  });

  // 等待一条在途请求被拦住
  for (let i = 0; i < 40 && !releaseDelayedOld; i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(releaseDelayedOld, '应捕获到一条在途旧轮询请求');

  // 服务端状态更新为 freshSnapshot；推进浏览器本地时钟 +12.5 秒触发 12 秒在途挂死自动接管（不靠手工点刷新）
  current = freshSnapshot;
  await page.evaluate(() => {
    const realNow = Date.now.bind(Date);
    Date.now = () => realNow() + 12500;
  });
  await page.waitForFunction(() => document.querySelector('#session-workspace-body')?.textContent?.includes('最新落定回复，绝不能被旧轮询抹掉'), null, { timeout: 3500 });

  // 此时释放之前挂起的旧请求（返回 oldSnapshot）：界面绝不能倒退回「旧状态活动」或抹掉新回复！
  releaseDelayedOld();
  await page.waitForTimeout(400);
  const finalState = await page.evaluate(() => ({
    workspace: document.querySelector('#session-workspace-body')?.textContent || '',
    statusLine: Boolean(document.querySelector('#session-workspace-body .composer-status-line')),
  }));
  assert.match(finalState.workspace, /最新落定回复，绝不能被旧轮询抹掉/);
  assert.equal(finalState.statusLine, false, '旧轮询迟到不得让已结束的运行状态行复活');

  // 验证 api() 对 fetch + response.json() 半截流挂起同样受客户端超时保护
  const apiTimeoutCheck = await page.evaluate(async () => {
    const { api } = await import('/app.mjs');
    const origFetch = window.fetch;
    window.fetch = async () => new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('{"partial":')); },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
    try {
      await api('/api/half-stream-probe', { timeoutMs: 120 });
      return { rejected: false };
    } catch (err) {
      return { rejected: true, code: err.code, name: err.name };
    } finally {
      window.fetch = origFetch;
    }
  });
  assert.deepEqual(apiTimeoutCheck, { rejected: true, code: 'REQUEST_TIMEOUT', name: 'TimeoutError' });
});
