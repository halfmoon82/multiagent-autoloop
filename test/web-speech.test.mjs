// 网页版语音输入（方案 A）服务端契约：转写接口同时接受设备令牌（App）与同源网页调用；
// GET /api/speech/status 只读报告转写工具是否可用。不调用真实 whisper。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const FAKE_WHISPER = `#!/bin/sh
OUT=""
INPUT="$1"
while [ $# -gt 0 ]; do if [ "$1" = "--output_dir" ]; then OUT="$2"; fi; shift; done
BASE="$(basename "$INPUT")"; BASE="\${BASE%.*}"
printf ' 你好 世界 \\n' > "$OUT/$BASE.txt"
`;

function wav(seconds) {
  const rate = 8000; const dataLen = seconds * rate;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + dataLen, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate, 28); header.writeUInt16LE(1, 32); header.writeUInt16LE(8, 34);
  header.write('data', 36); header.writeUInt32LE(dataLen, 40);
  return Buffer.concat([header, Buffer.alloc(dataLen)]);
}

async function setup(t, { available = true, cooldownMs = 0 } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-speech-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'fake-whisper.sh');
  writeFileSync(script, FAKE_WHISPER); chmodSync(script, 0o755);
  const hub = await fakeHub((req, res) => json(res, {}));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: '手机', platform: 'Android' });
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', sourceKey: 's', host: '127.0.0.1', root,
    rulesFile: path.join(root, 'rules.json'), projectRoots: [], deviceAuth: store,
    whisper: { path: available ? script : path.join(root, 'missing-whisper'), model: 'small', timeoutMs: 15000, cooldownMs, tmpRoot: root },
  }, false);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });
  return { url, token: bound.deviceToken };
}

const webPost = (ctx, body, headers = {}) => fetch(`${ctx.url}/api/speech/transcribe`, {
  method: 'POST',
  headers: { 'content-type': 'audio/wav', 'x-console-request': '1', ...headers },
  body,
  signal: AbortSignal.timeout(15000),
});
const webStatus = (ctx, headers = { 'x-console-request': '1' }) => fetch(`${ctx.url}/api/speech/status`, { headers, signal: AbortSignal.timeout(5000) });

test('网页同源调用（无设备令牌，带 x-console-request）转写成功', async t => {
  const ctx = await setup(t);
  const response = await webPost(ctx, wav(1));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { text: '你好 世界' });
});

test('既无设备令牌也无控制台请求头 → 401', async t => {
  const ctx = await setup(t);
  assert.equal((await webPost(ctx, wav(1), { 'x-console-request': '' })).status, 401);
});

test('带了无效设备令牌 → 401，不退回网页通道', async t => {
  const ctx = await setup(t);
  assert.equal((await webPost(ctx, wav(1), { 'x-device-token': 'bogus' })).status, 401);
});

test('设备令牌通道保持不变（App）', async t => {
  const ctx = await setup(t);
  const response = await webPost(ctx, wav(1), { 'x-device-token': ctx.token, 'x-console-request': '' });
  assert.equal(response.status, 200);
});

test('网页通道拒绝跨站：Origin 不同源或 sec-fetch-site=cross-site → 403', async t => {
  const ctx = await setup(t);
  assert.equal((await webPost(ctx, wav(1), { origin: 'https://evil.example' })).status, 403);
  assert.equal((await webPost(ctx, wav(1), { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await webPost(ctx, wav(1), { 'sec-fetch-site': 'same-origin' })).status, 200);
});

test('网页通道共用一个冷却键：冷却内第二次 429', async t => {
  const ctx = await setup(t, { cooldownMs: 3000 });
  assert.equal((await webPost(ctx, wav(1))).status, 200);
  assert.equal((await webPost(ctx, wav(1))).status, 429);
});

test('网页通道仍受类型限制：非 audio 415', async t => {
  const ctx = await setup(t);
  assert.equal((await webPost(ctx, '{}', { 'content-type': 'application/json' })).status, 415);
});

test('GET /api/speech/status：工具可用 → {available:true}', async t => {
  const ctx = await setup(t);
  const response = await webStatus(ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { available: true });
});

test('GET /api/speech/status：工具缺失 → {available:false}（200，不是 503）', async t => {
  const ctx = await setup(t, { available: false });
  const response = await webStatus(ctx);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { available: false });
});

test('GET /api/speech/status：设备令牌同样可查；无任何凭据 401；跨站 403', async t => {
  const ctx = await setup(t);
  assert.equal((await webStatus(ctx, { 'x-device-token': ctx.token })).status, 200);
  assert.equal((await webStatus(ctx, {})).status, 401);
  assert.equal((await webStatus(ctx, { 'x-console-request': '1', origin: 'https://evil.example' })).status, 403);
  assert.equal((await webStatus(ctx, { 'x-device-token': 'bogus' })).status, 401);
});

test('GET /api/speech/status 不泄露路径等细节', async t => {
  const ctx = await setup(t);
  const text = await (await webStatus(ctx)).text();
  assert.deepEqual(Object.keys(JSON.parse(text)), ['available']);
});
