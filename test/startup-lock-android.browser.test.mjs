import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { consoleTokenKey } from '../mobile/app/www/shell.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium'; }
  catch { return '无法探测 Playwright Chromium'; }
})();

async function launchBrowser() {
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { return await chromium.launch(options); } catch { /* next */ }
  }
  return null;
}

async function setupBridge(context, { origin, hasCredential = false, seededDeviceToken = null, seededPeerId = null } = {}) {
  const tokenKey = seededPeerId ? consoleTokenKey(origin, seededPeerId) : null;
  await context.addInitScript(({ origin, hasCredential, seededDeviceToken, seededPeerId, tokenKey }) => {
    const KEY = 'e2e.startup.lock';
    const read = () => {
      try { return JSON.parse(localStorage.getItem(KEY) || 'null') || { enabled: false, promptedVersion: '' }; }
      catch { return { enabled: false, promptedVersion: '' }; }
    };
    const write = v => localStorage.setItem(KEY, JSON.stringify(v));
    const keyStore = {
      async nativeGet({ key }) { return { value: localStorage.getItem('ks:' + key) ?? null }; },
      async nativeSet({ key, value }) { localStorage.setItem('ks:' + key, String(value)); return { ok: true }; },
      async nativeRemove({ key }) { localStorage.removeItem('ks:' + key); return { ok: true }; },
      async nativeSessionGet() { return { unlocked: Boolean(window.__sessionUnlocked) }; },
      async nativeSessionSet({ unlocked }) { window.__sessionUnlocked = Boolean(unlocked); return { ok: true }; },
    };
    window.__sessionUnlocked = false;
    window.AutoloopConsoleStorage = keyStore;
    window.Capacitor = { platform: 'android', getPlatform: () => 'android', Plugins: { AutoloopSecureStorage: keyStore } };
    if (seededDeviceToken) {
      const entry = { origin, name: '测试台', peerId: seededPeerId };
      localStorage.setItem('ks:consoles', JSON.stringify([entry]));
      localStorage.setItem('ks:current-console', origin);
      localStorage.setItem('ks:' + tokenKey, seededDeviceToken);
    }
    function consoleTokenKeyLocal(o) { return new URL(o).host + ':device-token'; }

    window.__verifyCalls = 0;
    window.__verifyResult = true;
    window.AutoloopBiometric = {
      isUnprotected: async () => !hasCredential,
      verify: async () => { window.__verifyCalls += 1; return window.__verifyResult !== false; },
      getStartupLock: async () => ({
        ...read(), version: '2.4.3', hasCredential, ok: true,
      }),
      setStartupLock: async (enabled, promptedVersion) => {
        if (enabled && !hasCredential) return { ok: false, message: '请先为设备设置锁屏密码' };
        write({ enabled: Boolean(enabled), promptedVersion: String(promptedVersion || '') });
        return { ok: true, enabled: Boolean(enabled), promptedVersion: String(promptedVersion || '') };
      },
    };
  }, { origin, hasCredential, seededDeviceToken, seededPeerId, tokenKey });
}

const snap = () => {
  const v = id => !document.getElementById(id).hidden;
  return {
    guide: v('startup-guide-card'), loading: v('startup-loading-card'),
    bind: v('bind-card'), unlock: v('unlock-card'), main: v('app-main'),
    guideText: document.getElementById('startup-guide-status').textContent,
    lockStatus: document.getElementById('startup-lock-status').textContent,
  };
};

test('浏览器 Android 首屏：无凭据拒绝开启→暂不开启→同版本直进绑定页→升级版本再弹引导', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无可用浏览器');
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', deviceAuth: createDeviceStore() });
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await setupBridge(context, { origin, hasCredential: false });
  let version = '2.4.3';
  await context.route('**/app-version.json', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version }) }));

  const page = await context.newPage();
  await page.goto(`${origin}/mobile/`);
  await page.waitForFunction(() => !document.getElementById('startup-guide-card').hidden);
  let st = await page.evaluate(snap);
  assert.equal(st.bind, false); assert.equal(st.unlock, false); assert.equal(st.main, false);

  await page.locator('#startup-guide-enable').click();
  await page.waitForFunction(() => document.getElementById('startup-guide-status').textContent === '请先为设备设置锁屏密码');
  st = await page.evaluate(snap);
  assert.equal(st.guide, true, '无凭据开启被拒后留在引导页');

  await page.locator('#startup-guide-skip').click();
  await page.waitForFunction(() => !document.getElementById('bind-card').hidden);
  st = await page.evaluate(snap);
  assert.equal(st.guide, false); assert.equal(st.main, false);

  await page.reload();
  await page.waitForFunction(() => !document.getElementById('bind-card').hidden);
  assert.equal((await page.evaluate(snap)).guide, false, '同版本不再弹引导');

  version = '2.4.4';
  await page.reload();
  await page.waitForFunction(() => !document.getElementById('startup-guide-card').hidden);
});

test('浏览器 Android：开启验证一次直进，冷启动纯解锁不自动弹验证，解锁后可关锁并重启记住', { skip: browserSkip }, async t => {
  const browser = await launchBrowser();
  if (!browser) return t.skip('无可用浏览器');
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore();
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', deviceAuth });
  const origin = await listen(server);
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });
  const seeded = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '浏览器测试机', platform: 'Android' });

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await setupBridge(context, { origin, hasCredential: true, seededDeviceToken: seeded.deviceToken, seededPeerId: 'peer_e2e_android_lock' });
  await context.route('**/app-version.json', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ version: '2.4.3' }) }));

  const page = await context.newPage();
  await page.goto(`${origin}/mobile/`);
  await page.waitForFunction(() => !document.getElementById('startup-guide-card').hidden);
  await page.locator('#startup-guide-enable').click();
  await page.waitForFunction(() => document.getElementById('startup-guide-card').hidden);
  assert.equal(await page.evaluate(() => window.__verifyCalls), 1, '开启时只验证一次');

  await page.reload();
  await page.waitForFunction(() => !document.getElementById('unlock-card').hidden);
  // atomic-ok: 单次 page.evaluate 读取多个节点状态，不跨重建句柄。
  const lockedState = await page.evaluate(() => ({
    guideHidden: document.getElementById('startup-guide-card').hidden,
    bindHidden: document.getElementById('bind-card').hidden,
    mainHidden: document.getElementById('app-main').hidden,
    verifyCalls: window.__verifyCalls,
    btnText: document.getElementById('unlock').textContent,
  }));
  assert.deepEqual(lockedState, { guideHidden: true, bindHidden: true, mainHidden: true, verifyCalls: 0, btnText: '使用系统验证解锁' });

  await page.locator('#unlock').click();
  await page.waitForFunction(() => !document.getElementById('console-picker').hidden);
  await page.locator('#console-picker .console-pick').first().click();
  await page.waitForFunction(() => !document.getElementById('app-main').hidden);
  await page.locator('#open-settings').click();
  await page.waitForFunction(() => !document.getElementById('page-settings').hidden);
  assert.equal(await page.locator('#chk-startup-lock').isChecked(), true);
  await page.locator('#chk-startup-lock').click();
  await page.waitForFunction(() => document.getElementById('startup-lock-status').textContent.includes('已关闭启动锁'));

  await page.reload();
  await page.waitForFunction(() => document.getElementById('startup-loading-card').hidden);
  // atomic-ok: 单页内读取锁卡与主界面状态，不依赖已重建节点引用。
  const afterOff = await page.evaluate(() => ({
    unlockHidden: document.getElementById('unlock-card').hidden,
    guideHidden: document.getElementById('startup-guide-card').hidden,
  }));
  assert.equal(afterOff.unlockHidden, true, '关锁重启后不再弹锁屏');
  assert.equal(afterOff.guideHidden, true, '同版本关锁重启也不弹引导');
});
