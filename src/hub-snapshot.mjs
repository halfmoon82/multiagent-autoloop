// 中台 30 秒单读者快照：唯一周期读取 /v1/state，写内存 + 原子磁盘快照（0600）。
// 复用 hub.mjs 的 1s 共享缓存与写代际；慢读在途不叠加，失败指数退避并保留上一份成功快照。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getHubWriteGeneration, hubRequest } from './hub.mjs';

const DEFAULT_INTERVAL_MS = 30_000;
const DEFAULT_MAX_AGE_MS = 300_000;
const STALE_AFTER_ERROR_MS = 120_000;
const STALE_MAX_AGE_MS = 300_000;
const READS_WINDOW_MS = 600_000;
const SUMMARY_PLUGIN_PATH = '/v1/plugins/summary';
const SUMMARY_VERSION = 1;
const SUMMARY_ARRAY_FIELDS = [
  'rules', 'agents', 'channels', 'sources', 'activeRuns', 'recentRuns',
  'cards', 'recentCards', 'timers', 'pauses', 'skipped', 'elsewhere', 'blocked', 'unrouted',
];
const validSummaryRun = run => Boolean(
  run && Number.isSafeInteger(run.id) && run.id > 0 && typeof run.rule === 'string' && typeof run.state === 'string',
);

export function mapHubSummaryToState(summary) {
  const byId = new Map([...summary.recentRuns, ...summary.activeRuns].map(run => [run.id, run]));
  return {
    seq: summary.seq,
    now: summary.now,
    timezone: summary.timezone,
    totals: summary.totals,
    spending: summary.spending,
    cards: summary.cards,
    recentCards: summary.recentCards,
    timers: summary.timers,
    sources: summary.sources,
    lines: summary.rules,
    pauses: summary.pauses,
    skipped: summary.skipped,
    elsewhere: summary.elsewhere,
    agents: summary.agents,
    channels: summary.channels,
    runs: [...byId.values()].sort((a, b) => b.id - a.id),
    hasMore: Boolean(summary.hasMore),
    nextBefore: summary.nextBefore ?? null,
    blocked: summary.blocked,
    unrouted: summary.unrouted,
  };
}

function isValidSummary(value) {
  return Boolean(
    value && typeof value === 'object' && value.version === SUMMARY_VERSION
    && Number.isSafeInteger(value.seq) && value.seq >= 0
    && typeof value.now === 'string' && typeof value.timezone === 'string'
    && value.totals && typeof value.totals === 'object'
    && value.spending && typeof value.spending === 'object'
    && SUMMARY_ARRAY_FIELDS.every(key => Array.isArray(value[key]))
    && value.activeRuns.every(validSummaryRun) && value.recentRuns.every(validSummaryRun),
  );
}

// 上游 summary 插件可用时走轻量摘要；未安装（404）、未升级或返回异常时自动回退 /v1/state。
async function readStateWithSummaryFallback(cfg) {
  try {
    const summary = await hubRequest(cfg, SUMMARY_PLUGIN_PATH, { timeout: cfg.hubSummaryTimeoutMs ?? 30_000 });
    if (!isValidSummary(summary)) throw new Error('摘要插件返回结构不完整');
    return { state: mapHubSummaryToState(summary), transport: 'summary' };
  } catch {
    return { state: await hubRequest(cfg, '/v1/state'), transport: 'state' };
  }
}

export function snapshotFilePath(root) {
  return path.join(root, 'state', 'hub-snapshot.json');
}

// 独立进程/重启冷启动读取磁盘快照；过期、缺失或损坏时返回 fallback 的独立副本，不冒充新数据。
export function readSnapshotFile(root, { maxAgeMs = DEFAULT_MAX_AGE_MS, fallback = null, now = Date.now } = {}) {
  if (!root) return structuredClone(fallback);
  try {
    const file = snapshotFilePath(root);
    if (!existsSync(file)) return structuredClone(fallback);
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || parsed.state === null || !Number.isFinite(parsed.fetchedAt)) return structuredClone(fallback);
    const ageMs = Math.max(0, now() - parsed.fetchedAt);
    if (ageMs > maxAgeMs) return structuredClone(fallback);
    return structuredClone({ state: parsed.state, fetchedAt: parsed.fetchedAt, ageMs, generation: Number(parsed.generation) || 0 });
  } catch {
    return structuredClone(fallback);
  }
}

function persistSnapshot(root, record) {
  if (!root) return;
  const file = snapshotFilePath(root);
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600 });
    renameSync(tmp, file);
    chmodSync(file, 0o600);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* 临时文件未创建 */ }
    console.error(`[hub-snapshot] 磁盘快照写入失败：${error.message}`);
  }
}

export function createHubSnapshot({
  config,
  intervalMs = DEFAULT_INTERVAL_MS,
  maxBackoffMs = DEFAULT_MAX_AGE_MS,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  readState = readStateWithSummaryFallback,
} = {}) {
  let current = null;
  let lastError = null;
  let failures = 0;
  let retryAt = 0;
  let inFlight = null;
  let timer = null;
  let stopped = false;
  let started = false;
  let source = 'none';
  let transport = 'none';
  let readTimes = [];
  let precomputing = Promise.resolve();
  const listeners = new Set();

  const pruneReads = () => {
    const cutoff = now() - READS_WINDOW_MS;
    while (readTimes.length && readTimes[0] < cutoff) readTimes.shift();
    return readTimes.length;
  };

  const viewOf = () => {
    const fetchedAt = current?.fetchedAt ?? null;
    const ageMs = current ? Math.max(0, now() - fetchedAt) : null;
    const stale = Boolean(current && ((lastError !== null && ageMs > STALE_AFTER_ERROR_MS) || ageMs > STALE_MAX_AGE_MS));
    return {
      state: current ? structuredClone(current.state) : null,
      fetchedAt,
      ageMs,
      stale,
      error: lastError,
    };
  };

  const schedule = delayMs => {
    if (stopped) return;
    clearTimer(timer);
    timer = setTimer(() => refresh({ force: true }), delayMs);
    timer.unref?.();
  };

  const refresh = ({ force = false } = {}) => {
    if (stopped) return Promise.resolve(current);
    if (inFlight) return inFlight;
    // 前端请求也走 start()/readSnapshot()；故障退避窗口内且无新写操作时不额外读中台。
    if (!force && failures > 0 && now() < retryAt && (!current || current.generation === getHubWriteGeneration(config.hubUrl))) {
      return Promise.resolve(current);
    }
    if (!force && current && now() - current.fetchedAt < intervalMs && current.generation === getHubWriteGeneration(config.hubUrl)) {
      return Promise.resolve(current);
    }
    inFlight = (async () => {
      try {
        // 读取期间若发生控制台写操作，写代际已变化，重读一次避免把写前状态当成写后新状态。
        for (let attempt = 0; attempt < 3; attempt += 1) {
          const readGeneration = getHubWriteGeneration(config.hubUrl);
          readTimes.push(now());
          pruneReads();
          const result = await readState(config);
          const { state, transport: nextTransport } = result?.state && result?.transport
            ? result
            : { state: result, transport: 'custom' };
          const writeGeneration = getHubWriteGeneration(config.hubUrl);
          if (writeGeneration !== readGeneration && attempt < 2) continue;
          transport = nextTransport;
          current = { state, fetchedAt: now(), generation: writeGeneration };
          lastError = null;
          failures = 0;
          source = 'memory';
          persistSnapshot(config.root, { state, fetchedAt: current.fetchedAt, generation: writeGeneration });
          const snapshotView = viewOf();
          precomputing = (async () => {
            for (const listener of listeners) {
              try { await listener(snapshotView); }
              catch (error) { console.error(`[hub-snapshot] 每轮预计算失败：${error.message}`); }
            }
          })();
          await precomputing;
          break;
        }
      } catch (error) {
        failures += 1;
        lastError = error?.message || String(error);
      } finally {
        inFlight = null;
        const delay = failures > 0 ? Math.min(intervalMs * 2 ** failures, maxBackoffMs) : intervalMs;
        retryAt = now() + delay;
        schedule(delay);
      }
      return current;
    })();
    return inFlight;
  };

  return {
    start() {
      stopped = false;
      if (started) return refresh();
      started = true;
      const disk = readSnapshotFile(config.root, { now });
      if (disk) {
        current = { state: disk.state, fetchedAt: disk.fetchedAt, generation: disk.generation };
        source = 'disk';
      }
      return refresh({ force: true }).catch(() => {});
    },
    async readSnapshot() {
      // 后台周期刷新已更新 current 时，等本轮 onTick 预计算落妥再返回，避免 /api/state 短暂退回未投影结果。
      if (current && current.generation === getHubWriteGeneration(config.hubUrl)) {
        await precomputing;
        return viewOf();
      }
      await refresh();
      if (!current) throw new Error(lastError || '中台状态快照尚未就绪');
      return viewOf();
    },
    onTick(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    },
    meta() {
      const ageMs = current ? Math.max(0, now() - current.fetchedAt) : null;
      return structuredClone({
        fetchedAt: current?.fetchedAt ?? null,
        ageMs,
        lastError,
        stateReads10m: pruneReads(),
        source: current ? source : 'none',
        transport: current ? transport : 'none',
      });
    },
    stop() {
      stopped = true;
      clearTimer(timer);
    },
  };
}
