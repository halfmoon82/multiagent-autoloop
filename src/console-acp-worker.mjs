import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { isWithin } from './session-permission.mjs';

export function localConsoleUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('console URL must be http://127.0.0.1:<port>');
  return url.origin;
}

// Only registered edit workers can enter this path. Commands/models come from rules, never from an arbitrary launch request.
export function resolveWorkerLaunch(config, body) {
  if (body.resume) throw new Error('console-acp workers require resume: false');
  const cwd = body.cwd;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !existsSync(path.join(cwd, '.git')) || !(config.projectRoots || []).some(root => isWithin(root, cwd))) throw new Error('worker cwd must be a Git workspace inside a registered project root');
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  const entry = Object.entries(raw.agents || {}).find(([, agent]) => agent.use === 'console-acp' && agent.access === 'edit'
    && Array.isArray(agent.command) && agent.command.length && JSON.stringify(agent.command) === JSON.stringify(body.command)
    && (agent.model || null) === (body.model || null));
  if (!entry) throw new Error('worker command/model is not registered for console-acp edit access');
  const [id, agent] = entry;
  return { project: cwd, launch: { use: 'acp', platform: id, command: agent.command, model: agent.model || null, label: agent.name || id } };
}

export async function runConsoleWorker(turn, { consoleUrl, fetchFn = fetch, pollMs = 500, timeoutMs = 30 * 60_000, signal, emit = value => console.log(JSON.stringify(value)) } = {}) {
  const base = localConsoleUrl(consoleUrl);
  if (turn.resume) throw new Error('console-acp workers require resume: false');
  if (turn.access !== 'edit') throw new Error('console-acp requires explicit edit access');
  const request = async (endpoint, body, requestSignal = signal) => {
    const response = await fetchFn(`${base}${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `console request failed: ${response.status}`);
    return value;
  };
  let session;
  try {
    session = await request('/api/worker-sessions', { command: turn.command, model: turn.model, cwd: turn.cwd, prompt: turn.prompt });
    emit({ session: session.id, started: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const current = (await request('/api/scheduling-sessions')).find(item => item.id === session.id);
      if (!current) throw new Error('worker console session disappeared');
      if (current.status === 'error' || current.status === 'closed') throw new Error(current.error || 'worker console session closed before completion');
      if (current.status === 'idle' && !current.pendingPermissions?.length) {
        const text = current.messages?.filter(item => item.role === 'agent').at(-1)?.text;
        if (current.stopReason !== 'end_turn' || !text?.trim()) throw new Error('worker ended without a completed text response');
        emit({ session: session.id, text, finished: true });
        return text;
      }
      if (Date.now() >= deadline) throw new Error('worker console session timed out');
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  } finally {
    if (session) await request(`/api/scheduling-sessions/${encodeURIComponent(session.id)}/close`, {}, null);
  }
}

export function workerPluginSource({ node, script, consoleUrl }) {
  return `// Console ACP worker: permission policy and owner callbacks stay in the console.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(localConsoleUrl(consoleUrl))}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Console ACP worker failed' };\n    return result;\n  }\n};\n`;
}
