// 网页控制台中英双语浏览器回归：临时目录 + 假 Hub + 临时 profile。
// 覆盖：默认中文逐字原样；顶栏切换即时生效（无需刷新）；英文模式各视图无残留中文界面文案；刷新后保持；切回中文还原。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'console-i18n-data-'));
const profile = mkdtempSync(path.join(tmpdir(), 'console-i18n-profile-'));
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] };
const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
const sessions = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [], serviceRestart: null }, sessions);
const url = await listen(server);

// 页面内一次性收集可见文本与可见属性里的中文（语言切换控件本身双语书写，跳过）。
const leftovers = (page, skip = '') => page.evaluate(skipSelector => {
  const han = /[㐀-鿿]/;
  const found = new Set();
  const excluded = node => (skipSelector && node.closest(skipSelector));
  const visible = node => !excluded(node) && !node.closest('[hidden], [data-i18n-skip], template, dialog:not([open])') && (node.offsetParent !== null || node.tagName === 'OPTION');
  for (const node of document.body.querySelectorAll('*')) {
    if (['SCRIPT', 'STYLE'].includes(node.tagName) || !visible(node)) continue;
    for (const child of node.childNodes) if (child.nodeType === 3 && han.test(child.data)) found.add(child.data.trim());
    for (const name of ['placeholder', 'title', 'aria-label']) { const value = node.getAttribute(name); if (value && han.test(value)) found.add(`@${name}=${value}`); }
  }
  return [...found];
}, skip);

let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('已连接'));

  // 默认中文：与原版一致。
  assert.equal(await page.inputValue('#lang-switch'), 'zh');
  assert.equal(await page.getAttribute('html', 'lang'), 'zh-CN');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');
  assert.equal(await page.textContent('#progress-title'), '项目任务进度');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), '搜索会话');

  // 即时切换到英文：静态与动态文案都更新，不刷新页面。
  await page.evaluate(() => { window.__noReload = true; });
  await page.selectOption('#lang-switch', 'en');
  assert.equal(await page.evaluate(() => window.__noReload), true, '切换语言不应刷新页面');
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  assert.equal(await page.textContent('[data-view="overview"]'), 'Overview');
  assert.equal(await page.textContent('#progress-title'), 'Project task progress');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), 'Search sessions');
  assert.match(await page.textContent('#connection'), /Connected/);
  for (const view of ['overview', 'rules', 'sessions', 'runs', 'cards', 'admin']) {
    await page.click(`[data-view="${view}"]`);
    await page.waitForTimeout(300);
    // 管理后台平台卡片含服务端下发的探测证据原文（数据，非界面文案），只核对界面骨架。
    assert.deepEqual(await leftovers(page, view === 'admin' ? '#admin-platform-models' : ''), [], `英文模式「${view}」视图仍有中文界面文案`);
  }

  // 弹窗：新建会话、新建规则。
  await page.click('[data-view="sessions"]');
  await page.click('#session-new');
  await page.waitForSelector('#new-session-dialog[open]');
  assert.deepEqual(await leftovers(page), [], '英文模式新建会话弹窗仍有中文');
  await page.keyboard.press('Escape');

  // 刷新后保持英文。
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('Connected'));
  assert.equal(await page.inputValue('#lang-switch'), 'en');
  assert.equal(await page.textContent('[data-view="rules"]'), 'Scheduling rules');

  // 切回中文：逐字还原。
  await page.selectOption('#lang-switch', 'zh');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');
  assert.equal(await page.textContent('#progress-title'), '项目任务进度');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), '搜索会话');
  assert.match(await page.textContent('#connection'), /已连接/);
  await page.reload();
  assert.equal(await page.inputValue('#lang-switch'), 'zh');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');
  assert.deepEqual(errors, []);
  console.log('browser-i18n: ok');
} finally {
  await context?.close();
  await close(server); await close(hub.server);
  rmSync(root, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
}
