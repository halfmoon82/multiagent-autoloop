// 归档任务环的最终计费与 Token（只读）：串行取服务端台账累计，DAG 汇总各节点轮次的 Hub 自报用量（按 hubRunId 去重）。
// 已归档任务不再变化，完整 DAG 结果按 runId 缓存；翻页不可达或取不全时不缓存也不给数，界面如实写「未上报」。
import { addBilling } from '../mobile/src/core/billing.mjs';
import { dedupeDagNodeRuns } from './usage-settlement.mjs';
const isNum = value => typeof value === 'number' && Number.isFinite(value);

export function sumRunUsage(nodeRuns = []) {
  const effectiveRuns = dedupeDagNodeRuns(nodeRuns).filter(run => !run?.sharedHubRunOf);
  let cost = null; let officialCost = null; let input = 0; let output = 0; let tokenReported = false; let rounds = 0; let missingCostRounds = 0;
  const summary = {};
  for (const run of effectiveRuns) {
    rounds += 1;
    const usage = run?.usage;
    // 不跑模型的通道本来就没有费用，不算「漏报」。
    addBilling(summary, usage?.billing);
    const counts = usage?.billing;
    const exempt = run?.usageNoModel || (counts?.subscription && !counts.unknown && !counts.unavailable);
    if (!exempt && !isNum(usage?.cost) && !isNum(usage?.officialCost?.amount)) missingCostRounds += 1;
    if (!usage) continue;
    if (isNum(usage.cost)) cost = (cost || 0) + usage.cost;
    if (isNum(usage.officialCost?.amount)) officialCost = (officialCost ?? 0) + usage.officialCost.amount;
    if (isNum(usage.input) || isNum(usage.output)) { tokenReported = true; input += usage.input || 0; output += usage.output || 0; }
  }
  return { ...summary, ...(effectiveRuns.length && effectiveRuns.every(run => run.usageNoModel) ? { noModel: true } : {}), input, output, tokens: input + output, cost, ...(officialCost !== null ? { officialCost } : {}), rounds, missingCostRounds, tokenReported };
}

const dagCache = new Map();

export async function attachArchiveUsage(items, { chainUsageFor = () => null, dagUsageFor = async () => null } = {}) {
  return Promise.all(items.map(async item => {
    let usage = null;
    try {
      if (item.kind === 'serial') usage = chainUsageFor(item) || null;
      else if (item.kind === 'dag' && item.runId) {
        if (dagCache.has(item.runId)) usage = dagCache.get(item.runId);
        else {
          usage = (await dagUsageFor(item)) || null;
          if (usage && !usage.billing && !usage.incomplete && !usage.backfillPending) dagCache.set(item.runId, usage);
        }
      }
    } catch { usage = null; }
    return { ...item, usage };
  }));
}
