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
    const rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname).replace(/^\/+/, '') || 'index.html';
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

test('浏览器 Mac 壳：首屏启动锁引导→暂不开启进管理页→五档字号与开关→锁屏纯解锁无顶栏入口', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无浏览器');
  const dir = path.resolve('desktop/src');
  const server = staticDirServer(dir, ['shell.html', 'shell.mjs', 'shell.css']);
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); });

  const context = await browser.newContext({ viewport: { width: 1100, height: 760 } });
  await context.addInitScript(() => {
    window.__prefsCalls = [];
    const state = {
      uiMode: 'startup-guide', activeConsoleId: null, tabs: [], consoles: [],
      settings: { startupLockEnabled: false, startupLockPromptedVersion: '', fontScale: 1, launchAtLogin: false, defaultDeviceName: 'Mac' },
      downloads: { panelOpen: false, items: [] }, notificationPermission: 'granted', icons: {}, desktopUpdate: { status: 'idle' },
    };
    window.__mockState = state;
    const listeners = [];
    window.__emit = () => listeners.forEach(fn => fn(window.__mockState));
    window.nomotoShell = {
      getState: async () => window.__mockState,
      onStateChange: fn => { listeners.push(fn); return () => {}; },
      setLocalPreferences: async patch => {
        window.__prefsCalls.push(patch);
        if (patch.fontScale) window.__mockState.settings.fontScale = patch.fontScale;
        if (patch.startupLockEnabled !== undefined) window.__mockState.settings.startupLockEnabled = patch.startupLockEnabled;
        if (patch.startupLockSkip || patch.startupLockEnabled !== undefined) window.__mockState.uiMode = 'manage';
        window.__emit();
        return { ok: true, settings: window.__mockState.settings, state: window.__mockState };
      },
      setLaunchAtLogin: async () => ({}),
      pickQrImage: async () => null, discoverWifiConsoles: async () => [], bindConsole: async () => ({ ok: false }),
      onNotificationPermission: () => () => {}, getDownloads: async () => ({ items: [] }),
    };
  });

  const page = await context.newPage();
  await page.goto(`${origin}/shell.html`);
  await page.waitForFunction(() => !document.getElementById('view-startup-guide').hidden);
  // atomic-ok: 单页内一次性读取显隐与文本，不持有跨重建节点。
  const initial = await page.evaluate(() => ({
    locked: document.getElementById('view-locked').hidden,
    first: document.getElementById('view-bind-first').hidden,
    tabbar: document.getElementById('tabbar').hidden,
  }));
  assert.deepEqual(initial, { locked: true, first: true, tabbar: true });

  await page.locator('#startup-guide-skip').click();
  await page.waitForFunction(() => !document.getElementById('view-bind-multi').hidden);
  assert.equal(await page.locator('#chk-startup-lock').isChecked(), false);

  await page.locator('#sel-font-scale').selectOption('1.35');
  await page.waitForFunction(() => (window.__prefsCalls || []).some(p => p.fontScale === 1.35));
  assert.equal(await page.locator('#sel-font-scale').inputValue(), '1.35');

  await page.evaluate(() => {
    window.__mockState.uiMode = 'locked';
    window.__mockState.settings.startupLockEnabled = true;
    window.__emit();
  });
  await page.waitForFunction(() => !document.getElementById('view-locked').hidden);
  // atomic-ok: 单页内读取锁屏隔离状态。
  const locked = await page.evaluate(() => ({
    manageHidden: document.getElementById('view-bind-multi').hidden,
    tabbarHidden: document.getElementById('tabbar').hidden,
    text: document.getElementById('unlock-app').textContent.trim(),
  }));
  assert.deepEqual(locked, { manageHidden: true, tabbarHidden: true, text: '使用系统验证解锁' });
  await context.close();
});

test('浏览器 鸿蒙壳：首屏引导替换普通首屏，暂不开启可进绑定页，锁屏时顶栏设置与关锁入口全部隐藏', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无浏览器');
  const dir = path.resolve('harmony/entry/src/main/resources/rawfile');
  const server = staticDirServer(dir, ['shell.html', 'shell.mjs', 'shell.css']);
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); });

  const context = await browser.newContext({ viewport: { width: 420, height: 800 } });
  await context.addInitScript(() => {
    window.__calls = [];
    const state = {
      foldMode: 'outer', unlocked: true, startupReady: true, startupLockEnabled: false, startupGuideNeeded: true,
      fontScale: 1, activeConsoleId: null, pendingBindUri: '', shellOverlayExpanded: false, tabs: [], pushSync: [],
    };
    window.__hmState = state;
    window.nomotoHarmonyShell = {
      getShellState: () => window.__hmState,
      setShellOverlayExpanded: () => ({ ok: true }),
      setDevicePreferences: async prefs => {
        window.__calls.push(prefs);
        if (prefs.startupLockSkip) { state.startupGuideNeeded = false; state.unlocked = true; }
        if (prefs.fontScale) state.fontScale = prefs.fontScale;
        return { ok: true, startupLockEnabled: state.startupLockEnabled, fontScale: state.fontScale };
      },
      getDevicePreferences: async () => ({ startupLockEnabled: state.startupLockEnabled, fontScale: state.fontScale, harmonySelfClassification: 'unconfigured' }),
      getNotificationPermission: async () => ({ ok: true, enabled: true }),
      switchTab() {}, retryTab: async () => ({}), revokeConsole: async () => ({}), listDownloads: async () => ({ files: [] }),
      getActiveConsoleId: () => '',
    };
  });

  const page = await context.newPage();
  await page.goto(`${origin}/shell.html`);
  await page.waitForFunction(() => !document.getElementById('view-startup-guide').hidden);
  // atomic-ok: 单页内读取引导优先与顶栏隐藏状态。
  const guide = await page.evaluate(() => ({
    bindHidden: document.getElementById('view-bind-console').hidden,
    lockedHidden: document.getElementById('view-locked').hidden,
    tabbarHidden: document.getElementById('tabbar').hidden,
  }));
  assert.deepEqual(guide, { bindHidden: true, lockedHidden: true, tabbarHidden: true });

  await page.locator('#btn-startup-lock-skip').click();
  await page.waitForFunction(() => !document.getElementById('view-bind-console').hidden);

  await page.evaluate(() => {
    Object.assign(window.__hmState, { startupGuideNeeded: false, startupLockEnabled: true, unlocked: false });
  });
  await page.waitForFunction(() => !document.getElementById('view-locked').hidden && document.getElementById('tabbar').hidden);
  // atomic-ok: 锁屏纯验证页断言全部在单次页面函数内完成。
  const locked = await page.evaluate(() => ({
    guideHidden: document.getElementById('view-startup-guide').hidden,
    bindHidden: document.getElementById('view-bind-console').hidden,
    settingsBtnVisible: document.getElementById('btn-device-prefs').offsetParent !== null,
    btnText: document.getElementById('btn-unlock-biometric').textContent.trim(),
  }));
  assert.deepEqual(locked, { guideHidden: true, bindHidden: true, settingsBtnVisible: false, btnText: '使用系统验证解锁' });
  await context.close();
});
