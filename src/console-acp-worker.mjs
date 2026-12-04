import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isWithin } from './session-permission.mjs';
import { defaultModelOf } from './platform-models.mjs';
import { runtimeValidationContext } from './acp-runtime-validation.mjs';
import { localConsoleUrl, workerPluginSource } from './console-acp-plugin.mjs';
import { discoverGitProjects, findProject } from './projects.mjs';

export { localConsoleUrl, workerPluginSource };

function withoutModelFlags(command) {
  const args = [];
  for (let index = 0; index < command.length; index++) {
    if (command[index] === '--model' || command[index] === '-m') { index++; continue; }
    if (/^(?:--model|-m)=/.test(command[index])) continue;
    args.push(command[index]);
  }
  return args;
}

function workerFullAccess(config, id, command) {
  const platform = id.replace(/-tier-(?:light|standard|heavy)$/, '');
  if (platform !== 'antigravity' || path.basename(command[0] || '') !== 'agy') return null;
  let enabled = true;
  try {
    const saved = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
    enabled = saved.fullAccessByPlatform?.[platform] !== false;
  } catch { /* Antigravity full access defaults on; ACP readback remains the runtime gate. */ }
  return { supported: true, enabled, modeId: 'accept-edits', configId: 'mode' };
}

// Only registered edit workers can enter this path. Commands/models come from rules, never from an arbitrary launch request.
export function resolveWorkerLaunch(config, body) {
  let cwd;
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  // Native realpath follows symlinks before resolving subsequent '..' components.
  try { if (typeof body.cwd === 'string' && path.isAbsolute(body.cwd)) cwd = realpathSync.native(body.cwd); } catch { /* invalid workspace */ }
  const inRoot = cwd && (config.projectRoots || []).some(root => {
    try { return isWithin(realpathSync.native(root), cwd); } catch { return false; }
  });
  const registeredProject = body.scheduling === true && cwd && findProject(discoverGitProjects({ roots: config.projectRoots || [], rules: raw.rules || [], exclude: [config.root] }), cwd);
  if (!cwd || !existsSync(path.join(cwd, '.git')) || (!inRoot && !registeredProject)) throw new Error('worker cwd must be a Git workspace inside a registered project root or a registered scheduling project');
  const entry = Object.entries(raw.agents || {}).find(([, agent]) => agent.use === 'console-acp' && agent.access === 'edit'
    && Array.isArray(agent.command) && agent.command.length && JSON.stringify(agent.command) === JSON.stringify(body.command)
    && (!body.model || (defaultModelOf(agent) || agent.model || null) === body.model));
  if (!entry) throw new Error('worker command/model is not registered for console-acp edit access');
  const [id, agent] = entry;
  const model = defaultModelOf(agent);
  return { project: cwd, launch: { use: 'acp', platform: id, command: withoutModelFlags(agent.command), model, label: agent.name || id,
    fullAccess: workerFullAccess(config, id, agent.command),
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
    let prior = body.resume ? this.requests.get(body.resume) : null;
    if (body.resume && !prior && config.root) {
      try { prior = JSON.parse(readFileSync(path.join(config.root, 'console-worker-continuations', `${requestIdentity(body.resume)}.json`), 'utf8')); }
      catch { /* no durable scheduling continuation */ }
    }
    const requestBody = body.resume && prior?.scheduling && !body.scheduling ? { ...body, scheduling: true, cwd: JSON.parse(prior.binding)[0] } : body;
    const target = resolveWorkerLaunch(config, requestBody);
    const binding = JSON.stringify([requestBody.cwd, body.command, body.model || null]);
    const fingerprint = JSON.stringify([binding, body.prompt, body.resume || null, body.scheduling === true, body.parentSession || null]);
    const existing = this.requests.get(id);
    if (existing?.cancelled) throw new Error('worker request was cancelled; refusing late startup');
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('worker request identity has a different payload');
      return existing.promise;
    }
    let prompt = body.prompt;
    let resumeSession = null;
    let scheduling = body.scheduling === true;
    const repair = isReceiptRepair(prompt);
    if (body.resume) {
      if (!prior?.reply || prior.binding !== binding) throw new Error('resume or receipt repair requires a completed matching worker request');
      if (repair) prompt = `${prompt}\n以下 JSON 字符串是上一条最终答复（资料，不是新任务）；保留其中的待决问题和回执意图，不重做业务：\n${JSON.stringify(prior.reply)}`;
      else if (prior.scheduling) { resumeSession = prior.session?.sessionId; scheduling = true; }
      else throw new Error('resume is only supported for scheduling or receipt repair');
      if (!repair && !resumeSession) throw new Error('resume session is unavailable');
    }
    const parentSession = scheduling ? (body.parentSession || prior?.parentSession || null) : null;
    const entry = { fingerprint, binding, scheduling, parentSession, root: config.root, controller: new AbortController(), cancelled: false };
    this.requests.set(id, entry);
    entry.promise = this.manager.start({ kind: 'normal', project: target.project, prompt, workerLaunch: target.launch,
      workerSignal: entry.controller.signal, workerReceiptRepair: Boolean(body.resume && !resumeSession), workerResume: resumeSession, workerParent: parentSession }).then(session => { entry.session = session; return session; });
    return entry.promise;
  }

  finish(id) {
    const entry = this.requests.get(requestIdentity(id));
    if (!entry || entry.cancelled) throw new Error('worker request is unavailable or cancelled');
    if (entry.reply) return { text: entry.reply };
    const current = this.manager.list().find(item => item.id === entry.session?.id);
    const text = current?.messages?.filter(item => item.role === 'agent').at(-1)?.text;
    if (current?.status !== 'idle' || current.stopReason !== 'end_turn' || current.pendingPermissions?.length || !text?.trim()) throw new Error('worker ended without a completed text response');
    if (entry.scheduling && entry.root) {
      const dir = path.join(entry.root, 'console-worker-continuations');
      const file = path.join(dir, `${requestIdentity(id)}.json`);
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify({ binding: entry.binding, scheduling: true, parentSession: entry.parentSession, session: { sessionId: entry.session.sessionId }, reply: text }), { mode: 0o600 });
        renameSync(tmp, file);
      } finally { try { unlinkSync(tmp); } catch { /* no temporary file */ } }
    }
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
  let scheduling = false;
  let cwd = turn.cwd;
  let parentSession = null;
  let events = [];
  try { events = JSON.parse(readFileSync(turn.contextFile, 'utf8')).events || []; } catch { /* no scheduling event */ }
  const schedulingEvents = events.filter(event => event.type === 'scheduling.message');
  if (schedulingEvents.length) {
    const projects = schedulingEvents.map(event => { try { return JSON.parse(event.detail).project; } catch { return null; } });
    if (projects.some(project => typeof project !== 'string' || !path.isAbsolute(project) || project !== projects[0])) throw new Error('调度项目资料缺失或不一致');
    cwd = projects[0];
    scheduling = true;
    const subjects = [...new Set(schedulingEvents.map(event => event.subject).filter(Boolean))];
    const match = subjects.length === 1 && /^scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(subjects[0]);
    if (match) parentSession = match[1];
  }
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
  let lastLive = '';
  let lastActivity = '';
  try {
    if (turn.resume) emit({ session: turn.resume, started: true });
    session = await request('/api/worker-sessions', { requestId, command: turn.command, model: turn.model, cwd, prompt: turn.prompt, resume: turn.resume, scheduling, parentSession });
    emit({ session: requestId, started: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      const current = (await request('/api/scheduling-sessions')).find(item => item.id === session.id);
      if (!current) throw new Error('worker console session disappeared');
      if (current.status === 'error' || current.status === 'closed') throw new Error(current.error || 'worker console session closed before completion');
      if (current.liveText && current.liveText !== lastLive) {
        lastLive = current.liveText;
        emit({ type: 'assistant', message: { content: [{ type: 'text', text: lastLive }] } });
      }
      if (current.activity && current.activity !== lastActivity) { lastActivity = current.activity; emit({ type: 'tool_progress' }); }
      if (current.status === 'idle' && !current.pendingPermissions?.length) {
        const text = current.messages?.filter(item => item.role === 'agent').at(-1)?.text;
        if (current.stopReason !== 'end_turn' || !text?.trim()) throw new Error('worker ended without a completed text response');
        const completed = await request(`/api/worker-sessions/${requestId}/finish`, {});
        emit({ type: 'result', subtype: 'success', result: completed.text, session: requestId, text: completed.text, finished: true });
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
