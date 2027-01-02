// 全页去重结算源（R6 · Spec §3.2）：统一为 /api/state、/api/project-usage、/api/dag-runs/:id 与 /api/archive
// 提供跨页同日归集、失败/取消已生用量入账、按 hubRunId 全局去重及规范化项目根路径建账。
import { existsSync, readdirSync, readFileSync, renameSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hubRequest } from './hub.mjs';
import { closeSharedHubDb, createUsageRunsReader } from './hub-usage-db.mjs';
import { withStateLockAsync, DetourError } from './detour.mjs';
import { isNoModelAgentId, noModelAgentsOf } from './chain-usage.mjs';
import { normalizeProvider, usageLedgerPaths } from './provider-usage.mjs';
import { addBilling } from '../mobile/src/core/billing.mjs';
import { attemptIndex, attachOfficialCostToRuns, hasBillingSnapshot, runBilling, sessionBilling } from './official-cost.mjs';
import { attachActualModels } from './run-model.mjs';

export const DEFAULT_USAGE_TIMEZONE = 'Asia/Shanghai';
export const SETTLEMENT_FILE = 'usage-settlement.json';
const SETTLEMENT_VERSION = 2;
// 本地库补账：每批 2000 轮、单次最多 50 批（10 万轮，远超单日量）；首次补账回看 36 小时覆盖时区边界与跨夜在途轮次。
const LOCAL_BATCH = 2000;
const LOCAL_MAX_BATCHES = 50;
const LOCAL_LOOKBACK_MS = 36 * 3600 * 1000;
const CARRIED_ACTIVE_MAX = 50;

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const nonNegInt = value => Number.isSafeInteger(value) && value >= 0;
const cleaned = value => String(value ?? '').trim();
const pathLike = value => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.includes('/') || value.includes('\\');
const realOf = dir => { try { return realpathSync.native(dir); } catch { return dir; } };
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIRECT_SESSION_KINDS = new Set(['normal', 'design']);
const NUMERIC_RUN_ID_RE = /^\d+$/;

const ACTIVE_RUN_STATES = new Set(['queued', 'claimed', 'running']);
const COMPLETED_RUN_STATES = new Set(['done', 'completed', 'succeeded', 'nothing']);
const FAILED_OR_CANCELLED_STATES = new Set(['failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused']);

const formatters = new Map();
function dayFormatter(timeZone) {
  let fmt = formatters.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
    formatters.set(timeZone, fmt);
  }
  return fmt;
}

export function resolveUsageTimeZone(timeZone) {
  for (const candidate of [cleaned(timeZone), cleaned(process.env.AUTOLOOP_USAGE_TIMEZONE), DEFAULT_USAGE_TIMEZONE]) {
    if (!candidate) continue;
    try {
      dayFormatter(candidate);
      return candidate;
    } catch { /* 非法时区回退默认 Asia/Shanghai */ }
  }
  return DEFAULT_USAGE_TIMEZONE;
}

export function settlementDayKey(value, timeZone = DEFAULT_USAGE_TIMEZONE) {
  if (value == null || value === '') return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(String(value));
  if (!Number.isFinite(ms)) return null;
  const parts = dayFormatter(resolveUsageTimeZone(timeZone)).formatToParts(new Date(ms));
  const get = type => parts.find(part => part.type === type)?.value || '';
  const year = get('year'); const month = get('month'); const day = get('day');
  return year && month && day ? `${year}-${month}-${day}` : null;
}

export function isSameSettlementDay(iso, now = new Date(), timeZone = DEFAULT_USAGE_TIMEZONE) {
  const a = settlementDayKey(iso, timeZone);
  const b = settlementDayKey(now, timeZone);
  return Boolean(a && b && a === b);
}

function linkedWorktreeMain(dir) {
  try {
    const marker = path.join(dir, '.git');
    if (!statSync(marker).isFile()) return null;
    const match = readFileSync(marker, 'utf8').match(/^gitdir:\s*(.*?)[\\/]\.git[\\/]worktrees[\\/][^\r\n]*$/m);
    return match ? realOf(path.resolve(dir, match[1])) : null;
  } catch { return null; }
}

export function normalizeProjectRoot(value, { explicitRoots = null } = {}) {
  const text = cleaned(value);
  if (!text || text === '未识别') return '未识别';
  if (!pathLike(text)) return text;
  const abs = path.resolve(text);
  const real = realOf(abs);
  if (explicitRoots?.has(real) || explicitRoots?.has(abs)) return real;
  return linkedWorktreeMain(real) || real;
}

// 仅在同名尾目录并存时将展示名格式化为 <parent>/<basename>（若父目录仍重名则继续向上区分）。
export function formatProjectDisplayNames(entries = []) {
  const meta = entries.map(entry => {
    const root = cleaned(entry?.root);
    const project = cleaned(entry?.project) || root;
    if (!root || root === '未识别') return { root: '未识别', segments: ['未识别'] };
    const segments = project.replace(/[\\/]+$/, '').split(/[\\/]+/).filter(Boolean);
    return { root, segments: segments.length ? segments : [project] };
  });
  const baseCounts = new Map();
  for (const item of meta) {
    const base = item.segments.at(-1);
    baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
  }
  const depthByRoot = new Map();
  for (const item of meta) {
    const base = item.segments.at(-1);
    depthByRoot.set(item.root, (baseCounts.get(base) || 0) > 1 ? Math.min(2, item.segments.length) : 1);
  }
  // 若 <parent>/<basename> 仍并存重名，则继续附更上层父目录直至唯一或到顶。
  let changed = true;
  while (changed) {
    changed = false;
    const byLabel = new Map();
    for (const item of meta) {
      const depth = depthByRoot.get(item.root) || 1;
      const label = item.segments.slice(-depth).join('/');
      if (!byLabel.has(label)) byLabel.set(label, []);
      byLabel.get(label).push(item);
    }
    for (const group of byLabel.values()) {
      if (group.length <= 1) continue;
      for (const item of group) {
        const current = depthByRoot.get(item.root) || 1;
        if (current < item.segments.length) {
          depthByRoot.set(item.root, current + 1);
          changed = true;
        }
      }
    }
  }
  const out = new Map();
  for (const item of meta) {
    const depth = depthByRoot.get(item.root) || 1;
    out.set(item.root, item.segments.slice(-depth).join('/'));
  }
  return out;
}

export function hasMeasuredUsage(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return false;
  return isNum(usage.cost)
    || isNum(usage.officialCost?.amount)
    || (isNum(usage.input) && usage.input > 0)
    || (isNum(usage.output) && usage.output > 0)
    || (isNum(usage.cached) && usage.cached > 0);
}

export function isSettledUsageRun(run) {
  if (!run || typeof run !== 'object') return false;
  const state = cleaned(run.state).toLowerCase();
  if (ACTIVE_RUN_STATES.has(state)) return false;
  if (state === 'unknown' && !run.finishedAt) return false;
  if (!(run.finishedAt || run.createdAt)) return false;
  if (COMPLETED_RUN_STATES.has(state)) {
    if (run.claimedAt === null && !hasMeasuredUsage(run.usage)) return false;
    return true;
  }
  if (FAILED_OR_CANCELLED_STATES.has(state) || Boolean(run.finishedAt)) {
    return !run.usageNoModel && hasMeasuredUsage(run.usage);
  }
  return false;
}

export function hubRunSettlementKey(run) {
  if (run?.source === 'direct-session') {
    const sessionId = cleaned(run.sessionId);
    const turnId = cleaned(run.turnId);
    if (sessionId && turnId) return `session:${sessionId}:${turnId}`;
  }
  const id = Number(run?.id);
  if (!Number.isInteger(id)) return null;
  return run?.attemptIsolated && run?.attemptId != null ? `hub:${id}#${run.attemptId}` : `hub:${id}`;
}

function preferHubRun(prev, next) {
  if (!prev) return next;
  const prevTerm = Boolean(prev.finishedAt) || !ACTIVE_RUN_STATES.has(cleaned(prev.state).toLowerCase());
  const nextTerm = Boolean(next.finishedAt) || !ACTIVE_RUN_STATES.has(cleaned(next.state).toLowerCase());
  if (nextTerm !== prevTerm) return nextTerm ? next : prev;
  const prevAtt = Number(prev.attempts) || 0;
  const nextAtt = Number(next.attempts) || 0;
  if (nextAtt !== prevAtt) return nextAtt > prevAtt ? next : prev;
  const prevHas = hasMeasuredUsage(prev.usage) || Boolean(prev.usage?.billing);
  const nextHas = hasMeasuredUsage(next.usage) || Boolean(next.usage?.billing);
  if (nextHas !== prevHas) return nextHas ? next : prev;
  return next;
}

export function dedupeHubRuns(runs = []) {
  const out = [];
  const indexByKey = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run !== 'object') continue;
    const key = hubRunSettlementKey(run);
    if (!key) { out.push(run); continue; }
    const existingIdx = indexByKey.get(key);
    if (existingIdx === undefined) {
      indexByKey.set(key, out.length);
      out.push(run);
    } else {
      out[existingIdx] = preferHubRun(out[existingIdx], run);
    }
  }
  return out;
}

export function nodeRunHubIdentity(nodeRun) {
  const hubRun = nodeRun?.hub?.hubRun;
  const topId = Number.isInteger(nodeRun?.hubRun) ? nodeRun.hubRun : nodeRun?.hubRunId;
  const id = Number.isInteger(hubRun) ? hubRun : (Number.isInteger(topId) ? topId : null);
  if (Number.isInteger(id)) {
    if (nodeRun?.hub?.attemptIsolated && nodeRun?.hub?.attempt != null) return `hub-run:${id}#${nodeRun.hub.attempt}`;
    return `hub-run:${id}`;
  }
  const eventId = nodeRun?.hub?.hubRunId;
  return Number.isInteger(eventId) ? `hub-event:${eventId}` : null;
}

function nodeRunPriority(item) {
  const status = cleaned(item?.status).toLowerCase();
  return (hasMeasuredUsage(item?.usage) ? 8 : 0)
    + (item?.usage?.billing ? 4 : 0)
    + (status && !ACTIVE_RUN_STATES.has(status) ? 2 : 0)
    + (item?.usage || item?.usageNoModel || item?.usageUnreportable || item?.agent ? 1 : 0);
}

// 同一 DAG 内多个 nodeRuns 引用同一 hubRun 时，仅首条最完整有效记录计入汇总；其余标 sharedHubRunOf 避免 sumUsage 双倍累加。
export function dedupeDagNodeRuns(nodeRuns = []) {
  const list = Array.isArray(nodeRuns) ? nodeRuns : [];
  const primaryByKey = new Map();
  list.forEach((item, index) => {
    const key = nodeRunHubIdentity(item);
    if (!key) return;
    if (!primaryByKey.has(key)) {
      primaryByKey.set(key, index);
      return;
    }
    const current = list[primaryByKey.get(key)];
    if (nodeRunPriority(item) > nodeRunPriority(current)) primaryByKey.set(key, index);
  });
  return list.map((item, index) => {
    const key = nodeRunHubIdentity(item);
    if (!key || primaryByKey.get(key) === index) return item;
    const primary = list[primaryByKey.get(key)];
    const { usage, ...rest } = item || {};
    return {
      ...rest,
      sharedHubRunOf: primary?.runId || primary?.nodeId || key,
      ...(usage ? { sharedUsage: usage } : {}),
    };
  });
}

function compactHubRun(run) {
  return {
    id: Number(run.id),
    ...(run.attemptIsolated ? { attemptIsolated: true } : {}),
    ...(run.attemptId != null ? { attemptId: run.attemptId } : {}),
    ...(run.rule != null ? { rule: run.rule } : {}),
    ...(run.agent != null ? { agent: run.agent } : {}),
    ...(run.state != null ? { state: run.state } : {}),
    ...(run.attempts != null ? { attempts: run.attempts } : {}),
    ...(run.project != null ? { project: run.project } : {}),
    ...(run.cwd != null ? { cwd: run.cwd } : {}),
    ...(run.createdAt != null ? { createdAt: run.createdAt } : {}),
    ...(run.claimedAt !== undefined ? { claimedAt: run.claimedAt } : {}),
    ...(run.finishedAt != null ? { finishedAt: run.finishedAt } : {}),
    ...(run.usageNoModel ? { usageNoModel: true } : {}),
    ...(run.usage && typeof run.usage === 'object' ? { usage: run.usage } : {}),
  };
}

const memoryLedgers = new WeakMap();
const inFlightSettlement = new WeakMap();
const diskLedgerCache = new Map();
const attemptIndexCache = new Map();
const rootProjectionCaches = new Map();
const memoryProjectionCaches = new WeakMap();
const usageLedgerCache = new Map();

export function usageLedgerSignature(root) {
  const paths = usageLedgerPaths(root);
  if (!paths.length) return 'none';
  return paths.map(file => {
    try {
      const st = statSync(file);
      return `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      return 'missing';
    }
  }).join('|');
}

function ledgerRowTokens(row) {
  if (!row || typeof row !== 'object') return null;
  const rawInput = nonNegInt(row.inputTokens) ? row.inputTokens : null;
  const rawOutput = nonNegInt(row.outputTokens) ? row.outputTokens : null;
  const cached = nonNegInt(row.cacheReadTokens) ? row.cacheReadTokens : null;
  const cacheWrite = nonNegInt(row.cacheWriteTokens) ? row.cacheWriteTokens : null;
  const total = nonNegInt(row.totalTokens) ? row.totalTokens : null;
  if (rawInput === null && rawOutput === null && cached === null && cacheWrite === null) return null;
  const canonical = normalizeProvider(row.provider || row.platform || row.model);
  const c = cached ?? 0;
  const w = cacheWrite ?? 0;
  const cw = c + w;
  let input;
  if (rawInput !== null) {
    let exclusive = false;
    if (canonical === 'anthropic') {
      if (total !== null && rawOutput !== null && cw <= rawInput && total === rawInput + rawOutput) exclusive = false;
      else exclusive = true;
    } else if (cw > rawInput) {
      exclusive = true;
    } else if (!canonical && total !== null && rawOutput !== null && cw > 0 && total === rawInput + cw + rawOutput) {
      exclusive = true;
    }
    input = exclusive ? rawInput + cw : rawInput;
  } else {
    input = cw;
  }
  const output = rawOutput ?? 0;
  return {
    input,
    output,
    ...(cached !== null ? { cached } : {}),
    ...(cacheWrite !== null && cacheWrite > 0 ? { cacheWrite } : {}),
  };
}

function addTokenCounts(acc, part) {
  if (!part) return;
  acc.hasTokens = true;
  acc.input += part.input || 0;
  acc.output += part.output || 0;
  if (part.cached != null) {
    acc.hasCached = true;
    acc.cached += part.cached;
  }
  if (part.cacheWrite != null && part.cacheWrite > 0) {
    acc.hasCacheWrite = true;
    acc.cacheWrite += part.cacheWrite;
  }
}

function sumTokenList(list) {
  const acc = { hasTokens: false, input: 0, output: 0, hasCached: false, cached: 0, hasCacheWrite: false, cacheWrite: 0 };
  for (const part of list) addTokenCounts(acc, part);
  if (!acc.hasTokens) return null;
  return {
    input: acc.input,
    output: acc.output,
    ...(acc.hasCached ? { cached: acc.cached } : {}),
    ...(acc.hasCacheWrite && acc.cacheWrite > 0 ? { cacheWrite: acc.cacheWrite } : {}),
  };
}

function readUsageLedgerSnapshot(root) {
  const paths = usageLedgerPaths(root);
  if (!paths.length) return null;
  const key = path.resolve(root.trim());
  const sig = usageLedgerSignature(key);
  const hit = usageLedgerCache.get(key);
  if (hit && hit.sig === sig) {
    usageLedgerCache.delete(key);
    usageLedgerCache.set(key, hit);
    return hit.snapshot;
  }

  const rawByRunId = new Map();
  const directSessionRows = [];
  for (const file of paths) {
    let raw;
    try { raw = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row;
      try { row = JSON.parse(trimmed); } catch { continue; }
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue;

      const role = cleaned(row.role).toLowerCase();
      const runIdText = cleaned(row.runId);
      if (runIdText && NUMERIC_RUN_ID_RE.test(runIdText)) {
        const tokens = ledgerRowTokens(row);
        if (tokens && (tokens.input > 0 || tokens.output > 0 || (tokens.cached ?? 0) > 0)) {
          const runId = Number(runIdText);
          let attemptsMap = rawByRunId.get(runId);
          if (!attemptsMap) {
            attemptsMap = new Map();
            rawByRunId.set(runId, attemptsMap);
          }
          const attemptKey = nonNegInt(row.attempt) ? row.attempt : 'default';
          let bucket = attemptsMap.get(attemptKey);
          if (!bucket) {
            bucket = { summary: [], detail: [] };
            attemptsMap.set(attemptKey, bucket);
          }
          // console-acp-worker 写的无 role 行已是单轮汇总；与 scheduling-session 的 role=worker/hub 明细行分桶避免双算。
          if (!role) bucket.summary.push(tokens);
          else if (role === 'worker' || role === 'hub') bucket.detail.push(tokens);
        }
        continue;
      }

      if (role !== 'session' || runIdText) continue;
      const sessionId = cleaned(row.sessionId);
      if (!sessionId || row.ts == null) continue;
      const sessionKind = cleaned(row.sessionKind).toLowerCase();
      if (sessionKind && !DIRECT_SESSION_KINDS.has(sessionKind)) continue;
      directSessionRows.push(row);
    }
  }

  const byRunId = new Map();
  for (const [runId, attemptsMap] of rawByRunId) {
    const byAttempt = new Map();
    const allAttemptTotals = [];
    for (const [attemptKey, bucket] of attemptsMap) {
      // 优先取带 role/provider/totalTokens 的明细行，避免无元数据的 worker 汇总行丢失 Anthropic 排他缓存语义；为空时回落汇总行。
      const chosen = bucket.detail.length ? sumTokenList(bucket.detail) : sumTokenList(bucket.summary);
      if (!chosen) continue;
      allAttemptTotals.push(chosen);
      if (typeof attemptKey === 'number') byAttempt.set(attemptKey, chosen);
    }
    const total = sumTokenList(allAttemptTotals);
    if (total) byRunId.set(runId, { total, byAttempt });
  }

  const snapshot = { byRunId, directSessionRows };
  usageLedgerCache.set(key, { sig, snapshot });
  if (usageLedgerCache.size > 32) usageLedgerCache.delete(usageLedgerCache.keys().next().value);
  return snapshot;
}

const hasTokenCounts = usage => Boolean(
  usage && typeof usage === 'object' && !Array.isArray(usage)
  && (isNum(usage.input) || isNum(usage.output)),
);

function backfillRunsFromLedger(runs, root) {
  if (!root || !Array.isArray(runs) || !runs.length) return runs;
  const snapshot = readUsageLedgerSnapshot(root);
  if (!snapshot || !snapshot.byRunId.size) return runs;
  let changed = false;
  const out = runs.map(run => {
    if (!run || typeof run !== 'object' || run.usageNoModel || hasTokenCounts(run.usage)) return run;
    const id = Number(run.id);
    if (!Number.isInteger(id)) return run;
    const entry = snapshot.byRunId.get(id);
    if (!entry) return run;
    const tokens = (run.attemptIsolated && nonNegInt(run.attemptId) && entry.byAttempt.get(run.attemptId)) || entry.total;
    if (!tokens || !(tokens.input > 0 || tokens.output > 0 || (tokens.cached ?? 0) > 0)) return run;
    changed = true;
    const prevUsage = run.usage && typeof run.usage === 'object' && !Array.isArray(run.usage) ? run.usage : {};
    return {
      ...run,
      usage: {
        ...prevUsage,
        input: tokens.input,
        output: tokens.output,
        ...(tokens.cached != null ? { cached: tokens.cached } : {}),
        ...(tokens.cacheWrite != null && tokens.cacheWrite > 0 ? { cacheWrite: tokens.cacheWrite } : {}),
      },
    };
  });
  return changed ? out : runs;
}

function resolveEffectiveNoModelAgents(config, noModelAgents) {
  const base = noModelAgents instanceof Set || Array.isArray(noModelAgents)
    ? new Set([...noModelAgents].map(cleaned).filter(Boolean))
    : noModelAgentsOf(config);
  for (const id of [...base]) {
    if (!isNoModelAgentId(id, { noModelAgents: base })) base.delete(id);
  }
  return base;
}

function expandNoModelAgentsForRuns(runs, noModelAgents) {
  const out = new Set();
  if (noModelAgents instanceof Set || Array.isArray(noModelAgents)) {
    for (const id of noModelAgents) {
      const clean = cleaned(id);
      if (clean && isNoModelAgentId(clean, { noModelAgents })) out.add(clean);
    }
  }
  for (const run of Array.isArray(runs) ? runs : []) {
    const agent = cleaned(run?.agent);
    if (agent && isNoModelAgentId(agent, { noModelAgents: out })) out.add(agent);
  }
  return out;
}

function normalizeLedgerTimestamp(ts) {
  if (typeof ts === 'number' && Number.isFinite(ts)) return new Date(ts).toISOString();
  const ms = Date.parse(String(ts ?? ''));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function resolveDirectSessionMeta(config, sessionIds) {
  const byId = new Map();
  if (config?.schedulingSessions && typeof config.schedulingSessions.list === 'function') {
    try {
      const active = await config.schedulingSessions.list();
      for (const item of Array.isArray(active) ? active : []) {
        const id = cleaned(item?.id);
        if (!id || !sessionIds.has(id)) continue;
        byId.set(id, { kind: cleaned(item.kind).toLowerCase(), project: cleaned(item.project) });
      }
    } catch { /* 内存会话不可读时回退存档 */ }
  }
  if (config?.root) {
    const archiveDir = path.join(path.resolve(config.root), 'console-sessions');
    for (const id of sessionIds) {
      if (byId.has(id) || !SESSION_UUID_RE.test(id)) continue;
      try {
        const parsed = JSON.parse(readFileSync(path.join(archiveDir, `${id}.json`), 'utf8'));
        byId.set(id, { kind: cleaned(parsed?.kind).toLowerCase(), project: cleaned(parsed?.project) });
      } catch { /* 存档缺失或损坏时保留空归属，不影响总览计数 */ }
    }
  }
  return byId;
}

async function collectTodayDirectSessionTurns({ config, dayKey, tz }) {
  if (!config?.root) return [];
  const snapshot = readUsageLedgerSnapshot(config.root);
  if (!snapshot || !snapshot.directSessionRows.length) return [];
  const todayRows = [];
  const sessionIds = new Set();
  for (const row of snapshot.directSessionRows) {
    if (settlementDayKey(row.ts, tz) !== dayKey) continue;
    todayRows.push(row);
    sessionIds.add(cleaned(row.sessionId));
  }
  if (!todayRows.length) return [];

  const metaById = await resolveDirectSessionMeta(config, sessionIds);
  const turns = new Map();
  for (const row of todayRows) {
    const sessionId = cleaned(row.sessionId);
    const meta = metaById.get(sessionId);
    const sessionKind = cleaned(row.sessionKind).toLowerCase() || cleaned(meta?.kind).toLowerCase();
    if (!DIRECT_SESSION_KINDS.has(sessionKind)) continue;
    const turnId = cleaned(row.turnId) || cleaned(row.requestId) || `ts:${row.ts}`;
    const key = `${sessionId}\0${turnId}`;
    let acc = turns.get(key);
    if (!acc) {
      acc = {
        sessionId,
        turnId,
        sessionKind,
        ts: normalizeLedgerTimestamp(row.ts) || new Date().toISOString(),
        input: 0,
        output: 0,
        cached: 0,
        cacheWrite: 0,
        hasTokens: false,
        hasCached: false,
        hasCacheWrite: false,
        costUsd: null,
        failedState: null,
      };
      turns.set(key, acc);
    }
    const isoTs = normalizeLedgerTimestamp(row.ts);
    if (isoTs && isoTs > acc.ts) acc.ts = isoTs;
    addTokenCounts(acc, ledgerRowTokens(row));
    const costSource = cleaned(row.costSource).toLowerCase();
    if (isNum(row.costUsd) && row.costUsd >= 0 && costSource !== 'unpriced' && costSource !== 'none') {
      acc.costUsd = (acc.costUsd ?? 0) + row.costUsd;
    }
    const outcome = cleaned(row.outcome).toLowerCase();
    if (FAILED_OR_CANCELLED_STATES.has(outcome)) acc.failedState = outcome;
  }

  const out = [];
  for (const turn of turns.values()) {
    const sb = sessionBilling({ root: config.root, sessionId: turn.sessionId });
    let billing;
    let cost = null;
    if (sb.mode === 'subscription') {
      billing = { subscription: 1 };
    } else if (turn.costUsd !== null) {
      cost = turn.costUsd;
      billing = { priced: 1 };
    } else {
      billing = sb.billing;
    }
    const rawProject = cleaned(metaById.get(turn.sessionId)?.project);
    const project = rawProject ? normalizeProjectRoot(rawProject) : null;
    const usage = {
      ...(turn.hasTokens ? {
        input: turn.input,
        output: turn.output,
        ...(turn.hasCached ? { cached: turn.cached } : {}),
        ...(turn.hasCacheWrite && turn.cacheWrite > 0 ? { cacheWrite: turn.cacheWrite } : {}),
      } : {}),
      ...(cost !== null ? { cost } : {}),
      billing,
    };
    const record = {
      source: 'direct-session',
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      sessionKind: turn.sessionKind,
      state: turn.failedState || 'done',
      createdAt: turn.ts,
      claimedAt: turn.ts,
      finishedAt: turn.ts,
      ...(project ? { project } : {}),
      usage,
    };
    if (isSettledUsageRun(record)) out.push(record);
  }
  return out;
}

const SETTLED_PROJECTION_MAX = 30000;
const FRONT_FILE_VERIFY_LIMIT = 64;
const ROLLING_FILE_VERIFY_LIMIT = 16;
const UNAVAILABLE_RECHECK_WINDOW_MS = 60_000;
const UNAVAILABLE_RECHECK_INTERVAL_MS = 15_000;
let nextScanSeq = 1;

function isRunActive(run) {
  const stateName = cleaned(run?.state).toLowerCase();
  return !run?.finishedAt && !COMPLETED_RUN_STATES.has(stateName) && !FAILED_OR_CANCELLED_STATES.has(stateName);
}

function cachedAttemptIndex(root) {
  if (!root) return new Map();
  const key = path.resolve(root);
  const base = path.join(key, 'worker', 'runs');
  let stat;
  try {
    stat = statSync(base, { bigint: true });
  } catch {
    attemptIndexCache.delete(key);
    return new Map();
  }
  const hit = attemptIndexCache.get(key);
  if (hit && hit.ino === stat.ino && hit.mtimeNs === stat.mtimeNs && hit.ctimeNs === stat.ctimeNs && hit.size === stat.size) {
    return hit.index;
  }
  const index = attemptIndex(key);
  attemptIndexCache.set(key, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, index });
  if (attemptIndexCache.size > 32) attemptIndexCache.delete(attemptIndexCache.keys().next().value);
  return index;
}

function getProjectionStore(config) {
  if (config?.root) {
    const key = path.resolve(config.root);
    let store = rootProjectionCaches.get(key);
    if (!store) {
      store = { entries: new Map(), cursor: 0 };
      rootProjectionCaches.set(key, store);
      if (rootProjectionCaches.size > 32) rootProjectionCaches.delete(rootProjectionCaches.keys().next().value);
    }
    return store;
  }
  if (config && typeof config === 'object') {
    let store = memoryProjectionCaches.get(config);
    if (!store) {
      store = { entries: new Map(), cursor: 0 };
      memoryProjectionCaches.set(config, store);
    }
    return store;
  }
  return null;
}

function rawUsageStamp(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return 'none';
  let extra = '';
  for (const key of Object.keys(usage)) {
    if (key === 'input' || key === 'output' || key === 'cached' || key === 'cost' || key === 'officialCost' || key === 'billing') continue;
    extra += `;${key}=${JSON.stringify(usage[key])}`;
  }
  return `${usage.input ?? ''},${usage.output ?? ''},${usage.cached ?? ''},${usage.cost ?? ''}${extra}`;
}

function buildRunStamp(run, isNoModelAgent, homeDir, dirs) {
  const dirPart = dirs.length
    ? (dirs.length === 1 ? String(dirs[0].number) : [...dirs].map(d => d.number).sort((a, b) => a - b).join(','))
    : '';
  return `${homeDir || ''}|${isNoModelAgent ? 1 : 0}|${run.state ?? ''}|${run.attempts ?? ''}|${run.agent ?? ''}|${run.claimedAt ?? ''}|${run.finishedAt ?? ''}|${run.usageNoModel ? 1 : 0}|${rawUsageStamp(run.usage)}|${dirPart}`;
}

function attemptFileStamp(dirs) {
  if (!dirs.length) return '';
  const ordered = dirs.length === 1 ? dirs : [...dirs].sort((a, b) => a.number - b.number);
  const parts = [];
  for (const { number, dir } of ordered) {
    let names;
    try {
      names = readdirSync(dir).sort();
    } catch {
      parts.push(`${number}:err`);
      continue;
    }
    const files = [];
    for (const name of names) {
      if (name !== 'billing-snapshot.json' && name !== 'billing-snapshot-invalid' && !/^stdout-\d+\.log$/.test(name)) continue;
      try {
        const st = statSync(path.join(dir, name));
        files.push(`${name}:${st.size}:${st.mtimeMs}`);
      } catch {
        files.push(`${name}:missing`);
      }
    }
    parts.push(`${number}[${files.join(',')}]`);
  }
  return parts.join('|');
}

function applyProjectedFields(run, entry) {
  const next = { ...run };
  if (entry.usageNoModel) next.usageNoModel = true;
  if (entry.hasUsage) next.usage = entry.usage;
  else delete next.usage;
  return next;
}

// shortcut: 终态计费投影缓存按运行目录保留最近 30000 条并每轮仅抽检首页 64 + 滚动 16 条日志签名，单日超 3 万轮时升级为分段索引
function projectRunsWithCache({
  config,
  root,
  homeDir = process.env.HOME,
  noModelAgents,
  index,
  runs,
  verifyKeys = null,
  rollingLimit = 0,
  scanId = 0,
  referenceNowMs = Date.now(),
}) {
  const list = Array.isArray(runs) ? runs : [];
  if (!list.length) return [];
  const effectiveNoModel = expandNoModelAgentsForRuns(list, noModelAgents);
  const store = getProjectionStore(config);
  if (!store) return attachOfficialCostToRuns({ root, homeDir, noModelAgents: effectiveNoModel, index, runs: list });

  const verifySet = new Set(verifyKeys || []);
  if (rollingLimit > 0 && root) {
    let added = 0;
    const len = list.length;
    const start = store.cursor % len;
    for (let step = 0; step < len && added < rollingLimit; step += 1) {
      const candidate = list[(start + step) % len];
      const key = candidate && !isRunActive(candidate) ? hubRunSettlementKey(candidate) : null;
      if (key && !verifySet.has(key)) {
        verifySet.add(key);
        added += 1;
      }
    }
    store.cursor = (start + rollingLimit) % len;
  }

  const wallNowMs = Date.now();
  const out = new Array(list.length);
  const misses = [];
  for (let i = 0; i < list.length; i += 1) {
    const run = list[i];
    if (!run || typeof run !== 'object' || isRunActive(run)) {
      misses.push({ index: i, run, cacheKey: null, rStamp: null, dirs: [], fStamp: undefined });
      continue;
    }
    const cacheKey = hubRunSettlementKey(run);
    if (!cacheKey) {
      misses.push({ index: i, run, cacheKey: null, rStamp: null, dirs: [], fStamp: undefined });
      continue;
    }
    const dirs = root ? (index.get(Number(run.id)) || []) : [];
    const rStamp = buildRunStamp(run, effectiveNoModel.has(cleaned(run.agent)), homeDir, dirs);
    const cached = store.entries.get(cacheKey);
    if (!cached || cached.runStamp !== rStamp) {
      misses.push({ index: i, run, cacheKey, rStamp, dirs, fStamp: undefined });
      continue;
    }
    if (cached.usage?.billing?.unavailable > 0) {
      const finishedMs = Date.parse(run.finishedAt || run.createdAt || '');
      if (Number.isFinite(finishedMs)
        && referenceNowMs - finishedMs >= 0
        && referenceNowMs - finishedMs < UNAVAILABLE_RECHECK_WINDOW_MS
        && wallNowMs - cached.computedWallAt >= UNAVAILABLE_RECHECK_INTERVAL_MS) {
        misses.push({ index: i, run, cacheKey, rStamp, dirs, fStamp: undefined });
        continue;
      }
    }
    if (root && dirs.length > 0 && cached.verifiedScanId !== scanId && verifySet.has(cacheKey)) {
      const fStamp = attemptFileStamp(dirs);
      if (fStamp !== cached.fileStamp) {
        misses.push({ index: i, run, cacheKey, rStamp, dirs, fStamp });
        continue;
      }
      cached.verifiedScanId = scanId;
    }
    out[i] = applyProjectedFields(run, cached);
  }

  if (misses.length > 0) {
    const projectedMisses = attachOfficialCostToRuns({
      root,
      homeDir,
      noModelAgents: effectiveNoModel,
      index,
      runs: misses.map(item => item.run),
    });
    for (let k = 0; k < misses.length; k += 1) {
      const item = misses[k];
      const projected = projectedMisses[k];
      out[item.index] = projected;
      if (!item.cacheKey) continue;
      const fileStamp = item.fStamp !== undefined
        ? item.fStamp
        : (root && item.dirs.length > 0 ? attemptFileStamp(item.dirs) : '');
      if (store.entries.has(item.cacheKey)) store.entries.delete(item.cacheKey);
      store.entries.set(item.cacheKey, {
        runStamp: item.rStamp,
        fileStamp,
        verifiedScanId: scanId,
        computedWallAt: wallNowMs,
        hasUsage: Boolean(projected && Object.hasOwn(projected, 'usage')),
        usage: projected?.usage,
        usageNoModel: Boolean(projected?.usageNoModel),
      });
      if (store.entries.size > SETTLED_PROJECTION_MAX) {
        store.entries.delete(store.entries.keys().next().value);
      }
    }
  }
  return out;
}

function blankSettlementLedger(dayKey, activeIds = []) {
  return {
    version: SETTLEMENT_VERSION,
    dayKey,
    runs: {},
    activeIds,
    coveredUpToId: null,
    backfillCursor: null,
    complete: false,
  };
}

function settlementPath(root, timeZone = DEFAULT_USAGE_TIMEZONE) {
  return path.join(root, timeZone === DEFAULT_USAGE_TIMEZONE ? SETTLEMENT_FILE : `usage-settlement-${encodeURIComponent(timeZone)}.json`);
}

function readSettlementLedger(config, dayKey, timeZone = DEFAULT_USAGE_TIMEZONE) {
  if (!config?.root) {
    const mem = memoryLedgers.get(config)?.get(timeZone);
    if (!mem) return blankSettlementLedger(dayKey);
    if (mem.dayKey !== dayKey) {
      return blankSettlementLedger(dayKey, Array.isArray(mem.activeIds) ? mem.activeIds.filter(Number.isInteger).slice(-CARRIED_ACTIVE_MAX) : []);
    }
    return { ...mem, runs: { ...mem.runs }, activeIds: [...mem.activeIds] };
  }
  const file = settlementPath(config.root, timeZone);
  try {
    const stat = statSync(file, { bigint: true });
    const hit = diskLedgerCache.get(file);
    let data;
    if (hit && hit.ino === stat.ino && hit.mtimeNs === stat.mtimeNs && hit.ctimeNs === stat.ctimeNs && hit.size === stat.size) {
      data = hit.data;
    } else {
      data = JSON.parse(readFileSync(file, 'utf8'));
      diskLedgerCache.set(file, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, data });
      if (diskLedgerCache.size > 32) diskLedgerCache.delete(diskLedgerCache.keys().next().value);
    }
    if (!data || typeof data !== 'object') return blankSettlementLedger(dayKey);
    const activeIds = Array.isArray(data.activeIds) ? data.activeIds.filter(Number.isInteger) : [];
    if (data.version !== SETTLEMENT_VERSION || typeof data.runs !== 'object') {
      return blankSettlementLedger(dayKey, activeIds.slice(-CARRIED_ACTIVE_MAX));
    }
    if (data.dayKey !== dayKey) {
      return blankSettlementLedger(dayKey, activeIds.slice(-CARRIED_ACTIVE_MAX));
    }
    const complete = data.complete === true;
    const backfillCursor = !complete && Number.isInteger(data.backfillCursor) && data.backfillCursor > 0
      ? data.backfillCursor
      : null;
    return {
      version: SETTLEMENT_VERSION,
      dayKey,
      runs: { ...data.runs },
      activeIds,
      coveredUpToId: Number.isInteger(data.coveredUpToId) ? data.coveredUpToId : null,
      backfillCursor,
      complete,
    };
  } catch {
    return blankSettlementLedger(dayKey);
  }
}

async function persistSettlementLedger(config, ledger, timeZone = DEFAULT_USAGE_TIMEZONE) {
  if (!config?.root) {
    if (config && typeof config === 'object') {
      const ledgers = memoryLedgers.get(config) || new Map();
      ledgers.set(timeZone, ledger);
      memoryLedgers.set(config, ledgers);
    }
    return;
  }
  const file = settlementPath(config.root, timeZone);
  const payload = { ...ledger, runs: { ...ledger.runs }, activeIds: [...ledger.activeIds], version: SETTLEMENT_VERSION, updatedAt: new Date().toISOString() };
  const serialized = JSON.stringify(payload);
  const write = () => {
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      writeFileSync(tmp, serialized);
      renameSync(tmp, file);
      try {
        const stat = statSync(file, { bigint: true });
        diskLedgerCache.set(file, { ino: stat.ino, mtimeNs: stat.mtimeNs, ctimeNs: stat.ctimeNs, size: stat.size, data: payload });
      } catch {
        diskLedgerCache.delete(file);
      }
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* tmp 未创建 */ }
      throw error;
    }
  };
  try {
    await withStateLockAsync(config, async () => { write(); });
  } catch (error) {
    if (!(error instanceof DetourError)) throw error;
  }
}

// 每个数据目录只开一次只读库连接；测试可经 config.usageRuns 注入。
const EMPTY_LOCAL_READER = Object.assign(async () => [], { byIds: async () => [], idBefore: async () => 0 });
const settlementReaders = new Map();
const missingDbLogged = new Set();
function settlementRunsReader(config) {
  if (typeof config?.usageRuns === 'function') return config.usageRuns;
  if (!config?.root) return EMPTY_LOCAL_READER; // 无数据目录就没有本地库，只能用中台首页
  const key = path.resolve(config?.root || '');
  if (!settlementReaders.has(key)) {
    // hub.db 尚未生成（临时目录或中台未启动）按无本地库回退首页结算；不缓存该状态，库生成后自动接入。
    if (!existsSync(path.join(key, 'hub.db'))) {
      if (!missingDbLogged.has(key)) {
        missingDbLogged.add(key);
        console.info('[usage-settlement] 数据目录无本地中台库 hub.db，今日结算按中台首页计算');
      }
      return EMPTY_LOCAL_READER;
    }
    settlementReaders.set(key, createUsageRunsReader(key));
  }
  return settlementReaders.get(key);
}

export function releaseSettlementReaders(root) {
  if (!root || typeof root !== 'string') return false;
  const key = path.resolve(root);
  settlementReaders.delete(key);
  missingDbLogged.delete(key);
  return closeSharedHubDb(key);
}
async function localStartId(readRuns, nowMs) {
  return typeof readRuns.idBefore === 'function' ? readRuns.idBefore(new Date(nowMs - LOCAL_LOOKBACK_MS).toISOString()) : 0;
}

export function projectUsageRuns({ config, front, today, noModelAgents = null, referenceNowMs }) {
  const index = cachedAttemptIndex(config?.root);
  const effectiveNoModel = resolveEffectiveNoModelAgents(config, noModelAgents);
  const scanId = nextScanSeq++;
  const verifyKeys = new Set();
  for (const run of front) {
    if (verifyKeys.size >= FRONT_FILE_VERIFY_LIMIT) break;
    if (!run || isRunActive(run)) continue;
    const key = hubRunSettlementKey(run);
    if (key) verifyKeys.add(key);
  }
  const context = { config, root: config?.root, noModelAgents: effectiveNoModel, index, verifyKeys, scanId, referenceNowMs };
  const frontRuns = backfillRunsFromLedger(projectRunsWithCache({
    ...context,
    runs: attachActualModels({ root: config?.root, runs: front }),
  }), config?.root);
  const todayRuns = today === null ? [] : dedupeHubRuns(backfillRunsFromLedger(projectRunsWithCache({
    ...context,
    runs: today,
    rollingLimit: ROLLING_FILE_VERIFY_LIMIT,
  }), config?.root)).filter(isSettledUsageRun);
  return { frontRuns, todayRuns };
}

export function projectChainBilling({ config, runs, reconcile, noModelAgents, index = cachedAttemptIndex(config?.root) }) {
  const root = config?.root;
  if (!reconcile) return attachOfficialCostToRuns({ root, runs, noModelAgents, index });
  return reconcile.map(({ id, billing, attempts, agent }) => {
    if (!Object.keys(billing).length && !hasBillingSnapshot(index, id)) return null;
    if (!index.has(id) && !billing.priced && !billing.subscription && !billing.unavailable) return null;
    return runBilling({ root, runId: id, index, attempts, agent });
  });
}

export async function settleTodayHubRuns({ config, frontState = null, now = null, timeZone = null, noModelAgents = null } = {}) {
  const referenceNow = now instanceof Date ? now : (typeof config?.usageNow === 'function' ? config.usageNow() : new Date());
  const tz = resolveUsageTimeZone(timeZone || config?.timeZone || config?.timezone);
  const dayKey = settlementDayKey(referenceNow, tz);
  const effectiveNoModel = resolveEffectiveNoModelAgents(config, noModelAgents);

  if (!frontState && config && typeof config === 'object') {
    const shared = inFlightSettlement.get(config)?.get(tz);
    if (shared && shared.dayKey === dayKey) return shared.promise;
  }

  const runScan = async () => {
    const state = frontState || await hubRequest(config, '/v1/state');
    const ledger = readSettlementLedger(config, dayKey, tz);
    let dirty = false;

    const absorbRawPage = runs => {
      for (const run of Array.isArray(runs) ? runs : []) {
        const id = Number(run?.id);
        if (!Number.isInteger(id)) continue;
        if (isRunActive(run) || settlementDayKey(run.finishedAt || run.createdAt, tz) !== dayKey) continue;
        const compact = compactHubRun(run);
        const settleKey = hubRunSettlementKey(run) || String(id);
        const prev = ledger.runs[settleKey] ?? ledger.runs[id];
        const chosen = preferHubRun(prev, compact);
        if (JSON.stringify(prev) !== JSON.stringify(chosen) || !(settleKey in ledger.runs)) {
          if (id in ledger.runs && settleKey !== String(id)) delete ledger.runs[id];
          ledger.runs[settleKey] = chosen;
          dirty = true;
        }
      }
    };

    absorbRawPage(state?.runs);
    const currentActive = new Set();
    for (const run of Array.isArray(state?.runs) ? state.runs : []) {
      const id = Number(run?.id);
      if (Number.isInteger(id) && isRunActive(run)) currentActive.add(id);
    }

    // 补账改读本地中台库（hub.db 只读，按轮次编号水位增量），不再翻 /v1/state?before= 历史页：
    // 单次翻页 5–60 秒，曾把单线程中台压到超时。首页仍是权威，已在首页或已入册的轮次不重复入账。
    const frontIds = new Set();
    for (const run of Array.isArray(state?.runs) ? state.runs : []) {
      const id = Number(run?.id);
      if (Number.isInteger(id)) frontIds.add(id);
    }
    const storedIds = new Set(Object.values(ledger.runs).map(run => Number(run?.id)).filter(Number.isInteger));
    const localActive = new Set();
    let hasLocalUsageRuns = false;
    let fetchFailed = false;
    try {
      const readRuns = settlementRunsReader(config);
      hasLocalUsageRuns = readRuns !== EMPTY_LOCAL_READER;
      let after = ledger.complete && Number.isInteger(ledger.coveredUpToId)
        ? ledger.coveredUpToId
        : await localStartId(readRuns, referenceNow.getTime());
      let batches = 0;
      let exhausted = false;
      while (batches < LOCAL_MAX_BATCHES) {
        const rows = await readRuns(after, LOCAL_BATCH);
        batches += 1;
        if (!rows.length) { exhausted = true; break; }
        const fresh = rows.filter(run => !frontIds.has(run.id) && !storedIds.has(run.id));
        absorbRawPage(fresh);
        for (const run of fresh) if (isRunActive(run)) localActive.add(run.id);
        after = Math.max(after, ...rows.map(run => run.id));
        if (rows.length < LOCAL_BATCH) { exhausted = true; break; }
      }
      // 上一轮在途、本轮已不在首页的轮次：按编号回读本地库核实是否已结束；库里查不到即不再追踪。
      const dropped = ledger.activeIds
        .filter(id => !frontIds.has(id) && !storedIds.has(id) && !localActive.has(id))
        .slice(0, LOCAL_BATCH);
      if (dropped.length) {
        const found = await readRuns.byIds(dropped);
        absorbRawPage(found);
        for (const run of found) if (isRunActive(run)) localActive.add(run.id);
      }
      if (ledger.coveredUpToId !== after || ledger.complete !== exhausted || ledger.backfillCursor !== null) {
        ledger.coveredUpToId = after;
        ledger.complete = exhausted;
        ledger.backfillCursor = null;
        dirty = true;
      }
    } catch (error) {
      fetchFailed = true;
      console.error(`[usage-settlement] 本地中台库读取失败，今日结算标为未对账：${error.message}`);
    }

    const nextActiveList = [...new Set([...currentActive, ...localActive, ...(fetchFailed ? ledger.activeIds : [])])].sort((a, b) => a - b);
    if (JSON.stringify(ledger.activeIds) !== JSON.stringify(nextActiveList)) {
      ledger.activeIds = nextActiveList;
      dirty = true;
    }
    // shortcut: 单日结算台账上限保留最近 20000 条终态轮次，单日超过 2 万轮时升级为分段游标汇总
    const ledgerKeys = Object.keys(ledger.runs);
    if (ledgerKeys.length > 20000) {
      ledgerKeys.sort((a, b) => (Number(ledger.runs[a]?.id) || 0) - (Number(ledger.runs[b]?.id) || 0));
      for (const dropKey of ledgerKeys.slice(0, ledgerKeys.length - 20000)) delete ledger.runs[dropKey];
      dirty = true;
    }
    if (dirty) await persistSettlementLedger(config, ledger, tz);

    const incomplete = fetchFailed;
    const backfillPending = incomplete || !ledger.complete;
    const front = Array.isArray(state?.runs) ? state.runs : [];
    const today = incomplete ? null : dedupeHubRuns([...Object.values(ledger.runs), ...front])
      .filter(run => !isRunActive(run) && settlementDayKey(run.finishedAt || run.createdAt, tz) === dayKey);
    const input = { front, today, noModelAgents: effectiveNoModel, referenceNowMs: referenceNow.getTime() };
    const projection = config?.usageProjector
      ? await config.usageProjector.project(input)
      : projectUsageRuns({ ...input, config });
    const directSessionTurns = incomplete ? [] : await collectTodayDirectSessionTurns({ config, dayKey, tz });
    const directSessionDoneToday = directSessionTurns.filter(turn => ['done', 'nothing'].includes(turn?.state)).length;
    const mergedTodayRuns = incomplete ? [] : dedupeHubRuns([...projection.todayRuns, ...directSessionTurns]);
    let maxKnownRunId = Number.isInteger(ledger.coveredUpToId) ? ledger.coveredUpToId : 0;
    for (const run of front) {
      const id = Number(run?.id);
      if (Number.isInteger(id) && id > maxKnownRunId) maxKnownRunId = id;
    }
    for (const run of Object.values(ledger.runs)) {
      const id = Number(run?.id);
      if (Number.isInteger(id) && id > maxKnownRunId) maxKnownRunId = id;
    }
    const syntheticTotalsOnly = (
      (!hasLocalUsageRuns && Boolean(state?.hasMore))
      || (Number.isInteger(state?.totals?.doneToday) && state.totals.doneToday > maxKnownRunId)
    );
    const todayCompletionRuns = today === null || syntheticTotalsOnly
      ? null
      : dedupeHubRuns([...today, ...directSessionTurns]);
    const doneToday = todayCompletionRuns === null
      ? null
      : todayCompletionRuns.filter(run => ['done', 'nothing'].includes(run?.state)).length;
    return {
      state,
      frontRuns: projection.frontRuns,
      todayRuns: mergedTodayRuns,
      doneToday,
      directSessionDoneToday,
      todayCompletionRuns,
      incomplete,
      backfillPending,
      now: referenceNow,
      timeZone: tz,
    };
  };

  if (!frontState && config && typeof config === 'object') {
    const entry = { dayKey, promise: null };
    entry.promise = runScan().finally(() => {
      if (inFlightSettlement.get(config)?.get(tz) === entry) inFlightSettlement.get(config).delete(tz);
    });
    const active = inFlightSettlement.get(config) || new Map();
    active.set(tz, entry);
    inFlightSettlement.set(config, active);
    return entry.promise;
  }
  return runScan();
}

// 快照每轮预计算入口：复用已读到的中台首页 state 结算今日用量并汇总 spending，避免 /api/state 按请求重复计算。
export async function computeTodayOverview({ config, state, now = null, timeZone = null, noModelAgents = null } = {}) {
  const effectiveNoModel = resolveEffectiveNoModelAgents(config, noModelAgents);
  const settled = await settleTodayHubRuns({ config, frontState: state, now, timeZone, noModelAgents: effectiveNoModel });
  const spending = summarizeTodaySpending(state, settled.todayRuns, {
    incomplete: settled.incomplete,
    backfillPending: settled.backfillPending,
    noModelAgents: effectiveNoModel,
  });
  return { ...settled, spending };
}

export function summarizeTodaySpending(state, todayRuns = [], { incomplete = false, backfillPending = false, noModelAgents = null } = {}) {
  if (incomplete) {
    return {
      ...(state?.spending || {}),
      today: { rounds: 0, tokens: 0, cost: null, missingCost: 0, backfillPending: true, incomplete: true },
    };
  }
  const settled = dedupeHubRuns(todayRuns);
  let rounds = 0;
  let modelRounds = 0;
  let input = 0;
  let output = 0;
  let cost = null;
  let missingCost = 0;
  let officialCost = 0;
  let officialCostRounds = 0;
  const summary = {};

  for (const run of settled) {
    rounds += 1;
    const usage = run?.usage;
    const isNoModel = Boolean(run?.usageNoModel)
      || (isNoModelAgentId(run?.agent, { noModelAgents }) && !hasMeasuredUsage(usage) && !usage?.billing);
    if (!isNoModel) modelRounds += 1;
    if (!isNoModel || hasMeasuredUsage(usage)) addBilling(summary, usage?.billing);
    if (isNum(usage?.input)) input += usage.input;
    if (isNum(usage?.output)) output += usage.output;
    if (isNum(usage?.cost)) cost = (cost ?? 0) + usage.cost;
    if (isNum(usage?.officialCost?.amount)) {
      officialCost += usage.officialCost.amount;
      officialCostRounds += 1;
    }
    const counts = usage?.billing;
    const exempt = isNoModel || Boolean(counts?.subscription && !counts.unknown && !counts.unavailable && !counts.priced);
    if (!exempt && !isNum(usage?.cost) && !isNum(usage?.officialCost?.amount)) missingCost += 1;
  }

  const hubToday = state?.spending?.today;
  const rawStateRuns = Array.isArray(state?.runs) ? state.runs : [];
  const stateHasModelRuns = rawStateRuns.some(run => run && !run.usageNoModel && !isNoModelAgentId(run.agent, { noModelAgents }));
  // 兼容仅预置静态 spending.today 且无任何模型轮次的合成测试快照（如空 runs 单测或全 command 假快照）。
  if (!backfillPending && modelRounds === 0 && !summary.billing && !stateHasModelRuns) {
    if (rawStateRuns.length === 0 && rounds === 0) return state?.spending;
    if (isNum(hubToday?.rounds) && hubToday.rounds > rounds) return state.spending;
  }

  const {
    billing: _oldBilling,
    officialCost: _oldOfficial,
    officialCostRounds: _oldOfficialRounds,
    backfillPending: _oldBackfill,
    incomplete: _oldIncomplete,
    ...restToday
  } = hubToday && typeof hubToday === 'object' ? hubToday : {};
  return {
    ...(state?.spending || {}),
    today: {
      ...restToday,
      rounds,
      input,
      output,
      tokens: input + output,
      cost,
      missingCost,
      ...(backfillPending ? { backfillPending: true } : {}),
      ...(summary.billing ? { billing: summary.billing } : {}),
      ...(officialCostRounds > 0 ? { officialCost, officialCostRounds } : {}),
    },
  };
}
