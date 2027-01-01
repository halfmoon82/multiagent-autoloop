import { t, i18nTable } from './i18n.mjs';
// #75 统一进度视图模型：串行链与 DAG 运行都先映射成同一个 view model，
// 再共用同一套「分段环形总进度 + 节点卡片 + 分组 + 运行详情」渲染。
// 波次（DAG）/ 执行顺序分段（串行）映射到同一分组语言；四栏节点卡片字段一律如实标注，缺失写未上报。
// 所有上游文本只经 textContent 写入（本模块自建 el，避免与 views.mjs 形成循环依赖）。
import { projectName, formatDateTime } from './format.mjs';
import { buildDagNodes, groupWaves, dagRunSummary, donutModel, formatUsage, sumUsage, segmentColor, completionOf } from './dag-model.mjs';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function badge(text, kind = '') { return el('span', `status ${kind}`.trim(), text); }
const num = new Intl.NumberFormat('zh-CN');

// ---------- 统一视图模型 ----------
const SERIAL_STATUS = i18nTable({
  done: { label: '已完成', kind: 'done', icon: '✓' },
  dev_dispatched: { label: '开发中', kind: 'active', icon: '●' },
  in_progress: { label: '进行中', kind: 'active', icon: '●' },
  in_review: { label: '审阅中', kind: 'review', icon: '◐' },
  review: { label: '审阅中', kind: 'review', icon: '◐' },
  rework: { label: '返工中', kind: 'rework', icon: '●' },
  external_in_progress: { label: '外部验证中', kind: 'active', icon: '●' },
  blocked: { label: '卡住', kind: 'blocked', icon: '!' },
  pending: { label: '未开始', kind: 'pending', icon: '○' },
});
export const serialStatus = state => SERIAL_STATUS[state] || { label: state ? String(state) : t('未知状态'), kind: 'unknown', icon: '?' };
// 串行链：全部节点同一色相，深浅表达状态；阻塞保留琥珀色且带图标，不只靠颜色。
const SERIAL_COLORS = { done: '#157a65', active: '#2f8d76', review: '#6fae9d', rework: '#c08a2e', blocked: '#d59a37', external: '#3f9b88', pending: '#cfdad6', unknown: '#cfdad6' };

const UNKNOWN_USAGE = '费用未上报 · Token 未上报'; // i18n-key：使用处 t() 翻译

// 串行链 → 统一视图模型。usageText 由调用方按整条链的真实 Hub 计费口径提供，不编造节点级费用。
// executors：{ [nodeId]: { agent, model, usage, running } }，每个节点自己最近一轮的实际执行者与自报用量（见 chainNodeExecutors）。
const reported = usage => usage?.billing || usage && ['input', 'output', 'cost'].some(key => typeof usage[key] === 'number' && Number.isFinite(usage[key]));
function serialNodeUsage(round) {
  if (round && reported(round.usage)) return `${round.running ? t('本轮') : t('最近一轮')} · ${formatUsage(sumUsage([{ usage: round.usage }]))}`;
  if (round?.running) return t('本轮进行中 · 费用未上报 · Token 未上报');
  if (round?.unreportable) return t('该执行者不上报用量');
  if (round?.noModel) return t('不需要模型');
  return t(UNKNOWN_USAGE);
}
export function buildSerialView(chain, usageText = t(UNKNOWN_USAGE), executors = {}) {
  const nodesRaw = (chain?.order || []).map(id => (chain.nodes || []).find(node => node.id === id)).filter(Boolean);
  const currentId = chain?.current?.id;
  const nodes = nodesRaw.map(node => {
    const status = serialStatus(node.status);
    const group = status.kind === 'done' ? t('已完成') : node.id === currentId ? t('当前') : t('待开始');
    return {
      id: node.id, title: node.title || node.id, status, group, groupOrder: group === t('已完成') ? 1 : group === t('当前') ? 2 : 3,
      summary: node.summary || t('暂无任务摘要：节点推进后由开发/审阅上报一句话进展。'),
      // 串行状态文件不含执行 Agent/模型/节点费用：取该节点自己在 Hub 上最近一轮的实际执行者与自报用量，查不到如实标注。
      agent: executors?.[node.id]?.agent || t('未上报'),
      model: executors?.[node.id]?.model || (node.id === currentId ? t('模型待选择') : t('未上报')),
      usageText: serialNodeUsage(executors?.[node.id]),
      part: node.part || '', percent: node.percent || 0, prUrl: node.prUrl || '', color: SERIAL_COLORS[status.kind] || SERIAL_COLORS.unknown,
      contract: {},
    };
  });
  const groups = [t('已完成'), t('当前'), t('待开始')].map(label => {
    const list = nodes.filter(node => node.group === label);
    return { label, sublabel: label === t('已完成') ? t('前 {0} 个节点', list.length) : label === t('当前') ? (chain?.current ? t('第 {0} 个节点', nodesRaw.indexOf(nodesRaw.find(n => n.id === currentId)) + 1) : t('暂无')) : t('等待上游完成'), nodes: list };
  }).filter(group => group.nodes.length);
  const current = chain?.current ? nodes.find(node => node.id === chain.current.id) : null;
  return {
    key: `serial:${chain?.sourceFile || ''}`, kind: 'serial', id: chain?.sourceFile || '', project: chain?.project || '',
    title: projectName(chain?.project || ''), subtitle: t('{0} 个节点 · 按执行顺序排列{1}{2}', nodes.length, current ? t(' · 当前 {0}', current.title) : '', chain?.createdAt ? t(' · 创建于 {0}', formatDateTime(chain.createdAt)) : ''),
    percent: Math.round(chain?.percent || 0), segmentNote: t('同一色相 · 深浅 = 状态'),
    nodes, groups, usageText,
    metrics: [[t('总进度'), `${Math.round(chain?.percent || 0)}%`], [t('节点'), t('{0} 个', nodes.length)], [t('当前节点'), current?.title || '—'], [t('节点内'), current ? `${current.percent}%` : '—'], [t('状态'), current?.status.label || '—']],
    detailFacts(node) {
      return [
        [t('状态'), `${node.status.label}${node.part ? ` · ${node.part}` : ''}`],
        [t('节点内进度'), `${node.percent}%`],
        [t('执行 Agent'), node.agent],
        [t('模型'), node.model],
        [t('费用 / Token'), node.usageText],
        [t('证据'), node.prUrl ? t('查看 PR') : t('暂无 PR'), node.prUrl],
      ];
    },
    detailContracts(node) {
      const blocks = [{ title: t('当前任务摘要'), lines: [node.summary] }];
      if (node.part) blocks.push({ title: t('当前部分'), lines: [node.part] });
      return blocks;
    },
    extra: { current },
  };
}

// DAG 运行 → 统一视图模型（节点/波次/分段的底层计算复用 dag-model.mjs 纯函数）。
export function buildDagView(detail) {
  const nodesRaw = buildDagNodes(detail);
  const waves = groupWaves(nodesRaw);
  const sum = dagRunSummary(detail, nodesRaw);
  const nodes = nodesRaw.map(node => ({
    ...node, color: segmentColor(node), group: t('第 {0} 波', node.wave), groupOrder: node.wave,
    summary: node.summary || t('暂无任务摘要'), usageText: formatUsage(node.usage),
  }));
  const groups = waves.map(wave => ({
    label: t('第 {0} 波', wave.wave),
    sublabel: wave.nodes.every(node => node.status.kind === 'done') ? t('{0} 个已完成', wave.nodes.length) : t('{0} 路在途', wave.nodes.filter(node => ['active', 'review'].includes(node.status.kind)).length),
    nodes: nodes.filter(node => node.wave === wave.wave),
  }));
  return {
    key: `dag:${detail?.run?.runId || ''}`, kind: 'dag', id: detail?.run?.runId || '', runId: detail?.run?.runId || '', planId: detail?.run?.planId || detail?.run?.runId || '', project: detail?.run?.project || '',
    title: projectName(detail?.run?.project || ''), subtitle: t('{0} · {1} 个节点 · 第 {2}/{3} 波{4}', detail?.run?.planId || detail?.run?.runId || '', nodes.length, sum.currentWave, sum.totalWaves, detail?.run?.createdAt ? t(' · 创建于 {0}', formatDateTime(detail.run.createdAt)) : ''),
    percent: donutModel(nodesRaw).percent, segmentNote: t('颜色 = 波次 · 深浅 = 完成度'),
    nodes, groups, usageText: t('本次运行 · {0}', formatUsage(sum.usage)),
    metrics: [[t('当前波次'), `${sum.currentWave} / ${sum.totalWaves}`], [t('业务槽位'), `${sum.slotsUsed} / 5`], [t('已完成'), `${sum.doneCount} / ${sum.nodeCount}`], [t('换打法'), t('{0} 次', (detail?.run?.publish?.approachChanges || []).length)], [t('隔离槽位'), t('{0} 个', sum.quarantined.length)]],
    detailFacts(node) {
      return [
        [t('槽位'), node.slot != null ? `dag-slot-${node.slot}` : t('未占用')],
        [t('分支'), node.branch || t('未创建')],
        [t('执行 Agent'), node.agent],
        [t('模型'), node.model],
        [t('费用 / Token'), node.usageText],
        [t('证据'), node.prUrl ? t('查看 PR') : t('暂无 PR'), node.prUrl],
        [t('合并提交'), node.mergeCommit || t('尚未合并')],
        [t('终审结果'), node.review?.rounds > 1 ? t('{0}（共 {1} 轮）', node.review.text, node.review.rounds) : (node.review?.text || t('尚未审阅'))],
      ];
    },
    detailContracts(node) {
      const blocks = [{ title: t('当前任务摘要'), lines: [node.summary] }];
      const lines = [];
      for (const [key, label] of [['input', t('输入')], ['output', t('输出')], ['error_behavior', t('异常行为')], ['acceptance_example', t('验收示例')]]) {
        if (node.contract?.[key]) lines.push(t('{0}：{1}', label, node.contract[key]));
      }
      lines.push(t('文件范围：{0}', (node.contract?.files || []).join(t('、')) || t('只读，无写入')));
      blocks.push({ title: t('节点契约'), lines });
      return blocks;
    },
    extra: { detail, sum },
  };
}

// ---------- 总览项目进度：环形扇区 + 单节点详情（高度固定，不随节点数变化） ----------
// 选择只记用户显式点过的节点；没有显式选择时每次渲染都回到“当前活跃节点”，跟随轮询更新。
const overviewSelection = new Map();
// 面板内滚动位置：2s 轮询会重建 DOM，按 view.key 记住并恢复，避免读到一半被顶回顶部。
const overviewScroll = new Map();

export function overviewDefaultNode(view) {
  const byId = id => (id ? view.nodes.find(node => node.id === id) : null);
  const current = byId(view.extra?.current?.id);
  if (current) return current;
  return view.nodes.find(node => ['active', 'review', 'rework', 'blocked'].includes(node.status.kind))
    || view.nodes.find(node => node.status.kind === 'external') // 等待到期（#456）：与移动端 defaultNodeId 同口径
    || view.nodes.find(node => node.status.kind === 'pending')
    || view.nodes[view.nodes.length - 1] || null;
}

function overviewRingCenter(view) {
  const center = el('div', 'overview-ring-center');
  center.append(el('strong', '', `${view.percent}%`), el('span', '', t('总进度 · {0} 个节点', view.nodes.length)));
  return center;
}

// 每个节点 = 环形中的一个扇区；环连续不断开，节点间虚线、波次间实线分隔。
// 节点名沿扇区弧线写在色带内（同弧长截断），完整标题见右侧面板与悬停提示。
const RING_SIZE = 280;
const RING_RADIUS = 90;
const RING_STROKE = 36;
// 选中扇区向外膨出的额外弧带宽度（只往外扩，不压内圈进度弧）。
const RING_BULGE = 12;
// 内圈进度弧：节点内进度（串行 percent / DAG 完成度档）沿扇区弧长填充，正在开发的节点再叠一枚指向它的三角指示。
const RING_INNER_STROKE = 7;
const RING_INNER_GAP = 4;
const RING_ACTIVE_KINDS = new Set(['active', 'review', 'rework']);
// 等待人工决策（gated）：kind 与「阻塞」同为 blocked，按节点原始 state 区分（issue #452，主人 2026-12-01 定：
// 等待态也要显示位置指针，空心样式与进行中区分）。与移动端 pages/core.mjs、
// mobile/src/features/dag-ring/progress.mjs ringPointerMode 同口径，test/ring-waiting-pointer.test.mjs 守一致。
const RING_WAITING_STATES = new Set(['gated', 'waiting']);
function ringPointerMode(node) {
  if (!node || typeof node !== 'object') return null;
  if (RING_ACTIVE_KINDS.has(node?.status?.kind)) return 'active';
  if (RING_WAITING_STATES.has(String(node?.state ?? '').trim())) return 'waiting';
  return null;
}

// 节点内进度 0..1：优先节点自报的 percent（串行编排器写入），否则回落到状态完成度档（DAG/未报 percent 的串行节点）。
// reported=true 才是实测；档位是推导值，对外播报必须区分措辞，不把档位说成实测进度。
export function nodeInnerProgress(node) {
  if (node?.status?.kind === 'done') return { value: 1, reported: Number.isFinite(Number(node?.percent)) };
  const percent = Number(node?.percent);
  if (Number.isFinite(percent) && percent > 0) return { value: Math.min(1, percent / 100), reported: true };
  return { value: Math.min(1, Math.max(0, completionOf(node?.status))), reported: false };
}

function colorIsLight(color) {
  const hsl = /^hsl\((\d+),\s*(\d+)%,\s*(\d+)%\)$/.exec(String(color || ''));
  if (hsl) return Number(hsl[3]) > 60;
  const hex = /^#([0-9a-f]{6})$/i.exec(String(color || ''));
  if (!hex) return true;
  const value = parseInt(hex[1], 16);
  const [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255].map(channel => {
    const c = channel / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.42;
}

export function progressRing(view, { selectedId = '', onPick = null } = {}) {
  const NS = 'http://www.w3.org/2000/svg';
  const wrap = el('div', 'overview-ring');
  wrap.dataset.segments = String(view.nodes.length);
  wrap.setAttribute('role', 'group');
  wrap.setAttribute('aria-label', t('{0} 节点环，共 {1} 个节点，点击扇区切换详情', view.title, view.nodes.length));
  const size = RING_SIZE, radius = RING_RADIUS, center = size / 2;
  const circumference = 2 * Math.PI * radius;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('class', 'overview-ring-svg');
  const group = document.createElementNS(NS, 'g');
  const dividers = document.createElementNS(NS, 'g');
  dividers.setAttribute('class', 'ring-dividers');
  const labels = document.createElementNS(NS, 'g');
  labels.setAttribute('class', 'ring-labels');
  const count = view.nodes.length;
  const share = count ? circumference / count : 0;
  const step = count ? 360 / count : 0;
  const arcAt = radius + 6; // 节点名写在色带偏外沿，弧长更长、可读字更多
  const labelFont = count > 8 ? 8 : 9;
  const charWidth = labelFont + 0.3;
  const arcChars = Math.floor(((2 * Math.PI * arcAt) / Math.max(count, 1) - 1.5) / charWidth);
  // 文字沿切线直排：越长两端越偏离圆弧，会冲出色带外沿。按外沿余量限制半宽。
  const outerEdge = radius + RING_STROKE / 2 - labelFont / 2 - 1;
  const radialChars = Math.floor((2 * Math.sqrt(Math.max(0, outerEdge ** 2 - arcAt ** 2))) / charWidth);
  const fitChars = Math.max(2, Math.min(arcChars, radialChars));
  // 节点多时封顶 4 字，给相邻名字留出视觉间隔，避免读成一串。
  const maxChars = count > 8 ? Math.min(4, fitChars) : fitChars;
  // 圆环空间紧，超长标题按可容纳字数截断（不加省略号，完整标题在悬停与右侧面板）。
  const shorten = text => [...String(text || '')].slice(0, maxChars).join('');
  const frame = el('div', 'overview-ring-frame');
  const innerRadius = radius - RING_STROKE / 2 - RING_INNER_GAP - RING_INNER_STROKE / 2;
  const innerCircumference = 2 * Math.PI * innerRadius;
  const innerShare = count ? innerCircumference / count : 0;
  const innerTrack = document.createElementNS(NS, 'g');
  innerTrack.setAttribute('class', 'ring-inner-track');
  const innerArcs = document.createElementNS(NS, 'g');
  innerArcs.setAttribute('class', 'ring-inner-arcs');
  const pointers = document.createElementNS(NS, 'g');
  pointers.setAttribute('class', 'ring-pointers');
  const arc = (r, offset, length, width, cls) => {
    const seg = document.createElementNS(NS, 'circle');
    seg.setAttribute('cx', String(center)); seg.setAttribute('cy', String(center)); seg.setAttribute('r', String(r));
    seg.setAttribute('fill', 'none');
    seg.setAttribute('stroke-width', String(width));
    seg.setAttribute('stroke-dasharray', `${Math.max(0, length)} ${Math.max(0, 2 * Math.PI * r - length)}`);
    seg.setAttribute('stroke-dashoffset', String(-offset));
    seg.setAttribute('transform', `rotate(-90 ${center} ${center})`);
    seg.setAttribute('class', cls);
    return seg;
  };
  view.nodes.forEach((node, index) => {
    const selected = node.id === selectedId;
    // 选中的节点整块变大：内沿不动（不挤内圈进度弧），外沿向外长厚 RING_BULGE。
    // 半径变大后同一角度对应的弧长按 r/radius 等比放大，起止角度才与原位置对齐。
    const grow = selected ? RING_BULGE : 0;
    const segRadius = radius + grow / 2;
    const k = segRadius / radius;
    const seg = arc(segRadius, index * share * k, share * k, RING_STROKE + grow, `ring-seg ${node.status.kind}${selected ? ' selected' : ''}`);
    seg.setAttribute('stroke', node.color);
    seg.dataset.ringNode = node.id;
    seg.setAttribute('role', 'button');
    seg.setAttribute('tabindex', '0');
    seg.setAttribute('aria-pressed', String(selected));
    const inner = nodeInnerProgress(node);
    // 实测 percent 才报「节点内进度 N%」；回落状态完成度档的是推导值，只报「完成度档」（不编造数据）。
    const innerText = inner.reported ? t('节点内进度 {0}%', Math.round(inner.value * 100)) : t('完成度档 {0}%', Math.round(inner.value * 100));
    seg.setAttribute('aria-label', t('{0}，{1}，{2}{3}', node.title, node.status.label, innerText, selected ? t('，当前选中') : ''));
    const tip = document.createElementNS(NS, 'title');
    tip.textContent = `${node.title} · ${node.status.label} · ${innerText}`;
    seg.append(tip);
    const pick = event => {
      if (event.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault(); event.stopPropagation();
      if (onPick) onPick(node.id);
    };
    if (onPick) { seg.addEventListener('click', pick); seg.addEventListener('keydown', pick); }
    group.append(seg);
    // 内圈进度弧：扇区底色轨道 + 按节点内进度填充的深色弧；并行节点各自成段。
    const track = arc(innerRadius, index * innerShare, innerShare, RING_INNER_STROKE, 'ring-inner-seg');
    innerTrack.append(track);
    const filled = arc(innerRadius, index * innerShare, innerShare * inner.value, RING_INNER_STROKE, `ring-inner-fill ${node.status.kind}`);
    innerArcs.append(filled);
    // 正在开发的节点在进度弧内侧叠一枚三角指示，指向填充末端；并行时每个活跃节点各一枚。
    const pointerMode = ringPointerMode(node);
    if (pointerMode) {
      // 指针 = 进度位置：落在内圈弧填充末端（与 nodeInnerProgress 同源），不是扇区中线。
      const fraction = count ? (index + inner.value) / count : 0;
      const pointerAngleDeg = -90 + fraction * 360;
      const rad = (pointerAngleDeg * Math.PI) / 180;
      const pointAt = innerRadius - RING_INNER_STROKE / 2;
      const dot = document.createElementNS(NS, 'path');
      dot.setAttribute('d', `M ${center + pointAt * Math.cos(rad)} ${center + pointAt * Math.sin(rad)} L ${center + (pointAt - 5.5) * Math.cos(rad - 4.5 / pointAt)} ${center + (pointAt - 5.5) * Math.sin(rad - 4.5 / pointAt)} L ${center + (pointAt - 5.5) * Math.cos(rad + 4.5 / pointAt)} ${center + (pointAt - 5.5) * Math.sin(rad + 4.5 / pointAt)} Z`);
      // 等待人工决策用空心 waiting 样式与进行中实心区分（issue #452）。
      dot.setAttribute('class', pointerMode === 'waiting' ? 'ring-pointer waiting' : 'ring-pointer');
      dot.dataset.ringPointer = node.id;
      dot.dataset.ringPointerAt = fraction.toFixed(6);
      dot.dataset.ringPointerMode = pointerMode;
      const pointerTip = document.createElementNS(NS, 'title');
      pointerTip.textContent = pointerMode === 'waiting'
        ? t('{0}：{1}', node.status.label || t('等待'), node.title)
        : t('进行中：{0}（{1}）', node.title, node.status.label);
      dot.append(pointerTip);
      pointers.append(dot);
    }

    // 扇区分隔线：同一波次内虚线，波次之间实线。
    if (index > 0) {
      const waveBoundary = node.groupOrder !== view.nodes[index - 1].groupOrder;
      const angle = (-90 + index * step) * Math.PI / 180;
      const line = document.createElementNS(NS, 'line');
      const outer = radius + RING_STROKE / 2 + (selected || view.nodes[index - 1].id === selectedId ? RING_BULGE : 0);
      line.setAttribute('x1', String(center + (radius - RING_STROKE / 2) * Math.cos(angle)));
      line.setAttribute('y1', String(center + (radius - RING_STROKE / 2) * Math.sin(angle)));
      line.setAttribute('x2', String(center + outer * Math.cos(angle)));
      line.setAttribute('y2', String(center + outer * Math.sin(angle)));
      line.setAttribute('class', waveBoundary ? 'ring-divider wave' : 'ring-divider node');
      dividers.append(line);
    }

    // 节点名：写在扇区色带中线，沿切线方向；左半圈翻转 180°，保证文字正向可读。
    const mid = -90 + (index + 0.5) * step;
    const rad = (mid * Math.PI) / 180;
    const labelAt = selected ? arcAt + RING_BULGE / 2 : arcAt; // 选中节点的名字跟着扇区外移到变厚后的色带中线
    const x = center + labelAt * Math.cos(rad);
    const y = center + labelAt * Math.sin(rad);
    let rotation = mid + 90;
    if (rotation > 90 && rotation < 270) rotation -= 180;
    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', `ring-label${node.id === selectedId ? ' selected' : ''}`);
    label.setAttribute('x', String(x));
    label.setAttribute('y', String(y));
    label.setAttribute('transform', `rotate(${rotation} ${x} ${y})`);
    label.setAttribute('text-anchor', 'middle');
    label.setAttribute('dominant-baseline', 'middle');
    label.setAttribute('font-size', String(labelFont));
    const light = colorIsLight(node.color);
    label.setAttribute('fill', light ? '#3f4d47' : '#ffffff');
    // 描一圈反色细边，浅色/深色扇区上都能读；标签不吃指针，点击/悬停仍落在扇区。
    label.setAttribute('stroke', light ? '#ffffff' : '#1f2a26');
    label.setAttribute('stroke-opacity', light ? '0.6' : '0.35');
    label.setAttribute('stroke-width', '1.6');
    label.setAttribute('paint-order', 'stroke');
    label.textContent = shorten(node.title);
    labels.append(label);
  });
  svg.append(group, innerTrack, innerArcs, pointers, dividers, labels); // 标签最后画，避免被色带盖住
  frame.append(svg, overviewRingCenter(view));
  wrap.append(frame);
  return wrap;
}

// 右侧只显示一个节点：标题 + 状态 + 四栏事实；内容超出在面板内滚动，卡片高度不变。
function overviewNodePanel(node, view, { open = '', runId = '', topAction = null } = {}) {
  const panel = el('div', 'overview-node');
  if (!node) { panel.append(el('div', 'empty', t('暂无节点。'))); return panel; }
  if (typeof topAction === 'function') {
    const actionEl = topAction(node, view);
    if (actionEl) panel.append(actionEl);
  }
  const head = el('div', 'overview-node-head');
  head.append(el('strong', '', node.title), badge(node.status.label, node.status.kind === 'done' ? 'good' : node.status.kind === 'blocked' ? 'warn' : ''));
  panel.append(head);
  panel.append(el('p', 'overview-node-note', t('{0} · 点扇区切换节点', view.segmentNote)));
  const facts = el('div', 'overview-node-facts');
  const fact = (label, value, cls = '') => {
    const row = el('div', 'node-field');
    row.append(el('span', 'node-field-label', label), el('span', `node-field-value ${cls}`.trim(), value));
    facts.append(row);
  };
  fact(t('状态'), `${node.status.label}${node.part ? ` · ${node.part}` : ''}`);
  if (Number.isFinite(node.wave)) fact(t('波次'), t('第 {0} 波', node.wave));
  if (node.slot != null) fact(t('槽位'), `dag-slot-${node.slot}`);
  if (node.branch) fact(t('分支'), node.branch);
  if (Number.isFinite(node.percent)) fact(t('节点内进度'), `${node.percent}%`);
  fact(t('任务摘要'), node.summary, 'node-task-summary');
  fact(t('执行 Agent'), node.agent, 'node-agent');
  fact(t('模型'), node.model, 'node-model');
  fact(t('费用 Token'), node.usageText, 'node-usage');
  panel.append(facts);
  if (node.prUrl) { const link = el('a', 'pr-link', t('查看 PR')); link.href = node.prUrl; link.rel = 'noreferrer'; link.target = '_blank'; panel.append(link); }
  if (open === 'serial') {
    const btn = el('button', 'text-button', t('查看运行详情 →'));
    btn.type = 'button'; btn.dataset.serialNode = node.id; btn.dataset.serialRun = runId;
    panel.append(btn);
  }
  return panel;
}


// 总览项目进度：环形 + 单节点详情。高度由 CSS 固定，节点多少只改变扇区数量。
export function progressOverview(view, { runId = '', open = '', topAction = null, ringHeader = null, onRingFrame = null } = {}) {
  const root = el('div', 'overview-progress');
  root.dataset.progressKind = view.kind;
  const paint = (pickedId = null) => {
    if (pickedId) { overviewSelection.set(view.key, pickedId); overviewScroll.set(view.key, 0); } // 切节点从顶部读新内容
    const chosen = overviewSelection.get(view.key);
    const node = (chosen && view.nodes.find(item => item.id === chosen)) || overviewDefaultNode(view);
    const hadFocus = root.contains(document.activeElement) && document.activeElement !== document.body;
    const previous = root.querySelector('.overview-node');
    if (previous && !pickedId) overviewScroll.set(view.key, previous.scrollTop); // 切节点时不带走旧滚动位置
    const panel = overviewNodePanel(node, view, { open, runId, topAction });
    panel.addEventListener('scroll', () => overviewScroll.set(view.key, panel.scrollTop));
    const ring = progressRing(view, { selectedId: node?.id || '', onPick: id => paint(id) });
    if (typeof ringHeader === 'function') { const hdr = ringHeader(); if (hdr) ring.prepend(hdr); }
    if (typeof onRingFrame === 'function') { const frame = ring.querySelector('.overview-ring-frame'); if (frame) onRingFrame(frame); }
    root.replaceChildren(ring, panel);
    // root 由调用方再挂进文档：等挂载后的下一帧再恢复滚动位置，否则赋值无效。
    // saved=0（切节点/无记忆）时不再回写，避免覆盖用户在新面板上的即时滚动。
    const saved = overviewScroll.get(view.key) || 0;
    if (saved > 0) requestAnimationFrame(() => { if (panel.isConnected && saved > 0) panel.scrollTop = saved; });
    if (hadFocus && node) root.querySelector(`.ring-seg[data-ring-node="${CSS.escape(String(node.id))}"]`)?.focus({ preventScroll: true });
  };
  paint();
  return root;
}

// ---------- 共用组件：分段环 / 四栏节点卡片 / 分组 / 视觉区 ----------
export function progressDonut(view, { label = '', cls = '' } = {}) {
  const nodes = view.nodes || [];
  const share = nodes.length ? 100 / nodes.length : 0;
  const stops = nodes.map((node, index) => `${node.color} ${(index * share).toFixed(3)}% ${((index + 1) * share).toFixed(3)}%`);
  const box = el('div', `dag-donut ${cls}`.trim());
  box.setAttribute('role', 'img');
  box.setAttribute('aria-label', t('{0}总进度 {1}%，{2} 个节点，逐节点分段', label, view.percent, nodes.length));
  box.dataset.segments = String(nodes.length);
  if (stops.length) box.style.backgroundImage = `conic-gradient(${stops.join(',')})`;
  const inner = el('div'); inner.append(el('strong', '', `${view.percent}%`), el('span', '', t('总进度'))); box.append(inner);
  return box;
}

// 四栏：任务摘要 / 执行 Agent / 模型 / 费用 Token；缺数据一律如实写未上报。
export function progressNodeCard(node, { cls = 'progress-node', selected = false, runId = '', key = 'serialNode', selectedRun = '' } = {}) {
  const button = el('button', `${cls} ${node.status.kind}${selected ? ' selected' : ''}`.trim());
  button.type = 'button';
  if (key === 'dagNode') { button.dataset.dagNode = node.id; button.dataset.dagRun = runId; }
  else { button.dataset.serialNode = node.id; button.dataset.serialRun = runId; }
  button.append(el('span', 'node-status-icon', node.status.icon));
  button.append(el('strong', '', node.title));
  button.append(el('small', '', `${node.status.label}${node.slot != null ? t(' · 槽位 {0}', node.slot) : ''}${node.part ? ` · ${node.part}` : ''}`));
  const fields = el('div', 'node-fields');
  const field = (label, value, valueClass) => {
    const row = el('div', 'node-field');
    row.append(el('span', 'node-field-label', label), el('span', `node-field-value ${valueClass}`.trim(), value));
    return row;
  };
  fields.append(
    field(t('任务摘要'), node.summary, 'node-task-summary'),
    field(t('执行 Agent'), node.agent, 'node-agent'),
    field(t('模型'), node.model, 'node-model'),
    field(t('费用 Token'), node.usageText, 'node-usage'),
  );
  button.append(fields);
  if (selectedRun) button.dataset.selectedRun = selectedRun;
  return button;
}

export function progressGroups(view, { cls = 'progress-node', key = 'serialNode', runId = '', selectedNode = '', selectedRun = '' } = {}) {
  const wrap = el('div', 'progress-waves');
  for (const group of view.groups || []) {
    const row = el('div', 'wave');
    const label = el('div', 'wave-label'); label.append(el('span', '', group.label), el('small', '', group.sublabel));
    const body = el('div', 'wave-nodes');
    for (const node of group.nodes) {
      body.append(progressNodeCard(node, { cls, key, runId, selected: selectedNode === node.id && selectedRun === (runId || view.id), selectedRun: runId || view.id }));
    }
    row.append(label, body); wrap.append(row);
  }
  return wrap;
}

// ---------- 同构的运行详情：串行与 DAG 共用同一结构 ----------
function fact(label, value, link = '') {
  const row = el('div'); row.append(el('dt', '', label));
  const dd = el('dd');
  if (link && /^https:\/\//.test(String(link))) { const a = el('a', '', value); a.href = link; a.rel = 'noreferrer'; a.target = '_blank'; dd.append(a); }
  else dd.textContent = String(value ?? '');
  row.append(dd); return row;
}

function nodeDetailPanel(view, node) {
  const panel = el('section', 'panel node-detail'); panel.id = 'dag-node-detail';
  if (!node) { panel.append(el('div', 'empty', t('点击左侧节点查看任务摘要、执行 Agent、模型、费用与证据。'))); return panel; }
  const head = el('div', 'panel-heading');
  head.append(el('h3', '', node.title), badge(node.status.label, node.status.kind === 'done' ? 'good' : node.status.kind === 'blocked' ? 'warn' : ''));
  const dl = el('dl', 'fact-list');
  for (const [label, value, link] of view.detailFacts(node)) dl.append(fact(label, value, link));
  panel.append(head, dl);
  for (const block of view.detailContracts(node)) {
    const box = el('div', 'node-contract'); box.append(el('strong', '', block.title));
    for (const line of block.lines) box.append(el('p', '', line));
    panel.append(box);
  }
  return panel;
}

// 串行链运行详情：与 DAG 完全同构的结构，只是数据来自串行状态文件。
export function renderSerialDetail(chain, { selectedNode = '', usageText = '', executors = {} } = {}) {
  return renderProgressDetail(buildSerialView(chain, usageText, executors), { selectedNode });
}

// opts: { selectedNode, slotNote, active, cancelRequested, titleOverride, statusText, statusKind }
export function renderProgressDetail(view, opts = {}) {
  const { selectedNode = '', slotNote = {}, active = false, cancelRequested = false, titleOverride = '', statusText = '', statusKind = '', extraSide = null } = opts;
  const root = el('div', 'dag-detail');
  if (view.kind === 'dag') root.dataset.dagRun = view.id; else root.dataset.serialRun = view.id;

  const heading = el('div', 'page-heading compact-heading');
  const left = el('div'); const tl = el('div', 'title-with-badge');
  tl.append(el('h2', '', titleOverride || view.title), badge(statusText || (view.kind === 'dag' ? t('并行 DAG') : t('串行链')), statusKind || (view.kind === 'dag' && active ? 'good' : '')));
  left.append(tl, el('p', 'subtle', view.subtitle));
  const actions = el('div', 'heading-actions');
  if (view.kind === 'dag' && active && !cancelRequested) {
    const cancel = el('button', 'button danger-outline', t('取消运行')); cancel.type = 'button'; cancel.dataset.dagCancel = view.id; actions.append(cancel);
  }
  heading.append(left, actions);

  const metrics = el('div', 'run-metrics');
  for (const [label, value] of view.metrics) { const cell = el('div'); cell.append(el('span', '', label), el('strong', '', value)); metrics.append(cell); }
  const usage = el('p', 'subtle dag-usage', t('{0}（以实际上报为准，未上报不计为 0）', view.usageText));

  const layout = el('div', 'dag-layout');
  const wavesPanel = el('section', 'panel waves-panel'); const wh = el('div', 'panel-heading');
  wh.append(el('div', '', view.kind === 'dag' ? t('执行波次') : t('节点序列')), el('span', 'subtle', view.kind === 'dag' ? t('只有 PR 合并后，下游节点才会启动') : t('按执行顺序排列 · 点击节点看详情')));
  wavesPanel.append(wh, progressGroups(view, { cls: 'dag-node', key: view.kind === 'dag' ? 'dagNode' : 'serialNode', runId: view.id, selectedNode, selectedRun: view.id }));
  const side = el('aside', 'dag-sidebar'); side.append(nodeDetailPanel(view, view.nodes.find(node => node.id === selectedNode)));

  if (view.kind === 'dag' && view.extra?.sum) {
    const quarantined = view.extra?.sum?.quarantined || [];
    const quarantine = el('section', 'panel side-card'); const qh = el('div', 'panel-heading');
    qh.append(el('h3', '', t('隔离槽位')), badge(t('{0} 个', quarantined.length), quarantined.length ? 'warn' : '')); quarantine.append(qh);
    if (!quarantined.length) quarantine.append(el('p', 'side-copy', t('没有隔离槽位。')));
    for (const item of quarantined) {
      quarantine.append(el('p', 'side-copy', t('槽位 {0} · 节点 {1} · 失联，旧回执已作废，仍占 1 路名额。', item.slot, item.nodeId)));
      if (globalThis.location?.protocol === 'nomoto:') {
        quarantine.append(el('p', 'side-copy', t('请在本机控制台核验进程退出后释放槽位。')));
        continue;
      }
      const label = el('label', 'confirm-check'); const box = el('input'); box.type = 'checkbox'; box.dataset.slotVerify = String(item.slot); label.append(box, el('span', '', t('我已确认该槽位的进程组已退出')));
      const release = el('button', 'button secondary full', t('释放槽位 {0}', item.slot)); release.type = 'button'; release.dataset.slotRelease = String(item.slot); release.dataset.dagRun = view.id;
      quarantine.append(label, release);
      if (slotNote[item.slot]) quarantine.append(el('p', 'side-copy', slotNote[item.slot]));
    }
    side.append(quarantine);
    if (extraSide) side.append(extraSide);
  }

  layout.append(wavesPanel, side); root.append(heading, metrics, usage, layout); return root;
}

// 鸿蒙 Pura X Max 双屏在途多活跃 DAG 舞台：环顶部圆点切换 + 左右滑动切换 DAG +
// 单主舞台完整 RING_BULGE 扇区膨出 SVG 圆环 + 紧邻节点详情 + 底部已归档任务环折叠。
// compact 模式（harmony-session 侧栏）不渲染圆点/滑动/详情按钮，由调用方自行添加。
export function renderHarmonyDagStage(activeViews = [], archivedItems = [], {
  selectedRunId = '',
  archiveOpen = false,
  compact = false,
  onSelectRun = null,
  onToggleArchive = null,
  onOpenDetail = null,
  extraSections = [],
} = {}) {
  const wrap = el('div', `harmony-dag-workbench${compact ? ' is-compact' : ''}`);
  if (activeViews.length) {
    const currentIdx = Math.max(0, activeViews.findIndex(item => item.id === selectedRunId));
    const current = activeViews[currentIdx];
    const stage = el('section', 'panel harmony-dag-main-stage');
    stage.dataset.harmonyActiveRun = current.id;
    const head = el('div', 'harmony-dag-stage-head');
    const titleText = current.planId && current.title && current.planId !== current.title
      ? `${current.title} · ${current.planId}`
      : (current.title || current.planId || current.id);
    const sum = current.extra?.sum;
    const waveLabel = sum ? `第 ${sum.currentWave}/${sum.totalWaves} 波 · ${current.percent}%` : `${current.percent}%`;
    head.append(el('strong', 'harmony-dag-stage-title', titleText), badge(waveLabel, 'good'));
    let visual;
    if (!compact) {
      // 环顶部圆点条 + 计数：切换在途 DAG。
      const buildDotsBar = () => {
        const bar = el('div', 'harmony-ring-dots');
        bar.dataset.harmonyRingDots = '1';
        activeViews.forEach((view, i) => {
          const dot = el('button', `harmony-ring-dot${i === currentIdx ? ' active' : ''}`);
          dot.type = 'button';
          dot.dataset.harmonyRingDot = view.id;
          dot.setAttribute('aria-label', `切换到第 ${i + 1} 条 DAG`);
          dot.setAttribute('aria-pressed', i === currentIdx ? 'true' : 'false');
          dot.addEventListener('click', () => onSelectRun?.(view.id));
          bar.append(dot);
        });
        bar.append(el('span', 'harmony-ring-counter', `${currentIdx + 1} / ${activeViews.length}`));
        return bar;
      };
      // 环形图横向滑动切换 DAG：到头/到尾带阻尼回弹，不越界。
      const attachSwipe = frame => {
        frame.dataset.harmonyRingSwipe = '1';
        let x0 = null, y0 = null, dx = 0, suppressClickUntil = 0;
        frame.addEventListener('pointerdown', event => {
          if (event.pointerType === 'mouse' && event.button !== 0) return;
          x0 = event.clientX; y0 = event.clientY; dx = 0;
          frame.style.transition = '';
        });
        frame.addEventListener('pointermove', event => {
          if (x0 === null) return;
          const curDx = event.clientX - x0;
          const curDy = event.clientY - y0;
          if (Math.abs(curDx) > Math.abs(curDy) && Math.abs(curDx) >= 6) {
            dx = curDx;
            const atEdge = (dx > 0 && currentIdx === 0) || (dx < 0 && currentIdx === activeViews.length - 1);
            const shift = atEdge ? Math.max(-24, Math.min(24, dx * 0.25)) : Math.max(-64, Math.min(64, dx * 0.5));
            frame.style.transform = 'translateX(' + Math.round(shift) + 'px)';
            if (atEdge) frame.dataset.harmonyRingBounce = dx > 0 ? 'start' : 'end';
            else delete frame.dataset.harmonyRingBounce;
          }
        });
        const finish = event => {
          if (x0 === null) return;
          const movedX = dx;
          x0 = null; y0 = null; dx = 0;
          const cancelled = event.type === 'pointercancel';
          frame.style.transition = 'transform 180ms ease-out';
          frame.style.transform = '';
          delete frame.dataset.harmonyRingBounce;
          if (Math.abs(movedX) >= 12) suppressClickUntil = Date.now() + 80;
          if (!cancelled) {
            if (movedX <= -40 && currentIdx < activeViews.length - 1) onSelectRun?.(activeViews[currentIdx + 1].id);
            else if (movedX >= 40 && currentIdx > 0) onSelectRun?.(activeViews[currentIdx - 1].id);
          }
        };
        frame.addEventListener('pointerup', finish);
        frame.addEventListener('pointercancel', finish);
        // 滑动结束后的惯性 click 不落回扇区选择。
        frame.addEventListener('click', event => {
          if (Date.now() < suppressClickUntil) {
            event.preventDefault();
            event.stopPropagation();
          }
        }, true);
      };
      const topAction = () => {
        const box = el('div', 'harmony-node-top-action');
        const btn = el('button', 'button secondary harmony-run-detail-btn', '查看运行详情 →');
        btn.type = 'button';
        btn.dataset.dagOpen = current.id;
        btn.dataset.harmonyDagOpenDetail = current.id;
        btn.addEventListener('click', () => onOpenDetail?.(current.id));
        box.append(btn);
        return box;
      };
      visual = progressOverview(current, { runId: current.id, ringHeader: buildDotsBar, onRingFrame: attachSwipe, topAction });
    } else {
      // compact：harmony-session.mjs 会自行插入圆点/滑动/详情按钮，这里不重复渲染。
      visual = progressOverview(current, { runId: current.id });
    }
    stage.append(head, visual);
    wrap.append(stage);
  } else {
    const emptyPanel = el('section', 'panel harmony-dag-main-stage');
    emptyPanel.append(el('div', 'empty', '当前没有在途项目任务。'));
    wrap.append(emptyPanel);
  }
  if (!compact) {
    for (const sec of extraSections || []) {
      if (sec) wrap.append(sec);
    }
    const archPanel = el('section', 'panel harmony-dag-archive');
    const toggle = el('button', 'harmony-dag-archive-toggle');
    toggle.type = 'button';
    toggle.dataset.harmonyDagArchiveToggle = '1';
    toggle.setAttribute('aria-expanded', archiveOpen ? 'true' : 'false');
    toggle.append(
      el('span', '', `已归档的任务环 ${archivedItems.length}`),
      el('span', 'harmony-dag-archive-arrow', archiveOpen ? '⌄' : '▸'),
    );
    toggle.addEventListener('click', () => onToggleArchive?.());
    const list = el('div', 'harmony-dag-archive-list');
    list.dataset.harmonyDagArchiveList = '1';
    list.hidden = !archiveOpen;
    if (!archivedItems.length) {
      list.append(el('div', 'empty', '暂无已归档的任务环。'));
    } else {
      for (const item of archivedItems) {
        const row = item.runId ? el('button', 'harmony-dag-archive-row') : el('div', 'harmony-dag-archive-row');
        if (item.runId) {
          row.type = 'button';
          row.dataset.dagOpen = item.runId;
          row.dataset.harmonyDagOpenDetail = item.runId;
          row.addEventListener('click', () => onOpenDetail?.(item.runId));
        }
        row.append(
          el('strong', '', `${item.projectTitle} · ${item.planTitle}`),
          badge(item.statusLabel, item.statusKind || ''),
        );
        list.append(row);
      }
    }
    archPanel.append(toggle, list);
    wrap.append(archPanel);
  }
  return wrap;
}
