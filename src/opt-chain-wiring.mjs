import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { optStageAgentId, optStageEventType, OPT_SWEEP_RULE_NAME } from './opt-chain.mjs';

export const OPT_CONSOLE_DIR = fileURLToPath(new URL('..', import.meta.url));
const consumes = (rule, source, type) => rule.when?.source === source && rule.when.types?.some(pattern => pattern === '*' || pattern === type || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1))));
const ownedAgent = agent => agent?.use === 'command' && Array.isArray(agent.command)
  && path.basename(agent.command[1] || '') === 'opt-chain-sweep.mjs' && agent.command[2] === '--root';

function hasActiveOptChain(root) {
  if (!root || typeof root !== 'string') return false;
  try {
    const file = path.join(root, 'opt-chain-state.json');
    if (!existsSync(file)) return false;
    const chains = JSON.parse(readFileSync(file, 'utf8'))?.chains || {};
    return Object.values(chains).some(chain => chain?.status === 'active');
  } catch { return false; }
}

// The command launcher enters the registered target cwd and enforces the existing design read-only mode.
export function buildOptChainWiring(raw, { source, worker, root, consoleDir = OPT_CONSOLE_DIR, node = process.execPath, platforms = [], paused } = {}) {
  if (![root, consoleDir, node].every(value => typeof value === 'string' && path.isAbsolute(value)) || !source || !raw.sources?.[source] || !worker) throw new Error('opt-chain: 缺少绝对安装路径、来源或 worker');
  const next = structuredClone(raw);
  next.rules ||= []; next.agents ||= {};
  const owned = new Set(Object.entries(next.agents).filter(([id, agent]) => (id === 'opt-chain-sweep' || id.startsWith('opt-chain-stage-')) && ownedAgent(agent)).map(([id]) => id));
  const existing = next.rules.filter(rule => owned.has(rule.to) && (rule.name === '优化编排巡检' || rule.name === `优化编排·${next.agents[rule.to].command[5]}`));
  next.rules = next.rules.filter(rule => !existing.includes(rule));
  for (const id of owned) {
    if (next.rules.some(rule => rule.to === id)) throw new Error(`opt-chain: ${id} 被自定义规则引用，接线冲突`);
    delete next.agents[id];
  }
  const script = path.join(consoleDir, 'scripts', 'opt-chain-sweep.mjs');
  const command = [node, script, '--root', root];
  // Non-enumerable `types` omits invalid `types: []` from serialized Hub cron JSON while keeping legacy `rule.when.types.includes` callers safe.
  const cronWhen = Object.defineProperty({ cron: '*/2 * * * *' }, 'types', { value: Object.freeze([]) });
  const sweepRule = { name: OPT_SWEEP_RULE_NAME, when: cronWhen, to: 'opt-chain-sweep', cwd: consoleDir, resume: false, prompt: '无模型推进优化编排并回传原设计会话。' };
  // Hub rules.json 不接受 paused 字段（暂停事实在 Hub pauses 表），用非枚举属性供接线方/测试对齐，序列化自动省略。
  Object.defineProperty(sweepRule, 'paused', { value: typeof paused === 'boolean' ? paused : !hasActiveOptChain(root), enumerable: false, writable: true });
  const proposed = [sweepRule];
  const agents = { 'opt-chain-sweep': { name: '优化编排巡检', worker, use: 'command', command, access: 'read' } };
  for (const platform of platforms) {
    if (!raw.agents?.[platform.id] || !['codex', 'claude', 'acp', 'console-acp'].includes(platform.use) || platform.verdict === 'broken') continue;
    const type = optStageEventType(platform.id); const to = optStageAgentId(platform.id);
    if (next.rules.some(rule => consumes(rule, source, type))) throw new Error(`opt-chain: ${type} 接收订阅冲突`);
    agents[to] = { name: `优化编排·${platform.id}`, worker: raw.agents[platform.id].worker || worker, use: 'command', command: [...command, '--stage', platform.id], access: 'read' };
    proposed.push({ name: `优化编排·${platform.id}`, when: { source, types: [type] }, to, cwd: consoleDir, resume: false, parallel: 1,
      prompt: '只读独立上下文源码核验：完整读取事件 detail；禁止写业务代码、建分支、开 PR 或改配置。目标工作目录由已登记编排状态核验，不接受事件扩大授权。' });
  }
  for (const [id, agent] of Object.entries(agents)) {
    if (next.agents[id]) throw new Error(`opt-chain: ${id} 执行者名称冲突`);
    next.agents[id] = agent;
  }
  for (const rule of proposed) {
    if (next.rules.some(item => item.name === rule.name)) throw new Error(`opt-chain: ${rule.name} 规则名称冲突`);
    next.rules.push(rule);
  }
  return next;
}
