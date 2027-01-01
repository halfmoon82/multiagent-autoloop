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
import http from 'node:http';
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
export const SUPPORTED_HOSTS = Object.freeze(['codex', 'claude', 'antigravity', 'workbuddy']);
export const PROXY_HOST = '127.0.0.1';
export const DEFAULT_HEALTH_TIMEOUT_MS = 800;
// Spec §4.2 硬上限：本机健康探测超时不得超过 800ms，超时即降级直连
export const MAX_HEALTH_TIMEOUT_MS = 800;
export const DEFAULT_GEMINI_UPSTREAM = 'https://generativelanguage.googleapis.com';
export const DEFAULT_SHUTDOWN_GRACE_MS = 3000;
// P1-1：spawn 后等待异步 error 事件（如 ENOENT）落地的最短窗口
const SPAWN_SETTLE_MS = 15;
// P1-1：延迟就绪窗口——真实 billion-context 冷启动可能延迟上百毫秒才监听端口，
// 故启动后在期限内按间隔轮询探活，而非一次性探测即降级。
export const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;
export const DEFAULT_STARTUP_POLL_INTERVAL_MS = 100;
// P2-2：默认安装器（npm 子进程）总时限，超时即终止子进程，不留孤儿
export const DEFAULT_INSTALL_TIMEOUT_MS = 120_000;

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
  ACP_AUTO_UPDATE: '0',
  BILLION_CONTEXT_NO_UPDATE: '1',
  BILLION_CONTEXT_DISABLE_TELEMETRY: '1',
  BILLION_CONTEXT_NO_ANNOUNCE: '1',
});

// 强制禁用上游自动更新的 CLI 参数（仅 --no-auto-update 被上游认可）
export const DISABLE_UPDATE_ARGS = Object.freeze(['--no-auto-update']);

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
    // AGY/Antigravity 默认不接线：实测会丢失 Gemini functionCall.thought_signature 并破坏隐式缓存前缀/绕过保活代理。
    applyToAntigravity: false,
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
      applyToAntigravity: raw?.applyToAntigravity === true,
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
    applyToAntigravity: config.applyToAntigravity === true,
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
export function isSessionWired(config, sessionKind, host = null) {
  if (!config?.installed || config.enabled !== true) return false;
  const normalizedHost = String(host || '').toLowerCase().trim();
  if (normalizedHost === 'antigravity' && config.applyToAntigravity !== true) return false;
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
 * @param {number} [opts.startupTimeoutMs] - P1-1 延迟就绪启动窗口总时限
 * @param {number} [opts.startupPollIntervalMs] - P1-1 启动窗口内探活轮询间隔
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
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS,
  startupPollIntervalMs = DEFAULT_STARTUP_POLL_INTERVAL_MS,
} = {}) {
  let child = null;
  // P1-1：单飞防重入——启动进行中复用同一个 promise，绝不 stop 重启或多 spawn 进程
  let startPromise = null;
  // 停止单飞：并发 stop 复用同一个 promise，避免重复回收与「stop 未完就重 spawn」竞态
  let stopPromise = null;
  // P1-1：启动代数，stop() 递增以中止进行中的启动轮询并可靠回收子进程
  let startEpoch = 0;
  const resolvedStartupTimeoutMs = Math.max(Number(startupTimeoutMs) || 0, 0);
  const resolvedPollIntervalMs = Math.min(
    Math.max(Number(startupPollIntervalMs) || DEFAULT_STARTUP_POLL_INTERVAL_MS, 1),
    MAX_HEALTH_TIMEOUT_MS,
  );
  let lastHealth = { status: 'stopped', reason: null, checkedAt: null };
  let currentChildPid = null; // 用于 exit 回调身份校验
  let geminiUpstreamUrl = null;
  // P1-2：spawn 失败（ENOENT 等）的权威原因，独立于 lastHealth 保存，
  // 避免被后续 checkHealth 的「进程未运行」等笼统状态覆盖。
  let lastSpawnError = null;
  const killFn = processKillFn || ((pid, signal) => process.kill(pid, signal));
  const resolvedPort = port || Math.floor(Math.random() * (65535 - 1024)) + 1024;

  function buildChildEnv() {
    const safe = { ...env };
    // 严禁透传控制台密钥
    for (const key of FORBIDDEN_CHILD_ENV_KEYS) delete safe[key];
    // 强制禁用自动更新
    Object.assign(safe, DISABLE_UPDATE_ENV);
    // Go Gemini SDK 会折叠路径中的双斜杠，改走上游已支持的默认转发入口。
    geminiUpstreamUrl = env.GOOGLE_GEMINI_BASE_URL || DEFAULT_GEMINI_UPSTREAM;
    safe.ACP_UPSTREAM = geminiUpstreamUrl;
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

  // P1-2：spawn 失败原因（含错误码，如 ENOENT）必须原样保留，绝不丢弃或改写为笼统文案。
  function recordSpawnFailure(err) {
    lastSpawnError = err || new Error('spawn failed');
    lastHealth = {
      status: 'degraded',
      reason: String(lastSpawnError?.message || lastSpawnError),
      checkedAt: new Date().toISOString(),
      spawnError: lastSpawnError?.code || null,
    };
    return lastHealth;
  }

  // P1-1：会话侧探活——单一总超时定时器覆盖「请求 + 响应体」整个阶段。
  // 只在响应头到达时清定时器会让卡住的正文无限拖挂会话（黑洞端口），故超时即销毁 req/res。
  function probeHealth(timeoutMs = DEFAULT_HEALTH_TIMEOUT_MS) {
    const limitMs = Math.min(Math.max(Number(timeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS, 1), MAX_HEALTH_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      };
      const timer = setTimeout(() => {
        // 必须先落超时原因再销毁连接：destroy 触发的 aborted/error 会抢先把 reason 顶成 undefined
        const err = new Error(`健康探测超时（${limitMs}ms）`);
        err.code = 'ETIMEDOUT';
        fail(err);
        // 超时即销毁连接：黑洞端口（接受连接但永不响应）不得拖挂会话
        releaseSocket();
      }, limitMs);

      let req = null;
      let res = null;
      const releaseSocket = () => {
        if (res) { try { res.destroy(); } catch { /* 已销毁 */ } }
        if (req) { try { req.destroy(); } catch { /* 已销毁 */ } }
      };

      try {
        req = http.get(`http://127.0.0.1:${resolvedPort}/__bili/health`, (response) => {
          res = response;
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ statusCode: response.statusCode, body: data });
          });
          response.on('error', fail);
          response.on('aborted', fail);
        });
      } catch (err) {
        clearTimeout(timer);
        reject(err);
        return;
      }

      req.on('error', (err) => { releaseSocket(); fail(err); });
    });
  }

  // 尚未监听（拒连/不可达）属于「延迟就绪」，启动窗口内应继续轮询；
  // 已监听但无响应/超时属于会话侧硬上限，必须立即降级，绝不拖满启动窗口。
  const NOT_READY_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH']);
  function isNotReadyProbeError(err) {
    return NOT_READY_CODES.has(err?.code);
  }

  async function checkHealth() {
    // P1-2：spawn 失败后进程根本无法启动，必须持续 degraded 并保留原始错误码
    if (lastSpawnError) {
      return lastHealth.status === 'degraded'
        ? lastHealth
        : recordSpawnFailure(lastSpawnError);
    }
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
          notReady: isNotReadyProbeError(e),
        };
      } finally {
        if (timer) clearTimeout(timer);
      }
    } else {
      // P2-3：默认健康检查真实探测 HTTP GET http://127.0.0.1:<port>/__bili/health
      const timeoutMs = Math.min(
        Math.max(Number(healthTimeoutMs) || DEFAULT_HEALTH_TIMEOUT_MS, 1),
        MAX_HEALTH_TIMEOUT_MS,
      );
      try {
        const healthResult = await probeHealth(timeoutMs);

        if (healthResult.statusCode === 200) {
          lastHealth = {
            status: 'healthy',
            reason: null,
            checkedAt: new Date().toISOString(),
            port: resolvedPort,
            proxyUrl: `http://127.0.0.1:${resolvedPort}`,
          };
        } else {
          lastHealth = {
            status: 'degraded',
            reason: `健康检查返回 ${healthResult.statusCode}`,
            statusCode: healthResult.statusCode,
            checkedAt: new Date().toISOString(),
            port: resolvedPort,
            proxyUrl: `http://127.0.0.1:${resolvedPort}`,
          };
        }
      } catch (e) {
        const reason = String(e?.message || e);
        lastHealth = {
          status: 'degraded',
          reason: e?.code === 'ETIMEDOUT' ? `健康探测超时，已降级直连（${reason}）` : reason,
          checkedAt: new Date().toISOString(),
          timedOut: e?.code === 'ETIMEDOUT',
          notReady: isNotReadyProbeError(e),
          port: resolvedPort,
          proxyUrl: `http://127.0.0.1:${resolvedPort}`,
        };
      }
    }
    return lastHealth;
  }

  // P1-1：本次启动所属代数。stop() 一旦推进代数，本函数必须立即让位，
  // 既不 spawn 也不改写状态，否则中止后的旧启动会把新进程的健康状态拖回 degraded。
  function abortIfStale(epoch) {
    if (startEpoch !== epoch) return { alreadyRunning: false, started: false, health: getHealth() };
    return null;
  }

  async function runStart(epoch) {
    const stale = abortIfStale(epoch);
    if (stale) return stale;
    if (isChildAlive()) {
      const health = await checkHealth();
      if (health.status === 'healthy') {
        const aliveStale = abortIfStale(epoch);
        if (aliveStale) return aliveStale;
        return { alreadyRunning: true, started: true, health };
      }
      // 不健康则只回收子进程：不推进代数，避免把本次启动误判为外部中止
      await stopChild();
    }

    // spawn 前最后一道闸：回收/等待期间若已被 stop 中止，绝不 spawn 新进程
    const preSpawnStale = abortIfStale(epoch);
    if (preSpawnStale) return preSpawnStale;

    // P2-1：每次发起新 spawn 前清空历史 spawn 失败（如 ENOENT），
    // 否则修复启动条件后仍被粘性错误永久污染为重连 degraded。
    lastSpawnError = null;

    // P1-1：使用真实 npm 布局路径 node_modules/.bin/bili（实证 billion-context@0.1.219）
    const binPath = path.join(pluginDir, 'node_modules', '.bin', 'bili');
    const childEnv = buildChildEnv();
    // Spec §4.1：仅监听 127.0.0.1 的专用/随机本地端口，绝不对外暴露监听
    const args = ['--host', PROXY_HOST, '--port', String(resolvedPort), ...DISABLE_UPDATE_ARGS];

    // P1-2：捕获同步 spawn 错误（如 ENOENT），不崩溃宿主进程
    try {
      child = spawnFn(binPath, args, {
        env: childEnv,
        stdio: 'ignore', // P1-4：避免 pipe 未排空导致阻塞
        shell: false,
        detached: false,
      });
    } catch (err) {
      // 同步 spawn 失败（ENOENT 等），记录降级状态并返回
      recordSpawnFailure(err);
      child = null;
      currentChildPid = null;
      return { alreadyRunning: false, health: lastHealth };
    }

    // P1-2：捕获异步 spawn error（如 ENOENT），不崩溃宿主进程
    let spawnError = null;
    child.on('error', (err) => {
      spawnError = err;
      recordSpawnFailure(err);
      currentChildPid = null;
    });

    // P2-1：exit 回调必须校验 child 身份，避免旧进程 exit 清空新 child
    const thisChild = child;
    const thisChildPid = child.pid;
    child.once('exit', () => {
      if (currentChildPid === thisChildPid) {
        child = null;
        currentChildPid = null;
        // P1-2：spawn 失败导致的退出不得把 degraded+ENOENT 覆盖成笼统 stopped
        if (lastSpawnError) return;
        lastHealth = { status: 'stopped', reason: '进程已退出', checkedAt: new Date().toISOString() };
      }
    });

    currentChildPid = child.pid;

    // 等待一小段时间看是否有异步 spawn 错误（ENOENT 等）。
    // 无 pid 时异步 error 也可能在事件循环稍后才触发，故两种情况都要等一拍；
    // 但错误一旦落地立即 fail-fast，绝不等满启动窗口。
    await new Promise((resolve) => {
      const settleTimer = setTimeout(done, SPAWN_SETTLE_MS);
      function done() {
        clearTimeout(settleTimer);
        resolve();
      }
      thisChild.once('error', () => { clearTimeout(settleTimer); resolve(); });
      thisChild.once('exit', () => { clearTimeout(settleTimer); resolve(); });
    });

    // settle 后先判代数再看 child：stop 已把 child 置空，否则会被误判成「spawn 无 PID」
    // 而写下 recordSpawnFailure，把 stop 之后新启动的健康状态永久污染成 degraded。
    const settledStale = abortIfStale(epoch);
    if (settledStale) return settledStale;

    // 如果有 spawn 错误，返回降级状态（原始错误码/信息原样保留）
    if (spawnError) {
      return { alreadyRunning: false, started: false, health: lastHealth };
    }

    // 检查 child 是否成功创建
    if (!child || !child.pid) {
      recordSpawnFailure(new Error('spawn failed：子进程未启动（无 PID）'));
      return { alreadyRunning: false, started: false, health: lastHealth };
    }

    // P1-1：延迟就绪——在启动窗口内按间隔轮询探活，一旦 healthy 立即返回；
    // 尚未监听或启动中 503 继续轮询，超时/其他非 200 则立即降级。
    const deadline = Date.now() + resolvedStartupTimeoutMs;
    let lastProbe = await checkHealth();
    while (lastProbe.status !== 'healthy') {
      const notListeningYet = lastProbe.notReady === true || lastProbe.statusCode === 503;
      const remaining = deadline - Date.now();
      if (!notListeningYet || remaining <= 0 || startEpoch !== epoch) break;
      await new Promise((r) => setTimeout(r, Math.min(resolvedPollIntervalMs, remaining)));
      if (startEpoch !== epoch) break;
      if (!child?.pid) break; // 子进程提前退出：不重启，直接呈现退出后的状态
      lastProbe = await checkHealth();
    }
    return { alreadyRunning: false, started: lastProbe.status === 'healthy', health: lastProbe };
  }

  // P1-1：单飞防重入——启动进行中（含启动窗口内）的再次 start() 复用同一个 promise，
  // 绝不 stop 重启、绝不多 spawn 进程。
  async function start() {
    if (startPromise) return startPromise;
    // 代数在发起时定格：stop() 若在等待期间推进代数，runStart 会自行让位
    const epoch = startEpoch;
    const pending = (async () => {
      // stop 尚未收尾时必须等它杀完子进程，否则会与被中止的旧启动抢同一个 child
      if (stopPromise) await stopPromise;
      return runStart(epoch);
    })().finally(() => {
      if (startPromise === pending) startPromise = null;
    });
    startPromise = pending;
    return pending;
  }

  async function stop() {
    // P1-1：代数递增，中止任何进行中的启动轮询（避免 stop 后轮询又拉活状态）
    startEpoch += 1;
    // 停止单飞：并发 stop 复用同一次回收，绝不重复杀进程
    const aborted = startPromise;
    // 再次 stop 也须作废排队中的启动，否则后续 start 会复用已中止的结果
    startPromise = null;
    if (stopPromise) return stopPromise;
    const pending = (async () => {
      await stopChild();
      if (aborted) {
        await aborted.catch(() => {});
        // 旧启动可能在中止前又 spawn 出进程，回收后再清一次状态收尾
        if (child?.pid) await stopChild();
        lastSpawnError = null;
        lastHealth = { status: 'stopped', reason: null, checkedAt: new Date().toISOString() };
      }
    })().finally(() => {
      if (stopPromise === pending) stopPromise = null;
    });
    stopPromise = pending;
    return pending;
  }

  // 只负责回收子进程并重置状态，不推进代数：runStart 的不健康重启也要复用它
  async function stopChild() {
    if (!child?.pid) {
      child = null;
      currentChildPid = null;
      // 显式停止是一次干净重置：清空 spawn 失败粘性状态
      lastSpawnError = null;
      lastHealth = { status: 'stopped', reason: null, checkedAt: new Date().toISOString() };
      return;
    }
    const pid = child.pid;
    try {
      child.kill('SIGTERM');
      // 等待宽限期后 SIGKILL
      const deadline = Date.now() + shutdownGraceMs;
      while (Date.now() < deadline) {
        try { killFn(pid, 0); } catch { break; } // 进程已退出
        await new Promise(r => setTimeout(r, 50));
      }
      // 仍在运行则 SIGKILL 并等待实际退出（P2-1）
      let killed = false;
      try {
        killFn(pid, 0);
        child.kill('SIGKILL');
        killed = true;
      } catch { /* 已退出 */ }

      // 若已发 SIGKILL，等待进程实际退出（安全超时 2s）
      if (killed) {
        const exitDeadline = Date.now() + 2000;
        while (Date.now() < exitDeadline) {
          try {
            killFn(pid, 0); // 仍存活则继续等待
            await new Promise(r => setTimeout(r, 20));
          } catch {
            break; // 已退出
          }
        }
      }
    } finally {
      child = null;
      currentChildPid = null;
      lastSpawnError = null;
      lastHealth = { status: 'stopped', reason: '已停用', checkedAt: new Date().toISOString() };
    }
  }

  function getHealth() {
    return { ...lastHealth };
  }

  function getPid() {
    return child?.pid ?? null;
  }

  function getPort() {
    return resolvedPort;
  }

  function getProxyUrl() {
    return `http://127.0.0.1:${resolvedPort}`;
  }

  // 单一权威入口：restart / 关闭钩子都经由 api.stop()，保证回收路径唯一且可观测
  const api = {
    start,
    stop,
    checkHealth,
    getHealth,
    getPid,
    getPort,
    getProxyUrl,
    getGeminiUpstreamUrl: () => isChildAlive() ? geminiUpstreamUrl : null,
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
    // P2-1：exit 阶段只能同步回收：直接发 SIGKILL 兜底，避免遗留孤儿
    try {
      const pid = proxyManager.getPid();
      if (pid) process.kill(pid, 'SIGKILL');
    } catch { /* 忽略 */ }
  };

  async function onSignalFn(signal) {
    if (onSignal) {
      try { await onSignal(signal); } catch { /* 忽略 */ }
    }
    try {
      await proxyManager.stop();
    } catch { /* 回收失败不阻断退出 */ }
    // P2-2：清理完成后移除自身监听并向自身重新发送信号（标准退出语义）
    try {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
    } catch { /* 进程已退出 */ }
  }

  for (const signal of ['SIGINT', 'SIGTERM']) {
    const handler = () => { void onSignalFn(signal); };
    signalHandlers[signal] = handler;
    process.on(signal, handler);
  }
  // P2-1：exit 阶段同步 SIGKILL 回收子进程，防止异步宽限无法完成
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

/**
 * P2-2：异步执行安装子进程——绝不阻塞事件循环，并带总时限（超时即终止子进程，不留孤儿）。
 *
 * @param {string} file 可执行文件
 * @param {string[]} args
 * @param {object} options
 * @param {number} options.timeoutMs 总时限
 * @param {string} options.cwd
 * @param {object} options.env
 * @returns {Promise<{ stdout: string, stderr: string }>}
 */
function runInstallProcess(file, args, { timeoutMs, cwd, env }) {
  return new Promise((resolve, reject) => {
    let childProc;
    try {
      childProc = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    const collect = (chunk) => String(chunk);
    childProc.stdout?.on('data', (chunk) => { stdout += collect(chunk); });
    childProc.stderr?.on('data', (chunk) => { stderr += collect(chunk); });

    let killer = null;
    const timer = setTimeout(() => {
      timedOut = true;
      // 超时终止：先 SIGTERM，宽限后 SIGKILL，绝不留下孤儿安装进程
      try { childProc.kill('SIGTERM'); } catch { /* 已退出 */ }
      killer = setTimeout(() => {
        try { childProc.kill('SIGKILL'); } catch { /* 已退出 */ }
      }, 2000);
      if (typeof killer.unref === 'function') killer.unref();
    }, timeoutMs);

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    childProc.once('error', (err) => {
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      if (timedOut) { finish(new Error(`安装超时（${timeoutMs}ms）`)); return; }
      finish(err);
    });
    childProc.once('exit', (code, signal) => {
      clearTimeout(timer);
      if (killer) clearTimeout(killer);
      if (timedOut) {
        const err = new Error(`安装超时（${timeoutMs}ms），已终止安装子进程`);
        err.code = 'ETIMEDOUT';
        err.timedOut = true;
        err.stderr = stderr;
        finish(err);
        return;
      }
      if (code === 0) { finish(null); return; }
      const err = new Error(
        `安装失败：${file} 退出码 ${code ?? signal}${stderr.trim() ? `：${stderr.trim()}` : ''}`,
      );
      err.code = code ?? null;
      err.stdout = stdout;
      err.stderr = stderr;
      finish(err);
    });
  });
}

export async function installBillionContext({
  pluginDir,
  consentAccepted,
  version = 'latest',
  installerFn = null,
  env = process.env,
  homeDir = null,
  installTimeoutMs = DEFAULT_INSTALL_TIMEOUT_MS,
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

  // P3：重装保护——先备份旧 bin 和 node_modules，失败时还原
  const backupDir = path.join(isolatedDir, `.backup.${process.pid}.${randomBytes(4).toString('hex')}`);
  const backupBin = path.join(backupDir, 'bin');
  const backupNm = path.join(backupDir, 'node_modules');

  try {
    if (existsSync(path.join(isolatedDir, 'bin'))) {
      mkdirSync(backupBin, { recursive: true });
      await import('node:fs/promises').then(fs => fs.cp(path.join(isolatedDir, 'bin'), backupBin, { recursive: true }));
    }
    if (existsSync(nodeModules)) {
      mkdirSync(backupNm, { recursive: true });
      await import('node:fs/promises').then(fs => fs.cp(nodeModules, backupNm, { recursive: true }));
    }
  } catch { /* 备份失败不影响继续安装 */ }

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
      // 默认安装器：在隔离目录内 npm install，不触碰全局。
      // P2-2：走异步 runInstallProcess（spawn + 总时限 + 超时终止），绝不阻塞事件循环；
      // 超时/非零退出保留错误码与 stderr，交由下方 catch 还原备份并清理半成品。
      await runInstallProcess('npm', ['install', '--prefix', pluginDir, `billion-context@${version}`, '--no-global', '--no-fund', '--no-audit', ...DISABLE_UPDATE_ARGS], {
        timeoutMs: Math.max(Number(installTimeoutMs) || DEFAULT_INSTALL_TIMEOUT_MS, 1),
        cwd: pluginDir,
        env: installerEnv,
      });
    }
    // 安装成功，清理备份
    try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* 忽略 */ }
  } catch (err) {
    // P3：安装失败时尝试还原备份，保留旧可用状态
    try {
      if (existsSync(backupBin)) {
        rmSync(binDir, { recursive: true, force: true });
        await import('node:fs/promises').then(fs => fs.cp(backupBin, binDir, { recursive: true }));
      }
      if (existsSync(backupNm)) {
        rmSync(nodeModules, { recursive: true, force: true });
        await import('node:fs/promises').then(fs => fs.cp(backupNm, nodeModules, { recursive: true }));
      }
    } catch { /* 还原失败不掩盖原始错误 */ }

    // Spec §3：安装失败必须清理半成品，且绝不写入 config.json（避免"已安装"假象）
    // 注意：仅在备份不存在时才清理（P3 已还原旧状态时跳过）
    if (!existsSync(backupBin) || !existsSync(backupNm)) {
      await cleanupFailedInstall({ pluginDir, binDir, nodeModules, existedNodes });
    }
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
    applyToAntigravity: false,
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
    applyToAntigravity: config.applyToAntigravity === true,
    consentAccepted: config.consent.accepted,
    proxyHealth: health,
    supportedHosts: [...SUPPORTED_HOSTS],
    pid: proxyManager ? proxyManager.getPid() : null,
    stats: readStatsSnapshot(pluginDir),
  };
}
