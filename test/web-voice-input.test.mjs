// 网页版语音输入前端逻辑：环境检查与提示、光标处插入、录音控制器状态流。
// 依赖全部注入，不碰真实麦克风、不调用真实转写。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  VOICE_MAX_SECONDS, STATUS_CACHE_MS, checkVoiceEnv, insertAtCursor, pickRecordMime, createWebVoice,
} from '../public/voice-input.mjs';

const okMedia = (extra = {}) => ({
  getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }),
  enumerateDevices: async () => [{ kind: 'audioinput' }],
  ...extra,
});
class FakeRecorder {
  static isTypeSupported(type) { return type === 'audio/webm'; }
  constructor(stream, options = {}) { this.mimeType = options.mimeType || 'audio/webm'; this.state = 'inactive'; }
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob(['abc'], { type: this.mimeType }) }); this.onstop?.(); }
}
const env = (extra = {}) => ({
  isSecureContext: true, mediaDevices: okMedia(), MediaRecorderCtor: FakeRecorder,
  fetchStatus: async () => ({ available: true }), ...extra,
});

test('环境检查：全部满足 → ok', async () => {
  assert.deepEqual(await checkVoiceEnv(env()), { ok: true });
});

test('环境检查按顺序给出对应提示：HTTPS → 浏览器 → 麦克风 → 服务端工具', async () => {
  const insecure = await checkVoiceEnv(env({ isSecureContext: false }));
  assert.equal(insecure.code, 'insecure'); assert.match(insecure.message, /HTTPS/);
  assert.equal((await checkVoiceEnv(env({ MediaRecorderCtor: null }))).code, 'unsupported');
  assert.equal((await checkVoiceEnv(env({ mediaDevices: null }))).code, 'unsupported');
  const noMic = await checkVoiceEnv(env({ mediaDevices: okMedia({ enumerateDevices: async () => [{ kind: 'videoinput' }] }) }));
  assert.equal(noMic.code, 'no-mic'); assert.match(noMic.message, /没有检测到麦克风/);
  const noTool = await checkVoiceEnv(env({ fetchStatus: async () => ({ available: false }) }));
  assert.equal(noTool.code, 'no-engine');
  assert.match(noTool.message, /openai-whisper/); assert.match(noTool.message, /whisper\.path/);
});

test('环境检查：状态查询失败时不拦截（交给转写接口给出真实错误）；枚举失败不当作没有麦克风', async () => {
  assert.deepEqual(await checkVoiceEnv(env({ fetchStatus: async () => { throw new Error('net'); } })), { ok: true });
  assert.deepEqual(await checkVoiceEnv(env({ mediaDevices: okMedia({ enumerateDevices: async () => { throw new Error('x'); } }) })), { ok: true });
});

test('insertAtCursor：光标处插入并补空格，替换选区，空输入框不补空格', () => {
  assert.deepEqual(insertAtCursor('', 0, 0, '你好'), { value: '你好', cursor: 2 });
  assert.deepEqual(insertAtCursor('看一下', 3, 3, '账单 API'), { value: '看一下 账单 API', cursor: 10 });
  assert.deepEqual(insertAtCursor('abc def', 3, 4, 'X'), { value: 'abc Xdef', cursor: 5 });
  assert.deepEqual(insertAtCursor('abc', 1, 1, ''), { value: 'abc', cursor: 1 });
});

test('pickRecordMime：优先 webm，其次 mp4，都不支持返回空串', () => {
  assert.equal(pickRecordMime(FakeRecorder), 'audio/webm');
  assert.equal(pickRecordMime({ isTypeSupported: t => t === 'audio/mp4' }), 'audio/mp4');
  assert.equal(pickRecordMime({ isTypeSupported: () => false }), '');
  assert.equal(pickRecordMime({}), '');
});

function controller(overrides = {}) {
  const events = [];
  const uploads = [];
  const voice = createWebVoice({
    ...env(),
    upload: async blob => { uploads.push(blob); return { text: '你好世界' }; },
    onState: (state, detail) => events.push([state, detail?.message ?? null]),
    onText: text => events.push(['text', text]),
    setTimer: () => 1, clearTimer: () => {}, now: () => 0,
    ...overrides,
  });
  return { voice, events, uploads };
}

test('正常流程：idle → checking → recording → transcribing → idle，文字交给 onText，不发送', async () => {
  const { voice, events, uploads } = controller();
  await voice.toggle();
  assert.equal(voice.state, 'recording');
  await voice.toggle();
  assert.equal(voice.state, 'idle');
  assert.equal(uploads.length, 1);
  assert.deepEqual(events.map(e => e[0]), ['checking', 'recording', 'transcribing', 'text', 'idle']);
  assert.deepEqual(events.find(e => e[0] === 'text'), ['text', '你好世界']);
});

test('环境不满足：进入 unavailable 并带提示，不申请麦克风', async () => {
  let asked = false;
  const { voice, events } = controller({
    isSecureContext: false,
    mediaDevices: okMedia({ getUserMedia: async () => { asked = true; } }),
  });
  await voice.toggle();
  assert.equal(voice.state, 'idle');
  assert.equal(asked, false);
  assert.equal(events.at(-1)[0], 'error');
  assert.match(events.at(-1)[1], /HTTPS/);
});

test('权限被拒：给出权限提示并回到 idle', async () => {
  const { voice, events } = controller({
    mediaDevices: okMedia({ getUserMedia: async () => { throw Object.assign(new Error('d'), { name: 'NotAllowedError' }); } }),
  });
  await voice.toggle();
  assert.equal(voice.state, 'idle');
  assert.match(events.at(-1)[1], /权限被拒绝/);
});

test('找不到设备（NotFoundError）→ 没有检测到麦克风', async () => {
  const { voice, events } = controller({
    mediaDevices: okMedia({ getUserMedia: async () => { throw Object.assign(new Error('d'), { name: 'NotFoundError' }); } }),
  });
  await voice.toggle();
  assert.match(events.at(-1)[1], /没有检测到麦克风/);
});

test('转写失败：提示错误文案，回到 idle，不丢已有输入（不触发 onText）', async () => {
  const { voice, events } = controller({ upload: async () => { throw Object.assign(new Error('转写失败，请重试'), { status: 502 }); } });
  await voice.toggle(); await voice.toggle();
  assert.equal(voice.state, 'idle');
  assert.equal(events.some(e => e[0] === 'text'), false);
  assert.match(events.at(-1)[1], /转写失败/);
});

test('转写 503 → 服务端没装工具提示；429 → 稍后再试', async () => {
  const mk = status => controller({ upload: async () => { throw Object.assign(new Error('x'), { status }); } });
  const a = mk(503); await a.voice.toggle(); await a.voice.toggle();
  assert.match(a.events.at(-1)[1], /没有检测到语音转写工具/);
  const b = mk(429); await b.voice.toggle(); await b.voice.toggle();
  assert.match(b.events.at(-1)[1], /请稍后再试/);
});

test('转写结果为空 → 提示没有识别到内容，不调用 onText', async () => {
  const { voice, events } = controller({ upload: async () => ({ text: '  ' }) });
  await voice.toggle(); await voice.toggle();
  assert.equal(events.some(e => e[0] === 'text'), false);
  assert.match(events.at(-1)[1], /没有识别到内容/);
});

test('cancel：录音中丢弃，不上传、释放麦克风', async () => {
  let stopped = 0;
  const { voice, uploads } = controller({
    mediaDevices: okMedia({ getUserMedia: async () => ({ getTracks: () => [{ stop() { stopped += 1; } }] }) }),
  });
  await voice.toggle();
  voice.cancel();
  assert.equal(voice.state, 'idle');
  assert.equal(uploads.length, 0);
  assert.equal(stopped, 1);
});

test('达到最长录音时长自动停止并转写', async () => {
  let fire;
  const { voice, uploads } = controller({ setTimer: fn => { fire = fn; return 1; } });
  await voice.toggle();
  await fire();
  assert.equal(uploads.length, 1);
  assert.equal(voice.state, 'idle');
});

test('常量：最长 60 秒；状态查询缓存 60 秒', () => {
  assert.equal(VOICE_MAX_SECONDS, 60);
  assert.equal(STATUS_CACHE_MS, 60000);
});

test('状态查询结果缓存：同一控制器 60 秒内只查一次', async () => {
  let calls = 0; let clock = 0;
  const { voice } = controller({ fetchStatus: async () => { calls += 1; return { available: true }; }, now: () => clock });
  await voice.toggle(); await voice.toggle();
  clock = 30000;
  await voice.toggle(); await voice.toggle();
  assert.equal(calls, 1);
  clock = 61000;
  await voice.toggle(); await voice.toggle();
  assert.equal(calls, 2);
});

test('忙碌时重复点击被忽略（checking/transcribing 中不重入）', async () => {
  let release; let calls = 0;
  const { voice } = controller({ upload: () => { calls += 1; return new Promise(resolve => { release = () => resolve({ text: 'x' }); }); } });
  await voice.toggle();
  const stopping = voice.toggle();
  await new Promise(r => setImmediate(r));
  assert.equal(voice.state, 'transcribing');
  await voice.toggle();
  release(); await stopping;
  assert.equal(calls, 1);
});
