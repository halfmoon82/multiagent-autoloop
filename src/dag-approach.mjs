import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, defaultProbe, parseTierAgent, tierAgentId } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { effectivePolicy, loadPolicy } from './detour-policy.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';
import { nodeTier, TIERS } from './dag-tier.mjs';
import { dagEventType, dagPlatformEventType } from './dag-runtime.mjs';

const defaultApproach = () => ({ reason: 'auto-escalate-after-3-attempts', tierBump: 1 });

// Returns a proposal for the runtime to dispatch; never edits routing or quota state.
export function createCrossPlatformApproachChooser({ config, probe = defaultProbe } = {}) {
  return async function chooseApproach({ nodeId, run = {} } = {}) {
    try {
      if (!config?.root) return defaultApproach();
      const raw = JSON.parse(readFileSync(config.rulesFile || path.join(config.root, 'rules.json'), 'utf8'));
      const settings = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
      const detours = readDetours(config);
      const roles = effectivePolicy(loadPolicy(config), run.project);
      const role = run.role || 'dev';
      const node = run.nodes?.find(node => node.id === (nodeId || run.nodeId)) || { complexity: 'standard' };
      const currentTier = TIERS.includes(run.tier) ? run.tier : nodeTier(node, role);
      const pair = roles[role] || {};
      const preferred = [...Object.values(roles).flatMap(pair => [pair.primary, pair.fallback]), ...Object.keys(settings.platforms || {})].filter(Boolean);
      const platforms = discoverPlatforms(raw, { catalog: {}, preferred, probe, includeAntigravity: false });
      const source = id => {
        id = sourceAgentId(id);
        const seen = new Set();
        while (raw.agents?.[id]?.command && ['hub-session', 'console-session'].includes(raw.agents[id].command[0])) {
          if (seen.has(id)) return null;
          seen.add(id);
          id = raw.agents[id].command[1];
        }
        return raw.agents?.[id] || raw.agents?.[parseTierAgent(id)?.platform];
      };
      const host = agent => !agent ? null : ['acp', 'console-acp', 'hub-acp'].includes(agent.use) ? `acp:${agent.command?.[0]}` : agent.use;
      const hostOf = id => host(source(id));
      let current = run.platform || run.agent?.id || run.agent;
      if (!current && run.project) {
        const base = dagEventType(run.project, role);
        const tiered = settings.enabled === true ? `${base}.${currentTier}` : base;
        let routes = (raw.rules || []).filter(rule => rule.when?.types?.includes(tiered));
        if (!routes.length) routes = (raw.rules || []).filter(rule => rule.when?.types?.includes(base));
        if (routes.length > 1) return defaultApproach();
        current = routes[0]?.to;
      }
      current ||= pair.primary;
      const currentHost = hostOf(current);
      if (!currentHost || !platforms.some(platform => hostOf(platform.id) === currentHost)) return defaultApproach();
      const tier = nodeTier({ ...node, complexity: run.tier || parseTierAgent(sourceAgentId(current))?.tier || currentTier }, role, { bump: 1 });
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
        if (detours.some(detour => detour.status === 'detoured' && hostOf(detour.blockedAgent) === hostOf(platform.id))) continue;
        // 只提出派发方真能执行的换平台：必须有规则接收该平台的换打法路由，否则不记一条没生效的「已换平台」。
        const via = settings.enabled === true && run.project ? dagPlatformEventType(run.project, role, tier, platform.id) : null;
        const route = via && (raw.rules || []).filter(rule => rule.when?.types?.includes(via));
        if (!route || route.length !== 1 || hostOf(route[0].to) !== hostOf(platform.id)) continue;
        return { reason: `auto-escalate-after-3-attempts: ${current} -> ${platform.id}`, tierBump: 1, platform: platform.id, agent: agentId, model, tier };
      }
    } catch { /* Unavailable runtime evidence preserves the existing escalation path. */ }
    return defaultApproach();
  };
}
