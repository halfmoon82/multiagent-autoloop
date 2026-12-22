// 一键配置浏览器回归：真实 Chromium + 临时运行目录 + 假 Hub；模型调用由注入的假探测代替，不花额度、不碰真实规则。
// 验证：探测 → 结果表 → 填入建议（标黄、原值、理由）→ 撤回恢复；建议只进草稿，不自动保存。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('一键配置：探测→填入建议标黄带理由→撤回恢复，不自动保存', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'oneclick-browser-'));
  const bin = path.join(root, 'bin'); mkdirSync(bin);
  for (const name of ['codex', 'claude']) { const file = path.join(bin, name); writeFileSync(file, '#!/bin/sh\necho "Logged in"\necho \'{"loggedIn":true}\'\n'); chmodSync(file, 0o755); }
  const previous = { PATH: process.env.PATH, HOME: process.env.HOME };
  process.env.PATH = `${bin}${path.delimiter}/usr/bin:/bin`; process.env.HOME = root;
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {
    claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full' },
    'codex-full': { name: 'Codex', worker: 'w', use: 'codex', access: 'full' },
  }, rules: [{ name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: root, prompt: 's', resume: true }], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : {}));
  const probeCalls = [];
  const fakeRun = async (command, args) => { probeCalls.push(args.join(' ')); return args.includes('claude-haiku-5-5') ? { stderr: '429 rate limit' } : { stdout: 'OK' }; };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', rulesFile, root, projectRoots: [root], platformCheck: async () => {},
    platformCatalog: { claude: () => ['claude-opus-5-5', 'claude-haiku-5-5'], codex: () => ['k3.1-pro', 'deepseek-v4.1-flash'], acp: () => [] },
    modelProbeOptions: { run: fakeRun, acp: fakeRun },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'oneclick-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 1000 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); Object.assign(process.env, previous); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('#admin-oneclick').waitFor();
  assert.match(await page.locator('#admin-oneclick').textContent(), /会消耗少量额度/);

  await page.locator('#admin-oneclick-probe').click();
  await page.locator('#admin-oneclick .oneclick-results').waitFor();
  const resultText = await page.locator('#admin-oneclick .oneclick-results').textContent();
  assert.match(resultText, /claude-opus-5-5/);
  assert.match(resultText, /不可用 · 限流或额度用尽/);
  assert.match(await page.locator('#admin-oneclick').textContent(), /能力评分：Epoch AI（CC BY 4\.0）/);
  assert.match(await page.locator('#admin-oneclick').textContent(), /内置快照/);
  assert.ok(probeCalls.length >= 3);

  await page.locator('#admin-oneclick-apply').click();
  await page.locator('.oneclick-changed').first().waitFor();
  assert.ok(await page.locator('.oneclick-changed .oneclick-was').count() > 0, '改动的格子要显示原值');
  assert.ok(await page.locator('.oneclick-why').count() > 0, '要显示理由');
  assert.equal(await page.getByLabel('Claude Code 高档').inputValue(), 'claude-opus-5-5');
  assert.equal(existsSync(path.join(root, 'platform-models.json')), false, '填入建议不应保存');

  await page.locator('#admin-oneclick-undo').click();
  await page.waitForFunction(() => !document.querySelector('.oneclick-changed'));
  assert.notEqual(await page.getByLabel('Claude Code 高档').inputValue(), 'claude-opus-5-5');
  assert.deepEqual(errors, []);
});

test('一键配置：后台探测返回 failed 时停止轮询并显示失败原因', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'oneclick-browser-fail-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {
    claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full' },
  }, rules: [] }));
  const hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }));
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', rulesFile, root, projectRoots: [root], platformCheck: async () => {},
    platformCatalog: { claude: () => ['claude-opus-5-5'], acp: () => [] },
    modelProbeOptions: { run: async () => ({ stdout: 'OK' }), acp: async () => ({ stdout: 'OK' }) },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'oneclick-fail-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 1000 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/admin/platform-models/probe', route => {
    if (route.request().method() === 'POST') return route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ status: 'running' }) });
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'failed', error: '规则文件读取失败' }) });
  });
  await page.goto(url);
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('#admin-oneclick-probe').click();
  await page.locator('#admin-oneclick [role="alert"]').filter({ hasText: '探测失败：规则文件读取失败' }).waitFor();
  assert.ok(await page.locator('#admin-oneclick-probe').isEnabled(), '失败后应退出探测中并允许重试');
  assert.deepEqual(errors, []);
});
