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
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import {
  MAX_REVIEW_ROUNDS, buildReviewReport, buildReviewRequest, canonicalizeRepo, extractFindingsSummary, parsePrCreate, parseReviewVerdict,
  prNumberFromEventId, prNumberFromSubject, prNumberFromText, repoAliasesFor, repoFromRemote, resolvePrRoute, reviewRoundsExhausted, sameRepo,
} from './pr-review-chain.mjs';
import { parseHubReviewHolder } from './review-claim.mjs';

export const SWEEP_STATE_FILE = 'pr-review-chain-state.json';
export const CLAIM_RELEASE_AUDIT_FILE = 'pr-review-claim-releases.jsonl';
export const WAKE_AUDIT_FILE = 'pr-review-wakes.jsonl';
export const MAX_PENDING_WAKE_ATTEMPTS = 12;
const MAX_WAKE_MARKER_ATTEMPTS = 3;
const MAX_WAKE_AUDIT_BYTES = 512 * 1024;
const TERMINAL_WAKE_VERDICTS = new Set(['merged', 'blocked', 'needs-owner', 'over-limit-changes']);
const AUDIT_FILE = 'permission-audit.jsonl';
const MAX_AUDIT_BYTES = 4 * 1024 * 1024; // 只读审计文件末尾这么多字节：巡检看最近的，不扫全量
const MAX_RELEASE_AUDIT_BYTES = 256 * 1024;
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
  if (!currentVersion && root) {
    const releasesDir = path.join(root, 'releases');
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

function extractHeadShaFromRun(run) {
  for (const ev of Array.isArray(run?.events) ? run.events : []) {
    const detail = parseJsonSafe(ev?.detail);
    const sha = realHeadSha(detail?.headSha ?? detail?.head_sha);
    if (sha) return sha;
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

/** 唤醒日志与 PR 评论脱敏：剥离本地绝对路径、URL 凭据、令牌与常见密钥。 */
export function redactWakeText(value, maxLen = 300) {
  if (value == null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  return raw
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1***@')
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,}|sk-[A-Za-z0-9_-]{16,})\b/g, '***')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{8,}/gi, 'Bearer ***')
    .replace(/\b(token|api[_-]?key|secret|password|authorization)\s*([:=])\s*[^\s,'";)}\]]+/gi, '$1$2***')
    .replace(/file:\/\/\/[^\s'"`)\]}>,，；;）]+/gi, '<path>')
    .replace(/(?:^|[\s([{'",:：=（])\/(?:Users|home|private|var|tmp|opt|etc|Volumes|root)\/[^\s'"`)\]}>,，；;）]+/g, m => {
      const lead = m.startsWith('/') ? '' : m[0];
      return `${lead}<path>`;
    })
    .replace(/[A-Za-z]:\\[^\s'"`)\]}>,，；;）]+/g, '<path>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

/** 稳定唤醒幂等键：<canonicalRepo>#<pr>:<verdict>。 */
export function buildWakeKey(repo, pr, verdict) {
  const canonical = canonicalizeRepo(repo) || String(repo || 'unknown').trim() || 'unknown';
  const kind = String(verdict || 'unknown').trim() || 'unknown';
  return `${canonical}#${Number(pr)}:${kind}`;
}

/** Hub 回落事件幂等 ID：终态 console:pr-review-wake:<repo>:<pr>:<verdict>；可重复出现的非终态结论追加 runId，防 Hub 去重吞掉后续轮次。 */
export function buildWakeEventId(repo, pr, verdict, runId = null) {
  const canonical = canonicalizeRepo(repo) || String(repo || 'unknown').trim() || 'unknown';
  const safeRepo = String(canonical).replace(/[^A-Za-z0-9._-]/g, '_');
  const kind = String(verdict || 'unknown').trim();
  const safeVerdict = kind.replace(/[^A-Za-z0-9._-]/g, '_') || 'unknown';
  const base = `console:pr-review-wake:${safeRepo}:${Number(pr)}:${safeVerdict}`;
  if (TERMINAL_WAKE_VERDICTS.has(kind) || runId == null) return base;
  return `${base}:${String(runId).replace(/[^A-Za-z0-9._-]/g, '_')}`;
}

/** PR 脱敏机器评论标记（供作者会话自查，仅含 pr/verdict/at）。 */
export function formatWakeMarker({ pr, verdict, at }) {
  const iso = typeof at === 'string' && at ? at : new Date(at ?? Date.now()).toISOString();
  return `<!-- autoloop-review-wake:v1 ${JSON.stringify({ pr: Number(pr), verdict: String(verdict || 'unknown').trim(), at: iso })} -->`;
}

function appendWakeFooter(message, wakeKey) {
  const text = String(message ?? '');
  const footer = `<!-- autoloop-review-wake-key:${wakeKey} -->`;
  return text.includes(footer) ? text : `${text}\n${footer}`;
}

function isWakeDelivered(item, wakeKey) {
  if (!item || !wakeKey) return false;
  if (item.deliveredWakes && item.deliveredWakes[wakeKey]?.deliveredAt) return true;
  return Boolean(item.pendingWake && item.pendingWake.wakeKey === wakeKey && item.pendingWake.deliveredAt);
}

/** 读取 PR 审阅唤醒投递审计记录（按时间顺序返回最近 limit 条）。 */
export function readWakeAudit(root, limit = 100) {
  if (!root) return [];
  let raw;
  try { raw = readFileSync(path.join(root, WAKE_AUDIT_FILE), 'utf8'); }
  catch { return []; }
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return rows.slice(-limit);
}

function appendWakeAudit(root, record) {
  if (!root) return;
  const file = path.join(root, WAKE_AUDIT_FILE);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const safeRecord = {
    at: record.at,
    repo: record.repo ?? null,
    pr: record.pr ?? null,
    runId: record.runId != null ? String(record.runId) : null,
    verdict: record.verdict ?? null,
    wakeKey: record.wakeKey ?? null,
    targetSession: record.targetSession ?? null,
    channel: record.channel ?? 'none',
    ok: Boolean(record.ok),
    fallbackSource: record.fallbackSource ?? null,
    reason: redactWakeText(record.reason),
    markerOk: record.markerOk ?? null,
    markerError: redactWakeText(record.markerError),
  };
  appendFileSync(file, `${JSON.stringify(safeRecord)}\n`, { mode: 0o600 });
  try {
    if (statSync(file).size > MAX_WAKE_AUDIT_BYTES) {
      writeFileSync(file, readWakeAudit(root, 500).map(row => `${JSON.stringify(row)}\n`).join(''), { mode: 0o600 });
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
    if (!parsed) continue; // 缺 --head（或被审计截断）时 head 为 null，由巡检回退到会话当前分支
    found.push({ entryKey: `${entry.session}:${entry.toolCallId ?? entry.at}`, session: entry.session, project: entry.project ?? null, at: entry.at, head: parsed.head, repo: parsed.repo, base: parsed.base });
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

export async function registerPrForReview({ repo, pr, round = 1, session = null, project = null, rules = [], repoOf = gitRepoOf, lookupPr, postEvent } = {}) {
  if (typeof lookupPr !== 'function' || typeof postEvent !== 'function') throw new Error('登记待审阅需要注入 lookupPr 与 postEvent');
  const route = await prRouteFor({ repo, project, rules, repoOf });
  if (!route.ok) return { registered: false, reason: route.reason };
  let found = null;
  try { found = await lookupWithRepoAliases(lookupPr, { repo, pr: Number(pr) }); }
  catch (error) { return { registered: false, reason: `查 PR 失败：${error.message}` }; }
  const verdict = reviewablePr(found);
  if (!verdict.ok) return { registered: false, reason: verdict.reason };
  const actualRepo = String(found?.repo || repo || '').trim();
  const event = buildReviewRequest({ repo: actualRepo, pr: verdict.number, branch: found.headRefName ?? null, headSha: found.headSha ?? '', session, project, round,
    type: route.route.reviewType, subject: route.route.subject(verdict.number) });
  const res = await postEvent(event);
  return { registered: true, repo: actualRepo, number: verdict.number, branch: found.headRefName ?? null, event: event.id, rule: route.route.reviewRule, duplicate: Boolean(res?.duplicate) };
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

/** 在巡检跟踪表里查找同一仓库（含新旧等价别名与大小写变体）同一分支的既有状态键，保持更名瞬间状态连续。 */
export function findTrackedPrKey(prs, repo, branch) {
  if (!prs || typeof prs !== 'object' || !branch) return null;
  const canonical = canonicalizeRepo(repo);
  if (canonical) {
    for (const alias of repoAliasesFor(canonical)) {
      if (`${alias}#${branch}` in prs) return `${alias}#${branch}`;
    }
  } else if (`#${branch}` in prs) {
    return `#${branch}`;
  }
  for (const [key, item] of Object.entries(prs)) {
    const sep = key.indexOf('#');
    if (sep < 0 || key.slice(sep + 1) !== branch) continue;
    const keyRepo = key.slice(0, sep);
    if (canonical ? (sameRepo(keyRepo, canonical) || sameRepo(item?.repo, canonical)) : !keyRepo) return key;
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
    const mergedDeliveredWakes = { ...(bareItem.deliveredWakes || {}), ...(qItem.deliveredWakes || {}) };
    const pickedPendingWake = (qItem.pendingWake?.deliveredAt ? qItem.pendingWake : null)
      || (bareItem.pendingWake?.deliveredAt ? bareItem.pendingWake : null)
      || qItem.pendingWake
      || bareItem.pendingWake
      || undefined;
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
      priorReview: qItem.priorReview || bareItem.priorReview || undefined,
      pendingWake: pickedPendingWake,
      deliveredWakes: Object.keys(mergedDeliveredWakes).length ? mergedDeliveredWakes : undefined,
      wakeMarkerAt: qItem.wakeMarkerAt || bareItem.wakeMarkerAt || undefined,
      session: resolvedSession,
    };
    for (const optKey of ['lastReviewedHead', 'reviewHeadPending', 'overLimitReviewHead', 'overLimitReviewActive', 'overLimitStopped', 'priorReview', 'pendingWake', 'deliveredWakes', 'wakeMarkerAt']) {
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
export function recordRegisteredPr(root, { repo, pr, branch, session = null, project = null, round = 1, headSha = null, at = Date.now() } = {}) {
  if (!root || !branch || !Number.isSafeInteger(Number(pr))) return false;
  const stateFile = path.join(root, SWEEP_STATE_FILE);
  const state = readJson(stateFile, { prs: {}, reported: {} });
  state.prs ||= {};
  const rawRepo = String(repo || '').trim();
  const existingKey = findTrackedPrKey(state.prs, rawRepo, branch) || findTrackedPrByNumber(state.prs, rawRepo, pr);
  if (existingKey && state.prs[existingKey]?.number === Number(pr)) {
    if (rawRepo && existingKey.startsWith('#')) {
      const existing = state.prs[existingKey];
      const nextKey = `${rawRepo}#${branch}`;
      delete state.prs[existingKey];
      state.prs[nextKey] = {
        ...existing,
        repo: rawRepo,
        ...(session && (!existing.session || isLikelyWorkerSession(root, existing.session)) ? { session } : {}),
      };
      writeJsonAtomic(stateFile, state);
    }
    return true; // 幂等：同分支（含新旧等价仓库名）同 PR 重复登记不改动
  }
  const key = existingKey || `${rawRepo}#${branch}`;
  const validHead = realHeadSha(headSha);
  state.prs[key] = {
    number: Number(pr), repo: rawRepo || null, session, project, branch, round, at,
    ...(validHead ? { reviewHead: validHead, lastReviewedHead: validHead } : {}),
  };
  dedupeTrackedPrs(state.prs, { root });
  writeJsonAtomic(stateFile, state);
  return true;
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
  let route = resolvePrRoute(rules, project);
  if (!route) { let root = null; try { root = await rootOf(project); } catch { root = null; } if (root) route = resolvePrRoute(rules, root); }
  if (!route) return { ok: false, reason: `项目 ${project} 尚未接入审阅规则（在管理后台保存一次平台配置即可接入）` };
  return { ok: true, route };
}

/** worktree → 主 checkout 目录（git common dir 的上一级）；读不到返回 null。 */
export async function gitMainCheckout(project) {
  if (!project || !path.isAbsolute(project)) return null;
  const { stdout } = await execFileAsync('git', ['-C', project, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { timeout: 10000 });
  const common = stdout.trim();
  return common && path.basename(common) === '.git' ? path.dirname(common) : null;
}

/**
 * 巡检依赖全部可注入：
 * - readAudit()：审计记录；
 * - lookupPr({ repo, head, project })：按分支查 open PR，返回 { number, title, headSha, repo } 或 null；
 * - readRules()：中台规则（按 PR 所在项目找该项目的审阅/返工规则）；
 * - repoOf(project)：项目目录 git remote origin 的 owner/name；与 PR 仓库不一致不登记（防拿错仓库审阅）；
 * - postEvent(event)：向 Hub 投事件；
 * - readRuns()：Hub 状态里的 runs；
 * - readCards()：Hub 状态里的 cards（用于 card.answered 续跑 run 追溯原 PR）；
 * - listSessions()：控制台活跃会话列表（用于作者会话不存在时回落与调度轮 worker 识别）；
 * - readDagRuns()：DAG 根 run 列表（用于优先回落 PR 所属 DAG 的 authorizationBasis.sessionId）；
 * - wake(sessionId, text)：唤醒作者会话。
 */
export function createPrReviewSweeper({
  root, readAudit, lookupPr, lookupPrState = null, commentPr = null, resolveBranch = async () => null, readRules, repoOf = gitRepoOf, rootOf = gitMainCheckout, postEvent, readRuns, readCards = async () => [], listSessions = null, readDagRuns = null, wake, now = () => Date.now(), log = console.log,
  // 僵死审阅轮次自愈（#790 / #823）与终态真实持有者即时释放（#938）：取消卡住的 run、查询并按真实 holder 释放占位。
  cancelRun = null, releaseClaim = null, inspectClaim = null, findRun = null,
  stuckReviewMs = null, reviewSilenceMs = null, isProcessAlive = defaultIsProcessAlive,
} = {}) {
  if (!root) throw new Error('PR 审阅巡检需要运行目录');
  const stateFile = path.join(root, SWEEP_STATE_FILE);

  async function sweep() {
    const result = { requested: [], reported: [], reworked: [], healed: [], releasedClaims: [], errors: [] };
    const cancelledRunIds = new Set();
    const attemptedWakeKeysThisSweep = new Set();
    const effectiveStuckMs = resolveStuckReviewMs(stuckReviewMs);
    const effectiveSilenceMs = resolveReviewSilenceMs(reviewSilenceMs, effectiveStuckMs);
    const state = readJson(stateFile, { prs: {}, reported: {} });
    state.prs ||= {}; state.reported ||= {}; state.resolved ||= {}; state.unrouted ||= {}; state.runProbes ||= {};
    const at = now();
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
      const sessionCache = createSessionLookupCache(root);
      const hasBareTrackedKeys = Object.keys(state.prs).some(k => k.startsWith('#'));
      if (hasBareTrackedKeys) dedupeTrackedPrs(state.prs, { root, sessions: await getLiveSessions(), cache: sessionCache });

      const trackedRoutes = new Map();
      const routeForItem = async item => {
        if (trackedRoutes.has(item)) return trackedRoutes.get(item);
        let route = resolvePrRoute(rules, item.project);
        if (!route && item.repo) route = (await prRouteFor({ repo: item.repo, project: item.project, rules, repoOf, rootOf })).route || null;
        trackedRoutes.set(item, route);
        return route;
      };

      const deliverWake = async (item, message, { runId = null, verdict = 'unknown', wakeKey = null } = {}) => {
        const canonicalItemRepo = canonicalizeRepo(item?.repo) || item?.repo || 'unknown';
        const effectiveVerdict = String(verdict || 'unknown').trim() || 'unknown';
        const effectiveWakeKey = wakeKey || buildWakeKey(canonicalItemRepo, item?.number, effectiveVerdict);
        const messageWithFooter = appendWakeFooter(message, effectiveWakeKey);
        const primary = String(item?.session || '').trim() || null;
        const sessions = await getLiveSessions();
        const primaryKnownGone = Boolean(
          primary && Array.isArray(sessions)
          && !sessions.some(s => s?.id === primary && !['closing', 'closed', 'error'].includes(s.status)),
        );
        const tryFallback = async (reasonLabel) => {
          const fallback = await resolveFallbackSchedulingSession({
            root, item, sessions, dagRuns: await getDagRuns(), rootOf, excludeSessionId: primary, cache: sessionCache,
          });
          if (fallback?.sessionId) {
            try {
              await wake(fallback.sessionId, messageWithFooter);
              log(`[pr-review-chain] 作者会话 ${primary ? primary.slice(0, 8) : '缺失'} 不可用，已回落至 ${fallback.sessionId.slice(0, 8)}（${fallback.source}）回传 ${item.repo || ''} PR #${item.number}`);
              return {
                ok: true,
                sessionId: fallback.sessionId,
                targetSession: fallback.sessionId,
                channel: 'fallback-session',
                fallbackFrom: primary,
                fallbackSource: fallback.source,
                fallbackReason: null,
                reason: primary ? `作者会话 ${primary.slice(0, 8)} 不可用，已回落 ${fallback.source}` : `缺少作者会话，已回落 ${fallback.source}`,
                wakeKey: effectiveWakeKey,
              };
            } catch (error) {
              return {
                ok: false,
                sessionId: fallback.sessionId,
                targetSession: fallback.sessionId,
                channel: 'fallback-session',
                fallbackFrom: primary,
                fallbackSource: fallback.source,
                fallbackReason: reasonLabel,
                reason: error?.message || String(error),
                error,
                wakeKey: effectiveWakeKey,
              };
            }
          }
          if (item?.project && path.isAbsolute(item.project) && typeof postEvent === 'function') {
            const wakeEventId = buildWakeEventId(canonicalItemRepo, item.number, effectiveVerdict, runId ?? at);
            try {
              const postRes = await postEvent({
                id: wakeEventId,
                type: 'scheduling.message',
                subject: `pr-review-wake-${item.number}`,
                summary: `PR #${item.number} 审阅结论唤醒（无活跃调度会话，走 run 级回落）`,
                detail: JSON.stringify({
                  project: item.project,
                  pr: item.number,
                  repo: item.repo || null,
                  verdict: effectiveVerdict,
                  wakeKey: effectiveWakeKey,
                  runId: runId ?? null,
                  fallbackReason: reasonLabel,
                  text: `${messageWithFooter}\n（注：${reasonLabel}，已走 run 级唤醒）`,
                }),
              });
              if (Array.isArray(postRes?.routed) && postRes.routed.length === 0) {
                const err = new Error('Hub 回落事件路由为空（routed: []），未投递到任何规则');
                return {
                  ok: false,
                  sessionId: null,
                  targetSession: null,
                  channel: 'hub-event',
                  fallbackFrom: primary,
                  fallbackSource: 'run-level-scheduling-event',
                  fallbackReason: reasonLabel,
                  reason: err.message,
                  error: err,
                  wakeKey: effectiveWakeKey,
                };
              }
              log(`[pr-review-chain] ${reasonLabel}，已走 run 级 scheduling.message 唤醒（${item.repo || ''} PR #${item.number}）`);
              return {
                ok: true,
                sessionId: null,
                targetSession: null,
                channel: 'hub-event',
                fallbackFrom: primary,
                fallbackSource: 'run-level-scheduling-event',
                fallbackReason: reasonLabel,
                reason: reasonLabel,
                wakeKey: effectiveWakeKey,
              };
            } catch (error) {
              return {
                ok: false,
                sessionId: null,
                targetSession: null,
                channel: 'hub-event',
                fallbackFrom: primary,
                fallbackSource: 'run-level-scheduling-event',
                fallbackReason: reasonLabel,
                reason: error?.message || String(error),
                error,
                wakeKey: effectiveWakeKey,
              };
            }
          }
          const err = new Error(reasonLabel || '作者会话不可用且该项目无活跃调度会话可回落');
          return {
            ok: false,
            sessionId: null,
            targetSession: primary,
            channel: 'none',
            fallbackFrom: primary,
            fallbackSource: null,
            fallbackReason: reasonLabel,
            reason: err.message,
            error: err,
            wakeKey: effectiveWakeKey,
          };
        };

        if (!primary || primaryKnownGone) {
          return tryFallback(primary ? `作者会话 ${primary} 不存在或已关闭，且该项目无活跃调度会话` : '缺少作者会话且该项目无活跃调度会话');
        }
        try {
          await wake(primary, messageWithFooter);
          return {
            ok: true,
            sessionId: primary,
            targetSession: primary,
            channel: 'session',
            fallbackFrom: null,
            fallbackSource: null,
            fallbackReason: null,
            reason: null,
            wakeKey: effectiveWakeKey,
          };
        } catch (error) {
          if (!isSessionUnavailableError(error)) {
            return {
              ok: false,
              sessionId: primary,
              targetSession: primary,
              channel: 'session',
              fallbackFrom: null,
              fallbackSource: null,
              fallbackReason: null,
              reason: error?.message || String(error),
              error,
              wakeKey: effectiveWakeKey,
            };
          }
          return tryFallback(`作者会话 ${primary} 不可用（${error.message}）且该项目无活跃调度会话`);
        }
      };

      const tryWriteWakeMarker = async (item, pendingWake) => {
        if (typeof commentPr !== 'function') {
          pendingWake.markerPending = false;
          return { markerOk: null, markerError: null };
        }
        if (item.wakeMarkerAt || pendingWake.markerAt) {
          pendingWake.markerPending = false;
          return { markerOk: true, markerError: null };
        }
        const markerBody = formatWakeMarker({
          pr: item.number,
          verdict: pendingWake.verdict,
          at: new Date(pendingWake.deliveredAt || at).toISOString(),
        });
        try {
          await lookupWithRepoAliases(commentPr, { repo: item.repo, pr: item.number, body: markerBody, project: item.project });
          item.wakeMarkerAt = at;
          pendingWake.markerAt = at;
          pendingWake.markerPending = false;
          pendingWake.markerError = null;
          return { markerOk: true, markerError: null };
        } catch (error) {
          const safeErr = redactWakeText(error?.message || String(error)) || 'PR 机器评论写入失败';
          pendingWake.markerAttempts = (Number(pendingWake.markerAttempts) || 0) + 1;
          pendingWake.markerError = safeErr;
          pendingWake.markerPending = pendingWake.markerAttempts < MAX_WAKE_MARKER_ATTEMPTS;
          log(`[pr-review-chain] ${item.repo || ''} PR #${item.number} 写入唤醒机器评论失败（第 ${pendingWake.markerAttempts}/${MAX_WAKE_MARKER_ATTEMPTS} 次，不重唤会话）：${safeErr}`);
          return { markerOk: false, markerError: safeErr };
        }
      };

      const deliverAuditedWake = async (item, message, { runId = null, verdict = 'unknown', wakeKey = null } = {}) => {
        const outcome = await deliverWake(item, message, { runId, verdict, wakeKey });
        appendWakeAudit(root, {
          at: new Date(at).toISOString(),
          repo: canonicalizeRepo(item?.repo) || item?.repo || null,
          pr: item?.number ?? null,
          runId,
          verdict,
          wakeKey: outcome.wakeKey,
          targetSession: outcome.targetSession,
          channel: outcome.channel,
          ok: outcome.ok,
          fallbackSource: outcome.fallbackSource,
          reason: outcome.reason,
          markerOk: null,
          markerError: null,
        });
        if (!outcome.ok) throw outcome.error || new Error(outcome.reason || '唤醒失败');
        return outcome;
      };

      const ensurePendingWake = (item, { verdict, runId = null, reportKey = null, text }) => {
        const wakeKey = buildWakeKey(item.repo, item.number, verdict);
        if (item.pendingWake && item.pendingWake.wakeKey === wakeKey) {
          if (!item.pendingWake.text && text) item.pendingWake.text = text;
          if (item.pendingWake.runId == null && runId != null) item.pendingWake.runId = runId;
          if (!item.pendingWake.reportKey && reportKey) item.pendingWake.reportKey = reportKey;
          return item.pendingWake;
        }
        item.pendingWake = {
          wakeKey,
          verdict,
          runId: runId ?? null,
          reportKey: reportKey ?? null,
          text,
          createdAt: at,
          attempts: 0,
          lastAttemptAt: null,
          lastError: null,
          deliveredAt: null,
          channel: null,
          targetSession: null,
          fallbackSource: null,
          markerAt: null,
          markerPending: false,
          markerAttempts: 0,
          markerError: null,
          exhaustedAt: null,
        };
        return item.pendingWake;
      };

      const attemptPendingWake = async (item, pendingWake) => {
        attemptedWakeKeysThisSweep.add(pendingWake.wakeKey);
        const auditRepo = canonicalizeRepo(item?.repo) || item?.repo || null;
        if (pendingWake.deliveredAt) {
          if (pendingWake.markerPending && !item.wakeMarkerAt && typeof commentPr === 'function') {
            const marker = await tryWriteWakeMarker(item, pendingWake);
            if (marker.markerOk === true && item.deliveredWakes?.[pendingWake.wakeKey]) {
              item.deliveredWakes[pendingWake.wakeKey].markerAt = at;
            }
            appendWakeAudit(root, {
              at: new Date(at).toISOString(),
              repo: auditRepo,
              pr: item.number,
              runId: pendingWake.runId,
              verdict: pendingWake.verdict,
              wakeKey: pendingWake.wakeKey,
              targetSession: pendingWake.targetSession ?? null,
              channel: 'marker-only',
              ok: true,
              fallbackSource: pendingWake.fallbackSource ?? null,
              reason: null,
              markerOk: marker.markerOk,
              markerError: marker.markerError,
            });
          }
          return { ok: true, alreadyDelivered: true };
        }
        if ((Number(pendingWake.attempts) || 0) >= MAX_PENDING_WAKE_ATTEMPTS) {
          pendingWake.exhaustedAt ||= at;
          return { ok: false, exhausted: true, reason: pendingWake.lastError || `已达唤醒重试上限（${MAX_PENDING_WAKE_ATTEMPTS} 次）` };
        }
        const outcome = await deliverWake(item, pendingWake.text, {
          runId: pendingWake.runId,
          verdict: pendingWake.verdict,
          wakeKey: pendingWake.wakeKey,
        });
        pendingWake.attempts = (Number(pendingWake.attempts) || 0) + 1;
        pendingWake.lastAttemptAt = at;
        if (!outcome.ok) {
          pendingWake.lastError = redactWakeText(outcome.reason) || '唤醒失败';
          if (pendingWake.attempts >= MAX_PENDING_WAKE_ATTEMPTS) pendingWake.exhaustedAt = at;
          appendWakeAudit(root, {
            at: new Date(at).toISOString(),
            repo: auditRepo,
            pr: item.number,
            runId: pendingWake.runId,
            verdict: pendingWake.verdict,
            wakeKey: pendingWake.wakeKey,
            targetSession: outcome.targetSession,
            channel: outcome.channel,
            ok: false,
            fallbackSource: outcome.fallbackSource,
            reason: outcome.reason,
            markerOk: null,
            markerError: null,
          });
          return { ok: false, outcome, exhausted: Boolean(pendingWake.exhaustedAt) };
        }
        pendingWake.deliveredAt = at;
        pendingWake.lastError = null;
        pendingWake.channel = outcome.channel;
        pendingWake.targetSession = outcome.targetSession;
        pendingWake.fallbackSource = outcome.fallbackSource;
        item.deliveredWakes ||= {};
        item.deliveredWakes[pendingWake.wakeKey] = {
          deliveredAt: at,
          runId: pendingWake.runId,
          channel: outcome.channel,
          targetSession: outcome.targetSession,
          fallbackSource: outcome.fallbackSource,
        };
        const marker = await tryWriteWakeMarker(item, pendingWake);
        if (marker.markerOk === true) item.deliveredWakes[pendingWake.wakeKey].markerAt = at;
        appendWakeAudit(root, {
          at: new Date(at).toISOString(),
          repo: auditRepo,
          pr: item.number,
          runId: pendingWake.runId,
          verdict: pendingWake.verdict,
          wakeKey: pendingWake.wakeKey,
          targetSession: outcome.targetSession,
          channel: outcome.channel,
          ok: true,
          fallbackSource: outcome.fallbackSource,
          reason: outcome.fallbackReason || outcome.reason || null,
          markerOk: marker.markerOk,
          markerError: marker.markerError,
        });
        if (pendingWake.reportKey && !state.reported[pendingWake.reportKey]) {
          state.reported[pendingWake.reportKey] = {
            at,
            pr: item.number,
            repo: item.repo,
            verdict: pendingWake.verdict,
            wakeKey: pendingWake.wakeKey,
            session: outcome.sessionId,
            ...(outcome.fallbackSource ? { fallbackFrom: outcome.fallbackFrom, fallbackSource: outcome.fallbackSource, ...(outcome.fallbackReason ? { fallbackReason: outcome.fallbackReason } : {}) } : {}),
          };
        }
        return { ok: true, outcome, marker };
      };

      const handleDisappearedPr = async (item, { knownState = null } = {}) => {
        const mergedKey = buildWakeKey(item.repo, item.number, 'merged');
        if (isWakeDelivered(item, mergedKey) || item.pendingWake?.wakeKey === mergedKey) {
          item.done = true;
          delete item.reviewHeadPending;
          return { closed: true, merged: true };
        }
        let upperState = knownState ? String(knownState).toUpperCase() : '';
        let isMerged = upperState === 'MERGED';
        if (!upperState && typeof lookupPrState === 'function') {
          try {
            const prState = await lookupWithRepoAliases(lookupPrState, { repo: item.repo, pr: item.number, project: item.project });
            upperState = String(prState?.state || '').toUpperCase();
            isMerged = upperState === 'MERGED' || Boolean(prState?.merged) || Boolean(prState?.mergedAt);
          } catch (error) {
            result.errors.push(`${item.repo} PR #${item.number}：查 PR 真实状态失败：${error.message}`);
            return { closed: false, merged: false };
          }
        }
        if (upperState === 'OPEN') return { closed: false, merged: false };
        item.done = true;
        delete item.reviewHeadPending;
        if (isMerged) {
          const rawMerged = buildReviewReport({
            verdict: { kind: 'merged', pr: item.number, line: `MERGED: #${item.number}` },
            pr: item.number,
            round: Number(item.round) || 1,
          });
          const formattedMerged = item.repo ? rawMerged.replace(`PR #${item.number}`, `${item.repo} PR #${item.number}`) : rawMerged;
          ensurePendingWake(item, { verdict: 'merged', runId: null, reportKey: null, text: formattedMerged });
          log(`[pr-review-chain] ${item.repo || ''} PR #${item.number} 已合入（open 列表消失），补建 merged 待唤醒`);
          return { closed: true, merged: true };
        }
        return { closed: true, merged: false };
      };

      // 1. 登记：作者会话开了 PR → 请求审阅。
      for (const created of findCreatedPrs(await readAudit(), { now: at })) {
        if (!created.head) {
          // 缺 --head：只在第一次见到这条审计时解析一次并钉住结果（含「跳过」），
          // 之后分支再切换也不会把同一条命令误认成别的 PR。
          if (!(created.entryKey in state.resolved)) {
            let branch = null;
            try { branch = await resolveBranch({ project: created.project }); } catch { branch = null; }
            state.resolved[created.entryKey] = branch && !['main', 'master'].includes(branch) ? branch : '';
          }
          created.head = state.resolved[created.entryKey];
          if (!created.head) continue;
        }
        const existingBeforeLookup = findTrackedPrKey(state.prs, created.repo, created.head);
        if (existingBeforeLookup && state.prs[existingBeforeLookup]?.number) continue;
        let pr;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: created.repo, head: created.head, project: created.project }); }
        catch (error) { result.errors.push(`${created.session}：查 PR 失败：${error.message}`); continue; }
        if (!pr?.number || skipReview(pr)) continue;
        const repo = pr.repo || created.repo;
        const existingKey = findTrackedPrKey(state.prs, repo, created.head) || findTrackedPrByNumber(state.prs, repo, pr.number);
        if (existingKey && state.prs[existingKey]?.number) continue;
        const author = await resolveAuthorSession({
          root, session: created.session, project: created.project, sessions: await getLiveSessions(), dagRuns: await getDagRuns(),
          repo, pr: pr.number, branch: created.head, rootOf, entry: created, cache: sessionCache,
        });
        const effectiveSession = author.session || created.session;
        const key = (created.repo || author.resolvedFromWorker) ? `${repo || ''}#${created.head}` : `${created.repo || ''}#${created.head}`;
        // 按 PR 所在项目路由：项目远端必须就是 PR 仓库，且项目已有审阅规则
        const routed = await prRouteFor({ repo, project: created.project, rules, repoOf, rootOf });
        if (!routed.ok) {
          if (!state.unrouted[key]) { state.unrouted[key] = at; log(`[pr-review-chain] 未登记 ${repo || '?'} PR #${pr.number}：${routed.reason}`); }
          continue;
        }
        const { route } = routed;
        try {
          await postEvent(buildReviewRequest({ repo, pr: pr.number, branch: created.head, headSha: pr.headSha, session: effectiveSession, project: created.project, round: 1, type: route.reviewType, subject: route.subject(pr.number) }));
        } catch (error) { result.errors.push(`${repo} PR #${pr.number}：投审阅请求失败：${error.message}`); continue; }
        const initialHead = realHeadSha(pr.headSha);
        state.prs[key] = {
          number: pr.number, repo, session: effectiveSession, project: created.project, branch: created.head, round: 1, at,
          reviewHead: initialHead,
          ...(initialHead ? { lastReviewedHead: initialHead } : { reviewHeadPending: true }),
        };
        result.requested.push(pr.number);
        log(`[pr-review-chain] 已登记审阅：${repo} PR #${pr.number}（会话 ${String(effectiveSession).slice(0, 8)}${author.resolvedFromWorker ? '，已由调度轮解析' : ''}，规则 ${route.reviewRule}）`);
      }

      // 2. 回传：审阅/返工 run 完成 → 唤醒作者会话；CHANGES 串返工，REWORK-DONE 串复审。
      // 不同仓库的 PR 号会重复：按「规则所属项目的仓库 + PR 号」对应登记项，不按号码单独对应。
      const tracked = new Map();
      const trackedRuleNames = new Set();
      for (const item of Object.values(state.prs)) {
        if (!item?.number) continue;
        const route = await routeForItem(item);
        if (!route) continue;
        for (const name of [route.reviewRule, route.reworkRule].filter(Boolean)) {
          for (const suffix of ['', '·pr-tier-light', '·pr-tier-standard', '·pr-tier-heavy']) {
            trackedRuleNames.add(`${name}${suffix}`);
            tracked.set(`${name}${suffix}#${item.number}`, { item, route, review: name === route.reviewRule });
          }
        }
      }
      const runs = (await readRuns()) || [];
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

      for (const run of runs) {
        if (run?.state !== 'done') continue;
        if (String(run.agent || '').startsWith('pr-dispatch-router-') || String(run.summary || '').startsWith('PR 分档路由已投递 ')) continue;
        const resolvedPr = prOfRun(run);
        const number = resolvedPr.number;
        if (!number) {
          if (trackedRuleNames.has(run.rule)) {
            log(`[pr-review-chain] 跳过 run ${run.id}（${run.rule}）：${resolvedPr.reason}`);
          }
          continue;
        }
        const hit = tracked.get(`${run.rule}#${number}`) || null;
        if (!hit) continue; // 不是本巡检登记的 PR（人工或其他会话触发），不插手
        const { item, route, review } = hit;
        const reportKey = `run-${run.id}`;
        if (state.reported[reportKey]) continue;
        const verdict = parseReviewVerdict(run.summary);
        const findingsSummary = extractFindingsSummary(run.summary);
        const round = Number(item.round) || 1;
        const subject = route.subject(number);
        try {
          // 项目自带闭环（审阅规则自己发返工）时只转告结论；轮次按审阅结论计数
          let overrideReportVerdict = null;
          if (review && ['changes', 'clean', 'needs-owner'].includes(verdict.kind)) {
            const reviewedHead = extractHeadShaFromRun(run) || realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead) || null;
            if (reviewedHead) {
              item.lastReviewedHead = reviewedHead;
              if (!realHeadSha(item.reviewHead)) { item.reviewHead = reviewedHead; delete item.reviewHeadPending; }
            }
            item.priorReview = buildPriorReviewClue(root, run, { round, headSha: reviewedHead, verdict: verdict.kind });
          }
          if (review && verdict.kind === 'changes' && (item.overLimitReviewActive || round > MAX_REVIEW_ROUNDS)) {
            item.overLimitReviewActive = false;
            item.overLimitStopped = true;
            item.stuck = true;
            overrideReportVerdict = { ...verdict, kind: 'over-limit-changes' };
          } else if (!route.selfLoop && review && verdict.kind === 'changes' && route.reworkType && !reviewRoundsExhausted(round)) {
            const canonicalItemRepo = canonicalizeRepo(item.repo) || item.repo;
            await postEvent({ id: `console:pr-rework:${String(canonicalItemRepo).replace(/[^A-Za-z0-9._-]/g, '_')}:${number}:${run.id}`, type: route.reworkType, subject, summary: `PR #${number} 返工（第 ${round} 轮审阅有 P0–P2）`,
              detail: JSON.stringify({ pr: number, branch: item.branch, repo: item.repo, round, reviewRun: run.id, ...(findingsSummary ? { findingsSummary } : {}) }) });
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
              const disappeared = await handleDisappearedPr(item);
              if (!disappeared.closed) continue;
              state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: verdict.kind, closed: true, ...(disappeared.merged ? { merged: true } : {}) };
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
                const wokenEmpty = await deliverAuditedWake(item, formattedEmpty, { runId: run.id, verdict: 'rework-empty' });
                item.emptyReworkNotifiedHead = realHead;
                result.reported.push(number);
                state.reported[reportKey] = {
                  at, pr: number, repo: item.repo, verdict: 'rework-empty',
                  session: wokenEmpty.sessionId,
                  ...(wokenEmpty.fallbackSource ? { fallbackFrom: wokenEmpty.fallbackFrom, fallbackSource: wokenEmpty.fallbackSource, ...(wokenEmpty.fallbackReason ? { fallbackReason: wokenEmpty.fallbackReason } : {}) } : {}),
                };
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
                .filter(r => matchesPrRule(r?.rule, route.reviewRule) && r?.state === 'done' && runPrNumber(r) === number && parseReviewVerdict(r.summary).kind === 'changes')
                .sort((a, b) => (runFinishedAt(b) || Number(b.id) || 0) - (runFinishedAt(a) || Number(a.id) || 0))[0];
              if (prevReviewRun) priorReview = buildPriorReviewClue(root, prevReviewRun, { round, headSha: baselineHead, verdict: 'changes' });
              if (priorReview) item.priorReview = priorReview;
            }
            const reviewEvent = buildReviewRequest({
              repo: item.repo, pr: number, branch: item.branch, headSha: realHead, session: item.session, project: item.project, round: nextRound,
              type: route.reviewType, subject, ...(nextRound >= 2 && priorReview ? { priorReview } : {}),
              ...(isOverLimit ? { overLimit: true } : {}),
            });
            if (!isOverLimit && baselineHead && realHead === baselineHead) {
              reviewEvent.id = `${reviewEvent.id}:r${nextRound}`;
            } else if (isOverLimit && baselineHead && realHead === baselineHead) {
              reviewEvent.id = `${reviewEvent.id}:over-limit`;
            }
            await postEvent(reviewEvent);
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
          const effectiveVerdict = reportVerdict.kind;
          const text = review
            ? buildReviewReport({ verdict: reportVerdict, pr: number, round, findingsSummary })
            : (['blocked', 'needs-owner'].includes(verdict.kind) ? buildReviewReport({ verdict, pr: number, round, findingsSummary }) : null);
          if (review && ['merged', 'clean'].includes(verdict.kind)) item.overLimitReviewActive = false;
          if (review && verdict.kind === 'merged') item.done = true; // 已合并：停止跟踪与自愈，唤醒由 pendingWake 独立驱动
          let wokenMeta = null;
          let wakeKey = null;
          if (text) {
            const formatted = item.repo ? text.replace(`PR #${number}`, `${item.repo} PR #${number}`) : text;
            if (TERMINAL_WAKE_VERDICTS.has(effectiveVerdict)) {
              wakeKey = buildWakeKey(item.repo, number, effectiveVerdict);
              if (isWakeDelivered(item, wakeKey)) {
                if (route.selfLoop && review) item.round = round + 1;
                state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: effectiveVerdict, wakeKey, skippedDuplicateWake: true };
                continue;
              }
              const pw = ensurePendingWake(item, { verdict: effectiveVerdict, runId: run.id, reportKey, text: formatted });
              const attemptRes = await attemptPendingWake(item, pw);
              if (!attemptRes.ok) {
                if (attemptRes.exhausted) {
                  state.reported[reportKey] = { at, pr: number, repo: item.repo, verdict: effectiveVerdict, wakeKey, wakeExhausted: true };
                }
                result.errors.push(`${item.repo} PR #${number}：回传失败：${attemptRes.outcome?.reason || attemptRes.reason || '唤醒失败'}`);
                continue;
              }
              wokenMeta = attemptRes.outcome;
              result.reported.push(number);
            } else {
              wokenMeta = await deliverAuditedWake(item, formatted, { runId: run.id, verdict: effectiveVerdict });
              result.reported.push(number);
            }
          }
          if (route.selfLoop && review) item.round = round + 1;
          state.reported[reportKey] = {
            at, pr: number, repo: item.repo, verdict: overrideReportVerdict ? overrideReportVerdict.kind : verdict.kind,
            ...(wakeKey ? { wakeKey } : {}),
            ...(wokenMeta ? {
              session: wokenMeta.sessionId,
              ...(wokenMeta.fallbackSource ? { fallbackFrom: wokenMeta.fallbackFrom, fallbackSource: wokenMeta.fallbackSource, ...(wokenMeta.fallbackReason ? { fallbackReason: wokenMeta.fallbackReason } : {}) } : {}),
            } : {}),
          };
        } catch (error) { result.errors.push(`${item.repo} PR #${number}：回传失败：${error.message}`); }
      }

      // 从 PR 当前有效占位解析真实 holder（hub-pr-review-<runId>-<attempt>），仅当对应 Hub run 已终态或刚被僵死取消时精确释放并留审计。
      const reconcileTerminalClaims = async (item, { trigger = 'terminal-run' } = {}) => {
        if (!inspectClaim || !releaseClaim || !item?.number || item.done) return;
        let claimState;
        try { claimState = await inspectClaim({ repo: item.repo, pr: item.number }); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：查占位状态失败：${error.message}`); return; }
        if (claimState?.state && String(claimState.state).toUpperCase() !== 'OPEN') {
          await handleDisappearedPr(item, { knownState: claimState.state });
          return;
        }
        const candidates = Array.isArray(claimState?.live) && claimState.live.length
          ? claimState.live
          : (claimState?.active ? [claimState.active] : []);
        for (const entry of candidates) {
          const holder = entry?.holder;
          if (!holder) continue;
          const parsed = parseHubReviewHolder(holder);
          if (parsed) {
            const isStuckCancelled = cancelledRunIds.has(parsed.runId);
            let holderRun = runs.find(r => String(r?.id) === parsed.runId) || null;
            if (!isStuckCancelled && !holderRun && typeof findRun === 'function') {
              try { holderRun = (await findRun(parsed.runId)) || null; } catch { holderRun = null; }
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
                  runId: parsed.runId,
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
          } else if (trigger === 'stuck-cancel' && holder === `hub-pr-review-${item.number}`) {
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
                  runState: 'stuck-cancelled',
                  trigger: 'stuck-cancel',
                };
                appendClaimReleaseAudit(root, record);
                result.releasedClaims.push(record);
              }
            } catch (error) {
              result.errors.push(`${item.repo} PR #${item.number}：释放旧式僵死占位失败：${error.message}`);
            }
          }
        }
      };

      // 3. 终态占位即时释放 & 自愈：跟踪中的 PR 卡住时无模型重派。两类死锁（2026-12-08 实证 #734/#742）：
      //    a) 审阅期间作者又推了提交——旧 head 的结论被「审后有新提交」拒合，新 head 无人审；
      //    b) 审阅通过但当时 CI 未跑完——审阅员收工，之后无人合并。
      //    合并/关闭的 PR 标 done 停止跟踪；真实 holder 已进入终态的残留占位不受自愈宽限期限制、立即释放。
      const activeProbeIds = new Set();
      for (const item of Object.values(state.prs)) {
        if (!item?.number || item.done) continue;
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
          const retries = Number(item.stuckRetry?.count) || 0;
          if (!cancelRun || !releaseClaim) {
            result.errors.push(`${item.repo} PR #${item.number}：审阅 run ${stuck.id} 疑似僵死，但自愈依赖未注入`);
            await reconcileTerminalClaims(item);
            continue;
          }
          if (retries >= MAX_STUCK_REVIEW_RETRIES) {
            item.stuck = true;
            await reconcileTerminalClaims(item);
            try { await deliverAuditedWake(item, `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 的审阅会话连续 ${retries} 次僵死（接单 ${Math.round((at - Date.parse(stuck.createdAt || stuck.created_at)) / 60000)} 分钟无结论），已停止自动重试，请人工查看。`, { runId: stuck.id, verdict: 'stuck' }); }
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
          let prHead = null;
          try { prHead = realHeadSha((await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }))?.headSha); } catch { prHead = null; }
          const roundNum = Number(item.round) || 1;
          const event = buildReviewRequest({
            repo: item.repo, pr: item.number, branch: item.branch, headSha: prHead || realHeadSha(item.reviewHead) || undefined, session: item.session, project: item.project,
            round: roundNum, type: route.reviewType, subject: route.subject(item.number),
            ...(item.overLimitReviewActive ? { overLimit: true } : {}),
            ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
          });
          event.id = `${event.id}:stuck-retry-${retries + 1}`;
          event.summary = `PR #${item.number} 审阅僵死已重投（第 ${retries + 1} 次）`;
          try { await postEvent(event); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：僵死重投失败：${error.message}`); continue; }
          item.stuckRetry = { count: retries + 1, at }; item.lastHealAt = at;
          result.healed.push(item.number);
          log(`[pr-review-chain] 审阅僵死自愈：${item.repo} PR #${item.number} 取消 run ${stuck.id}，按同 head 重投（第 ${retries + 1} 次）`);
          continue;
        }
        await reconcileTerminalClaims(item);
        if (item.done || item.stuck || !route || withinHealGrace) continue;
        const busy = inflight.length > 0;
        if (busy) continue;
        let pr = null;
        try { pr = await lookupWithRepoAliases(lookupPr, { repo: item.repo, head: item.branch, project: item.project }); }
        catch (error) {
          item.reviewHeadPending = true;
          result.errors.push(`${item.repo} PR #${item.number}：自愈查 PR 失败：${error.message}`);
          continue;
        }
        if (!pr?.number) { await handleDisappearedPr(item); continue; } // gh 只查 open：查不到时单查真实状态区分 MERGED 与 CLOSED
        const head = realHeadSha(pr.headSha);
        if (!head) {
          item.reviewHeadPending = true;
          result.errors.push(`${item.repo} PR #${item.number}：自愈未查到 PR 真实 head，保留待补标记下轮重试`);
          continue;
        }
        delete item.reviewHeadPending;
        const baselineHead = realHeadSha(item.reviewHead) || realHeadSha(item.lastReviewedHead);
        if (baselineHead && head !== baselineHead) {
          // 死锁 a：head 前进。事件 ID 按 head 幂等，同一 head 不会重复派。
          const roundNum = Number(item.round) || 1;
          const isOverLimit = reviewRoundsExhausted(roundNum);
          if (isOverLimit) {
            if (item.overLimitStopped || item.overLimitReviewHead === head) continue;
            const nextRound = roundNum + 1;
            try {
              await postEvent(buildReviewRequest({
                repo: item.repo, pr: item.number, branch: item.branch, headSha: head, session: item.session, project: item.project,
                round: nextRound, type: route.reviewType, subject: route.subject(item.number),
                overLimit: true,
                ...(item.priorReview ? { priorReview: item.priorReview } : {}),
              }));
            } catch (error) { result.errors.push(`${item.repo} PR #${item.number}：超限复审投递失败：${error.message}`); continue; }
            item.round = nextRound; item.reviewHead = head; item.overLimitReviewHead = head; item.overLimitReviewActive = true;
            item.lastHealAt = at; item.reheadAt = at; delete item.emptyReworkNotifiedHead;
            result.healed.push(item.number);
            log(`[pr-review-chain] 超限后 head 前进自愈：${item.repo} PR #${item.number} 对新提交 ${String(head).slice(0, 8)} 发起超限复审（第 ${nextRound} 轮）`);
            continue;
          }
          try {
            await postEvent(buildReviewRequest({
              repo: item.repo, pr: item.number, branch: item.branch, headSha: head, session: item.session, project: item.project,
              round: roundNum, type: route.reviewType, subject: route.subject(item.number),
              ...(roundNum >= 2 && item.priorReview ? { priorReview: item.priorReview } : {}),
            }));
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
        if (!latestReview || parseReviewVerdict(latestReview.summary).kind !== 'clean') continue;
        const finishedAt = runFinishedAt(latestReview);
        // 结论先于最近一次 head 前进重派 → 它审的是旧 head，不能作为「当前 head 审过未合并」的依据
        if (item.reheadAt && finishedAt && finishedAt <= item.reheadAt) continue;
        if (!finishedAt || at - finishedAt < MERGE_GRACE_MS) continue;
        const retries = Number(item.mergeRetry?.count) || 0;
        if (retries >= MAX_MERGE_RETRIES) {
          item.stuck = true;
          try { await deliverAuditedWake(item, `【PR 审阅链】${item.repo ? `${item.repo} ` : ''}PR #${item.number} 审阅通过但合并重试 ${retries} 次仍未完成，已停止自动重试，请人工查看（常见原因：CI 持续失败或审阅占位冲突）。`, { runId: latestReview.id, verdict: 'merge-stuck' }); }
          catch (error) { result.errors.push(`${item.repo} PR #${item.number}：卡住升级唤醒失败：${error.message}`); }
          log(`[pr-review-chain] 合并重试 ${retries} 次仍未完成：${item.repo} PR #${item.number} 停止自动重试，已升级作者会话`);
          continue;
        }
        const event = buildReviewRequest({ repo: item.repo, pr: item.number, branch: item.branch, headSha: head || `merge-retry-${retries + 1}`, session: item.session, project: item.project, round: Number(item.round) || 1, type: route.reviewType, subject: route.subject(item.number) });
        event.id = `${event.id}:merge-retry-${retries + 1}`; // 同 head 的原始 ID 已被 Hub 去重，重试要换新 ID
        event.summary = `PR #${item.number} 审阅通过未合并，重派合并（第 ${retries + 1} 次）`;
        try { await postEvent(event); }
        catch (error) { result.errors.push(`${item.repo} PR #${item.number}：合并重试投递失败：${error.message}`); continue; }
        item.mergeRetry = { count: retries + 1, at }; item.lastHealAt = at;
        result.healed.push(item.number);
        log(`[pr-review-chain] 合并未完成自愈：${item.repo} PR #${item.number} 重派合并审阅（第 ${retries + 1} 次）`);
      }
      for (const probeKey of Object.keys(state.runProbes)) {
        if (!activeProbeIds.has(probeKey)) delete state.runProbes[probeKey];
      }

      // 4. 独立于 item.done 的 pendingWake 投递重试与 PR 机器评论补标：
      //    即使 PR 已合入置 item.done=true，只要 pendingWake 未 deliveredAt 且重试 < 12，每轮继续投递；
      //    已 deliveredAt 但评论失败的条目仅补评论，绝不再唤醒作者会话。
      for (const item of Object.values(state.prs)) {
        const pw = item?.pendingWake;
        if (!pw || !pw.wakeKey || !item?.number) continue;
        if (attemptedWakeKeysThisSweep.has(pw.wakeKey)) continue;
        if (pw.deliveredAt) {
          if (pw.markerPending && !item.wakeMarkerAt && typeof commentPr === 'function') {
            await attemptPendingWake(item, pw);
          }
          continue;
        }
        if (pw.exhaustedAt || (Number(pw.attempts) || 0) >= MAX_PENDING_WAKE_ATTEMPTS) {
          pw.exhaustedAt ||= at;
          continue;
        }
        const res = await attemptPendingWake(item, pw);
        if (res.ok && !res.alreadyDelivered) {
          result.reported.push(item.number);
        } else if (!res.ok) {
          result.errors.push(`${item.repo} PR #${item.number}：待补唤醒失败（第 ${pw.attempts}/${MAX_PENDING_WAKE_ATTEMPTS} 次）：${res.outcome?.reason || res.reason || '唤醒失败'}`);
        }
      }
    } catch (error) {
      result.errors.push(`巡检失败：${error.message}`);
    }
    // 巡检跑的这一小会儿里，登记 CLI 可能已把新 PR 写进状态文件；落盘前并回来，不整文件覆写抹掉。
    try { mergeExternalTables(state, readJson(stateFile, null)); } catch { /* 读不到就按内存态落盘 */ }
    // 状态只保留最近的条目，防止无界增长（保留仍在重试中的 pendingWake 条目）。
    for (const table of ['prs', 'reported', 'resolved', 'unrouted']) {
      const keys = Object.keys(state[table]);
      if (keys.length > STATE_LIMIT) {
        let excess = keys.length - STATE_LIMIT;
        for (const key of keys) {
          if (excess <= 0) break;
          if (table === 'prs') {
            const pw = state.prs[key]?.pendingWake;
            if (pw && !pw.deliveredAt && !pw.exhaustedAt && (Number(pw.attempts) || 0) < MAX_PENDING_WAKE_ATTEMPTS) continue;
          }
          delete state[table][key];
          excess -= 1;
        }
      }
    }
    try { writeJsonAtomic(stateFile, state); } catch (error) { result.errors.push(`状态落盘失败：${error.message}`); }
    if (result.errors.length) log(`[pr-review-chain] 部分失败（下轮重试）：${result.errors.join('；')}`);
    return result;
  }

  return { sweep };
}
