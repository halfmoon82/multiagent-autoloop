// DAG run 状态机核心：创建/授权快照、状态迁移、advance 回执校验、失败计数、
// 槽位占用/隔离/释放判定、publish PR 关闭校验、run.json 原子持久化。
// 纯逻辑 + 可注入存储目录；不执行进程操作、不调用模型、不访问 Hub。
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { createIncrementalDirCache } from './hub-state-cache.mjs';
import { withStateLock } from './detour.mjs';
import { repoFromRemote } from './pr-review-chain.mjs';
import path from 'node:path';

export const ALLOWED_ACTIONS = Object.freeze([
  'worktree', 'run-tests', 'push-branch', 'create-pr',
  'independent-review', 'rework-p0-p2', 'squash-merge', 'close-superseded-pr',
]);
export const DENIED_ACTIONS = Object.freeze(['deploy', 'release', 'production-write', 'credentials', 'external-communication']);
// 可选高风险动作与 DENIED_ACTIONS 同源；每项用产品语言写明收益与代价（Spec §5.3-5.5）。
export const HIGH_RISK_ACTIONS = DENIED_ACTIONS;
export const HIGH_RISK_ACTION_INFO = Object.freeze({
  deploy: { title: '部署', benefit: '把已合并的改动发布到运行环境，让目标用户尽快用到新版本', cost: '一旦出错会影响线上服务，需要有人值守并备好回滚方案' },
  release: { title: '发布', benefit: '按既定节奏对外发布一个新版本，便于统一管理变更', cost: '发布窗口内需盯盘，版本兼容问题会影响所有使用者' },
  'production-write': { title: '生产数据写入', benefit: '直接修正或迁移线上数据，省去人工逐条操作', cost: '误写会污染真实数据且大多不可逆，必须可验证、可回滚' },
  credentials: { title: '凭据', benefit: '让流程在受控范围内自动获取所需访问权限', cost: '凭据泄露或扩散会带来安全与合规风险，需最小权限并定期轮换' },
  'external-communication': { title: '对外通信', benefit: '自动向客户或合作方同步结果，减少人工传达', cost: '误发会造成误导或隐私外泄，发出前往往需要人工确认措辞' },
});
// 授权记录 schema：1 为历史格式（digest 必须逐字保留），2 为轻量执行授权记录。
export const GRANT_SCHEMA = 2;
export const ROOT_NODE = '__root__';
export const MAX_SLOTS = 5;
export const MAX_ATTEMPTS = 3;
export const MAX_RECEIPT_REPAIRS = 2;
export const MAX_GENERATION = 12; // 2026-12-16 主人授权（卡片 439 选 A）：10 代在「每次机械变基都要重审」的链上不够用，主流程仍走独立审阅
export const QUARANTINE_AFTER_MS = 15 * 60 * 1000;
export const SLOT_RELEASE_MIN_OFFLINE_MS = 24 * 3600 * 1000;

export const TERMINAL_STATUSES = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);
export const isTerminal = status => TERMINAL_STATUSES.has(status);

// 主链 queued → claimed → done/cancelled；异常路径 unknown/abandoned。blocked_unknown 仅存量 run：
// 回执韧性改造（2026-11-22）后 advance 不再产生该终态，保留状态用于旧 run 的复活/归档口径。
const LEGAL_TRANSITIONS = {
  queued: ['claimed', 'cancelled', 'unknown', 'blocked_unknown'],
  claimed: ['done', 'cancelled', 'unknown', 'blocked_unknown'],
  unknown: ['abandoned', 'blocked_unknown'],
};

export function transition(run, to) {
  if (!run || typeof run.status !== 'string') throw new Error('非法状态迁移：run 缺少当前状态');
  if (!(LEGAL_TRANSITIONS[run.status] || []).includes(to)) {
    throw new Error(`非法状态迁移：${run.status} → ${to}（迁移非法即报错，不静默纠正）`);
  }
  return { ...run, status: to, updatedAt: new Date().toISOString() };
}

const canonical = value => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
};
const sha256 = value => createHash('sha256').update(value).digest('hex');

// 快照摘要覆盖 planDigest、授权动作、目标仓库与合并策略；动作顺序归一保证稳定。
// schema 1 走历史公式，逐字兼容已创建的旧 run（如 dagrun-mwklgr10-e4c17e57）；
// schema 2 追加标准动作/可选高风险动作/修订号，digest 覆盖全部授权字段，动作顺序归一。
export function snapshotDigest(snapshot) {
  const { project, repo, remoteUrl, mergeStrategy, planDigest, allowedActions } = snapshot || {};
  if (snapshot && snapshot.schema === GRANT_SCHEMA) {
    const { standardActions = [], optionalGrants = [], revision = 1 } = snapshot;
    const value = {
      schema: GRANT_SCHEMA, project: project ?? null, repo: repo ?? null, mergeStrategy: mergeStrategy ?? null,
      planDigest: planDigest ?? null, standardActions, optionalGrants, allowedActions: allowedActions ?? [], revision,
    };
    if (remoteUrl !== undefined) value.remoteUrl = remoteUrl ?? null;
    return sha256(canonical(value));
  }
  const value = { project: project ?? null, repo: repo ?? null, mergeStrategy: mergeStrategy ?? null, planDigest: planDigest ?? null, allowedActions: allowedActions ?? [] };
  if (remoteUrl !== undefined) value.remoteUrl = remoteUrl ?? null;
  return sha256(canonical(value));
}

// 轻量执行授权记录（schema 2）：标准动作自动继承，高风险动作默认关闭，
// 仅当「计划声明 + 本轮明确勾选」才写入 optionalGrants。每项带产品语言的收益/代价。
export function buildGrantRecord({ project, repo, remoteUrl, mergeStrategy, planDigest, confirmedActionIds, selectedOptionalActions = [], planOptionalActions = [], revision = 1 }) {
  const standardActions = [...new Set(confirmedActionIds)].sort();
  for (const action of standardActions) {
    if (typeof action !== 'string' || !text(action)) throw new DagRunError('BAD_INPUT', '标准授权动作必须是字符串');
    if (HIGH_RISK_ACTIONS.includes(action)) throw new DagRunError('ACTION_DENIED', `标准动作 "${action}" 不能混入高风险动作`);
    if (!ALLOWED_ACTIONS.includes(action)) throw new DagRunError('ACTION_NOT_ALLOWED', `授权动作 "${action}" 不在白名单，整体拒绝`);
  }
  for (const action of selectedOptionalActions) {
    if (!HIGH_RISK_ACTIONS.includes(action)) throw new DagRunError('ACTION_NOT_ALLOWED', `可选动作 "${action}" 不在高风险目录，整体拒绝`);
    if (!planOptionalActions.includes(action)) throw new DagRunError('ACTION_NOT_IN_PLAN', `可选高风险动作 "${action}" 未被计划声明，整体拒绝`);
  }
  const optionalGrants = [...new Set(selectedOptionalActions)].sort();
  const allowedActions = [...new Set([...standardActions, ...optionalGrants])].sort();
  const record = {
    schema: GRANT_SCHEMA, project: text(project), repo: repo == null ? null : text(repo), mergeStrategy: text(mergeStrategy) || 'squash',
    planDigest: text(planDigest), standardActions, optionalGrants, allowedActions, revision, createdAt: new Date().toISOString(),
  };
  if (remoteUrl != null) record.remoteUrl = text(remoteUrl);
  return { ...record, digest: snapshotDigest(record) };
}

// 旧版构造器保留给历史调用；新 run 一律走 buildGrantRecord。
export function buildAuthorizationSnapshot({ project, repo, mergeStrategy, planDigest, confirmedActionIds }) {
  const allowedActions = [...new Set(confirmedActionIds)].sort();
  const snapshot = {
    schema: 1, project: text(project), repo: repo == null ? null : text(repo), mergeStrategy: text(mergeStrategy) || 'squash',
    planDigest: text(planDigest), allowedActions, createdAt: new Date().toISOString(),
  };
  return { ...snapshot, digest: snapshotDigest(snapshot) };
}

// 执行层动作裁定：digest 不一致 fail closed；高风险动作须显式选中才放行。
export function canExecuteAction(snapshot, action) {
  if (!snapshotIntact(snapshot)) return { ok: false, reason: 'GRANT_INCONSISTENT' };
  const info = HIGH_RISK_ACTION_INFO[action];
  if (HIGH_RISK_ACTIONS.includes(action)) {
    const selected = (snapshot.optionalGrants || []).includes(action);
    return selected
      ? { ok: true, reason: 'SELECTED', title: info?.title, benefit: info?.benefit, cost: info?.cost }
      : { ok: false, reason: 'HIGH_RISK_NOT_SELECTED', title: info?.title };
  }
  if (!ALLOWED_ACTIONS.includes(action)) return { ok: false, reason: 'UNKNOWN_ACTION' };
  return (snapshot.allowedActions || []).includes(action)
    ? { ok: true, reason: 'STANDARD' }
    : { ok: false, reason: 'ACTION_NOT_GRANTED' };
}

// 摘要不一致的诊断：给出可诊断原因与修复入口；schema2 且字段结构完整才允许重建。
export function grantDiagnostic(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    return { intact: false, repairable: false, reason: 'MISSING', message: '授权记录缺失，无法校验，fail closed' };
  }
  if (snapshotIntact(snapshot)) return { intact: true, repairable: false, reason: 'OK' };
  const structured = snapshot.schema === GRANT_SCHEMA
    && Array.isArray(snapshot.standardActions) && Array.isArray(snapshot.optionalGrants) && Array.isArray(snapshot.allowedActions)
    && typeof snapshot.digest === 'string';
  if (structured) return { intact: false, repairable: true, reason: 'DIGEST_MISMATCH', message: '授权记录摘要不一致（字段结构完整），暂停相关写入；可通过 rebuildGrant 重建摘要，不永久砖化 DAG' };
  return { intact: false, repairable: false, reason: 'UNSTRUCTURED', message: '授权记录摘要不一致且字段结构损坏，无法安全重建，fail closed' };
}

// 授权修订：实际计划或动作范围扩大才形成新修订；未变化则沿用原记录（attempt 继承不重新授权）。
export function reconcileGrant(prevGrant, { confirmedActionIds, selectedOptionalActions = [], planOptionalActions = [] } = {}) {
  const standard = confirmedActionIds || (prevGrant?.standardActions ?? prevGrant?.allowedActions ?? []);
  const optional = [...new Set(selectedOptionalActions)].sort();
  const sameStandard = JSON.stringify([...new Set(standard)].sort()) === JSON.stringify(prevGrant?.standardActions ?? []);
  const sameOptional = JSON.stringify(optional) === JSON.stringify(prevGrant?.optionalGrants ?? []);
  if (sameStandard && sameOptional) return { changed: false, grant: prevGrant };
  const grant = buildGrantRecord({
    project: prevGrant?.project, repo: prevGrant?.repo, mergeStrategy: prevGrant?.mergeStrategy, planDigest: prevGrant?.planDigest,
    confirmedActionIds: standard, selectedOptionalActions: optional, planOptionalActions, revision: (prevGrant?.revision ?? 1) + 1,
  });
  return { changed: true, grant, reason: 'SCOPE_EXPANDED' };
}

const DONE_OUTCOMES = new Set(['done', 'accepted', 'merged']);
const FAIL_OUTCOMES = new Set(['rework', 'failed']);
// 等待类 outcome（#455，仅 dev 回执开放）：worker 如实报告「窗口未满/依赖未到期」时的合法回执。
// 落 done/waiting 但不计失败；控制器把节点转 waiting 并记 dueAt，到期自动复活。
// 历史写法 DEV-BLOCKED / blocked 映射到同一语义（主人 2026-12-01 事故：如实报窗口未满被记失败满次 gate）。
const WAIT_OUTCOMES = new Set(['waiting']);
// 平台/口语 outcome 别名 → 契约词（2026-11-22 tab-swipe 事故：审阅自造 changes-requested/changes_requested 被判
// malformed-outcome → blocked_unknown 终态，节点永久卡死且无人被通知）。身份与轮次校验（advanceId/runId/nodeId/role/
// generation/attempt 逐字一致）不变、仍 fail-closed；这里只放宽「用词」，且放宽后仍不识别的 outcome 按一次失败尝试
// 收敛（落 done/failed 走既有重派/换打法阶梯），不再产生终态阻塞。
const OUTCOME_ALIASES = new Map(Object.entries({
  'changes-requested': 'rework', 'request-changes': 'rework', 'rejected': 'rework', 'reject': 'rework',
  'revise': 'rework', 'needs-revision': 'rework', 'needs-changes': 'rework', 'request-changes-required': 'rework',
  'approved': 'accepted', 'approve': 'accepted', 'accept': 'accepted', 'passed': 'accepted', 'pass': 'accepted', 'lgtm': 'accepted',
  'failure': 'failed', 'error': 'failed', 'incomplete': 'failed', 'unable': 'failed',
  'blocked': 'waiting', 'dev-blocked': 'waiting',
}));
const canonicalOutcome = value => String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
const RECEIPT_STRING_FIELDS = ['advanceId', 'runId', 'nodeId', 'role'];

export const RECEIPT_DIAG_CATEGORIES = Object.freeze([
  'no-receipt',
  'malformed-receipt',
  'advance-id-mismatch',
  'id-mismatch',
  'attempt-mismatch',
  'terminal-run',
  'unknown',
]);

export function redactDiagText(value, maxChars = 200, { multiline = false } = {}) {
  try {
    if (typeof value !== 'string' || !value) return '';
    const cap = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 200;
    const window = value.slice(0, Math.max(4096, cap * 16));
    return window
      .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']*/gi, '[URL redacted]')
      .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-|sk-)[A-Za-z0-9_-]+|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '***')
      .replace(/\b(?:authorization|proxy-authorization)\s*[=:][^\r\n]*/gi, 'Authorization: ***')
      .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer ***')
      .replace(/(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]*(?:=| +))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
      .replace(/(\b[A-Za-z0-9_]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_]*["']?[ \t]*[=:][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
      .replace(multiline ? /\r\n?/g : /[\r\n\t]+/g, multiline ? '\n' : ' ')
      .trim()
      .slice(0, cap);
  } catch {
    return '';
  }
}

const DIAG_PRIORITY = {
  'advance-id-mismatch': 3,
  'attempt-mismatch': 3,
  'id-mismatch': 3,
  'terminal-run': 2,
  'malformed-receipt': 1,
  unknown: 0,
};

export function buildReceiptDiag({
  run = null,
  hubRunId = null,
  hubRun = null,
  hubState = null,
  receipts = null,
  hubResult = null,
  evaluations = null,
  at = Date.now(),
} = {}) {
  const ts = Number.isFinite(at) ? at : Date.now();
  try {
    const resolvedHubRunId = hubRunId ?? run?.hub?.hubRunId ?? null;
    const resolvedHubRun = Number.isInteger(hubRun)
      ? hubRun
      : Number.isInteger(hubResult?.hubRun)
        ? hubResult.hubRun
        : (run?.hub?.hubRun ?? null);
    const resolvedHubState = redactDiagText(String(hubState ?? hubResult?.status ?? 'unknown'), 40) || 'unknown';
    const list = Array.isArray(receipts)
      ? receipts
      : hubResult && hubResult.receipts !== undefined
        ? (Array.isArray(hubResult.receipts) ? hubResult.receipts : null)
        : [];
    if (list === null) {
      return {
        at: ts, hubRunId: resolvedHubRunId, hubRun: resolvedHubRun, hubState: resolvedHubState,
        receiptCount: 0, category: 'unknown', reason: 'invalid-receipts-payload', sample: '',
      };
    }
    const receiptCount = list.length;
    if (receiptCount === 0) {
      return {
        at: ts, hubRunId: resolvedHubRunId, hubRun: resolvedHubRun, hubState: resolvedHubState,
        receiptCount: 0, category: 'no-receipt', reason: 'no-receipt', sample: '',
      };
    }
    const items = Array.isArray(evaluations) && evaluations.length
      ? evaluations
      : list.map(receipt => ({
          receipt,
          decision: run ? evaluateAdvance(run, receipt) : { verdict: 'invalid', reason: 'unknown' },
        }));
    let chosen = null;
    for (const entry of items) {
      const receipt = entry?.receipt;
      const reasonRaw = String(entry?.decision?.reason || (entry?.error ? 'advance-error' : 'unknown'));
      let category = 'unknown';
      if (reasonRaw === 'malformed-receipt' || reasonRaw === 'receipt-type' || reasonRaw.startsWith('receipt-field:')) {
        category = 'malformed-receipt';
      } else if (reasonRaw === 'id-mismatch') {
        category = 'id-mismatch';
      } else if (
        reasonRaw === 'attempt-mismatch'
        || (
          reasonRaw === 'advance-id-mismatch'
          && run
          && Number.isInteger(receipt?.generation)
          && Number.isInteger(receipt?.attempt)
          && (receipt.generation !== run.generation || receipt.attempt !== run.attempt)
        )
      ) {
        category = 'attempt-mismatch';
      } else if (reasonRaw === 'advance-id-mismatch') {
        category = 'advance-id-mismatch';
      } else if (reasonRaw === 'terminal-run' || reasonRaw === 'no-expected-advance' || reasonRaw === 'superseded-run') {
        category = 'terminal-run';
      }
      let sampleRaw = '';
      if (receipt && typeof receipt.sample === 'string') sampleRaw = receipt.sample;
      else if (typeof receipt === 'string') sampleRaw = receipt;
      else if (receipt && typeof receipt === 'object' && !receipt.malformed) sampleRaw = JSON.stringify(receipt);
      const rank = DIAG_PRIORITY[category] ?? 0;
      if (!chosen || rank >= chosen.rank) {
        chosen = { category, reason: reasonRaw, sample: sampleRaw, rank };
      }
    }
    return {
      at: ts,
      hubRunId: resolvedHubRunId,
      hubRun: resolvedHubRun,
      hubState: resolvedHubState,
      receiptCount,
      category: chosen ? chosen.category : 'unknown',
      reason: redactDiagText(chosen ? chosen.reason : 'unknown', 200),
      sample: redactDiagText(chosen ? chosen.sample : '', 200),
    };
  } catch {
    return {
      at: ts,
      hubRunId: run?.hub?.hubRunId ?? null,
      hubRun: run?.hub?.hubRun ?? null,
      hubState: 'unknown',
      receiptCount: 0,
      category: 'unknown',
      reason: 'diag-exception',
      sample: '',
    };
  }
}

function detailMalformed(detail) {
  if (detail === undefined || detail === null) return false;
  if (typeof detail !== 'object' || Array.isArray(detail)) return true;
  return Object.values(detail).some(value => {
    if (value === null) return false;
    const type = typeof value;
    return !(type === 'string' || type === 'number' || type === 'boolean' || Array.isArray(value));
  });
}

// Persisted rootRunId wins; historical retries can recover their identity through supersedes.
export function rootIdentity(run, runs = []) {
  if (!run) return null;
  const seen = new Set();
  let current = run;
  while (current && !seen.has(current.runId)) {
    seen.add(current.runId);
    if (current.rootRunId) return current.rootRunId;
    if (!current.supersedes) {
      if (current.nodeId === ROOT_NODE) return current.runId;
      break;
    }
    const previous = runs.find(item => item.runId === current.supersedes
      && item.project === run.project && item.planId === run.planId);
    if (!previous) return null;
    if (seen.has(previous.runId)) return null;
    current = previous;
  }
  // Legacy children have no root ID: retain compatibility only when attribution
  // is unambiguous. Same-plan reruns must never inherit unknown legacy children.
  const roots = runs.filter(item => item.nodeId === ROOT_NODE && !item.supersedes && item.project === run.project && item.planId === run.planId);
  return roots.length === 1 ? (roots[0].rootRunId || roots[0].runId) : null;
}

export function belongsToRoot(run, root, runs = []) {
  if (!run || !root || run.project !== root.project || run.planId !== root.planId) return false;
  const id = rootIdentity(root, runs);
  return Boolean(id && rootIdentity(run, runs) === id);
}

export function currentRootOf(run, runs = []) {
  const identity = rootIdentity(run, runs);
  if (!identity) return null;
  return runs.filter(item => item.nodeId === ROOT_NODE && item.project === run.project && item.planId === run.planId && rootIdentity(item, runs) === identity)
    .reduce((latest, item) => !latest || item.generation > latest.generation || (item.generation === latest.generation && item.attempt > latest.attempt) ? item : latest, null);
}

// 统计同一执行实例同代已触发的纯回执格式补修次数（#1655）。
export function receiptRepairCount(runs, run) {
  const identity = rootIdentity(run, runs);
  const ambiguous = !identity && (runs || []).some(other => other.nodeId === ROOT_NODE && other.project === run.project && other.planId === run.planId);
  return (runs || []).filter(other => other.project === run.project && other.planId === run.planId
    && !ambiguous && rootIdentity(other, runs) === identity
    && other.nodeId === run.nodeId && other.role === run.role && other.generation === run.generation
    && other.cancelReason === 'receipt-repair').length;
}

// waiting（#455）与有界纯回执补修 receipt-repair（#1655，最多扣除 MAX_RECEIPT_REPAIRS 次）不烧正式重试预算，
// 且只扣除本执行实例同代班次。
export function effectiveAttempt(runs, run) {
  const identity = rootIdentity(run, runs);
  const ambiguous = !identity && (runs || []).some(other => other.nodeId === ROOT_NODE && other.project === run.project && other.planId === run.planId);
  const sameInstance = other => other.project === run.project && other.planId === run.planId
    && !ambiguous && rootIdentity(other, runs) === identity
    && other.nodeId === run.nodeId && other.role === run.role && other.generation === run.generation;
  const waiting = (runs || []).filter(other => sameInstance(other) && other.outcome === 'waiting').length;
  const receiptRepairs = Math.min(
    (runs || []).filter(other => sameInstance(other) && other.cancelReason === 'receipt-repair').length,
    MAX_RECEIPT_REPAIRS,
  );
  return Math.max(1, run.attempt - waiting - receiptRepairs);
}

// advance 回执判定（纯函数）：逐字校验 advanceId、runId/nodeId/role、generation/attempt 与 detail 形态。
export function evaluateAdvance(run, receipt) {
  // 非结构化回执（malformed）不是恶意伪造：worker 把回执写成纯文本/空 detail 时，
  // 按 stale 处理不计失败，避免同一次审阅被格式问题误计（2026-11-19 device-binding 事故）。
  if (receipt && receipt.malformed === true) {
    return { verdict: 'stale', reason: 'malformed-receipt', failureCounted: false };
  }
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) {
    return { verdict: 'invalid', reason: 'receipt-type', failureCounted: true };
  }
  for (const field of RECEIPT_STRING_FIELDS) {
    if (typeof receipt[field] !== 'string' || !receipt[field].trim()) {
      return { verdict: 'invalid', reason: `receipt-field:${field}`, failureCounted: true };
    }
  }
  if (!Number.isInteger(receipt.generation) || !Number.isInteger(receipt.attempt)) {
    return { verdict: 'invalid', reason: 'receipt-field:generation/attempt', failureCounted: true };
  }
  if (isTerminal(run.status)) {
    // done 后没有合法 advance 通道：任何回执按一次失败尝试计数；其余终态（cancelled/abandoned/
    // blocked_unknown）的晚到回执作废但不再计数——失败已在进入终态时计过。
    return run.status === 'done'
      ? { verdict: 'invalid', reason: 'no-expected-advance', failureCounted: true }
      : { verdict: 'stale', reason: 'terminal-run', failureCounted: false };
  }
  if (receipt.runId !== run.runId || receipt.nodeId !== run.nodeId || receipt.role !== run.role) {
    return { verdict: 'invalid', reason: 'id-mismatch', failureCounted: true };
  }
  // 回执必须逐字一致；期望 id 缺失（未派发/已消费）或伪造一律无效并计失败。
  if (!run.expectedAdvanceId || receipt.advanceId !== run.expectedAdvanceId) {
    return { verdict: 'invalid', reason: 'advance-id-mismatch', failureCounted: true };
  }
  // 换打法后旧 run 晚到回执因 attempt/generation 不符作废，不重复计数。
  if (receipt.generation !== run.generation || receipt.attempt !== run.attempt) {
    return { verdict: 'stale', reason: 'attempt-mismatch', failureCounted: false };
  }
  // outcome 归一：先按契约集合判，再查别名表；record 给出落盘用的 outcome/detail（归一/净化后）。
  const canonical = canonicalOutcome(receipt.outcome);
  let normalized = DONE_OUTCOMES.has(canonical) ? canonical
    : FAIL_OUTCOMES.has(canonical) ? canonical
      : WAIT_OUTCOMES.has(canonical) ? canonical
        : OUTCOME_ALIASES.get(canonical);
  // waiting 只对 dev 回执开放：review 契约只有 accepted/rework，审阅写 waiting 按无法识别处理（既有收敛口径）。
  if (normalized && WAIT_OUTCOMES.has(normalized) && run.role !== 'dev') normalized = undefined;
  if (!normalized) {
    // 已认证回执（身份/轮次逐字一致）但 outcome 无法识别：按一次失败尝试收敛，run 落 done/failed，
    // 由调度方既有阶梯重派/换打法。worker 用词错误是协作方缺陷，不是攻击（认证层已防伪造），不该永久卡死节点。
    return { verdict: 'apply', reason: 'malformed-outcome', failureCounted: true, nextStatus: 'done',
      record: { outcome: 'failed', detail: { malformedOutcome: String(receipt.outcome).slice(0, 120) } } };
  }
  if (detailMalformed(receipt.detail)) {
    // detail 含不可持久化值：outcome 结论（通过/返工是昂贵结论）照常生效，只丢弃坏字段并留痕，
    // 避免整个审阅轮次因附属字段格式作废。
    const sanitized = (receipt.detail && typeof receipt.detail === 'object' && !Array.isArray(receipt.detail))
      ? Object.fromEntries(Object.entries(receipt.detail).filter(([, value]) => value === null
        || ['string', 'number', 'boolean'].includes(typeof value) || Array.isArray(value)))
      : {};
    return { verdict: 'apply', reason: 'malformed-detail', failureCounted: FAIL_OUTCOMES.has(normalized), nextStatus: 'done',
      record: { outcome: normalized, detail: { ...sanitized, malformedDetail: true } } };
  }
  // 用词与契约完全一致时不带 record，保持判定结果形状稳定；归一/净化路径才带落盘形态。
  if (normalized !== receipt.outcome) {
    return { verdict: 'apply', failureCounted: FAIL_OUTCOMES.has(normalized), nextStatus: 'done',
      record: { outcome: normalized, detail: receipt.detail } };
  }
  return { verdict: 'apply', failureCounted: FAIL_OUTCOMES.has(normalized), nextStatus: 'done' };
}

// slot-release 判定（纯函数，fail closed）：只有 unknown，或 claimed 且 worker 离线，
// 持续超 24 小时且带进程组核实依据才允许；证据缺失一律拒绝。
export function evaluateSlotRelease(run, evidence = {}) {
  if (!evidence || typeof evidence !== 'object') return { allowed: false, reason: 'missing-evidence' };
  const now = Number.isFinite(evidence.now) ? evidence.now : Date.now();
  if (run.status === 'queued') return { allowed: false, reason: 'run-active' };
  if (run.status === 'claimed' && evidence.workerOnline !== false) return { allowed: false, reason: 'worker-online' };
  if (run.status !== 'unknown' && !(run.status === 'claimed' && evidence.workerOnline === false)) {
    return { allowed: false, reason: 'not-releaseable' };
  }
  const offlineSince = run.status === 'unknown' ? (run.unknownSince ?? evidence.offlineSince) : evidence.offlineSince;
  if (!Number.isFinite(offlineSince)) return { allowed: false, reason: 'missing-evidence' };
  if (now - offlineSince < SLOT_RELEASE_MIN_OFFLINE_MS) return { allowed: false, reason: 'within-24h-grace' };
  if (evidence.processGroupVerified !== true) return { allowed: false, reason: 'missing-verification' };
  return { allowed: true };
}

// publish 只能关闭 run.json 中登记且属于同一 runId/nodeId 的 PR（纯判定）。
// 快照 digest 不一致（被篡改）一律拒绝，fail closed。
export function snapshotIntact(snapshot) {
  return Boolean(snapshot) && typeof snapshot.digest === 'string' && snapshot.digest === snapshotDigest(snapshot);
}

export function canClosePr(run, nodeId, prUrl) {
  if (!snapshotIntact(run.authorizationSnapshot)) return { ok: false, reason: 'snapshot-digest-mismatch' };
  const pr = (run.prs || []).find(entry => entry.prUrl === prUrl);
  if (!pr || pr.nodeId !== nodeId) return { ok: false, reason: 'pr-not-registered' };
  if ((run.authorizationSnapshot?.allowedActions || []).includes('close-superseded-pr')) return { ok: true, pr };
  return { ok: false, reason: 'pr-action-not-authorized' };
}

const text = value => String(value ?? '').trim();
const iso = () => new Date().toISOString();
const newRunId = () => `dagrun-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;

export const PATCH_STATES = Object.freeze(['open', 'reviewed', 'merged', 'closed', 'superseded']);
const isIntegrationNode = node => Boolean(node && (node.id === 'integration-review' || node.integration_review));

export function resolveOriginalDeveloper(runs, root, targetNodeId) {
  const id = text(targetNodeId);
  if (!root || !id) return null;
  const devRun = (Array.isArray(runs) ? runs : [])
    .filter(r => belongsToRoot(r, root, runs) && r.nodeId === id && r.role === 'dev')
    .sort((a, b) => (a.generation - b.generation) || (a.attempt - b.attempt))
    .at(-1);
  const saved = root.publish?.nodes?.[id] || {};
  return text(
    devRun?.hub?.dispatchTarget?.agent
      || devRun?.hub?.dispatchRoute?.target?.agent
      || devRun?.agent
      || saved.agent
      || devRun?.hub?.dispatchTarget?.platform
      || devRun?.platform
      || saved.platform
      || (devRun ? `dev:${devRun.runId}` : ''),
  ) || null;
}

export function normalizeReworkPatch(root, runs, input = {}) {
  if (!root || root.nodeId !== ROOT_NODE) throw new DagRunError('NOT_ROOT', `${root?.runId || '未知'} 不是 DAG 根 run`);
  if (isTerminal(root.status) || root.publish?.cancelRequested) {
    throw new DagRunError('DAG_TERMINAL', `DAG ${root.runId} 已取消/终结，不得登记返工补丁`);
  }
  const irSpec = (root.nodes || []).find(n => n.id !== ROOT_NODE && (input.reviewNodeId ? n.id === input.reviewNodeId : isIntegrationNode(n)));
  if (!irSpec) throw new DagRunError('NO_INTEGRATION_REVIEW', `DAG ${root.runId} 不含整合审阅节点`);
  const irSaved = root.publish?.nodes?.[irSpec.id];
  if (irSaved?.state !== 'waiting' || !irSaved?.waiting?.patchWait) {
    throw new DagRunError('NOT_WAITING_FOR_PATCH', `整合审阅节点 ${irSpec.id} 当前未处于补丁等待状态（当前 ${irSaved?.state || 'pending'}）`);
  }
  if (root.prs?.some(pr => pr.kind === 'rework-patch' && pr.waitRunId === irSaved.waiting.runId)) {
    throw new DagRunError('PATCH_WAIT_COMPLETE', '这一轮补丁已全部核验并提交复审');
  }
  const targetNodeId = text(input.targetNodeId ?? input.nodeId);
  const targetSpec = (root.nodes || []).find(n => n.id !== ROOT_NODE && n.id === targetNodeId && !isIntegrationNode(n));
  if (!targetNodeId || !targetSpec) {
    throw new DagRunError('BAD_TARGET_NODE', `返工补丁必须关联本 DAG 已定义的上游业务节点：${targetNodeId || '空'}`);
  }
  const targetSaved = root.publish?.nodes?.[targetNodeId];
  if (targetSaved?.state !== 'accepted') {
    throw new DagRunError('TARGET_NOT_ACCEPTED', `目标业务节点 ${targetNodeId} 当前状态为 ${targetSaved?.state || 'pending'}，仅已 accepted 业务节点走跨 PR 补丁登记`);
  }
  const link = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9._-]+)\/pull\/(\d+)\/?$/i.exec(text(input.prUrl));
  const prNumber = Number(input.prNumber ?? input.pr ?? link?.[2]);
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new DagRunError('BAD_PATCH_PR', '缺少有效的修复 PR 编号 prNumber');
  }
  const repo = repoFromRemote(root.remoteUrl) || text(input.repo) || link?.[1];
  if (!repo || (input.repo && text(input.repo).toLowerCase() !== repo.toLowerCase()) ||
      (input.prUrl && (link?.[1].toLowerCase() !== repo.toLowerCase() || Number(link[2]) !== prNumber))) {
    throw new DagRunError('BAD_PATCH_PR', '修复 PR 链接、项目仓库与编号必须一致');
  }
  const prUrl = `https://github.com/${repo}/pull/${prNumber}`;

  const existing = (root.publish?.reworkPatches?.[irSpec.id] || [])
    .find(p => p?.waitRunId === irSaved.waiting.runId && Number(p.prNumber) === prNumber) || null;
  const discovered = resolveOriginalDeveloper(runs, root, targetNodeId);
  const originalDeveloper = text(input.originalDeveloper) || existing?.originalDeveloper || discovered || `${targetNodeId}-dev`;
  const assignedDeveloper = text(input.assignedDeveloper) || existing?.assignedDeveloper || originalDeveloper;
  const reassignedReason = input.reassignedReason !== undefined
    ? (text(input.reassignedReason) || null)
    : (existing?.reassignedReason ?? null);
  if (assignedDeveloper !== originalDeveloper && !reassignedReason) {
    throw new DagRunError('REASSIGN_REASON_REQUIRED', `修复 PR #${prNumber} 改派给 ${assignedDeveloper}（原开发者 ${originalDeveloper}）时必须填写 reassignedReason`);
  }
  const worktree = text(input.worktree) || existing?.worktree || `.worktrees/rework-${root.runId}-${targetNodeId}`;
  if (!path.resolve(root.project, worktree).startsWith(path.resolve(root.project, '.worktrees') + path.sep)) {
    throw new DagRunError('SHARED_CHECKOUT_FORBIDDEN', `返工补丁必须在隔离 .worktrees/ 工作区执行，禁止使用主工作区：${worktree}`);
  }
  const state = text(input.state) || existing?.state || 'open';
  if (!PATCH_STATES.includes(state)) throw new DagRunError('BAD_PATCH_STATE', `不支持的补丁状态：${state}`);
  const reviewedHeadSha = input.reviewedHeadSha !== undefined ? (text(input.reviewedHeadSha) || null) : (existing?.reviewedHeadSha ?? null);
  const headSha = input.headSha !== undefined
    ? (text(input.headSha) || null)
    : (input.reviewedHeadSha !== undefined ? reviewedHeadSha : (existing?.headSha ?? reviewedHeadSha ?? null));
  const mergeCommit = input.mergeCommit !== undefined ? (text(input.mergeCommit) || null) : (existing?.mergeCommit ?? null);
  const sessionId = text(input.sessionId ?? input.session) || existing?.sessionId || null;
  const nowIso = iso();
  return {
    irNodeId: irSpec.id,
    patch: {
      targetNodeId,
      prNumber,
      prUrl,
      ...(repo ? { repo } : {}),
      originalDeveloper,
      assignedDeveloper,
      reassignedReason,
      worktree,
      headSha,
      reviewedHeadSha,
      mergeCommit,
      state,
      ...(sessionId ? { sessionId } : {}),
      waitRunId: irSaved.waiting.runId,
      registeredAt: existing?.registeredAt || nowIso,
      updatedAt: nowIso,
    },
  };
}

export class DagRunError extends Error {
  constructor(code, message) { super(message); this.name = 'DagRunError'; this.code = code; }
}

export function createRunStore({ directory } = {}) {
  if (!directory || typeof directory !== 'string') throw new DagRunError('BAD_STORE', 'createRunStore 需要注入存储目录');
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
  const runFile = runId => path.join(directory, `${runId}.json`);
  let tmpCounter = 0;
  // 每 run 互斥锁（仅进程内）：locked 是本进程内存 Set，只能防同一进程内的重入/并发推进，
  // 防不了跨进程竞态。跨进程一致性靠 saveRun 的原子写（tmp + rename）与 advance 的
  // expectedAdvanceId 乐观校验（回执必须逐字匹配，过期/重复回执作废）；未引入文件锁。
  const locked = new Set();
  const withRunLock = (runId, fn) => {
    if (locked.has(runId)) throw new DagRunError('RUN_LOCKED', `run ${runId} 正被另一控制器推进，请稍后重试`);
    locked.add(runId);
    try { return fn(); } finally { locked.delete(runId); }
  };
  // 调度 CLI 与控制器都可能更新同一根 run；读、比对和原子替换共用磁盘锁。
  const withPublishLock = (runId, fn) => withRunLock(runId, () => withStateLock({ root: directory }, fn));

  const unreadable = error => new DagRunError('CORRUPT_STATE', `run 状态文件损坏（blocked_unknown 语义）：${error.message}`);
  const parseRun = contents => {
    let raw;
    try { raw = JSON.parse(contents); }
    catch (error) { throw unreadable(error); }
    if (!raw || typeof raw !== 'object' || !text(raw.runId)) throw new DagRunError('CORRUPT_STATE', 'run 状态文件损坏：缺少 runId');
    if (!snapshotIntact(raw.authorizationSnapshot)) {
      const diag = grantDiagnostic(raw.authorizationSnapshot);
      throw new DagRunError('CORRUPT_STATE', `run ${raw.runId} 授权快照 digest 校验失败（${diag.reason}）：${diag.message}`);
    }
    return raw;
  };
  const loadFile = file => {
    let contents;
    try { contents = readFileSync(file, 'utf8'); }
    catch (error) { throw unreadable(error); }
    return parseRun(contents);
  };
  const getRun = runId => loadFile(runFile(text(runId)));
  const isRunFile = name => name.endsWith('.json') && !name.startsWith('.');
  const history = createIncrementalDirCache({
    directory, isEntryFile: isRunFile, parseFile: parseRun, onReadError: unreadable, batchSize: 16,
  });
  const saveRun = run => {
    const target = runFile(run.runId);
    const tmp = path.join(directory, `.${run.runId}.json.tmp-${process.pid}-${tmpCounter++}`);
    writeFileSync(tmp, JSON.stringify({ ...run, updatedAt: iso() }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, target);
    history.invalidate(path.basename(target));
    return getRun(run.runId);
  };
  const listRuns = () => {
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter(isRunFile)
      // 与 getRun 一致 fail closed：损坏文件直接抛 CORRUPT_STATE，不得让损坏 run 从槽位占用/查重中消失。
      .map(name => loadFile(path.join(directory, name)));
  };
  async function readRuns() {
    return structuredClone((await history.read()).values);
  }
  const nodeKey = run => `${run.project}${run.planId}${run.nodeId}:${run.role}`;
  const currentRunFor = (project, planId, nodeId, role, rootRunId = null) => {
    const all = listRuns();
    const candidates = all.filter(run => run.project === project && run.planId === planId && run.nodeId === nodeId && run.role === role
      && rootIdentity(run, all) === rootRunId);
    if (!candidates.length) return null;
    return candidates.reduce((best, run) => (run.generation > best.generation || (run.generation === best.generation && run.attempt > best.attempt)) ? run : best);
  };

  const validateCreateInput = input => {
    if (!input || typeof input !== 'object') throw new DagRunError('BAD_INPUT', '创建 run 需要输入对象');
    if (input.confirm !== true) throw new DagRunError('CONFIRM_REQUIRED', '创建 run 必须 confirm=true（执行授权以确认页为准）');
    for (const field of ['project', 'planId', 'planDigest', 'nodeId']) {
      if (!text(input[field])) throw new DagRunError('BAD_INPUT', `创建 run 缺少 ${field}`);
    }
    if (!['dev', 'review'].includes(input.role)) throw new DagRunError('BAD_INPUT', `role 必须是 dev/review：${input.role}`);
    const ids = input.confirmedActionIds;
    if (!Array.isArray(ids) || !ids.length) throw new DagRunError('BAD_INPUT', 'confirmedActionIds 至少确认一个授权动作');
    for (const id of ids) {
      if (typeof id !== 'string' || !text(id)) throw new DagRunError('BAD_INPUT', '授权动作必须是字符串');
      if (HIGH_RISK_ACTIONS.includes(id)) {
        throw new DagRunError('ACTION_DENIED', `授权动作 "${id}" 是高风险动作，须经计划声明并单独勾选，不能混入标准动作`);
      }
      if (!ALLOWED_ACTIONS.includes(id)) throw new DagRunError('ACTION_NOT_ALLOWED', `授权动作 "${id}" 不在白名单，整体拒绝`);
    }
  };

  const store = {
    directory,
    getRun,
    listRuns,
    readRuns,

    slotUsage(project) {
      return listRuns().filter(run => run.project === project && run.slot != null && !isTerminal(run.status)).length;
    },

    createRun(rawInput) {
      validateCreateInput(rawInput);
      // 入口先归一 project/planId：查重、落盘、快照共用同一归一值，避免带空白输入绕过 CONFLICT。
      const input = { ...rawInput, project: text(rawInput.project), planId: text(rawInput.planId) };
      // 活跃 run 查重键为纯 project 级（设计文档「每项目最多一个活跃 DAG」）：同项目存在任何
      // 非终态 run 即拒绝创建，与 planId 是否相同无关；DAG 内并行/重派走 createAttempt，不受此限。
      const active = listRuns().find(run => run.project === input.project && !isTerminal(run.status));
      if (active) throw new DagRunError('CONFLICT', `项目 ${input.project} 已存在活跃 run ${active.runId}（planId ${active.planId}，状态 ${active.status}），每项目最多一个活跃 DAG，409`);
      const snapshot = buildGrantRecord({ ...input, planOptionalActions: input.planOptionalActions ?? input.selectedOptionalActions ?? [] });
      return saveRun({
        schema: GRANT_SCHEMA, runId: newRunId(), project: text(input.project), planId: text(input.planId),
        planDigest: text(input.planDigest), nodeId: text(input.nodeId), role: input.role,
        generation: 1, attempt: 1, status: 'queued', slot: null, expectedAdvanceId: null,
        failures: 0, outcome: null, prs: [], appliedAdvance: null, supersededBy: null,
        unknownSince: null, quarantine: false, nodes: Array.isArray(input.nodes) ? input.nodes : [],
        authorizationSnapshot: snapshot, designBaseline: input.designBaseline ? JSON.parse(JSON.stringify(input.designBaseline)) : null, remoteUrl: text(input.remoteUrl) || null, mirrorPath: text(input.mirrorPath) || null, baseBranch: text(input.baseBranch) || null, baseCommit: text(input.baseCommit) || null, createdAt: iso(), updatedAt: iso(),
      });
    },

    claim(runId, { slot, expectedAdvanceId } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOTS) {
          throw new DagRunError('BAD_SLOT', `槽位必须是 1-${MAX_SLOTS} 的整数：${slot}`);
        }
        if (run.status === 'claimed' && run.slot === slot) return run; // 重复 claim 幂等
        const moved = transition(run, 'claimed');
        const holder = listRuns().find(other => other.project === run.project && other.slot === slot && !isTerminal(other.status));
        if (holder) throw new DagRunError('SLOT_UNAVAILABLE', `槽位 ${slot} 已被活跃 run ${holder.runId} 占用（每 DAG 开发与审阅合计最多 ${MAX_SLOTS} 路）`);
        return saveRun({
          ...moved, slot,
          expectedAdvanceId: expectedAdvanceId || `${run.runId}:${run.nodeId}:${run.role}:${run.generation}:${run.attempt}`,
        });
      });
    },

    markUnknown(runId, { at } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        // 只在首次进入 unknown 时记 unknownSince，重复调用不刷新（观察期从首次起算）。
        if (run.status === 'unknown' && Number.isFinite(run.unknownSince)) return run;
        if (run.status === 'unknown') return saveRun({ ...run, unknownSince: Number.isFinite(at) ? at : Date.now() });
        return saveRun({ ...transition(run, 'unknown'), unknownSince: Number.isFinite(at) ? at : Date.now() });
      });
    },

    quarantineSlot(runId, { now } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        if (run.status !== 'unknown') throw new DagRunError('NOT_UNKNOWN', `仅 unknown run 可隔离槽位，当前状态 ${run.status}`);
        if (!Number.isFinite(run.unknownSince)) throw new DagRunError('MISSING_EVIDENCE', 'unknownSince 证据缺失，fail closed 不隔离');
        const at = Number.isFinite(now) ? now : Date.now();
        if (at - run.unknownSince < QUARANTINE_AFTER_MS) throw new DagRunError('WITHIN_GRACE', `unknown 未满 15 分钟观察期，不隔离槽位`);
        return saveRun({ ...run, quarantine: true });
      });
    },

    evaluateSlotRelease: (run, evidence) => evaluateSlotRelease(run, evidence),

    releaseSlot(runId, evidence = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        const decision = evaluateSlotRelease(run, evidence);
        if (!decision.allowed) throw new DagRunError('RELEASE_DENIED', `slot-release 被拒绝：${decision.reason}（fail closed）`);
        // claimed 且 worker 离线（已通过 evaluateSlotRelease）直接 abandoned；unknown 走常规迁移表。
        const released = run.status === 'claimed' ? { ...run, status: 'abandoned', updatedAt: iso() } : transition(run, 'abandoned');
        return saveRun({ ...released, quarantine: false, unknownSince: null });
      });
    },

    cancel(runId, { reason } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        const moved = transition(run, 'cancelled'); // unknown 不可取消：迁移表直接报错
        // cancelled 计一次失败；但同一 run 因 attempts=3 换打法或纯回执补修而取消时，不重复计数。
        const failures = run.failures + (['attempts-exhausted', 'receipt-repair'].includes(reason) ? 0 : 1);
        return saveRun({ ...moved, failures, cancelReason: reason ?? null });
      });
    },

    createAttempt(prevRunId, { reason, ownerDecision } = {}) {
      return withRunLock(prevRunId, () => {
        const prev = getRun(prevRunId);
        const all = listRuns();
        const identity = rootIdentity(prev, all);
        if (!identity && all.some(item => item.nodeId === ROOT_NODE && item.project === prev.project && item.planId === prev.planId)) {
          throw new DagRunError('AMBIGUOUS_ROOT', `run ${prev.runId} 无法唯一归属 DAG 实例，不得派生 attempt`);
        }
        const current = currentRunFor(prev.project, prev.planId, prev.nodeId, prev.role, identity);
        if (current && current.runId !== prev.runId) {
          throw new DagRunError('STALE_RUN', `节点 ${prev.nodeId}:${prev.role} 已有更新的 run ${current.runId}，旧 run 不得再派生 attempt`);
        }
        // 已被用户/控制器取消的 run 不得再派生活跃 attempt；仅 attempts-exhausted（换打法路径）、
        // hub-terminal-slot-release（Hub 已终态时补释放槽位收敛旧 run）与 receipt-repair（已完成业务的纯回执格式补修，#1655）仍可派生后续 attempt。
        const RECOVERABLE_CANCEL_REASONS = new Set(['attempts-exhausted', 'hub-terminal-slot-release', 'receipt-repair']);
        if (prev.status === 'cancelled' && !RECOVERABLE_CANCEL_REASONS.has(prev.cancelReason)) {
          throw new DagRunError('RUN_CANCELLED', `run ${prev.runId} 已取消（${prev.cancelReason ?? '无原因'}），不得再派生 attempt`);
        }
        if (reason === 'receipt-repair' && receiptRepairCount(all, prev) > MAX_RECEIPT_REPAIRS) {
          throw new DagRunError('RECEIPT_REPAIR_LIMIT', `纯回执格式补修已达上限 ${MAX_RECEIPT_REPAIRS} 次，必须按既有失败路径收口`);
        }
        const owner = currentRootOf(prev, all);
        if (prev.nodeId !== ROOT_NODE && owner && (isTerminal(owner.status) || owner.publish?.cancelRequested)) {
          throw new DagRunError('DAG_TERMINAL', `DAG ${owner.runId} 已取消/终结，不得再派生子节点 attempt`);
        }
        // 2026-11-16 b7 教训入契约：blocked_unknown 复活必须注明原因。done 在此状态机语义是
        // 「本轮回合结束」（rework 回执同样落 done 并由调度方 createAttempt 重派），不得拦截；
        // abandoned 维持既有「不拦截、由调度方判断」口径。blocked_unknown 是唯一异常终态，
        // 无原因的静默复活会重演旧串行链「blocked 贴纸没人撕」的交接缺口。
        if (prev.status === 'blocked_unknown' && !['blocked-resolved', 'change-approach'].includes(reason)) {
          throw new DagRunError('REVIVE_REASON_REQUIRED', 'blocked_unknown run 复活必须注明原因：blocked-resolved（阻塞证据已消失，同打法重试）或 change-approach（换打法）');
        }
        // R10 契约：同一任务累计满 3 次（attempt >= MAX_ATTEMPTS）必须换打法。
        // waiting 班不烧预算（#455）：按有效失败次数判定，attempt 编号仍单调递增。
        const needNewGeneration = effectiveAttempt(listRuns(), prev) >= MAX_ATTEMPTS;
        if (needNewGeneration && reason !== 'change-approach') {
          throw new DagRunError('CHANGE_APPROACH_REQUIRED', `同一任务累计已满 ${MAX_ATTEMPTS} 次，必须换打法（change-approach：换模型/换 Agent/拆小任务）再重派`);
        }
        const generation = needNewGeneration ? prev.generation + 1 : prev.generation;
        if (generation > MAX_GENERATION) throw new DagRunError('GENERATION_LIMIT', `generation 超过上限 ${MAX_GENERATION}，节点转 gate`);
        const attempt = needNewGeneration ? 1 : prev.attempt + 1;
        return saveRun({
          schema: 1, runId: newRunId(), project: prev.project, planId: prev.planId,
          planDigest: prev.planDigest, nodeId: prev.nodeId, role: prev.role,
          ...(identity ? { rootRunId: identity } : {}),
          generation, attempt, status: 'queued', slot: null, expectedAdvanceId: null,
          failures: 0, outcome: null, prs: [], appliedAdvance: null, supersededBy: null,
          unknownSince: null, quarantine: false, nodes: prev.nodes,
          authorizationSnapshot: prev.authorizationSnapshot, designBaseline: prev.designBaseline || null, remoteUrl: prev.remoteUrl || null, mirrorPath: prev.mirrorPath || null, baseBranch: prev.baseBranch || null, baseCommit: prev.baseCommit || null,
          supersedes: prev.runId, attemptReason: reason ?? null,
          ...(ownerDecision ? { ownerDecision: {
            cardId: ownerDecision.cardId,
            question: String(ownerDecision.question ?? '').slice(0, 800),
            answerText: String(ownerDecision.answerText).slice(0, 800),
          } } : {}),
          revivedFrom: ['blocked_unknown'].includes(prev.status) ? prev.runId : null,
          reviveReason: ['blocked_unknown'].includes(prev.status) ? (reason ?? null) : null,
          createdAt: iso(), updatedAt: iso(),
        });
      });
    },

    advance(runId, receipt) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        // 重复 advance 幂等：同 id 重放返回相同结果，不重复计数。口径：仅成功回执（apply）会写入
        // appliedAdvance，因此只有成功回执的重放返回 duplicate；失败/无效回执重放因 expectedAdvanceId
        // 已不匹配或 run 已终态，按 stale/invalid 处理，不会二次生效（invalid 的失败计数每次回执计一次）。
        if (run.appliedAdvance && receipt && typeof receipt === 'object' && receipt.advanceId === run.appliedAdvance.advanceId) {
          return { verdict: 'duplicate', failures: run.failures, result: run.appliedAdvance.result };
        }
        const all = listRuns();
        const identity = rootIdentity(run, all);
        if (!identity && all.some(item => item.nodeId === ROOT_NODE && item.project === run.project && item.planId === run.planId)) {
          return { verdict: 'stale', reason: 'ambiguous-root', failures: run.failures };
        }
        const current = currentRunFor(run.project, run.planId, run.nodeId, run.role, identity);
        if (current && current.runId !== run.runId) {
          return { verdict: 'stale', reason: 'superseded-run', failures: run.failures };
        }
        const decision = evaluateAdvance(run, receipt);
        const next = { ...run };
        if (decision.failureCounted) next.failures = run.failures + 1;
        if (decision.verdict === 'apply') {
          // record 是 evaluateAdvance 归一/净化后的落盘形态；无 record 的旧判定时取回执原文。
          const record = decision.record || { outcome: receipt.outcome, detail: receipt.detail };
          next.status = 'done';
          next.outcome = record.outcome;
          next.expectedAdvanceId = null;
          next.appliedAdvance = {
            advanceId: receipt.advanceId,
            result: { outcome: record.outcome, detail: record.detail ?? {}, receivedAt: iso() },
          };
        } else if (decision.nextStatus) {
          next.status = decision.nextStatus;
          next.expectedAdvanceId = null;
        }
        const saved = saveRun(next);
        return { verdict: decision.verdict, reason: decision.reason, failureCounted: decision.failureCounted, failures: saved.failures, result: next.appliedAdvance?.result };
      });
    },

    // 控制器为同一 DAG 的其他节点派生 run：继承根 run 的授权快照，不受“每项目一个活跃 DAG”限制。
    createNodeRun(rootRunId, { nodeId, role } = {}) {
      const root = getRun(rootRunId);
      if (isTerminal(root.status) || root.publish?.cancelRequested) throw new DagRunError('DAG_TERMINAL', `DAG ${rootRunId} 已取消/终结，不得再创建子节点`);
      const identity = rootIdentity(root, listRuns()) || root.runId;
      if (!text(nodeId)) throw new DagRunError('BAD_INPUT', '缺少 nodeId');
      if (!['dev', 'review'].includes(role)) throw new DagRunError('BAD_INPUT', `role 必须是 dev/review：${role}`);
      if (currentRunFor(root.project, root.planId, nodeId, role, identity)) throw new DagRunError('NODE_EXISTS', `节点 ${nodeId}:${role} 的 run 已存在`);
      return saveRun({
        schema: 1, runId: newRunId(), project: root.project, planId: root.planId,
        planDigest: root.planDigest, nodeId, role, generation: 1, attempt: 1, status: 'queued',
        slot: null, expectedAdvanceId: null, failures: 0, outcome: null, prs: [], appliedAdvance: null,
        supersededBy: null, unknownSince: null, quarantine: false, nodes: root.nodes,
        authorizationSnapshot: root.authorizationSnapshot, designBaseline: root.designBaseline || null, remoteUrl: root.remoteUrl || null, mirrorPath: root.mirrorPath || null, baseBranch: root.baseBranch || null, baseCommit: root.baseCommit || null, rootRunId: identity,
        createdAt: iso(), updatedAt: iso(),
      });
    },

    // 只允许写 publish 子对象（提交/测试/PR/WIP 引用等运行记录），状态与授权字段不可经此修改。
    updateRun(runId, patch = {}) {
      return withPublishLock(runId, () => {
        const bad = Object.keys(patch).filter(key => !['publish', 'hub'].includes(key));
        if (bad.length) throw new DagRunError('FIELD_NOT_ALLOWED', `updateRun 不允许修改字段：${bad.join(',')}`);
        const run = getRun(runId);
        return saveRun({ ...run, publish: { ...(run.publish || {}), ...(patch.publish || {}) }, hub: { ...(run.hub || {}), ...(patch.hub || {}) } });
      });
    },

    // 根 run（DAG 本身）终结：不走节点迁移表，仅允许 done/cancelled，且只作用于根 run。
    finishRoot(runId, status) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        if (run.nodeId !== ROOT_NODE) throw new DagRunError('NOT_ROOT', `${runId} 不是 DAG 根 run`);
        if (!['done', 'cancelled'].includes(status)) throw new DagRunError('BAD_INPUT', `根 run 只能终结为 done/cancelled：${status}`);
        if (isTerminal(run.status)) return run;
        return saveRun({ ...run, status });
      });
    },

    markPrMerged(runId, prUrl, { mergeCommit } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        const pr = (run.prs || []).find(entry => entry.prUrl === prUrl);
        if (!pr) throw new DagRunError('PR_NOT_REGISTERED', `PR ${prUrl} 未登记`);
        if (pr.state === 'merged') return pr;
        const prs = run.prs.map(entry => entry.prUrl === prUrl ? { ...entry, state: 'merged', mergeCommit: mergeCommit ?? null, mergedAt: iso() } : entry);
        return saveRun({ ...run, prs }).prs.find(entry => entry.prUrl === prUrl);
      });
    },

    // producesPr:false 节点没有 PR：登记一条 kind=deploy 的部署证据（幂等，同 run/代际/班次只记一条）。
    registerDeployEvidence(runId, nodeId, { runId: devRunId, generation, attempt, detail } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        const ref = `deploy:${nodeId}:g${generation}a${attempt}`;
        const existing = (run.prs || []).find(entry => entry.prUrl === ref);
        if (existing) return existing;
        const entry = { prUrl: ref, kind: 'deploy', nodeId, state: 'evidence', devRunId, evidence: detail ?? null, registeredAt: iso() };
        return saveRun({ ...run, prs: [...(run.prs || []), entry] }).prs.find(x => x.prUrl === ref);
      });
    },

    registerPr(runId, nodeId, prUrl) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        if (!text(prUrl)) throw new DagRunError('BAD_INPUT', 'prUrl 不能为空');
        const existing = (run.prs || []).find(entry => entry.prUrl === prUrl);
        if (existing) return existing; // 幂等登记
        const pr = { prUrl, nodeId, state: 'open', registeredAt: iso() };
        return saveRun({ ...run, prs: [...(run.prs || []), pr] }).prs.find(entry => entry.prUrl === prUrl);
      });
    },

    validateReworkPatch(runId, input = {}) {
      return normalizeReworkPatch(getRun(runId), listRuns(), input);
    },

    // 登记册单独放 publish.reworkPatches（不进 publish.nodes）：控制器 tick 只整体写 nodes/approachChanges，
    // 另一进程的调度动作写这里才不会被进行中的 tick 覆盖，控制器也无需与磁盘做合并。
    registerReworkPatch(runId, input = {}) {
      return withPublishLock(runId, () => {
        const run = getRun(runId);
        const { irNodeId, patch } = normalizeReworkPatch(run, listRuns(), input);
        // 上一轮补丁等待（waitRunId 不同）的旧登记随本次写入清掉。
        const prev = (run.publish?.reworkPatches?.[irNodeId] || []).filter(p => p && p.waitRunId === patch.waitRunId);
        const idx = prev.findIndex(p => Number(p.prNumber) === patch.prNumber || p.prUrl === patch.prUrl);
        const patches = idx >= 0 ? prev.map((p, i) => (i === idx ? patch : p)) : [...prev, patch];
        saveRun({ ...run, publish: { ...(run.publish || {}), reworkPatches: { ...(run.publish?.reworkPatches || {}), [irNodeId]: patches } } });
        return { nodeId: irNodeId, patch, patches };
      });
    },

    commitReworkPatches(runId, nodeId, waiting, mergedPatches) {
      return withPublishLock(runId, () => {
        const run = getRun(runId);
        const saved = run.publish?.nodes?.[nodeId]?.waiting;
        const patches = (run.publish?.reworkPatches?.[nodeId] || []).filter(p => p.waitRunId === waiting.runId);
        if (isTerminal(run.status) || run.publish.cancelRequested || !saved?.patchWait ||
            saved.runId !== waiting.runId || JSON.stringify(patches) !== JSON.stringify(waiting.patches)) return false;
        const prs = new Map((run.prs || []).map(pr => [pr.prUrl, pr]));
        for (const patch of mergedPatches) {
          prs.set(patch.prUrl, { ...patch, nodeId: patch.targetNodeId, kind: 'rework-patch',
            mergedAt: prs.get(patch.prUrl)?.mergedAt || iso() });
        }
        saveRun({ ...run, prs: [...prs.values()] });
        return true;
      });
    },

    // 授权记录摘要不一致的可诊断重建：仅当 schema2 字段结构完整才重算 digest（剥离越权写入），
    // 重写 run.json 后恢复可读写，不永久砖化 DAG。结构损坏的记录拒绝重建（fail closed）。
    rebuildGrant(runId) {
      return withRunLock(runId, () => {
        const target = runFile(text(runId));
        let raw;
        try { raw = JSON.parse(readFileSync(target, 'utf8')); }
        catch (error) { throw new DagRunError('CORRUPT_STATE', `run 状态文件损坏，无法重建：${error.message}`); }
        const diag = grantDiagnostic(raw.authorizationSnapshot);
        if (diag.intact) return { rebuilt: false, authorizationSnapshot: raw.authorizationSnapshot };
        if (!diag.repairable) throw new DagRunError('GRANT_UNREPAIRABLE', diag.message);
        const grant = raw.authorizationSnapshot;
        const standardActions = [...new Set(grant.standardActions)].sort();
        const optionalGrants = [...new Set(grant.optionalGrants)].filter(a => HIGH_RISK_ACTIONS.includes(a)).sort();
        const allowedActions = [...new Set([...standardActions, ...optionalGrants])].sort();
        const rebuilt = { ...grant, standardActions, optionalGrants, allowedActions, revision: grant.revision ?? 1 };
        delete rebuilt.digest;
        rebuilt.digest = snapshotDigest(rebuilt);
        const saved = saveRun({ ...raw, authorizationSnapshot: rebuilt });
        return { rebuilt: true, authorizationSnapshot: saved.authorizationSnapshot };
      });
    },

    publishClosePr(runId, nodeId, prUrl, { supersededBy } = {}) {
      return withRunLock(runId, () => {
        const run = getRun(runId);
        const check = canClosePr(run, nodeId, prUrl);
        if (!check.ok) {
          const code = check.reason === 'pr-not-registered' ? 'PR_NOT_REGISTERED' : 'PR_ACTION_NOT_AUTHORIZED';
          const message = check.reason === 'pr-not-registered'
            ? `PR ${prUrl} 未在 run.json 登记或不属于 runId/nodeId，publish 一律拒绝外链 PR`
            : '快照未授权 close-superseded-pr 动作，publish 不得关闭 PR';
          throw new DagRunError(code, message);
        }
        if (check.pr.state === 'closed') return check.pr; // 重复关闭幂等
        const prs = run.prs.map(entry => entry.prUrl === prUrl
          ? {
              ...entry, state: 'closed',
              closedNote: supersededBy ? `superseded-by ${supersededBy}` : 'closed-by-publish',
              supersededBy: supersededBy ?? null, closedAt: iso(),
            }
          : entry);
        return saveRun({ ...run, prs }).prs.find(entry => entry.prUrl === prUrl);
      });
    },
  };
  return store;
}
