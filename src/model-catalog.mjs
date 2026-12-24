import { fileURLToPath } from 'node:url';
import { probeAcpMetadata, probeClaudeModels } from './acp-probe.mjs';

const cache = new Map();
const adapter = fileURLToPath(new URL('../node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js', import.meta.url));
const keyOf = agent => JSON.stringify([agent.use, agent.program, agent.command, process.env.PATH, process.env.HOME]);
const text = value => typeof value === 'string' ? value.slice(0, 500) : '';

export function metadataModels(session) {
  const models = new Map();
  for (const item of session?.models?.availableModels || []) {
    if (typeof item.modelId !== 'string') continue;
    models.set(item.modelId, { id: item.modelId, label: text(item.name) || item.modelId,
      description: text(item.description), credits: text(item._meta?.credits), support: 'reported' });
  }
  for (const config of session?.configOptions || []) {
    if (config.category !== 'model') continue;
    for (const item of config.options || []) {
      if (typeof item.value !== 'string' || models.has(item.value)) continue;
      models.set(item.value, { id: item.value, label: text(item.name) || item.value,
        description: text(item.description), credits: '', support: 'reported' });
    }
  }
  // Prefer the named alias label over the SDK's generic default row for a shared exact ID.
  const sdkModels = [...(session?.sdkModels || [])].sort((a, b) => Number(a.value === 'default') - Number(b.value === 'default'));
  for (const item of sdkModels) {
    if (typeof item.value !== 'string') continue;
    const alias = models.get(item.value);
    const row = { id: item.value, label: alias?.label || text(item.displayName) || item.value,
      description: text(item.description), credits: '', support: 'reported' };
    if (!alias) models.set(row.id, row);
    if (typeof item.resolvedModel === 'string' && item.resolvedModel && !models.has(item.resolvedModel)) {
      models.set(item.resolvedModel, { ...row, id: item.resolvedModel });
    }
  }
  return [...models.values()];
}

export const cachedModelCatalog = agent => cache.get(keyOf(agent))?.models || null;

export async function discoverModelCatalog(agent, { probe = probeAcpMetadata, probeClaude = probeClaudeModels } = {}) {
  if (!['claude', 'acp', 'console-acp'].includes(agent.use)) return null;
  const key = keyOf(agent);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < (hit.models?.length ? 600_000 : 30_000)) return hit.pending;
  const entry = { at: Date.now(), models: null };
  entry.pending = (async () => {
    const command = agent.use !== 'claude' ? agent.command : [process.execPath, adapter];
    const executable = agent.program || agent.command?.[0] || 'claude';
    const [metadata, sdk] = await Promise.all([
      probe(command, agent.use === 'claude' ? { claudeExecutable: executable } : {}),
      agent.use === 'claude' ? probeClaude(executable) : null,
    ]);
    const models = metadataModels({ ...metadata.session, sdkModels: sdk?.session?.sdkModels });
    entry.models = models.length ? models : null;
    return entry.models;
  })().catch(() => null);
  cache.set(key, entry);
  if (cache.size > 64) cache.delete(cache.keys().next().value);
  return entry.pending;
}

export function antigravityModelConfig(model) {
  const match = /^(.*)-(xhigh|high|medium|low)$/.exec(String(model || ''));
  return match ? { model: match[1], thoughtLevel: match[2] } : { model, thoughtLevel: null }
}
