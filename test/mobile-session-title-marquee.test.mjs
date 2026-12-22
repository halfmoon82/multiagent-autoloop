import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const longTitle = '会话标题固定一行：检查移动端长标题在窄屏上的完整阅读、匀速滚动与结尾停顿';
const screenshots = new URL('../test-results/mobile-session-title-marquee/', import.meta.url);
mkdirSync(screenshots, { recursive: true });

async function openDetail(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-title-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'test-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  let browser;
  t.after(async () => { await browser?.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  browser = await chromium.launch({ headless: true, ...(existsSync(chromium.executablePath()) ? {} : { channel: 'chrome' }) });
  const page = await browser.newPage({ viewport: { width: 375, height: 812 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const session = { id: 'title-test', title: longTitle, kind: 'normal', status: 'idle', project: '/work/p', messages: [], queue: [] };
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: [session] } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.route('**/api/mobile/api/projects', route => route.fulfill({ json: { projects: [] } }));
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding('admin', { vpn: { route: url, peerId: 'title-peer', fp: 'title-fingerprint' } }).qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-composer-input').waitFor({ state: 'visible' });
  return { page, session, errors, url };
}

const measure = page => page.evaluate(() => {
  const title = document.querySelector('.sessions-detail-title');
  const style = getComputedStyle(title);
  const animation = title.getAnimations({ subtree: true })[0];
  return {
    text: title.textContent, width: title.clientWidth, height: title.getBoundingClientRect().height,
    whiteSpace: style.whiteSpace, lineHeight: parseFloat(style.lineHeight), fontSize: style.fontSize,
    mask: style.maskImage, ellipsis: style.textOverflow,
    animation: animation ? { duration: animation.effect.getTiming().duration, frames: animation.effect.getKeyframes() } : null,
    overflow: document.documentElement.scrollWidth > innerWidth,
  };
});

test('手机标题：375px 单行、匀速滚动与两端停顿，点击查看完整标题', async t => {
  const { page, errors } = await openDetail(t);
  await page.waitForFunction(() => Boolean(document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length));
  const title = await measure(page);
  assert.equal(title.whiteSpace, 'nowrap');
  assert.ok(title.height <= title.lineHeight + 1);
  assert.equal(title.fontSize, '16px');
  assert.equal(title.overflow, false);
  assert.ok(title.animation, '溢出标题应启用动画');
  assert.notEqual(title.mask, 'none');
  const { duration, frames } = title.animation;
  assert.equal(frames[0].transform, frames[1].transform);
  assert.equal(frames[2].transform, frames[3].transform);
  assert.ok(Math.abs(frames[1].offset * duration - 1500) < 1);
  assert.ok(Math.abs((1 - frames[2].offset) * duration - 1500) < 1);
  const distance = Math.abs(parseFloat(frames[2].transform.match(/-?[\d.]+/)[0]));
  assert.ok(Math.abs(distance / ((duration - 3000) / 1000) - 24) < 0.1, '移动速度保持 24px/s');
  const positions = await page.evaluate(() => {
    const animation = document.querySelector('.sessions-detail-title').getAnimations({ subtree: true })[0];
    window.titleAnimationUnderTest = animation;
    animation.pause();
    return [0, 1400, 2500, animation.effect.getTiming().duration - 100].map(time => {
      animation.currentTime = time;
      return new DOMMatrixReadOnly(getComputedStyle(animation.effect.target).transform).m41;
    });
  });
  assert.deepEqual(positions.slice(0, 2), [0, 0]);
  assert.ok(Math.abs(positions[2] + 24) < 0.1);
  assert.ok(Math.abs(positions[3] + distance) < 0.1);
  await page.waitForTimeout(2500); // Cross unchanged detail polling without restarting the animation.
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-detail-title').getAnimations({ subtree: true })[0] === window.titleAnimationUnderTest), true);
  await page.screenshot({ path: fileURLToPath(new URL('title-375.png', screenshots)) });
  await page.locator('.sessions-detail-title').click();
  assert.equal(await page.locator('.sessions-title-dialog p').innerText(), longTitle);
  assert.ok((await measure(page)).height <= title.lineHeight + 1, '查看完整标题不撑高 hero');
  await page.locator('.sessions-title-dialog button').click();
  assert.deepEqual(errors, []);
});

test('手机标题：短标题静止无淡出，标题与窗口变化重测，减弱动态效果时省略', async t => {
  const { page, session, errors } = await openDetail(t);
  session.title = '短标题';
  await page.waitForFunction(() => document.querySelector('.sessions-detail-title')?.textContent === '短标题');
  assert.equal((await measure(page)).animation, null);
  assert.equal((await measure(page)).mask, 'none');
  session.title = '窗口变化后重新测量的会话标题窗口变化后重新测量';
  await page.waitForFunction(() => Boolean(document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length));
  const narrow = await measure(page);
  await page.setViewportSize({ width: 1200, height: 812 });
  await page.waitForFunction(() => !document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length);
  assert.equal((await measure(page)).mask, 'none');
  await page.setViewportSize({ width: 375, height: 812 });
  await page.waitForFunction(() => Boolean(document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length));
  assert.equal((await measure(page)).animation.duration, narrow.animation.duration);
  session.title = longTitle;
  await page.waitForFunction(() => document.querySelector('.sessions-detail-title')?.textContent === '会话标题固定一行：检查移动端长标题在窄屏上的完整阅读、匀速滚动与结尾停顿');
  assert.ok((await measure(page)).animation.duration > narrow.animation.duration, '更长标题增加时间而非提高速度');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.waitForFunction(() => !document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length);
  const reduced = await measure(page);
  assert.equal(reduced.whiteSpace, 'nowrap');
  assert.equal(reduced.ellipsis, 'ellipsis');
  assert.equal(reduced.mask, 'none');
  assert.ok(reduced.height <= reduced.lineHeight + 1);
  await page.screenshot({ path: fileURLToPath(new URL('title-reduced.png', screenshots)) });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForFunction(() => Boolean(document.querySelector('.sessions-detail-title')?.getAnimations({ subtree: true }).length));
  assert.deepEqual(errors, []);
});

test('Android 返回先关闭标题弹层并保留会话详情', async t => {
  const { page } = await openDetail(t);
  await page.locator('.sessions-detail-title').click();
  await page.evaluate(() => window.dispatchEvent(new Event('autoloop:back')));
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-title-dialog').open), false);
  assert.equal(await page.locator('.sessions-composer-input').isVisible(), true);
});

test('桌面网页负例：不加载手机标题跑马灯样式', async t => {
  const { page, url } = await openDetail(t);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(url);
  assert.equal(await page.evaluate(() => [...document.styleSheets].some(sheet => sheet.href?.includes('/mobile/'))), false);
  assert.equal(await page.evaluate(() => [...document.styleSheets].some(sheet => {
    try { return [...sheet.cssRules].some(rule => rule.cssText.includes('sessions-detail-title')); } catch { return false; }
  })), false);
});
