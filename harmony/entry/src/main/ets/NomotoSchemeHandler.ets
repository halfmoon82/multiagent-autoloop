// ArkWeb 自定义协议拦截器：拦截 nomoto://console/* 同源加载控制台静态资源，并按与 desktopDevicePath 完全同构的白名单映射 /api/mobile/*。
import { webview } from '@kit.ArkWeb';

export const CONSOLE_ORIGIN = 'nomoto://console';
export const CONSOLE_SCHEME_PREFIX = 'nomoto://console/';
const DEVICE_API = '/api/mobile';

const PUBLIC_READS = new Set<string>([
  'state', 'projects', 'rules', 'dag-runs', 'archive', 'closeouts',
  'session-archives', 'detours', 'serial-progress', 'project-usage', 'source-audits',
]);

const OPERATIONS: Array<[string, RegExp, string]> = [
  ['GET', /^\/session-plugins$/, '/desktop-plugins'],
  ['GET', /^\/session-plugins\/scan-local$/, '/session-plugins/scan-local'],
  ['POST', /^\/session-plugins\/import-local$/, '/session-plugins/import-local'],
  ['GET', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/panel-frame$/, '/desktop-plugins/$1/panel-frame'],
  ['POST', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/(panel|call)$/, '/desktop-plugins/$1/$2'],
  ['GET', /^\/(session-platforms|session-limit|session-closeout-setting|dag-plan|dag-preflight)$/, '/$1'],
  ['GET', /^\/update-check$/, '/console-update-check'],
  ['GET', /^\/hub-update-check$/, '/hub-update-check'],
  ['PUT', /^\/(session-limit|session-closeout-setting)$/, '/$1'],
  ['GET', /^\/admin\/(platform-models)$/, '/admin/$1'],
  ['GET', /^\/admin\/(service-restart)$/, '/$1'],
  ['PUT', /^\/admin\/(platform-models)$/, '/admin/$1'],
  ['POST', /^\/admin\/platform-models\/probe$/, '/admin/platform-models/probe'],
  ['POST', /^\/admin\/(service-restart)$/, '/$1'],
  ['POST', /^\/(dag-runs|projects|source-audits|session-classify)$/, '/$1'],
  ['GET', /^\/projects\/candidates$/, '/projects/candidates'],
  ['POST', /^\/projects\/(import-candidates|remove)$/, '/projects/$1'],
  ['POST', /^\/source-audits\/([^/]+)\/decision$/, '/source-audits/$1/decision'],
  ['POST', /^\/cards\/([^/]+)\/(answer|authorize|resolve|delegate)$/, '/cards/$1/$2'],
  ['POST', /^\/rules\/([^/]+)\/(run|pause|resume)$/, '/rules/$1/$2'],
  ['POST', /^\/scheduling-sessions$/, '/sessions'],
  ['GET', /^\/scheduling-sessions\/([^/]+)\/(artifacts|download|file)$/, '/sessions/$1/$2'],
  ['HEAD', /^\/scheduling-sessions\/([^/]+)\/download$/, '/sessions/$1/download'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/(continue|close|approve-plan|dispatch-plan|messages|upgrade|design-confirm|design-challenge)$/, '/sessions/$1/$2'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/(permissions|decisions)\/([^/]+)$/, '/sessions/$1/$2/$3'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/(move|steer)$/, '/sessions/$1/queue/$2/$3'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/queue\/clear$/, '/sessions/$1/queue/clear'],
  ['PUT', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'],
  ['DELETE', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'],
];

const STATIC_MIME = new Map<string, string>([
  ['.html', 'text/html; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.svg', 'image/svg+xml; charset=utf-8'],
]);

const CONSOLE_CSP = "default-src 'self' nomoto://console; connect-src 'self' nomoto://console; img-src 'self' nomoto://console data: blob:; style-src 'self' nomoto://console 'unsafe-inline'; frame-src 'self' nomoto://console; object-src 'none'; base-uri 'none'; form-action 'none'";
const PLUGIN_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'";
const PREVIEW_SANDBOX_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'";
const PARTITION_BOOTSTRAP_PATH = '/__harmony_partition__.mjs';

function lowerCaseHeaders(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'string') out[k.toLowerCase()] = v;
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
  const match = OPERATIONS.find(([verb, pattern]) => verb === method && pattern.test(route));
  return match ? DEVICE_API + route.replace(match[1], match[2]) : null;
}

export function injectHarmonyShellAttributes(html: string, foldMode: 'outer' | 'inner', storagePartition?: string): string {
  const mode = foldMode === 'outer' ? 'outer' : 'inner';
  const safePart = typeof storagePartition === 'string' ? storagePartition.replace(/[^A-Za-z0-9._-]/g, '') : '';
  const partAttr = safePart ? ` data-storage-partition="${safePart}"` : '';
  const withHtmlAttrs = html.replace(/<html\b([^>]*)>/i, (_full, attrs: string) => {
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
}

function jsonReply(status: number, payload: Record<string, unknown>, extraHeaders?: Record<string, string>): SchemeResponse {
  return {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
    body: JSON.stringify(payload),
  };
}

export function createNomotoSchemeHandler(deps: {
  consoleId: string;
  storagePartition?: string;
  getFoldMode: () => 'outer' | 'inner';
  canAccess: () => boolean;
  getDeviceToken: (consoleId: string) => string | null;
  readStaticAsset: (relativePath: string) => string | null;
  forwardApi: (targetPathWithQuery: string, init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array | null;
  }) => Promise<{ status: number; headers?: Record<string, string>; body: string }>;
}) {
  return async (request: SchemeRequest): Promise<SchemeResponse> => {
    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return jsonReply(400, { error: '无效请求地址' });
    }
    if (parsed.protocol !== 'nomoto:' || parsed.host !== 'console' || !deps.canAccess()) {
      return jsonReply(403, { error: '请先解锁 NoMoTo' });
    }
    const token = deps.getDeviceToken(deps.consoleId);
    if (!token) {
      return jsonReply(401, { error: '设备授权已失效，请重新绑定' });
    }

    const method = String(request.method ?? 'GET').toUpperCase();
    const { pathname, search } = parsed;

    if (method === 'GET' && pathname === PARTITION_BOOTSTRAP_PATH && deps.storagePartition) {
      return {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
        body: buildPartitionIsolationScript(deps.storagePartition),
      };
    }

    if (pathname.startsWith('/api/')) {
      const previewMatch = method === 'GET' ? /^\/api\/scheduling-sessions\/([\w-]+)\/preview$/.exec(pathname) : null;
      if (previewMatch) {
        const requestedPath = parsed.searchParams.get('path') ?? '';
        const ticketUrl = `${DEVICE_API}/sessions/${previewMatch[1]}/preview-ticket?path=${encodeURIComponent(requestedPath)}`;
        try {
          const issued = await deps.forwardApi(ticketUrl, {
            method: 'POST',
            headers: {
              'x-device-token': token,
              'x-console-request': '1',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ path: requestedPath }),
          });
          if (issued.status < 200 || issued.status >= 300) {
            return jsonReply(issued.status, { error: '预览内容不可用' });
          }
          const ticketData = JSON.parse(issued.body) as Record<string, unknown>;
          const ticket = typeof ticketData.ticket === 'string' ? ticketData.ticket : '';
          if (!ticket) return jsonReply(502, { error: '缺少预览凭证' });
          const html = await deps.forwardApi(`/mobile/preview?ticket=${encodeURIComponent(ticket)}`, {
            method: 'GET',
            headers: { 'x-console-request': '1' },
          });
          if (html.status < 200 || html.status >= 300) {
            return jsonReply(html.status, { error: '预览内容不可用' });
          }
          return {
            status: 200,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
              'content-security-policy': PREVIEW_SANDBOX_CSP,
            },
            body: html.body,
          };
        } catch {
          return jsonReply(502, { error: '无法读取控制台预览' });
        }
      }

      const remote = harmonyDevicePath(method, pathname);
      if (!remote) {
        return jsonReply(403, { error: '此操作需要在控制台浏览器中完成' });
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
        if (inHeaders.range) outHeaders.range = inHeaders.range;
        if (inHeaders['if-range']) outHeaders['if-range'] = inHeaders['if-range'];
      }
      const pluginFrame = remote.startsWith(`${DEVICE_API}/desktop-plugins/`) && remote.endsWith('/panel-frame');
      try {
        const upstream = await deps.forwardApi(`${remote}${search}`, {
          method: method === 'HEAD' ? 'GET' : method,
          headers: outHeaders,
          body: request.body ?? null,
        });
        const upHeaders = lowerCaseHeaders(upstream.headers);
        if (pluginFrame && upstream.status >= 200 && upstream.status < 300) {
          return {
            status: upstream.status,
            headers: {
              'content-type': 'text/html; charset=utf-8',
              'content-security-policy': PLUGIN_SANDBOX_CSP,
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
              'referrer-policy': 'no-referrer',
            },
            body: upstream.body,
          };
        }
        const passHeaders: Record<string, string> = {
          'content-type': upHeaders['content-type'] ?? (isDownload ? 'application/octet-stream' : 'application/json; charset=utf-8'),
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        };
        if (isDownload) {
          for (const key of ['content-disposition', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
            if (upHeaders[key]) passHeaders[key] = upHeaders[key];
          }
        }
        return {
          status: upstream.status,
          headers: passHeaders,
          body: method === 'HEAD' ? '' : upstream.body,
        };
      } catch {
        if (startingAudit) {
          return jsonReply(502, {
            error: '控制台响应超时，体检可能已在后台开始，请在列表里查看',
            code: 'SOURCE_AUDIT_START_UNCERTAIN',
          });
        }
        return jsonReply(502, { error: '无法连接控制台设备接口' });
      }
    }

    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const dotIdx = relative.lastIndexOf('.');
    const ext = dotIdx >= 0 ? relative.slice(dotIdx).toLowerCase() : '';
    const contentType = STATIC_MIME.get(ext);
    if (method !== 'GET' || !contentType || !/^(?:[\w-]+\/)*[\w.-]+$/.test(relative)) {
      return jsonReply(404, { error: '资源不存在' });
    }
    if (ext === '.html' && request.isMainFrame === false) {
      return jsonReply(403, { error: '禁止子 frame 直接导航顶层控制台文档' });
    }
    const rawBody = deps.readStaticAsset(relative);
    if (rawBody === null) {
      return jsonReply(404, { error: '资源不存在' });
    }
    const isTopDoc = ext === '.html' && request.isMainFrame !== false;
    const finalBody = isTopDoc ? injectHarmonyShellAttributes(rawBody, deps.getFoldMode(), deps.storagePartition) : rawBody;
    return {
      status: 200,
      headers: {
        'content-type': contentType,
        'x-content-type-options': 'nosniff',
        'content-security-policy': CONSOLE_CSP,
      },
      body: finalBody,
    };
  };
}

export interface ArkWebSchemeRequestLike {
  getRequestUrl?: () => string;
  getRequestMethod?: () => string;
  isMainFrame?: () => boolean;
  getHeader?: () => Array<{ headerKey: string; headerValue: string }>;
}

export interface ArkWebResourceHandlerLike {
  didReceiveResponse: (response: unknown) => void;
  didReceiveResponseBody: (bytes: Uint8Array) => void;
  didFinish: () => void;
}

export interface ArkWebSchemeHandlerLike {
  onRequestStart: (cb: (req: ArkWebSchemeRequestLike, resourceHandler: ArkWebResourceHandlerLike) => boolean | Promise<void>) => void;
}

export interface ArkWebSchemeResponseLike {
  setStatus?: (status: number) => void;
  setStatusText?: (text: string) => void;
  setMimeType?: (mime: string) => void;
  setEncoding?: (encoding: string) => void;
  setHeaderByName?: (name: string, value: string, overwrite: boolean) => void;
}

export interface ArkWebviewApiLike {
  WebviewController?: {
    customizeSchemes?: (schemes: Array<{
      schemeName: string;
      isSupportCORS: boolean;
      isSupportFetch: boolean;
      isStandard: boolean;
      isLocal: boolean;
      isDisplayIsolated: boolean;
      isSecure: boolean;
      isCspBypassing: boolean;
    }>) => void;
  };
  WebSchemeHandler?: new () => ArkWebSchemeHandlerLike;
  WebSchemeHandlerResponse?: new () => ArkWebSchemeResponseLike;
}

const customizedWebviewApis = new WeakSet<object>();

export function ensureNomotoCustomSchemeRegistered(webviewApi?: ArkWebviewApiLike): void {
  const wv = (webviewApi ?? (webview as unknown as ArkWebviewApiLike));
  if (!wv || typeof wv !== 'object' || customizedWebviewApis.has(wv)) return;
  if (typeof wv.WebviewController?.customizeSchemes === 'function') {
    wv.WebviewController.customizeSchemes([{
      schemeName: 'nomoto',
      isSupportCORS: true,
      isSupportFetch: true,
      isStandard: true,
      isLocal: false,
      isDisplayIsolated: false,
      isSecure: true,
      isCspBypassing: false,
    }]);
    customizedWebviewApis.add(wv);
  }
}

export function registerArkWebSchemeHandler(
  controller: unknown,
  handler: (request: SchemeRequest) => Promise<SchemeResponse>,
  options?: { partition?: string; webviewApi?: ArkWebviewApiLike },
): string {
  if (!controller || typeof controller !== 'object') {
    throw new Error('INVALID_ARKWEB_CONTROLLER: WebviewController 不能为空');
  }
  if (typeof handler !== 'function') {
    throw new Error('INVALID_SCHEME_HANDLER: nomoto 协议处理器必须为函数');
  }

  const wv = (options?.webviewApi ?? (webview as unknown as ArkWebviewApiLike));
  ensureNomotoCustomSchemeRegistered(wv);

  const ctrlRecord = controller as Record<string, unknown>;
  if (options?.partition) {
    ctrlRecord.__nomotoPartition = options.partition;
  }

  if (typeof ctrlRecord.setWebSchemeHandler === 'function' && typeof wv?.WebSchemeHandler === 'function') {
    const schemeHandler = new wv.WebSchemeHandler();
    schemeHandler.onRequestStart(async (rawReq: ArkWebSchemeRequestLike, resourceHandler: ArkWebResourceHandlerLike) => {
      const headers: Record<string, string> = {};
      for (const item of rawReq.getHeader?.() ?? []) {
        if (item?.headerKey) headers[item.headerKey.toLowerCase()] = String(item.headerValue ?? '');
      }
      const schemeRes = await handler({
        url: String(rawReq.getRequestUrl?.() ?? ''),
        method: String(rawReq.getRequestMethod?.() ?? 'GET'),
        isMainFrame: rawReq.isMainFrame ? Boolean(rawReq.isMainFrame()) : true,
        headers,
      });

      const respObj: ArkWebSchemeResponseLike = typeof wv.WebSchemeHandlerResponse === 'function'
        ? new wv.WebSchemeHandlerResponse()
        : {};
      respObj.setStatus?.(schemeRes.status);
      respObj.setStatusText?.(schemeRes.status >= 200 && schemeRes.status < 300 ? 'OK' : 'ERROR');
      const ct = schemeRes.headers['content-type'] ?? 'application/octet-stream';
      respObj.setMimeType?.(ct.split(';')[0].trim());
      respObj.setEncoding?.('utf-8');
      for (const [hk, hv] of Object.entries(schemeRes.headers)) {
        respObj.setHeaderByName?.(hk, hv, true);
      }
      resourceHandler.didReceiveResponse(respObj);
      if (schemeRes.body) {
        resourceHandler.didReceiveResponseBody(new TextEncoder().encode(schemeRes.body));
      }
      resourceHandler.didFinish();
    });
    (ctrlRecord.setWebSchemeHandler as (scheme: string, h: ArkWebSchemeHandlerLike) => void)('nomoto', schemeHandler);
    return CONSOLE_ORIGIN;
  }

  if (typeof ctrlRecord.onInterceptRequest === 'function') {
    (ctrlRecord.onInterceptRequest as (fn: typeof handler) => void)(handler);
    return CONSOLE_ORIGIN;
  }

  throw new Error('ARKWEB_SCHEME_HANDLER_UNSUPPORTED: WebviewController 未实现 setWebSchemeHandler 或 onInterceptRequest');
}
