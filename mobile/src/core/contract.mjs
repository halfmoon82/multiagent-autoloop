// 移动端核心页面共享契约（Spec §8.2 / DAG 计划 wave-3）。
// 纯函数、不触碰浏览器全局、不依赖 Node 内置模块：Node 边界测试与移动端打包器都可导入。
// 展示口径与网页控制台 public/format.mjs、public/status-sections.mjs 对齐；
// 数据缺失一律用 emptyState / collection 明确标注，不编造状态、模型、费用或进度。
// 上游文本全程是纯字符串，由调用方用 textContent 之类安全方式渲染。

import { billingLabel } from './billing.mjs';

export const MOBILE_PAGE_IDS = Object.freeze(['overview', 'rules', 'runs', 'todos', 'authorize']);
export const MOBILE_PAGE_TITLES = Object.freeze({
  overview: '总览', rules: '调度规则', runs: '执行轮次', todos: '待我处理', authorize: '执行授权',
});
export const MOBILE_NAVIGATION = Object.freeze(
  MOBILE_PAGE_IDS.map(id => Object.freeze({ id, title: MOBILE_PAGE_TITLES[id] })),
);

export const STATE_LABELS = Object.freeze({
  claimed: '运行中', queued: '排队中', unknown: '失联待核实', done: '已完成',
  nothing: '无需处理', cancelled: '已停止', open: '待处理', decided: '已回答', closed: '已结案',
});
export const statusLabel = state => STATE_LABELS[state] || state || '未知';

// DAG 根 run 的状态词与 Hub 轮次不同，另立一份映射；查不到就回退到通用口径。
export const DAG_STATUS_LABELS = Object.freeze({
  queued: '排队中', claimed: '运行中', running: '运行中', done: '已完成',
  cancelled: '已取消', abandoned: '已放弃', blocked_unknown: '失联待核实', gated: '等待人工决策',
});
// gated 闸门原因分类（#1003）：纯工程闸门（测试未过、重试用尽、派发错配、无合法回执、槽位隔离等）
// 显示「调度处理中」，仅需主人决策或已升级给主人的闸门保留「等待人工决策」；网页与 App 共用同一判定。
const HUMAN_DECISION_GATE_RE = /(?:^|[:_\-\s])(?:owner|human|manual|user)[-_ ]?(?:decision|approval)|decision[-_ ]?required|needs[-_ ]?decision|approval[-_ ]?required|sensitive[-_ ]?path|credentials|auth[-_ ]?required|人工决策|主人决策|需要决策|需人工|等待人工决策|需主人|人工确认|人工授权/i;
const ENGINEERING_GATE_RE = /^(?:verify[-_ ]?failed|outcome:|no[-_ ]?valid[-_ ]?advance|quarantine|cancelled|nothing[-_ ]?to[-_ ]?publish|design[-_ ]?deviation|waiting[-_ ]?unverifiable(?::|$)|auto[-_ ]?escalated(?::|$)|attempts?[-_ ]?exhausted|retr(?:y|ies)[-_ ]?exhausted|max[-_ ]?attempts|dispatch[-_ ]?(?:mismatch|failed|error)|rule[-_ ]?mismatch|plan[-_ ]?mismatch|timeout|stalled|rate[-_ ]?limit|quota)|verify[-_ ]?failed|测试未过|验证失败|重试用尽|重试耗尽|派发错配|派发失败|无合法回执|回执失败|无可发布|超时|频限/i;
export function isHumanDecisionGate(gateReason) {
  const raw = String(gateReason ?? '').trim();
  return Boolean(raw) && HUMAN_DECISION_GATE_RE.test(raw);
}
export function isEngineeringGate(gateReason) {
  const raw = String(gateReason ?? '').trim();
  if (!raw || HUMAN_DECISION_GATE_RE.test(raw)) return false;
  return ENGINEERING_GATE_RE.test(raw);
}
export function gateStatusLabel(gateReason) {
  return isEngineeringGate(gateReason) ? '调度处理中' : '等待人工决策';
}
const GATE_TEXT_EXACT = Object.freeze({
  'outcome:rework': '连续返工达上限已暂停（待项目调度会话整理审阅意见并换打法续跑）',
  'outcome:failed': '真失败满次（worker 回报 failed）',
  'no-valid-advance': '无合法回执满次（worker 汇报未按回执格式被收下），请查看 worker 汇报原文',
});
const GATE_TEXT_PREFIX = Object.freeze([
  ['verify-failed', '本地验证连续未通过已暂停（待项目调度会话排查并换打法续跑）'],
  ['nothing-to-publish', '连续多轮无有效提交可发布已暂停（待项目调度会话核实并续跑）'],
  ['design-deviation', '设计还原校验连续未通过已暂停（待项目调度会话对照设计基线修复）'],
  ['quarantine', '工作区超时隔离达上限已暂停（待项目调度会话排查并释放续跑）'],
  ['cancelled', '任务轮次连续被取消已暂停（待项目调度会话排查并续跑）'],
  ['waiting-unverifiable', '外部等待缺少可核验条件已暂停（待项目调度会话补齐）'],
  ['auto-escalated', '重试次数已满需换打法（待项目调度会话调整方案续跑）'],
  ['sensitive-path', '触及敏感路径，需本人确认授权后继续'],
]);
// 三端共用暂停原因词表（#766）：把控制器内部原因码译成指明责任方的白话中文，未知自定义原因原样保留。
export function gateText(reason) {
  const raw = String(reason ?? '').trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (Object.hasOwn(GATE_TEXT_EXACT, lower)) return GATE_TEXT_EXACT[lower];
  if (lower.startsWith('outcome:')) return '执行未通过达上限已暂停（待项目调度会话排查并换打法续跑）';
  for (const [prefix, label] of GATE_TEXT_PREFIX) {
    if (lower === prefix || lower.startsWith(`${prefix}:`)) return label;
  }
  return raw;
}
export function formatGateSummary(gateReason) {
  const text = gateText(gateReason);
  return text ? `${gateStatusLabel(gateReason)}：${text}` : '';
}
export const dagStatusLabel = (status, gateReason = '') => (
  status === 'gated' ? gateStatusLabel(gateReason) : (DAG_STATUS_LABELS[status] || statusLabel(status))
);

export const CARD_STATE_LABELS = Object.freeze({ open: '待处理', decided: '已回答', closed: '已结案' });
export const cardStateLabel = state => CARD_STATE_LABELS[state] || state || '未知';

// 执行授权动作文案沿用网页控制台 public/dag-authorize.mjs，移动端只做只读展示。
export const ACTION_LABELS = Object.freeze({
  worktree: '独立工作区', 'run-tests': '离线测试', 'push-branch': '推送分支',
  'create-pr': '创建 PR', 'independent-review': '独立审阅', 'rework-p0-p2': 'P0–P2 返工',
  'squash-merge': '审阅通过后合并', 'close-superseded-pr': '关闭被替代的 PR',
});
export const DENIED_LABELS = Object.freeze({
  deploy: '部署', release: '发布', 'production-write': '生产数据写入',
  credentials: '新建或读取其他凭据', 'external-communication': '对外通信',
});

// 总览四组的空态文案与网页版 public/views.mjs renderWorkSections 逐字一致。
export const OVERVIEW_GROUP_EMPTY = Object.freeze({
  running: '没有正在运行的任务。',
  retrying: '没有等待重试的任务。',
  doneToday: '今天还没有完成任务。',
  attention: '没有等待调度处理的事。',
});

export function emptyState(reason) { return { empty: true, reason }; }

// 所有列表统一成 collection：空列表带明确 reason，绝不返回「看起来有数据」的占位项。
export function collection(items, emptyReason, extra = {}) {
  const list = Array.isArray(items) ? items : [];
  return { items: list, empty: list.length === 0, reason: list.length ? null : emptyReason, ...extra };
}

export const titleOf = (value, fallback = '暂无概要') => String(value ?? '').trim() || fallback;
export const projectName = cwd => {
  const text = String(cwd ?? '').trim().replace(/[/]+$/, '');
  if (!text) return '未识别';
  return text.split(/[/]/).filter(Boolean).pop() || text;
};
export const formatTokens = value => Number(value || 0).toLocaleString('en-US');

// 计费口径与 public/status-sections.mjs billingText 一致：只信 Hub 自报值，缺失如实标注。
export function billingText(run) {
  const usage = run?.usage && typeof run.usage === 'object' && !Array.isArray(run.usage) ? run.usage : {};
  if (run?.usageNoModel) return '不需要模型';
  if (usage.billing) {
    const tokens = Number.isFinite(usage.input) || Number.isFinite(usage.output) ? ((usage.input || 0) + (usage.output || 0)).toLocaleString('en-US') + ' Token' : '';
    return [billingLabel(usage), tokens].filter(Boolean).join(' · ');
  }
  if (typeof usage.cost === 'number') return `$${usage.cost.toFixed(2)}${typeof usage.officialCost?.amount === 'number' ? ` · 官价估算 $${usage.officialCost.amount.toFixed(2)}` : ''}`;
  if (typeof usage.officialCost?.amount === 'number') return `官价估算 $${usage.officialCost.amount.toFixed(2)}`;
  if (typeof usage.input === 'number' || typeof usage.output === 'number') {
    return `${formatTokens((usage.input || 0) + (usage.output || 0))} Token · 费用未上报`;
  }
  return '费用未上报';
}

export function scheduleLabel(rule) {
  if (rule?.when?.cron) return `定时 · ${rule.when.cron}`;
  if (rule?.when?.source) return `${rule.when.source} · ${(rule.when.types || []).join(', ')}`;
  return '手动触发';
}

// 规则状态来自 Hub /v1/state 的 lines；没有对应行时 known=false，由调用方显示明确空态。
export function ruleStatus(line) {
  if (!line || typeof line !== 'object' || Array.isArray(line)) {
    return { known: false, label: '状态未知', kind: '', detail: '' };
  }
  if (line.paused) {
    const reason = String(line.paused.reason || '未填写').trim();
    const until = line.paused.until ? `，至 ${line.paused.until}` : '';
    return { known: true, label: '已暂停', kind: 'warn', detail: `暂停原因 · ${reason}${until}` };
  }
  const totals = line.totals && typeof line.totals === 'object' ? line.totals : {};
  if (totals.running > 0) return { known: true, label: '运行中', kind: 'good', detail: `进行中 ${totals.running} 轮` };
  if (totals.retrying > 0) return { known: true, label: '等待重试', kind: 'warn', detail: `等待重试 ${totals.retrying} 轮` };
  if (totals.queued > 0) return { known: true, label: '排队中', kind: '', detail: `排队 ${totals.queued} 轮` };
  if (line.next) return { known: true, label: '待命', kind: '', detail: `下次运行 · ${line.next}` };
  return { known: true, label: '待命', kind: '', detail: '' };
}

// 轮次任务摘要/编号与 public/status-sections.mjs runTaskInfo 同口径，缺失不编造。
export function triggeringEvent(run) {
  const events = Array.isArray(run?.events) ? run.events : [];
  return events.find(event => event && (String(event.summary || '').trim() || String(event.subject || '').trim())) || events[0] || {};
}
// DAG 派发角色标签与 public/status-sections.mjs dagRoleLabel 同口径：只认 dev/review，回执等事件不加标签。
const DAG_ROLE_LABELS = Object.freeze({ dev: '开发', review: '审阅' });
export function dagRoleLabel(run) {
  for (const event of Array.isArray(run?.events) ? run.events : []) {
    const match = /^dag\.[^.]+\.(dev|review)(?:\.[a-z0-9-]+)?$/.exec(String(event?.type || ''));
    if (match) return DAG_ROLE_LABELS[match[1]];
  }
  return '';
}
export function runTaskInfo(run) {
  const event = triggeringEvent(run);
  const runText = String(run?.error || '').trim() || String(run?.summary || '').trim();
  const summary = runText || String(event.summary || '').trim() || String(run?.rule || '').trim() || '暂无概要';
  const roleLabel = dagRoleLabel(run);
  return {
    roleLabel,
    taskSummary: roleLabel ? `【${roleLabel}】${summary}` : summary,
    taskNumber: String(event.subject || '').trim() || String(run?.id ?? ''),
  };
}
export function sameLocalDay(iso, now) {
  if (!iso) return false;
  const value = new Date(iso);
  return value.getFullYear() === now.getFullYear()
    && value.getMonth() === now.getMonth()
    && value.getDate() === now.getDate();
}

// 归档任务最终用量（口径同 public/archive-view.mjs archiveUsageText）：只信上报值，
// 有费用写费用，只有 Token 写「费用未上报」，完全没有写「用量未上报」，不当 0、不编造。
export function archiveUsageLabel(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return '用量未上报';
  const tokens = Number(usage.tokens) || ((Number(usage.input) || 0) + (Number(usage.output) || 0));
  const hasCost = typeof usage.cost === 'number' && Number.isFinite(usage.cost);
  const officialCost = typeof usage.officialCost === 'number' && Number.isFinite(usage.officialCost) ? usage.officialCost : null;
  const tokenText = tokens > 0 ? `Token ${formatTokens(tokens)}` : null;
  if (usage.noModel && !usage.billing) return '不需要模型';
  if (usage.billing) return [billingLabel(usage), tokenText].filter(Boolean).join(' · ');
  if (hasCost && tokenText) return `费用 $${usage.cost.toFixed(2)}${officialCost !== null ? ` · 官价估算 $${officialCost.toFixed(2)}` : ''} · ${tokenText}`;
  if (hasCost) return `费用 $${usage.cost.toFixed(2)}${officialCost !== null ? ` · 官价估算 $${officialCost.toFixed(2)}` : ''} · Token 未上报`;
  if (officialCost !== null) return `官价估算 $${officialCost.toFixed(2)}${tokenText ? ` · ${tokenText}` : ''}`;
  if (tokenText) return `${tokenText} · 费用未上报`;
  return '用量未上报';
}

// 创建日期（本地日历日）；缺失或无法解析写「创建日期未记录」。
export function archiveCreatedLabel(iso) {
  const value = iso ? new Date(iso) : null;
  if (!value || Number.isNaN(value.getTime())) return '创建日期未记录';
  const pad = n => String(n).padStart(2, '0');
  return `创建于 ${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

// ---------- 模型名统一显示（与 public/format.mjs 同口径，2026-11-30 主人定：两端一致） ----------
const MODEL_BRAND = { claude: 'Claude', sonnet: 'Sonnet', opus: 'Opus', haiku: 'Haiku', glm: 'GLM', deepseek: 'DeepSeek', kimi: 'Kimi', gpt: 'GPT', flash: 'Flash', pro: 'Pro', free: 'Free', coding: 'Coding', for: 'for', lite: 'Lite', mini: 'Mini' };
const MODEL_STATUS = new Set(['未配置', '未上报', '模型待选择', '未识别', '平台默认', '默认', '—', '']);
export function formatModel(id) {
  const raw = String(id ?? '').trim();
  if (MODEL_STATUS.has(raw)) return raw || '未配置';
  const out = [];
  let nums = [];
  const flush = () => { if (nums.length) { out.push(nums.join('.')); nums = []; } };
  for (const part of raw.split(/[-_\s]+/).filter(Boolean)) {
    if (/^\d/.test(part)) { nums.push(part); continue; }
    flush();
    out.push(MODEL_BRAND[part.toLowerCase()] ?? (part[0].toUpperCase() + part.slice(1)));
  }
  flush();
  return out.join(' ');
}
export function modelDisplay({ actual = '', configured = '' } = {}) {
  const real = String(actual ?? '').trim();
  if (real) return `${formatModel(real)}（实采）`;
  return formatModel(configured);
}
