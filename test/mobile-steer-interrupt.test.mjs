// app-steer-interrupt-fix：App「打断」按钮在运行中恒可用；空文本=纯停止（对齐网页版）；
// 守卫不再静默失败；非打断空文本仍 400。网关用假 Hub + 注入会话管理器，不调用真实模型。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SESSIONS_SRC = readFileSync(path.join(ROOT, 'mobile/app/www/pages/sessions.mjs'), 'utf8');

async function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'steer-interrupt-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: '测试手机', platform: 'Android' });
  const sessions = {
    calls: [],
    async list() { return []; },
    async send(id, text, opts) { this.calls.push([id, text, opts]); return { id, status: 'idle' }; },
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-key', sourceKey: 'source-key', host: '127.0.0.1',
    root, rulesFile, projectRoots: [ROOT], deviceAuth: store, platformCheck: async () => {},
  }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  return { url, sessions, token: bound.deviceToken };
}

const post = (ctx, body) => fetch(`${ctx.url}/api/mobile/sessions/s1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-forwarded-proto': 'https', origin: ctx.url, 'x-device-token': ctx.token },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(6000),
});

test('网关：interrupt=true 空文本=纯停止，转发给 sessions.send', async t => {
  const ctx = await setup(t);
  for (const text of ['', '   ', undefined]) {
    const res = await post(ctx, { text, interrupt: true });
    assert.equal(res.status, 200, `空文本 ${JSON.stringify(text)} 纯停止应放行`);
  }
  assert.deepEqual(ctx.sessions.calls[0], ['s1', '', { interrupt: true }]);
  assert.equal(ctx.sessions.calls.length, 3);
});

test('网关：interrupt=true 带文本=steer，照常转发', async t => {
  const ctx = await setup(t);
  assert.equal((await post(ctx, { text: '换个思路', interrupt: true })).status, 200);
  assert.deepEqual(ctx.sessions.calls[0], ['s1', '换个思路', { interrupt: true, ownerMessage: true }]);
});

test('网关：非 interrupt 空文本仍 400 且不触达 sessions.send', async t => {
  const ctx = await setup(t);
  for (const body of [{ text: '' }, { text: '  ' }, { interrupt: false, text: '' }, { interrupt: 'true', text: '' }]) {
    assert.equal((await post(ctx, body)).status, 400, JSON.stringify(body));
  }
  assert.equal(ctx.sessions.calls.length, 0);
});

test('前端：运行中打断按钮不随输入为空禁用', () => {
  const m = SESSIONS_SRC.match(/const updateSend = \(\) => \{[^\n]*\};/);
  assert.ok(m, '找到 updateSend');
  assert.doesNotMatch(m[0], /steerBtn\.disabled\s*=\s*disabled/, '打断按钮禁用不得绑定输入空');
  assert.match(m[0], /steerBtn\.disabled\s*=\s*false/);
});

test('前端：sendComposer 空文本打断=纯停止（interrupt:true、空 text），不上屏气泡', () => {
  const body = SESSIONS_SRC.slice(SESSIONS_SRC.indexOf('async function stopOnly()'), SESSIONS_SRC.indexOf('const scrollToBottomSoon'));
  assert.match(body, /sendMessage\(\s*[\w.]+\s*,\s*\{\s*text:\s*''\s*,\s*interrupt:\s*true/, '纯停止直接以空 text + interrupt:true 发送');
  assert.match(body, /interrupt\s*===\s*true\)\s*return stopOnly\(\)/, '空文本且打断才走纯停止');
  assert.match(body, /optimisticMessage/, '有文本分支仍乐观上屏');
});

test('前端：守卫与失败都有可见 banner，不再静默 return', () => {
  const body = SESSIONS_SRC.slice(SESSIONS_SRC.indexOf('async function stopOnly()'), SESSIONS_SRC.indexOf('const scrollToBottomSoon'));
  assert.doesNotMatch(body, /if \(![^\n]*\) return Promise\.resolve\(\);/, '不得有静默守卫');
  assert.match(body, /showBanner\(/);
  assert.match(SESSIONS_SRC, /停止失败/);
});
