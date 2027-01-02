import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import { _electron as electron, expect } from '@playwright/test';

const tempRoot = path.resolve('.tmp');
mkdirSync(tempRoot, { recursive: true });
const profile = mkdtempSync(path.join(tempRoot, 'electron-i18n-'));
const server = createServer((req, res) => {
  res.setHeader('content-type', 'application/json');
  if (req.url === '/api/devices/bindings') return res.end(JSON.stringify({ qrPayload: `autoloop://bind?token=${'a'.repeat(64)}` }));
  if (req.url === '/api/mobile/bind') return res.end(JSON.stringify({ deviceToken: 'test-device-token', device: { id: 'test-device' }, consoleName: 'Test console' }));
  return res.end(JSON.stringify({}));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let app;
const launch = () => electron.launch({
  executablePath: path.resolve('desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron'),
  args: [path.resolve('test/fixtures/electron-i18n-main.mjs'), `--user-data-dir=${profile}`],
  env: { ...process.env, NODE_OPTIONS: '' },
  timeout: 20000,
});
// atomic-ok: Electron application evaluation, not a locator operation.
const embeddedLanguage = () => app.evaluate(async ({ webContents }) => {
  const view = webContents.getAllWebContents().find(item => item.getURL().startsWith('nomoto://console/'));
  return view ? view.executeJavaScript('document.documentElement.lang') : null;
});
try {
  app = await launch();
  const page = await app.firstWindow();
  await page.waitForFunction(() => typeof window.nomotoShell?.getState === 'function');
  if (await page.isVisible('#view-startup-guide')) await page.click('#startup-guide-skip');
  await page.waitForSelector('#lang-switch [data-lang="en"]', { timeout: 10000 });
  await page.click('#lang-switch [data-lang="en"]');
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  await page.waitForFunction(() => window.nomotoShell?.getState().then(state => state.settings.language === 'en'));
  const bound = await page.evaluate(target => Promise.race([
    window.nomotoShell.bindLocalConsole({ origin: target, deviceName: 'Test Mac' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('test binding timed out')), 10000)),
  ]), origin);
  assert.equal(bound.ok, true, JSON.stringify(bound));
  await expect.poll(embeddedLanguage, { timeout: 15000 }).toBe('en');
  await expect(page.locator('#active-route-badge')).toHaveText('Local connection');
  await page.click('#lang-switch [data-lang="zh"]');
  await expect.poll(embeddedLanguage).toBe('zh-CN');
  await expect(page.locator('#active-route-badge')).toHaveText('本机连接');
  await page.click('#lang-switch [data-lang="en"]');
  await expect.poll(embeddedLanguage).toBe('en');
  await expect(page.locator('#active-route-badge')).toHaveText('Local connection');
  await page.waitForFunction(() => window.nomotoShell.getState().then(state => state.settings.language === 'en'));
  await app.close();
  app = await launch();
  await expect.poll(() => app.windows().some(window => window.url().includes('/desktop/src/shell.html'))).toBe(true);
  const restarted = app.windows().find(window => window.url().includes('/desktop/src/shell.html'));
  await restarted.waitForFunction(() => typeof window.nomotoShell?.getState === 'function');
  // atomic-ok: restarted is a Playwright Page, not a locator.
  assert.equal((await restarted.evaluate(() => window.nomotoShell.getState())).settings.language, 'en');
  await expect.poll(embeddedLanguage, { timeout: 15000 }).toBe('en');
  console.log('electron-desktop-i18n: ok');
} finally {
  await app?.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  rmSync(profile, { recursive: true, force: true });
}
