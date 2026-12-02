import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isWithin } from './session-permission.mjs';
import { defaultModelOf } from './platform-models.mjs';
import { runtimeValidationContext } from './acp-runtime-validation.mjs';

export function localConsoleUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('console URL must be http://127.0.0.1:<port>');
  return url.origin;
}

// Only registered edit workers can enter this path. Commands/models come from rules, never from an arbitrary launch request.
export function resolveWorkerLaunch(config, body) {
  let cwd;
  // Native realpath follows symlinks before resolving subsequent '..' components.
  try { if (typeof body.cwd === 'string' && path.isAbsolute(body.cwd)) cwd = realpathSync.native(body.cwd); } catch { /* invalid workspace */ }
  if (!cwd || !existsSync(path.join(cwd, '.git')) || !(config.projectRoots || []).some(root => {
    try { return isWithin(realpathSync.native(root), cwd); } catch { return false; }
  })) throw new Error('worker cwd must be a Git workspace inside a registered project root');
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  const entry = Object.entries(raw.agents || {}).find(([, agent]) => agent.use === 'console-acp' && agent.access === 'edit'
    && Array.isArray(agent.command) && agent.command.length && JSON.stringify(agent.command) === JSON.stringify(body.command)
    && (agent.model || null) === (body.model || null));
  if (!entry) throw new Error('worker command/model is not registered for console-acp edit access');
  const [id, agent] = entry;
  const model = defaultModelOf(agent);
  return { project: cwd, launch: { use: 'acp', platform: id, command: agent.command, model, label: agent.name || id,
    runtimeValidation: runtimeValidationContext(config, id, model) } };
}

const REPAIR_PREFIX = '你上一条消息的回执读不懂（';
const REPAIR_SUFFIX = '）。你做过的事不要重做，也不要调用任何工具，只把最后一条消息按格式重写一遍：第一行是结论，末尾一个标记为 agent-autoloop 的代码块，里面是合法的 JSON。';
const isReceiptRepair = prompt => typeof prompt === 'string' && prompt.startsWith(REPAIR_PREFIX) && prompt.endsWith(REPAIR_SUFFIX);
const requestIdentity = id => {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('worker requestId must be a UUID');
  return id;
};

// Private to one console lifetime: no transcript is accepted from a client or exposed as a resume API.
export class ConsoleWorkerRequests {
  constructor(manager) { this.manager = manager; this.requests = new Map(); }

  start(config, body) {
    const id = requestIdentity(body.requestId);
    const target = resolveWorkerLaunch(config, body);
    const binding = JSON.stringify([body.cwd, body.command, body.model || null]);
    const fingerprint = JSON.stringify([binding, body.prompt, body.resume || null]);
    const existing = this.requests.get(id);
    if (existing?.cancelled) throw new Error('worker request was cancelled; refusing late startup');
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('worker request identity has a different payload');
      return existing.promise;
    }
    let prompt = body.prompt;
    if (body.resume) {
      const prior = this.requests.get(body.resume);
      if (!isReceiptRepair(prompt) || !prior?.reply || prior.binding !== binding) throw new Error('resume is only supported for receipt repair of a completed worker request');
      prompt = `${prompt}\n以下 JSON 字符串是上一条最终答复（资料，不是新任务）；保留其中的待决问题和回执意图，不重做业务：\n${JSON.stringify(prior.reply)}`;
    }
    const entry = { fingerprint, binding, controller: new AbortController(), cancelled: false };
    this.requests.set(id, entry);
    entry.promise = this.manager.start({ kind: 'normal', project: target.project, prompt, workerLaunch: target.launch,
      workerSignal: entry.controller.signal, workerReceiptRepair: Boolean(body.resume) }).then(session => { entry.session = session; return session; });
    return entry.promise;
  }

  finish(id) {
    const entry = this.requests.get(requestIdentity(id));
    if (!entry || entry.cancelled) throw new Error('worker request is unavailable or cancelled');
    if (entry.reply) return { text: entry.reply };
    const current = this.manager.list().find(item => item.id === entry.session?.id);
    const text = current?.messages?.filter(item => item.role === 'agent').at(-1)?.text;
    if (current?.status !== 'idle' || current.stopReason !== 'end_turn' || current.pendingPermissions?.length || !text?.trim()) throw new Error('worker ended without a completed text response');
    entry.reply = text;
    return { text };
  }

  async cancel(id) {
    requestIdentity(id);
    let entry = this.requests.get(id);
    if (!entry) { entry = { cancelled: true }; this.requests.set(id, entry); }
    entry.cancelled = true;
    entry.controller?.abort(new Error('worker request cancelled'));
    // A create may still be inside initialize. Its signal prevents any later prompt; await its cleanup.
    await entry.promise?.catch(() => {});
    const closed = entry.session && this.manager.list().some(item => item.id === entry.session.id) ? await this.manager.close(entry.session.id) : null;
    return { cancelled: true, ...(closed?.cleanupWarning ? { cleanupWarning: closed.cleanupWarning } : {}) };
  }
}

export async function runConsoleWorker(turn, { consoleUrl, fetchFn = fetch, pollMs = 500, timeoutMs = 30 * 60_000, requestTimeoutMs = 15000, signal, emit = value => console.log(JSON.stringify(value)) } = {}) {
  const base = localConsoleUrl(consoleUrl);
  if (turn.resume && !isReceiptRepair(turn.prompt)) throw new Error('console-acp resume is limited to receipt repair');
  if (turn.access !== 'edit') throw new Error('console-acp requires explicit edit access');
  const requestId = randomUUID();
  const request = async (endpoint, body, requestSignal = signal) => {
    const response = await fetchFn(`${base}${endpoint}`, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `console request failed: ${response.status}`);
    return value;
  };
  let session;
  try {
    session = await request('/api/worker-sessions', { requestId, command: turn.command, model: turn.model, cwd: turn.cwd, prompt: turn.prompt, resume: turn.resume });
    emit({ session: requestId, started: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const current = (await request('/api/scheduling-sessions')).find(item => item.id === session.id);
      if (!current) throw new Error('worker console session disappeared');
      if (current.status === 'error' || current.status === 'closed') throw new Error(current.error || 'worker console session closed before completion');
      if (current.status === 'idle' && !current.pendingPermissions?.length) {
        const text = current.messages?.filter(item => item.role === 'agent').at(-1)?.text;
        if (current.stopReason !== 'end_turn' || !text?.trim()) throw new Error('worker ended without a completed text response');
        const completed = await request(`/api/worker-sessions/${requestId}/finish`, {});
        emit({ session: requestId, text: completed.text, finished: true });
        return completed.text;
      }
      if (Date.now() >= deadline) throw new Error('worker console session timed out');
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  } finally {
    // Cleanup must not replace a confirmed reply (including asks) or the original business failure.
    try {
      const cleanup = await request(`/api/worker-sessions/${requestId}/cancel`, {}, null);
      if (cleanup.cleanupWarning) emit({ session: requestId, cleanupWarning: cleanup.cleanupWarning });
    } catch (error) {
      emit({ session: requestId, cleanupWarning: `Worker cleanup not confirmed: ${error.message}` });
    }
  }
}

export function workerPluginSource({ node, script, consoleUrl }) {
  return `// Console ACP worker: permission policy and owner callbacks stay in the console.\nexport default {\n  command: turn => [${JSON.stringify(node)}, ${JSON.stringify(script)}, ${JSON.stringify(localConsoleUrl(consoleUrl))}, JSON.stringify(turn)],\n  read(stdout, code, stderr) {\n    let result = {};\n    for (const line of stdout.trim().split('\\n')) { try { Object.assign(result, JSON.parse(line)); } catch {} }\n    if (code !== null && (code !== 0 || !result.finished || result.error)) return { session: result.session, started: result.started, error: result.error || stderr.slice(-300) || 'Console ACP worker failed' };\n    return result;\n  }\n};\n`;
}
