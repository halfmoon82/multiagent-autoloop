// 本地中台库只读取样：按轮次编号增量读已结束轮次（不再走 /v1/state 翻页）。
// 依据：hub.db 的 runs 行自带 usage（tokens/费用）；按 id 水位增量查询走 projection_runs_0 索引，
// 实测 472 行 4ms，而一次 /v1/state 查询 5–19 秒、483KB —— 后者曾把单线程中台压满。
import { DatabaseSync } from 'node:sqlite';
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

// 返回 (afterId, limit) => Promise<run[]>（按 id 升序，调用方用水位推进）；
// 同时挂 .byIds(ids) 供在跑轮次回读。库不可用时抛错，绝不冒充「没有新轮次」。
export function createUsageRunsReader(root, { filename = 'hub.db' } = {}) {
  const file = path.join(root, filename);
  let db = null;
  let opened = false;
  let openError = null;
  const open = () => {
    if (opened) {
      if (!db) throw openError;
      return db;
    }
    opened = true;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
    } catch (error) { db = null; openError = unreadable(file, error); }
    if (!db) throw openError;
    return db;
  };
  const read = async (afterId, limit) => {
    const handle = open();
    let runs;
    try {
      const rows = handle.prepare(RUNS_SQL).all(...RUN_STATES, Number(afterId) || 0, Number(limit) || 500);
      runs = rows.map(row => toRun(JSON.parse(row.data)));
    } catch (error) {
      throw error?.code === 'USAGE_DB_UNREADABLE' ? error : unreadable(file, error);
    }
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
    const handle = open();
    const placeholders = list.map(() => '?').join(',');
    const rows = handle.prepare(`SELECT data FROM projections WHERE collection = 'runs' AND json_extract(data,'$.id') IN (${placeholders})`).all(...list);
    return rows.map(row => toRun(JSON.parse(row.data)));
  };
  read.readRunsByIds = read.byIds;
  // 首次补账起点：轮次编号随创建时间单调增长，按编号二分找到「创建时间不早于 sinceIso」之前的最后一个编号。
  // 只走编号索引（每次探测一次索引定位，约 17 次），不扫全表 —— 同步读库会卡住单线程控制台。
  read.idBefore = async sinceIso => {
    const handle = open();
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
  };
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
  let db = null;
  let opened = false;
  let openError = null;
  const loadTags = createRuleTagsLoader(rulesFile);
  const open = () => {
    if (opened) {
      if (!db) throw openError;
      return db;
    }
    opened = true;
    try {
      db = new DatabaseSync(file, { readOnly: true });
      db.exec('PRAGMA busy_timeout = 2000');
    } catch (error) {
      try { db?.close(); } catch { /* 未成功打开 */ }
      db = null;
      opened = false; // 控制台可能先于中台启动；hub.db 稍后生成或恢复可读后按请求重试，无需重启控制台。
      openError = unreadable(file, error);
    }
    if (!db) throw openError;
    return db;
  };
  const readCardsWhere = async (where, params) => {
    let rows;
    try {
      rows = open().prepare(`SELECT data FROM projections WHERE collection = 'cards' AND ${where} ORDER BY CAST(json_extract(data,'$.id') AS INTEGER) DESC LIMIT ?`).all(...params);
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
  };
}
