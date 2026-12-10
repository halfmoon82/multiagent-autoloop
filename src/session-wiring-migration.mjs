// Offline, recoverable installation transaction. Never interprets absence of browser access as lack of permission.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { withStateLockAsync, readDetours } from './detour.mjs';
import { defaultCheck } from './rules.mjs';
import { buildRules, discoverPlatforms } from './platform-models.mjs';
import { installNativeBillingLauncher, planNativeBillingLaunchers } from './native-billing-launcher.mjs';
import { buildOptChainWiring } from './opt-chain-wiring.mjs';
import { coordAgentId, sourceAgentId } from './session-execution.mjs';
import { discoverGitProjects, resolveProjectWorkspace } from './projects.mjs';
import { dagEventType } from './dag-runtime.mjs';
import { localConsoleUrl, workerPluginSource } from './console-acp-worker.mjs';
import { hubWorkerPluginSource } from './console-acp-plugin.mjs';
import { DEFAULT_PROJECTS_ROOT } from './project-create.mjs';

const JOURNAL = '.session-wiring-transaction.json';
const MARKER = '.session-wiring-maintenance';
const json = value => JSON.stringify(value, null, 2) + '\n';
const hash = value => createHash('sha256').update(value).digest('hex');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const consumes = (rule, source, type) => rule.when?.source === source && rule.when.types?.some(pattern => pattern === '*' || pattern === type || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1))));

export function planSessionWiring({ root, consoleDir, consoleUrl = 'http://127.0.0.1:50761', raw = read(path.join(root, 'rules.json')), config = read(path.join(root, 'config.json')), settings = null, projects, optPlatforms, env = process.env } = {}) {
  if (!path.isAbsolute(root || '') || !path.isAbsolute(consoleDir || '') || !['console-acp-worker.mjs', 'hub-acp-worker.mjs'].every(file => existsSync(path.join(consoleDir, 'scripts', file)))) throw new Error('root and consoleDir must identify an installed console');
  const source = config.source?.name;
  if (!source || !config.source?.key || !raw.sources?.[source] || !config.worker?.name) throw new Error('事件来源或 worker 未登记');
  const active = readDetours({ root }).find(item => item.status === 'detoured');
  if (active) throw new Error(`有进行中的频限绕行（${active.id}）；保持现有接线，恢复后再迁移`);
  const settingsFile = path.join(root, 'platform-models.json');
  const missingSettings = !existsSync(settingsFile);
  if (!settings) {
    if (!missingSettings) settings = read(settingsFile);
    else {
      const policyFile = path.join(root, 'detour-policy.json');
      const defaults = existsSync(policyFile) ? read(policyFile).defaults : null;
      const writable = Object.entries(raw.agents || {}).filter(([id, a]) => !id.startsWith('coord-acp-') && !/-tier-(light|standard|heavy)$/.test(id)
        && ['codex', 'claude', 'acp', 'console-acp'].includes(a.use) && a.access !== 'read');
      const roles = defaults && ['dev', 'review', 'coord'].every(role => defaults[role]?.primary && defaults[role]?.fallback)
        ? Object.fromEntries(Object.entries(defaults).filter(([role]) => ['dev', 'review', 'coord'].includes(role)).map(([role, pair]) => [role, Object.fromEntries(Object.entries(pair).map(([key, id]) => [key, sourceAgentId(id)]))]))
        : writable.length === 1 ? Object.fromEntries(['dev', 'review', 'coord'].map(role => [role, { primary: writable[0][0], fallback: writable[0][0] }])) : null;
      if (!roles) throw new Error('缺少平台角色配置：先在平台与模型保存主备分配；单平台可保留同一主备且不绕行');
      settings = { enabled: false, platforms: {}, roles, sessions: { coord: { tier: 'standard' }, normal: { platform: roles.coord.primary, tier: 'standard' }, design: { platform: roles.coord.primary, tier: 'standard' } } };
    }
  }
  const nextConfig = structuredClone(config);
  if (nextConfig.worker.capacity === undefined) nextConfig.worker.capacity = 4;
  if (!Number.isSafeInteger(nextConfig.worker.capacity) || nextConfig.worker.capacity < 1) throw new Error('worker.capacity must be a positive integer; refusing to replace explicit invalid value');
  const environmentRoots = (env.AUTOLOOP_PROJECT_ROOTS || '').split(/[,:]/).map(value => value.trim()).filter(Boolean);
  const known = [...new Set((projects || discoverGitProjects({ roots: [...(config.projectRoots || []), config.projectsRoot || DEFAULT_PROJECTS_ROOT, ...environmentRoots], rules: raw.rules, exclude: [root] }).map(p => p.path)).map(resolveProjectWorkspace))];
  const next = structuredClone(raw);
  next.rules ||= [];
  const install = (name, type, to, cwd, extra = {}) => {
    const receivers = next.rules.filter(rule => consumes(rule, source, type));
    if (receivers.length > 1 || (receivers.length && (receivers[0].when.types.length !== 1 || receivers[0].when.types[0] !== type))) throw new Error(`${type} 接收者/订阅冲突，拒绝覆盖自定义规则`);
    if (!receivers.length && next.rules.some(r => r.name === name)) throw new Error(`${name} 规则名称冲突`);
    if (receivers.length) {
      const rule = receivers[0];
      if (extra.emits) {
        if (rule.emits && (rule.emits.source !== source || !Array.isArray(rule.emits.types))) throw new Error(`${type} 回执出口来源冲突`);
        rule.emits = { source, types: [...new Set([...(rule.emits?.types || []), ...extra.emits.types])] };
      }
      return rule;
    }
    const rule = { name, when: { source, types: [type] }, to, cwd, prompt: '完整读取事件 detail 中的任务与目标工作区；遵循控制台权限卡，不请求重新派发，不绕过许可。', parallel: 4, ...extra };
    next.rules.push(rule); return rule;
  };
  const coord = settings.roles?.coord?.primary;
  if (!coord) throw new Error('请先保存平台与模型的主备角色分配');
  const coordRule = install('调度会话执行', 'scheduling.message', sourceAgentId(coord), consoleDir, { resume: true, emits: { source, types: ['sched.command'] } });
  // The upstream worker enters rule.cwd before the bridge can resolve the event's project.
  if (coordRule.name === '调度会话执行') coordRule.cwd = consoleDir;
  const actionScript = path.join(consoleDir, 'scripts/sched-action.mjs');
  const actions = next.rules.filter(rule => consumes(rule, source, 'sched.command'));
  if (actions.length) {
    const rule = actions[0]; const agent = next.agents[rule.to]; const command = agent?.command;
    if (actions.length !== 1 || rule.name !== '调度动作执行' || rule.to !== 'sched-action' || agent?.use !== 'command'
      || !Array.isArray(command) || command.length !== 2 || !path.isAbsolute(command[1])
      || path.basename(command[1]) !== 'sched-action.mjs' || path.basename(path.dirname(command[1])) !== 'scripts'
      || !/^node(?:\.exe)?$/.test(path.basename(command[0]))) throw new Error('sched.command 接收者或安装路径冲突');
    agent.command = [process.execPath, actionScript]; rule.cwd = consoleDir;
  }
  if (!actions.length) {
    if (next.agents['sched-action']) throw new Error('sched-action 执行者名称冲突');
    next.agents['sched-action'] = { name: '调度动作执行', worker: config.worker.name, use: 'command', command: [process.execPath, actionScript] };
    install('调度动作执行', 'sched.command', 'sched-action', consoleDir);
  }
  const eventProjects = new Map();
  for (const project of known) for (const role of ['dev', 'review']) {
    const type = dagEventType(project, role);
    if (eventProjects.has(type) && eventProjects.get(type) !== project) throw new Error(`${type} 同名项目事件冲突`);
    eventProjects.set(type, project);
    const agent = settings.roles?.[role]?.primary;
    if (!next.agents[sourceAgentId(agent)]) throw new Error(`${role} 角色平台未登记`);
    const rule = install(`DAG·${path.basename(project)}·${role}`, type, sourceAgentId(agent), project);
    if (rule.emits && (rule.emits.source !== source || !Array.isArray(rule.emits.types))) throw new Error(`${type} 回执出口来源冲突`);
    rule.emits = { source, types: [...new Set([...(rule.emits?.types || []), 'dag.node.advance'])] };
  }
  const policyFile = path.join(root, 'detour-policy.json');
  const policy = existsSync(policyFile) ? read(policyFile) : {};
  const projectCoordPairs = Object.values(policy.projects || {}).flatMap(section => section.coord ? [section.coord] : []);
  const platforms = discoverPlatforms(next, { catalog: {}, probe: () => ({}), includeAntigravity: false, env,
    preferred: [...Object.values(settings.roles).flatMap(pair => [pair.primary, pair.fallback]), ...Object.keys(settings.platforms || {})] });
  const rules = buildOptChainWiring(buildRules(next, settings, { dagProjects: known, coordPairs: projectCoordPairs, roleOverrides: policy.projects }), {
    root, consoleDir, source, worker: config.worker.name,
    platforms: optPlatforms || platforms,
  });
  const billing = planNativeBillingLaunchers(root, rules, platforms, settings.billingByPlatform, { env });
  for (const baseType of eventProjects.keys()) {
    const role = baseType.endsWith('.review') ? 'review' : 'dev';
    const types = [baseType, ...(settings.enabled ? (role === 'review' ? ['standard', 'heavy'] : ['light', 'standard', 'heavy']).map(tier => dagEventType(eventProjects.get(baseType), `${role}.${tier}`)) : [])];
    for (const type of types) if (rules.rules.filter(rule => consumes(rule, source, type)).length !== 1) throw new Error(`${type} 必须恰好有一个接收者`);
  }
  const controlled = pair => Object.fromEntries(Object.entries(pair).map(([key, id]) => {
    const source = sourceAgentId(id); const bridge = coordAgentId(source);
    return [key, rules.agents[bridge] ? bridge : source];
  }));
  const nextPolicy = { ...policy, defaults: { ...policy.defaults, ...Object.fromEntries(Object.entries(settings.roles).map(([role, pair]) => [role, controlled(pair)])) },
    ...(policy.projects ? { projects: Object.fromEntries(Object.entries(policy.projects).map(([id, section]) => [id, Object.fromEntries(Object.entries(section).map(([role, pair]) => [role, controlled(pair)]))])) } : {}) };
  const files = { 'rules.json': json(rules), 'config.json': json(nextConfig), 'detour-policy.json': json(nextPolicy),
    'plugins/console-acp/agent.ts': workerPluginSource({ node: process.execPath, script: path.join(consoleDir, 'scripts/console-acp-worker.mjs'), consoleUrl }),
    'plugins/hub-acp/agent.ts': hubWorkerPluginSource({ node: process.execPath, script: path.join(consoleDir, 'scripts/hub-acp-worker.mjs'), root }) };
  if (missingSettings) files['platform-models.json'] = json(settings);
  return { config: nextConfig, rules, projects: known, files, ...billing };
}

const portOpen = url => new Promise((resolve, reject) => {
  const target = new URL(url);
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname)) return reject(new Error('maintenance requires a local Hub'));
  const socket = net.connect({ host: target.hostname.replace(/[\[\]]/g, ''), port: Number(target.port || (target.protocol === 'https:' ? 443 : 80)) });
  socket.setTimeout(1500);
  socket.once('connect', () => { socket.destroy(); resolve(true); });
  socket.once('timeout', () => { socket.destroy(); reject(new Error('cannot verify service offline')); });
  socket.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
});
export async function assertRuntimeOffline({ root, config, consoleUrl = 'http://127.0.0.1:50761' }) {
  for (const url of [config.url, localConsoleUrl(consoleUrl)]) if (await portOpen(url)) throw new Error('live service: stop Hub/worker and console before maintenance');
  const pidFile = path.join(root, 'up.pid');
  if (existsSync(pidFile)) {
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('invalid up.pid; inspect runtime before maintenance');
    try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return; throw error; }
    throw new Error('live service: runtime up.pid is still alive');
  }
}
function atomic(file, bytes, mode) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const draft = `${file}.${randomUUID()}.tmp`;
  try { writeFileSync(draft, bytes, { mode }); chmodSync(draft, mode); renameSync(draft, file); }
  finally { if (existsSync(draft)) unlinkSync(draft); }
}
function rollback(root, transaction) {
  for (const entry of transaction.entries) {
    const file = path.join(root, entry.name);
    if (!['rules.json', 'config.json', 'detour-policy.json', 'plugins/console-acp/agent.ts', 'plugins/hub-acp/agent.ts', 'platform-models.json'].includes(entry.name)) throw new Error('invalid migration journal path');
    const current = existsSync(file) ? hash(readFileSync(file)) : null;
    if (current !== entry.beforeHash && current !== entry.afterHash) throw new Error(`recovery conflict: ${entry.name}; preserve journal and inspect`);
  }
  for (const entry of transaction.entries) {
    const file = path.join(root, entry.name);
    if (entry.before === null) { if (existsSync(file)) unlinkSync(file); }
    else atomic(file, Buffer.from(entry.before, 'base64'), entry.mode);
  }
  unlinkSync(path.join(root, JOURNAL));
}
export async function migrateSessionWiring(options = {}) {
  const { root, dryRun = false, maintenance = false, recover = false, check = defaultCheck, assertOffline = assertRuntimeOffline, afterWrite = () => {} } = options;
  if (!path.isAbsolute(root || '')) throw new Error('absolute root required');
  const journal = path.join(root, JOURNAL);
  if (dryRun) {
    if (existsSync(journal)) return { changed: false, recoveryRequired: true };
    const plan = planSessionWiring(options);
    const changed = plan.billingLaunchers.install.length > 0 || Object.entries(plan.files).some(([name, bytes]) => !existsSync(path.join(root, name)) || readFileSync(path.join(root, name), 'utf8') !== bytes);
    return { changed, projects: plan.projects, capacity: plan.config.worker.capacity, billingLaunchers: plan.billingLaunchers };
  }
  if (!maintenance) throw new Error('--maintenance required: stop console, Hub and worker first');
  return withStateLockAsync({ root }, async () => {
    const config = read(path.join(root, 'config.json'));
    await assertOffline({ root, config, consoleUrl: options.consoleUrl });
    const marker = path.join(root, MARKER);
    if (existsSync(journal)) {
      if (!recover) throw new Error('unfinished transaction; run --maintenance --recover');
      rollback(root, read(journal));
      if (existsSync(marker)) unlinkSync(marker);
      return { recovered: true, changed: false };
    }
    if (recover) {
      if (existsSync(marker)) { unlinkSync(marker); return { recovered: true, changed: false }; }
      throw new Error('no transaction to recover');
    }
    const plan = planSessionWiring(options);
    const entries = Object.entries(plan.files).flatMap(([name, bytes]) => {
      const file = path.join(root, name);
      const before = existsSync(file) ? readFileSync(file) : null;
      if (before?.equals(Buffer.from(bytes))) return [];
      return [{ name, before: before?.toString('base64') ?? null, beforeHash: before ? hash(before) : null, after: Buffer.from(bytes).toString('base64'), afterHash: hash(bytes), mode: before ? statSync(file).mode & 0o777 : 0o600 }];
    });
    const { billingLaunchers } = plan;
    if (!entries.length && !billingLaunchers.install.length) return { changed: false, billingLaunchers };
    atomic(marker, 'Session wiring maintenance; do not start services until transaction is recovered.\n', 0o600);
    const draft = path.join(root, `.wiring-check-${randomUUID()}.json`);
    try {
      // These immutable files can be reused after rollback. Publish them before any rule can reference them.
      for (const launcher of plan.launchers.values()) installNativeBillingLauncher(launcher);
      atomic(draft, plan.files['rules.json'], 0o600);
      await check({ root, rulesFile: path.join(root, 'rules.json'), cliPath: path.join(root, 'app/bin/agent-autoloop.ts') }, draft);
      if (entries.length) {
        const transaction = { schema: 1, entries };
        atomic(journal, json(transaction), 0o600);
        try {
          for (const entry of entries) { atomic(path.join(root, entry.name), Buffer.from(entry.after, 'base64'), entry.mode); await afterWrite(entry.name); }
        } catch (error) { rollback(root, transaction); throw error; }
        // Retain a private rollback snapshot; never print its contents (config may contain secrets).
        renameSync(journal, path.join(root, `.session-wiring-backup-${randomUUID()}.json`));
      }
      return { changed: true, projects: plan.projects, capacity: plan.config.worker.capacity, restartRequired: true, billingLaunchers };
    } finally {
      if (existsSync(draft)) unlinkSync(draft);
      if (!existsSync(journal) && existsSync(marker)) unlinkSync(marker);
    }
  });
}
