// ArkWeb 自定义协议拦截器：拦截 nomoto://console/* 同源加载控制台静态资源，并按与 desktopDevicePath 完全同构的白名单映射 /api/mobile/*。
import { webview } from '@kit.ArkWeb';
import { isNativeArkWebController } from './ConsoleTabPool';
import type { TaggedWebController, TabFoldMode, WebControllerLike } from './ConsoleTabPool';
import { copyStringRecord, decodeHarmonyUtf8, encodeHarmonyUtf8, getHarmonyQueryParam, parseHarmonyUrl } from './HarmonyTunnelClient';
import type { ParsedHarmonyUrl } from './HarmonyTunnelClient';
import {
  artifactMimeForPath,
  sanitizeShareFileName,
  shareArtifactBytes,
  triggerHapticFeedback,
  validateArtifactActionInput,
  verifyOperationWithSystemAuth,
} from './NativeCapabilities';
import type {
  ArtifactShareResult,
  BiometricAuthResult,
  HapticPattern,
  HapticResult,
  OperationAuthAction,
  OperationAuthRequest,
} from './NativeCapabilities';

export const CONSOLE_ORIGIN = 'nomoto://console';
export const CONSOLE_SCHEME_PREFIX = 'nomoto://console/';
export const OPERATION_AUTH_FAILED_MESSAGE = '验证未通过，操作未执行';
const DEVICE_API = '/api/mobile';
const SHARE_ARTIFACT_NATIVE_PATH = '/__harmony_native__/share-artifact';
const HAPTIC_NATIVE_PATH = '/__harmony_native__/haptic';
const TOPBAR_NATIVE_PATH = '/__harmony_native__/topbar';
const HARMONY_WRITE_AUTH_STYLE_ID = 'harmony-native-write-auth-style';
const HARMONY_SHARE_CHUNK_BYTES = 8 * 1024 * 1024;
const HARMONY_SHARE_MAX_BYTES = 300 * 1024 * 1024;
const HARMONY_PREVIEW_CHUNK_BYTES = 1024 * 1024;
const HARMONY_PREVIEW_MAX_BYTES = 20 * 1024 * 1024;

let harmonyActiveConsoleProvider: (() => string) | null = null;

export function setHarmonyActiveConsoleProvider(provider: (() => string) | null): void {
  harmonyActiveConsoleProvider = provider;
}

export interface OperationAuthMatch {
  action: OperationAuthAction;
  targetId: string;
  label: string;
}

export function matchOperationAuthRule(method: string, pathname: string): OperationAuthMatch | null {
  if (method !== 'POST') return null;
  const approveMatch = /^\/api\/scheduling-sessions\/([^/]+)\/approve-plan$/.exec(pathname);
  if (approveMatch) {
    let targetId = approveMatch[1];
    try { targetId = decodeURIComponent(approveMatch[1]); } catch { targetId = approveMatch[1]; }
    const out: OperationAuthMatch = { action: 'approve-plan', targetId: targetId, label: '放行计划' };
    return out;
  }
  const cancelMatch = /^\/api\/dag-runs\/([a-zA-Z0-9_-]+)\/cancel$/.exec(pathname);
  if (cancelMatch) {
    const out: OperationAuthMatch = { action: 'dag-cancel', targetId: cancelMatch[1], label: '取消运行' };
    return out;
  }
  return null;
}

interface RouteOperationRule {
  verb: string;
  pattern: RegExp;
  replacement: string;
}

function op(verb: string, pattern: RegExp, replacement: string): RouteOperationRule {
  const rule: RouteOperationRule = { verb: verb, pattern: pattern, replacement: replacement };
  return rule;
}

const PUBLIC_READS = new Set<string>([
  'state', 'projects', 'rules', 'dag-runs', 'archive', 'closeouts',
  'session-archives', 'detours', 'serial-progress', 'project-usage', 'source-audits',
]);

const OPERATIONS: RouteOperationRule[] = [
  op('GET', /^\/session-plugins$/, '/desktop-plugins'),
  op('GET', /^\/session-plugins\/scan-local$/, '/session-plugins/scan-local'),
  op('POST', /^\/session-plugins\/import-local$/, '/session-plugins/import-local'),
  op('GET', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/panel-frame$/, '/desktop-plugins/$1/panel-frame'),
  op('POST', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/(panel|call)$/, '/desktop-plugins/$1/$2'),
  op('GET', /^\/session-plugins\/marketplace$/, '/session-plugins/marketplace'),
  op('POST', /^\/session-plugins\/billion-context\/install$/, '/session-plugins/billion-context/install'),
  op('PATCH', /^\/session-plugins\/billion-context\/settings$/, '/session-plugins/billion-context/settings'),
  op('PUT', /^\/session-plugins\/billion-context\/settings$/, '/session-plugins/billion-context/settings'),
  op('POST', /^\/session-plugins\/billion-context\/restart$/, '/session-plugins/billion-context/restart'),
  op('DELETE', /^\/session-plugins\/billion-context$/, '/session-plugins/billion-context'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/compact$/, '/sessions/$1/compact'),
  op('GET', /^\/(session-platforms|session-limit|session-closeout-setting|dag-plan|dag-preflight)$/, '/$1'),
  op('GET', /^\/update-check$/, '/console-update-check'),
  op('GET', /^\/hub-update-check$/, '/hub-update-check'),
  op('PUT', /^\/(session-limit|session-closeout-setting)$/, '/$1'),
  op('GET', /^\/admin\/(platform-models)$/, '/admin/$1'),
  op('GET', /^\/admin\/(service-restart)$/, '/$1'),
  op('PUT', /^\/admin\/(platform-models)$/, '/admin/$1'),
  op('POST', /^\/admin\/platform-models\/probe$/, '/admin/platform-models/probe'),
  op('GET', /^\/admin\/platform-models\/probe$/, '/admin/platform-models/probe'),
  op('POST', /^\/admin\/(service-restart)$/, '/$1'),
  op('POST', /^\/(dag-runs|projects|source-audits|session-classify)$/, '/$1'),
  op('POST', /^\/dag-runs\/([a-zA-Z0-9_-]+)\/cancel$/, '/dag-runs/$1/cancel'),
  op('GET', /^\/projects\/candidates$/, '/projects/candidates'),
  op('POST', /^\/projects\/(import-candidates|remove)$/, '/projects/$1'),
  op('POST', /^\/source-audits\/([^/]+)\/decision$/, '/source-audits/$1/decision'),
  op('POST', /^\/cards\/([^/]+)\/(answer|authorize|resolve|delegate)$/, '/cards/$1/$2'),
  op('POST', /^\/rules\/([^/]+)\/(run|pause|resume)$/, '/rules/$1/$2'),
  op('POST', /^\/scheduling-sessions$/, '/sessions'),
  op('GET', /^\/archive\/(artifacts|file|download)$/, '/archive/$1'),
  op('HEAD', /^\/archive\/download$/, '/archive/download'),
  op('GET', /^\/scheduling-sessions\/([^/]+)\/(artifacts|download|file)$/, '/sessions/$1/$2'),
  op('HEAD', /^\/scheduling-sessions\/([^/]+)\/download$/, '/sessions/$1/download'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/(continue|close|approve-plan|dispatch-plan|messages|upgrade|design-confirm|design-challenge)$/, '/sessions/$1/$2'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/(permissions|decisions)\/([^/]+)$/, '/sessions/$1/$2/$3'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/(move|steer)$/, '/sessions/$1/queue/$2/$3'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/queue\/clear$/, '/sessions/$1/queue/clear'),
  op('PUT', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'),
  op('PUT', /^\/scheduling-sessions\/([^/]+)\/mission$/, '/sessions/$1/mission'),
  op('DELETE', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'),
];

const STATIC_MIME = new Map<string, string>();
STATIC_MIME.set('.html', 'text/html; charset=utf-8');
STATIC_MIME.set('.mjs', 'text/javascript; charset=utf-8');
STATIC_MIME.set('.css', 'text/css; charset=utf-8');
STATIC_MIME.set('.svg', 'image/svg+xml; charset=utf-8');

const CONSOLE_CSP = "default-src 'self' nomoto://console; connect-src 'self' nomoto://console; img-src 'self' nomoto://console data: blob:; style-src 'self' nomoto://console 'unsafe-inline'; frame-src 'self' nomoto://console; object-src 'none'; base-uri 'none'; form-action 'none'";
const PLUGIN_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
const PREVIEW_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
const PREVIEW_ERROR_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";
const PARTITION_BOOTSTRAP_PATH = '/__harmony_partition__.mjs';

function lowerCaseHeaders(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = raw[k];
    if (typeof v === 'string') {
      out[k.toLowerCase()] = v;
    }
  }
  return out;
}

// 与 desktop/src/device-view.mjs describeUnavailableOperation 同口径的不可用操作分类。
export function describeUnavailableOperation(method: string, pathname: string): string {
  const verb = String(method ?? 'GET').toUpperCase();
  if (verb === 'POST' && /^\/api\/dag-runs\/[^/]+(?:\/slots\/[^/]+)?\/slot-release$/.test(pathname)) {
    return '释放槽位属于高风险操作，仅限本机控制台浏览器完成';
  }
  if (verb === 'POST' && /^\/api\/dag-runs\/[^/]+\/revive$/.test(pathname)) {
    return '复活失败节点属于高风险操作，仅限本机控制台浏览器完成';
  }
  if (verb === 'POST' && /^\/api\/dag-runs\/[^/]+\/reconcile-delivery$/.test(pathname)) {
    return '外部交付对账仅限本机控制台浏览器完成';
  }
  if (pathname === '/api/devices' || pathname.startsWith('/api/devices/')) {
    return '设备绑定与授权管理仅限本机控制台浏览器完成';
  }
  if (verb === 'POST' && /^\/api\/scheduling-sessions\/[^/]+\/mission\/reconcile$/.test(pathname)) {
    return '会话主线外部对账仅限本机控制台浏览器完成';
  }
  if (verb === 'POST' && /^\/api\/runs\/[^/]+\/cancel$/.test(pathname)) {
    return '取消单次执行记录仅限本机控制台浏览器完成';
  }
  return '此操作需要在控制台浏览器中完成';
}

const SESSION_CREATE_TIMEOUT_MS = 30000;

interface SchemeErrorLike {
  code?: number | string;
  name?: string;
  message?: string;
}

function isTimeoutForwardError(err: Object): boolean {
  if (err && typeof err === 'object') {
    const info = err as SchemeErrorLike;
    const numCode = Number(info.code);
    if (Number.isFinite(numCode) && numCode === 2300028) return true;
    const codeStr = info.code !== undefined && info.code !== null ? String(info.code) : '';
    const nameStr = typeof info.name === 'string' ? info.name : '';
    const msgStr = typeof info.message === 'string' ? info.message : '';
    const combined = `${codeStr} ${nameStr} ${msgStr}`;
    if (/\b2300028\b|AbortError|TimeoutError|DIRECT_CONNECT_TIMEOUT|timed?\s*out|ETIMEDOUT|RESPONSE_STREAM_ERROR/i.test(combined)) {
      return true;
    }
  }
  const text = String(err ?? '');
  return /\b2300028\b|AbortError|TimeoutError|DIRECT_CONNECT_TIMEOUT|timed?\s*out|ETIMEDOUT|RESPONSE_STREAM_ERROR/i.test(text);
}

function isUncertainSessionCreateResponse(status: number, contentType: string, body: string): boolean {
  if (status === 504) return true;
  if (status >= 500 && contentType !== '' && !/^application\/json(?:;|$)/i.test(contentType)) return true;
  if (status !== 502) return false;
  const trimmed = String(body ?? '').trim();
  if (!trimmed) return true;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, Object>;
    const code = typeof parsed?.code === 'string' ? parsed.code : '';
    if (code === 'HOST_OFFLINE' || code === 'SESSION_CREATE_UNCERTAIN') return true;
    const msg = typeof parsed?.error === 'string' ? parsed.error : '';
    return !msg || /bad gateway|gateway|timed?\s*out|超时|连接中断|无法连接|不可达/i.test(msg);
  } catch {
    return true;
  }
}

function sessionCreateUncertainReply(): SchemeResponse {
  return jsonReply(
    502,
    '控制台响应超时或连接中断，会话可能已在后台创建，请先刷新会话列表确认，避免重复创建',
    'SESSION_CREATE_UNCERTAIN',
  );
}

// 与 desktop/src/device-view.mjs desktopDevicePath 完全同构的设备白名单映射，硬拦截 /api/devices 等管理路由。
export function harmonyDevicePath(method: string, pathname: string): string | null {
  if (!pathname.startsWith('/api/') || /%2f|%5c|%25/i.test(pathname)) return null;
  const route = pathname.slice(4);
  if (method === 'GET' && PUBLIC_READS.has(route.slice(1))) return `${DEVICE_API}/api${route}`;
  if (method === 'GET' && route === '/scheduling-sessions') return `${DEVICE_API}/api/sessions`;
  if (method === 'GET' && /^\/dag-runs\/[a-zA-Z0-9_-]+$/.test(route)) return `${DEVICE_API}/api${route}`;
  for (let i = 0; i < OPERATIONS.length; i += 1) {
    const rule = OPERATIONS[i];
    if (rule.verb === method && rule.pattern.test(route)) {
      return DEVICE_API + route.replace(rule.pattern, rule.replacement);
    }
  }
  return null;
}

export function injectHarmonyShellAttributes(html: string, foldMode: TabFoldMode, storagePartition?: string): string {
  const mode = foldMode === 'outer' ? 'outer' : 'inner';
  const safePart = typeof storagePartition === 'string' ? storagePartition.replace(/[^A-Za-z0-9._-]/g, '') : '';
  const partAttr = safePart ? ` data-storage-partition="${safePart}"` : '';
  const withHtmlAttrs = html.replace(/<html\b([^>]*)>/i, (_full: string, attrs: string): string => {
    const cleaned = String(attrs ?? '')
      .replace(/\s*data-shell="[^"]*"/gi, '')
      .replace(/\s*data-fold-mode="[^"]*"/gi, '')
      .replace(/\s*data-storage-partition="[^"]*"/gi, '');
    return `<html${cleaned} data-shell="harmony" data-fold-mode="${mode}"${partAttr}>`;
  });
  const hideStyle = `<style id="${HARMONY_WRITE_AUTH_STYLE_ID}">html[data-shell="harmony"] #dag-detail [data-slot-release],html[data-shell="harmony"] #dag-detail label.confirm-check:has([data-slot-verify]),html[data-shell="harmony"] #dag-detail [data-slot-verify],html[data-shell="harmony"] #dag-detail [data-dag-revive]{display:none !important;}</style>`;
  const bootTag = `<script src="${PARTITION_BOOTSTRAP_PATH}"></script>`;
  const injection = `${withHtmlAttrs.includes(HARMONY_WRITE_AUTH_STYLE_ID) ? '' : hideStyle}${withHtmlAttrs.includes(PARTITION_BOOTSTRAP_PATH) ? '' : bootTag}`;
  if (!injection) return withHtmlAttrs;
  return withHtmlAttrs.replace(/<head\b([^>]*)>/i, `<head$1>${injection}`);
}

function buildPartitionIsolationScript(partition?: string): string {
  const lines: string[] = [];
  if (partition) {
    const prefix = `${partition.replace(/[^A-Za-z0-9._-]/g, '_')}:`;
    lines.push(
      `(() => {`,
      `  const PREFIX = ${JSON.stringify(prefix)};`,
      `  window.__NOMOTO_STORAGE_PARTITION__ = ${JSON.stringify(partition)};`,
      `  for (const name of ['localStorage', 'sessionStorage']) {`,
      `    try {`,
      `      const raw = window[name];`,
      `      if (!raw) continue;`,
      `      const scoped = {`,
      `        getItem: k => raw.getItem(PREFIX + String(k)),`,
      `        setItem: (k, v) => raw.setItem(PREFIX + String(k), String(v)),`,
      `        removeItem: k => raw.removeItem(PREFIX + String(k)),`,
      `        clear: () => {`,
      `          const keys = [];`,
      `          for (let i = 0; i < raw.length; i += 1) {`,
      `            const key = raw.key(i);`,
      `            if (key && key.startsWith(PREFIX)) keys.push(key);`,
      `          }`,
      `          for (const key of keys) raw.removeItem(key);`,
      `        },`,
      `      };`,
      `      Object.defineProperty(window, name, { configurable: true, get: () => scoped });`,
      `    } catch { /* ignore locked storage */ }`,
      `  }`,
      `})();`,
    );
  }
  lines.push(
    `(() => {`,
    `  if (window.__NOMOTO_HARMONY_NATIVE_INSTALLED__) return;`,
    `  window.__NOMOTO_HARMONY_NATIVE_INSTALLED__ = true;`,
    `  const pulseWeb = pattern => {`,
    `    try {`,
    `      if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {`,
    `        navigator.vibrate(pattern === 'error' ? [35, 65, 35] : 25);`,
    `      }`,
    `    } catch { /* ignore */ }`,
    `  };`,
    `  const nativeFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;`,
    `  const shareArtifact = async (sessionId, filePath) => {`,
    `    if (!nativeFetch) return { ok: false, shared: false, error: 'FETCH_UNAVAILABLE' };`,
    `    const res = await nativeFetch(${JSON.stringify(SHARE_ARTIFACT_NATIVE_PATH)}, {`,
    `      method: 'POST',`,
    `      headers: { 'content-type': 'application/json', 'x-console-request': '1' },`,
    `      body: JSON.stringify({ sessionId: String(sessionId || ''), path: String(filePath || '') }),`,
    `    });`,
    `    try { return await res.json(); } catch { return { ok: res.ok, shared: res.ok }; }`,
    `  };`,
    `  const vibrate = async pattern => {`,
    `    const normalized = pattern === 'error' ? 'error' : 'success';`,
    `    pulseWeb(normalized);`,
    `    if (!nativeFetch) return { ok: true, pattern: normalized };`,
    `    try {`,
    `      const res = await nativeFetch(${JSON.stringify(HAPTIC_NATIVE_PATH)}, {`,
    `        method: 'POST',`,
    `        headers: { 'content-type': 'application/json', 'x-console-request': '1' },`,
    `        body: JSON.stringify({ pattern: normalized }),`,
    `      });`,
    `      return await res.json();`,
    `    } catch { return { ok: false, pattern: normalized }; }`,
    `  };`,
    `  const topbarRequest = async (action, consoleId) => {`,
    `    if (!nativeFetch || window !== window.top) return { ok: false };`,
    `    const res = await nativeFetch(${JSON.stringify(TOPBAR_NATIVE_PATH)}, {`,
    `      method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' },`,
    `      body: JSON.stringify({ action, consoleId }),`,
    `    });`,
    `    if (!res.ok) return { ok: false };`,
    `    return res.json();`,
    `  };`,
    `  const topbarState = () => topbarRequest('state');`,
    `  window.nomotoHarmonyNative = Object.freeze({ shareArtifact, vibrate, topbarState, topbarAction: topbarRequest });`,
    `  if (nativeFetch) {`,
    `    window.fetch = async (input, init) => {`,
    `      const urlStr = typeof input === 'string' ? input : (input && typeof input.url === 'string' ? input.url : '');`,
    `      const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();`,
    `      const isMsg = method === 'POST' && /\\/api\\/scheduling-sessions\\/[^/]+\\/messages(?:\\?|$)/.test(urlStr);`,
    `      const isCancel = method === 'POST' && /\\/api\\/dag-runs\\/[a-zA-Z0-9_-]+\\/cancel(?:\\?|$)/.test(urlStr);`,
    `      const isApprove = method === 'POST' && /\\/api\\/scheduling-sessions\\/[^/]+\\/approve-plan(?:\\?|$)/.test(urlStr);`,
    `      try {`,
    `        const res = await nativeFetch(input, init);`,
    `        if (isMsg) pulseWeb(res.ok ? 'success' : 'error');`,
    `        if ((isCancel || isApprove) && res.status === 403) {`,
    `          pulseWeb('error');`,
    `          try {`,
    `            const selector = isCancel ? '[data-dag-cancel]' : '[data-approve-plan]';`,
    `            document.querySelectorAll(selector).forEach(btn => { if (btn && 'disabled' in btn) btn.disabled = false; });`,
    `          } catch { /* ignore */ }`,
    `        }`,
    `        return res;`,
    `      } catch (err) {`,
    `        if (isMsg || isCancel || isApprove) pulseWeb('error');`,
    `        throw err;`,
    `      }`,
    `    };`,
    `  }`,
    `  document.addEventListener('click', event => {`,
    `    const btn = event.target && event.target.closest ? event.target.closest('[data-harmony-share],[data-action="share-artifact"]') : null;`,
    `    if (!btn) return;`,
    `    const sid = btn.getAttribute('data-session-id') || '';`,
    `    const fpath = btn.getAttribute('data-path') || '';`,
    `    if (!sid || !fpath) return;`,
    `    event.preventDefault();`,
    `    void shareArtifact(sid, fpath);`,
    `  });`,
    `})();`,
  );
  return lines.join('\n');
}

export interface SchemeRequest {
  url: string;
  method?: string;
  isMainFrame?: boolean;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
}

export interface SchemeResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBytes?: Uint8Array | null;
}

export type SchemeHandlerFn = (request: SchemeRequest) => Promise<SchemeResponse>;

export interface ForwardApiInit {
  method: string;
  headers: Record<string, string>;
  body?: string | Uint8Array | null;
  timeoutMs?: number;
}

export interface ForwardApiResponse {
  status: number;
  headers?: Record<string, string>;
  body: string;
  bodyBytes?: Uint8Array | null;
}

export interface NomotoSchemeHandlerDeps {
  consoleId: string;
  storagePartition?: string;
  getFoldMode: () => TabFoldMode;
  canAccess: () => boolean;
  getDeviceToken: (consoleId: string) => string | null;
  readStaticAsset: (relativePath: string) => string | null;
  forwardApi: (targetPathWithQuery: string, init: ForwardApiInit) => Promise<ForwardApiResponse>;
  verifyOperationAuth?: (req: OperationAuthRequest) => Promise<BiometricAuthResult>;
  getActiveConsoleId?: () => string;
  getOperationTargetFingerprint?: (req: OperationAuthRequest) => string;
  triggerHaptic?: (pattern: HapticPattern) => Promise<HapticResult>;
  shareArtifact?: (fileName: string, bytes: Uint8Array, mimeType: string) => Promise<ArtifactShareResult>;
  getTopbarState?: () => Promise<HarmonyTopbarState>;
  performTopbarAction?: (action: string, consoleId: string) => Promise<boolean>;
}

export interface HarmonyTopbarConsole {
  consoleId: string;
  title: string;
}

export interface HarmonyTopbarState {
  activeConsoleId: string;
  tabs: HarmonyTopbarConsole[];
  routeState: string;
  offline: boolean;
  notificationEnabled: boolean | null;
  fontScale: number;
}

interface TopbarRequestPayload {
  action?: string;
  consoleId?: string;
}

interface TopbarActionResult {
  ok: boolean;
}

interface SchemeErrorJsonPayload {
  error: string;
  code?: string;
}

interface PreviewTicketRequestPayload {
  path: string;
}

interface PreviewTicketResponsePayload {
  ticket?: string;
  error?: string;
}

interface ShareArtifactRequestPayload {
  sessionId?: string;
  path?: string;
}

interface HapticRequestPayload {
  pattern?: string;
}

function decodeRequestBodyText(body?: string | Uint8Array | null): string {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) return decodeHarmonyUtf8(body);
  return '';
}

interface ForwardArtifactBytesResult {
  ok: boolean;
  status: number;
  bytes?: Uint8Array;
  body: string;
  error?: string;
}

function isUnexpectedHtmlDownloadType(headers?: Record<string, string>): boolean {
  const ct = lowerCaseHeaders(headers)['content-type'] ?? '';
  if (!ct) return false;
  return !/^(?:text\/html|application\/octet-stream)(?:;|$)/i.test(ct.trim());
}

async function fetchArtifactBytesViaForwardApi(
  forwardApi: (targetPathWithQuery: string, init: ForwardApiInit) => Promise<ForwardApiResponse>,
  downloadPath: string,
  token: string,
  chunkBytes: number,
  maxBytes: number,
  tooLargeMessage: string,
  failLabel: string,
  rejectUnexpectedPreviewType: boolean = false,
): Promise<ForwardArtifactBytesResult> {
  const firstHeaders: Record<string, string> = {
    'x-device-token': token,
    'x-console-request': '1',
    'range': `bytes=0-${chunkBytes - 1}`,
  };
  const firstInit: ForwardApiInit = { method: 'GET', headers: firstHeaders };
  const firstRes = await forwardApi(downloadPath, firstInit);
  if (firstRes.status < 200 || firstRes.status >= 300) {
    const errRes: ForwardArtifactBytesResult = {
      ok: false,
      status: firstRes.status >= 400 ? firstRes.status : 502,
      body: firstRes.body ?? '',
      error: `读取产物失败，无法${failLabel}`,
    };
    return errRes;
  }
  if (rejectUnexpectedPreviewType && isUnexpectedHtmlDownloadType(firstRes.headers)) {
    const badType: ForwardArtifactBytesResult = {
      ok: false,
      status: 502,
      body: '',
      error: '控制台未返回 HTML 预览内容，请下载后查看',
    };
    return badType;
  }
  let bytes = responseBodyToBytes(firstRes);
  if (firstRes.status === 206) {
    const upHeaders = lowerCaseHeaders(firstRes.headers);
    const total = parseRangeTotal(upHeaders['content-range']);
    if (total <= 0) {
      const badSize: ForwardArtifactBytesResult = {
        ok: false,
        status: 502,
        body: '',
        error: `${failLabel}失败（无法确定文件大小）`,
      };
      return badSize;
    }
    if (total > maxBytes) {
      const overMax: ForwardArtifactBytesResult = {
        ok: false,
        status: 413,
        body: '',
        error: tooLargeMessage,
      };
      return overMax;
    }
    const whole = new Uint8Array(total);
    whole.set(bytes, 0);
    let filled = bytes.byteLength;
    while (filled < total) {
      const last = Math.min(filled + chunkBytes, total) - 1;
      const partHeaders: Record<string, string> = {
        'x-device-token': token,
        'x-console-request': '1',
        'range': `bytes=${filled}-${last}`,
      };
      const partInit: ForwardApiInit = { method: 'GET', headers: partHeaders };
      const partRes = await forwardApi(downloadPath, partInit);
      if (partRes.status !== 206) {
        const partErr: ForwardArtifactBytesResult = {
          ok: false,
          status: 502,
          body: partRes.body ?? '',
          error: `读取产物分块失败，无法${failLabel}`,
        };
        return partErr;
      }
      if (rejectUnexpectedPreviewType && isUnexpectedHtmlDownloadType(partRes.headers)) {
        const badPartType: ForwardArtifactBytesResult = {
          ok: false,
          status: 502,
          body: '',
          error: '控制台未返回 HTML 预览内容，请下载后查看',
        };
        return badPartType;
      }
      const chunk = responseBodyToBytes(partRes);
      if (chunk.byteLength === 0 || filled + chunk.byteLength > total) {
        const chunkBad: ForwardArtifactBytesResult = {
          ok: false,
          status: 502,
          body: '',
          error: `产物分块大小异常，无法${failLabel}`,
        };
        return chunkBad;
      }
      whole.set(chunk, filled);
      filled += chunk.byteLength;
    }
    bytes = whole;
  }
  if (bytes.byteLength > maxBytes) {
    const tooBig: ForwardArtifactBytesResult = {
      ok: false,
      status: 413,
      body: '',
      error: tooLargeMessage,
    };
    return tooBig;
  }
  const okOut: ForwardArtifactBytesResult = {
    ok: true,
    status: 200,
    bytes: bytes,
    body: '',
  };
  return okOut;
}

function responseBodyToBytes(res: ForwardApiResponse): Uint8Array {
  if (res.bodyBytes instanceof Uint8Array) return res.bodyBytes;
  return encodeHarmonyUtf8(res.body ?? '');
}

function parseRangeTotal(headerValue?: string): number {
  const raw = String(headerValue ?? '');
  const slash = raw.lastIndexOf('/');
  if (slash < 0) return 0;
  const total = Number(raw.slice(slash + 1).trim());
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

function jsonOkReply(payload: Object, status: number = 200): SchemeResponse {
  const headers: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  const res: SchemeResponse = {
    status: status,
    headers: headers,
    body: JSON.stringify(payload),
  };
  return res;
}

function isTrustedNativeFetchHeaders(inHeaders: Record<string, string>): boolean {
  if (inHeaders['x-console-request'] !== '1') return false;
  const fetchSite = inHeaders['sec-fetch-site'];
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false;
  const origin = inHeaders['origin'];
  if (origin && origin !== CONSOLE_ORIGIN) return false;
  const referer = inHeaders['referer'];
  if (referer && !referer.startsWith(CONSOLE_SCHEME_PREFIX)) return false;
  return true;
}

function jsonReply(status: number, errorText: string, errorCode?: string, extraHeaders?: Record<string, string>): SchemeResponse {
  const baseHeaders: Record<string, string> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  const payload: SchemeErrorJsonPayload = { error: errorText };
  if (errorCode) {
    payload.code = errorCode;
  }
  const res: SchemeResponse = {
    status: status,
    headers: copyStringRecord(baseHeaders, extraHeaders),
    body: JSON.stringify(payload),
  };
  return res;
}

function escapeHarmonyHtml(text: string): string {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildHarmonyPreviewErrorHtml(message: string): string {
  const safeMsg = escapeHarmonyHtml(message);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>无法在线预览</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#f5f6f8;color:#1d2129;font:15px/1.6 sans-serif}.card{max-width:440px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px;text-align:center}h1{margin:0 0 10px;font-size:18px}p{margin:0;font-size:14px;color:#4b5563;word-break:break-word}.hint{margin-top:14px;font-size:12.5px;color:#6b7280}</style></head><body><main class="card" role="alert"><h1>无法在线预览</h1><p>${safeMsg}</p><p class="hint">可使用顶部「下载」按钮保存到本地查看</p></main></body></html>`;
}

function wantsHarmonyHtmlPreviewError(inHeaders: Record<string, string>): boolean {
  const dest = String(inHeaders['sec-fetch-dest'] ?? '').toLowerCase();
  if (dest === 'iframe' || dest === 'document') return true;
  return String(inHeaders['accept'] ?? '').toLowerCase().includes('text/html');
}

function extractHarmonyJsonError(body: string, status: number, fallback: string): string {
  const defaultMsg = status === 413 ? '该 HTML 文件超过 20MB 在线预览上限，请下载后查看' : fallback;
  try {
    const parsed: PreviewTicketResponsePayload = JSON.parse(body) as PreviewTicketResponsePayload;
    if (typeof parsed.error === 'string' && parsed.error.trim().length > 0) {
      return parsed.error.trim();
    }
  } catch { /* 非 JSON 响应体回退默认文案 */ }
  return defaultMsg;
}

function previewErrorReply(status: number, message: string, wantsHtml: boolean, headOnly: boolean): SchemeResponse {
  if (wantsHtml) {
    const htmlHeaders: Record<string, string> = {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-security-policy': PREVIEW_ERROR_CSP,
    };
    const res: SchemeResponse = {
      status: status,
      headers: htmlHeaders,
      body: headOnly ? '' : buildHarmonyPreviewErrorHtml(message),
    };
    return res;
  }
  if (headOnly) {
    const headHeaders: Record<string, string> = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };
    const res: SchemeResponse = {
      status: status,
      headers: headHeaders,
      body: '',
    };
    return res;
  }
  return jsonReply(status, message);
}

function isSvgPreviewPath(filePath: string): boolean {
  return /\.svg$/i.test(String(filePath ?? '').trim());
}

export function createNomotoSchemeHandler(deps: NomotoSchemeHandlerDeps): SchemeHandlerFn {
  return async (request: SchemeRequest): Promise<SchemeResponse> => {
    const parsed: ParsedHarmonyUrl | null = parseHarmonyUrl(request.url);
    if (!parsed) {
      return jsonReply(400, '无效请求地址');
    }
    if (parsed.protocol !== 'nomoto:' || parsed.host !== 'console' || !deps.canAccess()) {
      return jsonReply(403, '请先解锁 NoMoTo');
    }
    const token = deps.getDeviceToken(deps.consoleId);
    if (!token) {
      return jsonReply(401, '设备授权已失效，请重新绑定');
    }

    const method = String(request.method ?? 'GET').toUpperCase();
    const pathname = parsed.pathname;
    const search = parsed.search;
    const inHeaders = lowerCaseHeaders(request.headers);

    const resolveActiveConsoleId = (): string => {
      if (deps.getActiveConsoleId) return String(deps.getActiveConsoleId() ?? '').trim();
      if (harmonyActiveConsoleProvider) return String(harmonyActiveConsoleProvider() ?? '').trim();
      return deps.consoleId;
    };

    const fireHaptic = async (pattern: HapticPattern): Promise<HapticResult> => {
      try {
        if (deps.triggerHaptic) {
          return await deps.triggerHaptic(pattern);
        }
        return await triggerHapticFeedback(pattern);
      } catch {
        const failed: HapticResult = { ok: false, pattern: pattern, pulses: 0, error: 'HAPTIC_FAILED' };
        return failed;
      }
    };

    if (method === 'GET' && pathname === PARTITION_BOOTSTRAP_PATH) {
      const bootHeaders: Record<string, string> = {
        'content-type': 'text/javascript; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      };
      const bootRes: SchemeResponse = {
        status: 200,
        headers: bootHeaders,
        body: buildPartitionIsolationScript(deps.storagePartition),
      };
      return bootRes;
    }

    if (pathname === TOPBAR_NATIVE_PATH) {
      const referer = inHeaders['referer'];
      const source = referer ? parseHarmonyUrl(referer) : null;
      if (method !== 'POST' || !isTrustedNativeFetchHeaders(inHeaders)
        || (referer && (!source || (source.pathname !== '/' && source.pathname !== '/index.html')))
        || resolveActiveConsoleId() !== deps.consoleId) {
        return jsonReply(403, '拒绝非活跃主框架顶栏调用');
      }
      let payload: TopbarRequestPayload;
      try {
        payload = JSON.parse(decodeRequestBodyText(request.body)) as TopbarRequestPayload;
      } catch {
        return jsonReply(400, '无效顶栏请求');
      }
      if (!payload || typeof payload.action !== 'string') return jsonReply(400, '无效顶栏动作');
      if (payload.action === 'state' && deps.getTopbarState) {
        const snapshot = await deps.getTopbarState();
        if (resolveActiveConsoleId() !== deps.consoleId || !deps.canAccess()) return jsonReply(403, '控制台已切换或锁定');
        return jsonOkReply(snapshot);
      }
      const action = payload.action;
      const target = payload.consoleId ?? '';
      if (!deps.performTopbarAction || !['switch-console', 'add-console', 'downloads', 'notification', 'settings'].includes(action)
        || (action === 'switch-console' ? typeof target !== 'string' || !/^[A-Za-z0-9._-]{1,128}$/.test(target) : target !== '')) {
        return jsonReply(400, '无效顶栏动作');
      }
      const performed = await deps.performTopbarAction(action, target);
      const result: TopbarActionResult = { ok: performed };
      return jsonOkReply(result, performed ? 200 : 400);
    }

    if (pathname === HAPTIC_NATIVE_PATH) {
      if (method !== 'POST' || !isTrustedNativeFetchHeaders(inHeaders)) {
        return jsonReply(403, '拒绝非同源原生能力调用');
      }
      let pattern: HapticPattern = 'success';
      try {
        const bodyText = decodeRequestBodyText(request.body);
        if (bodyText) {
          const parsedBody: HapticRequestPayload = JSON.parse(bodyText) as HapticRequestPayload;
          if (parsedBody.pattern === 'error') pattern = 'error';
        }
      } catch {
        return jsonReply(400, '无效触觉请求');
      }
      const hapticRes = await fireHaptic(pattern);
      return jsonOkReply(hapticRes, 200);
    }

    if (pathname === SHARE_ARTIFACT_NATIVE_PATH) {
      if (method !== 'POST' || !isTrustedNativeFetchHeaders(inHeaders)) {
        return jsonReply(403, '拒绝非同源原生分享调用');
      }
      let shareBody: ShareArtifactRequestPayload;
      try {
        shareBody = JSON.parse(decodeRequestBodyText(request.body) || '{}') as ShareArtifactRequestPayload;
      } catch {
        return jsonReply(400, '无效分享参数');
      }
      let cleanSessionId = '';
      let cleanRelPath = '';
      try {
        const validated = validateArtifactActionInput({
          sessionId: String(shareBody.sessionId ?? ''),
          path: String(shareBody.path ?? ''),
        });
        cleanSessionId = validated.sessionId;
        cleanRelPath = validated.path;
      } catch {
        return jsonReply(400, '非法产物路径或会话标识');
      }
      const fileName = sanitizeShareFileName(cleanRelPath.split('/').pop() ?? 'artifact.bin');
      const mime = artifactMimeForPath(cleanRelPath) || 'application/octet-stream';
      const downloadPath = `${DEVICE_API}/sessions/${encodeURIComponent(cleanSessionId)}/download?path=${encodeURIComponent(cleanRelPath)}`;
      try {
        const fetched = await fetchArtifactBytesViaForwardApi(
          deps.forwardApi,
          downloadPath,
          token,
          HARMONY_SHARE_CHUNK_BYTES,
          HARMONY_SHARE_MAX_BYTES,
          '文件超过 300MB 上限，无法分享',
          '分享',
        );
        if (!fetched.ok || !fetched.bytes) {
          return jsonReply(fetched.status, fetched.error ?? '读取产物失败，无法分享');
        }
        const shared: ArtifactShareResult = deps.shareArtifact
          ? await deps.shareArtifact(fileName, fetched.bytes, mime)
          : await shareArtifactBytes(fileName, fetched.bytes, mime);
        return jsonOkReply(shared, shared.ok ? 200 : 502);
      } catch {
        return jsonReply(502, '分享产物失败');
      }
    }

    if (pathname.startsWith('/api/')) {
      const previewMatch = (method === 'GET' || method === 'HEAD')
        ? /^\/api\/scheduling-sessions\/([\w-]+)\/preview$/.exec(pathname)
        : null;
      if (previewMatch) {
        const wantsHtml = wantsHarmonyHtmlPreviewError(inHeaders);
        const headOnly = method === 'HEAD';
        const requestedPath = getHarmonyQueryParam(search, 'path');
        if (isSvgPreviewPath(requestedPath)) {
          return previewErrorReply(400, 'SVG 仅支持按图片预览，不能作为 HTML 执行', wantsHtml, headOnly);
        }
        const ticketUrl = `${DEVICE_API}/sessions/${previewMatch[1]}/preview-ticket?path=${encodeURIComponent(requestedPath)}`;
        try {
          const ticketHeaders: Record<string, string> = {
            'x-device-token': token,
            'x-console-request': '1',
            'content-type': 'application/json',
          };
          const ticketBodyObj: PreviewTicketRequestPayload = { path: requestedPath };
          const ticketInit: ForwardApiInit = {
            method: 'POST',
            headers: ticketHeaders,
            body: JSON.stringify(ticketBodyObj),
          };
          const issued = await deps.forwardApi(ticketUrl, ticketInit);
          if (issued.status < 200 || issued.status >= 300) {
            const errMsg = extractHarmonyJsonError(issued.body, issued.status, '预览内容不可用');
            return previewErrorReply(issued.status, errMsg, wantsHtml, headOnly);
          }
          const ticketData: PreviewTicketResponsePayload = JSON.parse(issued.body) as PreviewTicketResponsePayload;
          const ticket = typeof ticketData.ticket === 'string' ? ticketData.ticket : '';
          if (!ticket) return previewErrorReply(502, '缺少预览凭证', wantsHtml, headOnly);
          if (headOnly) {
            const headRespHeaders: Record<string, string> = {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              'content-security-policy': PREVIEW_SANDBOX_CSP,
            };
            const headRes: SchemeResponse = {
              status: 200,
              headers: headRespHeaders,
              body: '',
            };
            return headRes;
          }
          // 票据校验通过后，改走 /api/mobile/sessions/:id/download 按 1MB Range 分块取正文：
          // 既避开 VPN 中转对非 /api/mobile/* 路径的 403 拦截，又绕开鸿蒙 http.request 单包 5MB 上限。
          const downloadPath = `${DEVICE_API}/sessions/${encodeURIComponent(previewMatch[1])}/download?path=${encodeURIComponent(requestedPath)}`;
          const fetched = await fetchArtifactBytesViaForwardApi(
            deps.forwardApi,
            downloadPath,
            token,
            HARMONY_PREVIEW_CHUNK_BYTES,
            HARMONY_PREVIEW_MAX_BYTES,
            '该 HTML 文件超过 20MB 在线预览上限，请下载后查看',
            '预览',
            true,
          );
          if (!fetched.ok || !fetched.bytes) {
            const errMsg = extractHarmonyJsonError(fetched.body, fetched.status, fetched.error ?? '预览内容不可用');
            return previewErrorReply(fetched.status, errMsg, wantsHtml, false);
          }
          const previewRespHeaders: Record<string, string> = {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'content-security-policy': PREVIEW_SANDBOX_CSP,
          };
          const previewRes: SchemeResponse = {
            status: 200,
            headers: previewRespHeaders,
            body: decodeHarmonyUtf8(fetched.bytes),
          };
          return previewRes;
        } catch {
          return previewErrorReply(502, '无法读取控制台预览', wantsHtml, headOnly);
        }
      }

      const remote = harmonyDevicePath(method, pathname);
      if (!remote) {
        return jsonReply(403, describeUnavailableOperation(method, pathname), 'REMOTE_OPERATION_UNAVAILABLE');
      }
      const opAuth = matchOperationAuthRule(method, pathname);
      if (opAuth !== null) {
        const opReq: OperationAuthRequest = {
          action: opAuth.action,
          targetId: opAuth.targetId,
          consoleId: deps.consoleId,
          label: opAuth.label,
        };
        const preActive = resolveActiveConsoleId();
        if (preActive && preActive !== deps.consoleId) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_CONSOLE_MISMATCH');
        }
        if (inHeaders['x-nomoto-console-id'] && inHeaders['x-nomoto-console-id'] !== deps.consoleId) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_CONSOLE_MISMATCH');
        }
        if (inHeaders['x-nomoto-target-id'] && inHeaders['x-nomoto-target-id'] !== opAuth.targetId) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_TARGET_MISMATCH');
        }
        const preFingerprint = deps.getOperationTargetFingerprint
          ? String(deps.getOperationTargetFingerprint(opReq) ?? '')
          : '';
        let authOutcome: BiometricAuthResult;
        try {
          authOutcome = deps.verifyOperationAuth
            ? await deps.verifyOperationAuth(opReq)
            : await verifyOperationWithSystemAuth(opReq);
        } catch {
          authOutcome = { ok: false, method: 'FACE', error: 'OPERATION_AUTH_ERROR' };
        }
        if (!authOutcome || authOutcome.ok !== true) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_FAILED');
        }
        if (!deps.canAccess()) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_LOCKED');
        }
        if (deps.getDeviceToken(deps.consoleId) !== token) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_CREDENTIAL_CHANGED');
        }
        const postActive = resolveActiveConsoleId();
        if (postActive && postActive !== deps.consoleId) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_CONSOLE_SWITCHED');
        }
        const postFingerprint = deps.getOperationTargetFingerprint
          ? String(deps.getOperationTargetFingerprint(opReq) ?? '')
          : '';
        if (postFingerprint !== preFingerprint) {
          await fireHaptic('error');
          return jsonReply(403, OPERATION_AUTH_FAILED_MESSAGE, 'OPERATION_AUTH_TARGET_CHANGED');
        }
      }

      const startingAudit = method === 'POST' && pathname === '/api/source-audits';
      const creatingSession = method === 'POST' && pathname === '/api/scheduling-sessions';
      const creatingDag = method === 'POST' && pathname === '/api/dag-runs';
      const cancellingDag = method === 'POST' && /^\/api\/dag-runs\/[a-zA-Z0-9_-]+\/cancel$/.test(pathname);
      const isMessageSend = method === 'POST' && /^\/api\/scheduling-sessions\/[^/]+\/messages$/.test(pathname);
      const outHeaders: Record<string, string> = {
        'x-device-token': token,
        'x-console-request': '1',
      };
      if (inHeaders['content-type']) outHeaders['content-type'] = inHeaders['content-type'];
      const isDownload = remote.endsWith('/download');
      if (isDownload) {
        if (inHeaders['range']) outHeaders['range'] = inHeaders['range'];
        if (inHeaders['if-range']) outHeaders['if-range'] = inHeaders['if-range'];
      }
      const pluginFrame = remote.startsWith(`${DEVICE_API}/desktop-plugins/`) && remote.endsWith('/panel-frame');
      try {
        const upInit: ForwardApiInit = {
          method: method,
          headers: outHeaders,
          body: method === 'HEAD' ? null : (request.body ?? null),
          timeoutMs: creatingSession ? SESSION_CREATE_TIMEOUT_MS : undefined,
        };
        const upstream = await deps.forwardApi(`${remote}${search}`, upInit);
        if (isMessageSend) {
          await fireHaptic(upstream.status >= 200 && upstream.status < 300 ? 'success' : 'error');
        } else if (opAuth !== null && upstream.status >= 400) {
          await fireHaptic('error');
        }
        const upHeaders = lowerCaseHeaders(upstream.headers);
        if (creatingSession && !isDownload && !pluginFrame) {
          const upType = upHeaders['content-type'] ?? '';
          if (isUncertainSessionCreateResponse(upstream.status, upType, upstream.body)) {
            return sessionCreateUncertainReply();
          }
        }
        if (pluginFrame && upstream.status >= 200 && upstream.status < 300) {
          const pluginHeaders: Record<string, string> = {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': PLUGIN_SANDBOX_CSP,
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
          };
          const pluginRes: SchemeResponse = {
            status: upstream.status,
            headers: pluginHeaders,
            body: upstream.body,
          };
          return pluginRes;
        }
        const passHeaders: Record<string, string> = {
          'content-type': upHeaders['content-type'] ?? (isDownload ? 'application/octet-stream' : 'application/json; charset=utf-8'),
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        };
        if (isDownload) {
          const dlHeaderNames: string[] = [
            'content-disposition', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified',
          ];
          for (let i = 0; i < dlHeaderNames.length; i += 1) {
            const key = dlHeaderNames[i];
            if (upHeaders[key]) passHeaders[key] = upHeaders[key];
          }
        }
        const apiRes: SchemeResponse = {
          status: upstream.status,
          headers: passHeaders,
          body: method === 'HEAD' ? '' : upstream.body,
          bodyBytes: method === 'HEAD' ? null : upstream.bodyBytes,
        };
        return apiRes;
      } catch (err) {
        if (isMessageSend || opAuth !== null) {
          await fireHaptic('error');
        }
        if (startingAudit) {
          return jsonReply(
            502,
            '控制台响应超时，体检可能已在后台开始，请在列表里查看',
            'SOURCE_AUDIT_START_UNCERTAIN',
          );
        }
        if (creatingSession && isTimeoutForwardError(err as Object)) {
          return sessionCreateUncertainReply();
        }
        if (creatingDag && isTimeoutForwardError(err as Object)) {
          return jsonReply(
            502,
            '控制台响应超时或连接中断，DAG 创建可能已在后台进行，请先刷新运行列表核实，避免重复提交',
            'DAG_CREATE_UNCERTAIN',
          );
        }
        if (cancellingDag && isTimeoutForwardError(err as Object)) {
          return jsonReply(
            502,
            '控制台响应超时或连接中断，取消请求可能已送达，请刷新运行详情核实（可安全重试）',
            'DAG_CANCEL_UNCERTAIN',
          );
        }
        return jsonReply(502, '无法连接控制台设备接口');
      }
    }

    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const dotIdx = relative.lastIndexOf('.');
    const ext = dotIdx >= 0 ? relative.slice(dotIdx).toLowerCase() : '';
    const contentType = STATIC_MIME.get(ext);
    if (method !== 'GET' || !contentType || !/^(?:[\w-]+\/)*[\w.-]+$/.test(relative)) {
      return jsonReply(404, '资源不存在');
    }
    if (ext === '.html' && request.isMainFrame === false) {
      return jsonReply(403, '禁止子 frame 直接导航顶层控制台文档');
    }
    const rawBody = deps.readStaticAsset(relative);
    if (rawBody === null) {
      return jsonReply(404, '资源不存在');
    }
    const isTopDoc = ext === '.html' && request.isMainFrame !== false;
    const finalBody = isTopDoc ? injectHarmonyShellAttributes(rawBody, deps.getFoldMode(), deps.storagePartition) : rawBody;
    const staticHeaders: Record<string, string> = {
      'content-type': contentType,
      'x-content-type-options': 'nosniff',
      'content-security-policy': CONSOLE_CSP,
    };
    const staticRes: SchemeResponse = {
      status: 200,
      headers: staticHeaders,
      body: finalBody,
    };
    return staticRes;
  };
}

export interface CustomSchemeConfig {
  schemeName: string;
  isSupportCORS: boolean;
  isSupportFetch: boolean;
  isStandard: boolean;
  isLocal: boolean;
  isDisplayIsolated: boolean;
  isSecure: boolean;
  isCspBypassing: boolean;
}

export interface ArkWebHeaderPair {
  headerKey: string;
  headerValue: string;
}

export interface ArkWebSchemeRequestLike {
  getRequestUrl?: () => string;
  getRequestMethod?: () => string;
  isMainFrame?: () => boolean;
  getHeader?: () => ArkWebHeaderPair[];
  getHttpBodyStream?: () => ArkWebBodyStreamLike | null;
}

export interface ArkWebBodyStreamLike {
  initialize: () => Promise<void>;
  isEof: () => boolean;
  read: (size: number) => Promise<ArrayBuffer>;
}

async function readArkWebBody(stream: webview.WebHttpBodyStream | ArkWebBodyStreamLike | null): Promise<Uint8Array | null> {
  if (!stream) return null;
  await stream.initialize();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (!stream.isEof()) {
    const chunk = new Uint8Array(await stream.read(65536));
    if (chunk.byteLength === 0 && !stream.isEof()) throw new Error('ARKWEB_BODY_READ_STALLED');
    chunks.push(chunk);
    size += chunk.byteLength;
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (let i = 0; i < chunks.length; i += 1) {
    body.set(chunks[i], offset);
    offset += chunks[i].byteLength;
  }
  return body;
}

export interface ArkWebSchemeResponseLike {
  setStatus?: (status: number) => void;
  setStatusText?: (text: string) => void;
  setMimeType?: (mime: string) => void;
  setEncoding?: (encoding: string) => void;
  setHeaderByName?: (name: string, value: string, overwrite: boolean) => void;
}

export interface ArkWebResourceHandlerLike {
  didReceiveResponse: (response: ArkWebSchemeResponseLike) => void;
  didReceiveResponseBody: (bytes: Uint8Array) => void;
  didFinish: () => void;
}

export type ArkWebRequestStartCallback = (
  req: ArkWebSchemeRequestLike,
  resourceHandler: ArkWebResourceHandlerLike,
) => Promise<void>;

export interface ArkWebSchemeHandlerLike {
  onRequestStart: (cb: ArkWebRequestStartCallback) => void;
}

export interface ArkWebviewApiLike {
  customizeSchemes?: (schemes: CustomSchemeConfig[]) => void;
  createWebController?: () => WebControllerLike;
  createSchemeHandler?: () => ArkWebSchemeHandlerLike;
  createSchemeResponse?: () => ArkWebSchemeResponseLike;
}

export interface RegisterSchemeOptions {
  partition?: string;
  webviewApi?: ArkWebviewApiLike;
}

let nativeCustomSchemeRegistered = false;
const registeredMockApis = new Set<ArkWebviewApiLike>();

export function ensureNomotoCustomSchemeRegistered(webviewApi?: ArkWebviewApiLike): void {
  const nomotoScheme: CustomSchemeConfig = {
    schemeName: 'nomoto',
    isSupportCORS: true,
    isSupportFetch: true,
    isStandard: true,
    isLocal: false,
    isDisplayIsolated: false,
    isSecure: true,
    isCspBypassing: false,
  };
  if (webviewApi) {
    if (registeredMockApis.has(webviewApi)) return;
    if (typeof webviewApi.customizeSchemes === 'function') {
      webviewApi.customizeSchemes([nomotoScheme]);
      registeredMockApis.add(webviewApi);
    }
    return;
  }
  if (nativeCustomSchemeRegistered) return;
  try {
    const nativeScheme: webview.WebCustomScheme = {
      schemeName: 'nomoto',
      isSupportCORS: true,
      isSupportFetch: true,
      isStandard: true,
      isLocal: false,
      isDisplayIsolated: false,
      isSecure: true,
      isCspBypassing: false,
    };
    webview.WebviewController.customizeSchemes([nativeScheme]);
    nativeCustomSchemeRegistered = true;
  } catch {
    // 非真机 ArkWeb 宿主环境跳过静态协议预注册
  }
}

async function pumpNativeArkWebRequest(
  rawReq: webview.WebSchemeHandlerRequest,
  resourceHandler: webview.WebResourceHandler,
  handler: SchemeHandlerFn,
): Promise<void> {
  const headers: Record<string, string> = {};
  const rawHeaders = rawReq.getHeader();
  for (let i = 0; i < rawHeaders.length; i += 1) {
    const item = rawHeaders[i];
    if (item && item.headerKey) {
      headers[item.headerKey.toLowerCase()] = String(item.headerValue ?? '');
    }
  }
  const reqInput: SchemeRequest = {
    url: String(rawReq.getRequestUrl() ?? ''),
    method: String(rawReq.getRequestMethod() ?? 'GET'),
    isMainFrame: Boolean(rawReq.isMainFrame()),
    headers: headers,
    body: await readArkWebBody(rawReq.getHttpBodyStream()),
  };
  const schemeRes = await handler(reqInput);
  const respObj = new webview.WebSchemeHandlerResponse();
  respObj.setStatus(schemeRes.status);
  respObj.setStatusText(schemeRes.status >= 200 && schemeRes.status < 300 ? 'OK' : 'ERROR');
  const ct = schemeRes.headers['content-type'] ?? 'application/octet-stream';
  respObj.setMimeType(ct.split(';')[0].trim());
  respObj.setEncoding('utf-8');
  const headerNames = Object.keys(schemeRes.headers);
  for (let i = 0; i < headerNames.length; i += 1) {
    const hk = headerNames[i];
    const hv = schemeRes.headers[hk];
    if (typeof hv === 'string') {
      respObj.setHeaderByName(hk, hv, true);
    }
  }
  resourceHandler.didReceiveResponse(respObj);
  if (schemeRes.bodyBytes || schemeRes.body) {
    const encoded = schemeRes.bodyBytes ?? encodeHarmonyUtf8(schemeRes.body);
    const bodyBuffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength) as ArrayBuffer;
    resourceHandler.didReceiveResponseBody(bodyBuffer);
  }
  resourceHandler.didFinish();
}

export function registerArkWebSchemeHandler(
  controller: WebControllerLike | null | undefined,
  handler: SchemeHandlerFn,
  options?: RegisterSchemeOptions,
): string {
  if (!controller || typeof controller !== 'object') {
    throw new Error('INVALID_ARKWEB_CONTROLLER: WebviewController 不能为空');
  }
  if (typeof handler !== 'function') {
    throw new Error('INVALID_SCHEME_HANDLER: nomoto 协议处理器必须为函数');
  }

  ensureNomotoCustomSchemeRegistered(options?.webviewApi);

  if (!options?.webviewApi && isNativeArkWebController(controller)) {
    const nativeCtrl = controller as webview.WebviewController;
    const nativeSchemeHandler = new webview.WebSchemeHandler();
    nativeSchemeHandler.onRequestStart(
      (rawReq: webview.WebSchemeHandlerRequest, resourceHandler: webview.WebResourceHandler): boolean => {
        void pumpNativeArkWebRequest(rawReq, resourceHandler, handler).catch(() => {
          resourceHandler.didFail(-2);
        });
        return true;
      },
    );
    nativeCtrl.setWebSchemeHandler('nomoto', nativeSchemeHandler);
    return CONSOLE_ORIGIN;
  }

  const taggedCtrl = controller as TaggedWebController;
  if (options?.partition) {
    taggedCtrl.__nomotoPartition = options.partition;
  }

  const mockWv = options?.webviewApi;
  if (typeof taggedCtrl.setWebSchemeHandler === 'function' && mockWv && typeof mockWv.createSchemeHandler === 'function') {
    const schemeHandler = mockWv.createSchemeHandler();
    schemeHandler.onRequestStart(async (rawReq: ArkWebSchemeRequestLike, resourceHandler: ArkWebResourceHandlerLike): Promise<void> => {
      const headers: Record<string, string> = {};
      const rawHeaders: ArkWebHeaderPair[] = rawReq.getHeader ? rawReq.getHeader() : [];
      for (let i = 0; i < rawHeaders.length; i += 1) {
        const item = rawHeaders[i];
        if (item && item.headerKey) {
          headers[item.headerKey.toLowerCase()] = String(item.headerValue ?? '');
        }
      }
      const reqObj: SchemeRequest = {
        url: String(rawReq.getRequestUrl ? rawReq.getRequestUrl() : ''),
        method: String(rawReq.getRequestMethod ? rawReq.getRequestMethod() : 'GET'),
        isMainFrame: rawReq.isMainFrame ? Boolean(rawReq.isMainFrame()) : true,
        headers: headers,
        body: await readArkWebBody(rawReq.getHttpBodyStream ? rawReq.getHttpBodyStream() : null),
      };
      const schemeRes = await handler(reqObj);

      const emptyResp: ArkWebSchemeResponseLike = {};
      const respObj: ArkWebSchemeResponseLike = typeof mockWv.createSchemeResponse === 'function'
        ? mockWv.createSchemeResponse()
        : emptyResp;
      if (respObj.setStatus) respObj.setStatus(schemeRes.status);
      if (respObj.setStatusText) respObj.setStatusText(schemeRes.status >= 200 && schemeRes.status < 300 ? 'OK' : 'ERROR');
      const ct = schemeRes.headers['content-type'] ?? 'application/octet-stream';
      if (respObj.setMimeType) respObj.setMimeType(ct.split(';')[0].trim());
      if (respObj.setEncoding) respObj.setEncoding('utf-8');
      const headerKeys = Object.keys(schemeRes.headers);
      for (let i = 0; i < headerKeys.length; i += 1) {
        const hk = headerKeys[i];
        const hv = schemeRes.headers[hk];
        if (typeof hv === 'string' && respObj.setHeaderByName) {
          respObj.setHeaderByName(hk, hv, true);
        }
      }
      resourceHandler.didReceiveResponse(respObj);
      if (schemeRes.bodyBytes || schemeRes.body) {
        resourceHandler.didReceiveResponseBody(schemeRes.bodyBytes ?? encodeHarmonyUtf8(schemeRes.body));
      }
      resourceHandler.didFinish();
    });
    taggedCtrl.setWebSchemeHandler('nomoto', schemeHandler);
    return CONSOLE_ORIGIN;
  }

  if (typeof taggedCtrl.onInterceptRequest === 'function') {
    taggedCtrl.onInterceptRequest(handler as Object);
    return CONSOLE_ORIGIN;
  }

  throw new Error('ARKWEB_SCHEME_HANDLER_UNSUPPORTED: WebviewController 未实现 setWebSchemeHandler 或 onInterceptRequest');
}
