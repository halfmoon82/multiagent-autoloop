// autoloop-hub：调度会话专用 MCP server（调度状态查询、自愈规则操作与控制台文档读取）。
// 通过 stdio JSON-RPC 提供七个工具：只读 list_rules / list_runs / list_cards / read_console_doc，
// 以及受控写 resume_rule / pause_rule / run_rule（与控制台按钮同一套 Hub 动作）。
// 宿主注入可信调度会话绑定时另广告 dag_cancel（#1512，受控取消本会话所属 root DAG run）。
// 数据来自 Autoloop Hub（/v1/state）与 AGENT_AUTOLOOP_HOME 下的 rules.json。
// 安全边界：owner key 只用于 Hub 请求头，绝不进入工具输出、日志或 stderr。
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConsoleConfig } from '../config.mjs';
import { hubRequest } from '../hub.mjs';
import { readHubSnapshotState } from '../card-closeout.mjs';
import {
  CANCEL_RUN_ID_RE,
  SchedActionError,
  cancelEndpoint,
  consoleFetch,
  parseSchedulingSubject,
  validateCancelRunId,
} from '../sched-action.mjs';
import { createRunStore, ROOT_NODE } from '../dag-run.mjs';
import { SessionArchive, resolveContinuationChain } from '../session-archive.mjs';
import { HUB_CANCEL_TOOL } from '../session-permission.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPOSITORY_ROOT = path.resolve(MODULE_DIR, '..', '..');
export const SERVER_NAME = 'autoloop-hub';
export const SERVER_VERSION = '0.1.0';
const MAX_ITEMS = 50;

// 与前端 public/format.mjs 的 projectName 归一保持一致：路径或 basename 都可匹配。
export function projectName(cwd) {
  const text = String(cwd || '').trim().replace(/[\\/]+$/, '');
  if (!text) return '未识别';
  const base = text.split(/[\\/]/).filter(Boolean).pop();
  return base || text;
}

export function matchesProject(value, filter) {
  if (!filter) return true;
  return projectName(value) === projectName(filter);
}

function scheduleLabel(rule) {
  if (rule.when?.cron) return `定时 · ${rule.when.cron}`;
  if (rule.when?.source) return `${rule.when.source} · ${(rule.when.types || []).join(', ')}`;
  return '手动触发';
}

function projectForRun(run, rules) {
  const direct = String(run.project || run.cwd || '').trim();
  if (direct) return direct;
  const rule = rules.find(item => item.name === run.rule);
  return String(rule?.cwd || '').trim() || '未识别';
}

function readRules(config) {
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  return raw.rules || [];
}

async function fetchState(deps) {
  return readHubSnapshotState(deps.config, { hub: deps.request });
}

async function listRules(args, deps) {
  const rules = readRules(deps.config);
  const state = await fetchState(deps);
  const lines = state.lines || [];
  const result = rules.map(rule => {
    const line = lines.find(item => item.name === rule.name);
    return {
      name: rule.name,
      schedule: scheduleLabel(rule),
      cwd: rule.cwd,
      project: projectName(rule.cwd),
      agent: rule.to,
      paused: line?.paused ? { reason: line.paused.reason || null, until: line.paused.until || null } : null,
    };
  }).filter(rule => matchesProject(rule.cwd, args.project));
  return { rules: result.slice(0, MAX_ITEMS) };
}

async function listRuns(args, deps) {
  const rules = readRules(deps.config);
  const state = await fetchState(deps);
  const result = (state.runs || []).map(run => {
    const project = projectForRun(run, rules);
    return {
      id: run.id,
      rule: run.rule,
      project: projectName(project),
      state: run.state,
      attempts: run.attempts || 0,
      text: run.error || run.summary || '',
      finishedAt: run.finishedAt || null,
    };
  }).filter(run => matchesProject(run.project, args.project));
  return { runs: result.slice(0, MAX_ITEMS) };
}

async function listCards(_args, deps) {
  const rules = readRules(deps.config);
  const state = await fetchState(deps);
  const result = (state.cards || [])
    .filter(card => (card.state || 'open') === 'open')
    .map(card => {
      const direct = String(card.project || card.cwd || '').trim();
      const rule = rules.find(item => item.name === card.rule);
      const project = direct || String(rule?.cwd || '').trim();
      return { id: card.id, title: card.title, text: card.text || '', project: projectName(project) };
    });
  return { cards: result.slice(0, MAX_ITEMS) };
}

const PROJECT_PROPERTY = {
  project: {
    type: 'string',
    description: '可选。按项目过滤：完整路径或目录名（basename）均可，与控制台项目筛选归一一致。缺省返回全部。',
  },
};

const NAME_PROPERTY = {
  name: { type: 'string', description: '规则名称（必填，非空字符串）。' },
  reason: { type: 'string', description: '可选。本次操作的原因，写入 Hub 请求。' },
};

// read_console_doc：按白名单相对路径读取控制台仓库文档（AGENTS.md / README.md / docs/*.md）。
// 会话提示词不再内联契约与架构全文，由本工具按需获取；白名单 + 根目录锚定防任意文件读取。
const DOC_MAX_BYTES = 16 * 1024;
const DOC_FILE_MAX_BYTES = 1024 * 1024;
const DOC_PATH_PATTERN = /^(?:AGENTS\.md|README\.md|docs\/[A-Za-z0-9._-]+\.md|docs\/install\/portable-agent-contract\.md)$/;

export function resolveConsoleDoc(root, relPath) {
  const rel = String(relPath ?? '').trim().replace(/^\.\//, '');
  const invalid = () => {
    const error = new Error(`path 不在允许清单内（仅 AGENTS.md、README.md、docs/*.md）：${String(relPath ?? '')}`);
    error.code = -32602;
    return error;
  };
  if (!rel || path.isAbsolute(String(relPath ?? '')) || rel.split('/').includes('..') || !DOC_PATH_PATTERN.test(rel)) throw invalid();
  const abs = path.resolve(root, rel);
  if (abs !== root && !abs.startsWith(root + path.sep)) throw invalid();
  const components = rel.split('/');
  for (let i = 1; i < components.length; i++) {
    let parent;
    try { parent = lstatSync(path.join(root, ...components.slice(0, i))); } catch {
      const error = new Error(`文档不存在：${rel}`);
      error.code = -32602;
      throw error;
    }
    if (!parent.isDirectory() || parent.isSymbolicLink()) {
      const error = new Error(`文档父路径不是普通目录或是符号链接：${rel}`);
      error.code = -32602;
      throw error;
    }
  }
  let stat;
  try { stat = lstatSync(abs); } catch {
    const error = new Error(`文档不存在：${rel}`);
    error.code = -32602;
    throw error;
  }
  // lstat 不跟随符号链接：链接文件 isFile() 为 false，拒绝仓库外借链读取。
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > DOC_FILE_MAX_BYTES) {
    const error = new Error(`文档不是普通文件或超过上限（${DOC_FILE_MAX_BYTES} 字节）：${rel}`);
    error.code = -32602;
    throw error;
  }
  return { absPath: abs, rel };
}

async function readConsoleDoc(args) {
  const requested = args?.path;
  const { absPath, rel } = resolveConsoleDoc(REPOSITORY_ROOT, requested);
  const data = readFileSync(absPath);
  const offset = args?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > data.length || (offset < data.length && (data[offset] & 0xc0) === 0x80)) {
    const error = new Error('offset 必须是文档内 UTF-8 字符边界的字节偏移');
    error.code = -32602;
    throw error;
  }
  let end = Math.min(offset + DOC_MAX_BYTES, data.length);
  while (end < data.length && (data[end] & 0xc0) === 0x80) end--;
  return { doc: rel, bytes: data.length, content: data.subarray(offset, end).toString('utf8'), nextOffset: end < data.length ? end : null };
}

const WRITE_TOOL_NAMES = ['resume_rule', 'pause_rule', 'run_rule'];

function requireRuleName(args) {
  if (typeof args?.name !== 'string' || !args.name.trim()) {
    const error = new Error('缺少必填参数 name（规则名称），且必须是非空字符串');
    error.code = -32602;
    throw error;
  }
  const name = args.name.trim();
  if (name.length > 200) {
    const error = new Error('规则名称过长');
    error.code = -32602;
    throw error;
  }
  return name;
}

function compactObject(entries) {
  return Object.fromEntries(Object.entries(entries).filter(([, value]) => value !== undefined && value !== ''));
}

const SUBJECT_PATTERN = /^[!-~]+$/; // 调度契约 §4.5：稳定 ASCII 标识，无空格、无控制字符

function requireValidSubject(args) {
  if (args?.subject === undefined) return undefined;
  if (typeof args.subject !== 'string' || !SUBJECT_PATTERN.test(args.subject)) {
    const error = new Error('subject 必须是稳定 ASCII 标识：可打印 ASCII、无空格（调度契约 §4.5）');
    error.code = -32602;
    throw error;
  }
  return args.subject;
}

// run_rule 进程内 per-rule 冷却：防注入/失控循环烧额度（代码层刹车，不只靠 prompt 纪律）。
// cooldowns Map 经 deps 注入：stdio 主循环持有一份贯穿进程生命周期的实例，测试可换新实例隔离。
const RUN_COOLDOWN_MS = 10 * 60 * 1000;
const defaultCooldowns = new Map(); // name -> 最近一次成功 run 的时间戳（now 由 deps 注入，便于测试）

function checkRunCooldown(cooldowns, name, now) {
  const previous = cooldowns.get(name);
  if (previous === undefined) return;
  const elapsed = now() - previous;
  if (elapsed < RUN_COOLDOWN_MS) {
    const remainingSeconds = Math.ceil((RUN_COOLDOWN_MS - elapsed) / 1000);
    const error = new Error(`规则「${name}」正在冷却：${remainingSeconds} 秒内已 run 过，剩余冷却约 ${remainingSeconds} 秒后才能重触发`);
    error.code = -32000;
    throw error;
  }
}

// 受控写工具：与控制台按钮同一套 Hub 动作（服务端直连）。run_rule 会启动 Agent 消耗额度，
// 属于调度契约 §4.2「自愈后恢复或重触发」的授权动作。每次调用打一行审计日志（不含密钥），
// 成功与失败（含冷却拒绝）都留痕；审计不记录响应体。
async function callRuleAction(args, deps, action) {
  const name = requireRuleName(args);
  const body = compactObject({ reason: args?.reason, ...(action === 'run' ? { subject: requireValidSubject(args) } : {}) });
  const now = deps.now || Date.now;
  const cooldowns = deps.cooldowns || defaultCooldowns;
  try {
    if (action === 'run') checkRunCooldown(cooldowns, name, now);
    const result = await deps.request(deps.config, `/v1/rules/${encodeURIComponent(name)}/${action}`, { method: 'POST', body });
    if (action === 'run') cooldowns.set(name, now());
    console.error(`[autoloop-hub] 写工具审计: ${action}_rule name=${name} ok`);
    return result;
  } catch (error) {
    // 失败/拒绝也留一行；只记错误类别与状态码，不记 message（避免把 Hub 响应体带进日志）。
    const detail = [error.name !== 'Error' ? error.name : null, error.status ? `status=${error.status}` : null, error.code !== undefined ? `code=${error.code}` : null].filter(Boolean).join(' ');
    console.error(`[autoloop-hub] 写工具审计: ${action}_rule name=${name} 拒绝/失败 ${detail}`.trim());
    throw error;
  }
}

// —— #1512 受控取消（2026-12-30 主人授权）：调度会话经 MCP 取消「本会话所属」的 root DAG run ——
// 信任边界：模型只能传 runId（+ 可选 reason）。会话身份只认宿主注入的可信绑定
// （deps.session / deps.trustedSession，或宿主启动 stdio 子进程时注入的
// AGENT_AUTOLOOP_SCHEDULING_SESSION=scheduling:<id>）；项目、root 归属与授权基础一律从
// 本机 run store 与会话存档反查，绝不采信模型传入的 sessionId / project / url。
// 端点固定为 cancelEndpoint(runId)（控制台既有取消状态机与审计），永不外扩为任意 URL。
export const TRUSTED_SESSION_ENV = 'AGENT_AUTOLOOP_SCHEDULING_SESSION';
const CANCEL_TOOL_KEYS = ['runId', 'reason'];
const CANCEL_JOURNAL_DIR = 'mcp-dag-cancel';
const cancelAuditLabel = `写工具审计: ${HUB_CANCEL_TOOL}`;

const text = value => String(value ?? '').trim();
const normPath = value => {
  const s = text(value).replace(/[/\\]+$/, '');
  return s ? path.resolve(s) : '';
};

// 归属/参数类拒绝一律 fail closed：永久（不重试），且不给模型任何「再试别的入口」的暗示。
function denyCancel(message, { status = 403 } = {}) {
  const error = new SchedActionError(message, { status, permanent: true });
  error.code = -32602;
  return error;
}

/**
 * 解析宿主注入的可信调度会话绑定。优先级：进程内注入（deps.session/trustedSession）> 环境变量。
 * 两种形态都只接受 `scheduling:<id>` 主体或裸 ID（CANCEL_RUN_ID_RE 同款保守白名单，
 * 与 runId 同一形状口径），任何其它内容视为「无可信绑定」。宿主未注入即返回 null（不广告工具、调用即拒）。
 */
export function trustedSessionBinding(deps = {}, env = process.env) {
  const injected = deps?.session ?? deps?.trustedSession ?? null;
  let sessionId = null;
  let declaredProject = '';
  if (typeof injected === 'string') {
    sessionId = parseSchedulingSubject(injected) || (CANCEL_RUN_ID_RE.test(text(injected)) ? text(injected) : null);
  } else if (injected && typeof injected === 'object') {
    const id = text(injected.id);
    sessionId = parseSchedulingSubject(injected.subject) || (CANCEL_RUN_ID_RE.test(id) ? id : null);
    declaredProject = text(injected.project);
  }
  if (!sessionId) sessionId = parseSchedulingSubject(text(env?.[TRUSTED_SESSION_ENV]));
  if (!sessionId) return null;
  return { sessionId, project: declaredProject };
}

// 取消台账（跨进程幂等 + 状态回收）：<root>/mcp-dag-cancel/<runId>.json。
// runId 已过 CANCEL_RUN_ID_RE 白名单（无 / 无 .. ），文件名不可穿越；tmp + rename 原子写。
function createCancelJournal(root) {
  const dir = path.join(root, CANCEL_JOURNAL_DIR);
  const fileFor = runId => path.join(dir, `${runId}.json`);
  return {
    read(runId) {
      try { return JSON.parse(readFileSync(fileFor(runId), 'utf8')); } catch { return null; }
    },
    write(entry) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = fileFor(entry.runId);
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify(entry, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    },
  };
}

// 进程内并发去重：同一 runId 的并发调用共用一次 POST，避免重复取消打两次控制台。
const defaultCancelInFlight = new Map();

async function requireOwnership(root, binding, dagRoot) {
  const archive = new SessionArchive(root);
  const { sessions } = await archive.loadAllDetailed({ markActive: false });
  const session = sessions.find(item => item.id === binding.sessionId);
  if (!session) throw denyCancel(`scheduling session ${binding.sessionId} does not exist; refusing DAG cancellation`);
  if (session.kind !== 'scheduling') throw denyCancel(`session ${session.id} is not a scheduling session`);
  if (session.endStatus !== 'active') throw denyCancel(`scheduling session ${session.id} is no longer active`);
  const runProject = normPath(dagRoot.project);
  if (!runProject) throw denyCancel('target DAG run has no valid project path');
  if (normPath(session.project) !== runProject) throw denyCancel(`scheduling session ${session.id} belongs to another project`);
  // 宿主声明的项目若与会话存档矛盾，按注入不可信处理（防止宿主配置被投毒后跨项目取消）。
  if (binding.project && normPath(binding.project) !== normPath(session.project)) {
    throw denyCancel(`宿主注入的项目绑定与会话存档 ${binding.sessionId} 不一致；拒绝取消`);
  }
  const ownerSessionId = text(dagRoot.publish?.authorizationBasis?.sessionId);
  const owner = ownerSessionId ? resolveContinuationChain(root, ownerSessionId, { project: dagRoot.project, kind: 'scheduling' }) : null;
  if (!owner?.resolved || owner.sessionId !== session.id) {
    throw denyCancel('DAG run is not proven to belong to the scheduling session');
  }
  return session;
}

async function dagCancel(args, deps) {
  const unexpected = Object.keys(args || {}).filter(key => !CANCEL_TOOL_KEYS.includes(key));
  if (unexpected.length) {
    throw denyCancel(`${HUB_CANCEL_TOOL} 只接受 runId / reason；拒绝未受控参数：${unexpected.join(', ')}（会话与项目绑定只认宿主注入）`);
  }
  const runId = validateCancelRunId(args?.runId);
  const binding = trustedSessionBinding(deps, deps.env || process.env);
  if (!binding) {
    throw denyCancel(`${HUB_CANCEL_TOOL} 缺少宿主注入的可信调度会话绑定（${TRUSTED_SESSION_ENV}）；拒绝取消`);
  }
  const root = deps.config.root; // 触发 loadConsoleConfig：只认本机可信 home，绝不接受模型给的目录
  const journal = deps.cancelJournal || createCancelJournal(root);
  const prior = journal.read(runId);
  if (prior?.status === 'cancelled' && prior.sessionId === binding.sessionId) {
    console.error(`[autoloop-hub] ${cancelAuditLabel} runId=${runId} 幂等命中（已取消，未重复调用控制台）`);
    return { ok: true, runId, sessionId: binding.sessionId, duplicate: true, result: prior.result ?? null };
  }
  const inFlight = deps.cancelInFlight || defaultCancelInFlight;
  const flightKey = `${binding.sessionId}:${runId}`; // 按会话分键：别的会话不能搭车跳过自己的归属校验
  if (inFlight.has(flightKey)) return inFlight.get(flightKey);
  const attempt = (async () => {
    try {
      const store = deps.runStore || createRunStore({ directory: path.join(root, 'dag-runs') });
      let dagRoot;
      try { dagRoot = store.getRun(runId); }
      catch (error) {
        const notFound = error?.code === 'ENOENT' || /ENOENT/.test(String(error?.message || ''));
        throw denyCancel(`failed to read DAG run ${runId}: ${error.message}`, { status: notFound ? 404 : 400 });
      }
      if (dagRoot.nodeId !== ROOT_NODE) throw denyCancel(`run ${runId} is not a DAG root run`);
      await requireOwnership(root, binding, dagRoot);
      // 复用控制台既有取消端点与状态机；consoleFetch 已把连接失败/超时归为 permanent:false（可重试）。
      const result = await (deps.consoleCall || consoleFetch)(cancelEndpoint(runId), { body: compactObject({ reason: text(args?.reason) }) });
      journal.write({ runId, sessionId: binding.sessionId, status: 'cancelled', at: new Date().toISOString(), result: result ?? null });
      console.error(`[autoloop-hub] ${cancelAuditLabel} runId=${runId} ok`);
      return { ok: true, runId, sessionId: binding.sessionId, duplicate: false, result: result ?? null };
    } catch (error) {
      // 失败绝不固化为已取消：台账记 failed + 是否可重试，下次调用仍会重新走归属校验与控制台。
      const retryable = error?.permanent === false;
      const detail = [error.status ? `status=${error.status}` : null, error.code !== undefined ? `code=${error.code}` : null, retryable ? 'retryable' : 'permanent'].filter(Boolean).join(' ');
      try {
        journal.write({ runId, sessionId: binding.sessionId, status: 'failed', retryable, at: new Date().toISOString(), errorKind: error?.name || 'Error' });
      } catch { /* 台账写失败不掩盖原始错误 */ }
      console.error(`[autoloop-hub] ${cancelAuditLabel} runId=${runId} 拒绝/失败 ${detail}`.trim());
      throw error;
    } finally {
      inFlight.delete(flightKey);
    }
  })();
  inFlight.set(flightKey, attempt);
  return attempt;
}

const CANCEL_TOOL_SPEC = {
  name: HUB_CANCEL_TOOL,
  description: '受控取消「本调度会话所属」的 root DAG run（POST /api/dag-runs/<id>/cancel，与控制台取消按钮同一状态机）。只接受 runId：会话身份由宿主注入的可信绑定裁定，项目与归属从本机 run store / 会话存档反查，不接受 sessionId / project / url 覆盖。目标必须是 root DAG run 且 publish.authorizationBasis.sessionId 与本会话一致，否则拒绝。重复取消幂等（返回 duplicate:true，不重复调用控制台）；超时、连接失败或非 2xx 一律不报成功，可重试。',
  inputSchema: {
    type: 'object',
    properties: {
      runId: { type: 'string', description: '必填。要取消的 root DAG run id（[A-Za-z0-9_-]{1,128}）。' },
      reason: { type: 'string', description: '可选。取消原因，随请求体带给控制台审计。' },
    },
    required: ['runId'],
    additionalProperties: false,
  },
};

/**
 * 对外广告的工具清单。dag_cancel 只在宿主注入了可信调度会话绑定时出现（fail closed：
 * 未绑定的会话/子进程根本看不到这个工具，而不是看到后调用被拒）。
 */
export function advertisedTools(deps = {}) {
  return trustedSessionBinding(deps, deps.env || process.env) ? [...TOOLS, CANCEL_TOOL_SPEC] : TOOLS;
}

export const TOOLS = [
  {
    name: 'list_rules',
    description: '列出调度规则：名称、触发方式、工作目录所属项目与暂停状态（数据来自 rules.json + Hub 状态线）。只读。',
    inputSchema: { type: 'object', properties: PROJECT_PROPERTY, additionalProperties: false },
  },
  {
    name: 'list_runs',
    description: '列出最近调度轮次：id、规则、状态、尝试次数、错误/概要摘要与完成时间。只读。',
    inputSchema: { type: 'object', properties: PROJECT_PROPERTY, additionalProperties: false },
  },
  {
    name: 'list_cards',
    description: '列出待处理的开放卡片：id、标题与正文摘要。只读。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'read_console_doc',
    description: '按白名单相对路径读取调度控制台文档全文（AGENTS.md、README.md、docs/*.md），用于按需获取调度契约/架构细节，代替在会话提示词里内联全文。只读。',
    inputSchema: {
      type: 'object',
      properties: { path: { type: 'string', description: '必填。文档相对路径，如 docs/scheduling-contract.md。' }, offset: { type: 'integer', minimum: 0, description: '字节偏移；继续读取时使用上页 nextOffset。' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'resume_rule',
    description: '恢复一条已暂停的调度规则（POST /v1/rules/:name/resume）。受控写工具，用于自愈完成后恢复规则。',
    inputSchema: { type: 'object', properties: NAME_PROPERTY, required: ['name'], additionalProperties: false },
  },
  {
    name: 'pause_rule',
    description: '暂停一条调度规则（POST /v1/rules/:name/pause），例如额度耗尽时避免盲目重试。受控写工具。',
    inputSchema: { type: 'object', properties: NAME_PROPERTY, required: ['name'], additionalProperties: false },
  },
  {
    name: 'run_rule',
    description: '立即触发一次规则（POST /v1/rules/:name/run），会启动 Agent 消耗额度；仅用于自愈验证后的重触发。同一规则 10 分钟内重复 run 会被冷却拒绝（code -32000，错误含剩余冷却秒数）。受控写工具。',
    inputSchema: {
      type: 'object',
      properties: { ...NAME_PROPERTY, subject: { type: 'string', description: '可选。本次运行的稳定 ASCII 事件标识。' } },
      required: ['name'],
      additionalProperties: false,
    },
  },
];

const IMPLEMENTATIONS = {
  list_rules: listRules,
  list_runs: listRuns,
  list_cards: listCards,
  read_console_doc: readConsoleDoc,
  resume_rule: (args, deps) => callRuleAction(args, deps, 'resume'),
  pause_rule: (args, deps) => callRuleAction(args, deps, 'pause'),
  run_rule: (args, deps) => callRuleAction(args, deps, 'run'),
  [HUB_CANCEL_TOOL]: dagCancel,
};

export async function handleToolCall(name, args = {}, { config, request = hubRequest, now, cooldowns, ...trusted } = {}) {
  const implementation = IMPLEMENTATIONS[name];
  if (!implementation) {
    const error = new Error(`未知工具：${String(name)}。可用工具：${TOOLS.map(tool => tool.name).join(', ')}`);
    error.code = -32602;
    throw error;
  }
  let loadedConfig;
  const deps = {
    get config() { return config || (loadedConfig ??= loadConsoleConfig()); },
    request,
    ...(now ? { now } : {}),
    ...(cooldowns ? { cooldowns } : {}),
    // 可信上下文（宿主/测试注入，模型不可写）：会话绑定、home、run store、控制台调用与取消台账。
    ...trusted,
  };
  return implementation({ ...args }, deps);
}

// —— stdio JSON-RPC 主循环（仅直接执行 `node src/mcp/hub-tools.mjs` 时运行；被 import 时不启动）——

const LATEST_PROTOCOL_VERSION = '2025-06-18';

export function createRequestHandler(deps = {}) {
  const statefulDeps = { cooldowns: new Map(), ...deps };
  return async function handleRequest(message) {
    const { id, method, params } = message;
    if (method === 'initialize') {
      return {
        protocolVersion: params?.protocolVersion || LATEST_PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: { name: SERVER_NAME, title: 'Autoloop Hub 调度状态查询、自愈规则操作与控制台文档读取', version: SERVER_VERSION },
      };
    }
    if (method === 'ping') return {};
    if (method === 'tools/list') return { tools: advertisedTools(statefulDeps) };
    if (method === 'tools/call') {
      try {
        const result = await handleToolCall(params?.name, params?.arguments || {}, statefulDeps);
        console.error(`[autoloop-hub] tool call ok: ${params?.name}`); // 只记工具名，不记参数与任何密钥
        return { content: [{ type: 'text', text: JSON.stringify(result) }] };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `工具调用失败：${error.message}` }],
          isError: true,
        };
      }
    }
    const error = new Error(`不支持的 JSON-RPC 方法：${String(method)}`);
    error.code = -32601;
    throw error;
  };
}

export function runStdioServer(deps = {}, { stdin = process.stdin, stdout = process.stdout } = {}) {
  const handleRequest = createRequestHandler(deps);
  let buffer = '';
  stdin.on('data', async chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); }
      catch {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: '无法解析的 JSON-RPC 消息' } })}\n`);
        continue;
      }
      if (message.id === undefined || message.id === null) continue; // notification：initialize 之后无需响应
      try {
        const result = await handleRequest(message);
        if (result !== undefined) stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`);
      } catch (error) {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: error.code ?? -32603, message: error.message } })}\n`);
      }
    }
  });
}

const invokedDirectly = (() => {
  try { return process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href; }
  catch { return false; }
})();

if (invokedDirectly) runStdioServer();
