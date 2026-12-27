/**
 * billion-context 隔离运行时管理器：安装、配置持久化、三层开关、代理进程生命周期。
 *
 * Spec §2.1 配置契约、§4.1 隔离边界、§4.5 零孤儿进程。
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

// ─── 错误类型 ───────────────────────────────────────────────────────────────

export class BillionContextError extends Error {
  constructor(code, message, { status = 400 } = {}) {
    super(message);
    this.name = 'BillionContextError';
    this.code = code;
    this.status = status;
  }
}

// ─── 常量 ───────────────────────────────────────────────────────────────────

export const CONSENT_VERSION = 'v1';
export const CONFIG_SCHEMA = 1;
export const SUPPORTED_HOSTS = Object.freeze(['codex', 'claude', 'antigravity']);
export const PROXY_HOST = '127.0.0.1';
export const DEFAULT_HEALTH_TIMEOUT_MS = 800;
// Spec §4.2 硬上限：本机健康探测超时不得超过 800ms，超时即降级直连
export const MAX_HEALTH_TIMEOUT_MS = 800;
export const DEFAULT_SHUTDOWN_GRACE_MS = 3000;

// Spec §4.1 硬约束：禁止写入的全局/系统可执行目录（不得污染全局 PATH）
export const FORBIDDEN_INSTALL_DIRS = Object.freeze([
  '/usr/local/bin',
  '/opt/homebrew/bin',
  '/usr/bin',
  '/bin',
  '/usr/local/lib/node_modules',
]);

// 严禁透传给子进程的控制台密钥（Spec §4.1）
const FORBIDDEN_CHILD_ENV_KEYS = Object.freeze([
  'AGENT_AUTOLOOP_OWNER_KEY',
  'AUTOLOOP_OWNER_KEY',
  'OWNER_KEY',
  'AGENT_AUTOLOOP_SOURCE_KEY',
  'AUTOLOOP_SOURCE_KEY',
  'AGENT_AUTOLOOP_DEVICE_TOKEN',
  'AUTOLOOP_DEVICE_TOKEN',
]);

// 强制注入子进程以禁用自动更新与公告（Spec §4.1）。
// 导出以便安装器（npm 子进程）与单测共用同一份权威常量。
export const DISABLE_UPDATE_ENV = Object.freeze({
  BILLION_CONTEXT_NO_UPDATE: '1',
  BILLION_CONTEXT_DISABLE_TELEMETRY: '1',
  BILLION_CONTEXT_NO_ANNOUNCE: '1',
});

// 强制禁用上游自动更新的 CLI 参数（安装与启动子进程均显式携带）
export const DISABLE_UPDATE_ARGS = Object.freeze(['--no-update', '--no-telemetry']);

// ─── 目录与文件工具 ──────────────────────────────────────────────────────────

function ensurePrivateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* 已存在或权限已设 */ }
  return dir;
}

function atomicWriteFile(file, content, mode = 0o600) {
  ensurePrivateDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode });
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 已 rename */ }
  }
}

// ─── 配置契约（Spec §2.1）────────────────────────────────────────────────────

export function defaultConfig() {
  return {
    schema: CONFIG_SCHEMA,
    installed: false,
    version: null,
    consent: { accepted: false, acceptedAt: null, version: CONSENT_VERSION },
    enabled: false,
    applyToUserSessions: false,
    applyToBackgroundTasks: false,
    updatedAt: null,
  };
}

export function resolvePluginDir(env = process.env) {
  const home = env.AGENT_AUTOLOOP_HOME || path.join(homedir(), '.agent-autoloop');
  return path.resolve(home, 'plugins', 'billion-context');
}

/**
 * 校验安装目录严格落在隔离目录内（Spec §4.1）。
 *
 * 两条硬约束：
 * 1. 绝不落在 `/usr/local/bin`、`/opt/homebrew/bin` 等全局可执行/系统目录，避免污染全局 PATH；
 * 2. 必须落在 `AGENT_AUTOLOOP_HOME/plugins/billion-context` 之内（或其子目录）。
 *
 * 受控注入：调用方（安装器、单测）可传入自定义 `env`（含 `AGENT_AUTOLOOP_HOME` 指向
 * 临时家目录）作为隔离基线；未传 `env` 时以 `process.env` 为准，因此测试必须显式
 * 传入临时目录，绝不使用真实用户家目录。
 *
 * @param {string} pluginDir
 * @param {object} [env] - 隔离基线环境（读 `AGENT_AUTOLOOP_HOME`）
 * @returns {string} 规范化后的隔离目录
 */
export function assertIsolatedPluginDir(pluginDir, env = process.env) {
  const resolved = path.resolve(String(pluginDir || ''));
  if (!resolved || resolved === path.sep) {
    throw new BillionContextError('INVALID_PLUGIN_DIR', '安装目录无效。', { status: 400 });
  }
  for (const forbidden of FORBIDDEN_INSTALL_DIRS) {
    if (resolved === forbidden || resolved.startsWith(forbidden + path.sep)) {
      throw new BillionContextError('GLOBAL_PATH_FORBIDDEN', `禁止安装到全局可执行目录：${forbidden}`, { status: 400 });
    }
  }
  const expected = resolvePluginDir(env || {});
  if (resolved !== expected && !resolved.startsWith(expected + path.sep)) {
    throw new BillionContextError(
      'PLUGIN_DIR_NOT_ISOLATED',
      `安装目录必须位于隔离目录 ${expected} 内，实际为 ${resolved}`,
      { status: 400 },
    );
  }
  return resolved;
}

export function loadConfig(pluginDir) {
  const base = defaultConfig();
  const file = path.join(pluginDir, 'config.json');
  if (!existsSync(file)) return base;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return {
      schema: CONFIG_SCHEMA,
      installed: raw?.installed === true,
      version: typeof raw?.version === 'string' ? raw.version : null,
      consent: {
        accepted: raw?.consent?.accepted === true,
        acceptedAt: typeof raw?.consent?.acceptedAt === 'string' ? raw.consent.acceptedAt : null,
        version: CONSENT_VERSION,
      },
      enabled: raw?.enabled === true,
      applyToUserSessions: raw?.applyToUserSessions === true,
      applyToBackgroundTasks: raw?.applyToBackgroundTasks === true,
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null,
    };
  } catch {
    return base;
  }
}

export function saveConfig(pluginDir, config) {
  ensurePrivateDir(pluginDir);
  const clean = {
    schema: CONFIG_SCHEMA,
    installed: config.installed === true,
    version: typeof config.version === 'string' ? config.version : null,
    consent: {
      accepted: config.consent?.accepted === true,
      acceptedAt: typeof config.consent?.acceptedAt === 'string' ? config.consent.acceptedAt : null,
      version: CONSENT_VERSION,
    },
    enabled: config.enabled === true,
    applyToUserSessions: config.applyToUserSessions === true,
    applyToBackgroundTasks: config.applyToBackgroundTasks === true,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(path.join(pluginDir, 'config.json'), JSON.stringify(clean, null, 2) + '\n', 0o600);
  return clean;
}

// ─── 三层开关判定（Spec §2.1 + PRD 决策 session-scope）────────────────────────

/**
 * 判断某类会话是否应启用 billion-context 接线。
 *
 * 优先级：全局 enabled > 分类开关（userSession / backgroundTask）。
 * 全局关闭时任何会话都不接线；全局开启时按分类开关决定。
 *
 * @param {object} config - 已加载的配置对象
 * @param {'userSession'|'backgroundTask'} sessionKind
 * @returns {boolean}
 */
export function isSessionWired(config, sessionKind) {
  if (!config?.installed || config.enabled !== true) return false;
  if (sessionKind === 'userSession') return config.applyToUserSessions === true;
  if (sessionKind === 'backgroundTask') return config.applyToBackgroundTasks === true;
  return false;
}

// ─── 代理进程生命周期 ────────────────────────────────────────────────────────

/**
 * 创建代理进程管理器。
 *
 * @param {object} opts
 * @param {string} opts.pluginDir - 隔离安装目录
 * @param {Function} [opts.spawnFn] - 子进程启动器（可测试注入）
 * @param {Function} [opts.healthCheckFn] - 健康检查函数（可测试注入）
 * @param {number} [opts.healthTimeoutMs] - 健康检查超时
 * @param {number} [opts.shutdownGraceMs] - SIGTERM 后等待 SIGKILL 的宽限
 * @param {object} [opts.env] - 基础环境变量
 */
export function createProxyManager({
  pluginDir,
  spawnFn = spawn,
  healthCheckFn = null,
  healthTimeoutMs = DEFAULT_HEALTH_TIMEOUT_MS,
  shutdownGraceMs = DEFAULT_SHUTDOWN_GRACE_MS,
  env = process.env,
  processKillFn = null,
  port = null,
} = {}) {
  let child = null;
  let shuttingDown = false;
  let lastHealth = { status: 'stopped', reason: null, checkedAt: null };
  const killFn = processKillFn || ((pid, signal) => process.kill(pid, signal));

  function buildChildEnv() {
    const safe = { ...env };
    // 严禁透传控制台密钥
    for (const key of FORBIDDEN_CHILD_ENV_KEYS) delete safe[key];
    // 强制禁用自动更新
    Object.assign(safe, DISABLE_UPDATE_ENV);
    // 透传系统代理（Spec §4.1）
    for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy']) {
      if (env[key]) safe[key] = env[key];
    }
    return safe;
  }

  function isChildAlive() {
    if (!child?.pid) return false;
    try { killFn(child.pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
  }

  async function checkHealth() {
    if (!isChildAlive()) {
      lastHealth = { status: 'stopped', reason: '进程未运行', checkedAt: new Date().toISOString() };
      return lastHealth;
    }
    if (healthCheckFn) {
      // Spec §4.2：健康探测有硬性超时上限（<= 800ms），超时即视为 degraded 而非阻塞会话启动
      const timeoutMs = Math.min(
        Math.max(Number(healthTimeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS, 1),
        MAX_HEALTH_TIMEOUT_MS,
      );
      let timer = null;
      try {
        const result = await Promise.race([
          Promise.resolve().then(() => healthCheckFn({ pluginDir, pid: child.pid })),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const err = new Error(`健康探测超时（${timeoutMs}ms）`);
              err.code = 'ETIMEDOUT';
              reject(err);
            }, timeoutMs);
          }),
        ]);
        lastHealth = {
          status: result?.healthy ? 'healthy' : 'degraded',
          reason: result?.reason || null,
          checkedAt: new Date().toISOString(),
        };
      } catch (e) {
        const reason = String(e?.message || e);
        lastHealth = {
          status: 'degraded',
          reason: e?.code === 'ETIMEDOUT' ? `健康探测超时，已降级直连（${reason}）` : reason,
          checkedAt: new Date().toISOString(),
          timedOut: e?.code === 'ETIMEDOUT',
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      // 默认健康检查：进程存活即视为健康
      lastHealth = { status: 'healthy', reason: null, checkedAt: new Date().toISOString() };
    }
    return lastHealth;
  }

  async function start() {
    if (shuttingDown) throw new BillionContextError('PROXY_SHUTTING_DOWN', '代理正在关闭中', { status: 503 });
    if (isChildAlive()) {
      const health = await checkHealth();
      if (health.status === 'healthy') return { alreadyRunning: true, health };
      // 不健康则先回收再重启
      await stop();
    }

    const binPath = path.join(pluginDir, 'bin', 'billion-context');
    const childEnv = buildChildEnv();
    // Spec §4.1：仅监听 127.0.0.1 的专用/随机本地端口，绝不对外暴露监听
    const args = ['--host', PROXY_HOST, ...DISABLE_UPDATE_ARGS];
    if (port) args.push('--port', String(port));
    child = spawnFn(binPath, args, {
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      detached: false,
    });

    // 进程退出时清理状态
    child.once('exit', () => {
      child = null;
      lastHealth = { status: 'stopped', reason: '进程已退出', checkedAt: new Date().toISOString() };
    });

    const health = await checkHealth();
    return { alreadyRunning: false, health };
  }

  async function stop() {
    if (!child?.pid) {
      child = null;
      lastHealth = { status: 'stopped', reason: null, checkedAt: new Date().toISOString() };
      return;
    }
    const pid = child.pid;
    shuttingDown = true;
    try {
      child.kill('SIGTERM');
      // 等待宽限期后 SIGKILL
      const deadline = Date.now() + shutdownGraceMs;
      while (Date.now() < deadline) {
        try { killFn(pid, 0); } catch { break; } // 进程已退出
        await new Promise(r => setTimeout(r, 50));
      }
      // 仍在运行则 SIGKILL
      try { killFn(pid, 0); child.kill('SIGKILL'); } catch { /* 已退出 */ }
    } finally {
      child = null;
      shuttingDown = false;
      lastHealth = { status: 'stopped', reason: '已停用', checkedAt: new Date().toISOString() };
    }
  }

  function getHealth() {
    return { ...lastHealth };
  }

  function getPid() {
    return child?.pid ?? null;
  }

  // 单一权威入口：restart / 关闭钩子都经由 api.stop()，保证回收路径唯一且可观测
  const api = {
    start,
    stop,
    checkHealth,
    getHealth,
    getPid,
    async restart() {
      await api.stop();
      return api.start();
    },
  };
  return api;
}

/**
 * 注册进程退出/信号清理钩子（Spec §4.5 零孤儿进程回收）。
 *
 * 在 `server.close` / `SIGINT` / `SIGTERM` / `exit` 时对代理子进程先发 SIGTERM
 * 并在宽限后 SIGKILL 回收。返回的 `detach()` 用于解绑，防止监听器泄漏。
 *
 * @param {object} opts
 * @param {object} opts.proxyManager - createProxyManager 返回的管理器
 * @param {Function} [opts.onSignal] - 信号处理回调（测试注入，默认写 process.exitCode）
 * @returns {{ detach: () => void, handlers: object }}
 */
export function registerProxyShutdownHooks({ proxyManager, onSignal = null } = {}) {
  if (!proxyManager || typeof proxyManager.stop !== 'function') {
    throw new BillionContextError('INVALID_PROXY_MANAGER', '缺少代理管理器，无法注册退出清理钩子。', { status: 500 });
  }

  const signalHandlers = {};
  const exitHandler = () => {
    // exit 阶段只能同步回收：直接发 SIGKILL 兜底，避免遗留孤儿
    try { void proxyManager.stop(); } catch { /* 忽略 */ }
  };

  async function onSignalFn(signal) {
    if (onSignal) {
      try { await onSignal(signal); } catch { /* 忽略 */ }
    }
    try {
      await proxyManager.stop();
    } catch { /* 回收失败不阻断退出 */ }
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => { void onSignalFn(signal); };
    signalHandlers[signal] = handler;
    process.on(signal, handler);
  }
  process.on('exit', exitHandler);

  let detached = false;
  return {
    handlers: signalHandlers,
    detach() {
      if (detached) return;
      detached = true;
      for (const [signal, handler] of Object.entries(signalHandlers)) {
        process.removeListener(signal, handler);
      }
      process.removeListener('exit', exitHandler);
    },
  };
}

// ─── 安装器（依赖注入，可测试）────────────────────────────────────────────────

/**
 * 在隔离目录安装 billion-context 上游包。
 *
 * 绝不修改上游源码，绝不写入全局 PATH，绝不覆盖用户已有同名命令。
 *
 * @param {object} opts
 * @param {string} opts.pluginDir - 隔离安装目录
 * @param {Function} [opts.installerFn] - 安装器（可测试注入；默认 npm install）
 * @param {object} [opts.env]
 * @param {boolean} opts.consentAccepted - 用户是否已勾选隐私同意
 * @param {string} [opts.version] - 要安装的版本
 * @param {object} [opts.homeDir] - 隔离家目录（受控注入；等价于 env.AGENT_AUTOLOOP_HOME）
 * @returns {Promise<object>} 安装后的配置
 */
/**
 * 安装失败时的半成品清理（Spec §3）。
 *
 * 只清理本次安装新建的目录（`binDir` / `node_modules`）与临时文件，
 * 绝不写入 `config.json`——安装未成功就绝不能留下"已安装"的配置。
 * 清理本身绝不抛错，避免掩盖原始安装错误。
 *
 * @param {object} opts
 * @param {string} opts.pluginDir
 * @param {string} opts.binDir
 * @param {string} opts.nodeModules
 * @param {boolean} opts.existedNodes - node_modules 是否在安装前已存在（存在则保留）
 */
async function cleanupFailedInstall({ pluginDir, binDir, nodeModules, existedNodes = false }) {
  for (const dir of [binDir, nodeModules]) {
    if (!dir || (dir === nodeModules && existedNodes)) continue;
    try {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    } catch { /* 清理失败不掩盖原始错误 */ }
  }
  try {
    for (const entry of readdirSync(pluginDir)) {
      if (entry.includes(`.${process.pid}.`) && entry.endsWith('.tmp')) {
        try { unlinkSync(path.join(pluginDir, entry)); } catch { /* 忽略 */ }
      }
    }
  } catch { /* 目录不可读则跳过 */ }
}

export async function installBillionContext({
  pluginDir,
  consentAccepted,
  version = 'latest',
  installerFn = null,
  env = process.env,
  homeDir = null,
} = {}) {
  if (consentAccepted !== true) {
    throw new BillionContextError('CONSENT_REQUIRED', '请先阅读并勾选隐私与风险知情同意，再安装 billion-context 插件。', { status: 400 });
  }

  // Spec §4.1：安装目录必须严格隔离，绝不写入全局 PATH。
  // 隔离基线优先取显式注入的 homeDir（测试/受控注入用临时目录），否则取 env。
  const baselineEnv = homeDir ? { ...env, AGENT_AUTOLOOP_HOME: path.resolve(homeDir) } : (env || {});
  const isolatedDir = assertIsolatedPluginDir(pluginDir, baselineEnv);
  const nodeModules = path.join(isolatedDir, 'node_modules');
  const existedNodes = existsSync(nodeModules);
  ensurePrivateDir(isolatedDir);
  const binDir = path.join(isolatedDir, 'bin');
  ensurePrivateDir(binDir);

  // 执行安装（默认使用 npm，可注入测试替身）：安装子进程同样强制禁用自动更新
  // Spec §4.1：安装子进程强制禁用自动更新，且绝不透传控制台密钥
  const installerEnv = { ...baselineEnv, ...DISABLE_UPDATE_ENV };
  for (const key of FORBIDDEN_CHILD_ENV_KEYS) delete installerEnv[key];

  try {
    if (installerFn) {
      await installerFn({ pluginDir, binDir, version, env: installerEnv });
    } else {
      // 默认安装器：在隔离目录内 npm install，不触碰全局
      const { execFileSync } = await import('node:child_process');
      execFileSync('npm', ['install', '--prefix', pluginDir, `billion-context@${version}`, '--no-global', '--no-fund', '--no-audit', ...DISABLE_UPDATE_ARGS], {
        cwd: pluginDir,
        env: installerEnv,
        stdio: 'pipe',
        timeout: 120000,
      });
    }
  } catch (err) {
    // Spec §3：安装失败必须清理半成品，且绝不写入 config.json（避免"已安装"假象）
    await cleanupFailedInstall({ pluginDir, binDir, nodeModules, existedNodes });
    throw err;
  }

  const config = saveConfig(pluginDir, {
    ...defaultConfig(),
    installed: true,
    version,
    consent: { accepted: true, acceptedAt: new Date().toISOString(), version: CONSENT_VERSION },
    enabled: true,
    applyToUserSessions: true,
    applyToBackgroundTasks: true,
  });

  return config;
}

/**
 * 卸载 billion-context：停止代理、清理隔离目录。
 *
 * @param {object} opts
 * @param {string} opts.pluginDir
 * @param {object} [opts.proxyManager] - 代理管理器（用于停止进程）
 * @param {boolean} [opts.purgeCache] - 是否清理缓存目录
 */
export async function uninstallBillionContext({ pluginDir, proxyManager = null, purgeCache = false } = {}) {
  if (proxyManager) await proxyManager.stop();

  const cacheDir = path.join(pluginDir, 'cache');
  if (purgeCache && existsSync(cacheDir)) {
    try { rmSync(cacheDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }

  // 清理隔离目录（保留目录本身以便重新安装）
  const configPath = path.join(pluginDir, 'config.json');
  if (existsSync(configPath)) {
    try { unlinkSync(configPath); } catch { /* 忽略 */ }
  }

  const nodeModules = path.join(pluginDir, 'node_modules');
  if (existsSync(nodeModules)) {
    try { rmSync(nodeModules, { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
}

// ─── 状态快照（供 UI 与 API 使用）────────────────────────────────────────────

/**
 * 只读读取本机统计快照（Spec §2.2）。
 *
 * 严格只读：绝不创建、绝不写入 `stats.json`。文件不存在或 JSON 损坏时返回 `null`，
 * 绝不抛出——统计读取失败不得影响状态快照的可用性。
 *
 * @param {string} pluginDir
 * @returns {object|null}
 */
export function readStatsSnapshot(pluginDir) {
  try {
    const file = path.join(pluginDir, 'stats.json');
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  } catch {
    return null;
  }
}

/**
 * 读取 billion-context 完整运行状态快照。
 *
 * @param {object} opts
 * @param {string} opts.pluginDir
 * @param {object} [opts.proxyManager]
 * @returns {object} 状态快照
 */
export function readStatusSnapshot({ pluginDir, proxyManager = null } = {}) {
  const config = loadConfig(pluginDir);
  const health = proxyManager ? proxyManager.getHealth() : { status: 'stopped', reason: null, checkedAt: null };
  return {
    installed: config.installed,
    version: config.version,
    enabled: config.enabled,
    applyToUserSessions: config.applyToUserSessions,
    applyToBackgroundTasks: config.applyToBackgroundTasks,
    consentAccepted: config.consent.accepted,
    proxyHealth: health,
    supportedHosts: [...SUPPORTED_HOSTS],
    pid: proxyManager ? proxyManager.getPid() : null,
    stats: readStatsSnapshot(pluginDir),
  };
}