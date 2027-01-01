import { t, i18nTable, onLangChange } from './i18n.mjs';
// 底部「已归档的任务环」区：只读展示，跟随顶部统一的项目筛选。
// 自包含挂载（#archive-section），不依赖 app.mjs 的渲染循环，避免与环形视图互相打断。
// 每条任务带「产物」入口：列出该任务登记过的终态报告与计划声明且真实存在的交付文件，
// 预览/下载复用控制台通用的产物对话框（HTML 走沙箱 iframe，Markdown 走共享渲染器）。
import { billingLabel } from '../mobile/src/core/billing.mjs';
import { projectName, formatDateTime, formatNumber } from './format.mjs';
import { openArtifactPreview, downloadArtifactFile } from './artifact-preview.mjs';

const REFRESH_MS = 10000;
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => { const node = document.createElement(tag); if (cls) node.className = cls; if (text !== undefined) node.textContent = text; return node; };
const REASON = i18nTable({ completed: { label: '全部完成', cls: 'good' }, cancelled: { label: '已取消', cls: 'warn' }, abandoned: { label: '已取消', cls: 'warn' } });

let items = [];
let timer = null;
// 展开中的产物面板与已取到的文件列表：10 秒刷新重建 DOM 时保持展开，不重复请求。
const openTasks = new Set();
const artifactCache = new Map();

function currentFilter() { const select = $('project-filter'); return select ? String(select.value || '') : ''; }

function summaryLine(list) {
  const done = list.filter(item => item.reason === 'completed').length;
  const cancelled = list.length - done;
  return cancelled ? t('全部完成 {0} · 已取消 {1}', done, cancelled) : t('全部完成 {0}', done);
}

// 最终计费与 Token：只信上报值；费用缺失写「费用未上报」，完全没有就写「用量未上报」，不当 0。
export function archiveUsageText(usage) {
  if (!usage) return t('用量未上报');
  const tokens = Number(usage.tokens) || 0;
  const tokenText = tokens > 0 ? t('Token {0}（入 {1} / 出 {2}）', formatNumber(tokens), formatNumber(usage.input), formatNumber(usage.output)) : t('Token 未上报');
  if (usage.noModel && !usage.billing) return t('不需要模型');
  const costText = billingLabel(usage, undefined, t) || [typeof usage.cost === 'number' ? t('费用 ${0}', usage.cost.toFixed(2)) : null, typeof usage.officialCost === 'number' ? t('官价估算 ${0}', usage.officialCost.toFixed(2)) : null].filter(Boolean).join(' · ') || t('费用未上报');
  const partial = !usage.billing && Number(usage.missingCostRounds) > 0 && typeof usage.cost === 'number' ? t('（{0} 轮未上报费用，实际更高）', formatNumber(usage.missingCostRounds)) : '';
  return `${costText}${partial} · ${tokenText}`;
}

function toast(text) {
  const node = $('toast');
  if (!node) return;
  node.textContent = text;
  node.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 3200);
}

async function apiJson(url) {
  const response = await fetch(url);
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try { const body = await response.json(); if (body?.error) message = body.error; } catch { /* 非 JSON 错误体 */ }
    throw new Error(message);
  }
  return response.json();
}

function artifactRow(taskId, file) {
  const row = el('div', 'arch-art-row');
  const name = el('span', 'arch-art-path', file.path);
  name.title = file.path;
  row.append(name);
  if (file.label) row.append(el('span', 'arch-art-tag', file.label));
  for (const [label, action] of [[t('预览'), 'archive-artifact-view'], [t('下载'), 'archive-artifact-download']]) {
    const control = el('button', 'arch-art-btn', label);
    control.dataset.action = action;
    control.dataset.task = taskId;
    control.dataset.path = file.path;
    control.setAttribute('aria-label', `${label} ${file.path}`);
    row.append(control);
  }
  return row;
}

function panelFor(item) {
  const panel = el('div', 'arch-artifacts');
  panel.dataset.panel = item.taskId;
  const files = artifactCache.get(item.taskId);
  if (!files) { panel.append(el('div', 'arch-art-empty', t('正在读取产物…'))); return panel; }
  if (!files.length) {
    panel.append(el('div', 'arch-art-empty', item.kind === 'dag' ? t('该任务没有登记产物。') : t('串行链任务暂不提供产物。')));
    return panel;
  }
  panel.append(el('div', 'arch-art-title', t('产物（{0} 个）', files.length)));
  for (const file of files) panel.append(artifactRow(item.taskId, file));
  return panel;
}

function itemBlock(item) {
  const wrap = el('div', 'arch-item');
  wrap.dataset.task = item.taskId;
  const row = rowFor(item);
  const act = el('div', 'arch-act');
  const btn = el('button', 'arch-artifact-btn', t('产物'));
  btn.dataset.action = 'archive-artifacts';
  btn.dataset.task = item.taskId;
  btn.setAttribute('aria-label', t('查看 {0} 的产物', item.title));
  btn.setAttribute('aria-expanded', openTasks.has(item.taskId) ? 'true' : 'false');
  act.append(btn);
  row.append(act);
  wrap.append(row);
  if (openTasks.has(item.taskId)) wrap.append(panelFor(item));
  return wrap;
}

function rowFor(item) {
  const row = el('div', 'arch-row');
  const title = el('div', 'arch-task');
  title.append(el('div', 'arch-task-name', item.title));
  const source = item.kind === 'dag' ? t('{0} · {1} 节点', item.source, item.nodes.total) : t('{0}-serial · {1} 节点', item.source, item.nodes.total);
  title.append(el('div', 'arch-task-meta', source));
  title.append(el('div', 'arch-task-meta arch-task-usage', t('链计费 · {0}', archiveUsageText(item.usage))));
  const created = formatDateTime(item.createdAt);
  const closed = formatDateTime(item.archivedTime) || item.archivedAt;
  title.append(el('div', 'arch-task-meta arch-task-times', t('创建 {0} · 归档 {1}', created || t('未记录'), closed)));
  const pct = el('div', 'arch-pct', `${item.percent}%`);
  const reason = el('span', `status ${REASON[item.reason]?.cls || ''}`, REASON[item.reason]?.label || item.reason);
  const reasonBox = el('div', 'arch-reason'); reasonBox.append(reason);
  const date = el('div', 'arch-date', item.archivedAt);
  row.append(title, pct, reasonBox, date);
  return row;
}

function render() {
  const host = $('archive-section');
  if (!host) return;
  const filter = currentFilter();
  if (!items.length && !filter) { host.replaceChildren(); host.hidden = true; return; }
  host.hidden = false;
  const selectedLabel = $('project-filter')?.selectedOptions?.[0]?.textContent || '';
  const list = filter ? items.filter(item => item.project === filter || (!String(item.project || '').startsWith('/') && projectName(item.project) === selectedLabel)) : items;
  const wasOpen = host.querySelector('details')?.open ?? false;
  const details = el('details', 'arch-section');
  details.open = wasOpen;
  const summary = el('summary', 'arch-summary');
  summary.append(el('span', 'arch-title', t('已归档的任务环')));
  const count = el('span', 'status'); count.textContent = String(list.length); summary.append(count);
  summary.append(el('span', 'arch-sub', list.length ? summaryLine(list) : t('该项目暂无归档')));
  if (filter) { const scope = el('span', 'arch-scope', t('筛选：{0}', filter)); const spacer = el('span', 'arch-spacer'); summary.append(spacer, scope); }
  details.append(summary);
  const body = el('div', 'arch-body');
  if (!list.length) {
    body.append(el('div', 'arch-empty', filter ? t('该项目还没有已归档的任务环。') : t('还没有已归档的任务环。')));
  } else if (filter) {
    for (const item of list) body.append(itemBlock(item));
  } else {
    const groups = new Map();
    for (const item of list) { const key = projectName(item.project); if (!groups.has(key)) groups.set(key, []); groups.get(key).push(item); }
    for (const [name, rows] of groups) {
      const group = el('div', 'arch-group');
      group.append(el('div', 'arch-group-name', name));
      for (const item of rows) group.append(itemBlock(item));
      body.append(group);
    }
  }
  details.append(body);
  host.replaceChildren(details);
  for (const taskId of openTasks) if (!artifactCache.has(taskId)) loadArtifacts(taskId);
}

async function loadArtifacts(taskId) {
  if (artifactCache.has(taskId)) return;
  try {
    const data = await apiJson(`/api/archive/artifacts?taskId=${encodeURIComponent(taskId)}`);
    artifactCache.set(taskId, Array.isArray(data.files) ? data.files : []);
  } catch (error) {
    artifactCache.set(taskId, []);
    toast(t('产物读取失败：{0}', error.message));
  }
  render();
}

async function toggleArtifacts(taskId) {
  if (openTasks.has(taskId)) { openTasks.delete(taskId); render(); return; }
  openTasks.add(taskId);
  render();
  if (!artifactCache.has(taskId)) await loadArtifacts(taskId);
}

async function openArtifact(taskId, filePath) {
  return openArtifactPreview({ mode: 'archive', taskId, filePath, fetchJson: apiJson });
}

async function downloadArtifact(taskId, filePath) {
  return downloadArtifactFile({ taskId, filePath });
}

async function load() {
  try {
    const response = await fetch('/api/archive');
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data = await response.json();
    items = Array.isArray(data.archived) ? data.archived : [];
    render();
  } catch {
    const host = $('archive-section');
    if (host && !items.length) { host.hidden = true; }
  }
}

onLangChange(() => { if (typeof document !== 'undefined' && typeof document.getElementById === 'function') render(); });
export function startArchiveView() { load(); if (!timer) timer = setInterval(load, REFRESH_MS); }
export function refreshArchiveView() { load(); }

if (typeof document !== 'undefined') {
  const boot = () => {
    const host = $('archive-section');
    if (!host) return;
    host.addEventListener('click', event => {
      const button = event.target.closest?.('button[data-action]');
      if (!button || !host.contains(button)) return;
      const taskId = button.dataset.task || '';
      const filePath = button.dataset.path || '';
      if (button.dataset.action === 'archive-artifacts') { toggleArtifacts(taskId); return; }
      if (button.dataset.action === 'archive-artifact-view') { openArtifact(taskId, filePath).catch(error => toast(t('预览失败：{0}', error.message))); return; }
      if (button.dataset.action === 'archive-artifact-download') { downloadArtifact(taskId, filePath).catch(error => toast(t('下载失败：{0}', error.message))); }
    });
    startArchiveView();
    const select = $('project-filter');
    if (select) select.addEventListener('change', render);
    const clear = $('clear-project-filter');
    if (clear) clear.addEventListener('click', () => setTimeout(render, 0));
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
}
