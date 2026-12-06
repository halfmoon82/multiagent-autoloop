// 新建会话弹窗附件浏览器回归：真实 Chromium。
// 验证：弹窗有「添加附件」；选文件出芯片、可移除；超 5MB 只跳过该文件；创建时附件随首轮交给会话管理器；
// 同项目冲突选「继续旧会话」时附件移到旧会话输入框、不发送。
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

async function open(t, { existing = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-newsession-attach-'));
  const repo = path.join(root, 'alpha'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const starts = []; const sent = [];
  const old = { id: 'old1', sessionId: 'acp-old1', kind: 'normal', agent: 'Codex ACP', status: 'idle', statusText: '待命', prompt: '旧', cwd: repo, project: repo,
    messages: [{ role: 'user', text: '旧', at: '2026-12-05T00:00:00Z' }], liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z' };
  const sessions = {
    async list() { return existing ? [structuredClone(old)] : []; },
    async listArchived() { return []; },
    async start(input) { starts.push(input); return { id: 'n1', kind: input.kind, project: input.project, status: 'idle' }; },
    async send(id, text) { sent.push(text); return structuredClone(old); },
    dispose() {},
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'web-newsession-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 900 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator('#session-new').click();
  await page.locator('#new-session-dialog[open]').waitFor();
  return { page, errors, starts, sent };
}

const pick = async (page, files) => {
  const chooser = page.waitForEvent('filechooser');
  await page.locator('#new-session-dialog button[data-action="session-attach"]').click();
  await (await chooser).setFiles(files);
};

test('新建会话弹窗：添加/移除附件，超 5MB 只跳过该文件，创建时附件随首轮发出', { skip: browserSkip }, async t => {
  const { page, errors, starts } = await open(t);
  await pick(page, [
    { name: '需求.md', mimeType: 'text/markdown', buffer: Buffer.from('首轮附件') },
    { name: '截图.png', mimeType: 'image/png', buffer: Buffer.from([1, 2, 3]) },
    { name: '录屏.mov', mimeType: 'video/quicktime', buffer: Buffer.alloc(5 * 1024 * 1024 + 1) },
  ]);
  const chips = page.locator('#new-session-attachments .session-attachment-chip');
  await chips.nth(1).waitFor();
  assert.equal(await chips.count(), 2, '超 5MB 的文件不应加入');
  await chips.nth(1).locator('button[data-action="session-attachment-remove"]').click();
  assert.equal(await chips.count(), 1);
  await page.locator('#new-session-project').selectOption({ index: 1 });
  await page.locator('#new-session-request').fill('按这个做');
  await page.locator('#create-session').click();
  await page.waitForFunction(() => !document.querySelector('#new-session-dialog')?.open);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].prompt, '按这个做');
  assert.deepEqual(starts[0].attachments.map(item => [item.name, Buffer.from(item.dataBase64, 'base64').toString()]), [['需求.md', '首轮附件']]);
  // 再开弹窗：附件已清空。
  await page.locator('#session-new').click();
  await page.locator('#new-session-dialog[open]').waitFor();
  assert.equal(await chips.count(), 0);
  assert.deepEqual(errors, []);
});

test('新建会话冲突选「继续旧会话」：附件移到旧会话输入框，不自动发送', { skip: browserSkip }, async t => {
  const { page, errors, starts, sent } = await open(t, { existing: true });
  await pick(page, [{ name: '需求.md', mimeType: 'text/markdown', buffer: Buffer.from('x') }]);
  await page.locator('#new-session-attachments .session-attachment-chip').first().waitFor();
  await page.locator('#new-session-project').selectOption({ index: 1 });
  await page.locator('#new-session-request').fill('接着做');
  await page.locator('#create-session').click();
  await page.locator('#new-session-conflict:not([hidden])').waitFor();
  await page.locator('#conflict-continue').click();
  await page.locator('.session-card[data-session="old1"] .session-attachments .session-attachment-chip').first().waitFor();
  assert.match(await page.locator('form[data-action="session-message"][data-id="old1"] [name="message"]').inputValue(), /接着做/);
  assert.equal(starts.length, 0);
  assert.equal(sent.length, 0);
  assert.deepEqual(errors, []);
});
