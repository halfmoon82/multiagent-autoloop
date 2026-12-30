// 调度会话存档：写穿 JSON 到 <AGENT_AUTOLOOP_HOME>/console-sessions/，
// 控制台重启后会话留档可回溯、可一键继续。只接受 UUID 文件名，加载做形状校验。
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createIncrementalDirCache } from './hub-state-cache.mjs';
import { archivedTaskTitleText, taskTitleSource } from './session-title.mjs';

export const ARCHIVE_STAMP = Symbol.for('autoloop.archive.stamp');
export const ARCHIVE_SEARCH_SUMMARY = Symbol.for('autoloop.archive.searchSummary');
export const ARCHIVE_SUMMARY = Symbol.for('autoloop.archive.summary');

export class ArchiveError extends Error {
  constructor(message, { status = 400 } = {}) { super(message); this.name = 'ArchiveError'; this.status = status; }
}

export const CONTINUATION_TURNS = 10;
const ARCHIVE_VERSION = 1;
const MAX_MESSAGE_BYTES = 4096;
const MAX_ARCHIVE_BYTES = 1024 * 1024;
const MAX_ARCHIVE_ARTIFACTS = 100;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const isArchiveId = value => ID_PATTERN.test(String(value || ''));
export const archiveTranscriptCount = record => (Array.isArray(record?.messages)
  ? record.messages.length
  : (Number.isInteger(record?.transcriptCount) && record.transcriptCount >= 0 ? record.transcriptCount : 0));

const SESSION_KINDS = ['normal', 'scheduling', 'design'];
const iso = value => (typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null);
const text = (value, max) => String(value ?? '').slice(0, max);
const collectionOf = (items, emptyReason) => ({
  items, empty: items.length === 0, reason: items.length ? null : emptyReason,
});

function normalizeArtifacts(list) {
  if (!Array.isArray(list)) return [];
  const byPath = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string') continue;
    const relPath = item.path.replace(/\\/g, '/').trim().slice(0, 500);
    if (!relPath || relPath.includes('\0')) continue;
    const rawSize = Number(item.size);
    const size = Number.isFinite(rawSize) && rawSize >= 0 ? Math.trunc(rawSize) : 0;
    const rawMtime = Number(item.mtimeMs);
    const turn = Number.isInteger(item.turn) && item.turn > 0 ? item.turn : null;
    byPath.set(relPath, {
      path: relPath,
      name: typeof item.name === 'string' && item.name.trim() ? text(item.name.trim(), 255) : path.basename(relPath),
      size,
      ...(Number.isFinite(rawMtime) && rawMtime >= 0 ? { mtimeMs: rawMtime } : {}),
      at: iso(item.at) || new Date(0).toISOString(),
      turn,
      ...(typeof item.kind === 'string' && item.kind ? { kind: text(item.kind, 40) } : {}),
      ...(item.overDownloadLimit === true ? { overDownloadLimit: true } : {}),
      ...(item.explicit === true ? { explicit: true } : {}),
      ...(typeof item.source === 'string' && item.source ? { source: text(item.source, 80) } : {}),
      ...(typeof item.label === 'string' && item.label ? { label: text(item.label, 120) } : {}),
      ...(typeof item.runId === 'string' && item.runId ? { runId: text(item.runId, 120) } : {}),
      ...(typeof item.planId === 'string' && item.planId ? { planId: text(item.planId, 120) } : {}),
      ...(typeof item.sha256 === 'string' && item.sha256 ? { sha256: text(item.sha256, 128) } : {}),
    });
    if (byPath.size >= MAX_ARCHIVE_ARTIFACTS) break;
  }
  return [...byPath.values()];
}

function normalizeRecord(input) {
  if (!input || typeof input !== 'object') throw new ArchiveError('存档内容不是对象');
  const id = String(input.id || '');
  if (!ID_PATTERN.test(id)) throw new ArchiveError(`存档 id 非法：${id || '空'}`);
  const messages = Array.isArray(input.messages) ? input.messages.map(message => ({
    role: message.switchDivider === true ? 'system' : message.role === 'user' ? 'user' : 'agent',
    ...(message.switchDivider === true ? { switchDivider: true } : {}),
    text: text(message.text, MAX_MESSAGE_BYTES),
    at: iso(message.at) || new Date(0).toISOString(),
  })) : [];
  return {
    version: ARCHIVE_VERSION,
    id,
    kind: SESSION_KINDS.includes(input.kind) ? input.kind : 'scheduling',
    planApproved: input.planApproved === true,
    platform: typeof input.platform === 'string' && input.platform ? input.platform.slice(0, 80) : null,
    project: text(input.project, 500),
    agent: text(input.agent, 120) || 'Codex ACP',
    prompt: text(input.prompt, 4000),
    taskTitle: text(archivedTaskTitleText(input.taskTitle), 160),
    taskTitleLocked: typeof input.taskTitleLocked === 'boolean' ? input.taskTitleLocked : Boolean(input.taskTitle),
    continuedFrom: ID_PATTERN.test(input.continuedFrom || '') ? input.continuedFrom : null,
    continuedTo: ID_PATTERN.test(input.continuedTo || '') ? input.continuedTo : null,
    messages,
    artifacts: normalizeArtifacts(input.artifacts),
    createdAt: iso(input.createdAt) || new Date().toISOString(),
    updatedAt: iso(input.updatedAt) || new Date().toISOString(),
    closedAt: iso(input.closedAt),
    endStatus: ['active', 'closed', 'error', 'interrupted'].includes(input.endStatus) ? input.endStatus : 'interrupted',
    truncated: input.truncated === true,
  };
}

function truncateMessages(record) {
  const encoded = JSON.stringify(record.messages);
  if (Buffer.byteLength(encoded) <= MAX_ARCHIVE_BYTES) return record;
  const messages = [...record.messages];
  while (messages.length > 1 && Buffer.byteLength(JSON.stringify(messages)) > MAX_ARCHIVE_BYTES) messages.shift();
  return { ...record, messages, truncated: true };
}

export class SessionArchive {
  #dirCache = null;
  #cachedLoad = null;
  #onTempFile = null;

  // retention 参数仅作兼容保留：已完成历史默认折叠、可查看，绝不按保留条数自动删除（2026-11-16 已确认决策 7）。
  constructor(root, { retention = null, now = () => new Date(), maxCachedFiles = 2048, onTempFile = null } = {}) {
    this.root = root ? path.join(root, 'console-sessions') : null;
    this.retention = retention;
    this.now = now;
    this.#onTempFile = typeof onTempFile === 'function' ? onTempFile : null;
    if (this.root) {
      this.#dirCache = createIncrementalDirCache({
        directory: this.root,
        isEntryFile: name => name.endsWith('.json') && ID_PATTERN.test(name.replace(/\.json$/, '')),
        failClosed: false,
        maxFiles: maxCachedFiles,
        parseFile: (contents, _name, stamp) => {
          const record = normalizeRecord(JSON.parse(contents));
          const searchSummary = archiveSearchSummary(record);
          Object.defineProperty(record, ARCHIVE_STAMP, { value: stamp, enumerable: false });
          Object.defineProperty(record, ARCHIVE_SEARCH_SUMMARY, { value: searchSummary, enumerable: false });
          Object.defineProperty(record, ARCHIVE_SUMMARY, { value: toArchiveSummary(record), enumerable: false });
          return record;
        },
      });
    }
  }

  #file(id) {
    if (!this.root || !ID_PATTERN.test(String(id || ''))) throw new ArchiveError('会话存档不存在', { status: 404 });
    return path.join(this.root, `${id}.json`);
  }

  #write(record) {
    if (!this.root) throw new ArchiveError('未配置运行目录，无法存档');
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    const file = this.#file(record.id);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    this.#onTempFile?.(tmp);
    try {
      writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } finally {
      try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ }
    }
    this.#dirCache?.invalidate(`${record.id}.json`);
    this.#cachedLoad = null;
  }

  async save(input) {
    this.#write(truncateMessages(normalizeRecord(input)));
  }

  async read(id) {
    const file = this.#file(id);
    let raw;
    try { raw = await readFile(file, 'utf8'); }
    catch { throw new ArchiveError('会话存档不存在', { status: 404 }); }
    let data;
    try { data = JSON.parse(raw); }
    catch { throw new ArchiveError('该存档文件已损坏'); }
    return normalizeRecord(data);
  }

  // markActive 仅在控制台启动恢复时开启：把上次异常退出留下的 active 标为 interrupted 并写回；
  // 日常列表查询必须关闭，否则在册会话的存档会每个轮询周期被翻转重写。
  async loadAllDetailed({ markActive = false } = {}) {
    const sessions = [];
    const errors = [];
    if (!this.root) return { sessions, errors };
    if (markActive) {
      let files;
      // 启动恢复须先标记旧 active 记录，再让并发列表读取。
      try { files = readdirSync(this.root).filter(name => name.endsWith('.json') && ID_PATTERN.test(name.replace(/\.json$/, ''))); }
      catch { return { sessions, errors }; }
      for (const name of files) {
        try {
          const file = path.join(this.root, name);
          const record = normalizeRecord(JSON.parse(readFileSync(file, 'utf8')));
          if (record.endStatus === 'active') {
            record.endStatus = 'interrupted';
            record.updatedAt = this.now().toISOString();
            try { this.#write(record); } catch { /* 写回失败只影响标记，不影响展示 */ }
          }
          sessions.push(record);
        } catch (error) {
          errors.push(`${name}：${error.message}`);
        }
      }
      this.#dirCache?.invalidate();
      this.#cachedLoad = null;
      sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
      return { sessions, errors };
    }

    let snap;
    try { snap = await this.#dirCache.read(); }
    catch { return { sessions, errors }; }
    if (this.#cachedLoad && this.#cachedLoad.revision === snap.revision) {
      return {
        sessions: [...this.#cachedLoad.sessions],
        errors: [...this.#cachedLoad.errors],
        revision: snap.revision,
      };
    }
    const sorted = [...snap.values].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const formattedErrors = snap.errors.map(({ name, error }) => `${name}：${error.message}`);
    this.#cachedLoad = { revision: snap.revision, sessions: sorted, errors: formattedErrors };
    return { sessions: [...sorted], errors: [...formattedErrors], revision: snap.revision };
  }

  async loadSummaries() {
    const { sessions, errors, revision } = await this.loadAllDetailed();
    return {
      sessions: sessions.map(record => record[ARCHIVE_SUMMARY] ?? toArchiveSummary(record)),
      errors,
      ...(revision !== undefined ? { revision } : {}),
    };
  }


  // 组装"继续调度"的首轮提示词：最近 N 轮转录 + 续跑指令。
  // missingSidecar：调用方标注旁车（搜索摘要等 sidecar 文件）缺失时传入；转录为空同样触发显式警示，
  // 避免续跑会话把臆测当历史上下文。
  async buildContinuation(id, { missingSidecar = false } = {}) {
    const record = await this.read(id);
    const turns = record.messages.slice(-CONTINUATION_TURNS);
    const transcript = turns.map(message => `【${message.role === 'user' ? '主人' : '调度会话'}】${message.text}`).join('\n');
    const noTranscript = turns.length === 0 || missingSidecar === true;
    return [
      `【会话续跑】这是此前调度会话（${record.id.slice(0, 8)}，项目 ${record.project}）的最近 ${turns.length} 条记录。`,
      noTranscript ? '【注意】无最近对话记录（或旁车缺失，勿臆测历史上下文）：请以仓库现状与首轮调度说明为准自行核实进度，不要编造此前对话内容。' : '',
      '请阅读本仓库 AGENTS.md 等资料后接着推进：先简要汇报上次中断时的状态与下一步计划，再继续执行。',
      record.prompt ? `【首轮调度说明】\n${record.prompt}` : '',
      transcript ? `【最近转录】\n${transcript}` : '',
    ].filter(Boolean).join('\n\n');
  }
}

// 移动端已归档会话视图模型（DAG 节点 sessions）：纯投影 helper，只读、不写存档、不创建会话。
// 缺失值留空、不编造转录或停止原因；上游文本全程是纯字符串，由调用方安全渲染。
const ARCHIVE_KIND_LABELS = { normal: '普通会话', scheduling: '调度会话', design: '设计会话' };
export const ARCHIVE_END_STATUS_LABELS = Object.freeze({
  active: '进行中', closed: '已停止', error: '异常中断', interrupted: '异常中断',
});
const archiveEndStatusLabel = value => ARCHIVE_END_STATUS_LABELS[value] || '未知';
const archiveProjectLabel = value => {
  const text = String(value ?? '').trim().replace(/[/\\]+$/, '');
  if (!text) return '';
  return text.split(/[/\\]/).filter(Boolean).pop() || text;
};
const validArchive = record => record && typeof record === 'object' && !Array.isArray(record)
  && ID_PATTERN.test(String(record.id || ''));

export function mobileArchiveSummaries(records = []) {
  return (Array.isArray(records) ? records : []).filter(validArchive).map(record => {
    const project = String(record.project ?? '').trim();
    const transcriptCount = archiveTranscriptCount(record);
    return {
      id: record.id,
      shortId: record.id.slice(0, 8),
      kind: SESSION_KINDS.includes(record.kind) ? record.kind : 'scheduling',
      kindLabel: ARCHIVE_KIND_LABELS[record.kind] || ARCHIVE_KIND_LABELS.scheduling,
      project,
      projectLabel: archiveProjectLabel(project),
      transcriptCount,
      endStatus: String(record.endStatus ?? '').trim() || null,
      endStatusLabel: archiveEndStatusLabel(record.endStatus),
      closedAt: iso(record.closedAt),
      continuedFrom: ID_PATTERN.test(record.continuedFrom || '') ? record.continuedFrom : null,
      truncated: record.truncated === true,
    };
  });
}

// 只读转录：role 只映射成展示名，文本逐字保留，调用方用 textContent 渲染。
export function mobileArchiveTranscript(record) {
  if (!validArchive(record)) return {
    id: null, empty: true, reason: '会话存档不存在或数据缺失', readOnly: true,
    messages: collectionOf([], '会话存档不存在或数据缺失'),
  };
  const project = String(record.project ?? '').trim();
  const messages = (Array.isArray(record.messages) ? record.messages : []).map(message => ({
    role: message?.role === 'user' ? '主人' : '会话',
    text: String(message?.text ?? ''),
    at: iso(message?.at) || '',
  }));
  return {
    id: record.id,
    shortId: record.id.slice(0, 8),
    project,
    projectLabel: archiveProjectLabel(project),
    kindLabel: ARCHIVE_KIND_LABELS[record.kind] || ARCHIVE_KIND_LABELS.scheduling,
    endStatus: String(record.endStatus ?? '').trim() || null,
    endStatusLabel: archiveEndStatusLabel(record.endStatus),
    transcriptCount: messages.length,
    readOnly: true,
    messages: collectionOf(messages, '暂无转录记录'),
  };
}

// 恢复上下文：通过既有 continue 端点「新建会话 + 注入最近 N 轮」，原存档记录始终保留。
export function mobileRestoreContext(record) {
  if (!validArchive(record)) return { originalId: null, keepsOriginal: true, injectedTurns: 0, command: null };
  const turns = archiveTranscriptCount(record);
  return {
    originalId: record.id,
    continuedFrom: record.id,
    kind: SESSION_KINDS.includes(record.kind) ? record.kind : 'scheduling',
    project: String(record.project ?? '').trim(),
    keepsOriginal: true,
    injectedTurns: Math.min(CONTINUATION_TURNS, turns),
    command: `POST /api/scheduling-sessions/${record.id}/continue`,
  };
}

// 会话搜索用的只读归档摘要：只取存档里已有的元数据（首轮提示词、首条/末条智能体回复的开头），
// 不遍历全文转录、不写存档、不引入索引。取不到时返回 summary 为空串，由调用方降级并如实标注。
const SUMMARY_MAX = 240;
const oneLine = value => String(value ?? '').replace(/\s+/g, ' ').trim();
export function archiveSearchSummary(record) {
  const hasMessages = Array.isArray(record?.messages);
  if (!hasMessages && record?.searchSummary && typeof record.searchSummary === 'object') {
    const title = (oneLine(record.searchSummary.title) || oneLine(archivedTaskTitleText(record?.taskTitle)) || oneLine(taskTitleSource(record?.prompt))).slice(0, 120);
    const summary = oneLine(record.searchSummary.summary || '').slice(0, SUMMARY_MAX);
    return { title, summary };
  }
  const messages = hasMessages ? record.messages : [];
  const firstUser = messages.find(message => message?.role === 'user' && message.text);
  const lastAgent = [...messages].reverse().find(message => message?.role !== 'user' && message?.text);
  const title = (oneLine(archivedTaskTitleText(record?.taskTitle)) || oneLine(taskTitleSource(firstUser?.text || record?.prompt))).slice(0, 120);
  const summary = oneLine(lastAgent?.text || '').slice(0, SUMMARY_MAX);
  return { title, summary };
}

export function toArchiveSummary(record) {
  if (!record || typeof record !== 'object') return record;
  const { messages: _messages, ...rest } = record;
  const transcriptCount = archiveTranscriptCount(record);
  let summaryPatch;
  if (record.summaryError === true) {
    summaryPatch = { summaryError: true };
  } else {
    try { summaryPatch = { searchSummary: record[ARCHIVE_SEARCH_SUMMARY] ?? archiveSearchSummary(record) }; }
    catch { summaryPatch = { summaryError: true }; }
  }
  const summary = { ...rest, transcriptCount, ...summaryPatch };
  if (record[ARCHIVE_STAMP]) {
    Object.defineProperty(summary, ARCHIVE_STAMP, { value: record[ARCHIVE_STAMP], enumerable: false });
  }
  return summary;
}

// design:resume-platform-dropdown / design:resume-no-fallback
// 继续调度的平台决策：选了平台以选的为准；没选则用管理后台平台，要求已开启分档。
// 不回退存档里记录的旧平台；所选平台不可用时由 start 抛错（握手失败等），这里不换平台重试、不创建会话。
// 平台分档只管设计/普通会话（platform-models 的 SESSION_KINDS）；调度会话走 Hub、不按平台启动，不受分档开关拦截。
// 网页与 App（/api/mobile/sessions/:id/continue）共用本函数，两端口径一致。
export const TIERING_OFF_MESSAGE = '管理后台未开启平台分档，请先开启';
const NO_FALLBACK_SUFFIX = '未创建会话，不回退旧平台';
const TIERED_KINDS = new Set(['design', 'normal']);
export async function resumeArchivedSession(manager, id, { platform = null, tieringEnabled = false } = {}) {
  if (!manager?.archive) throw new ArchiveError('会话存档不可用（未配置运行目录）', { status: 503 });
  const chosen = String(platform ?? '').trim() || null;
  let record;
  try { record = await manager.archive.read(id); }
  catch (error) { throw new ArchiveError(`无法继续该会话：${error.message}`, { status: error.status || 400 }); }
  const kind = record.kind || 'scheduling';
  const tiered = TIERED_KINDS.has(kind);
  // 调度会话的执行者由中台规则分派，指定平台会被静默忽略，等于偷换平台：直接拒绝。
  if (chosen && !tiered) throw new ArchiveError(`调度会话由中台规则分派执行者，不能指定平台。${NO_FALLBACK_SUFFIX}`, { status: 400 });
  if (!chosen && !tieringEnabled && tiered) throw new ArchiveError(`${TIERING_OFF_MESSAGE}。${NO_FALLBACK_SUFFIX}`, { status: 409 });
  const prompt = await manager.archive.buildContinuation(id);
  try {
    return await manager.start({ kind, prompt, project: record.project, continuedFrom: record.id, planApproved: record.planApproved === true, platform: chosen });
  } catch (error) {
    // 同项目已有会话等冲突原样上抛（界面据 conflict 处理）；其余失败（握手失败、平台不可用）补一句不回退。
    if (error?.conflict || !tiered) throw error;
    throw new ArchiveError(`${String(error?.message || '开启会话失败').replace(/[。.]$/, '')}。${NO_FALLBACK_SUFFIX}`, { status: error?.status || 502 });
  }
}

// —— 续跑链（continuedTo 正向指针 + continuedFrom 历史反查）——
// 调度会话续跑后，旧存档写入 continuedTo 指向新会话；解析时沿链找到当前应续的会话。
// 只读盘 + 原子写指针，不创建会话、不改内存态；跨项目一律拒绝，绝不把 A 项目的链续到 B 项目。
const consoleSessionsDir = home => (home ? path.join(home, 'console-sessions') : null);
const normalizeChainPath = value => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  return path.resolve(raw.replace(/[/\\]+$/, ''));
};

function readArchiveRecordSync(home, id) {
  const dir = consoleSessionsDir(home);
  if (!dir || !ID_PATTERN.test(String(id || ''))) return null;
  try { return normalizeRecord(JSON.parse(readFileSync(path.join(dir, `${id}.json`), 'utf8'))); }
  catch { return null; }
}

// 旧档兼容：没有 continuedTo 指针时，反查 continuedFrom === currentId 的最新同 kind 同项目后继。
// 发现归属他项目的候选后继视为跨链污染，抛 ArchiveError 由调用方转成 cross_project 拒绝。
function findContinuationSuccessor(home, currentId, kind, wantProjectPath) {
  const dir = consoleSessionsDir(home);
  if (!dir) return null;
  let names;
  try { names = readdirSync(dir); } catch { return null; }
  let best = null;
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const candidateId = name.replace(/\.json$/, '');
    if (!ID_PATTERN.test(candidateId) || candidateId === currentId) continue;
    let record;
    try { record = normalizeRecord(JSON.parse(readFileSync(path.join(dir, name), 'utf8'))); } catch { continue; }
    if (record.continuedFrom !== currentId) continue;
    if (kind && record.kind !== kind) continue;
    if (wantProjectPath && normalizeChainPath(record.project) !== wantProjectPath) {
      throw new ArchiveError('续跑链跨项目', { status: 409 });
    }
    if (!best || String(record.updatedAt) > String(best.updatedAt)) best = record;
  }
  return best?.id || null;
}

// 在旧会话存档中原子写入 continuedTo 指针（tmp + rename，同 SessionArchive.#write 口径），同时刷新 updatedAt。
export function updateArchiveContinuedTo(home, sessionId, continuedTo) {
  const dir = consoleSessionsDir(home);
  if (!dir) throw new ArchiveError('未配置运行目录，无法写入续接指针', { status: 503 });
  if (!ID_PATTERN.test(String(sessionId || '')) || !ID_PATTERN.test(String(continuedTo || ''))) {
    throw new ArchiveError('续接会话 id 非法', { status: 400 });
  }
  const file = path.join(dir, `${sessionId}.json`);
  let record;
  try { record = normalizeRecord(JSON.parse(readFileSync(file, 'utf8'))); }
  catch { return { updated: false, reason: 'not_found' }; }
  record.continuedTo = continuedTo;
  record.updatedAt = new Date().toISOString();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ }
  }
  return { updated: true };
}

// 解析会话续跑链：优先沿 continuedTo 跳转，缺失时反查 continuedFrom 后继（兼容历史旧档）。
// opts: { project, kind = 'scheduling', isLive, getSession, maxHops = 16 }
//   - project：给出时做路径归一化比对，起点或任一候选后继归属他项目立即拒绝（cross_project）。
//   - isLive(id) / getSession(id)：内存活动状态优先于磁盘 endStatus。
//   - maxHops：防环上限，配合 visited 集合终止成环链。
// 返回：末端存活 { sessionId, resolved: true, followed, hops, live: true, reason: 'ok' }；
//       末端已关闭无存活后继 { sessionId: null, lastSessionId, resolved: false, closed: true, followed, hops, reason: 'session_closed' }；
//       起点内存与磁盘均不存在 { sessionId: null, resolved: false, reason: 'not_found' }；
//       跨项目 { sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' }。
export function resolveContinuationChain(home, sessionId, opts = {}) {
  const { project = null, kind = 'scheduling', isLive = null, getSession = null, maxHops = 16 } = opts;
  const wantProjectPath = project === null || project === undefined ? null : normalizeChainPath(project);
  const crossProjectResult = () => ({ sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' });
  const visited = new Set();
  let currentId = String(sessionId || '');
  let hops = 0;
  let lastLive = null;
  let sawAnyNode = false;
  const okResult = ({ id, hops: h }) => ({ sessionId: id, resolved: true, followed: h > 0, hops: h, live: true, reason: 'ok' });
  for (;;) {
    if (visited.has(currentId)) break; // 成环：以当前已观测到的末端收口
    visited.add(currentId);
    const record = readArchiveRecordSync(home, currentId);
    const mem = typeof getSession === 'function' ? getSession(currentId) : null;
    const nodeProject = mem?.project || record?.project || null;
    if (wantProjectPath && nodeProject && normalizeChainPath(nodeProject) !== wantProjectPath) {
      return crossProjectResult();
    }
    const memLive = typeof isLive === 'function' ? isLive(currentId) : undefined;
    let liveNow = false;
    if (memLive === true) {
      sawAnyNode = true;
      liveNow = true;
    } else if (mem) {
      sawAnyNode = true;
      if (memLive !== false && !['closed', 'error', 'interrupted'].includes(String(mem.status ?? ''))) liveNow = true;
    } else if (record) {
      sawAnyNode = true;
      if (memLive !== false && record.endStatus === 'active') liveNow = true;
    }
    if (liveNow) lastLive = { id: currentId, hops };

    // 无论当前节点是否仍存活、甚至缺档（#1491 旧档 404），都继续沿 continuedTo / continuedFrom 追最新同项目后继。
    let nextId = ID_PATTERN.test(String(mem?.continuedTo || ''))
      ? mem.continuedTo
      : (ID_PATTERN.test(String(record?.continuedTo || '')) ? record.continuedTo : null);
    if (!nextId) {
      try { nextId = findContinuationSuccessor(home, currentId, kind, wantProjectPath); }
      catch { return crossProjectResult(); }
    }
    if (!nextId || visited.has(nextId) || hops >= maxHops) break;
    currentId = nextId;
    hops += 1;
  }
  if (lastLive) return okResult(lastLive);
  if (!sawAnyNode) return { sessionId: null, resolved: false, reason: 'not_found' };
  return { sessionId: null, lastSessionId: currentId, resolved: false, closed: true, followed: hops > 0, hops, reason: 'session_closed' };
}
