// 会话收口扫描器（无模型，parity-closeout 问题 1「会话太监」）：
// 读控制台会话列表，对最近 busy→idle 的会话核查机器痕迹——
//   ① 会话项目 repo 有未推送提交（本地分支领先其上游）；
//   ② 分支已随 PR 合并的 worktree 未回收；
//   ③ 会话开始后合并的 PR 在 docs/fix-ledger.jsonl 无对应条目；
//   ④ 登记的 followup 到期未兑现（登记格式第二期定，本期只留 checkFollowups 接口，默认无事项）。
// 欠账按「归属 + 类型 + 事项键」派生事项 ID 去重（同 dag-stall 的持久化去重表）；
// ①–③ 是仓库级痕迹，归属取仓库（同一仓库的旧欠账只催一次，不分摊到每个结束一轮的会话），其余归属会话。
// 事项键带状态（如分支头提交），状态变化即新事项、再催一次。
// 催办纪律（n11）：同一事项最多催 2 次（间隔 RENUDGE_INTERVAL_MS），仍存在则投升级事件，由调度会话按
// 机器证据向主人发卡（现有卡片机制）；催办间隔内、已升级、状态未变都不重复催。
// 唤醒消息带收口自检清单与汇报口径（【收口汇报】段只写转录、不推送）。
// 先经 /api/scheduling-sessions/:id/messages 直达唤醒责任会话，再投 session.closeout 事件留审计。
// 任何一步失败只记错误、不抛出，下轮重试；唤醒失败的事项不记已催。
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hubRequest } from './hub.mjs';
import { withStateLockAsync } from './detour.mjs';
import { readSessionCloseoutSetting } from './config.mjs';
import { defaultGit } from './git-safe.mjs';
import { LEDGER_RELATIVE_PATH, readLedger } from './fix-ledger.mjs';
import { detectStall } from './closeout-stall.mjs';
import { parsePrCreate, splitStatements } from './pr-review-chain.mjs';
import { isTerminal } from './dag-run.mjs';

const execFileAsync = promisify(execFile);

export const CHECK_WINDOW_MS = 30 * 60 * 1000; // 静默期满后持续核查的时长；窗口内每轮复查，靠事项去重防重复催
// 静默期：从 agent 最新回复（进入待命，即 idleSince）起满这段时间、期间主人没有新输入，才开始核查与催办（主人 2026-12-04 确认）。
export const CLOSEOUT_QUIET_MS = 30 * 60 * 1000;
// 归属证据：控制台权限审计（运行目录下），记有每个会话放行执行过的命令。
export const AUDIT_FILE = 'permission-audit.jsonl';
const MAX_AUDIT_BYTES = 8 * 1024 * 1024; // 只读审计文件末尾这么多字节
const DAG_RUNS_DIR = 'dag-runs';
const ROOT_NODE = '__root__';
export const MAX_MESSAGE_CHARS = 3800; // 会话消息上限 4000，留余量
export const STATE_FILE = 'session-closeout-state.json';
export const NUDGE_FILE = 'session-closeout-nudges.json';
// 同一事项最多催 2 次；催过 2 次仍未收口即升级主人卡片（spec §1.4）。
export const MAX_NUDGES = 2;
// 同一事项的两次催办最小间隔：既防同一轮里反复打扰，又保证 2 次催办能在核查窗口（30 分钟）内走完。
export const RENUDGE_INTERVAL_MS = 10 * 60 * 1000;
// 会话被唤醒后按这段标记汇报收口结果；scheduling-session 据此把汇报写进转录且不推送。
export const CLOSEOUT_MARKER = '【会话收口自检】';
export const CLOSEOUT_REPORT_MARKER = '【收口汇报】';

export const SESSION_CLOSEOUT_RULE_NAME = '会话收口扫描';
export const SESSION_CLOSEOUT_CRON = '*/15 * * * *';

// Hub 无改 cron 的 HTTP 接口，每次 tick 重读 rules.json；只最小改目标规则的 when.cron，其余字段与规则原样保留。
export async function ensureSessionCloseoutCron(config, cron = SESSION_CLOSEOUT_CRON) {
  const rulesFile = config.rulesFile || path.join(config.root, 'rules.json');
  if (!existsSync(rulesFile)) return { found: false, changed: false };
  return withStateLockAsync(config, async () => {
    let raw;
    try { raw = JSON.parse(readFileSync(rulesFile, 'utf8')); } catch { return { found: false, changed: false }; }
    const rule = Array.isArray(raw?.rules) ? raw.rules.find(item => item?.name === SESSION_CLOSEOUT_RULE_NAME) : null;
    if (!rule) return { found: false, changed: false };
    if (rule.when?.cron === cron) return { found: true, changed: false };
    rule.when = { ...(rule.when || {}), cron };
    const temp = `${rulesFile}.${process.pid}.${Date.now()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
      renameSync(temp, rulesFile);
    } finally { try { unlinkSync(temp); } catch { /* 已替换 */ } }
    return { found: true, changed: true };
  });
}

// 同步「会话收口扫描」规则：失败只记日志不抛出，绝不让 Hub 故障阻塞本地开关持久化或启动对账。
export async function syncSessionCloseoutRule(config, enabled, deps = {}) {
  const log = deps.log || (line => console.error(line));
  if (!config?.root || (!config.hubUrl && !deps.request)) return { ok: false, reason: '缺少中台配置' };
  const rulesFile = config.rulesFile || path.join(config.root, 'rules.json');
  try {
    if (existsSync(rulesFile)) {
      const localRules = JSON.parse(readFileSync(rulesFile, 'utf8'))?.rules || [];
      if (!localRules.some(rule => rule?.name === SESSION_CLOSEOUT_RULE_NAME)) {
        log(`[session-closeout] 本地规则表未登记「${SESSION_CLOSEOUT_RULE_NAME}」，跳过 Hub 同步`);
        return { ok: false, missing: true };
      }
    }
  } catch { /* 本地规则表读取失败时不阻断，继续尝试 Hub */ }
  const request = deps.request || ((pathname, options) => hubRequest(config, pathname, options));
  const base = `/v1/rules/${encodeURIComponent(SESSION_CLOSEOUT_RULE_NAME)}`;
  if (!enabled) {
    try {
      await request(`${base}/pause`, { method: 'POST', body: { reason: '会话收口自检全局开关已关闭', until: null } });
      return { ok: true, paused: true };
    } catch (error) {
      if (error?.status === 404) { log(`[session-closeout] 规则「${SESSION_CLOSEOUT_RULE_NAME}」不存在，跳过暂停`); return { ok: false, missing: true }; }
      log(`[session-closeout] 暂停规则失败（待对账补偿）：${error.message}`);
      return { ok: false, error: error.message };
    }
  }
  let cronResult = null;
  try { cronResult = await ensureSessionCloseoutCron(config, SESSION_CLOSEOUT_CRON); }
  catch (error) { log(`[session-closeout] 调整 cron 为 ${SESSION_CLOSEOUT_CRON} 失败：${error.message}`); }
  try {
    await request(`${base}/resume`, { method: 'POST', body: {} });
    return { ok: true, resumed: true, cron: cronResult };
  } catch (error) {
    if (error?.status === 404) { log(`[session-closeout] 规则「${SESSION_CLOSEOUT_RULE_NAME}」不存在，跳过恢复`); return { ok: false, missing: true }; }
    log(`[session-closeout] 恢复规则失败（待对账补偿）：${error.message}`);
    return { ok: false, error: error.message };
  }
}

export async function reconcileSessionCloseoutRule(config, deps = {}) {
  const log = deps.log || (line => console.error(line));
  try {
    if (!config?.root || !existsSync(path.join(config.root, 'config.json'))) return { ok: false, skipped: true };
    const enabled = typeof deps.enabled === 'boolean' ? deps.enabled : readSessionCloseoutSetting(config.root);
    return await syncSessionCloseoutRule(config, enabled, { log, ...deps });
  } catch (error) {
    log(`[session-closeout] 启动对账失败（不影响启动）：${error.message}`);
    return { ok: false, error: error.message };
  }
}

const NUDGE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 催办计数保留期：事项键带状态，过期条目自然失效
const NUDGE_LIMIT = 1000;
const MAX_EVIDENCE_CHARS = 300;
const INACTIVE = new Set(['closing', 'closed']);
// unknown：中台会话发出一轮后、第一次对账前的状态，可能正在跑，按忙处理。
const BUSY = new Set(['running', 'initializing', 'unknown']);

const sha = text => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);
const seg = value => String(value).replace(/[^A-Za-z0-9._-]/g, '_');
const short = commit => String(commit || '').slice(0, 7);
const clip = (text, max) => { const value = String(text ?? ''); return value.length > max ? `${value.slice(0, max - 1)}…` : value; };

/**
 * 事项 ID：只由归属、类型、事项键决定。同一事项多次扫描同 ID；事项键变化（状态变化）得到新 ID。
 * 归属默认是会话；事项带 scope（仓库级痕迹，如 repo:<git 公共目录>）时按 scope，跨会话共用一个 ID。
 */
export function closeoutItemId(sessionId, item) {
  const owner = item?.scope ? `scope-${sha(item.scope)}` : seg(sessionId);
  return `console:session-closeout:${owner}:${seg(item.kind)}:${sha(item.key)}`;
}

/** 是否是收口巡检的催办消息（会话管理器据此把这一轮的汇报记为收口汇报、不推送）。
 *  只认以标记开头的消息：巡检文案固定以它开头，用户转述这句时不会被误当成催办而静默不推送。 */
export function isCloseoutNudge(text) {
  return String(text ?? '').trimStart().startsWith(CLOSEOUT_MARKER);
}

/** 是否是收口汇报段（【收口汇报】开头的段落；允许前面有其他内容，按标记识别）。 */
export function isCloseoutReport(text) {
  return String(text ?? '').includes(CLOSEOUT_REPORT_MARKER);
}

const REPORT_ITEM = /^\s*(?:[-*•]|\d+[.)、])\s*(.+)$/;
const ITEM_DONE = /已处理|不需要处理/;
const ITEM_OPEN = /未处理|未完成|待处理|没处理|没完成|尚未|暂未|仍未/;
const MISSION = /^会话主任务\s*[：:]\s*(.*)$/;
const MISSION_DONE = /^已完成\s*[（(][^）)\n]+[）)]\s*$/;
const MISSION_OPEN = /未|尚|待|等待|正在|在途|进行中|继续|未知|不确定/;

export function ensureCloseoutMission(text) {
  const value = String(text ?? '');
  const at = value.lastIndexOf(CLOSEOUT_REPORT_MARKER);
  if (at < 0) return value;
  const tail = value.slice(at + CLOSEOUT_REPORT_MARKER.length);
  const missions = tail.split('\n').map(line => line.match(REPORT_ITEM)?.[1]).filter(item => item && MISSION.test(item));
  return missions.length ? value : value.slice(0, at + CLOSEOUT_REPORT_MARKER.length) + '\n- 会话主任务：待核实（收口汇报未说明主线状态）' + tail;
}

/**
 * design:closeout-ask-close-card 收口汇报是否「全部收口」：至少一项，且逐项都是「已处理」或「不需要处理」、没有未完成项。
 * 必须有唯一的明确完成主线及至少一个已处理巡检项；缺失或不确定不出卡。
 * design:closeout-ask-close-no-auto 巡检与汇报判定只决定「出不出卡」，从不自动关闭会话；关闭只由主人点卡触发。
 * design:closeout-ask-close-keep 选保留后同一轮不再问，下一次收口汇报再次全部完成才重新出卡（状态在会话的 closeoutAsk）。
 */
export function isCloseoutReportComplete(text) {
  const source = String(text ?? '');
  const at = source.lastIndexOf(CLOSEOUT_REPORT_MARKER);
  if (at < 0) return false;
  const lines = source.slice(at + CLOSEOUT_REPORT_MARKER.length).split('\n');
  const items = lines.map(line => line.match(REPORT_ITEM)?.[1]).filter(Boolean);
  const mission = items.filter(item => MISSION.test(item));
  const checks = items.filter(item => !MISSION.test(item));
  // shortcut: 完成状态依赖会话对主线的陈述而非语义证明，接入可靠任务台账时升级为证据核验。
  return mission.length === 1 && MISSION_DONE.test(mission[0].match(MISSION)[1]) && !MISSION_OPEN.test(mission[0])
    && !lines.some(line => !REPORT_ITEM.test(line) && MISSION_OPEN.test(line))
    && checks.length > 0 && checks.every(item => ITEM_DONE.test(item) && !ITEM_OPEN.test(item));
}

/**
 * 收口事项的下一步动作（纯函数）：
 * - 从没催过 → nudge；
 * - 催过但已过 RENUDGE_INTERVAL_MS、未满 MAX_NUDGES 次 → nudge（第二次）；
 * - 已催满 MAX_NUDGES 次仍未收口 → escalate（升级主人卡片，由调度会话按证据发卡）；
 * - 已升级、或距上次催办不足间隔 → skip（不重复打扰）。
 */
export function decideCloseoutAction(entry, { now = Date.now(), maxNudges = MAX_NUDGES, intervalMs = RENUDGE_INTERVAL_MS } = {}) {
  if (entry?.escalatedAt) return 'skip';
  const nudges = Number(entry?.nudges) || 0;
  if (nudges > 0 && !(Number(entry?.lastAt) >= 0 && now - Number(entry.lastAt) >= intervalMs)) return 'skip';
  return nudges >= maxNudges ? 'escalate' : 'nudge';
}

/** 催办计数表：按事项 ID 记已催次数、上次催办时刻与是否已升级。原子写，损坏按空表（最坏重催一次）。 */
export function createNudgeStore({ file = null } = {}) {
  const records = new Map();
  const load = () => {
    if (!file || !existsSync(file)) return;
    try {
      for (const item of JSON.parse(readFileSync(file, 'utf8'))?.items || []) {
        if (item && typeof item.id === 'string') records.set(item.id, item);
      }
    } catch { /* 计数表损坏按空表处理，最坏重催一次 */ }
  };
  const flush = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ items: [...records.values()] }), { mode: 0o600 });
    renameSync(tmp, file);
  };
  load();
  return {
    get: id => records.get(id) || null,
    set(id, record) { const next = { ...record, id }; records.set(id, next); flush(); return next; },
    size: () => records.size,
    // 过期条目按上次催办时刻清理，再按上限裁掉最旧的：事项键带状态，过期即不再相关。
    prune(now = Date.now()) {
      let changed = false;
      for (const [id, record] of records) {
        if (!(now - Number(record.lastAt) < NUDGE_TTL_MS)) { records.delete(id); changed = true; }
      }
      if (records.size > NUDGE_LIMIT) {
        for (const id of [...records.keys()].slice(0, records.size - NUDGE_LIMIT)) records.delete(id);
        changed = true;
      }
      if (changed) flush();
    },
  };
}

/**
 * 会话忙闲跟踪（纯函数）：返回 { due, state }。
 * - 第一次见到的会话只记基线，不触发（上线时不追溯催全部旧会话）；
 * - 上次 busy、这次 idle，或两次都 idle 但 updatedAt 变了（两次扫描之间跑完了一轮），记 idleSince=now；
 * - 核查窗口是 [idleSince+quietMs, idleSince+quietMs+CHECK_WINDOW_MS]：静默期内不查（主人可能还会回话），窗口内每轮都列入核查；
 *   静默期内主人发了消息，会话转忙、idleSince 清空，下一次进入待命重新计时；
 * - 关闭中/已关闭不查；不在册的会话清出状态。
 */
export function trackSessionTransitions(sessions, state = {}, now = Date.now(), { quietMs = CLOSEOUT_QUIET_MS } = {}) {
  const previous = state?.sessions && typeof state.sessions === 'object' ? state.sessions : {};
  const next = {};
  const due = [];
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = typeof session?.id === 'string' ? session.id : '';
    if (!id) continue;
    const busy = session.busy === true || BUSY.has(session.status);
    const updatedAt = String(session.updatedAt ?? '');
    const prev = previous[id];
    let idleSince = Number.isFinite(prev?.idleSince) ? prev.idleSince : null;
    if (!prev || busy) idleSince = null;
    else if (prev.busy || prev.updatedAt !== updatedAt) idleSince = now;
    next[id] = { busy, updatedAt, idleSince };
    if (INACTIVE.has(session.status) || busy || idleSince == null) continue;
    const elapsed = now - idleSince;
    if (elapsed >= quietMs && elapsed <= quietMs + CHECK_WINDOW_MS) due.push(session);
  }
  return { due, state: { sessions: next } };
}

// ---- 归属证据：本会话在权限审计里留下的 git push / gh pr create / git worktree add / checkout -b ----
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;
const SHELL_STOP = /^(?:\||\|\||&|&&|;|\d*>>?.*|<.*)$/; // 管道、重定向之后不再是 git 参数

function shellWords(statement) {
  const out = [];
  const re = /"((?:\\.|[^"\\])*)"|'([^']*)'|(\S+)/g;
  let m;
  while ((m = re.exec(statement))) out.push(m[1] !== undefined ? m[1].replace(/\\(.)/g, '$1') : (m[2] !== undefined ? m[2] : m[3]));
  const stop = out.findIndex(token => SHELL_STOP.test(token));
  return stop >= 0 ? out.slice(0, stop) : out;
}

const cleanBranch = raw => {
  const value = String(raw ?? '').replace(/^\+/, '').replace(/^refs\/heads\//, '');
  return value && value !== 'HEAD' && BRANCH_RE.test(value) ? value : null;
};

const tryRealpath = target => { try { return realpathSync(target); } catch { return path.resolve(target); } };

/** 一条 git 语句里本会话「留下」的分支与 worktree 路径。dir 是语句执行目录（取不到时为 null，相对路径不记）。 */
function gitStatementTraces(tokens, dir, owned) {
  let i = tokens.indexOf('git');
  if (i < 0) return;
  i += 1;
  while (i < tokens.length && tokens[i].startsWith('-')) {
    if (tokens[i] === '-C') { const next = tokens[i + 1]; dir = next ? (dir ? path.resolve(dir, next) : (path.isAbsolute(next) ? next : null)) : dir; i += 2; continue; }
    i += tokens[i] === '-c' ? 2 : 1;
  }
  const sub = tokens[i];
  const args = tokens.slice(i + 1);
  const addBranch = raw => { const branch = cleanBranch(raw); if (branch) owned.branches.add(branch); };
  if (sub === 'push') {
    if (args.some(arg => arg === '--delete' || arg === '-d')) return;
    const positional = [];
    for (let k = 0; k < args.length; k += 1) {
      if (['--repo', '-o', '--push-option', '--receive-pack', '--exec'].includes(args[k])) { k += 1; continue; }
      if (!args[k].startsWith('-')) positional.push(args[k]);
    }
    // 第一个是远端，其余是 refspec；没写 refspec（推当前分支）取不到分支名，宁可少记。
    for (const spec of positional.slice(1)) {
      const at = spec.indexOf(':');
      if (at < 0) addBranch(spec);
      else if (spec.slice(at + 1)) addBranch(spec.slice(at + 1));
    }
  } else if (sub === 'worktree' && args[0] === 'add') {
    const positional = [];
    for (let k = 1; k < args.length; k += 1) {
      if (['-b', '-B'].includes(args[k])) { addBranch(args[k + 1]); k += 1; continue; }
      if (args[k] === '--reason') { k += 1; continue; }
      if (!args[k].startsWith('-')) positional.push(args[k]);
    }
    const target = positional[0];
    if (target && (path.isAbsolute(target) || dir)) owned.worktrees.add(tryRealpath(dir ? path.resolve(dir, target) : target));
  } else if (sub === 'checkout' || sub === 'switch') {
    for (let k = 0; k < args.length; k += 1) if (['-b', '-B', '-c', '-C', '--orphan'].includes(args[k])) addBranch(args[k + 1]);
  }
}

/**
 * 本会话留下的事项归属（纯函数）：从权限审计里该会话已放行执行的命令取分支与 worktree 路径。
 * 认 git push 的 refspec、gh pr create --head、git worktree add（路径与 -b 分支）、git checkout -b / switch -c。
 * 命令里 `cd <目录>` 与 `git -C <目录>` 用来解析相对路径；起点是 cwd（会话项目目录）或审计记录的 project。
 * 返回 { branches:Set, worktrees:Set }；没有任何证据时两者为空（调用方据此不核查仓库级事项）。
 */
export function sessionOwnership(audit, sessionId, { cwd = null } = {}) {
  const owned = { branches: new Set(), worktrees: new Set() };
  for (const entry of Array.isArray(audit) ? audit : []) {
    if (!sessionId || entry?.session !== sessionId || entry.decision !== 'allowed' || entry.toolKind !== 'execute') continue;
    const command = String(entry.command ?? '');
    if (!command) continue;
    let dir = cwd || entry.project || null;
    for (const statement of splitStatements(command)) {
      const tokens = shellWords(statement);
      if (tokens[0] === 'cd' && tokens[1]) { dir = dir ? path.resolve(dir, tokens[1]) : (path.isAbsolute(tokens[1]) ? tokens[1] : null); continue; }
      gitStatementTraces(tokens, dir, owned);
      const pr = parsePrCreate(statement);
      if (pr?.head) { const branch = cleanBranch(pr.head); if (branch) owned.branches.add(branch); }
    }
  }
  return owned;
}

const REPO_KINDS = new Set(['unpushed', 'worktree', 'ledger']);

/**
 * 只留本会话自己的仓库级事项：未推送、台账按分支归属；worktree 按分支或路径归属。
 * 其他类型（followup、停摆）本来就按会话归属，原样保留。owned 为 null（证据取不到）时仓库级事项一律不留。
 */
export function filterOwnedItems(items, owned) {
  const branches = owned?.branches instanceof Set ? owned.branches : new Set();
  const worktrees = owned?.worktrees instanceof Set ? owned.worktrees : new Set();
  return (Array.isArray(items) ? items : []).filter(item => {
    if (!REPO_KINDS.has(item?.kind)) return true;
    if (item.branch && branches.has(item.branch)) return true;
    return item.kind === 'worktree' && !!item.path && (worktrees.has(item.path) || worktrees.has(tryRealpath(item.path)));
  });
}

/** 读权限审计末尾（只看最近的）。文件不存在返回空数组；读失败抛错，由调用方记错误。 */
export function readAuditTail(file, { maxBytes = MAX_AUDIT_BYTES } = {}) {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, 'utf8');
  const lines = (text.length > maxBytes ? text.slice(text.length - maxBytes) : text).split('\n');
  if (text.length > maxBytes) lines.shift();
  return lines.flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; } });
}

const timeOf = value => { const t = Date.parse(value ?? ''); return Number.isFinite(t) ? t : null; };
const sameProject = (a, b) => !!a && !!b && (a === b || tryRealpath(a) === tryRealpath(b));

/**
 * 调度会话关联的 DAG run：读取全部根 run，按以下任一条件对应到本会话：
 * - 记录写明派发会话 id（sessionId / createdBy.sessionId）是本会话；
 * - 记录没写派发会话 id（现有创建链路都不写），但与会话同项目（realpath 比较），且创建时间落在
 *   [会话 createdAt, 会话 closedAt（没有则不设上限）] 内；同项目在会话创建前仍活跃的根 run 也视为可能接手。
 * 同项目未终结的根 run 即使写了其他会话 id 也可能被接手，保守阻止巡检。
 * 会话缺项目或创建时间时只认显式 id。读取或解析失败、没有任何记录对应上均返回 null（调用方不核查）。
 * 第二个参数可传会话对象或会话 id（只传 id 时只认显式 id）。
 */
export function readSessionDagRuns(root, sessionOrId) {
  const session = typeof sessionOrId === 'string' ? { id: sessionOrId } : (sessionOrId || {});
  const sessionId = session.id || null;
  const from = timeOf(session.createdAt);
  const until = timeOf(session.closedAt);
  const project = session.project || null;
  const dir = path.join(root, DAG_RUNS_DIR);
  let names;
  try {
    names = readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch { return null; }
  const runs = [];
  for (const name of names) {
    try {
      const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
      if (!raw || typeof raw !== 'object' || typeof raw.nodeId !== 'string' || !raw.runId) return null;
      if (raw.nodeId !== ROOT_NODE) continue;
      const owner = raw.sessionId || raw.createdBy?.sessionId || null;
      if (owner) {
        if (sessionId && owner === sessionId) runs.push({ runId: raw.runId, status: raw.status });
        else if (sameProject(project, raw.project) && !isTerminal(raw.status)) runs.push({ runId: raw.runId, status: raw.status });
        continue;
      }
      if (!raw.project) return null;
      const created = timeOf(raw.createdAt);
      if (!sameProject(project, raw.project)) continue;
      if (from == null || created == null || typeof raw.status !== 'string') return null;
      if (until != null && created > until) continue;
      if (created < from && isTerminal(raw.status)) continue;
      runs.push({ runId: raw.runId, status: raw.status });
    } catch { return null; }
  }
  return runs.length ? runs : null;
}

/** DAG run 全部完成：至少一条且每条根 run 都是 done。 */
export function dagRunsComplete(runs) {
  return Array.isArray(runs) && runs.length > 0 && runs.every(run => run?.status === 'done');
}

async function isGitRepo(git, cwd) {
  if (!cwd || !existsSync(cwd)) return false;
  try { return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() === 'true'; } catch { return false; }
}

/** 仓库级事项的归属：git 公共目录（同一仓库的各 worktree 共用）。取不到时返回 null（退回按会话归属）。 */
export async function repoScope({ cwd, git = defaultGit } = {}) {
  try {
    const dir = (await git(cwd, ['rev-parse', '--git-common-dir'])).trim();
    if (!dir) return null;
    const abs = path.resolve(cwd, dir);
    // 软链/大小写不同的路径指向同一仓库时必须得到同一归属，否则同一欠账会被各会话各催一次。
    try { return `repo:${realpathSync(abs)}`; } catch { return `repo:${abs}`; }
  } catch { return null; }
}

// 默认分支的远端跟踪引用：只认 origin/main、origin/master。
const defaultRemoteRef = remotes => ['origin/main', 'origin/master'].find(ref => remotes.has(ref)) || '';

/**
 * 领先上游的提交是否真有「没发布出去的内容」。以下两种不算欠账（取不到证据时按有内容处理，宁可多问）：
 * - 分支头已是默认分支的祖先：这些提交早就在 main 里了，只是同名远端分支旧；
 * - 相对与上游的分叉点没有任何文件差异：提交与回滚相互抵消，推送没有意义。
 */
async function hasUnpublishedContent({ cwd, git, branch, upstream, remotes }) {
  const main = defaultRemoteRef(remotes);
  if (main) {
    try { await git(cwd, ['merge-base', '--is-ancestor', branch, main]); return false; } catch { /* 退出码 1 = 不是祖先，继续核查 */ }
  }
  try {
    const base = (await git(cwd, ['merge-base', upstream, branch])).trim();
    if (base && !(await git(cwd, ['diff', '--name-only', base, branch])).trim()) return false;
  } catch { /* 取不到分叉点：按有内容处理 */ }
  return true;
}

/**
 * ① 未推送提交：本地分支领先同名远端分支时列出（只看本地已知的远端跟踪分支，不联网）。
 * 只和同名远端分支比较：配置的上游若是另一个名字（git checkout -b x origin/main 得到 origin/main），
 * squash 合并后分支仍「领先」main，比较它只会误报，所以改看 <远端>/<分支>；没有同名远端分支的不算（可能是草稿）。
 * 分支已随 merged PR 合并（headRefName 命中）的也不算。
 */
export async function checkUnpushedCommits({ cwd, git = defaultGit, mergedPrs = [] } = {}) {
  if (!await isGitRepo(git, cwd)) return [];
  const refs = await git(cwd, ['for-each-ref', '--format=%(refname:short)%00%(upstream:short)', 'refs/heads']);
  const remotes = new Set((await git(cwd, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes'])).split('\n').filter(Boolean));
  const merged = new Set((mergedPrs || []).map(pr => pr?.headRefName).filter(Boolean));
  const items = [];
  for (const line of refs.split('\n')) {
    const [branch, configured] = line.split('\0');
    if (!branch || merged.has(branch)) continue;
    // 上游同名（<远端>/<分支>）按它比较；否则（没配上游、或上游是别的分支）看同名 origin/<分支>。
    const sameName = configured && configured.endsWith(`/${branch}`) && remotes.has(configured) ? configured : '';
    const upstream = sameName || (remotes.has(`origin/${branch}`) ? `origin/${branch}` : '');
    if (!upstream) continue;
    let ahead;
    try { ahead = Number((await git(cwd, ['rev-list', '--count', `${upstream}..${branch}`])).trim()); } catch { continue; } // 上游已删等：跳过
    if (!Number.isInteger(ahead) || ahead <= 0) continue;
    if (!await hasUnpublishedContent({ cwd, git, branch, upstream, remotes })) continue;
    const [head, ...subject] = (await git(cwd, ['log', '-1', '--format=%H %s', branch])).trim().split(' ');
    items.push({
      kind: 'unpushed', key: `${branch}:${head}`, branch,
      evidence: clip(`分支 ${branch} 领先上游 ${ahead} 个提交（${upstream}），最新 ${short(head)} ${subject.join(' ')}`, MAX_EVIDENCE_CHARS),
    });
  }
  return items;
}

function parseWorktrees(output) {
  const list = [];
  let current = null;
  for (const line of String(output).split('\n')) {
    if (line.startsWith('worktree ')) { current = { path: line.slice(9), branch: null }; list.push(current); }
    else if (current && line.startsWith('branch ')) current.branch = line.slice(7).replace(/^refs\/heads\//, '');
  }
  return list;
}

/** ② 残留 worktree：附加 worktree 的分支已随 merged PR 合并（按 headRefName 匹配）。主工作区不算。 */
export async function checkMergedWorktrees({ cwd, git = defaultGit, mergedPrs = [] } = {}) {
  if (!await isGitRepo(git, cwd)) return [];
  const [main, ...extra] = parseWorktrees(await git(cwd, ['worktree', 'list', '--porcelain']));
  const byBranch = new Map();
  for (const pr of mergedPrs || []) if (pr?.headRefName && !byBranch.has(pr.headRefName)) byBranch.set(pr.headRefName, pr);
  const items = [];
  for (const worktree of extra) {
    const pr = worktree.branch && byBranch.get(worktree.branch);
    if (!pr) continue;
    const rel = main && worktree.path.startsWith(`${main.path}${path.sep}`) ? path.relative(main.path, worktree.path) : worktree.path;
    items.push({ kind: 'worktree', key: `${worktree.branch}:${worktree.path}`, branch: worktree.branch, path: worktree.path, evidence: clip(`worktree ${rel}（分支 ${worktree.branch}）已随 PR #${pr.number} 合并，未回收`, MAX_EVIDENCE_CHARS) });
  }
  return items;
}

// 台账宽松解析：能解析成对象的行都算（格式校验没过的行也写明了 PR，丢掉它会误报缺条目）。
function parseLedgerLoose(text) {
  return String(text ?? '').split('\n').flatMap(raw => {
    if (!raw.trim()) return [];
    try { const parsed = JSON.parse(raw); return parsed && typeof parsed === 'object' ? [parsed] : []; } catch { return []; }
  });
}

function readLedgerLoose(cwd) {
  try { return parseLedgerLoose(readFileSync(path.join(cwd, LEDGER_RELATIVE_PATH), 'utf8')); } catch { return []; }
}

/**
 * 台账以 origin/main 为准：合并发生在远端，会话所在的本地主检出常常落后几个到十几个提交（实测落后 7–14 个），
 * 按本地文件判断会把已登记的 PR 报成缺条目。读不到 origin/main（没有远端、没有该文件）时返回 null，调用方退回本地文件。
 */
export async function readRemoteLedgerEntries({ cwd, git = defaultGit } = {}) {
  for (const ref of ['origin/main', 'origin/master']) {
    try { return parseLedgerLoose(await git(cwd, ['show', `${ref}:${LEDGER_RELATIVE_PATH}`])); } catch { /* 下一个候选 */ }
  }
  return null;
}

/** 补登 PR 还开着：台账改动已在路上、只是没合并。改动含台账文件且标题/分支/正文提到该 PR 号才算。 */
export function pendingLedgerPrFor(number, openPrs = []) {
  const re = new RegExp(`(?<!\\d)${number}(?!\\d)`);
  return (openPrs || []).find(pr => {
    const files = Array.isArray(pr?.files) ? pr.files.map(file => (typeof file === 'string' ? file : file?.path)) : [];
    return files.includes(LEDGER_RELATIVE_PATH) && re.test(`${pr.title ?? ''} ${pr.headRefName ?? ''} ${pr.body ?? ''}`);
  }) || null;
}

function ledgerCovers(entry, number) {
  if (Number(entry?.source?.pr) === number) return true;
  if (new RegExp(`-${number}$`).test(String(entry?.id ?? ''))) return true;
  return new RegExp(`#${number}(?!\\d)`).test(`${entry?.title ?? ''} ${entry?.summary ?? ''}`);
}

/** 补台账的 PR 自身不需要台账条目：改动全在 docs/ 下且含台账文件。文件清单缺失/读不到时不豁免（宁可多问）。 */
function isLedgerOnlyPr(pr) {
  const paths = Array.isArray(pr?.files)
    ? pr.files.map(file => (typeof file === 'string' ? file : file?.path)).filter(Boolean)
    : [];
  if (!paths.length) return false;
  return paths.every(rel => rel.startsWith('docs/')) && paths.some(rel => rel === LEDGER_RELATIVE_PATH);
}

/** ③ 台账缺条目：since 之后合并的 PR 在 docs/fix-ledger.jsonl 里找不到对应条目。项目没有台账文件则不查。 */
export function checkLedgerGaps({ cwd, mergedPrs = [], since = null, entries: remoteEntries = null, openPrs = [] } = {}) {
  if (!cwd) return [];
  if (!remoteEntries && readLedger(cwd).missing) return [];
  const entries = remoteEntries || readLedgerLoose(cwd);
  const sinceMs = since ? Date.parse(since) : NaN;
  const items = [];
  for (const pr of mergedPrs || []) {
    const number = Number(pr?.number);
    if (!Number.isSafeInteger(number) || number <= 0) continue;
    if (Number.isFinite(sinceMs) && !(Date.parse(pr.mergedAt) >= sinceMs)) continue;
    if (isLedgerOnlyPr(pr)) continue;
    if (entries.some(entry => ledgerCovers(entry, number))) continue;
    if (pendingLedgerPrFor(number, openPrs)) continue; // 补登 PR 已开、等合并：不再催，合并后仍缺才算
    items.push({ kind: 'ledger', key: `pr-${number}`, ...(pr.headRefName ? { branch: pr.headRefName } : {}), evidence: clip(`PR #${number}「${pr.title ?? ''}」已合并，docs/fix-ledger.jsonl 无对应条目`, MAX_EVIDENCE_CHARS) });
  }
  return items;
}

/** ④ 到期 followup：登记格式第二期定，本期只留接口。实现返回 [{ kind:'followup', key, evidence }]。 */
export async function checkFollowups() { return []; }

/** 把 origin/main 拉到最新再判断（只拉主干，不动工作区）。成功返回 true；离线、没有远端等失败返回 false，调用方据此不拿旧数据升级。 */
export async function refreshOriginMain({ cwd, git = defaultGit } = {}) {
  try { await git(cwd, ['fetch', '--quiet', 'origin', 'main']); return true; } catch { return false; }
}

/** 默认取 merged PR：gh 在项目目录下列最近合并的 PR。gh 不可用时抛错，由调用方记错误。 */
export async function listMergedPrsWithGh(cwd, { limit = 30 } = {}) {
  const { stdout } = await execFileAsync('gh', ['pr', 'list', '--state', 'merged', '--limit', String(limit), '--json', 'number,title,headRefName,mergedAt,files'], { cwd, timeout: 30000, maxBuffer: 4 * 1024 * 1024 });
  const list = JSON.parse(stdout || '[]');
  return Array.isArray(list) ? list : [];
}

/** 取开着的 PR（含改动文件与正文），用来识别「补登 PR 已开未合并」。gh 不可用时抛错，调用方按空处理。 */
export async function listOpenPrsWithGh(cwd, { limit = 50 } = {}) {
  const { stdout } = await execFileAsync('gh', ['pr', 'list', '--state', 'open', '--limit', String(limit), '--json', 'number,title,headRefName,body,files'], { cwd, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  const list = JSON.parse(stdout || '[]');
  return Array.isArray(list) ? list : [];
}

const NEXT_STEP = {
  unpushed: '补 push：把未推送提交 git push 到远端；不该推的说明原因',
  worktree: '回收 worktree：已合并分支的 worktree 用 git worktree remove <路径> 回收，必要时删本地分支',
  ledger: '补台账：给已合并 PR 补 docs/fix-ledger.jsonl 条目；不需要登记的说明原因',
  followup: '兑现到期的 followup，或说明改期原因',
  stall: '继续执行你上一条回复里承诺的下一步（本链路纯文本回复会结束回合，必须以工具调用继续）；确实在等事件就写明等什么、靠什么被唤醒；需要主人决定的写出待决项',
};

/**
 * 催办文案 = 收口自检清单注入：先列机器证据（每项一条），再给逐项处理步骤与汇报口径。
 * 汇报段标记（CLOSEOUT_REPORT_MARKER）由 scheduling-session 识别：只写进会话转录、不推送。
 */
export function buildCloseoutMessage(session, items, { nudge = 1 } = {}) {
  const list = Array.isArray(items) ? items : [];
  const stallOnly = list.length > 0 && list.every(item => item.kind === 'stall');
  const head = [
    stallOnly
      ? `${CLOSEOUT_MARKER}本会话上一条回复以「接下来要做」的承诺结尾，但之后没有任何动作，回合已经结束：`
      : `${CLOSEOUT_MARKER}本会话刚结束一轮，收口巡检在所在项目（${String(session?.project ?? '')}）的机器痕迹里发现 ${list.length} 项未收口（仓库级事项每项只提醒一次，不一定都是本会话留下的）${nudge > 1 ? `；这是第 ${nudge} 次提醒，仍未处理会升级主人卡片` : ''}：`,
  ];
  const kinds = [...new Set(list.map(item => item.kind))];
  const tail = [
    '收口自检清单（逐项处理，工程类自行处理、不请示）：',
    ...kinds.map((kind, index) => `${index + 1}. ${NEXT_STEP[kind] || '处理上述事项'}`),
    `处理完在本会话回复一段以「${CLOSEOUT_REPORT_MARKER}」开头的汇报：逐项写「已处理（做了什么）」或「不需要处理（原因）」；`,
    '每次收口汇报第一项必须写「- 会话主任务：已完成（交付及验证证据）」或「- 会话主任务：未完成（还缺什么）」或「- 会话主任务：待核实（原因）」；有在途 PR、待发布或未核实结果时不得写已完成。缺状态、未完成或待核实均不得提议关闭。',
    '这段汇报只写进本会话转录，不推送、不另发通知。只有需要主人决定的产品、资金、隐私、对外影响事项才升级，工程类问题自己处理。',
  ].join('\n');
  const lines = [];
  let used = head.join('\n').length + tail.length + 40;
  for (const [index, item] of list.entries()) {
    const line = `- ${item.evidence}`;
    if (used + line.length + 1 > MAX_MESSAGE_CHARS) { lines.push(`- …另有 ${list.length - index} 项未列出`); break; }
    lines.push(line); used += line.length + 1;
  }
  return clip([...head, ...lines, tail].join('\n'), MAX_MESSAGE_CHARS);
}

/**
 * 升级事件（催满 MAX_NUDGES 次仍未收口）：投 scheduling.message 唤醒调度会话，
 * 由它按现有卡片机制向主人发升级卡——无模型扫描器不直接造卡，只提供机器证据与发卡口径。
 */
export function buildEscalationEvent(session, items, { nudges = MAX_NUDGES, now = Date.now() } = {}) {
  const list = Array.isArray(items) ? items : [];
  const project = String(session?.project ?? session?.id ?? '');
  const text = [
    `【会话收口升级】会话「${project}」的收口欠账已催 ${nudges} 次仍未收口，需要升级主人卡片：`,
    ...list.map(item => `- ${item.evidence}`),
    '请按现有卡片机制向主人发一张升级卡片，写清是什么事、有什么影响、需要主人做什么，并附上上述机器证据；',
    '只升级需要主人决定或只有主人能做的事项，工程类问题继续由调度方自行处理（AGENTS.md §4.10），不要重复询问已定事项。',
  ].join('\n');
  return {
    id: `console:session-closeout:escalate:${seg(session?.id)}:${sha(list.map(item => item.key).join(','))}`,
    type: 'scheduling.message',
    subject: `scheduling:session-closeout:${seg(session?.id)}`,
    summary: clip(`收口欠账催 ${nudges} 次未收口，升级主人卡片：${project}`, 80),
    detail: JSON.stringify({
      kind: 'session.closeout.escalate',
      sessionId: session?.id ?? null,
      project: session?.project ?? null,
      nudges,
      at: new Date(now).toISOString(),
      text,
      items: list.map(item => ({ kind: item.kind, key: item.key, scope: item.scope ?? null, evidence: item.evidence })),
    }),
  };
}

function readState(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return {}; }
}

function writeState(file, state) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
  renameSync(tmp, file);
}

/**
 * 扫描器。依赖全部可注入（测试用假实现）：
 * - listSessions()：会话列表（控制台 /api/scheduling-sessions 视图：id/status/busy/project/cwd/createdAt/updatedAt）；
 * - sendMessage(id, text)：直达唤醒（控制台 /api/scheduling-sessions/:id/messages）；
 * - postEvent(event)：session.closeout 审计事件与 session.closeout.escalate 升级事件（中台 /v1/events）；
 * - collectItems(session, { errors })：给出欠账事项；默认跑 ①–④ 四项核查，单项出错记入 errors 不影响其他项；
 *   普通会话的 ①–③ 只留本会话自己的事项（归属证据见 sessionOwnership），证据取不到时不查仓库级事项；
 * - readAudit()：权限审计记录（默认读 root/permission-audit.jsonl 末尾）；
 * - resolveDagRuns(session)：调度会话派发的 DAG 根 run 列表 [{ runId, status }]，查不到返回 null；
 * - quietMs：静默期（默认 30 分钟），从进入待命起满这段时间才核查。
 * 核查前按会话类型分流：design 跳过；scheduling 只在它派发的 DAG run 全部完成后核查（查不到对应关系不核查）；
 * normal 照常核查但只查自己的事项。太监检测同口径分流。
 * root 下落两个文件：忙闲基线 session-closeout-state.json（重启不丢 busy→idle）、
 * 催办计数 session-closeout-nudges.json（同一事项最多催 2 次、之后升级；重启不重催）。
 */
export function createSessionCloseoutScanner({
  root, listSessions, sendMessage, postEvent, now = () => Date.now(), log = console.log,
  git = defaultGit, listMergedPrs = listMergedPrsWithGh, listOpenPrs = listOpenPrsWithGh, checkDueFollowups = checkFollowups, collectItems = null,
  readAudit = null, resolveDagRuns = null, quietMs = CLOSEOUT_QUIET_MS,
} = {}) {
  if (!root) throw new Error('收口巡检需要运行目录');
  const auditOf = readAudit || (() => readAuditTail(path.join(root, AUDIT_FILE)));
  const dagRunsOf = resolveDagRuns || (async session => readSessionDagRuns(root, session));
  const nudges = createNudgeStore({ file: path.join(root, NUDGE_FILE) });
  const stateFile = path.join(root, STATE_FILE);

  const defaultCollect = async (session, { errors }) => {
    const cwd = session.cwd;
    const items = [];
    const attempt = async (label, fn) => {
      try { items.push(...await fn()); } catch (error) { errors.push(`${session.id}/${label}：${error.message}`); }
    };
    let merged = null; // 每个会话只调一次 gh（失败也只调一次，后续各项拿同一个错误）
    const mergedPrs = () => (merged ||= Promise.resolve().then(() => listMergedPrs(cwd)));
    // 普通会话只查自己留下的事项：先取归属证据；取不到或没有任何证据时不查仓库级事项（宁可少催，不退回整仓库）。
    let owned = null;
    const normal = session.kind === 'normal';
    if (normal) {
      try { owned = sessionOwnership(auditOf(), session.id, { cwd }); }
      catch (error) { errors.push(`${session.id}/归属证据：审计日志读取失败：${error.message}`); }
    }
    const hasEvidence = !normal || (owned && (owned.branches.size > 0 || owned.worktrees.size > 0));
    const repo = hasEvidence && await isGitRepo(git, cwd);
    if (repo) {
      const scope = await repoScope({ cwd, git });
      // 判断前先把 origin/main 拉新：本地主检出常落后许多提交，拿旧数据催办或升级会冤枉会话。拉不到的事项标 verified:false，不升级。
      const fresh = await refreshOriginMain({ cwd, git });
      const scoped = fn => async () => (await fn()).map(item => ({ ...item, ...(scope ? { scope } : {}), verified: fresh }));
      // merged PR 取不到时未推送核查照常跑（只是少了已合并排除）。
      const prsOrEmpty = async () => { try { return await mergedPrs(); } catch { return []; } };
      await attempt('未推送提交', scoped(async () => checkUnpushedCommits({ cwd, git, mergedPrs: await prsOrEmpty() })));
      await attempt('残留 worktree', scoped(async () => checkMergedWorktrees({ cwd, git, mergedPrs: await mergedPrs() })));
      await attempt('台账', scoped(async () => {
        const prs = await mergedPrs();
        const entries = await readRemoteLedgerEntries({ cwd, git });
        let openPrs = [];
        try { openPrs = await listOpenPrs(cwd); } catch { /* 取不到按没有补登 PR 处理，宁可多问 */ }
        return checkLedgerGaps({ cwd, mergedPrs: prs, since: session.createdAt, entries, openPrs });
      }));
    }
    await attempt('followup', () => checkDueFollowups(session));
    return normal ? filterOwnedItems(items, owned) : items;
  };
  const collect = collectItems || defaultCollect;

  async function scan() {
    const result = { checked: [], woken: [], escalated: [], errors: [] };
    try {
      const at = now();
      nudges.prune(at);
      const listed = await listSessions();
      const tracked = trackSessionTransitions(listed, readState(stateFile), at, { quietMs });
      writeState(stateFile, tracked.state);
      // 太监检测不受 CHECK_WINDOW 限制（自带 30 分钟静默期）：对所有在册会话单独核查一遍。
      // 按会话类型分流（收口与太监同口径）：设计会话不查；调度会话只在它派发的 DAG run 全部完成后查。
      const gate = async session => {
        const kind = session.kind || 'scheduling';
        if (kind === 'design') return false;
        if (kind !== 'scheduling') return true;
        try { return dagRunsComplete(await dagRunsOf(session)); }
        catch (error) { result.errors.push(`${session.id}：DAG 对应关系读取失败：${error.message}`); return false; }
      };
      const dueIds = new Set(tracked.due.map(item => item.id));
      const stallOnly = (Array.isArray(listed) ? listed : []).filter(item => item?.id && !dueIds.has(item.id));
      const stallOf = session => {
        try { return detectStall(session, { now: at, idleSince: tracked.state.sessions?.[session.id]?.idleSince ?? null }); }
        catch (error) { result.errors.push(`${session.id}：太监检测失败：${error.message}`); return null; }
      };
      for (const session of [...tracked.due, ...stallOnly]) {
        const stall = stallOf(session);
        if (!dueIds.has(session.id) && !stall) continue;
        if (!await gate(session)) continue;
        result.checked.push(session.id);
        let items = [];
        if (dueIds.has(session.id)) {
          try { items = await collect(session, { errors: result.errors }); }
          catch (error) { result.errors.push(`${session.id}：核查失败：${error.message}`); if (!stall) continue; items = []; }
        }
        if (stall) items = [...(items || []), stall];
        // 逐项决定：催办（未满 2 次）、升级（催满 2 次仍未收口）或跳过（间隔内/已升级）。
        const plan = (items || []).filter(item => item?.kind && item.key).flatMap(item => {
          const id = closeoutItemId(session.id, item);
          const entry = nudges.get(id);
          // 调度会话是调度方：欠账只催 1 次，之后既不二催也不升级（工程欠账本就不该升级给主人，AGENTS.md §4.10）。
          if ((item.once || session.kind === 'scheduling') && (Number(entry?.nudges) || 0) >= 1) return [];
          const action = decideCloseoutAction(entry, { now: at });
          // 升级前必须是刚用 origin/main 复核过的证据；没复核成功（离线等）的事项推迟到下一轮，不拿旧数据发卡。
          if (action === 'escalate' && item.verified === false) return [];
          return action === 'skip' ? [] : [{ id, item, action, entry }];
        });
        const toNudge = plan.filter(item => item.action === 'nudge');
        const toEscalate = plan.filter(item => item.action === 'escalate');

        if (toNudge.length) {
          // 同一批里各项已催次数可能不同，文案按最多次数标注（第二次提醒）。
          const nudge = Math.max(0, ...toNudge.map(entry => Number(entry.entry?.nudges) || 0)) + 1;
          let woken = false;
          try { await sendMessage(session.id, buildCloseoutMessage(session, toNudge.map(entry => entry.item), { nudge })); woken = true; }
          catch (error) { result.errors.push(`${session.id}：唤醒失败：${error.message}`); }
          if (woken) {
            const ids = [];
            for (const { id, item, entry } of toNudge) {
              const count = (Number(entry?.nudges) || 0) + 1;
              nudges.set(id, { owner: item.scope ? 'scope' : 'session', nudges: count, lastAt: at, sessionId: session.id, escalatedAt: entry?.escalatedAt ?? null, evidence: item.evidence ?? '' });
              ids.push(id);
            }
            result.woken.push(session.id);
            log(`[session-closeout] 已唤醒会话 ${session.id}：${toNudge.length} 项欠账（第 ${nudge} 次提醒）`);
            try {
              await postEvent({
                id: `console:session-closeout:${seg(session.id)}:${sha(ids.join(','))}:n${nudge}`,
                type: 'session.closeout',
                subject: `session-closeout:${seg(session.id)}`,
                summary: clip(`会话收口欠账 ${toNudge.length} 项（第 ${nudge} 次提醒）：${toNudge.map(entry => entry.item.kind).join('、')}`, 80),
                detail: JSON.stringify({ sessionId: session.id, project: session.project ?? null, kind: session.kind ?? null, wokenAt: new Date(at).toISOString(), nudge, items: toNudge.map(({ id, item }) => ({ id, kind: item.kind, key: item.key, scope: item.scope ?? null, evidence: item.evidence })) }),
              });
            } catch (error) { result.errors.push(`${session.id}：审计事件投递失败：${error.message}`); }
          }
        }

        if (toEscalate.length) {
          let posted = false;
          try { await postEvent(buildEscalationEvent(session, toEscalate.map(entry => entry.item), { now: at })); posted = true; }
          catch (error) { result.errors.push(`${session.id}：升级事件投递失败：${error.message}`); }
          if (posted) {
            for (const { id, entry } of toEscalate) {
              nudges.set(id, { ...(entry || {}), nudges: Number(entry?.nudges) || MAX_NUDGES, lastAt: Number(entry?.lastAt) || at, sessionId: session.id, escalatedAt: at, evidence: entry?.evidence ?? '' });
            }
            result.escalated.push(session.id);
            log(`[session-closeout] 会话 ${session.id} 的 ${toEscalate.length} 项欠账催满 ${MAX_NUDGES} 次未收口，已投升级事件`);
          }
        }
      }
    } catch (error) {
      result.errors.push(`巡检失败：${error.message}`);
    }
    if (result.errors.length) log(`[session-closeout] 部分失败（下轮重试）：${result.errors.join('；')}`);
    return result;
  }

  return { scan };
}
