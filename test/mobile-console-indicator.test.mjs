import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// 顶栏当前控制台指示（设计稿 docs/2026-12-05-app-header-console-indicator.md，主人 2026-12-05 确认）：
// 不进设置页也能看到当前连的是哪个控制台；点按进设置；未绑定不显示。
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

test('浏览器：顶栏常显当前控制台（地址 host），点按进入设置页', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-console-indicator-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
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
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  assert.equal(await page.evaluate(() => document.getElementById('console-indicator').hidden), true, '绑定前不显示');
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.waitForFunction(() => !document.getElementById('console-indicator').hidden);
  const label = await page.evaluate(() => document.getElementById('console-indicator').textContent);
  assert.match(label, /^控制台：127\.0\.0\.1:\d+$/, `显示地址 host：${label}`);
  await page.locator('#console-indicator').click();
  await page.waitForFunction(() => !document.getElementById('page-settings').hidden, null, { timeout: 5000 });
  assert.deepEqual(pageErrors, []);
});
