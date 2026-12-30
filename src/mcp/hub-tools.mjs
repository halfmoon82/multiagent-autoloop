// autoloop-hub：调度会话专用 MCP server（调度状态查询、自愈规则操作、受控取消与控制台文档读取）。
// 通过 stdio JSON-RPC 提供八个工具：只读 list_rules / list_runs / list_cards / read_console_doc，
// 受控写 resume_rule / pause_rule / run_rule（与控制台按钮同一套 Hub 动作），
// 以及受控写 cancel_dag_run（取消本调度会话名下归属可证明的根 DAG run）。
// 数据来自 Autoloop Hub（/v1/state）与 AGENT_AUTOLOOP_HOME 下的 rules.json。
// 安全边界：owner key 只用于 Hub 请求头，绝不进入工具输出、日志或 stderr；
// cancel_dag_run 的可信上下文（root/sessionId/store/trustedProject/consoleCall）只能由服务端注入 deps，
// MCP 调用方传入的任何 url/project/sessionId 覆盖字段一律拒绝（fail-closed）。
// tools/list 采用最小权限门控：仅在存在可信调度会话绑定（deps.sessionId 或 AGENT_AUTOLOOP_SESSION_ID）时才暴露 cancel_dag_run；
// 无绑定的默认 stdio 进程只列出原有 7 个工具，直接调用 cancel_dag_run 仍 fail-closed 拒绝。
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadConsoleConfig } from '../config.mjs';
import { hubRequest } from '../hub.mjs';
import { readHubSnapshotState } from '../card-closeout.mjs';
import { createRunStore } from '../dag-run.mjs';
import { dagCancel } from '../../scripts/sched-action.mjs';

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

// —— cancel_dag_run：受控取消根 DAG run（scheduling-cancel 批次 2A）——
// 归属核验完全复用 scripts/sched-action.mjs 的 dagCancel（dag.cancel 同一套严格状态机）：
// runId 白名单格式、仅根 run、scheduling:<sid> 会话必须活跃且与 run 项目一致、
// run 的 publish.authorizationBasis.sessionId 必须等于该会话（归属证明），缺一即拒绝。
// 可信上下文（root/sessionId/store/trustedProject/consoleCall）只能来自服务端注入的 deps；
// 调用方传入 runId/reason 之外的任何字段（url/project/sessionId 等覆盖可信上下文的企图）一律拒绝。
const CANCEL_RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/; // 与 scripts/sched-action.mjs 的 SESSION_ID_RE 同口径
const CANCEL_ALLOWED_KEYS = new Set(['runId', 'reason']);
const CANCEL_REASON_MAX = 500;

function cancelParamError(message) {
  const error = new Error(message);
  error.code = -32602;
  return error;
}

function normCancelProject(value) {
  const text = String(value ?? '').trim().replace(/[/\\]+$/, '');
  return text ? path.resolve(text) : '';
}

// 取消状态机口径（与控制台 POST /api/dag-runs/:id/cancel 返回的 run 对象一致）：
// 已 cancelled → cancelled；已受理（publish.cancelRequested）但未终结 → cancelling；其余透传 status。
function cancelStateOf(result) {
  const run = result && typeof result === 'object' ? result : {};
  const status = String(run.status ?? '').trim();
  if (status === 'cancelled') return 'cancelled';
  if (run.publish?.cancelRequested) return 'cancelling';
  return status || 'unknown';
}

async function cancelDagRun(args, deps) {
  const extra = Object.keys(args ?? {}).filter(key => !CANCEL_ALLOWED_KEYS.has(key));
  if (extra.length) throw cancelParamError(`cancel_dag_run 只接受 runId/reason；未知字段一律拒绝（不得覆盖可信上下文）：${extra.join(', ')}`);
  const runId = typeof args?.runId === 'string' ? args.runId.trim() : '';
  if (!CANCEL_RUN_ID_PATTERN.test(runId)) throw cancelParamError('runId 必须是 [A-Za-z0-9_-]{1,128} 的稳定标识（拒绝 ../ 等路径穿越与任意 URL）');
  let auditReason = '';
  if (args?.reason !== undefined) {
    if (typeof args.reason !== 'string' || !args.reason.trim() || args.reason.length > CANCEL_REASON_MAX) {
      throw cancelParamError(`reason 必须是不超过 ${CANCEL_REASON_MAX} 字符的非空字符串`);
    }
    auditReason = args.reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 200);
  }
  // 可信上下文 fail-closed：缺少服务端注入的 root/sessionId 时一律拒绝，绝不落控制台。
  const root = String(deps.root ?? '').trim();
  const sessionId = String(deps.sessionId ?? '').trim();
  if (!root) throw cancelParamError('服务端未注入可信上下文 root，拒绝取消');
  if (!CANCEL_RUN_ID_PATTERN.test(sessionId)) throw cancelParamError('服务端未注入可信调度会话 sessionId，拒绝取消');
  const store = deps.store || createRunStore({ directory: path.join(root, 'dag-runs') });
  if (deps.trustedProject !== undefined) {
    const trusted = normCancelProject(deps.trustedProject);
    if (!trusted) throw cancelParamError('可信项目路径 trustedProject 无效');
    let run = null;
    try { run = store.getRun(runId); } catch { /* run 不存在的统一报错由 dagCancel 给出 */ }
    if (run && normCancelProject(run.project) !== trusted) throw cancelParamError('目标 run 不属于服务端注入的可信项目，拒绝取消');
  }
  try {
    // dagCancel 内部固定 POST /api/dag-runs/<runId>/cancel（默认 consoleFetch 受控通道），绝不开放任意 URL。
    const outcome = await dagCancel({
      params: { runId },
      eventSubject: `scheduling:${sessionId}`,
      root,
      store,
      ...(deps.consoleCall ? { consoleCall: deps.consoleCall } : {}),
    });
    const state = cancelStateOf(outcome?.result);
    console.error(`[autoloop-hub] 写工具审计: cancel_dag_run runId=${runId} session=${sessionId} state=${state} ok${auditReason ? ` reason=${auditReason}` : ''}`);
    return { ok: true, runId, sessionId, state, result: outcome?.result ?? null };
  } catch (error) {
    // 拒绝/失败也留一行；只记错误类别与状态码，不记 message（避免把控制台响应体带进日志）。
    const detail = [error.name !== 'Error' ? error.name : null, error.status ? `status=${error.status}` : null].filter(Boolean).join(' ');
    console.error(`[autoloop-hub] 写工具审计: cancel_dag_run runId=${runId} session=${sessionId} 拒绝/失败 ${detail}`.trim());
    throw error;
  }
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
  {
    name: 'cancel_dag_run',
    description: '取消当前调度会话名下归属可证明的根 DAG run（POST /api/dag-runs/:runId/cancel）。受控写工具：只接受 runId 与可选 reason，归属核验（活跃 scheduling 会话、项目一致、publish.authorizationBasis.sessionId 归属证明）全部由服务端可信上下文完成；重复取消幂等返回成功与真实状态（cancelling/cancelled）。',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '必填。根 DAG run ID，须匹配 [A-Za-z0-9_-]{1,128}。' },
        reason: { type: 'string', description: '可选。取消原因（不超过 500 字符），写入本工具审计日志。' },
      },
      required: ['runId'],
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
  cancel_dag_run: cancelDagRun,
};

// root/sessionId/store/consoleCall/trustedProject 是 cancel_dag_run 的可信上下文：
// 只能由服务端宿主经 createRequestHandler/runStdioServer 注入（或测试直调 handleToolCall 传入），
// MCP 客户端无法伪造；缺省时 cancel_dag_run 自行 fail-closed 拒绝。
export async function handleToolCall(name, args = {}, { config, request = hubRequest, now, cooldowns, root, sessionId, store, consoleCall, trustedProject } = {}) {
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
    ...(root !== undefined ? { root } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(store !== undefined ? { store } : {}),
    ...(consoleCall !== undefined ? { consoleCall } : {}),
    ...(trustedProject !== undefined ? { trustedProject } : {}),
  };
  return implementation({ ...args }, deps);
}

// —— stdio JSON-RPC 主循环（仅直接执行 `node src/mcp/hub-tools.mjs` 时运行；被 import 时不启动）——

const LATEST_PROTOCOL_VERSION = '2025-06-18';

export function createRequestHandler(deps = {}) {
  // 最小权限门控 + 可信上下文注入：可信调度会话只能来自受控父进程注入的 deps.sessionId，
  // 或环境量 AGENT_AUTOLOOP_SESSION_ID（绝不读取调用方 JSON-RPC 参数）；root 回退至 AGENT_AUTOLOOP_HOME。
  // 无绑定 sessionId 时（如无会话上下文的默认 stdio 进程）tools/list 不暴露 cancel_dag_run（只返回原有 7 工具），
  // 但直接调用 cancel_dag_run 仍由 cancelDagRun 自身 fail-closed 拒绝——既满足最小权限，
  // 又不破坏 test/mcp-hub-tools.test.mjs:188 对精确 7 工具清单的守卫断言。
  const env = deps.env ?? process.env;
  const trustedSessionId = String(deps.sessionId || env.AGENT_AUTOLOOP_SESSION_ID || '').trim();
  const trustedRoot = String(deps.root || env.AGENT_AUTOLOOP_HOME || '').trim();
  const statefulDeps = {
    cooldowns: new Map(),
    ...deps,
    ...(trustedSessionId ? { sessionId: trustedSessionId } : {}),
    ...(trustedRoot ? { root: trustedRoot } : {}),
  };
  const listedTools = trustedSessionId
    ? TOOLS
    : TOOLS.filter(tool => tool.name !== 'cancel_dag_run');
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
    if (method === 'tools/list') return { tools: listedTools };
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
