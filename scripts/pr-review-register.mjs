#!/usr/bin/env node
// 后台/调度会话「登记待审阅 PR」CLI（无模型）：把自己开的 PR 交给 Hub 的「PR独立审阅」链。
//
// 为什么需要：自动登记只读控制台权限审计里「普通会话」的 gh pr create；调度会话 worker 里开的 PR
// 不在其中，会一直没人在链上审（2026-12-04 实证 #652 挂 78 分钟、#664 靠人工补登记）。
// 用法：在 PR 所在项目目录里运行 node <控制台>/scripts/pr-review-register.mjs --repo <owner/name> --pr <号> --session <作者会话 ID> [--round 1]
//   [--rereview <1-3> | --rereview-round <1-3>] [--reason <文本>] [--allow-dag]
//   --rereview：同 head 有界重审（#1504/#1499）——head 未前进但明确要求重审时生成新的幂等 ID（:r<轮次>），
//   不被 Hub 按「同事件重复投递」去重；轮次上限 MAX_SAME_HEAD_REREVIEWS，超限拒绝而非静默吞掉。
//   --allow-dag：DAG 节点分支（feat/dag-…）默认拒绝通用登记，防与 DAG 专属审阅重复占位（#1222）；显式加它才放行。
// 审阅链要求事件带作者会话（结论回传与返工都按它找会话），缺 --session 不投递，免得投出必被 BLOCKED 的事件。
// 退出码：0 已投递（含中台按 PR+head 去重的重复投递）；1 参数错误/查不到配置/投递失败；2 未投递（PR 不可登记）。
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { MAX_SAME_HEAD_REREVIEWS, buildReviewRequest, canonicalizeRepo, repoAliasesFor } from '../src/pr-review-chain.mjs';
import { gitMainCheckout, gitRepoOf, normalizePrProject, registerPrForReview, recordRegisteredPr, resolveAuthorSession } from '../src/pr-review-sweep.mjs';

const execFileAsync = promisify(execFile);
const GH_FALLBACK = existsSync('/opt/homebrew/bin/gh') ? '/opt/homebrew/bin/gh' : (existsSync('/usr/local/bin/gh') ? '/usr/local/bin/gh' : null);
async function execGh(ghArgs, opts) {
  const primary = process.env.AUTOLOOP_GH || 'gh';
  try { return await execFileAsync(primary, ghArgs, opts); }
  catch (error) {
    if (error?.code === 'ENOENT' && !process.env.AUTOLOOP_GH && GH_FALLBACK) {
      return execFileAsync(GH_FALLBACK, ghArgs, opts);
    }
    throw error;
  }
}

function args(argv = []) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

// DAG 节点分支（#1222）：feat/dag-<rootRunId>-<nodeId>[-<后缀>]，由 DAG 专属审阅链负责；通用登记默认拒绝，防重复占位。
const DAG_BRANCH_RE = /^feat\/dag-[a-z0-9]+-[a-z0-9-]+/i;
export const isDagBranch = branch => DAG_BRANCH_RE.test(String(branch ?? ''));

const REPO_NOT_FOUND_RE = /Could not resolve to a Repository|repository.*not found|HTTP 404/i;
// 与 sweep 内部 lookupWithRepoAliases 同口径（该函数未导出）：先按字面再按等价别名试 gh 查询，线上更名前后都不查空。
async function lookupPrWithAliases(lookupOne, { repo, pr }) {
  const candidates = [];
  for (const cand of [String(repo ?? '').trim(), ...repoAliasesFor(repo)]) {
    if (cand && !candidates.some(item => item.toLowerCase() === cand.toLowerCase())) candidates.push(cand);
  }
  let lastError;
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const found = await lookupOne({ repo: candidates[i], pr: Number(pr) });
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

/**
 * 可测入口：返回 { exitCode }（0 已投递；1 参数错误/配置或投递失败；2 PR 不可登记）。
 * deps 可注入 execGh/postEvent/config/rules/repoOf/recordPr/resolveAuthorSession/normalizePrProject/cwd/log/error，回归测试不打真实 gh、Hub 与磁盘。
 */
export async function runPrReviewRegister(argv = process.argv.slice(2), deps = {}) {
  const execGhImpl = deps.execGh || execGh;
  const log = deps.log || ((...text) => console.log(...text));
  const err = deps.error || ((...text) => console.error(...text));
  const options = args(argv);
  const repo = String(options.repo || '').trim();
  const pr = Number(options.pr);
  if (!canonicalizeRepo(repo) || !Number.isSafeInteger(pr) || pr <= 0) {
    err(`用法：node scripts/pr-review-register.mjs --repo <owner/name> --pr <号> --session <作者会话 ID> [--round 1] [--rereview 1-${MAX_SAME_HEAD_REREVIEWS} --reason <文本>] [--allow-dag]`);
    return { exitCode: 1 };
  }
  const session = String(options.session === true ? '' : options.session || '').trim();
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
    err('缺少 --session <作者会话 ID>：审阅链按作者会话回传结论，没有它审阅会被 BLOCKED');
    return { exitCode: 1 };
  }
  const round = Number.isSafeInteger(Number(options.round)) && Number(options.round) > 0 ? Number(options.round) : 1;
  // 同 head 有界重审（#1504）：--rereview/--rereview-round 须为 1..MAX 的正整数；非法在 CLI 层拒绝，不查 PR、不投 Hub。
  const rereviewRaw = options.rereview !== undefined ? options.rereview : options['rereview-round'];
  let rereviewRound = 0;
  if (rereviewRaw !== undefined) {
    const text = rereviewRaw === true ? '' : String(rereviewRaw).trim();
    const num = Number(text);
    if (!text || !Number.isSafeInteger(num) || num < 1 || num > MAX_SAME_HEAD_REREVIEWS) {
      err(`--rereview 轮次非法：需要 1..${MAX_SAME_HEAD_REREVIEWS} 的正整数（收到 ${rereviewRaw === true ? '<缺值>' : text}）；同 head 最多重审 ${MAX_SAME_HEAD_REREVIEWS} 轮，超限请人工介入而非继续自动重审`);
      return { exitCode: 1 };
    }
    rereviewRound = num;
  }
  const reasonRaw = options.reason;
  const rereviewReason = rereviewRound > 0 && typeof reasonRaw === 'string' && reasonRaw.trim() ? reasonRaw.trim() : null;
  const allowDag = options['allow-dag'] !== undefined;

  let config;
  let rules;
  try {
    config = deps.config || (deps.loadConfig || loadConsoleConfig)();
    rules = Array.isArray(deps.rules) ? deps.rules : (JSON.parse(readFileSync(config.rulesFile, 'utf8')).rules || []);
  } catch (error) { err(`没跑成：${error.message}`); return { exitCode: 1 }; }

  // 在会话项目目录里查 PR（仓库由 --repo 决定；线上未执行更名前按等价别名回退）。
  const lookupPr = async ({ repo: name, pr: number }) => {
    const ghArgs = ['pr', 'view', String(number), '--repo', name, '--json', 'number,state,title,isDraft,headRefName,headRefOid'];
    const { stdout } = await execGhImpl(ghArgs, { timeout: 30000, maxBuffer: 1024 * 1024 });
    const data = JSON.parse(stdout || 'null');
    if (!data) return null;
    return { number: data.number, state: data.state, title: data.title, isDraft: data.isDraft, headRefName: data.headRefName, headSha: data.headRefOid, repo: name };
  };

  // 从调度轮登记的 PR：若传入的是调度轮 worker 会话 ID，自动解析为控制台调度会话 ID，避免结论回传找不到会话。
  const project = (deps.normalizePrProject || normalizePrProject)(deps.cwd || process.cwd());
  const resolvedAuthor = await (deps.resolveAuthorSession || resolveAuthorSession)({
    root: config.root,
    session,
    project,
    repo,
    pr,
    rootOf: gitMainCheckout,
  });
  const effectiveSession = resolvedAuthor.session || session;
  if (resolvedAuthor.resolvedFromWorker) {
    err(`[pr-review-register] 检测到调度轮 worker 会话 ${session}，已改为控制台调度会话 ${effectiveSession}`);
  }

  // 预检 PR 状态与 DAG 归属（#1222/PRD R3/R5）：只查一次 gh，普通登记与重审两条路共用，终态/DAG 分支不投递。
  let found = null;
  try { found = await lookupPrWithAliases(lookupPr, { repo, pr }); }
  catch (error) { err(`未投递：查 PR 失败：${error.message}`); return { exitCode: 2 }; }
  if (!found) { err('未投递：没查到这个 PR'); return { exitCode: 2 }; }
  const state = String(found.state ?? '').toUpperCase();
  if (state === 'MERGED' || state === 'CLOSED') {
    err(`未投递：PR #${pr} 已是 ${state} 终态，不能再塞进审阅链；如需复审请开新 PR 或人工介入`);
    return { exitCode: 2 };
  }
  if (!allowDag && isDagBranch(found.headRefName)) {
    err(`未投递：PR #${pr} 的分支 ${found.headRefName} 属 DAG 节点分支，由 DAG 专属审阅负责，通用登记会重复占位（#1222）；确需通用登记请显式加 --allow-dag`);
    return { exitCode: 2 };
  }

  const postEvent = deps.postEvent || (event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }));
  const recordPr = deps.recordPr || recordRegisteredPr;
  const trackRegistered = result => {
    // 写巡检跟踪表：不写的话 CHANGES 结论不会被串返工（巡检只认自己登记的 PR）。
    const registeredRepo = result.repo || repo;
    try {
      recordPr(config.root, { repo: registeredRepo, pr: result.number, branch: result.branch, session: effectiveSession, project, round, headSha: result.headSha || null, eventId: result.event || null, hubEventId: result.hubEventId || null });
    } catch (error) { err(`跟踪表写入失败（审阅仍会跑，CHANGES 返工需人工串）：${error.message}`); }
    return registeredRepo;
  };

  if (rereviewRound > 0) {
    // 同 head 重审路径：registerPrForReview 现签名（src/pr-review-sweep.mjs）尚不接受 rereviewRound/rereviewReason，
    // 这里直接 buildReviewRequest 透传两参数（#1504）；ID 追加 :r<轮次> 绕开同事件幂等去重，超限已由上面 CLI 校验挡住。
    let event;
    try {
      event = buildReviewRequest({
        repo: found.repo || repo, pr: found.number ?? pr, branch: found.headRefName ?? null, headSha: found.headSha ?? '',
        session: effectiveSession, project, round, rereviewRound, rereviewReason,
      });
    } catch (error) { err(`未投递：${error.message}`); return { exitCode: 1 }; }
    let res;
    try { res = await postEvent(event); }
    catch (error) { err(`投递失败：${error.message}`); return { exitCode: 1 }; }
    const registeredRepo = trackRegistered({ repo: found.repo || repo, number: found.number ?? pr, branch: found.headRefName ?? null, headSha: found.headSha ?? null, event: event.id, hubEventId: res?.event });
    log(`已登记审阅（同 head 重审第 ${rereviewRound}/${MAX_SAME_HEAD_REREVIEWS} 轮${rereviewReason ? `，原因：${rereviewReason}` : ''}）：${registeredRepo} PR #${found.number ?? pr}（事件 ${event.id}${res?.duplicate ? '，中台已有同一条，按重复处理' : ''}）。审阅与合并由 Hub 链承接，别自己派 reviewer、别轮询。`);
    return { exitCode: 0 };
  }

  let result;
  try {
    result = await registerPrForReview({
      repo, pr, round, session: effectiveSession,
      project, // 按主工作区（PR 所在项目）找该项目的审阅规则
      rules,
      repoOf: deps.repoOf || gitRepoOf,
      lookupPr: async () => found, // 已预检并查过，复用结果避免第二次 gh 查询
      postEvent,
    });
  } catch (error) { err(`投递失败：${error.message}`); return { exitCode: 1 }; }
  if (!result.registered) { err(`未投递：${result.reason}`); return { exitCode: 2 }; }
  const registeredRepo = trackRegistered(result);
  log(`已登记审阅：${registeredRepo} PR #${result.number}（事件 ${result.event}${result.duplicate ? '，中台已有同一条，按重复处理' : ''}）。审阅与合并由 Hub 链承接，别自己派 reviewer、别轮询。`);
  return { exitCode: 0 };
}

let isDirectCli = false;
try { isDirectCli = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; }
catch { isDirectCli = false; }
if (isDirectCli) {
  const { exitCode } = await runPrReviewRegister();
  process.exit(exitCode);
}