import { billingLabel } from '../mobile/src/core/billing.mjs';

export const formatNumber = value => new Intl.NumberFormat('zh-CN').format(Number(value || 0));
export const formatTime = value => value ? new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : '—';
export const formatDateTime = value => { if (/^\d{4}-\d{2}-\d{2}$/.test(String(value ?? ''))) return String(value); const time = Date.parse(String(value ?? '')); return Number.isFinite(time) ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(time)) : ''; };
export function formatCost(spending = {}) {
  if (spending.billing) return billingLabel(spending, spending.rounds && spending.missingCost === spending.rounds ? null : spending.cost);
  const official = typeof spending.officialCost === 'number' ? ` · 官价估算 $${spending.officialCost.toFixed(2)}` : '';
  if (spending.missingCost === spending.rounds || (!spending.rounds && !spending.cost)) return `未上报${official}`;
  const missing = spending.missingCost ? `（${spending.missingCost} 轮未报）` : '';
  return `$${Number(spending.cost || 0).toFixed(2)}${missing}${official}`;
}
export function formatState(snapshot) {
  const totals = snapshot.totals || {};
  return {
    active: totals.running || 0,
    waiting: (totals.queued || 0) + (totals.retrying || 0),
    unknown: totals.unknown || 0,
    doneToday: totals.doneToday || 0,
    // 第 4 格「待调度处理」：与 App（mobile/src/core/pages.mjs attention）和网页「待调度处理」面板
    // （status-sections.splitRunSections.needsAttention）同源同值——runs 中 unknown/cancelled 计数，
    // 不取 totals.unknown，也不数开放卡片（待用户处理另计，不混进待调度处理；AGENTS §5）。
    attention: (snapshot.runs || []).filter(run => ['unknown', 'cancelled'].includes(run.state)).length,
    tokens: formatNumber(snapshot.spending?.today?.tokens),
    cost: formatCost(snapshot.spending?.today),
  };
}
const LABELS = { claimed: '运行中', queued: '排队中', unknown: '失联待核实', done: '已完成', nothing: '无需处理', cancelled: '已停止', open: '待处理', decided: '已回答', closed: '已结案' };
// 已运行时长：mm:ss，满一小时 h:mm:ss；起点缺失/非法/在未来返回空串（不编造）。
export function formatElapsed(startedAt, nowMs = Date.now()) {
  const start = Date.parse(startedAt || '');
  if (!Number.isFinite(start) || start > nowMs) return '';
  const total = Math.floor((nowMs - start) / 1000);
  const h = Math.floor(total / 3600); const m = Math.floor((total % 3600) / 60); const sec = total % 60;
  const pad = n => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(sec)}` : `${pad(m)}:${pad(sec)}`;
}
export const statusLabel = state => LABELS[state] || state || '未知';
export function scheduleLabel(rule) {
  if (rule.when?.cron) return `定时 · ${rule.when.cron}`;
  if (rule.when?.source) return `${rule.when.source} · ${(rule.when.types || []).join(', ')}`;
  return '手动触发';
}

export function projectName(cwd) {
  const text = String(cwd || '').trim().replace(/[\/]+$/, '');
  if (!text) return '未识别';
  const base = text.split(/[\/]/).filter(Boolean).pop();
  return base || text;
}
export function ruleLineStatus(line) {
  if (line?.paused) {
    const until = line.paused.until ? `，至 ${formatTime(line.paused.until)}` : '';
    return { label: '已暂停', kind: 'warn', detail: `暂停原因 · ${line.paused.reason || '未填写'}${until}` };
  }
  const totals = line?.totals || {};
  if (totals.running > 0) return { label: '运行中', kind: 'good', detail: `进行中 ${totals.running} 轮` };
  if (totals.retrying > 0) return { label: '等待重试', kind: 'warn', detail: `等待重试 ${totals.retrying} 轮` };
  if (totals.queued > 0) return { label: '排队中', kind: '', detail: `排队 ${totals.queued} 轮` };
  const next = line?.next ? `下次运行 · ${formatTime(line.next)}` : '';
  return { label: '待命', kind: '', detail: next };
}

// ---------- 模型名统一显示（2026-11-30 主人定：名称+版本；实采优先，配置兜底并标注） ----------
// 机械格式化，不认识的段原样首字母大写，绝不编造版本号；状态文案（未配置/未上报等）原样透传。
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
// 轮次/节点上下文：实采值（执行证据解析）优先并带（实采）标注；只有配置值时格式化显示——
// 有（实采）标 = 真值，无标 = 配置，一眼区分（真值关系质量与费用归因）。
export function modelDisplay({ actual = '', configured = '' } = {}) {
  const real = String(actual ?? '').trim();
  if (real) return `${formatModel(real)}（实采）`;
  return formatModel(configured);
}
