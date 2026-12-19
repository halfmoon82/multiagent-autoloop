// 全页去重结算源（R6 · Spec §3.2）：统一为 /api/state、/api/project-usage、/api/dag-runs/:id 与 /api/archive
// 提供跨页同日归集、失败/取消已生用量入账、按 hubRunId 全局去重及规范化项目根路径建账。
import { readdirSync, readFileSync, renameSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { hubRequest } from './hub.mjs';
import { withStateLockAsync, DetourError } from './detour.mjs';
import { addBilling } from '../mobile/src/core/billing.mjs';
import { attemptIndex, attachOfficialCostToRuns, hasBillingSnapshot, runBilling } from './official-cost.mjs';
import { attachActualModels } from './run-model.mjs';

export const DEFAULT_USAGE_TIMEZONE = 'Asia/Shanghai';
export const SETTLEMENT_FILE = 'usage-settlement.json';
const SETTLEMENT_VERSION = 2;
const DEFAULT_MAX_PAGES = 100;
const CARRIED_ACTIVE_MAX = 50;

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const cleaned = value => String(value ?? '').trim();
const pathLike = value => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.includes('/') || value.includes('\\');
const realOf = dir => { try { return realpathSync.native(dir); } catch { return dir; } };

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
  const store = getProjectionStore(config);
  if (!store) return attachOfficialCostToRuns({ root, homeDir, noModelAgents, index, runs: list });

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
    const rStamp = buildRunStamp(run, Boolean(noModelAgents?.has(run.agent)), homeDir, dirs);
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
      noModelAgents,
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

function settlementPath(root) {
  return path.join(root, SETTLEMENT_FILE);
}

function readSettlementLedger(config, dayKey) {
  if (!config?.root) {
    const mem = memoryLedgers.get(config);
    if (!mem) return blankSettlementLedger(dayKey);
    if (mem.dayKey !== dayKey) {
      return blankSettlementLedger(dayKey, Array.isArray(mem.activeIds) ? mem.activeIds.filter(Number.isInteger).slice(-CARRIED_ACTIVE_MAX) : []);
    }
    return { ...mem, runs: { ...mem.runs }, activeIds: [...mem.activeIds] };
  }
  const file = settlementPath(config.root);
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

async function persistSettlementLedger(config, ledger) {
  if (!config?.root) {
    if (config && typeof config === 'object') memoryLedgers.set(config, ledger);
    return;
  }
  const file = settlementPath(config.root);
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

const nextCursor = state => (Number.isSafeInteger(state?.nextBefore) && state.nextBefore > 0 ? state.nextBefore : null);
function numEnv(name, fallback) {
  const raw = Number(process.env[name]);
  return Number.isSafeInteger(raw) && raw > 0 ? raw : fallback;
}

export function projectUsageRuns({ config, front, today, noModelAgents, referenceNowMs }) {
  const index = cachedAttemptIndex(config?.root);
  const scanId = nextScanSeq++;
  const verifyKeys = new Set();
  for (const run of front) {
    if (verifyKeys.size >= FRONT_FILE_VERIFY_LIMIT) break;
    if (!run || isRunActive(run)) continue;
    const key = hubRunSettlementKey(run);
    if (key) verifyKeys.add(key);
  }
  const context = { config, root: config?.root, noModelAgents, index, verifyKeys, scanId, referenceNowMs };
  const frontRuns = projectRunsWithCache({
    ...context,
    runs: attachActualModels({ root: config?.root, runs: front }),
  });
  const todayRuns = today === null ? [] : dedupeHubRuns(projectRunsWithCache({
    ...context,
    runs: today,
    rollingLimit: ROLLING_FILE_VERIFY_LIMIT,
  })).filter(isSettledUsageRun);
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

export async function settleTodayHubRuns({ config, frontState = null, now = null, timeZone = null, noModelAgents = new Set() } = {}) {
  const referenceNow = now instanceof Date ? now : (typeof config?.usageNow === 'function' ? config.usageNow() : new Date());
  const tz = resolveUsageTimeZone(timeZone || config?.timeZone || config?.timezone);
  const dayKey = settlementDayKey(referenceNow, tz);

  if (!frontState && config && typeof config === 'object') {
    const shared = inFlightSettlement.get(config);
    if (shared && shared.dayKey === dayKey) return shared.promise;
  }

  const runScan = async () => {
    const state = frontState || await hubRequest(config, '/v1/state');
    const ledger = readSettlementLedger(config, dayKey);
    const seenIdsInScan = new Set();
    let dirty = false;

    const absorbRawPage = runs => {
      let pageMin = Infinity;
      let pageMax = -Infinity;
      let validCount = 0;
      let allBeforeToday = true;
      for (const run of Array.isArray(runs) ? runs : []) {
        const id = Number(run?.id);
        if (!Number.isInteger(id)) continue;
        validCount += 1;
        seenIdsInScan.add(id);
        pageMin = Math.min(pageMin, id);
        pageMax = Math.max(pageMax, id);
        const active = isRunActive(run);
        const settledDay = settlementDayKey(run.finishedAt || run.createdAt, tz);
        if (active || !settledDay || settledDay >= dayKey) {
          allBeforeToday = false;
        }
        if (!active && settledDay === dayKey) {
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
      }
      return { pageMin, pageMax, validCount, allBeforeToday: validCount > 0 && allBeforeToday };
    };

    const frontMeta = absorbRawPage(state?.runs);
    const frontMax = Number.isFinite(frontMeta.pageMax) ? frontMeta.pageMax : 0;
    const currentActive = new Set();
    for (const run of Array.isArray(state?.runs) ? state.runs : []) {
      const id = Number(run?.id);
      if (Number.isInteger(id) && isRunActive(run)) currentActive.add(id);
    }

    const firstNext = nextCursor(state);
    // 首页会把更早的在途轮次（如 #50）一并置顶，导致 frontMeta.pageMin 低于真实连续分页边界 firstNext。
    const frontContiguousMin = firstNext ?? frontMeta.pageMin;
    let fetchFailed = false;
    let topGapOpen = false;
    let unprobedDropped = new Set();

    if (firstNext === null) {
      const nextCovered = Math.max(ledger.coveredUpToId ?? 0, frontMax);
      if (!ledger.complete || ledger.coveredUpToId !== nextCovered || ledger.backfillCursor !== null) {
        ledger.complete = true;
        ledger.coveredUpToId = nextCovered;
        ledger.backfillCursor = null;
        dirty = true;
      }
    } else {
      const maxPages = numEnv('USAGE_SETTLEMENT_MAX_PAGES', DEFAULT_MAX_PAGES);
      let pages = 0;
      if (!Number.isInteger(ledger.coveredUpToId)) {
        ledger.coveredUpToId = frontMax;
        ledger.backfillCursor = firstNext;
        ledger.complete = false;
        dirty = true;
      }

      topGapOpen = firstNext > ledger.coveredUpToId + 1;
      if (!topGapOpen) {
        const nextTop = Math.max(ledger.coveredUpToId, frontMax);
        if (nextTop !== ledger.coveredUpToId) {
          ledger.coveredUpToId = nextTop;
          dirty = true;
        }
      } else {
        let cursor = firstNext;
        let gapPages = 0;
        while (pages < maxPages && cursor != null && topGapOpen) {
          let pageState;
          try {
            pageState = await hubRequest(config, `/v1/state?before=${cursor}`, { cacheMs: 0 });
          } catch {
            fetchFailed = true;
            break;
          }
          pages += 1;
          gapPages += 1;
          const meta = absorbRawPage(pageState?.runs);
          const next = nextCursor(pageState);
          // Hub 已把在途轮次置顶首页：翻到整页均已终态且完结日早于今日即可安全收口。
          if (next === null || meta.allBeforeToday) {
            topGapOpen = false;
            ledger.coveredUpToId = Math.max(ledger.coveredUpToId, frontMax);
            ledger.complete = true;
            ledger.backfillCursor = null;
            dirty = true;
            break;
          }
          const pageBottom = next ?? meta.pageMin;
          if (Number.isFinite(pageBottom) && pageBottom <= ledger.coveredUpToId + 1) {
            topGapOpen = false;
            ledger.coveredUpToId = Math.max(ledger.coveredUpToId, frontMax);
            dirty = true;
            break;
          }
          cursor = next;
        }
        if (topGapOpen && !fetchFailed && gapPages > 0 && cursor != null) {
          topGapOpen = false;
          ledger.coveredUpToId = Math.max(ledger.coveredUpToId, frontMax);
          ledger.backfillCursor = cursor;
          ledger.complete = false;
          dirty = true;
        }
      }

      // 阶段二：尚未翻到昨日边界时从 backfillCursor 断点续翻，避免每轮从首页重扫造成活锁。
      if (!ledger.complete && !topGapOpen && !fetchFailed) {
        let cursor = ledger.backfillCursor ?? firstNext;
        while (pages < maxPages && cursor != null) {
          let pageState;
          try {
            pageState = await hubRequest(config, `/v1/state?before=${cursor}`, { cacheMs: 0 });
          } catch {
            fetchFailed = true;
            break;
          }
          pages += 1;
          const meta = absorbRawPage(pageState?.runs);
          const next = nextCursor(pageState);
          if (next === null || meta.allBeforeToday) {
            ledger.complete = true;
            ledger.backfillCursor = null;
            dirty = true;
            break;
          }
          cursor = next;
          if (ledger.backfillCursor !== cursor) {
            ledger.backfillCursor = cursor;
            dirty = true;
          }
        }
      }

      // 上一轮（含跨零点继承）在途、本轮已不在首页的深处轮次：定向探针核实是否于今日完结；探针未成功前保留在册防丢账。
      const storedIds = new Set(Object.values(ledger.runs).map(run => Number(run?.id)).filter(Number.isInteger));
      const dropped = ledger.activeIds
        .filter(id => !currentActive.has(id) && !seenIdsInScan.has(id) && !storedIds.has(id) && (!Number.isFinite(frontContiguousMin) || id < frontContiguousMin))
        .sort((a, b) => a - b);
      unprobedDropped = new Set(dropped);
      if (!fetchFailed) {
        for (const id of dropped) {
          if (pages >= maxPages) break;
          try {
            const probed = await hubRequest(config, `/v1/state?before=${id + 1}`, { cacheMs: 0 });
            pages += 1;
            absorbRawPage(probed?.runs);
            unprobedDropped.delete(id);
          } catch {
            fetchFailed = true;
            break;
          }
        }
      }
    }

    const nextActiveList = [...new Set([...currentActive, ...unprobedDropped])].sort((a, b) => a - b);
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
    if (dirty) await persistSettlementLedger(config, ledger);

    const incomplete = fetchFailed;
    const backfillPending = incomplete || topGapOpen || !ledger.complete || unprobedDropped.size > 0;
    const front = Array.isArray(state?.runs) ? state.runs : [];
    const today = incomplete ? null : dedupeHubRuns([...Object.values(ledger.runs), ...front])
      .filter(run => !isRunActive(run) && settlementDayKey(run.finishedAt || run.createdAt, tz) === dayKey);
    const input = { front, today, noModelAgents, referenceNowMs: referenceNow.getTime() };
    const projection = config?.usageProjector
      ? await config.usageProjector.project(input)
      : projectUsageRuns({ ...input, config });
    return { state, ...projection, incomplete, backfillPending, now: referenceNow, timeZone: tz };
  };

  if (!frontState && config && typeof config === 'object') {
    const entry = { dayKey, promise: null };
    entry.promise = runScan().finally(() => {
      if (inFlightSettlement.get(config) === entry) inFlightSettlement.delete(config);
    });
    inFlightSettlement.set(config, entry);
    return entry.promise;
  }
  return runScan();
}

// 快照每轮预计算入口：复用已读到的中台首页 state 结算今日用量并汇总 spending，避免 /api/state 按请求重复计算。
export async function computeTodayOverview({ config, state, now = null, timeZone = null, noModelAgents = new Set() } = {}) {
  const settled = await settleTodayHubRuns({ config, frontState: state, now, timeZone, noModelAgents });
  const spending = summarizeTodaySpending(state, settled.todayRuns, {
    incomplete: settled.incomplete,
    backfillPending: settled.backfillPending,
    noModelAgents,
  });
  return { ...settled, spending };
}

export function summarizeTodaySpending(state, todayRuns = [], { incomplete = false, backfillPending = false, noModelAgents = new Set() } = {}) {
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
    if (!run?.usageNoModel) modelRounds += 1;
    const usage = run?.usage;
    addBilling(summary, usage?.billing);
    if (isNum(usage?.input)) input += usage.input;
    if (isNum(usage?.output)) output += usage.output;
    if (isNum(usage?.cost)) cost = (cost ?? 0) + usage.cost;
    if (isNum(usage?.officialCost?.amount)) {
      officialCost += usage.officialCost.amount;
      officialCostRounds += 1;
    }
    const counts = usage?.billing;
    const exempt = Boolean(run?.usageNoModel) || Boolean(counts?.subscription && !counts.unknown && !counts.unavailable && !counts.priced);
    if (!exempt && !isNum(usage?.cost) && !isNum(usage?.officialCost?.amount)) missingCost += 1;
  }

  const hubToday = state?.spending?.today;
  const rawStateRuns = Array.isArray(state?.runs) ? state.runs : [];
  const stateHasModelRuns = rawStateRuns.some(run => run && !run.usageNoModel && !noModelAgents.has(run.agent));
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
