import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const pluginsPath = '/api/mobile/session-plugins';
const panelHtml = `<!doctype html><output id="isolation"></output><script>
  let isolated = false;
  try { void parent.document.body; } catch { isolated = window.origin === 'null'; }
  fetch('/api/session-plugins').catch(() => {
    document.querySelector('#isolation').textContent = isolated ? 'isolated' : 'same origin';
  });
  parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize' }, '*');
  addEventListener('message', ({ data }) => {
    if (data.id === 1 && data.result?.hostInfo.name === 'NoMoTo') {
      parent.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'draw' } }, '*');
    }
    if (data.id === 2 && data.result?.ok) document.body.dataset.bridge = 'working';
  });
</script>`;

async function fixture(t) {
  const root = mkdtempSync(path.join(process.cwd(), '.session-layout-test-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], rules: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const plugin = { id: 'canvas', name: '画板', enabled: false, hasPanel: true, toolsCount: 1, command: 'private-command' };
  const tickets = new Map();
  const calls = [];
  let panelBroken = false;
  const service = {
    list: () => [plugin],
    async setPluginEnabled(id, enabled) { assert.equal(id, plugin.id); plugin.enabled = enabled; return plugin; },
    async discoverPlugin() { return { plugin, resources: [{ uri: 'private-resource' }] }; },
    async reconnectPlugin() { panelBroken = false; return { plugin }; },
    async loadPanel(id, opts) {
      assert.equal(id, plugin.id);
      assert.equal(opts, undefined);
      if (panelBroken) throw new Error('private failure');
      return { plugin, html: panelHtml };
    },
    async callTool(id, body, opts) {
      assert.equal(id, plugin.id);
      calls.push({ body, opts });
      return { ok: true };
    },
    createPanelFrameTicket(id, loaded) {
      const token = 'a'.repeat(48);
      tickets.set(token, loaded);
      return { frameUrl: `/api/session-plugins/${id}/panel-frame?token=${token}` };
    },
    redeemPanelFrameTicket(id, token) {
      const entry = tickets.get(token);
      tickets.delete(token);
      return id === plugin.id ? entry : null;
    },
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'test-owner-secret', host: '127.0.0.1', root, deviceAuth, sessionPlugins: service });
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    hub.server.closeAllConnections();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  return { url, deviceAuth, plugin, calls, breakPanel: () => { panelBroken = true; } };
}

test('设备插件路由隔离配置，限定启停、默认面板与工具调用', async t => {
  const { url, deviceAuth, calls } = await fixture(t);
  const bound = await fetch(url + '/api/mobile/bind', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: deviceAuth.createBinding().token, name: '测试设备', platform: 'Android' }),
  });
  assert.equal(bound.status, 201);
  const { deviceToken } = await bound.json();
  const headers = { 'x-console-request': '1', 'x-device-token': deviceToken, 'content-type': 'application/json' };
  const request = (suffix = '', body, extra = {}) => fetch(url + pluginsPath + suffix, {
    method: body === undefined ? 'GET' : 'POST', headers: { ...headers, ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  assert.equal((await request('', undefined, { 'x-device-token': 'invalid' })).status, 401);
  assert.equal((await request('', undefined, { 'x-console-request': '0' })).status, 403);
  assert.equal((await request('/canvas/enabled', { enabled: true }, { origin: 'https://other.example' })).status, 403);
  const listed = await request();
  assert.equal(listed.status, 200);
  assert.deepEqual(await listed.json(), { plugins: [{ id: 'canvas', name: '画板', enabled: false, hasPanel: true, toolsCount: 1 }] });
  assert.equal((await request('/canvas/panel', {})).status, 403);
  assert.equal((await request('/canvas/enabled', { enabled: 'true' })).status, 400);
  assert.equal((await request('/canvas/enabled', { enabled: true, command: 'other' })).status, 400);
  assert.equal((await request('/canvas/enabled', { enabled: true })).status, 200);
  assert.equal((await request('/canvas/panel', { uri: 'ui://other' })).status, 400);
  assert.doesNotMatch(await (await request('/canvas/discover', {})).text(), /private-resource|private-command/);
  const panel = await request('/canvas/panel', {});
  assert.equal(panel.status, 200);
  const { html } = await panel.json();
  assert.match(html, /<meta http-equiv="Content-Security-Policy"[^>]*default-src 'none'[^>]*connect-src 'none'[\s\S]*<script>/);
  assert.equal((await request('/canvas/call', { name: 'draw', arguments: {} })).status, 200);
  assert.deepEqual(calls, [{ body: { name: 'draw', arguments: {} }, opts: { panelOnly: true } }]);
  assert.equal((await request('/canvas/reconnect', {})).status, 200);
});

const channel = process.env.AUTOLOOP_TEST_BROWSER_CHANNEL;
const browserSkip = !channel && !existsSync(chromium.executablePath()) && 'Chromium 未安装';

async function browserPage(t, options) {
  const profile = mkdtempSync(path.join(process.cwd(), '.session-layout-profile-'));
  let context;
  t.after(async () => {
    try { await context?.close(); } finally { rmSync(profile, { recursive: true, force: true }); }
  });
  context = await chromium.launchPersistentContext(profile, { ...options, channel, timeout: 12000 });
  const page = context.pages()[0];
  page.setDefaultTimeout(8000);
  return page;
}

test('浏览器：宽屏会话左栏持久收起，与插件面板四态独立', { skip: browserSkip }, async t => {
  const { url } = await fixture(t);
  const page = await browserPage(t, { viewport: { width: 1760, height: 940 } });
  await page.goto(url);
  await page.locator('[data-view="sessions"]').click();
  assert.equal(await page.evaluate(() => document.querySelector('main').clientWidth), 1760);
  const sidebar = page.locator('#session-sidebar');
  const rail = page.locator('#session-sidebar-rail');
  const pane = page.locator('#session-plugin-pane');
  await expect(sidebar).toBeVisible();
  await expect(pane).toBeHidden();
  await page.locator('#session-sidebar-toggle').click();
  await expect(sidebar).toBeHidden();
  await expect(rail).toBeFocused();
  await page.locator('#session-plugins-entry').click();
  await expect(pane).toBeVisible();
  await expect(sidebar).toBeHidden();
  await rail.click();
  await expect(sidebar).toBeVisible();
  await expect(pane).toBeVisible();
  await page.locator('#session-sidebar-toggle').click();
  await page.reload();
  await page.locator('[data-view="sessions"]').click();
  await expect(rail).toBeVisible();
  await expect(sidebar).toBeHidden();
});

async function swipe(page, cdp, selector, dx) {
  const { x, y, hit, metrics } = await page.evaluate(target => {
    const rect = document.querySelector(target).getBoundingClientRect();
    const x = Math.round(rect.left + rect.width / 2);
    const y = Math.round(rect.top + rect.height / 2);
    const el = document.elementFromPoint(x, y);
    return { x, y, hit: el?.closest(target) === document.querySelector(target), metrics: [el?.className, rect.toJSON(), window.innerHeight] };
  }, selector);
  assert.equal(hit, true, JSON.stringify(metrics));
  for (const [type, offset] of [['touchStart', 0], ['touchMove', dx / 2], ['touchMove', dx], ['touchEnd', 0]]) {
    await cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ id: 1, x: x + offset, y }] });
  }
}

test('浏览器：手机会话按已启用面板激活横滑，沙箱运行后可回对话保留草稿', { skip: browserSkip }, async t => {
  const { url, deviceAuth, calls, breakPanel } = await fixture(t);
  const page = await browserPage(t, { viewport: { width: 390, height: 844 }, hasTouch: true });
  const cdp = await page.context().newCDPSession(page);
  await page.addInitScript(() => {
    let stored;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  const sessions = [{ id: 'sess-a', kind: 'normal', status: 'idle', project: '/work/test', prompt: '调研画板', messages: [] }];
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions } }));
  const outer = await page.goto(url + '/mobile/');
  assert.match(outer.headers()['content-security-policy'], /script-src 'self'/);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await expect(page.locator('#bind-status')).toContainText('绑定成功');
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item[data-session-id="sess-a"]').first().click();
  const chat = page.locator('.sessions-message-window');
  const pages = page.locator('.sessions-plugin-toggle');
  const composer = page.locator('.sessions-composer textarea');
  const pluginTab = pages.getByRole('button', { name: '插件' });
  const chatTab = pages.getByRole('button', { name: '对话' });
  const panel = page.locator('.sessions-plugin-panel');
  await expect(pages).toBeHidden();
  await swipe(page, cdp, '.sessions-message-window', -100);
  await expect(chat).toBeVisible();
  await composer.fill('保留草稿');
  await page.getByRole('button', { name: '会话插件' }).click();
  await page.getByRole('checkbox', { name: '启用画板' }).click();
  await expect(page.getByRole('checkbox', { name: '停用画板' })).toBeChecked();
  await page.getByRole('button', { name: '关闭插件管理' }).click();
  await expect(pages).toBeVisible();
  await page.evaluate(() => {
    const code = document.createElement('pre');
    code.style.cssText = 'width:220px;overflow-x:auto;white-space:pre';
    code.textContent = 'code '.repeat(100);
    document.querySelector('.sessions-message-window').append(code);
  });
  await swipe(page, cdp, '.sessions-message-window pre', -100);
  await expect(chatTab).toHaveAttribute('aria-pressed', 'true');
  await page.evaluate(() => document.querySelector('.sessions-message-window pre').remove());
  await swipe(page, cdp, '.sessions-message-window', -100);
  await expect(pluginTab).toHaveAttribute('aria-pressed', 'true');
  const frame = panel.locator('iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(panel.frameLocator('iframe').locator('#isolation')).toHaveText('isolated');
  await expect(panel.frameLocator('iframe').locator('body')).toHaveAttribute('data-bridge', 'working');
  assert.equal(calls.length, 1);
  await page.waitForFunction(() => {
    const rect = document.querySelector('.sessions-plugin-toggle').getBoundingClientRect();
    return rect.left >= 0 && rect.right <= innerWidth;
  });
  await swipe(page, cdp, '.sessions-plugin-toggle', 60);
  await expect(chatTab).toHaveAttribute('aria-pressed', 'true');
  await expect(composer).toHaveValue('保留草稿');
  await pluginTab.click();
  await expect(panel.frameLocator('iframe').locator('body')).toHaveAttribute('data-bridge', 'working');
  assert.equal(calls.length, 1);
  await page.evaluate(() => window.dispatchEvent(new Event('autoloop:back')));
  await expect(chatTab).toHaveAttribute('aria-pressed', 'true');
  await expect(composer).toHaveValue('保留草稿');
  await page.getByRole('button', { name: '会话插件' }).click();
  await page.getByRole('checkbox', { name: '停用画板' }).click();
  await expect(pages).toBeHidden();
  await page.getByRole('checkbox', { name: '启用画板' }).click();
  await expect(page.getByRole('checkbox', { name: '停用画板' })).toBeChecked();
  await page.getByRole('button', { name: '关闭插件管理' }).click();
  breakPanel();
  await pluginTab.click();
  await expect(panel.getByRole('button', { name: '重新连接插件' })).toBeVisible();
  await chatTab.click();
  await expect(composer).toHaveValue('保留草稿');
});
