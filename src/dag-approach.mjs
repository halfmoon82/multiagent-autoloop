import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, defaultProbe, parseTierAgent, tierAgentId } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { effectivePolicy, loadPolicy } from './detour-policy.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';
import { nodeTier, TIERS } from './dag-tier.mjs';
import { dagAgentHost, dagEventType, dagPlatformRoute, dagRoute, dagSource, isDagHostDetoured, readDagRules } from './dag-routing.mjs';

export const NO_CROSS_PLATFORM_ROUTE = '同平台升档（无跨平台路由）';
const defaultApproach = () => ({ reason: NO_CROSS_PLATFORM_ROUTE, tierBump: 1 });

// Returns a proposal for the runtime to dispatch; never edits routing or quota state.
export function createCrossPlatformApproachChooser({ config, probe = defaultProbe } = {}) {
  return async function chooseApproach({ nodeId, run = {}, nextTier } = {}) {
    try {
      if (!config?.root) return defaultApproach();
      const raw = readDagRules(config);
      if (!raw) return defaultApproach();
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
        if (!current) return defaultApproach();
      }
      current ||= pair.primary;
      const currentHost = hostOf(current);
      if (!currentHost || !platforms.some(platform => hostOf(platform.id) === currentHost)) return defaultApproach();
      const tier = nextTier || nodeTier({ ...node, complexity: run.tier || parseTierAgent(sourceAgentId(current))?.tier || currentTier }, role, { bump: 1 });
      const candidates = platforms.filter(platform => platform.verdict !== 'broken' && hostOf(platform.id) !== currentHost)
        .sort((a, b) => Number(hostOf(b.id) === hostOf(pair.fallback)) - Number(hostOf(a.id) === hostOf(pair.fallback)));
      for (const platform of candidates) {
        const tiers = settings.platforms?.[platform.id];
        if (settings.enabled === true && !TIERS.every(tier => typeof tiers?.[tier] === 'string' && tiers[tier].trim())) continue;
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
        return { reason: `auto-escalate-after-3-attempts: ${current} -> ${platform.id}`, tierBump: 1, platform: platform.id, agent: agentId, model, tier };
      }
    } catch { /* Unavailable runtime evidence preserves the existing escalation path. */ }
    return defaultApproach();
  };
}
