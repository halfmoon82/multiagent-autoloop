import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// App 会话列表刷新回归（2026-12-03 主人真机：会话页下拉不更新，网页端关掉的会话还在、新建的不出现，只能杀 App）。
// 根因：会话页进入「新建」等子视图时 pushView 登记页面栈，提交成功后只 showView('list') 不出栈，
// 栈深度残留为 1，壳的下拉手势在 stack.depth > 0 时一律不武装——此后在列表下拉永远不刷新，直到切 Tab/杀 App。
// 同类泄漏：详情页里再打开会话（通知点开）重复 push，返回只出栈一次。另：回前台只刷新详情，列表不重取。
// 本文件覆盖：列表里有会话被关闭、新增会话两种情况，真浏览器 TouchEvent 下拉 + 回前台。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Chromium，跳过浏览器回归'; }
})();

async function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'session-list-refresh-'));
  const project = path.join(root, 'proj');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const now = () => new Date().toISOString();
  const mk = (id, prompt) => ({ id, kind: 'scheduling', project, cwd: project, status: 'idle', prompt, createdAt: now(), updatedAt: now(), messages: [], queue: [] });
  // 网页端与 App 共用同一份活跃会话表：测试直接改它模拟「网页端关闭/新建」。
  const live = { sessions: [mk('sess-a', '会话甲'), mk('sess-b', '会话乙')], mk };
  const sessions = {
    async list() { return live.sessions.map(item => ({ ...item })); },
    async listArchived() { return []; },
    async start({ prompt, project: p }) { const record = { ...mk('sess-app', prompt), project: p }; live.sessions.push(record); return { ...record }; },
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root] }, sessions);
  const url = await listen(server);
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    await close(server); await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__hidden ? 'hidden' : 'visible') });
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
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-b"]'), null, { timeout: 15000 });
  return { page, live, errors };
}

const listIds = page => page.evaluate(() => [...document.querySelectorAll('#page-sessions .sessions-items .sessions-item')].map(el => el.dataset.sessionId));

// 真机手势：手指落在会话行上、从顶部匀速下拉越过阈值后松手（真实 TouchEvent，非 PointerEvent）。
async function pullToRefresh(page) {
  await page.evaluate(async () => {
    const surface = document.querySelector('.content');
    surface.scrollTop = 0;
    const target = document.querySelector('#page-sessions .sessions-item') || surface;
    const fire = (type, y) => {
      const touch = new Touch({ identifier: 11, target, clientX: 180, clientY: y });
      const ending = type === 'touchend';
      target.dispatchEvent(new TouchEvent(type, { bubbles: true, cancelable: true, touches: ending ? [] : [touch], targetTouches: ending ? [] : [touch], changedTouches: [touch] }));
    };
    const pause = () => new Promise(resolve => setTimeout(resolve, 80));
    fire('touchstart', 300); await pause();
    fire('touchmove', 370); await pause();
    fire('touchmove', 460); await pause();
    fire('touchend', 460);
  });
}

async function waitList(page, expected, message) {
  try {
    await page.waitForFunction(ids => {
      const now = [...document.querySelectorAll('#page-sessions .sessions-items .sessions-item')].map(el => el.dataset.sessionId);
      return now.length === ids.length && ids.every(id => now.includes(id));
    }, expected, { timeout: 5000 });
  } catch { /* 落到下面的断言给出实际列表 */ }
  assert.deepEqual((await listIds(page)).sort(), [...expected].sort(), message);
}

test('浏览器：App 内新建会话后，下拉刷新仍生效——网页端关闭的会话消失、新建的会话出现', { skip: browserSkip, timeout: 90000 }, async t => {
  const { page, live, errors } = await setup(t);

  // App 内新建一条会话（进入「新建」子视图 → 提交 → 回列表）。
  await page.evaluate(() => document.querySelector('#page-sessions .sessions-new-btn').click());
  await page.locator('#page-sessions .sessions-new-prompt').fill('App 里新建的会话');
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-new-submit')?.disabled === false, null, { timeout: 8000 });
  await page.evaluate(() => document.querySelector('#page-sessions .sessions-new-submit').click());
  await waitList(page, ['sess-a', 'sess-b', 'sess-app'], '新建后回到列表并出现新会话');
  assert.equal(await page.evaluate(() => window.AutoloopNav.depth()), 0, '回到列表后页面栈必须清空，否则下拉手势被永久禁用');

  // 网页端：关闭 sess-b，新建 sess-web。App 在线下拉一次即一致。
  live.sessions = live.sessions.filter(item => item.id !== 'sess-b');
  live.sessions.push(live.mk('sess-web', '网页端新建'));
  await pullToRefresh(page);
  await waitList(page, ['sess-a', 'sess-app', 'sess-web'], '下拉后已关闭的会话消失、新建的会话出现');
  assert.deepEqual(errors, []);
});

test('浏览器：详情页里再次打开会话后返回列表，栈不残留，下拉仍刷新', { skip: browserSkip, timeout: 90000 }, async t => {
  const { page, live, errors } = await setup(t);
  await page.evaluate(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-a"]').click());
  await page.waitForFunction(() => !document.querySelector('#page-sessions [data-view="detail"]')?.hidden);
  // 通知点开另一条会话：详情页内再次 openSession。
  await page.evaluate(() => {
    window.AutoloopPendingSession = 'sess-b';
    window.dispatchEvent(new CustomEvent('autoloop:open-session', { detail: { sessionId: 'sess-b' } }));
  });
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-detail-title')?.textContent === '会话乙', null, { timeout: 5000 });
  await page.evaluate(() => document.querySelector('#page-sessions [data-view="detail"] .sessions-back').click());
  await page.waitForFunction(() => !document.querySelector('#page-sessions [data-view="list"]')?.hidden);
  assert.equal(await page.evaluate(() => window.AutoloopNav.depth()), 0, '返回列表后页面栈必须清空');

  live.sessions = [live.mk('sess-b', '会话乙'), live.mk('sess-web', '网页端新建')];
  await pullToRefresh(page);
  await waitList(page, ['sess-b', 'sess-web'], '下拉后列表与网页端一致');
  assert.deepEqual(errors, []);
});

test('浏览器：停在会话列表时回前台自动重取列表', { skip: browserSkip, timeout: 90000 }, async t => {
  const { page, live, errors } = await setup(t);
  await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  live.sessions = [live.mk('sess-a', '会话甲'), live.mk('sess-web', '网页端新建')];
  await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await waitList(page, ['sess-a', 'sess-web'], '回前台后列表与网页端一致（关闭的消失、新建的出现）');
  assert.deepEqual(errors, []);
});
