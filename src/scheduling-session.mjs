import { ChildProcess, spawn, execFile } from 'node:child_process';
import { isRestartActive } from './service-restart.mjs';
import { existsSync, statSync, lstatSync, readFileSync, writeFileSync, renameSync, readdirSync, realpathSync, mkdirSync, unlinkSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { parseEnv } from 'node:util';
import { appendFileSync } from 'node:fs';
import { decideByKind, mergeCall, detectPrCreated, isReadOnlyInspectionCommand } from './session-permission.mjs';
import { buildReviewRequest } from './pr-review-chain.mjs';
import { prRouteFor, skipReview, SWEEP_STATE_FILE } from './pr-review-sweep.mjs';
import { MissionValidationError, buildMissionPromptBlock, evaluateTurnGate, hasSessionOpenReviewTracking, mergeMission } from './session-mission.mjs';
import { postReviewRequestEvent } from './hub.mjs';
import { extractDesignChallengeMaterial, extractOptChainRequest, optKey, redactOptText } from './opt-chain.mjs';
import { validateCardQuality } from './card-quality.mjs';
import { loadConsoleConfig } from './config.mjs';
import { verifyDocsOnlyPush } from './protected-push.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { client, methods, ndJsonStream } from '@agentclientprotocol/sdk';
import { ArchiveError, ARCHIVE_SUMMARY, isArchiveId, resolveContinuationChain, SessionArchive, toArchiveSummary, updateArchiveContinuedTo } from './session-archive.mjs';
import { isQuotaNotice, parseSwitchPlatformCommand, platformLabelFor, resolveCommandTarget, buildSwitchPrompt } from './session-platform-switch.mjs';
import { isEasyCodeCommand } from './platform-probe.mjs';
import { compareArtifacts, listExplicitSessionArtifacts, readArtifact, resolveDownload, resolveSessionArtifacts, snapshotArtifacts, diffArtifactSnapshots, validateArtifactPath, ARTIFACT_EXTENSIONS, DOWNLOAD_EXTENSIONS, EXCLUDED_DIRS, MAX_DEPTH, MAX_FILES, MAX_BYTES, MAX_DOWNLOAD_BYTES } from './artifacts.mjs';
import { buildOpenItemsTasks } from './scheduling-prompt-open-items.mjs';
import { PRD_GUIDE_PROMPT } from './prd-guide.mjs';
import { PONYTAIL_DEV_PROMPT, PONYTAIL_DESIGN_PROMPT, CONTEXT_ECONOMY_PROMPT } from './ponytail-guide.mjs';
import { findLegacyCodexHome, migrateUserCodexSessions, prepareSessionCodexHome, defaultUserCodexHome } from './session-codex-home.mjs';
import { applyCodexHomeConfig } from './plugins/billion-context/codex.mjs';
import { buildDirectEnv } from './plugins/billion-context/wiring.mjs';
import { HubSchedulingSessionAdapter, HubSchedulingError, HUB_SCHEDULING_AGENT_LABEL, HUB_RECONCILE_INTERVAL_MS, schedulingSubject, schedulingEventId, mapHubStateToStatus, numericEventId, readHubRun, hubEventBlockedReason, queuedActivityText, isHubSessionClosedOnDisk } from './hub-scheduling-session.mjs';
import { buildSchedulingContext, contextTrailer, composeTurnText, prevAgentFrom, hasOpenCardsFor, snapshotLinesFrom, isBareContinuation, exchangesFrom, HANDOVER_ROUNDS } from './scheduling-context.mjs';
import { readFinalMessage, readPartialMessage, readRunActivity } from './run-output.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, isTerminal } from './dag-run.mjs';
import { createDagService, createDagBounded, createDagFromPassphrase, parseDispatchPassphrase } from './dag-service.mjs';
import { loadNativePlan, assertDesignCoverage } from './dag-plan.mjs';
import { createPlanDigest } from './vibe-plan.mjs';
import { assertDagConsumers, assertDispatchWorkspace, assertWorkerStartWorkspace } from './dag-wiring.mjs';
import { saveSessionAttachments, attachmentPrompt } from './session-attachments.mjs';
import { resolveProjectWorkspace } from './projects.mjs';
import { prepareNativeLauncher } from './native-launcher.mjs';
import { captureSessionBillingSnapshot, readBillingSnapshot } from './billing-snapshot.mjs';
import { CONTEXT_SOURCES, NATIVE_COMPACT_HOSTS, buildContextUsage, decideManualCompact, normalizeContextUsage, SessionContextError } from './session-context.mjs';
import { ClaudeUsageCollector, promptBillingUsage, observePromptUsage, appendUsageRequestLedger, sanitizeUsageLedgerRecord, extractReportedCostUsd, USAGE_LEDGER_FILENAME } from './provider-usage.mjs';
import { NativePermissionBridge } from './session-full-access.mjs';
import { SESSION_TIERS, normalizeExplicitTier, PlatformModelsError } from './platform-models.mjs';

// 带附件时用户正文额度（附件清单另计，见 send）。
const ATTACHMENT_TEXT_LIMIT = 12000;
import { probeClaudeModels } from './acp-probe.mjs';
import { beginRuntimeValidation, finishRuntimeValidation } from './acp-runtime-validation.mjs';
import { isCloseoutNudge, isCloseoutReport, isCloseoutReportComplete, ensureCloseoutMission } from './session-closeout.mjs';
import { archivedTaskTitleText, diagnoseTaskTitleResult, initialTaskTitle, redactTitle, sanitizeMissionItems, semanticTaskTitle, summarizeLightMissionSummary, summarizeLightMissionText, summarizeLightTaskTitle, taskTitleSource } from './session-title.mjs';
import { buildMissionDeltaPrompt, missionHistoryText } from './session-mainline-history.mjs';
import { projectMobileMission } from '../mobile/src/features/sessions/projections.mjs';
import { createDecisionState, ingestReply, publicDecisions, pendingDecisions, pickOption, matchSpokenChoices, writebackText, spokenNote, rejectText, readDecisionState, writeDecisionState, validateDecision, DecisionCardError } from './decision-card.mjs';
import { createDesignConfirmService } from './design-confirm.mjs';
import { bindNotebooklmSessionEnv, loadEnabledAcpMcpServers } from './session-plugins.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DIRECT_SESSION_KINDS = new Set(['normal', 'design']);
const DIRECT_TURN_ID_RE = /^turn-[a-f0-9-]{36}$/i;
const USAGE_LEDGER_MAX_BYTES = 4 * 1024 * 1024;

function sanitizeDirectTurnId(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return DIRECT_TURN_ID_RE.test(trimmed) ? trimmed : null;
}

function sanitizeDirectSessionKind(value) {
  return typeof value === 'string' && DIRECT_SESSION_KINDS.has(value) ? value : null;
}

function writeSessionUsageLedger({ root, record, isDirectSession = false }) {
  if (!root || !record) return { ok: false, error: 'ledger_path_unresolved' };
  if (!isDirectSession) return appendUsageRequestLedger({ root, record, onError: () => {} });
  const turnId = sanitizeDirectTurnId(record.turnId);
  const sessionKind = sanitizeDirectSessionKind(record.sessionKind);
  if (!turnId || !sessionKind) return appendUsageRequestLedger({ root, record, onError: () => {} });
  const probe = sanitizeUsageLedgerRecord({ turnId, sessionKind });
  if (probe?.turnId === turnId && probe?.sessionKind === sessionKind) {
    return appendUsageRequestLedger({ root, record, onError: () => {} });
  }
  // shortcut: src/provider-usage.mjs 归 wave-0 兄弟节点 #1644 独占，其白名单未含 turnId/sessionKind 前
  // 复用 sanitizeUsageLedgerRecord 脱敏基线，仅追加严格校验后的 UUID turnId 与两值枚举 sessionKind，
  // 并以 .1 备份轮转（不清空当日账）；provider-usage.mjs 放行两字段后上方分支自动退回单路径。
  try {
    const sanitized = sanitizeUsageLedgerRecord(record);
    if (!sanitized) return { ok: false, error: 'ledger_record_unusable' };
    const clean = { ...sanitized, turnId, sessionKind };
    const target = path.join(path.resolve(root), USAGE_LEDGER_FILENAME);
    const line = `${JSON.stringify(clean)}\n`;
    const bytes = Buffer.byteLength(line);
    let existing = 0;
    try { existing = statSync(target).size; } catch { existing = 0; }
    const rotated = existing + bytes > USAGE_LEDGER_MAX_BYTES;
    mkdirSync(path.dirname(target), { recursive: true });
    if (rotated) {
      try { renameSync(target, `${target}.1`); } catch { /* 目标尚未落盘或已被轮转时继续写入新文件 */ }
      writeFileSync(target, line, { mode: 0o600 });
    } else {
      appendFileSync(target, line, { mode: 0o600 });
    }
    try { chmodSync(target, 0o600); } catch { /* best-effort */ }
    return { ok: true, path: target, bytes, rotated };
  } catch (error) {
    return { ok: false, error: error?.code || error?.message || 'ledger_write_failed' };
  }
}
// 单会话产物清单上限：长期会话只保留最近改动，避免清单无限增长。
const MAX_TRACKED_ARTIFACTS = 100;
function isSafeArchivedArtifactPath(relPath, maxDepth = MAX_DEPTH) {
  const raw = String(relPath ?? '');
  if (!raw || raw.includes('\0') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) return false;
  const normalized = raw.replace(/\\/g, '/');
  const segments = normalized.split('/');
  if (!segments.length || segments.length > maxDepth) return false;
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg.startsWith('.') || EXCLUDED_DIRS.has(seg))) return false;
  if (segments.slice(0, -1).some(seg => path.extname(seg).toLowerCase() === '.app')) return false;
  return true;
}
const REPOSITORY_ROOT = path.resolve(MODULE_DIR, '..');
export const DEFAULT_ADAPTER_PATH = path.join(REPOSITORY_ROOT, 'node_modules', '@agentclientprotocol', 'codex-acp', 'dist', 'index.js');
export const DEFAULT_CLAUDE_ADAPTER_PATH = path.join(REPOSITORY_ROOT, 'node_modules', '@agentclientprotocol', 'claude-agent-acp', 'dist', 'index.js');
export const HUB_TOOLS_PATH = path.join(REPOSITORY_ROOT, 'src', 'mcp', 'hub-tools.mjs');

// 调度会话挂载的只读 MCP server：stdio JSON-RPC，数据来自 Autoloop Hub。
// env 最小透传（ACP stdio MCP 无 cwd 字段，脚本用绝对路径，工作目录无影响）。
// 注意：owner key 只经 AGENT_AUTOLOOP_HOME/config.json 在 MCP 子进程内读取，绝不进入这里的参数。
export const SESSION_KIND_LABELS = { normal: '普通会话', scheduling: '调度会话', design: '设计会话' };

// 内部压缩专用标记（P1-3）：Symbol 键无法经由 HTTP JSON options 伪造，只有 compactSession 能注入，
// 用于让空闲设计会话的原生 /compact 折叠轮通过 send() 的设计会话斜杠命令拦截。
const INTERNAL_COMPACT = Symbol('scheduling-session.internal-compact');
const SESSION_KINDS = Object.keys(SESSION_KIND_LABELS);
const antigravityModelConfig = model => {
  const match = /^(.*)-(xhigh|high|medium|low)$/.exec(String(model || ''));
  return match ? { model: match[1], thoughtLevel: match[2] } : { model, thoughtLevel: null };
};
const isAntigravityLaunch = launch => launch?.use === 'acp' && (path.basename(launch.command?.[0] || '') === 'agy' || /^antigravity(?:-tier-(?:light|standard|heavy))?$/.test(launch.platform || ''));
const isEasyCodePlatform = value => /^easycode(?:-|$)|easy\s*code/i.test(String(value || ''));
const isEasyCodeLaunch = launch => launch?.use === 'acp' && (isEasyCodeCommand(launch.command) || isEasyCodePlatform(launch.platform) || isEasyCodePlatform(launch.label) || isEasyCodePlatform(launch.platformLabel));
const ANTIGRAVITY_AUTH_ENV_KEYS = Object.freeze([
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_GENAI_USE_VERTEXAI',
  'GOOGLE_GENAI_USE_GCA',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_CLOUD_LOCATION',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AGY_LLM_GATEWAY_URL',
  'AGY_LLM_GATEWAY_API_KEY',
  'AGY_LLM_GATEWAY_WIRE_PROTOCOL',
  'AGY_LLM_GATEWAY_MODELS',
  'AGY_LLM_GATEWAY_TIER_PRO',
  'AGY_LLM_GATEWAY_TIER_FLASH',
  'AGY_LLM_GATEWAY_TIER_FLASH_LITE',
]);
const ANTIGRAVITY_STRIPPED_ENV_KEYS = Object.freeze([
  'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS',
  'LOVBROWSER_ANTIGRAVITY_CLI_MODEL',
  'ANTIGRAVITY_AGENT',
  'ANTIGRAVITY_CONVERSATION_ID',
  'ANTIGRAVITY_ROOT_CONVERSATION_ID',
  'ANTIGRAVITY_TRAJECTORY_ID',
  'ANTIGRAVITY_CSRF_TOKEN',
  'ANTIGRAVITY_LS_ADDRESS',
  'ANTIGRAVITY_LS_VERSION',
  'ANTIGRAVITY_SOURCE_METADATA',
]);

function readAntigravityAuthEnvFiles(home) {
  const resolvedHome = home ? path.resolve(String(home)) : '';
  if (!resolvedHome) return {};
  const candidates = [
    path.join(resolvedHome, '.gemini', 'antigravity-cli', '.env'),
    path.join(resolvedHome, '.gemini', '.env'),
  ];
  const out = {};
  for (const file of candidates) {
    try {
      const parsed = parseEnv(readFileSync(file, 'utf8'));
      for (const key of ANTIGRAVITY_AUTH_ENV_KEYS) {
        if (!out[key] && typeof parsed[key] === 'string' && parsed[key].trim()) {
          out[key] = parsed[key].trim();
        }
      }
    } catch { /* ignore missing or unreadable env file; never log secrets */ }
  }
  return out;
}

export function hydrateServiceAntigravityAuthEnv(targetEnv = process.env, { home = null } = {}) {
  if (!targetEnv || typeof targetEnv !== 'object') return targetEnv;
  const effectiveHome = home || targetEnv.HOME || homedir();
  const fromFiles = readAntigravityAuthEnvFiles(effectiveHome);
  for (const key of ANTIGRAVITY_AUTH_ENV_KEYS) {
    if ((!targetEnv[key] || !String(targetEnv[key]).trim()) && fromFiles[key]) {
      targetEnv[key] = fromFiles[key];
    }
  }
  return targetEnv;
}

export function prepareAntigravitySessionEnv(baseEnv, { home = null } = {}) {
  const env = { ...baseEnv };
  const effectiveHome = home || env.HOME || homedir();
  if (!env.HOME && effectiveHome) env.HOME = effectiveHome;
  for (const key of ANTIGRAVITY_STRIPPED_ENV_KEYS) delete env[key];
  return hydrateServiceAntigravityAuthEnv(env, { home: effectiveHome });
}
const authenticationFailure = message => /auth(?:entication|orization)?[ _:-]*(?:failed|failure|required|error)|unauthori[sz]ed|(?:invalid|expired|missing)[ _:-]*(?:credentials?|token|api.?key)|(?:credentials?|token).*(?:invalid|expir)|(?:log.?in|sign.?in)[ _:-]*(?:required|failed)|please (?:log.?in|sign.?in)|not (?:authenticated|logged in)|(?:登录|认证).*(?:失败|过期|失效)/i.test(message || '');

// ACP cancel/close 请求必须带超时：对端（实证为 agy acp，2026-12-06 两个会话永久卡在
// closing）可能永不应答，SDK 的 sendRequest 没有默认超时，裸 await 会把 close()/interrupt
// 永久挂起、子进程杀不掉。超时后返回告警字符串，由调用方决定记录还是忽略。
async function acpCloseRequest(connection, method, sessionId) {
  let timer;
  try {
    await Promise.race([
      connection.agent.request(method, { sessionId }),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timed out')), 1000); }),
    ]);
  } catch (error) { return `${method}: ${safeMessage(error)}`; }
  finally { clearTimeout(timer); }
}

async function terminateWorkerChild(child, processGroup) {
  if (!(child instanceof ChildProcess)) { try { child?.kill('SIGTERM'); } catch {} return; }
  const signal = value => {
    if (processGroup && child.pid) {
      try { process.kill(-child.pid, value); return; } catch {}
    }
    try { child.kill(value); } catch {}
  };
  if (process.platform === 'win32' && child.pid) {
    await new Promise(resolve => {
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      const timer = setTimeout(() => { killer.kill(); signal('SIGKILL'); resolve(); }, 300);
      const done = () => { clearTimeout(timer); signal('SIGKILL'); resolve(); };
      killer.once('error', done);
      killer.once('exit', done);
    });
  } else {
    signal('SIGTERM');
    await new Promise(resolve => setTimeout(resolve, 150));
    // The launcher can exit before its descendants; still terminate its owned group.
    signal('SIGKILL');
  }
  if (child.exitCode === null && child.signalCode === null) {
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); child.removeListener('exit', done); resolve(); };
      const timer = setTimeout(done, 1000);
      child.once('exit', done);
    });
  }
}

// 移动端会话视图模型（DAG 节点 sessions）：纯投影 helper，不启动/不写会话、不碰浏览器。
// 只暴露可安全渲染的字段；缺失值留空，绝不编造状态、模型、项目或转录。
export function mobileSessionKindOptions() {
  return SESSION_KINDS.map(id => ({ id, label: SESSION_KIND_LABELS[id] }));
}

const shortProjectLabel = value => {
  const text = String(value ?? '').trim().replace(/[/\\]+$/, '');
  if (!text) return '';
  return text.split(/[/\\]/).filter(Boolean).pop() || text;
};
const archivedTaskTitle = record => archivedTaskTitleText(record.taskTitle || record.title)
  || initialTaskTitle(record.messages?.find(message => message.role === 'user' && message.text)?.text || record.prompt);

function normalizeMissionSummaryInput(raw) {
  if (typeof raw === 'string') {
    const goal = redactTitle(raw).trim().slice(0, 500);
    return goal ? { goal, items: null } : null;
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const goal = typeof raw.goal === 'string' ? redactTitle(raw.goal).trim().slice(0, 500) : '';
    if (!goal) return null;
    return { goal, items: sanitizeMissionItems(raw.items) };
  }
  return null;
}

function reuseMissionItemIds(existingItems, nextItems) {
  const existing = Array.isArray(existingItems) ? existingItems : [];
  const usedIds = new Set();
  return (Array.isArray(nextItems) ? nextItems : []).map(item => {
    const match = existing.find(prev => prev?.id && !usedIds.has(prev.id) && String(prev.text || '').trim() === item.text);
    if (match) {
      usedIds.add(match.id);
      return { id: match.id, text: item.text, done: item.done === true };
    }
    return { text: item.text, done: item.done === true };
  });
}

export function mobileSessionSummaries(sessions = []) {
  return (Array.isArray(sessions) ? sessions : [])
    .filter(session => session && typeof session === 'object' && !Array.isArray(session)
      && typeof session.id === 'string' && session.id.length > 0)
    .map(session => {
      const kind = SESSION_KINDS.includes(session.kind) ? session.kind : 'scheduling';
      const project = String(session.project ?? '').trim();
      return {
        id: session.id,
        kind,
        kindLabel: SESSION_KIND_LABELS[kind],
        title: archivedTaskTitleText(session.taskTitle || session.title) || taskTitleSource(session.prompt).slice(0, 120) || '会话',
        project,
        projectLabel: shortProjectLabel(project),
        status: String(session.status ?? '').trim() || null,
        statusLabel: statusLabel(session.status),
        agent: String(session.agent ?? '').trim() || null,
        model: session.model ?? null,
        platform: String(session.platform ?? '').trim() || null,
        platformLabel: String(session.platformLabel ?? '').trim() || null,
        // 会话内决策卡：需要主人确认的越权请求（只放行展示字段）。
        pendingPermissions: (Array.isArray(session.pendingPermissions) ? session.pendingPermissions : [])
          .filter(item => item && typeof item.id === 'string' && item.id)
          .map(item => ({ id: item.id, reason: String(item.reason ?? ''), title: String(item.title ?? ''), command: String(item.command ?? ''), paths: Array.isArray(item.paths) ? item.paths.map(String) : [] })),
        continuedFrom: session.continuedFrom ?? null,
        // 事项 subject：移动端会话内决策卡按 lane 归属过滤的依据（fix4）；ACP 会话没有，为 null 不编造。
        hubSubject: String(session.hubSubject ?? '').trim() || null,
        createdAt: String(session.createdAt ?? '').trim() || null,
        updatedAt: String(session.updatedAt ?? '').trim() || null,
        queue: (Array.isArray(session.queue) ? session.queue : (Array.isArray(session.queued) ? session.queued : []))
          .filter(item => item && typeof item.id === 'string' && item.id)
          .map(item => ({ id: item.id, text: String(item.text ?? ''), at: String(item.at ?? '') })),
        queuedCount: Number.isInteger(session.queuedCount) ? session.queuedCount : 0,
        busy: session.busy === true,
        mission: projectMobileMission(session.mission),
        ...(session.missionSummary && typeof session.missionSummary === 'object' ? { missionSummary: { ...session.missionSummary } } : {}),
        // #1501：主线卡可核验对账状态（最后核验时间 + 每 PR 核验结果），未对账过则不出现该字段。
        ...(session.missionReconciliation && typeof session.missionReconciliation === 'object' ? { missionReconciliation: structuredClone(session.missionReconciliation) } : {}),
        ...(session.contextUsage && typeof session.contextUsage === 'object' ? { contextUsage: structuredClone(session.contextUsage) } : {}),
      };
    });
}

// 设计会话专用引导提示词：收敛 PRD/Spec/DAG，不复用调度会话的派发 worker 文案。
export function buildDesignPrompt({ project, ponytail = true } = {}) {
  return [
    `你是 ${project} 上的设计会话，负责把产品需求收敛为可评审的 PRD、Spec 与可并行执行的 DAG。`,
    '【协作方式】两阶段：规划阶段原生 Plan Mode + 只读沙箱，只读取代码与文档、提问和出方案；主人确认计划后控制台放行（退出 Plan Mode + 工作区可写）。',
    '【产出约定】需求闭合后以约定 JSON 块输出 product-spec（背景、成功标准、非目标、验收命令），控制台据此计算 specDigest；主人确认后再拆解 DAG 与执行范围；放行后立即按 AGENTS.md §10 落盘（PRD/spec/issues 文档 + docs/dag-plans/<plan>.json）并登记 GitHub Epic/issues，两项完成才算交付。',
    '【系统优化编排】遇到系统优化、提速、降本或瘦身需求，在回复中输出一个 ```opt-chain JSON 围栏块 {"goal":"目标","metric":"极值标尺","guardrails":["不可削减的约束"],"focus":["关注路径"]} 后结束当轮。控制台按本机可用平台自动只读探索、独立挑刺与工程复核，最多两轮对质，结论会回到本会话；收到结论后继续原设计主线。简单明确的小修不触发。不得自行派发、虚构跨平台验证或把核验当成执行授权；相同目标不重复输出触发块。',
    PRD_GUIDE_PROMPT,
    ...(ponytail ? [PONYTAIL_DESIGN_PROMPT] : []),
    CONTEXT_ECONOMY_PROMPT,
    '【产品决策卡】需要主人做产品取舍时不要用一段文字提问：在回复里输出 ```json 代码块 {"decisions":[{"id","question","impact","options":[{"label","benefit","cost"}],"recommendation","recommendationReason"}]}，控制台据此在会话内出决策卡（网页与 App 一致）。question 是一句完整的决策问题，impact 写不决定的后果；至少两个选项，每个写收益与代价（含金钱、时间或风险）；recommendation 必须是某个选项的 label，并写推荐理由；全部用产品语言。不合格的卡会被退回让你重写、不展示给主人。主人点卡或在会话里口头选定后，你会收到【决策卡已选定】或【决策已记录】，把该条 decision 的 chosen 写为所选，之后不得再改；还有未决的决策卡期间不替主人选、不进入拆解。',
    ARTIFACT_OUTPUT_PROMPT,
    '【设计稿门禁·落盘契约】计划含任何界面改动（新增/改动页面、布局、交互、视觉状态，或节点写范围命中 public/、mobile/app/www/、harmony/**/*.ets、harmony/**/rawfile/**、desktop/src/*.html|*.mjs、html/css/jsx/tsx/vue/svelte 及 App 入口、components/pages/views/layouts/hooks/contexts/client/frontend/web 目录的 js/ts）时，docs/dag-plans/<plan>.json 必须带 design 块：design.manifestPath 指向设计清单（design-manifest.json，新计划统一 schema: 2，含 surfaces/verifier/产物 hash），design.approvalPath 指向一次批准记录；每个 UI 节点另需 contract.design（surfaceIds 等归属）。纯后端/纯逻辑计划不写 design 块。设计稿对照规则：① 适用范围：每个 surface 必须声明 change（"modify" 改现有界面 / "new" 全新界面），只要是改现有界面就必须做改动前/改动后对照，全新界面只出改动后；② 改动前：用现有生产页面的真实截图（与目标设备尺寸一致），不用手画近似图；③ 改动后：在同一生产页面上叠加改动并用醒目虚线框标出改动处，未框部分必须与改动前一致；④ 两张清单：每个界面写编号「改动点」（从哪改到哪，移除/合并写明去向和原因）与「完整保留」（列出不动的元素）；⑤ 交付形态：单文件内嵌截图 HTML（放进会话产物，带目录、可切换「并排 / 只看改动前 / 只看改动后」、点击放大）并在 manifest.surfaces[].comparisonPath 指向该 HTML 且纳入 artifacts hash；同时导出一份 PDF（≤5MiB）供控制台确认卡与评审快照使用（控制台 HTML 预览有 500KB 上限且不放行内嵌图片，确认材料以 PDF 为准）。服务端在发布、「读取计划与预检」与「新建 DAG」三处共用同一校验强制门禁：UI 计划缺 design 块按 DESIGN_BASELINE_MISSING 拒绝且不创建 run，UI 节点漏 contract.design 按 DESIGN_CONTRACT_MISSING 拒绝，modify 缺对照按 DESIGN_COMPARISON_MISSING 拒绝，change 非法按 INVALID_DESIGN_MANIFEST 拒绝——落盘前先自查，不要让主人等到预检才被发现。',
    '【边界】本会话只做规划与设计：不执行实现、不触碰部署、不修改真实调度规则；实现由后续事件链按授权快照派发。',
  ].join('\n');
}

// 产物输出纪律（2026-12-04 主人定）：主人只能在会话产物页看到文件，worktree 或会话外的路径等于不存在。
// 发现规则的数字与扩展名取自 artifacts.mjs 的常量，产物页改了规则这里自动跟着变。
const listExt = (set) => [...set].join(' ');
export const ARTIFACT_OUTPUT_PROMPT = [
  '【产物输出纪律】',
  '- 主人在本控制台的会话「产物」页看你的交付。凡是需要主人确认的内容，以及需要主人审阅、打开看、下载安装的东西（设计稿、方案、PRD/Spec、预览页、报告、APK、安装包），都必须出现在产物页；没出现在产物页，等于没有交付。',
  `- 产物页的发现规则：只认本会话开始后新建或修改的文件（按轮次归属过滤，先显式交付优先排序、最后截断 ${MAX_FILES} 个）；只扫工作目录下 ${MAX_DEPTH} 层（根目录、docs/、docs/子目录/ 依次是第 1、2、3 层，再往下的文件看不到）；跳过以 . 开头的目录和文件，以及 ${[...EXCLUDED_DIRS].filter((n) => !n.startsWith('.')).join('、')}、.worktrees。`,
  `- 产物页支持全部文件类型列出并下载（下载不限文件大小）：含 ${listExt(ARTIFACT_EXTENSIONS)}（富文本/HTML 预览上限 ${MAX_BYTES / 1024}KB）、${listExt(DOWNLOAD_EXTENSIONS)} 及 .txt 等其他或无扩展名可下载文件；其中 png/jpg/jpeg/gif/webp 图片在手机端可以直接查看，其余二进制类型只能下载、不预览。`,
  '- 必须落在本会话工作目录（主 checkout）内。在 .worktrees/ 里或工作目录之外产出的文件，主人看不到；要拷回主 checkout（设计稿、方案放 docs/，安装包放 apk/，不要埋在三层以下），并在回复里给出相对路径。',
  '- 交付前自查：你在回复里给出的每个路径，是否在主 checkout 内、深度是否不超过限制、不在被跳过的目录里、是本会话写的或改过的。有任何一项不满足，先改好再请主人确认；确认类材料只在文件已落到产物页后才请主人确认。',
  '- 可下载的安装包附同名 .sha256，并在回复里写明校验值。',
].join('\n');

// 普通会话分支纪律：作为首轮的独立提示块送达，用户输入保持逐字；机械约束在权限层（session-permission.mjs）。
export const BRANCH_DISCIPLINE_PROMPT = [
  '【分支纪律】',
  '- 不直推 main/master 等受保护分支；任何改动先建分支：热修复走 fix/<topic> 分支，或在独立 worktree（git worktree add .worktrees/<名> -b fix/<topic>）里做。',
  '- 单个 issue 的闭环：读 issue → 建分支 → 改代码 → 跑测试 → 提交 → git push -u origin <分支> → gh pr create 开 PR；开 PR 后不要自己派发审阅或等待结果，控制台会派发，结论出来后会回到本会话 → 独立审阅 P0–P2 清零且验证绿即视为已获合并授权（2026-11-30 主人定），直接用 scripts/review-claim.mjs merge 合并，不再向主人请示；禁止用 git push 直推 main 的方式合并。',
  '- 禁止 force push、禁止删除远端分支；文件编辑与命令工作目录限本项目工作区。以上由控制台权限层强制，违反的请求会被拒绝并记入审计。',
  '【PRD 引导触发】当对话收敛到「要做新功能/改造」时，先按 PRD 五话题（问题、目标、成功标准、非目标、用户场景）与主人确认需求，再动手；涉及界面改动时，必须先出设计稿并经主人确认——服务端会拒绝缺 design 块的 UI 计划（DESIGN_BASELINE_MISSING），未经确认的设计稿不要进入实现。',
  '【是否建议改开设计会话（S1 标准）】按 steps、domains、uncertainty、failure_cost、toolchain 五维各打 0–5 分求和。只有三条都满足才建议主人改开设计会话：总分 >15；能拆出 3 个以上可同时开工的节点；预计跨会话、跨天或需中断续跑。其余情况一律在本会话做完；拿不准就不升级；主人明确说「走复杂流程」时直接建议升级。收到「整体改造/迁移/重构/重启一套系统」类复杂需求时，首轮回复就必须先给 S1 评分行（可与隐藏区提问、需求确认同轮并存），不得推迟到需求确认之后。',
  '- 建议升级时在回复里单独输出一行：S1：<总分>→建议设计会话（理由），控制台据此出「建议改开设计会话」卡，由主人选择，你不要自己切换。日常请求不输出评分行。',
].join('\n');

// 无人值守多轮 worker 会话续跑前的原生 /compact 软阈值：避免单会话上下文滚到 300k–575k（只在续跑前触发，不在末轮收尾浪费）。
export const WORKER_AUTO_COMPACT_TOKENS = 150_000;
export function shouldAutoCompactWorker(record, { thresholdTokens = WORKER_AUTO_COMPACT_TOKENS } = {}) {
  if (!record || record.workerSession !== true || record.workerReceiptRepair || record.hub) return false;
  const usage = record.contextUsage;
  if (!usage || usage.compactMode !== 'native') return false;
  const used = Number(usage.usedTokens);
  if (!Number.isFinite(used)) return false;
  // 基线只认「压缩后的真实用量」：用量回落（/compact 生效）时把上次峰值基线换成当前用量，
  // 否则第二次涨回 150k 软阈值仍会被旧峰值 +20k 挡住（阈值漂移）。
  const previous = Number(record.lastAutoCompactUsedTokens);
  if (Number.isFinite(previous) && previous > 0 && used < previous) record.lastAutoCompactUsedTokens = used;
  if (used < thresholdTokens) return false;
  const baseline = Number(record.lastAutoCompactUsedTokens);
  // 已压过且用量未涨超基线 +20k 时不重触发，防「压了没降」死循环。
  if (Number.isFinite(baseline) && baseline > 0 && used <= baseline + 20_000) return false;
  return true;
}

// 普通会话回复里的 S1 建议行：「S1：17→建议设计会话（理由）」。只认建议升级的固定格式，其余评分行不出卡。
const UPGRADE_LINE = /S1\s*[:：]\s*(\d{1,2})\s*(?:→|->)\s*建议(?:改开)?设计会话\s*(?:[（(]([^）)\n]*)[）)])?/;
export function parseUpgradeSuggestion(text) {
  const match = String(text ?? '').match(UPGRADE_LINE);
  if (!match) return null;
  return { score: Number(match[1]), reason: String(match[2] ?? '').trim() };
}

// 升级为设计会话时带过去的原会话摘要：首轮说明 + 最近若干条转录。
const UPGRADE_CONTEXT_TURNS = 12;
function upgradeContext(record) {
  const turns = (record.messages || []).filter(message => message.role === 'user' || message.role === 'agent').slice(-UPGRADE_CONTEXT_TURNS);
  const transcript = turns.map(message => `【${message.role === 'user' ? '主人' : '普通会话'}】${message.text}`).join('\n');
  return [
    `【由普通会话升级】主人在普通会话（${record.id.slice(0, 8)}）里选择改开设计会话。下面是原会话的摘要，请先简要复述需求，再按设计会话协议从 PRD 开始推进。`,
    record.upgrade?.reason ? `【升级理由】S1：${record.upgrade.score} → ${record.upgrade.reason}` : record.upgrade ? `【升级理由】S1：${record.upgrade.score}` : '',
    transcript ? `【原会话最近转录】\n${transcript}` : '',
  ].filter(Boolean).join('\n\n');
}

// 乔哈里内生（2026-12-02 主人定）：人类交互会话启动即带乔哈里技能；派发 worker 会话不注入。
// 只注入提示词，不改对齐门语义、不新增硬门禁；技能文件缺失时按此内联契约执行。
export const JOHARI_SKILL_NAME = 'aligning-with-johari-windows';
export function buildJohariStartupPrompt() {
  return [
    '【乔哈里协作·启动即生效】',
    `- 本会话是人类交互会话，全程应用乔哈里技能 ${JOHARI_SKILL_NAME}（对齐门 + 开放区检索 + 沉淀检查），不是可选建议；技能未挂载时按本段内联契约执行。`,
    '- 分级：light（一步、低风险、自足）直接作答；standard（缺用户标准、改代码/配置、诊断、设计、审阅）与 deep（高风险、不可逆/对外动作、分歧、反复失败）先只读定位，再在实质工作前输出唯一一行：[对齐门] 模式：<light|standard|deep>｜持久开放区：<命中且有效|无相关知识|过期或冲突|未检索（开放区足够）>｜当前开放区：<足够|部分足够|不足>｜隐藏区：<无触发|触发，等待补充|默认继续（可撤回）>｜盲区：<无触发|触发，结论前确认>。',
    '- 隐藏区触发时只问一个高信息量问题并等待；盲区仅在会改变安全、授权、不可逆、业务含义或结论时才暂停；可撤回默认继续仅限不需要授权、无对外影响、改错也便宜的场景。',
    '- 每轮最后一行追加标记：<!-- johari:v1 mode=<light|standard|deep> phase=<waiting|complete|blocked> gate=<not-required|passed|paused> kb=<not-required|checked|skipped> admission=<not-due|none|pending|resolved> candidates=<0-5> -->',
    '- 终局按沉淀规则给出 [沉淀检查]（candidates=0）或 [沉淀候选] 并询问是否写入统一知识库；等待时以 phase=waiting 收尾。',
    '- 派发出去的子会话/worker 不适用本技能：由本会话先与主人对齐，再把对齐后的目标、验收标准与边界写进派发说明。',
    '- 对齐门只负责发现与确认，不新增任何硬门禁；授权、安全、证据与落盘纪律照常生效。',
  ].join('\n');
}

// 注入矩阵：三类人类交互会话注入；workerLaunch（派发 worker）与 workerReceiptRepair（回执修复）一律不注入。
export function shouldInjectJohari({ kind, workerLaunch = null, workerReceiptRepair = false } = {}) {
  if (workerLaunch || workerReceiptRepair) return false;
  return SESSION_KINDS.includes(kind);
}

// Ponytail 最小必要注入矩阵：普通人类会话注 dev，设计会话注 design；
// 调度会话、console-acp 派发 worker（避免与 DAG 控制器双注）与回执修复会话零注入。
export function shouldInjectPonytail({ kind, workerLaunch = null, workerReceiptRepair = false } = {}) {
  if (workerLaunch || workerReceiptRepair) return null;
  if (kind === 'normal') return 'dev';
  if (kind === 'design') return 'design';
  return null;
}

export function buildHubMcpServer(root = process.env.AGENT_AUTOLOOP_HOME || '', sessionId = null) {
  return {
    name: 'autoloop-hub',
    command: process.execPath,
    args: [HUB_TOOLS_PATH],
    env: [{ name: 'AGENT_AUTOLOOP_HOME', value: root },
      ...(isArchiveId(sessionId) ? [{ name: 'AGENT_AUTOLOOP_SCHEDULING_SESSION', value: `scheduling:${sessionId}` }] : [])],
  };
}


// 调度会话指引用户在控制台操作时用的入口文字：只写界面上真实存在、任何状态下都能到达的路径。
// CONSOLE_DAG_ENTRY_LABELS 由契约测试逐个对照 public/ 里的真实按钮文字，界面改名时测试会红。
export const CONSOLE_DAG_ENTRY_LABELS = Object.freeze(['总览', '项目任务进度', '新建 DAG（执行授权）', '读取计划与预检', '确认并进入事件链']);
// 手工入口仅兜底：默认创建方式是调度会话里的 dag.create（见【调度动作】）。
export const CONSOLE_DAG_ENTRY_TEXT = '需要用户在控制台手工创建 DAG（执行授权，仅兜底）时，只按这条路径指引：「总览」→「项目任务进度」面板右上角「新建 DAG（执行授权）」→ 选项目、填计划编号 →「读取计划与预检」→ 勾选确认框 →「确认并进入事件链」。不要编造其他界面路径；不确定某个按钮在哪时如实说不确定，不要猜。';

export function buildSchedulingPrompt({ project, writableDir, hub = false } = {}) {
  return [
    hub ? `你是 Multiagent Autoloop 的调度会话，负责项目 ${project} 的调度诊断与协调。实际工作目录由 Hub 规则指定，操作项目时须核对并明确指定该项目路径。` : `你是 Multiagent Autoloop 的调度会话，负责项目 ${project} 的调度诊断与协调。你的会话工作目录就是该项目仓库。`,
    hub ? '【权限】执行权限由 Hub 规则的执行者及宿主决定；授权与行为护栏仍须遵守。' : writableDir ? `【可写范围】事件链扫描等调度脚本请用文件编辑写入 ${writableDir}（仅该目录内编辑自动批准；shell 执行、目录外写入、网络请求一律拒绝）。` : '【可写范围】本会话只读，无写权限。',
    `【行为护栏——开局即生效，任何情况下不得违反】`,
    `1. 重试纪律：同一任务的执行尝试（含首次执行与换打法后的再执行）累计满 3 次仍失败，必须换打法（改派 Agent、换模型、拆小任务或改无模型脚本），禁止同一原因无限重试；每次再执行前先定位失败原因并写明失败原因与已尝试路径。`,
    `   所有替代方式穷尽仍失败的任务，挂起并在会话中升级给用户（这是工程问题唯一允许升级的出口）。`,
    `2. 升级最小门禁：只有两类问题才向用户提问——(a) 只有用户掌握的环境、key、凭据、授权；(b) 产品功能、个人隐私、财务、对他人会造成误会影响的产品决策。纯工程问题（实现选型与方案对比、worktree 绑定与新开、模型无额度需更换、环境变量补齐、脚本与状态修复、依赖与本地配置）由调度体系自行消化：你决定方案并组织派发（见第 6 条）且由你担责，不得升级给用户，禁止把工程方案包装成选项卡片，禁止对同一工程问题反复生成卡片催人。`,
    `3. 向用户列待决问题时必须遵守卡片陈述规则：产品语言背景、每个选项注明收益和代价。`,
    `4. 派发 worker 必须在项目仓库内先开独立 worktree 与分支（git worktree add .worktrees/<任务名> -b feat/<topic>，任务名 kebab-case ASCII），禁止在共享 checkout 直接开发。`,
    `5. 事件 subject 使用无空格的稳定 ASCII 标识；自然语言说明放 summary/detail。`,
    `6. 实现边界：琐碎自愈（本地调度脚本、配置、状态、规则的小修，见任务 2）由本会话直接做，不必派发；项目代码的实现一律通过独立 worker 会话执行（每个 worker 独立 worktree/分支/交付边界，模型选择见 docs/scheduling-contract.md 的模型派发规则）。禁止本会话亲自写项目代码，也禁止在本会话内派生子智能体/子会话代劳——那等同于本会话直接实施，同样违反本护栏。判别标准：worker 指按第 4 条开独立 worktree、有独立交付边界的正式派发；除此之外的一切子会话均属代劳。收到实现类需求时的标准动作：拆解任务 → 选择模型 → 按第 4 条开 worktree → 派发 worker → 审阅交付并合并结果。`,
    `7. 沉淀纪律：主人拍板的事项（决策、否决、范围确认）当轮在项目台账 docs/fix-ledger.jsonl 追加 type=decision 条目（写明决策出处 decisionRef，必要时更新既有条目），沉淀完成才算该轮闭环；跨项目可复用的协作教训走统一知识库 admission（knowledge-admission 流程）；worker 只消费沉淀结果、不写台账，其修复交付由审阅/调度方在合并时登记 fix 条目。这是提示词纪律，不改变乔哈里对齐门语义、不新增硬门禁；口径见 docs/scheduling-contract.md §16。`,
    `8. 零轮询闹钟：推进/卡住/202建链失败/审阅/退回卡均由控制台 0 Token 巡检事件驱动唤醒，严禁在回执自设 timers/later。`,
    CONTEXT_ECONOMY_PROMPT,
    ARTIFACT_OUTPUT_PROMPT,
    `【控制台入口】${CONSOLE_DAG_ENTRY_TEXT}`,
    `【工具】autoloop-hub MCP 工具：list_rules（规则与暂停状态）、list_runs（最近轮次与失败原因）、list_cards（待处理卡片）、resume_rule / pause_rule / run_rule（受控写：自愈恢复与重触发；run_rule 同规则 10 分钟冷却）；read_console_doc（按白名单路径读取控制台文档全文）。`,
    `【取消 DAG】使用 autoloop-hub.dag_cancel({runId, reason?}) 取消本会话负责的 root DAG run，无需逐次询问主人。身份由宿主绑定并沿同项目续跑链核验；不得自行传 sessionId/project/url，也不得绕过归属校验。工具不可见或取消结果未确认时如实报告，不假称成功。`,
    `【调度动作】回执事件可写 sched.command：dag.revive（复活阻塞节点）、dag.create（创建 DAG 执行授权）、run_rule / pause_rule。绑定项目输入已确认计划（status=confirmed）有效口令时，服务端入队前已自动预检并幂等建链（或回 202 后台创建），同范围严禁再发 ask 授权卡或重复 dag.create（零重复授权卡）。非口令、未确认计划或范围变更时用 dag.create（手工入口兜底），须先读计划 → 用人话出示范围（节点、授权动作、收益/代价） → 用户明确同意 → 提交 {action:'dag.create', project, planId, planDigest, remoteUrl, confirmedActionIds}（planDigest 与 confirmedActionIds 取自 GET /api/dag-plan；高风险动作不得代选，未出示范围不提交）。`,
    `【长等待先报状态】任何预计超过 1 分钟的等待（dag.create 设计预检常要几十分钟、CI、部署、轮询某状态）：先用一句话告诉主人在等什么、预计多久、如何查看进度，然后结束本轮，不要在本轮里 sleep 轮询干等——主人看不到命令，只看得到你写的话，长时间无文字会被当成卡死而关会话重开。dag.create 返回 202（creating:true）表示控制台已在后台创建，进度在 GET /api/dag-runs 的 creations[]；不要重复提交。`,
    `【控制台文档索引】需要调度契约/架构细节时用 read_console_doc 按需读取（提示词不内联全文，以工具读到的磁盘内容为准）：`,
    `- docs/install/portable-agent-contract.md —— 随发行包提供的完整公开协作契约，派发前必读；分页时用 nextOffset 继续读取，直到 nextOffset 为 null`,
    `- README.md —— 控制台概述`,
    ...['AGENTS.md', 'docs/scheduling-contract.md', 'docs/architecture.md'].filter(file => existsSync(path.join(REPOSITORY_ROOT, file))).map(file => `- ${file} —— 开发 checkout 的补充契约，按需读取`),
    ...buildOpenItemsTasks({ project }),
  ].join('\n');
}

export class SchedulingSessionError extends Error {
  constructor(message, { status = 400, conflict = null } = {}) {
    super(message);
    this.name = 'SchedulingSessionError';
    this.status = status;
    // 同项目同类型已有会话：带上已有会话的标识，界面据此给出「继续旧会话 / 关闭旧会话并新建」。
    this.conflict = conflict;
  }
}

const safeMessage = error => String(error?.message || error || '未知错误').replace(/[\r\n]+/g, ' ');
const isCodeBuddyLaunch = (use, launch) => use === 'acp'
  && (/^codebuddy(?:\.exe)?$/i.test(path.basename(launch?.command?.[0] || '')) || /workbuddy|codebuddy/i.test(`${launch?.platform || ''} ${launch?.label || ''}`));

function formatSessionOpenError(error, { use = 'codex', launch = null } = {}) {
  // 上游 JSON-RPC 错误可能只给通用 "Internal error"，细节在 error.data.details（如 "no rollout found"）：
  // 先脱敏再压成单行透出，既不泄露凭据，也让下游不可续接判定（resumeInvalidated 正则）能命中真实原因。
  const baseMessage = safeMessage(error);
  const rawDetail = typeof error?.data?.details === 'string' ? error.data.details.trim() : '';
  const detail = rawDetail ? redactTitle(rawDetail).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
  const base = detail && !baseMessage.includes(detail) ? `${baseMessage}（${detail}）` : baseMessage;
  const isAuth = error?.data?.category === 'auth' || authenticationFailure(base);
  if (!isAuth) return base;
  if (isCodeBuddyLaunch(use, launch)) return `${base}（WorkBuddy/CodeBuddy 尚未登录或凭据文件无法读取：请先在不受沙盒限制的系统原生终端运行 codebuddy 并执行 /login 完成扫码登录；若已登录仍报此错，请勿在 WorkBuddy 沙盒或受限权限壳内启动控制台）`;
  if (isEasyCodeLaunch(launch)) return `${base}（Easy Code 尚未登录：请在系统原生终端运行 easycode --login-browser 完成浏览器登录，或运行 easycode --login <API Key>；不要把密钥发到会话里）`;
  return `${base}（平台尚未登录或凭据不可达：请先在系统原生终端完成该 CLI 登录或检查凭据配置后重试）`;
}
// 对账写入的轮次级提示：下一次对账拿到新状态时清掉，不跨轮残留。
const HUB_TRANSIENT_ERRORS = ['Hub 状态待复核', '本轮没有派发', '本轮已停止'];
const HUB_RECONCILE_READ_FAILED = Symbol('hubReconcileReadFailed');
const statusLabel = status => ({ initializing: '初始化中', running: '运行中', idle: '待命', error: '异常', unknown: '待复核', closing: '关闭中', closed: '已关闭' })[status] || status;

// #96：只有带正整数 lastEventId 的 console-sessions/<id>.hub.json 旁车才算 Hub 形态。
// 旧 ACP 存档天然没有旁车；被 #94 误写出的 lastEventId:null 旁车同样不算合法形态。
// 不按 createdAt 猜时间界——有无合法旁车即可区分。
const hasHubShape = hub => Number.isSafeInteger(hub?.lastEventId) && hub.lastEventId > 0;
// #102：终态标记只落在既有 .hub.json 旁车；closed:true 一经落盘即不可回退。
const isHubTerminal = record => record.status === 'closing' || record.status === 'closed';
const sameProject = (left, right) => {
  try { return realpathSync.native(left) === realpathSync.native(right); } catch { return false; }
};

function passphraseContextNote(outcome) {
  if (!outcome) return '';
  if (!outcome.ok) {
    return `\n\n【控制台口令预检未自动建链（${outcome.code || 'PRECHECK_REJECTED'}）】服务端口令预检已拒绝免卡自动建链：${outcome.reason || '未通过预检'}。本轮未创建任何 DAG run：若属规则/配置等工程预检缺口，请先在调度侧定位并自愈修复；若属未确认计划、错项目、planDigest 变更或高风险动作，请按既有授权门禁向用户如实说明或走独立授权，严禁绕过门禁强行建链。`;
  }
  if (outcome.creating) {
    return `\n\n【控制台口令预检已受理后台建链（HTTP 202）】服务端已完成口令与项目绑定预检并在后台创建唯一根 run（planId=${outcome.planId}，planDigest=${outcome.planDigest}，当前进度：${outcome.creation?.text || '处理中'}）。同范围零重复授权卡：严禁再次向用户索要执行授权卡（ask）或重复提交 dag.create；直接向用户汇报后台进度并结束本轮。`;
  }
  return `\n\n【控制台口令预检已自动建链】服务端已完成口令与项目绑定预检并${outcome.reused ? '幂等复用' : '创建'}唯一根 run ${outcome.runId}（planId=${outcome.planId}，planDigest=${outcome.planDigest}）。同范围零重复授权卡：严禁再次向用户索要执行授权卡（ask）或重复提交 dag.create；直接核对节点派发进展并汇报。`;
}

/** 纯对象判定（ACP 通知载荷可能缺字段或为数组，先挡住再取键）。 */
function isPlainObjectValue(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 会话宿主归一（Spec §2.3 compactMode 分流与 billion-context 接线归属依据）：
 * codex / claude / antigravity 支持原生 /compact；WorkBuddy 归一为宿主 'workbuddy'——
 * 覆盖分档/绕行的 ACP 平台 id（workbuddy、workbuddy-tier-light/standard/heavy、codebuddy）
 * 与展示标签（"WorkBuddy AI"、"WorkBuddy AI·standard"、"WorkBuddy AI（备用平台·主平台限额绕行中）"），
 * 仅表示接线识别；'workbuddy' 不在 NATIVE_COMPACT_HOSTS，永不声称支持原生 /compact
 * （未接线 unsupported、接线 plugin-fold）。其余宿主一律返回 ''（诚实「不支持」，绝不猜宿主能力）。
 * 导出仅供回归测试直连断言（P1：分档标签曾静默跳过接线与陈旧 /bili/ 清理）。
 *
 * @param {object} shape - { use, antigravity, platformLabel }
 * @returns {string}
 */
export function sessionCompactHost({ use = '', antigravity = false, platformLabel = '' } = {}) {
  if (antigravity === true) return 'antigravity';
  const normalized = String(use || '').toLowerCase().trim();
  if (normalized === 'codex' || normalized === 'claude') return normalized;
  if (normalized !== 'acp') return normalized;
  const label = String(platformLabel || '').toLowerCase().trim();
  // WorkBuddy 的 ACP 平台 id 有 workbuddy / workbuddy-tier-<档> / codebuddy，record.platformLabel 还会是 "WorkBuddy AI·standard" 或带"（备用平台…）"后缀；
  // 这些统一映射到 workbuddy 宿主（billion-context 接线只认这一个 host）。
  if (/^(?:workbuddy|codebuddy)(?:-tier-(?:light|standard|heavy))?$/.test(label) || label.startsWith('workbuddy ai')) return 'workbuddy';
  return NATIVE_COMPACT_HOSTS.includes(label) ? label : '';
}

/** billion-context 接线归属：主人手动会话走 userSession，调度/后台走 backgroundTask（Spec §2.1 开关分流）。 */
/**
 * Claude 会话 session/new 的 _meta：~/.claude/settings.json 的 env 优先级高于进程 env，
 * 所以 billion-context wiring 的代理地址要放进 --settings 层（高于 user settings），否则仍直连旧中转。
 */
/** 只读 ~/.claude/settings.json 的 env（不存在/损坏就当没有）；给 Claude 接线取用户实际中转地址。 */
export function readClaudeSettingsEnv(userHome = null) {
  try {
    const file = path.join(userHome || process.env.HOME || homedir(), '.claude', 'settings.json');
    const env = JSON.parse(readFileSync(file, 'utf8'))?.env;
    return env && typeof env === 'object' && !Array.isArray(env) ? env : {};
  } catch { return {}; }
}

export function buildClaudeNativeMeta({ use = '', nativeGuard = null, wired = false, baseUrl = '' } = {}) {
  if (use !== 'claude') return {};
  const claudeSettings = {
    ...(nativeGuard ? { disableAllHooks: false, hooks: nativeGuard.hooks } : {}),
    ...(wired && typeof baseUrl === 'string' && baseUrl.trim() ? { env: { ANTHROPIC_BASE_URL: baseUrl.trim() } } : {}),
  };
  return {
    _meta: { claudeCode: {
      emitRawSDKMessages: [{ type: 'assistant' }],
      ...(Object.keys(claudeSettings).length ? { options: { settings: claudeSettings } } : {}),
    } },
  };
}

function billionContextSessionKind(record, backgroundWorker = false) {
  if (backgroundWorker === true || record?.backgroundTask === true || record?.kind === 'backgroundTask') return 'backgroundTask';
  return (record.kind || 'scheduling') === 'scheduling' ? 'backgroundTask' : 'userSession';
}

function toPublicSession(record) {
  const view = {
    id: record.id,
    kind: record.kind || 'scheduling',
    ...(record.passphraseDag ? { passphraseDag: record.passphraseDag } : {}),
    sessionId: record.sessionId,
    agent: record.agent,
    model: record.model || null,
    reportedModel: record.reportedModel || null,
    tier: record.tier || null,
    platform: record.platform || null,
    platformLabel: record.platformLabel || null,
    cwd: record.cwd,
    status: record.status,
    statusText: statusLabel(record.status),
    project: record.project,
    title: archivedTaskTitle(record),
    taskTitleLocked: Boolean(record.taskTitleLocked),
    writableDir: record.writableDir,
    continuedFrom: record.continuedFrom || null,
    planApproved: record.planApproved === true,
    quotaNotice: record.quotaNotice === true,
    quotaNoticeAt: record.quotaNotice === true ? (record.messages?.at(-1)?.at || null) : null,
    switching: Boolean(record.switchingPromise),
    prompt: record.prompt,
    stopReason: record.stopReason,
    mission: record.mission ? structuredClone(record.mission) : null,
    ...(record.missionSummary ? { missionSummary: { ...record.missionSummary } } : {}),
    ...(record.missionReconciliation ? { missionReconciliation: structuredClone(record.missionReconciliation) } : {}),
    ...(record.billingUsage ? { billingUsage: structuredClone(record.billingUsage) } : {}),
    // #1586 用量可观测：本轮脱敏计数（含失败/取消/缺 5m/1h 细分轮次），无观测记录时不给键。
    ...(record.observedUsage ? { observedUsage: structuredClone(record.observedUsage) } : {}),
    // 上下文环形指示器（Spec §2.3）：普通/设计会话只读采集，调度会话恒 { applicable: false }。
    // 无采集记录（存档回放等）时按宿主能力与接线现状诚实回传，绝不编造窗口长度。
    contextUsage: isPlainObjectValue(record.contextUsage)
      ? structuredClone(record.contextUsage)
      : normalizeContextUsage({
        sessionId: record.id,
        sessionKind: record.kind || 'scheduling',
        model: record.reportedModel || record.model || null,
        host: sessionCompactHost(record),
        pluginWired: record.billionContextWiring?.wired === true,
      }),
    ...(record.billionContextWiring ? { billionContextWiring: { ...record.billionContextWiring } } : {}),
    error: record.error,
    messages: record.messages.map(message => ({ ...message })),
    liveText: record.liveText,
    busy: record.status === 'running',
    // 「Agent 正在响应」指示：本轮开始时间（界面算已运行时长）与最近一次活动。只在本轮进行中给出，结束即清空。
    turnStartedAt: ['running', 'unknown'].includes(record.status) ? record.turnStartedAt || null : record.status === 'initializing' ? record.createdAt : null,
    activity: record.status === 'running' ? record.activity || '' : '',
    hasPendingPermissions: Boolean(record.pendingPermissions?.size),
    pendingPermissions: [...(record.pendingPermissions?.values() || [])].map(item => ({ id: item.id, toolKind: item.toolKind, title: item.title, command: item.command, paths: item.paths, reason: item.reason, canAlways: Boolean(item.allowAlwaysOptionId), at: item.at })),
    // 设计会话产品决策卡（设计稿 ⑨）：合格卡（待决/已选定）与退回记录（只有编号与原因，不展示卡片内容）。
    ...(() => { const view = publicDecisions(record.decisions); return { decisions: view.decisions, decisionRejects: view.rejected }; })(),
    dualTrackChallenge: record.lastDualTrackChallenge ? structuredClone(record.lastDualTrackChallenge) : null,
    ...((record.kind || 'scheduling') === 'design' && record.specDigest ? { specDigest: record.specDigest } : {}),
    ...((record.kind || 'scheduling') === 'design' && Array.isArray(record.artifacts)
      ? { artifacts: structuredClone(record.artifacts) }
      : {}),
    // 「建议改开设计会话」卡（设计稿 ②）：只属于普通会话；null = 没有建议。
    upgrade: record.upgrade ? { score: record.upgrade.score, reason: record.upgrade.reason, status: record.upgrade.status, suggestedAt: record.upgrade.suggestedAt || null,
      chosenAt: record.upgrade.chosenAt || null, by: record.upgrade.by || null, source: record.upgrade.source || null,
      designSessionId: record.upgrade.designSessionId || null, error: record.upgrade.error || null, closePending: record.closeAfterTurn === true } : null,
    // 「收口已完成，是否关闭本会话」卡（设计稿 ④）：null = 没有卡。
    closeoutAsk: record.closeoutAsk ? { status: record.closeoutAsk.status, askedAt: record.closeoutAsk.askedAt, chosenAt: record.closeoutAsk.chosenAt || null, error: record.closeoutAsk.error || null } : null,
    // 控制台代发的轮次（决策回写/退回重写）不算主人的排队消息，不展示、不可编辑；Hub 会话排队项一并展示。
    ...(() => {
      const userQueued = [
        ...(record.queue || []).filter(item => !item.system),
        ...(record.hub?.pendingMessages || []),
      ];
      return {
        queuedCount: userQueued.length,
        queued: userQueued.map(item => ({ id: item.id, text: item.text, at: item.at })),
      };
    })(),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
  // Hub 原生调度会话暴露事项/run 标识供控制台总览映射；ACP 会话保持既有字段不变。
  if (record.hub) {
    view.hubSubject = record.hub.subject;
    view.hubRunId = record.hub.runId || null;
  }
  return view;
}

// 最近一次活动的人话描述（界面「Agent 正在响应」行用）：工具调用带上标题，让用户看到它在做什么。
function activityOf(update) {
  if (!update || typeof update !== 'object') return '';
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return '正在输出分析';
  if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
    const title = String(update.title || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    return title ? `正在调用工具：${title}` : '正在调用工具';
  }
  if (update.sessionUpdate === 'plan') return '正在更新计划';
  if (update.sessionUpdate === 'agent_thought_chunk') return '正在思考';
  return '';
}

/**
 * 追加一段 ACP agent 文本分片。同一条消息内的分片原样拼接（分片可能切在词或汉字中间）；
 * 新消息开始（messageId 变化，或中间隔了工具调用）时补一个换行。不补的话多段 assistant 文本首尾相接，
 * 「…failure modes.」与下一段的「VERDICT: CHANGES」粘成一行，结论行解析失效（2026-12-19 实证 run 67180）。
 */
export function appendAgentChunk(previous, chunk, { newMessage = false } = {}) {
  const before = String(previous ?? '');
  const text = String(chunk ?? '');
  if (!newMessage || !before || !text || /\n\s*$/.test(before) || /^\s*\n/.test(text)) return before + text;
  return `${before}\n${text}`;
}

function summarizeUpdate(update) {
  if (!update || typeof update !== 'object') return '收到会话更新';
  if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') return '正在输出调度分析';
  if (update.sessionUpdate === 'tool_call') return '正在调用工具';
  if (update.sessionUpdate === 'plan') return '正在更新计划';
  return '收到会话更新';
}

// 生产装配：在会话工作目录里用 gh 查 PR（target 是 PR 链接或分支；缺省取当前分支），用事件来源密钥投 Hub。
function defaultReviewDispatch(hubConfig) {
  const lookupPr = ({ target, repo, cwd }) => new Promise((resolve, reject) => {
    const args = ['pr', 'view', ...(target ? [String(target)] : []), '--json', 'number,headRefOid,headRefName,title,url', ...(repo ? ['--repo', repo] : [])];
    execFile('gh', args, { cwd, timeout: 30000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error(String(error.message || error).split('\n')[0]));
      try {
        const pr = JSON.parse(String(stdout || '{}'));
        const match = /github\.com\/([^/]+\/[^/]+)\/pull\//.exec(String(pr.url ?? ''));
        resolve(pr?.number ? { number: pr.number, headSha: pr.headRefOid, headRefName: pr.headRefName, title: pr.title, repo: match ? match[1] : repo || null } : null);
      } catch (parseError) { reject(parseError); }
    });
  });
  // 规则表按 PR 所在项目找审阅路由（与巡检同口径）
  const readRules = () => { const config = hubConfig(); return JSON.parse(readFileSync(config.rulesFile || path.join(config.root, 'rules.json'), 'utf8')).rules || []; };
  return { lookupPr, post: event => postReviewRequestEvent(hubConfig(), event), readRules };
}

export const PLAN_APPROVED_NOTIFY_TEXT = '【控制台】主人已在界面确认计划并放行落盘：现在可以写工作区，请按 AGENTS.md §10 立即落盘并登记 GitHub 事项；docs/dag-plans/<plan>.json 顶层必须带 "status": "confirmed"，多业务节点计划必须包含 integration-review（"integration_review": true, "files": []）。';

const MISSION_SUMMARY_QUIET_MS = 5 * 60 * 1000;
const MISSION_SUMMARY_MAX_DEFER_MS = 15 * 60 * 1000;
const MISSION_SUMMARY_TIMEOUT_MS = 90 * 1000;
const MISSION_SUMMARY_DELTA_MAX = 6000;
const MISSION_SUMMARY_BUSY_RETRY_MS = 30 * 1000;
const MISSION_SUMMARY_CACHE_MS = 30000;

function ciSummaryFromRollup(rollup) {
  if (!Array.isArray(rollup) || !rollup.length) return '';
  let failed = 0;
  let pending = 0;
  for (const item of rollup) {
    const conclusion = String(item?.conclusion || item?.state || '').toUpperCase();
    const status = String(item?.status || '').toUpperCase();
    if (['FAILURE', 'FAIL', 'ERROR', 'CANCELLED', 'TIMED_OUT'].includes(conclusion)) failed += 1;
    else if ((status && status !== 'COMPLETED') || ['PENDING', 'IN_PROGRESS', 'QUEUED', 'EXPECTED'].includes(conclusion)) pending += 1;
  }
  if (failed) return 'CI失败';
  if (pending) return 'CI运行中';
  return 'CI通过';
}

// 只在主线归纳任务里查一次 PR 实时状态（0 模型 Token），失败由本地跟踪状态兜底。
function defaultLookupMissionPr({ number, repo, cwd }) {
  const args = ['pr', 'view', String(number), '--json', 'number,state,title,url,reviewDecision,statusCheckRollup', ...(repo ? ['--repo', repo] : [])];
  return new Promise((resolve, reject) => {
    execFile('gh', args, { cwd: cwd || undefined, timeout: 15000, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) return reject(new Error(String(error.message || error).split('\n')[0]));
      try { resolve(JSON.parse(String(stdout || '{}'))); } catch (err) { reject(err); }
    });
  });
}

// #1501：主线卡注入文案里的裸相对路径 PUT /api/scheduling-sessions/<id>/mission 缺端口且无鉴权（实测 403），
// 会误导模型自行打接口。注入点统一净化为中性口径：进度由调度服务按已核验 PR/任务事实自动对账。
const MISSION_PROMPT_PATH_RE = /进度更新接口：(PUT \/api\/scheduling-sessions\/[^。；\s]*。?)/g;
export function sanitizeMissionPromptBlock(block) {
  const text = typeof block === 'string' ? block : '';
  if (!text) return text;
  // 保留真实路径（便于人读与门禁核对），但把「进度更新接口」的调用指引改为禁止口径：
  // 进度由服务端按已核验 PR/任务事实自动对账，模型不得自行打这个缺端口、无鉴权的相对路径。
  return text.replace(MISSION_PROMPT_PATH_RE,
    '进度同步：由服务端按已核验 PR/任务事实自动对账；禁止无鉴权直接调用裸相对路径 $1');
}

export class SchedulingSessionManager {
  constructor({ cwd = REPOSITORY_ROOT, adapterPath = DEFAULT_ADAPTER_PATH, spawnFn = spawn, maxSessions = 6, workerCapacity = null, writableDir = null, archiveRoot = null, now = () => new Date(), settleMs = 1500, codexHomeDir = null, userCodexHome = null, userHome = null, sessionLaunch = null, johariPrompt = buildJohariStartupPrompt, claudeAdapterPath = DEFAULT_CLAUDE_ADAPTER_PATH, claudeModelProbe = probeClaudeModels, hubScheduling, hubReconcileMs = HUB_RECONCILE_INTERVAL_MS, reviewDispatch, optChain, backgroundWorker = false, summarizeTitle = null, summarizeMission = null, titleTimeoutMs = 8000, sessionPlugins = null, dagService = null, designConfirm = null, consoleDir = null, projectRoots = null, rulesFile = null, dagCreateWaitMs = undefined, missionSummaryQuietMs = MISSION_SUMMARY_QUIET_MS, missionSummaryMaxDeferMs = MISSION_SUMMARY_MAX_DEFER_MS, lookupMissionPr = null, billionContextWiring = null, billionContextHealthTimeoutMs = 800 } = {}) {
    this.cwd = path.resolve(cwd);
    this.designConfirm = designConfirm;
    // 本机 worker 容量：只用来把排队原因说准（同会话/同规则/容量满），不参与调度裁定；缺失时界面不编造数字。
    this.workerCapacity = Number.isSafeInteger(workerCapacity) && workerCapacity > 0 ? workerCapacity : null;
    this.writableDir = writableDir ? path.resolve(writableDir) : null;
    // 乔哈里注入文案可注入（测试模拟技能不可用）；生产用内联契约，纯文本不会失败。
    this.johariPrompt = typeof johariPrompt === 'function' ? johariPrompt : buildJohariStartupPrompt;
    // §6：kind=scheduling 走 Hub 事项/run/resume，绝不派生私有 ACP；normal/design 始终走 ACP。
    // 显式注入适配器（生产装配或测试）优先；false 保留旧 ACP 语义。
    // 缺省且为真实 ACP 默认装配（未注入假 spawnFn/adapterPath）时自动启用 Hub——本机服务由
    // createConsoleServer 以默认装配创建，因此生产自动走 Hub；注入假适配器的单元测试不受影响。
    const realAcpDefaults = spawnFn === spawn && adapterPath === DEFAULT_ADAPTER_PATH;
    this.hubScheduling = hubScheduling === false ? null
      : hubScheduling && typeof hubScheduling.postTurn === 'function' ? hubScheduling
        : realAcpDefaults ? new HubSchedulingSessionAdapter() : null;
    // #100：前端轮询 list() 时活跃 Hub 会话的最小对账间隔（默认 ≥5s）。
    this.hubReconcileMs = hubReconcileMs;
    this.adapterPath = adapterPath;
    this.claudeAdapterPath = claudeAdapterPath;
    this.claudeModelProbe = claudeModelProbe;
    this.spawnFn = spawnFn;
    // 调度会话全局上限：生产由 config.json maxSessions 装配（默认 6、允许 1–12）。
    this.maxSessions = maxSessions;
    this.backgroundWorker = backgroundWorker;
    this.now = now;
    this.sessions = new Map();
    this.startingHubSessions = new Map();
    this.startingAcpSessions = new Map();
    this.userHome = userHome ? path.resolve(String(userHome)) : null;
    if (realAcpDefaults && !backgroundWorker) {
      hydrateServiceAntigravityAuthEnv(process.env, { home: this.userHome || process.env.HOME || homedir() });
    }
    // 会话存档：写穿到运行目录，重启后留档可继续；不可用时降级为纯内存。
    this.archive = archiveRoot ? new SessionArchive(archiveRoot) : null;
    // 运行目录（AGENT_AUTOLOOP_HOME）：资料文件、dag-runs、rules.json、worker/runs 都在这里；
    // 不同于存档目录 archive.root（= <运行目录>/console-sessions，只放会话存档与旁车）。
    this.runtimeRoot = archiveRoot ? path.resolve(archiveRoot) : null;
    // 续跑链 helper（session-archive.mjs）以运行目录为根，内部自拼 console-sessions/。
    this.home = this.runtimeRoot;
    this.summarizeTitle = summarizeTitle || (realAcpDefaults && this.runtimeRoot && !backgroundWorker
      ? (text, options) => summarizeLightTaskTitle(this.runtimeRoot, text, options) : null);
    this.summarizeMission = summarizeMission || (realAcpDefaults && this.runtimeRoot && !backgroundWorker
      ? (text, options) => summarizeLightMissionSummary(this.runtimeRoot, text, options) : null);
    this.missionSummaryQuietMs = missionSummaryQuietMs;
    this.missionSummaryMaxDeferMs = missionSummaryMaxDeferMs;
    this.lookupMissionPr = lookupMissionPr || defaultLookupMissionPr;
    this.missionSummaryJobs = new Map();
    this.missionSummaryCache = new Map();
    this.titleTimeoutMs = titleTimeoutMs;
    this.archiveWarned = false;
    // 打断后轮次收尾的等待窗口：cancel 是通知无回执，稍等再续跑队列，避开适配器取消中状态
    this.settleMs = settleMs;
    this.bootMarked = false;
    // 会话专用 CODEX_HOME：默认放在运行目录 <archiveRoot>/codex-home；无运行目录时放系统临时目录。
    this.codexHomeDir = codexHomeDir ? path.resolve(codexHomeDir) : path.join(archiveRoot || path.join(tmpdir(), 'autoloop-console'), 'codex-home');
    this.userCodexHome = userCodexHome;
    // 管理后台「平台与模型」：kind → { model, tier, label } | null（null = 沿用用户默认模型）。
    this.sessionLaunch = typeof sessionLaunch === 'function' ? sessionLaunch : null;
    this.sessionPlugins = sessionPlugins;
    // billion-context 会话接线（Spec §4.2）：显式回调优先（测试注入），否则复用插件服务的同名方法。
    // 未注入 / 代理不健康 / 任何异常都静默降级原样直连，绝不阻塞会话启动。
    this.billionContextWiring = typeof billionContextWiring === 'function' ? billionContextWiring : null;
    this.billionContextHealthTimeoutMs = billionContextHealthTimeoutMs;
    this.dagService = dagService;
    this.consoleDir = consoleDir;
    this.projectRoots = projectRoots;
    this.rulesFile = rulesFile;
    this.dagCreateWaitMs = dagCreateWaitMs;
    this.auditFile = archiveRoot ? path.join(archiveRoot, 'permission-audit.jsonl') : null;
    this.auditWarned = false;
    // review-via-chain：普通会话成功开 PR 后登记「待审阅 PR」事件。显式注入（测试）优先；false 关闭；
    // 缺省只在真实进程装配（生产）时启用，注入假 spawnFn 的单元测试不会去连中台或跑 gh。
    this.reviewDispatch = reviewDispatch === false ? null
      : reviewDispatch && typeof reviewDispatch.post === 'function' ? reviewDispatch
        : spawnFn === spawn && archiveRoot ? defaultReviewDispatch(() => this.hubScheduling?.hubConfig || loadConsoleConfig(archiveRoot)) : null;
    this.reviewPosted = new Set(); // `${repo}#${pr}`：同一 PR 只登记一次（跨会话、跨工具调用）
    this.optChain = optChain === false ? null : optChain || (realAcpDefaults && archiveRoot && !backgroundWorker ? {
      register: async input => {
        const { createRuntimeOptChain } = await import('../scripts/opt-chain-sweep.mjs');
        return createRuntimeOptChain(this.hubScheduling?.hubConfig || loadConsoleConfig(archiveRoot)).register(input);
      },
    } : null);
  }

  #resolvePluginMcpServers(capabilities, sessionId = null) {
    const list = this.sessionPlugins === false
      ? []
      : (this.sessionPlugins && typeof this.sessionPlugins.enabledAcpMcpServers === 'function')
        ? this.sessionPlugins.enabledAcpMcpServers({ capabilities })
        : (this.runtimeRoot ? loadEnabledAcpMcpServers(this.runtimeRoot, { capabilities }) : []);
    // 按会话绑定插件任务归属，模型伪造 originSessionId 参数也无法跨会话投递。
    return bindNotebooklmSessionEnv(list, sessionId);
  }

  /**
   * 为本次子进程解析 billion-context 接线（Spec §4.2：探测超时/代理未就绪一律降级直连）。
   *
   * @returns {object|null} { wired, degraded, host, sessionKind, pluginId, installed, enabled, env, extraArgs, degradedReason? } | null（未注入接线服务）
   */
  async #resolveBillionContextWiring({ use, antigravity, platformLabel, sessionKind, sessionId, baseEnv, backgroundTask = false }) {
    if (this.sessionPlugins === false) return null;
    const resolver = this.billionContextWiring
      || (this.sessionPlugins && typeof this.sessionPlugins.resolveBillionContextWiring === 'function'
        ? input => this.sessionPlugins.resolveBillionContextWiring(input)
        : null);
    const host = sessionCompactHost({ use, antigravity, platformLabel });
    const kind = billionContextSessionKind({ kind: sessionKind, backgroundTask }, this.backgroundWorker);
    if (!resolver) return { wired: false, degraded: false, host, sessionKind: kind, reason: '未注入接线服务，原样直连' };
    try {
      // 接线服务返回 thenable（懒代理 start/adopt + 实时健康探测）：必须 await 拿到最终接线结果，
      // 否则会把未解析的 Promise 当同步缓存读，代理 env/wired 状态全部丢失。
      const wiring = await resolver({
        host,
        sessionKind: kind,
        sessionId,
        env: baseEnv,
        healthTimeoutMs: this.billionContextHealthTimeoutMs,
        onDegraded: reason => {
          const record = this.sessions.get(sessionId);
          if (record?.billionContextWiring) Object.assign(record.billionContextWiring, {
            wired: false, degraded: true, degradedReason: reason,
          });
        },
      });
      if (!isPlainObjectValue(wiring)) return { wired: false, degraded: false, host, sessionKind: kind, reason: '接线返回为空，原样直连' };
      return {
        ...wiring,
        host: String(wiring.host || host || '').toLowerCase().trim(),
        sessionKind: kind,
        degraded: wiring.degraded === true,
      };
    } catch (error) {
      // 接线构造任何异常都不阻塞会话启动：降级直连并把原因诚实带回会话视图。
      return {
        wired: false, degraded: true, host, sessionKind: kind,
        degradedReason: safeMessage(error) || '接线失败，已自动跳过直连',
        env: null, extraArgs: null,
      };
    }
  }

  /** 会话视图 contextUsage 的唯一构造入口（调度会话由 session-context 直接裁定 applicable:false）。 */
  #contextUsageFor(record, input = {}) {
    return buildContextUsage({
      sessionId: record.id,
      sessionKind: record.kind || 'scheduling',
      model: record.reportedModel || record.model || null,
      host: sessionCompactHost(record),
      pluginWired: record.billionContextWiring?.wired === true,
      ...input,
    });
  }

  #setContextUsage(record, usage) {
    if (!record || !isPlainObjectValue(usage)) return;
    record.contextUsage = usage;
    record.updatedAt = this.now().toISOString();
  }

  /**
   * 从 ACP session/update 通知只读采集上下文占用（Spec §2.3 数据源 1 与 2）。
   * 只认明确字段：缺字段或数值非法就保留上一次诚实值，绝不推算。
   */
  #collectAcpContextUsage(record, update = {}) {
    if (!record || record.hub) return;
    const kind = String(update?.sessionUpdate || '').toLowerCase();
    // 数据源 1：ACP 实时 usage_update 的 { used, size }
    if (kind === 'usage_update' || kind === 'usageupdate') {
      const payload = isPlainObjectValue(update.usage) ? update.usage : update;
      const used = Number(payload.used ?? payload.usedTokens);
      const size = Number(payload.size ?? payload.windowTokens);
      if (!Number.isFinite(used) || used < 0 || !Number.isFinite(size) || size <= 0) return;
      this.#setContextUsage(record, this.#contextUsageFor(record, {
        usedTokens: used,
        windowTokens: size,
        model: typeof payload.model === 'string' ? payload.model : null,
        source: CONTEXT_SOURCES.ACP_USAGE_UPDATE,
      }));
      return;
    }
    // 数据源 2：Codex token_count / last_token_usage + model_context_window
    const tokenCount = isPlainObjectValue(update.token_count) ? update.token_count : null;
    const lastUsage = isPlainObjectValue(update.last_token_usage) ? update.last_token_usage : null;
    if (!tokenCount && !lastUsage) return;
    const reported = Number(lastUsage?.total_tokens ?? lastUsage?.input_tokens ?? tokenCount?.total_tokens ?? tokenCount?.input_tokens);
    if (!Number.isFinite(reported) || reported <= 0) return;
    const window = Number(update.model_context_window ?? tokenCount?.model_context_window);
    this.#setContextUsage(record, this.#contextUsageFor(record, {
      usedTokens: reported,
      windowTokens: Number.isFinite(window) && window > 0 ? window : null,
      model: typeof update.model === 'string' ? update.model : null,
      source: CONTEXT_SOURCES.CODEX_TOKEN_COUNT,
    }));
  }

  /** 数据源 3：Claude/Gemini 单轮回报的 input+cache tokens；窗口未知时只置 null，不编造。 */
  #observeProviderTurnUsage(record, message) {
    if (!record || record.hub) return;
    const usage = isPlainObjectValue(message?.usage) ? message.usage : null;
    if (!usage) return;
    const reported = Number(usage.input_tokens || 0) + Number(usage.cache_read_input_tokens || 0) + Number(usage.cache_creation_input_tokens || 0);
    if (!Number.isFinite(reported) || reported <= 0) return;
    this.#setContextUsage(record, this.#contextUsageFor(record, {
      usedTokens: reported,
      model: typeof message?.model === 'string' ? message.model : null,
      source: CONTEXT_SOURCES.PROVIDER_TURN_REPORT,
    }));
  }

  /** 会话当前是否忙碌（手动压缩前置校验；初始化中同样不可压缩，按忙碌诚实拒绝）。 */
  #isSessionBusy(record) {
    return record.status === 'running' || record.status === 'initializing';
  }

  list({ id } = {}) {
    const sessions = [...this.sessions.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const selected = id ? sessions.filter(record => record.id === id) : sessions;
    // #100：前端轮询时顺带对活跃 Hub 会话做节流对账。只更新记录状态，不改 list 的同步返回形状。
    this.#reconcileActiveHubSessions(selected);
    // Hub 会话没有 ACP 分片通道：运行中从本机 worker stdout 回显部分输出到 liveText（1s 节流），
    // 让 App/网页的流式气泡对 Hub 会话同样生效（2026-11-25 真机反馈：Hub 会话整条等对账无增量）。
    this.#streamActiveHubSessions(selected);
    const switchSettings = this.#switchSettings();
    return selected.map(record => {
      this.#ensureMissionLoaded(record);
      const view = this.#decorateSwitchView(toPublicSession(record), record, switchSettings);
      // A bridged worker stays pollable, but its user-facing authorization belongs only to its Hub parent.
      if (record.workerParent && sessions.some(parent => parent.id === record.workerParent && parent.hub && sameProject(parent.project, record.project))) view.pendingPermissions = [];
      if (record.hub) {
        for (const child of sessions.filter(item => item.workerParent === record.id && sameProject(item.project, record.project))) {
          view.pendingPermissions.push(...toPublicSession(child).pendingPermissions);
        }
      }
      return view;
    });
  }

  // 运行中的 Hub 会话：按 runId 读本机执行目录的最新 stdout，把已产出的 agent 文本放进 liveText。
  // 纯本地文件读取、1s 会话级节流；终态由对账路径清 liveText 并落定最终消息，这里只负责「在途增量」。
  #streamActiveHubSessions(sessions) {
    if (!this.runtimeRoot) return;
    const nowMs = Date.now();
    for (const record of sessions) {
      const hub = record.hub;
      if (!hub || record.status !== 'running') continue;
      const activeEntry = (hub.pendingEventIds || [])
        .map(evId => hub.eventStates?.[evId])
        .find(st => st && ['claimed', 'running', 'active', 'in_progress'].includes(st.state) && Number.isSafeInteger(Number(st.runId)) && Number(st.runId) > 0);
      const streamRunId = activeEntry ? Number(activeEntry.runId) : hub.runId;
      if (!streamRunId) continue;
      if (Number.isFinite(hub.lastLiveAt) && nowMs - hub.lastLiveAt < 1000) continue;
      hub.lastLiveAt = nowMs;
      const partial = readPartialMessage({ root: this.runtimeRoot, runId: streamRunId });
      if (typeof partial === 'string' && partial) record.liveText = partial;
      // 只跑命令不说话的轮次也要让人看到在动（#547 固定文案，不暴露命令内容）；尚未接单时说明在排队。
      const activity = readRunActivity({ root: this.runtimeRoot, runId: streamRunId });
      record.activity = activity || (!activeEntry && hub.lastState === 'queued' ? hub.queuedText || '排队中：等待本机 worker 接单' : '');
    }
  }

  // #100：与前端轮询对齐的节流对账。每次 list() 扫描活跃 Hub 会话，仅在超过 hubReconcileMs
  // 时发起一次异步 readStatus；失败单会话就地降级为 unknown+可读原因，不影响整表、不冒到调用方。
  // 终态（done/failed 映射的 idle/error）不再轮询，保证节流不会把最终态刷回待复核。
  #reconcileActiveHubSessions(sessions) {
    if (!this.hubScheduling?.readStatus) return;
    const nowMs = Date.now();
    const canReadState = this.hubScheduling?.hubClient
      ? typeof this.hubScheduling.hubClient.readState === 'function'
      : typeof this.hubScheduling?.readState === 'function';
    const launchReconcile = (record, hasActiveWork, canScanPassive) => {
      const hub = record.hub;
      hub.reconciling = true;
      const task = hasActiveWork
        ? this.#reconcileHubSession(record, { scanPassive: canReadState }).catch(error => {
          if (this.sessions.get(record.id) !== record) return;
          record.status = 'unknown';
          record.error = `Hub 状态待复核：${safeMessage(error)}`;
          record.updatedAt = this.now().toISOString();
          this.#persist(record);
        })
        : this.#reconcilePassiveHubRuns(record).catch(() => {});
      void task.finally(() => {
        hub.reconciling = false;
        if (hub.reconcileQueued && this.sessions.get(record.id) === record && !isHubTerminal(record)) {
          hub.reconcileQueued = false;
          const nextActive = ['unknown', 'running'].includes(record.status)
            || Boolean(hub.pendingEventIds?.length)
            || Boolean(hub.pendingMessages?.length);
          const nextPassive = !nextActive && record.status === 'idle' && canReadState;
          if (nextActive || nextPassive) launchReconcile(record, nextActive, nextPassive);
        } else {
          hub.reconcileQueued = false;
        }
      });
    };
    for (const record of sessions) {
      const hub = record.hub;
      if (!hub?.lastEventId || isHubTerminal(record)) continue;
      const hasActiveWork = ['unknown', 'running'].includes(record.status)
        || Boolean(hub.pendingEventIds?.length)
        || Boolean(hub.pendingMessages?.length);
      const canScanPassive = !hasActiveWork && record.status === 'idle' && canReadState;
      if (!hasActiveWork && !canScanPassive) continue;
      if (Number.isFinite(hub.lastReconcileAt) && nowMs - hub.lastReconcileAt < this.hubReconcileMs) continue;
      hub.lastReconcileAt = nowMs;
      if (hub.reconciling) {
        hub.reconcileQueued = true;
        continue;
      }
      launchReconcile(record, hasActiveWork, canScanPassive);
    }
  }

  async #ensureBootMarked() {
    if (this.bootMarked || !this.archive) return;
    this.bootMarked = true;
    try { await this.archive.loadAllDetailed({ markActive: true }); }
    catch { this.bootMarked = false; }
  }

  // 已存档列表排除仍在内存活跃的会话：它们的真相在上面的活跃组，避免同一会话两处展示。
  #enrichArchivedTier(item) {
    if (!item || !item.id) return item;
    const saved = this.#readTierSidecar(item.id);
    if (!saved?.tier) return item;
    return { ...item, tier: saved.tier };
  }

  async listArchived() {
    if (!this.archive) return [];
    await this.#ensureBootMarked();
    try {
      const { sessions } = await this.archive.loadAllDetailed();
      return sessions.filter(item => !this.sessions.has(item.id)).map(item => this.#enrichArchivedTier(item));
    } catch { return []; }
  }

  async listArchivedSummaries() {
    if (!this.archive) return [];
    await this.#ensureBootMarked();
    try {
      const { sessions } = typeof this.archive.loadSummaries === 'function'
        ? await this.archive.loadSummaries()
        : await this.archive.loadAllDetailed();
      return sessions.filter(item => !this.sessions.has(item.id)).map(item => this.#enrichArchivedTier(item[ARCHIVE_SUMMARY] ?? toArchiveSummary(item)));
    } catch { return []; }
  }

  async readArchived(id) {
    const archiveId = String(id ?? '').trim();
    if (!isArchiveId(archiveId) || !this.archive) throw new ArchiveError('会话存档不存在', { status: 404 });
    await this.#ensureBootMarked();
    if (this.sessions.has(archiveId)) throw new ArchiveError('会话存档不存在', { status: 404 });
    return this.#enrichArchivedTier(await this.archive.read(archiveId));
  }

  // #92 控制台重启：从 console-sessions 存档恢复调度会话视图，逐个用存档里的数字
  // lastEventId 调 GET /v1/events 对账；不恢复私有进程、不读不存在的 /v1/matters。
  // Hub 失败要可见（抛错给启动脚本记录），无存档/无凭据不算错误但状态如实标待复核。
  async restoreFromHub() {
    if (!this.hubScheduling?.readStatus || !this.archive) return;
    // #1381：boot mark 会在恢复读取前把 active 翻成 interrupted，孤儿判定必须用
    // 翻转前的 endStatus 快照，否则丢旁车的孤儿永远被误判成历史档。
    const preBootActive = this.#preBootActiveArchiveIds();
    await this.#ensureBootMarked();
    const { sessions: archived } = await this.archive.loadAllDetailed();
    const failures = [];
    for (const item of archived) {
      if (item.kind !== 'scheduling' || this.sessions.has(item.id)) continue;
      let hub = this.#readHubState(item.id);
      // #96：无合法 Hub 旁车的是 ACP 时代旧存档。它只属于历史区——不恢复成活跃/
      // 待复核视图、不参与 (project,kind) 查重、更不补写旁车。直接跳过即不进入 sessions。
      // #1381 例外：仍标 active 的调度会话若转录为空或旁车丢失（或带 scheduling:<sid> 唤醒来源），
      // 属于孤儿而非历史档——重建进活动列表并以 lastEventId=0 起轮，让 worker 结论有处可落。
      // 已关闭档（endStatus 非 active）绝不因此复活，#96 规则原样保留。
      const orphan = !hasHubShape(hub) && (this.#isOrphanSchedulingArchive(item)
        || (preBootActive.has(item.id) && this.#isOrphanSchedulingArchive({ ...item, endStatus: 'active' })));
      if (!hasHubShape(hub) && !orphan) continue;
      if (orphan) hub = {
        sessionId: item.id,
        subject: schedulingSubject(item.id),
        turn: 1,
        lastEventId: 0,
        runId: null,
        // P1-2：旧存档/孤儿基线重启时若旁车已带 reconciled 去重集合，必须携带回来，
        // 否则每次重启都重新匹配同一 run 并重复追加对账回复。
        ...(Array.isArray(hub?.reconciledRunIds) && hub.reconciledRunIds.some(id => Number.isSafeInteger(id) && id > 0)
          ? { reconciledRunIds: hub.reconciledRunIds.filter(id => Number.isSafeInteger(id) && id > 0) } : {}),
        ...(Number.isSafeInteger(hub?.reconciledFloorRunId) && hub.reconciledFloorRunId > 0 ? { reconciledFloorRunId: hub.reconciledFloorRunId } : {}),
        ...(Array.isArray(hub?.reconciledEventIds) && hub.reconciledEventIds.some(id => Number.isSafeInteger(id) && id > 0)
          ? { reconciledEventIds: hub.reconciledEventIds.filter(id => Number.isSafeInteger(id) && id > 0) } : {}),
      };
      let sessionCwd;
      try { if (hub.closed !== true) sessionCwd = this.#archivedWorkspace(item); }
      catch (error) { failures.push(`${item.id}：${safeMessage(error)}`); continue; }
      if (this.runtimeRoot && item.project) {
        const marker = path.join(this.runtimeRoot, 'scheduling-delivery', `start-${createHash('sha256').update(item.project).digest('hex')}.json`);
        try {
          if (JSON.parse(readFileSync(marker, 'utf8')).id === item.id) unlinkSync(marker);
        } catch (error) { if (error.code !== 'ENOENT') failures.push(`${item.id}：无法清理首轮投递标记`); }
      }
      // Closed Hub sessions still clear delivery markers but need no live workspace.
      if (hub.closed === true) continue;
      const nowIso = this.now().toISOString();
      const savedMission = this.#readMissionSidecar(item.id);
      const record = {
        id: item.id,
        kind: 'scheduling',
        mission: savedMission?.mission || null,
        missionItemsManual: Boolean(savedMission?.missionItemsManual),
        missionAutoContinue: { consecutiveCount: savedMission?.missionAutoContinue?.consecutiveCount || 0 },
        _missionLoaded: true,
        sessionId: item.id,
        agent: HUB_SCHEDULING_AGENT_LABEL,
        cwd: sessionCwd,
        status: 'unknown',
        project: item.project || '未识别',
        writableDir: null,
        continuedFrom: item.continuedFrom || null,
        continuedTo: item.continuedTo || null,
        prompt: item.prompt || '',
        taskTitle: archivedTaskTitle(item),
        taskTitleLocked: item.taskTitleLocked !== false,
        queue: [],
        interruptRequested: false,
        stopReason: item.endStatus === 'interrupted' ? 'interrupted' : null,
        error: null,
        messages: Array.isArray(item.messages) ? item.messages.map(message => ({ ...message })) : [],
        _historyIncomplete: true,
        ...(Array.isArray(item.artifacts) && item.artifacts.length ? { artifacts: item.artifacts.map(entry => ({ ...entry })) } : {}),
        liveText: '',
        createdAt: item.createdAt || nowIso,
        updatedAt: nowIso,
        child: null,
        connection: null,
        closed: false,
        hub: {
          sessionId: item.id,
          subject: hub.subject || schedulingSubject(item.id),
          turn: Number.isInteger(hub.turn) && hub.turn > 0 ? hub.turn : 1,
          lastEventId: hub.lastEventId,
          pendingMessages: Array.isArray(hub.pendingMessages)
            ? hub.pendingMessages.filter(entry => entry && typeof entry.text === 'string' && entry.text.trim())
            : [],
          pendingEventIds: Array.isArray(hub.pendingEventIds)
            ? hub.pendingEventIds.filter(id => Number.isSafeInteger(id) && id > 0)
            : (Number.isSafeInteger(hub.lastEventId) && hub.lastEventId > 0 ? [hub.lastEventId] : []),
          reconciledRunIds: Array.isArray(hub.reconciledRunIds)
            ? hub.reconciledRunIds.filter(id => Number.isSafeInteger(id) && id > 0)
            : (Number.isSafeInteger(hub.runId) && hub.runId > 0 && hub.summaryEventId === hub.lastEventId ? [hub.runId] : []),
          reconciledFloorRunId: Number.isSafeInteger(hub.reconciledFloorRunId) && hub.reconciledFloorRunId > 0
            ? hub.reconciledFloorRunId
            : (!Array.isArray(hub.reconciledRunIds) && Number.isSafeInteger(hub.runId) && hub.runId > 0
              ? (hub.summaryEventId === hub.lastEventId ? hub.runId : Math.max(0, hub.runId - 1))
              : 0),
          reconciledEventIds: Array.isArray(hub.reconciledEventIds)
            ? hub.reconciledEventIds.filter(id => Number.isSafeInteger(id) && id > 0)
            : (Number.isSafeInteger(hub.summaryEventId) && hub.summaryEventId > 0 ? [hub.summaryEventId] : []),
          eventStates: {},
          runId: hub.runId ?? null,
          summaryEventId: Number.isInteger(hub.summaryEventId) ? hub.summaryEventId : null,
          lastAgent: typeof hub.lastAgent === 'string' && hub.lastAgent ? hub.lastAgent : null,
          lastState: null,
        },
      };
      try { this.#saveWorkspace(record); }
      catch (error) { failures.push(`${item.id}：${safeMessage(error)}`); continue; }
      // 先把视图放进列表，再对账；这样 Hub 失败时会话仍在列表、状态为待复核。
      this.sessions.set(record.id, record);
      // #1381：孤儿先补 lastEventId=0 的旁车基准，worker 结论才有处可落、重启才不再掉档。
      if (orphan) this.#writeOrphanHubBaseline(record);
      if (record.hub.lastEventId) {
        try {
          await this.#reconcileHubSession(record, { throwOnError: true, forceLastEvent: true, scanPassive: false });
        } catch (error) {
          record.error = `Hub 状态待复核：${safeMessage(error)}`;
          record.status = 'unknown';
          failures.push(`${item.id}：${safeMessage(error)}`);
        }
      } else if (orphan) {
        const canReadState = this.hubScheduling?.hubClient
          ? typeof this.hubScheduling.hubClient.readState === 'function'
          : typeof this.hubScheduling?.readState === 'function';
        if (canReadState) {
          await this.#reconcilePassiveHubRuns(record).catch(() => {});
        }
      }
      this.#persist(record);
    }
    if (failures.length) throw new HubSchedulingError(`部分调度会话状态待复核：${failures.join('；')}`);
  }

  // 会话内中途切换平台：先把目标平台新会话起好，再自动关闭并归档旧会话；任何启动失败都不动旧会话。
  async switchPlatform(id, { platform = null, tier = undefined } = {}) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('会话不存在或已关闭', { status: 404 });
    if (record.switchingPromise) return record.switchingPromise;
    const task = this.#switchPlatformInner(record, platform, tier).finally(() => { record.switchingPromise = null; });
    record.switchingPromise = task;
    return task;
  }

  #switchSettings() {
    if (!this.runtimeRoot) return null;
    const file = path.join(this.runtimeRoot, 'platform-models.json');
    try {
      const mtime = statSync(file).mtimeMs;
      if (this._switchSettingsCache?.mtime === mtime) return this._switchSettingsCache.value;
      const value = JSON.parse(readFileSync(file, 'utf8'));
      this._switchSettingsCache = { mtime, value };
      return value;
    } catch { return null; }
  }

  #fallbackPlatformInfo(kind, settings = this.#switchSettings()) {
    const id = String(settings?.sessions?.[kind]?.fallback || '').trim();
    return id ? { id, label: platformLabelFor(id) } : null;
  }

  #decorateSwitchView(view, record, settings = this.#switchSettings()) {
    const kind = record.kind || 'scheduling';
    if (record.hub || record.workerSession || !['normal', 'design'].includes(kind)) return view;
    const fallback = this.#fallbackPlatformInfo(kind, settings);
    return { ...view, fallbackPlatform: fallback?.id || null, fallbackPlatformLabel: fallback?.label || null };
  }

  async #switchPlatformInner(record, platform, tier = undefined) {
    const kind = record.kind || 'scheduling';
    if (record.hub || record.workerSession || !['normal', 'design'].includes(kind)) {
      throw new SchedulingSessionError('只有普通会话或设计会话支持中途切换平台（调度会话由中台规则分派）', { status: 400 });
    }
    let requestedTier = null;
    try { requestedTier = normalizeExplicitTier(tier, kind); }
    catch (error) { throw new SchedulingSessionError(error.message, { status: 400 }); }
    const effectiveTier = requestedTier || record.explicitTier || this.#readTierSidecar(record.id)?.explicitTier || null;
    if (record.closed || ['closing', 'closed'].includes(record.status)) {
      throw new SchedulingSessionError('会话已关闭，请在已归档列表继续', { status: 409 });
    }
    const fallback = this.#fallbackPlatformInfo(kind);
    const targetId = String(platform || '').trim() || fallback?.id || '';
    if (!targetId) throw new SchedulingSessionError('未配置备用平台，请先选择要切换的平台', { status: 400 });
    if (targetId === record.platform) throw new SchedulingSessionError('当前已经在使用该平台，无需切换', { status: 400 });
    if (record.status === 'running' || record.status === 'initializing') {
      throw new SchedulingSessionError('当前正在生成回复，请等本轮结束或先停止本轮后再切换平台', { status: 409 });
    }
    this.#assertNotRestarting();

    const oldLabel = record.platformLabel || platformLabelFor(record.platform) || '原平台';
    const newLabelGuess = platformLabelFor(targetId);
    const rawPrompt = String(record.prompt || '');
    const briefMark = '【本次附加说明】';
    const taskBrief = rawPrompt.includes(briefMark) ? rawPrompt.split(briefMark).at(-1).trim() : rawPrompt;
    const priorMessages = (Array.isArray(record.messages) ? record.messages : []).map(message => ({ ...message }));
    const turnsForPrompt = priorMessages.filter(message => !(message.role === 'user' && message.text === record.prompt));
    const switchPrompt = buildSwitchPrompt({ oldLabel, newLabel: newLabelGuess, taskBrief, turns: turnsForPrompt, quotaBlocked: record.quotaNotice === true });

    let nextView;
    try {
      nextView = await this.start({
        kind, prompt: switchPrompt, project: record.project, continuedFrom: record.id,
        planApproved: record.planApproved === true, platform: targetId, switchReplaceId: record.id,
        ...(effectiveTier ? { tier: effectiveTier } : {}),
      });
    } catch (error) {
      throw new SchedulingSessionError(`未创建新会话、原会话未关闭：${safeMessage(error)}`, { status: error.status || 502, conflict: error.conflict || null });
    }

    const nextRecord = this.sessions.get(nextView.id);
    const newLabel = nextRecord?.platformLabel || platformLabelFor(nextView.platform || targetId) || newLabelGuess;
    const divider = { role: 'system', switchDivider: true, text: `已从 ${oldLabel} 切换到 ${newLabel}（原会话已自动归档）`, at: this.now().toISOString() };
    if (nextRecord) {
      const ownInitial = nextRecord.messages.filter(message => message.role === 'user' && message.text === nextRecord.prompt);
      const ownRest = nextRecord.messages.filter(message => !ownInitial.includes(message));
      nextRecord.messages = [...priorMessages, divider, ...ownRest];
      nextRecord.quotaNotice = false;
      nextRecord.updatedAt = this.now().toISOString();
      this.#persist(nextRecord);
    }
    try { await this.close(record.id); }
    catch (closeError) { console.error(`[session-switch] 新会话已启动，原会话关闭清理异常：${safeMessage(closeError)}`); }
    return this.list({ id: nextView.id })[0] || this.#decorateSwitchView(toPublicSession(nextRecord || nextView), nextRecord || {});
  }

  // 用存档转录新建会话续跑（ACP 无法跨进程重连，只能新建）。
  // kind 可选：缺省沿用原类型；换类型时按新类型注入提示词与权限矩阵（设计会话的放行状态不跨类型继承）。
  async continueSession(id, { kind = null, platform = null, tier = undefined } = {}) {
    if (!this.archive) throw new SchedulingSessionError('会话存档不可用（未配置运行目录）', { status: 503 });
    if (kind !== null && kind !== undefined && !SESSION_KINDS.includes(kind)) throw new SchedulingSessionError('会话类型必须是 normal、scheduling 或 design', { status: 400 });
    let record;
    try { record = await this.archive.read(id); }
    catch (error) { throw new SchedulingSessionError(`无法继续该会话：${error.message}`, { status: error.status || 400 }); }
    // 缺 .hub.json 旁车（或旁车非法）时显式标注，续跑首轮不得把臆测当历史上下文。
    const missingSidecar = !hasHubShape(this.#readHubState(id));
    const prompt = await this.archive.buildContinuation(id, { missingSidecar });
    const originalKind = record.kind || 'scheduling';
    const nextKind = kind || originalKind;
    let requestedTier = null;
    try { requestedTier = normalizeExplicitTier(tier, nextKind); }
    catch (error) { throw new SchedulingSessionError(error.message, { status: 400 }); }
    const inheritedTier = !requestedTier && nextKind === originalKind ? (this.#readTierSidecar(id)?.explicitTier || null) : null;
    const effectiveTier = requestedTier || inheritedTier || null;
    const chosenPlatform = String(platform ?? '').trim() || null;
    const next = await this.start({
      kind: nextKind,
      prompt,
      project: record.project,
      continuedFrom: record.id,
      planApproved: nextKind === originalKind && record.planApproved === true,
      platform: chosenPlatform || (nextKind === originalKind ? record.platform || null : null),
      ...(effectiveTier ? { tier: effectiveTier } : {}),
    });
    this.#markContinuedTo(record.id, next.id);
    return next;
  }

  // 续跑落地后在旧会话写正向指针 continuedTo：内存优先，存档原子写穿。
  // 写盘失败只降级告警——新会话已建立，绝不因指针缺失回滚或误报失败。
  #markContinuedTo(oldId, newId) {
    const from = String(oldId || '').trim();
    const to = String(newId || '').trim();
    if (!from || !to || !isArchiveId(from) || !isArchiveId(to)) return;
    const live = this.sessions.get(from);
    if (live) { live.continuedTo = to; live.updatedAt = this.now().toISOString(); }
    if (!this.archive) return;
    try { updateArchiveContinuedTo(this.home, from, to); }
    catch (error) {
      if (!this.archiveWarned) { this.archiveWarned = true; console.error(`[scheduling-session] 续接指针写入失败：${safeMessage(error)}`); }
    }
  }

  // 「建议改开设计会话」卡的点选（网页与 App 共用）：choice = design | stay。
  // design:upgrade-open-design 新建设计会话，首轮带设计提示词与原会话摘要（continuedFrom 指回原会话）。
  // design:upgrade-auto-close-origin 设计会话新建成功后关闭原普通会话；原会话正在运行一轮时不打断，等该轮结束再关。
  // design:upgrade-failure-keeps-origin 新建失败（含 409）如实抛出原因，原会话保持不变、不关闭，卡仍可再选；
  // 关闭原会话失败不影响已建好的设计会话（closeError 带回原因）。
  async upgradeSession(id, choice, { by = '主人', source = 'web' } = {}) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('会话不存在（已关闭的会话请先在已归档列表继续）', { status: 404 });
    if (choice === 'closeout-close' || choice === 'closeout-keep') return this.answerCloseoutAsk(record, choice.slice('closeout-'.length));
    if ((record.kind || 'scheduling') !== 'normal' || !record.upgrade) throw new SchedulingSessionError('这个会话没有「建议改开设计会话」卡', { status: 400 });
    if (!['design', 'stay'].includes(choice)) throw new SchedulingSessionError('选项必须是 design（开设计会话）或 stay（留在本会话）', { status: 400 });
    const card = record.upgrade;
    if (card.status !== 'pending') throw new SchedulingSessionError(`这张卡已选定（${card.status === 'design' ? '开设计会话' : '留在本会话'}），不可再改`, { status: 409 });
    if (card.creating) throw new SchedulingSessionError('正在新建设计会话，请稍候', { status: 409 });
    if (['closing', 'closed'].includes(record.status) || record.closed) throw new SchedulingSessionError('会话已关闭，无法再选', { status: 409 });
    const stamp = () => ({ chosenAt: this.now().toISOString(), by, source });
    if (choice === 'stay') {
      Object.assign(card, { status: 'stay', error: null }, stamp());
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return { origin: toPublicSession(record), session: null, originClosed: false, closePending: false, closeError: null };
    }
    card.creating = true;
    let session;
    try {
      session = await this.start({ kind: 'design', prompt: upgradeContext(record), project: record.project, continuedFrom: record.id });
    } catch (error) {
      card.error = safeMessage(error);
      record.updatedAt = this.now().toISOString();
      throw error;
    } finally { card.creating = false; }
    Object.assign(card, { status: 'design', designSessionId: session.id, error: null }, stamp());
    record.updatedAt = this.now().toISOString();
    let originClosed = false; let closePending = false; let closeError = null;
    if (['running', 'initializing'].includes(record.status)) {
      record.closeAfterTurn = true; closePending = true;
      this.#persist(record);
    } else {
      try { await this.close(record.id); originClosed = true; }
      catch (error) { closeError = safeMessage(error); this.#persist(record); }
    }
    return { session, origin: toPublicSession(record), originClosed, closePending, closeError };
  }

  // 安全重启维护门：检查空闲到停服之间不接新轮次，防止「查完空闲又派新活」。
  #assertNotRestarting() {
    if (isRestartActive(this.runtimeRoot)) throw new SchedulingSessionError('控制台或 Hub 正在安全重启，暂不接受新任务，请稍后再试', { status: 503 });
  }

  async start({ kind = 'scheduling', prompt, project, attachments = [], continuedFrom = null, planApproved = false, platform = null, tier = null, switchReplaceId = null, workerLaunch = null, workerSignal = null, workerReceiptRepair = false, workerResume = null, workerParent = null, workerScheduling = false, workerMeta = null, precreatedDag = null, onDagPrepared = null, compatApprovedDesign = null, ownerMessage = false } = {}) {
    workerSignal?.throwIfAborted();
    this.#assertNotRestarting();
    const sessionKind = SESSION_KINDS.includes(kind) ? kind : 'scheduling';
    let explicitTier = null;
    try { explicitTier = normalizeExplicitTier(tier, sessionKind); }
    catch (error) { throw new SchedulingSessionError(error.message, { status: 400 }); }
    if (workerLaunch?.readOnly && (sessionKind !== 'design' || planApproved)) throw new SchedulingSessionError('只读 worker 必须使用未批准的设计核验模式');
    const projectId = this.#validateProject(project);
    const sessionCwd = this.#projectCwd(projectId, {
      stage: workerLaunch ? 'worker-start' : 'pre-enqueue',
      kind: continuedFrom || workerResume ? 'continue' : 'dispatch',
      workerLaunch: Boolean(workerLaunch),
      workerScheduling,
    });
    const titleInput = prompt;
    let taskTitle = initialTaskTitle(titleInput);
    let inheritedTitleLocked = false;
    if (continuedFrom) {
      if (!this.archive) throw new SchedulingSessionError('会话存档不可用', { status: 503 });
      const prior = await this.archive.read(continuedFrom);
      if (this.#archivedWorkspace(prior) !== sessionCwd) throw new SchedulingSessionError('项目绑定不一致：续聊项目与原会话不同', { status: 409 });
      const origin = this.sessions.get(continuedFrom) || prior;
      inheritedTitleLocked = Boolean(origin.taskTitleLocked);
      taskTitle = archivedTaskTitle(origin);
      // 续接/切平台沿用原会话持久化的单次显式 tier（同会话类型，且本次未另行显式覆盖）。
      if (!explicitTier && (prior.kind || 'scheduling') === sessionKind && sessionKind !== 'scheduling') {
        explicitTier = this.sessions.get(continuedFrom)?.explicitTier || this.#readTierSidecar(continuedFrom)?.explicitTier || null;
      }
    }
    if (workerParent) {
      const parent = this.sessions.get(workerParent) || this.#startingHubParent(workerParent);
      if (!workerLaunch || !parent || parent.kind !== 'scheduling' || parent.closed || parent.cwd !== sessionCwd) throw new SchedulingSessionError('项目绑定不一致：调度父会话与 worker 项目不同或不可用', { status: 409 });
      this.#checkWorkspace(parent);
    }
    // 乔哈里注入失败不得阻断会话启动：降级为现状并告警（worker 会话不注入，行为保持不变）。
    let johariBlock = '';
    if (shouldInjectJohari({ kind: sessionKind, workerLaunch, workerReceiptRepair })) {
      try { johariBlock = String(this.johariPrompt() || '').trim(); }
      catch (error) { console.warn(`[session] 乔哈里注入失败，降级为现状：${safeMessage(error)}`); }
    }
    const ponytailMode = shouldInjectPonytail({ kind: sessionKind, workerLaunch, workerReceiptRepair });
    const rawBase = sessionKind === 'design' && !workerLaunch?.readOnly
      ? buildDesignPrompt({ project: projectId, ponytail: ponytailMode === 'design' })
      : sessionKind === 'scheduling'
        ? buildSchedulingPrompt({ project: projectId, writableDir: this.writableDir, hub: Boolean(this.hubScheduling) })
        : '';
    // 追加而非前置：既有会话提示词/转录的起始内容与测试契约保持不变。
    const base = johariBlock ? (rawBase ? `${rawBase}\n\n${johariBlock}` : johariBlock) : rawBase;
    // normal 或无基础护栏的只读核验 worker：prompt 逐字使用调用方输入；其余 kind 在基础提示词后附用户说明。
    const compose = value => sessionKind === 'normal' || !base
      ? String(value ?? '').trim()
      : value ? `${base}\n\n【本次附加说明】\n${value}` : base;
    let text = this.#validatePrompt(compose(prompt), 64000);
    const checkSlot = () => {
      const activeItems = [...this.sessions.values(), ...this.startingAcpSessions.values()];
      const duplicate = activeItems.find(session => {
        if (session.id === switchReplaceId) return false;
        // 续跑源会话不算同项目冲突：继续自己的会话不应被自己 409 挡住。
        if (continuedFrom && session.id === continuedFrom) return false;
        if (session.hub && this.archive?.root && isHubSessionClosedOnDisk(this.archive.root, session.id)) {
          session.status = 'closed';
          session.closed = true;
          this.sessions.delete(session.id);
          return false;
        }
        if (session.readOnlyWorker || workerLaunch?.readOnly) return false;
        if (Boolean(session.workerSession) !== Boolean(workerLaunch) && (workerParent || session.workerParent)) return false;
        if ((session.kind || 'scheduling') !== sessionKind) return false;
        if (session.project === projectId) return true;
        return session.cwd === sessionCwd;
      });
      if (duplicate) throw new SchedulingSessionError(`项目 ${projectId} 已有进行中的${SESSION_KIND_LABELS[sessionKind]}（${duplicate.id.slice(0, 8)}），请先关闭再开启`, { status: 409, conflict: { sessionId: duplicate.id, kind: sessionKind, project: projectId } });
      // Hub already limits workers through worker.capacity. A bridge child is the
      // execution of its parent, not an additional user-created conversation.
      if (!workerLaunch && activeItems.filter(session => !session.workerSession && session.id !== switchReplaceId).length >= this.maxSessions) throw new SchedulingSessionError(`最多同时开启 ${this.maxSessions} 个会话`);
    };
    checkSlot();
    // 新建会话随首轮带附件：冲突/上限校验通过后才落盘（目录用独立 id，会话 id 此时尚未生成），清单附在用户原话后。
    if (Array.isArray(attachments) && attachments.length) {
      if (!this.runtimeRoot) throw new SchedulingSessionError('会话附件存储不可用', { status: 500 });
      prompt = `${String(prompt ?? '').trim()}\n\n${attachmentPrompt(saveSessionAttachments(this.runtimeRoot, `new-${randomUUID()}`, attachments))}`;
      text = this.#validatePrompt(compose(prompt), 64000);
    }
    workerSignal?.throwIfAborted();
    // §6：调度会话从首轮起进入 Hub，绝不派生私有 ACP 进程；normal/design 保持既有 ACP 语义。
    // Hub 路径：护栏/任务说明（base）进本轮资料文件，事件正文只放用户原话，避免 4000 码点预算截掉用户需求。
    const allowPassphrase = !workerLaunch && !workerReceiptRepair && !continuedFrom;
    let nonSchedulingPassphrase = null;
    if (allowPassphrase && sessionKind !== 'scheduling') {
      const candidate = parseDispatchPassphrase(titleInput);
      if (candidate.isPassphraseCandidate) {
        nonSchedulingPassphrase = {
          ok: false,
          created: false,
          code: 'NON_SCHEDULING_SESSION',
          reason: `非调度会话（${SESSION_KIND_LABELS[sessionKind]}）不构成口令执行授权，未自动创建 DAG`,
        };
      }
    }
    let acpSchedulingPassphrase = null;
    if (allowPassphrase && sessionKind === 'scheduling' && !this.hubScheduling) {
      acpSchedulingPassphrase = precreatedDag
        ? precreatedDag
        : await this.#maybeCreateDagFromPassphrase({
          sessionId: null,
          project: projectId,
          text: titleInput,
          compatApprovedDesign,
        });
      if (typeof onDagPrepared === 'function') {
        await onDagPrepared({
          sessionId: null,
          targetSessionId: null,
          targetSessionTitle: taskTitle || '',
          passphraseDag: acpSchedulingPassphrase,
          runId: acpSchedulingPassphrase?.runId || null,
          created: true,
        });
      }
      if (acpSchedulingPassphrase) {
        text = `${text}${passphraseContextNote(acpSchedulingPassphrase)}`;
      }
    }
    if (sessionKind === 'scheduling' && this.hubScheduling) {
      const userText = String(prompt ?? '').trim() || '按调度会话护栏开局：读 open 事项并汇报处理清单。';
      const text = this.#validatePrompt(userText, 64000);
      const fingerprint = JSON.stringify([text, continuedFrom]);
      const existing = this.startingHubSessions.get(sessionCwd);
      if (existing) {
        if (existing.fingerprint !== fingerprint) throw new SchedulingSessionError('该项目的调度会话正在创建，请稍后重试', { status: 409 });
        return existing.promise;
      }
      const startup = { fingerprint };
      this.startingHubSessions.set(sessionCwd, startup);
      startup.promise = this.#startHubSession({ projectId, sessionCwd, text, rawPassphraseInput: allowPassphrase ? titleInput : null, guide: base, continuedFrom, taskTitle, taskTitleLocked: inheritedTitleLocked, titleInput, startup, precreatedDag, onDagPrepared, compatApprovedDesign });
      try { return await startup.promise; }
      finally { this.startingHubSessions.delete(sessionCwd); }
    }
    let launch = workerLaunch;
    if (!launch) {
      launch = this.sessionLaunch
        ? await this.sessionLaunch(sessionKind, platform || null, explicitTier ? { tier: explicitTier } : undefined)
        : null;
    }
    checkSlot();
    if (explicitTier && !launch) {
      throw new SchedulingSessionError(`无法按指定档位「${explicitTier}」启动${SESSION_KIND_LABELS[sessionKind]}（平台模型未配置或不可用）`, { status: 400 });
    }
    if (explicitTier && launch?.tier && launch.tier !== explicitTier) {
      throw new SchedulingSessionError(`会话档位不可降级（请求 ${explicitTier}，实际 ${launch.tier}）`, { status: 400 });
    }
    if (platform && !launch) throw new SchedulingSessionError(`所选平台「${platform}」不可用于${SESSION_KIND_LABELS[sessionKind]}（未登记、只读或缺少启动命令）`, { status: 400 });
    const sessionRecordId = randomUUID();
    this.startingAcpSessions.set(sessionRecordId, {
      id: sessionRecordId,
      kind: sessionKind,
      project: projectId,
      cwd: sessionCwd,
      hub: false,
      readOnlyWorker: workerLaunch?.readOnly === true,
      workerSession: Boolean(workerLaunch),
      workerParent: workerLaunch ? workerParent : null,
    });
    const use = launch?.use || 'codex';
    const codexHost = sessionCompactHost({ use, antigravity: isAntigravityLaunch(launch), platformLabel: launch?.platform }) === 'codex';
    const baseChildEnv = { ...process.env, NO_BROWSER: process.env.NO_BROWSER || '1' };
    let env = isAntigravityLaunch(launch)
      ? prepareAntigravitySessionEnv(baseChildEnv, { home: this.userHome || process.env.HOME || homedir() })
      : baseChildEnv;
    if (codexHost) {
      try {
        if (existsSync(this.codexHomeDir) && lstatSync(this.codexHomeDir).isSymbolicLink()) throw new Error('会话专用 CODEX_HOME 不能是符号链接');
        const hasWiring = this.billionContextWiring || this.sessionPlugins?.resolveBillionContextWiring;
        const legacyHome = workerResume ? findLegacyCodexHome({ codexHomeDir: this.codexHomeDir, sessionId: workerResume }) : null;
        const targetDir = legacyHome || (hasWiring ? path.join(this.codexHomeDir, `session-${sessionRecordId}`)
          : launch?.model ? path.join(this.codexHomeDir, 'model-' + createHash('sha256').update(launch.model).digest('hex').slice(0, 24)) : this.codexHomeDir);
        const resolvedUserCodexHome = this.userCodexHome || defaultUserCodexHome(process.env, { home: this.userHome, excludeDir: this.codexHomeDir });
        // #1621：老线程 rollout 可能还留在用户主 CODEX_HOME；共享库（wiring 场景 sessionStoreDir=codexHomeDir，
        // 非 wiring 场景 targetDir 即库）缺该 rollout 时先迁入，避免 no rollout found 反复重试。
        if (workerResume && !legacyHome) {
          try { migrateUserCodexSessions({ userCodexHome: resolvedUserCodexHome, sessionStoreDir: (hasWiring ? this.codexHomeDir : targetDir), sessionId: workerResume }); }
          catch { /* 迁移失败不阻断启动；错误信息随后按不可续接/正常报错路径透出 */ }
        }
        env.CODEX_HOME = prepareSessionCodexHome({ targetDir, userCodexHome: resolvedUserCodexHome, model: launch?.model || null,
          sessionStoreDir: hasWiring && !legacyHome ? this.codexHomeDir : null });
        env.CODEX_HOME_USER = resolvedUserCodexHome;
      } catch (error) {
        this.startingAcpSessions.delete(sessionRecordId);
        throw new SchedulingSessionError(`无法准备会话专用 CODEX_HOME：${safeMessage(error)}`, { status: 500 });
      }
    }
    // Claude Code 的 ~/.claude/settings.json env 优先级高于进程 env：先把其中的 ANTHROPIC_BASE_URL 作为接线基准上游，
    // 否则 wiring 在 process.env 没有该值时回退 api.anthropic.com，--settings 层会把用户的中转改道（复审 F1）。
    if (use === 'claude' && !String(env.ANTHROPIC_BASE_URL || '').trim()) {
      const claudeSettingsEnv = readClaudeSettingsEnv(this.userHome);
      if (typeof claudeSettingsEnv.ANTHROPIC_BASE_URL === 'string' && claudeSettingsEnv.ANTHROPIC_BASE_URL.trim()) {
        env = { ...env, ANTHROPIC_BASE_URL: claudeSettingsEnv.ANTHROPIC_BASE_URL.trim() };
      }
    }
    // billion-context 接线：代理健康才注入代理环境变量；未就绪/异常一律降级原样直连，不阻塞启动（Spec §4.2）。
    let billionContextWiringInfo = await this.#resolveBillionContextWiring({
      use, antigravity: isAntigravityLaunch(launch), platformLabel: launch?.platform,
      sessionKind, sessionId: sessionRecordId, baseEnv: env, backgroundTask: Boolean(workerLaunch),
    });
    if (codexHost && billionContextWiringInfo?.wired && billionContextWiringInfo.codexConfig) {
      try { applyCodexHomeConfig(billionContextWiringInfo.codexConfig); }
      catch {
        billionContextWiringInfo = { ...billionContextWiringInfo, wired: false, degraded: true,
          degradedReason: 'Codex 专用配置写入失败，已降级直连', env: null, extraArgs: null, headers: {}, proxyConfig: null };
      }
    }
    if (billionContextWiringInfo?.pluginId === 'billion-context' && billionContextWiringInfo.wired !== true && isPlainObjectValue(billionContextWiringInfo.env)) {
      // 降级接线返回的是以本轮基础环境构造的直连环境。必须整体采用它，才能删除
      // 已关闭/不健康本地代理遗留的 /bili/ 地址；仅 merge 会把被删除的旧值带回子进程。
      env = { ...billionContextWiringInfo.env };
    } else if (billionContextWiringInfo && billionContextWiringInfo.wired === true && isPlainObjectValue(billionContextWiringInfo.env)) {
      for (const [key, value] of Object.entries(billionContextWiringInfo.env)) {
        if (value === undefined || key.startsWith('AGENT_AUTOLOOP_OWNER_KEY') || key.startsWith('AGENT_AUTOLOOP_DEVICE_TOKEN')) continue;
        env[key] = value;
      }
    } else if (billionContextWiringInfo?.wired !== true) {
      // 接线服务关闭或未注入时同样走直连。不要让父进程残留的本地 /bili/ 包装
      // 偷渡到新子进程；普通用户中转由 buildDirectEnv 原样保留。
      env = buildDirectEnv(env, sessionCompactHost({ use, antigravity: isAntigravityLaunch(launch), platformLabel: launch?.platform }));
    }
    let record;
    let nativeGuard = null;
    let child;
    let stderrTail = '';
    try {
      nativeGuard = launch?.fullAccess?.guardedNative && launch.fullAccess.enabled && !workerReceiptRepair
        ? await NativePermissionBridge.create({ directory: path.join(this.codexHomeDir, 'permission-bridges'),
          decide: params => record ? this.#decidePermission(params, record) : { outcome: 'cancelled' },
          audit: (params, key) => this.#auditPermission(record, params, { allow: true, toolKind: params?.toolCall?.kind ?? null,
            title: params?.toolCall?.title || '', command: String(params?.toolCall?.rawInput?.command || '').slice(0, 400), paths: [],
            reason: `始终允许命中（${key}）：主人在本会话已授权同类请求` }, 'policy') }) : null;
      if (nativeGuard && use === 'codex') {
        // Only our generated session hooks are trusted; no user-global hooks/config.
        env.CODEX_CONFIG = JSON.stringify({ hooks: nativeGuard.hooks, features: { hooks: true } });
        env.INITIAL_AGENT_MODE = 'read-only';
      }
      let command;
      try {
        if (use === 'codex') {
          if (this.spawnFn === spawn && !existsSync(this.adapterPath)) throw new SchedulingSessionError('找不到 Codex ACP 适配器，请先运行 npm ci', { status: 500 });
          command = [process.execPath, this.adapterPath];
          if (launch?.program) env.CODEX_PATH = prepareNativeLauncher(this.codexHomeDir, launch);
        } else if (use === 'claude') {
          if (this.spawnFn === spawn && !existsSync(this.claudeAdapterPath)) throw new SchedulingSessionError('找不到 Claude Code ACP 适配器，请先运行 npm ci', { status: 500 });
          command = [process.execPath, this.claudeAdapterPath];
          if (launch?.program) env.CLAUDE_CODE_EXECUTABLE = prepareNativeLauncher(this.codexHomeDir, launch);
        } else if (use === 'acp') {
          command = [...launch.command, ...(launch.model && !isAntigravityLaunch(launch) ? ['--model', launch.model] : [])];
        } else throw new SchedulingSessionError(`不支持的会话平台类型：${use}`, { status: 400 });
        // 会话级专用接入参数（Spec §4.3 并发会话隔离）：只在已接线时追加，避免污染直连命令行。
        if (billionContextWiringInfo?.wired === true && Array.isArray(billionContextWiringInfo.extraArgs)) {
          command.push(...billionContextWiringInfo.extraArgs.map(String));
        }
      } catch (error) { await nativeGuard?.close(); throw error; }
      const runtimeValidation = beginRuntimeValidation(launch?.runtimeValidation, this.now());
      const workerProcessGroup = Boolean(workerLaunch || nativeGuard) && process.platform !== 'win32';
      try {
        this.#checkWorkspace({
          project: projectId,
          cwd: sessionCwd,
          workerSession: Boolean(workerLaunch),
          workerParent: workerLaunch ? workerParent : null,
          workerScheduling: Boolean(workerLaunch && workerScheduling),
        });
        if (this.runtimeRoot && !workerLaunch) {
          try { captureSessionBillingSnapshot({ root: this.runtimeRoot, sessionId: sessionRecordId, platform: launch?.platform || 'unknown' }); }
          catch (error) { console.error(`[billing] 会话计费快照不可用：${error.message}`); }
        }
        child = this.spawnFn(command[0], command.slice(1), { cwd: sessionCwd, env, stdio: ['pipe', 'pipe', 'pipe'], shell: false,
          ...(workerProcessGroup ? { detached: true } : {}) });
        if (!child?.stdin || !child?.stdout || !child?.stderr) throw new SchedulingSessionError(`无法启动 ${launch?.label || 'Codex'} ACP 适配器`, { status: 500 });
        // 子进程启动失败（如 ENOENT/EACCES）会异步抛 'error'：没有监听就是未捕获异常，整个控制台进程退出（launchd 立刻拉起=所有会话被断）。
        // 只记日志不抛：流关闭后连接进 closed、initialize 以「连接已关闭」失败，走正常建会话失败分支。
        child.once?.('error', error => { console.error(`[scheduling-session] 会话宿主进程错误：${safeMessage(error)}`); });
      } catch (error) { await nativeGuard?.close(); finishRuntimeValidation(runtimeValidation, { at: this.now() }); throw error; }

      const inheritedMission = continuedFrom ? this.#readMissionSidecar(continuedFrom) : null;
      record = {
        id: sessionRecordId,
        kind: sessionKind,
        sessionId: null,
        mission: inheritedMission?.mission || null,
        missionItemsManual: Boolean(inheritedMission?.missionItemsManual),
        missionAutoContinue: { consecutiveCount: 0 },
        _missionLoaded: true,
        agent: launch ? `${launch.label} ACP` : 'Codex ACP',
        use,
        platform: launch?.platform || null,
        antigravity: isAntigravityLaunch(launch),
        platformLabel: launch?.label || 'Codex',
        // billion-context 接线现状（wired/degraded/host）与上下文占用初始值（无上报时 level:'unknown'，不编造窗口）。
        billionContextWiring: billionContextWiringInfo ? {
          wired: billionContextWiringInfo.wired === true,
          degraded: billionContextWiringInfo.degraded === true,
          host: billionContextWiringInfo.host || null,
          sessionKind: billionContextWiringInfo.sessionKind || null,
          pluginId: billionContextWiringInfo.pluginId || 'billion-context',
          installed: billionContextWiringInfo.installed === true,
          enabled: billionContextWiringInfo.enabled === true,
          ...(billionContextWiringInfo.degradedReason ? { degradedReason: billionContextWiringInfo.degradedReason } : {}),
          ...(billionContextWiringInfo.reason ? { reason: billionContextWiringInfo.reason } : {}),
        } : null,
        closeBillionContextWiring: billionContextWiringInfo?.close,
        contextUsage: null,
        model: launch?.model || null,
        runtimeValidation,
        reportedModel: null,
        tier: launch?.tier || explicitTier || null,
        explicitTier: explicitTier || null,
        fullAccess: launch?.fullAccess || null,
        nativeGuard,
        cwd: sessionCwd,
        status: 'initializing',
        project: projectId,
        writableDir: this.writableDir,
        continuedFrom,
        taskTitle,
        taskTitleLocked: Boolean(inheritedTitleLocked || workerLaunch),
        planApproved: sessionKind === 'design' && planApproved === true,
        prompt: text,
        queue: [],
        interruptRequested: false,
        stopReason: null,
        error: null,
        messages: [],
        liveText: '',
        createdAt: this.now().toISOString(),
        updatedAt: this.now().toISOString(),
        child,
        connection: null,
        promptTurn: null,
        closed: false,
        knownCalls: new Map(),
        reviewCalls: new Set(),
        workerReceiptRepair,
        readOnlyWorker: workerLaunch?.readOnly === true,
        workerSession: Boolean(workerLaunch),
        workerParent: workerLaunch ? workerParent : null,
        workerScheduling: Boolean(workerLaunch && workerScheduling),
        workerMeta: workerLaunch && workerMeta && typeof workerMeta === 'object' ? { ...workerMeta } : null,
        workerProcessGroup,
        // 决策卡状态只属于人类设计会话；续跑时接上原会话的决策卡（已选定的仍不可改）。
        decisions: sessionKind === 'design' && !workerLaunch ? (continuedFrom ? readDecisionState(this.archive?.root, continuedFrom) : createDecisionState()) : null,
        upgrade: null,
        closeAfterTurn: false,
        ...((nonSchedulingPassphrase || acpSchedulingPassphrase) ? { passphraseDag: nonSchedulingPassphrase || acpSchedulingPassphrase } : {}),
      };
      this.sessions.set(record.id, record);
      // 初始诚实值：无任何上报时 windowTokens:null / level:'unknown'，等 ACP 或 provider 回报再刷新。
      this.#setContextUsage(record, this.#contextUsageFor(record));
      if (record.mission) { try { this.#writeMissionSidecar(record); } catch { /* #persist 稍后再写 */ } }
      if (record.tier || record.explicitTier) { try { this.#writeTierSidecar(record); } catch { /* 存档目录未就绪时忽略 */ } }
    } finally {
      this.startingAcpSessions.delete(sessionRecordId);
      if (!record) await billionContextWiringInfo?.close?.();
    }
    // 续跑接上的决策卡立刻写到新会话名下：下一次续跑读的是本会话的旁车，不能等到出新卡或选定才落盘。
    if (record.decisions && continuedFrom) this.#saveDecisions(record);
    const stderrDecoder = new StringDecoder('utf8');
    const appendStderr = text => {
      if (!text) return;
      stderrTail = `${stderrTail}${text}`;
      if (stderrTail.length > 4096) {
        stderrTail = stderrTail.slice(-4096);
        const first = stderrTail.charCodeAt(0);
        if (first >= 0xDC00 && first <= 0xDFFF) stderrTail = stderrTail.slice(1);
      }
      // stdout and stderr can drain in either order during process exit.
      if (record.closed && authenticationFailure(stderrTail)) this.#recordRuntimeValidation(record, false, { message: stderrTail });
    };
    child.stderr.on?.('error', () => {});
    child.stderr.on('data', chunk => {
      appendStderr(typeof chunk === 'string' ? chunk : stderrDecoder.write(chunk));
    });
    child.stderr.on('end', () => {
      appendStderr(stderrDecoder.end());
    });

    const touch = note => { record.updatedAt = this.now().toISOString(); return note; };
    const acpClient = client({ name: 'autoloop-console' })
      .onNotification(methods.client.session.update, notification => {
        const update = notification?.params?.update || {};
        // 上下文占用只读采集（Spec §2.3 数据源 1/2）：ACP usage_update 与 Codex token_count 都从这里进。
        this.#collectAcpContextUsage(record, update);
        if (Array.isArray(record.turnUsageUpdates) && record.turnUsageUpdates.length < 64
          && (update?.usage || update?.usageMetadata || update?._meta?.usage)) {
          record.turnUsageUpdates.push({
            ...(update.usage ? { usage: update.usage } : {}),
            ...(update.usageMetadata ? { usageMetadata: update.usageMetadata } : {}),
            ...(update._meta?.usage ? { _meta: { usage: update._meta.usage } } : {}),
          });
        }
        if (update.sessionUpdate === 'session_info_update' && notification?.params?.sessionId === record.sessionId) {
          if (record.titleFromHost && !record.closed) {
            const title = semanticTaskTitle(update.title);
            if (title) this.#lockTaskTitle(record, title);
          }
          return;
        }
        touch(summarizeUpdate(update));
        { const activity = activityOf(update); if (activity) record.activity = activity; }
        if ((update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') && update.toolCallId) {
          const call = mergeCall(record.knownCalls.get(update.toolCallId), update);
          record.knownCalls.set(update.toolCallId, call);
          if (record.knownCalls.size > 500) record.knownCalls.delete(record.knownCalls.keys().next().value);
          if (update.status === 'completed') {
            if (notification?.params?.sessionId === record.sessionId) this.#recordArtifactEdits(record, call);
            this.#maybeDispatchReview(record, update.toolCallId);
          }
        }
        if (update.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
          const newMessage = record.liveTextBreak === true
            || Boolean(update.messageId && record.liveMessageId && update.messageId !== record.liveMessageId);
          let chunk = String(update.content.text ?? '');
          if (newMessage) {
            chunk = (record.liveTextBoundaryBuffer || '') + chunk;
            if (!/\S/.test(chunk)) {
              record.liveTextBoundaryBuffer = chunk;
              record.liveTextBreak = true;
              if (update.messageId) record.liveMessageId = update.messageId;
              return;
            }
            chunk = chunk.replace(/^(?:[\t ]*\r?\n)+/, '');
            record.liveTextBoundaryBuffer = '';
          }
          record.liveText = appendAgentChunk(record.liveText, chunk, { newMessage });
          record.liveTextBreak = false;
          if (update.messageId) record.liveMessageId = update.messageId;
        } else if (update.sessionUpdate === 'tool_call') {
          // 工具调用两侧的说明文字是两段 assistant 消息，聚合时要留段落边界（见 appendAgentChunk）。
          // 只认新起的 tool_call：tool_call_update 可能在一段文字流式输出中途到达，不能据此断行。
          record.liveTextBreak = true;
        }
      })
      .onNotification('_claude/sdkMessage', params => params, notification => {
        if (record.use === 'claude' && record.status === 'running' && notification?.params?.sessionId === record.sessionId) {
          record.claudeUsage?.observe(notification.params.message);
          this.#observeProviderTurnUsage(record, notification.params.message);
        }
      })
      .onNotification('codex/event/token_count', params => params, notification => {
        const params = notification?.params || {};
        if (!params.sessionId || params.sessionId === record.sessionId) {
          this.#collectAcpContextUsage(record, { sessionUpdate: 'token_count', ...params });
        }
      })
      .onRequest(methods.client.session.requestPermission, async request => {
        touch('permission');
        return { outcome: await this.#decidePermission(request?.params, record) };
      });

    const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
    const connection = acpClient.connect(stream);
    record.connection = connection;
    connection.closed.then(() => {
      void this.#closeBillionContextWiring(record);
      if (record.status === 'running' || record.status === 'initializing' || authenticationFailure(stderrTail)) this.#recordRuntimeValidation(record, false, { message: stderrTail });
      record.closed = true;
      this.#cancelPendingPermissions(record); // 进程退出后授权卡已无人接收，清掉以免界面残留失效按钮
      if (!this.sessions.has(record.id)) return;
      if (record.status !== 'closing' && record.status !== 'closed') {
        record.status = child.exitCode === 0 ? 'closed' : 'error';
        this.#persist(record);
        if (record.status === 'error' && !record.error) {
        record.error = `${record.platformLabel || 'Codex'} ACP 进程已退出`;
        const tail = stderrTail.trim();
        if (tail) console.error(`[scheduling-session] adapter stderr:\n${tail}`);
      }
        record.updatedAt = this.now().toISOString();
      }
    }).catch(() => {});

    const abortStartup = () => { record.closed = true; this.#destroyRecord(record); };
    workerSignal?.addEventListener('abort', abortStartup, { once: true });
    try {
      workerSignal?.throwIfAborted();
      const initialized = await connection.agent.request(methods.agent.initialize, {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: 'nomoto-console', title: 'NoMoTo 控制台', version: '0.1.0' },
      });
      record.agent = initialized.agentInfo?.title || initialized.agentInfo?.name || record.agent;

      let session;
      this.#checkWorkspace(record);
      this.#saveWorkspace(record);
      const hubServers = sessionKind === 'scheduling' || (workerLaunch && workerScheduling)
        ? [buildHubMcpServer(this.runtimeRoot || undefined, workerLaunch ? workerParent : record.id)] : [];
      // 调度会话仅保留 autoloop-hub（与 session-permission 矩阵一致），普通/设计会话跨宿主注入已启用用户插件。
      const pluginServers = !workerLaunch && sessionKind !== 'scheduling' ? this.#resolvePluginMcpServers(initialized.agentCapabilities, record.id) : [];
      const mcpServers = [...hubServers, ...pluginServers.filter(server => !hubServers.some(hub => hub.name === server.name))];
      const nativeMeta = buildClaudeNativeMeta({ use, nativeGuard, wired: billionContextWiringInfo?.wired === true, baseUrl: billionContextWiringInfo?.env?.ANTHROPIC_BASE_URL });
      if (workerResume) {
        if (!workerLaunch || !initialized.agentCapabilities?.loadSession) throw new SchedulingSessionError('ACP 不支持恢复原会话', { status: 503 });
        const loaded = await connection.agent.request(methods.agent.session.load, { sessionId: workerResume, cwd: sessionCwd, mcpServers, ...nativeMeta });
        session = { ...loaded, sessionId: workerResume };
      } else session = await connection.agent.request(methods.agent.session.new, {
        cwd: sessionCwd,
        mcpServers,
        ...nativeMeta,
      });
      if (!session?.sessionId) throw new SchedulingSessionError('Codex ACP 没有返回会话 ID', { status: 502 });
      record.sessionId = session.sessionId;
      if (nativeGuard && use === 'claude' && !nativeGuard.ready) throw new Error('Claude 许可桥未加载，未启用完全访问或发送提示词');
      if (nativeGuard && use === 'codex') {
        // 并发会话共用同一份用户 config（~/.codex/config.toml）里的 hooks.state 键：sessionFlags 钩子的键只按
        // 「来源+事件+序号」命名，而 trusted_hash 是本会话桥命令（含每会话 uuid 的桥文件路径）的哈希——后写入的
        // 会话会把先写入的会话顶成「未信任」。同一秒并发开局时（2026-12-31 run 103011/103012）核验会读到假阴性，
        // 退避重写并复核即可收敛；只有持续核验不过才判定失败、不发送提示词。
        let trusted = null;
        for (let attempt = 1; attempt <= 8; attempt++) {
          const listed = await connection.agent.request('_codex/hooks/list', { cwd: record.cwd });
          const hooks = listed?.hooks?.filter(hook => hook.command === nativeGuard.command || JSON.stringify(hook).includes(nativeGuard.command)) || [];
          if (!hooks.some(hook => /pre.?tool.?use/i.test(JSON.stringify(hook))) || hooks.some(hook => hook.enabled === false)) throw new Error('Codex 未加载控制台许可桥，未发送提示词');
          trusted = await connection.agent.request('_codex/hooks/trust', { cwd: record.cwd, hooks: hooks.map(hook => ({ key: hook.key, currentHash: hook.currentHash })) });
          if (trusted?.trusted === true) break;
          await new Promise(resolve => setTimeout(resolve, 100 * attempt + Math.floor(Math.random() * 100)));
        }
        if (trusted?.trusted !== true) throw new Error('Codex 许可桥未能核验，未发送提示词');
      }
      if (use === 'acp' && launch?.model) {
        await this.#verifyAcpModel(record, session, Boolean(workerResume));
      }
      // 设计会话：首个 prompt 前完成沙箱/协作模式核验，任一失败即创建失败，不降级。
      // 未放行：read-only + 原生 Plan Mode（只做规划）；已放行（主人确认计划）：workspace-write + 默认协作模式（AGENTS.md §10 落盘登记）。
      if (use !== 'codex') {
        // Claude Code / WorkBuddy 没有 Codex 的沙箱模式：设计会话 plan（只规划），普通会话 default（每次越权都问）。
        // 越出预授权范围的请求由控制台权限矩阵转成会话内决策卡，不靠平台自己的审批 UI。
        const mode = workerReceiptRepair || (sessionKind === 'design' && !record.planApproved)
          ? { configId: 'mode', modeId: 'plan' }
          : launch?.fullAccess?.supported && launch.fullAccess.enabled
            ? launch.fullAccess
            : { configId: 'mode', modeId: 'default' };
        await this.#applyPlatformMode(record, mode.modeId, mode.configId);
        if (launch?.model && use === 'claude') {
          const selected = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: 'model', value: launch.model });
          const current = selected?.configOptions?.find(option => option.id === 'model')?.currentValue;
          if (current !== launch.model) {
            // The adapter can acknowledge an exact ID as an alias; only SDK resolution proves equivalence.
            const metadata = await this.claudeModelProbe(launch.program || 'claude', { cwd: record.cwd });
            if (!metadata?.session?.sdkModels?.some(model => model.value === current && model.resolvedModel === launch.model)) {
              throw new SchedulingSessionError('所选模型未能核实，未发送提示词', { status: 502 });
            }
          }
        }
      } else if (sessionKind === 'design') {
        if (record.planApproved) await this.#applyApprovedDesign(record);
        else await this.#applyDesignGuards(record);
      } else await this.#applySandboxMode(record, sessionKind === 'normal' && !workerReceiptRepair
        ? nativeGuard ? launch.fullAccess.modeId : 'workspace-write' : 'read-only');
      workerSignal?.throwIfAborted();
      record.status = 'idle';

      const ownerTurn = Boolean(ownerMessage && !workerLaunch && !workerReceiptRepair && sessionKind !== 'scheduling');
      this.#startTaskTitle(record, titleInput);
      this.#pushMessage(record, 'user', text, ownerTurn ? { ownerMessage: true } : {});
      // 普通会话的用户输入保持逐字：分支纪律仍是首轮第一块，产物/上下文/Ponytail 纪律随后，乔哈里留在末尾作为启动上下文。
      const startupBlocks = sessionKind === 'normal' && !workerLaunch && !workerReceiptRepair ? [BRANCH_DISCIPLINE_PROMPT, ARTIFACT_OUTPUT_PROMPT, CONTEXT_ECONOMY_PROMPT] : [];
      if (ponytailMode === 'dev') startupBlocks.push(PONYTAIL_DEV_PROMPT);
      if (johariBlock) startupBlocks.push(johariBlock);
      this.#runTurn(record, text, startupBlocks, { ownerTurn });
      return toPublicSession(record);
    } catch (error) {
      this.#recordRuntimeValidation(record, false, error);
      record.status = 'error';
      record.error = formatSessionOpenError(error, { use, launch });
      await this.#destroyRecord(record);
      const openLabel = workerLaunch ? '启动中台执行任务失败' : { normal: '开启普通会话失败', scheduling: '开启调度会话失败', design: '开启会话失败（设计会话，已按只读 + Plan Mode 要求关闭）' }[sessionKind] || '开启会话失败';
      throw new SchedulingSessionError(`${openLabel}：${record.error}`, { status: 502 });
    } finally {
      workerSignal?.removeEventListener('abort', abortStartup);
    }
  }

  // §6.3 start：生成 subject、投递首个事件，返回 Hub 支持的会话视图；失败保留输入且不派生进程。
  // #92 POST 只提供数字 event id；status/runId 一律经 GET /v1/events/<id> 的 runs[0] 派生。
  // Hub 事件 detail 上限 4000 码点：完整资料（护栏、项目 AGENTS.md、契约、状态快照、上一轮结论、未收尾）
  // 落盘到运行目录 <AGENT_AUTOLOOP_HOME>/scheduling-context/，正文只放用户原话 + 一行「先读它」；以序列化后的 detail 为准截断。
  // hubState：本轮共享的一份 /v1/state（读一次给快照、上一轮执行者用），缺省时快照降级为空。
  async #hubTurnText(record, turn, text, { hubState = null } = {}) {
    const lastSummary = [...(record.messages || [])].reverse().find(message => message.role === 'agent')?.text || '';
    const subject = record.hub?.subject ?? schedulingSubject(record.id);
    // 上一轮执行者以旁车记录为准（轮次结束时记下）；旧会话没有记录时再从 /v1/state 当前页找，找不到不编造。
    const prevAgent = record.hub?.lastAgent || (hubState ? prevAgentFrom(hubState, subject) : null);
    // 护栏每轮都进资料文件：换执行者后新会话没有历史，只能靠资料重建；重启恢复的记录按项目重新生成。
    const guide = record.guide || buildSchedulingPrompt({ project: record.project, writableDir: this.writableDir, hub: true });
    const file = await buildSchedulingContext({
      root: this.runtimeRoot, sessionId: record.id, turn, attempt: this.hubScheduling?.attemptFor?.(record.id, turn) || 0, project: record.project, lastSummary, prevAgent,
      guide, userText: text, providers: this.#snapshotProviders(hubState, record.project, subject),
      // 交接段：本轮消息尚未写进转录，配出来的最后一轮就是「上一轮」。
      exchanges: exchangesFrom(record.messages, { rounds: HANDOVER_ROUNDS }),
    }).catch(() => null);
    if (this.runtimeRoot && !file) throw new SchedulingSessionError('无法保存本轮上下文资料，调度消息未派发', { status: 503 });
    const turnText = text;
    return composeTurnText({ text: turnText, trailer: contextTrailer(file), project: record.project });
  }

  // 本轮读一次 /v1/state；读不到返回 null（调用方据此降级，绝不当成「没有未收尾事项」）。
  async #readHubSnapshot() {
    if (typeof this.hubScheduling?.readState !== 'function') return null;
    try { return await this.hubScheduling.readState(); } catch { return null; }
  }

  // 规则名 → cwd：/v1/state 的 lines 不带 cwd，从运行目录 rules.json 对出（读不到返回空表，只影响排序）。
  #ruleCwds() {
    if (!this.runtimeRoot) return new Map();
    try {
      const rules = JSON.parse(readFileSync(path.join(this.runtimeRoot, 'rules.json'), 'utf8'))?.rules || [];
      return new Map(rules.filter(rule => rule?.name).map(rule => [rule.name, String(rule.cwd || '')]));
    } catch { return new Map(); }
  }

  // 状态快照的四个 provider：规则/轮次/卡片来自本轮共享的 /v1/state，DAG 读运行目录 dag-runs/*.json 的根 run（本项目）。
  // 任何一节失败只影响该行，不阻断资料落盘。
  #snapshotProviders(hubState, project = '', lane = '') {
    const root = this.runtimeRoot;
    const lines = hubState ? snapshotLinesFrom(hubState, { project, ruleCwds: this.#ruleCwds(), lane }) : { rules: [], runs: [], cards: [] };
    return {
      rules: () => lines.rules,
      runs: () => lines.runs,
      cards: () => lines.cards,
      dag: async () => {
        if (!root) return [];
        const dir = path.join(root, 'dag-runs');
        let names = [];
        // 只看最近修改的 50 份记录：dag-runs 随时间增长，每轮全量同步解析会越来越慢。
        try {
          names = readdirSync(dir).filter(n => n.endsWith('.json'))
            .map(name => { try { return { name, at: statSync(path.join(dir, name)).mtimeMs }; } catch { return null; } })
            .filter(Boolean).sort((a, b) => b.at - a.at).slice(0, 50).map(item => item.name);
        } catch { return []; }
        const rows = [];
        for (const name of names) {
          try {
            const raw = JSON.parse(readFileSync(path.join(dir, name), 'utf8'));
            if (raw.nodeId !== ROOT_NODE || !raw.runId) continue;
            if (project && raw.project && raw.project !== project) continue;
            rows.push({ at: String(raw.updatedAt || raw.createdAt || ''), text: `${raw.runId}｜${raw.planId || ''}｜${raw.status || ''}` });
          } catch { /* 单条损坏不影响其余 */ }
        }
        return rows.sort((a, b) => b.at.localeCompare(a.at)).map(row => row.text);
      },
    };
  }

  async #startHubSession({ projectId, sessionCwd, text: rawText, rawPassphraseInput = rawText, guide = '', continuedFrom, taskTitle, taskTitleLocked = Boolean(continuedFrom), titleInput, startup, precreatedDag = null, onDagPrepared = null, compatApprovedDesign = null }) {
    const file = this.runtimeRoot ? path.join(this.runtimeRoot, 'scheduling-delivery', `start-${createHash('sha256').update(projectId).digest('hex')}.json`) : null;
    let candidateId = randomUUID();
    if (file && existsSync(file)) {
      try {
        const savedId = JSON.parse(readFileSync(file, 'utf8')).id;
        if (/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(savedId)) {
          if (this.archive?.root && isHubSessionClosedOnDisk(this.archive.root, savedId)) {
            try { unlinkSync(file); } catch { /* ignore stale marker */ }
          } else {
            candidateId = savedId;
          }
        }
      } catch { /* let delivery write surface any corruption below */ }
    }
    let id = candidateId;
    if (file) {
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
        try { writeFileSync(file, JSON.stringify({ id }), { flag: 'wx', mode: 0o600 }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        id = JSON.parse(readFileSync(file, 'utf8')).id;
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new Error('投递记录格式错误');
      } catch (error) {
        throw new SchedulingSessionError(`无法保存调度会话投递记录：${safeMessage(error)}`, { status: 503 });
      }
    }
    const turn = 1;
    const workspace = { id, project: projectId, cwd: sessionCwd };
    this.#checkWorkspace(workspace);
    this.#saveWorkspace(workspace);
    startup.workspace = { ...workspace, kind: 'scheduling' };
    const nowIso = this.now().toISOString();
    const subject = schedulingSubject(id);
    const record = {
      id,
      kind: 'scheduling',
      mission: continuedFrom ? (this.#readMissionSidecar(continuedFrom)?.mission || null) : null,
      missionItemsManual: false,
      missionAutoContinue: { consecutiveCount: 0 },
      _missionLoaded: true,
      sessionId: id,
      agent: HUB_SCHEDULING_AGENT_LABEL,
      cwd: sessionCwd,
      status: 'unknown',
      turnStartedAt: nowIso,
      project: projectId,
      writableDir: null,
      continuedFrom,
      taskTitle,
      taskTitleLocked: Boolean(taskTitleLocked),
      planApproved: false,
      prompt: rawText,
      queue: [],
      interruptRequested: false,
      stopReason: null,
      error: null,
      messages: [],
      liveText: '',
      createdAt: nowIso,
      updatedAt: nowIso,
      child: null,
      connection: null,
      closed: false,
      hub: {
        sessionId: id,
        subject,
        turn,
        lastEventId: null,
        pendingMessages: [],
        pendingEventIds: [],
        reconciledRunIds: [],
        reconciledFloorRunId: 0,
        reconciledEventIds: [],
        eventStates: {},
        runId: null,
        summaryEventId: null,
        lastState: null,
      },
    };
    // #1147：投递首轮消息或建链前先把主存档 <id>.json 持久化写穿磁盘，保证新调度会话在列表立即可见。
    if (this.archive) {
      try {
        await this.archive.save({ ...record, endStatus: 'active' });
      } catch (error) {
        throw new SchedulingSessionError(`无法保存调度会话主存档：${safeMessage(error)}`, { status: 503 });
      }
    }
    const passphraseDag = precreatedDag
      ? precreatedDag
      : (rawPassphraseInput ? await this.#maybeCreateDagFromPassphrase({
        sessionId: id,
        project: projectId,
        text: rawPassphraseInput,
        compatApprovedDesign,
      }) : null);
    if (passphraseDag) record.passphraseDag = passphraseDag;
    if (typeof onDagPrepared === 'function') {
      try {
        await onDagPrepared({
          sessionId: id,
          targetSessionId: id,
          targetSessionTitle: record.taskTitle || '',
          passphraseDag,
          runId: passphraseDag?.runId || null,
          created: true,
        });
      } catch (error) {
        if (error?.dagPrecheckFailed) {
          if (file) { try { unlinkSync(file); } catch { /* ignore */ } }
          if (this.archive) {
            await this.archive.save({ ...record, status: 'closed', endStatus: 'closed', updatedAt: this.now().toISOString() }).catch(() => {});
          }
        }
        throw error;
      }
    }
    const effectiveGuide = passphraseDag ? `${guide}${passphraseContextNote(passphraseDag)}` : guide;
    const text = await this.#hubTurnText({ id, project: projectId, messages: [], guide: effectiveGuide }, turn, rawText);
    record.prompt = text;
    startup.record = record;
    this.#beginArtifactTurn(record, turn);
    let result;
    try {
      result = await this.hubScheduling.postTurn({ sessionId: id, turn, project: projectId, text });
    } catch (error) {
      const err = new SchedulingSessionError(`开启调度会话失败：${safeMessage(error)}`, { status: error.status || 502 });
      err.sessionId = id;
      err.targetSessionId = id;
      if (passphraseDag) err.passphraseDag = passphraseDag;
      if (passphraseDag?.runId) err.runId = passphraseDag.runId;
      throw err;
    }
    const eventId = numericEventId(result);
    record.hub.lastEventId = eventId;
    record.hub.pendingEventIds = eventId ? [eventId] : [];
    record.updatedAt = this.now().toISOString();
    this.sessions.set(record.id, record);
    // 先记用户消息再对账：worker 结论追加在用户消息之后，转录顺序才正确。
    this.#pushMessage(record, 'user', rawText);
    if (file) {
      try {
        await this.archive.save({ ...record, endStatus: 'active' });
        this.#persistHubState(record, { throwOnError: true });
        unlinkSync(file);
      } catch (error) {
        this.sessions.delete(record.id);
        throw new SchedulingSessionError(`会话已投递但无法保存存档，请重试原消息：${safeMessage(error)}`, { status: 503 });
      }
    }
    this.#startTaskTitle(record, titleInput);
    await this.#reconcileHubSession(record, { onlyEventId: eventId, scanPassive: false });
    return toPublicSession(record);
  }

  #canDispatchNextHubEvent(record) {
    const hub = record.hub;
    if (!hub) return false;
    const pendingEvents = hub.pendingEventIds || [];
    if (pendingEvents.length === 0) return true;
    if (pendingEvents.length >= 2) return false;
    const headEv = pendingEvents[0];
    const headState = hub.eventStates?.[headEv]?.state ?? (hub.lastEventId === headEv ? hub.lastState : null);
    return headState !== 'queued';
  }

  #canDispatchHubTurnNow(record) {
    return !(record.hub?.pendingMessages?.length) && this.#canDispatchNextHubEvent(record);
  }

  // §6.3 send：向同一 subject 发新事件；重复 id 幂等；失败保留输入，不回退 ACP。
  async #sendToHub(record, raw, { interrupt, maxPrompt = 4000, passphraseInput, precreatedDag = null, onDagPrepared = null, compatApprovedDesign = null }) {
    record.hub.pendingMessages ||= [];
    record.hub.pendingEventIds ||= [];
    record.hub.reconciledRunIds ||= [];
    record.hub.reconciledEventIds ||= [];
    record.hub.eventStates ||= {};
    const rawPassphrase = passphraseInput === undefined ? raw : String(passphraseInput ?? '').trim();
    if (interrupt) {
      // session-steer：带文本打断在 cancelRun 成功后以 turn+1 把文本 postTurn 出去；
      // 空文本保持网页版纯停止语义（只取消 run，不 post 新事件）。
      const steerText = raw ? this.#validatePrompt(raw, maxPrompt) : null;
      record.interruptRequested = true;
      const cancelledEvIds = [...(record.hub.pendingEventIds || [])];
      const cancelledRunIds = [];
      try {
        const pushRun = id => {
          const n = Number(id);
          if (Number.isSafeInteger(n) && n > 0 && !cancelledRunIds.includes(n)) cancelledRunIds.push(n);
        };
        for (const evId of cancelledEvIds) {
          let rid = record.hub.eventStates?.[evId]?.runId
            ?? (cancelledEvIds.length === 1 && evId === record.hub.lastEventId ? record.hub.runId : null);
          if (!rid) {
            const payload = await this.hubScheduling.readStatus({ eventId: evId });
            rid = readHubRun(payload)?.runId || null;
          }
          pushRun(rid);
        }
        pushRun(record.hub.passiveRunId);
        pushRun(record.hub.runId);
        if (!cancelledRunIds.length) {
          if (!record.hub.lastEventId) throw new Error('没有可用的事件 id，无法确认已打断');
          const payload = await this.hubScheduling.readStatus({ eventId: record.hub.lastEventId });
          pushRun(readHubRun(payload)?.runId || null);
        }
        if (!cancelledRunIds.length) throw new Error('取不到正在运行的 run 标识，无法确认已打断');
        record.hub.runId = cancelledRunIds.at(-1);
        for (const rid of [...cancelledRunIds].reverse()) {
          await this.hubScheduling.cancelRun(rid);
        }
      } catch (error) {
        record.interruptRequested = false;
        throw new SchedulingSessionError(`打断 Hub run 失败：${safeMessage(error)}`, { status: 502 });
      }
      for (const evId of cancelledEvIds) this.#recordReconciledHubTurn(record, { eventId: evId });
      for (const rid of cancelledRunIds) this.#recordReconciledHubTurn(record, { runId: rid });
      record.hub.pendingEventIds = [];
      record.hub.eventStates = {};
      record.hub.passiveRunId = null;
      this.#invalidateWorkerPermissions(record);
      record.interruptRequested = false;
      record.status = 'idle';
      record.stopReason = 'interrupted';
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      if (!steerText) return toPublicSession(record);
      const passphraseDag = rawPassphrase ? await this.#maybeCreateDagFromPassphrase({
        sessionId: record.id,
        project: record.project,
        text: rawPassphrase,
      }) : null;
      if (passphraseDag) record.passphraseDag = passphraseDag;
      else if (record.passphraseDag && !record.passphraseDag.ok) delete record.passphraseDag;
      // 新轮失败不记入转录、不推进轮次：文本留在客户端草稿可重试，不丢消息。
      const turn = record.hub.turn + 1;
      const hubState = await this.#readHubSnapshot();
      const steerRecord = passphraseDag
        ? { ...record, guide: `${record.guide || buildSchedulingPrompt({ project: record.project, writableDir: this.writableDir, hub: true })}${passphraseContextNote(passphraseDag)}` }
        : record;
      const messageText = await this.#hubTurnText(steerRecord, turn, steerText, { hubState });
      let result;
      try {
        this.#checkWorkspace(record);
        this.#beginArtifactTurn(record, turn);
        result = await this.hubScheduling.postTurn({ sessionId: record.hub.sessionId, turn, project: record.project, text: messageText });
      } catch (error) {
        throw new SchedulingSessionError(`发送失败：${safeMessage(error)}（内容已保留，请重试）`, { status: error.status || 502 });
      }
      const steerEventId = numericEventId(result);
      record.hub.turn = turn;
      record.hub.lastEventId = steerEventId;
      if (steerEventId && !record.hub.pendingEventIds.includes(steerEventId)) record.hub.pendingEventIds.push(steerEventId);
      record.hub.runId = null;
      record.hub.lastLiveAt = null;
      record.activity = '';
      record.liveText = '';
      record.status = 'unknown';
      record.turnStartedAt = this.now().toISOString();
      record.stopReason = null;
      this.#startTaskTitle(record, steerText);
      this.#pushMessage(record, 'user', steerText);
      await this.#reconcileHubSession(record, { onlyEventId: steerEventId, scanPassive: false });
      return toPublicSession(record);
    }
    const message = this.#validatePrompt(raw, maxPrompt);
    const passphraseDag = precreatedDag
      ? precreatedDag
      : (rawPassphrase ? await this.#maybeCreateDagFromPassphrase({
        sessionId: record.id,
        project: record.project,
        text: rawPassphrase,
        compatApprovedDesign,
      }) : null);
    if (passphraseDag) record.passphraseDag = passphraseDag;
    else if (record.passphraseDag && !record.passphraseDag.ok) delete record.passphraseDag;
    if (typeof onDagPrepared === 'function') {
      await onDagPrepared({
        sessionId: record.id,
        targetSessionId: record.id,
        targetSessionTitle: record.taskTitle || '',
        passphraseDag,
        runId: passphraseDag?.runId || null,
        created: false,
      });
    }

    // 若前序轮次已有排队未认领事件，先对账刷新一次状态；仍未腾出独立槽位时进入会话级 FIFO 队列接棒，防止中台合并事件吞回复。
    if (!this.#canDispatchHubTurnNow(record)) {
      await this.#reconcileHubSession(record, { scanPassive: false }).catch(() => {});
    }
    if (!this.#canDispatchHubTurnNow(record)) {
      this.#checkWorkspace(record);
      record.hub.pendingMessages.push({
        id: randomUUID(),
        text: message,
        rawText: rawPassphrase || message,
        passphraseDag: passphraseDag || null,
        closeoutRound: isCloseoutNudge(message),
        at: this.now().toISOString(),
      });
      record.stopReason = null;
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return toPublicSession(record);
    }

    const turn = record.hub.turn + 1;
    const hubState = await this.#readHubSnapshot();
    const turnRecord = passphraseDag
      ? { ...record, guide: `${record.guide || buildSchedulingPrompt({ project: record.project, writableDir: this.writableDir, hub: true })}${passphraseContextNote(passphraseDag)}` }
      : record;
    const messageText = await this.#hubTurnText(turnRecord, turn, message, { hubState });
    let result;
    try {
      this.#checkWorkspace(record);
      this.#beginArtifactTurn(record, turn);
      result = await this.hubScheduling.postTurn({ sessionId: record.hub.sessionId, turn, project: record.project, text: messageText });
    } catch (error) {
      // 输入保留：不记入转录、不推进轮次，让调用方/界面保留草稿可重试。
      const err = new SchedulingSessionError(`发送失败：${safeMessage(error)}（内容已保留，请重试）`, { status: error.status || 502 });
      err.sessionId = record.id;
      err.targetSessionId = record.id;
      if (passphraseDag) err.passphraseDag = passphraseDag;
      if (passphraseDag?.runId) err.runId = passphraseDag.runId;
      throw err;
    }
    const eventId = numericEventId(result);
    record.hub.turn = turn;
    record.hub.lastEventId = eventId;
    if (eventId && !record.hub.pendingEventIds.includes(eventId)) record.hub.pendingEventIds.push(eventId);
    record.hub.runId = null;
    record.hub.lastLiveAt = null;
    record.activity = '';
    record.liveText = '';
    record.status = 'unknown';
    record.turnStartedAt = this.now().toISOString();
    record.stopReason = null;
    // 收口催办触发的这一轮：回复若带【收口汇报】段，按收口汇报入转录（不推送）。
    record.closeoutRound = isCloseoutNudge(message);
    if (!record.closeoutRound) this.#startTaskTitle(record, message);
    this.#pushMessage(record, 'user', message);
    // 遗留 record.queue 项按同样 FIFO 纪律迁入或投递；投递失败则留回队首，不丢消息。
    while (record.queue.length) {
      const next = record.queue.shift();
      record.hub.pendingMessages.push({
        id: next.id || randomUUID(),
        text: next.text,
        rawText: next.text,
        passphraseDag: null,
        closeoutRound: isCloseoutNudge(next.text),
        at: next.at || this.now().toISOString(),
      });
    }
    await this.#reconcileHubSession(record, { onlyEventId: eventId, scanPassive: false });
    return toPublicSession(record);
  }

  /**
   * 手动压缩会话上下文（Spec §3）：仅普通/设计会话且空闲时可用。
   *
   * 决策全部收敛在 session-context 单一权威：调度会话 -> 400 COMPACT_NOT_APPLICABLE；
   * 已关闭 -> 409 SESSION_CLOSED；忙碌 -> 409 SESSION_BUSY；已接线 billion-context ->
   * plugin-fold（折叠指令），宿主支持 -> native（/compact），其余 -> 400 COMPACT_UNSUPPORTED。
   * 通过后复用普通发送链路开新轮执行压缩指令。
   *
   * @param {string} sessionId - 会话 id
   * @param {object} [options] - 透传给 send 的选项（如 attachments）
   * @returns {Promise<object>} { ok: true, mode, sessionId, host, prompt, contextUsage, session }
   * @throws {SchedulingSessionError|SessionContextError}
   */
  async compactSession(sessionId, options = {}) {
    const id = String(sessionId || '').trim();
    const record = this.sessions.get(id);
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    const decision = decideManualCompact({
      sessionKind: record.kind || 'scheduling',
      sessionId: id,
      busy: this.#isSessionBusy(record),
      status: record.status,
      pluginWired: record.billionContextWiring?.wired === true,
      host: sessionCompactHost(record),
      usage: isPlainObjectValue(record.contextUsage) ? record.contextUsage : null,
    });
    // 复用发送链路：空闲会话直接开新轮发送折叠指令或 /compact；send 内会再校验关闭/异常态。
    // options 只透传合法附件：外部 HTTP options 不得携带内部标记（Symbol 键无法从 JSON 构造），
    // 附件仅保留纯对象条目，非法条目直接丢弃，绝不把未信任数据注入 send()。
    const sanitizedOptions = {};
    if (Array.isArray(options?.attachments)) {
      sanitizedOptions.attachments = options.attachments.filter(item => isPlainObjectValue(item));
    }
    const session = await this.send(id, decision.prompt, { ...sanitizedOptions, [INTERNAL_COMPACT]: true });
    return {
      ok: true,
      mode: decision.mode,
      sessionId: id,
      host: decision.host,
      prompt: decision.prompt,
      contextUsage: session?.contextUsage ?? record.contextUsage ?? null,
      session,
    };
  }

  async send(id, text, { interrupt = false, attachments = [], passphraseInput, precreatedDag = null, onDagPrepared = null, compatApprovedDesign = null, gateAuto = false, ownerMessage = false, [INTERNAL_COMPACT]: internalCompact = false } = {}) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (record.hub && this.archive?.root && isHubSessionClosedOnDisk(this.archive.root, record.id)) {
      record.status = 'closed';
      record.closed = true;
      this.sessions.delete(record.id);
      throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    }
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    if (record.status === 'error') throw new SchedulingSessionError('会话处于异常状态，请关闭后重新开启', { status: 409 });
    this.#assertNotRestarting();
    const raw = String(text ?? '').trim();
    this.#ensureMissionLoaded(record);
    if (!gateAuto && record.missionAutoContinue.consecutiveCount > 0) {
      record.missionAutoContinue.consecutiveCount = 0;
      try { this.#writeMissionSidecar(record); } catch { /* 内存已重置 */ }
    }
    if (!interrupt && !(attachments && attachments.length) && !record.hub && !record.workerSession && ['normal', 'design'].includes(record.kind || 'scheduling')) {
      const switchToken = parseSwitchPlatformCommand(raw);
      if (switchToken) {
        const targetId = resolveCommandTarget(switchToken, { fallbackId: this.#fallbackPlatformInfo(record.kind)?.id || null });
        return this.switchPlatform(id, { platform: targetId });
      }
    }
    const candidatePassphrase = passphraseInput === undefined ? raw : String(passphraseInput ?? '').trim();
    // A lost HTTP response can make the sweeper resend an already accepted terminal report.
    if (record.kind === 'design' && /(?:^|\n)opt-chain:opt-[a-f0-9]{24}(?:\n|$)/.test(raw)
      && raw.includes('【跨平台优化编排结论】') && [...(record.messages || []), ...(record.queue || [])].some(message => message.text === raw)) return toPublicSession(record);
    if (!interrupt || raw) this.#checkWorkspace(record);
    let enriched = raw;
    // 100 倍设计挑战双轨回传处理：轨 A（engineeringFixes）静默吸收零出卡，轨 B（boldProposals）仅对经第 2 棒原始源码验真且通过决策卡校验的条目生成 decisions[]；
    // 迟到旧版本挑战回执（bound-digest 与当前会话版本不一致或计划已放行）按绑定 digest 归档，绝不污染新版计划或误放行。
    const optChallengeMatch = record.kind === 'design' && raw.includes('【跨平台优化编排结论】')
      ? /(?:^|\n)opt-chain:(opt-[a-f0-9]{24})(?:\n|$)/.exec(raw)
      : null;
    if (optChallengeMatch) {
      const chainId = optChallengeMatch[1];
      const boundDigest = /(?:^|\n)bound-digest:([0-9a-f]{24})(?:\n|$)/.exec(raw)?.[1] || null;
      let dualDisk = null;
      if (this.runtimeRoot) {
        const resultFile = path.join(this.runtimeRoot, 'opt-chains', `${optKey(chainId)}.result.json`);
        if (existsSync(resultFile)) {
          try { dualDisk = JSON.parse(readFileSync(resultFile, 'utf8')); } catch { dualDisk = null; }
        }
      }
      const effectiveBound = boundDigest || (typeof dualDisk?.digest === 'string' && dualDisk.digest.trim() ? dualDisk.digest.trim() : null);
      const currentMaterial = extractDesignChallengeMaterial(this.#annotateChallengeSessionView(record));
      const currentDigest = currentMaterial.digest || null;
      const wrongSession = Boolean(dualDisk?.session && dualDisk.session !== record.id);
      const isStaleVersion = Boolean(
        wrongSession
        || record.planApproved === true
        || (effectiveBound && currentDigest && effectiveBound !== currentDigest),
      );
      if (isStaleVersion) {
        record.staleChallengeReceipts = [
          ...(Array.isArray(record.staleChallengeReceipts) ? record.staleChallengeReceipts : []),
          {
            chainId,
            boundDigest: effectiveBound,
            currentDigest,
            archivedAt: this.now().toISOString(),
          },
        ].slice(-20);
        this.#persist(record);
        if (wrongSession) return toPublicSession(record);
        enriched = `【版本归档提示：以下设计挑战回执绑定旧版摘要 ${effectiveBound || '未知'}，当前会话已推进至新版 ${currentDigest || '已放行'}；已按原版本归档备查，严禁覆盖当前版本决策或自动放行计划】\n\n${enriched}`;
      } else if (dualDisk && (Array.isArray(dualDisk.engineeringFixes) || Array.isArray(dualDisk.boldProposals))) {
        const engineeringFixes = Array.isArray(dualDisk.engineeringFixes) ? dualDisk.engineeringFixes : [];
        const rawProposals = Array.isArray(dualDisk.boldProposals) ? dualDisk.boldProposals : [];
        const acceptedBoldCards = [];
        record.decisions ||= createDecisionState();
        for (const proposal of rawProposals) {
          if (!proposal || typeof proposal !== 'object') continue;
          const evidenceRef = String(proposal.evidenceRef || proposal.sourceEvidence || '').trim();
          if (proposal.verifiedBySource !== true || !evidenceRef) continue;
          const validated = validateDecision(proposal);
          if (!validated.ok) continue;
          const quality = validateCardQuality({
            title: validated.decision.question,
            background: validated.decision.impact,
            reason: validated.decision.reason,
            options: validated.decision.options,
            recommendation: validated.decision.recommendation,
            recommendationReason: validated.decision.reason,
          });
          if (!quality.ok) continue;
          const existingCard = record.decisions.decisions[validated.decision.id];
          if (existingCard?.status === 'chosen') continue;
          delete record.decisions.rejected[validated.decision.id];
          if (!existingCard) record.decisions.order.push(validated.decision.id);
          record.decisions.decisions[validated.decision.id] = {
            ...validated.decision,
            status: 'pending',
            chosen: null,
            createdAt: existingCard?.createdAt || this.now().toISOString(),
          };
          acceptedBoldCards.push(validated.decision.id);
        }
        if (acceptedBoldCards.length) this.#saveDecisions(record);
        record.lastDualTrackChallenge = {
          chainId,
          boundDigest: effectiveBound || currentDigest,
          phase: dualDisk.phase || currentMaterial.phase || 'plan',
          engineeringFixes,
          boldProposals: acceptedBoldCards,
          receivedAt: this.now().toISOString(),
        };
        this.#persist(record);
      }
    }
    // 附件清单不占用户正文额度：数量不限时清单随文件数增长（内联正文另有总预算），上限 = 正文额度 + 清单长度。
    let attachmentChars = 0;
    if (!interrupt && attachments.length) {
      if (!this.runtimeRoot) throw new SchedulingSessionError('会话附件存储不可用', { status: 500 });
      if (raw.length > ATTACHMENT_TEXT_LIMIT) throw new SchedulingSessionError(`发送内容不能超过 ${ATTACHMENT_TEXT_LIMIT} 字（当前 ${raw.length} 字）`);
      const manifest = attachmentPrompt(saveSessionAttachments(this.runtimeRoot, id, attachments));
      attachmentChars = manifest.length + 2;
      enriched = `${raw}

${manifest}`;
    }
    const promptLimit = attachments.length && !interrupt ? ATTACHMENT_TEXT_LIMIT + attachmentChars : 4000;
    // B4 空上下文守卫：只拦「继续/已解决」这类续接话术，且仅当确实没有可续接的东西——
    // 转录里没有 worker 结论、首轮 run 不在进行中、Hub 同事项也没有未收尾卡片。
    // 先比正则再读 Hub（不是续接话术不花一次请求）；读 Hub 失败按「有上下文」放行，宁可放过不误拦。
    if (record.hub && !['closing', 'closed'].includes(record.status) && isBareContinuation(enriched)) {
      const hasAgentTurn = (record.messages || []).some(m => m.role === 'agent');
      const runActive = ['running', 'unknown'].includes(record.status);
      if (!hasAgentTurn && !runActive) {
        const hubState = await this.#readHubSnapshot();
        const hasHubOpen = hubState === null || hasOpenCardsFor(hubState, record.hub.subject);
        if (!hasHubOpen) {
          this.#pushMessage(record, 'user', raw);
          this.#pushMessage(record, 'agent', '没有可续接的上下文：这一轮还没有 worker 结论，也没有未收尾事项。请说明要继续哪件事（贴任务名/卡片号/需求一句话），我再发事件。');
          this.#persist(record);
          return toPublicSession(record);
        }
      }
    }
    // 设计会话拒绝斜杠命令（至少 /plan 必须拦截），防止借命令切换模式；排队与打断入口同样在此统一拦截。
    // 唯一豁免：compactSession 注入的内部 Symbol 标记（原生 /compact 折叠轮），外部 options 无法伪造。
    if ((record.kind || 'scheduling') === 'design' && raw.startsWith('/') && internalCompact !== true) {
      throw new SchedulingSessionError('设计会话不接受斜杠命令（防止切换模式），请用自然语言描述需求', { status: 400 });
    }
    // design:decision-pick-by-word 口头回答：主人在会话里直接说选哪个，等同点卡；记录后把说明附在这条消息后面回写。
    if ((record.kind || 'scheduling') === 'design' && !interrupt && raw) {
      const chosen = [];
      for (const pick of matchSpokenChoices(record.decisions, raw)) {
        try { chosen.push(pickOption(record.decisions, pick.id, pick.option, { by: '主人', source: 'word', now: this.now })); } catch { /* 已选定或已撤下：按普通消息处理 */ }
      }
      if (chosen.length) {
        this.#saveDecisions(record);
        enriched = `${enriched}\n\n${spokenNote(chosen)}`;
      }
    }
    if (record.hub) {
      if (record.hubSending) throw new SchedulingSessionError('上一条消息正在发送，请稍后重试', { status: 409 });
      record.hubSending = true;
      try { return await this.#sendToHub(record, enriched, { interrupt, maxPrompt: promptLimit, passphraseInput: candidatePassphrase, precreatedDag, onDagPrepared, compatApprovedDesign }); }
      finally { record.hubSending = false; }
    }
    const applyNonHubPassphrase = async () => {
      if (record.workerSession || !candidatePassphrase) return null;
      const recordKind = record.kind || 'scheduling';
      if (recordKind === 'scheduling') {
        const passphraseDag = precreatedDag
          ? precreatedDag
          : await this.#maybeCreateDagFromPassphrase({
            sessionId: record.id,
            project: record.project,
            text: candidatePassphrase,
            compatApprovedDesign,
          });
        if (passphraseDag) record.passphraseDag = passphraseDag;
        else if (record.passphraseDag && !record.passphraseDag.ok) delete record.passphraseDag;
        if (typeof onDagPrepared === 'function') {
          await onDagPrepared({
            sessionId: record.id,
            targetSessionId: record.id,
            targetSessionTitle: record.taskTitle || '',
            passphraseDag,
            runId: passphraseDag?.runId || null,
            created: false,
          });
        }
        return passphraseDag;
      }
      if (parseDispatchPassphrase(candidatePassphrase).isPassphraseCandidate) {
        record.passphraseDag = {
          ok: false,
          created: false,
          code: 'NON_SCHEDULING_SESSION',
          reason: `非调度会话（${SESSION_KIND_LABELS[recordKind]}）不构成口令执行授权，未自动创建 DAG`,
        };
      } else if (record.passphraseDag && !record.passphraseDag.ok) {
        delete record.passphraseDag;
      }
      return null;
    };
    if (interrupt && record.status === 'initializing') {
      throw new SchedulingSessionError('会话初始化中，请稍候再试（打断只在运行中可用）', { status: 409 });
    }
    const precheckedText = interrupt && record.status !== 'idle'
      ? (raw ? this.#validatePrompt(raw) : null)
      : this.#validatePrompt(enriched, promptLimit);
    if (record.status !== 'idle' && precheckedText && record.queue.length >= 10) {
      throw new SchedulingSessionError('排队消息过多（最多 10 条），请等本轮结束', { status: 429 });
    }
    const passphraseDag = precheckedText ? await applyNonHubPassphrase() : null;
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    if (record.status === 'error') throw new SchedulingSessionError('会话处于异常状态，请关闭后重新开启', { status: 409 });
    if (record.status === 'idle') {
      const message = this.#validatePrompt(enriched, promptLimit);
      const turnMessage = passphraseDag ? `${message}${passphraseContextNote(passphraseDag)}` : message;
      const ownerTurn = Boolean(ownerMessage && !isCloseoutNudge(raw));
      if (!isCloseoutNudge(raw)) this.#startTaskTitle(record, raw);
      if (!internalCompact && shouldAutoCompactWorker(record)) {
        record.lastAutoCompactUsedTokens = Number(record.contextUsage.usedTokens);
        // 把真实跟进消息排在队首，先跑一次原生 /compact，结束后由 #drainQueue 立即续跑（避免重复写入用户消息）。
        record.queue.unshift({ id: randomUUID(), text: message, ...(passphraseDag ? { promptNote: passphraseContextNote(passphraseDag) } : {}), ownerMessage: ownerTurn, at: this.now().toISOString() });
        this.#runTurn(record, '/compact', [], { ownerTurn: false });
        return toPublicSession(record);
      }
      this.#pushMessage(record, 'user', message, ownerTurn ? { ownerMessage: true } : {});
      this.#runTurn(record, turnMessage, [], { ownerTurn });
      return toPublicSession(record);
    }
    // 运行中/初始化中：与 Codex 输入体验一致——默认排队跟进，interrupt 取消当前轮。
    if (interrupt) {
      if (record.status === 'initializing') throw new SchedulingSessionError('会话初始化中，请稍候再试（打断只在运行中可用）', { status: 409 });
      // session-steer：App「打断」= 打断当前轮并把输入框文字作为新一轮立即发出。
      // 带文本时插到队首：cancel 引发的旧轮按 interrupted 收尾后，finish 按 settleMs
      // 延迟 drain 队列，复用 #runTurn 开新轮（与既有队列/settleMs 纪律一致，不另起路径）。
      // 空文本保持网页版纯停止语义：不读取文本（草稿留在客户端），不动队列。
      const steerText = raw ? this.#validatePrompt(raw) : null;
      if (steerText && record.queue.length >= 10) throw new SchedulingSessionError('排队消息过多（最多 10 条），请等本轮结束', { status: 429 });
      const promptNote = passphraseDag ? passphraseContextNote(passphraseDag) : '';
      if (steerText) record.queue.unshift({ id: randomUUID(), text: steerText, ...(promptNote ? { promptNote } : {}), ownerMessage: Boolean(ownerMessage && !isCloseoutNudge(steerText)), at: this.now().toISOString() });
      record.interruptRequested = true; // cancel 引发的 prompt 拒绝按中断收尾，不算错误
      record.updatedAt = this.now().toISOString();
      this.#cancelPendingPermissions(record);
      await acpCloseRequest(record.connection, methods.agent.session.cancel, record.sessionId); // 连接断开或对端静默时由 promptTurn 收尾
      return toPublicSession(record);
    }
    const message = this.#validatePrompt(enriched, promptLimit);
    const pendingMessages = record.queue.length;
    if (pendingMessages >= 10) throw new SchedulingSessionError('排队消息过多（最多 10 条），请等本轮结束', { status: 429 });
    const promptNote = passphraseDag ? passphraseContextNote(passphraseDag) : '';
    record.queue.push({ id: randomUUID(), text: message, ...(promptNote ? { promptNote } : {}), ownerMessage: Boolean(ownerMessage && !isCloseoutNudge(message)), at: this.now().toISOString() });
    record.updatedAt = this.now().toISOString();
    return toPublicSession(record);
  }

  async updateQueued(id, itemId, text) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    const targetQueue = record.hub ? (record.hub.pendingMessages ||= []) : record.queue;
    const item = targetQueue.find(entry => entry.id === String(itemId || ''));
    if (!item) throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
    const next = this.#validatePrompt(String(text ?? '').trim());
    if ((record.kind || 'scheduling') === 'design' && next.startsWith('/')) {
      throw new SchedulingSessionError('设计会话不接受斜杠命令（防止切换模式），请用自然语言描述需求', { status: 400 });
    }
    item.text = next;
    if (record.hub) {
      item.rawText = next;
      item.closeoutRound = isCloseoutNudge(next);
    }
    item.at = this.now().toISOString();
    record.updatedAt = this.now().toISOString();
    if (record.hub) this.#persist(record);
    return toPublicSession(record);
  }

  async moveQueued(id, itemId, direction) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    const targetQueue = record.hub ? (record.hub.pendingMessages ||= []) : record.queue;
    const index = targetQueue.findIndex(entry => entry.id === String(itemId || ''));
    if (index === -1) throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
    const delta = direction === 'up' ? -1 : direction === 'down' ? 1 : null;
    if (delta === null) throw new SchedulingSessionError('方向无效（只支持 up/down）', { status: 400 });
    const target = index + delta;
    if (target >= 0 && target < targetQueue.length) [targetQueue[index], targetQueue[target]] = [targetQueue[target], targetQueue[index]];
    record.updatedAt = this.now().toISOString();
    if (record.hub) this.#persist(record);
    return toPublicSession(record);
  }

  async clearQueued(id) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    record.queue = record.queue.filter(item => item.system);
    if (record.hub) record.hub.pendingMessages = [];
    record.updatedAt = this.now().toISOString();
    if (record.hub) this.#persist(record);
    return toPublicSession(record);
  }

  async removeQueued(id, itemId) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    const targetQueue = record.hub ? (record.hub.pendingMessages ||= []) : record.queue;
    const index = targetQueue.findIndex(item => item !== null && item.id === String(itemId || ''));
    if (index === -1) throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
    targetQueue.splice(index, 1);
    record.updatedAt = this.now().toISOString();
    if (record.hub) this.#persist(record);
    return toPublicSession(record);
  }

  async steerQueued(id, itemId) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
    // 与 send(interrupt) 同一套状态前置校验：必须先拦下，避免消息已从队列摘除但发送被拒而丢失
    if (record.status === 'initializing') throw new SchedulingSessionError('会话初始化中，请稍候再试', { status: 409 });
    if (record.status === 'error') throw new SchedulingSessionError('会话处于异常状态，请关闭后重新开启', { status: 409 });
    if (record.hub) {
      const hubQueue = (record.hub.pendingMessages ||= []);
      const hIndex = hubQueue.findIndex(item => item.id === String(itemId || ''));
      if (hIndex === -1) throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
      this.#checkWorkspace(record);
      const [item] = hubQueue.splice(hIndex, 1);
      hubQueue.unshift(item);
      if (record.stopReason === 'interrupted') record.stopReason = null;
      record.updatedAt = this.now().toISOString();
      if (!this.#canDispatchNextHubEvent(record)) {
        await this.#reconcileHubSession(record, { scanPassive: false }).catch(() => {});
      } else {
        await this.#drainHubPendingMessages(record);
      }
      this.#persist(record);
      return { ...toPublicSession(record), steered: hubQueue.includes(item) ? 'queued' : 'started' };
    }
    const index = record.queue.findIndex(item => item.id === String(itemId || ''));
    if (index === -1) throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
    this.#checkWorkspace(record);
    const [item] = record.queue.splice(index, 1);
    record.updatedAt = this.now().toISOString();
    // agy acp 不实现 _session/steering（-32601）；按官方 ACP 文档，运行中再发 session/prompt 即引导当前轮
    if (record.status === 'running' && record.connection?.agent && record.antigravity) {
      this.#steerAntigravity(record, item);
      return { ...toPublicSession(record), steered: 'injected' };
    }
    // 原生 _session/steering（codex-acp 2.6）：运行中把消息注入当前轮，agent 立即看到，不打断、不新开轮
    if (record.status === 'running' && record.connection?.agent) {
      try {
        await record.connection.agent.request('_session/steering', { sessionId: record.sessionId, prompt: [{ type: 'text', text: item.text }] });
        // 与 drain 路径对齐：steered 消息进转录并写穿存档，会话界面与续跑留档不断档
        this.#pushMessage(record, 'user', item.text);
        this.#persist(record);
        return { ...toPublicSession(record), steered: 'injected' };
      } catch (error) {
        // 轮次恰好结束 / 适配器不支持 steering：退回队首路径，等当前轮收尾后自动续跑（finish 内 drain）
        if (!/no active turn to steer|method not found/i.test(String(error?.message || error))) {
          // 恢复队列项再报错：消息不能丢（传输层失败时适配器可能已收到，重试由用户决定）
          record.queue.unshift(item);
          throw new SchedulingSessionError(`steer in 失败：${safeMessage(error)}`, { status: 502 });
        }
      }
    }
    // settle 窗口内（打断后定时器未到期）steer 立即开轮是有意取舍：steer 的语义就是"马上送达"，
    // 残余风险（适配器仍在取消中）由 finish 的 error 分支兜底为用户可见的错误态
    record.queue.unshift(item); // 保留原 id：运行中回退时前端旧 id 仍有效
    this.#drainQueue(record);
    return { ...toPublicSession(record), steered: record.queue.includes(item) ? 'queued' : 'started' };
  }

  // 运行中追加 session/prompt：立即上送立即返回，不等确认（体验同原生 steering）。
  // 请求登记到 steerPrompts，本轮收尾前一并等完；被拒（agy 不接收/连接断开）时撤回转录、原 id 放回队首。
  #steerAntigravity(record, item) {
    this.#pushMessage(record, 'user', item.text);
    const message = record.messages.at(-1);
    const settled = record.connection.agent.request(methods.agent.session.prompt, { sessionId: record.sessionId, prompt: [{ type: 'text', text: item.text }] })
      .catch(error => {
        // 同步执行于本轮收尾的 drain 之前：退回的消息排在队首，本轮结束后第一个发出
        if (!record.closed) {
          record.messages = record.messages.filter(entry => entry !== message);
          if (!record.queue.includes(item)) record.queue.unshift(item);
          record.updatedAt = this.now().toISOString();
          this.#persist(record);
        }
        console.error(`[steer] Antigravity 未接收引导，已退回队列：${safeMessage(error)}`);
        throw error;
      });
    settled.catch(() => {});
    (record.steerPrompts ||= []).push(settled);
  }

  // 产物查询兼容实时活跃会话与已关闭归档会话：已关闭会话只暴露其显式登记产物（artifacts=[] 不扫共享目录）。
  async #resolveArtifactSession(id) {
    const sid = String(id || '');
    const live = this.sessions.get(sid);
    if (live) return live;
    if (!this.archive) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    let archived;
    try { archived = await this.archive.read(sid); }
    catch { throw new SchedulingSessionError('调度会话不存在', { status: 404 }); }
    const savedArtifacts = Array.isArray(archived.artifacts) ? archived.artifacts : [];
    let cwd = null;
    if (this.archive.root) {
      try {
        const binding = JSON.parse(readFileSync(path.join(this.archive.root, `${archived.id}.workspace.json`), 'utf8'));
        if (binding?.cwd && binding.project === archived.project && statSync(binding.cwd).isDirectory()) {
          cwd = realpathSync(binding.cwd);
        }
      } catch { /* 无绑定旁车或不可读时退回 archived.project */ }
    }
    if (!cwd && archived.project && path.isAbsolute(archived.project)) {
      try {
        if (statSync(archived.project).isDirectory()) cwd = realpathSync(archived.project);
      } catch { cwd = null; }
    }
    if (!cwd) {
      const hasSaved = savedArtifacts.length > 0
        || listExplicitSessionArtifacts({ root: this.runtimeRoot, sessionId: archived.id, cwd: null, maxFiles: 1 }).length > 0;
      if (!hasSaved) throw new SchedulingSessionError('产物目录不可读：已归档会话工作目录不可用', { status: 404 });
      return { id: archived.id, cwd: null, createdAt: archived.createdAt, startedAt: archived.createdAt, artifacts: savedArtifacts, archived: true };
    }
    return { id: archived.id, cwd, createdAt: archived.createdAt, startedAt: archived.createdAt, artifacts: savedArtifacts, archived: true };
  }

  async listSessionArtifacts(id) {
    const record = await this.#resolveArtifactSession(id);
    if (record.archived === true) {
      const cwdReady = Boolean(record.cwd) && (() => {
        try { return statSync(record.cwd).isDirectory(); } catch { return false; }
      })();
      const existing = cwdReady
        ? resolveSessionArtifacts({ session: this.#artifactView(record), root: this.runtimeRoot, maxFiles: Number.POSITIVE_INFINITY })
        : [];
      const existingPaths = new Set(existing.map(item => item.path));
      const fallbackExplicit = listExplicitSessionArtifacts({ root: this.runtimeRoot, sessionId: record.id, cwd: null, maxFiles: Number.POSITIVE_INFINITY });
      const candidates = new Map();
      for (const entry of Array.isArray(record.artifacts) ? record.artifacts : []) {
        const key = String(entry?.path || '').replace(/\\/g, '/');
        if (key && !existingPaths.has(key) && isSafeArchivedArtifactPath(key)) candidates.set(key, entry);
      }
      for (const entry of fallbackExplicit) {
        const key = String(entry?.path || '').replace(/\\/g, '/');
        if (key && !existingPaths.has(key) && isSafeArchivedArtifactPath(key)) {
          candidates.set(key, { ...candidates.get(key), ...entry, explicit: true });
        }
      }
      const missing = [...candidates.entries()].map(([key, entry]) => ({
        ...entry,
        path: key,
        name: entry.name || path.basename(key),
        size: Number.isFinite(Number(entry.size)) && Number(entry.size) >= 0 ? Math.trunc(Number(entry.size)) : 0,
        at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : (record.createdAt || new Date(0).toISOString()),
        ...(Number.isInteger(entry.turn) && entry.turn > 0 ? { turn: entry.turn } : {}),
        overDownloadLimit: Number(entry.size) > MAX_DOWNLOAD_BYTES,
        missing: true,
      }));
      return [...existing, ...missing].sort(compareArtifacts).slice(0, MAX_FILES);
    }
    try {
      if (!record.cwd || !statSync(record.cwd).isDirectory()) throw new Error('工作目录不存在');
      // 归属口径（主人 2026-12-09 定 + #864 显式登记通道）：合并本会话轮次快照差与按 sessionId 显式登记的产物。
      return resolveSessionArtifacts({ session: this.#artifactView(record), root: this.runtimeRoot });
    } catch (error) {
      throw new SchedulingSessionError(`产物目录不可读：${safeMessage(error)}`, { status: 404 });
    }
  }

  #artifactView(record) {
    if (Array.isArray(record.artifacts)) return record;
    // 首轮未收尾或旧会话缺快照时，仅对独占目录使用 mtime 回退。
    for (const other of this.sessions.values()) {
      if (other.id !== record.id && other.cwd === record.cwd) return { ...record, artifacts: [] };
    }
    return record;
  }

  // 投递目标解析：沿续跑链找到「当前仍存活」的同项目调度会话。
  // 内存活动状态优先于磁盘 endStatus；无运行目录时退化为纯内存链遍历（不臆造磁盘事实）。
  resolveDeliverySession(sessionId, { project = null, kind = 'scheduling' } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { sessionId: null, resolved: false, reason: 'not_found' };
    const sameProj = (a, b) => {
      if (a === null || a === undefined || b === null || b === undefined) return true;
      const na = String(a).trim() ? path.resolve(String(a).trim().replace(/[/\\]+$/, '')) : '';
      const nb = String(b).trim() ? path.resolve(String(b).trim().replace(/[/\\]+$/, '')) : '';
      return !na || !nb || na === nb;
    };
    const base = (!this.home || !isArchiveId(sid))
      ? this.#resolveDeliveryInMemory(sid, { project, kind })
      : resolveContinuationChain(this.home, sid, {
        project,
        kind,
        isLive: id => {
          const live = this.sessions.get(String(id || '').trim());
          return Boolean(live) && !live.closed && live.status !== 'closed';
        },
        getSession: id => {
          const live = this.sessions.get(String(id || '').trim());
          if (!live) return null;
          return {
            id: live.id,
            project: live.project,
            kind: live.kind || 'scheduling',
            status: live.status,
            continuedTo: live.continuedTo || null,
            continuedFrom: live.continuedFrom || null,
          };
        },
      });
    if (base?.crossProject === true || base?.reason === 'cross_project') return base;
    if (!base || base.reason !== 'ok' || !base.sessionId) {
      // 内存兜底：旧档缺失或尚未写盘，但内存中已有 live 后继携带 continuedFrom === sid
      const memFallback = this.#resolveDeliveryInMemory(sid, { project, kind });
      if (memFallback?.crossProject === true || memFallback?.reason === 'cross_project') return memFallback;
      if (memFallback?.reason === 'ok' && memFallback.sessionId) {
        return this.#followDeliveryChainTail(memFallback, { project, sameProj });
      }
      return base;
    }
    return this.#followDeliveryChainTail(base, { project, sameProj });
  }

  // #1381 后台唤醒前确保目标调度会话在活动表且带 .hub.json 旁车（不向不可见/已关闭/跨项目会话投递）。
  ensureHubSessionForWake(sessionId, { project = null } = {}) {
    const sid = String(sessionId || '').trim();
    if (!sid) return { ok: false, reason: 'not_found', sessionId: null };
    const sameProj = (a, b) => {
      if (a === null || a === undefined || b === null || b === undefined) return true;
      const na = String(a).trim() ? path.resolve(String(a).trim().replace(/[/\\]+$/, '')) : '';
      const nb = String(b).trim() ? path.resolve(String(b).trim().replace(/[/\\]+$/, '')) : '';
      return !na || !nb || na === nb;
    };
    const chain = (this.home && isArchiveId(sid))
      ? resolveContinuationChain(this.home, sid, {
        project,
        kind: 'scheduling',
        isLive: id => {
          const live = this.sessions.get(String(id || '').trim());
          if (!live) return undefined;
          return !live.closed && live.status !== 'closed';
        },
        getSession: id => {
          const live = this.sessions.get(String(id || '').trim());
          if (!live) return null;
          return {
            id: live.id,
            project: live.project,
            kind: live.kind || 'scheduling',
            status: live.status,
            continuedTo: live.continuedTo || null,
            continuedFrom: live.continuedFrom || null,
          };
        },
      })
      : this.#resolveDeliveryInMemory(sid, { project, kind: 'scheduling' });
    if (chain?.crossProject === true || chain?.reason === 'cross_project') {
      return { ok: false, reason: 'cross_project', sessionId: null };
    }
    if (!chain || chain.reason !== 'ok' || !chain.sessionId) {
      return { ok: false, reason: chain?.reason || 'not_found', sessionId: null };
    }
    const targetId = chain.sessionId;
    const continuedFrom = targetId !== sid ? sid : null;
    const existing = this.sessions.get(targetId);
    if (existing) {
      if (existing.closed || existing.status === 'closed') return { ok: false, reason: 'session_closed', sessionId: null };
      if (project && existing.project && !sameProj(existing.project, project)) return { ok: false, reason: 'cross_project', sessionId: null };
      if (existing.hub && this.archive?.root && !hasHubShape(this.#readHubState(targetId))) {
        if (existing.hub.lastEventId === 0) this.#writeOrphanHubBaseline(existing);
        else this.#persistHubState(existing);
      }
      return { ok: true, sessionId: existing.id, continuedFrom, adopted: false };
    }
    if (!this.archive?.root || !isArchiveId(targetId)) {
      return { ok: false, reason: 'not_found', sessionId: null };
    }
    let item;
    try { item = JSON.parse(readFileSync(path.join(this.archive.root, `${targetId}.json`), 'utf8')); }
    catch { return { ok: false, reason: 'not_found', sessionId: null }; }
    if (!item || (item.kind || 'scheduling') !== 'scheduling') return { ok: false, reason: 'not_found', sessionId: null };
    if (item.endStatus !== 'active') return { ok: false, reason: 'session_closed', sessionId: null };
    if (project && item.project && !sameProj(item.project, project)) return { ok: false, reason: 'cross_project', sessionId: null };
    let hub = this.#readHubState(targetId);
    if (hub?.closed === true) return { ok: false, reason: 'session_closed', sessionId: null };
    const missingSidecar = !hasHubShape(hub);
    if (missingSidecar) hub = { sessionId: targetId, subject: schedulingSubject(targetId), turn: 1, lastEventId: 0, runId: null };
    let sessionCwd;
    try { sessionCwd = this.#archivedWorkspace(item); }
    catch { sessionCwd = item.project || this.cwd; }
    const nowIso = this.now().toISOString();
    const savedMission = this.#readMissionSidecar(targetId);
    const record = {
      id: targetId,
      kind: 'scheduling',
      mission: savedMission?.mission || null,
      missionItemsManual: Boolean(savedMission?.missionItemsManual),
      missionAutoContinue: { consecutiveCount: savedMission?.missionAutoContinue?.consecutiveCount || 0 },
      _missionLoaded: true,
      sessionId: targetId,
      agent: HUB_SCHEDULING_AGENT_LABEL,
      cwd: sessionCwd,
      status: 'idle',
      project: item.project || project || '未识别',
      writableDir: null,
      continuedFrom: item.continuedFrom || null,
      continuedTo: item.continuedTo || null,
      prompt: item.prompt || '',
      taskTitle: archivedTaskTitle(item),
      taskTitleLocked: item.taskTitleLocked !== false,
      queue: [],
      interruptRequested: false,
      stopReason: null,
      error: null,
      messages: Array.isArray(item.messages) ? item.messages.map(message => ({ ...message })) : [],
      _historyIncomplete: true,
      ...(Array.isArray(item.artifacts) && item.artifacts.length ? { artifacts: item.artifacts.map(entry => ({ ...entry })) } : {}),
      liveText: '',
      createdAt: item.createdAt || nowIso,
      updatedAt: nowIso,
      child: null,
      connection: null,
      closed: false,
      hub: {
        sessionId: targetId,
        subject: hub.subject || schedulingSubject(targetId),
        turn: Number.isInteger(hub.turn) && hub.turn > 0 ? hub.turn : 1,
        lastEventId: Number.isSafeInteger(hub.lastEventId) ? hub.lastEventId : 0,
        pendingMessages: Array.isArray(hub.pendingMessages) ? hub.pendingMessages.filter(e => e && typeof e.text === 'string' && e.text.trim()) : [],
        pendingEventIds: Array.isArray(hub.pendingEventIds) ? hub.pendingEventIds.filter(n => Number.isSafeInteger(n) && n > 0) : [],
        reconciledRunIds: Array.isArray(hub.reconciledRunIds) ? hub.reconciledRunIds.filter(n => Number.isSafeInteger(n) && n > 0) : [],
        reconciledFloorRunId: Number.isSafeInteger(hub.reconciledFloorRunId) && hub.reconciledFloorRunId > 0 ? hub.reconciledFloorRunId : 0,
        reconciledEventIds: Array.isArray(hub.reconciledEventIds) ? hub.reconciledEventIds.filter(n => Number.isSafeInteger(n) && n > 0) : [],
        eventStates: {},
        runId: hub.runId ?? null,
        summaryEventId: Number.isInteger(hub.summaryEventId) ? hub.summaryEventId : null,
        lastAgent: typeof hub.lastAgent === 'string' && hub.lastAgent ? hub.lastAgent : null,
        lastState: null,
      },
    };
    try { this.#saveWorkspace(record); } catch { /* 保留默认 cwd，不阻断孤儿接管 */ }
    this.sessions.set(record.id, record);
    if (missingSidecar) this.#writeOrphanHubBaseline(record);
    this.#persist(record);
    return { ok: true, sessionId: record.id, continuedFrom, adopted: true };
  }

  // 投递落在续跑链「最新」存活节点：已解析节点若还有存活的同项目后继，沿 continuedTo
  // 继续追到链尾，避免 worker 结论落进已被续跑的旧会话。
  #followDeliveryChainTail(base, { project = null, sameProj = null } = {}) {
    const checkSameProj = sameProj || ((a, b) => {
      if (a === null || a === undefined || b === null || b === undefined) return true;
      const na = String(a).trim() ? path.resolve(String(a).trim().replace(/[/\\]+$/, '')) : '';
      const nb = String(b).trim() ? path.resolve(String(b).trim().replace(/[/\\]+$/, '')) : '';
      return !na || !nb || na === nb;
    });
    let currentId = base.sessionId;
    let hops = Number.isInteger(base.hops) ? base.hops : 0;
    const visited = new Set([currentId]);
    while (hops < 16) {
      const nextId = this.#deliverySuccessorId(currentId);
      if (!nextId || visited.has(nextId)) break;
      const next = this.sessions.get(nextId);
      if (!next || next.closed || next.status === 'closed') break;
      if (project !== null && project !== undefined && next.project && !checkSameProj(next.project, project)) {
        return { sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' };
      }
      visited.add(nextId);
      currentId = nextId;
      hops += 1;
    }
    if (currentId === base.sessionId) return base;
    return { ...base, sessionId: currentId, followed: true, hops };
  }

  // 链尾后继查找：内存 continuedTo 优先，其次内存 continuedFrom 反查与存档写穿指针；缺失/损坏按无后继处理。
  #deliverySuccessorId(id) {
    const key = String(id || '').trim();
    if (!isArchiveId(key)) return null;
    const fromMemory = String(this.sessions.get(key)?.continuedTo || '').trim();
    if (fromMemory && isArchiveId(fromMemory)) return fromMemory;
    let memMatch = null;
    for (const candidate of this.sessions.values()) {
      if (candidate?.continuedFrom === key && candidate.id !== key) {
        if (!memMatch || String(candidate.updatedAt || '') > String(memMatch.updatedAt || '')) memMatch = candidate;
      }
    }
    if (memMatch?.id && isArchiveId(memMatch.id)) return memMatch.id;
    if (this.archive?.root) {
      try {
        const record = JSON.parse(readFileSync(path.join(this.archive.root, `${key}.json`), 'utf8'));
        const onDisk = String(record?.continuedTo || '').trim();
        if (onDisk && isArchiveId(onDisk)) return onDisk;
      } catch { /* 存档缺失或损坏：按无后继处理 */ }
    }
    return null;
  }

  // 无存档目录时的内存链遍历：continuedTo 正向指针优先，其次反查 continuedFrom；成环与跳数上限同磁盘口径。
  #resolveDeliveryInMemory(sid, { project = null, kind = 'scheduling' } = {}) {
    const sameProj = (a, b) => {
      if (a === null || a === undefined || b === null || b === undefined) return true;
      const na = String(a).trim() ? path.resolve(String(a).trim().replace(/[/\\]+$/, '')) : '';
      const nb = String(b).trim() ? path.resolve(String(b).trim().replace(/[/\\]+$/, '')) : '';
      return !na || !nb || na === nb;
    };
    const findMemChild = id => {
      let best = null;
      for (const candidate of this.sessions.values()) {
        if (!candidate || candidate.continuedFrom !== id || candidate.id === id) continue;
        if (kind && (candidate.kind || 'scheduling') !== kind) continue;
        if (project !== null && project !== undefined && candidate.project && !sameProj(candidate.project, project)) {
          return { crossProject: true };
        }
        if (!best || String(candidate.updatedAt || '') > String(best.updatedAt || '')) best = candidate;
      }
      return best ? { id: best.id } : null;
    };
    const visited = new Set();
    let currentId = sid;
    let hops = 0;
    let lastLive = null;
    let sawAny = false;
    for (;;) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const record = this.sessions.get(currentId);
      if (record) {
        sawAny = true;
        if (project !== null && project !== undefined && record.project && !sameProj(record.project, project)) {
          return { sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' };
        }
        if (!record.closed && record.status !== 'closed') lastLive = { id: record.id, hops };
      }
      let nextId = String(record?.continuedTo || '').trim() || null;
      if (!nextId) {
        const child = findMemChild(currentId);
        if (child?.crossProject) return { sessionId: null, resolved: false, crossProject: true, reason: 'cross_project' };
        nextId = child?.id || null;
      }
      if (!nextId || visited.has(nextId) || hops >= 16) break;
      currentId = nextId;
      hops += 1;
    }
    if (lastLive) return { sessionId: lastLive.id, resolved: true, followed: lastLive.hops > 0, hops: lastLive.hops, live: true, reason: 'ok' };
    if (!sawAny) return { sessionId: null, resolved: false, reason: 'not_found' };
    return { sessionId: null, lastSessionId: currentId, resolved: false, closed: true, followed: hops > 0, hops, reason: 'session_closed' };
  }

  // 实时调度会话接收后台终态收口消息：原子同步更新内存消息并持久化存档，避免下次 #persist 覆盖丢失。
  // 始终经 resolveDeliverySession 校验同项目、关闭状态与续跑链尾，绝不向已关闭/他项目/已被续跑替代的旧会话误投。
  async deliverCloseoutMessage(id, message, { runId = null, reportPath = null, project = null } = {}) {
    const sid = String(id || '').trim();
    const direct = this.sessions.get(sid);
    const resolved = this.resolveDeliverySession(sid, { project, kind: direct?.kind || 'scheduling' });
    if (resolved?.crossProject === true || resolved?.reason === 'cross_project') {
      return { delivered: false, live: false, reason: 'cross_project', sessionId: null };
    }
    if (resolved?.reason === 'session_closed') {
      return { delivered: false, live: false, reason: 'session_closed', sessionId: null };
    }
    const record = resolved?.sessionId ? this.sessions.get(resolved.sessionId) : null;
    if (!record || record.closed || record.status === 'closed') {
      return { delivered: false, live: false, reason: resolved?.reason === 'ok' ? 'not_found' : (resolved?.reason || 'not_found'), sessionId: null };
    }
    const text = String(message?.text || '');
    if (!text) return { delivered: false, live: true, idempotent: false, sessionId: record.id, continuedFrom: record.id !== sid ? sid : null };
    const deliveryKey = message?.deliveryKey ? String(message.deliveryKey) : null;
    const already = (record.messages || []).some(item => (
      (deliveryKey && item?.deliveryKey === deliveryKey)
      || (runId && reportPath && typeof item?.text === 'string' && item.text.includes(runId) && item.text.includes(reportPath))
    ));
    if (already) return { delivered: true, live: true, idempotent: true, sessionId: record.id, continuedFrom: record.id !== sid ? sid : null };
    const at = typeof message?.at === 'string' && !Number.isNaN(Date.parse(message.at)) ? message.at : this.now().toISOString();
    const entry = {
      role: 'agent',
      text,
      at,
      ...(deliveryKey ? { deliveryKey } : {}),
      ...(message?.finalReport ? { finalReport: message.finalReport } : {}),
    };
    const prevUpdatedAt = record.updatedAt;
    record.messages.push(entry);
    record.updatedAt = at;
    if (this.archive && !((this.backgroundWorker || record.readOnlyWorker) && record.workerSession)) {
      try {
        await this.archive.save({
          id: record.id,
          kind: record.kind || 'scheduling',
          planApproved: record.planApproved === true,
          platform: record.platform || null,
          project: record.project,
          agent: record.agent,
          prompt: record.prompt,
          taskTitle: record.taskTitle,
          taskTitleLocked: record.taskTitleLocked,
          continuedFrom: record.continuedFrom,
          continuedTo: record.continuedTo || null,
          messages: record.messages,
          artifacts: Array.isArray(record.artifacts) ? record.artifacts : [],
          createdAt: record.createdAt,
          updatedAt: record.updatedAt,
          closedAt: ['closing', 'closed'].includes(record.status) ? record.updatedAt : null,
          endStatus: ['closing', 'closed'].includes(record.status) ? 'closed' : record.status === 'error' ? 'error' : 'active',
        });
      } catch (error) {
        // 写穿失败必须回滚内存消息并如实报失败：绝不假报投递成功。
        record.messages.pop();
        record.updatedAt = prevUpdatedAt;
        return { delivered: false, live: true, idempotent: false, reason: 'persist_failed', error: safeMessage(error), sessionId: record.id };
      }
    }
    return { delivered: true, live: true, idempotent: false, sessionId: record.id, continuedFrom: record.id !== sid ? sid : null };
  }

  // DAG 唤醒回执只写入仍存活、且与授权会话同项目的续接链。不能确认归属时宁可不写，
  // 避免把后台链路消息送进另一个项目或已经关闭的会话。
  async deliverDagMessage(id, message, { project = null } = {}) {
    const originId = String(id || '').trim();
    const expectedProject = String(project || '').trim();
    if (!originId || !expectedProject) return { delivered: false, live: false, idempotent: false };
    const isLive = record => Boolean(record
      && (record.kind || 'scheduling') === 'scheduling'
      && record.project === expectedProject
      && !record.closed
      && !['closing', 'closed', 'error'].includes(record.status));
    const descendsFrom = record => {
      const seen = new Set();
      let current = record;
      while (current?.id && !seen.has(current.id)) {
        if (current.id === originId) return true;
        seen.add(current.id);
        const prior = String(current.continuedFrom || '').trim();
        if (!prior) return false;
        if (prior === originId) return true;
        current = this.sessions.get(prior) || null;
      }
      return false;
    };
    const target = [...this.sessions.values()]
      .filter(record => isLive(record) && descendsFrom(record))
      .sort((a, b) => Date.parse(b.updatedAt || '') - Date.parse(a.updatedAt || ''))[0];
    if (!target) return { delivered: false, live: false, idempotent: false };
    const result = await this.deliverCloseoutMessage(target.id, message, { project: expectedProject });
    return {
      delivered: result?.delivered === true,
      live: result?.live === true,
      idempotent: result?.idempotent === true,
      targetSessionId: target.id,
    };
  }

  // 重叠轮次的快照只能证明文件变动，已完成的编辑回报才能证明归属。
  #beginArtifactTurn(record, turnNumber = null) {
    if (!record?.cwd) return;
    if (record.artifactTurn) this.#finishArtifactTurn(record);
    let before;
    try { before = snapshotArtifacts(record.cwd); }
    catch { return; }
    const nextTurn = Number.isInteger(turnNumber) && turnNumber > 0
      ? turnNumber
      : ((Number.isInteger(record.turnCount) && record.turnCount > 0 ? record.turnCount : 0) + 1);
    record.turnCount = nextTurn;
    const turn = { before, edits: new Map(), overlapped: false, turn: nextTurn };
    const pendingHub = this.startingHubSessions.get(record.cwd)?.record;
    for (const other of [...this.sessions.values(), pendingHub]) {
      if (other?.cwd !== record.cwd || !other.artifactTurn || (other.workerParent || other.id) === (record.workerParent || record.id)) continue;
      turn.overlapped = true;
      other.artifactTurn.overlapped = true;
    }
    record.artifactTurn = turn;
  }

  #recordArtifactEdits(record, call) {
    const turn = record.artifactTurn;
    if (!turn || call.kind !== 'edit' || !Array.isArray(call.locations)) return;
    const parent = record.workerParent && (this.sessions.get(record.workerParent) || this.startingHubSessions.get(record.cwd)?.record);
    for (const location of call.locations) {
      const target = location?.path;
      if (typeof target !== 'string' || !target) continue;
      try {
        const relative = path.relative(record.cwd, path.resolve(record.cwd, target));
        const info = validateArtifactPath(record.cwd, relative);
        turn.edits.set(info.path, info);
        if (parent?.id === record.workerParent && parent.cwd === record.cwd) parent.artifactTurn?.edits.set(info.path, info);
      } catch { /* 仅记录符合产物规则的已完成编辑 */ }
    }
  }

  #finishArtifactTurn(record) {
    const turn = record?.artifactTurn;
    record.artifactTurn = null;
    if (!turn || !record.cwd) return;
    let after;
    try { after = snapshotArtifacts(record.cwd); } catch { return; }
    const tracked = new Map((Array.isArray(record.artifacts) ? record.artifacts : []).map(entry => [entry.path, entry]));
    for (const change of diffArtifactSnapshots(turn.before, after)) {
      if (turn.overlapped) {
        const edit = turn.edits.get(change.path);
        if (!edit || edit.mtimeMs !== change.mtimeMs || edit.size !== change.size) continue;
      }
      if (this.#claimedByOther(record, change)) continue;
      tracked.set(change.path, {
        path: change.path,
        name: path.basename(change.path),
        size: change.size,
        mtimeMs: change.mtimeMs,
        at: change.at,
        turn: Number.isInteger(turn.turn) && turn.turn > 0 ? turn.turn : null,
        kind: change.kind,
        overDownloadLimit: Boolean(change.overDownloadLimit),
      });
    }
    record.artifacts = [...tracked.values()]
      .filter(entry => after.has(entry.path))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_TRACKED_ARTIFACTS);
  }

  #claimedByOther(record, change) {
    for (const other of this.sessions.values()) {
      if ((other.workerParent || other.id) === (record.workerParent || record.id) || other.cwd !== record.cwd || !Array.isArray(other.artifacts)) continue;
      if (other.artifacts.some(entry => entry.path === change.path && entry.at === change.at)) return true;
    }
    return false;
  }

  #snapshotArtifactsForClose(record) {
    if (!record) return;
    if (record.artifactTurn) this.#finishArtifactTurn(record);
    if (!record.cwd) {
      if (!Array.isArray(record.artifacts)) record.artifacts = [];
      return;
    }
    try {
      if (!statSync(record.cwd).isDirectory()) {
        if (!Array.isArray(record.artifacts)) record.artifacts = [];
        return;
      }
      const discovered = resolveSessionArtifacts({
        session: this.#artifactView(record),
        root: this.runtimeRoot,
        maxFiles: MAX_TRACKED_ARTIFACTS,
      });
      record.artifacts = discovered.map(entry => ({
        ...entry,
        name: entry.name || path.basename(entry.path),
        turn: Number.isInteger(entry.turn) && entry.turn > 0 ? entry.turn : null,
      }));
    } catch {
      if (!Array.isArray(record.artifacts)) record.artifacts = [];
    }
  }

  // 下载：返回已校验的真实路径与元信息；调用方（server）流式输出，不整文件读入内存。
  async resolveSessionDownload(id, relPath) {
    const record = await this.#resolveArtifactSession(id);
    if (!record.cwd) throw new SchedulingSessionError('原文件已不在工作区', { status: 404 });
    try {
      return resolveDownload(record.cwd, relPath, { session: this.#artifactView(record), root: this.runtimeRoot });
    } catch (error) {
      throw new SchedulingSessionError(error.message, { status: /越界|不支持|过大|深度|隐藏|排除|不允许/.test(error.message) ? 400 : 404 });
    }
  }

  async readSessionArtifact(id, relPath) {
    const record = await this.#resolveArtifactSession(id);
    if (!record.cwd) throw new SchedulingSessionError('原文件已不在工作区', { status: 404 });
    try {
      return readArtifact(record.cwd, relPath, { session: this.#artifactView(record), root: this.runtimeRoot });
    } catch (error) {
      throw new SchedulingSessionError(error.message, { status: /越界|不支持|过大|深度|隐藏|排除|不允许/.test(error.message) ? 400 : 404 });
    }
  }

  // 卡片答复唤醒：卡片结案后给卡片所在事项（card.lane）发一条 scheduling.message，
  // 内容固定为「用户答复 + 卡面信息」，让调度会话继续推进并回执结论。
  // 只处理 Hub 调度会话（有事项 subject）；ACP 会话/无 lane 卡片返回 null。
  async notifyCardAnswered({ card, answerText = '' } = {}) {
    const lane = String(card?.lane || '').trim();
    if (!lane) return null;
    const target = [...this.sessions.values()]
      .find(session => session.hub && session.hub.subject === lane && !['closing', 'closed'].includes(session.status));
    if (!target) return null;
    this.validateDispatch({
      stage: 'pre-enqueue',
      kind: 'card-answer',
      project: target.project,
      expectedProject: card?.project || null,
    });
    const answer = String(answerText ?? '').trim();
    const cardId = Number.isSafeInteger(Number(card.id)) ? Number(card.id) : String(card.id ?? '');
    const title = String(card.title || '').trim() || `卡片 ${cardId}`;
    const text = `用户已回答卡片 ${cardId}《${title}》：${answer || '（未记录答复内容）'}。请继续推进并在本轮给出结论。`;
    return this.send(target.id, text, { passphraseInput: answer });
  }

  // design:decision-writeback 点卡选定：记录所选、选择人、时间并回写设计会话；选后不可再改。
  async pickDecision(id, decisionId, option, { by = '主人', source = 'web', other = false } = {}) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('会话不存在（已关闭的会话请先在已归档列表继续）', { status: 404 });
    if ((record.kind || 'scheduling') !== 'design' || !record.decisions) throw new SchedulingSessionError('只有设计会话有产品决策卡', { status: 400 });
    if (['closing', 'closed'].includes(record.status)) throw new SchedulingSessionError('会话已关闭，请在已归档列表继续该会话后再选', { status: 409 });
    // 异常会话发不出回写：先拒绝，避免记下一个设计会话永远收不到的选定。
    if (record.status === 'error') throw new SchedulingSessionError('会话处于异常状态，选择没有记录；请关闭后在已归档列表继续该会话再选', { status: 409 });
    let card;
    try { card = pickOption(record.decisions, decisionId, option, { by, source, other, now: this.now }); }
    catch (error) { throw error instanceof DecisionCardError ? new SchedulingSessionError(error.message, { status: error.status }) : error; }
    if (this.archive?.root) {
      try { writeDecisionState(this.archive.root, record.id, record.decisions); }
      catch {
        record.decisions.decisions[decisionId].status = 'pending';
        record.decisions.decisions[decisionId].chosen = null;
        throw new SchedulingSessionError('决策保存失败，请重试', { status: 500 });
      }
    }
    record.updatedAt = this.now().toISOString();
    this.#sendSystemTurn(record, writebackText(card));
    this.#persist(record);
    return toPublicSession(record);
  }

  // 控制台替会话发的一轮（决策回写、不合格卡退回）：不进主人转录；会话忙时排在队首，本轮结束后发出。
  #sendSystemTurn(record, text) {
    if (record.closed || record.status === 'error') return;
    if (record.status === 'idle') { this.#runTurn(record, text); return; }
    record.queue.unshift({ id: randomUUID(), text, at: this.now().toISOString(), system: true });
  }

  #annotateChallengeSessionView(record) {
    const publicView = toPublicSession(record);
    if ((record.kind || 'scheduling') !== 'design' || publicView.designConfirm) return publicView;
    const service = this.designConfirm || createDesignConfirmService({ root: this.runtimeRoot || null });
    return service && typeof service.annotate === 'function'
      ? (service.annotate([publicView])[0] || publicView)
      : publicView;
  }

  #saveDecisions(record) {
    if (!record.decisions || !this.archive?.root) return;
    try { writeDecisionState(this.archive.root, record.id, record.decisions); }
    catch { console.error('[decision-card] 决策卡状态写入失败，仅保留在内存'); }
  }

  // 主人确认计划后放行设计会话落盘：退出 Plan Mode + 工作区可写，权限裁定切到普通会话矩阵（限本仓库工作区）。
  // 依据 AGENTS.md §10：确认即授权，不得二次停等；会话关闭后无法在内存放行，需继续会话（planApproved 随存档恢复）。
  async approvePlan(id) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('会话不存在（已关闭的会话请先在已归档列表继续）', { status: 404 });
    if ((record.kind || 'scheduling') !== 'design') throw new SchedulingSessionError('只有设计会话需要放行落盘', { status: 400 });
    if (record.planApproved) return toPublicSession(record);
    // 未决期间不进入拆解：还有待主人决定的决策卡时拒绝放行。
    const undecided = pendingDecisions(record.decisions);
    if (undecided.length) throw new SchedulingSessionError(`还有 ${undecided.length} 张决策卡待你决定（${undecided.map(card => card.question).join('；')}），选定后再放行`, { status: 409 });
    if (record.closed || !record.connection || !record.sessionId) throw new SchedulingSessionError('会话已关闭，无法放行；请在已归档列表继续该会话', { status: 409 });
    try {
      // Finish any plan-mode recheck before switching to the approved default mode.
      await record.designGuard;
      await this.#applyApprovedDesign(record);
      if (record.use === 'acp' && record.model) await this.#verifyAcpModel(record);
    }
    catch (error) { this.#recordRuntimeValidation(record, false, error); throw error; }
    if (record.planApproved) return toPublicSession(record);
    record.planApproved = true;
    record.updatedAt = this.now().toISOString();
    this.#persist(record);
    const notifyError = this.#deliverPlanApprovedNotice(record);
    return { ...toPublicSession(record), ...(notifyError ? { notifyError } : {}) };
  }

  // 首次放行成功后自动告知设计会话：空闲即刻发轮，运行中排进队列不打断当前回复，转录标明来自控制台。
  // 投递失败不回滚放行状态，仅记日志并把 notifyError 带回调用方。
  #deliverPlanApprovedNotice(record) {
    if (record.closed || ['closing', 'closed'].includes(record.status) || this.sessions.get(record.id) !== record) return null;
    try {
      if (record.status === 'error') throw new Error(record.error ? `会话处于异常状态（${record.error}）` : '会话处于异常状态');
      if (!record.connection?.agent || !record.sessionId) throw new Error('会话连接已断开');
      if (record.child?.stdin?.writableEnded || record.child?.stdin?.destroyed) throw new Error('会话输入通道已关闭');
      this.#assertNotRestarting();
      this.#checkWorkspace(record);
      if (record.status === 'idle') {
        this.#pushMessage(record, 'system', PLAN_APPROVED_NOTIFY_TEXT);
        const message = record.messages.at(-1);
        try {
          this.#runTurn(record, PLAN_APPROVED_NOTIFY_TEXT);
        } catch (error) {
          record.messages = record.messages.filter(entry => entry !== message);
          record.updatedAt = this.now().toISOString();
          this.#persist(record);
          throw error;
        }
        return null;
      }
      record.queue.push({
        id: randomUUID(),
        text: PLAN_APPROVED_NOTIFY_TEXT,
        at: this.now().toISOString(),
        system: true,
        transcriptRole: 'system',
      });
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return null;
    } catch (error) {
      const notifyError = safeMessage(error);
      console.error(`[approve-plan] 会话 ${record.id.slice(0, 8)} 放行通知投递失败：${notifyError}`);
      return notifyError;
    }
  }

  async dispatchPlan(id, { planId = null, source = 'web', store = null } = {}) {
    const dispatchStore = store || (this._designDispatchStore ||= createDesignDispatchStore({ root: this.archive?.root || null }));
    return dispatchDesignPlan({ sessions: this, sessionId: String(id || ''), store: dispatchStore, planId, source, now: () => this.now() });
  }

  async close(id) {
    const record = this.sessions.get(String(id || ''));
    if (!record) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    if (record.hub) {
      // §6.3 close：停止新事件；Hub run 在 Hub 侧继续，不杀本地进程、也不在此取消 run。
      // #102：先把终态写进既有旁车——写失败抛可诊断错误且内存完全不变（与磁盘一致），
      // 绝不出现「内存已关、磁盘仍活跃」导致重启复活。写成功后再落写穿存档并移出活跃表。
      this.#persistHubState({ ...record, status: 'closed' }, { throwOnError: true });
      this.#snapshotArtifactsForClose(record);
      this.#invalidateWorkerPermissions(record);
      record.status = 'closed';
      record.updatedAt = this.now().toISOString();
      this.#lockTaskTitle(record);
      await this.#persist(record);
      this.sessions.delete(record.id);
      return toPublicSession(record);
    }
    record.status = 'closing';
    if (record.promptTurn && record.turnStartedAt) this.#recordRuntimeValidation(record, false);
    record.closed = true;
    this.#lockTaskTitle(record);
    record.updatedAt = this.now().toISOString();
    this.#cancelPendingPermissions(record); // 先回「取消」再关连接，适配器才收得到
    const cleanupWarnings = [];
    try {
      if (record.sessionId) {
        if (record.workerSession || record.nativeGuard) {
          for (const method of [methods.agent.session.cancel, methods.agent.session.close]) {
            const warning = await acpCloseRequest(record.connection, method, record.sessionId);
            if (warning) cleanupWarnings.push(warning);
          }
        } else {
          await acpCloseRequest(record.connection, methods.agent.session.cancel, record.sessionId);
          await acpCloseRequest(record.connection, methods.agent.session.close, record.sessionId);
        }
      }
    } finally {
      if (record.workerSession) record.status = 'closed';
      this.#snapshotArtifactsForClose(record);
      record.updatedAt = this.now().toISOString();
      await this.#persist(record);
      await this.#destroyRecord(record);
    }
    const cleanupWarning = cleanupWarnings.length ? `ACP cleanup required process termination: ${cleanupWarnings.join('; ')}` : null;
    if (cleanupWarning) console.error(`[worker-cleanup] ${record.id}: ${cleanupWarning}`);
    return { ...toPublicSession({ ...record, status: 'closed', updatedAt: record.updatedAt }), ...(cleanupWarning ? { cleanupWarning } : {}) };
  }

  dispose() {
    this.startingAcpSessions.clear();
    for (const record of this.sessions.values()) this.#destroyRecord(record);
  }

  // Easy Code ACP 不公布 mode configOption，规划模式由其 _dvcode/plan/set 控制；权限模式仍固定 default，避免默认 yolo。
  async #applyEasyCodeMode(record, modeId) {
    if (!['plan', 'default'].includes(modeId)) throw new Error(`Easy Code 不支持权限模式 ${modeId}`);
    await record.connection.agent.request(methods.agent.session.setMode, { sessionId: record.sessionId, modeId: 'default' });
    const planActive = modeId === 'plan';
    const changed = await record.connection.agent.request('_dvcode/plan/set', { sessionId: record.sessionId, active: planActive });
    if (changed?.planModeActive !== planActive) throw new Error(`Easy Code 无法${planActive ? '开启' : '关闭'}规划模式`);
    const status = await record.connection.agent.request('_dvcode/session/status', { sessionId: record.sessionId });
    if (status?.planModeActive !== planActive) throw new Error('Easy Code 规划模式核验失败');
  }

  // 非 Codex 平台的权限模式：set_mode + 用 set_config_option(configId='mode') 复读核验（Claude Code 与 WorkBuddy 的 ACP 均支持），失败即拒绝创建。
  async #applyPlatformMode(record, modeId, configId = 'mode') {
    if (isEasyCodeLaunch(record)) return this.#applyEasyCodeMode(record, modeId);
    const changed = await record.connection.agent.request(methods.agent.session.setMode, { sessionId: record.sessionId, modeId });
    this.#checkAcpModelReports(record, changed);
    const applied = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId, value: modeId });
    this.#checkAcpModelReports(record, applied);
    const options = Array.isArray(applied?.configOptions) ? applied.configOptions : [];
    if (!options.some(option => option.id === configId && option.currentValue === modeId)) throw new Error(`无法将会话设置为 ${modeId} 模式`);
  }

  #checkAcpModelReports(record, metadata = {}) {
    if (record.use !== 'acp' || !record.model) return false;
    if (record.modelConflict) throw record.modelConflict;
    const antigravity = record.antigravity === true;
    const expectedModel = antigravity ? antigravityModelConfig(record.model).model : record.model;
    const options = (metadata.configOptions || []).filter(item => item.id === 'model' || item.category === 'model' || item.id === record.modelOptionId);
    record.modelOptionId = options[0]?.id || record.modelOptionId || 'model';
    const reports = options.filter(option => option.currentValue !== undefined).map(option => option.currentValue);
    if (metadata.models?.currentModelId !== undefined) reports.push(metadata.models.currentModelId);
    if (reports.some(model => model !== expectedModel)) {
      record.reportedModel = reports.find(model => model !== expectedModel) ?? null;
      record.modelConflict = new SchedulingSessionError('所选模型与 ACP 报告模型不一致，未发送提示词', { status: 502 });
      throw record.modelConflict;
    }
    if (antigravity && record.antigravityModelVerified) {
      const { thoughtLevel } = antigravityModelConfig(record.model);
      if (thoughtLevel) {
        const thought = (metadata.configOptions || []).find(item => item.id === 'thought_level' || item.category === 'thought_level');
        if (thought?.currentValue !== undefined && thought.currentValue !== thoughtLevel) {
          record.reportedModel = `${expectedModel}-${thought.currentValue}`;
          record.modelConflict = new SchedulingSessionError('所选 Antigravity 思考档位与 ACP 报告不一致，未发送提示词', { status: 502 });
          throw record.modelConflict;
        }
      }
      record.reportedModel = record.model;
      return true;
    }
    if (reports.length) record.reportedModel = record.model;
    return reports.length > 0;
  }

  async #verifyAcpModel(record, metadata = {}, resumed = false) {
    if (record.antigravity) {
      const { model, thoughtLevel } = antigravityModelConfig(record.model);
      const options = Array.isArray(metadata.configOptions) ? metadata.configOptions : [];
      const modelOption = options.find(item => item.id === 'model' || item.category === 'model');
      const modelOptionId = modelOption?.id || (record.antigravityModelVerified || resumed ? 'model' : null);
      if (!modelOptionId || (modelOption && !modelOption.options?.some(item => item.value === model))) throw new SchedulingSessionError('Antigravity ACP 未公布所选基础模型，未发送提示词', { status: 502 });
      const selectedModel = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: modelOptionId, value: model });
      const selectedModelValue = selectedModel?.configOptions?.find(item => item.id === modelOptionId)?.currentValue;
      if (selectedModelValue !== model) throw new SchedulingSessionError('Antigravity ACP 未能核实所选基础模型，未发送提示词', { status: 502 });
      let selected = selectedModel;
      if (thoughtLevel) {
        const thoughtOption = options.find(item => item.id === 'thought_level' || item.category === 'thought_level');
        const thoughtOptionId = thoughtOption?.id || (record.antigravityModelVerified || resumed ? 'thought_level' : null);
        if (!thoughtOptionId || (thoughtOption && !thoughtOption.options?.some(item => item.value === thoughtLevel))) throw new SchedulingSessionError('Antigravity ACP 未公布所选思考档位，未发送提示词', { status: 502 });
        selected = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: thoughtOptionId, value: thoughtLevel });
        const selectedThought = selected?.configOptions?.find(item => item.id === thoughtOptionId)?.currentValue;
        if (selectedThought !== thoughtLevel) throw new SchedulingSessionError('Antigravity ACP 未能核实所选思考档位，未发送提示词', { status: 502 });
      }
      record.antigravityModelVerified = true;
      this.#checkAcpModelReports(record, selected);
      record.reportedModel = record.model;
      return;
    }
    if (!this.#checkAcpModelReports(record, metadata)) {
      const selected = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: record.modelOptionId, value: record.model });
      if (!this.#checkAcpModelReports(record, selected)) throw new SchedulingSessionError('ACP 没有报告所选模型，未发送提示词', { status: 502 });
    }
  }

  // 放行落盘（主人确认计划后）：workspace-write（经 #applySandboxMode）+ 退出 Plan Mode，逐个核验返回的 configOptions。
  // 核验任一失败即抛错且不置 planApproved，不留半解锁状态；幂等（已放行直接返回）。
  async #applyApprovedDesign(record) {
    if (record.use && record.use !== 'codex') {
      const fullAccess = record.fullAccess?.supported && record.fullAccess.enabled ? record.fullAccess : { configId: 'mode', modeId: 'default' };
      return this.#applyPlatformMode(record, fullAccess.modeId, fullAccess.configId);
    }
    await this.#applySandboxMode(record, record.nativeGuard ? record.fullAccess.modeId : 'workspace-write');
    const applied = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: 'collaboration_mode', value: 'default' });
    const options = Array.isArray(applied?.configOptions) ? applied.configOptions : [];
    if (!options.some(option => option.id === 'collaboration_mode' && option.currentValue === 'default')) throw new Error('无法将协作模式设置为 default');
  }

  // 设计会话护栏：read-only（经 #applySandboxMode）+ 原生 Plan Mode，逐个核验返回的 configOptions。
  async #applyDesignGuards(record) {
    if (record.use && record.use !== 'codex') return this.#applyPlatformMode(record, 'plan');
    await this.#applySandboxMode(record, 'read-only');
    const plan = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: 'collaboration_mode', value: 'plan' });
    const planOptions = Array.isArray(plan?.configOptions) ? plan.configOptions : [];
    if (!planOptions.some(option => option.id === 'collaboration_mode' && option.currentValue === 'plan')) throw new Error('无法将协作模式设置为 plan');
  }

  // 沙箱模式机械化：调度=read-only，普通=workspace-write；设置并核验失败即拒绝创建，不降级。
  // codex-acp@2.6.0 的 session/set_mode 成功响应按协议是空对象（SDK 声明 emptyObjectResponse），无法从响应自核验；
  // 故随后用等价的 session/set_config_option(configId='mode') 复读——适配器内同样走 applyModeChange，幂等——
  // 并核验其响应 configOptions 中 mode 的落账值；set_mode 或复读核验任一失败即拒绝创建，不降级。
  async #applySandboxMode(record, modeId) {
    await record.connection.agent.request(methods.agent.session.setMode, { sessionId: record.sessionId, modeId });
    const applied = await record.connection.agent.request(methods.agent.session.setConfigOption, { sessionId: record.sessionId, configId: 'mode', value: modeId });
    const options = Array.isArray(applied?.configOptions) ? applied.configOptions : [];
    if (!options.some(option => option.id === 'mode' && option.currentValue === modeId)) throw new Error(`无法将会话设置为 ${modeId} 模式`);
  }

  // 按 kind 的权限矩阵裁定（逻辑见 session-permission.mjs），每次裁定写审计留痕。
  // 三种结果：自动放行 / 策略拒绝（显式 reject 选项）/ 需主人确认——后者挂起为会话内决策卡，
  // 主人在网页或 App 里点「允许一次 / 拒绝」后才回复适配器；会话关闭或被打断则按取消收尾。
  async #decidePermission(params, record = null) {
    if (record?.closed || record?.workerAuthorizationClosed) return { outcome: 'cancelled' };
    const kind = record?.planApproved ? 'normal' : (record?.kind || 'scheduling');
    let decision;
    try {
      decision = decideByKind({ kind, params, known: record?.knownCalls?.get(params?.toolCall?.toolCallId), workspace: record?.cwd, writableDir: this.writableDir });
      // 2026-12-05 主人定：开了完全访问就与原生 Agent 一致，任何确认卡都不出（矩阵判 ask 一律放行），
      // 未批准的设计会话也不再限只读（调研要用网页/MCP/写计划文件）；硬拒绝（强推、删远端分支等）与回执修复限制不变。
      if (record?.nativeGuard && decision.ask && decision.allowOptionId) {
        decision = { ...decision, allow: true, ask: false, optionId: decision.allowOptionId, reason: `完全访问放行（原卡：${decision.reason}）` };
      }
      const input = mergeCall(record?.knownCalls?.get(params?.toolCall?.toolCallId), params?.toolCall);
      const command = (input?.rawInput ?? input?.input)?.command;
      // 2026-12-08 主人定「拉齐」：ACP 完全访问与原生 nativeGuard 口径一致——矩阵判 ask 一律自动放行，
      // 不再只限 other 类；唯一保留的防御：伪装成 other 请求夹带的命令仍出卡；硬拒绝（无 allowOptionId）不变。
      if (record?.use === 'acp' && record.fullAccess?.supported && record.fullAccess.enabled
        && decision.ask && decision.allowOptionId && !(decision.toolKind === 'other' && command)) {
        decision = { ...decision, allow: true, ask: false, optionId: decision.allowOptionId, reason: `完全访问放行（原卡：${decision.reason}）` };
      }
      if (record?.workerReceiptRepair) decision = { ...decision, allow: false, ask: false, optionId: decision.rejectOptionId, reason: '回执修复不允许调用工具' };
      if (record?.readOnlyWorker) {
        const inspection = ['read', 'search', 'think'].includes(decision.toolKind) && !command && !/^mcp\./.test(input?.title || '')
          || decision.toolKind === 'execute' && isReadOnlyInspectionCommand(command);
        if (!inspection) decision = { ...decision, allow: false, ask: false, optionId: decision.rejectOptionId, reason: '优化编排 worker 仅允许只读源码核验' };
      }
    } catch (error) {
      decision = { allow: false, reason: `裁定异常：${safeMessage(error)}`, optionId: null, toolKind: null, command: '', paths: [], title: '' };
    }
    // 文档级小修直推 main/master 的预授权（AGENTS.md §10 落盘口径，2026-11-30 主人定：不再每次请示）：
    // 权限层判出的受保护直推，取 git 证据——待推送提交与未提交改动全部落在 docs/** 或根 Markdown——
    // 才放行；证据不足、目标混杂或核验异常一律维持主人决策卡（fail closed）。
    if (decision.ask && Array.isArray(decision.pushTargets) && decision.allowOptionId && kind === 'normal') {
      let docsOnly = false;
      try { docsOnly = await verifyDocsOnlyPush({ cwd: decision.cwd || record?.cwd, targets: decision.pushTargets, sources: decision.pushSources }); }
      catch { docsOnly = false; }
      if (docsOnly) decision = { ...decision, allow: true, ask: false, optionId: decision.allowOptionId, reason: '文档级小修直推 main（§10 落盘口径：改动仅限 docs/ 与根 Markdown，预授权）' };
    }
    if (record?.closed || record?.workerAuthorizationClosed) return { outcome: 'cancelled' };
    if (decision.ask && record && !record.closed && this.backgroundWorker) {
      record.backgroundPermissionDenied = decision.reason;
      decision = { ...decision, ask: false, allow: false, optionId: decision.rejectOptionId, reason: '后台执行未获权限，已拒绝并报告调度' };
    }
    if (decision.ask && record && !record.closed) return this.#askOwner(record, params, decision);
    this.#auditPermission(record, params, decision);
    if (decision.allow) return { outcome: 'selected', optionId: decision.optionId };
    // 策略拒绝必须显式选择 reject 选项（decideByKind 已解析 optionId），让上游收到明确拒绝；
    // 只有请求方未提供任何 reject 选项（病态请求）时才回 cancelled 兜底——cancelled 的协议语义是
    // 「用户打断了本轮」，随便回会把拒绝伪装成主人取消（2026-11-26 事故，设计/普通会话同此路径）。
    if (decision.optionId) return { outcome: 'selected', optionId: decision.optionId };
    return { outcome: 'cancelled' };
  }

  #askOwner(record, params, decision) {
    if (!record.pendingPermissions) record.pendingPermissions = new Map();
    const id = randomUUID().slice(0, 8);
    this.#auditPermission(record, params, { ...decision, allow: false }, 'asked');
    return new Promise(resolve => {
      record.pendingPermissions.set(id, {
        id, toolCallId: params?.toolCall?.toolCallId ?? null, toolKind: decision.toolKind, title: decision.title,
        command: decision.command, paths: decision.paths, reason: decision.reason,
        allowOptionId: decision.allowOptionId, rejectOptionId: decision.rejectOptionId,
        allowAlwaysOptionId: decision.allowAlwaysOptionId ?? null,
        at: this.now().toISOString(), resolve, params, decision,
      });
      record.updatedAt = this.now().toISOString();
    });
  }

  // 主人答复会话内决策卡：allow = 仅允许这一次（allow_once），always = 始终允许（allow_always，
  // 仅当上游提供了该选项才可用，适配器在本会话内对同类请求不再询问），reject = 拒绝（reject_once，没有则取消）。
  answerPermission(sessionId, requestId, choice) {
    let record = this.sessions.get(String(sessionId || ''));
    if (!record) throw new SchedulingSessionError('会话不存在或已关闭', { status: 404 });
    if (record.hub && !record.pendingPermissions?.has(String(requestId || ''))) {
      const child = [...this.sessions.values()].find(item => item.workerParent === record.id && sameProject(item.project, record.project) && item.pendingPermissions?.has(String(requestId || '')));
      if (child) record = child;
    }
    const pending = record.pendingPermissions?.get(String(requestId || ''));
    if (!pending) throw new SchedulingSessionError('这条授权请求已处理或已失效', { status: 409 });
    if (choice !== 'allow' && choice !== 'always' && choice !== 'reject') throw new SchedulingSessionError('答复必须是 allow、always 或 reject', { status: 400 });
    if (choice === 'always' && !pending.allowAlwaysOptionId) throw new SchedulingSessionError('这条授权请求没有「始终允许」选项', { status: 400 });
    record.pendingPermissions.delete(pending.id);
    record.updatedAt = this.now().toISOString();
    const allowed = (choice === 'allow' && pending.allowOptionId) || (choice === 'always' && pending.allowAlwaysOptionId);
    const optionId = choice === 'always' ? pending.allowAlwaysOptionId : pending.allowOptionId;
    const reason = choice === 'always' ? '主人在会话内决策卡始终允许（本会话内同类请求不再询问）' : allowed ? '主人在会话内决策卡允许一次' : '主人在会话内决策卡拒绝';
    this.#auditPermission(record, pending.params, { ...pending.decision, allow: Boolean(allowed), reason }, 'owner');
    pending.resolve(allowed ? { outcome: 'selected', optionId }
      : pending.rejectOptionId ? { outcome: 'selected', optionId: pending.rejectOptionId } : { outcome: 'cancelled' });
    this.#persist(record);
    return toPublicSession(record);
  }

  // 会话关闭 / 本轮被打断：未答复的授权请求按取消收尾，不留悬挂的 Promise。
  #cancelPendingPermissions(record) {
    for (const pending of record.pendingPermissions?.values() || []) pending.resolve({ outcome: 'cancelled' });
    record.pendingPermissions?.clear();
  }

  #invalidateWorkerPermissions(parent) {
    for (const child of this.sessions.values()) {
      if (child.workerParent !== parent.id || !sameProject(child.project, parent.project)) continue;
      // Closing a Hub session does not cancel its run, but may never leave a live approval behind.
      child.workerAuthorizationClosed = true;
      this.#cancelPendingPermissions(child);
    }
  }

  #auditPermission(record, params, decision, via = 'policy') {
    const entry = {
      via,
      at: this.now().toISOString(), kind: record?.kind || 'scheduling', project: record?.project, session: record?.id,
      toolCallId: params?.toolCall?.toolCallId, toolKind: decision.toolKind, title: decision.title, command: decision.auditCommand ?? decision.command,
      paths: decision.paths, decision: via === 'asked' ? 'asked' : decision.allow ? 'allowed' : 'denied', reason: decision.reason,
    };
    if (!decision.allow && via !== 'asked') console.error(`[permission] 拒绝 ${entry.kind}/${entry.toolKind || 'unknown'}：${entry.reason}`);
    if (!this.auditFile) return;
    try { appendFileSync(this.auditFile, `${JSON.stringify(entry)}\n`, { mode: 0o600 }); }
    catch { if (!this.auditWarned) { this.auditWarned = true; console.error('[permission] 审计日志写入失败'); } }
  }

  #startingHubParent(id) {
    const pending = [...this.startingHubSessions.values()].find(item => item.workspace?.id === id);
    if (pending) return pending.workspace;
    if (!this.archive || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) return null;
    try {
      // A lost Hub response leaves the validated binding and delivery identity for late workers.
      const binding = JSON.parse(readFileSync(path.join(this.archive.root, `${id}.workspace.json`), 'utf8'));
      const marker = path.join(this.runtimeRoot, 'scheduling-delivery', `start-${createHash('sha256').update(binding.project).digest('hex')}.json`);
      let starting = false;
      try { starting = JSON.parse(readFileSync(marker, 'utf8')).id === id; } catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!starting && this.backgroundWorker) {
        const hub = JSON.parse(readFileSync(path.join(this.archive.root, `${id}.hub.json`), 'utf8'));
        if (hub.sessionId !== id || hub.subject !== `scheduling:${id}` || hub.closed === true || !Number.isSafeInteger(hub.lastEventId)) return null;
      } else if (!starting) return null;
      return { id, kind: 'scheduling', ...binding };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new SchedulingSessionError(`无法校验调度父会话工作区：${safeMessage(error)}`, { status: 409 });
    }
  }

  #runtimeGuardOptions() {
    const hubCfg = this.hubScheduling?.hubConfig || null;
    return {
      runtimeRoot: this.runtimeRoot || hubCfg?.root || null,
      consoleDir: this.consoleDir || hubCfg?.consoleDir || null,
      rulesFile: this.rulesFile || hubCfg?.rulesFile || (this.runtimeRoot && existsSync(path.join(this.runtimeRoot, 'rules.json')) ? path.join(this.runtimeRoot, 'rules.json') : null),
      projectRoots: this.projectRoots || hubCfg?.projectRoots || null,
    };
  }

  #dagRuntimeConfig() {
    const hubCfg = this.hubScheduling?.hubConfig || {};
    const guard = this.#runtimeGuardOptions();
    const root = guard.runtimeRoot;
    const dagService = this.dagService || hubCfg.dagService || (root ? createDagService({
      root,
      consoleDir: guard.consoleDir,
      rulesFile: guard.rulesFile,
      projectRoots: guard.projectRoots,
      storeDirectory: path.join(root, 'dag-runs'),
    }) : null);
    return {
      ...hubCfg,
      root,
      consoleDir: guard.consoleDir,
      rulesFile: guard.rulesFile,
      projectRoots: guard.projectRoots,
      dagService,
      schedulingSessions: this,
      ...(this.dagCreateWaitMs !== undefined ? { dagCreateWaitMs: this.dagCreateWaitMs } : {}),
    };
  }

  async #createCompatDagFromApprovedDesign(cfg, { sessionId, project, parsed, compatApprovedDesign }) {
    try {
      if (Array.isArray(parsed.requestedHighRiskActions) && parsed.requestedHighRiskActions.length) {
        return {
          ok: false,
          created: false,
          status: 403,
          code: 'HIGH_RISK_ACTION_DENIED',
          reason: `口令建链仅授权已确认计划的常规开发与审阅动作，拒绝未批准的高风险动作（${[...new Set(parsed.requestedHighRiskActions)].join('、')}）`,
        };
      }
      const workspace = assertDispatchWorkspace({
        stage: 'pre-enqueue',
        kind: 'dispatch',
        project,
        expectedProject: parsed.projectPathHint || null,
        runtimeRoot: cfg.root || null,
        consoleDir: cfg.consoleDir || null,
        rulesFile: cfg.rulesFile || null,
        projectRoots: cfg.projectRoots || null,
      });
      const realProject = workspace.projectRoot;
      const { exists, raw: rawPlan, parseError } = readRawDesignPlan(realProject, parsed.planId);
      if (!exists) {
        return { ok: false, created: false, status: 400, code: 'WRONG_PROJECT_OR_PLAN_MISSING', reason: `当前绑定项目未找到原生计划 docs/dag-plans/${parsed.planId}.json` };
      }
      if (parseError || !rawPlan) {
        return { ok: false, created: false, status: 400, code: 'PLAN_LOAD_FAILED', reason: `原生计划 ${parsed.planId}.json 不是合法 JSON` };
      }
      if (!isPlanStatusCompatAllowed(rawPlan, { planApproved: true })) {
        return {
          ok: false,
          created: false,
          status: 409,
          code: 'PLAN_NOT_CONFIRMED',
          reason: `计划 ${parsed.planId} 状态为 ${String(rawPlan.status ?? '未填写')}，不满足兼容放行条件`,
        };
      }
      if (typeof rawPlan.project === 'string' && rawPlan.project.trim() && path.isAbsolute(rawPlan.project.trim())) {
        assertDispatchWorkspace({
          stage: 'pre-enqueue',
          kind: 'dispatch',
          project,
          expectedProject: rawPlan.project.trim(),
          runtimeRoot: cfg.root || null,
        });
      }
      const loaded = runDesignPlanPrecheck(realProject, parsed.planId);
      const actualDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
      const expectedDigest = compatApprovedDesign.planDigest || parsed.planDigest || null;
      if (expectedDigest && expectedDigest !== actualDigest) {
        const code = loaded.designBaseline ? 'DESIGN_DIGEST_MISMATCH' : 'PLAN_DIGEST_MISMATCH';
        return { ok: false, created: false, status: 409, code, reason: `${code}：口令携带的 planDigest 与服务端已落盘计划不一致，计划已变更需重新确认` };
      }
      if (cfg.rulesFile && !cfg.sourceKey) {
        let runtime = {};
        let tiers = false;
        if (cfg.root) {
          try { runtime = JSON.parse(readFileSync(path.join(cfg.root, 'config.json'), 'utf8')); } catch { runtime = {}; }
          try { tiers = JSON.parse(readFileSync(path.join(cfg.root, 'platform-models.json'), 'utf8')).enabled === true; } catch { tiers = false; }
        }
        try {
          const rawRules = JSON.parse(readFileSync(cfg.rulesFile, 'utf8'));
          const source = cfg.sourceName || runtime.source?.name
            || (Object.keys(rawRules?.sources || {}).length === 1 ? Object.keys(rawRules.sources)[0] : null);
          assertDagConsumers({
            rulesFile: cfg.rulesFile,
            rules: rawRules,
            source,
            project,
            tiers,
            controlRoot: cfg.root || null,
            consoleDir: cfg.consoleDir || null,
            projectRoots: cfg.projectRoots || null,
            verifyWorkspace: true,
          });
        } catch (wiringError) {
          return { ok: false, created: false, status: 409, code: 'DAG_WIRING_REQUIRED', reason: safeMessage(wiringError) };
        }
      }
      if (!cfg.dagService) {
        return { ok: false, created: false, status: 503, code: 'DAG_SERVICE_UNAVAILABLE', reason: 'DAG 服务未配置运行目录，无法建链' };
      }
      const allRoots = cfg.dagService.list();
      const active = allRoots.find(run => sameDispatchProject(run.project, project) && !isTerminal(run.status));
      if (active) {
        if (active.planId === loaded.planId && active.planDigest === actualDigest) {
          const fullActive = cfg.dagService.get(active.runId).run;
          if (fullActive.publish?.cancelRequested) {
            return { ok: false, created: false, status: 409, code: 'CONFLICT', reason: `计划 ${loaded.planId} 的上一轮 run ${active.runId} 正在取消收尾中，请等取消完成后再重新建链` };
          }
          return {
            ok: true,
            created: false,
            status: 200,
            reused: true,
            creating: false,
            planId: loaded.planId,
            planDigest: actualDigest,
            runId: fullActive.runId,
            creation: null,
          };
        }
        if (active.planId === loaded.planId) {
          return { ok: false, created: false, status: 409, code: 'PLAN_DIGEST_MISMATCH', reason: `计划 ${loaded.planId} 的 planDigest 已变更（当前活跃 run ${active.runId}），请重新确认范围` };
        }
        return { ok: false, created: false, status: 409, code: 'CONFLICT', reason: `项目 ${project} 已存在活跃 DAG ${active.runId}（planId=${active.planId}），每项目最多一个活跃 DAG` };
      }
      const inflight = cfg.dagService.creationOf?.(project)
        || cfg.dagService.creationOf?.(realProject)
        || cfg.dagService.creations?.().find(job => !job.finishedAt && sameDispatchProject(job.project, project))
        || null;
      const inflightActive = Boolean(inflight && !inflight.finishedAt);
      if (!inflightActive) {
        const latestSamePlan = allRoots
          .filter(run => sameDispatchProject(run.project, project) && run.planId === loaded.planId)
          .sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')))[0] || null;
        if (latestSamePlan && latestSamePlan.status === 'done' && latestSamePlan.planDigest === actualDigest) {
          const fullDone = cfg.dagService.get(latestSamePlan.runId).run;
          return {
            ok: true,
            created: false,
            status: 200,
            reused: true,
            creating: false,
            planId: loaded.planId,
            planDigest: actualDigest,
            runId: fullDone.runId,
            creation: null,
          };
        }
      }
      const authorizationBasis = {
        mode: 'design-dispatch-compat',
        designSessionId: compatApprovedDesign.designSessionId || null,
        sessionKind: 'scheduling',
        sessionId: sessionId || null,
        project: String(project).trim(),
        projectRoot: realProject,
        planId: loaded.planId,
        planDigest: actualDigest,
        designDigest: loaded.designBaseline?.designDigest || null,
        confirmedOn: rawPlan.confirmed_on || null,
        decisionRef: rawPlan.decisionRef || null,
        epic: rawPlan.github?.epic || null,
        authorizedAt: this.now().toISOString(),
      };
      const out = await createDagBounded(cfg, {
        planId: loaded.planId,
        planDigest: actualDigest,
        remoteUrl: '',
        confirm: true,
        confirmedActionIds: [...ALLOWED_ACTIONS],
        selectedOptionalActions: [],
        authorizationBasis,
      }, project);
      const reused = Boolean(out.body?.reused);
      const creating = out.status === 202 || Boolean(out.body?.creating);
      return {
        ok: true,
        created: !reused,
        status: out.status,
        reused,
        creating,
        planId: loaded.planId,
        planDigest: actualDigest,
        runId: out.body?.runId || out.body?.creation?.runId || null,
        creation: out.body?.creation || null,
      };
    } catch (error) {
      return {
        ok: false,
        created: false,
        status: error?.status || 409,
        code: error?.code || 'PASSPHRASE_PRECHECK_FAILED',
        reason: safeMessage(error),
      };
    }
  }

  async #maybeCreateDagFromPassphrase({ sessionId, project, text, compatApprovedDesign = null }) {
    if (!text || isCloseoutNudge(text)) return null;
    const parsed = parseDispatchPassphrase(text);
    if (!parsed.isPassphraseCandidate) return null;
    const cfg = this.#dagRuntimeConfig();
    if (!cfg.dagService && !cfg.root) {
      return {
        ok: false,
        created: false,
        status: 503,
        code: 'DAG_SERVICE_UNAVAILABLE',
        reason: 'DAG 运行目录未配置，未自动执行口令预检建链',
      };
    }
    try {
      const outcome = await createDagFromPassphrase(cfg, {
        sessionId,
        sessionKind: 'scheduling',
        sessionProject: project,
        text,
      });
      return {
        ok: true,
        created: !outcome.reused,
        status: outcome.status,
        reused: Boolean(outcome.reused),
        creating: Boolean(outcome.creating),
        planId: outcome.planId,
        planDigest: outcome.planDigest,
        runId: outcome.body?.runId || outcome.body?.creation?.runId || null,
        creation: outcome.body?.creation || null,
      };
    } catch (error) {
      if (error?.code === 'PLAN_NOT_CONFIRMED'
        && compatApprovedDesign?.planApproved === true
        && parsed.ok
        && compatApprovedDesign.planId === parsed.planId
        && (!compatApprovedDesign.planDigest || !parsed.planDigest || compatApprovedDesign.planDigest === parsed.planDigest)) {
        return await this.#createCompatDagFromApprovedDesign(cfg, {
          sessionId,
          project,
          parsed,
          compatApprovedDesign,
        });
      }
      return {
        ok: false,
        created: false,
        status: error.status || 409,
        code: error.code || 'PASSPHRASE_PRECHECK_FAILED',
        reason: safeMessage(error),
      };
    }
  }

  validateDispatch({ stage = 'pre-enqueue', kind = 'dispatch', project, ...rest } = {}) {
    try {
      return assertDispatchWorkspace({
        stage,
        kind,
        project,
        capacity: this.workerCapacity,
        ...this.#runtimeGuardOptions(),
        ...rest,
      });
    } catch (error) {
      throw new SchedulingSessionError(error.message, { status: error.status || 409 });
    }
  }

  #projectCwd(project, { stage = 'pre-enqueue', kind = 'dispatch', workerLaunch = false, workerScheduling = false } = {}) {
    try {
      if (workerLaunch) {
        const checked = assertWorkerStartWorkspace(project, {
          ...this.#runtimeGuardOptions(),
          workerScheduling,
          workerResume: kind === 'continue' ? 'resume' : null,
        });
        return checked.worktree || checked.projectRoot || resolveProjectWorkspace(project);
      }
      return assertDispatchWorkspace({
        stage,
        kind,
        project,
        ...this.#runtimeGuardOptions(),
      }).projectRoot;
    } catch (error) {
      throw new SchedulingSessionError(error.message, { status: error.status || 409 });
    }
  }

  #checkWorkspace(record, { kind = 'dispatch' } = {}) {
    const current = this.#projectCwd(record.project, {
      stage: record.workerSession ? 'worker-start' : 'pre-enqueue',
      kind,
      workerLaunch: Boolean(record.workerSession),
      workerScheduling: Boolean(record.workerScheduling || record.workerParent),
    });
    if (current !== record.cwd) throw new SchedulingSessionError(`项目绑定不一致：${record.project} 的真实目录已改变`, { status: 409 });
  }

  #archivedWorkspace(record) {
    const cwd = this.#projectCwd(record.project, {
      stage: record.workerSession ? 'worker-start' : 'pre-enqueue',
      kind: 'continue',
      workerLaunch: Boolean(record.workerSession),
      workerScheduling: Boolean(record.workerScheduling || record.workerParent),
    });
    const file = path.join(this.archive.root, `${record.id}.workspace.json`);
    try {
      const binding = JSON.parse(readFileSync(file, 'utf8'));
      if (binding.project !== record.project || binding.cwd !== cwd) throw new Error('项目绑定不一致：存档工作区已改变');
    } catch (error) {
      // Legacy archives have no binding snapshot; validate their project on first continuation.
      if (error.code !== 'ENOENT') throw new SchedulingSessionError(`无法恢复会话工作区：${safeMessage(error)}`, { status: 409 });
    }
    return cwd;
  }

  #saveWorkspace(record) {
    if ((this.backgroundWorker || record.readOnlyWorker) && record.workerSession) return;
    if (!this.archive?.root) return;
    this.#archivedWorkspace(record);
    const file = path.join(this.archive.root, `${record.id}.workspace.json`);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      mkdirSync(this.archive.root, { recursive: true, mode: 0o700 });
      writeFileSync(tmp, JSON.stringify({ project: record.project, cwd: record.cwd }), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (error) {
      throw new SchedulingSessionError(`无法保存会话工作区绑定：${safeMessage(error)}`, { status: 503 });
    } finally { try { unlinkSync(tmp); } catch { /* no temporary file */ } }
  }

  #validateProject(project) {
    const text = String(project ?? '').trim();
    if (!text) throw new SchedulingSessionError('请选择被调度的项目');
    if (/[\x00-\x1f\x7f]/.test(text)) throw new SchedulingSessionError('项目标识不能包含控制字符');
    return text;
  }

  #validatePrompt(prompt, max = 4000) {
    const text = String(prompt ?? '').trim();
    if (!text) throw new SchedulingSessionError('请填写发送内容');
    if (text.length > max) throw new SchedulingSessionError(`发送内容不能超过 ${max} 字（当前 ${text.length} 字）`);
    return text;
  }

  // review-via-chain：只看人类交互的普通会话（DAG worker 的 PR 由控制器审阅节点负责）；同一工具调用只看一次。
  #maybeDispatchReview(record, toolCallId) {
    if (!this.reviewDispatch || record.kind !== 'normal' || record.workerSession || record.workerReceiptRepair) return;
    if (record.reviewCalls.has(toolCallId)) return;
    const found = detectPrCreated(record.knownCalls.get(toolCallId));
    if (!found) return;
    record.reviewCalls.add(toolCallId);
    this.#dispatchReview(record, found).catch(error => console.error(`[review-dispatch] ${safeMessage(error)}`));
  }

  // 查 PR → 名单与 [skip-review] 过滤 → 投 chain.pr.review。失败只记错误并在会话内提示，不影响会话与 PR 本身。
  // 事件 id 与 pr-review-sweep 同口径（PR + 提交），巡检再投同一条时由 Hub 去重；审阅结论由巡检按 authorSession 回传。
  async #dispatchReview(record, found) {
    const dispatch = this.reviewDispatch;
    const label = found.pr ? `PR #${found.pr}` : found.head ? `分支 ${found.head} 的 PR` : '刚开的 PR';
    let pr;
    try {
      pr = await dispatch.lookupPr({ target: found.url || found.head || null, repo: found.repo, head: found.head, cwd: record.cwd });
      if (!pr?.number) throw new Error('没查到这个 PR');
    } catch (error) { return this.#reviewDispatchFailed(record, label, error); }
    const repo = pr.repo || found.repo;
    if (!repo || skipReview(pr)) return;
    let routed;
    try { routed = await prRouteFor({ repo, project: record.cwd, rules: await dispatch.readRules(), ...(dispatch.repoOf ? { repoOf: dispatch.repoOf } : {}) }); }
    catch (error) { return this.#reviewDispatchFailed(record, label, error); }
    if (!routed.ok) { console.log(`[review-dispatch] 未登记 ${repo} PR #${pr.number}：${routed.reason}`); return; }
    const key = `${repo}#${pr.number}`;
    if (this.reviewPosted.has(key)) return;
    this.reviewPosted.add(key);
    try {
      await dispatch.post(buildReviewRequest({ repo, pr: pr.number, branch: pr.headRefName || found.head, headSha: pr.headSha || '', session: record.id, project: record.project, round: 1, type: routed.route.reviewType, subject: routed.route.subject(pr.number) }));
      console.log(`[review-dispatch] 已登记审阅：${repo} PR #${pr.number}（会话 ${record.id.slice(0, 8)}）`);
    } catch (error) {
      this.reviewPosted.delete(key); // 投递失败允许之后重试
      this.#reviewDispatchFailed(record, `PR #${pr.number}`, error);
    }
  }

  #reviewDispatchFailed(record, label, error) {
    const reason = safeMessage(error);
    console.error(`[review-dispatch] 会话 ${record.id.slice(0, 8)} ${label} 审阅登记失败：${reason}`);
    if (!this.sessions.has(record.id)) return;
    this.#pushMessage(record, 'system', `【控制台】${label} 的审阅登记失败（${reason}），PR 本身不受影响。不要自己派发审阅或等待结果；控制台巡检会稍后重试登记，仍未派发请告诉主人。`);
  }


  // 主线目标部分更新（省略的顶层字段保留原值，额外字段忽略）；存档侧车同步落盘，重启/继续会话可读回。
  async updateMission(id, patch) {
    const key = String(id || '');
    const record = this.sessions.get(key);
    if (record?.kind === 'scheduling') throw new SchedulingSessionError('调度会话不使用会话主线', { status: 400 });
    if (patch?.autoSummary === true && record) {
      this.#ensureMissionLoaded(record);
      record._missionManualPending = true;
      if (!this.missionSummaryJobs.has(key)) {
        record.missionSummary = { status: 'pending' };
        if (record.status === 'idle' && !record.queue?.length) this.#runMissionSummaryJob(record);
      }
      return { mission: record.mission, missionSummary: record.missionSummary };
    }
    if (patch?.autoSummary === true) return this.#summarizeArchivedMission(key);
    this.missionSummaryCache.delete(key);
    if (!record) {
      if (!this.archive) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      try {
        const archived = await this.archive.read(key);
        if (archived.kind === 'scheduling') throw new SchedulingSessionError('调度会话不使用会话主线', { status: 400 });
      }
      catch (error) { if (error instanceof SchedulingSessionError) throw error; throw new SchedulingSessionError('调度会话不存在', { status: error.status || 404 }); }
      const saved = this.#readMissionSidecar(key);
      const mission = this.#mergeMissionInput(saved?.mission || null, patch);
      const count = saved?.missionAutoContinue?.consecutiveCount || 0;
      const manualItems = Object.hasOwn(patch, 'items') ? true : Boolean(saved?.missionItemsManual);
      try { this.#writeMissionSidecarData(key, mission, count, manualItems, saved?.missionReconciliation || null); }
      catch { throw new SchedulingSessionError('主线目标保存失败，请重试', { status: 500 }); }
      return { mission };
    }
    this.#ensureMissionLoaded(record);
    const previousItems = Array.isArray(record.mission?.items) ? record.mission.items : [];
    const mission = this.#mergeMissionInput(record.mission, patch);
    record.mission = mission;
    if (Object.hasOwn(patch, 'items')) {
      record.missionItemsManual = true;
      // #1501：主人显式给出 done 的子项记为「手工拍板勾选」，自动对账/自动归纳不得覆盖其勾选状态；
      // 未显式给 done 的子项仍可被已核验 PR 事实推进完成。
      record.missionManualChecks ||= {};
      if (Array.isArray(patch.items)) {
        const keep = new Set(mission.items.map(item => item.id));
        for (const id of Object.keys(record.missionManualChecks)) if (!keep.has(id)) delete record.missionManualChecks[id];
        patch.items.forEach((item, index) => {
          const merged = mission.items[index];
          if (!merged || !item || typeof item !== 'object' || typeof item.done !== 'boolean') return;
          const previous = previousItems.find(candidate => candidate.id === merged.id);
          if (!previous || previous.done !== item.done) record.missionManualChecks[merged.id] = item.done === true;
        });
      }
      // #1501：手工勾选状态随旁车对账记录持久化，重启/续跑后不被自动对账覆盖。
      record.missionReconciliation = {
        lastCheckedAt: record.missionReconciliation?.lastCheckedAt || '',
        prs: record.missionReconciliation?.prs || {},
        manualChecks: { ...record.missionManualChecks },
      };
    }
    try { this.#writeMissionSidecar(record); }
    catch { throw new SchedulingSessionError('主线目标保存失败，请重试', { status: 500 }); }
    this.#persist(record);
    return { mission };
  }

  // PRD R5/#1501：主线卡与可核验 PR 事实自动对账（纯本地：不调模型、不访问网络；调用方——pr-review-sweep/server——
  // 传入已核验事实）。facts 项 { number, repo, state?, verified? }：state 认 MERGED/CLOSED/OPEN（大小写不敏感）；
  // state 缺失或 verified===false 视为无法核验（GitHub 不可用/查询失败），只记 unknown——不覆盖已有可信状态、不虚报完成度。
  // MERGED 可推进匹配的自动 PR 子项完成；CLOSED（关闭未合并）绝不标记完成，且会纠正此前的误标完成。
  // 边界：只动目标会话主线中 repo+number 完全一致的 prs 条目，不一致/非法事实一律 skip，绝不跨仓跨项目写入；
  // 续跑：目标已关闭时沿 continuedFrom/continuedTo 链落到同项目当前存活接手会话；
  // 手工保护：主人显式拍板过勾选状态（missionManualChecks）的子项不被自动对账覆盖；子项清单本身从不被替换或删除。
  // 返回 { targetSessionId, applied, skipped, unknown, crossProject }。
  reconcileMissionPrFacts(id, facts, { project = null, at = null } = {}) {
    const sid = String(id || '').trim();
    if (!sid) throw new SchedulingSessionError('会话 id 不能为空', { status: 400 });
    if (!Array.isArray(facts)) throw new SchedulingSessionError('PR 对账事实必须是数组', { status: 400 });
    const chain = this.#resolveDeliveryInMemory(sid, { project, kind: null });
    if (chain?.crossProject === true || chain?.reason === 'cross_project') {
      return { targetSessionId: null, applied: 0, skipped: facts.length, unknown: 0, crossProject: true };
    }
    const targetId = chain?.reason === 'ok' ? chain.sessionId : (this.sessions.has(sid) ? sid : null);
    const record = targetId ? this.sessions.get(targetId) : null;
    if (!record || record.kind === 'scheduling' || record.closed || record.status === 'closed') {
      return { targetSessionId: null, applied: 0, skipped: facts.length, unknown: 0, crossProject: false };
    }
    this.#ensureMissionLoaded(record);
    const mission = record.mission;
    const trackedPrs = Array.isArray(mission?.prs) ? mission.prs : [];
    const checkedAt = typeof at === 'string' && at ? at : this.now().toISOString();
    const reconciliation = { lastCheckedAt: checkedAt, prs: { ...(record.missionReconciliation?.prs || {}) }, manualChecks: this.#sanitizeManualChecks(record.missionReconciliation?.manualChecks) };
    let applied = 0;
    let skipped = 0;
    let unknown = 0;
    let itemsTouched = false;
    const items = Array.isArray(mission?.items) ? mission.items.map(item => ({ ...item })) : [];
    for (const raw of facts) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { skipped += 1; continue; }
      const number = Number(raw.number);
      const repo = String(raw.repo ?? '').trim();
      if (!Number.isSafeInteger(number) || number <= 0 || !repo || repo.length > 120) { skipped += 1; continue; }
      const index = trackedPrs.findIndex(pr => Number(pr?.number) === number && String(pr?.repo ?? '').trim() === repo);
      if (index < 0) { skipped += 1; continue; } // 跨仓/跨 PR 边界：主线没在跟踪该 PR 就不写。
      const verified = raw.verified !== false;
      const upper = String(raw.state ?? '').trim().toUpperCase();
      const state = verified && ['MERGED', 'CLOSED', 'OPEN'].includes(upper) ? upper : 'UNKNOWN';
      const prev = trackedPrs[index] || {};
      const prevTrusted = ['MERGED', 'CLOSED', 'OPEN'].includes(String(prev.state ?? '').toUpperCase());
      // 无法核验时不覆盖已有可信状态；可信状态只接受可信核验更新。
      const nextState = state === 'UNKNOWN' ? (prevTrusted ? String(prev.state).toUpperCase() : 'UNKNOWN') : state;
      trackedPrs[index] = { ...prev, number, repo, state: nextState };
      reconciliation.prs[`${repo}#${number}`] = { number, repo, state, verified, checkedAt };
      if (state === 'UNKNOWN') { unknown += 1; continue; }
      applied += 1;
      const manualChecks = record.missionManualChecks && typeof record.missionManualChecks === 'object'
        ? record.missionManualChecks
        : this.#sanitizeManualChecks(record.missionReconciliation?.manualChecks);
      // #1501：#15 不得误伤 #150——按数字边界匹配子项文本中的 PR 编号。
      const itemRe = new RegExp(`#${number}(?!\\d)`);
      for (const item of items) {
        if (!item || typeof item.text !== 'string' || !itemRe.test(item.text)) continue;
        if (Object.hasOwn(manualChecks, item.id)) continue; // 主人手工拍板/勾选的子项不被自动对账覆盖。
        const done = state === 'MERGED'; // CLOSED 未合并绝不标记完成，并纠正误标。
        if (Boolean(item.done) !== done) { item.done = done; itemsTouched = true; }
      }
    }
    if (applied > 0 || unknown > 0) {
      const patch = { prs: trackedPrs.map(pr => ({ ...pr })) };
      if (itemsTouched) patch.items = items;
      record.mission = this.#mergeMissionInput(mission, patch);
      record.missionReconciliation = reconciliation;
      try { this.#writeMissionSidecar(record); } catch { /* 内存已对账，落盘失败不阻塞 */ }
      this.#persist(record);
    }
    return { targetSessionId: record.id, applied, skipped, unknown, crossProject: false };
  }

  #recordOwnerTurnDelta(record, userText, replyText) {
    if (!userText || isCloseoutNudge(userText) || record.kind === 'scheduling') return;
    const u = redactTitle(String(userText)).slice(0, 2000);
    const a = redactTitle(String(replyText || '')).slice(0, 4000);
    const chunk = `主人：${u}${a ? `\n助手：${a}` : ''}`;
    record._missionDeltaText = `${record._missionDeltaText ? `${record._missionDeltaText}\n\n` : ''}${chunk}`.slice(-MISSION_SUMMARY_DELTA_MAX);
    const nowMs = this.now().getTime();
    record._missionDirty = true;
    record._missionFirstDirtyAt ??= nowMs;
    record._missionLastOwnerTurnAt = nowMs;
  }

  #scheduleMissionSummary(record) {
    if (!record || record.closed || record.kind === 'scheduling') return;
    const clearTimer = () => { if (record.missionSummaryTimer) { clearTimeout(record.missionSummaryTimer); record.missionSummaryTimer = null; } };
    if (record._missionManualPending) {
      clearTimer();
      if (record.status === 'idle' && !record.queue?.length && !this.missionSummaryJobs.has(record.id)) void this.#runMissionSummaryJob(record);
      return;
    }
    if (!record._missionDirty) { clearTimer(); return; }
    if (this.missionSummaryJobs.has(record.id)) { clearTimer(); return; }
    clearTimer();
    const nowMs = this.now().getTime();
    const first = record._missionFirstDirtyAt || nowMs;
    const lastTurn = record._missionLastOwnerTurnAt || first;
    const dueAt = Math.min(lastTurn + this.missionSummaryQuietMs, first + this.missionSummaryMaxDeferMs);
    this.#armMissionSummaryTimer(record, Math.max(30, dueAt - nowMs));
  }

  #armMissionSummaryTimer(record, delayMs) {
    if (record.missionSummaryTimer) clearTimeout(record.missionSummaryTimer);
    record.missionSummaryTimer = setTimeout(() => {
      record.missionSummaryTimer = null;
      if (record.closed || this.sessions.get(record.id) !== record) return;
      if (this.missionSummaryJobs.has(record.id)) return;
      if (record._missionManualPending) {
        if (record.status === 'idle' && !record.queue?.length) void this.#runMissionSummaryJob(record);
        else this.#armMissionSummaryTimer(record, MISSION_SUMMARY_BUSY_RETRY_MS);
        return;
      }
      if (!record._missionDirty) return;
      if (record.status !== 'idle' || record.queue?.length) {
        this.#armMissionSummaryTimer(record, MISSION_SUMMARY_BUSY_RETRY_MS);
        return;
      }
      void this.#runMissionSummaryJob(record);
    }, delayMs);
  }

  async #summarizeArchivedMission(id) {
    if (!this.archive) throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    const archived = await this.archive.read(id).catch(() => null);
    if (!archived || archived.kind === 'scheduling') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
    const savedSidecar = this.#readMissionSidecar(id);
    const saved = savedSidecar?.mission || null;
    const savedItems = Array.isArray(saved?.items) ? saved.items : [];
    const input = buildMissionDeltaPrompt(saved?.goal || '', missionHistoryText(archived.messages || []).slice(-MISSION_SUMMARY_DELTA_MAX), '', savedItems);
    const job = (async () => {
      if (!this.summarizeMission) throw new SchedulingSessionError('自动归纳暂不可用，请稍后重试', { status: 503 });
      const parsed = normalizeMissionSummaryInput(await this.summarizeMission(input, {}));
      if (!parsed?.goal) throw new SchedulingSessionError('自动归纳暂不可用，请稍后重试', { status: 503 });
      const canAutoItems = !savedSidecar?.missionItemsManual && Array.isArray(parsed.items);
      const mission = this.#mergeMissionInput(saved, {
        goal: parsed.goal,
        ...(canAutoItems ? { items: reuseMissionItemIds(savedItems, parsed.items) } : {}),
      });
      this.#writeMissionSidecarData(id, mission, savedSidecar?.missionAutoContinue?.consecutiveCount || 0, Boolean(savedSidecar?.missionItemsManual), savedSidecar?.missionReconciliation || null);
      return { mission, historyIncomplete: true };
    })();
    return job;
  }

  async #collectSessionPrSnapshot(record) {
    if (!this.runtimeRoot || record.kind === 'scheduling') return { prs: [], text: '' };
    let tracked = {};
    try { tracked = JSON.parse(readFileSync(path.join(this.runtimeRoot, SWEEP_STATE_FILE), 'utf8'))?.prs || {}; } catch { return { prs: [], text: '' }; }
    const byKey = new Map();
    for (const item of Object.values(tracked || {})) {
      const number = Number(item?.number);
      if (!item || String(item.session || '') !== String(record.id) || !Number.isSafeInteger(number) || number <= 0) continue;
      const key = `${item.repo || ''}#${number}`;
      const prev = byKey.get(key);
      if (!prev || String(item.at || '') > String(prev.at || '')) byKey.set(key, item);
    }
    const candidates = [...byKey.values()].sort((a, b) => (a.done === b.done ? String(b.at || '').localeCompare(String(a.at || '')) : (a.done ? 1 : -1))).slice(0, 5);
    const prs = await Promise.all(candidates.map(async item => {
      const number = Number(item.number);
      const out = { number, repo: String(item.repo || ''), state: 'UNKNOWN', reviewDecision: '', ci: '', url: String(item.prUrl || '') };
      try {
        const live = await this.lookupMissionPr({ number, repo: out.repo, cwd: item.project || record.cwd });
        if (live?.number) {
          out.state = String(live.state || out.state).toUpperCase();
          out.url = String(live.url || out.url || '').slice(0, 300);
          out.reviewDecision = String(live.reviewDecision || '').slice(0, 40);
          out.ci = (ciSummaryFromRollup(live.statusCheckRollup) || String(live.ci || '')).slice(0, 20);
        }
      } catch { /* 本地缓存状态兜底，绝不影响主线归纳 */ }
      return out;
    }));
    const text = prs.map(p => `PR #${p.number}${p.repo ? `（${p.repo}）` : ''}：${p.state}${p.reviewDecision ? `，审阅 ${p.reviewDecision}` : ''}${p.ci ? `，${p.ci}` : ''}`).join('\n');
    return { prs, text };
  }

  #runMissionSummaryJob(record) {
    const id = record.id;
    if (this.missionSummaryJobs.has(id)) return this.missionSummaryJobs.get(id);
    const manual = Boolean(record._missionManualPending);
    record._missionManualPending = false;
    const run = async () => {
      try {
        let deltaText = String(record._missionDeltaText || '').trim();
        if (!deltaText) deltaText = missionHistoryText(record.messages).slice(-MISSION_SUMMARY_DELTA_MAX);
        record._missionDeltaText = '';
        record._missionDirty = false;
        record._missionFirstDirtyAt = null;
        record._missionLastOwnerTurnAt = null;
        const previousGoal = record.mission?.goal || '';
        const previousItems = Array.isArray(record.mission?.items) ? record.mission.items : [];
        const prSnap = await this.#collectSessionPrSnapshot(record);
        // #1501：模型无关对账——无论后续归纳成败，快照 PR 先并入主线卡并按已核验事实推进/保护子项。
        if (prSnap.prs.length || record.mission) {
          const existing = Array.isArray(record.mission?.prs) ? record.mission.prs : [];
          const merged = existing.map(pr => ({ ...pr }));
          for (const p of prSnap.prs) {
            const idx = merged.findIndex(pr => Number(pr?.number) === Number(p.number) && String(pr?.repo ?? '').trim() === String(p.repo ?? '').trim());
            // 已有可信状态（MERGED/CLOSED/OPEN）不被快照 UNKNOWN 覆盖。
            if (idx >= 0 && ['MERGED', 'CLOSED', 'OPEN'].includes(String(merged[idx].state ?? '').toUpperCase()) && String(p.state ?? '').toUpperCase() === 'UNKNOWN') continue;
            if (idx >= 0) merged[idx] = { ...p };
            else merged.push({ ...p });
          }
          record.mission = this.#mergeMissionInput(record.mission, { prs: merged });
        }
        if (prSnap.prs.length) {
          try {
            this.reconcileMissionPrFacts(record.id, prSnap.prs.map(p => ({ number: p.number, repo: p.repo, state: p.state, verified: p.state !== 'UNKNOWN' })));
          } catch { /* 对账失败绝不影响主线归纳 */ }
        }
        const input = buildMissionDeltaPrompt(previousGoal, deltaText || '（无新增片段）', prSnap.text, previousItems);
        const cacheKey = `${deltaText}\n${prSnap.text}`;
        const cached = this.missionSummaryCache.get(id);
        if (manual && cached?.cacheKey === cacheKey && this.now().getTime() - cached.at < MISSION_SUMMARY_CACHE_MS) {
          record.mission = this.#mergeMissionInput(record.mission, { prs: record.mission?.prs || [] });
          this.#writeMissionSidecar(record);
          record.missionSummary = { status: 'ready', historyIncomplete: cached.result.historyIncomplete, outdated: true };
          return cached.result;
        }
        record.missionSummary = { status: 'pending' };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), MISSION_SUMMARY_TIMEOUT_MS);
        timer.unref?.();
        try {
          if (!this.summarizeMission) throw new Error('轻量归纳模型不可用');
          const rawSummary = await this.summarizeMission(input, { signal: controller.signal });
          controller.signal.throwIfAborted();
          const parsed = normalizeMissionSummaryInput(rawSummary);
          if (!parsed?.goal) throw new Error('归纳返回为空');
          // 归纳期间主人手动改过 goal 时保留手动修改；主人手工维护过 items 时不覆盖清单。
          if ((record.mission?.goal || '') === previousGoal) {
            const canAutoItems = !record.missionItemsManual && Array.isArray(parsed.items);
            const patch = {
              goal: parsed.goal,
              prs: record.mission?.prs || [],
              ...(canAutoItems ? { items: reuseMissionItemIds(previousItems, parsed.items) } : {}),
            };
            record.mission = this.#mergeMissionInput(record.mission, patch);
            this.#writeMissionSidecar(record);
            this.#persist(record);
          }
          const response = { mission: record.mission, historyIncomplete: Boolean(record.continuedFrom || record._historyIncomplete) };
          this.missionSummaryCache.set(id, { cacheKey, result: response, at: this.now().getTime() });
          record.missionSummary = { status: 'ready', historyIncomplete: response.historyIncomplete, ...(record._missionDirty ? { outdated: true } : {}) };
          return response;
        } catch (error) {
          const reason = (safeMessage(error) || '自动归纳失败').slice(0, 200);
          record.missionSummary = { status: 'error', error: reason };
          console.warn(`[mission-summary] 会话 ${id.slice(0, 8)} 归纳失败：${reason}`);
          return null;
        } finally {
          clearTimeout(timer);
        }
      } catch (error) {
        record.missionSummary = { status: 'error', error: (safeMessage(error) || '自动归纳失败').slice(0, 200) };
        return null;
      }
    };
    const job = run();
    this.missionSummaryJobs.set(id, job);
    // 统一在外层清理任务登记：缓存同步命中、正常完成或异常任何路径都执行，杜绝僵尸 job 永久挡住后续归纳。
    job.then(() => {
      if (this.missionSummaryJobs.get(id) === job) this.missionSummaryJobs.delete(id);
      if (this.sessions.get(id) === record && !record.closed && (record._missionDirty || record._missionManualPending)) {
        this.#scheduleMissionSummary(record);
      }
    }, () => {
      if (this.missionSummaryJobs.get(id) === job) this.missionSummaryJobs.delete(id);
    });
    return job;
  }

  // #1501：手工勾选映射只认「字符串键 → 布尔值」的普通对象，其余一律丢弃。
  #sanitizeManualChecks(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter(([key, value]) => typeof key === 'string' && key.length > 0 && typeof value === 'boolean'));
  }

  #mergeMissionInput(current, patch) {
    try { return mergeMission(current, patch, { now: this.now }); }
    catch (error) {
      if (error instanceof MissionValidationError) throw new SchedulingSessionError(error.message, { status: 400 });
      throw error;
    }
  }

  #missionSidecarFile(id) {
    return this.archive?.root && id ? path.join(this.archive.root, `${id}.mission.json`) : null;
  }

  #tierSidecarFile(id) {
    return this.archive?.root && id && isArchiveId(String(id)) ? path.join(this.archive.root, `${id}.tier.json`) : null;
  }

  #readTierSidecar(id) {
    const file = this.#tierSidecarFile(id);
    if (!file) return null;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object') return null;
      const tier = typeof data.tier === 'string' && SESSION_TIERS.includes(data.tier) ? data.tier : null;
      const explicitTier = typeof data.explicitTier === 'string' && SESSION_TIERS.includes(data.explicitTier) ? data.explicitTier : null;
      return (tier || explicitTier) ? { tier, explicitTier } : null;
    } catch { return null; }
  }

  #writeTierSidecar(record) {
    const file = this.#tierSidecarFile(record?.id);
    if (!file || (!record.tier && !record.explicitTier)) return;
    mkdirSync(this.archive.root, { recursive: true, mode: 0o700 });
    const payload = {
      tier: typeof record.tier === 'string' && SESSION_TIERS.includes(record.tier) ? record.tier : null,
      explicitTier: typeof record.explicitTier === 'string' && SESSION_TIERS.includes(record.explicitTier) ? record.explicitTier : null,
    };
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    try { renameSync(tmp, file); }
    finally { try { unlinkSync(tmp); } catch { /* 已重命名 */ } }
  }

  #readMissionSidecar(id) {
    const file = this.#missionSidecarFile(id);
    if (!file) return null;
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object') return null;
      let mission = null;
      if (data.mission) {
        try { mission = mergeMission(null, data.mission); } catch { mission = null; }
        if (mission && typeof data.mission.updatedAt === 'string' && !Number.isNaN(Date.parse(data.mission.updatedAt))) {
          mission.updatedAt = data.mission.updatedAt;
        }
      }
      const rawCount = data.missionAutoContinue?.consecutiveCount ?? data.consecutiveCount;
      const missionItemsManual = Object.hasOwn(data, 'missionItemsManual')
        ? Boolean(data.missionItemsManual)
        : Boolean(mission?.items?.length);
      const rawRecon = data.missionReconciliation;
      const missionReconciliation = rawRecon && typeof rawRecon === 'object' && !Array.isArray(rawRecon)
        ? { lastCheckedAt: typeof rawRecon.lastCheckedAt === 'string' ? rawRecon.lastCheckedAt : '', prs: rawRecon.prs && typeof rawRecon.prs === 'object' && !Array.isArray(rawRecon.prs) ? rawRecon.prs : {}, manualChecks: this.#sanitizeManualChecks(rawRecon.manualChecks) }
        : null;
      return { mission, missionItemsManual, missionAutoContinue: { consecutiveCount: Number.isSafeInteger(rawCount) && rawCount > 0 ? rawCount : 0 }, missionReconciliation };
    } catch { return null; }
  }

  #ensureMissionLoaded(record) {
    if (record._missionLoaded) return;
    record._missionLoaded = true;
    const saved = this.#readMissionSidecar(record.id);
    if (saved?.mission && !record.mission) record.mission = saved.mission;
    if (record.missionItemsManual === undefined) record.missionItemsManual = Boolean(saved?.missionItemsManual);
    const savedCount = saved?.missionAutoContinue?.consecutiveCount || 0;
    if (!record.missionAutoContinue || (!record.missionAutoContinue.consecutiveCount && savedCount)) {
      record.missionAutoContinue = { consecutiveCount: savedCount };
    }
    record.mission ??= null;
    record.missionAutoContinue ||= { consecutiveCount: 0 };
    // #1501：旁车已带对账状态时载入，重启/续跑后对账记录不丢。
    if (!record.missionReconciliation && saved?.missionReconciliation) record.missionReconciliation = saved.missionReconciliation;
    // #1501：内存里没有手工勾选映射时，从旁车对账记录恢复，重启后手工拍板不被自动对账覆盖。
    if (record.missionManualChecks === undefined) {
      const savedManual = this.#sanitizeManualChecks(record.missionReconciliation?.manualChecks);
      if (Object.keys(savedManual).length) record.missionManualChecks = savedManual;
    }
  }

  #writeMissionSidecarData(id, mission, consecutiveCount, missionItemsManual = false, reconciliation = null) {
    const file = this.#missionSidecarFile(id);
    if (!file || (!mission && !consecutiveCount && !missionItemsManual)) return;
    mkdirSync(this.archive.root, { recursive: true, mode: 0o700 });
    const payload = { mission: mission || null, missionItemsManual: Boolean(missionItemsManual), missionAutoContinue: { consecutiveCount: Math.max(0, Number(consecutiveCount) || 0) },
      // #1501：可核验对账状态与最后核验时间随旁车持久化，重启/续跑不丢。
      ...(reconciliation && typeof reconciliation === 'object' ? { missionReconciliation: {
        lastCheckedAt: typeof reconciliation.lastCheckedAt === 'string' ? reconciliation.lastCheckedAt : '',
        prs: reconciliation.prs && typeof reconciliation.prs === 'object' && !Array.isArray(reconciliation.prs) ? reconciliation.prs : {},
        // #1501：手工勾选映射随旁车持久化（仅普通对象且值为布尔时保留）。
        ...(Object.keys(this.#sanitizeManualChecks(reconciliation.manualChecks)).length ? { manualChecks: this.#sanitizeManualChecks(reconciliation.manualChecks) } : {}),
      } } : {}) };
    const tmp = `${file}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
    try { renameSync(tmp, file); }
    finally { try { unlinkSync(tmp); } catch { /* 已重命名 */ } }
  }

  #writeMissionSidecar(record) {
    this.#writeMissionSidecarData(record.id, record.mission || null, record.missionAutoContinue?.consecutiveCount || 0, Boolean(record.missionItemsManual), record.missionReconciliation || null);
  }

  // 回合末本地门检（0 额外模型调用）：只读本地账本与状态，单测可直接驱动。
  runMissionGate(record, reply, overrides = {}) {
    try {
      this.#ensureMissionLoaded(record);
      const facts = {};
      if (overrides.hasOpenReviewTracking === undefined) {
        facts.hasOpenReviewTracking = false;
        if (this.runtimeRoot) {
          try {
            const state = JSON.parse(readFileSync(path.join(this.runtimeRoot, SWEEP_STATE_FILE), 'utf8'));
            facts.hasOpenReviewTracking = hasSessionOpenReviewTracking(state, record.id);
          } catch { facts.hasOpenReviewTracking = false; }
        }
      }
      if (overrides.hasScheduledTimer === undefined || overrides.hasExternalWake === undefined) {
        facts.hasScheduledTimer = false;
        facts.hasExternalWake = Boolean(record.hub?.pendingEventIds?.length);
        if (this.runtimeRoot) {
          try {
            const snap = JSON.parse(readFileSync(path.join(this.runtimeRoot, 'state', 'hub-snapshot.json'), 'utf8'));
            const hubState = snap?.state && typeof snap.state === 'object' ? snap.state : snap;
            const laneSuffix = `:${record.id}`;
            facts.hasScheduledTimer = (Array.isArray(hubState?.timers) ? hubState.timers : []).some(item => item
              && (item.sessionId === record.id || String(item.lane || '') === `scheduling:${record.id}` || String(item.lane || '').endsWith(laneSuffix)));
            if (!facts.hasExternalWake) {
              facts.hasExternalWake = (Array.isArray(hubState?.runs) ? hubState.runs : []).some(run => run
                && ['queued', 'claimed', 'running'].includes(String(run.state || '')) && String(run.subject || '').includes(String(record.id)));
            }
          } catch { /* 无本地 Hub 快照时按无定时/外部在途处理 */ }
        }
      }
      let openDecisions = Array.isArray(record.pendingDecisions) ? record.pendingDecisions : [];
      try { openDecisions = record.decisions ? pendingDecisions(record.decisions) : openDecisions; } catch { /* 保留数组兜底 */ }
      const decision = evaluateTurnGate({
        kind: record.kind || 'scheduling',
        status: record.status || 'idle',
        closed: record.closed === true,
        closing: record.status === 'closing',
        pendingPermissions: record.pendingPermissions,
        pendingDecisions: openDecisions,
        reply,
        mission: record.mission,
        consecutiveCount: record.missionAutoContinue?.consecutiveCount || 0,
        queueLength: record.queue?.length || 0,
        workerSession: record.workerSession === true,
        ...facts,
        ...overrides,
      });
      if (decision.action === 'continue') {
        record.missionAutoContinue = { consecutiveCount: decision.consecutiveCount };
        this.#pushMessage(record, 'system', decision.prompt, { gateAuto: true });
        try { this.#writeMissionSidecar(record); } catch { /* 内存计数已生效 */ }
        this.#runTurn(record, decision.prompt, [], { gateAuto: true });
      } else if (decision.action === 'stop') {
        this.#pushMessage(record, 'system', decision.prompt, { gateAuto: true });
        try { this.#writeMissionSidecar(record); } catch { /* 保持当前计数 */ }
      }
      return decision;
    } catch {
      return { action: 'skip', reason: 'gate-error' };
    }
  }

  #pushMessage(record, role, text, extra = {}) {
    if (role === 'user') record.quotaNotice = false;
    if (role === 'user' && !isCloseoutNudge(text) && record.closeoutAsk?.status === 'pending') record.closeoutAsk = null;
    record.messages.push({ role, text, at: this.now().toISOString(), ...extra });
    record.updatedAt = this.now().toISOString();
    this.#persist(record);
  }

  #startTaskTitle(record, input) {
    if (record.taskTitleLocked || record.titleAttempt) return;
    const source = taskTitleSource(input);
    if (!source) return;
    record.taskTitle = initialTaskTitle(input);
    record.titleFromHost = !record.hub;
    if (!record.titleFromHost && !this.summarizeTitle) {
      this.#lockTaskTitle(record);
      return;
    }
    const controller = new AbortController();
    const finish = (title, reason) => {
      if (controller.signal.aborted || this.sessions.get(record.id) !== record) return;
      if (reason) console.warn(`[session-title] ${record.id.slice(0, 8)} 摘要${reason}，使用本地标题`);
      this.#lockTaskTitle(record, title || record.taskTitle);
    };
    const timer = setTimeout(() => {
      const result = record.titleResult || { reason: this.summarizeTitle ? '超时' : '' };
      finish(result.title, result.reason);
    }, this.titleTimeoutMs);
    timer.unref();
    controller.signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    record.titleAttempt = controller;
    if (!this.summarizeTitle) return;
    const saveResult = result => {
      if (controller.signal.aborted) return;
      if (record.titleFromHost) record.titleResult = result;
      else finish(result.title, result.reason);
    };
    Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return this.summarizeTitle(source, { signal: controller.signal });
    }).then(
      value => saveResult(diagnoseTaskTitleResult({ value })),
      error => saveResult(diagnoseTaskTitleResult({ error })),
    );
  }

  #lockTaskTitle(record, title = record.taskTitle) {
    if (record.taskTitleLocked || this.sessions.get(record.id) !== record) return;
    record.taskTitle = title;
    record.taskTitleLocked = true;
    record.titleFromHost = false;
    record.titleAttempt?.abort();
    delete record.titleResult;
    this.#persist(record);
  }

  // 本轮回复入转录：收口催办（【会话收口自检】）触发的这一轮，若回复带【收口汇报】段，按 closeout 角色落转录——
  // 会话新回复推送只认 agent 角色，收口汇报因此不推送（spec §1 口径：只写转录不推送）；其余回复照旧按 agent。
  #pushReply(record, text) {
    const report = record.closeoutRound === true && isCloseoutReport(text);
    record.closeoutRound = false;
    if (report) text = ensureCloseoutMission(text);
    this.#pushMessage(record, report ? 'closeout' : 'agent', text);
    record.quotaNotice = !report && isQuotaNotice(text);
    // design:closeout-ask-close-card 主线有完成陈述且收口事项完成时才可发关闭卡。
    // 卡待选时不重发、不催（一直不点则一直在）；选保留后，只有下一次收口汇报再次全部完成才会再问。
    if (report) {
      const canClose = isCloseoutReportComplete(text) && !record.queue?.length;
      if (!canClose && record.closeoutAsk?.status === 'pending') record.closeoutAsk = null;
      if (canClose && record.closeoutAsk?.status !== 'pending') record.closeoutAsk = { status: 'pending', askedAt: this.now().toISOString(), error: null };
    }
  }

  // 收口完成卡的点选（网页与 App 经 upgrade 路由的 choice 传入）：close = 关闭会话，keep = 保留。
  // design:closeout-ask-close-no-auto 关闭只由主人点出来：巡检与汇报本身从不调用 close。
  // design:closeout-ask-close-keep 选保留：卡收起，同一轮不再问；下一次收口完成才再出卡。
  // 关闭失败（如会话仍在运行一轮）如实带回原因，卡保持待选。
  async answerCloseoutAsk(record, choice) {
    const card = record.closeoutAsk;
    if (!card) throw new SchedulingSessionError('这个会话没有「收口已完成」卡', { status: 400 });
    if (card.status !== 'pending') throw new SchedulingSessionError('这张卡已经选过了', { status: 409 });
    if (choice === 'keep') {
      Object.assign(card, { status: 'keep', error: null, chosenAt: this.now().toISOString() });
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return { origin: toPublicSession(record), session: null, originClosed: false, closePending: false, closeError: null };
    }
    try {
      if (['running', 'initializing'].includes(record.status)) throw new SchedulingSessionError('会话还在运行一轮，暂时不能关闭；这一轮结束后再点关闭', { status: 409 });
      await this.close(record.id);
    } catch (error) {
      card.error = safeMessage(error);
      throw error;
    }
    Object.assign(card, { status: 'close', error: null, chosenAt: this.now().toISOString() });
    return { origin: toPublicSession(record), session: null, originClosed: true, closePending: false, closeError: null };
  }

  #persist(record) {
    if ((this.backgroundWorker || record.readOnlyWorker) && record.workerSession) return;
    if (!this.archive) return;
    this.#ensureMissionLoaded(record);
    try { this.#writeMissionSidecar(record); } catch { /* 主存档写穿仍继续 */ }
    const saved = this.archive.save({
      id: record.id,
      kind: record.kind || 'scheduling',
      planApproved: record.planApproved === true,
      platform: record.platform || null,
      project: record.project,
      agent: record.agent,
      prompt: record.prompt,
      taskTitle: record.taskTitle,
      taskTitleLocked: record.taskTitleLocked,
      continuedFrom: record.continuedFrom,
      messages: record.messages,
      artifacts: Array.isArray(record.artifacts) ? record.artifacts : [],
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      closedAt: ['closing', 'closed'].includes(record.status) ? record.updatedAt : null,
      continuedTo: record.continuedTo || null,
      endStatus: ['closing', 'closed'].includes(record.status) ? 'closed' : record.status === 'error' ? 'error' : 'active',
    }).catch(() => {
      if (!this.archiveWarned) { this.archiveWarned = true; console.error('[scheduling-session] 会话存档写入失败，已降级为内存会话'); }
    });
    if (record.hub) this.#persistHubState(record);
    return saved;
  }

  // #92 Hub 恢复凭据旁车：通用存档 normalizeRecord 只保留固定字段，数字 event id / turn
  // 必须写穿到 console-sessions 才能在重启后逐个 readStatus 对账（不改 session-archive.mjs）。
  // #102：旁车同时承载 close 终态（closed:true）；终态 sticky，且可按需抛错（终态写入失败不得静默）。
  #persistHubState(record, { throwOnError = false } = {}) {
    if (!this.archive?.root) return;
    // #96：没有合法数字 lastEventId 就不写旁车，杜绝给旧存档伪造 Hub 形态。
    // P1-2：孤儿基线（lastEventId=0）已承载 reconciled 去重集合时必须落盘，否则重启后
    // 孤儿重新匹配同一 run 并重复追加对账回复；仅放宽去重场景，#96 旧档口径不变。
    const orphanDedupState = record.hub.lastEventId === 0
      && ((Array.isArray(record.hub.reconciledRunIds) && record.hub.reconciledRunIds.length > 0)
        || (Array.isArray(record.hub.reconciledEventIds) && record.hub.reconciledEventIds.length > 0)
        || (Number.isSafeInteger(record.hub.reconciledFloorRunId) && record.hub.reconciledFloorRunId > 0));
    if (!hasHubShape(record.hub) && !orphanDedupState) return;
    const file = path.join(this.archive.root, `${record.id}.hub.json`);
    let existing = null;
    try { existing = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 无旁车或不可读：按新写处理 */ }
    const payload = {
      sessionId: record.hub.sessionId,
      subject: record.hub.subject,
      turn: record.hub.turn,
      lastEventId: record.hub.lastEventId,
      runId: record.hub.runId ?? null,
      summaryEventId: record.hub.summaryEventId ?? null,
      lastAgent: record.hub.lastAgent ?? null,
      pendingEventIds: Array.isArray(record.hub.pendingEventIds) ? [...record.hub.pendingEventIds] : [],
      reconciledRunIds: Array.isArray(record.hub.reconciledRunIds) ? record.hub.reconciledRunIds.slice(-500) : [],
      ...(Number.isSafeInteger(record.hub.reconciledFloorRunId) && record.hub.reconciledFloorRunId > 0
        ? { reconciledFloorRunId: record.hub.reconciledFloorRunId }
        : {}),
      reconciledEventIds: Array.isArray(record.hub.reconciledEventIds) ? record.hub.reconciledEventIds.slice(-500) : [],
      ...(Array.isArray(record.hub.pendingMessages) && record.hub.pendingMessages.length
        ? { pendingMessages: record.hub.pendingMessages }
        : {}),
    };
    if (existing?.closed === true || isHubTerminal(record)) payload.closed = true;
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 });
      renameSync(tmp, file);
    } catch (error) {
      if (throwOnError) throw new SchedulingSessionError(`关闭调度会话失败：终态写入失败（${safeMessage(error)}）`, { status: 500 });
      if (!this.archiveWarned) { this.archiveWarned = true; console.error(`[scheduling-session] Hub 恢复凭据写入失败：${safeMessage(error)}`); }
    } finally {
      try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ }
    }
  }

  // #1381：直读原始存档，记录 boot mark 翻转前仍为 active 的 id 集合。
  // boot mark（loadAllDetailed markActive）会把 active 翻成 interrupted，恢复读取时必须
  // 看到翻转前状态；损坏或缺失文件不参与孤儿判定，由 loadAllDetailed 照常报错。
  #preBootActiveArchiveIds() {
    const ids = new Set();
    if (!this.archive?.root) return ids;
    let names = [];
    try { names = readdirSync(this.archive.root); } catch { return ids; }
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        const record = JSON.parse(readFileSync(path.join(this.archive.root, name), 'utf8'));
        if (record?.endStatus === 'active') ids.add(String(record.id || name.replace(/\.json$/, '')));
      } catch { /* 损坏档不进孤儿集合 */ }
    }
    return ids;
  }

  // #1381 孤儿判定：仍是 active 的调度会话，因旁车丢失/转录为空而掉出活动列表。
  // 已关闭、已中断、已被后继续跑的存档一律不算孤儿（#96 规则不变）；
  // 非 Hub 时代的普通历史档也排除，除非它带着 scheduling:<sid> 唤醒来源。
  #isOrphanSchedulingArchive(item) {
    if (!item || (item.kind || 'scheduling') !== 'scheduling') return false;
    if (item.endStatus !== 'active') return false;
    if (String(item.continuedTo || '').trim()) return false;
    if (item.agent !== HUB_SCHEDULING_AGENT_LABEL && !this.#hasSchedulingWakeSource(item)) return false;
    return true;
  }

  #hasSchedulingWakeSource(item) {
    const subject = schedulingSubject(String(item?.id || ''));
    return Array.isArray(item?.messages) && item.messages.some(message => (
      String(message?.lane || '') === subject || String(message?.subject || '') === subject
    ));
  }

  // 孤儿调度会话补建旁车基准：lastEventId=0 表示「从零开始对账」，不伪造历史事件号。
  #writeOrphanHubBaseline(record) {
    if (!this.archive?.root || record.hub?.lastEventId !== 0) return false;
    const file = path.join(this.archive.root, `${record.id}.hub.json`);
    // P1-2：补建基线不得抹掉旧旁车已记录的 reconciled 去重集合，否则重启后重复对账追加回复。
    let prior = null;
    try { prior = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 无旧旁车：写裸基线 */ }
    const cleanIds = list => (Array.isArray(list) ? list : []).filter(id => Number.isSafeInteger(id) && id > 0);
    const mergeIds = (a, b) => [...new Set([...cleanIds(a), ...cleanIds(b)])];
    const reconciledRunIds = mergeIds(record.hub.reconciledRunIds, prior?.reconciledRunIds).slice(-500);
    const reconciledEventIds = mergeIds(record.hub.reconciledEventIds, prior?.reconciledEventIds).slice(-500);
    const floors = [record.hub.reconciledFloorRunId, prior?.reconciledFloorRunId].filter(id => Number.isSafeInteger(id) && id > 0);
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({
        sessionId: record.id,
        subject: record.hub.subject || schedulingSubject(record.id),
        turn: 1,
        lastEventId: 0,
        runId: null,
        ...(reconciledRunIds.length ? { reconciledRunIds } : {}),
        ...(floors.length ? { reconciledFloorRunId: Math.max(...floors) } : {}),
        ...(reconciledEventIds.length ? { reconciledEventIds } : {}),
      }), { mode: 0o600 });
      renameSync(tmp, file);
      return true;
    } catch (error) {
      if (!this.archiveWarned) { this.archiveWarned = true; console.error(`[scheduling-session] 孤儿调度会话旁车补建失败：${safeMessage(error)}`); }
      return false;
    } finally {
      try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ }
    }
  }

  #readHubState(id) {
    if (!this.archive?.root) return null;
    try { return JSON.parse(readFileSync(path.join(this.archive.root, `${id}.hub.json`), 'utf8')); }
    catch { return null; }
  }

  #recordReconciledHubTurn(record, { eventId = null, runId = null } = {}) {
    const hub = record.hub;
    if (!hub) return;
    // shortcut: 旁车去重窗口保留最近 500 个已对账 runId/eventId，超越 /v1/state 翻页范围；单会话长期突破 500 轮并发积压时可改游标水位。
    hub.reconciledRunIds ||= [];
    hub.reconciledEventIds ||= [];
    const numRun = Number(runId);
    if (Number.isSafeInteger(numRun) && numRun > 0 && !hub.reconciledRunIds.includes(numRun)) {
      hub.reconciledRunIds.push(numRun);
      if (hub.reconciledRunIds.length > 500) {
        const evicted = hub.reconciledRunIds.splice(0, hub.reconciledRunIds.length - 500);
        hub.reconciledFloorRunId = Math.max(hub.reconciledFloorRunId || 0, ...evicted);
      }
    }
    const numEv = Number(eventId);
    if (Number.isSafeInteger(numEv) && numEv > 0 && !hub.reconciledEventIds.includes(numEv)) {
      hub.reconciledEventIds.push(numEv);
      if (hub.reconciledEventIds.length > 500) hub.reconciledEventIds.splice(0, hub.reconciledEventIds.length - 500);
    }
  }

  // 第一套无模型巡检（如 dag-stall / 后台 202 建链失败 / 卡片退回）投向 subject=scheduling:<id> 的唤醒轮次：
  // 按 /v1/state runs 列表按时间顺序将已完成回复落入 messages，并通过 reconciledRunIds 去重。
  async #reconcilePassiveHubRuns(record, { stateSnapshot = undefined } = {}) {
    const hub = record.hub;
    if (!hub || isHubTerminal(record)) return;
    const state = stateSnapshot !== undefined ? stateSnapshot : await this.#readHubSnapshot();
    const runs = Array.isArray(state?.runs) ? state.runs : [];
    if (!runs.length) return;
    hub.reconciledRunIds ||= [];
    const activeEventRunIds = new Set(
      Object.values(hub.eventStates || {})
        .map(entry => Number(entry?.runId))
        .filter(id => Number.isSafeInteger(id) && id > 0),
    );
    const subject = hub.subject;
    const matched = runs
      .filter(item => {
        if (!item || typeof item !== 'object') return false;
        if (item.subject === subject || item.lane === subject) return true;
        return Array.isArray(item.events) && item.events.some(ev => ev?.subject === subject);
      })
      .sort((a, b) => Number(a?.id ?? a?.run ?? 0) - Number(b?.id ?? b?.run ?? 0));

    const floorRunId = Number.isSafeInteger(hub.reconciledFloorRunId) && hub.reconciledFloorRunId > 0 ? hub.reconciledFloorRunId : 0;
    const turnEventPrefix = `console:${hub.sessionId}:turn:`;
    const hasPendingUserEvents = Boolean(hub.pendingEventIds?.length);
    let changed = false;
    for (const item of matched) {
      const runId = Number(item?.id ?? item?.run);
      if (!Number.isSafeInteger(runId) || runId <= 0) continue;
      if (runId <= floorRunId || hub.reconciledRunIds.includes(runId) || activeEventRunIds.has(runId)) continue;
      if (hasPendingUserEvents && Array.isArray(item.events) && item.events.some(ev => String(ev?.id || '').startsWith(turnEventPrefix))) continue;
      const finished = ['done', 'nothing', 'completed', 'succeeded'].includes(item.state);
      const failedOrCancelled = ['failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused'].includes(item.state);
      if (finished) {
        const full = readFinalMessage({ root: this.runtimeRoot, runId });
        const reply = full || (typeof item.summary === 'string' ? item.summary : '');
        this.#recordReconciledHubTurn(record, { runId });
        if (item.agent) hub.lastAgent = item.agent;
        hub.runId = runId;
        hub.lastState = item.state;
        if (reply) this.#pushReply(record, reply);
        if (hub.passiveRunId === runId) hub.passiveRunId = null;
        if (!(hub.pendingEventIds?.length)) {
          record.status = 'idle';
          record.turnStartedAt = null;
          record.liveText = '';
          record.activity = '';
        }
        changed = true;
      } else if (failedOrCancelled) {
        this.#recordReconciledHubTurn(record, { runId });
        if (hub.passiveRunId === runId) {
          hub.passiveRunId = null;
          if (!(hub.pendingEventIds?.length)) {
            record.status = 'idle';
            record.turnStartedAt = null;
            record.liveText = '';
            record.activity = '';
          }
        }
        changed = true;
      } else if (mapHubStateToStatus(item.state) === 'running' && !(hub.pendingEventIds?.length)) {
        hub.passiveRunId = runId;
        hub.runId = runId;
        hub.lastState = item.state;
        record.status = 'running';
        record.turnStartedAt ||= item.claimedAt || item.createdAt || this.now().toISOString();
        changed = true;
      }
    }
    if (changed) {
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
    }
  }

  async #drainHubPendingMessages(record) {
    const hub = record.hub;
    if (!hub || isHubTerminal(record) || record.status === 'error' || record.hubSending || hub.draining) return;
    if (record.stopReason === 'interrupted' || !(hub.pendingMessages?.length)) return;
    hub.draining = true;
    try {
      while (hub.pendingMessages.length && this.#canDispatchNextHubEvent(record) && !isHubTerminal(record)) {
        const next = hub.pendingMessages[0];
        const turn = hub.turn + 1;
        const hubState = await this.#readHubSnapshot();
        const turnRecord = next.passphraseDag
          ? { ...record, guide: `${record.guide || buildSchedulingPrompt({ project: record.project, writableDir: this.writableDir, hub: true })}${passphraseContextNote(next.passphraseDag)}` }
          : record;
        let result;
        try {
          const messageText = await this.#hubTurnText(turnRecord, turn, next.text, { hubState });
          this.#checkWorkspace(record);
          this.#beginArtifactTurn(record, turn);
          result = await this.hubScheduling.postTurn({ sessionId: hub.sessionId, turn, project: record.project, text: messageText });
        } catch (error) {
          record.status = 'unknown';
          record.error = `Hub 状态待复核：${safeMessage(error)}`;
          record.updatedAt = this.now().toISOString();
          this.#persist(record);
          break;
        }
        hub.pendingMessages.shift();
        const evId = numericEventId(result);
        hub.turn = turn;
        hub.lastEventId = evId;
        if (evId && !hub.pendingEventIds.includes(evId)) hub.pendingEventIds.push(evId);
        hub.runId = null;
        hub.lastLiveAt = null;
        record.activity = '';
        record.liveText = '';
        record.status = 'unknown';
        record.turnStartedAt ||= this.now().toISOString();
        record.stopReason = null;
        record.closeoutRound = Boolean(next.closeoutRound);
        if (!record.closeoutRound) this.#startTaskTitle(record, next.rawText || next.text);
        this.#pushMessage(record, 'user', next.text);
        if (evId) await this.#reconcileHubRun(record, evId);
      }
    } finally {
      hub.draining = false;
    }
  }

  async #reconcileHubSession(record, { onlyEventId = null, throwOnError = false, forceLastEvent = false, scanPassive = true } = {}) {
    const hub = record.hub;
    if (!hub || !this.hubScheduling?.readStatus) return null;
    hub.pendingEventIds ||= [];
    hub.reconciledRunIds ||= [];
    hub.reconciledEventIds ||= [];
    hub.pendingMessages ||= [];
    hub.eventStates ||= {};

    const targets = onlyEventId
      ? [Number(onlyEventId)]
      : hub.pendingEventIds.length
        ? [...hub.pendingEventIds]
        : (forceLastEvent && hub.lastEventId ? [Number(hub.lastEventId)] : []);

    let lastRun = null;
    for (const evId of targets) {
      const outcome = await this.#reconcileHubRun(record, evId, { throwOnError });
      if (outcome === HUB_RECONCILE_READ_FAILED) return null;
      lastRun = outcome;
    }
    if (scanPassive && !onlyEventId) {
      await this.#reconcilePassiveHubRuns(record).catch(() => {});
    }
    if (!onlyEventId && hub.pendingMessages.length && this.#canDispatchNextHubEvent(record)) {
      await this.#drainHubPendingMessages(record);
    }
    return lastRun;
  }

  // #92 经 GET /v1/events/<数字 id> 的 runs[0] 对账 status/runId。
  // throwOnError=true 用于恢复路径（失败要可见）；其余路径如实标 unknown/待复核并保留输入。
  async #reconcileHubRun(record, eventId, { throwOnError = false } = {}) {
    if (!eventId || !this.hubScheduling?.readStatus) return null;
    const numEventId = Number(eventId);
    // #100：记下本次对账时刻，供 list() 的节流判断；失败路径同样计时，避免抖动时反复打 Hub。
    if (record.hub) record.hub.lastReconcileAt = Date.now();
    let payload;
    try {
      payload = await this.hubScheduling.readStatus({ eventId: numEventId });
    } catch (error) {
      if (throwOnError) throw error;
      record.status = 'unknown';
      record.error = `Hub 状态待复核：${safeMessage(error)}`;
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return HUB_RECONCILE_READ_FAILED;
    }
    const hub = record.hub;
    hub.pendingEventIds ||= [];
    hub.reconciledRunIds ||= [];
    hub.reconciledEventIds ||= [];
    hub.eventStates ||= {};

    const run = readHubRun(payload);
    if (!run) {
      hub.eventStates[numEventId] = { runId: null, state: null };
      // 事件已入库却没有 run：区分「没有规则接」「规则被暂停跳过」与「刚入库还没派」，
      // 前两种是终态，必须明说，否则界面一直「待复核」，主人只能猜（2026-12-03 另一台机器事故）。
      const blocked = hubEventBlockedReason(payload);
      if (blocked) {
        hub.pendingEventIds = hub.pendingEventIds.filter(id => id !== numEventId);
        delete hub.eventStates[numEventId];
        if (hub.lastEventId === numEventId || !hub.pendingEventIds.length) {
          record.status = 'error';
          record.error = blocked;
          record.turnStartedAt = null;
          record.activity = '';
        }
      } else if (hub.lastEventId === numEventId) {
        record.status = 'unknown';
      }
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return null;
    }

    hub.eventStates[numEventId] = { runId: run.runId ?? null, state: run.state ?? null };
    // worker 结论回显到会话转录：同一事件只追加一次，重启/重复对账不重复。
    // 中台 summary 只是最后一条消息的第一行；轮次结束后优先从本机执行目录读回完整回复，读不到才退回 summary。
    const finished = ['done', 'nothing', 'completed', 'succeeded'].includes(run.state);
    const failedOrCancelled = ['failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused'].includes(run.state);
    const terminal = finished || failedOrCancelled;
    const alreadyEchoed = hub.summaryEventId === numEventId
      || hub.reconciledEventIds.includes(numEventId)
      || (Number.isSafeInteger(Number(run.runId)) && hub.reconciledRunIds.includes(Number(run.runId)));
    if (finished && !alreadyEchoed) {
      const full = run.runId ? readFinalMessage({ root: this.runtimeRoot, runId: run.runId }) : null;
      const reply = full || (run.summary ? String(run.summary) : '');
      this.#recordReconciledHubTurn(record, { eventId: numEventId, runId: run.runId });
      hub.summaryEventId = numEventId;
      if (reply) this.#pushReply(record, reply);
    } else if (terminal) {
      this.#recordReconciledHubTurn(record, { eventId: numEventId, runId: run.runId });
    }
    if (terminal) {
      hub.pendingEventIds = hub.pendingEventIds.filter(id => id !== numEventId);
      delete hub.eventStates[numEventId];
    }

    // 本轮执行者：/v1/events 不带 agent，刚结束的轮次在 /v1/state 当前页里找。找不到（读失败、已翻页）就清空，
    // 让下一轮退回现场查找，绝不让上上一轮的旧值冒充上一轮。只在本事件仍是会话最新事件时才记。
    let agent = null;
    if (terminal && hub.lastEventId === numEventId) {
      const state = await this.#readHubSnapshot();
      agent = (Array.isArray(state?.runs) ? state.runs : []).find(item => Number(item?.id ?? item?.run) === Number(run.runId))?.agent || null;
    }
    // 等待期间用户可能已发出下一轮：旧事件的对账不得覆盖新一轮的 runId/状态（否则新一轮不再被轮询、打断也会打错轮）。
    if (hub.lastEventId !== numEventId) {
      this.#persist(record);
      return run;
    }
    if (terminal && hub.pendingEventIds.length) {
      const remaining = hub.eventStates[hub.pendingEventIds[0]];
      if (remaining?.runId) hub.runId = remaining.runId;
      if (remaining?.state) {
        hub.lastState = remaining.state;
        record.status = mapHubStateToStatus(remaining.state);
      }
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      return run;
    }
    if (terminal) { hub.lastAgent = agent; record.turnStartedAt = null; record.liveText = ''; record.activity = ''; this.#finishArtifactTurn(record); }
    if (run.runId) hub.runId = run.runId;
    hub.lastState = run.state ?? null;
    // 排队/启动失败重试的人话：只在 queued 时读一次 /v1/state（共享 1s 缓存），其余状态清空。
    hub.queuedText = run.state === 'queued' ? queuedActivityText({ run, state: await this.#readHubSnapshot(), capacity: this.workerCapacity }) : '';
    record.status = mapHubStateToStatus(run.state);
    if (typeof record.error === 'string' && HUB_TRANSIENT_ERRORS.some(prefix => record.error.startsWith(prefix))) record.error = null;
    // 被停止的轮次如实写明，不让「已停止」混同于「出了问题」。
    if (run.state === 'cancelled' && !record.error) record.error = '本轮已停止（run 被取消），可直接发下一条消息继续。';
    // failed/error/cancelled 等一切非运行终态都不留 liveText：buildComposerView 只看文本非空，
    // 残留 partial 会让失败会话永远挂一个「正在输出」假气泡（review P2-2）。
    if (record.status !== 'running' && record.status !== 'unknown') record.liveText = '';
    record.updatedAt = this.now().toISOString();
    this.#persist(record);
    return run;
  }

  #runTurn(record, text, extraBlocks = [], { gateAuto = false, ownerTurn = false } = {}) {
    const turnId = `turn-${randomUUID()}`;
    const turnOwner = Boolean(ownerTurn && !gateAuto);
    const turnUserText = turnOwner ? String(text || '') : '';
    this.#ensureMissionLoaded(record);
    if (!gateAuto) record.missionAutoContinue.consecutiveCount = 0;
    record.billingUsage = null;
    record.claudeUsage = new ClaudeUsageCollector();
    // #1586 用量可观测：本轮宽松观测（脱敏标量计数）与轮次起始毫秒，收口时无论成败都落一次。
    record.observedUsage = null;
    record.turnUsageUpdates = [];
    const turnStartedMs = Number.isFinite(this.now()?.getTime?.()) ? this.now().getTime() : null;
    record.multiplePromptResponses = false;
    // Each attempt clears old green before a prompt can fail or the process can disappear.
    if (record.runtimeValidation) record.runtimeValidation = beginRuntimeValidation(record.runtimeValidation, this.now());
    // 收口催办触发的这一轮：回复若带【收口汇报】段，按收口汇报入转录（不推送）。
    record.closeoutRound = isCloseoutNudge(text);
    record.liveText = '';
    record.liveTextBreak = false;
    record.liveTextBoundaryBuffer = '';
    record.liveMessageId = null;
    record.activity = '';
    this.#beginArtifactTurn(record);
    record.turnStartedAt = this.now().toISOString();
    record.steerPrompts = [];
    record.status = 'running';
    record.updatedAt = this.now().toISOString();
    const recheckModel = record.promptStarted && record.use === 'acp' && record.model;
    record.promptStarted = true;
    record.promptTurn = (async () => {
      if (recheckModel) await this.#verifyAcpModel(record);
      if (record.closed || record.status === 'closing') throw new Error('ACP session closed before prompt');
      this.#checkWorkspace(record);
      // 原生 /compact 折叠轮（P1-4）：首个 prompt 文本段必须恰为 '/compact'，任务前缀会破坏宿主原生压缩识别；
      // 其余带 mission 的普通轮次照常前置任务块。
      const skipMissionPrefix = text === '/compact';
      let response = await record.connection.agent.request(methods.agent.session.prompt, {
        sessionId: record.sessionId,
        prompt: [{ type: 'text', text: record.kind !== 'scheduling' && record.mission && !skipMissionPrefix ? `${sanitizeMissionPromptBlock(buildMissionPromptBlock(record.mission, record.id))}\n\n${text}` : text }, ...extraBlocks.map(block => ({ type: 'text', text: block }))],
      });
      // Antigravity 引导：原 prompt 可能先于引导 prompt 返回（甚至以 cancelled 让位），等全部返回才算本轮结束，
      // 以最后一个成功返回的结果为准；全部失败则沿用原结果。
      while (record.steerPrompts?.length) {
        record.multiplePromptResponses = true;
        for (const result of await Promise.allSettled(record.steerPrompts.splice(0))) {
          if (result.status === 'fulfilled') response = result.value;
        }
      }
      return response;
    })();
    // 本轮真实回包（失败时为 null）：仅供收口处的宽松观测读取，不进任何计费证据。
    let observedResponse = null;
    const finish = async (reply, stopReason, error) => {
      if (record.closed) return;
      if (record.titleFromHost) {
        record.titleFromHost = false;
        if (!this.summarizeTitle || record.titleResult) {
          const { title, reason } = record.titleResult || {};
          if (reason) console.warn(`[session-title] ${record.id.slice(0, 8)} 摘要${reason}，使用本地标题`);
          this.#lockTaskTitle(record, title || record.taskTitle);
        }
      }
      if ((record.kind || 'scheduling') === 'design' && !error && !record.interruptRequested) {
        record.designGuard = record.planApproved ? this.#applyApprovedDesign(record) : this.#applyDesignGuards(record);
        try { await record.designGuard; }
        catch (guardError) { error = new Error(`设计会话模式漂移：${safeMessage(guardError)}`); }
        finally { record.designGuard = null; }
      }
      if (record.closed) return;
      const interrupted = record.interruptRequested;
      this.#recordRuntimeValidation(record, !error && !interrupted && !record.closed && stopReason === 'end_turn' && Boolean(reply?.trim()), error);
      record.liveText = '';
      record.activity = '';
      record.turnStartedAt = null;
      this.#finishArtifactTurn(record);
      record.interruptRequested = false;
      if (error && !(interrupted && !record.closed)) {
        record.status = 'error';
        record.error = safeMessage(error);
      } else {
        record.status = 'idle';
        record.stopReason = error ? 'interrupted' : stopReason;
        if (reply && !interrupted) this.#pushReply(record, reply);
        if (reply && !interrupted && stopReason === 'end_turn' && record.kind === 'design' && !record.workerSession && this.optChain) {
          try {
            const request = extractOptChainRequest(reply);
            if (request) {
              record.status = 'running';
              const extra = request.mode === 'design-challenge'
                ? (() => {
                    const view = this.#annotateChallengeSessionView(record);
                    const mat = extractDesignChallengeMaterial(view);
                    return {
                      ...(Array.isArray(view.artifacts) ? { artifacts: view.artifacts } : {}),
                      ...(Array.isArray(view.messages) ? { sessionMessages: view.messages } : {}),
                      ...(mat.digest && (!request.digest || request.digest === mat.digest)
                        ? {
                            challengePhase: mat.phase,
                            planDigest: mat.digest,
                            wishDigest: mat.wishDigest || null,
                            challengeMaterial: { phase: mat.phase, digest: mat.digest, content: mat.content, truncated: mat.truncated },
                          }
                        : {}),
                    };
                  })()
                : {};
              await this.optChain.register({ session: record.id, project: record.cwd, request, ...extra });
            }
          } catch (optError) {
            this.#pushMessage(record, 'agent', `优化编排登记失败：${redactOptText(optError.message, 500)}。原设计任务仍待完成，请核实后继续，不把未核验内容当成结论。`);
          } finally { if (!record.closed) record.status = 'idle'; }
        }
        // 设计会话回复里的 decisions[]：合格的出卡，不合格的退回设计会话重写（不展示）。
        if (reply && !interrupted && record.decisions) {
          const { added, rejects } = ingestReply(record.decisions, reply, { now: this.now });
          if (added.length || rejects.length) this.#saveDecisions(record);
          if (rejects.length) record.queue.unshift({ id: randomUUID(), text: rejectText(rejects), at: this.now().toISOString(), system: true });
        }
        // design:upgrade-card-suggest 普通会话回复带 S1 建议行即出「建议改开设计会话」卡；已出过卡（含已选定）不再出。
        if (reply && !interrupted && (record.kind || 'scheduling') === 'normal' && !record.workerSession && !record.upgrade) {
          const suggestion = parseUpgradeSuggestion(reply);
          if (suggestion) record.upgrade = { ...suggestion, status: 'pending', suggestedAt: this.now().toISOString(), error: null };
        }
      }
      // #1586 用量可观测收口：成功/失败/取消/steer/对账不 verified 一律保留脱敏计数并旁车记账。
      // 结局词按事实取：本地打断=cancelled，非 end_turn 的宿主停止原因原样留下（cancelled/refusal/…），绝不改写成成功。
      const stopOutcome = stopReason && stopReason !== 'end_turn' ? String(stopReason).slice(0, 32) : null;
      this.#settleObservedUsage(record, observedResponse,
        error ? 'error' : interrupted || stopOutcome === 'cancelled' ? 'cancelled'
          : stopOutcome || (record.multiplePromptResponses ? 'steered' : 'completed'), turnStartedMs, turnId);
      record.updatedAt = this.now().toISOString();
      this.#persist(record);
      if (turnOwner && !record.closed) this.#recordOwnerTurnDelta(record, turnUserText, reply && !interrupted ? reply : '');
      // design:upgrade-auto-close-origin 已升级为设计会话、点选时本会话还在跑：这一轮结束后自动关闭，不再续跑队列。
      if (record.closeAfterTurn) {
        record.closeAfterTurn = false;
        void this.close(record.id).catch(error => console.error(`[session-upgrade] 原普通会话自动关闭失败：${safeMessage(error)}`));
        return;
      }
      // 被打断的轮次收尾后，给适配器一段取消窗口再续跑队列；正常结束的轮次立即续跑
      if (!error && !interrupted && stopReason === 'end_turn' && record.status === 'idle' && !record.closed) {
        const gateDecision = this.runMissionGate(record, reply || '');
        if (gateDecision.action === 'continue' || gateDecision.action === 'stop') { this.#scheduleMissionSummary(record); return; }
      }
      if (interrupted) {
        setTimeout(() => {
          try { this.#drainQueue(record); } catch (error) { record.status = 'error'; record.error = safeMessage(error); }
        }, this.settleMs);
      } else this.#drainQueue(record);
      this.#scheduleMissionSummary(record);
    };
    record.promptTurn.then(response => {
      observedResponse = response;
      // 数据源 3：轮次结束回传里若带 usage（部分适配器/代理会附），一并只读采集；没有就保持上次诚实值。
      this.#observeProviderTurnUsage(record, response);
      record.billingUsage = record.multiplePromptResponses ? null : promptBillingUsage({ use: record.use, sessionId: record.sessionId, response, claude: record.claudeUsage });
      const interrupted = response?.stopReason && response.stopReason !== 'end_turn';
      return finish(interrupted ? '' : record.liveText.trim(), response?.stopReason, null);
    }).catch(error => finish('', null, error));
  }

  /**
   * #1586 用量可观测收口：本轮烧掉的 token 一律留下脱敏标量证据。
   * 成功 / 失败 / 取消 / steer / 对账不 verified / 缺 5m/1h 细分都走这里：
   *   - record.observedUsage 保留宽松观测计数，costUsd 恒 null（绝不编造费用）；
   *   - 有受管运行目录（AGENT_AUTOLOOP_HOME / archiveRoot）时旁车追加一行 0600 usage-requests.jsonl；
   *   - 只交标量白名单字段，绝不带提示词、回复正文、凭据或个人绝对路径；
   *   - 观测旁车绝不因数据形状或文件系统问题影响主流程（整体 try/catch 吞掉）。
   */
  #settleObservedUsage(record, response, outcome, startedMs = null, turnId = null) {
    if (!record || record.closed) return;
    try {
      const observation = observePromptUsage({ use: record.use, sessionId: record.sessionId, response, claude: record.claudeUsage, updates: record.turnUsageUpdates });
      const reportedModel = record.reportedModel || record.model || null;
      const settledAt = this.now();
      const settledAtIso = settledAt.toISOString();
      const durationMs = Number.isFinite(startedMs) ? Math.max(0, settledAt.getTime() - startedMs) : null;
      const role = record.hub ? 'hub' : record.workerSession ? 'worker' : 'session';
      const isDirectSession = role === 'session' && DIRECT_SESSION_KINDS.has(record.kind);
      const sessionKind = isDirectSession ? record.kind : null;
      const directTurnId = isDirectSession ? (sanitizeDirectTurnId(turnId) || `turn-${randomUUID()}`) : null;
      const completeness = row => {
        let score = 0;
        if (Number.isFinite(row.cached)) score += 8;
        if (Number.isFinite(row.cacheWrite)) score += 8;
        if (row.cacheWrite5mTokens != null || row.cacheWrite1hTokens != null) score += 2;
        if (row.cacheWriteBreakdownPresent === true) score += 2;
        if (row.reconcileStatus != null && row.reconcileStatus !== 'verified') score += 1;
        return score;
      };
      const rawRows = Array.isArray(observation.observations) ? observation.observations : [];
      const sdkRows = [];
      const quotaRows = [];
      const otherRows = [];
      for (const row of rawRows) {
        if (row?.source === 'sdk') {
          // Different SDK message IDs are distinct API calls and must never be collapsed even
          // when two messages share identical input/output counts.
          if (row.messageId) {
            const idx = sdkRows.findIndex(prev => prev.messageId === row.messageId);
            if (idx === -1) sdkRows.push({ ...row });
            else if (completeness(row) > completeness(sdkRows[idx])) sdkRows[idx] = { ...row };
          } else {
            sdkRows.push({ ...row });
          }
        } else if (row?.source === 'quota') {
          quotaRows.push({ ...row });
        } else if (row) {
          otherRows.push({ ...row });
        }
      }
      const rows = [];
      if (sdkRows.length) {
        // claude-agent-acp quota.model_usage is a cumulative per-model turn total, never a
        // separate billable request. When SDK message rows exist for that model, reconcile the
        // per-model sum against quota instead of appending a duplicate cumulative ledger row.
        const byModel = new Map();
        for (const row of sdkRows) {
          const key = row.model ?? reportedModel ?? '__default__';
          if (!byModel.has(key)) byModel.set(key, []);
          byModel.get(key).push(row);
        }
        const uncoveredQuota = [];
        for (const quota of quotaRows) {
          const modelKey = quota.model ?? reportedModel ?? '__default__';
          const matched = byModel.get(modelKey) || (quota.model == null ? sdkRows : null);
          if (!matched?.length) { uncoveredQuota.push(quota); continue; }
          const disagrees = ['input', 'output', 'cached', 'cacheWrite'].some(field => {
            if (!Number.isFinite(quota[field])) return false;
            const sum = matched.reduce((acc, item) => acc + (Number.isFinite(item[field]) ? item[field] : 0), 0);
            return sum !== quota[field];
          });
          if (disagrees) {
            for (const item of matched) {
              item.reconcileStatus = 'mismatch';
              item.unpricedReason = 'reconcile_not_verified';
            }
          }
        }
        rows.push(...sdkRows, ...uncoveredQuota);
      } else {
        for (const row of [...quotaRows, ...otherRows]) {
          const matchIndex = rows.findIndex(prev =>
            (prev.messageId == null && row.messageId == null)
            && (prev.input ?? null) === (row.input ?? null)
            && (prev.output ?? null) === (row.output ?? null)
            && (prev.model == null || row.model == null || prev.model === row.model));
          if (matchIndex === -1) { rows.push(row); continue; }
          if (completeness(row) > completeness(rows[matchIndex])) rows[matchIndex] = row;
        }
      }
      record.observedUsage = {
        sessionId: observation.sessionId ?? record.id,
        ...(directTurnId ? { turnId: directTurnId } : {}),
        ...(sessionKind ? { sessionKind } : {}),
        provider: observation.provider ?? null,
        outcome,
        model: reportedModel,
        at: settledAtIso,
        durationMs,
        observations: rows.map(row => ({
          model: row.model ?? reportedModel,
          input: row.input ?? null,
          output: row.output ?? null,
          cached: row.cached ?? null,
          cacheWrite: row.cacheWrite ?? null,
          cacheWrite5mTokens: row.cacheWrite5mTokens ?? null,
          cacheWrite1hTokens: row.cacheWrite1hTokens ?? null,
          reconcileStatus: row.reconcileStatus ?? null,
          cacheWriteBreakdownPresent: row.cacheWriteBreakdownPresent === true,
          costUsd: null,
          unpricedReason: row.unpricedReason ?? null,
        })),
      };
      // 没有可辨识计数时也要留下这一轮的结局行（只有标识与 outcome，不编造任何 token）。
      const ledgerRoot = this.runtimeRoot || String(process.env.AGENT_AUTOLOOP_HOME || '').trim() || null;
      if (!ledgerRoot) return;
      const workerMeta = record.workerMeta || null;
      const directBillingMode = isDirectSession && record.id
        ? (readBillingSnapshot(path.join(path.resolve(ledgerRoot), 'console-billing', record.id))?.mode || 'unknown')
        : 'unknown';
      const reportedCostUsd = isDirectSession && directBillingMode !== 'subscription'
        ? extractReportedCostUsd(response)
        : null;
      const base = {
        ts: settledAtIso,
        sessionId: record.id,
        ...(directTurnId ? { turnId: directTurnId } : {}),
        ...(sessionKind ? { sessionKind } : {}),
        ...(workerMeta?.requestId ? { requestId: workerMeta.requestId } : {}),
        ...(workerMeta?.runId ? { runId: workerMeta.runId } : {}),
        ...(workerMeta?.rootRunId ? { rootRunId: workerMeta.rootRunId } : {}),
        ...(workerMeta?.nodeId ? { nodeId: workerMeta.nodeId } : {}),
        ...(workerMeta?.reworkId ? { reworkId: workerMeta.reworkId } : {}),
        ...(workerMeta?.acceptanceId ? { acceptanceId: workerMeta.acceptanceId } : {}),
        ...(typeof workerMeta?.attempt === 'number' && Number.isFinite(workerMeta.attempt) ? { attempt: workerMeta.attempt } : {}),
        platform: record.platform || null,
        provider: observation.provider || null,
        model: reportedModel,
        role,
        outcome,
        durationMs,
        compacted: record.compacted === true,
        continued: Boolean(record.continuedFrom),
        resumed: record.resumed === true,
      };
      const entries = rows.length ? rows : [null];
      for (let i = 0; i < entries.length; i += 1) {
        const row = entries[i];
        const input = row?.input ?? null;
        const cached = row?.cached ?? null;
        const cacheWrite = row?.cacheWrite ?? null;
        const output = row?.output ?? null;
        const total = [input, cached, cacheWrite, output].every(value => Number.isFinite(value))
          ? input + cached + cacheWrite + output : null;
        const rowCostUsd = i === 0 && reportedCostUsd != null ? reportedCostUsd : null;
        writeSessionUsageLedger({
          root: ledgerRoot,
          isDirectSession,
          record: {
            ...base,
            model: row?.model ?? reportedModel,
            reconcileStatus: row?.reconcileStatus ?? null,
            unpricedReason: row?.unpricedReason ?? null,
            costSource: rowCostUsd != null ? 'reported' : (row ? 'unpriced' : 'none'),
            costUsd: rowCostUsd, // 观测旁车绝不编造费用，套餐会话绝不回填合成费用；按量显式实报 USD 仅在首行挂账一次。
            inputTokens: input,
            cacheReadTokens: cached,
            cacheWriteTokens: cacheWrite,
            cacheWrite5mTokens: row?.cacheWrite5mTokens ?? null,
            cacheWrite1hTokens: row?.cacheWrite1hTokens ?? null,
            outputTokens: output,
            totalTokens: total,
            cacheWriteBreakdownPresent: row?.cacheWriteBreakdownPresent === true,
          },
        });
      }
    } catch { /* 观测旁车失败绝不影响本轮结果 */ }
  }

  #drainQueue(record) {
    // 队列项恒为对象（null 纯打断标记随"打断=纯停止"语义已退役，不再入队）
    while (record.status === 'idle' && record.queue.length) {
      const next = record.queue.shift();
      if (!next.system) {
        if (!isCloseoutNudge(next.text)) this.#startTaskTitle(record, next.text);
        this.#pushMessage(record, 'user', next.text, next.ownerMessage ? { ownerMessage: true } : {});
      } else if (next.transcriptRole) {
        this.#pushMessage(record, next.transcriptRole, next.text);
      }
      this.#runTurn(record, next.promptNote ? `${next.text}${next.promptNote}` : next.text, [], { ownerTurn: Boolean(next.ownerMessage) && !next.system });
      break;
    }
  }

  #recordRuntimeValidation(record, success, error = null) {
    try {
      finishRuntimeValidation(record.runtimeValidation, { success: success && !record.closed && !record.modelConflict, reportedModel: record.reportedModel,
        authenticationFailure: /auth|unauthor|credential|log.?in|token.*expir|登录|认证/i.test(error?.message || ''), at: this.now() });
    } catch { console.error('[acp-runtime-validation] could not persist runtime result'); }
  }

  #closeBillionContextWiring(record) {
    if (record.billionContextClosePromise) return record.billionContextClosePromise;
    const closeWiring = record.closeBillionContextWiring;
    record.closeBillionContextWiring = null;
    return record.billionContextClosePromise = Promise.resolve().then(() => closeWiring?.()).catch(() => {});
  }

  #destroyRecord(record) {
    const wiringClosed = this.#closeBillionContextWiring(record);
    if (record.missionSummaryTimer) { clearTimeout(record.missionSummaryTimer); record.missionSummaryTimer = null; }
    if (record.status === 'running' || record.status === 'initializing') this.#recordRuntimeValidation(record, false);
    record.closed = true;
    record.titleAttempt?.abort();
    this.#cancelPendingPermissions(record);
    record.nativeGuard?.close().catch(() => {});
    try { record.connection?.close(); } catch {}
    if (record.workerSession || record.nativeGuard) return record.termination ||= Promise.all([wiringClosed, terminateWorkerChild(record.child, record.workerProcessGroup)])
      .finally(() => this.sessions.delete(record.id));
    this.sessions.delete(record.id);
    try { record.child?.kill('SIGTERM'); } catch {}
    return wiringClosed;
  }
}

// ---- #1010 设计会话确认计划后一键派发调度会话 ----
const DISPATCH_PLAN_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const DISPATCH_PLAN_PATH_RE = /(?:^|[^A-Za-z0-9_-])docs[\\/]dag-plans[\\/]([a-z0-9]+(?:-[a-z0-9]+)*)\.json\b/gi;

function normalizeDispatchProject(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  try { return realpathSync(raw); } catch { return path.resolve(raw); }
}

function sameDispatchProject(left, right) {
  const a = normalizeDispatchProject(left);
  const b = normalizeDispatchProject(right);
  return Boolean(a && b && a === b);
}

export function buildDispatchPassphrase({ planId, planDigest }) {
  const id = String(planId || '').trim();
  const digest = String(planDigest || '').trim();
  return digest
    ? `按已确认计划 docs/dag-plans/${id}.json 建链派发。planDigest: ${digest}`
    : `按已确认计划 docs/dag-plans/${id}.json 建链派发。`;
}

export function createDesignDispatchStore({ root = null } = {}) {
  const file = root ? path.join(root, 'design-dispatches.json') : null;
  const byKey = new Map();
  const inFlight = new Map();
  let lastMtimeMs = -1;

  const keyOf = (project, planId, planDigest) => `${normalizeDispatchProject(project)}::${String(planId || '')}::${String(planDigest || '')}`;

  const syncFromDisk = () => {
    if (!file) return;
    let mtimeMs = -1;
    try { mtimeMs = statSync(file).mtimeMs; } catch { return; }
    if (mtimeMs === lastMtimeMs) return;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const entries = parsed && typeof parsed === 'object' && parsed.byKey && typeof parsed.byKey === 'object' ? parsed.byKey : {};
      byKey.clear();
      for (const [k, v] of Object.entries(entries)) {
        if (v && typeof v === 'object' && (v.targetSessionId || v.runId)) byKey.set(k, v);
      }
      lastMtimeMs = mtimeMs;
    } catch { /* 损坏文件不阻塞读取，保持现有内存态 */ }
  };

  const persist = () => {
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, JSON.stringify({ version: 1, byKey: Object.fromEntries(byKey) }, null, 2), { mode: 0o600 });
      renameSync(tmp, file);
      try { lastMtimeMs = statSync(file).mtimeMs; } catch { lastMtimeMs = -1; }
    } catch { console.error('[design-dispatch] 派发记录写入失败，仅保留在内存'); }
  };

  return {
    root: root ? path.resolve(root) : null,
    file,
    keyOf,
    inFlight,
    get(project, planId, planDigest) {
      if (!project || !planId || !planDigest) return null;
      syncFromDisk();
      return byKey.get(keyOf(project, planId, planDigest)) || null;
    },
    set(record) {
      if (!record?.project || !record?.planId || !record?.planDigest) return record;
      syncFromDisk();
      byKey.set(keyOf(record.project, record.planId, record.planDigest), record);
      persist();
      return record;
    },
  };
}

const UNCONFIRMED_BLOCKED_PLAN_STATUSES = new Set(['draft', 'cancelled', 'canceled']);
const DAG_TERMINAL_STATUSES = new Set(['done', 'failed', 'cancelled', 'canceled', 'aborted']);

function collectDesignPlanIds(session) {
  const seen = new Set();
  const ids = [];
  const push = raw => {
    const id = String(raw || '').trim().toLowerCase();
    if (!id || !DISPATCH_PLAN_ID.test(id) || seen.has(id)) return;
    seen.add(id);
    ids.push(id);
  };
  // #1146：artifacts 按最新在前排序（#finishArtifactTurn），正向遍历即新→旧。
  const artifacts = Array.isArray(session?.artifacts) ? session.artifacts : [];
  for (let i = 0; i < artifacts.length; i += 1) {
    const candidate = typeof artifacts[i] === 'string' ? artifacts[i] : String(artifacts[i]?.path || '');
    const m = candidate.match(/(?:^|[\\/])docs[\\/]dag-plans[\\/]([a-z0-9]+(?:-[a-z0-9]+)*)\.json$/i);
    if (m) push(m[1]);
  }
  const messages = Array.isArray(session?.messages) ? session.messages : [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const text = String(messages[i]?.text || '');
    if (!text) continue;
    const matches = [...text.matchAll(DISPATCH_PLAN_PATH_RE)];
    for (let j = matches.length - 1; j >= 0; j -= 1) push(matches[j][1]);
  }
  if (session?.designConfirm?.status === 'confirmed') {
    push(session.designConfirm.planId);
  }
  return ids;
}

function readRawDesignPlan(projectRoot, planId) {
  const planFile = path.join(projectRoot, 'docs', 'dag-plans', `${planId}.json`);
  if (!existsSync(planFile)) return { exists: false, raw: null, parseError: false };
  try {
    const raw = JSON.parse(readFileSync(planFile, 'utf8'));
    if (!raw || Array.isArray(raw) || typeof raw !== 'object') return { exists: true, raw: null, parseError: true };
    return { exists: true, raw, parseError: false };
  } catch {
    return { exists: true, raw: null, parseError: true };
  }
}

function runDesignPlanPrecheck(projectRoot, planId) {
  const loaded = loadNativePlan({ projectRoot, planId });
  if (loaded.designBaseline) {
    assertDesignCoverage({ designBaseline: loaded.designBaseline, nodes: loaded.nodes });
    if (!loaded.designBaseline.manifest.fallbackVerifierPath
      || loaded.designBaseline.manifest.fallbackVerifierPath === loaded.designBaseline.manifest.verifierPath) {
      throw new Error('UI 计划缺少独立备用采集 verifier');
    }
  }
  return loaded;
}

function isPlanStatusCompatAllowed(rawPlan, session) {
  if (rawPlan?.status === 'confirmed') return true;
  if (session?.planApproved !== true) return false;
  const normalized = typeof rawPlan?.status === 'string' ? rawPlan.status.trim().toLowerCase() : '';
  return !UNCONFIRMED_BLOCKED_PLAN_STATUSES.has(normalized);
}

function inferDesignPlanId(session, { projectRoot = null } = {}) {
  const candidates = collectDesignPlanIds(session);
  if (!candidates.length) return null;
  const root = projectRoot || (() => {
    const raw = String(session?.project || session?.cwd || '').trim();
    return raw && path.isAbsolute(raw) ? normalizeDispatchProject(raw) : null;
  })();
  if (!root) return candidates[0];
  // Pass 1（新→旧）：优先匹配 status === 'confirmed' 的计划
  for (const id of candidates) {
    const { exists, raw } = readRawDesignPlan(root, id);
    if (exists && raw && raw.status === 'confirmed') return id;
  }
  // Pass 2（新→旧）：已放行会话对未标 draft/cancelled 且完整通过 loadNativePlan 预检的最新计划兼容放行
  if (session?.planApproved === true) {
    for (const id of candidates) {
      const { exists, raw } = readRawDesignPlan(root, id);
      if (!exists || !raw || !isPlanStatusCompatAllowed(raw, session)) continue;
      try {
        runDesignPlanPrecheck(root, id);
        return id;
      } catch { /* 预检未通过则继续考察下一份候选 */ }
    }
  }
  return candidates[0];
}

export function resolveDesignSessionPlan(session, { planId = null } = {}) {
  const availablePlanIds = collectDesignPlanIds(session);
  const rawProject = String(session?.project || session?.cwd || '').trim();
  if (!rawProject || !path.isAbsolute(rawProject)) {
    return { ok: false, code: 'PROJECT_MISSING', planId: null, availablePlanIds, planTitle: null, planDigest: null, reason: '还不能派发：设计会话缺少有效项目工作区' };
  }
  const projectRoot = normalizeDispatchProject(rawProject);
  const explicit = planId != null ? String(planId).trim().toLowerCase() : null;
  if (explicit && !DISPATCH_PLAN_ID.test(explicit)) {
    return { ok: false, code: 'INVALID_PLAN_ID', planId: explicit, availablePlanIds, planTitle: null, planDigest: null, reason: '还不能派发：计划编号格式无效' };
  }
  const resolvedId = explicit || inferDesignPlanId(session, { projectRoot });
  if (!resolvedId) {
    return { ok: false, code: 'PLAN_MISSING', planId: null, availablePlanIds, planTitle: null, planDigest: null, reason: '还不能派发：计划文件尚未落盘（落盘与登记完成后自动变绿）' };
  }
  const { exists, raw: rawPlan, parseError } = readRawDesignPlan(projectRoot, resolvedId);
  if (!exists) {
    return { ok: false, code: 'PLAN_MISSING', planId: resolvedId, availablePlanIds, planTitle: null, planDigest: null, reason: `还不能派发：计划文件尚未落盘（docs/dag-plans/${resolvedId}.json）` };
  }
  if (parseError || !rawPlan) {
    return { ok: false, code: 'PLAN_INVALID', planId: resolvedId, availablePlanIds, planTitle: null, planDigest: null, reason: '还不能派发：计划文件不是合法 JSON' };
  }
  const planTitle = typeof rawPlan.title === 'string' && rawPlan.title.trim() ? rawPlan.title.trim() : resolvedId;
  if (!isPlanStatusCompatAllowed(rawPlan, session)) {
    return { ok: false, code: 'PLAN_NOT_CONFIRMED', planId: resolvedId, availablePlanIds, planTitle, planDigest: null, reason: '还不能派发：计划文件还没标记为已确认（落盘与登记完成后自动变绿）' };
  }
  let loaded;
  try {
    loaded = runDesignPlanPrecheck(projectRoot, resolvedId);
  } catch (error) {
    return { ok: false, code: error?.code || 'PLAN_INVALID', planId: resolvedId, availablePlanIds, planTitle, planDigest: null, reason: `还不能派发：计划预检未通过（${safeMessage(error)}）` };
  }
  const planDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  return {
    ok: true,
    projectRoot,
    planId: resolvedId,
    availablePlanIds,
    planTitle: loaded.plan?.title || planTitle,
    planDigest,
    statusCompat: rawPlan.status !== 'confirmed',
    planPath: `docs/dag-plans/${resolvedId}.json`,
    passphrase: buildDispatchPassphrase({ planId: resolvedId, planDigest }),
  };
}

function findActiveRunForPlan({ sessions = null, dagService = null, project, planId, planDigest = null } = {}) {
  if (!project || !planId) return null;
  const service = dagService || sessions?.dagService || sessions?.hubScheduling?.hubConfig?.dagService || null;
  if (!service || typeof service.list !== 'function') return null;
  try {
    const allRoots = service.list();
    if (!Array.isArray(allRoots)) return null;
    return allRoots.find(run => run
      && run.runId
      && run.planId === planId
      && (!planDigest || !run.planDigest || run.planDigest === planDigest)
      && sameDispatchProject(run.project, project)
      && !DAG_TERMINAL_STATUSES.has(String(run.status || '').toLowerCase())) || null;
  } catch {
    return null;
  }
}

function resolveConsoleSessionsDirs({ sessions = null, store = null } = {}) {
  const dirs = [];
  const add = dir => {
    if (!dir || typeof dir !== 'string') return;
    const resolved = path.resolve(dir);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  if (sessions?.archive?.root) add(sessions.archive.root);
  if (sessions?.runtimeRoot) add(path.join(sessions.runtimeRoot, 'console-sessions'));
  if (store?.root) {
    if (path.basename(store.root) === 'console-sessions') add(store.root);
    else {
      add(path.join(store.root, 'console-sessions'));
      add(store.root);
    }
  }
  return dirs;
}

function isCandidateSessionClosed(item, { sessions = null, store = null, archivedById = null } = {}) {
  if (!item || !item.id) return true;
  if (item.closed === true) return true;
  if (['closing', 'closed', 'error'].includes(item.status)) return true;
  if (item.endStatus === 'closed') return true;
  if (sessions?.sessions instanceof Map) {
    const live = sessions.sessions.get(item.id);
    if (!live || live.closed === true || ['closing', 'closed', 'error'].includes(live.status)) return true;
  }
  const archived = archivedById?.get(item.id) || null;
  if (archived && (archived.endStatus === 'closed' || archived.status === 'closed' || archived.closed === true)) return true;
  for (const dir of resolveConsoleSessionsDirs({ sessions, store })) {
    if (isHubSessionClosedOnDisk(dir, item.id)) return true;
  }
  return false;
}

export function evaluateDesignDispatchReadiness(session, { store = null, planId = null, dagService = null } = {}) {
  if (!session || (session.kind || 'scheduling') !== 'design') return null;
  const plan = resolveDesignSessionPlan(session, { planId });
  const availablePlanIds = Array.isArray(plan.availablePlanIds) ? plan.availablePlanIds : [];
  const project = session.project || session.cwd || '';
  if (session.planApproved !== true) {
    return {
      status: 'unapproved',
      ready: false,
      color: 'grey',
      dispatched: false,
      reason: '还不能派发：尚未确认计划并放行落盘',
      planId: plan.planId || null,
      availablePlanIds,
      planTitle: plan.planTitle || null,
      planDigest: plan.planDigest || null,
      planReady: plan.ok === true,
      planReason: plan.ok ? '' : plan.reason,
      existingRunId: null,
      deliveryPending: false,
      targetSessionId: null,
      targetSessionTitle: null,
      dispatchedAt: null,
    };
  }
  if (['closing', 'closed'].includes(session.status)) {
    return {
      status: 'blocked',
      ready: false,
      color: 'grey',
      dispatched: false,
      reason: '还不能派发：设计会话已关闭',
      planId: plan.planId || null,
      availablePlanIds,
      planTitle: plan.planTitle || null,
      planDigest: plan.planDigest || null,
      planReady: plan.ok === true,
      planReason: plan.ok ? '' : plan.reason,
      existingRunId: null,
      deliveryPending: false,
      targetSessionId: null,
      targetSessionTitle: null,
      dispatchedAt: null,
    };
  }
  if (Array.isArray(session.decisions) && session.decisions.some(card => card?.status === 'pending')) {
    return {
      status: 'blocked',
      ready: false,
      color: 'grey',
      dispatched: false,
      reason: '还不能派发：还有未决定的产品决策卡',
      planId: plan.planId || null,
      availablePlanIds,
      planTitle: plan.planTitle || null,
      planDigest: plan.planDigest || null,
      planReady: plan.ok === true,
      planReason: plan.ok ? '' : plan.reason,
      existingRunId: null,
      deliveryPending: false,
      targetSessionId: null,
      targetSessionTitle: null,
      dispatchedAt: null,
    };
  }
  if (!plan.ok) {
    return {
      status: 'blocked',
      ready: false,
      color: 'grey',
      dispatched: false,
      code: plan.code,
      reason: plan.reason,
      planId: plan.planId || null,
      availablePlanIds,
      planTitle: plan.planTitle || null,
      planDigest: null,
      planReady: false,
      planReason: plan.reason,
      existingRunId: null,
      deliveryPending: false,
      targetSessionId: null,
      targetSessionTitle: null,
      dispatchedAt: null,
    };
  }
  const existing = store?.get(project, plan.planId, plan.planDigest) || null;
  const activeRun = existing?.runId ? null : findActiveRunForPlan({ dagService, project, planId: plan.planId, planDigest: plan.planDigest });
  const existingRunId = existing?.runId || activeRun?.runId || null;
  if (existing && existing.deliveryStatus === 'pending') {
    return {
      status: 'delivery_pending',
      ready: true,
      color: 'green',
      dispatched: false,
      reason: existing.deliveryError
        ? `已建链（${existingRunId || '在途'}），启动通知待补投：${existing.deliveryError}`
        : `已建链（${existingRunId || '在途'}），启动通知待补投`,
      planId: plan.planId,
      availablePlanIds,
      planTitle: plan.planTitle,
      planDigest: plan.planDigest,
      planReady: true,
      planReason: '',
      existingRunId,
      deliveryPending: true,
      targetSessionId: existing.targetSessionId || null,
      targetSessionTitle: existing.targetSessionTitle || '',
      targetCreated: Boolean(existing.targetCreated),
      dispatchedAt: null,
    };
  }
  if (existing) {
    return {
      status: 'dispatched',
      ready: false,
      color: 'grey',
      dispatched: true,
      reason: '',
      planId: plan.planId,
      availablePlanIds,
      planTitle: plan.planTitle,
      planDigest: plan.planDigest,
      planReady: true,
      planReason: '',
      existingRunId,
      deliveryPending: false,
      targetSessionId: existing.targetSessionId,
      targetSessionTitle: existing.targetSessionTitle || '',
      targetCreated: Boolean(existing.targetCreated),
      dispatchedAt: existing.dispatchedAt || null,
    };
  }
  return {
    status: 'ready',
    ready: true,
    color: 'green',
    dispatched: false,
    reason: '',
    planId: plan.planId,
    availablePlanIds,
    planTitle: plan.planTitle,
    planDigest: plan.planDigest,
    planReady: true,
    planReason: '',
    existingRunId,
    deliveryPending: false,
    targetSessionId: null,
    targetSessionTitle: null,
    dispatchedAt: null,
  };
}

function isClosedTargetError(error) {
  if (error?.dagPrecheckFailed) return false;
  const status = Number(error?.status || 0);
  const msg = String(error?.message || '');
  if (status === 404) return true;
  if (status === 409 && /已关闭|不存在|closed/i.test(msg)) return true;
  return /会话已关闭|会话不存在/.test(msg);
}

function createPassphraseRejectionError(passphraseDag) {
  const status = Number(passphraseDag?.status);
  const code = passphraseDag?.code || 'PASSPHRASE_PRECHECK_FAILED';
  const reason = passphraseDag?.reason || '口令预检未通过';
  const err = new SchedulingSessionError(`派发建链失败（${code}）：${reason}`, {
    status: status >= 400 && status < 600 ? status : 409,
  });
  err.dagPrecheckFailed = true;
  err.passphraseDag = passphraseDag;
  return err;
}

export async function dispatchDesignPlan({ sessions, sessionId, store, designConfirm = null, planId = null, source = 'web', dagService = null, now = () => new Date() }) {
  if (!sessions || typeof sessions.list !== 'function') throw new SchedulingSessionError('会话通道不可用', { status: 503 });
  const allSessions = await sessions.list();
  const rawSession = (Array.isArray(allSessions) ? allSessions : []).find(item => item?.id === sessionId);
  if (!rawSession) throw new SchedulingSessionError('会话不存在（已关闭的会话请先在已归档列表继续）', { status: 404 });
  const session = designConfirm && typeof designConfirm.annotate === 'function'
    ? designConfirm.annotate([rawSession])[0]
    : rawSession;
  if ((session.kind || 'scheduling') !== 'design') throw new SchedulingSessionError('只有设计会话支持派发调度会话', { status: 400 });
  if (['closing', 'closed'].includes(session.status)) throw new SchedulingSessionError('设计会话已关闭，无法派发', { status: 409 });
  if (session.planApproved !== true) throw new SchedulingSessionError('还不能派发：请先确认计划并放行落盘', { status: 409 });
  if (Array.isArray(session.decisions) && session.decisions.some(card => card?.status === 'pending')) {
    throw new SchedulingSessionError('还不能派发：还有未决定的产品决策卡', { status: 409 });
  }
  const plan = resolveDesignSessionPlan(session, { planId });
  if (!plan.ok) throw new SchedulingSessionError(plan.reason, { status: 409 });

  const project = session.project || session.cwd;
  const activeStore = store || createDesignDispatchStore();
  const existing = activeStore.get(project, plan.planId, plan.planDigest);
  if (existing && existing.deliveryStatus !== 'pending') {
    return {
      ok: true,
      idempotent: true,
      dispatched: true,
      deliveryStatus: 'delivered',
      deliveryPending: false,
      created: false,
      planId: plan.planId,
      planTitle: plan.planTitle,
      planDigest: plan.planDigest,
      specDigest: existing.specDigest || plan.planDigest,
      runId: existing.runId || null,
      existingRunId: existing.runId || null,
      passphrase: existing.passphrase || plan.passphrase,
      targetSessionId: existing.targetSessionId,
      targetSessionTitle: existing.targetSessionTitle || '',
      dispatchedAt: existing.dispatchedAt,
      designDispatch: evaluateDesignDispatchReadiness(session, { store: activeStore, planId: plan.planId, dagService }),
    };
  }

  const key = activeStore.keyOf(project, plan.planId, plan.planDigest);
  if (activeStore.inFlight.has(key)) {
    const settled = await activeStore.inFlight.get(key);
    return {
      ...settled,
      idempotent: true,
      created: false,
      designDispatch: evaluateDesignDispatchReadiness(session, { store: activeStore, planId: plan.planId, dagService }),
    };
  }

  const run = (async () => {
    let archivedById = null;
    if (typeof sessions.listArchived === 'function') {
      try {
        const archived = await sessions.listArchived();
        if (Array.isArray(archived) && archived.length) {
          archivedById = new Map(archived.filter(item => item?.id).map(item => [item.id, item]));
        }
      } catch { /* 存档列表读取失败时降级到磁盘单文件核验 */ }
    }

    const candidates = (Array.isArray(allSessions) ? allSessions : [])
      .filter(item => item
        && item.id !== session.id
        && (item.kind || 'scheduling') === 'scheduling'
        && item.workerSession !== true
        && sameDispatchProject(item.project || item.cwd, project)
        && !isCandidateSessionClosed(item, { sessions, store: activeStore, archivedById }))
      .sort((a, b) => Date.parse(b.updatedAt || b.createdAt || 0) - Date.parse(a.updatedAt || a.createdAt || 0));

    const activeRun = existing?.runId ? null : findActiveRunForPlan({ sessions, dagService, project, planId: plan.planId, planDigest: plan.planDigest });
    let knownRunId = existing?.runId || activeRun?.runId || null;
    let knownTargetId = existing?.targetSessionId || null;
    let knownTargetTitle = existing?.targetSessionTitle || '';
    const specDigest = session.specDigest || existing?.specDigest || plan.planDigest;
    const precreatedDag = knownRunId
      ? { ok: true, created: false, reused: true, creating: false, planId: plan.planId, planDigest: plan.planDigest, runId: knownRunId }
      : null;
    const compatApprovedDesign = plan.statusCompat
      ? { planApproved: true, designSessionId: session.id, planId: plan.planId, planDigest: plan.planDigest }
      : null;

    const persistPending = ({ runId = knownRunId, targetSessionId = knownTargetId, targetSessionTitle = knownTargetTitle, targetCreated = false, deliveryError = null } = {}) => {
      if (runId) knownRunId = runId;
      if (targetSessionId) knownTargetId = targetSessionId;
      if (targetSessionTitle) knownTargetTitle = targetSessionTitle;
      if (!knownRunId) return null;
      const nowIso = now().toISOString();
      const pendingRecord = {
        designSessionId: session.id,
        project: normalizeDispatchProject(project),
        planId: plan.planId,
        planTitle: plan.planTitle,
        planDigest: plan.planDigest,
        specDigest,
        passphrase: plan.passphrase,
        runId: knownRunId,
        targetSessionId: knownTargetId,
        targetSessionTitle: knownTargetTitle || `${path.basename(project)} 调度`,
        targetCreated: Boolean(targetCreated),
        deliveryStatus: 'pending',
        deliveryError,
        dispatchedAt: null,
        updatedAt: nowIso,
        source,
      };
      activeStore.set(pendingRecord);
      return pendingRecord;
    };

    const onDagPrepared = ({ sessionId: preparedSessionId, targetSessionId: preparedTargetId, targetSessionTitle: preparedTitle, runId: preparedRunId, passphraseDag, created: preparedCreated }) => {
      if (passphraseDag && passphraseDag.ok === false) {
        throw createPassphraseRejectionError(passphraseDag);
      }
      const rid = preparedRunId || passphraseDag?.runId || null;
      const tid = preparedTargetId || preparedSessionId || null;
      if (tid) knownTargetId = tid;
      if (preparedTitle) knownTargetTitle = preparedTitle;
      if (rid) {
        persistPending({
          runId: rid,
          targetSessionId: tid,
          targetSessionTitle: preparedTitle,
          targetCreated: Boolean(preparedCreated),
        });
      }
    };

    // 选择目标会话：补投模式优先复用原存活目标会话（已关时若已有其他活跃同项目调度会话则复用，否则新建）；首次派发选最新活跃同项目调度会话。
    let target = null;
    let created = false;
    if (existing?.deliveryStatus === 'pending') {
      if (existing.targetSessionId) {
        const prevLive = (Array.isArray(allSessions) ? allSessions : []).find(item => item?.id === existing.targetSessionId) || null;
        if (prevLive
          && (prevLive.kind || 'scheduling') === 'scheduling'
          && prevLive.workerSession !== true
          && sameDispatchProject(prevLive.project || prevLive.cwd, project)
          && !isCandidateSessionClosed(prevLive, { sessions, store: activeStore, archivedById })) {
          target = prevLive;
        }
      }
      if (!target) target = candidates[0] || null;
    } else {
      target = candidates[0] || null;
    }

    // 若已命中同 planId 在途活跃 runId，先落盘 pending 记录再投递。
    if (knownRunId) {
      persistPending({
        runId: knownRunId,
        targetSessionId: target?.id || knownTargetId,
        targetSessionTitle: target?.title || knownTargetTitle,
        targetCreated: !target,
      });
    }

    const createSchedulingSession = async closedPrevious => {
      if (typeof sessions.start !== 'function') throw new SchedulingSessionError('当前无法新建调度会话', { status: 503 });
      try {
        const started = await sessions.start({
          kind: 'scheduling',
          project,
          prompt: plan.passphrase,
          ...(precreatedDag ? { precreatedDag } : {}),
          ...(compatApprovedDesign ? { compatApprovedDesign } : {}),
          onDagPrepared,
        });
        created = true;
        return started;
      } catch (startError) {
        if (startError?.dagPrecheckFailed) throw startError;
        const fallbackRunId = startError?.runId || startError?.passphraseDag?.runId || knownRunId || findActiveRunForPlan({ sessions, dagService, project, planId: plan.planId, planDigest: plan.planDigest })?.runId || null;
        if (fallbackRunId) {
          const pendingRecord = persistPending({
            runId: fallbackRunId,
            targetSessionId: startError?.targetSessionId || startError?.sessionId || knownTargetId,
            targetSessionTitle: knownTargetTitle || `${path.basename(project)} 调度`,
            targetCreated: true,
            deliveryError: safeMessage(startError),
          });
          return { __pendingFailure: pendingRecord };
        }
        const status = Number(startError?.status);
        const code = status >= 400 && status < 600 ? status : 502;
        const msg = closedPrevious
          ? `调度会话已关闭且新建失败：${safeMessage(startError)}`
          : `新建调度会话失败：${safeMessage(startError)}`;
        throw new SchedulingSessionError(msg, { status: code });
      }
    };

    if (target) {
      if (typeof sessions.send !== 'function') throw new SchedulingSessionError('会话发送通道不可用', { status: 503 });
      try {
        const delivered = await sessions.send(target.id, plan.passphrase, {
          ...(precreatedDag ? { precreatedDag } : {}),
          ...(compatApprovedDesign ? { compatApprovedDesign } : {}),
          onDagPrepared,
        });
        target = delivered?.id ? delivered : target;
      } catch (sendError) {
        if (isClosedTargetError(sendError)) {
          target = await createSchedulingSession(true);
        } else {
          const fallbackRunId = sendError?.runId || sendError?.passphraseDag?.runId || knownRunId || findActiveRunForPlan({ sessions, dagService, project, planId: plan.planId, planDigest: plan.planDigest })?.runId || null;
          if (fallbackRunId) {
            const pendingRecord = persistPending({
              runId: fallbackRunId,
              targetSessionId: sendError?.targetSessionId || sendError?.sessionId || target.id || knownTargetId,
              targetSessionTitle: target.title || knownTargetTitle || `${path.basename(project)} 调度`,
              targetCreated: false,
              deliveryError: safeMessage(sendError),
            });
            target = { __pendingFailure: pendingRecord };
          } else {
            throw sendError;
          }
        }
      }
    } else {
      target = await createSchedulingSession(false);
    }

    if (target?.__pendingFailure) {
      const pendingRecord = target.__pendingFailure;
      return {
        ok: false,
        recoverable: true,
        idempotent: false,
        dispatched: false,
        deliveryStatus: 'pending',
        deliveryPending: true,
        created: Boolean(pendingRecord.targetCreated),
        planId: plan.planId,
        planTitle: plan.planTitle,
        planDigest: plan.planDigest,
        specDigest: pendingRecord.specDigest,
        runId: pendingRecord.runId,
        existingRunId: pendingRecord.runId,
        passphrase: plan.passphrase,
        targetSessionId: pendingRecord.targetSessionId,
        targetSessionTitle: pendingRecord.targetSessionTitle,
        deliveryError: pendingRecord.deliveryError,
        error: `DAG 已建链（${pendingRecord.runId}），启动通知投递失败：${pendingRecord.deliveryError}；可再次点击幂等补投`,
        updatedAt: pendingRecord.updatedAt,
        designDispatch: evaluateDesignDispatchReadiness(session, { store: activeStore, planId: plan.planId, dagService }),
      };
    }

    if (target?.passphraseDag && target.passphraseDag.ok === false) {
      throw createPassphraseRejectionError(target.passphraseDag);
    }

    const resolvedRunId = target?.passphraseDag?.runId || knownRunId || findActiveRunForPlan({ sessions, dagService, project, planId: plan.planId, planDigest: plan.planDigest })?.runId || null;
    const targetTitle = String(target?.title || '').trim() || `${path.basename(project)} 调度`;
    const nowIso = now().toISOString();
    const record = {
      designSessionId: session.id,
      project: normalizeDispatchProject(project),
      planId: plan.planId,
      planTitle: plan.planTitle,
      planDigest: plan.planDigest,
      specDigest,
      passphrase: plan.passphrase,
      runId: resolvedRunId,
      targetSessionId: target.id,
      targetSessionTitle: targetTitle,
      targetCreated: created,
      deliveryStatus: 'delivered',
      deliveryError: null,
      dispatchedAt: nowIso,
      updatedAt: nowIso,
      source,
    };
    activeStore.set(record);
    return {
      ok: true,
      idempotent: false,
      dispatched: true,
      deliveryStatus: 'delivered',
      deliveryPending: false,
      created,
      planId: plan.planId,
      planTitle: plan.planTitle,
      planDigest: plan.planDigest,
      specDigest,
      runId: resolvedRunId,
      existingRunId: resolvedRunId,
      passphrase: plan.passphrase,
      targetSessionId: target.id,
      targetSessionTitle: targetTitle,
      dispatchedAt: record.dispatchedAt,
      updatedAt: record.updatedAt,
      designDispatch: evaluateDesignDispatchReadiness(session, { store: activeStore, planId: plan.planId, dagService }),
    };
  })();

  activeStore.inFlight.set(key, run);
  try { return await run; }
  finally { activeStore.inFlight.delete(key); }
}
