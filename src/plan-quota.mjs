// 套餐额度的服务层：缓存 + 单飞（in-flight 合并）+ 失败保留上次成功。
// 注意：本模块涉及的上游返回结构为合成模拟约定，未用官方套餐账号实测。
// 测试一律注入假的 query/discover/now，不访问真实服务商地址或真实 CLI。

import { createAccountIdentity, discoverAccounts } from './plan-quota-accounts.mjs';
import { queryQuota } from './plan-quota-query.mjs';
import { QuotaError } from './plan-quota-providers.mjs';

// 默认缓存有效期：60 秒。
export const QUOTA_TTL_MS = 60000;

// 新条目的初始状态。
const newEntry = () => ({
  periods: null,
  lastSuccessAt: null,
  error: null,
  errStatus: null,
  status: null,
  stale: false,
  fetchedAt: null,
  inflight: null,
});

// 兜底脱敏：错误文案里若夹带了密钥，整体换成固定文案。
const scrub = (message, key) => {
  if (typeof message === 'string' && key && message.includes(key)) return '查询失败';
  return message;
};

const iso = (ms) => new Date(ms).toISOString();

/**
 * 创建套餐额度服务。
 * @param {{root: string, rulesFile: string}} config 运行目录与规则文件
 * @param {{env?: object, now?: () => number, query?: Function, discover?: Function, ttlMs?: number}} [options]
 */
export function createPlanQuotaService(config, {
  env = process.env,
  now = () => Date.now(),
  query = queryQuota,
  discover = discoverAccounts,
  ttlMs = QUOTA_TTL_MS,
} = {}) {
  // account.id → entry
  const state = new Map();
  const identity = createAccountIdentity();

  // 取（并按需创建）某账号的条目。
  const entryFor = (account) => {
    let entry = state.get(account.id);
    if (!entry) {
      entry = newEntry();
      state.set(account.id, entry);
    }
    return entry;
  };

  // 重新发现账号，并丢掉已经不在发现结果里的条目
  // （这样改成按量后再改回来，不会残留旧值）。只读本地文件，很便宜。
  const reconcile = () => {
    const found = discover(config, { env, identity });
    const accounts = Array.isArray(found) ? found : [];
    const alive = new Set();
    for (const account of accounts) {
      if (!account || account.id == null) continue;
      alive.add(account.id);
      entryFor(account);
    }
    for (const id of state.keys()) if (!alive.has(id)) state.delete(id);
    return accounts;
  };

  // 发起一次查询并把结果写回 entry（只碰自己持有的 entry 对象）。
  async function fetch(account, entry, fetchedAt) {
    try {
      const result = await query(account, { env });
      if (account.key && JSON.stringify(result).includes(account.key)) {
        throw new QuotaError('invalid_response', '返回内容无法识别');
      }
      entry.periods = Array.isArray(result?.periods) ? result.periods : [];
      entry.lastSuccessAt = iso(fetchedAt);
      entry.status = 'ok';
      entry.stale = false;
      entry.error = result?.partialError ?? null;
      entry.errStatus = null;
    } catch (err) {
      const quota = err instanceof QuotaError;
      const code = quota ? (err.code ?? 'query_failed') : 'query_failed';
      const message = quota ? scrub(err.message, account.key) : '查询失败';
      entry.error = { code, message };
      entry.errStatus = quota ? (err.status || 'error') : 'error';
      if (entry.lastSuccessAt != null) {
        // 有上次成功的结果：继续用旧值，只标记为过期。
        entry.status = 'ok';
        entry.stale = true;
      } else {
        entry.status = entry.errStatus;
        entry.periods = [];
        entry.stale = false;
      }
    }
  }

  /**
   * 取一次快照。
   * @param {{refresh?: boolean}} [options] refresh=true 时忽略缓存强制刷新
   * @returns {Promise<{generatedAt: string, accounts: object[]}>}
   */
  async function snapshot({ refresh = false } = {}) {
    const accounts = reconcile();
    const queryAccounts = accounts.filter((account) => account?.state === 'query');
    // 本次快照固定持有各自的 entry：查询途中配置变化导致条目被移除时，结果仍属于这次请求。
    const entries = new Map(accounts.map((account) => [account, entryFor(account)]));

    const pending = [];
    for (const account of queryAccounts) {
      const entry = entries.get(account);
      // 已有进行中的查询就等它（refresh 也共享，不再发起第二次）。
      if (entry.inflight) {
        pending.push(entry.inflight);
        continue;
      }
      const cached = !refresh
        && entry.fetchedAt != null
        && now() - entry.fetchedAt < ttlMs;
      if (cached) continue; // 命中缓存（失败结果同样缓存）
      const fetchedAt = now();
      entry.fetchedAt = fetchedAt;
      // 在任何 await 之前把 promise 同步存进 inflight，保证并发只查一次。
      const promise = fetch(account, entry, fetchedAt);
      entry.inflight = promise;
      const clear = () => {
        if (entry.inflight === promise) entry.inflight = null;
      };
      pending.push(promise.then(clear, clear));
    }
    if (pending.length) await Promise.all(pending);

    // generatedAt：有查询账号时取它们 fetchedAt 的最大值（命中缓存时不变），否则取 now()。
    let generatedAt;
    if (queryAccounts.length) {
      let latest = 0;
      for (const account of queryAccounts) {
        const fetchedAt = entries.get(account).fetchedAt;
        if (typeof fetchedAt === 'number' && fetchedAt > latest) latest = fetchedAt;
      }
      generatedAt = iso(latest);
    } else {
      generatedAt = iso(now());
    }

    return { generatedAt, accounts: accounts.map((account) => toPublic(account, entries.get(account))) };
  }

  return { snapshot, reconcile };
}

// 输出用的账号对象：只含约定的键，绝不输出 key、id、baseUrl。
function toPublic(account, entry) {
  const tools = Array.isArray(account.tools) ? account.tools : [];
  const shared = tools.length > 1;
  const base = {
    providerId: account.providerId ?? null,
    providerName: account.providerName ?? null,
    tools: [...tools],
    sharedAccount: shared,
    mergedTools: shared ? [...tools] : [],
    serviceHost: account.serviceHost ?? null,
    officialUrl: account.officialUrl ?? null,
  };
  if (account.state === 'unsupported') {
    return { ...base, status: 'unsupported', periods: [], stale: false, lastSuccessAt: null, error: null };
  }
  if (account.state === 'no-credential') {
    return {
      ...base,
      status: 'no-credential',
      periods: [],
      stale: false,
      lastSuccessAt: null,
      error: { code: 'no-credential', message: '没有找到这个工具的密钥' },
    };
  }
  return {
    ...base,
    status: entry.status ?? 'error',
    periods: entry.periods ?? [],
    stale: entry.stale === true,
    lastSuccessAt: entry.lastSuccessAt ?? null,
    error: entry.error ?? null,
  };
}

export default createPlanQuotaService;
