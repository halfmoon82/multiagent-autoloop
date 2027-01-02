// DAG 节点卡住发现（无模型）：读 dag-runs 根 run 的节点持续报错（控制器记的 errorSince/errorCount），
// 同一错误持续超过阈值时，给调度会话通道投一条 scheduling.message，交由调度方诊断与自愈。
// 只用中台原生 POST /v1/events；事件 ID 按「链 + 节点 + 首次报错时间」确定，中台对重复 ID 不重复执行，
// 普通卡住只唤醒一次；patchWait 按冷却间隔持续提醒，事件 ID 另带提醒序号。
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { hubRequest } from './hub.mjs';
import { createRunStore, isTerminal, ROOT_NODE, MAX_ATTEMPTS, belongsToRoot, effectiveAttempt, rootIdentity } from './dag-run.mjs';
import { reviveNode } from './dag-controller.mjs';
import { createBlockedEvidence, resolveDeliveryTarget, wakeDagControllers } from './dag-runtime.mjs';
import { readHubSnapshotState } from './card-closeout.mjs';

export const STALL_THRESHOLD_MS = 10 * 60 * 1000;
export const CLAIMED_STALL_THRESHOLD_MS = 30 * 60 * 1000; // claimed 是 worker 在跑，正常长任务可能超 10 分钟，阈值放宽到 30 分钟
// worker 存活证据窗口（2026-12-04）：claimed 超时告警的本意是「worker 接单但不交付」，但重活节点正常就要
// 30–60 分钟，只按时间判会反复误唤调度会话（当天同一条链 3 次，每次一整轮调度会话费用）。中台把「排队等
// 执行」和「正在跑」都报成 claimed，控制器只看得到时间；本机中台把每个轮次的 worker 运行目录写在
// <运行目录>/worker/runs/<轮次号>-<尝试>/，worker 在跑时输出文件持续刷新。因此用「该轮次 worker 目录里
// 最新文件时间」当存活证据：还在写就不算卡住，停滞超过窗口才叫醒调度会话核实。
// 跨机器部署（控制台与中台不同机）时找不到目录，一律按原口径上报，不把「看不到」当成「还活着」。
export const WORKER_ACTIVITY_WINDOW_MS = 15 * 60 * 1000;

export function createWorkerActivityProbe({ home, now = Date.now, windowMs = WORKER_ACTIVITY_WINDOW_MS, listingTtlMs = 60_000 } = {}) {
  if (!home) return () => null;
  const base = path.join(home, 'worker', 'runs');
  let listing = null;      // { at, byRun: Map<number, string[]> }
  const dirsFor = async id => {
    if (!listing || now() - listing.at > listingTtlMs) {
      const byRun = new Map();
      let names = [];
      try { names = await readdir(base); } catch { return null; }
      for (const name of names) {
        const hit = /^(\d+)-(\d+)$/.exec(name);
        if (!hit) continue;
        const key = Number(hit[1]);
        const list = byRun.get(key);
        if (list) list.push(name); else byRun.set(key, [name]);
      }
      listing = { at: now(), byRun };
    }
    return listing.byRun.get(id) || [];
  };
  // 返回 { active, at } —— at 是该轮次 worker 目录里最新文件时间；找不到任何记录返回 null（未知）。
  return async run => {
    const id = run?.hub?.hubRun;
    if (!Number.isInteger(id)) return null;
    const dirs = await dirsFor(id);
    if (!dirs) return null;
    if (!dirs.length) return { active: false, at: null };
    let newest = 0;
    for (const name of dirs) {
      const dir = path.join(base, name);
      try { const st = await stat(dir); if (st.mtimeMs > newest) newest = st.mtimeMs; } catch { /* 目录刚好被回收 */ }
      let files = [];
      try { files = await readdir(dir); } catch { files = []; }
      for (const file of files) {
        try { const st = await stat(path.join(dir, file)); if (st.mtimeMs > newest) newest = st.mtimeMs; } catch { /* 忽略 */ }
      }
    }
    if (!newest) return { active: false, at: null };
    return { active: now() - newest < windowMs, at: newest };
  };
}
export const BLOCKED_STALL_THRESHOLD_MS = 60 * 60 * 1000; // blocked 先由控制器证据复查自愈（秒级~分钟级），1 小时无人接手才是真孤儿
const ERROR_LIMIT = 600;
const SENT_LIMIT = 2000; // 已投递事件 ID 保留上限，超出丢弃最旧；防文件无界增长
const WAKE_HISTORY_PER_RUN = 20;
const WAKE_HISTORY_MAX_RUNS = 200;
export const RECENT_WAKE_SUMMARY_LIMIT = 5;
const DETAIL_MAX_BYTES = 4000;

// 唤醒去重表的唯一路径定义（卡住巡检与进度唤醒共用）：放在 run 目录「旁边」而非里面——
// run 目录下每个 *.json 都会被 listRuns 当作 run 读取，混入非 run 文件会让 DAG 控制器整体 fail closed（#181 回归）。
// 顺带迁移旧位置 <runs>/wake-sent.json：合并已投事件后删除，重启不重投。
export function wakeSentFile(directory) {
  const file = path.join(path.dirname(directory), `${path.basename(directory)}-wake-sent.json`);
  const legacy = path.join(directory, 'wake-sent.json');
  if (existsSync(legacy)) try {
    const ids = file => { try { const raw = JSON.parse(readFileSync(file, 'utf8')); const list = Array.isArray(raw) ? raw : raw?.sent; return Array.isArray(list) ? list.filter(id => typeof id === 'string') : []; } catch { return []; } };
    const merged = [...new Set([...(existsSync(file) ? ids(file) : []), ...ids(legacy)])];
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ sent: merged }), { mode: 0o600 });
    renameSync(tmp, file);
    rmSync(legacy, { force: true });
  } catch { /* 迁移失败不阻断启动：保留旧文件，下次启动再迁；去重表按新位置继续工作 */ }
  return file;
}

/** 已投递唤醒事件的持久化去重表：读文件惰性加载，add 时先重读磁盘合并再原子写回。
 *  解决「sent 只在进程内存、服务重启后重投同批 blocked/gated/完成事件」导致的重复烧钱。
 *  多个持有者（控制器进度唤醒 + 卡住巡检）共用同一文件：add 前先重读磁盘并合并，
 *  把别的持有者已写的事件也并进来，避免相互覆盖丢更新。写仍是 tmp+rename 原子替换。 */
export function createSentStore({ file, load = true } = {}) {
  const sent = new Set();
  const read = () => {
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const list = Array.isArray(raw) ? raw : raw?.sent;
      for (const id of Array.isArray(list) ? list : []) if (typeof id === 'string') sent.add(id);
    } catch { /* 文件损坏按空表处理，重启后靠中台按事件 ID 去重兜底 */ }
  };
  const write = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ sent: [...sent].slice(-SENT_LIMIT) }), { mode: 0o600 });
    renameSync(tmp, file);
  };
  if (load) read();
  return {
    has(id) { return sent.has(id); },
    values() { return sent.values(); },
    add(id) {
      if (sent.has(id)) return;
      read(); // 先并入别的持有者写进磁盘的 ID，减少同一文件两个写者的丢更新
      sent.add(id);
      if (sent.size > SENT_LIMIT) { const first = sent.values().next().value; sent.delete(first); }
      write();
    },
    size() { return sent.size; },
  };
}

// ── 三态投递持久化（批次 2b）──
// sent 只证明「中台收下了」（enqueued）；投递是否被消费（consumed）、是否已写入调度会话转录
// （sessionWritten）是另外两态，绝不在入 Hub 成功时假报为 true。deliveries 映射按 eventId 记，
// 持久化在 stall 状态文件（dag-runs 旁的 <目录名>-deliveries.json），重启不丢。
// 控制器与巡检器常是两份进程/实例共用同一文件，故每次写盘前先回读磁盘合并，避免互相覆盖丢记录。
export const DELIVERY_RECORD_LIMIT = 500;

export function deliveryRecordFile(directory) {
  return path.join(path.dirname(directory), `${path.basename(directory)}-deliveries.json`);
}

export function createDeliveryRecordStore({ file = null, load = true, now = Date.now, maxEntries = DELIVERY_RECORD_LIMIT } = {}) {
  const records = new Map(); // eventId -> record
  // 先取磁盘真值再叠加 patch：同一文件可能同时被控制器与巡检器两份实例持有，
  // 只信内存快照会把另一实例刚写的记录整条抹掉。
  const read = () => {
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const src = raw?.deliveries && typeof raw.deliveries === 'object' && !Array.isArray(raw.deliveries) ? raw.deliveries : {};
      for (const [id, rec] of Object.entries(src)) {
        if (typeof id === 'string' && id && rec && typeof rec === 'object') records.set(id, { ...rec, eventId: id });
      }
    } catch { /* 文件损坏按空表处理，投递成功与否以中台事件 ID 去重兜底 */ }
  };
  const write = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const trimmed = [...records.values()].slice(-maxEntries);
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, deliveries: Object.fromEntries(trimmed.map(rec => [rec.eventId, rec])) }, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } finally { try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* 已重命名或未写出 */ } }
  };
  if (load) read();
  return {
    get(eventId) {
      if (file) read();
      return records.get(eventId) || null;
    },
    all() {
      if (file) read();
      return [...records.values()];
    },
    size() { return records.size; },
    // 增量合并：只覆盖传入字段（undefined 跳过），没传的态保留旧值，便于回调实测后单独刷新。
    record(patch) {
      const eventId = patch?.eventId;
      if (typeof eventId !== 'string' || !eventId) return null;
      read();
      const prev = records.get(eventId) || {};
      const clean = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
      const next = { ...prev, ...clean, eventId, updatedAt: clean.updatedAt || prev.updatedAt || new Date(now()).toISOString() };
      records.set(eventId, next);
      while (records.size > maxEntries) records.delete(records.keys().next().value);
      write();
      return next;
    },
  };
}

function numericHubEventId(result) {
  const value = result?.event;
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function isHubRunId(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0;
  return typeof value === 'string' && /^(?:[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value));
}

// Hub 接收事件不等于 worker 已接单。只有读回事件中的 run 才记 consumed；
// 会话回执只经同项目的续接链写入，不能核实归属就保留待对账状态。
export async function reconcileDeliveryRecords({ deliveryStore, readStatus, schedulingSessions = null, now = Date.now, log = null } = {}) {
  if (!deliveryStore?.all) return { consumed: [], sessionWritten: [], errors: [] };
  const result = { consumed: [], sessionWritten: [], errors: [] };
  for (const record of deliveryStore.all()) {
    if (!record?.enqueued || (record.consumed && record.sessionWritten)) continue;
    let current = record;
    if (!current.consumed && Number.isSafeInteger(current.hubEventId) && typeof readStatus === 'function') {
      try {
        const status = await readStatus(current.hubEventId);
        const routed = Array.isArray(status?.runs) && status.runs.some(run => run && isHubRunId(run.run));
        if (routed) {
          current = deliveryStore.record({ eventId: current.eventId, consumed: true, consumedAt: new Date(now()).toISOString() });
          result.consumed.push(current.eventId);
        }
      } catch (error) {
        result.errors.push(String(current.eventId) + '：' + error.message);
        continue;
      }
    }
    if (!current?.consumed || current.sessionWritten || !current.targetSessionId || !current.project
      || typeof schedulingSessions?.deliverDagMessage !== 'function') continue;
    try {
      const delivered = await schedulingSessions.deliverDagMessage(current.targetSessionId, {
        text: 'DAG 唤醒已由中台接单（事件 ' + current.eventId + '）。' + (current.summary || '请查看本轮 DAG 状态。'),
        deliveryKey: 'dag-delivery:' + current.eventId,
        at: new Date(now()).toISOString(),
      }, { project: current.project });
      if (delivered?.delivered) {
        current = deliveryStore.record({ eventId: current.eventId, sessionWritten: true, sessionWrittenAt: new Date(now()).toISOString(), targetSessionId: delivered.targetSessionId || current.targetSessionId });
        result.sessionWritten.push(current.eventId);
      }
    } catch (error) { result.errors.push(String(current.eventId) + '：' + error.message); }
  }
  return result;
}

function deliveryEntryFromEvent(event, now, result = null) {
  const meta = event?._wakeMeta || {};
  const subject = event?.subject || null;
  // 唤醒目标优先取事件元数据里已解析好的存活会话；元数据缺失时退回 subject 上的 scheduling:<sid>。
  const targetSessionId = meta.live && meta.sessionId
    ? meta.sessionId
    : /^scheduling:([0-9a-f-]{36})$/i.exec(String(subject || ''))?.[1] || null;
  return {
    eventId: event?.id || null,
    // hubEventId 是对账唯一凭据（reconcileDeliveryRecords 拿它查 /v1/events/:id 推进 consumed）。
    hubEventId: numericHubEventId(result),
    subject,
    summary: String(event?.summary || '').slice(0, 160),
    project: meta.project || null,
    targetSessionId,
    continuedFrom: meta.continuedFrom || null,
    fallbackToRunSubject: meta.fallbackToRunSubject === true,
    // 入 Hub 成功只置 enqueued；consumed/sessionWritten 保持 false，除非回调实测更新。
    enqueued: true,
    consumed: false,
    sessionWritten: false,
  };
}

// 投递成功后落三态记录；传入 isEventConsumed / isSessionWritten / confirmDelivery 回调时按实测刷新，
// 探测失败保持未知（false），不假报。生产路径不传这些回调：consumed/sessionWritten 一律留给
// reconcileDeliveryRecords 用 Hub 事件回查与调度会话回执推进。记录失败只记日志，不影响投递结果。
function recordDeliveryState({ deliveryStore, event, result = null, now, isEventConsumed = null, isSessionWritten = null, confirmDelivery = null, log = null } = {}) {
  if (!deliveryStore?.record || !event?.id) return null;
  let entry = null;
  try {
    entry = deliveryStore.record(deliveryEntryFromEvent(event, now, result));
  } catch (error) {
    if (log) log(`[dag-delivery] 投递记录持久化失败 ${event.id}：${error.message}`);
    return null;
  }
  const patch = {};
  if (typeof isEventConsumed === 'function') {
    try {
      const consumed = isEventConsumed(event.id, event);
      if (typeof consumed === 'boolean') patch.consumed = consumed;
    } catch { /* 探测失败保持未知 */ }
  }
  if (typeof isSessionWritten === 'function') {
    try {
      const sessionWritten = isSessionWritten(event.id, event);
      if (typeof sessionWritten === 'boolean') patch.sessionWritten = sessionWritten;
    } catch { /* 探测失败保持未知 */ }
  }
  if (typeof confirmDelivery === 'function') {
    try {
      const confirmed = confirmDelivery({ ...entry, ...patch });
      if (confirmed && typeof confirmed === 'object') {
        for (const key of ['consumed', 'sessionWritten', 'enqueued']) {
          if (typeof confirmed[key] === 'boolean') patch[key] = confirmed[key];
        }
      }
    } catch { /* 确认钩子失败不影响记录 */ }
  }
  if (Object.keys(patch).length) {
    try { entry = deliveryStore.record({ eventId: event.id, ...patch, updatedAt: new Date(now).toISOString() }); } catch { /* 忽略 */ }
  }
  return entry;
}

// 错误原文可能带 URL 凭据、GitHub token 或 API key；进中台前抹掉。
export function redactError(text) {
  return String(text ?? '')
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{16,})\b/g, '***')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{16,}/gi, 'Bearer ***')
    .slice(0, ERROR_LIMIT);
}

// 唤醒历史文件（与 wakeSentFile 同口径）：放在 dag-runs 目录之外，避免 listRuns 误当 run 解析。
export function wakeHistoryFile(directory) {
  return path.join(path.dirname(directory), `${path.basename(directory)}-wake-history.json`);
}

function sanitizeWakeEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const id = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim().slice(0, 160) : null;
  const at = typeof entry.at === 'string' && entry.at ? entry.at : new Date().toISOString();
  const kind = String(entry.kind || 'wake').slice(0, 32);
  const nodeId = String(entry.nodeId || ROOT_NODE).slice(0, 80);
  const reason = redactError(entry.reason || '').replace(/\s+/g, ' ').trim().slice(0, 180);
  const signature = typeof entry.signature === 'string' && entry.signature.trim()
    ? redactError(entry.signature).trim().slice(0, 240)
    : null;
  return { ...(id ? { id } : {}), at, kind, nodeId, reason, ...(signature ? { signature } : {}) };
}

export function createWakeHistoryStore({ file = null, maxPerRun = WAKE_HISTORY_PER_RUN, maxRuns = WAKE_HISTORY_MAX_RUNS } = {}) {
  const byRun = new Map();
  const loadFromDisk = () => {
    if (!file || !existsSync(file)) return;
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'));
      const src = raw?.byRun && typeof raw.byRun === 'object' && !Array.isArray(raw.byRun) ? raw.byRun : {};
      for (const [runId, list] of Object.entries(src)) {
        if (!Array.isArray(list)) continue;
        const clean = list.map(sanitizeWakeEntry).filter(Boolean).slice(-maxPerRun);
        const existing = byRun.get(runId) || [];
        if (!existing.length) {
          byRun.set(runId, clean);
        } else {
          // 优先按事件 ID 合并磁盘与内存，避免多持有者互相覆盖或同时间戳不同事件被误去重；
          // 按时间升序稳定排序后再截断，避免内存里已被磁盘淘汰的旧条目排到末尾破坏最近记录与连续计数。
          const keyOf = e => (e.id ? `id:${e.id}\0${e.nodeId}` : `${e.at}\0${e.kind}\0${e.nodeId}\0${e.reason}`);
          const merged = new Map();
          for (const item of [...existing, ...clean]) merged.set(keyOf(item), item);
          const ordered = [...merged.values()].sort((a, b) => {
            const ta = Date.parse(a.at);
            const tb = Date.parse(b.at);
            return Number.isFinite(ta) && Number.isFinite(tb) ? ta - tb : 0;
          });
          byRun.set(runId, ordered.slice(-maxPerRun));
        }
      }
    } catch { /* 损坏历史按空表处理，不阻断唤醒 */ }
  };
  const writeToDisk = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const entries = [...byRun.entries()].slice(-maxRuns);
    const tmp = `${file}.tmp-${process.pid}-${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, byRun: Object.fromEntries(entries) }), { mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ }
    }
  };
  loadFromDisk();
  return {
    recent(runId, limit = RECENT_WAKE_SUMMARY_LIMIT) {
      if (!runId) return [];
      loadFromDisk();
      const list = byRun.get(runId) || [];
      return list.slice(-limit).map(({ at, kind, nodeId, reason }) => ({ at, kind, nodeId, reason }));
    },
    consecutiveCount(runId, nodeId, signature) {
      if (!runId || !nodeId || !signature) return 0;
      loadFromDisk();
      const list = (byRun.get(runId) || []).filter(item => item.nodeId === nodeId && item.signature);
      let count = 0;
      for (let i = list.length - 1; i >= 0; i -= 1) {
        if (list[i].signature === signature) count += 1;
        else break;
      }
      return count;
    },
    record({ eventId = null, runId, nodeId = ROOT_NODE, kind = 'wake', reason = '', signature = null, at = new Date().toISOString() } = {}) {
      if (!runId) return;
      loadFromDisk();
      const entry = sanitizeWakeEntry({ id: eventId || randomUUID(), at, kind, nodeId, reason, signature });
      if (!entry) return;
      const prev = byRun.get(runId) || [];
      byRun.delete(runId); // 移到末尾以保留最近活跃 run
      byRun.set(runId, [...prev, entry].slice(-maxPerRun));
      while (byRun.size > maxRuns) {
        const oldest = byRun.keys().next().value;
        byRun.delete(oldest);
      }
      try { writeToDisk(); } catch { /* 历史写盘失败不阻断唤醒 */ }
    },
  };
}

function extractVerifyFailedCases(source) {
  const cases = new Set();
  const add = raw => {
    const clean = redactError(String(raw ?? ''))
      .replace(/\s*\(\d+(?:\.\d+)?\s*(?:ms|s|m)\)\s*$/i, '')
      .replace(/^[^\s]*?\.worktrees\/dag-[^\s/'"),;]+\//, '')
      .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s'"),;]+/g, '<tmp>')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean && !/^failing tests:?$/i.test(clean)) cases.add(clean.slice(0, 120));
  };
  if (Array.isArray(source?.failedTests)) {
    for (const item of source.failedTests) add(item);
  }
  const text = typeof source === 'string'
    ? source
    : String(source?.tail || source?.summary || source?.stderr || source?.stdout || '');
  if (text) {
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let m = /^✖\s+(.+)$/.exec(trimmed);
      if (m) { add(m[1]); continue; }
      m = /^not ok\s+\d+\s*-\s*(.+?)(?:\s+#.*)?$/i.exec(trimmed);
      if (m) { add(m[1]); continue; }
      m = /^FAILED\s+([^\s]+)(?:\s+-.*)?$/.exec(trimmed);
      if (m) { add(m[1]); continue; }
      m = /^---\s+FAIL:\s+([^\s(]+)/.exec(trimmed);
      if (m) { add(m[1]); continue; }
      m = /^test\s+([^\s]+)\s+\.\.\.\s+FAILED$/i.exec(trimmed);
      if (m) { add(m[1]); continue; }
      m = /^●\s+(.+)$/.exec(trimmed);
      if (m) { add(m[1]); continue; }
    }
  }
  return [...cases].sort();
}

export function normalizeFailureReason(raw) {
  const redacted = redactError(String(raw ?? ''));
  if (!redacted.trim()) return '';
  return redacted
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<ts>')
    .replace(/\/(?:private\/)?(?:tmp|var\/folders)\/[^\s'"),;]+/g, '<tmp>')
    .replace(/\.worktrees\/dag-[^\s/'"),;]+/g, '.worktrees/<slot>')
    .replace(/\bdagrun-[a-z0-9]+-[0-9a-f]+\b/gi, '<run>')
    .replace(/\bHub\s+run\s+\d+\b/gi, 'Hub run <n>')
    .replace(/\bg\d+a\d+\b/gi, '<ga>')
    .replace(/\b(?:attempt|gen|generation|pid|port)\s*[:=#]?\s*\d+\b/gi, '<n>')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|sec|secs|seconds?|s|min|mins|minutes?)\b/gi, '<dur>')
    .replace(/(?:已|约|超过|在|第)?\s*\d+\s*(?:分钟|秒|小时|次)/g, '<dur>')
    .replace(/\b(?=[0-9a-f]{7,40}\b)(?:(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}|[0-9a-f]{12,40})\b/gi, '<sha>')
    .replace(/:\d+:\d+\b/g, ':<line>')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .slice(0, 240);
}

// Spec §2.4（#1590）：结构化瞬态字段优先——验证回执明确 timedOut===true 或带 signal 时，
// 归一为与 tail/summary 文本（耗时、pid、槽位路径噪声）无关的稳定瞬态签名，防止瞬态超时
// 在 stall 汇总、唤醒与连续同错判断中被普通文本误导或误归为无关错误；
// 严格口径与 dag-approach 的 isTransientFailure 对齐（timedOut===true || 非空 signal，不扩大到普通 exitCode）。
function transientFailureOf(verifyObj) {
  if (!verifyObj || typeof verifyObj !== 'object') return null;
  const timedOut = verifyObj.timedOut === true;
  const rawSignal = typeof verifyObj.signal === 'string' ? verifyObj.signal.trim() : '';
  const signal = rawSignal ? rawSignal.toLowerCase().replace(/[^a-z0-9+-]/g, '') : '';
  if (!timedOut && !signal) return null;
  const parts = [];
  if (timedOut) parts.push('timeout');
  if (signal) parts.push(`signal:${signal}`);
  const desc = [timedOut ? 'timedOut' : null, rawSignal ? `signal=${rawSignal}` : null].filter(Boolean).join('+');
  return {
    kind: 'verify',
    signature: `verify:transient:${parts.join('+')}`.slice(0, 240),
    label: `verify 瞬态失败（${desc}）`,
    cases: [],
  };
}

function isVerifyFailedObj(verifyObj) {
  return Boolean(
    verifyObj && typeof verifyObj === 'object'
    && (verifyObj.ok === false || (Number.isInteger(verifyObj.exitCode) && verifyObj.exitCode !== 0)
      || (Array.isArray(verifyObj.failedTests) && verifyObj.failedTests.length > 0)),
  );
}

// 失败签名归一：优先提取 verify 失败用例集合（排序去重，忽略顺序与耗时），其次归一 worker 回执或报错原因。
export function normalizeFailureSignature({ verifyResult = null, tests = null, reason = null, error = null } = {}) {
  const verifyObj = verifyResult || tests || null;
  const verifyFailed = isVerifyFailedObj(verifyObj);
  // 结构化瞬态优先：timedOut/signal 明确时走稳定瞬态签名，不再被失败用例或文本签名分流。
  if (verifyFailed) {
    const transient = transientFailureOf(verifyObj);
    if (transient) return transient;
  }
  const cases = verifyFailed
    ? extractVerifyFailedCases(verifyObj)
    : extractVerifyFailedCases(String(reason || error || ''));
  if (cases.length) {
    const shown = cases.slice(0, 5).join('、') + (cases.length > 5 ? ` 等 ${cases.length} 项` : '');
    return {
      kind: 'verify',
      signature: `verify:${cases.join('|')}`.slice(0, 240),
      label: `verify 失败用例（${shown}）`,
      cases,
    };
  }
  const raw = verifyFailed
    ? (verifyObj.tail || verifyObj.summary || reason || error || '')
    : (reason || error || '');
  const norm = normalizeFailureReason(raw);
  if (!norm) return { kind: null, signature: null, label: '', cases: [] };
  const label = redactError(String(raw)).replace(/\s+/g, ' ').trim().slice(0, 120);
  return {
    kind: verifyFailed ? 'verify' : 'reason',
    signature: `${verifyFailed ? 'verify' : 'reason'}:${norm}`.slice(0, 240),
    label,
    cases: [],
  };
}

function receiptFailureOf(run) {
  if (!run || typeof run !== 'object') return null;
  const verifyObj = run.verifyResult || run.tests || null;
  if (verifyObj && (verifyObj.ok === false || (Number.isInteger(verifyObj.exitCode) && verifyObj.exitCode !== 0) || verifyObj.failedTests?.length)) {
    return normalizeFailureSignature({ verifyResult: verifyObj });
  }
  const detail = run.appliedAdvance?.result?.detail;
  const outcome = run.outcome || run.appliedAdvance?.result?.outcome || null;
  if (outcome === 'failed' || outcome === 'rework') {
    const reason = detail?.tests || detail?.reason || detail?.error || detail?.malformedOutcome || outcome;
    return normalizeFailureSignature({ reason });
  }
  return null;
}

function childRunsOf(rootRun, nodeId, runs) {
  if (!rootRun || !nodeId || !Array.isArray(runs)) return [];
  return runs
    .filter(r => r && r.nodeId === nodeId && belongsToRoot(r, rootRun, runs))
    .sort((a, b) => (a.generation - b.generation) || (a.attempt - b.attempt));
}

function latestFailedReceiptReason(rootRun, nodeId, runs) {
  const children = childRunsOf(rootRun, nodeId, runs);
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const run = children[i];
    if (run.outcome === 'waiting') continue;
    const outcome = run.outcome || run.appliedAdvance?.result?.outcome || null;
    if (outcome === 'failed' || outcome === 'rework') {
      const detail = run.appliedAdvance?.result?.detail || {};
      const text = detail.tests || detail.reason || detail.error || detail.malformedOutcome || '';
      if (String(text).trim()) return String(text);
    }
    break;
  }
  return null;
}

function consecutiveAttemptStreak(rootRun, nodeId, signature, runs) {
  if (!signature || !rootRun || !nodeId || !Array.isArray(runs)) return 0;
  const children = childRunsOf(rootRun, nodeId, runs);
  let count = 0;
  for (let i = children.length - 1; i >= 0; i -= 1) {
    const run = children[i];
    if (run.outcome === 'waiting') continue;
    const sig = receiptFailureOf(run)?.signature || null;
    if (!sig) break;
    if (sig === signature) count += 1;
    else break;
  }
  return count;
}

const GENERIC_REASON_RE = /^(?:verify-failed|failed|rework|blocked_unknown|等待人工决策)$/i;

function resolveNodeFailureSignature({ rootRun, nodeId, fallbackError = '', verifyResult = null, tests = null, runs = null } = {}) {
  const node = rootRun?.publish?.nodes?.[nodeId] || null;
  const errStr = String(fallbackError || '').trim();
  const explicitVerify = verifyResult || tests || null;
  if (explicitVerify) {
    const sig = normalizeFailureSignature({ verifyResult: explicitVerify, reason: errStr });
    if (sig.signature) return sig;
  }
  const nodeVerify = node?.verifyResult || node?.tests || null;
  const nodeVerifyFailed = isVerifyFailedObj(nodeVerify);
  if (nodeVerifyFailed && (!errStr || GENERIC_REASON_RE.test(errStr))) {
    const sig = normalizeFailureSignature({ verifyResult: nodeVerify });
    if (sig.signature) return sig;
  }
  if (!errStr || GENERIC_REASON_RE.test(errStr)) {
    const receiptReason = latestFailedReceiptReason(rootRun, nodeId, runs);
    if (receiptReason) {
      const sig = normalizeFailureSignature({ reason: receiptReason });
      if (sig.signature) return sig;
    }
  }
  return normalizeFailureSignature({ error: errStr || node?.lastError || node?.gateReason || node?.blockedReason || '' });
}

function computeNodeRepeat({ rootRun, nodeId, current, runs = null, wakeHistory = null }) {
  if (!current?.signature || !nodeId || nodeId === ROOT_NODE) {
    return { count: 0, signature: current?.signature || null, label: current?.label || '' };
  }
  const priorWakes = wakeHistory?.consecutiveCount?.(rootRun?.runId, nodeId, current.signature) || 0;
  const wakeStreak = priorWakes + 1;
  const attemptStreak = consecutiveAttemptStreak(rootRun, nodeId, current.signature, runs);
  return {
    count: Math.max(wakeStreak, attemptStreak),
    signature: current.signature,
    label: current.label,
  };
}

function formatRepeatAnnotation(repeat) {
  if (!repeat || repeat.count < 2 || !repeat.label) return null;
  return `重复原因（第 ${repeat.count} 次）：${repeat.label}，先定位根因，勿原样重派`;
}

// 唤醒投递目标解析（批次 2b）：统一委托 dag-runtime 的 resolveDeliveryTarget，
// 它负责「原会话已续跑 → 存活后继」「跨项目冻结 → 拒投」「已关闭无后继」的判定。
// 返回 { sessionId, live, reason, continuedFrom, crossProject, closed, fallbackToRunSubject }：
// - live && sessionId：投 scheduling:<sessionId>（含续跑后继，continuedFrom 透传到事件元数据）；
// - crossProject：调用方必须拒绝投递（不得投往跨项目 scheduling:<sid>），记错留待下轮重试；
// - !live 且非 crossProject：保留兼容的 run 级 subject 兜底，但显式标记 fallbackToRunSubject。
function resolveWakeTarget(rootRun, { runtimeRoot = null, schedulingSessions = null, isSessionLive = null } = {}) {
  let delivery = null;
  try {
    delivery = resolveDeliveryTarget(rootRun, { runtimeRoot, schedulingSessions }) || {};
  } catch {
    delivery = {};
  }
  const crossProject = delivery.crossProject === true;
  const closed = delivery.closed === true;
  const rawSessionId = typeof delivery.sessionId === 'string' ? delivery.sessionId : null;
  // 非法 sessionId（含空白/路径分隔符）一律按无目标处理，不拼进 subject。
  const sessionId = rawSessionId && !/\s|[\\/]/.test(rawSessionId) ? rawSessionId : null;
  const continuedFrom = typeof delivery.continuedFrom === 'string' ? delivery.continuedFrom : null;
  // 只有明确判定可投（ok/continued）且 sessionId 有效才算存活；frozen（查无存档）等按不存活退回兜底。
  let live = Boolean(sessionId) && !crossProject && !closed
    && (delivery.reason === 'ok' || delivery.reason === 'continued');
  if (typeof isSessionLive === 'function' && live) {
    try {
      live = Boolean(isSessionLive(sessionId, { rootRun, runtimeRoot, schedulingSessions }));
    } catch {
      // 会话存活判定失败按不存活退回原路径，不丢唤醒。
      live = false;
    }
  }
  return {
    sessionId: crossProject ? null : sessionId,
    live,
    reason: delivery.reason || null,
    continuedFrom,
    crossProject,
    closed,
    fallbackToRunSubject: !live && !crossProject,
  };
}

function normalizeRecentWakes(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(-RECENT_WAKE_SUMMARY_LIMIT).map(item => ({
    at: typeof item?.at === 'string' ? item.at : null,
    kind: String(item?.kind || 'wake').slice(0, 32),
    nodeId: String(item?.nodeId || ROOT_NODE).slice(0, 80),
    reason: redactError(item?.reason || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  })).filter(item => item.reason);
}

function formatPriorWakeSummary(recentWakes) {
  if (!recentWakes.length) return null;
  const lines = recentWakes.map((item, idx) => `${idx + 1}. [${item.nodeId}/${item.kind}] ${item.reason}`);
  return `前情摘要（同链近 ${recentWakes.length} 次唤醒）：\n${lines.join('\n')}`;
}

function serializeBoundedDetail(payload, maxBytes = DETAIL_MAX_BYTES) {
  const copy = { ...payload };
  let out = JSON.stringify(copy);
  if (Buffer.byteLength(out) <= maxBytes) return out;
  if (Array.isArray(copy.recentWakes) && copy.recentWakes.length) {
    const trimmed = copy.recentWakes.map(item => ({ ...item, reason: item.reason.slice(0, 80) }));
    copy.recentWakes = trimmed;
    out = JSON.stringify(copy);
    while (Buffer.byteLength(out) > maxBytes && copy.recentWakes.length) {
      copy.recentWakes = copy.recentWakes.slice(1);
      out = JSON.stringify(copy);
    }
  }
  if (Buffer.byteLength(out) > maxBytes && typeof copy.reason === 'string') {
    copy.reason = copy.reason.slice(0, 160);
    out = JSON.stringify(copy);
  }
  if (Buffer.byteLength(out) > maxBytes && typeof copy.text === 'string') {
    let limit = Math.max(200, copy.text.length - Math.ceil((Buffer.byteLength(out) - maxBytes) / 1.5) - 32);
    while (Buffer.byteLength(out) > maxBytes && limit > 80) {
      copy.text = `${copy.text.slice(0, limit)}…`;
      out = JSON.stringify(copy);
      limit = Math.floor(limit * 0.8);
    }
  }
  return out;
}

export function findDagStalls(runs, { now = Date.now(), thresholdMs = STALL_THRESHOLD_MS } = {}) {
  const stalls = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (!node?.lastError || !Number.isFinite(node.errorSince)) continue;
      if (now - node.errorSince < thresholdMs) continue;
      // 仅当当前 lastError 本身是泛化失败标记（如 verify-failed）且节点存有失败验证回执时才透传 verifyResult；
      // 具体独立报错（如磁盘 ENOSPC）不得带入先前验证残留的 node.tests，防止签名与连续故障误判。
      const nodeVerify = node.verifyResult || node.tests || null;
      const attachVerify = GENERIC_REASON_RE.test(String(node.lastError).trim()) && isVerifyFailedObj(nodeVerify);
      stalls.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: node.state ?? null,
        since: node.errorSince, count: node.errorCount ?? 1, error: redactError(node.lastError),
        ...(attachVerify ? { verifyResult: nodeVerify } : {}) });
    }
  }
  return stalls;
}

// 「等待人工决策」（gated）节点：控制器已停住并释放槽位，但既不唤醒调度会话也不发卡——
// 没人接手就成为孤儿状态。这里把它也交给调度会话：以 gateAt（无则 now）为起点超过阈值即报，
// 同一节点同一 gateAt 只报一次（事件 id 含 since，中台按 id 去重）。
export function findDagGated(runs, { now = Date.now(), thresholdMs = STALL_THRESHOLD_MS } = {}) {
  const gated = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'gated' || node.todo) continue;
      // 兼容旧 run（没有 gateAt）：这类节点一律按已达阈值处理，避免新功能漏报。
      const since = Number.isFinite(node.gateAt) ? node.gateAt : 0;
      if (now - since < thresholdMs) continue;
      gated.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: 'gated',
        since, count: 1, error: node.gateReason || '等待人工决策' });
    }
  }
  return gated;
}

// 「claimed 接单后未回执」发现（无模型）：worker 已接单但长期没交付，控制器不会自动重试，
// 需要调度会话核实 worker 是否存活、必要时换打法重派。与「报错卡住」「gated」并列：
// 不是失败（不 gate），但长期没人接手值得调度方知道。
// since 用 updatedAt（claimed 迁移时间；中台排队期间控制器会刷新心跳，故也可能是最后心跳时间）；
// 同一节点同一 since 只报一次（事件 id 含 since，中台按 id 去重）。
export async function findDagClaimedStalls(runs, { now = Date.now(), thresholdMs = CLAIMED_STALL_THRESHOLD_MS, workerActivity = null } = {}) {
  const stalled = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'dev' && node?.state !== 'review') continue;
      // 只看本链（project+planId）的同 nodeId+role run，跨项目 nodeId 碰撞不误取。
      const latest = (runs || []).filter(r => belongsToRoot(r, run, runs) && r.nodeId === nodeId && r.role === node.state)
        .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0];
      // claimed = 已派给 worker 但还没回执；长期 claimed 才是「worker 接单但不交付」的卡住。
      // queued（run 已建未 claim）是控制器自身的短暂状态，几秒内就会被 claim，不算卡住。
      if (!latest || latest.status !== 'claimed') continue;
      const since = latest.updatedAt ? new Date(latest.updatedAt).getTime() : (latest.createdAt ? new Date(latest.createdAt).getTime() : null);
      if (!Number.isFinite(since)) continue;
      if (now - since < thresholdMs) continue;
      const queuedStall = Number(latest.hub?.queuedSinceMs) > 0;
      // 存活证据优先于时间：worker 还在写输出就是正常长任务，不叫醒调度会话（见 WORKER_ACTIVITY_WINDOW_MS）。
      let activity = null;
      if (typeof workerActivity === 'function') { try { activity = await workerActivity(latest); } catch { activity = null; } }
      if (activity?.active) continue;
      const idleMinutes = activity && Number.isFinite(activity.at) ? Math.max(0, Math.round((now - activity.at) / 60000)) : null;
      stalled.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: node.state,
        since, count: 1, claimedStall: true, queuedStall,
        error: queuedStall
          ? `Hub run ${latest.runId} 排队 ${Math.round((now - since) / 60000)} 分钟仍未被 worker 接单（心跳上限已过；控制器不会自动重试，请核实 worker 是否存活/规则与队列是否正常，必要时换打法重派）`
          : idleMinutes != null
            ? `Hub run ${latest.runId} 已 claimed ${Math.round((now - since) / 60000)} 分钟，worker 最后一次输出在 ${idleMinutes} 分钟前（疑似挂住；控制器不会自动重试，请核实 worker 是否存活，必要时换打法重派）`
            : `Hub run ${latest.runId} 已 claimed ${Math.round((now - since) / 60000)} 分钟，worker 接单后未回执（控制器不会自动重试，请核实 worker 是否存活，必要时换打法重派）` });
    }
  }
  return stalled;
}

// 「blocked 长期无人接手」发现（无模型）：blocked 节点没有待办、持续超过阈值——说明控制器
// 自愈与进度唤醒都没覆盖它（典型：控制台重启后进度唤醒去重表挡住边沿唤醒，调度会话再也没被叫醒，
// 2026-11-22 tab-swipe 卡死三天）。交给调度会话；同一阻塞段只报一次（事件 id 含 since=最新角色 run
// 的 updatedAt，复活换新 attempt 自然换新段再报）。
export function findDagBlockedDormant(runs, { now = Date.now(), thresholdMs = BLOCKED_STALL_THRESHOLD_MS } = {}) {
  const stalled = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'blocked' || node.todo) continue;
      const latest = (runs || []).filter(r => belongsToRoot(r, run, runs) && r.nodeId === nodeId && r.role === (node.blockedRole || 'dev'))
        .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0];
      if (!latest) continue;
      const since = latest.updatedAt ? new Date(latest.updatedAt).getTime() : null;
      if (!Number.isFinite(since)) continue;
      if (now - since < thresholdMs) continue;
      stalled.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: 'blocked',
        since, count: 1, blockedDormant: true,
        error: `节点 ${nodeId} 处于 blocked 已 ${Math.round((now - since) / 60000)} 分钟：控制器自愈与进度唤醒均未覆盖（可能重启后去重表挡住边沿唤醒），请读 dag-runs 定位根因并 revive（blocked-resolved/change-approach）或升级` });
    }
  }
  return stalled;
}

// 「waiting 静默停靠」兜底（#455 复审 P2-2）：缺 dueAt 或 dueAt 连续未推进转人工的 waiting 节点没有自动复活计划，
// 唯一通知是进入时一次边沿唤醒——notifyProgress 失败或控制台重启即永久丢失（blocked 的 dormant 兜底
// 就是同一事故教训）。这里按同口径扫描「waiting 且无 dueAtMs 且持续超阈值」，交调度会话接手。
// since 用 waiting.at（停靠时刻，持久化在节点上，重启不丢）；同一次停靠同一 since 只报一次。
export const WAITING_DORMANT_THRESHOLD_MS = BLOCKED_STALL_THRESHOLD_MS;
export function findDagWaitingDormant(runs, { now = Date.now(), thresholdMs = WAITING_DORMANT_THRESHOLD_MS } = {}) {
  const stalled = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'waiting' || node.todo) continue;
      // 已约自动复活的 waiting 由控制器 reviewWaiting 自管理，不属于静默停靠。
      if (Number.isFinite(node.waiting?.dueAtMs)) continue;
      const since = Number.isFinite(node.waiting?.at) ? node.waiting.at : null;
      if (!Number.isFinite(since) || now - since < thresholdMs) continue;
      stalled.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: 'waiting',
        since, count: 1, waitingDormant: true,
        error: `节点 ${nodeId} 停靠在 waiting 且无自动复活计划已 ${Math.round((now - since) / 60000)} 分钟（${node.waiting?.escalated ? 'dueAt 连续未推进已转人工' : '未给到期时间'}）：进入时的边沿唤醒可能已丢失，请核实等待条件后 revive 或升级` });
    }
  }
  return stalled;
}

// 「报告到期时间已过」的等待（2026-12-04 整合审阅事故）：worker 报 waiting 时写的到期时间在回执落地前
// 已经过去，控制器只能按 WAIT_MIN_PARK_MS 冷却重试，不会自己判断阻塞条件是否已解除；而原 dormant 扫描
// 只认「没有 dueAtMs 的等待」，于是这段时间无人值守。这里按 needsReview 标记在 15 分钟后叫醒调度会话
// 核实阻塞条件（PR 是否已合并、外部窗口是否已到），由调度方决定 revive 还是继续等——不自动烧 attempt。
export const WAITING_REVIEW_THRESHOLD_MS = 15 * 60 * 1000;
export function findDagWaitingNeedsReview(runs, { now = Date.now(), thresholdMs = WAITING_REVIEW_THRESHOLD_MS } = {}) {
  const stalled = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'waiting' || node.todo) continue;
      if (node.waiting?.needsReview !== true) continue;
      const since = Number.isFinite(node.waiting?.at) ? node.waiting.at : null;
      if (!Number.isFinite(since) || now - since < thresholdMs) continue;
      const farFuture = Number.isFinite(node.waiting?.dueAtMs) && node.waiting.dueAtMs > now;
      stalled.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId, state: 'waiting',
        since, count: 1, waitingReview: true,
        error: farFuture
          ? `等待报告的到期时间 ${node.waiting?.dueAt || '未知'} 距今超过 4 小时（远期停靠），等待理由需要核实（是否真为可核验外部等待，还是 worker 自助动作误报）`
          : `等待报告的到期时间 ${node.waiting?.dueAt || '未知'} 在回执落地时已过去，阻塞条件需要重新核实（PR 是否已合并、外部窗口是否已到）` });
    }
  }
  return stalled;
}

// 补丁等待短宽限：默认保留零登记查询口径，巡检同时覆盖已登记但尚未解除的 patchWait。
export const PATCH_WAIT_GRACE_MS = 5 * 60 * 1000;
export function findDagPatchWaitUnregistered(runs, { now = Date.now(), thresholdMs, includeRegistered = false } = {}) {
  const stalled = [];
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    for (const [nodeId, node] of Object.entries(run.publish?.nodes || {})) {
      if (node?.state !== 'waiting' || node.todo || node.waiting?.patchWait !== true) continue;
      const waitRunId = node.waiting.runId;
      const registered = (run.publish?.reworkPatches?.[nodeId] || []).filter(p => p && (!waitRunId || p.waitRunId === waitRunId));
      const waitingPatches = Array.isArray(node.waiting.patches) ? node.waiting.patches.filter(Boolean) : [];
      const patches = registered.length ? registered : waitingPatches;
      if (patches.length && !includeRegistered) continue;
      const since = Number.isFinite(node.waiting.parkedAt)
        ? node.waiting.parkedAt
        : (Number.isFinite(node.waiting.at) ? node.waiting.at : null);
      if (!Number.isFinite(since)) continue;
      const nodeGrace = Number.isFinite(node.waiting.unregisteredGraceMs) && node.waiting.unregisteredGraceMs >= 0
        ? node.waiting.unregisteredGraceMs : null;
      const graceMs = Number.isFinite(thresholdMs) ? thresholdMs : (nodeGrace ?? PATCH_WAIT_GRACE_MS);
      if (now - since < graceMs) continue;
      const anchor = String(node.waiting.anchorMainSha || node.waiting.reviewedBase || node.waiting.head || '').trim() || '未知';
      const rawReason = node.waiting.reason || node.waiting.statusReason || '';
      const mins = Math.max(1, Math.round((now - since) / 60000));
      const patchStatus = redactError(patches.length
        ? `${patches.map(p => `PR #${p.prNumber}（${p.state || '状态未知'}）`).join('、')}；${node.waiting.statusReason || '尚待控制器核实合并与审阅状态'}`
        : (node.waiting.statusReason || '尚未登记修复 PR（patches 为空）'));
      const signature = `patchWait:${since}:${createHash('sha256').update(JSON.stringify({
        waitRunId, patches, status: node.waiting.statusReason || '',
      })).digest('hex')}`;
      stalled.push({
        runId: run.runId,
        planId: run.planId,
        project: run.project,
        nodeId,
        state: 'waiting',
        since,
        count: 1,
        patchWait: true,
        patchWaitUnregistered: patches.length === 0,
        patchStatus,
        patchSignature: signature,
        anchorMainSha: anchor,
        error: redactError(`整合审阅节点 ${nodeId} 处于补丁等待（patchWait，锚点主干 ${anchor}）已满 ${mins} 分钟；${patchStatus}${rawReason ? `（${rawReason}）` : ''}`),
      });
    }
  }
  return stalled;
}

// 控制器心跳（2026-12-04）：控制器一轮 tick 是单飞的，某一步挂住（外部调用不返回、槽位恢复极慢）时
// 整个进程内的 DAG 一起停摆，publish 不再落盘，界面上只看到节点「不动」。dag-runtime 每轮成功后刷新
// 本 run 控制器锁文件的 mtime 作为心跳；超过阈值没更新即视为停摆，交调度会话核实。
// 2026-12-04 主人关注唤醒成本：正常槽位恢复最慢一两分钟，5 分钟容易误报；放宽到 10 分钟照样能发现真停摆。
export const CONTROLLER_HEARTBEAT_STALL_MS = 10 * 60 * 1000;
// 每条链两次唤醒的最小间隔：中台不可达/抖动时不会连环叫醒调度会话（同一故障本就有事件 ID 去重，
// 这里防的是「故障反复出现」，每次都是一整轮调度会话的费用）。
export const WAKE_COOLDOWN_MS = 30 * 60 * 1000;
export function findDagControllerStalled(runs, { directory, now = Date.now(), thresholdMs = CONTROLLER_HEARTBEAT_STALL_MS } = {}) {
  const stalled = [];
  if (!directory) return stalled;
  for (const run of runs || []) {
    if (!run || run.nodeId !== ROOT_NODE || isTerminal(run.status) || run.publish?.cancelRequested) continue;
    let mtimeMs;
    try { mtimeMs = statSync(path.join(directory, `${run.runId}.controller.lock`)).mtimeMs; } catch { continue; }
    if (!Number.isFinite(mtimeMs) || now - mtimeMs < thresholdMs) continue;
    stalled.push({ runId: run.runId, planId: run.planId, project: run.project, nodeId: ROOT_NODE, state: 'controller',
      since: mtimeMs, count: 1, controllerStalled: true,
      error: `控制器 ${Math.round((now - mtimeMs) / 60000)} 分钟没有推进（心跳停在 ${new Date(mtimeMs).toISOString()}），可能卡在某一轮 tick` });
  }
  return stalled;
}

const seg = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_');

// 状态变化唤醒：一轮 tick 里值得调度会话知道的变化（blocked/gated/整链完成），
// 合并成一条 scheduling.message，同一批变化只投一次；瞬时错误不叫醒（归卡住巡检）。
export function buildProgressEvent(rootRun, snapshot, options = {}) {
  const target = resolveWakeTarget(rootRun, options);
  const progress = Array.isArray(snapshot?.progress) ? snapshot.progress : [];
  const lines = progress.map(p => `${p.nodeId}: ${p.from ?? '?'} → ${p.to}`).join('、');
  const nodes = progress.map(p => p.nodeId);
  const reasonParts = [];
  const repeatedFailures = [];
  const recordedSignals = [];

  for (const item of progress) {
    const node = rootRun?.publish?.nodes?.[item.nodeId] || null;
    if (item.nodeId === ROOT_NODE) {
      reasonParts.push(`${item.nodeId}: ${item.from ?? '?'} → ${item.to}`);
      continue;
    }
    const rawReason = item.reason || node?.gateReason || node?.blockedReason || node?.lastError || node?.waiting?.reason || '';
    const part = rawReason
      ? `${item.nodeId}: ${item.from ?? '?'} → ${item.to}（${redactError(rawReason).slice(0, 120)}）`
      : `${item.nodeId}: ${item.from ?? '?'} → ${item.to}`;
    reasonParts.push(part);

    if (['blocked', 'gated', 'waiting'].includes(item.to)) {
      const current = resolveNodeFailureSignature({
        rootRun,
        nodeId: item.nodeId,
        fallbackError: rawReason,
        verifyResult: item.verifyResult,
        tests: item.tests,
        runs: options.runs,
      });
      const repeat = computeNodeRepeat({
        rootRun,
        nodeId: item.nodeId,
        current,
        runs: options.runs,
        wakeHistory: options.wakeHistory,
      });
      recordedSignals.push({ nodeId: item.nodeId, reason: current.label || part, signature: current.signature });
      if (repeat.count >= 2) {
        repeatedFailures.push({ nodeId: item.nodeId, count: repeat.count, signature: repeat.signature, reason: repeat.label });
      }
    }
  }

  const reason = redactError(reasonParts.join('；') || lines).slice(0, 300);
  const recentWakes = target.live
    ? null
    : normalizeRecentWakes(options.recentWakes ?? options.wakeHistory?.recent?.(rootRun.runId));
  const repeatLines = repeatedFailures.map(item =>
    `${item.nodeId}：${formatRepeatAnnotation({ count: item.count, label: item.reason })}`);
  const priorBlock = recentWakes?.length ? formatPriorWakeSummary(recentWakes) : null;

  const text = [
    `DAG 推进：链 ${rootRun.runId}（计划 ${rootRun.planId}）本轮有节点状态变化：${lines}。`,
    `根 run 状态 ${rootRun.status}；detail.progress 为本次变化明细。`,
    ...repeatLines,
    ...(priorBlock ? [priorBlock] : []),
    '请按调度契约接手：blocked/gated 节点定位根因后换打法或 revive、需要人决定的才升级；整条链完成（progress 含 __root__:done）则先核实收口（PR 合并、工作区回收），再产出主人可读的完成报告：计划名、节点与 PR、测试摘要、产物路径与校验和（无产物就写明无产物）、失败与返工记录（费用未上报按既有口径写明，字段缺失标未知，不编造）；把完成报告写入调度会话转录。「整条链完成」由控制器按根任务完成状态走既有独立通知路径投递，会话不要另发整链完成事件。报告写入后本轮结束。',
  ].join('\n');
  // 事件 ID 由进度内容派生：同一批变化重放幂等，换一批变化即新事件；进程重启也能自愈。
  const digest = createHash('sha1').update(JSON.stringify(progress)).digest('hex').slice(0, 12);
  const detailObj = {
    project: rootRun.project,
    runId: rootRun.runId,
    planId: rootRun.planId,
    ...(nodes.length === 1 ? { nodeId: nodes[0] } : {}),
    nodes,
    reason,
    text,
    progress,
    ...(repeatedFailures.length ? { repeatedFailures } : {}),
    ...(recentWakes !== null ? { recentWakes } : {}),
    // 续跑唤醒：透传后继会话是从哪个旧会话续来的，调度方可对上历史上下文。
    ...(target.continuedFrom ? { continuedFrom: target.continuedFrom } : {}),
  };
  const event = {
    id: `console:dag-progress:${seg(rootRun.runId)}:${digest}`,
    subject: target.live ? `scheduling:${seg(target.sessionId)}` : `scheduling:dag:${seg(rootRun.runId)}`,
    type: 'scheduling.message',
    summary: `DAG 推进：${rootRun.planId}`.slice(0, 80),
    detail: serializeBoundedDetail(detailObj),
  };
  Object.defineProperty(event, '_wakeMeta', {
    value: {
      runId: rootRun.runId,
      project: rootRun.project || null,
      kind: 'progress',
      reason,
      signals: recordedSignals.length ? recordedSignals : [{ nodeId: nodes[0] || ROOT_NODE, reason, signature: null }],
      // 投递目标元数据：crossProject 时调用方必须拒投；fallbackToRunSubject 标记 run 级兜底。
      sessionId: target.live ? target.sessionId : null,
      live: target.live === true,
      continuedFrom: target.continuedFrom || null,
      crossProject: target.crossProject === true,
      closed: target.closed === true,
      fallbackToRunSubject: target.fallbackToRunSubject === true,
    },
    enumerable: false,
  });
  return event;
}

export function createProgressNotifier({
  post,
  sent = new Set(),
  log = console.error,
  runtimeRoot = null,
  schedulingSessions = null,
  isSessionLive = null,
  wakeHistory = null,
  getRuns = null,
  now = Date.now,
  deliveryStore = null,
  confirmDelivery = null,
  isEventConsumed = null,
  isSessionWritten = null,
} = {}) {
  return async (rootRun, snapshot) => {
    if (!snapshot?.progress?.length) return;
    let runs = null;
    if (typeof getRuns === 'function') {
      try { runs = getRuns(); } catch { runs = null; }
    }
    const event = buildProgressEvent(rootRun, snapshot, {
      runtimeRoot,
      schedulingSessions,
      isSessionLive,
      wakeHistory,
      runs,
    });
    if (sent.has(event.id)) return;
    // 跨项目冻结会话：严禁把事件投往该跨项目 scheduling:<sid>；拒绝投递、记错、不入 sent，下轮重试。
    if (event._wakeMeta?.crossProject) {
      log(`[dag-progress] 拒绝投递：链 ${rootRun?.runId ?? event.id} 的授权会话属其他项目（cross_project），不跨项目唤醒，待下轮重试`);
      return;
    }
    try {
      const response = await post(event);
      sent.add(event.id);
      recordDeliveryState({ deliveryStore, event, result: response, now: now(), isEventConsumed, isSessionWritten, confirmDelivery, log });
      if (wakeHistory?.record && event._wakeMeta) {
        const at = new Date(now()).toISOString();
        for (const sig of event._wakeMeta.signals) {
          wakeHistory.record({
            eventId: event.id,
            runId: event._wakeMeta.runId,
            nodeId: sig.nodeId,
            kind: 'progress',
            reason: sig.reason || event._wakeMeta.reason,
            signature: sig.signature,
            at,
          });
        }
      }
    } catch (error) {
      log(`[dag-progress] 唤醒投递失败 ${rootRun?.runId ?? event.id}：${error.message}`);
    }
  };
}

function stallEventId(stall) {
  return `console:dag-stall:${seg(stall.runId)}:${seg(stall.nodeId)}:${stall.since}`;
}

export function buildStallEvent(stall, now = Date.now(), options = {}) {
  const rootRun = options.rootRun || stall.rootRun || (stall.authorizationBasis ? { runId: stall.runId, publish: { authorizationBasis: stall.authorizationBasis } } : null);
  const target = resolveWakeTarget(rootRun, options);
  const safeError = redactError(stall.error);
  const current = stall.patchWait
    ? { signature: stall.patchSignature, label: stall.patchStatus }
    : stall.controllerStalled
      ? normalizeFailureSignature({ error: safeError })
      : resolveNodeFailureSignature({
        rootRun,
        nodeId: stall.nodeId,
        fallbackError: safeError,
        verifyResult: stall.verifyResult,
        tests: stall.tests,
        runs: options.runs,
      });
  const repeat = options.repeat || (stall.patchWait && !options.wakeHistory
    ? { count: options.reminderCount || 1, signature: current.signature, label: current.label }
    : computeNodeRepeat({
      rootRun: rootRun || { runId: stall.runId },
      nodeId: stall.nodeId,
      current,
      runs: options.runs,
      wakeHistory: options.wakeHistory,
    }));
  const repeatLine = formatRepeatAnnotation(repeat);
  const recentWakes = target.live
    ? null
    : normalizeRecentWakes(options.recentWakes ?? options.wakeHistory?.recent?.(stall.runId));
  const priorBlock = recentWakes?.length ? formatPriorWakeSummary(recentWakes) : null;
  const minutes = Math.max(1, Math.round((now - stall.since) / 60000));
  const text = [
    `DAG 节点卡住：链 ${stall.runId}（计划 ${stall.planId}）的节点 ${stall.nodeId}（状态 ${stall.state ?? '未知'}）`,
    ...(stall.patchWait ? [
      `补丁等待第 ${options.reminderCount || 1} 次提醒；已停靠约 ${minutes} 分钟。当前补丁 PR 状态：${stall.patchStatus}`,
      ...(repeat.count >= 3 ? ['连续提醒 3 次或以上仍无进展，需要换打法：改派 Agent、换模型或拆小修复任务，勿原样重派。'] : []),
    ] : []),
    stall.controllerStalled
      ? `自 ${new Date(stall.since).toISOString()} 起控制器超过 ${minutes} 分钟没有推进（心跳未刷新），本进程内所有 DAG 可能一起停摆。`
      : stall.claimedStall
        ? `自 ${new Date(stall.since).toISOString()} 起 worker 已接单（claimed）超过 ${minutes} 分钟未回执，控制器不会自动重试。`
        : stall.patchWait
          ? `自 ${new Date(stall.since).toISOString()} 起整合审阅节点停靠在补丁等待（patchWait）已约 ${minutes} 分钟，控制器仍未核实全部补丁合入，需调度会话接手。`
          : stall.waitingReview
            ? `节点停在 waiting 已约 ${minutes} 分钟，回执报告的到期时间已过去或距今超过 4 小时（远期停靠）——阻塞条件可能已解除或等待理由不成立，控制器不会自己判断。`
            : stall.waitingDormant
              ? `自 ${new Date(stall.since).toISOString()} 起节点停靠在 waiting 且无自动复活计划（约 ${minutes} 分钟），控制器不会自动重派。`
              : `自 ${new Date(stall.since).toISOString()} 起同一错误已连续出现 ${stall.count} 次（约 ${minutes} 分钟），控制器每轮自动重试但没有进展。`,
    `错误原文：${safeError}`,
    ...(repeatLine ? [repeatLine] : []),
    ...(priorBlock ? [priorBlock] : []),
    '请按调度契约处理：先定位根因（读控制台 dag-runs 状态与相关源码/配置），工程问题自行修复或派 worker 修复并做最小验证；',
    '【工具与输出纪律】禁止循环调用 manage_task status 轮询（等待完成通知或一轮并行查完）；长命令输出重定向至 .tmp/ 只取失败关键行；读大文件先搜索定位再分段读。',
    stall.controllerStalled
      ? '先看控制台进程与控制台日志确认卡在哪一步（槽位恢复/外部调用/Hub 探测）；进程还在但一轮 tick 挂住时，重启控制台可恢复，但会中断正在跑的会话，须先记录影响并如实汇报。核实后本轮结束。'
      : stall.patchWait
        ? '请主调度会话立即接手：核对修复 PR 的审阅、CI 与合并状态；尚未登记则在隔离 worktree 开修复 PR 并经 sched.command 的 dag.register_patch 登记到 patches[]，修复合入后由控制器自动复审，或调用 POST /api/dag-runs/<runId>/revive（reason=change-approach）换打法。冷却后仍停靠将再次提醒。核实后本轮结束。'
        : stall.waitingReview
          ? '核实阻塞条件是否已满足：已满足则调用 POST /api/dag-runs/<runId>/revive（body 带 nodeId、reason=blocked-resolved）让控制器重派；未满足就说明下一步与预计时间，本轮不必 revive（同一次停靠只叫醒一次）。需要用户决策的升级发卡。核实后本轮结束。'
        : stall.state === 'gated'
      ? '修好后调用 POST /api/dag-runs/<runId>/revive（body 带 nodeId、reason=gated-resolved）让控制器换打法重派；只有用户掌握的凭据/授权才向用户提问。核实后本轮结束。'
      : stall.claimedStall
        ? '修好后需要调度方核实 worker 是否存活：存活则等其回执，失联/僵死则换打法重派（POST /api/dag-runs/<runId>/revive，reason=change-approach）。控制器不会自动重试 claimed run。只有用户掌握的凭据/授权才向用户提问。核实后本轮结束。'
        : stall.waitingDormant
          ? 'waiting（无自动复活计划）控制器不会自动重派：核实等待条件（dueAt/外部窗口）是否已满足，满足或需提前处理则调用 POST /api/dag-runs/<runId>/revive（body 带 nodeId、reason=blocked-resolved 或 change-approach）；需要用户决策的升级发卡。核实后本轮结束。'
          : stall.blockedDormant
            ? 'blocked 控制器不会自动重派：定位根因后调用 POST /api/dag-runs/<runId>/revive（body 带 nodeId、reason=blocked-resolved 或 change-approach）；需要用户决策的升级发卡。核实后本轮结束。'
            : '修好后控制器下一轮会自动重试，无需手工重派。只有用户掌握的凭据/授权才向用户提问。核实后本轮结束。',
  ].join('\n');
  const detailObj = {
    project: stall.project,
    runId: stall.runId,
    planId: stall.planId,
    nodeId: stall.nodeId,
    reason: safeError,
    text,
    ...(repeat.count >= 2 ? { repeat: { count: repeat.count, signature: repeat.signature, reason: repeat.label } } : {}),
    ...(recentWakes !== null ? { recentWakes } : {}),
    // 续跑唤醒：透传后继会话是从哪个旧会话续来的，调度方可对上历史上下文。
    ...(target.continuedFrom ? { continuedFrom: target.continuedFrom } : {}),
  };
  const event = {
    id: `${stallEventId(stall)}${stall.patchWait ? `:reminder:${options.reminderCount || 1}` : ''}`,
    subject: target.live ? `scheduling:${seg(target.sessionId)}` : `scheduling:dag-stall:${seg(stall.runId)}`,
    type: 'scheduling.message',
    summary: `DAG 节点卡住：${stall.nodeId}`.slice(0, 80),
    detail: serializeBoundedDetail(detailObj),
  };
  Object.defineProperty(event, '_wakeMeta', {
    value: {
      runId: stall.runId,
      project: stall.project || null,
      nodeId: stall.nodeId,
      kind: 'stall',
      reason: current.label || safeError,
      signature: current.signature,
      // 投递目标元数据：crossProject 时调用方必须拒投；fallbackToRunSubject 标记 run 级兜底。
      sessionId: target.live ? target.sessionId : null,
      live: target.live === true,
      continuedFrom: target.continuedFrom || null,
      crossProject: target.crossProject === true,
      closed: target.closed === true,
      fallbackToRunSubject: target.fallbackToRunSubject === true,
    },
    enumerable: false,
  });
  return event;
}

// sent 记本进程已被中台收下的事件 ID，避免每轮重复投递；进程重启后由中台按事件 ID 去重兜底。
export async function sweepDagStalls({
  runs,
  post,
  sent = new Set(),
  now = Date.now(),
  thresholdMs = STALL_THRESHOLD_MS,
  directory = null,
  cooldownMs = WAKE_COOLDOWN_MS,
  lastWoke = new Map(),
  workerActivity = null,
  runtimeRoot = null,
  schedulingSessions = null,
  isSessionLive = null,
  wakeHistory = null,
  patchWaitGraceMs = undefined,
  deliveryStore = null,
  confirmDelivery = null,
  isEventConsumed = null,
  isSessionWritten = null,
  log = () => {},
} = {}) {
  const result = { posted: [], errors: [] };
  const rootsById = new Map();
  for (const r of runs || []) {
    if (r && r.nodeId === ROOT_NODE) rootsById.set(r.runId, r);
  }
  const historyStore = wakeHistory || (directory ? createWakeHistoryStore({ file: wakeHistoryFile(directory) }) : null);
  // 冷却 + 合并：一轮巡检里同一条链只叫一次（多个节点/多种故障合并成第一条），且 30 分钟内不再叫第二次。
  // 代价是同一链的其他故障要等冷却过去才报；收益是正常抖动不会连环烧一轮调度会话。
  const cooled = runId => Number.isFinite(lastWoke.get(runId)) && now - lastWoke.get(runId) < cooldownMs;
  const deliver = async item => {
    let reminderCount;
    if (item.patchWait) {
      const baseId = stallEventId(item);
      reminderCount = sent.has(baseId) ? 2 : 1; // 兼容升级前已唤醒一次的固定 ID。
      for (const id of sent.values?.() || []) {
        if (!id.startsWith(`${baseId}:reminder:`)) continue;
        const ordinal = Number(id.slice(`${baseId}:reminder:`.length));
        if (Number.isSafeInteger(ordinal)) reminderCount = Math.max(reminderCount, ordinal + 1);
      }
    }
    // 历史记录已持久化：无论 patchWait 还是普通 stall（含 errorSince 刷新/控制器重启），同链 stall 冷却期内不重复唤醒。
    // 只认 kind==='stall'：同文件还记着 dag-runtime 的 progress 唤醒，不能让刚发过 progress 吞掉卡住告警。
    const recentForCooldown = historyStore?.recent?.(item.runId, WAKE_HISTORY_PER_RUN) || [];
    if (recentForCooldown.some(wake => wake.kind === 'stall' && now - Date.parse(wake.at) < cooldownMs)) return;
    const event = buildStallEvent(item, now, {
      rootRun: rootsById.get(item.runId) || null,
      runs,
      runtimeRoot,
      schedulingSessions,
      isSessionLive,
      wakeHistory: historyStore,
      reminderCount,
    });
    if (sent.has(event.id) || cooled(item.runId)) return;
    // 跨项目冻结会话：严禁把 stall 唤醒投往他项目 scheduling:<sid>；拒绝投递、记错留痕、不入 sent，下轮重试。
    if (event._wakeMeta?.crossProject) {
      result.errors.push(`${item.runId}/${item.nodeId}：授权会话属其他项目（cross_project），拒绝跨项目唤醒，待下轮重试`);
      return;
    }
    try {
      const response = await post(event);
      sent.add(event.id);
      result.posted.push(event.id);
      lastWoke.set(item.runId, now);
      recordDeliveryState({ deliveryStore, event, result: response, now, isEventConsumed, isSessionWritten, confirmDelivery, log });
      if (historyStore?.record && event._wakeMeta) {
        historyStore.record({
          eventId: event.id,
          runId: event._wakeMeta.runId,
          nodeId: event._wakeMeta.nodeId,
          kind: 'stall',
          reason: event._wakeMeta.reason,
          signature: event._wakeMeta.signature,
          at: new Date(now).toISOString(),
        });
      }
    } catch (error) {
      result.errors.push(`${item.runId}/${item.nodeId}：${error.message}`);
    }
  };
  for (const node of findDagControllerStalled(runs, { directory, now })) await deliver(node);
  for (const node of findDagPatchWaitUnregistered(runs, { now, includeRegistered: true, ...(patchWaitGraceMs !== undefined ? { thresholdMs: patchWaitGraceMs } : {}) })) await deliver(node);
  for (const node of findDagWaitingNeedsReview(runs, { now })) await deliver(node);
  for (const stall of findDagStalls(runs, { now, thresholdMs })) await deliver(stall);
  for (const node of await findDagClaimedStalls(runs, { now, thresholdMs: CLAIMED_STALL_THRESHOLD_MS, workerActivity })) await deliver(node);
  for (const node of findDagGated(runs, { now, thresholdMs })) await deliver(node);
  for (const node of findDagBlockedDormant(runs, { now })) await deliver(node);
  for (const node of findDagWaitingDormant(runs, { now })) await deliver(node);
  return result;
}

// 周期巡检器：同 chain-closeout 模式，显式 start 才轮询，句柄 unref，单轮不重叠。
export function createDagStallSweeper({ config, directory = path.join(config.root, 'dag-runs'), intervalMs = 5 * 60 * 1000,
  thresholdMs = STALL_THRESHOLD_MS, hub = hubRequest, fetchState, log = console.log, setTimer = setInterval, clearTimer = clearInterval,
  sent = null, workerActivity = undefined, selfHeal = true, inspectDelivery = inspectNodeDelivery, revive = null,
  blockedEvidence = null, schedulingSessions = null, isSessionLive = null, wakeHistory = null, deliveryStore = null,
  wake = null, dagControllers = null } = {}) {
  // worker 存活证据（本机中台才看得到）：默认读 <运行目录>/worker/runs/<轮次号>-*/ 的最新文件时间。
  const workerProbe = workerActivity === undefined ? createWorkerActivityProbe({ home: config.root }) : workerActivity;
  const store = createRunStore({ directory });
  // sent 与唤醒历史持久化到 dag-runs 旁的文件；服务重启不重投、退回路径保留近期唤醒前情。
  const sentStore = sent || createSentStore({ file: wakeSentFile(directory) });
  const historyStore = wakeHistory || createWakeHistoryStore({ file: wakeHistoryFile(directory) });
  const deliveryRecords = deliveryStore || createDeliveryRecordStore({ file: deliveryRecordFile(directory) });
  const post = event => hub(config, '/v1/events', { method: 'POST', body: event, auth: 'source' });
  const hasHub = Boolean(config?.hubUrl);
  const readHubEvent = hasHub ? eventNo => hub(config, `/v1/events/${encodeURIComponent(eventNo)}`, { auth: 'source' }) : null;
  const readHubState = hasHub ? (fetchState || (() => readHubSnapshotState(config, { hub, log: line => log(line) }))) : null;
  // 每条链最近一次唤醒时刻：跨轮次保留，30 分钟冷却才成立（进程重启重置，最坏是多叫一次）。
  const lastWoke = new Map();
  let timer = null; let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const deliveries = await reconcileDeliveryRecords({ deliveryStore: deliveryRecords, readStatus: readHubEvent, schedulingSessions, log });
      if (deliveries.errors.length) log(`[dag-delivery] 对账失败：${deliveries.errors.join('；')}`);
      if (selfHeal) {
        try {
          await sweepDagSelfHeal({
            store,
            directory,
            home: config?.root || null,
            post,
            sent: sentStore,
            readHubEvent,
            readHubState,
            inspectDelivery,
            revive,
            blockedEvidence,
            wake: signal => {
              if (typeof wake === 'function') wake(signal);
              else wakeDagControllers(dagControllers || config, signal);
            },
            log,
          });
        } catch (error) { log(`[dag-self-heal] 后台自愈巡检异常：${error.message}`); }
      }
      const result = await sweepDagStalls({
        runs: await store.readRuns(), post, sent: sentStore, thresholdMs, directory, lastWoke,
        workerActivity: workerProbe, runtimeRoot: config?.root || null,
        schedulingSessions, isSessionLive, wakeHistory: historyStore, deliveryStore: deliveryRecords, log,
      });
      for (const id of result.posted) log(`[dag-stall] 已唤醒调度会话：${id}`);
      if (result.errors.length) log(`[dag-stall] 投递失败（下轮重试）：${result.errors.join('；')}`);
    } catch (error) { log(`[dag-stall] 巡检失败：${error.message}`); }
    finally { running = false; }
  };
  return {
    tick,
    start() { if (timer) return; timer = setTimer(tick, intervalMs); timer.unref?.(); },
    stop() { if (timer) { clearTimer(timer); timer = null; } },
  };
}

const SELF_HEAL_HISTORY_LIMIT = 50;
const SELF_HEAL_HANDLED_LIMIT = 1000;
const SELF_HEAL_WAIT_MS = 30 * 60 * 1000;
const NON_HUB_BLOCKED_REASONS = new Set(['verify-changed-slot', 'artifact-missing', 'review-changed-slot']);

export function selfHealStateFile(directory) {
  return path.join(path.dirname(directory), `${path.basename(directory)}-self-heal.json`);
}

export function readSelfHealState(directory) {
  const empty = { incidents: {}, deadResumeIds: [], handledActions: [], handledRuns: [] };
  if (!directory) return empty;
  const file = selfHealStateFile(directory);
  if (!existsSync(file)) return empty;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      incidents: raw?.incidents && typeof raw.incidents === 'object' && !Array.isArray(raw.incidents) ? raw.incidents : {},
      deadResumeIds: Array.isArray(raw?.deadResumeIds) ? raw.deadResumeIds.filter(x => typeof x === 'string') : [],
      handledActions: Array.isArray(raw?.handledActions) ? raw.handledActions.filter(x => typeof x === 'string') : [],
      handledRuns: Array.isArray(raw?.handledRuns) ? raw.handledRuns.filter(x => typeof x === 'string') : [],
    };
  } catch { return empty; }
}

function writeSelfHealState(directory, state) {
  if (!directory) return;
  const file = selfHealStateFile(directory);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const trimmed = {
    incidents: state.incidents || {},
    deadResumeIds: [...new Set(state.deadResumeIds || [])].slice(-SELF_HEAL_HANDLED_LIMIT),
    handledActions: [...new Set(state.handledActions || [])].slice(-SELF_HEAL_HANDLED_LIMIT),
    handledRuns: [...new Set(state.handledRuns || [])].slice(-SELF_HEAL_HANDLED_LIMIT),
  };
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(trimmed, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } finally { try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ } }
}

function invalidateDeadContinuation(home, resumeId, { initialFailure = null, recoveryFailure = null } = {}) {
  if (!home || typeof resumeId !== 'string' || !resumeId.trim()) return;
  const dir = path.join(home, 'console-worker-continuations');
  const contFile = path.join(dir, `${resumeId}.json`);
  if (existsSync(contFile)) {
    const tmp = `${contFile}.${randomUUID()}.tmp`;
    try {
      const saved = JSON.parse(readFileSync(contFile, 'utf8'));
      writeFileSync(tmp, JSON.stringify({ ...saved, resumeInvalidated: true, initialFailure: saved.initialFailure || initialFailure, recoveryFailure }), { mode: 0o600 });
      renameSync(tmp, contFile);
    } catch { /* ignore */ }
    finally { try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* ignore */ } }
  }
}

export function inspectNodeDelivery({ rootRun, nodeRun, node } = {}) {
  const nodeId = nodeRun?.nodeId;
  const role = nodeRun?.role || 'dev';
  const slot = nodeRun?.slot ?? node?.slot ?? null;
  const baseDir = rootRun?.mirrorPath || rootRun?.project || null;
  const worktree = slot != null && baseDir ? path.join(baseDir, '.worktrees', `dag-${rootRun.runId}-slot-${slot}`) : null;
  const worktreeExists = Boolean(worktree && existsSync(path.join(worktree, '.git')));
  const registeredPr = (rootRun?.prs || []).find(pr => pr?.nodeId === nodeId && ['open', 'merged'].includes(pr?.state)) || null;
  const prUrl = registeredPr?.prUrl || node?.prUrl || null;
  let headCommit = node?.commit || null;
  let hasCommitAhead = false;
  let hasDirtyChanges = false;
  let dirtySummary = '';
  // 新槽位重派时 node.commit 是上一代交付，本轮基线以控制器冻结的 prepareBase 为准。
  const expectedBase = node?.prepareBase || node?.commit || rootRun?.baseCommit || null;
  if (worktreeExists) {
    try {
      headCommit = execFileSync('git', ['-C', worktree, 'rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5000 }).trim();
      const status = execFileSync('git', ['-C', worktree, '--no-optional-locks', 'status', '--porcelain=v1'], { encoding: 'utf8', timeout: 5000 });
      hasCommitAhead = Boolean(headCommit && expectedBase && headCommit !== expectedBase);
      hasDirtyChanges = Boolean(status.trim());
      dirtySummary = status.trim().split(/\r?\n/).filter(Boolean).slice(0, 8).join('; ');
    } catch { /* git 不可读时保守走 unstarted/ambiguous */ }
  }
  if (role === 'review') {
    if (registeredPr?.state === 'merged' || node?.codeReviewAccepted === true) {
      return { status: 'delivered', delivered: true, commit: node?.commit || headCommit, prUrl, worktree: worktreeExists ? worktree : null };
    }
    return { status: 'unstarted', delivered: false, commit: null, prUrl: null, worktree: worktreeExists ? worktree : null, worktreeGone: !worktreeExists };
  }
  const hasNewPr = Boolean(prUrl && !node?.commit);
  if ((hasNewPr || hasCommitAhead) && !hasDirtyChanges) {
    return { status: 'delivered', delivered: true, commit: headCommit, prUrl, worktree: worktreeExists ? worktree : null };
  }
  if (hasDirtyChanges) {
    return { status: 'ambiguous', delivered: false, commit: headCommit, prUrl, worktree, dirtySummary };
  }
  return { status: 'unstarted', delivered: false, commit: null, prUrl: null, worktree: worktreeExists ? worktree : null, worktreeGone: !worktreeExists };
}

export function buildMinimalSelfHealEvent({ rootRun, nodeRun, nodeId = nodeRun?.nodeId, initialFailure, recoveryFailure = null, evidenceRefs = {} }) {
  const nid = String(nodeId || nodeRun?.nodeId || 'unknown');
  const safeInitial = initialFailure ? { ...initialFailure, reason: redactError(initialFailure.reason || '') } : null;
  const safeRecovery = recoveryFailure ? { ...recoveryFailure, reason: redactError(recoveryFailure.reason || '') } : null;
  const payload = {
    project: rootRun.project,
    rootRunId: rootRun.runId,
    planId: rootRun.planId,
    nodeId: nid,
    role: nodeRun?.role || 'dev',
    runId: nodeRun?.runId || null,
    generation: nodeRun?.generation ?? 1,
    attempt: nodeRun?.attempt ?? 1,
    initialFailure: safeInitial,
    recoveryFailure: safeRecovery,
    evidenceRefs: {
      ...(evidenceRefs.worktree ? { worktree: evidenceRefs.worktree } : {}),
      ...(evidenceRefs.prUrl ? { prUrl: evidenceRefs.prUrl } : {}),
      ...(evidenceRefs.dagRunFile ? { dagRunFile: evidenceRefs.dagRunFile } : {}),
    },
  };
  const text = [
    `DAG 后台最小短轮接续：链 ${rootRun.runId}（计划 ${rootRun.planId}）节点 ${nid}（${payload.role} g${payload.generation}a${payload.attempt}）存在半截改动或状态不明，需核对证据后推进。`,
    safeInitial ? `首轮故障：${safeInitial.reason}` : '',
    safeRecovery ? `恢复故障：${safeRecovery.reason}` : '',
    `证据路径：${JSON.stringify(payload.evidenceRefs)}`,
  ].filter(Boolean).join('\n');
  const digest = createHash('sha1').update(JSON.stringify([
    rootRun.runId, nid, payload.runId, payload.generation, payload.attempt, safeInitial?.reason, safeRecovery?.reason,
  ])).digest('hex').slice(0, 12);
  return {
    id: `console:dag-selfheal:${seg(rootRun.runId)}:${seg(nid)}:${digest}`,
    subject: `scheduling:dag-selfheal:${seg(rootRun.runId)}`,
    type: 'scheduling.message',
    summary: `DAG 后台短轮自愈：${nid}`.slice(0, 80),
    detail: JSON.stringify({ ...payload, text }),
  };
}

export function parseActionTurnOutcome(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const result = entry.result && typeof entry.result === 'object' ? entry.result : null;
  const summary = String(entry.summary || entry.output || result?.error || entry.error || '');
  const rejectedMatch = /调度动作被拒\s+\d+\s+个：([A-Za-z0-9._-]+)：([\s\S]+)/.exec(summary);
  const failed = entry.ok === false
    || result?.ok === false
    || result?.conflict === true
    || Boolean(result?.error)
    || Boolean(rejectedMatch);
  if (!failed) return { ok: true };
  const action = String(entry.action || rejectedMatch?.[1] || 'sched.command').trim();
  const errorText = redactError(result?.error || rejectedMatch?.[2] || summary || '动作返回 ok:false');
  const nodeMatch = /节点\s+([A-Za-z0-9._-]+)\s+(?:当前状态|处于补丁等待)/.exec(errorText);
  const runIdMatch = /\b(dagrun-[a-z0-9]+-[0-9a-f]+)\b/i.exec(errorText);
  const params = entry.params && typeof entry.params === 'object' ? entry.params : {};
  return {
    ok: false,
    key: String(entry.key || entry.id || `${action}:${params.runId || runIdMatch?.[1] || ''}:${params.nodeId || nodeMatch?.[1] || ''}:${errorText.slice(0, 80)}`),
    action,
    runId: params.runId ? String(params.runId) : (entry.runId ? String(entry.runId) : (runIdMatch?.[1] || null)),
    nodeId: params.nodeId ? String(params.nodeId) : (nodeMatch?.[1] || null),
    requestedReason: params.reason ? String(params.reason) : null,
    conflict: Boolean(result?.conflict || /conflict|冲突/i.test(errorText)),
    error: errorText,
    at: entry.at || null,
  };
}

function collectFailedSchedActions(home, hubState = null) {
  const out = [];
  const seen = new Set();
  const push = raw => {
    const parsed = parseActionTurnOutcome(raw);
    if (!parsed || parsed.ok !== false || seen.has(parsed.key)) return;
    seen.add(parsed.key);
    out.push(parsed);
  };
  if (home) {
    const auditDir = path.join(home, 'sched-actions');
    if (existsSync(auditDir)) {
      let files = [];
      try { files = readdirSync(auditDir).filter(f => f.endsWith('.jsonl')).sort(); } catch { files = []; }
      for (const name of files.slice(-5)) {
        let lines = [];
        try { lines = readFileSync(path.join(auditDir, name), 'utf8').split(/\r?\n/); } catch { lines = []; }
        for (const line of lines) {
          if (!line.trim()) continue;
          try { push(JSON.parse(line)); } catch { /* skip broken line */ }
        }
      }
    }
    const processedDir = path.join(home, 'sched-actions-processed');
    if (existsSync(processedDir)) {
      let files = [];
      try { files = readdirSync(processedDir).filter(f => f.endsWith('.json')).sort(); } catch { files = []; }
      for (const name of files.slice(-50)) {
        try { push(JSON.parse(readFileSync(path.join(processedDir, name), 'utf8'))); } catch { /* ignore */ }
      }
    }
  }
  for (const run of hubState?.runs || []) {
    if (run?.state !== 'done') continue;
    if (run.rule !== '调度动作执行' && !/调度动作/.test(String(run.summary || ''))) continue;
    push({ key: `hub-run-${run.id ?? run.run}`, summary: run.summary, result: run.result });
  }
  return out;
}

function appendRootSelfHeal(store, rootRun, entry) {
  if (!store) return;
  const fresh = store.getRun(rootRun.runId);
  const prev = Array.isArray(fresh.publish?.selfHeals) ? fresh.publish.selfHeals : [];
  const selfHeals = [...prev, entry].slice(-SELF_HEAL_HISTORY_LIMIT);
  store.updateRun(rootRun.runId, { publish: { selfHeals } });
}

function parkNodeWaiting(store, rootRun, nodeId, { reason, now = Date.now(), role = 'dev', childStatus = null }) {
  const fresh = store.getRun(rootRun.runId);
  const nodes = structuredClone(fresh.publish?.nodes || {});
  const cur = nodes[nodeId] || {};
  const anchor = /quota|额度|频限/i.test(reason) ? 'quota-reset' : 'upstream';
  const dueAtMs = now + SELF_HEAL_WAIT_MS;
  const dueAt = new Date(dueAtMs).toISOString();
  // blocked_unknown 子轮不能由控制器 reviewWaiting 以 waiting-due 派生（状态机强制要求 blocked-resolved/change-approach），改由自愈巡检到期复活。
  const deferToSelfHeal = childStatus === 'blocked_unknown';
  nodes[nodeId] = {
    ...cur,
    state: 'waiting',
    todo: null,
    blockedRole: null,
    blockedReason: null,
    waiting: {
      anchor,
      dueAt,
      dueAtMs: deferToSelfHeal ? null : dueAtMs,
      // 不设 needsReview：15 分钟唤醒会抢在 30 分钟自愈复活前误报；自愈也失败时由 waiting dormant（无 dueAtMs 满 1 小时）兜底叫醒。
      ...(deferToSelfHeal ? { selfHealDueAtMs: dueAtMs } : {}),
      reason: redactError(reason),
      at: now,
      role: cur.gatedRole || cur.blockedRole || cur.waiting?.role || role,
      selfHeal: true,
    },
  };
  store.updateRun(rootRun.runId, { publish: { nodes } });
  return nodes[nodeId].waiting;
}

export async function sweepDagSelfHeal({
  store = null,
  runs = null,
  directory = store?.directory || null,
  home = null,
  post = async () => ({}),
  sent = new Set(),
  readHubEvent = null,
  readHubState = null,
  inspectDelivery = inspectNodeDelivery,
  revive = null,
  blockedEvidence = null,
  actionOutcomes = null,
  wake = null,
  dagControllers = null,
  now = Date.now(),
  log = () => {},
} = {}) {
  const effectiveStore = store || (directory ? createRunStore({ directory }) : null);
  const readRuns = () => effectiveStore ? (effectiveStore.readRuns?.() ?? effectiveStore.listRuns()) : (runs || []);
  const allRuns = await readRuns();
  const activeRoots = allRuns.filter(r => r && r.nodeId === ROOT_NODE && !isTerminal(r.status) && !r.publish?.cancelRequested);
  const summary = { receiptsSynthesized: [], freshRevives: [], shortTurns: [], actionEscalations: [], waitingParked: [], errors: [] };
  if (!activeRoots.length) return summary;

  const state = readSelfHealState(directory);
  const localActions = collectFailedSchedActions(home, null);
  let hubState = null;
  const hasBlockedOrGated = activeRoots.some(r => Object.values(r.publish?.nodes || {}).some(n => ['blocked', 'gated'].includes(n?.state)));
  if (!actionOutcomes && !localActions.length && hasBlockedOrGated && typeof readHubState === 'function') {
    try { hubState = await readHubState(); } catch { hubState = null; }
  }
  const failedActions = Array.isArray(actionOutcomes)
    ? actionOutcomes.map(parseActionTurnOutcome).filter(item => item && item.ok === false)
    : (hubState ? collectFailedSchedActions(home, hubState) : localActions);

  const runRevive = async (rootRun, nodeId, reason, evidence, { fromTerminalClaimed = false } = {}) => {
    if (typeof revive === 'function') {
      try {
        const out = await revive({ runId: rootRun.runId, nodeId, reason, evidence, store: effectiveStore, rootRun });
        if (out && out.ok === false) return out;
        return { ok: true, ...(out || {}) };
      } catch (error) {
        return { ok: false, error: redactError(error.message) };
      }
    }
    if (!effectiveStore) return { ok: false, error: '缺少 runStore，无法执行后台复活' };
    try {
      const freshRoot = effectiveStore.getRun(rootRun.runId);
      const node = freshRoot.publish?.nodes?.[nodeId];
      if (fromTerminalClaimed && node && !['blocked', 'gated', 'waiting'].includes(node.state)) {
        const nodes = structuredClone(freshRoot.publish?.nodes || {});
        nodes[nodeId] = { ...node, state: 'blocked', blockedRole: node.state === 'review' ? 'review' : 'dev' };
        effectiveStore.updateRun(freshRoot.runId, { publish: { nodes } });
      }
      const res = reviveNode(effectiveStore, effectiveStore.getRun(rootRun.runId), nodeId, reason, { evidence, at: now });
      return { ok: true, ...res };
    } catch (error) {
      return { ok: false, error: redactError(error.message) };
    }
  };

  // Pass 1：动作轮（sched.command）done 后真实返回回查（ok:false / conflict 时禁止停留在“命令已发出”）
  for (const failed of failedActions) {
    if (state.handledActions.includes(failed.key)) continue;
    let targetRoot = null;
    if (failed.runId) {
      targetRoot = activeRoots.find(r => r.runId === failed.runId);
    } else if (failed.nodeId) {
      // 审计无 runId 时只按 nodeId 唯一归属认领：多条在途链同名节点（跨项目）一律不猜，避免误改别的 DAG。
      const candidates = activeRoots.filter(r => r.publish?.nodes?.[failed.nodeId]);
      if (candidates.length > 1) { state.handledActions.push(failed.key); continue; }
      targetRoot = candidates[0] || null;
      // 早于该链创建的历史审计（首次部署回放最近 5 个 jsonl）不属于本链。
      const atMs = Date.parse(failed.at || '');
      const createdMs = Date.parse(targetRoot?.createdAt || '');
      if (targetRoot && Number.isFinite(atMs) && Number.isFinite(createdMs) && atMs < createdMs) targetRoot = null;
    }
    if (!targetRoot) continue;
    const nodeId = failed.nodeId || Object.keys(targetRoot.publish?.nodes || {}).find(id => failed.error.includes(id));
    if (!nodeId || !targetRoot.publish?.nodes?.[nodeId]) continue;
    state.handledActions.push(failed.key);

    const freshRoot = effectiveStore ? effectiveStore.getRun(targetRoot.runId) : targetRoot;
    const node = freshRoot.publish?.nodes?.[nodeId] || {};
    if (!['blocked', 'gated', 'waiting'].includes(node.state)) continue;
    if (node.state === 'waiting' && node.waiting?.patchWait) continue;

    const latestChild = (await readRuns())
      .filter(r => belongsToRoot(r, freshRoot, allRuns) && r.nodeId === nodeId)
      .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0] || null;
    const childKey = latestChild?.runId || 'no-child';
    const incidentKey = `${freshRoot.runId}:${nodeId}`;
    const prevIncident = state.incidents[incidentKey] || {};
    const initialFailure = prevIncident.initialFailure || latestChild?.hub?.initialFailure || {
      reason: redactError(node.gateReason || node.lastError || '节点执行异常未恢复'),
      state: node.state || null,
      runId: latestChild?.runId || null,
      at: new Date(now).toISOString(),
    };
    const recoveryFailure = {
      action: failed.action,
      requestedReason: failed.requestedReason || null,
      ok: false,
      conflict: Boolean(failed.conflict),
      reason: failed.error,
      at: failed.at || new Date(now).toISOString(),
    };
    const alreadyEscalated = prevIncident.escalatedChangeApproachFor === childKey;
    state.incidents[incidentKey] = {
      ...prevIncident,
      initialFailure,
      recoveryFailure,
      updatedAt: new Date(now).toISOString(),
    };
    if (effectiveStore && latestChild) {
      effectiveStore.updateRun(latestChild.runId, { hub: { initialFailure, recoveryFailure } });
    }

    const shouldTryChangeApproach = failed.requestedReason !== 'change-approach' && !failed.conflict && !alreadyEscalated;
    if (shouldTryChangeApproach) {
      const revived = await runRevive(freshRoot, nodeId, 'change-approach', `self-heal: ${failed.action} 返回 ok:false（${failed.error}），自动换打法恢复`);
      if (revived.ok) {
        state.incidents[incidentKey].escalatedChangeApproachFor = childKey;
        summary.actionEscalations.push({ runId: freshRoot.runId, nodeId, action: 'change-approach' });
        appendRootSelfHeal(effectiveStore, freshRoot, {
          at: new Date(now).toISOString(),
          nodeId,
          trigger: `${failed.action}:ok=false`,
          initialFailure,
          recoveryFailure,
          action: 'change-approach',
          ok: true,
          result: '动作轮返回 ok:false 后自动升级为 change-approach 恢复',
        });
        log(`[dag-self-heal] ${freshRoot.runId}/${nodeId} 动作 ${failed.action} 返回 ok:false，已自动切换 change-approach`);
        continue;
      }
      recoveryFailure.reason = redactError(`${failed.error}；change-approach 仍被拒：${revived.error}`);
    }

    if (effectiveStore) {
      // 是否延后到自愈巡检按等待角色的最新子轮判断：同代 dev/review 并存时 latestChild 可能是另一角色。
      const waitRole = node.gatedRole || node.blockedRole || node.waiting?.role || latestChild?.role || 'dev';
      const roleChild = (await readRuns())
        .filter(r => belongsToRoot(r, freshRoot, allRuns) && r.nodeId === nodeId && r.role === waitRole)
        .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0] || null;
      const waiting = parkNodeWaiting(effectiveStore, freshRoot, nodeId, {
        reason: recoveryFailure.reason,
        now,
        role: waitRole,
        childStatus: roleChild?.status || null,
      });
      summary.waitingParked.push({ runId: freshRoot.runId, nodeId, waiting });
      appendRootSelfHeal(effectiveStore, freshRoot, {
        at: new Date(now).toISOString(),
        nodeId,
        trigger: `${failed.action}:ok=false`,
        initialFailure,
        recoveryFailure,
        action: 'park-waiting',
        ok: true,
        result: `未恢复，已转入可核验 waiting（anchor=${waiting.anchor}, dueAt=${waiting.dueAt}）`,
      });
    }
  }

  // Pass 1b：blocked_unknown 转入的 selfHeal waiting 到期复活（使用状态机允许的 blocked-resolved / change-approach）
  {
    const currentRuns = await readRuns();
    for (const rootRun of activeRoots) {
      const freshRoot = effectiveStore ? effectiveStore.getRun(rootRun.runId) : rootRun;
      if (!freshRoot || isTerminal(freshRoot.status) || freshRoot.publish?.cancelRequested) continue;
      for (const [nodeId, node] of Object.entries(freshRoot.publish?.nodes || {})) {
        if (node?.state !== 'waiting' || node.todo || node.waiting?.selfHeal !== true) continue;
        if (!Number.isFinite(node.waiting?.selfHealDueAtMs) || now < node.waiting.selfHealDueAtMs) continue;
        const role = node.waiting.role || 'dev';
        const latestChild = currentRuns
          .filter(r => belongsToRoot(r, freshRoot, currentRuns) && r.nodeId === nodeId && r.role === role)
          .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0] || null;
        const reviveReason = latestChild && effectiveAttempt(currentRuns, latestChild) >= MAX_ATTEMPTS
          ? 'change-approach'
          : 'blocked-resolved';
        const revived = await runRevive(freshRoot, nodeId, reviveReason, `self-heal: 等待到期自动复活（dueAt ${node.waiting.dueAt}）`);
        if (revived.ok) {
          summary.freshRevives.push({ runId: freshRoot.runId, nodeId, reason: reviveReason });
          appendRootSelfHeal(effectiveStore, freshRoot, {
            at: new Date(now).toISOString(),
            nodeId,
            trigger: 'self-heal-waiting-due',
            initialFailure: state.incidents[`${freshRoot.runId}:${nodeId}`]?.initialFailure || null,
            recoveryFailure: state.incidents[`${freshRoot.runId}:${nodeId}`]?.recoveryFailure || null,
            action: `waiting-due:${reviveReason}`,
            ok: true,
            result: `等待窗口到期，已按 ${reviveReason} 自动排队恢复`,
          });
        }
      }
    }
  }

  // Pass 2：续接被拒 / 终态缺回执的零模型核对（跳过 gated 与满次尝试节点；blocked 复用控制器阻塞证据复查）
  const hubEventCache = new Map();
  const loadHubEvent = typeof readHubEvent === 'function'
    ? async eventNo => {
      const key = String(eventNo);
      if (hubEventCache.has(key)) return hubEventCache.get(key);
      const out = await readHubEvent(eventNo);
      hubEventCache.set(key, out);
      return out;
    }
    : null;
  const checkBlockedEvidence = typeof blockedEvidence === 'function'
    ? blockedEvidence
    : (loadHubEvent || typeof readHubState === 'function')
      ? createBlockedEvidence({
        config: {},
        request: async (_cfg, url) => {
          if (url === '/healthz' || url === '/v1/state') {
            if (typeof readHubState !== 'function') throw new Error('缺少 readHubState');
            return readHubState();
          }
          if (typeof url === 'string' && url.startsWith('/v1/events/')) {
            if (!loadHubEvent) throw new Error('缺少 readHubEvent');
            const rawId = decodeURIComponent(url.slice('/v1/events/'.length));
            const id = /^\d+$/.test(rawId) ? Number(rawId) : rawId;
            const out = await loadHubEvent(id);
            return {
              ...(out || {}),
              runs: Array.isArray(out?.runs)
                ? out.runs.map(r => r && typeof r === 'object'
                  ? { ...r, state: r.state === 'error' ? 'failed' : r.state === 'canceled' ? 'cancelled' : r.state }
                  : r)
                : [],
            };
          }
          throw new Error(`不支持的阻塞探测路径：${url}`);
        },
      })
      : null;

  if (loadHubEvent || checkBlockedEvidence) {
    const currentRuns = await readRuns();
    for (const rootRun of activeRoots) {
      const freshRoot = effectiveStore ? effectiveStore.getRun(rootRun.runId) : rootRun;
      if (!freshRoot || isTerminal(freshRoot.status) || freshRoot.publish?.cancelRequested) continue;
      for (const [nodeId, node] of Object.entries(freshRoot.publish?.nodes || {})) {
        if (!node || !['dev', 'review', 'blocked'].includes(node.state) || node.todo || node.verifying) continue;
        const isBlocked = node.state === 'blocked';
        if (isBlocked && NON_HUB_BLOCKED_REASONS.has(node.blockedReason)) continue;
        const role = node.state === 'review' ? 'review' : (isBlocked ? (node.blockedRole || 'dev') : 'dev');
        const latestChild = currentRuns
          .filter(r => belongsToRoot(r, freshRoot, currentRuns) && r.nodeId === nodeId && r.role === role)
          .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0];
        if (!latestChild) continue;
        if (latestChild.cancelReason === 'attempts-exhausted' || effectiveAttempt(currentRuns, latestChild) >= MAX_ATTEMPTS) continue;
        if (!isBlocked && latestChild.status !== 'claimed') continue;
        if (isBlocked && !['blocked_unknown', 'claimed', 'queued'].includes(latestChild.status)) continue;

        let evidenceDetail = '';
        if (isBlocked) {
          if (!checkBlockedEvidence) continue;
          let decision;
          try { decision = await checkBlockedEvidence({ root: freshRoot, nodeId, run: latestChild, node }); }
          catch { continue; }
          const stillBlocked = typeof decision === 'boolean' ? decision : decision?.blocked;
          if (stillBlocked !== false) continue;
          evidenceDetail = typeof decision === 'object' && decision ? String(decision.detail ?? decision.evidence ?? '').trim() : '';
        }

        let hubOut = null;
        if (latestChild.hub?.hubRunId && loadHubEvent) {
          try { hubOut = await loadHubEvent(latestChild.hub.hubRunId); }
          catch { if (!isBlocked) continue; }
        } else if (!isBlocked) {
          continue;
        }
        const hubRun = [...(hubOut?.runs || [])].sort((a, b) => (b.run || 0) - (a.run || 0))[0] || null;
        const hasAdvanceEvent = Boolean(hubRun && (hubRun.events || []).some(e => /\.advance$/.test(e?.type || '')));
        const hubFailed = Boolean(hubRun && ['failed', 'error', 'cancelled', 'canceled'].includes(hubRun.state));
        const hubDoneWithoutReceipt = Boolean(hubRun && ['done', 'nothing'].includes(hubRun.state) && !hasAdvanceEvent && latestChild.status === 'claimed');
        if (!isBlocked && !hubFailed && !hubDoneWithoutReceipt) continue;

        const runHandleKey = `${latestChild.runId}:${hubRun ? `${hubRun.run ?? 0}:${hubRun.state}` : 'blocked-resolved'}`;
        if (state.handledRuns.includes(runHandleKey)) continue;
        state.handledRuns.push(runHandleKey);

        const errMsg = redactError(hubRun?.error || hubRun?.summary || evidenceDetail || (hubDoneWithoutReceipt ? 'worker 终态缺少 advance 回执' : 'worker 执行失败'));
        const isResumeRejected = /requires a completed matching worker request|resume session is unavailable|resume is only supported/.test(errMsg);
        const incidentKey = `${freshRoot.runId}:${nodeId}`;
        const prevIncident = state.incidents[incidentKey] || {};
        const initialFailure = prevIncident.initialFailure || latestChild.hub?.initialFailure || {
          reason: redactError(node.lastError || node.gateReason || (isResumeRejected ? '首轮未留下可续接完成档案' : errMsg)),
          runId: latestChild.runId,
          hubRun: hubRun?.run ?? null,
          at: new Date(now).toISOString(),
        };
        const recoveryFailure = isResumeRejected || prevIncident.initialFailure
          ? { action: isResumeRejected ? 'worker-resume' : 'hub-turn', ok: false, reason: errMsg, at: new Date(now).toISOString() }
          : null;
        state.incidents[incidentKey] = { initialFailure, recoveryFailure, updatedAt: new Date(now).toISOString() };
        if (hubRun?.resume && isResumeRejected) {
          state.deadResumeIds.push(String(hubRun.resume));
          invalidateDeadContinuation(home, String(hubRun.resume), { initialFailure, recoveryFailure });
        }
        if (effectiveStore) {
          effectiveStore.updateRun(latestChild.runId, { hub: { initialFailure, ...(recoveryFailure ? { recoveryFailure } : {}) } });
        }

        const delivery = inspectDelivery({ rootRun: freshRoot, nodeRun: latestChild, node });
        if (delivery.status === 'delivered' && latestChild.status === 'claimed' && latestChild.expectedAdvanceId) {
          const receiptPayload = {
            advanceId: latestChild.expectedAdvanceId,
            runId: latestChild.runId,
            nodeId: latestChild.nodeId,
            role: latestChild.role,
            generation: latestChild.generation,
            attempt: latestChild.attempt,
            outcome: latestChild.role === 'review' ? 'accepted' : 'done',
            detail: latestChild.role === 'review'
              ? {
                ...(delivery.commit ? { head: delivery.commit } : {}),
                p0: 0,
                p1: 0,
                p2: 0,
                p3: 0,
                tests: 'self-heal: verified merged/approved review evidence without model call',
              }
              : {
                ...(delivery.prUrl ? { prUrl: delivery.prUrl } : {}),
                ...(delivery.commit ? { commit: delivery.commit } : {}),
                tests: 'self-heal: verified worktree/PR delivery evidence without model call',
              },
          };
          const advanceEvent = {
            id: latestChild.expectedAdvanceId,
            type: 'dag.node.advance',
            subject: `dag-${seg(nodeId)}`,
            summary: `后台零模型补回执：${nodeId} 已核验既有交付`,
            detail: JSON.stringify(receiptPayload),
          };
          await post(advanceEvent);
          if (effectiveStore) effectiveStore.advance(latestChild.runId, receiptPayload);
          if (isBlocked) await runRevive(freshRoot, nodeId, 'blocked-resolved', 'self-heal: 已核对既有交付并补齐回执');
          summary.receiptsSynthesized.push({ runId: freshRoot.runId, nodeId, childRunId: latestChild.runId, commit: delivery.commit, prUrl: delivery.prUrl });
          appendRootSelfHeal(effectiveStore, freshRoot, {
            at: new Date(now).toISOString(),
            nodeId,
            trigger: errMsg,
            initialFailure,
            recoveryFailure,
            action: 'zero-model-receipt',
            ok: true,
            result: `核对既有交付（commit=${delivery.commit || 'pr'}）后零模型补回执推进`,
          });
        } else if (delivery.status === 'unstarted') {
          if (effectiveStore && latestChild.status === 'claimed') {
            try { effectiveStore.cancel(latestChild.runId, { reason: 'attempts-exhausted' }); } catch { /* ignore */ }
          }
          const reviveReason = 'blocked-resolved';
          const reviveEvidence = isBlocked && evidenceDetail
            ? `self-heal: ${evidenceDetail}`
            : `self-heal: 确认未开始或槽位已回收（${errMsg}），零模型改开新会话`;
          let revived = { ok: false };
          if (isBlocked || typeof revive === 'function') {
            revived = await runRevive(freshRoot, nodeId, reviveReason, reviveEvidence, { fromTerminalClaimed: !isBlocked });
          } else if (effectiveStore) {
            const latestRoot = effectiveStore.getRun(freshRoot.runId);
            const nodes = structuredClone(latestRoot.publish?.nodes || {});
            const curNode = nodes[nodeId];
            if (curNode) {
              nodes[nodeId] = {
                ...curNode,
                todo: role === 'review'
                  ? { kind: 'review' }
                  : { kind: 'retry', reason: reviveReason, newSlot: false, role: 'dev' },
              };
              effectiveStore.updateRun(latestRoot.runId, { publish: { nodes } });
              revived = { ok: true };
            }
          }
          if (revived.ok) {
            summary.freshRevives.push({ runId: freshRoot.runId, nodeId, reason: reviveReason });
            appendRootSelfHeal(effectiveStore, freshRoot, {
              at: new Date(now).toISOString(),
              nodeId,
              trigger: errMsg,
              initialFailure,
              recoveryFailure,
              action: 'zero-model-fresh-session',
              ok: true,
              result: `确认未开始，已按 ${reviveReason} 零模型排队新会话（禁用失效续接）`,
            });
          }
        } else {
          const shortEvent = buildMinimalSelfHealEvent({
            rootRun: freshRoot,
            nodeRun: latestChild,
            nodeId,
            initialFailure,
            recoveryFailure,
            evidenceRefs: {
              worktree: delivery.worktree || null,
              prUrl: delivery.prUrl || null,
              dagRunFile: directory ? path.join(directory, `${freshRoot.runId}.json`) : null,
            },
          });
          if (!sent.has(shortEvent.id)) {
            await post(shortEvent);
            sent.add(shortEvent.id);
          }
          summary.shortTurns.push({ runId: freshRoot.runId, nodeId, eventId: shortEvent.id });
          appendRootSelfHeal(effectiveStore, freshRoot, {
            at: new Date(now).toISOString(),
            nodeId,
            trigger: errMsg,
            initialFailure,
            recoveryFailure,
            action: 'minimal-short-turn',
            ok: true,
            result: '存在半截未提交改动，已投递最小资料短轮（不含交互聊天历史）',
          });
        }
      }
    }
  }

  writeSelfHealState(directory, state);
  const wokenRoots = new Set();
  for (const item of [...summary.actionEscalations, ...summary.freshRevives, ...summary.receiptsSynthesized]) {
    if (item?.runId) wokenRoots.add(item.runId);
  }
  for (const rootRunId of wokenRoots) {
    const signal = { reason: 'self-heal-revive', rootRunId };
    try {
      if (typeof wake === 'function') wake(signal);
      else if (dagControllers) wakeDagControllers(dagControllers, signal);
    } catch { /* 唤醒异常不影响自愈结果 */ }
  }
  return summary;
}

// 链完成收口（无模型）：根 run 终结后，同一项目同计划里"仍非终态、已被更新的 run 取代"的旧 run
// 是派发中途失败的遗留尝试（如从未拿到 hubRunId 的 queued），占着"每项目一条活跃 DAG"的名额。
// 「已被取代」用与 STALE_RUN 同一条判定：同 nodeId+role 有 generation/attempt 更高的 run。
// 只动非终态且非最新的 run，活着的/最新的 run 一律不碰；cancelReason 记 superseded-by-later-attempt 可审计。
export function findStaleNonTerminalRuns(runs, { project, planId } = {}) {
  const all = (runs || []).filter(r => r && r.nodeId !== ROOT_NODE);
  const sameInstance = (a, b) => {
    const id = rootIdentity(a, runs);
    if (id) return id === rootIdentity(b, runs);
    // Rootless standalone legacy stores retain their historical retry behavior;
    // ambiguous children in a store with roots must not cancel one another.
    return !a.rootRunId && !b.rootRunId && !(runs || []).some(root => root.nodeId === ROOT_NODE && root.project === a.project && root.planId === a.planId);
  };
  // 「被取代」看全集：收官时取代者（最新 attempt）通常已 done，只盯非终态会永远找不到取代者。
  const isSuperseded = run => all.some(other =>
    other !== run && other.project === run.project && other.planId === run.planId
    && sameInstance(other, run)
    && other.nodeId === run.nodeId && other.role === run.role
    && (other.generation > run.generation || (other.generation === run.generation && other.attempt > run.attempt)));
  return all.filter(run => !isTerminal(run.status) && (project == null || run.project === project) && (planId == null || run.planId === planId) && isSuperseded(run));
}

// 收尾给定根 run 的孤儿。只在该根 run 已终结时调用（完成或取消）；返回被收尾的 runId 列表。
export function closeoutSupersededRuns(store, rootRunId, { reason = 'superseded-by-later-attempt', log = () => {} } = {}) {
  const root = store.getRun(rootRunId);
  if (!root || !isTerminal(root.status)) return [];
  const all = store.listRuns();
  const stale = findStaleNonTerminalRuns(all.filter(run => belongsToRoot(run, root, all)), { project: root.project, planId: root.planId });
  const closed = [];
  for (const run of stale) {
    try {
      // 只收尾能走 queued→cancelled 的孤儿；claimed/claimed 以上状态留给调度方核实 worker，不静默取消。
      if (run.status === 'queued' && !run.hub?.hubRunId && run.slot == null) {
        store.cancel(run.runId, { reason });
        closed.push(run.runId);
        log(`[dag-closeout] 收尾被取代的孤儿 run：${run.nodeId}:${run.role} gen${run.generation}att${run.attempt} ${run.runId}`);
      }
    } catch (error) { log(`[dag-closeout] 收尾 ${run.runId} 失败：${error.message}`); }
  }
  return closed;
}
