import { readFileSync } from 'node:fs';
import path from 'node:path';
import { discoverPlatforms, defaultProbe, parseTierAgent, tierAgentId } from './platform-models.mjs';
import { readDetours } from './detour.mjs';
import { effectivePolicy, loadPolicy } from './detour-policy.mjs';
import { defaultModelOf, sourceAgentId } from './session-execution.mjs';
import { nodeTier, TIERS } from './dag-tier.mjs';
import { dagAgentHost, dagEventType, dagPlatformRoute, dagRoute, dagSource, isDagHostDetoured, readDagRules } from './dag-routing.mjs';

export const FAILURE_CATEGORIES = [
  'capability_gap',
  'env',
  'auth',
  'deps',
  'test_baseline',
  'approach',
  'unknown',
];
const FAILURE_CATEGORY_SET = new Set(FAILURE_CATEGORIES);

export const NO_CROSS_PLATFORM_ROUTE = '同平台升档（无跨平台路由）';
export const NO_CROSS_PLATFORM_SAME_TIER = '同平台换打法（非能力失败不升档）';

const AUTH_PATTERN = /\b(401|403|unauthorized|forbidden|unauthenticated|invalid[_ -]?token|expired[_ -]?token|permission denied|access denied|auth(?:entication|orization)?\s+fail(?:ed|ure)?|credentials?|api[_ -]?key|oauth|login required)\b|凭据|鉴权|未授权|权限不足|登录失效/i;
const DEPS_PATTERN = /\b(ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (?:module|package)|ENOENT[^\n]*node_modules|ERESOLVE|peer dep|ImportError|ModuleNotFoundError|pip install|cargo[^\n]*dependency)\b|\bnpm ERR!(?=\s|$)|缺少依赖|依赖安装失败/i;
const ENV_PATTERN = /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ENOSPC|ENOMEM|EACCES|EPERM|spawn [^\n]* ENOENT|command not found|port [^\n]* in use|EADDRINUSE|socket hang up|network error|disk full|rate[_ -]?limit|429)\b|环境故障|端口占用|网络超时|磁盘(?:空间|容量)|频限/i;
const TEST_BASELINE_PATTERN = /\b(pre-existing|unrelated test|flaky test|test baseline|test harness)\b|基线测试|存量测试|测试基线/i;
const APPROACH_PATTERN = /\b(wrong approach|split task|scope mismatch|nothing-to-publish|waiting-unverifiable|design-deviation|sensitive-path)\b|换打法|拆小任务|无模型脚本|实现路径/i;
const CAPABILITY_PATTERN = /\b(capability[_ -]?gap|reasoning[_ -]?fail(?:ed|ure)?|model[_ -]?capability|cannot solve|unable to resolve complex|logic invariant|(?<!disk\s)capacity[_ -]?(?:limit|exceeded|insufficient|gap|exhausted|bound(?:ary)?)|out of capacity|context[_ -]?(?:limit|window|length|overflow|exceeded)|token[_ -]?limit|max[_ -]?turns?(?: reached| exceeded)?|too complex)\b|能力不足|能力受限|推理不足|模型能力|(?<!磁盘)容量(?:不足|受限|上限|超限|无法完成)|(?:超出|超过)(?!磁盘)容量|因容量无法完成|上下文(?:不足|超限|受限|窗口不足)|(?:超出|超过)上下文/i;

// §2.4 结构化优先失败分流：瞬态超时/信号终止判定（供 classifyFailure 与控制器复跑接线复用）。
// 瞬态退出码：124（命令超时）与 128+N（被信号 N 终止，N<=64）。
const SIGNAL_EXIT_BASE = 128;
const SIGNAL_EXIT_MAX = 192;

export function isTransientVerifyExitCode(exitCode) {
  const code = Number(exitCode);
  if (!Number.isInteger(code)) return false;
  return code === 124 || (code >= SIGNAL_EXIT_BASE && code <= SIGNAL_EXIT_MAX);
}

export function isTransientFailure({ timedOut, signal, exitCode } = {}) {
  if (timedOut === true) return true;
  if (typeof signal === 'string' && signal.trim()) return true;
  if (typeof signal === 'number' && Number.isFinite(signal) && signal > 0) return true;
  return isTransientVerifyExitCode(exitCode);
}

// 文本回落抗误报：HTTP 状态码断言失败行（含 200 !== 401、expected 200 to equal 401、
// TAP/AssertionError 独立字段 expected: 401 / actual: 401, 以及断言 diff +401/-401）是单测断言噪声，不是真实 auth 故障。
const HTTP_ASSERTION_LINE = /\b\d{3}\s*(?:!==|===|==|!=|<=|>=|<>)\s*\d{3}\b|\b(?:expected|actual|assert(?:ed|ion)?|got|received)\b[^\n]*?\b\d{3}\b[^\n]*?\b\d{3}\b|^\s*(?:expected|actual|received|got)\s*:\s*['"]?\d{3}['"]?\s*,?\s*$|^\s*[+-]\s*['"]?\d{3}['"]?\s*,?\s*$/i;
// 测试名/用例标题行与堆栈定位噪声（TAP # Subtest: / not ok / ok N、spec ✖ / ▶ 等标记、FAIL xxx.test.mjs、location/stack）：
// 其措辞不构成真实错误证据，防止测试标题或文件路径里的 context window / 401 等字样误触发 capability_gap 升档或 auth 误判。
const TEST_RUNNER_TITLE_LINE = /^\s*(?:not ok\b|ok \d+\s*[-#]|#\s*(?:sub)?test\b|[✗✔✓✘✖×√❌⚠▶]\s*|(?:FAIL|PASS)(?:ED)?\s+[^\n]*\.(?:test|spec)\.\w+|location:\s*|test at\s+[^\n]+:\d+:\d+\s*$|at\s+[^\n]+:\d+:\d+\)?(?:\s*\{)?\s*$|[\w.<>$]+\s+\((?:file:\/\/|node:|\/)[^\n]+:\d+:\d+\)\s*$)/i;
const TEST_TITLE_LINE = new RegExp(
  `${TEST_RUNNER_TITLE_LINE.source}|^\\s*(?:\\d+[.)]\\s|[-*•]\\s*(?:test|it|spec|case|scenario|用例|场景)\\b)`,
  'i',
);

export function classifyFailure({ failureCategory, reason, detail, lastError, tests, receiptDiag, verifyResult, timedOut, signal, exitCode } = {}) {
  const explicit = String(failureCategory ?? detail?.failureCategory ?? detail?.category ?? '').trim();
  if (FAILURE_CATEGORY_SET.has(explicit)) return explicit;

  const reasonStr = String(reason || '').trim();
  if (['nothing-to-publish', 'design-deviation', 'sensitive-path'].includes(reasonStr) || reasonStr.startsWith('waiting-unverifiable:')) {
    return 'approach';
  }

  // §2.4 结构化字段优先：显式 failureCategory / reason 之后、文本回落之前，
  // 从顶层入参与 verifyResult / tests / detail / receiptDiag 提取 timedOut / signal / exitCode；
  // 明确瞬态超时或信号终止归 env（瞬态复跑由控制器接线，绝不据此升档）。
  const structuredSources = [{ timedOut, signal, exitCode }, verifyResult, tests, detail, receiptDiag];
  const pickStructured = key => {
    for (const source of structuredSources) {
      const value = source?.[key];
      if (value !== undefined && value !== null && value !== '') return value;
    }
    return undefined;
  };
  if (isTransientFailure({
    timedOut: pickStructured('timedOut'),
    signal: pickStructured('signal'),
    exitCode: pickStructured('exitCode'),
  })) return 'env';

  const text = [
    reasonStr,
    detail?.tests,
    detail?.reason,
    lastError,
    tests?.exitCode === 0 ? null : tests?.tail,
    verifyResult?.exitCode === 0 ? null : verifyResult?.tail,
    receiptDiag?.category,
    receiptDiag?.reason,
    receiptDiag?.sample,
  ].filter(v => typeof v === 'string' && v.trim()).join('\n');

  if (!text) return 'unknown';

  const lines = text.split('\n');
  // capability 扫描排除测试标题与堆栈定位行；auth 扫描排除 HTTP 状态码断言行与测试运行器标题/堆栈行；其余类别仍扫全文。
  const capabilityText = lines.filter(line => !TEST_TITLE_LINE.test(line)).join('\n');
  const authText = lines.filter(line => !HTTP_ASSERTION_LINE.test(line) && !TEST_RUNNER_TITLE_LINE.test(line)).join('\n');

  if (capabilityText && CAPABILITY_PATTERN.test(capabilityText)) return 'capability_gap';
  if (authText && AUTH_PATTERN.test(authText)) return 'auth';
  if (DEPS_PATTERN.test(text)) return 'deps';
  if (ENV_PATTERN.test(text)) return 'env';
  if (TEST_BASELINE_PATTERN.test(text)) return 'test_baseline';
  if (APPROACH_PATTERN.test(text)) return 'approach';
  return 'unknown';
}

export const canBumpTierForFailure = category => category === 'capability_gap';

const EARLY_STEP_UP_EXCLUDED_CATEGORIES = new Set(['env', 'auth', 'deps', 'test_baseline']);

/**
 * #1655 轻模型连续返工第 2 轮按原因自动阶梯升一档（light -> standard）：
 * - 仅对 currentTier === 'light' 生效（standard/heavy 保持既有 MAX_ATTEMPTS=3 与 canBumpTierForFailure 契约，封顶 heavy 绝不进 xhigh）；
 * - 仅在进入第 2 轮返工/重试（effectiveAttempt >= 2 或 reworkCount >= 2）时触发；
 * - 严格排除外部/测试基线故障（env/auth/deps/test_baseline）与瞬态超时/信号终止。
 */
export function shouldEarlyStepUpLightTier({
  currentTier,
  failureCategory,
  effectiveAttempt = 1,
  reworkCount = 0,
  timedOut,
  signal,
  exitCode,
  verifyResult,
  tests,
  detail,
  receiptDiag,
} = {}) {
  if (String(currentTier ?? '').trim().toLowerCase() !== 'light') return false;
  const attemptNum = Number(effectiveAttempt);
  const reworkNum = Number(reworkCount);
  const atSecondRework = (Number.isFinite(attemptNum) && attemptNum >= 2)
    || (Number.isFinite(reworkNum) && reworkNum >= 2);
  if (!atSecondRework) return false;
  for (const source of [{ timedOut, signal, exitCode }, verifyResult, tests, detail, receiptDiag]) {
    if (source && isTransientFailure({ timedOut: source.timedOut, signal: source.signal, exitCode: source.exitCode })) {
      return false;
    }
  }
  const category = String(failureCategory ?? '').trim().toLowerCase();
  if (EARLY_STEP_UP_EXCLUDED_CATEGORIES.has(category)) return false;
  return true;
}

export function strategyForFailureCategory(category) {
  switch (category) {
    case 'capability_gap': return 'tier-up';
    case 'env': return 'fix-env-or-switch-platform';
    case 'auth': return 'fix-auth-or-switch-platform';
    case 'deps': return 'fix-deps-or-switch-platform';
    case 'test_baseline': return 'fix-test-baseline-or-split';
    case 'approach': return 'change-approach-or-split';
    default: return 'switch-platform-or-split';
  }
}

const fallbackProposal = category => {
  const allowBump = canBumpTierForFailure(category);
  const strategy = strategyForFailureCategory(category);
  return allowBump
    ? { reason: NO_CROSS_PLATFORM_ROUTE, tierBump: 1, failureCategory: category, strategy }
    : { reason: `${NO_CROSS_PLATFORM_SAME_TIER} [${category}]`, tierBump: 0, failureCategory: category, strategy };
};

// Returns a proposal for the runtime to dispatch; never edits routing or quota state.
export function createCrossPlatformApproachChooser({ config, probe = defaultProbe } = {}) {
  return async function chooseApproach({ nodeId, run = {}, nextTier, failureCategory, failure } = {}) {
    const category = classifyFailure({
      failureCategory: failureCategory ?? run?.failureCategory ?? run?.appliedAdvance?.result?.detail?.failureCategory,
      reason: failure?.reason ?? run?.failureReason,
      detail: failure?.detail ?? run?.appliedAdvance?.result?.detail,
      lastError: failure?.lastError ?? run?.lastError,
      tests: failure?.tests ?? run?.tests,
      receiptDiag: failure?.receiptDiag ?? run?.hub?.receiptDiag,
      // §2.4 结构化透传：验证回执的 timedOut/signal/exitCode 优先于文本参与分流。
      verifyResult: failure?.verifyResult ?? run?.verifyResult ?? null,
      timedOut: failure?.timedOut ?? failure?.verifyResult?.timedOut ?? run?.timedOut,
      signal: failure?.signal ?? failure?.verifyResult?.signal ?? run?.signal,
      exitCode: failure?.exitCode ?? failure?.verifyResult?.exitCode ?? run?.exitCode,
    });
    const allowBump = canBumpTierForFailure(category);
    const tierBump = allowBump ? 1 : 0;
    const strategy = strategyForFailureCategory(category);
    const defaultResult = () => fallbackProposal(category);

    try {
      if (!config?.root) return defaultResult();
      const raw = readDagRules(config);
      if (!raw) return defaultResult();
      const settings = JSON.parse(readFileSync(path.join(config.root, 'platform-models.json'), 'utf8'));
      const detours = readDetours(config);
      const roles = effectivePolicy(loadPolicy(config), run.project);
      const role = run.role || 'dev';
      const node = run.nodes?.find(node => node.id === (nodeId || run.nodeId)) || { complexity: 'standard' };
      const currentTier = TIERS.includes(run.tier) ? run.tier : nodeTier(node, role);
      const pair = roles[role] || {};
      const preferred = [...Object.values(roles).flatMap(pair => [pair.primary, pair.fallback]), ...Object.keys(settings.platforms || {})].filter(Boolean);
      const platforms = discoverPlatforms(raw, { catalog: {}, preferred, probe, includeAntigravity: false });
      const hostOf = id => dagAgentHost(raw, id);
      let current = run.platform || run.agent?.id || run.agent;
      const eventSource = dagSource(config, raw);
      if (!current && run.project) {
        const base = dagEventType(run.project, role);
        const tiered = settings.enabled === true ? dagEventType(run.project, `${role}.${currentTier}`) : base;
        const type = raw.rules?.some(rule => rule.when?.types?.includes(tiered)) ? tiered : base;
        current = dagRoute(raw, eventSource, type)?.to;
        if (!current) return defaultResult();
      }
      current ||= pair.primary;
      const currentHost = hostOf(current);
      if (!currentHost || !platforms.some(platform => hostOf(platform.id) === currentHost)) return defaultResult();

      const baseTier = run.tier || parseTierAgent(sourceAgentId(current))?.tier || currentTier;
      const computedTier = allowBump
        ? (TIERS.includes(nextTier) ? nextTier : nodeTier({ ...node, complexity: TIERS.includes(baseTier) ? baseTier : currentTier }, role, { bump: 1 }))
        : nodeTier({ ...node, complexity: TIERS.includes(baseTier) ? baseTier : currentTier }, role, { bump: 0 });
      // 严守 TIERS 边界：任意失败与换打法均封顶 heavy，绝不进入 xhigh。
      const tier = TIERS.includes(computedTier) ? computedTier : 'heavy';

      const candidates = platforms.filter(platform => platform.verdict !== 'broken' && hostOf(platform.id) !== currentHost)
        .sort((a, b) => Number(hostOf(b.id) === hostOf(pair.fallback)) - Number(hostOf(a.id) === hostOf(pair.fallback)));
      for (const platform of candidates) {
        const tiers = settings.platforms?.[platform.id];
        if (settings.enabled === true && !TIERS.every(level => typeof tiers?.[level] === 'string' && tiers[level].trim())) continue;
        const agentId = settings.enabled === true ? tierAgentId(platform.id, tier) : platform.id;
        const agent = raw.agents[agentId];
        if (!agent?.worker || !['read', 'edit', 'full'].includes(agent.access || 'edit')) continue;
        if (role !== 'review' && ((platform.access || 'edit') === 'read' || (agent.access || 'edit') === 'read')) continue;
        const model = defaultModelOf(agent);
        if (settings.enabled === true && model !== tiers[tier]) continue;
        if (isDagHostDetoured(raw, detours, hostOf(platform.id))) continue;
        if (run.project && !dagPlatformRoute(raw, eventSource, {
          project: run.project, role, tier: settings.enabled === true ? tier : null, platform: platform.id,
        })) continue;
        return {
          reason: allowBump
            ? `auto-escalate-after-3-attempts: ${current} -> ${platform.id}`
            : `auto-switch-platform-after-3-attempts (${category}): ${current} -> ${platform.id}`,
          tierBump,
          failureCategory: category,
          strategy,
          platform: platform.id,
          agent: agentId,
          model,
          tier,
        };
      }
    } catch { /* Unavailable runtime evidence preserves the existing escalation path. */ }
    return defaultResult();
  };
}
