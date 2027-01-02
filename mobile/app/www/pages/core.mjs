// 总览 / 规则 / 轮次 / 待办 / 执行授权页面：把 mobile/src/core 的只读视图模型渲染到 App 壳。
// 页面只改自己的容器，跨页互调走 ctx.hooks；所有上游文本用 textContent 渲染，不拼接 HTML。
// 视图模型经相对路径 ../src/... 加载（受限静态服务 /mobile/src/）；Node 边界测试不装配 DOM，
// 所以不在模块顶层静态导入 ../src/...（Node 下会解析到 www/src 而不是 mobile/src）。
import { t, onLangChange } from '../i18n.mjs';
import { statusText, localizeDagNodeAgent, localizeDagNodeModel, localizeDagNodeSummary, localizeDagUsageText } from './dag.mjs';
const { formatDagUsage, billingLabel } = await import(typeof window === 'undefined' ? '../../../src/core/billing.mjs' : '../src/core/billing.mjs');
const ringValue = (kind, value) => kind === 'summary' && value === '暂无任务摘要：节点推进后由开发/审阅上报一句话进展。' ? t(value) : ({ status: statusText, agent: localizeDagNodeAgent, model: localizeDagNodeModel, summary: localizeDagNodeSummary, usage: localizeDagUsageText }[kind](value));
const localizedRingValue = (kind, value) => ({ text: ringValue(kind, value), attrs: { 'data-ring-value': JSON.stringify({ kind, value }) } });
const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/core/index.mjs');
const loadFilterModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/project-filter/index.mjs');
// 决策卡三内置操作的写客户端复用 sessions 的 createSessionsWrite（已登记 markHandled /
// resolveCard / delegateCard 三个固定写路由），不另造一套写实现；按需加载，Node 下不装配 DOM。
const loadCardWrite = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/sessions/index.mjs');

export { loadViewModel };

// 执行授权并入「待办」页；主导航固定由 index.html 的六个 Tab 拥有，运行时不再追加第七个。

const node = (tag, { className, text, attrs = {} } = {}, children = []) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  for (const child of children) if (child) element.appendChild(child);
  return element;
};

// ---------- 项目任务进度环（fix6 project-ring-web-parity，2026-11-26 主人定）----------
// 与网页版 public/progress-view.mjs progressRing 同参数同画法：节点 = 连续扇区铺满整圈，
// 扇区间画分隔线（同一波次内虚线 node、波次之间实线 wave，2026-12-03 parity 复审定：渲染以网页为准），
// 节点名沿扇区中线切线方向写在色带内（按弧长截断，不越出扇区），内圈每节点一段进度弧，进行中节点叠三角指针，
// 中心总进度% 与节点数；点扇区向外膨出并切换下方节点详情。窄屏只缩放环尺寸、详情放在环下方。
const RING_NS = 'http://www.w3.org/2000/svg';
const RING_SIZE = 280;
const RING_RADIUS = 90;
const RING_STROKE = 36;
const RING_BULGE = 12;
const RING_INNER_STROKE = 7;
const RING_INNER_GAP = 4;
const RING_ACTIVE_KINDS = new Set(['active', 'review', 'rework']);
// 等待人工决策（gated）：kind 与「阻塞」同为 blocked，按节点原始 state 区分（issue #452，主人 2026-12-01 定：
// 等待态也要显示位置指针，空心样式与进行中区分）。与 mobile/src/features/dag-ring/progress.mjs
// ringPointerMode 及网页 public/progress-view.mjs 同口径（受限静态服务下无法静态互引，测试守一致）。
const RING_WAITING_STATES = new Set(['gated', 'waiting']);
export function ringPointerMode(sector) {
  if (!sector || typeof sector !== 'object') return null;
  if (RING_ACTIVE_KINDS.has(sector?.status?.kind)) return 'active';
  if (RING_WAITING_STATES.has(String(sector?.state ?? '').trim())) return 'waiting';
  return null;
}

function svgNode(tag, attrs = {}) {
  const element = document.createElementNS(RING_NS, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  return element;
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

// 节点内进度 0..1：节点自报 percent 才算实测；否则回落状态完成度档（推导值，措辞区分，不冒充实测）。
export function nodeInnerProgress(sector) {
  if (sector?.status?.kind === 'done') return { value: 1, reported: Number.isFinite(sector?.percent) };
  const percent = Number(sector?.percent);
  if (Number.isFinite(percent) && percent > 0) return { value: Math.min(1, percent / 100), reported: true };
  return { value: Math.min(1, Math.max(0, Number(sector?.completion) || 0)), reported: false };
}
const innerProgressText = inner => t(inner.reported ? '节点内进度 {0}%' : '完成度档 {0}%', Math.round(inner.value * 100));

// 指针位置（占整圈的比例 0..1）：第 index 个扇区起点 + 节点内进度 × 一个扇区，即内圈弧填充末端。
export function ringPointerFraction(index, count, inner) {
  if (!count) return 0;
  const value = Math.min(1, Math.max(0, Number(inner?.value) || 0));
  return (index + value) / count;
}

// 节点环（扇区 = 节点）。view：{ key, title, percent, nodes[] }；onPick(nodeId) = 点扇区。
export function buildProgressRing(view, { selectedId = '', onPick = null } = {}) {
  const nodes = view.nodes || [];
  const count = nodes.length;
  const center = RING_SIZE / 2;
  const radius = RING_RADIUS;
  const ariaKey = '{0} 节点环，共 {1} 个节点，点击扇区切换详情';
  const ariaArgs = [view.title || '', count];
  const wrap = node('div', { className: 'pring', attrs: { 'data-ring-segments': String(count), role: 'group', 'aria-label': t(ariaKey, ...ariaArgs), 'data-core-aria-template': ariaKey, 'data-core-aria-args': JSON.stringify(ariaArgs) } });
  const svg = svgNode('svg', { viewBox: `0 0 ${RING_SIZE} ${RING_SIZE}`, class: 'pring-svg' });
  const segs = svgNode('g', { class: 'ring-segs' });
  const innerTrack = svgNode('g', { class: 'ring-inner-track' });
  const innerArcs = svgNode('g', { class: 'ring-inner-arcs' });
  const pointers = svgNode('g', { class: 'ring-pointers' });
  const dividers = svgNode('g', { class: 'ring-dividers' });
  const labels = svgNode('g', { class: 'ring-labels' });
  const circumference = 2 * Math.PI * radius;
  const share = count ? circumference / count : 0;
  const step = count ? 360 / count : 0;
  const arcAt = radius + 6;
  const labelFont = count > 8 ? 8 : 9;
  const charWidth = labelFont + 0.3;
  const arcChars = Math.floor(((2 * Math.PI * arcAt) / Math.max(count, 1) - 1.5) / charWidth);
  const outerEdge = radius + RING_STROKE / 2 - labelFont / 2 - 1;
  const radialChars = Math.floor((2 * Math.sqrt(Math.max(0, outerEdge ** 2 - arcAt ** 2))) / charWidth);
  const fitChars = Math.max(2, Math.min(arcChars, radialChars));
  const maxChars = count > 8 ? Math.min(4, fitChars) : fitChars;
  // 节点标签：按扇区可容纳字数截断（不加省略号），完整标题在悬停提示与下方详情。
  const shorten = value => [...String(value || '')].slice(0, maxChars).join('');
  const innerRadius = radius - RING_STROKE / 2 - RING_INNER_GAP - RING_INNER_STROKE / 2;
  const innerShare = count ? (2 * Math.PI * innerRadius) / count : 0;
  const arc = (r, offset, length, width, cls) => svgNode('circle', {
    cx: center, cy: center, r, fill: 'none', 'stroke-width': width,
    'stroke-dasharray': `${Math.max(0, length)} ${Math.max(0, 2 * Math.PI * r - length)}`,
    'stroke-dashoffset': -offset, transform: `rotate(-90 ${center} ${center})`, class: cls,
  });
  nodes.forEach((sector, index) => {
    const selected = sector.id === selectedId;
    // 选中扇区整块变厚：内沿不动，外沿向外长 RING_BULGE；半径变大后弧长按 r/radius 等比放大，起止角对齐。
    const grow = selected ? RING_BULGE : 0;
    const segRadius = radius + grow / 2;
    const k = segRadius / radius;
    const inner = nodeInnerProgress(sector);
    const seg = arc(segRadius, index * share * k, share * k, RING_STROKE + grow, `ring-seg ${sector.status.kind}${selected ? ' selected' : ''}`);
    seg.setAttribute('stroke', sector.color);
    seg.setAttribute('data-ring-node', sector.id);
    seg.setAttribute('role', 'button');
    seg.setAttribute('tabindex', '0');
    seg.setAttribute('aria-pressed', String(selected));
    const segmentStatus = statusText(sector.status.label);
    seg.setAttribute('aria-label', t('{0}，{1}，{2}{3}', sector.title, segmentStatus, innerProgressText(inner), selected ? t('，当前选中') : ''));
    seg.setAttribute('data-core-segment', JSON.stringify({ title: sector.title, status: sector.status.label, inner, selected, dag: view.kind === 'dag' }));
    const tip = svgNode('title');
    tip.textContent = `${sector.title} · ${segmentStatus} · ${innerProgressText(inner)}`;
    seg.appendChild(tip);
    if (onPick) {
      const pick = event => {
        if (event?.type === 'keydown' && event.key !== 'Enter' && event.key !== ' ') return;
        event?.preventDefault?.(); event?.stopPropagation?.();
        onPick(sector.id);
      };
      seg.addEventListener('click', pick);
      seg.addEventListener('keydown', pick);
    }
    segs.appendChild(seg);
    innerTrack.appendChild(arc(innerRadius, index * innerShare, innerShare, RING_INNER_STROKE, 'ring-inner-seg'));
    innerArcs.appendChild(arc(innerRadius, index * innerShare, innerShare * inner.value, RING_INNER_STROKE, `ring-inner-fill ${sector.status.kind}`));
    const mid = -90 + (index + 0.5) * step;
    const rad = (mid * Math.PI) / 180;
    const pointerMode = ringPointerMode(sector);
    if (pointerMode) {
      // 指针 = 内圈弧填充末端（与网页版同口径），并行活跃/等待节点各自一个；不再固定在扇区中线。
      const fraction = ringPointerFraction(index, count, inner);
      const tipRad = ((-90 + fraction * 360) * Math.PI) / 180;
      const at = innerRadius - RING_INNER_STROKE / 2;
      const p = (r, a) => `${center + r * Math.cos(a)} ${center + r * Math.sin(a)}`;
      const pointer = svgNode('path', {
        d: `M ${p(at, tipRad)} L ${p(at - 5.5, tipRad - 4.5 / at)} L ${p(at - 5.5, tipRad + 4.5 / at)} Z`,
        class: pointerMode === 'waiting' ? 'ring-pointer waiting' : 'ring-pointer',
        'data-ring-pointer': sector.id, 'data-ring-pointer-at': fraction.toFixed(6),
        'data-ring-pointer-mode': pointerMode,
      });
      const pointerTip = svgNode('title');
      // 等待态如实写「等待人工决策：<节点名>」，不冒用「进行中」措辞（issue #452）。
      pointerTip.textContent = pointerMode === 'waiting'
        ? `${sector.status.label || '等待'}：${sector.title}`
        : t('进行中：{0}（{1}）', sector.title, segmentStatus);
      pointerTip.setAttribute('data-ring-pointer-text', JSON.stringify({ mode: pointerMode, title: sector.title, status: sector.status.label, dag: view.kind === 'dag' }));
      pointer.appendChild(pointerTip);
      pointers.appendChild(pointer);
    }
    // 扇区分隔线（与网页 progress-view 同口径）：同一波次内虚线，波次之间实线；选中扇区相邻的外端随膨出延长。
    if (index > 0) {
      const waveBoundary = sector.groupOrder !== nodes[index - 1].groupOrder;
      const angle = (-90 + index * step) * Math.PI / 180;
      const outer = radius + RING_STROKE / 2 + (selected || nodes[index - 1].id === selectedId ? RING_BULGE : 0);
      dividers.appendChild(svgNode('line', {
        x1: center + (radius - RING_STROKE / 2) * Math.cos(angle),
        y1: center + (radius - RING_STROKE / 2) * Math.sin(angle),
        x2: center + outer * Math.cos(angle),
        y2: center + outer * Math.sin(angle),
        class: waveBoundary ? 'ring-divider wave' : 'ring-divider node',
      }));
    }
    const labelAt = selected ? arcAt + RING_BULGE / 2 : arcAt;
    const x = center + labelAt * Math.cos(rad);
    const y = center + labelAt * Math.sin(rad);
    let rotation = mid + 90;
    if (rotation > 90 && rotation < 270) rotation -= 180;
    const light = colorIsLight(sector.color);
    const label = svgNode('text', {
      class: `ring-label${selected ? ' selected' : ''}`, x, y, transform: `rotate(${rotation} ${x} ${y})`,
      'text-anchor': 'middle', 'dominant-baseline': 'middle', 'font-size': labelFont,
      fill: light ? '#3f4d47' : '#ffffff', stroke: light ? '#ffffff' : '#1f2a26', 'stroke-opacity': light ? '0.6' : '0.35',
      'stroke-width': '1.6', 'paint-order': 'stroke', 'data-ring-label': sector.id,
    });
    label.textContent = shorten(sector.title);
    labels.appendChild(label);
  });
  const percent = svgNode('text', { x: center, y: center - 2, 'text-anchor': 'middle', class: 'pring-percent' });
  percent.textContent = `${view.percent}%`;
  const sub = svgNode('text', { x: center, y: center + 18, 'text-anchor': 'middle', class: 'pring-sub' });
  const progressText = localizedCoreText('总进度 · {0} 个节点', count);
  sub.textContent = progressText.text;
  for (const [key, value] of Object.entries(progressText.attrs)) sub.setAttribute(key, value);
  svg.append(segs, innerTrack, innerArcs, pointers, dividers, labels, percent, sub);
  wrap.appendChild(svg);
  return wrap;
}

// 节点详情（与网页 overviewNodePanel 同字段）：标题+状态、波次/槽位/分支、节点内进度、任务摘要、
// 执行 Agent、模型、费用 Token、查看 PR、查看运行详情。渲染失败就地重试，不拖垮整张卡。
export function buildRingNodePanel(sector, view, { onRunDetail = null } = {}) {
  const panel = node('div', { className: 'pring-node', attrs: { 'data-ring-detail': sector?.id || '' } });
  const fill = () => {
    panel.replaceChildren();
    try {
      if (!sector) { panel.appendChild(node('p', { className: 'hint', ...localizedCoreText('暂无节点。') })); return; }
      const kind = sector.status.kind === 'done' ? 'good' : sector.status.kind === 'blocked' ? 'warn' : '';
      const localize = (key, value) => localizedRingValue(key, value);
      panel.appendChild(node('div', { className: 'pring-node-head' }, [
        node('strong', { text: sector.title }),
        node('span', { className: `pring-badge ${kind}`.trim(), ...localize('status', sector.status.label) }),
      ]));
      const knownNotes = ['颜色 = 波次 · 深浅 = 完成度', '同一色相 · 深浅 = 状态'];
      const note = knownNotes.includes(view.segmentNote) ? localizedCoreText(view.segmentNote) : { text: view.segmentNote };
      panel.appendChild(node('p', { className: 'pring-node-note' }, [
        node('span', note), node('span', localizedCoreText(' · 点扇区切换节点')),
      ]));
      const facts = node('div', { className: 'pring-facts' });
      const fact = (label, value, key, valueAttrs = {}) => facts.appendChild(node('div', { className: 'pring-fact', attrs: { 'data-fact': key } }, [
        node('span', { className: 'pring-fact-label', ...localizedCoreText(label) }),
        node('span', { className: 'pring-fact-value', text: value, attrs: valueAttrs }),
      ]));
      const status = localize('status', sector.status.label);
      if (sector.part) status.attrs['data-ring-value'] = JSON.stringify({ kind: 'status', value: sector.status.label, suffix: ` · ${sector.part}` });
      fact('状态', `${status.text}${sector.part ? ` · ${sector.part}` : ''}`, 'status', status.attrs);
      if (Number.isFinite(sector.wave)) {
        const wave = localizedCoreText('第 {0} 波', sector.wave);
        fact('波次', wave.text, 'wave', wave.attrs);
      }
      if (sector.slot != null) fact('槽位', `dag-slot-${sector.slot}`, 'slot');
      if (sector.branch) fact('分支', sector.branch, 'branch');
      if (Number.isFinite(sector.percent)) fact('节点内进度', `${sector.percent}%`, 'inner');
      else {
        const inner = nodeInnerProgress(sector);
        fact('节点内进度', t('{0}（未上报实测，按状态推导）', innerProgressText(inner)), 'inner', { 'data-core-inner-progress': JSON.stringify(inner) });
      }
      for (const [label, value, key] of [['任务摘要', sector.summary, 'summary'], ['执行 Agent', sector.agent, 'agent'], ['模型', sector.model, 'model']]) {
        const localized = localize(key, value);
        fact(label, localized.text, key, localized.attrs);
      }
      const usage = view.kind === 'serial' ? serialUsageValue(sector) : localize('usage', sector.usageText);
      const structuredUsage = view.kind === 'dag' && sector.usage;
      fact('费用 Token', structuredUsage ? formatDagUsage(structuredUsage, t) : usage.text, 'usage', structuredUsage ? { 'data-ring-node-usage': JSON.stringify(structuredUsage) } : usage.attrs);
      panel.appendChild(facts);
      const links = node('div', { className: 'pring-links' });
      if (/^https:\/\//.test(String(sector.prUrl || ''))) {
        const prLabel = localizedCoreText('查看 PR');
        links.appendChild(node('a', { className: 'pring-link', ...prLabel, attrs: { ...prLabel.attrs, href: sector.prUrl, rel: 'noreferrer', target: '_blank' } }));
      }
      if (onRunDetail) {
        const label = localizedCoreText('查看运行详情 →');
        const open = node('button', { className: 'core-action pring-run', ...label, attrs: { ...label.attrs, type: 'button', 'data-ring-run': view.runId || '', 'data-ring-run-node': sector.id } });
        open.addEventListener('click', () => onRunDetail(sector));
        links.appendChild(open);
      }
      if (links.children.length) panel.appendChild(links);
    } catch (error) {
      panel.replaceChildren();
      const retry = node('button', { className: 'core-retry', text: '重试', attrs: { type: 'button', 'data-ring-detail-retry': '' } });
      retry.addEventListener('click', fill);
      panel.append(node('p', { className: 'hint', text: `节点详情加载失败：${error?.message || error}` }), retry);
    }
  };
  fill();
  return panel;
}

// 串行链「查看运行详情」：就地展开按执行顺序分组的全部节点（网页为独立运行详情页，窄屏改为就地展开）。
function buildSerialRunDetail(view) {
  const panel = node('div', { className: 'pring-run-detail', attrs: { 'data-ring-run-detail': view.runId || '', hidden: '' } });
  const groups = [['已完成', n => n.status.kind === 'done'], ['当前', n => n.status.kind !== 'done' && n.id === view.currentId], ['待开始', n => n.status.kind !== 'done' && n.id !== view.currentId]];
  for (const [label, match] of groups) {
    const list = view.nodes.filter(match);
    if (!list.length) continue;
    const group = node('div', { className: 'pring-run-group' }, [node('strong', { text: t('{0} · {1} 个节点', t(label), list.length), attrs: { 'data-serial-group': JSON.stringify({ label, count: list.length }) } })]);
    const ul = node('ul', { className: 'core-list' });
    for (const n of list) ul.appendChild(node('li', { attrs: { 'data-ring-run-row': n.id, 'data-serial-row': JSON.stringify(n) }, text: serialRowText(n) }));
    group.appendChild(ul);
    panel.appendChild(group);
  }
  return panel;
}

function serialUsageText(n) {
  const round = n.serialRound;
  if (round?.usage && (round.usage.billing || ['input', 'output', 'cost'].some(key => Number.isFinite(round.usage[key])))) {
    return `${t(round.running ? '本轮' : '最近一轮')} · ${formatDagUsage(round.usage, t)}`;
  }
  return t(n.usageText);
}
function serialUsageValue(n) {
  return { text: serialUsageText(n), attrs: { 'data-serial-usage': JSON.stringify(n) } };
}
function serialRowText(n) {
  return [n.title, statusText(n.status.label), `${n.percent}%`, localizeDagNodeAgent(n.agent), localizeDagNodeModel(n.model), serialUsageText(n)].join(' · ');
}
function serialSubtitle(details) {
  return t('{0} 个节点 · 按执行顺序排列{1}{2}', details.count, details.current ? t(' · 当前 {0}', details.current) : '', details.created ? t(' · 创建于 {0}', details.created) : '');
}

const chipsLine = (chips, className) => {
  const line = node('div', { className: `pring-chips ${className}`.trim() });
  for (const chip of chips || []) {
    const localized = chip.template ? localizedCoreText(chip.template, ...(chip.args || [])) : chip.id === 'cost-today' ? { text: localizedTodayCost(chip.todayUsage), attrs: { 'data-chip-cost': JSON.stringify(chip.todayUsage) } } : chip.id === 'chain-usage' && chip.chainUsage ? { text: localizedChainUsage(chip.chainUsage), attrs: { 'data-chain-usage': JSON.stringify(chip.chainUsage) } } : { text: chip.text };
    line.appendChild(node('span', { className: 'pring-chip', ...localized, attrs: { ...localized.attrs, 'data-chip': chip.id } }));
  }
  return line;
};

function localizedChainUsage(usage) {
  const tokens = (usage.tokens || 0).toLocaleString('en-US');
  const notes = [usage.backfillPending ? t('历史补全中') : '', usage.missingCostRounds > 0 ? t('{0} 轮未上报费用', usage.missingCostRounds) : '', usage.unresolvedRounds > 0 ? t('{0} 轮长期未完成未计入', usage.unresolvedRounds) : ''].filter(Boolean);
  const suffix = notes.length ? ` · ${notes.join(' · ')}` : '';
  if (usage.billing) return t('链累计 · {0} Token · {1}{2}', tokens, billingLabel(usage, undefined, t), suffix);
  if (typeof usage.cost === 'number') return t('链累计 · {0} Token · ${1}{2}{3}', tokens, usage.cost.toFixed(2), typeof usage.officialCost === 'number' ? t(' · 官价估算 ${0}', usage.officialCost.toFixed(2)) : '', suffix);
  if (typeof usage.officialCost === 'number') return t('链累计 · {0} Token · 官价估算 ${1}{2}', tokens, usage.officialCost.toFixed(2), suffix);
  if (usage.tokens > 0) return t('链累计 · {0} Token · 费用未上报{1}', tokens, suffix);
  return t('链累计 · 暂无用量{0}', suffix);
}

function localizedTodayCost(usage) {
  const cost = typeof usage?.cost === 'number' ? `$${usage.cost.toFixed(2)}` : t('未上报');
  const official = typeof usage?.officialCost === 'number' ? t(' · 官价估算 ${0}', usage.officialCost.toFixed(2)) : '';
  return t('今日费用 {0}', (usage && billingLabel(usage, usage.cost, t)) || cost + official);
}

function dagCardText(kind, details) {
  if (kind === 'subtitle') return t('{0} · {1} 个节点 · 第 {2}/{3} 波{4}', details.name, details.nodeCount, details.currentWave, details.totalWaves, details.created ? t(' · 创建于 {0}', details.created) : '');
  if (kind === 'usage') return t('本次运行 · {0}', details.usage ? formatDagUsage(details.usage, t) : localizeDagUsageText(details.usageText));
  return details.quarantined
    ? t('{0}/5 路占用（另有 {1} 个隔离槽位仍占名额） · 只有 PR 合并后下游才启动。', details.slotsUsed, details.quarantined)
    : t('{0}/5 路占用 · 只有 PR 合并后下游才启动。', details.slotsUsed);
}

// 一张项目进度卡：头（项目名 + 串行链/并行 DAG + 总进度%）→ 副标题 → 环 → 节点详情 → 费用汇总条。
// selectedId 为空时回到默认节点（当前/进行中），与网页一致。
export function buildProjectRingCard(card, { selectedId = '', defaultId = '', onPick = () => {}, onDagDetail = () => {} } = {}) {
  const chosen = card.nodes.find(n => n.id === selectedId) || card.nodes.find(n => n.id === defaultId) || card.nodes[card.nodes.length - 1] || null;
  const wrap = node('article', { className: 'pring-card', attrs: { 'data-ring-card': card.key, 'data-ring-kind': card.kind, 'data-ring-run-id': card.runId || '' } });
  wrap.appendChild(node('div', { className: 'pring-head' }, [
    node('strong', { className: 'pring-title', text: card.title }),
    node('span', { className: `pring-badge ${card.kind === 'dag' ? 'good' : ''}`.trim(), ...localizedCoreText(card.kind === 'dag' ? '并行 DAG' : '串行链') }),
    node('span', { className: 'pring-pct', text: `${card.percent}%` }),
  ]));
  const details = card.kind === 'dag' && card.i18nDetails;
  const cardText = kind => ({ text: dagCardText(kind, details), attrs: { 'data-dag-card-text': JSON.stringify({ kind, details }) } });
  wrap.appendChild(node('p', { className: 'pring-sub', ...(details ? cardText('subtitle') : card.serialDetails ? { text: serialSubtitle(card.serialDetails), attrs: { 'data-serial-subtitle': JSON.stringify(card.serialDetails) } } : { text: card.subtitle }) }));
  if (card.kind === 'dag') wrap.appendChild(node('p', { className: 'pring-usage', ...(details ? cardText('usage') : { attrs: { 'data-ring-usage': '' }, text: card.usageText }) }));
  if (card.emptyReason) wrap.appendChild(node('p', { className: 'hint', text: card.emptyReason }));
  wrap.appendChild(buildProgressRing(card, { selectedId: chosen?.id || '', onPick }));
  let runDetail = null;
  const onRunDetail = card.kind === 'dag'
    ? sector => onDagDetail({ taskId: card.taskId, runId: card.runId, nodeId: sector.id })
    : () => {
      runDetail.hidden = !runDetail.hidden;
      if (runDetail.hidden) runDetail.setAttribute('hidden', ''); else runDetail.removeAttribute?.('hidden');
    };
  wrap.appendChild(buildRingNodePanel(chosen, card, { onRunDetail }));
  if (card.kind === 'serial') { runDetail = buildSerialRunDetail(card); wrap.appendChild(runDetail); }
  wrap.appendChild(chipsLine(card.chips, 'pring-counts'));
  if (card.projectChips?.length) wrap.appendChild(chipsLine(card.projectChips, 'pring-project-usage'));
  if (card.capacityNote) wrap.appendChild(node('p', { className: 'pring-note', ...(details ? cardText('capacity') : { text: card.capacityNote }) }));
  return wrap;
}

// 「已归档的任务环」：折叠区（标题 · 数量 · 全部完成 X · 已取消 Y），展开后按项目分组，每个任务同款环。
export function buildArchivedRingSection(archived, { isOpen = false, onToggle = () => {}, selection = new Map(), onPick = () => {}, onRetry = null } = {}) {
  const section = node('section', { className: 'pring-archived', attrs: { 'data-archived-rings': '' } });
  if (archived.error) {
    section.appendChild(node('p', { className: 'hint', attrs: { 'data-archive-error': '' }, text: archived.error }));
    if (onRetry) {
      const retry = node('button', { className: 'core-action', text: '重试', attrs: { type: 'button', 'data-archive-retry': '' } });
      retry.addEventListener('click', onRetry);
      section.appendChild(retry);
    }
  }
  const toggle = node('button', { className: 'pring-archived-toggle', attrs: { type: 'button', 'aria-expanded': String(isOpen), 'data-archived-toggle': '' } }, [
    node('span', { className: 'pring-archived-title', ...localizedCoreText(archived.title) }),
    node('span', { className: 'pring-badge', attrs: { 'data-archived-count': '' }, text: String(archived.count) }),
    node('span', { className: 'pring-archived-sub', attrs: { 'data-archived-summary': '' }, text: archived.summary }),
  ]);
  if (archived.scope) toggle.appendChild(node('span', { className: 'pring-archived-scope', text: archived.scope }));
  const body = node('div', { className: 'pring-archived-body', attrs: isOpen ? {} : { hidden: '' } });
  if (!isOpen) body.hidden = true;
  toggle.addEventListener('click', () => onToggle(!isOpen));
  if (isOpen) {
    if (archived.empty) body.appendChild(node('p', { className: 'hint', ...localizedCoreText(archived.empty) }));
    for (const group of archived.groups) {
      const box = node('div', { className: 'pring-archived-group' });
      if (group.name) box.appendChild(node('div', { className: 'pring-archived-group-name', text: group.name }));
      for (const item of group.items) {
        const picked = selection.get(item.key) || '';
        const row = node('article', { className: 'pring-archived-row', attrs: { 'data-archived-ring': item.key } }, [
          node('div', { className: 'pring-head' }, [
            node('strong', { className: 'pring-title', text: item.title }),
            node('span', { className: `pring-badge ${item.reason.kind}`.trim(), text: item.reason.label }),
            node('span', { className: 'pring-pct', text: `${item.percent}%` }),
          ]),
          node('p', { className: 'pring-sub', text: item.source }),
          node('p', { className: 'pring-sub', attrs: { 'data-archive-usage': '' }, text: item.usageText }),
          node('p', { className: 'pring-sub', attrs: { 'data-archive-times': '' }, text: item.times }),
        ]);
        if (item.note) row.appendChild(node('p', { className: 'hint', text: item.note }));
        row.appendChild(buildProgressRing(item, { selectedId: picked, onPick: id => onPick(item.key, id) }));
        const sector = item.nodes.find(n => n.id === picked);
        if (sector) row.appendChild(buildRingNodePanel(sector, item));
        box.appendChild(row);
      }
      body.appendChild(box);
    }
  }
  section.append(toggle, body);
  return section;
}

function makeSection(container, key, title) {
  // 标题为空的区块不渲染标题（总览顶部的四类计数直接显示费用与卡片，不加标题）。
  const card = node('section', { className: 'card core-section', attrs: { 'data-core-section': key } }, title ? [
    node('h3', { text: t(title), attrs: { 'data-core-title': title } }),
  ] : []);
  const body = node('div', { className: 'core-section-body' });
  card.appendChild(body);
  container.appendChild(card);
  return body;
}

function localizedCoreText(key, ...args) {
  return { text: t(key, ...args), attrs: { 'data-core-template': key, 'data-core-args': JSON.stringify(args) } };
}

// ---------- 总览区块顺序（parity-overview，2026-12-02 主人定：以网页端为准）----------
// 网页 public/index.html 的顺序：四类计数 → 项目任务进度 → 四类概览（各最近 5 条）→ 接下来的复查。
// App 独有区块（今日用量、最近动态）按保护清单留在基准四段之后，不打断基准顺序。
const OVERVIEW_SECTIONS = Object.freeze([
  ['counters', ''],
  ['projects', '项目任务进度'],
  ['metrics', '任务概览'],
  ['review', '接下来待复查'],
  ['activity', '最近动态'],
]);

const COUNTER_LABELS = Object.freeze({
  running: '正在运行', retrying: '等待重试', doneToday: '今日完成', attention: '待调度处理',
});

// 注释文案与网页 public/views.mjs renderSummary 同字。
const COUNTER_NOTES = Object.freeze({
  running: 'Agent 正在处理', retrying: '排队或等待下一次尝试', doneToday: '今天已完成的轮次',
  attention: '失联或已停止的任务，调度方按契约自行处理',
});

// 四类计数：前 3 格取 /api/state.totals（Hub 聚合，与网页 formatState 同源同公式：
// 运行=totals.running、等待重试=queued+retrying、今日完成=totals.doneToday）；第 4 格「待调度处理」
// 与下方面板同源同值（totals 无该分组，按面板计数，避免计数与条目对不上）。缺 totals 时如实回落到
// 面板计数，不写死 0 冒充「今天什么都没发生」。
export function overviewCounters(state, groups = []) {
  const totals = state && typeof state.totals === 'object' && !Array.isArray(state.totals) ? state.totals : null;
  const num = value => (value === null || value === undefined || value === '' ? null : (Number.isFinite(Number(value)) ? Number(value) : null));
  const panelCount = id => (groups.find(group => group?.id === id)?.count ?? null);
  const retrying = totals && (num(totals.queued) !== null || num(totals.retrying) !== null)
    ? (num(totals.queued) || 0) + (num(totals.retrying) || 0) : null;
  const values = {
    running: totals ? num(totals.running) : null,
    retrying,
    doneToday: totals ? num(totals.doneToday) : null,
    attention: panelCount('attention'),
  };
  return ['running', 'retrying', 'doneToday', 'attention'].map(id => ({
    id, label: COUNTER_LABELS[id], count: values[id] ?? panelCount(id) ?? 0,
  }));
}

// 项目筛选后的四类计数：与网页 scopedTotals（public/status-sections.mjs）同口径——只汇总所选项目的
// 规则行 totals，不沿用全局 totals。否则选了项目后前 3 格仍是全局数字，与第 4 格、下方四类概览对不上。
export function overviewTotalsFromLines(lines = []) {
  const totals = { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 };
  for (const line of Array.isArray(lines) ? lines : []) {
    const perLine = line?.totals || {};
    for (const key of ['running', 'queued', 'retrying', 'unknown', 'doneToday']) {
      const value = Number(perLine[key]);
      if (Number.isFinite(value)) totals[key] += value;
    }
  }
  return totals;
}

// 项目筛选后的快照：各列表按规则所属项目过滤，state.totals 用已过滤的规则行重新汇总
// （见 overviewTotalsFromLines），保证计数、面板与四类概览同屏同源。
export function filterSnapshotByProject(fullSnapshot, filter, filterModel) {
  const byProject = filterModel.filterByProject;
  const rules = fullSnapshot.rules ? {
    ...fullSnapshot.rules,
    rules: byProject(fullSnapshot.rules.rules || [], filter, item => item?.cwd),
    mobileRules: byProject(fullSnapshot.rules.mobileRules || [], filter),
  } : null;
  const projectByRule = new Map();
  for (const rule of fullSnapshot.rules?.mobileRules || []) projectByRule.set(rule.name, rule.project);
  for (const rule of fullSnapshot.rules?.rules || []) projectByRule.set(rule.name, rule.cwd);
  const lines = fullSnapshot.state
    ? byProject(fullSnapshot.state.lines || [], filter, item => projectByRule.get(item?.name) || '')
    : [];
  const projectUsage = byProject(fullSnapshot.projectUsage?.projects || [], filter, item => item?.project)[0];
  const projectToday = projectUsage?.today;
  const totals = overviewTotalsFromLines(lines);
  if (Number.isInteger(projectUsage?.doneToday)) totals.doneToday = projectUsage.doneToday;
  const state = fullSnapshot.state ? {
    ...fullSnapshot.state,
    ...(projectToday?.billing ? { spending: { today: projectToday } } : {}),
    runs: byProject(fullSnapshot.state.runs || [], filter, item => item?.project || item?.cwd),
    cards: byProject(fullSnapshot.state.cards || [], filter, item => item?.project || item?.cwd),
    lines,
    // 待复查与网页 timersForProject 同口径：按规则所属项目过滤。
    timers: byProject(fullSnapshot.state.timers || [], filter, item => projectByRule.get(item?.rule) || ''),
    totals,
  } : null;
  return {
    ...fullSnapshot,
    rules, state,
    projects: byProject(fullSnapshot.projects || [], filter, item => item?.path || item?.id),
    dagRuns: byProject(fullSnapshot.dagRuns || [], filter),
    serial: fullSnapshot.serial ? { ...fullSnapshot.serial, chains: byProject(fullSnapshot.serial.chains || [], filter), ...(Array.isArray(fullSnapshot.serial.dagRuns) ? { dagRuns: byProject(fullSnapshot.serial.dagRuns, filter) } : {}) } : fullSnapshot.serial,
    archive: Array.isArray(fullSnapshot.archive) ? byProject(fullSnapshot.archive, filter) : fullSnapshot.archive,
    sourceAudits: fullSnapshot.sourceAudits ? {
      active: byProject(fullSnapshot.sourceAudits.active || [], filter, item => item?.project),
      pendingCards: byProject(fullSnapshot.sourceAudits.pendingCards || [], filter, item => item?.project),
      history: byProject(fullSnapshot.sourceAudits.history || [], filter, item => item?.project),
    } : fullSnapshot.sourceAudits,
  };
}

// 待复查到期时间：与网页 formatTime 同格式（月-日 时:分）；非法/缺失给「—」，不编造时间。
function timerAtText(value) {
  const time = Date.parse(String(value ?? ''));
  if (!Number.isFinite(time)) return '—';
  return new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(time));
}

export function mountOverviewSections(container) {
  const refs = {};
  for (const [key, title] of OVERVIEW_SECTIONS) refs[key] = makeSection(container, key, title);
  return refs;
}

// 渲染基准四段 + 末尾 App 独有区块。项目任务进度环依赖挂载期状态（选中的扇区/折叠），
// 由 mount 内的 renderProjects 单独填充，这里只保证区块位置与内容口径。
export function renderOverviewSections(refs, page, snapshot = null) {
  // design:overview-cost-top 今日费用置顶；design:overview-boxes-static 四方框三层（类别名/大数字/注释），不可点击。
  // 四类计数：与下方面板同一份数据，缺状态时整块如实提示「状态数据缺失」，不编造数字。
  refs.counters.replaceChildren();
  if (!page.ready) {
    refs.counters.appendChild(node('p', { className: 'hint', text: t('状态数据缺失') }));
    if (page.error) refs.counters.appendChild(node('p', { className: 'hint', text: page.error }));
  } else {
    const usage = page.usage === '用量未上报' ? t('用量未上报') : (page.usage || t('费用未上报'));
    refs.counters.appendChild(node('p', { className: 'core-cost-top', attrs: { 'data-overview-cost': '' }, text: t('今日{0}', usage) }));
    const grid = node('div', { className: 'core-boxes', attrs: { 'data-overview-boxes': '' } });
    for (const tile of overviewCounters(snapshot?.state, page.metrics?.items || [])) {
      grid.appendChild(node('div', { className: 'core-metric core-box', attrs: { 'data-metric': tile.id } }, [
        node('span', { className: 'core-box-label', text: t(tile.label) }),
        node('strong', { className: 'core-box-value', text: String(tile.count) }),
        node('span', { className: 'core-box-note', text: t(COUNTER_NOTES[tile.id]) }),
      ]));
    }
    refs.counters.appendChild(grid);
  }
  // 四组各自带网页版同款空态文案；待调度处理不等于待用户处理，不升级给用户。
  renderCollection(refs.metrics, page.metrics, group => {
    const box = node('div', { className: 'core-metric', attrs: { 'data-metric': group.id } }, [
      node('strong', { text: t(group.label) }),
      node('span', { className: 'hint', text: t('最近 5 条') }),
    ]);
    if (group.titles?.length) {
      const list = node('ul', { className: 'core-list' });
      for (const title of group.titles) list.appendChild(node('li', { text: title }));
      box.appendChild(list);
    } else {
      box.appendChild(node('p', { className: 'hint', text: t(group.emptyReason || '暂无数据') }));
    }
    if (group.id === 'attention') box.appendChild(node('p', { className: 'hint', text: t('调度方按契约自行处理，不升级给您') }));
    return box;
  });
  // 接下来待复查：与网页 renderTimers 同字段（规则名 / 事项 / 到期时间）、同空态；
  // 无定时器时区块保留并如实空态，不隐藏。
  const timers = Array.isArray(snapshot?.state?.timers) ? snapshot.state.timers : [];
  refs.review.replaceChildren();
  if (!timers.length) {
    refs.review.appendChild(node('p', { className: 'hint', text: t('没有等待到期的复查。') }));
  } else {
    for (const timer of timers) {
      refs.review.appendChild(node('div', { className: 'core-item' }, [
        node('strong', { text: String(timer?.rule ?? '').trim() || '未命名' }),
        node('span', {
          className: 'core-meta',
          text: [String(timer?.about ?? timer?.key ?? '').trim(), timerAtText(timer?.at)].filter(Boolean).join(' · '),
        }),
      ]));
    }
  }
  renderCollection(refs.activity, page.activity, item => node('div', { className: 'core-item' }, [
    node('strong', { text: item.title }),
    node('span', { className: 'core-meta', text: [item.statusLabel, item.at].filter(Boolean).join(' · ') }),
  ]));
}

function makeBanner(container, onRetry) {
  const banner = node('div', { className: 'core-banner', attrs: { hidden: '' } });
  const message = node('span', { className: 'core-banner-text' });
  const retry = node('button', { type: 'button', className: 'core-retry', text: '重试' });
  retry.addEventListener('click', () => { void onRetry(); });
  banner.append(message, retry);
  container.appendChild(banner);
  return {
    show(text) { message.textContent = String(text || '读取失败'); banner.hidden = false; },
    clear() { banner.hidden = true; message.textContent = ''; },
  };
}

function renderCollection(container, collection, itemNode) {
  container.replaceChildren();
  if (!collection || collection.empty) {
    container.appendChild(node('p', { className: 'hint', text: collection?.reason || '暂无数据' }));
    return;
  }
  for (const item of collection.items) container.appendChild(itemNode(item));
}

const LABELS = { run: '运行', pause: '暂停', resume: '恢复' };
const TODO_DRAFT_PREFIX = 'nomoto-todo-draft:';
const EDITABLE_TAGS = new Set(['TEXTAREA', 'INPUT', 'SELECT']);

function reconcileKeyedChildren(container, desiredNodes, pinnedSet) {
  if (!pinnedSet || pinnedSet.size === 0) {
    container.replaceChildren(...desiredNodes);
    return;
  }
  const desiredSet = new Set(desiredNodes);
  for (const child of [...(container.children || [])]) {
    if (!desiredSet.has(child)) {
      if (typeof child.remove === 'function') child.remove();
      else container.removeChild(child);
    }
  }
  for (let i = 0; i < desiredNodes.length; i += 1) {
    const cur = desiredNodes[i];
    if (pinnedSet.has(cur) && cur.parentElement === container) continue;
    let anchor = null;
    for (let j = i + 1; j < desiredNodes.length; j += 1) {
      if (pinnedSet.has(desiredNodes[j]) && desiredNodes[j].parentElement === container) {
        anchor = desiredNodes[j];
        break;
      }
    }
    if (anchor) container.insertBefore(cur, anchor);
    else container.appendChild(cur);
  }
}
// 视图模型的 quickActions id → createSessionsWrite 的写方法；语义与网页版一致。
const CARD_QUICK_METHOD = Object.freeze({
  'mark-handled': 'markHandled',
  resolve: 'resolveCard',
  'delegate-return': 'delegateCard',
});

/** 页面挂载点。ctx 含 client / state / hooks；跨页互调一律走 ctx.hooks。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const modelPromise = loadViewModel();
  const filterPromise = loadFilterModel();
  if (!modelPromise || !filterPromise) return;

  const drafts = new Map();
  const refs = {};
  const banners = [];
  const composingSet = new Set();
  let pressTarget = null;
  let voiceUnavailable = false;

  const trackComposing = el => {
    if (!el) return;
    el.addEventListener('compositionstart', () => { composingSet.add(el); });
    el.addEventListener('compositionend', () => { composingSet.delete(el); });
  };
  document.addEventListener('compositionstart', event => { if (event?.target) composingSet.add(event.target); }, true);
  document.addEventListener('compositionend', event => { if (event?.target) composingSet.delete(event.target); }, true);
  document.addEventListener('pointerdown', event => { pressTarget = event?.target || null; }, true);
  document.addEventListener('pointerup', () => { pressTarget = null; }, true);
  document.addEventListener('pointercancel', () => { pressTarget = null; }, true);
  document.addEventListener('pointerleave', event => { if (!event?.relatedTarget) pressTarget = null; }, true);
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', () => { pressTarget = null; composingSet.clear(); });
    window.addEventListener('autoloop:voice-unavailable', () => {
      voiceUnavailable = true;
      for (const btn of document.querySelectorAll?.('#page-todos [data-voice-trigger]') || []) btn.hidden = true;
    });
  }

  const containsNode = (container, target) => Boolean(container && target && (container === target || container.contains?.(target)));
  const hasCardLiveInteraction = container => {
    if (!container) return false;
    if (container.querySelector?.('[data-inline-prompt]')) return true;
    if (ctx.hooks?.isVoiceActive?.(container)) return true;
    for (const target of composingSet) if (containsNode(container, target)) return true;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && containsNode(container, active)) {
      const tag = String(active.tagName || active.tag || '').toUpperCase();
      if (EDITABLE_TAGS.has(tag) || active.isContentEditable) return true;
    }
    if (pressTarget && containsNode(container, pressTarget)) return true;
    return false;
  };

  const getDraftStorage = () => {
    try { return typeof window !== 'undefined' ? window.sessionStorage : null; } catch { return null; }
  };
  const currentConsoleOrigin = () => String(
    ctx.client?.origin
    || ctx.hooks?.consoles?.current?.()
    || (typeof window !== 'undefined' ? (window.AutoloopConsoleBase || window.location?.origin || '') : ''),
  ).trim().replace(/\/+$/, '');
  const todoDraftKey = cardId => `${TODO_DRAFT_PREFIX}${currentConsoleOrigin()}:${String(cardId)}`;

  function readTodoDraft(cardId) {
    const id = String(cardId);
    const storage = getDraftStorage();
    if (storage) {
      try {
        const raw = storage.getItem(todoDraftKey(id));
        if (typeof raw === 'string' && raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            return {
              text: String(parsed.text ?? ''),
              choice: Number.isInteger(parsed.choice) ? parsed.choice : null,
            };
          }
        }
      } catch { /* 非法缓存回退内存 */ }
    }
    const mem = drafts.get(id);
    if (mem && typeof mem === 'object') return { text: String(mem.text ?? ''), choice: Number.isInteger(mem.choice) ? mem.choice : null };
    if (typeof mem === 'string') return { text: mem, choice: null };
    return { text: '', choice: null };
  }

  function clearTodoDraft(cardId) {
    const id = String(cardId);
    drafts.delete(id);
    const storage = getDraftStorage();
    if (storage) {
      try { storage.removeItem(todoDraftKey(id)); } catch { /* 忽略存储异常 */ }
    }
  }

  function writeTodoDraft(cardId, { text = '', choice = null } = {}) {
    const id = String(cardId);
    const normalized = {
      text: String(text ?? ''),
      choice: Number.isInteger(choice) ? choice : null,
    };
    if (!normalized.text && normalized.choice === null) {
      clearTodoDraft(id);
      return;
    }
    drafts.set(id, normalized);
    const storage = getDraftStorage();
    if (storage) {
      try { storage.setItem(todoDraftKey(id), JSON.stringify(normalized)); } catch { /* 存储满时保内存 */ }
    }
  }

  function listDraftKeys(storage) {
    const keys = new Set();
    if (!storage) return keys;
    try {
      const len = Number(storage.length) || 0;
      for (let i = 0; i < len; i += 1) {
        const k = storage.key?.(i);
        if (typeof k === 'string') keys.add(k);
      }
      for (const k of Object.keys(storage)) keys.add(k);
    } catch { /* ignore */ }
    return keys;
  }

  function clearTodoDrafts(targetOrigin = '') {
    const norm = String(targetOrigin || '').trim().replace(/\/+$/, '');
    const prefix = norm ? `${TODO_DRAFT_PREFIX}${norm}:` : TODO_DRAFT_PREFIX;
    if (!norm || norm === currentConsoleOrigin()) drafts.clear();
    const storage = getDraftStorage();
    for (const k of listDraftKeys(storage)) {
      if (k.startsWith(prefix)) {
        try { storage.removeItem(k); } catch { /* ignore */ }
      }
    }
  }

  function hasAnyTodoDraft() {
    if (drafts.size > 0) return true;
    const prefix = `${TODO_DRAFT_PREFIX}${currentConsoleOrigin()}:`;
    const storage = getDraftStorage();
    for (const k of listDraftKeys(storage)) if (k.startsWith(prefix)) return true;
    return false;
  }

  const overviewEl = document.getElementById('page-core');
  const rulesEl = document.getElementById('page-rules');
  const runsEl = document.getElementById('page-rounds');
  const todosEl = document.getElementById('page-todos');
  if (!overviewEl || !rulesEl || !runsEl || !todosEl) return;

  let reload = () => {};
  banners.push(makeBanner(overviewEl, () => reload()));
  banners.push(makeBanner(rulesEl, () => reload()));
  banners.push(makeBanner(runsEl, () => reload()));
  banners.push(makeBanner(todosEl, () => reload()));

  // 总览区块按网页顺序创建（四类计数 → 项目进度 → 四类概览 → 待复查），App 独有区块置末尾。
  Object.assign(refs, mountOverviewSections(overviewEl));
  // 项目任务进度右上角「源码优化体检」总入口（project-source-audit）：与网页端位置一致，联动顶栏项目筛选。
  const projectsSection = overviewEl.querySelector?.('[data-core-section="projects"]');
  const projectsHeading = projectsSection?.querySelector?.('h3');
  const auditModalHost = node('div', { className: 'source-audit-modal-host', attrs: { 'data-source-audit-modal': '', hidden: '' } });
  if (projectsSection && projectsHeading) {
    const headRow = node('div', { className: 'projects-section-head' });
    headRow.style.display = 'flex';
    headRow.style.alignItems = 'center';
    headRow.style.justifyContent = 'space-between';
    headRow.style.gap = '8px';
    headRow.style.flexWrap = 'wrap';
    const auditBtn = node('button', {
      type: 'button',
      className: 'core-action primary source-audit-entry',
      attrs: { 'data-action': 'open-source-audit' },
      text: '🔍 源码优化体检',
    });
    auditBtn.style.background = '#12805c';
    auditBtn.style.borderColor = '#0e6a4c';
    auditBtn.style.color = '#fff';
    auditBtn.addEventListener('click', () => { openAuditSheet(); });
    projectsSection.insertBefore(headRow, projectsHeading);
    headRow.append(projectsHeading, auditBtn);
    projectsSection.insertBefore(auditModalHost, refs.projects);
  }
  refs.rules = makeSection(rulesEl, 'rules', '调度规则');
  refs.runs = makeSection(runsEl, 'runs', '执行轮次');
  refs.todos = makeSection(todosEl, 'todos', '待我处理');
  refs.authorize = makeSection(todosEl, 'authorize', '执行授权');

  let write = null;
  const pendingWriteReasons = new Map();
  const queueWriteReason = (pathname, reason) => {
    if (!pathname || typeof reason !== 'string' || !reason) return () => {};
    const list = pendingWriteReasons.get(pathname) || [];
    const entry = { reason, consumed: false };
    list.push(entry);
    pendingWriteReasons.set(pathname, list);
    return () => {
      if (entry.consumed) return;
      const cur = pendingWriteReasons.get(pathname);
      if (!cur) return;
      const next = cur.filter(item => item !== entry);
      if (next.length) pendingWriteReasons.set(pathname, next);
      else pendingWriteReasons.delete(pathname);
    };
  };
  const takeWriteReason = url => {
    try {
      const pathname = new URL(String(url), currentConsoleOrigin() || 'https://localhost').pathname;
      const list = pendingWriteReasons.get(pathname);
      if (!list?.length) return null;
      const entry = list.shift();
      entry.consumed = true;
      if (!list.length) pendingWriteReasons.delete(pathname);
      return entry.reason;
    } catch { return null; }
  };
  const writeFetchImpl = async (url, init) => {
    const request = (typeof window !== 'undefined' && typeof window.fetch === 'function')
      ? window.fetch.bind(window)
      : (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    if (!request) throw new Error('无法连接控制台，操作未提交，请重试');
    const reasonOverride = takeWriteReason(url);
    if (reasonOverride && typeof init?.body === 'string') {
      try {
        const parsed = JSON.parse(init.body);
        if (parsed && typeof parsed === 'object') {
          return request(url, { ...init, body: JSON.stringify({ ...parsed, reason: reasonOverride }) });
        }
      } catch { /* keep original body */ }
    }
    return request(url, init);
  };
  // 三操作的写客户端按需加载；只解析一次，失败留给按钮点击时就地报错，不阻塞回答链路。
  let cardWritePromise = null;
  const getCardWrite = () => {
    if (!cardWritePromise) {
      cardWritePromise = loadCardWrite()
        .then(model => (model && typeof model.createSessionsWrite === 'function'
          ? model.createSessionsWrite(ctx.client, { fetchImpl: writeFetchImpl, translate: t })
          : null))
        .catch(() => null);
    }
    return cardWritePromise;
  };
  // 退回调度成功的提示放在待办页容器上：renderCurrent 只重建各 section body，不碰这里，
  // 所以卡片离开待办后提示仍在，满足「已退回调度，等待代理结论」的可见性。
  const quickNotice = node('div', { className: 'hint', attrs: { 'data-card-quick-notice': '', hidden: '' } });
  todosEl.appendChild(quickNotice);
  // 本机刚回答成功的卡：Hub 状态重读前也不再显示（失败不进此集合，卡与选项原样保留）。
  const answeredIds = new Set();
  const decidedAuditIds = new Set();
  const designGateStates = new Map(); // auditId -> { handoff, creating: false, error: '' }
  const auditDecisionFailures = new Map(); // auditId -> server error payload (code, designHandoff)

  function normalizeDesignHandoff(raw, item) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const auditChainId = String(src.auditChainId || item?.id || '').trim();
    const project = String(src.project || item?.project || '').trim();
    const items = Array.isArray(src.items)
      ? src.items.map(entry => ({
        title: String(entry?.title || '界面优化项').trim(),
        files: Array.isArray(entry?.files) ? entry.files.map(f => String(f || '').trim()).filter(Boolean) : [],
      })).filter(entry => entry.title || entry.files.length)
      : [];
    const files = Array.isArray(src.files)
      ? src.files.map(f => String(f || '').trim()).filter(Boolean)
      : [...new Set(items.flatMap(entry => entry.files))];
    const prompt = typeof src.prompt === 'string' && src.prompt.trim() ? src.prompt.trim() : '';
    return { project, auditChainId, items, files, prompt };
  }

  function buildDesignGatePrompt(handoff) {
    if (handoff?.prompt) return handoff.prompt;
    const chainId = handoff?.auditChainId || '本次体检';
    const items = Array.isArray(handoff?.items) ? handoff.items : [];
    const files = Array.isArray(handoff?.files) ? handoff.files : [];
    const lines = items.map(entry => `- ${entry.title}${entry.files?.length ? `（${entry.files.join('、')}）` : ''}`);
    return [
      `请为源码优化体检 ${chainId} 中涉及界面的优化项出设计基线并请我确认：`,
      ...(lines.length ? lines : [`- 界面优化项（${files.join('、') || '界面文件'}）`]),
      '确认后回到体检卡片再次批准，不用重做体检。',
    ].join('\n');
  }
  // 统一「卡已答」状态源（sessions 功能模块，2026-11-26 review P2-1）：
  // 在会话窗办结的卡，待办列表与角标同源收起；状态源变化时立即重渲染，不等切页或下拉刷新。
  let answeredSource = null;
  const currentHiddenIds = () => {
    const hidden = new Set([...answeredIds, ...decidedAuditIds]);
    for (const id of answeredSource?.locallyAnsweredIds?.() || []) hidden.add(String(id));
    return hidden;
  };
  if (ctx.hooks) {
    ctx.hooks.todos = {
      ...(ctx.hooks.todos && typeof ctx.hooks.todos === 'object' ? ctx.hooks.todos : {}),
      hiddenIds: () => currentHiddenIds(),
      sourceAudits: () => fullSnapshot?.sourceAudits || null,
      clearDrafts: origin => clearTodoDrafts(origin),
      hasDrafts: () => hasAnyTodoDraft(),
    };
  }
  void loadCardWrite().then(model => {
    if (!model || typeof model.onLocallyAnsweredChange !== 'function') return;
    answeredSource = model;
    model.onLocallyAnsweredChange(() => renderCurrent());
  }).catch(() => null);

  // 另一处已办结（幂等成功）时给轻提示；真成功无提示，真失败走各自的错误分支。
  async function showHandledNotice(result, item) {
    const model = await loadCardWrite().catch(() => null);
    const notice = model?.buildCardAnsweredNotice?.(result, item);
    if (!notice) return;
    quickNotice.textContent = notice.text;
    quickNotice.hidden = false;
  }

  function openInlinePrompt(hostBox, { kind, label, placeholder, confirmText, onConfirm }) {
    const existing = hostBox.querySelector?.('[data-inline-prompt]');
    if (existing) {
      if (existing.getAttribute('data-inline-prompt') === kind) {
        existing.querySelector?.('input')?.focus?.();
        return;
      }
      existing.remove?.();
    }
    const sheet = node('div', { className: 'core-inline-prompt', attrs: { 'data-inline-prompt': kind } });
    const titleEl = node('p', { className: 'core-meta' }, [node('strong', localizedCoreText(label))]);
    const input = node('input', {
      className: 'core-inline-prompt-input',
      attrs: { type: 'text', 'data-inline-prompt-input': '', placeholder: t(placeholder || ''), 'data-core-placeholder-key': placeholder || '' },
    });
    trackComposing(input);
    const actions = node('div', { className: 'core-actions' });
    const cancelLabel = localizedCoreText('取消');
    const confirmLabel = localizedCoreText(confirmText);
    const cancelBtn = node('button', { type: 'button', className: 'core-action', ...cancelLabel, attrs: { ...cancelLabel.attrs, 'data-inline-prompt-cancel': '' } });
    const confirmBtn = node('button', { type: 'button', className: 'core-action primary', ...confirmLabel, attrs: { ...confirmLabel.attrs, 'data-inline-prompt-confirm': '' } });
    const closeSheet = () => { composingSet.delete(input); sheet.remove ? sheet.remove() : hostBox.removeChild(sheet); };
    const submitSheet = async () => {
      if (confirmBtn.disabled) return;
      confirmBtn.disabled = true;
      cancelBtn.disabled = true;
      const ok = await onConfirm(input.value.trim());
      if (ok !== false) closeSheet();
      else { confirmBtn.disabled = false; cancelBtn.disabled = false; }
    };
    cancelBtn.addEventListener('click', closeSheet);
    confirmBtn.addEventListener('click', () => { void submitSheet(); });
    input.addEventListener('keydown', event => {
      if (event.key === 'Escape') { event.preventDefault(); closeSheet(); }
      else if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void submitSheet(); }
    });
    actions.append(cancelBtn, confirmBtn);
    sheet.append(titleEl, input, actions);
    hostBox.appendChild(sheet);
    input.focus?.();
  }

  async function answer(item, payload, submit, errorNode) {
    submit.disabled = true;
    errorNode.hidden = true;
    try {
      const result = await write.answerCard(item.id, payload);
      clearTodoDraft(item.id);
      await showHandledNotice(result, item);
      // 回答成功即隐藏该卡并同步角标，不等重读往返；重读到 Hub 已结案后自然不再出现。
      answeredIds.add(String(item.id));
      renderCurrent();
      await reload();
    } catch (error) {
      if (error?.status === 409 && error?.idempotent === true) {
        clearTodoDraft(item.id);
        await showHandledNotice(error, item);
        answeredIds.add(String(item.id));
        renderCurrent();
        await reload();
        return;
      }
      const msg = String(error?.message || '');
      const offline = (typeof navigator !== 'undefined' && navigator.onLine === false)
        || ctx.state?.connection === 'offline'
        || (!error?.status && /无法连接控制台|网络|offline|Failed to fetch/i.test(msg));
      errorNode.textContent = offline
        ? '网络暂未恢复，草稿已原地保留，恢复连接后点一次即可发出'
        : (msg || '提交失败，请重试');
      errorNode.hidden = false;
      submit.disabled = false; // 失败保留草稿与选项，允许原样重试
    }
  }

  // 决策卡三内置操作：已处理/结案复用 resolve 端点、退回调度走 card-delegate 事务。
  // 成功沿用 fix4 闭环隐藏卡并刷新；失败就地报错、按钮复原，卡与选项原样保留可重试。
  async function quickAction(item, action, button, errorNode) {
    button.disabled = true;
    errorNode.hidden = true;
    quickNotice.hidden = true;
    const cancelReason = action.id === 'resolve' && typeof action.reason === 'string' && action.reason
      ? queueWriteReason(`/api/mobile/cards/${encodeURIComponent(String(item.id ?? '').trim())}/resolve`, action.reason)
      : () => {};
    try {
      const client = await getCardWrite();
      if (!client || typeof client[action.method] !== 'function') throw new Error('操作通道不可用，请刷新后重试');
      const result = await client[action.method](item.id);
      clearTodoDraft(item.id);
      if (action.id !== 'delegate-return') await showHandledNotice(result, item);
      answeredIds.add(String(item.id));
      if (action.id === 'delegate-return') {
        quickNotice.textContent = `${item.title ? `${item.title}：` : ''}已退回调度，等待代理结论`;
        quickNotice.hidden = false;
      }
      renderCurrent();
      await reload();
      return true;
    } catch (error) {
      errorNode.textContent = String(error?.message || '操作失败，请重试');
      errorNode.hidden = false;
      button.disabled = false;
      return false;
    } finally {
      cancelReason();
    }
  }

  async function ruleAction(rule, action, button, errorNode, reason = '') {
    button.disabled = true;
    errorNode.hidden = true;
    const cancelReason = action === 'pause' && reason
      ? queueWriteReason(`/api/mobile/rules/${encodeURIComponent(String(rule.id))}/pause`, reason)
      : () => {};
    try {
      await write.ruleAction(rule.id, action);
      await reload();
      return true;
    } catch (error) {
      errorNode.textContent = String(error?.message || '操作失败，请重试');
      errorNode.hidden = false;
      button.disabled = false;
      return false;
    } finally {
      cancelReason();
    }
  }

  // 项目任务进度（fix6，2026-11-26 主人定）：与网页版同内容同形式——串行链与活跃并行 DAG 都是节点环，
  // 点扇区切换下方节点详情，底部费用汇总条；已归档任务收进「已归档的任务环」，展开后同款环。
  const ringSelection = new Map();
  const archivedSelection = new Map();
  let archivedOpen = false;

  function openDagDetail(detail) {
    const select = ctx.hooks?.selectTab || window.AutoloopNav?.selectTab;
    if (typeof select === 'function') select('dag');
    window.dispatchEvent(new CustomEvent('autoloop:dag-pick', { detail }));
  }

  let auditClient = null;
  let pendingAuditDecisionExtra = null;
  const auditSelectedFindings = new Map();
  const getAuditClient = () => {
    if (!auditClient && coreModel && typeof coreModel.createSourceAuditClient === 'function') {
      const request = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null;
      const baseClient = coreModel.createSourceAuditClient(ctx.client, request ? {
        fetchImpl: async (url, init) => {
          let nextInit = init;
          const match = /\/source-audits\/([^/]+)\/decision$/.exec(String(url));
          if (match && pendingAuditDecisionExtra && init?.body) {
            try {
              const parsedBody = JSON.parse(String(init.body));
              nextInit = { ...init, body: JSON.stringify({ ...parsedBody, ...pendingAuditDecisionExtra }) };
            } catch { /* keep original body */ }
            pendingAuditDecisionExtra = null;
          }
          const response = await request(url, nextInit);
          if (!response.ok && match) {
            const auditId = decodeURIComponent(match[1]);
            const origJson = response.json.bind(response);
            response.json = async () => {
              const data = await origJson();
              if (data && typeof data === 'object') auditDecisionFailures.set(auditId, data);
              return data;
            };
          }
          return response;
        },
      } : {});
      auditClient = {
        ...baseClient,
        decide(id, action, extra = null) {
          pendingAuditDecisionExtra = extra && typeof extra === 'object' ? extra : null;
          return baseClient.decide(id, action);
        },
      };
    }
    return auditClient;
  };

  function openAuditSheet() {
    auditModalHost.replaceChildren();
    const projects = Array.isArray(fullSnapshot?.projects) ? fullSnapshot.projects : [];
    const box = node('div', { className: 'core-card source-audit-sheet', attrs: { 'data-audit-sheet': '' } });
    box.style.margin = '10px 0';
    box.style.border = '1px solid #12805c';
    box.appendChild(node('strong', { text: '发起后台源码优化体检（免开会话）' }));
    const select = node('select', { className: 'audit-project-select', attrs: { 'aria-label': '目标项目', 'data-audit-project': '' } });
    select.style.width = '100%';
    select.style.margin = '8px 0';
    for (const p of projects) {
      const val = p.path || p.id || '';
      if (!val) continue;
      const opt = node('option', { text: p.name || p.label || val, attrs: { value: val } });
      select.appendChild(opt);
    }
    const preferred = activeFilter && !activeFilter.isAll ? (activeFilter.selectedId || '') : '';
    if (preferred && projects.some(p => (p.path || p.id) === preferred)) select.value = preferred;
    const dirsWrap = node('div', { className: 'audit-dirs' });
    dirsWrap.style.display = 'flex';
    dirsWrap.style.flexWrap = 'wrap';
    dirsWrap.style.gap = '6px';
    dirsWrap.style.margin = '6px 0';
    const dirInputs = [];
    for (const [val, label, checked] of [['speed', '提速', true], ['cost', '降本（省额度）', true], ['slim', '代码瘦身', true], ['architecture', '架构瓶颈全面排查', false]]) {
      const cb = node('input', { attrs: { type: 'checkbox', value: val } });
      cb.checked = checked;
      dirInputs.push(cb);
      const chip = node('label', {}, [cb, document.createTextNode(` ${label}`)]);
      chip.style.fontSize = '12px';
      dirsWrap.appendChild(chip);
    }
    const noteInput = node('input', { attrs: { type: 'text', placeholder: '补充说明（可选）', 'data-audit-note': '' } });
    noteInput.style.width = '100%';
    noteInput.style.margin = '6px 0';
    const errNode = node('p', { className: 'status error', attrs: { hidden: '' } });
    const actions = node('div', { className: 'core-actions' });
    const cancelBtn = node('button', { type: 'button', className: 'core-action', text: '取消' });
    cancelBtn.addEventListener('click', () => { auditModalHost.hidden = true; });
    const startBtn = node('button', { type: 'button', className: 'core-action primary', attrs: { 'data-action': 'start-source-audit' }, text: '启动后台体检' });
    startBtn.disabled = !projects.length;
    startBtn.addEventListener('click', async () => {
      startBtn.disabled = true;
      errNode.hidden = true;
      try {
        const client = getAuditClient();
        if (!client) throw new Error('体检通道未就绪，请刷新后重试');
        const directions = dirInputs.filter(cb => cb.checked).map(cb => cb.value);
        await client.start({ project: select.value, directions, note: noteInput.value.trim() });
        auditModalHost.hidden = true;
        await reload();
      } catch (error) {
        errNode.textContent = String(error?.message || '启动失败');
        errNode.hidden = false;
        startBtn.disabled = false;
      }
    });
    actions.append(cancelBtn, startBtn);
    box.append(select, dirsWrap, noteInput, errNode, actions);
    auditModalHost.appendChild(box);
    auditModalHost.hidden = false;
  }

  function renderProjects(progress, sourceAudits = { active: [], pendingCards: [], history: [] }) {
    refs.projects.replaceChildren();
    if (!progress) {
      refs.projects.appendChild(node('p', { className: 'hint', text: '正在读取项目任务进度…' }));
      return;
    }
    const activeAudits = Array.isArray(sourceAudits?.active) ? sourceAudits.active : [];
    const historyAudits = Array.isArray(sourceAudits?.history) ? sourceAudits.history : [];
    for (const audit of activeAudits) {
      const card = node('div', { className: 'core-card source-audit-card', attrs: { 'data-source-audit': audit.id, 'data-audit-status': 'active' } }, [
        node('strong', localizedCoreText('后台源码优化体检 · {0}', audit.projectLabel || audit.project || '')),
        node('p', { className: 'core-meta', ...localizedCoreText('后台只读体检中 · 第 {0}/{1} 轮', audit.round || 1, audit.maxRounds || 2) }),
      ]);
      for (const step of audit.steps || []) {
        const icon = step.state === 'done' ? '✓' : step.state === 'now' ? '●' : '○';
        card.appendChild(node('p', { className: 'hint', text: `${icon} ${step.label}${step.detail ? ` · ${step.detail}` : ''}` }));
      }
      refs.projects.appendChild(card);
    }
    if (progress.empty && !activeAudits.length) refs.projects.appendChild(node('p', { className: 'hint', attrs: { 'data-ring-empty': '' }, text: progress.reason }));
    for (const card of progress.cards) {
      refs.projects.appendChild(buildProjectRingCard(card, {
        selectedId: ringSelection.get(card.key) || '',
        defaultId: card.defaultId || '',
        onPick: id => { ringSelection.set(card.key, id); renderCurrent(); },
        onDagDetail: openDagDetail,
      }));
    }
    if (historyAudits.length) {
      const details = node('details', { className: 'source-audit-history', attrs: { 'data-source-audit-history': '' } }, [
        node('summary', localizedCoreText('查看最近源码体检历史（已归档） · {0} 条', historyAudits.length)),
      ]);
      for (const item of historyAudits) {
        const project = item.projectLabel || item.project || '';
        const [key, ...args] = item.archivedSilent || item.approvalState === 'archived-silent'
          ? ['{0} · 静默归档（无高价值发现，不进待办）', project]
          : item.approvalState === 'approved'
            ? (item.dagRunId || item.planId
                ? ['{0} · 已批准建 DAG（{1}）', project, item.dagRunId || item.planId]
                : ['{0} · 已批准建 DAG（已启动）', project])
            : item.approvalState === 'dismissed'
              ? ['{0} · 已归档（暂不改动）', project]
              : item.error ? ['{0} · 异常：{1}', project, item.error] : ['{0} · 异常：未完成', project];
        const localized = localizedCoreText(key, ...args);
        details.appendChild(node('p', { className: 'hint', ...localized, attrs: { ...localized.attrs, 'data-audit-history-id': item.id } }));
      }
      refs.projects.appendChild(details);
    }
    if (!progress.archived.hidden) {
      refs.projects.appendChild(buildArchivedRingSection(progress.archived, {
        isOpen: archivedOpen,
        onToggle: open => { archivedOpen = open; renderCurrent(); },
        selection: archivedSelection,
        onPick: (key, id) => { archivedSelection.set(key, archivedSelection.get(key) === id ? '' : id); renderCurrent(); },
        onRetry: () => { void reload(); },
      }));
    }
  }

  let lastOverview = null;
  function renderOverview(page, snapshot) {
    lastOverview = { page, snapshot };
    // 计数与面板必须用同一份（筛选后的）快照：传全局快照会让选了项目的用户看到全局数字。
    renderOverviewSections(refs, { ...page, usage: coreModel.overviewUsage(snapshot, t) }, snapshot);
    // 项目任务进度：串行链 + 活跃并行 DAG + 后台源码体检同面板呈现；视图模型未就绪时如实提示。
    renderProjects(page.projectProgress, page.sourceAudits);
  }

  onLangChange(() => {
    for (const item of refs.projects.querySelectorAll('[data-chip-cost]')) {
      const usage = JSON.parse(item.getAttribute('data-chip-cost'));
      item.textContent = localizedTodayCost(usage);
    }
    for (const item of refs.projects.querySelectorAll('[data-chain-usage]')) item.textContent = localizedChainUsage(JSON.parse(item.getAttribute('data-chain-usage')));
    for (const item of refs.projects.querySelectorAll('[data-ring-pointer-text]')) {
      const { mode, title, status, dag } = JSON.parse(item.getAttribute('data-ring-pointer-text'));
      const label = statusText(status);
      item.textContent = mode === 'waiting' ? t('{0}：{1}', label || t('等待'), title) : t('进行中：{0}（{1}）', title, label);
    }
    for (const item of refs.projects.querySelectorAll('[data-dag-card-text]')) {
      const { kind, details } = JSON.parse(item.getAttribute('data-dag-card-text'));
      item.textContent = dagCardText(kind, details);
    }
    for (const item of refs.projects.querySelectorAll('[data-ring-value]')) {
      const { kind, value, suffix = '' } = JSON.parse(item.getAttribute('data-ring-value'));
      item.textContent = ringValue(kind, value) + suffix;
    }
    for (const item of refs.projects.querySelectorAll('[data-serial-subtitle]')) item.textContent = serialSubtitle(JSON.parse(item.getAttribute('data-serial-subtitle')));
    for (const item of refs.projects.querySelectorAll('[data-serial-group]')) { const { label, count } = JSON.parse(item.getAttribute('data-serial-group')); item.textContent = t('{0} · {1} 个节点', t(label), count); }
    for (const item of refs.projects.querySelectorAll('[data-serial-row]')) item.textContent = serialRowText(JSON.parse(item.getAttribute('data-serial-row')));
    for (const item of refs.projects.querySelectorAll('[data-serial-usage]')) item.textContent = serialUsageText(JSON.parse(item.getAttribute('data-serial-usage')));
    for (const item of refs.projects.querySelectorAll('[data-ring-node-usage]')) item.textContent = formatDagUsage(JSON.parse(item.getAttribute('data-ring-node-usage')), t);
    for (const title of document.querySelectorAll('[data-core-title]')) title.textContent = t(title.getAttribute('data-core-title'));
    for (const container of [refs.projects, refs.todos, refs.rules]) {
      for (const item of container.querySelectorAll('[data-core-template]')) {
        item.textContent = t(item.getAttribute('data-core-template'), ...JSON.parse(item.getAttribute('data-core-args')));
      }
      for (const input of container.querySelectorAll('[data-core-placeholder-key]')) {
        input.setAttribute('placeholder', t(input.getAttribute('data-core-placeholder-key')));
      }
    }
    for (const item of refs.projects.querySelectorAll('[data-core-aria-template]')) {
      item.setAttribute('aria-label', t(item.getAttribute('data-core-aria-template'), ...JSON.parse(item.getAttribute('data-core-aria-args'))));
    }
    for (const item of refs.projects.querySelectorAll('[data-core-segment]')) {
      const { title, status: rawStatus, inner, selected, dag } = JSON.parse(item.getAttribute('data-core-segment'));
      const status = statusText(rawStatus);
      const progress = innerProgressText(inner);
      item.setAttribute('aria-label', t('{0}，{1}，{2}{3}', title, status, progress, selected ? t('，当前选中') : ''));
      const tip = item.querySelector('title');
      if (tip) tip.textContent = `${title} · ${status} · ${progress}`;
    }
    for (const item of refs.projects.querySelectorAll('[data-core-inner-progress]')) {
      item.textContent = t('{0}（未上报实测，按状态推导）', innerProgressText(JSON.parse(item.getAttribute('data-core-inner-progress'))));
    }
    if (lastOverview) renderOverviewSections(refs, { ...lastOverview.page, usage: coreModel.overviewUsage(lastOverview.snapshot, t) }, lastOverview.snapshot);
  });

  function renderRules(page) {
    const existingByName = new Map();
    for (const el of refs.rules.children || []) {
      const name = el.getAttribute?.('data-rule-name');
      if (name) existingByName.set(name, el);
    }
    if (!page?.items || page.items.empty) {
      const pinned = new Set();
      const kept = [];
      for (const el of existingByName.values()) {
        if (hasCardLiveInteraction(el)) { pinned.add(el); kept.push(el); }
      }
      if (kept.length) { reconcileKeyedChildren(refs.rules, kept, pinned); return; }
      refs.rules.replaceChildren(node('p', { className: 'hint', text: page?.items?.reason || '暂无数据' }));
      return;
    }
    const pinned = new Set();
    const desired = page.items.items.map(rule => {
      const prev = existingByName.get(String(rule.name || ''));
      if (prev && hasCardLiveInteraction(prev)) { pinned.add(prev); return prev; }
      const box = node('div', { className: 'core-card', attrs: { 'data-rule-name': rule.name } }, [
        node('strong', { text: rule.name }),
        node('p', { className: 'core-meta', text: [rule.projectLabel, rule.agentLabel || rule.agent, rule.trigger].filter(Boolean).join(' · ') }),
        node('p', { className: `core-status ${rule.statusKind || ''}`, ...localizedCoreText(rule.statusLabel) }),
      ]);
      if (rule.statusDetail) box.appendChild(node('p', { className: 'hint', text: rule.statusDetail }));
      const errorNode = node('p', { className: 'status error', attrs: { hidden: '' } });
      const actions = node('div', { className: 'core-actions' });
      for (const action of ['run', 'pause', 'resume']) {
        if (!(rule.actions || []).includes(action)) continue;
        const actionLabel = localizedCoreText(LABELS[action]);
        const button = node('button', {
          type: 'button', className: 'core-action', ...actionLabel, attrs: { ...actionLabel.attrs, 'data-rule-action': action },
        });
        // 规则状态未知或整页数据缺失时禁用，不把「未就绪」伪装成可执行。
        const ready = page.ready && rule.statusKnown !== false;
        button.disabled = !ready;
        if (!ready) button.title = rule.statusDetail || '规则状态未知，暂不可操作';
        button.addEventListener('click', () => {
          if (action === 'pause') {
            openInlinePrompt(box, {
              kind: 'pause',
              label: '暂停原因（可留空）',
              placeholder: '例如：维护窗口期间暂停 30 分钟',
              confirmText: '确认暂停',
              onConfirm: note => ruleAction(rule, 'pause', button, errorNode, note),
            });
            return;
          }
          void ruleAction(rule, action, button, errorNode);
        });
        actions.appendChild(button);
      }
      box.append(actions, errorNode);
      return box;
    });
    reconcileKeyedChildren(refs.rules, desired, pinned);
  }

  function renderRuns(page) {
    renderCollection(refs.runs, page.items, run => {
      const box = node('div', { className: 'core-card', attrs: { 'data-run-id': run.id ?? '' } }, [
        node('strong', { text: run.taskSummary }),
        node('p', { className: 'core-meta', text: `${run.statusLabel || '状态未知'} · ${run.taskNumber || ''}` }),
        node('p', { className: 'core-meta', text: [run.projectLabel, run.agent, `模型 ${run.model || '未配置'}`].filter(Boolean).join(' · ') }),
        node('p', { className: 'core-meta', text: `${run.billing || '费用未上报'} · ${run.attempts} 次尝试` }),
      ]);
      if (run.sessionLink) box.appendChild(node('p', { className: 'hint', text: `会话 ${run.sessionLink}` }));
      return box;
    });
  }

  function buildTodoCardNode(item) {
    const box = node('div', { className: 'core-card', attrs: { 'data-card-id': item.id ?? '' } }, [
      node('strong', { text: item.title }),
    ]);
    if (item.text) box.appendChild(node('p', { className: 'core-card-text', text: item.text }));
    box.appendChild(node('p', {
      className: 'core-meta',
      text: [item.stateLabel, item.sourceLabel, item.projectLabel, item.rule, item.createdAt].filter(Boolean).join(' · '),
    }));
    if (item.readOnly) {
      box.appendChild(node('p', { className: 'core-answer', text: `已回答：${item.choice ?? ''}` }));
      return box;
    }
    const saved = readTodoDraft(item.id);
    const options = Array.isArray(item.options) ? item.options : [];
    let selected = Number.isInteger(saved.choice) && saved.choice >= 0 && saved.choice < options.length ? saved.choice : null;
    const errorNode = node('p', { className: 'status error', attrs: { 'data-card-error': '', hidden: '' } });
    const choices = node('div', { className: 'core-choices' });
    const textarea = node('textarea', {
      className: 'core-answer-text',
      attrs: { 'data-card-text': '', rows: '2', placeholder: t('或直接输入文字回答'), 'data-core-placeholder-key': '或直接输入文字回答' },
    });
    textarea.value = saved.text || '';
    trackComposing(textarea);
    options.forEach((option, index) => {
      const choice = node('button', {
        type: 'button', className: 'core-choice',
        attrs: { 'data-card-option': String(index), 'aria-pressed': String(index === selected) }, text: option,
      });
      choice.addEventListener('click', () => {
        selected = index;
        for (const sibling of choices.children) sibling.setAttribute('aria-pressed', String(sibling === choice));
        writeTodoDraft(item.id, { text: textarea.value, choice: selected });
        errorNode.hidden = true;
      });
      choices.appendChild(choice);
    });
    if (choices.childElementCount) box.appendChild(choices);
    textarea.addEventListener('input', () => {
      writeTodoDraft(item.id, { text: textarea.value, choice: selected });
      errorNode.hidden = true;
    });
    const voiceLabel = localizedCoreText('🎤 语音口述');
    const voiceBtn = node('button', {
      type: 'button',
      className: 'core-action core-voice-trigger',
      ...voiceLabel,
      attrs: { ...voiceLabel.attrs, 'data-voice-trigger': '', ...(voiceUnavailable ? { hidden: '' } : {}) },
    });
    voiceBtn.addEventListener('click', () => { void ctx.hooks?.attachVoice?.(textarea); });
    const submitLabel = localizedCoreText('提交回答');
    const submit = node('button', {
      type: 'button', className: 'core-action primary',
      ...submitLabel,
      attrs: { ...submitLabel.attrs, 'data-card-submit': '' },
    });
    submit.addEventListener('click', () => {
      const text = textarea.value || readTodoDraft(item.id).text || '';
      if (selected === null && !text.trim()) {
        errorNode.textContent = t('请选择一项或输入文字回答');
        errorNode.hidden = false;
        return;
      }
      void answer(item, selected === null ? { text } : { choice: selected }, submit, errorNode);
    });
    const answerActions = node('div', { className: 'core-actions core-answer-actions' }, [voiceBtn, submit]);
    box.append(textarea, answerActions, errorNode);
    // 三内置操作：每张决策卡都渲染，顺序取视图模型 quickActions（已处理/结案/退回调度）。
    const quick = node('div', { className: 'core-actions' });
    for (const action of item.quickActions || []) {
      const method = CARD_QUICK_METHOD[action.id];
      if (!method) continue;
      const actionLabel = localizedCoreText(action.label);
      const button = node('button', {
        type: 'button', className: 'core-action',
        ...actionLabel, attrs: { ...actionLabel.attrs, 'data-card-quick': action.id },
      });
      button.addEventListener('click', () => {
        if (action.id === 'resolve') {
          openInlinePrompt(box, {
            kind: 'resolve',
            label: '结案说明（可留空）',
            placeholder: '例如：现场已核实处理，无需继续跟进',
            confirmText: '确认结案',
            onConfirm: note => quickAction(item, { ...action, method, reason: note }, button, errorNode),
          });
          return;
        }
        void quickAction(item, { ...action, method }, button, errorNode);
      });
      quick.appendChild(button);
    }
    if (quick.childElementCount) box.appendChild(quick);
    return box;
  }

  function renderTodos(page) {
    const auditCards = Array.isArray(page?.sourceAuditCards) ? page.sourceAuditCards : [];
    const hiddenIds = currentHiddenIds();
    const existingTodoOrder = [];
    const existingTodos = new Map();
    const existingAudits = new Map();
    for (const child of refs.todos.children || []) {
      const auditId = child.getAttribute?.('data-source-audit-card');
      if (auditId) {
        existingAudits.set(String(auditId), child);
        continue;
      }
      const cid = child.getAttribute?.('data-card-id');
      if (cid !== null && cid !== undefined && cid !== '') {
        const key = String(cid);
        existingTodos.set(key, child);
        existingTodoOrder.push(key);
      }
    }

    const pinned = new Set();
    const desired = [];

    for (const item of auditCards) {
      const auditKey = String(item.id);
      const auditCardId = String(item.cardId || item.card?.id || `audit-${item.id}`);
      const prevAudit = existingAudits.get(auditKey);
      if (prevAudit && !hiddenIds.has(auditKey) && !hiddenIds.has(auditCardId) && hasCardLiveInteraction(prevAudit)) {
        pinned.add(prevAudit);
        desired.push(prevAudit);
        continue;
      }
      const box = node('div', {
        className: 'core-card source-audit-approval-card',
        attrs: { 'data-source-audit-card': item.id, 'data-card-id': auditCardId },
      }, [
        node('strong', { text: item.card?.title || `源码 100 倍破框体检发现 ${(item.findings || []).length} 项量级跃迁优化` }),
        node('p', { className: 'core-card-text', text: item.rawCardText || item.card?.text || '' }),
      ]);
      const lockedApprovedIds = Array.isArray(item.approvedFindingIds) && item.approvedFindingIds.length
        ? new Set(item.approvedFindingIds.map(String))
        : null;
      const savedSet = !lockedApprovedIds && auditSelectedFindings.has(auditKey)
        ? auditSelectedFindings.get(auditKey)
        : null;
      const findingsList = Array.isArray(item.findings) ? item.findings : [];
      findingsList.forEach((finding, idx) => {
        const findingId = String(finding.id || `opt-item-${idx + 1}`);
        const labelRow = node('label', { className: 'core-meta' });
        labelRow.style.cssText = 'display:flex;gap:8px;align-items:flex-start;margin:6px 0;cursor:pointer;';
        const cb = node('input', {
          type: 'checkbox',
          attrs: {
            'data-audit-finding-checkbox': findingId,
            'data-audit-id': auditKey,
            value: findingId,
          },
        });
        cb.checked = lockedApprovedIds
          ? lockedApprovedIds.has(findingId)
          : (savedSet ? savedSet.has(findingId) : true);
        if (lockedApprovedIds && item.approvalPending) cb.disabled = true;
        cb.addEventListener('change', () => {
          const currentChecked = new Set(
            [...box.querySelectorAll('input[data-audit-finding-checkbox]:checked')].map(el => el.value),
          );
          auditSelectedFindings.set(auditKey, currentChecked);
        });
        const leapSpan = finding.metricBaseline && finding.expectedLeap
          ? `（${finding.metricBaseline} → ${finding.expectedLeap}）`
          : '';
        labelRow.append(
          cb,
          node('span', { text: `存活 · ${finding.title}${leapSpan}（${finding.benefit || '—'}）` }),
        );
        box.appendChild(labelRow);
      });
      const errNode = node('p', { className: 'status error', attrs: { hidden: '' } });
      const gate = designGateStates.get(String(item.id)) || null;
      if (item.approvalReason && !gate) {
        errNode.textContent = String(item.approvalReason);
        errNode.hidden = false;
      }
      const actions = node('div', { className: 'core-actions' });
      const approveBtn = node('button', { type: 'button', className: 'core-action primary', attrs: { 'data-source-audit-action': 'approve', 'data-audit-id': item.id }, text: '✓ 批准已勾选项并自动建 DAG' });
      const dismissBtn = node('button', { type: 'button', className: 'core-action', attrs: { 'data-source-audit-action': 'dismiss', 'data-audit-id': item.id }, text: '暂不改动（仅归档体检报告）' });
      const decide = async action => {
        approveBtn.disabled = true; dismissBtn.disabled = true; errNode.hidden = true;
        auditDecisionFailures.delete(String(item.id));
        try {
          const client = getAuditClient();
          if (!client) throw new Error('体检通道未就绪，请刷新后重试');
          const checkboxes = [...box.querySelectorAll('input[data-audit-finding-checkbox]')];
          const selectedFindingIds = action === 'approve' && checkboxes.length
            ? checkboxes.filter(cb => cb.checked).map(cb => cb.value)
            : undefined;
          const res = await client.decide(
            item.id,
            action,
            selectedFindingIds !== undefined ? { selectedFindingIds } : null,
          );
          designGateStates.delete(String(item.id));
          auditSelectedFindings.delete(auditKey);
          const stillPending = res?.creating || res?.pending || res?.audit?.approvalState === 'pending';
          if (!stillPending) {
            decidedAuditIds.add(String(item.id));
            decidedAuditIds.add(auditCardId);
            renderCurrent();
          }
          await reload();
          if (stillPending) {
            errNode.textContent = String(res?.message || res?.audit?.approvalReason || 'DAG 正在后台创建中，请稍后重试确认结果');
            errNode.hidden = false;
            approveBtn.disabled = false; dismissBtn.disabled = false;
          }
        } catch (error) {
          const failure = auditDecisionFailures.get(String(item.id)) || null;
          auditDecisionFailures.delete(String(item.id));
          const code = error?.code || failure?.code || '';
          const handoffRaw = error?.designHandoff || failure?.designHandoff || null;
          if (action === 'approve' && code === 'DESIGN_BASELINE_MISSING') {
            designGateStates.set(String(item.id), { handoff: normalizeDesignHandoff(handoffRaw, item), creating: false, error: '' });
            renderCurrent();
            return;
          }
          if (action === 'approve') designGateStates.delete(String(item.id));
          errNode.textContent = String(error?.message || '提交失败');
          errNode.hidden = false;
          approveBtn.disabled = false; dismissBtn.disabled = false;
        }
      };
      approveBtn.addEventListener('click', () => { void decide('approve'); });
      dismissBtn.addEventListener('click', () => { void decide('dismiss'); });
      actions.append(approveBtn, dismissBtn);
      box.append(actions, errNode);
      if (gate) {
        const gateBox = node('div', {
          className: 'source-audit-design-gate',
          attrs: {
            'data-design-gate': item.id,
            'data-design-gate-state': gate.creating ? 'creating' : gate.error ? 'create-failed' : 'gate-blocked',
          },
        });
        gateBox.style.cssText = 'background:#fff7e6;border:1px solid #f0c36d;border-radius:8px;padding:10px 12px;margin-top:10px;color:#222;word-break:break-word;overflow-wrap:anywhere;';
        const heading = node('strong', { text: '这次优化要改界面，需要先确认设计样稿' });
        heading.style.cssText = 'color:#8a5a00;display:block;';
        gateBox.appendChild(heading);
        const files = gate.handoff?.files || [];
        if (files.length) {
          const filesEl = node('p', { attrs: { 'data-design-gate-files': '' }, text: `涉及界面文件：${files.join('、')}` });
          filesEl.style.cssText = 'font-size:12px;color:#555;margin:6px 0 10px;';
          gateBox.appendChild(filesEl);
        }
        const gateActions = node('div', { className: 'core-actions' });
        const createBtn = node('button', {
          type: 'button',
          className: 'core-action primary',
          attrs: { 'data-design-gate-action': 'create', 'data-audit-id': item.id },
          text: gate.creating ? '正在创建设计会话…' : '创建设计会话',
        });
        createBtn.disabled = Boolean(gate.creating);
        if (gate.creating) createBtn.style.opacity = '0.6';
        const cancelBtn = node('button', {
          type: 'button',
          className: 'core-action',
          attrs: { 'data-design-gate-action': 'dismiss', 'data-audit-id': item.id },
          text: '暂不改动',
        });
        cancelBtn.disabled = Boolean(gate.creating);
        createBtn.addEventListener('click', () => {
          void (async () => {
            if (gate.creating) return;
            gate.creating = true;
            gate.error = '';
            renderCurrent();
            try {
              const sessionWrite = await getCardWrite();
              if (!sessionWrite || typeof sessionWrite.createSession !== 'function') {
                throw new Error('会话通道未就绪，请刷新后重试');
              }
              const project = String(gate.handoff?.project || item.project || '').trim();
              if (!project) throw new Error('未识别体检所属项目，请刷新后重试');
              const prompt = buildDesignGatePrompt(gate.handoff);
              const created = await sessionWrite.createSession({ project, kind: 'design', prompt });
              designGateStates.delete(String(item.id));
              renderCurrent();
              const sessionId = String(created?.id || created?.session?.id || '').trim();
              if (sessionId) {
                window.AutoloopPendingSession = sessionId;
                window.AutoloopPendingPermission = null;
                window.AutoloopNav?.selectTab?.('sessions');
                try {
                  window.dispatchEvent(new CustomEvent('autoloop:open-session', { detail: { sessionId } }));
                } catch { /* ignore */ }
              } else {
                window.AutoloopNav?.selectTab?.('sessions');
              }
            } catch (error) {
              gate.creating = false;
              gate.error = String(error?.message || '请重试');
              renderCurrent();
            }
          })();
        });
        cancelBtn.addEventListener('click', () => { void decide('dismiss'); });
        gateActions.append(createBtn, cancelBtn);
        gateBox.appendChild(gateActions);
        if (gate.error) {
          const gateErr = node('p', { attrs: { 'data-design-gate-error': '' }, text: `设计会话没建成：${gate.error}` });
          gateErr.style.cssText = 'color:#b00020;font-size:12px;margin-top:6px;';
          gateBox.appendChild(gateErr);
        }
        box.appendChild(gateBox);
      }
      desired.push(box);
    }

    const incomingItems = page?.items && !page.items.empty ? (page.items.items || []) : [];
    const seenTodoIds = new Set();
    for (const item of incomingItems) {
      const id = String(item.id ?? '');
      seenTodoIds.add(id);
      const prev = existingTodos.get(id);
      if (prev && !hiddenIds.has(id) && hasCardLiveInteraction(prev)) {
        pinned.add(prev);
        desired.push(prev);
      } else {
        desired.push(buildTodoCardNode(item));
      }
    }
    // 另一端已结案但本机正在打字/组词/语音口述中：原地保留至失焦或点击提交走 409 幂等收口，绝不中途抽走节点。
    for (const id of existingTodoOrder) {
      if (seenTodoIds.has(id) || hiddenIds.has(id)) continue;
      const prev = existingTodos.get(id);
      if (prev && hasCardLiveInteraction(prev)) {
        pinned.add(prev);
        desired.push(prev);
      }
    }

    if (!desired.length) {
      refs.todos.replaceChildren(node('p', { className: 'hint', text: page?.items?.reason || '暂无数据' }));
      return;
    }
    reconcileKeyedChildren(refs.todos, desired, pinned);
  }

  function renderAuthorize(page) {
    renderCollection(refs.authorize, page.items, item => {
      const box = node('div', { className: 'core-card', attrs: { 'data-run-id': item.runId ?? '' } }, [
        node('strong', { text: `${item.projectLabel || '未识别项目'} · ${item.statusLabel || '状态未知'}` }),
        node('p', { className: 'core-meta', text: `项目 ${item.planId || '未识别'} · ${item.nodeCount} 个节点` }),
        node('p', { className: 'core-meta', text: `远端 ${item.remoteUrl || '未发现远端（不能推送）'}` }),
      ]);
      if (item.planDigest) box.appendChild(node('p', { className: 'core-meta', text: `计划摘要 ${item.planDigest}` }));
      if (!item.scope.empty) {
        const scope = node('ul', { className: 'core-list' });
        for (const entry of item.scope.items) {
          scope.appendChild(node('li', { text: `${entry.label}：${(entry.values || []).join('、') || '无'}` }));
        }
        box.appendChild(scope);
      } else {
        box.appendChild(node('p', { className: 'hint', text: item.scope.reason }));
      }
      for (const file of item.files || []) box.appendChild(node('p', { className: 'core-meta', text: `文件 ${file}` }));
      box.appendChild(node('p', { className: 'hint', text: item.boundary }));
      return box;
    });
  }

  let fullSnapshot = null;
  let activeFilter = ctx.hooks?.projectFilter?.current?.() || null;
  let coreModel = null;
  let filterModel = null;

  function filteredSnapshot() {
    if (!fullSnapshot || !activeFilter || activeFilter.isAll || !filterModel) return fullSnapshot;
    return filterSnapshotByProject(fullSnapshot, activeFilter, filterModel);
  }

  function renderCurrent() {
    if (!fullSnapshot || !coreModel) return;
    // 已确认离开 open 的卡移出隐藏集合，集合不无限增长。
    const openIds = new Set((fullSnapshot.state?.cards || []).filter(card => card?.state === 'open').map(card => String(card.id)));
    for (const id of answeredIds) if (!openIds.has(id)) answeredIds.delete(id);
    const pendingAuditKeys = new Set((fullSnapshot.sourceAudits?.pendingCards || []).flatMap(item => [
      String(item?.id || ''),
      String(item?.cardId || item?.card?.id || `audit-${item?.id || ''}`),
    ]));
    for (const id of decidedAuditIds) if (!pendingAuditKeys.has(id)) decidedAuditIds.delete(id);
    for (const id of designGateStates.keys()) if (!pendingAuditKeys.has(id)) designGateStates.delete(id);
    const projectScope = activeFilter && !activeFilter.isAll ? String(activeFilter.selectedLabel || activeFilter.selectedId || '') : '';
    // 隐藏集合 = 本页刚答的卡 ∪ 统一状态源里所有本机已办结的卡（含会话窗答的），角标计数同源。
    const hiddenIds = currentHiddenIds();
    const snapshot = filteredSnapshot();
    const pages = coreModel.buildPages(snapshot, { hiddenIds, projectScope });
    if (Array.isArray(pages.todos?.sourceAuditCards) && decidedAuditIds.size) {
      pages.todos.sourceAuditCards = pages.todos.sourceAuditCards.filter(item => {
        const cardId = String(item?.cardId || item?.card?.id || `audit-${item?.id || ''}`);
        return !decidedAuditIds.has(String(item?.id || '')) && !decidedAuditIds.has(cardId);
      });
    }
    renderOverview(pages.overview, snapshot);
    renderRules(pages.rules);
    renderRuns(pages.runs);
    renderTodos(pages.todos);
    renderAuthorize(pages.authorize);
    // 桌面与待办角标统一由全量未隐藏开放卡 + 待确认源码体检卡同源计算，不被筛选或 notify.refresh 覆写。
    const globalHubOpen = (fullSnapshot.state?.cards || [])
      .filter(card => card?.state === 'open' && !hiddenIds.has(String(card?.id)))
      .length;
    const globalAuditOpen = (fullSnapshot.sourceAudits?.pendingCards || [])
      .filter(item => {
        if (!item || (item.approvalState && item.approvalState !== 'pending')) return false;
        const cardId = String(item.cardId || item.card?.id || `audit-${item.id}`);
        return !hiddenIds.has(String(item.id)) && !hiddenIds.has(cardId);
      })
      .length;
    const open = globalHubOpen + globalAuditOpen;
    // 通知钩子把开放待办与最近未决权限会话合并后调用原生 setBadge，统一走 badgeCount 口径。
    ctx.hooks?.notify?.setBadge?.(open);
    // 待办 Tab 角标（issue #452）：与通知角标同一个 open 计数（badgeCount(open) 口径），不建第二套计数。
    ctx.hooks?.tabs?.setTodoBadge?.(open);
  }
  ctx.hooks?.projectFilter?.onChange?.(filter => { activeFilter = filter; renderCurrent(); });
  filterPromise.then(model => { filterModel = model; renderCurrent(); });

  async function load() {
    try {
      const model = await modelPromise;
      if (!model) return;
      coreModel = model;
      if (!write) write = model.createCoreWrite(ctx.client, { fetchImpl: writeFetchImpl });
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      const core = model.createMobileCore({ api: key => ctx.client.api(key, key === 'state' && tz ? { timeZone: tz } : undefined) });
      const { snapshot } = await core.load();
      // 归档详情单独读取（snapshot 装配不含 archive）；失败只标记缺失，不影响其他页面。
      let archive = null;
      let archiveError = null;
      try {
        const data = await ctx.client.api('archive');
        if (data && Array.isArray(data.archived)) archive = data.archived;
        else archiveError = '归档数据缺失，未读取到已归档任务';
      } catch (error) { archiveError = String(error?.message || error || '读取失败'); }
      // 项目今日/累计用量（与网页 /api/project-usage 同源）：读取失败只在费用条如实标注。
      let projectUsage = null;
      try {
        const data = await ctx.client.api('project-usage', tz ? { timeZone: tz } : undefined);
        if (data && Array.isArray(data.projects)) projectUsage = data;
      } catch { projectUsage = null; }
      let sourceAudits = null;
      try {
        sourceAudits = await getAuditClient()?.list?.() || null;
        if (!sourceAudits && typeof ctx.client?.api === 'function') {
          const data = await ctx.client.api('source-audits');
          if (data && typeof data === 'object') sourceAudits = data;
        }
      } catch { sourceAudits = null; }
      fullSnapshot = {
        ...snapshot,
        available: { ...snapshot.available, archive: archive !== null, 'project-usage': projectUsage !== null },
        errors: archiveError ? { ...snapshot.errors, archive: archiveError } : snapshot.errors,
        archive, projectUsage, sourceAudits,
      };
      renderCurrent();
      // 数据加载完成（含答卡后的 reload）后强制校准一次桌面角标，传入同源 sourceAudits 防止角标被覆写回 0。
      void ctx.hooks?.notify?.refresh?.({ force: true, sourceAudits: fullSnapshot.sourceAudits });
      for (const banner of banners) banner.clear();
    } catch (error) {
      const message = `读取失败：${error?.message || error}（点「重试」再试）`;
      for (const banner of banners) banner.show(message);
    }
  }
  reload = load;

  // 锁屏期间不拉数据；主界面一显示就加载，之后断网重连也会重新拉取。
  const main = document.getElementById('app-main');
  if (main && !main.hidden) {
    void load();
  } else if (main && typeof MutationObserver !== 'undefined') {
    const observer = new MutationObserver(() => {
      if (!main.hidden) { observer.disconnect(); void load(); }
    });
    observer.observe(main, { attributes: true, attributeFilter: ['hidden'] });
  }
  window.addEventListener('online', () => { void load(); });
  // 定时自动刷新与下拉刷新：总览/规则/轮次/待办四个 Tab 共用一次 load()，只在当前 Tab 是它们之一时响应。
  window.addEventListener('autoloop:tab-refresh', event => {
    const detail = event?.detail || {};
    if (!['core', 'rules', 'rounds', 'todos'].includes(detail.tab)) return;
    const running = load();
    if (typeof detail.track === 'function') detail.track(running);
  });
}
