import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { createVpnServiceServer } from '../vpn-service/src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createPushDispatcher } from '../src/push-dispatch.mjs';
import { routeFromNotificationClick } from '../public/notify-banner.mjs';

const root = new URL('../', import.meta.url);
const sourceUrls = new Map();

// Load the actual native registration path with SDK-shaped host objects, including dependencies.
function arkUrl(name) {
  if (sourceUrls.has(name)) return sourceUrls.get(name);
  let js = stripTypeScriptTypes(readFileSync(new URL(`harmony/entry/src/main/ets/${name}.ets`, root), 'utf8'));
  js = js.replace(/import\s+(.+?)\s+from\s+['"]@kit\.[^'"]+['"];?/g, 'const $1 = globalThis.__harmonyReworkKits;');
  js = js.replace(/from\s+['"]\.\/([^'"]+)['"]/g, (_all, dep) => `from '${arkUrl(dep)}'`);
  const url = `data:text/javascript;base64,${Buffer.from(js).toString('base64')}`;
  sourceUrls.set(name, url);
  return url;
}

class Controller {
  scripts = [];
  handlers = new Map();
  setWebSchemeHandler(name, handler) { this.handlers.set(name, handler); }
  registerJavaScriptProxy() {}
  loadUrl() {}
  async runJavaScript(js) { this.scripts.push(js); return ''; }
}
class SchemeHandler { onRequestStart(cb) { this.start = cb; } }
class SchemeResponse {
  headers = {};
  setStatus(status) { this.status = status; }
  setStatusText() {}
  setMimeType() {}
  setEncoding() {}
  setHeaderByName(k, v) { this.headers[k] = v; }
}
globalThis.__harmonyReworkKits = {
  webview: { WebviewController: Controller, WebSchemeHandler: SchemeHandler, WebSchemeHandlerResponse: SchemeResponse },
  UIAbility: class {}, display: {}, pushService: {}, userAuth: {}, asset: {},
  scanBarcode: {}, scanCore: {}, detectBarcode: {}, picker: {}, cryptoFramework: {}, http: {}, socket: {},
};

function assetStore() {
  const rows = new Map();
  return {
    async add(attrs) { rows.set(Buffer.from(attrs.get(2)).toString(), attrs.get(1)); },
    async query(attrs) {
      const found = rows.get(Buffer.from(attrs.get(2)).toString());
      if (!found) throw Object.assign(new Error('The asset is not found.'), { code: 24000002 });
      return [new Map([[1, found]])];
    },
    async remove(attrs) { rows.delete(Buffer.from(attrs.get(2)).toString()); },
  };
}

async function runtimeFixture({ assets = assetStore(), nativeAsset = false, fetchImpl, pairExchangeImpl } = {}) {
  if (nativeAsset) {
    Object.assign(globalThis.__harmonyReworkKits.asset, assets, {
      Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
      Accessibility: { DEVICE_FIRST_UNLOCKED: 1 }, ConflictResolution: { OVERWRITE: 1 }, ReturnType: { ALL: 0 },
    });
  }
  const mod = await import(arkUrl('EntryAbility'));
  const requests = [];
  const runtime = mod.createHarmonyStageRuntime({
    assetApi: nativeAsset ? undefined : assets,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pushApi: { getToken: async () => 'fixture-harmony-push-token' },
    pairExchangeImpl,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      if (fetchImpl) return fetchImpl(url, init);
      return new Response(JSON.stringify({ ok: true, deviceToken: 'a'.repeat(64), vpnTicket: 'fixture-ticket' }));
    },
  });
  await runtime.getShellBridge().authenticateBiometric();
  return { mod, runtime, requests, assets };
}

const bindCode = 'autoloop://bind?route=https%3A%2F%2Fvpn.example&peer=home&token=' + 'b'.repeat(64);

for (const nativeAsset of [false, true]) {
  test(`official relay bind initializes a missing asset and preserves install identity (${nativeAsset ? 'native' : 'injected'})`, async () => {
    const first = await runtimeFixture({ nativeAsset });
    const bound = await first.runtime.getShellBridge().bindConsole({ bindCode });
    const bind = first.requests.find(r => r.url.endsWith('/bind'));
    const installId = JSON.parse(bind.init.body).deviceInstallId;
    assert.match(installId ?? '', /^[A-Za-z0-9._:-]{3,128}$/, 'vpn-service authenticateDeviceRequest install-id contract');
    assert.equal(bind.init.headers['x-device-install-id'], installId);
    await first.runtime.getTunnelClient().fetchForConsole(bound.consoleId, '/api/mobile/api/state');
    assert.equal(first.requests.at(-1).init.headers['x-device-install-id'], installId);
    const restarted = await runtimeFixture({ assets: first.assets, nativeAsset });
    await restarted.runtime.getShellBridge().bindConsole({ bindCode });
    const again = restarted.requests.find(r => r.url.endsWith('/bind'));
    assert.equal(JSON.parse(again.init.body).deviceInstallId, installId, 'identity survives runtime reconstruction');
    const paired = await runtimeFixture({ assets: first.assets, nativeAsset, pairExchangeImpl: async req => {
      assert.equal(req.deviceInstallId, installId, 'encrypted Wi-Fi exchange receives the same identity');
      return { consoleId: 'con_wifi', lanOrigin: 'http://wifi.example', deviceToken: 'c'.repeat(64) };
    } });
    await paired.runtime.getShellBridge().pairWifiSixDigit({ pairCode: '123456' });
  });

  test(`install identity propagates storage errors without writing or binding (${nativeAsset ? 'native' : 'injected'})`, async () => {
    for (const code of [24000001, 24000003, undefined, '24000002']) {
      const failure = Object.assign(new Error('Storage failure'), { code });
      const assets = assetStore();
      const query = assets.query;
      let unavailable = true;
      let writes = 0;
      assets.query = async attrs => {
        if (unavailable) throw failure;
        return query(attrs);
      };
      const add = assets.add;
      assets.add = async attrs => { writes++; return add(attrs); };
      const f = await runtimeFixture({ assets, nativeAsset });
      await assert.rejects(f.runtime.getShellBridge().bindConsole({ bindCode }), err => err === failure);
      assert.equal(writes, 0, 'read failures must not replace an existing identity');
      assert.equal(f.requests.length, 0, 'read failures must stop binding before network I/O');
      unavailable = false;
      await f.runtime.getShellBridge().bindConsole({ bindCode });
      assert.ok(f.requests.some(r => r.url.endsWith('/bind')), 'storage recovery permits a fresh identity lookup');
    }
  });
}

test('captured Harmony identity satisfies real vpn-service bootstrap and signed-ticket authentication', async t => {
  const f = await runtimeFixture();
  await f.runtime.getShellBridge().bindConsole({ bindCode: bindCode.replace('peer=home', 'peer=peer_home') + '&fp=fixture-fingerprint' });
  const captured = f.requests.find(r => r.url.endsWith('/bind'));
  const id = JSON.parse(captured.init.body).deviceInstallId;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const svc = createVpnServiceServer({});
  svc.hosts.set('peer_home', { peerId: 'peer_home', hostPubKeyFp: 'fixture-fingerprint', signPublicKey: publicKey.export({ format: 'pem', type: 'spki' }), revokedDevices: new Set(), revokedTokenHashes: new Set() });
  await new Promise(resolve => svc.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => svc.server.close(resolve)));
  const origin = `http://127.0.0.1:${svc.server.address().port}`;
  const bootstrap = await fetch(origin + '/v1/relay/peer_home/api/mobile/bind', captured.init);
  assert.equal((await bootstrap.json()).code, 'HOST_OFFLINE', 'bootstrap passes authentication and reaches host availability check');
  const headers = { ...captured.init.headers };
  delete headers['x-device-install-id'];
  const missing = await fetch(origin + '/v1/relay/peer_home/api/mobile/bind', { ...captured.init, headers });
  assert.equal((await missing.json()).code, 'INVALID_INSTALL_ID');
  const claims = Buffer.from(JSON.stringify({ v: 1, peerId: 'peer_home', deviceInstallId: id, exp: Date.now() + 60000 })).toString('base64url');
  const signature = sign(null, Buffer.from(`nomoto-vpn-ticket-v1.${claims}`), privateKey).toString('base64url');
  const ticketHeaders = { 'x-device-install-id': id, 'x-vpn-ticket': `v1.${claims}.${signature}` };
  const ticketed = await fetch(origin + '/v1/relay/peer_home/api/mobile/session', { headers: ticketHeaders });
  assert.equal((await ticketed.json()).code, 'HOST_OFFLINE');
  const mismatch = await fetch(origin + '/v1/relay/peer_home/api/mobile/session', { headers: { ...ticketHeaders, 'x-device-install-id': 'different-installation' } });
  assert.equal((await mismatch.json()).code, 'INSTALL_ID_MISMATCH');
});

async function fireNative(runtime, consoleId, method, payload, responseBytes) {
  const ctrl = runtime.getTabPool().getTabState(consoleId).controller;
  const handler = ctrl.handlers.get('nomoto');
  let initialized = false;
  let pos = 0;
  const stream = payload === null ? null : {
    async initialize() { initialized = true; },
    isEof: () => pos >= payload.length,
    async read(size) {
      assert.equal(initialized, true);
      assert.ok(size > 0);
      const chunk = payload.subarray(pos, pos + 3);
      pos += chunk.length;
      return chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength);
    },
  };
  const chunks = [];
  await new Promise((resolve, reject) => {
    const intercepted = handler.start({
      getRequestUrl: () => method === 'POST' ? 'nomoto://console/api/scheduling-sessions' : method === 'PUT' ? 'nomoto://console/api/session-limit' : 'nomoto://console/api/scheduling-sessions/s1/download',
      getRequestMethod: () => method,
      isMainFrame: () => false,
      getHeader: () => [{ headerKey: 'Content-Type', headerValue: 'application/json' }],
      getHttpBodyStream: () => stream,
    }, {
      didReceiveResponse() {},
      didReceiveResponseBody(bytes) { chunks.push(Buffer.from(bytes)); },
      didFinish: resolve,
      didFail: reject,
    });
    assert.equal(intercepted, true, 'must exercise the native synchronous onRequestStart callback');
  });
  if (payload) assert.equal(pos, payload.length, 'native stream must be consumed before forwarding');
  const actual = Buffer.concat(chunks);
  assert.equal(createHash('sha256').update(actual).digest('hex'), createHash('sha256').update(responseBytes).digest('hex'));
  return actual;
}

test('native ArkWeb POST/PUT bodies are read fully and PNG/ZIP response bytes survive the entire bridge', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0xff, 0xc0, 0x80, 0]);
  const zip = Buffer.from([0x50, 0x4b, 3, 4, 0, 0xff, 0xfe, 0xc3, 0, 0x80]);
  for (const [method, responseBytes] of [['POST', png], ['PUT', zip], ['GET', png], ['GET', zip]]) {
    const payload = method === 'GET' ? null : Buffer.from('{"message":"你好"}');
    const fixture = await runtimeFixture({ fetchImpl: async (url, init) => {
      if (url.endsWith('/bind')) return new Response(JSON.stringify({ deviceToken: 'a'.repeat(64) }));
      if (url.endsWith('/sessions') || url.endsWith('/session-limit') || url.endsWith('/download')) {
        assert.equal(init.method, method);
        if (payload) assert.deepEqual(Buffer.from(init.body ?? []), payload, 'forwarded bytes must match request body');
        else assert.equal(init.body, null);
        return new Response(responseBytes, { headers: { 'content-type': 'application/octet-stream' } });
      }
      return new Response('{}');
    } });
    const bound = await fixture.runtime.getShellBridge().bindConsole({ bindCode });
    await fireNative(fixture.runtime, bound.consoleId, method, payload, responseBytes);
  }
});

test('NetworkKit adapter preserves ArrayBuffer responses and requests binary result type', async () => {
  const { createHarmonyTunnelClient } = await import(arkUrl('HarmonyTunnelClient'));
  const bytes = new Uint8Array([0x89, 0x50, 0x4b, 0xff, 0, 0x80]);
  const client = createHarmonyTunnelClient({ getDeviceInstallId: async () => 'hm_network_fixture', httpApi: { createHttp: () => ({
    async request(_url, opts) {
      assert.equal(opts.expectDataType, 2, 'NetworkKit HttpDataType.ARRAY_BUFFER');
      return { responseCode: 200, result: bytes.buffer };
    }, destroy() {},
  }) } });
  client.registerPeer({ consoleId: 'c1', origin: 'https://console.example', deviceToken: 'a'.repeat(64) });
  const res = await client.fetchForConsole('c1', '/api/mobile/api/state');
  assert.deepEqual(new Uint8Array(await res.arrayBuffer()), bytes);
});

test('marketplace settings PUT maps through Harmony scheme and native NetworkKit unchanged', async t => {
  const { harmonyDevicePath } = await import(arkUrl('NomotoSchemeHandler'));
  const route = harmonyDevicePath('PUT', '/api/session-plugins/billion-context/settings');
  assert.equal(route, '/api/mobile/session-plugins/billion-context/settings');
  const { createHarmonyTunnelClient } = await import(arkUrl('HarmonyTunnelClient'));
  let sent;
  const nativeKit = globalThis.__harmonyReworkKits.http;
  const oldCreateHttp = nativeKit.createHttp;
  const oldMethods = nativeKit.RequestMethod;
  const oldDataType = nativeKit.HttpDataType;
  t.after(() => Object.assign(nativeKit, { createHttp: oldCreateHttp, RequestMethod: oldMethods, HttpDataType: oldDataType }));
  Object.assign(nativeKit, { RequestMethod: { PUT: 'PUT', GET: 'GET' }, HttpDataType: { ARRAY_BUFFER: 2 }, createHttp: () => ({
    async request(url, opts) { sent = { url, ...opts }; return { responseCode: 200, result: '{}' }; },
    destroy() {},
  }) });
  const client = createHarmonyTunnelClient({ getDeviceInstallId: async () => 'hm_marketplace_fixture' });
  client.registerPeer({ consoleId: 'marketplace', origin: 'https://console.example', deviceToken: 'a'.repeat(64) });
  const response = await client.fetchForConsole('marketplace', route, {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{"enabled":false}',
  });
  assert.equal(response.status, 200);
  assert.equal(sent.method, 'PUT');
  assert.equal(sent.extraData, '{"enabled":false}');
});

test('custom-domain HTTPS forwarding uses remote connect timeout instead of 1.5s LAN probe timeout', async () => {
  const { createHarmonyTunnelClient } = await import(arkUrl('HarmonyTunnelClient'));
  const seenTimeouts = [];
  const client = createHarmonyTunnelClient({ getDeviceInstallId: async () => 'hm_remote_timeout_fixture', httpApi: { createHttp: () => ({
    async request(_url, opts) {
      seenTimeouts.push(opts.connectTimeout);
      return { responseCode: 200, result: '{}' };
    }, destroy() {},
  }) } });
  client.registerPeer({ consoleId: 'origin_company', origin: 'https://auto2.example', deviceToken: 'a'.repeat(64) });
  const res = await client.fetchForConsole('origin_company', '/api/mobile/push-token', { method: 'POST', body: '{}' });
  assert.equal(res.status, 200);
  assert.ok(seenTimeouts.length > 0 && seenTimeouts[0] >= 10000, `remote connectTimeout must be >=10000ms, got ${seenTimeouts[0]}`);
});

test('Wi-Fi pairing registers the local console ID for server push and structured Wants reach the selected tab', async () => {
  const f = await runtimeFixture({ pairExchangeImpl: async () => ({ consoleId: 'con_wifi', lanOrigin: 'http://wifi.example', deviceToken: 'c'.repeat(64) }) });
  await f.runtime.getShellBridge().pairWifiSixDigit({ pairCode: '123456' });
  const registration = f.requests.find(r => r.url.endsWith('/api/mobile/push-token'));
  assert.ok(registration, 'Wi-Fi pairing must register the PushKit token');
  const payload = JSON.parse(registration.init.body);
  assert.equal(payload.consoleId, 'con_wifi');
  const devices = createDeviceStore();
  const bound = devices.bindDevice({ token: devices.createBinding().token, name: 'Fixture Pura', platform: 'harmony' });
  devices.setPushToken(bound.deviceToken, payload, { origin: 'https://wifi.example' });
  const sent = [];
  const dispatcher = createPushDispatcher({
    huaweiHarmony: { projectId: 'fixture-project', appId: 'fixture-app', clientId: 'fixture-client', clientSecret: 'fixture-secret', tokenUrl: 'https://oauth.example/token', apiBase: 'https://push.example' },
    listTargets: () => devices.listPushTargets(),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/token')) return { status: 200, json: async () => ({ access_token: 'fixture-access', expires_in: 3600 }) };
      sent.push(JSON.parse(init.body));
      return { status: 200, json: async () => ({ code: '80000000' }) };
    },
  });
  const route = { page: 'sessions', sessionId: 'session-one', permissionId: 'permission-one' };
  await dispatcher.dispatch({ key: 'fixture-reply', kind: 'session-reply', title: 'Fixture reply', shortBody: 'Ready', longBody: 'Ready', tag: 'fixture-reply', click: route });
  const click = sent[0].payload.notification.clickAction;
  assert.equal(click.data.consoleId, 'con_wifi');
  const want = f.mod.parseOpenWant({ action: click.action, parameters: click.data });
  assert.deepEqual(want.route, route);
  f.runtime.handleWantRoute(want);
  const ctrl = f.runtime.getTabPool().getTabState('con_wifi').controller;
  const events = [];
  const win = { dispatchEvent: e => events.push(e), CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } } };
  for (const script of ctrl.scripts) vm.runInNewContext(script, { window: win, CustomEvent: win.CustomEvent });
  assert.deepEqual(JSON.parse(JSON.stringify(events.at(-1))), { type: 'nomoto:notification-click', detail: { route } });
  let locatedRoute;
  win.location = { hash: '' };
  win.__nomotoRouteNotification = input => { locatedRoute = input.route; return { view: 'sessions' }; };
  assert.equal(routeFromNotificationClick(win, events.at(-1).detail), true);
  assert.deepEqual(JSON.parse(JSON.stringify(locatedRoute)), { ...route, view: 'sessions' });
  assert.equal(win.location.hash, '#sessions');
  const flat = f.mod.parseOpenWant({ action: 'autoloop.intent.OPEN', parameters: { consoleId: 'con_wifi', cardId: '42', runId: 'run1', nodeId: 'node1' } });
  assert.equal(flat.route.cardId, '42');
  assert.equal(flat.route.runId, 'run1');
  assert.equal(flat.route.page, 'todos');
  assert.equal(routeFromNotificationClick(win, { route: flat.route }), true);
  const flatSession = f.mod.parseOpenWant({ action: 'autoloop.intent.OPEN', parameters: { consoleId: 'con_wifi', sessionId: 'session-one', permissionId: 'permission-one' } });
  assert.equal(flatSession.route.page, 'sessions');
});

test('ArkTS destructuring guard handles long comma/space lists without backtracking and still rejects parameters', async () => {
  const script = `import { verifyArkTsStrictSubset as verify } from './scripts/build-harmony.mjs'; verify('function allowed(' + ' , '.repeat(32) + ') {}');`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], { cwd: root, encoding: 'utf8', timeout: 1500 });
  assert.equal(result.error, undefined, 'comma/space input must not time out');
  assert.equal(result.status, 0, result.stderr);
  const { verifyArkTsStrictSubset: verify } = await import('../scripts/build-harmony.mjs');
  for (const code of ['function f({ x }: Foo) {}', 'function f(a: Foo, [x]: Foo) {}', 'const f = ({ x }: Foo) => x;', 'const f = (a: Foo, [x]: Foo) => x;']) {
    assert.throws(() => verify(code), /arkts-no-destruct-decls/);
  }
  assert.doesNotThrow(() => verify('function f(a: Foo, b: Foo): Foo { return a[0]; }'));
  assert.doesNotThrow(() => verify('const f = (a: string[], b: Foo): Foo => b;'));
});

test('failed native request-body reads terminate interception without forwarding a partial write', async () => {
  const f = await runtimeFixture();
  const bound = await f.runtime.getShellBridge().bindConsole({ bindCode });
  const sh = f.runtime.getTabPool().getTabState(bound.consoleId).controller.handlers.get('nomoto');
  f.requests.length = 0;
  let failed = null;
  sh.start({
    getRequestUrl: () => 'nomoto://console/api/scheduling-sessions',
    getRequestMethod: () => 'POST', isMainFrame: () => false, getHeader: () => [],
    getHttpBodyStream: () => ({ initialize: async () => {}, isEof: () => false, read: async () => { throw new Error('body stream failed'); } }),
  }, {
    didReceiveResponse() { assert.fail('failed upload must not produce an API response'); },
    didReceiveResponseBody() {}, didFinish() { assert.fail('failed upload must not finish successfully'); },
    didFail(code) { failed = code; },
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(failed, -2);
  assert.equal(f.requests.length, 0);
});

test('鸿蒙转发路径校验：子目录产物的 %2F / %25 查询参数放行，路径部分编码穿越仍拒绝', async () => {
  globalThis.__harmonyReworkKits = globalThis.__harmonyReworkKits || {};
  const mod = await import(arkUrl('HarmonyTunnelClient'));
  assert.equal(typeof mod.validateHarmonyForwardPath, 'function');
  const sub = '/api/mobile/sessions/s1/download?path=' + encodeURIComponent('docs/报告 100%.md');
  assert.equal(mod.validateHarmonyForwardPath(sub), sub, '子目录与百分号文件名的查询参数不得被误判为路径穿越');
    for (const bad of [
    '/api/mobile/sessions/s1/%2e%2e/download?path=a.md',
    '/api/mobile/sessions/s1%2Fdownload?path=a.md',
    '/api/mobile/sessions/s1/download\\x?path=a.md',
    '/api/mobile/sessions/s1/download?path=a.md\r\nX-Injected:1',
  ]) {
    assert.equal(mod.validateHarmonyForwardPath(bad), null, `非法路径或换行必须拒绝: ${bad}`);
  }
});
