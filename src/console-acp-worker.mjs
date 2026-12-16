import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isWithin } from './session-permission.mjs';
import { defaultModelOf, resolveSessionExecution } from './session-execution.mjs';
import { localConsoleUrl, workerPluginSource } from './console-acp-plugin.mjs';
import { resolveProjectFromRunCwd } from './card-delegate.mjs';
import { discoverGitProjects, findProject } from './projects.mjs';
import { createRunStore, isTerminal, rootIdentity, currentRootOf } from './dag-run.mjs';
import { assertNoDispatchMaintenance } from './runtime-maintenance.mjs';
import { nativeFullAccessCapability } from './session-full-access.mjs';
import { canonicalPlatformId } from './platform-models.mjs';
import { runtimeValidationContext } from './acp-runtime-validation.mjs';
import { captureBillingSnapshot } from './billing-snapshot.mjs';
import { resolveRunContinuationId } from './pr-review-sweep.mjs';

export function resolveDagWorkerContext(config, context) {
  if (!config.root || !context || typeof context.runId !== 'string') throw new Error('DAG 工作区资料缺失');
  const store = createRunStore({ directory: path.join(config.root, 'dag-runs') });
  const all = store.listRuns();
  const run = all.find(item => item.runId === context.runId);
  const identity = run && rootIdentity(run, all);
  const root = currentRootOf(run, all);
  if (!run || !root || isTerminal(root.status) || root.publish?.cancelRequested || isTerminal(run.status)) throw new Error('DAG 已取消/终结或节点不存在（terminal）');
  if (run.status !== 'claimed' || context.rootRunId !== identity || context.project !== run.project || context.nodeId !== run.nodeId || context.role !== run.role || context.generation !== run.generation || context.attempt !== run.attempt || context.expectedAdvanceId !== run.expectedAdvanceId || context.slot !== run.slot) throw new Error('DAG 派发资料过期（stale）或与已接单节点不符');
  const expected = path.join(root.mirrorPath || run.project, '.worktrees', `dag-${root.runId}-slot-${run.slot}`);
  if (typeof context.worktree !== 'string' || !path.isAbsolute(context.worktree) || realpathSync.native(context.worktree) !== realpathSync.native(expected)) throw new Error('DAG worktree 与控制器分配工作区不符');
  return realpathSync.native(expected);
}

function extractDagRefFromBinding(binding) {
  if (typeof binding !== 'string' || !binding) return null;
  let arr;
  try { arr = JSON.parse(binding); } catch { return null; }
  if (!Array.isArray(arr) || arr.length < 5) return null;
  const runId = arr[arr.length - 2];
  const expectedAdvanceId = arr[arr.length - 1];
  if (typeof runId !== 'string' || !runId || typeof expectedAdvanceId !== 'string' || !expectedAdvanceId.startsWith(`${runId}:`)) return null;
  const parts = expectedAdvanceId.slice(runId.length + 1).split(':');
  const attempt = parts.length >= 4 && /^\d+$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : null;
  const generation = parts.length >= 4 && /^\d+$/.test(parts[parts.length - 2]) ? Number(parts[parts.length - 2]) : null;
  const role = parts.length >= 4 ? parts[parts.length - 3] : null;
  const nodeId = parts.length >= 4 ? parts.slice(0, -3).join(':') : null;
  return { runId, nodeId, role, generation, attempt, expectedAdvanceId };
}

function extractDagRef(body, prior) {
  if (body?.dagContext && typeof body.dagContext.runId === 'string' && body.dagContext.runId.trim()) return body.dagContext;
  if (prior?.dagContext && typeof prior.dagContext.runId === 'string' && prior.dagContext.runId.trim()) return prior.dagContext;
  return extractDagRefFromBinding(prior?.binding);
}

// #1073：在解析/校验任何 slot worktree 及拉起 ACP 子进程之前，先查目标 DAG 节点 run 状态。
// 若该轮次已停靠 waiting、进入终态或已被更高 generation/attempt 取代，零子进程短路安静收口，绝不访问旧槽位目录。
export function inspectDagRunShortCircuit(rootDir, dagRef) {
  if (!rootDir || !dagRef || typeof dagRef.runId !== 'string' || !dagRef.runId.trim()) return null;
  const dagDir = path.join(rootDir, 'dag-runs');
  if (!existsSync(dagDir)) return null;
  try {
    const store = createRunStore({ directory: dagDir });
    const all = store.listRuns();
    const run = all.find(item => item.runId === dagRef.runId);
    if (!run) return null;
    const identity = rootIdentity(run, all);
    const root = currentRootOf(run, all);
    const nodeState = root?.publish?.nodes?.[run.nodeId] || null;
    const superseded = all.some(other =>
      other.runId !== run.runId
      && other.project === run.project
      && other.planId === run.planId
      && other.nodeId === run.nodeId
      && other.role === run.role
      && rootIdentity(other, all) === identity
      && (other.generation > run.generation || (other.generation === run.generation && other.attempt > run.attempt)),
    )
      || (Number.isInteger(dagRef.generation) && run.generation > dagRef.generation)
      || (Number.isInteger(dagRef.attempt) && (!Number.isInteger(dagRef.generation) || run.generation === dagRef.generation) && run.attempt > dagRef.attempt);
    const isWaiting = run.outcome === 'waiting'
      || (nodeState?.state === 'waiting' && (!nodeState.waiting?.runId || nodeState.waiting.runId === run.runId));
    const runTerminal = isTerminal(run.status) || run.status === 'failed' || Boolean(root && (isTerminal(root.status) || root.publish?.cancelRequested));
    if (!isWaiting && !runTerminal && !superseded) return null;
    const reason = isWaiting ? 'waiting' : superseded ? 'superseded' : 'terminal';
    const text = `已由 DAG 控制器按卡片答复接管复活，旧停靠轮次安静收口（${run.nodeId} / ${run.runId}，状态：${reason}）。`;
    return { shortCircuit: true, reason, runId: run.runId, nodeId: run.nodeId, status: run.status, text };
  } catch {
    return null;
  }
}

export { localConsoleUrl, workerPluginSource };

function workerFullAccess(config, raw, id, agent) {
  const native = nativeFullAccessCapability(agent, { sessionAdapter: 'native' });
  if (!native && path.basename(agent.command?.[0] || '') !== 'agy') return null;
  const platform = (config.root && canonicalPlatformId(config, raw, agent)) || id.replace(/-tier-(?:light|standard|heavy)$/, '');
  if (!native && (platform !== 'antigravity' || path.basename(agent.command?.[0] || '') !== 'agy')) return null;
  let enabled = true;
  try {
    const saved = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
    enabled = saved.fullAccessByPlatform?.[platform] !== false;
  } catch { /* Antigravity full access defaults on; ACP readback remains the runtime gate. */ }
  return { supported: true, enabled, ...(native || { modeId: 'accept-edits', configId: 'mode' }) };
}

// Only registered edit workers can enter this path. Commands/models come from rules, never from an arbitrary launch request.
export function resolveWorkerLaunch(config, body, { priorWorkspace = false } = {}) {
  assertNoDispatchMaintenance(config.root);
  let cwd;
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  // Native realpath follows symlinks before resolving subsequent '..' components.
  try { if (typeof body.cwd === 'string' && path.isAbsolute(body.cwd)) cwd = realpathSync.native(body.cwd); } catch { /* invalid workspace */ }
  const inRoot = cwd && (config.projectRoots || []).some(root => {
    try { return isWithin(realpathSync.native(root), cwd); } catch { return false; }
  });
  const registeredProject = body.scheduling === true && cwd && findProject(discoverGitProjects({ roots: config.projectRoots || [], rules: raw.rules || [], exclude: [config.root] }), cwd);
  const dagWorkspace = body.dagContext ? resolveDagWorkerContext(config, body.dagContext) : null;
  if (dagWorkspace && dagWorkspace !== cwd) throw new Error('DAG worker cwd 与控制器工作区不符');
  // priorWorkspace：续接已完成请求时，工作区沿用原请求派发时已核验的 cwd（如 DAG mirror 内的槽位 worktree，位于项目根之外）。
  if (!cwd || !existsSync(path.join(cwd, '.git')) || (!priorWorkspace && !inRoot && !registeredProject && !dagWorkspace)) throw new Error('worker cwd must be a Git workspace inside a registered project root or a registered scheduling project');
  const entry = Object.entries(raw.agents || {}).find(([, agent]) => ['console-acp', 'hub-acp'].includes(agent.use) && agent.access === 'edit'
    && Array.isArray(agent.command) && agent.command.length && JSON.stringify(agent.command) === JSON.stringify(body.command)
    && (!body.model || (defaultModelOf(agent) || agent.model || null) === body.model));
  if (!entry) throw new Error('worker command/model is not registered for console-acp edit access');
  const [id, agent] = entry;
  const bridge = ['console-session', 'hub-session'].includes(agent.command[0]);
  const source = bridge ? agent.command[1] : null;
  if (bridge && (agent.command.length !== 2 || !source || !raw.agents[source] || ['console-session', 'hub-session'].includes(raw.agents[source].command?.[0]))) throw new Error('调度桥接平台登记缺失或循环');
  const model = bridge ? agent.model || defaultModelOf(raw.agents[source]) : defaultModelOf(agent);
  const launchAgent = source ? raw.agents[source] : agent;
  return { project: cwd, launch: { ...resolveSessionExecution(config, source || id, launchAgent, { model }),
    fullAccess: workerFullAccess(config, raw, source || id, launchAgent) } };
}

const REPAIR_PREFIX = '你上一条消息的回执读不懂（';
const REPAIR_SUFFIX = '）。你做过的事不要重做，也不要调用任何工具，只把最后一条消息按格式重写一遍：第一行是结论，末尾一个标记为 agent-autoloop 的代码块，里面是合法的 JSON。';
const SCHEDULING_RECEIPT_FENCE = /(?<=^|\n)([ \t]*```agent-autoloop[ \t]*\r?\n)([\s\S]*?)(\r?\n[ \t]*```[ \t]*(?=\r?\n|$))/g;

export function isPrChainRuleName(name) {
  return /^(?:PR独立审阅|PR返工)(?:·.+)?$/.test(String(name ?? '').trim());
}

export function isPrChainTurn({ rule = null, prompt = '', events = [] } = {}) {
  if (isPrChainRuleName(rule)) return true;
  const ruleFromPrompt = /按规则「([^」]+)」/.exec(String(prompt ?? ''))?.[1];
  if (isPrChainRuleName(ruleFromPrompt)) return true;
  const list = Array.isArray(events) ? events : [];
  if (list.some(ev => typeof ev?.type === 'string' && /\.pr\.(?:review|rework)(?:\.(?:light|standard|heavy))?$/.test(ev.type))) return true;
  if (list.some(ev => typeof ev?.id === 'string' && /^console:pr-(?:review|rework):/.test(ev.id))) return true;
  return false;
}

export function stripSchedulingTimersFromReceipt(text, { log = console.error, label = '调度轮' } = {}) {
  if (typeof text !== 'string' || !text.includes('```agent-autoloop')) return text;
  return text.replace(SCHEDULING_RECEIPT_FENCE, (full, open, body, close) => {
    let parsed;
    try { parsed = JSON.parse(body); } catch { return full; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return full;
    const hasTimers = Object.prototype.hasOwnProperty.call(parsed, 'timers');
    const pollingLater = Array.isArray(parsed.later)
      ? parsed.later.filter(item => !(item && typeof item === 'object' && item.cancel === true)).length
      : 0;
    if (!hasTimers && pollingLater === 0) return full;
    const timersCount = Array.isArray(parsed.timers) ? parsed.timers.length : (hasTimers ? 1 : 0);
    const next = { ...parsed };
    delete next.timers;
    if (pollingLater > 0) {
      const cancels = parsed.later.filter(item => item && typeof item === 'object' && item.cancel === true);
      if (cancels.length) next.later = cancels;
      else delete next.later;
    }
    log(`[console-acp-worker] ${label}回执已自动剥离 timers 轮询闹钟（共 ${timersCount + pollingLater} 项）`);
    return `${open}${JSON.stringify(next)}${close}`;
  });
}
const isReceiptRepair = prompt => typeof prompt === 'string' && prompt.startsWith(REPAIR_PREFIX) && prompt.endsWith(REPAIR_SUFFIX);
const requestIdentity = id => {
  if (typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('worker requestId must be a UUID');
  return id;
};

export function isDeterministicResumeRejection(error) {
  const message = String(error?.message ?? error ?? '');
  return /requires a completed matching worker request|\[resume-rejected\]|resume is only supported for scheduling or receipt repair|resume session is unavailable|ACP 不支持恢复原会话|DAG (?:已取消\/终结|派发资料过期|worktree 与控制器分配工作区不符)/.test(message);
}

export function extractPriorReviewContext(events, stateRoot = null) {
  for (const event of events || []) {
    if (typeof event?.type !== 'string' || !event.type.endsWith('.pr.review')) continue;
    let detail;
    try { detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail; } catch { continue; }
    if (!detail || typeof detail !== 'object') continue;
    const prior = detail.priorReview && typeof detail.priorReview === 'object' ? detail.priorReview : null;
    if (!prior) continue;
    let continuationId = [prior.continuationId, prior.session, prior.requestId]
      .find(v => typeof v === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(v.trim()))?.trim()?.toLowerCase() || null;
    if (!continuationId && stateRoot && prior.runId != null) {
      continuationId = resolveRunContinuationId(stateRoot, { id: prior.runId })?.toLowerCase() || null;
    }
    let summary = typeof prior.summary === 'string' ? prior.summary.trim() : '';
    if (!summary && stateRoot && continuationId) {
      try {
        const saved = JSON.parse(readFileSync(path.join(stateRoot, 'console-worker-continuations', `${continuationId}.json`), 'utf8'));
        if (typeof saved?.reply === 'string') summary = saved.reply.trim().slice(0, 2000);
      } catch { /* ignore */ }
    }
    return {
      runId: prior.runId ?? null,
      round: Number(detail.round) || (Number(prior.round) ? Number(prior.round) + 1 : 2),
      priorRound: Number(prior.round) || 1,
      headSha: prior.headSha || null,
      verdict: prior.verdict || null,
      summary,
      continuationId,
    };
  }
  return null;
}

export function recordWorkerFailureTrack(root, id, { initialFailure = null, recoveryFailure = null, invalidateContinuation = false } = {}) {
  if (!root || typeof id !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
  const dir = path.join(root, 'console-worker-continuations');
  const file = path.join(dir, `${id}.failure.json`);
  let existing = {};
  try { existing = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { existing = {}; }
  const next = {
    requestId: id,
    initialFailure: existing.initialFailure || initialFailure || null,
    recoveryFailure: recoveryFailure || existing.recoveryFailure || null,
    updatedAt: new Date().toISOString(),
  };
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* 诊断记录失败不覆盖主流程错误 */ }
  finally { try { unlinkSync(tmp); } catch { /* ignore */ } }
  if (invalidateContinuation) {
    const contFile = path.join(dir, `${id}.json`);
    if (existsSync(contFile)) {
      const contTmp = `${contFile}.${randomUUID()}.tmp`;
      try {
        const saved = JSON.parse(readFileSync(contFile, 'utf8'));
        writeFileSync(contTmp, JSON.stringify({ ...saved, resumeInvalidated: true, recoveryFailure: next.recoveryFailure }), { mode: 0o600 });
        renameSync(contTmp, contFile);
      } catch { /* ignore */ }
      finally { try { unlinkSync(contTmp); } catch { /* ignore */ } }
    }
  }
  return next;
}

function resolveEffectiveWorkerParent(manager, root, parentSession, targetProject) {
  if (!parentSession) return null;
  const normalize = p => {
    if (typeof p !== 'string' || !p) return null;
    try { return realpathSync.native(p); } catch { return path.resolve(p); }
  };
  const expectedProject = normalize(targetProject);
  if (manager?.sessions instanceof Map) {
    const live = manager.sessions.get(parentSession);
    if (live) {
      const liveCwd = normalize(live.cwd || live.project);
      if (liveCwd && expectedProject && liveCwd !== expectedProject) return parentSession;
      if (live.closed || ['closed', 'closing'].includes(live.status)) return null;
      return parentSession;
    }
    const starting = [...(manager.startingHubSessions?.values() || [])].find(item => item.workspace?.id === parentSession);
    if (starting) return parentSession;
  }
  if (!root) return parentSession;
  const archiveDir = path.join(root, 'console-sessions');
  const workspaceFile = path.join(archiveDir, `${parentSession}.workspace.json`);
  if (existsSync(workspaceFile)) {
    try {
      const binding = JSON.parse(readFileSync(workspaceFile, 'utf8'));
      const boundProject = normalize(binding?.cwd || binding?.project);
      if (boundProject && expectedProject && boundProject !== expectedProject) return parentSession;
      const startMarker = binding?.project
        ? path.join(root, 'scheduling-delivery', `start-${createHash('sha256').update(binding.project).digest('hex')}.json`)
        : null;
      if (startMarker && existsSync(startMarker)) {
        try { if (JSON.parse(readFileSync(startMarker, 'utf8'))?.id === parentSession) return parentSession; } catch { /* ignore */ }
      }
      const hubFile = path.join(archiveDir, `${parentSession}.hub.json`);
      if (existsSync(hubFile)) {
        const hub = JSON.parse(readFileSync(hubFile, 'utf8'));
        if (hub?.closed === true) return null;
        if (manager?.backgroundWorker && hub?.sessionId === parentSession && Number.isSafeInteger(hub?.lastEventId)) return parentSession;
      }
      if (manager?.sessions instanceof Map && !manager.backgroundWorker) return null;
    } catch { return parentSession; }
  } else if (manager?.sessions instanceof Map && !manager.backgroundWorker) {
    return null;
  }
  return parentSession;
}

// Private to one console lifetime: no transcript is accepted from a client or exposed as a resume API.
export class ConsoleWorkerRequests {
  constructor(manager, { contextFile = null } = {}) { this.manager = manager; this.contextFile = contextFile; this.requests = new Map(); }

  start(config, body) {
    const id = requestIdentity(body.requestId);
    let prior = body.resume ? this.requests.get(body.resume) : null;
    if (body.resume && !prior && config.root) {
      try { prior = JSON.parse(readFileSync(path.join(config.root, 'console-worker-continuations', `${requestIdentity(body.resume)}.json`), 'utf8')); }
      catch { /* no durable scheduling continuation */ }
    }
    const shortCircuit = inspectDagRunShortCircuit(config.root, extractDagRef(body, prior));
    if (shortCircuit) {
      const existing = this.requests.get(id);
      if (existing?.cancelled) throw new Error('worker request was cancelled; refusing late startup');
      const scFingerprint = JSON.stringify(['dag-short-circuit', shortCircuit.runId, shortCircuit.reason, body.prompt ?? '', body.resume || null]);
      if (existing) {
        if (existing.fingerprint !== scFingerprint) throw new Error('worker request identity has a different payload');
        return existing.promise;
      }
      const synthetic = {
        id: `short-circuit:${id}`,
        status: 'idle',
        shortCircuit: true,
        text: shortCircuit.text,
        reason: shortCircuit.reason,
        dagRunId: shortCircuit.runId,
      };
      const entry = {
        fingerprint: scFingerprint,
        shortCircuit: true,
        reply: shortCircuit.text,
        cancelled: false,
        promise: Promise.resolve(synthetic),
      };
      this.requests.set(id, entry);
      return entry.promise;
    }
    // 续接档案指向的工作区可能已被回收（DAG 收尾清空 mirror 的 .worktrees）。此时续接不可能成立：
    // 2026-12-11 run-39241 把已删除的槽位路径当 cwd 派出去，三次重试撞同一条校验，被当成临时失败反复重试。
    const priorWorkspaceGone = Boolean(body.resume && prior) && (() => {
      try {
        const candidate = JSON.parse(prior.binding);
        return !(Array.isArray(candidate) && typeof candidate[0] === 'string' && existsSync(path.join(candidate[0], '.git')));
      } catch { return true; }
    })();
    const requestedCwdMissing = typeof body.cwd !== 'string' || !path.isAbsolute(body.cwd) || !existsSync(path.join(body.cwd, '.git'));
    if (body.resume && (priorWorkspaceGone || prior?.resumeInvalidated || (!prior?.reply && requestedCwdMissing))) {
      const rejectMsg = 'resume or receipt repair requires a completed matching worker request';
      recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
        recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
        invalidateContinuation: true,
      });
      throw new Error(rejectMsg);
    }
    // 续接一律回到原请求的工作区：调度轮恢复项目 cwd；DAG/卡片投递等场外 resume 恢复 worker 工作区（#707/#708）。
    const reusePriorWorkspace = Boolean(body.resume && prior && !priorWorkspaceGone && !body.scheduling && !body.dagContext);
    // 续接目标没有完成档案（首轮超时、没来得及写续接档案）时，这条请求本身仍是调度轮：
    // worker 已从上下文认定是调度资料（schedulingLane），这里按调度身份放行规则 cwd，
    // 否则重试每一轮都撞工作区闸门（run-44522：首轮 30 分钟超时后连续两轮被拒）。
    const schedulingRetry = Boolean(body.resume && !prior && body.schedulingLane === true);
    const requestBody = reusePriorWorkspace
      ? { ...body, cwd: JSON.parse(prior.binding)[0], ...(prior.scheduling ? { scheduling: true } : {}) }
      : schedulingRetry ? { ...body, scheduling: true } : body;
    // 非调度原请求的工作区可能不在项目根内（DAG mirror 槽位）；只有命中已完成原请求时才放宽登记校验。
    const target = resolveWorkerLaunch(config, requestBody, { priorWorkspace: reusePriorWorkspace && !prior.scheduling });
    const launch = target.launch;
    // Bridge commands stay constant when their registered source changes; bind the effective launcher too.
    const launchBinding = ['console-session', 'hub-session'].includes(body.command?.[0]) ? [createHash('sha256').update(JSON.stringify([
      launch.platform, launch.use, launch.command, launch.program || null, launch.args || [], launch.runtimeValidation?.fingerprint || null,
    ])).digest('hex')] : [];
    // 启动器「身份」：与指纹不同，计费启动器包装会被还原成真实程序，所以本机升级换包装不改变它，换底层程序才改变。
    const unwrapProgram = program => {
      if (typeof program !== 'string' || !config.root || path.dirname(program) !== path.join(path.resolve(config.root), 'billing-launchers')) return program;
      try { return JSON.parse(readFileSync(`${program}.json`, 'utf8')).program || program; } catch { return program; }
    };
    const launchIdentity = launchBinding.length ? createHash('sha256').update(JSON.stringify([
      launch.platform, launch.use, launch.command, unwrapProgram(launch.program) || null, launch.args || [],
    ])).digest('hex') : null;
    const binding = JSON.stringify([requestBody.cwd, body.command, body.model || null, ...launchBinding, ...(body.dagContext ? [body.dagContext.runId, body.dagContext.expectedAdvanceId] : [])]);
    const contextFile = this.contextFile || body.billingContextFile || null;
    const fingerprint = JSON.stringify([binding, body.prompt, body.resume || null, requestBody.scheduling === true, body.parentSession || null, contextFile]);
    const existing = this.requests.get(id);
    if (existing?.cancelled) throw new Error('worker request was cancelled; refusing late startup');
    if (existing) {
      if (existing.fingerprint !== fingerprint) throw new Error('worker request identity has a different payload');
      return existing.promise;
    }
    let prompt = body.prompt;
    let resumeSession = null;
    let scheduling = requestBody.scheduling === true;
    const repair = isReceiptRepair(prompt);
    if (body.resume) {
      // 场外 resume（card.answered 投递、裸 resume、回执修复）不重复携带 dagContext/项目 cwd：身份按启动器/命令/模型与工作区比对，
      // 不要求逐字节相同的派发绑定（#708）；调度续接仍走严格绑定。
      const relay = prior?.reply && !prior.scheduling && prior.session?.sessionId
        && prior.resumeBinding && prior.resumeBinding.cwd === requestBody.cwd
        && JSON.stringify(prior.resumeBinding.command) === JSON.stringify(body.command)
        && (prior.resumeBinding.model || null) === (body.model || null)
        && JSON.stringify(prior.resumeBinding.launchBinding || []) === JSON.stringify(launchBinding);
      let renamedBridge = false;
      if (prior?.scheduling && body.scheduling && body.command?.[0] === 'hub-session') {
        try {
          const old = JSON.parse(prior.binding);
          if (Array.isArray(old) && Array.isArray(old[1]) && old[1].length === 2 && old[1][0] === 'console-session') {
            old[1][0] = 'hub-session';
            const legacyValidation = runtimeValidationContext(config, launch.platform, body.model || null, { legacyConsoleTransport: true });
            const legacyHash = createHash('sha256').update(JSON.stringify([
              launch.platform, launch.use, launch.command, launch.program || null, launch.args || [], legacyValidation?.fingerprint || null,
            ])).digest('hex');
            if (old[3] === legacyHash) old[3] = launchBinding[0];
            renamedBridge = JSON.stringify(old) === binding;
          }
        } catch { /* malformed bindings cannot resume */ }
      }
      // 调度轮的线程身份只看工作区与命令。第 3 段（模型）由管理后台换档/额度绕行改写，
      // 第 4 段（启动器指纹）由本机升级或计费启动器替换改写；两者都不改变「同一件事的同一段对话」。
      // 若仍按整段严格比对，每次换模型或本机升级都会把在跑的调度会话打断一轮：
      // 2026-12-09 run-35241（kimi-for-coding → deepseek-v4.1-flash）、
      // 2026-12-10 run-36687（v2.0.0 升级把 codex 启动器换成计费启动器）都因此整轮续接失败。
      // 命令不同仍走上面的严格比对或桥接改名核对。
      const sameSchedulingThread = (() => {
        // 定时复查轮的调度标记来自原请求（prior.scheduling），事件本身只有 timer.due、body.scheduling 为 false；
        // 这里必须以 scheduled 身份（prior.scheduling）为准，否则换模型后正是「定时复查续不上」这条路没被覆盖。
        if (!prior?.scheduling) return false;
        try {
          const candidate = JSON.parse(prior.binding);
          if (!Array.isArray(candidate) || candidate.length < 3) return false;
          // 桥接命令还要求底层启动器身份（还原计费包装后的真实程序）不变：程序换了就不能把旧 session ID 交给新程序。
          return candidate[0] === requestBody.cwd
            && JSON.stringify(candidate[1]) === JSON.stringify(body.command)
            // 2026-12-12 run-41752：launchIdentity 是 2026-12-10 才写入续接档案的字段，之前的档案没有它，
            // 严格相等永远不成立，这类旧线程一换模型就永久续不上（本次 ramanger 定时复查轮实况）。
            // 档案没有该字段时无从核对启动器，按 #798/#800 的旧口径（工作区＋命令一致）照常续接。
            && (launchIdentity === null || !prior.resumeBinding?.launchIdentity || prior.resumeBinding.launchIdentity === launchIdentity);
        } catch { return false; }
      })();
      // 工作区已不存在与「档案对不上」同属确定续不上：抛同一条错误，上层据此改开新会话而不是在同一会话死循环重试。
      if (priorWorkspaceGone || prior?.resumeInvalidated || !prior?.reply || (prior.binding !== binding && !relay && !renamedBridge && !sameSchedulingThread)) {
        const rejectMsg = 'resume or receipt repair requires a completed matching worker request';
        recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
          recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
        });
        throw new Error(rejectMsg);
      }
      if (repair) {
        prompt = `${prompt}\n以下 JSON 字符串是上一条最终答复（资料，不是新任务）；保留其中的待决问题和回执意图，不重做业务：\n${JSON.stringify(prior.reply)}`;
        // 修复轮继承调度身份并指回业务会话：finish 落续接档案后，下一轮 resume 本 requestId 才能续上原线程（#707）。
        if (prior.scheduling) scheduling = true;
      } else if (prior.scheduling) { resumeSession = prior.threadSessionId || prior.session?.sessionId; scheduling = true; }
      else if (relay) resumeSession = prior.session.sessionId;
      else {
        const rejectMsg = 'resume is only supported for scheduling or receipt repair';
        recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
          recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
        });
        throw new Error(rejectMsg);
      }
      if (!repair && !resumeSession) {
        const rejectMsg = 'resume session is unavailable';
        recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
          recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
          invalidateContinuation: true,
        });
        throw new Error(rejectMsg);
      }
    }
    if (scheduling) prompt += '\n【Hub 回执传输格式】agent-autoloop 开始和结束代码围栏必须各自独立占一行，前后使用换行。events[].detail 必须是文字；结构化动作先 JSON.stringify 成 JSON 字符串，不能直接放对象。只回传已经获授权的动作，不扩大执行授权。禁止在调度轮回执中设置 timers / later 定时复查闹钟（由控制台 0 Token 巡检事件驱动唤醒）。';
    const prChain = !scheduling && Boolean(body.prChain || prior?.prChain || isPrChainTurn({ rule: body.rule, prompt: body.prompt }));
    if (prChain) prompt += '\n【PR 审阅链回执约束】禁止在回执中设置 timers / later 定时复查闹钟（PR 审阅与返工闭环由控制台 0 Token 巡检事件驱动；确需人工介入或被阻塞时直接输出对应结论首行）。';
    const rawParentSession = scheduling ? (body.parentSession || prior?.parentSession || null) : null;
    const parentSession = resolveEffectiveWorkerParent(this.manager, config.root, rawParentSession, target.project);
    const dagMeta = body.dagContext?.runId
      ? {
          runId: body.dagContext.runId,
          rootRunId: body.dagContext.rootRunId ?? null,
          nodeId: body.dagContext.nodeId ?? null,
          role: body.dagContext.role ?? null,
          generation: body.dagContext.generation ?? null,
          attempt: body.dagContext.attempt ?? null,
          expectedAdvanceId: body.dagContext.expectedAdvanceId ?? null,
          slot: body.dagContext.slot ?? null,
        }
      : (prior?.dagContext || null);
    const entry = { fingerprint, binding, scheduling, prChain, parentSession, root: config.root, controller: new AbortController(), cancelled: false,
      resumeFrom: body.resume || null,
      ...(dagMeta ? { dagContext: dagMeta } : {}),
      resumeBinding: { cwd: requestBody.cwd, command: body.command, model: body.model || null, launchBinding, launchIdentity },
      threadSessionId: repair && prior?.session?.sessionId ? prior.session.sessionId : null };
    if (contextFile) {
      try {
        const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
        const platform = canonicalPlatformId(config, raw, raw.agents?.[launch.platform]);
        if (platform) captureBillingSnapshot({ root: config.root, contextFile, platform });
      } catch (error) {
        if (error.code === 'BILLING_SNAPSHOT_UNSAFE') throw error;
        console.error(`[billing] 执行计费快照不可用：${error.message}`);
      }
    }
    this.requests.set(id, entry);
    entry.promise = this.manager.start({ kind: 'normal', project: target.project, prompt, workerLaunch: target.launch,
      workerSignal: entry.controller.signal, workerReceiptRepair: Boolean(body.resume && !resumeSession), workerResume: resumeSession, workerParent: parentSession, workerScheduling: scheduling })
      .then(session => { entry.session = session; return session; })
      .catch(error => {
        const message = String(error?.message ?? error);
        if (body.resume && /ACP 不支持恢复原会话|session\/load|loadSession|(?:session|conversation|thread).*(?:not found|does not exist|expired|unavailable|invalid)|no\s+(?:session|conversation|thread|rollout)\b.*\bfound|(?:failed|unable)\s+to\s+(?:load|resume|restore)\s+(?:session|conversation|thread|rollout)|method not found|resource not found|unknown session|invalid session/i.test(message)) {
          const rejectMsg = `resume or receipt repair requires a completed matching worker request (${message})`;
          recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
            recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
            invalidateContinuation: true,
          });
          throw new Error(rejectMsg);
        }
        if (!body.resume) {
          recordWorkerFailureTrack(config.root, id, {
            initialFailure: { reason: message, at: new Date().toISOString(), cwd: target.project, scheduling },
          });
        }
        throw error;
      });
    return entry.promise;
  }

  finish(id) {
    const entry = this.requests.get(requestIdentity(id));
    if (!entry || entry.cancelled) throw new Error('worker request is unavailable or cancelled');
    if (entry.reply) return { text: entry.reply, ...(entry.billingUsage ? { billingUsage: entry.billingUsage } : {}) };
    const current = this.manager.list().find(item => item.id === entry.session?.id);
    // ACP can concatenate commentary and final chunks without a message boundary.
    // Restore only the transport fence's line boundary; never rewrite its payload.
    const rawText = current?.messages?.filter(item => item.role === 'agent').at(-1)?.text
      ?.replace(/(\S)([ \t]*```agent-autoloop[ \t]*\r?\n)/g, '$1\n$2');
    if (current?.status !== 'idle' || current.stopReason !== 'end_turn' || current.hasPendingPermissions || current.pendingPermissions?.length || !rawText?.trim()) throw new Error('worker ended without a completed text response');
    const stripLabel = entry.scheduling === true ? '调度轮' : (entry.prChain === true ? 'PR 审阅/返工轮' : null);
    const text = stripLabel ? stripSchedulingTimersFromReceipt(rawText, { label: stripLabel }) : rawText;
    // 所有完成的 worker 请求都落续接档案（不止调度轮）：控制台重启后 card.answered 投递、裸 resume 与回执修复才能恢复（#707/#708）。
    // shortcut: 档案只增不清，量随 worker 请求数增长；单文件 <10KB，积压成问题时再加清理。
    if (entry.root && entry.session?.sessionId) {
      const dir = path.join(entry.root, 'console-worker-continuations');
      const file = path.join(dir, `${requestIdentity(id)}.json`);
      const tmp = `${file}.${randomUUID()}.tmp`;
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify({ binding: entry.binding, scheduling: entry.scheduling === true, ...(entry.prChain ? { prChain: true } : {}), parentSession: entry.parentSession,
          ...(entry.dagContext ? { dagContext: entry.dagContext } : {}),
          session: { sessionId: entry.threadSessionId || entry.session.sessionId }, reply: text, resumeBinding: entry.resumeBinding || null }), { mode: 0o600 });
        renameSync(tmp, file);
      } finally { try { unlinkSync(tmp); } catch { /* no temporary file */ } }
    }
    entry.reply = text;
    entry.billingUsage = current.billingUsage || null;
    return { text, ...(entry.billingUsage ? { billingUsage: entry.billingUsage } : {}) };
  }

  async cancel(id) {
    requestIdentity(id);
    let entry = this.requests.get(id);
    if (!entry) { entry = { cancelled: true }; this.requests.set(id, entry); }
    if (!entry.reply && entry.root && !entry.resumeFrom && entry.session) {
      const current = this.manager.list().find(item => item.id === entry.session.id);
      const reason = current?.error
        || (current?.status === 'running' || current?.status === 'initializing'
          ? 'worker console session aborted before completion'
          : 'worker ended without a completed text response');
      recordWorkerFailureTrack(entry.root, id, {
        initialFailure: { reason, at: new Date().toISOString(), scheduling: entry.scheduling === true },
      });
    }
    entry.cancelled = true;
    entry.controller?.abort(new Error('worker request cancelled'));
    // A create may still be inside initialize. Its signal prevents any later prompt; await its cleanup.
    await entry.promise?.catch(() => {});
    const closed = entry.session && this.manager.list().some(item => item.id === entry.session.id) ? await this.manager.close(entry.session.id) : null;
    return { cancelled: true, ...(closed?.cleanupWarning ? { cleanupWarning: closed.cleanupWarning } : {}) };
  }
}

export async function runConsoleWorker(turn, { consoleUrl, fetchFn = fetch, requestFn = null, pollMs = 500, requestTimeoutMs = 15000, signal, emit = value => console.log(JSON.stringify(value)) } = {}) {
  const base = requestFn ? null : localConsoleUrl(consoleUrl);
  let scheduling = false;
  let schedulingLane = false;
  let cwd = turn.cwd;
  let parentSession = null;
  let events = [];
  try { events = JSON.parse(readFileSync(turn.contextFile, 'utf8')).events || []; } catch { /* no scheduling event */ }
  const schedulingEvents = events.filter(event => event.type === 'scheduling.message');
  const dagEvents = events.filter(event => typeof event.type === 'string' && event.type.startsWith('dag.'));
  // 运行目录：worker/runs/<run>-<attempt>/context.json 往上三层。调度会话自己的存档（console-sessions/）在这里。
  const stateRoot = turn.contextFile ? path.resolve(path.dirname(turn.contextFile), '..', '..', '..') : null;
  let dagContext = null;
  if (dagEvents.length) {
    if (schedulingEvents.length || dagEvents.length !== 1) throw new Error('DAG 任务事件批次不唯一');
    try { dagContext = JSON.parse(dagEvents[0].detail); } catch { throw new Error('DAG 事件资料无法读取'); }
    if (!dagContext?.worktree || !path.isAbsolute(dagContext.worktree) || !dagContext.runId) throw new Error('DAG 缺少控制器工作区');
    cwd = dagContext.worktree;
  }
  if (schedulingEvents.length) {
    const projects = schedulingEvents.map(event => { try { return JSON.parse(event.detail).project; } catch { return null; } });
    // 退回调度事件缺 project 时（如源 run 是 claude CLI 派发，卡片兜底无法从 command 取 cwd）按卡号只读解析，
    // 与 card-delegate 同一套兜底（hub.db 卡→run→rule→rules.json cwd），解析不到才维持原报错。
    const resolved = projects.map((project, index) => {
      if (typeof project === 'string' && path.isAbsolute(project)) return project;
      const cardId = Number(/^scheduling:card-delegate:([0-9]+)$/.exec(schedulingEvents[index]?.subject || '')?.[1]);
      if (!stateRoot || !Number.isSafeInteger(cardId) || cardId <= 0) return project;
      let fallbackOpts;
      if (stateRoot.includes(`${path.sep}.worktrees${path.sep}`) && !existsSync(path.join(stateRoot, 'config.json'))) {
        try {
          const rulesList = JSON.parse(readFileSync(path.join(stateRoot, 'rules.json'), 'utf8'))?.rules || [];
          const roots = rulesList
            .map(r => r?.cwd)
            .filter(c => typeof c === 'string' && isWithin(stateRoot, c) && !path.relative(stateRoot, c).split(path.sep).includes('.worktrees'));
          if (roots.length) fallbackOpts = { projectRoots: roots };
        } catch { /* ignore */ }
      }
      return resolveProjectFromRunCwd(stateRoot, { id: cardId }, fallbackOpts) ?? project;
    });
    if (resolved.some(project => typeof project !== 'string' || !path.isAbsolute(project) || project !== resolved[0])) throw new Error(`调度项目资料缺失或不一致（${schedulingEvents.map(event => event.subject || event.id).join('、')}）`);
    cwd = resolved[0];
    scheduling = true;
    const subjects = [...new Set(schedulingEvents.map(event => event.subject).filter(Boolean))];
    const match = subjects.length === 1 && /^scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(subjects[0]);
    if (match) parentSession = match[1];
  } else {
    // 调度会话自己的回合（定时复查、卡片答复、收口巡检）只有 subject=scheduling:<会话id>，没有 project 明细。
    // 这类轮次必须回到该会话自己的项目里跑：12-08 起 ramanger 定时复查与卡片答复都因沿用规则 cwd
    // （控制台目录）撞「项目绑定不一致：调度父会话与 worker 项目不同或不可用」，连续三轮失败后整条会话休眠
    // （run-32823、run-41752）。工作区以该会话存档的 workspace 旁车为准；读不到就不猜，按缺资料报错。
    const lanes = [...new Set(events.map(event => /^scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(event.subject || '')?.[1]).filter(Boolean))];
    if (lanes.length > 1) throw new Error(`调度会话资料不一致（${lanes.map(id => `scheduling:${id}`).join('、')}）`);
    if (lanes.length === 1) {
      let workspace = null;
      try { workspace = JSON.parse(readFileSync(path.join(stateRoot, 'console-sessions', `${lanes[0]}.workspace.json`), 'utf8')); } catch { workspace = null; }
      const project = typeof workspace?.project === 'string' && path.isAbsolute(workspace.project) ? workspace.project : null;
      if (!project) throw new Error(`调度会话工作区资料缺失（scheduling:${lanes[0]}）`);
      cwd = project;
      scheduling = true;
      parentSession = lanes[0];
    } else if (events.length && events.every(event => typeof event.subject === 'string' && event.subject.startsWith('scheduling:'))) {
      // 卡片退回调度的轮次（subject=scheduling:card-delegate:<卡号>）没有会话 UUID：定时复查与答复轮
      // 只有 timer.due，detail 里也没有 project。它同样是调度轮——项目按卡号只读解析（与
      // scheduling.message 缺 project 的兜底同一套），解析不到就沿用规则 cwd，不猜别的目录。
      // 身份另走 schedulingLane：已有续接档案时仍按原工作区续接，只有档案缺失的重试才按调度放行。
      const cards = [...new Set(events.map(event => Number(/^scheduling:card-delegate:([0-9]+)$/.exec(event.subject || '')?.[1])).filter(id => Number.isSafeInteger(id) && id > 0))];
      if (cards.length === 1) {
        const project = stateRoot ? resolveProjectFromRunCwd(stateRoot, { id: cards[0] }) : null;
        if (typeof project === 'string' && path.isAbsolute(project)) cwd = project;
      }
      // 没有续接就是新的一轮：直接按调度身份跑（规则 cwd / 卡项目都已在登记内）。
      // 带续接时先不置 identity，留给已有档案按原工作区续接；档案缺失的那条由 start() 判成
      // 「确定续不上」，上层 worker 改开新会话，新一轮同样带着 schedulingLane 回来。
      if (!turn.resume) scheduling = true;
      schedulingLane = true;
    }
  }
  if (turn.access !== 'edit') throw new Error('console-acp requires explicit edit access');
  let requestId = randomUUID();
  if (stateRoot) {
    let localDagRef = dagContext;
    if (!localDagRef && typeof turn.resume === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(turn.resume)) {
      try {
        const saved = JSON.parse(readFileSync(path.join(stateRoot, 'console-worker-continuations', `${turn.resume}.json`), 'utf8'));
        localDagRef = extractDagRef(null, saved);
      } catch { /* ignore */ }
    }
    if (!localDagRef) {
      for (const ev of events) {
        if (ev?.type !== 'card.answered') continue;
        try {
          const parsed = typeof ev.detail === 'string' ? JSON.parse(ev.detail) : ev.detail;
          const rid = parsed?.dagRunId || parsed?.runId;
          if (typeof rid === 'string' && rid.startsWith('dagrun-')) { localDagRef = { runId: rid }; break; }
        } catch { /* ignore */ }
      }
    }
    const localShortCircuit = inspectDagRunShortCircuit(stateRoot, localDagRef);
    if (localShortCircuit) {
      emit({ type: 'result', subtype: 'success', result: localShortCircuit.text, session: requestId, text: localShortCircuit.text, finished: true });
      return localShortCircuit.text;
    }
  }
  const request = async (endpoint, body, requestSignal = signal) => {
    if (requestFn) {
      const deadline = requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(requestTimeoutMs)]) : AbortSignal.timeout(requestTimeoutMs);
      return new Promise((resolve, reject) => {
        if (deadline.aborted) return reject(deadline.reason);
        const abort = () => reject(deadline.reason);
        deadline.addEventListener('abort', abort, { once: true });
        Promise.resolve().then(() => requestFn(endpoint, body, deadline)).then(resolve, reject)
          .finally(() => deadline.removeEventListener('abort', abort));
      });
    }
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
    // 续接不一定成功。上层 worker 靠 started 判断「CLI 是否已经跑起来」，预发会让它以为这一轮
    // 已在原会话里继续，于是不再用新会话重试——续接目标确定不存在时，同一件事会在死会话上
    // 1 秒内反复失败（2026-12-09 run-35839、2026-12-10 run-36687/36083）。
    // 只有「确定续不上」（没有已完成档案/身份不符）时不预发；其它失败（控制台临时错误、网络）
    // 保持旧语义：报原会话已开始，让 Hub 稍后在同一会话重试，避免用空上下文另开一段。
    const prChain = !scheduling && !dagContext && isPrChainTurn({ rule: turn.rule, prompt: turn.prompt, events });
    const priorReview = (!turn.resume && !scheduling && !dagContext) ? extractPriorReviewContext(events, stateRoot) : null;
    if (priorReview) {
      let resumed = false;
      if (priorReview.continuationId) {
        const resumePrompt = `${turn.prompt}\n\n【复审续接指引（第 ${priorReview.round} 轮）】已续接上一轮审阅会话（第 ${priorReview.priorRound} 轮，基准 head: ${priorReview.headSha || '未知'}）。请拉取最新提交核对返工增量改动是否逐条消除上一轮 P0–P2 且未引入新回归，并使用本轮新的唯一 holder 重新占位后输出本轮结论。`;
        try {
          session = await request('/api/worker-sessions', {
            requestId, command: turn.command, model: turn.model, cwd, prompt: resumePrompt,
            resume: priorReview.continuationId, scheduling: false, ...(prChain ? { prChain: true } : {}), parentSession: null,
            ...(turn.contextFile ? { billingContextFile: turn.contextFile } : {}),
          });
          resumed = true;
        } catch (error) {
          if (!isDeterministicResumeRejection(error)) throw error;
          await request(`/api/worker-sessions/${requestId}/cancel`, {}, null).catch(() => {});
          requestId = randomUUID();
        }
      }
      if (!resumed) {
        const fallbackSummary = priorReview.summary || priorReview.verdict || '（上一轮未留下文本摘要，请结合 PR 评论核对）';
        const fallbackPrompt = `${turn.prompt}\n\n【复审回退上下文（第 ${priorReview.round} 轮新开独立审阅）】上一轮审阅会话不可续接，已自动回退新开独立审阅。上一轮（第 ${priorReview.priorRound} 轮${priorReview.runId != null ? `，run ${priorReview.runId}` : ''}，基准 head: ${priorReview.headSha || '未知'}）结论摘要如下（作为返工核对线索，仍须以非作者独立视角核实当前最新代码与测试）：\n${fallbackSummary}`;
        session = await request('/api/worker-sessions', {
          requestId, command: turn.command, model: turn.model, cwd, prompt: fallbackPrompt,
          scheduling: false, ...(prChain ? { prChain: true } : {}), parentSession: null,
          ...(turn.contextFile ? { billingContextFile: turn.contextFile } : {}),
        });
      }
    } else {
      try {
        session = await request('/api/worker-sessions', { requestId, command: turn.command, model: turn.model, cwd, prompt: turn.prompt, resume: turn.resume, scheduling, schedulingLane, ...(prChain ? { prChain: true } : {}), parentSession,
          ...(turn.contextFile ? { billingContextFile: turn.contextFile } : {}), ...(dagContext ? { dagContext } : {}) });
      } catch (error) {
        const gone = isDeterministicResumeRejection(error);
        if (turn.resume && !gone) emit({ session: turn.resume, started: true });
        throw error;
      }
    }
    if (session?.shortCircuit === true) {
      const finalText = typeof session.text === 'string' && session.text.trim()
        ? session.text
        : '已由 DAG 控制器按卡片答复接管复活，旧停靠轮次安静收口。';
      emit({ type: 'result', subtype: 'success', result: finalText, session: requestId, text: finalText, finished: true });
      return finalText;
    }
    emit({ session: requestId, started: true });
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
      if (current.status === 'idle' && !current.hasPendingPermissions && !current.pendingPermissions?.length) {
        const text = current.messages?.filter(item => item.role === 'agent').at(-1)?.text;
        if (current.stopReason !== 'end_turn' || !text?.trim()) throw new Error('worker ended without a completed text response');
        const completed = await request(`/api/worker-sessions/${requestId}/finish`, {});
        const stripLabel = scheduling ? '调度轮' : (prChain ? 'PR 审阅/返工轮' : null);
        const finalText = stripLabel && typeof completed.text === 'string'
          ? stripSchedulingTimersFromReceipt(completed.text, { label: stripLabel })
          : completed.text;
        emit({ type: 'result', subtype: 'success', result: finalText, session: requestId, text: finalText, finished: true,
          ...(completed.billingUsage ? { billingUsage: completed.billingUsage } : {}) });
        return finalText;
      }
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
