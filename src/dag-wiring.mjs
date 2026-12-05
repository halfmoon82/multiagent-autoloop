import { readFileSync } from 'node:fs';
import { dagEventType } from './dag-runtime.mjs';

export function assertDagConsumers({ rulesFile, source, project, tiers = false }) {
  const raw = JSON.parse(readFileSync(rulesFile, 'utf8'));
  if (!source) throw new Error('DAG 事件来源未登记；执行接线迁移');
  for (const role of ['dev', 'review']) {
    const suffixes = ['', ...(tiers ? (role === 'review' ? ['.standard', '.heavy'] : ['.light', '.standard', '.heavy']) : [])];
    for (const suffix of suffixes) {
      const type = dagEventType(project, role + suffix);
      const rules = raw.rules.filter(rule => rule.when?.source === source && rule.when.types?.some(pattern => pattern === type || pattern === '*' || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1)))));
      if (rules.length !== 1) throw new Error(`${type} 接收者 ${rules.length} 个（必须为 1）；先执行 migrate-session-wiring.mjs 预览并修复接线，不要重复创建 DAG`);
      const agent = raw.agents[rules[0].to];
      if (!agent || (role === 'dev' && (agent.access || 'edit') === 'read')) throw new Error(`${type} 执行者未登记或开发执行者只读；先修复接线`);
      if (!rules[0].emits?.types?.includes('dag.node.advance') || rules[0].emits.source !== source) throw new Error(`${type} 缺少 dag.node.advance 回执出口；先修复接线`);
    }
  }
}
