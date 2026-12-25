// §6 调度会话 Hub 原生接线：kind=scheduling 会话由 Hub 事件/run 驱动。
// 本模块只做 Hub 侧事件适配，不派生任何私有 ACP 进程；normal/design 仍走既有 ACP 路径。
// 凭据只经 config 在服务端使用，绝不进入浏览器；不新增执行状态登记，状态从 Hub 事件读取。
import { loadConsoleConfig } from './config.mjs';
import { hubRequest, postSchedulingEvent, readSchedulingEvent } from './hub.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createHubCardReaders } from './hub-usage-db.mjs';

export const HUB_SCHEDULING_AGENT_LABEL = 'Hub 事项';

// #100：活跃 Hub 会话在 list（前端轮询）时的最小对账间隔；避免每次轮询都打 Hub。
export const HUB_RECONCILE_INTERVAL_MS = 5000;

export class HubSchedulingError extends Error {
  constructor(message, { status = 502, retryable = null, turnId = null } = {}) {
    super(message);
    this.name = 'HubSchedulingError';
    this.status = status;
    this.retryable = retryable === null ? (status >= 500 || status === 429) : Boolean(retryable);
    if (turnId) this.turnId = turnId;
  }
}

// #1147：核验 console-sessions 磁盘侧是否已标记关闭（<id>.hub.json closed:true 或主存档 <id>.json endStatus:'closed'）。
export function isHubSessionClosedOnDisk(archiveDir, sessionId) {
  if (!archiveDir || !sessionId) return false;
  const id = String(sessionId);
  try {
    const hub = JSON.parse(readFileSync(path.join(archiveDir, `${id}.hub.json`), 'utf8'));
    if (hub && hub.closed === true) return true;
  } catch { /* 无旁车或未落盘 */ }
  try {
    const main = JSON.parse(readFileSync(path.join(archiveDir, `${id}.json`), 'utf8'));
    if (main && (main.endStatus === 'closed' || main.status === 'closed' || main.closed === true)) return true;
  } catch { /* 无主存档或未落盘 */ }
  return false;
}

const safeMessage = error => String(error?.message || error || '未知错误').replace(/[\r\n]+/g, ' ');

// §6.2 事件与事项契约：subject = scheduling:<sessionUUID>；event.id = console:<sessionUUID>:turn:<monotonic-n>
export function schedulingSubject(sessionId) {
  return `scheduling:${sessionId}`;
}

export function schedulingEventId(sessionId, turn) {
  return `console:${sessionId}:turn:${turn}`;
}

// #89: 真实中台 POST /v1/events 只接受 id/type/subject/summary/detail/link。
// project/text 进 detail（worker 可解析的 JSON 字符串），summary 为首轮文本摘要；
// 续接语义由中台规则/事项承担，不属于事件字段（删除 resume）。
export function buildSchedulingEvent({ sessionId, turn, project, text } = {}) {
  const message = String(text ?? '');
  return {
    id: schedulingEventId(sessionId, turn),
    subject: schedulingSubject(sessionId),
    type: 'scheduling.message',
    summary: message.slice(0, 80) || `调度会话${project ? ` ${project}` : ''}`,
    detail: JSON.stringify({ project, text }),
  };
}

// 从事项里恢复已用的最大轮次（兼容旧事项形状）：lastEventId / events[].id / turn / eventCount 取最大，至少为 1。
// #92 起正常的重启恢复走 console-sessions 存档，不再读 /v1/matters；本函数只保留给旧形状解析。
export function matterTurn(sessionId, matter = {}) {
  const prefix = `console:${sessionId}:turn:`;
  const parse = id => {
    const text = String(id || '');
    if (!text.startsWith(prefix)) return 0;
    const n = Number(text.slice(prefix.length));
    return Number.isInteger(n) && n > 0 ? n : 0;
  };
  const ids = [matter.lastEventId, ...(Array.isArray(matter.events) ? matter.events.map(e => (typeof e === 'string' ? e : e?.id)) : [])];
  const counts = [matter.turn, matter.eventCount].map(Number).filter(n => Number.isInteger(n) && n > 0);
  return Math.max(1, ...ids.map(parse), ...counts);
}

// #92 真实 POST /v1/events 回 {event,duplicate,routed,paused}；event 是中台分配的数字事件 id。
// 旧的 {id,runId,state} 形状必须坚决拒绝，避免再次把字符串 id 当数字、把 undefined state 当 idle。
export function numericEventId(result) {
  const value = result?.event;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// #92 真实 GET /v1/events/<数字 id> 回 {event,routed,paused,runs:[{run,rule,state,...}]}。
// 会话状态与 runId 一律从 runs[0] 派生，POST 响应里没有这些信息。
export function readHubRun(payload) {
  const run = Array.isArray(payload?.runs) ? payload.runs[0] : null;
  if (!run || typeof run !== 'object') return null;
  return {
    runId: run.run ?? null, state: run.state ?? null, summary: typeof run.summary === 'string' ? run.summary : null,
    attempts: Number.isInteger(Number(run.attempts)) ? Number(run.attempts) : 0,
    error: typeof run.error === 'string' && run.error.trim() ? run.error.trim() : null,
  };
}

// 排队中的人话（2026-12-03 7968e181：排队 55 分钟 + 两次启动失败，界面只有「待复核」）。
// 启动失败重试时 Hub 仍是 queued，但 run 带 error 与 attempts——必须把原因说出来。
// 其余排队按可证实的顺序给原因（2026-12-09 主人反馈：容量 5、只跑 2 个任务就排队，界面却说
// 「worker 正在执行 2 个任务，空出后接单」，把「同一会话上一轮没结束」说成容量不足）：
//   同一会话（规则 + 事件 subject 相同，Hub 按 lane 串行）→ 同一规则正在跑另一条 → 容量已满 → 只说在等。
// 认不出的情况绝不猜成容量不足。只用固定字段（规则名、已跑分钟），不展示命令参数或输出。
export function queuedActivityText({ run, state, capacity = null, nowMs = Date.now() } = {}) {
  if (!run || run.state !== 'queued') return '';
  const firstLine = text => String(text).split('\n')[0].replace(/\s+/g, ' ').trim().slice(0, 160);
  if (run.error && run.attempts > 0) return `启动失败，等待第 ${run.attempts + 1} 次重试：${firstLine(run.error)}`;
  const runs = Array.isArray(state?.runs) ? state.runs : [];
  const claimed = runs.filter(item => item?.state === 'claimed' && Number(item.id) !== Number(run.runId));
  const minutesOf = item => {
    const minutes = Math.floor((nowMs - Date.parse(item.claimedAt)) / 60000);
    return Number.isFinite(minutes) && minutes > 0 ? `（已跑 ${minutes} 分钟）` : '';
  };
  const self = runs.find(item => Number(item?.id) === Number(run.runId)) || null;
  const subjects = new Set((Array.isArray(self?.events) ? self.events : []).map(item => item?.subject).filter(Boolean));
  const sameSession = self?.rule
    ? claimed.find(item => item.rule === self.rule && (Array.isArray(item.events) ? item.events : []).some(event => subjects.has(event?.subject)))
    : null;
  if (sameSession) return `排队中：这个会话的上一轮还在跑${minutesOf(sameSession)}，跑完自动接`;
  const sameRule = self?.rule ? claimed.find(item => item.rule === self.rule) : null;
  if (sameRule) return `排队中：规则「${sameRule.rule}」正在跑另一条${minutesOf(sameRule)}，跑完自动接`;
  if (Number.isSafeInteger(capacity) && capacity > 0 && claimed.length >= capacity) {
    return `排队中：本机同时在跑 ${claimed.length} 个任务（上限 ${capacity}），等有空位`;
  }
  return '排队中：等待本机 worker 接单';
}

// 事件已入库但不会有 run 的两种终态（Hub kernel/decide.ts：routed=接单规则，paused=被暂停而跳过的规则）。
// 只有 routed 为空、且 payload 形状完整（含 routed 数组）时才判定；runs 非空或形状不明一律返回 null，
// 交给调用方按「待复核」处理，绝不把读不清的状态说成失败。
export function hubEventBlockedReason(payload) {
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.routed)) return null;
  if (Array.isArray(payload.runs) && payload.runs.length) return null;
  if (payload.routed.length) return null;
  const paused = Array.isArray(payload.paused) ? payload.paused.filter(name => typeof name === 'string' && name) : [];
  if (paused.length) return `本轮没有派发：调度规则「${paused.join('」「')}」已暂停，消息已记录但被跳过。恢复规则后重发即可（输入未丢失）。`;
  return '本轮没有派发：中台没有接 scheduling.message 的规则（规则缺失或被改名），消息已记录但没有 worker 执行。请在管理后台恢复「调度会话执行」规则后重发。';
}

// #100 权威词表来源（只读核对，不复制实现）：中台 host/state.ts 的 tally/active 查询与
// 本仓库 src/dag-runtime.mjs 的 HUB_STATES —— queued / claimed / unknown / done / nothing / cancelled
// 是中台实际写入的 run.state；failed / refusal 为执行异常或被拒终态。其余 running/active/in_progress、
// completed/succeeded/idle 为兼容别名。终态（done/nothing/failed/refusal/...）绝不映射 running；
// 词表外的值一律 unknown，视图保持「待复核」可读，不编造完成或运行中。
const HUB_RUNNING_STATES = ['claimed', 'running', 'queued', 'active', 'in_progress'];
const HUB_ERROR_STATES = ['failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused'];
const HUB_IDLE_STATES = ['done', 'completed', 'succeeded', 'idle', 'nothing'];

export function mapHubStateToStatus(state) {
  if (HUB_RUNNING_STATES.includes(state)) return 'running';
  if (HUB_ERROR_STATES.includes(state)) return 'error';
  // done（有结果）与 nothing（本轮无事）都是完成语义 → idle，不再等待该 run。
  if (HUB_IDLE_STATES.includes(state)) return 'idle';
  return 'unknown';
}

// #100：done 与 nothing 同为 idle，但文案要区分「本轮无事」与「有结果」，
// 避免把「没事可做」误读成有产出。供需要细化展示的视图/存档取用；非完成态返回 null。
export function hubStateCompletionText(state) {
  if (state === 'nothing') return '本轮无事';
  if (state === 'done' || state === 'completed' || state === 'succeeded') return '已完成';
  return null;
}

// 默认 Hub 客户端：所有 HTTP 都经 hub.mjs 的固定路径允许列表，不暴露任意 URL 代理。
// 会话主路径只读本地 hub.db：最近 100 轮 + 全部在途轮次（附事件 subject）、开放卡片与规则行。
// 单次 <2ms，替代 5–60 秒的 /v1/state 全量读取；单条事件对账仍由 readStatus 走 /v1/events/<id>。
const LOCAL_RECENT_RUNS = 100;
const localDbs = new Map();
const unreadableDb = (file, cause) => Object.assign(
  new Error(`本地中台库不可读（${file}）：${cause?.message || cause}`),
  { code: 'USAGE_DB_UNREADABLE' },
);

function openLocalHubDb(root) {
  if (!root) return null;
  const cached = localDbs.get(root);
  if (cached) return cached;
  const file = path.join(root, 'hub.db');
  if (!existsSync(file)) return null; // 库尚未生成：不缓存缺失状态，下次自动接入
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
  } catch (error) {
    try { db?.close(); } catch { /* 未成功打开 */ }
    throw unreadableDb(file, error);
  }
  const entry = { db, cardReaders: createHubCardReaders(root) };
  localDbs.set(root, entry);
  return entry;
}

const toLocalRun = row => ({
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
  usage: (() => {
    if (typeof row.usage !== 'string' || !row.usage) return row.usage || null;
    try { return JSON.parse(row.usage); } catch { return null; }
  })(),
  events: [],
});

function attachRunEvents(db, runs) {
  if (!runs.length) return runs;
  const byRun = new Map();
  try {
    const ids = runs.map(run => run.id);
    const ph = ids.map(() => '?').join(',');
    const links = db.prepare(`SELECT json_extract(data,'$.run_id') AS run_id, json_extract(data,'$.event_id') AS event_id
      FROM projections WHERE collection = 'run_events' AND json_extract(data,'$.run_id') IN (${ph})`).all(...ids);
    const eventIds = [...new Set(links.map(link => Number(link.event_id)).filter(Boolean))];
    if (eventIds.length) {
      const events = db.prepare(`SELECT json_extract(data,'$.id') AS id, json_extract(data,'$.subject') AS subject
        FROM projections WHERE collection = 'events' AND json_extract(data,'$.id') IN (${eventIds.map(() => '?').join(',')})`).all(...eventIds);
      const byEvent = new Map(events.map(ev => [Number(ev.id), { id: Number(ev.id), subject: ev.subject || '' }]));
      for (const link of links) {
        const ev = byEvent.get(Number(link.event_id));
        if (!ev) continue;
        const list = byRun.get(Number(link.run_id)) || [];
        list.push(ev);
        byRun.set(Number(link.run_id), list);
      }
    }
  } catch { /* 事件关联失败不影响轮次状态本身 */ }
  for (const run of runs) run.events = byRun.get(run.id) || [];
  return runs;
}

// 供 /api/delegated-cards 旧式收口按 lane 定向读取退回轮次；库不可读显式抛错。
export async function readLocalRunsByLanes(config, lanes) {
  const subjects = [...new Set((Array.isArray(lanes) ? lanes : []).filter(Boolean))];
  if (!subjects.length) return [];
  const entry = openLocalHubDb(config?.root);
  if (!entry) return [];
  const ph = subjects.map(() => '?').join(',');
  const rows = entry.db.prepare(`SELECT data FROM projections WHERE collection = 'runs'
    AND json_extract(data,'$.lane') IN (${ph}) ORDER BY json_extract(data,'$.id') DESC LIMIT 200`).all(...subjects);
  return attachRunEvents(entry.db, rows.map(row => toLocalRun(JSON.parse(row.data))));
}

async function localRuleLines(root, db) {
  let rules = [];
  try { rules = JSON.parse(await readFile(path.join(root, 'rules.json'), 'utf8'))?.rules || []; } catch { /* 无规则文件则空表 */ }
  const pausedByName = new Map();
  try {
    for (const row of db.prepare("SELECT data FROM projections WHERE collection = 'pauses'").all()) {
      const item = JSON.parse(row.data);
      if (item?.name && (!item.until || Date.parse(item.until) > Date.now())) pausedByName.set(item.name, { reason: item.reason || '' });
    }
  } catch { /* 暂停表缺失不阻断会话资料 */ }
  return rules.filter(rule => rule?.name).map(rule => ({
    name: rule.name,
    types: Array.isArray(rule.when?.types) ? rule.when.types : [],
    every: rule.every || null,
    agent: rule.agent || null,
    paused: pausedByName.get(rule.name) || null,
  }));
}

async function readLocalSchedulingState(config) {
  const entry = openLocalHubDb(config?.root);
  if (!entry) return null;
  const active = entry.db.prepare(`SELECT data FROM projections WHERE collection = 'runs'
    AND json_extract(data,'$.state') IN ('queued','claimed','running','active','in_progress','unknown')`).all();
  const recent = entry.db.prepare(`SELECT data FROM projections WHERE collection = 'runs'
    ORDER BY json_extract(data,'$.id') DESC LIMIT ${LOCAL_RECENT_RUNS}`).all();
  const byId = new Map();
  for (const row of [...active, ...recent]) {
    const run = toLocalRun(JSON.parse(row.data));
    if (Number.isInteger(run.id) && !byId.has(run.id)) byId.set(run.id, run);
  }
  const runs = attachRunEvents(entry.db, [...byId.values()].sort((a, b) => a.id - b.id));
  const cards = await entry.cardReaders.readCards();
  return { runs, cards, lines: await localRuleLines(config.root, entry.db) };
}

const defaultHubClient = {
  async postEvent(config, event) { return postSchedulingEvent(config, event); },
  async readEvent(config, eventId) { return readSchedulingEvent(config, eventId); },
  async readState(config) { return hubRequest(config, '/v1/state'); },
  async cancelRun(config, runId) { return hubRequest(config, `/v1/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST', body: {} }); },
};

export class HubSchedulingSessionAdapter {
  constructor({ hubConfig = null, hubClient = defaultHubClient, now = () => new Date() } = {}) {
    this.hubConfig = hubConfig;
    this.hubClient = hubClient;
    this.now = now;
    // 本地幂等：同一 event.id 只向 Hub 投递一次，防重复轮次造成重复执行。
    this.posted = new Map();
    this.unroutedAttempts = new Map();
    this.pendingPayloads = new Map();
    this.loadedTurns = new Set();
  }

  #stateFile(turnId) {
    const root = this.#config().root;
    return root ? path.join(root, 'scheduling-delivery', `${createHash('sha256').update(turnId).digest('hex')}.json`) : null;
  }

  #loadTurn(turnId) {
    if (this.loadedTurns.has(turnId)) return;
    const file = this.#stateFile(turnId);
    if (file) {
      try {
        const state = JSON.parse(readFileSync(file, 'utf8'));
        if (state.turnId !== turnId || !Number.isSafeInteger(state.attempt) || state.attempt < 0) throw new Error('invalid delivery state');
        if (state.payload) this.pendingPayloads.set(turnId, state.payload);
        if (state.result) this.posted.set(turnId, state.result);
        this.unroutedAttempts.set(turnId, state.attempt);
      } catch (error) {
        if (error.code !== 'ENOENT') throw new HubSchedulingError('无法读取调度投递记录，已停止发送', { status: 503 });
      }
    }
    this.loadedTurns.add(turnId);
  }

  #saveTurn(turnId) {
    const file = this.#stateFile(turnId);
    if (!file) return;
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ turnId, attempt: this.unroutedAttempts.get(turnId) || 0,
        payload: this.pendingPayloads.get(turnId) || null, result: this.posted.get(turnId) || null }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch {
      throw new HubSchedulingError('无法保存调度投递记录，已停止发送', { status: 503 });
    } finally { try { unlinkSync(tmp); } catch { /* no temporary file */ } }
  }

  attemptFor(sessionId, turn) {
    const turnId = schedulingEventId(sessionId, turn);
    this.#loadTurn(turnId);
    return this.unroutedAttempts.get(turnId) || 0;
  }

  #config() {
    if (this.hubConfig) return this.hubConfig;
    try {
      this.hubConfig = loadConsoleConfig(process.env.AGENT_AUTOLOOP_HOME);
      return this.hubConfig;
    } catch (error) {
      throw new HubSchedulingError(`没有可用的中台配置，调度会话未接线：${safeMessage(error)}（输入已保留）`, { status: 503 });
    }
  }

  async postTurn({ sessionId, turn, project, text }) {
    const event = buildSchedulingEvent({ sessionId, turn, project, text });
    const turnId = event.id;
    this.#loadTurn(turnId);
    const payload = createHash('sha256').update(JSON.stringify(event)).digest('hex');
    const pending = this.pendingPayloads.get(turnId);
    if (pending && pending !== payload) throw new HubSchedulingError('上一条消息的投递结果尚不明确，重试内容不一致；请先核实原消息状态', { status: 409 });
    if (this.posted.has(turnId)) return this.posted.get(turnId);
    this.pendingPayloads.set(turnId, payload);
    this.#saveTurn(turnId);
    const attempt = this.unroutedAttempts.get(turnId) || 0;
    if (attempt) event.id = `${turnId}:retry:${attempt}`;
    let result;
    try {
      result = await this.hubClient.postEvent(this.#config(), event);
    } catch (error) {
      const clientStatus = error?.status;
      if (!pending && clientStatus >= 400 && clientStatus < 500) {
        this.pendingPayloads.delete(turnId);
        this.#saveTurn(turnId);
      }
      const reason = clientStatus === 404 || /规则|not\s*found|no match/i.test(safeMessage(error))
        ? '没有匹配的调度规则或规则未接线'
        : '中台不可用或调度未接线';
      const status = clientStatus >= 400 && clientStatus < 500 ? clientStatus : 502;
      throw new HubSchedulingError(`${reason}：${safeMessage(error)}（输入已保留，未派生本地进程）`, { status, turnId });
    }
    if (Array.isArray(result?.routed) && result.routed.length === 0) {
      this.unroutedAttempts.set(turnId, attempt + 1);
      this.pendingPayloads.delete(turnId);
      this.#saveTurn(turnId);
      const reason = Array.isArray(result.paused) && result.paused.length ? '匹配的调度规则已暂停' : '没有匹配的调度规则';
      throw new HubSchedulingError(`${reason}：消息已记录但未派发。恢复规则后请重新发送`, { status: 503, turnId });
    }
    this.posted.set(turnId, result);
    this.#saveTurn(turnId);
    return result;
  }

  // #92 读取 Hub 事件状态；失败必须抛出，交给调用方如实标成 unknown/待复核，
  // 绝不能吞成 null 让上层误以为「无 run / 会话消失」。
  async readState() {
    const client = this.hubClient?.readState;
    if (typeof client !== 'function') throw new HubSchedulingError('Hub 状态读取不可用', { status: 503 });
    try {
      const config = this.#config();
      const local = await readLocalSchedulingState(config);
      if (local) return local;
      return await client(config);
    }
    catch (error) {
      if (error instanceof HubSchedulingError) throw error;
      throw new HubSchedulingError(`读取 Hub 状态失败：${safeMessage(error)}`, { status: error?.status >= 400 && error.status < 600 ? error.status : 502 });
    }
  }

  async readStatus({ eventId }) {
    if (!eventId) return null;
    try { return await this.hubClient.readEvent(this.#config(), eventId); }
    catch (error) {
      if (error instanceof HubSchedulingError) throw error;
      throw new HubSchedulingError(`读取 Hub 事件状态失败（查 run）：${safeMessage(error)}`, {
        status: error?.status >= 400 && error.status < 600 ? error.status : 502,
      });
    }
  }

  async cancelRun(runId) {
    if (!runId) return;
    try { await this.hubClient.cancelRun(this.#config(), runId); }
    catch (error) { throw new HubSchedulingError(`取消 Hub run 失败：${safeMessage(error)}`, { status: 502 }); }
  }
}
