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
import { decodeQrMatrix } from './qr-helpers.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const payloadOf = seed => `autoloop://bind?token=${seed.repeat(64)}`;

const nativeInit = () => {
  window.Capacitor = {};
  window.__native = { calls: [], replies: [], webOpens: 0 };
  window.AutoloopQrScan = Object.fromEntries(['startCamera', 'pickImage'].map(method => [method, () => {
    window.__native.calls.push(method);
    return new Promise(resolve => window.__native.replies.push(resolve));
  }]));
  window.AutoloopScanCamera = { open() { window.__native.webOpens++; throw new Error('must use native'); } };
};

async function launch() {
  for (const options of [{ headless: true }, { headless: true, channel: 'chrome' }]) {
    try { return await chromium.launch(options); } catch { /* 试下一种 */ }
  }
  return null;
}

async function openBindPage(t, initScript, { keyed = false, publicHost = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-qr-scan-ui-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, publicHost, projectRoots: [root] });
  const url = await listen(server);
  const browser = await launch();
  if (!browser) { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); t.skip('没有可用的 Chromium/Chrome，跳过浏览器回归'); return null; }
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, bypassCSP: true })).newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(initScript);
  if (keyed) await page.addInitScript(() => {
    window.__keys = {};
    window.AutoloopConsoleStorage = {
      async nativeGet({ key }) { return { value: window.__keys[key] ?? null }; },
      async nativeSet({ key, value }) { window.__keys[key] = value; return {}; },
      async nativeRemove({ key }) { delete window.__keys[key]; return {}; },
    };
  });
  // 绑定接口：每个请求先登记再持有，由测试逐个放行/拒绝；绝不触达真实绑定。
  const held = [];
  await page.route('**/api/mobile/bind', route => { held.push(route); });
  await page.goto(`${url}/mobile/`);
  await page.locator('#scan-bind').waitFor({ state: 'visible' });
  if (keyed) await page.waitForFunction(() => document.getElementById('base-url').value === '');
  t.after(async () => { while (held.length) await held.pop().abort().catch(() => {}); });
  return { page, held, pageErrors, url, deviceAuth };
}

for (const mode of ['camera', 'album', 'paste']) for (const keyed of [true, false]) {
  test(`自包含码：${mode} / ${keyed ? '多控制台' : '单控制台'} 覆盖空白或错误地址，仅向码内 origin 提交 token`, async t => {
    const ctx = await openBindPage(t, nativeInit, { keyed }); if (!ctx) return;
    const { page, held, deviceAuth, url, pageErrors } = ctx;
    const target = 'https://console.example.com:8443';
    const qr = deviceAuth.createBinding('admin', { origin: target });
    await page.locator('#base-url').fill(keyed ? '' : 'https://wrong.example.com/not-root');
    // 覆盖运行壳残留的地址：新码必须比该值优先。
    await page.evaluate(() => { window.AutoloopConsoleBase = 'https://stale.example.com'; });
    if (mode === 'paste') {
      await page.locator('#bind-payload').fill(qr.qrPayload);
      await page.locator('#bind-submit').click();
    } else {
      await page.locator(mode === 'camera' ? '#scan-bind' : '#album-bind').click();
      await page.waitForFunction(() => window.__native.replies.length === 1);
      await page.evaluate(text => window.__native.replies.shift()({ text }), qr.qrPayload);
    }
    await page.waitForFunction(() => document.getElementById('bind-submit').disabled && document.getElementById('base-url').value === 'https://console.example.com:8443');
    await page.waitForTimeout(100);
    assert.equal(held.length, 1);
    const route = held.shift();
    assert.equal(route.request().url(), `${target}/api/mobile/bind`);
    const body = route.request().postDataJSON();
    assert.deepEqual(body, { token: qr.token, name: 'Android 设备', platform: 'Android' });
    // 测试进程转发至假服务器；页面仍收到来自码内 origin 的响应，不访问公网。
    const response = await fetch(`${url}/api/mobile/bind`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: JSON.stringify(body) });
    assert.equal(response.status, 201);
    await route.fulfill({ status: response.status, contentType: 'application/json', headers: { 'access-control-allow-origin': '*' }, body: await response.text() });
    await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('绑定成功'));
    assert.equal(deviceAuth.listDevices().length, 1);
    assert.equal(held.length, 0);
    if (keyed) {
      const keys = await page.evaluate(() => window.__keys);
      assert.equal(keys['current-console'], target);
      assert.equal(JSON.parse(keys.consoles)[0].origin, target);
      assert.ok(keys['console.example.com:8443:device-token']);
      assert.ok(!keys['stale.example.com:device-token']);
    } else assert.equal(await page.evaluate(() => window.AutoloopConsoleBase), target);
    assert.deepEqual(pageErrors, []);
  });
}

test('旧码缺地址给兼容提示并聚焦地址，补齐后仍能绑定；错误码不回显', async t => {
  const ctx = await openBindPage(t, nativeInit, { keyed: true }); if (!ctx) return;
  const { page, held } = ctx;
  await page.locator('#bind-payload').fill(payloadOf('a'));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('旧版绑定码'));
  assert.equal(await page.evaluate(() => document.activeElement.id), 'base-url');
  assert.equal(held.length, 0);
  await page.locator('#base-url').fill(ctx.url);
  await page.locator('#bind-submit').click();
  await page.waitForTimeout(100);
  assert.equal(held.length, 1);
  await held.shift().fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ error: 'expired' }) });
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('已过期'));
  const malicious = `https://console.example.com/mobile/#bind=${'b'.repeat(64)}&x=1`;
  await page.locator('#bind-payload').fill(malicious);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status').textContent.includes('完整'));
  assert.equal(held.length, 0);
  assert.ok(!(await page.locator('#bind-status').textContent()).includes('b'.repeat(64)));
});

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
  await page.locator('#base-url').fill('https://wrong.example.com/not-root');
  await setQr(page, `${ctx.url}/mobile/#bind=${'a'.repeat(64)}`);
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled === true);
  await page.waitForFunction(() => document.getElementById('scan-video').hidden === true);
  assert.equal(held.length, 1, '第一个码已提交一次');
  assert.equal(held[0].request().url(), `${ctx.url}/api/mobile/bind`);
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

test('原生页面：相机/相册/手工共用忙守卫，Activity 暂停不取消，取消后重试可绑定', async t => {
  const ctx = await openBindPage(t, nativeInit); if (!ctx) return;
  const { page, held, pageErrors } = ctx;
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => window.__native.calls.length === 1);
  assert.deepEqual(await page.evaluate(() => ['scan-bind', 'album-bind', 'bind-submit'].map(id => document.getElementById(id).disabled)), [true, true, true]);
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    document.getElementById('bind-payload').value = 'a'.repeat(64);
    for (const id of ['album-bind', 'bind-submit', 'scan-bind']) { const b = document.getElementById(id); b.disabled = false; b.click(); }
  });
  assert.equal(held.length, 0); assert.equal(await page.evaluate(() => window.__native.calls.length), 1);
  await page.evaluate(() => window.__native.replies.shift()({ cancelled: true }));
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('已取消'));
  await page.locator('#album-bind').click();
  await page.waitForFunction(() => window.__native.calls.length === 2);
  await page.evaluate(text => window.__native.replies.shift()({ text }), payloadOf('b'));
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled && document.getElementById('scan-status').textContent.includes('正在绑定'));
  assert.equal(held.length, 1);
  await page.evaluate(() => { for (const id of ['album-bind', 'scan-bind', 'bind-submit']) { const b = document.getElementById(id); b.disabled = false; b.click(); } });
  assert.equal(held.length, 1); assert.equal(await page.evaluate(() => window.__native.calls.length), 2);
  await held.shift().fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('绑定未完成'));
  assert.equal(await page.evaluate(() => window.__native.webOpens), 0);
  assert.deepEqual(pageErrors, []);
});

test('原生页面：导航取消丢弃晚回调，图片错误/多码/权限拒绝可见且不绑定', async t => {
  const ctx = await openBindPage(t, nativeInit); if (!ctx) return;
  const { page, held, pageErrors } = ctx;
  await page.locator('#album-bind').click();
  await page.waitForFunction(() => window.__native.calls.length === 1);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => window.__native.calls.length === 2);
  await page.evaluate(text => window.__native.replies.shift()({ text }), payloadOf('c'));
  assert.equal(held.length, 0);
  await page.evaluate(() => window.__native.replies.shift()({ error: 'PERMISSION_DENIED' }));
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('权限被拒绝'));
  for (const [error, expected] of [['AMBIGUOUS', '多个'], ['NO_QR', '没有识别'], ['IMAGE_ERROR', '无法读取'], ['INVALID_BIND', '不是有效']]) {
    await page.locator('#album-bind').click();
    await page.waitForFunction(() => window.__native.replies.length === 1);
    await page.evaluate(error => window.__native.replies.shift()({ error }), error);
    await page.waitForFunction(expected => document.getElementById('scan-status').textContent.includes(expected), expected);
  }
  assert.equal(held.length, 0); assert.deepEqual(pageErrors, []);
});

test('原生页面：桥缺失或拒绝均有提示，绝不回退 WebView 相机', async t => {
  const ctx = await openBindPage(t, () => {
    window.Capacitor = {}; window.__webOpens = 0;
    window.AutoloopScanCamera = { open() { window.__webOpens++; } };
  }); if (!ctx) return;
  const { page, held } = ctx;
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('组件不可用'));
  await page.evaluate(() => { window.AutoloopQrScan = { startCamera: async () => { throw new Error('private-detail'); } }; });
  await page.locator('#scan-bind').click();
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('扫码失败'));
  assert.equal(await page.evaluate(() => window.__webOpens), 0); assert.equal(held.length, 0);
});

test('浏览器相册：合成图片本地识别后仅提交绑定码，取消不提交，页面没有溢出', async t => {
  const ctx = await openBindPage(t, () => {}); if (!ctx) return;
  const { page, held, pageErrors } = ctx;
  page.on('filechooser', () => {});
  await page.locator('#album-bind').click();
  await page.waitForFunction(() => document.querySelector('input[accept="image/*"]'));
  await page.evaluate(() => document.querySelector('input[accept="image/*"]').dispatchEvent(new Event('cancel')));
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('已取消'));
  assert.equal(held.length, 0);
  await page.locator('#album-bind').click();
  await page.waitForFunction(() => document.querySelector('input[accept="image/*"]'));
  await page.locator('#base-url').fill('');
  const { size, modules } = encodeQr(`${ctx.url}/mobile/#bind=${'e'.repeat(64)}`);
  const dataUrl = await page.evaluate(({ size, modules }) => {
    const dim = (size + 8) * 8; const canvas = document.createElement('canvas'); canvas.width = canvas.height = dim;
    const ctx = canvas.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, dim, dim); ctx.fillStyle = '#000';
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (modules[y][x]) ctx.fillRect((x + 4) * 8, (y + 4) * 8, 8, 8);
    return canvas.toDataURL('image/png');
  }, { size, modules });
  await page.locator('input[accept="image/*"]').setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(dataUrl.split(',')[1], 'base64') });
  await page.waitForFunction(() => !document.getElementById('scan-status').textContent.includes('正在选择'));
  assert.match(await page.locator('#scan-status').textContent(), /正在绑定/);
  await page.waitForFunction(() => document.getElementById('bind-submit').disabled && document.getElementById('scan-status').textContent.includes('正在绑定'));
  assert.equal(held.length, 1);
  const body = held[0].request().postDataJSON();
  assert.equal(held[0].request().url(), `${ctx.url}/api/mobile/bind`);
  assert.equal(body.token, 'e'.repeat(64));
  assert.ok(!JSON.stringify(body).includes('image/png'));
  await held.shift().fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  await page.waitForFunction(() => document.getElementById('scan-status').textContent.includes('绑定未完成'));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.resolve('work/native-scan-mobile.png'), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.screenshot({ path: path.resolve('work/native-scan-desktop.png'), fullPage: true });
  assert.deepEqual(pageErrors, []);
});

test('新码绑定失败明确区分过期、无效、已用与网络错误，不回显 token 或误报成功', async t => {
  const ctx = await openBindPage(t, nativeInit, { keyed: true }); if (!ctx) return;
  const { page, held } = ctx;
  const text = `${ctx.url}/mobile/#bind=${'f'.repeat(64)}`;
  for (const [status, expected] of [[410, '已过期'], [400, '无效'], [409, '已使用'], [null, '无法连接']]) {
    await page.locator('#album-bind').click();
    await page.waitForFunction(() => window.__native.replies.length === 1);
    await page.evaluate(text => window.__native.replies.shift()({ text }), text);
    await page.waitForTimeout(100);
    assert.equal(held.length, 1);
    const route = held.shift();
    if (status) await route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: text }) });
    else await route.abort('failed');
    await page.waitForFunction(expected => document.getElementById('scan-status').textContent.includes(expected), expected);
    const snapshot = await page.evaluate(() => ({ scan: document.getElementById('scan-status').textContent, bind: document.getElementById('bind-status').textContent, keys: window.__keys }));
    assert.match(snapshot.scan, /二维码已识别但绑定未完成/);
    assert.ok(!snapshot.bind.includes('绑定成功') && !snapshot.scan.includes('f'.repeat(64)));
    assert.deepEqual(snapshot.keys, {});
  }
});

test('管理页展示长中转地址码：独立解码一致、静区保留、手机桌面不溢出', async t => {
  const publicHost = `${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.example.com`;
  const ctx = await openBindPage(t, () => {}, { publicHost }); if (!ctx) return;
  const { page, url, deviceAuth } = ctx;
  const relay = `https://${publicHost}`;
  const binding = deviceAuth.createBinding('admin', { vpn: { route: relay, peerId: 'peer_fixture', fp: 'fixture-fingerprint' } });
  await page.route('**/api/devices/bindings', route => route.fulfill({ status: 201, json: { qrPayload: binding.qrPayload, backupCode: binding.backupCode, bindingId: binding.bindingId, expiresAt: binding.expiresAt } }));
  await page.goto(url);
  await page.locator('.header-actions [data-go="devices"]').click();
  await page.locator('#device-mode-remote').click();
  await page.locator('#device-qr-create').click();
  await page.waitForFunction(() => document.querySelector('#device-qr .qr-grid span'));
  const rendered = await page.evaluate(() => {
    const grid = document.querySelector('#device-qr .qr-grid');
    const size = Number(grid.dataset.size);
    const flags = Array.from(grid.children, e => e.classList.contains('on'));
    return { modules: Array.from({ length: size }, (_, y) => flags.slice(y * size, (y + 1) * size)), payload: document.getElementById('device-qr-token').value };
  });
  assert.equal(decodeQrMatrix(rendered.modules), rendered.payload);
  assert.equal(new URL(rendered.payload).searchParams.get('route'), relay);
  for (const [width, height] of [[390, 844], [1280, 800]]) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(() => {
      const grid = document.querySelector('#device-qr .qr-grid');
      const box = grid.getBoundingClientRect();
      const cell = grid.firstElementChild.getBoundingClientRect();
      return { overflow: document.documentElement.scrollWidth > innerWidth, right: box.right, cell: cell.width, quiet: parseFloat(getComputedStyle(grid).paddingLeft) };
    });
    assert.equal(layout.overflow, false);
    assert.ok(layout.right <= width && layout.cell > 0);
    assert.ok(layout.quiet >= layout.cell * 4 - 0.1);
    await page.screenshot({ path: path.join(tmpdir(), `address-fix-qr-${width}.png`), fullPage: true });
  }
});
