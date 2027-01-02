import { t, i18nTable } from './i18n.mjs';
import { billingLabel } from '../mobile/src/core/billing.mjs';
import { formatState, formatTime, formatDateTime, formatElapsed, statusLabel, scheduleLabel, projectName, ruleLineStatus , formatModel } from './format.mjs';
import { billingText, splitRunSections, projectForRun, projectForCard, projectActivity, matchesProject, latestChainsByProject, ruleProject, chainUsage, chainNodeExecutors, projectUsageText, usageNotes } from './status-sections.mjs';
import { buildSerialView, progressOverview } from './progress-view.mjs';
import { missionTriggerButton, renderMissionDrawerMount, missionGateKind } from './mission-drawer.mjs';
import { copyReplyText, splitCopyBlocks, splitPassphrases } from '../mobile/src/features/passphrase/index.mjs';
export function el(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
let inlinePromptSeq = 0;
export function openInlinePrompt(hostEl, {
  kind = 'input',
  label = t('请输入说明'),
  placeholder = '',
  defaultValue = '',
  allowEmpty = true,
  confirmText = t('确认'),
  cancelText = t('取消'),
} = {}) {
  if (!hostEl) return Promise.resolve(null);
  const existing = hostEl.querySelector?.('[data-inline-prompt]');
  if (existing && typeof existing._cancelInlinePrompt === 'function') existing._cancelInlinePrompt();
  else if (existing?.remove) existing.remove();
  return new Promise(resolve => {
    let settled = false;
    const sheet = el('div', 'inline-sheet');
    const kindText = String(kind || 'input');
    sheet.dataset.inlinePrompt = kindText;
    sheet.setAttribute?.('data-inline-prompt', kindText);
    const inputId = `inline-prompt-${++inlinePromptSeq}`;
    const labelEl = el('label', 'inline-sheet-label');
    labelEl.htmlFor = inputId;
    labelEl.setAttribute?.('for', inputId);
    labelEl.append(el('strong', '', String(label ?? '')));
    const input = el('input', 'inline-sheet-input');
    input.type = 'text';
    input.id = inputId;
    input.name = 'inline-prompt';
    input.placeholder = String(placeholder ?? '');
    input.value = String(defaultValue ?? '');
    const hint = el('div', 'inline-sheet-hint');
    hint.hidden = true;
    const actions = el('div', 'inline-sheet-actions');
    const cancelBtn = el('button', 'button secondary', String(cancelText || t('取消')));
    cancelBtn.type = 'button';
    cancelBtn.dataset.inlineAction = 'cancel';
    cancelBtn.setAttribute?.('data-inline-action', 'cancel');
    const confirmBtn = el('button', 'button primary', String(confirmText || t('确认')));
    confirmBtn.type = 'button';
    confirmBtn.dataset.inlineAction = 'confirm';
    confirmBtn.setAttribute?.('data-inline-action', 'confirm');
    actions.append(cancelBtn, confirmBtn);
    sheet.append(labelEl, input, hint, actions);
    const finish = value => {
      if (settled) return;
      settled = true;
      sheet.remove?.();
      resolve(value);
    };
    const cancel = () => finish(null);
    const submit = () => {
      const trimmed = String(input.value ?? '').trim();
      if (!allowEmpty && !trimmed) {
        hint.textContent = t('请先填写内容后再提交');
        hint.hidden = false;
        input.focus?.();
        return;
      }
      finish(trimmed);
    };
    sheet._cancelInlinePrompt = cancel;
    cancelBtn.addEventListener('click', event => { event?.preventDefault?.(); event?.stopPropagation?.(); cancel(); });
    confirmBtn.addEventListener('click', event => { event?.preventDefault?.(); event?.stopPropagation?.(); submit(); });
    input.addEventListener('keydown', event => {
      if (event.isComposing) return;
      if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); submit(); }
      else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); cancel(); }
    });
    hostEl.append(sheet);
    input.focus?.();
    if (defaultValue) input.select?.();
  });
}
function empty(container, text) { container.replaceChildren(el('div', 'empty', text)); }
function badge(text, kind = '') { return el('span', `status ${kind}`, text); }
const projectText = project => t('项目 · {0}', project);
export function renderSummary(snapshot) {
  const view = formatState(snapshot);
  const items = [
    [t('正在运行'), view.active, t('Agent 正在处理'), ''],
    [t('等待重试'), view.waiting, t('排队或等待下一次尝试'), ''],
    [t('今日完成'), view.doneToday, t('输入与输出合计 {0} Token · 今日费用 {1}', view.tokens, view.cost), ''],
    // D-09（parity 复审 2026-12-03）：第 4 格与 App 同名同源——「待调度处理」，计数取 formatState.attention
    // （runs unknown/cancelled，与下方「待调度处理」面板同源同值）；「需要您处理」口径收敛到待我处理页/卡片区。
    [t('待调度处理'), view.attention, t('失联或已停止的任务，调度方按契约自行处理'), 'attention'],
  ];
  return items.map(([label, value, note, kind]) => { const card = el('article', `metric ${kind}`); card.append(el('div', 'metric-label', label), el('div', 'metric-value', String(value)), el('div', 'metric-note', note)); return card; });
}
// capacity-ui（surface capacity-and-mission）：总览调度事实面板。
// 只展示服务端可核验字段（capacityStatus.running/queued/configuredCapacity/dispatchable/waitingReason，
// 见 src/capacity-status.mjs）；派生展示态 idle/active/serial-wait/capacity-reached/failure-blocked/unverified/unknown
// 仅用于文案归因，绝不把串行等待、无可执行任务或未知状态误报为「容量不足」。
// 契约不变量：#capacity-status 容器上的 [data-capacity-status]（=waitingReason 原值）与
// 「正在执行/可立即派发/已配置容量/等待条件」四格文案被 browser.spec 与 scheduling-design-evidence 断言，不得改动。
const CAPACITY_WAITING_LABELS = i18nTable({
  none: '暂无排队任务',
  'configured-capacity-reached': '已达配置上限',
  'serial-wait': '串行/依赖等待',
  'dependency-wait': '串行/依赖等待',
  'failure-blocked': '失败任务阻塞',
  'blocked-by-failures': '失败任务阻塞',
  unknown: '调度状态待核验',
  rule_limit: '规则限额',
  slot_limit: 'DAG 槽位占用',
  resource_throttle: '资源保护',
  platform_detoured: '平台绕行',
  rule_paused: '规则已暂停',
  hub_unrouted: '派发未路由',
  hub_queued_unverified: '中台排队原因待核验',
  dispatch_pending: '等待派发',
  dispatch_error: '派发失败',
  paused_or_gated: '暂停或等待决策',
  external_waiting: '等待外部条件',
  dag_cancelling: '正在取消',
  unknown_status: '执行状态未知',
  // 'unverified' 不在表中：按 queued 是否可核验动态生成文案
});
const CAPACITY_STATE_HINTS = i18nTable({
  idle: '空闲：当前无运行任务也无排队任务，属正常状态，不代表容量不足。',
  active: '有任务正在正常推进，暂无排队积压。',
  'serial-wait': '其余节点等待前置任务完成，属正常串行等待，不代表容量不足。',
  'capacity-reached': '存在可运行任务，但当前并发已达配置上限；任务完成后释放容量，其他规则的工作可继续。',
  'failure-blocked': '存在因失败而阻塞的任务，等待调度方处理，并非容量不足。',
  unverified: '调度状态暂不可核验：已显示可核验部分，等待原因待核验，不误判为容量已满。',
  unknown: '无法核验当前执行数与容量，相关数值按「待核验」显示，不误判为容量已满。',
});
export function deriveCapacityState(reason, running, queued) {
  if (reason === 'unknown' || !Number.isSafeInteger(running)) return 'unknown';
  if (reason === 'configured-capacity-reached') return 'capacity-reached';
  if (reason === 'serial-wait' || reason === 'dependency-wait') return 'serial-wait';
  if (reason === 'failure-blocked' || reason === 'blocked-by-failures') return 'failure-blocked';
  if (reason === 'none') return running === 0 && queued === 0 ? 'idle' : 'active';
  return 'unverified';
}
export function renderCapacityStatus(status = null) {
  const waitingReason = String(status?.waitingReason || 'unknown');
  const runningRaw = Number.isSafeInteger(status?.running) ? status.running : null;
  const queued = Number.isSafeInteger(status?.queued) ? status.queued : null;
  const running = runningRaw === null ? t('待核验') : String(runningRaw);
  const capacity = Number.isSafeInteger(status?.configuredCapacity) ? String(status.configuredCapacity) : t('待核验');
  const dispatchable = Number.isSafeInteger(status?.dispatchable) ? String(status.dispatchable) : t('待核验');
  const state = deriveCapacityState(waitingReason, runningRaw, queued);
  const waiting = waitingReason === 'unverified'
    ? (queued === null ? t('调度状态待核验') : t('有 {0} 个排队任务，原因待核验', queued))
    : CAPACITY_WAITING_LABELS[waitingReason] || t('调度状态待核验');
  const panel = el('section', 'panel capacity-status-panel');
  panel.dataset.capacityStatus = waitingReason;
  panel.dataset.capacityState = state;
  const heading = el('div', 'panel-heading');
  heading.append(el('div', '', t('调度状态')), el('span', 'subtle', t('仅显示已核验事实')));
  const grid = el('div', 'capacity-status-grid');
  for (const [metric, label, value, note] of [
    ['running', '正在执行', running, '已观测为 claimed 的执行轮次'], // i18n-key
    ['dispatchable', '可立即派发', dispatchable, '缺少跨规则可执行性与有效限制证明'], // i18n-key
    ['capacity', '已配置容量', capacity, '配置值，不代表可用空位'], // i18n-key
    ['waiting', '等待条件', waiting, '排队原因仅在证据充分时归因'], // i18n-key
  ]) {
    const item = el('div', 'capacity-status-item');
    item.dataset.metric = metric;
    item.append(el('div', 'metric-label', t(label)), el('div', 'capacity-status-value', value), el('div', 'metric-note', t(note)));
    grid.append(item);
  }
  const hint = el('div', 'subtle capacity-status-hint', CAPACITY_STATE_HINTS[state] || CAPACITY_STATE_HINTS.unknown);
  hint.dataset.capacityHint = state;
  hint.style.padding = '12px 20px 14px';
  panel.append(heading, grid, hint);
  for (const dag of status?.dags || []) {
    const facts = dag.dispatchStatus;
    if (!facts) continue;
    const counts = facts.counts || {};
    const note = el('p', 'subtle', t('{0} · 可运行待派发 {1} · 等待依赖 {2} · 有效并行上限 {3}', dag.planId || dag.runId, counts.runnableUndispatched ?? t('待核验'), counts.dependencyWaiting ?? t('待核验'), facts.limits?.effective ?? t('待核验')));
    note.style.padding = '0 20px 12px';
    panel.append(note);
  }
  return [panel];
}
export function renderEnvironment(snapshot) {
  const items = [...(snapshot.agents || []), ...(snapshot.channels || [])];
  if (!items.length) return [el('div', 'empty', t('还没有在线运行环境。'))];
  return items.map(item => { const row = el('div', 'list-row'); const text = el('div'); text.append(el('div', 'row-title', item.name || item.id), el('div', 'row-meta', item.worker || t('通知通道'))); row.append(text, badge(item.online ? t('在线') : t('离线'), item.online ? 'good' : 'bad')); return row; });
}
export function renderTimers(snapshot) {
  if (!(snapshot.timers || []).length) return [el('div', 'empty', t('没有等待到期的复查。'))];
  return snapshot.timers.map(timer => { const row = el('div', 'list-row'); const text = el('div'); text.append(el('div', 'row-title', timer.rule), el('div', 'row-meta', timer.about || timer.key)); row.append(text, el('time', 'row-meta', formatTime(timer.at))); return row; });
}
function projectChip(cwd) {
  const full = String(cwd || '').trim();
  const chip = el('span', 'chip', t('项目 · {0}', projectName(full)));
  if (full) chip.title = full;
  return chip;
}
export function renderRules(snapshot, rules, models = {}) {
  if (!rules.length) return [el('div', 'empty', t('还没有调度规则，点击“新建规则”开始。'))];
  return rules.map(rule => {
    const line = (snapshot.lines || []).find(item => item.name === rule.name);
    const status = ruleLineStatus(line);
    const card = el('article', `rule-card${line?.paused ? ' paused' : ''}`); card.dataset.rule = rule.name;
    const top = el('div', 'rule-top'); top.append(el('div', 'rule-name', rule.name), badge(status.label, status.kind));
    const description = el('p', 'rule-description', rule.prompt || t('未填写处理说明'));
    const meta = el('div', 'rule-meta'); meta.append(el('span', 'chip', scheduleLabel(rule)), projectChip(rule.cwd), el('span', 'chip', `Agent · ${rule.to}`), el('span', 'chip', t('模型 · {0}', formatModel(models[rule.to] || t('未配置')))), el('span', 'chip', rule.resume ? t('续接会话') : t('新会话')));
    if (status.detail) meta.append(el('span', 'chip', status.detail));
    const actions = el('div', 'actions');
    actions.append(button(t('立即运行'), 'run', rule.name, 'secondary', !!line?.paused));
    actions.append(button(line?.paused ? t('恢复') : t('暂停'), line?.paused ? 'resume' : 'pause', rule.name, 'secondary'));
    actions.append(button(t('编辑'), 'edit', rule.name, 'secondary'));
    card.append(top, description, meta, actions); return card;
  });
}
// 语音按钮：事件委托由 voice-ui.mjs 统一处理；鸿蒙壳 html[data-shell='harmony'] 下统一走系统输入法语音，跳过自建按钮挂载。
const isHarmonyShell = () => typeof document !== 'undefined' && document.documentElement?.dataset?.shell === 'harmony';
function micButton() {
  if (isHarmonyShell()) return document.createDocumentFragment();
  const node = el('button', 'button secondary voice-mic', '🎤');
  node.type = 'button'; node.title = t('语音输入'); node.setAttribute('aria-label', t('语音输入')); return node;
}
function button(text, action, id, style = 'secondary', disabled = false) { const node = el('button', `button ${style}`, text); node.type = 'button'; node.dataset.action = action; node.dataset.id = id; node.disabled = disabled; return node; }
export function renderRuns(snapshot, rules = []) {
  const runs = snapshot.runs || [];
  if (!runs.length) return [el('div', 'empty', t('还没有执行轮次。'))];
  return runs.map(run => {
    const card = el('article', 'run-card'); const top = el('div', 'run-top'); const title = el('div'); title.append(el('div', 'run-name', `#${run.id} · ${run.rule}`), el('div', 'row-meta', t('{0} · {1} · 尝试 {2} 次', run.agent, formatTime(run.createdAt), run.attempts || 0))); top.append(title, badge(statusLabel(run.state), run.state === 'unknown' ? 'bad' : run.state === 'done' ? 'good' : ''));
    const project = projectForRun(run, rules);
    const summary = el('p', `run-summary${run.error ? ' run-error' : ''}`, `${run.error || run.summary || t('这一轮还没有结论。')}`);
    card.append(top, projectChip(project), summary);
    if (run.usage?.billing || run.usageNoModel) card.append(el('div', 'row-meta', billingText(run)));
    if (run.link && /^(https?:|codex:|claude:)/.test(run.link)) { const link = el('a', 'text-button', t('打开原会话')); link.href = run.link; link.rel = 'noreferrer'; card.append(link); }
    if (globalThis.location?.protocol !== 'nomoto:' && ['claimed', 'queued'].includes(run.state)) { const actions = el('div', 'actions'); actions.append(button(t('停止这一轮'), 'cancel', String(run.id), 'danger')); card.append(actions); }
    return card;
  });
}
function passphraseNode(value) {
  const wrap = el('span', 'passphrase');
  wrap.append(t('「{0}」', value));
  const button = el('button', 'copy-phrase', t('复制'));
  button.type = 'button';
  button.title = t('复制这句口令（不含引号）');
  button.addEventListener('click', async () => {
    const ok = await copyReplyText(value);
    button.textContent = ok ? t('已复制') : t('复制失败');
    setTimeout(() => { button.textContent = t('复制'); }, 1200);
  });
  wrap.append(button);
  return wrap;
}

function copyBlockNode({ language, text }) {
  const box = el('div', 'copy-block');
  const bar = el('div', 'copy-block-bar');
  const copy = el('button', 'copy-block-button', t('复制'));
  copy.type = 'button';
  copy.setAttribute('aria-live', 'polite');
  let reset;
  copy.addEventListener('click', async () => {
    const ok = await copyReplyText(text);
    clearTimeout(reset);
    copy.textContent = ok ? t('已复制') : t('复制失败');
    box.classList.toggle('copy-block-failed', !ok);
    reset = setTimeout(() => {
      copy.textContent = t('复制');
      box.classList.remove('copy-block-failed');
    }, 1200);
  });
  bar.append(el('span', 'copy-block-language', language), copy);
  box.append(bar, el('pre', null, text));
  return box;
}

const FINAL_REPORT_PATH_RE = /(?:^|[\s：:`(（])(docs\/[A-Za-z0-9._-]+-report\.md)(?=$|[\s（()）`\n，。、,;；])/;

// 从收口消息中提取终态报告直达元信息（兼容结构化 finalReport 字段与经存档往返后的纯文本收口消息）。
export function extractFinalReportMeta(message) {
  if (!message || typeof message !== 'object' || message.role === 'user') return null;
  if (message.finalReport && typeof message.finalReport === 'object' && typeof message.finalReport.reportPath === 'string' && message.finalReport.reportPath.trim()) {
    return { ...message.finalReport, reportPath: message.finalReport.reportPath.trim() };
  }
  const text = String(message.text || '');
  if (!text || (!text.includes('任务链已收口') && !text.includes('DAG 终态交付报告') && !text.includes('在「产物」页打开完整报告'))) return null; // i18n-ignore: archived report markers
  const match = FINAL_REPORT_PATH_RE.exec(text);
  if (!match) return null;
  const runMatch = /根\s*Run[：:]\s*([A-Za-z0-9._-]+)/.exec(text);
  return {
    reportPath: match[1],
    runId: runMatch ? runMatch[1] : null,
  };
}

const ARTIFACT_LABEL_BY_EXT = {
  html: '网页预览', htm: '网页预览', // i18n-key: translated at rendering
  pdf: 'PDF 文档', // i18n-key
  md: '文档', markdown: '文档', txt: '文档', rst: '文档', adoc: '文档', rtf: '文档', // i18n-key
  png: '图片', jpg: '图片', jpeg: '图片', gif: '图片', webp: '图片', svg: '图片', bmp: '图片', avif: '图片', ico: '图片', heic: '图片', heif: '图片', // i18n-key
  mp4: '视频', webm: '视频', mov: '视频', m4v: '视频', ogv: '视频', mkv: '视频', avi: '视频', // i18n-key
  mp3: '音频', wav: '音频', m4a: '音频', aac: '音频', ogg: '音频', oga: '音频', opus: '音频', flac: '音频', weba: '音频', // i18n-key
  apk: '安装包', hap: '安装包', app: '安装包', ipa: '安装包', dmg: '安装包', pkg: '安装包', msi: '安装包', exe: '安装包', deb: '安装包', rpm: '安装包', appimage: '安装包', // i18n-key
  zip: '压缩包', tar: '压缩包', gz: '压缩包', tgz: '压缩包', bz2: '压缩包', xz: '压缩包', '7z': '压缩包', rar: '压缩包', // i18n-key
  doc: '办公文档', docx: '办公文档', xls: '办公文档', xlsx: '办公文档', ppt: '办公文档', pptx: '办公文档', csv: '办公文档', ods: '办公文档', odt: '办公文档', odp: '办公文档', // i18n-key
};

function fallbackArtifactLabel(file) {
  if (file?.source === 'dag-final-report') return 'DAG 终态交付报告'; // i18n-key
  const target = String(file?.path || file?.name || '');
  const base = target.split(/[\\/]/).pop() || '';
  const match = /\.([a-z0-9]+)$/i.exec(base);
  const ext = match ? match[1].toLowerCase() : '';
  if (ext && ARTIFACT_LABEL_BY_EXT[ext]) return ARTIFACT_LABEL_BY_EXT[ext];
  return file?.kind === 'doc' ? '文档' : '文件'; // i18n-key
}

export function renderArtifactPanel(sessionId, artifactsPanel) {
  const panel = el('div', 'artifact-panel');
  panel.setAttribute('aria-label', t('会话产物文件'));
  if (!artifactsPanel.files.length) panel.append(el('p', 'row-meta', t('没有找到会话产物文件。')));
  for (const file of artifactsPanel.files) {
    const row = el('div', 'artifact-row');
    const item = el('span', 'artifact-name', file.path);
    const sizeText = file.size >= 1048576 ? `${Math.round(file.size / 1048576)}MB` : `${Math.max(1, Math.round(file.size / 1024))}KB`;
    item.title = `${file.name || file.path} · ${sizeText}${Number.isInteger(file.turn) && file.turn > 0 ? t(' · 第 {0} 轮', file.turn) : ''}${file.sha256 ? ` · .sha256 ${file.sha256.slice(0, 12)}` : ''}`;
    row.append(item);
    const tagText = file.labelSource === 'inferred' ? t(file.label || fallbackArtifactLabel(file)) : (typeof file.label === 'string' && file.label.trim()) || t(fallbackArtifactLabel(file));
    const tag = el('span', 'chip artifact-tag', tagText);
    tag.title = tagText;
    row.append(tag);
    if (file.missing === true) {
      row.classList.add('artifact-row-missing');
      row.dataset.missing = '1';
      row.append(el('span', 'chip artifact-missing-tag', t('原文件已不在工作区')));
      const control = button(t('下载'), 'artifact-download', sessionId, 'secondary');
      control.dataset.path = file.path;
      control.disabled = true;
      control.setAttribute('aria-disabled', 'true');
      control.setAttribute('aria-label', t('原文件已不在工作区，无法下载 {0}', file.path));
      control.title = t('原文件已不在工作区，无法下载');
      row.append(control);
      panel.append(row);
      continue;
    }
    const overLimit = false;
    if (overLimit) {
      row.classList.add('artifact-row-over-limit');
      row.dataset.overDownloadLimit = '1';
      row.append(el('span', 'chip artifact-limit-tag', t('超过上限')));
      const control = button(t('下载'), 'artifact-download', sessionId, 'secondary');
      control.dataset.path = file.path;
      control.disabled = true;
      control.setAttribute('aria-disabled', 'true');
      control.setAttribute('aria-label', t('超过上限，无法下载 {0}', file.path));
      control.title = t('文件超过 300MB 下载上限，无法下载');
      row.append(control);
      panel.append(row);
      continue;
    }
    // 所有未超限产物都可下载；文档、图片、PDF 额外给「预览」（浏览器能渲染的类型），与 App 端能力对齐。
    // 其他二进制无法在网页内预览，只给下载并在悬停说明，不假装能看。
    const previewable = /\.(md|markdown|html?|png|jpe?g|gif|webp|pdf)$/i.test(file.path);
    for (const [label, action] of previewable ? [[t('预览'), 'artifact-view'], [t('下载'), 'artifact-download']] : [[t('下载'), 'artifact-download']]) {
      const control = button(label, action, sessionId, 'secondary');
      control.dataset.path = file.path;
      control.setAttribute('aria-label', `${label} ${file.path}`);
      if (!previewable) control.title = t('该类型无法在线预览，下载后用本机应用打开');
      row.append(control);
    }
    panel.append(row);
  }
  return panel;
}

export const switchPlatformTargetLabel = id => ({ 'codex-full': 'Codex', codex: 'Codex', claude: 'Claude Code', antigravity: 'Antigravity', workbuddy: 'WorkBuddy', easycode: 'Easy Code' }[id] || String(id || ''));

// 会话内切换平台（design:session-switch-platform）：限额确认卡与切换分隔条；文案与 App 写路由同源口径。
export function renderSwitchPlatformCard(session) {
  if (!session?.quotaNotice || ['closing', 'closed'].includes(session.status)) return null;
  if (!['normal', 'design'].includes(session.kind || 'normal')) return null;
  const targetId = session.fallbackPlatform || null;
  if (!targetId || targetId === session.platform) return null;
  const targetLabel = session.fallbackPlatformLabel || switchPlatformTargetLabel(targetId);
  const originLabel = session.platformLabel || session.platform || t('当前平台');
  const box = el('div', 'switch-card'); box.dataset.switchCard = 'quota';
  const h = el('h3', '', t('{0} 额度已用完', originLabel));
  const p = el('p', '', t('切到备用平台 {0} 接着当前进度继续吗？不用手动关闭会话，历史对话和已选决策都会带过去。', targetLabel));
  const row = el('div', 'actions');
  const go = button(t('切换到 {0} 继续', targetLabel), 'switch-session-platform', session.id, 'primary'); go.dataset.platform = targetId;
  const skip = button(t('暂不切换'), 'dismiss-quota-switch', session.id, 'secondary'); skip.dataset.key = `${session.id}:${session.quotaNoticeAt || session.messages?.at(-1)?.at || ''}`;
  row.append(go, skip);
  box.append(h, p, row);
  return box;
}

function chatBubble(message, session = null) {
  if (message.switchDivider) {
    const divider = el('div', 'switch-divider', message.text ?? '');
    divider.dataset.switchDivider = '1';
    return divider;
  }
  const gateKind = missionGateKind(message.text);
  if (gateKind) {
    const gate = el('div', `mission-gate-notice ${gateKind}`);
    gate.dataset.gateNotice = gateKind;
    gate.append(el('div', 'mission-gate-text', message.text), el('div', 'bubble-time', formatTime(message.at)));
    return gate;
  }
  const bubble = el('div', `bubble ${message.role === 'user' ? 'user' : 'agent'}`);
  const text = el('div', 'bubble-text');
  if (message.role === 'user') text.textContent = message.text ?? '';
  else for (const part of splitCopyBlocks(message.text)) {
    if (part.type === 'copy-block') text.append(copyBlockNode(part));
    else for (const phrase of splitPassphrases(part.text)) {
      text.append(phrase.type === 'passphrase' ? passphraseNode(phrase.value) : document.createTextNode(phrase.text));
    }
  }
  bubble.append(text);
  const reportMeta = extractFinalReportMeta(message);
  if (reportMeta && session?.id) {
    bubble.classList.add('final-report-closeout');
    bubble.dataset.reportPath = reportMeta.reportPath;
    if (reportMeta.runId) bubble.dataset.reportRunId = reportMeta.runId;
    const footer = el('div', 'actions final-report-actions');
    const open = button(t('在「产物」页打开完整报告'), 'artifact-view', session.id, 'primary');
    open.dataset.path = reportMeta.reportPath;
    open.setAttribute('aria-label', t('在「产物」页打开完整报告 {0}', reportMeta.reportPath));
    footer.append(open);
    bubble.append(footer);
  }
  bubble.append(el('div', 'bubble-time', formatTime(message.at)));
  return bubble;
}
// 乐观上屏气泡（对齐 App composer-ux）：已点发送、服务端尚未确认的消息；失败回滚为「发送失败」并保留原文可重试。
function pendingMessageBubble(sessionId, item) {
  const bubble = el('div', 'bubble user');
  bubble.append(el('div', 'bubble-text', item.text), el('div', 'bubble-time', item.sendState === 'failed' ? t('发送失败') : t('发送中…')));
  if (item.sendState === 'failed') {
    const retry = queueOp(t('重试'), 'retry-send', `${sessionId}:${item.localId}`, t('用原文重发这条消息'));
    retry.classList.add('session-retry');
    retry.title = t('原文与附件已保留，点击重发');
    bubble.append(retry);
  }
  return bubble;
}
// 附件 accept 列表与 App composer（mobile/app/www/pages/sessions.mjs）逐字一致；放开全部文件类型，数量/大小服务端为唯一权威，客户端仅预检。
export const SESSION_ATTACHMENT_ACCEPT = '*/*';
// 待发附件芯片：渲染路径（renderSessionCard）与命令式刷新（app.mjs，卡片被钉住时）共用同一状态源。
export function renderSessionAttachmentChips(sessionId, items = []) {
  return items.map((item, index) => {
    const chip = el('span', 'chip session-attachment-chip');
    if (String(item.type || '').startsWith('image/')) {
      const preview = el('img', 'session-attachment-image');
      preview.alt = t('预览 {0}', item.name);
      preview.src = `data:${item.type};base64,${item.dataBase64}`;
      preview.style.maxWidth = '72px';
      preview.style.maxHeight = '48px';
      preview.style.borderRadius = '4px';
      chip.append(preview);
    }
    const remove = queueOp('✕', 'session-attachment-remove', `${sessionId}:${index}`, t('移除附件 {0}', item.name));
    chip.append(el('span', '', `${item.name} · ${Math.ceil(item.size / 1024)}KB`), remove);
    return chip;
  });
}
// 队列为空时「立即引导」不可用的就地提示（设计稿 ② E，与 App 同文案）。
export const QUEUE_EMPTY_HINT = '队列里没有消息，无需引导'; // i18n-key：使用处 t() 翻译
// 「立即引导」结果提示：按服务端 steered 区分送进当前轮 / 适配器暂不支持而置顶等待（与 App 同文案）。
export const steerNotice = result => result?.steered === 'queued'
  ? t('当前平台暂不支持运行中引导，这条已置顶，本轮结束后第一个发出。')
  : result?.steered === 'started' ? t('已立即发送：会话空闲，这条已作为新一轮发出。') : t('已立即引导：这条排队消息已送进当前轮。');
// 状态行文字（设计稿 ② B，与 App buildRunStatus 同源字段）：最近活动 + 已运行时长；空闲返回空串（整行隐藏）。
export function composerStatusText(session, now = Date.now()) {
  if (!session || !(session.busy === true || session.turnStartedAt)) return '';
  const activity = String(session.activity || '').trim();
  const elapsed = session.turnStartedAt ? formatElapsed(session.turnStartedAt, now) : '';
  const text = [activity, elapsed ? t('已运行 {0}', elapsed) : ''].filter(Boolean).join(' · ');
  return text || t('处理中…');
}
// 状态行节点：可见部分只有变化的小字；「Agent 正在响应」只给读屏（与 App 的读屏标签同做法），视觉上不出现。
export function renderComposerStatusLine(text) {
  const line = el('div', 'composer-status-line agent-working');
  line.setAttribute('role', 'status');
  line.append(el('span', 'sr-only', t('Agent 正在响应 · ')), el('span', 'composer-status-text', text));
  return line;
}
// —— 会话上下文圆环（Spec §2.3 / §3 / §5，设计基线 session-composer-context-ring-web）——
// 普通/设计会话输入框工具行「发送」紧邻左侧常驻；调度（scheduling）/hub 会话与已关闭会话绝不渲染圆环与弹层。
// 弹层开合与「手动压缩进行中」状态存模块级 Map：2 秒轮询重渲染只重建 DOM，不丢开合/进行状态，也不打断输入框草稿。
const contextPopoverOpen = new Map(); // sessionId -> true
const contextCompactPending = new Map(); // sessionId -> true
const CONTEXT_RING_LEVELS = ['green', 'orange', 'red', 'unknown'];
const CONTEXT_COMPACT_MODES = ['plugin-fold', 'native', 'unsupported'];
export const CONTEXT_COMPACT_MODE_LABELS = i18nTable({
  'plugin-fold': '已接线 billion-context：手动压缩会让模型立即调用插件，把较早的历史折叠成摘要。',
  native: '原生 /compact 路径：本会话未接线 billion-context，手动压缩将向宿主发送原生 /compact 命令折叠上下文。',
  unsupported: '当前宿主不支持上下文压缩：未接线 billion-context，且宿主不支持原生 /compact。可在插件市场安装 billion-context 后重试。',
});
export function isContextPopoverOpen(sessionId) { return contextPopoverOpen.get(sessionId) === true; }
export function toggleContextPopover(sessionId, next = null) {
  const open = next === null ? !isContextPopoverOpen(sessionId) : Boolean(next);
  if (open) contextPopoverOpen.set(sessionId, true); else contextPopoverOpen.delete(sessionId);
  return open;
}
export function isContextCompactPending(sessionId) { return contextCompactPending.get(sessionId) === true; }
export function setContextCompactPending(sessionId, pending = false) {
  if (pending) contextCompactPending.set(sessionId, true); else contextCompactPending.delete(sessionId);
}
// 只有普通/设计会话且 contextUsage 未被显式裁定 applicable:false 才渲染；调度会话固定 applicable:false，直接不渲染。
export function contextUsageForSession(session) {
  if (!session || session.hub) return null;
  if (!['normal', 'design'].includes(session.kind || 'normal')) return null;
  const usage = session.contextUsage && typeof session.contextUsage === 'object' ? session.contextUsage : null;
  if (usage && usage.applicable === false) return null;
  return usage || {};
}
export function renderContextRing(session) {
  const usage = contextUsageForSession(session);
  if (!usage || !session?.id) return null;
  const level = CONTEXT_RING_LEVELS.includes(usage.level) ? usage.level : 'unknown';
  const percent = Number(usage.percent);
  const known = level !== 'unknown' && Number.isFinite(percent) && Number(usage.ratio) >= 0;
  const ratio = known ? Math.min(1, Math.max(0, Number(usage.ratio))) : 0;
  const sessionId = String(session.id);
  const open = isContextPopoverOpen(sessionId);
  const pending = isContextCompactPending(sessionId);
  const wrap = el('div', `session-context-ring is-${level}${open ? ' is-open' : ''}`);
  wrap.dataset.contextRing = sessionId;
  const ring = el('button', 'session-context-ring-btn');
  ring.type = 'button';
  ring.dataset.action = 'context-ring-toggle';
  ring.dataset.id = sessionId;
  ring.setAttribute('aria-haspopup', 'dialog');
  ring.setAttribute('aria-expanded', open ? 'true' : 'false');
  ring.setAttribute('aria-label', known ? t('上下文占用 {0}%，点击查看明细与手动压缩', Math.round(percent)) : t('上下文占用未知，点击查看说明'));
  ring.title = known ? t('上下文占用 {0}% · 点击查看明细与手动压缩', Math.round(percent)) : t('上下文占用未知（灰环）· 点击查看说明');
  const NS = 'http://www.w3.org/2000/svg';
  const circumference = 2 * Math.PI * 9;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('class', 'context-ring-svg');
  svg.setAttribute('aria-hidden', 'true');
  const track = document.createElementNS(NS, 'circle');
  for (const [key, value] of [['cx', '12'], ['cy', '12'], ['r', '9']]) track.setAttribute(key, value);
  track.setAttribute('class', 'context-ring-track');
  const arc = document.createElementNS(NS, 'circle');
  for (const [key, value] of [['cx', '12'], ['cy', '12'], ['r', '9']]) arc.setAttribute(key, value);
  arc.setAttribute('class', 'context-ring-arc');
  arc.setAttribute('stroke-dasharray', circumference.toFixed(2));
  arc.setAttribute('stroke-dashoffset', (circumference * (1 - ratio)).toFixed(2));
  arc.setAttribute('transform', 'rotate(-90 12 12)');
  svg.append(track, arc);
  ring.append(svg);
  if (known) ring.append(el('span', 'context-ring-pct', `${Math.round(percent)}%`));
  const popover = el('div', 'context-usage-popover');
  popover.dataset.contextPopover = sessionId;
  popover.setAttribute('role', 'dialog');
  popover.setAttribute('aria-label', t('会话 {0} 上下文占用详情', sessionId));
  popover.append(el('strong', 'context-usage-title', t('上下文占用')));
  if (known) {
    const used = Number.isFinite(Number(usage.usedTokens)) ? Number(usage.usedTokens).toLocaleString('en-US') : t('未知');
    const window_ = Number.isFinite(Number(usage.windowTokens)) ? Number(usage.windowTokens).toLocaleString('en-US') : t('未知');
    popover.append(el('p', 'context-usage-line', t('已用 {0} / {1} tokens（约 {2}%）', used, window_, Math.round(percent))));
  } else {
    popover.append(el('p', 'context-usage-line', t('当前模型的上下文窗口尚未映射，无法测量占用；灰环是诚实展示，不代表零占用。')));
  }
  const mode = CONTEXT_COMPACT_MODES.includes(usage.compactMode) ? usage.compactMode : 'unsupported';
  popover.append(el('p', 'context-usage-line context-usage-muted', CONTEXT_COMPACT_MODE_LABELS[mode]));
  const busy = session.busy === true;
  const unsupported = usage.compactSupported === false || mode === 'unsupported';
  const compactBtn = el('button', 'button secondary context-compact-btn', pending ? t('压缩中…') : t('手动压缩'));
  compactBtn.type = 'button';
  compactBtn.dataset.action = 'session-compact';
  compactBtn.dataset.id = sessionId;
  compactBtn.disabled = pending || busy || unsupported;
  compactBtn.title = pending ? t('手动压缩进行中，等待本轮结束…')
    : busy ? t('会话忙碌：当前轮结束后可手动压缩')
      : unsupported ? t('当前宿主不支持上下文压缩') : '';
  popover.append(compactBtn);
  wrap.append(ring, popover);
  return wrap;
}
function queueOp(text, action, id, ariaLabel) {
  const node = el('button', 'queue-op', text);
  node.type = 'button';
  node.dataset.action = action;
  node.dataset.id = id;
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  return node;
}

export const SESSION_KIND_LABELS = i18nTable({ normal: '普通', scheduling: '调度', design: '设计' });

export function sessionItemStatus(session) {
  const busy = Boolean(session?.busy || session?.turnStartedAt);
  const label = String(session?.statusText || (busy ? t('运行中') : session?.status === 'error' ? t('异常') : session?.status === 'idle' ? t('待命') : session?.status || t('待命'))).trim();
  const kind = session?.status === 'error' ? 'bad' : busy ? 'warn' : session?.status === 'idle' ? 'good' : '';
  return { label, kind, busy };
}

// 会话管理屏（设计基线 screen-design）：左侧紧凑条目列表；点击条目在右侧工作区打开会话。
export function renderSessionItems(sessions = [], { collapsed = {} } = {}) {
  if (!sessions.length) return [el('div', 'empty', t('还没有该类型的会话。'))];
  return sessions.map(session => {
    const kind = session.kind || 'scheduling';
    const st = sessionItemStatus(session);
    const item = el('article', `session-item${collapsed[session.id] ? ' collapsed' : ''}${st.busy ? ' is-busy' : ''}`);
    item.dataset.session = session.id; item.dataset.kind = kind; item.dataset.ws = `s:${session.id}`; item.dataset.status = session.status || '';
    const title = sessionTitle(session);
    const created = String(formatTime(session.createdAt)).split(' ')[0].replace('/', '-');
    const last = [...(session.messages || [])].reverse().find(message => message.text);
    const preview = String(last?.text || session.prompt || '').trim().replace(/\s+/g, ' ');
    const select = el('button', 'session-select');
    select.type = 'button'; select.dataset.action = 'select-session'; select.dataset.id = session.id;
    select.setAttribute('aria-label', t('选择会话 {0}', session.id));
    const previewNode = el('small', '', '');
    previewNode.dataset.sessionPreview = '';
    const missionGoal = !isHarmonyShell() && ['normal', 'design'].includes(kind)
      ? String(session.mission?.goal || '').trim().replace(/\s+/g, ' ')
      : '';
    if (missionGoal) {
      // 主线进度只对普通/设计会话展示（调度会话不启用主线归纳/门检，missionItemsManual 由后端保管、前端不覆盖）。
      // data-mission-progress 供浏览器回归与设计证据采集精准断言可核验进度。
      const items = Array.isArray(session.mission?.items) ? session.mission.items : [];
      const done = items.filter(entry => entry?.done === true).length;
      if (items.length) previewNode.dataset.missionProgress = `${done}/${items.length}`;
      const prefix = items.length ? t('主线 {0}/{1} · ', done, items.length) : t('主线 · ');
      const shortGoal = missionGoal.length > 28 ? `${missionGoal.slice(0, 28)}…` : missionGoal;
      previewNode.classList.add('mission-hit');
      previewNode.textContent = `${prefix}${shortGoal}${session.queuedCount ? t(' · 排队 {0}', session.queuedCount) : ''}`;
    } else {
      previewNode.textContent = `${preview.length > 28 ? `${preview.slice(0, 28)}…` : preview}${session.queuedCount ? t(' · 排队 {0}', session.queuedCount) : ''}`;
    }
    select.append(
      el('strong', '', title.length > 36 ? `${title.slice(0, 36)}…` : title),
      el('span', '', `${projectName(session.project || '')} · ${created}`),
      previewNode,
    );
    const statusTag = badge(st.label, st.kind);
    statusTag.dataset.sessionStatus = '';
    const actions = el('div', 'session-item-actions');
    const collapse = el('button', '', '⌃');
    collapse.type = 'button'; collapse.dataset.action = 'collapse-session'; collapse.dataset.id = session.id;
    collapse.title = collapsed[session.id] ? t('展开会话摘要') : t('折叠会话摘要');
    collapse.setAttribute('aria-label', collapse.title);
    const archive = el('button', '', '□');
    archive.type = 'button'; archive.dataset.action = 'archive-session'; archive.dataset.id = session.id;
    archive.title = t('归档会话（保留转录，可在已归档与历史查看或继续）');
    archive.setAttribute('aria-label', t('归档会话'));
    actions.append(collapse, archive);
    item.append(select, statusTag, actions);
    return item;
  });
}

// 会话搜索（设计基线 session-search）：跨「进行中」与「已归档」两组匹配，不受当前类型 tab 限制。
// 覆盖：标题 / 首轮提示词 / 项目名 / 归档摘要（另含会话 ID）。归档摘要来自 /api/session-archives 的只读 searchSummary；
// 摘要缺失或读取失败时该条降级为只比对首轮提示词/项目名，并在结果上标注 degraded。
export const SEARCH_SCOPE_TEXT = '搜索范围：标题、首轮提示词、项目名、归档摘要（不含完整转录）。'; // i18n-key：使用处 t() 翻译
const flat = value => String(value ?? '').replace(/\s+/g, ' ').trim();
// 续跑会话的提示词带「【会话续跑】」包装，标题要还原成原任务说明（同口径：src/session-title.mjs，契约测试守门）。
export function originalPromptText(value) {
  let text = String(value ?? '').trim();
  for (let depth = 0; depth < 10 && text.startsWith('【会话续跑】'); depth += 1) { // i18n-ignore：协议标记，非界面文案
    const mark = '【首轮调度说明】\n'; // i18n-ignore：协议标记，非界面文案
    const start = text.indexOf(mark);
    if (start >= 0) {
      const body = text.slice(start + mark.length);
      const end = body.indexOf('\n\n【最近转录】'); // i18n-ignore：协议标记，非界面文案
      text = (end >= 0 ? body.slice(0, end) : body).trim();
      if (text) continue;
    }
    const firstOwner = /【主人】([^\n]+)/.exec(text);
    return firstOwner ? firstOwner[1].trim() : String(value ?? '').trim();
  }
  return text;
}
function sourcesOf(fields, needle) { return fields.filter(([, text]) => flat(text).toLowerCase().includes(needle)).map(([label]) => label); }
export function sessionTitle(session) {
  return flat(session.title || session.taskTitle || originalPromptText(session.prompt || session.id));
}
export function searchSessions({ query = '', active = [], archived = [] } = {}) {
  const needle = flat(query).toLowerCase();
  if (!needle) return null;
  const activeHits = [];
  for (const session of active) {
    const sources = sourcesOf([['标题', sessionTitle(session)], ['首轮提示词', session.prompt], ['项目名', projectName(session.project || '')], ['会话 ID', session.id]], needle); // i18n-key：命中来源为数据，显示处 t()
    if (sources.length) activeHits.push({ session, sources });
  }
  const archivedHits = [];
  for (const session of archived) {
    const summary = session.summaryError ? null : session.searchSummary;
    const degraded = !summary;
    const fields = [['标题', summary?.title], ['首轮提示词', session.prompt], ['项目名', projectName(session.project || '')], ['归档摘要', summary?.summary]]; // i18n-key：命中来源为数据，显示处 t()
    const sources = sourcesOf(fields, needle);
    if (sources.length) archivedHits.push({ session, sources, degraded });
  }
  return { active: activeHits, archived: archivedHits, query: needle };
}
// 命中高亮：按关键词切片，命中段用 <mark>，其余走文本节点（textContent，不拼 HTML）。
export function highlightNodes(text, needle) {
  const value = String(text ?? ''); const lower = value.toLowerCase(); const nodes = [];
  if (!needle) return [document.createTextNode(value)];
  let from = 0;
  for (let index = lower.indexOf(needle, from); index !== -1; index = lower.indexOf(needle, from)) {
    if (index > from) nodes.push(document.createTextNode(value.slice(from, index)));
    nodes.push(el('mark', '', value.slice(index, index + needle.length)));
    from = index + needle.length;
  }
  if (from < value.length) nodes.push(document.createTextNode(value.slice(from)));
  return nodes;
}
const clip = (text, max) => (text.length > max ? `${text.slice(0, max)}…` : text);
export function renderSessionSearchResults(result) {
  const total = result.active.length + result.archived.length;
  const nodes = [];
  const group = (label, hits, kind) => {
    const head = el('div', 'row-meta search-group-head', t('{0} {1} 条', label, hits.length));
    head.dataset.searchGroup = kind;
    nodes.push(head);
    for (const hit of hits) {
      const { session } = hit;
      const isArchive = kind === 'archived';
      const item = el('article', `session-item search-hit${isArchive ? ' archived-hit' : ''}`);
      item.dataset.ws = isArchive ? `a:${session.id}` : `s:${session.id}`;
      if (isArchive) item.dataset.archive = session.id; else { item.dataset.session = session.id; item.dataset.kind = session.kind || 'scheduling'; }
      const select = el('button', 'session-select'); select.type = 'button';
      select.dataset.action = isArchive ? 'view-archive' : 'select-session'; select.dataset.id = session.id;
      if (!isArchive) select.dataset.kind = session.kind || 'scheduling';
      select.setAttribute('aria-label', `${isArchive ? t('查看已归档会话') : t('打开会话')} ${session.id}`);
      const title = clip(isArchive ? flat(originalPromptText(session.searchSummary?.title || session.prompt || session.id)) : sessionTitle(session), 40);
      const strong = el('strong'); strong.append(...highlightNodes(title, result.query));
      const meta = el('span'); meta.append(...highlightNodes(`${projectName(session.project || '')}${isArchive ? t(' · 已归档') : ` · ${SESSION_KIND_LABELS[session.kind || 'scheduling'] || ''}`}`, result.query));
      const small = el('small', 'search-source', t('命中：{0}{1}', hit.sources.map(source => t(source)).join(t('、')), hit.degraded ? t('（摘要不可用，仅按提示词/项目名匹配）') : ''));
      select.append(strong, meta, small);
      if (isArchive && session.searchSummary?.summary && hit.sources.includes('归档摘要')) { // i18n-key：命中来源为数据
        const excerpt = el('small', 'search-excerpt'); excerpt.append(...highlightNodes(clip(session.searchSummary.summary, 60), result.query)); select.append(excerpt);
      }
      item.append(select);
      if (!isArchive) {
        const st = sessionItemStatus(session);
        const statusTag = badge(st.label, st.kind);
        statusTag.dataset.sessionStatus = '';
        item.append(statusTag);
      }
      nodes.push(item);
    }
  };
  group(t('进行中'), result.active, 'active');
  group(t('已归档'), result.archived, 'archived');
  if (!total) nodes.push(el('div', 'empty', t('没有找到匹配“{0}”的会话。{1}', result.query, t(SEARCH_SCOPE_TEXT))));
  return nodes;
}

// 设计会话产品决策卡（设计稿 ⑨，与 App 同文案）：待决 / 已选定 / 不合格退回三态。
// design:decision-pick-option 每个选项一颗「选这个」，点选即记录并回写设计会话；选定后只显示结果，不可再改。
export const DECISION_REJECTED_TEXT = '这张卡不合格，已退回设计会话重写，不会展示给你'; // i18n-key：使用处 t() 翻译
export function renderDecisionCards(session) {
  const nodes = [];
  for (const decision of session?.decisions || []) {
    const card = el('div', `permission-card decision-card ${decision.status === 'chosen' ? 'chosen' : 'pending'}`);
    card.dataset.decision = decision.id;
    card.append(el('strong', 'permission-title', decision.question));
    if (decision.status === 'chosen' && decision.chosen) {
      card.append(el('div', 'decision-banner ok', t('已选：{0} · {1} · {2}', decision.chosen.option, decision.chosen.by || t('主人'), formatDateTime(decision.chosen.at))));
      nodes.push(card); continue;
    }
    card.setAttribute('role', 'alert');
    if (decision.impact) card.append(el('p', 'permission-reason', decision.impact));
    const list = el('div', 'decision-options');
    for (const option of decision.options || []) {
      const item = el('div', 'decision-option');
      const body = el('span', 'decision-option-text');
      body.append(el('b', '', `${option.label}${option.recommended ? t('（推荐）') : ''}`), el('span', 'decision-gain', t('收益：{0}', option.benefit)), el('span', 'decision-cost', t('代价：{0}', option.cost)));
      item.append(body, button(t('选这个'), 'pick-decision', `${session.id}|${decision.id}|${option.label}`, option.recommended ? 'primary' : 'secondary'));
      list.append(item);
    }
    card.append(list);
    if (decision.reason) card.append(el('p', 'decision-reason', t('推荐理由：{0}', decision.reason)));
    const form = el('form', 'decision-other'); form.dataset.action = 'decision-other'; form.dataset.id = `${session.id}|${decision.id}`;
    const label = el('label', '', t('我有其他想法'));
    const input = el('textarea'); input.name = 'answer'; input.placeholder = t('写下你的决定'); input.required = true; input.maxLength = 4000;
    label.append(input);
    const submit = el('button', 'button primary', t('提交想法')); submit.type = 'submit';
    form.append(label, submit); card.append(form);
    nodes.push(card);
  }
  for (const reject of session?.decisionRejects || []) {
    const ban = el('div', 'decision-banner bad', t(DECISION_REJECTED_TEXT)); ban.dataset.decisionRejected = reject.id;
    nodes.push(ban);
  }
  return nodes;
}

// 「建议改开设计会话」卡（设计稿 ②，与 App 同文案）。
// design:upgrade-card-suggest 普通会话首轮按 S1 建议升级时出卡：评分行 + 理由 + 两个按钮。
// design:upgrade-stay 选定后只显示结果、不再有按钮；留在本会话后不再就此提醒。新建失败如实显示原因，卡仍可再选。
export const UPGRADE_TEXT = i18nTable({
  title: '建议改开设计会话',
  open: '开设计会话', stay: '留在本会话',
  choseDesign: '已选：开设计会话',
  choseStay: '已选：留在本会话。本会话不再就此提醒。',
  closed: '已新建设计会话，并带上了本会话的摘要。本会话已自动关闭，转录保留在归档里。',
  closePending: '已新建设计会话。本会话还在运行一轮，不会被打断，这一轮结束后自动关闭。',
  failed: reason => t('没能新建设计会话：{0}。本会话保持不变，不会关闭。', reason),
});
export function renderUpgradeCard(session) {
  const upgrade = session?.upgrade;
  if (!upgrade || session.kind !== 'normal') return [];
  const card = el('div', `permission-card upgrade-card ${upgrade.status === 'pending' ? 'pending' : 'chosen'}`);
  card.dataset.upgrade = upgrade.status;
  card.append(el('strong', 'permission-title', UPGRADE_TEXT.title));
  if (upgrade.status === 'design') { card.append(el('p', 'permission-reason', UPGRADE_TEXT.choseDesign)); return [card]; }
  if (upgrade.status === 'stay') { card.append(el('p', 'permission-reason', UPGRADE_TEXT.choseStay)); return [card]; }
  card.setAttribute('role', 'alert');
  card.append(el('p', 'permission-reason', t('S1：{0} → 建议设计会话', upgrade.score)));
  if (upgrade.reason) card.append(el('p', 'permission-reason', t('理由：{0}', upgrade.reason)));
  const actions = el('div', 'actions');
  actions.append(button(UPGRADE_TEXT.open, 'session-upgrade', `${session.id}|design`, 'primary'), button(UPGRADE_TEXT.stay, 'session-upgrade', `${session.id}|stay`));
  card.append(actions);
  const nodes = [card];
  if (upgrade.error) nodes.push(el('div', 'decision-banner bad', UPGRADE_TEXT.failed(upgrade.error.replace(/[。.]+$/, ''))));
  return nodes;
}

// design:closeout-ask-close-card 收口汇报全部处理完后出的会话内决策卡：关闭会话 / 保留。
// design:closeout-ask-close-keep 选保留后卡收起，同一轮不再问。design:closeout-ask-close-no-auto 关闭只由主人点出。
// 关闭失败（如会话仍在运行一轮）如实显示原因，卡保持待选；一直不点则一直在，不催。
export const CLOSEOUT_ASK_TEXT = i18nTable({
  title: '收口已完成，是否关闭本会话',
  close: '关闭会话', confirmClose: '确认关闭', keep: '保留',
  failed: reason => t('没能关闭会话：{0}。卡片保持待选，你可以稍后再点。', reason),
});
export function renderCloseoutAskCard(session) {
  const ask = session?.closeoutAsk;
  if (!ask || ask.status !== 'pending' || ['closing', 'closed'].includes(session.status)) return [];
  const card = el('div', 'permission-card closeout-ask-card pending');
  card.dataset.closeoutAsk = 'pending'; card.setAttribute('role', 'alert');
  card.append(el('strong', 'permission-title', CLOSEOUT_ASK_TEXT.title));
  const actions = el('div', 'actions');
  actions.append(button(CLOSEOUT_ASK_TEXT.close, 'session-upgrade', `${session.id}|closeout-close`, 'primary'), button(CLOSEOUT_ASK_TEXT.keep, 'session-upgrade', `${session.id}|closeout-keep`));
  card.append(actions);
  const nodes = [card];
  if (ask.error) nodes.push(el('div', 'decision-banner bad', CLOSEOUT_ASK_TEXT.failed(String(ask.error).replace(/[。.]+$/, ''))));
  return nodes;
}

// 右侧会话工作区：单张会话卡（沿用 Codex App 会话布局：转录 + 排队芯片 + 输入框 + 操作）。
function renderChallengeSteps(steps = []) {
  const strip = el('div', 'progress-strip');
  for (const step of steps) {
    const cls = step.state === 'done' ? 'pstep done' : step.state === 'now' ? 'pstep now' : step.state === 'failed' ? 'pstep failed' : 'pstep';
    const icon = step.state === 'done' ? '✓' : step.state === 'now' ? '●' : step.state === 'failed' ? '✗' : '○';
    const box = el('div', cls);
    box.dataset.step = step.key || '';
    box.dataset.stepState = step.state || 'pending';
    box.append(el('div', 'pstep-title', `${icon} ${step.label || ''}`));
    if (step.detail) box.append(el('div', 'pstep-detail', step.detail));
    strip.append(box);
  }
  return strip;
}

function designChallengeButtonSpec(challenge) {
  if (!challenge || typeof challenge !== 'object') {
    return { text: t('启动设计挑战（暂不可用）'), cls: 'challenge-btn disabled', disabled: true, color: 'grey', status: 'blocked', phase: '', wishDigest: '', reason: t('正在评估设计挑战就绪条件…'), steps: [], dualTrack: null };
  }
  const phase = challenge.phase || (challenge.wishDigest && !challenge.planDigest ? 'early-wish' : '');
  const wishDigest = challenge.wishDigest || '';
  if (challenge.ready && challenge.color === 'green') {
    const label = phase === 'early-wish' ? t('🚀 启动 100 倍破框挑战（早期愿景就绪）') : t('⚡ 启动 100 倍设计挑战（就绪）');
    return { text: label, cls: 'challenge-btn green', disabled: false, color: 'green', status: 'ready', phase, wishDigest, reason: challenge.reason || '', steps: [], dualTrack: challenge.dualTrack || null };
  }
  if (challenge.status === 'running') {
    return { text: t('设计挑战运行中（第 {0}/{1} 轮）…', challenge.round || 1, challenge.maxRounds || 2), cls: 'challenge-btn disabled', disabled: true, color: 'grey', status: 'running', phase, wishDigest, reason: challenge.reason || '', steps: challenge.steps || [], dualTrack: null };
  }
  if (challenge.status === 'done') {
    const doneText = phase === 'early-wish' ? t('本轮早期愿景已挑战（补充后可再开）') : t('本版方案已挑战（修改后可再开）');
    return { text: doneText, cls: 'challenge-btn disabled', disabled: true, color: 'grey', status: 'done', phase, wishDigest, reason: challenge.reason || '', steps: challenge.steps || [], dualTrack: challenge.dualTrack || null };
  }
  return { text: t('启动设计挑战（暂不可用）'), cls: 'challenge-btn disabled', disabled: true, color: 'grey', status: 'blocked', phase, wishDigest, reason: challenge.reason || t('当前暂不适合启动设计挑战。'), steps: [], dualTrack: null };
}

// 设计会话放行后同位「派发调度会话」状态模型（含 #1146 目标 planId 与 #1147 已建链补投恢复）：
// 仅在 planApproved=true 后渲染，与「确认计划 · 放行落盘」占同一按钮位二选一，永不并存。
function designDispatchButtonSpec(dispatch, ui = null) {
  const planId = ui?.selectedPlanId || dispatch?.planId || null;
  const availablePlanIds = Array.isArray(dispatch?.availablePlanIds) ? dispatch.availablePlanIds : [];
  const runId = dispatch?.existingRunId || dispatch?.runId || null;
  if (ui?.dispatching === true) {
    return { text: t('正在派发…'), cls: 'challenge-btn green', disabled: true, color: 'green', state: 'dispatching', reason: '', hint: '', error: '', planId, availablePlanIds, runId, targetSessionId: null, targetSessionTitle: '' };
  }
  if (dispatch?.status === 'delivery_pending' || dispatch?.deliveryPending === true) {
    return {
      text: runId ? t('补投调度会话（已建链 {0}）', runId) : t('补投调度会话'),
      cls: 'challenge-btn green',
      disabled: false,
      color: 'green',
      state: 'delivery-pending',
      reason: String(dispatch.reason || (runId ? t('DAG 已建链（{0}），启动通知待补投；点击仅幂等补投口令，不会重复建链', runId) : t('DAG 已建链，启动通知待补投；点击仅幂等补投口令，不会重复建链'))),
      hint: '',
      error: '',
      planId,
      availablePlanIds,
      runId,
      targetSessionId: dispatch.targetSessionId || null,
      targetSessionTitle: String(dispatch.targetSessionTitle || ''),
    };
  }
  if (dispatch?.status === 'dispatched' || dispatch?.dispatched === true) {
    return {
      text: t('已派发'),
      cls: 'challenge-btn disabled',
      disabled: true,
      color: 'grey',
      state: 'dispatched',
      reason: '',
      hint: '',
      error: '',
      planId,
      availablePlanIds,
      runId,
      targetSessionId: dispatch.targetSessionId || null,
      targetSessionTitle: String(dispatch.targetSessionTitle || ''),
    };
  }
  if (ui?.error) {
    return { text: t('派发调度会话'), cls: 'challenge-btn green', disabled: false, color: 'green', state: 'dispatch-failed', reason: '', hint: '', error: String(ui.error), planId, availablePlanIds, runId, targetSessionId: null, targetSessionTitle: '' };
  }
  if (dispatch?.ready && dispatch?.color === 'green') {
    return { text: t('派发调度会话'), cls: 'challenge-btn green', disabled: false, color: 'green', state: 'dispatch-green', reason: '', hint: t('点击后交给本项目进行中的调度会话；没有就新建一个'), error: '', planId, availablePlanIds, runId, targetSessionId: null, targetSessionTitle: '' };
  }
  return {
    text: t('派发调度会话'),
    cls: 'challenge-btn disabled',
    disabled: true,
    color: 'grey',
    state: 'dispatch-gray',
    reason: String(dispatch?.reason || t('还不能派发：计划文件还没标记为已确认（落盘与登记完成后自动变绿）')),
    hint: '',
    error: '',
    planId,
    availablePlanIds,
    runId,
    targetSessionId: null,
    targetSessionTitle: '',
  };
}

function buildHarmonyWaveRingSvg() {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('viewBox', '0 0 18 18');
  svg.setAttribute('aria-hidden', 'true');
  const bg = document.createElementNS(NS, 'circle');
  bg.setAttribute('cx', '9'); bg.setAttribute('cy', '9'); bg.setAttribute('r', '6');
  bg.setAttribute('fill', 'none'); bg.setAttribute('stroke', '#bdd8cc'); bg.setAttribute('stroke-width', '2.6');
  const arc = document.createElementNS(NS, 'circle');
  arc.setAttribute('cx', '9'); arc.setAttribute('cy', '9'); arc.setAttribute('r', '6');
  arc.setAttribute('fill', 'none'); arc.setAttribute('stroke', '#137c64'); arc.setAttribute('stroke-width', '2.6');
  arc.setAttribute('stroke-dasharray', '24 38'); arc.setAttribute('transform', 'rotate(-90 9 9)');
  svg.append(bg, arc);
  return svg;
}

// 鸿蒙端会话工作区 38px nowrap 单行顶栏：标题单行省略，右侧紧凑并列详情、产物、插件、波次环按钮（项目任务进度）、100倍挑战与放行/派发。
export function buildHarmonySessionTopbar(session, { dispatchState = null, harmonyUi = null, closed = false } = {}) {
  const bar = el('div', 'harmony-session-topbar');
  const left = el('div', 'harmony-ws-title');
  const backBtn = el('button', 'harmony-ws-btn harmony-back-btn', '‹');
  backBtn.type = 'button';
  backBtn.dataset.action = 'harmony-back-sessions';
  backBtn.dataset.id = session.id;
  backBtn.title = '返回会话列表';
  backBtn.setAttribute('aria-label', '返回会话列表');
  const titleStrong = el('strong', '', sessionTitle(session));
  titleStrong.title = sessionTitle(session);
  const kindBadge = badge(SESSION_KIND_LABELS[session.kind] || '调度', session.status === 'error' ? 'bad' : session.status === 'idle' ? 'good' : '');
  left.append(backBtn, titleStrong, kindBadge);

  const actions = el('div', 'harmony-ws-actions');
  const subMode = harmonyUi?.subpaneMode || 'none';
  const metaOpen = Boolean(harmonyUi?.metaOpen);
  const pluginOpen = Boolean(harmonyUi?.pluginOpen);
  const artCount = harmonyUi?.artifactsCount;

  const mkBtn = (text, action, cls = '') => {
    const b = el('button', `harmony-ws-btn ${cls}`.trim(), text);
    b.type = 'button';
    b.dataset.action = action;
    b.dataset.id = session.id;
    return b;
  };

  const infoBtn = mkBtn('详情', 'harmony-session-info', metaOpen ? 'active' : '');
  infoBtn.title = '会话详情';
  infoBtn.setAttribute('aria-expanded', metaOpen ? 'true' : 'false');

  const artBtn = mkBtn(Number.isFinite(artCount) && artCount > 0 ? `📄 ${artCount}` : '📄 产物', 'harmony-toggle-artifacts', subMode === 'artifacts' ? 'active' : '');
  artBtn.title = '产物';
  artBtn.setAttribute('aria-label', '产物');
  artBtn.setAttribute('aria-expanded', subMode === 'artifacts' ? 'true' : 'false');

  const plugBtn = mkBtn('🔌', 'harmony-toggle-plugins', pluginOpen ? 'active' : '');
  plugBtn.title = '会话插件';
  plugBtn.setAttribute('aria-label', '会话插件');
  plugBtn.setAttribute('aria-expanded', pluginOpen ? 'true' : 'false');

  const progressBtn = mkBtn('', 'harmony-toggle-progress', `harmony-progress-btn${subMode === 'progress' ? ' active' : ''}`);
  progressBtn.dataset.harmonyProgressToggle = '1';
  progressBtn.title = '项目任务进度';
  progressBtn.setAttribute('aria-label', '项目任务进度');
  progressBtn.setAttribute('aria-expanded', subMode === 'progress' ? 'true' : 'false');
  progressBtn.append(buildHarmonyWaveRingSvg());

  actions.append(infoBtn, artBtn, plugBtn, progressBtn);

  if ((session.kind || 'scheduling') === 'design' && !closed) {
    const spec = designChallengeButtonSpec(session.designChallenge);
    const challengeBtn = mkBtn('100倍挑战', 'design-challenge', spec.color === 'green' ? 'soft' : '');
    challengeBtn.disabled = spec.disabled;
    challengeBtn.dataset.challengeColor = spec.color;
    challengeBtn.dataset.challengeStatus = spec.status;
    if (spec.phase) challengeBtn.dataset.challengePhase = spec.phase;
    if (spec.wishDigest) challengeBtn.dataset.wishDigest = spec.wishDigest;
    challengeBtn.title = spec.reason || spec.text;
    actions.append(challengeBtn);

    if (!session.planApproved) {
      const approveBtn = mkBtn('确认计划 · 放行落盘', 'approve-plan', 'primary');
      approveBtn.title = '确认计划 · 放行落盘';
      actions.append(approveBtn);
    } else {
      const dispatchSpec = designDispatchButtonSpec(session.designDispatch, dispatchState);
      if (dispatchSpec) {
        const dispatchBtn = mkBtn(dispatchSpec.text, 'dispatch-plan', dispatchSpec.color === 'green' ? 'primary' : '');
        dispatchBtn.disabled = dispatchSpec.disabled;
        dispatchBtn.dataset.dispatchState = dispatchSpec.state;
        dispatchBtn.dataset.dispatchColor = dispatchSpec.color;
        if (dispatchSpec.planId) dispatchBtn.dataset.planId = dispatchSpec.planId;
        if (dispatchSpec.runId) dispatchBtn.dataset.runId = dispatchSpec.runId;
        if (dispatchSpec.reason) dispatchBtn.title = dispatchSpec.reason;
        actions.append(dispatchBtn);
      }
    }
  }

  bar.append(left, actions);
  return bar;
}

// capacity-ui P2-1（PRD R5/#1501）：主线核验状态——抽屉内展示最后核验时间、核验来源与每个 PR 的友好状态，
// 不裸露 UNKNOWN。后端契约（src/scheduling-session.mjs reconcileMissionPrFacts，经 toPublicSession 下发）：
// session.missionReconciliation = { lastCheckedAt: ISO 字符串, prs: { "<repo>#<number>": { number, repo, state, verified, checkedAt, source? } } }。
// state 仅认 MERGED/CLOSED/OPEN/UNKNOWN；无法核验时 state='UNKNOWN' 且 verified=false，后端保留上次可信结果不覆盖。
// 全部文本经 el()/textContent 渲染，不拼接 HTML；字段缺失一律兜底不崩溃。
const MISSION_PR_STATE_LABELS = i18nTable({ MERGED: '已合并', CLOSED: '已关闭（未合并）', OPEN: '进行中', UNKNOWN: '状态待核验' });
function missionPrFriendlyState(rawState, verified) {
  const state = String(rawState ?? '').trim().toUpperCase();
  if (verified === false || !['MERGED', 'CLOSED', 'OPEN'].includes(state)) return 'UNKNOWN';
  return state;
}
export function renderMissionReconStatus(session) {
  const recon = session?.missionReconciliation && typeof session.missionReconciliation === 'object' && !Array.isArray(session.missionReconciliation) ? session.missionReconciliation : null;
  const reconEntries = recon?.prs && typeof recon.prs === 'object' && !Array.isArray(recon.prs) ? Object.values(recon.prs).filter(entry => entry && typeof entry === 'object') : [];
  const tracked = (Array.isArray(session?.mission?.prs) ? session.mission.prs : []).filter(pr => pr && typeof pr === 'object');
  if (!reconEntries.length && !tracked.length) return null; // 没跟踪 PR 且无核验记录：不加噪。
  const byKey = new Map();
  for (const pr of tracked) {
    const key = `${String(pr.repo ?? '').trim()}#${pr.number ?? ''}`;
    const rawState = String(pr.state ?? '').trim().toUpperCase();
    const prevTrusted = ['MERGED', 'CLOSED', 'OPEN'].includes(rawState) ? rawState : '';
    byKey.set(key, { number: pr.number ?? '?', repo: String(pr.repo ?? '').trim(), state: pr.state ?? '', verified: null, prevTrusted, checkedAt: '', source: '' });
  }
  for (const entry of reconEntries) {
    const key = `${String(entry.repo ?? '').trim()}#${entry.number ?? ''}`;
    const existing = byKey.get(key);
    const verified = entry.verified === false ? false : entry.verified === true ? true : null;
    byKey.set(key, {
      number: entry.number ?? '?',
      repo: String(entry.repo ?? '').trim(),
      state: entry.state ?? '',
      verified,
      prevTrusted: existing?.prevTrusted || '',
      checkedAt: typeof entry.checkedAt === 'string' ? entry.checkedAt : '',
      source: typeof entry.source === 'string' ? entry.source : '',
    });
  }
  const rows = [...byKey.values()];
  const unknownCount = rows.filter(row => missionPrFriendlyState(row.state, row.verified) === 'UNKNOWN').length;
  const lastCheckedAt = String(recon?.lastCheckedAt || '') || rows.map(row => row.checkedAt).filter(Boolean).sort().at(-1) || '';
  const formattedTime = lastCheckedAt ? formatDateTime(lastCheckedAt) : '';
  const block = el('div', 'mission-recon');
  block.dataset.missionRecon = String(session?.id || '');
  block.style.cssText = 'border:1px solid #cde0d8;border-radius:10px;background:#f4faf7;padding:8px 11px;margin:4px 0 8px;display:flex;flex-direction:column;gap:5px;font-size:12px;min-width:0';
  const head = el('div', 'mission-recon-head', t('PR 状态核验'));
  head.style.cssText = 'display:flex;gap:10px;flex-wrap:wrap;font-weight:700;color:#0c5c4b';
  head.append(el('span', 'mission-recon-time', formattedTime ? t('最后核验 {0}', formattedTime) : t('暂无核验记录')));
  const explicitSources = [...new Set([typeof recon?.source === 'string' ? recon.source.trim() : '', ...rows.map(row => row.source.trim())].filter(Boolean))];
  const sources = explicitSources.length ? explicitSources : (reconEntries.length || formattedTime ? [t('关联任务与 PR 状态')] : []);
  if (sources.length) head.append(el('span', 'mission-recon-source', t('核验来源 {0}', sources.join(t('、')))));
  block.append(head);
  if (unknownCount) {
    const warn = el('div', 'mission-recon-warn', t('状态待核验：暂时无法读取 PR 状态·保留上次结果（{0} 个 PR 待核验）', unknownCount));
    warn.dataset.missionReconWarn = 'unknown';
    warn.style.cssText = 'color:#8a4b0d;background:#fff3df;border:1px solid #ecd09a;border-radius:8px;padding:4px 8px';
    block.append(warn);
  }
  for (const row of rows) {
    const state = missionPrFriendlyState(row.state, row.verified);
    const label = state === 'UNKNOWN' && row.prevTrusted
      ? t('状态待核验（上次：{0}）', MISSION_PR_STATE_LABELS[row.prevTrusted])
      : (MISSION_PR_STATE_LABELS[state] || t('状态待核验'));
    const subject = [`#${row.number}`, row.repo].filter(Boolean).join(' ');
    const rowNode = el('div', `mission-recon-pr${state === 'UNKNOWN' ? ' unknown' : ''}`, `${subject} · ${label}`);
    rowNode.dataset.missionReconPr = `${row.repo}#${row.number}`;
    rowNode.dataset.prState = state;
    if (state === 'UNKNOWN') rowNode.style.color = '#8a4b0d';
    block.append(rowNode);
  }
  return block;
}
// 抽屉展开（mount 内已有 .mission-drawer 面板）时挂载核验状态：收起态不新增任何文字块（守住手机/鸿蒙口径）；
// mount 每次轮询重绘与 toggle 回调后重建（mission-drawer.mjs 不缓存 DOM），展开后必现且不重复。
function withMissionReconStatus(mount, session) {
  const drawer = mount.querySelector('.mission-drawer');
  if (drawer) {
    const goalLine = drawer.querySelector('.mission-goal-line');
    if (goalLine?.textContent && /#\d+\s+UNKNOWN\b/i.test(goalLine.textContent)) {
      goalLine.textContent = goalLine.textContent.replace(/(#\d+)\s+UNKNOWN\b/gi, '$1 状态待核验'); // i18n-ignore: existing mission text normalization
    }
    const status = renderMissionReconStatus(session);
    if (status) (goalLine ? goalLine.after(status) : drawer.append(status));
  }
  return mount;
}

export function renderSessionCard(session, { queueEditing = null, artifactsPanel = null, draft = '', pending = [], attachments = [], dispatchState = null, harmonyUi = null, hideQuotaCard = false, switchPlatforms = [] } = {}) {
  const card = el('article', 'run-card session-card');
  card.dataset.session = session.id; card.dataset.ws = `s:${session.id}`;
  const harmony = isHarmonyShell();
  const closed = ['closing', 'closed'].includes(session.status);
  if (harmony) {
    card.append(buildHarmonySessionTopbar(session, { dispatchState, harmonyUi, closed }));
    if (['normal', 'design'].includes(session.kind)) card.append(withMissionReconStatus(renderMissionDrawerMount(session), session));
  }
  const top = el('div', `run-top${harmony && !harmonyUi?.metaOpen ? ' harmony-meta-hidden' : ''}`);
  const title = el('div');
  const status = session.statusText || session.status || t('未知');
  title.append(
    el('div', 'run-name', sessionTitle(session)),
    el('div', 'row-meta', `${session.agent || 'Codex ACP'}${session.model ? ` · ${formatModel(session.model)}` : ''} · ${session.id.slice(0, 8)}`),
    el('div', 'row-meta', t('{0}会话 · ACP · {1} · {2}{3}', SESSION_KIND_LABELS[session.kind] || t('调度'), session.sessionId || t('未识别'), formatTime(session.createdAt), session.stopReason ? ` · ${session.stopReason}` : '')),
  );
  top.append(title, badge(status, session.status === 'error' ? 'bad' : session.status === 'idle' ? 'good' : ''));
  const meta = el('div', `rule-meta${harmony && !harmonyUi?.metaOpen ? ' harmony-meta-hidden' : ''}`);
  const projectChip = el('span', 'chip', t('项目 · {0}', projectName(session.project || ''))); if (session.project) projectChip.title = session.project;
  meta.append(projectChip, el('span', 'chip', t('更新 · {0}', formatTime(session.updatedAt))));
  if (!harmony && ['normal', 'design'].includes(session.kind)) meta.append(missionTriggerButton(session));
  card.append(top, meta);
  if (!harmony && ['normal', 'design'].includes(session.kind)) card.append(withMissionReconStatus(renderMissionDrawerMount(session), session));
  if (session.error) card.append(el('p', 'run-summary run-error', session.error));
  // 会话内决策卡：需要主人确认的越权请求（推送受保护分支、越界写入等）。与调度会话的决策卡同一交互，不再弹原生窗口。
  for (const request of session.pendingPermissions || []) {
    const ask = el('div', 'permission-card'); ask.setAttribute('role', 'alert'); ask.dataset.permission = request.id;
    ask.append(el('strong', 'permission-title', t('需要您确认')), el('p', 'permission-reason', request.reason || t('这个操作需要您决定')));
    const detail = request.command || request.title || (request.paths || []).join('\n');
    if (detail) ask.append(el('pre', 'permission-detail', detail));
    const actions = el('div', 'actions');
    actions.append(button(t('允许一次'), 'session-permission', `${session.id}|${request.id}|allow`, 'primary'));
    if (request.canAlways) actions.append(button(t('始终允许'), 'session-permission', `${session.id}|${request.id}|always`));
    actions.append(button(t('拒绝'), 'session-permission', `${session.id}|${request.id}|reject`, 'danger'));
    ask.append(actions); card.append(ask);
  }
  card.append(...renderDecisionCards(session));
  card.append(...renderUpgradeCard(session));
  card.append(...renderCloseoutAskCard(session));

  // 设计会话顶栏操作区（design-challenge-button + design-dispatch-button）：
  // 放行前右侧显示「确认计划 · 放行落盘」；放行后同一按钮位换成「派发调度会话」（灰/绿/派发中/已派发/失败五态），两按钮永不并存。
  if ((session.kind || 'scheduling') === 'design' && !closed) {
    const spec = designChallengeButtonSpec(session.designChallenge);
    const dispatchSpec = session.planApproved ? designDispatchButtonSpec(session.designDispatch, dispatchState) : null;
    const bar = el('div', 'session-action-bar');
    bar.dataset.challengeBar = session.id;
    const stageInfo = el('div', 'session-action-bar-info');
    const stageText = !session.planApproved
      ? (spec.phase === 'early-wish' ? t('阶段：早期痛点愿景期（early-wish）· 未放行落盘') : t('阶段：方案评审中 · 未放行落盘'))
      : (dispatchSpec && dispatchSpec.state !== 'dispatch-gray' ? t('阶段：已放行落盘 · 计划已确认') : t('阶段：已放行落盘'));
    stageInfo.append(
      el('strong', '', t('设计方案把关')),
      el('div', 'row-meta', stageText),
    );
    const activePlanId = dispatchSpec?.planId || session.designDispatch?.planId || null;
    const planOptions = dispatchSpec?.availablePlanIds || session.designDispatch?.availablePlanIds || [];
    if (planOptions.length > 1 && dispatchSpec?.state !== 'dispatched') {
      const planWrap = el('div', 'row-meta');
      planWrap.style.marginTop = '4px';
      planWrap.append(t('目标计划：'));
      const select = el('select', 'compact-select');
      select.dataset.dispatchPlanSelect = session.id;
      select.style.fontSize = '12px';
      select.style.padding = '1px 6px';
      select.style.maxWidth = '100%';
      for (const pid of planOptions) {
        const opt = el('option', '', pid);
        opt.value = pid;
        if (pid === activePlanId) opt.selected = true;
        select.append(opt);
      }
      planWrap.append(select);
      stageInfo.append(planWrap);
    } else if (activePlanId) {
      const planChip = el('div', 'row-meta', t('目标计划：{0}', activePlanId) + (dispatchSpec?.runId ? t(' · 已建链 {0}', dispatchSpec.runId) : ''));
      planChip.dataset.dispatchPlanId = activePlanId;
      if (dispatchSpec?.runId) planChip.dataset.dispatchRunId = dispatchSpec.runId;
      stageInfo.append(planChip);
    } else if (dispatchSpec?.runId) {
      const runChip = el('div', 'row-meta', t('已建链：{0}', dispatchSpec.runId));
      runChip.dataset.dispatchRunId = dispatchSpec.runId;
      stageInfo.append(runChip);
    }
    const barButtons = el('div', 'session-action-bar-buttons');
    const challengeBtn = button(spec.text, 'design-challenge', session.id, spec.cls);
    challengeBtn.disabled = spec.disabled;
    challengeBtn.dataset.challengeColor = spec.color;
    challengeBtn.dataset.challengeStatus = spec.status;
    if (spec.phase) challengeBtn.dataset.challengePhase = spec.phase;
    if (spec.wishDigest) challengeBtn.dataset.wishDigest = spec.wishDigest;
    if (spec.reason) challengeBtn.title = spec.reason;
    barButtons.append(challengeBtn);
    if (!session.planApproved) {
      barButtons.append(button(t('确认计划 · 放行落盘'), 'approve-plan', session.id, 'primary'));
    } else if (dispatchSpec) {
      const dispatchBtn = button(dispatchSpec.text, 'dispatch-plan', session.id, dispatchSpec.cls);
      dispatchBtn.disabled = dispatchSpec.disabled;
      dispatchBtn.dataset.dispatchState = dispatchSpec.state;
      dispatchBtn.dataset.dispatchColor = dispatchSpec.color;
      if (dispatchSpec.planId) dispatchBtn.dataset.planId = dispatchSpec.planId;
      if (dispatchSpec.runId) dispatchBtn.dataset.runId = dispatchSpec.runId;
      if (dispatchSpec.state === 'dispatching') dispatchBtn.style.opacity = '0.6';
      if (dispatchSpec.reason) dispatchBtn.title = dispatchSpec.reason;
      barButtons.append(dispatchBtn);
    }
    bar.append(stageInfo, barButtons);
    card.append(bar);
    if (dispatchSpec) {
      let dispatchBanner = null;
      if (dispatchSpec.state === 'dispatch-gray' && dispatchSpec.reason) {
        dispatchBanner = el('div', 'challenge-banner warn', dispatchSpec.reason);
      } else if (dispatchSpec.state === 'delivery-pending') {
        dispatchBanner = el('div', 'challenge-banner warn', dispatchSpec.reason || t('DAG 已建链（{0}），启动通知待补投', dispatchSpec.runId || t('在途')));
      } else if (dispatchSpec.state === 'dispatch-green' && dispatchSpec.hint) {
        dispatchBanner = el('div', 'challenge-banner ok', dispatchSpec.hint);
      } else if (dispatchSpec.state === 'dispatched') {
        dispatchBanner = el('div', 'challenge-banner ok');
        const label = dispatchSpec.targetSessionTitle || (dispatchSpec.targetSessionId ? dispatchSpec.targetSessionId.slice(0, 8) : t('调度会话'));
        const planLabel = dispatchSpec.planId ? `（${dispatchSpec.planId}）` : ''; // i18n-ignore: user-provided plan identifier punctuation
        const summaryParts = [
          t('计划{0}已交给调度会话「{1}」', planLabel, label),
          ...(dispatchSpec.runId ? [t('已建链 {0}', dispatchSpec.runId)] : []),
        ];
        dispatchBanner.append(summaryParts.join(' · '));
        if (dispatchSpec.targetSessionId) {
          dispatchBanner.append(' · ');
          const jump = button(t('打开调度会话'), 'open-dispatched-session', dispatchSpec.targetSessionId);
          jump.style.padding = '1px 8px';
          jump.style.fontSize = '12px';
          dispatchBanner.append(jump);
        }
      } else if (dispatchSpec.state === 'dispatch-failed' && dispatchSpec.error) {
        dispatchBanner = el('div', 'challenge-banner', t('没派出去：{0}', dispatchSpec.error));
        dispatchBanner.style.background = '#fbeaea';
        dispatchBanner.style.color = '#b00020';
        dispatchBanner.style.border = '1px solid #e8caca';
      }
      if (dispatchBanner) {
        dispatchBanner.dataset.dispatchBanner = session.id;
        dispatchBanner.dataset.dispatchState = dispatchSpec.state;
        card.append(dispatchBanner);
      }
    }
    if (spec.reason) {
      const reasonBanner = el('div', `challenge-banner ${spec.status === 'ready' || spec.status === 'done' ? 'ok' : 'warn'}`, spec.reason);
      reasonBanner.dataset.challengeReason = session.id;
      card.append(reasonBanner);
    }
    const dualView = session.dualTrackChallenge || (spec.dualTrack?.dualTrack ? spec.dualTrack : null);
    if (dualView && (Array.isArray(dualView.engineeringFixes) || Array.isArray(dualView.boldProposals))) {
      const fixes = Array.isArray(dualView.engineeringFixes) ? dualView.engineeringFixes : [];
      const bolds = Array.isArray(dualView.boldProposals) ? dualView.boldProposals : [];
      if (fixes.length || bolds.length) {
        const dualPanel = el('div', 'challenge-banner ok');
        dualPanel.dataset.dualTrackChallenge = session.id;
        dualPanel.append(
          el('strong', '', t('100 倍破框挑战 · 双轨回传摘要：')),
          t('轨 A 工程边界漏项 {0} 项（会话静默吸收修补 · 0 次出卡打扰） · 轨 B 经源码验真大胆升维提案 {1} 项', fixes.length, bolds.length),
        );
        card.append(dualPanel);
      }
    }
    if (spec.steps.length) card.append(renderChallengeSteps(spec.steps));
  }
  const log = el('div', 'chat-log');
  for (const message of session.messages || []) log.append(chatBubble(message, session));
  for (const item of pending) log.append(pendingMessageBubble(session.id, item));
  if (session.liveText) {
    const streaming = el('div', 'bubble agent streaming');
    streaming.append(el('div', 'bubble-text', session.liveText), el('div', 'bubble-time', t('正在输出…')));
    log.append(streaming);
  }
  if (!(session.messages || []).length && !session.liveText && !pending.length) log.append(el('div', 'empty', session.busy ? t('Agent 正在处理首轮分析…') : t('还没有对话，发一条消息开始。')));

  const switchCard = hideQuotaCard ? null : renderSwitchPlatformCard(session);
  if (switchCard) card.append(switchCard);
  card.append(log);
  // 状态行（设计稿 ② B，与 App 同源同义）：只剩一行变化的小字（最近活动 + 已运行时长），无胶囊、无圆点、无「正在运行」字样；空闲整行不渲染。
  const statusText = closed ? '' : composerStatusText(session);
  if (statusText) card.append(renderComposerStatusLine(statusText));

  if (!closed) {
    const form = el('form', 'session-message');
    form.dataset.action = 'session-message'; form.dataset.id = session.id;
    // 排队消息与输入框一体：运行中或有排队时显示队列头；队列为空时「立即引导」不可用并就地提示（设计稿 ② C/E）
    const queued = session.queued || [];
    if (queued.length || session.busy) {
      const queueList = el('div', 'queue-list');
      const queueHead = el('div', 'queue-head');
      queueHead.append(el('span', 'queue-head-label', t('排队消息 · {0}', queued.length)));
      const steerFirst = queueOp(t('立即引导'), 'queue-steer-first', session.id, queued.length ? t('立即引导第一条排队消息 {0}', queued[0].text) : t('立即引导（队列为空）'));
      steerFirst.classList.add('queue-steer-now');
      steerFirst.disabled = !queued.length;
      if (!queued.length) steerFirst.title = t(QUEUE_EMPTY_HINT);
      queueHead.append(steerFirst);
      if (queued.length) queueHead.append(queueOp(t('清空队列'), 'queue-clear', session.id, null));
      queueList.append(queueHead);
      if (!queued.length) queueList.append(el('div', 'queue-empty-hint', t(QUEUE_EMPTY_HINT)));
      queueList.setAttribute('aria-label', t('排队中的消息'));
      for (const item of queued) {
        const row = el('div', 'queue-item');
        if (queueEditing && queueEditing.sessionId === session.id && queueEditing.itemId === item.id) {
          row.classList.add('queue-item-editing'); // 编辑态：编辑器横向展开，高度封顶 3 行（主人定的交互口径）
          const editor = el('textarea', 'queue-editor');
          editor.value = typeof queueEditing.draft === 'string' ? queueEditing.draft : item.text;
          editor.rows = 2;
          editor.dataset.autogrow = '';
          editor.dataset.autogrowMax = '76'; // 高度最多 3 行：横向展开阅读，纵向符合阅读习惯
          editor.setAttribute('aria-label', t('编辑排队消息内容'));
          const ops = el('span', 'queue-ops');
          ops.append(
            queueOp(t('保存'), 'queue-save', `${session.id}:${item.id}`, t('保存编辑')),
            queueOp(t('取消'), 'queue-cancel', `${session.id}:${item.id}`, t('取消编辑')),
          );
          row.append(editor, ops);
        } else {
          const chip = el('button', 'queue-chip', item.text);
          chip.type = 'button';
          chip.dataset.action = 'queue-steer';
          chip.dataset.id = `${session.id}:${item.id}`;
          chip.title = t('立即发送这条（steer in：注入当前轮，agent 马上看到）');
          const ops = el('span', 'queue-ops');
          const steerNow = queueOp(t('立即引导'), 'queue-steer', `${session.id}:${item.id}`, t('立即引导排队消息 {0}', item.text));
          steerNow.classList.add('queue-steer-now');
          ops.append(
            queueOp(t('编辑'), 'queue-edit', `${session.id}:${item.id}`, t('编辑排队消息 {0}', item.text)),
            queueOp('↑', 'queue-move', `${session.id}:${item.id}:up`, t('上移排队消息 {0}', item.text)),
            queueOp('↓', 'queue-move', `${session.id}:${item.id}:down`, t('下移排队消息 {0}', item.text)),
            steerNow,
          );
          const remove = el('button', 'queue-op queue-remove', '×');
          remove.type = 'button';
          remove.dataset.action = 'queue-delete';
          remove.dataset.id = `${session.id}:${item.id}`;
          remove.title = t('从队列删除这条消息');
          remove.setAttribute('aria-label', t('删除队列消息 {0}', item.text));
          ops.append(remove);
          row.append(chip, ops);
        }
        queueList.append(row);
      }
      form.append(queueList);
    }
    // 输入框 → 待发附件芯片（自动换行，多少个都完整显示）→ 工具行「＋ 添加附件 … 打断 发送/排队」（设计稿 ② A–D，与 App 同一套）。
    const input = el('textarea'); input.name = 'message'; input.rows = 1; input.dataset.autogrow = ''; input.value = draft;
    input.placeholder = session.busy ? t('排队跟进：本轮结束后自动发送；点「打断」停止当前轮，有内容会立即发送') : t('继续指挥这次会话，例如：现在重点看哪一项？回车发送，Alt/Shift+回车换行');
    input.setAttribute('aria-label', t('发消息给会话 {0}', session.id));
    const attachmentChips = el('div', 'session-attachments');
    attachmentChips.replaceChildren(...renderSessionAttachmentChips(session.id, attachments));
    const attachmentInput = el('input', 'session-attachment-input');
    attachmentInput.type = 'file';
    attachmentInput.hidden = true;
    attachmentInput.multiple = true;
    attachmentInput.accept = SESSION_ATTACHMENT_ACCEPT;
    attachmentInput.dataset.id = session.id;
    attachmentInput.setAttribute('aria-hidden', 'true');
    const tools = el('div', 'session-composer-tools');
    const attach = button(t('＋ 添加附件'), 'session-attach', session.id, 'secondary');
    attach.setAttribute('aria-label', t('添加附件'));
    attach.title = t('可一次多选，单个文件不超过 5MB');
    tools.append(attach, attachmentInput, micButton(), el('span', 'session-composer-spacer'));
    if (session.busy) {
      const stop = button(t('打断'), 'interrupt-session', session.id, 'danger');
      stop.title = t('输入为空：只停止当前轮；有内容：停止并立即发送');
      tools.append(stop);
    }
    // 上下文圆环常驻在「发送」紧邻左侧（Spec §5）；renderContextRing 内部对调度/hub/不适用会话返回 null，绝不渲染。
    const contextRing = renderContextRing(session);
    if (contextRing) tools.append(contextRing);
    const submit = button(session.busy ? t('排队') : t('发送'), '', '', 'primary');
    submit.type = 'submit';
    if (session.busy) submit.title = t('本轮结束后自动发送');
    tools.append(submit);
    if (harmony && ['normal', 'design'].includes(session.kind)) tools.append(missionTriggerButton(session));
    form.append(input, attachmentChips, tools);
    card.append(form);
  }
  // 产物面板与「产物」入口在已关闭/闲置会话同样保留，使 DAG 终态报告可直接预览与下载（dag-final-report-view）。
  if (artifactsPanel && artifactsPanel.sessionId === session.id) {
    card.append(renderArtifactPanel(session.id, artifactsPanel));
  }
  const actions = el('div', 'actions');
  actions.append(button(t('产物'), 'artifact-list', session.id, 'secondary'));
  if (!closed && !session.hub && ['normal', 'design'].includes(session.kind || 'normal')) {
    const fbId = session.fallbackPlatform && session.fallbackPlatform !== session.platform ? session.fallbackPlatform : null;
    if (fbId) {
      const label = session.fallbackPlatformLabel || switchPlatformTargetLabel(fbId);
      const sw = button(t('切到 {0} 继续', label), 'switch-session-platform', session.id, 'secondary'); sw.dataset.platform = fbId;
      actions.append(sw);
    } else {
      const targets = (switchPlatforms || []).filter(item => item.id && item.id !== session.platform);
      if (targets.length) {
        const select = el('select', 'switch-target-select'); select.dataset.switchTarget = session.id;
        for (const item of targets) select.append(new Option(item.name || switchPlatformTargetLabel(item.id), item.id));
        actions.append(select, button(t('切换平台'), 'switch-session-platform', session.id, 'secondary'));
      }
    }
  }
  if (!closed) {
    if ((session.kind || 'scheduling') === 'design') actions.append(button(t('确认执行范围 →'), 'design-authorize', session.id, 'secondary'));
    actions.append(button(t('关闭会话'), 'close-session', session.id, 'danger'));
  }
  card.append(actions);
  return card;
}

// 设计稿确认卡（设计稿 ⑥，与 App 同文案）：待确认 / 已确认 / 需要修改 / 设计稿改动后失效 四态。
// design:confirm-by-click 点卡即确认（与会话里口头确认等效）；确认只由主人产生，系统不代确认。
export const DESIGN_INVALIDATED_TEXT = '设计稿已更新，之前的确认失效，需重新确认'; // i18n-key：使用处 t() 翻译
export const DESIGN_REVISE_TEXT = '请输入修改意见（回到设计会话，旧确认作废）'; // i18n-key：使用处 t() 翻译
export function designConfirmSessions(sessions = []) {
  return (sessions || []).filter(session => (session.kind || 'scheduling') === 'design' && session.designConfirm);
}
export function renderDesignConfirmCards(sessions = []) {
  return designConfirmSessions(sessions).map(session => {
    const info = session.designConfirm;
    const box = el('article', `decision-card design-confirm-card ${info.status}`);
    box.dataset.card = `design-${session.id}`; box.dataset.designConfirm = info.status;
    const top = el('div', 'run-top');
    top.append(el('div', 'run-name', t('设计稿待确认')), badge(info.status === 'confirmed' ? t('已确认') : info.status === 'revise' ? t('需要修改') : t('待确认'), info.status === 'confirmed' ? 'good' : 'warn'));
    box.append(top, el('p', 'decision-text', info.summary));
    if (info.status === 'confirmed' && info.confirmation) {
      box.append(el('div', 'decision-banner ok', t('已确认 · 确认人：{0} · {1}{2}', info.confirmation.by, formatDateTime(info.confirmation.at), info.confirmation.sourceLabel ? ` · ${info.confirmation.sourceLabel}` : '')));
      return box;
    }
    if (info.status === 'invalidated') box.append(el('div', 'decision-banner bad', t(DESIGN_INVALIDATED_TEXT)));
    if (info.status === 'revise') box.append(el('div', 'decision-banner', t(DESIGN_REVISE_TEXT)));
    const actions = el('div', 'actions');
    if (info.previewPath) { const preview = button(t('打开预览'), 'artifact-view', session.id, 'secondary'); preview.dataset.path = info.previewPath; actions.append(preview); }
    // design:confirm-by-click（网页）：id = 会话|设计稿摘要，摘要随卡片带回，设计稿已变则服务端拒绝。
    actions.append(button(t('确认设计稿'), 'design-confirm', `${session.id}|${info.digest}`, 'primary'), button(t('需要修改'), 'design-revise', `${session.id}|${info.digest}`, 'secondary'));
    box.append(actions);
    return box;
  });
}

export function renderSourceAuditCards(pendingCards = [], selectionMap = null) {
  return (pendingCards || []).map(item => {
    const box = el('article', 'decision-card source-audit-approval-card');
    box.dataset.card = `audit-${item.id}`;
    box.dataset.sourceAuditCard = item.id;
    const top = el('div', 'run-top');
    const title = item.card?.title || t('源码 100 倍破框体检发现 {0} 项量级跃迁优化（{1}）', (item.findings || []).length, item.projectLabel || projectName(item.project || ''));
    const badges = el('div', 'actions');
    if (Number(item.filteredMinorCount) > 0) {
      badges.append(badge(t('已过滤 {0} 项边角小修', item.filteredMinorCount), ''));
    }
    badges.append(badge(t('待确认'), 'warn'));
    top.append(el('div', 'run-name', title), badges);
    box.append(top, projectChip(item.project || ''), el('p', 'decision-text', item.card?.text || t('后台只读源码体检筛出量级跃迁存活项，勾选并批准后将按所选子集自动建 DAG 执行开发与独立审阅。')));
    const lockedIds = Array.isArray(item.approvedFindingIds) && item.approvedFindingIds.length
      ? new Set(item.approvedFindingIds.map(String))
      : null;
    const savedSelectedFindingIds = !lockedIds && selectionMap instanceof Map && selectionMap.has(String(item.id))
      ? selectionMap.get(String(item.id))
      : null;
    if (Array.isArray(item.findings) && item.findings.length) {
      const list = el('div', 'audit-findings-list');
      item.findings.forEach((finding, index) => {
        const findingId = String(finding.id || `opt-item-${index + 1}`);
        const row = el('label', 'audit-finding-row');
        row.style.cursor = lockedIds ? 'default' : 'pointer';
        const left = el('div');
        left.style.display = 'flex';
        left.style.gap = '8px';
        left.style.alignItems = 'flex-start';
        const checkbox = el('input');
        checkbox.type = 'checkbox';
        checkbox.value = findingId;
        checkbox.dataset.auditFindingCheckbox = findingId;
        checkbox.dataset.auditId = String(item.id);
        checkbox.checked = lockedIds
          ? lockedIds.has(findingId)
          : (savedSelectedFindingIds ? savedSelectedFindingIds.has(findingId) : true);
        if (lockedIds && item.approvalPending) checkbox.disabled = true;
        const info = el('div');
        const leapNote = finding.metricBaseline && finding.expectedLeap
          ? `（${finding.metricBaseline} → ${finding.expectedLeap}）` // i18n-ignore: user-provided metrics and punctuation
          : '';
        info.append(
          el('strong', '', `${index + 1}. ${finding.title}${leapNote}`),
          el('div', 'row-meta', t('预期收益：{0} · 风险：{1}', finding.benefit || '—', finding.risk || t('低')) + (finding.evidenceRef ? t(' · 证据：{0}', finding.evidenceRef) : '')),
        );
        left.append(checkbox, info);
        row.append(left, badge(t('存活'), 'good'));
        list.append(row);
      });
      box.append(list);
    }
    const cardOptions = Array.isArray(item.card?.options) ? item.card.options : [];
    const structuredOpts = cardOptions.filter(opt => opt && typeof opt === 'object' && opt.label && (opt.benefit || opt.cost));
    if (structuredOpts.length >= 2) {
      const tradeoffList = el('div', 'audit-findings-list');
      tradeoffList.style.marginTop = '8px';
      structuredOpts.forEach((opt, idx) => {
        const optRow = el('div', 'row-meta');
        optRow.append(
          el('strong', '', t('选项 {0}（{1}）：', idx + 1, opt.label)),
          t('收益：{0}；代价：{1}', opt.benefit || '—', opt.cost || '—'),
        );
        tradeoffList.append(optRow);
      });
      box.append(tradeoffList);
    }
    const actions = el('div', 'actions');
    actions.append(
      button(t('✓ 批准已勾选项并自动建 DAG 执行'), 'source-audit-approve', item.id, 'primary'),
      button(t('暂不改动（仅归档体检报告）'), 'source-audit-dismiss', item.id, 'secondary'),
    );
    box.append(actions);
    return box;
  });
}

export function renderSourceAuditProgress(sourceAudits = { active: [], pendingCards: [], history: [] }) {
  const active = Array.isArray(sourceAudits?.active) ? sourceAudits.active : [];
  const history = Array.isArray(sourceAudits?.history) ? sourceAudits.history : [];
  const nodes = [];
  for (const audit of active) {
    const card = el('div', 'source-audit-card');
    card.dataset.sourceAudit = audit.id;
    card.dataset.auditStatus = 'active';
    const top = el('div', 'source-audit-head');
    const titleBox = el('div');
    titleBox.append(
      el('strong', '', t('后台源码优化体检 · {0}', audit.projectLabel || projectName(audit.project || ''))),
      el('div', 'row-meta', t('无需打开或守着任何会话，Hub 后台自动只读推进')),
    );
    top.append(titleBox, badge(t('后台只读体检中 · 第 {0}/{1} 轮', audit.round || 1, audit.maxRounds || 2), 'warn'));
    card.append(top, renderChallengeSteps(audit.steps || []));
    nodes.push(card);
  }
  if (history.length) {
    const details = el('details', 'source-audit-history');
    details.dataset.sourceAuditHistory = '';
    details.append(el('summary', 'source-audit-history-summary', t('查看最近源码体检历史（已归档） · {0} 条', history.length)));
    const list = el('div', 'source-audit-history-list');
    for (const item of history) {
      const row = el('div', 'source-audit-history-row');
      row.dataset.auditHistoryId = item.id;
      row.dataset.auditState = item.approvalState || item.status || '';
      const info = el('div');
      info.append(el('strong', '', `${item.projectLabel || projectName(item.project || '')} · ${formatTime(item.reportedAt || item.createdAt)}`));
      const note = item.archivedSilent || item.approvalState === 'archived-silent'
        ? t('无高价值存活项，已静默归档（不进「待我处理」、不打扰）')
        : item.approvalState === 'approved'
          ? t('主人已批准并自动建 DAG 执行（{0}）', item.dagRunId || item.planId || t('已启动'))
          : item.approvalState === 'dismissed'
            ? t('主人选择暂不改动，仅归档体检报告')
            : t('体检未完成：{0}', item.error || t('异常停止'));
      info.append(el('div', 'row-meta', note));
      const tag = item.archivedSilent || item.approvalState === 'archived-silent'
        ? badge(t('静默归档'), 'good')
        : item.approvalState === 'approved'
          ? badge(t('已建 DAG'), 'good')
          : item.approvalState === 'dismissed'
            ? badge(t('已归档'), '')
            : badge(t('异常'), 'bad');
      row.append(info, tag);
      list.append(row);
    }
    details.append(list);
    nodes.push(details);
  }
  return nodes;
}

export function formatCardAnswer(card) {
  if (!card || typeof card !== 'object') return '—';
  const opts = Array.isArray(card.options) ? card.options : [];
  const labelOf = opt => (opt && typeof opt === 'object' ? String(opt.label ?? opt.name ?? opt.title ?? opt.value ?? '') : String(opt ?? ''));
  if (Number.isInteger(card.choice) && opts[card.choice] !== undefined) return labelOf(opts[card.choice]);
  if (typeof card.choice === 'string' && /^\d+$/.test(card.choice.trim()) && opts[Number(card.choice.trim())] !== undefined) {
    return labelOf(opts[Number(card.choice.trim())]);
  }
  if (card.answer && typeof card.answer === 'object') {
    const idx = Number(card.answer.choice);
    if (Number.isInteger(idx) && opts[idx] !== undefined) return labelOf(opts[idx]);
    const txt = String(card.answer.text ?? card.answer.choice ?? '').trim();
    if (txt) return txt;
  }
  const direct = String(card.answer ?? card.choice ?? '').trim();
  return direct || '—';
}

const CONTROL_RULE_NAMES = new Set(['调度会话执行', '调度动作执行']); // i18n-ignore: rule identifiers
export function safeProjectForCard(card, rules = []) {
  const direct = String(card?.projectLabel || card?.project || card?.cwd || '').trim();
  if (direct) return direct;
  if (card?.rule && CONTROL_RULE_NAMES.has(String(card.rule).trim())) return t('未识别');
  const rule = rules.find(item => item?.name === card?.rule);
  if (rule && Array.isArray(rule.when?.types) && rule.when.types.some(t => t === 'scheduling.message' || t === 'sched.command')) {
    return t('未识别');
  }
  return projectForCard(card, rules);
}

export function renderCards(snapshot, rules = [], sessions = [], sourceAudits = null, cardFeedback = null, auditSelections = null) {
  const cards = (snapshot.cards || []).filter(card => ['open', 'decided'].includes(card.state));
  const designCards = renderDesignConfirmCards(sessions);
  const auditCards = renderSourceAuditCards(sourceAudits?.pendingCards || [], auditSelections);
  if (!cards.length && !designCards.length && !auditCards.length) return [el('div', 'empty', t('没有等待您回答的卡片。'))];
  return [...auditCards, ...designCards, ...cards.map(card => {
    const fb = cardFeedback?.get?.(String(card.id)) || null;
    const isAnswered = card.state === 'decided' || fb?.status === 'answered';
    const isSubmitting = !isAnswered && card.state === 'open' && fb?.status === 'submitting';
    const visualState = isAnswered ? 'answered' : isSubmitting ? 'submitting' : 'pending';
    const phaseLabel = isSubmitting ? t('已提交') : isAnswered ? t('已回答') : statusLabel(card.state);
    const phaseKind = isAnswered ? 'good' : 'warn';
    const authoritative = card.state === 'decided' ? formatCardAnswer(card) : '—';
    const chosenText = isAnswered || isSubmitting ? (authoritative !== '—' ? authoritative : (fb?.answer || authoritative)) : '';
    const box = el('article', 'decision-card');
    box.dataset.card = String(card.id);
    box.dataset.state = visualState;
    const top = el('div', 'run-top');
    top.append(el('div', 'run-name', card.title), badge(phaseLabel, phaseKind));
    const meta = el('div', 'row-meta', t('规则 · {0} · {1}', card.rule || t('未关联'), formatTime(card.createdAt)));
    box.append(top, projectChip(safeProjectForCard(card, rules)), meta, el('p', 'decision-text', card.text || ''));
    if ((card.options || []).length || (!isSubmitting && !isAnswered)) {
      const options = el('div', 'option-list');
      (card.options || []).forEach((option, index) => {
        const btn = button(option, 'answer-choice', `${card.id}:${index}`, 'secondary');
        if (chosenText && option === chosenText) btn.classList.add('is-chosen-option');
        if (isSubmitting || isAnswered) btn.setAttribute('aria-disabled', 'true');
        options.append(btn);
      });
      if ((card.options || []).length || (!isSubmitting && !isAnswered)) box.append(options);
    }
    if (!isSubmitting && !isAnswered) {
      const delegate = button(t('退回调度处理'), 'delegate-card', String(card.id), 'secondary'); box.append(delegate);
      const resolve = button(t('结案'), 'resolve', String(card.id), 'secondary'); box.append(resolve);
      const answer = el('form', 'text-answer'); answer.dataset.action = 'answer-text'; answer.dataset.id = card.id;
      const input = el('textarea'); input.name = 'answer'; input.required = true; input.rows = 1; input.dataset.autogrow = ''; input.placeholder = t('输入其他回答，回车发送，Alt/Shift+回车换行'); input.setAttribute('aria-label', t('回答 {0}', card.title));
      const submit = button(t('发送回答'), '', '', 'primary'); submit.type = 'submit'; answer.append(input, micButton(), submit); box.append(answer);
      if (fb?.error) {
        const errStatus = el('div', 'answer-status failure', fb.error);
        errStatus.setAttribute('role', 'status');
        errStatus.setAttribute('aria-live', 'polite');
        box.append(errStatus);
      }
    } else if (isSubmitting) {
      const status = el('div', 'answer-status', t('已提交，等会话接手'));
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      box.append(status);
    } else {
      // 下标必须映射回选项文案（choice 0 曾是裸露的「已选择：0」）；decided 卡同样给人工结案逃生口（#713）。
      const status = el('div', 'answer-status', t('已回答：{0}', chosenText || '—'));
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      box.append(status);
      box.append(button(t('结案'), 'resolve', String(card.id), 'secondary'));
    }
    return box;
  })];
}

// 已归档与历史（默认折叠区）：紧凑条目，提供只读查看与恢复入口。
const archiveTranscriptCount = record => (Array.isArray(record?.messages)
  ? record.messages.length
  : (Number.isInteger(record?.transcriptCount) && record.transcriptCount >= 0 ? record.transcriptCount : 0));

export function renderArchivedEntries(archived = [], discoveredProjects = []) {
  if (!archived.length) return [el('div', 'empty', t('还没有已存档的会话。'))];
  const known = new Set(discoveredProjects.map(project => projectName(project.path)));
  return archived.map(record => {
    const entry = el('div', 'archived-entry');
    entry.dataset.archive = record.id;
    const [label, kind] = ARCHIVE_STATUS[record.endStatus] || [t('已存档'), ''];
    const count = archiveTranscriptCount(record);
    const title = el('span', 'archived-entry-title');
    title.append(el('strong', '', `${record.agent || 'Codex ACP'} · ${record.id.slice(0, 8)}`), document.createTextNode(t(' · {0} · {1} 条转录', projectName(record.project), count)));
    const actions = el('span', 'archived-entry-actions');
    const view = el('button', '', t('查看')); view.type = 'button'; view.dataset.action = 'view-archive'; view.dataset.id = record.id; view.title = t('在右侧工作区只读查看转录');
    const restore = el('button', '', t('恢复')); restore.type = 'button'; restore.dataset.action = 'continue-session'; restore.dataset.id = record.id;
    const canContinue = known.has(projectName(record.project));
    restore.disabled = !canContinue;
    restore.title = canContinue ? t('继续 = 新建会话并注入最近 10 轮转录，会启动 Codex 消耗模型额度') : t('该项目已不在已发现的 Git 仓库列表中');
    actions.append(view, restore);
    entry.append(title, badge(label, kind), actions);
    return entry;
  });
}

const ARCHIVE_STATUS = i18nTable({ interrupted: ['被重启中断', 'warn'], error: ['异常结束', 'bad'], closed: ['已关闭', ''] });

// design:resume-platform-dropdown：「继续调度」旁的平台下拉，留空 = 管理后台平台；不回退存档里的旧平台。
export function platformOptionLabel(item) {
  return `${item.name}${item.defaultModel ? ` · ${item.defaultModel}` : ''}${item.availability === 'unknown' ? t(' · ⚠ 状态未知{0}，可试运行', item.unavailableReason ? t('（{0}）', item.unavailableReason) : '') : ''}`;
}
// choices：{ 存档 id: 已选平台 id }，由调用方跨轮询保存；重建时据此恢复选中，避免轮询把选择冲回默认。
export function renderArchivedSessions(archived = [], discoveredProjects = [], platforms = [], choices = {}, artifactsPanel = null) {
  if (!archived.length) return [el('div', 'empty', t('还没有已存档的会话。'))];
  const known = new Set(discoveredProjects.map(project => projectName(project.path)));
  return archived.map(record => {
    const card = el('article', 'run-card archived');
    card.dataset.archive = record.id; card.dataset.ws = `a:${record.id}`; // 供后台刷新时恢复转录滚动位置
    const hasMessages = Array.isArray(record.messages);
    const messages = hasMessages ? record.messages : [];
    const count = archiveTranscriptCount(record);
    const top = el('div', 'run-top');
    const title = el('div');
    title.append(
      el('div', 'run-name', `${record.agent || 'Codex ACP'} · ${record.id.slice(0, 8)}`),
      el('div', 'row-meta', t('{0} 开始 · 最后更新 {1} · 转录 {2} 条{3}', formatTime(record.createdAt), formatTime(record.updatedAt), count, record.truncated ? t('（早期已截断）') : '')),
    );
    const [label, kind] = ARCHIVE_STATUS[record.endStatus] || [t('已存档'), ''];
    top.append(title, badge(label, kind));
    const meta = el('div', 'rule-meta');
    meta.append(el('span', 'chip', t('项目 · {0}', projectName(record.project))));
    if (record.continuedFrom) meta.append(el('span', 'chip', t('继续自 {0}', record.continuedFrom.slice(0, 8))));
    card.append(top, meta);
    const log = el('div', 'chat-log');
    if (record.transcriptError) {
      log.append(el('div', 'empty', t('转录加载失败：{0}', record.transcriptError)));
    } else if (!hasMessages) {
      log.append(el('div', 'empty', count > 0 ? t('正在加载对话转录…') : t('没有对话记录。')));
    } else {
      for (const message of messages.slice(-6)) log.append(chatBubble(message, record));
      if (messages.length > 6) log.prepend(el('div', 'row-meta', t('… 更早 {0} 条（继续时会注入最近 10 轮）', messages.length - 6)));
      if (!messages.length) log.append(el('div', 'empty', t('没有对话记录。')));
    }
    card.append(log);
    // 已关闭会话仍可查看其显式登记产物（DAG 终态报告/交付物）：复用活跃会话的产物面板与 artifact-list 动作。
    if (artifactsPanel && artifactsPanel.sessionId === record.id) card.append(renderArtifactPanel(record.id, artifactsPanel));
    const actions = el('div', 'actions');
    const canContinue = known.has(projectName(record.project));
    const resume = button(canContinue ? t('继续调度') : t('项目已不可用'), 'continue-session', record.id, 'primary', !canContinue);
    if (!canContinue) resume.title = t('该项目已不在已发现的 Git 仓库列表中');
    // 平台分档只管设计/普通会话；调度会话由中台规则分派执行者，下拉置灰并说明（服务端同样拒绝指定平台）。
    const tiered = record.kind === 'design' || record.kind === 'normal';
    const platform = el('select', 'resume-platform'); platform.dataset.resumePlatform = record.id; platform.setAttribute('aria-label', t('继续调度的平台')); platform.disabled = !canContinue || !tiered;
    if (!tiered) platform.title = t('调度会话由中台规则分派执行者，不按平台启动');
    const chosen = tiered ? String(choices?.[record.id] || '') : '';
    const listed = tiered ? platforms.map(item => new Option(platformOptionLabel(item), item.id, false, item.id === chosen)) : [];
    // 所选平台已不在清单（下线/读取失败）：保留该选择并标注，由服务端报不可用；不退回默认、不回退存档旧平台。
    if (chosen && !listed.some(option => option.value === chosen)) listed.push(new Option(t('{0} · ⚠ 当前不在平台清单', chosen), chosen, false, true));
    platform.append(new Option(tiered ? t('默认（管理后台设置）') : t('中台规则分派'), '', false, !chosen), ...listed);
    platform.value = chosen;
    actions.append(platform, resume, button(t('产物'), 'artifact-list', record.id, 'secondary'));
    card.append(actions, el('div', 'row-meta', t('继续 = 新建会话并注入最近 10 轮转录，会启动 Codex 消耗模型额度。')));
    return card;
  });
}


// 项目用量查找：串行链与 DAG 卡共用同一口径（/api/project-usage 服务端按日聚合）。
function findProjectUsage(project, projectUsage = []) {
  const key = projectName(project);
  return (projectUsage || []).find(item => projectName(item.key || item.project) === key);
}

function countsChips(activity, cardsHere, today, doneToday = activity.doneToday) {
  const chips = el('div', 'row-meta chips-line');
  // 今日费用只认 /api/project-usage 的 today（当天完成轮次的服务端聚合）；Hub lines 的 totals.usage
  // 是规则累计台账，拿它当今日费用会把项目累计冒充今日（2026-11-30 计费口径修复）。
  const cost = typeof today?.cost === 'number' ? `$${today.cost.toFixed(2)}` : t('未上报');
  const official = typeof today?.officialCost === 'number' ? t(' · 官价估算 ${0}', today.officialCost.toFixed(2)) : '';
  chips.append(
    el('span', 'chip', t('等待重试 {0}', activity.waiting)),
    el('span', 'chip', t('今日完成 {0}', doneToday)),
    el('span', 'chip', t('待您处理 {0} 张', cardsHere)),
    el('span', 'chip', t('今日费用 {0}', billingLabel(today, undefined, t) || cost + official)),
  );
  return chips;
}

// 整条链累计口径与计费优先级契约一致（服务端台账真累计，缺台账回退今日窗口）：已上报费用 → Token +「费用未上报」→「暂无用量」。
// 台账未补全到底或存在未上报/长期未完成轮次时，一律追加如实标注，不把部分覆盖冒充全量。
// 导出给环形总进度复用，两处口径必须一致。
export function chainUsageText(usage) {
  const tokens = (usage.tokens || 0).toLocaleString('en-US');
  // 台账还没翻到底（历史回填中）与未上报轮次都要如实标注，不把部分覆盖冒充全量。
  const notes = usageNotes(usage);
  if (usage.billing) return t('链累计 · {0} Token · {1}{2}', tokens, billingLabel(usage, undefined, t), notes);
  if (typeof usage.cost === 'number') return t('链累计 · {0} Token · ${1}{2}{3}', tokens, usage.cost.toFixed(2), typeof usage.officialCost === 'number' ? t(' · 官价估算 ${0}', usage.officialCost.toFixed(2)) : '', notes);
  if (typeof usage.officialCost === 'number') return t('链累计 · {0} Token · 官价估算 ${1}{2}', tokens, usage.officialCost.toFixed(2), notes);
  if (usage.tokens > 0) return t('链累计 · {0} Token · 费用未上报{1}', tokens, notes);
  return t('链累计 · 暂无用量{0}', notes);
}

// 项目级今日/累计费用与 Token：只展示服务端聚合的 Hub 自报值，读取失败如实标注。
function projectUsageChips(project, projectUsage = [], loadError = false) {
  const wrap = el('div', 'row-meta chips-line project-usage');
  if (loadError) {
    wrap.append(el('span', 'chip', t('项目用量读取失败，请刷新重试')));
    return wrap;
  }
  const found = findProjectUsage(project, projectUsage);
  wrap.append(
    el('span', 'chip', projectUsageText(t('项目今日'), found?.today)),
    el('span', 'chip', projectUsageText(t('项目累计'), found?.cumulative)),
  );
  return wrap;
}

// 项目级计数行 + 项目今日/累计行：串行链与并行 DAG 卡片共用，口径按项目（不是按单条链/单次运行）。
export function projectStatusChips(project, { rules = [], snapshot = {}, projectUsage = [], usageLoadError = false } = {}) {
  const activity = projectActivity(project, rules, snapshot.lines || []);
  const cardsHere = (snapshot.cards || []).filter(card => card.state === 'open' && matchesProject(projectForCard(card, rules), project)).length;
  const found = findProjectUsage(project, projectUsage);
  return [countsChips(activity, cardsHere, found?.today, Number.isInteger(found?.doneToday) ? found.doneToday : activity.doneToday), projectUsageChips(project, projectUsage, usageLoadError)];
}

// 项目任务进度：每行一个项目（串行链或有活动但无链文件）。节点段可点击，展开卡显示节点摘要。
export function renderProjectProgress({ chains: rawChains = [], sessions = [], rules = [], snapshot = {}, loadError = false, projectUsage = [], usageLoadError = false, agentNames = {}, agentAdapters = {} } = {}) {
  const chains = latestChainsByProject(rawChains); // 同一项目多条链只显示最近更新的一条
  const openCards = (snapshot.cards || []).filter(card => card.state === 'open');
  const lines = snapshot.lines || [];
  const rows = [];

  // 有串行状态文件的项目：完整任务条
  for (const chain of chains) {
    const executors = chainNodeExecutors(chain, rules, snapshot.runs || [], chains, snapshot.models || {}, agentNames, agentAdapters);
    rows.push(renderChainRow(chain, sessions, rules, openCards, lines, chains, projectUsage, usageLoadError, executors));
  }

  // 没有链文件的项目不进这块面板：空壳行只有计数没有任务，随规则运行/卡片忽隐忽现，被误认为无法归档的幽灵任务。
  // 运行中、等待重试、待处理卡片各有专门面板；DAG 进度在 DAG 视图里看。

  if (!rows.length) return [el('div', 'empty', loadError ? t('节点进度读取失败，请刷新重试。') : t('还没有节点计划。串行推进编排器写入 *-serial.json 后，这里按项目展示任务进度。'))];
  return rows;
}

function renderChainRow(chain, sessions, rules, openCards, lines, allChains = [], projectUsage = [], usageLoadError = false, executors = {}) {
    const name = projectName(chain.project);
    const row = el('div', 'list-row serial-chain-row');
    row.dataset.chain = name;
    const main = el('div', 'progress-main');

    const head = el('div', 'progress-head');
    const titleLine = el('div', 'title-with-badge');
    titleLine.append(el('span', 'row-title', name), badge(t('串行链')));
    head.append(titleLine);
    const session = sessions.find(item => matchesProject(item.project || '', chain.project));
    if (session) head.append(badge(session.statusText || session.status || t('未知'), session.status === 'error' ? 'bad' : session.status === 'idle' ? 'good' : ''));
    head.append(el('span', 'progress-pct', `${Math.round(chain.percent)}%`));
    main.append(head);

    // 总览：环形扇区 = 节点，右侧只显示选中/当前活跃节点；卡片高度固定，不随节点数增高。
    const view = buildSerialView(chain, chainUsageText(chainUsage(chain, rules, lines, allChains)), executors);
    main.append(progressOverview(view, { runId: chain.sourceFile, open: 'serial' }));

    const activity = projectActivity(chain.project, rules, lines);
    const cardsHere = openCards.filter(card => matchesProject(projectForCard(card, rules), chain.project)).length;
    const found = findProjectUsage(chain.project, projectUsage);
    const chips = countsChips(activity, cardsHere, found?.today, Number.isInteger(found?.doneToday) ? found.doneToday : activity.doneToday);
    chips.append(el('span', 'chip chain-usage', chainUsageText(chainUsage(chain, rules, lines, allChains))));
    if (chain.createdAt) chips.append(el('span', 'chip chain-created', t('创建于 {0}', formatDateTime(chain.createdAt))));
    main.append(chips);
    main.append(projectUsageChips(chain.project, projectUsage, usageLoadError));
    row.append(main);
    return row;
}

function runRow(item) {
  const row = el('div', 'list-row'); row.dataset.run = String(item.id);
  const text = el('div');
  const project = item.scopeLabel
    ? el('span', 'chip', t('范围 · {0}', item.scopeLabel))
    : el('span', 'chip', t('项目 · {0}', item.projectName || projectName(item.project)));
  if (item.project && item.project !== '未识别') project.title = item.project; // i18n-ignore: upstream sentinel
  const metaLine = el('div', 'row-meta'); metaLine.append(project, document.createTextNode(` · ${item.status}${item.attempts ? t(' · 第 {0} 次', item.attempts) : ''}${item.agent ? t(' · 执行 · {0}', item.agent) : ''}${t(' · 模型 · {0}', item.model)}`));
  text.append(el('div', 'row-title', `#${item.id} · ${item.rule}`), metaLine);
  // #75：每条在途轮次都显式显示任务摘要 + 任务编号。上游文本一律 textContent。
  const task = el('div', 'run-task-line');
  task.append(el('span', 'run-task-label', t('任务摘要')), el('span', 'run-task-value', item.taskSummary || item.text || t('暂无概要')));
  const number = el('div', 'run-task-line');
  number.append(el('span', 'run-task-label', t('任务编号')), el('span', 'run-task-number', item.taskNumber || `#${item.id}`));
  text.append(task, number);
  if (item.state === 'done' || item.state === 'nothing') text.append(el('div', 'row-meta', t('计费 · {0}', item.billing)));
  row.append(text);
  return row;
}
export function renderRunSection(items, emptyText) {
  if (!items.length) return [el('div', 'empty', emptyText)];
  return items.map(runRow);
}
// 频限绕行条目：契约要求"等待重试/待调度处理"中显示"绕行中（原模型频限，核实恢复中）"及被拦模型/宿主；
// 核实回归后按正常条目展示，不再出现在这里。
function detourItems(detours, rules, now = new Date()) {
  return (detours || []).filter((detour) => detour.status === 'detoured')
    .slice() // 最旧在前 → 最新在前，与总览其他队列一致；展示契约每组最多 5 条
    .sort((a, b) => String(b.blockedAt || '').localeCompare(String(a.blockedAt || '')))
    .slice(0, 5)
    .map((detour) => {
      const blocked = detour.blockedModel ? `${detour.blockedAgent}/${detour.blockedModel}` : detour.blockedAgent;
      const ruleCount = Array.isArray(detour.rules) ? detour.rules.length : 0;
      const projectSet = new Set((detour.rules || []).map(rule => ruleProject(rules, rule?.name)));
      const project = ruleCount === 1 ? ruleProject(rules, detour.rules[0]?.name) : '';
      // 核实方式必须如实：无探测命令的绕行只能人工回归，不能显示成等待自动探测。
      const count = Number(detour.probeCount) || 0;
      const cooldown = Number(detour.cooldownMinutes) || 30;
      const lastMs = detour.lastProbeAt ? Date.parse(detour.lastProbeAt) : NaN;
      // 额度提示写了恢复时间时按那一刻排下一次，冷却只作没有提示时的兜底。
      const scheduledMs = detour.nextProbeAt ? Date.parse(detour.nextProbeAt) : NaN;
      const nextMs = Number.isFinite(scheduledMs) ? scheduledMs : (Number.isFinite(lastMs) ? lastMs + cooldown * 60000 : NaN);
      const nextIn = Number.isFinite(nextMs) ? Math.max(0, Math.ceil((nextMs - now.getTime()) / 60000)) : null;
      const status = detour.verification === 'manual'
        ? t('绕行中 · 需人工回归（未配置自动探测）')
        : t('绕行中 · 自动核实 {0}{1}', count > 0 ? t('已探测 {0} 次', count) : t('待首次探测'), nextIn !== null ? t('，约 {0} 分后下一次', nextIn) : '');
      return {
        id: detour.id, rule: t('频限绕行'),
        ...(ruleCount > 1 ? { scopeLabel: projectSet.size > 1 ? t('跨项目 · {0} 条规则', ruleCount) : t('{0} 条规则', ruleCount) } : {}),
        ...(project ? { project, projectName: projectName(project) } : {}),
        status,
        agent: detour.fallbackAgent || t('未配置'), model: blocked || t('未配置'), text: detour.evidence || '',
      };
    });
}

// 待代理决策条目：用户点「退回调度处理」的卡片结案后进这里，直到调度给出下一轮结果。
// 只读展示服务端 card-delegates 台账；与绕行条目同规则最多 5 条。
function delegatedCardItems(delegated = [], rules = []) {
  return (delegated || [])
    .slice()
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')))
    .slice(0, 5)
    .map((record) => (record.failed ? {
      id: `delegate-${record.cardId}-r${record.revision ?? 1}-failed`,
      rule: t('待代理决策'),
      status: t('退回未跑成，需要处理'),
      agent: t('调度会话'), model: '—',
      text: t('卡片 #{0} 退回后调度未能处理：{1}。可在调度会话中让它重新处理这张卡。', record.cardId, record.error || t('原因未上报')),
    } : {
      id: `delegate-${record.cardId}-r${record.revision ?? 1}`,
      rule: t('待代理决策'),
      status: t('已退回调度，等待代理结论'),
      agent: t('调度会话'), model: '—',
      text: t('卡片 #{0}（第 {1} 次退回）已于 {2} 退回调度处理', record.cardId, record.revision ?? 1, formatDateTime(record.at)),
    }));
}

export function renderAttention(snapshot, rules = [], agentNames = {}, detours = [], delegated = [], now = new Date()) {
  const sections = splitRunSections(snapshot, snapshot.models || {}, now, rules, agentNames);
  return renderRunSection([...delegatedCardItems(delegated, rules), ...detourItems(detours, rules, now), ...sections.needsAttention], t('没有等待调度处理的事。'));
}
export function renderWorkSections(snapshot, rules = [], agentNames = {}, detours = [], delegated = []) {
  const sections = splitRunSections(snapshot, snapshot.models || {}, new Date(), rules, agentNames);
  const retrying = [...detourItems(detours, rules), ...sections.retrying];
  return {
    running: renderRunSection(sections.running, t('没有正在运行的任务。')),
    retrying: renderRunSection(retrying, t('没有等待重试的任务。')),
    doneToday: renderRunSection(sections.doneToday, t('今天还没有完成任务。')),
    attention: renderAttention(snapshot, rules, agentNames, detours, delegated),
  };
}

// 新建项目：名称实时校验与路径/远端预览（纯函数，渲染只用 textContent，不拼 HTML）。
export const PROJECT_NAME_PATTERN = /^[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*$/u;
export function projectNameValid(name) { return typeof name === 'string' && name.length <= 100 && PROJECT_NAME_PATTERN.test(name); }
export function renderProjectCreatePreview(name, root, remoteName = name, visibility = 'private') {
  const text = String(name || '').trim();
  const box = el('div');
  if (!text) { box.textContent = t('输入名称后预览将创建的路径'); return box; }
  if (!projectNameValid(text)) { box.append(el('span', 'invalid-hint', t('名称仅支持字母、数字与中划线，不能以中划线开头结尾'))); return box; }
  const base = String(root || '').replace(/\/+$/, '');
  const line = (label, strong, tail) => { const row = el('div'); row.append(document.createTextNode(label), el('b', '', strong), document.createTextNode(tail)); return row; };
  box.append(line(t('将创建：'), `${base}/${text}`, t('（git init + 初始提交）')), line(t('远端：'), t('GitHub {0}仓库 {1}', visibility === 'public' ? t('公开') : t('私有'), remoteName || t('请填写名称')), t('（gh 当前登录账号下，关联 origin 并首次推送）')));
  return box;
}

const PROJECT_SOURCE_LABELS = i18nTable({
  migrated: '初始登记',
  created: 'NoMoTo 新建',
  imported: '手动加入',
});

function formatProjectActivePill(item) {
  const parts = [];
  if (Number(item?.activeDagRuns) > 0) parts.push(t('{0} 条在途 DAG', item.activeDagRuns));
  if (Number(item?.activeSessions) > 0) parts.push(t('{0} 个活跃会话', item.activeSessions));
  return parts.join(' · ');
}

export function renderProjectManageBody(pm = {}, { deviceMode = false } = {}) {
  const root = el('div', 'project-manage-wrap');
  const registered = Array.isArray(pm.registered) ? pm.registered : [];
  const candidates = Array.isArray(pm.candidates) ? pm.candidates : [];
  const selectedKeys = pm.selectedKeys instanceof Set ? pm.selectedKeys : new Set();
  const wiringFailedMap = pm.wiringFailedMap instanceof Map ? pm.wiringFailedMap : new Map();

  if (pm.error) {
    const err = el('div', 'dialog-error project-manage-banner', pm.error);
    err.setAttribute('role', 'alert');
    root.append(err);
  }
  if (pm.notice) {
    const ok = el('div', 'project-create-ok project-manage-banner', pm.notice);
    ok.setAttribute('role', 'status');
    root.append(ok);
  }

  if (pm.mode === 'candidates') {
    const unregistered = candidates.filter(c => !c.alreadyRegistered);
    const head = el('div', 'project-manage-head');
    const budgetText = pm.scanStats && typeof pm.scanStats.visitedDirs === 'number'
      ? t('耗时 {0}ms · 访问 {1}/{2} 目录', pm.scanStats.elapsedMs ?? 0, pm.scanStats.visitedDirs, pm.scanStats.maxDirs || 400)
      : (deviceMode ? t('主机候选勾选 · 禁传任意路径') : t('有界只读扫描 · 仅列未纳入仓库'));
    head.append(
      el('strong', '', pm.loading
        ? t('扫描本地项目')
        : (unregistered.length ? t('扫描本地项目（发现 {0} 个未纳入仓库）', unregistered.length) : t('扫描本地项目（0 个未纳入仓库）'))),
      el('span', 'status good', budgetText),
    );
    root.append(head);

    if (deviceMode) {
      root.append(el('p', 'subtle project-manage-note', t('按远程安全口径：只从控制台主机有界扫描出的未纳入候选仓库中多选导入，不提供任意路径输入框，每次变更记录设备审计。')));
    }

    if (pm.truncated) {
      const trunc = el('div', 'dialog-error project-manage-banner', t('已达快速扫描上限（单次最多访问 400 个目录 / 800ms），当前仅展示前段已发现的未纳入本地 Git 仓库。'));
      trunc.setAttribute('role', 'status');
      root.append(trunc);
    }

    if (pm.loading) {
      root.append(el('p', 'subtle project-manage-empty', t('正在有界只读扫描本机未纳入的 Git 工作区…')));
      return root;
    }

    if (!unregistered.length) {
      const emptyBox = el('div', 'project-manage-empty-box');
      emptyBox.dataset.state = 'add-existing-empty';
      emptyBox.append(
        el('strong', '', t('未发现尚未纳入的本地 Git 项目')),
        el('p', 'subtle', t('已扫描本机配置目录与常用代码工作区，现有本地 Git 仓库均已在 NoMoTo 项目列表中。如需从零建仓，请点「新建项目」。')),
      );
      const btns = el('div', 'project-manage-actions');
      const rescanBtn = el('button', 'button secondary', t('重新扫描'));
      rescanBtn.type = 'button'; rescanBtn.dataset.action = 'pm-rescan'; rescanBtn.disabled = Boolean(pm.busy);
      const backBtn = el('button', 'button secondary', t('返回已登记列表'));
      backBtn.type = 'button'; backBtn.dataset.action = 'pm-back-list'; backBtn.disabled = Boolean(pm.busy);
      const createBtn = el('button', 'button primary', t('新建项目'));
      createBtn.type = 'button'; createBtn.dataset.action = 'pm-open-create'; createBtn.disabled = Boolean(pm.busy || pm.authExpired);
      btns.append(rescanBtn, backBtn, createBtn);
      emptyBox.append(btns);
      root.append(emptyBox);
      return root;
    }

    const count = [...selectedKeys].filter(key => unregistered.some(c => c.candidateKey === key)).length;
    const toolbar = el('div', 'project-manage-head');
    toolbar.append(el('span', 'subtle', t('仅列出尚未纳入的本地 Git 仓库（单批最多 200 个）')));
    const toolBtns = el('div', 'project-manage-head-btns');
    const selectAllBtn = el('button', 'button secondary', t('全选'));
    selectAllBtn.type = 'button'; selectAllBtn.dataset.action = 'pm-select-all';
    selectAllBtn.disabled = Boolean(pm.busy || pm.authExpired);
    const clearAllBtn = el('button', 'button secondary', t('清空'));
    clearAllBtn.type = 'button'; clearAllBtn.dataset.action = 'pm-clear-all';
    clearAllBtn.disabled = Boolean(pm.busy || pm.authExpired || count === 0);
    toolBtns.append(selectAllBtn, clearAllBtn);
    toolbar.append(toolBtns);
    root.append(toolbar);

    const listBox = el('div', 'project-manage-list');
    listBox.dataset.state = 'add-existing-candidates';
    for (const item of unregistered) {
      const checked = selectedKeys.has(item.candidateKey);
      const row = el('label', 'project-manage-row');
      const left = el('div', 'project-manage-left');
      const check = el('input');
      check.type = 'checkbox';
      check.dataset.candidateKey = item.candidateKey;
      check.checked = Boolean(checked);
      check.disabled = Boolean(pm.busy || pm.authExpired);
      const info = el('div', 'project-manage-info');
      info.append(el('strong', '', item.name || t('未命名仓库')));
      const metaText = !deviceMode && item.path
        ? `${item.locationHint || t('本地 Git 仓库')} · ${item.path}`
        : (item.locationHint || t('主机已有 Git 仓库 · 勾选后加入列表'));
      info.append(el('div', 'row-meta', metaText));
      left.append(check, info);
      const pill = el(
        'span',
        `status${checked ? ' good' : ''}`,
        checked ? t('已选中') : t('待勾选'),
      );
      row.append(left, pill);
      listBox.append(row);
    }
    root.append(listBox);

    const actions = el('div', 'project-manage-actions');
    const rescanBtn = el('button', 'button secondary', deviceMode ? t('重新扫描主机') : t('重新扫描'));
    rescanBtn.type = 'button'; rescanBtn.dataset.action = 'pm-rescan'; rescanBtn.disabled = Boolean(pm.busy);
    const backBtn = el('button', 'button secondary', t('返回已登记列表'));
    backBtn.type = 'button'; backBtn.dataset.action = 'pm-back-list'; backBtn.disabled = Boolean(pm.busy);
    const importBtn = el('button', 'button primary', count > 0 ? t('一键导入 NoMoTo（已选 {0} 个）', count) : t('请勾选要导入的项目'));
    importBtn.type = 'button'; importBtn.dataset.action = 'pm-import-selected';
    importBtn.disabled = Boolean(pm.busy || pm.authExpired || count === 0);
    actions.append(rescanBtn, backBtn, importBtn);
    root.append(actions);
    return root;
  }

  const head = el('div', 'project-manage-head');
  head.append(el('strong', '', t('已登记项目（{0} 个）', registered.length)));
  const headBtns = el('div', 'project-manage-head-btns');
  const scanLocalBtn = el('button', 'button primary', t('扫描本地项目'));
  scanLocalBtn.type = 'button'; scanLocalBtn.dataset.action = 'pm-open-candidates'; scanLocalBtn.disabled = Boolean(pm.busy || pm.loading);
  const newProjBtn = el('button', 'button secondary', t('新建项目'));
  newProjBtn.type = 'button'; newProjBtn.dataset.action = 'pm-open-create'; newProjBtn.disabled = Boolean(pm.busy || pm.authExpired);
  headBtns.append(scanLocalBtn, newProjBtn);
  head.append(headBtns);
  root.append(head);

  if (pm.confirmRemove) {
    const target = pm.confirmRemove;
    const hasActive = Number(target.activeDagRuns) > 0 || Number(target.activeSessions) > 0;
    const guard = el('div', 'project-remove-guard');
    guard.dataset.state = 'remove-confirmation';
    guard.setAttribute('role', 'alert');
    guard.append(el('strong', '', t('确认将「{0}」移出项目列表？', target.name)));
    if (hasActive) {
      const activeText = formatProjectActivePill(target);
      guard.append(el('p', 'project-remove-warn', t('在途提醒：该项目当前仍有 {0}。移出列表不会强行中断在途任务，但该项目将立即从项目筛选、新建会话与新建 DAG 的可选列表中隐藏。', activeText)));
    }
    guard.append(el('p', 'project-remove-safe', t('此操作只取消列表登记：不会删除本地文件夹、不会删除 Git 仓库与提交历史、也不会删除或改动 GitHub 远端仓库；之后随时可在「扫描本地项目」中勾选加回。')));
    const guardBtns = el('div', 'project-manage-actions');
    const cancelBtn = el('button', 'button secondary', t('暂不移出'));
    cancelBtn.type = 'button'; cancelBtn.dataset.action = 'pm-cancel-remove'; cancelBtn.disabled = Boolean(pm.busy);
    const confirmBtn = el(
      'button',
      `button primary${hasActive ? ' project-amber-btn' : ''}`,
      hasActive ? t('知晓在途影响，确认移出列表') : t('确认移出列表'),
    );
    confirmBtn.type = 'button'; confirmBtn.dataset.action = 'pm-confirm-remove';
    confirmBtn.disabled = Boolean(pm.busy || pm.authExpired);
    guardBtns.append(cancelBtn, confirmBtn);
    guard.append(guardBtns);
    root.append(guard);
  }

  if (pm.loading && !registered.length) {
    root.append(el('p', 'subtle project-manage-empty', t('正在读取已登记项目…')));
    return root;
  }

  if (!registered.length) {
    root.append(el('p', 'subtle project-manage-empty', t('当前暂无已登记项目。可点「扫描本地项目」多选一键导入 NoMoTo，或点「新建项目」创建新仓库。')));
    return root;
  }

  const listBox = el('div', 'project-manage-list');
  listBox.dataset.state = 'project-selector';
  for (const item of registered) {
    const projectId = item.path || item.id;
    const wiringReason = wiringFailedMap.get(projectId) || item.wiringFailedReason || '';
    const row = el('div', 'project-manage-row');
    const info = el('div', 'project-manage-info');
    const titleLine = el('div', 'project-manage-title-line');
    titleLine.append(
      el('strong', '', item.name || projectId),
      el('span', 'status', PROJECT_SOURCE_LABELS[item.source] || t('已登记')),
    );
    const activeSummary = formatProjectActivePill(item);
    if (activeSummary) titleLine.append(el('span', 'status warn', activeSummary));
    if (wiringReason) titleLine.append(el('span', 'status warn', t('待补接线')));
    info.append(titleLine);
    const baseMeta = deviceMode
      ? (activeSummary ? t('移出仅取消列表展示，不删主机文件与仓库') : t('当前无在途 DAG 或活跃会话 · 移出不删主机文件与仓库'))
      : `${projectId}${activeSummary ? '' : ` · ${t('当前无在途 DAG 或活跃会话')}`}`;
    const meta = wiringReason ? `${t('后台规则待补接线（{0}）', wiringReason)} · ${baseMeta}` : baseMeta;
    info.append(el('div', 'row-meta', meta));
    const rowBtns = el('div', 'project-manage-head-btns');
    if (wiringReason) {
      const wireBtn = el('button', 'button primary project-amber-btn', t('补齐规则接线'));
      wireBtn.type = 'button';
      wireBtn.dataset.action = 'pm-retry-wiring';
      wireBtn.dataset.project = projectId;
      wireBtn.dataset.projectName = item.name || '';
      wireBtn.disabled = Boolean(pm.busy || pm.authExpired);
      rowBtns.append(wireBtn);
    }
    const removeBtn = el('button', 'button secondary', t('移出列表'));
    removeBtn.type = 'button';
    removeBtn.dataset.action = 'pm-ask-remove';
    removeBtn.dataset.project = projectId;
    removeBtn.disabled = Boolean(pm.busy || pm.authExpired);
    rowBtns.append(removeBtn);
    row.append(info, rowBtns);
    listBox.append(row);
  }
  root.append(listBox);
  return root;
}

// 关闭/归档会话的二次确认文案（误触保护，2026-12-31 主人定）：会话进「已归档与历史」仍可查看或继续；
// 运行中按中台/本机说明后果（中台会话这一轮会继续，本机会话会被立即停止）。
export function closeSessionConfirmText(session = null) {
  const running = Boolean(session && (session.busy === true || session.status === 'running'));
  const hub = Boolean(session && (session.hubSubject || session.hubRunId || session.hub));
  if (!running) return t('关闭这个会话？会话会归档到「已归档与历史」，之后仍可查看或继续。');
  return hub
    ? t('关闭这个会话？会话会归档到「已归档与历史」；中台正在跑的这一轮会继续。')
    : t('关闭这个会话？会话会归档到「已归档与历史」；正在运行的一轮会被立即停止。');
}
export const CLOSEOUT_CONFIRM_TEXT = '确认关闭本会话？会话会归档到「已归档与历史」，转录保留，之后仍可查看或继续。'; // i18n-key: translated at call site
