// 平台与模型（管理后台「平台与模型」分区的服务端）：平台自动发现、每平台三档模型、工作分配与会话档位。
// 唯一写入口 applyPlatformModels：在状态锁内原子改 rules.json（生成「平台×档位」执行者与分档规则）、
// detour-policy.json（开发/审阅/调度主备，频限绕行共用）与 platform-models.json（开关、三档模型、会话设置）。
// 不认识具体模型的好坏：成本排序与底线在 dag-tier.mjs；这里只把人选定的模型落到中台可执行的配置。
import { execFile, spawnSync } from 'node:child_process';
import { accessSync, constants, copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probeAcp } from './acp-probe.mjs';
import { cachedModelCatalog, discoverModelCatalog } from './model-catalog.mjs';
import { readDetours, withStateLockAsync, DetourError } from './detour.mjs';
import { TIERS } from './dag-tier.mjs';
import { dagEventType } from './dag-runtime.mjs';
import { runtimeValidationContext, readRuntimeValidation, beginRuntimeValidation, finishRuntimeValidation } from './acp-runtime-validation.mjs';

export class PlatformModelsError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export const SETTINGS_FILE = 'platform-models.json';
const POLICY_FILE = 'detour-policy.json';
const ROLES = ['dev', 'review', 'coord'];
const SESSION_KINDS = ['design', 'normal'];
const TIER_RE = /^(.+)-tier-(light|standard|heavy)$/;
const MODEL_RE = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;
const GENERATED_RULE = /·(light|standard|heavy)$/;
// 需要写权限的工作：开发与调度会话不能落到只读执行者上（审阅可以只读）。
const WRITE_ROLES = new Set(['dev', 'coord']);
// 会话能直接开的平台：Codex（内置 Codex ACP 适配器，带只读/工作区写沙箱）、Claude Code（claude-agent-acp）、
// WorkBuddy 等 ACP 执行者（读其登记的 command）。后两者没有 Codex 那样的沙箱，安全靠控制台权限矩阵：
// 设计会话固定 plan 模式、普通会话 default 模式，所有越出预授权范围的请求都出会话内决策卡由主人裁定。
const SESSION_USES = new Set(['codex', 'claude', 'acp', 'console-acp']);
const isAcp = agent => agent.use === 'acp' || agent.use === 'console-acp';

export const tierAgentId = (platform, tier) => `${platform}-tier-${tier}`;
export function parseTierAgent(id) {
  const match = TIER_RE.exec(String(id ?? ''));
  return match ? { platform: match[1], tier: match[2] } : null;
}

// ---- 本机可选模型清单（只读发现；失败返回 null = 页面改手填） ----
const home = () => process.env.HOME || os.homedir();
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
export const defaultCatalog = {
  codex: () => {
    const data = readJson(path.join(home(), '.codex', 'models.json'));
    const list = Array.isArray(data) ? data : data?.models || (data && typeof data === 'object' ? Object.values(data) : []);
    const names = list.map(item => (typeof item === 'string' ? item : item?.slug || item?.id || item?.model)).filter(Boolean);
    return names.length ? names : null;
  },
  claude: cachedModelCatalog,
  acp: cachedModelCatalog,
};

export function defaultModelOf(agent) {
  let configModel = null;
  if (Array.isArray(agent.command)) {
    for (let i = 1; i < agent.command.length; i++) {
      const arg = agent.command[i];
      if ((arg === '--model' || arg === '-m') && agent.command[i + 1]) return agent.command[i + 1];
      const explicit = /^(?:--model|-m)=(.+)$/.exec(arg);
      if (explicit) return explicit[1];
      if (agent.use !== 'codex') continue;
      const override = arg === '-c' || arg === '--config' ? agent.command[++i] : /^(?:--config|-c)=(.*)$/.exec(arg)?.[1];
      const match = /^\s*model\s*=\s*(.+?)\s*$/.exec(override || '');
      if (!match) continue;
      // Codex accepts TOML strings, falling back to the raw value; later -c entries win.
      const value = match[1];
      try { configModel = JSON.parse(value); }
      catch { configModel = value.startsWith("'") && value.endsWith("'") ? value.slice(1, -1) : value; }
    }
  }
  if (configModel !== null) return configModel;
  if (agent.model) return agent.model;
  if (agent.use === 'codex') {
    try { return readFileSync(path.join(home(), '.codex', 'config.toml'), 'utf8').match(/^model\s*=\s*"([^"]+)"/m)?.[1] ?? null; } catch { return null; }
  }
  if (isAcp(agent)) {
    const settings = readJson(path.join(home(), '.codebuddy', 'settings.json'));
    return typeof settings?.model === 'string' ? settings.model : null;
  }
  return null;
}

// 平台 = 宿主程序（Codex、Claude Code、某个 ACP 程序如 WorkBuddy…），不是执行者：
// 同一程序上的多个执行者（如 codex、codex-full、项目专用的 liuxue-heal）合并为一个平台。
// 平台 id 取该程序上选出的「模板执行者」id（分档执行者由它复制而来，频限绕行与关闭回退都沿用这个 id）：
// 可写优先，其次工作分配在用（preferred 顺序）、id 与程序同名、被规则引用更多。新程序登记后自动出现。
const NON_AI_USES = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);
const HOST_NAMES = { codex: 'Codex', claude: 'Claude Code' };
export const PLATFORM_CATALOG = Object.freeze([
  { id: 'codex', name: 'Codex CLI', executable: 'codex', adapter: 'native', authCheck: 'manual', modelCatalog: 'local-models-json' },
  { id: 'claude', name: 'Claude Code', executable: 'claude', adapter: 'native', authCheck: 'manual', modelCatalog: 'acp-metadata' },
  { id: 'codebuddy', name: 'WorkBuddy / CodeBuddy', executable: 'codebuddy', adapter: 'acp', authCheck: 'unknown', modelCatalog: 'acp-metadata' },
  { id: 'gemini', name: 'Gemini CLI', executable: 'gemini', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
  { id: 'opencode', name: 'OpenCode', executable: 'opencode', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
  { id: 'qwen', name: 'Qwen Code', executable: 'qwen', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
]);
const nativeSessions = new Set(['codex', 'claude']);
function executableAvailable(command) {
  if (!command) return false;
  const candidates = command.includes(path.sep) ? [command] : (process.env.PATH || '').split(path.delimiter).map(dir => path.join(dir, command));
  return candidates.some(candidate => { try { accessSync(candidate, constants.X_OK); return true; } catch { return false; } });
}
// Codex 自定义 model_provider（如 Kimi/cc-switch，API key 鉴权）不走 ChatGPT 账号登录，
// `codex login status` 恒报 Not logged in——不能据此判 unauthenticated（2026-12-02 管理后台
// 「尚未登录」误报并禁用切换的紧急修复）。判定：config.toml 声明非 openai 的 model_provider
// 且存在对应 [model_providers.<name>] 段 → 鉴权由 provider key 承担，视为 authenticated。
export function codexHasCustomProvider(env = process.env) {
  try {
    const home = env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const toml = readFileSync(path.join(home, 'config.toml'), 'utf8');
    const provider = toml.match(/^\s*model_provider\s*=\s*"([^"]+)"/m)?.[1];
    if (!provider || provider === 'openai') return false;
    return new RegExp(`^\\s*\\[model_providers\\.${provider.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]`, 'm').test(toml);
  } catch { return false; }
}
function codexAuthWithProviderFallback(status, env = process.env) {
  return status === 'unauthenticated' && codexHasCustomProvider(env) ? 'authenticated' : status;
}
function nativeAuthStatus(use, command) {
  const args = use === 'codex' ? ['login', 'status'] : use === 'claude' ? ['auth', 'status', '--json'] : null;
  if (!args) return 'unknown';
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.error) return 'unknown';
  const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
  const status = parseNativeAuthStatus(use, output);
  return use === 'codex' ? codexAuthWithProviderFallback(status) : status;
}
function parseNativeAuthStatus(use, output) {
  if (use === 'codex') {
    if (/^not logged in\b/im.test(output)) return 'unauthenticated';
    if (/^logged in\b/im.test(output)) return 'authenticated';
    return 'unknown';
  }
  try {
    const status = JSON.parse(output);
    if (status.loggedIn === true) return 'authenticated';
    if (status.loggedIn === false) return 'unauthenticated';
  } catch { /* Unknown CLI output must not be treated as authentication evidence. */ }
  return 'unknown';
}
export function defaultProbe(agent) {
  const command = agent.program || (Array.isArray(agent.command) ? agent.command[0] : (agent.use === 'codex' ? 'codex' : agent.use === 'claude' ? 'claude' : null));
  const executable = executableAvailable(command);
  const sessionAdapter = nativeSessions.has(agent.use) ? 'native' : isAcp(agent) ? 'unknown' : null;
  const authStatus = executable && nativeSessions.has(agent.use) ? nativeAuthStatus(agent.use, command) : 'unknown';
  return { executable, authStatus, sessionAdapter };
}
export async function defaultProbeAsync(agent) {
  const command = agent.program || agent.command?.[0] || (nativeSessions.has(agent.use) ? agent.use : null);
  const executable = executableAvailable(command);
  const capability = { executable, authStatus: 'unknown', sessionAdapter: nativeSessions.has(agent.use) ? 'native' : isAcp(agent) ? 'unknown' : null };
  if (executable && nativeSessions.has(agent.use)) {
    capability.authStatus = await new Promise(resolve => {
      execFile(command, agent.use === 'codex' ? ['login', 'status'] : ['auth', 'status', '--json'], {
        encoding: 'utf8', timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true,
      }, (error, stdout, stderr) => {
        if (error && (error.killed || error.code === 'ENOENT')) return resolve('unknown');
        const status = parseNativeAuthStatus(agent.use, [stdout, stderr].filter(Boolean).join('\n'));
        resolve(agent.use === 'codex' ? codexAuthWithProviderFallback(status) : status);
      });
    });
  }
  if (isAcp(agent) && capability.executable) capability.sessionAdapter = await probeAcp(agent.command);
  return capability;
}
async function asyncPlatformProbe(raw) {
  const keyOf = agent => JSON.stringify([agent.use, agent.program, agent.command]);
  const agents = new Map(Object.entries(raw.agents || {}).filter(([id, agent]) => !parseTierAgent(id) && !NON_AI_USES.has(agent.use)).map(([, agent]) => [keyOf(agent), agent]));
  const results = new Map(await Promise.all([...agents].map(async ([key, agent]) => [key, await defaultProbeAsync(agent)])));
  return agent => results.get(keyOf(agent)) || {};
}
export async function readPlatformModelsAsync(config, options = {}) {
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  if (!options.catalog) await Promise.all(Object.entries(raw.agents || {}).filter(([id]) => !parseTierAgent(id)).map(([, agent]) => discoverModelCatalog(agent)));
  return readPlatformModels(config, { ...options, probe: options.probe || await asyncPlatformProbe(raw) });
}
export async function sessionPlatformsAsync(config, options = {}) {
  const data = await readPlatformModelsAsync(config, options);
  return sessionPlatformChoices(config, data);
}
const hostKey = agent => (isAcp(agent) && Array.isArray(agent.command) && agent.command[0] ? `acp:${agent.command[0]}` : agent.use);
const accessRank = agent => ({ full: 0, edit: 1, read: 2 }[agent.access || 'edit'] ?? 1);

export function discoverPlatforms(raw, { catalog = defaultCatalog, preferred = [], probe = defaultProbe } = {}) {
  const groups = new Map();
  for (const [id, agent] of Object.entries(raw?.agents || {})) {
    if (!agent || !agent.use || NON_AI_USES.has(agent.use) || parseTierAgent(id)) continue;
    const key = hostKey(agent);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([id, agent]);
  }
  const order = id => { const index = preferred.indexOf(id); return index < 0 ? Infinity : index; };
  // 最后的平手规则：被规则引用越多越像通用执行者（项目专用执行者通常只挂少数规则）。
  const uses = id => (raw?.rules || []).filter(rule => rule.to === id).length;
  return [...groups.values()].map(members => {
    // 可写优先（分档执行者复制模板的权限，开发/调度需要写）；同权限内再按在用偏好、同名、被引用多少。
    const [id, agent] = [...members].sort((a, b) => accessRank(a[1]) - accessRank(b[1]) || order(a[0]) - order(b[0]) || (b[0] === b[1].use) - (a[0] === a[1].use) || uses(b[0]) - uses(a[0]))[0];
    let models = null;
    try { models = catalog[isAcp(agent) ? 'acp' : agent.use]?.(agent) || null; } catch { models = null; }
    const defaultModel = defaultModelOf(agent);
    const catalogAvailable = Boolean(models?.length);
    const modelOptions = (models || []).map(model => typeof model === 'string' ? { id: model, label: model, support: 'reported' } : model);
    const configured = members.map(([, member]) => defaultModelOf(member)).filter(Boolean);
    for (const model of configured) if (!modelOptions.some(item => item.id === model)) modelOptions.push({ id: model, label: model, support: 'unknown' });
    models = modelOptions.map(model => model.id);
    const capability = probe(agent) || {};
    const access = agent.access || 'edit';
    const sessionCapable = access !== 'read' && (capability.sessionAdapter === 'native' || capability.sessionAdapter === 'verified-acp');
    const authStatus = capability.authStatus || 'unknown';
    const availability = capability.executable === false ? 'unavailable'
      : isAcp(agent) && capability.sessionAdapter !== 'verified-acp' ? 'unknown'
        : authStatus === 'unauthenticated' ? 'unauthenticated'
          : authStatus === 'unknown' ? 'unknown'
            : capability.executable === true ? 'available' : 'unknown';
    const reasons = [];
    if (availability === 'unavailable') reasons.push(`未找到可执行文件 ${Array.isArray(agent.command) ? agent.command[0] : agent.use}`);
    if (isAcp(agent) && capability.sessionAdapter !== 'verified-acp') reasons.push('ACP 握手尚未验证');
    if (authStatus === 'unknown') reasons.push('登录状态未能自动核实');
    if (authStatus === 'unauthenticated') reasons.push('尚未登录');
    if (access === 'read' && SESSION_USES.has(agent.use)) reasons.push('只读执行者不能启动会话');
    const adapter = PLATFORM_CATALOG.find(entry => entry.id === agent.use || (entry.id === 'codebuddy' && isAcp(agent)));
    return {
      id, name: HOST_NAMES[agent.use] || agent.name || adapter?.name || id, use: agent.use, access,
      sessionCapable, availability, authStatus,
      defaultModel, models: models?.length ? models : null,
      modelOptions, modelCatalogComplete: false,
      modelStatus: catalogAvailable ? 'available' : 'catalog-unavailable',
      unavailableReason: reasons.join('；') || (!models?.length ? '模型清单暂不可用' : undefined),
      adapterKind: capability.sessionAdapter || 'unsupported',
    };
  });
}

// ---- 设置读写 ----
const settingsPath = config => path.join(config.root, SETTINGS_FILE);
function loadSettings(config) {
  const data = readJson(settingsPath(config));
  return data && typeof data === 'object' ? data : null;
}

// 成本由低到高的偏好清单：只在平台可选模型里挑；挑不到用平台默认模型。只用于「恢复建议值」与首次预填。
const PREFERENCE = [
  ['deepseek-v4.1-flash', 'hy3', 'haiku', 'glm-5.3-flash', 'qwen3.8-flash'],
  ['hy4std', 'kimi-for-coding', 'claude-sonnet-5-5', 'sonnet', 'glm-5.3'],
  ['deepseek-v4-pro', 'k3.1-pro', 'opus', 'kimi-k3.1-pro'],
];
export function suggestedSettings(platforms, roles = {}) {
  const out = { enabled: true, platforms: {}, sessions: { coord: { tier: 'light' }, design: { platform: null, tier: 'light' }, normal: { platform: null, tier: 'light' } } };
  for (const platform of platforms) {
    const pool = new Set([...(platform.models || []), ...(platform.defaultModel ? [platform.defaultModel] : [])]);
    const pick = index => PREFERENCE[index].find(name => pool.has(name)) || platform.defaultModel || '';
    out.platforms[platform.id] = { light: pick(0), standard: pick(1), heavy: pick(2) };
  }
  // 会话平台：优先工作分配里正在用的通用平台（调度会话主平台优先），避免选中排在前面的项目专用执行者；
  // 都不能开会话时才退回第一个可写的 Codex 类平台。
  const usable = platforms.filter(p => p.sessionCapable && p.access !== 'read');
  const assigned = ['coord', 'dev', 'review'].flatMap(role => [roles[role]?.primary, roles[role]?.fallback]).filter(Boolean);
  // 默认优先 Codex（唯一带只读/工作区写沙箱的平台）；没有 Codex 才用其他可开会话的平台。
  const candidates = [...assigned.map(id => usable.find(p => p.id === id)).filter(Boolean), ...usable];
  const session = candidates.find(p => p.use === 'codex') || candidates[0] || platforms.find(p => p.sessionCapable);
  if (session) { out.sessions.design.platform = session.id; out.sessions.normal.platform = session.id; }
  return out;
}

function readPolicyDoc(config) {
  const file = path.join(config.root, POLICY_FILE);
  if (!existsSync(file)) return {};
  const doc = readJson(file);
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) throw new PlatformModelsError('detour-policy.json 无法解析，先修复再保存', 500);
  return doc;
}

const FALLBACK_ROLES = { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } };
function currentRoles(config, policy) {
  const effective = policy?.defaults || {};
  const doc = readPolicyDoc(config);
  return Object.fromEntries(ROLES.map(role => [role, effective[role] || doc.defaults?.[role] || FALLBACK_ROLES[role]]));
}
// 模板执行者偏好：当前工作分配在用的执行者优先（与契约文档一致，也防旧版按执行者保存的设置把项目专用执行者顶成模板），
// 其次已保存设置里的平台 id（工作分配不涉及该程序时保持保存前后稳定）。
const preferredIds = (saved, roles) => [...ROLES.flatMap(role => [roles[role]?.primary, roles[role]?.fallback]), ...Object.keys(saved?.platforms || {})].filter(Boolean);
// 工作分配里记的是执行者 id；页面按平台展示，把同一程序上的执行者映射到该平台 id。
function rolesByPlatform(raw, platforms, roles) {
  const toPlatform = id => {
    const agent = raw.agents?.[id];
    if (!agent) return id;
    return platforms.find(p => p.id === id || hostKey(raw.agents[p.id] || {}) === hostKey(agent))?.id || id;
  };
  return Object.fromEntries(ROLES.map(role => [role, { primary: toPlatform(roles[role].primary), fallback: toPlatform(roles[role].fallback) }]));
}

export function readPlatformModels(config, { catalog = defaultCatalog, policy, probe = defaultProbe, now = () => new Date() } = {}) {
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  const saved = loadSettings(config);
  const policyRoles = currentRoles(config, policy);
  const platforms = discoverPlatforms(raw, { catalog, preferred: preferredIds(saved, policyRoles), probe });
  for (const platform of platforms) {
    const configured = [...Object.values(saved?.platforms?.[platform.id] || {}),
      ...Object.entries(raw.agents || {}).filter(([id]) => parseTierAgent(id)?.platform === platform.id).map(([, agent]) => defaultModelOf(agent))];
    for (const id of configured.filter(Boolean)) {
      if (platform.modelOptions.some(model => model.id === id)) continue;
      platform.modelOptions.push({ id, label: id, support: 'unknown' });
    }
    platform.models = platform.modelOptions.length ? platform.modelOptions.map(model => model.id) : null;
    if (platform.use === 'console-acp') {
      platform.runtimeValidation = { models: Object.fromEntries((platform.models || []).map(model => {
        try { return [model, readRuntimeValidation(runtimeValidationContext(config, platform.id, model), now())]; }
        catch { return [model, { status: 'invalidated', requestedModel: model }]; }
      })) };
      if (platform.runtimeValidation.models[platform.defaultModel]?.status === 'recent-success' && platform.sessionCapable && platform.availability === 'unknown') platform.availability = 'available';
    }
    platform.sessionSelectable = platform.sessionCapable && (platform.availability === 'available' || (platform.use === 'console-acp' && platform.availability === 'unknown'));
  }
  const roles = rolesByPlatform(raw, platforms, policyRoles);
  const roleExecutors = Object.fromEntries(ROLES.map(role => [role, Object.fromEntries(['primary', 'fallback'].map(side => {
    const id = policyRoles[role]?.[side];
    return [side, { id: raw.agents?.[id] ? id : null, platform: roles[role]?.[side] || null }];
  }))]));
  const suggested = suggestedSettings(platforms, roles);
  return {
    enabled: saved?.enabled === true,
    platforms: platforms.map(platform => ({ ...platform, tiers: saved?.platforms?.[platform.id] || null })),
    roles,
    roleExecutors,
    sessions: saved?.sessions || suggested.sessions,
    suggested,
    lastSaved: saved?.savedAt ? { at: saved.savedAt, backup: saved.backup || null } : null,
  };
}

// ---- 校验 ----
const isTier = value => TIERS.includes(value);
function validate(input, platforms) {
  if (!input || typeof input !== 'object') throw new PlatformModelsError('请求体要是对象');
  const known = new Map(platforms.map(p => [p.id, p]));
  const tiersOf = {};
  for (const [id, tiers] of Object.entries(input.platforms || {})) {
    if (!known.has(id)) throw new PlatformModelsError(`不是已登记的平台：${id}`);
    const filled = TIERS.filter(tier => String(tiers?.[tier] ?? '').trim());
    if (!filled.length) continue; // 全空 = 未配置（新平台）
    if (filled.length !== TIERS.length) throw new PlatformModelsError(`${known.get(id).name} 三档要么都填，要么都不填`);
    tiersOf[id] = {};
    for (const tier of TIERS) {
      const model = String(tiers[tier]).trim();
      if (!MODEL_RE.test(model)) throw new PlatformModelsError(`${known.get(id).name} 的模型名不合法：${model}`);
      tiersOf[id][tier] = model;
    }
  }
  const enabled = input.enabled === true;
  const roles = {};
  for (const role of ROLES) {
    const pair = input.roles?.[role];
    const primary = String(pair?.primary ?? '').trim(); const fallback = String(pair?.fallback ?? '').trim();
    if (!known.has(primary) || !known.has(fallback)) throw new PlatformModelsError(`${role} 的主/备平台必须是已登记的平台`);
    if (primary === fallback) throw new PlatformModelsError(`${role} 的主平台和备用平台不能相同`);
    for (const id of [primary, fallback]) {
      if (WRITE_ROLES.has(role) && known.get(id).access === 'read') throw new PlatformModelsError(`${known.get(id).name} 是只读执行者，不能承担${role === 'dev' ? '开发' : '调度会话'}`);
    }
    if (enabled && (!tiersOf[primary] || !tiersOf[fallback])) throw new PlatformModelsError(`${role} 选的平台还没配齐三档模型`);
    roles[role] = { primary, fallback };
  }
  const coordTier = input.sessions?.coord?.tier;
  if (!isTier(coordTier)) throw new PlatformModelsError('调度会话档位不合法');
  const sessions = { coord: { tier: coordTier } };
  for (const kind of SESSION_KINDS) {
    const item = input.sessions?.[kind];
    const platform = known.get(String(item?.platform ?? ''));
    if (!platform || !platform.sessionCapable) throw new PlatformModelsError(`${kind === 'design' ? '设计' : '普通'}会话的平台必须是可开会话的可写平台（Codex / Claude Code / WorkBuddy 等）`);
    if (!isTier(item.tier)) throw new PlatformModelsError(`${kind === 'design' ? '设计' : '普通'}会话档位不合法`);
    if (enabled && !tiersOf[platform.id]) throw new PlatformModelsError(`${platform.name} 还没配齐三档模型`);
    sessions[kind] = { platform: platform.id, tier: item.tier };
  }
  return { enabled, platforms: tiersOf, roles, sessions };
}

// ---- rules.json 生成 ----
function tierAgent(base, tier, model) {
  const agent = { ...base, name: `${base.name || 'agent'}·${tier}` };
  if (isAcp(base) && Array.isArray(base.command)) {
    const command = [];
    for (let i = 0; i < base.command.length; i++) {
      if (base.command[i] === '--model' || base.command[i] === '-m') { i++; continue; }
      if (/^(--model|-m)=/.test(base.command[i])) continue;
      command.push(base.command[i]);
    }
    agent.command = [...command, '--model', model];
    delete agent.model;
  } else agent.model = model;
  return agent;
}

function buildRules(raw, settings, { dagProjects }) {
  const next = JSON.parse(JSON.stringify(raw));
  for (const id of Object.keys(next.agents)) if (parseTierAgent(id)) delete next.agents[id];
  next.rules = next.rules.filter(rule => !(GENERATED_RULE.test(rule.name) && parseTierAgent(rule.to)));
  const coordRules = next.rules.filter(rule => rule.when?.types?.includes('scheduling.message'));
  if (!settings.enabled) {
    for (const rule of coordRules) { const parsed = parseTierAgent(rule.to); if (parsed) rule.to = parsed.platform; }
    return next;
  }
  for (const [platform, tiers] of Object.entries(settings.platforms)) {
    for (const tier of TIERS) next.agents[tierAgentId(platform, tier)] = tierAgent(raw.agents[platform], tier, tiers[tier]);
  }
  // 分档事件类型与派发方同一函数计算（含 64 字符截短），保证「生成的规则」=「派发的事件」。
  const generated = [];
  // 不同 checkout 可能同名（basename 相同）：事件类型按 basename 生成，会撞成同一个 dag.<slug>.<role>，
  // 基础规则被匹配多次就会生成重名分档规则（中台保存直接拒绝）。同名规则只生成一次。
  const generatedNames = new Set();
  for (const project of new Set(dagProjects)) {
    for (const role of ['dev', 'review']) {
      const baseType = dagEventType(project, role);
      for (const rule of next.rules) {
        const types = rule.when?.types || [];
        if (types.length !== 1 || types[0] !== baseType || GENERATED_RULE.test(rule.name)) continue;
        for (const tier of TIERS) {
          if (role === 'review' && tier === 'light') continue; // 审阅底线 ≥ standard，便宜档审阅永不派发
          const name = `${rule.name}·${tier}`;
          if (generatedNames.has(name)) continue;
          generatedNames.add(name);
          generated.push({ ...JSON.parse(JSON.stringify(rule)), name, when: { ...rule.when, types: [dagEventType(project, `${role}.${tier}`)] }, to: tierAgentId(settings.roles[role].primary, tier) });
        }
      }
    }
  }
  next.rules.push(...generated);
  for (const rule of coordRules) rule.to = tierAgentId(settings.roles.coord.primary, settings.sessions.coord.tier);
  return next;
}

function atomicWrite(file, data) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, file);
}
const stamp = now => now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

export async function applyPlatformModels(config, input, { check, catalog = defaultCatalog, dagProjects = [], now = () => new Date() } = {}) {
  if (typeof check !== 'function') throw new PlatformModelsError('缺少中台配置校验', 500);
  try {
    return await withStateLockAsync(config, async () => {
      const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
      // 与读取接口同一偏好算平台 id（已保存设置 → 当前工作分配），页面提交的 id 才对得上。
      const platforms = discoverPlatforms(raw, { catalog: Object.fromEntries(Object.keys(catalog).map(k => [k, () => null])), preferred: preferredIds(loadSettings(config), currentRoles(config)), probe: await asyncPlatformProbe(raw) });
      const settings = validate(input, platforms);
      const coordNames = new Set(raw.rules.filter(rule => rule.when?.types?.includes('scheduling.message')).map(rule => rule.name));
      const busy = readDetours(config).find(item => item.status === 'detoured' && (parseTierAgent(item.blockedAgent) || item.rules.some(rule => GENERATED_RULE.test(rule.name) || coordNames.has(rule.name))));
      if (busy) throw new PlatformModelsError(`有进行中的频限绕行（${busy.id}）涉及分档或调度会话规则，等它恢复后再保存`, 409);
      const next = buildRules(raw, settings, { dagProjects });
      const policyDoc = readPolicyDoc(config);
      const nextPolicy = { ...policyDoc, defaults: { ...(policyDoc.defaults || {}), ...settings.roles } };
      const at = now();
      const backup = `rules.json.bak-${stamp(at)}-platform-models`;
      const directory = path.dirname(config.rulesFile);
      const draft = path.join(directory, `.console-pm-${process.pid}-${Date.now()}.json`);
      try {
        writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        await check(config, draft);
        copyFileSync(config.rulesFile, path.join(directory, backup));
        renameSync(draft, config.rulesFile);
      } finally { try { unlinkSync(draft); } catch {} }
      try {
        atomicWrite(path.join(config.root, POLICY_FILE), JSON.stringify(nextPolicy, null, 2) + '\n');
        atomicWrite(settingsPath(config), JSON.stringify({ ...settings, savedAt: at.toISOString(), backup }, null, 2) + '\n');
      } catch (error) {
        copyFileSync(path.join(directory, backup), config.rulesFile); // 规则与设置不一致比不改更糟：回滚规则
        throw new PlatformModelsError(`设置写入失败，规则已回滚：${error.message}`, 500);
      }
      return { saved: true, backup, at: at.toISOString() };
    });
  } catch (error) {
    if (error instanceof DetourError) throw new PlatformModelsError(error.message, 409);
    throw error;
  }
}

// ---- 运行时读取：设计/普通会话启动参数 ----
// platformId 缺省 = 管理后台设置的会话平台（需开启分档）；显式传入 = 用户在新建会话时选的平台。
export async function sessionLaunch(config, kind, platformId = null) {
  if (!SESSION_KINDS.includes(kind)) return null;
  const saved = loadSettings(config);
  const item = saved?.sessions?.[kind];
  const id = platformId || (saved?.enabled === true ? item?.platform : null);
  if (!id) return null;
  let raw;
  try { raw = JSON.parse(readFileSync(config.rulesFile, 'utf8')); } catch { return null; }
  const agent = raw.agents?.[id];
  if (!agent || parseTierAgent(id) || !SESSION_USES.has(agent.use) || (agent.access || 'edit') === 'read') return null;
  const tier = item?.tier && TIERS.includes(item.tier) ? item.tier : 'light';
  const model = saved?.platforms?.[id]?.[tier] || (agent.use === 'console-acp' ? defaultModelOf(agent) : platformId ? null : undefined);
  if (model === undefined) return null;
  const runtimeValidation = agent.use === 'console-acp' ? runtimeValidationContext(config, id, model) : null;
  if (isAcp(agent) && await probeAcp(agent.command) !== 'verified-acp') {
    finishRuntimeValidation(beginRuntimeValidation(runtimeValidation), {});
    throw new PlatformModelsError('所选平台 ACP 握手失败，未启动会话', 502);
  }
  let command = null;
  if (isAcp(agent)) {
    if (!Array.isArray(agent.command) || !agent.command.length) return null;
    command = [];
    for (let i = 0; i < agent.command.length; i++) {
      if (model && (agent.command[i] === '--model' || agent.command[i] === '-m')) { i++; continue; }
      if (model && /^(--model|-m)=/.test(agent.command[i])) continue;
      command.push(agent.command[i]);
    }
  }
  return { platform: id, use: isAcp(agent) ? 'acp' : agent.use, tier, model, label: HOST_NAMES[agent.use] || agent.name || id, command,
    ...(agent.use === 'console-acp' ? { runtimeValidation } : {}),
    ...(agent.use === 'claude' ? { program: agent.program || agent.command?.[0] || 'claude' } : {}) };
}

// 新建会话可选的平台清单（网页与 App 的平台选择共用）：只列可开会话的可写平台。
export function sessionPlatforms(config, { catalog = defaultCatalog, probe = defaultProbe } = {}) {
  const data = readPlatformModels(config, { catalog, probe });
  return sessionPlatformChoices(config, data);
}
function sessionPlatformChoices(config, data) {
  const saved = loadSettings(config);
  return data.platforms.filter(platform => platform.sessionSelectable).map(platform => ({
    id: platform.id, name: platform.name, use: platform.use, defaultModel: platform.defaultModel,
    models: platform.models, modelOptions: platform.modelOptions, tiers: platform.tiers || null,
    availability: platform.availability, authStatus: platform.authStatus, runtimeValidation: platform.runtimeValidation,
    isDefault: saved?.enabled === true && saved.sessions && (saved.sessions.design?.platform === platform.id || saved.sessions.normal?.platform === platform.id),
  }));
}
