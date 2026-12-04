#!/usr/bin/env node
// 后台/调度会话「登记待审阅 PR」CLI（无模型）：把自己开的 PR 交给 Hub 的「PR独立审阅」链。
//
// 为什么需要：自动登记只读控制台权限审计里「普通会话」的 gh pr create；调度会话 worker 里开的 PR
// 不在其中，会一直没人在链上审（2026-12-04 实证 #652 挂 78 分钟、#664 靠人工补登记）。
// 用法：node scripts/pr-review-register.mjs --repo <owner/name> --pr <号> [--round 1]
// 退出码：0 已投递（含中台按 PR+head 去重的重复投递）；1 参数错误/查不到配置；2 未投递（PR 不可登记）。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { loadConsoleConfig } from '../src/config.mjs';
import { hubRequest } from '../src/hub.mjs';
import { registerPrForReview } from '../src/pr-review-sweep.mjs';

const execFileAsync = promisify(execFile);
const ALLOWED_REPOS = (process.env.PR_REVIEW_CHAIN_REPOS || 'halfmoon82/multiagent-autoloop').split(',').map(item => item.trim()).filter(Boolean);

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
if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo) || !Number.isSafeInteger(pr) || pr <= 0) {
  console.error('用法：node scripts/pr-review-register.mjs --repo <owner/name> --pr <号> [--round 1]');
  process.exit(1);
}
const round = Number.isSafeInteger(Number(options.round)) && Number(options.round) > 0 ? Number(options.round) : 1;

let config;
try { config = loadConsoleConfig(); }
catch (error) { console.error(`没跑成：${error.message}`); process.exit(1); }

// 在会话项目目录里查 PR（仓库由 --repo 决定；缺省目录时 gh 用当前目录的远端，仅用于 --repo 缺省场景）。
const lookupPr = async ({ repo: name, pr: number }) => {
  const ghArgs = ['pr', 'view', String(number), '--repo', name, '--json', 'number,state,title,isDraft,headRefName,headRefOid'];
  const { stdout } = await execFileAsync('gh', ghArgs, { timeout: 30000, maxBuffer: 1024 * 1024 });
  const data = JSON.parse(stdout || 'null');
  if (!data) return null;
  return { number: data.number, state: data.state, title: data.title, isDraft: data.isDraft, headRefName: data.headRefName, headSha: data.headRefOid };
};

const result = await registerPrForReview({
  repo, pr, round,
  project: process.cwd(),
  allowedRepos: ALLOWED_REPOS,
  lookupPr,
  postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
});
if (!result.registered) { console.error(`未投递：${result.reason}`); process.exit(2); }
console.log(`已登记审阅：${repo} PR #${result.number}（事件 ${result.event}${result.duplicate ? '，中台已有同一条，按重复处理' : ''}）。审阅与合并由 Hub 链承接，别自己派 reviewer、别轮询。`);
process.exit(0);
