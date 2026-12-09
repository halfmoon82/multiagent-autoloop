import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, parseTierAgent } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { bumpTier } from './dag-tier.mjs';
import { sourceAgentId } from './session-execution.mjs';

const platformId = id => {
  const source = sourceAgentId(String(id || ''));
  return parseTierAgent(source)?.platform || source;
};
const host = agent => (['acp', 'console-acp'].includes(agent.use) && agent.command?.[0] ? `acp:${agent.command[0]}` : agent.use);

export function createCrossPlatformApproachChooser({ config, probe } = {}) {
  return async ({ run } = {}) => {
    const fallback = { reason: 'auto-escalate-after-3-attempts', tierBump: 1 };
    try {
      const settings = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
      const raw = JSON.parse(readFileSync(config.rulesFile || path.join(config.root, 'rules.json'), 'utf8'));
      if (settings.enabled !== true || !raw.agents || !settings.platforms) return fallback;
      const role = run?.role || 'dev';
      if (!['dev', 'review', 'coord'].includes(role)) return fallback;
      const current = platformId(run?.agent || settings.roles?.[role]?.primary);
      if (!current || !raw.agents[current]) return fallback;
      const currentHost = host(raw.agents[current]);
      const blocked = new Set(readDetours(config).filter(item => item?.status === 'detoured').map(item => platformId(item.blockedAgent)));
      const order = [settings.roles?.[role]?.fallback, ...Object.keys(settings.platforms)].filter(Boolean).map(platformId);
      const blockedHosts = new Set([...blocked].map(id => raw.agents[id]).filter(Boolean).map(host));
      for (const id of new Set(order)) {
        const agent = raw.agents[id];
        const tiers = settings.platforms[id];
        const allowedAccess = role === 'review' ? ['read', 'edit', 'full'] : ['edit', 'full'];
        if (id === current || !agent || host(agent) === currentHost || blocked.has(id) || blockedHosts.has(host(agent)) || !allowedAccess.includes(agent.access ?? 'edit')) continue;
        if (!['light', 'standard', 'heavy'].every(tier => typeof tiers?.[tier] === 'string' && tiers[tier].trim())) continue;
        // Probe the selected executor: same-host aliases may use different programs or providers.
        const [platform] = discoverPlatforms({ agents: { [id]: agent } }, { ...(probe ? { probe } : {}), catalog: {}, includeAntigravity: false });
        if (!platform || platform.verdict === 'broken') continue;
        const tier = run?.tier || parseTierAgent(sourceAgentId(String(run?.agent || '')))?.tier || 'standard';
        const model = tiers[bumpTier(tier, 1)];
        return { reason: `cross-platform: ${current} -> ${id}`, tierBump: 1, platform: id, model };
      }
    } catch { /* Missing or invalid runtime state falls back to tier escalation. */ }
    return fallback;
  };
}
