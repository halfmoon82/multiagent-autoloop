// 套餐余量：发现本机工具实际连到哪家套餐 → 合并同一账号 → 向那一家查询 → 单飞缓存。
// 余量属于套餐账号，不属于工具或模型。新增一家服务商只需在 HTTP_PROVIDERS / CLI_PROVIDERS 加一份定义。
//
// ⚠️ 未实测声明：下列各家的返回结构都是合成的模拟约定（docs/2026-12-25-platform-balance-prd.md），
// 没有用任何官方套餐账号核对过；同义字段只是合理兼容。解析不出时按查询失败处理，绝不补 0 或估算。
//
// 凭据边界：密钥只在本模块内存里，只放进发往所属服务商地址的 Authorization 头；
// 错误文案全部是本地固定文字，不含上游正文、stderr 或底层异常信息。
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPlatformId, parseTierAgent, SETTINGS_FILE } from './platform-models.mjs';
import { resolveExecutable } from './platform-probe.mjs';
import { isCoordAgent } from './session-execution.mjs';

export const PLAN_QUOTA_TTL_MS = 60_000;
// 手机端单个请求 8 秒即判定断连，服务端必须先于它给出「查询超时」。
const HTTP_TIMEOUT_MS = 5_000;
const CLI_TIMEOUT_MS = 6_500;
// 发往上游前稍等一下，让同一时刻到达的其他客户端请求并入同一次查询。
const COALESCE_MS = 30;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const digest = value => createHash('sha256').update(String(value)).digest('hex');
const isObject = value => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const list = value => (Array.isArray(value) ? value : []);
const text = value => (typeof value === 'string' ? value.trim() : '');
const readText = file => { try { return readFileSync(file, 'utf8'); } catch { return null; } };
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

class QuotaFailure extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const invalidResponse = () => new QuotaFailure('error', 'invalid_response', '服务商返回的内容无法识别');
const rejected = () => new QuotaFailure('error', 'upstream_error', '服务商拒绝了这次查询');
const timedOut = () => new QuotaFailure('error', 'timeout', '查询超时');
const needsLogin = () => new QuotaFailure('needs-login', 'needs_login', '命令行还没有登录');
const LOGIN_REQUIRED = /not (?:logged|signed) in|log ?in required|please (?:log|sign) ?in|unauthenticated|not authenticated|authentication required|未登录|请先登录|需要登录|尚未登录/i;

// ---------------------------------------------------------------------------
// 周期归一化
// ---------------------------------------------------------------------------
const PERIOD_LABELS = {
  '5h': '5 小时剩余', daily: '今日剩余', weekly: '本周剩余', monthly: '本月剩余',
  'coding-plan': 'Coding Plan 剩余', 'token-plan': 'Token Plan 剩余', 'agent-plan': 'Agent Plan 剩余',
  'm-plan': 'M Plan 剩余', personal: '套餐剩余', go: '套餐剩余', cloud: '套餐剩余', plan: '套餐剩余',
};
const PERIOD_ALIASES = {
  '5hour': '5h', '5hours': '5h', '5-hour': '5h', '5-hours': '5h', 'five-hour': '5h', '300m': '5h',
  day: 'daily', '24h': 'daily', week: 'weekly', '7d': 'weekly', month: 'monthly', '30d': 'monthly',
};

function number(...values) {
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) return Number(value);
  }
  return null;
}
const percent = value => Math.round(Math.min(100, Math.max(0, value)));

export function normalizeResetAt(value) {
  const numeric = number(value);
  let date;
  // 数字按量级区分秒与毫秒；不带时区的时间文本按 UTC 解释，避免结果随控制台所在时区变化。
  if (numeric !== null) { if (numeric <= 0) return null; date = new Date(numeric < 1e11 ? numeric * 1000 : numeric); }
  else {
    const raw = text(value);
    if (!raw) return null;
    date = new Date(/\d:\d/.test(raw) && !/(?:z|[+-]\d{2}:?\d{2})$/i.test(raw) ? `${raw.replace(' ', 'T')}Z` : raw);
  }
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function periodId(raw, fallback) {
  const id = text(raw).toLowerCase().replace(/[\s_]+/g, '-');
  if (!/^[a-z0-9][a-z0-9.-]{0,31}$/.test(id)) return fallback;
  return PERIOD_ALIASES[id] || id;
}

/** 一条上游额度 → 一个周期；没有可用百分比时返回 null，不补 0。 */
export function normalizePeriod(raw, fallbackId = 'plan') {
  if (!isObject(raw)) return null;
  const total = number(raw.total, raw.limit);
  let used = number(raw.used_percent, raw.usedPercent, raw.current_percent_used, raw.used_percentage);
  let remaining = number(raw.remaining_percent, raw.remainingPercent, raw.remains_percent);
  if (used === null && remaining === null && total > 0) {
    const usedAmount = number(raw.used); const left = number(raw.remaining);
    if (usedAmount !== null) used = usedAmount / total * 100;
    else if (left !== null) remaining = left / total * 100;
  }
  if (used === null && remaining === null) return null;
  // 只给一侧时由它反推另一侧，保证两个整数相加为 100。
  used = used === null ? 100 - percent(remaining) : percent(used);
  remaining = remaining === null ? 100 - used : percent(remaining);
  const id = periodId(raw.id ?? raw.period ?? raw.window ?? raw.plan, fallbackId);
  const unit = text(raw.unit);
  return {
    id, label: PERIOD_LABELS[id] || `${id} 剩余`, remaining, used, total,
    unit: /^[a-z]{1,16}$/i.test(unit) ? unit : null,
    resetAt: normalizeResetAt(raw.reset_at ?? raw.resetAt ?? raw.resetsAt ?? raw.next_reset_time ?? raw.nextResetTime),
  };
}

function periodsOf(rows) {
  const seen = new Map(); const periods = [];
  for (const row of rows) {
    const period = normalizePeriod(row);
    if (!period) continue;
    const count = (seen.get(period.id) || 0) + 1; seen.set(period.id, count);
    periods.push(count > 1 ? { ...period, id: `${period.id}-${count}` } : period);
  }
  if (!periods.length) throw invalidResponse();
  return periods;
}

// ---------------------------------------------------------------------------
// 第一类：密钥直查（7 家）。hosts 用于判定连接目标；密钥只发往对应的 base（或该家的环境变量覆盖地址）。
// 同一家有两个区域地址时查工具所连的那个区域，不把密钥转发到另一个区域。
// ---------------------------------------------------------------------------
const requireCodeZero = code => { if (code !== undefined && number(code) !== 0) throw rejected(); };
const ZHIPU_LIMITS = { TIME_LIMIT: '5h', WEEKLY_LIMIT: 'weekly' };
const HTTP_PROVIDERS = [
  {
    id: 'kimi', name: 'Kimi 套餐', officialUrl: 'https://www.kimi.com', query: '/v1/usages', keyEnv: 'KIMI_API_KEY',
    hosts: [{ host: 'api.kimi.com', path: '/coding', base: 'https://api.kimi.com/coding' }, { host: 'api.kimi.ai', path: '/coding', base: 'https://api.kimi.ai/coding' }],
    parse(body) { requireCodeZero(body.code); return periodsOf(list(body.data?.usages)); },
  },
  {
    id: 'zhipu', name: '智谱 GLM Coding Plan', officialUrl: 'https://open.bigmodel.cn', query: '/api/monitor/usage/quota/limit', keyEnv: 'ZHIPU_API_KEY',
    hosts: [{ host: 'open.bigmodel.cn', base: 'https://open.bigmodel.cn' }, { host: 'api.z.ai', base: 'https://api.z.ai' }],
    parse(body) {
      if (body.success === false) throw rejected();
      return periodsOf(list(body.data?.limits).filter(isObject).map(row => ({ ...row, id: ZHIPU_LIMITS[row.type] || row.type })));
    },
  },
  {
    id: 'minimax', name: 'MiniMax M Plan', officialUrl: 'https://platform.minimax.cn', query: '/backend/account/token_plan/remains_percent', keyEnv: 'MINIMAX_API_KEY',
    hosts: [{ host: 'api.minimax.cn', base: 'https://api.minimax.cn' }, { host: 'api.minimax.io', base: 'https://api.minimax.io' }],
    parse(body) { requireCodeZero(body.base_resp?.status_code); return periodsOf([{ ...body, id: 'm-plan' }]); },
  },
  {
    id: 'xiaomi', name: '小米 MiMo Token Plan', officialUrl: 'https://mimo.mi.com', query: '/v1/platform/token_plan', keyEnv: 'XIAOMI_API_KEY',
    hosts: [{ host: 'token-plan-cn.xiaomimimo.com', base: 'https://token-plan-cn.xiaomimimo.com' }],
    parse(body) { requireCodeZero(body.code); return periodsOf([{ ...body.data, id: 'personal' }]); },
  },
  {
    id: 'stepfun', name: '阶跃星辰 Step Plan', officialUrl: 'https://platform.stepfun.com', query: '/v1/usage', keyEnv: 'STEPFUN_API_KEY',
    hosts: [{ host: 'api.stepfun.com', path: '/step_plan', base: 'https://api.stepfun.com/step_plan' }],
    parse: body => periodsOf(list(body.usage?.periods)),
  },
  {
    id: 'opencode', name: 'OpenCode Go', officialUrl: 'https://opencode.ai', query: '/v1/usage', keyEnv: 'OPENCODE_API_KEY',
    hosts: [{ host: 'opencode.ai', path: '/inference/go', base: 'https://opencode.ai/inference/go' }, { host: 'opencode.ai', path: '/zen/go', base: 'https://opencode.ai/inference/go' }],
    parse: body => periodsOf([{ ...body, id: 'go' }]),
  },
  {
    id: 'ollama', name: 'Ollama Cloud', officialUrl: 'https://ollama.com', query: '/api/balance', keyEnv: 'OLLAMA_API_KEY',
    hosts: [{ host: 'ollama.com', base: 'https://ollama.com' }],
    parse: body => periodsOf([{ ...body.balance, id: 'cloud' }]),
  },
].map(provider => ({ ...provider, urlEnv: `AUTOLOOP_QUOTA_${provider.id.toUpperCase()}_URL` }));

// ---------------------------------------------------------------------------
// 第二类：官方命令行（4 家）。按命令行登录的账号查询，与工具里的密钥可能不是同一账号。
// 百炼 Token Plan、方舟 Agent Plan 的识别地址还没有对照官方文档核对。
// ---------------------------------------------------------------------------
const cliJson = parse => async run => {
  const { stdout, stderr } = await run();
  let body;
  try { body = JSON.parse(stdout); } catch { throw LOGIN_REQUIRED.test(stderr) ? needsLogin() : invalidResponse(); }
  if (!isObject(body)) throw invalidResponse();
  return { periods: parse(body) };
};

const ALIYUN_PLANS = ['coding-plan', 'token-plan'];
// 两个套餐各查一次。通常只订了其中一个，所以查到一个就显示它，没查到的记入 missing。
async function queryAliyun(run) {
  const single = plan => cliJson(body => periodsOf([{ ...body, id: plan }]))(() => run({ plan }));
  const results = await Promise.allSettled(ALIYUN_PLANS.map(single));
  const failures = results.filter(item => item.status === 'rejected').map(item => item.reason);
  if (failures.length === results.length) throw failures.find(item => item.status !== 'error') || failures[0];
  return {
    periods: results.flatMap(item => item.value?.periods || []),
    missing: ALIYUN_PLANS.filter((_, index) => results[index].status === 'rejected'), failure: failures[0],
  };
}

const CODEX_WINDOWS = { 300: '5h', 1440: 'daily', 10080: 'weekly', 43200: 'monthly' };
// codex app-server：stdio 换行分隔 JSON-RPC。只调用 account/rateLimits/read，不产生模型调用。
async function queryCodexAppServer(run) {
  const result = await run({ talk(send, resolve, reject) {
    let asked = false;
    const ask = () => {
      if (asked) return;
      asked = true; clearTimeout(fallback);
      send({ jsonrpc: '2.0', method: 'initialized' });
      send({ jsonrpc: '2.0', id: 2, method: 'account/rateLimits/read' });
    };
    // 没等到 initialize 回复也继续问一次，最终仍受总超时约束。
    const fallback = setTimeout(ask, 1_500); fallback.unref();
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'nomoto-console', title: 'NoMoTo Console', version: '1.0.0' } } });
    return line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (!isObject(message) || message.method) return;
      if (message.id === 1) ask();
      else if (message.id === 2 && message.error) reject(LOGIN_REQUIRED.test(String(message.error.message || '')) ? needsLogin() : rejected());
      else if (message.id === 2) resolve(message.result);
    };
  } });
  return {
    periods: periodsOf([['primary', '5h'], ['secondary', 'weekly']].map(([name, fallback]) => {
      const row = result?.rateLimits?.[name];
      if (!isObject(row)) return null;
      const minutes = number(row.windowDurationMins);
      return { ...row, id: row.window || CODEX_WINDOWS[minutes] || (minutes ? `${minutes}m` : fallback) };
    })),
  };
}

const CLI_PROVIDERS = [
  { id: 'openai', name: 'ChatGPT 套餐', officialUrl: 'https://chatgpt.com', command: 'codex app-server', hosts: [{ host: 'chatgpt.com' }], query: queryCodexAppServer },
  { id: 'google', name: 'Google Antigravity 套餐', officialUrl: 'https://antigravity.google', command: 'agy usage --json', hosts: [], query: cliJson(body => periodsOf(list(body.quotas))) },
  {
    id: 'aliyun', name: '阿里云百炼套餐', officialUrl: 'https://bailian.console.aliyun.com', command: 'bl usage {plan} --output json', query: queryAliyun,
    hosts: [{ host: 'coding.dashscope.aliyuncs.com' }, { host: 'token-plan.cn-beijing.maas.aliyuncs.com' }],
  },
  {
    id: 'volcengine', name: '火山方舟套餐', officialUrl: 'https://console.volcengine.com/ark', command: 'arkcli usage plan', query: cliJson(body => periodsOf(list(body.plans))),
    hosts: [{ host: 'ark.cn-beijing.volces.com', path: '/api/coding' }, { host: 'ark.cn-beijing.volces.com', path: '/api/plan' }],
  },
].map(provider => ({ ...provider, commandEnv: `AUTOLOOP_QUOTA_${provider.id.toUpperCase()}_CMD` }));

// ---------------------------------------------------------------------------
// 第三、四类：首版统一「暂不支持」，不实现查询。
// plan:false 的地址是套餐与按量共用的，计费方式「尚未设置」时不能据此认定是套餐。
// ---------------------------------------------------------------------------
const UNSUPPORTED_PROVIDERS = [
  { id: 'claude-plan', name: 'Claude 套餐', hosts: [{ host: 'api.anthropic.com', plan: false }] },
  { id: 'xai-grok-build', name: 'xAI Grok Build', hosts: [{ host: 'api.x.ai', plan: false }] },
  { id: 'tencent-token-plan', name: '腾讯云 Token Plan', hosts: [{ host: 'api.lkeap.cloud.tencent.com', path: '/plan' }, { host: 'api.lkeap.cloud.tencent.com', plan: false }] },
  { id: 'baidu-qianfan', name: '百度千帆', officialUrl: 'https://cloud.baidu.com/product/qianfan.html', hosts: [{ host: 'qianfan.baidubce.com', plan: false }] },
  { id: 'workbuddy', name: 'WorkBuddy 套餐', officialUrl: 'https://www.codebuddy.ai', hosts: [{ host: 'www.codebuddy.ai' }, { host: 'www.codebuddy.cn' }, { host: 'copilot.tencent.com' }] },
  { id: 'github-copilot', name: 'GitHub Copilot', officialUrl: 'https://github.com/features/copilot', hosts: [{ host: 'api.githubcopilot.com' }, { host: 'api.individual.githubcopilot.com' }, { host: 'api.business.githubcopilot.com' }] },
  { id: 'gemini-cli', name: 'Gemini CLI', hosts: [{ host: 'generativelanguage.googleapis.com', plan: false }] },
  { id: 'mistral', name: 'Mistral', hosts: [{ host: 'api.mistral.ai', plan: false }] },
];

const HTTP_BY_ID = new Map(HTTP_PROVIDERS.map(item => [item.id, item]));
const CLI_BY_ID = new Map(CLI_PROVIDERS.map(item => [item.id, item]));
const PROVIDERS = [...HTTP_PROVIDERS, ...CLI_PROVIDERS, ...UNSUPPORTED_PROVIDERS];
const PROVIDER_BY_ID = new Map(PROVIDERS.map(item => [item.id, item]));

// rules.json 登记的工具：按 command[0] 程序名或平台 id 识别。
const ACP_TOOLS = new Map([
  ['agy', 'google'], ['antigravity', 'google'], ['bl', 'aliyun'], ['aliyun-bl', 'aliyun'], ['arkcli', 'volcengine'], ['volcengine-ark', 'volcengine'],
  ['gemini', 'gemini-cli'], ['gemini-cli', 'gemini-cli'], ['codebuddy', 'workbuddy'], ['workbuddy', 'workbuddy'], ['copilot', 'github-copilot'], ['github-copilot', 'github-copilot'],
]);
const NON_AI_USES = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);

// ---------------------------------------------------------------------------
// 连接目标识别
// ---------------------------------------------------------------------------
function parseUrl(raw) {
  const value = text(raw);
  if (!value) return null;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
    return ['http:', 'https:'].includes(url.protocol) && url.hostname ? url : null;
  } catch { return null; }
}
const underPath = (pathname, prefix = '') => {
  const base = prefix.replace(/\/+$/, '');
  return !base || pathname === base || pathname.startsWith(`${base}/`);
};

/** 服务地址 → { providerId, host, base, plan }；不认识时 providerId 为 null。plan 表示这个地址能认出是套餐。 */
export function identifyService(raw, env = process.env) {
  const url = parseUrl(raw);
  if (!url) return { providerId: null, host: null, base: null, plan: false };
  const host = url.hostname.toLowerCase();
  let best = null;
  for (const provider of HTTP_PROVIDERS) {
    const override = parseUrl(env[provider.urlEnv]);
    if (!override || override.origin !== url.origin || !underPath(url.pathname, override.pathname)) continue;
    if (!best || override.pathname.length > best.length) best = { id: provider.id, length: override.pathname.length };
  }
  if (best) return { providerId: best.id, host, base: null, plan: true };
  for (const provider of PROVIDERS) {
    const hit = provider.hosts.find(item => item.host === host && underPath(url.pathname, item.path));
    if (hit) return { providerId: provider.id, host, base: hit.base || null, plan: hit.plan !== false };
  }
  return { providerId: null, host, base: null, plan: false };
}

/** Codex config.toml 只需要顶层字符串键与 [model_providers.<id>] / [profiles.<id>] 段。 */
export function parseCodexToml(source) {
  const root = {}; const sections = {};
  let target = root;
  for (const line of String(source || '').split(/\r?\n/)) {
    const head = /^\s*\[([^\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (head) {
      const parts = [...head[1].matchAll(/"([^"]*)"|'([^']*)'|([^.\s"']+)/g)].map(item => item[1] ?? item[2] ?? item[3]);
      target = parts.length === 2 ? ((sections[parts[0]] ??= {})[parts[1]] ??= {}) : {};
      continue;
    }
    const pair = /^\s*([A-Za-z0-9_-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\s*(?:#.*)?$/.exec(line);
    if (pair) target[pair[1]] = pair[3] ?? pair[2].replace(/\\(["\\])/g, '$1');
  }
  return { root, providers: sections.model_providers || {}, profiles: sections.profiles || {} };
}

function codexConnection(env, home) {
  const dir = env.CODEX_HOME || path.join(home, '.codex');
  const source = readText(path.join(dir, 'config.toml'));
  const auth = readJson(path.join(dir, 'auth.json'));
  const exists = source !== null || auth !== null;
  const { root, providers, profiles } = parseCodexToml(source);
  const id = text(profiles[root.profile]?.model_provider) || text(root.model_provider) || 'openai';
  const section = providers[id];
  const service = identifyService(section?.base_url || (id === 'openai' ? root.openai_base_url : ''), env);
  if (service.providerId === 'openai' || (id === 'openai' && !service.host)) {
    // 官方账号：本机有 Codex 配置或登录就认得出；明确用 API key 登录的是按量，不算套餐。
    return { exists, providerId: 'openai', host: service.host, plan: exists && !(text(auth?.OPENAI_API_KEY) && !auth?.tokens), account: text(auth?.tokens?.account_id) };
  }
  return { exists, ...service, key: section?.env_key ? text(env[section.env_key]) : text(section?.experimental_bearer_token) || text(auth?.OPENAI_API_KEY) };
}

function claudeConnection(env, home) {
  const dir = path.join(home, '.claude');
  const settings = readJson(path.join(dir, 'settings.json'));
  const loggedIn = existsSync(path.join(dir, '.credentials.json'));
  const vars = isObject(settings?.env) ? settings.env : {};
  const service = identifyService(vars.ANTHROPIC_BASE_URL, env);
  const exists = settings !== null || loggedIn;
  if (!service.host || service.providerId === 'claude-plan') return { exists, providerId: 'claude-plan', host: service.host, plan: loggedIn };
  return { exists, ...service, key: text(vars.ANTHROPIC_AUTH_TOKEN) || text(vars.ANTHROPIC_API_KEY) };
}

// ---------------------------------------------------------------------------
// 账号发现
// ---------------------------------------------------------------------------
/** 按出现顺序返回合并好的账号；含密钥，只供本模块内部使用，不得直接下发。 */
export function discoverPlanAccounts({ root, rulesFile, env = process.env }) {
  const home = env.HOME || os.homedir();
  const rules = readJson(rulesFile) || {};
  const saved = root ? readJson(path.join(root, SETTINGS_FILE)) : null;
  const billing = isObject(saved?.billingByPlatform) ? saved.billingByPlatform : {};
  const modeOf = (...ids) => ids.map(id => billing[id]).find(mode => mode === 'subscription' || mode === 'pay-as-you-go') || 'unknown';
  const agents = Object.entries(isObject(rules.agents) ? rules.agents : {})
    .filter(([id, agent]) => isObject(agent) && !parseTierAgent(id) && !isCoordAgent(id))
    .map(([id, agent]) => ({ id, agent, program: path.basename(text(list(agent.command)[0])).replace(/\.(?:exe|cmd)$/i, '').toLowerCase() }));
  // 计费方式按「平台与模型」页的平台 id 保存；同一程序登记了多个执行者时归到同一平台。
  const platformOf = ({ id, agent }) => { try { return canonicalPlatformId({ root, rulesFile }, rules, agent) || id; } catch { return id; } };

  const accounts = new Map(); // 合并键 → 账号
  const toolKeys = new Set();
  const add = (tool, mode, target) => {
    if (tool && target.key) toolKeys.add(target.key);
    if (mode === 'pay-as-you-go') return;
    // 尚未设置：只有能认出是套餐的连接才显示。设为套餐但不认识的服务仍要显示「暂不支持」。
    if (mode === 'unknown' && !(target.providerId && target.plan)) return;
    const { providerId, host = null, base = null, key = '' } = target;
    const kind = HTTP_BY_ID.has(providerId) ? 'http' : CLI_BY_ID.has(providerId) ? 'cli' : 'none';
    // 命令行类按登录账号合并；其余按密钥合并。找不到密钥的工具无法断定是否同一账号，各列一行。
    const identity = kind === 'cli' ? `login:${target.account || ''}` : key ? `key:${digest(key)}` : kind === 'http' || !(providerId || host) ? `tool:${tool}` : '';
    const id = [providerId || '', providerId ? '' : host || '', identity].join('|');
    const known = accounts.get(id);
    if (!known) accounts.set(id, { id, kind, providerId: providerId || null, host, base, key, tools: tool ? [tool] : [] });
    else {
      if (!known.tools.includes(tool)) known.tools.push(tool);
      known.host ??= host;
    }
  };

  const isNative = (item, use) => item.id === use || item.agent.use === use || item.program === use;
  for (const [tool, connect] of [['codex', codexConnection], ['claude', claudeConnection]]) {
    const registered = agents.find(item => isNative(item, tool));
    const connection = connect(env, home);
    if (registered || connection.exists) add(tool, modeOf(...(registered ? [platformOf(registered)] : []), tool), connection);
  }

  let hasAntigravity = false;
  for (const item of agents) {
    if (isNative(item, 'codex') || isNative(item, 'claude')) continue;
    const providerId = [item.program, item.id, item.agent.use].map(name => ACP_TOOLS.get(name)).find(Boolean) || null;
    if (!providerId && NON_AI_USES.has(item.agent.use)) continue;
    if (providerId === 'google') hasAntigravity = true;
    const tool = platformOf(item);
    // 没有查询命令的工具不能凭名字认定是套餐，只在明确设为「套餐」时显示。
    add(tool, modeOf(tool, item.id), { providerId, plan: CLI_BY_ID.has(providerId) });
  }
  // Antigravity 装好后由「平台与模型」虚拟登记，不一定写进 rules.json；设为套餐就要能看到。
  if (!hasAntigravity && modeOf('antigravity') === 'subscription') add('antigravity', 'subscription', { providerId: 'google' });

  for (const provider of HTTP_PROVIDERS) {
    const key = text(env[provider.keyEnv]);
    // 已被某个工具使用的密钥以该工具的连接与计费方式为准：不重复列出，也不会把别家的密钥发到这里。
    if (!key || toolKeys.has(key)) continue;
    const { base } = provider.hosts[0];
    add(null, modeOf(provider.id), { providerId: provider.id, host: parseUrl(env[provider.urlEnv] || base)?.hostname.toLowerCase(), base, plan: true, key });
  }
  return [...accounts.values()];
}

// ---------------------------------------------------------------------------
// 查询：HTTP
// ---------------------------------------------------------------------------
async function readLimited(response) {
  const chunks = []; let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.length;
    if (size > MAX_OUTPUT_BYTES) throw invalidResponse();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function queryHttp(account, { env, timeoutMs }) {
  const provider = HTTP_BY_ID.get(account.providerId);
  const override = text(env[provider.urlEnv]);
  // 覆盖地址写错时直接报错，不退回官方地址，避免密钥发到使用者没打算发的地方。
  if (override && !(/^https?:\/\//i.test(override) && parseUrl(override))) throw new QuotaFailure('error', 'invalid_config', '查询地址配置不正确');
  const base = (override || account.base || provider.hosts[0].base).replace(/\/+$/, '');
  let response; let raw;
  try {
    // 不跟随跳转：密钥只发给这一家的地址。
    response = await fetch(`${base}${provider.query}`, {
      headers: { accept: 'application/json', authorization: `Bearer ${account.key}` }, redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.ok) raw = await readLimited(response);
    else await response.body?.cancel();
  } catch (error) {
    if (error instanceof QuotaFailure) throw error;
    if (['TimeoutError', 'AbortError'].includes(error?.name)) throw timedOut();
    throw new QuotaFailure('error', 'network_error', '连接不上服务商');
  }
  if (response.status === 401 || response.status === 403) throw new QuotaFailure('error', 'auth_failed', `密钥未通过认证（HTTP ${response.status}）`);
  if (!response.ok) throw new QuotaFailure('error', 'upstream_error', `服务商返回异常（HTTP ${response.status}）`);
  let body;
  try { body = JSON.parse(raw); } catch { throw invalidResponse(); }
  if (!isObject(body)) throw invalidResponse();
  const periods = provider.parse(body);
  // 周期标识来自上游文本：万一回显了密钥，整份结果作废，绝不下发。
  if (account.key.length >= 6 && periods.some(period => period.id.includes(account.key.toLowerCase().replace(/[\s_]+/g, '-')))) throw invalidResponse();
  return { periods };
}

// ---------------------------------------------------------------------------
// 查询：官方命令行
// ---------------------------------------------------------------------------
/** 命令行文本 → argv；支持引号与反斜杠，不经过 shell。 */
export function splitCommand(command) {
  const argv = []; const source = String(command || '');
  let current = ''; let quote = ''; let open = false;
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (char === '\\' && quote !== "'" && /["'\\\s]/.test(source[index + 1] || '')) { index += 1; current += source[index]; open = true; }
    else if (quote) { if (char === quote) quote = ''; else current += char; }
    else if (char === '"' || char === "'") { quote = char; open = true; }
    else if (/\s/.test(char)) { if (open) argv.push(current); current = ''; open = false; }
    else { current += char; open = true; }
  }
  if (open) argv.push(current);
  return argv;
}

function runCli(argv, { env, timeoutMs, talk }) {
  // launchd 等极简 PATH 下也能找到常见位置的命令行；与平台探查用同一个解析器。
  const program = resolveExecutable(argv[0], env)?.path || argv[0];
  const childEnv = { ...env, PATH: [env.PATH, path.isAbsolute(program) ? path.dirname(program) : ''].filter(Boolean).join(path.delimiter) };
  // 第一类各家的密钥不交给别家的命令行。
  for (const provider of HTTP_PROVIDERS) delete childEnv[provider.keyEnv];
  const group = process.platform !== 'win32';
  return new Promise((resolve, reject) => {
    const child = spawn(program, argv.slice(1), { env: childEnv, stdio: ['pipe', 'pipe', 'pipe'], detached: group, windowsHide: true });
    let stdout = ''; let stderr = ''; let settled = false;
    const finish = (settle, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try { if (group) process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); } catch { child.kill('SIGKILL'); }
      }
      settle(value);
    };
    const timer = setTimeout(() => finish(reject, timedOut()), timeoutMs);
    child.on('error', error => finish(reject, error.code === 'ENOENT'
      ? new QuotaFailure('needs-install', 'needs_install', '没有安装查询用的命令行')
      : new QuotaFailure('error', 'cli_failed', '查询命令无法启动')));
    child.stdin.on('error', () => { /* 子进程先退出：以退出码为准 */ });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    const onLine = talk?.(message => { if (!settled) child.stdin.write(`${JSON.stringify(message)}\n`); }, value => finish(resolve, value), error => finish(reject, error));
    if (!onLine) child.stdin.end();
    child.stdout.on('data', chunk => {
      stdout += chunk;
      if (stdout.length > MAX_OUTPUT_BYTES) { finish(reject, invalidResponse()); return; }
      if (!onLine) return;
      const lines = stdout.split('\n'); stdout = lines.pop();
      lines.forEach(onLine);
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-16_384); });
    child.on('close', code => {
      if (onLine && stdout) onLine(stdout);
      if (code === 2 || (code !== 0 && LOGIN_REQUIRED.test(stderr))) finish(reject, needsLogin());
      else if (code !== 0) finish(reject, new QuotaFailure('error', 'cli_failed', '查询命令执行失败'));
      else if (onLine) finish(reject, LOGIN_REQUIRED.test(stderr) ? needsLogin() : invalidResponse());
      else finish(resolve, { stdout, stderr });
    });
  });
}

function queryCli(account, { env, timeoutMs }) {
  const provider = CLI_BY_ID.get(account.providerId);
  const argv = splitCommand(text(env[provider.commandEnv]) || provider.command);
  return provider.query(({ plan, talk } = {}) => runCli(plan ? argv.map(item => item.replaceAll('{plan}', plan)) : argv, { env, timeoutMs, talk }));
}

// ---------------------------------------------------------------------------
// 快照服务：每账号一条缓存、单飞合并、失败保留上次成功
// ---------------------------------------------------------------------------
function present(account, entry) {
  const provider = PROVIDER_BY_ID.get(account.providerId);
  const sharedAccount = account.tools.length > 1;
  const supported = account.kind !== 'none';
  const failure = supported && !entry ? new QuotaFailure('no-credential', 'no_credential', '控制台读不到这个工具使用的密钥') : entry?.failure || null;
  const periods = entry?.periods || [];
  return {
    providerId: account.providerId,
    providerName: provider?.name || null,
    status: !supported ? 'unsupported' : periods.length ? 'ok' : failure.status,
    tools: account.tools,
    sharedAccount,
    mergedTools: sharedAccount ? account.tools : [],
    serviceHost: account.host,
    officialUrl: provider?.officialUrl || null,
    periods,
    stale: Boolean(failure && periods.length),
    lastSuccessAt: entry?.successAt ? new Date(entry.successAt).toISOString() : null,
    error: failure ? { code: failure.code, message: failure.message } : null,
  };
}

export function createPlanQuotaService({
  root = null, rulesFile = null, env = process.env, now = Date.now,
  ttlMs = PLAN_QUOTA_TTL_MS, httpTimeoutMs = HTTP_TIMEOUT_MS, cliTimeoutMs = CLI_TIMEOUT_MS,
} = {}) {
  const entries = new Map();

  async function query(account, entry) {
    await sleep(COALESCE_MS);
    entry.failure = null;
    try {
      const result = account.kind === 'http' ? await queryHttp(account, { env, timeoutMs: httpTimeoutMs }) : await queryCli(account, { env, timeoutMs: cliTimeoutMs });
      // 只查到一部分套餐：上次查到过的其余部分继续保留并标为旧数据，不让它无声消失。
      const kept = entry.periods.filter(period => result.missing?.includes(period.id));
      if (kept.length) entry.failure = result.failure;
      else entry.successAt = now();
      entry.periods = [...result.periods, ...kept];
    } catch (error) {
      entry.failure = error instanceof QuotaFailure ? error : new QuotaFailure('error', 'query_failed', '查询失败');
    }
    entry.fetchedAt = now();
  }

  async function ensure(account, refresh) {
    let entry = entries.get(account.id);
    if (!entry) { entry = { fetchedAt: null, successAt: null, periods: [], failure: null, flight: null }; entries.set(account.id, entry); }
    if (!entry.flight && (refresh || entry.fetchedAt === null || now() - entry.fetchedAt >= ttlMs)) {
      entry.flight = query(account, entry).finally(() => { entry.flight = null; });
    }
    await entry.flight;
    return entry;
  }

  return {
    async snapshot({ refresh = false } = {}) {
      const accounts = discoverPlanAccounts({ root, rulesFile, env });
      // 账号从本机消失（改为按量、换了服务商或密钥）就丢弃缓存，重新出现时不会带回旧数值。
      const live = new Set(accounts.map(account => account.id));
      for (const id of entries.keys()) if (!live.has(id)) entries.delete(id);
      const fetched = [];
      const rows = await Promise.all(accounts.map(async account => {
        const queryable = account.kind === 'cli' || (account.kind === 'http' && account.key);
        const entry = queryable ? await ensure(account, refresh) : null;
        if (entry) fetched.push(entry.fetchedAt);
        return present(account, entry);
      }));
      return { generatedAt: new Date(fetched.length ? Math.max(...fetched) : now()).toISOString(), accounts: rows };
    },
  };
}
