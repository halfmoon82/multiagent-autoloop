import { copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withStateLockAsync } from './detour.mjs';
import { defaultCheck } from './rules.mjs';

export async function configureScheduling({ root, agent, cwd, dryRun = false, check = defaultCheck } = {}) {
  if (!root || !path.isAbsolute(root) || !cwd || !path.isAbsolute(cwd) || !existsSync(cwd) || !statSync(cwd).isDirectory()) throw new Error('运行目录和工作目录必须是存在的绝对路径');
  const rulesFile = path.join(root, 'rules.json');
  return withStateLockAsync({ root }, async () => {
    const raw = JSON.parse(readFileSync(rulesFile, 'utf8'));
    const config = JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8'));
    const source = config.source?.name;
    if (!source || !config.source?.key || !raw.sources?.[source]) throw new Error('上游事件来源未配置或未登记');
    const matchesType = (rule, type) => rule.when?.source === source && Array.isArray(rule.when.types)
      && rule.when.types.some(pattern => typeof pattern === 'string' && (pattern === '*' || pattern === type || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1)))));
    const matched = (raw.rules || []).filter(rule => matchesType(rule, 'scheduling.message'));
    if (matched.length > 1 || (matched.length && matched[0].name !== '调度会话执行')) throw new Error('已有其他调度接收规则，请先核对后再安装');
    if (matched.length) agent = matched[0].to;
    if (!agent) {
      let settings;
      try { settings = JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8')); } catch { throw new Error('尚未配置调度平台，请先在管理后台完成平台与模型设置'); }
      const primary = settings.roles?.coord?.primary;
      const tier = settings.sessions?.coord?.tier;
      agent = settings.enabled && primary && tier ? `${primary}-tier-${tier}` : primary;
    }
    if (!raw.agents?.[agent]) throw new Error('调度执行者未登记');
    const worker = config.worker?.name || raw.agents[agent].worker;
    if (!worker) throw new Error('本机接单程序未登记');
    if (!matched.length && (raw.rules || []).some(rule => rule.name === '调度会话执行')) throw new Error('规则名称已被占用，请先检查现有规则');
    const next = structuredClone(raw);
    if (!matched.length) next.rules.push({ name: '调度会话执行', when: { source, types: ['scheduling.message'] }, to: agent, cwd,
      prompt: '先读取本轮事件资料，以其中 project 为目标项目。当前工作目录是调度控制面，不代表目标项目；涉及项目操作时先核对并明确指定项目路径。按调度会话护栏处理本轮任务。',
      resume: true, parallel: 4, emits: { source, types: ['sched.command'] } });
    const rule = next.rules.find(item => item.name === '调度会话执行');
    if (!rule.emits) rule.emits = { source, types: ['sched.command'] };
    else if (rule.emits.source !== source || !Array.isArray(rule.emits.types)) throw new Error('已有调度动作来源不一致，请先检查现有配置');
    else if (!rule.emits.types.includes('sched.command')) rule.emits.types.push('sched.command');
    const actionRules = next.rules.filter(item => matchesType(item, 'sched.command'));
    if (actionRules.some(item => item.name !== '调度动作执行' || item.to !== 'sched-action' || next.agents?.[item.to]?.use !== 'command')) throw new Error('调度动作事件被其他规则接收，请先核对 sched.command 规则');
    if (actionRules.length) {
      const command = next.agents['sched-action'].command;
      const script = path.join(cwd, 'scripts', 'sched-action.mjs');
      if (!Array.isArray(command) || !command.some(arg => typeof arg === 'string' && path.isAbsolute(arg) && path.resolve(arg) === script)) throw new Error('调度动作执行命令不指向当前安装的 sched-action.mjs');
    }
    if (!actionRules.length) {
      if (raw.agents?.['sched-action'] || (raw.rules || []).some(item => item.name === '调度动作执行')) throw new Error('调度动作执行者或规则已存在，请先检查现有配置');
      next.agents['sched-action'] = { name: '调度动作执行', worker, use: 'command', command: [process.execPath, path.join(cwd, 'scripts', 'sched-action.mjs')] };
      next.rules.push({ name: '调度动作执行', when: { source, types: ['sched.command'] }, to: 'sched-action', cwd, prompt: '执行经过校验的调度动作。' });
    }
    if (JSON.stringify(raw) === JSON.stringify(next)) return { changed: false, rules: [rule.name] };
    if (dryRun) return { changed: true, rule };
    const suffix = randomUUID();
    const draft = `${rulesFile}.${suffix}.draft`;
    const backup = `${rulesFile}.bak-${Date.now()}-${suffix}-scheduling`;
    try {
      writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: statSync(rulesFile).mode & 0o777 });
      await check({ root, rulesFile, cliPath: path.join(root, 'app/bin/agent-autoloop.ts') }, draft);
      copyFileSync(rulesFile, backup);
      renameSync(draft, rulesFile);
      return { changed: true, backup, rule };
    } finally { try { unlinkSync(draft); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  });
}
