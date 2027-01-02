/**
 * billion-context 跨宿主接线构造器：为 Codex、Claude Code、Antigravity 构造隔离代理环境。
 *
 * Spec §1.1 wiring.mjs、§4.2 故障降级直连。
 *
 * 设计原则：
 * - 薄适配层，不直接启动进程；Codex 仅为控制台生成的专用配置构造改写计划。
 * - 代理未就绪、异常或健康检查超时时，自动降级为原样直连并标注 degraded。
 * - 未支持宿主（如 WorkBuddy）透传直连不报错。
 * - 保留原有中转：通常使用 /bili/ 包装；Go Gemini SDK 使用已绑定上游的默认入口。
 * - 会话标识经上游请求侧真实认可的 x-acp-session 请求头传递（上游 0.1.219 实证：
 *   x-bili-session 只是响应头，请求侧默认头为 sessionHeader ?? "x-acp-session"），
 *   不再伪造上游不读的自造变量。
 */

import { isSessionWired, DEFAULT_GEMINI_UPSTREAM } from './manager.mjs';
import { buildCodexHomeConfig } from './codex.mjs';
import { startSseRelay } from './sse-relay.mjs';

const SSE_RELAY_REQUIRED = 'Antigravity SSE 过滤入口未就绪，已降级直连';

// 上游 billion-context 请求侧默认会话请求头（env.ACP_SESSION_HEADER ?? fileConfig.sessionHeader ?? "x-acp-session"）
export const ACP_SESSION_HEADER = 'x-acp-session';

// ─── 宿主类型常量 ───────────────────────────────────────────────────────────

export const HOST_CODex = 'codex';
export const HOST_CODEX = HOST_CODex;
export const HOST_CLAUDE = 'claude';
export const HOST_ANTIGRAVITY = 'antigravity';
export const HOST_WORKBUDDY = 'workbuddy';
export const SUPPORTED_HOSTS = Object.freeze([HOST_CODEX, HOST_CLAUDE, HOST_ANTIGRAVITY, HOST_WORKBUDDY]);

// ─── 接线结果类型 ───────────────────────────────────────────────────────────

/**
 * @typedef {object} WiringResult
 * @property {boolean} wired - 是否已接线代理
 * @property {boolean} degraded - 是否降级直连
 * @property {string|null} degradedReason - 降级原因
 * @property {object} env - 最终环境变量（已合并代理或直连）
 * @property {object|null} proxyConfig - 代理配置（仅 wired=true 时有值）
 * @property {string} host - 宿主类型
 * @property {string|null} sessionId - 会话标识
 * @property {object} headers - 会话请求头映射（已接线且有 sessionId 时为 { 'x-acp-session': '<id>' }，否则 {}），
 *   供 Codex/Antigravity/调度侧程序化透传，不污染宿主环境变量
 * @property {number} healthTimeoutMs - 健康检查超时（受 800ms 上限约束）
 */

// ─── 代理环境变量构造 ───────────────────────────────────────────────────────

/**
 * 各宿主的目标环境变量名、官方默认上游地址、会话标识自定义头变量名。
 *
 * 通常使用 <proxyOrigin>/bili/<上游地址>；Gemini Go SDK 使用代理已绑定的默认上游。
 */
const HOST_CONFIG = Object.freeze({
  [HOST_CODex]: {
    targetEnvKeys: ['OPENAI_BASE_URL', 'OPENAI_API_BASE'],
    defaultUpstream: 'https://api.openai.com/v1',
    customHeaderEnv: null, // Codex 无官方自定义头变量
  },
  [HOST_CLAUDE]: {
    targetEnvKeys: ['ANTHROPIC_BASE_URL'],
    defaultUpstream: 'https://api.anthropic.com',
    customHeaderEnv: 'ANTHROPIC_CUSTOM_HEADERS', // Claude Code 官方自定义头变量
  },
  [HOST_ANTIGRAVITY]: {
    targetEnvKeys: ['CLOUD_CODE_URL'],
    defaultUpstream: 'https://daily-cloudcode-pa.googleapis.com',
    customHeaderEnv: null, // Antigravity 无官方自定义头变量
  },
  // WorkBuddy = CodeBuddy CLI（OpenAI chat completions 线），上游 bili 0.1.219 的 codebuddy 车道读这个变量做 /bili/ 重写。
  // 上游必须是 CLI 自己的模型 API 端点（product.json endpoint + /v2 = https://www.codebuddy.ai/v2）：
  // tencent.sso.codebuddy.cn/v2 只是 Remote Control 默认地址，模型请求发过去会被 APISIX 401 拒（2027-01-01 实测）。
  [HOST_WORKBUDDY]: {
    targetEnvKeys: ['CODEBUDDY_BASE_URL'],
    defaultUpstream: 'https://www.codebuddy.ai/v2',
    customHeaderEnv: null,
  },
});

/**
 * 提取用户原有的上游中转地址（Spec §1.1 兼容串联）。
 *
 * 用户可能把中转地址配在宿主对应的目标环境变量中。接线代理后
 * 原值须原样拼在 /bili/ 之后，确保原有中转地址不被静默丢弃。
 *
 * @param {string} host
 * @param {object} baseEnv
 * @returns {string|null}
 */
function extractUpstreamUrl(host, baseEnv = {}) {
  const cfg = HOST_CONFIG[host];
  if (!cfg) return null;
  for (const key of cfg.targetEnvKeys) {
    const value = baseEnv[key];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return null;
}

/**
 * 构造会话标识相关环境变量。
 *
 * 上游 billion-context 请求侧经 x-acp-session 请求头读取会话标识
 * （x-bili-session 只是上游响应头，请求侧不读；也不存在 BILI_SESSION_HEADER_* 变量），
 * 因此只走宿主官方自定义头通道（如 Claude Code 的 ANTHROPIC_CUSTOM_HEADERS，
 * 多个头以换行符 \n 分隔），不注入任何上游不读的自造变量。
 *
 * @param {string} host
 * @param {string|null} sessionId
 * @param {object} env - 将被就地修改的环境变量对象
 */
function applySessionHeaders(host, sessionId, env) {
  if (!sessionId) return;

  // 宿主支持的自定义头通道：Claude Code 官方 ANTHROPIC_CUSTOM_HEADERS（\n 分隔多值）
  const cfg = HOST_CONFIG[host];
  if (cfg?.customHeaderEnv) {
    const headerPair = `${ACP_SESSION_HEADER}: ${sessionId}`;
    const existing = typeof env[cfg.customHeaderEnv] === 'string' ? env[cfg.customHeaderEnv].trim() : '';
    const alreadySet = existing
      .split('\n')
      .some(line => line.trim().toLowerCase().startsWith(`${ACP_SESSION_HEADER}:`));
    if (alreadySet) {
      // 已含同名头，避免重复追加
      return;
    }
    // 已有自定义头时以 \n 拼接追加，不覆盖
    env[cfg.customHeaderEnv] = existing ? `${existing}\n${headerPair}` : headerPair;
  }
}

/**
 * 构造 WiringResult.headers：已接线且有 sessionId 时输出上游真实会话请求头映射。
 *
 * @param {string|null} sessionId
 * @returns {object}
 */
function buildSessionHeaders(sessionId) {
  return sessionId ? { [ACP_SESSION_HEADER]: String(sessionId) } : {};
}

/**
 * @param {string} host
 * @param {object} proxyInfo - { host, port, sessionId, proxyUrl, upstreamUrl }
 * @param {object} baseEnv
 * @returns {{ env: object, upstreamUrl: string|null }}
 */
function buildProxyEnv(host, proxyInfo, baseEnv) {
  const { host: proxyHost = '127.0.0.1', port, sessionId } = proxyInfo;
  // 复用 manager 暴露的实际 proxyUrl，不再写死端口
  const proxyOrigin = (host === HOST_ANTIGRAVITY && proxyInfo.sseRelayUrl) || ((typeof proxyInfo.proxyUrl === 'string' && proxyInfo.proxyUrl.trim())
    ? proxyInfo.proxyUrl.trim().replace(/\/+$/, '')
    : `http://${proxyHost}:${port}`);
  const env = { ...baseEnv };

  // 原有中转地址串联：优先取 proxyInfo.upstreamUrl，否则按当前宿主从 baseEnv 提取
  const cfg = HOST_CONFIG[host];
  const upstreamUrl = (typeof proxyInfo.upstreamUrl === 'string' && proxyInfo.upstreamUrl.trim())
    ? proxyInfo.upstreamUrl.trim()
    : extractUpstreamUrl(host, baseEnv);

  // 统一格式：<proxyOrigin>/bili/<上游地址>，严禁输出裸 <proxyOrigin>；
  // 防重复包装：上游地址已以 <proxyOrigin>/bili/ 开头时直接使用，不再二次嵌套
  const effectiveUpstream = upstreamUrl || cfg?.defaultUpstream || '';
  const wrappedUrl = upstreamUrl && upstreamUrl.startsWith(`${proxyOrigin}/bili/`)
    ? upstreamUrl
    : `${proxyOrigin}/bili/${effectiveUpstream}`;

  const targetKeys = cfg?.targetEnvKeys || [];
  for (const key of targetKeys) {
    env[key] = wrappedUrl;
  }

  // Go SDK path.Join 会破坏 /bili/http://，只能使用已确认 ACP_UPSTREAM 的默认入口。
  if (host === HOST_ANTIGRAVITY) {
    env.GOOGLE_GEMINI_BASE_URL = proxyOrigin;
  }

  // 会话标识：经上游请求侧真实认可的 x-acp-session 头传递（Claude 宿主），
  // 不注入上游不读的自造变量
  applySessionHeaders(host, sessionId, env);

  return { env, upstreamUrl: upstreamUrl || null };
}

/**
 * 识别 billion-context 留下的本地包装地址。只有回环地址且路径含 /bili/
 * 才会命中，普通用户中转地址必须在降级时继续保留。
 *
 * @param {unknown} value
 * @returns {boolean}
 */
function isStaleBiliProxyUrl(value) {
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    const loopback = url.hostname === '127.0.0.1' || url.hostname === '::1' || url.hostname === 'localhost';
    return loopback && (url.pathname === '/bili' || url.pathname.startsWith('/bili/'));
  } catch {
    return false;
  }
}

/**
 * 构造直连环境。降级后不能复用失活 billion-context 的本地 /bili/ 包装，
 * 否则后台任务仍会路由到已关闭或不健康的代理；普通用户中转地址原样保留。
 *
 * @param {object} baseEnv
 * @param {string} [host]
 * @returns {object}
 */
export function buildDirectEnv(baseEnv, host = null) {
  const env = { ...baseEnv };
  const targetKeys = HOST_CONFIG[host]?.targetEnvKeys || [];
  for (const key of targetKeys) {
    if (isStaleBiliProxyUrl(env[key])) delete env[key];
  }
  return env;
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
function evaluateWiring({ config, sessionKind, host = null, proxyHealth = null, healthTimeoutMs = 800 }) {
  // 1. 检查三层开关（含宿主默认隔离：antigravity 默认不接线）
  if (!isSessionWired(config, sessionKind, host)) {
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
 * @param {object} [opts.proxyInfo] - 代理信息 { host, port, sessionId, geminiUpstreamUrl }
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
  mcpScriptPath = null,
} = {}) {
  const normalizedHost = String(host || '').toLowerCase().trim();
  const isSupported = SUPPORTED_HOSTS.includes(normalizedHost);

  // healthTimeoutMs 约束：受 800ms 硬上限，非法值回退默认 800ms
  const clampedTimeout = (Number.isFinite(healthTimeoutMs) && healthTimeoutMs > 0)
    ? Math.min(healthTimeoutMs, 800)
    : 800;

  // 未支持宿主：直接透传直连，不报错
  if (!isSupported) {
    return {
      wired: false,
      degraded: false,
      degradedReason: null,
      env: buildDirectEnv(baseEnv, normalizedHost),
      proxyConfig: null,
      host: normalizedHost,
      sessionId: null,
      headers: {},
      healthTimeoutMs: clampedTimeout,
    };
  }

  // 评估是否应接线
  const { shouldWire, degraded, degradedReason } = evaluateWiring({
    config,
    sessionKind,
    host: normalizedHost,
    proxyHealth,
    healthTimeoutMs: clampedTimeout,
  });

  if (!shouldWire) {
    return {
      wired: false,
      degraded,
      degradedReason,
      env: buildDirectEnv(baseEnv, normalizedHost),
      proxyConfig: null,
      host: normalizedHost,
      sessionId: proxyInfo?.sessionId || null,
      headers: {},
      healthTimeoutMs: clampedTimeout,
    };
  }

  // 两种 provider 都可被 CLI 配置选中；任一显式地址无法确认时整次接线原样降级。
  if (normalizedHost === HOST_ANTIGRAVITY) {
    let reason = null;
    for (const [key, value] of Object.entries({
      CLOUD_CODE_URL: proxyInfo?.upstreamUrl ?? baseEnv.CLOUD_CODE_URL,
      GOOGLE_GEMINI_BASE_URL: baseEnv.GOOGLE_GEMINI_BASE_URL,
      proxyUrl: proxyInfo?.proxyUrl,
    })) {
      if (value === undefined) continue;
      try {
        if (!['http:', 'https:'].includes(new URL(value).protocol)) throw new Error('protocol');
      } catch {
        reason = `Antigravity ${key} 地址无效，已降级直连`;
        break;
      }
    }
    const proxyOrigin = proxyInfo?.proxyUrl?.replace(/\/+$/, '')
      || `http://${proxyInfo?.host || '127.0.0.1'}:${proxyInfo?.port}`;
    const geminiUpstream = baseEnv.GOOGLE_GEMINI_BASE_URL === proxyOrigin
      ? proxyInfo?.geminiUpstreamUrl
      : baseEnv.GOOGLE_GEMINI_BASE_URL || DEFAULT_GEMINI_UPSTREAM;
    if (!reason && (!proxyInfo?.geminiUpstreamUrl || geminiUpstream !== proxyInfo.geminiUpstreamUrl)) {
      reason = 'Antigravity Gemini 上游未确认绑定到代理，已降级直连';
    }
    if (!reason && !proxyInfo?.sseRelayUrl) reason = SSE_RELAY_REQUIRED;
    if (!reason) {
      try {
        const relay = new URL(proxyInfo.sseRelayUrl);
        if (relay.protocol !== 'http:' || relay.hostname !== '127.0.0.1' || !relay.port || relay.username || relay.password
          || relay.pathname !== '/' || relay.search || relay.hash) throw new Error('invalid relay');
      } catch { reason = SSE_RELAY_REQUIRED; }
    }
    if (reason) return {
      wired: false, degraded: true, degradedReason: reason,
      env: buildDirectEnv(baseEnv, normalizedHost), proxyConfig: null, host: normalizedHost,
      sessionId: proxyInfo?.sessionId || null, headers: {}, healthTimeoutMs: clampedTimeout,
    };
  }

  // 端口合法性兜底：缺失或非法端口自动降级直连，避免拼出 http://127.0.0.1:undefined
  const portNum = Number(proxyInfo?.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    return {
      wired: false,
      degraded: true,
      degradedReason: '代理端口无效',
      env: buildDirectEnv(baseEnv, normalizedHost),
      proxyConfig: null,
      host: normalizedHost,
      sessionId: proxyInfo?.sessionId || null,
      headers: {},
      healthTimeoutMs: clampedTimeout,
    };
  }

  // 接线：构造代理环境。buildProxyEnv 返回 { env, upstreamUrl }，
  // 必须解构，否则 result.env 会变成包装对象而非环境变量映射。
  const { env, upstreamUrl } = buildProxyEnv(normalizedHost, { ...(proxyInfo || {}), port: portNum }, baseEnv);
  const sessionIdOut = proxyInfo?.sessionId || null;
  let codexUpstream = null;
  let codexConfig = null;
  if (normalizedHost === HOST_CODEX) {
    try {
      const origin = proxyInfo?.proxyUrl?.replace(/\/+$/, '') || `http://${proxyInfo?.host || '127.0.0.1'}:${portNum}`;
      const mcpServer = mcpScriptPath ? { command: process.execPath, args: [mcpScriptPath], env: { BILI_MCP_PROXY: origin } } : null;
      const result = buildCodexHomeConfig({ env: baseEnv, proxyOrigin: origin, sessionId: sessionIdOut, mcpServer });
      codexUpstream = result.upstream;
      codexConfig = result.config;
      env.OPENAI_BASE_URL = env.OPENAI_API_BASE = result.wrapped;
    } catch {
      return { wired: false, degraded: true, degradedReason: 'Codex 专用供应商配置或会话头无法确认接线，已降级直连',
        env: buildDirectEnv(baseEnv, normalizedHost), proxyConfig: null, host: normalizedHost, sessionId: sessionIdOut,
        headers: {}, healthTimeoutMs: clampedTimeout };
    }
  }
  const proxyConfig = {
    host: proxyInfo?.host || '127.0.0.1',
    port: portNum,
    sessionId: sessionIdOut,
    upstreamUrl: codexUpstream || upstreamUrl,
  };

  return {
    wired: true,
    degraded: false,
    degradedReason: null,
    env,
    ...(codexConfig ? { codexConfig } : {}),
    proxyConfig,
    host: normalizedHost,
    sessionId: sessionIdOut,
    // 供 Codex/Antigravity/调度侧程序化透传请求头，不污染环境变量
    headers: buildSessionHeaders(sessionIdOut),
    healthTimeoutMs: clampedTimeout,
  };
}

/** Async ownership boundary: only a listening filter may enable Antigravity. */
export async function prepareSessionWiring({ startRelay = startSseRelay, onDegraded = () => {}, ...opts } = {}) {
  const direct = buildSessionWiring(opts);
  if (direct.degradedReason !== SSE_RELAY_REQUIRED) return direct;
  let relay;
  let result;
  let failed = false;
  const degrade = () => {
    const reason = 'Antigravity SSE 过滤转发异常，已标记降级；本次请求未重放，请重新开启会话';
    if (failed) return;
    failed = true;
    if (result) Object.assign(result, { wired: false, degraded: true, degradedReason: reason });
    onDegraded(reason);
  };
  try {
    const info = opts.proxyInfo;
    relay = await startRelay({ proxyUrl: info.proxyUrl || `http://${info.host || '127.0.0.1'}:${info.port}`,
      sessionId: info.sessionId, onFailure: degrade });
    if (failed) throw new Error('SSE listener failed during startup');
    result = buildSessionWiring({ ...opts, proxyInfo: { ...info, sseRelayUrl: relay.url } });
    if (!result.wired) { await relay.close(); return result; }
    result.close = relay.close;
    return result;
  } catch {
    await relay?.close();
    return { ...direct, degradedReason: 'Antigravity SSE 过滤入口启动失败，已降级直连' };
  }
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
    workbuddy: 'WorkBuddy',
  };
  return labels[String(host || '').toLowerCase()] || host;
}
