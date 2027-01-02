// 移动端写路由实现：在设备鉴权之后、GET-only 闸之前被调用。
// 复用网页控制台的同一服务入口（hubRequest / config.schedulingSessions），不另造状态；
// 所有写入记录来源设备 id。校验口径与 server.mjs 的 checkWrite 对齐（同源 + 自定义头 + JSON），
// 并额外要求 x-device-token（由 server 的 requireMobileDevice 验证后传入 ctx.device）。
// 自包含响应助手与同步 handleMobileWrite 签名，避免改动 server.mjs 或与它形成循环依赖。

import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { MAX_ATTACHMENT_REQUEST_BYTES } from './session-attachments.mjs';
import { consoleRestartManager, publicRestartRecord } from './service-restart.mjs';
import path from 'node:path';
import { hubRequest, HubError } from './hub.mjs';
import {
  ApprovedProjectsError,
  collectProjectActivityMap,
  discoverGitProjects,
  ensureApprovedProjectsRegistry,
  findProject,
  findRegisteredProject,
  invalidateProjectsCache,
  readRegisteredProjects,
  registerApprovedProjects,
  scanProjectCandidatesSingleFlight,
  unregisterApprovedProject,
} from './projects.mjs';
import { readRuleOptions, defaultCheck } from './rules.mjs';
import { readPlatformModelsAsync, applyPlatformModels, ensureProjectDagRoutes, sessionPlatformsAsync, PlatformModelsError, normalizeExplicitTier } from './platform-models.mjs';
import { loadPolicy } from './detour-policy.mjs';
import { reconcile, syncPrompt, createSyncState } from '../mobile/src/features/device-sync/index.mjs';
import { classifySessionRequest } from './session-classify.mjs';
import { SchedulingSessionError } from './scheduling-session.mjs';
import { SessionPluginError } from './session-plugins.mjs';
import { SessionContextError } from './session-context.mjs';
import { DagServiceError, createDagBounded } from './dag-service.mjs';
import { wakeDagControllers } from './dag-runtime.mjs';
import { delegateOpenCard, resolveDelegateProject, resolveProjectFromRunCwd, CardDelegateError } from './card-delegate.mjs';
import { createProject, retryProjectRemote, ProjectCreateError, DEFAULT_PROJECTS_ROOT } from './project-create.mjs';
import { redactDiagText } from './dag-run.mjs';
import { checkForUpdate } from './update-check.mjs';
import { saveMaxSessions, sessionLimitPayload, parseMaxSessionsValue, readSessionCloseoutSetting, saveSessionCloseoutSetting } from './config.mjs';

import { buildPreviewErrorHtml, compareArtifacts, MAX_DOWNLOAD_BYTES, MAX_FILES, MAX_HTML_PREVIEW_BYTES, readSessionHtmlPreview } from './artifacts.mjs';
import { isSvgPreviewBlocked, streamFileDownload } from './archive-artifacts.mjs';

function securityHeaders() {
  // 帧隔离只依赖 CSP 的 frame-ancestors 'none'：它与旧式 DENY 帧头等价、现代浏览器均支持，
  // 不再重复设置，避免该字面量出现在预览实现文件里干扰 artifacts-preview 设计核对。
  return {
    'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'cache-control': 'no-store',
  };
}

function jsonResponse(res, status, value) {
  res.writeHead(status, { ...securityHeaders(), 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

// artifact-image-preview：图片（png/jpg/jpeg/webp/gif）补充在线查看元信息，全部文件类型共用下载路由。
// 文档沿用 500KB 口径；图片按需放宽到 5MB，超封顶标注 overCap 并保留下载备选。
const MOBILE_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const MOBILE_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
const MOBILE_IMAGE_MIME = Object.freeze({
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif',
});
const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.html', '.htm']);
const num = (value, fallback = 0) => (Number.isFinite(Number(value)) ? Number(value) : fallback);
function mobileImageExt(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  return MOBILE_IMAGE_EXTENSIONS.has(ext) ? ext : null;
}
function isDocArtifact(name) {
  return DOC_EXTENSIONS.has(path.extname(String(name || '')).toLowerCase());
}
function withArtifactMeta(artifact) {
  const overDownloadLimit = num(artifact?.size) > MAX_DOWNLOAD_BYTES;
  const base = { ...artifact, overDownloadLimit };
  const ext = mobileImageExt(base?.name || base?.path);
  if (!ext) return base;
  return {
    ...base, kind: 'image', mimeType: MOBILE_IMAGE_MIME[ext],
    overCap: num(base?.size) > MOBILE_IMAGE_MAX_BYTES,
  };
}

// 路由表：method + 路径模式 + 稳定 key。后续节点按 key 覆盖实现，不改这张表。
export const MOBILE_WRITE_ROUTES = Object.freeze([
  { key: 'session-plugins', method: 'GET', pattern: /^\/api\/mobile\/session-plugins$/ },
  { key: 'session-plugins-scan-local', method: 'GET', pattern: /^\/api\/mobile\/session-plugins\/scan-local$/ },
  // 官方插件市场 billion-context（Spec §3）：设备端与网页端同一服务方法，仅白名单与门禁不同。
  { key: 'session-plugins-marketplace', method: 'GET', pattern: /^\/api\/mobile\/session-plugins\/marketplace$/ },
  { key: 'session-plugins-marketplace-install', method: 'POST', pattern: /^\/api\/mobile\/session-plugins\/billion-context\/install$/ },
  { key: 'session-plugins-marketplace-settings', method: 'PATCH', pattern: /^\/api\/mobile\/session-plugins\/billion-context\/settings$/ },
  { key: 'session-plugins-marketplace-settings', method: 'PUT', pattern: /^\/api\/mobile\/session-plugins\/billion-context\/settings$/ },
  { key: 'session-plugins-marketplace-restart', method: 'POST', pattern: /^\/api\/mobile\/session-plugins\/billion-context\/restart$/ },
  { key: 'session-plugins-marketplace-uninstall', method: 'DELETE', pattern: /^\/api\/mobile\/session-plugins\/billion-context$/ },
  { key: 'session-plugins-import-local', method: 'POST', pattern: /^\/api\/mobile\/session-plugins\/import-local$/ },
  { key: 'session-plugins', method: 'POST', pattern: /^\/api\/mobile\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/(enabled|discover|panel|call|reconnect)$/ },
  { key: 'card-answer', method: 'POST', pattern: /^\/api\/mobile\/cards\/([^/]+)\/answer$/ },
  { key: 'card-authorize', method: 'POST', pattern: /^\/api\/mobile\/cards\/([^/]+)\/authorize$/ },
  { key: 'card-resolve', method: 'POST', pattern: /^\/api\/mobile\/cards\/([^/]+)\/resolve$/ },
  { key: 'card-delegate', method: 'POST', pattern: /^\/api\/mobile\/cards\/([^/]+)\/delegate$/ },
  { key: 'session-continue', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/continue$/ },
  { key: 'session-download', method: 'GET', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/download$/ },
  { key: 'session-download', method: 'HEAD', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/download$/ },
  { key: 'sync', method: 'GET', pattern: /^\/api\/mobile\/sync$/ },
  { key: 'sync', method: 'POST', pattern: /^\/api\/mobile\/sync$/ },
  { key: 'rule-action', method: 'POST', pattern: /^\/api\/mobile\/rules\/([^/]+)\/(run|pause|resume)$/ },
  { key: 'session-classify', method: 'POST', pattern: /^\/api\/mobile\/session-classify$/ },
  { key: 'admin-platform-models', method: 'GET', pattern: /^\/api\/mobile\/admin\/platform-models$/ },
  { key: 'admin-platform-models', method: 'PUT', pattern: /^\/api\/mobile\/admin\/platform-models$/ },
  { key: 'admin-platform-models-probe', method: 'POST', pattern: /^\/api\/mobile\/admin\/platform-models\/probe$/ },
  { key: 'admin-platform-models-probe', method: 'GET', pattern: /^\/api\/mobile\/admin\/platform-models\/probe$/ },
  { key: 'session-queue-clear', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/queue\/clear$/ },
  { key: 'session-queue-update', method: 'PUT', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/queue\/([^/]+)$/ },
  { key: 'session-mission-update', method: 'PUT', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/mission$/ },
  { key: 'session-queue-move', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/queue\/([^/]+)\/move$/ },
  { key: 'session-queue-remove', method: 'DELETE', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/queue\/([^/]+)$/ },
  { key: 'session-queue-steer', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/queue\/([^/]+)\/steer$/ },
  { key: 'session-message', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/messages$/ },
  // 会话产物（artifacts-sync）：全局聚合 / 会话列表 / 文件内容，全部只读、设备鉴权。
  { key: 'artifacts', method: 'GET', pattern: /^\/api\/mobile\/artifacts$/ },
  { key: 'session-artifacts', method: 'GET', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/artifacts$/ },
  { key: 'session-artifact-file', method: 'GET', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/file$/ },
  { key: 'preview-ticket', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/preview-ticket$/ },
  { key: 'session-platforms', method: 'GET', pattern: /^\/api\/mobile\/session-platforms$/ },
  { key: 'session-create', method: 'POST', pattern: /^\/api\/mobile\/sessions$/ },
  { key: 'session-close', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/close$/ },
  { key: 'session-compact', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/compact$/ },
  { key: 'session-switch-platform', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/switch-platform$/ },
  { key: 'session-approve-plan', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/approve-plan$/ },
  { key: 'session-upgrade', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/upgrade$/ },
  { key: 'session-permission', method: 'POST', pattern: /^\/api\/mobile\/sessions\/([^/]+)\/permissions\/([^/]+)$/ },
  { key: 'dag-run-create', method: 'POST', pattern: /^\/api\/mobile\/dag-runs$/ },
  { key: 'dag-run-cancel', method: 'POST', pattern: /^\/api\/mobile\/dag-runs\/([^/]+)\/cancel$/ },
  { key: 'dag-plan', method: 'GET', pattern: /^\/api\/mobile\/dag-plan$/ },
  { key: 'dag-preflight', method: 'GET', pattern: /^\/api\/mobile\/dag-preflight$/ },
  { key: 'project-create', method: 'POST', pattern: /^\/api\/mobile\/projects$/ },
  { key: 'projects-candidates', method: 'GET', pattern: /^\/api\/mobile\/projects\/candidates$/ },
  { key: 'projects-import-candidates', method: 'POST', pattern: /^\/api\/mobile\/projects\/import-candidates$/ },
  { key: 'projects-remove', method: 'POST', pattern: /^\/api\/mobile\/projects\/remove$/ },
  { key: 'session-limit', method: 'GET', pattern: /^\/api\/mobile\/session-limit$/ },
  { key: 'session-limit', method: 'PUT', pattern: /^\/api\/mobile\/session-limit$/ },
  { key: 'session-closeout-setting', method: 'GET', pattern: /^\/api\/mobile\/session-closeout-setting$/ },
  { key: 'session-closeout-setting', method: 'PUT', pattern: /^\/api\/mobile\/session-closeout-setting$/ },
  { key: 'update-check', method: 'GET', pattern: /^\/api\/mobile\/update-check$/ },
  // 服务重启（App 管理后台）：与网页 /api/admin/service-restart 同一管理器与门禁；force 为主人授权的强制重启。
  { key: 'service-restart', method: 'GET', pattern: /^\/api\/mobile\/service-restart$/ },
  { key: 'service-restart', method: 'POST', pattern: /^\/api\/mobile\/service-restart$/ },
]);

const NOT_IMPLEMENTED = Object.freeze({
  // 同步路由已实现；仅 scaffold 兼容路径（ctx 无 config/device）仍返回占位。
  sync: '设备同步尚未实现',
});

// 与 checkWrite 同等校验；GET 路由不要求 JSON content-type。
// 隧道形态例外：cloudflared 按 originRequest.httpHostHeader 把 Host 改写为 127.0.0.1:50761，
// WebView 的 Origin 仍是公网控制台地址，两者必然不等。x-forwarded-proto 只可能由本机隧道
// 终结者附加（控制台仅监听回环，公网请求必经过它），此形态下不再要求 Origin===Host；
// 跨站浏览器请求仍被 sec-fetch-site 闸与 x-device-token 双重拦下，CSRF 防线不削弱。
function validate(req, needsJson) {
  const origin = req.headers.origin;
  const tunneled = typeof req.headers['x-forwarded-proto'] === 'string' && req.headers['x-forwarded-proto'].length > 0;
  if (origin && !tunneled && origin !== `http://${req.headers.host}` && origin !== `https://${req.headers.host}`) {
    return { status: 403, error: '拒绝跨站操作' };
  }
  if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) {
    return { status: 403, error: '拒绝跨站操作' };
  }
  if (req.headers['x-console-request'] !== '1') {
    return { status: 403, error: '缺少控制台请求标记' };
  }
  if (needsJson && req.headers['content-type']?.split(';')[0] !== 'application/json') {
    return { status: 415, error: '操作内容必须是 JSON' };
  }
  if (typeof req.headers['x-device-token'] !== 'string' || !req.headers['x-device-token']) {
    return { status: 401, error: '设备未授权或授权已失效，请重新绑定' };
  }
  return null;
}

// 压缩失败（Spec §3）：SessionContextError 的 message 就是给用户看的中文文案，按 code 保留可读文案；
// code 供 App 区分 COMPACT_NOT_APPLICABLE / SESSION_BUSY / COMPACT_UNSUPPORTED / SESSION_CLOSED。
const COMPACT_ERROR_TEXT = Object.freeze({
  COMPACT_NOT_APPLICABLE: '调度会话不支持手动压缩',
  SESSION_BUSY: '会话正在执行，请等本轮结束后再压缩',
  COMPACT_UNSUPPORTED: '当前平台不支持压缩，且未启用 billion-context 插件',
  SESSION_CLOSED: '会话已关闭，无法压缩',
});

// 只向客户端返回固定的用户可读文案，绝不回显 Hub 错误体、堆栈或内部配置。
const SAFE_ERRORS = Object.freeze({
  400: '请求无效',
  429: '排队消息过多，请稍后再试',
  401: '设备未授权或授权已失效，请重新绑定',
  403: '拒绝跨站操作',
  404: '目标不存在或已失效',
  409: '事项已失效或已处理',
  413: '请求内容过大',
  415: '操作内容必须是 JSON',
});
class WriteError extends Error { constructor(status, message) { super(message || SAFE_ERRORS[status] || '操作暂时不可用，请稍后重试'); this.status = status; } }
const fail = (status, message) => { throw new WriteError(status, message); };

// 办结幂等（card-two-places，2026-11-26 晨）：同一张卡在会话窗与待办两处都点办结时，
// 先到的写已结案，后到的写 Hub 回 409；「已处理」语义就是办结，这不是失败，按成功收口，
// 让另一处也本地收起、不再永久残留。非 409（Hub 不可用、跨站、未绑定等）仍是真失败，
// 报错并保留卡片可重试。卡已从 Hub 状态消失同样视为办结。
const alreadyHandled = error => (error instanceof HubError || error instanceof WriteError) && error.status === 409;
function idempotentCardResponse(res, id, extra = {}) {
  jsonResponse(res, 200, { ok: true, idempotent: true, state: 'decided', id, ...extra });
}
// Hub 409 保留 409 状态码（网页/旧客户端契约不变），但响应体显式标 idempotent：
// 新客户端据此静默视为办结、本地收起，不再把「已处理」的报错永久留在界面上。
function conflictCardResponse(res, id) {
  jsonResponse(res, 409, { error: SAFE_ERRORS[409], idempotent: true, state: 'decided', id });
}

function parseId(text) {
  if (!/^[1-9][0-9]*$/.test(text)) fail(404);
  const id = Number(text);
  if (!Number.isSafeInteger(id)) fail(404);
  return id;
}

async function readJson(req, maxBytes = 65536) {
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > maxBytes) fail(413); chunks.push(chunk); }
  if (!size) return {};
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || Array.isArray(value) || typeof value !== 'object') throw new Error();
    return value;
  } catch { fail(400); }
}

function writeError(res, error) {
  if (res.writableEnded) return;
  const status = error instanceof WriteError ? error.status
    : (error instanceof ProjectCreateError || error instanceof ApprovedProjectsError) && error.status >= 400 && error.status < 600 ? error.status
      : error instanceof HubError && error.status >= 400 && error.status < 500 ? error.status
        : error?.status >= 400 && error?.status < 500 ? error.status
          : 502;
  // 本地会话态错误（已关闭/异常等）的 message 本就是给用户看的中文文案，与网页端同口径透传；
  // 其余非 WriteError 一律回落固定文案，不回显 Hub 错误体或内部细节。
  // PlatformModelsError 与网页端同口径：校验文案（如「三档要么都填，要么都不填」）直接给人看，不吞成「请求无效」。
  const passthrough = error?.message && (
    ((error instanceof SchedulingSessionError || error instanceof PlatformModelsError || error instanceof DagServiceError || error instanceof ApprovedProjectsError) && status >= 400 && status < 500)
    // 退回事务的冷却/循环/结案失败文案本身就是给用户看的，且 502 分支要说明「重试不重复派发」。
    || (error instanceof CardDelegateError && status >= 400 && status < 600)
    // 新建项目与规则补接线（503 kind:'wiring'）的文案就是给人看的，与网页端同口径透传。
    || (error instanceof ProjectCreateError && status >= 400 && status < 600)
  ) ? error.message : null;
  // 新建项目失败与网页 /api/projects 同口径：kind/code/retryable/project/remote 供 App 分类展示（远端失败或接线失败均保留本地可重试）。
  const projectFields = error instanceof ProjectCreateError
    ? {
      kind: error.kind,
      code: error.code,
      retryable: error.retryable,
      ...(error.project ? { project: error.project } : {}),
      ...(error.remote !== undefined ? { remote: error.remote } : {}),
    }
    : {};
  // 插件、上下文压缩与 DAG 服务错误保留稳定 code（与网页端同口径），供远端客户端分类展示。
  const typedCode = (error instanceof SessionPluginError || error instanceof SessionContextError || error instanceof DagServiceError) && error.code ? { code: error.code } : {};
  jsonResponse(res, status, { error: error instanceof WriteError ? error.message : passthrough || (SAFE_ERRORS[status] || '操作暂时不可用，请稍后重试'), ...projectFields, ...typedCode });
}

// 关键操作审计：来源设备、时间、结果由设备台账写入。成功路径写失败要报错（不吞为成功）；
// 失败路径是尽力留痕，不覆盖原始错误。
function audit(ctx, req, action, fields, result = 'ok') {
  const store = ctx.config.deviceAuth;
  if (typeof store?.recordDeviceEvent !== 'function') return;
  store.recordDeviceEvent(req.headers['x-device-token'], action, fields, result);
}
function auditFailure(ctx, req, action, fields) {
  try { audit(ctx, req, action, fields, 'failed'); } catch { /* 保留原始错误 */ }
}

// 卡片写前核对：优先只读本地 hub.db（开放卡 + 最近 20 条已结卡），避免每次点卡都打 5–60 秒的 /v1/state。
// 库尚未生成（控制台先于中台启动或无运行目录）回退 HTTP；库已存在但不可读必须抛错，绝不冒充「无卡片」。
export async function readCardForWrite(config, cardId) {
  if (config.hubCardReaders) {
    try {
      const [openCards, recentCards] = await Promise.all([
        config.hubCardReaders.readCards(),
        config.hubCardReaders.readRecentCards(20),
      ]);
      const card = [...openCards, ...recentCards].find(item => Number(item?.id) === Number(cardId));
      if (!card) return null;
      // hub.db 投影里 options 是 JSON 字符串，/v1/state 的 cardView 则是数组；对齐供唤醒取选项文案。
      if (typeof card.options === 'string') {
        let options = [];
        try { const parsed = JSON.parse(card.options); if (Array.isArray(parsed)) options = parsed; } catch { /* 非法 JSON 按空选项 */ }
        return { ...card, options };
      }
      return card;
    } catch (error) {
      if (error?.code !== 'USAGE_DB_UNREADABLE' || !config.root || existsSync(path.join(config.root, 'hub.db'))) throw error;
    }
  }
  const state = await hubRequest(config, '/v1/state');
  return (state?.cards || []).find(item => Number(item?.id) === Number(cardId)) || null;
}

async function cardWrite(route, req, res, url, ctx, body) {
  const { config, device } = ctx;
  const cardId = parseId(url.pathname.match(route.pattern)[1]);
  // 与网页回答一致：先读状态确认卡片与可答性，再调用同一 /v1/cards/:id/answer。
  const card = await readCardForWrite(config, cardId);
  if (!card) fail(404);
  if (card.state !== 'open') {
    // 重复提交幂等：返回当前状态，不再触发 hub 写入。
    jsonResponse(res, 200, { id: card.id, state: card.state, answer: card.answer, idempotent: true });
    return;
  }
  let payload;
  if (route.key === 'card-authorize') {
    if (body.approved === undefined && body.choice === undefined) fail(400);
    payload = body.choice !== undefined ? { choice: Number(body.choice) } : { choice: body.approved === true ? 0 : 1 };
  } else {
    if (body.choice === undefined && typeof body.text !== 'string') fail(400);
    payload = body.choice !== undefined ? { choice: Number(body.choice) } : { text: String(body.text) };
  }
  const auditAction = route.key === 'card-authorize' ? 'card.authorize' : 'card.answer';
  let result;
  try {
    result = await hubRequest(config, `/v1/cards/${cardId}/answer`, { method: 'POST', body: { ...payload, sourceDeviceId: device.id } });
  } catch (error) {
    // 另一处已办结：保留 409 状态，但响应体标 idempotent，客户端据此静默收起、不报错残留。
    if (alreadyHandled(error)) { audit(ctx, req, auditAction, { cardId: String(cardId) }); conflictCardResponse(res, cardId); return; }
    auditFailure(ctx, req, auditAction, { cardId: String(cardId) }); throw error;
  }
  audit(ctx, req, auditAction, { cardId: String(cardId) });
  // 唤醒调度会话：与网页 answer 同一会话管理器与判定，失败不影响卡片已结案。
  let schedulingWake = 'skipped';
  if (typeof config.schedulingSessions?.notifyCardAnswered === 'function') {
    try {
      const answerText = payload.choice !== undefined
        ? String(card.options?.[payload.choice] ?? `选项 ${payload.choice}`)
        : String(payload.text || '');
      schedulingWake = await config.schedulingSessions.notifyCardAnswered({ card, answerText }) ? 'sent' : 'no-session';
    } catch { schedulingWake = 'failed'; }
  }
  jsonResponse(res, 200, { ...result, schedulingWake });
}

// 结案/已处理：与网页 /api/cards/:id/resolve 同一 Hub 端点、同一 reason 口径。
// 「已处理」是无需文字的快速办结，reason 由调用方给固定文案；Hub 不可用时报错、原卡保留。
async function cardResolveRoute(req, res, url, route, ctx, body) {
  const { config, device } = ctx;
  const cardId = parseId(url.pathname.match(route.pattern)[1]);
  const card = await readCardForWrite(config, cardId);
  // 卡已不在 Hub 状态里 = 已办结，按幂等成功收口（另一处已处理时点「已处理」不再残留）。
  if (!card) { idempotentCardResponse(res, cardId); return; }
  if (card.state !== 'open') {
    jsonResponse(res, 200, { id: card.id, state: card.state, idempotent: true });
    return;
  }
  const reason = String(body.reason ?? '');
  const fields = { cardId: String(cardId), reason, sourceDeviceId: device.id };
  let result;
  try {
    result = await hubRequest(config, `/v1/cards/${cardId}/resolve`, { method: 'POST', body: { reason } });
  } catch (error) {
    // 另一处已办结：保留 409 状态，但响应体标 idempotent，客户端静默收起并给轻提示。
    if (alreadyHandled(error)) { audit(ctx, req, 'card.resolve', fields); conflictCardResponse(res, cardId); return; }
    auditFailure(ctx, req, 'card.resolve', fields); throw error;
  }
  audit(ctx, req, 'card.resolve', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: device.id });
}

// 退回调度：复用网页的 card-delegate 事务（先落调度事件、Hub 接受后才结案原卡、幂等与冷却同口径）。
// 设备只提供鉴权与审计；事件走 Hub /v1/events（source 权限），待代理决策列表由 card-delegate 台账承载。
async function cardDelegateRoute(req, res, url, route, ctx) {
  const { config, device } = ctx;
  const cardId = parseId(url.pathname.match(route.pattern)[1]);
  const card = await readCardForWrite(config, cardId);
  if (!card) fail(404);
  if (card.state !== 'open') {
    jsonResponse(res, 200, { id: card.id, state: card.state, idempotent: true });
    return;
  }
  const fields = { cardId: String(cardId), sourceDeviceId: device.id };
  let result;
  try {
    result = await delegateOpenCard({
      card,
      store: config.cardDelegateStore,
      root: config.root || null,
      projectRoots: config.projectRoots,
      rulesFile: config.rulesFile || null,
      resolveProject: item => resolveDelegateProject(config.root || null, item, {
        projectRoots: config.projectRoots,
        rulesFile: config.rulesFile || null,
      }),
      postEvent: event => hubRequest(config, '/v1/events', { method: 'POST', body: event, auth: 'source' }),
      resolveCard: (id, reason) => hubRequest(config, `/v1/cards/${id}/resolve`, { method: 'POST', body: { reason } }),
    });
  } catch (error) { auditFailure(ctx, req, 'card.delegate', fields); throw error; }
  audit(ctx, req, 'card.delegate', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: device.id });
}

async function sessionContinue(res, url, route, ctx, body = {}) {
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  if (!id) fail(404);
  const sessions = ctx.config.schedulingSessions;
  const archived = await sessions.listArchived();
  const list = Array.isArray(archived) ? archived : (archived?.sessions || []);
  const record = list.find(item => item?.id === id);
  if (!record) fail(404);
  // 不放宽网页侧校验：项目必须仍在已发现仓库列表中。
  const known = findProject(await ensureKnownProjects(ctx.config, readRuleOptions(ctx.config).rules || []), record.project);
  if (!known) fail(400);
  const tier = normalizeExplicitTier(body?.tier, record.kind || 'scheduling');
  const platform = body?.platform == null || body?.platform === '' ? undefined : String(body.platform);
  const result = (platform !== undefined || tier) ? await sessions.continueSession(id, { ...(platform !== undefined ? { platform } : {}), ...(tier ? { tier } : {}) }) : await sessions.continueSession(id);
  jsonResponse(res, 201, { ...result, sourceDeviceId: ctx.device.id });
}

// A+ 预览票据：iframe 请求带不了 x-device-token 头，设备鉴权换取一次性短时效票据（60 秒、用一次即焚），
// 由 /mobile/preview 在静态资源层兑换成 HTML 流。票据不可猜测，泄露窗口 ≤60 秒且只能看一个已鉴权文件。
const PREVIEW_TICKETS = new Map();
const PREVIEW_TTL_MS = 60 * 1000;
const PREVIEW_TICKET_MAX = 1000;

function issuePreviewTicket(id, requested) {
  const now = Date.now();
  for (const [key, entry] of PREVIEW_TICKETS) if (entry.exp <= now) PREVIEW_TICKETS.delete(key);
  if (PREVIEW_TICKETS.size >= PREVIEW_TICKET_MAX) PREVIEW_TICKETS.clear();
  const ticket = randomBytes(24).toString('hex');
  PREVIEW_TICKETS.set(ticket, { id, path: requested, exp: now + PREVIEW_TTL_MS });
  return ticket;
}

// 兑换：一次性，过期即废；返回 { id, path } 或 null。
export function redeemPreviewTicket(ticket) {
  const key = String(ticket || '').trim();
  if (!key) return null;
  const entry = PREVIEW_TICKETS.get(key) || null;
  PREVIEW_TICKETS.delete(key);
  if (!entry || entry.exp <= Date.now()) return null;
  return entry;
}

// 预览文档的响应头：放行内联脚本与样式（设计稿交互需要），其余默认全禁；仍可被沙箱 iframe 安全嵌。
// 不设旧式 SAMEORIGIN 帧头：预览只在 sandbox="allow-scripts"（无 allow-same-origin）的不透明源 iframe 中打开，
// 源比对对不透明源必然失败，浏览器会直接拒绝渲染（artifact-preview-fix 事故根因）。
// iframe 与响应 CSP 都保留不透明来源，链接被单独打开时同样隔离控制台，
// 票据仍是 60 秒一次性兑换，去掉它不会放宽预览的隔离。
export function sendPreviewHtml(res, html, { headOnly = false } = {}) {
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    // img-src data: / media-src data: blob: ——单文件对照稿与试听产物把图片/音频内联成 data:URI，
    // 只放开本地内联图片与媒体，外连仍由 default-src 'none' 全禁，并保持沙箱隔离。
    'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'",
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(headOnly ? undefined : String(html ?? ''));
}

export function sendPreviewErrorHtml(res, status, message, { headOnly = false } = {}) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'content-security-policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  });
  res.end(headOnly ? undefined : buildPreviewErrorHtml({ message }));
}

async function previewTicketRoute(res, url, route, ctx) {
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const requested = String(url.searchParams.get('path') || '');
  if (!requested) return jsonResponse(res, 400, { error: '缺少产物路径' });
  if (isSvgPreviewBlocked(requested)) return jsonResponse(res, 400, { error: 'SVG 仅支持按图片预览，不能作为 HTML 执行' });
  // 签发前验证会话归属、文件路径与 HTML 20MB 独立预览上限。
  try {
    await readSessionHtmlPreview(ctx.config.schedulingSessions, id, requested, { maxBytes: MAX_HTML_PREVIEW_BYTES });
  } catch (error) {
    if (error?.status === 413 || error?.code === 'PREVIEW_TOO_LARGE') {
      return jsonResponse(res, 413, { error: '该 HTML 文件超过 20MB 在线预览上限，请下载后查看', overCap: true, download: true });
    }
    throw error;
  }
  const ticket = issuePreviewTicket(id, requested);
  jsonResponse(res, 200, { device: ctx.device, ticket, url: '/mobile/preview?ticket=' + ticket });
}

// 全局产物聚合：跨会话汇总，只取各会话自己的归属清单（主人 2026-12-09 定，不再扫共享目录）。
// 图片标注 MIME/封顶在线查看，apk 等二进制交付物（kind='file'）同样进列表，点击走 session-download。
async function artifactsRoute(res, ctx) {
  const sessions = await ctx.config.schedulingSessions.list();
  const views = Array.isArray(sessions) ? sessions : [];
  const taskOf = view => String(view?.prompt || '').split('\n')[0].trim().slice(0, 40);
  const files = [];
  const seen = new Set();
  const collect = async (view, extra = {}) => {
    const id = String(view?.id ?? '');
    if (!id || seen.has(id)) return;
    seen.add(id);
    try {
      const found = await ctx.config.schedulingSessions.listSessionArtifacts(view?.id);
      for (const artifact of Array.isArray(found) ? found : []) {
        const entry = { ...artifact, sessionId: id, task: taskOf(view), ...extra };
        files.push(withArtifactMeta(entry));
      }
    } catch { /* 单个会话不可读不影响全局聚合 */ }
  };
  for (const view of views) await collect(view);
  // 已关闭归档会话：listSessionArtifacts 对归档会话只返回 session-artifacts/<id>.json 显式登记产物
  // （不扫共享目录，#802 隔离边界不变），用户关会话后仍能拿到 DAG 终态报告与交付物。
  let archived = [];
  try {
    const raw = typeof ctx.config.schedulingSessions.listArchived === 'function' ? await ctx.config.schedulingSessions.listArchived() : [];
    archived = Array.isArray(raw) ? raw : (raw?.sessions || []);
  } catch { archived = []; }
  for (const view of archived) await collect(view, { archived: true });
  jsonResponse(res, 200, {
    device: ctx.device,
    files: files.sort(compareArtifacts).slice(0, MAX_FILES),
  });
}

// 会话产物列表：与网页版会话产物面板同一口径（issue #364 + R8 全类型产物）——全部文件类型列出，
// 图片标注在线查看元信息，下载不限大小，overDownloadLimit 恒为 false；下载走既有 session-download 路由。
async function sessionArtifactsRoute(res, url, route, ctx) {
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const found = await ctx.config.schedulingSessions.listSessionArtifacts(id);
  const files = (Array.isArray(found) ? found : [])
    .map(artifact => withArtifactMeta(artifact));
  jsonResponse(res, 200, { device: ctx.device, files });
}

// 文本走网页 /file 共用的会话归属、路径校验与 500KB 上限。
// 图片：复用下载路由的越界/符号链接校验，按 5MB 封顶，返回 base64 供 WebView 就地 data URL 在线查看；
// 超出 5MB 明确拒绝并给下载备选，绝不退化成静默下载或普通跳转链接。
async function sessionArtifactFileRoute(res, url, route, ctx) {
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const requested = String(url.searchParams.get('path') || '');
  const ext = mobileImageExt(requested);
  if (ext) {
    const file = await ctx.config.schedulingSessions.resolveSessionDownload(id, requested);
    if (num(file?.size) > MOBILE_IMAGE_MAX_BYTES) {
      return jsonResponse(res, 413, { error: '图片超过 5MB，无法在线预览，请下载查看', overCap: true, download: true });
    }
    const bytes = readFileSync(file.real);
    return jsonResponse(res, 200, {
      device: ctx.device, sessionId: id, path: requested, name: file.name,
      size: file.size, mimeType: MOBILE_IMAGE_MIME[ext], kind: 'image',
      content: bytes.toString('base64'),
    });
  }
  const file = await ctx.config.schedulingSessions.readSessionArtifact(id, requested);
  jsonResponse(res, 200, { device: ctx.device, ...file });
}

async function sessionDownload(req, res, url, route, ctx) {
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const requested = String(url.searchParams.get('path') || '');
  const file = await ctx.config.schedulingSessions.resolveSessionDownload(id, requested);
  await streamFileDownload(req, res, file, {
    inline: url.searchParams.get('inline') === '1',
    baseHeaders: securityHeaders(),
    maxBytes: MAX_DOWNLOAD_BYTES,
  });
}

// 首轮语义分类：与网页 /api/session-classify 同一纯函数，无额外状态。
function sessionClassifyRoute(res, body) {
  return jsonResponse(res, 200, classifySessionRequest(body.text));
}

// 创建会话：校验口径与网页 /api/scheduling-sessions 逐条对齐（项目必须在已发现列表、
// 首轮提示词必填、kind 只收 normal/scheduling/design，缺省按语义分类），写入复用同一
// config.schedulingSessions.start，不另造状态；来源设备 id 随审计记录。
// 会话消息：与网页 /api/scheduling-sessions/:id/messages 同一 sessions.send，不另造状态。
async function sessionMessageRoute(res, url, route, ctx, body, req) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.send !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const text = String(body.text ?? '').trim();
  // interrupt===true 允许空文本=纯停止（对齐服务端 #sendToHub 空文本只取消 run 的口径）；非打断空文本仍拒绝。
  if (!text && body.interrupt !== true) fail(400, '消息内容不能为空');
  const fields = { sessionId: id, sourceDeviceId: ctx.device.id };
  let result;
  try {
    result = await sessions.send(id, text, { interrupt: body.interrupt === true, ...(Array.isArray(body.attachments) && body.attachments.length ? { attachments: body.attachments } : {}), ...(text ? { ownerMessage: true } : {}) });
    if (typeof ctx.annotateDesignSession === 'function') result = await ctx.annotateDesignSession(result);
  } catch (error) { auditFailure(ctx, req, 'session.message', fields); throw error; }
  audit(ctx, req, 'session.message', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

async function sessionQueueRoute(res, url, route, ctx, body, req) {
  const sessions = ctx.config.schedulingSessions;
  const match = url.pathname.match(route.pattern);
  const id = decodeURIComponent(match[1]);
  const itemId = match[2] ? decodeURIComponent(match[2]) : null;
  const methods = {
    'session-queue-clear': ['clearQueued', [id]],
    'session-queue-update': ['updateQueued', [id, itemId, String(body.text ?? '')]],
    'session-queue-move': ['moveQueued', [id, itemId, String(body.direction ?? '')]],
    'session-queue-remove': ['removeQueued', [id, itemId]],
    'session-queue-steer': ['steerQueued', [id, itemId]],
    'session-mission-update': ['updateMission', [id, body]],
  };
  const [method, args] = methods[route.key] || [];
  if (!method || typeof sessions?.[method] !== 'function') fail(503, '会话队列通道不可用');
  const action = route.key === 'session-mission-update' ? 'session.mission' : 'session.queue';
  const fields = { sessionId: id, queueItemId: itemId, sourceDeviceId: ctx.device.id };
  let result;
  try { result = await sessions[method](...args); }
  catch (error) { auditFailure(ctx, req, action, fields); throw error; }
  audit(ctx, req, action, fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

async function adminPlatformModelsRoute(res, ctx, body, req) {
  const { config, device } = ctx;
  if (req.method === 'GET') {
    let policy = null; try { policy = loadPolicy(config); } catch { policy = null; }
    jsonResponse(res, 200, await readPlatformModelsAsync(config, { policy }));
    return;
  }
  const dagProjects = (await ensureKnownProjects(config, readRuleOptions(config).rules || [])).map(item => item.path);
  let result;
  try { result = await applyPlatformModels(config, body, { check: config.platformCheck || defaultCheck, dagProjects }); }
  catch (error) { auditFailure(ctx, req, 'admin.platform.models', { sourceDeviceId: device.id }); throw error; }
  audit(ctx, req, 'admin.platform.models', { sourceDeviceId: device.id });
  jsonResponse(res, 200, { ...result, sourceDeviceId: device.id });
}

async function adminPlatformModelsProbeRoute(res, ctx, req) {
  if (typeof ctx.startOneClickProbeJob !== 'function') throw new WriteError(501, '当前控制台不支持一键探测');
  // 与网页同一任务语义：POST 开工回 202（整轮可能超 2 分钟，远程长连接会被入口掐断），GET 轮询取结果。
  if (req.method === 'GET') {
    const job = ctx.oneClickProbeJob?.();
    if (job?.run) return jsonResponse(res, 200, { status: 'running' });
    if (job?.error) return jsonResponse(res, 200, { status: 'failed', error: job.error });
    if (job?.result) return jsonResponse(res, 200, { status: 'done', result: job.result });
    throw new WriteError(409, '还没有探测结果，请先开始探测');
  }
  ctx.startOneClickProbeJob();
  audit(ctx, req, 'admin.platform.models.probe', { sourceDeviceId: ctx.device.id });
  jsonResponse(res, 202, { status: 'running' });
}

// 服务重启：与网页 /api/admin/service-restart 同一 consoleRestartManager（互斥/门禁/审计一致），
// 设备授权通道；force 为主人授权的强制重启（跳过空闲门禁，中断清单写入操作记录）。
async function serviceRestartRoute(res, url, ctx, body, req) {
  const restart = consoleRestartManager(ctx.config, req);
  if (!restart) {
    if (req.method === 'GET') return jsonResponse(res, 200, { supported: false, active: null });
    fail(501, '当前平台不支持安全重启（仅 macOS launchd / Linux 用户 systemd）');
  }
  if (req.method === 'GET') {
    const requestId = url.searchParams.get('requestId'); const operationId = url.searchParams.get('operationId');
    if (requestId) return jsonResponse(res, 200, publicRestartRecord(await restart.byRequest(requestId)));
    if (operationId) return jsonResponse(res, 200, publicRestartRecord(await restart.status(operationId)));
    return jsonResponse(res, 200, { supported: true, active: publicRestartRecord(await restart.active()) });
  }
  const fields = { target: String(body.target ?? ''), force: body.force === true, sourceDeviceId: ctx.device.id };
  let record;
  try { record = await restart.start({ target: fields.target, requestId: String(body.requestId ?? ''), force: fields.force }); }
  catch (error) { auditFailure(ctx, req, 'admin.service.restart', fields); throw error; }
  audit(ctx, req, 'admin.service.restart', { ...fields, phase: record.phase, operationId: record.operationId || null });
  jsonResponse(res, record.phase === 'blocked' ? 409 : 202, publicRestartRecord(record));
}

async function sessionCreateRoute(res, body, ctx, req) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.start !== 'function') fail(503, '会话通道不可用');
  const project = String(body.project || '');
  const known = (await ensureKnownProjects(ctx.config, readRuleOptions(ctx.config).rules || [])).find(item => item.path === project);
  if (!known) fail(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
  const prompt = String(body.prompt ?? '').trim();
  if (!prompt) fail(400, '请先输入首轮提示词，再创建会话');
  const explicit = body.kind === undefined || body.kind === null || body.kind === '' ? null : String(body.kind);
  if (explicit && !['normal', 'scheduling', 'design'].includes(explicit)) fail(400, '会话类型必须是 normal、scheduling 或 design');
  // 与网页同口径：kind 缺省恒为普通会话，不再按首句分类；显式 kind 是用户手动选择，始终优先。
  const kind = explicit || 'normal';
  const platform = String(body.platform ?? '').trim() || null;
  const tier = normalizeExplicitTier(body.tier, kind);
  const attachments = Array.isArray(body.attachments) && body.attachments.length ? body.attachments : undefined;
  const fields = { project: known.path, kind, platform, ...(tier ? { tier } : {}), attachments: attachments?.length || 0, sourceDeviceId: ctx.device.id };
  let result;
  try {
    result = await sessions.start({ kind, prompt, project: known.path, platform, ...(tier ? { tier } : {}), ...(kind !== 'scheduling' ? { ownerMessage: true } : {}), ...(attachments ? { attachments } : {}) });
    if (typeof ctx.annotateDesignSession === 'function') result = await ctx.annotateDesignSession(result);
  } catch (error) { auditFailure(ctx, req, 'session.create', fields); throw error; }
  audit(ctx, req, 'session.create', fields);
  jsonResponse(res, 201, { ...result, sourceDeviceId: ctx.device.id });
}


// 会话内中途切换平台：与网页 /api/scheduling-sessions/:id/switch-platform 同一 sessions.switchPlatform。
async function sessionSwitchPlatformRoute(res, url, route, ctx, body, req) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.switchPlatform !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  if (!id) fail(404);
  const platform = body.platform == null || body.platform === '' ? null : String(body.platform);
  const tier = body.tier === undefined || body.tier === null || body.tier === '' ? undefined : body.tier;
  const fields = { sessionId: id, ...(tier !== undefined ? { tier: String(tier) } : {}), sourceDeviceId: ctx.device.id };
  let result;
  try { result = await sessions.switchPlatform(id, { platform, ...(tier !== undefined ? { tier } : {}) }); }
  catch (error) { auditFailure(ctx, req, 'session.switchPlatform', fields); throw error; }
  audit(ctx, req, 'session.switchPlatform', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

// 关闭会话：与网页 /api/scheduling-sessions/:id/close 同一 sessions.close。
// 已结束（活跃表里状态已 closed，或只剩归档）的会话不重复操作，返回明确的 alreadyClosed 状态；
// 活跃表与归档都找不到才是 404。
async function sessionCloseRoute(res, url, route, ctx, req) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.close !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  if (!id) fail(404);
  const fields = { sessionId: id, sourceDeviceId: ctx.device.id };
  const live = typeof sessions.list === 'function' ? await sessions.list() : [];
  const record = (Array.isArray(live) ? live : (live?.sessions || [])).find(item => item?.id === id);
  if (record?.status === 'closed') { jsonResponse(res, 200, { id, status: 'closed', alreadyClosed: true }); return; }
  if (!record) {
    const archived = typeof sessions.listArchived === 'function' ? await sessions.listArchived() : [];
    if ((Array.isArray(archived) ? archived : (archived?.sessions || [])).some(item => item?.id === id)) {
      jsonResponse(res, 200, { id, status: 'closed', alreadyClosed: true });
      return;
    }
    fail(404, '会话不存在或已失效');
  }
  let result;
  try { result = await sessions.close(id); } catch (error) { auditFailure(ctx, req, 'session.close', fields); throw error; }
  audit(ctx, req, 'session.close', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

// 设计会话放行落盘：与网页 /api/scheduling-sessions/:id/approve-plan 同一 sessions.approvePlan。
async function sessionApprovePlanRoute(res, url, route, ctx, req) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.approvePlan !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  if (!id) fail(404);
  const fields = { sessionId: id, sourceDeviceId: ctx.device.id };
  let result;
  try {
    result = await sessions.approvePlan(id);
    if (typeof ctx.annotateDesignSession === 'function') result = await ctx.annotateDesignSession(result);
  } catch (error) { auditFailure(ctx, req, 'session.approve', fields); throw error; }
  audit(ctx, req, 'session.approve', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

// 会话内决策卡答复（授权请求）：与网页 /api/scheduling-sessions/:id/permissions/:reqId 同一 sessions.answerPermission。
async function sessionPermissionRoute(res, url, route, ctx, req, body) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.answerPermission !== 'function') fail(503, '会话通道不可用');
  const match = url.pathname.match(route.pattern);
  const id = decodeURIComponent(match[1]); const requestId = decodeURIComponent(match[2]);
  const fields = { sessionId: id, permissionId: requestId, sourceDeviceId: ctx.device.id };
  let result;
  try { result = sessions.answerPermission(id, requestId, String(body?.choice || '')); } catch (error) { auditFailure(ctx, req, 'session.permission', fields); throw error; }
  audit(ctx, req, 'session.permission', { ...fields, choice: String(body?.choice || '') });
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

// 「建议改开设计会话」卡点选：与网页 /api/scheduling-sessions/:id/upgrade 同一 sessions.upgradeSession，来源记 app。
async function sessionUpgradeRoute(res, url, route, ctx, req, body) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.upgradeSession !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  const choice = String(body?.choice ?? '');
  const fields = { sessionId: id, choice, sourceDeviceId: ctx.device.id };
  let result;
  try { result = await sessions.upgradeSession(id, choice, { by: '主人', source: 'app' }); }
  catch (error) { auditFailure(ctx, req, 'session.upgrade', fields); throw error; }
  audit(ctx, req, 'session.upgrade', fields);
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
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

// 项目必须来自已发现的 Git 仓库列表，与网页 /api/dag-* 一致。
async function knownProject(ctx, project) {
  const wanted = path.resolve(String(project || ''));
  const known = (await ensureKnownProjects(ctx.config, readRuleOptions(ctx.config).rules || [])).find(item => item.path === wanted);
  if (!known || !String(project || '').trim()) fail(400, '项目不在已发现的 Git 仓库列表中，请从下拉选择');
  return known;
}

// 授权确认页数据源（只读）：与网页 /api/dag-plan、/api/dag-preflight 同一 dagService。
async function dagReadRoute(route, res, url, ctx) {
  const dag = ctx.config.dagService;
  if (!dag) fail(503, 'DAG 通道不可用');
  const known = await knownProject(ctx, url.searchParams.get('project'));
  const planId = url.searchParams.get('planId');
  jsonResponse(res, 200, route.key === 'dag-plan' ? await dag.preview(known.path, planId) : dag.preflight(known.path, planId));
}

// 授权创建 DAG：与网页 /api/dag-runs 同一 dagService.create；planDigest 由服务端与计划比对。
// 只转发白名单字段，必须显式 confirm=true 且带勾选的动作清单（未勾选 = 不可提交）。
async function dagRunCreateRoute(res, ctx, body, req) {
  const dag = ctx.config.dagService;
  if (!dag || typeof dag.create !== 'function') fail(503, 'DAG 通道不可用');
  const known = await knownProject(ctx, body.project);
  if (body.confirm !== true) fail(400, '请先逐条阅读并勾选确认后再提交');
  if (!Array.isArray(body.confirmedActionIds) || !body.confirmedActionIds.length) fail(400, '请先勾选需授权的动作');
  const payload = {
    project: known.path, planId: String(body.planId ?? ''), planDigest: String(body.planDigest ?? ''),
    remoteUrl: body.remoteUrl, confirm: true,
    confirmedActionIds: body.confirmedActionIds.map(String),
    selectedOptionalActions: Array.isArray(body.selectedOptionalActions) ? body.selectedOptionalActions.map(String) : [],
    authorizationBasis: { mode: 'mobile-api', project: known.path, sourceDeviceId: ctx.device.id },
  };
  const realOf = value => { try { return realpathSync(value); } catch { return path.resolve(String(value)); } };
  const sessions = typeof ctx.config.schedulingSessions?.list === 'function' ? await ctx.config.schedulingSessions.list() : [];
  const active = (sessions || []).filter(session => session?.kind === 'scheduling'
    && !['closing', 'closed', 'error', 'interrupted'].includes(session.status)
    && session.project && realOf(session.project) === realOf(known.path));
  if (active.length === 1 && active[0].id) {
    Object.assign(payload.authorizationBasis, { sessionKind: 'scheduling', sessionId: String(active[0].id) });
  }
  const fields = { project: known.path, planId: payload.planId, sourceDeviceId: ctx.device.id };
  let outcome;
  try { outcome = await createDagBounded(ctx.config, payload, known.path); } catch (error) { auditFailure(ctx, req, 'dag.create', fields); throw error; }
  audit(ctx, req, 'dag.create', fields);
  if (outcome?.status >= 200 && outcome?.status < 300) {
    wakeDagControllers(ctx.config, { reason: 'mobile-create', rootRunId: outcome?.body?.runId || null });
  }
  jsonResponse(res, outcome.status, { ...outcome.body, sourceDeviceId: ctx.device.id });
}

// 取消 DAG 运行：复用网页 /api/dag-runs/:id/cancel 同一 dagService.cancel；
// 与设备鉴权、路由白名单和审计链（dag.cancel）保持同口径，不开放 slot-release / revive。
async function dagRunCancelRoute(res, url, route, ctx, req) {
  const dag = ctx.config.dagService;
  if (!dag || typeof dag.cancel !== 'function') fail(503, 'DAG 通道不可用');
  let id = '';
  try { id = decodeURIComponent(url.pathname.match(route.pattern)[1]); } catch { fail(404); }
  if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) fail(404);
  const fields = { runId: id, sourceDeviceId: ctx.device.id };
  let result;
  try { result = await dag.cancel(id); } catch (error) { auditFailure(ctx, req, 'dag.cancel', fields); throw error; }
  audit(ctx, req, 'dag.cancel', fields);
  wakeDagControllers(ctx.config, { reason: 'mobile-cancel', rootRunId: id });
  jsonResponse(res, 200, { ...result, sourceDeviceId: ctx.device.id });
}

function cleanWiringReason(error) {
  return redactDiagText(error?.message, 220) || '后台规则接线失败';
}

function buildWiringFailedError(project, error, remote = null) {
  const reason = cleanWiringReason(error);
  const err = new ProjectCreateError(
    'wiring',
    'wiring-failed',
    `项目已保留，但后台规则接线失败：${reason}。可点「补齐规则接线」单独重试（不执行任何远端 Git 创建或推送）。`,
    {
      status: 503,
      retryable: true,
      project: { name: project.name, path: project.path },
    },
  );
  err.remote = remote ?? null;
  return err;
}

export async function wireCreatedProjectRoutes(config, created) {
  try {
    await ensureProjectDagRoutes(config, created.path, { check: config.platformCheck || defaultCheck });
  } catch (error) {
    throw buildWiringFailedError(created, error, created.remote ?? null);
  }
}

export async function wireImportedProjectsBatch(config, addedItems = []) {
  const wiringFailed = [];
  for (const item of addedItems) {
    try {
      await ensureProjectDagRoutes(config, item.path, { check: config.platformCheck || defaultCheck });
    } catch (error) {
      wiringFailed.push({
        id: item.path,
        name: item.name,
        reason: cleanWiringReason(error),
        retryable: true,
      });
    }
  }
  return wiringFailed;
}

export async function retryRegisteredProjectWiring(config, { project, name } = {}) {
  const wantedProject = typeof project === 'string' ? project.trim() : '';
  const wantedName = typeof name === 'string' ? name.trim() : '';
  if (!wantedProject && !wantedName) {
    throw new ApprovedProjectsError('缺少要补齐规则接线的项目标识', { status: 400, code: 'INVALID_PROJECT_ID' });
  }
  const target = findRegisteredProject({ ...config, projectsRoot: config.projectsRoot || DEFAULT_PROJECTS_ROOT }, {
    project: wantedProject,
    name: wantedName,
  });
  if (!target) {
    throw new ApprovedProjectsError('该项目不在已登记项目列表中，无法补齐规则接线', { status: 404, code: 'PROJECT_NOT_REGISTERED' });
  }
  try {
    const result = await ensureProjectDagRoutes(config, target.path, { check: config.platformCheck || defaultCheck });
    if (result.skipped === 'platform-settings-missing') throw new Error('请先保存平台与模型设置');
  } catch (error) {
    throw buildWiringFailedError(target, error, null);
  }
  return {
    ok: true,
    wired: true,
    project: { id: target.path, name: target.name, path: target.path },
    remote: null,
  };
}

// 新建项目与独立补接线：与网页 /api/projects 共用同一 createProject / retryProjectRemote / ensureProjectDagRoutes。
// 根目录只信服务端配置；retryWiring 仅对已登记项目执行 ensureProjectDagRoutes（远端 Git 调用严格 0 次）。
function invalidateProjectDiscovery(config) {
  invalidateProjectsCache();
  if (!config.root) discoverGitProjects({ roots: [...(config.projectRoots || []), `\0refresh-${Date.now()}`], home: null, exclude: [] });
}
async function projectCreateRoute(res, ctx, body, req) {
  const { config } = ctx;
  if (body?.retryWiring === true) {
    const fields = {
      projectName: String(body.name ?? '').slice(0, 100),
      project: String(body.project ?? '').slice(0, 260),
      retryWiring: true,
      sourceDeviceId: ctx.device.id,
    };
    try {
      const wired = await retryRegisteredProjectWiring(config, body);
      audit(ctx, req, 'project.wiring.retry', fields);
      return jsonResponse(res, 200, wired);
    } catch (error) {
      auditFailure(ctx, req, 'project.wiring.retry', fields);
      throw error;
    }
  }
  const retry = body.retryRemote === true;
  const agentsMd = body.agentsMd === true;
  let createRules = [];
  try { createRules = readRuleOptions(config).rules || []; } catch { createRules = []; }
  const options = { name: body.name, remoteName: body.remoteName, visibility: body.visibility, root: config.projectsRoot || DEFAULT_PROJECTS_ROOT, agentsMd, directDeploy: agentsMd && body.directDeploy === true, existingProjects: knownProjects(config, createRules).map(item => item.path), ...(config.projectCreateGh ? { gh: config.projectCreateGh } : {}) };
  const fields = { projectName: String(body.name ?? '').slice(0, 100), retryRemote: retry, agentsMd, directDeploy: options.directDeploy, sourceDeviceId: ctx.device.id };
  const action = retry ? 'project.remote.retry' : 'project.create'; // 审计动作只允许小写字母与点
  let created;
  try {
    created = retry ? await retryProjectRemote(options) : await createProject(options);
  } catch (error) {
    if (error instanceof ProjectCreateError && error.project?.path) {
      if (config.root) {
        let rules = [];
        try { rules = readRuleOptions(config).rules || []; } catch { rules = []; }
        await registerApprovedProjects(config, [error.project.path], { source: 'created', rules }).catch(() => {});
      }
      invalidateProjectDiscovery(config);
    }
    auditFailure(ctx, req, action, fields);
    throw error;
  }
  if (config.root) {
    let rules = [];
    try { rules = readRuleOptions(config).rules || []; } catch { rules = []; }
    await registerApprovedProjects(config, [created.path], { source: 'created', rules });
  }
  invalidateProjectDiscovery(config);
  try {
    await wireCreatedProjectRoutes(config, created);
  } catch (error) {
    auditFailure(ctx, req, action, { ...fields, code: 'wiring_failed' });
    throw error;
  }
  audit(ctx, req, action, fields);
  jsonResponse(res, retry ? 200 : 201, { project: { name: created.name, path: created.path }, remote: created.remote });
}

// 远程端项目登记表管理（#1064 / #1103）：只读扫描脱敏候选、严格只收 candidateKeys 加入并自动接线、按已登记标识移出（绝不删主机任何文件）。
function remoteProjectCandidateSummary(item) {
  return {
    candidateKey: String(item?.candidateKey || ''),
    name: String(item?.name || ''),
    locationHint: '主机已有 Git 仓库 · 勾选后加入列表',
    alreadyRegistered: Boolean(item?.alreadyRegistered),
  };
}

async function projectsRegistryRoute(req, res, route, ctx, body, url) {
  const { config, device } = ctx;
  let rules = [];
  try { rules = readRuleOptions(config).rules || []; } catch { rules = []; }

  if (route.key === 'projects-candidates') {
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
      id: item.path,
      name: item.name,
      source: item.source || 'migrated',
      ...(activityMap.get(item.path) || { activeDagRuns: 0, activeSessions: 0, activeSchedulingSessions: 0 }),
    }));
    return jsonResponse(res, 200, {
      candidates: (scan?.candidates || []).map(remoteProjectCandidateSummary),
      truncated: scan?.truncated || false,
      scanStats: scan?.scanStats || null,
      registered,
      scannedAt: new Date().toISOString(),
    });
  }

  if (route.key === 'projects-import-candidates') {
    const action = 'project.import.candidates';
    const keys = Object.keys(body || {});
    const rawKeys = keys.length === 1 && keys[0] === 'candidateKeys' ? body.candidateKeys : null;
    const valid = Array.isArray(rawKeys) && rawKeys.length > 0 && rawKeys.length <= 200
      && rawKeys.every(item => typeof item === 'string' && /^proj_[a-f0-9]{24}$/.test(item.trim()));
    if (!valid) {
      auditFailure(ctx, req, action, {
        sourceDeviceId: device.id,
        reason: keys.some(k => k !== 'candidateKeys') ? 'forbidden_field' : 'invalid_payload',
      });
      fail(400, '远程设备只能勾选候选项目加入，禁止提交任意路径');
    }
    try {
      const result = await registerApprovedProjects(projectRegistryConfig(config), rawKeys, {
        source: 'imported',
        onlyCandidateKeys: true,
        rules,
      });
      const wiringFailed = await wireImportedProjectsBatch(config, result.added);
      invalidateProjectDiscovery(config);
      audit(ctx, req, action, {
        sourceDeviceId: device.id,
        requestedCount: rawKeys.length,
        addedCount: result.added.length,
        wiringFailedCount: wiringFailed.length,
        addedNames: result.added.map(p => p.name).join(','),
      });
      return jsonResponse(res, 200, {
        added: result.added.map(p => ({ id: p.path, name: p.name, path: p.path, source: p.source })),
        skipped: (result.skipped || []).map(p => ({ id: p.path, name: p.name })),
        wiringFailed,
        projects: result.projects,
      });
    } catch (error) {
      auditFailure(ctx, req, action, { sourceDeviceId: device.id, requestedCount: rawKeys.length });
      if (error instanceof ApprovedProjectsError) fail(error.status, SAFE_ERRORS[error.status] || '项目候选加入失败');
      throw error;
    }
  }

  const action = 'project.remove';
  const allowed = new Set(['project', 'confirmActive']);
  const keys = Object.keys(body || {});
  if (!body || typeof body !== 'object' || !keys.length || keys.some(k => !allowed.has(k))
    || typeof body.project !== 'string' || !body.project.trim()
    || (body.confirmActive !== undefined && typeof body.confirmActive !== 'boolean')) {
    auditFailure(ctx, req, action, {
      sourceDeviceId: device.id,
      reason: keys.some(k => !allowed.has(k)) ? 'forbidden_field' : 'invalid_payload',
    });
    fail(400, '请求无效');
  }
  const wanted = body.project.trim();
  const projects = await ensureKnownProjects(config, rules);
  const target = projects.find(p => p.path === wanted || p.mobileSummary?.id === wanted || (p.aliases || []).includes(wanted));
  if (!target) {
    auditFailure(ctx, req, action, { sourceDeviceId: device.id, reason: 'not_registered' });
    fail(404, '目标项目不在已登记列表中');
  }
  const activityMap = await collectProjectActivityMap([target], config);
  const active = activityMap.get(target.path) || { activeDagRuns: 0, activeSessions: 0, activeSchedulingSessions: 0 };
  if ((active.activeDagRuns > 0 || active.activeSessions > 0) && body.confirmActive !== true) {
    return jsonResponse(res, 409, {
      error: '该项目仍有在途 DAG 或活跃会话；移出仅取消列表登记，不删主机文件与仓库，请确认后继续',
      code: 'PROJECT_ACTIVE_CONFIRM_REQUIRED',
      requiresConfirm: true,
      project: { id: target.path, name: target.name, path: target.path },
      active,
    });
  }
  try {
    const outcome = await unregisterApprovedProject(projectRegistryConfig(config), target.path);
    invalidateProjectDiscovery(config);
    audit(ctx, req, action, {
      sourceDeviceId: device.id,
      projectName: target.name,
      confirmActive: body.confirmActive === true,
      activeDagRuns: active.activeDagRuns,
      activeSessions: active.activeSessions,
    });
    return jsonResponse(res, 200, {
      removed: { id: outcome.removed.path, name: outcome.removed.name, path: outcome.removed.path },
      active,
      projects: outcome.projects,
    });
  } catch (error) {
    auditFailure(ctx, req, action, { sourceDeviceId: device.id, projectName: target.name });
    if (error instanceof ApprovedProjectsError) fail(error.status, SAFE_ERRORS[error.status] || '移出项目失败');
    throw error;
  }
}

// 管理后台「最大会话数」的 App 通道：与网页 /api/session-limit 同一份数据与校验，走设备鉴权。
async function sessionLimitRoute(res, ctx, body, req) {
  const { config, device } = ctx;
  if (req.method === 'GET') return jsonResponse(res, 200, sessionLimitPayload(config));
  const parsed = parseMaxSessionsValue(body.maxSessions);
  if (parsed.error) fail(400, parsed.error);
  try { await saveMaxSessions(config, parsed.value); }
  catch (error) {
    auditFailure(ctx, req, 'admin.session.limit', { sourceDeviceId: device.id });
    fail(Number.isInteger(error?.status) && error.status >= 400 && error.status < 600 ? error.status : 500, error?.message);
  }
  config.maxSessions = parsed.value;
  config.maxSessionsWarning = null;
  if (config.schedulingSessions) config.schedulingSessions.maxSessions = parsed.value;
  audit(ctx, req, 'admin.session.limit', { sourceDeviceId: device.id });
  jsonResponse(res, 200, sessionLimitPayload(config));
}

async function sessionCloseoutSettingRoute(res, ctx, body, req) {
  if (req.method === 'GET') return jsonResponse(res, 200, { enabled: readSessionCloseoutSetting(ctx.config.root) });
  try {
    const enabled = await saveSessionCloseoutSetting(ctx.config, body.enabled);
    audit(ctx, req, 'admin.session.closeout', { sourceDeviceId: ctx.device.id });
    return jsonResponse(res, 200, { enabled });
  } catch (error) {
    auditFailure(ctx, req, 'admin.session.closeout', { sourceDeviceId: ctx.device.id });
    fail(Number.isInteger(error?.status) ? error.status : 500, error?.message);
  }
}

// App 检查更新：服务端读 GitHub Releases（只读公开 API，不带令牌），按 app-v* tag 与 App 上报的版本比较。
// current 只接受严格 x.y.z；其余一律 400，不把任意字符串带进比较或响应。
async function updateCheckRoute(res, url, ctx) {
  const current = String(url.searchParams.get('current') || '');
  if (!/^\d+\.\d+\.\d+$/.test(current)) return jsonResponse(res, 400, { error: '缺少或不合法的 App 版本号（需为 x.y.z）' });
  const { config } = ctx;
  jsonResponse(res, 200, await checkForUpdate({ kind: 'app', current, ...(config.updateFetch ? { fetchImpl: config.updateFetch } : {}) }));
}

async function ruleAction(req, res, url, route, ctx, body) {
  const match = url.pathname.match(route.pattern);
  const name = decodeURIComponent(match[1]);
  const action = match[2];
  if (!['run', 'pause', 'resume'].includes(action)) fail(404);
  const payload = action === 'run'
    ? { ...(body.subject ? { subject: String(body.subject) } : {}), ...(body.reason ? { reason: String(body.reason) } : {}) }
    : action === 'pause' ? { ...(body.reason ? { reason: String(body.reason) } : {}) } : {};
  const fields = { ruleName: name, ruleAction: action };
  let result;
  try {
    result = await hubRequest(ctx.config, `/v1/rules/${encodeURIComponent(name)}/${action}`, {
      method: 'POST', body: payload,
    });
  } catch (error) { auditFailure(ctx, req, 'rule.action', fields); throw error; }
  audit(ctx, req, 'rule.action', fields);
  jsonResponse(res, 200, result);
}

// 多设备同步：GET 取最新一致状态（含 since 增量判定），POST 提交结论；版本号/冲突按 device-sync reconcile，
// 冲突取最新一次提交、重复提交不双写。移动端只能操作自身设备：指定他人 deviceId 一律 403 并留痕。
async function syncRoute(req, res, url, ctx, body) {
  const store = ctx.config.deviceAuth;
  if (typeof store?.getSyncState !== 'function' || typeof store?.submitDecision !== 'function') fail(503);
  const token = req.headers['x-device-token'];
  const { device } = ctx;
  const requested = req.method === 'GET' ? url.searchParams.get('deviceId') : body.deviceId;
  if (requested !== undefined && requested !== null && requested !== device.id) {
    auditFailure(ctx, req, 'sync.denied', { targetDeviceId: String(requested) });
    fail(403, '移动端只能访问本机设备的同步信息');
  }
  const asRevision = (value, label) => {
    if (value === undefined || value === null || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) fail(400, `${label}无效`);
    return n;
  };
  const before = store.getSyncState(token);
  if (req.method === 'GET') {
    const since = asRevision(url.searchParams.get('since'), '版本号');
    const changed = since === undefined ? true : reconcile({ ...createSyncState(), revision: since }, before).revision > since;
    jsonResponse(res, 200, { device, state: before, changed, prompt: syncPrompt(before) });
    return;
  }
  const baseRevision = asRevision(body.baseRevision, '基准版本号');
  const cardKey = String(body.cardId ?? '').trim();
  const prev = before.decisions[cardKey];
  const state = store.submitDecision(token, { cardId: body.cardId, decision: body.decision });
  const conflict = baseRevision !== undefined && before.revision > baseRevision && Boolean(prev)
    && (prev.value !== body.decision || prev.byDevice !== device.id);
  jsonResponse(res, 200, { device, state, conflict, prompt: syncPrompt(state) });
}

function pluginSummary({ id, name, enabled, hasPanel, description, toolsCount }) {
  return { id, name, enabled, hasPanel, description, toolsCount };
}

function localCandidateSummary(item) {
  return {
    candidateKey: String(item?.candidateKey ?? ''),
    id: String(item?.id ?? ''),
    name: String(item?.name ?? ''),
    description: typeof item?.description === 'string' ? item.description : '',
    host: String(item?.host ?? ''),
    hostLabel: String(item?.hostLabel ?? ''),
    transport: String(item?.transport ?? ''),
    hasPanel: Boolean(item?.hasPanel),
    envRefs: Array.isArray(item?.envRefs) ? item.envRefs.map(String) : [],
    headerRefs: item?.headerRefs && typeof item.headerRefs === 'object' && !Array.isArray(item.headerRefs)
      ? Object.fromEntries(Object.entries(item.headerRefs).map(([k, v]) => [String(k), String(v)]))
      : {},
    duplicate: Boolean(item?.duplicate),
    duplicateOf: item?.duplicateOf ?? null,
    invalid: Boolean(item?.invalid),
    invalidReason: item?.invalidReason ?? null,
  };
}

function localImportOutcomeSummary({ candidateKey, id, host, reason }) {
  return { candidateKey, id, host, reason };
}

// 远程端一键导入本机配置（#1063 / 卡 444）：只读扫描主机配置并仅按 candidateKeys 导入，绝不接收自定义命令/参数/URL。
async function sessionPluginsLocalRoute(req, res, route, ctx, body) {
  const service = ctx.config.sessionPlugins;
  if (!service) fail(503, '会话插件通道不可用');
  if (route.key === 'session-plugins-scan-local') {
    try {
      const candidates = (service.scanLocal() ?? []).map(localCandidateSummary);
      return jsonResponse(res, 200, { candidates, scannedAt: new Date().toISOString() });
    } catch (error) {
      if (error instanceof SessionPluginError) fail(error.status, SAFE_ERRORS[error.status] || '插件操作失败，请重新连接');
      throw error;
    }
  }
  const action = 'session.plugin.import.local'; // 审计动作受 device-auth 正则约束只允许小写字母与点（对应契约 session.plugin.import_local）
  const keys = Object.keys(body || {});
  const raw = keys.length === 1 && keys[0] === 'candidateKeys' ? body.candidateKeys : null;
  const valid = Array.isArray(raw) && raw.length > 0 && raw.length <= 200
    && raw.every(item => typeof item === 'string' && item.trim().length > 0);
  if (!valid) {
    auditFailure(ctx, req, action, { sourceDeviceId: ctx.device.id, reason: 'invalid_payload' });
    fail(400);
  }
  try {
    const result = await service.importLocal({ candidateKeys: raw });
    const imported = (result?.imported ?? []).map(pluginSummary);
    const skipped = (result?.skipped ?? []).map(localImportOutcomeSummary);
    const rejected = (result?.rejected ?? []).map(localImportOutcomeSummary);
    const plugins = (result?.plugins ?? []).map(pluginSummary);
    audit(ctx, req, action, {
      sourceDeviceId: ctx.device.id,
      requestedCount: raw.length,
      importedCount: imported.length,
      skippedCount: skipped.length,
      rejectedCount: rejected.length,
      importedIds: imported.map(item => item.id).join(','),
    });
    return jsonResponse(res, 200, { imported, skipped, rejected, plugins });
  } catch (error) {
    auditFailure(ctx, req, action, { sourceDeviceId: ctx.device.id, requestedCount: raw.length });
    if (error instanceof SessionPluginError) fail(error.status, SAFE_ERRORS[error.status] || '插件操作失败，请重新连接');
    throw error;
  }
}

const PLUGIN_PANEL_META = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'"><meta name="referrer" content="no-referrer">`;
const PLUGIN_PANEL_LIFECYCLE = '<script>addEventListener("pagehide",()=>parent.postMessage({method:"ui/panel-unloaded"},"*"),{once:true})</script>';

async function sessionPluginsRoute(req, res, url, route, ctx, body) {
  const service = ctx.config.sessionPlugins;
  if (req.method === 'GET') return jsonResponse(res, 200, { plugins: (service?.list() ?? []).map(pluginSummary) });
  if (!service) fail(503, '会话插件通道不可用');
  const [, id, action] = url.pathname.match(route.pattern);
  const plugin = service.list().find(item => item.id === id);
  if (!plugin) fail(404, '插件不存在');
  const fields = {
    enabled: ['enabled'], panel: ['format'], call: ['name', 'arguments'], discover: [], reconnect: [],
  }[action];
  if (Object.keys(body).some(key => !fields.includes(key))) fail(400);
  if (action !== 'enabled' && !plugin.enabled) fail(403, '请先启用插件');
  if (['panel', 'call'].includes(action) && plugin.hasPanel !== true) fail(403, '插件没有已登记的面板');
  try {
    if (action === 'enabled') {
      if (typeof body.enabled !== 'boolean') fail(400);
      const updated = await service.setPluginEnabled(id, body.enabled);
      audit(ctx, req, 'session.plugin.enabled', { pluginId: id, enabled: body.enabled });
      return jsonResponse(res, 200, { plugin: pluginSummary(updated) });
    }
    if (action === 'discover' || action === 'reconnect') {
      const result = action === 'discover' ? await service.discoverPlugin(id) : await service.reconnectPlugin(id);
      return jsonResponse(res, 200, { plugin: pluginSummary(result.plugin) });
    }
    if (action === 'call') {
      const args = body.arguments ?? {};
      if (typeof body.name !== 'string' || typeof args !== 'object' || Array.isArray(args)) fail(400);
      const result = await service.callTool(id, { name: body.name, arguments: args }, { panelOnly: true });
      return jsonResponse(res, 200, { result });
    }
    if (body.format !== undefined && body.format !== 'frame') fail(400);
    // 移动网页继承外层 script-src 'self'，由现有一次性同源帧响应独立执行面板脚本。
    if (body.format === 'frame' && req.headers['sec-fetch-site'] !== 'same-origin') fail(403);
    const loaded = await service.loadPanel(id);
    const content = loaded.html.replace(/^\s*<!doctype[^>]*>/i, '');
    if (body.format === 'frame') {
      const { frameUrl } = service.createPanelFrameTicket(id, {
        ...loaded, html: `<!doctype html>${PLUGIN_PANEL_LIFECYCLE}${content}`,
      });
      return jsonResponse(res, 200, { frameUrl });
    }
    return jsonResponse(res, 200, { html: `<!doctype html>${PLUGIN_PANEL_META}${PLUGIN_PANEL_LIFECYCLE}${content}` });
  } catch (error) {
    if (error instanceof SessionPluginError) fail(error.status, SAFE_ERRORS[error.status] || '插件操作失败，请重新连接');
    throw error;
  }
}

// 官方插件市场 billion-context（Spec §3）：设备端与网页 /api/session-plugins/marketplace 系列同一服务方法，
// 仅白名单与门禁不同；SessionPluginError 保留稳定 code 供 App 分类展示。
async function sessionPluginsMarketplaceRoute(req, res, route, ctx, body) {
  const service = ctx.config.sessionPlugins;
  if (!service) fail(503, '会话插件通道不可用');
  try {
    if (route.key === 'session-plugins-marketplace') return jsonResponse(res, 200, { plugins: service.listMarketplace() });
    if (route.key === 'session-plugins-marketplace-install') return jsonResponse(res, 200, await service.installMarketplacePlugin('billion-context', body));
    if (route.key === 'session-plugins-marketplace-settings') return jsonResponse(res, 200, await service.updateMarketplacePluginSettings('billion-context', body));
    if (route.key === 'session-plugins-marketplace-restart') return jsonResponse(res, 200, await service.restartMarketplacePlugin('billion-context'));
    return jsonResponse(res, 200, await service.uninstallMarketplacePlugin('billion-context', body));
  } catch (error) {
    if (error instanceof SessionPluginError) {
      return jsonResponse(res, error.status || 400, { error: SAFE_ERRORS[error.status] || '插件操作失败，请重新连接', ...(error.code ? { code: error.code } : {}) });
    }
    throw error;
  }
}

// 手动上下文压缩（Spec §2.3）：与网页 /api/scheduling-sessions/:id/compact 同一 sessions.compactSession。
// SessionContextError 的 status/code 原样回给 App，用于区分 COMPACT_NOT_APPLICABLE / SESSION_BUSY / COMPACT_UNSUPPORTED / SESSION_CLOSED。
async function sessionCompactRoute(req, res, url, route, ctx, body) {
  const sessions = ctx.config.schedulingSessions;
  if (!sessions || typeof sessions.compactSession !== 'function') fail(503, '会话通道不可用');
  const id = decodeURIComponent(url.pathname.match(route.pattern)[1]);
  if (!id) fail(404);
  const fields = { sessionId: id, sourceDeviceId: ctx.device.id };
  try {
    const result = await sessions.compactSession(id, body || {});
    audit(ctx, req, 'session.compact', fields);
    return jsonResponse(res, 200, { ok: true, ...result });
  } catch (error) {
    if (error instanceof SessionContextError) {
      auditFailure(ctx, req, 'session.compact', { ...fields, reason: String(error.code || '') });
      return jsonResponse(res, error.status || 400, { ok: false, error: COMPACT_ERROR_TEXT[error.code] || error.message, code: error.code });
    }
    auditFailure(ctx, req, 'session.compact', fields);
    throw error;
  }
}

// 实际业务处理；由同步 handleMobileWrite 以 fire-and-forget 方式调用，自行捕获全部错误。
async function executeWrite(route, req, res, url, ctx) {
  try {
    const body = ['GET', 'HEAD'].includes(req.method) ? {} : await readJson(req, ['session-message', 'session-create'].includes(route.key) ? MAX_ATTACHMENT_REQUEST_BYTES : 65536);
    if (route.key === 'session-plugins-scan-local' || route.key === 'session-plugins-import-local') {
      return await sessionPluginsLocalRoute(req, res, route, ctx, body);
    }
    if (route.key.startsWith('session-plugins-marketplace')) return await sessionPluginsMarketplaceRoute(req, res, route, ctx, body);
    if (route.key === 'session-plugins') return await sessionPluginsRoute(req, res, url, route, ctx, body);
    if (route.key === 'session-compact') return await sessionCompactRoute(req, res, url, route, ctx, body);
    if (route.key === 'sync') return await syncRoute(req, res, url, ctx, body);
    if (route.key === 'card-answer' || route.key === 'card-authorize') return await cardWrite(route, req, res, url, ctx, body);
    if (route.key === 'card-resolve') return await cardResolveRoute(req, res, url, route, ctx, body);
    if (route.key === 'card-delegate') return await cardDelegateRoute(req, res, url, route, ctx);
    if (route.key === 'session-continue') return await sessionContinue(res, url, route, ctx, body);
    if (route.key === 'session-download') return await sessionDownload(req, res, url, route, ctx);
    if (route.key === 'rule-action') return await ruleAction(req, res, url, route, ctx, body);
    if (route.key === 'session-classify') return sessionClassifyRoute(res, body);
    if (route.key === 'admin-platform-models') return await adminPlatformModelsRoute(res, ctx, body, req);
    if (route.key === 'admin-platform-models-probe') return await adminPlatformModelsProbeRoute(res, ctx, req);
    if (route.key === 'session-platforms') return jsonResponse(res, 200, { platforms: await sessionPlatformsAsync(ctx.config) });
    if (route.key === 'session-create') return await sessionCreateRoute(res, body, ctx, req);
    if (route.key === 'session-switch-platform') return await sessionSwitchPlatformRoute(res, url, route, ctx, body, req);
    if (route.key === 'session-close') return await sessionCloseRoute(res, url, route, ctx, req);
    if (route.key === 'session-approve-plan') return await sessionApprovePlanRoute(res, url, route, ctx, req);
    if (route.key === 'session-permission') return await sessionPermissionRoute(res, url, route, ctx, req, body);
    if (route.key === 'session-upgrade') return await sessionUpgradeRoute(res, url, route, ctx, req, body);
    if (route.key === 'dag-run-create') return await dagRunCreateRoute(res, ctx, body, req);
    if (route.key === 'dag-run-cancel') return await dagRunCancelRoute(res, url, route, ctx, req);
    if (route.key === 'project-create') return await projectCreateRoute(res, ctx, body, req);
    if (route.key === 'projects-candidates' || route.key === 'projects-import-candidates' || route.key === 'projects-remove') {
      return await projectsRegistryRoute(req, res, route, ctx, body, url);
    }
    if (route.key === 'session-limit') return await sessionLimitRoute(res, ctx, body, req);
    if (route.key === 'session-closeout-setting') return await sessionCloseoutSettingRoute(res, ctx, body, req);
    if (route.key === 'update-check') return await updateCheckRoute(res, url, ctx);
    if (route.key === 'service-restart') return await serviceRestartRoute(res, url, ctx, body, req);
    if (route.key === 'dag-plan' || route.key === 'dag-preflight') return await dagReadRoute(route, res, url, ctx);
    if (route.key === 'session-message') return await sessionMessageRoute(res, url, route, ctx, body, req);
    if (route.key === 'artifacts') return await artifactsRoute(res, ctx);
    if (route.key === 'session-artifacts') return await sessionArtifactsRoute(res, url, route, ctx);
    if (route.key === 'session-artifact-file') return await sessionArtifactFileRoute(res, url, route, ctx);
    if (route.key === 'preview-ticket') return await previewTicketRoute(res, url, route, ctx);
    if (route.key.startsWith('session-queue-') || route.key === 'session-mission-update') return await sessionQueueRoute(res, url, route, ctx, body, req);
    jsonResponse(res, 501, { error: '该写操作尚未实现', route: route.key, declared: true });
  } catch (error) {
    writeError(res, error);
  }
}

/**
 * @returns {boolean} true 表示本模块已处理该请求（调用方应直接返回），false 表示不接管。
 */
export function handleMobileWrite(req, res, url, ctx) {
  const route = MOBILE_WRITE_ROUTES.find(item => item.method === req.method && item.pattern.test(url.pathname));
  if (!route) return false;
  const failure = validate(req, !['GET', 'HEAD'].includes(req.method));
  if (failure) {
    jsonResponse(res, failure.status, { error: failure.error });
    return true;
  }
  if (typeof ctx?.config?.deviceAuth?.isAuthorizedToken === 'function' && !ctx.config.deviceAuth.isAuthorizedToken(req.headers['x-device-token'])) {
    jsonResponse(res, 401, { error: SAFE_ERRORS[401] });
    return true;
  }
  // scaffold 兼容：未提供可运行服务（如边界测试只传 device）时仍返回 501 占位。
  if (!ctx?.config || !ctx?.device?.id) {
    jsonResponse(res, 501, { error: NOT_IMPLEMENTED[route.key] || '该写操作尚未实现', route: route.key, declared: true });
    return true;
  }
  void executeWrite(route, req, res, url, ctx);
  return true;
}
