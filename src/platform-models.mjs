// 平台与模型（管理后台「平台与模型」分区的服务端）：平台自动发现、每平台三档模型、工作分配与会话档位。
// 唯一写入口 applyPlatformModels：在状态锁内原子改 rules.json（生成「平台×档位」执行者与分档规则）、
// detour-policy.json（开发/审阅/调度主备，频限绕行共用）与 platform-models.json（开关、三档模型、会话设置）。
// 不认识具体模型的好坏：成本排序与底线在 dag-tier.mjs；这里只把人选定的模型落到中台可执行的配置。
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { defaultModelOf, resolveSessionExecution, buildCoordExecutors, coordAgentId, sourceAgentId, isCoordAgent, withoutModelArguments } from './session-execution.mjs';
import { fileURLToPath } from 'node:url';
import { probeAcp } from './acp-probe.mjs';
import { installNativeBillingLauncher, planNativeBillingLaunchers } from './native-billing-launcher.mjs';
import { cachedModelCatalog, discoverModelCatalog } from './model-catalog.mjs';
import { antigravityAgent, easycodeAgent, isEasyCodeCommand, probePlatform, probePlatformSync, verdictOf, codexHasCustomProvider } from './platform-probe.mjs';
import { readDetours, updateDetoursUnlocked, withStateLockAsync, DetourError } from './detour.mjs';
import { TIERS } from './dag-tier.mjs';
import { consumes, dagEventType, dagPlatformEventType, dagPlatformRuleName, isDagPlatformRule } from './dag-routing.mjs';
import { REVIEW_RULE, REWORK_RULE, generatedPrRules, resolvePrRoute, tieredPrType } from './pr-review-chain.mjs';
import { effectivePolicy } from './detour-policy.mjs';
import { runtimeValidationContext, readRuntimeValidation, beginRuntimeValidation, finishRuntimeValidation } from './acp-runtime-validation.mjs';
import { consoleAcpPluginPath, workerPluginSource, hubAcpPluginPath, hubWorkerPluginSource } from './console-acp-plugin.mjs';
import { nativeFullAccessCapability } from './session-full-access.mjs';
import { buildOptChainWiring } from './opt-chain-wiring.mjs';

export class PlatformModelsError extends Error { constructor(message, status = 400) { super(message); this.status = status; } }

export const SETTINGS_FILE = 'platform-models.json';
const POLICY_FILE = 'detour-policy.json';
const ROLES = ['dev', 'review', 'coord'];
const SESSION_KINDS = ['design', 'normal'];
const TIER_RE = /^(.+)-tier-(light|standard|heavy)$/;
const MODEL_RE = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;
const GENERATED_RULE = /·(light|standard|heavy)$/;
// 选填第四档 xhigh（2026-12-27 分档重定）：在三档之外按平台独立存储于 platform-models.json 的 platforms.<id>.xhigh，
// 留空/省略可正常保存，非空须过 MODEL_RE；绝不进入 TIERS，也绝不生成 xhigh 的自动开发/审阅执行者或 rules.json 规则。
export const OPTIONAL_TIER = 'xhigh';
export const SESSION_TIERS = Object.freeze([...TIERS, OPTIONAL_TIER]);
export function normalizeExplicitTier(value, kind = null) {
  if (value === undefined || value === null || value === '') return null;
  if (kind === 'scheduling' || kind === 'coord') {
    throw new PlatformModelsError('调度会话不支持指定档位；调度档位沿用管理后台设置', 400);
  }
  if (typeof value !== 'string') {
    throw new PlatformModelsError(`未知的会话档位：${String(value)}（仅支持 ${SESSION_TIERS.join(' / ')}）`, 400);
  }
  const trimmed = value.trim();
  if (!SESSION_TIERS.includes(trimmed)) {
    throw new PlatformModelsError(`未知的会话档位：${value}（仅支持 ${SESSION_TIERS.join(' / ')}）`, 400);
  }
  return trimmed;
}
const isLegacyGeneratedTierRule = rule => {
  const tier = parseTierAgent(rule?.to)?.tier;
  const types = rule?.when?.types;
  return Boolean(tier && rule.name?.endsWith(`-${tier}`) && Array.isArray(types) && types.length === 1
    && new RegExp(`^dag\\..+\\.(dev|review)\\.${tier}$`).test(types[0]));
};
const consoleWorkerScript = fileURLToPath(new URL('../scripts/console-acp-worker.mjs', import.meta.url));
const hubWorkerScript = fileURLToPath(new URL('../scripts/hub-acp-worker.mjs', import.meta.url));
const prRouterScript = fileURLToPath(new URL('../scripts/pr-dispatch-router.mjs', import.meta.url));
// 需要写权限的工作：开发与调度会话不能落到只读执行者上（审阅可以只读）。
const WRITE_ROLES = new Set(['dev', 'coord']);
// 会话能直接开的平台：Codex（内置 Codex ACP 适配器，带只读/工作区写沙箱）、Claude Code（claude-agent-acp）、
// WorkBuddy 等 ACP 执行者（读其登记的 command）。后两者没有 Codex 那样的沙箱，安全靠控制台权限矩阵：
// 设计会话固定 plan 模式、普通会话 default 模式，所有越出预授权范围的请求都出会话内决策卡由主人裁定。
const SESSION_USES = new Set(['codex', 'claude', 'acp', 'console-acp']);
const isAcp = agent => agent.use === 'acp' || agent.use === 'console-acp';
const isAntigravity = agent => Array.isArray(agent?.command) && /^agy(?:\.exe)?$/i.test(path.basename(agent.command[0] || ''));
const isNonBuddyAcp = agent => isAcp(agent) && /^(?:agy|antigravity|gemini|opencode|qwen)(?:\.exe)?$/i.test(path.basename(agent?.command?.[0] || ''));
const platformDefaultModel = agent => isNonBuddyAcp(agent) ? defaultModelOf({ ...agent, use: 'claude' }) : defaultModelOf(agent);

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

export { defaultModelOf } from './session-execution.mjs';

// 平台 = 宿主程序（Codex、Claude Code、某个 ACP 程序如 WorkBuddy…），不是执行者：
// 同一程序上的多个执行者（如 codex、codex-full、项目专用的 liuxue-heal）合并为一个平台。
// 平台 id 取该程序上选出的「模板执行者」id（分档执行者由它复制而来，频限绕行与关闭回退都沿用这个 id）：
// 可写优先，其次工作分配在用（preferred 顺序）、id 与程序同名、被规则引用更多。新程序登记后自动出现。
const NON_AI_USES = new Set(['command', 'delivery', 'desktop', 'dsh', 'feishu', 'github', 'gitlab', 'webhook']);
const HOST_NAMES = { codex: 'Codex', claude: 'Claude Code' };
export const PLATFORM_CATALOG = Object.freeze([
  { id: 'codex', name: 'Codex CLI', executable: 'codex', adapter: 'native', authCheck: 'cli-status+config-provider', modelCatalog: 'local-models-json' },
  { id: 'claude', name: 'Claude Code', executable: 'claude', adapter: 'native', authCheck: 'cli-status+credentials', modelCatalog: 'acp-metadata' },
  { id: 'codebuddy', name: 'WorkBuddy / CodeBuddy', executable: 'codebuddy', adapter: 'acp', authCheck: 'acp-handshake+models', modelCatalog: 'acp-metadata' },
  { id: 'antigravity', name: 'Antigravity', executable: 'agy', adapter: 'acp', authCheck: 'acp-session', modelCatalog: 'acp-metadata' },
  { id: 'easycode', name: 'Easy Code', executable: 'easycode', adapter: 'acp', authCheck: 'acp-handshake+credentials', modelCatalog: 'acp-metadata' },
  { id: 'gemini', name: 'Gemini CLI', executable: 'gemini', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
  { id: 'opencode', name: 'OpenCode', executable: 'opencode', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
  { id: 'qwen', name: 'Qwen Code', executable: 'qwen', adapter: 'none', authCheck: 'unknown', modelCatalog: 'unknown' },
]);
// 平台可用性判定与证据链在 platform-probe.mjs（#501）：管理后台与 doctor 共用同一探查实现。
// 这里保留同步/异步两个默认探查入口，既有调用方（readPlatformModels 默认参数、doctor、测试）不变。
export { codexHasCustomProvider };
export const defaultProbe = agent => probePlatformSync(agent);
export const defaultProbeAsync = (agent, options = {}) => probePlatform(agent, options);

const virtualHostMatches = {
  antigravity: agent => isAcp(agent) && path.basename(agent.command?.[0] || '') === 'agy' && agent.command?.[1] === 'acp',
  easycode: agent => isAcp(agent) && isEasyCodeCommand(agent.command),
};
const virtualPlatforms = ({ include = true, worker, env } = {}) => (include ? [
  ['antigravity', antigravityAgent({ worker, env })],
  ['easycode', easycodeAgent({ worker, env })],
] : []).filter(([, agent]) => Boolean(agent));

async function asyncPlatformProbe(raw, { includeAntigravity = true, env = process.env, probePlatform = defaultProbeAsync } = {}) {
  const keyOf = agent => JSON.stringify([agent.use, agent.program, agent.command]);
  const agents = new Map(Object.entries(raw.agents || {}).filter(([id, agent]) => !parseTierAgent(id) && !isCoordAgent(id) && !NON_AI_USES.has(agent.use)).map(([, agent]) => [keyOf(agent), agent]));
  const worker = Object.entries(raw.agents || {}).find(([id, agent]) => agent.worker && !parseTierAgent(id) && !isCoordAgent(id) && !NON_AI_USES.has(agent.use) && (agent.access || 'edit') !== 'read')?.[1]?.worker;
  for (const [id, virtual] of virtualPlatforms({ include: includeAntigravity, worker, env })) {
    if (![...agents.values()].some(virtualHostMatches[id])) agents.set(keyOf(virtual), virtual);
  }
  const results = new Map(await Promise.all([...agents].map(async ([key, agent]) => [key, await probePlatform(agent, { env })])));
  return agent => results.get(keyOf(agent)) || {};
}
export async function readPlatformModelsAsync(config, options = {}) {
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  if (!options.catalog) await Promise.all(Object.entries(raw.agents || {}).filter(([id]) => !parseTierAgent(id)).map(([, agent]) => discoverModelCatalog(agent)));
  const worker = Object.entries(raw.agents || {}).find(([id, agent]) => agent.worker && !parseTierAgent(id) && !NON_AI_USES.has(agent.use) && (agent.access || 'edit') !== 'read')?.[1]?.worker;
  const virtualAgents = virtualPlatforms({ include: options.includeAntigravity !== false, worker, env: options.env });
  if (!options.catalog) await Promise.all(virtualAgents.map(([, virtual]) => discoverModelCatalog(virtual)));
  return readPlatformModels(config, { ...options, probe: options.probe || await asyncPlatformProbe(raw, options) });
}
export async function sessionPlatformsAsync(config, options = {}) {
  const data = await readPlatformModelsAsync(config, options);
  return sessionPlatformChoices(config, data);
}
// Generated Hub ACP tiers retain the source executable's platform identity.
const hostKey = agent => ((isAcp(agent) || agent.use === 'hub-acp') && Array.isArray(agent.command) && agent.command[0] ? `acp:${agent.command[0]}` : agent.use);
const accessRank = agent => ({ full: 0, edit: 1, read: 2 }[agent.access || 'edit'] ?? 1);

export function discoverPlatforms(raw, { catalog = defaultCatalog, preferred = [], probe = defaultProbe, fullAccessCapability = fullAccessCapabilityFor, includeAntigravity = true, env = process.env } = {}) {
  const sourceAgents = raw?.agents || {};
  const writable = Object.entries(sourceAgents).filter(([id, agent]) => agent && agent.worker && agent.use && !NON_AI_USES.has(agent.use) && !parseTierAgent(id) && (agent.access || 'edit') !== 'read');
  const uses = id => (raw?.rules || []).filter(rule => rule.to === id).length;
  const template = writable.sort((a, b) => accessRank(a[1]) - accessRank(b[1]) || uses(b[0]) - uses(a[0]))[0]?.[1];
  const agents = { ...sourceAgents };
  for (const [id, virtual] of virtualPlatforms({ include: includeAntigravity, worker: template?.worker, env })) {
    if (!Object.values(agents).some(virtualHostMatches[id])) agents[id] = virtual;
  }
  const groups = new Map();
  for (const [id, agent] of Object.entries(agents)) {
    if (!agent || !agent.use || NON_AI_USES.has(agent.use) || parseTierAgent(id) || isCoordAgent(id)) continue;
    const key = hostKey(agent);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push([id, agent]);
  }
  const order = id => { const index = preferred.indexOf(id); return index < 0 ? Infinity : index; };
  // 最后的平手规则：被规则引用越多越像通用执行者（项目专用执行者通常只挂少数规则）。
  return [...groups.values()].map(members => {
    // 可写优先（分档执行者复制模板的权限，开发/调度需要写）；同权限内再按在用偏好、同名、被引用多少。
    const [id, agent] = [...members].sort((a, b) => accessRank(a[1]) - accessRank(b[1]) || order(a[0]) - order(b[0]) || (b[0] === b[1].use) - (a[0] === a[1].use) || uses(b[0]) - uses(a[0]))[0];
    let models = null;
    try { models = catalog[isAcp(agent) ? 'acp' : agent.use]?.(agent) || null; } catch { models = null; }
    const defaultModel = platformDefaultModel(agent);
    const catalogAvailable = Boolean(models?.length);
    const modelOptions = (models || []).map(model => typeof model === 'string' ? { id: model, label: model, support: 'reported' } : model);
    const configured = members.map(([, member]) => platformDefaultModel(member)).filter(Boolean);
    for (const model of configured) if (!modelOptions.some(item => item.id === model)) modelOptions.push({ id: model, label: model, support: 'unknown' });
    models = modelOptions.map(model => model.id);
    const capability = probe(agent) || {};
    const fullAccessMode = fullAccessCapability(agent, capability);
    const access = agent.access || 'edit';
    const sessionCapable = access !== 'read' && (capability.sessionAdapter === 'native' || capability.sessionAdapter === 'verified-acp');
    const authStatus = capability.authStatus || 'unknown';
    // 三级判定（#501，platform-probe.mjs）：verified/broken/unknown；只有 broken 禁用切换。
    const verdict = verdictOf(agent, capability);
    const evidence = Array.isArray(capability.evidence) ? capability.evidence : [];
    const negatives = evidence.filter(item => item.outcome === 'negative').map(item => item.detail);
    const availability = verdict === 'verified' ? 'available'
      : verdict === 'broken' ? (capability.executable === false ? 'unavailable' : authStatus === 'unauthenticated' ? 'unauthenticated' : 'unavailable')
        : 'unknown';
    const reasons = [];
    if (availability === 'unavailable') reasons.push(negatives[0] || `未找到可执行文件 ${Array.isArray(agent.command) ? agent.command[0] : agent.use}（请检查安装或包装脚本）`);
    if (isAcp(agent) && capability.sessionAdapter !== 'verified-acp') reasons.push('ACP 握手尚未验证');
    if (authStatus === 'unknown') reasons.push('登录状态未能自动核实');
    if (authStatus === 'unauthenticated') reasons.push(negatives.find(detail => /未登录/.test(detail)) || '尚未登录：请在该平台 CLI 完成登录或配置 API key 后重试');
    if (access === 'read' && SESSION_USES.has(agent.use)) reasons.push('只读执行者不能启动会话');
    const adapter = PLATFORM_CATALOG.find(entry => entry.id === agent.use)
      || (isAcp(agent) && isEasyCodeCommand(agent.command) ? PLATFORM_CATALOG.find(entry => entry.id === 'easycode') : null)
      || PLATFORM_CATALOG.find(entry => entry.id === 'codebuddy' && isAcp(agent));
    return {
      id, name: HOST_NAMES[agent.use] || agent.name || adapter?.name || id, use: agent.use, access,
      sessionCapable, availability, authStatus, verdict,
      evidence, executablePath: capability.executablePath || null,
      // 一键配置真实探测走与派活相同的 ACP 启动命令（去掉固定模型参数，探测时按类追加）。
      acpCommand: isAcp(agent) && Array.isArray(agent.command) && agent.command.length ? withoutModelArguments(agent.command, agent.use) : null,
      defaultModel, models: models?.length ? models : null,
      modelOptions, modelCatalogComplete: false,
      modelStatus: catalogAvailable ? 'available' : 'catalog-unavailable',
      unavailableReason: reasons.join('；') || (!models?.length ? '模型清单暂不可用' : undefined),
      adapterKind: capability.sessionAdapter || 'unsupported',
      fullAccess: fullAccessMode
        ? { supported: true, enabled: true, ...fullAccessMode }
        : { supported: false, enabled: false, modeId: null, configId: null },
    };
  });
}

const fullAccessCapabilityFor = (agent, probeResult) => {
  const native = nativeFullAccessCapability(agent, probeResult);
  if (native) return native;
  if (!isAcp(agent)) return null;
  if (isEasyCodeCommand(agent.command)) {
    // Easy Code 固定 default 模式（不切 yolo），完全访问仅通过控制台权限层自动放行矩阵 ask 项。
    const easyMode = (probeResult?.acpModes || []).find(item => item.configId === 'mode' && item.values?.includes('default'));
    return easyMode ? { configId: easyMode.configId, modeId: 'default' } : null;
  }
  if (path.basename(agent.command?.[0] || '') !== 'agy') return null;
  const mode = (probeResult?.acpModes || []).find(item => item.configId === 'mode' && item.values?.includes('accept-edits'));
  return mode ? { configId: mode.configId, modeId: 'accept-edits' } : null;
};

// ---- 设置读写 ----
const settingsPath = config => path.join(config.root, SETTINGS_FILE);
function loadSettings(config) {
  const data = readJson(settingsPath(config));
  return data && typeof data === 'object' ? data : null;
}

// 成本由低到高的偏好清单：只在平台可选模型里挑；挑不到用平台默认模型。只用于「恢复建议值」与首次预填。
const PREFERENCE = [
  ['deepseek-v4.1-flash', 'hy3', 'haiku', 'glm-5.3-flash', 'qwen3.8-flash'],
  ['hy4std', 'k3.2-flash', 'claude-sonnet-5-5', 'sonnet', 'glm-5.3'],
  ['deepseek-v4-pro', 'k3.1-pro', 'opus', 'kimi-k3.1-pro'],
];
export function suggestedSettings(platforms, roles = {}) {
  // 新会话默认档位（2026-12-27 分档重定）：design 默认 xhigh（平台未配 xhigh 时读取/启动侧回退 heavy）、normal 默认 standard、coord 默认 light。
  const out = { enabled: true, platforms: {}, sessions: { coord: { tier: 'light' }, design: { platform: null, tier: 'xhigh' }, normal: { platform: null, tier: 'standard' } } };
  for (const platform of platforms) {
    const pool = new Set([...(platform.models || []), ...(platform.defaultModel ? [platform.defaultModel] : [])]);
    const pick = index => PREFERENCE[index].find(name => pool.has(name)) || platform.defaultModel || '';
    const choices = [pick(0), pick(1), pick(2)];
    out.platforms[platform.id] = choices.every(Boolean)
      ? { light: choices[0], standard: choices[1], heavy: choices[2] }
      : { light: '', standard: '', heavy: '' };
  }
  // 会话平台：优先工作分配里正在用的通用平台（调度会话主平台优先），避免选中排在前面的项目专用执行者；
  // 都不能开会话时才退回第一个可写的 Codex 类平台。
  const usable = platforms.filter(p => p.sessionCapable && p.access !== 'read');
  const assigned = ['coord', 'dev', 'review'].flatMap(role => [roles[role]?.primary, roles[role]?.fallback]).filter(Boolean);
  // 不偏向任何平台（主人 2026-12-05 定）：按工作分配里在用的通用平台顺序取第一个可开会话的平台。
  const candidates = [...assigned.map(id => usable.find(p => p.id === id)).filter(Boolean), ...usable];
  const session = candidates[0] || platforms.find(p => p.sessionCapable);
  if (session) { out.sessions.design.platform = session.id; out.sessions.normal.platform = session.id; }
  return out;
}

// 新会话默认档位（2026-12-27 分档重定）：design=xhigh（所选平台未配 xhigh 时回退 heavy）、normal=standard、coord(light)=light。
// coord 是调度会话（scheduling）的档位来源，只认三档：受控调度执行者仅生成 light/standard/heavy 三档。
const DEFAULT_SESSION_TIERS = Object.freeze({ design: OPTIONAL_TIER, normal: 'standard', coord: 'light' });
const defaultSessionTier = kind => DEFAULT_SESSION_TIERS[kind] || 'light';
// 展示用有效档位：design 档为 xhigh 但所选平台未配 xhigh 时，读侧回退 heavy（sessionLaunch 默认路径同口径回退；显式 xhigh 仍抛 400）。
function resolveSessionTiers(sessions, saved) {
  const out = { ...sessions };
  for (const kind of SESSION_KINDS) {
    const item = out[kind];
    if (item?.tier === OPTIONAL_TIER && !String(saved?.platforms?.[item.platform]?.[OPTIONAL_TIER] ?? '').trim()) out[kind] = { ...item, tier: 'heavy' };
  }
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
  return Object.fromEntries(ROLES.map(role => {
    const pair = effective[role] || doc.defaults?.[role] || FALLBACK_ROLES[role];
    return [role, Object.fromEntries(Object.entries(pair).map(([key, id]) => [key, sourceAgentId(id)]))];
  }));
}
// 模板执行者偏好：当前工作分配在用的执行者优先（与契约文档一致，也防旧版按执行者保存的设置把项目专用执行者顶成模板），
// 其次已保存设置里的平台 id（工作分配不涉及该程序时保持保存前后稳定）。
const preferredIds = (saved, roles) => [...ROLES.flatMap(role => [roles[role]?.primary, roles[role]?.fallback]), ...Object.keys(saved?.platforms || {})].filter(Boolean);

export function canonicalPlatformId(config, raw, agent) {
  const platforms = discoverPlatforms(raw, { catalog: {}, probe: () => ({}), includeAntigravity: false,
    preferred: preferredIds(loadSettings(config), currentRoles(config)) });
  return platforms.find(platform => hostKey(raw.agents[platform.id]) === hostKey(agent))?.id;
}
// 工作分配里记的是执行者 id；页面按平台展示，把同一程序上的执行者映射到该平台 id。
function rolesByPlatform(raw, platforms, roles) {
  const toPlatform = id => {
    const agent = raw.agents?.[id];
    if (!agent) return id;
    return platforms.find(p => p.id === id || hostKey(raw.agents[p.id] || {}) === hostKey(agent))?.id || id;
  };
  return Object.fromEntries(ROLES.map(role => [role, { primary: toPlatform(roles[role].primary), fallback: toPlatform(roles[role].fallback) }]));
}

export function readPlatformModels(config, { catalog = defaultCatalog, policy, probe = defaultProbe, fullAccessCapability = fullAccessCapabilityFor, includeAntigravity = true, env = process.env, now = () => new Date() } = {}) {
  const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  const saved = loadSettings(config);
  const policyRoles = currentRoles(config, policy);
  const platforms = discoverPlatforms(raw, { catalog, preferred: preferredIds(saved, policyRoles), probe, fullAccessCapability, includeAntigravity, env });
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
    // #501：只有 broken（装不上/起不来/显式未登录）禁用切换；unknown 可选，UI 带警示徽标与原因文案。
    platform.sessionSelectable = platform.sessionCapable && !['unavailable', 'unauthenticated'].includes(platform.availability);
  }
  const roles = rolesByPlatform(raw, platforms, policyRoles);
  const roleExecutors = Object.fromEntries(ROLES.map(role => [role, Object.fromEntries(['primary', 'fallback'].map(side => {
    const id = policyRoles[role]?.[side];
    return [side, { id: raw.agents?.[id] ? id : null, platform: roles[role]?.[side] || null }];
  }))]));
  const suggested = suggestedSettings(platforms, roles);
  return {
    enabled: saved?.enabled === true,
    fullAccessByPlatform: saved?.fullAccessByPlatform || {},
    platforms: platforms.map(platform => ({
      ...platform,
      billingMode: ['subscription', 'pay-as-you-go'].includes(saved?.billingByPlatform?.[platform.id]) ? saved.billingByPlatform[platform.id] : 'unknown',
      fullAccess: platform.fullAccess.supported
        ? { ...platform.fullAccess, enabled: typeof saved?.fullAccessByPlatform?.[platform.id] === 'boolean' ? saved.fullAccessByPlatform[platform.id] : true }
        : platform.fullAccess,
      tiers: saved?.platforms?.[platform.id] || null,
    })),
    roles,
    roleExecutors,
    sessions: resolveSessionTiers(saved?.sessions || suggested.sessions, saved),
    suggested,
    lastSaved: saved?.savedAt ? { at: saved.savedAt, backup: saved.backup || null } : null,
  };
}

// ---- 校验 ----
const isTier = value => TIERS.includes(value);
const isSessionTier = value => TIERS.includes(value) || value === OPTIONAL_TIER;
function validate(input, platforms, saved = null) {
  if (!input || typeof input !== 'object') throw new PlatformModelsError('请求体要是对象');
  const known = new Map(platforms.map(p => [p.id, p]));
  const tiersOf = {};
  for (const [id, tiers] of Object.entries(input.platforms || {})) {
    if (!known.has(id)) throw new PlatformModelsError(`不是已登记的平台：${id}`);
    const xhigh = String(tiers?.[OPTIONAL_TIER] ?? '').trim();
    if (xhigh && !MODEL_RE.test(xhigh)) throw new PlatformModelsError(`${known.get(id).name} 的模型名不合法：${xhigh}`);
    const filled = TIERS.filter(tier => String(tiers?.[tier] ?? '').trim());
    if (!filled.length) {
      if (xhigh) throw new PlatformModelsError(`${known.get(id).name} 的选填 xhigh 档需先配齐三档模型`);
      continue; // 全空 = 未配置（新平台）
    }
    if (filled.length !== TIERS.length) throw new PlatformModelsError(`${known.get(id).name} 三档要么都填，要么都不填`);
    tiersOf[id] = {};
    for (const tier of TIERS) {
      const model = String(tiers[tier]).trim();
      if (!MODEL_RE.test(model)) throw new PlatformModelsError(`${known.get(id).name} 的模型名不合法：${model}`);
      tiersOf[id][tier] = model;
    }
    if (xhigh) tiersOf[id][OPTIONAL_TIER] = xhigh; // 选填第四档：三档之外独立保存，不参与执行者/规则生成
  }
  const enabled = input.enabled === true;
  const billingByPlatform = { ...(saved?.billingByPlatform || {}) };
  if (input.billingByPlatform !== undefined) {
    if (!input.billingByPlatform || typeof input.billingByPlatform !== 'object' || Array.isArray(input.billingByPlatform)) throw new PlatformModelsError('平台计费方式格式不合法');
    for (const [id, mode] of Object.entries(input.billingByPlatform)) {
      if (!known.has(id)) throw new PlatformModelsError(`不是已登记的平台：${id}`);
      if (!['unknown', 'subscription', 'pay-as-you-go'].includes(mode)) throw new PlatformModelsError(`${known.get(id).name} 的计费方式不合法`);
      billingByPlatform[id] = mode;
    }
  }
  const fullAccessByPlatform = {};
  for (const [id, value] of Object.entries(input.fullAccessByPlatform || {})) {
    const platform = known.get(id);
    if (!platform) throw new PlatformModelsError(`不是已登记的平台：${id}`);
    if (typeof value !== 'boolean') throw new PlatformModelsError(`${platform.name} 的完全访问设置必须是 true 或 false`);
    fullAccessByPlatform[id] = value;
  }
  const roles = {};
  for (const role of ROLES) {
    const pair = input.roles?.[role];
    const primary = String(pair?.primary ?? '').trim(); const fallback = String(pair?.fallback ?? '').trim();
    if (!known.has(primary) || !known.has(fallback)) throw new PlatformModelsError(`${role} 的主/备平台必须是已登记的平台`);
    if (primary === fallback && platforms.filter(p => !WRITE_ROLES.has(role) || p.access !== 'read').length > 1) throw new PlatformModelsError(`${role} 的主平台和备用平台不能相同`);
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
    const label = kind === 'design' ? '设计' : '普通';
    const item = input.sessions?.[kind];
    const platform = known.get(String(item?.platform ?? ''));
    if (!platform || !platform.sessionCapable) throw new PlatformModelsError(`${label}会话的平台必须是可开会话的可写平台（Codex / Claude Code / WorkBuddy / Easy Code 等）`);
    if (!isSessionTier(item.tier)) throw new PlatformModelsError(`${label}会话档位不合法`); // 设计/普通会话可用选填 xhigh；coord 调度档只认三档（受控调度执行者仅建 light/standard/heavy）
    if (enabled && !tiersOf[platform.id]) throw new PlatformModelsError(`${platform.name} 还没配齐三档模型`);
    sessions[kind] = { platform: platform.id, tier: item.tier };
    // 备用平台（2026-12-06 主人定）：主平台有在途频限绕行时，新建会话自动落到备用平台。
    const fallbackId = String(item?.fallback ?? '').trim();
    if (fallbackId) {
      const fallback = known.get(fallbackId);
      if (!fallback || !fallback.sessionCapable) throw new PlatformModelsError(`${label}会话的备用平台必须是可开会话的可写平台`);
      if (fallback.id === platform.id) throw new PlatformModelsError(`${label}会话的主平台和备用平台不能相同`);
      if (enabled && !tiersOf[fallback.id]) throw new PlatformModelsError(`${fallback.name} 还没配齐三档模型`);
      sessions[kind].fallback = fallback.id;
    }
  }
  return { enabled, platforms: tiersOf, roles, sessions, fullAccessByPlatform, billingByPlatform };
}

// ---- rules.json 生成 ----
function tierAgent(base, tier, model) {
  const agent = { ...base, name: `${base.name || 'agent'}·${tier}` };
  if (Array.isArray(base.command)) agent.command = withoutModelArguments(base.command, base.use);
  if (isAcp(base) && Array.isArray(base.command)) {
    agent.command = [...agent.command, '--model', model];
    if (isAntigravity(base) || base.use === 'console-acp') agent.use = 'hub-acp';
    if (isAntigravity(base)) agent.model = model;
    else delete agent.model;
  } else agent.model = model;
  return agent;
}

const usesConsoleAcpPlugin = settings => Boolean(settings?.platforms?.antigravity || settings?.platforms?.easycode);

function ensureConsoleAcpPlugin(config, env) {
  const file = consoleAcpPluginPath(config.root);
  const port = Number(config.port) || Number(env.AUTOLOOP_CONSOLE_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new PlatformModelsError('无法确定本机控制台监听端口，未启用 ACP 任务桥接', 500);
  const source = workerPluginSource({ node: process.execPath, script: consoleWorkerScript, consoleUrl: `http://127.0.0.1:${port}` });
  if (existsSync(file) && readFileSync(file, 'utf8') === source) return false;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(draft, source, { mode: 0o600 });
    chmodSync(draft, 0o600);
    renameSync(draft, file);
  } finally { try { unlinkSync(draft); } catch {} }
  return true;
}

function ensureHubAcpPlugin(config) {
  const file = hubAcpPluginPath(config.root);
  const source = hubWorkerPluginSource({ node: process.execPath, script: hubWorkerScript, root: config.root });
  if (existsSync(file) && readFileSync(file, 'utf8') === source) return false;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(draft, source, { mode: 0o600 });
    chmodSync(draft, 0o600);
    renameSync(draft, file);
  } finally { try { unlinkSync(draft); } catch {} }
  return true;
}

export function refreshConsoleAcpPlugin(config, { env = process.env } = {}) {
  if (typeof config?.root !== 'string' || !config.root) return false;
  const settings = loadSettings(config);
  if (settings?.enabled !== true || !usesConsoleAcpPlugin(settings)) return false;
  return ensureConsoleAcpPlugin(config, env);
}

// 分档路由规则由生成器拥有：名称以 ·档 结尾且恰好订阅对应 dag.<slug>.<role>.<tier> 事件类型。
// 执行者被手工/绕行改派（裸平台、自愈别名）不影响归属——保存即按配置重建、由 reconcileDetours 重放绕行；
// 否则手改过的规则剥离不掉，保存被「接收订阅冲突」卡死（2026-12-07 事故）。真正的外部规则（别的名字）仍报冲突。
const TIER_EVENT_TYPE = /^dag\..+\.(?:dev|review)\.(?:light|standard|heavy)$/;
const isOwnedTierRule = rule => GENERATED_RULE.test(rule?.name) && Array.isArray(rule?.when?.types) && rule.when.types.length === 1 && TIER_EVENT_TYPE.test(rule.when.types[0]);
const ownedTierRule = rule => isOwnedTierRule(rule) || (parseTierAgent(rule.to) && (GENERATED_RULE.test(rule.name) || isLegacyGeneratedTierRule(rule)));

export function buildRules(raw, settings, { dagProjects = [], coordPairs = [], roleOverrides = {} } = {}) {
  const next = JSON.parse(JSON.stringify(raw));
  const priorPrRouters = Object.fromEntries(Object.entries(next.agents).filter(([id, agent]) => id.startsWith('pr-dispatch-router-') && agent?.use === 'command'));
  for (const id of Object.keys(next.agents)) if (parseTierAgent(id) || Object.hasOwn(priorPrRouters, id)) delete next.agents[id];
  const prBaseRules = new Map(next.rules.filter(rule => rule.when?.types?.length === 1 && /\.pr\.(review|rework)$/.test(rule.when.types[0])).map(rule => [rule.name, rule.when.types[0]]));
  const isPrTierRule = rule => {
    const match = /^(.*)·pr-tier-(light|standard|heavy)$/.exec(rule.name || '');
    return Boolean(match && prBaseRules.has(match[1]) && rule.when?.types?.length === 1 && rule.when.types[0] === tieredPrType(prBaseRules.get(match[1]), match[2]));
  };
  next.rules = next.rules.filter(rule => !ownedTierRule(rule) && !isDagPlatformRule(rule) && !isPrTierRule(rule));
  const coordRules = next.rules.filter(rule => rule.when?.types?.includes('scheduling.message'));
  if (!settings.enabled) {
    for (const rule of coordRules) { const parsed = parseTierAgent(sourceAgentId(rule.to)); if (parsed) rule.to = parsed.platform; }
  }
  for (const [platform, tiers] of Object.entries(settings.enabled ? settings.platforms : {})) {
    for (const tier of TIERS) next.agents[tierAgentId(platform, tier)] = tierAgent(raw.agents[platform], tier, tiers[tier]);
  }
  const source = coordRules[0]?.when?.source || (Object.keys(raw.sources || {}).length === 1 ? Object.keys(raw.sources)[0] : null);
  const matches = (rule, type) => consumes(rule, source, type);
  const dagRules = [];
  const projectRoles = project => effectivePolicy({ defaults: settings.roles, projects: roleOverrides }, project);
  const selectedRoles = new Map();
  const projectTypes = new Map();
  for (const project of new Set(dagProjects)) for (const role of ['dev', 'review']) {
    if (!source) throw new PlatformModelsError('缺少调度事件来源，无法接入项目 DAG');
    const type = dagEventType(project, role);
    if (projectTypes.has(type)) continue; // 同名 checkout 共用既有事件路由，由受控 worker 核对实际项目。
    projectTypes.set(type, project);
    const receivers = next.rules.filter(rule => matches(rule, type));
    if (receivers.length > 1 || (receivers.length && (receivers[0].when.types.length !== 1 || receivers[0].when.types[0] !== type))) throw new PlatformModelsError(`${type} 接收订阅冲突，请先修复项目路由`);
    let base = receivers[0];
    if (!base) {
      const name = `DAG·${path.basename(project)}·${role}`;
      if (next.rules.some(rule => rule.name === name)) throw new PlatformModelsError(`${name} 规则名称冲突`);
      base = { name, when: { source, types: [type] }, to: settings.roles[role].primary, cwd: project, prompt: '完整读取事件 detail 中的任务与 worktree；在控制器分配的独立工作区执行，不回退共享 checkout；跨区写入由控制台允许卡处理。', parallel: 4, resume: false };
      next.rules.push(base);
    }
    base.to = sourceAgentId(projectRoles(project)[role].primary);
    selectedRoles.set(base.name, base.to);
    if (base.emits && (base.emits.source !== source || !Array.isArray(base.emits.types))) throw new PlatformModelsError(`${type} 回执出口来源冲突`);
    base.emits = { source, types: [...new Set([...(base.emits?.types || []), 'dag.node.advance'])] };
    dagRules.push(base);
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
        for (const tier of settings.enabled ? TIERS : []) {
          const name = `${rule.name}·${tier}`;
          if (generatedNames.has(name)) continue;
          generatedNames.add(name);
          const type = dagEventType(project, `${role}.${tier}`);
          if (next.rules.some(candidate => matches(candidate, type))) throw new PlatformModelsError(`${type} 接收订阅冲突，请先修复分档路由`);
          generated.push({ ...JSON.parse(JSON.stringify(rule)), name, when: { ...rule.when, types: [type] }, to: tierAgentId(selectedRoles.get(rule.name) || sourceAgentId(projectRoles(project)[role].primary), tier) });
        }
      }
    }
  }
  // PR 审阅链按项目接入：每个项目一对审阅/返工规则；已有 <前缀>.pr.review 规则的项目沿用自己的。
  // 执行者沿用本仓库「PR独立审阅/PR返工」的配置（审阅要跑测试、合并，必须是可写执行者）。
  if (source) {
    const legacyTo = name => next.rules.find(rule => rule.name === name)?.to;
    const writable = (...ids) => ids.filter(Boolean).find(id => next.agents[id] && next.agents[id].access !== 'read') || ids.find(Boolean);
    const reviewTo = writable(legacyTo(REVIEW_RULE), sourceAgentId(settings.roles.review.primary), sourceAgentId(settings.roles.dev.primary));
    const reworkTo = writable(legacyTo(REWORK_RULE), sourceAgentId(settings.roles.dev.primary));
    for (const project of new Set(dagProjects)) {
      if (resolvePrRoute(next.rules, project)) continue;
      const rules = generatedPrRules({ project, source, reviewTo, reworkTo });
      // shortcut: 同名 checkout（basename 相同）共用一个事件类型，只接入先出现的那个；撞名的另一个需改目录名后接入
      if (rules.some(rule => next.rules.some(existing => existing.name === rule.name || existing.when?.types?.includes(rule.when.types[0])))) continue;
      next.rules.push(...rules);
    }
  }
  // PR base routes preserve queued events; new requests use the matching risk-tier receiver.
  const prRules = [];
  for (const rule of next.rules) {
    const types = rule.when?.types || [];
    if (types.length !== 1 || !/\.pr\.(review|rework)$/.test(types[0])) continue;
    const role = types[0].endsWith('.review') ? 'review' : 'dev';
    const platform = sourceAgentId(projectRoles(rule.cwd)[role].primary);
    if (!next.agents[platform]) throw new PlatformModelsError(`PR ${role} 平台 ${platform} 未登记`);
    const tiers = settings.enabled ? TIERS : []; // 2026-12-27 分档重定：PR 审阅同样补齐 light/standard/heavy 三档
    const tiered = settings.enabled && Boolean(settings.platforms?.[platform]);
    if (settings.enabled && !tiered && platform === sourceAgentId(settings.roles[role].primary)) throw new PlatformModelsError(`PR ${role} 平台 ${platform} 未配置模型档位`);
    rule.to = tiered ? tierAgentId(platform, 'heavy') : platform;
    for (const tier of tiered ? tiers : []) {
      const name = `${rule.name}·pr-tier-${tier}`, type = tieredPrType(types[0], tier);
      if (next.rules.some(existing => existing.name === name || consumes(existing, rule.when.source, type)) || prRules.some(existing => existing.name === name || consumes(existing, rule.when.source, type))) throw new PlatformModelsError(`PR ${type} 接收订阅冲突`);
      prRules.push({ ...structuredClone(rule), name, when: { ...rule.when, types: [type] }, to: tierAgentId(platform, tier) });
    }
    if (tiered) {
      const worker = next.agents[platform].worker;
      if (!worker) throw new PlatformModelsError(`PR ${role} 平台 ${platform} 缺少 worker`);
      const routerId = `pr-dispatch-router-${createHash('sha256').update(worker).digest('hex').slice(0, 12)}`;
      next.agents[routerId] = { name: 'PR 分档路由', worker, use: 'command', command: [process.execPath, prRouterScript] };
      rule.to = routerId;
    }
  }
  const prRouters = { ...priorPrRouters, ...Object.fromEntries(Object.entries(next.agents).filter(([id]) => id.startsWith('pr-dispatch-router-'))) };
  for (const id of Object.keys(prRouters)) delete next.agents[id];
  for (const id of Object.keys(prRouters).sort()) next.agents[id] = prRouters[id];
  next.rules.push(...prRules);
  // 分档规则每次重建都会被摘掉再追加，放在最后才能让重复保存的规则顺序不变
  next.rules.push(...generated);
  const overridePairs = Object.values(roleOverrides).flatMap(section => ROLES.flatMap(role => section[role] ? [section[role]] : []));
  // Unconfigured project reviewers retain their registered model and read adapter at every review tier.
  if (settings.enabled) for (const pair of [settings.roles.review, ...Object.values(roleOverrides).map(section => section.review).filter(Boolean)]) {
    for (const id of [pair.primary, pair.fallback].map(sourceAgentId)) if (next.agents[id]?.access === 'read' && !settings.platforms[id]) {
      for (const tier of TIERS) next.agents[tierAgentId(id, tier)] = { ...next.agents[id] }; // 只读审阅者补齐三档（含 light 审阅，2026-12-27 分档重定）
    }
  }
  const writableRoles = [settings.roles.dev, settings.roles.review, ...overridePairs].flatMap(pair => [pair.primary, pair.fallback]).map(sourceAgentId).filter(id => next.agents[id]?.access !== 'read');
  const approachPlatforms = (settings.enabled ? Object.keys(settings.platforms) : Object.keys(next.agents)).filter(id => {
    const agent = next.agents[id];
    if (!dagRules.length || isCoordAgent(id) || !agent?.worker || !['edit', 'full'].includes(agent.access || 'edit')
      || ['hub-session', 'console-session'].includes(agent.command?.[0])) return false;
    try { resolveSessionExecution({}, id, agent); return true; } catch { return false; }
  });
  const bridgePlatforms = [...writableRoles, ...approachPlatforms];
  const controlled = buildCoordExecutors(next, settings, { coordPairs: [...coordPairs, ...bridgePlatforms.map(id => ({ primary: id, fallback: id }))] });
  for (const rule of controlled.rules) if ((rule.when?.types || []).some(type => /\.pr\.(review|rework)$/.test(type)) || prRules.some(prRule => prRule.name === rule.name)) {
    if (controlled.agents[rule.to]?.use === 'command') continue;
    if (controlled.agents[rule.to]?.access === 'read') continue;
    const target = coordAgentId(rule.to);
    if (!controlled.agents[target]) throw new PlatformModelsError(`PR 路由执行者 ${target} 不可用`);
    rule.to = target;
  }
  for (const rule of controlled.rules) if (dagRules.some(base => rule.name === base.name || (GENERATED_RULE.test(rule.name) && rule.name.startsWith(base.name + '·')))) {
    // A deliberately read-only reviewer retains its read adapter; never widen it just to materialize a bridge.
    if (controlled.agents[rule.to]?.access !== 'read') rule.to = coordAgentId(rule.to);
  }
  for (const base of dagRules) {
    const baseType = base.when.types[0];
    const project = projectTypes.get(baseType);
    const role = baseType.endsWith('.review') ? 'review' : 'dev';
    const tiers = settings.enabled ? TIERS : [null]; // 跨平台换打法审阅同样覆盖 light/standard/heavy 三档（2026-12-27 分档重定）
    for (const platform of approachPlatforms) for (const tier of tiers) {
      const type = dagPlatformEventType(project, role, tier, platform);
      const name = dagPlatformRuleName(type);
      if (controlled.rules.some(rule => matches(rule, type) || rule.name === name)) throw new PlatformModelsError(`${type} 接收订阅冲突，请先修复换打法路由`);
      const to = coordAgentId(tier ? tierAgentId(platform, tier) : platform);
      controlled.rules.push({ ...base, name, when: { source, types: [type] }, to, resume: false });
    }
  }
  return controlled;
}

// Explicit project onboarding write path; GET discovery stays read-only. Uses saved choices without probing or changing models.
export async function ensureProjectDagRoutes(config, project, { check } = {}) {
  if (!config.root || !config.rulesFile || !existsSync(settingsPath(config))) return { changed: false, skipped: 'platform-settings-missing' };
  if (typeof check !== 'function') throw new PlatformModelsError('缺少中台配置校验', 500);
  return withStateLockAsync(config, async () => {
    const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
    const settings = JSON.parse(readFileSync(settingsPath(config), 'utf8'));
    const policy = readPolicyDoc(config);
    const coordPairs = Object.values(policy.projects || {}).flatMap(section => section.coord ? [section.coord] : []);
    const projects = [...new Set([project, ...raw.rules.filter(rule => rule.when?.types?.some(type => type === dagEventType(rule.cwd, 'dev') || type === dagEventType(rule.cwd, 'review'))).map(rule => rule.cwd)])];
    const next = buildRules(raw, settings, { dagProjects: projects, coordPairs, roleOverrides: policy.projects });
    const detours = readDetours(config);
    let detoursChanged = false;
    for (const detour of detours.filter(item => item.status === 'detoured')) {
      for (const snapshot of [...detour.rules]) {
        const previous = raw.rules.find(rule => rule.name === snapshot.name);
        const rebuilt = next.rules.find(rule => rule.name === snapshot.name);
        if (previous && !rebuilt) throw new PlatformModelsError(`无法保留规则「${snapshot.name}」的频限绕行`, 409);
        if (!previous || previous.to === rebuilt.to) continue;
        if (rebuilt.to !== snapshot.originalTo || previous.to !== detour.fallbackAgent || !next.agents[previous.to]) {
          throw new PlatformModelsError(`无法保留规则「${snapshot.name}」的频限绕行`, 409);
        }
        rebuilt.to = previous.to;
      }
      for (const role of ['dev', 'review']) for (const tier of [null, ...TIERS]) {
        const suffix = tier ? `${role}.${tier}` : role;
        const added = next.rules.find(rule => rule.when?.types?.includes(dagEventType(project, suffix)));
        if (!added || raw.rules.some(rule => rule.name === added.name) || added.to !== detour.blockedAgent) continue;
        const matching = detour.rules.find(snapshot => {
          const old = raw.rules.find(rule => rule.name === snapshot.name);
          return old?.when?.types?.some(type => projects.some(cwd => type === dagEventType(cwd, suffix)));
        });
        if (!matching) continue;
        const fallback = effectivePolicy({ defaults: settings.roles, projects: policy.projects }, project)[role]?.fallback;
        const platform = id => { const source = sourceAgentId(id); return parseTierAgent(source)?.platform || source; };
        if (platform(fallback) !== platform(detour.fallbackAgent) || !next.agents[detour.fallbackAgent]) continue;
        detour.rules.push({ name: added.name, originalTo: added.to });
        added.to = detour.fallbackAgent;
        detoursChanged = true;
      }
    }
    if (JSON.stringify(raw) === JSON.stringify(next)) return { changed: false };
    const draft = `${config.rulesFile}.project-${process.pid}-${Date.now()}.json`;
    try {
      writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
      await check(config, draft);
      const backup = `${config.rulesFile}.bak-${Date.now()}-project-wiring`;
      copyFileSync(config.rulesFile, backup);
      renameSync(draft, config.rulesFile);
      try {
        if (detoursChanged) updateDetoursUnlocked(config, () => detours);
      } catch (error) {
        copyFileSync(backup, config.rulesFile);
        throw error;
      }
      return { changed: true };
    } finally { try { unlinkSync(draft); } catch {} }
  });
}

// 进行中绕行与再生成规则的对账：绕行针对的是「被拦执行者当时的模型」。本次保存换掉该模型
// （或执行者消失、再生成后的规则不再经过它）时绕行前提已不存在，随保存关闭；模型没变时把改派
// 重放到再生成后的规则上（快照 originalTo 更新为新目标），保护不丢，核实/回归仍走 detour verify 原节奏。
function reconcileDetours(detours, { raw, next, coordNames, at }) {
  const closed = [];
  const kept = [];
  for (const detour of detours) {
    if (detour.status !== 'detoured') continue;
    if (!(parseTierAgent(detour.blockedAgent) || (detour.rules || []).some(rule => GENERATED_RULE.test(rule.name) || coordNames.has(rule.name)
      || raw.rules.some(previous => previous.name === rule.name && isDagPlatformRule(previous))))) continue;
    const close = (reason) => {
      detour.status = 'reverted';
      detour.revertedAt = at;
      detour.history = [...(detour.history || []), { at, event: 'reverted', note: `平台分档保存：${reason}` }];
      closed.push({ id: detour.id, reason });
    };
    const before = raw.agents?.[detour.blockedAgent];
    const after = next.agents?.[detour.blockedAgent];
    if (!before || !after || platformDefaultModel(before) !== platformDefaultModel(after)) { close(after ? '被拦模型已更换，绕行前提不再存在' : '被拦执行者已不存在'); continue; }
    const updated = [];
    let reapplied = 0;
    for (const snapshot of detour.rules || []) {
      const rule = next.rules.find(item => item.name === snapshot.name);
      if (!rule) continue;
      if (rule.to === detour.fallbackAgent) { updated.push({ name: rule.name, originalTo: snapshot.originalTo }); continue; } // 非再生成规则，改派仍在
      if (rule.to !== detour.blockedAgent) continue; // 新派发不再经过被拦执行者
      // 分档规则的重放目标必须同档：fallback 是裸平台/基础执行者时映射到对应分档执行者（与 resolveFallback 同一约定），
      // 不把裸平台名写到分档规则上——否则档位模型漂移，且下次保存无法识别规则归属（2026-12-07 保存被拒事故）。
      let target = detour.fallbackAgent;
      const tier = GENERATED_RULE.exec(rule.name)?.[1] || /·pr-tier-(light|standard|heavy)$/.exec(rule.name)?.[1];
      if (tier && !parseTierAgent(target)) {
        const plain = tierAgentId(sourceAgentId(target), tier);
        const coord = coordAgentId(plain);
        target = (isCoordAgent(rule.to) ? [coord, plain] : [plain, coord]).find(id => next.agents?.[id]) || null;
        if (!target) continue; // 映射不出同档执行者（如自愈别名）：不重放，下方按「不再经过」关闭
      }
      if (!next.agents?.[target]) continue; // 替代执行者已不存在
      updated.push({ name: rule.name, originalTo: rule.to });
      rule.to = target;
      reapplied += 1;
    }
    if (!updated.length) { close('再生成后的规则不再经过被拦执行者'); continue; }
    detour.rules = updated;
    if (reapplied) detour.history = [...(detour.history || []), { at, event: 'reapplied', note: '平台分档保存后再生成规则，绕行改派已重放' }];
    kept.push(detour.id);
  }
  return { closed, kept, changed: closed.length > 0 || kept.length > 0 };
}

function atomicWrite(file, data) {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temp, data, { mode: 0o600 });
  renameSync(temp, file);
}
const stamp = now => now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', '-');

export async function applyPlatformModels(config, input, { check, catalog = defaultCatalog, dagProjects = [], fullAccessCapability = fullAccessCapabilityFor, env = process.env, now = () => new Date(), probePlatform = defaultProbeAsync } = {}) {
  if (typeof check !== 'function') throw new PlatformModelsError('缺少中台配置校验', 500);
  try {
    return await withStateLockAsync(config, async () => {
      const raw = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
      // 与读取接口同一偏好算平台 id（已保存设置 → 当前工作分配），页面提交的 id 才对得上。
      const probe = await asyncPlatformProbe(raw, { env, probePlatform });
      const platforms = discoverPlatforms(raw, { catalog: Object.fromEntries(Object.keys(catalog).map(k => [k, () => null])), preferred: preferredIds(loadSettings(config), currentRoles(config)), probe, fullAccessCapability, env });
      const settings = validate(input, platforms, loadSettings(config));
      const coordNames = new Set(raw.rules.filter(rule => rule.when?.types?.includes('scheduling.message')).map(rule => rule.name));

      const nextRaw = { ...raw, agents: { ...(raw.agents || {}) } };
      const referenced = new Set([
        ...Object.keys(settings.platforms || {}),
        ...Object.keys(settings.fullAccessByPlatform || {}),
        ...Object.values(settings.roles || {}).flatMap(pair => [pair?.primary, pair?.fallback]),
        ...['design', 'normal'].flatMap(kind => [settings.sessions?.[kind]?.platform, settings.sessions?.[kind]?.fallback]),
      ].filter(Boolean));
      for (const [id, create] of [['antigravity', antigravityAgent], ['easycode', easycodeAgent]]) {
        if (nextRaw.agents[id] || !referenced.has(id)) continue;
        const worker = Object.values(nextRaw.agents).find(agent => agent.worker && !NON_AI_USES.has(agent.use) && (agent.access || 'edit') !== 'read')?.worker;
        const virtual = create({ worker, env });
        if (virtual) nextRaw.agents[id] = virtual;
      }
      const policyDoc = readPolicyDoc(config);
      const coordPairs = Object.values(policyDoc.projects || {}).flatMap(section => section.coord ? [section.coord] : []);
      const installed = readJson(path.join(config.root, 'config.json'));
      const source = installed?.source?.name || raw.rules.find(rule => rule.when?.types?.includes('scheduling.message'))?.when?.source
        || (Object.keys(raw.sources || {}).length === 1 ? Object.keys(raw.sources)[0] : null);
      const worker = installed?.worker?.name || Object.values(nextRaw.agents).find(agent => agent.worker && SESSION_USES.has(agent.use))?.worker;
      const generated = buildRules(nextRaw, settings, { dagProjects, coordPairs, roleOverrides: policyDoc.projects });
      const next = source && worker && raw.sources?.[source] ? buildOptChainWiring(generated, {
        root: config.root, source, worker, platforms: platforms.filter(p => nextRaw.agents[p.id]),
      }) : generated;
      const billing = planNativeBillingLaunchers(config.root, next, platforms, settings.billingByPlatform, { env });
      for (const launcher of billing.launchers.values()) installNativeBillingLauncher(launcher);
      const at = now();
      const detours = readDetours(config);
      const detoursBefore = JSON.parse(JSON.stringify(detours));
      const reconciled = reconcileDetours(detours, { raw, next, coordNames, at: at.toISOString() });
      const controlledPair = pair => Object.fromEntries(Object.entries(pair).map(([key, id]) => {
        const source = sourceAgentId(id); const bridge = coordAgentId(source);
        return [key, next.agents[bridge] ? bridge : source];
      }));
      const nextPolicy = { ...policyDoc, defaults: { ...(policyDoc.defaults || {}), ...Object.fromEntries(Object.entries(settings.roles).map(([role, pair]) => [role, controlledPair(pair)])) },
        ...(policyDoc.projects ? { projects: Object.fromEntries(Object.entries(policyDoc.projects).map(([project, section]) => [project,
          Object.fromEntries(Object.entries(section).map(([role, pair]) => [role, controlledPair(pair)]))])) } : {}) };
      const backup = `rules.json.bak-${stamp(at)}-platform-models`;
      const directory = path.dirname(config.rulesFile);
      const draft = path.join(directory, `.console-pm-${process.pid}-${Date.now()}.json`);
      try {
        writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
        await check(config, draft);
        ensureHubAcpPlugin(config);
        if (settings.enabled && usesConsoleAcpPlugin(settings)) ensureConsoleAcpPlugin(config, env);
        copyFileSync(config.rulesFile, path.join(directory, backup));
        renameSync(draft, config.rulesFile);
      } finally { try { unlinkSync(draft); } catch {} }
      let detoursWritten = false;
      try {
        if (reconciled.changed) { updateDetoursUnlocked(config, () => detours); detoursWritten = true; }
        atomicWrite(path.join(config.root, POLICY_FILE), JSON.stringify(nextPolicy, null, 2) + '\n');
        atomicWrite(settingsPath(config), JSON.stringify({ ...settings, savedAt: at.toISOString(), backup }, null, 2) + '\n');
      } catch (error) {
        copyFileSync(path.join(directory, backup), config.rulesFile); // 规则与设置不一致比不改更糟：回滚规则
        if (detoursWritten) { try { updateDetoursUnlocked(config, () => detoursBefore); } catch {} } // 绕行登记随规则一起回滚
        throw new PlatformModelsError(`设置写入失败，规则已回滚：${error.message}`, 500);
      }
      return { saved: true, backup, at: at.toISOString(), ...(reconciled.changed ? { detours: { closed: reconciled.closed, kept: reconciled.kept } } : {}) };
    });
  } catch (error) {
    if (error instanceof DetourError) throw new PlatformModelsError(error.message, 409);
    throw error;
  }
}

// ---- 运行时读取：设计/普通会话启动参数 ----
// platformId 缺省 = 管理后台设置的会话平台（需开启分档）；显式传入 = 用户在新建会话时选的平台。
// 被拦执行者 id → 平台 id：剥掉受控调度前缀（coord-acp-）与分档后缀（-tier-*）。
const platformOfBlockedAgent = (agent) => sourceAgentId(String(agent || '')).replace(/-tier-(light|standard|heavy)$/, '');

/** 有在途绕行登记的平台集合；detours.json 读不到/损坏时返回空集（故障转移是便利机制，不因此拦会话创建）。 */
export function activeDetourPlatforms(config) {
  let detours;
  try { detours = readDetours(config); } catch { return new Set(); }
  const out = new Set();
  for (const detour of detours) {
    if (detour?.status !== 'detoured') continue;
    const platform = platformOfBlockedAgent(detour.blockedAgent);
    if (platform) out.add(platform);
  }
  return out;
}

export async function sessionLaunch(config, kind, platformId = null, { env = process.env, fullAccessCapability = fullAccessCapabilityFor, probe = defaultProbeAsync, tier: explicitTier = null } = {}) {
  // 单次显式档位（options.tier，贯穿新建/续接/切换平台；旧调用不传 = 按设置默认档位）。400 条件：
  // (a) 调度会话（scheduling/coord）传入显式 tier；(b) 未知档位（非 light/standard/heavy/xhigh）；
  // (c) 显式 xhigh 但所选平台未配 xhigh；(d) 显式其他合法档位但未开启分档或所选平台未配该档模型——均严禁静默降档或落到平台默认模型。
  const normalizedExplicitTier = normalizeExplicitTier(explicitTier, kind);
  const hasExplicitTier = normalizedExplicitTier !== null;
  if (!SESSION_KINDS.includes(kind)) {
    if (hasExplicitTier) throw new PlatformModelsError(`不支持为会话类型「${kind}」指定档位`, 400);
    return null;
  }
  const saved = loadSettings(config);
  if (hasExplicitTier && saved?.enabled !== true) {
    throw new PlatformModelsError('模型分档未开启，无法按显式档位创建会话', 400);
  }
  const item = saved?.sessions?.[kind];
  let id = platformId || (saved?.enabled === true ? item?.platform : null);
  if (!id) {
    if (hasExplicitTier) throw new PlatformModelsError('未选择会话平台，无法按显式档位创建会话', 400);
    if (!platformId && saved?.enabled === false && item?.platform) {
      let agent;
      try { agent = JSON.parse(readFileSync(config.rulesFile, 'utf8')).agents?.[item.platform]; } catch { /* Report the inactive selection when its type is unknown. */ }
      if (agent?.use !== 'codex') throw new PlatformModelsError(`模型分档未开启，已保存的会话平台「${item.platform}」未生效；已阻止回退 Codex。请开启分档或显式选择会话平台`, 400);
    }
    return null;
  }
  // 频限故障转移（2026-12-06 主人定，A 方案）：仅默认选路时生效——显式传入平台是用户手选，不转移；
  // 备用平台也被拦或没配备用则维持主平台，不臆造第三次跳转；在途会话不迁移（ACP 上下文绑平台）。
  let quotaDetour = null;
  if (!platformId && saved?.enabled === true && item?.fallback) {
    const blocked = activeDetourPlatforms(config);
    if (blocked.has(id) && !blocked.has(item.fallback)) { quotaDetour = { from: id, to: item.fallback }; id = item.fallback; }
  }
  let raw;
  try { raw = JSON.parse(readFileSync(config.rulesFile, 'utf8')); } catch {
    if (hasExplicitTier) throw new PlatformModelsError('中台规则文件不可读，无法按显式档位创建会话', 400);
    return null;
  }
  const agent = raw.agents?.[id];
  if (!agent || parseTierAgent(id) || !SESSION_USES.has(agent.use) || (agent.access || 'edit') === 'read') {
    if (hasExplicitTier) throw new PlatformModelsError(`所选平台「${id}」不可用于按显式档位创建会话`, 400);
    return null;
  }
  const platformTiers = saved?.platforms?.[id] || null;
  let tier; let model;
  if (hasExplicitTier) {
    // 显式档位：所选平台必须已配该档模型（含选填 xhigh），否则 400，绝不静默降档或落到平台默认模型。
    tier = normalizedExplicitTier;
    model = String(platformTiers?.[normalizedExplicitTier] ?? '').trim();
    if (!model) throw new PlatformModelsError(`平台「${id}」未配置 ${normalizedExplicitTier} 档模型，无法按显式档位创建会话`, 400);
  } else {
    // 默认路径：design=xhigh（未配则回退 heavy）、normal=standard、coord=light；旧设置里存过的合法档位优先。
    tier = item?.tier && isSessionTier(item.tier) ? item.tier : defaultSessionTier(kind);
    if (tier === OPTIONAL_TIER && !String(platformTiers?.[OPTIONAL_TIER] ?? '').trim()) tier = 'heavy';
    model = (saved?.enabled === true ? platformTiers?.[tier] : null) || (agent.use === 'console-acp' || platformId ? platformDefaultModel(agent) : undefined);
  }
  if (model === undefined) return null;
  let fullAccess = { supported: false, enabled: false, modeId: null, configId: null };
  if (['codex', 'claude'].includes(agent.use) || (isAcp(agent) && (path.basename(agent.command?.[0] || '') === 'agy' || isEasyCodeCommand(agent.command)))) {
    const capability = await probe(agent, { env });
    const mode = fullAccessCapability(agent, capability);
    if (mode) fullAccess = { supported: true, enabled: saved?.fullAccessByPlatform?.[id] !== false, ...mode };
  }
  const runtimeValidation = agent.use === 'console-acp' ? runtimeValidationContext(config, id, model) : null;
  if (isAcp(agent) && await probeAcp(agent.command) !== 'verified-acp') {
    finishRuntimeValidation(beginRuntimeValidation(runtimeValidation), {});
    throw new PlatformModelsError('所选平台 ACP 握手失败，未启动会话', 502);
  }
  const launch = { ...resolveSessionExecution(config, id, agent, { tier, model }), fullAccess };
  if (quotaDetour) {
    launch.quotaDetour = quotaDetour;
    launch.label = `${launch.label}（备用平台·主平台限额绕行中）`;
  }
  return launch;
}

// 新建会话可选的平台清单（网页与 App 的平台选择共用）：只列可开会话的可写平台。
export function sessionPlatforms(config, { catalog = defaultCatalog, probe = defaultProbe, includeAntigravity = true } = {}) {
  const data = readPlatformModels(config, { catalog, probe, includeAntigravity });
  return sessionPlatformChoices(config, data);
}
function sessionPlatformChoices(config, data) {
  const saved = loadSettings(config);
  return data.platforms.filter(platform => platform.sessionSelectable).map(platform => ({
    id: platform.id, name: platform.name, use: platform.use, defaultModel: platform.defaultModel,
    models: platform.models, modelOptions: platform.modelOptions, tiers: platform.tiers || null,
    availability: platform.availability, authStatus: platform.authStatus, verdict: platform.verdict,
    evidence: platform.evidence, unavailableReason: platform.unavailableReason, runtimeValidation: platform.runtimeValidation,
    isDefault: saved?.enabled === true && saved.sessions && (saved.sessions.design?.platform === platform.id || saved.sessions.normal?.platform === platform.id),
  }));
}
