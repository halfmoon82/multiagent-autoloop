// 本仓普通审阅/返工工作树只读复用 DAG 已安装的依赖，写入与缓存隔离。
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { lockDigest } from '../src/dag-deps.mjs';

const stat = path => lstatSync(path, { throwIfNoEntry: false });
const read = path => readFileSync(path, 'utf8');
// Node 24 在 macOS 上的递归 cpSync 即使指定 FICLONE_FORCE 也可能写入整份数据。
const clone = (from, to) => execFileSync('/bin/cp', ['-cR', from, to]);

function checkCache(root, cache, lock) {
  const source = join(cache, 'node_modules');
  if (!stat(source)?.isDirectory() || stat(source).dev !== stat(root).dev ||
      read(join(cache, 'package-lock.json')) !== lock ||
      read(join(cache, 'package.json')) !== read(join(root, 'package.json'))) return false;
  const installed = JSON.parse(read(join(source, '.package-lock.json'))).packages;
  const packages = JSON.parse(lock).packages;
  if (!installed || !packages) return false;
  for (const [key, pkg] of Object.entries(packages)) {
    if (!key || (pkg.optional && !installed[key])) continue;
    if (!key.startsWith('node_modules/') || key.includes('..') || pkg.link ||
        installed[key]?.version !== pkg.version || installed[key]?.integrity !== pkg.integrity ||
        !stat(join(cache, key))?.isDirectory()) return false;
  }
  return true;
}

export function prepareWorktreeDeps(root, {
  home = process.env.AGENT_AUTOLOOP_HOME || join(homedir(), '.agent-autoloop'),
  platform = process.platform, copy = clone,
} = {}) {
  if (platform !== 'darwin' || basename(dirname(root)) !== '.worktrees' ||
      !stat(join(root, '.git'))?.isFile()) return 'skip';
  const target = join(root, 'node_modules');
  if (stat(target)) return 'existing';
  const lock = read(join(root, 'package-lock.json'));
  const cache = join(home, 'dag-deps', lockDigest(lock));
  try {
    if (!checkCache(root, cache, lock)) throw new Error('依赖不匹配');
  } catch (cause) {
    throw new Error('无匹配的 DAG 依赖缓存，请在当前工作树运行 npm ci --ignore-scripts 后重试', { cause });
  }

  const stage = mkdtempSync(join(root, '.worktree-deps-'));
  const modules = join(stage, 'node_modules');
  try {
    copy(join(cache, 'node_modules'), modules);
    if (stat(target)) return 'existing';
    // npm 的 .bin 相对链接应始终指向副本内，不能把写入带回共享缓存。
    const prefix = realpathSync(modules) + sep;
    for (const entry of readdirSync(modules, { recursive: true, withFileTypes: true })) {
      if (entry.isSymbolicLink() && !realpathSync(join(entry.parentPath, entry.name)).startsWith(prefix)) {
        throw new Error('依赖链接越出工作树');
      }
    }
    try {
      renameSync(modules, target);
    } catch (err) {
      if (['EEXIST', 'ENOTEMPTY'].includes(err.code) && stat(target)?.isDirectory()) return 'existing';
      throw err;
    }
    return 'cloned';
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(prepareWorktreeDeps(fileURLToPath(new URL('../', import.meta.url))));
