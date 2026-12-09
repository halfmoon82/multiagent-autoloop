// 开放卡片「退回调度处理」的幂等事务。
// 顺序：先落 Hub 调度事件，Hub 接受后才结案原卡；事件失败则原卡保持开放。
// 幂等键用确定性的事件 ID（Hub 对重复事件 ID 不重复执行），进程内记录承担冷却与循环检测。
import { validateCardQuality } from './card-quality.mjs';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const DELEGATE_REASON = '已退回调度处理';
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_DELEGATIONS = 3;
// 取消轮次的自动重派上限：重派 2 次仍被取消就标 failed 浮出，不再空转（重试纪律的换打法边界）。
export const MAX_DELEGATE_RETRIES = 2;

export class CardDelegateError extends Error {
  constructor(status, message, code) {
    super(message);
    this.name = 'CardDelegateError';
    this.status = status;
    this.code = code;
  }
}

export function delegateEventId(cardId, revision = 1) {
  return `console:card:${cardId}:delegate:r${revision}`;
}

export function delegateSubject(originId) {
  return `scheduling:card-delegate:${originId}`;
}

// 卡片缺 project 时的兜底：从源 run 的派发命令里取 cwd（DAG run 的 cwd 是 worktree，收拢到项目根）。
// run 编号三处来源（按序）：卡片 run_id/runId；内核代建「连续没跑成」提醒卡（key=run:<id>:failing）的 key 前缀；
// 最后按卡号只读 hub.db 投影补查（2026-12-08 实测：/v1/state 的 cardView 不带 run_id/key，
// 前两处在生产委派路径上恒为 undefined，#706/#726 因此从未真正生效，run-32884 空转事故）。
// 只读 worker/runs 目录与 hub.db，解析失败一律回 null（维持原报错路径），绝不猜路径。
function readCardRunIdFromHubDb(root, cardId) {
  if (!root || !Number.isSafeInteger(cardId) || cardId <= 0) return null;
  const dbFile = path.join(root, 'hub.db');
  if (!existsSync(dbFile)) return null;
  let rows;
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-json', dbFile,
      `select json_extract(data,'$.run_id') as run_id, json_extract(data,'$.key') as key from projections where collection='cards' and json_extract(data,'$.id')=${cardId} limit 1`],
      { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 }).toString();
    rows = JSON.parse(out);
  } catch { return null; }
  const runId = Number(Array.isArray(rows) && rows[0]?.run_id);
  if (Number.isSafeInteger(runId) && runId > 0) return runId;
  // run_id 为空的内核代建提醒卡（key=run:<id>:failing）：与卡片对象上的 key 前缀同一口径，从投影 key 补（2026-12-09 卡 311/run-34667 空转）。
  const fromKey = /^run:([1-9][0-9]*):/.exec(String(Array.isArray(rows) && rows[0]?.key || ''));
  return fromKey ? Number(fromKey[1]) : null;
}

// 兜底第二级：源 run 的派发命令不是 node hub-acp-worker（如 claude CLI `-p`）时，
// command 文件里没有 "cwd" JSON 可取（2026-12-08 实测卡 302/run-33100，#735 因此仍漏这一类）。
// 改从 hub.db 只读源 run 的 rule，再对运行目录 rules.json 里该规则声明的 cwd。解析失败回 null，绝不猜路径。
function resolveProjectFromRunRule(root, runId) {
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return null;
  const dbFile = path.join(root, 'hub.db');
  if (!existsSync(dbFile)) return null;
  let rule;
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-json', dbFile,
      `select rule from runs where id=${runId} limit 1`],
      { timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 }).toString();
    rule = JSON.parse(out)?.[0]?.rule;
  } catch { return null; }
  if (typeof rule !== 'string' || !rule) return null;
  let rules;
  try { rules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8')); } catch { return null; }
  const list = Array.isArray(rules) ? rules : (Array.isArray(rules?.rules) ? rules.rules : []);
  const cwd = list.find(item => item && item.name === rule && typeof item.cwd === 'string')?.cwd;
  if (!cwd || !path.isAbsolute(cwd)) return null;
  try { return statSync(cwd).isDirectory() ? cwd : null; } catch { return null; }
}

export function resolveProjectFromRunCwd(root, card) {
  const direct = Number(card?.run_id ?? card?.runId);
  const fromKey = /^run:([1-9][0-9]*):/.exec(String(card?.key ?? ''));
  let runId = Number.isSafeInteger(direct) && direct > 0 ? direct : Number(fromKey?.[1]);
  if ((!Number.isSafeInteger(runId) || runId <= 0) && root) runId = readCardRunIdFromHubDb(root, Number(card?.id));
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return null;
  const runsDir = path.join(root, 'worker', 'runs');
  let entries;
  try { entries = readdirSync(runsDir); } catch { entries = []; }
  const attempts = entries
    .map(name => new RegExp(`^${runId}-(\\d+)$`).exec(name))
    .filter(Boolean)
    .map(match => ({ attempt: Number(match[1]), dir: path.join(runsDir, `${runId}-${match[1]}`) }))
    .sort((a, b) => b.attempt - a.attempt);
  for (const { dir } of attempts) {
    let files;
    try { files = readdirSync(dir); } catch { continue; }
    const commandFile = files.filter(name => /^command-\d+\.sh$/.test(name)).sort().pop();
    if (!commandFile) continue;
    let text;
    try { text = readFileSync(path.join(dir, commandFile), 'utf8'); } catch { continue; }
    const match = /"cwd":"((?:[^"\\]|\\.)*)"/.exec(text);
    if (!match) continue;
    let cwd;
    try { cwd = JSON.parse(`"${match[1]}"`); } catch { continue; }
    if (typeof cwd !== 'string' || !path.isAbsolute(cwd)) continue;
    const cut = cwd.indexOf('/.worktrees/');
    const project = cut > 0 ? cwd.slice(0, cut) : cwd;
    try { if (statSync(project).isDirectory()) return project; } catch { /* 目录已不在，试下一个 attempt */ }
  }
  return resolveProjectFromRunRule(root, runId);
}

export function createCardDelegateStore({ file = null } = {}) {
  const records = new Map();
  const load = () => {
    if (!file || !existsSync(file)) return;
    try {
      for (const item of JSON.parse(readFileSync(file, 'utf8'))?.records || []) {
        if (item && typeof item.key === 'string') records.set(item.key, item);
      }
    } catch { /* 台账损坏时按空表处理，不阻断退回通道 */ }
  };
  const flush = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ records: [...records.values()] }, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  };
  load();
  return {
    get(key) { return records.get(key) || null; },
    set(key, value) { const record = { ...value, key }; records.set(key, record); flush(); return record; },
    listByOrigin(originId) { return [...records.values()].filter(record => record.originId === originId); },
    listPending() { return [...records.values()].filter(record => record.status === 'delegated' || record.status === 'event_accepted'); },
    listFailed() { return [...records.values()].filter(record => record.status === 'failed' && record.failedAt); },
  };
}

const FINISHED_RUN_STATES = new Set(['done', 'nothing', 'cancelled']);

/**
 * 待代理决策收口：退回事件所在事项（subject = scheduling:card-delegate:<originId>）的调度轮次结束后，
 * 把记录标为 settled，从「待代理决策」列表移出。依据 /v1/state 的 runs[].events[].subject（runs 没有 lane 字段）。
 * 只改状态不删记录：冷却与循环检测仍按 listByOrigin 读到全部历史。
 */
export function settleDelegations(store, state, now = () => new Date()) {
  const runs = Array.isArray(state?.runs) ? state.runs : [];
  const settled = [];
  for (const record of store.listPending()) {
    const subject = delegateSubject(record.originId);
    const finished = runs.find(run => FINISHED_RUN_STATES.has(run?.state)
      && Array.isArray(run.events) && run.events.some(event => event?.subject === subject)
      && Date.parse(run.finishedAt || run.createdAt || 0) >= Date.parse(record.at || 0));
    if (!finished) continue;
    settled.push(store.set(record.key, { ...record, status: 'settled', settledAt: now().toISOString(), settledByRun: finished.id ?? null }));
  }
  return settled;
}

const SETTLEMENT_OUTCOMES = { done: 'completed', nothing: 'no-action', cancelled: 'cancelled' };

/**
 * 历史退回记录收口：新记录都保存了 Hub 数字事件 ID，直接读 /v1/events/<id> 的 runs，
 * 不依赖 /v1/state 首页最近 60 条。读取失败或轮次未结束时保持 delegated，交给下次重试。
 * nothing 也算轮次结束，但结算结果标为 no-action，不与 done（completed）混同。
 */
export async function settleDelegationsByEvents(store, readEvent, now = () => new Date(), { onCancelled = null } = {}) {
  if (typeof readEvent !== 'function') return [];
  const settled = [];
  for (const record of store.listPending()) {
    const eventId = Number(record.result?.event);
    if (!Number.isSafeInteger(eventId) || eventId <= 0) continue;
    let payload;
    try { payload = await readEvent(eventId); }
    catch { continue; }
    const run = Array.isArray(payload?.runs) ? payload.runs[0] : null;
    if (!run || !FINISHED_RUN_STATES.has(run.state)) continue;
    if (Date.parse(run.finishedAt || run.createdAt || 0) < Date.parse(record.at || 0)) continue;
    // 取消的轮次（多为调度会话启动前就失败）不能当「处理完」静默收口：
    // 交给 onCancelled 决定重派（保持待办、改盯新事件）或标 failed 浮出；回调抛错保持待办下轮再试。
    if (run.state === 'cancelled' && typeof onCancelled === 'function') {
      let action;
      try { action = await onCancelled(record, run); }
      catch { continue; }
      if (action?.retry) {
        // at 同步推进到重派时间：旧式 settleDelegations 按 subject+finishedAt>=at 收口，
        // 不推进的话同 subject 的旧取消轮次会把刚重派的记录立即收口（审阅 F1）。
        store.set(record.key, {
          ...record,
          status: 'delegated',
          at: now().toISOString(),
          firstAt: record.firstAt || record.at,
          retries: (Number(record.retries) || 0) + 1,
          retryOf: eventId,
          result: action.retry.result,
          lastCancelReason: String(run.summary || run.error || '调度轮次被取消').slice(0, 300),
        });
        continue;
      }
      if (action?.fail) {
        store.set(record.key, {
          ...record,
          status: 'failed',
          failedAt: now().toISOString(),
          failedByRun: run.run ?? run.id ?? null,
          error: String(action.fail).slice(0, 300),
        });
        continue;
      }
    }
    settled.push(store.set(record.key, {
      ...record,
      status: 'settled',
      settledAt: now().toISOString(),
      settledByRun: run.run ?? run.id ?? null,
      settledByRunState: run.state,
      settlementOutcome: SETTLEMENT_OUTCOMES[run.state] || run.state,
      settlementSummary: String(run.summary || '').slice(0, 500),
    }));
  }
  return settled;
}
const defaultStore = createCardDelegateStore();

export async function delegateOpenCard({
  card, postEvent, resolveCard, store = defaultStore,
  now = () => new Date(), cooldownMs = DEFAULT_COOLDOWN_MS,
  maxDelegations = DEFAULT_MAX_DELEGATIONS, resolveProject = null,
} = {}) {
  if (!card || card.id === undefined || card.id === null) throw new CardDelegateError(400, '卡片编号缺失', 'CARD_ID_MISSING');
  if (card.state !== 'open') throw new CardDelegateError(409, '卡片不是开放状态，不能退回', 'CARD_NOT_OPEN');
  if (typeof postEvent !== 'function' || typeof resolveCard !== 'function') throw new CardDelegateError(500, '退回事务缺少事件或结案通道', 'MISSING_DEPS');

  const originId = String(card.originId ?? card.id);
  const revision = Number.isSafeInteger(card.revision) && card.revision > 0 ? card.revision : 1;
  const eventId = delegateEventId(card.id, revision);
  const existing = store.get(eventId);

  if (existing?.status === 'delegated') return { ...existing, ...(existing.result && typeof existing.result === 'object' ? existing.result : {}), ok: true, idempotent: true };
  if (existing?.status === 'event_accepted') {
    try { await resolveCard(card.id, DELEGATE_REASON); }
    catch (error) { throw new CardDelegateError(502, `调度事件已创建，但原卡结案失败：${error.message}；重试不会重复派发`, 'RESOLVE_FAILED'); }
    const record = store.set(eventId, { ...existing, status: 'delegated', closed: true });
    return { ...record, ...(existing.result && typeof existing.result === 'object' ? existing.result : {}), ok: true, idempotent: true };
  }

  if (!existing) {
    const successful = store.listByOrigin(originId).filter(record => record.status === 'delegated' || record.status === 'event_accepted');
    const nowMs = now().getTime();
    if (successful.some(record => nowMs - Date.parse(record.at) < cooldownMs)) throw new CardDelegateError(409, '卡片最近已退回，冷却期内不重复派发', 'DELEGATE_COOLDOWN');
    if (successful.length >= maxDelegations) throw new CardDelegateError(409, '同一卡片往返过多，触发循环检测', 'DELEGATE_LOOP');
  }

  const at = new Date(now().getTime()).toISOString();
  const base = { cardId: card.id, originId, revision, at, eventId };
  // 卡上没带 project（如 DAG worker 建的卡）时，从源 run 的 cwd 兜底，避免调度执行通道因缺项目资料空转。
  const fallbackProject = !card.project && typeof resolveProject === 'function' ? await resolveProject(card) : null;
  const project = card.project || fallbackProject || null;
  const projectSource = card.project ? 'card' : (fallbackProject ? 'run-cwd' : null);
  const event = {
    id: eventId,
    subject: delegateSubject(originId),
    type: 'scheduling.message',
    summary: `卡片退回调度：${card.title || card.id}`,
    detail: {
      kind: 'card.delegate',
      cardId: card.id,
      originId,
      revision,
      project,
      projectSource,
      title: card.title || '',
      text: card.text || '',
      options: Array.isArray(card.options) ? card.options : [],
      reason: DELEGATE_REASON,
      quality: validateCardQuality(card),
      requestedAt: at,
    },
  };
  event.detail = JSON.stringify(event.detail); // 中台要求 detail 为字符串（#89 同口径）

  store.set(eventId, { ...base, status: 'pending', event });
  let result;
  try { result = await postEvent(event); }
  catch (error) {
    store.set(eventId, { ...base, status: 'failed', error: error.message });
    throw error;
  }
  store.set(eventId, { ...base, status: 'event_accepted', result });
  try { await resolveCard(card.id, DELEGATE_REASON); }
  catch (error) { throw new CardDelegateError(502, `调度事件已创建，但原卡结案失败：${error.message}；重试不会重复派发`, 'RESOLVE_FAILED'); }
  const record = store.set(eventId, { ...base, status: 'delegated', result, closed: true });
  return { ...record, ...(result && typeof result === 'object' ? result : {}), ok: true, idempotent: false };
}

/**
 * 取消轮次的重派事件：复用原事件内容，换幂等键（:retryN），detail 写入重派原因供调度会话参考。
 * 原事件缺项目时走 resolveProject 兜底（与首次退回同一套 run→rule→cwd 链）；仍无项目则保留 null，
 * 由调用方决定不重派（必然同样失败，不空转）。没有原事件内容（旧记录）返回 null。
 */
export function buildDelegateRetryEvent(record, run, { resolveProject = null, now = () => new Date() } = {}) {
  const original = record?.event;
  if (!original || typeof original.id !== 'string' || typeof original.detail !== 'string') return null;
  let detail;
  try { detail = JSON.parse(original.detail); } catch { return null; }
  const attempt = (Number(record.retries) || 0) + 1;
  if (!detail.project && typeof resolveProject === 'function') {
    const project = resolveProject({ id: record.cardId });
    if (project) { detail.project = project; detail.projectSource = 'run-cwd'; }
  }
  const at = now().toISOString();
  detail.retry = {
    attempt,
    previousEvent: Number(record.result?.event) || null,
    previousRun: run?.run ?? run?.id ?? null,
    previousError: String(run?.summary || run?.error || '调度轮次被取消').slice(0, 300),
    retriedAt: at,
  };
  detail.requestedAt = at;
  return { ...original, id: `${original.id}:retry${attempt}`, detail: JSON.stringify(detail) };
}

// 调度重新升级：生成 revision+1 的新卡，链接原卡并携带证据与产品语言内容，避免原样重发同一卡。
export function buildEscalationCard({ source, background, reason, options, recommendation, evidence = [] } = {}) {
  if (!source || source.id === undefined || source.id === null) throw new CardDelegateError(400, '缺少原卡片', 'SOURCE_MISSING');
  const revision = (Number(source.revision) || 1) + 1;
  return {
    originId: source.originId ?? source.id,
    sourceCardId: source.id,
    revision,
    state: 'open',
    title: source.title,
    project: source.project,
    text: background,
    background,
    reason,
    options: Array.isArray(options) ? options : [],
    ...(recommendation ? { recommendation } : {}),
    evidence: Array.isArray(evidence) ? [...evidence] : [],
    createdAt: new Date().toISOString(),
  };
}
