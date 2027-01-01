import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { chromium } from '@playwright/test';

const root = process.cwd();
const server = createServer(async (req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (!pathname.startsWith('/desktop/src/') && !pathname.startsWith('/mobile/src/core/i18n')) { res.writeHead(404).end(); return; }
  const file = path.resolve(root, `.${pathname}`);
  if (!file.startsWith(`${root}${path.sep}`)) { res.writeHead(404).end(); return; }
  try {
    const body = await readFile(file);
    const type = file.endsWith('.mjs') ? 'text/javascript' : file.endsWith('.html') ? 'text/html' : file.endsWith('.css') ? 'text/css' : 'application/octet-stream';
    res.writeHead(200, { 'content-type': type }).end(body);
  } catch { res.writeHead(404).end(); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    Object.defineProperty(window, 'BarcodeDetector', { value: undefined, configurable: true });
    window.nomotoShell = new Proxy({}, { get(_target, name) {
      if (name === 'getState') return async () => ({ uiMode: 'bind-first', consoles: [], settings: { language: localStorage.getItem('test-desktop-language') || 'zh' }, notificationPermission: 'denied' });
      if (name === 'setLocalPreferences') return async value => value.startupLockEnabled ? { ok: false, code: 'AUTH_FAILED', error: '未完成验证，启动锁未开启' } : { ok: true };
      if (name === 'setLanguage') return async value => { localStorage.setItem('test-desktop-language', value); return { ok: true }; };
      if (name === 'unlock') return async () => ({ ok: false });
      if (name === 'onStateChange') return listener => { window.__desktopState = listener; };
      return () => {};
    } });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/desktop/src/shell.html`);
  await page.waitForSelector('#tabbar:not([hidden])');
  await page.click('#lang-switch [data-lang="en"]');
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  await page.evaluate(() => window.__desktopState({ uiMode: 'manage', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied', desktopUpdate: { status: 'update-available', current: '1.2.3', tag: 'desktop-v1.2.4', source: 'oss', dmg: { name: '用户版本.dmg' }, notes: '用户发布说明' } }));
  assert.match(await page.textContent('#desktop-update-badge'), /Found.*desktop-v1\.2\.4/i);
  assert.match(await page.textContent('#desktop-update-notes'), /用户版本\.dmg.*用户发布说明/);
  await page.evaluate(() => window.__desktopState({ uiMode: 'manage', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied', desktopUpdate: { status: 'update-available', current: '1.2.3', tag: 'desktop-v1.2.4', source: 'oss', dmg: { name: '用户版本.dmg' }, downloading: true, message: '正在流式下载并校验 DMG（SHA-256）…' } }));
  assert.match(await page.textContent('#desktop-update-status'), /Downloading.*verifying.*SHA-256/i);
  await page.evaluate(() => window.__desktopState({ uiMode: 'manage', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied', desktopUpdate: { status: 'error', current: '1.2.3', message: '用户自定义更新错误' } }));
  assert.equal(await page.textContent('#desktop-update-status'), '用户自定义更新错误');
  await page.evaluate(() => window.__desktopState({ uiMode: 'manage', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied', desktopUpdate: { status: 'update-available', current: '1.2.3', tag: 'desktop-v1.2.4', source: 'oss', dmg: { name: '用户版本.dmg' }, notes: '用户发布说明', verifiedDmgPath: '/用户/版本.dmg', message: '校验通过（SHA-256 一致）：已保存至 /用户/版本.dmg' } }));
  assert.match(await page.textContent('#desktop-update-status'), /Verified.*\/用户\/版本\.dmg/);
  await page.evaluate(async () => (await import('/mobile/src/core/i18n.mjs')).setLang('zh'));
  assert.match(await page.textContent('#desktop-update-badge'), /发现.*desktop-v1\.2\.4/);
  await page.evaluate(async () => (await import('/mobile/src/core/i18n.mjs')).setLang('en'));
  assert.match(await page.textContent('#desktop-update-badge'), /Found.*desktop-v1\.2\.4/i);
  await page.evaluate(() => window.__desktopState({ uiMode: 'tabs', consoles: [], tabs: [{ id: 't', active: true, name: '用户控制台', alert: 'timeout' }], settings: { language: 'en' }, notificationPermission: 'denied' }));
  assert.match(await page.textContent('#offline-banner-text'), /用户控制台.*15 seconds/i);
  await page.evaluate(() => window.__desktopState({ uiMode: 'bind-first', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied' }));
  assert.equal(await page.textContent('#btn-notify-perm'), 'Notifications disabled');
  assert.equal(await page.getAttribute('#btn-downloads', 'aria-label'), 'Downloads');
  assert.equal(await page.textContent('.dl-empty'), 'No downloads yet');
  await page.evaluate(() => { document.getElementById('first-bind-form').hidden = false; });
  await page.click('#first-scan-qr');
  assert.match(await page.textContent('#first-bind-status'), /camera scanning is not supported/i);
  await page.evaluate(() => window.__desktopState({ uiMode: 'bind-first', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied', downloads: { items: [{ id: 'one', filename: '报告.pdf', consoleName: '用户控制台', status: 'completed' }], activeCount: 0, panelOpen: true } }));
  assert.match(await page.textContent('.dl-row'), /报告\.pdf.*Source: 用户控制台.*Open.*Show in Finder/);
  await page.click('#lang-switch [data-lang="zh"]');
  assert.match(await page.textContent('.dl-row'), /报告\.pdf.*来源：用户控制台.*打开.*在 Finder 中显示/);
  await page.click('#lang-switch [data-lang="en"]');
  assert.equal(await page.getAttribute('#lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => localStorage.getItem('test-desktop-language')), 'en');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  assert.equal(await page.getAttribute('#lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  await page.evaluate(() => window.__desktopState({ uiMode: 'startup-guide', consoles: [], settings: { language: 'en' }, notificationPermission: 'denied' }));
  await page.click('#startup-guide-enable');
  assert.match(await page.textContent('#startup-guide-status'), /Authentication was not completed/);
  await page.click('#startup-lang-switch [data-lang="zh"]', { timeout: 3000 });
  assert.equal(await page.getAttribute('html', 'lang'), 'zh-CN');
  assert.equal(await page.getAttribute('#lang-switch [data-lang="zh"]', 'aria-pressed'), 'true');
  await page.evaluate(() => window.__desktopState({ uiMode: 'locked', consoles: [], settings: { language: 'zh' }, notificationPermission: 'denied' }));
  await page.click('#locked-lang-switch [data-lang="en"]', { timeout: 3000 });
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  await page.click('#unlock-app');
  assert.match(await page.textContent('#unlock-status'), /System authentication failed/);
  assert.equal(await page.getAttribute('#startup-lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  assert.deepEqual(errors, []);
  console.log('browser-desktop-i18n: ok');
} finally {
  await browser?.close();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}
