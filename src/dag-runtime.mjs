// DAG 生产装配（Spec §7）：把无模型控制器接到真实的槽位 worktree、Hub 事件/run 与 gh。
// 节点工作经 Hub DAG 事件派发，由对应规则绑定的 worker 执行。
// 只装配、不放权：publish/merge/close 等动作仍由授权快照在 dag-publish 层逐项门禁。
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { createController, HUB_TERMINAL, verificationTail } from './dag-controller.mjs';
import { extractApprovedShaFromComments } from './dag-controller.mjs';
import { createGhAdapter } from './dag-gh.mjs';
import { canonicalizeRepo, repoFromRemote, sameRepo } from './pr-review-chain.mjs';
import { acquireControllerLock } from './dag-lock.mjs';
import { createPublisher } from './dag-publish.mjs';
import { ROOT_NODE, belongsToRoot, createRunStore, isTerminal, RECEIPT_DIAG_CATEGORIES, redactDiagText } from './dag-run.mjs';
import { TERMINAL_STATUS_LABELS } from './node-events.mjs';
import { registerSessionArtifact, validateArtifactPath } from './artifacts.mjs';
import { SessionArchive, resolveContinuationChain } from './session-archive.mjs';
import { createDeliveryRecordStore, createProgressNotifier, createSentStore, createWakeHistoryStore, deliveryRecordFile, reconcileDeliveryRecords, wakeHistoryFile, wakeSentFile } from './dag-stall.mjs';
import { createSlotRuntime, seg } from './dag-slots.mjs';
import { createSharedDeps } from './dag-deps.mjs';
import * as wip from './dag-wip.mjs';
import { hubRequest } from './hub.mjs';
import { verifyDesign as defaultVerifyDesign } from './design-verify.mjs';
import { designContractDigest } from './design-baseline.mjs';
import { normalizeProjectPath } from './dag.mjs';
import { ensureMirror } from './dag-mirror.mjs';
import { recordVerifyTelemetry, sanitizeVerifyChildEnv } from './verify-budget.mjs';
import { loadEnabledTiers } from './dag-tier.mjs';
import { createCrossPlatformApproachChooser, NO_CROSS_PLATFORM_ROUTE, NO_CROSS_PLATFORM_SAME_TIER } from './dag-approach.mjs';
import { dagAgentHost, dagEventType, dagPlatformRoute, dagRoute, dagRouteTarget, dagSource, isDagHostDetoured, readDagRules } from './dag-routing.mjs';
import { readDetours } from './detour.mjs';
import { collectHubRuns, withHubUsage } from './dag-service.mjs';
import { closeSharedHubDb, createHubCardReaders, createUsageRunsReader } from './hub-usage-db.mjs';
import { readHubSnapshotState } from './card-closeout.mjs';
import { readRuleOptions } from './rules.mjs';
import { attachOfficialCostToNodeRuns } from './official-cost.mjs';
import { resolveRunModel } from './run-model.mjs';
import { collectUnpricedReasons } from '../mobile/src/core/billing.mjs';

export { dagEventType } from './dag-routing.mjs';

export const MIN_POLL_MS = 5000;
export const DEFAULT_IDLE_POLL_MS = 60_000;
export const MAX_IDLE_POLL_MS = 120_000;
export const DEFAULT_WAKE_COALESCE_MS = 25;
const SWEEP_STATE_FILE = 'pr-review-chain-state.json';
const SEEN_SWEEP_MERGED_LIMIT = 500;

/**
 * 统一合并即时唤醒入口（Spec §2.7）：接受 config（读 _dagControllers）或控制器管理器实例。
 * 最佳努力唤醒，缺失或抛错绝不阻断调用方主请求。
 */
export function wakeDagControllers(target, signal = {}) {
  const manager = target && typeof target === 'object' && '_dagControllers' in target
    ? target._dagControllers
    : target;
  if (!manager || typeof manager !== 'object') return false;
  try {
    if (typeof manager.wake === 'function') { void manager.wake(signal); return true; }
    if (typeof manager.tickOnce === 'function') { void manager.tickOnce(); return true; }
  } catch { /* 唤醒失败不影响主流程 */ }
  return false;
}

/**
 * 按仓库与 PR 号匹配活跃等待补丁（G5）：仅命中非终态、未取消且处于 patchWait（无待办）的活跃补丁。
 * 绝不修改任何磁盘状态（包括 checkedAt），只返回待发一次性定向核对信号的目标清单。
 */
export function matchActivePatchWaits(runs, { repo = null, prNumber = null } = {}) {
  const cleanRepo = typeof repo === 'string' && repo.trim() ? repo.trim() : null;
  const num = Number(prNumber);
  if (!cleanRepo || !Number.isSafeInteger(num) || num <= 0) return [];
  const matched = [];
  for (const root of Array.isArray(runs) ? runs : []) {
    if (!root || root.nodeId !== ROOT_NODE || isTerminal(root.status) || root.publish?.cancelRequested) continue;
    const rootRepo = root.remoteUrl ? repoFromRemote(root.remoteUrl) : null;
    if (rootRepo && !sameRepo(rootRepo, cleanRepo)) continue;
    for (const [nodeId, node] of Object.entries(root.publish?.nodes || {})) {
      if (node?.state !== 'waiting' || node.waiting?.patchWait !== true || node.todo) continue;
      const waitRunId = node.waiting.runId || null;
      const registered = Array.isArray(root.publish?.reworkPatches?.[nodeId])
        ? root.publish.reworkPatches[nodeId].filter(p => p && (!waitRunId || p.waitRunId === waitRunId))
        : [];
      const patches = registered.length
        ? registered
        : (Array.isArray(node.waiting.patches) ? node.waiting.patches : []);
      const hit = patches.find(p =>
        p && !['closed', 'superseded'].includes(p.state)
        && Number(p.prNumber) === num
        && sameRepo(p.repo || rootRepo, cleanRepo));
      if (!hit) continue;
      matched.push({
        rootRunId: root.runId,
        nodeId,
        waitRunId,
        repo: hit.repo || rootRepo || cleanRepo,
        prNumber: num,
      });
    }
  }
  return matched;
}
const execFileAsync = promisify(execFile);
const COMMIT_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const GITHUB_PR_URL = new RegExp('^https://github\\.com/([^/]+/[^/]+)/pull/(\\d+)$');
const GITHUB_ISSUE_URL = new RegExp('^https://github\\.com/([^/]+/[^/]+)/issues/(\\d+)$');
// 单根 DAG 的控制器可能因大型 Git 操作或外部验证停滞。到期只隔离本根：
// 不取消未完成操作、不释放槽位，也不启动第二个 tick。
export const ROOT_TICK_TIMEOUT_MS = 60_000;
export const ROOT_TICK_START_GRACE_MS = 100;
const HUB_STATES = new Set(['queued', 'claimed', 'unknown', 'done', 'nothing', 'cancelled']);
const msg = error => String(error?.message || error).replace(/[\r\n]+/g, ' ');

// Hub 适配：hubRunId 即 Hub 事件号；事件 id 由 runId 决定，重复派发由 Hub 按 id 去重（幂等，不重复执行）。
// getRun 从事件结果推导状态：没有 run=queued；有多个 run 取最新；Hub 不可达抛错（由控制器本轮记 lastError，不改状态）。
// 授权按中台规则分治：/v1/events 的读与写用 source 密钥（中台要求事件「来源自己的密钥」），
// /v1/runs/:id/cancel 仍走 hubRequest 的 owner 默认（cancel 用 source 会被中台以「要本人自己的密钥」拒）。
// 纯文本回执兜底：worker 有时把回执写成 "advanceId=x runId=y ..." 而非 JSON。
// 能解析出 advanceId 即视为合法回执（evaluateAdvance 再校验字段一致性）；解析不出标记 malformed，
// 由 evaluateAdvance 判 stale（不计失败），避免同一次审阅被非结构化输出误计失败。
function parsePlainReceipt(text) {
  if (typeof text !== 'string' || !text.trim()) return null;
  // 逐段扫描 key=value，而不是按空白切 token：worker 常用全角分号/逗号连写
  // （"advanceId=x；runId=y；…"），只按空白切会把整条吞进第一个值，
  // 有效回执被判 advance-id-mismatch 后取消（2026-12-02 merge-cleanup review att2 实证）。
  const out = {};
  for (const match of text.matchAll(/([A-Za-z][A-Za-z0-9]*)=([^\s；，、]+)/g)) {
    const key = match[1], value = match[2];
    if (key === '') continue;
    out[key] = value === 'true' ? true : value === 'false' ? false : /^\d+$/.test(value) ? Number(value) : value;
  }
  return typeof out.advanceId === 'string' && out.advanceId.trim() ? out : null;
}

export function createHubAdapter({ config, request = hubRequest, project } = {}) {
  const outcome = eventNo => request(config, `/v1/events/${encodeURIComponent(eventNo)}`, { auth: 'source' });
  const newest = out => [...(out?.runs || [])].sort((a, b) => b.run - a.run)[0] || null;
  return {
    async dispatch({ run, slot, worktree, branch, expectedAdvanceId, tier, platform, tierBumped, prompt, saveRoute, onDispatchMeta }) {
      const cwd = project || run.project;
      const raw = readDagRules(config);
      const source = dagSource(config, raw);
      const enabledTier = tier && loadEnabledTiers(config?.root).has(tier) ? tier : null;
      const base = dagEventType(cwd, run.role);
      const tiered = enabledTier && dagEventType(cwd, `${run.role}.${enabledTier}`);
      const ordinary = () => {
        const tierRule = tiered && dagRoute(raw, source, tiered);
        const useTier = Boolean(tierRule?.when.types.includes(tiered));
        if (useTier) return { type: tiered, target: dagRouteTarget(raw, tierRule), actualTier: enabledTier };
        // 旧 rules.json 尚未重新保存、缺少 light 档审阅规则时，确定性回落 standard 并记录实际执行档位，
        // 禁止静默落回平台默认模型（dag.<slug>.review）。
        if (run.role === 'review' && enabledTier === 'light') {
          for (const fallbackTier of ['standard', 'heavy']) {
            const fallbackType = dagEventType(cwd, `review.${fallbackTier}`);
            const fallbackRule = dagRoute(raw, source, fallbackType);
            if (fallbackRule?.when.types.includes(fallbackType)) {
              return {
                type: fallbackType,
                target: dagRouteTarget(raw, fallbackRule),
                actualTier: fallbackTier,
                tierFallback: { requested: 'light', actual: fallbackTier, reason: 'missing-light-review-rule' },
              };
            }
          }
        }
        return { type: base, target: dagRouteTarget(raw, dagRoute(raw, source, base)), actualTier: null };
      };
      let selected = run.hub?.dispatchRoute;
      if (!selected && platform) {
        try {
          let candidate = dagPlatformRoute(raw, source, { project: cwd, role: run.role, tier: enabledTier, platform });
          let actualTier = enabledTier;
          let tierFallback = null;
          if (!candidate && run.role === 'review' && enabledTier === 'light') {
            for (const fallbackTier of ['standard', 'heavy']) {
              const alt = dagPlatformRoute(raw, source, { project: cwd, role: run.role, tier: fallbackTier, platform });
              if (alt) {
                candidate = alt;
                actualTier = fallbackTier;
                tierFallback = { requested: 'light', actual: fallbackTier, reason: 'missing-light-review-rule' };
                break;
              }
            }
          }
          if (candidate && !isDagHostDetoured(raw, readDetours(config), dagAgentHost(raw, platform))) {
            selected = { ...candidate, actualTier, ...(tierFallback ? { tierFallback } : {}) };
          }
        } catch { /* Without current quota evidence, keep the ordinary Hub route. */ }
      }
      const escalation = run.attemptReason === 'change-approach';
      const fallbackReason = tierBumped === false ? NO_CROSS_PLATFORM_SAME_TIER : NO_CROSS_PLATFORM_ROUTE;
      const route = selected || { ...ordinary(), ...(platform || escalation ? { reason: fallbackReason } : {}) };

      const post = async ({ type, target, fallback, actualTier, tierFallback }) => {
        const effectiveTier = actualTier || tier || null;
        const build = text => JSON.stringify({
          project: cwd, rootRunId: run.rootRunId || run.runId, runId: run.runId, nodeId: run.nodeId,
          role: run.role, generation: run.generation, attempt: run.attempt, slot, worktree, branch, expectedAdvanceId,
          model: target?.model ?? null, tier: effectiveTier,
          ...(tierFallback ? { requestedTier: tierFallback.requested, tierFallbackReason: tierFallback.reason } : {}),
          ...(target ? { platform: target.platform, agent: target.agent } : {}),
          prompt: text,
        });
        let detail = build(prompt);
        if (detail.length > 4000) {
          // 超限不截断：完整提示落盘，事件正文只放读取指引。
          const dir = path.join(config?.root || tmpdir(), 'dag-prompts');
          mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${seg(run.runId)}.md`);
          writeFileSync(file, `${prompt}\n`, 'utf8');
          detail = build(`提示全文过长，未放进事件。先完整阅读此文件再动手（含节点契约与回执模板，回执以其为准）：${file}`);
          if (detail.length > 4000) throw new Error('派发事件正文超过 4000 字符，拒绝截断派发');
        }
        const res = await request(config, '/v1/events', { method: 'POST', auth: 'source', body: {
          id: `dag:${run.runId}${fallback ? ':fallback' : ''}`, type, subject: `dag-${seg(run.nodeId)}`,
          summary: `DAG ${run.nodeId} ${run.role} g${run.generation}a${run.attempt}`.slice(0, 200), detail,
        } });
        if (!res || !Number.isInteger(res.event)) throw new Error('Hub 未返回事件号，派发未确认');
        return res;
      };
      if (!run.hub?.dispatchRoute && (platform || escalation)) saveRoute?.(route);
      let actual = route;
      let res = await post(route);
      if (selected && !route.reason && Array.isArray(res.routed) && !res.routed.length) {
        // Hub can pause a configured rule. Retry only after it confirms the first event started no run.
        actual = { ...ordinary(), fallback: true, reason: fallbackReason };
        saveRoute?.(actual);
        res = await post(actual);
      }
      if (typeof onDispatchMeta === 'function') {
        try {
          const matchedRule = raw ? dagRoute(raw, source, actual.type) : null;
          const matchedAgent = matchedRule?.to ? raw?.agents?.[matchedRule.to] : null;
          const posInt = value => (Number.isSafeInteger(value) && value > 0 ? value : null);
          const host = matchedRule?.to ? dagAgentHost(raw, matchedRule.to) : null;
          const hostDetoured = Boolean(host && raw && isDagHostDetoured(raw, readDetours(config), host));
          onDispatchMeta({
            eventType: actual.type,
            routed: Array.isArray(res.routed) ? [...res.routed] : null,
            unrouted: Array.isArray(res.routed) && res.routed.length === 0,
            ruleName: matchedRule?.name ?? null,
            rulePaused: matchedRule ? Boolean(matchedRule.paused === true || matchedRule.enabled === false) : null,
            ruleLimit: posInt(matchedRule?.parallel) ?? posInt(matchedRule?.maxActive),
            agentLimit: posInt(matchedAgent?.maxActive),
            hostDetoured,
          });
        } catch { /* 观测元数据采集失败不影响派发 */ }
      }
      return {
        hubRunId: res.event,
        ...(actual.actualTier ? { actualTier: actual.actualTier } : {}),
        ...(actual.tierFallback ? { tierFallback: actual.tierFallback } : {}),
        ...(actual.target || actual.reason ? { target: actual.target, reason: actual.reason } : {}),
      };
    },
    async getRun(eventNo) {
      let out;
      try { out = await outcome(eventNo); }
      catch (error) { if (error?.status === 404) return { status: 'unknown' }; throw error; }
      const hubRun = newest(out);
      if (!hubRun) return { status: 'queued' };
      const status = HUB_STATES.has(hubRun.state) ? hubRun.state : 'unknown';
      const receipts = (hubRun.events || []).filter(e => /\.advance$/.test(e?.type || '')).map(e => {
        try { return JSON.parse(e.detail); } catch { /* 非 JSON：尝试 key=value 纯文本回执 */ }
        const parsed = parsePlainReceipt(e.detail);
        if (parsed) return parsed;
        const item = { malformed: true };
        try {
          const raw = typeof e?.detail === 'string' ? e.detail : '';
          Object.defineProperties(item, {
            rawLength: { value: raw.length, enumerable: false, configurable: true },
            sample: { value: redactDiagText(raw, 160), enumerable: false, configurable: true },
          });
        } catch { /* 只读诊断元数据异常静默降级 */ }
        return item;
      });
      return { status: status === 'nothing' ? 'done' : status, receipts, hubRun: hubRun.run };
    },
    async cancel(eventNo) {
      const out = await outcome(eventNo);
      for (const hubRun of out?.runs || []) {
        if (HUB_TERMINAL.has(hubRun.state === 'nothing' ? 'done' : hubRun.state) || hubRun.state === 'unknown') continue;
        await request(config, `/v1/runs/${encodeURIComponent(hubRun.run)}/cancel`, { method: 'POST', body: {} });
      }
      return {};
    },
  };
}

// 验证命令按项目类型探测（#448）：此前固定 npm test，非 Node 项目（tjfund 等 Python DAG）无法配置自己的验证。
// 判据是项目根的确切构建文件，不做启发式猜测；都找不到时回退 npm test，保持既有行为。
// 传入 budget 时执行 verify-budget 定档的分档命令（Spec §2.3）：V0 文档守卫 / V1 test:base / V2 敏感·UI / V3 全量，
// 复合命令按 "&&" 拆成有序串行段。两条不变量（P1-2）：
// 1) 非 Node 项目（cwd 无 package.json，如 pyproject.toml/go.mod/Cargo.toml）绝不接受 budget——哪怕传入
//    budget.command 也保留原项目类型探测（pytest/go test/cargo test），不回落 npm test；
// 2) 外部 Node 仓的 budget 引用了不存在的 npm script 或测试文件时，整条回落目标仓完整测试（原探测/npm test），
//    绝不执行不存在的脚本或测试文件（空串 budget.command，如 projectKind=nonNode，自然走原探测）。
function readPackageJsonScripts(cwd) {
  try {
    const pkg = JSON.parse(readFileSync(path.join(cwd, 'package.json'), 'utf8'));
    return (pkg?.scripts && typeof pkg.scripts === 'object') ? pkg.scripts : null;
  } catch {
    return null;
  }
}

// 分档命令均为 npm/node 形态（无引号参数），按 "&&" 安全拆段。
function parseVerifyCommandSegments(command) {
  return String(command).split('&&').map(segment => segment.trim()).filter(Boolean).map(segment => {
    const [cmd, ...args] = segment.split(/\s+/);
    return { command: cmd, args, label: segment };
  });
}

// budget 分档命令对目标仓可执行性校验：npm run <script> 必须真实存在于 scripts；node 段的文件参数必须存在。
function budgetSegmentsExecutable(cwd, segments) {
  const scripts = readPackageJsonScripts(cwd);
  if (!scripts) return false;
  return segments.every(segment => {
    if (segment.command === 'npm') {
      if (segment.args[0] !== 'run') return true; // npm test 等保持既有行为
      const script = segment.args[1];
      return typeof script === 'string' && typeof scripts[script] === 'string' && scripts[script].trim() !== '';
    }
    if (segment.command === 'node') {
      return segment.args.filter(arg => !arg.startsWith('-')).every(file => existsSync(path.join(cwd, file)));
    }
    return true;
  });
}

export function detectVerifyCommand(cwd, budget = null) {
  const budgetCommand = String(budget?.command ?? '').trim();
  // P1-2：budget 仅在 Node 仓（cwd 有 package.json）生效，且每段引用的脚本/测试文件必须真实存在。
  if (budgetCommand && existsSync(path.join(cwd, 'package.json'))) {
    const segments = parseVerifyCommandSegments(budgetCommand);
    if (segments.length > 0 && budgetSegmentsExecutable(cwd, segments)) {
      return { command: segments[0].command, args: segments[0].args, label: budgetCommand, segments };
    }
  }
  const has = name => existsSync(path.join(cwd, name));
  const detected = has('package.json')
    ? { command: 'npm', args: ['test'], label: 'npm test' }
    : (has('pyproject.toml') || has('pytest.ini') || has('tox.ini') || has('setup.cfg'))
      ? { command: 'python3', args: ['-m', 'pytest', '-q'], label: 'python3 -m pytest -q' }
      : has('go.mod')
        ? { command: 'go', args: ['test', './...'], label: 'go test ./...' }
        : has('Cargo.toml')
          ? { command: 'cargo', args: ['test', '-q'], label: 'cargo test -q' }
          : { command: 'npm', args: ['test'], label: 'npm test' };
  return { ...detected, segments: [detected] };
}

function formatVerifyOutcome({ label, exitCode, timedOut, signal, stdout, stderr }) {
  const meta = timedOut && signal
    ? `, timeout/signal=${signal}`
    : timedOut
      ? ', timeout'
      : signal
        ? `, signal=${signal}`
        : '';
  const header = `[verify] ${label} (exit=${exitCode}${meta})`;
  const errClean = String(stderr ?? '').trim() ? verificationTail(String(stderr)).trimEnd() : '';
  const outClean = String(stdout ?? '').trim() ? verificationTail(String(stdout)).trimEnd() : '';
  const budget = Math.max(0, 2000 - header.length - 1);
  let body = '';
  if (errClean && outClean) {
    const errHeader = '[stderr]\n';
    const outHeader = '\n[stdout]\n';
    const avail = Math.max(0, budget - errHeader.length - outHeader.length);
    const minOut = Math.min(outClean.length, Math.floor(avail * 0.35));
    const errAlloc = Math.min(errClean.length, Math.max(0, avail - minOut));
    const outAlloc = Math.min(outClean.length, Math.max(0, avail - errAlloc));
    body = `${errHeader}${errClean.slice(-errAlloc)}${outHeader}${outClean.slice(-outAlloc)}`;
  } else if (errClean) {
    const errHeader = '[stderr]\n';
    body = `${errHeader}${errClean.slice(-Math.max(0, budget - errHeader.length))}`;
  } else if (outClean) {
    body = outClean.slice(-budget);
  }
  const tail = (body ? `${header}\n${body}` : header).slice(0, 2000);
  return {
    exitCode,
    command: label,
    ...(timedOut ? { timedOut: true } : {}),
    ...(signal ? { signal } : {}),
    tail,
  };
}

// 验证执行（Spec §2.3）：支持 budget 分档命令（&& 段串行执行、首段失败即停），兼容无 budget 旧调用。
// 子进程环境经 sanitizeVerifyChildEnv 净化——AGENT_AUTOLOOP_* 隔离键绝不暴露给测试子进程；保留临时 HOME 清理与工作区干净不变量。
export const defaultRunTests = (cwd, { timeoutMs = 20 * 60 * 1000, budget = null, command: commandOpt = null } = {}) => new Promise(resolve => {
  const detected = detectVerifyCommand(cwd, budget ?? (String(commandOpt ?? '').trim() ? { command: commandOpt } : null));
  const segments = (Array.isArray(detected.segments) && detected.segments.length > 0) ? detected.segments : [detected];
  const home = mkdtempSync(path.join(tmpdir(), 'dag-test-home-'));
  const childEnv = { ...sanitizeVerifyChildEnv(process.env), HOME: home, TMPDIR: tmpdir(), NODE_OPTIONS: '' };
  const deadline = Date.now() + timeoutMs;
  let lastOutput = null;
  let index = 0;
  const finish = error => {
    rmSync(home, { recursive: true, force: true });
    const timedOut = Boolean(error && (error.killed === true || error.code === 'ETIMEDOUT'));
    const signal = typeof error?.signal === 'string' && error.signal ? error.signal : null;
    const exitCode = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
    resolve(formatVerifyOutcome({ label: detected.label, exitCode, timedOut, signal, stdout: lastOutput?.stdout, stderr: lastOutput?.stderr }));
  };
  const runNextSegment = () => {
    const segment = segments[index];
    execFile(segment.command, segment.args, {
      cwd, timeout: Math.max(1000, deadline - Date.now()), maxBuffer: 32 * 1024 * 1024, env: childEnv,
    }, (error, stdout, stderr) => {
      lastOutput = { stdout, stderr };
      if (error) return finish(error);
      index += 1;
      if (index < segments.length) return runNextSegment();
      finish(null);
    });
  };
  runNextSegment();
});

// blocked 证据复查：从未派发（阻塞源是本地）且 Hub 可达 → 证据消失；已派发 → 以 Hub run 活性为证据，
// 终态即证据消失自动复活，存活/探测失败保守维持。已派发后回执畸形不再永久卡死（2026-11-22 回执韧性改造）。
export async function probeHubLiveness(config, { request = hubRequest, fetchImpl = globalThis.fetch } = {}) {
  // 未派发探活只确认中台进程在线：走免鉴权 GET /healthz（不带 owner 密钥），不再读全量 /v1/state。
  if (request !== hubRequest) return request(config, '/healthz');
  if (!config?.hubUrl) throw new Error('缺少中台地址，无法探活');
  const base = String(config.hubUrl).replace(/\/+$/, '');
  let response;
  try {
    response = await fetchImpl(`${base}/healthz`, { signal: AbortSignal.timeout(5000) });
  } catch (error) {
    throw new Error(`中台 /healthz 探活失败：${error.message}`);
  }
  if (!response.ok) throw new Error(`中台 /healthz 探活返回 ${response.status}`);
  const body = await response.json().catch(() => null);
  if (body && body.ok === false) throw new Error('中台 /healthz 报告未就绪');
  return body;
}

export function createBlockedEvidence({ request = hubRequest, config }) {
  return async ({ run }) => {
    if (!run.hub?.hubRunId) {
      await probeHubLiveness(config, { request });
      return { blocked: false, detail: '从未派发，Hub 可达，自动复活' };
    }
    // 已派发：以 Hub run 活性为阻塞证据。hubRunId 存在性恒真，拿它当证据等于永久阻塞
    // （2026-11-22 tab-swipe 事故：审阅已交回但回执不合契约，节点卡死三天无人接手）。
    // worker 已交回终态（done/nothing/cancelled/failed）即证据消失，自动复活走既有重派/换打法阶梯；
    // 仍存活（claimed/queued/unknown）维持阻塞；探测出错保守维持，不静默放行。
    let out;
    try {
      out = await request(config, `/v1/events/${encodeURIComponent(run.hub.hubRunId)}`, { auth: 'source' });
    } catch (error) {
      if (error?.status === 404) return { blocked: false, detail: 'Hub 事件已不存在，阻塞证据消失' };
      return { blocked: true, detail: `Hub 探测失败，保守维持阻塞：${error.message}` };
    }
    const newest = [...(out?.runs || [])].sort((a, b) => b.run - a.run)[0] || null;
    if (!newest) return { blocked: false, detail: 'Hub 事件无 run 记录（派发未落地），自动复活' };
    if (HUB_TERMINAL.has(newest.state)) return { blocked: false, detail: `Hub run ${newest.run} 已终态（${newest.state}），worker 已结束，自动复活` };
    return { blocked: true, detail: `Hub run ${newest.run} 仍 ${newest.state}，worker 未交回，维持阻塞` };
  };
}

// 每个运行目录一份共享依赖缓存（进程内复用，后台安装状态跨 DAG 共享）。
const sharedDepsByRoot = new Map();
export function sharedDepsFor(root, options = {}) {
  if (!root) return null;
  if (!sharedDepsByRoot.has(root)) sharedDepsByRoot.set(root, createSharedDeps({ root, log: console.error, ...options }));
  return sharedDepsByRoot.get(root);
}

function githubPrIdentity(prUrl, root) {
  const match = GITHUB_PR_URL.exec(String(prUrl || ''));
  const repo = repoFromRemote(root?.remoteUrl);
  if (!match || !repo || match[1] !== repo) throw new Error('PR URL 不属于 DAG 冻结的 GitHub remote');
  return { repo, number: match[2] };
}

function githubIssueIdentity(issueUrl, root) {
  const match = GITHUB_ISSUE_URL.exec(String(issueUrl || ''));
  const repo = repoFromRemote(root?.remoteUrl);
  if (!match || !repo || match[1] !== repo) throw new Error('Issue URL 不属于 DAG 冻结的 GitHub remote');
  return { repo, number: match[2] };
}

async function ghJson(cwd, args) {
  const { stdout } = await execFileAsync('gh', args, { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  try { return JSON.parse(stdout); } catch { throw new Error('GitHub CLI 返回不是合法 JSON'); }
}

async function ghPaginatedJson(cwd, endpoint) {
  const { stdout } = await execFileAsync('gh', ['api', '--paginate', '--slurp', endpoint], { cwd, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
  let pages;
  try { pages = JSON.parse(stdout); } catch { throw new Error('GitHub CLI 分页返回不是合法 JSON'); }
  if (!Array.isArray(pages) || pages.some(page => !Array.isArray(page))) throw new Error('GitHub CLI 分页返回不是文件列表');
  return pages.flat();
}

function createExternalDeliveryInspectors({ rootRun, rt, publisher, verifyDesign, store, baseRef }) {
  const inspectExternalDelivery = async ({ root, prUrl }) => {
    const { repo, number } = githubPrIdentity(prUrl, root);
    const value = await ghJson(root.mirrorPath, ['pr', 'view', number, '-R', repo, '--json', 'url,state,headRefOid,baseRefName,mergeCommit,mergedAt,comments']);
    const headSha = String(value?.headRefOid || '').trim();
    const mergeCommit = String(value?.mergeCommit?.oid || '').trim();
    if (value?.url !== prUrl || value?.state !== 'MERGED' || value?.baseRefName !== root.baseBranch || !COMMIT_SHA.test(headSha) || !COMMIT_SHA.test(mergeCommit)) {
      throw new Error('PR 未满足冻结 remote、目标分支或已合入提交要求');
    }
    const reviewedHeadSha = extractApprovedShaFromComments(value.comments, headSha, { merged: true, mergedAt: value.mergedAt });
    if (reviewedHeadSha !== headSha) throw new Error('PR 缺少同一 head 的独立审阅证据');
    await publisher.baseline();
    await rt.git(rt.project, ['merge-base', '--is-ancestor', mergeCommit, baseRef]);
    const files = (await ghPaginatedJson(root.mirrorPath, `repos/${repo}/pulls/${number}/files?per_page=100`)).map(file => normalizeProjectPath(file?.filename));
    if (!files?.length) throw new Error('PR 缺少可信改动文件清单');
    return { merged: true, prNumber: Number(number), headSha, mergeCommit, reviewedHeadSha, mergedAt: value.mergedAt || null, files };
  };
  const verifyExternalDesign = async ({ root, node, nodeId, commit }) => {
    if (typeof verifyDesign !== 'function') throw new Error('设计 verifier 不可用');
    const contract = node.contract?.design;
    if (!contract || !root.designBaseline) throw new Error('设计节点缺少冻结设计基线');
    const evidenceDir = path.join(store.directory, 'design-evidence', root.runId, nodeId, 'external', commit);
    const result = await verifyDesign({ nodeId, project: root.mirrorPath, commit, designBaseline: root.designBaseline, contract, evidenceDir });
    const evidence = result?.evidence;
    const contractDigest = designContractDigest({ designDigest: root.designBaseline.designDigest, contract });
    if (result?.ok !== true || result?.status !== 'pass' || !evidence
      || evidence.commit !== commit || evidence.designDigest !== root.designBaseline.designDigest
      || evidence.contractDigest !== contractDigest || evidence.verifierOk !== true
      || !Array.isArray(evidence.checks) || evidence.checks.some(check => check?.ok !== true)
      || (Array.isArray(evidence.knownDeviations) && evidence.knownDeviations.length)) {
      throw new Error('冻结设计验证未产生当前提交的完整通过证据');
    }
    return { ok: true, evidence, identity: { source: 'external-delivery-reconciliation', commit, designDigest: evidence.designDigest, contractDigest, status: 'pass' } };
  };
  const inspectIntegrationReview = async ({ root, issueUrl }) => {
    const { repo, number } = githubIssueIdentity(issueUrl, root);
    const value = await ghJson(root.mirrorPath, ['issue', 'view', number, '-R', repo, '--json', 'url,state,closedAt']);
    if (value?.url !== issueUrl || value?.state !== 'CLOSED' || !value?.closedAt) throw new Error('整合审阅 Issue 尚未由可信 GitHub 状态确认关闭');
    return { closed: true, closedAt: value.closedAt };
  };
  return { inspectExternalDelivery, verifyExternalDesign, inspectIntegrationReview };
}

// /v1/state 的 cards 只含未结案（open）卡片，主人已经答复的卡片落在 recentCards（state=done）
// ——2026-12-17 苏州话链 t4-smoke-verify 事故：控制器只读 cards，owner-decision 停靠等不到答复，
// 节点只能干等到远期 dueAt 或人工 revive（主人答复后整条链静默停住）。两段并集去重，同 id 以 cards 段为准。
export function mergeHubCards(state) {
  const byId = new Map();
  for (const card of [...(state?.cards || []), ...(state?.recentCards || [])]) {
    const id = Number(card?.id);
    if (!Number.isSafeInteger(id) || id <= 0 || byId.has(id)) continue;
    byId.set(id, card);
  }
  return [...byId.values()];
}

// 控制器侧可选非阻塞验证耗时遥测（Spec §2.3）：0600 追加写、路径只位于控制面运行目录（绝不传给测试子进程），
// 任何写盘失败静默吞掉，绝不阻塞验证/调度主链路；未配置路径时为 no-op。
export function createVerifyTelemetryRecorder({ telemetryPath = null, rootRunId = null, now = Date.now } = {}) {
  const target = String(telemetryPath ?? '').trim();
  if (!target) return () => {};
  return (opts = {}, result = {}) => {
    try {
      recordVerifyTelemetry({
        telemetryPath: target,
        entry: {
          at: new Date(now()).toISOString(),
          ...(rootRunId ? { rootRunId: String(rootRunId) } : {}),
          verifyTier: String(opts?.verifyTier ?? ''),
          command: String(opts?.command ?? opts?.budget?.command ?? ''),
          exitCode: typeof result?.exitCode === 'number' ? result.exitCode : null,
          durationMs: Number.isFinite(result?.durationMs) ? result.durationMs : null,
        },
      });
    } catch { /* 遥测失败静默，绝不阻塞主链路 */ }
  };
}

export async function createDagRuntime({ rootRun, config, store, request = hubRequest, gh, runTests = defaultRunTests, verifyDesign = defaultVerifyDesign, readToken, git, now = Date.now, chooseApproach = createCrossPlatformApproachChooser({ config }), sharedDeps = sharedDepsFor(config?.root), onVerifySettled = null, verifyTelemetryPath = null } = {}) {
  if (!rootRun.mirrorPath || !rootRun.baseCommit) throw new Error('DAG run 缺少控制器 mirror/base 快照，拒绝在 worker 可写仓库执行');
  const rt = createSlotRuntime({ project: rootRun.mirrorPath, gitDir: rootRun.mirrorPath, runId: rootRun.runId, ...(git ? { git } : {}), ...(sharedDeps ? { depsSource: sharedDeps.resolve } : {}) });
  await rt.ensureSlots();
  const adapter = gh || createGhAdapter({ cwd: rootRun.project });
  const telemetryPath = String(verifyTelemetryPath || config?.verifyTelemetryPath || '').trim() || null;
  const publisher = createPublisher({ store, rootRunId: rootRun.runId, rt, gh: adapter, runTests, verifyDesign, baseRef: `refs/heads/${rootRun.baseBranch}`, readToken });
  const hub = createHubAdapter({ config, request, project: rootRun.project });
  const baseRef = rootRun.baseBranch ? `refs/heads/${rootRun.baseBranch}` : 'origin/main';
  const cards = createDagCardChannel({ config, request });
  const externalInspectors = createExternalDeliveryInspectors({ rootRun, rt, publisher, verifyDesign, store, baseRef });
  return createController({ store, rootRunId: rootRun.runId, hub, rt, wip, publisher, baseRef, now, chooseApproach, blockedEvidence: createBlockedEvidence({ request, config }), cards, onVerifySettled, verifyTelemetryPath: telemetryPath, ...externalInspectors });
}

// hub.db 投影里 options 是 JSON 字符串，/v1/state 的 cardView 则是数组；对齐供 ownerAnswer 按 choice 取选项文案。
function parseLocalCardOptions(card) {
  if (typeof card?.options !== 'string') return card;
  let options = [];
  try { const parsed = JSON.parse(card.options); if (Array.isArray(parsed)) options = parsed; } catch { /* 非法 JSON 按空选项 */ }
  return { ...card, options };
}

// 节点关联卡片通道（#713）：open 卡 + recentCards 并集（含本地库实时已答复卡），同 id 以 open 卡为准。
export function createDagCardChannel({ config, request = hubRequest, cardReaders = null } = {}) {
  const localReaders = cardReaders || (config?.root && process.env.HUB_SNAPSHOT_ENABLED !== '0' && config?.hubSnapshot !== false
    ? createHubCardReaders(config.root, { rulesFile: config.rulesFile || path.join(config.root, 'rules.json') })
    : null);
  return {
    list: async () => {
      const state = await readHubSnapshotState(config, { hub: request });
      if (!localReaders) return mergeHubCards(state);
      try {
        const [openCards, recentCards] = await Promise.all([localReaders.readCards(), localReaders.readRecentCards(20)]);
        return mergeHubCards({
          cards: [...(state?.cards || []), ...openCards.map(parseLocalCardOptions)],
          recentCards: [...recentCards.map(parseLocalCardOptions), ...(state?.recentCards || [])],
        });
      } catch { /* 本地库不可读时退回快照卡片，不阻断控制器 */ return mergeHubCards(state); }
    },
    resolve: (id, reason) => request(config, `/v1/cards/${encodeURIComponent(id)}/resolve`, { method: 'POST', body: { reason } }),
    close: () => localReaders?.close?.(),
  };
}

export function closeDagLocalReaders(root) {
  if (!root || typeof root !== 'string') return false;
  const key = path.resolve(root);
  finalReportRunsReaders.delete(key);
  return closeSharedHubDb(key);
}

const finalReportRunsReaders = new Map();
function finalReportRunsReader(root) {
  const key = path.resolve(root);
  if (!finalReportRunsReaders.has(key)) finalReportRunsReaders.set(key, createUsageRunsReader(key));
  return finalReportRunsReaders.get(key);
}

// ---- DAG 终态完整报告生成、显式产物登记与幂等收口交付（R5 · #864）----
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function formatShanghaiDate(value, fallbackMs = Date.now()) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
  const date = new Date(Number.isFinite(ms) ? ms : fallbackMs);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(date);
  const get = type => parts.find(part => part.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}

function formatShanghaiDateTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(String(value || ''));
  if (!Number.isFinite(ms)) return '未知';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(ms));
  const get = type => parts.find(part => part.type === type)?.value || '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

function formatDuration(startedAt, finishedAt) {
  const s = Date.parse(String(startedAt || ''));
  const e = Date.parse(String(finishedAt || ''));
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return '未知';
  const totalMin = Math.round((e - s) / 60000);
  if (totalMin < 1) return '< 1 分钟';
  if (totalMin < 60) return `${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h} 小时 ${m} 分钟` : `${h} 小时`;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function readSiblingSha256(filePath, actualSha) {
  try {
    const raw = readFileSync(`${filePath}.sha256`, 'utf8');
    const match = /\b([0-9a-fA-F]{64})\b/.exec(raw);
    if (!match) return { hasSidecar: true, expected: null, matched: false };
    const expected = match[1].toLowerCase();
    return { hasSidecar: true, expected, matched: expected === actualSha };
  } catch {
    return { hasSidecar: false, expected: null, matched: false };
  }
}

export function finalReportPath(rootRun, { now = Date.now } = {}) {
  const existing = String(rootRun?.publish?.finalReport?.reportPath || '').trim();
  if (existing) return existing;
  const stamp = rootRun?.finishedAt || rootRun?.createdAt || now();
  return `docs/${formatShanghaiDate(stamp, now())}-${seg(rootRun?.runId || 'unknown')}-report.md`;
}

function aggregateReportUsage(rootRun, nodeRuns = []) {
  const seenHub = new Set();
  let input = 0;
  let output = 0;
  let cached = 0;
  let tokens = 0;
  let cost = null;
  let officialCost = null;
  let modelRounds = 0;
  let missingCostRounds = 0;
  let configuredFallbackRounds = 0;
  let actualEstimateRounds = 0;
  const unpricedReasons = new Set();

  const add = (usage, dedupKey = null, { isRound = false, noModel = false } = {}) => {
    if (dedupKey) {
      if (seenHub.has(dedupKey)) return;
      seenHub.add(dedupKey);
    }
    const u = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : null;
    let hasRepCost = false;
    let hasOffCost = false;
    if (u) {
      const i = Number(u.input ?? u.inputTokens ?? 0);
      const o = Number(u.output ?? u.outputTokens ?? 0);
      const c = Number(u.cached ?? u.cachedTokens ?? 0);
      const t = Number(u.tokens ?? u.totalTokens ?? 0);
      if (Number.isFinite(i) && i > 0) input += i;
      if (Number.isFinite(o) && o > 0) output += o;
      if (Number.isFinite(c) && c > 0) cached += c;
      if (Number.isFinite(t) && t > 0) tokens += t;
      else if (Number.isFinite(i + o) && i + o > 0) tokens += i + o;
      const rep = Number(u.cost ?? u.costUsd);
      if ((u.cost != null || u.costUsd != null) && Number.isFinite(rep)) {
        cost = (cost ?? 0) + rep;
        hasRepCost = true;
      }
      const offObj = u.officialCost && typeof u.officialCost === 'object' && !Array.isArray(u.officialCost) ? u.officialCost : null;
      const off = Number(offObj ? offObj.amount : (u.officialCost ?? u.officialCostUsd));
      if ((offObj?.amount != null || (!offObj && (u.officialCost != null || u.officialCostUsd != null))) && Number.isFinite(off)) {
        officialCost = (officialCost ?? 0) + off;
        hasOffCost = true;
        if (offObj?.modelBasis === 'configured' || offObj?.configuredModelFallback) configuredFallbackRounds += 1;
        else actualEstimateRounds += 1;
      }
      for (const reasonText of collectUnpricedReasons(u)) {
        unpricedReasons.add(reasonText);
      }
    }
    if (isRound && !noModel) {
      modelRounds += 1;
      const counts = u?.billing;
      const exempt = Boolean(counts?.subscription && !counts.unknown && !counts.unavailable && !counts.priced);
      const partialUnpriced = Boolean(counts && (counts.unknown || counts.unavailable));
      if (!exempt && (!hasRepCost && (!hasOffCost || partialUnpriced))) {
        missingCostRounds += 1;
      }
    }
  };

  for (const run of Array.isArray(nodeRuns) ? nodeRuns : []) {
    if (!run || ['queued', 'claimed', 'running'].includes(String(run.status || ''))) continue;
    const key = run?.hub?.hubRun != null
      ? (run?.hub?.attemptIsolated && run?.hub?.attempt != null ? `hub:${run.hub.hubRun}#${run.hub.attempt}` : `hub:${run.hub.hubRun}`)
      : run?.hub?.hubRunId != null
        ? `hub-event:${run.hub.hubRunId}`
        : run?.runId
          ? `run:${run.runId}`
          : null;
    add(run?.usage || run?.publish?.usage, key, { isRound: true, noModel: Boolean(run?.usageNoModel) });
  }
  const rootUsage = rootRun?.publish?.usage || rootRun?.usage;
  if (rootUsage) {
    add(rootUsage, null, { isRound: false });
  }

  const totalTokens = tokens || (input + output);
  const tokenPart = totalTokens > 0 ? `${totalTokens.toLocaleString('en-US')} Token` : '';
  const parts = [];
  if (cost !== null) parts.push(`已上报 $${cost.toFixed(2)}`);
  if (officialCost !== null) {
    const basisNote = configuredFallbackRounds > 0
      ? (actualEstimateRounds > 0 ? '（部分按配置模型）' : '（按配置模型）')
      : '';
    parts.push(`官价估算 $${officialCost.toFixed(2)}${basisNote}`);
  }
  if (missingCostRounds > 0 && (cost !== null || officialCost !== null)) {
    const reasonText = unpricedReasons.size ? `，${[...unpricedReasons].join('、')}` : '';
    parts.push(`${missingCostRounds} 轮未上报（实际更高${reasonText}）`);
  }
  if (parts.length) {
    if (tokenPart) parts.push(tokenPart);
    return { input, output, cached, tokens: totalTokens, cost, officialCost, rounds: modelRounds, missingCostRounds, usageText: parts.join(' · ') };
  }
  const reasonSuffix = unpricedReasons.size ? `，${[...unpricedReasons].join('、')}` : '';
  const missingLabel = missingCostRounds > 0 ? `${missingCostRounds} 轮费用未上报${reasonSuffix}` : `费用未上报${reasonSuffix}`;
  const usageText = tokenPart ? `${tokenPart} · ${missingLabel}` : `未知（${missingLabel}）`;
  return { input, output, cached, tokens: totalTokens, cost, officialCost, rounds: modelRounds, missingCostRounds, usageText };
}

function collectDeliverables(rootRun, extraDeliverables = []) {
  const candidates = [];
  const pushSpec = (item, fallbackNodeId = null) => {
    if (!item) return;
    if (typeof item === 'string') {
      candidates.push({ path: item.trim(), purpose: '约定交付物', nodeId: fallbackNodeId });
      return;
    }
    if (typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
      candidates.push({
        path: item.path.trim(),
        purpose: String(item.purpose || item.label || item.description || '约定交付物').trim(),
        nodeId: item.nodeId || fallbackNodeId || null,
        status: item.status ? String(item.status).trim() : null,
      });
    }
  };
  for (const item of Array.isArray(extraDeliverables) ? extraDeliverables : []) pushSpec(item);
  for (const item of Array.isArray(rootRun?.publish?.deliverables) ? rootRun.publish.deliverables : []) pushSpec(item);
  for (const node of Array.isArray(rootRun?.nodes) ? rootRun.nodes : []) {
    if (!node || node.id === ROOT_NODE) continue;
    for (const item of Array.isArray(node.contract?.artifacts) ? node.contract.artifacts : []) pushSpec(item, node.id);
    for (const item of Array.isArray(node.contract?.deliverables) ? node.contract.deliverables : []) pushSpec(item, node.id);
  }
  const byPath = new Map();
  for (const item of candidates) {
    const norm = item.path.replace(/\\/g, '/');
    if (!byPath.has(norm)) byPath.set(norm, { ...item, path: norm });
  }
  const project = rootRun?.project;
  const hasProject = Boolean(project && existsSync(project));
  const out = [];
  for (const item of byPath.values()) {
    if (!hasProject) {
      out.push({ ...item, verified: false, sha256: null, status: item.status || '项目目录不可读' });
      continue;
    }
    try {
      const info = validateArtifactPath(project, item.path, { includeFiles: true });
      const actualSha = sha256File(info.real);
      const sidecar = readSiblingSha256(info.real, actualSha);
      const status = item.status || (sidecar.hasSidecar ? (sidecar.matched ? '.sha256 校验匹配' : '.sha256 校验不一致') : '已校验（.sha256）');
      out.push({
        path: info.path,
        name: info.name,
        kind: info.kind,
        size: info.size,
        purpose: item.purpose,
        nodeId: item.nodeId,
        sha256: actualSha,
        checksumMatched: sidecar.hasSidecar ? sidecar.matched : true,
        hasSidecar: sidecar.hasSidecar,
        status,
        verified: true,
      });
    } catch (error) {
      out.push({
        path: item.path,
        purpose: item.purpose,
        nodeId: item.nodeId,
        sha256: null,
        status: `未通过路径校验（${msg(error)}）`,
        verified: false,
      });
    }
  }
  return out;
}

export function collectFinalReportData({ rootRun, nodeRuns = [], deliverables = [], selfHealActions = [], now = Date.now } = {}) {
  const runId = String(rootRun?.runId || '').trim();
  const planId = String(rootRun?.planId || '').trim() || runId;
  const planTitle = String(rootRun?.planTitle || rootRun?.publish?.planTitle || planId).trim();
  const status = String(rootRun?.status || '').trim();
  const statusLabel = TERMINAL_STATUS_LABELS[status] || status || '未知';
  const startedAt = rootRun?.createdAt || null;
  const finishedAt = rootRun?.finishedAt || rootRun?.publish?.finalReport?.finishedAt || rootRun?.updatedAt || new Date(now()).toISOString();
  const durationText = formatDuration(startedAt, finishedAt);
  const pubNodes = rootRun?.publish?.nodes || {};
  const prs = Array.isArray(rootRun?.prs) ? rootRun.prs : [];
  const childRuns = Array.isArray(nodeRuns) ? nodeRuns : [];

  const latestOf = (nodeId, role) => childRuns
    .filter(r => r && r.nodeId === nodeId && r.role === role)
    .sort((a, b) => (b.generation - a.generation) || (b.attempt - a.attempt))[0] || null;

  const nodes = (Array.isArray(rootRun?.nodes) ? rootRun.nodes : [])
    .filter(node => node && node.id !== ROOT_NODE)
    .map(node => {
      const nodeId = String(node.id || '').trim();
      const pub = pubNodes[nodeId] || {};
      const nodePrs = prs.filter(pr => pr && pr.nodeId === nodeId);
      // 主 PR 优先取节点自身已合并 PR（返工补丁 PR 由整合审阅登记，不顶替原交付 PR）；全部已合并 PR 另列 prs。
      const pr = nodePrs.find(item => item.state === 'merged' && item.kind !== 'rework-patch')
        || nodePrs.find(item => item.state === 'merged') || nodePrs.at(-1) || null;
      const mergedPrs = nodePrs.filter(item => item.state === 'merged').map(item => ({
        prUrl: item.prUrl,
        kind: String(item.kind || 'dev'),
        state: item.state,
        mergeCommit: item.mergeCommit || null,
      }));
      const devRun = latestOf(nodeId, 'dev');
      const revRun = latestOf(nodeId, 'review');
      const devDetail = devRun?.appliedAdvance?.result?.detail || {};
      const revDetail = revRun?.appliedAdvance?.result?.detail || {};
      const state = String(pub.state || node.state || (pr?.state === 'merged' ? 'accepted' : status === 'cancelled' ? 'cancelled' : 'unknown'));
      const reviewSha = String(revDetail.head || pr?.mergeCommit || devDetail.commit || '').trim() || null;
      const reviewStatus = String(pub.codeReviewStatus || revRun?.outcome || (pr?.state === 'merged' ? 'accepted' : '未记录'));
      const tests = String(
        pub.verifyResult?.summary
        || (pub.verifyResult?.exitCode === 0 ? '控制器验证通过' : '')
        || revDetail.tests
        || devDetail.tests
        || '未记录',
      ).trim();
      const reason = state === 'accepted'
        ? null
        : String(pub.blockedReason || pub.lastError || pub.waiting?.reason || rootRun?.cancelReason || '未完成验收').trim();
      let receiptDiag = null;
      try {
        const rawDiag = pub.lastReceiptDiag ?? devRun?.hub?.receiptDiag ?? revRun?.hub?.receiptDiag ?? null;
        if (rawDiag && typeof rawDiag === 'object') {
          const category = RECEIPT_DIAG_CATEGORIES.includes(rawDiag.category) ? rawDiag.category : 'unknown';
          receiptDiag = {
            at: rawDiag.at ?? null,
            hubRunId: rawDiag.hubRunId ?? null,
            hubRun: Number.isInteger(rawDiag.hubRun) ? rawDiag.hubRun : null,
            hubState: redactDiagText(String(rawDiag.hubState || 'unknown'), 40) || 'unknown',
            receiptCount: Number.isInteger(rawDiag.receiptCount) ? rawDiag.receiptCount : 0,
            category,
            reason: redactDiagText(String(rawDiag.reason || ''), 200),
            sample: redactDiagText(String(rawDiag.sample || ''), 200),
          };
        }
      } catch {
        receiptDiag = {
          at: null, hubRunId: null, hubRun: null, hubState: 'unknown',
          receiptCount: 0, category: 'unknown', reason: 'diag-unavailable', sample: '',
        };
      }
      return {
        nodeId,
        title: String(node.title || nodeId).trim(),
        state,
        prUrl: pr?.prUrl || devDetail.prUrl || null,
        prState: pr?.state || null,
        mergeCommit: pr?.mergeCommit || null,
        prs: mergedPrs,
        reviewSha,
        reviewStatus,
        tests,
        reason,
        receiptDiag,
      };
    });

  const actions = [];
  const seenAction = new Set();
  const addAction = entry => {
    if (!entry || typeof entry !== 'object') return;
    const nodeId = String(entry.nodeId || entry.target || ROOT_NODE).trim();
    const trigger = String(entry.trigger || entry.reason || '异常触发自愈').trim();
    const action = String(entry.action || entry.step || '自动换打法/重派').trim();
    const result = String(entry.result || entry.outcome || '已执行').trim();
    const key = `${nodeId}\0${trigger}\0${action}\0${result}`;
    if (seenAction.has(key)) return;
    seenAction.add(key);
    actions.push({ nodeId, trigger, action, result, at: entry.at || null });
  };
  for (const item of [...(Array.isArray(selfHealActions) ? selfHealActions : []), ...(Array.isArray(rootRun?.publish?.selfHealActions) ? rootRun.publish.selfHealActions : []), ...(Array.isArray(rootRun?.publish?.autoActions) ? rootRun.publish.autoActions : []), ...(Array.isArray(rootRun?.publish?.selfHeals) ? rootRun.publish.selfHeals : [])]) {
    addAction(item);
  }
  for (const change of Array.isArray(rootRun?.publish?.approachChanges) ? rootRun.publish.approachChanges : []) {
    const target = [change.platform, change.model].filter(Boolean).join('/');
    addAction({
      nodeId: change.nodeId,
      trigger: change.reason || '连续失败或异常触发换打法',
      action: change.action || (target ? `换打法切换至 ${target}` : `升档/换打法重派（${change.role || 'dev'}）`),
      result: change.result || (change.to ? `已切换至 ${change.to}` : '已触发重派'),
      at: change.at || null,
    });
  }
  for (const node of nodes) {
    if (!node.receiptDiag) continue;
    const diag = node.receiptDiag;
    addAction({
      nodeId: node.nodeId,
      trigger: `回执缺失诊断（${diag.category}）`,
      action: `Hub 轮次终态（${diag.hubState}，receipts=${diag.receiptCount}）无生效 advance`,
      result: diag.reason || diag.category,
      at: Number.isFinite(diag.at) ? new Date(diag.at).toISOString() : (diag.at || null),
    });
  }
  for (const [nodeId, pub] of Object.entries(pubNodes)) {
    for (const rec of Array.isArray(pub?.reworkRecords) ? pub.reworkRecords : []) {
      addAction({
        nodeId,
        trigger: rec.reason || rec.summary || '审阅或验证发现问题触发返工',
        action: rec.action || `派回返工（${rec.kind || 'rework'}）`,
        result: rec.result || (pub.state === 'accepted' ? '返工后复审通过并合并' : `当前节点状态：${pub.state || '未知'}`),
        at: rec.at || null,
      });
    }
    // patchWait 历史也可能只是手工换打法的复活请求；合入结果只引用已有 evidence。
    for (const entry of Array.isArray(pub?.waitHistory) ? pub.waitHistory : []) {
      if (!entry?.patchWait) continue;
      const findings = ['p0', 'p1', 'p2'].map(key => (Number(entry[key]) > 0 ? `${key.toUpperCase()}×${Number(entry[key])}` : null)).filter(Boolean).join('、');
      addAction({
        nodeId,
        trigger: entry.reason || (findings ? `整合审阅发现 ${findings} 触发返工` : '整合审阅发现问题触发返工'),
        action: `请求${entry.auto ? '自动' : '手工'}复活补丁等待节点并复审`,
        result: entry.evidence || '已记录复活请求，未记录补丁合入或复审执行结果',
        at: Number.isFinite(entry.revivedAt) ? new Date(entry.revivedAt).toISOString() : (entry.revivedAt || null),
      });
    }
  }
  for (const pr of prs) {
    if (pr?.kind !== 'rework-patch') continue;
    addAction({
      nodeId: pr.nodeId || pr.targetNodeId,
      trigger: '整合审阅发现问题，登记返工补丁 PR',
      action: `返工补丁 PR ${pr.prUrl}${pr.reviewedHeadSha ? `（受审 SHA ${String(pr.reviewedHeadSha).slice(0, 12)}）` : ''}`,
      result: pr.state === 'merged' ? `已合入${pr.mergeCommit ? `（${pr.mergeCommit}）` : ''}` : `当前状态：${pr.state || '未知'}`,
      at: pr.mergedAt || pr.updatedAt || null,
    });
  }
  for (const run of childRuns) {
    if (!run?.revivedFrom) continue;
    addAction({
      nodeId: run.nodeId,
      trigger: run.reviveReason || '阻塞证据解除触发复活',
      action: `复活节点并重派 g${run.generation}a${run.attempt}`,
      result: run.outcome || run.status || '已派发',
      at: run.createdAt || null,
    });
  }

  const incompleteNodes = nodes.filter(node => node.state !== 'accepted').map(node => ({
    nodeId: node.nodeId,
    title: node.title,
    state: node.state,
    reason: node.reason || '未完成',
  }));
  const failureReason = String(rootRun?.cancelReason || rootRun?.publish?.cancelReason || rootRun?.error || '').trim() || null;
  const usage = aggregateReportUsage(rootRun, childRuns);
  const resolvedDeliverables = collectDeliverables(rootRun, deliverables);

  return {
    runId,
    planId,
    planTitle,
    project: rootRun?.project || null,
    status,
    statusLabel,
    startedAt,
    finishedAt,
    durationText,
    acceptedCount: nodes.filter(node => node.state === 'accepted').length,
    totalNodes: nodes.length,
    nodes,
    selfHealActions: actions,
    rework: actions.map(item => ({ nodeId: item.nodeId, note: `${item.trigger} → ${item.action} → ${item.result}` })),
    incompleteNodes,
    failureReason,
    usage,
    usageText: usage.usageText,
    deliverables: resolvedDeliverables,
  };
}

export function renderFinalReportMarkdown(data, { reportPath = null, reportSha256 = null } = {}) {
  const lines = [
    `# DAG 终态交付报告 · ${data.runId}`,
    '',
    `- **计划标识**：\`${data.planId}\`${data.planTitle && data.planTitle !== data.planId ? `（${data.planTitle}）` : ''}`,
    `- **根 Run 标识**：\`${data.runId}\``,
    `- **终态结果**：${data.statusLabel}（\`${data.status}\`）`,
    `- **起止时间**：${formatShanghaiDateTime(data.startedAt)} → ${formatShanghaiDateTime(data.finishedAt)}（Asia/Shanghai）｜耗时 ${data.durationText}`,
    `- **本次运行用量**：${data.usageText}`,
    ...(reportPath ? [`- **报告路径**：\`${reportPath}\`${reportSha256 ? `（\`.sha256\`：\`${reportSha256}\`）` : ''}`] : []),
    '',
    '## 1. 节点与 PR 验收',
    '',
  ];
  if (data.nodes.length) {
    for (const node of data.nodes) {
      const prText = Array.isArray(node.prs) && node.prs.length > 1
        ? node.prs.map(item => `${item.prUrl}（${item.kind} · ${item.state}）`).join('、')
        : node.prUrl ? `${node.prUrl}${node.prState ? `（${node.prState}）` : ''}` : '无 PR';
      const revText = `${node.reviewStatus}${node.reviewSha ? ` @ \`${node.reviewSha}\`` : ''}`;
      const diagText = node.receiptDiag
        ? ` · 回执诊断：\`${node.receiptDiag.category}\`${node.receiptDiag.reason ? `（${node.receiptDiag.reason}）` : ''}`
        : '';
      lines.push(`- **\`${node.nodeId}\`**（${node.title}）· 状态：\`${node.state}\` · PR：${prText} · 审阅：${revText} · 验证：${node.tests}${diagText}`);
    }
  } else {
    lines.push('- 无业务节点记录');
  }
  lines.push('', '## 2. 调度自动动作留痕', '');
  if (data.selfHealActions.length) {
    for (const item of data.selfHealActions) {
      lines.push(`- **\`${item.nodeId}\`**：触发原因：${item.trigger} → 执行动作：${item.action} → 真实结果：${item.result}`);
    }
  } else {
    lines.push('- 本次运行无自动自愈或换打法记录。');
  }
  lines.push('', '## 3. 未完成项与等待条件', '');
  if (data.failureReason) lines.push(`- **终止/失败原因**：${data.failureReason}`);
  if (data.incompleteNodes.length) {
    for (const item of data.incompleteNodes) {
      lines.push(`- **\`${item.nodeId}\`**（${item.title}）：状态 \`${item.state}\` — ${item.reason}`);
    }
  } else if (!data.failureReason) {
    lines.push('- 无代码未完成项，全部业务节点已验收合并。');
  }
  lines.push('', '## 4. 约定交付物与校验', '');
  if (data.deliverables.length) {
    for (const item of data.deliverables) {
      lines.push(`- **${item.purpose}**：\`${item.path}\` · 验收状态：${item.status} · \`.sha256\`：\`${item.sha256 || '未生成'}\``);
    }
  } else {
    lines.push('- 无额外约定二进制/文件交付物（完整终态报告已同步至本会话「产物」页）。');
  }
  lines.push('');
  return lines.join('\n');
}

export function buildCloseoutMessage(data, { reportPath, reportSha256, at = new Date().toISOString() } = {}) {
  const lines = [
    `任务链已收口：${data.planId}（${data.statusLabel}）`,
    `根 Run：${data.runId} · 耗时 ${data.durationText} · ${data.acceptedCount}/${data.totalNodes} 节点验收通过${data.selfHealActions.length ? `（含 ${data.selfHealActions.length} 次调度自动自愈/返工动作）` : ''}`,
    `用量：${data.usageText}`,
    '完整终态报告与约定交付包已落入主工作区并同步至本会话「产物」页：',
    `- 可预览报告：${reportPath}${reportSha256 ? `（.sha256: ${reportSha256.slice(0, 16)}…）` : ''}`,
  ];
  for (const item of (data.deliverables || []).filter(entry => entry.verified)) {
    lines.push(`- ${item.purpose}：${item.path}（${item.status}，.sha256: ${item.sha256}）`);
  }
  // #864 / R5：未验证或校验失败的约定产物必须显式列出，绝不静默漏报成「全部交付」
  const unverified = (data.deliverables || []).filter(entry => !entry.verified);
  if (unverified.length) {
    lines.push(`未交付/未验证约定产物（${unverified.length} 项，交付未完成）：`);
    for (const item of unverified) {
      lines.push(`- 未交付：${item.path}（${item.purpose || '约定交付物'}${item.status ? `，${item.status}` : ''}）`);
    }
  }
  if (data.failureReason) lines.push(`终止原因：${data.failureReason}`);
  if (data.incompleteNodes.length) lines.push(`未完成项：${data.incompleteNodes.map(n => `${n.nodeId}(${n.state})`).join('、')}`);
  lines.push('在「产物」页打开完整报告');
  return {
    role: 'agent',
    text: lines.join('\n'),
    at,
    deliveryKey: `dag-final-report:${data.runId}`,
    finalReport: {
      runId: data.runId,
      planId: data.planId,
      planTitle: data.planTitle,
      status: data.status,
      statusLabel: data.statusLabel,
      startedAt: data.startedAt,
      finishedAt: data.finishedAt,
      durationText: data.durationText,
      acceptedCount: data.acceptedCount,
      totalNodes: data.totalNodes,
      selfHealCount: data.selfHealActions.length,
      incompleteCount: data.incompleteNodes.length,
      usageText: data.usageText,
      reportPath,
      reportSha256,
      deliverables: (data.deliverables || []).filter(entry => entry.verified).map(entry => ({
        path: entry.path,
        purpose: entry.purpose,
        status: entry.status,
        sha256: entry.sha256,
      })),
      undeliveredDeliverables: unverified.map(entry => ({
        path: entry.path,
        purpose: entry.purpose,
        status: entry.status || '未验证',
        nodeId: entry.nodeId || null,
      })),
      deliveryIncomplete: unverified.length > 0,
    },
  };
}

function normalizeProjectKey(project) {
  const raw = String(project || '').trim();
  if (!raw) return '';
  try { return realpathSync(raw); } catch { return path.resolve(raw); }
}

function sessionMentions(rec, needle) {
  const token = String(needle || '').trim();
  if (!token) return false;
  if (typeof rec?.prompt === 'string' && rec.prompt.includes(token)) return true;
  if (Array.isArray(rec?.messages)) {
    return rec.messages.some(item => typeof item?.text === 'string' && item.text.includes(token));
  }
  return false;
}

export function authorizationSessionId(rootRun) {
  const raw = String(rootRun?.publish?.authorizationBasis?.sessionId || '').trim();
  return raw || null;
}

// 判定调度会话是否存活（未关闭/可续接）：优先看内存活跃会话表，其次看磁盘存档与 Hub 旁车；
// 任何读盘或访问异常按不存活 fail-closed 返回 false，绝不阻断或丢失唤醒。
export function isSchedulingSessionLive(sessionId, { runtimeRoot = null, schedulingSessions = null } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid || /\s|[\\/]/.test(sid)) return false;
  try {
    const checkRecord = rec => Boolean(
      rec
      && (rec.kind || 'scheduling') === 'scheduling'
      && !rec.closed
      && !['closing', 'closed', 'error'].includes(rec.status)
      && rec.hub?.closed !== true,
    );
    const sessions = schedulingSessions?.sessions;
    if (sessions && typeof sessions.has === 'function' && sessions.has(sid)) {
      return checkRecord(sessions.get(sid));
    }
    if (typeof schedulingSessions?.list === 'function') {
      const listed = schedulingSessions.list();
      if (Array.isArray(listed)) {
        const hit = listed.find(item => item?.id === sid);
        if (hit) return checkRecord(hit);
      }
    }
    if (!runtimeRoot || !SESSION_UUID_RE.test(sid)) return false;
    const sessionsDir = path.join(runtimeRoot, 'console-sessions');
    const archiveFile = path.join(sessionsDir, `${sid}.json`);
    if (!existsSync(archiveFile)) return false;
    const rec = JSON.parse(readFileSync(archiveFile, 'utf8'));
    if (!rec || (rec.kind || 'scheduling') !== 'scheduling') return false;
    if (rec.closedAt || ['closed', 'error'].includes(rec.endStatus)) return false;
    const hubFile = path.join(sessionsDir, `${sid}.hub.json`);
    if (existsSync(hubFile)) {
      const hub = JSON.parse(readFileSync(hubFile, 'utf8'));
      if (!hub || hub.closed === true) return false;
      if (hub.sessionId && hub.sessionId !== sid) return false;
      if (hub.subject && hub.subject !== `scheduling:${sid}`) return false;
      if (Number.isSafeInteger(hub.lastEventId) && hub.lastEventId > 0) return true;
    }
    return rec.endStatus === 'active';
  } catch {
    return false;
  }
}

// 读取会话记录快照（内存优先，其次磁盘存档）；读不到返回 null（调用方按「无本地记录」处理）。
function readSessionSnapshot(sessionId, { runtimeRoot = null, schedulingSessions = null } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return null;
  const live = schedulingSessions?.sessions;
  if (live && typeof live.get === 'function') {
    const rec = live.get(sid);
    if (rec && typeof rec === 'object') return rec;
  }
  if (!runtimeRoot || !SESSION_UUID_RE.test(sid)) return null;
  try {
    const rec = JSON.parse(readFileSync(path.join(runtimeRoot, 'console-sessions', `${sid}.json`), 'utf8'));
    return rec && typeof rec === 'object' ? rec : null;
  } catch {
    return null;
  }
}

// 沿续跑链追同项目存活后继：优先经实时 SchedulingSessionManager（内存 + 存档 + 链尾），
// 其次直接读存档链；任何解析异常都退化为「未解析」，绝不猜测目标会话。
function followContinuationSuccessor(sessionId, { runtimeRoot = null, project = null, schedulingSessions = null } = {}) {
  const sid = String(sessionId || '').trim();
  if (!sid) return { sessionId: null, resolved: false, reason: 'not_found' };
  if (typeof schedulingSessions?.resolveDeliverySession === 'function') {
    try {
      const res = schedulingSessions.resolveDeliverySession(sid, { project, kind: 'scheduling' });
      if (res && typeof res === 'object') return res;
    } catch { /* 实时管理器解析失败时退回存档链解析 */ }
  }
  try {
    return resolveContinuationChain(runtimeRoot, sid, {
      project,
      kind: 'scheduling',
      isLive: id => isSchedulingSessionLive(id, { runtimeRoot, schedulingSessions }),
      getSession: id => {
        const rec = readSessionSnapshot(id, { runtimeRoot, schedulingSessions });
        if (!rec) return null;
        return {
          id: rec.id || id,
          project: rec.project ?? null,
          kind: rec.kind || 'scheduling',
          status: rec.status ?? null,
          continuedTo: rec.continuedTo || null,
          continuedFrom: rec.continuedFrom || null,
        };
      },
    });
  } catch {
    return { sessionId: null, resolved: false, reason: 'unresolved' };
  }
}

// 证据式归属：仅在无冻结 sessionId 时使用，按同项目会话转录证据（runId/planId 文本、
// 唯一活跃会话、生命周期重叠）挑出唯一归属会话；证据不足返回 null，绝不盲投。
function inferBoundSessionId({ rootRun, runtimeRoot, explicitSessionId = null, schedulingSessions = null } = {}) {
  const direct = String(explicitSessionId || '').trim();
  if (direct) return direct;
  if (!rootRun?.project) return null;
  const target = normalizeProjectKey(rootRun.project);
  const byId = new Map();

  // 合并磁盘存档与内存活跃会话（内存优先，避免刚创建尚未写盘或最新消息未落盘的盲区）
  if (runtimeRoot) {
    const sessionsDir = path.join(runtimeRoot, 'console-sessions');
    let names = [];
    try { names = readdirSync(sessionsDir).filter(name => name.endsWith('.json') && SESSION_UUID_RE.test(name.replace(/\.json$/, ''))); }
    catch { names = []; }
    for (const name of names) {
      try {
        const rec = JSON.parse(readFileSync(path.join(sessionsDir, name), 'utf8'));
        if (!rec || rec.kind !== 'scheduling') continue;
        if (normalizeProjectKey(rec.project) !== target) continue;
        byId.set(rec.id, {
          ...rec,
          isActive: rec.endStatus === 'active',
        });
      } catch { /* 损坏存档跳过 */ }
    }
  }
  if (schedulingSessions?.sessions && typeof schedulingSessions.sessions.values === 'function') {
    for (const rec of schedulingSessions.sessions.values()) {
      if (!rec || (rec.kind || 'scheduling') !== 'scheduling') continue;
      if (normalizeProjectKey(rec.project) !== target) continue;
      byId.set(rec.id, {
        ...rec,
        isActive: !['closing', 'closed'].includes(rec.status),
      });
    }
  }

  const candidates = [...byId.values()];
  if (!candidates.length) return null;

  const byUpdatedDesc = (a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  const byActiveThenUpdated = (a, b) => (Number(b.isActive) - Number(a.isActive)) || byUpdatedDesc(a, b);
  const runCreatedMs = Date.parse(String(rootRun.createdAt || ''));
  const runFinishedMs = Date.parse(String(rootRun.finishedAt || rootRun.updatedAt || ''));
  const createdBeforeEnd = rec => {
    if (!Number.isFinite(runFinishedMs)) return true;
    const ms = Date.parse(String(rec.createdAt || ''));
    return !Number.isFinite(ms) || ms <= runFinishedMs;
  };

  // 1) 最强证据：会话转录或首轮提示直接提及本 rootRun.runId
  const byRunId = candidates.filter(rec => sessionMentions(rec, rootRun.runId));
  if (byRunId.length) return byRunId.sort(byActiveThenUpdated)[0].id;

  // 2) 次强证据：会话提及本 rootRun.planId（优先创建于终态之前的会话，再优先活跃与最近更新）
  const byPlanId = rootRun.planId ? candidates.filter(rec => sessionMentions(rec, rootRun.planId)) : [];
  if (byPlanId.length) {
    const timely = byPlanId.filter(createdBeforeEnd);
    return (timely.length ? timely : byPlanId).sort(byActiveThenUpdated)[0].id;
  }

  // 3) 唯一活跃调度会话：同项目当前仅有一个在途调度会话时直接绑定，不误投给其他会话
  const active = candidates.filter(rec => rec.isActive);
  if (active.length === 1) return active[0].id;
  if (active.length > 1) {
    const timelyActive = active.filter(createdBeforeEnd);
    return timelyActive.length === 1 ? timelyActive[0].id : null;
  }

  // 4) 仅剩已关闭/归档会话且无 runId/planId 文本证据：只在其生命周期与本 run 唯一重叠或唯一早于终态时归属，禁止盲投最新无关会话
  if (Number.isFinite(runCreatedMs) && Number.isFinite(runFinishedMs)) {
    const overlapping = candidates.filter(rec => {
      const cMs = Date.parse(String(rec.createdAt || ''));
      const endMs = Date.parse(String(rec.closedAt || ''));
      if (Number.isFinite(cMs) && cMs > runFinishedMs) return false;
      if (Number.isFinite(endMs) && endMs < runCreatedMs) return false;
      return true;
    });
    if (overlapping.length === 1) return overlapping[0].id;
    if (overlapping.length > 1) return null;
  }
  const beforeEnd = candidates.filter(createdBeforeEnd);
  return beforeEnd.length === 1 ? beforeEnd[0].id : null;
}

// 解析终态交付目标（供 dag-stall / 终态报告共用）：冻结的 authorizationBasis.sessionId 不再免检直返。
// 先做同项目校验（跨项目一律拒绝，绝不跨项目投递），再沿续跑链追同项目存活后继；
// 已关闭且无存活后继时不返回可投递会话（reason=session_closed / closed），
// 仅在确无归属目标时返回 sessionId=null（此时产物登记与消息投递都不得假报成功）。
export function resolveDeliveryTarget(rootRun, { runtimeRoot = null, explicitSessionId = null, schedulingSessions = null } = {}) {
  const project = rootRun?.project || null;
  const target = normalizeProjectKey(project);
  const frozen = String(explicitSessionId || authorizationSessionId(rootRun) || rootRun?.sessionId || '').trim();
  const crossProject = reason => ({
    sessionId: null, artifactSessionId: null, reason: 'cross_project', crossProject: true, frozenSessionId: frozen || null,
  });
  if (!rootRun || (!frozen && !project)) {
    return { sessionId: null, artifactSessionId: null, reason: 'no_target', crossProject: false, frozenSessionId: frozen || null };
  }

  if (frozen) {
    const snap = readSessionSnapshot(frozen, { runtimeRoot, schedulingSessions });
    // 跨项目冻结会话：直接拒绝投递与登记，绝不把本 run 的结论写进他项目会话。
    if (snap && target && snap.project && normalizeProjectKey(snap.project) !== target) return crossProject();
    // 无论冻结会话当前存活、已关闭还是档案缺失（#1491 旧档 404），先沿续跑链追同项目存活后继。
    const chain = followContinuationSuccessor(frozen, { runtimeRoot, project, schedulingSessions });
    if (chain?.crossProject === true || chain?.reason === 'cross_project') return crossProject();
    if (chain?.sessionId && chain.reason === 'ok') {
      if (chain.sessionId !== frozen) {
        return {
          sessionId: chain.sessionId,
          artifactSessionId: chain.sessionId,
          reason: 'continued',
          continuedFrom: frozen,
          crossProject: false,
          frozenSessionId: frozen,
        };
      }
      return { sessionId: frozen, artifactSessionId: frozen, reason: 'ok', crossProject: false, frozenSessionId: frozen };
    }
    // 本地既无该会话也无任何后继（未落盘/自定义运行目录）：沿用冻结授权会话本身，保持既有交付语义。
    if (!snap) {
      return { sessionId: frozen, artifactSessionId: frozen, reason: 'frozen', crossProject: false, frozenSessionId: frozen };
    }
    if (isSchedulingSessionLive(frozen, { runtimeRoot, schedulingSessions })) {
      return { sessionId: frozen, artifactSessionId: frozen, reason: 'ok', crossProject: false, frozenSessionId: frozen };
    }
    // 已关闭且无存活后继：保留该会话作为产物页归属（其产物清单仍可查看），但不得当作可投递会话。
    return {
      sessionId: null,
      artifactSessionId: frozen,
      reason: chain?.reason === 'session_closed' ? 'session_closed' : (chain?.reason || 'session_closed'),
      closed: true,
      crossProject: false,
      frozenSessionId: frozen,
    };
  }

  const inferred = inferBoundSessionId({ rootRun, runtimeRoot, schedulingSessions });
  if (!inferred) {
    return { sessionId: null, artifactSessionId: null, reason: 'no_target', crossProject: false, frozenSessionId: null };
  }
  const chain = followContinuationSuccessor(inferred, { runtimeRoot, project, schedulingSessions });
  if (chain?.crossProject === true || chain?.reason === 'cross_project') return crossProject();
  if (chain?.sessionId && chain.reason === 'ok' && chain.sessionId !== inferred) {
    return {
      sessionId: chain.sessionId,
      artifactSessionId: chain.sessionId,
      reason: 'continued',
      continuedFrom: inferred,
      crossProject: false,
      frozenSessionId: null,
    };
  }
  if (!isSchedulingSessionLive(inferred, { runtimeRoot, schedulingSessions })) {
    return { sessionId: null, artifactSessionId: inferred, reason: 'session_closed', closed: true, crossProject: false, frozenSessionId: null };
  }
  return { sessionId: inferred, artifactSessionId: inferred, reason: 'inferred', crossProject: false, frozenSessionId: null };
}

// 兼容旧调用点：严格口径的绑定会话 ID（跨项目/无归属时为 null）。
export function resolveBoundSessionId(opts = {}) {
  return resolveDeliveryTarget(opts?.rootRun, opts).sessionId;
}

function finalReportStateFile({ store, config, runId }) {
  const baseDir = store?.directory || (config?.root ? path.join(config.root, 'dag-runs') : null);
  if (!baseDir) return null;
  return path.join(baseDir, '.final-reports', `${seg(runId)}.json`);
}

function loadFinalReportState(stateFile, rootRun) {
  if (stateFile) {
    try {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.runId === rootRun.runId) return parsed;
    } catch { /* 尚未落盘或损坏时回退 rootRun.publish.finalReport */ }
  }
  const embedded = rootRun?.publish?.finalReport;
  if (embedded && typeof embedded === 'object' && embedded.runId === rootRun.runId) return { ...embedded };
  return {
    runId: rootRun.runId,
    reportWritten: false,
    artifactsRegistered: false,
    messageDelivered: false,
    deliveryAttempts: 0,
  };
}

function saveFinalReportState(stateFile, store, rootRunId, state) {
  if (stateFile) {
    mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.tmp-${process.pid}-${Date.now()}`;
    writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
    renameSync(tmp, stateFile);
  }
  if (typeof store?.updateRun === 'function') {
    try { store.updateRun(rootRunId, { publish: { finalReport: state } }); }
    catch { /* 只读或自定义 store 时保留 sidecar 状态 */ }
  }
}

function writeReportSafely(project, reportPath, markdown) {
  const rootReal = realpathSync(project);
  const rel = reportPath.replace(/\\/g, '/');
  const segments = rel.split('/');
  if (segments.length < 1 || segments.length > 3 || segments.some(s => !s || s === '.' || s === '..' || s.startsWith('.'))) {
    throw new Error(`终态报告路径非法：${reportPath}`);
  }
  let cursor = rootReal;
  for (let i = 0; i < segments.length - 1; i += 1) {
    cursor = path.join(cursor, segments[i]);
    if (existsSync(cursor)) {
      if (lstatSync(cursor).isSymbolicLink()) throw new Error('终态报告目录包含符号链接，拒绝写入');
      const resolvedDir = realpathSync(cursor);
      if (resolvedDir !== rootReal && !resolvedDir.startsWith(rootReal + path.sep)) throw new Error('终态报告目录越界，拒绝写入');
    } else {
      mkdirSync(cursor, { recursive: true });
    }
  }
  const target = path.join(cursor, segments.at(-1));
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new Error('终态报告目标为符号链接，拒绝写入');
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, markdown, 'utf8');
  renameSync(tmp, target);
  const info = validateArtifactPath(project, rel, { includeFiles: false });
  return { path: info.path, real: info.real, sha256: sha256File(info.real) };
}

async function appendCloseoutToArchive({ runtimeRoot, sessionId, message, runId, reportPath }) {
  if (!runtimeRoot || !sessionId || !SESSION_UUID_RE.test(String(sessionId))) return false;
  const archive = new SessionArchive(runtimeRoot);
  let record;
  try { record = await archive.read(sessionId); }
  catch { return false; }
  const already = (record.messages || []).some(item => typeof item?.text === 'string' && item.text.includes(runId) && item.text.includes(reportPath));
  if (already) return true;
  record.messages.push({ role: 'agent', text: message.text, at: message.at });
  record.updatedAt = message.at;
  await archive.save(record);
  return true;
}

async function enrichFinalReportNodeRuns({ nodeRuns = [], config = null, request = null } = {}) {
  if (!Array.isArray(nodeRuns) || !nodeRuns.length || !config?.root) return nodeRuns;
  const wanted = [...new Set(nodeRuns.map(r => r?.hub?.hubRun).filter(Number.isInteger))];
  if (!wanted.length) return nodeRuns;
  let adapters = {};
  let models = {};
  try {
    const rulesFile = config.rulesFile || path.join(config.root, 'rules.json');
    if (existsSync(rulesFile)) {
      const opts = readRuleOptions({ ...config, rulesFile });
      adapters = Object.fromEntries((opts.agents || []).map(a => [a.id, a.adapter]));
      models = Object.fromEntries((opts.agents || []).filter(a => a.model).map(a => [a.id, a.model]));
    }
  } catch { /* rules.json 不可读时不阻断报告生成 */ }

  let hubRuns = [];
  const localDbFile = path.join(config.root, 'hub.db');
  if (existsSync(localDbFile) && process.env.HUB_SNAPSHOT_ENABLED !== '0') {
    try { hubRuns = await finalReportRunsReader(config.root).readRunsByIds(wanted); }
    catch { /* 本地库读取失败时保留本地日志探针能力 */ }
  }
  const fetchFn = typeof request === 'function' ? request : (config.hubUrl ? hubRequest : null);
  if (!hubRuns.length && fetchFn) {
    try {
      hubRuns = await collectHubRuns(
        before => fetchFn(config, '/v1/state' + (before == null ? '' : `?before=${before}`)),
        wanted,
        { maxPages: Math.max(12, wanted.length + 1) },
      );
    } catch { /* Hub 不可达时保留本地日志探针能力 */ }
  }
  const withHub = hubRuns.length ? withHubUsage({ nodeRuns }, hubRuns, models, adapters).nodeRuns : nodeRuns;
  const withActual = withHub.map(nr => {
    const hubRun = nr?.hub?.hubRun;
    if (!Number.isInteger(hubRun) || nr.actualModel) return nr;
    const actualModel = resolveRunModel({ root: config.root, runId: hubRun, terminal: !['queued', 'claimed', 'running'].includes(String(nr?.status || '')) });
    return actualModel ? { ...nr, actualModel } : nr;
  });
  return attachOfficialCostToNodeRuns({ root: config.root, nodeRuns: withActual });
}

export async function deliverDagFinalReport({
  rootRun,
  store = null,
  config = null,
  request = null,
  nodeRuns = null,
  deliverables = [],
  selfHealActions = [],
  sessionId = null,
  deliverMessage = null,
  schedulingSessions = null,
  now = Date.now,
  log = console.error,
} = {}) {
  if (!rootRun || rootRun.nodeId !== ROOT_NODE || !isTerminal(rootRun.status)) {
    return { ok: false, skipped: true, reason: 'not-terminal' };
  }
  const stateFile = finalReportStateFile({ store, config, runId: rootRun.runId });
  const state = loadFinalReportState(stateFile, rootRun);
  if (state.reportWritten && state.artifactsRegistered && state.messageDelivered) {
    return { ok: true, idempotent: true, ...state };
  }
  const project = rootRun.project;
  let projectOk = false;
  try { projectOk = Boolean(project && statSync(project).isDirectory()); } catch { projectOk = false; }
  if (!projectOk) {
    return { ok: false, skipped: true, reason: 'project-unavailable', ...state };
  }

  let allChildRuns = Array.isArray(nodeRuns) ? nodeRuns : [];
  if (!Array.isArray(nodeRuns) && typeof store?.listRuns === 'function') {
    const all = store.listRuns();
    allChildRuns = all.filter(r => r && r.nodeId !== ROOT_NODE && belongsToRoot(r, rootRun, all));
  }
  const hasModelChild = allChildRuns.some(r => r && !r.usageNoModel && !['queued', 'claimed', 'running'].includes(String(r.status || '')));
  const enrichedChildRuns = await enrichFinalReportNodeRuns({ nodeRuns: allChildRuns, config, request });
  const data = collectFinalReportData({ rootRun, nodeRuns: enrichedChildRuns, deliverables, selfHealActions, now });
  const reportPath = state.reportPath || finalReportPath(rootRun, { now });

  // 阶段 1：按 runId 幂等生成并落盘完整 Markdown 报告
  if (!state.reportWritten) {
    const markdown = renderFinalReportMarkdown(data, { reportPath });
    const written = writeReportSafely(project, reportPath, markdown);
    Object.assign(state, {
      reportWritten: true,
      reportPath: written.path,
      reportSha256: written.sha256,
      planId: data.planId,
      planTitle: data.planTitle,
      status: data.status,
      statusLabel: data.statusLabel,
      startedAt: data.startedAt,
      finishedAt: data.finishedAt,
      durationText: data.durationText,
      usageText: data.usageText,
      cost: data.usage.cost != null || data.usage.officialCost != null || data.usage.tokens > 0 || (hasModelChild && data.usage.missingCostRounds > 0) ? data.usageText : null,
      nodes: data.nodes,
      deliverables: data.deliverables,
      selfHealActions: data.selfHealActions,
      rework: data.rework,
      incompleteNodes: data.incompleteNodes,
      failureReason: data.failureReason,
      generatedAt: new Date(now()).toISOString(),
    });
    saveFinalReportState(stateFile, store, rootRun.runId, state);
  }

  // 交付目标：冻结会话经同项目校验与续跑链解析；跨项目或无归属目标时一律为 null，
  // 产物登记与消息投递都据此判定，绝不向已关闭/他项目会话假报成功。
  const delivery = resolveDeliveryTarget(rootRun, {
    runtimeRoot: config?.root,
    explicitSessionId: sessionId,
    schedulingSessions,
  });
  const boundSessionId = delivery.artifactSessionId || delivery.sessionId || null;
  const previousBoundSessionId = state.sessionId || null;
  if (boundSessionId && boundSessionId !== previousBoundSessionId) {
    // 续跑后绑定目标改指最新存活会话：同步刷新并补挂新会话「产物」页，避免崩溃恢复或延迟续跑后新会话缺产物
    state.sessionId = boundSessionId;
    state.continuedFrom = delivery.continuedFrom || previousBoundSessionId;
    if (previousBoundSessionId) state.artifactsRegistered = false;
  } else if (!state.sessionId) {
    state.sessionId = boundSessionId;
  }

  // 阶段 2：经显式会话产物登记通道挂入绑定调度会话「产物」页（不依赖交互轮次快照差，会话闲置或已关闭照常落盘）
  if (!state.artifactsRegistered) {
    if (!boundSessionId) {
      // 无可用绑定会话（跨项目拒绝 / 无归属目标）：绝不假报登记成功，保留下轮重试路径
      state.lastDeliveryError = `产物登记未完成：无可用绑定调度会话（${delivery.reason || 'no_target'}）`;
      state.deliveryTargetReason = delivery.reason || 'no_target';
      saveFinalReportState(stateFile, store, rootRun.runId, state);
      log(`[dag-final-report] ${rootRun.runId} 无可用绑定调度会话，产物登记待补：${state.lastDeliveryError}`);
      return { ok: true, pending: true, ...state };
    }
    const registeredPaths = [];
    if (config?.root) {
      registerSessionArtifact({
        root: config.root,
        sessionId: boundSessionId,
        cwd: project,
        path: state.reportPath,
        source: 'dag-final-report',
        runId: rootRun.runId,
        planId: data.planId,
        label: 'DAG 终态交付报告',
        sha256: state.reportSha256,
        at: state.generatedAt,
      });
      registeredPaths.push(state.reportPath);
      for (const item of (state.deliverables || []).filter(entry => entry.verified)) {
        try {
          registerSessionArtifact({
            root: config.root,
            sessionId: boundSessionId,
            cwd: project,
            path: item.path,
            source: 'dag-final-deliverable',
            runId: rootRun.runId,
            planId: data.planId,
            label: item.purpose || '约定交付物',
            sha256: item.sha256,
            at: state.generatedAt,
          });
          registeredPaths.push(item.path);
        } catch (error) {
          log(`[dag-final-report] 交付物登记跳过 ${item.path}：${msg(error)}`);
        }
      }
    }
    Object.assign(state, {
      artifactsRegistered: true,
      sessionId: boundSessionId,
      deliveryTargetReason: delivery.reason || null,
      registeredPaths,
    });
    saveFinalReportState(stateFile, store, rootRun.runId, state);
  }

  // 阶段 3：向绑定调度会话投递可直达收口消息（记录投递状态，中断可补投，幂等不重发）
  if (!state.messageDelivered) {
    const message = buildCloseoutMessage(data, {
      reportPath: state.reportPath,
      reportSha256: state.reportSha256,
      at: new Date(now()).toISOString(),
    });
    state.deliveryAttempts = (Number(state.deliveryAttempts) || 0) + 1;
    // 实时管理器在场时只认它解析出的存活目标（已关闭无后继 / 跨项目一律拒投）；
    // 无管理器时才回落写会话存档本身（该会话产物页与存档记录仍属本 run 的绑定目标）。
    const managerDelivers = typeof schedulingSessions?.deliverCloseoutMessage === 'function';
    const messageTargetId = managerDelivers
      ? (delivery.sessionId || null)
      : (delivery.artifactSessionId || delivery.sessionId || null);
    try {
      if (typeof deliverMessage === 'function') {
        const customTargetId = delivery.sessionId || state.sessionId || null;
        await deliverMessage({
          sessionId: customTargetId,
          rootRun,
          message,
          reportPath: state.reportPath,
          reportSha256: state.reportSha256,
          data,
        });
        state.deliveredSessionId = customTargetId;
        if (delivery.continuedFrom) state.continuedFrom = delivery.continuedFrom;
      } else {
        let delivered = false;
        let deliveryReason = null;
        let deliveredSessionId = null;
        if (messageTargetId) {
          // 优先经实时 SchedulingSessionManager 投递（同步更新内存消息并持久化存档，避免下次 #persist 覆盖收口消息）
          if (managerDelivers) {
            const liveRes = await schedulingSessions.deliverCloseoutMessage(messageTargetId, message, {
              runId: rootRun.runId,
              reportPath: state.reportPath,
              project: rootRun.project,
            });
            delivered = Boolean(liveRes?.delivered);
            deliveryReason = delivered ? null : (liveRes?.reason || 'delivery_rejected');
            if (delivered) {
              deliveredSessionId = liveRes?.sessionId || messageTargetId;
              if (liveRes?.continuedFrom) state.continuedFrom = liveRes.continuedFrom;
            }
          } else {
            // 无实时管理器：直接追加到绑定会话存档 / 内存消息，写穿才算投递成功
            let appended = false;
            if (config?.root) {
              appended = await appendCloseoutToArchive({
                runtimeRoot: config.root,
                sessionId: messageTargetId,
                message,
                runId: rootRun.runId,
                reportPath: state.reportPath,
              });
            }
            const live = schedulingSessions?.sessions?.get?.(messageTargetId);
            if (live && Array.isArray(live.messages)) {
              const exists = live.messages.some(item => typeof item?.text === 'string' && item.text.includes(rootRun.runId) && item.text.includes(state.reportPath));
              if (!exists) {
                live.messages.push(message);
                live.updatedAt = message.at;
              }
              appended = true;
            }
            delivered = appended;
            deliveryReason = appended ? null : 'archive_unavailable';
            if (delivered) deliveredSessionId = messageTargetId;
          }
        } else {
          deliveryReason = delivery.reason || 'no_target';
        }
        if (!delivered) {
          // 目标已关闭无后继 / 跨项目被拒 / 写入未落：绝不假报 messageDelivered，累加计数待下轮补投
          state.lastDeliveryError = `收口消息未投递（${deliveryReason}）`;
          state.deliveryTargetReason = delivery.reason || deliveryReason;
          saveFinalReportState(stateFile, store, rootRun.runId, state);
          log(`[dag-final-report] 收口消息未投递 ${rootRun.runId}（待下轮补投）：${state.lastDeliveryError}`);
          return { ok: true, pending: true, ...state };
        }
        state.deliveredSessionId = deliveredSessionId || messageTargetId;
        if (delivery.continuedFrom && !state.continuedFrom) state.continuedFrom = delivery.continuedFrom;
      }
      state.messageDelivered = true;
      state.deliveredAt = new Date(now()).toISOString();
      state.lastDeliveryError = null;
      saveFinalReportState(stateFile, store, rootRun.runId, state);
    } catch (error) {
      state.lastDeliveryError = msg(error);
      saveFinalReportState(stateFile, store, rootRun.runId, state);
      log(`[dag-final-report] 收口消息投递中断 ${rootRun.runId}（待下轮补投）：${state.lastDeliveryError}`);
      return { ok: false, partial: true, ...state };
    }
  }

  return { ok: true, idempotent: false, ...state };
}

function hasExistingFinalReportProgress(rootRun, store, config) {
  const state = loadFinalReportState(finalReportStateFile({ store, config, runId: rootRun.runId }), rootRun);
  return Boolean(state.reportWritten || state.artifactsRegistered || (Number(state.deliveryAttempts) || 0) > 0);
}

// 终态报告历史截断（P2a）：首次部署启用时记录既有已终结根 run 与激活时间，
// 防止重启首轮把历史已完结根 run 批量回填写入各项目主工作区并补发陈旧收口消息；
// 既有半途中断交付（hasExistingFinalReportProgress）与部署后新转终态的 run 照常交付。
function loadOrInitFinalReportCutoff({ mode = 'auto', baseDir, roots, store, config, now = Date.now }) {
  if (mode === null || mode === false || mode === 0) {
    return { activatedAtMs: null, skippedRunIds: new Set() };
  }
  if (mode !== 'auto') {
    const parsed = typeof mode === 'number' ? mode : Date.parse(String(mode));
    return { activatedAtMs: Number.isFinite(parsed) ? parsed : null, skippedRunIds: new Set() };
  }
  const file = baseDir ? path.join(baseDir, '.final-reports', '_cutoff.json') : null;
  if (file) {
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const activatedAtMs = Date.parse(String(parsed?.activatedAt || ''));
      if (Number.isFinite(activatedAtMs)) {
        return {
          activatedAtMs,
          skippedRunIds: new Set(Array.isArray(parsed?.skippedRunIds) ? parsed.skippedRunIds.map(String) : []),
        };
      }
    } catch { /* 首次部署尚未落盘截断基线 */ }
  }
  const activatedAtMs = Number(now()) || Date.now();
  const skippedRunIds = new Set();
  for (const root of Array.isArray(roots) ? roots : []) {
    if (!root || !isTerminal(root.status)) continue;
    if (hasExistingFinalReportProgress(root, store, config)) continue;
    skippedRunIds.add(root.runId);
  }
  if (file && baseDir && existsSync(baseDir)) {
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify({
        activatedAt: new Date(activatedAtMs).toISOString(),
        skippedRunIds: [...skippedRunIds],
      }, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
    } catch { /* 截断文件写失败仍保持内存截断，不回填历史 */ }
  }
  return { activatedAtMs, skippedRunIds };
}

function hasPendingDeliveryReconcile(deliveryStore, { schedulingSessions = null } = {}) {
  if (!deliveryStore?.all) return false;
  let records;
  try { records = deliveryStore.all(); } catch { return true; }
  const canDeliverSession = typeof schedulingSessions?.deliverDagMessage === 'function';
  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec?.enqueued || (rec.consumed && rec.sessionWritten)) continue;
    if (!rec.consumed && Number.isSafeInteger(rec.hubEventId)) return true;
    if (!rec.sessionWritten && rec.targetSessionId && rec.project && canDeliverSession) return true;
  }
  return false;
}

// 启动接线：发现全部未终结 DAG，独立恢复控制器并以有界频率轮询。单 DAG 单写入者（进程锁 + 本进程 in-flight 守卫）。
export function startDagControllers({
  config, store, directory = path.join(config.root, 'dag-runs'), intervalMs = 15000,
  idleIntervalMs = undefined, maxIdleIntervalMs = undefined, wakeCoalesceMs = DEFAULT_WAKE_COALESCE_MS,
  log = console.error, build = createDagRuntime, request = hubRequest,
  setIntervalFn = setInterval, clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout, clearTimeoutFn = clearTimeout,
  deliverFinalReport = deliverDagFinalReport, deliverMessage = null, schedulingSessions = null,
  finalReportCutoff = 'auto', ...rest
} = {}) {
  const runStore = store || createRunStore({ directory });
  const controllers = new Map(); // rootRunId → { ctl, lock, adoptPromise?, tickPromise?, ... }
  const terminalTasks = new Map(); // rootRunId → Promise（慢终态回收/报告单飞隔离）
  const pendingPatchChecks = new Map(); // rootRunId → Map<sigKey, { nodeId, repo, prNumber }>
  const seenSweepMergedKeys = new Set(); // 已从 pr-review-chain-state.json 消费过的合并信号去重
  let sweepStateStamp = '';
  let inflight = null; let stopped = false; let pendingRerun = false;
  let pendingRerunFull = false;
  const pendingRerunRoots = new Set();
  let pendingWakeFull = false;
  const pendingWakeRoots = new Set();
  let wakeTimer = null;
  let wakePromise = null;
  let resolveWakePromise = null;

  const every = Math.max(MIN_POLL_MS, Number(intervalMs) || MIN_POLL_MS);
  const idleTarget = idleIntervalMs === false
    ? every
    : (Number.isFinite(Number(idleIntervalMs)) && Number(idleIntervalMs) > 0
      ? Math.max(every, Number(idleIntervalMs))
      : Math.max(every * 4, DEFAULT_IDLE_POLL_MS));
  const idleCeiling = Number.isFinite(Number(maxIdleIntervalMs)) && Number(maxIdleIntervalMs) > 0
    ? Math.max(idleTarget, Number(maxIdleIntervalMs))
    : (idleIntervalMs !== undefined ? idleTarget : Math.max(idleTarget, MAX_IDLE_POLL_MS));
  const coalesceMs = Math.max(0, Number.isFinite(Number(wakeCoalesceMs)) ? Number(wakeCoalesceMs) : DEFAULT_WAKE_COALESCE_MS);
  let currentPollMs = every;
  let idleStreak = 0;
  let lastIdleBlockers = [];
  let timer = null;

  const rootTickTimeoutMs = Number.isFinite(Number(rest.rootTickTimeoutMs)) && Number(rest.rootTickTimeoutMs) > 0
    ? Number(rest.rootTickTimeoutMs) : ROOT_TICK_TIMEOUT_MS;
  const startGraceMs = Number.isFinite(Number(rest.rootTickStartGraceMs)) && Number(rest.rootTickStartGraceMs) > 0
    ? Number(rest.rootTickStartGraceMs) : ROOT_TICK_START_GRACE_MS;
  const waitGrace = promise => Promise.race([
    promise,
    new Promise(resolve => {
      const graceTimer = setTimeout(resolve, startGraceMs);
      graceTimer?.unref?.();
    }),
  ]);
  // sent 持久化：重启后同批状态变化不重复投递。与卡住巡检共用同一去重表与唤醒历史文件。
  const runsDir = runStore.directory || directory;
  const progressSent = rest.progressSent || createSentStore({ file: wakeSentFile(runsDir) });
  const wakeHistory = rest.wakeHistory || createWakeHistoryStore({ file: wakeHistoryFile(runsDir) });
  const deliveryStore = rest.deliveryStore || createDeliveryRecordStore({ file: deliveryRecordFile(runsDir) });
  const reconcileDeliveries = () => reconcileDeliveryRecords({
    deliveryStore,
    readStatus: eventId => request(config, '/v1/events/' + encodeURIComponent(eventId), { auth: 'source' }),
    schedulingSessions,
    now: rest.now || Date.now,
    log,
  });
  const notifyProgress = createProgressNotifier({
    post: event => request(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
    sent: progressSent,
    runtimeRoot: config?.root || null,
    schedulingSessions,
    isSessionLive: rest.isSessionLive,
    wakeHistory,
    deliveryStore,
    getRuns: () => runStore.listRuns(),
  });

  function enqueuePatchCheckSignal(rootRunId, sig) {
    if (!rootRunId || !sig) return;
    let map = pendingPatchChecks.get(rootRunId);
    if (!map) {
      map = new Map();
      pendingPatchChecks.set(rootRunId, map);
    }
    const key = `${sig.nodeId || '*'}:${String(sig.repo || '').toLowerCase()}#${Number(sig.prNumber) || 0}`;
    map.set(key, {
      nodeId: sig.nodeId || null,
      repo: sig.repo || null,
      prNumber: Number.isSafeInteger(Number(sig.prNumber)) && Number(sig.prNumber) > 0 ? Number(sig.prNumber) : null,
    });
  }

  function drainPatchChecksIntoController(rootRunId, ctl) {
    const map = pendingPatchChecks.get(rootRunId);
    if (!map?.size || typeof ctl?.requestPatchCheck !== 'function') return;
    for (const sig of map.values()) ctl.requestPatchCheck(sig);
    pendingPatchChecks.delete(rootRunId);
  }

  // 兜底：独立运行的 scripts/pr-review-sweep.mjs 若因无 item.session 未调控制台接口，
  // 仅更新了 pr-review-chain-state.json 的 verdict=merged（reported 或 prs[*].pendingWake）；
  // 在有活跃 patchWait 根链且文件 mtime/size 变化时补发一次性定向核对信号。
  function observeSweepMergedPrs(roots) {
    if (!config?.root) return;
    const hasPatchWait = roots.some(root =>
      root && !isTerminal(root.status) && !root.publish?.cancelRequested
      && Object.values(root.publish?.nodes || {}).some(n => n?.state === 'waiting' && n.waiting?.patchWait === true && !n.todo));
    if (!hasPatchWait) return;
    const sweepFile = path.join(config.root, SWEEP_STATE_FILE);
    let st;
    try { st = statSync(sweepFile); } catch { return; }
    if (!st?.isFile?.()) return;
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (stamp === sweepStateStamp) return;
    sweepStateStamp = stamp;
    let parsed;
    try { parsed = JSON.parse(readFileSync(sweepFile, 'utf8')); } catch { return; }
    const candidates = [];
    const reported = parsed?.reported && typeof parsed.reported === 'object' ? Object.values(parsed.reported) : [];
    for (const entry of reported) {
      if (entry && entry.verdict === 'merged' && entry.repo && entry.pr) {
        candidates.push({ repo: entry.repo, prNumber: entry.pr });
      }
    }
    const trackedPrs = parsed?.prs && typeof parsed.prs === 'object' ? Object.values(parsed.prs) : [];
    for (const item of trackedPrs) {
      if (!item || !item.done || !item.number || !item.repo) continue;
      const wakes = item.pendingWake && typeof item.pendingWake === 'object' ? Object.values(item.pendingWake) : [];
      if (wakes.some(w => w?.verdict === 'merged')) {
        candidates.push({ repo: item.repo, prNumber: item.number });
      }
    }
    for (const cand of candidates) {
      for (const hit of matchActivePatchWaits(roots, cand)) {
        const seenKey = `${hit.rootRunId}:${hit.nodeId}:${hit.waitRunId || ''}:${canonicalizeRepo(hit.repo)}#${hit.prNumber}`;
        if (seenSweepMergedKeys.has(seenKey)) continue;
        seenSweepMergedKeys.add(seenKey);
        if (seenSweepMergedKeys.size > SEEN_SWEEP_MERGED_LIMIT) {
          const oldest = seenSweepMergedKeys.values().next().value;
          if (oldest !== undefined) seenSweepMergedKeys.delete(oldest);
        }
        enqueuePatchCheckSignal(hit.rootRunId, hit);
      }
    }
  }

  function reschedulePoll(nextMs) {
    if (stopped || nextMs === currentPollMs) return;
    if (timer !== null) clearIntervalFn(timer);
    currentPollMs = nextMs;
    timer = setIntervalFn(() => { tickOnce(); }, currentPollMs);
    timer?.unref?.();
  }

  function resetIdleBackoff() {
    idleStreak = 0;
    lastIdleBlockers = [];
    reschedulePoll(every);
  }

  function startAdopt(rootRun) {
    const existing = controllers.get(rootRun.runId);
    if (existing) return existing;
    const lock = acquireControllerLock({ directory: runStore.directory || directory, runId: rootRun.runId });
    if (!lock.acquired) return null;
    const held = { lock, pending: true, pendingTick: false };
    controllers.set(rootRun.runId, held);
    held.adoptPromise = Promise.resolve().then(async () => {
      try {
        const ctl = await build({ rootRun, config, store: runStore, request, onVerifySettled: () => { void wake({ reason: 'verify-settled', rootRunId: rootRun.runId }); }, ...rest });
        if (stopped || controllers.get(rootRun.runId) !== held) {
          lock.release();
          return;
        }
        held.ctl = ctl;
        delete held.pending;
      } catch (error) {
        lock.release();
        if (controllers.get(rootRun.runId) === held) controllers.delete(rootRun.runId);
        log(`[dag] 恢复控制器失败 ${rootRun.runId}：${msg(error)}`);
      } finally {
        if (held.adoptTimeoutTimer) clearTimeout(held.adoptTimeoutTimer);
        delete held.adoptTimeoutTimer;
        delete held.adoptPromise;
        if (!stopped && controllers.get(rootRun.runId) === held && held.ctl && held.pendingTick) {
          held.pendingTick = false;
          void wake({ reason: 'adopt-settled', rootRunId: rootRun.runId });
        }
      }
    });
    held.adoptTimeoutTimer = setTimeout(() => {
      if (controllers.get(rootRun.runId) === held && held.adoptPromise) {
        log(`[dag] 根链恢复超时隔离 ${rootRun.runId}：${rootTickTimeoutMs}ms；保留锁，等待原操作完成`);
      }
    }, rootTickTimeoutMs);
    held.adoptTimeoutTimer?.unref?.();
    return held;
  }

  // DAG 终结（done/cancelled）后回收它的槽位 worktree：失败允许下轮重试且阻止空载退避；
  // 有未保存改动的槽位保留（不丢 WIP）并记日志，下次启动再试。
  const pruned = new Set();
  const pruneFailed = new Set();
  async function pruneSlots(rootRun) {
    if (pruned.has(rootRun.runId) || !rootRun.mirrorPath) return;
    pruned.add(rootRun.runId);
    try {
      const result = await (rest.removeSlots || (run => createSlotRuntime({ project: run.mirrorPath, gitDir: run.mirrorPath, runId: run.runId }).removeSlots()))(rootRun);
      pruneFailed.delete(rootRun.runId);
      if (result?.removed?.length || result?.kept?.length) log(`[dag] 回收已终结 DAG 槽位 ${rootRun.runId}：移除 ${result.removed.length} 个${result.kept?.length ? `，保留有未保存改动的槽位 ${result.kept.join(',')}` : ''}`);
    } catch (error) {
      pruned.delete(rootRun.runId);
      pruneFailed.add(rootRun.runId);
      log(`[dag] 回收槽位失败 ${rootRun.runId}：${msg(error)}`);
    }
  }

  let cutoff = null;
  const finalReportPending = new Set();
  const finalReportDone = new Set();

  function isFinalReportEligible(rootRun, { liveTransition = false } = {}) {
    if (!rootRun || !isTerminal(rootRun.status)) return false;
    const done = rootRun.publish?.finalReport;
    if (done?.reportWritten && done?.artifactsRegistered && done?.messageDelivered) return false;
    if (finalReportDone.has(rootRun.runId)) return false;
    if (!liveTransition && !hasExistingFinalReportProgress(rootRun, runStore, config)) {
      if (cutoff?.skippedRunIds?.has(rootRun.runId)) return false;
      if (Number.isFinite(cutoff?.activatedAtMs)) {
        const terminalMs = Date.parse(String(rootRun.finishedAt || rootRun.updatedAt || rootRun.createdAt || ''));
        if (Number.isFinite(terminalMs) && terminalMs < cutoff.activatedAtMs) return false;
      }
    }
    if (!rootRun.project || !existsSync(rootRun.project)) return false;
    const state = loadFinalReportState(finalReportStateFile({ store: runStore, config, runId: rootRun.runId }), rootRun);
    if (state.reportWritten && state.artifactsRegistered && state.messageDelivered) {
      finalReportDone.add(rootRun.runId);
      finalReportPending.delete(rootRun.runId);
      return false;
    }
    return true;
  }

  async function ensureFinalReport(rootRun, { liveTransition = false } = {}) {
    if (!isFinalReportEligible(rootRun, { liveTransition })) {
      if (rootRun?.runId) finalReportPending.delete(rootRun.runId);
      return;
    }
    try {
      const res = await deliverFinalReport({ rootRun, store: runStore, config, request, deliverMessage, schedulingSessions, log });
      const finished = Boolean(
        res && (
          res.skipped
          || (res.ok === true && !res.pending && !res.partial
            && (res.reportWritten === undefined || (res.reportWritten && res.artifactsRegistered && res.messageDelivered)))
        ),
      );
      if (finished) {
        finalReportDone.add(rootRun.runId);
        finalReportPending.delete(rootRun.runId);
      } else {
        finalReportPending.add(rootRun.runId);
      }
    } catch (error) {
      finalReportPending.add(rootRun.runId);
      log(`[dag-final-report] 终态报告交付异常 ${rootRun.runId}：${msg(error)}`);
    }
  }

  function hasPendingTerminalWork(roots) {
    if (terminalTasks.size > 0) return true;
    const terminalIds = new Set(roots.filter(root => root && isTerminal(root.status)).map(root => root.runId));
    for (const id of pruneFailed) if (!terminalIds.has(id)) pruneFailed.delete(id);
    for (const id of finalReportPending) if (!terminalIds.has(id)) finalReportPending.delete(id);
    if (pruneFailed.size > 0 || finalReportPending.size > 0) return true;
    for (const root of roots) {
      if (!root || !isTerminal(root.status)) continue;
      if (root.mirrorPath && !pruned.has(root.runId)) return true;
      let latest = root;
      try { latest = runStore.getRun(root.runId) || root; } catch { latest = root; }
      if (isFinalReportEligible(latest)) return true;
    }
    return false;
  }

  function updateIdleBackoff({ roots, readFailed = false, deliveryError = false, fromWake = false }) {
    const blockers = [];
    if (readFailed) blockers.push('read-error');
    if (roots.some(root => root && !isTerminal(root.status))) blockers.push('active-roots');
    if (controllers.size > 0) blockers.push('active-controllers');
    if (deliveryError || hasPendingDeliveryReconcile(deliveryStore, { schedulingSessions })) blockers.push('pending-deliveries');
    if (hasPendingTerminalWork(roots)) blockers.push('pending-terminal-work');
    if (pendingRerun || pendingWakeFull || pendingWakeRoots.size > 0 || pendingPatchChecks.size > 0) blockers.push('pending-wake');
    lastIdleBlockers = blockers;
    if (blockers.length > 0) {
      idleStreak = 0;
      reschedulePoll(every);
      return;
    }
    if (fromWake || idleCeiling <= every) {
      idleStreak = 0;
      reschedulePoll(every);
      return;
    }
    idleStreak += 1;
    const nextMs = Math.min(idleCeiling, every * (2 ** Math.min(idleStreak, 10)));
    reschedulePoll(nextMs);
  }

  // Coalesce overlapping scans, but a slow root is tracked by its own promise and does
  // not keep this scan in flight. A wake during a root tick is retained on that root.
  const scheduleScan = ({ full = true, targetRootIds = null, fromWake = false } = {}) => {
    if (stopped) return Promise.resolve();
    if (inflight) {
      pendingRerun = true;
      if (full || !targetRootIds?.size) pendingRerunFull = true;
      else for (const id of targetRootIds) pendingRerunRoots.add(id);
      return inflight;
    }
    let currentFull = full || !targetRootIds?.size;
    let currentTargets = currentFull ? null : new Set(targetRootIds);
    let currentFromWake = fromWake;
    pendingRerun = false;
    pendingRerunFull = false;
    pendingRerunRoots.clear();
    inflight = Promise.resolve().then(async () => {
      try {
        while (!stopped) {
          await runOnce({ targetRootIds: currentFull ? null : currentTargets, fromWake: currentFromWake });
          if (!pendingRerun) break;
          currentFull = pendingRerunFull || pendingRerunRoots.size === 0;
          currentTargets = currentFull ? null : new Set(pendingRerunRoots);
          currentFromWake = false;
          pendingRerun = false;
          pendingRerunFull = false;
          pendingRerunRoots.clear();
        }
      } finally { inflight = null; }
    });
    return inflight;
  };
  const tickOnce = () => scheduleScan({ full: true, fromWake: false });

  function flushWake() {
    wakeTimer = null;
    const resolve = resolveWakePromise;
    resolveWakePromise = null;
    wakePromise = null;
    const full = pendingWakeFull || pendingWakeRoots.size === 0;
    const rootIds = full ? null : new Set(pendingWakeRoots);
    pendingWakeFull = false;
    pendingWakeRoots.clear();
    if (stopped) {
      resolve?.();
      return;
    }
    Promise.resolve(scheduleScan({ full, targetRootIds: rootIds, fromWake: true }))
      .finally(() => resolve?.());
  }

  // 高频并发唤醒合并去重（G6）：同一窗口内多次调用共享一次扫描，定向 rootRunId 不放大无关根链与远端刷新。
  const wake = ({ reason: _reason = 'wake', rootRunId = null, full = false } = {}) => {
    if (stopped) return Promise.resolve();
    resetIdleBackoff();
    const cleanRootId = typeof rootRunId === 'string' && rootRunId.trim() ? rootRunId.trim() : null;
    if (full || !cleanRootId) pendingWakeFull = true;
    else pendingWakeRoots.add(cleanRootId);
    if (!wakePromise) {
      wakePromise = new Promise(resolve => { resolveWakePromise = resolve; });
      if (coalesceMs <= 0) {
        Promise.resolve().then(() => { if (wakePromise) flushWake(); });
      } else {
        wakeTimer = setTimeoutFn(flushWake, coalesceMs);
        wakeTimer?.unref?.();
      }
    }
    return wakePromise;
  };

  function notifyPrMerged({ repo = null, prNumber = null, state = 'MERGED', verified = true } = {}) {
    if (stopped) return { matched: [], woken: false };
    if (String(state ?? '').toUpperCase() !== 'MERGED' || verified !== true) return { matched: [], woken: false };
    let runs;
    try { runs = runStore.listRuns(); } catch { return { matched: [], woken: false }; }
    const matched = matchActivePatchWaits(runs, { repo, prNumber });
    if (!matched.length) return { matched: [], woken: false };
    const wokenRoots = new Set();
    for (const hit of matched) {
      enqueuePatchCheckSignal(hit.rootRunId, hit);
      if (!wokenRoots.has(hit.rootRunId)) {
        wokenRoots.add(hit.rootRunId);
        void wake({ reason: 'patch-merged', rootRunId: hit.rootRunId, nodeId: hit.nodeId });
      }
    }
    return { matched, woken: true };
  }

  async function runOnce({ targetRootIds = null, fromWake = false } = {}) {
    const targeted = Boolean(targetRootIds && targetRootIds.size > 0);
    let deliveryError = false;
    try {
      let roots = [];
      if (targeted) {
        for (const id of targetRootIds) {
          try {
            const root = runStore.getRun(id);
            if (root && root.nodeId === ROOT_NODE) roots.push(root);
          } catch { /* 目标根 run 尚未落盘或已删除，跳过 */ }
        }
      } else {
        let runs;
        try { runs = typeof runStore.readRuns === 'function' ? await runStore.readRuns() : runStore.listRuns(); }
        catch (error) {
          log(`[dag] 读取 dag-runs 失败（fail closed，本轮不推进）：${msg(error)}`);
          updateIdleBackoff({ roots: [], readFailed: true, fromWake });
          return;
        }
        try {
          const deliveries = await reconcileDeliveries();
          if (deliveries.errors.length) {
            deliveryError = true;
            log(`[dag-delivery] 对账失败：${deliveries.errors.join('；')}`);
          }
        } catch (error) {
          deliveryError = true;
          log(`[dag-delivery] 对账异常：${msg(error)}`);
        }
        if (stopped) return;
        roots = runs.filter(run => run.nodeId === ROOT_NODE);
        if (!cutoff) {
          cutoff = loadOrInitFinalReportCutoff({
            mode: finalReportCutoff,
            baseDir: runStore.directory || directory,
            roots,
            store: runStore,
            config,
            now: rest.now || Date.now,
          });
        }
        observeSweepMergedPrs(roots);
      }
      if (stopped) return;
      const advanceRoot = async rootRun => {
        if (stopped) return;
        if (isTerminal(rootRun.status)) {
          const held = controllers.get(rootRun.runId);
          // 正在恢复或执行的控制器不能安全地提前释放锁或删除引用。终态收口留给它完成后的下一轮。
          if (held?.tickPromise || held?.adoptPromise || held?.reconcilePromise) return;
          held?.lock?.release(); controllers.delete(rootRun.runId);
          pendingPatchChecks.delete(rootRun.runId);
          let cleanup = terminalTasks.get(rootRun.runId);
          if (!cleanup) {
            cleanup = Promise.resolve().then(async () => {
              try {
                await pruneSlots(rootRun);
                await ensureFinalReport(rootRun);
              } finally {
                if (terminalTasks.get(rootRun.runId) === cleanup) terminalTasks.delete(rootRun.runId);
              }
            });
            terminalTasks.set(rootRun.runId, cleanup);
          }
          return waitGrace(cleanup);
        }
        const held = startAdopt(rootRun);
        if (!held) return;
        if (held.adoptPromise) {
          await waitGrace(held.adoptPromise);
          if (stopped || controllers.get(rootRun.runId) !== held) return;
          if (!held.ctl) {
            if (held.adoptPromise) held.pendingTick = true;
            return;
          }
        }
        if (!held.ctl) return;
        if (held.reconcilePromise) {
          held.pendingTick = true;
          return waitGrace(held.reconcilePromise);
        }
        if (held.tickPromise) {
          held.pendingTick = true;
          return waitGrace(held.tickPromise);
        }
        held.tickPromise = Promise.resolve().then(async () => {
          try {
            do {
              held.pendingTick = false;
              drainPatchChecksIntoController(rootRun.runId, held.ctl);
              const snap = await held.ctl.tick();
          // 心跳：每轮推进成功后刷新本 run 控制器锁文件的 mtime。dag-stall 靠它判断控制器是否停摆——
          // tick 是单飞的，某一步挂住就再也不会写 publish，界面上只看到节点不动（2026-12-04 事故）。
            try { if (held.lock?.file) { const stamp = new Date(); utimesSync(held.lock.file, stamp, stamp); } }
            catch { /* 心跳刷新失败不影响推进，由巡检按旧心跳报警 */ }
            let latestRoot = null;
            try { latestRoot = runStore.getRun(rootRun.runId); } catch { latestRoot = null; }
          // tick 已持久化后再叫醒：优先投递存活 authorizationBasis 调度会话，重复事件 ID 去重。
            if (snap?.progress?.length) {
              try { await notifyProgress(latestRoot || rootRun, snap); }
              catch (error) { log(`[dag-progress] 唤醒投递失败 ${rootRun.runId}：${msg(error)}`); }
            }
              if (latestRoot && isTerminal(latestRoot.status)) {
                await ensureFinalReport(latestRoot, { liveTransition: true });
              }
            } while ((held.pendingTick || pendingPatchChecks.get(rootRun.runId)?.size) && !held.reconcilePromise && !stopped && controllers.get(rootRun.runId) === held);
          } catch (error) { log(`[dag] tick 失败 ${rootRun.runId}：${msg(error)}`); }
          finally {
            if (controllers.get(rootRun.runId) !== held) return;
            delete held.tickPromise;
            delete held.pendingTick;
          }
        });
        // A timeout is an observation, not a scheduling barrier. Waiting for it here would
        // keep the global scan in flight and starve healthy roots for the entire timeout.
        held.tickTimeoutTimer = setTimeout(() => {
          if (controllers.get(rootRun.runId) === held && held.tickPromise) {
            log(`[dag] 根链 tick 超时隔离 ${rootRun.runId}：${rootTickTimeoutMs}ms；保留锁和槽位，等待原操作完成`);
          }
        }, rootTickTimeoutMs);
        held.tickTimeoutTimer?.unref?.();
        held.tickPromise.finally(() => {
          if (held.tickTimeoutTimer) clearTimeout(held.tickTimeoutTimer);
          delete held.tickTimeoutTimer;
        }).catch(() => {});
        return waitGrace(held.tickPromise);
      };
      await Promise.all(roots.map(advanceRoot));
      if (!targeted && !stopped) {
        updateIdleBackoff({ roots, readFailed: false, deliveryError, fromWake });
      }
    } catch (error) {
      log(`[dag] 轮询异常：${msg(error)}`);
      if (!targeted && !stopped) updateIdleBackoff({ roots: [], readFailed: true, fromWake });
    }
  }

  timer = setIntervalFn(() => { tickOnce(); }, every);
  timer?.unref?.();
  tickOnce();
  async function reconcileDelivery(rootRunId, input) {
    if (stopped) throw new Error('DAG 控制器已停止');
    const root = runStore.getRun(rootRunId);
    if (!root || root.nodeId !== ROOT_NODE) throw new Error('DAG 根运行不存在');
    if (isTerminal(root.status)) throw new Error('DAG 已终结，不能再对账');
    const held = startAdopt(root);
    if (!held) throw new Error('DAG 控制器不可用');
    if (held.reconcilePromise) throw new Error('DAG 外部交付对账正在进行');
    // Reserve before waiting for an existing tick. A normal polling pass can then only
    // retain pendingTick; it cannot start a second writer in this interval.
    held.reconcilePromise = Promise.resolve().then(async () => {
      if (held.adoptPromise) await held.adoptPromise;
      if (stopped || controllers.get(rootRunId) !== held || !held.ctl) throw new Error('DAG 控制器不可用');
      if (held.tickPromise) await held.tickPromise;
      const current = runStore.getRun(rootRunId);
      if (isTerminal(current.status)) throw new Error('DAG 已终结，不能再对账');
      held.tickPromise = Promise.resolve().then(() => held.ctl.reconcileDelivery(input));
      try { return await held.tickPromise; } finally {
        if (controllers.get(rootRunId) === held) delete held.tickPromise;
      }
    });
    try { return await held.reconcilePromise; } finally {
      if (controllers.get(rootRunId) === held) {
        delete held.reconcilePromise;
        const pending = held.pendingTick;
        delete held.pendingTick;
        if (pending && !stopped) void wake({ reason: 'reconcile-settled', rootRunId });
      }
    }
  }
  return {
    tickOnce,
    wake,
    notifyPrMerged,
    reconcileDelivery,
    pollState() {
      return {
        pollIntervalMs: currentPollMs,
        baseIntervalMs: every,
        idleCeilingMs: idleCeiling,
        idleBackedOff: currentPollMs > every,
        idleStreak,
        lastIdleBlockers: [...lastIdleBlockers],
      };
    },
    stop() {
      stopped = true;
      if (wakeTimer !== null) {
        clearTimeoutFn(wakeTimer);
        wakeTimer = null;
      }
      if (resolveWakePromise) {
        const resolve = resolveWakePromise;
        resolveWakePromise = null;
        wakePromise = null;
        resolve();
      }
      pendingWakeFull = false;
      pendingWakeRoots.clear();
      pendingPatchChecks.clear();
      if (timer !== null) {
        clearIntervalFn(timer);
        timer = null;
      }
      for (const held of controllers.values()) {
        if (held.tickTimeoutTimer) clearTimeout(held.tickTimeoutTimer);
        if (held.adoptTimeoutTimer) clearTimeout(held.adoptTimeoutTimer);
        held.lock?.release();
      }
      controllers.clear();
      closeDagLocalReaders(config?.root);
    },
  };
}
