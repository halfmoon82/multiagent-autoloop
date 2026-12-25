import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium'; }
  catch { return '无法探测 Playwright Chromium'; }
})();

function staticDirServer(rootDir, allowed) {
  return http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'shell.html';
    if (!allowed.includes(rel)) { res.writeHead(404); res.end(); return; }
    const file = path.join(rootDir, rel);
    if (!existsSync(file)) { res.writeHead(404); res.end(); return; }
    const type = rel.endsWith('.mjs') ? 'text/javascript' : rel.endsWith('.css') ? 'text/css' : 'text/html';
    res.writeHead(200, { 'content-type': type, charset: 'utf-8' });
    res.end(readFileSync(file));
  });
}

async function launchBrowser() {
  for (const opts of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { return await chromium.launch(opts); } catch { /* next */ }
  }
  return null;
}

test('浏览器 Mac 管理页解绑：第一次点只提示确认不撤销，4 秒超时复原，二次点击才真正解绑', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无浏览器');
  const server = staticDirServer(path.resolve('desktop/src'), ['shell.html', 'shell.mjs', 'shell.css']);
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); });

  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await context.addInitScript(() => {
    window.__unbindCalls = [];
    const state = {
      uiMode: 'manage', activeConsoleId: null, tabs: [],
      consoles: [
        { id: 'con_mac_1', name: '我的 MacBook Pro', origin: 'http://127.0.0.1:50761', alert: false, tabOpen: false, unreadCount: 0 },
        { id: 'con_mac_2', name: '另一台电脑', origin: 'http://192.168.1.2:50761', alert: false, tabOpen: false, unreadCount: 0 },
      ],
      settings: { launchAtLogin: false, defaultDeviceName: 'Mac' },
      downloads: { panelOpen: false, items: [] }, notificationPermission: 'granted', icons: {}, desktopUpdate: { status: 'idle' },
    };
    const listeners = [];
    window.nomotoShell = {
      getState: async () => state,
      onStateChange: fn => { listeners.push(fn); return () => {}; },
      unbindConsole: async id => { window.__unbindCalls.push(id); return { ok: true, removed: true }; },
      openTab: async () => {}, setLaunchAtLogin: async () => ({}), pickQrImage: async () => null,
      discoverWifiConsoles: async () => [], bindConsole: async () => ({ ok: false }),
      getDownloads: async () => ({ items: [] }),
    };
  });

  const page = await context.newPage();
  await page.goto(`${origin}/shell.html`);
  await page.waitForFunction(() => document.querySelectorAll('#console-list .p-row').length === 2);

  const btn = row => page.locator('#console-list .p-row').nth(row).locator('button.danger-text');
  await btn(0).click();
  assert.equal(await btn(0).textContent(), '确认解绑？');
  // atomic-ok: 单次读取解绑调用次数数组长度，不跨节点操作。
  assert.equal(await page.evaluate(() => window.__unbindCalls.length), 0, '第一次点不得解绑');

  await btn(1).click();
  assert.equal(await btn(1).textContent(), '确认解绑？');
  assert.equal(await btn(0).textContent(), '解绑', '切到另一台待命时前一台复原');

  await page.waitForFunction(() => document.querySelectorAll('#console-list button.danger-text')[1]?.textContent === '解绑', null, { timeout: 7000 });
  await btn(0).click();
  await btn(0).click();
  await page.waitForFunction(() => window.__unbindCalls.length === 1);
  assert.equal(await page.evaluate(() => window.__unbindCalls[0]), 'con_mac_1');
  await page.waitForFunction(() => document.querySelectorAll('#console-list button.danger-text')[0]?.textContent === '解绑');
  await context.close();
});

test('浏览器 鸿蒙壳解绑：第一次点只转确认提示不解绑，二次点击才撤销并移除条目', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无浏览器');
  const server = staticDirServer(path.resolve('harmony/entry/src/main/resources/rawfile'), ['shell.html', 'shell.mjs', 'shell.css']);
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); });

  const context = await browser.newContext({ viewport: { width: 420, height: 800 } });
  await context.addInitScript(() => {
    window.__revokeCalls = [];
    const state = {
      foldMode: 'outer', unlocked: true, activeConsoleId: 'peer_hm_1',
      pendingBindUri: '', shellOverlayExpanded: true,
      tabs: [{ consoleId: 'peer_hm_1', title: '我的电脑', offline: false }],
      pushSync: [],
    };
    window.nomotoHarmonyShell = {
      getShellState: () => state,
      setShellOverlayExpanded: () => ({ ok: true }),
      switchTab() {}, getActiveConsoleId: () => 'peer_hm_1',
      getNotificationPermission: async () => ({ ok: true, enabled: true }),
      requestNotificationPermission: async () => ({ ok: true, enabled: true }),
      revokeConsole: async id => {
        window.__revokeCalls.push(id);
        state.tabs = state.tabs.filter(tab => tab.consoleId !== id);
        return { ok: true };
      },
    };
  });

  const page = await context.newPage();
  await page.goto(`${origin}/shell.html`);
  // 触发「添加控制台」原生事件，走壳自身逻辑展开已绑定控制台列表
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:topbar-action', { detail: 'add-console' }));
  });
  await page.waitForFunction(() => document.querySelectorAll('#console-list .toggle-row').length === 1);

  const revokeBtn = () => page.locator('#console-list .toggle-row').nth(0).locator('button').nth(1);
  await revokeBtn().click();
  assert.equal(await revokeBtn().textContent(), '确认解绑？');
  assert.equal(await page.evaluate(() => window.__revokeCalls.length), 0, '鸿蒙第一次点不得撤销绑定');
  assert.equal(await page.locator('#console-list .toggle-row').count(), 1, '未确认前列表保留条目');

  await revokeBtn().click();
  await page.waitForFunction(() => window.__revokeCalls.length === 1);
  assert.equal(await page.evaluate(() => window.__revokeCalls[0]), 'peer_hm_1');
  await context.close();
});
