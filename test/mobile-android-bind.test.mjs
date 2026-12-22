import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { parseAndroidBindTarget, androidBindingNeedsMigration, createConsoleRegistry, CONSOLES_KEY, CURRENT_CONSOLE_KEY } from '../mobile/app/www/shell.mjs';
import { createMobileVpnTransport } from '../mobile/src/features/vpn-bind/index.mjs';

test('官方通道错误不回显绑定码，并区分过期、已用、无效与网络失败', async () => {
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=fixture&token=${'a'.repeat(64)}`;
  for (const [status, expected] of [[400, '无效'], [409, '已使用'], [410, '已过期'], [503, '无法连接']]) {
    const transport = createMobileVpnTransport({ fetchImpl: async () => new Response(JSON.stringify({ error: code }), { status }) });
    await assert.rejects(transport.bindWithBackupOrQr({ payloadText: code }), error => error.message.includes(expected) && !error.message.includes(code));
  }
  const transport = createMobileVpnTransport({ bridge: { bindOfficialCode: async () => { throw Object.assign(new Error(code), { code: 'BINDING_ALREADY_USED' }); } } });
  await assert.rejects(transport.bindWithBackupOrQr({ payloadText: code }), error => error.message.includes('已使用') && !error.message.includes(code));
});

test('Android 新绑定只接受完整官方绑定码并拒绝旧域名及裸令牌', () => {
  const token = 'a'.repeat(64);
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${token}`;
  assert.equal(parseAndroidBindTarget(code).kind, 'official-vpn');
  for (const bad of [token, `autoloop://bind?token=${token}`, `https://old.example/mobile/#bind=${token}`]) {
    assert.throws(() => parseAndroidBindTarget(bad), error => error.code === 'BIND_REQUIRES_REISSUE');
  }
  assert.throws(() => parseAndroidBindTarget('invalid'), error => error.code === 'INVALID_BIND');
});

test('旧域名记录需重新绑定但保留原有记录与凭证，官方记录无需迁移', async () => {
  assert.equal(androidBindingNeedsMigration({ origin: 'https://old.example' }), true);
  assert.equal(androidBindingNeedsMigration({ origin: 'https://relay.example', peerId: 'peer1' }), false);
  const data = new Map([[CONSOLES_KEY, JSON.stringify([{ origin: 'https://old.example', name: '旧控制台' }])], [CURRENT_CONSOLE_KEY, 'https://old.example'], ['old.example:device-token', 'existing-token']]);
  const registry = createConsoleRegistry({ storage: { get: async key => data.get(key), set: async (key, value) => data.set(key, value), remove: async key => data.delete(key) } });
  await registry.load();
  assert.equal(androidBindingNeedsMigration(registry.currentEntry()), true);
  assert.equal(await registry.tokenStoreFor('https://old.example').get(), 'existing-token');
  assert.equal(JSON.parse(data.get(CONSOLES_KEY))[0].name, '旧控制台');
});

test('Android 绑定界面不展示控制台地址，保留六位码、扫码和绑定码', () => {
  const html = readFileSync(new URL('../mobile/app/www/index.html', import.meta.url), 'utf8');
  assert.match(html, /id="base-url"[^>]*hidden/);
  for (const id of ['wifi-pair-code', 'scan-bind', 'album-bind', 'bind-payload', 'bind-submit']) assert.ok(html.includes(`id="${id}"`));
});

test('Android 页面官方码粘贴和扫码均调用原生通道，旧码不会发起绑定', async t => {
  let browser;
  try { browser = await chromium.launch({ headless: true, channel: 'chrome' }); }
  catch { return t.skip('未安装 Chrome'); }
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1' });
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, bypassCSP: true });
  await context.addInitScript(() => {
    const storage = new Map();
    window.AutoloopConsoleStorage = {
      nativeGet: async ({ key }) => ({ value: storage.get(key) || null }),
      nativeSet: async ({ key, value }) => { storage.set(key, value); return { ok: true }; },
      nativeRemove: async ({ key }) => { storage.delete(key); return { ok: true }; },
      nativeSessionGet: async () => ({ unlocked: false }),
      nativeSessionSet: async () => ({ ok: true }),
    };
    window.__bindCalls = [];
    window.AutoloopVpn = {
      bindOfficialCode: async input => { window.__bindCalls.push(input); return { deviceToken: 'fixture-device', peerId: 'peer1' }; },
      discoverWifi: async () => ({ found: true, host: '192.168.1.2', tcpPort: 1234 }),
      exchangeWifiPair: async input => { window.__wifiPair = input; return { deviceToken: 'fixture-device', peerId: 'peer1', vpnRoute: 'https://relay.example' }; },
    };
    window.Capacitor = {};
    window.AutoloopQrScan = { startCamera: async () => ({ text: window.__scannedCode }), pickImage: async () => ({ text: window.__scannedCode }) };
  });
  const page = await context.newPage();
  await page.goto(`${origin}/mobile/`);
  await page.locator('#bind-tab-remote').click();
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.example&peer=peer1&fp=abcdef&token=${'a'.repeat(64)}`;
  await page.locator('#bind-payload').fill(`https://old.example/mobile/#bind=${'b'.repeat(64)}`);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('旧版绑定码'));
  assert.equal(await page.evaluate(() => window.__bindCalls.length), 0);
  await page.locator('#bind-payload').fill(code);
  await page.locator('#paste-bind-submit').click();
  await page.waitForFunction(() => window.__bindCalls.length === 1);
  assert.equal(await page.evaluate(() => window.__bindCalls[0].bindCode), code);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const scanner = await context.newPage();
  await scanner.goto(`${origin}/mobile/`);
  // atomic-ok: scanner is a Playwright Page, not a locator.
  await scanner.evaluate(value => { window.__scannedCode = value; }, code);
  await scanner.locator('#bind-tab-remote').click();
  await scanner.locator('#scan-bind').click();
  await scanner.waitForFunction(() => window.__bindCalls.length === 1);
  // atomic-ok: scanner is a Playwright Page, not a locator.
  assert.equal(await scanner.evaluate(() => window.__bindCalls[0].bindCode), code);
  const wifi = await context.newPage();
  await wifi.goto(`${origin}/mobile/`);
  await wifi.locator('#wifi-pair-code').fill('123456');
  await wifi.locator('#wifi-pair-submit').click();
  await wifi.waitForFunction(() => window.__wifiPair);
  // atomic-ok: wifi is a Playwright Page, not a locator.
  assert.equal(await wifi.evaluate(() => window.__wifiPair.pairCode), '123456');
});
