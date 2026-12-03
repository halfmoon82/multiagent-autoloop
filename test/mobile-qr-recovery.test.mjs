// NoMoTo 扫码绑定可靠性回归（2026-12-03 真机：扫码一会儿相机自行关闭、页面无反馈）。
// 只用合成配对码；不碰真实二维码、令牌、相机帧或设备标识。
// 覆盖：透视（相机斜拍）解码、图像瑕疵、相机生命周期（play/画布失败清理、无画面、流中断、启动挂起、
// 取消/重启隔离）以及识别进度反馈。
import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeQr } from '../public/qr.mjs';
import { decodeQrImage } from '../mobile/app/www/vendor/qr-decoder.mjs';
import {
  SCAN_MESSAGES, createUserMediaCamera, createScanSession,
} from '../mobile/app/www/scan.mjs';

const TOKEN = '0123456789abcdef'.repeat(4);
const PAYLOAD = `autoloop://bind?token=${TOKEN}`;

function renderQr(text, { scale = 6, quiet = 4 } = {}) {
  const { modules, size } = encodeQr(text);
  const dim = (size + quiet * 2) * scale;
  const data = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (!modules[y][x]) continue;
    for (let dy = 0; dy < scale; dy++) for (let dx = 0; dx < scale; dx++) {
      const o = (((y + quiet) * scale + dy) * dim + (x + quiet) * scale + dx) * 4;
      data[o] = 0; data[o + 1] = 0; data[o + 2] = 0;
    }
  }
  return { data, width: dim, height: dim };
}

// 近似相机透视：每一行按 ratio 水平收窄（narrowing 为顶边相对底边的收窄比例），逐像素反向采样。
function warpNarrowTop(img, narrowing) {
  const { width, height } = img;
  const out = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let y = 0; y < height; y++) {
    const ratio = 1 - narrowing * (1 - y / (height - 1));
    for (let x = 0; x < width; x++) {
      const sx = Math.round((x - width / 2) / ratio + width / 2);
      if (sx < 0 || sx >= width) continue;
      const from = (y * width + sx) * 4; const to = (y * width + x) * 4;
      out[to] = img.data[from]; out[to + 1] = img.data[from + 1]; out[to + 2] = img.data[from + 2]; out[to + 3] = 255;
    }
  }
  return { data: out, width, height };
}
// 真正的射影（单应）变换：顶边两端各向内收 narrowing*宽度，双线性重采样；用 4 点 DLT 解逆映射。
function homography(img, narrowing) {
  const { width: w, height: h, data } = img;
  const dst = [[narrowing * w, 0], [w - 1 - narrowing * w, 0], [w - 1, h - 1], [0, h - 1]];
  const src = [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]];
  const A = []; const b = [];
  for (let i = 0; i < 4; i++) {
    const [x, y] = dst[i]; const [u, v] = src[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
  }
  for (let i = 0; i < 8; i++) { // 高斯消元（部分主元）
    let p = i; for (let r = i + 1; r < 8; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r;
    [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = i + 1; r < 8; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < 8; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; }
  }
  const k = new Array(8);
  for (let i = 7; i >= 0; i--) { let t = b[i]; for (let c = i + 1; c < 8; c++) t -= A[i][c] * k[c]; k[i] = t / A[i][i]; }
  const out = new Uint8ClampedArray(w * h * 4).fill(255);
  const px = (a, c) => data[(c * w + a) * 4];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const d = k[6] * x + k[7] * y + 1;
    const u = (k[0] * x + k[1] * y + k[2]) / d; const v = (k[3] * x + k[4] * y + k[5]) / d;
    if (u < 0 || v < 0 || u >= w - 1 || v >= h - 1) continue;
    const u0 = Math.floor(u); const v0 = Math.floor(v); const fu = u - u0; const fv = v - v0;
    const val = px(u0, v0) * (1 - fu) * (1 - fv) + px(u0 + 1, v0) * fu * (1 - fv) + px(u0, v0 + 1) * (1 - fu) * fv + px(u0 + 1, v0 + 1) * fu * fv;
    const o = (y * w + x) * 4; out[o] = val; out[o + 1] = val; out[o + 2] = val; out[o + 3] = 255;
  }
  return { data: out, width: w, height: h };
}
function flipVertical(img) {
  const { width, height } = img;
  const out = new Uint8ClampedArray(img.data.length);
  for (let y = 0; y < height; y++) out.set(img.data.subarray(y * width * 4, (y + 1) * width * 4), (height - 1 - y) * width * 4);
  return { data: out, width, height };
}
function transpose(img) {
  const { width, height } = img;
  const out = new Uint8ClampedArray(img.data.length);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const from = (y * width + x) * 4; const to = (x * height + y) * 4;
    out.set(img.data.subarray(from, from + 4), to);
  }
  return { data: out, width: height, height: width };
}
function rotate(img, deg) {
  const { width: n } = img; const rad = deg * Math.PI / 180; const c = Math.cos(rad); const s = Math.sin(rad);
  const dim = Math.ceil(n * (Math.abs(c) + Math.abs(s))) + 4;
  const out = new Uint8ClampedArray(dim * dim * 4).fill(255);
  for (let y = 0; y < dim; y++) for (let x = 0; x < dim; x++) {
    const dx = x - (dim - 1) / 2; const dy = y - (dim - 1) / 2;
    const sx = Math.round((n - 1) / 2 + dx * c + dy * s); const sy = Math.round((n - 1) / 2 - dx * s + dy * c);
    if (sx < 0 || sy < 0 || sx >= n || sy >= n) continue;
    out.set(img.data.subarray((sy * n + sx) * 4, (sy * n + sx) * 4 + 4), (y * dim + x) * 4);
  }
  return { data: out, width: dim, height: dim };
}
// 确定性成像瑕疵：整体偏灰低对比 + 亮度渐变 + 伪随机噪点 + 3x3 box 模糊。
function degrade(img, { noise = 18, blur = true } = {}) {
  const { width, height } = img;
  let seed = 12345; const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
  const gray = new Float32Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const v = img.data[(y * width + x) * 4];
    gray[y * width + x] = 60 + (v / 255) * 130 + (x / width) * 25 + (rand() - 0.5) * 2 * noise;
  }
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    let sum = 0; let count = 0;
    for (let dy = -1; dy <= (blur ? 1 : -1); dy++) for (let dx = -1; dx <= (blur ? 1 : -1); dx++) {
      const yy = y + (blur ? dy : 0); const xx = x + (blur ? dx : 0);
      if (yy < 0 || xx < 0 || yy >= height || xx >= width) continue;
      sum += gray[yy * width + xx]; count++;
    }
    const v = sum / count; const o = (y * width + x) * 4;
    out[o] = v; out[o + 1] = v; out[o + 2] = v; out[o + 3] = 255;
  }
  return { data: out, width, height };
}

// ---------------------------------------------------------------------------
// 解码：相机斜拍的透视畸变
// ---------------------------------------------------------------------------
// 任务给定的行比例收窄夹具（scale6，4 模块静区）：近似相机斜拍，但不是严格射影。
for (const narrowing of [0.05, 0.10]) {
  test(`解码：行比例收窄 ${Math.round(narrowing * 100)}% 的斜拍帧仍读回合成配对码`, () => {
    const frame = warpNarrowTop(renderQr(PAYLOAD), narrowing);
    assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
  });
}
// 严格射影（单应）夹具：顶边收窄 5/10%，多种模块尺寸（15% 只是探索，不作为验收门槛）。
for (const narrowing of [0.05, 0.10]) {
  for (const scale of [5, 6, 8]) {
    test(`解码：射影透视顶边收窄 ${Math.round(narrowing * 100)}%（模块 ${scale}px）仍可读`, () => {
      const frame = homography(renderQr(PAYLOAD, { scale }), narrowing);
      assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
    });
  }
}
test('解码：射影透视方向相反（底边收窄）与左右方向收窄均可读', () => {
  const base = renderQr(PAYLOAD);
  for (const frame of [
    flipVertical(homography(flipVertical(base), 0.10)), transpose(homography(transpose(base), 0.10)),
    flipVertical(warpNarrowTop(flipVertical(base), 0.10)), transpose(warpNarrowTop(transpose(base), 0.10)),
  ]) {
    assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
  }
});
test('解码：10% 射影透视叠加 12° 面内旋转仍可读', () => {
  const frame = rotate(homography(renderQr(PAYLOAD), 0.10), 12);
  assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
});
test('解码：低对比、亮度渐变、噪点加轻微模糊的帧仍可读', () => {
  const frame = degrade(renderQr(PAYLOAD, { scale: 5 }));
  assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
});
test('解码：10% 透视叠加成像瑕疵仍可读', () => {
  const frame = degrade(homography(renderQr(PAYLOAD, { scale: 6 }), 0.10), { noise: 10 });
  assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
});
test('解码：少量模块被破坏时靠纠错码仍可读', () => {
  const frame = renderQr(PAYLOAD, { scale: 6 });
  const dim = frame.width;
  // 在数据区翻转几个模块（远离三个定位角），模拟反光/污点。
  for (const [mx, my] of [[12, 14], [13, 14], [14, 16], [18, 20]]) {
    for (let dy = 0; dy < 6; dy++) for (let dx = 0; dx < 6; dx++) {
      const o = (((my + 4) * 6 + dy) * dim + (mx + 4) * 6 + dx) * 4;
      const v = frame.data[o] === 0 ? 255 : 0;
      frame.data[o] = v; frame.data[o + 1] = v; frame.data[o + 2] = v;
    }
  }
  assert.equal(decodeQrImage(frame.data, frame.width, frame.height), PAYLOAD);
});
test('解码：纯噪声与全黑帧返回 null，不抛异常', () => {
  const noise = degrade({ data: new Uint8ClampedArray(160 * 160 * 4).fill(255), width: 160, height: 160 }, { noise: 90 });
  assert.equal(decodeQrImage(noise.data, noise.width, noise.height), null);
  assert.equal(decodeQrImage(new Uint8ClampedArray(160 * 160 * 4), 160, 160), null);
});

// ---------------------------------------------------------------------------
// 相机桥：play / 画布失败必须清理已取得的流
// ---------------------------------------------------------------------------
function fakeStream(log) {
  const track = (name, extra = {}) => ({ stop: () => log.push(`stop:${name}`), readyState: 'live', addEventListener() {}, ...extra });
  const tracks = [track('video')];
  return { getTracks: () => tracks, tracks };
}
const okDoc = () => ({ createElement: () => ({ width: 0, height: 0, getContext: () => ({ drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(16), width: 2, height: 2 }) }) }) });

test('相机桥：video.play 失败时释放已取得的轨道并清空 srcObject', async () => {
  const log = []; const stream = fakeStream(log);
  const video = { srcObject: null, videoWidth: 0, videoHeight: 0, play: async () => { throw new Error('play blocked'); } };
  const camera = createUserMediaCamera({ video, mediaDevices: { getUserMedia: async () => stream }, doc: okDoc() });
  await assert.rejects(() => camera.open());
  assert.deepEqual(log, ['stop:video']);
  assert.equal(video.srcObject, null);
});
test('相机桥：画布上下文不可用时释放已取得的轨道', async () => {
  const log = []; const stream = fakeStream(log);
  const video = { srcObject: null, videoWidth: 4, videoHeight: 4, play: async () => {} };
  const doc = { createElement: () => ({ getContext: () => null }) };
  const camera = createUserMediaCamera({ video, mediaDevices: { getUserMedia: async () => stream }, doc });
  await assert.rejects(() => camera.open());
  assert.deepEqual(log, ['stop:video']);
  assert.equal(video.srcObject, null);
});
test('相机桥：轨道 ended（系统收回相机）后 read 抛出可识别的中断错误', async () => {
  const log = []; const stream = fakeStream(log);
  const video = { srcObject: null, videoWidth: 4, videoHeight: 4, play: async () => {} };
  const source = await createUserMediaCamera({ video, mediaDevices: { getUserMedia: async () => stream }, doc: okDoc() }).open();
  stream.tracks[0].readyState = 'ended';
  assert.throws(() => source.read(), error => error.name === 'CameraInterruptedError');
  source.close();
  assert.deepEqual(log, ['stop:video']);
});

// 回归（审阅第 1 轮）：旧启动卡在 video.play 时被 abort，新相机随后打开同一个 <video>；
// 旧 play 迟到 resolve 后，旧启动的清理不得再次停旧轨道，也不得清掉新相机的预览。
test('相机桥：play 挂起时 abort 并重启，旧 play 迟到不清空新预览、不重复停轨', async () => {
  const stops = { old: 0, next: 0 };
  const mk = key => ({ getTracks: () => [{ stop() { stops[key]++; }, readyState: 'live' }] });
  const oldStream = mk('old'); const newStream = mk('next');
  let releaseOldPlay;
  const video = { srcObject: null, videoWidth: 4, videoHeight: 4, play: () => new Promise(resolve => { releaseOldPlay = resolve; }) };
  const doc = okDoc();
  const oldCamera = createUserMediaCamera({ video, doc, mediaDevices: { getUserMedia: async () => oldStream } });
  const oldOpen = oldCamera.open(); const oldRejected = assert.rejects(oldOpen, error => error.name === 'AbortError');
  await tick(0);
  assert.equal(video.srcObject, oldStream);
  oldCamera.abort();
  assert.equal(stops.old, 1); assert.equal(video.srcObject, null);
  video.play = async () => {};
  const newCamera = createUserMediaCamera({ video, doc, mediaDevices: { getUserMedia: async () => newStream } });
  const newSource = await newCamera.open();
  assert.equal(video.srcObject, newStream);
  releaseOldPlay(); await oldRejected; await tick(0);
  assert.equal(stops.old, 1, '旧轨道只停一次（释放幂等）');
  assert.equal(stops.next, 0, '新相机的轨道不得被旧启动停掉');
  assert.equal(video.srcObject, newStream, '新预览不得被旧启动清空');
  newSource.close();
  assert.equal(stops.next, 1); assert.equal(video.srcObject, null);
});
test('相机桥：重复 abort / close 对同一条流幂等，且不清掉已被他人占用的 video', async () => {
  const log = []; const stream = fakeStream(log);
  const other = { getTracks: () => [] };
  const video = { srcObject: null, videoWidth: 4, videoHeight: 4, play: async () => {} };
  const camera = createUserMediaCamera({ video, mediaDevices: { getUserMedia: async () => stream }, doc: okDoc() });
  const source = await camera.open();
  video.srcObject = other; // 另一路预览已接管同一个 video
  source.close(); source.close(); camera.abort();
  assert.deepEqual(log, ['stop:video'], '轨道只停一次');
  assert.equal(video.srcObject, other, 'video 已被他人占用时不得清空');
});

// ---------------------------------------------------------------------------
// 会话：无画面 / 中断 / 进度 / 取消与重启隔离
// ---------------------------------------------------------------------------
const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));

test('会话：相机一直没有视频画面时给出「没有画面」而不是「没识别到二维码」，并关闭相机', async () => {
  const errors = []; let closes = 0;
  const session = createScanSession({
    openCamera: async () => ({ read: () => null, close: () => { closes++; } }),
    onError: message => errors.push(message), frameIntervalMs: 2, maxFrames: 4, noFrameMs: 20,
  });
  await session.start(); await tick(120);
  assert.deepEqual(errors, [SCAN_MESSAGES.noFrames]);
  assert.notEqual(SCAN_MESSAGES.noFrames, SCAN_MESSAGES.noQr);
  assert.equal(closes, 1); assert.equal(session.active, false);
});
test('会话：出过画面之后视频尺寸丢失、不再有新帧，也会终止并提示没有画面', async () => {
  const errors = []; let closes = 0; let reads = 0;
  const blank = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
  const session = createScanSession({
    openCamera: async () => ({ read: () => (++reads <= 2 ? blank : null), close: () => { closes++; } }),
    onError: message => errors.push(message), frameIntervalMs: 2, maxFrames: 1000, noFrameMs: 30,
  });
  await session.start(); await tick(150);
  assert.deepEqual(errors, [SCAN_MESSAGES.noFrames]);
  assert.equal(closes, 1); assert.equal(session.active, false);
});
test('会话：有画面但始终没有二维码时提示没识别到二维码', async () => {
  const errors = []; let closes = 0;
  const blank = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
  const session = createScanSession({
    openCamera: async () => ({ read: () => blank, close: () => { closes++; } }),
    onError: message => errors.push(message), frameIntervalMs: 0, maxFrames: 3,
  });
  await session.start(); await tick(20);
  assert.deepEqual(errors, [SCAN_MESSAGES.noQr]); assert.equal(closes, 1);
});
test('会话：取景过程中流被中断，提示相机中断而不是识别失败，且不触发绑定', async () => {
  const errors = []; const payloads = []; let closes = 0;
  const interrupted = Object.assign(new Error('track ended'), { name: 'CameraInterruptedError' });
  const session = createScanSession({
    openCamera: async () => ({ read: () => { throw interrupted; }, close: () => { closes++; } }),
    onPayload: text => payloads.push(text), onError: message => errors.push(message), frameIntervalMs: 0,
  });
  await session.start(); await tick(20);
  assert.deepEqual(errors, [SCAN_MESSAGES.interrupted]);
  assert.equal(payloads.length, 0); assert.equal(closes, 1);
});
test('会话：识别过久会上报进度提示，且不结束扫描', async () => {
  const hints = []; const errors = [];
  const blank = { data: new Uint8ClampedArray(64 * 64 * 4).fill(255), width: 64, height: 64 };
  const session = createScanSession({
    openCamera: async () => ({ read: () => blank, close() {} }),
    onProgress: message => hints.push(message), onError: message => errors.push(message),
    frameIntervalMs: 5, maxFrames: 400, hintAfterMs: 30,
  });
  await session.start(); await tick(120);
  assert.deepEqual(hints, [SCAN_MESSAGES.searching], '进度提示只出现一次');
  assert.equal(session.active, true); assert.deepEqual(errors, []);
  session.stop();
});
test('会话：onPayload 抛错只报一次错并关闭相机，不重复回调', async () => {
  const errors = []; let calls = 0; let closes = 0;
  const frame = renderQr(PAYLOAD);
  const session = createScanSession({
    openCamera: async () => ({ read: () => frame, close: () => { closes++; } }),
    onPayload: () => { calls++; throw new Error('boom'); }, onError: message => errors.push(message), frameIntervalMs: 0,
  });
  await session.start(); await tick(20);
  assert.equal(calls, 1); assert.equal(errors.length, 1); assert.equal(closes, 1);
});
test('会话：打开相机迟迟不返回时超时报错，迟到的相机被立刻关闭', async () => {
  const errors = []; let closes = 0; let resolveOpen;
  const session = createScanSession({
    openCamera: () => new Promise(resolve => { resolveOpen = resolve; }),
    onError: message => errors.push(message), openTimeoutMs: 20, frameIntervalMs: 0,
  });
  assert.equal(await session.start(), false);
  assert.deepEqual(errors, [SCAN_MESSAGES.openTimeout]);
  resolveOpen({ read: () => null, close: () => { closes++; } }); await tick(5);
  assert.equal(closes, 1, '迟到的相机不得常亮'); assert.equal(session.active, false);
});
test('会话：打开中途 stop（取消）后，相机迟到返回会被关闭且不进入取景', async () => {
  const errors = []; let closes = 0; let reads = 0; let resolveOpen;
  const session = createScanSession({
    openCamera: () => new Promise(resolve => { resolveOpen = resolve; }),
    onError: message => errors.push(message), frameIntervalMs: 0,
  });
  const pending = session.start();
  session.stop();
  resolveOpen({ read: () => { reads++; return null; }, close: () => { closes++; } });
  assert.equal(await pending, false);
  await tick(10);
  assert.equal(closes, 1); assert.equal(reads, 0); assert.equal(session.active, false); assert.deepEqual(errors, []);
});
test('会话：旧的挂起启动不会污染重启后的新会话', async () => {
  const resolvers = []; const closed = []; const payloads = [];
  const frame = renderQr(PAYLOAD);
  const session = createScanSession({
    openCamera: () => new Promise(resolve => resolvers.push(resolve)),
    onPayload: text => payloads.push(text), frameIntervalMs: 0,
  });
  const first = session.start();
  session.stop();
  const second = session.start();
  resolvers[0]({ read: () => frame, close: () => closed.push('old') });
  resolvers[1]({ read: () => null, close: () => closed.push('new') });
  assert.equal(await first, false);
  await tick(5);
  assert.deepEqual(closed, ['old'], '旧相机被关闭，新相机仍在取景');
  assert.deepEqual(payloads, [], '旧会话的帧不得触发绑定');
  assert.equal(session.active, true);
  session.stop(); await second;
  assert.deepEqual(closed, ['old', 'new']);
});
