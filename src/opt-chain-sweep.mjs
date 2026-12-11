import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { withStateLockAsync, readDetours } from './detour.mjs';
import { defaultGit, parseStatusEntries } from './git-safe.mjs';
import { defaultModelOf, resolveSessionExecution } from './session-execution.mjs';
import { resolveExecutable } from './platform-probe.mjs';
import { localConsoleUrl } from './console-acp-plugin.mjs';
import {
  buildOptReport,
  buildOptStageEvent,
  buildOptStagePrompt,
  buildSourceAuditCard,
  buildSourceAuditDagPlan,
  isOptModelDetoured,
  nextOptStage,
  normalizeAuditDirections,
  OPT_MODES,
  optKey,
  optStageAgentId,
  optStageEventType,
  parseSourceAuditOutcome,
  redactOptText,
  selectOptChainRoster,
  validateOptRequest,
} from './opt-chain.mjs';

export const OPT_STATE_FILE = 'opt-chain-state.json';
const MAX_ATTEMPTS = 3;
const STATE_LIMIT = 200;
const STAGE_TIMEOUT_MS = 30 * 60_000;
function readJson(file, fallback) {
  if (!existsSync(file)) return fallback;
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch { throw new Error(`opt-chain 状态无法读取：${path.basename(file)}`); }
}
function atomic(file, value) {
  const tmp = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); chmodSync(tmp, 0o600); renameSync(tmp, file); }
  finally { if (existsSync(tmp)) unlinkSync(tmp); }
}
function readState(root) {
  const state = readJson(path.join(root, OPT_STATE_FILE), { chains: {} });
  if (!state?.chains || typeof state.chains !== 'object' || Array.isArray(state.chains)) throw new Error('opt-chain 状态格式无效');
  return state;
}

export function readOptChainState(root) {
  if (!root || !path.isAbsolute(root)) return { chains: {} };
  try { return readState(root); }
  catch { return { chains: {} }; }
}

const resultPath = (root, eventId) => path.join(root, 'opt-chains', `${optKey(eventId)}.result.json`);
function readStageResult(root, chain) {
  const result = readJson(resultPath(root, chain.eventId), null);
  const platform = chain.roster.stages[chain.stage];
  if (result?.eventId !== chain.eventId || result.platform !== platform.id || (result.model ?? null) !== (platform.model ?? null)
    || typeof result.summary !== 'string' || !result.summary.trim() || result.summary.length > 6000) throw new Error('优化棒次缺少匹配的完整结论；不能用 Hub 首行摘要代替源码证据');
  return redactOptText(result.summary);
}

export async function snapshotOptWorkspace(project, { git = defaultGit } = {}) {
  const head = await git(project, ['rev-parse', 'HEAD']);
  const status = await git(project, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const diff = await git(project, ['diff', '--binary', 'HEAD', '--']);
  const hash = createHash('sha256').update(head).update(status).update(diff);
  for (const entry of parseStatusEntries(status)) {
    if (entry.deleted) continue;
    const file = path.join(project, entry.file);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) hash.update(readlinkSync(file));
    else if (stat.isFile()) {
      if (stat.size > 16 * 1024 * 1024) throw new Error('只读核验无法为超大脏文件建立基线');
      hash.update(readFileSync(file));
    }
  }
  return hash.digest('hex');
}

export async function readOptEnvironment(root, { probePlatform: probe } = {}) {
  const { discoverPlatforms } = await import('./platform-models.mjs');
  const { probePlatform, verdictOf } = await import('./platform-probe.mjs');
  const raw = readJson(path.join(root, 'rules.json'), {});
  const settings = readJson(path.join(root, 'platform-models.json'), {});
  const policy = readJson(path.join(root, 'detour-policy.json'), {});
  if (!settings.roles) settings.roles = policy.defaults || {};
  // Aliases of a host share discovery, but only the installed platform ID has a stage receiver.
  const installed = Object.keys(raw.agents || {}).filter(id => raw.rules?.some(rule => rule.to === optStageAgentId(id) && rule.when?.types?.includes(optStageEventType(id))));
  const platforms = discoverPlatforms({ ...raw, agents: Object.fromEntries(installed.map(id => [id, raw.agents[id]])) }, {
    catalog: {}, probe: () => ({}), includeAntigravity: false,
  });
  await Promise.all(platforms.map(async p => {
    const capability = await (probe || probePlatform)(raw.agents[p.id]);
    p.verdict = verdictOf(raw.agents[p.id], capability);
    p.availability = p.verdict === 'broken' ? 'unavailable' : 'unknown';
  }));
  return { platforms, settings, detours: readDetours({ root }), agents: raw.agents };
}

export function createOptChainSweeper({ root, readEnvironment = () => readOptEnvironment(root), postEvent, readEvent, wake, postCard = null,
  snapshot = snapshotOptWorkspace, now = Date.now, stageTimeoutMs = STAGE_TIMEOUT_MS } = {}) {
  if (!path.isAbsolute(root || '') || ![postEvent, readEvent, wake].every(fn => typeof fn === 'function')) throw new Error('opt-chain 需要运行目录和 Hub/会话接口');
  const directory = path.join(root, 'opt-chains');
  const save = state => atomic(path.join(root, OPT_STATE_FILE), state);
  const evidence = chain => atomic(chain.evidencePath, {
    id: chain.id, mode: chain.mode || 'source-audit', backgroundAudit: Boolean(chain.backgroundAudit),
    project: chain.project, session: chain.session ?? null, planDigest: chain.planDigest ?? null,
    directions: chain.directions || [], request: chain.request, roster: chain.roster,
    status: chain.status, evidence: chain.evidence, failures: chain.failures || [], error: chain.error,
    auditOutcome: chain.auditOutcome || null, approvalState: chain.approvalState || null,
    approvalPending: Boolean(chain.approvalPending), approvalReason: chain.approvalReason || null,
    approvalError: chain.approvalError || null, approvalIdempotencyKey: chain.approvalIdempotencyKey || null,
    archivedSilent: Boolean(chain.archivedSilent), candidatePlan: chain.candidatePlan || null,
    cardId: chain.cardId || null, dagRunId: chain.dagRunId || null,
  });
  const locked = fn => {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return withStateLockAsync({ root: directory }, fn, { staleMs: 15 * 60_000 });
  };
  function terminal(chain, error = null) {
    chain.status = error ? 'failed' : 'done';
    chain.error = error ? redactOptText(error, 1000) : null;
  }
  async function report(state, chain, result) {
    if (chain.reported) return;
    const isBackgroundAudit = chain.mode === 'source-audit' && (chain.backgroundAudit || !chain.session);
    if (isBackgroundAudit) {
      const outcome = parseSourceAuditOutcome(chain);
      chain.auditOutcome = outcome;
      if (chain.status === 'done' && outcome.hasHighValue) {
        chain.candidatePlan = chain.candidatePlan || buildSourceAuditDagPlan(chain, outcome);
        chain.approvalCard = chain.approvalCard || buildSourceAuditCard(chain, outcome);
        chain.cardId = chain.cardId || chain.approvalCard.id;
        chain.approvalState = 'pending';
        chain.archivedSilent = false;
        evidence(chain); save(state);
        try {
          if (typeof postCard === 'function') {
            const posted = await postCard(chain.approvalCard, chain);
            if (posted?.id !== undefined) {
              chain.cardId = posted.id;
              chain.approvalCard = { ...chain.approvalCard, id: posted.id };
            }
          }
          if (chain.session) {
            try { await wake(chain.session, `【后台源码优化体检完成】发现 ${outcome.findings.length} 项高价值存活优化，已在「待我处理」生成确认卡；点批准后才会自动建 DAG 执行。`, chain.consoleUrl); }
            catch { /* 后台体检以确认卡为主，原会话唤醒失败不阻断发卡 */ }
          }
          chain.reported = true; chain.reportedAt = now(); delete chain.wakeError;
          evidence(chain); save(state); result.reported.push(chain.id);
        } catch (error) {
          chain.wakeError = redactOptText(error.message, 500);
          save(state); result.errors.push(chain.wakeError);
        }
        return;
      }
      if (chain.status === 'done' && !outcome.hasHighValue) {
        // 无高价值存活发现：静默归档到体检历史，不发待办卡、不打扰主人。
        chain.archivedSilent = true;
        chain.approvalState = 'archived-silent';
      } else {
        chain.archivedSilent = false;
        chain.approvalState = 'failed';
      }
      chain.reported = true; chain.reportedAt = now();
      evidence(chain); save(state); result.reported.push(chain.id);
      return;
    }
    evidence(chain); save(state);
    try {
      await wake(chain.session, buildOptReport(chain), chain.consoleUrl);
      chain.reported = true; chain.reportedAt = now(); delete chain.wakeError;
      save(state); result.reported.push(chain.id);
    } catch (error) {
      chain.wakeError = redactOptText(error.message, 500);
      if (error?.permanent) { chain.reported = true; chain.wakeRetiredAt = now(); }
      save(state); result.errors.push(chain.wakeError);
    }
  }
  async function deliver(state, chain, result, initialEnvironment = null) {
    if (chain.status !== 'active' || chain.eventNo) return;
    try {
      // Recheck active detours and installed routing before every dispatch, without silently changing the pinned roster.
      const environment = initialEnvironment || await readEnvironment();
      const chosen = chain.roster.stages[chain.stage];
      const platform = environment.platforms.find(p => p.id === chosen.id);
      const configured = environment.settings?.enabled && environment.settings.platforms?.[chosen.id];
      const models = configured ? [configured.heavy, configured.standard] : [platform?.defaultModel || null];
      const available = selectOptChainRoster({ ...environment, settings: { enabled: false }, platforms: platform ? [{ ...platform, defaultModel: chosen.model }] : [] });
      if (available.mode === 'unavailable' || !models.includes(chosen.model)) throw new Error(`平台 ${chosen.name} 当前不可用或模型已变更，请重新核验编排阵容`);
      if (await snapshot(chain.project) !== chain.baseline) { terminal(chain, '只读护栏：目标工作区相对登记基线发生改动，停止后续派发'); return; }
      evidence(chain);
      const event = buildOptStageEvent(chain);
      chain.eventId = event.id; save(state);
      const posted = await postEvent(event);
      if (!Number.isSafeInteger(posted?.event) || posted.event <= 0) throw new Error('Hub 投递未返回有效事件编号');
      chain.eventNo = posted.event; chain.dispatchedAt = now(); chain.deliveryFailures = 0;
      delete chain.error; save(state); result.dispatched.push(chain.id);
    } catch (error) {
      chain.deliveryFailures = (chain.deliveryFailures || 0) + 1;
      chain.error = redactOptText(error.message, 1000);
      if (chain.deliveryFailures >= MAX_ATTEMPTS) terminal(chain, `Hub 派发连续失败：${chain.error}`);
      save(state); result.errors.push(chain.error);
    }
  }
  function failStage(chain, reason) {
    chain.failures ||= [];
    chain.failures.push({ stage: chain.stage, round: chain.round, attempt: chain.attempt, reason: redactOptText(reason, 500) });
    if (chain.attempt >= MAX_ATTEMPTS) terminal(chain, `单棒异常重试达到上限：${reason}`);
    else { chain.attempt++; chain.eventNo = null; chain.eventId = null; chain.readFailures = 0; chain.deliveryFailures = 0; }
  }
  async function register({ session = null, project, request, consoleUrl, mode, backgroundAudit = false, planDigest = null, directions, triggerSource = null }) {
    const effectiveMode = mode || request?.mode || 'source-audit';
    if (!OPT_MODES.includes(effectiveMode)) throw new Error('opt-chain: mode 无效');
    const isBackgroundAudit = effectiveMode === 'source-audit' && (backgroundAudit === true || !session);
    if (!isBackgroundAudit && (typeof session !== 'string' || !session || session.length > 200)) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    if (session !== null && session !== undefined && (typeof session !== 'string' || session.length > 200)) throw new Error('opt-chain 会话标识无效');
    if (!path.isAbsolute(project || '')) throw new Error('opt-chain 缺少原设计会话或目标工作区');
    request = validateOptRequest(request);
    if (consoleUrl !== undefined) consoleUrl = localConsoleUrl(consoleUrl);
    return locked(async () => {
      const state = readState(root);
      const result = { dispatched: [], reported: [], errors: [] };
      const entries = Object.values(state.chains);
      // 同一项目同时只跑一条活跃后台源码体检，避免重复消耗额度；已完结后允许发起新一轮。
      if (isBackgroundAudit) {
        const running = entries.find(c => c.mode === 'source-audit' && c.backgroundAudit && c.project === project && c.status === 'active');
        if (running) return structuredClone(running);
      }
      // 同一设计会话同一方案版本：活跃或已完成时幂等复用；先前失败允许重新发起新尝试。
      const effectiveDigest = planDigest || request.digest || null;
      if (effectiveMode === 'design-challenge' && effectiveDigest) {
        const existing = entries.find(c => c.mode === 'design-challenge' && c.session === session && c.project === project
          && (c.planDigest === effectiveDigest || c.request?.digest === effectiveDigest)
          && (c.status === 'active' || c.status === 'done'));
        if (existing) return structuredClone(existing);
      }
      const createdAt = now();
      const idSource = isBackgroundAudit
        ? JSON.stringify(['source-audit', project, request, createdAt, randomUUID()])
        : effectiveMode === 'design-challenge'
          ? JSON.stringify(['design-challenge', session, project, effectiveDigest || request, createdAt, randomUUID()])
          : JSON.stringify([session, project, request]);
      const id = `opt-${optKey(idSource)}`;
      if (state.chains[id]) return structuredClone(state.chains[id]);
      if (entries.length >= STATE_LIMIT) {
        const oldest = entries.filter(c => c.reported && c.approvalState !== 'pending').sort((a, b) => a.createdAt - b.createdAt)[0];
        if (!oldest) throw new Error('opt-chain 在途状态达到 200 条上限，请先处理已有编排');
        delete state.chains[oldest.id];
      }
      const chain = {
        id,
        mode: effectiveMode,
        backgroundAudit: isBackgroundAudit,
        session: session || null,
        project,
        request,
        stage: 'explore',
        round: 1,
        attempt: 1,
        status: 'active',
        createdAt,
        evidence: [],
        evidencePath: path.join(directory, `${id}.json`),
      };
      if (planDigest) chain.planDigest = String(planDigest);
      if (isBackgroundAudit) chain.directions = normalizeAuditDirections(directions || request.directions);
      if (triggerSource) chain.triggerSource = String(triggerSource);
      if (consoleUrl) chain.consoleUrl = consoleUrl;
      state.chains[id] = chain;
      let initialEnvironment = null;
      try {
        initialEnvironment = await readEnvironment();
        chain.roster = selectOptChainRoster(initialEnvironment);
        if (chain.roster.mode === 'unavailable') terminal(chain, chain.roster.note);
        else chain.baseline = await snapshot(project);
      } catch (error) {
        chain.roster ||= selectOptChainRoster(); terminal(chain, error.message);
      }
      save(state);
      await deliver(state, chain, result, initialEnvironment);
      if (chain.status !== 'active') await report(state, chain, result);
      save(state);
      return structuredClone(chain);
    });
  }
  async function approveSourceAudit(chainId, { approve = true, by = '主人', source = 'web', createDag, plan: overridePlan } = {}) {
    return locked(async () => {
      const state = readState(root);
      const chain = state.chains[String(chainId || '')];
      if (!chain || chain.mode !== 'source-audit') throw new Error('源码体检记录不存在');
      if (chain.status !== 'done' || !chain.auditOutcome?.hasHighValue) throw new Error('该体检没有等待确认的高价值存活项');
      if (chain.approvalState === 'approved' || chain.approvalState === 'dismissed') {
        return structuredClone(chain);
      }
      if (!approve) {
        chain.approvalState = 'dismissed';
        chain.approvalPending = false;
        delete chain.approvalError;
        delete chain.approvalReason;
        chain.dismissedAt = now();
        chain.dismissedBy = by;
        chain.dismissedSource = source;
        evidence(chain); save(state);
        return structuredClone(chain);
      }
      if (typeof createDag !== 'function') throw new Error('缺少 DAG 创建通道，无法自动建 DAG 执行');
      const plan = overridePlan || chain.candidatePlan || buildSourceAuditDagPlan(chain, chain.auditOutcome);
      const idempotencyKey = `${chain.id}:${plan.plan_id}`;
      chain.candidatePlan = plan;
      chain.approvalIdempotencyKey = idempotencyKey;
      try {
        const created = await createDag(structuredClone(chain), structuredClone(plan), { idempotencyKey });
        if (created?.status === 202 || created?.pending === true || created?.creating === true) {
          chain.approvalState = 'pending';
          chain.dagRunId = null;
          chain.approvalPending = true;
          delete chain.approvalError;
          chain.approvalReason = redactOptText(
            created?.message || created?.creation?.text || 'DAG 正在后台创建（镜像同步或设计预检进行中），请稍后重试确认结果，不会重复创建。',
            400,
          );
          evidence(chain); save(state);
          return structuredClone(chain);
        }
        const runId = typeof created?.runId === 'string' && created.runId.trim() ? created.runId.trim() : null;
        if (!runId) throw new Error(created?.error || '自动创建 DAG 未返回有效运行编号');
        chain.approvalState = 'approved';
        chain.dagRunId = runId;
        chain.approvalPending = false;
        delete chain.approvalError;
        delete chain.approvalReason;
        chain.approvedAt = now();
        chain.approvedBy = by;
        chain.approvedSource = source;
        evidence(chain); save(state);
        return structuredClone(chain);
      } catch (error) {
        chain.approvalState = 'pending';
        chain.approvalPending = false;
        chain.approvalError = redactOptText(error?.message || '自动创建 DAG 失败', 400);
        chain.approvalReason = chain.approvalError;
        evidence(chain); save(state);
        throw error;
      }
    });
  }
  function list() {
    return Object.values(readOptChainState(root).chains).map(chain => structuredClone(chain));
  }
  async function sweep() {
    return locked(async () => {
      const state = readState(root);
      const result = { dispatched: [], reported: [], errors: [] };
      const started = now();
      for (const chain of Object.values(state.chains).sort((a, b) => (a.checkedAt || 0) - (b.checkedAt || 0))) {
        if (now() - started > 20_000) break;
        if (chain.reported) continue;
        chain.checkedAt = now();
        if (chain.status === 'active' && chain.eventNo) {
          try {
            const payload = await readEvent(chain.eventNo);
            const runs = payload?.runs || [];
            if (runs.length > 1) throw new Error('优化事件存在多个接收者，拒绝采信混合结果');
            const run = runs[0];
            if (await snapshot(chain.project) !== chain.baseline) terminal(chain, '只读护栏：目标工作区出现新增或变化的脏改动；保留已得证据并停止编排');
            else if (run?.state === 'done') {
              const p = chain.roster.stages[chain.stage];
              const summary = readStageResult(root, chain);
              let next;
              try { next = nextOptStage({ ...chain, summary, mode: chain.roster.mode }); }
              catch (error) { failStage(chain, error.message); }
              if (next !== undefined) {
                chain.evidence.push({ stage: chain.stage, round: chain.round, platform: p.id, name: p.name, model: p.model, summary, run: run.run ?? null });
                if (next) Object.assign(chain, next, { attempt: 1, eventNo: null, eventId: null, deliveryFailures: 0 });
                else terminal(chain);
              }
            } else if (run && ['failed', 'error', 'cancelled', 'canceled', 'nothing', 'timeout', 'done'].includes(run.state)) failStage(chain, run.error || run.summary || '未返回可核验结论');
            else if (now() - chain.dispatchedAt >= stageTimeoutMs) terminal(chain, '单棒等待超过上限；未完成的执行不再重派，保留已有证据');
            chain.readFailures = 0;
          } catch (error) {
            chain.readFailures = (chain.readFailures || 0) + 1;
            chain.error = redactOptText(error.message, 1000); result.errors.push(chain.error);
            if (chain.readFailures >= MAX_ATTEMPTS) terminal(chain, `单棒读取或核验连续失败：${chain.error}`);
          }
          save(state);
        }
        await deliver(state, chain, result);
        if (chain.status !== 'active') await report(state, chain, result);
        save(state);
      }
      return result;
    });
  }
  return { register, sweep, approveSourceAudit, list };
}

export async function resolveOptStageLaunch({ root, platform, model }) {
  const raw = readJson(path.join(root, 'rules.json'), {});
  const original = raw.agents?.[platform];
  if (!original || !['codex', 'claude', 'acp', 'console-acp'].includes(original.use)) throw new Error('优化核验平台未登记');
  if (isOptModelDetoured(platform, model, readDetours({ root }), raw.agents)) throw new Error('优化核验平台当前处于频限绕行');
  const agent = { ...original, access: 'edit' };
  if (Array.isArray(agent.command)) {
    const executable = resolveExecutable(agent.command[0]);
    if (!executable) throw new Error('优化平台启动程序无法解析');
    agent.command = [executable.path, ...agent.command.slice(1)];
  } else {
    const executable = resolveExecutable(agent.program || agent.use);
    if (!executable) throw new Error('优化平台启动程序无法解析');
    agent.program = executable.path;
  }
  const nonBuddyAcp = /^(?:agy|antigravity|gemini|opencode|qwen)(?:\.exe)?$/i.test(path.basename(original.command?.[0] || ''));
  const effectiveModel = model !== undefined ? model : (nonBuddyAcp ? defaultModelOf({ ...original, use: 'claude' }) : defaultModelOf(original));
  return resolveSessionExecution({ root }, platform, agent, { model: effectiveModel });
}

// Command rules supply context via AGENT_AUTOLOOP_CONTEXT; event text cannot override the persisted scope.
export async function runOptChainStage({ root, platform, events, manager, resolveLaunch = resolveOptStageLaunch, signal, timeoutMs = 10 * 60_000 } = {}) {
  const matches = (events || []).filter(event => event.type === optStageEventType(platform));
  if (matches.length !== 1) throw new Error('优化平台棒次事件缺失或混合');
  const event = matches[0];
  const detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail;
  const chain = readState(root).chains[detail?.chainId];
  if (!chain || chain.status !== 'active' || chain.reported || detail.platform !== platform || chain.roster.stages[chain.stage]?.id !== platform) throw new Error('优化平台或链状态不符');
  const expected = buildOptStageEvent(chain);
  if (event.id !== expected.id || event.detail !== expected.detail || chain.eventId !== expected.id) throw new Error('优化事件已过期或与登记合同不符');
  const launch = await resolveLaunch({ root, platform, model: detail.model });
  let owned = false;
  let sessionId;
  if (!manager) {
    const { SchedulingSessionManager } = await import('./scheduling-session.mjs');
    manager = new SchedulingSessionManager({ cwd: chain.project, archiveRoot: root, hubScheduling: false, reviewDispatch: false, optChain: false, backgroundWorker: true });
    owned = true;
  }
  try {
    const session = await manager.start({ kind: 'design', project: realpathSync(chain.project), planApproved: false, prompt: buildOptStagePrompt(chain),
      workerLaunch: { ...launch, readOnly: true, fullAccess: { enabled: false } }, workerSignal: signal });
    sessionId = session.id;
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error('优化只读核验超时');
      const view = manager.list().find(s => s.id === session.id);
      if (!view || ['error', 'closed', 'closing'].includes(view.status)) throw new Error(view?.error || '优化核验会话提前结束');
      if (view.status === 'idle') {
        if (view.stopReason && view.stopReason !== 'end_turn') throw new Error('优化核验未正常完成');
        const reply = view.messages?.filter(m => m.role === 'agent').at(-1)?.text;
        if (!reply?.trim()) throw new Error('优化核验没有返回结论');
        const summary = redactOptText(reply.trim());
        // Hub stores only the first stdout line; preserve complete evidence before reporting success.
        atomic(resultPath(root, expected.id), { eventId: expected.id, platform, model: detail.model ?? null, summary });
        return summary;
      }
      await delay(100, undefined, { signal });
    }
  } finally {
    try { if (sessionId && typeof manager.close === 'function') await manager.close(sessionId); }
    finally { if (owned) manager.dispose(); }
  }
}
