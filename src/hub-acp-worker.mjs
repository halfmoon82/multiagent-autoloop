import { loadConsoleConfig } from './config.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from './console-acp-worker.mjs';
import { SchedulingSessionManager } from './scheduling-session.mjs';

// 把 JSON 中的非 ASCII 码元转义成 \uXXXX，确保写往 Hub 管道的 NDJSON 全程纯 ASCII，
// 下游即使按任意字节块逐块 toString() 也不会把多字节 UTF-8 汉字切成 U+FFFD；上游已有 U+FFFD 原样编码不遮盖。
export function stringifyAsciiJson(value) {
  const raw = JSON.stringify(value);
  return raw === undefined ? raw : raw.replace(/[^\x00-\x7f]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

export async function runBackgroundWorker(turn, { config = loadConsoleConfig(), manager, emit = value => console.log(stringifyAsciiJson(value)), ...options } = {}) {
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
    return await runConsoleWorker(turn, { ...options, emit, requestFn });
  } finally {
    if (!manager) localManager.dispose();
  }
}
