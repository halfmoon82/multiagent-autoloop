// design:newsession-attach：新建会话附件的多选口径（单个 5MB、合计 30MB、读取失败只跳过该文件），
// 与会话内 composer 共用同一 collectAttachmentFiles（与网页同口径），且全客户端放开全部文件类型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { collectAttachmentFiles } from '../mobile/app/www/pages/sessions.mjs';
import { setLang } from '../mobile/app/www/i18n.mjs';
import { SESSION_ATTACHMENT_ACCEPT } from '../public/views.mjs';
import { buildIndexPageArkTs } from '../scripts/build-harmony.mjs';
import {
  saveSessionAttachments,
  attachmentPrompt,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from '../src/session-attachments.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
test('attachment errors use the selected language and preserve filenames and upstream errors', async () => {
  globalThis.localStorage = { setItem() {} };
  globalThis.document = { documentElement: {} };
  try {
    setLang('en');
    const problems = await collectAttachmentFiles({ files: [{ name: '用户大文件', size: 6 * 1024 * 1024 }, { name: '用户文件', size: 1 }], pending: [], read: async () => { throw new Error('上游错误'); } });
    assert.match(problems[0], /用户大文件.*5MB/);
    assert.doesNotMatch(problems[0], /未添加/);
    assert.match(problems[1], /上游错误/);
    assert.doesNotMatch(problems[1], /其他附件/);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
    delete globalThis.document;
  }
});
const readRepo = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const browserLaunchOptions = (() => {
  try { if (existsSync(chromium.executablePath())) return { headless: true }; } catch {}
  if (process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome')) {
    return { channel: 'chrome', headless: true };
  }
  return null;
})();
const browserSkip = browserLaunchOptions ? false : '未安装 Playwright Chromium 或本机 Chrome，跳过浏览器回归';

const file = (name, size, type = '') => ({ name, size, type });
const read = async f => ({ name: f.name, type: f.type || 'application/octet-stream', size: f.size, dataBase64: 'eA==' });

test('新建会话附件：超限单文件只跳过该文件，其余照常添加', async () => {
  const pending = [];
  const problems = await collectAttachmentFiles({
    files: [file('a.md', 1024, 'text/markdown'), file('big.mp4', 6 * 1024 * 1024, 'video/mp4'), file('b.md', 2048, 'text/markdown')],
    pending, read,
  });
  assert.deepEqual(pending.map(item => item.name), ['a.md', 'b.md']);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /big\.mp4 超过 5MB/);
});

test('新建会话附件：合计 30MB 上限只拦截越界文件；读取失败不阻塞其余', async () => {
  const pending = [{ name: 'seed.bin', size: 29 * 1024 * 1024 }];
  const problems = await collectAttachmentFiles({
    files: [file('push-2mb.bin', 2 * 1024 * 1024), file('ok.md', 1024), file('broken.md', 100)],
    pending,
    read: async f => { if (f.name === 'broken.md') throw new Error('无法读取附件 broken.md'); return read(f); },
  });
  assert.deepEqual(pending.map(item => item.name), ['seed.bin', 'ok.md']);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /合计超过 30MB/);
  assert.match(problems[1], /无法读取附件 broken\.md/);
});

test('附件四处网页/安卓输入点与鸿蒙两处系统选择器均放开全部文件类型', () => {
  assert.equal(SESSION_ATTACHMENT_ACCEPT, '*/*', '网页 SESSION_ATTACHMENT_ACCEPT 必须放开全部文件类型');
  const views = readRepo('public/views.mjs');
  const app = readRepo('public/app.mjs');
  assert.match(views, /attachmentInput\.accept\s*=\s*SESSION_ATTACHMENT_ACCEPT/, '网页会话内附件输入点必须绑定 SESSION_ATTACHMENT_ACCEPT');
  assert.match(app, /newSessionDialog\.querySelector\('\.session-attachment-input'\)\.accept\s*=\s*SESSION_ATTACHMENT_ACCEPT/, '网页新建会话附件输入点必须绑定 SESSION_ATTACHMENT_ACCEPT');

  const mobileSessions = readRepo('mobile/app/www/pages/sessions.mjs');
  const inSessionInput = mobileSessions.match(/const attachmentInput = node\('input',[^\n]+/);
  const newSessionInput = mobileSessions.match(/const newAttachmentInput = node\('input',[^\n]+/);
  assert.ok(inSessionInput, '未找到安卓会话内附件输入点');
  assert.ok(newSessionInput, '未找到安卓新建会话附件输入点');
  assert.match(inSessionInput[0], /accept:\s*'\*\/\*'/, '安卓会话内附件输入点必须放开全部文件类型');
  assert.match(newSessionInput[0], /accept:\s*'\*\/\*'/, '安卓新建会话附件输入点必须放开全部文件类型');

  const indexArkTs = buildIndexPageArkTs();
  const selectorBlocks = [...indexArkTs.matchAll(/\.onShowFileSelector\(\(event\) => \{[\s\S]*?return true;\s*\}\)/g)];
  assert.equal(selectorBlocks.length, 2, '鸿蒙必须同时为 shell 与控制台两个 WebView 注册 onShowFileSelector');
  for (const [idx, match] of selectorBlocks.entries()) {
    const block = match[0];
    assert.match(block, /new picker\.DocumentSelectOptions\(\)/, `鸿蒙第 ${idx + 1} 处系统选择器必须使用 DocumentSelectOptions`);
    assert.doesNotMatch(block, /fileSuffixFilters|MIMEType|acceptType/i, `鸿蒙第 ${idx + 1} 处系统选择器不得限定文件类型`);
  }
});

test('客户端全类型附件：.parquet / .exe / 无扩展名照常添加，6MB 单文件逐个提示未添加', async () => {
  const pending = [];
  const problems = await collectAttachmentFiles({
    files: [
      file('data.parquet', 1024, ''),
      file('big.parquet', 6 * 1024 * 1024, ''),
      file('tool.exe', 2048, 'application/x-msdownload'),
      file('Makefile', 512, ''),
    ],
    pending,
    read,
  });
  assert.deepEqual(pending.map(item => [item.name, item.type]), [
    ['data.parquet', 'application/octet-stream'],
    ['tool.exe', 'application/x-msdownload'],
    ['Makefile', 'application/octet-stream'],
  ]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /big\.parquet 超过 5MB，未添加；其他附件不受影响/);
});

test('服务端全类型附件：.parquet / .exe / 无扩展名按原字节落盘，保留 5MB 单文件与 30MB 合计上限', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'attach-all-types-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const parquetBytes = Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x01, 0x02]);
  const exeBytes = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
  const makefileBytes = Buffer.from('all:\n\techo ok\n', 'utf8');
  const saved = saveSessionAttachments(dir, 'sess-all-types', [
    { name: 'data.parquet', type: '', size: parquetBytes.length, dataBase64: parquetBytes.toString('base64') },
    { name: 'tool.exe', type: 'application/x-msdownload', size: exeBytes.length, dataBase64: exeBytes.toString('base64') },
    { name: 'Makefile', type: '', size: makefileBytes.length, dataBase64: makefileBytes.toString('base64') },
  ]);
  assert.deepEqual(saved.map(item => [item.name, item.type, item.size]), [
    ['data.parquet', 'application/octet-stream', parquetBytes.length],
    ['tool.exe', 'application/x-msdownload', exeBytes.length],
    ['Makefile', 'application/octet-stream', makefileBytes.length],
  ]);
  assert.deepEqual(readFileSync(saved[0].path), parquetBytes);
  assert.deepEqual(readFileSync(saved[1].path), exeBytes);
  assert.deepEqual(readFileSync(saved[2].path), makefileBytes);

  const prompt = attachmentPrompt(saved);
  assert.match(prompt, /data\.parquet/);
  assert.match(prompt, /tool\.exe/);
  assert.match(prompt, /Makefile/);
  assert.doesNotMatch(prompt, /文本附件内容/, '非文本二进制或无扩展名附件不得内联正文');

  const sixMb = Buffer.alloc(6 * 1024 * 1024, 9).toString('base64');
  assert.throws(
    () => saveSessionAttachments(dir, 'sess-over-single', [{ name: 'big.parquet', type: '', dataBase64: sixMb }]),
    new RegExp(`超过 ${MAX_ATTACHMENT_BYTES} 字节`),
  );

  const fiveMb = Buffer.alloc(MAX_ATTACHMENT_BYTES, 3).toString('base64');
  const overTotalBatch = Array.from({ length: Math.floor(MAX_ATTACHMENT_TOTAL_BYTES / MAX_ATTACHMENT_BYTES) + 1 }, (_, i) => ({
    name: `part-${i}.parquet`,
    type: '',
    dataBase64: fiveMb,
  }));
  assert.throws(
    () => saveSessionAttachments(dir, 'sess-over-total', overTotalBatch),
    /合计超过 30MB/,
  );
});

test('网页浏览器回归：会话内与新建会话 accept 为 */*，可发 .parquet/.exe/无扩展名，6MB 单文件单独提示未添加', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'web-attach-all-types-'));
  const alpha = path.join(root, 'alpha');
  const beta = path.join(root, 'beta');
  mkdirSync(path.join(alpha, '.git'), { recursive: true });
  mkdirSync(path.join(beta, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const starts = [];
  const sent = [];
  const old = {
    id: 'old1', sessionId: 'acp-old1', kind: 'scheduling', agent: 'Codex ACP', status: 'idle', statusText: '待命',
    prompt: '旧', cwd: alpha, project: alpha,
    messages: [{ role: 'user', text: '旧', at: '2026-12-05T00:00:00Z' }],
    liveText: '', busy: false, queue: [], queued: [], queuedCount: 0,
    createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-05T00:00:00Z',
  };
  const sessions = {
    async list() { return [structuredClone(old)]; },
    async listArchived() { return []; },
    async start(input) { starts.push(input); return { id: 'n1', kind: input.kind, project: input.project, status: 'idle' }; },
    async send(id, text, options = {}) { sent.push({ id, text, options }); return structuredClone(old); },
    dispose() {},
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'web-attach-all-profile-'));
  const context = await chromium.launchPersistentContext(profile, { ...browserLaunchOptions, viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close();
    await close(server);
    await close(hub.server);
    rmSync(profile, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => dialog.accept());

  const parquetBuf = Buffer.from([0x50, 0x41, 0x52, 0x31, 0x00, 0x07]);
  const exeBuf = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
  const makefileBuf = Buffer.from('build:\n\t@true\n', 'utf8');
  const testFiles = [
    { name: 'data.parquet', mimeType: '', buffer: parquetBuf },
    { name: 'tool.exe', mimeType: 'application/x-msdownload', buffer: exeBuf },
    { name: 'Makefile', mimeType: '', buffer: makefileBuf },
    { name: 'big.parquet', mimeType: '', buffer: Buffer.alloc(6 * 1024 * 1024, 1) },
  ];

  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator('.session-card[data-session="old1"]').waitFor();

  const accepts = await page.evaluate(() => ({
    inSession: document.querySelector('.session-card[data-session="old1"] input.session-attachment-input')?.accept ?? null,
    newSession: document.querySelector('#new-session-dialog input.session-attachment-input')?.accept ?? null,
  }));
  assert.equal(accepts.inSession, '*/*', '网页会话内输入框 accept 必须为 */*');
  assert.equal(accepts.newSession, '*/*', '网页新建会话输入框 accept 必须为 */*');

  // 1) 会话内发送全类型附件 + 6MB 单独拒收
  const inChooser = page.waitForEvent('filechooser');
  await page.locator('.session-card[data-session="old1"] button[data-action="session-attach"]').click();
  await (await inChooser).setFiles(testFiles);
  await page.locator('.session-card[data-session="old1"] .session-attachments .session-attachment-chip').nth(2).waitFor();
  assert.equal(await page.locator('.session-card[data-session="old1"] .session-attachments .session-attachment-chip').count(), 3, '会话内应仅保留 3 个未超限附件');
  const inErrorText = await page.evaluate(() => document.body.innerText);
  assert.match(inErrorText, /big\.parquet 超过 5MB，未添加；其他附件不受影响/);

  await page.locator('form[data-action="session-message"][data-id="old1"] [name="message"]').fill('发全类型附件');
  await page.locator('form[data-action="session-message"][data-id="old1"] button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelectorAll('.session-card[data-session="old1"] .session-attachments .session-attachment-chip').length === 0);
  assert.equal(sent.length, 1);
  assert.deepEqual(
    sent[0].options.attachments.map(item => [item.name, Buffer.from(item.dataBase64, 'base64')]),
    [['data.parquet', parquetBuf], ['tool.exe', exeBuf], ['Makefile', makefileBuf]],
  );

  // 2) 新建会话发送全类型附件 + 6MB 单独拒收
  await page.locator('#session-new').click();
  await page.locator('#new-session-dialog[open]').waitFor();
  const newChooser = page.waitForEvent('filechooser');
  await page.locator('#new-session-dialog button[data-action="session-attach"]').click();
  await (await newChooser).setFiles(testFiles);
  await page.locator('#new-session-attachments .session-attachment-chip').nth(2).waitFor();
  assert.equal(await page.locator('#new-session-attachments .session-attachment-chip').count(), 3, '新建会话应仅保留 3 个未超限附件');
  await page.locator('#new-session-project').selectOption({ value: beta });
  await page.locator('#new-session-request').fill('新建会话全类型附件');
  await page.locator('#create-session').click();
  await page.waitForFunction(() => !document.querySelector('#new-session-dialog')?.open);
  assert.equal(starts.length, 1);
  assert.deepEqual(
    starts[0].attachments.map(item => [item.name, Buffer.from(item.dataBase64, 'base64')]),
    [['data.parquet', parquetBuf], ['tool.exe', exeBuf], ['Makefile', makefileBuf]],
  );
  assert.deepEqual(errors, []);
});
