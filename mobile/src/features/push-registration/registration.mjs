// push token 登记（纯逻辑）：原生桥给 token → 上传到每个已绑定控制台；token 刷新全部重传；
// 解绑/401 向对应控制台注销；失败按退避重试，永不抛出、不阻塞 App 启动。
export const PUSH_TOKEN_PATH = '/api/mobile/push-token';
export const PUSH_PLATFORM = 'hms';
export const PUSH_TOKEN_EVENT = 'autoloop:push-token';
export const PUSH_STATUS_EVENT = 'autoloop:push-status';
export const DEFAULT_RETRY_DELAYS_MS = [3000, 6000, 12000, 24000, 48000]; // 同 createReconnectController 的退避量级
const TOKEN_PATTERN = /^[\x21-\x7e]{8,4096}$/; // 与服务端 PUSH_TOKEN_PATTERN 一致

export function createPushRegistration({
  win, bridge, listConsoles, tokenFor, fetchImpl = globalThis.fetch?.bind(globalThis),
  setTimer = setTimeout, clearTimer = clearTimeout, retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  onStatus = null, onUnauthorized = null,
} = {}) {
  const resolveBridge = () => (bridge !== undefined ? bridge : (win?.AutoloopPush || null));
  let pushToken = null;
  let status = { available: true, reason: '' };
  let started = false;
  let attempts = 0;
  let retryHandle = null;
  let running = Promise.resolve();
  const uploaded = new Map(); // origin → 已成功上传的 push token
  const rejected = new Map(); // origin → 被 401/403 拒绝的设备令牌（同一令牌不再重试）
  const deviceTokens = new Map(); // origin → 最近使用的设备令牌（注销用）

  const setStatus = next => {
    if (next.available === status.available && next.reason === status.reason) return;
    status = next;
    try { onStatus?.({ ...status }); } catch { /* 订阅者异常不影响登记 */ }
  };
  const call = async (method, origin, deviceToken, body, entry = null) => {
    const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': deviceToken };
    if (body) headers['content-type'] = 'application/json';
    const response = await fetchImpl(new URL(PUSH_TOKEN_PATH, origin).toString(), { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }, entry);
    return response.status;
  };
  const retryable = code => code >= 500 || code === 408 || code === 429;

  async function unregister(target, deviceToken) {
    const entry = typeof target === 'string' ? { origin: target } : target;
    const key = entry?.consoleId || entry?.origin;
    uploaded.delete(key);
    const token = deviceToken || deviceTokens.get(key);
    if (!entry?.origin || !token || typeof fetchImpl !== 'function') return false;
    try { return (await call('DELETE', entry.origin, token, null, entry)) < 300; } catch { return false; }
  }

  async function syncOnce() {
    if (!pushToken || !status.available || typeof fetchImpl !== 'function') return;
    let failed = false;
    let entries = [];
    try { entries = listConsoles() || []; } catch { return; }
    for (const entry of entries) {
      const { origin, name, consoleId } = entry || {};
      if (!origin) continue;
      const key = consoleId || origin;
      let fallback = '';
      try { fallback = new URL(origin).host; } catch { continue; }
      const consoleName = typeof name === 'string' && name.trim() !== fallback ? name.trim() : '';
      const registrationKey = JSON.stringify([pushToken, consoleName]);
      if (uploaded.get(key) === registrationKey) continue;
      let deviceToken = null;
      try { deviceToken = await tokenFor(key); } catch { failed = true; continue; }
      if (!deviceToken || rejected.get(key) === deviceToken) continue; // 未绑定/已被拒：不发必然 401 的请求
      deviceTokens.set(key, deviceToken);
      try {
        const code = await call('POST', origin, deviceToken, { token: pushToken, platform: PUSH_PLATFORM, ...(consoleName ? { consoleName } : {}), ...(consoleId ? { consoleId } : {}) }, entry);
        if (code >= 200 && code < 300) uploaded.set(key, registrationKey);
        else if (code === 401 || code === 403) {
          rejected.set(key, deviceToken);
          try { onUnauthorized?.(key); } catch { /* 同上 */ }
          await unregister(entry, deviceToken);
        } else if (retryable(code)) failed = true;
        // 其他 4xx（载荷被拒）重试无意义，保留为未上传，等 token 刷新或下次 sync
      } catch { failed = true; }
    }
    if (!failed) { attempts = 0; return; }
    attempts += 1;
    const delay = retryDelaysMs[Math.min(attempts - 1, retryDelaysMs.length - 1)];
    clearTimer(retryHandle);
    retryHandle = setTimer(() => { retryHandle = null; void sync(); }, delay);
  }

  function sync() {
    running = running.then(syncOnce, syncOnce).catch(() => {});
    return running;
  }
  const idle = () => running;

  function acceptToken(value) {
    const next = typeof value === 'string' ? value.trim() : '';
    if (!TOKEN_PATTERN.test(next)) return;
    if (next !== pushToken) { pushToken = next; uploaded.clear(); rejected.clear(); attempts = 0; } // token 刷新：全部控制台重传
    void sync();
  }
  const onTokenEvent = event => acceptToken(event?.detail?.token ?? event?.detail);
  const onStatusEvent = event => {
    const detail = event?.detail || {};
    setStatus({ available: detail.available !== false, reason: String(detail.reason || '') });
    if (status.available) void sync();
  };

  function start() {
    if (started) return () => {};
    started = true;
    win?.addEventListener?.(PUSH_TOKEN_EVENT, onTokenEvent);
    win?.addEventListener?.(PUSH_STATUS_EVENT, onStatusEvent);
    const activeBridge = resolveBridge();
    if (!activeBridge || typeof activeBridge.start !== 'function') setStatus({ available: false, reason: 'NO_BRIDGE' });
    else {
      try {
        const startedOut = activeBridge.start();
        if (startedOut && typeof startedOut.catch === 'function') {
          startedOut.catch(() => setStatus({ available: false, reason: 'BRIDGE_ERROR' }));
        }
        if (typeof activeBridge.currentToken === 'function') {
          const initial = activeBridge.currentToken(); // 冷启动早于监听的 token 不丢，兼容同步缓存与异步返回
          if (initial && typeof initial.then === 'function') void Promise.resolve(initial).then(acceptToken).catch(() => {});
          else acceptToken(initial);
        }
      } catch { setStatus({ available: false, reason: 'BRIDGE_ERROR' }); }
    }
    return () => {
      started = false;
      win?.removeEventListener?.(PUSH_TOKEN_EVENT, onTokenEvent);
      win?.removeEventListener?.(PUSH_STATUS_EVENT, onStatusEvent);
      clearTimer(retryHandle);
      retryHandle = null;
    };
  }

  return { start, sync, idle, unregister, get status() { return { ...status }; } };
}
