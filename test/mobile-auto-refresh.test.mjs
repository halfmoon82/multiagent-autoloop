import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// App 定时自动刷新（与网页控制台双端一致）：
// 此前 App 只有会话详情页轮询，总览/DAG/会话列表/待办等取到一次就停住，连接态不变就永远不更新
// （2026-12-03 主人真机：DAG 一小时 0%，只有切换控制台重取才变 30%）。
// 本文件覆盖：调度器（只刷新当前 Tab、各 Tab 间隔、可见/在线/输入/在途闸）与源码接线（下拉只管当前 Tab）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AUTO_REFRESH_MS, TAB_REFRESH_EVENT, createAutoRefresher } from '../mobile/app/www/shell.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(REPO, rel), 'utf8');

function harness(overrides = {}) {
  const env = { tab: 'core', active: true, visible: true, typing: false, t: 0, fired: [], pending: [] };
  let tickFn = null;
  const refresher = createAutoRefresher({
    getTab: () => env.tab,
    isActive: () => env.active,
    isVisible: () => env.visible,
    isTyping: () => env.typing,
    now: () => env.t,
    setTimer: fn => { tickFn = fn; return 1; },
    clearTimer: () => { tickFn = null; },
    dispatch: detail => {
      env.fired.push(detail.tab);
      const p = env.pending.shift();
      if (p) detail.track(p);
    },
    ...overrides,
  });
  const advance = ms => { env.t += ms; tickFn?.(); };
  return { env, refresher, advance };
}

test('间隔口径：总览/DAG/待办/规则/轮次 10 秒，会话列表 5 秒，产物页不定时刷新', () => {
  for (const tab of ['core', 'dag', 'todos', 'rules', 'rounds']) assert.equal(AUTO_REFRESH_MS[tab], 10000, tab);
  assert.equal(AUTO_REFRESH_MS.sessions, 5000);
  assert.equal(AUTO_REFRESH_MS.artifacts, undefined);
  assert.equal(TAB_REFRESH_EVENT, 'autoloop:tab-refresh');
});

test('只刷新当前 Tab：到间隔才触发，派发的是当前 Tab', () => {
  const { env, refresher, advance } = harness();
  refresher.start();
  advance(9000);
  assert.deepEqual(env.fired, [], '未到 10 秒不触发');
  advance(1000);
  assert.deepEqual(env.fired, ['core']);
  env.tab = 'sessions';
  advance(1000);
  advance(4000);
  assert.deepEqual(env.fired, ['core', 'sessions'], '切到会话后按 5 秒间隔只刷新会话');
});

test('跳过条件：页面隐藏、不可展示/断线、正在输入、无间隔的 Tab 都不派发', () => {
  const { env, refresher, advance } = harness();
  refresher.start();
  env.visible = false; advance(30000);
  env.visible = true; env.active = false; advance(30000);
  env.active = true; env.typing = true; advance(30000);
  env.typing = false; env.tab = 'artifacts'; advance(30000);
  assert.deepEqual(env.fired, []);
});

test('在途闸：上一拍没回来不发下一拍，回来后恢复；挂死超过 staleMs 可接管', () => {
  let resolveFirst;
  const { env, refresher, advance } = harness();
  env.pending.push(new Promise(resolve => { resolveFirst = resolve; }));
  refresher.start();
  advance(10000);
  assert.equal(env.fired.length, 1);
  advance(10000);
  assert.equal(env.fired.length, 1, '上一拍未回来，不叠加请求');
  advance(5000);
  assert.equal(env.fired.length, 2, '挂死超过 staleMs 后允许接管');
  resolveFirst();
});

test('在途闸：请求落定后下一个间隔照常触发', async () => {
  const { env, refresher, advance } = harness();
  env.pending.push(Promise.resolve());
  refresher.start();
  advance(10000);
  await new Promise(resolve => setTimeout(resolve, 5));
  advance(10000);
  assert.equal(env.fired.length, 2);
});

test('nudge（回前台）：清空计时，下一拍立即刷新当前 Tab；stop 后不再触发', () => {
  const { env, refresher, advance } = harness();
  refresher.start();
  advance(3000);
  refresher.nudge();
  advance(1000);
  assert.deepEqual(env.fired, ['core']);
  refresher.stop();
  advance(60000);
  assert.deepEqual(env.fired, ['core']);
});

test('接线（静态）：壳启动定时器；下拉只派发当前 Tab 事件，不再广播 online 让所有页重载', () => {
  const app = read('mobile/app/www/app.mjs');
  assert.match(app, /createAutoRefresher\(/);
  assert.match(app, /autoRefresher\.start\(\)/);
  const pull = app.slice(app.indexOf('const refreshActiveTab'), app.indexOf('const pull = createPullRefreshGesture'));
  assert.ok(pull.includes('TAB_REFRESH_EVENT'), '下拉派发当前 Tab 刷新事件');
  assert.ok(!pull.includes("new Event('online')"), '下拉不得再广播 online');
  assert.match(pull, /source: 'pull'/);
});

test('接线（静态）：各页只响应自己的 Tab；会话页自动刷新只在列表视图', () => {
  const core = read('mobile/app/www/pages/core.mjs');
  assert.match(core, /autoloop:tab-refresh/);
  assert.match(core, /\['core', 'rules', 'rounds', 'todos'\]/);
  const dag = read('mobile/app/www/pages/dag.mjs');
  assert.match(dag, /autoloop:tab-refresh/);
  assert.match(dag, /tab !== 'dag'/);
  const sessions = read('mobile/app/www/pages/sessions.mjs');
  assert.match(sessions, /autoloop:tab-refresh/);
  assert.match(sessions, /tab !== 'sessions'/);
  assert.match(sessions, /state\.view === 'list'/);
});

// ---- 真浏览器：不下拉数据自己更新；下拉只刷新当前 Tab ----
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Chromium，跳过浏览器回归'; }
})();

test('浏览器：会话列表停在原地时，网页端新建的会话在自动刷新间隔内自己出现；定时只打当前 Tab 的接口', { skip: browserSkip, timeout: 90000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'auto-refresh-'));
  const project = path.join(root, 'proj');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const stamp = () => new Date().toISOString();
  const mk = (id, prompt) => ({ id, kind: 'scheduling', project, cwd: project, status: 'idle', prompt, createdAt: stamp(), updatedAt: stamp(), messages: [], queue: [] });
  const live = { sessions: [mk('sess-a', '会话甲')] };
  const sessions = { async list() { return live.sessions.map(item => ({ ...item })); }, async listArchived() { return []; }, async start() { return mk('x', 'x'); } };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] }, sessions);
  const url = await listen(server);
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true })).newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const apiHits = [];
  page.on('request', req => { const m = /\/api\/mobile\/api\/([^/?]+)/.exec(req.url()); if (m) apiHits.push(m[1]); });
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  const qr = deviceAuth.createBinding();
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, qr.qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-a"]'), null, { timeout: 15000 });

  // 网页端新建一条会话；App 不做任何操作，只等定时刷新（会话列表 5 秒）。
  live.sessions.push(mk('sess-web', '网页端新建'));
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-web"]'), null, { timeout: 15000 });

  // 左滑展开「关闭」后等过一个自动刷新周期：该行不得被重建（否则展开态/二次确认丢失，第二次点击会误开会话）。
  await page.evaluate(() => {
    const row = document.querySelector('#page-sessions [data-swipe-row="sess-a"]');
    row.dataset.probe = 'kept';
    row.classList.add('open');
    row.querySelector('.sessions-close-action').dataset.confirm = '1';
  });
  await page.waitForTimeout(6500);
  assert.equal(await page.evaluate(() => document.querySelector('#page-sessions [data-swipe-row="sess-a"]')?.dataset.probe), 'kept', '二次确认态期间自动刷新不得重建列表');
  await page.evaluate(() => { document.querySelector('#page-sessions .sessions-close-action[data-confirm="1"]').dataset.confirm = '0'; });
  live.sessions.push(mk('sess-web2', '确认态结束后出现'));
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-web2"]'), null, { timeout: 15000 });

  // 当前在会话 Tab：定时期间不应去取 dag-runs（只刷新当前 Tab）。
  const before = apiHits.filter(key => key === 'dag-runs').length;
  await page.waitForTimeout(6500);
  assert.equal(apiHits.filter(key => key === 'dag-runs').length, before, '会话 Tab 的定时刷新不得去取 DAG 数据');
  assert.deepEqual(errors, []);
});

test('接线（静态）：会话列表自动刷新遇左滑展开/二次确认/手势进行中让路；项目筛选器下拉也刷新；DAG 自动刷新不闪横幅', () => {
  const sessions = read('mobile/app/www/pages/sessions.mjs');
  assert.match(sessions, /detail\.source === 'auto' && listInteractionBusy\(\)/);
  assert.match(sessions, /activeRowGestures/);
  const filter = read('mobile/app/www/pages/project-filter.mjs');
  assert.match(filter, /autoloop:tab-refresh/);
  assert.match(filter, /detail\.source !== 'pull'/);
  const dag = read('mobile/app/www/pages/dag.mjs');
  assert.match(dag, /if \(!quiet\) banner\.hidden = true/);
});
