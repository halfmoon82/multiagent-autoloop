import { loadConsoleConfig } from './config.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from './console-acp-worker.mjs';
import { SchedulingSessionManager } from './scheduling-session.mjs';

export async function runBackgroundWorker(turn, { config = loadConsoleConfig(), manager, ...options } = {}) {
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
    return await runConsoleWorker(turn, { ...options, requestFn });
  } finally {
    if (!manager) localManager.dispose();
  }
}
