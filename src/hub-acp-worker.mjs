import { loadConsoleConfig } from './config.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from './console-acp-worker.mjs';
import { SchedulingSessionManager } from './scheduling-session.mjs';

// 把 JSON 中的非 ASCII 码元转义成 \uXXXX，确保写往 Hub 管道的 NDJSON 全程纯 ASCII，
// 下游即使按任意字节块逐块 toString() 也不会把多字节 UTF-8 汉字切成 U+FFFD；上游已有 U+FFFD 原样编码不遮盖。
export function stringifyAsciiJson(value) {
  const raw = JSON.stringify(value);
  return raw === undefined ? raw : raw.replace(/[^\x00-\x7f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

// 后台 worker 建会话（ACP 初始化 / SDK 启动）在高负载下会超过普通 15s 请求超时（#1544），
// 统一放宽到 420s（2027-01-02 自愈：codex sessions 已 5GB/1834 条，新会话 CODEX_HOME 的 state db 回填在高负载下 >90s，
// 90s 默认把调度会话执行的 3 次重试全卡死；2027-01-01 曾用 plugin 前缀 env 覆盖但被 platform-models 保存重新生成时冲掉，
// 本次改默认值本身，不再依赖会被重写的生成文件）。可用 AUTOLOOP_WORKER_CREATE_TIMEOUT_MS 覆盖；其它请求仍用 runConsoleWorker 默认 15s。
export const DEFAULT_WORKER_CREATE_TIMEOUT_MS = 420_000;
export function workerCreateTimeoutMs(env = process.env) {
  const value = Number(env.AUTOLOOP_WORKER_CREATE_TIMEOUT_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_WORKER_CREATE_TIMEOUT_MS;
}

export async function runBackgroundWorker(turn, { config = loadConsoleConfig(), manager, emit = value => console.log(stringifyAsciiJson(value)), createTimeoutMs, ...options } = {}) {
  const localManager = manager || new SchedulingSessionManager({
    archiveRoot: config.root, hubScheduling: false, reviewDispatch: false, backgroundWorker: true,
  });
  const requests = new ConsoleWorkerRequests(localManager, { contextFile: turn.contextFile });
  const requestFn = async (endpoint, body) => {
    if (endpoint === '/api/worker-sessions') return requests.start(config, body);
    if (endpoint === '/api/scheduling-sessions') return localManager.list().map(session => {
      const reason = localManager.sessions.get(session.id)?.backgroundPermissionDenied;
      return reason ? { ...session, status: 'error', error: `background worker permission denied: ${reason}` } : session;
    });
    const match = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
    if (!match) throw new Error('unknown background worker operation');
    return requests[match[2]](match[1]);
  };
  try {
    return await runConsoleWorker(turn, {
      stateRoot: config?.root || null,
      createTimeoutMs: createTimeoutMs ?? workerCreateTimeoutMs(),
      ...options,
      emit,
      requestFn,
    });
  } finally {
    if (!manager) localManager.dispose();
  }
}
