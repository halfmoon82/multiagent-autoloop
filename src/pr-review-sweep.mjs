// PR 审阅事件链的无模型巡检：登记（作者会话开 PR → 请求审阅）与回传（审阅结论 → 唤醒作者会话）。
// 与 session-closeout / dag-stall 同一套路：只读 Hub 状态与审计、事项持久化去重、任何一步失败只记错误下轮重试。
//
//   登记：读权限审计里成功的 `gh pr create`，用分支名查 PR 号，按会话项目投该项目的审阅事件（同一 PR 同一提交一次）。
//   回传：读 Hub 状态里「PR独立审阅 / PR返工」的已完成 run，取第一行结论与 subject=pr-<号>，
//         向作者会话发唤醒消息（经控制台 /api/scheduling-sessions/:id/messages），同一结论只发一次。
//   返工闭环：审阅结论是 CHANGES 且未满轮数时，投该项目的返工事件；返工完成（REWORK-DONE）时再投审阅事件。项目自带闭环的只转告。
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import {
  buildReviewReport, buildReviewRequest, parsePrCreate, parseReviewVerdict, prNumberFromSubject, repoFromRemote, resolvePrRoute, reviewRoundsExhausted,
} from './pr-review-chain.mjs';

export const SWEEP_STATE_FILE = 'pr-review-chain-state.json';
const AUDIT_FILE = 'permission-audit.jsonl';
const MAX_AUDIT_BYTES = 4 * 1024 * 1024; // 只读审计文件末尾这么多字节：巡检看最近的，不扫全量
const LOOKBACK_MS = 6 * 60 * 60 * 1000; // 只处理最近 6 小时内开的 PR：上线时不追溯旧 PR
const STATE_LIMIT = 500;

const execFileAsync = promisify(execFile);
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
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
export async function registerPrForReview({ repo, pr, round = 1, session = null, project = null, rules = [], repoOf = gitRepoOf, lookupPr, postEvent } = {}) {
  if (typeof lookupPr !== 'function' || typeof postEvent !== 'function') throw new Error('登记待审阅需要注入 lookupPr 与 postEvent');
  const route = await prRouteFor({ repo, project, rules, repoOf });
  if (!route.ok) return { registered: false, reason: route.reason };
  let found = null;
  try { found = await lookupPr({ repo, pr: Number(pr) }); }
  catch (error) { return { registered: false, reason: `查 PR 失败：${error.message}` }; }
  const verdict = reviewablePr(found);
  if (!verdict.ok) return { registered: false, reason: verdict.reason };
  const event = buildReviewRequest({ repo, pr: verdict.number, branch: found.headRefName ?? null, headSha: found.headSha ?? '', session, project, round,
    type: route.route.reviewType, subject: route.route.subject(verdict.number) });
  const res = await postEvent(event);
  return { registered: true, number: verdict.number, branch: found.headRefName ?? null, event: event.id, rule: route.route.reviewRule, duplicate: Boolean(res?.duplicate) };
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
  const key = `${repo || ''}#${branch}`;
  if (state.prs[key]?.number === Number(pr)) return true; // 幂等：同分支同 PR 重复登记不改动
  state.prs[key] = { number: Number(pr), repo, session, project, branch, round, at };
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
  if (projectRepo !== repo) return { ok: false, reason: `项目 ${project || '?'} 的远端（${projectRepo || '未知'}）不是 ${repo}，不登记（防拿错仓库审阅）` };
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
  root, readAudit, lookupPr, resolveBranch = async () => null, readRules, repoOf = gitRepoOf, postEvent, readRuns, wake, now = () => Date.now(), log = console.log,
} = {}) {
  if (!root) throw new Error('PR 审阅巡检需要运行目录');
  const stateFile = path.join(root, SWEEP_STATE_FILE);

  async function sweep() {
    const result = { requested: [], reported: [], reworked: [], errors: [] };
    const state = readJson(stateFile, { prs: {}, reported: {} });
    state.prs ||= {}; state.reported ||= {}; state.resolved ||= {}; state.unrouted ||= {};
    const at = now();
    try {
      const rules = (await readRules()) || [];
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
        const key = `${created.repo || ''}#${created.head}`;
        if (state.prs[key]?.number) continue;
        let pr;
        try { pr = await lookupPr({ repo: created.repo, head: created.head, project: created.project }); }
        catch (error) { result.errors.push(`${created.session}：查 PR 失败：${error.message}`); continue; }
        if (!pr?.number || skipReview(pr)) continue;
        const repo = pr.repo || created.repo;
        // 按 PR 所在项目路由：项目远端必须就是 PR 仓库，且项目已有审阅规则
        const routed = await prRouteFor({ repo, project: created.project, rules, repoOf });
        if (!routed.ok) {
          if (!state.unrouted[key]) { state.unrouted[key] = at; log(`[pr-review-chain] 未登记 ${repo || '?'} PR #${pr.number}：${routed.reason}`); }
          continue;
        }
        const { route } = routed;
        try {
          await postEvent(buildReviewRequest({ repo, pr: pr.number, branch: created.head, headSha: pr.headSha, session: created.session, project: created.project, round: 1, type: route.reviewType, subject: route.subject(pr.number) }));
        } catch (error) { result.errors.push(`${repo} PR #${pr.number}：投审阅请求失败：${error.message}`); continue; }
        state.prs[key] = { number: pr.number, repo, session: created.session, project: created.project, branch: created.head, round: 1, at };
        result.requested.push(pr.number);
        log(`[pr-review-chain] 已登记审阅：${repo} PR #${pr.number}（会话 ${String(created.session).slice(0, 8)}，规则 ${route.reviewRule}）`);
      }

      // 2. 回传：审阅/返工 run 完成 → 唤醒作者会话；CHANGES 串返工，REWORK-DONE 串复审。
      // 不同仓库的 PR 号会重复：按「规则所属项目的仓库 + PR 号」对应登记项，不按号码单独对应。
      const tracked = new Map();
      for (const item of Object.values(state.prs)) {
        if (!item?.number) continue;
        const route = resolvePrRoute(rules, item.project);
        if (!route) continue;
        for (const name of [route.reviewRule, route.reworkRule].filter(Boolean)) tracked.set(`${name}#${item.number}`, { item, route, review: name === route.reviewRule });
      }
      for (const run of (await readRuns()) || []) {
        if (run?.state !== 'done') continue;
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
          if (!route.selfLoop && review && verdict.kind === 'changes' && route.reworkType && !reviewRoundsExhausted(round)) {
            await postEvent({ id: `console:pr-rework:${String(item.repo).replace(/[^A-Za-z0-9._-]/g, '_')}:${number}:${run.id}`, type: route.reworkType, subject, summary: `PR #${number} 返工（第 ${round} 轮审阅有 P0–P2）`,
              detail: JSON.stringify({ pr: number, branch: item.branch, repo: item.repo, round, reviewRun: run.id }) });
            result.reworked.push(number);
          } else if (!route.selfLoop && !review && verdict.kind === 'rework-done') {
            const nextRound = round + 1;
            await postEvent(buildReviewRequest({ repo: item.repo, pr: number, branch: item.branch, headSha: `rework-${run.id}`, session: item.session, project: item.project, round: nextRound, type: route.reviewType, subject }));
            item.round = nextRound; // 投成功后才推进轮次，失败重试不会多算
            result.reworked.push(number);
          }
          const text = review
            ? buildReviewReport({ verdict: reviewRoundsExhausted(round) && verdict.kind === 'changes' ? { ...verdict, kind: 'blocked' } : verdict, pr: number, round })
            : (verdict.kind === 'blocked' ? buildReviewReport({ verdict, pr: number, round }) : null);
          if (text && item.session) { await wake(item.session, item.repo ? text.replace(`PR #${number}`, `${item.repo} PR #${number}`) : text); result.reported.push(number); }
          if (route.selfLoop && review) item.round = round + 1;
          state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind };
        } catch (error) { result.errors.push(`${item.repo} PR #${number}：回传失败：${error.message}`); }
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
