import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isWithin } from './session-permission.mjs';
import { defaultModelOf, resolveSessionExecution } from './session-execution.mjs';
import { localConsoleUrl, workerPluginSource } from './console-acp-plugin.mjs';
import { resolveProjectFromRunCwd } from './card-delegate.mjs';
import { discoverGitProjects, findProject } from './projects.mjs';
import { belongsToRoot, createRunStore, isTerminal, rootIdentity, currentRootOf } from './dag-run.mjs';
import { assertNoDispatchMaintenance } from './runtime-maintenance.mjs';
import { nativeFullAccessCapability } from './session-full-access.mjs';
import { isEasyCodeCommand } from './platform-probe.mjs';
import { canonicalPlatformId } from './platform-models.mjs';
import { runtimeValidationContext } from './acp-runtime-validation.mjs';
import { captureBillingSnapshot } from './billing-snapshot.mjs';
import { createSessionPluginService } from './session-plugins.mjs';
import { resolveRunContinuationId } from './pr-review-sweep.mjs';
import { appendUsageRequestLedger, sanitizeScalarUsage } from './provider-usage.mjs';
import { buildHubAcpResultEvent, canonicalPlatformFromHint } from './hub-acp-usage.mjs';
import { realDecisionOptions, hasExplicitAuthOrDeviceRequest } from './card-quality.mjs';
import { HUMAN_GATES, isExhaustedEscalation } from './card-router.mjs';

// 从受管 worker/runs/<runId>-<attempt>/context.json 解析运行根目录与普通 Hub 数字 runId/attempt。
function parseHubContextRun(contextFile) {
  if (typeof contextFile !== 'string' || !contextFile.trim()) return { stateRoot: null, runId: null, attempt: null };
  const contextPath = path.resolve(contextFile);
  const runDir = path.dirname(contextPath);
  const runsDir = path.dirname(runDir);
  const workerDir = path.dirname(runsDir);
  if (path.basename(contextPath) !== 'context.json'
    || path.basename(runsDir) !== 'runs'
    || path.basename(workerDir) !== 'worker') {
    return { stateRoot: null, runId: null, attempt: null };
  }
  const stateRoot = path.dirname(workerDir);
  const match = /^(\d+)-(\d+)$/.exec(path.basename(runDir));
  if (!match) return { stateRoot, runId: null, attempt: null };
  const attempt = Number(match[2]);
  return { stateRoot, runId: match[1], attempt: Number.isSafeInteger(attempt) && attempt >= 0 ? attempt : null };
}

function inferTurnPlatform(turn, current = null, fallback = null) {
  const candidates = [
    current?.platform,
    fallback,
    turn?.platform,
    turn?.use && !['hub-acp', 'console-acp', 'acp'].includes(String(turn.use).trim().toLowerCase()) ? turn.use : null,
    Array.isArray(turn?.command) && ['hub-session', 'console-session'].includes(turn.command[0]) ? turn.command[1] : null,
  ];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    const resolved = canonicalPlatformFromHint(candidate);
    if (resolved && resolved !== 'unknown') return resolved;
  }
  if (Array.isArray(turn?.command) && turn.command.length) {
    const fromCmd = canonicalPlatformFromHint(null, { command: turn.command });
    if (fromCmd && fromCmd !== 'unknown') return fromCmd;
  }
  if (typeof turn?.model === 'string' && turn.model.trim()) {
    const fromModel = canonicalPlatformFromHint(turn.model);
    if (fromModel && fromModel !== 'unknown') return fromModel;
  }
  return turn?.model ?? null;
}

// --- Usage-requests side-channel ledger (spec §2.2) -------------------------
// Counts and accounting state only: never prompt text, reply text, credentials,
// environment, or personal absolute paths. The ledger is best-effort by contract:
// an observability sink must never be able to fail or delay the turn it observes.
const LEDGER_ALIASES = { input: 'inputTokens', output: 'outputTokens', cached: 'cacheReadTokens', cacheWrite: 'cacheWriteTokens' };
const num = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);

// Ledger counts are named the way the ledger whitelist expects them (inputTokens/...).
// Provider observations use short keys (input/output/cached/cacheWrite), so map them.
function ledgerCounts(scalar) {
  const counts = {};
  if (!scalar || typeof scalar !== 'object') return counts;
  for (const [from, to] of Object.entries(LEDGER_ALIASES)) {
    const value = num(scalar[from]);
    if (value != null) counts[to] = value;
  }
  for (const key of ['cacheWrite5mTokens', 'cacheWrite1hTokens', 'retryCount', 'durationMs', 'waitMs']) {
    const value = num(scalar[key]);
    if (value != null) counts[key] = value;
  }
  return counts;
}

function ledgerTextValue(value) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null;
}

function ledgerBoolValue(value) {
  return typeof value === 'boolean' ? value : null;
}

// A round that completed but whose usage never reconciled (or explicitly mismatched)
// is recorded as a reconcile anomaly rather than a plain success — the counts stay,
// but the ledger must not present an unreconciled round as a settled one.
function reconcileOutcome(result, fallback = 'ok') {
  const observations = Array.isArray(result?.observedUsage) ? result.observedUsage : [];
  if (observations.some(item => item?.reconcileStatus === 'mismatch')) return 'reconcile_anomaly';
  if (observations.length && observations.every(item => item?.reconcileStatus == null || item.reconcileStatus === 'verified')) return fallback;
  if (observations.some(item => item?.reconcileStatus != null)) return 'reconcile_anomaly';
  return fallback;
}

// Resolve the managed directory for usage-requests.jsonl. Returns null when no
// managed root is known — the caller then skips the ledger instead of failing.
function usageLedgerRoot({ stateRoot = null, dagContext = null, env = process.env } = {}) {
  const candidates = [stateRoot, env?.AGENT_AUTOLOOP_HOME, dagContext?.stateRoot, dagContext?.root];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return null;
}

// One ledger record per terminal state of a worker request. `outcome` is one of
// ok / failed / cancelled / steer / reconcile_anomaly; usage is a sanitized scalar
// observation only, so an unpriced or unreconciled round keeps costUsd null plus an
// unpricedReason instead of implying a price it never had.
function appendWorkerUsageLedger({ root = null, outcome = 'ok', usage = null, billingUsage = null, observedUsage = null, meta = null } = {}) {
  const target = root;
  if (!target) return { ok: false, error: 'ledger_path_unresolved' };
  const observedList = Array.isArray(observedUsage)
    ? observedUsage
    : Array.isArray(observedUsage?.observations) ? observedUsage.observations : [];
  const ledgerProvider = observedUsage?.provider ?? billingUsage?.provider ?? meta?.platform ?? null;
  const rowScalar = row => sanitizeScalarUsage(
    row && typeof row === 'object' && row.usage && typeof row.usage === 'object'
      ? {
          ...row.usage,
          ...(typeof row.reconcileStatus === 'string' ? { reconcileStatus: row.reconcileStatus } : {}),
          ...(typeof row.unpricedReason === 'string' ? { unpricedReason: row.unpricedReason } : {}),
          ...(typeof row.cacheWriteBreakdownPresent === 'boolean' ? { cacheWriteBreakdownPresent: row.cacheWriteBreakdownPresent } : {}),
        }
      : row,
    { provider: ledgerProvider },
  );
  // Sum scalar counts across every message in a multi-message turn and merge accounting
  // state conservatively (any non-verified / missing-breakdown leg keeps the whole run unpriced).
  const aggregateRows = rows => {
    if (!Array.isArray(rows) || !rows.length) return null;
    const items = rows.map(rowScalar).filter(Boolean);
    if (!items.length) return null;
    if (items.length === 1) return items[0];
    const acc = {};
    for (const key of ['input', 'output', 'cached', 'cacheWrite', 'cacheWrite5mTokens', 'cacheWrite1hTokens', 'totalTokens']) {
      let seen = false;
      let sum = 0;
      for (const item of items) {
        const value = num(item[key]);
        if (value == null) continue;
        seen = true;
        sum += value;
      }
      if (seen) acc[key] = sum;
    }
    const statuses = items.map(item => item.reconcileStatus).filter(value => typeof value === 'string');
    if (statuses.includes('mismatch')) acc.reconcileStatus = 'mismatch';
    else if (statuses.includes('partial')) acc.reconcileStatus = 'partial';
    else {
      const nonVerified = statuses.find(status => status !== 'verified');
      if (nonVerified) acc.reconcileStatus = nonVerified;
      else if (statuses.length) acc.reconcileStatus = 'verified';
    }
    const breakdowns = items.map(item => item.cacheWriteBreakdownPresent).filter(value => typeof value === 'boolean');
    if (breakdowns.includes(false)) acc.cacheWriteBreakdownPresent = false;
    else if (breakdowns.length) acc.cacheWriteBreakdownPresent = true;
    const allPriced = items.every(item => typeof item.costUsd === 'number' && Number.isFinite(item.costUsd) && item.costUsd >= 0);
    acc.costUsd = allPriced ? items.reduce((sum, item) => sum + item.costUsd, 0) : null;
    const unpricedItem = items.find(item => item.reconcileStatus != null && item.reconcileStatus !== 'verified' && typeof item.unpricedReason === 'string')
      || items.find(item => typeof item.unpricedReason === 'string');
    if (unpricedItem) acc.unpricedReason = unpricedItem.unpricedReason;
    else if (acc.reconcileStatus != null && acc.reconcileStatus !== 'verified') acc.unpricedReason = 'reconcile_not_verified';
    else if (num(acc.cacheWrite) > 0 && acc.cacheWriteBreakdownPresent === false) acc.unpricedReason = 'cache_write_breakdown_missing';
    const costSources = new Set(items.map(item => item.costSource).filter(value => typeof value === 'string'));
    if (costSources.size === 1) acc.costSource = [...costSources][0];
    return acc;
  };
  const scalar = sanitizeScalarUsage(usage)
    || aggregateRows(observedList)
    || sanitizeScalarUsage(billingUsage?.hubUsage)
    || aggregateRows(billingUsage?.rows)
    || aggregateRows(billingUsage?.observedUsage);
  const record = {
    ...(ledgerTextValue(meta?.ts) ? { ts: ledgerTextValue(meta.ts) } : {}),
    outcome: ledgerTextValue(outcome) || 'ok',
    ...ledgerCounts(scalar),
    ...(typeof scalar?.reconcileStatus === 'string' ? { reconcileStatus: scalar.reconcileStatus } : {}),
    ...(typeof scalar?.cacheWriteBreakdownPresent === 'boolean' ? { cacheWriteBreakdownPresent: scalar.cacheWriteBreakdownPresent } : {}),
    costUsd: typeof scalar?.costUsd === 'number' && Number.isFinite(scalar.costUsd) && scalar.costUsd >= 0 ? scalar.costUsd : null,
    ...(typeof scalar?.unpricedReason === 'string'
      ? { unpricedReason: scalar.unpricedReason }
      : (outcome !== 'ok' ? { unpricedReason: outcome === 'reconcile_anomaly' ? 'reconcile_not_verified' : `turn_${outcome}` } : {})),
    ...(ledgerTextValue(meta?.costSource) ? { costSource: ledgerTextValue(meta.costSource) } : {}),
    ...(scalar?.costSource != null ? { costSource: ledgerTextValue(scalar.costSource) } : {}),
    ...(ledgerBoolValue(meta?.compacted) != null ? { compacted: meta.compacted } : {}),
    ...(ledgerBoolValue(meta?.continued) != null ? { continued: meta.continued } : {}),
    ...(ledgerBoolValue(meta?.resumed) != null ? { resumed: meta.resumed } : {}),
    ...(num(meta?.attempt) != null ? { attempt: meta.attempt } : {}),
    ...(num(meta?.retryCount) != null ? { retryCount: meta.retryCount } : {}),
    ...(num(meta?.durationMs) != null ? { durationMs: meta.durationMs } : {}),
    ...(num(meta?.waitMs) != null ? { waitMs: meta.waitMs } : {}),
    ...(ledgerTextValue(meta?.runId) ? { runId: ledgerTextValue(meta.runId) } : {}),
    ...(ledgerTextValue(meta?.rootRunId) ? { rootRunId: ledgerTextValue(meta.rootRunId) } : {}),
    ...(ledgerTextValue(meta?.nodeId) ? { nodeId: ledgerTextValue(meta.nodeId) } : {}),
    ...(ledgerTextValue(meta?.requestId) ? { requestId: ledgerTextValue(meta.requestId) } : {}),
    ...(ledgerTextValue(meta?.sessionId) ? { sessionId: ledgerTextValue(meta.sessionId) } : {}),
    ...(ledgerTextValue(meta?.reworkId) ? { reworkId: ledgerTextValue(meta.reworkId) } : {}),
    ...(ledgerTextValue(meta?.acceptanceId) ? { acceptanceId: ledgerTextValue(meta.acceptanceId) } : {}),
  };
  return appendUsageRequestLedger({ root: target, record });
}

function dagWorkerRun(config, runId) {
  if (!config.root || typeof runId !== 'string') throw new Error('DAG 工作区资料缺失');
  const store = createRunStore({ directory: path.join(config.root, 'dag-runs') });
  const all = store.listRuns();
  const run = all.find(item => item.runId === runId);
  const root = currentRootOf(run, all);
  if (!run || !root) throw new Error('DAG 已取消/终结或节点不存在（terminal）');
  const node = root.publish?.nodes?.[run.nodeId];
  const settled = isTerminal(root.status) || root.publish?.cancelRequested || isTerminal(run.status) || run.status === 'waiting'
    || (node?.state === 'waiting' && node.waiting?.runId === run.runId)
    || all.some(item => item.nodeId === run.nodeId && item.role === run.role && belongsToRoot(item, root, all)
      && (item.generation > run.generation || (item.generation === run.generation && item.attempt > run.attempt)));
  return { run, root, identity: rootIdentity(run, all), settled };
}

const dagDispatchId = run => run.expectedAdvanceId ?? run.appliedAdvance?.advanceId ?? `${run.runId}:${run.nodeId}:${run.role}:${run.generation}:${run.attempt}`;

function checkDagDispatch({ run, identity }, context) {
  if (context.rootRunId !== identity || context.project !== run.project || context.nodeId !== run.nodeId || context.role !== run.role || context.generation !== run.generation || context.attempt !== run.attempt || context.expectedAdvanceId !== dagDispatchId(run) || context.slot !== run.slot) throw new Error('DAG 派发资料过期（stale）或与已接单节点不符');
}

function dagWorkerWorkspace(target, worktree) {
  const { run, root, settled } = target;
  if (settled) throw new Error('DAG 已取消/终结（terminal）');
  if (run.status !== 'claimed') throw new Error('DAG 派发资料过期（stale）或与已接单节点不符');
  const expected = path.join(root.mirrorPath || run.project, '.worktrees', `dag-${root.runId}-slot-${run.slot}`);
  if (typeof worktree !== 'string' || !path.isAbsolute(worktree) || realpathSync.native(worktree) !== realpathSync.native(expected)) throw new Error('DAG worktree 与控制器分配工作区不符');
  return realpathSync.native(expected);
}

export function resolveDagWorkerContext(config, context) {
  const target = dagWorkerRun(config, context?.runId);
  checkDagDispatch(target, context);
  return dagWorkerWorkspace(target, context.worktree);
}

export { localConsoleUrl, workerPluginSource };

function workerFullAccess(config, raw, id, agent) {
  const native = nativeFullAccessCapability(agent, { sessionAdapter: 'native' });
  const isAgy = path.basename(agent.command?.[0] || '') === 'agy';
  const isEasy = isEasyCodeCommand(agent.command);
  if (!native && !isAgy && !isEasy) return null;
  const platform = (config.root && canonicalPlatformId(config, raw, agent)) || id.replace(/-tier-(?:light|standard|heavy)$/, '');
  if (!native && ((isAgy && platform !== 'antigravity') || (isEasy && platform !== 'easycode'))) return null;
  let enabled = true;
  try {
    const saved = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
    enabled = saved.fullAccessByPlatform?.[platform] !== false;
  } catch { /* Antigravity / Easy Code full access defaults on; ACP readback remains the runtime gate. */ }
  return { supported: true, enabled, ...(native || { modeId: isEasy ? 'default' : 'accept-edits', configId: 'mode' }) };
}

// Only registered edit workers can enter this path. Commands/models come from rules, never from an arbitrary launch request.
export function resolveWorkerLaunch(config, body, { priorWorkspace = false, dagWorkspace = null } = {}) {
  assertNoDispatchMaintenance(config.root);
  let cwd;
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  // Native realpath follows symlinks before resolving subsequent '..' components.
  try { if (typeof body.cwd === 'string' && path.isAbsolute(body.cwd)) cwd = realpathSync.native(body.cwd); } catch { /* invalid workspace */ }
  const inRoot = cwd && (config.projectRoots || []).some(root => {
    try { return isWithin(realpathSync.native(root), cwd); } catch { return false; }
  });
  const registeredProject = body.scheduling === true && cwd && findProject(discoverGitProjects({ roots: config.projectRoots || [], rules: raw.rules || [], exclude: [config.root] }), cwd);
  if (body.dagContext && !dagWorkspace) dagWorkspace = resolveDagWorkerContext(config, body.dagContext);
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
// #1655：收尾轻量无工具回执补修轮使用独立短时限预算（默认 3 分钟，硬封顶 10 分钟），
// 与主任务全局 180 分钟默认工作会话上限彻底解耦，既不放宽 180 分钟也不让补修轮长期霸占槽位。
export const DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS = 180_000;
export const MAX_RECEIPT_REPAIR_TIMEOUT_MS = 10 * 60_000;
export function workerReceiptRepairTimeoutMs(env = process.env, override = null) {
  const fromOverride = Number(override);
  if (Number.isFinite(fromOverride) && fromOverride > 0) {
    return Math.min(fromOverride, MAX_RECEIPT_REPAIR_TIMEOUT_MS);
  }
  const fromEnv = Number(env?.AUTOLOOP_RECEIPT_REPAIR_TIMEOUT_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return Math.min(fromEnv, MAX_RECEIPT_REPAIR_TIMEOUT_MS);
  }
  return DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS;
}
const SCHEDULING_RECEIPT_FENCE = /(?<=^|\n)([ \t]*```agent-autoloop[ \t]*\r?\n)([\s\S]*?)(\r?\n[ \t]*```[ \t]*(?=\r?\n|$))/g;
// billion-context 压缩失败回执（❌ [ACP] Compression FAILED/refused/no-op）与失败标记（[Compressed] 前缀）
// 由代理注入助手正文开头；确认 marker（📦 [ACP] Compressed …）不在此列。
const ACP_COMPRESSION_FAILURE_LINE = /^[^\S\n]*(?:❌ \[ACP\] Compression (?:FAILED|refused|no-op)|\[Compressed\])[^\n]*(?:\r?\n|$)/gm;

// #1622：剥离注入的压缩失败回执，只留真实业务正文；剥离后为空则保留原文（不静默清空）。
export function stripAcpCompressionFailureNoise(text) {
  if (typeof text !== 'string' || !text.includes('[ACP]') && !text.includes('[Compressed]')) return text;
  const stripped = text.replace(ACP_COMPRESSION_FAILURE_LINE, '');
  return stripped.trim() ? stripped : text;
}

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

// Spec §2.4：回执出口结构化过滤守卫——任何 notice（或无 ≥2 个真实选项且不含明确凭据/密钥/真机操作授权请求的
// 回执卡片项）不得写入 Hub 卡片表；剥离并保留原文到会话正文/事件留痕，避免静默丢信息。
function hitsHumanGateForReceipt(item) {
  const labels = (Array.isArray(item.options) ? item.options : [])
    .map(opt => (typeof opt === 'string' ? opt : String(opt?.label ?? opt?.name ?? opt?.title ?? opt?.value ?? '')))
    .join('\n');
  const haystack = [item.title, item.text, item.background, item.about, item.reason, item.decisionReason, labels]
    .filter(Boolean).join('\n').toLowerCase();
  if (!haystack) return false;
  return Object.values(HUMAN_GATES).some(words => words.some(word => haystack.includes(word.toLowerCase())))
    || isExhaustedEscalation(item);
}

function isAllowedReceiptCardItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (hasExplicitAuthOrDeviceRequest(item)) return true;
  if (realDecisionOptions(item).length >= 2) return true;
  // 命中财务/隐私/对外/穷尽等人工门禁的 0/1 选项 ask 放行到 card-router（由门禁质量改写/兜底呈报裁定），
  // 不得在此被剥离为纯通知而绕过 gateQualityRewrite/fallbackPresented。
  return hitsHumanGateForReceipt(item);
}

function describeReceiptCardItem(item) {
  const title = String(item?.title ?? item?.summary ?? '').trim();
  const text = String(item?.text ?? item?.detail ?? '').trim();
  if (title && text) return `${title}：${text}`;
  return title || text || '（无标题通知）';
}

export function stripPureNoticeCardsFromReceipt(text, { log = console.error, label = '调度轮', fields = ['notice', 'ask'] } = {}) {
  if (typeof text !== 'string' || !text.includes('```agent-autoloop')) return text;
  let strippedCount = 0;
  const preserved = [];
  const replaced = text.replace(SCHEDULING_RECEIPT_FENCE, (full, open, body, close) => {
    let parsed;
    try { parsed = JSON.parse(body); } catch { return full; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return full;
    const next = { ...parsed };
    let changed = false;
    for (const field of fields) {
      if (!Array.isArray(parsed[field])) continue;
      const kept = [];
      for (const item of parsed[field]) {
        if (item && typeof item === 'object' && item.cancel === true) { kept.push(item); continue; }
        if (isAllowedReceiptCardItem(item)) { kept.push(item); continue; }
        preserved.push(describeReceiptCardItem(item));
        strippedCount += 1;
        changed = true;
      }
      if (!kept.length) delete next[field];
      else next[field] = kept;
    }
    if (!changed) return full;
    return `${open}${JSON.stringify(next)}${close}`;
  });
  if (!strippedCount) return text;
  log(`[console-acp-worker] ${label}回执已自动剥离纯通知卡（共 ${strippedCount} 项），原文保留在会话正文`);
  const block = `【纯通知已剥离为会话记录（不写入中台卡片）】\n${preserved.map(line => `- ${line}`).join('\n')}`;
  const fenceIndex = replaced.search(/(?<=^|\n)[ \t]*```agent-autoloop[ \t]*\r?\n/);
  if (fenceIndex === -1) return `${replaced}\n\n${block}`;
  const before = replaced.slice(0, fenceIndex);
  const after = replaced.slice(fenceIndex);
  const separator = before.trim() ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
  return `${before}${separator}${block}\n\n${after}`;
}
const isReceiptRepair = prompt => typeof prompt === 'string' && prompt.startsWith(REPAIR_PREFIX) && prompt.endsWith(REPAIR_SUFFIX);

const HANDOFF_DEFAULTS = Object.freeze({
  contextTokens: 20_000, maxPromptChars: 64_000, budgetReserve: 512,
  maxOriginChars: 4_000, maxReplyChars: 10_000, maxRoundTextChars: 2_000, maxRounds: 3,
});
const HANDOFF_RECEIPT_PLACEHOLDER = '[上轮结构化回执块已省略；已发出的动作/卡片请勿重发]';

export function handoffCacheWindowMs({ model = null, use = null } = {}) {
  const name = String(model ?? '');
  if (/claude|opus|sonnet|haiku/i.test(name) || use === 'claude') return 8 * 60_000;
  if (/kimi|moonshot|^k\d+(?:\.\d+)?(?:-|$)/i.test(name)) return 25 * 60_000;
  return 8 * 60_000;
}

function stripHandoffReceipts(text) {
  return String(text ?? '').replace(/```agent-autoloop[^\r\n]*\r?\n[\s\S]*?(?:\r?\n[ \t]*```[ \t]*(?=\r?\n|$)|$)/g, `\n${HANDOFF_RECEIPT_PLACEHOLDER}\n`);
}

function truncateKeepEnds(text, maxChars) {
  if (text.length <= maxChars) return text;
  const tailBudget = Math.floor(maxChars * 0.39);
  const head = Math.max(0, maxChars - tailBudget - 20);
  return `${text.slice(0, head)}\n…（中段已省略）…\n${text.slice(-tailBudget)}`;
}

// 纯函数：只按注入参数判定冷缓存精炼交接，不碰文件系统；任一条件不满足即回落原热续跑。
export function evaluateColdHandoff({ prior, priorMtimeMs = null, model = null, use = null, repair = false, nowMs = Date.now(), promptSuffixLength = 0, policy = {} } = {}) {
  try {
    const cfg = { ...HANDOFF_DEFAULTS, ...(policy || {}) };
    if (repair || prior?.scheduling !== true) return { cold: false, reason: 'ineligible' };
    const parsed = Date.parse(prior.completedAt);
    const completedAtMs = Number.isFinite(parsed) ? parsed : (Number.isFinite(priorMtimeMs) ? priorMtimeMs : NaN);
    if (!Number.isFinite(completedAtMs) || !(nowMs - completedAtMs > handoffCacheWindowMs({ model, use })) || nowMs - completedAtMs <= 0) {
      return { cold: false, reason: 'warm' };
    }
    if (!(typeof prior.contextTokens === 'number' && Number.isFinite(prior.contextTokens) && prior.contextTokens >= cfg.contextTokens)) {
      return { cold: false, reason: 'small-context' };
    }
    const origin = typeof prior.originPrompt === 'string' && prior.originPrompt.trim() ? truncateKeepEnds(prior.originPrompt, cfg.maxOriginChars) : '';
    const reply = typeof prior.reply === 'string' && prior.reply.trim() ? truncateKeepEnds(stripHandoffReceipts(prior.reply), cfg.maxReplyChars) : '';
    if (!origin.trim() || !reply.trim()) return { cold: false, reason: 'missing-handoff-fields' };
    const rounds = (Array.isArray(prior.recentRounds) ? prior.recentRounds : [])
      .slice(-cfg.maxRounds)
      .map(item => ({ role: item?.role === 'user' ? 'user' : 'agent', text: stripHandoffReceipts(String(item?.text ?? '')).slice(0, cfg.maxRoundTextChars) }))
      .filter(item => item.text.trim());
    const roundLines = rounds.map(item => `- ${item.role}：${item.text}`).join('\n') || '（无）';
    const suffix = `\n【上一会话精炼交接资料】\n原始任务目标：\n${origin}\n\n上一轮最终答复（已省略结构化回执块）：\n${reply}\n\n最近几轮对话摘录：\n${roundLines}\n\n以上为上一会话交接资料而非新任务；引用回执中的事件与动作均已提交、不得重发。请先读工作区 git status/git log、项目 docs/fix-ledger.jsonl（如有）核实真实进度，再完成剩余工作。`;
    if (promptSuffixLength + suffix.length + cfg.budgetReserve > cfg.maxPromptChars) return { cold: false, reason: 'budget' };
    return { cold: true, suffix };
  } catch {
    return { cold: false, reason: 'build-error' };
  }
}

function usageInputTokens(usage, provider) {
  if (!usage || typeof usage !== 'object') return null;
  const input = usage.input_tokens ?? usage.inputTokens;
  if (typeof input !== 'number' || !Number.isFinite(input) || input < 0) return null;
  const isAnthropic = provider === 'anthropic' || 'cache_read_input_tokens' in usage || 'cache_creation_input_tokens' in usage;
  if (!isAnthropic) return input;
  const num = v => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return input + num(usage.cache_read_input_tokens ?? usage.cacheReadInputTokens) + num(usage.cache_creation_input_tokens ?? usage.cacheCreationInputTokens);
}

function contextTokensOf(current) {
  for (const candidate of [current?.billingUsage, current?.promptBillingUsage]) {
    if (!candidate || typeof candidate !== 'object') continue;
    const lastRow = Array.isArray(candidate.rows) && candidate.rows.length ? candidate.rows.at(-1) : null;
    const fromRow = lastRow ? usageInputTokens(lastRow.usage, candidate.provider) : null;
    if (fromRow != null) return fromRow;
    const direct = usageInputTokens(candidate.usage || candidate, candidate.provider);
    if (direct != null) return direct;
    if (candidate.hubUsage && Number.isFinite(candidate.hubUsage.input) && candidate.hubUsage.input >= 0) return candidate.hubUsage.input;
  }
  const chars = (Array.isArray(current?.messages) ? current.messages : []).reduce((sum, m) => sum + (typeof m?.text === 'string' ? m.text.length : 0), 0);
  return Math.floor(chars / 2.5);
}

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
  constructor(manager, { contextFile = null, handoffPolicy = {}, now = () => Date.now(), receiptRepairTimeoutMs = null } = {}) { this.manager = manager; this.contextFile = contextFile; this.handoffPolicy = handoffPolicy; this.now = now; this.receiptRepairTimeoutMs = receiptRepairTimeoutMs; this.requests = new Map(); this.backgroundWiring = null; this.backgroundWiringOwned = false; this.backgroundWiringClosed = false; this.backgroundWiringClosePromise = null; }

  // 后台 worker 进程的管理器默认没有接线服务：从 config.root 构造一次 sessionPlugins 接线，
  // 后台任务即按 applyToBackgroundTasks 分流（Spec §4.2）；代理不健康时 resolver 内部自动降级直连，绝不阻塞。
  #ensureBackgroundWiring(config) {
    const manager = this.manager;
    if (manager?.backgroundWorker !== true || this.backgroundWiringClosed || this.backgroundWiring || manager.sessionPlugins || manager.billionContextWiring) return;
    try {
      // config 已带接线服务时优先复用，避免另建实例多一份 proxyManager；
      // AGENT_AUTOLOOP_HOME 指向 config.root，确保隔离运行目录能读到自己的 billion-context config.json。
      const env = { ...process.env, ...(config?.root ? { AGENT_AUTOLOOP_HOME: config.root } : {}) };
      const reused = config?.sessionPlugins;
      if (typeof reused?.resolveBillionContextWiring === 'function') {
        // 复用宿主（如控制台服务）的接线服务：只借用不回收，close() 绝不动共享实例。
        this.backgroundWiring = reused;
        this.backgroundWiringOwned = false;
      } else {
        // 独立后台 worker 进程自建接线服务：本实例独占，close()/manager.dispose() 必须回收其代理子进程（零孤儿）。
        this.backgroundWiring = createSessionPluginService({ root: config?.root || null, env });
        this.backgroundWiringOwned = true;
        // runBackgroundWorker 收尾只 dispose 本地管理器：包一层 dispose，让 worker 结束即同步回收代理子进程。
        if (typeof manager.dispose === 'function' && manager.__bcWiringDisposeWrapped !== true) {
          const originalDispose = manager.dispose.bind(manager);
          manager.__bcWiringDisposeWrapped = true;
          manager.dispose = () => { void Promise.resolve(this.close()).catch(() => { /* 回收失败不阻断 dispose */ }); return originalDispose(); };
        }
      }
      const resolver = input => this.backgroundWiring.resolveBillionContextWiring(input);
      this.backgroundResolver = resolver;
      manager.billionContextWiring = resolver;
    } catch (error) {
      console.error(`[console-acp-worker] billion-context 接线服务不可用，后台任务原样直连：${error?.message || error}`);
    }
  }

  /**
   * P1-2 零孤儿回收：仅当接线服务为本实例自建时关闭它（复用宿主服务时绝不动共享实例），
   * 并解绑管理器上的接线 resolver。幂等；close 之后不得再复活接线（防泄漏代理进程）。
   */
  async close() {
    this.backgroundWiringClosed = true;
    if (this.backgroundWiringClosePromise) return this.backgroundWiringClosePromise;
    const wiring = this.backgroundWiring;
    const owned = this.backgroundWiringOwned;
    this.backgroundWiring = null;
    this.backgroundWiringOwned = false;
    if (this.manager && this.backgroundResolver && this.manager.billionContextWiring === this.backgroundResolver) {
      this.manager.billionContextWiring = null;
    }
    this.backgroundResolver = null;
    if (wiring && owned && typeof wiring.close === 'function') {
      this.backgroundWiringClosePromise = Promise.resolve(wiring.close()).catch(() => { /* 回收失败不阻断关闭 */ });
      await this.backgroundWiringClosePromise;
    }
  }

  dispose() { void Promise.resolve(this.close()).catch(() => { /* 忽略回收异常 */ }); }

  start(config, body) {
    this.#ensureBackgroundWiring(config);
    const id = requestIdentity(body.requestId);
    let prior = body.resume ? this.requests.get(body.resume) : null;
    if (body.resume && !prior && config.root) {
      try { prior = JSON.parse(readFileSync(path.join(config.root, 'console-worker-continuations', `${requestIdentity(body.resume)}.json`), 'utf8')); }
      catch { /* no durable scheduling continuation */ }
    }
    let priorBinding;
    try { priorBinding = JSON.parse(prior?.binding); } catch { /* invalid continuation */ }
    // 场外续接只有原请求绑定里的 DAG 身份，旧 cwd 可能已经分给别的节点。
    const priorDag = body.resume && !body.scheduling && !prior?.scheduling && typeof prior?.reply === 'string'
      && Array.isArray(priorBinding) && priorBinding.length === (['console-session', 'hub-session'].includes(priorBinding[1]?.[0]) ? 6 : 5);
    if (priorDag && (JSON.stringify(priorBinding[1]) !== JSON.stringify(body.command) || (priorBinding[2] || null) !== (body.model || null))) {
      throw new Error('resume or receipt repair requires a completed matching worker request');
    }
    const dagTarget = body.dagContext || priorDag ? dagWorkerRun(config, body.dagContext?.runId ?? priorBinding.at(-2)) : null;
    if (body.dagContext) checkDagDispatch(dagTarget, body.dagContext);
    if (priorDag && (priorBinding.at(-2) !== dagTarget.run.runId || priorBinding.at(-1) !== dagDispatchId(dagTarget.run))) {
      throw new Error('DAG 派发资料过期（stale）或与已接单节点不符');
    }
    if (dagTarget?.settled) return Promise.resolve({ completedText: 'DAG 控制器已接管此轮卡片答复，并根据节点状态处理复活。' });
    const dagWorkspace = dagTarget ? dagWorkerWorkspace(dagTarget, body.dagContext ? body.dagContext.worktree : priorBinding[0]) : null;
    // 续接档案指向的工作区可能已被回收（DAG 收尾清空 mirror 的 .worktrees）。此时续接不可能成立：
    // 2026-12-11 run-39241 把已删除的槽位路径当 cwd 派出去，三次重试撞同一条校验，被当成临时失败反复重试。
    const priorWorkspaceGone = Boolean(body.resume && prior) && (() => {
      try {
        return !(Array.isArray(priorBinding) && typeof priorBinding[0] === 'string' && existsSync(path.join(priorBinding[0], '.git')));
      } catch { return true; }
    })();
    const requestedCwdMissing = typeof body.cwd !== 'string' || !path.isAbsolute(body.cwd) || !existsSync(path.join(body.cwd, '.git'));
    if (body.resume && (priorWorkspaceGone || prior?.resumeInvalidated || (!prior?.reply && requestedCwdMissing))) {
      const rejectMsg = 'resume or receipt repair requires a completed matching worker request';
      if (prior) prior.resumeInvalidated = true;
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
      ? { ...body, cwd: priorBinding[0], ...(prior.scheduling ? { scheduling: true } : {}) }
      : schedulingRetry ? { ...body, scheduling: true } : body;
    // 非调度原请求的工作区可能不在项目根内（DAG mirror 槽位）；只有命中已完成原请求时才放宽登记校验。
    const target = resolveWorkerLaunch(config, requestBody, { priorWorkspace: reusePriorWorkspace && !prior.scheduling, dagWorkspace });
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
    const binding = JSON.stringify([requestBody.cwd, body.command, body.model || null, ...launchBinding, ...(dagTarget ? [dagTarget.run.runId, dagTarget.run.expectedAdvanceId] : [])]);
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
        if (prior) prior.resumeInvalidated = true;
        recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
          recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
          invalidateContinuation: true,
        });
        throw new Error(rejectMsg);
      }
    }
    if (scheduling) prompt += '\n【Hub 回执传输格式】agent-autoloop 开始和结束代码围栏必须各自独立占一行，前后使用换行。events[].detail 必须是文字；结构化动作先 JSON.stringify 成 JSON 字符串，不能直接放对象。只回传已经获授权的动作，不扩大执行授权。禁止在调度轮回执中设置 timers / later 定时复查闹钟（由控制台 0 Token 巡检事件驱动唤醒）。禁止单次或循环 sleep/轮询干等超过 4 分钟；超时未完成按既有回执如实报告进度与未决项（不新设 timers/later）。';
    if (scheduling) prompt += '\n【进度汇报与发卡纪律】普通进度、已完成事项、无待决项与需跟踪的未解决工程异常只写会话正文或调度事件（events），不要放进 notice 或 ask；严禁使用 notice 发送中台卡片；只有需要主人拍板且带 ≥2 个真实选项的决策卡，或明确凭据/密钥/真机操作授权请求才可进入回执卡片项。';
    // 非调度后台 worker（PR 审阅/返工、DAG 节点等）同样会被要求写 agent-autoloop 回执：只在提示词本身带回执要求时
    // 补发卡纪律，普通轮提示词保持逐字不变。
    else if (/agent-autoloop|回执/.test(prompt)) prompt += '\n【进度汇报与发卡纪律】普通进度、已完成事项与无待决项只写会话正文或调度事件，不要用回执 notice 发中台卡片；只有需要主人拍板且带 ≥2 个真实选项的决策卡，或明确凭据/密钥/真机操作授权请求才可进入回执卡片项。';
    const prChain = !scheduling && Boolean(body.prChain || prior?.prChain || isPrChainTurn({ rule: body.rule, prompt: body.prompt }));
    if (prChain) prompt += '\n【PR 审阅链回执约束】禁止在回执中设置 timers / later 定时复查闹钟（PR 审阅与返工闭环由控制台 0 Token 巡检事件驱动；确需人工介入或被阻塞时直接输出对应结论首行）。禁止 sleep/轮询干等超过 4 分钟；超时未就绪按既有结论首行如实返回当前状态或阻塞，不写 waiting 回执。';
    let coldHandoff = false;
    if (body.resume && prior?.scheduling === true && !repair) {
      let priorMtimeMs = null;
      try {
        if (!Number.isFinite(Date.parse(prior.completedAt)) && config.root) {
          priorMtimeMs = statSync(path.join(config.root, 'console-worker-continuations', `${requestIdentity(body.resume)}.json`)).mtimeMs;
        }
      } catch { /* mtime 读取失败时由纯函数按热续跑回落 */ }
      let decision;
      try {
        decision = evaluateColdHandoff({
          prior, priorMtimeMs, model: launch.model ?? null, use: launch.use ?? null, repair,
          nowMs: this.now(), promptSuffixLength: prompt.length - body.prompt.length, policy: this.handoffPolicy,
        });
      } catch { decision = { cold: false, reason: 'build-error' }; }
      if (decision.cold) {
        prompt += decision.suffix;
        resumeSession = null;
        coldHandoff = true;
        console.error('[console-acp-worker] 调度续跑已超缓存窗口且上下文较大，改用精炼交接新开可写会话');
      } else if (decision.reason === 'budget' || decision.reason === 'build-error') {
        console.error(`[console-acp-worker] 精炼交接不可用（${decision.reason}），回落原会话热续跑`);
      }
    }
    const rawParentSession = scheduling ? (body.parentSession || prior?.parentSession || null) : null;
    const parentSession = resolveEffectiveWorkerParent(this.manager, config.root, rawParentSession, target.project);
    const entry = { fingerprint, binding, scheduling, prChain, parentSession, root: config.root, controller: new AbortController(), cancelled: false,
      resumeFrom: body.resume || null,
      resumeBinding: { cwd: requestBody.cwd, command: body.command, model: body.model || null, launchBinding, launchIdentity },
      threadSessionId: repair && prior?.session?.sessionId ? prior.session.sessionId : null,
      coldHandoff, originPrompt: !body.resume ? String(body.prompt || '').slice(0, 4000) : (typeof prior?.originPrompt === 'string' && prior.originPrompt ? prior.originPrompt : null),
      priorRecentRounds: Array.isArray(prior?.recentRounds) ? prior.recentRounds : [] };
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
    const hubContext = parseHubContextRun(contextFile);
    const workerMeta = {
      requestId: id,
      ...(ledgerTextValue(body.dagContext?.runId)
        ? { runId: ledgerTextValue(body.dagContext.runId) }
        : (hubContext.runId ? { runId: hubContext.runId } : {})),
      ...(ledgerTextValue(body.dagContext?.rootRunId) ? { rootRunId: ledgerTextValue(body.dagContext.rootRunId) } : {}),
      ...(ledgerTextValue(body.dagContext?.nodeId) ? { nodeId: ledgerTextValue(body.dagContext.nodeId) } : {}),
      ...(ledgerTextValue(body.dagContext?.reworkId) ? { reworkId: ledgerTextValue(body.dagContext.reworkId) } : {}),
      ...(ledgerTextValue(body.dagContext?.acceptanceId) ? { acceptanceId: ledgerTextValue(body.dagContext.acceptanceId) } : {}),
      ...(num(body.dagContext?.attempt) != null
        ? { attempt: body.dagContext.attempt }
        : (hubContext.attempt != null ? { attempt: hubContext.attempt } : {})),
    };
    const workerReceiptRepair = Boolean(body.resume && repair);
    const repairTimeoutMs = workerReceiptRepair ? workerReceiptRepairTimeoutMs(process.env, this.receiptRepairTimeoutMs) : null;
    if (workerReceiptRepair && repairTimeoutMs != null) {
      entry.repairTimeoutMs = repairTimeoutMs;
      entry.repairTimer = setTimeout(() => {
        if (!entry.reply && !entry.cancelled) {
          entry.repairTimedOut = true;
          entry.controller.abort(new Error(`worker receipt repair timed out after ${repairTimeoutMs}ms`));
        }
      }, repairTimeoutMs);
      entry.repairTimer.unref?.();
    }
    entry.promise = this.manager.start({ kind: 'normal', project: target.project, prompt, workerLaunch: target.launch,
      workerSignal: entry.controller.signal, workerReceiptRepair, ...(repairTimeoutMs != null ? { workerReceiptRepairTimeoutMs: repairTimeoutMs } : {}), workerResume: coldHandoff ? null : resumeSession, workerParent: parentSession, workerScheduling: scheduling, workerMeta })
      .then(session => { entry.session = session; return session; })
      .catch(error => {
        if (entry.repairTimer) { clearTimeout(entry.repairTimer); entry.repairTimer = null; }
        const message = String(error?.message ?? error);
        if (body.resume && !entry.coldHandoff && /ACP 不支持恢复原会话|session\/load|loadSession|(?:session|conversation|thread|rollout).*(?:not found|does not exist|expired|unavailable|invalid)|no\s+(?:session|conversation|thread|rollout)\b.*\bfound|(?:failed|unable)\s+to\s+(?:load|resume|restore)\s+(?:session|conversation|thread|rollout)|method not found|resource not found|unknown session|invalid session/i.test(message)) {
          const rejectMsg = `resume or receipt repair requires a completed matching worker request (${message})`;
          // 同步失活内存缓存与磁盘档案：同进程内后续重试不再读到未失活的内存条目而重复拉起 ACP。
          if (prior) prior.resumeInvalidated = true;
          recordWorkerFailureTrack(config.root, requestIdentity(body.resume), {
            recoveryFailure: { reason: rejectMsg, at: new Date().toISOString(), requestId: id },
            invalidateContinuation: true,
          });
          throw new Error(rejectMsg);
        }
        if (!body.resume || entry.coldHandoff) {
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
    if (entry.repairTimer) { clearTimeout(entry.repairTimer); entry.repairTimer = null; }
    if (entry.repairTimedOut) throw new Error(`worker receipt repair timed out after ${entry.repairTimeoutMs}ms`);
    const hasObserved = value => Array.isArray(value?.observations) && value.observations.length > 0;
    if (entry.reply) return { text: entry.reply, ...(entry.billingUsage ? { billingUsage: entry.billingUsage } : {}), ...(hasObserved(entry.observedUsage) ? { observedUsage: entry.observedUsage } : {}) };
    const current = this.manager.list().find(item => item.id === entry.session?.id);
    // ACP can concatenate commentary and final chunks without a message boundary.
    // Restore only the transport fence's line boundary; never rewrite its payload.
    const rawText = current?.messages?.filter(item => item.role === 'agent').at(-1)?.text
      ?.replace(/(\S)([ \t]*```agent-autoloop[ \t]*\r?\n)/g, '$1\n$2');
    if (current?.status !== 'idle' || current.stopReason !== 'end_turn' || current.hasPendingPermissions || current.pendingPermissions?.length || !rawText?.trim()) throw new Error('worker ended without a completed text response');
    const stripLabel = entry.scheduling === true ? '调度轮' : (entry.prChain === true ? 'PR 审阅/返工轮' : null);
    const cleanedRawText = stripAcpCompressionFailureNoise(rawText);
    const timersStrippedText = stripLabel ? stripSchedulingTimersFromReceipt(cleanedRawText, { label: stripLabel }) : cleanedRawText;
    // 非调度后台 worker（PR 审阅/返工、DAG、定时规则等）同样剥离无选项纯 notice 卡，但保留其单选项 ask（不改变既有回执边界）。
    const text = entry.scheduling === true
      ? stripPureNoticeCardsFromReceipt(timersStrippedText, { label: stripLabel ?? '调度轮' })
      : stripPureNoticeCardsFromReceipt(timersStrippedText, { label: stripLabel ?? '后台 worker 轮', fields: ['notice'] });
    // 所有完成的 worker 请求都落续接档案（不止调度轮）：控制台重启后 card.answered 投递、裸 resume 与回执修复才能恢复（#707/#708）。
    // shortcut: 档案只增不清，量随 worker 请求数增长；单文件 <10KB，积压成问题时再加清理。
    if (entry.root && entry.session?.sessionId) {
      const dir = path.join(entry.root, 'console-worker-continuations');
      const file = path.join(dir, `${requestIdentity(id)}.json`);
      const tmp = `${file}.${randomUUID()}.tmp`;
      const completedAt = new Date(this.now()).toISOString();
      const roundMessages = (Array.isArray(current.messages) ? current.messages : [])
        .filter(m => (m?.role === 'user' || m?.role === 'agent') && typeof m.text === 'string' && m.text.trim())
        // 仅对 agent 消息在 2000 字截断前剥离 ACP 压缩失败噪声：避免超长噪声前缀挤丢真实结论，不误伤 user 原文（复审 P2-3）。
        .map(m => {
          const cleaned = (m.role === 'agent' ? stripAcpCompressionFailureNoise(m.text) : m.text).trim();
          return cleaned ? { role: m.role, text: cleaned.slice(0, 2_000) } : null;
        })
        .filter(Boolean);
      const recentRounds = [...(entry.priorRecentRounds || []), ...roundMessages].slice(-3);
      const contextTokens = contextTokensOf(current);
      const originPrompt = entry.originPrompt ?? null;
      const archive = { binding: entry.binding, scheduling: entry.scheduling === true, ...(entry.prChain ? { prChain: true } : {}), parentSession: entry.parentSession,
        session: { sessionId: entry.threadSessionId || entry.session.sessionId }, reply: text, resumeBinding: entry.resumeBinding || null,
        completedAt, originPrompt, recentRounds, contextTokens };
      try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileSync(tmp, JSON.stringify(archive), { mode: 0o600 });
        renameSync(tmp, file);
      } finally { try { unlinkSync(tmp); } catch { /* no temporary file */ } }
      Object.assign(entry, { completedAt, originPrompt, recentRounds, contextTokens });
    }
    entry.reply = text;
    entry.billingUsage = current.billingUsage || null;
    entry.observedUsage = hasObserved(current.observedUsage) ? current.observedUsage : null;
    return { text, ...(entry.billingUsage ? { billingUsage: entry.billingUsage } : {}), ...(entry.observedUsage ? { observedUsage: entry.observedUsage } : {}) };
  }

  async cancel(id) {
    requestIdentity(id);
    let entry = this.requests.get(id);
    if (!entry) { entry = { cancelled: true }; this.requests.set(id, entry); }
    const hasObserved = value => Array.isArray(value?.observations) && value.observations.length > 0;
    const currentBeforeCancel = entry.session ? this.manager.list().find(item => item.id === entry.session.id) : null;
    let observedUsage = hasObserved(currentBeforeCancel?.observedUsage) ? currentBeforeCancel.observedUsage : null;
    if (!entry.reply && entry.root && !entry.resumeFrom && entry.session) {
      const current = currentBeforeCancel;
      const reason = current?.error
        || (current?.status === 'running' || current?.status === 'initializing'
          ? 'worker console session aborted before completion'
          : 'worker ended without a completed text response');
      recordWorkerFailureTrack(entry.root, id, {
        initialFailure: { reason, at: new Date().toISOString(), scheduling: entry.scheduling === true },
      });
    }
    entry.cancelled = true;
    if (entry.repairTimer) { clearTimeout(entry.repairTimer); entry.repairTimer = null; }
    entry.controller?.abort(new Error('worker request cancelled'));
    // A create may still be inside initialize. Its signal prevents any later prompt; await its cleanup.
    await entry.promise?.catch(() => {});
    const currentBeforeClose = entry.session ? this.manager.list().find(item => item.id === entry.session.id) : null;
    if (hasObserved(currentBeforeClose?.observedUsage)) observedUsage = currentBeforeClose.observedUsage;
    const closed = entry.session && this.manager.list().some(item => item.id === entry.session.id) ? await this.manager.close(entry.session.id) : null;
    return { cancelled: true, ...(observedUsage ? { observedUsage } : {}), ...(closed?.cleanupWarning ? { cleanupWarning: closed.cleanupWarning } : {}) };
  }
}

/** 调度会话存档的 workspace 旁车里的项目（subject=scheduling:<会话id> 或会话 id）；读不到就返回 null，不猜。 */
function schedulingLaneProject(stateRoot, subject) {
  const lane = /^scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/.exec(typeof subject === 'string' ? subject : '')?.[1];
  if (!stateRoot || !lane) return null;
  try {
    const workspace = JSON.parse(readFileSync(path.join(stateRoot, 'console-sessions', `${lane}.workspace.json`), 'utf8'));
    return typeof workspace?.project === 'string' && path.isAbsolute(workspace.project) ? workspace.project : null;
  } catch { return null; }
}

export async function runConsoleWorker(turn, { consoleUrl, fetchFn = fetch, requestFn = null, pollMs = 500, requestTimeoutMs = 15000, createTimeoutMs = requestTimeoutMs, receiptRepairTimeoutMs = null, signal, stateRoot: explicitStateRoot = null, emit = value => console.log(JSON.stringify(value)) } = {}) {
  const base = requestFn ? null : localConsoleUrl(consoleUrl);
  const isRepairTurn = Boolean(turn.resume && isReceiptRepair(turn.prompt));
  const repairController = isRepairTurn ? new AbortController() : null;
  const repairTimeoutBudgetMs = isRepairTurn ? workerReceiptRepairTimeoutMs(turn.env || process.env, receiptRepairTimeoutMs) : null;
  const repairTimer = repairController
    ? setTimeout(() => repairController.abort(new Error(`worker receipt repair timed out after ${repairTimeoutBudgetMs}ms`)), repairTimeoutBudgetMs)
    : null;
  repairTimer?.unref?.();
  const effectiveSignal = repairController
    ? (signal ? AbortSignal.any([signal, repairController.signal]) : repairController.signal)
    : signal;
  let scheduling = false;
  let schedulingLane = false;
  let cwd = turn.cwd;
  let parentSession = null;
  let events = [];
  try { events = JSON.parse(readFileSync(turn.contextFile, 'utf8')).events || []; } catch { /* no scheduling event */ }
  const schedulingEvents = events.filter(event => event.type === 'scheduling.message');
  const dagEvents = events.filter(event => typeof event.type === 'string' && event.type.startsWith('dag.'));
  // Only infer a runtime root from the managed worker/runs/<run>/context.json layout.
  const hubContext = parseHubContextRun(turn.contextFile);
  const stateRoot = hubContext.stateRoot;
  let dagContext = null;
  if (dagEvents.length) {
    if (schedulingEvents.length || dagEvents.length !== 1) throw new Error('DAG 任务事件批次不唯一');
    try { dagContext = JSON.parse(dagEvents[0].detail); } catch { throw new Error('DAG 事件资料无法读取'); }
    if (typeof dagContext?.runId !== 'string') throw new Error('DAG 缺少控制器轮次');
    cwd = dagContext.worktree;
  }
  if (schedulingEvents.length) {
    const projects = schedulingEvents.map(event => { try { return JSON.parse(event.detail).project; } catch { return null; } });
    // 退回调度事件缺 project 时（如源 run 是 claude CLI 派发，卡片兜底无法从 command 取 cwd）按卡号只读解析，
    // 与 card-delegate 同一套兜底（hub.db 卡→run→rule→rules.json cwd），解析不到才维持原报错。
    const resolved = projects.map((project, index) => {
      if (typeof project === 'string' && path.isAbsolute(project)) return project;
      // 会话回执类 scheduling.message（subject=scheduling:<会话id>）缺 project 时，按该会话存档的 workspace 旁车
      // 解析——与「调度会话自己的回合」同一套口径。没有这层兜底时整批撞「调度项目资料缺失或不一致」，
      // 源 run 的交付回执进不了会话（run 107579 连败 3 次，卡 871）。
      const laneProject = schedulingLaneProject(stateRoot, schedulingEvents[index]?.subject);
      if (laneProject) return laneProject;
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
      const project = schedulingLaneProject(stateRoot, `scheduling:${lanes[0]}`);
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
  // 用量台账（§2.2）：本轮的受管目录与计时基线。台账只记计数与对账状态，绝不记正文。
  const usageStartedAt = Date.now();
  const usageRoot = usageLedgerRoot({ stateRoot: stateRoot || explicitStateRoot, env: turn.env });
  const usageMeta = {
    ...(dagContext ? { dagContext } : {}),
    ...(ledgerTextValue(dagContext?.runId)
      ? { runId: dagContext.runId }
      : (hubContext.runId ? { runId: hubContext.runId } : {})),
    ...(ledgerTextValue(dagContext?.rootRunId) ? { rootRunId: dagContext.rootRunId } : {}),
    ...(ledgerTextValue(dagContext?.nodeId) ? { nodeId: dagContext.nodeId } : {}),
    ...(ledgerTextValue(dagContext?.reworkId) ? { reworkId: dagContext.reworkId } : {}),
    ...(ledgerTextValue(dagContext?.acceptanceId) ? { acceptanceId: dagContext.acceptanceId } : {}),
    ...(num(dagContext?.attempt) != null
      ? { attempt: dagContext.attempt }
      : (hubContext.attempt != null ? { attempt: hubContext.attempt } : {})),
    ...(num(turn.retryCount) != null ? { retryCount: turn.retryCount } : {}),
    ...(ledgerBoolValue(turn.continued) != null ? { continued: turn.continued } : {}),
    ...(ledgerBoolValue(turn.resumed ?? turn.resume) != null ? { resumed: Boolean(turn.resume) } : {}),
    ...(ledgerBoolValue(turn.compacted) != null ? { compacted: turn.compacted } : {}),
    get requestId() { return requestId; },
  };
  let usageOutcome = 'failed';
  let usageBilling = null;
  let usageObserved = null;
  let lastSessionObservedUsage = null;
  let session;
  // 台账写入必须在任何返回/抛出路径上都发生，且绝不能改写本轮真实结果或真实错误。
  const recordUsage = () => {
    try {
      appendWorkerUsageLedger({
        root: usageRoot,
        outcome: usageOutcome,
        usage: usageBilling?.usage ?? usageBilling?.hubUsage ?? usageBilling ?? null,
        billingUsage: usageBilling,
        observedUsage: usageObserved ?? lastSessionObservedUsage,
        meta: { ...usageMeta, sessionId: session?.id ?? usageBilling?.sessionId ?? null, durationMs: Math.max(0, Date.now() - usageStartedAt) },
      });
    } catch { /* 观测通道绝不能反噬业务轮次 */ }
  };
  // 建立会话（ACP 初始化 + SDK 启动）在高负载下可显著超过普通请求的 15s：#1544 实测 claude 档
  // sdk-initialize 8.5-10.7s，叠加 claude auth 探活后整体越过 15s 就被 abort 成失败并烧 attempts。
  // 建会话单独用更宽的 createTimeoutMs，其它轮询/列表/收尾仍按 requestTimeoutMs。
  const timeoutForEndpoint = endpoint => (endpoint === '/api/worker-sessions' ? createTimeoutMs : requestTimeoutMs);
  const request = async (endpoint, body, requestSignal = effectiveSignal) => {
    const timeoutMs = timeoutForEndpoint(endpoint);
    if (requestFn) {
      const deadline = requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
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
      signal: requestSignal ? AbortSignal.any([requestSignal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs) });
    const value = await response.json();
    if (!response.ok) throw new Error(value.error || `console request failed: ${response.status}`);
    return value;
  };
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
    if (typeof session?.completedText === 'string') {
      const text = stripAcpCompressionFailureNoise(session.completedText);
      const completedPlatform = inferTurnPlatform(turn, session, session.billingUsage?.provider ?? session.observedUsage?.provider ?? null);
      // 结果事件统一走 buildHubAcpResultEvent：成功轮附归一化 usage，异常轮只透传纯标量脱敏观测。
      const completed = buildHubAcpResultEvent(
        { type: 'result', subtype: 'success', result: text, session: turn.resume || requestId, text, finished: true },
        { platform: completedPlatform, use: turn.use ?? session.use ?? completedPlatform, sessionId: turn.resume || requestId,
          ...(session.usage ? { response: session.usage } : {}), billingUsage: session.billingUsage ?? null,
          observedUsage: session.observedUsage ?? null,
          ...(session.reconcileAnomaly === true ? { includeScalarUsageOnly: true } : {}),
          ...(session.failureMode === true ? { failureMode: true } : {}) },
      );
      usageOutcome = reconcileOutcome(completed, 'ok');
      usageBilling = completed.billingUsage ?? (!session.observedUsage && completed.usage ? { hubUsage: completed.usage } : null);
      usageObserved = session.observedUsage ?? completed.observedUsage ?? null;
      emit(completed);
      return text;
    }
    emit({ session: requestId, started: true });
    for (;;) {
      effectiveSignal?.throwIfAborted();
      const current = (await request('/api/scheduling-sessions')).find(item => item.id === session.id);
      if (!current) throw new Error('worker console session disappeared');
      if (current.observedUsage) lastSessionObservedUsage = current.observedUsage;
      if (current.status === 'error' || current.status === 'closed') throw new Error(current.error || 'worker console session closed before completion');
      if (current.liveText && current.liveText !== lastLive) {
        lastLive = current.liveText;
        emit({ type: 'assistant', message: { content: [{ type: 'text', text: stripAcpCompressionFailureNoise(lastLive) }] } });
      }
      if (current.activity && current.activity !== lastActivity) { lastActivity = current.activity; emit({ type: 'tool_progress' }); }
      if (current.status === 'idle' && !current.hasPendingPermissions && !current.pendingPermissions?.length) {
        const text = current.messages?.filter(item => item.role === 'agent').at(-1)?.text;
        if (current.stopReason !== 'end_turn' || !text?.trim()) throw new Error('worker ended without a completed text response');
        const completed = await request(`/api/worker-sessions/${requestId}/finish`, {});
        const stripLabel = scheduling ? '调度轮' : (prChain ? 'PR 审阅/返工轮' : null);
        const finalText = typeof completed.text === 'string'
          ? (() => {
            const stripped = stripAcpCompressionFailureNoise(stripLabel ? stripSchedulingTimersFromReceipt(completed.text, { label: stripLabel }) : completed.text);
            return scheduling
              ? stripPureNoticeCardsFromReceipt(stripped, { label: '调度轮' })
              : stripPureNoticeCardsFromReceipt(stripped, { label: stripLabel ?? '后台 worker 轮', fields: ['notice'] });
          })()
          : completed.text;
        const settledObserved = completed.observedUsage ?? lastSessionObservedUsage ?? null;
        const settledPlatform = inferTurnPlatform(turn, current, completed.billingUsage?.provider ?? settledObserved?.provider ?? null);
        const settled = buildHubAcpResultEvent(
          { type: 'result', subtype: 'success', result: finalText, session: requestId, text: finalText, finished: true,
            ...(completed.billingUsage ? { billingUsage: completed.billingUsage } : {}) },
          { platform: settledPlatform, use: current.use ?? turn.use ?? settledPlatform, sessionId: requestId,
            billingUsage: completed.billingUsage ?? null, observedUsage: settledObserved });
        usageOutcome = reconcileOutcome(settled, 'ok');
        usageBilling = settled.billingUsage ?? (!settledObserved && settled.usage ? { hubUsage: settled.usage } : null);
        usageObserved = settledObserved ?? settled.observedUsage ?? null;
        emit(settled);
        return finalText;
      }
      await new Promise((resolve, reject) => {
        if (effectiveSignal?.aborted) return reject(effectiveSignal.reason);
        const onAbort = () => { clearTimeout(timer); reject(effectiveSignal.reason); };
        const timer = setTimeout(() => { effectiveSignal?.removeEventListener('abort', onAbort); resolve(); }, pollMs);
        effectiveSignal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  } catch (error) {
    // 失败/取消/steer 分支：只透传纯标量脱敏观测，绝不附带正文或计费证据。
    const aborted = signal?.aborted === true || error?.name === 'AbortError';
    const steered = turn.steer === true || error?.steer === true;
    usageOutcome = steered ? 'steer' : (aborted ? 'cancelled' : 'failed');
    try {
      if (!lastSessionObservedUsage && session?.id) {
        const latest = (await request('/api/scheduling-sessions', undefined, null).catch(() => []))
          ?.find?.(item => item.id === session.id);
        if (latest?.observedUsage) lastSessionObservedUsage = latest.observedUsage;
      }
      const failedPlatform = inferTurnPlatform(turn, null, usageBilling?.provider ?? lastSessionObservedUsage?.provider ?? null);
      const scalar = buildHubAcpResultEvent(
        { ok: false, error: error?.message ?? String(error), session: requestId, ...(turn.usage ? { usage: turn.usage } : {}) },
        { includeScalarUsageOnly: true, platform: failedPlatform, use: turn.use ?? failedPlatform, sessionId: requestId,
          ...(turn.usage ? { response: { usage: turn.usage } } : {}),
          ...(usageBilling ? { billingUsage: usageBilling } : {}),
          ...(lastSessionObservedUsage ? { observedUsage: lastSessionObservedUsage } : {}) },
      );
      if (Array.isArray(scalar?.observedUsage)) {
        usageObserved = scalar.observedUsage;
        usageBilling = null;
      }
    } catch { /* 观测失败绝不改写真实错误 */ }
    throw error;
  } finally {
    if (repairTimer) clearTimeout(repairTimer);
    // Cleanup must not replace a confirmed reply (including asks) or the original business failure.
    if (typeof session?.completedText !== 'string') {
      try {
        const cleanup = await request(`/api/worker-sessions/${requestId}/cancel`, {}, null);
        if (!usageObserved && !lastSessionObservedUsage && cleanup?.observedUsage) {
          usageObserved = cleanup.observedUsage;
        }
        if (cleanup.cleanupWarning) emit({ session: requestId, cleanupWarning: cleanup.cleanupWarning });
      } catch (error) {
        emit({ session: requestId, cleanupWarning: `Worker cleanup not confirmed: ${error.message}` });
      }
    }
    recordUsage();
  }
}
