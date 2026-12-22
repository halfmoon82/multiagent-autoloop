// ArkWeb 自定义协议拦截器：拦截 nomoto://console/* 同源加载控制台静态资源，并按与 desktopDevicePath 完全同构的白名单映射 /api/mobile/*。
import { webview } from '@kit.ArkWeb';
import { isNativeArkWebController } from './ConsoleTabPool';
import type { TaggedWebController, TabFoldMode, WebControllerLike } from './ConsoleTabPool';
import { copyStringRecord, encodeHarmonyUtf8, getHarmonyQueryParam, parseHarmonyUrl } from './HarmonyTunnelClient';
import type { ParsedHarmonyUrl } from './HarmonyTunnelClient';

export const CONSOLE_ORIGIN = 'nomoto://console';
export const CONSOLE_SCHEME_PREFIX = 'nomoto://console/';
const DEVICE_API = '/api/mobile';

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
  op('GET', /^\/projects\/candidates$/, '/projects/candidates'),
  op('POST', /^\/projects\/(import-candidates|remove)$/, '/projects/$1'),
  op('POST', /^\/source-audits\/([^/]+)\/decision$/, '/source-audits/$1/decision'),
  op('POST', /^\/cards\/([^/]+)\/(answer|authorize|resolve|delegate)$/, '/cards/$1/$2'),
  op('POST', /^\/rules\/([^/]+)\/(run|pause|resume)$/, '/rules/$1/$2'),
  op('POST', /^\/scheduling-sessions$/, '/sessions'),
  op('GET', /^\/archive\/(artifacts|file|download)$/, '/archive/$1'),
  op('GET', /^\/scheduling-sessions\/([^/]+)\/(artifacts|download|file)$/, '/sessions/$1/$2'),
  op('HEAD', /^\/scheduling-sessions\/([^/]+)\/download$/, '/sessions/$1/download'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/(continue|close|approve-plan|dispatch-plan|messages|upgrade|design-confirm|design-challenge)$/, '/sessions/$1/$2'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/(permissions|decisions)\/([^/]+)$/, '/sessions/$1/$2/$3'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/(move|steer)$/, '/sessions/$1/queue/$2/$3'),
  op('POST', /^\/scheduling-sessions\/([^/]+)\/queue\/clear$/, '/sessions/$1/queue/clear'),
  op('PUT', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'),
  op('DELETE', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'),
];

const STATIC_MIME = new Map<string, string>();
STATIC_MIME.set('.html', 'text/html; charset=utf-8');
STATIC_MIME.set('.mjs', 'text/javascript; charset=utf-8');
STATIC_MIME.set('.css', 'text/css; charset=utf-8');
STATIC_MIME.set('.svg', 'image/svg+xml; charset=utf-8');

const CONSOLE_CSP = "default-src 'self' nomoto://console; connect-src 'self' nomoto://console; img-src 'self' nomoto://console data: blob:; style-src 'self' nomoto://console 'unsafe-inline'; frame-src 'self' nomoto://console; object-src 'none'; base-uri 'none'; form-action 'none'";
const PLUGIN_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
const PREVIEW_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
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
  if (!safePart) return withHtmlAttrs;
  return withHtmlAttrs.replace(/<head\b([^>]*)>/i, `<head$1><script src="${PARTITION_BOOTSTRAP_PATH}"></script>`);
}

function buildPartitionIsolationScript(partition: string): string {
  const prefix = `${partition.replace(/[^A-Za-z0-9._-]/g, '_')}:`;
  return [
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
  ].join('\n');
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

    if (method === 'GET' && pathname === PARTITION_BOOTSTRAP_PATH && deps.storagePartition) {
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

    if (pathname.startsWith('/api/')) {
      const previewMatch = method === 'GET' ? /^\/api\/scheduling-sessions\/([\w-]+)\/preview$/.exec(pathname) : null;
      if (previewMatch) {
        const requestedPath = getHarmonyQueryParam(search, 'path');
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
            return jsonReply(issued.status, '预览内容不可用');
          }
          const ticketData: PreviewTicketResponsePayload = JSON.parse(issued.body) as PreviewTicketResponsePayload;
          const ticket = typeof ticketData.ticket === 'string' ? ticketData.ticket : '';
          if (!ticket) return jsonReply(502, '缺少预览凭证');
          const previewGetHeaders: Record<string, string> = { 'x-console-request': '1' };
          const previewGetInit: ForwardApiInit = {
            method: 'GET',
            headers: previewGetHeaders,
          };
          const html = await deps.forwardApi(`/mobile/preview?ticket=${encodeURIComponent(ticket)}`, previewGetInit);
          if (html.status < 200 || html.status >= 300) {
            return jsonReply(html.status, '预览内容不可用');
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
            body: html.body,
          };
          return previewRes;
        } catch {
          return jsonReply(502, '无法读取控制台预览');
        }
      }

      const remote = harmonyDevicePath(method, pathname);
      if (!remote) {
        return jsonReply(403, '此操作需要在控制台浏览器中完成');
      }
      const startingAudit = method === 'POST' && pathname === '/api/source-audits';
      const outHeaders: Record<string, string> = {
        'x-device-token': token,
        'x-console-request': '1',
      };
      const inHeaders = lowerCaseHeaders(request.headers);
      if (inHeaders['content-type']) outHeaders['content-type'] = inHeaders['content-type'];
      const isDownload = remote.endsWith('/download');
      if (isDownload) {
        if (inHeaders['range']) outHeaders['range'] = inHeaders['range'];
        if (inHeaders['if-range']) outHeaders['if-range'] = inHeaders['if-range'];
      }
      const pluginFrame = remote.startsWith(`${DEVICE_API}/desktop-plugins/`) && remote.endsWith('/panel-frame');
      try {
        const upInit: ForwardApiInit = {
          method: method === 'HEAD' ? 'GET' : method,
          headers: outHeaders,
          body: request.body ?? null,
        };
        const upstream = await deps.forwardApi(`${remote}${search}`, upInit);
        const upHeaders = lowerCaseHeaders(upstream.headers);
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
      } catch {
        if (startingAudit) {
          return jsonReply(
            502,
            '控制台响应超时，体检可能已在后台开始，请在列表里查看',
            'SOURCE_AUDIT_START_UNCERTAIN',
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
