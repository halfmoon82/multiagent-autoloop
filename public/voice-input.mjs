import { t, i18nTable } from './i18n.mjs';
// 网页版语音输入：环境检查 → 录音 → 上传控制台转写接口 → 文字交给调用方写入输入框。
// 依赖全部注入（不碰全局），便于 Node 测试；识别文字只经 onText 回调，永不自动发送。
export const VOICE_MAX_SECONDS = 60;
export const STATUS_CACHE_MS = 60000;
export const TRANSCRIBE_PATH = '/api/speech/transcribe';
export const STATUS_PATH = '/api/speech/status';

export const MESSAGES = i18nTable({
  insecure: '浏览器只允许在 HTTPS 或 localhost 页面使用麦克风。请通过 HTTPS 地址访问控制台。',
  unsupported: '当前浏览器不支持录音，请换用最新版 Chrome、Edge、Safari 或 Firefox。',
  noMic: '没有检测到麦克风。请接入麦克风后再试。',
  denied: '麦克风权限被拒绝。请点击地址栏左侧的锁形图标，把麦克风改为「允许」，然后重试。',
  micFailed: '无法使用麦克风，请检查后重试。',
  noEngine: '运行控制台的这台电脑没有检测到语音转写工具。请安装任一兼容 whisper 命令行的转写工具（例如 pip install -U openai-whisper，并安装 ffmpeg），或在 config.json 的 whisper.path 指定你已有工具的路径。装好后刷新页面再试。',
  tooFast: '请求过于频繁，请稍后再试。',
  tooLong: '录音过长，请缩短后重试。',
  failed: '转写失败，请重试。',
  offline: '无法连接控制台，请重试。',
  empty: '没有识别到内容，请靠近麦克风再试一次。',
});

const MIME_CANDIDATES = ['audio/webm', 'audio/mp4', 'audio/ogg'];
export function pickRecordMime(MediaRecorderCtor) {
  if (!MediaRecorderCtor || typeof MediaRecorderCtor.isTypeSupported !== 'function') return '';
  return MIME_CANDIDATES.find(type => MediaRecorderCtor.isTypeSupported(type)) || '';
}

/** 依次检查：HTTPS → 浏览器能力 → 麦克风硬件 → 服务端转写工具。返回 {ok:true} 或 {ok:false, code, message}。 */
export async function checkVoiceEnv({ isSecureContext, mediaDevices, MediaRecorderCtor, fetchStatus } = {}) {
  if (!isSecureContext) return { ok: false, code: 'insecure', message: MESSAGES.insecure };
  if (!mediaDevices || typeof mediaDevices.getUserMedia !== 'function' || typeof MediaRecorderCtor !== 'function') {
    return { ok: false, code: 'unsupported', message: MESSAGES.unsupported };
  }
  if (typeof mediaDevices.enumerateDevices === 'function') {
    try {
      const devices = await mediaDevices.enumerateDevices();
      if (!devices.some(device => device.kind === 'audioinput')) return { ok: false, code: 'no-mic', message: MESSAGES.noMic };
    } catch { /* 枚举失败不等于没有麦克风，交给 getUserMedia 判定 */ }
  }
  if (typeof fetchStatus === 'function') {
    try {
      const status = await fetchStatus();
      if (status && status.available === false) return { ok: false, code: 'no-engine', message: MESSAGES.noEngine };
    } catch { /* 状态查询失败不拦截，转写接口会给出真实错误 */ }
  }
  return { ok: true };
}

/** 在 [start,end) 选区处插入文字；前面有内容且不以空白结尾时补一个空格。 */
export function insertAtCursor(value, start, end, text) {
  const insert = String(text ?? '').trim();
  const from = Math.min(Math.max(0, start ?? value.length), value.length);
  const to = Math.min(Math.max(from, end ?? from), value.length);
  if (!insert) return { value, cursor: from };
  const before = value.slice(0, from);
  const lead = before && !/\s$/.test(before) ? ' ' : '';
  return { value: `${before}${lead}${insert}${value.slice(to)}`, cursor: before.length + lead.length + insert.length };
}

function micErrorMessage(error) {
  const name = error?.name;
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') return MESSAGES.denied;
  if (name === 'NotFoundError' || name === 'OverconstrainedError' || name === 'DevicesNotFoundError') return MESSAGES.noMic;
  return MESSAGES.micFailed;
}

function uploadErrorMessage(error) {
  const status = Number(error?.status);
  if (!status) return MESSAGES.offline;
  if (status === 503) return MESSAGES.noEngine;
  if (status === 429) return MESSAGES.tooFast;
  if (status === 413) return MESSAGES.tooLong;
  return MESSAGES.failed;
}

/**
 * 录音控制器。state：idle | checking | recording | transcribing。
 * toggle()：idle 开始（先检查环境）；recording 停止并转写；其他状态忽略。
 * onState(state, detail)：状态变化；失败以 onState('error', {message}) 通知（此时已回到 idle）。
 */
export function createWebVoice({
  isSecureContext, mediaDevices, MediaRecorderCtor, fetchStatus, upload, onState = () => {}, onText = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id), now = () => Date.now(),
} = {}) {
  let state = 'idle';
  let stream = null;
  let recorder = null;
  let chunks = [];
  let timer = null;
  let generation = 0;
  let statusCache = null; // { at } 仅缓存「可用」结果：装好工具后立刻重试不会被旧结果挡住

  const emit = (next, detail) => { state = next; onState(next, detail); };
  const fail = message => { state = 'idle'; onState('error', { message }); };
  const releaseStream = () => { try { stream?.getTracks?.().forEach(track => track.stop()); } catch { /* 已释放 */ } stream = null; };
  const cachedStatus = async () => {
    if (statusCache && now() - statusCache.at < STATUS_CACHE_MS) return { available: true };
    const status = await fetchStatus();
    if (status?.available === true) statusCache = { at: now() };
    return status;
  };

  async function begin() {
    const mine = ++generation;
    emit('checking');
    const check = await checkVoiceEnv({ isSecureContext, mediaDevices, MediaRecorderCtor, fetchStatus: fetchStatus ? cachedStatus : null });
    if (mine !== generation) return;
    if (!check.ok) return fail(check.message);
    try { stream = await mediaDevices.getUserMedia({ audio: true }); }
    catch (error) { if (mine === generation) fail(micErrorMessage(error)); return; }
    if (mine !== generation) { releaseStream(); return; }
    chunks = [];
    try {
      const mimeType = pickRecordMime(MediaRecorderCtor);
      recorder = mimeType ? new MediaRecorderCtor(stream, { mimeType }) : new MediaRecorderCtor(stream);
      recorder.ondataavailable = event => { if (event?.data && event.data.size > 0) chunks.push(event.data); };
      recorder.start();
    } catch {
      releaseStream(); recorder = null;
      return fail(MESSAGES.unsupported);
    }
    timer = setTimer(() => finish(), VOICE_MAX_SECONDS * 1000);
    emit('recording');
  }

  async function finish() {
    if (state !== 'recording' || !recorder) return;
    const mine = generation;
    clearTimer(timer); timer = null;
    emit('transcribing');
    const active = recorder; recorder = null;
    const blob = await new Promise(resolve => {
      active.onstop = () => resolve(new Blob(chunks, { type: active.mimeType || 'audio/webm' }));
      try { active.stop(); } catch { resolve(null); }
    });
    releaseStream(); chunks = [];
    if (mine !== generation) return;
    if (!blob || blob.size === 0) return fail(MESSAGES.failed);
    let result;
    try { result = await upload(blob); }
    catch (error) { if (mine === generation) fail(uploadErrorMessage(error)); return; }
    if (mine !== generation) return;
    const text = String(result?.text ?? '').trim();
    if (!text) return fail(MESSAGES.empty);
    onText(text);
    emit('idle');
  }

  return {
    get state() { return state; },
    async toggle() {
      if (state === 'idle') return begin();
      if (state === 'recording') return finish();
      return undefined;
    },
    /** 丢弃：录音中切走页面等场景。不上传，释放麦克风。 */
    cancel() {
      if (state === 'idle') return;
      generation += 1;
      clearTimer(timer); timer = null;
      if (recorder) { recorder.ondataavailable = null; recorder.onstop = null; try { recorder.stop(); } catch { /* 已停止 */ } recorder = null; }
      releaseStream(); chunks = [];
      emit('idle');
    },
  };
}

/** 浏览器端默认依赖：同源调用转写/状态接口（网页通道，带 x-console-request）。 */
export function browserDeps(fetchImpl = (...args) => globalThis.fetch(...args)) {
  return {
    fetchStatus: async () => {
      const response = await fetchImpl(STATUS_PATH, { headers: { 'x-console-request': '1' } });
      if (!response.ok) throw new Error(t('状态查询失败（{0}）', response.status));
      return response.json();
    },
    upload: async blob => {
      const type = String(blob.type || 'audio/webm').split(';')[0] || 'audio/webm';
      let response;
      try { response = await fetchImpl(TRANSCRIBE_PATH, { method: 'POST', headers: { 'content-type': type, 'x-console-request': '1' }, body: blob }); }
      catch { throw Object.assign(new Error(MESSAGES.offline), { status: 0 }); }
      let payload = {};
      try { payload = await response.json(); } catch { /* 非 JSON 响应 */ }
      if (!response.ok) throw Object.assign(new Error(String(payload?.error || MESSAGES.failed)), { status: response.status });
      return payload;
    },
  };
}
