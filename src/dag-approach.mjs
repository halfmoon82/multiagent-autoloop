import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, defaultProbe, parseTierAgent, tierAgentId } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { effectivePolicy, loadPolicy } from './detour-policy.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';
import { bumpTier, TIERS } from './dag-tier.mjs';
import { dagEventType } from './dag-runtime.mjs';

const defaultApproach = () => ({ reason: 'auto-escalate-after-3-attempts', tierBump: 1 });

// Returns a proposal for the runtime to dispatch; never edits routing or quota state.
export function createCrossPlatformApproachChooser({ config, probe = defaultProbe } = {}) {
  return async function chooseApproach({ run = {} } = {}) {
    try {
      if (!config?.root) return defaultApproach();
      const raw = JSON.parse(readFileSync(config.rulesFile || path.join(config.root, 'rules.json'), 'utf8'));
      const settings = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
      const detours = readDetours(config);
      const roles = effectivePolicy(loadPolicy(config), run.project);
      const role = run.role || 'dev';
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
        const tiered = settings.enabled === true && TIERS.includes(run.tier) ? `${base}.${run.tier}` : base;
        current = raw.rules?.find(rule => rule.when?.types?.includes(tiered))?.to
          || raw.rules?.find(rule => rule.when?.types?.includes(base))?.to;
      }
      current ||= pair.primary;
      const currentHost = hostOf(current);
      if (!currentHost || !platforms.some(platform => hostOf(platform.id) === currentHost)) return defaultApproach();
      const tier = bumpTier(run.tier || parseTierAgent(sourceAgentId(current))?.tier || 'standard', 1);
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
        if (detours.some(detour => detour.status === 'detoured' && hostOf(detour.blockedAgent) === hostOf(platform.id)
          && (!detour.blockedModel || detour.blockedModel === model))) continue;
        return { reason: `auto-escalate-after-3-attempts: ${current} -> ${platform.id}`, tierBump: 1, platform: platform.id, agent: agentId, model, tier };
      }
    } catch { /* Unavailable runtime evidence preserves the existing escalation path. */ }
    return defaultApproach();
  };
}
