// 受保护分支直推的「文档级小修」核验（AGENTS.md §10 落盘口径：仅限本仓库文档与计划文件）。
// 权限层（session-permission.mjs，纯函数）判出直推 main/master 后，由调度会话调用本模块取 git 证据：
// 待推送提交（origin/<branch>...<branch>，三点即 merge-base 起算）与未提交改动（链条里 add+commit 的情况）
// 全部落在 docs/** 或根目录 Markdown 才预授权；任何一步取不到证据都 fail closed（维持主人决策卡）。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { GIT_HARDENING, sanitizedGitEnv } from './git-safe.mjs';

const execFileAsync = promisify(execFile);
const PROTECTED = new Set(['main', 'master']);
// docs/** 任意文件，或仓库根目录的 Markdown；不含子目录 Markdown、代码、配置与 `..` 路径段。
const SEGMENT = '(?!\\.\\.(?:\\/|$))[^/\\\\]+';
export const DOCS_ONLY_PATTERN = new RegExp(`^(?:docs\\/(?:${SEGMENT}\\/)*${SEGMENT}|[^/\\\\]+\\.md)$`);

const defaultExec = async (cwd, args) => {
  const { stdout } = await execFileAsync('git', [...GIT_HARDENING, ...args], {
    cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    env: sanitizedGitEnv(process.env), windowsHide: true,
  });
  return String(stdout || '');
};

const lines = output => String(output || '').split('\n').map(line => line.trim()).filter(Boolean);
// porcelain 行保留原始前导列（XY 状态位）：`XY <path>`，重命名是 `XY old -> new`，取新路径。
const porcelainLines = output => String(output || '').split('\n').filter(line => line.trim());
const porcelainPath = line => {
  const body = line.slice(3);
  const arrow = body.indexOf(' -> ');
  return (arrow === -1 ? body : body.slice(arrow + 4)).replace(/^"|"$/g, '');
};

export async function verifyDocsOnlyPush({ cwd, targets, execGit = defaultExec } = {}) {
  if (!cwd || !Array.isArray(targets) || !targets.length) return false;
  if (!targets.every(target => PROTECTED.has(target))) return false;
  const changed = new Set();
  for (const branch of targets) {
    try {
      // 本地分支不存在 / 没有 origin 跟踪引用 / 非 git 仓库：execGit 抛错 → fail closed。
      for (const file of lines(await execGit(cwd, ['diff', '--name-only', `origin/${branch}...${branch}`]))) changed.add(file);
      // 未提交改动（不含未跟踪文件：untracked 不会被 commit 链条带进推送，除非显式 add——
      // 显式 add 后进入 index，仍会出现在 porcelain 里）。
      for (const line of porcelainLines(await execGit(cwd, ['status', '--porcelain', '--untracked-files=no']))) changed.add(porcelainPath(line));
    } catch { return false; }
  }
  for (const file of changed) if (!DOCS_ONLY_PATTERN.test(file)) return false;
  return true;
}
