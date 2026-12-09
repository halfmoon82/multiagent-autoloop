import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { seg } from './dag-slots.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';

const hash = (value, length) => createHash('sha1').update(value).digest('hex').slice(0, length);

export function dagEventType(project, role) {
  let slug = seg(path.basename(String(project)));
  const room = 64 - `dag..${role}`.length;
  if (slug.length > room) slug = `${slug.slice(0, room - 9)}-${hash(slug, 8)}`;
  return `dag.${slug}.${role}`;
}

export const dagPlatformEventType = (project, role, tier, platform) =>
  dagEventType(project, `${role}${tier ? `.${tier}` : ''}.via-${hash(platform, 16)}`);
export const dagPlatformRuleName = type => `DAG·换打法·${type}`;
export const isDagPlatformRule = rule => rule.when?.types?.length === 1
  && /\.via-[a-f0-9]{16}$/.test(rule.when.types[0])
  && rule.name === dagPlatformRuleName(rule.when.types[0]);
export const consumes = (rule, source, type) => (!source || rule?.when?.source === source) && Array.isArray(rule?.when?.types)
  && rule.when.types.some(pattern => pattern === type || pattern === '*' || (typeof pattern === 'string' && pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1))));

export function readDagRules(config) {
  try {
    const raw = JSON.parse(readFileSync(config?.rulesFile || path.join(config.root, 'rules.json'), 'utf8'));
    return Array.isArray(raw?.rules) ? raw : null;
  }
  catch { return null; }
}

export const dagSource = (config, raw) => config?.sourceName || raw?.rules?.find(rule => Array.isArray(rule?.when?.types) && rule.when.types.includes('scheduling.message'))?.when.source
  || (Object.keys(raw?.sources || {}).length === 1 ? Object.keys(raw.sources)[0] : null);

export function dagRoute(raw, source, type) {
  const rules = raw?.rules?.filter(rule => consumes(rule, source, type));
  return rules?.length === 1 ? rules[0] : null;
}

export function dagAgentHost(raw, id) {
  const seen = new Set();
  let source = sourceAgentId(id);
  let agent = raw.agents?.[source];
  while (['hub-session', 'console-session'].includes(agent?.command?.[0])) {
    if (seen.has(source)) return null;
    seen.add(source);
    source = agent.command[1];
    agent = raw.agents[source];
  }
  agent ||= raw.agents?.[String(source).replace(/-tier-(light|standard|heavy)$/, '')];
  return !agent ? null : ['acp', 'console-acp', 'hub-acp'].includes(agent.use) ? `acp:${agent.command?.[0]}` : agent.use;
}

export const isDagHostDetoured = (raw, detours, host) => detours.some(detour =>
  detour.status === 'detoured' && dagAgentHost(raw, detour.blockedAgent) === host);

export function dagRouteTarget(raw, rule) {
  const agent = raw?.agents?.[rule?.to];
  if (!agent) return null;
  const sourceId = ['hub-session', 'console-session'].includes(agent.command?.[0]) ? agent.command[1] : rule.to;
  const launch = raw.agents[sourceId];
  if (!launch) return null;
  return { platform: sourceId.replace(/-tier-(light|standard|heavy)$/, ''), agent: rule.to,
    model: (launch !== agent && agent.model) || defaultModelOf(launch) };
}

export function dagPlatformRoute(raw, source, { project, role, tier, platform }) {
  if (!source || !project || !platform) return null;
  const type = dagPlatformEventType(project, role, tier, platform);
  const rule = dagRoute(raw, source, type);
  const agent = raw?.agents?.[rule?.to];
  const expected = tier ? `${platform}-tier-${tier}` : platform;
  const [bridge, launchSource] = Array.isArray(agent?.command) ? agent.command : [];
  const launch = raw?.agents?.[launchSource];
  if (!rule || rule.when.types.length !== 1 || rule.when.types[0] !== type
    || rule.emits?.source !== source || !rule.emits?.types?.includes('dag.node.advance')
    || agent?.access !== 'edit' || !agent.worker || agent.command?.length !== 2 || launchSource !== expected
    || !((agent.use === 'hub-acp' && bridge === 'hub-session') || (agent.use === 'console-acp' && bridge === 'console-session'))
    || !launch || launch.access === 'read') return null;
  return { type, target: dagRouteTarget(raw, rule) };
}
