// 在途 DAG 列表增强缓存：/api/dag-runs 对每个活跃 root 会按节点轮次翻 Hub 历史页，
// 两个活跃 root 可产生二十多次中台往返。这里按 run 的「状态 + updatedAt」做短 TTL 缓存：
//   - 状态/updatedAt 变化立即失效（下次请求重新翻页）；
//   - 并发请求共享同一次计算（single-flight），避免控制台多端同时刷新时重复翻页；
//   - 只缓存成功结果，失败保持 fail-open 由调用方保留原摘要。
export const DAG_ENRICH_CACHE_MS = 18_000;

export function createDagEnrichCache({ ttlMs = DAG_ENRICH_CACHE_MS, now = Date.now, maxEntries = 128 } = {}) {
  const entries = new Map();
  const inflight = new Map();
  const prune = at => {
    for (const [key, entry] of entries) if (at - entry.at >= ttlMs) entries.delete(key);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };
  return {
    ttlMs,
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now() - entry.at >= ttlMs) { entries.delete(key); return undefined; }
      return entry.value;
    },
    async getOrCompute(key, factory) {
      const hit = this.get(key);
      if (hit !== undefined) return hit;
      const pending = inflight.get(key);
      if (pending) return pending;
      const promise = (async () => {
        const value = await factory();
        entries.set(key, { at: now(), value });
        prune(now());
        return value;
      })().finally(() => inflight.delete(key));
      inflight.set(key, promise);
      return promise;
    },
    clear() { entries.clear(); inflight.clear(); },
    get size() { return entries.size; },
  };
}

export const dagEnrichCacheKey = run =>
  `${String(run?.runId ?? '')}\0${String(run?.status ?? '')}\0${String(run?.updatedAt ?? '')}`;

// 已终态节点轮次在 Hub 上的 Agent/用量是终值：按 Hub 轮次号跨列表刷新复用，避免每次 TTL 到期都
// 重新翻到几千轮以前。非终态轮次不缓存，保证状态变化 ≤20s 跟上。
export const DAG_HUB_RUN_CACHE_MS = 60 * 60 * 1000;

export function createDagHubRunCache({ ttlMs = DAG_HUB_RUN_CACHE_MS, now = Date.now, maxEntries = 2048 } = {}) {
  const entries = new Map();
  const prune = at => {
    for (const [key, entry] of entries) if (at - entry.at >= ttlMs) entries.delete(key);
    while (entries.size > maxEntries) entries.delete(entries.keys().next().value);
  };
  return {
    get(key) {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (now() - entry.at >= ttlMs) { entries.delete(key); return undefined; }
      return entry.value;
    },
    set(key, value) { entries.set(key, { at: now(), value }); prune(now()); },
    clear() { entries.clear(); },
    get size() { return entries.size; },
  };
}
