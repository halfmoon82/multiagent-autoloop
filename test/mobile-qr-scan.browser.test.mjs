// 扫码绑定浏览器回归（PR543 审阅第 1 轮）：在真实生产页面（/mobile/）里驱动 app.mjs 的接线，
// 只替换相机（假帧/假流）与绑定接口（路由拦截持有/放行）。只用合成配对码；不碰真实二维码、令牌或设备标识。
// 无 Chromium 时显式跳过（与其他 *.browser.test.mjs 同口径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { encodeQr } from '../public/qr.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const payloadOf = seed => `autoloop://bind?token=${seed.repeat(64)}`;

async function launch() {
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { return await chromium.launch(options); } catch { /* 试下一种 */ }
  }
  return null;
}

async function openBindPage(t, initScript) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-qr-scan-ui-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const browser = await launch();
  if (!browser) { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); t.skip('没有可用的 Chromium/Chrome，跳过浏览器回归'); return null; }
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true })).newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(initScript);
  // 绑定接口：每个请求先登记再持有，由测试逐个放行/拒绝；绝不触达真实绑定。
  const held = [];
  await page.route('**/api/mobile/bind', route => { held.push(route); });
  await page.goto(`${url}/mobile/`);
  await page.locator('#scan-bind').waitFor({ state: 'visible' });
  t.after(async () => { while (held.length) await held.pop().abort().catch(() => {}); });
  return { page, held, pageErrors };
}

// 假相机：read() 每次画当前 window.__qr 的真实 QR 帧；close 计数。open 次数可见。
const fakeCameraInit = () => {
  window.__camera = { opens: 0, closes: 0, qr: null };
  window.AutoloopScanCamera = {
    async open() {
      window.__camera.opens++;
      return {
        read() {
          const matrix = window.__camera.qr;
          if (!matrix) return null;
          const { size, modules } = matrix; const scale = 6; const quiet = 4; const dim = (size + quiet * 2) * scale;
          const canvas = document.createElement('canvas'); canvas.width = dim; canvas.height = dim;
          const context = canvas.getContext('2d', { willReadFrequently: true });
          context.fillStyle = '#fff'; context.fillRect(0, 0, dim, dim); context.fillStyle = '#000';
          for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) context.fillRect((x + quiet) * scale, (y + quiet) * scale, scale, scale);
          return context.getImageData(0, 0, dim, dim);
        },
        close() { window.__camera.closes++; },
      };
    },
  };
};
const setQr = (page, text) => {
  const { size, modules } = encodeQr(text);
  return page.evaluate(matrix => { window.__camera.qr = matrix; }, { size, modules });
};
const state = page => page.evaluate(() => ({
  scanDisabled: document.getElementById('scan-bind').disabled,
  submitDisabled: document.getElementById('bind-submit').disabled,
  videoHidden: document.getElementById('scan-video').hidden,
  scanStatus: document.getElementById('scan-status').textContent,
  bindStatus: document.getElementById('bind-status').textContent,
  opens: window.__camera.opens, closes: window.__camera.closes,
}));

test('浏览器：绑定请求在途时不能开始新扫码，旧请求结果不会盖掉新状态，也不会丢弃第二个码', async t => {
  const ctx = await openBindPage(t, fakeCameraInit);
  if (!ctx) return;
  const { page, held, pageErrors } = ctx;
  await setQr(page, payloadOf('a'));
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled === true);
  await page.waitForFunction(() => document.getElementById('scan-video').hidden === true);
  assert.equal(held.length, 1, '第一个码已提交一次');
  let snapshot = await state(page);
  assert.equal(snapshot.scanDisabled, true, '绑定请求在途期间扫码按钮必须保持禁用');
  assert.equal(snapshot.closes, 1);
  // 在途期间强行触发第二次扫码（绕过 disabled 的点击也必须无效）。
  await setQr(page, payloadOf('b'));
  await page.evaluate(() => { const button = document.getElementById('scan-bind'); button.disabled = false; button.click(); });
  await page.waitForTimeout(300);
  snapshot = await state(page);
  assert.equal(snapshot.opens, 1, '在途期间不得再打开相机');
  assert.equal(held.length, 1, '在途期间不得出现被吞掉的第二个绑定请求');
  assert.ok(!/绑定未完成/.test(snapshot.scanStatus), '不得把第二个码误报成绑定失败');
  // 放行第一个请求：成功后恢复正常，状态行里不留失败文案。
  await page.evaluate(() => { document.getElementById('scan-bind').disabled = true; });
  await held.shift().fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deviceToken: 'synthetic-device-token' }) });
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('绑定成功'));
  assert.equal(pageErrors.length, 0, JSON.stringify(pageErrors));
});

test('浏览器：绑定网络失败后失败原因留在状态行，之后才允许重新扫码并只提交一次', async t => {
  const ctx = await openBindPage(t, fakeCameraInit);
  if (!ctx) return;
  const { page, held, pageErrors } = ctx;
  await setQr(page, payloadOf('c'));
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled === true);
  assert.equal((await state(page)).scanDisabled, true);
  await held.shift().fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('绑定未完成'));
  const snapshot = await state(page);
  assert.equal(snapshot.scanDisabled, false, '请求落定后才重新开放扫码');
  assert.equal(snapshot.submitDisabled, false);
  assert.ok(!snapshot.bindStatus.includes('绑定成功'), '失败时不得出现成功信号');
  // 重新扫码：只提交一次，成功后失败文案被清掉。
  await setQr(page, payloadOf('d'));
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled === true);
  assert.equal(held.length, 1);
  await held.shift().fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ deviceToken: 'synthetic-device-token' }) });
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('绑定成功'));
  assert.equal(await page.evaluate(() => document.getElementById('scan-status').textContent), '');
  assert.equal(pageErrors.length, 0, JSON.stringify(pageErrors));
});

// 真实相机桥（createUserMediaCamera）+ 真实 <video>：pagehide 打断挂起的 play、重启，旧 play 迟到不得清空新预览。
test('浏览器：play 挂起时离开页面再重新扫码，旧启动晚归不清空新预览也不重复停轨', async t => {
  const ctx = await openBindPage(t, () => {
    window.__media = { opens: 0, stops: [] };
    window.__plays = [];
    navigator.mediaDevices.getUserMedia = async () => {
      const index = window.__media.opens++;
      const canvas = document.createElement('canvas'); canvas.width = 16; canvas.height = 16;
      canvas.getContext('2d').fillRect(0, 0, 16, 16);
      const stream = canvas.captureStream(5);
      window.__media.stops[index] = 0;
      for (const track of stream.getTracks()) { const stop = track.stop.bind(track); track.stop = () => { window.__media.stops[index]++; stop(); }; }
      window.__media[`stream${index}`] = stream;
      return stream;
    };
    HTMLVideoElement.prototype.play = function play() {
      // 第一次启动的 play 挂起，直到测试放行；之后的 play 立即完成。
      if (window.__plays.length === 0) return new Promise(resolve => { window.__plays.push(resolve); });
      window.__plays.push(null); return Promise.resolve();
    };
  });
  if (!ctx) return;
  const { page, pageErrors } = ctx;
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => window.__media.opens === 1 && document.getElementById('scan-video').srcObject === window.__media.stream0);
  await page.evaluate(() => { window.dispatchEvent(new Event('pagehide')); });
  assert.deepEqual(await page.evaluate(() => window.__media.stops), [1], '离开页面立即停掉旧流');
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => window.__media.opens === 2 && document.getElementById('scan-video').srcObject === window.__media.stream1);
  await page.evaluate(() => { window.__plays[0](); }); // 旧启动的 play 迟到
  await page.waitForTimeout(150);
  const result = await page.evaluate(() => ({
    sameAsNew: document.getElementById('scan-video').srcObject === window.__media.stream1,
    stops: window.__media.stops, hidden: document.getElementById('scan-video').hidden,
  }));
  assert.equal(result.sameAsNew, true, '新相机的预览不得被旧启动清空');
  assert.deepEqual(result.stops, [1, 0], '旧轨道只停一次，新轨道仍在运行');
  assert.equal(result.hidden, false);
  await page.evaluate(() => { window.dispatchEvent(new Event('beforeunload')); });
  assert.deepEqual(await page.evaluate(() => window.__media.stops), [1, 1]);
  assert.equal(pageErrors.length, 0, JSON.stringify(pageErrors));
});
