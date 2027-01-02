import { t, i18nTable } from './i18n.mjs';
import { formatDagUsage, addBilling } from '../mobile/src/core/billing.mjs';
import { isEngineeringGate, gateStatusLabel, gateText, formatGateSummary } from '../mobile/src/core/contract.mjs';
import { modelDisplay } from './format.mjs';
export { gateText, formatGateSummary };
// DAG 前端数据模型：纯函数，输入 GET /api/dag-runs/:id 的详情，输出节点/波次/分段环/用量。
// 缺失的 Agent、模型、费用一律如实标注，不编造。
const STATE = i18nTable({
  pending: { label: '未开始', kind: 'pending', icon: '○' },
  dev: { label: '开发中', kind: 'active', icon: '●' },
  review: { label: '独立审阅', kind: 'review', icon: '◐' },
  accepted: { label: '已合并', kind: 'done', icon: '✓' },
  blocked: { label: '阻塞', kind: 'blocked', icon: '!' },
  waiting: { label: '等待到期', kind: 'external', icon: '⏳' },
  gated: { label: '等待人工决策', kind: 'blocked', icon: '!' },
  cancelled: { label: '已取消', kind: 'pending', icon: '×' },
});
const GATED_ENGINEERING = i18nTable({ label: '调度处理中', kind: 'blocked', icon: '!' });
export const nodeStatus = (state, gateReason = '') => (
  state === 'gated' && isEngineeringGate(gateReason)
    ? GATED_ENGINEERING
    : (STATE[state] || { label: t('未知状态'), kind: 'unknown', icon: '?' })
);
const TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);
const isNum = value => typeof value === 'number' && Number.isFinite(value);

export function sumUsage(items = []) {
  let cost = null; let officialCost = null; let input = 0; let output = 0; let tokenReported = false;
  const summary = {};
  for (const item of items) {
    const usage = item?.usage; if (!usage) continue;
    addBilling(summary, usage.billing);
    if (isNum(usage.cost)) cost = (cost || 0) + usage.cost;
    if (isNum(usage.officialCost?.amount)) officialCost = (officialCost ?? 0) + usage.officialCost.amount;
    if (isNum(usage.input) || isNum(usage.output)) { tokenReported = true; input += usage.input || 0; output += usage.output || 0; }
  }
  return { ...summary, cost, ...(officialCost !== null ? { officialCost } : {}), input, output, tokens: input + output, reported: Boolean(summary.billing) || cost !== null || officialCost !== null || tokenReported };
}
export function formatUsage(usage) {
  return formatDagUsage(usage, t);
}

function depths(list) {
  const byId = new Map(list.map(node => [node.id, node])); const memo = new Map();
  const visit = (id, seen = new Set()) => {
    if (memo.has(id)) return memo.get(id);
    if (seen.has(id) || !byId.has(id)) return 0;
    seen.add(id);
    const depth = 1 + Math.max(0, ...(byId.get(id).depends_on || []).map(dep => visit(dep, seen)));
    memo.set(id, depth); return depth;
  };
  list.forEach(node => visit(node.id));
  return memo;
}

// 终审结果：取该节点最新一轮独立审阅。只展示回执里真实上报的结论与分级，缺项如实写「未上报」，不编造。
const PASS_OUTCOMES = new Set(['accepted', 'done', 'merged']);
const ACTIVE_RUN = new Set(['queued', 'claimed']);
const roundOrder = item => [Number(item.generation) || 0, Number(item.attempt) || 0, String(item.createdAt || '')];
const byRound = (a, b) => { const x = roundOrder(a); const y = roundOrder(b); return x[0] - y[0] || x[1] - y[1] || x[2].localeCompare(y[2]); };
export function reviewResult(nodeRuns = []) {
  const reviews = nodeRuns.filter(item => item.role === 'review').sort(byRound);
  const rounds = reviews.length;
  const latest = reviews.at(-1);
  if (!latest) return { text: t('尚未审阅'), rounds: 0 };
  const result = latest.appliedAdvance?.result;
  if (!result) {
    return { text: ACTIVE_RUN.has(latest.status) ? t('审阅中（第 {0} 轮）', rounds) : t('第 {0} 轮未回执（{1}）', rounds, latest.status || t('状态未知')), rounds };
  }
  const d = result.detail && typeof result.detail === 'object' ? result.detail : {};
  const parts = [PASS_OUTCOMES.has(result.outcome) ? t('通过') : t('打回返工')];
  const counts = ['p0', 'p1', 'p2', 'p3'];
  parts.push(counts.every(key => Number.isInteger(d[key])) ? counts.map(key => `${key.toUpperCase()} ${d[key]}`).join(' / ') : t('分级未上报'));
  if (Number.isInteger(d.pr) && d.pr > 0) parts.push(`PR #${d.pr}`);
  if (typeof d.head === 'string' && /^[0-9a-f]{7,40}$/i.test(d.head)) parts.push(t('提交 {0}', d.head.slice(0, 7)));
  if (typeof d.tests === 'string' && d.tests.trim()) parts.push(t('测试：{0}', d.tests.trim()));
  return { text: parts.join(' · '), rounds };
}

// 等待态摘要（#455）：如实显示到期自动复活时间；缺 dueAt 的等待不编造时间，提示待调度会话接手。
// 日期取 ISO 串的日期段（waiting 语义是天级窗口），不做本地时区换算以免误导。
export function waitingSummary(waiting) {
  const dueAt = typeof waiting?.dueAt === 'string' && waiting.dueAt ? waiting.dueAt.slice(0, 10) : null;
  const reason = typeof waiting?.reason === 'string' && waiting.reason ? t('：{0}', waiting.reason) : '';
  // dueAt 连续未推进已转人工：不再显示「已约自动复活」，如实说明由调度会话接手（#455 复审 P2-1）。
  if (waiting?.escalated) return t('等待中（到期时间连续未推进，转调度会话接手）{0}', reason);
  return dueAt ? t('等待到期（已约自动复活 {0}）{1}', dueAt, reason) : t('等待中（未约到期时间，待调度会话接手）{0}', reason);
}

export function localizedGateSummary(gateReason) {
  const reasonText = gateText(gateReason);
  if (!reasonText) return '';
  return t('{0}：{1}', t(gateStatusLabel(gateReason)), reasonText === String(gateReason).trim() ? reasonText : t(reasonText));
}

export function formatDagNodeSummary({ state = 'pending', contractOutput = '', waiting = null, blockedReason = '', gateReason = '', warnings = null } = {}) {
  const output = typeof contractOutput === 'string' ? contractOutput : String(contractOutput ?? '');
  const blocked = typeof blockedReason === 'string' ? blockedReason : String(blockedReason ?? '');
  const gate = state === 'gated' ? String(gateReason ?? '').trim() : '';
  let summary = output ? t('产出契约：{0}', output) : t('暂无任务摘要');
  if (state === 'waiting') summary = waitingSummary(waiting);
  else if (state === 'blocked' && blocked) summary = t('阻塞：{0}', blocked);
  else if (state === 'gated' && gate) summary = localizedGateSummary(gate);
  const warningText = warnings && typeof warnings === 'object'
    ? Object.entries(warnings)
      .map(([kind, value]) => t('{0}：{1}', kind === 'outOfScope' ? t('越界') : t('设计证据'), Array.isArray(value) ? value.join(', ') : value))
      .join(t('；'))
    : '';
  if (warningText) summary = t('{0}｜警示：{1}', summary, warningText);
  return summary;
}

export function buildDagNodes(detail) {
  const run = detail?.run || {}; const planNodes = (run.nodes || []).filter(node => node.id !== '__root__');
  const runtime = run.publish?.nodes || {}; const nodeRuns = detail?.nodeRuns || [];
  const depth = depths(planNodes);
  const business = planNodes.filter(node => !(node.id === 'integration-review' || node.integration_review));
  const lastBusiness = Math.max(0, ...business.map(node => depth.get(node.id) || 1));
  return planNodes.map(node => {
    const review = node.id === 'integration-review' || Boolean(node.integration_review);
    const saved = runtime[node.id] || {}; const state = saved.state || 'pending';
    const mine = nodeRuns.filter(item => item.nodeId === node.id);
    const latest = mine.at(-1);
    // PR 由发布器登记在根 run.prs（带 nodeId）：取该节点最新一个仍开着或已合并的；被取代/已关闭的不算。
    // 根上没有该节点的登记时才看各轮 nodeRuns[].prs：仅作兜底，当前发布器不写这里（registerPr 只写根 run）。
    const rootPrs = (run.prs || []).filter(pr => pr.nodeId === node.id);
    const livePr = rootPrs.filter(pr => pr.state === 'open' || pr.state === 'merged').at(-1);
    const prs = rootPrs.length ? (livePr ? [livePr] : []) : mine.flatMap(item => item.prs || []);
    const gateReason = state === 'gated' ? String(saved.gateReason ?? '').trim() : '';
    const status = nodeStatus(state, gateReason);
    const warnings = saved.warnings || null;
    const summary = formatDagNodeSummary({
      state,
      contractOutput: node.contract?.output || '',
      waiting: saved.waiting,
      blockedReason: saved.blockedReason || '',
      gateReason,
      warnings,
    });
    return {
      id: node.id, title: node.title || node.id, state, status, gateReason,
      wave: review ? lastBusiness + 1 : depth.get(node.id) || 1, dependsOn: node.depends_on || [],
      slot: saved.slot ?? latest?.slot ?? null, branch: saved.branch || '', mergeCommit: saved.mergeCommit || '',
      contract: node.contract || {}, summary,
      agent: latest ? (latest.agent || t('未上报')) : t('待派发'),
      model: latest ? modelDisplay({ actual: latest.actualModel, configured: saved.model || latest.model || t('未上报') }) : t('模型待选择'),
      prUrl: prs.at(-1)?.prUrl || '', usage: { ...sumUsage(mine), unreportable: mine.some(item => item.usageUnreportable), noModel: mine.some(item => item.usageNoModel) }, warnings, lastError: saved.lastError || '', review: reviewResult(mine),
    };
  });
}
export function groupWaves(nodes) {
  const waves = new Map();
  for (const node of nodes) { if (!waves.has(node.wave)) waves.set(node.wave, []); waves.get(node.wave).push(node); }
  return [...waves.entries()].sort((a, b) => a[0] - b[0]).map(([wave, list]) => ({ wave, nodes: list }));
}
// 波次配色：一个波次一个色相；同波次内节点用同色相不同明度表达完成度，全深 = 该节点已完成。
// 完成度档位只来自可核实的状态，不按时间或猜测编造中间百分比。
const COMPLETION = { done: 1, review: 0.75, rework: 0.5, active: 0.5, external: 0.4, blocked: 0.2, pending: 0, unknown: 0 };
export function waveHue(wave) { return Math.round((168 + (Math.max(1, Math.round(wave || 1)) - 1) * 137.5) % 360); }
export function completionOf(status) { return COMPLETION[status?.kind] ?? 0; }
export function segmentColor(node) {
  const lightness = Math.round(72 - 45 * completionOf(node.status));
  return `hsl(${waveHue(node.wave)}, 52%, ${lightness}%)`;
}
export function donutModel(nodes) {
  if (!nodes.length) return { segments: 0, percent: 0, gradient: '' };
  const share = 100 / nodes.length;
  const stops = nodes.map((node, index) => `${segmentColor(node)} ${(index * share).toFixed(3)}% ${((index + 1) * share).toFixed(3)}%`);
  // 总进度 = 节点完成度均值：已合并算 100%，在途/审阅/阻塞按节点内档位计入，
  // 与串行链同向（在途节点按节点内完成度计入）；档值各自定义，两侧数字不必相等。
  const completion = nodes.reduce((sum, node) => sum + completionOf(node.status), 0);
  return { segments: nodes.length, percent: Math.round(completion / nodes.length * 100), gradient: `conic-gradient(${stops.join(',')})` };
}
export function dagRunSummary(detail, nodes) {
  const waves = groupWaves(nodes);
  const open = waves.find(item => item.nodes.some(node => node.status.kind !== 'done'));
  const live = (detail?.nodeRuns || []).filter(item => !TERMINAL.has(item.status));
  return {
    totalWaves: waves.length, currentWave: open ? open.wave : waves.length,
    nodeCount: nodes.length, doneCount: nodes.filter(node => node.status.kind === 'done').length,
    slotsUsed: live.filter(item => item.slot != null && !item.quarantine).length,
    quarantined: live.filter(item => item.quarantine && item.slot != null),
    usage: { ...sumUsage(detail?.nodeRuns || []), unreportable: (detail?.nodeRuns || []).some(item => item.usageUnreportable), noModel: (detail?.nodeRuns || []).some(item => item.usageNoModel) },
  };
}
