// PR 审阅事件链的无模型巡检：登记（作者会话开 PR → 请求审阅）与回传（审阅结论 → 唤醒作者会话）。
// 与 session-closeout / dag-stall 同一套路：只读 Hub 状态与审计、事项持久化去重、任何一步失败只记错误下轮重试。
//
//   登记：读权限审计里成功的 `gh pr create`，用分支名查 PR 号，按会话项目投该项目的审阅事件（同一 PR 同一提交一次）。
//   回传：读 Hub 状态里「PR独立审阅 / PR返工」的已完成 run，取第一行结论与 subject=pr-<号>，
//         向作者会话发唤醒消息（经控制台 /api/scheduling-sessions/:id/messages），同一结论只发一次。
//   返工闭环：审阅结论是 CHANGES 且未满轮数时，投该项目的返工事件；返工完成（REWORK-DONE）时再投审阅事件。项目自带闭环的只转告。
//   自愈：跟踪中的 PR 卡住时无模型重派（2026-12-08 实证两个死锁：审阅中 head 前进，旧结论合并不了、新 head 无人审；
//         审阅通过但当时 CI 未跑完，审阅员收工后无人合并）。合并/关闭的 PR 标记 done 停止跟踪。
import path from 'node:path';
import { tmpdir } from 'node:os';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import {
  MAX_REVIEW_ROUNDS, MAX_SAME_HEAD_REREVIEWS, buildReviewReport, buildReviewRequest, canonicalizeRepo, extractFindingsSummary, isAlignmentGateOnlySummary, isWaitingForCiSummary, maxPrTier, nextPrTier,
  normalizePrTier, normalizeRereviewRound, parsePrCreate, parseReviewVerdict, summaryTail,
  prNumberFromEventId, prNumberFromSubject, prNumberFromText, repoAliasesFor, repoFromRemote, resolvePrReworkDispatchType, resolvePrRoute, reviewRoundsExhausted, sameRepo,
} from './pr-review-chain.mjs';
import { checksVerdict, parseHubReviewHolder, parseLegacyPrReviewHolder, parseReviewRunHolder } from './review-claim.mjs';
import { resolveExecutable } from './platform-probe.mjs';
import { readFinalMessage } from './run-output.mjs';
import { hubRequest, postReviewRequestEvent } from './hub.mjs';

/** 解析 gh 可执行文件路径：优先 AUTOLOOP_GH，其次按 PATH 与常见安装目录（含 Homebrew）查找可执行文件。 */
export function resolveGhExecutable(env = process.env, { resolve = resolveExecutable } = {}) {
  const explicit = String(env?.AUTOLOOP_GH ?? '').trim();
  if (explicit) {
    if (explicit.includes(path.sep)) return explicit;
    return resolve(explicit, env)?.path || explicit;
  }
  return resolve('gh', env)?.path || 'gh';
}

export const SWEEP_STATE_FILE = 'pr-review-chain-state.json';
export const CLAIM_RELEASE_AUDIT_FILE = 'pr-review-claim-releases.jsonl';
export const HANDOFF_METRICS_FILE = 'pr-review-handoff-metrics.jsonl';
export const SWEEP_LOCK_BUSY_EXIT_CODE = 75;
export const SWEEP_LOCK_BUSY_STATUS = 'lock_busy';
export const DEFAULT_EDGE_DEBOUNCE_MS = 1_000;
export const DEFAULT_EDGE_MIN_INTERVAL_MS = 10_000;
export const DEFAULT_EDGE_LOCK_RETRY_MS = 2_000;
export const DEFAULT_EDGE_MAX_LOCK_RETRIES = 6;
const WAKE_AUDIT_FILE = 'pr-review-wakes.jsonl';
const MAX_WAKE_ATTEMPTS = 12;
const MAX_WAKE_MARKER_ATTEMPTS = 3;
const AUDIT_FILE = 'permission-audit.jsonl';
const MAX_AUDIT_BYTES = 4 * 1024 * 1024; // 只读审计文件末尾这么多字节：巡检看最近的，不扫全量
const MAX_RELEASE_AUDIT_BYTES = 256 * 1024;
const MAX_HANDOFF_METRICS_BYTES = 256 * 1024;
const PENDING_HANDOFF_LIMIT = 200;
const PENDING_HANDOFF_TTL_MS = 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_PRIOR_SUMMARY_CHARS = 2000;
const LOOKBACK_MS = 6 * 60 * 60 * 1000; // 只处理最近 6 小时内开的 PR：上线时不追溯旧 PR
const STATE_LIMIT = 500;
const HEAL_GRACE_MS = 15 * 60 * 1000; // 同一 PR 两次自愈动作的最小间隔（投出的事件变成 run 需要时间）
const MERGE_GRACE_MS = 15 * 60 * 1000; // 审阅通过结论出来后，留给 CI 与审阅员合并的宽限
const MAX_MERGE_RETRIES = 3;
const TERMINAL_RUN_STATES = new Set(['done', 'completed', 'succeeded', 'cancelled', 'canceled', 'failed', 'nothing', 'error', 'timeout', 'refusal', 'refused']);
const CONSOLE_PKG_NAMES = new Set(['multiagent-autoloop', 'nomoto']);
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const DEFAULT_SCRIPT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const runFinishedAt = run => Date.parse(run?.finished_at ?? run?.finishedAt ?? '') || null;
const matchesPrRule = (actual, base) => Boolean(base && (actual === base || ['light', 'standard', 'heavy'].some(tier => actual === `${base}·pr-tier-${tier}`)));
const positiveInt = value => { const n = Number(value); return Number.isSafeInteger(n) && n > 0 ? n : null; };
const normalizeDirPath = value => {
  if (typeof value !== 'string' || !value.trim()) return null;
  try { return realpathSync(value); } catch { return path.resolve(value); }
};
const sameProjectPath = (a, b) => {
  const left = normalizeDirPath(a);
  const right = normalizeDirPath(b);
  return Boolean(left && right && left === right);
};
const parseJsonSafe = raw => {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try { return JSON.parse(raw); } catch { return null; }
};
const parseSemver = value => {
  const m = SEMVER_RE.exec(String(value ?? '').trim().replace(/^v/, ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const compareSemver = (a, b) => {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
};
const readPackageVersion = dir => {
  if (!dir || typeof dir !== 'string') return null;
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg?.name && !CONSOLE_PKG_NAMES.has(pkg.name)) return null;
    const ver = String(pkg?.version ?? '').trim();
    return parseSemver(ver) ? ver : null;
  } catch { return null; }
};

/**
 * 巡检脚本启动版本自检（#1058）：比对当前执行脚本所在目录的 package.json 与运行目录内当前发行版
 * （releases/current、current、console、releases/* 最高版本或控制面规则指向的更高版本）。
 * 不一致时返回 mismatch=true 与可读告警，供 --json 输出与日志显式报出；不修改 rules.json。
 */
export function checkSweepVersion({ scriptDir = DEFAULT_SCRIPT_DIR, root = null, rawRules = null, expectedVersion = null } = {}) {
  const resolvedScriptDir = normalizeDirPath(scriptDir) || scriptDir;
  const scriptVersion = readPackageVersion(resolvedScriptDir);
  let currentVersion = null;
  let currentDir = null;
  let currentSource = null;

  const explicit = expectedVersion ? String(expectedVersion).trim().replace(/^v/, '') : null;
  if (explicit && parseSemver(explicit)) {
    currentVersion = explicit;
    currentSource = 'override';
  }
  if (!currentVersion && root) {
    for (const rel of [path.join('releases', 'current'), 'current', 'console']) {
      const candidate = path.join(root, rel);
      const ver = readPackageVersion(candidate);
      if (ver) {
        currentVersion = ver;
        currentDir = normalizeDirPath(candidate) || candidate;
        currentSource = rel;
        break;
      }
    }
  }
  const scanReleasesDir = releasesDir => {
    try {
      for (const entry of readdirSync(releasesDir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const candidate = path.join(releasesDir, entry.name);
        const ver = readPackageVersion(candidate);
        if (ver && (!currentVersion || compareSemver(ver, currentVersion) > 0)) {
          currentVersion = ver;
          currentDir = normalizeDirPath(candidate) || candidate;
          currentSource = `releases/${entry.name}`;
        }
      }
    } catch { /* 无 releases 目录时跳过 */ }
  };
  if (!currentVersion && root) scanReleasesDir(path.join(root, 'releases'));
  if (!explicit && resolvedScriptDir && path.basename(path.dirname(resolvedScriptDir)) === 'releases') {
    const siblingReleases = path.dirname(resolvedScriptDir);
    const rootReleases = root ? normalizeDirPath(path.join(root, 'releases')) : null;
    if (normalizeDirPath(siblingReleases) !== rootReleases) {
      if (!currentVersion) {
        const siblingCurrent = path.join(siblingReleases, 'current');
        const ver = readPackageVersion(siblingCurrent);
        if (ver) {
          currentVersion = ver;
          currentDir = normalizeDirPath(siblingCurrent) || siblingCurrent;
          currentSource = 'releases/current';
        }
      }
      if (!currentVersion) scanReleasesDir(siblingReleases);
    }
  }
  if (rawRules && typeof rawRules === 'object') {
    const dirs = new Set();
    for (const agent of Object.values(rawRules.agents || {})) {
      for (const token of Array.isArray(agent?.command) ? agent.command : []) {
        if (typeof token === 'string' && path.isAbsolute(token) && /\/scripts\/[^/]+\.mjs$/.test(token)) {
          dirs.add(path.resolve(path.dirname(token), '..'));
        }
      }
    }
    for (const rule of Array.isArray(rawRules.rules) ? rawRules.rules : []) {
      if (typeof rule?.cwd === 'string' && path.isAbsolute(rule.cwd)) dirs.add(rule.cwd);
    }
    for (const dir of dirs) {
      const ver = readPackageVersion(dir);
      if (ver && (!currentVersion || compareSemver(ver, currentVersion) > 0)) {
        currentVersion = ver;
        currentDir = normalizeDirPath(dir) || dir;
        currentSource = 'rules';
      }
    }
  }

  const mismatch = Boolean(scriptVersion && currentVersion && scriptVersion !== currentVersion);
  const warning = mismatch
    ? `【版本不一致告警】PR 审阅链巡检脚本版本 v${scriptVersion}（${resolvedScriptDir}）与当前发行版 v${currentVersion}（${currentSource || currentDir || '未知'}）不一致；请由调度方按后台配置重建巡检规则路径，避免漏回传。`
    : (!scriptVersion ? `【版本自检告警】无法读取巡检脚本版本号（${resolvedScriptDir}）` : null);
  return {
    scriptVersion,
    scriptDir: resolvedScriptDir,
    currentVersion,
    currentDir,
    currentSource,
    mismatch: mismatch || !scriptVersion,
    warning,
  };
}

function readWorkerRunContext(root, runId) {
  if (!root || runId == null) return null;
  const runsDir = path.join(root, 'worker', 'runs');
  const prefix = `${runId}-`;
  let attempts = [];
  try {
    attempts = readdirSync(runsDir)
      .filter(name => name.startsWith(prefix))
      .map(name => {
        const suffix = name.slice(prefix.length);
        return /^[1-9][0-9]*$/.test(suffix) ? { attempt: Number(suffix), file: path.join(runsDir, name, 'context.json') } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.attempt - a.attempt);
  } catch { return null; }
  for (const { file } of attempts) {
    try { return JSON.parse(readFileSync(file, 'utf8')); } catch { /* 尝试上一 attempt */ }
  }
  return null;
}

function extractPrFromEvent(event) {
  if (!event || typeof event !== 'object') return null;
  const fromSubject = prNumberFromSubject(event.subject);
  if (fromSubject) return { number: fromSubject, source: 'event-subject' };
  const fromId = prNumberFromEventId(event.id);
  if (fromId) return { number: fromId, source: 'event-id' };
  const detail = parseJsonSafe(event.detail);
  if (detail) {
    const directPr = positiveInt(detail.pr ?? detail.prNumber ?? detail.pr_number);
    if (directPr) return { number: directPr, source: 'event-detail' };
    for (const candidate of [detail.eventId, detail.originEventId, detail.reviewEventId, detail.event_id]) {
      const n = prNumberFromEventId(candidate);
      if (n) return { number: n, source: 'event-detail-id' };
    }
    for (const candidate of [detail.about, detail.text, detail.summary, detail.title, detail.key, detail.card?.about, detail.card?.title]) {
      const n = prNumberFromText(candidate);
      if (n) return { number: n, source: 'event-detail-text' };
    }
  } else if (typeof event.detail === 'string') {
    const n = prNumberFromText(event.detail);
    if (n) return { number: n, source: 'event-detail-text' };
  }
  const fromSummary = prNumberFromText(event.summary);
  if (fromSummary) return { number: fromSummary, source: 'event-summary' };
  return null;
}

function extractCardIdsFromEvent(event) {
  const ids = [];
  if (!event || typeof event !== 'object') return ids;
  for (const field of [event.subject, event.id]) {
    const m = /^card\.answered:(\d+)$/.exec(String(field ?? '').trim());
    if (m) ids.push(m[1]);
  }
  const detail = parseJsonSafe(event.detail);
  for (const cand of [detail?.cardId, detail?.card_id, detail?.card?.id]) {
    if (cand !== undefined && cand !== null && String(cand).trim()) ids.push(String(cand).trim());
  }
  return ids;
}

function extractPrFromCard(card, ctx) {
  if (!card || typeof card !== 'object') return null;
  const direct = positiveInt(card.pr ?? card.prNumber ?? card.pr_number);
  if (direct) return { number: direct, source: 'card-pr' };
  for (const ev of Array.isArray(card.events) ? card.events : []) {
    const hit = extractPrFromEvent(ev);
    if (hit) return { number: hit.number, source: `card-${hit.source}` };
  }
  const sourceRunId = card.run_id ?? card.runId ?? card.source_run_id ?? card.sourceRunId;
  if (sourceRunId != null) {
    const sourceRun = ctx.runs.find(r => String(r?.id) === String(sourceRunId)) || { id: sourceRunId };
    const hit = resolveRunPr(sourceRun, ctx);
    if (hit.number) return { number: hit.number, source: `card-source-run:${hit.source}` };
  }
  for (const field of [card.about, card.title, card.text, card.summary, card.key]) {
    const n = prNumberFromText(field);
    if (n) return { number: n, source: 'card-text' };
  }
  return null;
}

/**
 * 可复用的「run → PR 号」解析函数（#1058，供 #1055 timer.due 等后续节点复用）：
 * 依次检查 run.events（subject/id/detail/summary）→ card.answered 关联卡片（answer_event/cardId → about/events/run_id）
 * → 父/续跑 run（parentRunId/resume/session）→ worker/runs/<runId>-<attempt>/context.json（events/answers/timers/open/decided）
 * → MERGED: #<n> 结论首行。对应不到返回 { number: null, source: null, reason }。
 */
export function resolveRunPr(run, { root = null, runs = [], cards = [], readRunContext = null, _visited = null } = {}) {
  if (!run || typeof run !== 'object') return { number: null, source: null, reason: 'run 对象缺失' };
  const visited = _visited || new Set();
  const visitKey = run.id != null ? String(run.id) : null;
  if (visitKey) {
    if (visited.has(visitKey)) return { number: null, source: null, reason: 'run 关联存在循环，未找到 PR 号' };
    visited.add(visitKey);
  }
  const runList = Array.isArray(runs) ? runs : [];
  const cardList = Array.isArray(cards) ? cards : [];
  const ctx = { root, runs: runList, cards: cardList, readRunContext, _visited: visited };

  const events = Array.isArray(run.events) ? run.events : [];
  for (const event of events) {
    const hit = extractPrFromEvent(event);
    if (hit) return { ...hit, reason: null };
  }

  // card.answered 等续跑 run：通过 answer_event 或 cardId 关联 Hub 卡片追溯原审阅请求
  if (cardList.length && events.length) {
    const eventIds = new Set(events.map(e => e?.id).filter(v => v != null && String(v).trim()).map(v => String(v)));
    const cardIds = new Set(events.flatMap(extractCardIdsFromEvent));
    for (const card of cardList) {
      if (!card || typeof card !== 'object') continue;
      const ansEv = card.answer_event ?? card.answerEvent;
      const matched = (ansEv != null && eventIds.has(String(ansEv))) || (card.id != null && cardIds.has(String(card.id)));
      if (!matched) continue;
      const hit = extractPrFromCard(card, ctx);
      if (hit) return { ...hit, reason: null };
    }
  }

  // 父 run 或同会话续跑（card.answered / timer.due 续接同一 session）
  for (const parentId of [run.parent_run_id, run.parentRunId, run.origin_run_id, run.originRunId, run.source_run_id, run.sourceRunId]) {
    if (parentId == null) continue;
    const parentRun = runList.find(r => String(r?.id) === String(parentId)) || { id: parentId };
    const hit = resolveRunPr(parentRun, ctx);
    if (hit.number) return { number: hit.number, source: `parent-run:${hit.source}`, reason: null };
  }
  const resumeKey = [run.resume, run.continuationId, run.session].find(v => typeof v === 'string' && v.trim())?.trim() || null;
  if (resumeKey && runList.length) {
    for (const other of runList) {
      if (!other || String(other.id) === visitKey) continue;
      if (other.session === resumeKey || other.continuationId === resumeKey) {
        const hit = resolveRunPr(other, ctx);
        if (hit.number) return { number: hit.number, source: `resumed-run:${hit.source}`, reason: null };
      }
    }
  }

  // 读取本轮 worker 资料 context.json（含完整 events、answers、timers、waiting、open、decided）
  const runCtx = typeof readRunContext === 'function' ? readRunContext(run) : readWorkerRunContext(root, run.id);
  if (runCtx && typeof runCtx === 'object') {
    for (const event of Array.isArray(runCtx.events) ? runCtx.events : []) {
      const hit = extractPrFromEvent(event);
      if (hit) return { number: hit.number, source: `context-${hit.source}`, reason: null };
    }
    for (const bucket of ['answers', 'decided', 'open']) {
      for (const card of Array.isArray(runCtx[bucket]) ? runCtx[bucket] : []) {
        const hit = extractPrFromCard(card, ctx);
        if (hit) return { number: hit.number, source: `context-${bucket}:${hit.source}`, reason: null };
      }
    }
    for (const bucket of ['timers', 'waiting']) {
      for (const timer of Array.isArray(runCtx[bucket]) ? runCtx[bucket] : []) {
        for (const field of [timer?.about, timer?.key]) {
          const n = prNumberFromText(field);
          if (n) return { number: n, source: `context-${bucket}`, reason: null };
        }
      }
    }
  }

  // 兜底：MERGED: #<n> 结论首行明确携带 PR 号
  const verdict = parseReviewVerdict(run.summary);
  if (verdict.kind === 'merged' && verdict.pr > 0) return { number: verdict.pr, source: 'summary-merged', reason: null };

  const eventDesc = events.map(e => `${e?.type || '?'}:${e?.subject || '无subject'}`).join('、') || '无事件';
  return { number: null, source: null, reason: `run 事件（${eventDesc}）、关联卡片与资料中均未解析到 PR 号` };
}
// 审阅轮次僵死自愈（#790 / #823）：默认阈值 45 分钟以覆盖全量单测 + 浏览器回归套件耗时，
// 且须同时满足无心跳/无输出增长（默认静默窗 15 分钟，与 dag-stall WORKER_ACTIVITY_WINDOW_MS 一致）或进程已不存在才取消。
// 阈值均支持环境变量覆盖（PR_REVIEW_STUCK_MS / PR_REVIEW_SILENCE_MS）；连续重试达上限后停止自动重试并唤醒作者会话。
export const DEFAULT_STUCK_REVIEW_MS = 45 * 60_000;
export const DEFAULT_REVIEW_SILENCE_MS = 15 * 60_000;
const MAX_STUCK_REVIEW_RETRIES = 2;

function resolveStuckReviewMs(override = null) {
  const fromOpt = Number(override);
  if (Number.isFinite(fromOpt) && fromOpt > 0) return fromOpt;
  const fromEnv = Number(process.env.PR_REVIEW_STUCK_MS);
  return Number.isFinite(fromEnv) && fromEnv > 0 ? fromEnv : DEFAULT_STUCK_REVIEW_MS;
}

function resolveReviewSilenceMs(override = null, stuckMs = DEFAULT_STUCK_REVIEW_MS) {
  const fromOpt = Number(override);
  if (Number.isFinite(fromOpt) && fromOpt > 0) return fromOpt;
  const fromEnv = Number(process.env.PR_REVIEW_SILENCE_MS);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  return Math.min(DEFAULT_REVIEW_SILENCE_MS, stuckMs);
}

function defaultIsProcessAlive(pid) {
  const n = positiveInt(pid);
  if (!n) return null;
  try { process.kill(n, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

function realHeadSha(value) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (!s || /^(?:rework-|merge-retry-)/i.test(s)) return null;
  return s;
}

const runOrder = run => runFinishedAt(run) || Number(run?.id) || 0;

// run 的结论：先按中台 summary 判；认不出时读本机执行目录里的完整最终回复再判一次
// （中台 summary 只留最后一条消息的第一行，换行丢失或结论落在后面几行时 summary 里根本没有结论）。
const runVerdictCache = new WeakMap();
function runVerdict(root, run) {
  if (run && typeof run === 'object' && runVerdictCache.has(run)) return runVerdictCache.get(run);
  let text = String(run?.summary ?? '');
  let verdict = parseReviewVerdict(text);
  if (verdict.kind === 'unknown' && root) {
    let full = null;
    try { full = readFinalMessage({ root, runId: run?.id }); } catch { full = null; }
    const fromFull = full ? parseReviewVerdict(full) : null;
    if (fromFull && fromFull.kind !== 'unknown') { text = full; verdict = fromFull; }
  }
  const value = { text, verdict };
  if (run && typeof run === 'object') runVerdictCache.set(run, value);
  return value;
}

function extractHeadShaFromRun(run) {
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    const sha = realHeadSha(detail?.headSha ?? detail?.head_sha);
    if (sha) return sha;
  }
  return null;
}

function extractTierFromRun(run) {
  const fromRule = /·pr-tier-(light|standard|heavy)$/.exec(String(run?.rule ?? ''))?.[1];
  if (fromRule) return fromRule;
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const fromType = /\.pr\.review\.(light|standard|heavy)$/.exec(String(ev?.type ?? ''))?.[1];
    if (fromType) return fromType;
  }
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    if (detail?.minTier) return normalizePrTier(detail.minTier, 'light');
  }
  return null;
}

function extractReworkTierFromRun(run) {
  if (!run || isRouterRun(run)) return null;
  const fromRule = /·pr-tier-(light|standard|heavy)$/.exec(String(run?.rule ?? ''))?.[1];
  if (fromRule) return fromRule;
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const fromType = /\.pr\.rework\.(light|standard|heavy)$/.exec(String(ev?.type ?? ''))?.[1];
    if (fromType) return fromType;
  }
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    const raw = String(detail?.reworkTier ?? '').trim().toLowerCase();
    if (raw === 'xhigh') return 'heavy';
    if (raw === 'light' || raw === 'standard' || raw === 'heavy') return raw;
  }
  return null;
}

function extractEscalationRoundFromRun(run) {
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    const num = Number(detail?.escalationRound);
    if (Number.isSafeInteger(num) && num >= 0) return num;
  }
  return null;
}

function probeReviewRunWorkerDir(root, run) {
  const runId = run?.id;
  if (!root || runId == null) return { dirFound: false, outputBytes: 0, lastOutputAt: null, pid: null };
  const runsDir = path.join(root, 'worker', 'runs');
  const prefix = `${runId}-`;
  let attempts = [];
  try {
    attempts = readdirSync(runsDir)
      .filter(name => name.startsWith(prefix))
      .map(name => {
        const suffix = name.slice(prefix.length);
        return /^[1-9][0-9]*$/.test(suffix) ? { attempt: Number(suffix), dir: path.join(runsDir, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.attempt - a.attempt);
  } catch { return { dirFound: false, outputBytes: 0, lastOutputAt: null, pid: null }; }
  if (!attempts.length) return { dirFound: false, outputBytes: 0, lastOutputAt: null, pid: null };
  const targetAttempt = positiveInt(run?.attempt ?? run?.attempts);
  const picked = (targetAttempt && attempts.find(a => a.attempt === targetAttempt)) || attempts[0];
  let files = [];
  try { files = readdirSync(picked.dir); } catch { return { dirFound: true, outputBytes: 0, lastOutputAt: null, pid: null }; }
  let outputBytes = 0;
  let lastOutputAt = null;
  let pid = null;
  for (const name of files) {
    if (name === 'context.json' || /^command-\d+\.sh$/.test(name)) continue;
    const full = path.join(picked.dir, name);
    if (name === 'pid' || name === 'worker.pid') {
      try { pid = positiveInt(readFileSync(full, 'utf8').trim()) || pid; } catch { /* ignore */ }
      continue;
    }
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      outputBytes += st.size;
      if (st.mtimeMs > (lastOutputAt || 0)) lastOutputAt = st.mtimeMs;
    } catch { /* ignore */ }
  }
  return { dirFound: true, outputBytes, lastOutputAt, pid };
}

function assessReviewRunLiveness(run, { root, at, startedAt, prevProbe = null, stuckMs, silenceMs, isProcessAlive = defaultIsProcessAlive } = {}) {
  const dirProbe = probeReviewRunWorkerDir(root, run);
  const pid = positiveInt(run?.pid ?? run?.workerPid ?? run?.worker_pid ?? dirProbe.pid);
  const processDead = Boolean(pid && isProcessAlive(pid) === false);

  const hubOutput = Number(run?.outputBytes ?? run?.output_bytes ?? run?.stdoutBytes ?? run?.stdout_bytes);
  const outputBytes = Math.max(dirProbe.outputBytes, Number.isFinite(hubOutput) && hubOutput > 0 ? hubOutput : 0);
  const mtimeUsable = Boolean(dirProbe.lastOutputAt && dirProbe.lastOutputAt <= at + 60_000);
  const prevBytes = Number(prevProbe?.outputBytes) || 0;
  const outputGrew = prevProbe ? outputBytes > prevBytes : (outputBytes > 0 && !mtimeUsable);

  let lastActivityAt = Number(prevProbe?.lastActivityAt) || 0;
  if (mtimeUsable && dirProbe.lastOutputAt > lastActivityAt) lastActivityAt = dirProbe.lastOutputAt;
  for (const field of [run?.heartbeatAt, run?.heartbeat_at, run?.lastOutputAt, run?.last_output_at, run?.lastActivityAt, run?.last_activity_at]) {
    const ts = Date.parse(field || '');
    if (Number.isFinite(ts) && ts > lastActivityAt) lastActivityAt = ts;
  }
  for (const field of [run?.updatedAt, run?.updated_at]) {
    const ts = Date.parse(field || '');
    if (Number.isFinite(ts) && ts > startedAt && ts > lastActivityAt) lastActivityAt = ts;
  }
  if (outputGrew && at > lastActivityAt) lastActivityAt = at;

  const nextProbe = { outputBytes, lastActivityAt: lastActivityAt || null, seenAt: at };
  const elapsed = at - startedAt;
  const silentMs = at - (lastActivityAt || startedAt);
  const stuck = elapsed >= stuckMs && (processDead || (!outputGrew && silentMs >= silenceMs));
  return { stuck, processDead, outputGrew, lastActivityAt: lastActivityAt || null, silentMs, probe: nextProbe };
}

const execFileAsync = promisify(execFile);
const readJson = (file, fallback) => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, file);
}

/** 读取自动释放占位的审计记录（按时间顺序返回最近 limit 条）。 */
export function readClaimReleaseAudit(root, limit = 50) {
  if (!root) return [];
  let raw;
  try { raw = readFileSync(path.join(root, CLAIM_RELEASE_AUDIT_FILE), 'utf8'); }
  catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows.slice(-limit);
}

function appendClaimReleaseAudit(root, record) {
  if (!root) return;
  const file = path.join(root, CLAIM_RELEASE_AUDIT_FILE);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    if (statSync(file).size > MAX_RELEASE_AUDIT_BYTES) {
      writeFileSync(file, readClaimReleaseAudit(root, 50).map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
    }
  } catch { /* 轮转失败不阻断巡检 */ }
}

function isoOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function delayMsBetween(startIso, endIso) {
  if (!startIso || !endIso) return null;
  const a = Date.parse(startIso);
  const b = Date.parse(endIso);
  return Number.isFinite(a) && Number.isFinite(b) ? Math.max(0, b - a) : null;
}

/** 读取全链路交接 4 时间点度量记录（按时间顺序返回最近 limit 条）。 */
export function readHandoffMetrics(root, limit = 50) {
  if (!root) return [];
  let raw;
  try { raw = readFileSync(path.join(root, HANDOFF_METRICS_FILE), 'utf8'); }
  catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows.slice(-limit);
}

function appendHandoffMetric(root, record) {
  if (!root) return;
  const file = path.join(root, HANDOFF_METRICS_FILE);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  try {
    if (statSync(file).size > MAX_HANDOFF_METRICS_BYTES) {
      writeFileSync(file, readHandoffMetrics(root, 100).map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
    }
  } catch { /* 轮转失败不阻断巡检 */ }
}

/** 从 Hub run 字段或 worker/runs/<runId>-<attempt>/stdout-*.log 提取 console-acp 续接档案 UUID。 */
export function resolveRunContinuationId(root, run) {
  for (const direct of [run?.continuationId, run?.session]) {
    if (typeof direct === 'string' && UUID_RE.test(direct.trim())) return direct.trim();
  }
  const runId = run?.id;
  if (!root || runId == null) return null;
  const runsDir = path.join(root, 'worker', 'runs');
  const prefix = `${runId}-`;
  let attempts = [];
  try {
    attempts = readdirSync(runsDir)
      .filter(name => name.startsWith(prefix))
      .map(name => {
        const suffix = name.slice(prefix.length);
        return /^[1-9][0-9]*$/.test(suffix) ? { attempt: Number(suffix), dir: path.join(runsDir, name) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.attempt - a.attempt);
  } catch { return null; }
  for (const { dir } of attempts) {
    let logs = [];
    try { logs = readdirSync(dir).filter(name => /^stdout-\d+\.log$/.test(name)).sort().reverse(); } catch { continue; }
    for (const file of logs) {
      let lines = [];
      try { lines = readFileSync(path.join(dir, file), 'utf8').split(/\r?\n/).reverse(); } catch { continue; }
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (typeof parsed?.session === 'string' && UUID_RE.test(parsed.session)) return parsed.session;
        } catch { /* ignore non-JSON line */ }
      }
    }
  }
  return null;
}

function buildPriorReviewClue(root, run, { round = 1, headSha = null, verdict = 'changes' } = {}) {
  if (!run) return null;
  const continuationId = resolveRunContinuationId(root, run);
  const rawSummary = String(run.summary ?? '').trim();
  const summary = rawSummary.length > MAX_PRIOR_SUMMARY_CHARS ? `${rawSummary.slice(0, MAX_PRIOR_SUMMARY_CHARS - 1)}…` : rawSummary;
  return {
    runId: run.id,
    round: Number(round) || 1,
    headSha: headSha || null,
    verdict,
    summary,
    ...(continuationId ? { continuationId } : {}),
  };
}

/** 读审计文件末尾 MAX_AUDIT_BYTES，丢掉可能被截断的第一行，逐行解析。读不到返回空数组。 */
export function readRecentAudit(file, { maxBytes = MAX_AUDIT_BYTES } = {}) {
  try {
    if (!existsSync(file)) return [];
    const text = readFileSync(file, 'utf8');
    const tail = text.length > maxBytes ? text.slice(text.length - maxBytes) : text;
    const lines = tail.split('\n');
    if (text.length > maxBytes) lines.shift();
    return lines.flatMap(line => { try { return line.trim() ? [JSON.parse(line)] : []; } catch { return []; } });
  } catch { return []; }
}

/**
 * 从审计记录里挑出「普通会话成功创建 PR」。审计里记的是命令（放行即视为执行），
 * 用 head 分支名去查 PR 号；缺 --head 的取不到分支，跳过（宁可漏，不错投）。
 */
export function findCreatedPrs(audit, { now = Date.now(), lookbackMs = LOOKBACK_MS } = {}) {
  const found = [];
  for (const entry of audit) {
    if (entry?.kind !== 'normal' || entry.decision !== 'allowed' || entry.toolKind !== 'execute') continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at) || now - at > lookbackMs) continue;
    const parsed = parsePrCreate(entry.command);
    if (!parsed) continue; // 缺 --head（或被审计截断）时 head 为 null，由巡检回退到命令 cd 目录或会话项目分支
    const cwd = parsed.cwd ? path.resolve(entry.project || process.cwd(), parsed.cwd) : null;
    found.push({ entryKey: `${entry.session}:${entry.toolCallId ?? entry.at}`, session: entry.session, project: entry.project ?? null, at: entry.at, head: parsed.head, repo: parsed.repo, base: parsed.base, ...(cwd ? { cwd } : {}) });
  }
  return found;
}

/** 最近一条 PR 描述里标了「无需独立审阅」的不投（例如只改台账的补登 PR 已由作者按纪律自行处理时可显式声明）。 */
export function skipReview(pr) {
  return /^\[skip-review\]/i.test(String(pr?.title ?? ''));
}

/** 可被「PR独立审阅」链接管的 PR：真实存在、开放、非草稿、没标 [skip-review]。
 *  与 skipReview 同一口径，判定集中在这里，登记入口与巡检不必各写一份。 */
export function reviewablePr(pr) {
  const number = Number(pr?.number);
  if (!Number.isSafeInteger(number) || number <= 0) return { ok: false, reason: '没查到这个 PR' };
  if (String(pr?.state ?? '').toUpperCase() !== 'OPEN') return { ok: false, reason: `PR 已是 ${pr?.state ?? '未知状态'}，无需审阅` };
  if (pr?.isDraft) return { ok: false, reason: '草稿 PR 不投递' };
  if (skipReview(pr)) return { ok: false, reason: '标题标了 [skip-review]，跳过' };
  return { ok: true, number };
}

/**
 * 后台/调度会话登记自己开的 PR 走审阅链（2026-12-04）：自动登记只读控制台权限审计里的
 * 「普通会话 gh pr create」，调度会话 worker 里开的 PR 不在其中，曾出现 PR 开了一小时没人审
 * （#652、#664 均为人工补登记）。这里提供同一个动作的最小可复用实现：
 * 按项目找审阅路由（远端须是该仓库）→ 查 PR 是否可登记 → 投该项目审阅规则的事件（按 PR+head 幂等）。
 * lookupPr({ repo, pr }) → { number, state, title, isDraft, headRefName, headSha }；postEvent(event) 投 Hub。
 * 不写巡检状态文件：审阅结论仍由开 PR 的会话自己看（它本来就在跟这条 PR），避免两个写者改同一份状态。
 */
const REPO_NOT_FOUND_RE = /Could not resolve to a Repository|repository.*not found|HTTP 404/i;
async function lookupWithRepoAliases(lookupPr, params) {
  const rawRepo = params?.repo ? String(params.repo).trim() : '';
  if (!rawRepo) return lookupPr(params);
  const candidates = [];
  for (const cand of [rawRepo, ...repoAliasesFor(rawRepo)]) {
    if (cand && !candidates.some(item => item.toLowerCase() === cand.toLowerCase())) candidates.push(cand);
  }
  let lastError;
  for (let i = 0; i < candidates.length; i += 1) {
    try {
      const found = await lookupPr({ ...params, repo: candidates[i] });
      return found && typeof found === 'object' && !found.repo ? { ...found, repo: candidates[i] } : found;
    } catch (error) {
      lastError = error;
      const msg = String(error?.stderr || error?.message || error || '');
      if (i + 1 < candidates.length && REPO_NOT_FOUND_RE.test(msg)) continue;
      throw error;
    }
  }
  throw lastError;
}

export async function registerPrForReview({ repo, pr, round = 1, session = null, project = null, rules = [], rereviewRound = 0, rereviewReason = null, repoOf = gitRepoOf, lookupPr, postEvent } = {}) {
  if (typeof lookupPr !== 'function' || typeof postEvent !== 'function') throw new Error('登记待审阅需要注入 lookupPr 与 postEvent');
  const route = await prRouteFor({ repo, project, rules, repoOf });
  if (!route.ok) return { registered: false, reason: route.reason };
  let found = null;
  try { found = await lookupWithRepoAliases(lookupPr, { repo, pr: Number(pr) }); }
  catch (error) { return { registered: false, reason: `查 PR 失败：${error.message}` }; }
  const verdict = reviewablePr(found);
  if (!verdict.ok) return { registered: false, reason: verdict.reason };
  const actualRepo = String(found?.repo || repo || '').trim();
  const event = buildReviewRequest({ repo: actualRepo, pr: verdict.number, branch: found.headRefName ?? null, headSha: found.headSha ?? '', session, project: route.project, round,
    rereviewRound, rereviewReason, type: route.route.reviewType, subject: route.route.subject(verdict.number) });
  const res = await postEvent(event);
  return { registered: true, repo: actualRepo, number: verdict.number, branch: found.headRefName ?? null, headSha: found.headSha ?? null, event: event.id, hubEventId: positiveInt(res?.event), round, rule: route.route.reviewRule, duplicate: Boolean(res?.duplicate) };
}

export function isSessionUnavailableError(error) {
  if (!error) return false;
  if (Number(error.status) === 404 || error.code === 'SESSION_NOT_FOUND') return true;
  const msg = String(error?.message || error || '');
  return /调度会话不存在|会话不存在|会话已关闭|会话已结束|会话处于异常状态|不可续接|session.*(?:not found|closed|unavailable)|返回\s*404/i.test(msg);
}

function readDiskConsoleSessions(root) {
  const result = { dirExists: false, count: 0, byId: new Map(), list: [] };
  if (!root) return result;
  const dir = path.join(root, 'console-sessions');
  if (!existsSync(dir)) return result;
  result.dirExists = true;
  let files = [];
  try { files = readdirSync(dir); } catch { return result; }
  for (const name of files) {
    if (!name.endsWith('.json') || name.endsWith('.hub.json') || name.endsWith('.workspace.json') || name.endsWith('.design-confirm.json')) continue;
    const id = name.slice(0, -5);
    if (!id || id.includes('.')) continue;
    const rec = readJson(path.join(dir, name), null);
    if (!rec || typeof rec !== 'object') continue;
    result.count += 1;
    let isActive = !rec.closedAt && !['closed', 'error'].includes(rec.endStatus) && rec.endStatus === 'active';
    const hub = readJson(path.join(dir, `${id}.hub.json`), null);
    if (hub && typeof hub === 'object') {
      if (hub.closed === true) isActive = false;
      else if (Number.isSafeInteger(hub.lastEventId) && hub.lastEventId > 0 && !rec.closedAt && !['closed', 'error'].includes(rec.endStatus)) isActive = true;
    }
    const entry = {
      id: rec.id || id,
      kind: rec.kind || 'scheduling',
      project: rec.project || null,
      status: isActive ? 'idle' : (rec.endStatus || 'closed'),
      isActive,
      updatedAt: rec.updatedAt || rec.createdAt || '',
      workerSession: rec.workerSession === true,
      workerParent: rec.workerParent || null,
    };
    result.byId.set(entry.id, entry);
    result.list.push(entry);
  }
  return result;
}

function readDagRunsFromDisk(root) {
  if (!root) return [];
  const dir = path.join(root, 'dag-runs');
  if (!existsSync(dir)) return [];
  const out = [];
  let names = [];
  try { names = readdirSync(dir); } catch { return []; }
  for (const name of names) {
    if (!name.endsWith('.json') || name.includes('-wake-')) continue;
    const rec = readJson(path.join(dir, name), null);
    if (!rec || typeof rec !== 'object' || rec.parentRunId) continue;
    out.push(rec);
  }
  return out;
}

function prUrlMatches(url, repo, number) {
  const m = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/i.exec(String(url ?? ''));
  if (!m || Number(m[2]) !== Number(number)) return false;
  return !repo || sameRepo(m[1], repo);
}

function dagRunMatchesPr(dagRun, item, projectPaths) {
  if (!dagRun || typeof dagRun !== 'object' || !item?.number) return false;
  const number = Number(item.number);
  const sameProj = !dagRun.project || !projectPaths.length || projectPaths.some(p => sameProjectPath(dagRun.project, p));
  for (const pr of Array.isArray(dagRun.prs) ? dagRun.prs : []) {
    if (!pr || typeof pr !== 'object') continue;
    if (prUrlMatches(pr.prUrl, item.repo, number)) return true;
    if (Number(pr.prNumber ?? pr.number) === number && (pr.repo ? sameRepo(pr.repo, item.repo) : sameProj)) return true;
    if (item.branch && pr.branch === item.branch && sameProj) return true;
  }
  for (const node of Object.values(dagRun.nodes || {})) {
    if (!node || typeof node !== 'object') continue;
    if (prUrlMatches(node.prUrl, item.repo, number)) return true;
    if (item.branch && node.branch === item.branch && sameProj) return true;
  }
  return false;
}

// 只按节点自身分支/PR 认定 DAG 拥有（补丁 PR 与手动关联 PR 仍由独立 PR 审阅链接管）。
function dagNodeMatchesPr(dagRun, item, projectPaths) {
  if (!dagRun || typeof dagRun !== 'object' || !item?.number) return false;
  const number = Number(item.number);
  const sameProj = !dagRun.project || !projectPaths.length || projectPaths.some(p => sameProjectPath(dagRun.project, p));
  for (const list of [dagRun.nodes, dagRun.publish?.nodes]) {
    for (const node of Object.values(list || {})) {
      if (!node || typeof node !== 'object') continue;
      if (prUrlMatches(node.prUrl, item.repo, number)) return true;
      if (item.branch && node.branch === item.branch && sameProj) return true;
    }
  }
  return false;
}

// DAG 节点分支命名（feat/dag-<runId>-<节点…>）：磁盘尚无该 PR 终态 DAG 记录时的兜底归属信号（#1222），
// 防止通用 PR 审阅链与 DAG·<project>·review 重复占位；若对应 DAG run 已明确终态，则开放 PR 回归独立审阅链。
const DAG_NODE_BRANCH_RE = /^feat\/dag-[a-z0-9]+-[a-z0-9-]+/i;
const DAG_TERMINAL_STATUSES = new Set(['done', 'cancelled', 'canceled', 'abandoned']);

// 进行中的根 DAG run 自己负责节点 PR 的审阅、返工与合并；独立 PR 审阅链不得并行接管同一节点 PR。
export function isDagOwnedPr(dagRuns, item, projectPaths = []) {
  if (!item?.number) return false;
  const list = Array.isArray(dagRuns) ? dagRuns : [];
  let matchedTerminal = false;
  for (const dagRun of list) {
    if (!dagRun?.status || !dagNodeMatchesPr(dagRun, item, projectPaths)) continue;
    if (!DAG_TERMINAL_STATUSES.has(String(dagRun.status))) return true;
    matchedTerminal = true;
  }
  return !matchedTerminal && DAG_NODE_BRANCH_RE.test(String(item?.branch ?? ''));
}

function readExactContinuationParent(root, sessionId) {
  if (!root || !sessionId) return null;
  const exact = readJson(path.join(root, 'console-worker-continuations', `${sessionId}.json`), null);
  if (exact?.scheduling === true && typeof exact.parentSession === 'string' && exact.parentSession.trim()) {
    return exact.parentSession.trim();
  }
  return null;
}

function createSessionLookupCache(root) {
  let disk = null;
  let continuationIndex = null;
  const getDisk = () => (disk ||= readDiskConsoleSessions(root));
  const getContinuationParent = sessionId => {
    if (!root || !sessionId) return null;
    if (continuationIndex !== null) return continuationIndex.get(sessionId) || null;
    const exact = readExactContinuationParent(root, sessionId);
    if (exact) return exact;
    continuationIndex = new Map();
    const dir = path.join(root, 'console-worker-continuations');
    if (existsSync(dir)) {
      let names = [];
      try { names = readdirSync(dir); } catch { names = []; }
      for (const name of names) {
        if (!name.endsWith('.json') || name.endsWith('.failure.json')) continue;
        const saved = readJson(path.join(dir, name), null);
        if (!saved || saved.scheduling !== true || typeof saved.parentSession !== 'string' || !saved.parentSession.trim()) continue;
        const parent = saved.parentSession.trim();
        const stem = name.slice(0, -5);
        if (stem && !continuationIndex.has(stem)) continuationIndex.set(stem, parent);
        if (saved.session?.sessionId && !continuationIndex.has(saved.session.sessionId)) continuationIndex.set(saved.session.sessionId, parent);
        if (saved.workerSessionId && !continuationIndex.has(saved.workerSessionId)) continuationIndex.set(saved.workerSessionId, parent);
      }
    }
    return continuationIndex.get(sessionId) || null;
  };
  return { getDisk, getContinuationParent };
}

function findWorkerContinuationParent(root, sessionId, cache = null) {
  if (!root || !sessionId) return null;
  if (cache) return cache.getContinuationParent(sessionId);
  const exact = readExactContinuationParent(root, sessionId);
  if (exact) return exact;
  const dir = path.join(root, 'console-worker-continuations');
  if (!existsSync(dir)) return null;
  let names = [];
  try { names = readdirSync(dir); } catch { return null; }
  for (const name of names) {
    if (!name.endsWith('.json') || name.endsWith('.failure.json')) continue;
    const saved = readJson(path.join(dir, name), null);
    if (!saved || saved.scheduling !== true || typeof saved.parentSession !== 'string' || !saved.parentSession.trim()) continue;
    if (saved.session?.sessionId === sessionId || saved.workerSessionId === sessionId) return saved.parentSession.trim();
  }
  return null;
}

function isLikelyWorkerSession(root, sessionId, liveSessions = null, cache = null) {
  if (!sessionId) return false;
  if (readExactContinuationParent(root, sessionId)) return true;
  const disk = cache ? cache.getDisk() : readDiskConsoleSessions(root);
  if (disk.byId.has(sessionId)) {
    const rec = disk.byId.get(sessionId);
    return Boolean(rec.workerSession);
  }
  if (Array.isArray(liveSessions)) {
    const live = liveSessions.find(s => s?.id === sessionId);
    if (live?.workerSession || live?.workerParent) return true;
    if (live && disk.count > 0 && live.kind === 'normal' && live.taskTitleLocked) return true;
    if (!live && disk.count > 0) return true;
  } else if (disk.count > 0) {
    return true;
  }
  return Boolean(findWorkerContinuationParent(root, sessionId, cache));
}

/**
 * 作者会话不存在/不可用时的回落解析（#1058，供 #1055 复用）：
 * 注：仅用于登记/作者归属解析；回传投递不再用其结果向调度会话发聊天（见 deliverWake 收窄策略）。
 * 优先 PR 所属 DAG 的 authorizationBasis.sessionId（存活时）；否则回落项目活跃调度会话（按最近更新优先）。
 */
export async function resolveFallbackSchedulingSession({
  root = null, item = {}, sessions = null, dagRuns = null, rootOf = null, excludeSessionId = null, cache = null,
} = {}) {
  const projectPaths = [];
  if (item?.project) {
    projectPaths.push(item.project);
    if (typeof rootOf === 'function') {
      try {
        const mainDir = await rootOf(item.project);
        if (mainDir && !projectPaths.some(p => sameProjectPath(p, mainDir))) projectPaths.push(mainDir);
      } catch { /* 非 worktree 忽略 */ }
    }
  }
  const hasLive = Array.isArray(sessions);
  const disk = !hasLive ? (cache ? cache.getDisk() : readDiskConsoleSessions(root)) : null;
  const pool = hasLive ? sessions : (disk?.list || []);
  const activeScheduling = pool.filter(s => {
    if (!s || !s.id || s.id === excludeSessionId) return false;
    if ((s.kind || 'scheduling') !== 'scheduling') return false;
    if (s.workerSession === true) return false;
    if (hasLive) return !['closing', 'closed', 'error'].includes(s.status);
    return s.isActive === true;
  });
  const hasActiveIndex = hasLive || Boolean(disk?.count > 0);
  const activeIds = new Set(activeScheduling.map(s => s.id));
  const knownInactiveIds = new Set(
    pool.filter(s => s?.id && !activeIds.has(s.id) && (hasLive ? ['closing', 'closed', 'error'].includes(s.status) : s.isActive === false)).map(s => s.id),
  );

  // 优先级 1：PR 所属 DAG 的 authorizationBasis.sessionId
  const runsList = Array.isArray(dagRuns) ? dagRuns : readDagRunsFromDisk(root);
  const matchedDags = runsList
    .filter(dag => dagRunMatchesPr(dag, item, projectPaths))
    .sort((a, b) => String(b?.updatedAt || b?.createdAt || '').localeCompare(String(a?.updatedAt || a?.createdAt || '')));
  for (const dag of matchedDags) {
    const authSid = String(dag?.publish?.authorizationBasis?.sessionId || '').trim();
    if (!authSid || authSid === excludeSessionId) continue;
    if (knownInactiveIds.has(authSid)) continue;
    if (hasActiveIndex && !activeIds.has(authSid)) continue;
    return { sessionId: authSid, source: 'dag-authorization' };
  }

  // 优先级 2：同项目活跃调度会话（按 updatedAt 降序）
  const sameProjectActive = activeScheduling
    .filter(s => !projectPaths.length || projectPaths.some(p => sameProjectPath(s.project, p)))
    .sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  if (sameProjectActive.length) {
    return { sessionId: sameProjectActive[0].id, source: 'project-scheduling-session' };
  }
  return null;
}

/**
 * 解析 PR 登记的作者会话（#1058）：
 * 从调度轮（worker 会话）发起的登记或审计条目，自动解析为控制台调度会话 ID，不把临时 worker 会话记成作者。
 */
export async function resolveAuthorSession({
  root = null, session = null, project = null, sessions = null, dagRuns = null, repo = null, pr = null, branch = null, rootOf = null, entry = null, cache = null,
} = {}) {
  const explicitParent = String(entry?.workerParent || entry?.parentSession || '').trim();
  if (explicitParent) return { session: explicitParent, resolvedFromWorker: true, source: 'audit-parent' };
  const raw = String(session || '').trim() || null;
  if (!raw) return { session: null, resolvedFromWorker: false, source: 'missing' };

  const contParent = findWorkerContinuationParent(root, raw, cache);
  if (contParent) return { session: contParent, resolvedFromWorker: true, source: 'worker-continuation' };

  const disk = cache ? cache.getDisk() : readDiskConsoleSessions(root);
  if (disk.byId.has(raw)) {
    const archived = disk.byId.get(raw);
    if (archived.workerSession && archived.workerParent) {
      return { session: archived.workerParent, resolvedFromWorker: true, source: 'session-archive-parent' };
    }
    return { session: raw, resolvedFromWorker: false, source: 'console-session-archive' };
  }
  if (Array.isArray(sessions)) {
    const live = sessions.find(s => s?.id === raw);
    if (live?.workerParent) return { session: live.workerParent, resolvedFromWorker: true, source: 'live-worker-parent' };
    if (live && !live.workerSession && !(disk.count > 0 && live.kind === 'normal' && live.taskTitleLocked)) {
      return { session: raw, resolvedFromWorker: false, source: 'live-session' };
    }
  }
  const suspectWorker = Boolean(entry?.workerSession || entry?.workerScheduling || disk.count > 0 || Array.isArray(sessions));
  if (suspectWorker) {
    const fallback = await resolveFallbackSchedulingSession({
      root, item: { project, repo, number: pr, branch }, sessions, dagRuns, rootOf, excludeSessionId: raw, cache,
    });
    if (fallback?.sessionId) {
      return { session: fallback.sessionId, resolvedFromWorker: true, source: fallback.source };
    }
  }
  return { session: raw, resolvedFromWorker: false, source: 'direct' };
}

/** 在巡检跟踪表里查找同一仓库（含新旧等价别名与大小写变体）同一分支的既有状态键，保持更名瞬间状态连续。
 *  project 仅用于历史裸 #branch 键的归属核对（#1500）：裸键必须证实条目 repo/project 与查询一致才允许命中，
 *  否则 A 仓的 #branch 会把 B 仓同名分支的登记短路掉。 */
export function findTrackedPrKey(prs, repo, branch, project = null) {
  if (!prs || typeof prs !== 'object' || !branch) return null;
  const canonical = canonicalizeRepo(repo);
  if (canonical) {
    for (const alias of repoAliasesFor(canonical)) {
      if (`${alias}#${branch}` in prs) return `${alias}#${branch}`;
    }
  }
  for (const [key, item] of Object.entries(prs)) {
    const sep = key.indexOf('#');
    if (sep < 0 || key.slice(sep + 1) !== branch) continue;
    const keyRepo = key.slice(0, sep);
    if (keyRepo) {
      if (canonical && (sameRepo(keyRepo, canonical) || sameRepo(item?.repo, canonical))) return key;
      continue;
    }
    // 历史裸 #branch 键：先核对条目实际仓库，再核对项目路径，均无法证实则不命中。
    if (canonical) {
      if (sameRepo(item?.repo || '', canonical)) return key;
      continue;
    }
    if (item?.repo) continue;
    if (item?.project && !sameProjectPath(item.project, project)) continue;
    return key;
  }
  return null;
}

/** 在巡检跟踪表里按「仓库 + PR 号」查重，避免无 repo 键或分支名差异导致重复条目。 */
export function findTrackedPrByNumber(prs, repo, number) {
  const num = positiveInt(number);
  if (!prs || typeof prs !== 'object' || !num) return null;
  let fallbackKey = null;
  for (const [key, item] of Object.entries(prs)) {
    if (Number(item?.number) !== num) continue;
    const keyRepo = key.includes('#') ? key.slice(0, key.indexOf('#')) : '';
    const itemRepo = item?.repo || keyRepo || null;
    if (repo && itemRepo && !sameRepo(itemRepo, repo)) continue;
    if (!key.startsWith('#')) return key;
    fallbackKey ||= key;
  }
  return fallbackKey;
}

/** 清理跟踪表里与有 repo 键指向同一 PR 的无 repo 重复条目（#<branch>），保留更完整的状态与有效作者会话。 */
export function dedupeTrackedPrs(prs, { root = null, sessions = null, cache = null } = {}) {
  if (!prs || typeof prs !== 'object') return prs;
  const entries = Object.entries(prs);
  const qualified = entries.filter(([key]) => !key.startsWith('#') && key.includes('#'));
  const lookupCache = root ? (cache || createSessionLookupCache(root)) : null;
  for (const [bareKey, bareItem] of entries) {
    if (!bareKey.startsWith('#') || !bareItem || typeof bareItem !== 'object') continue;
    const bareBranch = bareKey.slice(1);
    const match = qualified.find(([qKey, qItem]) => {
      if (!qItem || typeof qItem !== 'object') return false;
      const sep = qKey.indexOf('#');
      const qRepo = qKey.slice(0, sep) || qItem.repo;
      const qBranch = qKey.slice(sep + 1) || qItem.branch;
      const sameNum = bareItem.number && qItem.number && Number(bareItem.number) === Number(qItem.number);
      const sameBr = bareBranch && qBranch && bareBranch === qBranch;
      if (!sameNum && !sameBr) return false;
      return !bareItem.repo || !qRepo || sameRepo(bareItem.repo, qRepo);
    });
    if (!match) continue;
    const [qKey, qItem] = match;
    let resolvedSession = qItem.session || bareItem.session || null;
    if (qItem.session !== bareItem.session) {
      const qSessionBad = !qItem.session || (root && isLikelyWorkerSession(root, qItem.session, sessions, lookupCache));
      const bareSessionGood = Boolean(bareItem.session) && !(root && isLikelyWorkerSession(root, bareItem.session, sessions, lookupCache));
      if (qSessionBad && bareSessionGood) resolvedSession = bareItem.session;
    }
    prs[qKey] = {
      ...bareItem,
      ...qItem,
      repo: qItem.repo || bareItem.repo || qKey.slice(0, qKey.indexOf('#')) || null,
      round: Math.max(Number(qItem.round) || 1, Number(bareItem.round) || 1),
      done: Boolean(qItem.done || bareItem.done),
      stuck: Boolean(qItem.stuck || bareItem.stuck),
      reviewHead: realHeadSha(qItem.reviewHead) || realHeadSha(bareItem.reviewHead) || null,
      lastReviewedHead: realHeadSha(qItem.lastReviewedHead) || realHeadSha(bareItem.lastReviewedHead) || undefined,
      reviewHeadPending: (qItem.reviewHeadPending || bareItem.reviewHeadPending) && !(realHeadSha(qItem.reviewHead) || realHeadSha(bareItem.reviewHead)) ? true : undefined,
      overLimitReviewHead: qItem.overLimitReviewHead || bareItem.overLimitReviewHead || undefined,
      overLimitReviewActive: Boolean(qItem.overLimitReviewActive || bareItem.overLimitReviewActive) || undefined,
      overLimitStopped: Boolean(qItem.overLimitStopped || bareItem.overLimitStopped) || undefined,
      minTier: (qItem.minTier || bareItem.minTier) ? maxPrTier(qItem.minTier || 'light', bareItem.minTier || 'light') : undefined,
      reworkTier: (qItem.reworkTier || bareItem.reworkTier) ? maxPrTier(qItem.reworkTier || 'light', bareItem.reworkTier || 'light') : undefined,
      escalationRound: Math.max(Number(qItem.escalationRound) || 0, Number(bareItem.escalationRound) || 0) || undefined,
      priorReview: qItem.priorReview || bareItem.priorReview || undefined,
      ...(qItem.pendingWake || bareItem.pendingWake
        ? { pendingWake: { ...bareItem.pendingWake, ...qItem.pendingWake } }
        : {}),
      session: resolvedSession,
    };
    for (const optKey of ['lastReviewedHead', 'reviewHeadPending', 'overLimitReviewHead', 'overLimitReviewActive', 'overLimitStopped', 'minTier', 'reworkTier', 'escalationRound', 'priorReview']) {
      if (prs[qKey][optKey] === undefined) delete prs[qKey][optKey];
    }
    delete prs[bareKey];
  }
  return prs;
}

/**
 * CLI 登记成功后把 PR 写进巡检跟踪表（与巡检自登记的条目同形）。
 * 不写的话，审阅出 CHANGES 时巡检回传循环认不出这条 run（「不是本巡检登记的 PR，不插手」），
 * 返工永远不会被串上——2026-12-07 PR #701 实证：round 1 CHANGES 后卡死一夜。
 */
const reviewEventId = event => (typeof event?.id === 'string' && event.id ? event.id : null);

function appendUniqueCapped(list, value, cap = 30) {
  const out = (Array.isArray(list) ? list : []).filter(v => v !== undefined && v !== null && v !== '');
  if (value !== undefined && value !== null && value !== '') {
    const filtered = out.filter(v => String(v) !== String(value));
    filtered.push(value);
    return filtered.slice(-cap);
  }
  return out.slice(-cap);
}

// 统一追踪表写入逻辑：CLI 登记、普通会话直接送审、巡检补登共用同一份合并口径，避免多入口各写一套状态。
function upsertTrackedPrEntry(state, { repo, pr, branch, session = null, project = null, round = 1, headSha = null, eventId = null, hubEventId = null, runId = null, at = Date.now(), keyOverride = null } = {}, root = null) {
  state.prs ||= {};
  // 状态键保留发现时的仓库字面（更名前后状态连续由 sameRepo/别名匹配保证）；
  // #1500 的关键是已知仓库时禁止写裸 #branch 键，避免跨仓同名分支互撞。
  const rawRepo = String(repo || '').trim();
  const existingKey = findTrackedPrKey(state.prs, rawRepo, branch, project) || findTrackedPrByNumber(state.prs, rawRepo, pr);
  const validHead = realHeadSha(headSha);
  const numHubEventId = positiveInt(hubEventId);
  const numRunId = positiveInt(runId);
  const eventIdText = typeof eventId === 'string' && eventId.trim() ? eventId.trim() : null;

  if (existingKey && state.prs[existingKey]?.number === Number(pr)) {
    const existing = state.prs[existingKey];
    const mainProject = normalizePrProject(existing.project || project);
    const nextKey = rawRepo && existingKey.startsWith('#') ? `${rawRepo}#${branch}` : existingKey;
    if (nextKey !== existingKey) delete state.prs[existingKey];
    const next = {
      ...existing,
      number: Number(pr),
      repo: rawRepo || existing.repo || null,
      project: mainProject,
      branch: existing.branch || branch,
      ...(session && (!existing.session || (nextKey === existingKey && root && isLikelyWorkerSession(root, existing.session))) ? { session } : {}),
      ...(validHead ? { head: validHead, ...(realHeadSha(existing.reviewHead) ? {} : { reviewHead: validHead }) } : {}),
      ...(eventIdText ? { eventId: eventIdText, eventIds: appendUniqueCapped(existing.eventIds, eventIdText) } : {}),
      ...(numHubEventId ? { hubEventId: numHubEventId, hubEventIds: appendUniqueCapped(existing.hubEventIds, numHubEventId) } : {}),
      ...(numRunId ? { runId: numRunId, reviewRunIds: appendUniqueCapped(existing.reviewRunIds, numRunId) } : {}),
    };
    state.prs[nextKey] = next;
    return nextKey;
  }

  const key = keyOverride || existingKey || `${rawRepo}#${branch}`;
  state.prs[key] = {
    number: Number(pr), repo: rawRepo || null, session, project: normalizePrProject(project), branch, round, at,
    ...(validHead ? { head: validHead, reviewHead: validHead, lastReviewedHead: validHead } : {}),
    ...(eventIdText ? { eventId: eventIdText, eventIds: [eventIdText] } : {}),
    ...(numHubEventId ? { hubEventId: numHubEventId, hubEventIds: [numHubEventId] } : {}),
    ...(numRunId ? { runId: numRunId, reviewRunIds: [numRunId] } : {}),
  };
  dedupeTrackedPrs(state.prs, { root });
  return key;
}

export function recordRegisteredPr(root, { repo, pr, branch, session = null, project = null, round = 1, headSha = null, eventId = null, hubEventId = null, runId = null, at = Date.now() } = {}) {
  if (!root || !branch || !Number.isSafeInteger(Number(pr))) return false;
  const stateFile = path.join(root, SWEEP_STATE_FILE);
  const state = readJson(stateFile, { prs: {}, reported: {} });
  state.prs ||= {};
  upsertTrackedPrEntry(state, { repo, pr, branch, session, project, round, headSha, eventId, hubEventId, runId, at }, root);
  writeJsonAtomic(stateFile, state);
  return true;
}

/**
 * 普通会话开 PR 后直接送审的装配（与 defaultReviewDispatch 同接口）：投递审阅事件的同一轮内同步写入追踪表，
 * 消除「1–2 分钟快合并在下次 5 分钟巡检补登前完结而永久丢回传」的盲区。
 */
/**
 * PRD R5/#1501：主线对账回调的安全包装。fact = { number, repo, state, verified, project, session }：
 * state 认 MERGED/CLOSED（大小写不敏感），其余（含 GitHub 不可用/查询报错）归一为 state:null、verified:false
 * （对账端只记 unknown，绝不虚报终态、不覆盖已有可信状态）。回调缺失返回 null；回调抛错/超时一律吞掉——
 * 对账失败绝不阻断或弄崩审阅主链路。支持单条 fact 或数组批量。
 */
export function createPrFactNotifier(reconcilePrFacts) {
  if (typeof reconcilePrFacts !== 'function') return null;
  return async payload => {
    const facts = Array.isArray(payload) ? payload : [payload];
    for (const raw of facts) {
      if (!raw || typeof raw !== 'object') continue;
      const state = String(raw.state ?? '').toUpperCase();
      const fact = {
        number: raw.number,
        repo: raw.repo ?? null,
        state: ['MERGED', 'CLOSED'].includes(state) ? state : null,
        verified: raw.verified === true && ['MERGED', 'CLOSED'].includes(state),
        project: raw.project ?? null,
        session: raw.session ?? null,
      };
      try { await reconcilePrFacts(fact); } catch { /* 对账异常只弃本轮事实，审阅链照常 */ }
    }
  };
}

function defaultConsoleBase(root, explicitBase = null) {
  if (explicitBase) return explicitBase;
  const runtimeRoot = process.env.AGENT_AUTOLOOP_HOME;
  if (!runtimeRoot || path.resolve(root) !== path.resolve(runtimeRoot)) return null;
  const argIndex = process.argv.indexOf('--console');
  return argIndex >= 0 && process.argv[argIndex + 1]
    ? process.argv[argIndex + 1]
    : process.env.AUTOLOOP_CONSOLE_URL || `http://127.0.0.1:${process.env.AUTOLOOP_CONSOLE_PORT || 50761}`;
}

function createConsolePrFactReconciler(root, { consoleBase = null, fetchImpl = globalThis.fetch } = {}) {
  const base = defaultConsoleBase(root, consoleBase);
  if (!base || typeof fetchImpl !== 'function') return null;
  let origin;
  try {
    const url = new URL(base);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') return null;
    origin = url.origin;
  } catch { return null; }
  return async fact => {
    if (!fact?.session) return;
    const response = await fetchImpl(`${origin}/api/scheduling-sessions/${encodeURIComponent(fact.session)}/mission/reconcile`, {
      method: 'POST',
      headers: { 'x-console-request': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ facts: [fact], project: fact.project ?? null }),
      signal: AbortSignal.timeout(5000),
    });
    if (!response?.ok) throw new Error(`控制台主线对账返回 ${response?.status || 'unknown'}`);
  };
}

export function createConsoleReviewDispatch(config, { lookupPr = null, readRules = null, reconcilePrFacts = null, log = line => console.error(line) } = {}) {
  const notifyPrFact = createPrFactNotifier(reconcilePrFacts);
  const doLookupPr = lookupPr || (async ({ target, repo, cwd }) => {
    const ghArgs = ['pr', 'view', ...(target ? [String(target)] : []), '--json', 'number,headRefOid,headRefName,title,url', ...(repo ? ['--repo', repo] : [])];
    const safeCwd = cwd && existsSync(cwd) ? cwd : (config?.root && existsSync(config.root) ? config.root : process.cwd());
    const { stdout } = await execFileAsync(resolveGhExecutable(process.env), ghArgs, { cwd: safeCwd, timeout: 30000, maxBuffer: 1024 * 1024 });
    const pr = JSON.parse(String(stdout || '{}'));
    const match = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(String(pr.url || ''));
    return pr?.number ? { number: pr.number, headSha: pr.headRefOid, headRefName: pr.headRefName, title: pr.title, repo: match ? match[1] : repo || null } : null;
  });
  const doReadRules = readRules || (async () => {
    try { return JSON.parse(readFileSync(config.rulesFile || path.join(config.root, 'rules.json'), 'utf8')).rules || []; }
    catch { return []; }
  });
  return {
    // PRD R5/#1501：查 PR 时若已带出核实终态（MERGED/CLOSED），顺带把已核验事实交给主线对账；
    // CLOSED 明确按 CLOSED 传，绝不当 MERGED；查询报错按原契约抛出，不虚报任何事实。
    lookupPr: async query => {
      const pr = await doLookupPr(query);
      const state = String(pr?.state ?? '').toUpperCase();
      if (pr?.number && notifyPrFact && ['MERGED', 'CLOSED'].includes(state)) {
        await notifyPrFact({
          number: pr.number, repo: pr.repo || query?.repo || null, state, verified: true,
          project: query?.project ?? query?.cwd ?? null, session: query?.session ?? null,
        });
      }
      return pr;
    },
    readRules: doReadRules,
    // 安全包装后的对账回调（缺失为 null）：server/巡检入口可直接把它作为 createPrReviewSweeper 的 reconcilePrFacts 复用。
    reconcilePrFacts: notifyPrFact,
    post: async event => {
      const res = await postReviewRequestEvent(config, event);
      try {
        const detail = typeof event?.detail === 'string' ? JSON.parse(event.detail) : (event?.detail || {});
        if (detail?.pr && detail?.branch) {
          recordRegisteredPr(config.root, {
            repo: detail.repo || null, pr: detail.pr, branch: detail.branch,
            session: detail.authorSession || null, project: detail.project || null, round: detail.round || 1,
            headSha: detail.headSha || null, eventId: event.id || null, hubEventId: positiveInt(res?.event),
          });
        }
      } catch (error) { log(`[review-dispatch] 审阅事件已投递，但追踪表同步写入失败：${error.message}`); }
      return res;
    },
  };
}

/** 巡检落盘前合并运行期间外部（登记 CLI）写入的条目，避免整文件覆写把别人的登记抹掉，并消除无 repo 重复条目。 */
export function mergeExternalTables(state, onDisk) {
  if (!onDisk || typeof onDisk !== 'object') return state;
  for (const table of ['prs', 'reported']) {
    state[table] ||= {};
    for (const [key, value] of Object.entries(onDisk[table] || {})) if (!(key in state[table])) state[table][key] = value;
  }
  dedupeTrackedPrs(state.prs);
  return state;
}

/** 项目目录 git remote origin → owner/name；读不到返回 null。 */
export async function gitRepoOf(project) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'remote', 'get-url', 'origin'], { timeout: 10000 });
  return repoFromRemote(stdout);
}

/**
 * PR → 所在项目的审阅路由（会话自动登记、登记 CLI、巡检同一口径）：
 * 项目远端必须就是 PR 仓库（防拿错仓库审阅），且项目已接入审阅规则。
 */
export async function prRouteFor({ repo, project, rules, repoOf = gitRepoOf, rootOf = gitMainCheckout }) {
  if (!repo) return { ok: false, reason: '缺少 PR 仓库' };
  let projectRepo = null;
  try { projectRepo = await repoOf(project); } catch { projectRepo = null; }
  if (!sameRepo(projectRepo, repo)) return { ok: false, reason: `项目 ${project || '?'} 的远端（${projectRepo || '未知'}）不是 ${repo}，不登记（防拿错仓库审阅）` };
  // 在项目的 worktree 里开的 PR：规则按主 checkout 登记，回退到主 checkout 再找
  let mainProject = project;
  try { mainProject = await rootOf(project) || project; } catch { /* 非 Git 目录保留原值 */ }
  const route = resolvePrRoute(rules, project) || resolvePrRoute(rules, mainProject);
  if (!route) return { ok: false, reason: `项目 ${project} 尚未接入审阅规则（在管理后台保存一次平台配置即可接入）` };
  return { ok: true, route, project: mainProject };
}

// git 返回 realpath（macOS 上 /var → /private/var），映射回调用方路径里的符号链接前缀，避免与未解析路径比较时误判。
function logicalPathForReal(realTarget, referencePath) {
  let realRef;
  try { realRef = realpathSync(referencePath); } catch { return realTarget; }
  const absSegs = path.resolve(referencePath).split(path.sep).filter(Boolean);
  const realSegs = path.resolve(realRef).split(path.sep).filter(Boolean);
  let prefix = 0;
  while (prefix < absSegs.length && prefix < realSegs.length && absSegs[prefix] === realSegs[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < absSegs.length - prefix && suffix < realSegs.length - prefix
    && absSegs[absSegs.length - 1 - suffix] === realSegs[realSegs.length - 1 - suffix]) suffix += 1;
  const logicalHead = path.join(path.sep, ...absSegs.slice(0, absSegs.length - suffix));
  const realHead = path.join(path.sep, ...realSegs.slice(0, realSegs.length - suffix));
  let logicalTarget = realTarget;
  if (realTarget === realHead) logicalTarget = logicalHead;
  else if (realTarget.startsWith(realHead + path.sep)) logicalTarget = path.join(logicalHead, realTarget.slice(realHead.length + 1));
  // 子进程 process.cwd() 可能已是 realpath：若落在临时目录内，沿用 tmpdir() 的前缀写法（如 /var 而非 /private/var）。
  try {
    const tmpLogical = path.resolve(tmpdir());
    const tmpReal = realpathSync(tmpLogical);
    if (logicalTarget === tmpReal || logicalTarget.startsWith(tmpReal + path.sep)) {
      return logicalTarget === tmpReal ? tmpLogical : path.join(tmpLogical, logicalTarget.slice(tmpReal.length + 1));
    }
  } catch { /* 临时目录不可读时保留原结果 */ }
  return logicalTarget;
}

/** 同步登记入口共用的项目归一；非 Git 目录或无法识别主 checkout 时保留原值。 */
export function normalizePrProject(project) {
  if (typeof project !== 'string' || !path.isAbsolute(project)) return project;
  try {
    const common = execFileSync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    return common && path.basename(common) === '.git' ? logicalPathForReal(path.dirname(common), project) : project;
  } catch { return project; }
}

/** worktree → 主 checkout 目录（git common dir 的上一级）；读不到返回 null。 */
export async function gitMainCheckout(project) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10000 });
  const common = stdout.trim();
  return common && path.basename(common) === '.git' ? logicalPathForReal(path.dirname(common), project) : null;
}

// 调度会话只接「链停手且没有可用普通作者会话接手」的窄口接力；其余结论不再往调度会话塞模型任务。
export const SCHEDULING_HANDOFF_WAKE_VERDICTS = new Set(['blocked', 'over-limit-changes', 'escalate-capped', 'review-stuck', 'merge-stuck']);

/**
 * 巡检依赖全部可注入：
 * - readAudit()：审计记录；
 * - lookupPr({ repo, head, project })：按分支查 open PR；
 * - lookupPrState({ repo, pr, project })：按编号核实 PR 状态；
 * - readRules()：中台规则（按 PR 所在项目找该项目的审阅/返工规则）；
 * - repoOf(project)：项目目录 git remote origin 的 owner/name；与 PR 仓库不一致不登记（防拿错仓库审阅）；
 * - postEvent(event)：向 Hub 投事件；
 * - readRuns()：Hub 状态里的 runs；
 * - readCards()：Hub 状态里的 cards（用于 card.answered 续跑 run 追溯原 PR）；
 * - listSessions()：控制台活跃会话列表（用于会话类型/状态识别与登记作者归属解析；回传不再回落调度会话聊天）；
 * - readDagRuns()：DAG 根 run 列表（用于作者归属解析，以及跳过已由 DAG 节点审阅负责的 PR）；
 * - wake(sessionId, text, { eventId, retry })：按稳定投递键唤醒作者会话；
 * - ensureWakeMarker({ repo, pr, verdict, body })：确认此结论的标记存在，缺失才追加。
 */
export function createPrReviewSweeper({
  root, readAudit, lookupPr: rawLookupPr, resolveBranch = async () => null, readRules, repoOf = gitRepoOf, rootOf = gitMainCheckout, postEvent: rawPostEvent, readRuns: rawReadRuns, readCards: rawReadCards = async () => [], listSessions = null, readDagRuns = null, wake, now = () => Date.now(), log = console.log,
  // 僵死审阅轮次自愈（#790 / #823）与终态真实持有者即时释放（#938）：取消卡住的 run、查询并按真实 holder 释放占位。
  cancelRun: rawCancelRun = null, releaseClaim: rawReleaseClaim = null, inspectClaim: rawInspectClaim = null, findRun: rawFindRun = null, lookupPrState: rawLookupPrState = null, ensureWakeMarker: rawEnsureWakeMarker = null, readEvent: rawReadEvent = null, readRuleRuns: rawReadRuleRuns = null,
  stuckReviewMs = null, reviewSilenceMs = null, isProcessAlive = defaultIsProcessAlive,
  // PRD R5/#1501：可选主线对账回调 reconcilePrFacts(fact)，fact = { number, repo, state, verified, project, session }。
  // 仅在按 GitHub/Hub 实核 PR 真值后调用：MERGED/CLOSED 传核实终态（verified:true），核实失败传 state:null、verified:false。
  // 严格 repo+PR+project 边界（project 取被跟踪项自己的归属项目）；回调异常/缺失不阻断审阅主链路。
  reconcilePrFacts = null,
  // 边沿触发场景传入快照首次观测到终态的时间点（ISO），与 runFinishedAt / nextEnqueuedAt / nextClaimedAt 组成 4 时间点交接度量。
  edgeObservedAt = null,
  consoleBase = null, fetchImpl = globalThis.fetch,
} = {}) {
  if (!root) throw new Error('PR 审阅巡检需要运行目录');
  const stateFile = path.join(root, SWEEP_STATE_FILE);

  async function sweep() {
    const wallStart = Date.now();
    const requestCounts = { hub: 0, github: 0 };
    const wrapHub = fn => (typeof fn === 'function' ? (...args) => { requestCounts.hub += 1; return fn(...args); } : fn);
    const wrapGh = fn => (typeof fn === 'function' ? (...args) => { requestCounts.github += 1; return fn(...args); } : fn);
    const lookupPr = wrapGh(rawLookupPr);
    const lookupPrState = wrapGh(rawLookupPrState);
    const ensureWakeMarker = wrapGh(rawEnsureWakeMarker);
    const inspectClaim = wrapGh(rawInspectClaim);
    const releaseClaim = wrapGh(rawReleaseClaim);
    const postEvent = wrapHub(rawPostEvent);
    const readRuns = wrapHub(rawReadRuns);
    const readCards = wrapHub(rawReadCards);
    const cancelRun = wrapHub(rawCancelRun);
    const findRun = wrapHub(rawFindRun);
    const readEvent = wrapHub(rawReadEvent);
    const readRuleRuns = wrapHub(rawReadRuleRuns);

    const handoffs = [];
    const result = { requested: [], reported: [], reworked: [], escalated: [], skippedDag: [], healed: [], releasedClaims: [], unparsed: [], reconciled: [], errors: [] };
    const cancelledRunIds = new Set();
    const effectiveStuckMs = resolveStuckReviewMs(stuckReviewMs);
    const effectiveSilenceMs = resolveReviewSilenceMs(reviewSilenceMs, effectiveStuckMs);
    const state = readJson(stateFile, { prs: {}, reported: {} });
    state.prs ||= {}; state.reported ||= {}; state.resolved ||= {}; state.unrouted ||= {}; state.runProbes ||= {}; state.pendingHandoffs ||= {};
    const at = now();
    const isoAt = new Date(at).toISOString();
    const observedIso = isoOrNull(edgeObservedAt) || isoAt;
    const recordHandoffEnqueued = (item, { kind, sourceRun = null, event = null, response = null } = {}) => {
      if (!item || !event?.id) return;
      const runFinishedIso = isoOrNull(sourceRun?.finishedAt ?? sourceRun?.finished_at);
      const enqueuedIso = new Date(now()).toISOString();
      const effectiveObserved = runFinishedIso && Date.parse(observedIso) >= Date.parse(runFinishedIso) ? observedIso : isoAt;
      const nextHubEventId = positiveInt(response?.event);
      const record = {
        stage: 'enqueued',
        kind,
        repo: item.repo || null,
        pr: Number(item.number) || null,
        sourceRunId: positiveInt(sourceRun?.id),
        nextEventId: event.id,
        nextHubEventId,
        nextRunId: null,
        runFinishedAt: runFinishedIso,
        observedAt: effectiveObserved,
        nextEnqueuedAt: enqueuedIso,
        nextClaimedAt: null,
        observeDelayMs: delayMsBetween(runFinishedIso, effectiveObserved),
        enqueueDelayMs: delayMsBetween(effectiveObserved, enqueuedIso),
        claimDelayMs: null,
        totalHandoffMs: null,
      };
      handoffs.push(record);
      state.pendingHandoffs[event.id] = {
        kind,
        repo: record.repo,
        pr: record.pr,
        sourceRunId: record.sourceRunId,
        nextEventId: record.nextEventId,
        nextHubEventId: record.nextHubEventId,
        runFinishedAt: record.runFinishedAt,
        observedAt: record.observedAt,
        nextEnqueuedAt: record.nextEnqueuedAt,
        recordedAt: at,
      };
      try { appendHandoffMetric(root, record); } catch { /* 度量写盘失败不阻断巡检 */ }
    };
    const notifyPrFact = createPrFactNotifier(reconcilePrFacts || createConsolePrFactReconciler(root, { consoleBase, fetchImpl }));
    const saveState = () => {
      mergeExternalTables(state, readJson(stateFile, null));
      writeJsonAtomic(stateFile, state);
    };
    try {
      const rules = (await readRules()) || [];
      let liveSessionsLoaded = false;
      let liveSessions = null;
      const getLiveSessions = async () => {
        if (liveSessionsLoaded) return liveSessions;
        liveSessionsLoaded = true;
        if (typeof listSessions === 'function') {
          try {
            const listed = await listSessions();
            if (Array.isArray(listed)) liveSessions = listed;
          } catch { liveSessions = null; }
        }
        return liveSessions;
      };
      let cachedDagRuns = null;
      const getDagRuns = async () => {
        if (cachedDagRuns !== null) return cachedDagRuns;
        if (typeof readDagRuns === 'function') {
          try { const list = await readDagRuns(); cachedDagRuns = Array.isArray(list) ? list : []; return cachedDagRuns; }
          catch { cachedDagRuns = []; return cachedDagRuns; }
        }
        cachedDagRuns = readDagRunsFromDisk(root);
        return cachedDagRuns;
      };
      const dagRuns = await getDagRuns();
      const isDagOwnedItem = item => isDagOwnedPr(dagRuns, item, item?.project ? [item.project] : []);
      const sessionCache = createSessionLookupCache(root);
      const hasBareTrackedKeys = Object.keys(state.prs).some(k => k.startsWith('#'));
      if (hasBareTrackedKeys) dedupeTrackedPrs(state.prs, { root, sessions: await getLiveSessions(), cache: sessionCache });

      const trackedRoutes = new Map();
      const routeForItem = async item => {
        if (trackedRoutes.has(item)) return trackedRoutes.get(item);
        let route = resolvePrRoute(rules, item.project);
        if (!route && item.repo) {
          const routed = await prRouteFor({ repo: item.repo, project: item.project, rules, repoOf, rootOf });
          route = routed.route || null;
          if (route) item.project = routed.project;
        } else if (route) {
          try { item.project = await rootOf(item.project) || item.project; } catch { /* 保留原目录 */ }
        }
        trackedRoutes.set(item, route);
        return route;
      };

      const deliverWake = async (item, pending, eventId, delivery) => {
        const message = pending.text;
        const retry = pending.attempts > 1;
        const primary = String(item?.session || '').trim() || null;
        const sessions = await getLiveSessions();
        const primaryKnownGone = Boolean(
          primary && Array.isArray(sessions)
          && !sessions.some(s => s?.id === primary && !['closing', 'closed', 'error'].includes(s.status)),
        );
        const previous = pending.sessionPending;
        const isSchedulingTarget = sessionId => {
          if (!sessionId) return false;
          const live = Array.isArray(sessions) ? sessions.find(entry => entry?.id === sessionId) : null;
          if (live) return live.kind === 'scheduling' && live.workerSession !== true;
          if (readExactContinuationParent(root, sessionId)) return true; // 原始临时调度 worker 会话号同样不塞聊天
          const disk = sessionCache.getDisk().byId.get(sessionId);
          return Boolean(disk && disk.kind === 'scheduling' && disk.workerSession !== true);
        };
        const trySession = async (sessionId, { fallbackFrom = null, fallbackSource = null, reason = null } = {}) => {
          Object.assign(delivery, { channel: 'session', sessionId, fallbackFrom, fallbackSource, reason });
          if (!pending.sessionPending) {
            pending.sessionPending = { ...delivery };
            saveState();
          }
          try {
            await wake(sessionId, message, { eventId, retry });
          } catch (error) {
            if (!isSessionUnavailableError(error)) throw error;
            delete pending.sessionPending;
            return false;
          }
          delete pending.sessionPending;
          return true;
        };
        // 修正版方案 1：停手接力只走独立 Hub 调度任务，绝不回落成任何既有调度会话的聊天消息。
        const tryHubTask = async reasonLabel => {
          if (item?.project && path.isAbsolute(item.project) && typeof postEvent === 'function') {
            Object.assign(delivery, { channel: 'hub', sessionId: null, fallbackFrom: primary, fallbackSource: 'run-level-scheduling-event', reason: reasonLabel });
            if (!pending.hubPending) {
              pending.hubPending = true;
              saveState();
            }
            const response = await postEvent({
              id: pending.hubRetry ? `${eventId}:retry-${pending.hubRetry}` : eventId,
              type: 'scheduling.message',
              subject: `pr-review-wake-${item.number}`,
              summary: `PR #${item.number} 停手接力唤醒（无可用普通作者会话，走独立调度任务）`,
              detail: JSON.stringify({
                project: item.project,
                pr: item.number,
                repo: item.repo || null,
                idempotencyKey: eventId,
                fallbackReason: reasonLabel,
                text: `${message}\n（注：${reasonLabel}，已走独立调度任务接力）`,
              }),
            });
            delete pending.hubPending;
            if (Array.isArray(response?.routed) && !response.routed.length) {
              delivery.reason = 'Hub 回落没有接收规则';
              if (Number.isSafeInteger(response.event) && response.event > 0) pending.hubRetry = (pending.hubRetry || 0) + 1;
              return false;
            }
            return;
          }
          delivery.reason = '缺少项目路径或 Hub 投递接口，无法投递独立接力任务';
          return false;
        };
        const skipScheduling = reasonLabel => {
          Object.assign(delivery, { channel: 'skipped', sessionId: null, reason: reasonLabel });
          delete pending.sessionPending;
          delete pending.hubPending;
          pending.markerOk = true; // 未向模型投递，不写「已回传唤醒」机器评论，也不重复重试。
          delivery.markerSkipped = true;
          return true;
        };

        const handoffAllowed = SCHEDULING_HANDOFF_WAKE_VERDICTS.has(pending.verdict);
        const skipReason = primary && !primaryKnownGone && !isSchedulingTarget(primary)
          ? `普通作者会话不可用且非停手接力：${pending.verdict} 不唤醒调度会话`
          : (isSchedulingTarget(primary) ? `目标为调度会话：${pending.verdict} 不投递会话聊天` : `原作者会话不可用/缺失：${pending.verdict} 不回落调度会话`);

        if (pending.hubPending) {
          return handoffAllowed ? tryHubTask('继续核实 Hub 独立接力任务') : skipScheduling(skipReason);
        }
        let triedPrimary = false;
        if (previous) {
          if (!isSchedulingTarget(previous.sessionId)) {
            if (await trySession(previous.sessionId, previous)) return;
            if (previous.sessionId === primary) triedPrimary = true;
          } else {
            delete pending.sessionPending;
          }
        }
        // 可用的普通作者会话：merged / changes / needs-owner / unparsed / blocked 等全部保持原回传不变（含 2.5.0 门检契约）。
        if (primary && !primaryKnownGone && !isSchedulingTarget(primary)) {
          if (!triedPrimary && await trySession(primary)) return;
          return handoffAllowed ? tryHubTask('普通作者会话不可续接') : skipScheduling(skipReason);
        }
        // 无作者、作者会话已关闭或目标本身是调度会话：非停手结论只落已处理记录与审计，不触发任何模型轮次。
        if (!handoffAllowed) return skipScheduling(skipReason);
        return tryHubTask(isSchedulingTarget(primary) && !primaryKnownGone ? 'PR 作者为调度会话，无可用普通作者会话接手' : (primary ? '作者会话不存在或已关闭' : '缺少作者会话'));
      };

      const attempted = new Set();
      const flushWake = async (item, pending) => {
        if (attempted.has(pending.wakeKey)) return;
        attempted.add(pending.wakeKey);
        let delivery = pending.delivery || {};
        let ok = Boolean(pending.deliveredAt);
        let markerOk = null;
        let markerError = null;
        if (!ok) {
          if (pending.attempts >= MAX_WAKE_ATTEMPTS) return;
          pending.attempts += 1;
          saveState();
          const eventId = `console:pr-review-wake:${pending.wakeKey.replace('#', ':')}`;
          try { ok = (await deliverWake(item, pending, eventId, delivery)) !== false; }
          catch { delivery.reason = delivery.channel === 'hub' ? 'Hub 回落请求失败' : '会话请求失败'; }
          if (ok) {
            pending.deliveredAt = isoAt;
            pending.delivery = delivery;
            if (pending.reportKey) state.reported[pending.reportKey] = {
              at, pr: item.number, repo: item.repo, verdict: pending.reportVerdict,
              session: delivery.sessionId ?? null,
              ...(delivery.fallbackSource ? { fallbackFrom: delivery.fallbackFrom, fallbackSource: delivery.fallbackSource, fallbackReason: delivery.reason } : {}),
            };
            result.reported.push(item.number);
            saveState(); // 评论请求之前写穿送达证据，评论失败只补标记。
          } else {
            result.errors.push(`${pending.repo} PR #${item.number}：回传失败：${delivery.reason}${pending.attempts === MAX_WAKE_ATTEMPTS ? '（已达 12 次重试上限）' : ''}`);
            saveState();
          }
        } else if (!ensureWakeMarker || !pending.markPr || pending.markerOk || pending.markerAttempts >= MAX_WAKE_MARKER_ATTEMPTS) {
          return;
        }
        if (ok && !delivery.markerSkipped && ensureWakeMarker && pending.markPr) {
          pending.markerAttempts = (pending.markerAttempts || 0) + 1;
          saveState();
          const body = `<!-- autoloop-review-wake:v1 ${JSON.stringify({ pr: item.number, verdict: pending.verdict, at: pending.deliveredAt })} -->`;
          try {
            await ensureWakeMarker({ repo: item.repo, pr: item.number, verdict: pending.verdict, body });
            pending.markerOk = markerOk = true;
            delete pending.markerError;
          } catch {
            markerOk = false;
            pending.markerError = markerError = 'PR 机器标记写入失败';
          }
          saveState();
        }
        const row = {
          at: isoAt, repo: pending.repo, pr: item.number, runId: pending.runId,
          verdict: pending.verdict, wakeKey: pending.wakeKey, targetSession: UUID_RE.test(delivery.sessionId || '') ? delivery.sessionId : null,
          channel: delivery.channel || null, ok, fallbackSource: delivery.fallbackSource || null,
          reason: delivery.reason || null, markerOk, markerError,
        };
        try { appendFileSync(path.join(root, WAKE_AUDIT_FILE), `${JSON.stringify(row)}\n`, { mode: 0o600 }); }
        catch { result.errors.push(`${pending.repo} PR #${item.number}：唤醒审计追加失败`); }
      };

      const queueWake = async (item, verdict, text, { runId = null, reportKey = null, reportVerdict = verdict, scope: requestedScope = null } = {}) => {
        const repo = canonicalizeRepo(item.repo)?.toLowerCase() || null;
        // 只有合并是 PR 级一次性终态；其余结论每个 run 内容可能不同，按 run 分开唤醒。
        const scope = verdict === 'merged' ? null : (requestedScope ?? positiveInt(runId));
        const wakeKey = `${repo || 'unknown'}#${item.number}:${verdict}${scope === null ? '' : `:${scope}`}`;
        item.pendingWake ||= {};
        let pending = item.pendingWake[wakeKey];
        if (!pending && verdict === 'merged' && Object.values(state.reported).some(previous =>
          previous.verdict === 'merged' && previous.pr === item.number && sameRepo(previous.repo, repo))) {
          if (reportKey) state.reported[reportKey] = { at, pr: item.number, repo: item.repo, verdict, skippedDuplicate: true };
          return;
        }
        if (!pending) {
          pending = item.pendingWake[wakeKey] = {
            repo, wakeKey, verdict, text, runId: positiveInt(runId), reportKey, reportVerdict, attempts: 0, markPr: Boolean(repo && !['changes', 'rework-empty', 'unparsed'].includes(verdict)),
          };
        }
        if (pending.deliveredAt && reportKey && pending.reportKey !== reportKey) {
          state.reported[reportKey] = { at, pr: item.number, repo: item.repo, verdict: reportVerdict, skippedDuplicate: true };
        }
        await flushWake(item, pending);
      };

      const checkedMissingPrs = new Set();
      const closeTrackedPr = async (item, knownState = null) => {
        let remoteState = knownState;
        // knownState 来自调用方已完成的 GitHub/Hub 实核（迟到无结论核验、占位终态），视为已核验；
        // 本函数自查或旧注入方回落得到的状态未经核验，不得向主线对账虚报 verified。
        let remoteVerified = Boolean(knownState);
        if (!remoteState) {
          if (checkedMissingPrs.has(item)) return false;
          checkedMissingPrs.add(item);
          // 兼容旧注入方；生产 CLI 始终传入按 PR 号核实的能力。
          if (!lookupPrState) remoteState = 'CLOSED';
          else {
            try {
              const pr = await lookupWithRepoAliases(lookupPrState, { repo: item.repo, pr: item.number, project: item.project });
              if (Number(pr?.number) === item.number) { remoteState = pr.state; remoteVerified = true; }
            } catch { /* 查不到明确状态时保留在册，下轮核实。 */ }
          }
        }
        const status = String(remoteState || '').toUpperCase();
        if (!['MERGED', 'CLOSED'].includes(status)) {
          if (status !== 'OPEN') {
            result.errors.push(`${canonicalizeRepo(item.repo)} PR #${item.number}：未核实到实际 PR 状态`);
            // PRD R5/#1501：GitHub 不可用/查询报错 → 向主线对账传 unknown（state:null、verified:false），绝不虚报终态。
            if (notifyPrFact) await notifyPrFact({ number: item.number, repo: item.repo, state: null, verified: false, project: item.project, session: item.session });
          }
          return false;
        }
        item.done = true;
        delete item.reviewHeadPending;
        // PRD R5/#1501：实核终态 → 向归属会话顺带推进主线对账（CLOSED 明确按 CLOSED 传，绝不当 MERGED）；
        // 矛盾唤醒抑制由下方既有收口逻辑保证（MERGED 补发幂等 merged、CLOSED 静默结案、不发 unparsed/返工）。
        if (notifyPrFact) await notifyPrFact({ number: item.number, repo: item.repo, state: status, verified: remoteVerified, project: item.project, session: item.session });
        if (status === 'MERGED') {
          await queueWake(item, 'merged', `【PR 审阅结论】${canonicalizeRepo(item.repo) || ''} PR #${item.number} 已合并（由 GitHub 状态核实）。请收尾：回收本 PR 的 worktree 与本地分支，核对台账是否需要补条目。`);
        }
        return true;
      };

      // 待回传独立于 PR 的跟踪状态，也独立于 Hub 最近轮次窗口。
      for (const item of Object.values(state.prs)) {
        if (isDagOwnedItem(item)) continue;
        for (const pending of Object.values(item?.pendingWake || {})) await flushWake(item, pending);
      }

      // 1. 登记：作者会话开了 PR → 请求审阅。
      for (const created of findCreatedPrs(await readAudit(), { now: at })) {
        // 跨目录开 PR（如 cd <worktree> && gh pr create）时，以命令里的目录核对分支与远端，而非会话主目录。
        const workProject = created.cwd && path.isAbsolute(created.cwd) ? created.cwd : created.project;
        if (!created.head) {
          // 缺 --head：解析到有效分支后按审计条目钉住，避免之后切换分支误登别的 PR；
          // 此前未取到有效分支（空值，如会话主目录在 main 上）允许重试，修复上线后可自动补登。
          if (!state.resolved[created.entryKey]) {
            let branch = null;
            try { branch = await resolveBranch({ project: workProject }); } catch { branch = null; }
            state.resolved[created.entryKey] = branch && !['main', 'master'].includes(branch) ? branch : '';
          }
          created.head = state.resolved[created.entryKey];
          if (!created.head) continue;
        }
        // #1500：审计条目缺 --repo 时先经 worktree 远端解析仓库再查重，
        // 不得仅凭裸 #branch 键跨仓短路——否则 A 仓的同名分支登记会挡住 B 仓。
        let auditRepo = String(created.repo || '').trim();
        if (!auditRepo && workProject) {
          try { auditRepo = String((await repoOf(workProject)) || '').trim(); } catch { auditRepo = ''; }
        }
        const existingBeforeLookup = findTrackedPrKey(state.prs, auditRepo || null, created.head, workProject);
        if (existingBeforeLookup && state.prs[existingBeforeLookup]?.number) continue;
        let pr;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: auditRepo || created.repo, head: created.head, project: workProject }); }
        catch (error) { result.errors.push(`${created.session}：查 PR 失败：${error.message}`); continue; }
        if (!pr?.number || skipReview(pr)) continue;
        const repo = String(pr.repo || created.repo || auditRepo || '').trim();
        const existingKey = findTrackedPrKey(state.prs, repo, created.head, workProject) || findTrackedPrByNumber(state.prs, repo, pr.number);
        if (existingKey && state.prs[existingKey]?.number) continue;
        const author = await resolveAuthorSession({
          root, session: created.session, project: workProject, sessions: await getLiveSessions(), dagRuns: await getDagRuns(),
          repo, pr: pr.number, branch: created.head, rootOf, entry: created, cache: sessionCache,
        });
        const effectiveSession = author.session || created.session;
        // 已知仓库时一律写规范仓库键（#1500），仅仓库彻底未知才退回裸 #branch 键。
        const key = repo ? `${repo}#${created.head}` : `${created.repo || ''}#${created.head}`;
        // 按 PR 所在项目路由：项目远端必须就是 PR 仓库，且项目已有审阅规则
        const routed = await prRouteFor({ repo, project: workProject, rules, repoOf, rootOf });
        if (!routed.ok) {
          if (!state.unrouted[key]) { state.unrouted[key] = at; log(`[pr-review-chain] 未登记 ${repo || '?'} PR #${pr.number}：${routed.reason}`); }
          continue;
        }
        const { route } = routed;
        const trackProject = routed.project;
        if (isDagOwnedItem({ repo, number: pr.number, branch: created.head, project: trackProject })) {
          result.skippedDag.push(pr.number);
          log(`[pr-review-chain] ${repo} PR #${pr.number} 属于进行中 DAG 节点，由 DAG 审阅负责，跳过独立审阅链重复登记`);
          continue;
        }
        const reviewRequestEvent = buildReviewRequest({ repo, pr: pr.number, branch: created.head, headSha: pr.headSha, session: effectiveSession, project: trackProject, round: 1, type: route.reviewType, subject: route.subject(pr.number) });
        let postedReview = null;
        try { postedReview = await postEvent(reviewRequestEvent); }
        catch (error) { result.errors.push(`${repo} PR #${pr.number}：投审阅请求失败：${error.message}`); continue; }
        const initialHead = realHeadSha(pr.headSha);
        upsertTrackedPrEntry(state, {
          repo, pr: pr.number, branch: created.head, session: effectiveSession, project: trackProject, round: 1, at,
          headSha: initialHead, eventId: reviewEventId(reviewRequestEvent), hubEventId: positiveInt(postedReview?.event), keyOverride: key,
        }, root);
        const trackedEntry = state.prs[key];
        if (trackedEntry) {
          trackedEntry.reviewHead = initialHead;
          if (initialHead) { trackedEntry.lastReviewedHead = initialHead; delete trackedEntry.reviewHeadPending; }
          else trackedEntry.reviewHeadPending = true;
          if (!postedReview?.duplicate) {
            recordHandoffEnqueued(trackedEntry, { kind: 'pr-create-to-review', sourceRun: null, event: reviewRequestEvent, response: postedReview });
          }
        }
        if (!postedReview?.duplicate) result.requested.push(pr.number);
        log(`[pr-review-chain] ${postedReview?.duplicate ? '已同步追踪（Hub 已登记重复事件）' : '已登记审阅'}：${repo} PR #${pr.number}（会话 ${String(effectiveSession).slice(0, 8)}${author.resolvedFromWorker ? '，已由调度轮解析' : ''}，规则 ${route.reviewRule}）`);
      }

      // 2. 回传：审阅/返工 run 完成 → 唤醒作者会话；CHANGES 串返工，REWORK-DONE 串复审。
      // 不同仓库的 PR 号会重复：按「规则所属项目的仓库 + PR 号」对应登记项，不按号码单独对应。
      const tracked = new Map();
      const trackedRuleNames = new Set();
      const notePostedEvent = (item, event, response, { kind = null, sourceRun = null } = {}) => {
        if (!item) return;
        if (event?.id) { item.eventId = event.id; item.eventIds = appendUniqueCapped(item.eventIds, event.id, 30); }
        const numericId = positiveInt(response?.event);
        if (numericId) { item.hubEventId = numericId; item.hubEventIds = appendUniqueCapped(item.hubEventIds, numericId, 30); }
        if (kind && event?.id && !response?.duplicate) recordHandoffEnqueued(item, { kind, sourceRun, event, response });
      };

      for (const item of Object.values(state.prs)) {
        if (!item?.number || isDagOwnedItem(item)) continue;
        const route = await routeForItem(item);
        if (!route) continue;
        for (const name of [route.reviewRule, route.reworkRule].filter(Boolean)) {
          for (const suffix of ['', '·pr-tier-light', '·pr-tier-standard', '·pr-tier-heavy']) {
            trackedRuleNames.add(`${name}${suffix}`);
            tracked.set(`${name}${suffix}#${item.number}`, { item, route, review: name === route.reviewRule });
          }
        }
      }
      const snapshotRuns = (await readRuns()) || [];
      const runById = new Map();
      for (const run of snapshotRuns) if (run && (run.id ?? run.run) != null) runById.set(String(run.id ?? run.run), run);
      const runHintById = new Map(); // runId → { item, route, review }：仅来自该条目自身登记的事件/轮次标识，归属确定
      const openTrackedItems = Object.values(state.prs).filter(item => item?.number && !item.done && !isDagOwnedItem(item));

      let hubCfgPromise = null;
      const getHubCfg = () => (hubCfgPromise ||= import('./config.mjs').then(m => m.loadConsoleConfig(root)).catch(() => null));
      const readEventTargeted = async evId => {
        try {
          if (typeof readEvent === 'function') return await readEvent(evId);
          const cfg = await getHubCfg();
          if (!cfg?.hubUrl || !cfg?.sourceKey) return null;
          requestCounts.hub += 1;
          return await hubRequest(cfg, `/v1/events/${encodeURIComponent(evId)}`, { auth: 'source' });
        } catch { return null; }
      };
      const readRuleRecentRuns = async (ruleName, limit = 30) => {
        try {
          if (typeof readRuleRuns === 'function') return (await readRuleRuns(ruleName, limit)) || [];
          const cfg = await getHubCfg();
          if (!cfg?.hubUrl || !cfg?.ownerKey) return [];
          const out = [];
          const seen = new Set();
          let before = null;
          for (let page = 0; page < 3 && out.length < limit; page += 1) {
            const params = new URLSearchParams({ rule: ruleName });
            if (before) params.set('before', String(before));
            requestCounts.hub += 1;
            const payload = await hubRequest(cfg, `/v1/runs?${params.toString()}`, { cacheMs: 0 });
            const batch = Array.isArray(payload?.runs) ? payload.runs : [];
            for (const run of batch) {
              const idKey = String(run?.id ?? '');
              if (idKey && !seen.has(idKey)) { seen.add(idKey); out.push(run); }
            }
            before = payload?.nextBefore ?? null;
            if (!before || !batch.length) break;
          }
          return out.slice(0, limit);
        } catch { return []; }
      };
      const findRunById = async runId => {
        if (typeof findRun !== 'function') return null;
        try { return (await findRun(runId)) || null; } catch { return null; }
      };

      const eventOutcomeCache = new Map();
      const fallbackRuleNames = new Set();
      for (const item of openTrackedItems) {
        const route = await routeForItem(item);
        if (!route) continue;
        for (const name of [route.reviewRule, route.reworkRule].filter(Boolean)) fallbackRuleNames.add(name);
        for (const rule of Array.isArray(rules) ? rules : []) {
          if (rule?.name && (matchesPrRule(rule.name, route.reviewRule) || matchesPrRule(rule.name, route.reworkRule))) fallbackRuleNames.add(rule.name);
        }

        // ① 已知 runId 直接点查
        const knownRunIds = [...new Set([...(Array.isArray(item.reviewRunIds) ? item.reviewRunIds : []), item.runId, item.reviewRunId].map(positiveInt).filter(Boolean))];
        for (const runId of knownRunIds) {
          const run = runById.get(String(runId)) || await findRunById(runId);
          if (!run || run.id == null) continue;
          if (run.rule && !matchesPrRule(run.rule, route.reviewRule) && !matchesPrRule(run.rule, route.reworkRule)) continue;
          runById.set(String(run.id), run);
          runHintById.set(String(run.id), { item, route, review: !run.rule || matchesPrRule(run.rule, route.reviewRule) });
        }

        // ② 已登记 Hub 事件单号 → 查事件关联 runs → 取完整 run（不被全机滚动窗口冲掉）
        const eventIds = [...new Set([...(Array.isArray(item.hubEventIds) ? item.hubEventIds : []), item.hubEventId].map(positiveInt).filter(Boolean))];
        for (const evId of eventIds) {
          if (!eventOutcomeCache.has(evId)) eventOutcomeCache.set(evId, await readEventTargeted(evId));
          const outcome = eventOutcomeCache.get(evId);
          for (const entry of Array.isArray(outcome?.runs) ? outcome.runs : []) {
            const rid = positiveInt(entry?.run ?? entry?.id);
            if (!rid) continue;
            const ruleName = entry?.rule || route.reviewRule;
            if (entry?.rule && !matchesPrRule(ruleName, route.reviewRule) && !matchesPrRule(ruleName, route.reworkRule)) continue;
            const cachedRun = runById.get(String(rid));
            const full = await findRunById(rid);
            // 本地 run 库单条记录可能不带 events：保留快照/事件里已有的 events，避免把在途审阅误判为无事件归属。
            const mergedEvents = Array.isArray(full?.events) && full.events.length
              ? full.events
              : (Array.isArray(cachedRun?.events) ? cachedRun.events : full?.events);
            const run = full ? { ...full, ...(mergedEvents !== undefined ? { events: mergedEvents } : {}) } : cachedRun || {
              id: rid, rule: ruleName, state: entry?.state || 'unknown', summary: entry?.summary || '',
              error: entry?.error || '', finishedAt: entry?.finishedAt || null, createdAt: entry?.createdAt || null,
              events: Array.isArray(entry?.events) ? entry.events : [],
            };
            if (!run.rule) run.rule = ruleName;
            if (entry?.state && run.state === 'unknown') run.state = entry.state;
            runById.set(String(run.id), run);
            runHintById.set(String(run.id), { item, route, review: matchesPrRule(run.rule, route.reviewRule) });
            item.reviewRunIds = appendUniqueCapped(item.reviewRunIds, positiveInt(run.id) || rid, 30);
          }
        }
      }
      // ③ 兜底：按该仓专属审阅/返工规则过滤最近 30 轮（每轮规则只查一次，互不混入全机窗口）
      const ruleRunsCache = new Map();
      for (const ruleName of [...fallbackRuleNames].slice(0, 24)) {
        if (!ruleRunsCache.has(ruleName)) ruleRunsCache.set(ruleName, await readRuleRecentRuns(ruleName, 30));
        for (const run of ruleRunsCache.get(ruleName) || []) {
          if (!run || (run.id ?? run.run) == null) continue;
          const idKey = String(run.id ?? run.run);
          if (!runById.has(idKey)) runById.set(idKey, run);
        }
      }
      const runs = [...runById.values()];
      // 补齐已入队交接的第 4 个时间点（被领取 nextClaimedAt）：匹配到对应 run 的 claimedAt 后写穿度量并移出 pendingHandoffs。
      for (const [handoffKey, pending] of Object.entries(state.pendingHandoffs)) {
        if (!pending || typeof pending !== 'object') { delete state.pendingHandoffs[handoffKey]; continue; }
        const hubOutcomeRuns = pending.nextHubEventId ? (eventOutcomeCache.get(pending.nextHubEventId)?.runs || []) : [];
        const linkedRunIds = new Set(hubOutcomeRuns.map(entry => positiveInt(entry?.run ?? entry?.id)).filter(Boolean));
        const matchedRun = runs.find(candidate => {
          if (!candidate) return false;
          const cid = positiveInt(candidate.id);
          if (cid && linkedRunIds.has(cid)) return true;
          const evs = Array.isArray(candidate.events) ? candidate.events : [];
          return evs.some(ev => (pending.nextEventId && ev?.id === pending.nextEventId)
            || (pending.nextHubEventId && positiveInt(ev?.event ?? ev?.id) === pending.nextHubEventId));
        });
        const claimedIso = isoOrNull(matchedRun?.claimedAt ?? matchedRun?.claimed_at);
        if (!matchedRun || !claimedIso) continue;
        const completed = {
          stage: 'claimed',
          kind: pending.kind || 'handoff',
          repo: pending.repo || null,
          pr: Number(pending.pr) || null,
          sourceRunId: positiveInt(pending.sourceRunId),
          nextEventId: pending.nextEventId || handoffKey,
          nextHubEventId: positiveInt(pending.nextHubEventId),
          nextRunId: positiveInt(matchedRun.id),
          runFinishedAt: isoOrNull(pending.runFinishedAt),
          observedAt: isoOrNull(pending.observedAt),
          nextEnqueuedAt: isoOrNull(pending.nextEnqueuedAt),
          nextClaimedAt: claimedIso,
          observeDelayMs: delayMsBetween(pending.runFinishedAt, pending.observedAt),
          enqueueDelayMs: delayMsBetween(pending.observedAt, pending.nextEnqueuedAt),
          claimDelayMs: delayMsBetween(pending.nextEnqueuedAt, claimedIso),
          totalHandoffMs: delayMsBetween(pending.runFinishedAt, claimedIso),
        };
        handoffs.push(completed);
        try { appendHandoffMetric(root, completed); } catch { /* 度量写盘失败不阻断巡检 */ }
        delete state.pendingHandoffs[handoffKey];
      }
      let cards = [];
      try { cards = (await readCards()) || []; } catch { cards = []; }
      const resolvedRunPrCache = new Map();
      const prOfRun = run => {
        if (!run) return { number: null, source: null, reason: 'run 为空' };
        if (resolvedRunPrCache.has(run)) return resolvedRunPrCache.get(run);
        const resolved = resolveRunPr(run, { root, runs, cards });
        resolvedRunPrCache.set(run, resolved);
        return resolved;
      };
      const runPrNumber = run => prOfRun(run).number;

      // #1504：PR 仍开放、审阅轮却认不出结论（等 CI / 只有「[对齐门]」首行）时的同 head 有界自动重审。
      // 返回 'dispatched' | 'pending' | 'blocked' | 'limit' | 'error'；只有 'dispatched' 才允许递增计数，
      // 投递失败保留原状待下轮重试（重启可恢复、不自增计数），避免失败也被算进上限。
      const tryAutoRereview = async (item, { pr = null, runId = null, reason = 'unparsed' } = {}) => {
        const route = await routeForItem(item);
        if (!route || typeof postEvent !== 'function') return 'blocked';
        let live = pr;
        if (!live) {
          try { live = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
          catch { return 'error'; }
        }
        const liveHead = realHeadSha(live?.headSha ?? live?.headRefOid);
        if (!liveHead) return 'error';
        const trackedHead = realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead) || realHeadSha(item.headSha);
        const headChanged = Boolean(trackedHead && liveHead !== trackedHead);
        if (headChanged) { item.rereviewCount = 0; delete item.rereviewHead; delete item.rereviewLimitHead; delete item.pendingRereview; }
        // a) 已有在途审阅 run（claimed/queued/running）时绝不并发重复派发。
        const hasActiveReviewRun = runs.some(other => matchesPrRule(other?.rule, route.reviewRule)
          && runPrNumber(other) === Number(item.number)
          && !TERMINAL_RUN_STATES.has(String(other?.state ?? '').toLowerCase()));
        if (hasActiveReviewRun) return 'blocked';
        const rawRollup = live?.statusCheckRollup;
        const rollup = Array.isArray(rawRollup) ? rawRollup : (Array.isArray(rawRollup?.nodes) ? rawRollup.nodes : []);
        const checks = rollup.length ? checksVerdict(rollup) : null;
        const label = item.repo ? `${item.repo} PR #${item.number}` : `PR #${item.number}`;
        if (checks === 'checks-pending') {
          item.pendingRereview = { head: liveHead, runId: runId === null ? null : String(runId), reason, since: at };
          log(`[pr-review-chain] ${label} 审阅无结论且 CI 未跑完，暂缓自动重审待下轮复查（head ${String(liveHead).slice(0, 8)}）`);
          return 'pending';
        }
        if (checks === 'checks-failed') {
          // 不误合并、不死循环：清掉暂缓标记并唤醒作者说明 CI 失败/无结论，交人工决定。
          delete item.pendingRereview;
          const text = `【PR 审阅链】${label} 的审阅轮已结束但认不出结论，且 CI 检查未通过（head ${String(liveHead).slice(0, 8)}）。已停止自动重审，请修好 CI 或人工判定。`;
          try { await queueWake(item, 'unparsed', text, { runId, scope: `rereview-ci-failed-${liveHead}` }); }
          catch (error) { result.errors.push(`${label}：CI 失败唤醒失败：${error.message}`); return 'error'; }
          log(`[pr-review-chain] ${label} 审阅无结论且 CI 失败，唤醒作者（不自动重审）`);
          return 'ci-failed';
        }
        delete item.pendingRereview;
        const count = normalizeRereviewRound(item.rereviewCount);
        if (count >= MAX_SAME_HEAD_REREVIEWS) {
          // c) 同 head 重审达上限：停止自动重审防无限循环，只发一次明确唤醒。
          if (item.rereviewLimitHead === liveHead) return 'limit';
          const text = `【PR 审阅链】${label} 在同一提交（head ${String(liveHead).slice(0, 8)}）上已自动重审 ${count} 次仍认不出结论，已停止自动重审，请人工查看审阅输出。`;
          try { await queueWake(item, 'unparsed', text, { runId, scope: `rereview-limit-${liveHead}` }); }
          catch (error) { result.errors.push(`${label}：重审上限唤醒失败：${error.message}`); return 'error'; }
          item.rereviewLimitHead = liveHead;
          log(`[pr-review-chain] ${label} 同 head 重审达上限 ${MAX_SAME_HEAD_REREVIEWS} 次，停止自动重审并唤醒作者`);
          return 'limit';
        }
        await reconcileTerminalClaims(item, { trigger: 'terminal-run', releaseLegacy: true });
        if (item.done) return 'closed';
        const nextRound = count + 1;
        const event = buildReviewRequest({
          repo: item.repo, pr: item.number, branch: item.branch, headSha: liveHead, session: item.session, project: item.project,
          round: Number(item.round) || 1, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0,
          type: route.reviewType, subject: route.subject(item.number), rereviewRound: nextRound, rereviewReason: reason,
        });
        try { notePostedEvent(item, event, await postEvent(event), { kind: 'unparsed-to-rereview', sourceRun: runId != null ? runById.get(String(runId)) || null : null }); }
        catch (error) { result.errors.push(`${label}：无结论自动重审投递失败：${error.message}`); return 'error'; }
        // 仅在派发成功后才递增计数并钉住 head；投递失败保持原状，下轮可重试。
        item.rereviewCount = nextRound;
        item.rereviewHead = liveHead;
        delete item.pendingRereview;
        item.reviewHead = liveHead;
        item.lastHealAt = at;
        result.healed.push(item.number);
        log(`[pr-review-chain] ${label} 审阅无结论但 PR 仍开放，同 head 自动重审第 ${nextRound}/${MAX_SAME_HEAD_REREVIEWS} 次（head ${String(liveHead).slice(0, 8)}）`);
        return 'dispatched';
      };

      // 从 PR 当前有效占位解析真实 holder（hub-pr-review-<runId>-<attempt>），仅当对应 Hub run 已终态或刚被僵死取消时精确释放并留审计。
      // releaseLegacy：旧式单段占位 hub-pr-review-<号> 不带 runId，无法按 run 终态判定；只在调用方确认
      // 该 PR 没有在途审阅 run、且这条占位来自一轮认不出结论/对账/升档过的审阅时才释放（#294 的 7a5c901 占位）。
      const reconcileTerminalClaims = async (item, { trigger = 'terminal-run', releaseLegacy = false } = {}) => {
        if (!inspectClaim || !releaseClaim || !item?.number || item.done) return;
        let claimState;
        try { claimState = await inspectClaim({ repo: item.repo, pr: item.number }); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：查占位状态失败：${error.message}`); return; }
        if (['MERGED', 'CLOSED'].includes(String(claimState?.state).toUpperCase())) {
          await closeTrackedPr(item, claimState.state);
          return;
        }
        const candidates = Array.isArray(claimState?.live) && claimState.live.length
          ? claimState.live
          : (claimState?.active ? [claimState.active] : []);
        for (const entry of candidates) {
          const holder = entry?.holder;
          if (!holder) continue;
          // #1504：run 型占位严格解析（hub-pr-review-<runId>-<attempt> 与 run-<runId>-<attempt>），
          // 宽松 hub 形态解析失败再回落 parseHubReviewHolder；两种形态都必须确认 runId 已终态才释放。
          const parsed = parseReviewRunHolder(holder) || parseHubReviewHolder(holder);
          if (parsed) {
            const parsedRunId = String(parsed.runId);
            const isStuckCancelled = cancelledRunIds.has(parsedRunId);
            let holderRun = runs.find(r => String(r?.id) === parsedRunId) || null;
            if (!isStuckCancelled && !holderRun && typeof findRun === 'function') {
              try { holderRun = (await findRun(parsedRunId)) || null; } catch { holderRun = null; }
            }
            const rawState = isStuckCancelled ? 'cancelled' : String(holderRun?.state ?? '').toLowerCase();
            const isSupersededAttempt = !isStuckCancelled && Boolean(holderRun)
              && Number(holderRun?.attempt ?? holderRun?.attempts ?? 0) > parsed.attempt;
            const isTerminalRun = isStuckCancelled
              || (Boolean(holderRun) && (Boolean(runFinishedAt(holderRun)) || TERMINAL_RUN_STATES.has(rawState)));
            if (!isTerminalRun && !isSupersededAttempt) continue; // 运行中 run 照旧保护
            try {
              const rel = await releaseClaim({ repo: item.repo, pr: item.number, holder });
              if (rel?.ok !== false) {
                const record = {
                  at: new Date(at).toISOString(),
                  repo: item.repo || null,
                  pr: item.number,
                  holder,
                  runId: parsedRunId,
                  attempt: parsed.attempt,
                  runState: isStuckCancelled ? 'stuck-cancelled' : (isSupersededAttempt && !isTerminalRun ? 'attempt-superseded' : String(holderRun.state)),
                  trigger: isStuckCancelled ? 'stuck-cancel' : trigger,
                };
                appendClaimReleaseAudit(root, record);
                result.releasedClaims.push(record);
                log(`[pr-review-chain] 自动释放终态占位：${item.repo || '?'} PR #${item.number} holder=${holder}（run ${parsed.runId} ${record.runState}）`);
              }
            } catch (error) {
              result.errors.push(`${item.repo} PR #${item.number}：释放终态占位 ${holder} 失败：${error.message}`);
            }
          } else {
            // #1222：旧式单段占位 hub-pr-review-<prNumber>。除 stuck-cancel/escalate/releaseLegacy 强制路径外，
            // 普通 terminal-run 分支也允许释放，但须严格确认：① PR 号与目标一致；② Hub 中该 PR 无活跃审阅 run；
            // ③ head 未变或 PR 已 MERGED/CLOSED。任一无法证实则照旧保护，宁可留占位不误放。
            const legacy = parseLegacyPrReviewHolder(holder);
            if (!legacy || legacy.prNumber !== Number(item.number)) continue;
            const forced = trigger === 'stuck-cancel' || releaseLegacy;
            if (!forced) {
              const hasActivePrRun = runs.some(run => {
                if (!run || TERMINAL_RUN_STATES.has(String(run.state ?? '').toLowerCase())) return false;
                return runPrNumber(run) === Number(item.number)
                  || runHintById.get(String(run.id ?? run.run))?.item?.number === Number(item.number);
              });
              if (hasActivePrRun) continue;
              let headSettled = false;
              let remoteKnown = false; // 远端已给出确定答复（无论是否一致），此时不得再用占位自身 head 降级放行
              if (typeof lookupPrState === 'function') {
                try {
                  const st = await lookupWithRepoAliases(lookupPrState, { repo: item.repo, pr: item.number, project: item.project });
                  if (st) remoteKnown = true;
                  const stateUpper = String(st?.state ?? '').toUpperCase();
                  if (['MERGED', 'CLOSED'].includes(stateUpper)) headSettled = true;
                  else {
                    const remoteHead = realHeadSha(st?.headSha ?? st?.headRefOid);
                    const trackedHead = realHeadSha(item.reviewHead || item.headSha || item.lastReviewedHead);
                    // head 已前进到 PR 未终态时绝不能释放：新 head 的审阅尚未做过，放掉占位会造成并发重审。
                    headSettled = Boolean(remoteHead && trackedHead && remoteHead === trackedHead);
                  }
                } catch { headSettled = false; remoteKnown = false; }
              }
              if (!headSettled && !remoteKnown && entry && typeof entry === 'object') {
                // Hub 状态不可用时降级：占位自身 head 与跟踪 head 一致才视为稳定
                const entryHead = realHeadSha(entry.head);
                const trackedHead = realHeadSha(item.reviewHead || item.headSha || item.lastReviewedHead);
                headSettled = Boolean(entryHead && trackedHead && entryHead === trackedHead);
              }
              if (!headSettled) continue;
            }
            try {
              const rel = await releaseClaim({ repo: item.repo, pr: item.number, holder });
              if (rel?.ok !== false) {
                const record = {
                  at: new Date(at).toISOString(),
                  repo: item.repo || null,
                  pr: item.number,
                  holder,
                  runId: null,
                  attempt: null,
                  runState: forced
                    ? (trigger === 'stuck-cancel' ? 'stuck-cancelled' : (trigger === 'escalate' ? 'escalated' : (trigger === 'terminal-run' ? 'terminal-idle' : 'unparsed-idle')))
                    : 'legacy-idle-verified',
                  trigger: forced
                    ? (trigger === 'stuck-cancel' ? 'stuck-cancel' : (trigger === 'escalate' ? 'escalate' : (trigger === 'terminal-run' ? 'terminal-run' : 'unparsed-verdict')))
                    : trigger,
                };
                appendClaimReleaseAudit(root, record);
                result.releasedClaims.push(record);
                log(`[pr-review-chain] 自动释放旧式占位：${item.repo || '?'} PR #${item.number} holder=${holder}（${record.runState}）`);
              }
            } catch (error) {
              result.errors.push(`${item.repo} PR #${item.number}：释放旧式僵死占位失败：${error.message}`);
            }
          }
        }
      };

      const recordObservedReworkTier = (item, tier) => {
        if (!item || !tier) return;
        item.reworkTier = item.reworkTier ? maxPrTier(item.reworkTier, tier) : tier;
      };
      const latestObservedReworkTier = (reworkRule, prNumber, repo = null) => {
        if (!reworkRule) return null;
        const candidates = [...runs]
          .filter(r => {
            if (isRouterRun(r) || !matchesPrRule(r?.rule, reworkRule) || runPrNumber(r) !== prNumber) return false;
            const runRepo = runRepoFromEvents(r);
            return !runRepo || !repo || sameRepo(runRepo, repo);
          })
          .sort((a, b) => runOrder(b) - runOrder(a));
        for (const candidate of candidates) {
          const tier = extractReworkTierFromRun(candidate);
          if (tier) return tier;
        }
        return null;
      };

      for (const run of runs) {
        if (isRouterRun(run)) continue;
        if (run?.state !== 'done') {
          // 所有非 router 分档返工轮（含 failed/cancelled/running）都可记录观测到的真实返工档位，避免窗口轮转后丢失。
          const observedTier = extractReworkTierFromRun(run);
          if (observedTier) {
            const hint = runHintById.get(String(run.id)) || null;
            const number = runPrNumber(run) || (hint ? hint.item.number : null);
            const hit = number
              ? (tracked.get(`${run.rule}#${number}`) || (hint && hint.item.number === number && (!run.rule || trackedRuleNames.has(run.rule))
                ? { item: hint.item, route: hint.route, review: hint.review } : null))
              : null;
            if (hit && !hit.review) recordObservedReworkTier(hit.item, observedTier);
          }
          continue;
        }
        const hint = runHintById.get(String(run.id)) || null;
        const resolvedPr = prOfRun(run);
        const number = resolvedPr.number || (hint ? hint.item.number : null);
        if (!number) {
          if (trackedRuleNames.has(run.rule)) {
            log(`[pr-review-chain] 跳过 run ${run.id}（${run.rule}）：${resolvedPr.reason}`);
          }
          continue;
        }
        const hit = tracked.get(`${run.rule}#${number}`) || (hint && hint.item.number === number && (!run.rule || trackedRuleNames.has(run.rule))
          ? { item: hint.item, route: hint.route, review: hint.review } : null);
        if (!hit) continue; // 不是本巡检登记的 PR（人工或其他会话触发），不插手
        const { item, route, review } = hit;
        if (!review) recordObservedReworkTier(item, extractReworkTierFromRun(run));
        if (positiveInt(run.id)) item.reviewRunIds = appendUniqueCapped(item.reviewRunIds, positiveInt(run.id), 30);
        const reportKey = `run-${run.id}`;
        const prior = state.reported[reportKey];
        // 旧版解析把有结论的轮次误标为 unknown（本机已累积 59 条）。未对账过的 unknown 记录重新判一次；
        // 对账后写 reconciled，之后不再重复。
        if (prior && (prior.verdict !== 'unknown' || prior.reconciled)) continue;
        if (Object.values(item.pendingWake || {}).some(pending => pending.reportKey === reportKey)) continue;
        const { text: verdictText, verdict } = runVerdict(root, run);
        const subject = route.subject(number);
        if (prior) {
          // 只对账仍在跟踪、且之后没有审阅/返工轮给出有效结论的那一轮：已被后续轮次取代的旧结论重放只会多派返工。
          const superseded = runs.some(other => other !== run && other?.state === 'done'
            && (matchesPrRule(other.rule, route.reviewRule) || matchesPrRule(other.rule, route.reworkRule))
            && runPrNumber(other) === number && runOrder(other) > runOrder(run)
            && !['unknown', 'skipped'].includes(runVerdict(root, other).verdict.kind));
          // 仍认不出结论的旧记录只对账该 PR 最近的一轮（之后有任何已完成的审阅/返工轮就算过时），免得连续几轮都去打扰作者。
          const laterDone = verdict.kind === 'unknown' && runs.some(other => other !== run && other?.state === 'done'
            && (matchesPrRule(other.rule, route.reviewRule) || matchesPrRule(other.rule, route.reworkRule))
            && runPrNumber(other) === number && runOrder(other) > runOrder(run));
          if (item.done || superseded || laterDone || (verdict.kind === 'unknown' && !review)) { prior.reconciled = true; continue; }
          // 结论审的是旧提交、PR 已前进到新提交（#294：7a5c901 的 CHANGES 被吞，080cdcb 无人复审）：
          // 不按旧 findings 派返工，改为对当前提交重新请求审阅。同 head 的原审阅事件 ID 已被 Hub 去重，换新 ID。
          // 登记项里的 reviewHead 可能还是旧提交（作者推了新提交、自愈阶段尚未刷新），重放前必须查 GitHub 当前 head；
          // 查不到就保留 unknown 记录待下轮对账，既不重放也不标记完成，免得同一轮既按旧 findings 返工又对新提交派审阅。
          const actionable = review && ['changes', 'clean', 'needs-owner', 'escalate'].includes(verdict.kind);
          const reviewedHead = review ? (extractHeadShaFromRun(run) || realHeadSha(item.reviewHead)) : null;
          let currentHead = null;
          if (actionable) {
            let livePr = null;
            try { livePr = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
            catch (error) {
              result.errors.push(`${item.repo} PR #${number}：对账前查 PR 当前 head 失败，保留待对账：${error.message}`);
              continue;
            }
            currentHead = realHeadSha(livePr?.headSha);
            if (!livePr?.number || !currentHead) {
              result.errors.push(`${item.repo} PR #${number}：对账前未查到 PR 当前 head，保留待对账`);
              continue;
            }
          }
          if (reviewedHead && currentHead && reviewedHead !== currentHead) {
            const busy = runs.some(other => matchesPrRule(other?.rule, route.reviewRule) && runPrNumber(other) === number
              && !TERMINAL_RUN_STATES.has(String(other?.state ?? '').toLowerCase()));
            if (!busy) {
              const roundNum = Number(item.round) || 1;
              const event = buildReviewRequest({
                repo: item.repo, pr: number, branch: item.branch, headSha: currentHead, session: item.session, project: item.project,
                round: roundNum, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0, type: route.reviewType, subject,
                ...(item.overLimitReviewActive ? { overLimit: true } : {}),
                ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
              });
              event.id = `${event.id}:reconcile-${run.id}`;
              event.summary = `PR #${number} 旧结论对账后对新提交重新审阅`;
              // 投递失败保留原 unknown 记录，下轮重试对账（不能删记录，否则下轮会按旧 findings 派返工）。
              let postedReconcile = null;
              try { postedReconcile = await postEvent(event); }
              catch (error) { result.errors.push(`${item.repo} PR #${number}：对账重审投递失败：${error.message}`); continue; }
              notePostedEvent(item, event, postedReconcile, { kind: 'reconcile-to-review', sourceRun: run });
              item.reviewHead = currentHead; delete item.reviewHeadPending;
              item.lastHealAt = at;
              result.healed.push(number);
            }
            item.releaseLegacyClaim = true;
            result.reconciled.push(number);
            log(`[pr-review-chain] 对账旧 unknown 记录：${item.repo || ''} PR #${number} run ${run.id} 实为 ${verdict.kind}（审的是旧提交 ${String(reviewedHead).slice(0, 8)}），${busy ? '已有在途审阅' : '对当前提交重新请求审阅'}`);
            state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, reconciled: true, staleHead: reviewedHead };
            continue;
          }
          delete state.reported[reportKey];
          result.reconciled.push(number);
          if (review) item.releaseLegacyClaim = true;
          log(`[pr-review-chain] 对账旧 unknown 记录：${item.repo || ''} PR #${number} run ${run.id} 重新判定为 ${verdict.kind}，补做回传`);
        }
        if (item.done && (verdict.kind === 'changes' || verdict.kind === 'rework-done' || verdict.kind === 'escalate')) continue;
        const findingsSummary = extractFindingsSummary(verdictText);
        const round = Number(item.round) || 1;
        // 审阅轮跑完却认不出结论是异常：不能当「无需回传」静默结案，否则返工、合并、复审全都不触发，
        // 占位也没人收（2026-12-19 实证 run 67180，本机已累积 59 条）。回传作者会话并附输出尾部，
        // 由作者判断重审或交主人；送达后才写 reported（verdict: unparsed），送达失败按回传重试上限重试。
        if (review && verdict.kind === 'unknown' && !item.done) {
          // #1497/#1499：迟到的「认不出结论」不能只凭 run 输出字面量结案，先按 GitHub 实时状态核验 PR 真值。
          let prStateUpper = null;
          let stateProbeFailed = false;
          if (typeof lookupPrState === 'function') {
            try {
              const st = await lookupWithRepoAliases(lookupPrState, { repo: item.repo, pr: number, project: item.project });
              const stateText = String(st?.state ?? '').toUpperCase();
              if (['OPEN', 'MERGED', 'CLOSED'].includes(stateText)) prStateUpper = stateText;
              else stateProbeFailed = true;
            } catch { stateProbeFailed = true; }
          }
          // 2c：GitHub 查不到明确状态时绝不虚报终态、不标已处理，留待下轮 sweep 重试。
          if (stateProbeFailed) {
            result.errors.push(`${item.repo || ''} PR #${number}：审阅 run ${run.id} 无结论且 PR 状态核实失败，保留待下轮重试`);
            // PRD R5/#1501：核实失败也向主线对账传 unknown（state:null、verified:false），不覆盖已有可信状态。
            if (notifyPrFact) await notifyPrFact({ number, repo: item.repo, state: null, verified: false, project: item.project, session: item.session });
            continue;
          }
          // 2a：PR 已合并 → 严禁发 unparsed 唤醒；未发过 merged 唤醒时补发 1 次幂等 merged 并结案。
          if (prStateUpper === 'MERGED') {
            await closeTrackedPr(item, 'MERGED');
            state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: 'merged', closed: true, lateUnparsed: true };
            result.reconciled.push(number);
            log(`[pr-review-chain] ${item.repo || ''} PR #${number} 审阅 run ${run.id} 迟到的无结论已按 GitHub 实际 MERGED 收口（不发 unparsed）`);
            continue;
          }
          // 2b：PR 已关闭（非合并）→ 绝不按 MERGED 处理，抑制重审提示并标记结案。
          if (prStateUpper === 'CLOSED') {
            await closeTrackedPr(item, 'CLOSED');
            state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: 'closed', closed: true, lateUnparsed: true };
            result.reconciled.push(number);
            log(`[pr-review-chain] ${item.repo || ''} PR #${number} 审阅 run ${run.id} 迟到的无结论已按 GitHub 实际 CLOSED 收口（不当 MERGED、不发重审提示）`);
            continue;
          }
          // 3：PR 仍开放（含「Waiting for CI」/ 仅「[对齐门]」首行的截断输出）→ 同 head 有界自动重审。
          if (prStateUpper === 'OPEN' && typeof lookupPr === 'function') {
            const outcome = await tryAutoRereview(item, { runId: run.id, reason: isWaitingForCiSummary(verdictText) ? 'waiting-for-ci' : (isAlignmentGateOnlySummary(verdictText) ? 'alignment-gate-only' : 'unparsed') });
            if (outcome === 'pending') {
              // 本轮既不误报也不重审：不写 reported，下轮 sweep 复查 CI 是否转绿。
              result.unparsed.push(number);
              item.unparsedReviewRun = String(run.id);
              item.releaseLegacyClaim = true;
              continue;
            }
            if (outcome === 'dispatched' || outcome === 'limit' || outcome === 'ci-failed' || outcome === 'closed') {
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: outcome === 'dispatched' ? 'rereview-dispatched' : (outcome === 'closed' ? 'merged' : 'unparsed'), reconciled: true, rereviewRound: normalizeRereviewRound(item.rereviewCount) };
              result.unparsed.push(number);
              item.unparsedReviewRun = String(run.id);
              item.releaseLegacyClaim = true;
              continue;
            }
            if (outcome === 'error') continue; // 查 PR 失败：不虚报、不标已处理，下轮重试
          }
          item.unparsedReviewRun = String(run.id);
          // 这轮可能没走到「释放占位」那一步；新式 holder 按 run 终态自动释放，旧式单段 holder 在无在途审阅时释放。
          item.releaseLegacyClaim = 'unparsed-verdict';
          result.unparsed.push(number);
          log(`[pr-review-chain] ${item.repo || ''} PR #${number} 审阅 run ${run.id} 已结束但认不出结论，回传作者会话`);
          const text = buildReviewReport({ verdict: { kind: 'unparsed', stage: 'review', runId: run.id, tail: summaryTail(verdictText) }, pr: number, round });
          const formatted = item.repo ? text.replace(`PR #${number}`, `${item.repo} PR #${number}`) : text;
          try { await queueWake(item, 'unparsed', formatted, { runId: run.id, reportKey, scope: positiveInt(run.id) || round }); }
          catch (error) { result.errors.push(`${item.repo} PR #${number}：未识别结论回传失败：${error.message}`); }
          continue;
        }
        try {
          // 项目自带闭环（审阅规则自己发返工）时只转告结论；轮次按审阅结论计数
          let overrideReportVerdict = null;
          if (review && ['changes', 'clean', 'needs-owner', 'escalate'].includes(verdict.kind)) {
            const reviewedHead = extractHeadShaFromRun(run) || realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead) || null;
            if (reviewedHead) {
              item.lastReviewedHead = reviewedHead;
              if (!realHeadSha(item.reviewHead)) { item.reviewHead = reviewedHead; delete item.reviewHeadPending; }
            }
            item.priorReview = buildPriorReviewClue(root, run, { round, headSha: reviewedHead, verdict: verdict.kind });
          }
          if (review && verdict.kind === 'escalate') {
            const hasOtherInflightReview = runs.some(other => other !== run && matchesPrRule(other?.rule, route.reviewRule)
              && runPrNumber(other) === number && !TERMINAL_RUN_STATES.has(String(other?.state ?? '').toLowerCase()));
            // 先于重派升档事件释放本轮残留占位，避免新派出的高档审阅撞上「他人占位」；若顺带查出 PR 已合并/关闭则直接收口。
            await reconcileTerminalClaims(item, { trigger: 'escalate', releaseLegacy: !hasOtherInflightReview });
            if (item.done) {
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: 'escalate', closed: true };
              continue;
            }
            if (!inspectClaim) item.releaseLegacyClaim = true;
            const currentMinTier = normalizePrTier(item.minTier, 'light');
            const runTier = extractTierFromRun(run);
            const runEscRound = extractEscalationRoundFromRun(run);
            const currentEscRound = Number(item.escalationRound) || 0;
            // 晚到的旧低档/旧升档轮次结果：不再重复升档，避免同一提交反复升档循环。
            const staleEscalation = (runEscRound !== null && runEscRound < currentEscRound)
              || (runTier && maxPrTier(runTier, currentMinTier) !== runTier);
            if (staleEscalation) {
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: 'escalate', skippedStaleEscalation: true };
              continue;
            }
            const observedTier = runTier ? maxPrTier(currentMinTier, runTier) : currentMinTier;
            const stepped = nextPrTier(observedTier);
            const targetTier = stepped
              ? (verdict.targetTier ? maxPrTier(stepped, verdict.targetTier) : stepped)
              : null;
            if (!targetTier || currentEscRound >= 2) {
              item.minTier = 'heavy';
              overrideReportVerdict = { ...verdict, kind: 'escalate-capped' };
            } else {
              const targetHead = extractHeadShaFromRun(run) || realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead) || '';
              const nextEscRound = currentEscRound + 1;
              const escalateEvent = buildReviewRequest({
                repo: item.repo, pr: number, branch: item.branch, headSha: targetHead, session: item.session, project: item.project,
                round, minTier: targetTier, escalationRound: nextEscRound, type: route.reviewType, subject,
                ...(item.overLimitReviewActive ? { overLimit: true } : {}),
                ...(item.priorReview ? { priorReview: item.priorReview } : {}),
              });
              notePostedEvent(item, escalateEvent, await postEvent(escalateEvent), { kind: 'review-to-escalate', sourceRun: run });
              item.minTier = targetTier;
              item.escalationRound = nextEscRound;
              if (targetHead) item.reviewHead = targetHead;
              item.lastHealAt = at;
              result.escalated.push(number);
              log(`[pr-review-chain] 审阅升档复审：${item.repo || ''} PR #${number} ${observedTier} → ${targetTier}（第 ${nextEscRound} 次升档，同提交 ${String(targetHead).slice(0, 8)}）`);
            }
          } else if (review && verdict.kind === 'changes' && (item.overLimitReviewActive || round > MAX_REVIEW_ROUNDS)) {
            item.overLimitReviewActive = false;
            item.overLimitStopped = true;
            item.stuck = true;
            overrideReportVerdict = { ...verdict, kind: 'over-limit-changes' };
          } else if (!route.selfLoop && review && verdict.kind === 'changes' && route.reworkType && !reviewRoundsExhausted(round)) {
            const canonicalItemRepo = canonicalizeRepo(item.repo) || item.repo;
            const observedFromRuns = latestObservedReworkTier(route.reworkRule, number, item.repo);
            const priorReworkTier = (observedFromRuns && item.reworkTier)
              ? maxPrTier(observedFromRuns, item.reworkTier)
              : (observedFromRuns || item.reworkTier || null);
            const reworkDispatch = resolvePrReworkDispatchType(rules, route.reworkType, { round, currentTier: priorReworkTier });
            if (reworkDispatch.escalated) {
              recordObservedReworkTier(item, reworkDispatch.tier);
              log(`[pr-review-chain] 轻模型二轮返工阶梯升档：${item.repo || ''} PR #${number} 第 ${round} 轮返工 ${reworkDispatch.fromTier} → ${reworkDispatch.tier}（事件 ${reworkDispatch.type}）`);
            } else if (priorReworkTier) {
              recordObservedReworkTier(item, priorReworkTier);
            }
            const reworkEvent = { id: `console:pr-rework:${String(canonicalItemRepo).replace(/[^A-Za-z0-9._-]/g, '_')}:${number}:${run.id}`, type: reworkDispatch.type, subject, summary: `PR #${number} 返工（第 ${round} 轮审阅有 P0–P2）`,
              detail: JSON.stringify({ pr: number, branch: item.branch, repo: item.repo, round, reviewRun: run.id, ...(reworkDispatch.escalated ? { reworkTier: reworkDispatch.tier, escalatedFromTier: reworkDispatch.fromTier } : {}), ...(findingsSummary ? { findingsSummary } : {}) }) };
            notePostedEvent(item, reworkEvent, await postEvent(reworkEvent), { kind: 'review-to-rework', sourceRun: run });
            result.reworked.push(number);
          } else if (!route.selfLoop && !review && verdict.kind === 'rework-done') {
            let prInfo = null;
            try { prInfo = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
            catch (error) {
              item.reviewHeadPending = true;
              result.errors.push(`${item.repo} PR #${number}：返工后查 PR head 失败：${error.message}`);
              continue;
            }
            if (!prInfo?.number) {
              if (await closeTrackedPr(item)) state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, closed: true };
              continue;
            }
            const realHead = realHeadSha(prInfo.headSha);
            if (!realHead) {
              item.reviewHeadPending = true;
              result.errors.push(`${item.repo} PR #${number}：返工后未查到 PR 真实 head，保留待补标记下轮重试`);
              continue;
            }
            delete item.reviewHeadPending;
            const baselineHead = realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead);
            const headAdvanced = Boolean(baselineHead && realHead !== baselineHead);
            if (verdict.count === 0 && !headAdvanced) {
              // 空查 REWORK-DONE: 0 且 head 未前进：不派复审，同一 head 仅通知一次项目调度会话
              if (item.emptyReworkNotifiedHead !== realHead) {
                const emptyText = buildReviewReport({ verdict: { ...verdict, kind: 'rework-empty' }, pr: number, round, findingsSummary });
                const formattedEmpty = item.repo ? emptyText.replace(`PR #${number}`, `${item.repo} PR #${number}`) : emptyText;
                item.emptyReworkNotifiedHead = realHead;
                await queueWake(item, 'rework-empty', formattedEmpty, { runId: run.id, reportKey, scope: positiveInt(run.id) || 'empty' });
              } else {
                state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: 'rework-empty', skippedDuplicate: true };
              }
              continue;
            }
            if (item.overLimitStopped) {
              log(`[pr-review-chain] ${item.repo || ''} PR #${number} 超限复审后已停止自动循环，跳过返工 run ${run.id}`);
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, skippedOverLimitStopped: true };
              continue;
            }
            const isOverLimit = reviewRoundsExhausted(round);
            if (isOverLimit && item.overLimitReviewHead === realHead) {
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, skippedDuplicateOverLimit: true };
              continue;
            }
            const nextRound = round + 1;
            let priorReview = item.priorReview || null;
            if (!priorReview || Number(priorReview.round) !== round) {
              const prevReviewRun = [...runs]
                .filter(r => matchesPrRule(r?.rule, route.reviewRule) && r?.state === 'done' && runPrNumber(r) === number && runVerdict(root, r).verdict.kind === 'changes')
                .sort((a, b) => (runFinishedAt(b) || Number(b.id) || 0) - (runFinishedAt(a) || Number(a.id) || 0))[0];
              if (prevReviewRun) priorReview = buildPriorReviewClue(root, prevReviewRun, { round, headSha: baselineHead, verdict: 'changes' });
              if (priorReview) item.priorReview = priorReview;
            }
            const reviewEvent = buildReviewRequest({
              repo: item.repo, pr: number, branch: item.branch, headSha: realHead, session: item.session, project: item.project, round: nextRound,
              minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0,
              type: route.reviewType, subject, ...(nextRound >= 2 && priorReview ? { priorReview } : {}),
              ...(isOverLimit ? { overLimit: true } : {}),
            });
            if (!isOverLimit && baselineHead && realHead === baselineHead) {
              reviewEvent.id = `${reviewEvent.id}:r${nextRound}`;
            } else if (isOverLimit && baselineHead && realHead === baselineHead) {
              reviewEvent.id = `${reviewEvent.id}:over-limit`;
            }
            notePostedEvent(item, reviewEvent, await postEvent(reviewEvent), { kind: 'rework-to-review', sourceRun: run });
            item.round = nextRound; // 投成功后才推进轮次，失败重试不会多算
            item.reviewHead = realHead;
            delete item.emptyReworkNotifiedHead;
            if (isOverLimit) {
              item.overLimitReviewHead = realHead;
              item.overLimitReviewActive = true;
            }
            result.reworked.push(number);
          }
          const reportVerdict = overrideReportVerdict
            || (review && reviewRoundsExhausted(round) && verdict.kind === 'changes'
              ? { ...verdict, kind: 'blocked' }
              : verdict);
          const text = review
            ? buildReviewReport({ verdict: reportVerdict, pr: number, round, findingsSummary })
            : (['blocked', 'needs-owner'].includes(verdict.kind) ? buildReviewReport({ verdict, pr: number, round, findingsSummary }) : null);
          if (route.selfLoop && review && verdict.kind !== 'escalate') item.round = round + 1;
          if (review && ['merged', 'clean'].includes(verdict.kind)) item.overLimitReviewActive = false;
          if (review && verdict.kind === 'merged') item.done = true;
          // 兼容旧审阅执行器的单段 holder（hub-pr-review-<PR号>）：这轮审阅已经终态且
          // 结论被成功处理，下一阶段在确认没有仍在途的审阅后释放，避免正常结束也遗留占位。
          if (review && verdict.kind !== 'unknown') item.releaseLegacyClaim = 'terminal-run';
          if (text) {
            const formatted = item.repo ? text.replace(`PR #${number}`, `${item.repo} PR #${number}`) : text;
            await queueWake(item, reportVerdict.kind, formatted, {
              runId: run.id, reportKey, reportVerdict: overrideReportVerdict?.kind || verdict.kind,
              scope: positiveInt(run.id) || round,
            });
          } else {
            state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, ...(verdict.kind === 'unknown' ? { reconciled: true } : {}) };
          }
        } catch (error) { result.errors.push(`${item.repo} PR #${number}：回传失败：${error.message}`); }
      }

      // 3. 终态占位即时释放 & 自愈：跟踪中的 PR 卡住时无模型重派。两类死锁（2026-12-08 实证 #734/#742）：
      //    a) 审阅期间作者又推了提交——旧 head 的结论被「审后有新提交」拒合，新 head 无人审；
      //    b) 审阅通过但当时 CI 未跑完——审阅员收工，之后无人合并。
      //    合并/关闭的 PR 标 done 停止跟踪；真实 holder 已进入终态的残留占位不受自愈宽限期限制、立即释放。
      const activeProbeIds = new Set();
      for (const item of Object.values(state.prs)) {
        if (!item?.number || isDagOwnedItem(item)) continue;
        const route = await routeForItem(item);
        const withinHealGrace = Boolean(item.lastHealAt && at - item.lastHealAt < HEAL_GRACE_MS);
        const inflight = route
          ? runs.filter(run => (matchesPrRule(run.rule, route.reviewRule) || matchesPrRule(run.rule, route.reworkRule))
            && !TERMINAL_RUN_STATES.has(String(run.state ?? '').toLowerCase()) && runPrNumber(run) === item.number)
          : [];
        // 僵死审阅自愈（#790 / #823）：接单超阈值且同时满足无心跳/无输出增长或进程已不存在才取消、释放占位并按同 head 重投。
        let stuck = null;
        if (!item.stuck && route && !withinHealGrace) {
          for (const run of inflight) {
            if (!matchesPrRule(run.rule, route.reviewRule)) continue;
            const startedAt = Date.parse(run.createdAt || run.created_at || run.claimedAt || run.claimed_at || '');
            if (!Number.isFinite(startedAt)) continue;
            const probeKey = String(run.id);
            activeProbeIds.add(probeKey);
            const assessment = assessReviewRunLiveness(run, {
              root, at, startedAt, prevProbe: state.runProbes[probeKey] || null,
              stuckMs: effectiveStuckMs, silenceMs: effectiveSilenceMs, isProcessAlive,
            });
            state.runProbes[probeKey] = assessment.probe;
            if (assessment.stuck) { stuck = run; break; }
          }
        }
        if (stuck) {
          await reconcileTerminalClaims(item);
          if (item.done) continue;
          const retries = Number(item.stuckRetry?.count) || 0;
          if (!cancelRun || !releaseClaim) {
            result.errors.push(`${item.repo} PR #${item.number}：审阅 run ${stuck.id} 疑似僵死，但自愈依赖未注入`);
            continue;
          }
          if (retries >= MAX_STUCK_REVIEW_RETRIES) {
            item.stuck = true;
            try { await queueWake(item, 'review-stuck', `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 的审阅会话连续 ${retries} 次僵死（接单 ${Math.round((at - Date.parse(stuck.createdAt || stuck.created_at)) / 60000)} 分钟无结论），已停止自动重试，请人工查看。`, { runId: stuck.id }); }
            catch (error) { result.errors.push(`${item.repo} PR #${item.number}：僵死升级唤醒失败：${error.message}`); }
            log(`[pr-review-chain] 审阅连续 ${retries} 次僵死：${item.repo} PR #${item.number} 停止自动重试，已升级作者会话`);
            continue;
          }
          try { await cancelRun(stuck.id); cancelledRunIds.add(String(stuck.id)); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：取消僵死审阅 run ${stuck.id} 失败：${error.message}`); continue; }
          if (inspectClaim) {
            await reconcileTerminalClaims(item, { trigger: 'stuck-cancel' });
          } else {
            try { await releaseClaim({ repo: item.repo, pr: item.number, holder: `hub-pr-review-${item.number}` }); }
            catch (error) { result.errors.push(`${item.repo} PR #${item.number}：释放僵死占位失败（继续重投，审阅会先试占位）：${error.message}`); }
          }
          if (item.done) continue;
          let prHead = null;
          try { prHead = realHeadSha((await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }))?.headSha); } catch { prHead = null; }
          const roundNum = Number(item.round) || 1;
          const event = buildReviewRequest({
            repo: item.repo, pr: item.number, branch: item.branch, headSha: prHead || realHeadSha(item.reviewHead) || undefined, session: item.session, project: item.project,
            round: roundNum, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0, type: route.reviewType, subject: route.subject(item.number),
            ...(item.overLimitReviewActive ? { overLimit: true } : {}),
            ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
          });
          event.id = `${event.id}:stuck-retry-${retries + 1}`;
          event.summary = `PR #${item.number} 审阅僵死已重投（第 ${retries + 1} 次）`;
          let postedStuckRetry = null;
          try { postedStuckRetry = await postEvent(event); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：僵死重投失败：${error.message}`); continue; }
          notePostedEvent(item, event, postedStuckRetry, { kind: 'heal-to-review', sourceRun: stuck });
          item.stuckRetry = { count: retries + 1, at }; item.lastHealAt = at;
          result.healed.push(item.number);
          log(`[pr-review-chain] 审阅僵死自愈：${item.repo} PR #${item.number} 取消 run ${stuck.id}，按同 head 重投（第 ${retries + 1} 次）`);
          continue;
        }
        const releaseLegacyTrigger = item.releaseLegacyClaim === 'unparsed-verdict' ? 'unparsed-verdict' : 'terminal-run';
        const releaseLegacy = Boolean(item.releaseLegacyClaim
          && !inflight.some(run => matchesPrRule(run.rule, route.reviewRule)));
        await reconcileTerminalClaims(item, { trigger: releaseLegacyTrigger, releaseLegacy });
        if (releaseLegacy) delete item.releaseLegacyClaim;
        if (item.done || item.stuck || !route || (withinHealGrace && !item.pendingRereview)) continue;
        const busy = inflight.length > 0;
        if (busy) continue;
        let pr = null;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
        catch (error) {
          item.reviewHeadPending = true;
          result.errors.push(`${item.repo} PR #${item.number}：自愈查 PR 失败：${error.message}`);
          continue;
        }
        if (!pr?.number) { await closeTrackedPr(item); continue; }
        const head = realHeadSha(pr.headSha);
        if (!head) {
          item.reviewHeadPending = true;
          result.errors.push(`${item.repo} PR #${item.number}：自愈未查到 PR 真实 head，保留待补标记下轮重试`);
          continue;
        }
        delete item.reviewHeadPending;
        // #1504：历史遗留的「等 CI 暂缓重审」条目在此复查——CI 转绿就按同 head 有界重审，未转绿继续等。
        if (item.pendingRereview) {
          const outcome = await tryAutoRereview(item, { pr, runId: item.pendingRereview.runId, reason: item.pendingRereview.reason || 'unparsed' });
          if (outcome !== 'blocked') continue; // dispatched/limit/pending/error 都交给下轮 sweep 再判
        }
        const baselineHead = realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead);
        if (baselineHead && head !== baselineHead) {
          // 死锁 a：head 前进。事件 ID 按 head 幂等，同一 head 不会重复派。
          const roundNum = Number(item.round) || 1;
          const isOverLimit = reviewRoundsExhausted(roundNum);
          if (isOverLimit) {
            if (item.overLimitStopped || item.overLimitReviewHead === head) continue;
            const nextRound = roundNum + 1;
            const overLimitEvent = buildReviewRequest({
              repo: item.repo, pr: item.number, branch: item.branch, headSha: head, session: item.session, project: item.project,
              round: nextRound, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0, type: route.reviewType, subject: route.subject(item.number),
              overLimit: true,
              ...(item.priorReview ? { priorReview: item.priorReview } : {}),
            });
            try {
              notePostedEvent(item, overLimitEvent, await postEvent(overLimitEvent), { kind: 'heal-to-review' });
            } catch (error) { result.errors.push(`${item.repo} PR #${item.number}：超限复审投递失败：${error.message}`); continue; }
            item.round = nextRound; item.reviewHead = head; item.overLimitReviewHead = head; item.overLimitReviewActive = true;
            item.lastHealAt = at; item.reheadAt = at; delete item.emptyReworkNotifiedHead;
            result.healed.push(item.number);
            log(`[pr-review-chain] 超限后 head 前进自愈：${item.repo} PR #${item.number} 对新提交 ${String(head).slice(0, 8)} 发起超限复审（第 ${nextRound} 轮）`);
            continue;
          }
          const headEvent = buildReviewRequest({
            repo: item.repo, pr: item.number, branch: item.branch, headSha: head, session: item.session, project: item.project,
            round: roundNum, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0, type: route.reviewType, subject: route.subject(item.number),
            ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
          });
          try {
            notePostedEvent(item, headEvent, await postEvent(headEvent), { kind: 'heal-to-review' });
          } catch (error) { result.errors.push(`${item.repo} PR #${item.number}：新提交重派审阅失败：${error.message}`); continue; }
          item.reviewHead = head; item.lastHealAt = at; item.reheadAt = at; delete item.emptyReworkNotifiedHead;
          result.healed.push(item.number);
          log(`[pr-review-chain] head 前进自愈：${item.repo} PR #${item.number} 对新提交 ${String(head).slice(0, 8)} 重派审阅`);
          continue;
        }
        // 老条目首次见真实 head：钉住基线，之后的变动才能被识别（本轮不动作）。
        if (!baselineHead) { item.reviewHead = head; continue; }
        item.reviewHead = head;
        // 死锁 b：最新审阅结论 CLEAN 但过了宽限仍 open。
        const latestReview = runs.filter(run => matchesPrRule(run.rule, route.reviewRule) && run.state === 'done' && runPrNumber(run) === item.number)
          .sort((a, b) => (runFinishedAt(b) || 0) - (runFinishedAt(a) || 0))[0];
        if (!latestReview || runVerdict(root, latestReview).verdict.kind !== 'clean') continue;
        const finishedAt = runFinishedAt(latestReview);
        // 结论先于最近一次 head 前进重派 → 它审的是旧 head，不能作为「当前 head 审过未合并」的依据
        if (item.reheadAt && finishedAt && finishedAt <= item.reheadAt) continue;
        if (!finishedAt || at - finishedAt < MERGE_GRACE_MS) continue;
        const retries = Number(item.mergeRetry?.count) || 0;
        if (retries >= MAX_MERGE_RETRIES) {
          item.stuck = true;
          try { await queueWake(item, 'merge-stuck', `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 审阅通过但合并重试 ${retries} 次仍未完成，已停止自动重试，请人工查看（常见原因：CI 持续失败或审阅占位冲突）。`, { runId: latestReview.id }); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：卡住升级唤醒失败：${error.message}`); }
          log(`[pr-review-chain] 合并重试 ${retries} 次仍未完成：${item.repo} PR #${item.number} 停止自动重试，已升级作者会话`);
          continue;
        }
        const event = buildReviewRequest({ repo: item.repo, pr: item.number, branch: item.branch, headSha: head || `merge-retry-${retries + 1}`, session: item.session, project: item.project, round: Number(item.round) || 1, minTier: item.minTier || 'light', escalationRound: Number(item.escalationRound) || 0, type: route.reviewType, subject: route.subject(item.number) });
        event.id = `${event.id}:merge-retry-${retries + 1}`; // 同 head 的原始 ID 已被 Hub 去重，重试要换新 ID
        event.summary = `PR #${item.number} 审阅通过未合并，重派合并（第 ${retries + 1} 次）`;
        let postedMergeRetry = null;
        try { postedMergeRetry = await postEvent(event); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：合并重试投递失败：${error.message}`); continue; }
        notePostedEvent(item, event, postedMergeRetry, { kind: 'heal-to-review', sourceRun: latestReview });
        item.mergeRetry = { count: retries + 1, at }; item.lastHealAt = at;
        result.healed.push(item.number);
        log(`[pr-review-chain] 合并未完成自愈：${item.repo} PR #${item.number} 重派合并审阅（第 ${retries + 1} 次）`);
      }
      for (const probeKey of Object.keys(state.runProbes)) {
        if (!activeProbeIds.has(probeKey)) delete state.runProbes[probeKey];
      }
    } catch (error) {
      result.errors.push(`巡检失败：${error.message}`);
    }
    // 巡检跑的这一小会儿里，登记 CLI 可能已把新 PR 写进状态文件；落盘前并回来，不整文件覆写抹掉。
    try { mergeExternalTables(state, readJson(stateFile, null)); } catch { /* 读不到就按内存态落盘 */ }
    // 状态只保留最近的条目，防止无界增长。
    for (const table of ['prs', 'reported', 'resolved', 'unrouted']) {
      const keys = Object.keys(state[table]);
      let toTrim = keys.length - STATE_LIMIT;
      for (const key of keys) {
        if (toTrim <= 0) break;
        if (table === 'prs' && Object.values(state.prs[key]?.pendingWake || {}).some(wake =>
          (!wake.deliveredAt && wake.attempts < MAX_WAKE_ATTEMPTS)
          || (ensureWakeMarker && wake.deliveredAt && wake.markPr && !wake.markerOk && (wake.markerAttempts || 0) < MAX_WAKE_MARKER_ATTEMPTS))) continue;
        delete state[table][key];
        toTrim -= 1;
      }
    }
    for (const [key, pending] of Object.entries(state.pendingHandoffs)) {
      if (!pending || (Number.isFinite(pending.recordedAt) && at - pending.recordedAt > PENDING_HANDOFF_TTL_MS)) {
        delete state.pendingHandoffs[key];
      }
    }
    const pendingHandoffKeys = Object.keys(state.pendingHandoffs);
    for (let i = 0; i < pendingHandoffKeys.length - PENDING_HANDOFF_LIMIT; i += 1) {
      delete state.pendingHandoffs[pendingHandoffKeys[i]];
    }
    try { writeJsonAtomic(stateFile, state); } catch (error) { result.errors.push(`状态落盘失败：${error.message}`); }
    result.metrics = {
      startedAt: isoAt,
      finishedAt: new Date(now()).toISOString(),
      durationMs: Math.max(0, Date.now() - wallStart),
      hubRequests: requestCounts.hub,
      githubRequests: requestCounts.github,
      handoffs,
    };
    if (result.errors.length) log(`[pr-review-chain] 部分失败（下轮重试）：${result.errors.join('；')}`);
    return result;
  }

  return { sweep };
}

const DEFAULT_SWEEP_SCRIPT = path.resolve(DEFAULT_SCRIPT_DIR, 'scripts', 'pr-review-sweep.mjs');
const MAX_SEEN_TERMINAL_RUNS = 2000;

function isPrReviewOrReworkRuleName(name) {
  const text = String(name ?? '');
  return text.startsWith('PR独立审阅') || text.startsWith('PR返工');
}

function isRouterRun(run) {
  return String(run?.agent || '').startsWith('pr-dispatch-router-')
    || String(run?.summary || '').startsWith('PR 分档路由已投递 ');
}

function runRepoFromEvents(run) {
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    if (typeof detail?.repo === 'string' && detail.repo.trim()) return detail.repo.trim();
  }
  return null;
}

/** 识别巡检子进程是否撞锁（G4：退出码 75 或 JSON status=lock_busy / lockBusy=true）。 */
export function isSweepLockBusyResult(outcome) {
  if (!outcome || typeof outcome !== 'object') return false;
  if (outcome.lockBusy === true) return true;
  if (Number(outcome.code) === SWEEP_LOCK_BUSY_EXIT_CODE || Number(outcome.exitCode) === SWEEP_LOCK_BUSY_EXIT_CODE) return true;
  if (outcome.status === SWEEP_LOCK_BUSY_STATUS || outcome.code === 'LOCK_BUSY') return true;
  const parsed = outcome.data && typeof outcome.data === 'object' ? outcome.data : parseJsonSafe(outcome.stdout);
  if (parsed && typeof parsed === 'object') {
    if (parsed.lockBusy === true || parsed.status === SWEEP_LOCK_BUSY_STATUS || parsed.code === 'LOCK_BUSY') return true;
  }
  return false;
}

/**
 * 判断一条 Hub run 是否属于「已追踪 PR 的审阅/返工全终态」（修正 F3）：
 * - 覆盖 done / failed / canceled / cancelled / error / timeout 等全部终态，确保失败或取消也能即时释放占位；
 * - 忽略非 PR 规则、分档路由代理 run、未追踪 PR 及已结案且无未送达唤醒的 PR。
 */
export function isTrackedPrTerminalRun(run, { trackedPrs = {}, runs = [], cards = [], root = null } = {}) {
  if (!run || typeof run !== 'object') return null;
  const state = String(run.state ?? '').toLowerCase();
  if (!TERMINAL_RUN_STATES.has(state)) return null;
  if (!isPrReviewOrReworkRuleName(run.rule) || isRouterRun(run)) return null;
  const items = Object.values(trackedPrs || {}).filter(item => item && typeof item === 'object' && item.number && (
    !item.done
    || Object.values(item.pendingWake || {}).some(wake => !wake?.deliveredAt && (wake?.attempts || 0) < MAX_WAKE_ATTEMPTS)
  ));
  if (!items.length) return null;

  const rid = positiveInt(run.id);
  const runRepo = runRepoFromEvents(run);
  const resolved = resolveRunPr(run, { root, runs, cards });
  for (const item of items) {
    const knownRunIds = new Set([
      ...(Array.isArray(item.reviewRunIds) ? item.reviewRunIds : []),
      item.runId,
      item.reviewRunId,
    ].map(positiveInt).filter(Boolean));
    const matchedByRunId = Boolean(rid && knownRunIds.has(rid));
    const matchedByPr = Boolean(
      resolved.number
      && Number(item.number) === Number(resolved.number)
      && (!runRepo || !item.repo || sameRepo(runRepo, item.repo)),
    );
    if (matchedByRunId || matchedByPr) {
      return {
        pr: Number(item.number),
        repo: item.repo || runRepo || null,
        runId: rid ?? String(run.id ?? ''),
        rule: run.rule,
        state,
        runFinishedAt: isoOrNull(run.finishedAt ?? run.finished_at),
      };
    }
  }
  return null;
}

function defaultRunSweepSubprocess({
  root, consoleUrl = null, scriptPath = DEFAULT_SWEEP_SCRIPT, nodePath = process.execPath, observedAt = null, timeoutMs = 120_000,
}) {
  const args = [scriptPath, '--json'];
  if (consoleUrl) args.push('--console', consoleUrl);
  if (observedAt) args.push('--observed-at', observedAt);
  const env = {
    ...process.env,
    AGENT_AUTOLOOP_HOME: root,
    ...(observedAt ? { PR_REVIEW_EDGE_OBSERVED_AT: observedAt } : {}),
  };
  return new Promise(resolve => {
    execFile(nodePath, args, { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const parsed = parseJsonSafe(String(stdout || '').trim());
      if (!error) {
        resolve({ ok: true, code: 0, lockBusy: isSweepLockBusyResult({ data: parsed }), status: parsed?.status || 'ok', data: parsed, stdout, stderr });
        return;
      }
      const exitCode = Number.isInteger(error.code) ? error.code : null;
      const lockBusy = isSweepLockBusyResult({ code: exitCode, data: parsed, stdout });
      resolve({
        ok: false,
        code: exitCode,
        lockBusy,
        status: lockBusy ? SWEEP_LOCK_BUSY_STATUS : (parsed?.status || 'error'),
        data: parsed,
        stdout,
        stderr,
        error: error.message,
      });
    });
  });
}

/**
 * PR 审阅/返工事件边沿单飞补位触发器（Spec 2.4 #3 / F1–F4 / G1–G4 / Issue #1639 P1-1）：
 * - 独立于 createHubSnapshot 导出，由外层装配通过 attachPrReviewEdgeSweeper 注册到 hubSnapshot.onPersisted；
 * - onSnapshot 严格同步且只置边沿标记，绝不等待子进程完成（消除 F2 死锁）；
 * - 仅响应已追踪 PR 的审阅/返工全终态（done/failed/canceled 等，修正 F3），合并同批边沿并施加最小防抖间隔（防止 G3 放大巡检）；
 * - 回调外单飞拉起 scripts/pr-review-sweep.mjs；启动时补扫一次防重启漏边沿；撞锁（exit 75 / lock_busy）保留标记自动退避重试（修正 G4）；
 * - 首版强制保留每 5 分钟定时兜底且不做空载短路（严守 G1/G2）。
 */
export function createPrReviewEdgeSweeper({
  root,
  consoleUrl = null,
  scriptPath = DEFAULT_SWEEP_SCRIPT,
  nodePath = process.execPath,
  debounceMs = DEFAULT_EDGE_DEBOUNCE_MS,
  minIntervalMs = DEFAULT_EDGE_MIN_INTERVAL_MS,
  lockRetryMs = DEFAULT_EDGE_LOCK_RETRY_MS,
  maxLockRetries = DEFAULT_EDGE_MAX_LOCK_RETRIES,
  startupSweep = true,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  readTrackedPrs = null,
  runSweep = null,
  log = line => console.error(line),
} = {}) {
  if (!root) throw new Error('PR 边沿补位触发器需要运行目录');
  let started = false;
  let stopped = false;
  let pending = false;
  let pendingObservedAt = null;
  let pendingTriggers = [];
  let inFlight = null;
  let timer = null;
  let lastRunStartedAt = 0;
  let lockRetryCount = 0;
  const seenTerminal = new Map(); // runId -> terminalState
  const stats = { triggers: 0, coalesced: 0, launches: 0, lockBusyRetries: 0, lastError: null };

  const loadTrackedPrs = () => {
    if (typeof readTrackedPrs === 'function') return readTrackedPrs() || {};
    return readJson(path.join(root, SWEEP_STATE_FILE), { prs: {} })?.prs || {};
  };

  const rememberSeen = (runIdKey, state) => {
    seenTerminal.set(runIdKey, state);
    if (seenTerminal.size > MAX_SEEN_TERMINAL_RUNS) {
      const oldest = seenTerminal.keys().next().value;
      if (oldest !== undefined) seenTerminal.delete(oldest);
    }
  };

  const clearPendingTimer = () => {
    if (timer !== null) {
      clearTimer(timer);
      timer = null;
    }
  };

  const armTimer = delayMs => {
    if (stopped || timer !== null) return;
    timer = setTimer(() => {
      timer = null;
      void executeOnce();
    }, Math.max(0, delayMs));
    timer?.unref?.();
  };

  const nextDebounceDelay = (immediate = false) => {
    if (immediate) return 0;
    const sinceLast = lastRunStartedAt > 0 ? Math.max(0, minIntervalMs - Math.max(0, now() - lastRunStartedAt)) : 0;
    return Math.max(debounceMs, sinceLast);
  };

  const markPending = ({ reason = 'edge', matched = [], observedAt = null, immediate = false } = {}) => {
    if (stopped) return;
    const obs = isoOrNull(observedAt) || new Date(now()).toISOString();
    if (pending) stats.coalesced += Math.max(1, matched.length || 1);
    else stats.triggers += 1;
    pending = true;
    if (!pendingObservedAt) pendingObservedAt = obs;
    if (matched.length) pendingTriggers.push(...matched.slice(0, 50));
    else pendingTriggers.push({ reason, observedAt: obs });
    if (pendingTriggers.length > 100) pendingTriggers = pendingTriggers.slice(-100);
    if (inFlight || timer !== null) return;
    armTimer(nextDebounceDelay(immediate));
  };

  const executeOnce = () => {
    if (stopped || inFlight || !pending) return inFlight;
    const batch = pendingTriggers;
    const observedAt = pendingObservedAt;
    pending = false;
    pendingTriggers = [];
    pendingObservedAt = null;
    lastRunStartedAt = now();
    stats.launches += 1;
    let retryDelayMs = null;

    const runner = typeof runSweep === 'function'
      ? () => runSweep({ root, consoleUrl, observedAt, triggers: batch })
      : () => defaultRunSweepSubprocess({ root, consoleUrl, scriptPath, nodePath, observedAt });

    inFlight = Promise.resolve()
      .then(runner)
      .then(outcome => {
        if (isSweepLockBusyResult(outcome)) {
          lockRetryCount += 1;
          stats.lockBusyRetries += 1;
          if (lockRetryCount <= maxLockRetries) {
            // G4：保留待执行边沿标记并按退避自动重试，绝不因撞锁丢失补位。
            pending = true;
            if (!pendingObservedAt) pendingObservedAt = observedAt;
            pendingTriggers = [...batch, ...pendingTriggers].slice(-100);
            retryDelayMs = Math.min(lockRetryMs * (2 ** (lockRetryCount - 1)), 30_000);
          } else {
            stats.lastError = `边沿巡检连续撞锁 ${lockRetryCount} 次，交由 */5 定时兜底`;
            lockRetryCount = 0;
            log(`[pr-review-edge] ${stats.lastError}`);
          }
          return;
        }
        lockRetryCount = 0;
        if (outcome && outcome.ok === false && outcome.error) {
          stats.lastError = outcome.error;
        }
      })
      .catch(error => {
        stats.lastError = error?.message || String(error);
        log(`[pr-review-edge] 边沿巡检子进程失败：${stats.lastError}`);
      })
      .finally(() => {
        inFlight = null;
        if (stopped || !pending || timer !== null) return;
        armTimer(retryDelayMs !== null ? retryDelayMs : nextDebounceDelay(false));
      });
    return inFlight;
  };

  return {
    start() {
      stopped = false;
      if (started) return;
      started = true;
      if (startupSweep) markPending({ reason: 'startup', immediate: true });
    },
    stop() {
      stopped = true;
      pending = false;
      pendingTriggers = [];
      pendingObservedAt = null;
      clearPendingTimer();
    },
    onSnapshot(view) {
      if (stopped || !Array.isArray(view?.state?.runs)) return false;
      const runs = view.state.runs;
      const candidates = [];
      for (const run of runs) {
        if (!run || typeof run !== 'object') continue;
        const st = String(run.state ?? '').toLowerCase();
        if (!TERMINAL_RUN_STATES.has(st)) continue;
        if (!isPrReviewOrReworkRuleName(run.rule) || isRouterRun(run)) continue;
        const key = run.id != null ? String(run.id) : null;
        if (key && seenTerminal.get(key) === st) continue;
        candidates.push({ run, key, st });
      }
      if (!candidates.length) return false;
      const trackedPrs = loadTrackedPrs();
      const cards = Array.isArray(view.state.cards) ? view.state.cards : [];
      const matched = [];
      for (const { run, key, st } of candidates) {
        if (key) rememberSeen(key, st);
        const hit = isTrackedPrTerminalRun(run, { trackedPrs, runs, cards, root });
        if (hit) matched.push(hit);
      }
      if (!matched.length) return false;
      markPending({ reason: 'snapshot-edge', matched, observedAt: new Date(now()).toISOString() });
      return true;
    },
    notifyEdge(reason = 'manual') {
      markPending({ reason });
    },
    state() {
      return {
        started,
        stopped,
        pending,
        inFlight: Boolean(inFlight),
        lockRetryCount,
        stats: { ...stats },
      };
    },
    async waitForIdle() {
      while (inFlight) await inFlight;
    },
  };
}

/**
 * 独立受控的边沿补位装配工厂（Issue #1639 P1-1）：
 * 供生产入口挂载到 hubSnapshot.onPersisted，避免把子进程拉起写死在 createHubSnapshot 内部。
 */
export function attachPrReviewEdgeSweeper(hubSnapshot, options = {}) {
  if (!hubSnapshot || typeof hubSnapshot.onPersisted !== 'function') {
    throw new Error('attachPrReviewEdgeSweeper 需要支持 onPersisted 的 hubSnapshot 实例');
  }
  const sweeper = createPrReviewEdgeSweeper(options);
  const unsubscribe = hubSnapshot.onPersisted(view => {
    sweeper.onSnapshot(view);
  });
  if (options.autoStart !== false) sweeper.start();
  return {
    sweeper,
    stop() {
      unsubscribe();
      sweeper.stop();
    },
  };
}
