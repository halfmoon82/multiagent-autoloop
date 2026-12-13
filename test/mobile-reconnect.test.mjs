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
import * as shellMod from '../mobile/app/www/shell.mjs';
import * as appMod from '../mobile/app/www/app.mjs';
import { renderConsoleList } from '../mobile/app/www/pages/settings.mjs';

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

test('同一时刻只跑一个探测：并发触发复用同一个 Promise', async () => {
  const { calls, controller } = setup();
  await Promise.all([controller.attempt(), controller.onForeground(), controller.manualRetry()]);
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

async function launchBrowser() {
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { return await chromium.launch(options); } catch { /* 试下一种 */ }
  }
  return null;
}

test('浏览器：中台不可达自动退避重连，持续连不上进重连页，恢复后回原页面且输入保留', async t => {
  const browser = await launchBrowser();
  if (!browser) { t.skip('未安装 Playwright Chromium 或本机 Chrome，跳过浏览器回归'); return; }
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
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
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
  assert.match(await page.locator('#reconnect-panel').innerText(), /切换控制台/);
  assert.equal(await page.evaluate(() => document.querySelector('.content').hidden), true);
  assert.equal(await page.evaluate(() => document.getElementById('app-main').hidden), false, '不回锁屏、不要求重新绑定');

  // 立即重试仍失败：留在重连页并显示本地时间 + 失败原因；顶栏指示器可打开切换列表并返回。
  await page.locator('#reconnect-now').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden && /第 6 次/.test(document.getElementById('reconnect-banner').textContent));
  await page.waitForFunction(() => /^\d{2}:\d{2}:\d{2} 重试失败：/.test(document.getElementById('reconnect-retry-error')?.textContent || ''));
  await page.locator('#console-indicator').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-switcher').hidden);
  await page.locator('#reconnect-switch-back').click();
  await page.waitForFunction(() => document.getElementById('reconnect-switcher').hidden);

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

test('浏览器：双控制台场景下 A 不可达，通过重连页「切换控制台」切到 B 且无需重绑', async t => {
  const browser = await launchBrowser();
  if (!browser) { t.skip('未安装 Playwright Chromium 或本机 Chrome，跳过浏览器回归'); return; }
  const makeSrv = async label => {
    const root = mkdtempSync(path.join(tmpdir(), `mobile-reconnect-${label}-`));
    const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
    const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
    const server = createConsoleServer({ hubUrl: hub.url, ownerKey: `secret-${label}`, host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] });
    const url = await listen(server);
    return { url, deviceAuth, dispose: async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); } };
  };
  const a = await makeSrv('a');
  const b = await makeSrv('b');
  t.after(async () => { await browser.close(); await a.dispose(); await b.dispose(); });

  const tokA = a.deviceAuth.bindDevice({ token: a.deviceAuth.createBinding().token, name: '测试机', platform: 'Android' }).deviceToken;
  const tokB = b.deviceAuth.bindDevice({ token: b.deviceAuth.createBinding().token, name: '测试机', platform: 'Android' }).deviceToken;
  const hostA = new URL(a.url).host;
  const hostB = new URL(b.url).host;

  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, bypassCSP: true });
  let downA = false;
  await context.route(`${a.url}/api/mobile/**`, route => (downA ? route.abort('connectionrefused') : route.continue()));
  await context.route(`${b.url}/**`, async route => {
    const request = route.request();
    if (request.method() === 'OPTIONS') {
      return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST' } });
    }
    const headers = { ...request.headers() };
    for (const name of Object.keys(headers)) if (name === 'origin' || name.startsWith('sec-fetch')) delete headers[name];
    const response = await route.fetch({ headers });
    return route.fulfill({ response, headers: { ...response.headers(), 'access-control-allow-origin': '*' } });
  });
  await context.addInitScript(({ urlA, urlB, hostA: hA, hostB: hB, tA, tB }) => {
    const k = key => `__hub_${key}`;
    if (!sessionStorage.getItem(k('consoles'))) {
      sessionStorage.setItem(k('consoles'), JSON.stringify([
        { origin: urlA, name: '公司' },
        { origin: urlB, name: '家里' },
      ]));
      sessionStorage.setItem(k('current-console'), urlA);
      sessionStorage.setItem(k(`${hA}:device-token`), tA);
      sessionStorage.setItem(k(`${hB}:device-token`), tB);
      sessionStorage.setItem('__hub_session', '1');
    }
    window.AutoloopConsoleStorage = {
      async nativeGet({ key }) { return { value: sessionStorage.getItem(k(key)) }; },
      async nativeSet({ key, value }) { sessionStorage.setItem(k(key), value); return { ok: true }; },
      async nativeRemove({ key }) { sessionStorage.removeItem(k(key)); return { ok: true }; },
      async nativeSessionGet() { return { unlocked: sessionStorage.getItem('__hub_session') === '1' }; },
      async nativeSessionSet({ unlocked }) { sessionStorage.setItem('__hub_session', unlocked ? '1' : '0'); return { unlocked }; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
  }, { urlA: a.url, urlB: b.url, hostA, hostB, tA: tokA, tB: tokB });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.goto(`${a.url}/mobile/#enter`);
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  assert.equal(await page.evaluate(() => document.getElementById('console-indicator')?.textContent), '控制台：公司');

  // A 断开进入不可达
  downA = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden);

  // 点击重连页「切换控制台」并切到 B
  await page.locator('#reconnect-switch').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-switcher').hidden && document.querySelectorAll('#reconnect-switcher-list [data-console-origin]').length === 2);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '切换列表无横向溢出');
  await page.locator(`#reconnect-switcher-list [data-console-origin="${b.url}"] [data-action="select-console"]`).click();
  await page.waitForFunction(() => document.getElementById('console-indicator')?.textContent === '控制台：家里' && document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  assert.equal(await page.evaluate(() => document.getElementById('reconnect-panel').hidden), true, '切到 B 后正常进入主界面');
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------
// #975 回归：不可达后「立即重试」在任何状态下必发探测 + 重连页与顶栏可切换控制台
// ---------------------------------------------------------------------------

function makeFakeElement(tag, doc) {
  const listeners = new Map();
  const classes = new Set();
  const el = {
    tag: String(tag).toLowerCase(),
    ownerDocument: doc,
    id: '',
    type: '',
    hidden: false,
    disabled: false,
    textContent: '',
    dataset: {},
    attrs: new Map(),
    children: [],
    parentNode: null,
    get className() { return [...classes].join(' '); },
    set className(value) {
      classes.clear();
      for (const token of String(value || '').split(/\s+/).filter(Boolean)) classes.add(token);
    },
    classList: {
      add: (...names) => names.forEach(n => classes.add(n)),
      remove: (...names) => names.forEach(n => classes.delete(n)),
      toggle: (name, force) => (force === undefined ? (classes.has(name) ? classes.delete(name) : classes.add(name)) : (force ? classes.add(name) : classes.delete(name))),
      contains: name => classes.has(name),
    },
    setAttribute(name, value) { this.attrs.set(name, String(value)); },
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; },
    append(...nodes) {
      for (const node of nodes) {
        if (!node) continue;
        node.parentNode = this;
        this.children.push(node);
      }
    },
    before(...nodes) {
      if (!this.parentNode) return;
      const idx = this.parentNode.children.indexOf(this);
      if (idx < 0) return;
      for (const node of nodes) node.parentNode = this.parentNode;
      this.parentNode.children.splice(idx, 0, ...nodes);
    },
    replaceChildren(...nodes) {
      for (const child of this.children) child.parentNode = null;
      this.children = [];
      this.append(...nodes);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      if (this.disabled) return;
      for (const fn of listeners.get('click') || []) fn({ target: this, stopPropagation() {} });
    },
  };
  return el;
}

function makeFakeDoc() {
  const doc = {
    createElement(tag) { return makeFakeElement(tag, doc); },
  };
  return doc;
}

function walkNodes(root, out = []) {
  if (!root) return out;
  out.push(root);
  for (const child of root.children || []) walkNodes(child, out);
  return out;
}

test('#975 不可达后控制器已 stop：manualRetry 重新启动并真正发起探测，成功后回原页', async () => {
  const { state, clock, calls, controller } = setup({ results: [...Array.from({ length: 5 }, netError), 'ok'] });
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);
  controller.stop();
  assert.equal(await controller.attempt(), false, 'stop 后自动 attempt 仍不探测');
  assert.equal(calls.probe, 5);
  assert.equal(await controller.manualRetry({ force: true }), true, 'stopped 状态下 manualRetry 必须重新 start 并探测');
  assert.equal(calls.probe, 6, '必须真正发起第 6 次探测');
  assert.equal(state.connection, 'online');
  assert.equal(state.unreachable, false);
  assert.equal(calls.resume, 1, '恢复后必须回调 resumePage 回原页');
});

test('#975 不可达后探测在途挂住：force 立即新发探测、超时后不复用旧 Promise，迟到旧探测不污染恢复状态', async () => {
  const state = unlocked({ backoffMs: [1000, 2000, 4000, 8000, 15000] });
  const clock = fakeClock();
  let nowMs = 1000;
  let calls = 0;
  let resumed = 0;
  let rejectHung;
  let mode = 'net-fail';
  const controller = createReconnectController({
    state,
    probe: () => {
      calls += 1;
      if (mode === 'net-fail') {
        const err = netError();
        state.connectFailure(err.message);
        return Promise.reject(err);
      }
      if (mode === 'hang') {
        return new Promise((_resolve, reject) => { rejectHung = reject; });
      }
      state.connectSuccess();
      return Promise.resolve({});
    },
    resumePage: () => { resumed += 1; },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    heartbeatMs: 0,
    inFlightTimeoutMs: 5000,
    now: () => nowMs,
  });

  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);
  assert.equal(calls, 5);

  // 第 6 次自动探测挂住永不返回
  mode = 'hang';
  const hungPromise = controller.attempt();
  assert.equal(calls, 6);

  // 未超时时 manualRetry({ force: true }) 必须立刻发起新探测，不复用挂住的 Promise
  mode = 'ok';
  const ok = await controller.manualRetry({ force: true });
  assert.equal(ok, true);
  assert.equal(calls, 7, 'force 必须跳过挂住的在途探测，新发第 7 次探测');
  assert.equal(state.connection, 'online');
  assert.equal(state.unreachable, false);
  assert.equal(resumed, 1);

  // 旧挂住探测迟到拒绝：不得把已恢复的 online 状态打回 error
  const lateErr = netError();
  state.connectFailure(lateErr.message);
  rejectHung(lateErr);
  await hungPromise;
  assert.equal(state.connection, 'online', '迟到的旧探测失败不得污染已恢复的连接态');
  assert.equal(state.unreachable, false);

  // 另一情形：不传 force 时，旧在途探测超时（>= inFlightTimeoutMs）后 manualRetry 也不再复用
  mode = 'net-fail';
  await controller.attempt();
  mode = 'hang';
  const hung2 = controller.attempt();
  const beforeTimeoutCalls = calls;
  nowMs += 6000;
  mode = 'ok';
  assert.equal(await controller.manualRetry(), true, '在途探测超时后 manualRetry 必须发起新探测');
  assert.equal(calls, beforeTimeoutCalls + 1);
  rejectHung(netError());
  await hung2;
});

test('#975 非自动重试错误：解绑/needsBind 清除 unreachable；永久地址错误保留失败原因且仍可切换/重试', async () => {
  const { state, clock, controller } = setup({
    results: [
      ...Array.from({ length: 5 }, netError),
      new MobileShellError('INSECURE_BASE', '远程访问必须使用 HTTPS'),
      'ok',
    ],
  });
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);

  // 非自动重试错误（INSECURE_BASE）：不排自动重试，但保留真实错误原因供面板显示，且再次 manualRetry 仍可探测恢复
  assert.equal(await controller.manualRetry({ force: true }), false);
  assert.deepEqual(clock.pending(), [], '非自动重试错误不排自动重试');
  assert.equal(controller.view().error, '远程访问必须使用 HTTPS');
  assert.equal(await controller.manualRetry({ force: true }), true, '再次手动重试仍可恢复');
  assert.equal(state.unreachable, false);

  // clearToken / needsBind 场景：unreachable 必须清零，不得残留
  state.unreachable = true;
  state.clearToken();
  assert.equal(state.unreachable, false, 'clearToken 后必须清 unreachable');
});

test('#975 失败提示时间格式使用本地时区 HH:MM:SS 重试失败：原因', () => {
  assert.equal(typeof shellMod.formatReconnectFailure, 'function', 'shell.mjs 应导出 formatReconnectFailure');
  const sample = new Date(2026, 11, 13, 11, 42, 8);
  assert.equal(shellMod.formatReconnectFailure('连接超时', sample), '11:42:08 重试失败：连接超时');
  assert.equal(shellMod.formatReconnectFailure('', sample), '11:42:08 重试失败：无法连接控制台，请检查网络或地址');
});

test('#975 重连页交互：按钮「正在重试…」禁用、失败显时间与原因、成功回原页、切换控制台调用 selectConsole、顶栏可打开列表', async () => {
  assert.equal(typeof appMod.createReconnectPanel, 'function', 'app.mjs 应导出 createReconnectPanel');
  const doc = makeFakeDoc();
  const host = makeFakeElement('div', doc);
  const contentEl = makeFakeElement('div', doc);
  host.append(contentEl);

  const state = unlocked({ backoffMs: [1000, 2000, 4000, 8000, 15000] });
  const clock = fakeClock();
  let nextProbe = null;
  let resumed = 0;
  const controller = createReconnectController({
    state,
    probe: () => nextProbe(),
    resumePage: () => { resumed += 1; },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    heartbeatMs: 0,
  });

  const switched = [];
  let switchReject = null;
  const consoles = {
    available: true,
    list: () => [
      { origin: 'https://office.example.com', name: '公司', current: true },
      { origin: 'https://home.example.com', name: '家里', current: false },
    ],
    current: () => 'https://office.example.com',
    async switchConsole(origin) {
      switched.push(origin);
      if (switchReject) throw switchReject;
    },
  };

  const fixedTime = new Date(2026, 11, 13, 11, 42, 8);
  const panel = appMod.createReconnectPanel({
    doc,
    contentEl,
    reconnector: controller,
    state,
    getConsoles: () => consoles,
    loadSettings: async () => ({ renderConsoleList }),
    now: () => fixedTime,
  });

  // 连续 5 次失败进入不可达
  nextProbe = () => { const err = netError(); state.connectFailure(err.message); return Promise.reject(err); };
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  panel.sync({ showMain: true });

  const nodes = () => walkNodes(panel.panel);
  const byId = id => nodes().find(n => n.id === id);
  assert.equal(panel.panel.hidden, false, '不可达后显示重连页');
  assert.equal(contentEl.hidden, true, '不可达后隐藏原内容区');
  const retryBtn = byId('reconnect-now');
  const switchBtn = byId('reconnect-switch');
  assert.ok(retryBtn && switchBtn, '重连页必须同时包含 #reconnect-now 与 #reconnect-switch');
  assert.equal(retryBtn.textContent, '立即重试');
  assert.equal(switchBtn.textContent, '切换控制台');

  // 点击立即重试：进行中显示「正在重试…」并禁用，失败后恢复按钮并显示本地 HH:MM:SS + 原因
  let resolveSlow;
  nextProbe = () => new Promise((_res, rej) => { resolveSlow = () => { const err = new MobileShellError('NETWORK', '连接被拒绝'); state.connectFailure(err.message); rej(err); }; });
  retryBtn.click();
  assert.equal(retryBtn.disabled, true, '重试进行中按钮必须禁用');
  assert.equal(retryBtn.textContent, '正在重试…', '重试进行中按钮必须显示「正在重试…」');
  resolveSlow();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  assert.equal(retryBtn.disabled, false, '失败后按钮恢复可点');
  assert.equal(retryBtn.textContent, '立即重试');
  const errEl = byId('reconnect-retry-error');
  assert.ok(errEl && !errEl.hidden);
  assert.equal(errEl.textContent, '11:42:08 重试失败：连接被拒绝');

  // 点击「切换控制台」打开列表，显示两台控制台并可返回
  switchBtn.click();
  await new Promise(r => setImmediate(r));
  const switcher = byId('reconnect-switcher');
  assert.ok(switcher && !switcher.hidden, '点击切换控制台打开控制台列表');
  const picks = walkNodes(switcher).filter(n => n.dataset?.action === 'select-console');
  assert.equal(picks.length, 2, '列表应渲染两台已绑定控制台');
  const switcherText = walkNodes(switcher).map(n => n.textContent).join(' ');
  assert.match(switcherText, /公司/);
  assert.match(switcherText, /当前 · 连不上/);
  assert.match(switcherText, /家里/);

  // 切换失败就地报错不崩页
  switchReject = new Error('安全存储不可用');
  picks[1].click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(switched, ['https://home.example.com']);
  const swErr = byId('reconnect-switcher-error');
  assert.match(swErr.textContent, /安全存储不可用/);

  // 正常点选另一台：调用 selectConsole（经 hooks.consoles.switchConsole）
  switchReject = null;
  picks[1].click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(switched, ['https://home.example.com', 'https://home.example.com']);

  // 点「返回」回到连不上页，且顶栏指示器（openSwitcher）在不可达时能再次打开列表
  const backBtn = byId('reconnect-switch-back');
  assert.ok(backBtn);
  backBtn.click();
  assert.equal(switcher.hidden, true, '返回后回到连不上页');
  assert.equal(panel.openSwitcher(), true, '不可达时顶栏指示器可打开控制台列表');
  await new Promise(r => setImmediate(r));
  assert.equal(switcher.hidden, false);
  backBtn.click();

  // 再次点击「立即重试」成功：隐藏重连页、恢复 contentEl、清空失败提示并回调 resumePage
  nextProbe = () => { state.connectSuccess(); return Promise.resolve({}); };
  retryBtn.click();
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  panel.sync({ showMain: true });
  assert.equal(panel.panel.hidden, true, '重连成功后隐藏重连页');
  assert.equal(contentEl.hidden, false, '重连成功后恢复原内容区');
  assert.equal(errEl.hidden, true, '重连成功后清除旧重试失败提示');
  assert.equal(resumed, 1, '成功按既有 resumePage 回原页');
});

test('#975 设计 verifier 三个交互标记全部命中', async () => {
  const { verify } = await import('../docs/design/2026-12-13-mac-console-batch-baseline/verifiers/batch-design.verify.mjs');
  const manifest = JSON.parse(readFileSync(new URL('../docs/design/2026-12-13-mac-console-batch-baseline/design-manifest.json', import.meta.url), 'utf8'));
  const worktree = path.resolve(new URL('..', import.meta.url).pathname);
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'design-verify-reconnect-'));
  try {
    const result = await verify({
      worktree,
      evidenceDir,
      contract: { surfaceIds: ['app-reconnect-escape'] },
      designBaseline: { manifest },
    });
    assert.equal(result.ok, true, `设计 verifier 未通过：${JSON.stringify(result.checks)}`);
    assert.equal(result.checks.length, 3);
  } finally {
    rmSync(evidenceDir, { recursive: true, force: true });
  }
});
