// 网页「添加附件」回归：系统文件选择器开着的期间页面定时刷新会重建会话卡片，
// 原来的隐藏 <input type=file> 被换掉，用户点「打开」后选择结果落到已脱离页面的旧控件上，附件不出现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

async function open(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-attach-'));
  const repo = path.join(root, 'alpha'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  let tick = 0;
  const record = () => ({
    id: 'w1', sessionId: 'a', kind: 'scheduling', agent: 'Codex ACP', status: 'idle', statusText: '待命', prompt: 'x',
    messages: [{ role: 'user', text: '继续', at: '2026-12-05T00:00:00Z' }], liveText: '', busy: false, queue: [], queued: [], queuedCount: 0,
    createdAt: '2026-12-05T00:00:00Z', updatedAt: `2026-12-05T00:00:${String(++tick % 60).padStart(2, '0')}Z`, // 每次轮询数据都有变化，强制卡片重建
  });
  const sent = [];
  const sessions = {
    async list() { return [{ ...record(), cwd: repo, project: repo }]; },
    async listArchived() { return []; },
    async send(id, text, options) { sent.push({ text, attachments: options?.attachments || [] }); return record(); },
    dispose() {},
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'web-attach-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1300, height: 900 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator('form[data-action="session-message"][data-id="w1"]').waitFor();
  return { page, sent, errors };
}

const chips = page => page.locator('.session-attachment-chip').allInnerTexts();

test('文件选择器开着期间页面刷新了卡片，选完文件后附件仍出现并能随消息发送', { skip: browserSkip }, async t => {
  const { page, sent, errors } = await open(t);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '添加附件', exact: true }).click()]);
  await page.waitForTimeout(4500); // 超过两个轮询周期，卡片已被重建
  await chooser.setFiles([{ name: 'late.txt', mimeType: 'text/plain', buffer: Buffer.from('hi') }]);
  await page.waitForFunction(() => document.querySelectorAll('.session-attachment-chip').length === 1, null, { timeout: 5000 });
  assert.match((await chips(page))[0], /late\.txt/);
  await page.locator('form[data-action="session-message"] textarea[name="message"]').fill('看附件');
  await page.locator('form[data-action="session-message"] button[type="submit"]').click();
  await page.waitForFunction(() => true);
  await page.waitForTimeout(800);
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].attachments.map(item => item.name), ['late.txt']);
  assert.deepEqual(errors, []);
});

test('连续两次添加（第二次对话框同样开了一阵）两个附件都在', { skip: browserSkip }, async t => {
  const { page } = await open(t);
  for (const name of ['a.txt', 'b.txt']) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '添加附件', exact: true }).click()]);
    await page.waitForTimeout(3000);
    await chooser.setFiles([{ name, mimeType: 'text/plain', buffer: Buffer.from('x') }]);
    await page.waitForTimeout(500);
  }
  const names = await chips(page);
  assert.equal(names.length, 2);
  assert.match(names.join(' '), /a\.txt/);
  assert.match(names.join(' '), /b\.txt/);
});

test('反复点击「添加附件」只复用一个常驻文件控件，不会越攒越多；accept 与卡片里的一致', { skip: browserSkip }, async t => {
  const { page } = await open(t);
  const cardAccept = await page.locator('form[data-action="session-message"] input.session-attachment-input').getAttribute('accept');
  for (let i = 0; i < 3; i += 1) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '添加附件', exact: true }).click()]);
    await chooser.setFiles([]);
  }
  assert.equal(await page.locator('body > input.session-attachment-input').count(), 1);
  assert.equal(await page.locator('#session-attachment-picker').getAttribute('accept'), cardAccept);
  assert.equal(await page.locator('#session-attachment-picker').getAttribute('multiple'), '');
});
