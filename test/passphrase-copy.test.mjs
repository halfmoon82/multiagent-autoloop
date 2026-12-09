// 口令一键复制双端回归（真实 Chromium）：App 会话页与网页会话卡片都渲染「复制」按钮，
// 点击复制引号内文（不含引号），反馈「已复制」；用户自己的消息不生成按钮。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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

const stubClipboard = () => {
  window.__copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { window.__copied.push(String(text)); } },
  });
};

async function boot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'passphrase-copy-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(stubClipboard);
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  return { page, url, errors, deviceAuth };
}

test('App 会话页：agent 回复里的口令带「复制」，点一下复制内文并提示已复制', { skip: browserSkip }, async t => {
  const { page, url, errors, deviceAuth } = await boot(t);
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: [{
    id: 's1', title: '口令测试会话', project: '/work/p', status: 'running', busy: false, kind: 'normal',
    messages: [
      { role: 'assistant', text: '请回复「同意」以继续', at: '2026-12-09T00:00:00Z' },
      { role: 'user', text: '我原本粘的「同意」', at: '2026-12-09T00:01:00Z' },
    ],
    queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:01:00Z',
  }] } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  const deviceAuthOk = await page.evaluate(() => true);
  assert.ok(deviceAuthOk);
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-bubble').first().waitFor({ state: 'visible' });
  const chips = page.locator('.copy-phrase');
  assert.equal(await chips.count(), 1, '只有 agent 消息的口令生成按钮');
  await chips.first().click();
  await page.waitForFunction(() => window.__copied.length > 0);
  assert.deepEqual(await page.evaluate(() => window.__copied), ['同意']);
  assert.equal(await chips.first().textContent(), '已复制');
  assert.deepEqual(errors, []);
});

test('网页会话卡片：口令段带「复制」，点击复制内文（不含引号）', { skip: browserSkip }, async t => {
  const { page, url, errors } = await boot(t);
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    const card = renderSessionCard({
      id: 'web1', kind: 'scheduling', project: '/work/p', status: 'idle', busy: false,
      messages: [{ role: 'agent', text: '确认后回复「按这个执行」即可', at: '2026-12-09T00:00:00Z' }],
      queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z', prompt: '口令测试',
    }, {});
    document.body.append(card);
    const chip = card.querySelector('.copy-phrase');
    if (!chip) return { found: false };
    chip.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return { found: true, copied: window.__copied.slice(), label: chip.textContent };
  });
  assert.equal(result.found, true, '网页气泡必须渲染复制按钮');
  assert.deepEqual(result.copied, ['按这个执行']);
  assert.equal(result.label, '已复制');
  assert.deepEqual(errors, []);
});
