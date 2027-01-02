// Shared launch/coord routing contract; project resolution stays in SchedulingSessionManager.
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isEasyCodeCommand, resolveExecutable } from './platform-probe.mjs';
import { runtimeValidationContext } from './acp-runtime-validation.mjs';

const home = () => process.env.HOME || os.homedir();
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const isAcp = agent => ['acp', 'console-acp', 'hub-acp'].includes(agent.use);
export const COORD_PREFIX = 'coord-acp-';
export const isCoordAgent = id => String(id).startsWith(COORD_PREFIX);
export const coordAgentId = id => isCoordAgent(id) ? id : `${COORD_PREFIX}${id}`;
export const sourceAgentId = id => isCoordAgent(id) ? id.slice(COORD_PREFIX.length) : id;

// A selected tier/session model must win over an older model in a native command.
// Preserve provider and other native settings byte-for-byte.
export function withoutModelArguments(command, use) {
  const result = [];
  for (let i = 0; i < command.length; i++) {
    const arg = command[i];
    if (i && (arg === '--model' || arg === '-m')) { i++; continue; }
    if (i && /^(?:--model|-m)=/.test(arg)) continue;
    if (i && use === 'codex') {
      if ((arg === '-c' || arg === '--config') && /^\s*model\s*=/.test(command[i + 1] || '')) { i++; continue; }
      if (/^(?:--config|-c)=\s*model\s*=/.test(arg)) continue;
    }
    result.push(arg);
  }
  return result;
}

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
    if (isEasyCodeCommand(agent.command)) {
      const settings = readJson(path.join(home(), '.easycode-user', 'settings.json'));
      return typeof settings?.preferredModel === 'string' ? settings.preferredModel : null;
    }
    const settings = readJson(path.join(home(), '.codebuddy', 'settings.json'));
    return typeof settings?.model === 'string' ? settings.model : null;
  }
  return null;
}

export function resolveSessionExecution(config, id, agent, { model = defaultModelOf(agent), tier = null } = {}) {
  if (!agent || (agent.access || 'edit') === 'read') throw new Error(`平台 ${id} 没有可写会话能力`);
  if (!['codex', 'claude', 'acp', 'console-acp', 'hub-acp'].includes(agent.use)) throw new Error(`平台 ${id} 缺少受控 ACP 接线`);
  if (agent.command && (!Array.isArray(agent.command) || !agent.command.every(arg => typeof arg === 'string' && arg.length))) throw new Error(`平台 ${id} 启动命令无效`);
  if (agent.command?.some(arg => /bypass|dontAsk|dangerously|skip-permissions|approval_policy|sandbox_mode/i.test(arg) || ['--full-auto', '--yolo', '--sandbox', '-s', '--ask-for-approval', '-a'].includes(arg))) throw new Error(`平台 ${id} 不允许绕过权限回调的启动参数`);
  let command = null;
  if (isAcp(agent)) {
    if (!Array.isArray(agent.command) || !agent.command.length || !agent.command.every(arg => typeof arg === 'string' && arg.length)) throw new Error(`平台 ${id} 缺少 ACP 启动命令`);
    if (agent.command.some(arg => /bypass|dontAsk|dangerously|skip-permissions/i.test(arg))) throw new Error(`平台 ${id} 不允许绕过权限回调的启动参数`);
    command = model ? withoutModelArguments(agent.command, agent.use) : [...agent.command];
  }
  return { platform: id, use: isAcp(agent) ? 'acp' : agent.use, model, tier,
    label: ({ codex: 'Codex', claude: 'Claude Code' })[agent.use] || agent.name || id, command,
    ...(['console-acp', 'hub-acp'].includes(agent.use) ? { runtimeValidation: runtimeValidationContext(config, id, model) } : {}),
    ...(!isAcp(agent) && (agent.use === 'claude' || agent.program || agent.command?.length) ? { program: agent.program || agent.command?.[0] || resolveExecutable(agent.use)?.path || agent.use, args: (model ? withoutModelArguments(agent.command || [], agent.use) : agent.command || []).slice(1) } : {}) };
}

// Pure rules transform, shared by background saves and the installation migration.
export function buildCoordExecutors(raw, settings, { coordPairs = [] } = {}) {
  const next = structuredClone(raw);
  for (const id of Object.keys(next.agents)) if (isCoordAgent(id)) delete next.agents[id];
  const pair = settings.roles?.coord;
  if (!pair?.primary || !pair?.fallback) throw new Error('调度主备平台尚未配置');
  for (const platform of new Set([pair, ...coordPairs].flatMap(item => [item.primary, item.fallback]).map(sourceAgentId))) {
    const ids = settings.enabled ? [platform, ...['light', 'standard', 'heavy'].map(tier => `${platform}-tier-${tier}`)] : [platform];
    for (const source of ids) {
      // Project aliases without configured tiers keep their registered exact model.
      const launchSource = next.agents[source] ? source : !settings.platforms?.[platform] ? platform : source;
      const agent = next.agents[launchSource];
      if (!agent) throw new Error(`调度平台 ${source} 未登记`);
      // Validate capability without probing or reading credentials in this pure transform.
      resolveSessionExecution({}, launchSource, agent);
      const model = defaultModelOf(agent);
      next.agents[coordAgentId(source)] = { name: `${agent.name || source}·受控调度`, worker: agent.worker,
        use: 'hub-acp', access: 'edit', command: ['hub-session', launchSource], ...(model ? { model } : {}) };
    }
  }
  const target = settings.enabled ? `${pair.primary}-tier-${settings.sessions.coord.tier}` : pair.primary;
  for (const rule of next.rules) if (rule.when?.types?.includes('scheduling.message')) rule.to = coordAgentId(target);
  return next;
}
