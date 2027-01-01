import { t, i18nTable } from './i18n.mjs';
// DAG 视图：总览分组、运行详情、历史运行。所有上游文本只经 textContent 写入。
// #75：节点/波次/环形/详情统一走 progress-view.mjs 的同一套组件语言，与串行链同构。
import { el, projectStatusChips, renderCapacityStatus } from './views.mjs';
import { formatDateTime, projectName } from './format.mjs';
import { buildDagNodes, donutModel, formatDagNodeSummary, formatUsage, groupWaves, nodeStatus, segmentColor, sumUsage, waitingSummary } from './dag-model.mjs';
import { buildDagView, progressDonut, progressNodeCard, progressOverview, renderProgressDetail } from './progress-view.mjs';

const TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);
export const isDagActive = run => !TERMINAL.has(run?.status);
const safeHref = url => /^https:\/\//.test(String(url || '')) ? url : '';

// 授权确认页的「可选高风险动作」：默认关闭，逐项写明产品语言的收益与代价，勾选后才随计划生效。
export function renderOptionalGrants(plan, { selected = [] } = {}) {
  const section = el('section', 'panel authorization-section optional-grants');
  section.append(el('h2', '', t('可选高风险动作（默认关闭）')));
  section.append(el('p', 'subtle', t('以下动作默认不执行；只有逐项勾选并随本计划确认后才写入授权记录。')));
  const list = el('div', 'permission-grid');
  for (const option of plan?.optionalActions || []) {
    const label = el('label', 'optional-grant');
    const box = el('input'); box.type = 'checkbox'; box.checked = selected.includes(option.id);
    box.dataset.optionalGrant = option.id;
    const text = el('span');
    text.append(el('strong', '', option.title || option.id));
    text.append(el('small', 'grant-benefit', t('收益：{0}', option.benefit || t('未提供'))));
    text.append(el('small', 'grant-cost', t('代价：{0}', option.cost || t('未提供'))));
    label.append(box, text); list.append(label);
  }
  if (!(plan?.optionalActions || []).length) list.append(el('p', 'empty', t('本计划未声明可选高风险动作。')));
  section.append(list);
  return section;
}

// DAG 详情的轻量授权记录：标准动作自动继承 + 已选高风险动作 + 摘要与修订号。
export function renderGrantRecord(grant) {
  const panel = el('section', 'panel side-card grant-record'); panel.id = 'dag-grant-record';
  const head = el('div', 'panel-heading'); head.append(el('h3', '', t('执行授权记录'))); panel.append(head);
  if (!grant) { panel.append(el('p', 'side-copy', t('暂无授权记录。'))); return panel; }
  panel.append(el('p', 'side-copy', t('修订 #{0} · 摘要 {1}', grant.revision ?? 1, String(grant.digest || '').slice(0, 12))));
  panel.append(el('p', 'side-copy', t('标准动作（自动继承 {0} 项）：{1}', (grant.standardActions || []).length, (grant.standardActions || []).join(t('、')) || t('无'))));
  const optional = grant.optionalGrants || [];
  panel.append(el('p', 'side-copy', t('可选高风险动作：{0}', optional.length ? optional.map(id => HIGH_RISK_TITLE[id] || id).join(t('、')) : t('均未开启（默认关闭）'))));
  return panel;
}
const HIGH_RISK_TITLE = i18nTable({ deploy: '部署', release: '发布', 'production-write': '生产数据写入', credentials: '凭据', 'external-communication': '对外通信' });

function badge(text, kind = '') { return el('span', `status ${kind}`.trim(), text); }
function planTitle(detail) { return detail.run.planId || detail.run.runId; }

// 兼容导出（旧签名）：内部统一委托给共用组件，渲染结果仍保留既有选择器。
export function donut(nodes, label) {
  const view = {
    nodes: nodes.map(node => ({ ...node, color: segmentColor(node) })),
    percent: donutModel(nodes).percent,
  };
  return progressDonut(view, { label });
}
export function nodeCard(node, { selected = false, cls = 'dag-node', runId = '' } = {}) {
  return progressNodeCard({ ...node, usageText: formatUsage(node.usage) }, { selected, cls, runId, key: 'dagNode' });
}

const reportedText = (...values) => {
  for (const value of values) {
    const text = typeof value === 'string' ? value.trim() : '';
    if (text && text !== '未上报') return text; // i18n-ignore: upstream sentinel
  }
  return '未上报'; // i18n-ignore: upstream sentinel
};
const translateSentinel = value => (
  // i18n-ignore: upstream sentinel
  value === '未上报' || value === '待派发' || value === '模型待选择' || value === '费用未上报 · Token 未上报' || value === '费用未上报'
    ? t(value)
    : value
);
const formatStructuredUsage = usage => {
  if (!usage || typeof usage !== 'object') return '';
  const normalized = typeof usage.officialCost === 'number'
    ? { ...usage, officialCost: { amount: usage.officialCost } }
    : usage;
  const summed = sumUsage([{ usage: normalized }]);
  return summed.reported || usage.unreportable || usage.noModel
    ? formatUsage({ ...summed, unreportable: usage.unreportable, noModel: usage.noModel })
    : '';
};

function localizeWaveLabel(label) {
  const match = /^第\s*(\d+)\s*波$/.exec(String(label || '').trim());
  return match ? t('第 {0} 波', Number(match[1])) : String(label || '');
}

function localizeProgressStatus(node) {
  if (node?.state) {
    const mapped = nodeStatus(node.state, node.gateReason || '');
    if (mapped.kind !== 'unknown' || !node.status?.kind || node.status.kind === 'unknown') return mapped;
  }
  if (node?.status && typeof node.status === 'object') {
    return { ...node.status, label: node.status.label ? t(node.status.label) : t('未知状态') };
  }
  return nodeStatus('');
}

function localizeLegacyWarningPart(part) {
  const outOfScopePrefix = '越界：'; // i18n-ignore: upstream sentinel
  const designEvidencePrefix = '设计证据：'; // i18n-ignore: upstream sentinel
  const itemSep = '；'; // i18n-ignore: upstream sentinel
  return part.split(itemSep).map(item => {
    if (item.startsWith(outOfScopePrefix)) return t('{0}：{1}', t('越界'), item.slice(outOfScopePrefix.length));
    if (item.startsWith(designEvidencePrefix)) return t('{0}：{1}', t('设计证据'), item.slice(designEvidencePrefix.length));
    return item;
  }).join(t('；'));
}

function localizeLegacySummary(raw) {
  const warnSep = '｜警示：'; // i18n-ignore: upstream sentinel
  const warnIdx = raw.indexOf(warnSep);
  const base = warnIdx >= 0 ? raw.slice(0, warnIdx) : raw;
  const warnPart = warnIdx >= 0 ? localizeLegacyWarningPart(raw.slice(warnIdx + warnSep.length)) : '';
  const emptySummary = '暂无任务摘要'; // i18n-ignore: upstream sentinel
  const outputPrefix = '产出契约：'; // i18n-ignore: upstream sentinel
  const blockedPrefix = '阻塞：'; // i18n-ignore: upstream sentinel
  const manualGatePrefix = '等待人工决策：'; // i18n-ignore: upstream sentinel
  const engGatePrefix = '调度处理中：'; // i18n-ignore: upstream sentinel
  let localizedBase = base;
  if (!base || base === emptySummary) localizedBase = t('暂无任务摘要');
  else if (base.startsWith(outputPrefix)) localizedBase = t('产出契约：{0}', base.slice(outputPrefix.length));
  else if (base.startsWith(blockedPrefix)) localizedBase = t('阻塞：{0}', base.slice(blockedPrefix.length));
  else if (base.startsWith(manualGatePrefix)) localizedBase = t('{0}：{1}', t('等待人工决策'), base.slice(manualGatePrefix.length));
  else if (base.startsWith(engGatePrefix)) localizedBase = t('{0}：{1}', t('调度处理中'), base.slice(engGatePrefix.length));
  else {
    const dueMatch = /^等待到期（已约自动复活 (\d{4}-\d{2}-\d{2})）(?:：([\s\S]*))?$/.exec(base);
    const escMatch = !dueMatch && /^等待中（到期时间连续未推进，转调度会话接手）(?:：([\s\S]*))?$/.exec(base);
    const openWaitMatch = !dueMatch && !escMatch && /^等待中（未约到期时间，待调度会话接手）(?:：([\s\S]*))?$/.exec(base);
    if (dueMatch) localizedBase = waitingSummary({ dueAt: dueMatch[1], reason: dueMatch[2] || '' });
    else if (escMatch) localizedBase = waitingSummary({ escalated: true, reason: escMatch[1] || '' });
    else if (openWaitMatch) localizedBase = waitingSummary({ reason: openWaitMatch[1] || '' });
  }
  return warnPart ? t('{0}｜警示：{1}', localizedBase, warnPart) : localizedBase;
}

function localizeFallbackSummary(node, reported) {
  if (node.summaryInfo?.kind === 'output' && !node.warnings) return t('产出契约：{0}', node.summaryInfo.value);
  if (node.summaryInfo?.kind === 'empty' && !node.warnings) return t('暂无任务摘要');
  const hasStructured = Boolean(
    node.contractOutput
    || node.blockedReason
    || (node.state === 'gated' && node.gateReason)
    || (node.state === 'waiting' && (node.waiting || !node.summary))
    || node.warnings
  );
  if (hasStructured) {
    return formatDagNodeSummary({
      state: node.state,
      contractOutput: node.contractOutput || '',
      waiting: node.waiting || null,
      blockedReason: node.blockedReason || '',
      gateReason: node.gateReason || '',
      warnings: node.warnings || null,
    });
  }
  const raw = String(node.summary || reported?.summary || '').trim();
  if (!raw) return t('暂无任务摘要');
  return localizeLegacySummary(raw);
}

function dagView(detail) {
  if (!detail.progress) return buildDagView(detail);
  const progress = detail.progress;
  const ring = detail.run?.mobileSummary?.ring;
  const ringById = new Map(
    (Array.isArray(ring?.nodes) ? ring.nodes : [])
      .filter(item => item && typeof item === 'object' && item.id != null)
      .map(item => [String(item.id), item]),
  );
  const nodes = progress.nodes.map(node => {
    const reported = ringById.get(String(node.id));
    const structuredUsage = formatStructuredUsage(reported?.usage) || formatStructuredUsage(node.usage);
    return {
      ...node,
      status: localizeProgressStatus(node),
      group: Number.isFinite(node.wave) ? t('第 {0} 波', node.wave) : localizeWaveLabel(node.group),
      agent: translateSentinel(reportedText(reported?.agent, node.agent)),
      model: translateSentinel(reportedText(reported?.model, node.model)),
      usageText: translateSentinel(structuredUsage || reportedText(reported?.usageText, node.usageText)),
      slot: node.slot ?? reported?.slot ?? null,
      branch: node.branch || reported?.branch || '',
      prUrl: safeHref(node.prUrl || reported?.prUrl),
      summary: localizeFallbackSummary(node, reported),
    };
  });
  const byId = new Map(nodes.map(node => [node.id, node]));
  const waves = groupWaves(nodes);
  const openWave = waves.find(wave => wave.nodes.some(node => node.status.kind !== 'done'));
  const nodeCount = Number.isFinite(progress.extra?.nodeCount) ? progress.extra.nodeCount : nodes.length;
  const doneCount = Number.isFinite(progress.extra?.doneCount)
    ? progress.extra.doneCount
    : nodes.filter(node => node.status.kind === 'done').length;
  const totalWaves = Number.isFinite(progress.extra?.totalWaves) ? progress.extra.totalWaves : waves.length;
  const currentWave = Number.isFinite(progress.extra?.currentWave)
    ? progress.extra.currentWave
    : (openWave ? openWave.wave : totalWaves);
  const planId = detail.run?.planId || progress.planId || detail.run?.runId || progress.runId || '';
  const createdAt = detail.run?.createdAt || progress.createdAt || '';
  const createdText = createdAt ? formatDateTime(createdAt) : '';
  const subtitle = t(
    '{0} · {1} 个节点 · 第 {2}/{3} 波{4}',
    planId, nodeCount, currentWave, totalWaves,
    createdText ? t(' · 创建于 {0}', createdText) : '',
  );
  const waveSublabel = list => (
    list.length
      ? (list.every(node => node.status?.kind === 'done')
        ? t('{0} 个已完成', list.length)
        : t('{0} 路在途', list.filter(node => ['active', 'review'].includes(node.status?.kind)).length))
      : ''
  );
  const groups = Array.isArray(progress.groups) && progress.groups.length
    ? progress.groups.map(group => {
        const groupNodes = (Array.isArray(group.nodes) ? group.nodes : []).map(id => byId.get(id)).filter(Boolean);
        const waveNum = groupNodes.find(node => Number.isFinite(node.wave))?.wave;
        return {
          ...group,
          label: Number.isFinite(waveNum) ? t('第 {0} 波', waveNum) : localizeWaveLabel(group.label),
          sublabel: waveSublabel(groupNodes),
          nodes: groupNodes,
        };
      })
    : waves.map(wave => ({
        label: t('第 {0} 波', wave.wave),
        sublabel: waveSublabel(wave.nodes),
        nodes: wave.nodes,
      }));
  const currentId = progress.extra?.current?.id;
  const currentNode = currentId ? byId.get(currentId) : null;
  const structuredRunUsage = formatStructuredUsage(ring?.summary?.usage) || formatStructuredUsage(detail.run?.mobileSummary?.usage);
  const runUsage = structuredRunUsage || reportedText(ring?.summary?.usageText, detail.run?.mobileSummary?.usageText, progress.usageText);
  const unreported = '未上报'; // i18n-ignore: upstream sentinel
  const unreportedRunUsage = '本次运行 · 费用与 Token 未上报'; // i18n-ignore: upstream sentinel
  const runPrefixWithDot = '本次运行 · '; // i18n-ignore: upstream sentinel prefix
  const runPrefix = '本次运行'; // i18n-ignore: upstream sentinel prefix
  const usageText = runUsage === unreported || runUsage === unreportedRunUsage
    ? t('本次运行 · 费用与 Token 未上报')
    : runUsage.startsWith(runPrefixWithDot)
      ? t('本次运行 · {0}', translateSentinel(runUsage.slice(runPrefixWithDot.length)))
      : (runUsage.startsWith(runPrefix) ? runUsage : t('本次运行 · {0}', translateSentinel(runUsage)));
  return {
    ...progress,
    title: projectName(detail.run?.project || progress.project || progress.title || ''),
    subtitle,
    nodes,
    segmentNote: t('颜色 = 波次 · 深浅 = 完成度'),
    groups,
    usageText,
    extra: {
      ...(progress.extra || {}),
      current: currentNode ? { id: currentNode.id, title: currentNode.title, status: currentNode.status } : (progress.extra?.current ?? null),
      currentWave,
      totalWaves,
      nodeCount,
      doneCount,
    },
    metrics: [
      [t('当前波次'), `${currentWave} / ${totalWaves}`],
      [t('已完成'), `${doneCount} / ${nodeCount}`],
    ],
    detailFacts: node => [
      [t('槽位'), node.slot != null ? `dag-slot-${node.slot}` : t('未占用')],
      [t('分支'), node.branch || t('未创建')],
      [t('执行 Agent'), node.agent],
      [t('模型'), node.model],
      [t('费用 / Token'), node.usageText],
      [t('证据'), node.prUrl ? t('查看 PR') : t('暂无 PR'), node.prUrl],
    ],
    detailContracts: node => [{ title: t('当前任务摘要'), lines: [node.summary] }],
  };
}

// capacity-ui（DAG 页）：DAG 视图的调度事实面板，与总览 #capacity-status 同源复用 views.mjs。
// 只呈现服务端可核验字段（capacityStatus.running/queued/configuredCapacity/dispatchable/waitingReason）；
// 串行/依赖等待、失败阻塞与无法核验分别按 views.mjs 文案归因，绝不显示为「容量不足/容量已满」。
export function renderDagCapacityStatus(status = null) {
  const panels = renderCapacityStatus(status);
  for (const panel of panels) {
    panel.classList.add('dag-capacity-status-panel');
    panel.dataset.dagCapacity = '1';
    panel.append(el('p', 'subtle dag-capacity-note',
      t('DAG 页与总览读同一份调度快照：槽位占用只反映已核验的执行轮次，缺少可执行性证明时按「待核验」显示，不按配置上限推断空位。')));
  }
  return panels;
}

// 总览：每个活跃 DAG 一张卡；环形 + 分组四栏节点卡片，与串行链同构。
// context（可选）：总览已加载的 rules/snapshot/projectUsage，用于补上与串行链一致的项目计数与用量行。
export function renderDagOverview(details = [], context = null) {
  return details.filter(detail => isDagActive(detail.run)).map(detail => {
    const view = dagView(detail);
    const card = el('article', 'project-progress dag-project'); card.dataset.dagRun = detail.run.runId;
    const head = el('div', 'project-heading-row'); const title = el('div'); const line = el('div', 'title-with-badge');
    line.append(el('h3', '', projectName(detail.run.project)), badge(t('并行 DAG'), 'good'));
    title.append(line, el('p', 'subtle', view.subtitle));
    const open = el('button', 'text-button', t('查看运行详情 →')); open.type = 'button'; open.dataset.dagOpen = detail.run.runId;
    head.append(title, open);
    const usage = el('div', 'dag-usage', view.usageText);
    const visual = progressOverview(view, { runId: detail.run.runId });
    const sum = view.extra.sum;
    card.append(head, usage, visual);
    if (context) card.append(...projectStatusChips(detail.run.project, context));
    if (sum) card.append(el('div', 'capacity-note', sum.quarantined.length
      ? t('{0}/5 路占用（另有 {1} 个隔离槽位仍占名额） · 只有 PR 合并后下游才启动。', sum.slotsUsed, sum.quarantined.length)
      : t('{0}/5 路占用 · 只有 PR 合并后下游才启动。', sum.slotsUsed)));
    return card;
  });
}

function historyNodeCount(detail) {
  if (Array.isArray(detail?.run?.nodes)) return detail.run.nodes.filter(node => node.id !== '__root__').length;
  const ms = detail?.run?.mobileSummary;
  if (Number.isInteger(ms?.nodeCount)) return ms.nodeCount;
  if (Number.isInteger(ms?.ring?.summary?.nodeCount)) return ms.ring.summary.nodeCount;
  if (Array.isArray(ms?.ring?.nodes)) return ms.ring.nodes.length;
  return 0;
}
function historyUsageText(detail) {
  if (Array.isArray(detail?.nodeRuns)) return formatUsage(sumUsage(detail.nodeRuns));
  const ms = detail?.run?.mobileSummary;
  const summaryUsage = reportedText(ms?.usageText, ms?.ring?.summary?.usageText);
  return summaryUsage === '未上报' ? formatUsage(sumUsage([])) : summaryUsage; // i18n-ignore: upstream sentinel
}

// 运行详情：与串行链共用 renderProgressDetail，只是数据来自 DAG 详情与波次。
export function renderDagDetail(detail, { selectedNode = '', slotNote = {}, detailLoading = false, detailError = '' } = {}) {
  const run = detail.run;
  if (detail.summaryOnly) {
    const root = el('div', 'dag-detail'); root.dataset.dagRun = run.runId;
    const heading = el('div', 'page-heading compact-heading');
    const left = el('div'); const tl = el('div', 'title-with-badge');
    tl.append(el('h2', '', planTitle(detail)), badge(run.status || t('已结束')));
    left.append(tl, el('p', 'subtle', t('{0} · {1} 节点 · {2}', projectName(run.project), historyNodeCount(detail), historyUsageText(detail))));
    heading.append(left);
    const body = el('section', 'panel');
    if (detailError) {
      body.append(el('p', 'subtle', detailError?.fallback === true ? t('历史详情加载失败') : t('历史详情加载失败：{0}', detailError)));
      const retry = el('button', 'button secondary', t('重试加载详情'));
      retry.type = 'button'; retry.dataset.dagDetailRetry = run.runId;
      body.append(retry);
    } else {
      body.append(el('p', 'subtle', detailLoading ? t('正在补齐历史运行详情…') : t('正在准备历史运行详情…')));
    }
    root.append(heading, body);
    return root;
  }
  const view = dagView(detail);
  const active = isDagActive(run);
  const cancelRequested = Boolean(run.publish?.cancelRequested);
  return renderProgressDetail(view, {
    selectedNode, slotNote, active: active && !detail.progress, cancelRequested, titleOverride: planTitle(detail),
    extraSide: detail.progress ? null : renderGrantRecord(run.authorizationSnapshot),
    statusText: cancelRequested ? t('取消中') : active ? t('运行中') : run.status,
    statusKind: cancelRequested ? 'warn' : active ? 'good' : '',
  });
}

export function renderDagHistory(details = [], { open = false } = {}) {
  const done = details.filter(detail => !isDagActive(detail.run));
  const panel = el('section', 'panel history-runs'); const toggle = el('button', '', ''); toggle.type = 'button'; toggle.dataset.dagHistoryToggle = '1';
  toggle.append(el('span', '', t('历史 DAG 运行')), el('small', '', t('已结束 {0} 个 · 默认折叠 · 不自动清理', done.length)), el('span', '', '⌄'));
  const list = el('div'); list.id = 'dag-history-list'; list.hidden = !open;
  if (!open) {
    // 折叠态不计算节点/用量也不渲染 .history-row 卡片，仅保留轻量 runId 占位供外部路由探测
    for (const detail of done) {
      const marker = el('span'); marker.hidden = true; marker.dataset.dagOpen = detail.run.runId;
      list.append(marker);
    }
    panel.append(toggle, list); return panel;
  }
  if (!done.length) list.append(el('div', 'empty', t('还没有已结束的 DAG 运行。')));
  for (const detail of done) {
    const row = el('button', 'history-row'); row.type = 'button'; row.dataset.dagOpen = detail.run.runId;
    row.append(el('strong', '', planTitle(detail)), el('span', '', t('{0} · {1} · {2} 节点', detail.run.status, projectName(detail.run.project), historyNodeCount(detail))), el('span', 'history-usage', historyUsageText(detail)), el('span', '', t('查看节点 →')));
    list.append(row);
  }
  panel.append(toggle, list); return panel;
}
