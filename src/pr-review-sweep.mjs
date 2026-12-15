// PR 审阅事件链的无模型巡检：登记（作者会话开 PR → 请求审阅）与回传（审阅结论 → 唤醒作者会话）。
// 与 session-closeout / dag-stall 同一套路：只读 Hub 状态与审计、事项持久化去重、任何一步失败只记错误下轮重试。
//
//   登记：读权限审计里成功的 `gh pr create`，用分支名查 PR 号，按会话项目投该项目的审阅事件（同一 PR 同一提交一次）。
//   回传：读 Hub 状态里「PR独立审阅 / PR返工」的已完成 run，取第一行结论与 subject=pr-<号>，
//         向作者会话发唤醒消息（经控制台 /api/scheduling-sessions/:id/messages），同一结论只发一次。
//   返工闭环：审阅结论是 CHANGES 且未满轮数时，投该项目的返工事件；返工完成（REWORK-DONE）时再投审阅事件。项目自带闭环的只转告。
//   自愈：跟踪中的 PR 卡住时无模型重派（2026-12-08 实证两个死锁：审阅中 head 前进，旧结论合并不了、新 head 无人审；
//         审阅通过但当时 CI 未跑完，审阅员收工后无人合并）。合并/关闭的 PR 标记 done 停止跟踪。
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import {
  buildReviewReport, buildReviewRequest, canonicalizeRepo, parsePrCreate, parseReviewVerdict, prNumberFromSubject, repoAliasesFor, repoFromRemote, resolvePrRoute, reviewRoundsExhausted, sameRepo,
} from './pr-review-chain.mjs';
import { parseHubReviewHolder } from './review-claim.mjs';

export const SWEEP_STATE_FILE = 'pr-review-chain-state.json';
export const CLAIM_RELEASE_AUDIT_FILE = 'pr-review-claim-releases.jsonl';
const AUDIT_FILE = 'permission-audit.jsonl';
const MAX_AUDIT_BYTES = 4 * 1024 * 1024; // 只读审计文件末尾这么多字节：巡检看最近的，不扫全量
const MAX_RELEASE_AUDIT_BYTES = 256 * 1024;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_PRIOR_SUMMARY_CHARS = 2000;
const LOOKBACK_MS = 6 * 60 * 60 * 1000; // 只处理最近 6 小时内开的 PR：上线时不追溯旧 PR
const STATE_LIMIT = 500;
const HEAL_GRACE_MS = 15 * 60 * 1000; // 同一 PR 两次自愈动作的最小间隔（投出的事件变成 run 需要时间）
const MERGE_GRACE_MS = 15 * 60 * 1000; // 审阅通过结论出来后，留给 CI 与审阅员合并的宽限
const MAX_MERGE_RETRIES = 3;
const TERMINAL_RUN_STATES = new Set(['done', 'completed', 'succeeded', 'cancelled', 'canceled', 'failed', 'nothing', 'error', 'timeout', 'refusal', 'refused']);
const runFinishedAt = run => Date.parse(run?.finished_at ?? run?.finishedAt ?? '') || null;
const runPrNumber = run => (run?.events || []).map(event => prNumberFromSubject(event?.subject)).find(Boolean) || null;
const matchesPrRule = (actual, base) => Boolean(base && (actual === base || ['light', 'standard', 'heavy'].some(tier => actual === `${base}·pr-tier-${tier}`)));
// 审阅轮次僵死自愈（#790，2026-12-09 PR #784 实证：claimed 50 分钟无输出、head 未变，巡检原逻辑不重派）。
// 阈值可用环境变量覆盖；连续重试后仍僵死则停止自动重试并唤醒作者会话。
const STUCK_REVIEW_MS = Number(process.env.PR_REVIEW_STUCK_MS) > 0 ? Number(process.env.PR_REVIEW_STUCK_MS) : 20 * 60_000;
const MAX_STUCK_REVIEW_RETRIES = 2;

const execFileAsync = promisify(execFile);
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

/** 读取自动释放占位的审计记录（按时间顺序返回最近 limit 条）。 */
export function readClaimReleaseAudit(root, limit = 50) {
  if (!root) return [];
  let raw;
  try { raw = readFileSync(path.join(root, CLAIM_RELEASE_AUDIT_FILE), 'utf8'); }
  catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows.slice(-limit);
}

function appendClaimReleaseAudit(root, record) {
  if (!root) return;
  const file = path.join(root, CLAIM_RELEASE_AUDIT_FILE);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    if (statSync(file).size > MAX_RELEASE_AUDIT_BYTES) {
      writeFileSync(file, readClaimReleaseAudit(root, 50).map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
    }
  } catch { /* 轮转失败不阻断巡检 */ }
}

/** 从 Hub run 字段或 worker/runs/<runId>-<attempt>/stdout-*.log 提取 console-acp 续接档案 UUID。 */
export function resolveRunContinuationId(root, run) {
  for (const direct of [run?.continuationId, run?.session]) {
    if (typeof direct === 'string' && UUID_RE.test(direct.trim())) return direct.trim();
  }
  const runId = run?.id;
  if (!root || runId == null) return null;
  const runsDir = path.join(root, 'worker', 'runs');
  const prefix = `${runId}-`;
  let attempts = [];
  try {
    attempts = readdirSync(runsDir)
      .filter(name => name.startsWith(prefix))
      .map(name => {
        const suffix = name.slice(prefix.length);
        return /^[1-9][0-9]*$/.test(suffix) ? { attempt: Number(suffix), dir: path.join(runsDir, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.attempt - a.attempt);
  } catch { return null; }
  for (const { dir } of attempts) {
    let logs = [];
    try { logs = readdirSync(dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort().reverse(); } catch { continue; }
    for (const file of logs) {
      let lines = [];
      try { lines = readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).reverse(); } catch { continue; }
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed?.session === 'string' && UUID_RE.test(parsed.session)) return parsed.session;
        } catch { /* ignore non-JSON line */ }
      }
    }
  }
  return null;
}

function buildPriorReviewClue(root, run, { round = 1, headSha = null, verdict = 'changes' } = {}) {
  if (!run) return null;
  const continuationId = resolveRunContinuationId(root, run);
  const rawSummary = String(run.summary ?? '').trim();
  const summary = rawSummary.length > MAX_PRIOR_SUMMARY_CHARS ? `${rawSummary.slice(0, MAX_PRIOR_SUMMARY_CHARS - 1)}…` : rawSummary;
  return {
    runId: run.id,
    round: Number(round) || 1,
    headSha: headSha || null,
    verdict,
    summary,
    ...(continuationId ? { continuationId } : {}),
  };
}

/** 读审计文件末尾 MAX_AUDIT_BYTES，丢掉可能被截断的第一行，逐行解析。读不到返回空数组。 */
export function readRecentAudit(file, { maxBytes = MAX_AUDIT_BYTES } = {}) {
  try {
    if (!existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    const tail = text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
    const lines = tail.split('\n');
    if (text.length > maxBytes) lines.shift();
    return lines.flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; } });
  } catch { return []; }
}

/**
 * 从审计记录里挑出「普通会话成功创建 PR」。审计里记的是命令（放行即视为执行），
 * 用 head 分支名去查 PR 号；缺 --head 的取不到分支，跳过（宁可漏，不错投）。
 */
export function findCreatedPrs(audit, { now = Date.now(), lookbackMs = LOOKBACK_MS } = {}) {
  const found = [];
  for (const entry of audit) {
    if (entry?.kind !== 'normal' || entry.decision !== 'allowed' || entry.toolKind !== 'execute') continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at) || now - at > lookbackMs) continue;
    const parsed = parsePrCreate(entry.command);
    if (!parsed) continue; // 缺 --head（或被审计截断）时 head 为 null，由巡检回退到会话当前分支
    found.push({ entryKey: `${entry.session}:${entry.toolCallId ?? entry.at}`, session: entry.session, project: entry.project ?? null, at: entry.at, head: parsed.head, repo: parsed.repo, base: parsed.base });
  }
  return found;
}

/** 最近一条 PR 描述里标了「无需独立审阅」的不投（例如只改台账的补登 PR 已由作者按纪律自行处理时可显式声明）。 */
export function skipReview(pr) {
  return /^\[skip-review\]/i.test(String(pr?.title ?? ''));
}

/** 可被「PR独立审阅」链接管的 PR：真实存在、开放、非草稿、没标 [skip-review]。
 *  与 skipReview 同一口径，判定集中在这里，登记入口与巡检不必各写一份。 */
export function reviewablePr(pr) {
  const number = Number(pr?.number);
  if (!Number.isSafeInteger(number) || number <= 0) return { ok: false, reason: '没查到这个 PR' };
  if (String(pr?.state ?? '').toUpperCase() !== 'OPEN') return { ok: false, reason: `PR 已是 ${pr?.state ?? '未知状态'}，无需审阅` };
  if (pr?.isDraft) return { ok: false, reason: '草稿 PR 不投递' };
  if (skipReview(pr)) return { ok: false, reason: '标题标了 [skip-review]，跳过' };
  return { ok: true, number };
}

/**
 * 后台/调度会话登记自己开的 PR 走审阅链（2026-12-04）：自动登记只读控制台权限审计里的
 * 「普通会话 gh pr create」，调度会话 worker 里开的 PR 不在其中，曾出现 PR 开了一小时没人审
 * （#652、#664 均为人工补登记）。这里提供同一个动作的最小可复用实现：
 * 按项目找审阅路由（远端须是该仓库）→ 查 PR 是否可登记 → 投该项目审阅规则的事件（按 PR+head 幂等）。
 * lookupPr({ repo, pr }) → { number, state, title, isDraft, headRefName, headSha }；postEvent(event) 投 Hub。
 * 不写巡检状态文件：审阅结论仍由开 PR 的会话自己看（它本来就在跟这条 PR），避免两个写者改同一份状态。
 */
const REPO_NOT_FOUND_RE = /Could not resolve to a Repository|repository.*not found|HTTP 404/i;
async function lookupWithRepoAliases(lookupPr, params) {
  const rawRepo = params?.repo ? String(params.repo).trim() : '';
  if (!rawRepo) return lookupPr(params);
  const candidates = [];
  for (const cand of [rawRepo, ...repoAliasesFor(rawRepo)]) {
    if (cand && !candidates.some(item => item.toLowerCase() === cand.toLowerCase())) candidates.push(cand);
  }
  let lastError;
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const found = await lookupPr({ ...params, repo: candidates[i] });
      return found && typeof found === 'object' && !found.repo ? { ...found, repo: candidates[i] } : found;
    } catch (error) {
      lastError = error;
      const msg = String(error?.stderr || error?.message || error || '');
      if (i + 1 < candidates.length && REPO_NOT_FOUND_RE.test(msg)) continue;
      throw error;
    }
  }
  throw lastError;
}

export async function registerPrForReview({ repo, pr, round = 1, session = null, project = null, rules = [], repoOf = gitRepoOf, lookupPr, postEvent } = {}) {
  if (typeof lookupPr !== 'function' || typeof postEvent !== 'function') throw new Error('登记待审阅需要注入 lookupPr 与 postEvent');
  const route = await prRouteFor({ repo, project, rules, repoOf });
  if (!route.ok) return { registered: false, reason: route.reason };
  let found = null;
  try { found = await lookupWithRepoAliases(lookupPr, { repo, pr: Number(pr) }); }
  catch (error) { return { registered: false, reason: `查 PR 失败：${error.message}` }; }
  const verdict = reviewablePr(found);
  if (!verdict.ok) return { registered: false, reason: verdict.reason };
  const actualRepo = String(found?.repo || repo || '').trim();
  const event = buildReviewRequest({ repo: actualRepo, pr: verdict.number, branch: found.headRefName ?? null, headSha: found.headSha ?? '', session, project, round,
    type: route.route.reviewType, subject: route.route.subject(verdict.number) });
  const res = await postEvent(event);
  return { registered: true, repo: actualRepo, number: verdict.number, branch: found.headRefName ?? null, event: event.id, rule: route.route.reviewRule, duplicate: Boolean(res?.duplicate) };
}

/** 在巡检跟踪表里查找同一仓库（含新旧等价别名与大小写变体）同一分支的既有状态键，保持更名瞬间状态连续。 */
export function findTrackedPrKey(prs, repo, branch) {
  if (!prs || typeof prs !== 'object' || !branch) return null;
  const canonical = canonicalizeRepo(repo);
  if (canonical) {
    for (const alias of repoAliasesFor(canonical)) {
      if (`${alias}#${branch}` in prs) return `${alias}#${branch}`;
    }
  } else if (`#${branch}` in prs) {
    return `#${branch}`;
  }
  for (const [key, item] of Object.entries(prs)) {
    const sep = key.indexOf('#');
    if (sep < 0 || key.slice(sep + 1) !== branch) continue;
    const keyRepo = key.slice(0, sep);
    if (canonical ? (sameRepo(keyRepo, canonical) || sameRepo(item?.repo, canonical)) : !keyRepo) return key;
  }
  return null;
}

/**
 * CLI 登记成功后把 PR 写进巡检跟踪表（与巡检自登记的条目同形）。
 * 不写的话，审阅出 CHANGES 时巡检回传循环认不出这条 run（「不是本巡检登记的 PR，不插手」），
 * 返工永远不会被串上——2026-12-07 PR #701 实证：round 1 CHANGES 后卡死一夜。
 */
export function recordRegisteredPr(root, { repo, pr, branch, session = null, project = null, round = 1, at = Date.now() } = {}) {
  if (!root || !branch || !Number.isSafeInteger(Number(pr))) return false;
  const stateFile = path.join(root, SWEEP_STATE_FILE);
  const state = readJson(stateFile, { prs: {}, reported: {} });
  state.prs ||= {};
  const rawRepo = String(repo || '').trim();
  const existingKey = findTrackedPrKey(state.prs, rawRepo, branch);
  if (existingKey && state.prs[existingKey]?.number === Number(pr)) return true; // 幂等：同分支（含新旧等价仓库名）同 PR 重复登记不改动
  const key = existingKey || `${rawRepo}#${branch}`;
  state.prs[key] = { number: Number(pr), repo: rawRepo || null, session, project, branch, round, at };
  writeJsonAtomic(stateFile, state);
  return true;
}

/** 巡检落盘前合并运行期间外部（登记 CLI）写入的条目，避免整文件覆写把别人的登记抹掉。 */
export function mergeExternalTables(state, onDisk) {
  if (!onDisk || typeof onDisk !== 'object') return state;
  for (const table of ['prs', 'reported']) {
    state[table] ||= {};
    for (const [key, value] of Object.entries(onDisk[table] || {})) if (!(key in state[table])) state[table][key] = value;
  }
  return state;
}

/** 项目目录 git remote origin → owner/name；读不到返回 null。 */
export async function gitRepoOf(project) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'remote', 'get-url', 'origin'], { timeout: 10000 });
  return repoFromRemote(stdout);
}

/**
 * PR → 所在项目的审阅路由（会话自动登记、登记 CLI、巡检同一口径）：
 * 项目远端必须就是 PR 仓库（防拿错仓库审阅），且项目已接入审阅规则。
 */
export async function prRouteFor({ repo, project, rules, repoOf = gitRepoOf, rootOf = gitMainCheckout }) {
  if (!repo) return { ok: false, reason: '缺少 PR 仓库' };
  let projectRepo = null;
  try { projectRepo = await repoOf(project); } catch { projectRepo = null; }
  if (!sameRepo(projectRepo, repo)) return { ok: false, reason: `项目 ${project || '?'} 的远端（${projectRepo || '未知'}）不是 ${repo}，不登记（防拿错仓库审阅）` };
  // 在项目的 worktree 里开的 PR：规则按主 checkout 登记，回退到主 checkout 再找
  let route = resolvePrRoute(rules, project);
  if (!route) { let root = null; try { root = await rootOf(project); } catch { root = null; } if (root) route = resolvePrRoute(rules, root); }
  if (!route) return { ok: false, reason: `项目 ${project} 尚未接入审阅规则（在管理后台保存一次平台配置即可接入）` };
  return { ok: true, route };
}

/** worktree → 主 checkout 目录（git common dir 的上一级）；读不到返回 null。 */
export async function gitMainCheckout(project) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10000 });
  const common = stdout.trim();
  return common && path.basename(common) === '.git' ? path.dirname(common) : null;
}

/**
 * 巡检依赖全部可注入：
 * - readAudit()：审计记录；
 * - lookupPr({ repo, head, project })：按分支查 open PR，返回 { number, title, headSha, repo } 或 null；
 * - readRules()：中台规则（按 PR 所在项目找该项目的审阅/返工规则）；
 * - repoOf(project)：项目目录 git remote origin 的 owner/name；与 PR 仓库不一致不登记（防拿错仓库审阅）；
 * - postEvent(event)：向 Hub 投事件；
 * - readRuns()：Hub 状态里的 runs；
 * - wake(sessionId, text)：唤醒作者会话。
 */
export function createPrReviewSweeper({
  root, readAudit, lookupPr, resolveBranch = async () => null, readRules, repoOf = gitRepoOf, rootOf = gitMainCheckout, postEvent, readRuns, wake, now = () => Date.now(), log = console.log,
  // 僵死审阅轮次自愈（#790）与终态真实持有者即时释放（#938）：取消卡住的 run、查询并按真实 holder 释放占位。
  cancelRun = null, releaseClaim = null, inspectClaim = null, findRun = null,
} = {}) {
  if (!root) throw new Error('PR 审阅巡检需要运行目录');
  const stateFile = path.join(root, SWEEP_STATE_FILE);

  async function sweep() {
    const result = { requested: [], reported: [], reworked: [], healed: [], releasedClaims: [], errors: [] };
    const cancelledRunIds = new Set();
    const state = readJson(stateFile, { prs: {}, reported: {} });
    state.prs ||= {}; state.reported ||= {}; state.resolved ||= {}; state.unrouted ||= {};
    const at = now();
    try {
      const rules = (await readRules()) || [];
      const trackedRoutes = new Map();
      const routeForItem = async item => {
        if (trackedRoutes.has(item)) return trackedRoutes.get(item);
        let route = resolvePrRoute(rules, item.project);
        if (!route && item.repo) route = (await prRouteFor({ repo: item.repo, project: item.project, rules, repoOf, rootOf })).route || null;
        trackedRoutes.set(item, route);
        return route;
      };
      // 1. 登记：作者会话开了 PR → 请求审阅。
      for (const created of findCreatedPrs(await readAudit(), { now: at })) {
        if (!created.head) {
          // 缺 --head：只在第一次见到这条审计时解析一次并钉住结果（含「跳过」），
          // 之后分支再切换也不会把同一条命令误认成别的 PR。
          if (!(created.entryKey in state.resolved)) {
            let branch = null;
            try { branch = await resolveBranch({ project: created.project }); } catch { branch = null; }
            state.resolved[created.entryKey] = branch && !['main', 'master'].includes(branch) ? branch : '';
          }
          created.head = state.resolved[created.entryKey];
          if (!created.head) continue;
        }
        const existingBeforeLookup = findTrackedPrKey(state.prs, created.repo, created.head);
        if (existingBeforeLookup && state.prs[existingBeforeLookup]?.number) continue;
        let pr;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: created.repo, head: created.head, project: created.project }); }
        catch (error) { result.errors.push(`${created.session}：查 PR 失败：${error.message}`); continue; }
        if (!pr?.number || skipReview(pr)) continue;
        const repo = pr.repo || created.repo;
        const existingKey = findTrackedPrKey(state.prs, repo, created.head);
        if (existingKey && state.prs[existingKey]?.number) continue;
        const key = `${created.repo || ''}#${created.head}`;
        // 按 PR 所在项目路由：项目远端必须就是 PR 仓库，且项目已有审阅规则
        const routed = await prRouteFor({ repo, project: created.project, rules, repoOf, rootOf });
        if (!routed.ok) {
          if (!state.unrouted[key]) { state.unrouted[key] = at; log(`[pr-review-chain] 未登记 ${repo || '?'} PR #${pr.number}：${routed.reason}`); }
          continue;
        }
        const { route } = routed;
        try {
          await postEvent(buildReviewRequest({ repo, pr: pr.number, branch: created.head, headSha: pr.headSha, session: created.session, project: created.project, round: 1, type: route.reviewType, subject: route.subject(pr.number) }));
        } catch (error) { result.errors.push(`${repo} PR #${pr.number}：投审阅请求失败：${error.message}`); continue; }
        state.prs[key] = { number: pr.number, repo, session: created.session, project: created.project, branch: created.head, round: 1, at, reviewHead: pr.headSha || null };
        result.requested.push(pr.number);
        log(`[pr-review-chain] 已登记审阅：${repo} PR #${pr.number}（会话 ${String(created.session).slice(0, 8)}，规则 ${route.reviewRule}）`);
      }

      // 2. 回传：审阅/返工 run 完成 → 唤醒作者会话；CHANGES 串返工，REWORK-DONE 串复审。
      // 不同仓库的 PR 号会重复：按「规则所属项目的仓库 + PR 号」对应登记项，不按号码单独对应。
      const tracked = new Map();
      for (const item of Object.values(state.prs)) {
        if (!item?.number) continue;
        const route = await routeForItem(item);
        if (!route) continue;
        for (const name of [route.reviewRule, route.reworkRule].filter(Boolean)) for (const suffix of ['', '·pr-tier-light', '·pr-tier-standard', '·pr-tier-heavy']) tracked.set(`${name}${suffix}#${item.number}`, { item, route, review: name === route.reviewRule });
      }
      const runs = (await readRuns()) || [];
      for (const run of runs) {
        if (run?.state !== 'done') continue;
        if (String(run.agent || '').startsWith('pr-dispatch-router-') || String(run.summary || '').startsWith('PR 分档路由已投递 ')) continue;
        const number = (run.events || []).map(event => prNumberFromSubject(event?.subject)).find(Boolean);
        const hit = number ? tracked.get(`${run.rule}#${number}`) : null;
        if (!hit) continue; // 不是本巡检登记的 PR（人工或其他会话触发），不插手
        const { item, route, review } = hit;
        const reportKey = `run-${run.id}`;
        if (state.reported[reportKey]) continue;
        const verdict = parseReviewVerdict(run.summary);
        const round = Number(item.round) || 1;
        const subject = route.subject(number);
        try {
          // 项目自带闭环（审阅规则自己发返工）时只转告结论；轮次按审阅结论计数
          if (review && ['changes', 'clean', 'needs-owner'].includes(verdict.kind)) {
            item.priorReview = buildPriorReviewClue(root, run, { round, headSha: item.reviewHead || null, verdict: verdict.kind });
          }
          if (!route.selfLoop && review && verdict.kind === 'changes' && route.reworkType && !reviewRoundsExhausted(round)) {
            const canonicalItemRepo = canonicalizeRepo(item.repo) || item.repo;
            await postEvent({ id: `console:pr-rework:${String(canonicalItemRepo).replace(/[^A-Za-z0-9._-]/g, '_')}:${number}:${run.id}`, type: route.reworkType, subject, summary: `PR #${number} 返工（第 ${round} 轮审阅有 P0–P2）`,
              detail: JSON.stringify({ pr: number, branch: item.branch, repo: item.repo, round, reviewRun: run.id }) });
            result.reworked.push(number);
          } else if (!route.selfLoop && !review && verdict.kind === 'rework-done') {
            const nextRound = round + 1;
            let priorReview = item.priorReview || null;
            if (!priorReview || Number(priorReview.round) !== round) {
              const prevReviewRun = [...runs]
                .filter(r => matchesPrRule(r?.rule, route.reviewRule) && r?.state === 'done' && runPrNumber(r) === number && parseReviewVerdict(r.summary).kind === 'changes')
                .sort((a, b) => (runFinishedAt(b) || Number(b.id) || 0) - (runFinishedAt(a) || Number(a.id) || 0))[0];
              if (prevReviewRun) priorReview = buildPriorReviewClue(root, prevReviewRun, { round, headSha: item.reviewHead || null, verdict: 'changes' });
              if (priorReview) item.priorReview = priorReview;
            }
            await postEvent(buildReviewRequest({
              repo: item.repo, pr: number, branch: item.branch, headSha: `rework-${run.id}`, session: item.session, project: item.project, round: nextRound,
              type: route.reviewType, subject, ...(nextRound >= 2 && priorReview ? { priorReview } : {}),
            }));
            item.round = nextRound; // 投成功后才推进轮次，失败重试不会多算
            // 返工后真实 head 已变：钉新基线，之后的 head 前进才能被自愈识别（查不到就置空，下轮自愈先补基线）
            try { item.reviewHead = (await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }))?.headSha || null; }
            catch { item.reviewHead = null; }
            result.reworked.push(number);
          }
          const text = review
            ? buildReviewReport({ verdict: reviewRoundsExhausted(round) && verdict.kind === 'changes' ? { ...verdict, kind: 'blocked' } : verdict, pr: number, round })
            : (verdict.kind === 'blocked' ? buildReviewReport({ verdict, pr: number, round }) : null);
          if (text && item.session) { await wake(item.session, item.repo ? text.replace(`PR #${number}`, `${item.repo} PR #${number}`) : text); result.reported.push(number); }
          if (route.selfLoop && review) item.round = round + 1;
          if (review && verdict.kind === 'merged') item.done = true; // 已合并：停止跟踪与自愈
          state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind };
        } catch (error) { result.errors.push(`${item.repo} PR #${number}：回传失败：${error.message}`); }
      }

      // 从 PR 当前有效占位解析真实 holder（hub-pr-review-<runId>-<attempt>），仅当对应 Hub run 已终态或刚被僵死取消时精确释放并留审计。
      const reconcileTerminalClaims = async (item, { trigger = 'terminal-run' } = {}) => {
        if (!inspectClaim || !releaseClaim || !item?.number || item.done) return;
        let claimState;
        try { claimState = await inspectClaim({ repo: item.repo, pr: item.number }); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：查占位状态失败：${error.message}`); return; }
        if (claimState?.state && String(claimState.state).toUpperCase() !== 'OPEN') { item.done = true; return; }
        const candidates = Array.isArray(claimState?.live) && claimState.live.length
          ? claimState.live
          : (claimState?.active ? [claimState.active] : []);
        for (const entry of candidates) {
          const holder = entry?.holder;
          if (!holder) continue;
          const parsed = parseHubReviewHolder(holder);
          if (parsed) {
            const isStuckCancelled = cancelledRunIds.has(parsed.runId);
            let holderRun = runs.find(r => String(r?.id) === parsed.runId) || null;
            if (!isStuckCancelled && !holderRun && typeof findRun === 'function') {
              try { holderRun = (await findRun(parsed.runId)) || null; } catch { holderRun = null; }
            }
            const rawState = isStuckCancelled ? 'cancelled' : String(holderRun?.state ?? '').toLowerCase();
            const isSupersededAttempt = !isStuckCancelled && Boolean(holderRun)
              && Number(holderRun?.attempt ?? holderRun?.attempts ?? 0) > parsed.attempt;
            const isTerminalRun = isStuckCancelled
              || (Boolean(holderRun) && (Boolean(runFinishedAt(holderRun)) || TERMINAL_RUN_STATES.has(rawState)));
            if (!isTerminalRun && !isSupersededAttempt) continue; // 运行中 run 照旧保护
            try {
              const rel = await releaseClaim({ repo: item.repo, pr: item.number, holder });
              if (rel?.ok !== false) {
                const record = {
                  at: new Date(at).toISOString(),
                  repo: item.repo || null,
                  pr: item.number,
                  holder,
                  runId: parsed.runId,
                  attempt: parsed.attempt,
                  runState: isStuckCancelled ? 'stuck-cancelled' : (isSupersededAttempt && !isTerminalRun ? 'attempt-superseded' : String(holderRun.state)),
                  trigger: isStuckCancelled ? 'stuck-cancel' : trigger,
                };
                appendClaimReleaseAudit(root, record);
                result.releasedClaims.push(record);
                log(`[pr-review-chain] 自动释放终态占位：${item.repo || '?'} PR #${item.number} holder=${holder}（run ${parsed.runId} ${record.runState}）`);
              }
            } catch (error) {
              result.errors.push(`${item.repo} PR #${item.number}：释放终态占位 ${holder} 失败：${error.message}`);
            }
          } else if (trigger === 'stuck-cancel' && holder === `hub-pr-review-${item.number}`) {
            try {
              const rel = await releaseClaim({ repo: item.repo, pr: item.number, holder });
              if (rel?.ok !== false) {
                const record = {
                  at: new Date(at).toISOString(),
                  repo: item.repo || null,
                  pr: item.number,
                  holder,
                  runId: null,
                  attempt: null,
                  runState: 'stuck-cancelled',
                  trigger: 'stuck-cancel',
                };
                appendClaimReleaseAudit(root, record);
                result.releasedClaims.push(record);
              }
            } catch (error) {
              result.errors.push(`${item.repo} PR #${item.number}：释放旧式僵死占位失败：${error.message}`);
            }
          }
        }
      };

      // 3. 终态占位即时释放 & 自愈：跟踪中的 PR 卡住时无模型重派。两类死锁（2026-12-08 实证 #734/#742）：
      //    a) 审阅期间作者又推了提交——旧 head 的结论被「审后有新提交」拒合，新 head 无人审；
      //    b) 审阅通过但当时 CI 未跑完——审阅员收工，之后无人合并。
      //    合并/关闭的 PR 标 done 停止跟踪；真实 holder 已进入终态的残留占位不受自愈宽限期限制、立即释放。
      for (const item of Object.values(state.prs)) {
        if (!item?.number || item.done) continue;
        const route = await routeForItem(item);
        const withinHealGrace = Boolean(item.lastHealAt && at - item.lastHealAt < HEAL_GRACE_MS);
        const inflight = route
          ? runs.filter(run => (matchesPrRule(run.rule, route.reviewRule) || matchesPrRule(run.rule, route.reworkRule))
            && !TERMINAL_RUN_STATES.has(String(run.state ?? '').toLowerCase()) && runPrNumber(run) === item.number)
          : [];
        // 僵死审阅自愈（#790）：审阅 run 接了单超阈值仍无终态 → 取消、按真实 holder 释放占位、按同 head 重投（事件 ID 加后缀绕开去重）。
        const stuck = (!item.stuck && route && !withinHealGrace)
          ? inflight.find(run => matchesPrRule(run.rule, route.reviewRule) && Date.parse(run.createdAt || run.created_at || '') && at - Date.parse(run.createdAt || run.created_at) >= STUCK_REVIEW_MS)
          : null;
        if (stuck) {
          const retries = Number(item.stuckRetry?.count) || 0;
          if (!cancelRun || !releaseClaim) {
            result.errors.push(`${item.repo} PR #${item.number}：审阅 run ${stuck.id} 疑似僵死，但自愈依赖未注入`);
            await reconcileTerminalClaims(item);
            continue;
          }
          if (retries >= MAX_STUCK_REVIEW_RETRIES) {
            item.stuck = true;
            await reconcileTerminalClaims(item);
            if (item.session) {
              try { await wake(item.session, `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 的审阅会话连续 ${retries} 次僵死（接单 ${Math.round((at - Date.parse(stuck.createdAt || stuck.created_at)) / 60000)} 分钟无结论），已停止自动重试，请人工查看。`); }
              catch (error) { result.errors.push(`${item.repo} PR #${item.number}：僵死升级唤醒失败：${error.message}`); }
            }
            log(`[pr-review-chain] 审阅连续 ${retries} 次僵死：${item.repo} PR #${item.number} 停止自动重试，已升级作者会话`);
            continue;
          }
          try { await cancelRun(stuck.id); cancelledRunIds.add(String(stuck.id)); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：取消僵死审阅 run ${stuck.id} 失败：${error.message}`); continue; }
          if (inspectClaim) {
            await reconcileTerminalClaims(item, { trigger: 'stuck-cancel' });
          } else {
            try { await releaseClaim({ repo: item.repo, pr: item.number, holder: `hub-pr-review-${item.number}` }); }
            catch (error) { result.errors.push(`${item.repo} PR #${item.number}：释放僵死占位失败（继续重投，审阅会先试占位）：${error.message}`); }
          }
          let prHead = null;
          try { prHead = (await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }))?.headSha || null; } catch { prHead = null; }
          const roundNum = Number(item.round) || 1;
          const event = buildReviewRequest({
            repo: item.repo, pr: item.number, branch: item.branch, headSha: prHead || undefined, session: item.session, project: item.project,
            round: roundNum, type: route.reviewType, subject: route.subject(item.number),
            ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
          });
          event.id = `${event.id}:stuck-retry-${retries + 1}`;
          event.summary = `PR #${item.number} 审阅僵死已重投（第 ${retries + 1} 次）`;
          try { await postEvent(event); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：僵死重投失败：${error.message}`); continue; }
          item.stuckRetry = { count: retries + 1, at }; item.lastHealAt = at;
          result.healed.push(item.number);
          log(`[pr-review-chain] 审阅僵死自愈：${item.repo} PR #${item.number} 取消 run ${stuck.id}，按同 head 重投（第 ${retries + 1} 次）`);
          continue;
        }
        await reconcileTerminalClaims(item);
        if (item.done || item.stuck || !route || withinHealGrace) continue;
        const busy = inflight.length > 0;
        if (busy) continue;
        let pr = null;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：自愈查 PR 失败：${error.message}`); continue; }
        if (!pr?.number) { item.done = true; continue; } // gh 只查 open：查不到 = 已合并或关闭
        const head = pr.headSha || null;
        if (head && item.reviewHead && head !== item.reviewHead) {
          // 死锁 a：head 前进。事件 ID 按 head 幂等，同一 head 不会重复派。
          const roundNum = Number(item.round) || 1;
          try {
            await postEvent(buildReviewRequest({
              repo: item.repo, pr: item.number, branch: item.branch, headSha: head, session: item.session, project: item.project,
              round: roundNum, type: route.reviewType, subject: route.subject(item.number),
              ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
            }));
          } catch (error) { result.errors.push(`${item.repo} PR #${item.number}：新提交重派审阅失败：${error.message}`); continue; }
          item.reviewHead = head; item.lastHealAt = at; item.reheadAt = at;
          result.healed.push(item.number);
          log(`[pr-review-chain] head 前进自愈：${item.repo} PR #${item.number} 对新提交 ${String(head).slice(0, 8)} 重派审阅`);
          continue;
        }
        // 老条目/返工后基线未知：先钉住当前 head，之后的变动才能被识别（本轮不动作）。
        if (head && !item.reviewHead) { item.reviewHead = head; continue; }
        // 死锁 b：最新审阅结论 CLEAN 但过了宽限仍 open。
        const latestReview = runs.filter(run => matchesPrRule(run.rule, route.reviewRule) && run.state === 'done' && runPrNumber(run) === item.number)
          .sort((a, b) => (runFinishedAt(b) || 0) - (runFinishedAt(a) || 0))[0];
        if (!latestReview || parseReviewVerdict(latestReview.summary).kind !== 'clean') continue;
        const finishedAt = runFinishedAt(latestReview);
        // 结论先于最近一次 head 前进重派 → 它审的是旧 head，不能作为「当前 head 审过未合并」的依据
        if (item.reheadAt && finishedAt && finishedAt <= item.reheadAt) continue;
        if (!finishedAt || at - finishedAt < MERGE_GRACE_MS) continue;
        const retries = Number(item.mergeRetry?.count) || 0;
        if (retries >= MAX_MERGE_RETRIES) {
          item.stuck = true;
          if (item.session) {
            try { await wake(item.session, `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 审阅通过但合并重试 ${retries} 次仍未完成，已停止自动重试，请人工查看（常见原因：CI 持续失败或审阅占位冲突）。`); }
            catch (error) { result.errors.push(`${item.repo} PR #${item.number}：卡住升级唤醒失败：${error.message}`); }
          }
          log(`[pr-review-chain] 合并重试 ${retries} 次仍未完成：${item.repo} PR #${item.number} 停止自动重试，已升级作者会话`);
          continue;
        }
        const event = buildReviewRequest({ repo: item.repo, pr: item.number, branch: item.branch, headSha: head || `merge-retry-${retries + 1}`, session: item.session, project: item.project, round: Number(item.round) || 1, type: route.reviewType, subject: route.subject(item.number) });
        event.id = `${event.id}:merge-retry-${retries + 1}`; // 同 head 的原始 ID 已被 Hub 去重，重试要换新 ID
        event.summary = `PR #${item.number} 审阅通过未合并，重派合并（第 ${retries + 1} 次）`;
        try { await postEvent(event); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：合并重试投递失败：${error.message}`); continue; }
        item.mergeRetry = { count: retries + 1, at }; item.lastHealAt = at;
        result.healed.push(item.number);
        log(`[pr-review-chain] 合并未完成自愈：${item.repo} PR #${item.number} 重派合并审阅（第 ${retries + 1} 次）`);
      }
    } catch (error) {
      result.errors.push(`巡检失败：${error.message}`);
    }
    // 巡检跑的这一小会儿里，登记 CLI 可能已把新 PR 写进状态文件；落盘前并回来，不整文件覆写抹掉。
    try { mergeExternalTables(state, readJson(stateFile, null)); } catch { /* 读不到就按内存态落盘 */ }
    // 状态只保留最近的条目，防止无界增长。
    for (const table of ['prs', 'reported', 'resolved', 'unrouted']) {
      const keys = Object.keys(state[table]);
      if (keys.length > STATE_LIMIT) for (const key of keys.slice(0, keys.length - STATE_LIMIT)) delete state[table][key];
    }
    try { writeJsonAtomic(stateFile, state); } catch (error) { result.errors.push(`状态落盘失败：${error.message}`); }
    if (result.errors.length) log(`[pr-review-chain] 部分失败（下轮重试）：${result.errors.join('；')}`);
    return result;
  }

  return { sweep };
}
