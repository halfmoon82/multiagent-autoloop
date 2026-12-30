// 控制器侧安全 Git：禁 hooks/fsmonitor/untrackedCache/external diff/textconv，
// 并提供无 clean filter 的工作区树构造。不要在不可信 worktree 上执行 git add。
import { execFile, spawn } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
export const GIT_HARDENING = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false'];
const ALLOWED_ENV = new Set([
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'GIT_TERMINAL_PROMPT', 'NODE_OPTIONS',
  'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_INDEX_FILE', 'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_NAME', 'GIT_COMMITTER_EMAIL',
  'GIT_ASKPASS',
]);

export function hardenedGitArgs(args = []) {
  const command = args[0];
  const rest = command === 'diff' ? ['--no-ext-diff', '--no-textconv', ...args.slice(1)] : args.slice(1);
  return [...GIT_HARDENING, command, ...rest];
}

export function sanitizedGitEnv(env = {}) {
  const clean = {
    PATH: process.env.PATH || '/usr/bin:/bin', HOME: process.env.HOME || tmpdir(), TMPDIR: process.env.TMPDIR || tmpdir(),
    LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, GIT_TERMINAL_PROMPT: '0', NODE_OPTIONS: '', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
  };
  for (const key of ALLOWED_ENV) if (env[key] !== undefined) clean[key] = env[key];
  return clean;
}

export const defaultGit = async (cwd, args, { env = {} } = {}) => {
  const { stdout } = await execFileAsync('git', hardenedGitArgs(args), { cwd, env: sanitizedGitEnv(env), timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
};

export function createGitRunner({ env = {} } = {}) {
  const defaults = sanitizedGitEnv(env);
  return async (cwd, args, extraEnv = {}) => {
    const { stdout } = await execFileAsync('git', hardenedGitArgs(args), { cwd, env: { ...defaults, ...sanitizedGitEnv({ ...env, ...extraEnv }) }, timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
    return stdout;
  };
}

const inside = (root, file) => file === root || file.startsWith(`${root}${path.sep}`);
export function parseStatusEntries(output = '') {
  const parts = String(output).split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    const file = parts[i].slice(3);
    if ((code[0] === 'R' || code[1] === 'R') && i + 1 < parts.length) {
      const oldFile = parts[++i];
      entries.push({ file, deleted: false });
      entries.push({ file: oldFile, deleted: true });
      continue;
    }
    entries.push({ file, deleted: code.includes('D') });
  }
  return entries;
}

/** 从 worktree 状态构造 Git tree，不执行 git add，因此不会触发 clean filter。 */
function parseTreeEntries(output = '') {
  return String(output).split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t');
    if (tab < 0) return null;
    const [mode, type, sha] = entry.slice(0, tab).split(' ');
    return { mode, type, sha, file: entry.slice(tab + 1) };
  }).filter(Boolean);
}

function parseIndexEntries(output = '') {
  return String(output).split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t');
    if (tab < 0) return null;
    const [mode, sha, stage] = entry.slice(0, tab).split(' ');
    return { mode, sha, stage, file: entry.slice(tab + 1) };
  }).filter(Boolean);
}

export async function worktreeChanges({ git, cwd, base = 'HEAD' } = {}) {
  const root = path.resolve(cwd);
  const headEntries = parseTreeEntries(await git(cwd, ['ls-tree', '-r', '-z', base]));
  const indexEntries = parseIndexEntries(await git(cwd, ['ls-files', '-s', '-z']));
  const untracked = String(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']) ?? '').split('\0').filter(Boolean);
  const head = new Map(headEntries.map(entry => [entry.file, entry.sha]));
  const index = new Map(indexEntries.map(entry => [entry.file, entry.sha]));
  const changed = new Set(untracked);
  const files = [...new Set([...head.keys(), ...index.keys()])];
  const toHash = [];
  for (const file of files) {
    if (changed.has(file)) continue;
    const target = path.join(root, file);
    if (!existsSync(target)) { changed.add(file); continue; }
    const stat = lstatSync(target);
    if (!stat.isFile()) { changed.add(file); continue; }
    toHash.push(file);
  }
  // 批量 hash-object 避免数千个文件逐个 spawn git 进程把控制器单轮 tick 拖到数十分钟（2026-12-24 实测 ftune 槽位 tick 停摆 20 分钟）
  const BATCH = 200;
  for (let i = 0; i < toHash.length; i += BATCH) {
    const chunk = toHash.slice(i, i + BATCH);
    const out = String(await git(cwd, ['hash-object', '-w', '--no-filters', '--', ...chunk])).trim().split('\n').map(line => line.trim()).filter(Boolean);
    if (out.length !== chunk.length) throw new Error(`批量 hash-object 返回行数不符：${out.length} != ${chunk.length}`);
    chunk.forEach((file, idx) => { if (out[idx] !== head.get(file)) changed.add(file); });
  }
  return [...changed];
}

export async function buildWorktreeTree({ git, cwd, base = 'HEAD' } = {}) {
  const root = path.resolve(cwd);
  const realRoot = realpathSync(root);
  // 未跟踪且真实路径落在工作区外的符号链接（典型：node_modules 软链到主 checkout）跳过，不提交。
  // 已跟踪项、工作区内部链接、其他非普通文件一律照旧抛错，不静默吞掉真实改动。
  const untracked = new Set(String(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']) ?? '').split('\0').filter(Boolean));
  const files = await worktreeChanges({ git, cwd, base });
  const entries = files.map(file => ({ file, deleted: !existsSync(path.join(root, file)) }));
  const skipped = [];
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-safe-index-'));
  const index = path.join(dir, 'index');
  try {
    await git(cwd, ['read-tree', base], { env: { GIT_INDEX_FILE: index } });
    for (const entry of entries) {
      if (entry.deleted) {
        await git(cwd, ['update-index', '--force-remove', '--', entry.file], { env: { GIT_INDEX_FILE: index } });
        continue;
      }
      const file = path.resolve(root, entry.file);
      if (!inside(root, file)) throw new Error(`工作区路径逃逸：${entry.file}`);
      const stat = lstatSync(file);
      if (stat.isSymbolicLink()) {
        let external = false;
        if (untracked.has(entry.file)) {
          try { external = !inside(realRoot, realpathSync(file)); }
          catch { external = false; } // 断链无法核实真实路径，按内部链接处理（抛错）。
        }
        if (external) {
          entry.skipped = true;
          entry.skipReason = 'untracked-external-symlink';
          skipped.push(entry.file);
          continue;
        }
        throw new Error(`暂不支持该工作区文件类型：${entry.file}`);
      }
      if (!stat.isFile()) throw new Error(`暂不支持该工作区文件类型：${entry.file}`);
      const mode = (stat.mode & 0o111) ? '100755' : '100644';
      const blob = String(await git(cwd, ['hash-object', '-w', '--no-filters', '--', entry.file], { env: { GIT_INDEX_FILE: index } })).trim();
      await git(cwd, ['update-index', '--add', '--cacheinfo', mode, blob, entry.file], { env: { GIT_INDEX_FILE: index } });
    }
    const tree = String(await git(cwd, ['write-tree'], { env: { GIT_INDEX_FILE: index } })).trim();
    return { tree, entries, skipped, ...(skipped.length ? { warnings: [`跳过未跟踪且指向工作区外的符号链接：${skipped.join(', ')}`] } : {}) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// 清槽时可直接丢弃的可再生依赖/缓存；其余被忽略文件（付费产物、账本等）不进 WIP 存档，删了就找不回。
const REGENERABLE = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', '.DS_Store']);

// 只读目录会让删除/移动中途失败，留下删了一半的工作区：动手前先补属主权限。不跟随符号链接。
function makeDirsWritable(dir) {
  const { mode } = lstatSync(dir);
  if ((mode & 0o700) !== 0o700) chmodSync(dir, (mode & 0o7777) | 0o700);
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) makeDirsWritable(path.join(dir, entry.name));
  }
}

/** 清工作区前把需保留的被忽略文件移到 `${keepPrefix}<随机后缀>/`，返回该目录或 null；有文件却没给去处、或移不动时抛错。 */
export async function preserveIgnored({ git = defaultGit, cwd, keepPrefix = null } = {}) {
  const root = path.resolve(cwd);
  makeDirsWritable(root);
  const files = String(await git(root, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z']) ?? '')
    .split('\0').filter(Boolean).map(file => file.replace(/\/$/, ''))
    .filter(file => !REGENERABLE.has(path.basename(file)) && !file.endsWith('.pyc'));
  if (!files.length) return null;
  if (!keepPrefix) throw new Error(`工作区有未保留的被忽略文件，拒绝清理：${files.slice(0, 5).join(', ')}`);
  mkdirSync(path.dirname(keepPrefix), { recursive: true });
  const keptDir = mkdtempSync(keepPrefix);
  try {
    for (const file of files) {
      const target = path.join(keptDir, file);
      mkdirSync(path.dirname(target), { recursive: true });
      renameSync(path.join(root, file), target);
    }
  } catch (error) { throw new Error(`保留被忽略文件中断，已移走的部分在 ${keptDir}：${error.message}`, { cause: error }); }
  return keptDir;
}

const CAT_FILE_BATCH_IDLE_MS = 60000;

/** 单进程流式 `git cat-file --batch` 写回全部目标 blob，避免数千文件逐个起进程拖死单飞控制器。 */
function restoreBatchBlobs({ cwd, targets }) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', hardenedGitArgs(['cat-file', '--batch']), {
      cwd, env: sanitizedGitEnv(), stdio: ['pipe', 'pipe', 'pipe'],
    });
    const createdDirs = new Set();
    const stderrChunks = [];
    let index = 0;
    let expectedSize = -1;
    let buf = Buffer.alloc(0);
    let offset = 0;
    let settled = false;
    let timer = null;

    const resetTimer = () => {
      clearTimeout(timer);
      timer = setTimeout(() => fail(new Error('git cat-file --batch 超时无输出')), CAT_FILE_BATCH_IDLE_MS);
      timer.unref?.();
    };
    const fail = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch { /* 子进程已退出 */ }
      reject(error);
    };
    const ensureDir = dir => {
      if (createdDirs.has(dir)) return;
      mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    };

    resetTimer();
    child.on('error', fail);
    child.stdin.on('error', error => { if (error?.code !== 'EPIPE') fail(error); });
    child.stderr.on('data', chunk => { if (stderrChunks.length < 32) stderrChunks.push(chunk); });

    child.stdout.on('data', chunk => {
      if (settled) return;
      resetTimer();
      try {
        buf = offset < buf.length ? Buffer.concat([buf.subarray(offset), chunk]) : chunk;
        offset = 0;
        while (index < targets.length) {
          if (expectedSize < 0) {
            const nl = buf.indexOf(0x0a, offset);
            if (nl < 0) break;
            const line = buf.subarray(offset, nl).toString('utf8');
            offset = nl + 1;
            const entry = targets[index];
            const match = /^([0-9a-f]+) blob (\d+)$/.exec(line);
            if (!match || match[1] !== entry.sha) {
              throw new Error(`cat-file --batch 对象异常（${entry.file}）：${line.slice(0, 120)}`);
            }
            expectedSize = Number(match[2]);
          }
          if (buf.length - offset < expectedSize + 1) break;
          const entry = targets[index];
          const payload = buf.subarray(offset, offset + expectedSize);
          if (buf[offset + expectedSize] !== 0x0a) {
            throw new Error(`cat-file --batch 帧尾缺少换行（${entry.file}）`);
          }
          offset += expectedSize + 1;
          ensureDir(path.dirname(entry.target));
          if (entry.mode === '120000') symlinkSync(payload.toString('utf8'), entry.target);
          else writeFileSync(entry.target, payload);
          if (entry.mode === '100755') chmodSync(entry.target, 0o755);
          expectedSize = -1;
          index += 1;
        }
        if (offset >= buf.length) {
          buf = Buffer.alloc(0);
          offset = 0;
        } else if (offset > 65536) {
          buf = Buffer.from(buf.subarray(offset));
          offset = 0;
        }
      } catch (error) {
        fail(error);
      }
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      clearTimeout(timer);
      if (code !== 0) {
        const stderrText = Buffer.concat(stderrChunks).toString('utf8').trim().slice(0, 300);
        fail(new Error(`git cat-file --batch 失败（exit=${code}${signal ? `, signal=${signal}` : ''}）：${stderrText}`));
        return;
      }
      if (index !== targets.length || offset !== buf.length) {
        fail(new Error(`git cat-file --batch 输出不完整：期望 ${targets.length} 个对象，实际解析 ${index} 个`));
        return;
      }
      settled = true;
      resolve();
    });

    (async () => {
      for (let i = 0; i < targets.length && !settled; i += 512) {
        const chunk = targets.slice(i, i + 512).map(e => `${e.sha}\n`).join('');
        if (!child.stdin.write(chunk)) {
          await new Promise(res => {
            const onReady = () => { child.stdin.off('drain', onReady); child.stdin.off('close', onReady); res(); };
            child.stdin.once('drain', onReady);
            child.stdin.once('close', onReady);
          });
        }
      }
      if (!settled) child.stdin.end();
    })().catch(fail);
  });
}

/** 用 ls-tree + cat-file --batch 恢复工作区；不执行 checkout/restore/archive 的 smudge filter。 */
export async function restoreWorktree({ git = defaultGit, cwd, commit = 'HEAD' } = {}) {
  const root = path.resolve(cwd);
  const rawTree = String(await git(root, ['ls-tree', '-r', '-z', commit]));
  const targets = rawTree.split('\0').filter(Boolean).map(entry => {
    const tab = entry.indexOf('\t');
    if (tab < 0) throw new Error(`无效 ls-tree 条目：${entry.slice(0, 80)}`);
    const [mode, type, sha] = entry.slice(0, tab).split(' ');
    const file = entry.slice(tab + 1);
    const target = path.resolve(root, file);
    if (!inside(root, target)) throw new Error(`恢复路径逃逸：${file}`);
    if (type !== 'blob') throw new Error(`暂不支持恢复非 blob 对象：${file}`);
    return { mode, type, sha, file, target };
  });
  await preserveIgnored({ git, cwd: root }); // 兜底：须在 read-tree 改索引之前
  await git(root, ['read-tree', commit]);
  for (const entry of readdirSync(root)) {
    if (entry === '.git') continue;
    rmSync(path.join(root, entry), { recursive: true, force: true });
  }
  if (!targets.length) return;
  await restoreBatchBlobs({ cwd: root, targets });
}

/** 删除 worktree 与其元数据；不用 git worktree remove/prune，避免触发 worker 配置的 filter。 */
export function removeWorktree({ project, worktree } = {}) {
  if (!project || !worktree) return;
  rmSync(worktree, { recursive: true, force: true });
  const root = path.resolve(project);
  const dotGit = path.join(root, '.git');
  const gitDir = existsSync(dotGit) ? dotGit : root;
  const metadata = path.join(gitDir, 'worktrees', path.basename(path.resolve(worktree)));
  rmSync(metadata, { recursive: true, force: true });
}
