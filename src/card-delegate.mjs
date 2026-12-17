// 开放卡片「退回调度处理」的幂等事务。
// 顺序：先落 Hub 调度事件，Hub 接受后才结案原卡；事件失败则原卡保持开放。
// 幂等键用确定性的事件 ID（Hub 对重复事件 ID 不重复执行），进程内记录承担冷却与循环检测。
import { validateCardQuality } from './card-quality.mjs';
import { detectConsoleOrRuntimeDir } from './dag-wiring.mjs';
import { discoverGitProjects, findProject } from './projects.mjs';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export const DELEGATE_REASON = '已退回调度处理';
export const CONTROL_PLANE_PROJECT_LABEL = '控制台本机维护';
export const CONTROL_PLANE_DELEGATE_KIND = 'card.delegate.control-plane';
export const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;
export const DEFAULT_MAX_DELEGATIONS = 3;
// 取消轮次的自动重派上限：重派 2 次仍被取消就标 failed 浮出，不再空转（重试纪律的换打法边界）。
export const MAX_DELEGATE_RETRIES = 2;
const MAX_AUDITS = 200;
const CONTROL_PLANE_RULE_NAMES = new Set(['调度会话执行', '调度动作执行']);
const SCHEDULING_UUID_SUBJECT_RE = /^(?:thread:[^:]+:)?scheduling:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

// 记录最近一次 resolveProjectFromRunCwd 的完整解析上下文（供同进程 delegateOpenCard / buildDelegateRetryEvent 读取，不改变对外 string|null 返回值）。
const lastResolutionByCard = new WeakMap();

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

const realOf = dir => { try { return realpathSync.native(dir); } catch { return path.resolve(dir); } };
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function isControlPlaneRule(rule) {
  if (!rule || typeof rule !== 'object') return false;
  if (CONTROL_PLANE_RULE_NAMES.has(String(rule.name || '').trim())) return true;
  return Array.isArray(rule.when?.types) && rule.when.types.some(t => t === 'scheduling.message' || t === 'sched.command');
}

function queryHubDbJson(root, sql) {
  if (!root) return null;
  const dbFile = path.join(root, 'hub.db');
  if (!existsSync(dbFile)) return null;
  try {
    const out = execFileSync('/usr/bin/sqlite3', ['-json', dbFile, sql], {
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    }).toString();
    const rows = JSON.parse(out);
    return Array.isArray(rows) ? rows : null;
  } catch { return null; }
}

// 从 hub.db cards 投影只读补查卡片元数据（/v1/state 的 cardView 会剥离 run_id/key/thread 等字段）。
export function readCardProjectionFromHubDb(root, cardId) {
  if (!root || !Number.isSafeInteger(cardId) || cardId <= 0) return null;
  const rows = queryHubDbJson(root,
    `select json_extract(data,'$.run_id') as run_id, json_extract(data,'$.key') as key, `
    + `json_extract(data,'$.project') as project, json_extract(data,'$.lane') as lane, `
    + `json_extract(data,'$.thread') as thread, json_extract(data,'$.rule') as rule, `
    + `json_extract(data,'$.kind') as kind `
    + `from projections where collection='cards' and json_extract(data,'$.id')=${cardId} limit 1`);
  return rows?.[0] || null;
}

export function readRunRuleFromHubDb(root, runId) {
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return null;
  const rows = queryHubDbJson(root, `select rule from runs where id=${runId} limit 1`);
  const rule = rows?.[0]?.rule;
  return typeof rule === 'string' && rule ? rule : null;
}

function extractCardRunId(root, card, projection = null) {
  const direct = Number(card?.run_id ?? card?.runId);
  if (Number.isSafeInteger(direct) && direct > 0) return direct;
  const fromKey = /^run:([1-9][0-9]*):/.exec(String(card?.key ?? ''));
  if (fromKey) return Number(fromKey[1]);
  const proj = projection ?? readCardProjectionFromHubDb(root, Number(card?.id));
  if (!proj) return null;
  const projRunId = Number(proj.run_id);
  if (Number.isSafeInteger(projRunId) && projRunId > 0) return projRunId;
  // run_id 为空的内核代建提醒卡（key=run:<id>:failing|stopped）：从投影 key 补（2026-12-09 卡 311/run-34667 空转）。
  const fromProjKey = /^run:([1-9][0-9]*):/.exec(String(proj.key || ''));
  return fromProjKey ? Number(fromProjKey[1]) : null;
}

function listRunAttemptDirs(root, runId) {
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return [];
  const runsDir = path.join(root, 'worker', 'runs');
  let entries;
  try { entries = readdirSync(runsDir); } catch { return []; }
  return entries
    .map(name => new RegExp(`^${runId}-(\\d+)$`).exec(name))
    .filter(Boolean)
    .map(match => ({ attempt: Number(match[1]), dir: path.join(runsDir, `${runId}-${match[1]}`) }))
    .sort((a, b) => b.attempt - a.attempt);
}

function parseEventDetailProject(event) {
  if (!event || typeof event !== 'object') return null;
  let detail = event.detail;
  if (typeof detail === 'string') {
    try { detail = JSON.parse(detail); } catch { return null; }
  }
  const project = detail && typeof detail === 'object' ? detail.project : null;
  return typeof project === 'string' && project.trim() ? project.trim() : null;
}

function readEventProjectsFromContextFiles(root, runId) {
  for (const { dir } of listRunAttemptDirs(root, runId)) {
    const contextFile = path.join(dir, 'context.json');
    if (!existsSync(contextFile)) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(contextFile, 'utf8')); } catch { continue; }
    const events = Array.isArray(parsed?.events) ? parsed.events : [];
    const found = events.map(parseEventDetailProject).filter(Boolean);
    if (found.length) return found;
  }
  return [];
}

function readEventProjectsFromHubDb(root, runId) {
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return [];
  const rows = queryHubDbJson(root,
    `select json_extract(data,'$.events') as events, json_extract(data,'$.event_ids') as event_ids, `
    + `json_extract(data,'$.event_id') as event_id `
    + `from projections where collection='runs' and json_extract(data,'$.id')=${runId} limit 1`);
  const row = rows?.[0];
  if (!row) return [];
  const found = [];
  const eventIds = [];
  const parseJson = value => {
    if (Array.isArray(value) || (value && typeof value === 'object')) return value;
    if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
    return null;
  };
  const embedded = parseJson(row.events);
  if (Array.isArray(embedded)) {
    for (const item of embedded) {
      if (item && typeof item === 'object') {
        const p = parseEventDetailProject(item);
        if (p) found.push(p);
      } else if (Number.isSafeInteger(Number(item)) && Number(item) > 0) {
        eventIds.push(Number(item));
      }
    }
  }
  if (found.length) return found;
  const ids = parseJson(row.event_ids);
  if (Array.isArray(ids)) {
    for (const id of ids) if (Number.isSafeInteger(Number(id)) && Number(id) > 0) eventIds.push(Number(id));
  }
  if (Number.isSafeInteger(Number(row.event_id)) && Number(row.event_id) > 0) eventIds.push(Number(row.event_id));
  const uniqueIds = [...new Set(eventIds)].slice(0, 20);
  if (!uniqueIds.length) return [];
  const evRows = queryHubDbJson(root,
    `select json_extract(data,'$.detail') as detail from projections where collection='events' `
    + `and cast(json_extract(data,'$.id') as integer) in (${uniqueIds.join(',')})`);
  for (const ev of evRows || []) {
    const p = parseEventDetailProject({ detail: ev.detail });
    if (p) found.push(p);
  }
  return found;
}

function extractSchedulingSessionUuid(topic) {
  if (typeof topic !== 'string' || !topic.trim()) return null;
  const match = SCHEDULING_UUID_SUBJECT_RE.exec(topic.trim());
  return match ? match[1].toLowerCase() : null;
}

function readEventSubjectsFromContextFiles(root, runId) {
  const subjects = [];
  for (const { dir } of listRunAttemptDirs(root, runId)) {
    const contextFile = path.join(dir, 'context.json');
    if (!existsSync(contextFile)) continue;
    let parsed;
    try { parsed = JSON.parse(readFileSync(contextFile, 'utf8')); } catch { continue; }
    for (const ev of Array.isArray(parsed?.events) ? parsed.events : []) {
      if (typeof ev?.subject === 'string' && ev.subject.trim()) subjects.push(ev.subject.trim());
    }
    if (subjects.length) return subjects;
  }
  return subjects;
}

function readEventSubjectsFromHubDb(root, runId) {
  if (!root || !Number.isSafeInteger(runId) || runId <= 0) return [];
  const rows = queryHubDbJson(root,
    `select json_extract(data,'$.events') as events, json_extract(data,'$.event_ids') as event_ids, `
    + `json_extract(data,'$.event_id') as event_id `
    + `from projections where collection='runs' and json_extract(data,'$.id')=${runId} limit 1`);
  const row = rows?.[0];
  if (!row) return [];
  const subjects = [];
  const eventIds = [];
  const parseJson = value => {
    if (Array.isArray(value) || (value && typeof value === 'object')) return value;
    if (typeof value === 'string') { try { return JSON.parse(value); } catch { return null; } }
    return null;
  };
  const embedded = parseJson(row.events);
  if (Array.isArray(embedded)) {
    for (const item of embedded) {
      if (item && typeof item === 'object') {
        if (typeof item.subject === 'string' && item.subject.trim()) subjects.push(item.subject.trim());
      } else if (Number.isSafeInteger(Number(item)) && Number(item) > 0) {
        eventIds.push(Number(item));
      }
    }
  }
  if (subjects.length) return subjects;
  const ids = parseJson(row.event_ids);
  if (Array.isArray(ids)) {
    for (const id of ids) if (Number.isSafeInteger(Number(id)) && Number(id) > 0) eventIds.push(Number(id));
  }
  if (Number.isSafeInteger(Number(row.event_id)) && Number(row.event_id) > 0) eventIds.push(Number(row.event_id));
  const uniqueIds = [...new Set(eventIds)].slice(0, 20);
  if (!uniqueIds.length) return [];
  const evRows = queryHubDbJson(root,
    `select json_extract(data,'$.subject') as subject from projections where collection='events' `
    + `and cast(json_extract(data,'$.id') as integer) in (${uniqueIds.join(',')})`);
  for (const ev of evRows || []) {
    if (typeof ev?.subject === 'string' && ev.subject.trim()) subjects.push(ev.subject.trim());
  }
  return subjects;
}

function readSessionArchiveProjects(root, uuids = []) {
  if (!root || !uuids.length) return [];
  const sessionsDir = path.join(root, 'console-sessions');
  if (!existsSync(sessionsDir)) return [];
  const projects = [];
  for (const uuid of uuids) {
    for (const suffix of ['.workspace.json', '.json']) {
      const file = path.join(sessionsDir, `${uuid}${suffix}`);
      if (!existsSync(file)) continue;
      let parsed;
      try { parsed = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      const cand = typeof parsed?.project === 'string' && parsed.project.trim() ? parsed.project.trim() : null;
      if (cand) projects.push(cand);
    }
  }
  return projects;
}

function loadRegistryContext(root, options = {}) {
  let runtimeConfig = null;
  let hasConfigJson = false;
  if (root) {
    const cfgFile = path.join(root, 'config.json');
    if (existsSync(cfgFile)) {
      hasConfigJson = true;
      try { runtimeConfig = JSON.parse(readFileSync(cfgFile, 'utf8')); } catch { runtimeConfig = null; }
    }
  }

  let rawRulesObj = null;
  let rulesList = [];
  const rulesSource = options.rules ?? (() => {
    const file = options.rulesFile || (root ? path.join(root, 'rules.json') : null);
    if (!file || !existsSync(file)) return null;
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
  })();
  if (Array.isArray(rulesSource)) {
    rulesList = rulesSource;
    rawRulesObj = { rules: rulesSource };
  } else if (rulesSource && typeof rulesSource === 'object') {
    rawRulesObj = rulesSource;
    rulesList = Array.isArray(rulesSource.rules) ? rulesSource.rules : [];
  }

  const effectiveRoots = [];
  const seen = new Set();
  const addRoot = value => {
    if (typeof value !== 'string' || !value.trim() || !path.isAbsolute(value)) return;
    const resolved = path.resolve(value);
    if (!seen.has(resolved)) { seen.add(resolved); effectiveRoots.push(resolved); }
  };
  if (Array.isArray(options.projectRoots)) {
    for (const r of options.projectRoots) addRoot(r);
  } else {
    for (const r of Array.isArray(runtimeConfig?.projectRoots) ? runtimeConfig.projectRoots : []) addRoot(r);
    addRoot(runtimeConfig?.projectsRoot);
  }

  const hasControlPlaneRules = rulesList.some(isControlPlaneRule);
  const hasRegistrationBoundary = options.strict === true
    || options.projectRoots !== undefined
    || hasConfigJson
    || hasControlPlaneRules;

  const nonControlRules = rulesList.filter(rule => rule && !isControlPlaneRule(rule) && typeof rule.cwd === 'string' && path.isAbsolute(rule.cwd));

  return {
    root,
    consoleDir: options.consoleDir || null,
    rawRulesObj: rulesList.length ? rawRulesObj : null,
    rulesList,
    nonControlRules,
    effectiveRoots,
    hasRegistrationBoundary,
  };
}

function hasConsoleInstallSignatureNoGit(dir) {
  try {
    if (existsSync(path.join(dir, '.git'))) return false;
    const pkgFile = path.join(dir, 'package.json');
    if (!existsSync(pkgFile)) return false;
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    if (!['multiagent-autoloop', 'nomoto'].includes(pkg?.name)) return false;
    return existsSync(path.join(dir, 'src', 'server.mjs')) || existsSync(path.join(dir, 'scripts', 'sched-action.mjs'));
  } catch { return false; }
}

function rejectConsoleOrRuntime(candidate, ctx) {
  if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) {
    return '项目路径非法';
  }
  const target = realOf(candidate);
  if (ctx.root) {
    const rtReal = realOf(ctx.root);
    const releasesPath = path.join(rtReal, 'releases');
    if (inside(target, releasesPath) || inside(path.resolve(candidate), path.resolve(ctx.root, 'releases'))) {
      return '控制台发布目录';
    }
  }
  const problem = detectConsoleOrRuntimeDir(candidate, {
    runtimeRoot: ctx.root || null,
    consoleDir: ctx.consoleDir,
    rules: ctx.rawRulesObj,
    projectRoots: ctx.effectiveRoots.length ? ctx.effectiveRoots : null,
  });
  if (problem) return problem;
  if (hasConsoleInstallSignatureNoGit(target)) return '控制台安装/发布目录（无 Git 仓库）';
  return null;
}

function isRegisteredProjectRoot(cur, realCur, ctx) {
  if (rejectConsoleOrRuntime(cur, ctx) || rejectConsoleOrRuntime(realCur, ctx)) return false;
  if (!existsSync(path.join(realCur, '.git'))) return false;
  if (ctx.effectiveRoots.some(r => inside(realCur, realOf(r)) || inside(cur, path.resolve(r)))) {
    return true;
  }
  if (ctx.nonControlRules.some(rule => realOf(rule.cwd) === realCur && !rejectConsoleOrRuntime(rule.cwd, ctx))) {
    return true;
  }
  const discovered = discoverGitProjects({
    roots: ctx.effectiveRoots,
    rules: ctx.nonControlRules,
    exclude: ctx.root ? [ctx.root] : [],
  });
  return Boolean(findProject(discovered, realCur));
}

function validateCandidateProject(candidate, ctx, { allowSyntheticCardProject = false } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate) || /[\x00-\x1f\x7f]/.test(candidate)) {
    return { project: null, reason: '项目路径缺失或非法' };
  }
  const directProblem = rejectConsoleOrRuntime(candidate, ctx);
  if (directProblem) return { project: null, reason: `拒绝${directProblem}` };

  const lexical = path.resolve(candidate);
  const explicitTopLevel = ctx.effectiveRoots.some(r => path.resolve(r) === lexical || realOf(r) === realOf(lexical));
  const cut = lexical.indexOf(`${path.sep}.worktrees${path.sep}`);
  const base = (!explicitTopLevel && cut > 0) ? lexical.slice(0, cut) : lexical;

  const baseProblem = rejectConsoleOrRuntime(base, ctx);
  if (baseProblem) return { project: null, reason: `拒绝${baseProblem}` };

  let isDir = false;
  try { isDir = statSync(base).isDirectory(); } catch { isDir = false; }
  if (!isDir) {
    if (!ctx.hasRegistrationBoundary && allowSyntheticCardProject) {
      return { project: candidate, reason: null };
    }
    return { project: null, reason: '项目目录不存在' };
  }

  if (!ctx.hasRegistrationBoundary) {
    return { project: base, reason: null };
  }

  // 向上查找包含该 cwd 的已登记 Git 项目根；沿途若命中控制台安装/发布/运行目录立即拒绝。
  let cur = base;
  while (true) {
    const curProblem = rejectConsoleOrRuntime(cur, ctx);
    if (curProblem) return { project: null, reason: `拒绝${curProblem}` };
    const realCur = realOf(cur);
    if (existsSync(path.join(realCur, '.git'))) {
      if (isRegisteredProjectRoot(cur, realCur, ctx)) {
        return { project: cur, reason: null };
      }
      return { project: null, reason: '目标目录不在已登记项目根或已登记调度项目中' };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { project: null, reason: '未找到包含该目录的已登记 Git 项目根' };
}

function readRunCommandCwds(root, runId) {
  const cwds = [];
  for (const { dir } of listRunAttemptDirs(root, runId)) {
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
    if (typeof cwd === 'string' && path.isAbsolute(cwd)) cwds.push(cwd);
  }
  return cwds;
}

function resolveRuleCwdFromHubDb(root, runId, ctx) {
  const ruleName = readRunRuleFromHubDb(root, runId);
  if (!ruleName) return null;
  const rule = ctx.rulesList.find(item => item && item.name === ruleName);
  // 控制面规则（调度会话执行/调度动作执行）的 cwd 是控制台启动目录，绝不能当成业务项目。
  if (!rule || isControlPlaneRule(rule)) return null;
  return typeof rule.cwd === 'string' && path.isAbsolute(rule.cwd) ? rule.cwd : null;
}

// 退回与取消重派的项目解析：依次取
// 1. 源 run 触发事件 detail.project（worker/runs/<runId>-*/context.json 或 hub.db）
// 2. 卡片 project（卡片对象或 hub.db 投影）
// 3. 包含该 cwd 的已登记项目根（card.cwd / command-*.sh cwd / 非控制面规则 cwd）
// 拒绝控制台安装/发布/运行目录与任何未登记目录；解析不到返回 project=null。
export function resolveDelegateProject(root, card, options = {}) {
  const ctx = loadRegistryContext(root, options);
  const projection = root ? readCardProjectionFromHubDb(root, Number(card?.id)) : null;
  const runId = extractCardRunId(root, card, projection);
  let lastReason = null;

  // 1. 源 run 触发事件 detail.project
  if (root && runId) {
    const eventProjects = readEventProjectsFromContextFiles(root, runId);
    const candidates = eventProjects.length ? eventProjects : readEventProjectsFromHubDb(root, runId);
    const valid = [];
    for (const cand of candidates) {
      const check = validateCandidateProject(cand, ctx, { allowSyntheticCardProject: false });
      if (check.project) valid.push(check.project);
      else if (check.reason) lastReason = check.reason;
    }
    const uniqueReal = [...new Set(valid.map(realOf))];
    if (uniqueReal.length === 1) {
      const result = { project: valid[0], projectSource: 'run-event', strict: ctx.hasRegistrationBoundary, root, reason: null };
      if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
      return result;
    }
    if (uniqueReal.length > 1) lastReason = '源 run 触发事件包含多个冲突项目';
  }

  // 2. 卡片 project
  const rawCardProject = (typeof card?.project === 'string' && card.project.trim())
    ? card.project.trim()
    : (typeof projection?.project === 'string' && projection.project.trim() ? projection.project.trim() : null);
  const cardProject = rawCardProject === '未识别' ? null : rawCardProject;
  let explicitBadCardProject = false;
  if (cardProject) {
    const check = validateCandidateProject(cardProject, ctx, { allowSyntheticCardProject: !ctx.hasRegistrationBoundary });
    if (check.project) {
      const result = { project: check.project, projectSource: 'card', strict: ctx.hasRegistrationBoundary, root, reason: null };
      if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
      return result;
    }
    explicitBadCardProject = true;
    if (check.reason) lastReason = check.reason;
  }

  // 3. 源会话项目存档回溯：按 scheduling:<UUID> 只读回查 <root>/console-sessions/<uuid>.workspace.json 与 <uuid>.json
  if (root) {
    const topics = [
      card?.lane,
      card?.thread,
      projection?.lane,
      projection?.thread,
      ...(runId ? readEventSubjectsFromContextFiles(root, runId) : []),
      ...(runId ? readEventSubjectsFromHubDb(root, runId) : []),
    ];
    const uuids = [...new Set(topics.map(extractSchedulingSessionUuid).filter(Boolean))];
    for (const cand of readSessionArchiveProjects(root, uuids)) {
      const check = validateCandidateProject(cand, ctx, { allowSyntheticCardProject: !ctx.hasRegistrationBoundary });
      if (check.project) {
        const result = { project: check.project, projectSource: 'session-archive', strict: ctx.hasRegistrationBoundary, root, reason: null };
        if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
        return result;
      }
      if (check.reason) lastReason = check.reason;
    }
  }

  // 4. 包含该 cwd 的已登记项目根（config.projectRoots / 登记调度项目）
  const titleRule = /^「([^」]{1,80})」/.exec(String(card?.title || '').trim())?.[1] || null;
  const sourceRuleName = (root && runId ? readRunRuleFromHubDb(root, runId) : null)
    || (typeof card?.rule === 'string' && card.rule.trim() ? card.rule.trim() : null)
    || (typeof projection?.rule === 'string' && projection.rule.trim() ? projection.rule.trim() : null)
    || titleRule;
  const sourceRuleObj = sourceRuleName ? ctx.rulesList.find(item => item && item.name === sourceRuleName) : null;
  const isControlPlaneSourceRun = Boolean(
    (sourceRuleObj && isControlPlaneRule(sourceRuleObj))
    || (sourceRuleName && CONTROL_PLANE_RULE_NAMES.has(sourceRuleName)),
  );
  const cwdCandidates = [];
  if (typeof card?.cwd === 'string' && card.cwd.trim()) cwdCandidates.push(card.cwd.trim());
  if (root && runId) {
    // 控制面规则（调度会话执行/调度动作执行）的 command cwd 是控制台启动目录，即使落在 projectRoots 内也不得当成业务项目。
    if (!isControlPlaneSourceRun) {
      cwdCandidates.push(...readRunCommandCwds(root, runId));
      const ruleCwd = sourceRuleObj && typeof sourceRuleObj.cwd === 'string' && path.isAbsolute(sourceRuleObj.cwd)
        ? sourceRuleObj.cwd
        : resolveRuleCwdFromHubDb(root, runId, ctx);
      if (ruleCwd) cwdCandidates.push(ruleCwd);
    } else if (!lastReason) {
      lastReason = '控制面规则源 run 缺少有效项目（已跳过控制面规则 cwd）';
    }
  }
  for (const cwd of cwdCandidates) {
    const check = validateCandidateProject(cwd, ctx, { allowSyntheticCardProject: false });
    if (check.project) {
      const result = { project: check.project, projectSource: 'run-cwd', strict: ctx.hasRegistrationBoundary, root, reason: null };
      if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
      return result;
    }
    if (check.reason) lastReason = check.reason;
  }

  // 5. 确属无关联业务项目的控制面规则卡片：返回专用无编辑维护标记，绝不把控制台目录当作业务项目。
  const cardMatchesControlCwd = Boolean(
    explicitBadCardProject
    && cardProject
    && sourceRuleObj?.cwd
    && path.isAbsolute(sourceRuleObj.cwd)
    && realOf(cardProject) === realOf(sourceRuleObj.cwd),
  );
  if (isControlPlaneSourceRun && (!explicitBadCardProject || cardMatchesControlCwd)) {
    const result = {
      project: null,
      projectSource: 'control-plane-maintenance',
      controlPlaneMaintenance: true,
      projectLabel: CONTROL_PLANE_PROJECT_LABEL,
      strict: ctx.hasRegistrationBoundary,
      root,
      reason: null,
    };
    if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
    return result;
  }

  const result = {
    project: null,
    projectSource: null,
    strict: ctx.hasRegistrationBoundary,
    root,
    reason: lastReason || '无法确定已登记的合法项目工作区',
  };
  if (card && typeof card === 'object') lastResolutionByCard.set(card, result);
  return result;
}

export function resolveProjectFromRunCwd(root, card, options = {}) {
  if (!root && !options.projectRoots && !options.strict) return null;
  return resolveDelegateProject(root, card, options).project;
}

export function writeDelegateAudit({ root = null, store = null, onAudit = null, entry } = {}) {
  if (!entry || typeof entry !== 'object') return;
  try { store?.recordAudit?.(entry); } catch { /* 审计失败不阻断 fail closed */ }
  try { onAudit?.(entry); } catch { /* 审计回调异常不阻断 fail closed */ }
  if (root && existsSync(root)) {
    try {
      const logDir = path.join(root, 'logs');
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      appendFileSync(path.join(logDir, 'card-delegate-audit.jsonl'), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    } catch { /* 审计写盘失败不阻断 fail closed */ }
  }
}

export function createCardDelegateStore({ file = null } = {}) {
  const records = new Map();
  const audits = [];
  let lastStamp = '';
  const fileStamp = () => {
    if (!file || !existsSync(file)) return '';
    try {
      const st = statSync(file);
      return `${st.ino}|${st.mtimeMs}|${st.size}`;
    } catch { return ''; }
  };
  const load = () => {
    if (!file || !existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      records.clear();
      audits.length = 0;
      for (const item of parsed?.records || []) {
        if (item && typeof item.key === 'string') records.set(item.key, item);
      }
      for (const item of parsed?.audits || []) {
        if (item && typeof item === 'object') audits.push(item);
      }
      if (audits.length > MAX_AUDITS) audits.splice(0, audits.length - MAX_AUDITS);
      lastStamp = fileStamp();
    } catch { /* 台账损坏时按空表处理，不阻断退回通道 */ }
  };
  const refresh = () => {
    if (!file) return;
    const stamp = fileStamp();
    if (stamp && stamp !== lastStamp) load();
  };
  const flush = () => {
    if (!file) return;
    mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp-${process.pid}`;
    const payload = audits.length ? { records: [...records.values()], audits: audits.slice(-MAX_AUDITS) } : { records: [...records.values()] };
    writeFileSync(tmp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
    lastStamp = fileStamp();
  };
  load();
  return {
    get(key) { refresh(); return records.get(key) || null; },
    set(key, value) { refresh(); const record = { ...value, key }; records.set(key, record); flush(); return record; },
    listByOrigin(originId) { refresh(); return [...records.values()].filter(record => record.originId === originId); },
    listPending() { refresh(); return [...records.values()].filter(record => record.status === 'delegated' || record.status === 'event_accepted'); },
    listFailed() { refresh(); return [...records.values()].filter(record => record.status === 'failed' && record.failedAt); },
    recordAudit(entry) {
      if (!entry || typeof entry !== 'object') return null;
      refresh();
      const item = { ...entry };
      audits.push(item);
      if (audits.length > MAX_AUDITS) audits.splice(0, audits.length - MAX_AUDITS);
      flush();
      return item;
    },
    listAudits() { refresh(); return audits.map(item => ({ ...item })); },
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
  root = null, projectRoots = undefined, rulesFile = null, consoleDir = null, requireProject = undefined, onAudit = null,
  gateQualityRewrite = false, rewriteNotice = null,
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
  let project = null;
  let projectSource = null;
  let resolutionMeta = null;

  if (root) {
    resolutionMeta = resolveDelegateProject(root, card, { projectRoots, rulesFile, consoleDir, strict: requireProject });
    project = resolutionMeta.project;
    projectSource = resolutionMeta.projectSource;
  } else {
    const shouldResolve = typeof resolveProject === 'function' && (
      !card.project
      || card.project === '未识别'
      || requireProject === true
      || Boolean(card.run_id ?? card.runId ?? card.key)
      || (typeof card.project === 'string' && path.isAbsolute(card.project) && existsSync(card.project))
    );
    if (shouldResolve) {
      const resolved = await resolveProject(card);
      const cached = lastResolutionByCard.get(card) || null;
      if (resolved && typeof resolved === 'object' && 'project' in resolved) {
        resolutionMeta = resolved;
        project = resolved.project || null;
        projectSource = resolved.projectSource || (project ? 'run-cwd' : null);
      } else {
        resolutionMeta = cached;
        project = typeof resolved === 'string' && resolved ? resolved : null;
        projectSource = project
          ? (cached?.projectSource || (card.project && project === card.project ? 'card' : 'run-cwd'))
          : (cached?.controlPlaneMaintenance ? cached.projectSource : null);
      }
    } else if (card.project && card.project !== '未识别') {
      project = card.project;
      projectSource = 'card';
    }
  }

  const isControlPlaneMaintenance = Boolean(!project && resolutionMeta?.controlPlaneMaintenance === true);
  if (isControlPlaneMaintenance) {
    projectSource = resolutionMeta?.projectSource || 'control-plane-maintenance';
  }
  const strictProject = requireProject === true || (requireProject !== false && Boolean(resolutionMeta?.strict));
  if (!project && strictProject && !isControlPlaneMaintenance) {
    const reason = resolutionMeta?.reason || '无法确定已登记的合法项目工作区';
    writeDelegateAudit({
      root: root || resolutionMeta?.root || null,
      store,
      onAudit,
      entry: {
        at,
        action: 'delegate-blocked',
        code: 'PROJECT_UNRESOLVED',
        cardId: card.id,
        originId,
        revision,
        reason,
      },
    });
    throw new CardDelegateError(409, `项目无法确定，已拒绝退回调度：${reason}`, 'PROJECT_UNRESOLVED');
  }

  const quality = validateCardQuality(card);
  const effectiveReason = rewriteNotice || (gateQualityRewrite
    ? '【人工门禁卡质量退回重写】请补齐 ≥2 个真实决策选项并注明每项收益与代价'
    : DELEGATE_REASON);

  const event = isControlPlaneMaintenance
    ? {
      id: eventId,
      subject: delegateSubject(originId),
      type: 'sched.command',
      summary: `${gateQualityRewrite ? '【人工门禁卡质量退回重写】' : '控制面维护卡退回核查：'}${card.title || card.id}`,
      detail: JSON.stringify({
        kind: CONTROL_PLANE_DELEGATE_KIND,
        action: CONTROL_PLANE_DELEGATE_KIND,
        cardId: card.id,
        originId,
        revision,
        project: null,
        projectSource: 'control-plane-maintenance',
        projectLabel: resolutionMeta?.projectLabel || CONTROL_PLANE_PROJECT_LABEL,
        controlPlaneMaintenance: true,
        readOnlyMaintenance: true,
        title: card.title || '',
        text: card.text || '',
        options: Array.isArray(card.options) ? card.options : [],
        reason: effectiveReason,
        ...(gateQualityRewrite ? { gateQualityRewrite: true } : {}),
        quality,
        requestedAt: at,
      }),
    }
    : {
      id: eventId,
      subject: delegateSubject(originId),
      type: 'scheduling.message',
      summary: `${gateQualityRewrite ? '【人工门禁卡质量退回重写】' : '卡片退回调度：'}${card.title || card.id}`,
      detail: JSON.stringify({
        kind: 'card.delegate',
        cardId: card.id,
        originId,
        revision,
        project,
        projectSource,
        title: card.title || '',
        text: card.text || '',
        options: Array.isArray(card.options) ? card.options : [],
        reason: effectiveReason,
        ...(gateQualityRewrite ? { gateQualityRewrite: true } : {}),
        quality,
        requestedAt: at,
      }),
    };

  const recordBase = isControlPlaneMaintenance
    ? {
      ...base,
      controlPlaneMaintenance: true,
      projectSource: 'control-plane-maintenance',
      projectLabel: resolutionMeta?.projectLabel || CONTROL_PLANE_PROJECT_LABEL,
      ...(gateQualityRewrite ? { gateQualityRewrite: true } : {}),
    }
    : {
      ...base,
      ...(gateQualityRewrite ? { gateQualityRewrite: true } : {}),
    };

  store.set(eventId, { ...recordBase, status: 'pending', event });
  let result;
  try { result = await postEvent(event); }
  catch (error) {
    store.set(eventId, { ...recordBase, status: 'failed', error: error.message });
    throw error;
  }
  store.set(eventId, { ...recordBase, status: 'event_accepted', result });
  try { await resolveCard(card.id, DELEGATE_REASON); }
  catch (error) { throw new CardDelegateError(502, `调度事件已创建，但原卡结案失败：${error.message}；重试不会重复派发`, 'RESOLVE_FAILED'); }
  const record = store.set(eventId, { ...recordBase, status: 'delegated', result, closed: true });
  return { ...record, ...(result && typeof result === 'object' ? result : {}), ok: true, idempotent: false };
}

/**
 * 取消轮次的重派事件：复用原事件内容，换幂等键（:retryN），detail 写入重派原因供调度会话参考。
 * 存量待重派记录在重派时同样重算项目（纠正历史写错的控制台安装目录/未登记目录）；
 * 仍无合法项目则置 null 并写审计，由调用方拒绝重派（不空转）。没有原事件内容（旧记录）返回 null。
 */
export function buildDelegateRetryEvent(record, run, {
  resolveProject = null, now = () => new Date(), root = null, projectRoots = undefined, rulesFile = null, consoleDir = null, store = null, onAudit = null,
} = {}) {
  const original = record?.event;
  if (!original || typeof original.id !== 'string' || typeof original.detail !== 'string') return null;
  let detail;
  try { detail = JSON.parse(original.detail); } catch { return null; }
  const attempt = (Number(record.retries) || 0) + 1;
  const at = now().toISOString();

  if (root || typeof resolveProject === 'function') {
    const cardHint = {
      id: record.cardId,
      originId: record.originId,
      project: detail.project ?? null,
      cwd: detail.cwd ?? null,
      run_id: detail.runId ?? detail.run_id ?? null,
      key: detail.key ?? null,
    };
    let nextProject = null;
    let nextSource = null;
    let meta = null;
    if (root) {
      meta = resolveDelegateProject(root, cardHint, { projectRoots, rulesFile, consoleDir });
      nextProject = meta.project;
      nextSource = meta.projectSource;
    } else {
      const resolved = resolveProject(cardHint);
      const cached = lastResolutionByCard.get(cardHint) || null;
      if (resolved && typeof resolved === 'object' && 'project' in resolved) {
        meta = resolved;
        nextProject = resolved.project || null;
        nextSource = resolved.projectSource || (nextProject ? 'run-cwd' : null);
      } else {
        meta = cached;
        nextProject = typeof resolved === 'string' && resolved ? resolved : null;
        nextSource = nextProject ? (cached?.projectSource || 'run-cwd') : null;
      }
    }
    detail.project = nextProject;
    detail.projectSource = nextSource;
    if (!nextProject) {
      writeDelegateAudit({
        root: root || meta?.root || null,
        store,
        onAudit,
        entry: {
          at,
          action: 'retry-blocked',
          code: 'PROJECT_UNRESOLVED',
          cardId: record.cardId,
          originId: record.originId,
          attempt,
          reason: meta?.reason || '无法确定已登记的合法项目工作区',
        },
      });
    }
  }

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
