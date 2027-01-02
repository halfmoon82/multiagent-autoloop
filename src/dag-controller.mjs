// DAG 控制器：无模型，每次 tick 读 run.json → 推进节点 → 派发。只做授权快照内动作。
// 依赖全部注入（store/hub/rt/wip/publisher），便于离线测试。
import { dependencyClosure, normalizeProjectPath, readyNodes, validateDag } from './dag.mjs';
import { assertNodeDesignSnapshot, designContractDigest } from './design-baseline.mjs';
import { MAX_SLOTS, MAX_ATTEMPTS, MAX_RECEIPT_REPAIRS, QUARANTINE_AFTER_MS, isTerminal, ROOT_NODE, DagRunError, effectiveAttempt, receiptRepairCount, belongsToRoot, buildReceiptDiag, redactDiagText } from './dag-run.mjs';
import { seg } from './dag-slots.mjs';
import { nodeTier, isIntegrationReview } from './dag-tier.mjs';
import { FAILURE_CATEGORIES, classifyFailure, canBumpTierForFailure, shouldEarlyStepUpLightTier, strategyForFailureCategory, isTransientFailure } from './dag-approach.mjs';
import { closeoutSupersededRuns } from './dag-stall.mjs';
import { repoFromRemote, sameRepo } from './pr-review-chain.mjs';
import { sanitizeCompressedOutput } from './plugins/billion-context/sanitize.mjs';
import { mapKnownDeviations } from './dag-publish.mjs';
import { resolveVerifyBudget, formatVerifiedSummary, recordVerifyTelemetry } from './verify-budget.mjs';
import { buildLedgerInjection } from './scheduling-context.mjs';
import { PONYTAIL_DEV_PROMPT, PONYTAIL_REVIEW_PROMPT, CONTEXT_ECONOMY_PROMPT } from './ponytail-guide.mjs';
import { memThrottleFor } from './mem-throttle.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

// ── 产物落盘保证（2026-11-29 主人拍板：APK 落在已回收 worktree、主 checkout 缺失却宣称交付）──
// 产物契约：节点 contract.artifacts（显式）、contract.files 中的产物类文件、开发回执 detail.artifacts（数组）
// 声明的相对路径，一律以主 checkout（root.project）为准。无声明的节点不受影响。
const ARTIFACT_EXT = /\.(apk|aab|ipa|dmg|pkg|exe|msi|zip|tar|tgz|tar\.gz|whl|jar)$/i;
export function declaredArtifacts(node, receiptDetail = null) {
  const out = new Set();
  const take = list => { for (const item of Array.isArray(list) ? list : []) { const p = String(item ?? '').trim(); if (p) out.add(p); } };
  take(node?.contract?.artifacts);
  take((node?.contract?.files || []).filter(f => ARTIFACT_EXT.test(String(f)) && !/\.sha256$/i.test(String(f))));
  take(receiptDetail?.artifacts);
  return [...out];
}
// 校验主 checkout 内的产物：存在、是文件；有 <产物>.sha256 时内容哈希必须一致。
// 读盘异常一律按「不收口」返回 problems，不抛、不误放行。
export function checkArtifactDelivery(projectRoot, artifacts, { fs = { existsSync, readFileSync, statSync } } = {}) {
  const problems = []; const evidence = [];
  for (const rel of artifacts) {
    try {
      if (!projectRoot) { problems.push({ path: rel, kind: 'no-project-root' }); continue; }
      const base = path.resolve(projectRoot);
      const abs = path.resolve(base, rel);
      if (path.isAbsolute(rel) || abs === base || !abs.startsWith(base + path.sep)) { problems.push({ path: rel, kind: 'path-outside-project' }); continue; }
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) { problems.push({ path: rel, kind: 'missing' }); continue; }
      const bytes = fs.readFileSync(abs);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const item = { path: rel, size: bytes.length, sha256 };
      const shaFile = `${abs}.sha256`;
      if (fs.existsSync(shaFile)) {
        const expected = (String(fs.readFileSync(shaFile, 'utf8')).match(/[0-9a-f]{64}/i) || [''])[0].toLowerCase();
        if (!expected || expected !== sha256) { problems.push({ path: rel, kind: 'sha256-mismatch', expected: expected || null, actual: sha256 }); continue; }
        item.verified = true;
      }
      evidence.push(item);
    } catch (error) { problems.push({ path: rel, kind: 'read-error', message: String(error?.message || error).slice(0, 200) }); }
  }
  return { ok: problems.length === 0, problems, evidence };
}
const describeArtifactProblems = problems => problems.map(p => `${p.path}（${p.kind === 'missing' ? '主 checkout 缺失' : p.kind === 'sha256-mismatch' ? '校验和不一致' : p.kind}）`).join('；');

export const HUB_TERMINAL = new Set(['done', 'cancelled', 'failed', 'nothing']);
const SUCCESS = new Set(['done', 'accepted', 'merged']);
const msg = error => String(error?.message || error).replace(/[\r\n]+/g, ' ');

export function verificationTail(tail) {
  try {
    if (typeof tail !== 'string') return '[failure output unavailable]';
    // Bound pre-sanitization window at a clean newline far ahead of -2000 so boundary tokens stay whole and huge logs stay O(1).
    const cut = tail.length > 65536 ? tail.lastIndexOf('\n', tail.length - 32768) : -1;
    const window = tail.length > 65536 ? tail.slice(cut >= 0 ? cut + 1 : tail.length - 65536) : tail;
    // 先剥掉 billion-context 压缩状态提示行（窗口内、≤64KB，保持对超长日志 O(1)），再做脱敏。
    return sanitizeCompressedOutput(window).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
      .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']*/gi, '[URL redacted]')
      .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[baprs]-|sk-)[A-Za-z0-9_-]+|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{20,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '***')
      .replace(/\b(?:authorization|proxy-authorization)\s*[=:][^\r\n]*/gi, 'Authorization: ***')
      .replace(/\bBearer\s+[^\s"']+/gi, 'Bearer ***')
      .replace(/(?<![A-Za-z0-9_-])(--[A-Za-z0-9_-]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_-]*(?:=| +))(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
      .replace(/(\b[A-Za-z0-9_]*(?:token|password|passwd|secret|api[_-]?key|access[_-]?key)[A-Za-z0-9_]*["']?[ \t]*[=:][ \t]*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi, '$1***')
      .slice(-2000);
  } catch { return '[failure output redacted]'; }
}

// 持续报错记账：一轮内可能先清空再写入 lastError，所以只在轮末与上一轮比较。
// 同一错误保留首次时间、累计次数；换了错误重新计时；没有错误就清掉。卡住巡检（dag-stall.mjs）只读这两个字段。
function trackPersistentErrors(st, before, at) {
  for (const [id, n] of Object.entries(st.nodes)) {
    const prev = before[id] || {};
    if (!n.lastError) { delete n.errorSince; delete n.errorCount; continue; }
    if (n.lastError === prev.error && prev.since != null) { n.errorSince = prev.since; n.errorCount = (prev.count || 1) + 1; }
    else { n.errorSince = at; n.errorCount = 1; }
  }
}
// 成本优先：首派用节点最便宜可行档；仅能力不足（capability_gap）允许升一档（封顶 heavy），非能力类失败换打法不升档。
const defaultApproach = ({ run, failureCategory, failure }) => {
  // Spec §2.4：结构化瞬态字段端到端透传（verifyResult/timedOut/signal/exitCode），结构化优先分流。
  const category = classifyFailure({
    failureCategory: failureCategory ?? run?.failureCategory ?? run?.appliedAdvance?.result?.detail?.failureCategory,
    reason: failure?.reason ?? run?.failureReason,
    detail: failure?.detail ?? run?.appliedAdvance?.result?.detail,
    lastError: failure?.lastError ?? run?.lastError,
    tests: failure?.tests ?? run?.tests,
    receiptDiag: failure?.receiptDiag ?? run?.hub?.receiptDiag,
    verifyResult: failure?.verifyResult ?? failure?.tests ?? run?.tests,
    timedOut: failure?.timedOut ?? failure?.tests?.timedOut ?? run?.tests?.timedOut,
    signal: failure?.signal ?? failure?.tests?.signal ?? run?.tests?.signal,
    exitCode: failure?.exitCode ?? failure?.tests?.exitCode ?? run?.tests?.exitCode,
  });
  const strategy = strategyForFailureCategory(category);
  if (canBumpTierForFailure(category)) {
    return { reason: `第 ${run.attempt} 次失败（${category}），升一档模型重派`, tierBump: 1, failureCategory: category, strategy };
  }
  return { reason: `第 ${run.attempt} 次失败（${category}），换打法重派（不升档）`, tierBump: 0, failureCategory: category, strategy };
};

// blockedEvidence({ root, nodeId, run, node }) → { blocked:boolean, detail? }（或 Boolean）。
// 注入式：默认保守（始终仍阻塞），由运行时接线提供真实证据源（Hub 卡片/授权卡/前置节点/PR 状态）。
const alwaysBlocked = async () => ({ blocked: true });

// 节点状态视图与 revive 请求共用：控制台 API 只写待办（不直接迁移节点状态），
// 控制器下一 tick 的 runTodo 才真正 createAttempt 重派。
export function loadNodeStates(root) {
  const saved = root.publish?.nodes || {};
  const nodes = {};
  for (const node of (root.nodes || []).filter(item => item.id !== ROOT_NODE)) {
    const ui = Boolean(node.contract?.design);
    const n = {
      codeReviewAccepted: false, codeReviewStatus: 'missing', codeReviewEvidence: null,
      designConformance: ui ? false : null, designStatus: ui ? 'missing' : 'not-required',
      designEvidenceState: ui ? 'missing' : 'not-required', designEvidenceIdentity: null,
      reworkRecords: [],
      // 深拷贝已落盘视图：控制器后续修改 st 不得顺带改到 root.publish 内存对象，
      // persist 才能靠序列化比较判断本轮是否真的有变化。
      ...(saved[node.id] ? structuredClone(saved[node.id]) : { state: 'pending', slot: null, branch: `feat/dag-${seg(root.runId)}-${seg(node.id)}`, model: null, todo: null }),
    };
    // 查询视图每次都按当前 SHA 失效；旧 accepted/merged 不得反推两项结论。
    const review = n.codeReviewEvidence;
    if (!review) {
      n.codeReviewAccepted = false;
      if (!['pending', 'missing'].includes(n.codeReviewStatus)) n.codeReviewStatus = 'missing';
    } else if (review.commit !== n.commit) {
      n.codeReviewAccepted = false; n.codeReviewStatus = 'stale';
    } else if (n.codeReviewAccepted === true && review.source === 'independent-review') n.codeReviewStatus = 'accepted';
    else if (!['pending', 'rework'].includes(n.codeReviewStatus)) { n.codeReviewAccepted = false; n.codeReviewStatus = 'missing'; }
    if (ui) {
      const evidence = n.designEvidence;
      const expectedDigest = root.designBaseline ? designContractDigest({ designDigest: root.designBaseline.designDigest, contract: node.contract.design }) : null;
      const identity = n.designEvidenceIdentity || (evidence ? { source: 'legacy.designEvidence', ...evidence } : null);
      const current = Boolean(evidence && identity && identity.commit === n.commit
        && identity.designDigest === root.designBaseline?.designDigest && identity.contractDigest === expectedDigest
        && evidence.commit === n.commit && evidence.designDigest === root.designBaseline?.designDigest && evidence.contractDigest === expectedDigest);
      if (!evidence) { n.designConformance = false; n.designEvidenceState = n.designStatus === 'not-run' ? 'not-run' : 'missing'; }
      else if (!current) { n.designConformance = false; n.designEvidenceState = 'stale'; }
      else {
        const deviation = n.designStatus === 'deviation' || evidence.verifierOk === false
          || (Array.isArray(evidence.checks) && evidence.checks.some(check => check.ok === false))
          || (Array.isArray(evidence.knownDeviations) && evidence.knownDeviations.length > 0);
        if (deviation || n.designConformance !== true) n.designConformance = false;
        n.designEvidenceState = deviation ? 'deviation' : n.designConformance === true ? 'pass' : 'unconfirmed';
      }
    } else { n.designConformance = null; n.designEvidenceState = 'not-required'; }
    nodes[node.id] = n;
  }
  return { nodes, approachChanges: structuredClone(root.publish?.approachChanges || []) };
}

// 节点状态视图与 revive 请求共用：控制台 API 只写待办（不直接迁移节点状态），
// 控制器下一 tick 的 runTodo 才真正 createAttempt 重派。
// blocked / gated 都可被调度会话复活：gated 节点必然已尝试满次（change-approach 是唯一出口），
// revive reason 映射规则——blocked 用 blocked-resolved/change-approach；gated 用 gated-resolved/change-approach，
// 且 gated-resolved 内部也映射为 change-approach（换新代重派，与审阅底线的失败留痕一致）。
const REVIVE_REASONS = {
  blocked: ['blocked-resolved', 'change-approach'],
  gated: ['gated-resolved', 'change-approach'],
  waiting: ['blocked-resolved', 'change-approach'],
  dev: ['blocked-resolved', 'change-approach'],
};
// 复审 P2-1（#455）：过去的 dueAt 不得同 tick 立即复活（tick 内 park→reviewWaiting→runTodo 同圈完成，
// date-only dueAt 到期日早上窗口未满会无限重派、waiting 不烧 attempt 永不 gate——每圈一班真实模型费用）。
// 两道闸：过去的 dueAt 给最小停靠冷却；连续「dueAt 未推进」满 WAIT_STALL_LIMIT 次转调度会话接手（与重试纪律满 3 同构）。
export const QUEUE_HEARTBEAT_MAX_MS = 2 * 60 * 60 * 1000; // 排队心跳上限：超过 2 小时无人接单，停刷并按最后心跳告警
export const WAIT_MIN_PARK_MS = 4 * 3600 * 1000;
export const WAIT_STALL_LIMIT = 3;

// waiting 锚点闸（#711）：waiting 仅限可核验外部等待，回执必须带 anchor 说明在等哪一类外部条件；
// 缺 anchor 或理由自述的是 worker 自己该做的动作（推送/开 PR/补配置/权限）→ 不按 waiting 受理，
// 降级 failed 烧 attempt 走重试/换打法——假等待不该静默停靠到远期 dueAt 无人发现（2026-12-07 tjfund 事故）。
export const WAITING_ANCHORS = new Set(['time-window', 'quota-reset', 'upstream', 'owner-decision', 'external-event']);
// 自助动作词只收「明确是 worker 自己交付步骤」的写法，避免误伤「等上游完成推送」类真外部等待；
// owner-decision（等主人配置/授权）整体豁免。
const WAITING_SELF_ACTION = /推送(远端|分支|到)|开\s?PR|创建\s?PR|git\s?push|提交(代码|并|后)|补(齐|上)?配置|缺少?配置|权限不足|缺少?权限/i;
export function waitingAnchorProblem(detail) {
  const anchor = String(detail?.anchor ?? '').trim();
  if (!WAITING_ANCHORS.has(anchor)) return 'waiting 仅限可核验外部等待且必须带 anchor（time-window/quota-reset/upstream/owner-decision/external-event）；环境/权限/推送类问题请报 failed 并附错误原文';
  const reason = String(detail?.reason ?? detail?.tests ?? '');
  if (anchor !== 'owner-decision' && WAITING_SELF_ACTION.test(reason)) return `waiting 理由自述的是 worker 自助动作（${reason.slice(0, 80)}），不是外部等待；请直接执行，做不到就报 failed 附错误原文`;
  return null;
}
// 整合审阅补丁等待轮询间隔（#857）：两阶段 patches[] 未更新时按此间隔核查远端 PR 与主干，不按时间盲目复审。
export const INTEGRATION_PATCH_POLL_MS = 5 * 60 * 1000;
// 零登记 patchWait 短宽限期（#1139）：无补丁登记且主干未前推满 5 分钟即唤醒调度会话接手。
export const PATCH_WAIT_UNREGISTERED_GRACE_MS = 5 * 60 * 1000;
const PERSIST_MERGE_AUDIT_LIMIT = 20;
const sleepSync = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const lockToken = () => `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const runLockKey = (directory, runId) => `${directory ? path.resolve(directory) : 'mem'}::${String(runId || '')}`;
const controllerAsyncLocks = new Map();

// 同 runDir/rootRunId 异步队列锁：串行化同进程内对同一根 run 的 tick / releaseNode。
async function withControllerAsyncLock(directory, runId, fn) {
  const key = runLockKey(directory, runId);
  const prev = controllerAsyncLocks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const tail = prev.catch(() => {}).then(() => gate);
  controllerAsyncLocks.set(key, tail);
  await prev.catch(() => {});
  try { return await fn(); }
  finally {
    release();
    if (controllerAsyncLocks.get(key) === tail) controllerAsyncLocks.delete(key);
  }
}

// 同 runDir/rootRunId 跨进程文件互斥锁（#1128）：reviveNode / registerPatch / cancel / persist 共用，
// 独立于 store.updateRun 内部的 .console-state.lock，避免嵌套死锁；点前缀 .lock 不被 listRuns 扫描。
function withRunDirMutationLock(directory, runId, fn, { timeoutMs = 5000, staleMs = 60000 } = {}) {
  if (!directory || !runId) return fn();
  mkdirSync(directory, { recursive: true });
  const file = path.join(directory, `.${seg(runId)}.node-state.lock`);
  const token = lockToken();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const fd = openSync(file, 'wx', 0o600);
      writeFileSync(fd, token);
      closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      if (Date.now() > deadline) throw new DagRunError('RUN_LOCKED', `run ${runId} 状态锁被占用，请稍后重试`);
      let reclaimed = false;
      try {
        if (Date.now() - statSync(file).mtimeMs > staleMs) { unlinkSync(file); reclaimed = true; }
      } catch { reclaimed = true; }
      if (!reclaimed) sleepSync(25);
    }
  }
  try { return fn(); }
  finally {
    try {
      if (existsSync(file) && readFileSync(file, 'utf8') === token) unlinkSync(file);
    } catch { /* 锁已被回收方处理 */ }
  }
}
export function patchRegisterGuidance(runId = '<runId>') {
  const id = String(runId || '<runId>').trim() || '<runId>';
  return `请在 .worktrees/rework-${id}-<targetNodeId> 开修复 PR，用 sched.command 的 dag.register_patch（runId/targetNodeId/prNumber/prUrl/worktree；改派带 assignedDeveloper/reassignedReason）登记到 patches[]，按 reviewedHeadSha 合入后自动复审`;
}
const patchActive = p => Boolean(p) && !['closed', 'superseded'].includes(p.state);
// 只认本轮补丁等待（waitRunId 对上停靠的那一班 waiting.runId）登记的修复 PR：上一轮返工的旧登记不带进下一轮。
const registeredPatches = (root, nodeId, waiting) => structuredClone((root.publish?.reworkPatches?.[nodeId] || []).filter(p => p && p.waitRunId === waiting?.runId));
const WAIT_HISTORY_LIMIT = 20; // 审计有界：长链多次等待不无限增长
// shortcut: 保留最近 50 张已消费卡；单节点等待量超出时再引入分轮消费台账。
const REVIVED_CARD_LIMIT = 50;
const cardNumber = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+$/.test(value))) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
};
const cardRunId = card => cardNumber(card.run_id ?? card.runId)
  ?? cardNumber(/^run:([1-9][0-9]*):/.exec(card.key)?.[1]);
function ownerAnswer(card) {
  const choice = card.choice ?? card.answer?.choice;
  if (Number.isInteger(choice) || (typeof choice === 'string' && /^\d+$/.test(choice))) {
    const option = card.options?.[Number(choice)];
    return typeof option === 'string' ? option : option?.label ?? `选项 ${choice}`;
  }
  return (typeof card.answer === 'string' ? card.answer : card.answer?.text) || (typeof choice === 'string' ? choice : '');
}
const pushWaitHistory = (n, entry) => {
  n.waitHistory ||= [];
  n.waitHistory.push(entry);
  if (n.waitHistory.length > WAIT_HISTORY_LIMIT) n.waitHistory.splice(0, n.waitHistory.length - WAIT_HISTORY_LIMIT);
};
export function reviveNode(store, root, nodeId, reason, { evidence = '', at = Date.now() } = {}) {
  return withRunDirMutationLock(store?.directory, root?.runId, () => {
    const currentRoot = typeof store?.getRun === 'function' ? store.getRun(root.runId) : root;
    const st = loadNodeStates(currentRoot);
    const n = st.nodes[String(nodeId)];
    const allowed = n ? REVIVE_REASONS[n.state] || [] : [];
    if (!allowed.includes(reason)) {
      throw new DagRunError('REVIVE_REASON_REQUIRED',
        `节点 ${nodeId} 当前状态 ${n?.state ?? '不存在'}，revive reason 只能是：${allowed.join('、') || '（此状态不可复活）'}`);
    }
    if (currentRoot.publish?.cancelRequested || isTerminal(currentRoot.status)) throw new DagRunError('DAG_TERMINAL', 'DAG 已取消/终结，不得复活节点');
    if (n.state === 'waiting' && n.todo?.cardId) return { nodeId: String(nodeId), reason: n.todo.reason };
    // gated 节点尝试必已满次，只有换打法才能出新 attempt；外部传的 gated-resolved 语义等价于换打法，内部统一记 change-approach。
    const effectiveReason = n.state === 'gated' ? 'change-approach' : reason;
    const role = n.state === 'gated' ? (n.gatedRole || 'dev')
      : n.state === 'waiting' ? (n.waiting?.role || 'dev')
      : n.state === 'dev' ? 'dev'
      : (n.blockedRole || 'dev');
    if (n.state === 'dev' && typeof store?.listRuns === 'function') {
      const all = store.listRuns();
      const prev = all
        .filter(r => belongsToRoot(r, currentRoot, all) && r.nodeId === String(nodeId) && r.role === 'dev')
        .reduce((best, r) => !best || r.generation > best.generation || (r.generation === best.generation && r.attempt > best.attempt) ? r : best, null);
      if (prev?.status === 'unknown') {
        throw new DagRunError('RUN_UNKNOWN', `节点 ${nodeId} 最新 dev run ${prev.runId} 处于 unknown（不可取消），请等待隔离或 slot-release 流程`);
      }
    }
    if (n.state === 'waiting' && n.waiting?.patchWait && effectiveReason !== 'change-approach') {
      // 无活跃修复 PR 时同步报错并给登记指引：不写会被 runTodo 静默清掉的待办（复审 P2）。
      const patches = registeredPatches(currentRoot, nodeId, n.waiting);
      if (!patches.some(patchActive)) {
        const prefix = patches.length ? '已登记修复 PR 均已关闭或废弃，当前无活跃修复 PR' : '尚未登记修复 PR（patches 为空）';
        throw new DagRunError('PATCH_REGISTRATION_REQUIRED', `节点 ${nodeId} 处于补丁等待，${prefix}：${patchRegisterGuidance(currentRoot.runId)}`);
      }
    }
    // 手工复活 waiting 节点：普通等待与换打法立即留审计；patchWait 的非换打法复活须由 runTodo 核验全部活跃补丁按受审 SHA 合入后才真正生效。
    if (n.state === 'waiting' && (!n.waiting?.patchWait || effectiveReason === 'change-approach')) {
      pushWaitHistory(n, { ...(n.waiting || {}), revivedAt: at, auto: false, evidence: String(evidence).slice(0, 500) });
    }
    const nextReviveSeq = (Number(n.reviveSeq) || 0) + 1;
    n.reviveSeq = nextReviveSeq;
    n.todoUpdatedAt = at;
    n.todo = { kind: 'revive', reason: effectiveReason, role, evidence: String(evidence).slice(0, 500), at, reviveSeq: nextReviveSeq };
    store.updateRun(currentRoot.runId, { publish: { nodes: st.nodes, approachChanges: st.approachChanges } });
    return { nodeId: String(nodeId), reason };
  });
}

const REVIEW_CLAIM_MARK = /<!-- review-claim:v1 (\{[^\n]*?\}) -->/;

export function extractApprovedShaFromComments(comments, headSha, { merged = false, mergedAt = null } = {}) {
  const target = String(headSha || '').trim();
  if (!target) return null;
  const targetLower = target.toLowerCase();
  const mergeMs = merged && mergedAt ? Date.parse(String(mergedAt)) : NaN;
  let approved = false;
  for (const item of Array.isArray(comments) ? comments : []) {
    const body = String(item?.body ?? '');
    if (merged && Number.isFinite(mergeMs)) {
      const claimHit = REVIEW_CLAIM_MARK.exec(body);
      if (claimHit) {
        try {
          const parsed = JSON.parse(claimHit[1]);
          const claimHead = String(parsed?.head || '').trim().toLowerCase();
          const claimAt = Date.parse(String(item?.createdAt || ''));
          // review-claim.mjs merge 先执行 gh pr merge 再写 state=released 评论（createdAt >= mergedAt）
          if (parsed?.state === 'released' && claimHead === targetLower
            && Number.isFinite(claimAt) && claimAt >= mergeMs) {
            approved = true;
          }
        } catch { /* 非法占位标记忽略 */ }
      }
    }
    const shaHit = body.match(/(?:独立审阅提交|VERDICT:\s*(?:CLEAN|APPROVE|PASS))[^0-9a-f]{0,24}`?([0-9a-f]{7,64})`?/i)?.[1];
    const matchesTarget = !shaHit || targetLower.startsWith(shaHit.toLowerCase());
    if (/\bVERDICT:\s*CHANGES\b/.test(body) && matchesTarget) approved = false;
    else if (/\bVERDICT:\s*(?:CLEAN|APPROVE|PASS)\b/.test(body) && !/PENDING-CONFIRM/.test(body) && matchesTarget && shaHit) approved = true;
  }
  return approved ? target : null;
}

// throttle：内存严重级并发降级（src/mem-throttle.mjs）。缺省取运行目录（dag-runs 的上级）共享实例；
// 其配置缺省关闭，关闭时 limit 恒为 MAX_SLOTS 且不做任何额外检查，行为与接入前一致。
const defaultThrottle = store => (store?.directory ? memThrottleFor(path.dirname(store.directory)) : null);
export function createController({ store, rootRunId, hub, rt, wip, publisher, now = Date.now, chooseApproach = defaultApproach, baseRef = 'origin/main', blockedEvidence = alwaysBlocked, log = console.log, throttle = defaultThrottle(store), effectiveLimit = null, cards = null, onVerifySettled = null, inspectPatch = null, inspectExternalDelivery = null, verifyExternalDesign = null, inspectIntegrationReview = null, unregisteredGraceMs = PATCH_WAIT_UNREGISTERED_GRACE_MS, verifyTelemetryPath = null } = {}) {
  const loadRoot = () => store.getRun(rootRunId);
  const verifications = new Map();
  // Spec §2.3 控制器侧可选验证耗时遥测：0600 追加写、失败静默，绝不阻塞或抛错；路径只位于控制面运行目录，绝不传给测试子进程。
  const verifyTelemetryTarget = String(verifyTelemetryPath ?? '').trim();
  const recordVerifyTelemetryEntry = (root, id, ver) => {
    if (!verifyTelemetryTarget) return;
    try {
      recordVerifyTelemetry({
        telemetryPath: verifyTelemetryTarget,
        entry: {
          at: new Date(now()).toISOString(),
          rootRunId: String(root?.runId ?? rootRunId ?? ''),
          nodeId: String(id),
          verifyTier: ver?.verifyTier != null ? String(ver.verifyTier) : null,
          command: ver?.command != null ? String(ver.command) : null,
          cached: ver?.cached === true,
          exitCode: typeof ver?.tests?.exitCode === 'number' ? ver.tests.exitCode : null,
          durationMs: Number.isFinite(ver?.durationMs) ? ver.durationMs : null,
        },
      });
    } catch { /* 遥测失败静默，绝不中断验证/调度主链路 */ }
  };
  const observedHubStates = new Map(); // runId → { status, queueReason }
  const patchWaitGraceMs = Number.isFinite(Number(unregisteredGraceMs)) && Number(unregisteredGraceMs) >= 0
    ? Number(unregisteredGraceMs) : PATCH_WAIT_UNREGISTERED_GRACE_MS;
  let tickBaseline = {};
  let tickAuditedMerges = new Set();
  let parkedThisTick = new Set();
  const captureBaseline = sourceRoot => {
    const out = {};
    for (const [id, n] of Object.entries(sourceRoot?.publish?.nodes || {})) {
      out[id] = {
        reviveSeq: Number(n?.reviveSeq) || 0,
        todoUpdatedAt: Number(n?.todoUpdatedAt ?? n?.todo?.at) || 0,
        patchesJson: JSON.stringify(n?.waiting?.patches || []),
      };
    }
    return out;
  };
  // 本轮并发上限：tick 开头刷新一次；只限制「新开一路 worker」，已在跑的不打断，排队的单保留待办/pending。
  let mem = null;
  let memError = null;
  let externalCap = null;
  const resolveExternalCap = () => {
    try {
      const raw = typeof effectiveLimit === 'function' ? effectiveLimit() : effectiveLimit;
      if (raw == null) return null;
      if (typeof raw === 'number') {
        return Number.isSafeInteger(raw) && raw > 0
          ? { limit: Math.min(MAX_SLOTS, raw), configured: raw, source: 'effective_limit', reason: null }
          : null;
      }
      if (typeof raw === 'object' && !Array.isArray(raw)) {
        const lim = Number(raw.limit);
        if (!Number.isSafeInteger(lim) || lim <= 0) return null;
        return {
          limit: Math.min(MAX_SLOTS, lim),
          configured: lim,
          source: String(raw.source || 'effective_limit').trim() || 'effective_limit',
          reason: raw.reason ? String(raw.reason) : null,
        };
      }
      return null;
    } catch (error) {
      log(`[dag] 读取有效并发上限失败，忽略外部上限：${msg(error)}`);
      return null;
    }
  };
  const currentLimits = () => {
    const memLimit = mem ? Math.max(1, Math.min(MAX_SLOTS, Number(mem.limit) || MAX_SLOTS)) : null;
    const extLimit = externalCap ? externalCap.limit : null;
    const effective = Math.min(
      MAX_SLOTS,
      ...(memLimit != null ? [memLimit] : []),
      ...(extLimit != null ? [extLimit] : []),
    );
    let limitingFactor = 'dag_slots';
    if (memLimit != null && memLimit < MAX_SLOTS && memLimit === effective) limitingFactor = 'resource_throttle';
    else if (extLimit != null && extLimit < MAX_SLOTS && extLimit === effective) limitingFactor = externalCap.source;
    return { slots: MAX_SLOTS, memLimit, extLimit, effective, limitingFactor };
  };
  const refreshThrottle = () => {
    memError = null;
    try { const s = throttle?.refresh?.(now()); mem = s?.enabled ? { ...s, limit: Math.max(1, Math.min(MAX_SLOTS, Number(s.limit) || MAX_SLOTS)) } : null; }
    catch (error) { mem = null; memError = msg(error); log(`[dag] 读取内存降级状态失败，按正常处理：${memError}`); }
    externalCap = resolveExternalCap();
  };
  const readRuns = () => store.readRuns?.() ?? store.listRuns();
  const instanceRuns = async root => {
    const all = await readRuns();
    return all.filter(r => belongsToRoot(r, root, all));
  };
  const inflight = async root => (await instanceRuns(root)).filter(r => r.nodeId !== ROOT_NODE && r.slot != null && !isTerminal(r.status)).length;
  const atLimit = async root => {
    const { effective } = currentLimits();
    return Boolean((mem || externalCap || effective < MAX_SLOTS) && await inflight(root) >= effective);
  };
  const persistThrottle = root => {
    const saved = root.publish?.memThrottle;
    const next = mem || (saved ? { enabled: false, limit: MAX_SLOTS, max: MAX_SLOTS, phase: 'normal', reason: '内存降级未启用' } : null);
    if (next && JSON.stringify(saved) !== JSON.stringify(next)) store.updateRun(root.runId, { publish: { memThrottle: next } });
  };
  const nodeList = root => (root.nodes || []).filter(node => node.id !== ROOT_NODE);
  const latest = async (root, nodeId, role) => (await instanceRuns(root))
    .filter(r => r.nodeId === nodeId && r.role === role)
    .reduce((best, r) => !best || r.generation > best.generation || (r.generation === best.generation && r.attempt > best.attempt) ? r : best, null);
  // 空 tick 不重写 root：控制器每 15s 跑一轮，若无节点状态变化仍落盘会让 updatedAt 空转，
  // 使 /api/dag-runs 的「updatedAt 变化即失效」缓存永远命中不了。只在 publish 内容变化时写。
  // #1128：写盘前持同根互斥锁重读磁盘当前快照，防御性合并并发写入的 reviveSeq/todo 与 waiting.patches 并记审计。
  const persist = (root, st, dispatchStatus = undefined) => withRunDirMutationLock(store?.directory, root.runId, () => {
    const diskRoot = loadRoot();
    const diskNodes = diskRoot.publish?.nodes || {};
    const mergedNodes = {};
    const mergeAudits = [];
    for (const [id, memNode] of Object.entries(st.nodes)) {
      const out = structuredClone(memNode);
      const diskNode = diskNodes[id];
      const base = tickBaseline[id] || { reviveSeq: 0, todoUpdatedAt: 0, patchesJson: '[]' };
      let mergedExternalTodo = false;
      if (diskNode && !['accepted', 'cancelled'].includes(out.state)) {
        const diskSeq = Number(diskNode.reviveSeq) || 0;
        const memSeq = Number(out.reviveSeq) || 0;
        const diskTodoAt = Number(diskNode.todoUpdatedAt ?? diskNode.todo?.at) || 0;
        const memTodoAt = Number(out.todoUpdatedAt ?? out.todo?.at) || 0;
        const hasNewerRevive = diskSeq > Math.max(memSeq, base.reviveSeq);
        const hasNewerTodo = Boolean(diskNode.todo) && diskTodoAt > Math.max(memTodoAt, base.todoUpdatedAt);
        if ((hasNewerRevive || hasNewerTodo) && !(out.todo?.cardId && !diskNode.todo?.cardId && !hasNewerRevive)) {
          mergedExternalTodo = true;
          out.todo = diskNode.todo ? structuredClone(diskNode.todo) : out.todo;
          if (diskSeq > memSeq) out.reviveSeq = diskSeq;
          if (diskTodoAt > memTodoAt) out.todoUpdatedAt = diskTodoAt;
          if (Array.isArray(diskNode.waitHistory) && diskNode.waitHistory.length > (out.waitHistory?.length || 0)) {
            out.waitHistory = structuredClone(diskNode.waitHistory);
          }
          const key = `${id}:todo:${diskSeq}:${diskTodoAt}`;
          if (!tickAuditedMerges.has(key)) {
            tickAuditedMerges.add(key);
            mergeAudits.push({ at: now(), nodeId: id, kind: 'revive-todo', reviveSeq: diskSeq, todoUpdatedAt: diskTodoAt, reason: diskNode.todo?.reason || null });
            log(`[dag] persist 保留磁盘并发写入的节点 ${id} 待办（reviveSeq=${diskSeq}，reason=${diskNode.todo?.reason || '未知'}）`);
          }
        }
        if (out.state === 'waiting' && out.waiting?.patchWait && out.todo?.reason !== 'patch-merged') {
          const diskReg = registeredPatches(diskRoot, id, out.waiting);
          const diskWaitingPatches = diskNode.waiting?.runId === out.waiting.runId && Array.isArray(diskNode.waiting?.patches)
            ? diskNode.waiting.patches : [];
          const diskPatches = diskReg.length >= diskWaitingPatches.length ? diskReg : structuredClone(diskWaitingPatches);
          const memPatchesJson = JSON.stringify(out.waiting.patches || []);
          const diskPatchesJson = JSON.stringify(diskPatches);
          if (diskPatchesJson !== memPatchesJson && diskPatchesJson !== base.patchesJson) {
            out.waiting.patches = diskPatches;
            const key = `${id}:patches:${diskPatchesJson}`;
            if (!tickAuditedMerges.has(key)) {
              tickAuditedMerges.add(key);
              mergeAudits.push({ at: now(), nodeId: id, kind: 'waiting-patches', count: diskPatches.length });
              log(`[dag] persist 保留磁盘并发登记的节点 ${id} 补丁清单（${diskPatches.length} 项）`);
            }
          }
        }
      }
      if (!mergedExternalTodo) {
        tickBaseline[id] ||= { reviveSeq: 0, todoUpdatedAt: 0, patchesJson: '[]' };
        const selfTodoAt = Number(memNode.todoUpdatedAt ?? memNode.todo?.at) || 0;
        const selfSeq = Number(memNode.reviveSeq) || 0;
        if (selfTodoAt > tickBaseline[id].todoUpdatedAt) tickBaseline[id].todoUpdatedAt = selfTodoAt;
        if (selfSeq > tickBaseline[id].reviveSeq) tickBaseline[id].reviveSeq = selfSeq;
      }
      mergedNodes[id] = out;
    }
    const existingAudits = Array.isArray(diskRoot.publish?.persistMergeAudits) ? diskRoot.publish.persistMergeAudits : [];
    const nextPublish = {
      nodes: mergedNodes,
      approachChanges: st.approachChanges,
      ...(dispatchStatus !== undefined ? { dispatchStatus } : {}),
      ...(mergeAudits.length ? { persistMergeAudits: [...existingAudits, ...mergeAudits].slice(-PERSIST_MERGE_AUDIT_LIMIT) } : {}),
    };
    const current = {
      nodes: diskRoot.publish?.nodes || {},
      approachChanges: diskRoot.publish?.approachChanges || [],
      ...(dispatchStatus !== undefined ? { dispatchStatus: diskRoot.publish?.dispatchStatus ?? null } : {}),
      ...(mergeAudits.length ? { persistMergeAudits: existingAudits } : {}),
    };
    if (JSON.stringify(current) === JSON.stringify(nextPublish)) return diskRoot;
    return store.updateRun(root.runId, { publish: nextPublish });
  });
  // 补丁登记册 publish.reworkPatches 只由 store.registerReworkPatch 加锁写（调度动作在另一进程）；控制器只读，
  // 每次取磁盘最新值镜像进 waiting.patches，persist 仍只写 nodes/approachChanges，两边互不覆盖。
  const syncPatches = (id, n) => {
    const disk = registeredPatches(loadRoot(), id, n.waiting);
    const changed = JSON.stringify(disk) !== JSON.stringify(n.waiting.patches || []);
    if (changed) n.waiting.patches = disk;
    return changed;
  };
  // G5：外部 PR 巡检核实 MERGED 后的一次性定向核对信号，只在控制器 tick 内安全消费；
  // 绝不由外部进程直接改写 waiting.checkedAt（避免被 persist 覆盖），核对仍严格校验 reviewedHeadSha 与主干合入。
  const pendingPatchChecks = new Map();
  const consumeTargetedPatchCheck = (id, n, allowedKeys) => {
    if (!allowedKeys.size) return false;
    const patches = (Array.isArray(n?.waiting?.patches) ? n.waiting.patches : []).filter(patchActive);
    let matched = false;
    for (const key of allowedKeys) {
      const sig = pendingPatchChecks.get(key);
      if (!sig) continue;
      if (sig.nodeId && sig.nodeId !== id) continue;
      const hasPatchFilter = Boolean(sig.repo || sig.prNumber != null);
      const patchHit = !hasPatchFilter || patches.some(p =>
        (!sig.repo || sameRepo(p.repo, sig.repo))
        && (sig.prNumber == null || Number(p.prNumber) === sig.prNumber));
      if (!patchHit) continue;
      pendingPatchChecks.delete(key);
      allowedKeys.delete(key);
      matched = true;
    }
    return matched;
  };

  const load = root => loadNodeStates(root);

  const usedSlots = async (root, st, except) => {
    const used = new Set((await readRuns()).filter(r => r.project === root.project && r.slot != null && !isTerminal(r.status)).map(r => r.slot));
    for (const [id, n] of Object.entries(st.nodes)) if (id !== except && n.slot != null) used.add(n.slot);
    return used;
  };
  const freeSlot = async (root, st, except) => {
    const used = await usedSlots(root, st, except);
    for (let s = 1; s <= MAX_SLOTS; s++) if (!used.has(s)) return s;
    return null;
  };

  const prompt = (root, id, run, n, pendingChange = null) => {
    const node = root.nodes.find(x => x.id === id) || {};
    const design = assertNodeDesignSnapshot(root, node).design;
    const lines = [
      `DAG 节点 ${id}（${run.role}，generation ${run.generation}，attempt ${run.attempt}）。`,
      `slot=${n.slot} worktree=${rt.slotPath(n.slot)} branch=${n.branch}`,
      ...(rt.sharedDepsLinked?.(n.slot) ? ['依赖：槽位 node_modules 已软链到控制器共享依赖缓存（按锁文件管理），直接使用，不要运行 npm ci/npm install；如节点确需改依赖，照常改 package.json 与锁文件并在回执 tests 里说明，下次 prepare 会按新锁文件换用对应缓存。'] : []),
      `expectedAdvanceId=${run.expectedAdvanceId}（回执必须逐字一致，只从本事件 detail 读取，不得猜测）`,
      `节点契约：${JSON.stringify(node.contract || {})}`,
    ];
    const ledgerFiles = [
      ...(Array.isArray(node.contract?.files) ? node.contract.files : []),
      ...(Array.isArray(node.files) ? node.files : []),
    ];
    const ledger = buildLedgerInjection(root.project, ledgerFiles);
    if (ledger) lines.push(ledger);
    if (run.ownerDecision) {
      const { cardId, question, answerText } = run.ownerDecision;
      lines.push(`主人决策卡 #${cardId} 已答复（请严格按此决定继续推进，勿重复发卡）：${answerText}`);
      if (question) lines.push(`决策卡问题：${question}`);
    }
    if (run.role === 'dev') {
      lines.push(PONYTAIL_DEV_PROMPT);
      lines.push('DAG worker 容量边界：在已授权范围内完成节点；确实因容量无法完成时按回执报 failed（failureCategory 填 capability_gap），tests 写明实际障碍，由调度侧决定升档或拆批。');
    }
    else if (run.role === 'review') {
      lines.push(PONYTAIL_REVIEW_PROMPT);
      // Spec §2.3：仅当已验证摘要的 commit 与当前待审 commit 全等时注入只读摘要；
      // 禁止跨 commit 注入或伪造——旧 commit 摘要已由控制器在 commit 变化/验证失败时清除。
      const verified = n.verifyEvidence;
      if (verified?.verifiedSummary && n.commit && String(verified.commit) === String(n.commit)) {
        lines.push(`已验证摘要（只读；controller 已对当前待审 commit ${verified.commit} 通过 ${verified.verifyTier || '验证'} 验证${verified.cached ? '，缓存命中' : ''}，以下六项结论直接采信，勿对同一 commit 重复盲跑同档命令）：${verified.verifiedSummary}`);
      }
    }
    lines.push(CONTEXT_ECONOMY_PROMPT);
    // 回执模板写进派发提示：worker 只看到契约与 expectedAdvanceId 时容易漏掉 detail，
    // 中台解析出空 detail 会被判 malformed，Hub run 终态却没有合法 advance，节点白跑一轮（2026-11-19 device-binding review）。
    // 模板必须逐字可被 evaluateAdvance 接受：runId 用节点 run（不是根 run），detail 只用字符串/数字/布尔/数组。
    // 通过与不通过两版模板都给（2026-11-22 PR #243/#245 事故：只给通过模板，审阅不通过的 worker
    // 自造 rejected/changes_requested 被判 malformed-outcome → 整轮作废）。两版都逐字可被 evaluateAdvance 接受。
    const failureCategoryValues = FAILURE_CATEGORIES.join('|');
    const receiptOk = run.role === 'dev'
      ? '"outcome":"done","detail":{"prUrl":"<真实 PR 链接>","commit":"<真实提交 SHA>","tests":"<真实测试结论>"}'
      : '"outcome":"accepted","detail":{"pr":0,"head":"<审阅的真实提交 SHA>","p0":0,"p1":0,"p2":0,"p3":0,"tests":"<真实测试结论>"}';
    const receiptFail = run.role === 'dev'
      ? `"outcome":"failed","detail":{"failureCategory":"<${failureCategoryValues}>","tests":"<失败原因与已跑测试结论>"}`
      : `"outcome":"rework","detail":{"pr":0,"head":"<审阅的真实提交 SHA>","p0":0,"p1":0,"p2":0,"p3":0,"failureCategory":"<${failureCategoryValues}>","tests":"<真实测试结论>"}`;
    // 长时等待回执（#455）：窗口未满/依赖未到期时如实报 waiting 并给到期时间与锚点——不计失败、到期自动复活；
    // 不要为此报 failed（会烧重试次数），也不要自造 DEV-BLOCKED 之外的词（历史写法会被归一到 waiting）。
    // 锚点闸（#711）：waiting 仅限可核验外部等待；疑似缺配置/缺权限/要推送提交开 PR 等自己该做的动作一律报 failed 附错误原文，
    // 缺 anchor 或理由自述自助动作的 waiting 会被降级 failed。
    const receiptWait = '"outcome":"waiting","detail":{"anchor":"<time-window|quota-reset|upstream|owner-decision|external-event>","dueAt":"<到期时间：ISO 或 YYYY-MM-DD>","reason":"<在等什么可核验外部条件>"}';
    const receiptLine = detail => JSON.stringify({ events: [{ id: run.expectedAdvanceId, type: "dag.node.advance",
      subject: `dag-${seg(id)}`, summary: "一句话结论", detail: JSON.stringify({ advanceId: run.expectedAdvanceId,
        runId: run.runId, nodeId: id, role: run.role, generation: run.generation, attempt: run.attempt, ...JSON.parse(`{${detail}}`) }) }] });
    lines.push(
      `回执（写在最后一条消息的 agent-autoloop 代码块）：结构逐字照抄下方 JSON，尖括号占位符与数字计数必须换成真实值，字段不得省略或改名。达成照第一版；不通过/做不到照第二版${run.role === 'dev' ? '；长时等待（窗口未满/依赖未到期）照第三版' : ''}：`,
      "起止围栏各自独立占一行；events[].detail 是 JSON 字符串（保持转义），不是直接嵌套对象。",
      receiptLine(receiptOk),
      receiptLine(receiptFail),
      ...(run.role === 'dev' ? [receiptLine(receiptWait)] : []),
      run.role === 'dev'
        ? 'outcome 只能是：done（交付完成）、failed（做不到，按根因填 failureCategory 并在 tests 写原因）或 waiting（长时等待：窗口未满/依赖未到期，detail 必须带 dueAt 与 reason；waiting 不计失败、不烧重试，到期由控制器自动复活）。'
        : 'outcome 只能是：accepted（无 P0–P2，可合并）或 rework（有 P0–P2 需返工，分级计数写真实值，按阻断根因填 failureCategory，并在 detail.tests 中简明写清 P0–P2 阻断项定位、证据与复验条件）；不得写 rejected、changes_requested 等其他值。',
      `failureCategory 可选值：${failureCategoryValues}（capability_gap=模型能力/推理/容量不足，仅此项允许满次后升档且封顶 heavy；env=环境/网络/端口/磁盘/频限；auth=凭据/鉴权/权限；deps=依赖缺失/安装失败；test_baseline=存量/基线测试问题；approach=实现路径或拆分策略需调整；unknown=其他未知原因）。`,
    );
    if (run.role === 'dev') lines.push('已知本次等待的决策卡编号时，可在 waiting 回执的 detail 加数字 cardId。');
    if (design) lines.push(
      `设计基线：${root.designBaseline.designDigest}（冻结于本 DAG；不得读取新稿替代）`,
      `设计合同：${JSON.stringify(node.contract.design)}`,
      '设计基线、参考图与验证器只读；不得自行修改基线或阈值，不得要求用户中途做工程选择。',
    );
    if (design && run.role === 'review') lines.push('证据不完整、checks 失败、knownDeviations 非空或真实渲染偏离合同时必须 rework；不得宣称设计验收通过。设施故障只报告并重建证据，不得转成 blocked/gated。');
    const warnings = n.warnings ? Object.entries(n.warnings).map(([kind, value]) => `${kind}: ${Array.isArray(value) ? value.join(', ') : value}`).join('；') : '';
    if (warnings) lines.push(`本节点已上报警示（只作参考，不阻断）：${warnings}`);
    if (design && run.role === 'review') lines.push(`设计验证证据：${JSON.stringify(n.designEvidence ? { commit: n.designEvidence.commit, designDigest: n.designEvidence.designDigest, contractDigest: n.designEvidence.contractDigest, checks: n.designEvidence.checks, captures: n.designEvidence.captures || n.designEvidence.artifacts || [], visualDiffs: n.designEvidence.visualDiffs || [], knownDeviations: n.designEvidence.knownDeviations || [] } : null)}`);
    if (run.role === 'dev' && run.attemptReason === 'design-deviation' && n.reworkRecords?.length) lines.push(`设计偏差返工记录：${JSON.stringify(n.reworkRecords.at(-1))}`);
    if (run.role === 'dev' && isIntegrationReview(node)) lines.push(
      '整合审阅返工口径（#857）：你只核对与复审，不写代码。发现 P0–P2：逐条写明问题、复现证据与责任节点，回执用第三版 waiting——anchor 填 upstream，reason 写阻断项摘要与责任节点，detail 另带 head（本次审阅的主干提交 SHA）与 p0/p1/p2/p3 计数（至少一项 p0..p2 > 0），dueAt 不填；调度会话在原 run 内于隔离 .worktrees/rework-<runId>-<nodeId> 派修复 PR 并经 dag.register_patch 登记到 patches[]，全部活跃补丁按受审 reviewedHeadSha 合入主干后控制器自动在本节点复审。不要报 failed（会烧重试次数并对同一提交重复审阅）。若仅等待当前同一提交远端 CI 转绿（p0..p2 全为 0），填 anchor=upstream 与具体 dueAt，到期按普通等待自动恢复。仅有 P3：登记为已知后续，P3 不阻塞收口，按第一版 done 回执（detail 带 head 与计数，零改动时 prUrl/commit 可留空）。',
    );
    if (run.attemptReason) lines.push(`本次重派原因：${run.attemptReason}`);
    if (pendingChange?.strategy || pendingChange?.failureCategory) {
      const parts = [
        pendingChange.failureCategory ? `failureCategory=${pendingChange.failureCategory}` : '',
        pendingChange.strategy ? `strategy=${pendingChange.strategy}` : '',
        pendingChange.reason ? `reason=${pendingChange.reason}` : '',
      ].filter(Boolean);
      if (parts.length) lines.push(`本次换打法策略：${parts.join('，')}`);
    }
    if (run.attemptReason === 'receipt-repair') {
      lines.push('【纯回执格式补修】上一轮业务已完成，仅因收尾回执缺失或格式不合规未能入账。禁止重做整轮业务或重新大改代码；请仅核对现有工作区改动/审阅结论，严格按上方模板输出合法的 agent-autoloop 回执（保留真实 prUrl/commit/tests 或审阅计数）。');
    }
    try {
      if (n.lastReceiptDiag && ['no-valid-advance', 'receipt-repair', 'change-approach'].includes(run.attemptReason)) {
        const diag = n.lastReceiptDiag;
        const reason = diag.reason ? ` reason=${redactDiagText(String(diag.reason), 200)}` : '';
        const sample = diag.sample ? ` sample=${redactDiagText(String(diag.sample), 200)}` : '';
        lines.push(`上轮回执诊断（只读）：category=${redactDiagText(String(diag.category || 'unknown'), 40) || 'unknown'} hubRunId=${diag.hubRunId ?? '未知'} hubState=${redactDiagText(String(diag.hubState || 'unknown'), 40) || 'unknown'} receipts=${Number(diag.receiptCount) || 0}${reason}${sample}`);
      }
    } catch { /* 诊断提示拼装异常静默降级 */ }
    try {
      if (run.role === 'dev' && n.lastCodeRework && !n.codeReviewAccepted) {
        const rw = n.lastCodeRework;
        const summary = rw.summary ? verificationTail(String(rw.summary)).slice(0, 1200) : '（审阅回执未附具体文本，请核对 PR 与节点契约）';
        lines.push(
          `上次独立代码审阅返工摘要（受审提交 ${rw.head || '未知'}，P0=${Number(rw.p0) || 0}/P1=${Number(rw.p1) || 0}/P2=${Number(rw.p2) || 0}/P3=${Number(rw.p3) || 0}）：${summary}`,
          '请逐条核实并修复上述 P0–P2 阻断项并补齐回归验证；P3 仅作已知后续参考，不作为阻塞项。',
        );
      } else if (run.role === 'review' && n.lastCodeRework) {
        const rw = n.lastCodeRework;
        const summary = rw.summary ? verificationTail(String(rw.summary)).slice(0, 1200) : '（上一轮未附具体阻断文本）';
        lines.push(
          `上一轮独立代码审阅阻断摘要（上一轮受审提交 ${rw.head || '未知'}，当前待审提交 ${n.commit || '未知'}，P0=${Number(rw.p0) || 0}/P1=${Number(rw.p1) || 0}/P2=${Number(rw.p2) || 0}/P3=${Number(rw.p3) || 0}）：${summary}`,
          '复审要求：独立核对原 P0–P2 阻断项在当前待审提交是否已真实闭环及新改动是否引入新 P0–P2；同提交/同证据条件下已闭环项不得重复追加阻断，P3 只记已知后续不阻塞合并，回执 detail.head 必须填写本次实际审阅的提交 SHA。',
        );
      }
    } catch { /* 审阅返工提示拼装异常静默降级 */ }
    if (run.role === 'dev' && n.tests?.exitCode !== 0) {
      try {
        const rawTail = typeof n.tests?.tail === 'string' ? n.tests.tail : '';
        const cmdMatch = rawTail.match(/^\[verify\]\s+([^\r\n(]+)/);
        const verifyCmd = String(n.tests?.command || cmdMatch?.[1] || 'tests').trim();
        const skipped = (design || n.designStatus === 'not-run')
          ? '；未执行项：designVerify: not-run（因前置单测未通过未执行）'
          : '';
        lines.push(`上次验证摘要：command=${verifyCmd} commit=${n.commit || 'unknown'} tests=failed(exit=${n.tests.exitCode}${n.tests.timedOut ? ', timeout' : ''}${n.tests.signal ? `, signal=${n.tests.signal}` : ''})${skipped}`);
      } catch { /* 验证摘要拼装异常静默降级 */ }
      if (n.tests?.tail != null) lines.push(`上次验证失败输出（已脱敏，最多 2000 字符）：\n${verificationTail(n.tests.tail)}`);
    }
    if (run.role === 'dev' && declaredArtifacts(node).length) lines.push(
      `产物落盘（强制）：本节点交付产物 ${declaredArtifacts(node).join('、')} 必须落在主 checkout（${root.project}）的同名相对路径，而不是 worktree。worktree 内构建的要拷回主 checkout 并核验存在；有 .sha256 的必须一致。`,
      '交付证据（产物路径/大小/sha256）写进 PR 描述，并在回执 detail 里加 "artifacts":[产物相对路径]。收口会核验主 checkout，缺失或校验和不一致则不收口。',
    );
    if (run.role === 'dev' && n.artifactIssue) lines.push(`上次收口校验未通过：${describeArtifactProblems(n.artifactIssue.problems || [])}。本次只重做交付步骤（把产物落到主 checkout 并核验），不要重跑开发。`);
    return lines.join('\n');
  };

  const roleBumpOf = (n, role) => {
    const key = role === 'review' ? 'review' : 'dev';
    if (n?.tierBumpByRole && typeof n.tierBumpByRole === 'object') {
      return Math.max(0, Number(n.tierBumpByRole[key]) || 0);
    }
    // 向后兼容旧单值 tierBump：只归属原 approachRole（未记录时归 dev），避免开发升档泄漏到独立审阅。
    const legacyRole = n?.approachRole || 'dev';
    return legacyRole === key ? Math.max(0, Number(n?.tierBump) || 0) : 0;
  };
  const tierOf = (root, id, role, n, st = null, { bumpOverride = null } = {}) => {
    const node = root.nodes.find(x => x.id === id) || {};
    const bump = bumpOverride != null ? bumpOverride : roleBumpOf(n, role);
    if (isIntegrationReview(node)) {
      const facts = {
        approachChanges: st?.approachChanges || root.publish?.approachChanges || [],
      };
      return nodeTier(node, role, { bump, plan: root, chainFacts: facts });
    }
    return nodeTier(node, role, { bump });
  };
  const roleTarget = (n, role) => n.roleTargets?.[role] || (!n.approachRole || n.approachRole === role ? n : {});
  const approachRun = (root, id, run, n, st = null) => {
    const role = run.role || 'dev';
    const target = roleTarget(n, role);
    return {
      ...run,
      tier: run.tier || tierOf(root, id, role, n, st),
      platform: run.hub?.dispatchTarget?.platform || run.platform || target.platform,
      agent: run.hub?.dispatchTarget?.agent || run.agent || target.agent,
    };
  };
  // 换打法留痕：按角色隔离 tierBumpByRole 与跨平台目标，避免开发升档/模型泄漏给独立审阅。
  const applyApproach = (root, st, id, approach, generation, role = 'dev', fallbackCategory = null, { alreadyBumped = 0 } = {}) => {
    const n = st.nodes[id];
    const roleKey = role === 'review' ? 'review' : 'dev';
    const prev = roleTarget(n, roleKey);
    const next = {
      model: approach.model ?? prev.model ?? null,
      ...(approach.platform || prev.platform ? { platform: approach.platform || prev.platform } : {}),
      ...(approach.agent || prev.agent ? { agent: approach.agent || prev.agent } : {}),
    };
    n.roleTargets = { ...(n.roleTargets || {}), [roleKey]: next };
    n.approachRole ||= roleKey;
    if (roleKey === 'dev') {
      n.model = next.model;
      if (next.platform) n.platform = next.platform;
      if (next.agent) n.agent = next.agent;
    }
    const bumpDelta = Math.max(0, Number(approach.tierBump) || 0);
    // 同代已通过轻模型二轮返工提前升过一档（light -> standard）时，换打法不重复再叠加 +1 跳进 heavy。
    const appliedBump = Math.max(0, bumpDelta - Math.max(0, Number(alreadyBumped) || 0));
    const prevDev = roleBumpOf(n, 'dev');
    const prevReview = roleBumpOf(n, 'review');
    n.tierBumpByRole = {
      dev: prevDev + (roleKey === 'dev' ? appliedBump : 0),
      review: prevReview + (roleKey === 'review' ? appliedBump : 0),
    };
    if (roleKey === 'dev') n.tierBump = n.tierBumpByRole.dev;
    const failureCategory = approach.failureCategory || fallbackCategory || 'unknown';
    st.approachChanges.push({
      nodeId: id, generation, role: roleKey, reason: approach.reason, model: approach.model ?? null,
      tier: tierOf(root, id, roleKey, n, st),
      tierBump: bumpDelta,
      failureCategory,
      ...(approach.strategy ? { strategy: approach.strategy } : {}),
      ...(approach.platform ? { platform: approach.platform } : {}),
      ...(approach.agent ? { agent: approach.agent } : {}),
    });
  };

  async function send(root, st, id, run) {
    const n = st.nodes[id];
    n.tier = tierOf(root, id, run.role, n, st);
    const target = roleTarget(n, run.role);
    const pendingChange = run.attemptReason === 'change-approach'
      ? st.approachChanges.findLast(change => change.nodeId === id
        && change.generation === run.generation && (!change.role || change.role === run.role))
      : null;
    let dispatchMeta = null;
    const res = await hub.dispatch({
      run, slot: n.slot, worktree: rt.slotPath(n.slot), branch: n.branch,
      expectedAdvanceId: run.expectedAdvanceId, model: target.model ?? null, tier: n.tier,
      ...(target.platform ? { platform: target.platform } : {}),
      ...(target.agent ? { agent: target.agent } : {}),
      ...(pendingChange ? { tierBumped: Boolean(pendingChange.tierBump > 0) } : {}),
      prompt: prompt(root, id, run, n, pendingChange),
      saveRoute: dispatchRoute => store.updateRun(run.runId, { hub: { dispatchRoute } }),
      onDispatchMeta: meta => { dispatchMeta = meta; },
    });
    observedHubStates.set(run.runId, { status: 'queued', queueReason: null });
    if (res.actualTier) n.tier = res.actualTier;
    if (run.attemptReason === 'change-approach' || target.platform) {
      const actual = res.target || (res.reason ? { platform: null, agent: null, model: null } : null);
      if (actual) {
        const change = pendingChange || st.approachChanges.findLast(change => change.nodeId === id
          && change.generation === run.generation && (!change.role || change.role === run.role));
        const reason = res.reason || change?.reason;
        if (run.role === 'dev') Object.assign(n, actual, { approachReason: reason });
        n.roleTargets = { ...n.roleTargets, [run.role]: res.reason ? {} : actual };
        if (change && run.attemptReason === 'change-approach') Object.assign(change, actual, { reason, ...(res.actualTier ? { tier: res.actualTier } : {}) });
        persist(root, st);
      }
    }
    store.updateRun(run.runId, { hub: {
      hubRunId: res.hubRunId,
      ...(res.actualTier ? { actualTier: res.actualTier } : {}),
      ...(res.tierFallback ? { tierFallback: res.tierFallback } : {}),
      ...(res.target ? { dispatchTarget: res.target } : {}),
      ...(dispatchMeta ? { dispatchMeta } : {}),
    } });
  }
  async function start(root, st, id, run, slot, { prepare }) {
    assertNodeDesignSnapshot(root, root.nodes.find(node => node.id === id));
    const n = st.nodes[id]; n.slot = slot;
    if (prepare) {
      n.prepareBase = (await rt.prepare({ slot, nodeId: id, branch: n.branch, base: baseRef })).baseCommit;
      // 在 claim/派发前先把冻结 base 写入服务端 root run，崩溃恢复不依赖 slot 状态。
      persist(root, st);
    }
    const claimed = store.claim(run.runId, { slot });
    if (run.role === 'review') {
      n.codeReviewAccepted = false; n.codeReviewStatus = 'pending';
      n.codeReviewEvidence = { source: 'independent-review', runId: claimed.runId, commit: n.commit, generation: claimed.generation, attempt: claimed.attempt, status: 'pending' };
    }
    await send(root, st, id, claimed);
  }

  const recordReceiptDiag = (st, id, run, hubResult, evaluations) => {
    try {
      const diag = buildReceiptDiag({ run, hubResult, evaluations, at: now() });
      if (st.nodes[id]) st.nodes[id].lastReceiptDiag = diag;
      if (run?.runId) store.updateRun(run.runId, { hub: { receiptDiag: diag } });
      return diag;
    } catch {
      const fallback = {
        at: now(), hubRunId: run?.hub?.hubRunId ?? null, hubRun: run?.hub?.hubRun ?? null,
        hubState: 'unknown', receiptCount: 0, category: 'unknown', reason: 'diag-exception', sample: '',
      };
      try { if (st.nodes[id]) st.nodes[id].lastReceiptDiag = fallback; } catch { /* ignore */ }
      try { if (run?.runId) store.updateRun(run.runId, { hub: { receiptDiag: fallback } }); } catch { /* ignore */ }
      return fallback;
    }
  };

  async function releaseNodeSlot(root, st, id) {
    const n = st.nodes[id]; if (n.slot == null) return true;
    if (verifications.has(id) && !verifications.get(id).done) return false;
    for (const role of ['dev', 'review']) {
      const run = await latest(root, id, role);
      if (!run || run.slot !== n.slot) continue;
      // fail closed：unknown 槽位只能走经核验的 slot-release，不得经普通释放放行或取消。
      if (run.status === 'unknown') return false;
      // fail closed：存活 run 若从未拿到 hubRunId（send 未成功），无法证明 Hub 侧终态，不得放槽位。
      if (!isTerminal(run.status) && !run.hub?.hubRunId) return false;
      if (!run.hub?.hubRunId) continue;
      // slot-release 前置：该槽位最近 Hub run 必须已终态；执行前再查一次。
      const hubRun = await hub.getRun(run.hub.hubRunId);
      if (!HUB_TERMINAL.has(hubRun.status)) return false;
      if (n.waiting?.runId === run.runId && cardNumber(hubRun.hubRun)) n.waiting.hubRunId = hubRun.hubRun;
      // Hub 已终态但 store 里这条 run 还非终态（回执丢了/没收下）：先照回执收敛，收不动就带原因取消。
      // 否则 store.claim 与 usedSlots 都按「非终态 run」算占用，槽位看着空了却拿不回来（2026-11-19 device-binding）。
      if (!isTerminal(run.status)) {
        let rawReceipts = [];
        let receiptReadFailed = false;
        try { rawReceipts = Array.isArray(hubRun.receipts) ? hubRun.receipts : []; }
        catch { rawReceipts = []; receiptReadFailed = true; }
        const evaluations = [];
        for (const receipt of rawReceipts) {
          try { evaluations.push({ receipt, decision: store.advance(run.runId, receipt) }); }
          catch (error) { evaluations.push({ receipt, error }); }
        }
        const currentRun = store.getRun(run.runId);
        if (!isTerminal(currentRun.status)) {
          recordReceiptDiag(st, id, currentRun, receiptReadFailed ? hubRun : { ...hubRun, receipts: rawReceipts }, evaluations);
          store.cancel(run.runId, { reason: 'hub-terminal-slot-release' });
        }
      }
    }
    const last = await latest(root, id, 'dev');
    await wip.releaseSlotWorktree(rt, { slot: n.slot, nodeId: id, attempt: last?.attempt || 1 });
    n.slot = null; return true;
  }

  async function gate(root, st, id, reason, role = null) {
    const n = st.nodes[id];
    n.gatedRole = role === 'review' ? 'review' : role === 'dev' ? 'dev' : (n.state === 'review' ? 'review' : 'dev');
    n.state = 'gated'; n.todo = null; n.gateReason = reason; n.gateAt = now();
    await releaseNodeSlot(root, st, id);
  }

  const REPAIRABLE_RECEIPT_DIAG = new Set(['no-receipt', 'malformed-receipt', 'advance-id-mismatch', 'attempt-mismatch', 'id-mismatch']);
  const NON_LOGIC_FAILURE_REASONS = new Set(['no-valid-advance', 'quarantine', 'cancelled']);

  async function hasCompletedBusinessWork(id, n, run, hubResult, diag) {
    if (!diag || !REPAIRABLE_RECEIPT_DIAG.has(diag.category)) return false;
    if (hubResult?.businessCompleted === true || hubResult?.delivered === true) return true;
    if (run?.role === 'dev') {
      // 仅 Hub 正常完成（done）时才允许据工作区提交/脏改动进入纯回执补修；cancelled/failed 可能是改到一半中断的半成品。
      if (hubResult?.status !== 'done') return false;
      if (n.slot != null && typeof rt.git === 'function' && n.prepareBase) {
        const base = n.commit || n.prepareBase;
        const countRaw = String(await rt.git(rt.slotPath(n.slot), ['rev-list', '--count', `${base}..HEAD`]).catch(() => '') || '').trim();
        if (Number(countRaw) > 0) return true;
      }
      if (n.slot != null && typeof rt.dirty === 'function') {
        if ((await rt.dirty(n.slot).catch(() => false)) === true) return true;
      }
      return false;
    }
    if (run?.role === 'review') {
      // 审阅轮产出过非空回执但格式/编号坏了（区别于无回执的空白结束），视为已完成审阅仅需格式补修。
      return hubResult?.status === 'done' && diag.category !== 'no-receipt';
    }
    return false;
  }

  // 失败计数：累计 3 次先换打法（保存 WIP、换模型），换打法后仍满 3 次才 gate。
  // 满次判定按有效失败次数（waiting 班与有界 receipt-repair 不烧预算，#455/#1655）；attempt 编号仍单调递增。
  async function failure(root, st, id, run, reason, { newSlot = false, failureDetail = null } = {}) {
    const n = st.nodes[id];
    const role = run?.role === 'review' ? 'review' : 'dev';
    const attempt = effectiveAttempt(await readRuns(), run);
    const isReworkFailure = reason === 'outcome:rework' || reason === 'design-deviation';
    const reworkKey = `${role}:${run?.generation || 1}`;
    if (isReworkFailure) {
      n.reworkCountByGen = { ...(n.reworkCountByGen || {}), [reworkKey]: (Number(n.reworkCountByGen?.[reworkKey]) || 0) + 1 };
    }
    const reworkCount = Number(n.reworkCountByGen?.[reworkKey]) || 0;
    const detail = failureDetail ?? run?.appliedAdvance?.result?.detail ?? null;
    // 只认本次 run 自己那次验证的结果：上一轮遗留的 n.tests 不得把本轮失败误归瞬态。
    const failedTests = n.tests?.exitCode !== 0 && n.testsRunId === run?.runId ? n.tests : null;
    // Spec §2.4：结构化瞬态字段（verifyResult/timedOut/signal/exitCode）端到端透传给分流。
    const structuredFailure = { verifyResult: failedTests, timedOut: failedTests?.timedOut, signal: failedTests?.signal, exitCode: failedTests?.exitCode };
    if (attempt >= MAX_ATTEMPTS && run.generation > 1) return gate(root, st, id, reason, role);
    if (attempt >= MAX_ATTEMPTS) {
      const failureCategory = classifyFailure({
        failureCategory: detail?.failureCategory ?? detail?.category,
        reason,
        detail,
        lastError: n.lastError,
        tests: failedTests,
        receiptDiag: n.lastReceiptDiag ?? run?.hub?.receiptDiag,
        ...structuredFailure,
      });
      const alreadyBumped = n.earlyStepUpByRole?.[role]?.generation === run.generation ? 1 : 0;
      const extraBump = canBumpTierForFailure(failureCategory) ? Math.max(0, 1 - alreadyBumped) : 0;
      const nextBump = roleBumpOf(n, role) + extraBump;
      const approach = await chooseApproach({
        nodeId: id,
        run: { ...approachRun(root, id, run, n, st), failureCategory, failureReason: reason },
        failureCategory,
        failure: { reason, detail, lastError: n.lastError, tests: failedTests, receiptDiag: n.lastReceiptDiag ?? run?.hub?.receiptDiag, ...structuredFailure },
        nextTier: tierOf(root, id, role, n, st, { bumpOverride: nextBump }),
      });
      if (n.slot != null) await wip.saveWip(rt, { slot: n.slot, nodeId: id, attempt: run.attempt });
      applyApproach(root, st, id, approach, run.generation + 1, role, failureCategory, { alreadyBumped });
      n.todo = { kind: 'retry', reason: 'change-approach', newSlot, role };
    } else {
      // #1655：light 档进入第 2 轮逻辑/审阅打回返工时按原因自动阶梯升一档（light -> standard），
      // 严格排除外部/测试基线/瞬态超时与信号终止，封顶 heavy、不破 standard/heavy 既有契约。
      const reasonStr = String(reason || '');
      const isLogicRework = !NON_LOGIC_FAILURE_REASONS.has(reasonStr) && !reasonStr.startsWith('waiting-unverifiable:');
      const currentTier = tierOf(root, id, role, n, st);
      if (isLogicRework && currentTier === 'light') {
        const failureCategory = classifyFailure({
          failureCategory: detail?.failureCategory ?? detail?.category,
          reason,
          detail,
          lastError: n.lastError,
          tests: failedTests,
          receiptDiag: n.lastReceiptDiag ?? run?.hub?.receiptDiag,
          ...structuredFailure,
        });
        if (shouldEarlyStepUpLightTier({
          currentTier,
          failureCategory,
          effectiveAttempt: attempt,
          reworkCount,
          ...structuredFailure,
          detail,
          receiptDiag: n.lastReceiptDiag ?? run?.hub?.receiptDiag,
        })) {
          const prevDev = roleBumpOf(n, 'dev');
          const prevReview = roleBumpOf(n, 'review');
          n.tierBumpByRole = {
            dev: prevDev + (role === 'dev' ? 1 : 0),
            review: prevReview + (role === 'review' ? 1 : 0),
          };
          if (role === 'dev') n.tierBump = n.tierBumpByRole.dev;
          n.earlyStepUpByRole = {
            ...(n.earlyStepUpByRole || {}),
            [role]: {
              generation: run.generation,
              attempt,
              from: 'light',
              to: tierOf(root, id, role, n, st),
              failureCategory,
              reason,
              at: now(),
            },
          };
        }
      }
      n.todo = { kind: 'retry', reason, newSlot, role };
    }
    n.state = role;
  }

  const designEvidenceCurrent = (root, id, n) => {
    const node = root.nodes.find(item => item.id === id);
    if (!node?.contract?.design) return true;
    const evidence = n.designEvidence;
    // 只要求证据身份与当前 commit/设计基线一致；checks 结果只记录，不阻断。
    return Boolean(evidence && root.designBaseline
      && evidence.commit === n.commit && evidence.designDigest === root.designBaseline.designDigest
      && evidence.contractDigest === designContractDigest({ designDigest: root.designBaseline.designDigest, contract: node.contract.design }));
  };
  const designDeviation = (root, id, n) => {
    const node = root.nodes.find(item => item.id === id);
    if (!node?.contract?.design || !designEvidenceCurrent(root, id, n)) return false;
    const evidence = n.designEvidence;
    return (Array.isArray(evidence.checks) && evidence.checks.some(check => check.ok === false)) || (Array.isArray(evidence.knownDeviations) && evidence.knownDeviations.length > 0);
  };

  const applyVerification = (root, id, n, ver) => {
    const node = root.nodes.find(item => item.id === id);
    const design = node?.contract?.design;
    n.tests = ver.tests ?? null;
    if (!design) {
      n.designEvidence = null; n.designEvidenceIdentity = null;
      n.designConformance = null; n.designStatus = 'not-required'; n.designEvidenceState = 'not-required';
    } else {
      const evidence = ver.designEvidence ? mapKnownDeviations({ root, node, evidence: ver.designEvidence }) : null;
      n.designEvidence = evidence;
      n.designEvidenceIdentity = ver.designEvidenceIdentity || (evidence ? {
        source: 'publisher.verify', commit: evidence.commit, designDigest: evidence.designDigest,
        contractDigest: evidence.contractDigest, status: ver.designStatus || null,
      } : null);
      const skippedByTests = !evidence && (ver.designStatus === 'not-run' || (ver.tests && ver.tests.exitCode !== 0));
      n.designStatus = ver.designStatus || (skippedByTests ? 'not-run' : evidence ? 'unconfirmed' : 'missing');
      const deviation = n.designStatus === 'deviation' || evidence?.verifierOk === false
        || (Array.isArray(evidence?.checks) && evidence.checks.some(check => check.ok === false))
        || (Array.isArray(evidence?.knownDeviations) && evidence.knownDeviations.length > 0);
      const current = Boolean(evidence && designEvidenceCurrent(root, id, n));
      n.designConformance = Boolean(current && !deviation && ver.designConformance === true);
      n.designEvidenceState = !evidence ? (n.designStatus === 'not-run' ? 'not-run' : 'missing') : !current ? 'stale' : deviation ? 'deviation' : n.designConformance ? 'pass' : 'unconfirmed';
    }
    if (ver.designEvidenceWarning) n.warnings = { ...(n.warnings || {}), designEvidence: ver.designEvidenceWarning };
  };

  async function advanceVerification(root, st, id) {
    const n = st.nodes[id]; const verifying = n.verifying;
    if (!verifying) return;
    // Keep prior verification infrastructure error visible across async re-launch/queue ticks so trackPersistentErrors & dag-stall still converge.
    if (verifying.lastError) n.lastError = verifying.lastError;
    // Spec §2.4：瞬态超时的同 commit 完整复跑走同一验证邮箱与同一参数（同验证档、同 commit），绝不以单测通过替代整档通过。
    const launchVerify = task => {
      // Background work only fills this mailbox; persisted node state has one writer (tick).
      void (async () => {
        try {
          // Spec §2.3：按 union(声明文件, 实际改动文件) 最高风险定档后整体传入；实际清单来自 commitPr 回传。
          // 旧调用方/夹具未回传 changedFiles 时不预判档，由 publisher verify 从 git 现取，绝不允许仅按声明降档。
          const spec = root.nodes.find(item => item.id === id);
          const declaredFiles = Array.isArray(spec?.contract?.files) ? spec.contract.files : [];
          const actualChangedFiles = Array.isArray(n.actualChangedFiles) ? n.actualChangedFiles : null;
          let verifyBudget = null;
          if (actualChangedFiles) {
            const budgetWorktree = rt.slotPath(n.slot);
            let packageJson = null;
            try { packageJson = JSON.parse(readFileSync(path.join(budgetWorktree, 'package.json'), 'utf8')); } catch { packageJson = null; }
            verifyBudget = resolveVerifyBudget({ declaredFiles, actualChangedFiles, packageJson, repoRoot: budgetWorktree });
          }
          task.result = await publisher.verify({ nodeId: id, slot: n.slot, branch: n.branch, worktree: rt.slotPath(n.slot), runId: root.runId, base: n.prepareBase, commit: verifying.commit, declaredFiles,
            ...(actualChangedFiles ? { changedFiles: actualChangedFiles, verifyBudget } : {}) });
        }
        catch (error) { task.failed = true; task.error = error; }
        finally {
          task.done = true;
          if (task.notify) { try { onVerifySettled?.({ rootRunId: root.runId, nodeId: id }); } catch { /* 唤醒回调失败由轮询兜底 */ } }
        }
      })();
    };
    let task = verifications.get(id);
    if (!task) {
      const rerun = n.verifyRerun && n.verifyRerun.commit === String(verifying.commit ?? '') && n.verifyRerun.ok == null ? n.verifyRerun : null;
      if (rerun && verifying.rerunStarted) {
        // 复跑已启动但结果不可用：不再启动，按首次瞬态结果记为复跑中断。
        n.verifyRerun = { ...rerun, interrupted: true };
        task = { done: true, notify: false, result: {
          ok: false, interrupted: true, verifyTier: rerun.verifyTier, command: rerun.command,
          tests: { exitCode: rerun.firstExitCode, timedOut: rerun.reason.startsWith('timeout'), signal: rerun.signal, tail: '瞬态复跑中断或验证设施失败，不再重复执行' },
        } };
        verifications.set(id, task);
      } else {
        const limit = mem?.monitor?.level === 'critical' || mem?.phase === 'degraded' ? 1 : 2;
        if ([...verifications.values()].filter(item => !item.done).length >= limit) return;
        task = { done: false, notify: false }; verifications.set(id, task);
        // 先落盘启动标记再启动，重启后才能区分「已启动」与「仅登记」。
        if (rerun) { verifying.rerunStarted = true; persist(root, st); }
        launchVerify(task);
      }
    }
    await Promise.resolve();
    if (!task.done) { task.notify = true; return; }
    if (task.failed) {
      verifications.delete(id);
      const error = task.error ?? new Error('验证设施失败（未提供错误信息）');
      verifying.lastError = msg(error);
      throw error;
    }
    n.lastError = null;
    const ver = task.result;
    applyVerification(root, id, n, ver);
    n.testsRunId = verifying.runId ?? (await latest(root, id, 'dev'))?.runId;
    if (!ver.interrupted) recordVerifyTelemetryEntry(root, id, ver);
    if (ver.slotStateChanged) {
      delete n.verifyEvidence; // 槽位变动即作废：旧 commit 摘要不得再进后续审阅。
      n.state = 'blocked'; n.blockedRole = 'dev'; n.blockedReason = 'verify-changed-slot';
      await releaseNodeSlot(root, st, id);
    } else if (!ver.ok) {
      delete n.verifyEvidence; // 验证未通过：不得以旧摘要作为审阅依据。
      // Spec §2.4：验证回执明确为瞬态超时或信号终止（timedOut===true || Boolean(signal)，严格口径、不扩大到普通 exitCode）时，
      // 在消耗模型重试/换打法前，对同一 commit 无模型完整复跑目标验证档至多 1 次；复跑通过直接放行，仍失败交回正常重试/换打法。
      const tests = ver.tests || null;
      const transient = Boolean(tests) && isTransientFailure({ timedOut: tests.timedOut, signal: tests.signal });
      const rerunRecord = n.verifyRerun && n.verifyRerun.commit === String(verifying.commit ?? '') ? n.verifyRerun : null;
      delete verifying.rerunStarted;
      if (transient && !(rerunRecord && rerunRecord.rerunCount >= 1)) {
        n.verifyRerun = {
          commit: String(verifying.commit ?? ''),
          reason: tests.timedOut === true ? (tests.signal ? 'timeout+signal' : 'timeout') : 'signal',
          signal: typeof tests.signal === 'string' && tests.signal.trim() ? tests.signal : null,
          verifyTier: ver.verifyTier != null ? String(ver.verifyTier) : null,
          command: ver.command != null ? String(ver.command) : null,
          rerunCount: (rerunRecord?.rerunCount || 0) + 1,
          firstExitCode: tests.exitCode ?? null,
          triggeredAt: now(),
          completedAt: null,
          ok: null,
        };
        log(`[dag] 节点 ${id} 验证瞬态失败（${n.verifyRerun.reason}，commit=${n.verifyRerun.commit || 'unknown'}）：同 commit 发起 1 次无模型目标验证档完整复跑`);
        persist(root, st);
        verifications.delete(id);
        // 递归深度 ≤1：verifyRerun 已随节点落盘，同 commit 第二次进入必然命中 rerunCount>=1 守卫，永不循环复跑。
        return advanceVerification(root, st, id);
      }
      if (rerunRecord && rerunRecord.ok == null) {
        n.verifyRerun = {
          ...rerunRecord, completedAt: now(), ok: false,
          rerunExitCode: tests?.exitCode ?? null,
          rerunTimedOut: tests?.timedOut === true,
          rerunSignal: typeof tests?.signal === 'string' && tests.signal.trim() ? tests.signal : null,
        };
        log(`[dag] 节点 ${id} 瞬态复跑仍失败（commit=${rerunRecord.commit || 'unknown'}）：交回正常重试/换打法流程`);
      }
      await failure(root, st, id, (verifying.runId && store.getRun(verifying.runId)) || await latest(root, id, 'dev'), 'verify-failed');
      delete n.rebasedTo;
    } else {
      // Spec §2.4：若本次通过来自瞬态复跑，如实收口复跑轨迹（ok:true），模型重试零消耗。
      const pendingRerun = n.verifyRerun && n.verifyRerun.commit === String(verifying.commit ?? '') && n.verifyRerun.ok == null ? n.verifyRerun : null;
      if (pendingRerun) {
        n.verifyRerun = { ...pendingRerun, completedAt: now(), ok: true, rerunExitCode: ver.tests?.exitCode ?? null };
        log(`[dag] 节点 ${id} 瞬态复跑通过（commit=${pendingRerun.commit || 'unknown'}，${pendingRerun.verifyTier || '默认档'}）：验证通过，不消耗模型重试`);
      }
      // Spec §2.3：验证通过后把六项摘要绑定到被验证 commit 持久化在节点状态；commit 变化必须重新绑定，绝不复用旧摘要。
      const commit = String(verifying.commit ?? '');
      n.verifyEvidence = {
        commit,
        verifyTier: ver.verifyTier != null ? String(ver.verifyTier) : null,
        command: ver.command != null ? String(ver.command) : null,
        envContractDigest: ver.envContractDigest != null ? String(ver.envContractDigest) : null,
        changedFiles: Array.isArray(ver.changedFiles) ? [...new Set(ver.changedFiles.map(normalizeProjectPath))].sort() : [],
        verifiedAt: ver.verifiedAt != null ? String(ver.verifiedAt) : null,
        ...(Array.isArray(ver.excludedBrowserSuites) && ver.excludedBrowserSuites.length ? { excludedBrowserSuites: ver.excludedBrowserSuites } : {}),
        verifiedSummary: ver.verifiedSummary
          || (ver.verifyTier ? formatVerifiedSummary({ commit, verifyTier: ver.verifyTier, command: ver.command, changedFiles: ver.changedFiles, envContractDigest: ver.envContractDigest, verifiedAt: ver.verifiedAt, excludedBrowserSuites: ver.excludedBrowserSuites }) : null),
        cached: ver.cached === true,
      };
      if (verifying.after === 'review') delete n.lastOwnerDecision;
      n.state = 'review'; n.todo = verifying.after === 'merge' ? null : { kind: 'review' };
      if (verifying.after === 'merge') delete n.rebasedTo;
    }
    delete n.verifying; verifications.delete(id);
    if (ver.ok && !ver.slotStateChanged && verifying.after === 'merge') return onDone(root, st, id, await latest(root, id, 'review'));
  }

  // 保持 n.state 为既有枚举（dev/review），避免未改前端/移动端把未知 state 渲染为「未知状态」；靠持久化 n.verifying 标记与重启恢复。
  async function verifyNode(root, st, id, run, after = 'review') {
    const n = st.nodes[id];
    n.todo = null;
    n.verifying = { runId: run?.runId ?? null, commit: n.commit, after, startedAt: now() };
    persist(root, st);
    return advanceVerification(root, st, id);
  }

  const recordDesignRework = (id, n, reviewRun) => {
    const evidence = n.designEvidence || {};
    n.reworkRecords ||= [];
    n.reworkRecords.push({
      reason: 'design-deviation', at: now(), commit: n.commit, reviewRunId: reviewRun.runId,
      codeReviewAccepted: n.codeReviewAccepted === true, designConformance: false,
      failedChecks: (evidence.checks || []).filter(check => check.ok === false).map(check => ({ surfaceId: check.surfaceId, kind: check.kind, id: check.id })),
      knownDeviations: evidence.knownDeviations || [],
    });
  };

  // 产物未落主 checkout：节点转 blocked（blocked/gated 本就唤醒调度会话），保留 PR 不合并；
  // 调度会话 revive 后以新 attempt 只重做交付步骤。校验本身失败同样走这里，绝不误标 done。
  async function blockForArtifacts(root, st, id, problems) {
    const n = st.nodes[id];
    n.state = 'blocked'; n.blockedRole = 'dev'; n.blockedReason = 'artifact-missing'; n.todo = null;
    n.artifactIssue = { problems, at: now() };
    n.lastError = `产物未落主 checkout，不收口：${describeArtifactProblems(problems)}`;
    await releaseNodeSlot(root, st, id);
  }

  // dueAt 解析：接受 epoch 毫秒或可被 Date.parse 的字符串（ISO / YYYY-MM-DD）；解析不出返回 null。
  const parseDueAt = value => {
    const ms = typeof value === 'number' && Number.isFinite(value) ? value
      : typeof value === 'string' && value.trim() ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? { ms, iso: new Date(ms).toISOString() } : null;
  };

  // 节点关联卡片结案（#713）：DAG worker 发的卡带 lane=dag-<nodeId>；节点验收/取消/被 revive 接手后，
  // 同 lane 残留的 open/decided 卡必须结案，不得永久挂着「等待后续执行」误导主人。
  // 项目归属双保险：card.project / card.rule 与原项目不符时不关（不同项目可能有同名节点）。
  const laneCardsOf = (list, root, id, states = ['open', 'decided']) => {
    const lane = `dag-${id}`;
    const projectName = path.basename(root.project || '');
    return (Array.isArray(list) ? list : []).filter(card => card?.lane === lane && (!states || states.includes(card.state))
      && (!card.project || !root.project || card.project === root.project)
      && (!card.rule || !projectName || String(card.rule).includes(projectName)));
  };
  async function closeLaneCards(root, id, reason) {
    if (!cards) return;
    for (const card of laneCardsOf(await cards.list(), root, id)) {
      await cards.resolve(card.id, reason);
      log(`[dag] 节点 ${id} 关联卡片 #${card.id} 已结案（${reason}）`);
    }
  }

  // dev 回执 waiting（#455）：worker 如实报告「窗口未满/到期时间」，节点转 waiting——不计失败、
  // 不烧 attempt 预算、不 gate；槽位照常释放（releaseSlotWorktree 自带 WIP 保全，fail closed）。
  // 到期由 reviewWaiting 自动复活；缺 dueAt 的等待不自动复活，靠进度唤醒交给调度会话接手。
  async function parkWaiting(root, st, id, run, { patchWait = false } = {}) {
    const n = st.nodes[id];
    const detail = run.appliedAdvance?.result?.detail || {};
    const at = now();
    if (patchWait) {
      const count = key => (Number.isFinite(Number(detail[key])) ? Number(detail[key]) : 0);
      const isCommitSha = value => /^[0-9a-f]{7,64}$/i.test(String(value || '').trim());
      const detailHead = detail.head ? String(detail.head).trim().slice(0, 80) : null;
      const reviewedBase = n.prepareBase || detailHead;
      let anchorMainSha = (isCommitSha(n.prepareBase) ? String(n.prepareBase).trim() : null)
        || (isCommitSha(detailHead) ? detailHead : null)
        || reviewedBase;
      if (!isCommitSha(anchorMainSha) && typeof rt?.git === 'function' && rt.project) {
        const localHead = String(await rt.git(rt.project, ['rev-parse', baseRef]).catch(() => '') || '').trim();
        if (localHead) anchorMainSha = localHead;
      }
      n.state = 'waiting'; n.todo = null;
      n.blockedRole = null; n.blockedReason = null;
      n.waiting = {
        role: run.role, runId: run.runId, generation: run.generation, attempt: run.attempt,
        anchor: 'upstream',
        reviewedBase,
        anchorMainSha,
        head: detailHead || reviewedBase,
        patches: [],
        patchWait: true,
        parkedAt: at,
        unregisteredGraceMs: patchWaitGraceMs,
        graceDueAtMs: at + patchWaitGraceMs,
        checkedAt: at,
        p0: count('p0'), p1: count('p1'), p2: count('p2'), p3: count('p3'),
        statusReason: `尚未登记修复 PR（patches 为空）：${patchRegisterGuidance(root.runId)}`,
        dueAt: null, reportedDueAtMs: null, dueAtMs: null, needsReview: false, stallCount: 0, escalated: false,
        reason: String(detail.reason ?? detail.tests ?? '').slice(0, 300) || null, at,
      };
      parkedThisTick.add(id);
      log(`[dag] 整合审阅节点 ${id} 进入补丁等待（审阅基线 ${reviewedBase || '未知'}，锚点 ${anchorMainSha || '未知'}，patches:[]）：${n.waiting.statusReason}`);
      await releaseNodeSlot(root, st, id);
      return;
    }
    const due = parseDueAt(detail.dueAt);
    // 复审 P2-1 两道闸（常数见模块顶部注释）：
    // 1) 过去的 dueAt 冷却到 now+WAIT_MIN_PARK_MS，不同 tick 立即复活；
    // 2) 「dueAt 未推进」（报告到期时间不晚于上一次停靠）连续满 WAIT_STALL_LIMIT 次 → 转调度会话接手，
    //    不再排自动复活（dueAtMs=null，由 waiting 无复活计划的进度唤醒 + dag-stall dormant 兜底叫醒）。
    const prev = n.waitHistory?.at(-1);
    const unadvanced = Boolean(due && prev && Number.isFinite(prev.reportedDueAtMs) && due.ms <= prev.reportedDueAtMs);
    const stallCount = unadvanced ? (prev.stallCount || 0) + 1 : 0;
    const escalated = Boolean(due) && stallCount >= WAIT_STALL_LIMIT;
    const dueAtMs = !due || escalated ? null : due.ms > at ? due.ms : at + WAIT_MIN_PARK_MS;
    // 两种需要人核实的等待（控制器自己判断不了阻塞条件，靠 dag-stall 巡检 15 分钟后叫醒调度会话）：
    // 1) 报告到期时间在回执落地时已经过去（2026-12-04 整合审阅事故：静默冷却 4 小时靠主人肉眼发现）；
    // 2) 到期时间距今超过 WAIT_MIN_PARK_MS 的远期停靠（#711：远期 dueAt + 不可核验理由会静默拖住整条链）。
    const needsReview = Boolean(due && (due.ms <= at || due.ms - at > WAIT_MIN_PARK_MS));
    n.state = 'waiting'; n.todo = null;
    n.blockedRole = null; n.blockedReason = null;
    n.waiting = {
      role: run.role, runId: run.runId, generation: run.generation, attempt: run.attempt,
      anchor: String(detail.anchor ?? '').trim(), cardId: cardNumber(detail.cardId),
      hubRunId: run.hub?.hubRun ?? null, rootRunId: root.runId, nodeId: id,
      attemptStartedAt: run.createdAt,
      dueAt: due ? due.iso : null, reportedDueAtMs: due ? due.ms : null, dueAtMs, needsReview,
      stallCount, escalated,
      reason: String(detail.reason ?? detail.tests ?? '').slice(0, 300) || null, at,
    };
    log(escalated
      ? `[dag] 节点 ${id} 报告到期时间连续 ${stallCount} 次未推进（最后报告 ${due.iso}），转调度会话接手，不再自动复活`
      : `[dag] 节点 ${id} 进入等待：${due ? (dueAtMs === due.ms ? `到期 ${due.iso} 自动复活` : `报告到期 ${due.iso} 已过，冷却至 ${new Date(dueAtMs).toISOString()} 自动复活，同时提醒调度会话核实阻塞条件`) : '未给到期时间，待调度会话接手'}${n.waiting.reason ? `（${n.waiting.reason}）` : ''}`);
    await releaseNodeSlot(root, st, id);
  }

  async function defaultInspectPatch(patch, { root }) {
    if (!root.remoteUrl || !root.mirrorPath || !existsSync(root.mirrorPath)) {
      throw new Error('缺少可信远端或镜像，无法核实修复 PR 的合入状态');
    }
    const repo = repoFromRemote(root.remoteUrl);
    if (!repo || repo.toLowerCase() !== patch.repo?.toLowerCase()) throw new Error('修复 PR 与根 run 的仓库不一致');
    const args = ['pr', 'view', String(patch.prNumber), '-R', repo, '--json', 'state,headRefOid,baseRefName,mergeCommit,mergedAt,comments'];
    const { stdout } = await execFileAsync('gh', args, {
      timeout: 30_000, maxBuffer: 1024 * 1024, cwd: root.mirrorPath,
    });
    const data = JSON.parse(stdout || '{}');
    const remoteState = String(data.state || '').toUpperCase();
    const merged = remoteState === 'MERGED';
    if (data.baseRefName !== root.baseBranch) throw new Error(`修复 PR #${patch.prNumber} 的目标分支不是 ${root.baseBranch}`);
    const headSha = String(data.headRefOid || '').trim();
    const mergeCommit = data.mergeCommit?.oid || null;
    if (!headSha || (merged && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(mergeCommit))) throw new Error('远端修复 PR 提交证据不完整');
    const reviewedHeadSha = extractApprovedShaFromComments(data.comments, headSha, { merged, mergedAt: data.mergedAt });
    return {
      state: merged ? 'merged' : remoteState === 'CLOSED' ? 'closed' : (patch.state || 'open'),
      merged,
      headSha,
      reviewedHeadSha,
      mergeCommit,
    };
  }

  async function syncMainHead(id, { refreshRemote = false } = {}) {
    const synced = (await publisher?.baseline?.({ nodeId: id, ...(refreshRemote ? { refreshRemote: true } : {}) })) || {};
    let head = String(synced.head || '').trim();
    if (!head && typeof rt?.git === 'function' && rt.project) {
      head = String(await rt.git(rt.project, ['rev-parse', baseRef]).catch(() => '') || '').trim();
    }
    return head || null;
  }

  async function evaluatePatchWait(root, st, id, n) {
    syncPatches(id, n);
    const patches = n.waiting.patches;
    if (!patches.length) return { ready: false, reason: `尚未登记修复 PR（patches 为空）：${patchRegisterGuidance(root.runId)}` };
    const active = patches.filter(patchActive);
    if (!active.length) return { ready: false, reason: `已登记修复 PR 均已关闭或废弃，当前无活跃修复 PR：${patchRegisterGuidance(root.runId)}` };
    const probe = inspectPatch || publisher?.inspectPatch || defaultInspectPatch;
    const verified = [];
    for (const p of active) {
      const info = (await probe(p, { root, nodeId: id, reviewedBase: n.waiting.reviewedBase })) || {};
      const reviewedHeadSha = String(info.reviewedHeadSha || '').trim() || null;
      const headSha = String(info.headSha || '').trim() || null;
      const mergeCommit = String(info.mergeCommit ?? p.mergeCommit ?? '').trim() || null;
      if (info.state === 'closed' && !info.merged) {
        return { ready: false, reason: `修复 PR #${p.prNumber}（目标节点 ${p.targetNodeId}）已关闭未合入，保持等待；请经 sched.command 执行 dag.register_patch 标为 closed/superseded 并登记替代修复 PR` };
      }
      if (!reviewedHeadSha) {
        return { ready: false, reason: `修复 PR #${p.prNumber}（目标节点 ${p.targetNodeId}）尚未完成独立审阅（缺少 reviewedHeadSha）` };
      }
      if (!headSha || headSha !== reviewedHeadSha) {
        return { ready: false, reason: `修复 PR #${p.prNumber}（目标节点 ${p.targetNodeId}）提交 SHA 不匹配：实际 ${headSha} 与受审 reviewedHeadSha ${reviewedHeadSha} 不一致；待新提交过审后经 dag.register_patch 更新 reviewedHeadSha` };
      }
      if (!info.merged) {
        return { ready: false, reason: `等待修复 PR #${p.prNumber}（目标节点 ${p.targetNodeId}）按受审提交 ${reviewedHeadSha} 合入主干` };
      }
      verified.push({ ...p, headSha: headSha || reviewedHeadSha, reviewedHeadSha, mergeCommit, state: 'merged' });
    }
    const mainHead = await syncMainHead(id);
    if (n.waiting.reviewedBase && mainHead && mainHead === n.waiting.reviewedBase) {
      return { ready: false, reason: `修复 PR 已标记合入，但远端主干仍为审阅基线 ${mainHead}，等待主干同步` };
    }
    if (typeof rt?.git === 'function' && rt.project) {
      for (const v of verified) {
        if (v.mergeCommit && /^[0-9a-f]{40,64}$/i.test(v.mergeCommit)) {
          try { await rt.git(rt.project, ['merge-base', '--is-ancestor', v.mergeCommit, baseRef]); }
          catch { return { ready: false, reason: `修复 PR #${v.prNumber} 合并提交 ${v.mergeCommit} 尚未进入主干基线` }; }
        }
      }
    }
    return { ready: true, mainHead, verified };
  }

  function commitMergedPatches(root, id, n, verified, mainHead, { auto }) {
    const mergedByPr = new Map(verified.map(v => [v.prNumber, { ...v, mergeCommit: v.mergeCommit || mainHead || null, state: 'merged', updatedAt: new Date(now()).toISOString() }]));
    if (!store.commitReworkPatches(root.runId, id, n.waiting, mergedByPr.values())) {
      n.waiting.statusReason = '补丁登记清单在核验期间发生变化，等待重新核对全部活跃修复 PR';
      return null;
    }
    n.waiting.patches = (n.waiting.patches || []).map(p => mergedByPr.get(p?.prNumber) || p);
    n.waiting.statusReason = null;
    const summary = [...mergedByPr.values()].map(v => `#${v.prNumber}@${String(v.reviewedHeadSha).slice(0, 12)}`).join('、');
    const evidence = `全部活跃修复 PR（${summary}）已按受审 SHA 合入主干${mainHead ? `（${mainHead}）` : ''}`;
    pushWaitHistory(n, { ...n.waiting, revivedAt: now(), auto, evidence });
    return evidence;
  }

  async function reviewOwnerDecision(root, st, id, listCards) {
    const n = st.nodes[id]; const waiting = n.waiting;
    if (!waiting?.runId) return;
    // 旧停靠记录的锚点仍在原 attempt 的已应用回执里。
    let parked = waiting.anchor == null ? store.getRun(waiting.runId) : null;
    const detail = parked?.appliedAdvance?.result?.detail;
    const cardId = cardNumber(waiting.cardId ?? detail?.cardId);
    if (String(waiting.anchor ?? detail?.anchor ?? '').trim() !== 'owner-decision' && !cardId) return;
    if (waiting.hubRunId == null) parked ??= store.getRun(waiting.runId);
    if (parked && (parked.nodeId !== id || parked.rootRunId !== root.runId || parked.generation !== waiting.generation || parked.attempt !== waiting.attempt)) return;
    let hubRunId = cardNumber(waiting.hubRunId ?? parked?.hub?.hubRun);
    if (hubRunId == null && parked?.hub?.hubRunId) {
      // 旧控制器在直接收到回执时可能只存了派发事件号，卡片关联的是实际 Hub 轮次。
      hubRunId = cardNumber((await hub.getRun(parked.hub.hubRunId)).hubRun);
      if (hubRunId != null) waiting.hubRunId = hubRunId;
    }
    const started = parseDueAt(waiting.attemptStartedAt ?? parked?.createdAt)?.ms;
    const list = await listCards();
    const eligible = list.filter(card => cardNumber(card?.id)
      && ((card.rootRunId ?? card.root_run_id ?? root.runId) === root.runId)
      && ((card.nodeId ?? card.node_id ?? id) === id)
      && (card.generation == null || Number(card.generation) === waiting.generation)
      && (card.attempt == null || Number(card.attempt) === waiting.attempt)
      && (!card.project || card.project === root.project));
    const exactRun = hubRunId == null ? [] : eligible.filter(card => cardRunId(card) === hubRunId);
    const candidates = cardId ? eligible.filter(card => cardNumber(card.id) === cardId
      && (hubRunId == null || cardRunId(card) == null || cardRunId(card) === hubRunId)) : exactRun.length ? exactRun
      : laneCardsOf(eligible, root, id, null).filter(card => cardRunId(card) == null
        && Number.isFinite(started) && parseDueAt(card.createdAt ?? card.created_at)?.ms >= started);
    for (const card of candidates) {
      const answeredId = cardNumber(card.id);
      if (!card.state || card.state === 'open' || n.revivedCardIds?.includes(answeredId)) continue;
      const answerText = redactDiagText(ownerAnswer(card), 800, { multiline: true });
      if (!answerText) continue;
      const question = redactDiagText([card.title, card.text].filter(value => typeof value === 'string' && value).join('\n'), 800, { multiline: true });
      n.revivedCardIds = [...(n.revivedCardIds || []), answeredId].slice(-REVIVED_CARD_LIMIT);
      n.todo = { kind: 'revive', reason: 'blocked-resolved', role: waiting.role || 'dev', cardId: answeredId, answerText, evidence: question, at: now(), auto: true };
      pushWaitHistory(n, { ...waiting, revivedAt: now(), auto: true });
      persist(root, st);
      log(`[dag] 节点 ${id} 决策卡 #${answeredId} 已答复，安排复活`);
      return;
    }
  }

  // 决策卡答复优先于到期复活，补丁等待仍独立核对合入证据。
  async function reviewWaiting(root, st) {
    let listedCards;
    const listCards = () => listedCards ??= Promise.resolve(cards.list()).then(list => Array.isArray(list) ? list : []);
    const signalKeysAtStart = new Set(pendingPatchChecks.keys());
    for (const [id, n] of Object.entries(st.nodes)) {
      if (n.state !== 'waiting' || (n.todo && n.todo.reason !== 'waiting-due')) continue;
      if (n.waiting?.patchWait) {
        if (parkedThisTick.has(id)) continue;
        const patchesChanged = syncPatches(id, n);
        const targetedPatchCheck = consumeTargetedPatchCheck(id, n, signalKeysAtStart);
        const patches = Array.isArray(n.waiting.patches) ? n.waiting.patches : [];
        if (!patches.length) {
          // #1139：零登记补丁等待（patches 为空）每轮同步检查远端最新 main HEAD；越过 anchorMainSha 即自动复活重审。
          const anchorMainSha = String(n.waiting.anchorMainSha || n.waiting.reviewedBase || n.waiting.head || '').trim() || null;
          let mainHead = null;
          try { mainHead = await syncMainHead(id, { refreshRemote: true }); }
          catch (error) { n.waiting.statusReason = n.lastError = `同步主干 HEAD 失败（下轮重试）：${msg(error)}`; continue; }
          if (anchorMainSha && mainHead && mainHead !== anchorMainSha) {
            const evidence = `主干已越过审阅锚点 ${anchorMainSha} 前推至 ${mainHead}（无未合入的已登记补丁），自动复审`;
            pushWaitHistory(n, { ...n.waiting, mainHeadSha: mainHead, revivedAt: now(), auto: true, reason: 'upstream-main-advanced', evidence });
            n.waiting.statusReason = null;
            n.todo = { kind: 'revive', reason: 'upstream-main-advanced', role: n.waiting.role || 'dev', evidence, at: now(), auto: true };
            log(`[dag] 整合审阅节点 ${id} ${evidence}`);
            continue;
          }
          if (patchesChanged || targetedPatchCheck || now() - (n.waiting.checkedAt || 0) >= INTEGRATION_PATCH_POLL_MS) {
            n.waiting.checkedAt = now();
            n.waiting.statusReason = `尚未登记修复 PR（patches 为空）：${patchRegisterGuidance(root.runId)}`;
          }
          continue;
        }
        if (!patchesChanged && !targetedPatchCheck && now() - (n.waiting.checkedAt || 0) < INTEGRATION_PATCH_POLL_MS) continue;
        n.waiting.checkedAt = now();
        let check;
        try { check = await evaluatePatchWait(root, st, id, n); }
        catch (error) { n.waiting.statusReason = n.lastError = `核对整合审阅返工补丁失败（下个间隔重试）：${msg(error)}`; continue; }
        if (!check.ready) {
          n.waiting.statusReason = check.reason;
          continue;
        }
        const evidence = commitMergedPatches(root, id, n, check.verified, check.mainHead, { auto: true });
        if (!evidence) continue;
        n.todo = { kind: 'revive', reason: 'patch-merged', role: n.waiting.role || 'dev', evidence, at: now(), auto: true };
        log(`[dag] 整合审阅节点 ${id} ${evidence}，在原根 run 自动复审`);
        continue;
      }
      if (cards) {
        try { await reviewOwnerDecision(root, st, id, listCards); }
        catch (error) { n.lastError = `复查决策卡失败：${msg(error)}`; }
      }
      if (n.todo) continue;
      if (!Number.isFinite(n.waiting?.dueAtMs) || now() < n.waiting.dueAtMs) continue;
      pushWaitHistory(n, { ...n.waiting, revivedAt: now(), auto: true });
      n.todo = { kind: 'revive', reason: 'waiting-due', role: n.waiting?.role || 'dev', evidence: `等待到期自动复活（dueAt ${n.waiting.dueAt}）`, at: now(), auto: true };
      log(`[dag] 节点 ${id} 等待到期，自动复活重派（原到期 ${n.waiting.dueAt}）`);
    }
    for (const staleKey of signalKeysAtStart) {
      const sig = pendingPatchChecks.get(staleKey);
      if (sig?.nodeId && parkedThisTick.has(sig.nodeId)) continue;
      pendingPatchChecks.delete(staleKey);
    }
  }

  async function onDone(root, st, id, run) {
    const n = st.nodes[id];
    if (run.role === 'review') {
      const reviewedHead = String(run.appliedAdvance?.result?.detail?.head || '');
      if (reviewedHead && reviewedHead !== n.commit && root.nodes.find(x => x.id === id)?.producesPr !== false) {
        n.codeReviewAccepted = false; n.codeReviewStatus = 'stale';
        n.codeReviewEvidence = { source: 'independent-review', runId: run.runId, commit: reviewedHead, generation: run.generation, attempt: run.attempt, status: 'stale' };
        n.state = 'review'; n.todo = { kind: 'review' };
        n.lastError = `独立审阅 SHA ${reviewedHead} 与当前节点 SHA ${n.commit} 不一致，已安排重审`;
        return;
      }
      n.codeReviewAccepted = run.outcome === 'accepted';
      n.codeReviewStatus = run.outcome === 'accepted' ? 'accepted' : run.outcome === 'rework' ? 'rework' : 'missing';
      n.codeReviewEvidence = {
        source: 'independent-review', runId: run.runId, commit: n.commit,
        generation: run.generation, attempt: run.attempt, outcome: run.outcome, recordedAt: now(),
      };
      if (run.outcome === 'rework') {
        try {
          const detail = run.appliedAdvance?.result?.detail || {};
          const count = key => (Number.isFinite(Number(detail[key])) ? Math.max(0, Math.trunc(Number(detail[key]))) : 0);
          const rawSummary = typeof detail.tests === 'string' ? detail.tests
            : typeof detail.summary === 'string' ? detail.summary
              : typeof detail.reason === 'string' ? detail.reason : '';
          const reworkCategory = typeof detail.failureCategory === 'string' && detail.failureCategory.trim()
            ? detail.failureCategory.trim() : null;
          n.lastCodeRework = {
            runId: run.runId,
            generation: run.generation,
            attempt: run.attempt,
            head: reviewedHead || n.commit || null,
            pr: detail.pr ?? null,
            p0: count('p0'),
            p1: count('p1'),
            p2: count('p2'),
            p3: count('p3'),
            ...(reworkCategory ? { failureCategory: reworkCategory } : {}),
            summary: rawSummary ? verificationTail(rawSummary).slice(0, 1200) : '',
            at: now(),
          };
        } catch { /* 观测 fail-open：摘要提取异常不阻断返工流转 */ }
      } else if (run.outcome === 'accepted') {
        delete n.lastCodeRework;
      }
    }
    if (run.role === 'dev' && run.outcome === 'waiting') {
      const detail = run.appliedAdvance?.result?.detail || {};
      const spec = root.nodes.find(x => x.id === id);
      const anchor = String(detail.anchor ?? '').trim();
      const hasBlockers = ['p0', 'p1', 'p2'].some(key => Number(detail[key]) > 0);
      const explicitClean = ['p0', 'p1', 'p2'].every(key => detail[key] !== undefined && Number(detail[key]) === 0);
      const hasDue = Boolean(parseDueAt(detail.dueAt));
      if (isIntegrationReview(spec) && (!anchor || anchor === 'upstream') && (detail.patchWait === true || hasBlockers || (!hasDue && !explicitClean))) {
        return parkWaiting(root, st, id, run, { patchWait: true });
      }
      const anchorProblem = waitingAnchorProblem(detail);
      if (anchorProblem) return failure(root, st, id, run, `waiting-unverifiable:${anchorProblem}`);
      return parkWaiting(root, st, id, run);
    }
    if (!SUCCESS.has(run.outcome)) {
      const targetRun = run.role === 'dev' ? run : await latest(root, id, 'dev');
      return failure(root, st, id, targetRun, `outcome:${run.outcome}`, {
        failureDetail: run.appliedAdvance?.result?.detail || null,
      });
    }
    // producesPr:false（部署类节点）：交付物是线上状态而非提交，dev 完成回执不走 commitPr，直接进独立审阅核对部署证据。
    // 未声明的节点行为不变：无提交仍按 nothing-to-publish 失败重派。
    const noPr = root.nodes.find(x => x.id === id)?.producesPr === false;
    if (run.role === 'dev' && noPr) {
      store.registerDeployEvidence(root.runId, id, { runId: run.runId, generation: run.generation, attempt: run.attempt, detail: run.appliedAdvance?.result?.detail ?? null });
      delete n.lastOwnerDecision;
      n.state = 'review'; n.todo = { kind: 'review' }; n.lastError = null; return;
    }
    if (run.role === 'dev') {
      const ctx = { nodeId: id, slot: n.slot, branch: n.branch, worktree: rt.slotPath(n.slot), runId: root.runId, base: n.prepareBase };
      let pr;
      try { pr = await publisher.commitPr(ctx); }
      catch (error) {
        if (error?.code === 'SENSITIVE_PATH') return failure(root, st, id, run, 'sensitive-path');
        // 开发回执 done 但没有任何提交：属于这一轮实现失败，按失败尝试重派/换打法，
        // 不能让同一个 done run 每 tick 重抛同一错误原地空转（2026-11-19 device-binding 卡住）。
        if (error?.code === 'NOTHING_TO_PUBLISH') {
          // 产物交付重做：代码已在原 PR，本轮只补交付步骤、没有新提交是正常的——核验产物后回到审阅/合并路径。
          if (n.artifactIssue && n.prUrl) {
            const redo = checkArtifactDelivery(root.project, declaredArtifacts(root.nodes.find(x => x.id === id), run.appliedAdvance?.result?.detail).concat(n.artifactIssue.problems.map(p => p.path)));
            if (!redo.ok) return blockForArtifacts(root, st, id, redo.problems);
            delete n.lastOwnerDecision;
            n.state = 'review'; n.todo = { kind: 'review' }; return;
          }
          // 只读整合审阅节点：复核通过且零改动是正常收口，不是实现失败。它是链上最后一道独立复核，
          // 没有 PR、也不再派第二道审阅；直接验收（2026-12-09 dagrun-mxfvl2jd：复核通过但工作区与 main 零差异，
          // 被按 nothing-to-publish 无限重派）。
          const spec = root.nodes.find(x => x.id === id);
          if (spec?.integration_review || id === 'integration-review') {
            const detail = run.appliedAdvance?.result?.detail || {};
            if (detail.patchWait === true || ['p0', 'p1', 'p2'].some(key => Number(detail[key]) > 0)) {
              return parkWaiting(root, st, id, run, { patchWait: true });
            }
            n.state = 'accepted'; n.lastError = null;
            delete n.lastOwnerDecision;
            await releaseNodeSlot(root, st, id);
            return;
          }
          return failure(root, st, id, run, 'nothing-to-publish');
        }
        throw error;
      }
      store.registerPr(root.runId, id, pr.prUrl); n.prUrl = pr.prUrl;
      if (n.commit !== pr.commit) {
        n.codeReviewAccepted = false; n.codeReviewStatus = n.codeReviewEvidence ? 'stale' : 'missing';
        if (n.designConformance !== null) n.designConformance = false;
        if (n.designEvidence) n.designEvidenceState = 'stale';
        delete n.verifyEvidence; // Spec §2.3：新 commit 不得复用旧 commit 的已验证摘要。
      }
      n.commit = pr.commit;
      // Spec §2.3：commitPr 基于 nodeDiffBase 回传完整改动文件清单（排序去重），记录实际改动文件供 union 定档。
      // 旧调用方/夹具未回传 changedFiles 时保持 null，由 publisher verify 从 git 现取。
      n.actualChangedFiles = Array.isArray(pr.changedFiles)
        ? [...new Set(pr.changedFiles.map(normalizeProjectPath))].sort() : null;
      if (pr.outOfScope?.length) n.warnings = { ...(n.warnings || {}), outOfScope: pr.outOfScope };
      return verifyNode(root, st, id, run);
    }
    if (run.slotStateChanged) { n.state = 'blocked'; n.blockedRole = 'review'; n.blockedReason = 'review-changed-slot'; await releaseNodeSlot(root, st, id); return; }
    if (noPr) {
      // 无 PR 节点：只有独立审阅明确 accepted（核对过进程/端口、线上版本、产物校验和）才验收；其余重审。
      if (run.outcome !== 'accepted') { n.state = 'review'; n.todo = { kind: 'review' }; return; }
      n.state = 'accepted'; n.lastError = null;
      await releaseNodeSlot(root, st, id);
      return;
    }
    if (!designEvidenceCurrent(root, id, n)) {
      // 同 SHA 证据丢失/失效：自动补验，并重新创建独立 review；不直接 merge，也不重新确认设计。
      const dev = await latest(root, id, 'dev');
      return verifyNode(root, st, id, dev);
    }
    if (designDeviation(root, id, n)) {
      // 设计未通过是正常实现返工，不是异常门禁。即使 reviewer 误判 accepted 也不能合并。
      recordDesignRework(id, n, run);
      return failure(root, st, id, await latest(root, id, 'dev'), 'design-deviation');
    }
    if (root.nodes.find(node => node.id === id)?.contract?.design && n.designConformance !== true) {
      // checks 全绿也只说明证据内容；缺显式设计结论时重新补验并重审，不能把内部判定当成 designConformance。
      n.designEvidence = null; n.designEvidenceIdentity = null; n.designStatus = 'unconfirmed'; n.designEvidenceState = 'missing';
      n.state = 'review'; n.todo = null; return;
    }
    // PR 在审阅后被变基/强推：审阅基准已不等于远端 head。绝不合并未审提交——
    // 在新 head 上补跑测试，下一阶段以新 attempt 重派独立审阅，通过后再合并同一 SHA。
    if (n.rebasedTo && n.rebasedTo === n.commit) {
      return verifyNode(root, st, id, await latest(root, id, 'dev'), 'merge');
    }
    // 产物落盘核验：合并（收口）前主 checkout 必须真有产物；缺失/不一致不收口、叫调度会话重做交付步骤。
    {
      const dev = await latest(root, id, 'dev');
      const declared = declaredArtifacts(root.nodes.find(x => x.id === id), dev?.appliedAdvance?.result?.detail);
      if (declared.length) {
        const check = checkArtifactDelivery(root.project, declared);
        if (!check.ok) return blockForArtifacts(root, st, id, check.problems);
        n.artifactEvidence = check.evidence; delete n.artifactIssue;
      }
    }
    let merged;
    try { merged = await publisher.merge({ nodeId: id, prUrl: n.prUrl, commit: n.commit, runId: root.runId, evidence: n.designEvidence,
      codeReviewAccepted: n.codeReviewAccepted, codeReviewEvidence: n.codeReviewEvidence, designConformance: n.designConformance }); }
    catch (error) {
      const head = String(error?.head ?? '');
      if (error?.code === 'DESIGN_DEVIATION') { recordDesignRework(id, n, run); return failure(root, st, id, await latest(root, id, 'dev'), 'design-deviation'); }
      if (error?.code === 'CODE_REVIEW_REQUIRED') {
        n.codeReviewAccepted = false; n.codeReviewStatus = 'missing'; n.codeReviewEvidence = null;
        n.state = 'review'; n.todo = { kind: 'review' }; return;
      }
      if (error?.code === 'DESIGN_CONFORMANCE_REQUIRED') {
        n.designConformance = false; n.designStatus = 'unconfirmed'; n.designEvidenceState = 'missing'; n.designEvidence = null; n.designEvidenceIdentity = null;
        n.state = 'review'; n.todo = null; return;
      }
      if (error?.code === 'DESIGN_EVIDENCE_INCOMPLETE') {
        // merge 只做最后一道身份防线；清掉旧证据后下一 tick 自动补验并重审，不原地重试合并。
        n.designEvidence = null; n.designEvidenceIdentity = null; n.designConformance = false; n.designStatus = 'missing'; n.designEvidenceState = 'missing'; n.state = 'review'; n.todo = null;
        n.lastError = `设计证据待重建：${msg(error)}`;
        return;
      }
      if (error?.code === 'HEAD_MISMATCH' && /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(head)) {
        n.codeReviewAccepted = false; n.codeReviewStatus = n.codeReviewEvidence ? 'stale' : 'missing';
        if (n.designConformance !== null) n.designConformance = false;
        if (n.designEvidence) n.designEvidenceState = 'stale';
        delete n.verifyEvidence; delete n.actualChangedFiles; // 变基后新 head 的改动清单未知，旧 commit 摘要与定档依据一并作废。
        n.commit = head; n.rebasedTo = head; n.state = 'review'; n.todo = { kind: 'review', rebase: true };
        n.warnings = { ...(n.warnings || {}), rebasedHead: head };
        return;
      }
      throw error;
    }
    store.markPrMerged(root.runId, n.prUrl, { mergeCommit: merged.mergeCommit });
    await publisher.baseline({ nodeId: id, mergeCommit: merged.mergeCommit });
    n.state = 'accepted'; n.mergeCommit = merged.mergeCommit;
    await releaseNodeSlot(root, st, id);
  }

  async function advanceNode(root, st, id, replayed = false) {
    const n = st.nodes[id];
    if (n.verifying) return advanceVerification(root, st, id);
    if (!['dev', 'review'].includes(n.state) || n.todo) return;
    const run = await latest(root, id, n.state); if (!run) return;
    if (run.status === 'queued' || run.status === 'claimed') {
      if (!run.hub?.hubRunId) {
        // 派发中断补发：claimed 已备好槽位只补 send；queued 说明 prepare/send 抛错前
        // 状态机已落盘但 Hub 从未接单，必须重跑 prepare 再 claim+send，否则节点静默卡住。
        if (run.status === 'queued') {
          const spec = root.nodes.find(x => x.id === id);
          const shouldRefreshMain = !n.prepareBase && (run.role === 'dev' || isIntegrationReview(spec));
          const refreshedHead = shouldRefreshMain && typeof publisher?.baseline === 'function'
            ? await syncMainHead(id, { refreshRemote: true })
            : null;
          const prepared = await rt.prepare({ slot: n.slot, nodeId: id, branch: n.branch, base: n.prepareBase || refreshedHead || baseRef });
          n.prepareBase = prepared.baseCommit; // queued 补发也冻结实际 SHA，不再传符号 ref 给 commitPr
          persist(root, st);
          return send(root, st, id, store.claim(run.runId, { slot: n.slot }));
        }
        if (!n.prepareBase) {
          n.lastError = 'claimed run 缺少服务端冻结 prepare base，拒绝补发';
          return;
        }
        return send(root, st, id, run);
      }
      const h = await hub.getRun(run.hub.hubRunId);
      observedHubStates.set(run.runId, { status: h.status, queueReason: h.queueReason ?? null });
      // 记下 Hub 轮次号：/v1/events 不带执行者与用量，界面要按轮次号到 /v1/state 查执行 Agent 与 Token/费用。
      if (Number.isInteger(h.hubRun) && run.hub.hubRun !== h.hubRun) store.updateRun(run.runId, { hub: { hubRun: h.hubRun } });
      // 中台排队 ≠ worker 卡住：hub 侧仍 queued（worker 未接单）时刷新 updatedAt 心跳，
      // dag-stall 的 claimed 阈值从真正接单起算；不刷会让排队 30 分钟就误唤调度会话
      // （2026-12-02 parity-closeout 链多节点实证）。
      // 但心跳必须有上限：queue 也可能是「hub 根本没有 run 记录」（worker 挂了/规则被停/无人消费），
      // 无限刷新会让这种真卡住永久静默（复审 P2，2026-12-02）。超上限停刷，让 dag-stall 按最后心跳报出来。
      if (h.status === 'queued') {
        // 只写变化键：updateRun 对 hub 是 merge 语义，且不能用捕获时的 run.hub 做基底回滚同 tick 刚写入的 hubRun（复审 P3-1）。
        const q = Number(run.hub?.queuedSinceMs);
        const hasQueuedSince = Number.isFinite(q) && q > 0; // null/0/'' 一律视为未排队（复审 P3-3）
        if (!hasQueuedSince) store.updateRun(run.runId, { hub: { queuedSinceMs: now() } });
        const startedAt = hasQueuedSince ? q : now();
        const ageMs = Date.now() - Date.parse(run.updatedAt);
        // 写放大节流：updatedAt 距今超过 60s 才重写（tick 15s 一次，阈值 30 分钟，秒级刷新无意义）。
        if (now() - startedAt < QUEUE_HEARTBEAT_MAX_MS && (!Number.isFinite(ageMs) || ageMs > 60_000)) store.updateRun(run.runId, {});
      } else if (h.status === 'claimed' && Number(run.hub?.queuedSinceMs) > 0) {
        // worker 已接单：清掉排队起点（hub 合并不支持删键，用 null 表示已清；读取按 >0 判定），再次排队重新计时。
        store.updateRun(run.runId, { hub: { queuedSinceMs: null } });
      }
      // Hub 侧带回的 DAG 回执（重启后补消费）：逐条交给状态机裁决，旧/重复/畸形回执由 advance 判 stale/duplicate/invalid，
      // 绝不在这里自行改状态；裁决后 run 已变化则按新状态重走一遍（至多一次，避免递归空转）。
      let rawReceipts = [];
      let receiptReadFailed = false;
      try { rawReceipts = Array.isArray(h.receipts) ? h.receipts : []; }
      catch { rawReceipts = []; receiptReadFailed = true; }
      const evaluations = [];
      if (!replayed && rawReceipts.length) {
        for (const receipt of rawReceipts) {
          try { evaluations.push({ receipt, decision: store.advance(run.runId, receipt) }); }
          catch (error) { evaluations.push({ receipt, error }); }
        }
        if (store.getRun(run.runId).status !== run.status) return advanceNode(root, st, id, true);
      }
      if (h.status === 'unknown') { store.markUnknown(run.runId, { at: now() }); return; }
      // queued 只代表 worker 还没接单（WorkBuddy 一次只跑一个任务，排队是常态），不是失败：无论第几次尝试
      // 都不取消、不 gate，等 worker 接单或 Hub 给出终态再裁决（2026-11-19 device-binding 两次事故：
      // 变基重审、开发重试均在排队时被误判“排队满次”）。真实卡死由 dag-stall 巡检兜底，不在此内联判断。
      // Hub run 已终态却没有合法 advance：按一次失败尝试计数（attempt 即累计次数）。
      if (HUB_TERMINAL.has(h.status)) {
        const diag = recordReceiptDiag(st, id, store.getRun(run.runId), receiptReadFailed ? h : { ...h, receipts: rawReceipts }, evaluations);
        // #1655：已完成业务但仅因收尾回执缺失/格式不合规未入账时，走有界 receipt-repair（最多 MAX_RECEIPT_REPAIRS=2 次，
        // 在 effectiveAttempt 中扣除不烧正式预算、复用槽位不重做整轮业务）；超 2 次按既有失败路径收口，绝不死循环。
        const repairsUsed = receiptRepairCount(await readRuns(), run);
        if (!receiptReadFailed && repairsUsed < MAX_RECEIPT_REPAIRS && await hasCompletedBusinessWork(id, n, run, h, diag)) {
          store.cancel(run.runId, { reason: 'receipt-repair' });
          n.todo = { kind: 'retry', reason: 'receipt-repair', newSlot: false, role: run.role };
          n.state = run.role;
          return;
        }
        store.cancel(run.runId, { reason: 'attempts-exhausted' });
        return failure(root, st, id, run, 'no-valid-advance');
      }
    } else if (run.status === 'unknown') {
      if (now() - run.unknownSince < QUARANTINE_AFTER_MS) return;
      if (!run.quarantine) store.quarantineSlot(run.runId, { now: now() });
      return failure(root, st, id, run, 'quarantine', { newSlot: true });
    } else if (run.status === 'done') return onDone(root, st, id, run);
    else if (run.status === 'blocked_unknown') { n.state = 'blocked'; n.blockedRole = run.role; n.blockedReason = 'blocked_unknown'; await releaseNodeSlot(root, st, id); }
    else if (run.status === 'abandoned') { n.todo = { kind: 'retry', reason: 'abandoned', newSlot: true, role: run.role }; n.state = run.role; }
    else if (run.status === 'cancelled') return failure(root, st, id, run, 'cancelled');
  }

  // 以新 attempt 重派某角色。review 角色从节点已提交的 commit 起步（不重跑开发）；
  // 换槽位时 review 用一次性分支名，避免与旧槽位已检出的 PR 分支冲突。
  async function reattempt(root, st, id, role, reason, newSlot, { prepare = true, ownerDecision = null, queuedRevival = null } = {}) {
    const n = st.nodes[id];
    const hadSlot = n.slot != null;
    let slot = n.slot;
    if (newSlot || slot == null) { slot = await freeSlot(root, st, id); if (slot == null) return false; }
    let run;
    try {
      const decision = ownerDecision || (role === 'dev' ? n.lastOwnerDecision : null);
      run = queuedRevival || store.createAttempt((await latest(root, id, role)).runId, { reason, ownerDecision: decision });
    } catch (error) {
      // 复活/重派用非 change-approach 但 attempt 已满 3：状态机拒绝并要求换打法。
      // 自动升级 gate（等待人工决策）并清空待办，避免下一 tick 同一错误空转重试。
      if (error?.code === 'CHANGE_APPROACH_REQUIRED') {
        await gate(root, st, id, `auto-escalated: ${msg(error)}`, role);
        return true;
      }
      throw error;
    }
    n.todo = null; n.state = role; n.blockedRole = null; n.blockedReason = null; n.waiting = null; n.slot = slot;
    if (ownerDecision) n.lastOwnerDecision = run.ownerDecision;
    if (!prepare && !newSlot && hadSlot) {
      await start(root, st, id, run, slot, { prepare: false });
      return true;
    }
    const spec = root.nodes.find(x => x.id === id);
    const shouldRefreshMain = role === 'dev' || isIntegrationReview(spec);
    const stamp = now().toString(36);
    const prepBranch = shouldRefreshMain ? (newSlot || !hadSlot ? `${n.branch.replace(/-att[0-9a-z]+$/, '')}-att${stamp}` : n.branch) : `${n.branch}-rv${stamp}`;
    if (shouldRefreshMain) n.branch = prepBranch;
    // 记录 prepare 基准：queued 补发时重跑 prepare 必须沿用同一基准（review 严格锁定原 PR commit，不随主干前推偏移）。
    n.prepareBase = shouldRefreshMain ? null : n.commit;
    if (ownerDecision) persist(root, st);
    // #1125：dev 与 integration-review 复活/重派前显式刷新远端 origin/main 前推 owned mirror 的 refs/heads/main。
    const refreshedHead = shouldRefreshMain && typeof publisher?.baseline === 'function'
      ? await syncMainHead(id, { refreshRemote: true })
      : null;
    const prepared = await rt.prepare({ slot, nodeId: id, branch: prepBranch, base: n.prepareBase || refreshedHead || baseRef });
    if (shouldRefreshMain) n.prepareBase = prepared.baseCommit;
    persist(root, st);
    await send(root, st, id, store.claim(run.runId, { slot }));
    return true;
  }

  // 原槽位重试是否安全：槽位必须确实预置成本节点的开发分支，且冻结基准是“基底”而不是节点提交本身。
  // 审阅 prepare（变基重审）会把 prepareBase 记成节点 commit，泄漏给开发重试就永远没有提交可发。
  const devSlotReusable = (id, n) => {
    if (n.slot == null || !n.prepareBase) return false;
    if (n.commit && n.prepareBase === n.commit) return false;
    const slot = typeof rt.loadState === 'function' ? (rt.loadState() || {})[n.slot] : null;
    if (slot && (slot.nodeId !== id || slot.branch !== n.branch)) return false;
    return true;
  };

  async function runTodo(root, st, id) {
    const n = st.nodes[id]; const todo = n.todo;
    // 内存降级：在跑数已达本轮上限时待办原样保留，有空位再派（不拒单、不丢单、不记失败）。
    if (await atLimit(root)) return;
    if (todo.kind === 'review') {
      if (todo.rebase) {
        // 变基重审：槽位记录绑定的是开发期的 branch/base，直接复用会被 fail closed 拒绝；
        // 先按既有纪律释放槽位（WIP 保全 + 清槽位状态），再从新 head prepare 一次性审阅分支。
        // 派发不成功时保留待办，避免以旧审阅结论直接进入合并。
        try {
          const released = await releaseNodeSlot(root, st, id);
          let prepared = false;
          if (released) {
            // 强推后的 head 往往只在远端：先取回控制器 mirror，再以取回的实际 head 作审阅基准。
            const head = await publisher.fetchHead({ nodeId: id, branch: n.branch });
            delete n.verifyEvidence; delete n.actualChangedFiles; // 重审新 head：旧 commit 摘要与定档依据作废，不得跨 commit 复用。
            n.commit = head; n.rebasedTo = head;
            prepared = await reattempt(root, st, id, 'review', 'rebase-review', true);
          }
          if (!prepared) n.todo = { kind: 'review', rebase: true };
        } catch (error) {
          n.todo = { kind: 'review', rebase: true };
          throw error;
        }
        return;
      }
      const prev = await latest(root, id, 'review');
      const run = prev
        ? store.createAttempt(prev.runId, { reason: effectiveAttempt(await readRuns(), prev) >= MAX_ATTEMPTS ? 'change-approach' : 'rework-cycle' })
        : store.createNodeRun(root.runId, { nodeId: id, role: 'review' });
      n.todo = null; await start(root, st, id, run, n.slot, { prepare: false }); return;
    }
    const role = todo.role || 'dev';
    if (todo.kind === 'revive') {
      if (n.state === 'waiting' && n.waiting?.patchWait && !['patch-merged', 'change-approach', 'upstream-main-advanced'].includes(todo.reason)) {
        n.waiting.checkedAt = now();
        // 核对失败（gh/网络）也清待办：不让手工 revive 每 tick 重试，后续由 reviewWaiting 按间隔自动核对。
        const check = await evaluatePatchWait(root, st, id, n).catch(error => ({ ready: false, reason: `核对修复 PR 失败：${msg(error)}` }));
        if (!check.ready) {
          n.todo = null;
          n.waiting.statusReason = check.reason;
          log(`[dag] 整合审阅节点 ${id} 手工 revive 未满足补丁合入条件（${check.reason}），保持等待`);
          return;
        }
        if (!commitMergedPatches(root, id, n, check.verified, check.mainHead, { auto: false })) {
          n.todo = null;
          return;
        }
        todo.reason = 'patch-merged';
      }
      let prev = await latest(root, id, role);
      const ownerDecision = todo.cardId ? { cardId: todo.cardId, question: todo.evidence, answerText: todo.answerText } : null;
      const queuedRevival = ownerDecision && prev?.status === 'queued' && prev.supersedes === n.waiting?.runId
        && prev.ownerDecision?.cardId === ownerDecision.cardId ? prev : null;
      if (prev && !isTerminal(prev.status) && !queuedRevival) {
        if (prev.status === 'unknown') {
          n.todo = null;
          n.lastError = '旧 run 处于 unknown（不可取消），取消本次复活待办以走 unknown 隔离流程';
          return;
        }
        if (n.slot == null && await freeSlot(root, st, id) == null) return;
        if (prev.hub?.hubRunId) {
          const h = await hub.getRun(prev.hub.hubRunId);
          if (h.status === 'unknown') {
            store.markUnknown(prev.runId, { at: now() });
            n.todo = null;
            n.lastError = '旧 Hub run 状态 unknown（不可取消），已转入 unknown 观察流程';
            return;
          }
          if (!HUB_TERMINAL.has(h.status)) {
            await hub.cancel(prev.hub.hubRunId);
            const after = await hub.getRun(prev.hub.hubRunId);
            if (after.status === 'unknown') {
              store.markUnknown(prev.runId, { at: now() });
              n.todo = null;
              n.lastError = '复活前取消旧 Hub run 返回 unknown（不可取消），已转入 unknown 观察流程';
              return;
            }
            if (!HUB_TERMINAL.has(after.status)) {
              n.lastError = '复活前取消旧 Hub run 尚未终态，下一轮重试';
              return;
            }
          }
        } else if (prev.status === 'claimed') {
          // fail closed：claimed 但从未拿到 hubRunId，无法确认 Hub 侧是否已终态，不得取消或放槽位。
          n.lastError = '复活前旧 run 缺少 hubRunId，无法确认 Hub 终态，下一轮重试';
          return;
        }
        // 使用 attempts-exhausted 原因收口旧 run，使后续 createAttempt（换打法/重派）合法且项目无非终态残留。
        prev = store.cancel(prev.runId, { reason: 'attempts-exhausted' });
      }
      if (n.slot != null) {
        const released = await releaseNodeSlot(root, st, id);
        if (!released) { n.lastError = '复活前需释放旧槽位，但旧 Hub run 尚未终态，下一轮重试'; return; }
      }
      if (todo.reason === 'change-approach') {
        if (await freeSlot(root, st, id) == null) return;
        const failureDetail = (role === 'dev' && prev?.outcome === 'done' && n.lastCodeRework && !n.codeReviewAccepted)
          ? { ...(n.lastCodeRework.failureCategory ? { failureCategory: n.lastCodeRework.failureCategory } : {}), tests: n.lastCodeRework.summary }
          : (prev?.appliedAdvance?.result?.detail || null);
        const failedTests = n.tests?.exitCode !== 0 && n.testsRunId === prev?.runId ? n.tests : null;
        // Spec §2.4：结构化瞬态字段（verifyResult/timedOut/signal/exitCode）端到端透传给分流。
        const structuredFailure = { verifyResult: failedTests, timedOut: failedTests?.timedOut, signal: failedTests?.signal, exitCode: failedTests?.exitCode };
        const failureCategory = classifyFailure({
          failureCategory: failureDetail?.failureCategory ?? failureDetail?.category,
          reason: todo.evidence || prev?.attemptReason,
          detail: failureDetail,
          lastError: n.lastError,
          tests: failedTests,
          receiptDiag: n.lastReceiptDiag ?? prev?.hub?.receiptDiag,
          ...structuredFailure,
        });
        const nextBump = roleBumpOf(n, role) + (canBumpTierForFailure(failureCategory) ? 1 : 0);
        const approach = await chooseApproach({
          nodeId: id,
          run: { ...approachRun(root, id, prev, n, st), failureCategory, failureReason: todo.evidence || prev?.attemptReason },
          failureCategory,
          failure: { reason: todo.evidence || prev?.attemptReason, detail: failureDetail, lastError: n.lastError, tests: failedTests, receiptDiag: n.lastReceiptDiag ?? prev?.hub?.receiptDiag, ...structuredFailure },
          nextTier: tierOf(root, id, role, n, st, { bumpOverride: nextBump }),
        });
        applyApproach(root, st, id, approach, prev.generation + (effectiveAttempt(await readRuns(), prev) >= MAX_ATTEMPTS ? 1 : 0), role, failureCategory);
      }
      await reattempt(root, st, id, role, todo.reason, true, { ownerDecision, queuedRevival }); return;
    }
    const prevLatest = role === 'review' ? await latest(root, id, role) : null;
    const reason = todo.reason === 'receipt-repair'
      ? 'receipt-repair'
      : (todo.reason === 'change-approach' || (role === 'review' && prevLatest && effectiveAttempt(await readRuns(), prevLatest) >= MAX_ATTEMPTS)
        ? 'change-approach'
        : (todo.reason || 'retry'));
    if (role === 'dev' && todo.newSlot === false) { // 原槽位重试：保持分支与槽位
      if (!devSlotReusable(id, n)) {
        // 槽位已被审阅 prepare 改成本节点的 commit 基准/审阅分支：直接复用会让 prepareBase == commit，
        // commitPr 永远报“没有任何提交可发 PR”。按纪律先释放（WIP 保全），再在冻结基底重新 prepare。
        const released = await releaseNodeSlot(root, st, id);
        if (!released) { n.lastError = '原槽位需重备但槽位暂不能安全释放（Hub run 未终态），下一轮再试'; return; }
        await reattempt(root, st, id, role, reason, true); return;
      }
      await reattempt(root, st, id, 'dev', reason, false, { prepare: false }); return;
    }
    if (role === 'review' && todo.newSlot === false && n.slot != null) {
      await reattempt(root, st, id, 'review', reason, false, { prepare: false }); return;
    }
    await reattempt(root, st, id, role, reason, Boolean(todo.newSlot));
  }

  // 周期复查 blocked_unknown 的阻塞证据：证据消失即写入 blocked-resolved 复活待办，
  // 由 runTodo 下一阶段以新 attempt 重派——无需 gate、无需用户介入（设计文档 67 行）。
  async function reviewBlocked(root, st) {
    for (const id of Object.keys(st.nodes)) {
      const n = st.nodes[id];
      if (n.state !== 'blocked' || n.todo) continue;
      const run = await latest(root, id, n.blockedRole || 'dev');
      if (!run || run.status !== 'blocked_unknown') continue;
      let decision;
      try { decision = await blockedEvidence({ root, nodeId: id, run, node: n }); }
      catch (error) { n.lastError = `复查阻塞证据失败：${msg(error)}`; continue; }
      const blocked = typeof decision === 'boolean' ? decision : decision?.blocked;
      if (blocked === false) {
        const detail = typeof decision === 'object' && decision ? (decision.detail ?? decision.evidence ?? '') : '';
        n.todo = {
          kind: 'revive', reason: 'blocked-resolved', role: n.blockedRole || 'dev',
          evidence: String(detail).slice(0, 500), at: now(), auto: true,
        };
      }
    }
  }

  async function dispatchReady(root, st) {
    const view = nodeList(root).map(node => ({ ...node, status: st.nodes[node.id].state === 'accepted' ? 'done' : st.nodes[node.id].state === 'pending' ? 'pending' : 'running' }));
    if (!validateDag(view).valid) return;
    const blockedIds = Object.entries(st.nodes).filter(([, n]) => ['blocked', 'gated'].includes(n.state)).map(([id]) => id);
    for (const node of readyNodes(view, { blockedIds })) {
      const n = st.nodes[node.id];
      try {
        // 设计快照错误按节点隔离，且必须早于收养、槽位、prepare、claim 与 Hub 操作。
        assertNodeDesignSnapshot(root, node);
        // 崩溃恢复：run 已存在而节点仍 pending 时收养，避免 NODE_EXISTS 死锁。
        const existing = await latest(root, node.id, 'dev');
        if (existing) {
          if (existing.slot == null && await atLimit(root)) continue;
          const adopted = existing.slot ?? await freeSlot(root, st, node.id); if (adopted == null) continue;
          n.state = 'dev'; n.slot = adopted; n.prepareBase = null;
          await advanceNode(root, st, node.id); continue;
        }
        if (await atLimit(root)) continue; // 内存降级/有效上限：新单保持 pending，有空位即派
        const slot = await freeSlot(root, st, node.id); if (slot == null) continue;
        const run = store.createNodeRun(root.runId, { nodeId: node.id, role: 'dev' });
        n.state = 'dev'; await start(root, st, node.id, run, slot, { prepare: true });
      } catch (error) { n.lastError = msg(error); }
    }
  }

  async function cancelStep(root, st) {
    for (const id of Object.keys(st.nodes)) {
      const n = st.nodes[id]; if (['accepted', 'cancelled'].includes(n.state) && n.slot == null) continue;
      for (const role of ['dev', 'review']) {
        const run = await latest(root, id, role); if (!run || isTerminal(run.status) || run.status === 'unknown') continue;
        if (run.hub?.hubRunId) {
          const h = await hub.getRun(run.hub.hubRunId);
          observedHubStates.set(run.runId, { status: h.status, queueReason: h.queueReason ?? null });
          if (h.status === 'unknown') { store.markUnknown(run.runId, { at: now() }); continue; }
          if (!HUB_TERMINAL.has(h.status)) {
            await hub.cancel(run.hub.hubRunId);
            const after = await hub.getRun(run.hub.hubRunId);
            observedHubStates.set(run.runId, { status: after.status, queueReason: after.queueReason ?? null });
            if (after.status === 'unknown') { store.markUnknown(run.runId, { at: now() }); continue; }
            if (!HUB_TERMINAL.has(after.status)) continue;
          }
        }
        store.cancel(run.runId, { reason: 'dag-cancel' });
      }
      const live = (await Promise.all(['dev', 'review'].map(role => latest(root, id, role)))).filter(r => r && !isTerminal(r.status));
      if (!live.length && await releaseNodeSlot(root, st, id)) {
        delete n.verifying; verifications.delete(id);
        n.state = n.state === 'accepted' ? 'accepted' : 'cancelled';
      }
    }
    const left = (await instanceRuns(root)).some(r => r.runId !== root.runId && r.slot != null && !isTerminal(r.status));
    if (!left && Object.values(st.nodes).every(n => n.slot == null)) store.finishRoot(root.runId, 'cancelled');
  }

  // 可信调度与等待原因汇总（无易变时间戳，保证空 tick 不重写 root）。
  const computeDispatchStatus = (root, st, allRuns = []) => {
    const limits = currentLimits();
    const rootRuns = allRuns.filter(r => belongsToRoot(r, root, allRuns));
    const latestOf = (nodeId, role) => rootRuns
      .filter(r => r.nodeId === nodeId && r.role === role)
      .reduce((best, r) => !best || r.generation > best.generation || (r.generation === best.generation && r.attempt > best.attempt) ? r : best, null);
    const activeRuns = rootRuns.filter(r => r.nodeId !== ROOT_NODE && r.slot != null && !isTerminal(r.status));
    const inflightCount = activeRuns.length;
    const projectSlots = new Set(allRuns.filter(r => r.project === root.project && r.slot != null && !isTerminal(r.status)).map(r => r.slot));
    for (const n of Object.values(st.nodes)) if (n.slot != null) projectSlots.add(n.slot);
    const slotsUsed = projectSlots.size;
    const slotsQuarantined = new Set(activeRuns.filter(r => r.status === 'unknown' && r.quarantine).map(r => r.slot)).size;
    const slotsAvailable = Math.max(0, Math.min(MAX_SLOTS - slotsUsed, limits.effective - inflightCount));

    const nodesList = nodeList(root);
    const blockedIds = Object.entries(st.nodes).filter(([, n]) => ['blocked', 'gated'].includes(n.state)).map(([id]) => id);
    const blockedClosure = dependencyClosure(nodesList, blockedIds);
    const blockedSet = new Set(blockedIds);
    const classifyUndispatched = (n) => {
      if (n.lastError) return { reason: 'dispatch_error', detail: n.lastError, limitSource: null };
      if (mem && limits.memLimit != null && inflightCount >= limits.memLimit && limits.memLimit < MAX_SLOTS) {
        return { reason: 'resource_throttle', detail: mem.reason || `内存并发上限 ${limits.memLimit}`, limitSource: 'resource_throttle' };
      }
      if (externalCap && inflightCount >= externalCap.limit && externalCap.limit < MAX_SLOTS) {
        return { reason: externalCap.source, detail: externalCap.reason || `有效并发上限 ${externalCap.limit}`, limitSource: externalCap.source };
      }
      if (slotsUsed >= MAX_SLOTS || inflightCount >= MAX_SLOTS) {
        const detail = slotsQuarantined > 0
          ? `全部 ${MAX_SLOTS} 个槽位已占用（含 ${slotsQuarantined} 个隔离槽位）`
          : `全部 ${MAX_SLOTS} 个槽位已占用`;
        return { reason: 'slot_limit', detail, limitSource: 'dag_slots' };
      }
      return { reason: 'unverified', detail: '原因待核验', limitSource: null };
    };

    const counts = {
      total: nodesList.length,
      running: 0,
      queuedAtHub: 0,
      verifying: 0,
      unknown: 0,
      runnable: 0,
      runnableUndispatched: 0,
      dependencyWaiting: 0,
      upstreamBlocked: 0,
      waiting: 0,
      blocked: 0,
      gated: 0,
      accepted: 0,
      cancelled: 0,
      slotsUsed,
      slotsQuarantined,
      slotsAvailable,
    };
    const nodeReasons = {};
    const undispatchedReasons = [];
    const queuedReasons = [];
    const cancelling = Boolean(root.publish?.cancelRequested);

    for (const node of nodesList) {
      const id = node.id;
      const n = st.nodes[id];
      if (!n) continue;
      if (n.state === 'accepted') {
        counts.accepted += 1;
        nodeReasons[id] = { state: 'accepted', dispatchable: false, reason: 'accepted', detail: null };
        continue;
      }
      if (n.state === 'cancelled') {
        counts.cancelled += 1;
        nodeReasons[id] = { state: 'cancelled', dispatchable: false, reason: 'cancelled', detail: null };
        continue;
      }
      if (cancelling && n.state === 'pending') {
        nodeReasons[id] = { state: 'pending', dispatchable: false, reason: 'dag_cancelling', detail: 'DAG 正在取消' };
        continue;
      }
      if (n.state === 'blocked') {
        counts.blocked += 1;
        if (n.todo) {
          counts.runnable += 1;
          counts.runnableUndispatched += 1;
          const held = classifyUndispatched(n);
          undispatchedReasons.push(held.reason);
          nodeReasons[id] = { state: 'blocked', dispatchable: true, reason: held.reason, detail: held.detail, ...(held.limitSource ? { limitSource: held.limitSource } : {}) };
        } else {
          nodeReasons[id] = { state: 'blocked', dispatchable: false, reason: 'blocked', detail: n.blockedReason || n.lastError || null };
        }
        continue;
      }
      if (n.state === 'gated') {
        counts.gated += 1;
        if (n.todo) {
          counts.runnable += 1;
          counts.runnableUndispatched += 1;
          const held = classifyUndispatched(n);
          undispatchedReasons.push(held.reason);
          nodeReasons[id] = { state: 'gated', dispatchable: true, reason: held.reason, detail: held.detail, ...(held.limitSource ? { limitSource: held.limitSource } : {}) };
        } else {
          nodeReasons[id] = { state: 'gated', dispatchable: false, reason: 'gated', detail: n.gateReason || null };
        }
        continue;
      }
      if (n.state === 'waiting') {
        counts.waiting += 1;
        if (n.todo) {
          counts.runnable += 1;
          counts.runnableUndispatched += 1;
          const held = classifyUndispatched(n);
          undispatchedReasons.push(held.reason);
          nodeReasons[id] = { state: 'waiting', dispatchable: true, reason: held.reason, detail: held.detail, ...(held.limitSource ? { limitSource: held.limitSource } : {}) };
        } else {
          nodeReasons[id] = {
            state: 'waiting', dispatchable: false,
            reason: n.waiting?.patchWait ? 'patch_waiting' : 'external_waiting',
            detail: n.waiting?.statusReason || n.waiting?.reason || null,
          };
        }
        continue;
      }
      if (n.state === 'pending') {
        const deps = Array.isArray(node.depends_on) ? node.depends_on : [];
        if (blockedClosure.has(id)) {
          counts.upstreamBlocked += 1;
          const waitingOn = deps.filter(dep => blockedSet.has(dep) || blockedClosure.has(dep));
          nodeReasons[id] = { state: 'pending', dispatchable: false, reason: 'upstream_blocked', detail: `上游节点受阻：${waitingOn.join('、') || blockedIds.join('、')}`, waitingOn: waitingOn.length ? waitingOn : blockedIds };
          continue;
        }
        const unfinished = deps.filter(dep => st.nodes[dep]?.state !== 'accepted');
        if (unfinished.length) {
          counts.dependencyWaiting += 1;
          nodeReasons[id] = { state: 'pending', dispatchable: false, reason: 'dependency_waiting', detail: `等待依赖节点完成：${unfinished.join('、')}`, waitingOn: unfinished };
          continue;
        }
        counts.runnable += 1;
        counts.runnableUndispatched += 1;
        const held = classifyUndispatched(n);
        undispatchedReasons.push(held.reason);
        nodeReasons[id] = { state: 'pending', dispatchable: true, reason: held.reason, detail: held.detail, ...(held.limitSource ? { limitSource: held.limitSource } : {}) };
        continue;
      }
      // dev / review
      if (n.verifying) {
        counts.verifying += 1;
        nodeReasons[id] = { state: n.state, dispatchable: false, reason: 'verifying', detail: '正在执行控制器验证' };
        continue;
      }
      if (n.todo) {
        counts.runnable += 1;
        counts.runnableUndispatched += 1;
        const held = classifyUndispatched(n);
        undispatchedReasons.push(held.reason);
        nodeReasons[id] = { state: n.state, dispatchable: true, reason: held.reason, detail: held.detail, ...(held.limitSource ? { limitSource: held.limitSource } : {}) };
        continue;
      }
      const run = latestOf(id, n.state);
      const obs = run ? observedHubStates.get(run.runId) : null;
      const hubState = run?.status === 'unknown' ? 'unknown' : (obs?.status ?? (run?.hub?.hubRunId ? 'queued' : null));
      if (run?.status === 'unknown' || hubState === 'unknown') {
        counts.unknown += 1;
        nodeReasons[id] = {
          state: n.state, dispatchable: false, reason: 'unknown_status',
          detail: run?.quarantine ? 'Hub 状态未知，槽位已隔离' : 'Hub 状态未知，观察期内不重复派发也不释放槽位',
          hubState: 'unknown',
        };
        continue;
      }
      if (!run?.hub?.hubRunId) {
        counts.runnable += 1;
        counts.runnableUndispatched += 1;
        const reason = n.lastError ? 'dispatch_error' : 'dispatch_pending';
        undispatchedReasons.push(reason);
        nodeReasons[id] = { state: n.state, dispatchable: true, reason, detail: n.lastError || '待派发到中台' };
        continue;
      }
      if (hubState === 'claimed') {
        counts.running += 1;
        nodeReasons[id] = { state: n.state, dispatchable: false, reason: 'running', detail: null, hubState: 'claimed' };
        continue;
      }
      if (hubState === 'queued') {
        counts.queuedAtHub += 1;
        const meta = run.hub?.dispatchMeta || null;
        let reason = 'hub_queued_unverified';
        let detail = '已投递中台排队，等待原因待核验';
        if (meta?.unrouted) {
          reason = meta.rulePaused ? 'rule_paused' : 'hub_unrouted';
          detail = meta.rulePaused ? `规则 ${meta.ruleName || ''} 已暂停，未产生执行轮次`.trim() : '中台未路由到任何规则，未产生执行轮次';
        } else if (meta?.hostDetoured) {
          reason = 'platform_detoured';
          detail = '目标宿主处于频限绕行中';
        } else if (obs?.queueReason) {
          reason = String(obs.queueReason);
          detail = null;
        }
        queuedReasons.push(reason);
        nodeReasons[id] = { state: n.state, dispatchable: false, reason, detail, hubState: 'queued' };
        continue;
      }
      counts.running += 1;
      nodeReasons[id] = { state: n.state, dispatchable: false, reason: 'running', detail: null, ...(hubState ? { hubState } : {}) };
    }

    let waitingReason = 'no_runnable_work';
    if (isTerminal(root.status)) waitingReason = 'terminal';
    else if (cancelling) waitingReason = 'dag_cancelling';
    else if (counts.runnableUndispatched > 0) {
      waitingReason = undispatchedReasons.find(r => r !== 'unverified') || 'unverified';
    } else if (counts.unknown > 0) waitingReason = 'unknown_status';
    else if (counts.queuedAtHub > 0) {
      waitingReason = queuedReasons.find(r => r !== 'hub_queued_unverified') || 'hub_queued_unverified';
    } else if (counts.running > 0 || counts.verifying > 0) {
      waitingReason = counts.dependencyWaiting > 0 ? 'dependency_waiting' : 'active';
    } else if (counts.blocked > 0 || counts.gated > 0) waitingReason = 'paused_or_gated';
    else if (counts.waiting > 0) waitingReason = 'external_waiting';
    else if (counts.dependencyWaiting > 0 || counts.upstreamBlocked > 0) waitingReason = 'dependency_waiting';

    return {
      limits: {
        slots: MAX_SLOTS,
        memThrottle: mem ? {
          enabled: true,
          limit: limits.memLimit,
          max: MAX_SLOTS,
          phase: mem.phase || 'normal',
          monitorOk: mem.monitor ? Boolean(mem.monitor.ok) : null,
          reason: mem.reason || null,
        } : {
          enabled: false,
          limit: MAX_SLOTS,
          max: MAX_SLOTS,
          phase: 'normal',
          monitorOk: memError ? false : null,
          reason: memError || null,
        },
        external: externalCap ? {
          limit: externalCap.limit,
          configured: externalCap.configured,
          source: externalCap.source,
          reason: externalCap.reason,
        } : null,
        effective: limits.effective,
        limitingFactor: limits.limitingFactor,
      },
      counts,
      waitingReason,
      nodes: nodeReasons,
    };
  };

  // 只在需要调度会话动手时叫醒：blocked、gated，以及整条链完成（根 run 变 done）。
  // dev/review/accepted 是控制器自己的推进，叫醒只会让调度会话空转一轮（2026-11-19 实测 17 次里大半空转）。
  // 瞬时错误仍归卡住巡检；claimed 过久、持续报错、gated 过久也由卡住巡检兜底。
  const externalDeliveryError = message => new DagRunError('EXTERNAL_DELIVERY_REJECTED', message);

  async function inspectExternalBatch(root, st, input) {
    const deliveries = Array.isArray(input?.deliveries) ? input.deliveries : null;
    if (!deliveries?.length) throw externalDeliveryError('外部交付对账必须提供 deliveries 完整批次');
    const pending = Object.entries(st.nodes).filter(([, n]) => n.state !== 'accepted').map(([id]) => id).sort();
    const seen = new Set();
    const byNode = new Map();
    for (const item of deliveries) {
      if (!item || typeof item !== 'object') throw externalDeliveryError('deliveries 项必须是对象');
      const keys = Object.keys(item).sort();
      const nodeId = typeof item.nodeId === 'string' ? item.nodeId.trim() : '';
      if (!nodeId || !st.nodes[nodeId]) throw externalDeliveryError('deliveries 包含未知节点');
      if (seen.has(nodeId)) throw externalDeliveryError(`deliveries 重复节点 ${nodeId}`);
      seen.add(nodeId);
      const node = nodeList(root).find(value => value.id === nodeId);
      const integration = isIntegrationReview(node);
      const allowed = integration ? ['issueUrl', 'nodeId'] : ['nodeId', 'prUrl'];
      if (keys.length !== allowed.length || keys.some((key, index) => key !== allowed[index])) {
        throw externalDeliveryError(`节点 ${nodeId} 的对账输入只允许 ${allowed.join(', ')}`);
      }
      if (integration) {
        if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/issues\/\d+$/.test(String(item.issueUrl || ''))) throw externalDeliveryError('整合审阅必须提供精确 GitHub Issue URL');
        if (item.issueUrl !== node.issue_url) throw externalDeliveryError('整合审阅必须绑定计划快照指定的 Issue');
        if (typeof inspectIntegrationReview !== 'function') throw externalDeliveryError('整合审阅缺少可信核验器');
        const verified = await inspectIntegrationReview({ root, node, issueUrl: item.issueUrl });
        if (!verified?.closed) throw externalDeliveryError(`整合审阅 ${nodeId} 尚未被可信来源确认关闭`);
        byNode.set(nodeId, { kind: 'integration', node, issueUrl: item.issueUrl, verified });
        continue;
      }
      if (!/^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+$/.test(String(item.prUrl || ''))) throw externalDeliveryError(`节点 ${nodeId} 必须提供精确 GitHub PR URL`);
      if (typeof inspectExternalDelivery !== 'function') throw externalDeliveryError('外部交付缺少可信 PR 核验器');
      const verified = await inspectExternalDelivery({ root, node, nodeId, prUrl: item.prUrl });
      const headSha = String(verified?.headSha || '').trim();
      const mergeCommit = String(verified?.mergeCommit || '').trim();
      const reviewedHeadSha = String(verified?.reviewedHeadSha || '').trim();
      if (verified?.merged !== true || !COMMIT_SHA.test(headSha) || !COMMIT_SHA.test(mergeCommit) || reviewedHeadSha !== headSha) {
        throw externalDeliveryError(`节点 ${nodeId} 的 PR 未同时满足已合入、精确独立审阅与提交证据`);
      }
      const scopes = [...(node.contract?.files || []), ...(node.files || [])].map(normalizeProjectPath);
      const files = Array.isArray(verified?.files) ? verified.files.map(normalizeProjectPath) : null;
      if (!scopes.length || !files?.length || files.some(file => !scopes.some(scope => file === scope || file.startsWith(scope + '/')))) {
        throw externalDeliveryError('节点 ' + nodeId + ' 的 PR 改动超出冻结文件范围或缺少文件清单');
      }
      let design = null;
      if (node.contract?.design) {
        if (typeof verifyExternalDesign !== 'function') throw externalDeliveryError(`设计节点 ${nodeId} 缺少冻结设计核验器`);
        design = await verifyExternalDesign({ root, node, nodeId, commit: headSha, prUrl: item.prUrl, delivery: verified });
        if (!design?.ok) throw externalDeliveryError(`设计节点 ${nodeId} 的冻结设计核验未通过`);
      }
      byNode.set(nodeId, { kind: 'code', node, prUrl: item.prUrl, verified: { ...verified, headSha, mergeCommit, reviewedHeadSha }, design });
    }
    if (JSON.stringify([...seen].sort()) !== JSON.stringify(pending)) throw externalDeliveryError('外部交付对账必须完整覆盖所有未验收节点');
    for (const nodeId of pending) {
      const node = nodeList(root).find(value => value.id === nodeId);
      for (const dependency of node?.depends_on || []) if (st.nodes[dependency]?.state !== 'accepted' && !byNode.has(dependency)) {
        throw externalDeliveryError(`节点 ${nodeId} 的依赖 ${dependency} 未在同一批次中验收`);
      }
    }
    return byNode;
  }

  async function stopExternalDeliveryWorkers(root, st, nodeIds) {
    const runs = [];
    const wanted = new Set(nodeIds);
    for (const run of await instanceRuns(root)) {
      if (!wanted.has(run.nodeId) || !['dev', 'review'].includes(run.role) || isTerminal(run.status)) continue;
      if (!run.hub?.hubRunId) throw externalDeliveryError(`节点 ${run.nodeId} 的在途 worker 缺少 Hub 身份，拒绝对账`);
      const status = await hub.getRun(run.hub.hubRunId);
      if (status?.status === 'unknown') throw externalDeliveryError(`节点 ${run.nodeId} 的 Hub worker 状态未知，拒绝对账`);
      runs.push({ nodeId: run.nodeId, run });
    }
    for (const { nodeId, run } of runs) {
      let status = await hub.getRun(run.hub.hubRunId);
      if (!HUB_TERMINAL.has(status?.status)) {
        await hub.cancel(run.hub.hubRunId);
        status = await hub.getRun(run.hub.hubRunId);
      }
      if (!HUB_TERMINAL.has(status?.status)) throw externalDeliveryError(`节点 ${nodeId} 的 Hub worker 尚未终结，拒绝写入验收状态`);
    }
    for (const { run } of runs) if (!isTerminal(store.getRun(run.runId).status)) store.cancel(run.runId, { reason: 'external-delivery-reconciled' });
    for (const nodeId of nodeIds) {
      const n = st.nodes[nodeId];
      if (n.slot != null && !(await releaseNodeSlot(root, st, nodeId))) throw externalDeliveryError(`节点 ${nodeId} 的槽位未能安全释放`);
    }
  }

  async function reconcileDelivery(input) {
    return withControllerAsyncLock(store?.directory, rootRunId, async () => {
      const root = loadRoot();
      if (isTerminal(root.status)) throw externalDeliveryError('DAG 已终结，不能再对账');
      tickBaseline = captureBaseline(root);
      tickAuditedMerges = new Set();
      parkedThisTick = new Set();
      const st = load(root);
      const evidence = await inspectExternalBatch(root, st, input);
      await stopExternalDeliveryWorkers(root, st, [...evidence.keys()]);
      for (const node of nodeList(root)) {
        const delivery = evidence.get(node.id);
        if (!delivery) continue;
        const n = st.nodes[node.id];
        if (delivery.kind === 'integration') {
          n.externalDelivery = { source: 'external-delivery-reconciliation', issueUrl: delivery.issueUrl, closedAt: delivery.verified.closedAt || null, verifiedAt: new Date(now()).toISOString() };
          n.state = 'accepted'; n.slot = null; n.todo = null; n.lastError = null;
          continue;
        }
        const v = delivery.verified;
        store.registerPr(root.runId, node.id, delivery.prUrl);
        store.markPrMerged(root.runId, delivery.prUrl, { mergeCommit: v.mergeCommit });
        n.prUrl = delivery.prUrl; n.commit = v.headSha; n.mergeCommit = v.mergeCommit;
        n.codeReviewAccepted = true; n.codeReviewStatus = 'accepted';
        n.codeReviewEvidence = { source: 'independent-review', deliverySource: 'external-delivery-reconciliation', runId: `external:${node.id}:${v.mergeCommit}`, commit: v.headSha, reviewedHeadSha: v.reviewedHeadSha, verifiedAt: new Date(now()).toISOString() };
        n.externalDelivery = { source: 'external-delivery-reconciliation', prUrl: delivery.prUrl, prNumber: v.prNumber ?? null, headSha: v.headSha, mergeCommit: v.mergeCommit, reviewedHeadSha: v.reviewedHeadSha, mergedAt: v.mergedAt || null, verifiedAt: new Date(now()).toISOString() };
        if (delivery.design) { n.designConformance = true; n.designStatus = 'accepted'; n.designEvidenceState = 'pass'; n.designEvidence = delivery.design.evidence || null; n.designEvidenceIdentity = delivery.design.identity || null; }
        else { n.designConformance = null; n.designStatus = 'not-required'; n.designEvidenceState = 'not-required'; }
        n.state = 'accepted'; n.slot = null; n.todo = null; n.lastError = null; delete n.verifying;
      }
      persist(root, st);
      if (Object.values(st.nodes).every(n => n.state === 'accepted' && n.slot == null)) store.finishRoot(root.runId, 'done');
      return snapshot(loadRoot());
    });
  }

  const PROGRESS_WAKE = new Set(['blocked', 'gated']);
  const snapshot = (root = loadRoot(), progress = []) => {
    const st = load(root); const slots = {};
    for (const [id, n] of Object.entries(st.nodes)) {
      if (n.slot != null) slots[n.slot] = id;
      // 刚登记的修复 PR 立即可见，不必等下一 tick 镜像；已排复审待办的保留核验后的合入态。
      if (n.state === 'waiting' && n.waiting?.patchWait && !n.todo) n.waiting.patches = registeredPatches(root, id, n.waiting);
    }
    const dispatchStatus = root.publish?.dispatchStatus
      ? structuredClone(root.publish.dispatchStatus)
      : computeDispatchStatus(root, st, []);
    return {
      runId: root.runId, status: root.status, nodes: st.nodes, slots, approachChanges: st.approachChanges,
      capacity: currentLimits().effective, ...(mem ? { memThrottle: mem } : {}), dispatchStatus, progress,
    };
  };

  return {
    snapshot: () => snapshot(),
    cancel() {
      return withRunDirMutationLock(store?.directory, rootRunId, () => store.updateRun(rootRunId, { publish: { cancelRequested: true } }));
    },
    // blocked 节点复活入口：阻塞源消失（Hub 证据/用户确认）后由调度方/控制台调用，下一 tick 以新 attempt 重派。
    revive(nodeId, reason, { evidence = '' } = {}) {
      const result = reviveNode(store, loadRoot(), nodeId, reason, { evidence, at: now() });
      // 场外接手即旧 attempt 的卡片失效（#713）：best-effort 立即结案；失败由验收回路与孤儿卡巡检兜底。
      if (cards) void closeLaneCards(loadRoot(), nodeId, `已由 dag.revive 接手（${reason}）`)
        .catch(error => log(`[dag] 节点 ${nodeId} revive 结案关联卡片失败（验收/巡检兜底）：${msg(error)}`));
      return result;
    },
    registerPatch(input) {
      return withRunDirMutationLock(store?.directory, rootRunId, () => store.registerReworkPatch(rootRunId, input));
    },
    requestPatchCheck({ nodeId = null, repo = null, prNumber = null } = {}) {
      const cleanNodeId = typeof nodeId === 'string' && nodeId.trim() ? nodeId.trim() : null;
      const cleanRepo = typeof repo === 'string' && repo.trim() ? repo.trim() : null;
      const num = Number(prNumber);
      const cleanPr = Number.isSafeInteger(num) && num > 0 ? num : null;
      if (!cleanNodeId && !(cleanRepo && cleanPr)) return false;
      const key = `${cleanNodeId || '*'}:${(cleanRepo || '').toLowerCase()}#${cleanPr || 0}`;
      pendingPatchChecks.set(key, { nodeId: cleanNodeId, repo: cleanRepo, prNumber: cleanPr });
      return true;
    },
    reconcileDelivery(input) {
      return reconcileDelivery(input);
    },
    releaseNode(nodeId) {
      return withControllerAsyncLock(store?.directory, rootRunId, async () => {
        const root = loadRoot();
        tickBaseline = captureBaseline(root);
        tickAuditedMerges = new Set();
        parkedThisTick = new Set();
        const st = load(root);
        if (st.nodes[nodeId]?.verifying) return false;
        try { return await releaseNodeSlot(root, st, nodeId); } finally { persist(root, st); }
      });
    },
    tick() {
      return withControllerAsyncLock(store?.directory, rootRunId, async () => {
        const root = loadRoot(); if (isTerminal(root.status)) return snapshot(root);
        tickBaseline = captureBaseline(root);
        tickAuditedMerges = new Set();
        parkedThisTick = new Set();
        const st = load(root);
      refreshThrottle();
      const before = Object.fromEntries(Object.entries(st.nodes).map(([id, n]) => [id, { error: n.lastError, since: n.errorSince, count: n.errorCount, state: n.state }]));
      try {
        if (root.publish?.cancelRequested) await cancelStep(root, st);
        else {
          // 先清再推进：advanceNode 自己写入的 lastError（未抛出的拒绝补发等）要保留，才能累计成卡住。
          for (const id of Object.keys(st.nodes)) { st.nodes[id].lastError = null; try { await advanceNode(root, st, id); } catch (error) { st.nodes[id].lastError = msg(error); } }
          // 已验收节点在合并那一刻若 Hub run 还没落终态，onDone 里的 releaseNodeSlot 会被 fail-closed 拒绝；
          // 先于 runTodo 与 dispatchReady 补释放，避免本轮刚空出的槽位让待复活/待重派节点白等一轮。
          for (const [id, n] of Object.entries(st.nodes)) {
            if (n.state !== 'accepted' || n.slot == null) continue;
            try {
              // 释放被拒（Hub 还没终态）不能静默：写进 lastError 让卡住巡检在阈值后唤醒调度方，
              // 否则 root 因为「槽位没还干净」一直不收尾，却没有任何告警源看得见。
              if (!(await releaseNodeSlot(root, st, id)) && n.slot != null) n.lastError = `已验收节点 ${id} 槽位 ${n.slot} 待释放：Hub run 尚未终态，下一轮重试`;
            } catch (error) { n.lastError = msg(error); }
          }
          try { await reviewBlocked(root, st); } catch (error) { st.lastError = msg(error); }
          try { await reviewWaiting(root, st); } catch (error) { st.lastError = msg(error); }
          for (const id of Object.keys(st.nodes)) if (st.nodes[id].todo) { try { await runTodo(root, st, id); } catch (error) { st.nodes[id].lastError = msg(error); } }
          try { await dispatchReady(root, st); } catch (error) { st.lastError = msg(error); }
          // 收尾要等槽位都还干净：最后一个节点验收时若补释放被拒，root 一终结就再没有 tick 来补。
          if (Object.values(st.nodes).length && Object.values(st.nodes).every(n => n.state === 'accepted' && n.slot == null)) store.finishRoot(root.runId, 'done');
        }
        // 已验收/已取消节点的同 lane 残留卡自动结案（#713）：主人在卡片上答复过、节点已由场外 revive
        // 或合并收口时，卡片不得永久滞留。失败不阻断 DAG，留到下轮 tick 重试（laneCardsClosed 未置位）。
        if (cards) for (const [id, n] of Object.entries(st.nodes)) {
          if (!['accepted', 'cancelled'].includes(n.state) || n.laneCardsClosed) continue;
          try { await closeLaneCards(root, id, n.state === 'accepted' ? '节点已验收合并' : 'DAG 已取消'); n.laneCardsClosed = true; }
          catch (error) { n.lastError = msg(error); }
        }
        // 链终结（done 或 cancelled）后收掉遗留的非终态孤儿 run——派发中途失败、已被更新的
        // attempt 取代却永远停在 queued 的旧 run。只动被取代的，不碰活着的；否则占"每项目一条活跃 DAG"名额。
        if (isTerminal(loadRoot().status)) closeoutSupersededRuns(store, root.runId, { log });
      } finally {
        trackPersistentErrors(st, before, now());
        let dispatchStatus;
        try { dispatchStatus = computeDispatchStatus(loadRoot(), st, await readRuns()); }
        catch { dispatchStatus = undefined; }
        persist(root, st, dispatchStatus);
        if (!isTerminal(loadRoot().status)) { try { persistThrottle(loadRoot()); } catch (error) { log(`[dag] 写入内存降级状态失败：${msg(error)}`); } }
      }
      const progress = [];
      const at = now();
      for (const [id, n] of Object.entries(st.nodes)) {
        const prev = before[id] || {};
        // at 让「返工后再次进入同一状态」得到不同的事件 ID；同一份快照重投时 at 不变，仍然幂等。
        // waiting 已约自动复活的不叫醒（无需调度会话动手）；缺 dueAt 的等待无法自动复活，必须叫醒人工接手。
        if (n.state !== prev.state && (PROGRESS_WAKE.has(n.state) || (n.state === 'waiting' && !Number.isFinite(n.waiting?.dueAtMs)))) {
          progress.push({ nodeId: id, from: prev.state ?? null, to: n.state, at });
        }
      }
        // 整条链完成：本轮 finishRoot 把根 run 从非终态变成 done。终态后 tick 直接返回，所以只会出现这一次。
        if (!isTerminal(root.status) && loadRoot().status === 'done') progress.push({ nodeId: ROOT_NODE, from: root.status, to: 'done', at });
        return snapshot(loadRoot(), progress);
      });
    },
  };
}
