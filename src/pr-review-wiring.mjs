import path from 'node:path';

const REVIEW = 'PR独立审阅';
const REWORK = 'PR返工';
const SWEEP = 'PR审阅链巡检';
const types = ['chain.pr.review', 'chain.pr.rework'];
const matches = (pattern, type) => pattern === '*' || pattern === type || (pattern.endsWith('.*') && type.startsWith(pattern.slice(0, -1)));

export function buildPrReviewWiring(raw, { source, worker, agent, project, consoleDir, root, node, repo = 'halfmoon82/multiagent-autoloop' }) {
  if (![project, consoleDir, root, node].every(value => typeof value === 'string' && path.isAbsolute(value))) throw new Error('路径必须是绝对路径');
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repo)) throw new Error('仓库格式错误');
  if (!raw.sources?.[source] || !raw.agents?.[agent] || raw.agents[agent].worker !== worker || raw.agents[agent].access === 'read') throw new Error('来源或可写执行者未登记');
  if (!['codex', 'claude'].includes(raw.agents[agent].use)) throw new Error('审阅执行者必须是 Hub 原生 Codex 或 Claude');
  const next = structuredClone(raw);
  next.rules ||= [];
  const sweepAgent = { name: 'PR审阅链巡检', worker, use: 'command', command: ['/usr/bin/env', `AGENT_AUTOLOOP_HOME=${root}`, `PR_REVIEW_CHAIN_REPOS=${repo}`, node, path.join(consoleDir, 'scripts/pr-review-sweep.mjs'), '--json'] };
  const reviewAgent = { ...raw.agents[agent], name: 'PR审阅链执行者', access: 'full' };
  const reviewPrompt = `你是独立 PR 审阅者。只处理 ${repo} 的事件，从资料文件读取 PR 号、headSha 和作者会话；仓库不匹配或信息不完整输出 BLOCKED: 原因并停止。先用 scripts/review-claim.mjs claim 占位，holder 使用本次 Hub run 唯一标识；退出码 3 立即停止，不得释放他人的占位。查询 GitHub 当前 head：普通事件的 headSha 必须匹配；复审事件 headSha 为 rework- 开头的标识时，以查到的当前 head 作为审阅提交。所有命令 cwd 与临时文件在 ${project} 内，在 .worktrees/ 建 detached worktree 审阅精确 head，不使用共享工作区。遵循 AGENTS.md 和 docs/review-severity.md，检查改动、调用方、台账豁免与 CI。P0-P2 需具体可达证据；发现问题先写 PR 评论，再运行 \`node scripts/review-claim.mjs release --pr <PR号> --holder <本次holder> --repo ${repo}\` 释放本轮占位，释放成功后才以 VERDICT: CHANGES 开头结束；返工后的新 run 使用自己的唯一 holder 重新 claim，不复用前轮 holder。无 P0-P2 且验证通过时，只用 scripts/review-claim.mjs merge 按审过的 head 合并，成功后以 MERGED: #PR号 开头；未通过或无法验证以 BLOCKED: 原因开头，若本轮已成功 claim 且终止审阅，结束前也必须用上述命令释放本轮占位。释放失败以 BLOCKED: 原因开头，说明未完成占位交接；未成功 claim 时不得释放。等待 CI 且仍会在本轮继续审阅时保留并续期本轮占位。禁止部署、发布、强推或删除远端分支。`;
  const reworkPrompt = `只处理 ${repo} 的 PR 返工事件，读取 PR 号和审阅评论。按 AGENTS.md 在 .worktrees/ 对 PR 最新提交创建 detached worktree，核实并修复 P0-P2，运行适用测试，提交后用 git push origin HEAD:<原分支> 更新原 PR；若非快进则停止，不强推、不删除远端分支。成功以 REWORK-DONE: PR号 开头，不能完成以 REWORK-BLOCKED: 原因开头；不派审阅、不部署、不发布。所有命令 cwd 与临时文件在 ${project} 内。`;
  const proposed = [
    { name: REVIEW, when: { source, types: [types[0]] }, to: 'pr-review-executor', cwd: project, prompt: reviewPrompt, parallel: 4 },
    { name: REWORK, when: { source, types: [types[1]] }, to: 'pr-review-executor', cwd: project, prompt: reworkPrompt, parallel: 4 },
    { name: SWEEP, when: { cron: '*/5 * * * *' }, to: 'pr-review-sweep', cwd: project, prompt: '巡检 PR 审阅事件并回传结果。' },
  ];
  for (const rule of next.rules) {
    if (proposed.some(candidate => candidate.name === rule.name)) {
      const candidate = proposed.find(item => item.name === rule.name);
      if (JSON.stringify(rule) !== JSON.stringify(candidate)) throw new Error(`${rule.name} 规则冲突`);
    } else if (rule.when?.source === source && (rule.when.types || []).some(pattern => types.some(type => matches(pattern, type)))) throw new Error(`${rule.name} 订阅冲突`);
  }
  if (next.agents['pr-review-sweep'] && JSON.stringify(next.agents['pr-review-sweep']) !== JSON.stringify(sweepAgent)) throw new Error('巡检执行者冲突');
  if (next.agents['pr-review-executor'] && JSON.stringify(next.agents['pr-review-executor']) !== JSON.stringify(reviewAgent)) throw new Error('审阅执行者冲突');
  next.agents['pr-review-sweep'] = sweepAgent;
  next.agents['pr-review-executor'] = reviewAgent;
  for (const rule of proposed) if (!next.rules.some(item => item.name === rule.name)) next.rules.push(rule);
  return next;
}
