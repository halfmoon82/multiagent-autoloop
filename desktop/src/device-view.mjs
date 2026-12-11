import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEVICE_VIEW = 'nomoto://console/';
const desktopRoot = fileURLToPath(new URL('../', import.meta.url));
const mime = new Map([
  ['.html', 'text/html'], ['.mjs', 'text/javascript'], ['.css', 'text/css'], ['.svg', 'image/svg+xml'],
]);
const methods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE']);

export function createDeviceView({ bindingStore, consoleId, canAccess = () => false, assetsRoot, fetchImpl = fetch }) {
  return async request => {
    const url = new URL(request.url);
    const fail = (status, error) => Response.json({ error }, { status });
    if (url.protocol !== 'nomoto:' || url.host !== 'console' || !canAccess()) return fail(403, '请先解锁 NoMoTo');
    const console = bindingStore.getConsole(consoleId);
    const token = bindingStore.getDeviceToken(consoleId);
    if (!console || !token) return fail(401, '设备授权已失效，请重新绑定');

    const { pathname, search } = url;
    const isDownload = /^\/api\/mobile\/sessions\/[^/]+\/download$/.test(pathname);
    const isPreview = pathname === '/mobile/preview';
    if (pathname.startsWith('/api/mobile/') || isPreview) {
      if (!methods.has(request.method) || (isPreview && request.method !== 'GET')
          || ['/api/mobile/bind', '/api/mobile/revoke'].includes(pathname)
          || /%2f|%5c|%25/i.test(pathname)) return fail(404, '设备接口不可用');
      const headers = { 'x-device-token': token, 'x-console-request': '1' };
      const contentType = request.headers.get('content-type');
      if (contentType) headers['content-type'] = contentType;
      const signal = AbortSignal.any([request.signal, AbortSignal.timeout(isDownload ? 120000 : 30000)]);
      try {
        const body = request.body ? { body: request.body, duplex: 'half' } : {};
        const response = await fetchImpl(new URL(pathname + search, console.origin), {
          method: request.method, headers, redirect: 'error', signal, ...body,
        });
        const upstreamType = response.headers.get('content-type') || '';
        const isJson = /^application\/json(?:;|$)/i.test(upstreamType);
        const binary = isDownload && response.ok;
        const preview = isPreview && response.ok && /^text\/html(?:;|$)/i.test(upstreamType);
        if (!isJson && !binary && !preview) {
          await response.body?.cancel();
          return fail(502, '控制台没有返回设备接口响应');
        }
        const outHeaders = {
          'content-type': binary ? 'application/octet-stream' : preview ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
          'x-content-type-options': 'nosniff',
          'cache-control': 'no-store',
        };
        if (preview) outHeaders['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:";
        if (binary) outHeaders['content-disposition'] = 'attachment';
        return new Response(response.body, { status: response.status, headers: outHeaders });
      } catch {
        return fail(502, '无法连接控制台设备接口');
      }
    }

    const relative = pathname === '/' ? 'index.html' : pathname.slice(1);
    const type = mime.get(path.extname(relative));
    if (request.method !== 'GET' || !type || !/^(?:[\w-]+\/)*[\w.-]+$/.test(relative)) return fail(404, '资源不存在');
    const root = assetsRoot || path.join(desktopRoot, 'device-ui');
    const fromRepo = relative.startsWith('src/')
      ? path.join(desktopRoot, '../mobile', relative)
      : path.join(desktopRoot, '../mobile/app/www', relative);
    try {
      const desktopFile = relative === 'device-ui.mjs' ? new URL('./device-ui.mjs', import.meta.url) : null;
      let body = await readFile(desktopFile || path.join(root, relative)).catch(error => {
        if (error.code !== 'ENOENT' || assetsRoot || desktopFile) throw error;
        return readFile(fromRepo);
      });
      if (relative === 'index.html') {
        body = body.toString('utf8').replace('<script type="module" src="./app.mjs"></script>',
          '<script type="module" src="/device-ui.mjs"></script>');
      }
      return new Response(body, { headers: {
        'content-type': type + '; charset=utf-8',
        'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'self' nomoto://console; connect-src 'self' nomoto://console; img-src 'self' nomoto://console data: blob:; style-src 'self' nomoto://console 'unsafe-inline'; frame-src 'self' nomoto://console; object-src 'none'; base-uri 'none'; form-action 'none'",
      } });
    } catch {
      return fail(404, '资源不存在');
    }
  };
}
