import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export async function completePrFiles({ repo, number, headSha, changedFiles, cwd, gh = 'gh' }, { execute = run } = {}) {
  if (!Number.isSafeInteger(changedFiles) || changedFiles < 0 || changedFiles > 3000) throw new Error('PR 文件数量缺失或超出 GitHub 接口上限');
  const count = changedFiles;
  const { stdout } = await execute(gh, ['api', '--paginate', '--slurp', `repos/${repo}/pulls/${number}/files?per_page=100`], { cwd, timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
  const pages = JSON.parse(stdout);
  if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page))) throw new Error('PR 文件分页响应无效');
  const entries = pages.flat(), names = entries.map(file => file?.filename);
  if (names.length !== count || names.some(file => typeof file !== 'string' || !file) || new Set(names).size !== count) throw new Error('PR 文件清单不完整');
  const current = await execute(gh, ['pr', 'view', String(number), '--repo', repo, '--json', 'headRefOid'], { cwd, timeout: 30000, maxBuffer: 1024 * 1024 });
  if (!headSha || JSON.parse(current.stdout)?.headRefOid !== headSha) throw new Error('读取 PR 文件期间提交已改变');
  return [...new Set(entries.flatMap(file => [file.filename, ...(file.previous_filename ? [file.previous_filename] : [])]))];
}
