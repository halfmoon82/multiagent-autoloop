import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// App 会话列表断网韧性（2026-12-09 主人：隧道抖动时会话列表消失、要手动重试，要求自动恢复）。
// 覆盖两条真浏览器路径：
// ①读取失败时保留旧列表，连续失败满约 15 秒才挂横幅如实提示，网络恢复后自动重试补出新数据（全程无手动操作）；
// ②冷启动赶上断网：先显示本地缓存的上次列表，不当场空白。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
  const root = mkdtempSync(path.join(tmpdir(), 'session-offline-'));
  const project = path.join(root, 'proj');
  mkdirSync(project);
  execFileSync('git', ['init', '-q', project]);
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const now = () => new Date().toISOString();
  const mk = (id, prompt) => ({ id, kind: 'scheduling', project, cwd: project, status: 'idle', prompt, createdAt: now(), updatedAt: now(), messages: [], queue: [] });
  const live = { sessions: [mk('sess-a', '会话甲'), mk('sess-b', '会话乙')], mk };
  const sessions = {
    async list() { return live.sessions.map(item => ({ ...item })); },
    async listArchived() { return []; },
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
    // localStorage 背书：page.goto 重载后令牌仍在（内存变量会被 init 脚本重置，模拟不了冷启动）。
    window.AutoloopSecureStorage = {
      async get() { return localStorage.getItem('__test_secure_token'); },
      async set(v) { localStorage.setItem('__test_secure_token', v); },
      async remove() { localStorage.removeItem('__test_secure_token'); },
    };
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
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-b"]'), null, { timeout: 15000 });
  return { page, live, errors, url };
}

const listIds = page => page.evaluate(() => [...document.querySelectorAll('#page-sessions .sessions-items .sessions-item')].map(el => el.dataset.sessionId));
const bannerText = page => page.evaluate(() => document.querySelector('#page-sessions .sessions-banner-text')?.textContent || '');
const bannerHidden = page => page.evaluate(() => document.querySelector('#page-sessions .sessions-banner')?.hidden !== false);

async function blockSessions(page) {
  await page.route('**/api/mobile/api/sessions**', route => route.abort('internetdisconnected'));
}
async function unblockSessions(page) {
  await page.unroute('**/api/mobile/api/sessions**');
}

test('浏览器：读取失败保留旧列表并自动重试恢复，全程无需手动操作', { skip: browserSkip, timeout: 90000 }, async t => {
  const { page, live, errors } = await setup(t);
  assert.deepEqual((await listIds(page)).sort(), ['sess-a', 'sess-b']);

  await blockSessions(page);
  // 主人下拉触发一次刷新：请求失败，但旧列表必须原地保留，横幅如实提示自动重试。
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'sessions', source: 'manual' } })));
  // 离线计时统一（PRD R1）：不足约 15 秒只静默重试，旧列表照常显示、不出横幅。
  await page.waitForTimeout(4000);
  assert.equal(await bannerHidden(page), true, '不足 15 秒不出连接横幅');
  assert.deepEqual((await listIds(page)).sort(), ['sess-a', 'sess-b']);
  await page.waitForFunction(() => (document.querySelector('#page-sessions .sessions-banner-text')?.textContent || '').includes('自动重试'), null, { timeout: 20000 });
  assert.deepEqual((await listIds(page)).sort(), ['sess-a', 'sess-b'], '读取失败时旧列表不得消失');
  assert.match(await bannerText(page), /连接中断|读取失败/);

  // 网络恢复 + 服务端多了新会话：等自动重试（3s 退避）自己补出新数据，不做任何手动操作。
  live.sessions.push(live.mk('sess-c', '恢复后新会话'));
  await unblockSessions(page);
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-c"]'), null, { timeout: 20000 });
  assert.deepEqual((await listIds(page)).sort(), ['sess-a', 'sess-b', 'sess-c'], '自动重试必须把新数据补上');
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-banner')?.hidden === true, null, { timeout: 8000 });
  assert.equal(await bannerHidden(page), true, '恢复后连接横幅必须收起');
  assert.deepEqual(errors, []);
});

test('鸿蒙离线计时统一：路由离线与重试失败都走约 15 秒宽限，不再直接置离线弹横幅', () => {
  const src = readFileSync(new URL('../harmony/entry/src/main/ets/EntryAbility.ets', import.meta.url), 'utf8');
  assert.match(src, /const offlineGraceMs: number = 15000;/);
  assert.match(src, /ev\.state === 'offline'\) markOfflineAfterGrace\(/, '路由离线必须先进宽限计时');
  assert.match(src, /else markOfflineAfterGrace\(consoleId,/, '重试失败同样走宽限计时');
  assert.equal((src.match(/setTabOffline\(/g) || []).length, 2, '只有宽限到期两处可以置标签离线');
});

test('浏览器：冷启动赶上断网，先显示本地缓存的上次列表，恢复后自动刷新', { skip: browserSkip, timeout: 90000 }, async t => {
  const { page, live, errors, url } = await setup(t);
  // 第一次成功加载已写缓存；杀掉页面模拟冷启动，且隧道正好断着。
  await blockSessions(page);
  await page.goto(`${url}/mobile/`);
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.evaluate(() => window.AutoloopNav.selectTab('sessions'));
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-a"]'), null, { timeout: 10000 });
  assert.deepEqual((await listIds(page)).sort(), ['sess-a', 'sess-b'], '冷启动断网时显示缓存的上次列表，不是空白');
  assert.equal(await bannerHidden(page), true, '冷启动断网不足 15 秒不出连接横幅');
  await page.waitForFunction(() => (document.querySelector('#page-sessions .sessions-banner-text')?.textContent || '').match(/上次的列表|自动重试/), null, { timeout: 20000 });

  // 恢复后自动重试补出新数据。
  live.sessions.push(live.mk('sess-c', '恢复后新会话'));
  await unblockSessions(page);
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-c"]'), null, { timeout: 20000 });
  assert.deepEqual(errors, []);
});
