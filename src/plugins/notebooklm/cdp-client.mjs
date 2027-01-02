// 基于 Node 24 原生 WebSocket + fetch 的极简 CDP 客户端（零 npm 依赖，不加载 Playwright）。
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function cdpHttp(port, endpoint, method = 'GET', timeoutMs = 5000) {
  const res = await fetch(`http://127.0.0.1:${port}${endpoint}`, { method, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`CDP HTTP ${res.status}: ${endpoint}`);
  const text = await res.text();
  try { return JSON.parse(text); } catch { return text; }
}

export async function listTargets(port) {
  const list = await cdpHttp(port, '/json/list');
  return Array.isArray(list) ? list : [];
}

export async function closeTarget(port, targetId) {
  try { await cdpHttp(port, `/json/close/${encodeURIComponent(targetId)}`, 'GET', 3000); } catch { /* 标签可能已关闭 */ }
}

export async function createTarget(port, url = 'about:blank', { background = true, timeoutMs = 5000 } = {}) {
  try {
    const version = await cdpHttp(port, '/json/version', 'GET', timeoutMs);
    if (version?.webSocketDebuggerUrl) {
      const browser = await CdpSession.connect(version.webSocketDebuggerUrl, { timeoutMs });
      try {
        const res = await browser.send('Target.createTarget', { url, background }, { timeoutMs });
        const targets = await listTargets(port);
        const found = targets.find(t => t.id === res.targetId);
        if (found) return found;
      } finally {
        browser.close();
      }
    }
  } catch { /* 回退到 PUT /json/new */ }
  return cdpHttp(port, `/json/new?${encodeURIComponent(url)}`, 'PUT', timeoutMs);
}

export class CdpSession {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    this.listeners = new Map();
    ws.addEventListener('message', event => {
      let msg;
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        msg = JSON.parse(raw);
      } catch { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const item = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(item.timer);
        if (msg.error) item.reject(new Error(msg.error.message || 'CDP 调用失败'));
        else item.resolve(msg.result);
        return;
      }
      if (msg.method) {
        for (const fn of this.listeners.get(msg.method) || []) {
          try { fn(msg.params); } catch { /* 事件回调异常不影响会话 */ }
        }
      }
    });
    const failAll = () => {
      for (const [, item] of this.pending) {
        clearTimeout(item.timer);
        item.reject(new Error('CDP 连接已断开'));
      }
      this.pending.clear();
    };
    ws.addEventListener('close', failAll);
    ws.addEventListener('error', failAll);
  }

  static async connect(wsUrl, { timeoutMs = 8000 } = {}) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('CDP WebSocket 连接超时')); }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('CDP WebSocket 连接失败')); }, { once: true });
    });
    return new CdpSession(ws);
  }

  on(method, fn) {
    const list = this.listeners.get(method) || [];
    list.push(fn);
    this.listeners.set(method, list);
  }

  send(method, params = {}, { timeoutMs = 15000 } = {}) {
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error('CDP WebSocket 未连接'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  async evaluate(expression, { timeoutMs = 15000 } = {}) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, { timeoutMs });
    if (res?.exceptionDetails) {
      const detail = res.exceptionDetails.exception?.description || res.exceptionDetails.text || '页面脚本异常';
      throw new Error(String(detail).slice(0, 300));
    }
    return res?.result?.value;
  }

  async navigate(url) {
    await this.send('Page.enable', {});
    await this.send('Page.navigate', { url }, { timeoutMs: 8000 });
  }

  close() {
    try { this.ws.close(); } catch { /* 已关闭 */ }
  }
}

export async function connectPageTarget(port, target, { timeoutMs = 8000 } = {}) {
  let info = target;
  if (!info?.webSocketDebuggerUrl) {
    const targets = await listTargets(port);
    info = targets.find(t => t.id === target?.id) || targets.find(t => t.type === 'page');
  }
  if (!info?.webSocketDebuggerUrl) {
    info = await createTarget(port, 'about:blank');
  }
  if (!info?.webSocketDebuggerUrl) {
    await sleep(300);
    info = await createTarget(port, 'about:blank');
  }
  const cdp = await CdpSession.connect(info.webSocketDebuggerUrl, { timeoutMs });
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');
  return { cdp, targetId: info.id };
}
