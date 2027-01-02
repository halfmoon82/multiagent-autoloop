// 项目级今日/累计用量聚合（Issue #59 / #862）：只信各 Agent 自报的费用与 Token，
// 实报费用只信 Hub usage；官价估算以独立 officialCost 汇总。今日统一从全页去重结算源派生；
// 累计优先用 chain-usage.mjs 台账（runs 全量翻页累加，真·自首次运行），缺失时回退规则行并如实标注。
// 项目以 realpath / path.resolve 规范化项目根路径为唯一主键；同名尾目录并存时展示名格式化为 <parent>/<basename>。
import path from 'node:path';
import { addBilling } from '../mobile/src/core/billing.mjs';
import { isNoModelAgentId, noModelAgentsOf } from './chain-usage.mjs';
import {
  dedupeHubRuns,
  formatProjectDisplayNames,
  hasMeasuredUsage,
  isSameSettlementDay,
  isSettledUsageRun,
  normalizeProjectRoot,
  resolveUsageTimeZone,
} from './usage-settlement.mjs';

const isNum = value => typeof value === 'number' && Number.isFinite(value);
const cleaned = value => String(value ?? '').trim();
const pathLike = value => value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.includes('/') || value.includes('\\');
const isMirrorSlotWorktree = value => /[\\/]dag-mirrors[\\/][0-9a-f]+[\\/]\.worktrees(?:[\\/]|$)/i.test(value);
const resolvedDisplayPath = value => {
  const text = cleaned(value);
  if (!text || text === '未识别') return '未识别';
  return pathLike(text) ? path.resolve(text) : text;
};

const emptyAcc = () => ({ cost: null, officialCost: null, input: 0, output: 0, tokenReported: false, missingCostRounds: 0, unresolvedRounds: 0, backfillPending: false });
function addUsage(acc, usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return;
  addBilling(acc, usage.billing);
  if (isNum(usage.cost)) acc.cost = (acc.cost ?? 0) + usage.cost;
  if (isNum(usage.officialCost?.amount)) acc.officialCost = (acc.officialCost ?? 0) + usage.officialCost.amount;
  if (isNum(usage.input) || isNum(usage.output)) {
    acc.tokenReported = true;
    acc.input += isNum(usage.input) ? usage.input : 0;
    acc.output += isNum(usage.output) ? usage.output : 0;
  }
}
const finish = acc => ({
  cost: acc.cost,
  officialCost: acc.officialCost,
  input: acc.input,
  output: acc.output,
  tokens: acc.input + acc.output,
  ...(acc.billing ? { billing: acc.billing } : {}),
  reported: Boolean(acc.billing) || acc.cost !== null || acc.officialCost !== null || acc.tokenReported,
  missingCostRounds: acc.missingCostRounds,
  unresolvedRounds: acc.unresolvedRounds,
  ...(acc.backfillPending ? { backfillPending: true } : {}),
});

const isUsageMap = value => value && typeof value.get === 'function';
const addTotals = (acc, totals) => {
  addBilling(acc, totals.billing);
  acc.input += totals.input || 0;
  acc.output += totals.output || 0;
  if (isNum(totals.cost)) acc.cost = (acc.cost ?? 0) + totals.cost;
  if (isNum(totals.officialCost)) acc.officialCost = (acc.officialCost ?? 0) + totals.officialCost;
  if ((totals.input || 0) + (totals.output || 0) > 0) acc.tokenReported = true;
  // 台账口径标记必须一路透传到界面：未补全到底时如实标注，不把部分覆盖冒充全量。
  acc.missingCostRounds += totals.missingCostRounds || 0;
  acc.unresolvedRounds += totals.unresolvedRounds || 0;
  if (totals.backfillPending) acc.backfillPending = true;
  return acc;
};

export function aggregateProjectUsage({
  state = {},
  rules = [],
  agents = null,
  config = null,
  noModelAgents = null,
  now = new Date(),
  timeZone = undefined,
  cumulativeByRule = null,
  historicalProjects = null,
  todayRuns = null,
  todayCompletionRuns = null,
  todayIncomplete = false,
  todayBackfillPending = false,
} = {}) {
  const tz = resolveUsageTimeZone(timeZone);
  const resolvedNoModel = new Set(noModelAgentsOf(config, agents));
  if (noModelAgents instanceof Set || Array.isArray(noModelAgents)) {
    for (const id of noModelAgents) {
      const clean = cleaned(id);
      if (clean && isNoModelAgentId(clean, { agents, noModelAgents })) resolvedNoModel.add(clean);
    }
  }
  const explicitRoots = new Set();
  for (const rule of rules || []) {
    const cwd = cleaned(rule?.cwd);
    if (!cwd) continue;
    explicitRoots.add(resolvedDisplayPath(cwd));
    explicitRoots.add(normalizeProjectRoot(cwd, { explicitRoots }));
  }

  const buckets = new Map();
  const ensure = (root, representative, ruleOwned = false) => {
    let bucket = buckets.get(root);
    if (!bucket) {
      bucket = { root, project: representative || root, ruleOwned, today: emptyAcc(), cumulative: emptyAcc(), doneToday: 0 };
      buckets.set(root, bucket);
    } else if (representative && ((!bucket.project) || (ruleOwned && !bucket.ruleOwned))) {
      bucket.project = representative;
      if (ruleOwned) bucket.ruleOwned = true;
    }
    return bucket;
  };

  const ruleByName = new Map();
  for (const rule of rules || []) {
    const cwd = cleaned(rule?.cwd);
    if (!cwd) continue;
    const root = normalizeProjectRoot(cwd, { explicitRoots });
    const displayPath = resolvedDisplayPath(cwd);
    const name = cleaned(rule?.name);
    if (name) ruleByName.set(name, { root, cwd: displayPath });
    ensure(root, displayPath, true);
  }

  const historicalByName = new Map();
  for (const [name, cwd] of Object.entries(historicalProjects && typeof historicalProjects === 'object' ? historicalProjects : {})) {
    const rawPath = cleaned(cwd);
    if (!rawPath || !cleaned(name)) continue;
    historicalByName.set(cleaned(name), { root: normalizeProjectRoot(rawPath, { explicitRoots }), cwd: resolvedDisplayPath(rawPath) });
  }

  if (isUsageMap(cumulativeByRule)) {
    for (const [name, totals] of cumulativeByRule) {
      const rule = ruleByName.get(cleaned(name)) || historicalByName.get(cleaned(name));
      if (!rule) continue;
      addTotals(ensure(rule.root, rule.cwd).cumulative, totals);
    }
  } else {
    for (const line of state?.lines || []) {
      const rule = ruleByName.get(cleaned(line?.name));
      if (!rule) continue;
      const usage = line?.totals?.usage || line?.usage;
      if (usage) addUsage(ensure(rule.root, rule.cwd).cumulative, usage);
    }
  }

  if (todayIncomplete) {
    for (const bucket of buckets.values()) bucket.today.backfillPending = true;
  } else {
    if (todayBackfillPending) {
      for (const bucket of buckets.values()) bucket.today.backfillPending = true;
    }
    const candidateRuns = dedupeHubRuns(Array.isArray(todayRuns) ? todayRuns : (state?.runs || []));
    for (const rawRun of candidateRuns) {
      const isNoModel = Boolean(rawRun?.usageNoModel)
        || (isNoModelAgentId(rawRun?.agent, { agents, noModelAgents: resolvedNoModel }) && !hasMeasuredUsage(rawRun?.usage));
      const run = isNoModel && !rawRun?.usageNoModel ? { ...rawRun, usageNoModel: true } : rawRun;
      if (!isSettledUsageRun(run)) continue;
      if (!isSameSettlementDay(run.finishedAt || run.createdAt, now, tz)) continue;
      const explicitProject = cleaned(run?.project);
      const rawCwd = cleaned(run?.cwd);
      const direct = explicitProject || (rawCwd && !isMirrorSlotWorktree(rawCwd) ? rawCwd : '');
      const rule = ruleByName.get(cleaned(run?.rule)) || historicalByName.get(cleaned(run?.rule));
      const root = direct ? normalizeProjectRoot(direct, { explicitRoots }) : rule?.root;
      if (!root) continue;
      const rep = rule && rule.root === root ? rule.cwd : (direct ? resolvedDisplayPath(direct) : rule?.cwd);
      const bucket = ensure(root, rep);
      if (!run.usageNoModel || hasMeasuredUsage(run.usage)) addUsage(bucket.today, run?.usage);
    }
  }

  const includeDoneToday = Array.isArray(todayCompletionRuns) && !todayIncomplete && !todayBackfillPending;
  if (includeDoneToday) {
    for (const run of dedupeHubRuns(todayCompletionRuns)) {
      if (!['done', 'nothing'].includes(run?.state) || !isSameSettlementDay(run.finishedAt || run.createdAt, now, tz)) continue;
      const explicitProject = cleaned(run?.project);
      const rawCwd = cleaned(run?.cwd);
      const direct = explicitProject || (rawCwd && !isMirrorSlotWorktree(rawCwd) ? rawCwd : '');
      const rule = ruleByName.get(cleaned(run?.rule)) || historicalByName.get(cleaned(run?.rule));
      const root = direct ? normalizeProjectRoot(direct, { explicitRoots }) : rule?.root;
      if (!root) continue;
      const rep = rule && rule.root === root ? rule.cwd : (direct ? resolvedDisplayPath(direct) : rule?.cwd);
      ensure(root, rep).doneToday += 1;
    }
  }

  const bucketList = [...buckets.values()];
  const displayNames = formatProjectDisplayNames(bucketList);
  const projects = bucketList
    .map(bucket => {
      const name = displayNames.get(bucket.root) || bucket.root;
      return {
        project: bucket.project,
        projectRoot: bucket.root,
        name,
        key: name,
        ...(includeDoneToday ? { doneToday: bucket.doneToday } : {}),
        today: finish(bucket.today),
        cumulative: finish(bucket.cumulative),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN') || a.projectRoot.localeCompare(b.projectRoot, 'zh-CN'));
  return { projects };
}
