import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceView } from '../src/device-view.mjs';

function makeBindingStore() {
  return {
    getConsole: id => (id === 'c1' ? { id: 'c1', origin: 'https://console.example.com' } : null),
    getDeviceToken: id => (id === 'c1' ? 'dev-token-1' : null),
  };
}

test('Mac device-view：2MB 内嵌图片 HTML 正常返回且 CSP 含 img-src data: 与沙箱，HEAD 预检不拉取正文', async () => {
  const twoMbHtml = `<!doctype html><html><body><img src="data:image/png;base64,AAAA"><!-- ${'A'.repeat(2 * 1024 * 1024)} --></body></html>`;
  const calls = [];
  const view = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async url => {
      const target = String(url);
      calls.push(target);
      if (target.includes('/preview-ticket')) {
        return Response.json({ ticket: 'tkt-2mb', url: '/mobile/preview?ticket=tkt-2mb' });
      }
      if (target.includes('/mobile/preview?ticket=tkt-2mb')) {
        return new Response(twoMbHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return Response.json({ ok: true });
    },
  });

  const head = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=design-2mb.html', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') || '', /^text\/html/i);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(calls.some(u => u.includes('/mobile/preview')), false, 'HEAD 预检只验票据，不重复下载 2MB 正文');

  const res = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=design-2mb.html', {
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  }));
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') || '', /^text\/html/i);
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /sandbox allow-scripts/);
  assert.match(csp, /img-src data:/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.equal((await res.text()).length, twoMbHtml.length);
});

test('Mac device-view：预览报错（超 20MB / 失效路径 / 上游误返 JSON）在 iframe 导航下返回可读 HTML 错误页，杜绝裸 JSON', async () => {
  const view = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async url => {
      const target = String(url);
      if (target.includes('huge.html')) {
        return Response.json({ error: '该 HTML 文件超过 20MB 在线预览上限，请下载后查看' }, { status: 413 });
      }
      if (target.includes('missing.html')) {
        return Response.json({ error: '产物不存在或已移出会话目录' }, { status: 404 });
      }
      if (target.includes('json-leak.html')) {
        return Response.json({ ticket: 'tkt-json' });
      }
      if (target.includes('/mobile/preview?ticket=tkt-json')) {
        return Response.json({ error: '上游异常裸 JSON' }, { status: 200 });
      }
      return Response.json({ error: 'not found' }, { status: 404 });
    },
  });

  const iframeHeaders = { accept: 'text/html,application/xhtml+xml,*/*;q=0.8', 'sec-fetch-dest': 'iframe' };

  const over = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=huge.html', { headers: iframeHeaders }));
  assert.equal(over.status, 413);
  assert.match(over.headers.get('content-type') || '', /^text\/html/i);
  assert.match(over.headers.get('content-security-policy') || '', /\bsandbox\b/);
  const overHtml = await over.text();
  assert.match(overHtml, /20MB/);
  assert.doesNotMatch(overHtml.trim(), /^\{/);

  const missing = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=missing.html', { headers: iframeHeaders }));
  assert.equal(missing.status, 404);
  assert.match(missing.headers.get('content-type') || '', /^text\/html/i);
  const missingHtml = await missing.text();
  assert.match(missingHtml, /不存在/);
  assert.doesNotMatch(missingHtml.trim(), /^\{/);

  const jsonLeak = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=json-leak.html', { headers: iframeHeaders }));
  assert.equal(jsonLeak.status, 502);
  assert.match(jsonLeak.headers.get('content-type') || '', /^text\/html/i);
  const leakHtml = await jsonLeak.text();
  assert.doesNotMatch(leakHtml.trim(), /^\{/, '即使上游 200 误返 application/json 也绝不放进 iframe');

  // 非 HTML 导航（前端预检/API 调用）仍返回结构化 JSON 错误并透传原因
  const apiOver = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=huge.html', {
    headers: { accept: 'application/json' },
  }));
  assert.equal(apiOver.status, 413);
  assert.match(apiOver.headers.get('content-type') || '', /^application\/json/i);
  assert.match((await apiOver.json()).error, /20MB/);
});
