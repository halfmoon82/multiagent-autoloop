// 从本机配置发现「套餐账号」（纯只读：同步 fs 读，不联网、不写任何文件）。
// 注意：本模块涉及的上游返回结构为合成模拟约定，未用官方套餐账号实测；
// 真实字段若有出入，以实测为准再调整。
// 测试一律使用临时目录与显式 env 对象，不访问真实服务商地址或真实 CLI。
import { existsSync, readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PROVIDERS, recognizeService, normalizeHost } from './plan-quota-providers.mjs';
import { parseTierAgent } from './platform-models.mjs';

// ---------- 只读小工具 ----------

const readText = (file) => {
  try { return readFileSync(file, 'utf8'); } catch { return null; }
};

const readJson = (file) => {
  const raw = readText(file);
  if (raw == null) return null;
  try { return JSON.parse(raw); } catch { return null; }
};

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// 只为当前发现的账号保留进程内随机标识，不保存凭据摘要。
export function createAccountIdentity() {
  const ids = new Map();
  const identity = value => {
    if (!ids.has(value)) ids.set(value, randomUUID());
    return ids.get(value);
  };
  identity.retain = used => { for (const value of ids.keys()) if (!used.has(value)) ids.delete(value); };
  return identity;
}

// 程序名：取 basename、去 .exe、转小写；拿不到返回空串。
const baseName = (value) => {
  if (typeof value !== 'string' || !value.trim()) return '';
  return path.basename(value.trim()).replace(/\.exe$/i, '').toLowerCase();
};

const cmdBase = (agent) => baseName(Array.isArray(agent.command) ? agent.command[0] : undefined);

const trimmedString = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);

const envString = (env, key) => (key == null ? null : trimmedString(env?.[key]));

// ---------- 计费档位 ----------

const BILLING_MODES = new Set(['subscription', 'pay-as-you-go']);

function billingOf(root) {
  if (typeof root !== 'string' || !root) return {};
  const data = readJson(path.join(root, 'platform-models.json'));
  const raw = isObject(data) ? data.billingByPlatform : null;
  const out = {};
  if (isObject(raw)) {
    for (const [id, value] of Object.entries(raw)) out[id] = BILLING_MODES.has(value) ? value : 'unknown';
  }
  return out;
}

// modeOf：ids 里第一个非 unknown 的值；一个都没有则 unknown。
const modeOf = (billing, ids) => {
  for (const id of ids) {
    const mode = billing[id];
    if (mode && mode !== 'unknown') return mode;
  }
  return 'unknown';
};

// ---------- ACP 工具别名表 ----------

const ACP_ALIASES = [
  ['agy', 'google'], ['antigravity', 'google'],
  ['bl', 'aliyun'], ['aliyun-bl', 'aliyun'],
  ['arkcli', 'volcengine'], ['volcengine-ark', 'volcengine'],
  ['gemini', 'gemini-cli'], ['gemini-cli', 'gemini-cli'],
  ['codebuddy', 'workbuddy'], ['workbuddy', 'workbuddy'],
  ['grok', 'xai-grok-build'], ['xai-grok-build', 'xai-grok-build'],
  ['copilot', 'github-copilot'], ['github-copilot', 'github-copilot'],
  ['vibe', 'mistral'], ['mistral', 'mistral'],
  ['baidu-qianfan', 'baidu-qianfan'],
  ['tencent-token-plan', 'tencent-token-plan'],
];
const ACP_BY_ALIAS = new Map(ACP_ALIASES);
const aliasesOf = (providerId) => ACP_ALIASES.filter(([, pid]) => pid === providerId).map(([alias]) => alias);

// ---------- Codex config.toml 解析（够用即止，不做完整 TOML） ----------

function unquote(value) {
  const text = String(value ?? '').trim();
  const quoted = /^(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/.exec(text); // 允许行尾注释
  if (quoted) return quoted[1] ?? quoted[2];
  if (text.length >= 2 && ((text[0] === '"' && text.endsWith('"')) || (text[0] === "'" && text.endsWith("'")))) {
    return text.slice(1, -1);
  }
  return text;
}

// 逐行去掉整行注释；记录顶层键与各段的键值（只取每键第一次出现）。
function parseCodexConfig(text) {
  const top = {};
  const sections = new Map();
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const end = line.lastIndexOf(']');
      if (end <= 0) continue;
      let name = line.slice(1, end).trim();
      if (name.startsWith('[')) name = name.slice(1).trim(); // [[数组表]] 也当普通段
      current = name;
      if (!sections.has(current)) sections.set(current, {});
      continue;
    }
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const key = unquote(line.slice(0, eq));
    const value = unquote(line.slice(eq + 1));
    if (current == null) { if (!(key in top)) top[key] = value; } else {
      const section = sections.get(current);
      if (!(key in section)) section[key] = value;
    }
  }
  return { top, sections };
}

// 取 [model_providers.xx] 或 [model_providers."xx"] 段。
function providerSection(sections, name) {
  if (!name) return null;
  for (const [sectionName, values] of sections) {
    const parts = sectionName.split('.').map((part) => unquote(part));
    if (parts[0] === 'model_providers' && parts[parts.length - 1] === name) return values;
  }
  return null;
}

// ---------- 主入口 ----------

// 从本机配置发现套餐账号。任何文件缺失或损坏都当空处理，不抛错。
export function discoverAccounts({ root, rulesFile } = {}, { env = process.env, identity = createAccountIdentity() } = {}) {
  const home = trimmedString(env.HOME) || os.homedir();
  const billing = billingOf(root);

  // agents：跳过 null、分档执行者与 coord- 前缀。
  const agents = [];
  const rawAgents = typeof rulesFile === 'string' && rulesFile ? readJson(rulesFile)?.agents : null;
  if (isObject(rawAgents)) {
    for (const [id, agent] of Object.entries(rawAgents)) {
      if (!id || !isObject(agent)) continue;
      if (parseTierAgent(id) || id.startsWith('coord-')) continue;
      agents.push({ id, agent });
    }
  }

  const rows = [];
  const byId = new Map();
  const blocked = new Set(); // 按量且能识别出 http 服务商的账号 id：不再从环境变量补一行
  const unknownKeys = new Set();
  const seenIdentities = new Set();
  const accountIdentity = value => { seenIdentities.add(value); return identity(value); };

  const push = (spec) => {
    const account = {
      id: idFor(spec),
      providerId: spec.providerId ?? null,
      providerName: spec.providerName ?? null,
      officialUrl: spec.officialUrl ?? null,
      serviceHost: spec.serviceHost ?? null,
      tools: spec.tools ?? [spec.toolId],
      key: spec.key ?? null,
      baseUrl: spec.baseUrl ?? null,
      state: spec.state,
    };
    const prev = byId.get(account.id);
    if (prev) {
      for (const tool of account.tools) if (!prev.tools.includes(tool)) prev.tools.push(tool);
      return;
    }
    byId.set(account.id, account);
    rows.push(account);
  };

  // 账号 id：有 key 使用随机标识；cli 用 'cli'；其余按服务与状态区分。
  function idFor(spec) {
    if (!spec.providerId) return `unknown:${spec.serviceHost || spec.toolId}`;
    if (spec.key) return `${spec.providerId}:${accountIdentity(spec.key)}`;
    if (PROVIDERS[spec.providerId]?.kind === 'cli') {
      const suffix = spec.providerId === 'openai' && spec.codexAccountId ? spec.codexAccountId : '';
      return `${spec.providerId}:cli${suffix}`;
    }
    return `${spec.providerId}:none`;
  }

  // 已知服务商的行：名字与官网取自目录。
  const known = (providerId, extra) => {
    const provider = PROVIDERS[providerId];
    return {
      providerId,
      providerName: provider?.name ?? null,
      officialUrl: provider?.official ?? null,
      ...extra,
    };
  };

  // 自定义地址连接：recognizeService 决定显不显示、算不算套餐。
  const pushAddress = ({ toolId, mode, baseUrl, key }) => {
    const serviceHost = normalizeHost(baseUrl);
    const hit = recognizeService(baseUrl, env);
    if (!hit) {
      if (key) unknownKeys.add(accountIdentity(key));
      // 认不出：只有明确的 subscription 才作为「不支持」露出。
      if (mode === 'subscription') {
        push({ providerId: null, providerName: null, officialUrl: null, serviceHost, key: null, baseUrl, state: 'unsupported', toolId });
      }
      return;
    }
    const provider = PROVIDERS[hit.providerId];
    if (!provider) return;
    if (mode === 'pay-as-you-go') {
      if (provider.kind === 'http' && key) blocked.add(`${provider.id}:${accountIdentity(key)}`);
      return;
    }
    // 只证明是 API 地址、证明不了套餐，且档位未知：不显示。
    if (!hit.planAddress && mode === 'unknown') return;
    const shared = { serviceHost, baseUrl, toolId };
    if (provider.kind === 'unsupported') {
      push(known(provider.id, { ...shared, key: null, state: 'unsupported' }));
    } else if (provider.kind === 'http') {
      push(known(provider.id, { ...shared, key, state: key ? 'query' : 'no-credential' }));
    } else {
      push(known(provider.id, { ...shared, key: null, state: 'query' }));
    }
  };

  // 无地址的 CLI / 不支持类连接。
  const pushFixed = (providerId, toolId, mode) => {
    if (mode === 'pay-as-you-go') return;
    const provider = PROVIDERS[providerId];
    if (!provider) return;
    const state = provider.kind === 'unsupported' ? 'unsupported' : 'query';
    push(known(providerId, { toolId, key: null, baseUrl: null, serviceHost: null, state }));
  };

  // (1) Codex：config.toml / auth.json / codex agent / billing.codex=subscription 任一存在即算。
  const codexHome = trimmedString(env.CODEX_HOME) || path.join(home, '.codex');
  const codexAgentIds = agents
    .filter(({ agent }) => agent.use === 'codex' || cmdBase(agent) === 'codex')
    .map(({ id }) => id);
  const codexMode = modeOf(billing, ['codex', ...codexAgentIds]);
  const configText = readText(path.join(codexHome, 'config.toml'));
  const authPath = path.join(codexHome, 'auth.json');
  const auth = readJson(authPath);
  if (configText != null || existsSync(authPath) || codexAgentIds.length > 0 || billing.codex === 'subscription') {
    const config = configText == null ? null : parseCodexConfig(configText);
    const provider = config?.top?.model_provider || null;
    if (!provider || provider === 'openai') {
      // 只有 API key、没有 tokens 且档位未知：不是套餐登录，跳过。
      const tokens = isObject(auth) ? auth.tokens : null;
      const apiKeyOnly = trimmedString(auth?.OPENAI_API_KEY) != null && !tokens;
      if (codexMode !== 'pay-as-you-go' && !(codexMode === 'unknown' && apiKeyOnly)) {
        const accountId = trimmedString(tokens?.account_id);
        push(known('openai', {
          toolId: 'codex', key: null, baseUrl: null, serviceHost: null, state: 'query',
          codexAccountId: accountId ? accountIdentity(accountId) : null,
        }));
      }
    } else {
      const section = providerSection(config.sections, provider);
      pushAddress({
        toolId: 'codex',
        mode: codexMode,
        baseUrl: trimmedString(section?.base_url),
        key: envString(env, section?.env_key),
      });
    }
  }

  // (2) Claude：settings.json 的 env 段；没有地址时看 .credentials.json 或 subscription。
  const claudeSettings = readJson(path.join(home, '.claude', 'settings.json'));
  const claudeEnv = isObject(claudeSettings) && isObject(claudeSettings.env) ? claudeSettings.env : {};
  const claudeAgentIds = agents
    .filter(({ agent }) => agent.use === 'claude' || cmdBase(agent) === 'claude')
    .map(({ id }) => id);
  const claudeMode = modeOf(billing, ['claude', ...claudeAgentIds]);
  const claudeBase = trimmedString(claudeEnv.ANTHROPIC_BASE_URL);
  const claudeToken = trimmedString(claudeEnv.ANTHROPIC_AUTH_TOKEN) ?? trimmedString(claudeEnv.ANTHROPIC_API_KEY);
  if (claudeBase) {
    pushAddress({ toolId: 'claude', mode: claudeMode, baseUrl: claudeBase, key: claudeToken });
  } else {
    const hasCredential = existsSync(path.join(home, '.claude', '.credentials.json'));
    if (claudeMode === 'subscription' || (claudeMode === 'unknown' && hasCredential && !claudeToken)) {
      push(known('claude-plan', {
        toolId: 'claude', key: null, baseUrl: null, serviceHost: null, state: 'unsupported',
      }));
    }
  }

  // (3) 其余 agent：先查程序名再查 id；同 providerId 只算一个工具。
  const handled = new Set([...codexAgentIds, ...claudeAgentIds]);
  const groups = new Map();
  const unmatched = [];
  for (const { id, agent } of agents) {
    if (handled.has(id) || cmdBase(agent) === 'codex' || cmdBase(agent) === 'claude') continue;
    const program = cmdBase(agent);
    const providerId = (program && ACP_BY_ALIAS.get(program)) || ACP_BY_ALIAS.get(id) || null;
    if (!providerId) { unmatched.push(id); continue; }
    if (!groups.has(providerId)) groups.set(providerId, { toolId: id, agentIds: [] });
    groups.get(providerId).agentIds.push(id);
  }
  for (const [providerId, group] of groups) {
    pushFixed(providerId, group.toolId, modeOf(billing, [...group.agentIds, ...aliasesOf(providerId)]));
  }
  // billing 里显式 subscription 的平台：没有对应 agent 也补一行。
  for (const [platform, mode] of Object.entries(billing)) {
    const providerId = mode === 'subscription' ? ACP_BY_ALIAS.get(platform) : null;
    if (providerId && !groups.has(providerId)) pushFixed(providerId, platform, 'subscription');
  }
  // 查不到表的 agent：只有 billing 明确 subscription 才以 unsupported 露出。
  for (const id of unmatched) {
    if (billing[id] !== 'subscription') continue;
    push({
      providerId: null, providerName: null, officialUrl: null,
      serviceHost: null, key: null, baseUrl: null, state: 'unsupported', toolId: id,
    });
  }

  // (4) 仅剩环境变量的 http 服务商：补一行（已有同 id 或被按量屏蔽的不动）。
  for (const provider of Object.values(PROVIDERS)) {
    if (provider.kind !== 'http') continue;
    const key = envString(env, provider.envKey);
    if (!key) continue;
    const id = `${provider.id}:${accountIdentity(key)}`;
    if (blocked.has(id) || byId.has(id) || unknownKeys.has(accountIdentity(key))) continue;
    if (billing[provider.id] === 'pay-as-you-go') continue;
    // 没有对应的 agent：tools 留空，只表示「凭环境变量发现」。
    push(known(provider.id, {
      tools: [], key, baseUrl: null, state: 'query',
      serviceHost: normalizeHost(envString(env, provider.urlEnv) || provider.defaultUrl),
    }));
  }

  const result = rows.filter(row => !row.key || !unknownKeys.has(accountIdentity(row.key)));
  identity.retain?.(seenIdentities);
  return result;
}

export default discoverAccounts;
