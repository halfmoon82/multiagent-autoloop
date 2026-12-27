import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { dagEventType } from './dag-runtime.mjs';
import { discoverGitProjects, findProject, resolveProjectWorkspace } from './projects.mjs';
import { MAX_SLOTS, createRunStore, currentRootOf, isTerminal, rootIdentity } from './dag-run.mjs';

const STAGE_LABELS = { 'pre-enqueue': '入队前', 'worker-start': 'worker 启动时' };
const FLOW_ALIASES = {
  dispatch: 'dispatch',
  'card-answer': 'card-answer',
  answer: 'card-answer',
  'card-delegate': 'card-delegate',
  delegate: 'card-delegate',
  redispatch: 'redispatch',
  retry: 'redispatch',
  revive: 'redispatch',
  continue: 'continue',
  resume: 'continue',
};
const FLOW_LABELS = {
  dispatch: '首派',
  'card-answer': '答卡',
  'card-delegate': '退卡',
  redispatch: '重派',
  continue: '续接',
};
const RUNTIME_INTERNAL_DIRS = new Set([
  'app', 'console', 'dag-runs', 'dag-mirrors', 'worker', 'console-sessions',
  'codex-home', 'scheduling-context', 'scheduling-delivery',
  'console-worker-continuations', 'scripts', 'opt-chains',
  'sched-actions', 'sched-actions-processed',
]);

export class DispatchWorkspaceError extends Error {
  constructor(message, { code = 'DISPATCH_WORKSPACE_INVALID', stage = 'pre-enqueue', kind = 'dispatch', status = 409, details = undefined } = {}) {
    super(message);
    this.name = 'DispatchWorkspaceError';
    this.code = code;
    this.stage = stage;
    this.kind = kind;
    this.status = status;
    if (details !== undefined) this.details = details;
  }
}

const realOf = dir => { try { return realpathSync.native(dir); } catch { return path.resolve(dir); } };
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const isDirectWorktreePath = value => {
  const resolved = path.resolve(String(value || ''));
  return path.basename(resolved) === '.worktrees' || path.basename(path.dirname(resolved)) === '.worktrees';
};
const isBareGitMirror = dir => !existsSync(path.join(dir, '.git'))
  && existsSync(path.join(dir, 'HEAD'))
  && existsSync(path.join(dir, 'worktrees'));

function loadRulesRaw(rules, rulesFile) {
  if (rules && typeof rules === 'object') return Array.isArray(rules) ? { rules } : rules;
  if (typeof rulesFile === 'string' && rulesFile && existsSync(rulesFile)) {
    try { return JSON.parse(readFileSync(rulesFile, 'utf8')); } catch { return null; }
  }
  return null;
}

function loadRuntimeConfig(runtimeRoot) {
  if (typeof runtimeRoot !== 'string' || !runtimeRoot) return null;
  const file = path.join(runtimeRoot, 'config.json');
  if (!existsSync(file)) return null;
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

function hasConsoleInstallSignature(dir) {
  try {
    const pkgFile = path.join(dir, 'package.json');
    if (!existsSync(pkgFile)) return false;
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
    if (!['multiagent-autoloop', 'nomoto'].includes(pkg?.name)) return false;
    return existsSync(path.join(dir, 'src', 'server.mjs')) || existsSync(path.join(dir, 'scripts', 'sched-action.mjs'));
  } catch { return false; }
}

function effectiveProjectRoots(projectRoots, runtimeCfg) {
  if (Array.isArray(projectRoots) && projectRoots.length) {
    const clean = projectRoots.filter(v => typeof v === 'string' && v.trim() && path.isAbsolute(v));
    if (clean.length) return [...new Set(clean)];
  }
  const fromCfg = [
    ...(Array.isArray(runtimeCfg?.projectRoots) ? runtimeCfg.projectRoots : []),
    ...(typeof runtimeCfg?.projectsRoot === 'string' ? [runtimeCfg.projectsRoot] : []),
  ].filter(v => typeof v === 'string' && v.trim() && path.isAbsolute(v));
  return fromCfg.length ? [...new Set(fromCfg)] : null;
}

function isBusinessDagRule(rule) {
  return Array.isArray(rule?.when?.types) && rule.when.types.some(t => typeof t === 'string' && /^dag\.[^.*]+\.(?:dev|review)(?:\.(?:light|standard|heavy))?$/.test(t));
}

function isOwnBusinessDagRule(rule, target) {
  if (!isBusinessDagRule(rule) || typeof rule?.cwd !== 'string' || !path.isAbsolute(rule.cwd)) return false;
  if (realOf(rule.cwd) !== target) return false;
  const devBase = dagEventType(target, 'dev');
  const revBase = dagEventType(target, 'review');
  return rule.when.types.some(t => typeof t === 'string' && (
    t === devBase || t.startsWith(`${devBase}.`) || t === revBase || t.startsWith(`${revBase}.`)
  ));
}

function isControlPlaneRule(rule) {
  return Array.isArray(rule?.when?.types) && rule.when.types.some(t => t === 'scheduling.message' || t === 'sched.command');
}

function isRegisteredBusinessTarget(target, { projectRoots, rawRules, runtimeRoot }) {
  if (!existsSync(path.join(target, '.git'))) return false;
  const rtReal = runtimeRoot ? realOf(runtimeRoot) : null;
  if (rtReal) {
    if (target === rtReal) return false;
    for (const sub of RUNTIME_INTERNAL_DIRS) {
      const subPath = path.join(rtReal, sub);
      const subReal = existsSync(subPath) ? realOf(subPath) : path.resolve(subPath);
      if (inside(target, subReal)) return false;
    }
  }
  const roots = Array.isArray(projectRoots) ? projectRoots.filter(Boolean).map(realOf) : [];
  if (roots.some(root => inside(target, root))) return true;
  if (Array.isArray(rawRules?.rules) && rawRules.rules.some(rule => isOwnBusinessDagRule(rule, target))) {
    return true;
  }
  return false;
}

export function detectConsoleOrRuntimeDir(candidate, { runtimeRoot = null, consoleDir = null, rules = null, rulesFile = null, projectRoots = null } = {}) {
  if (typeof candidate !== 'string' || !candidate.trim() || !path.isAbsolute(candidate)) return null;
  const target = realOf(candidate);
  const raw = loadRulesRaw(rules, rulesFile || (runtimeRoot ? path.join(runtimeRoot, 'rules.json') : null));
  const runtimeCfg = loadRuntimeConfig(runtimeRoot);
  const effectiveRoots = effectiveProjectRoots(projectRoots, runtimeCfg);

  if (runtimeRoot) {
    const rtReal = realOf(runtimeRoot);
    for (const sub of RUNTIME_INTERNAL_DIRS) {
      const subPath = path.join(rtReal, sub);
      const subReal = existsSync(subPath) ? realOf(subPath) : path.resolve(subPath);
      if (inside(target, subReal) || inside(path.resolve(candidate), path.resolve(subPath))) {
        return `控制台运行目录（内部子目录 ${sub}）`;
      }
    }
    const hasRuntimeMarkers = existsSync(path.join(rtReal, 'config.json'))
      || existsSync(path.join(rtReal, 'app'))
      || existsSync(path.join(rtReal, 'hub.db'));
    const hasConfiguredRoots = Array.isArray(effectiveRoots) && effectiveRoots.length > 0;
    const explicitlyInRoots = hasConfiguredRoots && effectiveRoots.some(r => realOf(r) === rtReal);
    if (target === rtReal && (hasRuntimeMarkers || (hasConfiguredRoots && !explicitlyInRoots))) {
      return '控制台运行目录';
    }
  }

  const controlDirs = new Set();
  if (consoleDir && path.isAbsolute(consoleDir)) controlDirs.add(realOf(consoleDir));
  for (const rule of raw?.rules || []) {
    if (isControlPlaneRule(rule) && typeof rule.cwd === 'string' && path.isAbsolute(rule.cwd)) {
      controlDirs.add(realOf(rule.cwd));
    }
  }
  const schedCmd = raw?.agents?.['sched-action']?.command;
  if (Array.isArray(schedCmd)) {
    for (const arg of schedCmd) {
      if (typeof arg === 'string' && path.isAbsolute(arg) && path.basename(arg) === 'sched-action.mjs' && path.basename(path.dirname(arg)) === 'scripts') {
        controlDirs.add(realOf(path.dirname(path.dirname(arg))));
      }
    }
  }
  if (controlDirs.has(target) && !isRegisteredBusinessTarget(target, { projectRoots: effectiveRoots, rawRules: raw, runtimeRoot })) {
    return '控制台安装目录';
  }

  if (hasConsoleInstallSignature(target)) {
    if (!existsSync(path.join(target, '.git'))) return '控制台安装目录（无 Git 仓库）';
    if (!isRegisteredBusinessTarget(target, { projectRoots: effectiveRoots, rawRules: raw, runtimeRoot })
      && ((Array.isArray(effectiveRoots) && effectiveRoots.length > 0) || Array.isArray(raw?.rules))) {
      return '控制台安装目录';
    }
  }
  return null;
}

function linkedWorktreeGitDir(dir) {
  try {
    const marker = path.join(dir, '.git');
    if (!statSync(marker).isFile()) return null;
    const match = readFileSync(marker, 'utf8').match(/^gitdir:\s*([^\r\n]+)\r?\n?$/);
    if (!match) return null;
    return realOf(path.resolve(dir, match[1]));
  } catch { return null; }
}

export function validateDispatchWorkspace({
  stage = 'pre-enqueue',
  kind = 'dispatch',
  project,
  expectedProject = null,
  ruleCwd = null,
  ruleType = null,
  worktree = null,
  mirrorPath = null,
  dagContext = null,
  priorWorkspace = null,
  requireWorktree = false,
  runtimeRoot = null,
  consoleDir = null,
  rules = null,
  rulesFile = null,
  projectRoots = null,
  capacity = null,
  activeCount = null,
  hubState = null,
} = {}) {
  const normStage = STAGE_LABELS[stage] ? stage : 'pre-enqueue';
  const normKind = FLOW_ALIASES[kind] || 'dispatch';
  const prefix = `[${STAGE_LABELS[normStage]}·${FLOW_LABELS[normKind]}]`;
  const fail = (code, message, status = 409, details = undefined) => {
    throw new DispatchWorkspaceError(`${prefix} ${message}`, { code, stage: normStage, kind: normKind, status, details });
  };

  if (typeof project !== 'string' || !project.trim() || !path.isAbsolute(project) || /[\x00-\x1f\x7f]/.test(project)) {
    fail('INVALID_PROJECT_ROOT', `项目工作区不可用（${String(project ?? '')}）：需要项目的绝对路径`, 409);
  }
  const raw = loadRulesRaw(rules, rulesFile || (runtimeRoot ? path.join(runtimeRoot, 'rules.json') : null));
  const runtimeCfg = loadRuntimeConfig(runtimeRoot);
  const effectiveRoots = effectiveProjectRoots(projectRoots, runtimeCfg);

  const consoleProblem = detectConsoleOrRuntimeDir(project, { runtimeRoot, consoleDir, rules: raw, rulesFile, projectRoots: effectiveRoots });
  if (consoleProblem) {
    fail('CONSOLE_INSTALL_DIR_REJECTED', `拒绝将${consoleProblem}（${project}）误作业务项目`);
  }

  const topLevelLexical = Array.isArray(effectiveRoots) && effectiveRoots.some(r => path.resolve(r) === path.resolve(project));
  if (!topLevelLexical && isDirectWorktreePath(project)) {
    fail('WORKTREE_AS_PROJECT_ROOT', `拒绝将隔离 worktree（${project}）误作业务项目 Git 根`);
  }

  let projectRoot;
  try { projectRoot = resolveProjectWorkspace(project); }
  catch (error) { fail('INVALID_PROJECT_ROOT', error.message); }

  const realProblem = detectConsoleOrRuntimeDir(projectRoot, { runtimeRoot, consoleDir, rules: raw, rulesFile, projectRoots: effectiveRoots });
  if (realProblem) {
    fail('CONSOLE_INSTALL_DIR_REJECTED', `拒绝将${realProblem}（${projectRoot}）误作业务项目`);
  }

  // 与 src/projects.mjs 口径一致：显式配置在 projectRoots 顶层（depth 0）的长期分支 worktree 视为合法根；其余嵌套/槽位 worktree 严禁当项目根。
  const topLevelAllowed = topLevelLexical || (Array.isArray(effectiveRoots) && effectiveRoots.some(r => realOf(r) === projectRoot));
  if (!topLevelAllowed && (isDirectWorktreePath(project) || isDirectWorktreePath(projectRoot))) {
    fail('WORKTREE_AS_PROJECT_ROOT', `拒绝将隔离 worktree（${projectRoot}）误作业务项目 Git 根`);
  }
  const gitDirMeta = linkedWorktreeGitDir(projectRoot);
  if (!topLevelAllowed && gitDirMeta && /[\\/]worktrees[\\/][^\\/]+$/.test(gitDirMeta)) {
    fail('WORKTREE_AS_PROJECT_ROOT', `拒绝将链接 worktree（${project}）误作业务项目 Git 根`);
  }

  if (expectedProject !== null && expectedProject !== undefined && String(expectedProject).trim() !== '') {
    const expStr = String(expectedProject).trim();
    const expConsole = detectConsoleOrRuntimeDir(expStr, { runtimeRoot, consoleDir, rules: raw, rulesFile, projectRoots: effectiveRoots });
    if (expConsole) {
      fail('CONSOLE_INSTALL_DIR_REJECTED', `错项目：卡片或请求指向${expConsole}（${expStr}），拒绝作为业务项目`);
    }
    let expReal;
    try { expReal = resolveProjectWorkspace(expStr); }
    catch { fail('WRONG_PROJECT', `错项目：目标项目不可用或与绑定项目（${project}）不一致`); }
    if (expReal !== projectRoot) {
      fail('WRONG_PROJECT', `错项目：目标项目（${expStr}）与已绑定业务项目（${project}）不一致`);
    }
  }

  if (Array.isArray(effectiveRoots) && effectiveRoots.length) {
    const lexicalProject = path.resolve(project);
    const insideConfiguredRoot = effectiveRoots.some(r => inside(projectRoot, realOf(r)) || inside(lexicalProject, path.resolve(r)) || inside(lexicalProject, realOf(r)));
    if (!insideConfiguredRoot) {
      const businessRules = (raw?.rules || []).filter(isBusinessDagRule);
      const known = discoverGitProjects({
        roots: effectiveRoots,
        rules: businessRules,
        exclude: [runtimeRoot].filter(Boolean),
      });
      if (!findProject(known, projectRoot)) {
        fail('PROJECT_NOT_REGISTERED', `目标项目（${project}）不在已登记的业务 Git 项目列表中`);
      }
    }
  }

  let resolvedRuleCwd = null;
  if (ruleCwd !== null && ruleCwd !== undefined && String(ruleCwd).trim() !== '') {
    const rc = String(ruleCwd).trim();
    if (!path.isAbsolute(rc) || /[\x00-\x1f\x7f]/.test(rc)) fail('INVALID_RULE_CWD', `规则启动 cwd 非法：${rc}`);
    if (ruleType === 'dag') {
      const rcConsole = detectConsoleOrRuntimeDir(rc, { runtimeRoot, consoleDir, rules: raw, rulesFile, projectRoots: effectiveRoots });
      if (rcConsole) fail('CONSOLE_INSTALL_DIR_REJECTED', `DAG 规则启动 cwd 不能指向${rcConsole}（${rc}）`);
      try { resolvedRuleCwd = resolveProjectWorkspace(rc); }
      catch (error) { fail('INVALID_RULE_CWD', `DAG 规则启动 cwd 不可用：${error.message}`); }
      if (resolvedRuleCwd !== projectRoot) {
        fail('RULE_CWD_MISMATCH', `DAG 规则启动 cwd（${rc}）与业务项目 Git 根（${project}）不一致`);
      }
    } else {
      try {
        resolvedRuleCwd = realpathSync.native(rc);
        if (!statSync(resolvedRuleCwd).isDirectory()) throw new Error('不是目录');
      } catch (error) {
        fail('INVALID_RULE_CWD', `调度规则启动 cwd 不可用（${rc}）：${error.message}`);
      }
    }
  }

  let effectiveMirror = mirrorPath;
  let targetWorktree = worktree || dagContext?.worktree || null;
  if (dagContext) {
    if (!dagContext.runId || !dagContext.rootRunId) fail('INVALID_DAG_CONTEXT', 'DAG 派发资料缺少 runId/rootRunId');
    if (!Number.isInteger(dagContext.slot) || dagContext.slot < 1 || dagContext.slot > MAX_SLOTS) {
      fail('INVALID_DAG_SLOT', `DAG 槽位号非法：${String(dagContext.slot)}`);
    }
    if (runtimeRoot && existsSync(path.join(runtimeRoot, 'dag-runs'))) {
      const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
      const all = store.listRuns();
      const nodeRun = all.find(item => item.runId === dagContext.runId);
      const rootRun = nodeRun ? currentRootOf(nodeRun, all) : null;
      const identity = nodeRun ? rootIdentity(nodeRun, all) : null;
      if (!nodeRun || !rootRun || isTerminal(rootRun.status) || rootRun.publish?.cancelRequested || isTerminal(nodeRun.status)) {
        fail('STALE_DAG_CONTEXT', 'DAG 已取消/终结或节点 run 不存在（terminal）');
      }
      const statusOk = normStage === 'worker-start' ? nodeRun.status === 'claimed' : ['queued', 'claimed'].includes(nodeRun.status);
      let runProjReal = null;
      try { runProjReal = resolveProjectWorkspace(nodeRun.project); } catch { runProjReal = null; }
      if (!statusOk
        || identity !== dagContext.rootRunId
        || runProjReal !== projectRoot
        || (dagContext.nodeId && dagContext.nodeId !== nodeRun.nodeId)
        || (dagContext.role && dagContext.role !== nodeRun.role)
        || (dagContext.generation !== undefined && dagContext.generation !== nodeRun.generation)
        || (dagContext.attempt !== undefined && dagContext.attempt !== nodeRun.attempt)
        || dagContext.slot !== nodeRun.slot
        || (nodeRun.expectedAdvanceId && dagContext.expectedAdvanceId && dagContext.expectedAdvanceId !== nodeRun.expectedAdvanceId)) {
        fail('STALE_DAG_CONTEXT', 'DAG 节点尝试、槽位或项目绑定与可信记录不符（stale）');
      }
      effectiveMirror ||= rootRun.mirrorPath || projectRoot;
      const expectedSlot = path.join(effectiveMirror, '.worktrees', `dag-${rootRun.runId}-slot-${nodeRun.slot}`);
      if (!targetWorktree || realOf(targetWorktree) !== realOf(expectedSlot)) {
        fail('INVALID_WORKTREE', `DAG worktree 与控制器分配槽位不符（期望 ${expectedSlot}）`);
      }
    }
  }

  let resolvedWorktree = null;
  if (targetWorktree || requireWorktree) {
    if (typeof targetWorktree !== 'string' || !path.isAbsolute(targetWorktree)) {
      fail('WORKTREE_NOT_ISOLATED', '缺少隔离 .worktrees/ 绝对路径');
    }
    const baseRepo = realOf(effectiveMirror || projectRoot);
    const worktreesDir = path.join(baseRepo, '.worktrees');
    if (realOf(targetWorktree) === projectRoot || realOf(targetWorktree) === baseRepo) {
      fail('WORKTREE_NOT_ISOLATED', `拒绝在共享主工作区（${targetWorktree}）直接执行，必须位于隔离 .worktrees/ 下`);
    }
    try { resolvedWorktree = resolveProjectWorkspace(targetWorktree); }
    catch (error) { fail('INVALID_WORKTREE', `隔离 worktree 不可用：${error.message}`); }
    if (!inside(resolvedWorktree, worktreesDir) || resolvedWorktree === worktreesDir) {
      fail('WORKTREE_NOT_ISOLATED', `worker 工作区（${targetWorktree}）未落在隔离目录 ${worktreesDir} 内`);
    }
    const wtGitMeta = linkedWorktreeGitDir(resolvedWorktree);
    if (wtGitMeta && !inside(wtGitMeta, path.join(baseRepo, 'worktrees')) && !inside(wtGitMeta, path.join(baseRepo, '.git', 'worktrees'))) {
      fail('INVALID_WORKTREE', `隔离 worktree Git 元数据（${wtGitMeta}）不属于当前项目或控制器 mirror（${baseRepo}）`);
    }
  }

  if (normKind === 'continue' && priorWorkspace !== null && priorWorkspace !== undefined && String(priorWorkspace).trim() !== '') {
    const prior = String(priorWorkspace).trim();
    let realPrior;
    try { realPrior = resolveProjectWorkspace(prior); }
    catch { fail('STALE_WORKSPACE', `续接原工作区已被回收或不可用（${prior}），拒绝在失效目录续接`); }
    if (isDirectWorktreePath(prior)) {
      const baseRepo = realOf(effectiveMirror || projectRoot);
      const worktreesDir = path.join(baseRepo, '.worktrees');
      if (!inside(realPrior, worktreesDir) || realPrior === worktreesDir) {
        fail('INVALID_WORKTREE', `续接 worktree（${prior}）不属于项目隔离目录 ${worktreesDir}`);
      }
      resolvedWorktree ||= realPrior;
    } else {
      const priorProblem = detectConsoleOrRuntimeDir(realPrior, { runtimeRoot, consoleDir, rules: raw, rulesFile, projectRoots: effectiveRoots });
      if (priorProblem) fail('CONSOLE_INSTALL_DIR_REJECTED', `续接原工作区指向${priorProblem}（${prior}）`);
      if (realPrior !== projectRoot) fail('WRONG_PROJECT', `续接原工作区（${prior}）与绑定项目（${project}）不一致`);
    }
  }

  const runningCount = Number.isSafeInteger(activeCount) && activeCount >= 0
    ? activeCount
    : Array.isArray(hubState?.runs) ? hubState.runs.filter(item => item?.state === 'claimed').length : 0;
  const validCap = Number.isSafeInteger(capacity) && capacity > 0 ? capacity : null;
  const queued = Boolean(validCap && runningCount >= validCap);

  return {
    ok: true,
    stage: normStage,
    kind: normKind,
    projectRoot,
    ruleCwd: resolvedRuleCwd,
    worktree: resolvedWorktree,
    queued,
    queueReason: queued ? 'capacity-full' : null,
    activeCount: runningCount,
    capacity: validCap,
  };
}

export function assertDispatchWorkspace(options) {
  return validateDispatchWorkspace(options);
}

export function assertWorkerStartWorkspace(targetPath, {
  runtimeRoot = null,
  consoleDir = null,
  rules = null,
  rulesFile = null,
  projectRoots = null,
  workerScheduling = false,
  workerResume = null,
} = {}) {
  const kind = workerResume ? 'continue' : 'dispatch';
  if (workerScheduling) {
    return assertDispatchWorkspace({
      stage: 'worker-start', kind, project: targetPath, runtimeRoot, consoleDir, rules, rulesFile, projectRoots,
    });
  }
  const slotMatch = /^(.*?)[\\/]\.worktrees[\\/]([^\\/]+)$/.exec(String(targetPath || ''));
  if (slotMatch) {
    const [, parentBase, leaf] = slotMatch;
    const dagSlot = /^dag-(dagrun-[a-z0-9-]+)-slot-(\d+)$/.exec(leaf);
    if (dagSlot && runtimeRoot && existsSync(path.join(runtimeRoot, 'dag-runs'))) {
      const [, rootRunId, slotRaw] = dagSlot;
      const slot = Number(slotRaw);
      const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
      const all = store.listRuns();
      const rootRuns = all.filter(r => r.nodeId === '__root__' && rootIdentity(r, all) === rootRunId);
      if (rootRuns.length) {
        const rootRun = rootRuns.reduce((a, b) => (a.generation > b.generation || (a.generation === b.generation && a.attempt > b.attempt) ? a : b));
        if (isTerminal(rootRun.status) || rootRun.publish?.cancelRequested) {
          throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] DAG ${rootRun.runId} 已取消或终结（terminal），拒绝启动槽位 worker`, {
            code: 'STALE_DAG_CONTEXT', stage: 'worker-start', kind,
          });
        }
        const holder = all.find(r => r.nodeId !== '__root__' && rootIdentity(r, all) === rootRunId && r.slot === slot && r.status === 'claimed');
        if (!holder) {
          throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] DAG ${rootRun.runId} 槽位 ${slot} 无活跃已接单节点（stale），拒绝启动 worker`, {
            code: 'STALE_DAG_CONTEXT', stage: 'worker-start', kind,
          });
        }
        return assertDispatchWorkspace({
          stage: 'worker-start',
          kind,
          project: rootRun.project,
          worktree: targetPath,
          mirrorPath: rootRun.mirrorPath || parentBase,
          runtimeRoot,
          consoleDir,
          rules,
          rulesFile,
          projectRoots,
        });
      }
    }
    let realWorktree;
    try { realWorktree = resolveProjectWorkspace(targetPath); }
    catch (error) {
      throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] 隔离 worktree 不可用：${error.message}`, {
        code: workerResume ? 'STALE_WORKSPACE' : 'INVALID_WORKTREE', stage: 'worker-start', kind,
      });
    }
    const realBase = realOf(parentBase);
    const wtGitMeta = linkedWorktreeGitDir(realWorktree);
    if (wtGitMeta && !inside(wtGitMeta, path.join(realBase, 'worktrees')) && !inside(wtGitMeta, path.join(realBase, '.git', 'worktrees'))) {
      throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] 隔离 worktree Git 元数据不属于所属仓库（${realBase}）`, {
        code: 'INVALID_WORKTREE', stage: 'worker-start', kind,
      });
    }
    const isMirrorBase = isBareGitMirror(realBase)
      || Boolean(runtimeRoot && inside(realBase, realOf(path.join(runtimeRoot, 'dag-mirrors'))));
    if (!isMirrorBase) {
      return assertDispatchWorkspace({
        stage: 'worker-start', kind, project: parentBase, worktree: targetPath, runtimeRoot, consoleDir, rules, rulesFile, projectRoots,
      });
    }
    return { ok: true, stage: 'worker-start', kind, projectRoot: null, ruleCwd: null, worktree: realWorktree, queued: false, queueReason: null };
  }

  const problem = detectConsoleOrRuntimeDir(targetPath, { runtimeRoot, consoleDir, rules, rulesFile, projectRoots });
  if (problem) {
    throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] 拒绝将${problem}（${targetPath}）误作业务项目`, {
      code: 'CONSOLE_INSTALL_DIR_REJECTED', stage: 'worker-start', kind,
    });
  }
  let resolved;
  try { resolved = resolveProjectWorkspace(targetPath); }
  catch (error) {
    throw new DispatchWorkspaceError(`[worker 启动时·${FLOW_LABELS[kind]}] ${error.message}`, {
      code: 'INVALID_PROJECT_ROOT', stage: 'worker-start', kind,
    });
  }
  return { ok: true, stage: 'worker-start', kind, projectRoot: resolved, ruleCwd: null, worktree: null, queued: false, queueReason: null };
}

export function assertDagConsumers({ rulesFile, rules: injectedRules = null, source, project, tiers = false, controlRoot = null, consoleDir = null, projectRoots = null, verifyWorkspace = false }) {
  const raw = injectedRules || JSON.parse(readFileSync(rulesFile, 'utf8'));
  if (!source) throw new Error('DAG 事件来源未登记；执行接线迁移');
  const projectProblem = detectConsoleOrRuntimeDir(project, { runtimeRoot: controlRoot, consoleDir, rules: raw, rulesFile, projectRoots });
  if (projectProblem) throw new Error(`拒绝将${projectProblem}（${project}）作为 DAG 业务项目`);
  const projectExists = typeof project === 'string' && path.isAbsolute(project) && existsSync(project);
  const expectedProject = verifyWorkspace || projectExists ? realOf(project) : path.resolve(String(project));
  if (verifyWorkspace) resolveProjectWorkspace(project);

  for (const role of ['dev', 'review']) {
    // 2026-12-27 分档重定：开发/审阅都校验低/中/高三档（审阅含 light），每档接收者必须恰好 1 个。
    // 2026-12-27 P1 返工：旧版 rules.json 没有 review.light 规则时平滑回退中档——light 为 0 个且 standard 恰好 1 个有效即放行；
    // light 重复接收者/无效执行者仍拒绝，light 与 standard 同缺或 standard 无效时由下方 standard 校验拒绝。
    const suffixes = ['', ...(tiers ? ['.light', '.standard', '.heavy'] : [])];
    for (const suffix of suffixes) {
      const type = dagEventType(project, role + suffix);
      const rules = (raw.rules || []).filter(rule => rule.when?.source === source && rule.when.types?.some(pattern => pattern === type || pattern === '*' || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1)))));
      if (rules.length === 0 && role === 'review' && suffix === '.light') continue;
      if (rules.length !== 1) throw new Error(`${type} 接收者 ${rules.length} 个（必须为 1）；先执行 migrate-session-wiring.mjs 预览并修复接线，不要重复创建 DAG`);
      const rule = rules[0];
      const agent = raw.agents?.[rule.to];
      if (!agent || (role === 'dev' && (agent.access || 'edit') === 'read')) throw new Error(`${type} 执行者未登记或开发执行者只读；先修复接线`);
      if (!rule.emits?.types?.includes('dag.node.advance') || rule.emits.source !== source) throw new Error(`${type} 缺少 dag.node.advance 回执出口；先修复接线`);
      if (rule.cwd !== undefined && rule.cwd !== null) {
        if (typeof rule.cwd !== 'string' || !rule.cwd.trim() || !path.isAbsolute(rule.cwd)) throw new Error(`${type} 规则缺少有效的业务项目启动 cwd；先修复接线`);
        const cwdProblem = detectConsoleOrRuntimeDir(rule.cwd, { runtimeRoot: controlRoot, consoleDir, rules: raw, rulesFile, projectRoots });
        if (cwdProblem) throw new Error(`${type} 规则 cwd 误指向${cwdProblem}（${rule.cwd}），拒绝把控制台目录当作业务项目`);
        if (verifyWorkspace) resolveProjectWorkspace(rule.cwd);
        const actualCwd = verifyWorkspace || existsSync(rule.cwd) ? realOf(rule.cwd) : path.resolve(rule.cwd);
        if (actualCwd !== expectedProject) throw new Error(`${type} 规则 cwd（${rule.cwd}）与目标业务项目（${project}）不一致`);
      }
    }
  }
}
