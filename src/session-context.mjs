// 会话上下文窗口与手动压缩层（工程规格 §1.2 / §2.3 / §3 单一权威纯函数模块）：
// - 只读采集普通/设计会话的上下文占用 contextUsage，绝不伪造数字（未知模型窗口置 null）
// - 颜色分级硬规则：ratio==null→unknown；<0.60→green；[0.60,0.80)→orange；>=0.80→red
// - 双路径手动压缩决策：已接线 billion-context 走插件折叠指令，否则宿主支持时走原生 /compact
// - 调度会话（scheduling / session.hub）固定 applicable: false，且不参与手动压缩
// 本模块不做任何 IO、不启动任何进程，供 server / scheduling-session / 设备端路由直接复用。

/** 上下文数据源（只读采集优先级，绝不伪造）。 */
export const CONTEXT_SOURCES = Object.freeze({
  ACP_USAGE_UPDATE: 'acp-usage-update',
  CODEX_TOKEN_COUNT: 'codex-token-count',
  PROVIDER_TURN_REPORT: 'provider-turn-report',
});

/** 环形指示器颜色分级（Spec §1.2 硬规则）。 */
export const CONTEXT_LEVELS = Object.freeze(['green', 'orange', 'red', 'unknown']);

/** 手动压缩模式（Spec §2.3 枚举）。 */
export const COMPACT_MODES = Object.freeze(['plugin-fold', 'native', 'unsupported']);

/** 支持宿主原生 /compact 的宿主（Spec §1.2：codex-acp / claude-agent-acp / agy acp）。 */
export const NATIVE_COMPACT_HOSTS = Object.freeze(['codex', 'claude', 'antigravity']);

/** 调度类会话 kind（固定不展示圆环与手动压缩）。 */
const SCHEDULING_SESSION_KINDS = new Set(['scheduling', 'hub', 'session.hub']);

/** 调度类会话 id 前缀（session.hub.* 亦属调度会话）。 */
const SCHEDULING_SESSION_PREFIX = 'session.hub';

/**
 * 已知模型上下文窗口表（人工核对的保守子集）。
 *
 * 只对明确已知的模型族映射窗口；未命中一律返回 null，由上层置
 * `windowTokens: null, ratio: null, level: 'unknown'`，绝不编造数字。
 */
export const MODEL_CONTEXT_WINDOWS = Object.freeze({
  // Anthropic Claude（含带日期版本后缀）
  'claude-opus-4': 200_000,
  'claude-sonnet-4': 200_000,
  'claude-3-7-sonnet': 200_000,
  'claude-3-5-sonnet': 200_000,
  'claude-3-5-haiku': 200_000,
  'claude-3-haiku': 200_000,
  'claude-3-opus': 200_000,
  // Google Gemini
  'gemini-2.5-pro': 1_048_576,
  'gemini-2.5-flash': 1_048_576,
  'gemini-2.0-flash': 1_000_000,
  'gemini-1.5-pro': 2_000_000,
  'gemini-1.5-flash': 1_000_000,
  // OpenAI
  'gpt-4.1': 1_047_576,
  'o4-mini': 200_000,
  'o3': 200_000,
  'gpt-4o': 128_000,
  'gpt-4-turbo': 128_000,
  'gpt-4': 8_192,
  'gpt-3.5-turbo': 16_385,
});

// 最长键优先，避免 'gpt-4' 抢走 'gpt-4o-*' 的匹配。
const MODEL_KEYS_BY_LENGTH = Object.freeze(
  Object.keys(MODEL_CONTEXT_WINDOWS).sort((a, b) => b.length - a.length),
);

/** 手动压缩相关错误码（Spec §3）。 */
export const COMPACT_ERROR_CODES = Object.freeze({
  NOT_APPLICABLE: 'COMPACT_NOT_APPLICABLE',
  SESSION_BUSY: 'SESSION_BUSY',
  SESSION_CLOSED: 'SESSION_CLOSED',
  UNSUPPORTED: 'COMPACT_UNSUPPORTED',
  PLUGIN_NOT_READY: 'PLUGIN_NOT_READY',
});

/** 会话上下文错误：携带 HTTP status 与稳定 code，供路由直接映射响应。 */
export class SessionContextError extends Error {
  constructor(code, message, { status = 400, mode = null } = {}) {
    super(message);
    this.name = 'SessionContextError';
    this.code = code;
    this.status = status;
    this.mode = mode;
  }
}

function toIsoNow(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

/**
 * 解析模型上下文窗口长度。
 *
 * @param {string} model - 模型标识（如 'claude-sonnet-4-5-20250929'、'gemini-1.5-pro'）
 * @returns {number|null} 窗口 token 数；无法确定时返回 null（诚实未知，绝不编造）
 */
export function resolveModelContextWindow(model) {
  const raw = String(model || '').toLowerCase().trim();
  if (!raw) return null;
  // 1M 长上下文变体（claude-...-[1m] / ...-1m 后缀）显式覆盖
  if (/(?:^|[-_[])(?:1m|1000k)(?:$|[\]_-])/.test(raw) && raw.startsWith('claude')) return 1_000_000;
  for (const key of MODEL_KEYS_BY_LENGTH) {
    if (raw.startsWith(key)) {
      return MODEL_CONTEXT_WINDOWS[key];
    }
  }
  return null;
}

/**
 * 颜色分级（纯函数单一权威，Spec §1.2）。
 *
 * @param {number|null} ratio - 占用比例；null 表示窗口未知
 * @returns {'green'|'orange'|'red'|'unknown'}
 */
export function contextLevelFor(ratio) {
  if (ratio === null || ratio === undefined || ratio === '' || typeof ratio === 'boolean') return 'unknown';
  const value = Number(ratio);
  if (!Number.isFinite(value) || value < 0) return 'unknown';
  if (value >= 0.8) return 'red';
  if (value >= 0.6) return 'orange';
  return 'green';
}

function normalizeCount(value) {
  // null/undefined/''/非数值一律诚实置 null，绝不当成 0（0 会伪造出「零占用」）
  if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null;
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.round(num) : null;
}

/**
 * 归一化 contextUsage 输入，接受多路数据源的常见字段别名。
 *
 * @param {object} input
 * @param {string} [input.sessionKind] - 'userSession' | 'designSession' | 'scheduling' | 'session.hub'
 * @param {string} [input.sessionId]
 * @param {string} [input.model] - 模型标识（用于窗口解析）
 * @param {number} [input.usedTokens] - 已用 token（别名：used、inputTokens、promptTokenCount）
 * @param {number} [input.windowTokens] - 窗口 token（别名：contextWindow、size、modelContextWindow）
 * @param {string} [input.source] - 数据源（别名未提供时按 usedTokens/windowTokens 是否齐全推断）
 * @param {boolean} [input.pluginWired] - 该会话是否已接线 billion-context
 * @param {string} [input.host] - 宿主类型
 * @param {Date|string} [input.now]
 * @returns {object} 归一化后的 contextUsage
 */
export function normalizeContextUsage(input = {}) {
  const sessionKind = String(input.sessionKind || '').trim();
  const sessionId = String(input.sessionId || '');
  const scheduling =
    SCHEDULING_SESSION_KINDS.has(sessionKind) || sessionId.startsWith(SCHEDULING_SESSION_PREFIX);

  if (scheduling) {
    // 调度会话固定只返回 applicable:false（Spec §1.2 / §2.3）
    return { applicable: false };
  }

  const usedTokens = normalizeCount(
    input.usedTokens ?? input.used ?? input.inputTokens ?? input.promptTokenCount ?? null,
  );
  const explicitWindow = normalizeCount(
    input.windowTokens ?? input.contextWindow ?? input.size ?? input.modelContextWindow ?? null,
  );
  const model = typeof input.model === 'string' ? input.model : null;
  const windowTokens = explicitWindow ?? resolveModelContextWindow(model);

  const known = usedTokens !== null && windowTokens !== null && windowTokens > 0;
  const ratio = known ? Math.min(1, Math.max(0, usedTokens / windowTokens)) : null;
  const source =
    typeof input.source === 'string' && input.source
      ? input.source
      : known
        ? CONTEXT_SOURCES.PROVIDER_TURN_REPORT
        : null;

  const host = String(input.host || '').toLowerCase().trim();
  const pluginWired = input.pluginWired === true;
  const nativeSupported = NATIVE_COMPACT_HOSTS.includes(host);
  const compactSupported = pluginWired || nativeSupported;
  const compactMode = pluginWired ? 'plugin-fold' : nativeSupported ? 'native' : 'unsupported';

  return {
    applicable: true,
    // 诚实回传：窗口未知时仍保留已用量，只把 windowTokens/ratio 置 null
    usedTokens,
    windowTokens,
    ratio,
    percent: ratio === null ? null : Math.round(ratio * 100),
    level: contextLevelFor(ratio),
    source,
    model,
    compactMode,
    compactSupported,
    updatedAt: toIsoNow(input.now),
  };
}

/**
 * 构造会话视图 contextUsage（供 SchedulingSessionManager 会话视图挂载）。
 *
 * @param {object} input - 同 normalizeContextUsage
 * @returns {object} contextUsage
 */
export function buildContextUsage(input = {}) {
  return normalizeContextUsage(input);
}

/**
 * 解析手动压缩模式（不校验忙碌/关闭状态，仅按接线与宿主能力分流）。
 *
 * @param {object} opts
 * @param {boolean} [opts.pluginWired]
 * @param {string} [opts.host]
 * @returns {'plugin-fold'|'native'|'unsupported'}
 */
export function resolveCompactMode({ pluginWired = false, host = '' } = {}) {
  if (pluginWired === true) return 'plugin-fold';
  const normalized = String(host || '').toLowerCase().trim();
  return NATIVE_COMPACT_HOSTS.includes(normalized) ? 'native' : 'unsupported';
}

/**
 * 生成插件折叠指令提示词（Spec §1.2：要求模型立即调用 billion-context 的 compress
 * 工具折叠早期历史，避免与宿主原生 /compact 互相拦截打架）。
 *
 * @param {object} [opts]
 * @param {string} [opts.language] - 'zh' | 'en'（默认 zh）
 * @returns {string} 折叠提示词
 */
export function buildPluginFoldPrompt({ language = 'zh' } = {}) {
  const tool = 'billion-context 的 compress 工具';
  if (String(language).toLowerCase() === 'en') {
    return [
      'Please compress the conversation context now.',
      `Invoke the ${tool} immediately to fold the earlier history messages into a compact summary,`,
      'and keep all recent messages, decisions, file paths and code verbatim.',
      'Do not summarize with the host-native /compact command.',
    ].join(' ');
  }
  return [
    '请立即压缩当前会话上下文。',
    `请立刻调用 ${tool} 把较早的历史消息折叠为紧凑摘要，`,
    '并逐字保留最近的消息、结论、文件路径与代码内容。',
    '不要改用宿主原生 /compact 命令。',
  ].join('');
}

/**
 * 双路径手动压缩决策（Spec §3 错误契约单一权威）。
 *
 * 仅允许普通/设计会话且空闲时执行：
 * - 调度会话 -> `400 COMPACT_NOT_APPLICABLE`
 * - 会话忙碌 -> `409 SESSION_BUSY`
 * - 会话已关闭 -> `409 SESSION_CLOSED`
 * - 已接线 billion-context -> `plugin-fold`（附折叠提示词）
 * - 宿主支持原生 /compact -> `native`
 * - 其余 -> `400 COMPACT_UNSUPPORTED`
 *
 * @param {object} opts
 * @param {string} [opts.sessionKind]
 * @param {string} [opts.sessionId]
 * @param {boolean} [opts.busy] - 会话是否忙碌（正在推理/执行工具）
 * @param {string} [opts.status] - 会话状态（'closing' / 'closed' 视为已关闭）
 * @param {boolean} [opts.pluginWired] - 该会话是否已接线且启用了 billion-context
 * @param {string} [opts.host]
 * @param {object} [opts.usage] - 可选 contextUsage（优先用其 compactMode）
 * @param {Date} [opts.now]
 * @returns {{ mode: 'plugin-fold'|'native', prompt: string|null, host: string, usage: object|null }}
 * @throws {SessionContextError}
 */
export function decideManualCompact({
  sessionKind = '',
  sessionId = '',
  busy = false,
  status = '',
  pluginWired = false,
  host = '',
  usage = null,
} = {}) {
  const kind = String(sessionKind || '').trim();
  const id = String(sessionId || '');
  if (SCHEDULING_SESSION_KINDS.has(kind) || id.startsWith(SCHEDULING_SESSION_PREFIX)) {
    throw new SessionContextError(
      COMPACT_ERROR_CODES.NOT_APPLICABLE,
      '调度会话不支持手动压缩上下文。',
      { status: 400, code: COMPACT_ERROR_CODES.NOT_APPLICABLE },
    );
  }

  const state = String(status || '').toLowerCase().trim();
  if (state === 'closed' || state === 'closing') {
    throw new SessionContextError(
      COMPACT_ERROR_CODES.SESSION_CLOSED,
      '会话已关闭，无法压缩上下文。',
      { status: 409, code: COMPACT_ERROR_CODES.SESSION_CLOSED },
    );
  }

  if (busy === true) {
    throw new SessionContextError(
      COMPACT_ERROR_CODES.SESSION_BUSY,
      '会话正在忙碌，请等待当前任务结束后再压缩上下文。',
      { status: 409, code: COMPACT_ERROR_CODES.SESSION_BUSY },
    );
  }

  const normalizedHost = String(host || '').toLowerCase().trim();
  const mode = usage?.compactMode && COMPACT_MODES.includes(usage.compactMode)
    ? usage.compactMode
    : resolveCompactMode({ pluginWired, host: normalizedHost });

  if (mode === 'plugin-fold') {
    return {
      mode: 'plugin-fold',
      prompt: buildPluginFoldPrompt({}),
      host: normalizedHost,
      usage,
    };
  }

  if (mode === 'native') {
    return { mode: 'native', prompt: '/compact', host: normalizedHost, usage };
  }

  throw new SessionContextError(
    COMPACT_ERROR_CODES.UNSUPPORTED,
    '当前平台既未启用 billion-context 压缩插件，也不支持原生 /compact 命令。',
    { status: 400, code: COMPACT_ERROR_CODES.UNSUPPORTED },
  );
}

/**
 * 从 ACP `usage_update` 通知构造 contextUsage。
 *
 * @param {object} notification - ACP usage_update 的 { used, size, model?, sessionId? }
 * @param {object} [extra] - 透传给 normalizeContextUsage 的补充字段
 * @returns {object} contextUsage
 */
export function contextUsageFromAcpUpdate(notification = {}, extra = {}) {
  return normalizeContextUsage({
    ...extra,
    usedTokens: notification?.used ?? notification?.usedTokens ?? null,
    windowTokens: notification?.size ?? notification?.windowTokens ?? null,
    model: notification?.model ?? extra.model ?? null,
    sessionId: notification?.sessionId ?? extra.sessionId ?? '',
    sessionKind: extra.sessionKind ?? '',
    source: CONTEXT_SOURCES.ACP_USAGE_UPDATE,
    now: extra.now,
  });
}