import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { consoleTokenKey } from '../mobile/app/www/shell.mjs';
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
  createMobileClient, createTokenStore, reloadAfterReconnect, REQUEST_TIMEOUT_MS,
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
  const calls = { probe: 0, change: 0, resume: 0, transitions: [], setNow: v => { nowMs = v; } };
  const queue = [...results];
  let nowMs = 0;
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
    now: () => nowMs, setGraceTimer: () => null, clearGraceTimer: () => {},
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

test('不可达后控制器已停止，立即重试仍探测并恢复原页', async () => {
  const { state, calls, controller } = setup({ results: [netError(), 'ok'], unreachableAfter: 1 });
  await controller.attempt();
  assert.equal(state.unreachable, true);
  controller.stop();
  assert.equal(await controller.manualRetry(), true);
  assert.equal(calls.probe, 2);
  assert.equal(calls.resume, 1);
});

test('不可达且旧探测挂起，立即重试发出新请求，晚到的 401 不撤销已恢复的会话', async () => {
  const state = unlocked();
  const clock = fakeClock();
  let finishOld;
  let requests = 0;
  let resumes = 0;
  const tokenStore = createTokenStore();
  await tokenStore.set('tok');
  const client = createMobileClient({
    base: 'https://console.example.com', state, tokenStore,
    fetchImpl: async () => {
      requests += 1;
      if (requests === 1) return new Promise(resolve => { finishOld = resolve; });
      return Response.json({ device: { name: '当前设备' } });
    },
  });
  state.connectFailure('连接失败');
  state.unreachable = true;
  const controller = createReconnectController({
    state, probe: signal => client.session({ signal }), resumePage: () => { resumes += 1; },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, heartbeatMs: 0,
  });
  const pending = controller.attempt();
  await new Promise(resolve => setImmediate(resolve));
  const retry = controller.manualRetry();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 2);
  assert.equal(await retry, true);
  assert.equal(await pending, false);
  finishOld(Response.json({ error: '旧请求未授权' }, { status: 401 }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await tokenStore.get(), 'tok');
  assert.equal(state.connection, 'online');
  assert.equal(resumes, 1);
});

test('不可达后立即重试失败：永久配置错误不排退避，保留出口与错误原因', async () => {
  const error = new MobileShellError('INVALID_BASE', '控制台地址格式错误');
  const { state, clock, calls, controller } = setup({ results: [netError(), error, 'ok'], unreachableAfter: 1 });
  await controller.attempt();
  assert.equal(await controller.manualRetry(), false);
  assert.equal(state.unreachable, true);
  assert.equal(controller.view().manualError?.message, error.message);
  assert.deepEqual(clock.pending(), []);
  assert.equal(await controller.manualRetry(), true);
  assert.equal(calls.resume, 1);
  assert.equal(controller.view().manualError, null);
});

test('手动探测本身挂起时，重试按钮有超时结果，随后继续既有退避', async () => {
  const state = unlocked();
  state.unreachable = true;
  const clock = fakeClock();
  const controller = createReconnectController({
    state, probe: () => new Promise(() => {}),
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, heartbeatMs: 0,
    setGraceTimer: () => null, clearGraceTimer: () => {},
  });
  const retry = controller.manualRetry();
  assert.equal(controller.view().manualRetrying, true);
  assert.deepEqual(clock.pending(), [REQUEST_TIMEOUT_MS]);
  await clock.fire();
  assert.equal(await retry, false);
  assert.equal(controller.view().manualRetrying, false);
  assert.match(controller.view().manualError.message, /超时/);
  assert.deepEqual(clock.pending(), [1000]);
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

test('离线计时统一：连续失败不足 15 秒 view.alert 为空，满 15 秒按原因给出 console/network，任何一次成功立即清零', async () => {
  const { state, calls, controller } = setup({ results: [netError(), netError(), 'ok'] });
  state.connectSuccess();
  calls.setNow(1000);
  assert.equal(await controller.attempt(), false);
  assert.equal(controller.view().alert, null, '首次失败不提示');
  calls.setNow(15999);
  assert.equal(controller.view().alert, null, '不足 15 秒不提示');
  calls.setNow(16000);
  assert.equal(controller.view().alert, 'console', '满 15 秒控制台无响应');
  controller.onOffline();
  assert.equal(controller.view().alert, 'network', '系统断网时提示网络不通');
  assert.equal(await controller.onOnline(), false);
  assert.equal(controller.view().alert, 'console', '网络回来但控制台仍不通，计时不重置');
  assert.equal(await controller.attempt(), true);
  assert.equal(controller.view().alert, null, '任何一次成功立即恢复');
  assert.equal(state.failingSince, null);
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

test('同一时刻只跑一个探测：并发触发复用同一个 Promise', async () => {
  const { calls, controller } = setup();
  await Promise.all([controller.attempt(), controller.onForeground(), controller.onOnline()]);
  assert.equal(calls.probe, 1);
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

// ---------- 浏览器回归：中台不可达 → 退避重连 → 重连页 → 恢复回原页面且输入不丢 ----------

const browserSkip = (() => {
  try {
    return existsSync(chromium.executablePath()) ? false : 'npm test 阶段未安装 Playwright Chromium，跳过浏览器回归';
  } catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('浏览器：连不上页和顶部指示器均可打开控制台列表，切换失败或返回后仍可重试', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-reconnect-switch-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fake', host: '127.0.0.1', root });
  const origin = await listen(server);
  const backup = 'https://backup.example.test';
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, bypassCSP: true });
  let failedProbes = 0;
  await context.route(`${origin}/api/mobile/session`, route => {
    failedProbes += 1;
    return route.abort('connectionrefused');
  });
  let backupProbes = 0;
  await context.route(`${backup}/api/mobile/**`, async route => {
    const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, OPTIONS' };
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
    if (new URL(route.request().url()).pathname === '/api/mobile/session') backupProbes += 1;
    return route.fulfill({ headers, json: { device: { name: '测试设备' }, consoleName: '家里' } });
  });
  await context.addInitScript(({ origin, backup, tokenKeys }) => {
    const key = value => `test-console:${value}`;
    const seeds = {
      consoles: JSON.stringify([{ origin, name: '公司', peerId: 'primary-peer', lanOrigin: origin }, { origin: backup, name: '家里', peerId: 'backup-peer', lanOrigin: backup }]),
      'current-console': origin,
      [tokenKeys[0]]: 'primary-test-token',
      [tokenKeys[1]]: 'backup-test-token',
    };
    window.AutoloopConsoleStorage = {
      async nativeGet({ key: name }) { return { value: sessionStorage.getItem(key(name)) ?? seeds[name] ?? null }; },
      async nativeSet({ key: name, value }) {
        if (name === 'current-console' && window.rejectConsoleSelection) return { error: 'test-storage-unavailable' };
        if (name === 'consoles') return new Promise(() => {});
        sessionStorage.setItem(key(name), value);
        return { ok: true };
      },
      async nativeSessionGet() { return { unlocked: true }; },
    };
  }, { origin, backup, tokenKeys: [consoleTokenKey(origin, 'primary-peer'), consoleTokenKey(backup, 'backup-peer')] });
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(`${origin}/mobile/`);
  await page.locator(`#console-picker [data-console-origin="${origin}"] button`).click();
  // 离线计时统一（PRD R1）：首连失败不足约 15 秒不出重连提示，满 15 秒才进连不上页。
  for (const ms of [1000, 2000, 4000]) {
    await page.clock.runFor(ms);
    assert.equal(await page.evaluate(() => document.getElementById('reconnect-banner').hidden && document.getElementById('reconnect-panel').hidden), true, '不足 15 秒不出重连提示');
  }
  await page.clock.runFor(8000);
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden && /第 \d+ 次，退避/.test(document.getElementById('reconnect-banner')?.textContent || ''));
  assert.ok(failedProbes >= 4);
  await page.locator('#reconnect-switch').click({ timeout: 5000 });
  const backupButton = page.locator(`#reconnect-console-list [data-console-origin="${backup}"] button`);
  await backupButton.waitFor({ state: 'visible' });
  await page.getByRole('button', { name: '返回连不上页' }).click();
  await page.locator('#reconnect-now').waitFor({ state: 'visible' });
  await page.locator('#console-indicator').click();
  await backupButton.waitFor({ state: 'visible' });
  await page.evaluate(() => window.dispatchEvent(new Event('autoloop:back')));
  await page.locator('#reconnect-now').waitFor({ state: 'visible' });
  await page.locator('#reconnect-switch').click();
  await page.evaluate(() => { window.rejectConsoleSelection = true; });
  await backupButton.click();
  await page.waitForFunction(() => /安全存储/.test(document.getElementById('reconnect-switch-error')?.textContent || ''));
  assert.match(await page.locator('#console-indicator').innerText(), /公司/);
  assert.equal(await page.evaluate(() => window.AutoloopHooks.consoles.current()), origin);
  await page.evaluate(() => { window.rejectConsoleSelection = false; });
  await backupButton.click();
  await page.waitForFunction(() => document.getElementById('console-indicator')?.textContent?.includes('家里')
    && document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'), {}, { timeout: 5000 });
  assert.ok(backupProbes > 0, '整页重建后请求了第二台控制台');
});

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
  let holdRetry = null;
  await context.route('**/api/mobile/**', async route => {
    if (holdRetry && new URL(route.request().url()).pathname === '/api/mobile/session') await holdRetry;
    return down ? route.abort('connectionrefused') : route.continue();
  });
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
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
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
  await page.waitForTimeout(500);
  // 离线计时统一（PRD R1）：不足约 15 秒的断联不出任何提示，顶栏仍显示在线，内容照常。
  assert.match(await page.locator('#connection-status').getAttribute('aria-label'), /已安全连接/, '宽限期内顶栏不改成离线');
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-banner').hidden && document.getElementById('keepalive-banner').hidden), true, '短暂断联不出提示');
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-panel').hidden), true, '短暂断联只显示状态条，不进重连页');
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), false);

  // 退避档位走完（1+2+4+8 秒）仍连不上：进带「立即重试」的重连页，页面本体只隐藏不销毁。
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('keepalive-banner').hidden);
  assert.match(await page.locator('#keepalive-banner').innerText(), /控制台没有回应：.+已 15 秒无响应/, '满约 15 秒按原因提示控制台没有回应');
  assert.match(await page.locator('#keepalive-banner').innerText(), /立即重试/);
  assert.match(await page.locator('#keepalive-banner').innerText(), /已保留当前页面与输入草稿/);
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), false);
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-panel').hidden), true);
  assert.equal(await page.evaluate(() => document.getElementById('app-main').hidden), false, '不回锁屏、不要求重新绑定');
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-composer-input').value), '写了一半的消息');

  // 立即重试进行中防止重复点击，失败时留在重连页并显示本地时间与原因。
  const held = Promise.withResolvers();
  holdRetry = held.promise;
  await page.locator('#keepalive-retry').click();
  const retryStatus = await page.evaluate(() => {
    const button = document.getElementById('keepalive-retry');
    return { text: button.textContent, disabled: button.disabled };
  });
  holdRetry = null;
  held.resolve();
  assert.deepEqual(retryStatus, { text: '正在重试…', disabled: true });
  await page.waitForFunction(() => /\d{2}:\d{2}:\d{2} 重试失败：无法连接控制台/.test(document.getElementById('keepalive-banner')?.textContent || ''));
  await page.waitForFunction(() => /\d{2}:\d{2}:\d{2} 重试失败：无法连接控制台/.test(document.getElementById('reconnect-feedback')?.textContent || ''));
  await page.waitForFunction(() => !document.getElementById('keepalive-banner').hidden && /第 6 次/.test(document.getElementById('reconnect-banner').textContent));

  // 中台恢复：到点自动重连成功，回到原来的会话页，输入保留。
  down = false;
  await page.clock.runFor(15000);
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  await page.waitForFunction(() => document.getElementById('keepalive-banner').hidden && document.getElementById('reconnect-panel').hidden && document.getElementById('reconnect-banner').hidden);
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), false);
  assert.equal(await page.evaluate(() => document.getElementById('app-main').dataset.activeTab), 'sessions', '恢复后回到原来的页面');
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-composer-input').value), '写了一半的消息', '重连全程不清空输入');
  assert.equal(await page.evaluate(() => window.__onlineDispatches), 1, '退避重连成功恰好派发一次 online，让各页重取数据');

  // 再断一次：重连页上点「立即重试」直接恢复。
  down = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('keepalive-banner').hidden);
  down = false;
  await page.locator('#keepalive-retry').click();
  await page.waitForFunction(() => document.getElementById('keepalive-banner').hidden && document.getElementById('reconnect-panel').hidden && document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  assert.equal(await page.evaluate(() => document.getElementById('app-main').dataset.activeTab), 'sessions');
  assert.equal(await page.evaluate(() => window.__onlineDispatches), 2, '「立即重试」恢复同样让各页重取数据，且不重复派发');
  assert.deepEqual(errors, []);
});
