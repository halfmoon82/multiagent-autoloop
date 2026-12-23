import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// 会话详情「键盘 + 排队消息 + 立即引导」滚动卡死回归（2026-12-05 主人真机实证）：
// 键盘上弹时上拉到顶部队列面板点「立即引导」后——①上半区拉不回去（会话标题/产物不可达）
// ②关键盘后输入栏下方悬空。真实 Chromium + 视口缩放模拟 adjustResize 键盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

async function openDetail(t, sessionState) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-steer-scroll-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root], rulesFile });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: structuredClone(sessionState.sessions) } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.route('**/api/mobile/sessions/s1/queue/q1/steer', route => {
    sessionState.sessions[0] = { ...sessionState.sessions[0], queue: [] };
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().waitFor({ state: 'visible' });
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-composer-input').waitFor({ state: 'visible' });
  return { page, pageErrors };
}

const measure = page => page.evaluate(() => {
  const scroller = document.querySelector('.content');
  const composer = document.querySelector('.sessions-composer').getBoundingClientRect();
  const hero = document.querySelector('.sessions-detail-hero')?.getBoundingClientRect();
  const view = document.querySelector('.sessions-view[data-view="detail"]');
  return {
    viewport: window.innerHeight,
    scrollTop: Math.round(scroller.scrollTop),
    overflow: Math.round(scroller.scrollHeight - scroller.clientHeight),
    composerBottom: Math.round(composer.bottom),
    heroTop: hero ? Math.round(hero.top) : null,
    viewHeight: view ? Math.round(view.getBoundingClientRect().height) : null,
    viewInlineHeight: view?.style.height || '',
  };
});

test('浏览器：键盘上弹时点「立即引导」，关键盘后输入栏不悬空、顶部标题可回、外滚动归零', { skip: browserSkip }, async t => {
  const sessionState = { sessions: [{
    id: 's1', title: '键盘引导测试会话', project: '/work/p', status: 'running', busy: true, kind: 'normal',
    queue: [{ id: 'q1', text: '排队消息一' }],
    messages: Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', text: `第 ${i} 条消息撑满消息窗`, at: '' })),
  }] };
  const { page, pageErrors } = await openDetail(t, sessionState);

  // 键盘上弹（adjustResize：窗口整体变矮）+ 聚焦输入框。
  await page.locator('.sessions-composer-input').click();
  await page.setViewportSize({ width: 390, height: 460 });
  await page.waitForTimeout(500); // 等 fitDetail/refitAfterKeyboard 的 0/120/350ms 链
  const withKeyboard = await measure(page);
  assert.ok(withKeyboard.composerBottom <= withKeyboard.viewport + 1, `键盘上弹时输入栏在视口内：${withKeyboard.composerBottom}/${withKeyboard.viewport}`);

  // 上拉到顶部队列面板，点「立即引导」。
  await page.locator('.sessions-queue-toggle').click();
  await page.locator('.sessions-queue-steer-first').click();
  await page.waitForFunction(() => document.querySelector('.sessions-queue-head strong')?.textContent?.includes('排队消息 · 0'));

  // 关键盘（视口恢复），等 refit 链跑完。
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForTimeout(700);
  const restored = await measure(page);
  assert.equal(restored.scrollTop, 0, `外滚动容器应回到顶部：${JSON.stringify(restored)}`);
  assert.ok(restored.heroTop !== null && restored.heroTop >= 0 && restored.heroTop < restored.viewport, `会话标题应可见：${JSON.stringify(restored)}`);
  assert.ok(restored.composerBottom >= restored.viewport - 120, `关键盘后输入栏贴底不悬空：${JSON.stringify(restored)}`);
  assert.ok(restored.composerBottom <= restored.viewport + 1, `输入栏不越出视口：${JSON.stringify(restored)}`);
  assert.deepEqual(pageErrors, []);
});
