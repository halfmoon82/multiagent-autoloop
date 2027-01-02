import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { RestartError, consoleRestartManager, publicRestartRecord } from './service-restart.mjs';
import { classifySessionRequest } from './session-classify.mjs';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile, readdir, lstat, stat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HubError, hubRequest, readSchedulingEvent } from './hub.mjs';
import { readRuleOptionsAsync, saveRule, RuleError, defaultCheck } from './rules.mjs';
import { readPlatformModelsAsync, applyPlatformModels, discoverPlatforms, sessionLaunch, sessionPlatformsAsync, PlatformModelsError, SETTINGS_FILE, refreshConsoleAcpPlugin, normalizeExplicitTier } from './platform-models.mjs';
import { ArchiveError, ARCHIVE_STAMP, ARCHIVE_SEARCH_SUMMARY, archiveSearchSummary, archiveTranscriptCount, isArchiveId, resumeArchivedSession, toArchiveSummary } from './session-archive.mjs';
import { loadPolicy } from './detour-policy.mjs';
import { createPlanQuotaService } from './plan-quota.mjs';
import { modelLabels } from './models.mjs';
import {
  SchedulingSessionManager,
  SchedulingSessionError,
  createDesignDispatchStore,
  evaluateDesignDispatchReadiness,
  dispatchDesignPlan,
} from './scheduling-session.mjs';
import { createDesignConfirmService, DesignConfirmError, isSpokenConfirm } from './design-confirm.mjs';
import { ConsoleWorkerRequests } from './console-acp-worker.mjs';
import { DEFAULT_MAX_SESSIONS, MIN_SESSIONS, MAX_SESSIONS_UPPER_BOUND, maxSessionsIssue, saveMaxSessions, ConfigWriteError, sessionLimitPayload, parseMaxSessionsValue, readSessionCloseoutSetting, saveSessionCloseoutSetting } from './config.mjs';
import { HubSchedulingSessionAdapter, readLocalRunsByLanes } from './hub-scheduling-session.mjs';
import {
  ApprovedProjectsError,
  collectProjectActivityMap,
  discoverGitProjects,
  ensureApprovedProjectsRegistry,
  findProject,
  invalidateProjectsCache,
  readExcludedProjectPaths,
  readRegisteredProjects,
  registerApprovedProjects,
  scanProjectCandidatesSingleFlight,
  unregisterApprovedProject,
} from './projects.mjs';
import { createProject, retryProjectRemote, ProjectCreateError, DEFAULT_PROJECTS_ROOT } from './project-create.mjs';
import { readDetours, publicDetour } from './detour.mjs';
import { buildEffectiveRouting } from './effective-routing.mjs';
import { probeAllPlatforms } from './model-probe.mjs';
import { loadScores, ECI_ATTRIBUTION } from './eci-scores.mjs';
import { recommendSettings, rateLimitStats } from './platform-recommend.mjs';
import { loadChains, chainRuleNames } from './serial-progress.mjs';
import { mergeDagProgress } from './overview-progress.mjs';
import { aggregateProjectUsage } from './project-usage.mjs';
import { readArchive } from './archive.mjs';
import { isSvgPreviewBlocked, listArchiveArtifacts, readArchiveArtifact, resolveArchiveDownload, streamFileDownload } from './archive-artifacts.mjs';
import {
  EXPLICIT_SESSION_ARTIFACT_SOURCES,
  listSessionArtifacts,
  MAX_HTML_PREVIEW_BYTES,
  readableArtifactError,
  readResolvedHtmlPreview,
  readSessionHtmlPreview,
  registerSessionArtifact,
  validateArtifactLabel,
} from './artifacts.mjs';
import { attachArchiveUsage, sumRunUsage } from './archive-usage.mjs';
import { noModelAgentsOf, refreshUsage, releaseChainUsageReaders } from './chain-usage.mjs';
import { computeTodayOverview, dedupeDagNodeRuns, releaseSettlementReaders, settlementDayKey, settleTodayHubRuns, summarizeTodaySpending, usageLedgerSignature } from './usage-settlement.mjs';
import { createHubSnapshot } from './hub-snapshot.mjs';
import { buildCapacityStatus } from './capacity-status.mjs';
import { closeSharedHubDb, createHubCardReaders, createUsageRunsReader } from './hub-usage-db.mjs';
import { createUsageProjector } from './usage-projection-worker.mjs';
import { readCloseouts } from './chain-closeout.mjs';
import { createDagService, createDagBounded, DagServiceError, withHubUsage, collectHubRuns, slimDagRing } from './dag-service.mjs';
import { wakeDagControllers } from './dag-runtime.mjs';
import { createProjectionCache, sendCachedJson, serializeJsonPayload } from './hub-state-cache.mjs';
import { isTerminal } from './dag-run.mjs';
import { attachActualModels, resolveRunModel } from './run-model.mjs';
import { addBilling } from '../mobile/src/core/billing.mjs';
import { attachOfficialCostToRuns, projectDagNodeRuns } from './official-cost.mjs';
import { buildDagRing } from './dag-model.mjs';
import { createDagEnrichCache, createDagHubRunCache, dagEnrichCacheKey, DAG_ENRICH_CACHE_MS } from './dag-enrich-cache.mjs';
import { CardDelegateError, CONTROL_PLANE_PROJECT_LABEL, MAX_DELEGATE_RETRIES, buildDelegateRetryEvent, createCardDelegateStore, delegateOpenCard, delegateSubject, readCardProjectionFromHubDb, resolveDelegateProject, resolveProjectFromRunCwd, settleDelegations, settleDelegationsByEvents } from './card-delegate.mjs';
import { detectConsoleOrRuntimeDir } from './dag-wiring.mjs';
import { getCardRouting, CardFilterError, shouldHideCardFromHumanTodo, decorateFallbackHumanCard } from './card-routing.mjs';
import { buildDecisionCardDedupKey, classifyCardSessionScope } from './card-router.mjs';
import { DecisionCardError, createSessionDecisionService, resolveDecisionSource, wrapSessionDecisions } from './decision-card.mjs';
import { createDeviceStore, DeviceAuthError } from './device-auth.mjs';
import {
  OFFICIAL_VPN_RELAY_ORIGIN,
  createAppVpnHost,
  isLoopbackVpnRelayOrigin,
  normalizeVpnRelayOrigin,
  resolveFixedVpnRelayOrigin,
  validateAppVpnForwardPath,
} from './app-vpn.mjs';
import { createWifiPairManager } from './wifi-pair.mjs';
import { createPushDispatcher, resolveHuaweiHarmony } from './push-dispatch.mjs';
import { createNotificationLog } from './notification-log.mjs';
import { checkDualSourceUpdate, checkHarmonyAppUpdate, checkMobileAppUpdate, readConsoleVersion } from './update-check.mjs';
import { checkHubUpdate } from './hub-update-check.mjs';
import {
  handleMobileWrite,
  readCardForWrite,
  redeemPreviewTicket,
  retryRegisteredProjectWiring,
  sendPreviewErrorHtml,
  sendPreviewHtml,
  wireCreatedProjectRoutes,
  wireImportedProjectsBatch,
} from './mobile-write.mjs';
import { MAX_ATTACHMENT_REQUEST_BYTES } from './session-attachments.mjs';
import { createWhisperTranscriber, audioExtension, parseMultipartAudio, WhisperError, MAX_AUDIO_BYTES } from './whisper-transcribe.mjs';
import { BUILTIN_PLUGIN_IDS, buildBuiltinPluginInput, createSessionPluginService, SessionPluginError } from './session-plugins.mjs';
import { SessionContextError } from './session-context.mjs';
import { createNotebooklmJobDelivery } from './notebooklm-job-delivery.mjs';
import { loadDesignBaseline } from './design-baseline.mjs';
import {
  buildSourceAuditDagPlan,
  evaluateDesignChallengeReadiness,
  extractDesignChallengeMaterial,
  extractSpokenAuditDirections,
  isSourceAuditUiNode,
  isSpokenSourceAuditTrigger,
  normalizeAuditDirections,
  OPT_SWEEP_RULE_NAME,
  optStageAgentId,
  optStageEventType,
  redactOptText,
  resumeHubRule,
  resolveSourceAuditFindingSubset,
  SOURCE_AUDIT_DIRECTIONS,
  summarizeOptChainProgress,
} from './opt-chain.mjs';
import { createOptChainSweeper, readOptChainState } from './opt-chain-sweep.mjs';
import { createConsoleReviewDispatch } from './pr-review-sweep.mjs';
import { reconcileSessionCloseoutRule } from './session-closeout.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(MODULE_DIR, '..', 'public');
const FILES = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']], ['/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']], ['/format.mjs', ['format.mjs', 'text/javascript; charset=utf-8']],
  ['/dom-stable.mjs', ['dom-stable.mjs', 'text/javascript; charset=utf-8']],
  ['/status-sections.mjs', ['status-sections.mjs', 'text/javascript; charset=utf-8']],
  ['/views.mjs', ['views.mjs', 'text/javascript; charset=utf-8']], ['/mission-drawer.mjs', ['mission-drawer.mjs', 'text/javascript; charset=utf-8']], ['/rule-form.mjs', ['rule-form.mjs', 'text/javascript; charset=utf-8']],
  ['/dag-model.mjs', ['dag-model.mjs', 'text/javascript; charset=utf-8']], ['/dag-views.mjs', ['dag-views.mjs', 'text/javascript; charset=utf-8']], ['/dag-authorize.mjs', ['dag-authorize.mjs', 'text/javascript; charset=utf-8']], ['/dag-app.mjs', ['dag-app.mjs', 'text/javascript; charset=utf-8']], ['/admin-platform-models.mjs', ['admin-platform-models.mjs', 'text/javascript; charset=utf-8']], ['/progress-view.mjs', ['progress-view.mjs', 'text/javascript; charset=utf-8']], ['/dag.css', ['dag.css', 'text/css; charset=utf-8']],
  ['/device.mjs', ['device.mjs', 'text/javascript; charset=utf-8']], ['/qr.mjs', ['qr.mjs', 'text/javascript; charset=utf-8']],
  ['/vendor/qrcode-generator.mjs', ['vendor/qrcode-generator.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']], ['/brand.css', ['brand.css', 'text/css; charset=utf-8']],
  ['/archive-view.mjs', ['archive-view.mjs', 'text/javascript; charset=utf-8']], ['/markdown-view.mjs', ['markdown-view.mjs', 'text/javascript; charset=utf-8']], ['/archive.css', ['archive.css', 'text/css; charset=utf-8']],
  ['/session-limit.mjs', ['session-limit.mjs', 'text/javascript; charset=utf-8']],
  ['/session-closeout-setting.mjs', ['session-closeout-setting.mjs', 'text/javascript; charset=utf-8']],
  ['/service-restart.mjs', ['service-restart.mjs', 'text/javascript; charset=utf-8']],
  ['/dispatch-prompt.mjs', ['dispatch-prompt.mjs', 'text/javascript; charset=utf-8']],
  ['/voice-input.mjs', ['voice-input.mjs', 'text/javascript; charset=utf-8']], ['/voice-ui.mjs', ['voice-ui.mjs', 'text/javascript; charset=utf-8']], ['/voice-boot.mjs', ['voice-boot.mjs', 'text/javascript; charset=utf-8']],
  ['/session-plugins.mjs', ['session-plugins.mjs', 'text/javascript; charset=utf-8']],
  ['/update-check.mjs', ['update-check.mjs', 'text/javascript; charset=utf-8']],
  ['/notify-banner.mjs', ['notify-banner.mjs', 'text/javascript; charset=utf-8']],
  ['/harmony-topbar.mjs', ['harmony-topbar.mjs', 'text/javascript; charset=utf-8']],
  ['/harmony-dag.mjs', ['harmony-dag.mjs', 'text/javascript; charset=utf-8']],
  ['/harmony-session.mjs', ['harmony-session.mjs', 'text/javascript; charset=utf-8']],
  ['/artifact-preview.mjs', ['artifact-preview.mjs', 'text/javascript; charset=utf-8']],
  ['/connection-state.mjs', ['connection-state.mjs', 'text/javascript; charset=utf-8']],
  ['/harmony-topbar.css', ['harmony-topbar.css', 'text/css; charset=utf-8']],
  ['/harmony-dag.css', ['harmony-dag.css', 'text/css; charset=utf-8']],
  ['/harmony-session.css', ['harmony-session.css', 'text/css; charset=utf-8']],
  ['/artifact-preview.css', ['artifact-preview.css', 'text/css; charset=utf-8']],
]);
// 移动端壳资源（独立前端，不与 public/ 网页控制台混用）：固定白名单，不读取任意路径。
const MOBILE = path.join(MODULE_DIR, '..', 'mobile', 'app', 'www');
const MOBILE_FILES = new Map([
  ['/mobile/', ['index.html', 'text/html; charset=utf-8']],
  ['/mobile/index.html', ['index.html', 'text/html; charset=utf-8']],
  ['/mobile/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/shell.mjs', ['shell.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/scan.mjs', ['scan.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/native-scan.mjs', ['native-scan.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/album.mjs', ['album.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/update.mjs', ['update.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/icons.mjs', ['icons.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/collapsible-cards.mjs', ['collapsible-cards.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/vendor/qr-decoder.mjs', ['vendor/qr-decoder.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/vendor/jsqr.mjs', ['vendor/jsqr.mjs', 'text/javascript; charset=utf-8']],
  ['/mobile/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/mobile/brand.css', ['brand.css', 'text/css; charset=utf-8']],
  ['/mobile/manifest.webmanifest', ['manifest.webmanifest', 'application/manifest+json; charset=utf-8']],
  ['/mobile/icon.svg', ['icon.svg', 'image/svg+xml']],
]);
// 受限目录规则（scaffold）：页面模块与视图模型各自限定在一个目录内，页面用 ../src/... 引用视图模型。
// 白名单之上的两条规则：/mobile/pages/<kebab>.(mjs|css) 与 /mobile/src/<kebab 路径>.mjs。
// 仅接受 kebab 名；..、非 .mjs、符号链接、realpath 逃逸一律 404。
const MOBILE_SRC = path.join(MODULE_DIR, '..', 'mobile', 'src');
const KEBAB_SEGMENT = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// 管理后台「检查更新」：服务端读公开发布源（不带令牌），失败如实返回 status:'error'，不抛 5xx。
// 网络注入点 config.updateFetch 仅供测试。浏览器与 Mac 设备路由共用，保证结果一致。
function hubUpdateCheckResult(config) {
  return checkHubUpdate({ root: config.root, ...(config.updateFetch ? { fetchImpl: config.updateFetch } : {}) });
}

async function consoleUpdateCheckResult(config, url, headers) {
  const current = readConsoleVersion();
  if (!current) return { status: 'error', kind: 'console', current: null, error: 'unknown-version', message: '无法读取本地版本号，不能比较。' };
  // repoPath：本控制台所在仓库根（真实路径），前端「交给会话处理」据此预选项目；不在项目列表里就不预选。
  let repoPath = null;
  try { repoPath = realpathSync(path.join(MODULE_DIR, '..')); } catch { /* 取不到就不预选 */ }
  const rawSource = url.searchParams.get('source');
  const source = rawSource === 'oss' || rawSource === 'github' ? rawSource : undefined;
  return {
    ...(await checkDualSourceUpdate({
      kind: 'console',
      current,
      source,
      headers,
      ...(config.updateFetch ? { fetchImpl: config.updateFetch } : {}),
    })),
    repoPath,
  };
}

async function readMobileFile(file, root, type) {
  try {
    const relative = path.relative(root, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
    if ((await lstat(root)).isSymbolicLink()) return null;
    let cursor = root;
    for (const segment of relative.split(path.sep)) {
      cursor = path.join(cursor, segment);
      if ((await lstat(cursor)).isSymbolicLink()) return null;
    }
    if (!(await stat(file)).isFile()) return null;
    const real = await realpath(file);
    const realRoot = await realpath(root);
    if (real !== realRoot && !real.startsWith(realRoot + path.sep)) return null;
    return { body: await readFile(real), type };
  } catch {
    return null;
  }
}
export async function resolveMobileAsset(pathname, { www = MOBILE, src = MOBILE_SRC } = {}) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  if (decoded.includes('\0') || decoded.includes('\\') || decoded.split('/').includes('..')) return null;
  let match;
  if ((match = /^\/mobile\/pages\/([^/]+)\.(mjs|css)$/.exec(decoded))) {
    if (!KEBAB_SEGMENT.test(match[1])) return null;
    const type = match[2] === 'css' ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8';
    const root = path.join(www, 'pages');
    return readMobileFile(path.join(root, `${match[1]}.${match[2]}`), root, type);
  }
  if ((match = /^\/mobile\/src\/(.+)\.mjs$/.exec(decoded))) {
    const segments = match[1].split('/');
    if (!segments.length || !segments.every(segment => KEBAB_SEGMENT.test(segment))) return null;
    return readMobileFile(path.join(src, `${match[1]}.mjs`), src, 'text/javascript; charset=utf-8');
  }
  return null;
}
// 移动端安全入口只中继这些既定只读控制台 API；不代理任意 URL，设备授权管理 API 不在此列。
const MOBILE_API_ALLOWLIST = new Map([
  ['state', '/api/state'], ['projects', '/api/projects'], ['rules', '/api/rules'],
  ['dag-runs', '/api/dag-runs'], ['archive', '/api/archive'], ['closeouts', '/api/closeouts'],
  ['sessions', '/api/scheduling-sessions'], ['session-archives', '/api/session-archives'],
  ['detours', '/api/detours'], ['serial-progress', '/api/serial-progress'], ['project-usage', '/api/project-usage'],
  ['source-audits', '/api/source-audits'], ['artifacts', '/api/artifacts'],
  ['plan-quota', '/api/plan-quota'],
]);
// 移动端静态资源内容 hash 长缓存：版本 = 全部移动端文件内容的 sha256 前 16 位。
// 入口文档仍 no-store，并把本地 css/mjs 引用与模块 import 改写成带 ?v=<版本>；URL 版本与当前内容一致才发 immutable，
// 内容变化 → 版本变化 → 全部 URL 变化，旧缓存自然失效。不带或带错版本一律保持 no-store。符号链接不进入版本计算。
const MOBILE_CACHE_IMMUTABLE = 'public, max-age=31536000, immutable';
let mobileVersionMemo = null;
async function walkMobileFiles(root, rel = '') {
  const out = [];
  for (const entry of (await readdir(path.join(root, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const next = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...await walkMobileFiles(root, next));
    else if (entry.isFile()) out.push(next);
  }
  return out;
}
export async function mobileAssetVersion({ roots = [MOBILE, MOBILE_SRC], now = Date.now() } = {}) {
  const key = roots.join('\0');
  if (mobileVersionMemo && mobileVersionMemo.key === key && now - mobileVersionMemo.at < 1000) return mobileVersionMemo.value;
  const hash = createHash('sha256');
  try {
    for (const root of roots) for (const rel of await walkMobileFiles(root)) hash.update(`${path.basename(root)}/${rel}\0`).update(await readFile(path.join(root, rel)));
  } catch { return null; }
  const value = hash.digest('hex').slice(0, 16);
  mobileVersionMemo = { key, at: now, value };
  return value;
}
export function versionMobileText(text, type, version) {
  if (!version) return text;
  if (type.startsWith('text/javascript')) return text.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"?#]+\.mjs)\2/g, `$1$2$3?v=${version}$2`);
  if (type.startsWith('text/html')) return text.replace(/\b(href|src)="(\.\/[^"?#]+\.(?:css|mjs))"/g, `$1="$2?v=${version}"`);
  return text;
}
async function sendMobileAsset(res, url, body, type) {
  const version = await readSingleFlight('mobile:version', () => mobileAssetVersion()).catch(() => null);
  const requested = url.searchParams.get('v');
  const immutable = Boolean(version) && requested === version && !type.startsWith('text/html');
  const payload = /^(text\/(javascript|html))/.test(type) ? versionMobileText(body.toString('utf8'), type, version) : body;
  res.writeHead(200, { ...securityHeaders(), ...(immutable ? { 'cache-control': MOBILE_CACHE_IMMUTABLE } : {}), 'content-type': type });
  res.end(payload);
}
export function securityHeaders() {
  return { 'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer', 'cache-control': 'no-store' };
}
export function jsonResponse(res, status, value) { res.writeHead(status, { ...securityHeaders(), 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value)); }
function wantsHtmlPreviewError(req) {
  const dest = String(req?.headers?.['sec-fetch-dest'] || '').toLowerCase();
  if (dest === 'iframe' || dest === 'document') return true;
  return String(req?.headers?.accept || '').toLowerCase().includes('text/html');
}
function sendPreviewFailure(req, res, status, message) {
  const headOnly = req.method === 'HEAD';
  if (wantsHtmlPreviewError(req)) {
    sendPreviewErrorHtml(res, status, message, { headOnly });
    return true;
  }
  res.writeHead(status, { ...securityHeaders(), 'content-type': 'application/json; charset=utf-8' });
  res.end(headOnly ? undefined : JSON.stringify({ error: message }));
  return true;
}
function previewErrorInfo(error, fallbackStatus = 404) {
  if (error?.status === 413 || error?.code === 'PREVIEW_TOO_LARGE') {
    return { status: 413, message: '该 HTML 文件超过 20MB 在线预览上限，请下载后查看' };
  }
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? error.status : fallbackStatus;
  return { status, message: readableArtifactError(error) };
}
// 插件隔离沙箱面板响应头：HTTP 层本身强制 sandbox allow-scripts（配合 <iframe sandbox="allow-scripts"> 双重隔离，
// 即使直接顶层访问也处于 opaque null 源），禁外连（connect-src 'none'）、仅同源控制台可嵌（frame-ancestors 'self'）。
function sendPluginSandboxHtml(res, html) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  });
  res.end(String(html ?? ''));
}
function decodePluginId(raw) {
  try { return decodeURIComponent(raw); }
  catch { throw new RequestError(400, '插件 ID 编码不合法'); }
}

function desktopPluginSummary({ id, name, enabled, description, hasPanel, toolsCount }) {
  return { id, name, enabled, description, hasPanel, toolsCount };
}

const DESKTOP_PLUGINS = '/api/mobile/desktop-plugins';
async function desktopPlugins(config, req, res, url, device) {
  const service = config.sessionPlugins;
  const route = url.pathname.slice(DESKTOP_PLUGINS.length);
  if (req.method === 'GET' && route === '') {
    return jsonResponse(res, 200, { plugins: (service?.list() ?? []).filter(plugin => plugin.enabled).map(desktopPluginSummary) });
  }
  const match = /^\/([a-z0-9][a-z0-9._-]{0,63})\/(panel|panel-frame|call)$/.exec(route);
  if (!match) throw new RequestError(404, '没有这个插件操作');
  const [, pluginId, action] = match;
  if (!service) throw new RequestError(503, '会话插件通道不可用');

  if (action === 'panel-frame' && req.method === 'GET') {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '拒绝跨站访问插件面板');
    const entry = service.redeemPanelFrameTicket(pluginId, url.searchParams.get('token'), device.id);
    if (!entry) throw new RequestError(404, '插件面板凭证无效或已过期，请刷新面板');
    return sendPluginSandboxHtml(res, entry.html);
  }

  if (req.method !== 'POST' || action === 'panel-frame') throw new RequestError(404, '没有这个插件操作');
  checkWrite(req, config.publicHost);
  const body = await readJson(req);
  if (action === 'panel') {
    if (body.uri !== undefined) throw new RequestError(400, '设备只能打开已登记的插件面板');
    const loaded = await service.loadPanel(pluginId);
    const { token } = service.createPanelFrameTicket(pluginId, loaded, device.id);
    const frameUrl = `/api/session-plugins/${pluginId}/panel-frame?token=${token}`;
    return jsonResponse(res, 200, { plugin: desktopPluginSummary(loaded.plugin), frameUrl });
  }
  const result = await service.callTool(pluginId, { name: body.name, arguments: body.arguments ?? {} }, { panelOnly: true });
  return jsonResponse(res, 200, { result });
}
class RequestError extends Error { constructor(status, message) { super(message); this.status = status; } }
// Host 为 publicHost（公网入口，终结 HTTPS）时 Origin 只认 https://<publicHost>；否则沿用本机同源口径，并额外允许 https://<publicHost>。
// 一键配置（设计稿 ①–⑤）：真实探测 + 第三方评分 + 建议，只读不保存；同一控制台同一时刻只跑一轮，重复点击复用进行中的那轮。
const oneClickRuns = new WeakMap();
// 探测任务登记：整轮可能超过 2 分钟，远程入口（Cloudflare）对单条连接有总时长限制，挂起等整轮会被边缘掐断，
// 所以 POST 只开工立即回 202，结果由 GET 轮询；最近一轮完成的完整结果保留到下一次开工。
const oneClickJobs = new WeakMap();
function startOneClickProbeJob(config) {
  let job = oneClickJobs.get(config);
  if (!job) { job = { run: null, result: null }; oneClickJobs.set(config, job); }
  if (!job.run) {
    job.error = null;
    job.run = runOneClickProbe(config)
      .then(result => { job.result = result; })
      .catch(error => { job.error = String(error?.message || error); job.result = null; })
      .finally(() => { job.run = null; });
  }
  return job;
}
function runOneClickProbe(config) {
  if (oneClickRuns.has(config)) return oneClickRuns.get(config);
  const run = (async () => {
    let policy = null; try { policy = loadPolicy(config); } catch { policy = null; }
    const data = await readPlatformModelsAsync(config, { ...(config.platformCatalog ? { catalog: config.platformCatalog } : {}), policy });
    const [probes, scores] = await Promise.all([probeAllPlatforms(data.platforms, config.modelProbeOptions || {}), loadScores(config, config.scoreOptions || {})]);
    let detours = []; try { detours = readDetours(config); } catch { detours = []; }
    const current = { platforms: Object.fromEntries(data.platforms.map(platform => [platform.id, platform.tiers || { light: '', standard: '', heavy: '' }])), roles: data.roles, sessions: data.sessions };
    const suggestion = recommendSettings({ platforms: data.platforms, probes, scores: scores.scores, current, stats: rateLimitStats(detours) });
    return { probedAt: new Date().toISOString(), probes, scores: { source: scores.source, fetchedAt: scores.fetchedAt, ...(scores.error ? { error: scores.error } : {}), attribution: ECI_ATTRIBUTION }, suggestion };
  })().finally(() => oneClickRuns.delete(config));
  oneClickRuns.set(config, run);
  return run;
}

function originAllowed(origin, host, publicHost) {
  const publicOrigin = publicHost ? `https://${publicHost}` : null;
  if (publicHost && host === publicHost) return origin === publicOrigin;
  return origin === `http://${host}` || origin === `https://${host}` || origin === publicOrigin;
}
function revokeRequestMeta(req, channel) {
  const xff = req.headers['x-forwarded-for'];
  return {
    channel,
    remoteAddress: String(req.socket?.remoteAddress || ''),
    forwardedFor: Array.isArray(xff) ? xff.join(',') : String(xff || ''),
    userAgent: String(req.headers['user-agent'] || ''),
    clientTag: String(req.headers['x-nomoto-client'] || ''),
  };
}

function checkWrite(req, publicHost = null) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin, req.headers.host, publicHost)) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['x-console-request'] !== '1') throw new RequestError(403, '缺少控制台请求标记');
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '操作内容必须是 JSON');
}
// 本控制台对调用方的 origin（App 以它作多控制台注册表的键）：经 publicHost 进来恒为 https，本机直连按 Host 头。
function requestOrigin(req, publicHost = null) {
  const host = String(req.headers.host || '').toLowerCase();
  const forwarded = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const secure = forwarded === 'https' || (publicHost && host === publicHost);
  return `${secure ? 'https' : 'http'}://${host}`;
}
// 远程访问层必须终结为 HTTPS；本机直连（无转发头）保持不变。
function requireSecureTransport(req) {
  const forwarded = req.headers['x-forwarded-proto'];
  if (forwarded && forwarded.split(',')[0].trim().toLowerCase() !== 'https') throw new RequestError(403, '远程访问必须使用 HTTPS');
}
// 设备级授权：解除授权后同一凭据立即失效；只返回该设备自身的公开信息。
function requireMobileDevice(req, config, options) {
  const token = req.headers['x-device-token'];
  if (!config.deviceAuth || typeof token !== 'string' || !config.deviceAuth.isAuthorizedToken(token)) {
    throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  }
  const device = typeof config.deviceAuth.touch === 'function' ? config.deviceAuth.touch(token, options) : null;
  if (!device) throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  return device;
}
async function readJson(req, limit = 65536) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new RequestError(413, '请求内容过大'); chunks.push(chunk); }
  if (!size) return {};
  try { const value = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error(); return value; }
  catch { throw new RequestError(400, '请求内容不是有效的 JSON 对象'); }
}
// 二进制请求体读取：超过 limit 立即中断并抛 413（不再继续接收）。
async function readRaw(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw new RequestError(413, '音频过大');
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > limit) throw new RequestError(413, '音频过大'); chunks.push(chunk); }
  return Buffer.concat(chunks);
}
// 语音转写：设备级鉴权后受理；音频为 audio/* 或 multipart，校验顺序 401→415→503→429→413。
// 调用方：带 x-device-token 的走设备授权（App，令牌无效即 401，不退回网页通道）；
// 无令牌但带 x-console-request 的是网页控制台，须通过同源校验，冷却共用一个键。
const WEB_SPEECH_KEY = 'web-console';
function speechCaller(config, req) {
  requireSecureTransport(req);
  if (req.headers['x-device-token'] !== undefined) return requireMobileDevice(req, config).id;
  if (req.headers['x-console-request'] !== '1') throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin, req.headers.host, config.publicHost)) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  return WEB_SPEECH_KEY;
}
// 套餐额度服务：同一 config 复用一份（缓存与单飞才有效）；测试可注入 config.planQuota。
const planQuotaServices = new WeakMap();
function planQuota(config) {
  if (config.planQuota) return config.planQuota;
  let service = planQuotaServices.get(config);
  if (!service) { service = createPlanQuotaService(config); planQuotaServices.set(config, service); }
  return service;
}
// 套餐额度只读：设备令牌走设备授权（无效即 401，不退回网页通道）；
// 无令牌的是网页控制台，须同时满足同源与控制台请求标记，任一不满足都是 401（不是 403）。
// 鉴权全部通过后才要求 HTTPS。
function planQuotaCaller(config, req) {
  if (req.headers['x-device-token'] !== undefined) { requireMobileDevice(req, config); return requireSecureTransport(req); }
  if (req.headers['x-console-request'] !== '1') throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin, req.headers.host, config.publicHost)) throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
  requireSecureTransport(req);
}
// 只读：转写工具是否可用；不回传路径等细节。
function handleSpeechStatus(config, req, res) {
  speechCaller(config, req);
  let available = true;
  try { config.whisperTranscriber.assertAvailable(); } catch (error) { if (error instanceof WhisperError) available = false; else throw error; }
  return jsonResponse(res, 200, { available });
}
async function handleSpeechTranscribe(config, req, res) {
  const callerKey = speechCaller(config, req);
  const transcriber = config.whisperTranscriber;
  const contentType = req.headers['content-type'] || '';
  const multipart = contentType.split(';')[0].trim().toLowerCase() === 'multipart/form-data';
  if (!multipart && !audioExtension(contentType)) throw new RequestError(415, '请上传音频内容');
  try { transcriber.assertAvailable(); transcriber.claimCooldown(callerKey); }
  catch (error) { if (error instanceof WhisperError) throw new RequestError(error.status, error.message); throw error; }
  let audio = await readRaw(req, MAX_AUDIO_BYTES);
  let extension = audioExtension(contentType);
  if (multipart) {
    const part = parseMultipartAudio(audio, contentType);
    extension = part && audioExtension(part.type);
    if (!extension) throw new RequestError(415, '请上传音频内容');
    audio = part.data;
  }
  try { return jsonResponse(res, 200, await transcriber.transcribe(audio, extension)); }
  catch (error) { if (error instanceof WhisperError) throw new RequestError(error.status, error.message); throw error; }
}
function idOf(text) { const id = Number(text); if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(id)) throw new RequestError(400, '编号无效'); return id; }
// 模型显示映射：每个执行者自己的模型（分档执行者命令里带 --model）优先，缺失才退回宿主默认标签。
// /api/rules（总览、串行链）与 /api/dag-runs/:id（DAG 详情）共用这一个口径，避免两处各算各的。
async function modelMap(agents = []) {
  const defaults = await readSingleFlight('models', modelLabels);
  return { ...defaults, ...Object.fromEntries(agents.filter(agent => agent.model).map(agent => [agent.id, agent.model])) };
}

// Disk I/O can stall inside macOS EndpointSecurity. Coalesce requests for the same
// file, and bound the HTTP wait without starting another read while the first is blocked.
const DISK_READ_WAIT_MS = 5000;
const MAX_PENDING_READS = 64;
const pendingReads = new Map();
async function waitForRead(promise) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new RequestError(503, '本机文件读取暂时超时，请稍后重试')), DISK_READ_WAIT_MS); }),
    ]);
  } finally { clearTimeout(timer); }
}

async function readSingleFlight(key, read) {
  let pending = pendingReads.get(key);
  if (!pending) {
    if (pendingReads.size >= MAX_PENDING_READS) throw new RequestError(503, '本机文件读取暂时繁忙，请稍后重试');
    const diskRead = Promise.resolve().then(read).finally(() => pendingReads.delete(key));
    pending = waitForRead(diskRead);
    pendingReads.set(key, pending);
  }
  return pending;
}

const ruleOptionsCache = new Map();
let ruleReadEpoch = 0;
function cachedRuleOptions(config) {
  const file = config?.rulesFile;
  const epoch = ruleReadEpoch;
  return readSingleFlight(`rules:${epoch}:${file}`, () => loadRuleOptions(config, epoch));
}

async function loadRuleOptions(config, epoch) {
  const file = typeof config?.rulesFile === 'string' && config.rulesFile ? config.rulesFile : null;
  if (!file) return { options: await readRuleOptionsAsync(config), stamp: null };
  let st;
  try { st = await stat(file, { bigint: true }); }
  catch {
    ruleOptionsCache.delete(file);
    return { options: await readRuleOptionsAsync(config), stamp: null };
  }
  const stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  const hit = ruleOptionsCache.get(file);
  if (hit && hit.stamp === stamp) {
    ruleOptionsCache.delete(file);
    ruleOptionsCache.set(file, hit);
    return hit;
  }
  const options = await readRuleOptionsAsync(config);
  const entry = { options, stamp };
  if (epoch === ruleReadEpoch) {
    ruleOptionsCache.delete(file);
    ruleOptionsCache.set(file, entry);
    while (ruleOptionsCache.size > 32) ruleOptionsCache.delete(ruleOptionsCache.keys().next().value);
  }
  return entry;
}

async function cachedNoModelAgents(config, agents = null) {
  try {
    const list = Array.isArray(agents) ? agents : (await cachedRuleOptions(config)).options.agents || [];
    return noModelAgentsOf(config, list);
  } catch {
    return noModelAgentsOf(config, []);
  }
}

const RING_DIGEST = Symbol.for('autoloop.dag.ringDigest');
const RING_FULL_DIGEST = Symbol.for('autoloop.dag.ringFullDigest');
const RING_SLIM = Symbol.for('autoloop.dag.ringSlim');
const activeRingMemo = new WeakMap();

const hubRunMemoSig = hubRuns => [...hubRuns]
  .sort((a, b) => (Number(a?.id) || 0) - (Number(b?.id) || 0))
  .map(hr => `${hr?.id}:${hr?.state || ''}:${hr?.agent || ''}:${hr?.attempts ?? ''}:${hr?.finishedAt || ''}:${JSON.stringify(hr?.usage ?? null)}`)
  .join(',');

const ringDigestOf = (rawRing, slim) => {
  if (!rawRing) return 'raw';
  if (slim) return rawRing[RING_DIGEST] || 'raw';
  if (!rawRing[RING_FULL_DIGEST]) {
    Object.defineProperty(rawRing, RING_FULL_DIGEST, {
      value: createHash('sha256').update(JSON.stringify(rawRing)).digest('base64url'),
      enumerable: false,
    });
  }
  return rawRing[RING_FULL_DIGEST];
};

// 在途 run 的移动端环摘要补真实执行 Agent/模型/用量：与详情接口同一条 withHubUsage 链路，
// App 总览卡/DAG 页由此与网页端信息口径一致（2026-11-30 主人定）。已完结 run 不补（不为它们翻 Hub 历史）；
// Hub 读不到时 fail-open 保留原摘要，界面如实写未上报，列表不 502。
// DAG 节点轮次附真实执行模型：hub.hubRun = Hub 轮次号，终态永久缓存。
function projectDagNodes(config, nodeRuns, projector = config.usageProjector) {
  if (projector) return projector.project({ nodeRuns }, { dag: true });
  return projectDagNodeRuns({ config, nodeRuns });
}

export { DAG_ENRICH_CACHE_MS };
const hubStatePage = (config, before) => hubRequest(
  config,
  '/v1/state' + (before == null ? '' : `?before=${before}`),
  Number.isFinite(config.dagHubPageCacheMs) ? { cacheMs: config.dagHubPageCacheMs } : {},
);

// 本地中台库存在时按轮次号索引点查（readRunsByIds），不再翻 ?before= 历史页；库未生成时回退旧分页。
const localRunReaders = new Map();
function localRunsReader(config) {
  if (typeof config.usageRuns?.readRunsByIds === 'function' || typeof config.usageRuns?.byIds === 'function') return config.usageRuns;
  if (!config.root) return null;
  const key = path.resolve(config.root);
  if (!existsSync(path.join(key, 'hub.db'))) return null;
  if (!localRunReaders.has(key)) localRunReaders.set(key, createUsageRunsReader(key));
  return localRunReaders.get(key);
}
const readRunsByIds = (reader, ids) => (reader.readRunsByIds || reader.byIds).call(reader, ids);

// 节点轮次只存 Hub 轮次号；已终态轮次的 Agent/用量是终值，按轮次号复用长 TTL 缓存，
// 刷新时只重取在途节点轮次（通常 1 页），不再为历史轮次把 12 页翻满。
// 同一 Hub run 可被多个节点轮次共享（线上 24038/24061/24098/24100 等）：必须所有引用它的
// 节点轮次都终态、且 Hub run 自身已终态，才可进长缓存；否则在途节点的用量会被冻在中间值。
const HUB_TERMINAL_STATES = new Set(['done', 'completed', 'succeeded', 'nothing', 'failed', 'error', 'cancelled', 'canceled', 'refusal', 'refused']);
const hubRunTerminal = run => Boolean(run && (run.finishedAt || HUB_TERMINAL_STATES.has(String(run.state || ''))));

async function hubRunsForDetail(config, detail) {
  const terminalById = new Map();
  for (const nodeRun of detail.nodeRuns || []) {
    const id = nodeRun?.hub?.hubRun;
    if (!Number.isInteger(id)) continue;
    terminalById.set(id, (terminalById.get(id) ?? true) && isTerminal(nodeRun.status));
  }
  const byId = new Map();
  const missing = [];
  for (const id of terminalById.keys()) {
    const cached = config.dagHubRunCache?.get(id);
    if (cached) byId.set(id, cached); else missing.push(id);
  }
  let paginationFailed = false;
  if (missing.length) {
    const reader = localRunsReader(config);
    if (reader) {
      try {
        for (const run of await readRunsByIds(reader, missing)) {
          const id = Number(run?.id);
          if (terminalById.has(id)) byId.set(id, run);
        }
      } catch (error) {
        paginationFailed = true;
        console.error(`[dag] 本地中台库按轮次号回读失败：${error.message}`);
      }
    } else {
      const fetched = await collectHubRuns(async before => {
        try { return await hubStatePage(config, before); }
        catch (error) { paginationFailed = true; throw error; }
      }, missing, { maxPages: Math.max(12, missing.length + 1) });
      for (const run of fetched) {
        const id = Number(run?.id);
        if (terminalById.has(id)) byId.set(id, run);
      }
    }
  }
  const incomplete = paginationFailed && missing.some(id => !byId.has(id));
  if (!incomplete) {
    for (const id of missing) {
      const run = byId.get(id);
      if (run && terminalById.get(id) === true && hubRunTerminal(run)) config.dagHubRunCache?.set(id, run);
    }
  }
  return { hubRuns: [...byId.values()], incomplete };
}

async function enrichActiveDagSummaries(config, runs = [], snapshot = config.dagService, { slim = false } = {}) {
  const active = runs.filter(run => run?.mobileSummary?.ring && !isTerminal(run.status));
  if (!active.length) return { runs, enrichSig: '' };
  let ruleEntry = { options: { agents: [] }, stamp: null };
  try { ruleEntry = await cachedRuleOptions(config); } catch { /* 缺规则不阻断列表 */ }
  const agentMeta = ruleEntry.options.agents || [];
  const adapters = Object.fromEntries(agentMeta.map(agent => [agent.id, agent.adapter]));
  const models = await modelMap(agentMeta);
  const cache = config.dagEnrichCache;
  let memoByRun = cache ? activeRingMemo.get(cache) : null;
  if (cache && !memoByRun) { memoByRun = new Map(); activeRingMemo.set(cache, memoByRun); }
  const hasWorkerLogs = Boolean(config?.root && existsSync(path.join(config.root, 'worker', 'runs')));
  const enriched = new Map();
  const enrichOne = async run => {
    const detail = snapshot.get(run.runId);
    const { hubRuns, incomplete } = await hubRunsForDetail(config, detail);
    if (incomplete) throw new Error('Hub pagination incomplete');
    const nodesTerminal = (detail.nodeRuns || []).every(nr => isTerminal(nr?.status)) && hubRuns.every(hubRunTerminal);
    const memoKey = (!hasWorkerLogs || nodesTerminal) && Number.isInteger(snapshot?.revision)
      ? `${snapshot.revision}|${ruleEntry.stamp || ''}|${hubRunMemoSig(hubRuns)}`
      : null;
    const prev = memoKey && memoByRun ? memoByRun.get(String(run.runId)) : null;
    if (prev && prev.memoKey === memoKey) return prev.ring;
    const full = withHubUsage(detail, hubRuns, models, adapters);
    const ring = buildDagRing(full.run, dedupeDagNodeRuns(await projectDagNodes(config, full.nodeRuns)));
    const slimPreview = slimDagRing(ring);
    const digest = createHash('sha256').update(JSON.stringify(slimPreview)).digest('base64url');
    Object.defineProperty(ring, RING_DIGEST, { value: digest, enumerable: false });
    Object.defineProperty(ring, RING_SLIM, { value: slimPreview, enumerable: false });
    if (memoKey && memoByRun) {
      memoByRun.delete(String(run.runId));
      memoByRun.set(String(run.runId), { memoKey, ring });
      while (memoByRun.size > 64) memoByRun.delete(memoByRun.keys().next().value);
    }
    return ring;
  };
  // 多个活跃 root 并行增强；同 run 的并发刷新由缓存 single-flight 合并。
  await Promise.all(active.map(async run => {
    const key = dagEnrichCacheKey(run);
    try {
      const ring = cache ? await cache.getOrCompute(key, () => enrichOne(run)) : await enrichOne(run);
      enriched.set(String(run.runId), ring);
    } catch { /* 单个 run 增强失败不影响列表：保留未上报摘要 */ }
  }));
  const enrichSig = active.map(run => `${run.runId}:${ringDigestOf(enriched.get(String(run.runId)), slim)}`).join('|');
  if (!enriched.size) return { runs, enrichSig };
  const nextRuns = runs.map(run => {
    const rawRing = enriched.get(String(run?.runId));
    if (!rawRing) return run;
    const ring = slim ? (rawRing[RING_SLIM] || slimDagRing(rawRing)) : rawRing;
    return { ...run, mobileSummary: { ...run.mobileSummary, ring, usageText: ring.summary?.usageText ?? run.mobileSummary.usageText } };
  });
  return { runs: nextRuns, enrichSig };
}

function projectRegistryConfig(config) {
  return { ...config, home: config.root || null, exclude: config.root ? [config.root] : [] };
}

function knownProjects(config, rules = []) {
  return discoverGitProjects({
    roots: config.projectRoots || [],
    rules,
    home: config.root || null,
    exclude: config.root ? [config.root] : [],
  });
}

async function ensureKnownProjects(config, rules = []) {
  if (config.root) {
    await ensureApprovedProjectsRegistry(
      { roots: config.projectRoots || [], home: config.root, exclude: [config.root] },
      { rules, timeoutMs: 1000, bestEffort: true },
    );
  }
  return knownProjects(config, rules);
}

function invalidateProjectDiscovery(config) {
  invalidateProjectsCache();
  if (!config.root) discoverGitProjects({ roots: [...(config.projectRoots || []), `\0refresh-${Date.now()}`], home: null, exclude: [] });
}

function parseMaxSessionsInput(value) {
  const parsed = parseMaxSessionsValue(value);
  if (parsed.error) throw new RequestError(400, parsed.error);
  return parsed.value;
}

// 继续调度（网页与 App 共用）：存档必须存在、项目仍在已发现仓库列表中，再按平台决策新建会话。
// design:resume-platform-dropdown / design:resume-no-fallback：选了平台以选的为准；没选用管理后台平台（设计/普通会话需已开启分档）；
// 失败只报错，不换平台、不回退存档里的旧平台。
async function continueArchivedSession(config, id, platform, tier = undefined) {
  const sessions = config.schedulingSessions;
  const archived = typeof sessions.listArchivedSummaries === 'function' ? await sessions.listArchivedSummaries() : await sessions.listArchived();
  const record = (Array.isArray(archived) ? archived : archived?.sessions || []).find(item => item?.id === id);
  if (!record) throw new RequestError(404, '会话存档不存在');
  const known = findProject(await ensureKnownProjects(config, (await readRuleOptionsAsync(config)).rules || []), record.project);
  if (!known) throw new RequestError(400, '该项目已不在已发现的 Git 仓库列表中，无法继续');
  if (platform !== undefined && platform !== null && typeof platform !== 'string') throw new RequestError(400, '平台必须是字符串');
  const explicitTier = normalizeExplicitTier(tier, record.kind || 'scheduling');
  let tieringEnabled = false;
  try { tieringEnabled = JSON.parse(readFileSync(path.join(config.root, SETTINGS_FILE), 'utf8'))?.enabled === true; } catch { /* 无设置 = 未开启 */ }
  // 管理器带存档时走平台决策；无存档的替身管理器（仅测试）保持原 continueSession。
  if (sessions.archive) {
    const target = explicitTier
      ? { archive: sessions.archive, start: opts => sessions.start({ ...opts, tier: explicitTier }) }
      : sessions;
    return resumeArchivedSession(target, id, { platform, tieringEnabled });
  }
  return explicitTier ? sessions.continueSession(id, { platform, tier: explicitTier }) : sessions.continueSession(id);
}
// App 继续调度：与 mobile-write 写路由同口径校验（同源/隧道例外、控制台请求标记、JSON），设备已在上游鉴权。
// 在网关钩子之前接管，使 App 传入的平台与网页走同一 continueArchivedSession，不再经旧 continueSession 回退存档平台。
const MOBILE_CONTINUE = /^\/api\/mobile\/sessions\/([^/]+)\/continue$/;
async function mobileContinue(config, req, res, url, device) {
  const origin = req.headers.origin;
  const tunneled = typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto'].length > 0;
  if (origin && !tunneled && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['x-console-request'] !== '1') throw new RequestError(403, '缺少控制台请求标记');
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '操作内容必须是 JSON');
  const body = await readJson(req);
  const id = decodeURIComponent(url.pathname.match(MOBILE_CONTINUE)[1]);
  let result;
  try { result = await continueArchivedSession(config, id, body.platform, body.tier); }
  catch (error) {
    // 与移动网关同口径：只透传给人看的会话/存档文案，Hub 等内部错误换成固定文案，不回显内部细节。
    if (error instanceof RequestError || error instanceof ArchiveError || error instanceof SchedulingSessionError || error instanceof PlatformModelsError) throw error;
    throw new RequestError(502, '操作暂时不可用，请稍后重试');
  }
  return jsonResponse(res, 201, { ...result, sourceDeviceId: device?.id });
}
// App 点决策卡（设计稿 ⑨）：与 App 继续调度同口径校验，设备已在上游鉴权；与网页同一 sessions.pickDecision，来源记 app。
const MOBILE_DECISION = /^\/api\/mobile\/sessions\/([^/]+)\/decisions\/([^/]+)$/;
async function mobileDecision(config, req, res, url, device) {
  const origin = req.headers.origin;
  const tunneled = typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto'].length > 0;
  if (origin && !tunneled && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['x-console-request'] !== '1') throw new RequestError(403, '缺少控制台请求标记');
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '操作内容必须是 JSON');
  const sessions = config.schedulingSessions;
  if (!sessions || typeof sessions.pickDecision !== 'function') throw new RequestError(503, '会话通道不可用');
  const body = await readJson(req);
  const [, rawId, rawDecision] = url.pathname.match(MOBILE_DECISION);
  const id = decodeURIComponent(rawId); const decisionId = decodeURIComponent(rawDecision);
  const source = resolveDecisionSource('app', { platform: device?.platform });
  const fields = { sessionId: id, decisionId, source, sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'session.decision', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await sessions.pickDecision(id, decisionId, String(body.option ?? ''), { by: '主人', source, other: body.other === true }); }
  catch (error) { audit('failed'); throw error; }
  audit('ok');
  return jsonResponse(res, 200, { ...result, sourceDeviceId: device?.id });
}
// design:confirm-by-click 设计稿确认卡点选（设计稿 ⑥）：网页与 App 同一入口函数，来源分别记 web / app。
// 确认/需要修改都必须带卡片上看到的设计稿摘要，摘要与当前不符一律拒绝（设计稿在卡片展示后又改过）。
async function designConfirmAction(config, id, body, { source }) {
  const sessions = config.schedulingSessions;
  const service = config.designConfirm;
  if (!service || typeof sessions?.list !== 'function') throw new RequestError(503, '会话通道不可用');
  const session = (await sessions.list()).find(item => item?.id === id);
  if (!session) throw new RequestError(404, '会话不存在（已关闭的会话请先在已归档列表继续）');
  const action = String(body?.action ?? '');
  if (!['confirm', 'revise'].includes(action)) throw new RequestError(400, '操作必须是 confirm 或 revise');
  try {
    if (action === 'confirm') return { ...service.confirm(session, body.digest, { by: '主人', source }), notified: false };
    const result = service.revise(session, body.digest, body.note, { by: '主人', source });
    let notified = true;
    try { await sessions.send(id, result.text); } catch { notified = false; }
    return { revision: result.revision, designConfirm: result.designConfirm, notified };
  } catch (error) {
    if (error instanceof DesignConfirmError) throw new RequestError(error.status, error.message);
    throw error;
  }
}
const MOBILE_DESIGN_CONFIRM = /^\/api\/mobile\/sessions\/([^/]+)\/design-confirm$/;
const MOBILE_DESIGN_CHALLENGE = /^\/api\/mobile\/sessions\/([^/]+)\/design-challenge$/;
const MOBILE_DESIGN_DISPATCH = /^\/api\/mobile\/sessions\/([^/]+)\/dispatch-plan$/;
const MOBILE_SOURCE_AUDITS = '/api/mobile/source-audits';
const MOBILE_SOURCE_AUDIT_DECISION = /^\/api\/mobile\/source-audits\/([^/]+)\/decision$/;

function checkMobilePostHeaders(req) {
  const origin = req.headers.origin;
  const tunneled = typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto'].length > 0;
  if (origin && !tunneled && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['x-console-request'] !== '1') throw new RequestError(403, '缺少控制台请求标记');
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '操作内容必须是 JSON');
}

async function publishSourceAuditCard(config, card, chainOrId) {
  const chainId = typeof chainOrId === 'string'
    ? chainOrId.trim()
    : String(chainOrId?.id || card?.chainId || '').trim();
  if (!chainId) throw new RequestError(400, '缺少源码体检编排标识');
  const chain = (typeof chainOrId === 'object' && chainOrId?.id === chainId ? chainOrId : null)
    || listOptChainsOf(config).find(item => item?.id === chainId);
  if (!chain || chain.mode !== 'source-audit' || chain.status !== 'done' || !chain.auditOutcome?.hasHighValue) {
    throw new RequestError(404, '未找到待发卡的高价值源码体检记录');
  }
  const id = String(chain.cardId || card?.id || `audit-${chainId}`).trim();
  if (config._notifier?.seeded) {
    try { await config._notifier.poll(); } catch { /* 通知即时触发失败由轮询兜底，不阻断发卡 */ }
  }
  return { ok: true, id };
}

async function ensureOptSweepRuleActive(config) {
  try {
    if (!config?.hubUrl || !config?.root) return;
    const rulesFile = config.rulesFile || path.join(config.root, 'rules.json');
    if (existsSync(rulesFile)) {
      const list = JSON.parse(readFileSync(rulesFile, 'utf8'))?.rules || [];
      if (!list.some(rule => rule?.name === OPT_SWEEP_RULE_NAME)) return;
    }
    await resumeHubRule(config, OPT_SWEEP_RULE_NAME);
  } catch (error) { console.error(`[console] 恢复优化编排巡检规则失败（sweeper 下轮补恢复）：${error.message}`); }
}

function getOptChainSweeper(config) {
  if (config.optChainSweeper) return config.optChainSweeper;
  if (!config.root) return null;
  if (!config._optChainSweeper) {
    config._optChainSweeper = createOptChainSweeper({
      root: config.root,
      ...(config.optEnvironment ? { readEnvironment: () => readFastOptEnvironment(config) } : {}),
      postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
      readEvent: event => hubRequest(config, `/v1/events/${event}`, { auth: 'source' }),
      wake: async (id, text) => {
        if (typeof config.schedulingSessions?.send === 'function') await config.schedulingSessions.send(id, text);
      },
      postCard: (card, chain) => publishSourceAuditCard(config, card, chain),
    });
  }
  return config._optChainSweeper;
}

function listOptChainsOf(config) {
  if (config.optChainSweeper && typeof config.optChainSweeper.list === 'function') return config.optChainSweeper.list();
  return Object.values(readOptChainState(config.root).chains);
}

async function readFastOptEnvironment(config) {
  if (typeof config.optEnvironment === 'function') return await config.optEnvironment();
  if (config.optEnvironment && typeof config.optEnvironment === 'object') return config.optEnvironment;
  if (!config.root) return { platforms: [], settings: {}, detours: [], agents: {} };
  const readLocalJson = (file, fallback) => {
    try { return JSON.parse(readFileSync(file, 'utf8')); }
    catch { return fallback; }
  };
  const raw = readLocalJson(config.rulesFile || path.join(config.root, 'rules.json'), {});
  const settings = readLocalJson(path.join(config.root, SETTINGS_FILE), {});
  const policy = readLocalJson(path.join(config.root, 'detour-policy.json'), {});
  if (!settings.roles) settings.roles = policy.defaults || {};
  const agents = raw.agents && typeof raw.agents === 'object' ? raw.agents : {};
  const installed = Object.keys(agents).filter(id => raw.rules?.some(rule => rule.to === optStageAgentId(id) && rule.when?.types?.includes(optStageEventType(id))));
  const selectedAgents = Object.fromEntries(installed.map(id => [id, agents[id]]));
  let platforms = [];
  try {
    platforms = discoverPlatforms({ ...raw, agents: selectedAgents }, {
      catalog: config.platformCatalog || {},
      probe: () => ({}),
      includeAntigravity: false,
    });
  } catch { platforms = []; }
  let detours = [];
  try { detours = readDetours(config); } catch { detours = []; }
  return { platforms, settings, detours, agents };
}

async function annotateDesignChallenges(config, list) {
  if (!Array.isArray(list) || !list.some(item => (item?.kind || 'scheduling') === 'design')) return list;
  const chains = listOptChainsOf(config);
  const env = await readFastOptEnvironment(config);
  return list.map(session => ((session?.kind || 'scheduling') === 'design'
    ? { ...session, designChallenge: evaluateDesignChallengeReadiness(session, { ...env, chains }) }
    : session));
}

function getDesignDispatchStore(config) {
  if (!config._designDispatchStore) {
    config._designDispatchStore = createDesignDispatchStore({
      root: config.root || config.schedulingSessions?.archive?.root || null,
    });
  }
  return config._designDispatchStore;
}

function annotateDesignDispatches(config, list) {
  if (!Array.isArray(list) || !list.some(item => (item?.kind || 'scheduling') === 'design')) return list;
  const store = getDesignDispatchStore(config);
  return list.map(session => ((session?.kind || 'scheduling') === 'design'
    ? { ...session, designDispatch: evaluateDesignDispatchReadiness(session, { store }) }
    : session));
}

async function dispatchDesignPlanAction(config, sessionId, body, { source }) {
  const planId = typeof body?.planId === 'string' && body.planId.trim() ? body.planId.trim() : null;
  return await dispatchDesignPlan({
    sessions: config.schedulingSessions,
    sessionId,
    store: getDesignDispatchStore(config),
    designConfirm: config.designConfirm || null,
    planId,
    source,
  });
}

function listSourceAuditsPayload(config) {
  const chains = listOptChainsOf(config)
    .filter(item => item && (item.mode === 'source-audit' && (item.backgroundAudit || !item.session || item.triggerSource)))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const active = [];
  const pendingCards = [];
  const history = [];
  for (const chain of chains) {
    const view = summarizeOptChainProgress(chain);
    if (chain.status === 'active') active.push(view);
    else if (chain.status === 'done' && chain.approvalState === 'pending' && chain.auditOutcome?.hasHighValue) {
      if (chain.approvalPending && typeof config.dagService?.creationOf === 'function') {
        const creation = config.dagService.creationOf(chain.project);
        if (creation && (!view.planId || creation.planId === view.planId)) {
          if (creation.stage === 'failed' && creation.error) {
            const reason = redactOptText(`创建失败：${creation.error}`, 400);
            view.approvalPending = false;
            view.approvalError = redactOptText(creation.error, 400);
            view.approvalReason = reason;
            if (view.card && view.rawCardText) view.card = { ...view.card, text: redactOptText(`${view.rawCardText}\n\n【建 DAG 状态】${reason}`, 2900) };
          } else if (creation.stage === 'created' && creation.runId) {
            const reason = redactOptText(`后台 DAG 已创建完成（${creation.runId}），再次点「批准」即可确认收口（不会重复创建）。`, 400);
            view.approvalReason = reason;
            if (view.card && view.rawCardText) view.card = { ...view.card, text: redactOptText(`${view.rawCardText}\n\n【建 DAG 状态】${reason}`, 2900) };
          } else if (!creation.finishedAt && creation.text) {
            const reason = redactOptText(creation.text, 400);
            view.approvalReason = reason;
            if (view.card && view.rawCardText) view.card = { ...view.card, text: redactOptText(`${view.rawCardText}\n\n【建 DAG 状态】${reason}`, 2900) };
          }
        }
      }
      pendingCards.push(view);
    } else history.push(view);
  }
  return { active, pendingCards, history };
}

async function triggerDesignChallengeAction(config, sessionId, { source, expectedDigest = null }) {
  const sessions = config.schedulingSessions;
  if (!sessions || typeof sessions.list !== 'function') throw new RequestError(503, '会话通道不可用');
  const rawSession = (await sessions.list()).find(item => item?.id === sessionId);
  if (!rawSession) throw new RequestError(404, '会话不存在（已关闭的会话请先在已归档列表继续）');
  const session = config.designConfirm ? config.designConfirm.annotate([rawSession])[0] : rawSession;
  if ((session.kind || 'scheduling') !== 'design') throw new RequestError(400, '只有设计会话支持启动设计挑战');
  const env = await readFastOptEnvironment(config);
  const chains = listOptChainsOf(config);
  const readiness = evaluateDesignChallengeReadiness(session, { ...env, chains });
  if (!readiness.ready) throw new RequestError(409, readiness.reason || '当前暂不适合启动设计挑战');
  if (expectedDigest && expectedDigest !== readiness.digest) {
    throw new RequestError(409, '设计方案在发起挑战前已变更（digest 不一致），请刷新后重试');
  }
  const material = extractDesignChallengeMaterial(session, env);
  if ((!material.hasPlan && !material.hasWish) || !material.content.trim() || !material.digest) {
    throw new RequestError(409, '无法提取当前设计会话的有效需求愿景或成型方案正文，拒绝发起空哈希盲审');
  }
  if (material.digest !== readiness.digest) {
    throw new RequestError(409, '设计方案或愿景摘要与当前会话版本不一致，请刷新后重试');
  }
  const sweeper = getOptChainSweeper(config);
  if (!sweeper) throw new RequestError(503, '设计挑战通道不可用（未配置运行目录）');
  const project = session.project || session.cwd;
  if (!project || !path.isAbsolute(project)) throw new RequestError(400, '设计会话缺少有效项目工作区');
  const phase = readiness.phase || material.phase || 'plan';
  let chain;
  try {
    chain = await sweeper.register({
      session: session.id,
      project,
      mode: 'design-challenge',
      challengePhase: phase,
      planDigest: readiness.digest,
      wishDigest: material.wishDigest || null,
      triggerSource: `design-button-${source}`,
      artifacts: Array.isArray(session.artifacts) ? session.artifacts : null,
      sessionMessages: Array.isArray(session.messages) ? session.messages : null,
      challengeMaterial: { phase, digest: material.digest, content: material.content, truncated: material.truncated },
      request: {
        mode: 'design-challenge',
        goal: redactOptText(
          phase === 'early-wish'
            ? `对设计会话「${session.title || session.id.slice(0, 8)}」的早期痛点愿景（early-wish）做 100 倍破框挑战：第 1 棒大胆许愿升维、第 2 棒回读原始源码与台账去伪存真，按双轨回传工程漏项与大胆升维提案`
            : `对设计会话「${session.title || session.id.slice(0, 8)}」的当前方案做 100 倍只读设计挑战：核查需求边界、交互漏项、与现网源码/台账约束冲突、拆解粒度与大胆升维空间`,
          2000,
        ),
        digest: readiness.digest,
        guardrails: ['全程只读核验', '绝不写业务代码', '绝不自动放行计划'],
      },
    });
  } catch (error) {
    if (error instanceof RequestError) throw error;
    if (/盲审|digest|不一致|方案正文/.test(error?.message || '')) throw new RequestError(409, error.message);
    throw error;
  }
  if (chain.status === 'active') await ensureOptSweepRuleActive(config);
  if (chain.status === 'failed') {
    throw new RequestError(chain.roster?.mode === 'unavailable' ? 409 : 502, chain.error || '启动设计挑战失败');
  }
  const updatedChains = listOptChainsOf(config);
  return {
    chain: summarizeOptChainProgress(chain),
    designChallenge: evaluateDesignChallengeReadiness(session, { ...env, chains: updatedChains }),
  };
}

async function startSourceAuditAction(config, body, { source }) {
  const projectRaw = String(body?.project || '').trim();
  const rules = (await readRuleOptionsAsync(config)).rules || [];
  const hasExplicitRegistry = Boolean(config.root && existsSync(path.join(config.root, 'approved-projects.json')));
  const known = findProject(
    hasExplicitRegistry
      ? knownProjects(config, rules)
      : discoverGitProjects({ roots: config.projectRoots || [], rules, home: null, exclude: [] }),
    projectRaw,
  );
  if (!projectRaw || !known) throw new RequestError(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
  const sweeper = getOptChainSweeper(config);
  if (!sweeper) throw new RequestError(503, '源码优化体检通道不可用（未配置运行目录）');
  const directions = normalizeAuditDirections(body?.directions);
  const note = redactOptText(String(body?.note || '').trim(), 1000);
  const dirLabels = directions.map(d => SOURCE_AUDIT_DIRECTIONS[d] || d).join('、');
  const goal = note
    ? `项目级后台源码优化体检（${dirLabels}）：${note}`
    : `项目级后台源码优化体检：围绕「${dirLabels}」对项目全量源码执行只读扫描与异构证伪`;
  const chain = await sweeper.register({
    session: body?.sessionId ? String(body.sessionId) : null,
    project: known.path,
    mode: 'source-audit',
    backgroundAudit: true,
    deferStart: true,
    directions,
    triggerSource: body?.triggerSource ? String(body.triggerSource) : source,
    request: {
      mode: 'source-audit',
      goal: redactOptText(goal, 2000),
      directions,
      guardrails: ['全程只读体检', '未经主人点击确认卡绝不擅自建 DAG 或改动代码'],
    },
  });
  if (chain.status === 'active') await ensureOptSweepRuleActive(config);
  if (chain.status === 'failed') {
    throw new RequestError(chain.roster?.mode === 'unavailable' ? 409 : 502, chain.error || '启动后台源码优化体检失败');
  }
  return { audit: summarizeOptChainProgress(chain) };
}

function resolveProjectDesignBaseline(projectRoot, explicit = null) {
  if (!projectRoot || !path.isAbsolute(projectRoot)) return null;
  const candidates = [];
  if (explicit && typeof explicit === 'object' && explicit.manifestPath && explicit.approvalPath) {
    candidates.push({ manifestPath: String(explicit.manifestPath), approvalPath: String(explicit.approvalPath) });
  }
  const plansDir = path.join(projectRoot, 'docs', 'dag-plans');
  if (existsSync(plansDir)) {
    try {
      for (const name of readdirSync(plansDir).filter(f => f.endsWith('.json')).sort().reverse()) {
        try {
          const data = JSON.parse(readFileSync(path.join(plansDir, name), 'utf8'));
          if (data?.source === 'source-audit') continue;
          if (data?.design?.manifestPath && data?.design?.approvalPath) {
            candidates.push({ manifestPath: String(data.design.manifestPath), approvalPath: String(data.design.approvalPath) });
          }
        } catch { /* ignore unreadable plan */ }
      }
    } catch { /* ignore */ }
  }
  const designsDir = path.join(projectRoot, 'docs', 'design');
  if (existsSync(designsDir)) {
    try {
      for (const entry of readdirSync(designsDir, { withFileTypes: true }).filter(d => d.isDirectory()).sort((a, b) => (b.name > a.name ? 1 : -1))) {
        const manifestRel = `docs/design/${entry.name}/design-manifest.json`;
        const approvalRel = `docs/design/${entry.name}/design-approval.json`;
        if (existsSync(path.join(projectRoot, manifestRel)) && existsSync(path.join(projectRoot, approvalRel))) {
          candidates.push({ manifestPath: manifestRel, approvalPath: approvalRel });
        }
      }
    } catch { /* ignore */ }
  }
  let hasHead = false;
  try {
    execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: projectRoot, stdio: 'ignore' });
    hasHead = true;
  } catch { hasHead = false; }

  const seen = new Set();
  for (const candidate of candidates) {
    const key = `${candidate.manifestPath}\0${candidate.approvalPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const baseline = loadDesignBaseline({ projectRoot, manifestPath: candidate.manifestPath, approvalPath: candidate.approvalPath });
      const manifest = baseline?.manifest;
      if (!manifest?.fallbackVerifierPath || manifest.fallbackVerifierPath === manifest.verifierPath) continue;
      const surfaceIds = Array.isArray(manifest.surfaces) ? manifest.surfaces.map(s => s?.id).filter(Boolean) : [];
      if (!surfaceIds.length) continue;
      if (hasHead) {
        const committed = (baseline.readOnlyPaths || []).every(rel => {
          try { execFileSync('git', ['cat-file', '-e', `HEAD:${rel}`], { cwd: projectRoot, stdio: 'ignore' }); return true; }
          catch { return false; }
        });
        if (!committed) continue;
      }
      return { manifestPath: baseline.manifestPath, approvalPath: baseline.approvalPath, surfaceIds };
    } catch { /* try next candidate */ }
  }
  return null;
}

function sanitizeDesignHandoffText(value, limit = 200) {
  return redactOptText(String(value ?? ''), limit * 2)
    .replace(/(?:\/Users\/|\/home\/)[^\s"'`,;）)】]+/g, '[已脱敏路径]')
    .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\s"'`,;）)】]+/gi, '[已脱敏路径]')
    .replace(/~\/[^\s"'`,;）)】]+/g, '[已脱敏路径]')
    .trim()
    .slice(0, limit);
}

function sanitizeDesignHandoffFile(file) {
  const clean = String(file ?? '').replaceAll('\\', '/').replace(/^\.\//, '').trim();
  if (!clean || clean.startsWith('/') || clean.startsWith('~') || /^[A-Za-z]:\//.test(clean) || clean.split('/').includes('..')) return null;
  if (/(?:^|\/)(?:Users|home)\//i.test(clean)) return null;
  return redactOptText(clean, 240);
}

function buildSourceAuditDesignHandoff(chain, uiNodes) {
  const auditChainId = sanitizeDesignHandoffText(chain?.id || '', 120);
  const items = [];
  const fileSet = new Set();
  for (const node of uiNodes) {
    const rawFiles = Array.isArray(node?.contract?.files) ? node.contract.files : (Array.isArray(node?.files) ? node.files : []);
    const files = [];
    for (const f of rawFiles) {
      const safe = sanitizeDesignHandoffFile(f);
      if (safe && !files.includes(safe)) {
        files.push(safe);
        fileSet.add(safe);
      }
    }
    const title = sanitizeDesignHandoffText(node?.title || node?.id || '界面优化项', 160);
    if (title || files.length) items.push({ title: title || '界面优化项', files });
  }
  const files = [...fileSet];
  const titles = items.map(item => item.title);
  const lines = items.map(item => `- ${item.title}${item.files.length ? `（${item.files.join('、')}）` : ''}`);
  const prompt = [
    `请为源码优化体检 ${auditChainId || '本次体检'} 中涉及界面的优化项出设计基线并请我确认：`,
    ...(lines.length ? lines : [`- 界面优化项（${files.join('、') || '界面文件'}）`]),
    '确认后回到体检卡片再次批准，不用重做体检。',
  ].join('\n');
  return {
    project: String(chain?.project || ''),
    projectLabel: sanitizeDesignHandoffText(path.basename(String(chain?.project || '')) || '', 120),
    auditChainId,
    items,
    titles,
    files,
    prompt,
  };
}

function isChainOwnedPlanFile(planFile, chainId) {
  if (!existsSync(planFile)) return false;
  try {
    const parsed = JSON.parse(readFileSync(planFile, 'utf8'));
    return parsed?.source === 'source-audit' && (!chainId || parsed?.auditChainId === chainId);
  } catch {
    return false;
  }
}

async function decideSourceAuditAction(config, chainId, body, { source }) {
  const action = String(body?.action || '').trim();
  if (!['approve', 'dismiss'].includes(action)) throw new RequestError(400, '操作必须是 approve 或 dismiss');
  const sweeper = getOptChainSweeper(config);
  if (!sweeper || typeof sweeper.approveSourceAudit !== 'function') throw new RequestError(503, '源码优化体检通道不可用');
  const hasSelectedKey = Boolean(body && typeof body === 'object' && Object.prototype.hasOwnProperty.call(body, 'selectedFindingIds'));
  const rawSelectedIds = hasSelectedKey ? body.selectedFindingIds : undefined;
  const existingChain = listOptChainsOf(config).find(item => item?.id === String(chainId || ''));
  let subset = null;
  if (action === 'approve' && existingChain?.status === 'done' && existingChain?.auditOutcome?.hasHighValue) {
    try {
      subset = resolveSourceAuditFindingSubset(existingChain, rawSelectedIds, { requireExplicitForV2: true });
    } catch (subsetError) {
      throw new RequestError(subsetError?.status || 400, subsetError.message);
    }
  }
  const subsetOutcome = subset && existingChain?.auditOutcome
    ? { ...existingChain.auditOutcome, findings: subset.selectedFindings }
    : existingChain?.auditOutcome;
  const preliminaryPlan = action === 'approve' && typeof config.sourceAuditCreateDag !== 'function' && subsetOutcome
    ? buildSourceAuditDagPlan(existingChain, subsetOutcome)
    : null;
  const hasUiNodes = Boolean(preliminaryPlan?.nodes?.some(n => !n?.integration_review && n?.id !== 'integration-review' && isSourceAuditUiNode(n)));
  const resolvedDesign = hasUiNodes && existingChain
    ? resolveProjectDesignBaseline(existingChain.project, body?.design || existingChain?.design)
    : null;
  const overridePlan = preliminaryPlan
    ? (resolvedDesign ? buildSourceAuditDagPlan(existingChain, subsetOutcome, { designBaseline: resolvedDesign }) : preliminaryPlan)
    : undefined;

  const createDag = async (chain, plan) => {
    if (typeof config.sourceAuditCreateDag === 'function') return await config.sourceAuditCreateDag(chain, plan);
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    // 幂等键核对：若前一次 202 后台创建已完成并生成同项目同 plan_id 的根 run，直接复用，不重复建 DAG。
    const createdJob = typeof config.dagService.creationOf === 'function' ? config.dagService.creationOf(chain.project) : null;
    if (createdJob && createdJob.planId === plan.plan_id && createdJob.stage === 'created' && createdJob.runId) {
      return { status: 200, runId: createdJob.runId, planId: plan.plan_id, reused: true };
    }
    const existingRuns = typeof config.dagService.list === 'function' ? config.dagService.list() : [];
    const matchedRun = existingRuns.find(r => r && r.project === chain.project && r.planId === plan.plan_id);
    if (matchedRun?.runId) {
      return { status: 200, runId: matchedRun.runId, planId: plan.plan_id, reused: true };
    }

    const uiNodes = (Array.isArray(plan?.nodes) ? plan.nodes : []).filter(n => !n?.integration_review && n?.id !== 'integration-review' && isSourceAuditUiNode(n));
    if (uiNodes.length > 0 && !plan?.design) {
      const designHandoff = buildSourceAuditDesignHandoff(chain, uiNodes);
      const uiFiles = designHandoff.files;
      throw new DagServiceError(
        `本次源码优化涉及前端界面（UI）文件（${uiFiles.join('、')}），但目标项目缺少已提交并批准的设计基线（design-manifest.json 与 design-approval.json），已按 UI 设计门禁拒绝自动建 DAG；请先在设计会话确认设计基线后再批准，或选择暂不改动。`,
        400,
        { code: 'DESIGN_BASELINE_MISSING', details: { designHandoff } },
      );
    }

    const planDir = path.join(chain.project, 'docs', 'dag-plans');
    const planFile = path.join(planDir, `${plan.plan_id}.json`);
    if (existsSync(planFile) && !isChainOwnedPlanFile(planFile, chain.id)) {
      throw new RequestError(409, `目标项目已存在非本轮体检的同名计划文件 ${plan.plan_id}.json，拒绝覆盖`);
    }
    mkdirSync(planDir, { recursive: true });
    writeFileSync(planFile, `${JSON.stringify(plan, null, 2)}\n`);
    try {
      const preview = await config.dagService.preview(chain.project, plan.plan_id);
      const created = await createDagBounded(config, {
        project: chain.project,
        planId: plan.plan_id,
        planDigest: preview.planDigest,
        remoteUrl: preview.remoteUrl,
        confirm: true,
        confirmedActionIds: preview.allowedActions,
        selectedOptionalActions: [],
      }, chain.project);
      if (created.status === 202) {
        wakeDagControllers(config, { reason: 'create', rootRunId: created.body?.runId || null });
        return { status: 202, pending: true, ...created.body };
      }
      if (created.status >= 400) throw new RequestError(created.status, created.body?.error || '自动创建 DAG 失败');
      wakeDagControllers(config, { reason: 'create', rootRunId: created.body?.runId || null });
      return { status: created.status || 201, ...created.body };
    } catch (error) {
      const inflight = typeof config.dagService.creationOf === 'function' ? config.dagService.creationOf(chain.project) : null;
      const stillCreating = Boolean(inflight && inflight.planId === plan.plan_id && !inflight.finishedAt);
      if (!stillCreating && isChainOwnedPlanFile(planFile, chain.id)) {
        try { unlinkSync(planFile); } catch { /* ignore cleanup failure */ }
      }
      throw error;
    }
  };
  let updated;
  try {
    updated = await sweeper.approveSourceAudit(chainId, {
      approve: action === 'approve',
      ...(subset ? { selectedFindingIds: subset.approvedFindingIds } : (hasSelectedKey ? { selectedFindingIds: rawSelectedIds } : {})),
      by: '主人',
      source,
      createDag,
      ...(overridePlan ? { plan: overridePlan } : {}),
    });
  } catch (error) {
    if (error instanceof RequestError || error instanceof DagServiceError) throw error;
    throw new RequestError(error?.status || 400, error.message);
  }
  if (action === 'dismiss' && updated?.project && updated?.candidatePlan?.plan_id) {
    const planId = updated.candidatePlan.plan_id;
    const planFile = path.join(updated.project, 'docs', 'dag-plans', `${planId}.json`);
    const inflight = typeof config.dagService?.creationOf === 'function' ? config.dagService.creationOf(updated.project) : null;
    const stillCreating = Boolean(inflight && inflight.planId === planId && !inflight.finishedAt);
    const hasRun = typeof config.dagService?.list === 'function'
      && config.dagService.list().some(r => r && r.project === updated.project && r.planId === planId);
    if (!stillCreating && !hasRun && isChainOwnedPlanFile(planFile, updated.id)) {
      try { unlinkSync(planFile); } catch { /* ignore cleanup failure */ }
    }
  }
  const isPending202 = action === 'approve' && updated.approvalState === 'pending' && Boolean(updated.approvalPending);
  return {
    httpStatus: isPending202 ? 202 : 200,
    ...(isPending202 ? { creating: true, pending: true, message: updated.approvalReason } : {}),
    audit: summarizeOptChainProgress(updated),
    dagRun: updated.dagRunId ? { runId: updated.dagRunId, planId: updated.candidatePlan?.plan_id || null } : null,
  };
}

async function mobileDesignChallenge(config, req, res, url, device) {
  checkMobilePostHeaders(req);
  const body = await readJson(req);
  const id = decodeURIComponent(url.pathname.match(MOBILE_DESIGN_CHALLENGE)[1]);
  const expectedDigest = typeof body?.digest === 'string' && body.digest.trim()
    ? body.digest.trim()
    : (typeof body?.wishDigest === 'string' && body.wishDigest.trim() ? body.wishDigest.trim() : null);
  const fields = { sessionId: id, sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'session.design.challenge', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await triggerDesignChallengeAction(config, id, { source: 'app', expectedDigest }); }
  catch (error) { audit('failed'); throw error; }
  audit('ok');
  return jsonResponse(res, 201, { ...result, sourceDeviceId: device?.id });
}

async function mobileDesignDispatch(config, req, res, url, device) {
  checkMobilePostHeaders(req);
  const body = await readJson(req);
  const id = decodeURIComponent(url.pathname.match(MOBILE_DESIGN_DISPATCH)[1]);
  const fields = { sessionId: id, sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'session.design.dispatch', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await dispatchDesignPlanAction(config, id, body, { source: 'app' }); }
  catch (error) { audit('failed'); throw error; }
  audit('ok');
  return jsonResponse(res, 200, { ...result, sourceDeviceId: device?.id });
}

async function mobileStartSourceAudit(config, req, res, device) {
  checkMobilePostHeaders(req);
  const body = await readJson(req);
  const fields = { project: String(body?.project || ''), sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'source.audit.start', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await startSourceAuditAction(config, body, { source: 'overview-app' }); }
  catch (error) { audit('failed'); throw error; }
  audit('ok');
  return jsonResponse(res, 201, { ...result, sourceDeviceId: device?.id });
}

async function mobileDecideSourceAudit(config, req, res, url, device) {
  checkMobilePostHeaders(req);
  const body = await readJson(req);
  const id = decodeURIComponent(url.pathname.match(MOBILE_SOURCE_AUDIT_DECISION)[1]);
  const fields = { chainId: id, action: String(body?.action || ''), sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'source.audit.decision', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await decideSourceAuditAction(config, id, body, { source: 'app' }); }
  catch (error) { audit('failed'); throw error; }
  const { httpStatus = 200, ...payload } = result;
  audit(httpStatus === 202 ? 'pending' : 'ok');
  return jsonResponse(res, httpStatus, { ...payload, sourceDeviceId: device?.id });
}

async function mobileDesignConfirm(config, req, res, url, device) {
  const origin = req.headers.origin;
  const tunneled = typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto'].length > 0;
  if (origin && !tunneled && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) throw new RequestError(403, '拒绝跨站操作');
  if (req.headers['x-console-request'] !== '1') throw new RequestError(403, '缺少控制台请求标记');
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '操作内容必须是 JSON');
  const body = await readJson(req);
  const id = decodeURIComponent(url.pathname.match(MOBILE_DESIGN_CONFIRM)[1]);
  const fields = { sessionId: id, op: String(body?.action ?? ''), sourceDeviceId: device?.id };
  const audit = result => { try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], 'session.design.confirm', fields, result); } catch { /* 审计失败不影响结果 */ } };
  let result;
  try { result = await designConfirmAction(config, id, body, { source: 'app' }); }
  catch (error) { audit('failed'); throw error; }
  audit('ok');
  return jsonResponse(res, 200, { ...result, sourceDeviceId: device?.id });
}
// 安全重启：端口取本次请求实际进入的监听端口；本机会话直接读内存管理器，不绕 HTTP 自查。
const serviceRestart = consoleRestartManager;
const publicRestart = publicRestartRecord;
const CONTROL_PLANE_RULES = new Set(['调度会话执行', '调度动作执行']);
// shortcut: 进程内缓存 500 张卡的源项目解析结果, 单实例卡片并发远超 500 时扩为按 root 分桶 LRU
const resolvedCardProjectCache = new Map();
function cacheResolvedCardProject(key, project) {
  if (!key || !project) return;
  if (resolvedCardProjectCache.size >= 500) {
    const oldest = resolvedCardProjectCache.keys().next().value;
    if (oldest !== undefined) resolvedCardProjectCache.delete(oldest);
  }
  resolvedCardProjectCache.set(key, project);
}
function isControlPlaneRuleEntry(rule) {
  if (!rule || typeof rule !== 'object') return false;
  if (CONTROL_PLANE_RULES.has(String(rule.name || '').trim())) return true;
  return Array.isArray(rule.when?.types) && rule.when.types.some(t => t === 'scheduling.message' || t === 'sched.command');
}

async function readLocalOpenHubCards(cfg) {
  if (!cfg) return [];
  if (cfg.hubCardReaders) {
    try {
      const list = await cfg.hubCardReaders.readCards();
      if (Array.isArray(list) && list.length) {
        return list.map(card => {
          if (typeof card?.options !== 'string') return card;
          try { const parsed = JSON.parse(card.options); return { ...card, options: Array.isArray(parsed) ? parsed : [] }; }
          catch { return { ...card, options: [] }; }
        });
      }
    } catch { /* 本地库不可读时降级内存快照 */ }
  }
  const pre = cfg.hubSnapshotPrecomputed?.()?.value?.cards;
  if (Array.isArray(pre) && pre.length) return pre.filter(c => c && (!c.state || c.state === 'open'));
  return Array.isArray(cfg._latestOpenHubCards) ? cfg._latestOpenHubCards : [];
}

async function enrichStateCards(config, cards = []) {
  if (!Array.isArray(cards)) return cards;
  const consoleDir = path.resolve(MODULE_DIR, '..');
  let rules = [];
  try { rules = (await cachedRuleOptions(config)).options.rules || []; } catch { rules = []; }
  const sessionProjects = new Map();
  const addSessions = list => {
    for (const item of Array.isArray(list) ? list : []) {
      const proj = typeof item?.project === 'string' ? item.project.trim() : '';
      if (!proj) continue;
      if (item.id) sessionProjects.set(`scheduling:${item.id}`, proj);
      if (item.hubSubject) sessionProjects.set(String(item.hubSubject).trim(), proj);
    }
  };
  let liveSessions = [];
  try {
    const listed = await config.schedulingSessions?.list?.();
    if (Array.isArray(listed)) liveSessions = listed;
  } catch { /* 会话列表异常不阻塞状态页 */ }
  addSessions(liveSessions);
  config._latestOpenHubCards = cards.filter(item => item && typeof item === 'object' && (!item.state || item.state === 'open'));

  let implementationCards = [];
  const localHiddenIds = new Set();
  if (config.cardRouting && typeof config.cardRouting.reconcileOpenCards === 'function') {
    const reconciled = config.cardRouting.reconcileOpenCards(cards, {
      sessions: liveSessions,
      sessionDecisions: config.sessionDecisions || null,
      rawSessions: config.schedulingSessions || null,
    });
    implementationCards = Array.isArray(reconciled?.implementationCards) ? reconciled.implementationCards : [];
  } else {
    const seenDedup = new Set();
    for (const rawCard of cards) {
      if (!rawCard || typeof rawCard !== 'object' || (rawCard.state && rawCard.state !== 'open')) continue;
      const scopeInfo = classifyCardSessionScope(rawCard, { sessions: liveSessions });
      if (scopeInfo.scope === 'session' && scopeInfo.liveSession) {
        if (config.sessionDecisions?.hostHubCard) {
          const hosted = config.sessionDecisions.hostHubCard(config.schedulingSessions || null, scopeInfo.liveSession, rawCard);
          if (hosted?.hosted) { localHiddenIds.add(String(rawCard.id)); continue; }
        } else {
          localHiddenIds.add(String(rawCard.id));
          continue;
        }
      }
      const dKey = buildDecisionCardDedupKey(rawCard);
      if (dKey) {
        if (seenDedup.has(dKey)) { localHiddenIds.add(String(rawCard.id)); continue; }
        seenDedup.add(dKey);
      }
    }
    if (config.sessionDecisions?.reconcileImplementationTodos) {
      implementationCards = config.sessionDecisions.reconcileImplementationTodos(
        liveSessions,
        cards.filter(c => c && !localHiddenIds.has(String(c.id))),
      );
    }
  }

  if (!cards.length && !implementationCards.length) return cards;
  let archivedLoaded = false;
  const loadArchivedIfNeeded = async () => {
    if (archivedLoaded) return;
    archivedLoaded = true;
    try {
      const archived = typeof config.schedulingSessions?.listArchivedSummaries === 'function'
        ? await config.schedulingSessions.listArchivedSummaries()
        : await config.schedulingSessions?.listArchived?.();
      addSessions(Array.isArray(archived) ? archived : archived?.sessions);
    } catch { /* 归档列表异常不阻塞状态页 */ }
  };

  const isConsoleOrRuntime = candidate => Boolean(candidate && path.isAbsolute(candidate) && detectConsoleOrRuntimeDir(candidate, {
    runtimeRoot: config.root || null,
    consoleDir,
    rules,
    projectRoots: config.projectRoots || null,
  }));

  const out = [];
  for (const rawCard of cards) {
    if (!rawCard || typeof rawCard !== 'object') { out.push(rawCard); continue; }
    if (!rawCard.state || rawCard.state === 'open') {
      if (localHiddenIds.has(String(rawCard.id))) continue;
      if (shouldHideCardFromHumanTodo(rawCard, config.cardRouting)) continue;
    }
    const card = (!rawCard.state || rawCard.state === 'open')
      ? (typeof config.cardRouting?.decorateHumanCard === 'function'
        ? config.cardRouting.decorateHumanCard(rawCard)
        : (rawCard.fallbackPresented ? decorateFallbackHumanCard(rawCard) : rawCard))
      : rawCard;
    const lane = typeof card.lane === 'string' ? card.lane.trim() : '';
    let fromSession = lane ? sessionProjects.get(lane) : '';
    if (lane && !fromSession) {
      await loadArchivedIfNeeded();
      fromSession = sessionProjects.get(lane) || '';
    }
    if (fromSession && !isConsoleOrRuntime(fromSession)) {
      out.push(card.project === fromSession ? card : { ...card, project: fromSession });
      continue;
    }
    const existingProject = typeof card.project === 'string' ? card.project.trim() : '';
    if (existingProject && existingProject !== '未识别' && !isConsoleOrRuntime(existingProject)) {
      out.push(card);
      continue;
    }
    const cacheKey = card.id !== undefined && card.id !== null
      ? `${config.root || ''}:${card.id}:${card.run_id ?? ''}:${lane}:${card.rule || ''}`
      : '';
    const cached = cacheKey ? resolvedCardProjectCache.get(cacheKey) : '';
    if (cached && !isConsoleOrRuntime(cached)) {
      out.push(card.project === cached ? card : { ...card, project: cached });
      continue;
    }
    const resolved = resolveDelegateProject(config.root || null, card, {
      projectRoots: config.projectRoots,
      rulesFile: config.rulesFile,
      rules,
      consoleDir,
    });
    if (resolved?.project) {
      cacheResolvedCardProject(cacheKey, resolved.project);
      out.push(card.project === resolved.project ? card : { ...card, project: resolved.project });
      continue;
    }
    if (resolved?.controlPlaneMaintenance) {
      const label = resolved.projectLabel || CONTROL_PLANE_PROJECT_LABEL;
      const next = { ...card, project: label, projectLabel: label, controlPlaneMaintenance: true };
      delete next.cwd;
      out.push(next);
      continue;
    }
    if (!lane && config.root && Number.isSafeInteger(Number(card.id)) && Number(card.id) > 0) {
      const projLane = String(readCardProjectionFromHubDb(config.root, Number(card.id))?.lane || '').trim();
      if (projLane) {
        let projSessionProject = sessionProjects.get(projLane) || '';
        if (!projSessionProject) {
          await loadArchivedIfNeeded();
          projSessionProject = sessionProjects.get(projLane) || '';
        }
        if (projSessionProject && !isConsoleOrRuntime(projSessionProject)) {
          cacheResolvedCardProject(cacheKey, projSessionProject);
          out.push(card.project === projSessionProject ? card : { ...card, project: projSessionProject });
          continue;
        }
      }
    }
    const direct = String(card.project || card.cwd || '').trim();
    if (direct && isConsoleOrRuntime(direct)) {
      const ruleObj = card.rule ? rules.find(item => item?.name === card.rule) : null;
      const isCtrl = Boolean(card.rule && (CONTROL_PLANE_RULES.has(String(card.rule).trim()) || isControlPlaneRuleEntry(ruleObj)));
      const next = isCtrl
        ? { ...card, project: CONTROL_PLANE_PROJECT_LABEL, projectLabel: CONTROL_PLANE_PROJECT_LABEL, controlPlaneMaintenance: true }
        : { ...card, project: '未识别' };
      delete next.cwd;
      out.push(next);
      continue;
    }
    if (!direct && card.rule) {
      const ruleObj = rules.find(item => item?.name === card.rule);
      if (CONTROL_PLANE_RULES.has(String(card.rule).trim()) || isControlPlaneRuleEntry(ruleObj)) {
        out.push({ ...card, project: CONTROL_PLANE_PROJECT_LABEL, projectLabel: CONTROL_PLANE_PROJECT_LABEL, controlPlaneMaintenance: true });
        continue;
      }
      if (ruleObj?.cwd && isConsoleOrRuntime(ruleObj.cwd)) {
        out.push({ ...card, project: '未识别' });
        continue;
      }
    }
    out.push(card);
  }
  if (implementationCards.length) {
    const existingIds = new Set(out.map(item => String(item?.id)));
    for (const implCard of implementationCards) {
      if (implCard && !existingIds.has(String(implCard.id))) {
        existingIds.add(String(implCard.id));
        out.push(implCard);
      }
    }
  }
  return out;
}

function resolveServerHuaweiHarmony(config) {
  if (config.huaweiHarmony !== undefined) return resolveHuaweiHarmony(config.huaweiHarmony);
  if (!config.root) return null;
  for (const name of ['config.json', 'huawei-harmony-push.json', 'huawei-push.json']) {
    try {
      const raw = JSON.parse(readFileSync(path.join(config.root, name), 'utf8'));
      const candidate = name === 'huawei-harmony-push.json' ? raw : raw?.huaweiHarmony;
      const resolved = resolveHuaweiHarmony(candidate);
      if (resolved) return resolved;
    } catch { /* 未配置或文件不存在按停用处理 */ }
  }
  return null;
}

function harmonyPushStatusFields(config) {
  const status = config._pushDispatcher?.status?.();
  return {
    harmonyPushConfigured: Boolean(status?.harmonyPushConfigured),
    harmonySelfClassification: status?.harmonySelfClassification || 'unconfigured',
  };
}

async function collectCrossSessionArtifacts(config, { includeFiles = false } = {}) {
  const sessionsApi = config.schedulingSessions;
  if (!sessionsApi || typeof sessionsApi.list !== 'function') return [];
  const rawLive = await sessionsApi.list();
  const liveList = Array.isArray(rawLive) ? rawLive : [];
  let archivedList = [];
  if (typeof sessionsApi.listArchived === 'function') {
    try {
      const rawArchived = await sessionsApi.listArchived();
      archivedList = Array.isArray(rawArchived) ? rawArchived : (Array.isArray(rawArchived?.sessions) ? rawArchived.sessions : []);
    } catch { archivedList = []; }
  }
  const seen = new Set();
  const prepared = [];
  const taskLabel = item => String(item?.task ?? item?.title ?? String(item?.prompt || '').split('\n')[0].trim().slice(0, 40));
  const resolveDir = item => {
    for (const candidate of [item?.cwd, item?.project]) {
      if (typeof candidate === 'string' && candidate && path.isAbsolute(candidate)) {
        try { if (statSync(candidate).isDirectory()) return candidate; } catch { /* ignore */ }
      }
    }
    return null;
  };
  for (const item of liveList) {
    const id = String(item?.id ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cwd = resolveDir(item);
    if (!cwd) continue;
    let tracked = Array.isArray(item.artifacts) ? item.artifacts : undefined;
    if (tracked === undefined && typeof sessionsApi.listSessionArtifacts === 'function') {
      try {
        const perSession = await sessionsApi.listSessionArtifacts(id);
        if (Array.isArray(perSession)) tracked = perSession;
      } catch { tracked = undefined; }
    }
    prepared.push({
      id,
      cwd,
      task: taskLabel(item),
      startedAt: item.startedAt || item.createdAt || null,
      createdAt: item.createdAt || null,
      ...(tracked !== undefined ? { artifacts: tracked } : {}),
      ...(Array.isArray(item.explicitArtifacts) ? { explicitArtifacts: item.explicitArtifacts } : {}),
    });
  }
  for (const item of archivedList) {
    const id = String(item?.id ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const cwd = resolveDir(item);
    if (!cwd) continue;
    prepared.push({
      id,
      cwd,
      task: taskLabel(item),
      startedAt: item.createdAt || null,
      createdAt: item.createdAt || null,
      artifacts: Array.isArray(item.artifacts) ? item.artifacts : [],
      ...(Array.isArray(item.explicitArtifacts) ? { explicitArtifacts: item.explicitArtifacts } : {}),
    });
  }
  return listSessionArtifacts(prepared, { root: config.root || null, includeFiles });
}

const STATE_PROJECTION_WAIT_MS = 2000;
const STATE_SNAPSHOT_MAX_AGE_MS = 60_000;
const LIVE_HUB_STATE_TIMEOUT_MS = 1800;
function recentConsoleState(cache, key = 'state', signature = undefined) {
  const snapshot = cache.get(key, { ...(signature !== undefined ? { signature } : {}), ttlMs: STATE_SNAPSHOT_MAX_AGE_MS });
  return Array.isArray(snapshot?.value?.runs) && Array.isArray(snapshot?.value?.cards) ? snapshot : null;
}

function requestedTimeZone(url, req) {
  let raw = null;
  if (url.searchParams.has('timeZone')) {
    raw = url.searchParams.get('timeZone');
  } else if (req?.headers?.['x-nomoto-timezone'] !== undefined) {
    const header = req.headers['x-nomoto-timezone'];
    raw = Array.isArray(header) ? header[0] : header;
  }
  if (raw === null) return null;
  if (typeof raw !== 'string' || !raw || raw.length > 80 || raw.trim() !== raw) {
    throw new RequestError(400, '无效的时区');
  }
  try { return new Intl.DateTimeFormat('en', { timeZone: raw }).resolvedOptions().timeZone; }
  catch { throw new RequestError(400, '无效的时区'); }
}

function withTodayTotals(state, settled, { explicitTimeZone = false } = {}) {
  if (settled.incomplete || settled.backfillPending) return state;
  const directDone = Number.isInteger(settled.directSessionDoneToday) && settled.directSessionDoneToday > 0
    ? settled.directSessionDoneToday
    : 0;
  if (explicitTimeZone) {
    if (Number.isInteger(settled.doneToday)) return { ...state, totals: { ...state.totals, doneToday: settled.doneToday } };
    if (directDone > 0 && Number.isInteger(state?.totals?.doneToday)) {
      return { ...state, totals: { ...state.totals, doneToday: state.totals.doneToday + directDone } };
    }
    return state;
  }
  if (directDone <= 0) return state;
  if (Number.isInteger(settled.doneToday)) return { ...state, totals: { ...state.totals, doneToday: settled.doneToday } };
  const baseDone = Number.isInteger(state?.totals?.doneToday) ? state.totals.doneToday : 0;
  return { ...state, totals: { ...state.totals, doneToday: baseDone + directDone } };
}

async function withCapacityStatus(state, config) {
  let dagRuns = [];
  try {
    const snapshot = await config.dagService?.readSnapshot?.() || config.dagService;
    dagRuns = snapshot?.list?.() || [];
  } catch { dagRuns = [{ runId: null, status: 'unknown' }]; }
  // 空槽归因要复算 Hub claimNext 的闸门（parallel / maxActive / group），读一次 rules.json；读不到就由 buildCapacityStatus 给 unverified。
  let rules = null;
  let agents = null;
  try {
    // rulesFile 缺省时只回退到运行目录下的 rules.json；两者都没有就不读，避免误读当前工作目录里的同名文件。
    const raw = JSON.parse(await readFile(config.rulesFile || (config.root ? path.join(config.root, 'rules.json') : null), 'utf8'));
    rules = raw.rules || null;
    agents = raw.agents || null;
  } catch { /* 规则文件不可读时保持 null */ }
  return { ...state, capacityStatus: buildCapacityStatus(state, { workerCapacity: config.workerCapacity, dagRuns, rules, agents }) };
}

// 已归档任务的只读产物查询：浏览器 /api/archive/* 与设备 /api/mobile/archive/* 共用同一套越界与类型校验。
async function serveArchiveRead(config, req, res, url, basePath) {
  const taskId = String(url.searchParams.get('taskId') || '').trim();
  const filePath = String(url.searchParams.get('path') || '');
  if (!taskId) throw new RequestError(400, '缺少归档任务');
  let projects = [];
  try { projects = (await ensureKnownProjects(config, (await cachedRuleOptions(config)).options.rules || [])).map(entry => entry.path); }
  catch { projects = []; }
  const item = readArchive({ root: config.root, projects }).archived.find(entry => entry.taskId === taskId);
  if (!item) throw new RequestError(404, '归档任务不存在或已失效');
  try {
    if (url.pathname === `${basePath}artifacts`) return jsonResponse(res, 200, { files: listArchiveArtifacts({ root: config.root, item }) });
    if (url.pathname === `${basePath}file`) return jsonResponse(res, 200, readArchiveArtifact({ item, filePath }));
    if (url.pathname === `${basePath}preview`) {
      if (isSvgPreviewBlocked(filePath)) return sendPreviewFailure(req, res, 400, 'SVG 仅支持按图片预览，不能作为 HTML 执行');
      try {
        const resolved = resolveArchiveDownload({ item, filePath });
        const file = readResolvedHtmlPreview(resolved, { relPath: filePath, maxBytes: MAX_HTML_PREVIEW_BYTES });
        return sendPreviewHtml(res, file.content, { headOnly: req.method === 'HEAD' });
      } catch (error) {
        const info = previewErrorInfo(error, 404);
        return sendPreviewFailure(req, res, info.status, info.message);
      }
    }
    if (url.pathname === `${basePath}download`) {
      const file = resolveArchiveDownload({ item, filePath });
      await streamFileDownload(req, res, file, { inline: url.searchParams.get('inline') === '1', baseHeaders: securityHeaders() });
      return true;
    }
  } catch (error) {
    if (error instanceof ArchiveError || error instanceof RequestError) throw error;
    if (error?.status === 400) throw new RequestError(400, error.message);
    throw new RequestError(404, readableArtifactError(error));
  }
  return false;
}

async function handleApi(config, req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/hub-snapshot/meta') {
    if (!config.hubSnapshot) {
      return jsonResponse(res, 200, { enabled: false, fetchedAt: null, ageMs: null, lastError: null, stateReads10m: 0, source: 'disabled' });
    }
    void config.hubSnapshot.start();
    return jsonResponse(res, 200, { enabled: true, ...config.hubSnapshot.meta() });
  }
  if (req.method === 'GET' && url.pathname === '/api/state') {
    const timeZone = requestedTimeZone(url, req);
    const stateKey = timeZone ? `state:${timeZone}` : 'state';
    if (config.hubSnapshot && process.env.HUB_STATE_CACHE_MS !== '0') {
      // 快照就绪前给每轮预计算最多 2s；超时或已有旧快照直接返回，不再发 1.8s 绕缓存直读。
      const projectionDeadline = Date.now() + STATE_PROJECTION_WAIT_MS;
      let snapshotTimer;
      try {
        await Promise.race([
          config.hubSnapshot.start(),
          new Promise(resolve => { snapshotTimer = setTimeout(resolve, STATE_PROJECTION_WAIT_MS, null); }),
        ]);
      } finally { clearTimeout(snapshotTimer); }
      const snap = await config.hubSnapshot.readSnapshot();
      if (!snap.state) throw new Error(snap.error || '中台状态快照尚未就绪');
      const now = typeof config.usageNow === 'function' ? config.usageNow() : new Date();
      const ledgerSig = usageLedgerSignature(config.root);
      const effectiveDayKey = settlementDayKey(now, timeZone || config.timeZone || config.timezone);
      const precomputed = config.hubSnapshotPrecomputed?.();
      const precomputedFresh = !timeZone && Boolean(
        precomputed
        && precomputed.seq === snap.state.seq
        && precomputed.fetchedAt === snap.fetchedAt
        && precomputed.dayKey === effectiveDayKey
        && precomputed.ledgerSig === ledgerSig,
      );
      let value;
      if (precomputedFresh) {
        value = { ...precomputed.value };
      } else {
        const signature = `${snap.state.seq}:${snap.fetchedAt}:${effectiveDayKey}:${ledgerSig}`;
        const refresh = config.pollProjectionCache.getOrCompute(`${stateKey}:projection`, { signature }, async () => {
          const overview = await computeTodayOverview({ config, state: snap.state, now, timeZone, noModelAgents: await cachedNoModelAgents(config) });
          return {
            value: {
              ...await withCapacityStatus(withTodayTotals(snap.state, overview, { explicitTimeZone: Boolean(timeZone) }), config),
              spending: overview.spending,
              runs: overview.frontRuns,
            },
            signature,
          };
        });
        let projected;
        try {
          projected = await Promise.race([
            refresh,
            new Promise(resolve => { snapshotTimer = setTimeout(resolve, Math.max(0, projectionDeadline - Date.now()), null); }),
          ]);
        } finally { clearTimeout(snapshotTimer); }
        // 主机预计算结果属于主机时区；投影未完成或账本变化重算超预算时返回未结算费用，不混用陈旧缓存。
        value = projected?.value ?? { ...await withCapacityStatus(snap.state, config), spending: summarizeTodaySpending(snap.state, [], { incomplete: true }) };
      }
      let localCardsFailed = false;
      if (config.hubCardReaders) {
        try {
          const [openCards, recentCards] = await readSingleFlight(config.hubCardReadKey, () => Promise.all([
            config.hubCardReaders.readCards(), config.hubCardReaders.readRecentCards(20),
          ]));
          const cards = await enrichStateCards(config, openCards);
          value = { ...value, cards, recentCards };
        } catch (error) {
          localCardsFailed = true;
          console.error(`[hub-snapshot] 本地卡片读取失败，退回快照卡片：${error.message}`);
          if (Array.isArray(value.cards)) value = { ...value, cards: await enrichStateCards(config, value.cards) };
        }
      } else if (Array.isArray(value.cards)) {
        value = { ...value, cards: await enrichStateCards(config, value.cards) };
      }
      // 全局 stale 头会让前端冻结整份快照；仅在中台快照本身过期时下发，本地卡片降级单独标 cardsStale。
      if (localCardsFailed) value = { ...value, cardsStale: true };
      value = { ...value, capacityStatus: (await withCapacityStatus(snap.state, config)).capacityStatus };
      const payload = config.pollProjectionCache.set(stateKey, serializeJsonPayload(value));
      return sendCachedJson(req, res, payload, {
        ...securityHeaders(),
        ...(snap.stale ? { 'x-nomoto-state-stale': '1' } : {}),
      });
    }
    const cache = config.pollProjectionCache;
    const now = typeof config.usageNow === 'function' ? config.usageNow() : new Date();
    const ledgerSig = usageLedgerSignature(config.root);
    const daySignature = settlementDayKey(now, timeZone || config.timeZone || config.timezone);
    const fallbackSignature = timeZone || ledgerSig !== 'none' ? `${daySignature}:${ledgerSig}` : undefined;
    const refresh = cache.getOrCompute(stateKey, async () => {
      const noModelAgents = await cachedNoModelAgents(config);
      const settled = await settleTodayHubRuns({ config, now, noModelAgents, timeZone });
      const spending = summarizeTodaySpending(settled.state, settled.todayRuns, {
        incomplete: settled.incomplete,
        backfillPending: settled.backfillPending,
        noModelAgents,
      });
      const cards = await enrichStateCards(config, settled.state?.cards);
      return {
        value: {
          ...await withCapacityStatus(withTodayTotals(settled.state, settled, { explicitTimeZone: Boolean(timeZone) }), config),
          ...(Array.isArray(cards) ? { cards } : {}),
          ...(spending ? { spending } : {}),
          runs: settled.frontRuns,
        },
        signature: `${settlementDayKey(now, settled.timeZone)}:${ledgerSig}`,
      };
    });
    let timer;
    try {
      const payload = await Promise.race([
        refresh,
        new Promise(resolve => { timer = setTimeout(resolve, STATE_PROJECTION_WAIT_MS, null); }),
      ]);
      if (payload) return sendCachedJson(req, res, payload, securityHeaders());
    } finally { clearTimeout(timer); }

    // Read after the budget because intervening writes invalidate the cached snapshot.
    const previous = recentConsoleState(cache, stateKey, fallbackSignature);
    if (previous) return sendCachedJson(req, res, previous, { ...securityHeaders(), 'x-nomoto-state-stale': '1' });
    const live = cache.getOrCompute('state:live', { signature: null, ttlMs: STATE_PROJECTION_WAIT_MS }, async () => {
      const state = await hubRequest(config, '/v1/state', { timeout: LIVE_HUB_STATE_TIMEOUT_MS });
      if (!Array.isArray(state?.runs) || !Array.isArray(state?.cards)) return { value: null, signature: null };
      const cards = await enrichStateCards(config, state.cards);
      return { ...await withCapacityStatus(state, config), cards, spending: summarizeTodaySpending(state, [], { incomplete: true }) };
    }).then(result => result.value ? result : refresh, () => refresh);
    return sendCachedJson(req, res, await Promise.race([refresh, live]), securityHeaders());
  }
  if (req.method === 'GET' && url.pathname === '/api/rules') { const options = (await cachedRuleOptions(config)).options; return jsonResponse(res, 200, { ...options, models: await modelMap(options.agents) }); }
  if (req.method === 'GET' && url.pathname === '/api/admin/service-restart') {
    const restart = serviceRestart(config, req);
    if (!restart) return jsonResponse(res, 200, { supported: false, active: null });
    const requestId = url.searchParams.get('requestId'); const operationId = url.searchParams.get('operationId');
    if (requestId) return jsonResponse(res, 200, publicRestart(await restart.byRequest(requestId)));
    if (operationId) return jsonResponse(res, 200, publicRestart(await restart.status(operationId)));
    return jsonResponse(res, 200, { supported: true, active: publicRestart(await restart.active()) });
  }
  // 套餐额度快照：鉴权必须先于任何查询（未授权的请求绝不去连服务商）。
  if (req.method === 'GET' && url.pathname === '/api/plan-quota') {
    try { planQuotaCaller(config, req); }
    catch (error) {
      if (!(error instanceof RequestError)) throw error;
      return jsonResponse(res, 401, { error: { code: 'unauthorized', message: error.message } });
    }
    const snapshot = await planQuota(config).snapshot({ refresh: url.searchParams.get('refresh') === '1' });
    return jsonResponse(res, 200, snapshot);
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/platform-models') {
    let policy = null; try { policy = loadPolicy(config); } catch { policy = null; }
    const payload = await readPlatformModelsAsync(config, { ...(config.platformCatalog ? { catalog: config.platformCatalog } : {}), policy });
    // 配置是意图，规则才是实际派发：把当前规则目标与进行中的绕行一起回给后台，避免保存后看起来「没生效」。
    let routing = [];
    try { routing = buildEffectiveRouting({ rulesFile: config.rulesFile, detours: readDetours(config) }); } catch { routing = []; }
    return jsonResponse(res, 200, { ...payload, routing });
  }
  // 一键探测轮询：POST（写路径）只开工回 202，这里返回进行中/最近一轮结果。
  if (req.method === 'GET' && url.pathname === '/api/admin/platform-models/probe') {
    const job = oneClickJobs.get(config);
    if (job?.run) return jsonResponse(res, 200, { status: 'running' });
    if (job?.error) return jsonResponse(res, 200, { status: 'failed', error: job.error });
    if (job?.result) return jsonResponse(res, 200, { status: 'done', result: job.result });
    throw new RequestError(409, '还没有探测结果，请先点「探测并生成建议」');
  }
  if (req.method === 'GET' && url.pathname === '/api/session-platforms') return jsonResponse(res, 200, { platforms: await sessionPlatformsAsync(config, config.platformCatalog ? { catalog: config.platformCatalog } : {}) });
  // 设计会话附带 designConfirm（设计稿确认卡状态）、designChallenge（灰/绿设计挑战就绪状态）与 designDispatch（已放行后派发调度会话就绪状态）。
  if (req.method === 'GET' && url.pathname === '/api/scheduling-sessions') {
    const id = url.searchParams.get('id');
    if (id && !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new RequestError(400, '会话 ID 无效');
    const payload = await config.pollProjectionCache.getOrCompute(id ? `session:${id}` : 'sessions', async () => {
      const list = await config.schedulingSessions.list(id ? { id } : undefined);
      const selected = id ? list.filter(session => session.id === id) : list;
      const withConfirm = config.designConfirm ? config.designConfirm.annotate(selected) : selected;
      const withChallenge = await annotateDesignChallenges(config, withConfirm);
      return annotateDesignDispatches(config, withChallenge);
    });
    return sendCachedJson(req, res, payload, securityHeaders());
  }
  if (req.method === 'GET' && url.pathname === '/api/source-audits') {
    return sendCachedJson(req, res, listSourceAuditsPayload(config), securityHeaders());
  }
  if (req.method === 'GET' && url.pathname === '/api/session-limit') return jsonResponse(res, 200, sessionLimitPayload(config));
  if (req.method === 'GET' && url.pathname === '/api/session-closeout-setting') return jsonResponse(res, 200, { enabled: readSessionCloseoutSetting(config.root) });
  // 会话标准插件（MCP / MCP Apps）：读取清单、只读扫描本机三宿主配置、一次性票据兑换隔离沙箱面板 HTML。
  if (req.method === 'GET' && url.pathname === '/api/session-plugins') {
    return jsonResponse(res, 200, { plugins: config.sessionPlugins ? config.sessionPlugins.list() : [], builtinAvailable: BUILTIN_PLUGIN_IDS });
  }
  // 官方插件市场目录（Spec §2.2 / §3）：始终返回完整两项官方插件，单插件状态异常由服务端诚实标注。
  if (req.method === 'GET' && url.pathname === '/api/session-plugins/marketplace') {
    if (!config.sessionPlugins) throw new RequestError(503, '会话插件通道不可用');
    return jsonResponse(res, 200, { plugins: config.sessionPlugins.listMarketplace() });
  }
  if (req.method === 'GET' && url.pathname === '/api/session-plugins/scan-local') {
    if (!config.sessionPlugins) throw new RequestError(503, '会话插件通道不可用');
    return jsonResponse(res, 200, { candidates: config.sessionPlugins.scanLocal(), scannedAt: new Date().toISOString() });
  }
  let pluginFrameMatch;
  if (req.method === 'GET' && (pluginFrameMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)\/panel-frame$/))) {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '拒绝跨站访问插件面板');
    if (!config.sessionPlugins) throw new RequestError(503, '会话插件通道不可用');
    const entry = config.sessionPlugins.redeemPanelFrameTicket(decodePluginId(pluginFrameMatch[1]), url.searchParams.get('token'));
    if (!entry) return jsonResponse(res, 404, { error: '插件面板凭证无效或已过期，请刷新面板' });
    sendPluginSandboxHtml(res, entry.html);
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/hub-update-check') {
    return jsonResponse(res, 200, await hubUpdateCheckResult(config));
  }
  if (req.method === 'GET' && url.pathname === '/api/update-check') {
    return jsonResponse(res, 200, await consoleUpdateCheckResult(config, url, req.headers));
  }
  let archiveMatch;
  if (req.method === 'GET' && (url.pathname === '/api/session-archives' || (archiveMatch = url.pathname.match(/^\/api\/session-archives\/([^/]+)$/)))) {
    if (archiveMatch || url.searchParams.has('id')) {
      let requestedId = '';
      if (archiveMatch) {
        try { requestedId = decodeURIComponent(archiveMatch[1]); }
        catch { throw new ArchiveError('会话存档不存在', { status: 404 }); }
      } else {
        requestedId = String(url.searchParams.get('id') || '');
      }
      const id = String(requestedId).trim();
      if (!isArchiveId(id)) throw new ArchiveError('会话存档不存在', { status: 404 });
      let record;
      if (typeof config.schedulingSessions?.readArchived === 'function') {
        record = await config.schedulingSessions.readArchived(id);
      } else {
        const raw = await config.schedulingSessions?.listArchived?.();
        const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.sessions) ? raw.sessions : []);
        record = list.find(item => item?.id === id);
        if (!record) throw new ArchiveError('会话存档不存在', { status: 404 });
      }
      let session;
      const transcriptCount = archiveTranscriptCount(record);
      try {
        session = { ...record, transcriptCount, searchSummary: record?.[ARCHIVE_SEARCH_SUMMARY] ?? record?.searchSummary ?? archiveSearchSummary(record) };
      } catch {
        session = { ...record, transcriptCount, summaryError: true };
      }
      return sendCachedJson(req, res, { session }, securityHeaders());
    }
    const summaryOnly = url.searchParams.get('full') !== '1'
      && (url.searchParams.get('summary') === '1' || req.headers['x-archive-summary'] === '1');
    const cacheKey = summaryOnly ? 'session-archives:slim' : 'session-archives:full';
    const payload = await config.pollProjectionCache.getOrCompute(cacheKey, async ({ previous }) => {
      const raw = summaryOnly && typeof config.schedulingSessions.listArchivedSummaries === 'function'
        ? await config.schedulingSessions.listArchivedSummaries()
        : await config.schedulingSessions.listArchived();
      const sessions = Array.isArray(raw) ? raw : (Array.isArray(raw?.sessions) ? raw.sessions : []);
      const allStamped = sessions.length > 0 && sessions.every(item => item && typeof item === 'object' && item[ARCHIVE_STAMP]);
      const sig = sessions.length === 0
        ? 'empty'
        : allStamped
          ? `${summaryOnly ? 'slim' : 'full'}:v2:${sessions.map(item => `${item.id}@${item[ARCHIVE_STAMP]}`).join('|')}`
          : null;
      if (sig && previous && previous.signature === sig) {
        return { hit: previous.payload, signature: sig };
      }
      // 显式请求 summary=1 / x-archive-summary: 1 时只回传精简摘要，默认保留完整 messages 兼容旧桌面端与旧 APK。
      return {
        value: {
          sessions: sessions.map(item => {
            if (summaryOnly) return toArchiveSummary(item);
            try { return { ...item, searchSummary: item?.[ARCHIVE_SEARCH_SUMMARY] ?? archiveSearchSummary(item) }; }
            catch { return { ...item, summaryError: true }; }
          }),
        },
        signature: sig,
      };
    });
    return sendCachedJson(req, res, payload, securityHeaders());
  }
  if (req.method === 'GET' && url.pathname === '/api/projects') {
    const rules = (await cachedRuleOptions(config)).options.rules || [];
    const projects = await ensureKnownProjects(config, rules);
    const excludedProjects = config.root ? readExcludedProjectPaths(projectRegistryConfig(config), rules) : [];
    return jsonResponse(res, 200, {
      projects,
      projectsRoot: config.projectsRoot || DEFAULT_PROJECTS_ROOT,
      excludedProjects,
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/projects/candidates') {
    const rules = (await cachedRuleOptions(config)).options.rules || [];
    const projects = readRegisteredProjects(config, rules);
    const scan = url.searchParams.get('scan') === '0' ? null : await scanProjectCandidatesSingleFlight({
      roots: config.projectRoots || [],
      projectsRoot: config.projectsRoot,
      userHome: config.userHome,
      home: config.root || null,
      exclude: config.root ? [config.root] : [],
      rules,
    });
    const activityMap = await collectProjectActivityMap(projects, config);
    const registered = projects.map(item => ({
      name: item.name,
      path: item.path,
      source: item.source || 'migrated',
      ...(activityMap.get(item.path) || { activeDagRuns: 0, activeSessions: 0, activeSchedulingSessions: 0 }),
    }));
    return jsonResponse(res, 200, {
      candidates: scan?.candidates || [],
      truncated: scan?.truncated || false,
      scanStats: scan?.scanStats || null,
      registered,
      scannedAt: new Date().toISOString(),
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/card-router') {
    if (!config.cardRouting) throw new RequestError(503, '卡片路由不可用（未配置数据目录）');
    return jsonResponse(res, 200, config.cardRouting.status());
  }
  let dagMatch;
  if (req.method === 'GET' && url.pathname === '/api/dag-runs') {
    const full = url.searchParams.get('full') === '1';
    const cacheKey = full ? 'dag-runs:full' : 'dag-runs:slim';
    const payload = await config.pollProjectionCache.getOrCompute(cacheKey, async ({ previous }) => {
      const snapshot = await config.dagService?.readSnapshot?.() || config.dagService;
      const creations = config.dagService?.creations?.() || [];
      const baseRuns = snapshot
        ? (full || typeof snapshot.listSlim !== 'function' ? snapshot.list() : snapshot.listSlim())
        : [];
      const { runs, enrichSig } = snapshot
        ? await enrichActiveDagSummaries(config, baseRuns, snapshot, { slim: !full })
        : { runs: [], enrichSig: '' };
      const creationsSig = creations.length ? JSON.stringify(creations) : '';
      const sig = Number.isInteger(snapshot?.revision)
        ? `rev:${snapshot.revision}|e:${enrichSig}|c:${creationsSig}`
        : null;
      if (sig && previous && previous.signature === sig) {
        return { hit: previous.payload, signature: sig };
      }
      return { value: { runs, creations }, signature: sig };
    });
    return sendCachedJson(req, res, payload, securityHeaders());
  }
  if (req.method === 'GET' && (url.pathname === '/api/dag-plan' || url.pathname === '/api/dag-preflight')) {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    const known = (await ensureKnownProjects(config, (await cachedRuleOptions(config)).options.rules || [])).find(item => item.path === path.resolve(String(url.searchParams.get('project') || '')));
    if (!known) throw new RequestError(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
    return jsonResponse(res, 200, url.pathname === '/api/dag-plan' ? await config.dagService.preview(known.path, url.searchParams.get('planId')) : config.dagService.preflight(known.path, url.searchParams.get('planId')));
  }
  if (req.method === 'GET' && (dagMatch = url.pathname.match(/^\/api\/dag-runs\/([^/]+)$/))) {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    const runId = decodeURIComponent(dagMatch[1]);
    const payload = await config.pollProjectionCache.getOrCompute(`dag-run:${runId}`, async ({ previous }) => {
      const snapshot = await config.dagService.readSnapshot?.() || config.dagService;
      const detail = snapshot.get(runId);
      let ruleEntry = { options: { agents: [] }, stamp: null };
      try { ruleEntry = await cachedRuleOptions(config); } catch { /* 规则缺失不阻断详情页 */ }
      const allTerminal = isTerminal(detail.run?.status) && (detail.nodeRuns || []).every(nr => isTerminal(nr?.status));
      const preSig = allTerminal && Number.isInteger(snapshot?.revision)
        ? `term:${snapshot.revision}|r:${ruleEntry.stamp || ''}`
        : null;
      if (preSig && previous && previous.signature === preSig) {
        return { hit: previous.payload, signature: preSig };
      }
      // 节点执行 Agent / Token / 费用只在 Hub 轮次上：首页只有最近一小段，已完成节点的轮次要按轮次号定向取回；
      // 读不到 Hub 时原样返回，界面如实写未上报，不让详情页 502。
      const { hubRuns, incomplete } = await hubRunsForDetail(config, detail);
      const wantedHubIds = [...new Set((detail.nodeRuns || []).map(nr => nr?.hub?.hubRun).filter(Number.isInteger))];
      const foundHubIds = new Set(hubRuns.map(hr => Number(hr?.id)).filter(Number.isInteger));
      const everyWantedFound = wantedHubIds.every(id => foundHubIds.has(id));
      const everyFoundHubTerminal = hubRuns.every(hubRunTerminal);
      const hasWorkerLogs = Boolean(config?.root && existsSync(path.join(config.root, 'worker', 'runs')));
      const liveSig = (!hasWorkerLogs || (allTerminal && everyFoundHubTerminal)) && Number.isInteger(snapshot?.revision)
        ? `live:${snapshot.revision}|r:${ruleEntry.stamp || ''}|inc:${incomplete ? 1 : 0}|h:${hubRunMemoSig(hubRuns)}`
        : null;
      const sig = !incomplete && everyWantedFound && everyFoundHubTerminal && preSig ? preSig : liveSig;
      if (sig && previous && previous.signature === sig) {
        return { hit: previous.payload, signature: sig };
      }
      const agentMeta = ruleEntry.options.agents || [];
      const adapters = Object.fromEntries(agentMeta.map(agent => [agent.id, agent.adapter]));
      const full = withHubUsage(detail, hubRuns, await modelMap(agentMeta), adapters);
      const dedupedNodes = dedupeDagNodeRuns(await projectDagNodes(config, full.nodeRuns));
      const nodeRuns = incomplete
        ? dedupedNodes.map(({ usage, sharedUsage, ...rest }) => rest)
        : dedupedNodes;
      return {
        value: { ...full, ...(incomplete ? { usageIncomplete: true } : {}), nodeRuns },
        signature: sig,
      };
    });
    return sendCachedJson(req, res, payload, securityHeaders());
  }
  let sessionMatch;
  if (req.method === 'GET' && (url.pathname === '/api/artifacts' || url.pathname === '/api/downloads')) {
    const includeFiles = url.pathname === '/api/downloads'
      || ['1', 'true'].includes(String(url.searchParams.get('includeFiles') || '').toLowerCase());
    return jsonResponse(res, 200, { files: await collectCrossSessionArtifacts(config, { includeFiles }) });
  }
  if (req.method === 'GET' && (sessionMatch = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/artifacts$/))) return jsonResponse(res, 200, { files: await config.schedulingSessions.listSessionArtifacts(decodeURIComponent(sessionMatch[1])) });
  if (req.method === 'GET' && (sessionMatch = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/file$/))) return jsonResponse(res, 200, await config.schedulingSessions.readSessionArtifact(decodeURIComponent(sessionMatch[1]), String(url.searchParams.get('path') || '')));
  if (['GET', 'HEAD'].includes(req.method) && (sessionMatch = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/preview$/))) {
    // A+ 产物预览：同源 GET/HEAD（与 download 同姿态），HTML 流带独立宽松 CSP，采用 20MB 上限；iframe 导航异常返回友好错误页而非裸 JSON。
    const filePath = String(url.searchParams.get('path') || '');
    if (isSvgPreviewBlocked(filePath)) return sendPreviewFailure(req, res, 400, 'SVG 仅支持按图片预览，不能作为 HTML 执行');
    try {
      const file = await readSessionHtmlPreview(config.schedulingSessions, decodeURIComponent(sessionMatch[1]), filePath, { maxBytes: MAX_HTML_PREVIEW_BYTES });
      return sendPreviewHtml(res, file.content, { headOnly: req.method === 'HEAD' });
    } catch (error) {
      const info = previewErrorInfo(error, 404);
      return sendPreviewFailure(req, res, info.status, info.message);
    }
  }
  if (['GET', 'HEAD'].includes(req.method) && (sessionMatch = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/download$/))) {
    // 二进制交付物下载与单段 Range：默认 attachment 流式输出（nosniff）；inline=1 走服务端与 Mac 共用的预览类型判定。
    const file = await config.schedulingSessions.resolveSessionDownload(decodeURIComponent(sessionMatch[1]), String(url.searchParams.get('path') || ''));
    try {
      await streamFileDownload(req, res, file, { inline: url.searchParams.get('inline') === '1', baseHeaders: securityHeaders() });
    } catch (error) {
      if (error?.status === 400) throw new RequestError(400, error.message);
      throw error;
    }
    return true;
  }
  if (req.method === 'GET' && url.pathname === '/api/detours') return jsonResponse(res, 200, { detours: readDetours(config).map(publicDetour).filter(Boolean) });
  if (req.method === 'GET' && url.pathname === '/api/delegated-cards') {
    // 先按记录里的 Hub 事件 ID 定向收口，旧记录再回退到最近状态页；读 Hub 失败只跳过收口，照常列出。
    if (config.cardDelegateStore?.listPending?.().length) {
      // 取消的轮次（多为调度会话启动前失败）不当「处理完」静默收口：能确定项目就自动重派（有上限），
      // 重派用尽或项目仍无法确定则标 failed，随响应浮出原因，不再无声消失（2026-12-08 主人定）。
      const onCancelled = async (record, run) => {
        const reason = String(run?.summary || run?.error || '调度轮次被取消').slice(0, 300);
        if ((Number(record.retries) || 0) >= MAX_DELEGATE_RETRIES) return { fail: `${reason}（已自动重派 ${MAX_DELEGATE_RETRIES} 次仍被取消）` };
        const event = buildDelegateRetryEvent(record, run, { resolveProject: card => resolveProjectFromRunCwd(config.root, card) });
        if (!event) return { fail: reason };
        if (!JSON.parse(event.detail).project) return { fail: `${reason}（项目资料仍无法确定，未重派）` };
        const result = await hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' });
        return { retry: { result } };
      };
      try { await settleDelegationsByEvents(config.cardDelegateStore, eventId => readSchedulingEvent(config, eventId), () => new Date(), { onCancelled }); } catch { /* Hub 不可用：保留列表现状 */ }
      try {
        if (localRunsReader(config)) {
          const lanes = (config.cardDelegateStore.listPending?.() || []).map(record => delegateSubject(record.originId));
          settleDelegations(config.cardDelegateStore, { runs: await readLocalRunsByLanes(config, lanes) });
        } else {
          settleDelegations(config.cardDelegateStore, await hubRequest(config, '/v1/state'));
        }
      } catch (error) { console.error(`[delegated-cards] 退回收口轮次读取失败：${error.message}`); }
    }
    const list = config.cardDelegateStore?.listPending?.() || [];
    // failed 浮出一周：给主人看到「退回未跑成」的原因；超期自动不再展示（台账记录仍保留）。
    const failed = (config.cardDelegateStore?.listFailed?.() || [])
      .filter(record => Date.now() - Date.parse(record.failedAt || 0) < 7 * 24 * 60 * 60 * 1000);
    return jsonResponse(res, 200, {
      cards: list.map(record => ({ cardId: record.cardId, originId: record.originId, revision: record.revision, at: record.at, status: record.status })),
      failed: failed.map(record => ({ cardId: record.cardId, originId: record.originId, revision: record.revision, at: record.at, failed: true, error: record.error || '', failedAt: record.failedAt })),
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/serial-progress') {
    const options = (await cachedRuleOptions(config)).options;
    const rules = options.rules || [];
    const noModelAgents = await cachedNoModelAgents(config, options.agents);
    const data = await loadChains({ root: config.root, rules });
    const usage = await refreshUsage({ config, rules, chains: data.chains, noModelAgents });
    for (const chain of data.chains) {
      // loadChains 有 mtime 缓存：拿不到当前链的台账值就必须剥掉旧值，
      // 避免把上一轮（或别的签名下）残留当成当前服务端真累计。
      // 节点自己的最近一轮（服务端台账翻遍 Hub 历史，按触发事件 subject=节点 id 归属）；拿不到就剥掉旧值，界面如实写未上报。
      const rounds = usage?.nodesByChain?.get(chain.sourceFile);
      // 节点最近一轮附真实执行模型（执行证据解析；解析不到不带字段，界面按配置显示）
      if (rounds) chain.nodeRounds = Object.fromEntries(Object.entries(rounds).map(([nodeId, round]) => {
        if (!round || !Number.isInteger(Number(round.id))) return [nodeId, round];
        const actualModel = resolveRunModel({ root: config.root, runId: round.id, terminal: !['queued', 'claimed'].includes(String(round.state || '')) });
        return [nodeId, actualModel ? { ...round, actualModel } : round];
      }));
      else delete chain.nodeRounds;
      const cumulative = usage?.byChain.get(chain.sourceFile);
      if (cumulative) chain.cumulativeUsage = cumulative;
      else delete chain.cumulativeUsage;
    }
    // 原生 DAG run 进度（只读、白名单）：并列追加，串行链字段不变；运行目录缺失/损坏降级并在 dagRunsMeta 如实标注。
    return jsonResponse(res, 200, await mergeDagProgress(data, { directory: config.root ? path.join(config.root, 'dag-runs') : '' }));
  }
  if (req.method === 'GET' && url.pathname === '/api/archive') {
    const payload = await config.pollProjectionCache.getOrCompute('archive', async () => {
      // 只读：规则文件缺失/损坏时退回只用项目根发现，不影响归档读取。
      let options = {};
      try { options = (await cachedRuleOptions(config)).options; } catch { /* 缺规则时仍可读取归档 */ }
      const rules = options.rules || [];
      const noModelAgents = await cachedNoModelAgents(config, options.agents || []);
      const adapters = Object.fromEntries((options.agents || []).map(agent => [agent.id, agent.adapter]));
      let projects = [];
      try { projects = (await ensureKnownProjects(config, rules)).map(item => item.path); } catch { projects = []; }
      const archive = readArchive({ root: config.root, projects });
      // 最终计费/Token：串行读台账累计（按链词干归属规则），DAG 汇总节点轮次的 Hub 自报用量。
      const pseudoChains = archive.archived.filter(item => item.kind === 'serial').map(item => ({ sourceFile: `${item.source}-serial.json`, project: item.project }));
      let byChain = new Map();
      if (pseudoChains.length) { try { byChain = (await refreshUsage({ config, rules, chains: pseudoChains, noModelAgents }))?.byChain || new Map(); } catch { byChain = new Map(); } }
      let dagSnapshot;
      const archived = await attachArchiveUsage(archive.archived, {
        // 链词干没有认领任何规则时不用项目回退（归档链没有活跃链做排除，会把整个项目的用量算给它）；未翻完也不给残缺最终值。
        chainUsageFor: item => {
          if (!chainRuleNames(`${item.source}-serial.json`, rules).length) return null;
          const cumulative = byChain.get(`${item.source}-serial.json`);
          return cumulative && !cumulative.backfillPending ? cumulative : null;
        },
        dagUsageFor: async item => {
          if (!config.dagService) return null;
          dagSnapshot ??= config.dagService.readSnapshot?.() || Promise.resolve(config.dagService);
          const detail = (await dagSnapshot).get(item.runId);
          const { hubRuns, incomplete } = await hubRunsForDetail(config, detail);
          const wanted = [...new Set(detail.nodeRuns.map(run => run?.hub?.hubRun).filter(Number.isInteger))];
          // 取不全（Hub 不可达/翻页上限）就不缓存也不给数：宁可写未上报，不给偏低的"最终值"。
          if (incomplete || (wanted.length && !wanted.every(id => hubRuns.some(run => Number(run?.id) === id)))) return null;
          return sumRunUsage(dedupeDagNodeRuns(await projectDagNodes(config, withHubUsage(detail, hubRuns, {}, adapters).nodeRuns, config.archiveUsageProjector)));
        },
      });
      return { archived };
    });
    return sendCachedJson(req, res, payload, securityHeaders());
  }
  if (['GET', 'HEAD'].includes(req.method) && url.pathname.startsWith('/api/archive/')) {
    // 已归档任务的产物：只读列出/预览/下载。任务与项目都从归档索引解析，客户端只给 taskId 与相对路径。
    const taskId = String(url.searchParams.get('taskId') || '').trim();
    const filePath = String(url.searchParams.get('path') || '');
    if (!taskId) throw new RequestError(400, '缺少归档任务');
    let projects = [];
    try { projects = (await ensureKnownProjects(config, (await cachedRuleOptions(config)).options.rules || [])).map(entry => entry.path); }
    catch { projects = []; }
    const item = readArchive({ root: config.root, projects }).archived.find(entry => entry.taskId === taskId);
    if (!item) throw new RequestError(404, '归档任务不存在或已失效');
    try {
      if (url.pathname === '/api/archive/artifacts') return jsonResponse(res, 200, { files: listArchiveArtifacts({ root: config.root, item }) });
      if (url.pathname === '/api/archive/file') return jsonResponse(res, 200, readArchiveArtifact({ item, filePath }));
      if (url.pathname === '/api/archive/preview') {
        if (isSvgPreviewBlocked(filePath)) return sendPreviewFailure(req, res, 400, 'SVG 仅支持按图片预览，不能作为 HTML 执行');
        try {
          const resolved = resolveArchiveDownload({ item, filePath });
          const file = readResolvedHtmlPreview(resolved, { relPath: filePath, maxBytes: MAX_HTML_PREVIEW_BYTES });
          return sendPreviewHtml(res, file.content, { headOnly: req.method === 'HEAD' });
        } catch (error) {
          const info = previewErrorInfo(error, 400);
          return sendPreviewFailure(req, res, info.status, info.message);
        }
      }
      if (url.pathname === '/api/archive/download') {
        const file = resolveArchiveDownload({ item, filePath });
        await streamFileDownload(req, res, file, { inline: url.searchParams.get('inline') === '1', baseHeaders: securityHeaders() });
        return true;
      }
    } catch (error) {
      throw new RequestError(400, readableArtifactError(error));
    }
    throw new RequestError(404, '没有这个控制台地址');
  }
  if (req.method === 'GET' && url.pathname === '/api/project-usage') {
    const timeZone = requestedTimeZone(url, req);
    const ruleEntry = await cachedRuleOptions(config);
    const options = ruleEntry.options;
    const rules = options.rules || [];
    const noModelAgents = await cachedNoModelAgents(config, options.agents);
    const now = typeof config.usageNow === 'function' ? config.usageNow() : new Date();
    const ledgerSig = usageLedgerSignature(config.root);
    const dayKey = settlementDayKey(now, timeZone || config.timeZone || config.timezone);

    const computeProjectUsage = async (frontState = null) => {
      const [usage, settled] = await Promise.all([
        refreshUsage({ config, rules, chains: [], noModelAgents }),
        settleTodayHubRuns({ config, frontState, now, noModelAgents, timeZone }),
      ]);
      const data = aggregateProjectUsage({
        state: { ...settled.state, runs: settled.frontRuns },
        rules,
        agents: options.agents,
        config,
        noModelAgents,
        now: settled.now,
        timeZone: settled.timeZone,
        cumulativeByRule: usage?.byRule,
        historicalProjects: usage?.projects,
        todayRuns: settled.todayRuns,
        todayCompletionRuns: settled.todayCompletionRuns,
        todayIncomplete: settled.incomplete,
        todayBackfillPending: settled.backfillPending,
      });
      return { data, cacheable: !settled.incomplete && !settled.backfillPending && !usage?.backfillPending };
    };

    if (config.hubSnapshot && process.env.HUB_STATE_CACHE_MS !== '0') {
      let snapshotTimer;
      try {
        await Promise.race([
          config.hubSnapshot.start(),
          new Promise(resolve => { snapshotTimer = setTimeout(resolve, STATE_PROJECTION_WAIT_MS, null); }),
        ]);
      } finally { clearTimeout(snapshotTimer); }
      const snap = await config.hubSnapshot.readSnapshot();
      if (!snap.state) throw new Error(snap.error || '中台状态快照尚未就绪');
      const fileSig = async rel => {
        if (!config.root) return 'none';
        try {
          const st = await stat(path.join(config.root, rel));
          return `${st.ino}:${st.size}:${st.mtimeMs}`;
        } catch { return 'missing'; }
      };
      const [hubDbSig, chainSig] = await Promise.all([fileSig('hub.db'), fileSig('chain-usage.json')]);
      const rawChainTtl = Number(process.env.CHAIN_USAGE_TTL_MS);
      const ttlMs = process.env.CHAIN_USAGE_TTL_MS !== undefined && Number.isFinite(rawChainTtl) && rawChainTtl >= 0 ? rawChainTtl : 30_000;
      const cacheKey = timeZone ? `project-usage:${timeZone}` : 'project-usage';
      const signature = `${snap.state.seq}:${snap.fetchedAt}:${dayKey}:${ledgerSig}:${chainSig}:${ruleEntry.stamp || 'none'}:${hubDbSig}`;
      let cacheable = true;
      const payload = await config.pollProjectionCache.getOrCompute(cacheKey, { signature, ttlMs }, async () => {
        const result = await computeProjectUsage(snap.state);
        cacheable = result.cacheable;
        return { value: result.data, signature };
      });
      if (!cacheable) config.pollProjectionCache.invalidate(cacheKey);
      return sendCachedJson(req, res, payload, securityHeaders());
    }

    const { data } = await computeProjectUsage();
    return jsonResponse(res, 200, data);
  }
  if (req.method === 'GET' && url.pathname === '/api/closeouts') return jsonResponse(res, 200, { closeouts: readCloseouts(config.root) });
  if (req.method === 'GET' && url.pathname === '/api/devices') {
    if (!config.deviceAuth) throw new RequestError(503, '设备授权通道不可用（未配置数据目录）');
    return jsonResponse(res, 200, {
      devices: config.deviceAuth.listDevices(),
      audit: config.deviceAuth.listAudit(),
      vpn: config._vpnController?.getStatus?.() || { enabled: false, running: false, available: false },
    });
  }
  if (req.method === 'GET' && url.pathname === '/api/devices/vpn') {
    if (!config.deviceAuth) throw new RequestError(503, '设备授权通道不可用（未配置数据目录）');
    return jsonResponse(res, 200, {
      vpn: config._vpnController?.getStatus?.() || { enabled: false, running: false, available: false },
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/session-classify') {
    const body = await readJson(req);
    return jsonResponse(res, 200, classifySessionRequest(body.text));
  }
  if (req.method === 'POST' && url.pathname === '/api/speech/transcribe') return handleSpeechTranscribe(config, req, res);
  if (req.method === 'GET' && url.pathname === '/api/speech/status') return handleSpeechStatus(config, req, res);
  // 移动端安全入口（Spec §5）：设备级授权 + 固定只读 API 中继 + HTTPS，不新增弱认证入口。
  // 控制台仍只监听本机；公网 HTTPS 终结与设备级网关的部署需单独授权，不在本 PR 内暴露远程访问。
  if (url.pathname.startsWith('/api/mobile/')) {
    requireSecureTransport(req);
    // 首次绑定：一次性二维码令牌是唯一能力凭证；非浏览器客户端不受同源 CSRF 头约束，但拒绝跨站请求。
    if (req.method === 'POST' && url.pathname === '/api/mobile/bind') {
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '拒绝跨站绑定请求');
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '绑定内容必须是 JSON');
      if (!config.deviceAuth) throw new RequestError(503, '设备授权通道不可用（未配置数据目录）');
      const bindBody = await readJson(req);
      const bound = config.deviceAuth.bindDevice(bindBody);
      const payload = config._vpnController
        ? config._vpnController.enrichMobileBindResult(bound, bindBody)
        : { ...bound, consoleName: config.consoleName || null };
      return jsonResponse(res, 201, payload);
    }
    if (req.method !== 'GET' && url.pathname === '/api/mobile/session') throw new RequestError(404, '没有这个控制台地址');
    // 设备令牌自撤销：仅限当前 x-device-token 撤销本设备自身（一并清除推送登记），沿用 Host/Origin、x-console-request 与 JSON 校验。
    if (url.pathname === '/api/mobile/revoke') {
      if (req.method !== 'POST') throw new RequestError(404, '没有这个控制台地址');
      if (!config.deviceAuth) throw new RequestError(503, '设备授权通道不可用（未配置数据目录）');
      const deviceToken = req.headers['x-device-token'];
      if (typeof deviceToken !== 'string' || !config.deviceAuth.isAuthorizedToken(deviceToken)) {
        throw new RequestError(401, '设备未授权或授权已失效，请重新绑定');
      }
      checkWrite(req, config.publicHost);
      const revokeBody = await readJson(req);
      const selfDevice = requireMobileDevice(req, config);
      if ((revokeBody.deviceId !== undefined && revokeBody.deviceId !== selfDevice.id)
        || (revokeBody.id !== undefined && revokeBody.id !== selfDevice.id)
        || revokeBody.token !== undefined) {
        throw new RequestError(403, '设备令牌只能撤销本设备自身');
      }
      return jsonResponse(res, 200, {
        device: config.deviceAuth.revokeDevice(selfDevice.id, { type: 'device', deviceId: selfDevice.id, token: deviceToken, meta: revokeRequestMeta(req, 'self-revoke-api') }),
      });
    }
    if (url.pathname === '/api/mobile/session' && url.searchParams.get('probe') === '1') {
      const device = requireMobileDevice(req, config, { recordActivity: false });
      return jsonResponse(res, 200, { device, secure: true, consoleName: config.consoleName || null, ...harmonyPushStatusFields(config) });
    }
    // 取消 DAG 是高风险移动写入。未登记凭据仍返回 401，同时留一条限流、去敏拒绝审计。
    const mobileDagCancel = req.method === 'POST' && /^\/api\/mobile\/dag-runs\/[^/]+\/cancel$/.test(url.pathname);
    if (mobileDagCancel && (!config.deviceAuth || typeof req.headers['x-device-token'] !== 'string' || !config.deviceAuth.isAuthorizedToken(req.headers['x-device-token']))) {
      try {
        config.deviceAuth?.recordDeniedDeviceEvent?.(
          req.headers['x-device-token'],
          'dag.cancel.denied',
          { path: url.pathname },
          requestOrigin(req, config.publicHost),
        );
      } catch { /* 拒绝审计失败不改变 401 结果 */ }
    }
    const device = requireMobileDevice(req, config);
    if (['GET', 'HEAD'].includes(req.method) && url.pathname.startsWith('/api/mobile/archive/')) {
      return serveArchiveRead(config, req, res, url, '/api/mobile/archive/');
    }
    if (req.method === 'GET' && url.pathname === '/api/mobile/push-status') {
      return jsonResponse(res, 200, config._pushDispatcher ? config._pushDispatcher.status() : { enabled: false, hmsPushConfigured: false, harmonyPushConfigured: false, harmonySelfClassification: 'unconfigured' });
    }
    if (req.method === 'GET' && (url.pathname === '/api/mobile/downloads' || (url.pathname === '/api/mobile/artifacts' && url.searchParams.has('includeFiles')))) {
      const includeFiles = url.pathname === '/api/mobile/downloads'
        || ['1', 'true'].includes(String(url.searchParams.get('includeFiles') || '').toLowerCase());
      return jsonResponse(res, 200, { device, files: await collectCrossSessionArtifacts(config, { includeFiles }) });
    }
    if (url.pathname === DESKTOP_PLUGINS || url.pathname.startsWith(DESKTOP_PLUGINS + '/')) {
      return desktopPlugins(config, req, res, url, device);
    }
    if (req.method === 'POST' && MOBILE_CONTINUE.test(url.pathname)) return mobileContinue(config, req, res, url, device);
    if (req.method === 'POST' && MOBILE_DECISION.test(url.pathname)) return mobileDecision(config, req, res, url, device);
    if (req.method === 'POST' && MOBILE_DESIGN_CONFIRM.test(url.pathname)) return mobileDesignConfirm(config, req, res, url, device);
    if (req.method === 'POST' && MOBILE_DESIGN_CHALLENGE.test(url.pathname)) return mobileDesignChallenge(config, req, res, url, device);
    if (req.method === 'POST' && MOBILE_DESIGN_DISPATCH.test(url.pathname)) return mobileDesignDispatch(config, req, res, url, device);
    if (req.method === 'POST' && url.pathname === MOBILE_SOURCE_AUDITS) return mobileStartSourceAudit(config, req, res, device);
    if (req.method === 'POST' && MOBILE_SOURCE_AUDIT_DECISION.test(url.pathname)) return mobileDecideSourceAudit(config, req, res, url, device);
    // Mac 客户端检查控制台/Hub 更新：设备令牌只读镜像浏览器接口；/api/mobile/update-check 是 App（APK）检查，不复用。
    if (req.method === 'GET' && url.pathname === '/api/mobile/console-update-check') {
      return jsonResponse(res, 200, await consoleUpdateCheckResult(config, url, req.headers));
    }
    if (req.method === 'GET' && url.pathname === '/api/mobile/hub-update-check') {
      return jsonResponse(res, 200, await hubUpdateCheckResult(config));
    }
    if (req.method === 'GET' && url.pathname === '/api/mobile/update-check') {
      const rawKind = url.searchParams.get('kind');
      const kind = rawKind === null || rawKind === '' ? 'app' : rawKind;
      const rawSource = url.searchParams.get('source');
      const source = rawSource === 'oss' || rawSource === 'github' ? rawSource : undefined;
      if (kind === 'harmony') {
        const rawCurrent = url.searchParams.get('current') ?? url.searchParams.get('currentVersion');
        if (rawCurrent !== null && rawCurrent !== '' && !/^\d+\.\d+\.\d+$/.test(String(rawCurrent))) {
          return jsonResponse(res, 400, { error: '缺少或不合法的鸿蒙客户端版本号（需为 x.y.z）' });
        }
        const current = rawCurrent ? String(rawCurrent) : (readConsoleVersion() || '0.0.0');
        return jsonResponse(res, 200, await checkHarmonyAppUpdate({
          current,
          source,
          headers: req.headers,
          ...(config.updateFetch ? { fetchImpl: config.updateFetch } : {}),
        }));
      }
      if (kind !== 'app') return jsonResponse(res, 400, { error: '不支持的客户端更新类型' });
      const current = String(url.searchParams.get('current') || '');
      if (!/^\d+\.\d+\.\d+$/.test(current)) return jsonResponse(res, 400, { error: '缺少或不合法的 App 版本号（需为 x.y.z）' });
      const sources = String(url.searchParams.get('sources') || '');
      return jsonResponse(res, 200, await checkMobileAppUpdate({
        current,
        sources,
        source,
        headers: req.headers,
        ...(config.updateFetch ? { fetchImpl: config.updateFetch } : {}),
      }));
    }
    // 写路由钩子：设备鉴权之后、GET-only 闸之前。返回 true 表示已处理（当前为 501 占位）。
    const mobileCardMatch = req.method === 'POST' && /^\/api\/mobile\/cards\/([1-9][0-9]*)\/(answer|authorize|resolve|delegate)$/.exec(url.pathname);
    if (mobileCardMatch) {
      const mobileCardId = Number(mobileCardMatch[1]);
      const mobileAction = mobileCardMatch[2];
      const toMobileCardPayload = (actionName, reqBody = {}) => {
        if (actionName === 'authorize') {
          if (reqBody.choice !== undefined) return { choice: Number(reqBody.choice) };
          if (reqBody.approved !== undefined) return { choice: reqBody.approved === true ? 0 : 1 };
          return {};
        }
        if (actionName === 'answer') {
          return reqBody.choice !== undefined ? { choice: Number(reqBody.choice) } : { text: String(reqBody.text || '') };
        }
        return { reason: String(reqBody.reason || '已处理') };
      };
      if (config.sessionDecisions?.isImplementationTodoId?.(mobileCardId)) {
        checkMobilePostHeaders(req);
        const implBody = await readJson(req);
        const auditAction = `card.${mobileAction}`;
        const recordAudit = result => {
          try { config.deviceAuth?.recordDeviceEvent?.(req.headers['x-device-token'], auditAction, { cardId: String(mobileCardId), sourceDeviceId: device?.id }, result); }
          catch { /* 审计失败不影响结果 */ }
        };
        if (mobileAction === 'authorize' && implBody.approved === undefined && implBody.choice === undefined) {
          recordAudit('failed');
          throw new RequestError(400, '缺少授权选项');
        }
        if (mobileAction === 'answer' && implBody.choice === undefined && typeof implBody.text !== 'string') {
          recordAudit('failed');
          throw new RequestError(400, '缺少回答内容');
        }
        const op = mobileAction === 'authorize' ? 'answer' : mobileAction;
        const implPayload = toMobileCardPayload(mobileAction, implBody);
        try {
          const settledImpl = await config.sessionDecisions.settleImplementationTodo(mobileCardId, op, implPayload, { sessions: config.schedulingSessions });
          recordAudit('ok');
          return jsonResponse(res, 200, { ...settledImpl, sourceDeviceId: device?.id });
        } catch (error) {
          recordAudit('failed');
          throw error;
        }
      }
      const rawChunks = [];
      let rawBytes = 0;
      const origIter = req[Symbol.asyncIterator]?.bind(req);
      if (origIter) {
        req[Symbol.asyncIterator] = async function* () {
          for await (const chunk of origIter()) {
            if (rawBytes <= 65536) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              rawChunks.push(buf);
              rawBytes += buf.length;
            }
            yield chunk;
          }
        };
      }
      const origEnd = res.end.bind(res);
      res.end = (chunk, ...rest) => {
        let outChunk = chunk;
        if (mobileAction === 'answer' && (res.statusCode === 200 || res.statusCode === 409) && (typeof chunk === 'string' || Buffer.isBuffer(chunk))) {
          try {
            const parsed = JSON.parse(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
            if (parsed && typeof parsed === 'object' && parsed.idempotent === true && !parsed.alreadyAnswered) {
              outChunk = JSON.stringify({ ...parsed, alreadyAnswered: true, message: '这张卡已经回答过了' });
            }
          } catch { /* 非 JSON 原样透传 */ }
        }
        if (res.statusCode === 200) {
          const op = mobileAction === 'authorize' ? 'answer' : mobileAction;
          let reqBody = {};
          if (rawChunks.length) {
            try { reqBody = JSON.parse(Buffer.concat(rawChunks).toString('utf8')) || {}; } catch { reqBody = {}; }
          }
          const payload = toMobileCardPayload(mobileAction, reqBody);
          if (op === 'answer' || op === 'resolve' || op === 'delegate') {
            config.sessionDecisions?.syncFromHubAction?.(config.schedulingSessions, mobileCardId, {
              action: op,
              choice: payload.choice,
              text: payload.text,
            });
          }
          Promise.resolve(config.cardRouting?.settleLinkedCards?.(mobileCardId, { action: op, payload }))
            .catch(() => {})
            .finally(() => origEnd(outChunk, ...rest));
          return res;
        }
        return origEnd(outChunk, ...rest);
      };
    }
    if (handleMobileWrite(req, res, url, {
      device,
      config,
      oneClickProbe: () => runOneClickProbe(config),
      startOneClickProbeJob: () => startOneClickProbeJob(config),
      oneClickProbeJob: () => oneClickJobs.get(config),
      annotateDesignSession: async session => {
        if (!session || (session.kind || 'scheduling') !== 'design') return session;
        const withConfirm = config.designConfirm ? config.designConfirm.annotate([session]) : [session];
        const withChallenge = await annotateDesignChallenges(config, withConfirm);
        return annotateDesignDispatches(config, withChallenge)[0] || session;
      },
    })) return true;
    // 推送 token 与通知偏好（Spec §3 冻结）：同一设备授权通道（x-device-token），只作用于调用设备自身。
    // POST/DELETE /api/mobile/push-token；GET/PUT /api/mobile/notify-prefs。
    if (url.pathname === '/api/mobile/push-token' || url.pathname === '/api/mobile/notify-prefs') {
      const deviceToken = req.headers['x-device-token'];
      const isPush = url.pathname === '/api/mobile/push-token';
      const origin = requestOrigin(req, config.publicHost);
      if (req.method === 'GET' && !isPush) return jsonResponse(res, 200, config.deviceAuth.getNotificationPrefs(deviceToken, { origin }));
      const write = isPush ? ['POST', 'DELETE'] : ['PUT'];
      if (!write.includes(req.method)) throw new RequestError(404, '没有这个控制台地址');
      if (req.headers['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '拒绝跨站请求');
      if (req.method === 'DELETE') return jsonResponse(res, 200, { device: config.deviceAuth.clearPushToken(deviceToken) });
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new RequestError(415, '内容必须是 JSON');
      const pushBody = await readJson(req);
      if (isPush) return jsonResponse(res, 200, { device: config.deviceAuth.setPushToken(deviceToken, pushBody, { origin }), ...harmonyPushStatusFields(config) });
      return jsonResponse(res, 200, config.deviceAuth.setNotificationPrefs(deviceToken, pushBody, { origin }));
    }
    if (req.method !== 'GET') throw new RequestError(404, '没有这个控制台地址');
    if (url.pathname === '/api/mobile/session') {
      return jsonResponse(res, 200, { device, apis: [...MOBILE_API_ALLOWLIST.keys()], secure: true, consoleName: config.consoleName || null, ...harmonyPushStatusFields(config) });
    }
    const dagDetail = /^\/api\/mobile\/api\/dag-runs\/([a-zA-Z0-9_-]+)$/.exec(url.pathname);
    if (dagDetail) return handleApi(config, req, res, new URL(`/api/dag-runs/${dagDetail[1]}`, 'http://localhost'));
    const archiveDetail = /^\/api\/mobile\/api\/session-archives\/([^/]+)$/.exec(url.pathname);
    if (archiveDetail) {
      let decodedId;
      try { decodedId = decodeURIComponent(archiveDetail[1]); }
      catch { throw new ArchiveError('会话存档不存在', { status: 404 }); }
      if (!isArchiveId(decodedId)) throw new ArchiveError('会话存档不存在', { status: 404 });
      return handleApi(config, req, res, new URL(`/api/session-archives/${decodedId}`, 'http://localhost'));
    }
    const relayMatch = url.pathname.match(/^\/api\/mobile\/api\/([^/]+)$/);
    if (relayMatch) {
      const target = MOBILE_API_ALLOWLIST.get(relayMatch[1]);
      if (!target) throw new RequestError(404, '该 API 不在移动端允许列表中');
      // 目标路径来自服务端常量；仅把网页历史分页的游标与归档按需 id 传给对应只读查询。
      const mapped = new URL(target, 'http://localhost');
      if (relayMatch[1] === 'state' && url.searchParams.has('before')) mapped.searchParams.set('before', url.searchParams.get('before'));
      if (['state', 'project-usage'].includes(relayMatch[1]) && url.searchParams.has('timeZone')) mapped.searchParams.set('timeZone', url.searchParams.get('timeZone'));
      if (relayMatch[1] === 'sessions' && url.searchParams.has('id')) mapped.searchParams.set('id', url.searchParams.get('id'));
      if (relayMatch[1] === 'session-archives') {
        if (url.searchParams.has('id')) mapped.searchParams.set('id', url.searchParams.get('id'));
        if (url.searchParams.get('full') === '1') mapped.searchParams.set('full', '1');
        else if (url.searchParams.get('summary') === '1' || req.headers['x-archive-summary'] === '1') mapped.searchParams.set('summary', '1');
      }
      if (relayMatch[1] === 'artifacts' && ['1', 'true'].includes(String(url.searchParams.get('includeFiles') || '').toLowerCase())) {
        mapped.searchParams.set('includeFiles', '1');
      }
      if (relayMatch[1] === 'plan-quota' && url.searchParams.get('refresh') === '1') mapped.searchParams.set('refresh', '1');
      return handleApi(config, req, res, mapped);
    }
    throw new RequestError(404, '没有这个控制台地址');
  }
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return false;
  checkWrite(req, config.publicHost);
  // 网页会话消息可带 base64 附件（单个 5MB、合计 30MB，base64 膨胀约 4/3），与 App 端
  // session-message（mobile-write.mjs）共用 MAX_ATTACHMENT_REQUEST_BYTES；其余写路由仍为 64KB。
  // 新建会话（POST /api/scheduling-sessions）也可随首轮带附件，同一上限。
  const messageBody = req.method === 'POST' && /^\/api\/scheduling-sessions(\/[^/]+\/messages)?$/.test(url.pathname);
  const body = await readJson(req, messageBody ? MAX_ATTACHMENT_REQUEST_BYTES : 65536);
  if (req.method === 'PUT' && url.pathname === '/api/session-closeout-setting') {
    const enabled = await saveSessionCloseoutSetting(config, body.enabled);
    return jsonResponse(res, 200, { enabled });
  }
  // 会话标准插件写边界（同源 + x-console-request + JSON，已由上方 checkWrite 校验）。
  if (url.pathname === '/api/session-plugins' || url.pathname.startsWith('/api/session-plugins/')) {
    if (!config.sessionPlugins) throw new RequestError(503, '会话插件通道不可用');
    if (req.method === 'POST' && url.pathname === '/api/session-plugins') {
      if (body && Object.prototype.hasOwnProperty.call(body, 'builtin')) {
        // 内置白名单安装：忽略浏览器传入的任何 command/args/env，只由服务端生成启动配置。
        if (body.builtin !== 'notebooklm') throw new RequestError(400, `不支持的内置插件：${String(body.builtin)}`);
        const input = buildBuiltinPluginInput('notebooklm', {
          notebooklmDataDir: config.notebooklmDataDir || config.pluginEnv?.NOTEBOOKLM_DATA_DIR || process.env.NOTEBOOKLM_DATA_DIR,
        });
        return jsonResponse(res, 201, { plugin: await config.sessionPlugins.addPlugin(input) });
      }
      return jsonResponse(res, 201, { plugin: await config.sessionPlugins.addPlugin(body) });
    }
    // 官方插件市场 billion-context 写边界（Spec §3）：install / settings / restart / uninstall。
    // 卸载必须在通用 DELETE /api/session-plugins/:id 之前匹配，否则会落到 removePlugin。
    if (req.method === 'POST' && url.pathname === '/api/session-plugins/billion-context/install') {
      return jsonResponse(res, 200, await config.sessionPlugins.installMarketplacePlugin('billion-context', body));
    }
    if (['PATCH', 'PUT'].includes(req.method) && url.pathname === '/api/session-plugins/billion-context/settings') {
      return jsonResponse(res, 200, await config.sessionPlugins.updateMarketplacePluginSettings('billion-context', body));
    }
    if (req.method === 'POST' && url.pathname === '/api/session-plugins/billion-context/restart') {
      return jsonResponse(res, 200, await config.sessionPlugins.restartMarketplacePlugin('billion-context'));
    }
    if (req.method === 'DELETE' && url.pathname === '/api/session-plugins/billion-context') {
      return jsonResponse(res, 200, await config.sessionPlugins.uninstallMarketplacePlugin('billion-context', body));
    }
    if (req.method === 'POST' && url.pathname === '/api/session-plugins/import-local') {
      return jsonResponse(res, 200, await config.sessionPlugins.importLocal({
        candidateKeys: Array.isArray(body.candidateKeys) ? body.candidateKeys : null,
        ids: Array.isArray(body.ids) ? body.ids : null,
      }));
    }
    let pluginMatch;
    if (req.method === 'PUT' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)$/))) {
      return jsonResponse(res, 200, { plugin: await config.sessionPlugins.updatePlugin(decodePluginId(pluginMatch[1]), body) });
    }
    if (req.method === 'DELETE' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)$/))) {
      return jsonResponse(res, 200, await config.sessionPlugins.removePlugin(decodePluginId(pluginMatch[1])));
    }
    if (req.method === 'POST' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)\/discover$/))) {
      return jsonResponse(res, 200, await config.sessionPlugins.discoverPlugin(decodePluginId(pluginMatch[1])));
    }
    if (req.method === 'POST' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)\/panel$/))) {
      const pluginId = decodePluginId(pluginMatch[1]);
      const loaded = await config.sessionPlugins.loadPanel(pluginId, { uri: body.uri ? String(body.uri) : null });
      const { frameUrl } = config.sessionPlugins.createPanelFrameTicket(pluginId, loaded);
      return jsonResponse(res, 200, { plugin: loaded.plugin, uri: loaded.uri, mimeType: loaded.mimeType, frameUrl, tools: loaded.tools });
    }
    if (req.method === 'POST' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)\/call$/))) {
      const result = await config.sessionPlugins.callTool(decodePluginId(pluginMatch[1]), { name: body.name, arguments: body.arguments ?? {} }, { panelOnly: true });
      return jsonResponse(res, 200, { result });
    }
    if (req.method === 'POST' && (pluginMatch = url.pathname.match(/^\/api\/session-plugins\/([^/]+)\/reconnect$/))) {
      return jsonResponse(res, 200, await config.sessionPlugins.reconnectPlugin(decodePluginId(pluginMatch[1])));
    }
  }
  // 管理后台「最大会话数」：校验通过才落盘（状态锁内原子替换 config.json），
  // 并即时更新运行中的会话管理器——只影响之后新建的会话，已在跑的会话不受影响。
  if (req.method === 'PUT' && url.pathname === '/api/session-limit') {
    const value = parseMaxSessionsInput(body.maxSessions);
    await saveMaxSessions(config, value);
    config.maxSessions = value;
    config.maxSessionsWarning = null;
    if (config.schedulingSessions) config.schedulingSessions.maxSessions = value;
    return jsonResponse(res, 200, sessionLimitPayload(config));
  }
  const continueMatch = req.method === 'POST' ? url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/continue$/) : null;
  if (continueMatch) return jsonResponse(res, 201, await continueArchivedSession(config, decodeURIComponent(continueMatch[1]), body.platform, body.tier));
  if (req.method === 'POST' && url.pathname === '/api/projects') {
    if (body?.retryWiring === true) {
      return jsonResponse(res, 200, await retryRegisteredProjectWiring(config, body));
    }
    // 根目录只信服务端配置，不接受请求指定；创建成功后写入显式项目登记表（含远端失败或规则接线失败但本地已保留的项目）。
    let createRules = [];
    try { createRules = (await readRuleOptionsAsync(config)).rules || []; } catch { createRules = []; }
    const options = { name: body.name, remoteName: body.remoteName, visibility: body.visibility, root: config.projectsRoot || DEFAULT_PROJECTS_ROOT, agentsMd: body.agentsMd === true, directDeploy: body.directDeploy === true, existingProjects: knownProjects(config, createRules).map(item => item.path), ...(config.projectCreateGh ? { gh: config.projectCreateGh } : {}) };
    try {
      const created = body.retryRemote === true ? await retryProjectRemote(options) : await createProject(options);
      if (config.root) {
        let rules = [];
        try { rules = (await readRuleOptionsAsync(config)).rules || []; } catch { rules = []; }
        await registerApprovedProjects(config, [created.path], { source: 'created', rules });
      }
      invalidateProjectDiscovery(config);
      await wireCreatedProjectRoutes(config, created);
      return jsonResponse(res, body.retryRemote === true ? 200 : 201, { project: { name: created.name, path: created.path }, remote: created.remote });
    } catch (error) {
      if (error instanceof ProjectCreateError && error.project?.path) {
        if (config.root) {
          let rules = [];
          try { rules = (await readRuleOptionsAsync(config)).rules || []; } catch { rules = []; }
          await registerApprovedProjects(config, [error.project.path], { source: 'created', rules }).catch(() => {});
        }
        invalidateProjectDiscovery(config);
      }
      throw error;
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/projects/import-candidates') {
    const keys = Object.keys(body || {});
    const rawKeys = keys.length === 1 && keys[0] === 'candidateKeys' ? body.candidateKeys : null;
    if (!Array.isArray(rawKeys) || !rawKeys.length || rawKeys.length > 200 || !rawKeys.every(k => typeof k === 'string' && k.trim())) {
      throw new RequestError(400, '只允许通过扫描出的 candidateKeys 勾选加入项目');
    }
    let rules = [];
    try { rules = (await readRuleOptionsAsync(config)).rules || []; } catch { rules = []; }
    const result = await registerApprovedProjects(projectRegistryConfig(config), rawKeys, { source: 'imported', onlyCandidateKeys: true, rules });
    const wiringFailed = await wireImportedProjectsBatch(config, result.added);
    invalidateProjectDiscovery(config);
    return jsonResponse(res, 200, {
      added: result.added.map(p => ({ id: p.path, name: p.name, path: p.path, source: p.source })),
      skipped: result.skipped,
      wiringFailed,
      projects: result.projects,
    });
  }
  if (req.method === 'POST' && url.pathname === '/api/projects/remove') {
    const allowed = new Set(['project', 'confirmActive']);
    if (!body || typeof body !== 'object' || Object.keys(body).some(k => !allowed.has(k))) {
      throw new RequestError(400, '移出请求参数不合法');
    }
    if (body.confirmActive !== undefined && typeof body.confirmActive !== 'boolean') {
      throw new RequestError(400, 'confirmActive 必须是布尔值');
    }
    const wanted = String(body.project || '').trim();
    if (!wanted) throw new RequestError(400, '缺少要移出的项目');
    let rules = [];
    try { rules = (await readRuleOptionsAsync(config)).rules || []; } catch { rules = []; }
    const projects = await ensureKnownProjects(config, rules);
    const target = projects.find(p => p.path === wanted || (p.aliases || []).includes(wanted)) || findProject(projects, wanted);
    if (!target) throw new RequestError(404, '该项目不在已登记项目列表中');
    const activityMap = await collectProjectActivityMap([target], config);
    const active = activityMap.get(target.path) || { activeDagRuns: 0, activeSessions: 0, activeSchedulingSessions: 0 };
    if ((active.activeDagRuns > 0 || active.activeSessions > 0) && body.confirmActive !== true) {
      return jsonResponse(res, 409, {
        error: '该项目当前仍有在途 DAG 或活跃会话；移出列表不会中断任务或删除任何文件，请确认后再移出',
        code: 'PROJECT_ACTIVE_CONFIRM_REQUIRED',
        requiresConfirm: true,
        project: { name: target.name, path: target.path },
        active,
      });
    }
    const outcome = await unregisterApprovedProject(projectRegistryConfig(config), target.path);
    invalidateProjectDiscovery(config);
    return jsonResponse(res, 200, { removed: outcome.removed, active, projects: outcome.projects });
  }
  const workerAction = url.pathname.match(/^\/api\/worker-sessions\/([^/]+)\/(cancel|finish)$/);
  if (req.method === 'POST' && (url.pathname === '/api/worker-sessions' || workerAction)) {
    // Workers are local processes, never a mobile/public proxy entry. Keep the normal Host/Origin/write checks above.
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !/^127\.0\.0\.1(?::\d+)?$/.test(req.headers.host || '') || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host']) throw new RequestError(403, 'worker sessions require direct loopback access');
    try {
      if (workerAction) return jsonResponse(res, 200, await config.workerRequests[workerAction[2]](decodeURIComponent(workerAction[1])));
      return jsonResponse(res, 201, await config.workerRequests.start(config, body));
    } catch (error) {
      if (error instanceof SchedulingSessionError) throw error;
      throw new RequestError(400, error.message);
    }
  }
  if (req.method === 'POST' && url.pathname === '/api/scheduling-sessions') {
    const project = String(body.project || '');
    const known = (await ensureKnownProjects(config, (await readRuleOptionsAsync(config)).rules || [])).find(item => item.path === project);
    if (!known) throw new RequestError(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
    // 创建流：首轮提示词必填，创建完成前会话不执行任何轮次。
    // design:newsession-default-normal kind 缺省恒为普通会话，不再按首句分类；显式 kind 视为用户手动选择，始终优先。
    const prompt = String(body.prompt ?? '').trim();
    if (!prompt) throw new RequestError(400, '请先输入首轮提示词，再创建会话');
    const explicit = body.kind === undefined || body.kind === null || body.kind === '' ? null : String(body.kind);
    if (explicit && !['normal', 'scheduling', 'design'].includes(explicit)) throw new RequestError(400, '会话类型必须是 normal、scheduling 或 design');
    const kind = explicit || 'normal';
    const platform = String(body.platform ?? '').trim() || null;
    const tier = normalizeExplicitTier(body.tier, kind);
    const attachments = Array.isArray(body.attachments) && body.attachments.length ? body.attachments : undefined;
    return jsonResponse(res, 201, await config.schedulingSessions.start({ kind, prompt, project: known.path, platform, ...(tier ? { tier } : {}), ...(kind !== 'scheduling' ? { ownerMessage: true } : {}), ...(attachments ? { attachments } : {}) }));
  }
  if (req.method === 'POST' && url.pathname === '/api/dag-runs') {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    const known = (await ensureKnownProjects(config, (await readRuleOptionsAsync(config)).rules || [])).find(item => item.path === path.resolve(String(body.project || '')));
    if (!known) throw new RequestError(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
    let createBody = body;
    if (!body.authorizationBasis) {
      const explicitSid = String(body.sessionId || '').trim();
      let boundSid = explicitSid || null;
      if (!boundSid && typeof config.schedulingSessions?.list === 'function') {
        const realOf = p => { try { return realpathSync(p); } catch { return path.resolve(String(p)); } };
        const target = realOf(known.path);
        const active = (await config.schedulingSessions.list() || []).filter(item =>
          item && (item.kind || 'scheduling') === 'scheduling'
          && !['closing', 'closed'].includes(item.status)
          && item.project && realOf(item.project) === target,
        );
        if (active.length === 1 && active[0].id) boundSid = String(active[0].id);
      }
      if (boundSid) {
        createBody = { ...body, authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', sessionId: boundSid, project: known.path } };
      }
    }
    const { status, body: result } = await createDagBounded(config, createBody, known.path);
    if (status >= 200 && status < 300) {
      wakeDagControllers(config, { reason: 'create', rootRunId: result?.runId || null });
    }
    return jsonResponse(res, status, result);
  }
  if (req.method === 'POST' && (dagMatch = url.pathname.match(new RegExp('^/api/dag-runs/([^/]+)/reconcile-delivery$')))) {
    if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !Array.isArray(body.deliveries) || !body.deliveries.length) throw new RequestError(400, '对账请求只允许非空 deliveries 数组');
    for (const delivery of body.deliveries) {
      if (!delivery || typeof delivery !== 'object') throw new RequestError(400, 'deliveries 项必须是对象');
      const keys = Object.keys(delivery).sort();
      const code = keys.length === 2 && keys[0] === 'nodeId' && keys[1] === 'prUrl' && new RegExp('^https://github\\.com/[^/]+/[^/]+/pull/\\d+$').test(String(delivery.prUrl || ''));
      const integration = keys.length === 2 && keys[0] === 'issueUrl' && keys[1] === 'nodeId' && new RegExp('^https://github\\.com/[^/]+/[^/]+/issues/\\d+$').test(String(delivery.issueUrl || ''));
      if (typeof delivery.nodeId !== 'string' || !delivery.nodeId.trim() || (!code && !integration)) throw new RequestError(400, 'deliveries 项只允许 nodeId 与精确 GitHub PR 或 Issue URL');
    }
    const manager = config._dagControllers;
    if (!manager || typeof manager.reconcileDelivery !== 'function') throw new RequestError(503, 'DAG 控制器尚未接线，不能执行外部交付对账');
    try { return jsonResponse(res, 200, await manager.reconcileDelivery(decodeURIComponent(dagMatch[1]), body)); }
    catch (error) { throw new RequestError(409, error?.message || '外部交付对账被拒绝'); }
  }
  if (req.method === 'POST' && (dagMatch = url.pathname.match(/^\/api\/dag-runs\/([^/]+)\/cancel$/))) {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    const runId = decodeURIComponent(dagMatch[1]);
    const result = config.dagService.cancel(runId);
    wakeDagControllers(config, { reason: 'cancel', rootRunId: runId });
    return jsonResponse(res, 200, result);
  }
  if (req.method === 'POST' && (dagMatch = url.pathname.match(/^\/api\/dag-runs\/([^/]+)\/revive$/))) {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    const runId = decodeURIComponent(dagMatch[1]);
    const nodeId = String(body.nodeId || '');
    const result = config.dagService.revive(runId, nodeId, body);
    wakeDagControllers(config, { reason: 'revive', rootRunId: runId, nodeId: nodeId || null });
    return jsonResponse(res, 200, result);
  }
  if (req.method === 'POST' && (dagMatch = url.pathname.match(/^\/api\/dag-runs\/([^/]+)\/slots\/([^/]+)\/slot-release$/))) {
    if (!config.dagService) throw new RequestError(503, 'DAG 通道不可用（未配置运行目录）');
    return jsonResponse(res, 200, await config.dagService.slotRelease(decodeURIComponent(dagMatch[1]), decodeURIComponent(dagMatch[2]), body));
  }
  if (req.method === 'POST' && ['/api/card-router/activate', '/api/card-router/rollback', '/api/card-router/publish'].includes(url.pathname)) {
    if (!config.cardRouting) throw new RequestError(503, '卡片路由不可用（未配置数据目录）');
    if (url.pathname.endsWith('/rollback')) return jsonResponse(res, 200, config.cardRouting.rollback());
    // 服务端发布入口（issue #97）：与 activate/rollback 同一 store 实例，评测→注册→persist，
    // 消除 CLI 与 server 跨进程双写竞态。复用 routing.publish 的评测门禁与幂等语义。
    if (url.pathname.endsWith('/publish')) {
      try { return jsonResponse(res, 200, await config.cardRouting.publish(body)); }
      catch (error) { if (error instanceof CardFilterError) throw new RequestError(error.code === 'SNAPSHOT_WRITE_FAILED' ? 500 : 400, error.message); throw error; }
    }
    if (typeof body.version !== 'string' || !body.version) throw new RequestError(400, '缺少版本号');
    try { return jsonResponse(res, 200, config.cardRouting.activate(body.version)); }
    catch (error) { if (error instanceof CardFilterError) throw new RequestError(error.code === 'VERSION_MISSING' ? 404 : 400, error.message); throw error; }
  }
  if (req.method === 'POST' && url.pathname === '/api/admin/service-restart') {
    const restart = serviceRestart(config, req);
    if (!restart) throw new RequestError(501, '当前平台不支持安全重启（仅 macOS launchd / Linux 用户 systemd）');
    const record = await restart.start({ target: String(body.target ?? ''), requestId: String(body.requestId ?? ''), force: body.force === true });
    return jsonResponse(res, record.phase === 'blocked' ? 409 : 202, publicRestart(record));
  }
  if (req.method === 'POST' && url.pathname === '/api/rules') return jsonResponse(res, 201, await saveRule(config, body, null));
  if (req.method === 'POST' && url.pathname === '/api/admin/platform-models/probe') {
    startOneClickProbeJob(config);
    return jsonResponse(res, 202, { status: 'running' });
  }
  if (req.method === 'GET' && url.pathname === '/api/admin/platform-models/probe') {
    const job = oneClickJobs.get(config);
    if (job?.run) return jsonResponse(res, 200, { status: 'running' });
    if (job?.error) return jsonResponse(res, 200, { status: 'failed', error: job.error });
    if (job?.result) return jsonResponse(res, 200, { status: 'done', result: job.result });
    throw new RequestError(409, '还没有探测结果，请先点「探测并生成建议」');
  }
  if (req.method === 'PUT' && url.pathname === '/api/admin/platform-models') {
    // DAG 分档规则只为控制台已发现的 Git 项目生成；事件类型由 dagEventType 统一计算（与派发方一致）。
    const dagProjects = (await ensureKnownProjects(config, (await readRuleOptionsAsync(config)).rules || [])).map(item => item.path);
    const saved = await applyPlatformModels(config, body, { check: config.platformCheck || defaultCheck, dagProjects });
    // 平台与模型改了，计费档位与执行者也可能变：让额度快照重新发现账号。余量问题绝不能影响保存。
    try { planQuota(config).reconcile(); } catch { /* 忽略 */ }
    return jsonResponse(res, 200, saved);
  }
  let match;
  // #1614：普通会话显式登记产物说明入口（严禁加入 /api/mobile/* 远端白名单）。
  // 严格校验本机回环 Host/Origin、x-console-request、活跃会话归属、3 层工作区安全路径边界、合法来源与 ≤32 字纯文本 label。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/artifacts\/register$/))) {
    const reqHost = String(req.headers.host || '').toLowerCase();
    const isLocalHost = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/.test(reqHost);
    const isLocalRemote = !req.socket?.remoteAddress
      || ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
    if (!isLocalHost || !isLocalRemote || req.headers['x-forwarded-for'] || req.headers['x-forwarded-host'] || req.headers.forwarded) {
      throw new RequestError(403, '仅允许本机控制台登记会话产物说明');
    }
    if (req.headers.origin && !originAllowed(req.headers.origin, req.headers.host, null)) {
      throw new RequestError(403, '拒绝跨站操作');
    }
    let sessionId;
    try { sessionId = decodeURIComponent(match[1]); }
    catch { throw new RequestError(400, '会话 ID 格式无效'); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, '请求体必须是 JSON 对象');
    if (body.sessionId !== undefined && String(body.sessionId) !== sessionId) {
      throw new RequestError(403, '拒绝跨会话登记产物说明');
    }
    const sessionsApi = config.schedulingSessions;
    const listed = typeof sessionsApi?.list === 'function' ? await sessionsApi.list() : [];
    const session = (Array.isArray(listed) ? listed : []).find(item => String(item?.id ?? '') === sessionId);
    if (!session) throw new RequestError(404, '调度会话不存在或已归档');
    if (['closed', 'closing'].includes(String(session.status || ''))) {
      throw new RequestError(409, '已关闭会话不允许登记产物说明');
    }
    const cwd = [session.cwd, session.project].find(dir => {
      if (typeof dir !== 'string' || !dir || !path.isAbsolute(dir)) return false;
      try { return statSync(dir).isDirectory(); } catch { return false; }
    });
    if (!cwd) throw new RequestError(400, '会话没有可用工作目录');
    const relPath = typeof body.path === 'string' ? body.path.trim() : '';
    if (!relPath) throw new RequestError(400, '缺少产物相对路径');
    const rawSource = body.source === undefined || body.source === null || body.source === '' ? 'session-explicit' : body.source;
    if (typeof rawSource !== 'string' || !EXPLICIT_SESSION_ARTIFACT_SOURCES.has(rawSource)) {
      throw new RequestError(400, '非法的产物登记来源');
    }
    let cleanLabel;
    try { cleanLabel = validateArtifactLabel(body.label); }
    catch (error) { throw new RequestError(400, error.message); }
    const registryRoot = sessionsApi?.runtimeRoot || config.root || null;
    if (!registryRoot) throw new RequestError(500, '缺少产物登记存储目录');
    try {
      const artifact = registerSessionArtifact({
        root: registryRoot,
        sessionId,
        cwd,
        path: relPath,
        label: cleanLabel,
        source: rawSource,
      });
      return jsonResponse(res, 200, { ok: true, artifact });
    } catch (error) {
      const msg = String(error?.message || error || '登记产物失败');
      if (/不存在/.test(msg)) throw new RequestError(404, msg);
      throw new RequestError(400, msg);
    }
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/queue\/clear$/))) return jsonResponse(res, 200, await config.schedulingSessions.clearQueued(decodeURIComponent(match[1])));
  if (req.method === 'PUT' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/))) return jsonResponse(res, 200, await config.schedulingSessions.updateQueued(decodeURIComponent(match[1]), decodeURIComponent(match[2]), String(body.text ?? '')));
  if (req.method === 'PUT' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/mission$/))) return jsonResponse(res, 200, await config.schedulingSessions.updateMission(decodeURIComponent(match[1]), body));
  // #1501：按已核验 PR/任务事实对账会话主线（服务端自动对账入口）。严格复用上面的写鉴权（checkWrite/Origin/JSON）。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/mission\/reconcile$/))) {
    if (!Array.isArray(body?.facts)) throw new RequestError(400, 'PR 对账事实必须是数组');
    const reconciled = config.schedulingSessions.reconcileMissionPrFacts(decodeURIComponent(match[1]), body.facts, { project: body.project ?? null, at: body.at ?? null });
    if (reconciled?.crossProject) throw new RequestError(403, '拒绝跨项目对账：事实归属项目与会话不一致');
    // G5：PR 巡检核实 MERGED 后经同一已核验事实入口定向通知 DAG 控制器，绝不外部改写 checkedAt 或绕过校验。
    notifyDagMergedPrFacts(config, body.facts);
    if (!reconciled?.targetSessionId) throw new RequestError(404, '没有可承接对账的会话');
    const view = config.schedulingSessions.list({ id: reconciled.targetSessionId })[0] || {};
    return jsonResponse(res, 200, { ...reconciled, mission: view.mission ?? null, missionReconciliation: view.missionReconciliation ?? null });
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/move$/))) return jsonResponse(res, 200, await config.schedulingSessions.moveQueued(decodeURIComponent(match[1]), decodeURIComponent(match[2]), String(body.direction || '')));
  if (req.method === 'DELETE' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/))) return jsonResponse(res, 200, await config.schedulingSessions.removeQueued(decodeURIComponent(match[1]), decodeURIComponent(match[2])));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/steer$/))) return jsonResponse(res, 200, await config.schedulingSessions.steerQueued(decodeURIComponent(match[1]), decodeURIComponent(match[2])));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/switch-platform$/))) {
    const tier = body.tier === undefined || body.tier === null || body.tier === '' ? undefined : body.tier;
    return jsonResponse(res, 200, await config.schedulingSessions.switchPlatform(decodeURIComponent(match[1]), { platform: body.platform == null || body.platform === '' ? null : String(body.platform), ...(tier !== undefined ? { tier } : {}) }));
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/close$/))) return jsonResponse(res, 200, await config.schedulingSessions.close(decodeURIComponent(match[1])));
  // 手动上下文压缩（Spec §2.3 / §3）：按 contextUsage.compactMode 走原生 /compact 或 billion-context 插件折叠。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/compact$/))) {
    return jsonResponse(res, 200, await config.schedulingSessions.compactSession(decodeURIComponent(match[1]), body));
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/permissions\/([^/]+)$/))) return jsonResponse(res, 200, config.schedulingSessions.answerPermission(decodeURIComponent(match[1]), decodeURIComponent(match[2]), String(body.choice || '')));
  // design:confirm-by-click 网页点设计稿确认卡：确认 / 需要修改，来源记 web。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/design-confirm$/))) return jsonResponse(res, 200, await designConfirmAction(config, decodeURIComponent(match[1]), body, { source: 'web' }));
  // design-challenge-button 网页/Mac 点「启动设计挑战」：仅在系统判断为绿色就绪时启动只读挑战，绝不写代码或自动放行。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/design-challenge$/))) {
    const expectedDigest = typeof body?.digest === 'string' && body.digest.trim()
      ? body.digest.trim()
      : (typeof body?.wishDigest === 'string' && body.wishDigest.trim() ? body.wishDigest.trim() : null);
    return jsonResponse(res, 201, await triggerDesignChallengeAction(config, decodeURIComponent(match[1]), { source: 'web', expectedDigest }));
  }
  // project-source-audit 总览发起后台源码优化体检与「待我处理」确认卡发布/批准/归档。
  if (req.method === 'POST' && url.pathname === '/api/source-audits') return jsonResponse(res, 201, await startSourceAuditAction(config, body, { source: 'overview-web' }));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/source-audits\/([^/]+)\/card$/))) return jsonResponse(res, 200, await publishSourceAuditCard(config, body?.card, decodeURIComponent(match[1])));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/source-audits\/([^/]+)\/decision$/))) {
    const { httpStatus = 200, ...payload } = await decideSourceAuditAction(config, decodeURIComponent(match[1]), body, { source: 'web' });
    return jsonResponse(res, httpStatus, payload);
  }
  // design:decision-pick-option 网页点决策卡：记录所选并回写会话，选后不可再改。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/decisions\/([^/]+)$/))) {
    const webSource = /openharmony|harmonyos/i.test(String(req.headers['user-agent'] || '')) ? 'harmony' : 'web';
    return jsonResponse(res, 200, await config.schedulingSessions.pickDecision(decodeURIComponent(match[1]), decodeURIComponent(match[2]), String(body.option ?? ''), { by: '主人', source: webSource, other: body.other === true }));
  }
  // design:upgrade-open-design / design:upgrade-stay 网页点「建议改开设计会话」卡：choice = design | stay，来源记 web。
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/upgrade$/))) return jsonResponse(res, 200, await config.schedulingSessions.upgradeSession(decodeURIComponent(match[1]), String(body.choice ?? ''), { by: '主人', source: 'web' }));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/approve-plan$/)))return jsonResponse(res, 200, await config.schedulingSessions.approvePlan(decodeURIComponent(match[1])));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/dispatch-plan$/))) return jsonResponse(res, 200, await dispatchDesignPlanAction(config, decodeURIComponent(match[1]), body, { source: 'web' }));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/scheduling-sessions\/([^/]+)\/messages$/))) return jsonResponse(res, 200, await config.schedulingSessions.send(decodeURIComponent(match[1]), body.text, { interrupt: body.interrupt === true, attachments: Array.isArray(body.attachments) ? body.attachments : [], ...(body.text ? { ownerMessage: true } : {}) }));
  if (req.method === 'PUT' && (match = url.pathname.match(/^\/api\/rules\/([^/]+)$/))) return jsonResponse(res, 200, await saveRule(config, body, decodeURIComponent(match[1])));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/rules\/([^/]+)\/(run|pause|resume)$/))) {
    const name = decodeURIComponent(match[1]); const action = match[2];
    const payload = action === 'run' ? { ...(body.subject ? { subject: String(body.subject) } : {}), ...(body.reason ? { reason: String(body.reason) } : {}) } : action === 'pause' ? { ...(body.reason ? { reason: String(body.reason) } : {}) } : {};
    return jsonResponse(res, 200, await hubRequest(config, `/v1/rules/${encodeURIComponent(name)}/${action}`, { method: 'POST', body: payload }));
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/runs\/([^/]+)\/cancel$/))) return jsonResponse(res, 200, await hubRequest(config, `/v1/runs/${idOf(match[1])}/cancel`, { method: 'POST', body: {} }));
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/cards\/([^/]+)\/(answer|resolve)$/))) {
    const id = idOf(match[1]); const action = match[2];
    const payload = action === 'answer' ? (body.choice !== undefined ? { choice: Number(body.choice) } : { text: String(body.text || '') }) : { reason: String(body.reason || '') };
    if (config.sessionDecisions?.isImplementationTodoId?.(id)) {
      return jsonResponse(res, 200, await config.sessionDecisions.settleImplementationTodo(id, action, payload, { sessions: config.schedulingSessions }));
    }
    // 先读状态再结案：已结案卡片可能从 /v1/state 的 cards 列表消失，lane 必须在结案前取到。
    // 读失败不拦回答（answer 本身才是用户动作），只把唤醒标记为 failed。
    // 只有注入了支持唤醒的会话管理器才查状态；生产由 createConsoleServer 自动装配，
    // 无 sessions 形参时 config.schedulingSessions 是新建的（同样带该方法），测试里传 null 即跳过整段。
    const canWake = action === 'answer' && typeof config.schedulingSessions?.notifyCardAnswered === 'function';
    let card = null; let stateFailed = false;
    if (canWake) {
      try {
        card = await readCardForWrite(config, id);
      } catch (error) {
        stateFailed = true;
        if (error?.code === 'USAGE_DB_UNREADABLE') console.error(`[cards] 本地库读取失败：${error.message}`);
      }
    }
    if (action === 'answer' && card && card.state !== 'open') {
      const routingFeedback = recordCardFeedback(config, id, 'direct-answer');
      return jsonResponse(res, 200, {
        id: card.id,
        state: card.state,
        answer: card.answer,
        choice: card.choice,
        idempotent: true,
        alreadyAnswered: true,
        message: '这张卡已经回答过了',
        schedulingWake: 'skipped',
        ...(routingFeedback ? { routingFeedback } : {}),
      });
    }
    let result;
    try {
      result = await hubRequest(config, `/v1/cards/${id}/${action}`, { method: 'POST', body: payload });
    } catch (error) {
      if (action === 'answer' && error instanceof HubError && error.status === 409) {
        const routingFeedback = recordCardFeedback(config, id, 'direct-answer');
        return jsonResponse(res, 200, {
          id,
          state: card?.state && card.state !== 'open' ? card.state : 'decided',
          answer: card?.answer,
          choice: card?.choice,
          idempotent: true,
          alreadyAnswered: true,
          message: '这张卡已经回答过了',
          schedulingWake: 'skipped',
          ...(routingFeedback ? { routingFeedback } : {}),
        });
      }
      throw error;
    }
    // 回答后唤醒卡片所在事项的调度会话：只有 answer 且 card.lane 对应一个活着的 Hub 会话才发事件；
    // 找不到会话/发送失败都不影响卡片已结案的事实。
    let schedulingWake = 'skipped';
    if (canWake) {
      if (stateFailed) schedulingWake = 'failed';
      else if (!card) schedulingWake = 'no-session';
      else {
        try {
          const answerText = payload.choice !== undefined
            ? String(card.options?.[payload.choice] ?? `选项 ${payload.choice}`)
            : String(payload.text || '');
          schedulingWake = await config.schedulingSessions.notifyCardAnswered({ card, answerText }) ? 'sent' : 'no-session';
        } catch { schedulingWake = 'failed'; }
      }
    }
    const routingFeedback = action === 'answer' ? recordCardFeedback(config, id, 'direct-answer') : undefined;
    await config.cardRouting?.settleLinkedCards?.(id, { action, payload });
    config.sessionDecisions?.syncFromHubAction?.(config.schedulingSessions, id, { action, choice: payload.choice, text: payload.text });
    return jsonResponse(res, 200, { ...result, schedulingWake, ...(routingFeedback ? { routingFeedback } : {}) });
  }
  if (req.method === 'POST' && (match = url.pathname.match(/^\/api\/cards\/([^/]+)\/delegate$/))) {
    const id = idOf(match[1]);
    if (config.sessionDecisions?.isImplementationTodoId?.(id)) {
      return jsonResponse(res, 200, await config.sessionDecisions.settleImplementationTodo(id, 'delegate', {}, { sessions: config.schedulingSessions }));
    }
    const card = await readCardForWrite(config, id);
    if (!card) throw new RequestError(404, '卡片不存在或已结案');
    const consoleDir = path.resolve(MODULE_DIR, '..');
    const delegated = await delegateOpenCard({
      card,
      store: config.cardDelegateStore,
      root: config.root || null,
      projectRoots: config.projectRoots,
      rulesFile: config.rulesFile || null,
      consoleDir,
      resolveProject: item => resolveDelegateProject(config.root || null, item, {
        projectRoots: config.projectRoots,
        rulesFile: config.rulesFile || null,
        consoleDir,
      }),
      postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
      resolveCard: (cardId, reason) => hubRequest(config, `/v1/cards/${cardId}/resolve`, { method: 'POST', body: { reason } }),
    });
    await config.cardRouting?.settleLinkedCards?.(id, { action: 'delegate' });
    config.sessionDecisions?.syncFromHubAction?.(config.schedulingSessions, id, { action: 'delegate' });
    return jsonResponse(res, 200, { ...delegated, routingFeedback: recordCardFeedback(config, id, 'manual-return') });
  }
  // 设备授权管理后台：与规则/会话写操作共用 checkWrite，不新增弱认证入口。
  if (url.pathname.startsWith('/api/devices')) {
    if (!config.deviceAuth) throw new RequestError(503, '设备授权通道不可用（未配置数据目录）');
    if ((req.method === 'POST' || req.method === 'PUT') && url.pathname === '/api/devices/vpn') {
      if (!config._vpnController) throw new RequestError(503, '应用级 VPN 控制器未初始化');
      if (typeof body.enabled !== 'boolean') throw new RequestError(400, '参数 enabled 必须是布尔值');
      const status = await config._vpnController.setEnabled({
        enabled: body.enabled,
        relayOrigin: body.relayOrigin,
      });
      return jsonResponse(res, 200, { ok: true, vpn: status });
    }
    if (req.method === 'POST' && url.pathname === '/api/devices/bindings') {
      const mode = body.mode ?? 'remote';
      if (mode === 'local') {
        if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
          || !/^(?:127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host || '')
          || req.headers['x-forwarded-for']
          || req.headers['x-forwarded-host']
          || req.headers.forwarded) {
          throw new RequestError(403, '本机连接需要直接访问回环地址');
        }
        const binding = config.deviceAuth.createBinding('admin');
        return jsonResponse(res, 201, { qrPayload: binding.qrPayload });
      }
      if (!['wifi', 'remote'].includes(mode)) throw new RequestError(400, '绑定方式无效');
      if (!config._vpnController) throw new RequestError(503, '设备绑定通道不可用');
      const created = await config._vpnController.createBinding({ mode });
      return jsonResponse(res, 201, created);
    }
    if (req.method === 'POST' && url.pathname === '/api/devices/bind') return jsonResponse(res, 201, config.deviceAuth.bindDevice(body));
    let deviceMatch;
    if (req.method === 'POST' && (deviceMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/revoke$/))) return jsonResponse(res, 200, config.deviceAuth.revokeDevice(decodeURIComponent(deviceMatch[1]), { type: 'admin', meta: revokeRequestMeta(req, 'admin-api') }));
    if (req.method === 'POST' && (deviceMatch = url.pathname.match(/^\/api\/devices\/([^/]+)\/rename$/))) return jsonResponse(res, 200, config.deviceAuth.renameDevice(decodeURIComponent(deviceMatch[1]), body.name, { type: 'admin' }));
  }
  return false;
}
// 人工处理结果记成路由学习样本；失败只记日志，不影响退回/回答主路径。
function recordCardFeedback(config, cardId, kind) {
  if (!config.cardRouting?.recordFeedback) return 'skipped';
  try { return config.cardRouting.recordFeedback(cardId, kind); }
  catch (error) { console.error(`[card-router] 反馈记录失败：${error.message}`); return 'failed'; }
}
// 空会话管理器：不暴露 notifyCardAnswered，唤醒分支自动跳过。
// 用于纯转发 API 测试：不装配真实管理器，也不触发 /v1/state 预读。
// #1501：审阅巡检按 GitHub/Hub 实核 PR 终态后，把已核验事实回灌对应会话主线对账。
// 严格边界：fact.session 存在则只落到那一条会话；无 session 仅有 project 时只遍历同项目会话（绝不跨项目）。
// 会话管理器在 createConsoleServer 里稍后才构造完成，故经 resolveSessions() 延迟取用；异常一律吞掉，审阅主链路不受影响。
// 导出以便接线回归测试直接驱动这段分派逻辑（与生产同一条代码路径）。
// G5：仅将已核验 MERGED PR 事实转发给 DAG 控制器定向核对活跃等待补丁；CLOSED/未核验一律忽略。
export function notifyDagMergedPrFacts(config, facts) {
  const manager = config?._dagControllers;
  if (!manager || typeof manager.notifyPrMerged !== 'function') return [];
  const list = Array.isArray(facts) ? facts : (facts ? [facts] : []);
  const results = [];
  for (const fact of list) {
    if (!fact || typeof fact !== 'object') continue;
    const state = String(fact.state ?? '').toUpperCase();
    const prNumber = Number(fact.number ?? fact.prNumber);
    if (state !== 'MERGED' || fact.verified !== true || !fact.repo || !Number.isSafeInteger(prNumber) || prNumber <= 0) continue;
    try {
      results.push(manager.notifyPrMerged({ repo: fact.repo, prNumber, state: 'MERGED', verified: true }));
    } catch { /* 定向核对通知异常不影响主线对账 */ }
  }
  return results;
}

export function createPrFactsReconciler(resolveSessions, { onMergedPr = null } = {}) {
  // 路径规范化必须容忍虚拟路径/已删目录：realpathSync 会抛 ENOENT，若直接冒泡会被下面的
  // catch 吞掉整轮对账（漏对账）。取不到真实路径时退回 path.resolve 做字面比对。
  const norm = p => { try { return realpathSync.native(p); } catch { return path.resolve(p); } };
  return fact => {
    try {
      if (!fact || typeof fact !== 'object') return;
      const sessions = typeof resolveSessions === 'function' ? resolveSessions() : null;
      if (sessions && typeof sessions.reconcileMissionPrFacts === 'function') {
        if (fact.session) {
          sessions.reconcileMissionPrFacts(fact.session, [fact], { project: fact.project ?? null });
        } else if (fact.project) {
          const targetPath = norm(fact.project);
          for (const view of (typeof sessions.list === 'function' ? sessions.list() : [])) {
            if (view?.project && norm(view.project) === targetPath) {
              sessions.reconcileMissionPrFacts(view.id, [fact], { project: fact.project });
            }
          }
        }
      }
      if (typeof onMergedPr === 'function'
        && String(fact.state ?? '').toUpperCase() === 'MERGED'
        && fact.verified === true) {
        onMergedPr(fact);
      }
    } catch { /* 对账失败只弃本轮事实，审阅链照常 */ }
  };
}

const NULL_SESSIONS = {
  async list() { return []; },
  async listArchived() { return { sessions: [] }; },
};

// design:confirm-by-word 口头确认：主人在设计会话里明确说「确认设计稿」，与点卡等效。
// 只在设计会话、非打断、整句是明确确认句式、且卡片待确认/已失效时记录；其余按普通消息发送。
const SPOKEN_WRAPPED = Symbol.for('autoloop.designConfirm.spoken');
function wrapSpokenConfirm(sessions, service) {
  if (sessions && typeof sessions === 'object' && service && !sessions.designConfirm) sessions.designConfirm = service;
  if (!sessions || typeof sessions.send !== 'function' || typeof sessions.list !== 'function' || sessions[SPOKEN_WRAPPED]) return;
  const send = sessions.send.bind(sessions);
  sessions.send = async (id, text, options = {}) => {
    if (!options?.interrupt && isSpokenConfirm(text)) {
      try {
        const session = (await sessions.list()).find(item => item?.id === id);
        if (session && service.spoken(session, text)) return send(id, `${String(text)}\n\n【设计稿已确认】主人口头确认了设计稿，已记录确认人与设计稿摘要；之后设计稿有改动，这次确认会作废并需要主人重新确认。`, options);
      } catch { /* 记录失败按普通消息发送 */ }
    }
    return send(id, text, options);
  };
  Object.defineProperty(sessions, SPOKEN_WRAPPED, { value: true });
}

const SPOKEN_AUDIT_WRAPPED = Symbol.for('autoloop.sourceAudit.spoken');
function wrapSpokenSourceAudit(sessions, configRef) {
  if (!sessions || typeof sessions.send !== 'function' || typeof sessions.list !== 'function' || sessions[SPOKEN_AUDIT_WRAPPED]) return;
  const send = sessions.send.bind(sessions);
  sessions.send = async (id, text, options = {}) => {
    if (!options?.interrupt && isSpokenSourceAuditTrigger(text)) {
      try {
        const session = (await sessions.list()).find(item => item?.id === id);
        const project = session?.project || session?.cwd;
        if (session && project) {
          const directions = extractSpokenAuditDirections(text);
          const started = await startSourceAuditAction(configRef.current, {
            project,
            directions,
            note: redactOptText(String(text || '').trim(), 500),
            sessionId: session.id,
            triggerSource: 'session-verbal',
          }, { source: 'session-verbal' });
          const dirText = directions.map(d => SOURCE_AUDIT_DIRECTIONS[d] || d).join('、');
          return send(id, `${String(text)}\n\n【已转入项目级后台源码优化体检】已启动后台只读体检（${started.audit.id}，方向：${dirText}），进度直显于「总览 › 项目任务进度」；筛出高价值存活项将发「待我处理」确认卡，无高价值发现将静默归档。`, options);
        }
      } catch { /* 启动失败按普通消息发送 */ }
    }
    return send(id, text, options);
  };
  Object.defineProperty(sessions, SPOKEN_AUDIT_WRAPPED, { value: true });
}

function createConsoleVpnController(configRef) {
  let enabled = false;
  let relayOrigin = null;
  let appVpnHost = null;
  let wifiPairManager = null;
  let initialized = false;

  function resolveRelayPolicy() {
    const cfg = configRef.current || {};
    const configuredRaw = cfg.appVpn?.relayOrigin ?? cfg.vpnRelayOrigin ?? null;
    if (configuredRaw !== null && configuredRaw !== undefined && configuredRaw !== '') {
      try {
        const normalized = normalizeVpnRelayOrigin(configuredRaw, { allowLoopback: true });
        if (normalized === OFFICIAL_VPN_RELAY_ORIGIN || isLoopbackVpnRelayOrigin(normalized)) {
          return { fixedOrigin: normalized, allowLoopbackOverride: false };
        }
      } catch { /* 非法或非官方外部配置忽略，回落固定官方地址 */ }
      return { fixedOrigin: OFFICIAL_VPN_RELAY_ORIGIN, allowLoopbackOverride: false };
    }
    if (cfg.wifiPair?.allowLoopback === true) {
      return { fixedOrigin: null, allowLoopbackOverride: true };
    }
    return { fixedOrigin: OFFICIAL_VPN_RELAY_ORIGIN, allowLoopbackOverride: false };
  }

  const settingsPath = () => {
    const root = configRef.current?.root;
    return root ? path.join(root, 'app-vpn.json') : null;
  };

  function loadPersisted() {
    const cfg = configRef.current || {};
    const policy = resolveRelayPolicy();
    initialized = true;
    relayOrigin = policy.fixedOrigin;
    if (cfg.appVpn?.enabled === true) enabled = true;
    const file = settingsPath();
    if (file && existsSync(file)) {
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (typeof parsed?.enabled === 'boolean') enabled = parsed.enabled;
        if (policy.allowLoopbackOverride
          && typeof parsed?.relayOrigin === 'string' && parsed.relayOrigin.trim()) {
          const saved = normalizeVpnRelayOrigin(parsed.relayOrigin, { allowLoopback: true });
          if (saved === OFFICIAL_VPN_RELAY_ORIGIN || isLoopbackVpnRelayOrigin(saved)) {
            relayOrigin = saved;
          }
        }
      } catch { /* 损坏配置保持默认关闭，fail-closed */ }
    }
  }

  function persistSettings() {
    const file = settingsPath();
    if (!file) return;
    try {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, `${JSON.stringify({ enabled, relayOrigin }, null, 2)}\n`, { mode: 0o600 });
      renameSync(tmp, file);
    } catch { /* ignore */ }
  }

  function ensureWifiPair() {
    const cfg = configRef.current;
    if (!wifiPairManager && cfg?.deviceAuth) {
      wifiPairManager = createWifiPairManager({
        deviceAuth: cfg.deviceAuth,
        ...(cfg.wifiPair && typeof cfg.wifiPair === 'object' ? cfg.wifiPair : {}),
      });
    }
    return wifiPairManager;
  }

  async function startHostIfReady() {
    const cfg = configRef.current;
    if (!enabled || !cfg) return;
    const keyFile = cfg.appVpn?.keyFile || null;
    if (!cfg.root && !keyFile) {
      throw new RequestError(503, '官方免域名通道需要配置控制台运行目录（AGENT_AUTOLOOP_HOME）');
    }
    const consolePort = Number(cfg.port);
    if (!Number.isInteger(consolePort) || consolePort <= 0) return;

    if (appVpnHost) {
      await appVpnHost.stop();
      appVpnHost = null;
    }
    const createHost = typeof cfg.appVpn?.createHost === 'function' ? cfg.appVpn.createHost : createAppVpnHost;
    appVpnHost = createHost({
      root: cfg.root,
      keyFile,
      consolePort,
      deviceAuth: cfg.deviceAuth,
      relayOrigin,
      enableLanBridge: cfg.appVpn?.enableLanBridge ?? true,
      lanBindHost: cfg.appVpn?.lanBindHost || '0.0.0.0',
      lanPort: cfg.appVpn?.lanPort || 0,
      ...(cfg.appVpn?.directEndpoints ? { directEndpoints: cfg.appVpn.directEndpoints } : {}),
    });
    await appVpnHost.start();
  }

  function getStatus() {
    const cfg = configRef.current;
    const policy = resolveRelayPolicy();
    const effectiveRelayOrigin = initialized ? (relayOrigin || null) : (policy.fixedOrigin || null);
    const available = Boolean(cfg?.root || cfg?.appVpn?.keyFile);
    const hostStatus = appVpnHost?.getStatus?.() || null;
    const wifiStatus = wifiPairManager?.getStatus?.() || {
      active: false,
      listeningPorts: 0,
      tcpPort: null,
      udpPort: null,
      bindingId: null,
      expiresAt: null,
    };
    return {
      enabled,
      available,
      running: Boolean(hostStatus?.running),
      peerId: hostStatus?.peerId || null,
      consoleId: hostStatus?.consoleId || null,
      hostPubKeyFp: hostStatus?.hostPubKeyFp || null,
      relayOrigin: effectiveRelayOrigin,
      relayFixed: Boolean(policy.fixedOrigin),
      relayConnected: Boolean(hostStatus?.relayConnected),
      lanOrigin: hostStatus?.lanOrigin || null,
      bindScheme: 'autoloop://bind',
      wifiPair: wifiStatus,
    };
  }

  return {
    onListening() {
      loadPersisted();
      if (enabled) {
        startHostIfReady().catch(err => {
          console.error(`[console] 启动官方应用级 VPN 通道失败：${err.message}`);
        });
      }
    },
    async setEnabled({ enabled: nextEnabled, relayOrigin: nextRelay } = {}) {
      const policy = resolveRelayPolicy();
      if (!initialized) {
        initialized = true;
        relayOrigin = policy.fixedOrigin;
      }
      let resolvedRelay;
      try {
        resolvedRelay = resolveFixedVpnRelayOrigin(nextRelay, {
          fixedOrigin: policy.fixedOrigin,
          allowLoopbackOverride: policy.allowLoopbackOverride,
          fallbackOrigin: relayOrigin,
        });
      } catch (err) {
        throw new RequestError(400, err.message);
      }
      const prevEnabled = enabled;
      const prevRelay = relayOrigin;
      relayOrigin = resolvedRelay;
      enabled = Boolean(nextEnabled);
      try {
        if (enabled) {
          await startHostIfReady();
        } else {
          if (wifiPairManager) await wifiPairManager.closeWindow();
          if (appVpnHost) {
            await appVpnHost.stop();
            appVpnHost = null;
          }
        }
      } catch (err) {
        enabled = prevEnabled;
        relayOrigin = prevRelay;
        throw err;
      }
      persistSettings();
      return getStatus();
    },
    async createBinding({ mode }) {
      const cfg = configRef.current;
      if (!enabled) throw new RequestError(503, '请先开启设备连接通道');
      if (!appVpnHost) await startHostIfReady();
      if (!appVpnHost) throw new RequestError(503, '设备连接通道未就绪');
      const hostStatus = appVpnHost.getStatus();
      if (mode === 'remote' && (!relayOrigin || !hostStatus.relayConnected)) {
        throw new RequestError(503, '新服务中转未连接，请检查通道状态后重试');
      }
      if (mode === 'remote' && wifiPairManager) await wifiPairManager.closeWindow();
      const binding = appVpnHost.createThreeWayBinding('admin');
      const wifi = ensureWifiPair();
      let wifiStatus = null;
      if (wifi && mode === 'wifi') {
        const baseWindowOpts = {
          bindingId: binding.bindingId,
          consoleId: hostStatus.consoleId,
          consoleName: cfg.consoleName || null,
          peerId: hostStatus.peerId,
          hostPubKeyFp: hostStatus.hostPubKeyFp,
          lanOrigin: hostStatus.lanOrigin,
          vpnRoute: relayOrigin || null,
          issueVpnTicket: opts => appVpnHost.issueTicket(opts),
        };
        const preferredUdpPort = cfg.wifiPair?.udpPort ?? 41761;
        try {
          wifiStatus = await wifi.openWindow({ ...baseWindowOpts, udpPort: preferredUdpPort });
        } catch (err) {
          if (err?.code === 'EADDRINUSE' && preferredUdpPort !== 0) {
            throw new RequestError(503, `同网发现端口 ${preferredUdpPort} 已被占用，请关闭占用该端口的程序后重试`);
          } else {
            throw err;
          }
        }
      }
      const visibleBinding = mode === 'wifi'
        ? { bindingId: binding.bindingId, pairCode: binding.pairCode, expiresAt: binding.expiresAt }
        : { bindingId: binding.bindingId, qrPayload: binding.qrPayload, backupCode: binding.backupCode, expiresAt: binding.expiresAt };
      return {
        ...visibleBinding,
        peerId: hostStatus.peerId,
        consoleId: hostStatus.consoleId,
        hostPubKeyFp: hostStatus.hostPubKeyFp,
        lanOrigin: hostStatus.lanOrigin,
        vpnRoute: relayOrigin || null,
        wifiPair: wifiStatus,
      };
    },
    enrichMobileBindResult(bound, bindBody = {}) {
      const cfg = configRef.current;
      if (!enabled || !appVpnHost) {
        return { ...bound, consoleName: cfg?.consoleName || null };
      }
      const hostStatus = appVpnHost.getStatus();
      const installId = typeof bindBody?.deviceInstallId === 'string' && bindBody.deviceInstallId.trim()
        ? bindBody.deviceInstallId.trim()
        : null;
      const vpnTicket = installId
        ? appVpnHost.issueTicket({
            deviceToken: bound.deviceToken,
            deviceId: bound.device?.id || null,
            deviceInstallId: installId,
          })
        : null;
      return {
        ...bound,
        consoleName: cfg?.consoleName || null,
        peerId: hostStatus.peerId,
        consoleId: hostStatus.consoleId,
        hostPubKeyFp: hostStatus.hostPubKeyFp,
        lanOrigin: hostStatus.lanOrigin || null,
        vpnRoute: relayOrigin || null,
        ...(vpnTicket ? { vpnTicket } : {}),
      };
    },
    getStatus,
    dispose() {
      const wm = wifiPairManager;
      const host = appVpnHost;
      wifiPairManager = null;
      appVpnHost = null;
      void wm?.dispose?.();
      void host?.stop?.();
    },
  };
}

// 反向代理（cloudflared/nginx）与三端会复用空闲连接：Node 默认 5s 过短，代理复用半关闭连接时易触发 connection reset。
// 75s 对齐 nginx 默认 keepalive_timeout；headersTimeout 须大于 keepAliveTimeout（Node 要求），空闲连接仍按上限回收。
export const SERVER_KEEP_ALIVE_TIMEOUT_MS = 75_000;
export const SERVER_HEADERS_TIMEOUT_MS = 80_000;

export function createConsoleServer(config, schedulingSessions) {
  const originalConfig = config;
  const configRef = { current: null };
  const sessionPlugins = config.sessionPlugins === false ? null : (config.sessionPlugins || createSessionPluginService({
    root: config.root || null,
    ...(config.pluginScanHome ? { home: config.pluginScanHome } : {}),
    ...(config.pluginScanCodexHome ? { codexHome: config.pluginScanCodexHome } : {}),
    ...(config.pluginEnv ? { env: config.pluginEnv } : {}),
    ...(config.ownerKey ? { secretValues: [config.ownerKey] } : {}),
  }));
  // schedulingSessions === false 为显式关闭会话：用 NULL_SESSIONS，不装配真实管理器。
  // undefined/null 走默认装配；其余对象按注入件使用。
  if (schedulingSessions === false) schedulingSessions = NULL_SESSIONS;
  else if (!schedulingSessions) {
    const writableDir = config.root ? path.join(config.root, 'scripts') : null;
    let allowedDir = writableDir;
    if (allowedDir) {
      try { mkdirSync(allowedDir, { recursive: true }); }
      catch (error) { console.error(`[console] 脚本目录 ${allowedDir} 创建失败，会话按只读处理：${error.message}`); allowedDir = null; }
    }
    // #1501 / G5：已核验 PR 事实回灌会话主线，并将已核验 MERGED 事实定向通知 DAG 控制器。
    const reconcilePrFacts = createPrFactsReconciler(() => schedulingSessions, {
      onMergedPr: fact => notifyDagMergedPrFacts(configRef.current, [fact]),
    });
    schedulingSessions = new SchedulingSessionManager({ maxSessions: config.maxSessions, workerCapacity: config.workerCapacity, writableDir: allowedDir, archiveRoot: config.root, hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: config }), sessionLaunch: (kind, platform, options) => sessionLaunch(config, kind, platform, options), sessionPlugins, reviewDispatch: config.reviewDispatch !== undefined ? config.reviewDispatch : (config.root && config.hubUrl ? createConsoleReviewDispatch(config, { reconcilePrFacts }) : false) });
  }
  // 设计稿确认卡服务（设计稿 ⑥）：状态存在会话旁车；口头确认挂在会话 send 上，网页与 App 的会话消息同一入口。
  const designConfirm = config.designConfirm || createDesignConfirmService({ root: config.root || null });
  wrapSpokenConfirm(schedulingSessions, designConfirm);
  const dagService = config.dagService || (config.root ? createDagService({ root: config.root, storeDirectory: path.join(config.root, 'dag-runs') }) : null);
  // 退回记录落盘：重启后「待代理决策」列表不丢；无运行目录退回内存 store（退回行为不变）。
  const cardDelegateStore = config.cardDelegateStore || createCardDelegateStore({ file: config.root ? path.join(config.root, 'card-delegates.json') : null });
  const deviceAuth = config.deviceAuth || createDeviceStore({ file: config.root ? path.join(config.root, 'device-auth.json') : null });
  const whisperTranscriber = config.whisperTranscriber || createWhisperTranscriber(config.whisper || {});
  const dagEnrichCache = config.dagEnrichCache || createDagEnrichCache({ ttlMs: config.dagEnrichCacheMs ?? DAG_ENRICH_CACHE_MS, now: config.dagEnrichNow });
  const dagHubRunCache = config.dagHubRunCache || createDagHubRunCache({ now: config.dagEnrichNow });
  const pollProjectionCache = config.pollProjectionCache || createProjectionCache({ maxEntries: config.pollCacheMaxEntries ?? 128, now: config.dagEnrichNow });
  const hubSnapshotEnabled = config.hubSnapshot !== false && process.env.HUB_SNAPSHOT_ENABLED !== '0';
  const hubSnapshot = !hubSnapshotEnabled ? null : (config.hubSnapshot || createHubSnapshot({ config, intervalMs: config.hubSnapshotIntervalMs }));
  const hubCardReaders = config.hubCardReaders || (config.root ? createHubCardReaders(config.root, { rulesFile: config.rulesFile }) : null);
  let hubSnapshotPrecomputed = null;
  hubSnapshot?.onTick(async view => {
    if (!view?.state) return;
    const runtimeConfig = configRef.current || { ...config, schedulingSessions, dagService, usageProjector };
    const ledgerSig = usageLedgerSignature(runtimeConfig.root);
    const overview = await computeTodayOverview({ config: runtimeConfig, state: view.state, noModelAgents: await cachedNoModelAgents(runtimeConfig) });
    hubSnapshotPrecomputed = {
      seq: view.state.seq,
      fetchedAt: view.fetchedAt,
      dayKey: settlementDayKey(overview.now, overview.timeZone),
      ledgerSig,
      value: {
        ...await withCapacityStatus(withTodayTotals(view.state, overview), { ...runtimeConfig, dagService }),
        ...(overview.spending ? { spending: overview.spending } : {}),
        runs: overview.frontRuns,
      },
    };
  });
  wrapSpokenSourceAudit(schedulingSessions, configRef);
  const sessionDecisions = config.sessionDecisions || createSessionDecisionService({
    root: config.root || null,
    answerHubCard: (cardId, body) => hubRequest(configRef.current || config, `/v1/cards/${cardId}/answer`, { method: 'POST', body }),
    postEvent: event => hubRequest(configRef.current || config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
  });
  if (schedulingSessions !== NULL_SESSIONS) {
    wrapSessionDecisions(schedulingSessions, {
      service: sessionDecisions,
      getOpenHubCards: () => readLocalOpenHubCards(configRef.current),
      ErrorClass: SchedulingSessionError,
    });
  }
  const usageProjector = config.usageProjector || (config.root ? createUsageProjector(config.root) : null);
  const archiveUsageProjector = config.archiveUsageProjector || (config.root ? createUsageProjector(config.root) : null);
  const notebooklmDelivery = config.notebooklmJobDelivery === false ? null : (config.notebooklmJobDelivery || createNotebooklmJobDelivery({
    sessionPlugins,
    schedulingSessions,
    intervalMs: config.notebooklmDeliveryIntervalMs || 5000,
  }));
  notebooklmDelivery?.start();
  const baseConfig = { ...config, sessionPlugins, notebooklmDelivery, designConfirm, sessionDecisions, workerRequests: new ConsoleWorkerRequests(schedulingSessions), whisperTranscriber, schedulingSessions, dagService, cardDelegateStore, deviceAuth, dagEnrichCache, dagHubRunCache, pollProjectionCache, usageProjector, archiveUsageProjector, hubSnapshot, hubCardReaders, hubSnapshotPrecomputed: () => hubSnapshotPrecomputed };
  const cardRouting = config.cardRouting === false ? null : (config.cardRouting || getCardRouting(baseConfig));
  const vpnController = createConsoleVpnController(configRef);
  config = { ...baseConfig, cardRouting, _vpnController: vpnController, hubCardReadKey: Symbol() };
  configRef.current = config;
  const server = http.createServer(async (req, res) => {
    if (req.headers['x-app-vpn-forward'] !== undefined) {
      if (!validateAppVpnForwardPath(req.url || '')) {
        return jsonResponse(res, 403, {
          error: '应用级 VPN 回环转发仅允许访问 /api/mobile/* 设备接口，严禁访问管理后台',
          code: 'APP_VPN_FORBIDDEN_PATH',
        });
      }
    }
    const url = new URL(req.url, 'http://localhost');
    const host = req.headers.host?.split(':')[0]?.toLowerCase();
    const isPublicHost = Boolean(config.publicHost) && req.headers.host?.toLowerCase() === config.publicHost;
    if (!isPublicHost && !['127.0.0.1', 'localhost'].includes(host)) return jsonResponse(res, 403, { error: '控制台只接受本机地址' });
    const isWrite = req.method !== 'GET' && req.method !== 'HEAD';
    if (isWrite) {
      pollProjectionCache.invalidate();
      const invalidateOnDone = () => pollProjectionCache.invalidate();
      if (typeof res.once === 'function') {
        res.once('finish', () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            // Leave old reads counted until they settle, but never share them after a write.
            ruleReadEpoch++;
            config.hubCardReadKey = Symbol();
          }
        });
        res.once('finish', invalidateOnDone);
        res.once('close', invalidateOnDone);
      } else if (typeof res.end === 'function') {
        const origEnd = res.end;
        res.end = function (...args) {
          try { return origEnd.apply(this, args); }
          finally { invalidateOnDone(); }
        };
      }
    }
    try { if (url.pathname.startsWith('/api/') && await handleApi(config, req, res, url) !== false) return; }
    catch (error) {
      const status = error instanceof RequestError || error instanceof RuleError || error instanceof PlatformModelsError || error instanceof SchedulingSessionError || error instanceof DecisionCardError || error instanceof ArchiveError || error instanceof DagServiceError || error instanceof CardDelegateError || error instanceof DeviceAuthError || error instanceof ProjectCreateError || error instanceof ConfigWriteError || error instanceof RestartError || error instanceof SessionPluginError || error instanceof SessionContextError || error instanceof ApprovedProjectsError ? error.status || 400 : error instanceof HubError && error.status < 500 ? error.status : 502;
      return jsonResponse(res, status, { error: error.message, ...(error instanceof DagServiceError && error.code ? { code: error.code } : {}), ...(error instanceof DagServiceError && error.details?.designHandoff ? { designHandoff: error.details.designHandoff } : {}), ...(error instanceof SessionPluginError && error.code ? { code: error.code } : {}), ...(error instanceof SessionContextError && error.code ? { code: error.code } : {}), ...(error instanceof ApprovedProjectsError && error.code ? { code: error.code } : {}), ...(error instanceof RestartError && error.operationId ? { operationId: error.operationId } : {}), ...(error instanceof SchedulingSessionError && error.conflict ? { conflict: error.conflict } : {}), ...(error instanceof ProjectCreateError ? { kind: error.kind, code: error.code, retryable: error.retryable, ...(error.project ? { project: error.project } : {}), ...(error.remote !== undefined ? { remote: error.remote } : {}) } : {}) });
    } finally {
      if (isWrite) pollProjectionCache.invalidate();
    }
    const asset = FILES.get(url.pathname);
    if (asset && req.method === 'GET') {
      try { const file = path.join(PUBLIC, asset[0]); const body = await readSingleFlight(file, () => readFile(file)); res.writeHead(200, { ...securityHeaders(), 'content-type': asset[1] }); return res.end(body); }
      catch (error) { return jsonResponse(res, error instanceof RequestError ? error.status : 404, { error: error instanceof RequestError ? error.message : '控制台资源尚未安装' }); }
    }
    // A+ 产物预览兑换：一次性票据 → HTML 流（iframe src 带不了设备头，票据在写路由里设备鉴权换发）。
    if (url.pathname === '/mobile/preview' && req.method === 'GET') {
      // 本分支在 handleApi 的 try/catch 之外：签发后文件被 worker 改名/删除等任何异常都必须就地返回，
      // 绝不能让 unhandledRejection 击落整个控制台进程（Node 24 默认直接退出，P2 修复）。
      try {
        const entry = redeemPreviewTicket(url.searchParams.get('ticket'));
        if (!entry) return sendPreviewFailure(req, res, 404, '预览凭证无效或已过期，请重试');
        if (isSvgPreviewBlocked(entry.path)) return sendPreviewFailure(req, res, 400, 'SVG 仅支持按图片预览，不能作为 HTML 执行');
        const file = await readSessionHtmlPreview(config.schedulingSessions, entry.id, entry.path, { maxBytes: MAX_HTML_PREVIEW_BYTES });
        return sendPreviewHtml(res, file.content);
      } catch (error) {
        if (error?.status === 413 || error?.code === 'PREVIEW_TOO_LARGE') {
          return sendPreviewFailure(req, res, 413, '该 HTML 文件超过 20MB 在线预览上限，请下载后查看');
        }
        const status = Number.isInteger(error?.status) && error.status >= 400 && error.status < 500 ? error.status : 404;
        return sendPreviewFailure(req, res, status, '预览内容不可用，请重试');
      }
    }
    const mobileAsset = MOBILE_FILES.get(url.pathname);
    if (mobileAsset && req.method === 'GET') {
      try {
        const file = path.join(MOBILE, mobileAsset[0]);
        return await sendMobileAsset(res, url, await readSingleFlight(file, () => readFile(file)), mobileAsset[1]);
      } catch (error) { return jsonResponse(res, error instanceof RequestError ? error.status : 404, { error: error instanceof RequestError ? error.message : '移动端资源尚未安装' }); }
    }
    if (req.method === 'GET') {
      try {
        const resolved = await readSingleFlight(`mobile:${url.pathname}`, () => resolveMobileAsset(url.pathname));
        if (resolved) return await sendMobileAsset(res, url, resolved.body, resolved.type);
      } catch (error) {
        return jsonResponse(res, error instanceof RequestError ? error.status : 404, { error: error instanceof RequestError ? error.message : '移动端资源尚未安装' });
      }
    }
    return jsonResponse(res, 404, { error: '没有这个控制台地址' });
  });
  server.keepAliveTimeout = SERVER_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = SERVER_HEADERS_TIMEOUT_MS;
  server.on('listening', () => {
    const address = server.address();
    if (address && typeof address === 'object') {
      config.port = address.port;
      try { refreshConsoleAcpPlugin(config); }
      catch (error) { console.error(`[console] 刷新 ACP 桥接地址失败：${error.message}`); }
      vpnController.onListening();
      if (baseConfig.root && baseConfig.hubUrl) {
        reconcileSessionCloseoutRule(baseConfig, { log: line => console.error(line) }).catch(error => console.error(`[console] 会话收口规则启动对账失败：${error.message}`));
      }
    }
  });
  // §6.3 重启后按 Hub 事项恢复调度会话视图；由启动脚本在 listen 后调用。失败只记录，不阻止控制台启动。
  server.restoreSchedulingSessions = () => schedulingSessions.restoreFromHub().catch(error => {
    console.error(`[console] 恢复 Hub 调度会话失败：${error.message}`);
  });
  // 会话新回复与后台源码体检确认卡的事件源：启动脚本手里只有原始 config，故由 server 暴露只读列表与通知器绑定。
  server.schedulingSessions = schedulingSessions;
  server.hubSnapshot = hubSnapshot;
  server.sessionDecisions = sessionDecisions;
  server.cardRouting = cardRouting;
  server.cardDelegateStore = cardDelegateStore;
  server.listSessions = () => schedulingSessions.list();
  server.listSourceAudits = () => listSourceAuditsPayload(config);
  server.attachNotifier = notifier => { config._notifier = notifier; };
  server.setDagControllers = manager => {
    config._dagControllers = manager || null;
    if (originalConfig && typeof originalConfig === 'object' && Object.isExtensible(originalConfig)) {
      try { originalConfig._dagControllers = manager || null; } catch { /* ignore */ }
    }
  };
  server.sweepOptChains = () => getOptChainSweeper(config)?.sweep();
  // 推送分发器：华为凭据未配置则 enabled=false（整体停用，轮询通知不受影响）；设备×偏好取自同一设备台账。
  // 推送投递结果与通知轮询共享同一份 logs/notifications.jsonl（#520），控制台日志仍同步输出一行。
  const notifyLog = config.root ? createNotificationLog(config.root) : () => {};
  server.pushDispatcher = createPushDispatcher({
    huawei: config.huaweiPush,
    huaweiHarmony: resolveServerHuaweiHarmony(config),
    consoleName: config.consoleName || null,
    consoleId: () => config._vpnController?.getStatus?.()?.consoleId || config.consoleId || null,
    publicHost: config.publicHost || null,
    listTargets: () => deviceAuth.listPushTargets(),
    log: record => { try { console.error(JSON.stringify(record)); } catch { /* 忽略编码异常 */ } notifyLog(record); },
  });
  config._pushDispatcher = server.pushDispatcher;
  const rawServerClose = server.close.bind(server);
  server.close = callback => {
    vpnController.dispose();
    if (typeof callback !== 'function') return rawServerClose();
    return rawServerClose((...args) => {
      // 等 billion-context 代理子进程完成回收后再触发外部回调（如 scripts/start.mjs 的 process.exit(0)）
      Promise.resolve(sessionPlugins?.close?.()).catch(() => {}).finally(() => callback(...args));
    });
  };
  server.on('close', () => {
    notebooklmDelivery?.stop();
    hubSnapshot?.stop();
    vpnController.dispose();
    schedulingSessions.dispose?.();
    sessionPlugins?.dispose?.();
    usageProjector?.dispose?.();
    archiveUsageProjector?.dispose?.();
    hubCardReaders?.close?.();
    if (config.root) {
      localRunReaders.delete(path.resolve(config.root));
      releaseSettlementReaders(config.root);
      releaseChainUsageReaders(config.root);
      closeSharedHubDb(config.root);
    }
  });
  return server;
}
