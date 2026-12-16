import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { DetourError, withStateLockAsync } from './detour.mjs';
import { isTerminal } from './dag-run.mjs';

export const APPROVED_PROJECTS_FILE = 'approved-projects.json';
const APPROVED_SCHEMA = 1;
const CANDIDATE_KEY_RE = /^proj_[a-f0-9]{24}$/;
const MAX_DEPTH = 4;
const CACHE_TTL_MS = 30000;
let cache = { key: null, at: 0, value: [] };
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
    // 运行目录不是显式项目根时，其下全部目录一并排除；若是测试夹具显式把 root 设为项目根，仅排除控制面运行态子目录
    if (!rootReals.has(homeReal)) {
      if (inside(dirPath, homeResolved) || inside(dirReal, homeReal)) return true;
    } else if (dirPath !== homeResolved && dirReal !== homeReal) {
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
  try {
    return await withStateLockAsync({ root: runtimeHome }, async () => {
      const again = readRegistryUnlocked(runtimeHome);
      if (again) return again;
      const projects = buildInitialMigrationProjects({ roots, rules, runtimeHome, exclude });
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
        if (pkg?.name !== 'multiagent-autoloop') continue;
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

function candidateKeyFor(runtimeHome, realPath) {
  const digest = createHash('sha256')
    .update(`approved-project-candidate:v1:${runtimeHome || ''}\0${realPath}`)
    .digest('hex')
    .slice(0, 24);
  return `proj_${digest}`;
}

function locationHintFor(projectPath, rootDir) {
  if (!rootDir) return '位于已配置项目根目录 · 标准 Git 仓库';
  const rel = path.relative(rootDir, projectPath);
  const parts = rel.split(path.sep).filter(Boolean);
  if (parts.length > 1) return `位于已配置项目根目录（${parts.slice(0, -1).join('/')}） · 标准 Git 仓库`;
  return '位于已配置项目根目录 · 标准 Git 仓库';
}

function scanCandidatesUnlocked({ roots = [], runtimeHome = null, exclude = [], registeredProjects = [] }) {
  const registeredByReal = new Map();
  for (const item of registeredProjects) {
    registeredByReal.set(realOf(item.path), item);
  }
  const { found } = scanRootsRepositories({ roots, runtimeHome, exclude, skipLinkedWorktrees: true });
  const candidates = [...found.entries()]
    .filter(([, project]) => !project.worktreeOf || !found.has(project.worktreeOf))
    .map(([real, project]) => {
      const registered = registeredByReal.get(real);
      const displayPath = registered ? registered.path : project.path;
      return {
        candidateKey: candidateKeyFor(runtimeHome, real),
        name: registered ? registered.name : project.name,
        path: displayPath,
        realPath: real,
        locationHint: locationHintFor(project.path, project.rootDir),
        alreadyRegistered: Boolean(registered),
      };
    })
    .sort((a, b) => Number(a.alreadyRegistered) - Number(b.alreadyRegistered)
      || a.name.localeCompare(b.name, 'zh-CN')
      || a.path.localeCompare(b.path));
  return candidates;
}

/**
 * 只读扫描配置根目录下的候选 Git 仓库（用于「添加已有项目」）：
 * 生成不透明 candidateKey，标注 alreadyRegistered，自动排除 .worktrees 与运行目录。
 */
export function scanProjectCandidates(options = {}) {
  const roots = resolveRootsFromInput(options);
  const exclude = resolveDefaultExclude(options);
  const runtimeHome = resolveRuntimeHome({ home: options.home, root: options.root, exclude });
  let registeredProjects = [];
  if (runtimeHome) {
    const registry = resolveEffectiveRegistry({ roots, rules: options.rules || [], exclude, runtimeHome });
    registeredProjects = materializeRegisteredProjects(registry);
  }
  return scanCandidatesUnlocked({ roots, runtimeHome, exclude, registeredProjects }).map(({ realPath, ...publicItem }) => publicItem);
}

/**
 * 在状态锁内将候选键或新建项目路径写入 approved-projects.json（0600 原子替换）。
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
  return withStateLockAsync({ root: runtimeHome }, async () => {
    let registry = readRegistryUnlocked(runtimeHome);
    if (!registry) {
      const initial = buildInitialMigrationProjects({ roots, rules, runtimeHome, exclude });
      registry = writeRegistryUnlocked(runtimeHome, { projects: initial, removed: [] });
    }
    const existingList = [...registry.projects];
    const byReal = new Map(existingList.map(item => [realOf(item.path), item]));
    const candidates = scanCandidatesUnlocked({ roots, runtimeHome, exclude, registeredProjects: existingList });
    const byKey = new Map(candidates.map(c => [c.candidateKey, c]));

    const added = [];
    const skipped = [];
    const removedSet = new Set(registry.removed || []);
    const now = new Date().toISOString();

    for (const rawItem of pathsOrKeys) {
      if (typeof rawItem !== 'string' || !rawItem.trim() || /[\x00-\x1f\x7f]/.test(rawItem)) {
        throw new ApprovedProjectsError('候选项目标识不合法', { status: 400, code: 'INVALID_CANDIDATE_KEY' });
      }
      const token = rawItem.trim();
      let resolvedPath = null;
      let resolvedName = null;
      let real = null;

      if (byKey.has(token)) {
        const hit = byKey.get(token);
        resolvedPath = hit.path;
        resolvedName = hit.name;
        real = hit.realPath;
      } else if (onlyCandidateKeys || CANDIDATE_KEY_RE.test(token) || !path.isAbsolute(token)) {
        throw new ApprovedProjectsError('候选项目不存在或已失效，请重新扫描后再勾选', { status: 400, code: 'CANDIDATE_NOT_FOUND' });
      } else {
        try {
          real = resolveProjectWorkspace(token);
        } catch (error) {
          throw new ApprovedProjectsError(error.message, { status: 400, code: 'INVALID_PROJECT_PATH' });
        }
        resolvedPath = path.resolve(token);
        if (resolvedPath === path.resolve(runtimeHome) || real === realOf(runtimeHome)) {
          throw new ApprovedProjectsError('控制台运行目录自身不能登记为业务项目', { status: 400, code: 'RUNTIME_HOME_REJECTED' });
        }
        if (WORKTREES_SEG_RE.test(resolvedPath) && linkedWorktreeMain(resolvedPath)) {
          throw new ApprovedProjectsError('禁止直接将 .worktrees 链接副本登记为独立项目', { status: 400, code: 'WORKTREE_REJECTED' });
        }
        resolvedName = path.basename(resolvedPath);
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
    const valid = isValidGitWorkspace(key);
    const real = valid ? realOf(key) : key;
    if (!approvedReals.has(real)) {
      excluded.add(key);
      if (valid) excluded.add(real);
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
