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
  createMobileClient, createTokenStore, reloadAfterReconnect, formatReconnectFailure,
} from '../mobile/app/www/shell.mjs';
import { createReconnectPanel } from '../mobile/app/www/app.mjs';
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

// ---------------------------------------------------------------------------
// #975 回归：连不上页「立即重试」任何状态都必发探测与反馈 + 「切换控制台」逃生通道
// ---------------------------------------------------------------------------

function makeFakeDom() {
  const byId = new Map();
  const makeEl = tag => {
    const classes = new Set();
    let idVal = '';
    const el = {
      tagName: tag.toUpperCase(),
      get id() { return idVal; },
      set id(v) {
        if (idVal && byId.get(idVal) === el) byId.delete(idVal);
        idVal = String(v || '');
        if (idVal) byId.set(idVal, el);
      },
      get className() { return [...classes].join(' '); },
      set className(v) { classes.clear(); for (const c of String(v || '').split(/\s+/).filter(Boolean)) classes.add(c); },
      classList: {
        add(...cs) { for (const c of cs) classes.add(c); },
        remove(...cs) { for (const c of cs) classes.delete(c); },
        toggle(c, force) { if (force === undefined) { if (classes.has(c)) classes.delete(c); else classes.add(c); } else if (force) classes.add(c); else classes.delete(c); },
        contains(c) { return classes.has(c); },
      },
      textContent: '',
      hidden: false,
      disabled: false,
      type: '',
      dataset: {},
      attrs: {},
      children: [],
      parentNode: null,
      listeners: {},
      get ownerDocument() { return doc; },
      setAttribute(k, v) { this.attrs[k] = String(v); },
      getAttribute(k) { return this.attrs[k] ?? null; },
      addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
      append(...kids) { for (const k of kids) { k.parentNode = this; this.children.push(k); } },
      before(...nodes) {
        if (!this.parentNode) return;
        const idx = this.parentNode.children.indexOf(this);
        for (const n of nodes) n.parentNode = this.parentNode;
        this.parentNode.children.splice(idx, 0, ...nodes);
      },
      replaceChildren(...kids) { this.children = []; this.append(...kids); },
      querySelectorAll(sel) {
        const out = [];
        const walk = node => {
          for (const kid of node.children || []) {
            if (sel === '[data-action="select-console"]' && kid.dataset?.action === 'select-console') out.push(kid);
            else if (sel.startsWith('.') && kid.classList?.contains(sel.slice(1))) out.push(kid);
            walk(kid);
          }
        };
        walk(this);
        return out;
      },
      click() {
        if (this.disabled) return;
        for (const fn of this.listeners.click || []) fn({ stopPropagation() {}, preventDefault() {}, target: this });
      },
    };
    return el;
  };
  const doc = {
    createElement: tag => makeEl(tag),
    getElementById: id => byId.get(id) || null,
  };
  const host = makeEl('main');
  const contentEl = makeEl('div');
  contentEl.className = 'content';
  host.append(contentEl);
  return { doc, host, contentEl };
}

function collectText(node, out = []) {
  if (node.textContent) out.push(node.textContent);
  for (const kid of node.children || []) collectText(kid, out);
  return out.join(' ');
}

test('#975：控制器已 stop 后，manualRetry 仍重新 start 并发起新探测，恢复后回原页', async () => {
  const { state, clock, calls, controller } = setup({ results: [...Array.from({ length: 5 }, netError), 'ok'] });
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);
  controller.stop();
  assert.equal(await controller.attempt(), false, 'stop 后普通 attempt 仍不探测');
  assert.equal(calls.probe, 5);

  assert.equal(await controller.manualRetry(), true, 'manualRetry 必须重新 start 并发起探测');
  assert.equal(calls.probe, 6);
  assert.equal(state.connection, 'online');
  assert.equal(state.unreachable, false);
  assert.equal(calls.resume, 1);
});

test('#975：探测在途挂住时，manualRetry({ force: true }) 与超时后的 manualRetry 均不复用旧 Promise 并发起新探测', async () => {
  const state = unlocked();
  const clock = fakeClock();
  let currentNow = 1000;
  let calls = 0;
  let resume = 0;
  let rejectHung;
  const abortedSignals = [];
  const controller = createReconnectController({
    state,
    now: () => currentNow,
    inFlightTimeoutMs: 8000,
    probe: async ({ signal } = {}) => {
      calls += 1;
      if (calls === 1) {
        signal?.addEventListener?.('abort', () => abortedSignals.push(1));
        return await new Promise((_, reject) => { rejectHung = reject; });
      }
      if (calls === 2) {
        signal?.addEventListener?.('abort', () => abortedSignals.push(2));
        return await new Promise(() => {});
      }
      state.connectSuccess();
      return {};
    },
    resumePage: () => { resume += 1; },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    heartbeatMs: 0,
  });
  state.unreachable = true;

  // 第 1 次探测挂住；立即 force 重试必须放弃旧 Promise 并发起第 2 次探测。
  const p1 = controller.attempt();
  assert.equal(calls, 1);
  const p2 = controller.manualRetry({ force: true });
  assert.equal(calls, 2, 'force: true 立即发起新探测而不复用在途挂住的 Promise');
  assert.deepEqual(abortedSignals, [1], '被取代的在途探测收到中止信号');

  // 第 2 次也挂住且超过 inFlightTimeoutMs；此时即使不传 force，manualRetry 也不复用超时的在途 Promise。
  currentNow += 8500;
  assert.equal(await controller.manualRetry(), true, '在途超时后 manualRetry 发起第 3 次探测并成功');
  assert.equal(calls, 3);
  assert.equal(state.connection, 'online');
  assert.equal(state.unreachable, false);
  assert.equal(resume, 1);

  // 旧挂起探测迟到报错不得把已恢复的 online 打回 error。
  rejectHung(netError());
  assert.equal(await p1, false);
  assert.equal(state.connection, 'online', '迟到的旧挂起探测不得污染新状态');
  void p2;
});

test('#975：非自动重试错误下 unreachable 边界（clearToken 清除；配置错误停自动重试但 manualRetry 仍可探测与恢复）', async () => {
  const invalidBase = new MobileShellError('INVALID_BASE', '控制台地址不是有效的网址');
  const { state, clock, calls, controller } = setup({
    results: [...Array.from({ length: 5 }, netError), invalidBase, 'ok'],
  });
  await controller.attempt();
  for (let i = 0; i < 4; i++) await clock.fire();
  assert.equal(state.unreachable, true);

  // 遇到非自动重试错误：不再排自动重试，保留失败原因，且 manualRetry 仍能真正探测并恢复。
  assert.equal(await controller.manualRetry({ force: true }), false);
  assert.deepEqual(clock.pending(), [], '非自动重试错误不排自动重试');
  assert.equal(controller.view().error, '控制台地址不是有效的网址');
  assert.equal(await controller.forceProbe(), true, '修复后手动重试恢复在线并回原页');
  assert.equal(state.unreachable, false);
  assert.equal(calls.resume, 1);

  // 解绑清凭证时 unreachable 必须一并清除，不残留到下次。
  state.unreachable = true;
  state.clearToken();
  assert.equal(state.unreachable, false);
});

test('#975：formatReconnectFailure 按本地 HH:MM:SS 格式化重试失败文案', () => {
  const sample = new Date(2026, 11, 13, 9, 5, 8);
  assert.equal(formatReconnectFailure('无法连接控制台', sample), '09:05:08 重试失败：无法连接控制台');
  assert.equal(formatReconnectFailure('', sample), '09:05:08 重试失败：连接失败，请重试');
});

test('#975：重连页交互——立即重试反馈与失败时间原因、切换控制台（调用 selectConsole）、失败就地提示与返回连不上页', async () => {
  const { doc, contentEl } = makeFakeDom();
  const state = unlocked();
  state.unreachable = true;
  state.retryAttempt = 5;
  state.connection = 'error';
  state.error = '无法连接控制台，请检查网络或地址';
  const clock = fakeClock();
  let resolveProbe;
  let mode = 'fail';
  let resumeCalls = 0;
  const controller = createReconnectController({
    state,
    probe: async () => {
      if (mode === 'pending') return await new Promise(r => { resolveProbe = r; });
      if (mode === 'fail') {
        const err = netError();
        state.connectFailure(err.message);
        throw err;
      }
      state.connectSuccess();
      return {};
    },
    resumePage: () => { resumeCalls += 1; },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    heartbeatMs: 0,
  });
  controller.stop(); // 即使已 stop，点击「立即重试」也必须真正探测

  const switched = [];
  let switchShouldFail = false;
  const consoles = [
    { origin: 'https://a.example.com', name: '公司', current: true },
    { origin: 'https://b.example.com', name: '家里', current: false },
  ];
  const panel = createReconnectPanel({
    doc,
    contentEl,
    reconnector: controller,
    state,
    now: () => new Date(2026, 11, 13, 11, 42, 8),
    loadSettingsPage: async () => ({ renderConsoleList }),
    listConsoles: () => consoles,
    currentConsole: () => 'https://a.example.com',
    canSwitchConsole: () => true,
    onSelectConsole: async origin => {
      switched.push(origin);
      if (switchShouldFail) throw new Error('安全存储暂时不可用');
    },
  });

  panel.sync({ showMain: true });
  assert.equal(panel.panelEl.hidden, false);
  assert.equal(contentEl.hidden, true);
  assert.equal(doc.getElementById('reconnect-now').textContent, '立即重试');
  assert.equal(doc.getElementById('reconnect-switch').textContent, '切换控制台');

  // 1) 点击「立即重试」：探测进行中显示「正在重试…」并禁用；失败后恢复按钮并显示 HH:MM:SS 重试失败：原因。
  mode = 'pending';
  const pendingClick = panel.retryNow();
  assert.equal(doc.getElementById('reconnect-now').disabled, true);
  assert.equal(doc.getElementById('reconnect-now').textContent, '正在重试…');
  assert.equal(doc.getElementById('reconnect-switch').disabled, false, '重试期间仍允许点「切换控制台」');
  resolveProbe(Promise.reject(netError()));
  await pendingClick;
  assert.equal(doc.getElementById('reconnect-now').disabled, false);
  assert.equal(doc.getElementById('reconnect-now').textContent, '立即重试');
  assert.equal(doc.getElementById('reconnect-retry-error').hidden, false);
  assert.equal(doc.getElementById('reconnect-retry-error').textContent, '11:42:08 重试失败：无法连接控制台，请检查网络或地址');

  // 2) 点击「切换控制台」：打开控制台列表，当前标注「当前 · 连不上」，点另一台调用 selectConsole。
  doc.getElementById('reconnect-switch').click();
  await new Promise(r => setImmediate(r));
  assert.equal(doc.getElementById('reconnect-switcher').hidden, false);
  assert.match(collectText(doc.getElementById('reconnect-console-list')), /公司.*当前 · 连不上/);
  const buttons = doc.getElementById('reconnect-console-list').querySelectorAll('[data-action="select-console"]');
  assert.equal(buttons.length, 2);

  // 切换失败时就地显示原因不崩页
  switchShouldFail = true;
  buttons[1].click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(switched, ['https://b.example.com']);
  assert.equal(doc.getElementById('reconnect-switch-error').textContent, '安全存储暂时不可用');

  // 点击「返回连不上页」回到重连页
  doc.getElementById('reconnect-switch-back').click();
  assert.equal(doc.getElementById('reconnect-switcher').hidden, true);
  assert.equal(doc.getElementById('reconnect-main').hidden, false);

  // 3) 顶部控制台指示器在不可达时也可打开同一切换列表，选中另一台成功调用 selectConsole
  panel.openSwitcher();
  await new Promise(r => setImmediate(r));
  assert.equal(doc.getElementById('reconnect-switcher').hidden, false);
  switchShouldFail = false;
  doc.getElementById('reconnect-console-list').querySelectorAll('[data-action="select-console"]')[1].click();
  await new Promise(r => setImmediate(r));
  assert.deepEqual(switched, ['https://b.example.com', 'https://b.example.com']);
  assert.equal(doc.getElementById('reconnect-switch-error').textContent, '');

  // 4) 立即重试成功：清错误、收切换页、回原页
  mode = 'ok';
  await panel.retryNow();
  panel.sync({ showMain: true });
  assert.equal(panel.panelEl.hidden, true);
  assert.equal(contentEl.hidden, false);
  assert.equal(doc.getElementById('reconnect-retry-error').hidden, true);
  assert.equal(resumeCalls, 1);
});

test('#975 浏览器：不可达时重连页显示立即重试失败原因，可经切换控制台或顶栏指示切到另一台控制台', { skip: browserSkip }, async t => {
  const makeServer = async label => {
    const root = mkdtempSync(path.join(tmpdir(), `mobile-reconnect-esc-${label}-`));
    const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
    const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
    const server = createConsoleServer({ hubUrl: hub.url, ownerKey: `secret-${label}`, host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] });
    const url = await listen(server);
    return { url, deviceAuth, dispose: async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); } };
  };
  const a = await makeServer('a');
  const b = await makeServer('b');
  let browser;
  t.after(async () => { if (browser) await browser.close(); await a.dispose(); await b.dispose(); });

  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, bypassCSP: true });
  let aDown = false;
  await context.route(`${a.url}/api/mobile/**`, route => (aDown ? route.abort('connectionrefused') : route.continue()));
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
  await context.addInitScript(() => {
    const k = key => `__esc_${key}`;
    window.AutoloopConsoleStorage = {
      async nativeGet({ key }) { return { value: sessionStorage.getItem(k(key)) }; },
      async nativeSet({ key, value }) { sessionStorage.setItem(k(key), value); return { ok: true }; },
      async nativeRemove({ key }) { sessionStorage.removeItem(k(key)); return { ok: true }; },
      async nativeSessionGet() { return { unlocked: sessionStorage.getItem('__esc_session') === '1' }; },
      async nativeSessionSet({ unlocked }) { sessionStorage.setItem('__esc_session', unlocked ? '1' : '0'); return { unlocked }; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
  });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install();
  await page.goto(`${a.url}/mobile/`);
  await page.locator('#base-url').fill(a.url);
  await page.locator('#bind-payload').fill(a.deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  // 绑定第二台控制台 B，再切回 A
  await page.locator('#open-settings').click();
  await page.locator('#settings-console [data-action="add-console"]').click();
  await page.locator('#base-url').fill(b.url);
  await page.locator('#bind-payload').fill(b.deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接') && !document.getElementById('app-main').hidden);
  await page.locator('#open-settings').click();
  await page.locator(`#settings-console [data-console-origin="${a.url}"] [data-action="select-console"]`).click();
  await page.waitForFunction(() => window.AutoloopConsoleBase === a.url && document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  // 断开 A，走完退避进入不可达重连页
  aDown = true;
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  for (const ms of [1000, 2000, 4000, 8000]) await page.clock.runFor(ms);
  await page.waitForFunction(() => !document.getElementById('reconnect-panel').hidden);

  // 点击立即重试失败显示时间与原因
  await page.locator('#reconnect-now').click();
  await page.waitForFunction(() => /^\d{2}:\d{2}:\d{2} 重试失败：/.test(document.getElementById('reconnect-retry-error')?.textContent || ''));

  // 顶部控制台指示器在不可达时也能打开切换列表，再返回连不上页
  await page.locator('#console-indicator').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-switcher').hidden);
  await page.locator('#reconnect-switch-back').click();
  await page.waitForFunction(() => document.getElementById('reconnect-switcher').hidden);

  // 点「切换控制台」切到 B
  await page.locator('#reconnect-switch').click();
  await page.waitForFunction(() => !document.getElementById('reconnect-switcher').hidden);
  await page.locator(`#reconnect-console-list [data-console-origin="${b.url}"] [data-action="select-console"]`).click();
  await page.waitForFunction(origin => window.AutoloopConsoleBase === origin && document.getElementById('reconnect-panel').hidden, b.url);
  assert.deepEqual(errors, []);
});
