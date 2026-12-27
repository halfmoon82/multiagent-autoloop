import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, defaultProbe, parseTierAgent, tierAgentId } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { effectivePolicy, loadPolicy } from './detour-policy.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';
import { nodeTier, TIERS } from './dag-tier.mjs';
import { dagAgentHost, dagEventType, dagPlatformRoute, dagRoute, dagSource, isDagHostDetoured, readDagRules } from './dag-routing.mjs';

export const FAILURE_CATEGORIES = [
  'capability_gap',
  'env',
  'auth',
  'deps',
  'test_baseline',
  'approach',
  'unknown',
];
const FAILURE_CATEGORY_SET = new Set(FAILURE_CATEGORIES);

export const NO_CROSS_PLATFORM_ROUTE = '同平台升档（无跨平台路由）';
export const NO_CROSS_PLATFORM_SAME_TIER = '同平台换打法（非能力失败不升档）';

const AUTH_PATTERN = /\b(401|403|unauthorized|forbidden|unauthenticated|invalid[_ -]?token|expired[_ -]?token|permission denied|access denied|auth(?:entication|orization)?\s+fail(?:ed|ure)?|credentials?|api[_ -]?key|oauth|login required)\b|凭据|鉴权|未授权|权限不足|登录失效/i;
const DEPS_PATTERN = /\b(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)|ENOENT[^\n]*node_modules|ERESOLVE|peer dep|ImportError|ModuleNotFoundError|pip install|cargo[^\n]*dependency)\b|\bnpm ERR!(?=\s|$)|缺少依赖|依赖安装失败/i;
const ENV_PATTERN = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOSPC|ENOMEM|EACCES|EPERM|spawn [^\n]* ENOENT|command not found|port [^\n]* in use|EADDRINUSE|socket hang up|network error|disk full|rate[_ -]?limit|429)\b|环境故障|端口占用|网络超时|磁盘(?:空间|容量)|频限/i;
const TEST_BASELINE_PATTERN = /\b(pre-existing|unrelated test|flaky test|test baseline|test harness)\b|基线测试|存量测试|测试基线/i;
const APPROACH_PATTERN = /\b(wrong approach|split task|scope mismatch|nothing-to-publish|waiting-unverifiable|design-deviation|sensitive-path)\b|换打法|拆小任务|无模型脚本|实现路径/i;
const CAPABILITY_PATTERN = /\b(capability[_ -]?gap|reasoning[_ -]?fail(?:ed|ure)?|model[_ -]?capability|cannot solve|unable to resolve complex|logic invariant|(?<!disk\s)capacity[_ -]?(?:limit|exceeded|insufficient|gap|exhausted|bound(?:ary)?)|out of capacity|context[_ -]?(?:limit|window|length|overflow|exceeded)|token[_ -]?limit|max[_ -]?turns?(?: reached| exceeded)?|too complex)\b|能力不足|能力受限|推理不足|模型能力|(?<!磁盘)容量(?:不足|受限|上限|超限|无法完成)|(?:超出|超过)(?!磁盘)容量|因容量无法完成|上下文(?:不足|超限|受限|窗口不足)|(?:超出|超过)上下文/i;

export function classifyFailure({ failureCategory, reason, detail, lastError, tests, receiptDiag } = {}) {
  const explicit = String(failureCategory ?? detail?.failureCategory ?? detail?.category ?? '').trim();
  if (FAILURE_CATEGORY_SET.has(explicit)) return explicit;

  const reasonStr = String(reason || '').trim();
  if (['nothing-to-publish', 'design-deviation', 'sensitive-path'].includes(reasonStr) || reasonStr.startsWith('waiting-unverifiable:')) {
    return 'approach';
  }

  const text = [
    reasonStr,
    detail?.tests,
    detail?.reason,
    lastError,
    tests?.exitCode === 0 ? null : tests?.tail,
    receiptDiag?.category,
    receiptDiag?.reason,
    receiptDiag?.sample,
  ].filter(v => typeof v === 'string' && v.trim()).join('\n');

  if (!text) return 'unknown';
  if (CAPABILITY_PATTERN.test(text)) return 'capability_gap';
  if (AUTH_PATTERN.test(text)) return 'auth';
  if (DEPS_PATTERN.test(text)) return 'deps';
  if (ENV_PATTERN.test(text)) return 'env';
  if (TEST_BASELINE_PATTERN.test(text)) return 'test_baseline';
  if (APPROACH_PATTERN.test(text)) return 'approach';
  return 'unknown';
}

export const canBumpTierForFailure = category => category === 'capability_gap';

export function strategyForFailureCategory(category) {
  switch (category) {
    case 'capability_gap': return 'tier-up';
    case 'env': return 'fix-env-or-switch-platform';
    case 'auth': return 'fix-auth-or-switch-platform';
    case 'deps': return 'fix-deps-or-switch-platform';
    case 'test_baseline': return 'fix-test-baseline-or-split';
    case 'approach': return 'change-approach-or-split';
    default: return 'switch-platform-or-split';
  }
}

const fallbackProposal = category => {
  const allowBump = canBumpTierForFailure(category);
  const strategy = strategyForFailureCategory(category);
  return allowBump
    ? { reason: NO_CROSS_PLATFORM_ROUTE, tierBump: 1, failureCategory: category, strategy }
    : { reason: `${NO_CROSS_PLATFORM_SAME_TIER} [${category}]`, tierBump: 0, failureCategory: category, strategy };
};

// Returns a proposal for the runtime to dispatch; never edits routing or quota state.
export function createCrossPlatformApproachChooser({ config, probe = defaultProbe } = {}) {
  return async function chooseApproach({ nodeId, run = {}, nextTier, failureCategory, failure } = {}) {
    const category = classifyFailure({
      failureCategory: failureCategory ?? run?.failureCategory ?? run?.appliedAdvance?.result?.detail?.failureCategory,
      reason: failure?.reason ?? run?.failureReason,
      detail: failure?.detail ?? run?.appliedAdvance?.result?.detail,
      lastError: failure?.lastError ?? run?.lastError,
      tests: failure?.tests ?? run?.tests,
      receiptDiag: failure?.receiptDiag ?? run?.hub?.receiptDiag,
    });
    const allowBump = canBumpTierForFailure(category);
    const tierBump = allowBump ? 1 : 0;
    const strategy = strategyForFailureCategory(category);
    const defaultResult = () => fallbackProposal(category);

    try {
      if (!config?.root) return defaultResult();
      const raw = readDagRules(config);
      if (!raw) return defaultResult();
      const settings = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
      const detours = readDetours(config);
      const roles = effectivePolicy(loadPolicy(config), run.project);
      const role = run.role || 'dev';
      const node = run.nodes?.find(node => node.id === (nodeId || run.nodeId)) || { complexity: 'standard' };
      const currentTier = TIERS.includes(run.tier) ? run.tier : nodeTier(node, role);
      const pair = roles[role] || {};
      const preferred = [...Object.values(roles).flatMap(pair => [pair.primary, pair.fallback]), ...Object.keys(settings.platforms || {})].filter(Boolean);
      const platforms = discoverPlatforms(raw, { catalog: {}, preferred, probe, includeAntigravity: false });
      const hostOf = id => dagAgentHost(raw, id);
      let current = run.platform || run.agent?.id || run.agent;
      const eventSource = dagSource(config, raw);
      if (!current && run.project) {
        const base = dagEventType(run.project, role);
        const tiered = settings.enabled === true ? dagEventType(run.project, `${role}.${currentTier}`) : base;
        const type = raw.rules?.some(rule => rule.when?.types?.includes(tiered)) ? tiered : base;
        current = dagRoute(raw, eventSource, type)?.to;
        if (!current) return defaultResult();
      }
      current ||= pair.primary;
      const currentHost = hostOf(current);
      if (!currentHost || !platforms.some(platform => hostOf(platform.id) === currentHost)) return defaultResult();

      const baseTier = run.tier || parseTierAgent(sourceAgentId(current))?.tier || currentTier;
      const computedTier = allowBump
        ? (TIERS.includes(nextTier) ? nextTier : nodeTier({ ...node, complexity: TIERS.includes(baseTier) ? baseTier : currentTier }, role, { bump: 1 }))
        : nodeTier({ ...node, complexity: TIERS.includes(baseTier) ? baseTier : currentTier }, role, { bump: 0 });
      // 严守 TIERS 边界：任意失败与换打法均封顶 heavy，绝不进入 xhigh。
      const tier = TIERS.includes(computedTier) ? computedTier : 'heavy';

      const candidates = platforms.filter(platform => platform.verdict !== 'broken' && hostOf(platform.id) !== currentHost)
        .sort((a, b) => Number(hostOf(b.id) === hostOf(pair.fallback)) - Number(hostOf(a.id) === hostOf(pair.fallback)));
      for (const platform of candidates) {
        const tiers = settings.platforms?.[platform.id];
        if (settings.enabled === true && !TIERS.every(level => typeof tiers?.[level] === 'string' && tiers[level].trim())) continue;
        const agentId = settings.enabled === true ? tierAgentId(platform.id, tier) : platform.id;
        const agent = raw.agents[agentId];
        if (!agent?.worker || !['read', 'edit', 'full'].includes(agent.access || 'edit')) continue;
        if (role !== 'review' && ((platform.access || 'edit') === 'read' || (agent.access || 'edit') === 'read')) continue;
        const model = defaultModelOf(agent);
        if (settings.enabled === true && model !== tiers[tier]) continue;
        if (isDagHostDetoured(raw, detours, hostOf(platform.id))) continue;
        if (run.project && !dagPlatformRoute(raw, eventSource, {
          project: run.project, role, tier: settings.enabled === true ? tier : null, platform: platform.id,
        })) continue;
        return {
          reason: allowBump
            ? `auto-escalate-after-3-attempts: ${current} -> ${platform.id}`
            : `auto-switch-platform-after-3-attempts (${category}): ${current} -> ${platform.id}`,
          tierBump,
          failureCategory: category,
          strategy,
          platform: platform.id,
          agent: agentId,
          model,
          tier,
        };
      }
    } catch { /* Unavailable runtime evidence preserves the existing escalation path. */ }
    return defaultResult();
  };
}
