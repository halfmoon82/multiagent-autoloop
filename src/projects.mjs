import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, openSync, readSync, closeSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir as readdirAsync } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DetourError, withStateLockAsync } from './detour.mjs';
import { isTerminal } from './dag-run.mjs';

export const APPROVED_PROJECTS_FILE = 'approved-projects.json';
export const MAX_SCAN_DIRS = 400;
export const MAX_SCAN_MS = 800;
const SAFE_HOME_MAX_DEPTH = 3;
const SAFE_HOME_CODE_DIRS = Object.freeze([
  'Projects', 'Developer', 'Code', 'Workspace', 'Workspaces', 'repos', 'src', 'Documents',
]);
const HOME_HARD_EXCLUDED_DIRS = Object.freeze([
  'Desktop', 'Library', 'Downloads', 'Pictures', 'Movies', 'Music', '.Trash', 'Mobile Documents',
]);
const EXTERNAL_VOLUME_PREFIXES = Object.freeze(['/Volumes', '/Network', '/media', '/mnt', '/run/media']);
const CANDIDATE_CACHE_TTL_MS = 10 * 60 * 1000;
const CANDIDATE_CACHE_MAX = 1000;
const candidatePathCache = new Map();
const inFlightCandidateScans = new Map();
const APPROVED_SCHEMA = 1;
const CANDIDATE_KEY_RE = /^proj_[a-f0-9]{24}$/;
const MAX_DEPTH = 4;
const CACHE_TTL_MS = 30000;
let cache = { key: null, at: 0, value: [] };
let registryMutationSeq = 0;
const SKIP_DIRS = new Set(['node_modules', 'Library', 'Pods', 'vendor']);
// 运行目录内的控制面运行态子目录：即便测试把 projectRoots 指到 runtimeHome，也绝不当作业务项目迁入。
const RUNTIME_INTERNAL_DIRS = new Set(['app', 'dag-mirrors', 'console-sessions', 'worker', 'source-audits', 'dag-runs', '.worktrees']);
// 临时产物命名约定：探针/排练/工作流状态目录与标记待删的目录不是可调度项目
const JUNK_NAME = /(待删|-(workflow-state|probe|rehearsal)(-r\d+)?$)/;
// Agent 按时间戳建的临时工作区目录：2026-08-17 或 2026-10-08-10-01-17（WorkBuddy 等）。
const DATED_DIR = /^\d{4}-\d{2}-\d{2}(-\d{2}-\d{2}-\d{2})?$/;
const WORKTREES_SEG_RE = /(?:^|[\\/])\.worktrees(?:[\\/]|$)/;

export class ApprovedProjectsError extends Error {
  constructor(message, { status = 400, code = 'APPROVED_PROJECTS_ERROR' } = {}) {
    super(message);
    this.name = 'ApprovedProjectsError';
    this.status = status;
    this.code = code;
  }
}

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
// 与 dag-wiring.mjs 同口径的控制台安装特征
function hasConsoleInstallSignature(dir) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!['multiagent-autoloop', 'nomoto'].includes(pkg?.name)) return false;
    return existsSync(path.join(dir, 'src', 'server.mjs')) || existsSync(path.join(dir, 'scripts', 'sched-action.mjs'));
  } catch { return false; }
}
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

function isValidGitWorkspace(dir) {
  try {
    if (typeof dir !== 'string' || !path.isAbsolute(dir) || /[\x00-\x1f\x7f]/.test(dir)) return false;
    const cwd = realpathSync.native(dir);
    if (!statSync(cwd).isDirectory()) return false;
    const marker = path.join(cwd, '.git');
    const stat = statSync(marker);
    if (stat.isDirectory()) return true;
    if (!stat.isFile()) return false;
    return /^gitdir:\s*[^\r\n]+/.test(readFileSync(marker, 'utf8'));
  } catch {
    return false;
  }
}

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

export function invalidateProjectsCache() {
  cache = { key: null, at: 0, value: [] };
  registryMutationSeq += 1;
}

function resolveDefaultExclude({ home, root, exclude } = {}) {
  if (exclude !== undefined) return exclude;
  if (home !== undefined) return typeof home === 'string' && home.trim() ? [home.trim()] : [];
  if (root !== undefined) return typeof root === 'string' && root.trim() ? [root.trim()] : [];
  return [process.env.AGENT_AUTOLOOP_HOME];
}

function resolveRuntimeHome({ home, root, exclude } = {}) {
  let candidate = null;
  if (home !== undefined) {
    candidate = typeof home === 'string' ? home.trim() : null;
  } else if (root !== undefined) {
    candidate = typeof root === 'string' ? root.trim() : null;
  } else if (exclude !== undefined) {
    candidate = Array.isArray(exclude) && typeof exclude[0] === 'string' ? exclude[0].trim() : null;
  } else if (typeof process.env.AGENT_AUTOLOOP_HOME === 'string') {
    candidate = process.env.AGENT_AUTOLOOP_HOME.trim();
  }
  if (!candidate || /[\x00-\x1f\x7f]/.test(candidate) || !path.isAbsolute(candidate)) return null;
  try {
    return statSync(candidate).isDirectory() ? path.resolve(candidate) : null;
  } catch {
    return null;
  }
}

function resolveRootsFromInput(input = {}) {
  if (Array.isArray(input.roots)) return input.roots;
  if (Array.isArray(input.projectRoots)) return input.projectRoots;
  if (typeof input.projectsRoot === 'string' && input.projectsRoot.trim()) return [input.projectsRoot.trim()];
  return [];
}

function isRuntimeHomeSelfExcluded(runtimeHome, rootReals) {
  if (!runtimeHome) return false;
  const homeReal = realOf(path.resolve(runtimeHome));
  if (!rootReals.has(homeReal)) return true;
  if (rootReals.size > 1) return true;
  if (existsSync(path.join(runtimeHome, 'app'))) return true;
  return false;
}

function isExcludedByRuntime(dirPath, dirReal, runtimeHome, rootReals, excludedList) {
  if (runtimeHome) {
    const homeResolved = path.resolve(runtimeHome);
    const homeReal = realOf(homeResolved);
    if ((dirPath === homeResolved || dirReal === homeReal) && isRuntimeHomeSelfExcluded(runtimeHome, rootReals)) return true;
    const inExplicitSubRoot = [...rootReals].some(r => r !== homeReal && inside(dirReal, r));
    // 运行目录不是显式项目根时，其下全部目录一并排除；若是测试夹具显式把 root 或其非内部子目录设为项目根，仅排除控制面运行态子目录
    if (!rootReals.has(homeReal) && !inExplicitSubRoot) {
      if (inside(dirPath, homeResolved) || inside(dirReal, homeReal)) return true;
    } else if (dirPath !== homeResolved && dirReal !== homeReal && inside(dirReal, homeReal)) {
      const rel = path.relative(homeReal, dirReal);
      const top = rel.split(path.sep)[0];
      if (top && RUNTIME_INTERNAL_DIRS.has(top)) return true;
    }
  }
  return excludedList.some(ex => {
    if (runtimeHome && (ex === path.resolve(runtimeHome) || ex === realOf(runtimeHome))) return false;
    return inside(dirPath, ex) || inside(dirReal, ex);
  });
}

function scanRootsRepositories({ roots = [], runtimeHome = null, exclude = [], skipLinkedWorktrees = false } = {}) {
  const validRoots = roots.filter(item => typeof item === 'string' && item && !/[\x00-\x1f\x7f]/.test(item));
  const rootReals = new Set(validRoots.map(r => realOf(path.resolve(r))));
  const excludedList = [...new Set((Array.isArray(exclude) ? exclude : [])
    .filter(item => typeof item === 'string' && item)
    .flatMap(item => [path.resolve(item), realOf(item)]))];
  const found = new Map();

  const consider = (dir, depth, rootDir) => {
    if (!dir || /[\x00-\x1f\x7f]/.test(dir)) return false;
    if (JUNK_NAME.test(path.basename(dir))) return false;
    const key = path.resolve(dir);
    const real = realOf(key);
    if (runtimeHome && (key === path.resolve(runtimeHome) || real === realOf(runtimeHome)) && isRuntimeHomeSelfExcluded(runtimeHome, rootReals)) {
      // 若 runtimeHome 同时被设为扫描根（测试夹具），跳过自身但继续扫描其子目录
      return depth > 0;
    }
    if (isExcludedByRuntime(key, real, runtimeHome, rootReals, excludedList)) return true;
    if (!isValidGitWorkspace(key)) return false;
    const worktreeOf = depth > 0 ? linkedWorktreeMain(key) : null;
    if (skipLinkedWorktrees && worktreeOf && path.basename(rootDir) !== '.worktrees') return true;
    if (!found.has(real)) {
      found.set(real, {
        name: path.basename(key),
        path: key,
        aliases: [],
        rootDir,
        depth,
        ...(worktreeOf ? { worktreeOf } : {}),
      });
    } else if (found.get(real).path !== key && !found.get(real).aliases.includes(key)) {
      found.get(real).aliases.push(key);
    }
    return true;
  };

  const walk = (dir, depth, rootDir) => {
    if (depth > MAX_DEPTH || consider(dir, depth, rootDir)) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      if (DATED_DIR.test(entry.name)) continue;
      if (runtimeHome && realOf(dir) === realOf(runtimeHome) && RUNTIME_INTERNAL_DIRS.has(entry.name)) continue;
      walk(path.join(dir, entry.name), depth + 1, rootDir);
    }
  };

  for (const root of validRoots) {
    const resolvedRoot = path.resolve(root);
    walk(resolvedRoot, 0, resolvedRoot);
  }
  return { found, rootReals, excludedList };
}

function registryFilePath(runtimeHome) {
  return path.join(runtimeHome, APPROVED_PROJECTS_FILE);
}

function readRegistryUnlocked(runtimeHome) {
  const file = registryFilePath(runtimeHome);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const projects = Array.isArray(parsed?.projects)
      ? parsed.projects
        .filter(item => item && typeof item.path === 'string' && item.path.trim())
        .map(item => ({
          path: path.resolve(item.path),
          name: String(item.name || path.basename(item.path)).trim() || path.basename(item.path),
          aliases: Array.isArray(item.aliases) ? item.aliases.filter(a => typeof a === 'string' && a.trim()).map(a => path.resolve(a)) : [],
          source: ['migrated', 'created', 'imported'].includes(item.source) ? item.source : 'migrated',
          addedAt: typeof item.addedAt === 'string' ? item.addedAt : null,
        }))
      : [];
    const removed = Array.isArray(parsed?.removed)
      ? [...new Set(parsed.removed.filter(p => typeof p === 'string' && p.trim()).map(p => path.resolve(p)))]
      : [];
    return { schema: APPROVED_SCHEMA, updatedAt: parsed?.updatedAt || null, projects, removed };
  } catch {
    return { schema: APPROVED_SCHEMA, updatedAt: null, projects: [], removed: [] };
  }
}

function writeRegistryUnlocked(runtimeHome, { projects = [], removed = [] } = {}) {
  mkdirSync(runtimeHome, { recursive: true });
  const target = registryFilePath(runtimeHome);
  const tmpFile = `${target}.tmp-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
  const cleanRemoved = [...new Set((Array.isArray(removed) ? removed : []).filter(p => typeof p === 'string' && p.trim()).map(p => path.resolve(p)))];
  const payload = {
    schema: APPROVED_SCHEMA,
    updatedAt: new Date().toISOString(),
    projects: projects.map(item => ({
      path: path.resolve(item.path),
      name: String(item.name || path.basename(item.path)),
      aliases: Array.isArray(item.aliases) ? [...new Set(item.aliases.map(a => path.resolve(a)).filter(a => a !== path.resolve(item.path)))] : [],
      source: ['migrated', 'created', 'imported'].includes(item.source) ? item.source : 'imported',
      addedAt: item.addedAt || new Date().toISOString(),
    })),
    ...(cleanRemoved.length ? { removed: cleanRemoved } : {}),
  };
  try {
    writeFileSync(tmpFile, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmpFile, 0o600);
    renameSync(tmpFile, target);
  } catch (error) {
    try { if (existsSync(tmpFile)) unlinkSync(tmpFile); } catch { /* ignore */ }
    throw error;
  }
  invalidateProjectsCache();
  return payload;
}

function buildInitialMigrationProjects({ roots = [], rules = [], runtimeHome, exclude = [] }) {
  const { found, rootReals, excludedList } = scanRootsRepositories({ roots, runtimeHome, exclude });
  for (const rule of rules || []) {
    const cwd = rule?.cwd;
    if (!cwd || typeof cwd !== 'string' || /[\x00-\x1f\x7f]/.test(cwd)) continue;
    const key = path.resolve(cwd);
    if (JUNK_NAME.test(path.basename(key)) || DATED_DIR.test(path.basename(key))) continue;
    if (WORKTREES_SEG_RE.test(key) || linkedWorktreeMain(key)) continue;
    const real = realOf(key);
    if (isExcludedByRuntime(key, real, runtimeHome, rootReals, excludedList)) continue;
    if (!isValidGitWorkspace(key)) continue;
    const existing = found.get(real);
    if (!existing) {
      // roots 外的控制台仓库只是控制面规则（调度/动作执行）的运行目录，不是最初已批准的业务项目
      if (hasConsoleInstallSignature(key)) continue;
      found.set(real, { name: path.basename(key), path: key, aliases: [] });
      continue;
    }
    if (existing.path === key || existing.ruleOwned) continue;
    existing.aliases = [existing.path, ...(existing.aliases || []).filter(item => item !== key)];
    existing.path = key;
    existing.name = path.basename(key);
    existing.ruleOwned = true;
  }
  const now = new Date().toISOString();
  return [...found.values()]
    .filter(project => !project.worktreeOf || !found.has(project.worktreeOf))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.path.localeCompare(b.path))
    .map(project => ({
      path: project.path,
      name: project.name,
      aliases: project.aliases || [],
      source: 'migrated',
      addedAt: now,
    }));
}

// 只读视图：已落盘时直接读登记表，未落盘时仅在内存中计算初始快照，绝不取同步锁或写磁盘（保证 doctor / dryRun 零写入且持锁调用不死锁）。
function resolveEffectiveRegistry({ roots = [], rules = [], exclude = [], runtimeHome }) {
  const existing = readRegistryUnlocked(runtimeHome);
  if (existing) return existing;
  const projects = buildInitialMigrationProjects({ roots, rules, runtimeHome, exclude });
  return { schema: APPROVED_SCHEMA, updatedAt: null, projects, removed: [] };
}

/**
 * 异步状态锁内完成一次性升级迁移快照落盘（0600 原子写入）；已存在登记表时无锁直接返回。
 */
export async function ensureApprovedProjectsRegistry(config = {}, { rules = [], timeoutMs = 15000, bestEffort = false } = {}) {
  const roots = resolveRootsFromInput(config);
  const exclude = resolveDefaultExclude(config);
  const runtimeHome = resolveRuntimeHome({ home: config.home, root: config.root, exclude });
  if (!runtimeHome) return null;
  const existing = readRegistryUnlocked(runtimeHome);
  if (existing) return existing;
  const projects = buildInitialMigrationProjects({ roots, rules, runtimeHome, exclude });
  try {
    return await withStateLockAsync({ root: runtimeHome }, async () => {
      const again = readRegistryUnlocked(runtimeHome);
      if (again) return again;
      return writeRegistryUnlocked(runtimeHome, { projects, removed: [] });
    }, { timeoutMs });
  } catch (error) {
    if (bestEffort && error instanceof DetourError) return readRegistryUnlocked(runtimeHome);
    throw error;
  }
}

function materializeRegisteredProjects(registry, rules = []) {
  const byReal = new Map();
  const removedReals = new Set((registry?.removed || []).map(p => realOf(p)));
  for (const entry of registry?.projects || []) {
    if (!isValidGitWorkspace(entry.path)) continue;
    const real = realOf(entry.path);
    const existing = byReal.get(real);
    if (!existing) {
      const aliases = (entry.aliases || []).filter(a => a !== entry.path);
      byReal.set(real, {
        name: entry.name || path.basename(entry.path),
        path: entry.path,
        aliases,
        source: entry.source || 'migrated',
        ...(entry.addedAt ? { addedAt: entry.addedAt } : {}),
      });
    } else if (existing.path !== entry.path && !existing.aliases.includes(entry.path)) {
      existing.aliases.push(entry.path);
    }
  }
  // 自举控制面仓库特例：位于 projectRoots 外但已显式配置完整 dev+review dag.node.advance 规则且未被移出时保持可识别
  if (Array.isArray(rules) && rules.length) {
    const selfRoles = new Map();
    for (const rule of rules) {
      const cwd = rule?.cwd;
      const types = Array.isArray(rule?.when?.types) ? rule.when.types : [];
      const emits = Array.isArray(rule?.emits?.types) ? rule.emits.types : [];
      if (!cwd || typeof cwd !== 'string' || !emits.includes('dag.node.advance')) continue;
      for (const t of types) {
        if (typeof t !== 'string' || !t.startsWith('dag.')) continue;
        const role = t.endsWith('.dev') || /\.dev\.(light|standard|heavy)$/.test(t) ? 'dev'
          : (t.endsWith('.review') || /\.review\.(standard|heavy)$/.test(t) ? 'review' : null);
        if (!role) continue;
        const key = path.resolve(cwd);
        const set = selfRoles.get(key) || new Set();
        set.add(role);
        selfRoles.set(key, set);
      }
    }
    for (const [cwd, roles] of selfRoles) {
      if (!roles.has('dev') || !roles.has('review')) continue;
      const real = realOf(cwd);
      if (byReal.has(real) || removedReals.has(real) || removedReals.has(cwd)) continue;
      if (!isValidGitWorkspace(cwd) || !existsSync(path.join(cwd, 'src', 'server.mjs'))) continue;
      try {
        const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
        if (!['multiagent-autoloop', 'nomoto'].includes(pkg?.name)) continue;
      } catch { continue; }
      byReal.set(real, { name: path.basename(cwd), path: cwd, aliases: [], source: 'migrated' });
    }
  }
  // 规则里的软链接/旧路径若指向同一已登记仓库，记入 aliases 供前端归并，不再单列为重复项目。
  for (const rule of rules || []) {
    const cwd = rule?.cwd;
    if (!cwd || typeof cwd !== 'string' || /[\x00-\x1f\x7f]/.test(cwd)) continue;
    const key = path.resolve(cwd);
    if (!isValidGitWorkspace(key)) continue;
    const existing = byReal.get(realOf(key));
    if (existing && existing.path !== key && !existing.aliases.includes(key)) existing.aliases.push(key);
  }
  return [...byReal.values()]
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.path.localeCompare(b.path));
}

export function findRegisteredProject(config, { project, name } = {}) {
  if (!config.root) return null;
  const registry = readRegistryUnlocked(config.root);
  const projects = registry?.projects || [];
  let target;
  if (project) {
    target = projects.find(item => item.path === project || item.aliases.includes(project));
  } else {
    const named = projects.filter(item => item.name === name);
    const inCreateRoot = config.projectsRoot && named.find(item => path.dirname(item.path) === path.resolve(config.projectsRoot));
    target = inCreateRoot || (named.length === 1 ? named[0] : null);
  }
  return target && isValidGitWorkspace(target.path) ? target : null;
}

export function readRegisteredProjects(config, rules = []) {
  const registry = config.root ? readRegistryUnlocked(config.root) : null;
  return withMobileSummaries(materializeRegisteredProjects(registry, rules));
}

function candidateKeyFor(runtimeHome, realPath) {
  const digest = createHash('sha256')
    .update(`approved-project-candidate:v1:${runtimeHome || ''}\0${realPath}`)
    .digest('hex')
    .slice(0, 24);
  return `proj_${digest}`;
}

function candidateCacheSlot(runtimeHome, candidateKey) {
  return `${runtimeHome ? path.resolve(runtimeHome) : ''}\0${candidateKey}`;
}

function rememberCandidatePath(runtimeHome, candidateKey, entry) {
  const nowMs = Date.now();
  if (candidatePathCache.size >= CANDIDATE_CACHE_MAX) {
    for (const [k, v] of candidatePathCache) {
      if (v.expiresAt <= nowMs || candidatePathCache.size >= CANDIDATE_CACHE_MAX) {
        candidatePathCache.delete(k);
      }
      if (candidatePathCache.size < CANDIDATE_CACHE_MAX - 32) break;
    }
  }
  candidatePathCache.set(candidateCacheSlot(runtimeHome, candidateKey), {
    realPath: entry.realPath,
    path: entry.path,
    name: entry.name,
    userHome: entry.userHome || null,
    allowedRoots: entry.allowedRoots || [],
    expiresAt: nowMs + CANDIDATE_CACHE_TTL_MS,
  });
}

function lookupCandidatePath(runtimeHome, candidateKey) {
  const key = candidateCacheSlot(runtimeHome, candidateKey);
  const hit = candidatePathCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    candidatePathCache.delete(key);
    return null;
  }
  return hit;
}

function resolveScanUserHome(options = {}) {
  if (options.userHome === null || options.userHome === false) return null;
  // 显式无运行目录（home: null，如无 root 的隔离测试服务）不回退扫描宿主机真实主目录，除非显式指定 userHome
  if (options.userHome === undefined && options.home === null) return null;
  const raw = typeof options.userHome === 'string' && options.userHome.trim()
    ? options.userHome.trim()
    : (typeof process.env.AUTOLOOP_USER_HOME === 'string' && process.env.AUTOLOOP_USER_HOME.trim()
      ? process.env.AUTOLOOP_USER_HOME.trim()
      : homedir());
  if (!raw || /[\x00-\x1f\x7f]/.test(raw) || !path.isAbsolute(raw)) return null;
  try {
    return statSync(raw).isDirectory() ? path.resolve(raw) : null;
  } catch {
    return null;
  }
}

function buildHardExclusionChecker({ userHome = null, configuredRoots = [], allowedToolRoots = [] } = {}) {
  const explicitAllowed = [...configuredRoots, ...allowedToolRoots]
    .filter(p => typeof p === 'string' && p && !/[\x00-\x1f\x7f]/.test(p) && path.isAbsolute(p))
    .flatMap(p => [path.resolve(p), realOf(path.resolve(p))]);
  const userHomeVariants = userHome ? [path.resolve(userHome), realOf(path.resolve(userHome))] : [];
  const forbiddenHomePrefixes = [];
  for (const uh of userHomeVariants) {
    for (const sub of HOME_HARD_EXCLUDED_DIRS) {
      forbiddenHomePrefixes.push(path.join(uh, sub));
    }
  }
  const tmpRoots = [...new Set([tmpdir(), '/tmp', '/private/tmp', '/var/folders', '/private/var/folders'].filter(Boolean).flatMap(p => [path.resolve(p), realOf(p)]))];

  const isLexicalExcluded = targetPath => {
    if (!targetPath || /[\x00-\x1f\x7f]/.test(targetPath) || !path.isAbsolute(targetPath)) return true;
    const resolved = path.resolve(targetPath);
    if (forbiddenHomePrefixes.some(prefix => inside(resolved, prefix))) return true;
    if (EXTERNAL_VOLUME_PREFIXES.some(vol => inside(resolved, vol)) && !explicitAllowed.some(root => inside(resolved, root))) {
      return true;
    }
    const inAllowedOrUserHome = explicitAllowed.some(root => inside(resolved, root))
      || userHomeVariants.some(uh => inside(resolved, uh));
    if (!inAllowedOrUserHome && tmpRoots.some(tr => inside(resolved, tr))) {
      return true;
    }
    return false;
  };

  const isRealExcluded = realPath => isLexicalExcluded(realPath);

  return { isLexicalExcluded, isRealExcluded };
}

function readHeadUtf8(filePath, maxBytes = 16384) {
  let fd = null;
  try {
    const lst = lstatSync(filePath);
    if (!lst.isFile() || lst.size <= 0) return '';
    fd = openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(Math.min(maxBytes, lst.size));
    const bytes = readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, bytes).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== null) { try { closeSync(fd); } catch { /* ignore */ } }
  }
}

function collectJsonPathHints(value, out, depth = 0) {
  if (depth > 4 || value == null || out.size >= 120) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 1 && trimmed.length < 1024 && !/[\x00-\x1f\x7f]/.test(trimmed) && path.isAbsolute(trimmed)) {
      out.add(trimmed);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 80)) collectJsonPathHints(item, out, depth + 1);
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (['cwd', 'path', 'projectPath', 'originalPath', 'workspace', 'root', 'projects', 'active-workspace-roots', 'electron-saved-workspace-roots', 'entries'].includes(k) || depth <= 1) {
        collectJsonPathHints(v, out, depth + 1);
      }
    }
  }
}

function extractToolRecordedPaths({ userHome, hardExclusion, overBudget, visitDir }, readDirFn) {
  const hints = new Set();

  // 1) ~/.codex 只读工作区记录（config.toml 的 [projects."..."] 与全局状态工作区列表，绝不读凭据字段）
  const codexDir = path.join(userHome, '.codex');
  const canReadCodex = !hardExclusion.isRealExcluded(realOf(codexDir)) && visitDir();
  const codexToml = canReadCodex ? readHeadUtf8(path.join(codexDir, 'config.toml'), 262144) : '';
  if (codexToml) {
    for (const match of codexToml.matchAll(/^\s*\[projects\.(?:"([^"\r\n]+)"|'([^'\r\n]+)')\]/gm)) {
      if (overBudget() || hints.size >= 120) break;
      const p = (match[1] || match[2] || '').trim();
      if (p && path.isAbsolute(p)) hints.add(p);
    }
  }
  for (const jsonName of ['.codex-global-state.json', 'projects.json', 'workspaces.json']) {
    if (!canReadCodex || overBudget() || hints.size >= 120) break;
    const raw = readHeadUtf8(path.join(codexDir, jsonName), 262144);
    if (!raw) continue;
    try { collectJsonPathHints(JSON.parse(raw), hints); } catch { /* ignore malformed */ }
  }

  // 2) ~/.claude/projects 只读记录
  const claudeProjectsDir = path.join(userHome, '.claude', 'projects');
  if (!overBudget()) {
    const entries = readDirFn(claudeProjectsDir);
    if (entries) {
      for (const entry of entries.slice(0, 80)) {
        if (overBudget() || hints.size >= 120) break;
        const full = path.join(claudeProjectsDir, entry.name);
        if (entry.isSymbolicLink?.()) {
          try {
            const target = realpathSync.native(full);
            if (!inside(target, path.join(userHome, '.claude'))) hints.add(target);
          } catch { /* ignore broken link */ }
        }
        if (entry.isFile?.() && /\.(?:json|jsonl)$/i.test(entry.name)) {
          const head = readHeadUtf8(full, 16384);
          for (const line of head.split('\n').slice(0, 5)) {
            if (!line.trim()) continue;
            try { collectJsonPathHints(JSON.parse(line), hints); } catch { /* ignore */ }
          }
          try { collectJsonPathHints(JSON.parse(head), hints); } catch { /* ignore */ }
          continue;
        }
        if (entry.isDirectory?.()) {
          const subEntries = readDirFn(full);
          if (!subEntries) continue;
          let inspected = 0;
          for (const sub of subEntries) {
            if (inspected >= 4 || overBudget() || hints.size >= 120) break;
            if (!sub.isFile?.() || !/\.(?:json|jsonl)$/i.test(sub.name)) continue;
            inspected += 1;
            const head = readHeadUtf8(path.join(full, sub.name), 16384);
            try {
              collectJsonPathHints(JSON.parse(head), hints);
              continue;
            } catch { /* try jsonl lines */ }
            for (const line of head.split('\n').slice(0, 5)) {
              if (!line.trim()) continue;
              try { collectJsonPathHints(JSON.parse(line), hints); } catch { /* ignore */ }
            }
          }
        }
      }
    }
  }
  return [...hints];
}

function locationHintFor(projectPath, rootInfo, userHome) {
  if (rootInfo?.kind === 'configured' && rootInfo.rootDir) {
    const rel = path.relative(rootInfo.rootDir, projectPath);
    const parts = rel.split(path.sep).filter(Boolean);
    if (parts.length > 1) return `位于已配置项目根目录（${parts.slice(0, -1).join('/')}） · 本地 Git 仓库`;
    return '位于已配置项目根目录 · 本地 Git 仓库';
  }
  if (userHome && inside(projectPath, userHome)) {
    const rel = path.relative(userHome, projectPath).split(path.sep).filter(Boolean).join('/');
    if (rel) return `${rel} · 本地 Git 仓库`;
  }
  if (rootInfo?.kind === 'tool') return '本地编码工作区记录 · 本地 Git 仓库';
  return '本地 Git 仓库';
}

function createScanContext(options = {}) {
  const startedAt = performance.now();
  const baseRoots = resolveRootsFromInput(options);
  const extraProjectsRoot = typeof options.projectsRoot === 'string' && options.projectsRoot.trim()
    ? [options.projectsRoot.trim()]
    : [];
  const configuredRoots = [...new Set([...baseRoots, ...extraProjectsRoot]
    .filter(item => typeof item === 'string' && item.trim() && !/[\x00-\x1f\x7f]/.test(item) && path.isAbsolute(item.trim()))
    .map(item => path.resolve(item.trim())))];
  const exclude = resolveDefaultExclude(options);
  const runtimeHome = resolveRuntimeHome({ home: options.home, root: options.root, exclude });
  const userHome = resolveScanUserHome(options);
  const allowedToolRoots = Array.isArray(options.allowedToolRoots) ? options.allowedToolRoots : [];
  const rules = Array.isArray(options.rules) ? options.rules : [];

  const registry = runtimeHome ? readRegistryUnlocked(runtimeHome) : null;
  const legacyRoots = new Set(baseRoots.filter(root => typeof root === 'string' && path.isAbsolute(root)).map(root => path.resolve(root)));
  const registeredProjects = materializeRegisteredProjects(registry, rules);
  const registeredReals = new Set(registeredProjects.map(item => realOf(item.path)));
  const rootReals = new Set(configuredRoots.map(r => realOf(r)));
  const excludedList = [...new Set((Array.isArray(exclude) ? exclude : [])
    .filter(item => typeof item === 'string' && item)
    .flatMap(item => [path.resolve(item), realOf(item)]))];
  const hardExclusion = buildHardExclusionChecker({ userHome, configuredRoots, allowedToolRoots });

  const stats = {
    visitedDirs: 0,
    maxDirs: MAX_SCAN_DIRS,
    elapsedMs: 0,
    maxMs: MAX_SCAN_MS,
    skippedPermissionCount: 0,
  };
  let truncated = false;
  const found = new Map();
  const sourceRoots = [...rootReals, ...(userHome ? [realOf(userHome)] : [])];
  const remainingMs = () => MAX_SCAN_MS - (performance.now() - startedAt);

  const overBudget = () => {
    if (truncated) return true;
    if (stats.visitedDirs >= MAX_SCAN_DIRS || remainingMs() <= 0) {
      truncated = true;
      return true;
    }
    return false;
  };

  const considerGitCandidate = (dir, depth, rootInfo) => {
    if (!dir || /[\x00-\x1f\x7f]/.test(dir)) return false;
    const key = path.resolve(dir);
    const base = path.basename(key);
    if (JUNK_NAME.test(base) || DATED_DIR.test(base)) return false;
    if (hardExclusion.isLexicalExcluded(key)) return true;
    const real = realOf(key);
    if (hardExclusion.isRealExcluded(real)) return true;
    const sourceRoot = sourceRoots.find(root => inside(real, root));
    if (WORKTREES_SEG_RE.test(sourceRoot ? path.relative(sourceRoot, real) : real)) return true;
    if (runtimeHome && (key === path.resolve(runtimeHome) || real === realOf(runtimeHome)) && isRuntimeHomeSelfExcluded(runtimeHome, rootReals)) {
      return depth > 0;
    }
    if (isExcludedByRuntime(key, real, runtimeHome, rootReals, excludedList)) return true;
    if (depth < (rootInfo.minDepth || 0)) return false;
    try {
      if (resolveProjectWorkspace(key) !== real) return true;
    } catch {
      return false;
    }
    const worktreeOf = linkedWorktreeMain(key);
    if (worktreeOf) return true;
    // A fresh registry will migrate configured roots and rule-owned repositories.
    if (runtimeHome && !registry && (legacyRoots.has(rootInfo.rootDir) || rootInfo.kind === 'rule')) return true;
    if (rootInfo.kind === 'rule' && hasConsoleInstallSignature(key) && !configuredRoots.some(r => inside(key, r) || inside(real, realOf(r)))) {
      return true;
    }
    if (!found.has(real)) {
      found.set(real, {
        name: path.basename(key),
        path: key,
        realPath: real,
        rootInfo,
      });
    }
    return true;
  };

  const scanTargets = [];
  const seenRoots = new Set();
  for (const rootDir of configuredRoots) {
    if (hardExclusion.isLexicalExcluded(rootDir)) continue;
    seenRoots.add(rootDir);
    scanTargets.push({ rootDir, maxDepth: MAX_DEPTH, minDepth: 0, kind: 'configured' });
  }
  if (userHome) {
    for (const sub of SAFE_HOME_CODE_DIRS) {
      const safeDir = path.join(userHome, sub);
      if (seenRoots.has(safeDir) || hardExclusion.isLexicalExcluded(safeDir)) continue;
      if (!existsSync(safeDir)) continue;
      seenRoots.add(safeDir);
      scanTargets.push({ rootDir: safeDir, maxDepth: SAFE_HOME_MAX_DEPTH, minDepth: 1, kind: 'safe-home' });
    }
  }

  const finalize = () => {
    stats.elapsedMs = Math.round(performance.now() - startedAt);
    if (remainingMs() <= 0) truncated = true;
    const candidates = [...found.values()]
      .filter(project => !registeredReals.has(project.realPath))
      .map(project => {
        const candidateKey = candidateKeyFor(runtimeHome, project.realPath);
        rememberCandidatePath(runtimeHome, candidateKey, {
          realPath: project.realPath,
          path: project.path,
          name: project.name,
          userHome,
          allowedRoots: [...configuredRoots, ...allowedToolRoots],
        });
        return {
          candidateKey,
          name: project.name,
          path: project.path,
          locationHint: locationHintFor(project.path, project.rootInfo, userHome),
          alreadyRegistered: false,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.path.localeCompare(b.path));
    return {
      candidates,
      truncated,
      scanStats: { ...stats },
    };
  };

  return {
    userHome,
    rules,
    runtimeHome,
    hardExclusion,
    stats,
    overBudget,
    remainingMs,
    visitDir: () => {
      if (overBudget()) return false;
      stats.visitedDirs += 1;
      return true;
    },
    considerGitCandidate,
    scanTargets,
    finalize,
    markTruncated: () => { truncated = true; },
  };
}

function considerRecordedHint(rawHint, kind, ctx) {
  if (!rawHint || typeof rawHint !== 'string' || /[\x00-\x1f\x7f]/.test(rawHint) || !path.isAbsolute(rawHint)) return;
  let cur = path.resolve(rawHint);
  for (let up = 0; up <= 2; up += 1) {
    if (ctx.hardExclusion.isLexicalExcluded(cur)) return;
    if (ctx.userHome && cur === ctx.userHome) return;
    const parent = path.dirname(cur);
    if (parent === cur) return;
    if (!ctx.visitDir()) return;
    if (ctx.considerGitCandidate(cur, 0, { kind, minDepth: 0 })) return;
    cur = parent;
  }
}

/**
 * shortcut: 按需有界只读扫描（<= 400 目录 / <= 800ms），不启全盘 fs.watch 常驻监听；当本机单工作区目录超 400 层宽树时按项目根目录细分配置升级。
 * 只读扫描配置根目录、用户主目录安全代码目录、rules 与本地编码工具记录中的未纳入本地 Git 仓库。
 */
export function scanProjectCandidates(options = {}) {
  const ctx = createScanContext(options);
  const readdirFn = typeof options.readdirImpl === 'function' ? options.readdirImpl : readdirSync;

  const readDir = dir => {
    if (ctx.hardExclusion.isLexicalExcluded(dir) || ctx.hardExclusion.isRealExcluded(realOf(dir))) return null;
    try {
      return readdirFn(dir, { withFileTypes: true });
    } catch (error) {
      if (!error?.code) throw error;
      if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOENT') {
        ctx.stats.skippedPermissionCount += 1;
      }
      return null;
    }
  };

  const walk = (dir, depth, target) => {
    if (depth > target.maxDepth) return;
    if (ctx.hardExclusion.isLexicalExcluded(dir)) return;
    if (!ctx.visitDir()) return;
    if (ctx.considerGitCandidate(dir, depth, target)) return;
    if (depth === target.maxDepth) return;
    const entries = readDir(dir);
    if (!entries) return;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
      if (DATED_DIR.test(entry.name) || JUNK_NAME.test(entry.name)) continue;
      if (ctx.overBudget()) return;
      if (ctx.runtimeHome && realOf(dir) === realOf(ctx.runtimeHome) && RUNTIME_INTERNAL_DIRS.has(entry.name)) continue;
      const child = path.join(dir, entry.name);
      if (ctx.hardExclusion.isLexicalExcluded(child)) continue;
      walk(child, depth + 1, target);
    }
  };

  for (const target of ctx.scanTargets) {
    if (ctx.overBudget()) break;
    walk(target.rootDir, 0, target);
  }

  if (ctx.rules.length && !ctx.overBudget()) {
    for (const rule of ctx.rules) {
      if (ctx.overBudget()) break;
      if (typeof rule?.cwd === 'string') considerRecordedHint(rule.cwd, 'rule', ctx);
    }
  }
  if (ctx.userHome && !ctx.overBudget()) {
    const toolPaths = extractToolRecordedPaths(ctx, dir => ctx.visitDir() ? readDir(dir) : null);
    for (const hint of toolPaths) {
      if (ctx.overBudget()) break;
      considerRecordedHint(hint, 'tool', ctx);
    }
  }

  return ctx.finalize();
}

/**
 * 进程内同源单飞异步候选扫描（HTTP 路由使用：并发重复点击「扫描本地项目」共享同一轮有界遍历且不阻塞事件循环）。
 */
export function scanProjectCandidatesSingleFlight(options = {}) {
  const roots = resolveRootsFromInput(options);
  const exclude = resolveDefaultExclude(options);
  const runtimeHome = resolveRuntimeHome({ home: options.home, root: options.root, exclude });
  const userHome = resolveScanUserHome(options);
  const flightKey = JSON.stringify({
    seq: registryMutationSeq,
    runtimeHome: runtimeHome || '',
    roots: roots.map(r => String(r || '')).sort(),
    projectsRoot: String(options.projectsRoot || ''),
    userHome: userHome || '',
  });
  if (inFlightCandidateScans.has(flightKey)) {
    return inFlightCandidateScans.get(flightKey);
  }

  const run = (async () => {
    const ctx = createScanContext(options);
    const asyncReaddir = typeof options.asyncReaddirImpl === 'function' ? options.asyncReaddirImpl : readdirAsync;

    const readDirAsync = async dir => {
      if (ctx.hardExclusion.isLexicalExcluded(dir) || ctx.hardExclusion.isRealExcluded(realOf(dir))) return null;
      let timer;
      try {
        return await Promise.race([
          asyncReaddir(dir, { withFileTypes: true }),
          new Promise(resolve => {
            timer = setTimeout(() => {
              ctx.markTruncated();
              resolve(null);
            }, Math.max(0, ctx.remainingMs()));
          }),
        ]);
      } catch (error) {
        if (!error?.code) throw error;
        if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOENT') {
          ctx.stats.skippedPermissionCount += 1;
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    };

    const walkAsync = async (dir, depth, target) => {
      if (depth > target.maxDepth) return;
      if (ctx.hardExclusion.isLexicalExcluded(dir)) return;
      if (!ctx.visitDir()) return;
      if (ctx.considerGitCandidate(dir, depth, target)) return;
      if (depth === target.maxDepth) return;
      const entries = await readDirAsync(dir);
      if (!entries) return;
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
        if (DATED_DIR.test(entry.name) || JUNK_NAME.test(entry.name)) continue;
        if (ctx.overBudget()) return;
        if (ctx.runtimeHome && realOf(dir) === realOf(ctx.runtimeHome) && RUNTIME_INTERNAL_DIRS.has(entry.name)) continue;
        const child = path.join(dir, entry.name);
        if (ctx.hardExclusion.isLexicalExcluded(child)) continue;
        await walkAsync(child, depth + 1, target);
      }
    };

    for (const target of ctx.scanTargets) {
      if (ctx.overBudget()) break;
      await walkAsync(target.rootDir, 0, target);
    }

    if (ctx.rules.length && !ctx.overBudget()) {
      for (const rule of ctx.rules) {
        if (ctx.overBudget()) break;
        if (typeof rule?.cwd === 'string') considerRecordedHint(rule.cwd, 'rule', ctx);
      }
    }
    if (ctx.userHome && !ctx.overBudget()) {
      const syncReadDirForTools = dir => {
        if (!ctx.visitDir() || ctx.hardExclusion.isLexicalExcluded(dir) || ctx.hardExclusion.isRealExcluded(realOf(dir))) return null;
        try {
          return readdirSync(dir, { withFileTypes: true });
        } catch (error) {
          if (!error?.code) throw error;
          if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'ENOENT') {
            ctx.stats.skippedPermissionCount += 1;
          }
          return null;
        }
      };
      const toolPaths = extractToolRecordedPaths(ctx, syncReadDirForTools);
      for (const hint of toolPaths) {
        if (ctx.overBudget()) break;
        considerRecordedHint(hint, 'tool', ctx);
      }
    }

    return ctx.finalize();
  })();

  inFlightCandidateScans.set(flightKey, run);
  return run.finally(() => {
    if (inFlightCandidateScans.get(flightKey) === run) {
      inFlightCandidateScans.delete(flightKey);
    }
  });
}

/**
 * 在状态锁内将候选键或新建项目路径写入 approved-projects.json（0600 原子替换）。
 * 锁内只对预解析真实路径做 Git 工作区与排除校验，绝不在状态锁内重跑 400 目录遍历。
 */
export async function registerApprovedProjects(config = {}, pathsOrKeys = [], { source = 'imported', onlyCandidateKeys = false, rules = [] } = {}) {
  const roots = resolveRootsFromInput(config);
  const exclude = resolveDefaultExclude(config);
  const runtimeHome = resolveRuntimeHome({ home: config.home, root: config.root, exclude });
  if (!runtimeHome) {
    throw new ApprovedProjectsError('未配置控制台运行目录，无法写入项目登记表', { status: 503, code: 'RUNTIME_HOME_MISSING' });
  }
  if (!Array.isArray(pathsOrKeys) || !pathsOrKeys.length || pathsOrKeys.length > 200) {
    throw new ApprovedProjectsError('请选择至少一个要加入的候选项目', { status: 400, code: 'INVALID_CANDIDATES' });
  }
  const normalizedSource = ['migrated', 'created', 'imported'].includes(source) ? source : 'imported';

  // 锁外完成首次迁移（若尚未落盘）与候选键预解析，确保状态锁内严格零目录树遍历
  if (!existsSync(registryFilePath(runtimeHome))) {
    await ensureApprovedProjectsRegistry(config, { rules });
  }

  const preResolved = [];
  for (const rawItem of pathsOrKeys) {
    if (typeof rawItem !== 'string' || !rawItem.trim() || /[\x00-\x1f\x7f]/.test(rawItem)) {
      throw new ApprovedProjectsError('候选项目标识不合法', { status: 400, code: 'INVALID_CANDIDATE_KEY' });
    }
    const token = rawItem.trim();
    if (CANDIDATE_KEY_RE.test(token)) {
      const cached = lookupCandidatePath(runtimeHome, token);
      if (!cached) {
        throw new ApprovedProjectsError('候选项目不存在或已失效，请重新扫描后再勾选', { status: 400, code: 'CANDIDATE_NOT_FOUND' });
      }
      preResolved.push({ kind: 'candidate', token, cached });
    } else if (onlyCandidateKeys || !path.isAbsolute(token)) {
      throw new ApprovedProjectsError('候选项目不存在或已失效，请重新扫描后再勾选', { status: 400, code: 'CANDIDATE_NOT_FOUND' });
    } else {
      preResolved.push({ kind: 'path', token });
    }
  }

  return withStateLockAsync({ root: runtimeHome }, async () => {
    const registry = readRegistryUnlocked(runtimeHome) || { schema: APPROVED_SCHEMA, updatedAt: null, projects: [], removed: [] };
    const existingList = [...registry.projects];
    const byReal = new Map(existingList.map(item => [realOf(item.path), item]));

    const added = [];
    const skipped = [];
    const removedSet = new Set(registry.removed || []);
    const now = new Date().toISOString();

    for (const item of preResolved) {
      let resolvedPath = null;
      let resolvedName = null;
      let real = null;

      if (item.kind === 'candidate') {
        const { cached, token } = item;
        const checker = buildHardExclusionChecker({
          userHome: cached.userHome,
          configuredRoots: roots,
          allowedToolRoots: cached.allowedRoots,
        });
        if (checker.isLexicalExcluded(cached.path) || checker.isRealExcluded(cached.realPath)) {
          throw new ApprovedProjectsError('候选项目位于受保护系统目录，拒绝导入', { status: 400, code: 'INVALID_PROJECT_PATH' });
        }
        try {
          real = resolveProjectWorkspace(cached.path);
        } catch {
          throw new ApprovedProjectsError('候选项目不存在或已失效，请重新扫描后再勾选', { status: 400, code: 'CANDIDATE_NOT_FOUND' });
        }
        if (candidateKeyFor(runtimeHome, real) !== token || checker.isRealExcluded(real)) {
          throw new ApprovedProjectsError('候选项目路径已变化，请重新扫描后再勾选', { status: 400, code: 'CANDIDATE_NOT_FOUND' });
        }
        resolvedPath = path.resolve(cached.path);
        resolvedName = cached.name || path.basename(resolvedPath);
      } else {
        try {
          real = resolveProjectWorkspace(item.token);
        } catch (error) {
          throw new ApprovedProjectsError(error.message, { status: 400, code: 'INVALID_PROJECT_PATH' });
        }
        resolvedPath = path.resolve(item.token);
        resolvedName = path.basename(resolvedPath);
      }

      if (resolvedPath === path.resolve(runtimeHome) || real === realOf(runtimeHome)) {
        throw new ApprovedProjectsError('控制台运行目录自身不能登记为业务项目', { status: 400, code: 'RUNTIME_HOME_REJECTED' });
      }
      if ((WORKTREES_SEG_RE.test(resolvedPath) || WORKTREES_SEG_RE.test(real)) && linkedWorktreeMain(resolvedPath)) {
        throw new ApprovedProjectsError('禁止直接将 .worktrees 链接副本登记为独立项目', { status: 400, code: 'WORKTREE_REJECTED' });
      }

      removedSet.delete(resolvedPath);
      removedSet.delete(real);

      const already = byReal.get(real);
      if (already) {
        if (normalizedSource === 'created' && already.source === 'migrated') {
          already.source = 'created';
        }
        skipped.push({ path: already.path, name: already.name });
        continue;
      }
      const record = {
        path: resolvedPath,
        name: resolvedName || path.basename(resolvedPath),
        aliases: [],
        source: normalizedSource,
        addedAt: now,
      };
      existingList.push(record);
      byReal.set(real, record);
      added.push(record);
    }

    const saved = writeRegistryUnlocked(runtimeHome, { projects: existingList, removed: [...removedSet] });
    return {
      added: added.map(p => ({ name: p.name, path: p.path, source: p.source })),
      skipped,
      projects: withMobileSummaries(materializeRegisteredProjects(saved)),
    };
  });
}

/**
 * 在状态锁内从 approved-projects.json 取消登记指定项目。
 * 铁律：只更新登记表 JSON，绝不删除或改动目标项目磁盘目录、文件、.git 或远端仓库。
 */
export async function unregisterApprovedProject(config = {}, projectIdOrPath) {
  const roots = resolveRootsFromInput(config);
  const exclude = resolveDefaultExclude(config);
  const runtimeHome = resolveRuntimeHome({ home: config.home, root: config.root, exclude });
  if (!runtimeHome) {
    throw new ApprovedProjectsError('未配置控制台运行目录，无法修改项目登记表', { status: 503, code: 'RUNTIME_HOME_MISSING' });
  }
  const wanted = typeof projectIdOrPath === 'string' ? projectIdOrPath.trim() : '';
  if (!wanted || /[\x00-\x1f\x7f]/.test(wanted)) {
    throw new ApprovedProjectsError('缺少要移出的项目标识', { status: 400, code: 'INVALID_PROJECT_ID' });
  }
  return withStateLockAsync({ root: runtimeHome }, async () => {
    let registry = readRegistryUnlocked(runtimeHome);
    if (!registry) {
      const initial = buildInitialMigrationProjects({ roots, rules: [], runtimeHome, exclude });
      registry = writeRegistryUnlocked(runtimeHome, { projects: initial, removed: [] });
    }
    const resolvedWanted = path.resolve(wanted);
    const wantedReal = realOf(resolvedWanted);
    const index = registry.projects.findIndex(entry =>
      entry.path === resolvedWanted
      || (entry.aliases || []).includes(resolvedWanted)
      || realOf(entry.path) === wantedReal,
    );
    if (index === -1) {
      throw new ApprovedProjectsError('该项目不在已登记项目列表中', { status: 404, code: 'PROJECT_NOT_REGISTERED' });
    }
    const [removedEntry] = registry.projects.splice(index, 1);
    const nextProjects = registry.projects;
    const removedPaths = new Set(registry.removed || []);
    removedPaths.add(removedEntry.path);
    removedPaths.add(realOf(removedEntry.path));
    for (const alias of removedEntry.aliases || []) removedPaths.add(alias);
    const saved = writeRegistryUnlocked(runtimeHome, { projects: nextProjects, removed: [...removedPaths] });
    return {
      removed: { name: removedEntry.name, path: removedEntry.path, source: removedEntry.source },
      projects: withMobileSummaries(materializeRegisteredProjects(saved)),
    };
  });
}

/**
 * 返回已显式移出或未批准的本地 Git 规则目录列表，供前端顶栏筛选器过滤历史记录回流。
 */
export function readExcludedProjectPaths(config = {}, rules = []) {
  const exclude = resolveDefaultExclude(config);
  const runtimeHome = resolveRuntimeHome({ home: config.home, root: config.root, exclude });
  if (!runtimeHome) return [];
  const registry = readRegistryUnlocked(runtimeHome);
  if (!registry) return [];
  const approvedReals = new Set(registry.projects.map(p => realOf(p.path)));
  const excluded = new Set((registry.removed || []).filter(p => !approvedReals.has(realOf(p))));
  for (const rule of rules || []) {
    const cwd = rule?.cwd;
    if (!cwd || typeof cwd !== 'string' || /[\x00-\x1f\x7f]/.test(cwd)) continue;
    const key = path.resolve(cwd);
    if (!isValidGitWorkspace(key)) continue;
    const real = realOf(key);
    if (!approvedReals.has(real)) {
      excluded.add(key);
      excluded.add(real);
    }
  }
  return [...excluded];
}

/**
 * 统计各已登记项目当前的在途 DAG run 数与未关闭会话数（供候选/管理列表展示及移出前 409 在途提醒）。
 */
export async function collectProjectActivityMap(projects = [], { dagService, schedulingSessions } = {}) {
  const list = Array.isArray(projects) ? projects : [];
  const stats = new Map(list.map(p => [p.path, { activeDagRuns: 0, activeSessions: 0, activeSchedulingSessions: 0 }]));
  if (!list.length) return stats;

  try {
    const snapshot = await dagService?.readSnapshot?.() || dagService;
    const runs = typeof snapshot?.listSlim === 'function'
      ? snapshot.listSlim()
      : (typeof snapshot?.list === 'function' ? snapshot.list() : []);
    for (const run of Array.isArray(runs) ? runs : []) {
      if (!run || run.parentRunId || isTerminal(run.status)) continue;
      const hit = findProject(list, run.project);
      if (hit) stats.get(hit.path).activeDagRuns += 1;
    }
    const creations = typeof dagService?.creations === 'function' ? dagService.creations() : [];
    for (const item of Array.isArray(creations) ? creations : []) {
      if (!item || ['done', 'failed'].includes(item.phase)) continue;
      const hit = findProject(list, item.project);
      if (hit) stats.get(hit.path).activeDagRuns += 1;
    }
  } catch { /* DAG 状态不可读时不阻断项目管理 */ }

  try {
    const rawSessions = typeof schedulingSessions?.list === 'function' ? await schedulingSessions.list() : [];
    const sessions = Array.isArray(rawSessions) ? rawSessions : (rawSessions?.sessions || []);
    for (const sess of sessions) {
      if (!sess || sess.status === 'closed') continue;
      const hit = findProject(list, sess.project || sess.cwd);
      if (!hit) continue;
      const entry = stats.get(hit.path);
      entry.activeSessions += 1;
      if ((sess.kind || 'scheduling') === 'scheduling') entry.activeSchedulingSessions += 1;
    }
  } catch { /* 会话列表不可读时不阻断项目管理 */ }

  return stats;
}

// exclude：不参与发现的目录（未显式传 home/root/exclude 时默认回退 AGENT_AUTOLOOP_HOME）。
export function discoverGitProjects(options = {}) {
  const { roots = [], rules = [], home, root } = options;
  const exclude = resolveDefaultExclude(options);
  const runtimeHome = resolveRuntimeHome({ home, root, exclude });
  if (runtimeHome) {
    const registry = resolveEffectiveRegistry({ roots, rules, exclude, runtimeHome });
    return withMobileSummaries(materializeRegisteredProjects(registry, rules));
  }

  const excluded = [...new Set((Array.isArray(exclude) ? exclude : []).filter(item => typeof item === 'string' && item).flatMap(item => [path.resolve(item), realOf(item)]))];
  const cacheKey = [...roots, '\0exclude', ...excluded].join('|');
  if (cache.key === cacheKey && Date.now() - cache.at < CACHE_TTL_MS) {
    return withMobileSummaries(mergeRuleProjects(cache.value, rules));
  }
  const { found } = scanRootsRepositories({ roots, runtimeHome: null, exclude });
  const discovered = [...found.values()].map(({ rootDir, depth, ...rest }) => rest);
  cache = { key: cacheKey, at: Date.now(), value: discovered };
  return withMobileSummaries(mergeRuleProjects(discovered, rules));
}

// 无运行目录时的纯发现回退：与已发现项目同一真实目录时，以规则路径为主路径，其余路径进 aliases。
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
