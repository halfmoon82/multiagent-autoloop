import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_DEPTH = 4;
const CACHE_TTL_MS = 30000;
let cache = { key: null, at: 0, value: [] };
const SKIP_DIRS = new Set(['node_modules', 'Library', 'Pods', 'vendor']);
// 临时产物命名约定：探针/排练/工作流状态目录与标记待删的目录不是可调度项目
const JUNK_NAME = /(待删|-(workflow-state|probe|rehearsal)(-r\d+)?$)/;
// Agent 按时间戳建的临时工作区目录：2026-08-17 或 2026-10-08-10-01-17（WorkBuddy 等）。
const DATED_DIR = /^\d{4}-\d{2}-\d{2}(-\d{2}-\d{2}-\d{2})?$/;

const realOf = dir => { try { return realpathSync.native(dir); } catch { return path.resolve(dir); } };
// 链接 worktree（.git 是指向 <主仓库>/.git/worktrees/<名> 的文件）：返回主仓库目录，否则 null。
// 主仓库也在项目列表里时，worktree 只是它的工作副本，不单列；主仓库不在列表时（如设计验证的临时检出）照常列出。
function linkedWorktreeMain(dir) {
  try {
    const marker = path.join(dir, '.git');
    if (!statSync(marker).isFile()) return null;
    const match = readFileSync(marker, 'utf8').match(/^gitdir:\s*(.*?)[\\/]\.git[\\/]worktrees[\\/][^\r\n]*$/m);
    return match ? realOf(path.resolve(dir, match[1])) : null;
  } catch { return null; }
}
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// Callers own project registration; resolve its current workspace without any fallback.
export function resolveProjectWorkspace(project) {
  try {
    if (typeof project !== 'string' || !path.isAbsolute(project) || /[\x00-\x1f\x7f]/.test(project)) throw new Error('需要项目的绝对路径');
    const cwd = realpathSync.native(project);
    if (!statSync(cwd).isDirectory()) throw new Error('项目路径不是目录');
    const marker = path.join(cwd, '.git');
    const stat = statSync(marker);
    if (!stat.isDirectory()) {
      const match = stat.isFile() && readFileSync(marker, 'utf8').match(/^gitdir: ([^\r\n]+)\r?\n?$/);
      if (!match || !statSync(path.resolve(cwd, match[1])).isDirectory()) throw new Error('Git 工作区标记无效');
    }
    return cwd;
  } catch (error) {
    throw new Error(`项目工作区不可用（${String(project)}）：${error.message}`);
  }
}

// 全局一级项目筛选的「全部」哨兵（Spec §8.2）：不是任何真实项目，表示不过滤。
// 与 mobile/src/features/project-filter 的视图模型共用同一常量值，由测试守门一致性。
export const ALL_PROJECTS_ID = '全部';
export const ALL_PROJECTS_LABEL = '全部';

// 移动端只读摘要（Spec §8.2）：项目作为全局一级筛选的稳定标识与显示名。
// 只由真实 name/path 投影；无效或缺失条目不生成，绝不编造项目或状态。
export function mobileProjectSummary(project) {
  const id = String(project?.path ?? project?.id ?? '').trim();
  const label = String(project?.name ?? project?.label ?? '').trim();
  return id && label ? { id, label } : null;
}
export function mobileProjectSummaries(projects = []) {
  return (Array.isArray(projects) ? projects : []).map(mobileProjectSummary).filter(Boolean);
}
export function mobileProjectOptions(projects = []) {
  return [{ id: ALL_PROJECTS_ID, label: ALL_PROJECTS_LABEL }, ...mobileProjectSummaries(projects)];
}
// 全局项目筛选选项：移动端与网页控制台共用 /api/projects 的真实项目，绝不编造。
// 项目列表为空时给明确空态（empty/reason），由视图显示，而不是混进占位项目。
export function mobileProjectFilterOptions(projects = []) {
  const options = mobileProjectOptions(projects);
  return {
    all: options[0],
    options,
    empty: options.length === 1,
    reason: options.length === 1 ? '暂无可筛选的项目' : null,
  };
}
// 把只读摘要附到既有 /api/projects 输出的每个项目上，移动端与网页控制台共用同一后端数据。
function withMobileSummaries(projects) {
  return projects.map(project => ({ ...project, mobileSummary: mobileProjectSummary(project) }));
}

// exclude：不参与发现的目录（默认控制台运行目录 AGENT_AUTOLOOP_HOME，里面的 app 等是运行时副本）。
export function discoverGitProjects({ roots = [], rules = [], exclude = [process.env.AGENT_AUTOLOOP_HOME] } = {}) {
  const excluded = [...new Set(exclude.filter(item => typeof item === 'string' && item).flatMap(item => [path.resolve(item), realOf(item)]))];
  const cacheKey = [...roots, '\0exclude', ...excluded].join('|');
  if (cache.key === cacheKey && Date.now() - cache.at < CACHE_TTL_MS) {
    return withMobileSummaries(mergeRuleProjects(cache.value, rules));
  }
  const found = new Map();
  const consider = (dir, depth) => {
    if (!dir || /[\x00-\x1f\x7f]/.test(dir)) return false;
    if (JUNK_NAME.test(path.basename(dir))) return false;
    if (excluded.some(root => inside(path.resolve(dir), root))) return true;
    if (!existsSync(path.join(dir, '.git'))) return false;
    const real = realOf(dir);
    if (excluded.some(root => inside(real, root))) return true;
    const key = path.resolve(dir);
    // 显式配置为项目根目录（depth 0）的 worktree 不算副本：长期分支工作区可以这样加回列表。
    const worktreeOf = depth > 0 ? linkedWorktreeMain(dir) : null;
    // 同一仓库经不同路径（软链、迁移后的旧路径）只列一次，其余路径记为 aliases。
    if (!found.has(real)) found.set(real, { name: path.basename(key), path: key, aliases: [], ...(worktreeOf ? { worktreeOf } : {}) });
    else if (found.get(real).path !== key && !found.get(real).aliases.includes(key)) found.get(real).aliases.push(key);
    return true;
  };
  const walk = (dir, depth) => {
    if (depth > MAX_DEPTH || consider(dir, depth)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      if (DATED_DIR.test(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1);
    }
  };
  for (const root of roots) walk(path.resolve(root), 0);
  const discovered = [...found.values()];
  cache = { key: cacheKey, at: Date.now(), value: discovered };
  return withMobileSummaries(mergeRuleProjects(discovered, rules));
}

// 规则 cwd 是已有调度记录的路径口径：与已发现项目同一真实目录时，以规则路径为主路径，其余路径进 aliases。
function mergeRuleProjects(discovered, rules) {
  const found = new Map(discovered.map(project => [realOf(project.path), { ...project, aliases: [...(project.aliases || [])] }]));
  for (const rule of rules || []) {
    const cwd = rule?.cwd;
    if (!cwd || /[\x00-\x1f\x7f]/.test(cwd)) continue;
    if (!existsSync(path.join(cwd, '.git'))) continue;
    const key = path.resolve(cwd);
    const real = realOf(key);
    const existing = found.get(real);
    if (!existing) { found.set(real, { name: path.basename(key), path: key, aliases: [] }); continue; }
    if (existing.worktreeOf && existing.path === key) { existing.ruleOwned = true; continue; }
    if (existing.path === key || existing.ruleOwned) continue;
    existing.aliases = [existing.path, ...existing.aliases.filter(item => item !== key)];
    existing.path = key; existing.name = path.basename(key); existing.ruleOwned = true;
  }
  // 规则显式指向的 worktree 保留（ruleOwned）；其余主仓库已在列表中的 worktree 去掉。
  return [...found.values()]
    .filter(project => !project.worktreeOf || project.ruleOwned || !found.has(project.worktreeOf))
    .map(({ ruleOwned, worktreeOf, ...project }) => project)
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.path.localeCompare(b.path));
}

/** 在项目列表里找某条记录的项目：主路径、别名或同一真实目录都算同一项目。 */
export function findProject(projects, value) {
  const wanted = String(value || '').trim();
  if (!wanted) return null;
  const key = path.resolve(wanted);
  const direct = projects.find(project => project.path === key || (project.aliases || []).includes(key));
  if (direct) return direct;
  const real = realOf(key);
  return projects.find(project => realOf(project.path) === real) || null;
}
