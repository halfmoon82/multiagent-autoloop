/**
 * billion-context 跨宿主接线构造器：为 Codex、Claude Code、Antigravity 构造隔离代理环境。
 *
 * Spec §1.1 wiring.mjs、§4.2 故障降级直连。
 *
 * 设计原则：
 * - 纯函数/薄适配层，不直接启动进程。
 * - 代理未就绪、异常或健康检查超时时，自动降级为原样直连并标注 degraded。
 * - 未支持宿主（如 WorkBuddy）透传直连不报错。
 * - 兼容用户原有中转地址串联（保留已有 OPENAI_BASE_URL / ANTHROPIC_BASE_URL 等）。
 */

import { isSessionWired } from './manager.mjs';

// ─── 宿主类型常量 ───────────────────────────────────────────────────────────

export const HOST_CODex = 'codex';
export const HOST_CODEX = HOST_CODex;
export const HOST_CLAUDE = 'claude';
export const HOST_ANTIGRAVITY = 'antigravity';
export const SUPPORTED_HOSTS = Object.freeze([HOST_CODEX, HOST_CLAUDE, HOST_ANTIGRAVITY]);

// ─── 接线结果类型 ───────────────────────────────────────────────────────────

/**
 * @typedef {object} WiringResult
 * @property {boolean} wired - 是否已接线代理
 * @property {boolean} degraded - 是否降级直连
 * @property {string|null} degradedReason - 降级原因
 * @property {object} env - 最终环境变量（已合并代理或直连）
 * @property {object|null} proxyConfig - 代理配置（仅 wired=true 时有值）
 * @property {string} host - 宿主类型
 */

// ─── 代理环境变量构造 ───────────────────────────────────────────────────────

/**
 * 为指定宿主构造代理环境变量。
 *
 * 各宿主使用不同的变量名指向本机隔离代理：
 * - Codex: OPENAI_BASE_URL / OPENAI_API_BASE（兼容旧版）
 * - Claude: ANTHROPIC_BASE_URL
 * - Antigravity: AGY_LLM_GATEWAY_URL（复用现有中转变量名）
 *
 * @param {string} host - 宿主类型
 * @param {object} proxyInfo - 代理信息 { host, port, sessionId }
 * @param {object} baseEnv - 基础环境变量
 * @returns {object} 合并后的环境变量
 */
// 各宿主指向本机代理的环境变量名，以及可用于串联的上游中转变量名（Spec §1.1）
const HOST_TARGET_ENV_KEYS = Object.freeze({
  [HOST_CODex]: ['OPENAI_BASE_URL', 'OPENAI_API_BASE'],
  [HOST_CLAUDE]: ['ANTHROPIC_BASE_URL'],
  [HOST_ANTIGRAVITY]: ['AGY_LLM_GATEWAY_URL'],
});

/**
 * 提取用户原有的上游中转地址（Spec §1.1 兼容串联）。
 *
 * 用户可能把中转地址配在 OPENAI_BASE_URL / OPENAI_API_BASE / ANTHROPIC_BASE_URL /
 * AGY_LLM_GATEWAY_URL 中任一变量。接线代理后必须把原值保留到
 * BILLION_CONTEXT_UPSTREAM_URL，否则原有中转地址会被静默丢弃。
 *
 * @param {object} baseEnv
 * @returns {string|null}
 */
function extractUpstreamUrl(host, baseEnv = {}, proxyUrl = null) {
  const hostKeys = HOST_TARGET_ENV_KEYS[host] || [];
  for (const key of hostKeys) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.trim() && value.trim() !== proxyUrl) {
      return value.trim();
    }
  }
  return null;
}

/**
 * @param {string} host
 * @param {object} proxyInfo - { host, port, sessionId, upstreamUrl }
 * @param {object} baseEnv
 * @returns {{ env: object, upstreamUrl: string|null }}
 */
function buildProxyEnv(host, proxyInfo, baseEnv) {
  const { host: proxyHost = '127.0.0.1', port, sessionId } = proxyInfo;
  const proxyUrl = `http://${proxyHost}:${port}`;
  const env = { ...baseEnv };

  // 会话级隔离标识（Spec §4.3 并发会话隔离）
  if (sessionId) {
    env.BILLION_CONTEXT_SESSION_ID = String(sessionId);
  }

  // 原有中转地址串联：原值优先取 proxyInfo.upstreamUrl，否则按当前宿主从 baseEnv 提取
  const upstreamUrl = (typeof proxyInfo.upstreamUrl === 'string' && proxyInfo.upstreamUrl.trim())
    ? proxyInfo.upstreamUrl.trim()
    : extractUpstreamUrl(host, baseEnv, proxyUrl);
  if (upstreamUrl) {
    env.BILLION_CONTEXT_UPSTREAM_URL = upstreamUrl;
  }

  const targetKeys = HOST_TARGET_ENV_KEYS[host] || [];
  for (const key of targetKeys) {
    env[key] = proxyUrl;
  }

  return { env, upstreamUrl };
}

/**
 * 为未支持宿主构造直连环境（原样透传，不注入代理变量）。
 *
 * @param {object} baseEnv
 * @returns {object}
 */
function buildDirectEnv(baseEnv) {
  return { ...baseEnv };
}

// ─── 健康检查与降级判定 ─────────────────────────────────────────────────────

/**
 * 检查代理健康状态并决定是否降级。
 *
 * @param {object} opts
 * @param {object} opts.config - billion-context 配置
 * @param {string} opts.sessionKind - 'userSession' | 'backgroundTask'
 * @param {object} [opts.proxyHealth] - 代理健康状态 { status, reason }
 * @param {number} [opts.healthTimeoutMs] - 健康检查超时
 * @returns {{ shouldWire: boolean, degraded: boolean, degradedReason: string|null }}
 */
function evaluateWiring({ config, sessionKind, proxyHealth = null, healthTimeoutMs = 800 }) {
  // 1. 检查三层开关
  if (!isSessionWired(config, sessionKind)) {
    return { shouldWire: false, degraded: false, degradedReason: null };
  }

  // 2. 检查代理健康状态
  if (!proxyHealth) {
    return { shouldWire: false, degraded: true, degradedReason: '代理未启动' };
  }

  if (proxyHealth.status === 'healthy') {
    return { shouldWire: true, degraded: false, degradedReason: null };
  }

  if (proxyHealth.status === 'degraded') {
    return {
      shouldWire: false,
      degraded: true,
      degradedReason: proxyHealth.reason || '代理健康检查失败',
    };
  }

  // status === 'stopped' 或其他
  return {
    shouldWire: false,
    degraded: true,
    degradedReason: proxyHealth.reason || '代理已停止',
  };
}

// ─── 主接线函数 ─────────────────────────────────────────────────────────────

/**
 * 为指定会话构造 billion-context 接线环境。
 *
 * @param {object} opts
 * @param {string} opts.host - 宿主类型（'codex' | 'claude' | 'antigravity' | 其它）
 * @param {object} opts.config - billion-context 配置（已加载）
 * @param {'userSession'|'backgroundTask'} opts.sessionKind - 会话类型
 * @param {object} [opts.proxyHealth] - 代理健康状态
 * @param {object} [opts.proxyInfo] - 代理信息 { host, port, sessionId }
 * @param {object} [opts.baseEnv] - 基础环境变量（默认 process.env）
 * @param {number} [opts.healthTimeoutMs] - 健康检查超时
 * @returns {WiringResult} 接线结果
 */
export function buildSessionWiring({
  host,
  config,
  sessionKind,
  proxyHealth = null,
  proxyInfo = null,
  baseEnv = process.env,
  healthTimeoutMs = 800,
} = {}) {
  const normalizedHost = String(host || '').toLowerCase().trim();
  const isSupported = SUPPORTED_HOSTS.includes(normalizedHost);

  // 未支持宿主：直接透传直连，不报错
  if (!isSupported) {
    return {
      wired: false,
      degraded: false,
      degradedReason: null,
      env: buildDirectEnv(baseEnv),
      proxyConfig: null,
      host: normalizedHost,
    };
  }

  // 评估是否应接线
  const { shouldWire, degraded, degradedReason } = evaluateWiring({
    config,
    sessionKind,
    proxyHealth,
    healthTimeoutMs,
  });

  if (!shouldWire) {
    return {
      wired: false,
      degraded,
      degradedReason,
      env: buildDirectEnv(baseEnv),
      proxyConfig: null,
      host: normalizedHost,
    };
  }

  // 端口合法性兜底：缺失或非法端口自动降级直连，避免拼出 http://127.0.0.1:undefined
  const portNum = Number(proxyInfo?.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return {
      wired: false,
      degraded: true,
      degradedReason: '代理端口无效',
      env: buildDirectEnv(baseEnv),
      proxyConfig: null,
      host: normalizedHost,
    };
  }

  // 接线：构造代理环境。buildProxyEnv 返回 { env, upstreamUrl }，
  // 必须解构，否则 result.env 会变成包装对象而非环境变量映射。
  const { env, upstreamUrl } = buildProxyEnv(normalizedHost, { ...(proxyInfo || {}), port: portNum }, baseEnv);
  const proxyConfig = {
    host: proxyInfo?.host || '127.0.0.1',
    port: portNum,
    sessionId: proxyInfo?.sessionId || null,
    upstreamUrl,
  };

  return {
    wired: true,
    degraded: false,
    degradedReason: null,
    env,
    proxyConfig,
    host: normalizedHost,
  };
}

/**
 * 批量为多个会话构造接线（用于测试与批量场景）。
 *
 * @param {Array<{host: string, sessionKind: string, sessionId?: string}>} sessions
 * @param {object} commonOpts - 公共选项（config, proxyHealth, proxyInfo, baseEnv）
 * @returns {Array<WiringResult>}
 */
export function buildBatchWiring(sessions, commonOpts = {}) {
  if (!Array.isArray(sessions)) return [];
  return sessions.map(session => buildSessionWiring({
    host: session.host,
    sessionKind: session.sessionKind,
    ...commonOpts,
    proxyInfo: {
      ...(commonOpts.proxyInfo || {}),
      sessionId: session.sessionId,
    },
  }));
}

/**
 * 检查宿主是否支持 billion-context 接线。
 *
 * @param {string} host
 * @returns {boolean}
 */
export function isHostSupported(host) {
  return SUPPORTED_HOSTS.includes(String(host || '').toLowerCase().trim());
}

/**
 * 获取宿主的显示名称。
 *
 * @param {string} host
 * @returns {string}
 */
export function getHostLabel(host) {
  const labels = {
    codex: 'Codex',
    claude: 'Claude Code',
    antigravity: 'Antigravity',
  };
  return labels[String(host || '').toLowerCase()] || host;
}