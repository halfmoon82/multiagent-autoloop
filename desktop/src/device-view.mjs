import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSvgPreviewBlocked, resolveInlineDownload } from '../../src/archive-artifacts.mjs';
import { buildPreviewErrorHtml } from '../../src/artifacts.mjs';

export const DEVICE_VIEW = 'nomoto://console/';
const desktopRoot = fileURLToPath(new URL('../', import.meta.url));
const mime = new Map([
  ['.html', 'text/html'], ['.mjs', 'text/javascript'], ['.css', 'text/css'], ['.svg', 'image/svg+xml'],
]);
const deviceApi = '/api/mobile';
const publicReads = new Set(['state', 'projects', 'rules', 'dag-runs', 'archive', 'closeouts',
  'session-archives', 'detours', 'serial-progress', 'project-usage', 'source-audits']);
const operation = [
  ['GET', /^\/session-plugins$/, '/desktop-plugins'],
  ['GET', /^\/session-plugins\/scan-local$/, '/session-plugins/scan-local'],
  ['POST', /^\/session-plugins\/import-local$/, '/session-plugins/import-local'],
  // 官方插件市场 billion-context（Spec §3）：桌面代理映射到设备端同名白名单路由（mobile-write.mjs MOBILE_WRITE_ROUTES）。
  ['GET', /^\/session-plugins\/marketplace$/, '/session-plugins/marketplace'],
  ['POST', /^\/session-plugins\/billion-context\/install$/, '/session-plugins/billion-context/install'],
  ['PATCH', /^\/session-plugins\/billion-context\/settings$/, '/session-plugins/billion-context/settings'],
  ['PUT', /^\/session-plugins\/billion-context\/settings$/, '/session-plugins/billion-context/settings'],
  ['POST', /^\/session-plugins\/billion-context\/restart$/, '/session-plugins/billion-context/restart'],
  ['DELETE', /^\/session-plugins\/billion-context$/, '/session-plugins/billion-context'],
  ['GET', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/panel-frame$/, '/desktop-plugins/$1/panel-frame'],
  ['POST', /^\/session-plugins\/([a-z0-9][a-z0-9._-]{0,63})\/(panel|call)$/, '/desktop-plugins/$1/$2'],
  ['GET', /^\/(session-platforms|session-limit|session-closeout-setting|dag-plan|dag-preflight)$/, '/$1'],
  // /api/mobile/update-check 是 App（APK）检查；Mac 的控制台/Hub 检查走设备只读镜像路由。
  ['GET', /^\/update-check$/, '/console-update-check'],
  ['GET', /^\/hub-update-check$/, '/hub-update-check'],
  ['PUT', /^\/(session-limit|session-closeout-setting)$/, '/$1'],
  ['GET', /^\/admin\/(platform-models)$/, '/admin/$1'],
  ['GET', /^\/admin\/(service-restart)$/, '/$1'],
  ['PUT', /^\/admin\/(platform-models)$/, '/admin/$1'],
  ['POST', /^\/admin\/platform-models\/probe$/, '/admin/platform-models/probe'],
  ['GET', /^\/admin\/platform-models\/probe$/, '/admin/platform-models/probe'],
  ['POST', /^\/admin\/(service-restart)$/, '/$1'],
  ['POST', /^\/dag-runs\/([a-zA-Z0-9_-]+)\/cancel$/, '/dag-runs/$1/cancel'],
  ['POST', /^\/(dag-runs|projects|source-audits|session-classify)$/, '/$1'],
  ['GET', /^\/projects\/candidates$/, '/projects/candidates'],
  ['POST', /^\/projects\/(import-candidates|remove)$/, '/projects/$1'],
  ['POST', /^\/source-audits\/([^/]+)\/decision$/, '/source-audits/$1/decision'],
  ['POST', /^\/cards\/([^/]+)\/(answer|authorize|resolve|delegate)$/, '/cards/$1/$2'],
  ['POST', /^\/rules\/([^/]+)\/(run|pause|resume)$/, '/rules/$1/$2'],
  ['POST', /^\/scheduling-sessions$/, '/sessions'],
  ['GET', /^\/archive\/(artifacts|file|download)$/, '/archive/$1'],
  ['HEAD', /^\/archive\/download$/, '/archive/download'],
  ['GET', /^\/scheduling-sessions\/([^/]+)\/(artifacts|download|file)$/, '/sessions/$1/$2'],
  ['HEAD', /^\/scheduling-sessions\/([^/]+)\/download$/, '/sessions/$1/download'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/(continue|close|approve-plan|dispatch-plan|messages|upgrade|design-confirm|design-challenge|compact)$/, '/sessions/$1/$2'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/(permissions|decisions)\/([^/]+)$/, '/sessions/$1/$2/$3'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)\/(move|steer)$/, '/sessions/$1/queue/$2/$3'],
  ['POST', /^\/scheduling-sessions\/([^/]+)\/queue\/clear$/, '/sessions/$1/queue/clear'],
  ['PUT', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'],
  ['PUT', /^\/scheduling-sessions\/([^/]+)\/mission$/, '/sessions/$1/mission'],
  ['DELETE', /^\/scheduling-sessions\/([^/]+)\/queue\/([^/]+)$/, '/sessions/$1/queue/$2'],
];

export function describeUnavailableOperation(method, pathname) {
  const verb = String(method || 'GET').toUpperCase();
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

export function desktopDevicePath(method, pathname) {
  if (!pathname.startsWith('/api/') || /%2f|%5c|%25/i.test(pathname)) return null;
  const route = pathname.slice(4);
  if (method === 'GET' && publicReads.has(route.slice(1))) return `${deviceApi}/api${route}`;
  if (method === 'GET' && route === '/scheduling-sessions') return `${deviceApi}/api/sessions`;
  if (method === 'GET' && /^\/dag-runs\/[a-zA-Z0-9_-]+$/.test(route)) return `${deviceApi}/api${route}`;
  const match = operation.find(([verb, pattern]) => verb === method && pattern.test(route));
  return match ? deviceApi + route.replace(match[1], match[2]) : null;
}

const csp = "default-src 'self' nomoto://console; connect-src 'self' nomoto://console; img-src 'self' nomoto://console data: blob:; media-src 'self' nomoto://console data: blob:; style-src 'self' nomoto://console 'unsafe-inline'; frame-src 'self' nomoto://console; object-src 'none'; base-uri 'none'; form-action 'none'";
const PREVIEW_CSP = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
const PREVIEW_ERROR_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'";

const MAX_JSON_BYTES = 32 * 1024 * 1024;
const MAX_HTML_PREVIEW_BYTES = 20 * 1024 * 1024;

function wantsHtmlPreviewError(request) {
  const dest = String(request.headers.get('sec-fetch-dest') || '').toLowerCase();
  if (dest === 'iframe' || dest === 'document') return true;
  return String(request.headers.get('accept') || '').toLowerCase().includes('text/html');
}

function previewFail(request, status, message) {
  const headOnly = request.method === 'HEAD';
  if (wantsHtmlPreviewError(request)) {
    return new Response(headOnly ? null : buildPreviewErrorHtml({ message }), {
      status,
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'content-security-policy': PREVIEW_ERROR_CSP,
      },
    });
  }
  if (headOnly) {
    return new Response(null, {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      },
    });
  }
  return Response.json({ error: message }, { status });
}

async function readPreviewErrorMessage(response, fallback, signal) {
  const defaultMsg = response.status === 413 ? '该 HTML 文件超过 20MB 在线预览上限，请下载后查看' : fallback;
  const type = response.headers?.get('content-type') || '';
  if (!/^application\/json(?:;|$)/i.test(type)) {
    await response.body?.cancel().catch(() => {});
    return defaultMsg;
  }
  try {
    const data = await readJsonWithSignal(response, signal);
    if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim();
  } catch { /* 回退固定提示 */ }
  return defaultMsg;
}

function readWithSignal(promise, signal, onAbort) {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    Promise.resolve(promise).then(
      value => { signal.removeEventListener('abort', handleAbort); resolve(value); },
      error => { signal.removeEventListener('abort', handleAbort); reject(error); },
    );
  });
}

async function readJsonWithSignal(response, signal) {
  if (!response?.body || typeof response.body.getReader !== 'function') {
    return readWithSignal(response.json(), signal);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  const cancelReader = () => { reader.cancel().catch(() => {}); };
  try {
    while (true) {
      let part;
      try { part = await readWithSignal(reader.read(), signal, cancelReader); }
      catch (error) {
        if (signal?.aborted) throw error;
        throw Object.assign(new Error('响应体传输中断', { cause: error }), { code: 'RESPONSE_STREAM_ERROR' });
      }
      const { done, value } = part;
      if (done) break;
      if (value) {
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > MAX_JSON_BYTES) throw new Error('响应体超出安全上限');
        chunks.push(buf);
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    try { reader.releaseLock(); } catch { /* 已取消或已释放 */ }
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

// 桌面设备视图协议桥：统一承载同 Wi-Fi 6 位对位码（wifi-pair / pairCode）、无相机粘贴完整备用绑定码（autoloop://bind?...）
// 与自有域名 HTTPS 的已授权设备请求，严格限定 /api/mobile/* 映射，绝不放行 /api/devices 管理后台路由。
export function createDeviceView({ bindingStore, consoleId, canAccess = () => false, fetchImpl = fetch, vpnClient = null, jsonTimeoutMs = 30000 }) {
  return async request => {
    const url = new URL(request.url);
    const fail = (status, error) => Response.json({ error }, { status });
    if (url.protocol !== 'nomoto:' || url.host !== 'console' || !canAccess()) return fail(403, '请先解锁 NoMoTo');
    const console = bindingStore.getConsole(consoleId);
    const token = bindingStore.getDeviceToken(consoleId);
    if (!console || !token) return fail(401, '设备授权已失效，请重新绑定');
    const sendToConsole = (pathnameWithSearch, init) => {
      if (console.peerId && vpnClient?.fetchForConsole) {
        return vpnClient.fetchForConsole({ ...console, deviceToken: token }, pathnameWithSearch, init);
      }
      return fetchImpl(new URL(pathnameWithSearch, console.origin), init);
    };

    const { pathname, search } = url;
    if (pathname.startsWith('/api/')) {
      const preview = (request.method === 'GET' || request.method === 'HEAD') && /^\/api\/scheduling-sessions\/([\w-]+)\/preview$/.exec(pathname);
      if (preview) {
        const signal = AbortSignal.any([request.signal, AbortSignal.timeout(jsonTimeoutMs)]);
        const headers = { 'x-device-token': token, 'x-console-request': '1', 'content-type': 'application/json' };
        try {
          const requested = url.searchParams.get('path');
          if (isSvgPreviewBlocked(requested)) return previewFail(request, 400, 'SVG 仅支持按图片预览，不能作为 HTML 执行');
          const ticketPath = `${deviceApi}/sessions/${preview[1]}/preview-ticket?path=${encodeURIComponent(requested || '')}`;
          const issued = await sendToConsole(ticketPath, {
            method: 'POST', headers, redirect: 'error', signal, body: JSON.stringify({ path: requested }),
          });
          if (!issued.ok) {
            const msg = await readPreviewErrorMessage(issued, '预览内容不可用', signal);
            return previewFail(request, issued.status, msg);
          }
          const { ticket } = await readJsonWithSignal(issued, signal);
          if (typeof ticket !== 'string' || !ticket) return previewFail(request, 502, '缺少预览凭证');
          if (request.method === 'HEAD') {
            return new Response(null, { status: 200, headers: {
              'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
              'content-security-policy': PREVIEW_CSP,
            } });
          }
          // 票据校验通过后，改经 sendToConsole 走 /api/mobile/sessions/:id/download：
          // 既避开 VPN 中转对非 /api/mobile/* 的 403 拦截，也不丢弃中转路径前缀或直连不可达的 console.origin。
          const downloadPath = `${deviceApi}/sessions/${preview[1]}/download?path=${encodeURIComponent(requested || '')}`;
          const html = await sendToConsole(downloadPath, {
            method: 'GET',
            headers: { 'x-device-token': token, 'x-console-request': '1' },
            redirect: 'error',
            signal,
          });
          if (!html.ok) {
            const msg = await readPreviewErrorMessage(html, '预览内容不可用', signal);
            return previewFail(request, html.status, msg);
          }
          const htmlType = String(html.headers?.get('content-type') || '').trim();
          if (htmlType && !/^(?:text\/html|application\/octet-stream)(?:;|$)/i.test(htmlType)) {
            await html.body?.cancel().catch(() => {});
            return previewFail(request, 502, '控制台未返回 HTML 预览内容，请下载后查看');
          }
          const contentLength = Number(html.headers?.get('content-length') || 0);
          if (contentLength > MAX_HTML_PREVIEW_BYTES) {
            await html.body?.cancel().catch(() => {});
            return previewFail(request, 413, '该 HTML 文件超过 20MB 在线预览上限，请下载后查看');
          }
          return new Response(html.body, { headers: {
            'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-security-policy': PREVIEW_CSP,
          } });
        } catch { return previewFail(request, 502, '无法读取控制台预览'); }
      }
      const remote = desktopDevicePath(request.method, pathname);
      if (!remote) {
        return Response.json({
          error: describeUnavailableOperation(request.method, pathname),
          code: 'REMOTE_OPERATION_UNAVAILABLE',
        }, { status: 403 });
      }
      const startingAudit = request.method === 'POST' && pathname === '/api/source-audits';
      const uncertainAudit = () => Response.json({
        error: '控制台响应超时，体检可能已在后台开始，请在列表里查看', code: 'SOURCE_AUDIT_START_UNCERTAIN',
      }, { status: 502 });
      const creatingSession = request.method === 'POST' && pathname === '/api/scheduling-sessions';
      const uncertainSessionCreate = () => Response.json({
        error: '控制台响应超时或连接中断，会话可能已在后台创建，请先刷新会话列表确认，避免重复创建',
        code: 'SESSION_CREATE_UNCERTAIN',
      }, { status: 502 });
      const creatingDag = request.method === 'POST' && pathname === '/api/dag-runs';
      const uncertainDagCreate = () => Response.json({
        error: '控制台响应超时或连接中断，DAG 创建可能已在后台进行，请先刷新运行列表核实，避免重复提交',
        code: 'DAG_CREATE_UNCERTAIN',
      }, { status: 502 });
      const cancellingDag = request.method === 'POST' && /^\/api\/dag-runs\/[a-zA-Z0-9_-]+\/cancel$/.test(pathname);
      const uncertainDagCancel = () => Response.json({
        error: '控制台响应超时或连接中断，取消请求可能已送达，请刷新运行详情核实（可安全重试）',
        code: 'DAG_CANCEL_UNCERTAIN',
      }, { status: 502 });
      const headers = { 'x-device-token': token, 'x-console-request': '1' };
      const contentType = request.headers.get('content-type');
      if (contentType) headers['content-type'] = contentType;
      const download = remote.endsWith('/download');
      if (download) {
        for (const name of ['range', 'if-range']) {
          const value = request.headers.get(name);
          if (value) headers[name] = value;
        }
      }
      const pluginFrame = remote.startsWith(`${deviceApi}/desktop-plugins/`) && remote.endsWith('/panel-frame');
      // 一键探测含真实模型请求（单模型上限 40s），不能用普通 JSON 30s 超时掐断。
      const timeoutMs = remote.endsWith('/admin/platform-models/probe') ? Math.max(jsonTimeoutMs, 120000) : jsonTimeoutMs;
      const signal = download ? request.signal : AbortSignal.any([request.signal, AbortSignal.timeout(timeoutMs)]);
      let response, payload, jsonRead = false;
      try {
        // 缓冲请求体为定长字节再发上游：避免 HTTP/1.1 服务端在读体前提前返回 401/403（如设备被吊销）时，
        // 流式 chunked 写体触发 EPIPE/ECONNRESET 把真实 401 误报成 502 网络失败。
        const rawBody = request.body && request.method !== 'GET' && request.method !== 'HEAD'
          ? new Uint8Array(await request.arrayBuffer())
          : null;
        const body = rawBody ? { body: rawBody } : {};
        const options = {
          method: request.method === 'HEAD' ? 'GET' : request.method, headers, redirect: 'error', signal, ...body,
        };
        for (let attempt = 0; ; attempt += 1) {
          try {
            response = await sendToConsole(remote + search, options);
            const type = response.headers.get('content-type') || '';
            if (request.method === 'GET' && response.ok && !download && !pluginFrame && /^application\/json(?:;|$)/i.test(type)) {
              payload = await readJsonWithSignal(response, signal);
              jsonRead = true;
            }
            break;
          } catch (error) {
            if (request.method !== 'GET' || signal.aborted || attempt > 0 || (response && error.code !== 'RESPONSE_STREAM_ERROR')) throw error;
            response = null;
          }
        }
        if (request.method === 'HEAD') {
          await response.body?.cancel();
          const safeHeaders = {};
          for (const name of ['content-length', 'accept-ranges', 'etag', 'last-modified']) {
            const value = response.headers.get(name);
            if (value) safeHeaders[name] = value;
          }
          return new Response(null, { status: response.status, headers: safeHeaders });
        }
        const type = response.headers.get('content-type') || '';
        if (pluginFrame && response.ok) {
          if (!/^text\/html(?:;|$)/i.test(type)) {
            await response.body?.cancel();
            return fail(502, '插件没有返回 HTML 面板');
          }
          return new Response(response.body, { headers: {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'",
            'x-content-type-options': 'nosniff', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
          } });
        }
        const binary = download && (response.ok || response.status === 416);
        const inlineRequested = binary && response.status !== 416 && url.searchParams.get('inline') === '1';
        const preview = binary
          ? resolveInlineDownload(url.searchParams.get('path') || '', { inline: inlineRequested })
          : null;
        if (!binary && !/^application\/json(?:;|$)/i.test(type)) {
          await response.body?.cancel();
          if (startingAudit) return uncertainAudit();
          if (creatingSession && response.status >= 500) return uncertainSessionCreate();
          if (creatingDag && response.status >= 500) return uncertainDagCreate();
          if (cancellingDag && response.status >= 500) return uncertainDagCancel();
          return fail(502, '控制台没有返回设备接口响应');
        }
        if (remote === `${deviceApi}/desktop-plugins` && response.status === 404) {
          await response.body?.cancel();
          return fail(404, '当前控制台版本尚未提供 Mac 插件接口，请更新控制台服务');
        }
        if (!binary) {
          if (!jsonRead) payload = await readJsonWithSignal(response, signal);
          return Response.json(payload, { status: response.status, headers: {
            'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
            ...(response.headers.get('x-nomoto-state-stale') === '1' ? { 'x-nomoto-state-stale': '1' } : {}),
          } });
        }
        const downloadHeaders = {};
        for (const name of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
          const value = response.headers.get(name);
          if (value) downloadHeaders[name] = value;
        }
        if (response.status === 416) {
          return new Response(response.body, { status: 416, headers: {
            'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
            ...downloadHeaders,
          } });
        }
        const previewHeaders = {};
        if (preview.cspOverride) {
          previewHeaders['content-security-policy'] = preview.cspOverride;
          previewHeaders['x-frame-options'] = 'DENY';
        } else if (preview.allowSameOriginFrame) {
          previewHeaders['x-frame-options'] = 'SAMEORIGIN';
        }
        return new Response(response.body, { status: response.status, headers: {
          'content-type': preview.contentType,
          'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
          ...downloadHeaders,
          ...previewHeaders,
          ...(!preview.inline ? { 'content-disposition': response.headers.get('content-disposition') || 'attachment' } : {}),
        } });
      } catch (error) {
        if (startingAudit) return uncertainAudit();
        const interrupted = !request.signal?.aborted && (signal?.aborted || error?.code === 'RESPONSE_STREAM_ERROR');
        if (creatingSession && interrupted) return uncertainSessionCreate();
        if (creatingDag && interrupted) return uncertainDagCreate();
        if (cancellingDag && interrupted) return uncertainDagCancel();
        return fail(502, '无法连接控制台设备接口');
      }
    }

    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const type = mime.get(path.extname(relative));
    if (request.method !== 'GET' || !type || !/^(?:[\w-]+\/)*[\w.-]+$/.test(relative)) return fail(404, '资源不存在');
    const source = relative === 'mobile/icon.svg' ? 'mobile/app/www/icon.svg'
      : relative.startsWith('mobile/src/') ? relative : `public/${relative}`;
    try {
      const body = await readFile(path.join(desktopRoot, 'device-ui', source)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return readFile(path.join(desktopRoot, '..', source));
      });
      return new Response(body, { headers: {
        'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff', 'content-security-policy': csp,
      } });
    } catch {
      return fail(404, '资源不存在');
    }
  };
}
