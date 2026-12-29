// 受保护分支直推的「文档级小修」核验（AGENTS.md §10 落盘口径：仅限本仓库文档与计划文件）。
// 权限层（session-permission.mjs，纯函数）判出直推 main/master 后，由调度会话调用本模块取 git 证据：
// 待推送提交（origin/<branch>...<branch>，三点即 merge-base 起算）与未提交改动（链条里 add+commit 的情况）
// 全部落在 docs/** 或根目录 Markdown 才预授权；任何一步取不到证据都 fail closed（维持主人决策卡）。
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { hardenedGitArgs, sanitizedGitEnv } from './git-safe.mjs';

const execFileAsync = promisify(execFile);
const PROTECTED = new Set(['main', 'master']);
// docs/** 任意文件，或仓库根目录的 Markdown；不含子目录 Markdown、代码、配置与 `..` 路径段。
const SEGMENT = '(?!\\.\\.(?:\\/|$))[^/\\\\]+';
export const DOCS_ONLY_PATTERN = new RegExp(`^(?:docs\\/(?:${SEGMENT}\\/)*${SEGMENT}|[^/\\\\]+\\.md)$`);

const defaultExec = async (cwd, args) => {
  const { stdout } = await execFileAsync('git', hardenedGitArgs(args), {
    cwd, encoding: 'utf8', timeout: 5000, maxBuffer: 1024 * 1024,
    env: sanitizedGitEnv(process.env), windowsHide: true,
  });
  return String(stdout || '');
};

const lines = output => String(output || '').split('\n').map(line => line.trim()).filter(Boolean);
// porcelain 行保留原始前导列（XY 状态位）：`XY <path>`；重命名是 `XY old -> new`，新旧路径都算改动
// （`git mv src/x docs/x` 只查新路径会把「从 main 删除代码」当 docs-only 放行，审阅 P3-1）。
const porcelainLines = output => String(output || '').split('\n').filter(line => line.trim());
const porcelainPaths = line => {
  const body = line.slice(3);
  const arrow = body.indexOf(' -> ');
  return (arrow === -1 ? [body] : [body.slice(0, arrow), body.slice(arrow + 4)]).map(file => file.replace(/^"|"$/g, ''));
};

export async function verifyDocsOnlyPush({ cwd, targets, sources, execGit = defaultExec } = {}) {
  if (!cwd || !Array.isArray(targets) || !targets.length) return false;
  if (!targets.every(target => PROTECTED.has(target))) return false;
  if (sources !== undefined && (!Array.isArray(sources) || sources.length !== targets.length)) return false;
  const changed = new Set();
  for (let i = 0; i < targets.length; i += 1) {
    const branch = targets[i];
    const src = sources ? sources[i] : branch;
    if (src !== branch && src !== 'HEAD') return false;
    try {
      // 本地分支不存在 / 没有 origin 跟踪引用 / 非 git 仓库：execGit 抛错 → fail closed。
      // --no-renames：重命名按 删除旧路径 + 新增新路径 列出，旧路径（可能是代码）同样参与判定。
      for (const file of lines(await execGit(cwd, ['diff', '--name-only', '--no-renames', `origin/${branch}...${src}`]))) changed.add(file);
      // 未提交改动（不含未跟踪文件：untracked 不会被 commit 链条带进推送，除非显式 add——
      // 显式 add 后进入 index，仍会出现在 porcelain 里）。
      for (const line of porcelainLines(await execGit(cwd, ['status', '--porcelain', '--untracked-files=no']))) {
        for (const file of porcelainPaths(line)) changed.add(file);
      }
    } catch { return false; }
  }
  for (const file of changed) if (!DOCS_ONLY_PATTERN.test(file)) return false;
  return true;
}
