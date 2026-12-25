import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// settings-notify-ui 浏览器回归（假 Hub + 真实设备鉴权服务端）：
// 通知偏好页渲染控制台行，总开关置灰联动，按控制台开关往返落到服务端偏好。无 Chromium 时显式跳过。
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

test('浏览器：总开关置灰联动 + 按控制台开关往返到服务端', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'notify-prefs-browser-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { cards: [], runs: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 402, height: 874 } });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });

  await page.evaluate(() => window.AutoloopHooks.openSettings());
  await page.locator('#page-settings').waitFor({ state: 'visible' });
  const row = page.locator('#notify-root .notify-console-row');
  await row.first().waitFor({ state: 'attached', timeout: 5000 });
  assert.equal(await row.count(), 1);
  const sw = page.locator('#notify-root .notify-sw').first();
  assert.equal(await sw.getAttribute('aria-pressed'), 'true');

  // 按控制台开关往返：关闭 → 服务端偏好变为 false
  await sw.click();
  await page.waitForFunction(() => document.querySelector('#notify-root .notify-sw')?.getAttribute('aria-pressed') === 'false');
  await page.waitForFunction(() => /已屏蔽该控制台推送/.test(document.querySelector('#notify-root').textContent));
  const readServerPrefs = () => page.evaluate(async () => {
    const token = await window.AutoloopSecureStorage.get();
    const response = await fetch('/api/mobile/notify-prefs', { headers: { 'x-device-token': token, 'x-console-request': '1' } });
    return response.json();
  });
  await page.waitForFunction(() => document.querySelector('#notify-root .notify-console-sub')?.textContent.includes('已屏蔽'));
  await new Promise(r => setTimeout(r, 300));
  const afterOff = await readServerPrefs();
  assert.deepEqual(Object.values(afterOff.consoles), [false], '服务端已记录该控制台被屏蔽');
  assert.equal(afterOff.master, true);

  // 总开关关闭 → 列表置灰不可点
  await page.locator('#notify-root > button').first().click();
  await page.waitForFunction(() => document.querySelector('#notify-root .notify-sw')?.hasAttribute('disabled'));
  assert.match(await page.locator('#notify-root').innerText(), /已被总开关停用/);
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await readServerPrefs()).master, false, '总开关关闭已上报');
  assert.deepEqual(errors, []);
});
