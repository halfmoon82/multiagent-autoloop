// 套餐额度查询的服务商目录与响应解析（纯函数，无网络、无 fs）。
// 注意：本文件里的上游返回结构为合成模拟约定，未用官方套餐账号实测；
// 真实字段若有出入，以实测为准再调整 parseQuota。
// 测试一律使用 127.0.0.1 mock 或临时目录里的 node 桩脚本，不访问真实服务商。

// ---------- 服务商目录 ----------

const HTTP_PROVIDERS = {
  kimi: {
    id: 'kimi', name: 'Kimi 套餐', kind: 'http',
    defaultUrl: 'https://api.kimi.com/coding', path: '/v1/usages',
    envKey: 'KIMI_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_KIMI_URL',
    official: 'https://www.kimi.com',
  },
  zhipu: {
    id: 'zhipu', name: '智谱 GLM Coding Plan', kind: 'http',
    defaultUrl: 'https://open.bigmodel.cn', path: '/api/monitor/usage/quota/limit',
    envKey: 'ZHIPU_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_ZHIPU_URL',
    official: 'https://bigmodel.cn',
  },
  minimax: {
    id: 'minimax', name: 'MiniMax M Plan', kind: 'http',
    defaultUrl: 'https://api.minimax.cn', path: '/backend/account/token_plan/remains_percent',
    envKey: 'MINIMAX_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_MINIMAX_URL',
    official: 'https://platform.minimax.cn',
  },
  xiaomi: {
    id: 'xiaomi', name: '小米 MiMo Token Plan', kind: 'http',
    defaultUrl: 'https://token-plan-cn.xiaomimimo.com', path: '/v1/platform/token_plan',
    envKey: 'XIAOMI_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_XIAOMI_URL',
    official: 'https://mimo.mi.com',
  },
  stepfun: {
    id: 'stepfun', name: '阶跃星辰 Step Plan', kind: 'http',
    defaultUrl: 'https://api.stepfun.com/step_plan', path: '/v1/usage',
    envKey: 'STEPFUN_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_STEPFUN_URL',
    official: 'https://platform.stepfun.com',
  },
  opencode: {
    id: 'opencode', name: 'OpenCode Go', kind: 'http',
    defaultUrl: 'https://opencode.ai/inference/go', path: '/v1/usage',
    envKey: 'OPENCODE_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_OPENCODE_URL',
    official: 'https://opencode.ai',
  },
  ollama: {
    id: 'ollama', name: 'Ollama Cloud', kind: 'http',
    defaultUrl: 'https://ollama.com', path: '/api/balance',
    envKey: 'OLLAMA_API_KEY', urlEnv: 'AUTOLOOP_QUOTA_OLLAMA_URL',
    official: 'https://ollama.com',
  },
};

const CLI_PROVIDERS = {
  openai: {
    id: 'openai', name: 'ChatGPT 套餐', kind: 'cli',
    defaultCmd: 'codex app-server', cmdEnv: 'AUTOLOOP_QUOTA_OPENAI_CMD',
    official: 'https://chatgpt.com',
  },
  google: {
    id: 'google', name: 'Google Antigravity 套餐', kind: 'cli',
    defaultCmd: 'agy usage --json', cmdEnv: 'AUTOLOOP_QUOTA_GOOGLE_CMD',
    official: 'https://antigravity.google',
  },
  aliyun: {
    id: 'aliyun', name: '阿里云百炼套餐', kind: 'cli',
    defaultCmd: 'bl usage {plan} --output json', cmdEnv: 'AUTOLOOP_QUOTA_ALIYUN_CMD',
    official: 'https://bailian.console.aliyun.com',
  },
  volcengine: {
    id: 'volcengine', name: '火山方舟套餐', kind: 'cli',
    defaultCmd: 'arkcli usage plan', cmdEnv: 'AUTOLOOP_QUOTA_VOLCENGINE_CMD',
    official: 'https://console.volcengine.com/ark',
  },
};

const UNSUPPORTED_PROVIDERS = {
  'claude-plan': { id: 'claude-plan', name: 'Claude 套餐', kind: 'unsupported', official: null },
  'xai-grok-build': { id: 'xai-grok-build', name: 'xAI Grok Build', kind: 'unsupported', official: null },
  'tencent-token-plan': { id: 'tencent-token-plan', name: '腾讯云 Token Plan', kind: 'unsupported', official: null },
  'baidu-qianfan': { id: 'baidu-qianfan', name: '百度千帆', kind: 'unsupported', official: 'https://cloud.baidu.com/product/qianfan.html' },
  workbuddy: { id: 'workbuddy', name: 'WorkBuddy / CodeBuddy', kind: 'unsupported', official: 'https://www.codebuddy.ai' },
  'github-copilot': { id: 'github-copilot', name: 'GitHub Copilot', kind: 'unsupported', official: 'https://github.com/features/copilot' },
  'gemini-cli': { id: 'gemini-cli', name: 'Gemini CLI', kind: 'unsupported', official: null },
  mistral: { id: 'mistral', name: 'Mistral', kind: 'unsupported', official: null },
};

export const PROVIDERS = Object.freeze(
  Object.freeze({ ...HTTP_PROVIDERS, ...CLI_PROVIDERS, ...UNSUPPORTED_PROVIDERS }),
);

// ---------- 地址识别 ----------

// 取小写主机名：去 scheme/端口/路径；无 scheme 时按 https 补；非法或空返回 null。
export function normalizeHost(url) {
  if (typeof url !== 'string') return null;
  const raw = url.trim();
  if (!raw) return null;
  const candidate = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  return host || null;
}

function safeUrl(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

// 路径按 '/' 分段做前缀比较（避免 includes 的 '/codingx' 误命中）。
function pathSegments(pathname) {
  return String(pathname || '').split('/').filter(Boolean);
}

function hasSegmentPrefix(prefix, full) {
  if (prefix.length > full.length) return false;
  return prefix.every((seg, i) => seg === full[i]);
}

// 官方地址匹配表（主机名精确匹配 + 路径段前缀）。
const OFFICIAL_MATCHES = [
  { providerId: 'kimi', hosts: ['api.kimi.com', 'api.kimi.ai'], prefixes: [['coding']] },
  { providerId: 'zhipu', hosts: ['open.bigmodel.cn', 'api.z.ai'], prefixes: [[]] },
  { providerId: 'minimax', hosts: ['api.minimax.cn', 'api.minimax.io'], prefixes: [[]] },
  { providerId: 'xiaomi', hosts: ['token-plan-cn.xiaomimimo.com'], prefixes: [[]] },
  { providerId: 'stepfun', hosts: ['api.stepfun.com'], prefixes: [['step_plan']] },
  { providerId: 'opencode', hosts: ['opencode.ai'], prefixes: [['inference', 'go'], ['zen', 'go']] },
  { providerId: 'ollama', hosts: ['ollama.com'], prefixes: [[]] },
  // aliyun 两个地址未对官方文档核对。
  {
    providerId: 'aliyun',
    hosts: ['coding.dashscope.aliyuncs.com', 'token-plan.cn-beijing.maas.aliyuncs.com'],
    prefixes: [[]],
  },
  // volcengine 的 /api/plan 未核对官方文档。
  {
    providerId: 'volcengine',
    hosts: ['ark.cn-beijing.volces.com'],
    prefixes: [['api', 'coding'], ['api', 'plan']],
  },
];

// 只能证明是 API 地址、不能证明是套餐：planAddress 一律 false。
const NON_PROOF_HOSTS = {
  'api.anthropic.com': 'claude-plan',
  'api.x.ai': 'xai-grok-build',
  'api.lkeap.cloud.tencent.com': 'tencent-token-plan',
  'qianfan.baidubce.com': 'baidu-qianfan',
  'api.githubcopilot.com': 'github-copilot',
  'generativelanguage.googleapis.com': 'gemini-cli',
  'api.mistral.ai': 'mistral',
};

// 识别 baseUrl 属于哪个服务商；命中 env 覆盖或官方套餐地址时 planAddress 为 true。
export function recognizeService(baseUrl, env = {}) {
  const base = safeUrl(baseUrl);
  if (!base) return null;
  const host = base.hostname.toLowerCase();
  const segments = pathSegments(base.pathname);

  // 1) 用户覆盖地址优先：同 origin 且路径以其路径为前缀，多个命中取路径最长者。
  let best = null;
  for (const provider of Object.values(HTTP_PROVIDERS)) {
    const override = safeUrl(env?.[provider.urlEnv]);
    if (!override) continue;
    if (override.origin !== base.origin) continue;
    const prefix = pathSegments(override.pathname);
    if (!hasSegmentPrefix(prefix, segments)) continue;
    if (!best || prefix.length > best.length) best = { providerId: provider.id, length: prefix.length };
  }
  if (best) return { providerId: best.providerId, planAddress: true };

  // 2) 官方套餐地址：主机名精确匹配 + 路径段前缀。
  for (const rule of OFFICIAL_MATCHES) {
    if (!rule.hosts.includes(host)) continue;
    if (rule.prefixes.some((prefix) => hasSegmentPrefix(prefix, segments))) {
      return { providerId: rule.providerId, planAddress: true };
    }
  }

  // 3) 纯 API 地址：能认出服务商，但证明不了套餐。
  if (NON_PROOF_HOSTS[host]) return { providerId: NON_PROOF_HOSTS[host], planAddress: false };

  return null;
}

// 同一服务商的其他官方区域地址（查询用）。
const REGION_ALIASES = {
  kimi: { 'api.kimi.ai': 'https://api.kimi.ai/coding' },
  zhipu: { 'api.z.ai': 'https://api.z.ai' },
  minimax: { 'api.minimax.io': 'https://api.minimax.io' },
};

// 查询用的 base 地址：env 覆盖优先，其次同服务商的其他官方区域，最后默认地址。
export function queryBaseUrl(providerId, baseUrl, env = {}) {
  const override = typeof env?.[PROVIDERS[providerId]?.urlEnv] === 'string'
    ? env[PROVIDERS[providerId].urlEnv].trim()
    : '';
  if (override) return override.replace(/\/+$/, '');

  const host = normalizeHost(baseUrl);
  const alias = host ? REGION_ALIASES[providerId]?.[host] : null;
  if (alias) return alias;

  return PROVIDERS[providerId]?.defaultUrl ?? '';
}

// ---------- 周期解析 ----------

const PERIOD_LABELS = {
  '5h': '5 小时剩余',
  weekly: '本周剩余',
  monthly: '本月剩余',
  'coding-plan': 'Coding Plan 剩余',
  'token-plan': 'Token Plan 剩余',
  'agent-plan': 'Agent Plan 剩余',
  'm-plan': 'M Plan 剩余',
  personal: '套餐剩余',
  go: 'Go 套餐剩余',
  cloud: 'Cloud 剩余',
};

// 百分比只接受有限 number 或非空数字字符串；null/''/true/NaN 都算缺失，绝不落回 0。
function readPercent(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const num = Number(value);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

function clamp(value) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

// resetAt：ISO 字符串、Unix 秒或毫秒 → toISOString()；无效或缺失 → null。
function readResetAt(value) {
  if (value == null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value === 0) return null;
    const ms = Math.abs(value) >= 1e11 ? value : value * 1000;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) return readResetAt(Number(text));
    const date = new Date(text);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  return null;
}

function readText(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

// 把一条原始记录整理成 period；used/remaining 都缺则返回 null。
export function period({ id, used, remaining, total, unit, resetAt } = {}) {
  const usedRaw = readPercent(used);
  const remainingRaw = readPercent(remaining);
  let usedValue = null;
  let remainingValue = null;
  if (usedRaw != null) {
    usedValue = clamp(usedRaw);
    remainingValue = 100 - usedValue;
  } else if (remainingRaw != null) {
    remainingValue = clamp(remainingRaw);
    usedValue = 100 - remainingValue;
  } else {
    return null;
  }
  const periodId = typeof id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(id.trim()) ? id.trim() : 'personal';
  return {
    id: periodId,
    label: PERIOD_LABELS[periodId] ?? `${periodId} 剩余`,
    remaining: remainingValue,
    used: usedValue,
    total: typeof total === 'number' && Number.isFinite(total) ? total : null,
    unit: typeof unit === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(unit.trim()) ? unit.trim() : null,
    resetAt: readResetAt(resetAt),
  };
}

// ---------- 错误与响应解析 ----------

export class QuotaError extends Error {
  constructor(code, message, status = 'error') {
    super(message);
    this.name = 'QuotaError';
    this.code = code;
    this.message = message;
    this.status = status;
  }
}

const USED_KEYS = ['used_percent', 'usedPercent', 'current_percent_used'];
const REMAINING_KEYS = ['remains_percent', 'remaining_percent', 'remainingPercent'];
const RESET_KEYS = ['reset_at', 'resetAt', 'next_reset_time', 'resetsAt', 'resets_at'];

function pickFirst(source, keys) {
  for (const key of keys) {
    if (source[key] !== undefined) return source[key];
  }
  return undefined;
}

function toPeriod(raw, fallbackId) {
  if (!raw || typeof raw !== 'object') return null;
  return period({
    id: readText(raw.id) ?? readText(raw.period) ?? fallbackId,
    used: pickFirst(raw, USED_KEYS),
    remaining: pickFirst(raw, REMAINING_KEYS),
    total: raw.total,
    unit: raw.unit,
    resetAt: pickFirst(raw, RESET_KEYS),
  });
}

function collect(list) {
  const periods = (Array.isArray(list) ? list : [])
    .map((item) => toPeriod(item, null))
    .filter(Boolean);
  return periods;
}

function finish(periods) {
  if (!periods.length) throw new QuotaError('invalid_response', '返回内容无法识别');
  return periods;
}

// openai 的 window 缺失时按分钟数推断。
function openaiWindow(entry, fallbackId) {
  const window = readText(entry.window);
  if (window) return window;
  const mins = Number(entry.windowDurationMins ?? entry.window_minutes);
  if (Number.isFinite(mins) && mins > 0) {
    if (mins === 300) return '5h';
    if (mins === 10080) return 'weekly';
    return `${mins}m`;
  }
  return fallbackId;
}

// 解析某服务商的返回体（合成模拟约定）。业务错误与结构不可识别都抛固定文案的 QuotaError。
export function parseQuota(providerId, body, { plan } = {}) {
  if (!body || typeof body !== 'object') {
    throw new QuotaError('invalid_response', '返回内容无法识别');
  }

  switch (providerId) {
    case 'kimi': {
      if (body.code !== undefined && body.code !== 0) {
        throw new QuotaError('upstream_error', '服务商返回错误');
      }
      return finish(collect(body?.data?.usages));
    }
    case 'zhipu': {
      if (body.success === false) throw new QuotaError('upstream_error', '服务商返回错误');
      const limits = Array.isArray(body?.data?.limits) ? body.data.limits : [];
      return finish(limits.map((item) => {
        const type = typeof item?.type === 'string' ? item.type : '';
        const mapped = type === 'TIME_LIMIT' ? '5h' : type === 'WEEKLY_LIMIT' ? 'weekly' : type.toLowerCase();
        return toPeriod(item, mapped || 'personal');
      }).filter(Boolean));
    }
    case 'minimax': {
      const statusCode = body?.base_resp?.status_code;
      if (statusCode !== undefined && Number(statusCode) !== 0) {
        throw new QuotaError('upstream_error', '服务商返回错误');
      }
      return finish([toPeriod(body, 'm-plan')].filter(Boolean));
    }
    case 'xiaomi': {
      if (body.code !== undefined && body.code !== 0) {
        throw new QuotaError('upstream_error', '服务商返回错误');
      }
      return finish([toPeriod(body?.data, 'personal')].filter(Boolean));
    }
    case 'stepfun': {
      return finish(collect(body?.usage?.periods));
    }
    case 'opencode': {
      return finish([toPeriod(body, 'go')].filter(Boolean));
    }
    case 'ollama': {
      return finish([toPeriod(body?.balance, 'cloud')].filter(Boolean));
    }
    case 'openai': {
      const limits = body?.rateLimits;
      if (!limits || typeof limits !== 'object') {
        throw new QuotaError('invalid_response', '返回内容无法识别');
      }
      const slots = [['primary', '5h'], ['secondary', 'weekly']];
      const periods = slots.flatMap(([key, fallbackId]) => {
        const entry = limits[key];
        if (!entry || typeof entry !== 'object') return [];
        const built = toPeriod({ ...entry, id: openaiWindow(entry, fallbackId) }, fallbackId);
        return built ? [built] : [];
      });
      return finish(periods);
    }
    case 'google': {
      return finish(collect(body?.quotas));
    }
    case 'aliyun': {
      return finish([toPeriod(body, readText(body?.plan) ?? readText(plan) ?? 'personal')].filter(Boolean));
    }
    case 'volcengine': {
      return finish(collect(body?.plans));
    }
    default:
      throw new QuotaError('invalid_response', '返回内容无法识别');
  }
}
