// 本地中台库只读取样：按轮次编号增量读已结束轮次（不再走 /v1/state 翻页）。
// 依据：hub.db 的 runs 行自带 usage（tokens/费用）；按 id 水位增量查询走 projection_runs_0 索引，
// 实测 472 行 4ms，而一次 /v1/state 查询 5–19 秒、483KB —— 后者曾把单线程中台压满。
import { DatabaseSync } from 'node:sqlite';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

// 已结束与在跑两类都要读：在跑轮次要记「节点最近一轮」，结束后再刷新用量。
// 查询走 projection_runs_0（collection,state,id）索引。
const RUN_STATES = ['done', 'nothing', 'failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused', 'claimed', 'queued', 'unknown'];
const RUNS_SQL = `SELECT data FROM projections
  WHERE collection = 'runs'
    AND json_extract(data, '$.state') IN (${RUN_STATES.map(() => '?').join(',')})
    AND json_extract(data, '$.id') > ?
  ORDER BY json_extract(data, '$.id') ASC
  LIMIT ?`;

function toRun(row) {
  const usage = typeof row.usage === 'string' && row.usage ? (() => { try { return JSON.parse(row.usage); } catch { return null; } })() : (row.usage || null);
  return {
    id: Number(row.id),
    rule: row.rule || '',
    agent: row.agent || '',
    state: row.state || '',
    attempts: Number(row.attempts) || 1,
    createdAt: row.created_at || null,
    claimedAt: row.claimed_at || null,
    finishedAt: row.finished_at || null,
    notBefore: row.not_before || null,
    summary: row.summary || '',
    error: row.error || '',
    link: row.link || '',
    session: row.session || null,
    usage,
    events: [],
  };
}

// 读不到库必须显式失败：静默返回 [] 会被上层当成「已追平」，把冻结的累计显示成已对账。
const unreadable = (file, cause) => {
  const error = new Error(`本地中台库不可读（${file}）：${cause?.message || cause}`);
  error.code = 'USAGE_DB_UNREADABLE';
  return error;
};

// #1648：按规范化路径共享 hub.db 只读 DatabaseSync 单例，消除控制台内 11 处重复打开。
// 文件与目录用 realpath 归一化（避免目录/文件软链差异），库文件替换（rename/unlink + 重建，dev/ino/birth 变化）时安全关旧开新。
const sharedDbs = new Map();
function normalizedDirKey(file) {
  const resolved = path.resolve(file);
  try { return path.join(realpathSync(path.dirname(resolved)), path.basename(resolved)); }
  catch { return resolved; }
}
function normalizedDbKey(file) {
  const resolved = path.resolve(file);
  try { return realpathSync(resolved); } catch { /* 文件尚不存在，回退目录 realpath */ }
  return normalizedDirKey(resolved);
}
function dbIdentity(file) {
  try {
    const real = realpathSync(file);
    const st = statSync(real, { bigint: true });
    return { dev: String(st.dev), ino: String(st.ino), birth: String(st.birthtimeNs) };
  } catch { return null; }
}
function dropSharedEntry(key, entry) {
  sharedDbs.delete(key);
  try { entry?.db?.close(); } catch { /* 已关闭或打开失败 */ }
  if (entry) entry.db = null;
}

function acquireSharedDb(file) {
  const resolved = path.resolve(file);
  const dirKey = normalizedDirKey(resolved);
  const key = normalizedDbKey(resolved);
  const identity = dbIdentity(resolved);
  let preservedAliases = null;
  let entry = sharedDbs.get(key);
  if (!entry) {
    for (const [existingKey, candidate] of sharedDbs.entries()) {
      if (candidate.aliases.has(dirKey) || candidate.aliases.has(resolved)) {
        if (!identity || candidate.dev !== identity.dev || candidate.ino !== identity.ino || candidate.birth !== identity.birth) {
          preservedAliases = candidate.aliases;
          dropSharedEntry(existingKey, candidate);
        } else {
          entry = candidate;
        }
        break;
      }
    }
  }
  if (entry?.db && (!identity || identity.dev !== entry.dev || identity.ino !== entry.ino || identity.birth !== entry.birth)) {
    preservedAliases = entry.aliases;
    dropSharedEntry(entry.key, entry);
    entry = null;
  }
  if (!entry?.db) {
    if (!existsSync(resolved)) throw unreadable(file, '数据库文件不存在');
    let db = null;
    try {
      db = new DatabaseSync(resolved, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
      // 强制校验 SQLite 文件头，避免非数据库/损坏文件因延迟打开留在共享池里泄漏句柄。
      db.exec('PRAGMA schema_version');
    } catch (error) {
      try { db?.close(); } catch { /* 未成功打开或 PRAGMA 失败时释放句柄 */ }
      throw unreadable(file, error);
    }
    const freshIdentity = dbIdentity(resolved) || identity;
    const aliases = new Set(preservedAliases || []);
    aliases.add(resolved);
    aliases.add(dirKey);
    aliases.add(key);
    entry = {
      key,
      file: resolved,
      db,
      dev: freshIdentity?.dev ?? null,
      ino: freshIdentity?.ino ?? null,
      birth: freshIdentity?.birth ?? null,
      aliases,
    };
    sharedDbs.set(key, entry);
  } else {
    entry.aliases.add(resolved);
    entry.aliases.add(dirKey);
    entry.aliases.add(key);
  }
  return entry.db;
}

export function getSharedHubDb(root, { filename = 'hub.db' } = {}) {
  const file = path.join(root, filename);
  return {
    file,
    get key() { return normalizedDbKey(file); },
    prepare: sql => acquireSharedDb(file).prepare(sql),
    exec: sql => acquireSharedDb(file).exec(sql),
    close: () => closeSharedHubDb(root, { filename }),
  };
}

export function closeSharedHubDb(root, { filename = 'hub.db' } = {}) {
  if (!root || typeof root !== 'string') return false;
  const resolved = path.resolve(path.join(root, filename));
  const candidates = new Set([normalizedDbKey(resolved), normalizedDirKey(resolved), resolved]);
  let closed = false;
  for (const [key, entry] of [...sharedDbs.entries()]) {
    if (candidates.has(key) || [...candidates].some(alias => entry.aliases.has(alias))) {
      dropSharedEntry(key, entry);
      closed = true;
    }
  }
  return closed;
}

export function closeAllSharedHubDbs() {
  const entries = [...sharedDbs.entries()];
  for (const [key, entry] of entries) dropSharedEntry(key, entry);
  return entries.length;
}

export function sharedHubDbStats() {
  return { count: sharedDbs.size, keys: [...sharedDbs.keys()] };
}

// 返回 (afterId, limit) => Promise<run[]>（按 id 升序，调用方用水位推进）；
// 同时挂 .byIds(ids) 供在跑轮次回读、.close() 供进程/服务停止释放共享句柄。库不可用时抛错，绝不冒充「没有新轮次」。
export function createUsageRunsReader(root, { filename = 'hub.db' } = {}) {
  const file = path.join(root, filename);
  const handle = getSharedHubDb(root, { filename });
  const wrap = fn => (...args) => {
    try { return fn(...args); }
    catch (error) { throw error?.code === 'USAGE_DB_UNREADABLE' ? error : unreadable(file, error); }
  };
  const read = async (afterId, limit) => {
    const rows = wrap(() => handle.prepare(RUNS_SQL).all(...RUN_STATES, Number(afterId) || 0, Number(limit) || 500))();
    const runs = rows.map(row => toRun(JSON.parse(row.data)));
    if (!runs.length) return runs;
    // 轮次自己触发的事件 subject（如 DAG 节点 id）用于节点归集：run_events → events。
    const ids = runs.map(run => run.id);
    const placeholders = ids.map(() => '?').join(',');
    try {
      const links = handle.prepare(`SELECT json_extract(data,'$.run_id') AS run_id, json_extract(data,'$.event_id') AS event_id
        FROM projections WHERE collection = 'run_events' AND json_extract(data,'$.run_id') IN (${placeholders})`).all(...ids);
      const eventIds = links.map(link => Number(link.event_id)).filter(Boolean);
      if (eventIds.length) {
        const eph = eventIds.map(() => '?').join(',');
        const events = handle.prepare(`SELECT json_extract(data,'$.id') AS id, json_extract(data,'$.subject') AS subject
          FROM projections WHERE collection = 'events' AND json_extract(data,'$.id') IN (${eph})`).all(...eventIds);
        const subjectOf = new Map(events.map(event => [Number(event.id), event.subject || '']));
        const byRun = new Map();
        for (const link of links) {
          const subject = subjectOf.get(Number(link.event_id));
          if (!subject) continue;
          const list = byRun.get(Number(link.run_id)) || [];
          list.push({ subject });
          byRun.set(Number(link.run_id), list);
        }
        for (const run of runs) run.events = byRun.get(run.id) || [];
      }
    } catch { /* 事件关联失败不影响用量入账 */ }
    return runs;
  };
  read.byIds = async ids => {
    const list = (Array.isArray(ids) ? ids : []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
    if (!list.length) return [];
    const placeholders = list.map(() => '?').join(',');
    const rows = wrap(() => handle.prepare(`SELECT data FROM projections WHERE collection = 'runs' AND json_extract(data,'$.id') IN (${placeholders})`).all(...list))();
    return rows.map(row => toRun(JSON.parse(row.data)));
  };
  read.readRunsByIds = read.byIds;
  // 首次补账起点：轮次编号随创建时间单调增长，按编号二分找到「创建时间不早于 sinceIso」之前的最后一个编号。
  // 只走编号索引（每次探测一次索引定位，约 17 次），不扫全表 —— 同步读库会卡住单线程控制台。
  read.idBefore = async sinceIso => wrap(() => {
    const since = String(sinceIso);
    const probe = id => {
      const row = handle.prepare(RUNS_SQL).get(...RUN_STATES, id, 1);
      return row ? JSON.parse(row.data) : null;
    };
    const newest = handle.prepare(RUNS_SQL.replace('ASC', 'DESC')).get(...RUN_STATES, 0, 1);
    let lo = 0;
    let hi = newest ? Number(JSON.parse(newest.data).id) : 0;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      const run = probe(mid);
      if (!run) { hi = mid; continue; }
      if (String(run.created_at) < since) lo = Number(run.id);
      else hi = mid;
    }
    return lo;
  })();
  read.close = () => closeSharedHubDb(root, { filename });
  return read;
}

// 按 rules.json 当前规则标签补齐卡片 tags（与 /v1/state 契约一致：规则改名/删除或未写标签时为空数组）。
function createRuleTagsLoader(rulesFile) {
  let cached = { stamp: null, map: new Map() };
  return async () => {
    if (!rulesFile) return cached.map;
    let stamp = null;
    try {
      const info = await stat(rulesFile);
      stamp = `${info.mtimeMs}:${info.size}`;
    } catch { return new Map(); }
    if (stamp === cached.stamp) return cached.map;
    const map = new Map();
    try {
      const raw = JSON.parse(await readFile(rulesFile, 'utf8'));
      for (const rule of Array.isArray(raw.rules) ? raw.rules : []) {
        if (typeof rule?.name !== 'string' || !rule.name) continue;
        map.set(rule.name, Array.isArray(rule.tags) ? rule.tags.filter(tag => typeof tag === 'string') : []);
      }
    } catch { /* 规则文件损坏不阻断卡片读取，标签退化为空 */ }
    cached = { stamp, map };
    return map;
  };
}

// Hub 投影偶尔把 options 存成 JSON 字符串（如卡片 #562），前端按数组 forEach 会整页抛错；
// 只在出口解析字符串且数组才采用，非法 JSON / 非数组统一兜底 []，不阻断整页状态。
function normalizeCardOptions(card) {
  if (typeof card?.options !== 'string') return card;
  let options = [];
  try {
    const parsed = JSON.parse(card.options);
    if (Array.isArray(parsed)) options = parsed;
  } catch { /* 非法 JSON 按空选项 */ }
  return { ...card, options };
}

export function createHubCardReaders(root, { filename = 'hub.db', rulesFile = path.join(root, 'rules.json') } = {}) {
  const file = path.join(root, filename);
  const handle = getSharedHubDb(root, { filename });
  const loadTags = createRuleTagsLoader(rulesFile);
  const readCardsWhere = async (where, params) => {
    let rows;
    try {
      rows = handle.prepare(`SELECT data FROM projections WHERE collection = 'cards' AND ${where} ORDER BY CAST(json_extract(data,'$.id') AS INTEGER) DESC LIMIT ?`).all(...params);
    } catch (error) {
      throw error?.code === 'USAGE_DB_UNREADABLE' ? error : unreadable(file, error);
    }
    const tagsByRule = await loadTags();
    return rows.map(row => {
      const card = normalizeCardOptions(JSON.parse(row.data));
      return { ...card, tags: [...(tagsByRule.get(String(card.rule || '')) || [])] };
    });
  };
  return {
    readCards: () => readCardsWhere("json_extract(data,'$.state') = 'open'", [-1]),
    readRecentCards: (limit = 20) => readCardsWhere("COALESCE(json_extract(data,'$.state'), 'open') <> 'open'", [Math.max(1, Math.min(200, Number(limit) || 20))]),
    close: () => closeSharedHubDb(root, { filename }),
  };
}
