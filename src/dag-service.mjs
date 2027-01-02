// 控制台 DAG 服务：创建/列表/详情/取消/slot-release。服务端生成授权快照；证据缺失 fail closed。
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import path from 'node:path';
import { loadConsoleConfig } from './config.mjs';
import { postSchedulingEvent as defaultPostSchedulingEvent } from './hub.mjs';
import { ALLOWED_ACTIONS, DENIED_ACTIONS, HIGH_RISK_ACTIONS, HIGH_RISK_ACTION_INFO, MAX_SLOTS, ROOT_NODE, DagRunError, createRunStore, isTerminal, belongsToRoot, rootIdentity, snapshotIntact, grantDiagnostic } from './dag-run.mjs';
import { createIncrementalDirCache } from './hub-state-cache.mjs';
import { reviveNode, declaredArtifacts } from './dag-controller.mjs';
import { seg } from './dag-slots.mjs';
import { parallelShape } from './dag.mjs';
import { assertDesignCoverage, loadNativePlan } from './dag-plan.mjs';
import { checkCapabilities, checkInitialization } from './vibe-adapter.mjs';
import { createPlanDigest, loadVibePlan } from './vibe-plan.mjs';
import { defaultGit } from './git-safe.mjs';
import { ensureMirror } from './dag-mirror.mjs';
import { buildDagRing } from './dag-model.mjs';
import { formatUsage, sumUsage } from '../public/dag-model.mjs';
import { freezeDesignBaseline } from './design-baseline.mjs';
import { smokeApprovedDesign as defaultSmokeApprovedDesign, verifyDesign as defaultVerifyDesign, createVerifierDepsCache } from './design-verify.mjs';
import { DispatchWorkspaceError, assertDagConsumers, assertDispatchWorkspace } from './dag-wiring.mjs';
import { assertNoDispatchMaintenance } from './runtime-maintenance.mjs';
import { resolveContinuationChain } from './session-archive.mjs';

export class DagServiceError extends Error {
  constructor(message, status = 400, { code = null, details = undefined } = {}) {
    super(message); this.name = 'DagServiceError'; this.status = status;
    if (code) this.code = code;
    if (details !== undefined) this.details = details;
  }
}
const CODE_STATUS = { CONFLICT: 409, RELEASE_DENIED: 409, CORRUPT_STATE: 500 };
export const CREATION_RESULT_TTL_MS = 10 * 60 * 1000;
export const CREATION_AUDIT_FILE = 'dag-creations.jsonl';
export const CREATION_AUDIT_MAX_RESULTS = 20;
const CREATION_AUDIT_TAIL_BYTES = 256 * 1024;
const COMPLETED_CREATION_ID_LIMIT = 200;
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SAFE_SUBCMD_RE = /^[a-z][a-z0-9-]{1,24}$/;
function summarizeFailedCommand(cmdLine, exitCode = null) {
  const tokens = String(cmdLine ?? '').trim().split(/\s+/).filter(Boolean);
  let label = '';
  if (tokens.length) {
    const bin = path.basename(tokens[0].replace(/^['"]|['"]$/g, ''));
    if (bin === 'git') {
      let sub = '';
      for (let i = 1; i < tokens.length; i += 1) {
        const tok = tokens[i];
        if (tok === '-c' || tok === '-C' || tok === '--git-dir' || tok === '--work-tree') { i += 1; continue; }
        if (tok.startsWith('-')) continue;
        if (SAFE_SUBCMD_RE.test(tok)) { sub = tok; break; }
        break;
      }
      label = sub ? `git ${sub}` : 'git';
    } else if (/^[a-zA-Z0-9._-]{1,32}$/.test(bin)) {
      label = bin;
    }
  }
  const parts = [];
  if (label) parts.push(label);
  if (Number.isInteger(exitCode) && exitCode > 0) parts.push(`退出码 ${exitCode}`);
  return parts.length ? `命令执行失败（${parts.join('，')}）` : '命令执行失败';
}

const redactCreationError = (value, { code = null } = {}) => {
  const exitCode = Number.isInteger(code) && code > 0 ? code : null;
  let hadCommandFailed = false;
  let text = String(value ?? '').replace(/Command failed:\s*([^\r\n]+)/gi, (_match, cmdLine) => {
    hadCommandFailed = true;
    return summarizeFailedCommand(cmdLine, exitCode);
  });
  if (!hadCommandFailed && exitCode && !text.includes(String(exitCode))) {
    text = `${text}（退出码 ${exitCode}）`;
  }
  return text
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/([?&](?:access_token|token|api[_-]?key|key|secret|password|passwd|auth|signature|sig|credential)=)[^&\s"'<>]+/gi, '$1***')
    .replace(/(-c\s+["']?http\.[^\s=]*extraheader=)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n]+)/gi, '$1***')
    .replace(/\b(?:authorization|proxy-authorization)\s*[=:][^\r\n]*/gi, 'Authorization: ***')
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._+/=-]{8,}/gi, '$1 ***')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|glpat-[A-Za-z0-9_-]{10,}|npm_[A-Za-z0-9_-]{10,}|xox[baprs]-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)/g, '***')
    .replace(/(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]*(?:=| +))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
    .replace(/(\b[A-Za-z0-9_]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_]*["']?[ \t]*[=:][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
    .slice(0, 600);
};

function canonicalProjectPath(value) {
  try { return realpathSync.native(String(value)); }
  catch { return path.resolve(String(value)); }
}

const stageLabelForInterrupt = stage => {
  if (stage === 'design-preflight') return '设计预检';
  if (stage === 'mirror') return '同步远端镜像';
  return '校验计划';
};

function statAuditFile(file) {
  try {
    const st = statSync(file);
    if (!st.isFile()) return null;
    return { size: st.size, sig: `${st.ino}:${st.size}:${st.mtimeMs}` };
  } catch { return null; }
}

function readAuditTailText(file, size) {
  if (size <= 0) return '';
  if (size <= CREATION_AUDIT_TAIL_BYTES) return readFileSync(file, 'utf8');
  // shortcut: 仅读末尾 256KB 窗口恢复最近创建终态与在途记录，日志超大后如需全历史检索应改用分段轮转索引
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(CREATION_AUDIT_TAIL_BYTES);
    const bytesRead = readSync(fd, buf, 0, CREATION_AUDIT_TAIL_BYTES, size - CREATION_AUDIT_TAIL_BYTES);
    const chunk = buf.subarray(0, bytesRead).toString('utf8');
    const nl = chunk.indexOf('\n');
    return nl >= 0 ? chunk.slice(nl + 1) : '';
  } finally { closeSync(fd); }
}

function resolveActiveSchedulingSessionId({ project, root, schedulingSessions, preferredSessionId = null } = {}) {
  if (!project) return null;
  const canon = value => { try { return realpathSync.native(String(value)); } catch { return path.resolve(String(value)); } };
  const target = canon(project);
  const sameProj = candidate => Boolean(candidate) && (candidate === project || canon(candidate) === target);
  const candidates = new Map();

  if (schedulingSessions?.sessions instanceof Map) {
    for (const rec of schedulingSessions.sessions.values()) {
      if (!rec || (rec.kind || 'scheduling') !== 'scheduling') continue;
      if (rec.closed || ['closing', 'closed'].includes(rec.status)) continue;
      if (!sameProj(rec.project)) continue;
      candidates.set(rec.id, {
        id: rec.id,
        updatedAt: String(rec.updatedAt || rec.createdAt || ''),
        hasHub: Boolean(rec.hub),
        healthy: rec.status !== 'error',
      });
    }
  } else if (typeof schedulingSessions?.list === 'function') {
    try {
      const listed = schedulingSessions.list();
      if (Array.isArray(listed)) {
        for (const rec of listed) {
          if (!rec || (rec.kind || 'scheduling') !== 'scheduling') continue;
          if (['closing', 'closed'].includes(rec.status)) continue;
          if (!sameProj(rec.project)) continue;
          candidates.set(rec.id, {
            id: rec.id,
            updatedAt: String(rec.updatedAt || rec.createdAt || ''),
            hasHub: Boolean(rec.hubSubject),
            healthy: rec.status !== 'error',
          });
        }
      }
    } catch { /* ignore */ }
  }

  if (preferredSessionId && candidates.has(preferredSessionId)) return preferredSessionId;

  if (root) {
    const dir = path.join(root, 'console-sessions');
    let files = [];
    try { files = readdirSync(dir); } catch { files = []; }
    for (const name of files) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -5);
      if (!SESSION_UUID_RE.test(id) || candidates.has(id)) continue;
      try {
        const rec = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
        if (!rec || (rec.kind || 'scheduling') !== 'scheduling' || rec.endStatus !== 'active') continue;
        if (!sameProj(rec.project)) continue;
        let hasHub = false;
        const hubFile = path.join(dir, `${id}.hub.json`);
        if (existsSync(hubFile)) {
          const hub = JSON.parse(readFileSync(hubFile, 'utf8'));
          if (hub?.closed === true) continue;
          hasHub = Number.isSafeInteger(hub?.lastEventId) && hub.lastEventId > 0;
        }
        candidates.set(id, { id, updatedAt: String(rec.updatedAt || rec.createdAt || ''), hasHub, healthy: true });
      } catch { /* skip unreadable archive */ }
    }
  }

  if (preferredSessionId && candidates.has(preferredSessionId)) return preferredSessionId;
  const sorted = [...candidates.values()].sort((a, b) =>
    (Number(b.hasHub) - Number(a.hasHub))
    || (Number(b.healthy) - Number(a.healthy))
    || b.updatedAt.localeCompare(a.updatedAt));
  return sorted[0]?.id || null;
}
// POST /api/dag-runs 同步等待上限：小计划照旧 201 直接返回；超过就 202，创建在后台继续（sched-action 客户端超时 90s）。
const DAG_CREATE_WAIT_MS = 20_000;
const PENDING = Symbol('pending');
// 同一个 dag-runs 目录在 server 与会话管理器之间共享在途创建表，使口令 202 后台预检对 GET /api/dag-runs 立即可见且幂等去重。
const SHARED_CREATIONS = new Map();
const COMPLETED_CREATION_IDS = new WeakMap();
let nextCreationSeq = 0;
function completedIdsFor(table) {
  let set = COMPLETED_CREATION_IDS.get(table);
  if (!set) { set = new Set(); COMPLETED_CREATION_IDS.set(table, set); }
  return set;
}
function rememberCompletedCreationId(table, creationId) {
  if (!creationId) return;
  const set = completedIdsFor(table);
  set.add(creationId);
  if (set.size > COMPLETED_CREATION_ID_LIMIT) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}
function creationsTableFor(injected, storeDirectory, root) {
  if (injected && !injected.directory) return new Map();
  const dir = injected?.directory || storeDirectory || (root ? path.join(root, 'dag-runs') : null);
  if (!dir) return new Map();
  const key = path.resolve(dir);
  let table = SHARED_CREATIONS.get(key);
  if (!table) { table = new Map(); SHARED_CREATIONS.set(key, table); }
  return table;
}

// 口令语法（白名单）：首句必须整句是「[作为…调度方，][请]按/实施/执行/启动/派发/推进 [已确认][计划] <计划引用>[（备注）] [建链/派发/启动 DAG…]」。
// 整句锚定匹配，延后/条件/提问/名词性提及（「明天再建链」「如果…就建链」「…的派发顺序」）都落在白名单之外；只出现计划关键词不构成执行授权。
const HIGH_RISK_ENABLE_VERB = '(?:开启|勾选|附加授权|请求(?:开启|授权)|允许(?:开启|勾选|执行)|一并(?:开启|执行)|同时(?:开启|执行))';
const PLAN_ID = '[a-z0-9]+(?:-[a-z0-9]+)*';
const PLAN_REF = '[\x60\'"「『《]?(?:(?:\\/[^\\s，,；;（()）\x60\'"「」『』]+\\/)?docs\\/dag-plans\\/' + PLAN_ID + '\\.json|\\d{4}-\\d{2}-\\d{2}-' + PLAN_ID + ')[\x60\'"」』》]?';
const PLAN_QUALIFIER = '(?:(?:已确认|原生)的?\\s*)?(?:DAG\\s*)?(?:计划\\s*)?';
const PLAN_NOTE = '(?:\\s*[（(][^（()）]{0,120}[）)])*';
const DISPATCH_TAIL = '(?:建链并?派发|创建并派发|建链|派发|(?:启动|创建|运行)\\s*DAG|执行|实施|推进|开工)';
const DISPATCH_DIRECTIVE = new RegExp('^'
  + '(?:(?:项目(?:路径|目录)?|project|仓库|repo)\\s*[:=：]\\s*\\S+\\s+)*'
  + '(?:作为[^，,。\\s]{0,12}调度(?:方|会话|员|Agent)[，,]\\s*)?'
  + '(?:请\\s*)?(?:'
  + '(?:按照?|依照)\\s*' + PLAN_QUALIFIER + PLAN_REF + PLAN_NOTE + '\\s*' + DISPATCH_TAIL
  + '|(?:实施|执行|启动|派发|推进)\\s*' + PLAN_QUALIFIER + PLAN_REF + PLAN_NOTE + '(?:\\s*' + DISPATCH_TAIL + ')?'
  + ')'
  // 同句夹带「并开启高风险动作 …」仍算口令候选，交给后面的高风险门禁给出明确拒绝原因
  + '(?<highRisk>(?:[，,]\\s*(?:并且?|同时|且)?\\s*' + HIGH_RISK_ENABLE_VERB + '[^，,]{0,40}(?:高风险|' + HIGH_RISK_ACTIONS.join('|') + ')[^，,]{0,40})*)'
  + '\\s*\\.?$', 'i');
// 首句之后的补充说明里出现撤回/暂缓，同样不建链。
const DISPATCH_HOLD = /(?:先别|先不要|先不|暂时不要|暂不|暂缓|暂停)\s*(?:动|开始|开工|处理|继续)|等我(?:确认|通知|回复|同意|批准|说|消息)|等通知|(?:稍后|晚点|明天|以后|回头|过后|之后)再/;

const HIGH_RISK_NEGATION = /(?:不(?:开启|允许|勾选|包含|含|授权|在授权|自动触发)|未(?:批准|授权|勾选|开启)|禁止|严禁|勿|不含|无高风险|高风险动作\s*(?:为空|为\s*0)|各自授权边界|独立授权|另行授权)/i;

function isGlobalDispatchVeto(sentence) {
  return /(?:不要|禁止|切勿|勿|别|先别|暂别|暂不|先不|暂缓|不用|无需|不必|不能|不可|不得|不准|不是(?:让你|要)?|不)\s*按(?:\s*(?:这个|此|该|本|已确认|上述|原生|修订\d*))?\s*(?:计划|DAG|docs\/dag-plans\/|\d{4}-\d{2}-\d{2}-)/i.test(sentence)
    || /(?:不要|禁止|切勿|勿|别|先别|暂别|暂不|先不|暂缓|不用|无需|不必)\s*按\b[^。！？!?；;\n\r]{0,120}?(?:派发|建链|推进|启动|创建\s*DAG|运行\s*DAG|执行|实施)/i.test(sentence)
    || /(?:不要|禁止|切勿|勿|别|先别|暂别|暂不|先不|暂缓|暂停|停止|取消|终止|不用|无需|不必|不能|不可|不得|不准|不是(?:让你|要))\s*(?!重复|再次|二次|另建|多次|反复|自己|自行|让我)(?:(?:去|再)?(?:建链|派发(?!审阅)|创建\s*DAG|启动\s*(?:DAG|计划)|运行\s*DAG|实施(?:该|此|这个|本|已确认|原生)?\s*计划|执行(?:该|此|这个|本|已确认|原生)?\s*计划|推进|开工|开始执行))/i.test(sentence);
}

function extractRequestedHighRiskActions(raw) {
  const requested = new Set();
  for (const arrMatch of raw.matchAll(/(?:selectedOptionalActions|optionalHighRiskActions)\s*[:=：]\s*\[([^\]]*)\]/gi)) {
    const body = arrMatch[1] || '';
    for (const action of HIGH_RISK_ACTIONS) {
      const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`\\b${escaped}\\b`, 'i').test(body)) requested.add(action);
    }
  }
  for (const clause of raw.split(/[。！？；;\n\r]+/)) {
    const seg = clause.trim();
    if (!seg) continue;
    for (const action of HIGH_RISK_ACTIONS) {
      const escaped = action.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const negatedSpecific = new RegExp(`(?:不|未|勿|禁止|严禁|不含|不包含|不在)[^，,]{0,18}\\b${escaped}\\b|\\b${escaped}\\b[^，,]{0,24}(?:不在授权|不授权|未授权|禁止|严禁|沿用各自授权|独立授权|另行授权)`, 'i').test(seg);
      if (negatedSpecific) continue;
      if (HIGH_RISK_NEGATION.test(seg) && !new RegExp(`(?<!不|未|勿)${HIGH_RISK_ENABLE_VERB}[^，,]{0,24}\\b${escaped}\\b`, 'i').test(seg)) {
        continue;
      }
      if (new RegExp(`(?<!不|未|勿)${HIGH_RISK_ENABLE_VERB}(?:[^\\n]{0,36})\\b${escaped}\\b`, 'i').test(seg)
        || new RegExp(`\\b${escaped}\\b[^，,]{0,12}(?:一并开启|同时开启|已勾选)`, 'i').test(seg)) {
        requested.add(action);
      }
    }
    if (!HIGH_RISK_NEGATION.test(seg) && /(?<!不|未|勿)(?:开启|允许|勾选|请求|附加)\s*(?:可选)?高风险动作/.test(seg) && !requested.size) {
      requested.add('optionalHighRiskActions');
    }
  }
  return [...requested];
}

export function parseDispatchPassphrase(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return { ok: false, isPassphraseCandidate: false, code: 'EMPTY_PASSPHRASE', reason: '口令内容为空' };
  if (/^【会话续跑】/.test(raw) || /(?:^|\n)opt-chain:opt-[a-f0-9]{24}(?:\n|$)/.test(raw)) {
    return {
      ok: false,
      isPassphraseCandidate: false,
      code: 'INVALID_PASSPHRASE',
      reason: '会话续跑转录或系统回传文本不构成口令执行授权',
    };
  }

  const pathMatches = [...raw.matchAll(/(?:(\/[^\s，,；;（()）`'"「」『』]+)\/)?docs\/dag-plans\/([a-z0-9]+(?:-[a-z0-9]+)*)\.json\b/gi)];
  const planIdsFromPath = pathMatches.map(m => m[2].toLowerCase());
  const explicitIds = [...raw.matchAll(/(?:plan[_\s-]*id|计划(?:编号|ID)?)\s*[:=：]\s*[`'"「『《]?([a-z0-9]+(?:-[a-z0-9]+)*)[`'"」』》]?/gi)].map(m => m[1].toLowerCase());
  const datedPlanIds = [...raw.matchAll(/(?:已确认|原生)?计划(?:\s+|[`'"「『《])(\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*)[`'"」』》]?(?![./])/gi)].map(m => m[1].toLowerCase());
  const first = raw.match(/^([^。！？!?；;\n\r]*)([。！？!?；;]?)/);
  const directive = /[?？]/.test(first[2]) ? null : first[1].trim().replace(/^[「『“"'`]+|[」』”"']+$/g, '').match(DISPATCH_DIRECTIVE);
  const directiveIds = [...(directive?.[0] || '').matchAll(/\d{4}-\d{2}-\d{2}-[a-z0-9]+(?:-[a-z0-9]+)*/gi)].map(m => m[0].toLowerCase());
  const planIds = [...new Set([...planIdsFromPath, ...explicitIds, ...datedPlanIds, ...directiveIds])];
  const rest = (raw.slice(first[0].length).match(/[^。！？!?；;\n\r]+/g) || []).map(x => x.trim()).filter(Boolean);
  if (!directive || !planIds.length || rest.some(x => isGlobalDispatchVeto(x) || DISPATCH_HOLD.test(x))) {
    return {
      ok: false,
      isPassphraseCandidate: false,
      code: 'INVALID_PASSPHRASE',
      reason: '非明确口令文本（首句需是「按已确认计划 docs/dag-plans/<planId>.json 建链派发」这类明确指令，且后文没有撤回或暂缓），不构成自动建链执行授权',
    };
  }
  if (planIds.length > 1) {
    return {
      ok: false,
      isPassphraseCandidate: true,
      code: 'AMBIGUOUS_PASSPHRASE',
      reason: `口令同时包含多个不同计划（${planIds.join('、')}），拒绝猜测建链`,
    };
  }

  const planId = planIds[0];
  let projectPathHint = null;
  const prefixPath = pathMatches.find(m => m[1] && m[1].startsWith('/'))?.[1] || null;
  const explicitProject = raw.match(/(?:^|[\s，,；;（(])(?:project|项目(?:路径|目录)?)\s*[:=：]\s*[`'"]?([^\s，,；;）)`'"]+)[`'"]?/i)?.[1] || null;
  let projectNameHint = null;
  if (prefixPath) projectPathHint = prefixPath;
  else if (explicitProject) {
    if (path.isAbsolute(explicitProject)) projectPathHint = explicitProject;
    else projectNameHint = explicitProject;
  }
  const repoHint = raw.match(/(?:^|[\s，,；;（(])repo\s*[:=：]\s*[`'"]?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)[`'"]?/i)?.[1] || null;
  const digestMatch = raw.match(/(?:planDigest|计划摘要)\s*[:=：]\s*[`'"]?([A-Za-z0-9_-]{6,128})[`'"]?/i);
  const planDigest = digestMatch ? digestMatch[1] : null;
  const requestedHighRisk = extractRequestedHighRiskActions(raw);
  if (directive.groups.highRisk && !requestedHighRisk.length) requestedHighRisk.push('optionalHighRiskActions');

  return {
    ok: true,
    isPassphraseCandidate: true,
    planId,
    planPath: `docs/dag-plans/${planId}.json`,
    projectPathHint,
    projectNameHint,
    repoHint,
    planDigest,
    requestedHighRiskActions: requestedHighRisk,
  };
}

function assertConsumerWiringForConfig(config, project, { verifyWorkspace = false } = {}) {
  const rulesFile = config.rulesFile || (config.root && existsSync(path.join(config.root, 'rules.json')) ? path.join(config.root, 'rules.json') : null);
  if (!rulesFile) return;
  let runtime = {};
  let tiers = false;
  let raw = null;
  if (config.root) {
    try { runtime = JSON.parse(readFileSync(path.join(config.root, 'config.json'), 'utf8')); } catch { runtime = {}; }
    try { tiers = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8')).enabled === true; } catch { tiers = false; }
  }
  try { raw = JSON.parse(readFileSync(rulesFile, 'utf8')); }
  catch (error) { throw new DagServiceError(`无法读取 DAG 规则配置：${error.message}`, 409, { code: 'DAG_WIRING_REQUIRED' }); }
  const source = config.sourceName || runtime.source?.name
    || (Object.keys(raw?.sources || {}).length === 1 ? Object.keys(raw.sources)[0] : null);
  try {
    assertDagConsumers({
      rulesFile,
      rules: raw,
      source,
      project,
      tiers,
      controlRoot: config.root || null,
      consoleDir: config.consoleDir || null,
      projectRoots: config.projectRoots || null,
      verifyWorkspace,
    });
  } catch (error) {
    throw new DagServiceError(error.message, 409, { code: 'DAG_WIRING_REQUIRED' });
  }
}

async function raceDagCreation(creating, dagService, project, waitMs, extra = {}) {
  let timer;
  const pending = new Promise(resolve => { timer = setTimeout(() => resolve(PENDING), waitMs); });
  try {
    const result = await Promise.race([creating, pending]);
    if (result !== PENDING) return { status: extra.reused ? 200 : 201, reused: Boolean(extra.reused), creating: false, body: result };
  } finally { clearTimeout(timer); }
  dagService.markBackgroundCreation?.(project, extra.wakeContext || null);
  creating.catch(() => {}); // 后台失败写进 creations，不在这里冒成未处理拒绝
  const creation = dagService.creationOf?.(project) || null;
  return {
    status: 202,
    reused: Boolean(extra.reused),
    creating: true,
    body: {
      creating: true,
      reused: Boolean(extra.reused),
      creation,
      ...(extra.authorizationBasis ? { authorizationBasis: extra.authorizationBasis } : {}),
      message: `DAG 正在后台创建：${creation?.text || '处理中'}。不要重复提交，刷新即可看到进度。`,
    },
  };
}

// 设计预检可能跑几十分钟：最多等 DAG_CREATE_WAIT_MS，仍未完成就回 202 + 进度，创建在后台继续。
// 重复提交同一计划复用同一任务（不另起预检），进度也在 GET /api/dag-runs 的 creations 里。网页与 App 共用。
export async function createDagBounded(config, body, project) {
  assertNoDispatchMaintenance(config.root);
  try {
    assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind: 'dispatch',
      project,
      runtimeRoot: config.root || null,
      consoleDir: config.consoleDir || null,
      rulesFile: config.rulesFile || null,
      projectRoots: config.projectRoots || null,
    });
  } catch (error) {
    if (error instanceof DispatchWorkspaceError) throw new DagServiceError(error.message, error.status || 409, { code: error.code });
    throw error;
  }
  if (config.rulesFile && config.sourceKey) {
    assertConsumerWiringForConfig(config, project, { verifyWorkspace: true });
  }
  const creating = config.dagService.create(body, project);
  const waitMs = Number.isFinite(config.dagCreateWaitMs) ? config.dagCreateWaitMs : DAG_CREATE_WAIT_MS;
  const out = await raceDagCreation(creating, config.dagService, project, waitMs, {
    wakeContext: {
      config,
      root: config.root || null,
      schedulingSessions: config.schedulingSessions || null,
      postSchedulingEvent: config.postSchedulingEvent || null,
      preferredSessionId: body?.authorizationBasis?.sessionId || null,
    },
  });
  return { status: out.status, body: out.body };
}

// 绑定已知项目的调度会话提交已确认原生计划口令：一次完成项目根、confirmed 落盘计划、planDigest、UI 设计基线、
// DAG 消费者规则及在途 run/creations 核验；同 (project, planId, planDigest) 幂等复用在途/已建根 run，零重复授权卡。
export async function createDagFromPassphrase(config = {}, {
  sessionId = null,
  sessionKind = 'scheduling',
  sessionProject,
  project = null,
  text,
  planDigest: expectedDigestOption = null,
  selectedOptionalActions = [],
  remoteUrl = '',
} = {}) {
  if (sessionKind !== 'scheduling') {
    throw new DagServiceError(`非调度会话（当前会话类型：${sessionKind || '未知'}）不构成口令执行授权，拒绝自动建链`, 403, {
      code: 'NON_SCHEDULING_SESSION',
    });
  }
  const parsed = parseDispatchPassphrase(text);
  if (!parsed.ok) {
    throw new DagServiceError(parsed.reason, 400, { code: parsed.code || 'INVALID_PASSPHRASE' });
  }
  const requestedOptional = [
    ...(Array.isArray(selectedOptionalActions) ? selectedOptionalActions : []),
    ...(parsed.requestedHighRiskActions || []),
  ].filter(Boolean);
  if (requestedOptional.length) {
    throw new DagServiceError(
      `口令建链仅授权已确认计划的常规开发与审阅动作，拒绝未批准的高风险动作（${[...new Set(requestedOptional)].join('、')}）；如需高风险动作请在控制台执行授权页逐项确认`,
      403,
      { code: 'HIGH_RISK_ACTION_DENIED', details: { requestedOptional: [...new Set(requestedOptional)] } },
    );
  }
  if (config.root) assertNoDispatchMaintenance(config.root);

  let workspace;
  try {
    workspace = assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind: 'dispatch',
      project: sessionProject,
      expectedProject: project || parsed.projectPathHint || null,
      runtimeRoot: config.root || null,
      consoleDir: config.consoleDir || null,
      rulesFile: config.rulesFile || null,
      projectRoots: config.projectRoots || null,
    });
  } catch (error) {
    if (error instanceof DispatchWorkspaceError) {
      throw new DagServiceError(error.message, error.status || 409, { code: error.code });
    }
    throw error;
  }

  const boundKey = String(sessionProject).trim();
  const realProject = workspace.projectRoot;
  if (parsed.projectNameHint) {
    const names = new Set([path.basename(boundKey), path.basename(realProject)].map(s => s.toLowerCase()));
    if (!names.has(parsed.projectNameHint.toLowerCase())) {
      throw new DagServiceError(`错项目：口令指向项目「${parsed.projectNameHint}」，与当前调度会话绑定项目「${path.basename(boundKey)}」不一致`, 409, {
        code: 'WRONG_PROJECT',
      });
    }
  }
  if (parsed.repoHint) {
    let originUrl = '';
    try { originUrl = String(await defaultGit(realProject, ['remote', 'get-url', 'origin'])).trim(); } catch { originUrl = ''; }
    if (originUrl && !originUrl.toLowerCase().includes(parsed.repoHint.toLowerCase())) {
      throw new DagServiceError(`错项目：口令指向仓库 ${parsed.repoHint}，与当前绑定项目远端 ${originUrl} 不一致`, 409, {
        code: 'WRONG_PROJECT',
      });
    }
  }

  const planFile = path.join(realProject, 'docs', 'dag-plans', `${parsed.planId}.json`);
  if (!existsSync(planFile)) {
    throw new DagServiceError(`当前绑定项目（${boundKey}）未找到原生计划 docs/dag-plans/${parsed.planId}.json，请核对是否选错了项目`, 400, {
      code: 'WRONG_PROJECT_OR_PLAN_MISSING',
    });
  }
  let rawPlan;
  try { rawPlan = JSON.parse(readFileSync(planFile, 'utf8')); }
  catch (error) {
    throw new DagServiceError(`原生计划 ${parsed.planId}.json 不是合法 JSON：${error.message}`, 400, { code: 'PLAN_LOAD_FAILED' });
  }
  if (!rawPlan || Array.isArray(rawPlan) || rawPlan.status !== 'confirmed') {
    throw new DagServiceError(
      `计划 ${parsed.planId} 尚未处于已确认状态（当前 status=${rawPlan && !Array.isArray(rawPlan) ? String(rawPlan.status ?? '未填写') : '未填写'}，必须为 confirmed），拒绝免卡自动建链`,
      409,
      { code: 'PLAN_NOT_CONFIRMED' },
    );
  }
  if (typeof rawPlan.project === 'string' && rawPlan.project.trim() && path.isAbsolute(rawPlan.project.trim())) {
    try {
      assertDispatchWorkspace({
        stage: 'pre-enqueue',
        kind: 'dispatch',
        project: sessionProject,
        expectedProject: rawPlan.project.trim(),
        runtimeRoot: config.root || null,
      });
    } catch (error) {
      throw new DagServiceError(error.message, 409, { code: 'WRONG_PROJECT' });
    }
  }

  let loaded;
  try { loaded = loadNativePlan({ projectRoot: realProject, planId: parsed.planId }); }
  catch (error) {
    throw new DagServiceError(`计划预检未通过（${error.code || 'PLAN_INVALID'}）：${error.message}`, 400, {
      code: error.code || 'PLAN_INVALID',
      details: error.details,
    });
  }
  if (loaded.designBaseline) {
    try { assertDesignCoverage({ designBaseline: loaded.designBaseline, nodes: loaded.nodes }); }
    catch (error) {
      throw new DagServiceError(error.message, 400, { code: error.code || 'DESIGN_COVERAGE_INVALID', details: error.details });
    }
    if (!loaded.designBaseline.manifest.fallbackVerifierPath
      || loaded.designBaseline.manifest.fallbackVerifierPath === loaded.designBaseline.manifest.verifierPath) {
      throw new DagServiceError('DESIGN_FALLBACK_MISSING：UI 计划必须声明独立、hash-covered 备用采集 verifier', 400, {
        code: 'DESIGN_FALLBACK_MISSING',
      });
    }
  }

  const actualDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  const expectedDigest = expectedDigestOption || parsed.planDigest || null;
  if (expectedDigest && expectedDigest !== actualDigest) {
    const code = loaded.designBaseline ? 'DESIGN_DIGEST_MISMATCH' : 'PLAN_DIGEST_MISMATCH';
    throw new DagServiceError(`${code}：口令携带的 planDigest 与服务端已落盘计划不一致，计划已变更需重新确认`, 409, { code });
  }

  assertConsumerWiringForConfig(config, boundKey, { verifyWorkspace: true });

  const dagService = config.dagService || (config.root ? createDagService({ root: config.root, storeDirectory: path.join(config.root, 'dag-runs') }) : null);
  if (!dagService) throw new DagServiceError('DAG 服务未配置运行目录，无法建链', 503, { code: 'DAG_SERVICE_UNAVAILABLE' });

  const sameBoundProject = candidate => {
    if (!candidate) return false;
    if (candidate === boundKey || candidate === realProject) return true;
    try { return assertDispatchWorkspace({ project: candidate }).projectRoot === realProject; } catch { return false; }
  };

  const allRoots = dagService.list();
  const active = allRoots.find(run => sameBoundProject(run.project) && !isTerminal(run.status));
  if (active) {
    if (active.planId === loaded.planId && active.planDigest === actualDigest) {
      const fullActive = dagService.get(active.runId).run;
      if (fullActive.publish?.cancelRequested) {
        throw new DagServiceError(`计划 ${loaded.planId} 的上一轮 run ${active.runId} 正在取消收尾中，请等取消完成后再重新建链`, 409, {
          code: 'CONFLICT',
        });
      }
      return { status: 200, reused: true, creating: false, planId: loaded.planId, planDigest: actualDigest, body: fullActive };
    }
    if (active.planId === loaded.planId) {
      throw new DagServiceError(`计划 ${loaded.planId} 的 planDigest 已变更（当前活跃 run ${active.runId}），请重新确认范围`, 409, {
        code: 'PLAN_DIGEST_MISMATCH',
      });
    }
    throw new DagServiceError(`项目 ${boundKey} 已存在活跃 DAG ${active.runId}（planId=${active.planId}），每项目最多一个活跃 DAG`, 409, {
      code: 'CONFLICT',
    });
  }

  const inflight = dagService.creationOf?.(boundKey)
    || dagService.creationOf?.(realProject)
    || dagService.creations?.().find(job => !job.finishedAt && sameBoundProject(job.project))
    || null;
  const inflightActive = Boolean(inflight && !inflight.finishedAt);
  if (inflightActive && (inflight.planId !== loaded.planId || inflight.planDigest !== actualDigest)) {
    const code = inflight.planId === loaded.planId ? 'PLAN_DIGEST_MISMATCH' : 'CREATE_IN_PROGRESS';
    throw new DagServiceError(
      code === 'PLAN_DIGEST_MISMATCH'
        ? `计划 ${loaded.planId} 正在按旧摘要后台创建，当前摘要已变更，请待其结束或重新确认`
        : `项目 ${boundKey} 正在后台创建另一个计划（${inflight.planId}：${inflight.text}），请等其结束后再提交`,
      409,
      { code },
    );
  }

  if (!inflightActive) {
    const samePlanRoots = allRoots
      .filter(run => sameBoundProject(run.project) && run.planId === loaded.planId)
      .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const latestSamePlan = samePlanRoots[0] || null;
    if (latestSamePlan && latestSamePlan.status === 'done' && latestSamePlan.planDigest === actualDigest) {
      return { status: 200, reused: true, creating: false, planId: loaded.planId, planDigest: actualDigest, body: dagService.get(latestSamePlan.runId).run };
    }
  }

  const authorizationBasis = {
    mode: 'passphrase',
    sessionKind: 'scheduling',
    sessionId: sessionId || null,
    project: boundKey,
    projectRoot: realProject,
    planId: loaded.planId,
    planDigest: actualDigest,
    designDigest: loaded.designBaseline?.designDigest || null,
    confirmedOn: rawPlan.confirmed_on || null,
    decisionRef: rawPlan.decisionRef || null,
    epic: rawPlan.github?.epic || null,
    authorizedAt: new Date().toISOString(),
  };

  const createProjectKey = inflightActive && inflight?.project ? inflight.project : boundKey;
  const creating = dagService.create({
    planId: loaded.planId,
    planDigest: actualDigest,
    remoteUrl,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
    selectedOptionalActions: [],
    authorizationBasis,
  }, createProjectKey);
  const waitMs = Number.isFinite(config.dagCreateWaitMs) ? config.dagCreateWaitMs : DAG_CREATE_WAIT_MS;
  const raced = await raceDagCreation(creating, dagService, createProjectKey, waitMs, {
    reused: inflightActive,
    authorizationBasis,
    wakeContext: {
      config,
      root: config.root || null,
      schedulingSessions: config.schedulingSessions || null,
      postSchedulingEvent: config.postSchedulingEvent || null,
      preferredSessionId: sessionId || null,
    },
  });
  return { ...raced, planId: loaded.planId, planDigest: actualDigest, authorizationBasis };
}

// 创建进度的人话：界面横幅、409 文案与调度会话共用。
export function progressText(job) {
  if (!job) return '';
  if (job.stage === 'design-preflight') return `设计预检 ${job.done}/${job.total} 个 UI 节点${job.nodeId ? `（当前 ${job.nodeId}）` : ''}`;
  if (job.stage === 'mirror') return '设计预检已通过，正在同步远端镜像';
  if (job.stage === 'created') return `已创建 ${job.runId}`;
  if (job.interrupted) return `已中断：${job.error || '控制台重启，在途创建未完成'}`;
  if (job.stage === 'failed') return `创建失败：${job.error}`;
  return '正在校验计划';
}
const publicCreation = job => ({
  project: job.project, planId: job.planId, planDigest: job.planDigest, startedAt: job.startedAt, finishedAt: job.finishedAt,
  stage: job.stage, nodeId: job.nodeId, done: job.done, total: job.total, runId: job.runId, error: job.error,
  ...(job.interrupted ? { interrupted: true } : {}),
  text: progressText(job),
});
const wrapError = error => {
  if (error instanceof DagServiceError) return error;
  if (error?.name === 'DagRunError') return new DagServiceError(error.message, CODE_STATUS[error.code] || (error.code === 'ENOENT' ? 404 : 400), { code: error.code });
  if (error?.code === 'ENOENT') return new DagServiceError('run 不存在', 404);
  return error;
};
const wrap = fn => { try { return fn(); } catch (error) { throw wrapError(error); } };
const wrapAsync = async fn => { try { return await fn(); } catch (error) { throw wrapError(error); } };

// 计划加载：原生 plans 目录优先，旧 vibe 计划作为兼容回退；两者都失败时给可读错误。
// 原生失败不写盘、不要求 .vibe，失败原因只在回退也失败时才暴露。
function loadPlan(project, planId) {
  try { return loadNativePlan({ projectRoot: project, planId }); }
  catch (nativeError) {
    try { return loadVibePlan({ projectRoot: project, planId }); }
    catch (vibeError) {
      throw new DagServiceError(`无法加载计划：原生（${nativeError.code ? `${nativeError.code}：` : ''}${nativeError.message}）；vibe（${vibeError.message}）`, 400, {
        code: nativeError.code || vibeError.code || 'PLAN_LOAD_FAILED',
        details: nativeError.details || vibeError.details,
      });
    }
  }
}

// 计划可选高风险动作：优先用计划显式声明的 optionalHighRiskActions，未声明时不开放任何高风险动作（默认关闭）。
// 每项附产品语言的 title/benefit/cost 与 selectedByDefault=false，供授权确认页逐项呈现。
function optionalActionOptions(loaded) {
  const declared = loaded.optionalHighRiskActions ?? loaded.plan?.optionalHighRiskActions ?? [];
  const pool = HIGH_RISK_ACTIONS.filter(id => declared.includes(id));
  return pool.map(id => ({ id, ...HIGH_RISK_ACTION_INFO[id], selectedByDefault: false }));
}

// 节点记录只存 Hub 轮次号（hubRun）。/v1/state 首页只含最近 ~60 轮：已完成节点的轮次早已翻出首页，
// 只读首页就会让这些节点丢执行 Agent / Token / 模型。按缺失的轮次号用 ?before=<id+1> 定向取回
// （中台 runs 只增不删），去重复用同一页、每次请求限页数，取不到的保持缺失、界面如实写未上报。
export const HUB_RUN_LOOKUP_MAX_PAGES = 12;
export async function collectHubRuns(fetchState, wantedIds, { maxPages = HUB_RUN_LOOKUP_MAX_PAGES } = {}) {
  const byId = new Map();
  const absorb = state => { for (const run of Array.isArray(state?.runs) ? state.runs : []) { const id = Number(run?.id); if (Number.isInteger(id) && !byId.has(id)) byId.set(id, run); } };
  const missing = () => [...new Set(wantedIds)].filter(id => Number.isInteger(id) && !byId.has(id)).sort((a, b) => b - a);
  let pages = 0;
  try { absorb(await fetchState(null)); pages += 1; } catch { return [...byId.values()]; }   // Hub 不可达：原样返回，不让详情页 502
  while (pages < maxPages) {
    const need = missing();
    if (!need.length) break;
    // 最新的缺失轮次优先：一页覆盖其前约 60 轮，同页内的更老轮次顺带取回。
    let state;
    try { state = await fetchState(need[0] + 1); } catch { break; }
    pages += 1;
    const before = byId.size;
    absorb(state);
    if (byId.size === before && !byId.has(need[0])) { byId.set(need[0], null); }   // 该轮次不存在：占位避免死循环，不入结果
  }
  return [...byId.values()].filter(Boolean);
}

// hubRunsById：/v1/state 的 runs（按 Hub 轮次号）。节点记录只存轮次号，执行 Agent 与自报 Token/费用
// 只在 Hub 轮次上；按轮次号补到节点记录上供界面显示。查不到（翻页外、Hub 不可达）保持原样，界面如实写未上报。
// models：{ [执行者 id]: 模型 }——每个执行者自己的模型（分档执行者命令里带 --model），缺失才退回宿主默认标签。
// 通道分两类如实标注，避免把终态当成暂时缺数据：
// - UNREPORTABLE_USAGE_ADAPTERS：跑模型但协议不带用量（acp）。2026-11-19 实测：workbuddy 的 ACP 协议帧无用量
//   字段，但 --print stream-json 模式每条消息都带 usage_update（input/output/cache tokens + credits）——
//   数据在进程内部，ACP 桥接层丢了。上游 plugins/acp/bridge.ts 补上后可从集合移除 acp。仅对 workbuddy 宿主
//   实测过，其他 ACP 宿主未逐一验证（宁保守）。界面写「该执行者不上报用量」。
// - NO_MODEL_ADAPTERS：不跑模型的通道（command/delivery/desktop/dsh/feishu/github/gitlab/webhook），
//   与 platform-models.mjs NON_AI_USES 同口径。界面写「不需要模型」。前端 status-sections.mjs 有一份
//   同集合，改动时两边同步。
export const UNREPORTABLE_USAGE_ADAPTERS = new Set(['acp']);
export const NO_MODEL_ADAPTERS = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);
export function withHubUsage(detail, hubRuns = [], models = {}, adapters = {}) {
  const byId = new Map((Array.isArray(hubRuns) ? hubRuns : []).map(item => [Number(item?.id), item]));
  return {
    ...detail,
    nodeRuns: (detail?.nodeRuns || []).map(nodeRun => {
      const hubRun = Number.isInteger(nodeRun?.hub?.hubRun) ? byId.get(nodeRun.hub.hubRun) : null;
      const agent = String(hubRun?.agent || '').trim();
      if (!agent) return nodeRun;
      const usage = hubRun.usage && typeof hubRun.usage === 'object' && !Array.isArray(hubRun.usage) ? hubRun.usage : null;
      const adapter = String(adapters[agent] || '');
      const unreportable = !usage && UNREPORTABLE_USAGE_ADAPTERS.has(adapter);
      const noModel = NO_MODEL_ADAPTERS.has(adapter);
      return { ...nodeRun, ...(Number.isSafeInteger(hubRun?.attempts) ? { hubAttempts: hubRun.attempts } : {}), agent, model: models[agent] || '未配置', ...(usage ? { usage } : {}), ...(unreportable ? { usageUnreportable: true } : {}), ...(noModel ? { usageNoModel: true } : {}) };
    }),
  };
}

// 移动端只读摘要（Spec §8.2）：从根 run 真实字段投影项目 DAG 进度与执行授权范围。
// 只读、不重算 digest、不改写 schema 1/2 授权快照；缺失字段留 null/空数组，不编造进度、模型或费用。
// 旧 run 的 schema 1 授权记录一律原样读取，避免任何摘要公式变动影响既有 run。
// nodeRuns 仅用于投影移动端环形图（ring），绝不参与授权/摘要计算；旧轮次只在归属唯一时归入。
function summarizeSingleRoot(raw, mine) {
  const grant = raw.authorizationSnapshot && typeof raw.authorizationSnapshot === 'object' && !Array.isArray(raw.authorizationSnapshot)
    ? raw.authorizationSnapshot : null;
  const nodes = Array.isArray(raw.nodes) ? raw.nodes : [];
  const runId = String(raw.runId ?? '').trim();
  if (!runId) return null;
  return {
    runId,
    project: String(raw.project ?? '').trim() || null,
    planId: String(raw.planId ?? '').trim() || null,
    status: String(raw.status ?? '').trim() || null,
    createdAt: String(raw.createdAt ?? '').trim() || null,
    remoteUrl: String(raw.remoteUrl ?? grant?.remoteUrl ?? '').trim() || null,
    nodeCount: nodes.length,
    usageText: formatUsage(sumUsage(mine)),
    prs: (Array.isArray(raw.prs) ? raw.prs : [])
      .map(entry => ({ nodeId: String(entry?.nodeId ?? '').trim(), prUrl: String(entry?.prUrl ?? '').trim() }))
      .filter(entry => entry.prUrl),
    files: [...new Set(nodes.flatMap(node => (Array.isArray(node?.contract?.files) ? node.contract.files.map(String) : [])))],
    planDigest: String(grant?.planDigest ?? raw.planDigest ?? '').trim() || null,
    allowedActions: Array.isArray(grant?.allowedActions) ? [...grant.allowedActions].map(String).sort() : [],
    deniedActions: [...DENIED_ACTIONS],
    authorizationPresent: Boolean(grant),
    ring: buildDagRing(raw, mine),
  };
}

function groupNodeRunsByRoot(roots = [], nodeRuns = []) {
  const list = Array.isArray(roots) ? roots : [];
  const allNodeRuns = Array.isArray(nodeRuns) ? nodeRuns : [];
  const rootSet = new Set(list);
  const related = [...list, ...allNodeRuns.filter(item => !rootSet.has(item))];
  const byDirectRoot = new Map();
  const legacyChildren = [];
  for (const item of allNodeRuns) {
    if (!item || item.nodeId === ROOT_NODE) continue;
    if (item.rootRunId) {
      const bucket = byDirectRoot.get(item.rootRunId);
      if (bucket) bucket.push(item);
      else byDirectRoot.set(item.rootRunId, [item]);
    } else {
      legacyChildren.push(item);
    }
  }
  return list.map(run => {
    const raw = run && typeof run === 'object' && !Array.isArray(run) ? run : {};
    const runId = String(raw.runId ?? '').trim();
    if (!runId) return { run, raw, runId: '', mine: [] };
    const rootId = raw.rootRunId || (!raw.supersedes ? runId : rootIdentity(raw, related));
    const directMine = (byDirectRoot.get(rootId) || []).filter(item =>
      !(item.project && item.project !== raw.project || item.planId && item.planId !== raw.planId),
    );
    const legacyMine = legacyChildren.length ? legacyChildren.filter(item => {
      if (item.project && item.project !== raw.project || item.planId && item.planId !== raw.planId) return false;
      const identity = rootIdentity({ ...item, project: item.project || raw.project, planId: item.planId || raw.planId }, related);
      if (identity) return identity === rootId;
      const candidates = list.filter(root => (!item.project || item.project === root.project) && (!item.planId || item.planId === root.planId));
      return candidates.length === 1 && candidates[0] === run;
    }) : [];
    return { run, raw, runId, mine: legacyMine.length ? [...directMine, ...legacyMine] : directMine };
  });
}

export function mobileDagSummaries(runs = [], nodeRuns = []) {
  return groupNodeRunsByRoot(runs, nodeRuns)
    .map(({ raw, runId, mine }) => (runId ? summarizeSingleRoot(raw, mine) : null))
    .filter(Boolean);
}

// 与 mobile/src/features/dag-ring/ring.mjs buildDagRingView 同口径识别每个 (project, planId) 最新任务环 runId：
// 在途环与各任务环最新运行（含已归档最新环）完整保留四段契约、files、summary 与 evidence；
// 仅已被同 (project, planId) 更新运行取代的历史终态记录省略契约/证据明细（App DAG 页从不选中被取代旧记录）。
function latestRingRunIds(runs = []) {
  const latest = new Map();
  for (const item of Array.isArray(runs) ? runs : []) {
    if (!item || typeof item !== 'object') continue;
    const summary = item.mobileSummary && typeof item.mobileSummary === 'object' ? item.mobileSummary : null;
    if (summary && !summary.ring) continue;
    const project = String(summary?.project ?? item.project ?? '').trim();
    const planId = String(summary?.planId ?? item.planId ?? '').trim();
    const runId = String(summary?.runId ?? item.runId ?? '').trim();
    if (!planId || !runId) continue;
    const createdAt = String(summary?.createdAt ?? item.createdAt ?? '').trim();
    const taskId = `dag:${project}:${planId}`;
    const prev = latest.get(taskId);
    if (!prev || createdAt > prev.createdAt || (createdAt === prev.createdAt && runId > prev.runId)) {
      latest.set(taskId, { runId, createdAt });
    }
  }
  return new Set([...latest.values()].map(entry => entry.runId));
}

function isSupersededRingRun(run, latestIds) {
  const planId = String(run?.mobileSummary?.planId ?? run?.planId ?? '').trim();
  const runId = String(run?.mobileSummary?.runId ?? run?.runId ?? '').trim();
  return isTerminal(run?.status) && Boolean(planId) && Boolean(runId) && !latestIds.has(runId);
}

export function slimDagRing(ring, { superseded = false } = {}) {
  if (!ring || typeof ring !== 'object') return ring;
  const rawNodes = Array.isArray(ring.nodes) ? ring.nodes : [];
  const rawWaves = Array.isArray(ring.waves) ? ring.waves : [];
  const s = ring.summary && typeof ring.summary === 'object' ? ring.summary : {};
  const nodes = rawNodes.map(node => {
    const summary = typeof node.summary === 'string' ? node.summary.trim() : String(node.summary ?? '').trim();
    const lastError = typeof node.lastError === 'string' ? node.lastError.trim() : String(node.lastError ?? '').trim();
    const base = {
      id: node.id,
      title: node.title,
      wave: node.wave,
      state: node.state,
      statusLabel: node.statusLabel,
      statusKind: node.statusKind,
      ...(node.slot != null ? { slot: node.slot } : {}),
      ...(node.branch ? { branch: node.branch } : {}),
      ...(node.prUrl ? { prUrl: node.prUrl } : {}),
      agent: node.agent || '未上报',
      model: node.model || '未上报',
      usageText: node.usageText || '',
      ...(node.usage && typeof node.usage === 'object' ? { usage: node.usage } : {}),
      summary,
      ...(node.warnings ? { warnings: node.warnings } : {}),
      ...(lastError ? { lastError } : {}),
    };
    if (superseded) return base;
    const c = node.contract && typeof node.contract === 'object' ? node.contract : null;
    const contract = c ? {
      input: String(c.input ?? '').trim(),
      output: String(c.output ?? '').trim(),
      error_behavior: String(c.error_behavior ?? '').trim(),
      acceptance_example: String(c.acceptance_example ?? '').trim(),
      files: Array.isArray(c.files) ? c.files.map(String) : [],
    } : undefined;
    return {
      ...base,
      ...(contract ? { contract } : {}),
      ...(Array.isArray(node.evidence) && node.evidence.length ? { evidence: node.evidence } : {}),
    };
  });
  const waves = superseded ? [] : rawWaves.map(w => ({
    wave: w.wave,
    nodes: (Array.isArray(w.nodes) ? w.nodes : []).map(n => ({
      id: n.id,
      title: n.title,
      statusKind: n.statusKind,
    })),
  }));
  const quarantined = (Array.isArray(s.quarantined) ? s.quarantined : []).map(q => ({
    runId: q?.runId, nodeId: q?.nodeId, slot: q?.slot,
  }));
  return {
    runId: ring.runId,
    project: ring.project,
    planId: ring.planId,
    status: ring.status,
    createdAt: ring.createdAt,
    ring: ring.ring,
    waves,
    nodes,
    summary: {
      totalWaves: s.totalWaves ?? 0,
      currentWave: s.currentWave ?? 0,
      nodeCount: s.nodeCount ?? nodes.length,
      doneCount: s.doneCount ?? 0,
      slotsUsed: s.slotsUsed ?? 0,
      quarantined,
      usageText: s.usageText || '',
      ...(s.usage && typeof s.usage === 'object' ? { usage: s.usage } : {}),
    },
    empty: Boolean(ring.empty),
    emptyReason: ring.emptyReason ?? null,
  };
}

export function slimDagListRun(run, { superseded = false } = {}) {
  if (!run || typeof run !== 'object') return run;
  const prs = Array.isArray(run.prs)
    ? run.prs.map(pr => ({
      nodeId: pr?.nodeId,
      prUrl: pr?.prUrl,
      ...(pr?.state ? { state: pr.state } : {}),
      ...(pr?.mergeCommit ? { mergeCommit: pr.mergeCommit } : {}),
      ...(pr?.mergedAt ? { mergedAt: pr.mergedAt } : {}),
    }))
    : undefined;
  const ms = run.mobileSummary && typeof run.mobileSummary === 'object'
    ? {
      ...run.mobileSummary,
      ...(run.mobileSummary.ring ? { ring: slimDagRing(run.mobileSummary.ring, { superseded }) } : {}),
    }
    : null;
  return {
    schema: run.schema,
    runId: run.runId,
    project: run.project,
    planId: run.planId,
    nodeId: run.nodeId,
    role: run.role,
    generation: run.generation,
    attempt: run.attempt,
    status: run.status,
    ...(run.slot != null ? { slot: run.slot } : {}),
    ...(run.failures ? { failures: run.failures } : {}),
    ...(run.outcome != null ? { outcome: run.outcome } : {}),
    ...(prs ? { prs } : {}),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
    remoteUrl: run.remoteUrl,
    planDigest: run.planDigest,
    authorizationSnapshot: run.authorizationSnapshot,
    mobileSummary: ms,
  };
}

const unreadableRun = error => error instanceof DagRunError
  ? error
  : new DagRunError('CORRUPT_STATE', `run 状态文件损坏（blocked_unknown 语义）：${error.message}`);

function parseRunContents(contents) {
  let raw;
  try { raw = JSON.parse(contents); }
  catch (error) { throw unreadableRun(error); }
  if (!raw || typeof raw !== 'object' || !String(raw.runId ?? '').trim()) {
    throw new DagRunError('CORRUPT_STATE', 'run 状态文件损坏：缺少 runId');
  }
  if (!snapshotIntact(raw.authorizationSnapshot)) {
    const diag = grantDiagnostic(raw.authorizationSnapshot);
    throw new DagRunError('CORRUPT_STATE', `run ${raw.runId} 授权快照 digest 校验失败（${diag.reason}）：${diag.message}`);
  }
  return raw;
}

async function preflightDesignRun({ loaded, project, store, resolveDesignCommit, smokeApprovedDesign, verifyDesign, onProgress = () => {}, depsCache = null }) {
  if (!loaded.designBaseline) return null;
  let frozenDesign = null;
  try { assertDesignCoverage({ designBaseline: loaded.designBaseline, nodes: loaded.nodes }); }
  catch (error) {
    if (error?.name !== 'DesignCoverageError') throw error;
    throw new DagServiceError(error.message, 400, { code: error.code, details: error.details });
  }
  if (!loaded.designBaseline.manifest.fallbackVerifierPath || loaded.designBaseline.manifest.fallbackVerifierPath === loaded.designBaseline.manifest.verifierPath) {
    const code = 'DESIGN_FALLBACK_MISSING';
    throw new DagServiceError(`${code}：UI 计划必须声明独立、hash-covered 备用采集 verifier`, 400, { code });
  }
  try {
    frozenDesign = freezeDesignBaseline({
      projectRoot: project, designBaseline: loaded.designBaseline,
      directory: path.join(store.directory, 'design-baselines'),
    });
  } catch (error) {
    const code = error?.code || 'DESIGN_SNAPSHOT_INVALID';
    throw new DagServiceError(`${code}：${error.message}`, 400, { code });
  }
  let commit;
  try { commit = await resolveDesignCommit(project); }
  catch (error) {
    const code = 'DESIGN_COMMIT_UNAVAILABLE';
    throw new DagServiceError(`${code}：无法取得设计预检所需的精确 commit：${error.message}`, 400, { code });
  }
  if (!/^[0-9a-f]{40,64}$/i.test(commit)) {
    const code = 'DESIGN_COMMIT_UNAVAILABLE';
    throw new DagServiceError(`${code}：设计预检 commit 无效`, 400, { code });
  }
        let preflightRoot;
        try { preflightRoot = mkdtempSync(path.join(store.directory, 'design-preflight-')); }
        catch (error) {
          const code = 'DESIGN_EVIDENCE_PREFLIGHT';
          const details = { stage: 'evidence-directory', reason: String(error?.message || error).slice(0, 1000) };
          throw new DagServiceError(`${code}：设计证据目录不可用：${details.reason}`, 400, { code, details });
        }
  const designNodes = loaded.nodes.filter(item => item.contract?.design != null);
  for (const [index, node] of designNodes.entries()) {
    const common = { nodeId: node.id, project, commit, contract: node.contract.design, ...(depsCache ? { depsCache } : {}) };
    onProgress({ stage: 'design-preflight', nodeId: node.id, done: index, total: designNodes.length });
    try {
      const result = await smokeApprovedDesign({ ...common, designBaseline: frozenDesign, evidenceDir: path.join(preflightRoot, node.id, 'approved-sample') });
      if (!result?.ok || result.status !== 'pass') throw new Error('批准样例 smoke 未通过');
    } catch (error) {
      const code = 'DESIGN_EVIDENCE_PREFLIGHT';
      const details = { stage: 'approved-sample', nodeId: node.id, reason: String(error?.message || error).slice(0, 1000) };
      throw new DagServiceError(`${code}：节点 ${node.id} 批准样例 smoke 失败：${details.reason}`, 400, { code, details });
    }
    // #256 的 verifyDesign 已拥有 fallback 执行与完整证据校验。只在这个临时输入副本里
    // 破坏主 verifier 的声明 hash，强制走其备用路径；run 始终持有未修改的 frozenDesign。
    const fallbackProbe = {
      ...frozenDesign,
      manifest: {
        ...frozenDesign.manifest,
        artifacts: frozenDesign.manifest.artifacts.map(artifact => artifact.path === frozenDesign.manifest.verifierPath
          ? { ...artifact, sha256: '0'.repeat(64) } : { ...artifact }),
      },
    };
    try {
      const result = await verifyDesign({ ...common, designBaseline: fallbackProbe, evidenceDir: path.join(preflightRoot, node.id, 'fallback') });
      if (result?.evidence?.collector !== 'fallback') throw new Error('未得到 fallback 完整证据');
    } catch (error) {
      const code = 'DESIGN_EVIDENCE_PREFLIGHT';
      const details = { stage: 'fallback', nodeId: node.id, reason: String(error?.message || error).slice(0, 1000) };
      throw new DagServiceError(`${code}：节点 ${node.id} 备用采集预检失败：${details.reason}`, 400, { code, details });
    }
  }
  return frozenDesign;
}

// hubEvidence({ run }) → { workerOnline?, offlineSince? }：来自 Hub“接单程序没连上”卡片；默认无证据即 fail closed。
export function createDagService({ root, consoleDir = null, rulesFile = null, projectRoots = null, store: injected, storeDirectory, hubEvidence = async () => ({}), now = Date.now,
  log = console.error, writeAudit = (dir, name, content) => writeFileSync(path.join(dir, name), content),
  smokeApprovedDesign = defaultSmokeApprovedDesign, verifyDesign = defaultVerifyDesign,
  resolveDesignCommit = async project => String(await defaultGit(project, ['rev-parse', 'HEAD'])).trim(),
  createDepsCache = () => createVerifierDepsCache(),
  postSchedulingEvent = null, schedulingSessions = null, hubConfig = null } = {}) {
  // 存储惰性创建：控制台启动不碰磁盘，root 不可写时只有 DAG 接口报错，不影响其它功能。
  let lazy = injected || null;
  const initialReadRuns = injected && typeof injected.readRuns === 'function' ? injected.readRuns : null;
  const storeProxy = new Proxy({}, { get: (_, key) => { lazy ||= createRunStore({ directory: storeDirectory }); const value = lazy[key]; return typeof value === 'function' ? value.bind(lazy) : value; } });
  const store = storeProxy;
  let dirCache = null;
  let dirCachePath = null;
  const perRootCache = new WeakMap();
  let cachedProjection = null;
  let inflightProjection = null;

  const ensureDirCache = directory => {
    if (!directory || typeof directory !== 'string') return null;
    if (!dirCache || dirCachePath !== directory) {
      dirCachePath = directory;
      dirCache = createIncrementalDirCache({
        directory,
        isEntryFile: name => name.endsWith('.json') && !name.startsWith('.'),
        parseFile: parseRunContents,
        onReadError: unreadableRun,
        failClosed: true,
        maxFiles: 8192,
      });
      cachedProjection = null;
      inflightProjection = null;
    }
    return dirCache;
  };
  const isSafeRunId = id => typeof id === 'string' && id.length > 0 && !id.startsWith('.') && !/[/\\\0]/.test(id) && !id.includes('..');
  const resolveDirectory = () => {
    const activeStore = lazy || injected;
    const customReadRuns = injected && typeof injected.readRuns === 'function' && injected.readRuns !== initialReadRuns;
    return !customReadRuns ? (activeStore ? activeStore.directory : storeDirectory) : null;
  };
  const readAllRuns = async () => {
    const directory = resolveDirectory();
    if (typeof directory === 'string' && directory) {
      const cache = ensureDirCache(directory);
      const snap = await cache.read();
      return snap.values;
    }
    return typeof store.readRuns === 'function' ? await store.readRuns() : store.listRuns();
  };
  const getRoot = (id, all = wrap(() => store.listRuns())) => {
    const run = all.find(item => item.runId === String(id));
    if (!run || run.nodeId !== ROOT_NODE) throw new DagServiceError('DAG run 不存在', 404);
    return run;
  };
  const getRootDirect = id => {
    const runId = String(id ?? '');
    const activeStore = lazy || injected;
    const directory = activeStore ? activeStore.directory : storeDirectory;
    if (typeof directory === 'string' && directory) {
      if (!isSafeRunId(runId)) throw new DagServiceError('DAG run 不存在', 404);
      const resolvedDir = path.resolve(directory);
      const file = path.resolve(resolvedDir, `${runId}.json`);
      if (path.dirname(file) !== resolvedDir || !existsSync(file)) {
        throw new DagServiceError('DAG run 不存在', 404);
      }
      if (typeof store.getRun === 'function') {
        const run = wrap(() => store.getRun(runId));
        if (!run || run.runId !== runId || run.nodeId !== ROOT_NODE) throw new DagServiceError('DAG run 不存在', 404);
        return run;
      }
    }
    return getRoot(runId);
  };
  const creations = creationsTableFor(injected, storeDirectory, root); // project → 创建任务（见 create）
  const sentCreationWakes = new Set();
  const auditFile = root ? path.join(root, CREATION_AUDIT_FILE) : null;
  let auditCache = { sig: null, records: [] };

  function appendCreationAudit(entry) {
    if (!auditFile) return false;
    const payload = {
      schema: 1,
      event: entry.event,
      creationId: entry.creationId,
      project: entry.project,
      planId: entry.planId,
      planDigest: entry.planDigest ?? null,
      stage: entry.stage,
      ...(entry.interrupted ? { interrupted: true } : {}),
      nodeId: entry.nodeId ?? null,
      done: Number.isFinite(entry.done) ? entry.done : 0,
      total: Number.isFinite(entry.total) ? entry.total : 0,
      startedAt: entry.startedAt ?? null,
      finishedAt: entry.finishedAt ?? null,
      runId: entry.runId ?? null,
      error: entry.error != null ? redactCreationError(entry.error) : null,
      at: entry.at || new Date(now()).toISOString(),
    };
    try {
      mkdirSync(path.dirname(auditFile), { recursive: true });
      appendFileSync(auditFile, `${JSON.stringify(payload)}\n`, { mode: 0o600 });
      auditCache = { sig: null, records: [] };
      return true;
    } catch (error) {
      log(`[dag] 创建审计写入失败（不影响创建本身）：planId=${entry.planId} event=${entry.event}：${redactCreationError(error?.message || error)}`);
      return false;
    }
  }

  function activeInProcessCreationIds() {
    const ids = new Set(completedIdsFor(creations));
    for (const job of creations.values()) {
      if (job?.creationId) ids.add(job.creationId);
    }
    return ids;
  }

  function readAuditCreations({ reconcile = true } = {}) {
    if (!auditFile) return [];
    const info = statAuditFile(auditFile);
    if (!info) {
      auditCache = { sig: null, records: [] };
      return [];
    }
    const inProcessIds = activeInProcessCreationIds();
    if (auditCache.sig === info.sig) {
      const hasOrphan = reconcile && auditCache.records.some(rec => !rec.finishedAt && !inProcessIds.has(rec.creationId));
      if (!hasOrphan) return auditCache.records;
    }
    let text = '';
    try { text = readAuditTailText(auditFile, info.size); }
    catch (error) {
      log(`[dag] 创建审计读取失败：${redactCreationError(error?.message || error)}`);
      return [];
    }
    const byId = new Map();
    let order = 0;
    for (const rawLine of text.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== 'object' || !rec.creationId || !rec.project || !rec.planId) continue;
      order += 1;
      const existing = byId.get(rec.creationId);
      const isTerminalEvent = rec.event === 'finished' || rec.event === 'interrupted' || Boolean(rec.finishedAt);
      if (existing?.finishedAt && !isTerminalEvent) continue;
      const interrupted = Boolean(rec.interrupted || rec.event === 'interrupted' || existing?.interrupted);
      const safeError = rec.error != null ? redactCreationError(rec.error) : (existing?.error ?? null);
      byId.set(rec.creationId, {
        creationId: String(rec.creationId),
        project: String(rec.project),
        planId: String(rec.planId),
        planDigest: rec.planDigest ?? existing?.planDigest ?? null,
        startedAt: rec.startedAt ?? existing?.startedAt ?? rec.at ?? null,
        finishedAt: isTerminalEvent ? (rec.finishedAt || rec.at || new Date(now()).toISOString()) : null,
        stage: rec.stage || existing?.stage || 'starting',
        nodeId: rec.nodeId ?? existing?.nodeId ?? null,
        done: Number.isFinite(rec.done) ? rec.done : (existing?.done ?? 0),
        total: Number.isFinite(rec.total) ? rec.total : (existing?.total ?? 0),
        runId: isTerminalEvent ? (rec.runId ?? null) : (existing?.runId ?? null),
        error: safeError,
        interrupted,
        auditOrder: order,
      });
    }
    let appendedInterrupted = false;
    if (reconcile) {
      for (const rec of byId.values()) {
        if (rec.finishedAt || inProcessIds.has(rec.creationId)) continue;
        const interruptedAt = new Date(now()).toISOString();
        const reason = `控制台重启，在途创建已中断（中断前阶段：${stageLabelForInterrupt(rec.stage)}）`;
        order += 1;
        rec.stage = 'failed';
        rec.interrupted = true;
        rec.finishedAt = interruptedAt;
        rec.runId = null;
        rec.error = reason;
        rec.auditOrder = order;
        const wrote = appendCreationAudit({
          event: 'interrupted',
          creationId: rec.creationId,
          project: rec.project,
          planId: rec.planId,
          planDigest: rec.planDigest,
          stage: 'failed',
          interrupted: true,
          nodeId: rec.nodeId,
          done: rec.done,
          total: rec.total,
          startedAt: rec.startedAt,
          finishedAt: interruptedAt,
          runId: null,
          error: reason,
          at: interruptedAt,
        });
        log(`[dag] 检测到重启前未完成的在途创建，已标记为已中断（project=${rec.project} planId=${rec.planId}）：${reason}`);
        if (wrote) appendedInterrupted = true;
      }
    }
    const records = [...byId.values()];
    const nextInfo = appendedInterrupted ? statAuditFile(auditFile) : info;
    auditCache = { sig: nextInfo?.sig || null, records };
    return records;
  }

  function listMergedCreations() {
    const auditRecords = readAuditCreations({ reconcile: true });
    const auditOrderById = new Map(auditRecords.map(rec => [rec.creationId, rec.auditOrder]));
    const byPlan = new Map();
    const recordTimeMs = item => Date.parse(item.finishedAt || item.startedAt || '') || 0;
    const consider = (item, rank) => {
      const key = `${canonicalProjectPath(item.project)}\0${item.planId}`;
      const prev = byPlan.get(key);
      if (!prev) { byPlan.set(key, { item, rank }); return; }
      const itemLive = !item.finishedAt;
      const prevLive = !prev.item.finishedAt;
      if (itemLive !== prevLive) {
        if (itemLive) byPlan.set(key, { item, rank });
        return;
      }
      if (item.creationId && prev.item.creationId && item.creationId === prev.item.creationId) {
        if (rank.inMemory && !prev.rank.inMemory) byPlan.set(key, { item, rank });
        return;
      }
      const diffMs = recordTimeMs(item) - recordTimeMs(prev.item);
      if (diffMs > 0) { byPlan.set(key, { item, rank }); return; }
      if (diffMs < 0) return;
      if (rank.auditOrder !== prev.rank.auditOrder) {
        if (rank.auditOrder > prev.rank.auditOrder) byPlan.set(key, { item, rank });
        return;
      }
      if (rank.seq > prev.rank.seq) byPlan.set(key, { item, rank });
    };

    for (const rec of auditRecords) {
      consider(rec, { inMemory: false, auditOrder: rec.auditOrder, seq: 0 });
    }
    const currentNow = now();
    for (const job of creations.values()) {
      if (!job) continue;
      if (job.finishedAt && auditFile && auditOrderById.has(job.creationId) && currentNow - Date.parse(job.finishedAt) >= CREATION_RESULT_TTL_MS) {
        continue;
      }
      if (job.finishedAt && !auditFile && currentNow - Date.parse(job.finishedAt) >= CREATION_RESULT_TTL_MS) {
        continue;
      }
      const matchedOrder = job.creationId && auditOrderById.has(job.creationId)
        ? auditOrderById.get(job.creationId)
        : Number.MAX_SAFE_INTEGER;
      consider(job, { inMemory: true, auditOrder: matchedOrder, seq: job.seq || 0 });
    }

    const entries = [...byPlan.values()];
    const cmpDesc = (a, b) => (recordTimeMs(b.item) - recordTimeMs(a.item))
      || (b.rank.auditOrder - a.rank.auditOrder)
      || (b.rank.seq - a.rank.seq);
    const inflight = entries.filter(e => !e.item.finishedAt).sort(cmpDesc);
    const terminal = entries.filter(e => Boolean(e.item.finishedAt)).sort(cmpDesc).slice(0, CREATION_AUDIT_MAX_RESULTS);
    return [...inflight, ...terminal].map(e => publicCreation(e.item));
  }

  // 仅在审计文件已存在时于启动阶段把上次异常退出留下的在途创建标记为「已中断」；
  // 审计文件不存在时不碰磁盘，保持惰性启动语义。
  if (auditFile && existsSync(auditFile)) {
    try { readAuditCreations({ reconcile: true }); }
    catch (error) { log(`[dag] 启动读取创建审计失败：${redactCreationError(error?.message || error)}`); }
  }

  async function notifyBackgroundCreationFailed(job) {
    if (!job || job.stage !== 'failed' || !job.background202 || job.wakeNotified || job.wakeNotifying) return;
    job.wakeNotifying = true;
    try {
      const contexts = Array.isArray(job.wakeContexts) ? job.wakeContexts : [];
      const ctxRoot = contexts.map(c => c?.root).find(Boolean) || root || null;
      const ctxSessions = contexts.map(c => c?.schedulingSessions).find(Boolean) || schedulingSessions || null;
      const ctxPost = contexts.map(c => c?.postSchedulingEvent).find(fn => typeof fn === 'function') || postSchedulingEvent || null;
      const ctxConfig = contexts.map(c => c?.config).find(Boolean) || hubConfig || null;
      const preferred = contexts.map(c => c?.preferredSessionId).find(Boolean) || job.preferredSessionId || null;

      let sessionId = null;
      let continuedFrom = null;
      if (preferred) {
        if (typeof ctxSessions?.ensureHubSessionForWake === 'function') {
          const ensured = ctxSessions.ensureHubSessionForWake(preferred, { project: job.project });
          if (ensured?.reason === 'cross_project') {
            log(`[dag] 后台 202 建链失败唤醒被拒（cross_project）：project=${job.project} planId=${job.planId} sessionId=${preferred}`);
            return;
          }
          if (ensured?.ok && ensured.sessionId) {
            sessionId = ensured.sessionId;
            continuedFrom = ensured.continuedFrom || null;
          }
        } else if (ctxRoot) {
          const chain = resolveContinuationChain(ctxRoot, preferred, { project: job.project, kind: 'scheduling' });
          if (chain?.crossProject === true || chain?.reason === 'cross_project') {
            log(`[dag] 后台 202 建链失败唤醒被拒（cross_project）：project=${job.project} planId=${job.planId} sessionId=${preferred}`);
            return;
          }
          if (chain?.reason === 'ok' && chain.sessionId) {
            sessionId = chain.sessionId;
            continuedFrom = chain.sessionId !== preferred ? preferred : null;
          }
        }
      }
      if (!sessionId) {
        const candidateId = resolveActiveSchedulingSessionId({
          project: job.project,
          root: ctxRoot,
          schedulingSessions: ctxSessions,
          preferredSessionId: preferred,
        });
        if (!candidateId) return;
        if (typeof ctxSessions?.ensureHubSessionForWake === 'function') {
          const ensured = ctxSessions.ensureHubSessionForWake(candidateId, { project: job.project });
          if (!ensured?.ok || !ensured.sessionId) {
            log(`[dag] 后台 202 建链失败唤醒未投递（${ensured?.reason || 'unavailable'}）：project=${job.project} planId=${job.planId} sessionId=${candidateId}`);
            return;
          }
          sessionId = ensured.sessionId;
          continuedFrom = ensured.continuedFrom || null;
        } else {
          sessionId = candidateId;
        }
      }
      if (!sessionId) return;

      const canonProj = (() => { try { return realpathSync.native(String(job.project)); } catch { return path.resolve(String(job.project)); } })();
      const digest = createHash('sha1').update(JSON.stringify([
        sessionId, canonProj, job.planId, job.planDigest || '', job.startedAt || '',
      ])).digest('hex').slice(0, 12);
      const eventId = `console:dag-create-failed:${seg(job.planId)}:${digest}`;
      if (sentCreationWakes.has(eventId)) { job.wakeNotified = true; return; }

      const redacted = redactCreationError(job.error);
      const text = [
        `DAG 后台异步建链失败（HTTP 202 创建未通过）：计划 ${job.planId}（摘要 ${job.planDigest || '未知'}）在后台预检/镜像创建阶段进入 failed。`,
        `失败原因：${redacted || '未知错误'}`,
        '请按调度契约接手自愈：纯工程、规则接线、预检依赖或本地环境问题由调度侧直接修复或派 worker 修复后重新提交建链；仅当涉及产品决策、高风险授权或主人专有凭据时才向用户升级发卡。',
      ].join('\n');
      const event = {
        id: eventId,
        subject: `scheduling:${sessionId}`,
        type: 'scheduling.message',
        summary: `DAG 后台建链失败：${job.planId}`.slice(0, 80),
        detail: JSON.stringify({
          project: job.project,
          planId: job.planId,
          planDigest: job.planDigest || null,
          stage: 'failed',
          error: redacted,
          text,
          ...(continuedFrom ? { continuedFrom } : {}),
        }),
      };

      if (typeof ctxPost === 'function') {
        await ctxPost(event);
      } else if (typeof ctxSessions?.hubScheduling?.hubClient?.postEvent === 'function') {
        const cfg = ctxSessions.hubScheduling.hubConfig || ctxConfig || {};
        await ctxSessions.hubScheduling.hubClient.postEvent(cfg, event);
      } else {
        let effectiveCfg = ctxConfig && ctxConfig.hubUrl && ctxConfig.sourceKey ? ctxConfig : null;
        if (!effectiveCfg && ctxRoot) {
          try { effectiveCfg = loadConsoleConfig(ctxRoot); } catch { effectiveCfg = null; }
        }
        if (!effectiveCfg?.hubUrl || !effectiveCfg?.sourceKey) return;
        await defaultPostSchedulingEvent(effectiveCfg, event);
      }
      job.wakeNotified = true;
      sentCreationWakes.add(eventId);
    } catch (error) {
      log(`[dag] 后台 202 建链失败唤醒投递失败（project=${job.project} planId=${job.planId}）：${error?.message || error}`);
    } finally {
      job.wakeNotifying = false;
    }
  }
  async function createNow({ body, project, loaded, job }) {
    const designNodes = loaded.nodes.filter(item => item.contract?.design != null).length;
    Object.assign(job, { stage: designNodes ? 'design-preflight' : 'mirror', total: designNodes });
    appendCreationAudit({
      event: 'started',
      creationId: job.creationId,
      project: job.project,
      planId: job.planId,
      planDigest: job.planDigest,
      stage: job.stage,
      nodeId: job.nodeId,
      done: job.done,
      total: job.total,
      startedAt: job.startedAt,
      at: job.startedAt,
    });
    const depsCache = designNodes ? createDepsCache() : null;
    let frozenDesign;
    try {
      frozenDesign = await preflightDesignRun({
        loaded, project, store, resolveDesignCommit, smokeApprovedDesign, verifyDesign, depsCache,
        onProgress: ({ nodeId, done, total }) => Object.assign(job, { stage: 'design-preflight', nodeId, done, total }),
      });
    } finally { depsCache?.dispose(); }
    Object.assign(job, { stage: 'mirror', nodeId: null, done: job.total });
    if (designNodes > 0) {
      appendCreationAudit({
        event: 'progress',
        creationId: job.creationId,
        project: job.project,
        planId: job.planId,
        planDigest: job.planDigest,
        stage: 'mirror',
        nodeId: null,
        done: job.total,
        total: job.total,
        startedAt: job.startedAt,
        at: new Date(now()).toISOString(),
      });
    }
    // 计划未声明的高风险动作即便勾选也不写入：planOptionalActions 作为授权白名单交给 store 校验。
    const planOptionalActions = optionalActionOptions(loaded).map(a => a.id);
    // run 创建时冻结用户确认的 remote URL；之后 worker 改 remote.origin.url/insteadOf 不影响 push 目标。
    let remoteUrl = String(body.remoteUrl ?? '').trim() || null;
    if (!remoteUrl) {
      try { remoteUrl = String(await defaultGit(project, ['remote', 'get-url', 'origin'])).trim() || null; }
      catch { remoteUrl = null; }
    }
    let mirror = null;
    if (remoteUrl) mirror = await ensureMirror({ root, remoteUrl, baseBranch: 'main' });
    const created = wrap(() => store.createRun({
      project, planId: loaded.planId, planDigest: body.planDigest, confirmedActionIds: body.confirmedActionIds,
      selectedOptionalActions: body.selectedOptionalActions ?? [], planOptionalActions,
      confirm: body.confirm, nodeId: ROOT_NODE, role: 'dev', nodes: loaded.nodes, designBaseline: frozenDesign, remoteUrl: mirror?.remoteUrl ?? remoteUrl, mirrorPath: mirror?.mirrorPath ?? null, baseBranch: mirror?.baseBranch ?? null, baseCommit: mirror?.baseCommit ?? null,
    }));
    dirCache?.invalidate(`${created.runId}.json`);
    if (body.authorizationBasis && typeof body.authorizationBasis === 'object') {
      const updated = wrap(() => store.updateRun(created.runId, { publish: { authorizationBasis: body.authorizationBasis } }));
      dirCache?.invalidate(`${created.runId}.json`);
      return updated;
    }
    return created;
  }
  // 列表裁剪仅详情使用的大字段，保留授权快照和 App 进度摘要。
  const toListRun = (run, mobileSummary) => ({
    schema: run.schema, runId: run.runId, project: run.project, planId: run.planId,
    nodeId: run.nodeId, role: run.role, generation: run.generation, attempt: run.attempt,
    status: run.status, slot: run.slot, failures: run.failures, outcome: run.outcome,
    prs: run.prs, createdAt: run.createdAt, updatedAt: run.updatedAt,
    ...(run.finishedAt !== undefined ? { finishedAt: run.finishedAt } : {}),
    remoteUrl: run.remoteUrl, planDigest: run.planDigest,
    authorizationSnapshot: run.authorizationSnapshot,
    dispatchStatus: run.publish?.dispatchStatus || null,
    mobileSummary: mobileSummary || null,
  });
  const list = all => {
    const runs = all.filter(run => run.nodeId === ROOT_NODE);
    const summaries = new Map(mobileDagSummaries(runs, all).map(summary => [summary.runId, summary]));
    return runs.map(run => toListRun(run, summaries.get(String(run.runId))));
  };
  const listSlim = all => {
    const items = list(all);
    const latestIds = latestRingRunIds(items);
    return items.map(item => slimDagListRun(item, { superseded: isSupersededRingRun(item, latestIds) }));
  };
  const get = (id, all) => {
    const run = getRoot(id, all);
    return { run, nodeRuns: all.filter(r => r.nodeId !== ROOT_NODE && belongsToRoot(r, run, all)) };
  };
  const buildCachedSnapshot = async (all, revision) => {
    if (cachedProjection && cachedProjection.revision === revision) return cachedProjection.view;
    const roots = all.filter(run => run.nodeId === ROOT_NODE);
    const grouped = groupNodeRunsByRoot(roots, all);
    const latestIds = latestRingRunIds(roots.filter(run => String(run?.runId ?? '').trim()));
    const fullList = [];
    const slimList = [];
    const detailById = new Map();
    let computedSinceYield = 0;
    for (const { run: rootRun, runId, mine } of grouped) {
      detailById.set(String(rootRun.runId), { run: rootRun, nodeRuns: mine });
      const superseded = isSupersededRingRun(rootRun, latestIds);

      const hit = perRootCache.get(rootRun);
      if (hit && hit.mineRefs.length === mine.length && hit.mineRefs.every((ref, idx) => ref === mine[idx])) {
        fullList.push(hit.fullItem);
        if (hit.superseded === superseded) {
          slimList.push(hit.slimItem);
        } else {
          const slimItem = slimDagListRun(hit.fullItem, { superseded });
          perRootCache.set(rootRun, { mineRefs: mine, fullItem: hit.fullItem, slimItem, superseded });
          slimList.push(slimItem);
        }
        continue;
      }
      if (computedSinceYield >= 8) {
        computedSinceYield = 0;
        await new Promise(resolve => setImmediate(resolve));
      }
      const summary = runId ? summarizeSingleRoot(rootRun, mine) : null;
      const fullItem = toListRun(rootRun, summary);
      const slimItem = slimDagListRun(fullItem, { superseded });
      perRootCache.set(rootRun, { mineRefs: mine, fullItem, slimItem, superseded });
      fullList.push(fullItem);
      slimList.push(slimItem);
      computedSinceYield += 1;
    }
    const view = {
      revision,
      list: () => fullList,
      listSlim: () => slimList,
      get: id => {
        const found = detailById.get(String(id));
        if (!found) throw new DagServiceError('DAG run 不存在', 404);
        return found;
      },
    };
    cachedProjection = { revision, view };
    return view;
  };
  const getOrBuildCachedSnapshot = (all, revision) => {
    if (cachedProjection && cachedProjection.revision === revision) return Promise.resolve(cachedProjection.view);
    if (inflightProjection && inflightProjection.revision === revision) return inflightProjection.promise;
    const promise = buildCachedSnapshot(all, revision).finally(() => {
      if (inflightProjection?.promise === promise) inflightProjection = null;
    });
    inflightProjection = { revision, promise };
    return promise;
  };
  return {
    list: () => list(store.listRuns()),
    listSlim: () => listSlim(store.listRuns()),
    get: id => get(id, wrap(() => store.listRuns())),
    async readSnapshot() {
      const directory = resolveDirectory();
      if (typeof directory === 'string' && directory) {
        const cache = ensureDirCache(directory);
        const snap = await cache.read();
        return getOrBuildCachedSnapshot(snap.values, snap.revision);
      }
      const all = typeof store.readRuns === 'function' ? await store.readRuns() : store.listRuns();
      return { list: () => list(all), listSlim: () => listSlim(all), get: id => get(id, all) };
    },
    // 授权确认页数据源：只读加载已发布计划；planDigest 与 create() 同口径，确认页直接回传。
    async preview(project, planId) {
      const loaded = loadPlan(project, String(planId || ''));
      const shape = parallelShape(loaded.nodes);
      const waveOf = new Map();
      (shape.parallelWaves || []).forEach((wave, index) => wave.forEach(id => waveOf.set(id, index + 1)));
      const lastWave = (shape.parallelWaves || []).length + 1;
      return {
        project, remoteUrl: await (async () => { try { return String(await defaultGit(project, ['remote', 'get-url', 'origin'])).trim() || null; } catch { return null; } })(), planId: loaded.planId,
        planDigest: createPlanDigest({ ...loaded, authorizationSnapshot: null }),
        title: String(loaded.plan.title || loaded.plan.name || loaded.planId),
        maxParallel: MAX_SLOTS, mergeStrategy: 'squash',
        nodes: loaded.nodes.map(node => ({
          id: node.id, title: String(node.title || node.id), dependsOn: [...(node.depends_on || [])],
          files: node.id === 'integration-review' || node.integration_review ? [] : [...(node.contract?.files || [])],
          artifacts: declaredArtifacts(node),
          wave: waveOf.get(node.id) ?? lastWave, integrationReview: node.id === 'integration-review' || Boolean(node.integration_review),
        })),
        allowedActions: [...ALLOWED_ACTIONS], deniedActions: [...DENIED_ACTIONS],
        optionalActions: optionalActionOptions(loaded),
      };
    },
    // 接入预检：只读，如实返回，且只检查这条计划真正会走的路径。
    // 原生计划（docs/dag-plans/<planId>.json）不读 .vibe，因此不要求规划环境或 vibe 能力记录；
    // 只有回退到 vibe 计划时才查初始化与能力记录（能力记录由真实 Codex 会话 vibe attest 留下，服务端不代写）。
    preflight(project, planId = '') {
      const checks = [];
      const id = String(planId ?? '').trim();
      if (id) {
        try {
          loadNativePlan({ projectRoot: project, planId: id });
          checks.push({ id: 'plan-source', label: '计划来源', ok: true, message: `原生计划 docs/dag-plans/${id}.json：走审批与派发，不依赖 vibe 规划环境` });
          return { project, planId: id, source: 'native', checks };
        } catch (error) {
          // 原生计划存在但设计门禁未通过（如 UI 节点缺 design 块）时如实标红并留在原生路径；
          // 不能吞掉错误回退 vibe 路径——否则用户看到的是「规划环境未初始化」等与真实原因无关的报错。
          const code = error?.code ? String(error.code) : '';
          if (error?.name === 'DesignCoverageError' || code.startsWith('DESIGN_')) {
            const integrationMissing = code === 'INTEGRATION_REVIEW_MISSING';
            checks.push({
              id: code === 'DESIGN_BASELINE_MISSING' ? 'design-baseline' : integrationMissing ? 'integration-review' : 'plan-source',
              label: code === 'DESIGN_BASELINE_MISSING' ? 'UI 计划设计基线' : integrationMissing ? '计划整合审阅节点' : '计划来源',
              ok: false,
              message: integrationMissing ? `原生计划存在但缺少整合审阅节点：${error.message}` : `原生计划存在但设计门禁未通过（${code || 'DESIGN'}）：${error.message}`,
            });
            return { project, planId: id, source: 'native', checks };
          }
          /* 原生计划不存在或格式不可用：按兼容路径检查 vibe */
        }
      }
      const init = checkInitialization({ projectRoot: project });
      checks.push({ id: 'initialized', label: '规划环境已初始化', ok: init.ok, message: init.ok ? '.vibe/state.json 存在' : init.error.message });
      const caps = checkCapabilities({ projectRoot: project, now: now() });
      checks.push({ id: 'capabilities', label: 'Codex 能力记录', ok: caps.ok, message: caps.ok ? '能力记录有效' : `${caps.error.message}。${caps.error.remediation || ''}` });
      return { project, planId: id || null, source: 'vibe', checks };
    },
    // 创建中的 DAG 及最近持久化终态（含超过 TTL 的失败/成功与重启已中断）：给 GET /api/dag-runs、界面与调度会话看进度和失败原因。
    creations: () => listMergedCreations(),
    creationOf: project => {
      const direct = creations.get(project);
      if (direct) return publicCreation(direct);
      const target = canonicalProjectPath(project);
      for (const job of creations.values()) {
        if (job && canonicalProjectPath(job.project) === target) return publicCreation(job);
      }
      return listMergedCreations().find(item => item.project === project || canonicalProjectPath(item.project) === target) || null;
    },
    markBackgroundCreation(project, wakeContext = null) {
      const canon = value => { try { return realpathSync.native(String(value)); } catch { return path.resolve(String(value)); } };
      const target = canon(project);
      const job = creations.get(project) || [...creations.values()].find(item => item && (item.project === project || canon(item.project) === target));
      if (!job) return;
      job.background202 = true;
      if (wakeContext) {
        job.wakeContexts ||= [];
        job.wakeContexts.push(wakeContext);
      }
      if (job.stage === 'failed') void notifyBackgroundCreationFailed(job);
    },
    // 2026-12-03 事故：设计预检同步跑约 35 分钟，调用方超时后重试，每次重试都另起一整套预检（并发 npm ci 拖垮控制台），
    // 最后又都因「每项目一个活跃 DAG」被拒。现在：已有活跃 run 立即 409；同项目同计划的在途创建复用同一任务；
    // 同项目不同计划的在途创建 409。进度写进 creations，调用方不必干等。
    async create(body, project) {
      const loaded = loadPlan(project, String(body.planId || ''));
      if (createPlanDigest({ ...loaded, authorizationSnapshot: null }) !== body.planDigest) {
        const code = loaded.designBaseline ? 'DESIGN_DIGEST_MISMATCH' : 'PLAN_DIGEST_MISMATCH';
        throw new DagServiceError(`${code}：planDigest 与服务端计划不一致，计划已变化需重新确认`, 400, { code });
      }
      const canon = value => { try { return realpathSync.native(String(value)); } catch { return path.resolve(String(value)); } };
      const targetProject = canon(project);
      const sameProj = candidate => Boolean(candidate) && (candidate === project || canon(candidate) === targetProject);
      const inflight = creations.get(project) || [...creations.values()].find(item => !item.finishedAt && sameProj(item.project));
      if (inflight && !inflight.finishedAt) {
        if (inflight.planId === loaded.planId && inflight.planDigest === body.planDigest) return inflight.promise;
        throw new DagServiceError(`项目 ${project} 正在创建另一个 DAG（planId ${inflight.planId}，${progressText(inflight)}），等它结束再提交`, 409, { code: 'CREATE_IN_PROGRESS' });
      }
      const prevJob = creations.get(project) || null;
      const job = {
        creationId: `dagcreate-${now().toString(36)}-${randomBytes(4).toString('hex')}`,
        project, planId: loaded.planId, planDigest: body.planDigest, startedAt: new Date(now()).toISOString(),
        stage: 'starting', nodeId: null, done: 0, total: 0, finishedAt: null, runId: null, error: null,
        interrupted: false,
        background202: false, wakeNotified: false, wakeContexts: [],
        preferredSessionId: body?.authorizationBasis?.sessionId || null,
        seq: ++nextCreationSeq,
      };
      creations.set(project, job);
      const restorePrevJob = () => {
        if (creations.get(project) !== job) return;
        if (prevJob) creations.set(project, prevJob);
        else creations.delete(project);
      };
      job.promise = (async () => {
        let all;
        try { all = await wrapAsync(readAllRuns); }
        catch (error) { restorePrevJob(); throw error; }
        const active = all.find(run => sameProj(run.project) && run.nodeId === ROOT_NODE && !isTerminal(run.status));
        if (active) {
          restorePrevJob();
          throw new DagServiceError(`项目 ${project} 已存在活跃 run ${active.runId}（planId ${active.planId}，状态 ${active.status}），每项目最多一个活跃 DAG`, 409, { code: 'CONFLICT' });
        }
        try {
          const run = await createNow({ body, project, loaded, job });
          const finishedAt = new Date(now()).toISOString();
          Object.assign(job, { stage: 'created', runId: run.runId, finishedAt });
          rememberCompletedCreationId(creations, job.creationId);
          appendCreationAudit({
            event: 'finished',
            creationId: job.creationId,
            project: job.project,
            planId: job.planId,
            planDigest: job.planDigest,
            stage: 'created',
            nodeId: null,
            done: job.done,
            total: job.total,
            startedAt: job.startedAt,
            finishedAt,
            runId: run.runId,
            error: null,
            at: finishedAt,
          });
          return run;
        } catch (error) {
          const failedStage = job.stage;
          const finishedAt = new Date(now()).toISOString();
          const exitCode = !(error instanceof DagServiceError)
            ? (Number.isInteger(error?.code) ? error.code : (Number.isInteger(error?.status) ? error.status : null))
            : null;
          const safeError = redactCreationError(error?.message || error, { code: exitCode });
          Object.assign(job, { stage: 'failed', error: safeError, finishedAt });
          rememberCompletedCreationId(creations, job.creationId);
          appendCreationAudit({
            event: 'finished',
            creationId: job.creationId,
            project: job.project,
            planId: job.planId,
            planDigest: job.planDigest,
            stage: 'failed',
            nodeId: job.nodeId,
            done: job.done,
            total: job.total,
            startedAt: job.startedAt,
            finishedAt,
            runId: null,
            error: safeError,
            at: finishedAt,
          });
          log(`[dag] 创建失败（project=${job.project} planId=${job.planId} stage=${failedStage}）：${safeError}`);
          if (job.background202) void notifyBackgroundCreationFailed(job);
          throw error;
        }
      })();
      return job.promise;
    },
    cancel(id) {
      const run = getRootDirect(id);
      if (isTerminal(run.status)) return run;
      const updated = wrap(() => store.updateRun(id, { publish: { cancelRequested: true, cancelRequestedAt: new Date(now()).toISOString() } }));
      dirCache?.invalidate(`${run.runId}.json`);
      return updated;
    },
    // blocked 复活入口：只写节点待办（授权快照由 createAttempt 逐字继承），控制器下一 tick 执行；
    // evidence 同时写入待办与审计命令文件，便于事后核实谁、以何依据复活了哪个节点。
    createFromPassphrase(options = {}, extraConfig = {}) {
      return createDagFromPassphrase({ root, ...extraConfig, dagService: this }, options);
    },
    revive(id, nodeId, body = {}) {
      const dagRun = getRootDirect(id);
      try {
        assertDispatchWorkspace({
          stage: 'pre-enqueue',
          kind: 'redispatch',
          project: dagRun.project,
          runtimeRoot: root || null,
          consoleDir,
          rulesFile,
          projectRoots,
        });
      } catch (error) {
        if (error instanceof DispatchWorkspaceError) throw new DagServiceError(error.message, error.status || 409, { code: error.code });
        throw error;
      }
      const evidence = String(body.evidence ?? body.detail ?? '').slice(0, 500);
      const result = wrap(() => reviveNode(store, dagRun, nodeId, body.reason, { evidence, at: now() }));
      dirCache?.invalidate(`${dagRun.runId}.json`);
      const dir = path.join(root, 'dag-commands');
      try {
        mkdirSync(dir, { recursive: true });
        writeAudit(dir, `${now()}-${dagRun.runId}-revive-${seg(String(nodeId))}.json`, JSON.stringify({
          command: 'revive', rootRunId: id, nodeId: String(nodeId), reason: body.reason, evidence,
          at: new Date(now()).toISOString(),
        }, null, 2));
      } catch (error) {
        log(`[dag] revive 审计写入失败（复活待办已落盘但无审计留痕）：rootRunId=${id} nodeId=${nodeId}：${error.message}`);
      }
      return result;
    },
    async slotRelease(id, slotRaw, body = {}) {
      const all = await wrapAsync(readAllRuns);
      const rootRun = getRoot(id, all);
      const slot = typeof slotRaw === 'number' ? slotRaw : /^[1-9][0-9]*$/.test(String(slotRaw)) ? Number(slotRaw) : NaN;
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) throw new DagServiceError(`slot 只能是 1-${MAX_SLOTS}`);
      const holder = all.find(r => belongsToRoot(r, rootRun, all) && r.slot === slot && !isTerminal(r.status));
      if (!holder) throw new DagServiceError(`槽位 ${slot} 没有活跃 run，无需释放`, 404);
      const hub = (await hubEvidence({ run: holder })) || {};
      const evidence = { now: now(), workerOnline: hub.workerOnline, offlineSince: hub.offlineSince, processGroupVerified: body.processGroupVerified === true };
      const decision = store.evaluateSlotRelease(holder, evidence);
      if (!decision.allowed) throw new DagServiceError(`slot-release 被拒绝：${decision.reason}（fail closed）`, 409);
      // 释放成功后再写审计文件：被拒绝/失败的释放不留下“已执行”的假审计；控制器据此把 Hub run 标 abandoned。
      const released = wrap(() => store.releaseSlot(holder.runId, evidence));
      dirCache?.invalidate(`${holder.runId}.json`);
      // 槽位已经释放，审计写失败（磁盘满/只读）不能把已执行动作回成 5xx——否则调用方重试会得到 404。
      // 留一行日志标出「已释放但无审计」，由运维据 runId 补核。
      const dir = path.join(root, 'dag-commands');
      try {
        mkdirSync(dir, { recursive: true });
        writeAudit(dir, `${now()}-${holder.runId}-slot-${slot}.json`, JSON.stringify({
          command: 'slot-release', rootRunId: id, runId: holder.runId, slot, evidence, note: String(body.note || '').slice(0, 500), at: new Date(now()).toISOString(),
        }, null, 2));
      } catch (error) {
        log(`[dag] slot-release 审计写入失败（槽位已释放但无审计留痕，请据 runId 补核）：rootRunId=${id} runId=${holder.runId} slot=${slot}：${error.message}`);
      }
      return released;
    },
  };
}
