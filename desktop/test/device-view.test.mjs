import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeviceView, desktopDevicePath } from '../src/device-view.mjs';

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
      if (target.includes('/api/mobile/sessions/s1/download?path=design-2mb.html')) {
        return new Response(twoMbHtml, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      }
      return Response.json({ ok: true });
    },
  });

  const head = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=design-2mb.html', { method: 'HEAD' }));
  assert.equal(head.status, 200);
  assert.match(head.headers.get('content-type') || '', /^text\/html/i);
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal(calls.some(u => u.includes('/download')), false, 'HEAD 预检只验票据，不重复下载 2MB 正文');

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
  assert.equal(calls.some(u => u.includes('/mobile/preview')), false, 'HTML 预览不得再走非 /api/mobile/* 的 /mobile/preview');
});

test('Mac device-view：VPN 中转模式下 HTML 预览经 sendToConsole 走 /api/mobile/.../download，绝不直连 console.origin/mobile/preview', async () => {
  const relayCalls = [];
  const directCalls = [];
  const view = createDeviceView({
    bindingStore: {
      getConsole: id => (id === 'c1' ? { id: 'c1', origin: 'http://127.0.0.1:50761', peerId: 'peer_mac_1' } : null),
      getDeviceToken: id => (id === 'c1' ? 'dev-token-vpn' : null),
    },
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async url => {
      directCalls.push(String(url));
      throw new Error('VPN 模式下不应直连 console.origin');
    },
    vpnClient: {
      fetchForConsole: async (_console, pathnameWithSearch) => {
        relayCalls.push(pathnameWithSearch);
        if (!pathnameWithSearch.startsWith('/api/mobile/')) {
          return Response.json({ error: '应用级 VPN 中转严禁访问非 /api/mobile/* 管理路由', code: 'FORBIDDEN_PATH' }, { status: 403 });
        }
        if (pathnameWithSearch.includes('/preview-ticket')) {
          return Response.json({ ticket: 'tkt-vpn-1', url: '/mobile/preview?ticket=tkt-vpn-1' });
        }
        if (pathnameWithSearch.startsWith('/api/mobile/sessions/s1/download?path=report.html')) {
          return new Response('<h1>VPN OK</h1>', { status: 200, headers: { 'content-type': 'application/octet-stream' } });
        }
        return Response.json({ error: 'not found' }, { status: 404 });
      },
    },
  });
  const res = await view(new Request('nomoto://console/api/scheduling-sessions/s1/preview?path=report.html', {
    headers: { accept: 'text/html', 'sec-fetch-dest': 'iframe' },
  }));
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<h1>VPN OK</h1>');
  assert.equal(directCalls.length, 0);
  assert.equal(relayCalls.length, 2);
  assert.ok(relayCalls.every(p => p.startsWith('/api/mobile/')));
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
      if (target.includes('json-leak.html') && target.includes('/preview-ticket')) {
        return Response.json({ ticket: 'tkt-json' });
      }
      if (target.includes('/api/mobile/sessions/s1/download?path=json-leak.html')) {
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

test('Mac device-view：插件市场与手动压缩路由白名单（Spec §3）——允许路径/方法/编码边界透传，其余一律拦截', async () => {
  // 放行映射：与设备端 MOBILE_WRITE_ROUTES 同一目标路径
  assert.equal(desktopDevicePath('GET', '/api/session-plugins/marketplace'), '/api/mobile/session-plugins/marketplace');
  assert.equal(desktopDevicePath('POST', '/api/session-plugins/billion-context/install'), '/api/mobile/session-plugins/billion-context/install');
  assert.equal(desktopDevicePath('PATCH', '/api/session-plugins/billion-context/settings'), '/api/mobile/session-plugins/billion-context/settings');
  assert.equal(desktopDevicePath('PUT', '/api/session-plugins/billion-context/settings'), '/api/mobile/session-plugins/billion-context/settings');
  assert.equal(desktopDevicePath('POST', '/api/session-plugins/billion-context/restart'), '/api/mobile/session-plugins/billion-context/restart');
  assert.equal(desktopDevicePath('DELETE', '/api/session-plugins/billion-context'), '/api/mobile/session-plugins/billion-context');
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions/s1/compact'), '/api/mobile/sessions/s1/compact');
  // URL 编码的会话 id 原样透传（不二次编码，由控制台侧 decodeURIComponent）
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions/s%201/compact'), '/api/mobile/sessions/s%201/compact');
  assert.equal(desktopDevicePath('POST', '/api/dag-runs/dag_123/cancel'), '/api/mobile/dag-runs/dag_123/cancel');

  // 方法错配、路径加段、编码穿越、通用插件卸载：绝不放开
  assert.equal(desktopDevicePath('GET', '/api/session-plugins/billion-context/settings'), null);
  assert.equal(desktopDevicePath('POST', '/api/session-plugins/billion-context/settings'), null);
  assert.equal(desktopDevicePath('PATCH', '/api/session-plugins/billion-context/install'), null);
  assert.equal(desktopDevicePath('DELETE', '/api/session-plugins/billion-context/install'), null);
  assert.equal(desktopDevicePath('DELETE', '/api/session-plugins/notebooklm'), null, '通用插件卸载不在桌面白名单，卸载只走 billion-context 市场路由');
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions//compact'), null);
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions/s1/compact/extra'), null);
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions/s1%2F..%2Fadmin/compact'), null);
  assert.equal(desktopDevicePath('GET', '/api/session-plugins/marketplace/../../admin/platform-models'), null);
  assert.equal(desktopDevicePath('GET', '/api/dag-runs/dag_123/cancel'), null);
  assert.equal(desktopDevicePath('POST', '/api/dag-runs/dag_123/cancel/extra'), null);
  assert.equal(desktopDevicePath('POST', '/api/dag-runs/dag_123%2Fother/cancel'), null);
  // 既有映射零回归
  assert.equal(desktopDevicePath('GET', '/api/session-plugins'), '/api/mobile/desktop-plugins');
  assert.equal(desktopDevicePath('GET', '/api/session-plugins/scan-local'), '/api/mobile/session-plugins/scan-local');

  const calls = [];
  const view = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async (url, init = {}) => {
      calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
      return Response.json({ ok: true });
    },
  });
  const json = { 'content-type': 'application/json' };

  const market = await view(new Request('nomoto://console/api/session-plugins/marketplace', { headers: { accept: 'application/json' } }));
  assert.equal(market.status, 200);
  assert.deepEqual(await market.json(), { ok: true });
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/session-plugins/marketplace');
  assert.equal(calls.at(-1).method, 'GET');
  assert.equal(calls.at(-1).headers['x-device-token'], 'dev-token-1');
  assert.equal(calls.at(-1).headers['x-console-request'], '1');

  const install = await view(new Request('nomoto://console/api/session-plugins/billion-context/install', {
    method: 'POST', headers: json, body: JSON.stringify({ consentAccepted: true }),
  }));
  assert.equal(install.status, 200);
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/session-plugins/billion-context/install');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).headers['content-type'], 'application/json');
  assert.equal(await new Response(calls.at(-1).body).text(), '{"consentAccepted":true}');

  await view(new Request('nomoto://console/api/session-plugins/billion-context/settings', {
    method: 'PATCH', headers: json, body: JSON.stringify({ enabled: false, applyToUserSessions: true }),
  }));
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/session-plugins/billion-context/settings');
  assert.equal(calls.at(-1).method, 'PATCH');

  await view(new Request('nomoto://console/api/session-plugins/billion-context/restart', { method: 'POST', headers: json, body: '{}' }));
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/session-plugins/billion-context/restart');
  assert.equal(calls.at(-1).method, 'POST');

  await view(new Request('nomoto://console/api/session-plugins/billion-context', {
    method: 'DELETE', headers: json, body: JSON.stringify({ purgeCache: true }),
  }));
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/session-plugins/billion-context');
  assert.equal(calls.at(-1).method, 'DELETE');
  assert.equal(await new Response(calls.at(-1).body).text(), '{"purgeCache":true}');

  await view(new Request('nomoto://console/api/scheduling-sessions/s1/compact', { method: 'POST', headers: json, body: '{}' }));
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/sessions/s1/compact');
  assert.equal(calls.at(-1).method, 'POST');

  await view(new Request('nomoto://console/api/dag-runs/dag_123/cancel', { method: 'POST', headers: json, body: '{}' }));
  assert.equal(calls.at(-1).url, 'https://console.example.com/api/mobile/dag-runs/dag_123/cancel');
  assert.equal(calls.at(-1).method, 'POST');
  assert.equal(calls.at(-1).headers['x-device-token'], 'dev-token-1');

  // 白名单之外：403 拦截且绝不触达控制台
  const before = calls.length;
  const deniedDelete = await view(new Request('nomoto://console/api/session-plugins/notebooklm', { method: 'DELETE' }));
  assert.equal(deniedDelete.status, 403);
  assert.match((await deniedDelete.json()).error, /控制台浏览器/);
  const deniedEncoded = await view(new Request('nomoto://console/api/scheduling-sessions/s1%2Fx/compact', {
    method: 'POST', headers: json, body: '{}',
  }));
  assert.equal(deniedEncoded.status, 403);
  const deniedMethod = await view(new Request('nomoto://console/api/session-plugins/billion-context/settings', { method: 'GET' }));
  assert.equal(deniedMethod.status, 403);
  assert.equal(calls.length, before, '被拦截路由不得转发到控制台');
});

test('Mac device-view：不可用与高风险操作返回明确 403 原因与 REMOTE_OPERATION_UNAVAILABLE，且零转发', async () => {
  const calls = [];
  const view = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async url => { calls.push(String(url)); return Response.json({ ok: true }); },
  });
  const blockedCases = [
    ['POST', '/api/dag-runs/dag_1/slots/1/slot-release', /释放槽位.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/slot-release', /释放槽位.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/revive', /复活.*控制台浏览器/],
    ['POST', '/api/dag-runs/dag_1/reconcile-delivery', /交付对账.*控制台浏览器/],
    ['GET', '/api/devices', /设备.*控制台浏览器/],
    ['POST', '/api/devices/bindings', /设备.*控制台浏览器/],
    ['POST', '/api/scheduling-sessions/s1/mission/reconcile', /主线.*控制台浏览器/],
    ['POST', '/api/runs/run_1/cancel', /控制台浏览器/],
  ];
  for (const [method, pathname, pattern] of blockedCases) {
    assert.equal(desktopDevicePath(method, pathname), null, `应拒绝映射: ${method} ${pathname}`);
    const res = await view(new Request(`nomoto://console${pathname}`, {
      method,
      ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
    }));
    assert.equal(res.status, 403, `${method} ${pathname}`);
    const data = await res.json();
    assert.equal(data.code, 'REMOTE_OPERATION_UNAVAILABLE', `${method} ${pathname}`);
    assert.match(data.error, pattern, `${method} ${pathname}: ${data.error}`);
  }
  assert.equal(calls.length, 0, '不可用操作绝不触达控制台');
});

test('Mac device-view：DAG 创建与取消的超时、断流、鉴权拒绝与网络失败如实报错，不伪造成功', async () => {
  // 1. 锁定/缺失凭证拦截
  const locked = createDeviceView({ bindingStore: makeBindingStore(), consoleId: 'c1', canAccess: () => false });
  assert.equal((await locked(new Request('nomoto://console/api/dag-runs/dag_1/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status, 403);
  const unbound = createDeviceView({ bindingStore: { getConsole: () => null, getDeviceToken: () => null }, consoleId: 'c1', canAccess: () => true });
  assert.equal((await unbound(new Request('nomoto://console/api/dag-runs/dag_1/cancel', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status, 401);

  // 2. 上游 401 吊销原样透传
  const revokedView = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async () => Response.json({ error: '设备未授权或授权已失效，请重新绑定' }, { status: 401 }),
  });
  const revokedRes = await revokedView(new Request('nomoto://console/api/dag-runs/dag_1/cancel', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(revokedRes.status, 401);
  assert.match((await revokedRes.json()).error, /设备未授权/);

  // 3. 取消超时 / 5xx 非 JSON / 断流返回 502 + DAG_CANCEL_UNCERTAIN
  for (const fetchImpl of [
    async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')));
    }),
    async () => new Response('<html>bad gateway</html>', { status: 502, headers: { 'content-type': 'text/html' } }),
    async () => new Response(new ReadableStream({ start(c) { c.error(new Error('stream dropped')); } }), { headers: { 'content-type': 'application/json' } }),
  ]) {
    const view = createDeviceView({ bindingStore: makeBindingStore(), consoleId: 'c1', canAccess: () => true, fetchImpl, jsonTimeoutMs: 30 });
    const res = await view(new Request('nomoto://console/api/dag-runs/dag_1/cancel', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    }));
    assert.equal(res.status, 502);
    const body = await res.json();
    assert.equal(body.code, 'DAG_CANCEL_UNCERTAIN');
    assert.match(body.error, /取消/);
  }

  // 4. 创建超时 / 5xx 非 JSON 返回 502 + DAG_CREATE_UNCERTAIN
  const slowCreate = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    jsonTimeoutMs: 30,
    fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new DOMException('Aborted', 'AbortError')));
    }),
  });
  const createRes = await slowCreate(new Request('nomoto://console/api/dag-runs', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(createRes.status, 502);
  const createBody = await createRes.json();
  assert.equal(createBody.code, 'DAG_CREATE_UNCERTAIN');
  assert.match(createBody.error, /创建/);

  // 5. 网络直连失败返回 502
  const offlineView = createDeviceView({
    bindingStore: makeBindingStore(),
    consoleId: 'c1',
    canAccess: () => true,
    fetchImpl: async () => { throw new TypeError('fetch failed'); },
  });
  const offlineRes = await offlineView(new Request('nomoto://console/api/dag-runs/dag_1/cancel', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(offlineRes.status, 502);
  assert.match((await offlineRes.json()).error, /无法连接控制台/);
});
