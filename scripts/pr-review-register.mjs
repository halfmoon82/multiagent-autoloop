#!/usr/bin/env node
// 后台/调度会话「登记待审阅 PR」CLI（无模型）：把自己开的 PR 交给 Hub 的「PR独立审阅」链。
//
// 为什么需要：自动登记只读控制台权限审计里「普通会话」的 gh pr create；调度会话 worker 里开的 PR
// 不在其中，会一直没人在链上审（2026-12-04 实证 #652 挂 78 分钟、#664 靠人工补登记）。
// 用法：在 PR 所在项目目录里运行 node <控制台>/scripts/pr-review-register.mjs --repo <owner/name> --pr <号> --session <作者会话 ID> [--round 1]
// 审阅链要求事件带作者会话（结论回传与返工都按它找会话），缺 --session 不投递，免得投出必被 BLOCKED 的事件。
// 退出码：0 已投递（含中台按 PR+head 去重的重复投递）；1 参数错误/查不到配置；2 未投递（PR 不可登记）。
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { canonicalizeRepo } from '../src/pr-review-chain.mjs';
import { gitMainCheckout, normalizePrProject, registerPrForReview, recordRegisteredPr, resolveAuthorSession } from '../src/pr-review-sweep.mjs';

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

function args(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    out[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return out;
}

const options = args();
const repo = String(options.repo || '').trim();
const pr = Number(options.pr);
if (!canonicalizeRepo(repo) || !Number.isSafeInteger(pr) || pr <= 0) {
  console.error('用法：node scripts/pr-review-register.mjs --repo <owner/name> --pr <号> --session <作者会话 ID> [--round 1]');
  process.exit(1);
}
const session = String(options.session === true ? '' : options.session || '').trim();
if (!/^[A-Za-z0-9_-]{1,128}$/.test(session)) {
  console.error('缺少 --session <作者会话 ID>：审阅链按作者会话回传结论，没有它审阅会被 BLOCKED');
  process.exit(1);
}
const round = Number.isSafeInteger(Number(options.round)) && Number(options.round) > 0 ? Number(options.round) : 1;

let config;
try { config = loadConsoleConfig(); }
catch (error) { console.error(`没跑成：${error.message}`); process.exit(1); }

// 在会话项目目录里查 PR（仓库由 --repo 决定；线上未执行更名前由 registerPrForReview 自动按等价别名回退）。
const lookupPr = async ({ repo: name, pr: number }) => {
  const ghArgs = ['pr', 'view', String(number), '--repo', name, '--json', 'number,state,title,isDraft,headRefName,headRefOid'];
  const { stdout } = await execGh(ghArgs, { timeout: 30000, maxBuffer: 1024 * 1024 });
  const data = JSON.parse(stdout || 'null');
  if (!data) return null;
  return { number: data.number, state: data.state, title: data.title, isDraft: data.isDraft, headRefName: data.headRefName, headSha: data.headRefOid, repo: name };
};

// 从调度轮登记的 PR：若传入的是调度轮 worker 会话 ID，自动解析为控制台调度会话 ID，避免结论回传找不到会话。
const project = normalizePrProject(process.cwd());
const resolvedAuthor = await resolveAuthorSession({
  root: config.root,
  session,
  project,
  repo,
  pr,
  rootOf: gitMainCheckout,
});
const effectiveSession = resolvedAuthor.session || session;
if (resolvedAuthor.resolvedFromWorker) {
  console.error(`[pr-review-register] 检测到调度轮 worker 会话 ${session}，已改为控制台调度会话 ${effectiveSession}`);
}

const result = await registerPrForReview({
  repo, pr, round, session: effectiveSession,
  project, // 按主工作区（PR 所在项目）找该项目的审阅规则
  rules: JSON.parse(readFileSync(config.rulesFile, 'utf8')).rules || [],
  lookupPr,
  postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
});
if (!result.registered) { console.error(`未投递：${result.reason}`); process.exit(2); }
// 写巡检跟踪表：不写的话 CHANGES 结论不会被串返工（巡检只认自己登记的 PR）。
const registeredRepo = result.repo || repo;
try { recordRegisteredPr(config.root, { repo: registeredRepo, pr: result.number, branch: result.branch, session: effectiveSession, project, round, headSha: result.headSha || null, eventId: result.event || null, hubEventId: result.hubEventId || null }); }
catch (error) { console.error(`跟踪表写入失败（审阅仍会跑，CHANGES 返工需人工串）：${error.message}`); }
console.log(`已登记审阅：${registeredRepo} PR #${result.number}（事件 ${result.event}${result.duplicate ? '，中台已有同一条，按重复处理' : ''}）。审阅与合并由 Hub 链承接，别自己派 reviewer、别轮询。`);
process.exit(0);
