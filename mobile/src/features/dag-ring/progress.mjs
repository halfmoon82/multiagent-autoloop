// 移动端总览「项目任务进度」视图模型（fix6 project-ring-web-parity，2026-11-26 主人定）：
// 与网页版 public/progress-view.mjs（buildSerialView / buildDagView）、public/views.mjs（串行链行与费用条）、
// public/dag-views.mjs（并行 DAG 卡片）、public/archive-view.mjs（已归档的任务环）同内容同口径，
// 只有窄屏布局不同。串行链与活跃并行 DAG 统一成同一种「环」视图：扇区 = 节点、中心总进度、
// 点扇区切换节点详情、底部费用汇总条；已归档任务同样画环，折叠在「已归档的任务环」里。
// 纯函数：不碰 DOM、不依赖 Node 内置模块；所有上游文本由调用方 textContent 渲染。缺失如实标注，不编造。
import { billingLabel } from '../../core/billing.mjs';
import { projectName, dagStatusLabel, gateStatusLabel, formatGateSummary } from '../../core/contract.mjs';
import {
  matchesProject, projectForCard, projectActivity, projectUsageText, chainNodeExecutors, chainUsage,
  chainUsageText, latestChainsByProject, archiveUsageText, formatDateTime, sumUsage, formatUsage,
} from './usage.mjs';

const array = value => (Array.isArray(value) ? value : []);
const object = value => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});
const text = value => String(value ?? '').trim();

// ---------- 状态与配色：所有环路径统一走 segmentColor(kind, wave) ----------
const SERIAL_STATUS = {
  done: { label: '已完成', kind: 'done', icon: '✓' },
  dev_dispatched: { label: '开发中', kind: 'active', icon: '●' },
  in_progress: { label: '进行中', kind: 'active', icon: '●' },
  in_review: { label: '审阅中', kind: 'review', icon: '◐' },
  review: { label: '审阅中', kind: 'review', icon: '◐' },
  rework: { label: '返工中', kind: 'rework', icon: '●' },
  external_in_progress: { label: '外部验证中', kind: 'active', icon: '●' },
  blocked: { label: '卡住', kind: 'blocked', icon: '!' },
  pending: { label: '未开始', kind: 'pending', icon: '○' },
};
export const serialStatus = state => SERIAL_STATUS[state] || { label: state ? String(state) : '未知状态', kind: 'unknown', icon: '?' };
// fix10 / issue #356：原绿色十六进制状态色板已移除。串行链 wave=null → 色相 168 绿系
// （与网页版一致）；并行 DAG 按 wave 取不同色相；所有路径共用同一公式，完成度只驱动明度。
const COMPLETION = { done: 1, review: 0.75, rework: 0.5, active: 0.5, external: 0.4, blocked: 0.2, pending: 0, unknown: 0 };
export const completionOf = kind => COMPLETION[kind] ?? 0;
const waveHue = wave => Math.round((168 + (Math.max(1, Math.round(wave || 1)) - 1) * 137.5) % 360);
export const segmentColor = (kind, wave) => `hsl(${waveHue(wave)}, 52%, ${Math.round(72 - 45 * completionOf(kind))}%)`;

const UNKNOWN_USAGE = '费用未上报 · Token 未上报';
const reported = usage => usage?.billing || usage && ['input', 'output', 'cost'].some(key => typeof usage[key] === 'number' && Number.isFinite(usage[key]));
function serialNodeUsage(round) {
  if (round && reported(round.usage)) return `${round.running ? '本轮' : '最近一轮'} · ${formatUsage(sumUsage([{ usage: round.usage }]))}`;
  if (round?.running) return '本轮进行中 · 费用未上报 · Token 未上报';
  if (round?.unreportable) return '该执行者不上报用量';
  if (round?.noModel) return '不需要模型';
  return UNKNOWN_USAGE;
}

// ---------- 串行链 → 环视图（字段与网页 buildSerialView 一致） ----------
export function buildSerialRingView(chain, { usageText = UNKNOWN_USAGE, executors = {} } = {}) {
  const source = object(chain);
  const all = array(source.nodes);
  // 真实 /api/serial-progress 带 order；种子数据缺 order 时按 nodes 原顺序（不丢节点）。
  const order = Array.isArray(source.order) ? source.order : all.map(node => node?.id);
  const nodesRaw = order.map(id => all.find(node => node?.id === id)).filter(Boolean);
  const currentId = text(source.current?.id ?? (typeof source.current === 'string' ? source.current : ''));
  const nodes = nodesRaw.map(node => {
    const status = serialStatus(node.status);
    const executor = executors?.[node.id];
    return {
      id: String(node.id), title: text(node.title) || String(node.id), status,
      groupOrder: status.kind === 'done' ? 1 : node.id === currentId ? 2 : 3,
      summary: text(node.summary) || '暂无任务摘要：节点推进后由开发/审阅上报一句话进展。',
      agent: executor?.agent || '未上报',
      model: executor?.model || (node.id === currentId ? '模型待选择' : '未上报'),
      usageText: serialNodeUsage(executor), serialRound: executor ? { running: executor.running, usage: reported(executor.usage) ? sumUsage([{ usage: executor.usage }]) : null } : null,
      part: text(node.part), percent: Number(node.percent) || 0, prUrl: text(node.prUrl),
      color: segmentColor(status.kind, null),
      completion: completionOf(status.kind),
      wave: null, slot: null, branch: '',
    };
  });
  const current = currentId ? nodes.find(node => node.id === currentId) || null : null;
  const createdAt = text(source.createdAt);
  return {
    key: `serial:${text(source.sourceFile)}`, kind: 'serial', id: text(source.sourceFile), runId: text(source.sourceFile),
    project: text(source.project), title: projectName(text(source.project)), badge: '串行链',
    subtitle: `${nodes.length} 个节点 · 按执行顺序排列${current ? ` · 当前 ${current.title}` : ''}${createdAt && formatDateTime(createdAt) ? ` · 创建于 ${formatDateTime(createdAt)}` : ''}`,
    percent: Math.round(Number(source.percent) || 0), segmentNote: '同一色相 · 深浅 = 状态',
    nodes, currentId: current?.id || '', usageText, createdAt,
    serialDetails: { count: nodes.length, current: current?.title || '', created: createdAt ? formatDateTime(createdAt) : '' },
  };
}

function gatedNodeLabel(state, rawLabel, gateReason) {
  if (state !== 'gated') return rawLabel || '未知状态';
  if (gateReason) return gateStatusLabel(gateReason);
  return rawLabel || dagStatusLabel('gated', gateReason);
}
function gatedNodeSummary(state, rawSummary, gateReason) {
  const base = text(rawSummary);
  if (state !== 'gated' || !gateReason) return base || '暂无任务摘要';
  const normalized = formatGateSummary(gateReason);
  const warnIdx = base.indexOf('｜警示：');
  return warnIdx >= 0 ? `${normalized}${base.slice(warnIdx)}` : normalized;
}

// ---------- 并行 DAG → 环视图（字段与网页 buildDagView 一致；数据来自服务端 mobileSummary.ring 投影） ----------
export function buildDagRunRingView(run) {
  const summary = object(object(run).mobileSummary);
  const ring = object(summary.ring);
  if (!summary.ring) return null;
  const runSummary = object(ring.summary);
  const nodes = array(ring.nodes).map(node => {
    const source = object(node);
    const kind = text(source.statusKind) || 'unknown';
    const state = text(source.state);
    const gateReason = state === 'gated' ? text(source.gateReason) : '';
    const wave = Number.isFinite(source.wave) ? source.wave : 1;
    return {
      id: text(source.id), title: text(source.title) || text(source.id),
      status: { label: gatedNodeLabel(state, text(source.statusLabel), gateReason), kind },
      // 原始节点状态（dev/review/gated/…）：gated 的 kind 与「阻塞」同为 blocked，等待态指针靠 state 区分（issue #452）。
      state,
      ...(gateReason ? { gateReason } : {}),
      groupOrder: wave, wave,
      summary: gatedNodeSummary(state, source.summary, gateReason),
      agent: text(source.agent) || '未上报', model: text(source.model) || '未上报',
      usageText: text(source.usageText) || UNKNOWN_USAGE,
      usage: source.usage && typeof source.usage === 'object' ? source.usage : null,
      part: '', percent: null, prUrl: text(source.prUrl),
      slot: source.slot ?? null, branch: text(source.branch),
      color: segmentColor(kind, wave), completion: completionOf(kind),
    };
  }).filter(node => node.id);
  const runId = text(summary.runId ?? run?.runId);
  const planId = text(summary.planId ?? run?.planId);
  const createdAt = text(summary.createdAt ?? run?.createdAt);
  const quarantined = array(runSummary.quarantined);
  const slotsUsed = Number(runSummary.slotsUsed) || 0;
  const totalWaves = Number(runSummary.totalWaves) || 0;
  const currentWave = Number(runSummary.currentWave) || 0;
  const project = text(summary.project ?? run?.project);
  return {
    key: `dag:${runId}`, kind: 'dag', id: runId, runId, planId, project, title: projectName(project), badge: '并行 DAG',
    taskId: `dag:${project}:${planId}`,
    subtitle: `${planId || runId} · ${nodes.length} 个节点 · 第 ${currentWave}/${totalWaves} 波${createdAt && formatDateTime(createdAt) ? ` · 创建于 ${formatDateTime(createdAt)}` : ''}`,
    percent: Number.isFinite(object(ring.ring).percent) ? ring.ring.percent : 0,
    segmentNote: '颜色 = 波次 · 深浅 = 完成度',
    nodes, currentId: '', createdAt,
    i18nDetails: { name: planId || runId, nodeCount: nodes.length, currentWave, totalWaves, created: createdAt ? formatDateTime(createdAt) : '', usage: runSummary.usage || null, usageText: text(runSummary.usageText) || UNKNOWN_USAGE, slotsUsed, quarantined: quarantined.length },
    usageText: `本次运行 · ${text(runSummary.usageText) || UNKNOWN_USAGE}`,
    capacityNote: `${slotsUsed}/5 路占用${quarantined.length ? `（另有 ${quarantined.length} 个隔离槽位仍占名额）` : ''} · 只有 PR 合并后下游才启动。`,
    emptyReason: ring.empty ? text(ring.emptyReason) || 'DAG 节点数据缺失' : '',
  };
}

// ---------- 聚合 DAG view（/api/serial-progress 的 dagRuns，N1 白名单字段）→ 环视图 ----------
// 与 buildDagRunRingView 同形；节点内进度不是实测（percent=null），由完成度档推导。缺字段如实降级。
export function buildAggregatedDagRingView(view) {
  const source = object(view);
  const runId = text(source.runId ?? source.id);
  if (!runId || !Array.isArray(source.nodes)) return null;
  const nodes = source.nodes.map(item => {
    const raw = object(item);
    const kind = text(object(raw.status).kind) || 'unknown';
    const state = text(raw.state);
    const gateReason = state === 'gated' ? text(raw.gateReason) : '';
    const wave = Number.isFinite(raw.wave) ? raw.wave : 1;
    return {
      id: text(raw.id), title: text(raw.title) || text(raw.id),
      status: { label: gatedNodeLabel(state, text(object(raw.status).label), gateReason), kind },
      state, // 同 buildDagRunRingView：gated 等待态指针判定用（issue #452）
      ...(gateReason ? { gateReason } : {}),
      groupOrder: wave, wave, summary: gatedNodeSummary(state, raw.summary, gateReason),
      agent: '未上报', model: '未上报', usageText: UNKNOWN_USAGE,
      part: '', percent: null, prUrl: text(raw.prUrl).startsWith('https://') ? text(raw.prUrl) : '',
      slot: raw.slot ?? null, branch: text(raw.branch),
      color: segmentColor(kind, wave), completion: completionOf(kind),
    };
  }).filter(node => node.id);
  if (!nodes.length) return null;
  const project = text(source.project);
  const planId = text(source.planId);
  const extra = object(source.extra);
  const createdAt = text(source.createdAt);
  return {
    key: `dag:${runId}`, kind: 'dag', id: runId, runId, planId, project, title: projectName(project), badge: '并行 DAG',
    taskId: `dag:${project}:${planId}`,
    subtitle: `${planId || runId} · ${nodes.length} 个节点 · 第 ${Number(extra.currentWave) || 0}/${Number(extra.totalWaves) || 0} 波${createdAt && formatDateTime(createdAt) ? ` · 创建于 ${formatDateTime(createdAt)}` : ''}`,
    percent: Math.round(Number(source.percent) || 0),
    segmentNote: '颜色 = 波次 · 深浅 = 完成度',
    // 并行 DAG 没有单一「当前节点」（多条分支同时在跑），默认选中一律交给 defaultNodeId 的共用优先级：
    // 在途 → 阻塞/等待人工决策 → 等待到期 → 未开始（#471 口径）。服务端 extra.current 取「首个非完成节点」，
    // 在「未开始 在前、等待态 在后」的 run 上会把未开始冒充当前节点，主人就又看到「未开始」——不采信。
    nodes, currentId: '', createdAt,
    i18nDetails: { name: planId || runId, nodeCount: nodes.length, currentWave: Number(extra.currentWave) || 0, totalWaves: Number(extra.totalWaves) || 0, created: createdAt ? formatDateTime(createdAt) : '', usage: null, usageText: UNKNOWN_USAGE, slotsUsed: null, quarantined: 0 },
    usageText: `本次运行 · ${UNKNOWN_USAGE}`, capacityNote: '', emptyReason: '',
  };
}

// 没有显式选择时的默认节点：当前节点 → 进行中/审阅/返工/阻塞 → 第一个未开始 → 最后一个（与网页一致）。
export function defaultNodeId(view) {
  const nodes = array(view?.nodes);
  const byId = id => (id ? nodes.find(node => node.id === id) : null);
  const picked = byId(view?.currentId)
    || nodes.find(node => ['active', 'review', 'rework', 'blocked'].includes(node.status.kind))
    || nodes.find(node => node.status.kind === 'external') // 等待到期（#456）：链停在等待节点，优先于未开始
    || nodes.find(node => node.status.kind === 'pending')
    || nodes[nodes.length - 1];
  return picked?.id || '';
}

// ---------- 环指针模式（issue #452，主人 2026-12-01 定）----------
// 进行中/审阅/返工 = active（实心三角）；「等待人工决策」（gated，kind 与阻塞同为 blocked）= waiting
// （空心三角，样式类 ring-pointer waiting 与进行中区分）；其余（未开始/已完成/普通阻塞）无指针——
// 只有链上没有任何在途/等待位置时才整环无指针。移动端 pages/core.mjs 与网页 public/progress-view.mjs
// 的渲染器各自内联同一判定（受限静态服务下无法静态互引），由 test/ring-waiting-pointer.test.mjs 守同口径。
export const RING_ACTIVE_KINDS = new Set(['active', 'review', 'rework']);
export const RING_WAITING_STATES = new Set(['gated', 'waiting']);
export function ringPointerMode(sector) {
  if (!sector || typeof sector !== 'object') return null;
  if (RING_ACTIVE_KINDS.has(sector?.status?.kind)) return 'active';
  if (RING_WAITING_STATES.has(text(sector?.state))) return 'waiting';
  return null;
}
export function ringPointerTitle(sector, mode = ringPointerMode(sector)) {
  // 等待态措辞取节点状态标签：gated 按 gateReason 区分调度处理中/等待人工决策、waiting=等待到期（#456/#1003），不互相冒用。
  if (mode === 'waiting') {
    const state = text(sector?.state);
    const label = state === 'gated'
      ? gatedNodeLabel(state, text(sector?.status?.label), text(sector?.gateReason))
      : (text(sector?.status?.label) || '等待');
    return `${label}：${text(sector?.title)}`;
  }
  return `进行中：${text(sector?.title)}（${text(sector?.status?.label)}）`;
}

// ---------- 费用汇总条：与网页 countsChips + chain-usage/创建于 + projectUsageChips 同口径 ----------
function countsChips(project, { rules, lines, cards, projectUsage }) {
  const activity = projectActivity(project, rules, lines);
  const cardsHere = cards.filter(card => card?.state === 'open' && matchesProject(projectForCard(card, rules), project)).length;
  // 今日费用只认 /api/project-usage 的 today（与网页 countsChips 同口径，2026-11-30 计费口径修复）；
  // Hub lines 的 totals.usage 是规则累计台账，不能当今日费用。
  const found = array(projectUsage).find(item => projectName(item?.key || item?.project) === projectName(project));
  const cost = typeof found?.today?.cost === 'number' ? `$${found.today.cost.toFixed(2)}` : '未上报';
  const official = typeof found?.today?.officialCost === 'number' ? ` · 官价估算 $${found.today.officialCost.toFixed(2)}` : '';
  return [
    { id: 'waiting', text: `等待重试 ${activity.waiting}`, template: '等待重试 {0}', args: [activity.waiting] },
    { id: 'done-today', text: `今日完成 ${activity.doneToday}`, template: '今日完成 {0}', args: [activity.doneToday] },
    { id: 'cards', text: `待您处理 ${cardsHere} 张`, template: '待您处理 {0} 张', args: [cardsHere] },
    { id: 'cost-today', text: `今日费用 ${billingLabel(found?.today) || cost + official}`, todayUsage: found?.today || null },
  ];
}

function projectUsageChips(project, projectUsage, loadError) {
  if (loadError) return [{ id: 'project-usage-error', text: '项目用量读取失败，请刷新重试', template: '项目用量读取失败，请刷新重试', args: [] }];
  const key = projectName(project);
  const found = array(projectUsage).find(item => projectName(item?.key || item?.project) === key);
  return [
    { id: 'project-today', text: projectUsageText('项目今日', found?.today) },
    { id: 'project-total', text: projectUsageText('项目累计', found?.cumulative) },
  ];
}

// ---------- 已归档的任务环：计数与网页 archive-view 一致，每个任务同款环 ----------
const REASON = { completed: { label: '全部完成', kind: 'good' }, cancelled: { label: '已取消', kind: 'warn' }, abandoned: { label: '已取消', kind: 'warn' } };
export function archiveSummaryLine(list) {
  const done = list.filter(item => item?.reason === 'completed').length;
  const cancelled = list.length - done;
  return cancelled ? `全部完成 ${done} · 已取消 ${cancelled}` : `全部完成 ${done}`;
}

// 归档文件未保留节点明细时（改名归档的串行链）：按完成数/总数照常画环并标注，不编造节点名。
function placeholderRing(item) {
  const total = Math.max(0, Number(item?.nodes?.total) || 0);
  const done = Math.min(total, Math.max(0, Number(item?.nodes?.done) || 0));
  const nodes = Array.from({ length: total }, (_, index) => {
    const kind = index < done ? 'done' : 'pending';
    return {
      id: `n${index + 1}`, title: `节点 ${index + 1}`, status: { label: kind === 'done' ? '已完成' : '未完成', kind },
      groupOrder: 1, wave: null, summary: '归档记录未保留该节点明细', agent: '未上报', model: '未上报', usageText: UNKNOWN_USAGE,
      part: '', percent: null, prUrl: '', slot: null, branch: '',
      color: segmentColor(kind, null), completion: completionOf(kind),
    };
  });
  return { nodes, note: '归档记录未保留节点明细：扇区按完成数示意' };
}

function archivedRing(item, { dagRuns, chains }) {
  const kind = item.kind === 'dag' ? 'dag' : 'serial';
  let view = null;
  if (kind === 'dag') {
    const run = dagRuns.find(entry => text(entry?.mobileSummary?.runId ?? entry?.runId) === text(item.runId));
    view = run ? buildDagRunRingView(run) : null;
  } else {
    const chain = chains.find(entry => text(entry?.sourceFile) === `${text(item.source)}-serial.json`);
    view = chain ? buildSerialRingView(chain) : null;
  }
  const reason = REASON[item.reason] || { label: text(item.reason) || '未知', kind: '' };
  const created = formatDateTime(item.createdAt);
  const closed = formatDateTime(item.archivedTime) || text(item.archivedAt);
  const total = Number(item?.nodes?.total) || 0;
  const base = {
    key: `archive:${kind}:${text(item.taskId) || text(item.runId) || text(item.source)}`,
    kind, project: text(item.project), projectLabel: projectName(text(item.project)),
    title: text(item.title) || text(item.source) || '未命名任务',
    source: kind === 'dag' ? `${text(item.source)} · ${total} 节点` : `${text(item.source)}-serial · ${total} 节点`,
    usageText: `链计费 · ${archiveUsageText(item.usage)}`,
    times: `创建 ${created || '未记录'} · 归档 ${closed}`,
    percent: Math.round(Number(item.percent) || 0),
    reason, archivedAt: text(item.archivedAt), runId: text(item.runId),
    segmentNote: kind === 'dag' ? '颜色 = 波次 · 深浅 = 完成度' : '同一色相 · 深浅 = 状态',
    currentId: '', note: '',
  };
  if (view && view.nodes.length) return { ...base, nodes: view.nodes, segmentNote: view.segmentNote };
  const placeholder = placeholderRing(item);
  return { ...base, nodes: placeholder.nodes, note: placeholder.note };
}

export function buildArchivedRings(archive, { dagRuns = [], chains = [], filter = '', error = null } = {}) {
  const list = array(archive).filter(entry => entry && typeof entry === 'object');
  const items = list.map(item => archivedRing(item, { dagRuns: array(dagRuns), chains: array(chains) }));
  const groups = [];
  if (!filter) {
    const byName = new Map();
    for (const item of items) {
      if (!byName.has(item.projectLabel)) { byName.set(item.projectLabel, { name: item.projectLabel, items: [] }); groups.push(byName.get(item.projectLabel)); }
      byName.get(item.projectLabel).items.push(item);
    }
  }
  return {
    title: '已归档的任务环',
    count: items.length,
    summary: items.length ? archiveSummaryLine(list) : '该项目暂无归档',
    // 与网页一致：没有归档且未筛选项目时整块不显示。
    hidden: !items.length && !filter && !error,
    scope: filter ? `筛选：${filter}` : '',
    empty: items.length ? '' : (filter ? '该项目还没有已归档的任务环。' : '还没有已归档的任务环。'),
    items, groups: filter ? [{ name: '', items }] : groups,
    error: error ? `归档详情读取失败：${error}` : '',
  };
}

// ---------- 主入口：snapshot → 项目任务进度（活跃环卡片 + 已归档的任务环） ----------
// snapshot 由页面装配：state/rules/dagRuns/serial + archive/projectUsage（各自带 available/errors）。
const DAG_TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);
export const isDagActive = status => !DAG_TERMINAL.has(text(status));

export function buildProjectProgress(snapshot, { filter = '' } = {}) {
  const source = object(snapshot);
  const available = object(source.available);
  const errors = object(source.errors);
  const state = object(source.state);
  const rulesData = object(source.rules);
  const rules = array(rulesData.rules);
  const models = object(rulesData.models);
  const agents = array(rulesData.agents);
  const agentNames = Object.fromEntries(agents.map(agent => [agent?.id, agent?.name]).filter(([id, name]) => id && name));
  const adapters = Object.fromEntries(agents.map(agent => [agent?.id, agent?.adapter]).filter(([id, adapter]) => id && adapter));
  const lines = array(state.lines);
  const cards = array(state.cards);
  const runs = array(state.runs);
  const projectUsage = array(object(source.projectUsage).projects);
  const usageLoadError = !available['project-usage'];
  const context = { rules, lines, cards };
  const chipsFor = project => ({ counts: countsChips(project, { ...context, projectUsage }), project: projectUsageChips(project, projectUsage, usageLoadError) });

  const allChains = array(object(source.serial).chains);
  const chains = latestChainsByProject(allChains);
  const serialCards = chains.map(chain => {
    const executors = chainNodeExecutors(chain, rules, runs, allChains, models, agentNames, adapters);
    const totalUsage = chainUsage(chain, rules, lines, allChains);
    const usageText = chainUsageText(totalUsage);
    const view = buildSerialRingView(chain, { usageText, executors });
    const chips = chipsFor(view.project);
    const created = view.createdAt && formatDateTime(view.createdAt);
    return {
      ...view,
      defaultId: defaultNodeId(view),
      chips: [...chips.counts, { id: 'chain-usage', text: usageText, chainUsage: totalUsage }, ...(created ? [{ id: 'chain-created', text: `创建于 ${created}`, template: '创建于 {0}', args: [created] }] : [])],
      projectChips: chips.project,
    };
  }).filter(card => card.runId && card.nodes.length);

  const dagRuns = array(source.dagRuns);
  const dagCards = dagRuns.filter(run => isDagActive(run?.mobileSummary?.status ?? run?.status))
    .map(run => buildDagRunRingView(run)).filter(Boolean).map(view => {
      const chips = chipsFor(view.project);
      return { ...view, defaultId: defaultNodeId(view), chips: chips.counts, projectChips: chips.project };
    });

  // 聚合 DAG view：/api/serial-progress.dagRuns 里的活跃 run；已由 dag-runs 画过的 runId 不重复。
  const seen = new Set(dagCards.map(card => card.runId));
  const aggregatedCards = array(object(source.serial).dagRuns)
    .filter(view => view && typeof view === 'object' && !seen.has(text(view.runId ?? view.id)) && !['done', 'pending', 'blocked_unknown'].includes(text(object(view.status).kind)))
    .map(view => buildAggregatedDagRingView(view)).filter(Boolean).map(view => {
      const chips = chipsFor(view.project);
      return { ...view, defaultId: defaultNodeId(view), chips: chips.counts, projectChips: chips.project };
    });

  const cardsOut = [...serialCards, ...dagCards, ...aggregatedCards];
  const serialOk = Boolean(available['serial-progress']);
  const dagOk = Boolean(available['dag-runs']);
  let reason = '';
  if (!cardsOut.length) {
    if (!serialOk && !dagOk) reason = `节点进度读取失败：${errors['serial-progress'] || '串行进度数据缺失'}；${errors['dag-runs'] || 'DAG 数据缺失'}（点「重试」再试）`;
    else reason = '暂无活跃项目：没有进行中的串行链或并行 DAG。';
  }
  const archived = buildArchivedRings(available.archive ? source.archive : [], {
    dagRuns, chains: allChains, filter,
    error: available.archive === false ? (errors.archive || '归档数据缺失，未读取到已归档任务') : null,
  });
  return { cards: cardsOut, empty: !cardsOut.length, reason, archived };
}
