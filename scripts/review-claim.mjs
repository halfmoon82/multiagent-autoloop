#!/usr/bin/env node
// PR 审阅占位 CLI：审阅前 claim、合并用 merge、放弃用 release。所有审阅方（Codex/Claude/Hub 规则）共用。
//   node scripts/review-claim.mjs claim   --pr 116 [--repo owner/name] --holder <审阅方标识>
//   node scripts/review-claim.mjs merge   --pr 116 [--repo owner/name] --holder <标识> --head <审过的提交> [--delete-branch]
//   node scripts/review-claim.mjs release --pr 116 [--repo owner/name] --holder <标识>
// merge 另外负责已合并 PR 源分支的删除兜底：重试 + 失败登记（PR 评论，可查询）+ 汇报口径。
// 删分支只由本脚本在「PR 已确认 MERGED」后执行，且仅限该 PR 的源分支（跳过保护分支与 fork），不违反禁删远端分支纪律。
// 退出码：0 成功；3 被他人占位/非持有者/提交已变/CI 未绿（不审或不合并；CI 未跑完可稍后重试 merge）；1 参数或 gh 错误。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createReviewClaims } from '../src/review-claim.mjs';

const execFileAsync = promisify(execFile);
const defaultRunner = (command, args, options = {}) => execFileAsync(command, args, options);

const DELETE_ATTEMPTS = 3;
const RETRY_DELAY_MS = 800;
const USAGE = '用法：review-claim.mjs <claim|merge|release> --pr <号> [--repo owner/name] --holder <标识> [--head <sha>] [--delete-branch]';
const CLEANUP_MARK = /<!-- review-claim-cleanup:v1 (\{[^\n]*?\}) -->/;
const REPO_RE = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const BRANCH_RE = /^[A-Za-z0-9._\/-]+$/;
const PROTECTED_BRANCHES = new Set(['main', 'master']);
const ALREADY_GONE = /not found|does not exist|no such ref/i;

export function parseArgs(rest = []) {
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const key = rest[i].replace(/^--/, '');
    if (key === 'delete-branch') opts.deleteBranch = true;
    else opts[key] = rest[++i];
  }
  return opts;
}

const targetArgs = ({ pr, repo }) => {
  const args = [String(pr)];
  if (repo != null && repo !== '') args.push('-R', String(repo));
  return args;
};

// 失败登记：机器可读标记写在 PR 评论里，与占位标记同一套载体，跨机器可查询（gh pr view <号> --comments）。
export function cleanupMarker(rec) {
  return `<!-- review-claim-cleanup:v1 ${JSON.stringify(rec)} -->\n远端分支清理待处理：${rec.branch}（PR #${rec.pr} 已合并，删除未成功；详见标记内记录）`;
}

export function parseCleanupMarkers(comments) {
  return (comments || [])
    .map(c => { const m = CLEANUP_MARK.exec(c?.body || ''); if (!m) return null; try { return JSON.parse(m[1]); } catch { return null; } })
    .filter(Boolean);
}

export function cleanupGuide({ pr, branch, repo, attempts }) {
  const target = repo ? `repos/${repo}/git/refs/heads/${branch}` : `（先确认仓库）git/refs/heads/${branch}`;
  return `PR #${pr} 已合并，远端源分支 ${branch} 删除未成功（已重试 ${attempts} 次），但合并结果不受影响；失败已登记到该 PR 评论（review-claim-cleanup 标记，可用 gh pr view --comments 查询）。请人工核实后删除这条已合并 PR 的源分支：gh api -X DELETE ${target}。`;
}

// 删分支重试：分支已被删（404 / Reference does not exist）视为清理完成。
export async function deleteBranchWithRetry({ runner, gh = 'gh', repo, branch, attempts = DELETE_ATTEMPTS, delay = RETRY_DELAY_MS } = {}) {
  const errors = [];
  for (let i = 1; i <= attempts; i++) {
    try {
      await runner(gh, ['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`]);
      return { deleted: true, attempts: i, errors };
    } catch (error) {
      const msg = String(error?.message || error).split('\n')[0];
      if (ALREADY_GONE.test(msg)) return { deleted: true, attempts: i, errors: [...errors, msg] };
      errors.push(msg);
      if (i < attempts && delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  return { deleted: false, attempts, errors };
}

// merge + 删分支兜底。删分支由本脚本独立控制：核心 merge 不带 --delete-branch，
// 避免 gh 内部删除失败产生含糊告警，也保证登记/重试/汇报口径在同一处完成。
export async function mergeWithCleanup(input, deps = {}) {
  const {
    runner = defaultRunner, gh = 'gh', now = () => Date.now(),
    delay = RETRY_DELAY_MS, attempts = DELETE_ATTEMPTS,
  } = deps;
  const claims = createReviewClaims({ runner, gh, now });
  const merged = await claims.merge({ ...input, deleteBranch: false });
  if (!merged.ok || !input.deleteBranch) return merged;

  const { stdout } = await runner(gh, ['pr', 'view', ...targetArgs(input), '--json', 'state,headRefName,headRepositoryOwner,headRepository,repository']);
  const pr = JSON.parse(String(stdout || '{}'));
  const branch = String(pr.headRefName || '').trim();
  const state = String(pr.state || '').toUpperCase();
  const skip = reason => ({ ...merged, cleanup: { status: 'skipped', reason, branch: branch || null } });

  // 禁删远端分支纪律：只有已合并 PR 的源分支才可能是清理对象。
  if (state !== 'MERGED') return skip('not-merged');
  if (!branch || PROTECTED_BRANCHES.has(branch.toLowerCase())) return skip('protected-branch');
  const headOwner = String(pr.headRepositoryOwner?.login || '');
  const base = String(pr.repository?.nameWithOwner || '');
  if (headOwner && base && headOwner !== base.split('/')[0]) return skip('fork-branch');
  const repo = input.repo || base;
  if (!repo || !REPO_RE.test(repo) || !BRANCH_RE.test(branch)) return skip('invalid-target');

  const del = await deleteBranchWithRetry({ runner, gh, repo, branch, attempts, delay });
  if (del.deleted) return { ...merged, cleanup: { status: 'deleted', branch, attempts: del.attempts } };

  const guide = cleanupGuide({ pr: input.pr, branch, repo, attempts: del.attempts });
  const rec = {
    pr: String(input.pr), branch, head: merged.head || null, repo, attempts: del.attempts,
    errors: del.errors.slice(0, 3), at: new Date(now()).toISOString(), status: 'pending',
  };
  try {
    await runner(gh, ['pr', 'comment', ...targetArgs(input), '--body', cleanupMarker(rec)]);
  } catch (error) {
    // 登记失败不得静默：并入 warning 与 guide，调用方仍能看见。
    const reason = String(error?.message || error).split('\n')[0];
    return { ...merged, cleanup: { status: 'pending', branch, attempts: del.attempts, registered: false,
      registrationError: reason, guide: `${guide} 警告：失败登记评论写入失败（${reason}），请人工补登记。` } };
  }
  return { ...merged, cleanup: { status: 'pending', branch, attempts: del.attempts, registered: true, guide } };
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  const [action, ...rest] = argv;
  if (!['claim', 'merge', 'release'].includes(action)) {
    console.error(USAGE);
    return 1;
  }
  try {
    const opts = parseArgs(rest);
    const runner = deps.runner || defaultRunner;
    const gh = deps.gh || 'gh';
    const result = action === 'merge'
      ? await mergeWithCleanup(opts, { ...deps, runner, gh })
      : await createReviewClaims({ runner, gh })[action](opts);
    console.log(JSON.stringify(result));
    return result.ok ? 0 : 3;
  } catch (error) {
    console.error(String(error?.message || error));
    return 1;
  }
}

// 仅在直接执行时跑 CLI；被测试 import 时只暴露函数，不产生副作用。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(await main());
}
