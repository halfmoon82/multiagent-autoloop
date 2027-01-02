// 移动端项目 DAG 环形进度只读视图模型（Spec §8.2 / 计划 dag-ring）。
// 输入是 assembleSnapshot 归一后的 dag-runs（每个 run 带服务端投影的 mobileSummary.ring）。
// 输出可安全渲染的普通对象：外层按项目分组、同项目+planId 多次运行只取最新一次成一个环，
// 环内波次节点/槽位/费用/证据/节点详情全部来自服务端真实字段；DAG 数据缺失给明确空态，
// 绝不用串行链条替代。不碰 DOM、不依赖 Node 内置模块、不拼接 HTML 字符串。
import { collection, projectName, dagStatusLabel } from '../../core/contract.mjs';
import { RING_MISSING_REASON, RING_NO_TASKS_REASON, RING_ONLY_ARCHIVED_REASON, CONTRACT_ROWS, taskIdOf } from './contract.mjs';

const array = value => (Array.isArray(value) ? value : []);
const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const text = value => String(value ?? '').trim();

function ringCard(run, summary) {
  const data = object(summary.ring);
  const project = text(summary.project ?? run.project);
  const planId = text(summary.planId ?? run.planId);
  const status = text(summary.status ?? run.status);
  return {
    taskId: taskIdOf(project, planId),
    project,
    projectLabel: projectName(project),
    planId,
    runId: text(summary.runId ?? run.runId),
    createdAt: text(summary.createdAt ?? run.createdAt),
    status,
    statusLabel: dagStatusLabel(status),
    ring: object(data.ring),
    waves: array(data.waves),
    nodes: array(data.nodes),
    summary: object(data.summary),
    usageText: text(summary.usageText),
    prs: array(summary.prs).map(p => ({ nodeId: text(object(p).nodeId), prUrl: text(object(p).prUrl) })).filter(p => p.prUrl),
    empty: Boolean(data.empty),
    emptyReason: data.emptyReason || null,
    selected: false,
  };
}

// 已完结 run 收进「已归档」折叠，不与活跃环混排（2026-11-30 主人定，App 与网页两端一致）；
// 状态集合与网页端 src/dag-run.mjs 的 TERMINAL_STATUSES 同口径。
const ARCHIVED_STATUSES = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);

// 主入口：snapshot → 任务环集合（按项目+planId 归组取最新 run）+ 选中态。
// 没有 ring 投影的 run 一律跳过，不凭空从节点数组造环。
// rings.items 只放在途 run；已完结 run 进 rings.archived（页面折叠展示，可选中看只读详情）。
export function buildDagRingView(snapshot) {
  const source = object(snapshot);
  const available = Boolean(source.available?.['dag-runs']);
  const error = text(source.errors?.['dag-runs']);
  const latest = new Map();
  for (const run of array(source.dagRuns)) {
    const summary = object(object(run).mobileSummary);
    if (!summary.ring) continue;
    const card = ringCard(object(run), summary);
    if (!card.planId) continue;
    const prev = latest.get(card.taskId);
    const better = !prev
      || card.createdAt > prev.createdAt
      || (card.createdAt === prev.createdAt && card.runId > prev.runId);
    if (better) latest.set(card.taskId, card);
  }
  const all = [...latest.values()].sort((a, b) =>
    a.projectLabel.localeCompare(b.projectLabel) || a.planId.localeCompare(b.planId));
  const items = all.filter(item => !ARCHIVED_STATUSES.has(item.status));
  const archived = all.filter(item => ARCHIVED_STATUSES.has(item.status));
  const reason = available
    ? (items.length || !archived.length ? RING_NO_TASKS_REASON : RING_ONLY_ARCHIVED_REASON)
    : (error || RING_MISSING_REASON);
  return { rings: collection(items, reason, { archived }), selectedId: null, selected: null, available, error };
}

// 总览活跃 DAG 卡片：从 run 的 mobileSummary.ring 提取交互环所需的最小字段集。
// 节点带 summary（干嘛的）与状态；缺失不编造。供 core 页渲染可点击扇区环（2026-11-25 用户定交互）。
export function buildActiveDagCard(run) {
  const summary = object(object(run).mobileSummary);
  const data = object(summary.ring);
  const nodes = array(data.nodes).map(node => {
    const source = object(node);
    return {
      id: text(source.id),
      title: text(source.title || source.id),
      summary: text(source.summary),
      statusLabel: text(source.statusLabel),
      statusKind: text(source.statusKind),
      percent: Number.isFinite(source.percent) ? source.percent : null,
      agent: text(source.agent),
      model: text(source.model),
    };
  }).filter(node => node.id);
  if (!nodes.length || !summary.ring) return null;
  const ringModel = object(data.ring);
  const totalWaves = array(data.waves).length;
  const openWave = array(data.waves).findIndex(w => array(object(w).nodes).some(n => object(n).statusKind !== 'done'));
  const project = text(summary.project ?? run.project);
  const planId = text(summary.planId ?? run.planId);
  return {
    runId: text(summary.runId ?? run.runId),
    taskId: taskIdOf(project, planId),
    project,
    projectLabel: projectName(project),
    planId,
    status: text(summary.status ?? run.status),
    statusLabel: dagStatusLabel(text(summary.status ?? run.status)),
    percent: Number.isFinite(ringModel.percent) ? ringModel.percent : 0,
    nodeCount: nodes.length,
    doneCount: nodes.filter(node => node.statusKind === 'done').length,
    waveLabel: totalWaves ? `第 ${(openWave >= 0 ? openWave + 1 : totalWaves)}/${totalWaves} 波` : '',
    nodes,
  };
}

// 选中一个环：切换选中态并带出该环的节点清单，供下方详情点击节点查看；不可变，不改原视图。
export function selectRing(view, taskId) {
  const items = array(view?.rings?.items);
  const archived = array(view?.rings?.archived);
  const chosen = [...items, ...archived].find(item => item.taskId === taskId) || null;
  const reason = view?.rings?.reason || RING_NO_TASKS_REASON;
  return {
    ...view,
    selectedId: chosen ? taskId : null,
    selected: chosen ? { ...chosen, nodes: array(chosen.nodes).map(node => ({ ...object(node) })) } : null,
    rings: collection(items.map(item => ({ ...item, selected: item.taskId === taskId })), reason,
      { archived: archived.map(item => ({ ...item, selected: item.taskId === taskId })) }),
  };
}

// 节点详情：契约四段 + 证据，全部为可安全渲染的纯字符串；缺失段不显示、不编造。
export function buildNodeDetailView(node) {
  const source = object(node);
  const contract = object(source.contract);
  const contractRows = CONTRACT_ROWS
    .map(row => ({ key: row.key, label: row.label, value: text(contract[row.key]) }))
    .filter(row => row.value);
  const evidence = array(source.evidence)
    .map(row => ({ kind: text(object(row).kind), label: text(object(row).label), value: text(object(row).value) }))
    .filter(row => row.value);
  return {
    id: text(source.id),
    title: text(source.title || source.id),
    wave: Number.isInteger(source.wave) ? source.wave : null,
    state: text(source.state),
    statusLabel: text(source.statusLabel),
    statusKind: text(source.statusKind),
    slot: source.slot ?? null,
    branch: text(source.branch),
    agent: text(source.agent),
    model: text(source.model),
    usageText: text(source.usageText),
    usage: source.usage && typeof source.usage === 'object' ? source.usage : null,
    summary: text(source.summary),
    contract: contractRows,
    evidence,
  };
}
