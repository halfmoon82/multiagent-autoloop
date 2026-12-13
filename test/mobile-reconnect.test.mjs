// console-hub 节点：断联重连状态机（纯逻辑，假时钟/假探测，不连网络）。
// 覆盖：退避自动重连、持续连不上才进重连页、立即重试、回前台立即探测、页面请求失败立即探测、
// 恢复后回原页（resumePage）、401 不重试、离线兜底探测、心跳与生命周期事件接线。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import {
  ShellState, MobileShellError, createReconnectController, reconnectStatusText, attachReconnectLifecycle,
  createMobileClient, createTokenStore, reloadAfterReconnect,
} from '../mobile/app/www/shell.mjs';

function fakeClock() {
  let seq = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) { const id = ++seq; timers.set(id, { fn, ms }); return id; },
    clearTimer(id) { timers.delete(id); },
    pending() { return [...timers.values()].map(t => t.ms); },
    async fire() {
      const [id, timer] = [...timers.entries()][0] || [];
      if (!timer) return false;
      timers.delete(id);
      timer.fn();
      await new Promise(r => setImmediate(r));
      return true;
    },
  };
}

const unlocked = (opts) => { const s = new ShellState(opts); s.setToken('tok'); s.unlockSuccess(); return s; };
const netError = () => new MobileShellError('NETWORK', '无法连接控制台，请检查网络或地址');

function setup({ results = [], backoffMs = [1000, 2000, 4000, 8000, 15000], heartbeatMs = 0, unreachableAfter = 5 } = {}) {
  const state = unlocked({ backoffMs });
  const clock = fakeClock();
  const calls = { probe: 0, change: 0, resume: 0, transitions: [] };
  const queue = [...results];
  const controller = createReconnectController({
    state,
    probe: async () => {
      calls.probe += 1;
      const next = queue.length ? queue.shift() : 'ok';
      if (next instanceof Error) {
        // 与 createMobileClient.session 一致：失败时由客户端先把状态记成失败
        state.connectFailure(next.message, next.status ?? null);
        throw next;
      }
      state.connectSuccess();
      return {};
    },
    onChange: (previous, next) => { calls.change += 1; calls.transitions.push([previous, next]); },
    resumePage: () => { calls.resume += 1; },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    heartbeatMs, unreachableAfter,
  });
  return { state, clock, calls, controller };
}

test('退避自动重连：连不上按 1s/2s/4s/8s/15s 排重试，成功后清零', async () => {
  const { state, clock, calls, controller } = setup({ results: [netError(), netError(), netError(), 'ok'] });
  assert.equal(await controller.attempt(), false);
  assert.deepEqual(clock.pending(), [1000]);
  assert.equal(state.connection, 'error');
  await clock.fire();
  assert.deepEqual(clock.pending(), [2000]);
  await clock.fire();
  assert.deepEqual(clock.pending(), [4000]);
  await clock.fire();
  assert.equal(state.connection, 'online');
  assert.equal(state.retryAttempt, 0);
  assert.equal(calls.probe, 4);
  assert.deepEqual(clock.pending(), [], '恢复后不再排重试（无心跳时）');
});

test('持续连不上才进重连页：退避档位走完仍失败才置 unreachable，之前只显示重连中', async () => {
  const { state, clock, controller } = setup({ results: Array.from({ length: 6 }, netError) });
  await controller.attempt();
  for (let i = 0; i < 3; i++) await clock.fire();
  assert.equal(state.unreachable, false, '前几次失败只显示「重连中」，不进重连页');
  await clock.fire();
  assert.equal(state.unreachable, true, '第 5 次仍失败进重连页');
  assert.deepEqual(clock.pending(), [15000], '重连页期间仍按封顶档位自动重试');
  const view = controller.view();
  assert.equal(view.unreachable, true);
  assert.match(reconnectStatusText(view), /重连中（第 5 次，退避 15 秒后重试）· 已保留当前页面与输入/);
});

test('立即重试 + 恢复回原页：重连页点「立即重试」成功后清 unreachable 并回调 resumePage', async () => {
  const { state, clock, calls, controller } = setup({ results: [...Array.from({ length: 5 }, netError), 'ok'] });
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);
  assert.equal(await controller.manualRetry(), true);
  assert.equal(state.unreachable, false);
  assert.equal(state.connection, 'online');
  assert.equal(calls.resume, 1, '恢复后回到原来的页面，不停留在错误页');
  assert.deepEqual(clock.pending(), [], '成功后取消待定的退避重试');
});

test('切回前台立即探测：不等退避计时，取消已排的重试', async () => {
  const { clock, calls, controller } = setup({ results: [netError(), 'ok'] });
  await controller.attempt();
  assert.deepEqual(clock.pending(), [1000]);
  assert.equal(await controller.onForeground(), true);
  assert.equal(calls.probe, 2);
  assert.deepEqual(clock.pending(), []);
});

test('页面请求连不上控制台（在线态）立即探测进入重连；非在线态不重复触发', async () => {
  const { state, clock, controller } = setup({ results: [netError()] });
  state.connectSuccess();
  await controller.onTransportError();
  assert.equal(state.connection, 'error');
  assert.deepEqual(clock.pending(), [1000]);
  assert.equal(await controller.onTransportError(), false, '已在重连中不重复探测');
});

test('401 授权失效：回锁定、清凭证，不排任何重试', async () => {
  const revoked = Object.assign(new MobileShellError('HTTP_401', '设备授权已失效'), { status: 401 });
  const { state, clock, controller } = setup({ results: [revoked] });
  await controller.attempt();
  assert.equal(state.phase, 'locked');
  assert.equal(state.needsBind, true);
  assert.deepEqual(clock.pending(), []);
});

test('断网：标记离线并按退避排一次兜底探测（旧 WebView online 事件不可靠）；online 立即重连', async () => {
  const { state, clock, controller } = setup({ results: [netError(), 'ok'] });
  state.connectSuccess();
  controller.onOffline();
  assert.equal(state.connection, 'offline');
  assert.deepEqual(clock.pending(), [1000], '离线后仍排兜底探测');
  await clock.fire();
  assert.equal(state.connection, 'error');
  assert.equal(await controller.onOnline(), true);
  assert.equal(state.connection, 'online');
});

test('在线心跳发现中台不可达；心跳成功时不把状态条闪成「正在连接」', async () => {
  const { state, clock, calls, controller } = setup({ heartbeatMs: 30000, results: ['ok', 'ok', netError()] });
  await controller.attempt();
  assert.deepEqual(clock.pending(), [30000]);
  const before = calls.change;
  await clock.fire();
  assert.equal(state.connection, 'online');
  assert.equal(calls.change, before + 1, '静默心跳只在结束时通知一次');
  await clock.fire();
  assert.equal(state.connection, 'error', '心跳失败进入重连');
  assert.deepEqual(clock.pending(), [1000]);
});

test('stop 后不再探测也不排重试（锁定/退出时）', async () => {
  const { clock, calls, controller } = setup({ results: [netError()] });
  await controller.attempt();
  controller.stop();
  assert.deepEqual(clock.pending(), []);
  assert.equal(await controller.attempt(), false);
  assert.equal(calls.probe, 1);
});

test('同一时刻只跑一个探测：自动触发并发复用同一个 Promise（立即重试除外，见 #975）', async () => {
  const { calls, controller } = setup();
  await Promise.all([controller.attempt(), controller.onForeground(), controller.onTransportError()]);
  assert.equal(calls.probe, 1);
});

// ---------------------------------------------------------------------------
// #975：连不上页「立即重试」看起来无效 —— 任何状态下都必须真正发起一次探测并给出结果
// ---------------------------------------------------------------------------

async function toUnreachable(ctx) {
  await ctx.controller.attempt();
  for (let i = 0; i < 4; i++) await ctx.clock.fire();
  assert.equal(ctx.state.unreachable, true, '前置：已进重连页');
}

test('#975 立即重试：控制器已 stop 时仍重新 start 并发起新探测，成功回原页', async () => {
  const ctx = setup({ results: [...Array.from({ length: 5 }, netError), 'ok'] });
  await toUnreachable(ctx);
  ctx.controller.stop();
  assert.equal(await ctx.controller.manualRetry(), true, 'stop 后立即重试仍要真的探测');
  assert.equal(ctx.calls.probe, 6);
  assert.equal(ctx.state.unreachable, false);
  assert.equal(ctx.calls.resume, 1, '成功按既有 resumePage 回原页');
});

test('#975 立即重试：在途探测挂住时不复用旧探测，新探测结果生效，旧探测迟到结果被丢弃', async () => {
  const state = unlocked({ backoffMs: [1000, 2000, 4000, 8000, 15000] });
  const clock = fakeClock();
  let probes = 0;
  let releaseHung;
  const hung = new Promise(resolve => { releaseHung = resolve; });
  const seen = [];
  const controller = createReconnectController({
    state, setTimer: clock.setTimer, clearTimer: clock.clearTimer, heartbeatMs: 0,
    probe: async ({ isCurrent } = {}) => {
      probes += 1;
      if (probes === 1) { await hung; seen.push(isCurrent()); throw netError(); }
      state.connectSuccess();
      return {};
    },
  });
  const first = controller.attempt();
  assert.equal(await controller.manualRetry(), true, '旧探测挂住时立即重试必须发起新探测');
  assert.equal(probes, 2);
  releaseHung();
  assert.equal(await first, false);
  assert.deepEqual(seen, [false], '旧探测可通过 isCurrent 得知已作废');
  assert.equal(state.connection, 'online', '旧探测迟到的失败不得把状态改回失败');
  assert.deepEqual(clock.pending(), [], '作废探测不排退避重试');
});

test('#975 立即重试：探测本身挂住时按请求超时兜底结算为失败并写明原因，按钮不会永远「正在重试」', async () => {
  const state = unlocked({ backoffMs: [1000] });
  const clock = fakeClock();
  const controller = createReconnectController({
    state, setTimer: clock.setTimer, clearTimer: clock.clearTimer, heartbeatMs: 0,
    probe: () => new Promise(() => {}),
  });
  const pending = controller.manualRetry();
  assert.deepEqual(clock.pending(), [8000], '手动重试带 8 秒超时');
  await clock.fire();
  assert.equal(await pending, false);
  assert.equal(state.connection, 'error');
  assert.match(state.error, /超时/);
  assert.deepEqual(clock.pending(), [1000], '超时失败照常进入既有退避档位');
});

test('#975 立即重试：非自动重试错误下 unreachable 保留、不排重试，但返回失败与原因供面板显示', async () => {
  const ctx = setup({ results: [...Array.from({ length: 5 }, netError), new MobileShellError('INVALID_BASE', '控制台地址无效')] });
  await toUnreachable(ctx);
  assert.equal(await ctx.controller.manualRetry(), false);
  assert.equal(ctx.calls.probe, 6, '确实发起了探测');
  assert.equal(ctx.state.unreachable, true, '仍连不上：保留重连页');
  assert.equal(ctx.state.error, '控制台地址无效', '原因可直接显示在面板');
  assert.deepEqual(ctx.clock.pending(), [], '永久配置错误不排自动重试（退避档位不变）');
});

test('#975 客户端 session：被作废的探测迟到结果不改连接态、不清凭证', async () => {
  const state = unlocked();
  let cleared = 0;
  const tokenStore = { async get() { return 'tok'; }, async set() {}, async clear() { cleared += 1; } };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'revoked' }), { status: 401, headers: { 'content-type': 'application/json' } });
  try {
    const client = createMobileClient({ base: 'https://console.example.com', state, tokenStore });
    state.connectSuccess();
    await assert.rejects(client.session({ isCurrent: () => false }));
    assert.equal(state.connection, 'online');
    assert.equal(state.needsBind, false);
    assert.equal(cleared, 0);
  } finally { globalThis.fetch = realFetch; }
});

// ---------------------------------------------------------------------------
// 2026-12-02 真机反馈返工：重连成功必须真的让各页重取数据（reloadAfterReconnect 要能命中）
// ---------------------------------------------------------------------------

const reloadsOf = calls => calls.transitions.filter(([previous, next]) => reloadAfterReconnect(previous, next)).length;

test('重连成功通知：启动首连 connecting→online 不触发各页重载', async () => {
  const { state, calls, controller } = setup({ results: ['ok'] });
  assert.equal(state.connection, 'offline');
  assert.equal(await controller.attempt(), true);
  assert.equal(state.connection, 'online');
  assert.deepEqual(calls.transitions, [[null, 'connecting'], [null, 'online']], '首连只有连接中与一次成功两个通知');
  assert.equal(reloadsOf(calls), 0, '启动首连不重复取数');
});

test('重连成功通知：退避自动重连成功恰好触发一次各页重载（穿透 retry() 的 connecting）', async () => {
  const { state, clock, calls, controller } = setup({ results: [netError(), 'ok'] });
  await controller.attempt();
  assert.equal(state.connection, 'error');
  assert.equal(reloadsOf(calls), 0, '失败结算不重载');
  assert.deepEqual(clock.pending(), [1000]);
  await clock.fire();
  assert.equal(state.connection, 'online');
  assert.equal(reloadsOf(calls), 1, 'error→online 必须让各页重取数据');
  assert.deepEqual(calls.transitions, [[null, 'connecting'], [null, 'error'], ['error', 'connecting'], ['error', 'online']],
    '失败→重连中→成功三次通知里只有最后一次算「恢复」');
  assert.equal(calls.probe, 2, '恢复只探测一次，无请求风暴');
  assert.deepEqual(clock.pending(), []);
});

test('重连成功通知：立即重试 / 回前台 / online 事件恢复各恰好一次重载，心跳成功不重载', async () => {
  // 立即重试（重连页按钮）
  const manual = setup({ results: [...Array.from({ length: 5 }, netError), 'ok'] });
  await manual.controller.attempt();
  for (let i = 0; i < 4; i++) await manual.clock.fire();
  assert.equal(manual.state.unreachable, true);
  assert.equal(reloadsOf(manual.calls), 0);
  assert.equal(await manual.controller.manualRetry(), true);
  assert.equal(reloadsOf(manual.calls), 1, '「立即重试」恢复后各页要重取数据');
  assert.equal(manual.calls.probe, 6);

  // 回前台立即探测
  const foreground = setup({ results: [netError(), 'ok'] });
  await foreground.controller.attempt();
  assert.equal(await foreground.controller.onForeground(), true);
  assert.equal(reloadsOf(foreground.calls), 1, '回前台恢复后各页要重取数据');

  // 离线 → online 事件
  const online = setup({ results: [netError(), 'ok'] });
  await online.controller.attempt();
  online.controller.onOffline();
  assert.equal(online.state.connection, 'offline');
  assert.equal(await online.controller.onOnline(), true);
  assert.equal(reloadsOf(online.calls), 1, 'online 事件恢复后各页要重取数据');

  // 心跳成功不重载
  const heartbeat = setup({ heartbeatMs: 30000, results: ['ok', 'ok'] });
  await heartbeat.controller.attempt();
  assert.equal(reloadsOf(heartbeat.calls), 0);
  await heartbeat.clock.fire();
  assert.equal(heartbeat.state.connection, 'online');
  assert.equal(reloadsOf(heartbeat.calls), 0, '心跳成功不反复重取');
  assert.equal(heartbeat.calls.probe, 2);
});

test('生命周期接线：visibilitychange 变可见/resume 走回前台探测，offline/online 走控制器', () => {
  const listeners = { doc: new Map(), win: new Map() };
  const target = map => ({
    addEventListener: (name, fn) => map.set(name, fn),
    removeEventListener: name => map.delete(name),
  });
  const doc = { ...target(listeners.doc), visibilityState: 'visible' };
  const win = target(listeners.win);
  const seen = [];
  const controller = {
    onForeground: async () => seen.push('fg'), onOffline: () => seen.push('off'), onOnline: async () => seen.push('on'),
  };
  const detach = attachReconnectLifecycle({ win, doc, controller });
  listeners.doc.get('visibilitychange')();
  doc.visibilityState = 'hidden';
  listeners.doc.get('visibilitychange')();
  listeners.doc.get('resume')();
  listeners.win.get('offline')();
  listeners.win.get('online')();
  assert.deepEqual(seen, ['fg', 'fg', 'off', 'on'], '隐藏时不探测');
  detach();
  assert.equal(listeners.doc.size + listeners.win.size, 0);
});

test('客户端网络层失败回调 onTransportError，不带 URL/凭证', async () => {
  let reported = null;
  const client = createMobileClient({
    base: 'https://console.example.com', tokenStore: createTokenStore(),
    fetchImpl: async () => { throw new TypeError('Failed to fetch'); },
    onTransportError: (...args) => { reported = args; },
  });
  await client.tokenStore.set('tok');
  await assert.rejects(() => client.api('state'), error => error.code === 'NETWORK');
  assert.deepEqual(reported, []);
});

test('app.mjs 接线：重连控制器、生命周期、立即重试按钮与恢复原页回调', () => {
  const app = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /createReconnectController\(/);
  assert.match(app, /attachReconnectLifecycle\(\{ win: window, doc: document, controller: reconnector \}\)/);
  assert.match(app, /reconnectNow\.addEventListener\('click'/);
  assert.match(app, /resumePage: \(\) => renderViewState\(\)/);
  assert.match(app, /onTransportError/);
});

test('#975 app.mjs 接线：立即重试有「正在重试…」与失败时间原因；重连页与顶栏指示器可打开控制台列表', () => {
  const app = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /正在重试…/);
  assert.match(app, /重试失败：/);
  assert.match(app, /id: 'reconnect-switch'/);
  assert.match(app, /reconnectSwitch\.addEventListener\('click', openReconnectSwitcher\)/);
  assert.match(app, /consoleIndicator\.addEventListener\('click', \(\) => \{ if \(reconnectPanel\.hidden\) openSettings\(\); else openReconnectSwitcher\(\); \}\)/);
  assert.match(app, /renderConsoleList\(reconnectList/);
  assert.match(app, /selectConsole\(origin\)\)\.catch/);
  assert.doesNotMatch(app, /reconnect[A-Za-z]*\.innerHTML/, '文本一律 textContent');
});

test('#975 app.mjs 接线：探测把 isCurrent 传给 client.session，被作废的旧探测不改连接态、不因 401 清凭证', () => {
  const app = readFileSync(new URL('../mobile/app/www/app.mjs', import.meta.url), 'utf8');
  assert.match(app, /probe: \(\{ isCurrent \} = \{\}\) =>/);
  assert.match(app, /client\.session\(\{ isCurrent \}\)/);
});

// ---------- 浏览器回归：中台不可达 → 退避重连 → 重连页 → 恢复回原页面且输入不丢 ----------

const browserSkip = (() => {
  try {
    return existsSync(chromium.executablePath()) ? false : 'npm test 阶段未安装 Playwright Chromium，跳过浏览器回归';
  } catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('浏览器：中台不可达自动退避重连，持续连不上进重连页，恢复后回原页面且输入保留', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-reconnect-'));
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  let down = false; // 模拟杀掉中台进程：所有控制台 API 连不上
  await context.route('**/api/mobile/**', route => (down ? route.abort('connectionrefused') : route.continue()));
  await context.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.goto(`${url}/mobile/`);
  // 统计 app 对「各页重取数据」派发的 online 事件（P2-1 返工：必须真的派发、且只派发一次）。
  await page.evaluate(() => {
    window.__onlineDispatches = 0;
    window.addEventListener('online', () => { window.__onlineDispatches += 1; });
  });
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  assert.equal(await page.evaluate(() => window.__onlineDispatches), 0, '启动首连不重复取数');

  // 用户在会话页输入了一半（会话页为首屏后懒加载，#293，先等页面全部挂载）。
  await page.waitForFunction(() => window.__autoloopPagesReady === true);
  await page.locator('[data-tab="sessions"]').click();
  await page.evaluate(() => {
    const input = document.querySelector('.sessions-composer-input');
    input.value = '写了一半的消息';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });

  // 中台挂掉；切回前台立即探测 → 「重连中」，页面仍在、不跳错误页。
  down = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => /重连中（第 1 次，退避 1 秒后重试）/.test(document.getElementById('reconnect-banner')?.textContent || ''));
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-panel').hidden), true, '短暂断联只显示状态条，不进重连页');
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), false);

  // 退避档位走完（1+2+4+8 秒）仍连不上：进带「立即重试」的重连页，页面本体只隐藏不销毁。
  for (const ms of [1000, 2000, 4000, 8000]) {
    await page.clock.runFor(ms);
    await page.waitForFunction(() => !document.getElementById('reconnect-banner').hidden);
  }
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden);
  assert.match(await page.locator('#reconnect-panel').innerText(), /立即重试/);
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), true);
  assert.equal(await page.evaluate(() => document.getElementById('app-main').hidden), false, '不回锁屏、不要求重新绑定');

  // 立即重试仍失败：留在重连页。
  await page.locator('#reconnect-now').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden && /第 6 次/.test(document.getElementById('reconnect-banner').textContent));

  // 中台恢复：到点自动重连成功，回到原来的会话页，输入保留。
  down = false;
  await page.clock.runFor(15000);
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  await page.waitForFunction(() => document.getElementById('reconnect-panel').hidden && document.getElementById('reconnect-banner').hidden);
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), false);
  assert.equal(await page.evaluate(() => document.getElementById('app-main').dataset.activeTab), 'sessions', '恢复后回到原来的页面');
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-composer-input').value), '写了一半的消息', '重连全程不清空输入');
  assert.equal(await page.evaluate(() => window.__onlineDispatches), 1, '退避重连成功恰好派发一次 online，让各页重取数据');

  // 再断一次：重连页上点「立即重试」直接恢复。
  down = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden);
  down = false;
  await page.locator('#reconnect-now').click();
  await page.waitForFunction(() => document.getElementById('reconnect-panel').hidden && document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  assert.equal(await page.evaluate(() => document.getElementById('app-main').dataset.activeTab), 'sessions');
  assert.equal(await page.evaluate(() => window.__onlineDispatches), 2, '「立即重试」恢复同样让各页重取数据，且不重复派发');
  assert.deepEqual(errors, []);
});

// ---------- #975 浏览器回归：连不上页「立即重试」可见反馈 + 「切换控制台」切到另一台 ----------

test('浏览器 #975：连不上页立即重试显示「正在重试…」与失败时间原因；切换控制台列表可返回、可切到另一台', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-reconnect-escape-'));
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  // 第二台控制台「家里」：只需在清单里有凭证；切过去后它连不连得上不影响「切换生效」的判定。
  const other = 'https://home.example.com';

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, bypassCSP: true });
  let down = false;
  await context.route('**/api/mobile/**', route => (down ? route.abort('connectionrefused') : route.continue()));
  await context.route(`${other}/**`, route => route.abort('connectionrefused'));
  await context.addInitScript(([otherOrigin]) => {
    const k = key => `__hub_${key}`;
    window.AutoloopConsoleStorage = {
      async nativeGet({ key }) { return { value: sessionStorage.getItem(k(key)) }; },
      async nativeSet({ key, value }) { sessionStorage.setItem(k(key), value); return { ok: true }; },
      async nativeRemove({ key }) { sessionStorage.removeItem(k(key)); return { ok: true }; },
      async nativeSessionGet() { return { unlocked: sessionStorage.getItem('__hub_session') === '1' }; },
      async nativeSessionSet({ unlocked }) { sessionStorage.setItem('__hub_session', unlocked ? '1' : '0'); return { unlocked }; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
    window.__seedOther = () => {
      const list = JSON.parse(sessionStorage.getItem(k('consoles')) || '[]');
      if (!list.some(item => item.origin === otherOrigin)) list.push({ origin: otherOrigin, name: '家里' });
      sessionStorage.setItem(k('consoles'), JSON.stringify(list));
      sessionStorage.setItem(k(`${new URL(otherOrigin).host}:device-token`), 'tok-home');
    };
  }, [other]);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => !document.getElementById('bind-card').hidden);
  await page.locator('#base-url').fill(url);
  await page.locator('#bind-name').fill('公司');
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  // 清单里补第二台后重载（重建 = 重新读清单；会话已解锁免再验证），进入主界面。
  await page.evaluate(() => window.__seedOther());
  await page.reload();
  await page.waitForFunction(() => !document.getElementById('unlock-card').hidden || !document.getElementById('console-picker').hidden || !document.getElementById('app-main').hidden);
  if (await page.evaluate(() => !document.getElementById('unlock-card').hidden)) await page.locator('#unlock').click();
  await page.waitForFunction(() => !document.getElementById('console-picker').hidden || !document.getElementById('app-main').hidden);
  if (await page.evaluate(() => !document.getElementById('console-picker').hidden)) {
    await page.locator(`#console-picker [data-console-origin="${url}"] [data-action="select-console"]`).click();
  }
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  // 断开：退避走完进连不上页。
  await page.clock.install();
  down = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => !document.getElementById('reconnect-banner').hidden);
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden);
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-switch').hidden), false, '连不上页有「切换控制台」');

  // 立即重试：点击瞬间变「正在重试…」并禁用，失败后写明「HH:MM:SS 重试失败：原因」并恢复按钮。
  const during = await page.evaluate(() => {
    const button = document.getElementById('reconnect-now');
    button.click();
    return { text: button.textContent, disabled: button.disabled };
  });
  assert.deepEqual(during, { text: '正在重试…', disabled: true });
  await page.waitForFunction(() => /\d{2}:\d{2}:\d{2} 重试失败：.+/.test(document.getElementById('reconnect-feedback')?.textContent || ''));
  assert.deepEqual(await page.evaluate(() => {
    const button = document.getElementById('reconnect-now');
    return { text: button.textContent, disabled: button.disabled };
  }), { text: '立即重试', disabled: false });

  // 顶栏控制台指示器在连不上时打开同一列表；返回回到连不上页。
  await page.evaluate(() => document.getElementById('console-indicator').click());
  await page.waitForFunction(() => !document.getElementById('reconnect-switcher').hidden && document.querySelectorAll('#reconnect-console-list [data-console-origin]').length === 2);
  assert.match(await page.evaluate(() => document.getElementById('reconnect-console-list').textContent), /当前 · 连不上/);
  await page.evaluate(() => document.getElementById('reconnect-switch-back').click());
  assert.deepEqual(await page.evaluate(() => [document.getElementById('reconnect-switcher').hidden, document.querySelector('.reconnect-summary').hidden]), [true, false]);

  // 「切换控制台」→ 选「家里」：走既有整页切换，当前控制台指针与顶栏指示器换成另一台。
  await page.evaluate(() => document.getElementById('reconnect-switch').click());
  await page.waitForFunction(o => Boolean(document.querySelector(`#reconnect-console-list [data-console-origin="${o}"] [data-action="select-console"]`)), other);
  await page.evaluate(o => document.querySelector(`#reconnect-console-list [data-console-origin="${o}"] [data-action="select-console"]`).click(), other);
  await page.waitForFunction(o => sessionStorage.getItem('__hub_current-console') === o, other);
  await page.waitForFunction(() => /控制台：家里/.test(document.getElementById('console-indicator')?.textContent || ''));
  assert.deepEqual(errors, []);
});
