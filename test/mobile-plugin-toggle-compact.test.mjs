import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const source = readFileSync(new URL('../mobile/app/www/pages/sessions.mjs', import.meta.url), 'utf8');
test('mobile session detail removes the standalone plugin pager row', () => {
  assert.equal(source.includes('sessions-plugin-pages'), false, 'standalone pager must be removed');
  assert.equal(source.includes('sessions-plugin-toggle'), true);
});

const channel = process.env.AUTOLOOP_TEST_BROWSER_CHANNEL;
const skip = !channel && !existsSync(chromium.executablePath()) && 'Playwright Chromium unavailable';
test('compact plugin toggle stays in the active context strip at phone widths', { skip }, async t => {
  const root = mkdtempSync(path.join(process.cwd(), '.mobile-plugin-toggle-'));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'test-owner', root, rulesFile, deviceAuth, projectRoots: [] });
  const url = await listen(server);
  const browser = await chromium.launch({ channel, headless: true });
  t.after(async () => {
    await browser.close();
    server.closeAllConnections();
    hub.server.closeAllConnections();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  const page = await browser.newPage({ viewport: { width: 360, height: 800 }, hasTouch: true });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const pluginName = 'Fingerprint Expert Workbench with a very long panel name';
  let panelEnabled = false;
  let broken = false;
  await page.route('**/api/mobile/session-plugins', route => route.fulfill({ json: { plugins: [
    { id: 'tools', name: 'Tools only', enabled: true, hasPanel: false },
    { id: 'canvas', name: pluginName, enabled: panelEnabled, hasPanel: true },
  ] } }));
  await page.route('**/api/mobile/session-plugins/canvas/panel', route => route.fulfill(broken
    ? { status: 502, json: { error: 'fixture unavailable' } }
    : { json: { frameUrl: `/api/session-plugins/canvas/panel-frame?token=${'a'.repeat(48)}` } }));
  await page.route('**/api/session-plugins/canvas/panel-frame?*', route => route.fulfill({
    contentType: 'text/html', body: '<!doctype html><p>Panel fixture</p>',
  }));
  const sessions = [{ id: 'compact-session', kind: 'normal', status: 'idle',
    project: '/work/a-project-name-that-is-far-too-long-for-a-360-pixel-phone-screen',
    prompt: 'Compact toggle fixture', messages: [] }];
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions } }));
  await page.addInitScript(() => {
    let stored;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(url + '/mobile/');
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await expect(page.locator('#bind-status')).toContainText('绑定成功');
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item[data-session-id="compact-session"]').first().click();
  const toggle = page.locator('.sessions-plugin-toggle');
  await expect(page.locator('.sessions-plugin-entry')).toBeVisible();
  await expect(toggle).toBeHidden();
  const plainStyle = await page.evaluate(() => {
    const bar = document.querySelector('.sessions-context-bar');
    return { display: getComputedStyle(bar).display, padding: getComputedStyle(bar).padding };
  });
  assert.deepEqual(plainStyle, { display: 'block', padding: '8.8px 11.2px' });
  await page.locator('.sessions-composer-input').fill('Keep this draft');
  panelEnabled = true;
  await page.locator('.sessions-back').first().click();
  await page.locator('.sessions-item[data-session-id="compact-session"]').first().click();
  await expect(toggle).toBeVisible();
  await expect(page.locator('.sessions-chat-page .sessions-context-bar [role="group"]')).toHaveCount(1);
  await expect(page.locator('.sessions-plugin-pages')).toHaveCount(0);
  await page.locator('.sessions-composer-input').fill('Keep this draft');
  const artifacts = process.env.AUTOLOOP_TEST_ARTIFACTS;
  if (artifacts) mkdirSync(artifacts, { recursive: true });
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 800 });
    await page.waitForFunction(() => document.querySelector('.sessions-plugin-track')
      .getAnimations().every(animation => animation.playState !== 'running'));
    const layout = await page.evaluate(() => {
      const bar = document.querySelector('.sessions-chat-page .sessions-context-bar');
      const text = bar.querySelector('.sessions-context-text');
      const group = bar.querySelector('[role="group"]');
      const rect = group.getBoundingClientRect();
      const buttons = [...group.querySelectorAll('button')].map(button => {
        const box = button.getBoundingClientRect();
        const extra = getComputedStyle(button, '::after');
        const x = box.left + box.width / 2;
        return { width: box.width, height: box.height, hitHeight: parseFloat(extra.height),
          hit: [box.top - 9.5, box.bottom + 9.5].every(y => document.elementFromPoint(x, y)?.closest('button') === button) };
      });
      return { height: rect.height, right: rect.right, barRight: bar.getBoundingClientRect().right,
        textRight: text.getBoundingClientRect().right, left: rect.left,
        ellipsis: getComputedStyle(text).textOverflow, clipped: text.scrollWidth > text.clientWidth,
        font: getComputedStyle(group.querySelector('button')).fontSize, contextFont: getComputedStyle(bar).fontSize,
        overflow: document.documentElement.scrollWidth > innerWidth, buttons };
    });
    assert.ok(layout.height >= 26 && layout.height <= 30, JSON.stringify(layout));
    assert.ok(layout.right <= layout.barRight && layout.textRight <= layout.left);
    assert.equal(layout.ellipsis, 'ellipsis');
    assert.equal(layout.clipped, true);
    assert.equal(layout.font, layout.contextFont);
    assert.equal(layout.overflow, false);
    for (const button of layout.buttons) {
      assert.ok(button.width >= 44 && button.height <= 28 && button.hitHeight >= 44, JSON.stringify(button));
      assert.equal(button.hit, true, `expanded hit target must receive touches: ${JSON.stringify(button)}`);
    }
    if (artifacts) await page.screenshot({ path: path.join(artifacts, `chat-${width}.png`) });
    await toggle.getByRole('button', { name: '插件', exact: true }).click();
    await expect(page.locator('.sessions-plugin-context .sessions-context-text')).toHaveText(`插件 · ${pluginName}`);
    await expect(page.locator('.sessions-plugin-context [role="group"]')).toHaveCount(1);
    await expect(toggle.getByRole('button', { name: '插件', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.frameLocator('.sessions-plugin-panel iframe').locator('p')).toHaveText('Panel fixture');
    await page.waitForFunction(() => document.querySelector('.sessions-plugin-track')
      .getAnimations().every(animation => animation.playState !== 'running'));
    const panelSize = await page.evaluate(() => {
      const rect = document.querySelector('.sessions-plugin-panel iframe').getBoundingClientRect();
      return { width: rect.width, height: rect.height, left: rect.left, right: rect.right };
    });
    assert.ok(panelSize.width > 250 && panelSize.height > 100 && panelSize.left >= 0 && panelSize.right <= width, JSON.stringify(panelSize));
    if (artifacts) await page.screenshot({ path: path.join(artifacts, `plugin-${width}.png`) });
    await toggle.getByRole('button', { name: '对话', exact: true }).click();
    await expect(toggle.getByRole('button', { name: '对话', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.sessions-composer-input')).toHaveValue('Keep this draft');
  }
  // Changing catalog scope forces panel reload; errors must leave the return toggle intact.
  broken = true;
  await page.locator('.sessions-back').first().click();
  await page.locator('.sessions-item[data-session-id="compact-session"]').first().click();
  await expect(toggle).toBeVisible();
  await toggle.getByRole('button', { name: '插件', exact: true }).click();
  await expect(page.getByRole('button', { name: '重新连接插件' })).toBeVisible();
  await expect(page.locator('.sessions-plugin-context [role="group"]')).toHaveCount(1);
  await toggle.getByRole('button', { name: '对话', exact: true }).click();
  await expect(page.locator('.sessions-composer-input')).toBeVisible();
  assert.deepEqual(errors, []);
});
