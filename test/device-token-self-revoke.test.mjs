import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createBindingStore, DesktopBindingError } from '../desktop/src/binding-store.mjs';
import { listen, close } from './helpers.mjs';

const BASE_CONFIG = { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1' };
const PUSH_A = 'huawei-push-token-device-a-123456';
const PUSH_B = 'huawei-push-token-device-b-654321';

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => {
      const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    },
  };
}

function rawRequest(baseUrl, { method = 'POST', pathname = '/api/mobile/revoke', headers = {}, body = '{}' } = {}) {
  const { port } = new URL(baseUrl);
  const payload = ['GET', 'HEAD', 'DELETE'].includes(method) ? undefined : body;
  const cleanHeaders = Object.fromEntries(
    Object.entries({
      connection: 'close',
      ...(payload !== undefined ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
      ...headers,
    }).filter(([, value]) => value !== undefined),
  );
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: pathname, headers: cleanHeaders }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch { json = null; }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('error', reject);
    req.end(payload);
  });
}

async function setupServer(t, extraConfig = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'device-self-revoke-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {}, rules: [] }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bindDevice = (name, platform) => {
    const qr = store.createBinding();
    return store.bindDevice({ token: qr.token, name, platform });
  };
  const server = createConsoleServer({ ...BASE_CONFIG, root, rulesFile, deviceAuth: store, ...extraConfig }, false);
  const url = await listen(server);
  t.after(() => close(server));
  return { root, store, bindDevice, server, url };
}

test('绑定和已授权会话返回同一个主机配置名称，与设备名无关', async t => {
  const { store, url } = await setupServer(t, { consoleName: '公司' });
  for (const [name, platform] of [['工作 Mac', 'macOS'], ['手机', 'Android']]) {
    const binding = store.createBinding();
    const response = await fetch(`${url}/api/mobile/bind`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: binding.token, name, platform }),
    });
    assert.equal(response.status, 201);
    const device = await response.json();
    assert.equal(device.consoleName, '公司');
    assert.equal(device.device.name, name);
    const session = await fetch(`${url}/api/mobile/session`, { headers: { 'x-device-token': device.deviceToken } });
    assert.equal(session.status, 200);
    assert.equal((await session.json()).consoleName, '公司');
  }
});

test('POST /api/mobile/revoke 仅撤销本设备令牌并清推送登记；撤销后原令牌访问受保护路由均返回 401，他设备令牌不受影响', async t => {
  const { store, bindDevice, url } = await setupServer(t);
  const devA = bindDevice('我的 MacBook Pro', 'macOS');
  const devB = bindDevice('主力手机', 'HarmonyOS');

  const registerPush = (token, pushToken) => fetch(`${url}/api/mobile/push-token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-device-token': token },
    body: JSON.stringify({ token: pushToken, platform: 'hms' }),
  });
  assert.equal((await registerPush(devA.deviceToken, PUSH_A)).status, 200);
  assert.equal((await registerPush(devB.deviceToken, PUSH_B)).status, 200);
  assert.equal(store.listPushTargets().length, 2);

  const revokeRes = await fetch(`${url}/api/mobile/revoke`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-token': devA.deviceToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(revokeRes.status, 200);
  const revokePayload = await revokeRes.json();
  assert.equal(revokePayload.device.id, devA.device.id);
  assert.equal(revokePayload.device.status, 'revoked');
  assert.ok(revokePayload.device.revokedAt);
  assert.equal(JSON.stringify(revokePayload).includes(devA.deviceToken), false);
  assert.equal(JSON.stringify(store.listAudit()).includes(devA.deviceToken), false);

  const revokeAudit = store.listAudit().find(item => item.action === 'revoke' && item.deviceId === devA.device.id);
  assert.ok(revokeAudit);
  assert.equal(revokeAudit.source, 'device');
  assert.equal(revokeAudit.byDevice, devA.device.id);

  // 原令牌访问全部受保护路由立即返回 401
  for (const protectedPath of ['/api/mobile/session', '/api/mobile/api/projects', '/api/mobile/notify-prefs']) {
    const res = await fetch(`${url}${protectedPath}`, {
      headers: { 'x-device-token': devA.deviceToken },
    });
    assert.equal(res.status, 401, `已自撤销令牌访问 ${protectedPath} 必须返回 401`);
  }
  assert.equal((await registerPush(devA.deviceToken, PUSH_A)).status, 401);
  const repeatRevoke = await fetch(`${url}/api/mobile/revoke`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-token': devA.deviceToken,
    },
    body: JSON.stringify({}),
  });
  assert.equal(repeatRevoke.status, 401);

  // 其他设备令牌与推送目标完全不受影响
  for (const protectedPath of ['/api/mobile/session', '/api/mobile/api/projects', '/api/mobile/notify-prefs']) {
    const res = await fetch(`${url}${protectedPath}`, {
      headers: { 'x-device-token': devB.deviceToken },
    });
    assert.equal(res.status, 200, `他设备令牌访问 ${protectedPath} 必须保持 200`);
  }
  assert.deepEqual(store.listPushTargets().map(item => item.id), [devB.device.id]);
});

test('POST /api/mobile/revoke 严格校验 Host/Origin、自定义头、JSON、路由允许列表与禁止跨设备撤销', async t => {
  const { store, bindDevice, url } = await setupServer(t, { publicHost: 'console.example.com' });
  const devA = bindDevice('Mac-A', 'macOS');
  const devB = bindDevice('Mac-B', 'macOS');
  const host = new URL(url).host;

  const validHeaders = {
    host,
    'content-type': 'application/json',
    'x-console-request': '1',
    'x-device-token': devA.deviceToken,
  };

  // 1) 未授权或伪造令牌 -> 401
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'x-device-token': undefined } })).status, 401);
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'x-device-token': 'bad-token' } })).status, 401);

  // 2) Host 白名单校验 -> 非法 Host 403
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, host: 'other.example.com' } })).status, 403);

  // 3) Origin / Sec-Fetch-Site / HTTPS 传输校验 -> 403
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, origin: 'https://evil.example.com' } })).status, 403);
  assert.equal((await rawRequest(url, {
    headers: { ...validHeaders, 'x-forwarded-proto': 'https', origin: 'https://evil.example.com' },
  })).status, 403);
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'x-forwarded-proto': 'http' } })).status, 403);

  // 4) 自定义头 x-console-request 与 JSON Content-Type / 合法 JSON 对象校验
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'x-console-request': undefined } })).status, 403);
  assert.equal((await rawRequest(url, { headers: { ...validHeaders, 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await rawRequest(url, { headers: validHeaders, body: '{broken' })).status, 400);
  assert.equal((await rawRequest(url, { headers: validHeaders, body: '[]' })).status, 400);

  // 5) 路由与方法允许列表：非 POST 或非精确路径一律 404
  assert.equal((await rawRequest(url, { method: 'GET', headers: validHeaders })).status, 404);
  assert.equal((await rawRequest(url, { method: 'DELETE', headers: validHeaders })).status, 404);
  assert.equal((await rawRequest(url, { method: 'PUT', headers: validHeaders })).status, 404);
  assert.equal((await rawRequest(url, { method: 'GET', pathname: '/api/mobile/api/revoke', headers: validHeaders })).status, 404);
  assert.equal((await rawRequest(url, { method: 'POST', pathname: `/api/mobile/revoke/${devB.device.id}`, headers: validHeaders })).status, 404);

  // 6) 禁止借自撤销接口指定其他设备 ID 或令牌 -> 403，且双方令牌均不被误撤销
  assert.equal((await rawRequest(url, {
    headers: validHeaders,
    body: JSON.stringify({ deviceId: devB.device.id }),
  })).status, 403);
  assert.equal((await rawRequest(url, {
    headers: validHeaders,
    body: JSON.stringify({ id: devB.device.id }),
  })).status, 403);
  assert.equal((await rawRequest(url, {
    headers: validHeaders,
    body: JSON.stringify({ token: devB.deviceToken }),
  })).status, 403);

  assert.equal(store.isAuthorizedToken(devA.deviceToken), true, '被拒请求不得误撤销调用方自身令牌');
  assert.equal(store.isAuthorizedToken(devB.deviceToken), true, '越权尝试绝不得影响他设备令牌');

  // 7) 合法 publicHost + 同源 HTTPS Origin 正常自撤销 A，B 仍有效
  const okPublic = await rawRequest(url, {
    headers: {
      host: 'console.example.com',
      origin: 'https://console.example.com',
      'x-forwarded-proto': 'https',
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-token': devA.deviceToken,
    },
    body: '{}',
  });
  assert.equal(okPublic.status, 200);
  assert.equal(store.isAuthorizedToken(devA.deviceToken), false);
  assert.equal(store.isAuthorizedToken(devB.deviceToken), true);
});

test('Mac createBindingStore 对接真实服务端：解绑先撤销服务端令牌；撤销失败保留本地绑定并提示重试', async t => {
  const { store, bindDevice, url } = await setupServer(t);
  const bindingDir = mkdtempSync(path.join(tmpdir(), 'desktop-binding-revoke-'));
  t.after(() => rmSync(bindingDir, { recursive: true, force: true }));

  const safeStorage = createFakeSafeStorage();
  let failMode = null;
  const controlledFetch = async (input, init) => {
    const target = String(input);
    if (failMode === 'network' && target.endsWith('/api/mobile/revoke')) {
      throw new TypeError('fetch failed');
    }
    if (failMode === '503' && target.endsWith('/api/mobile/revoke')) {
      return new Response(JSON.stringify({ error: '控制台维护中' }), {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (failMode === 'html-200' && target.endsWith('/api/mobile/revoke')) {
      return new Response('<!doctype html><title>gateway fallback</title>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }
    return fetch(input, init);
  };

  const bindingStore = createBindingStore({
    dir: bindingDir,
    safeStorage,
    fetchImpl: controlledFetch,
  });
  await bindingStore.load();

  const qr = store.createBinding('admin', { origin: url });
  const { console: macCon } = await bindingStore.bindConsole({
    bindCode: qr.qrPayload,
    deviceName: 'Mac Studio',
    consoleName: '本地主控台',
  });
  const otherPhone = bindDevice('Mate 70', 'HarmonyOS');
  const macToken = bindingStore.getDeviceToken(macCon.id);
  assert.ok(macToken);

  // 撤销失败路径（网络断连 / 503 / 网关误回非撤销 HTML 200）：均必须保留本地绑定并提示重试
  for (const mode of ['network', '503', 'html-200']) {
    failMode = mode;
    await assert.rejects(
      () => bindingStore.unbindConsole(macCon.id),
      err => err instanceof DesktopBindingError
        && /本地绑定已保留/.test(err.message)
        && /重试/.test(err.message)
        && !err.message.includes(macToken),
      `撤销失败（${mode}）必须拒绝宣称已解绑并提示重试`,
    );
    assert.equal(bindingStore.isBound(macCon.id), true);
    assert.equal(bindingStore.getDeviceToken(macCon.id), macToken);
    assert.equal(store.isAuthorizedToken(macToken), true);

    const reloaded = createBindingStore({ dir: bindingDir, safeStorage });
    await reloaded.load();
    assert.equal(reloaded.isBound(macCon.id), true);
    assert.equal(reloaded.getDeviceToken(macCon.id), macToken);
  }

  // 恢复正常后重试解绑：先撤销服务端令牌，再清本地绑定；他设备不受影响
  failMode = null;
  const unbindRes = await bindingStore.unbindConsole(macCon.id);
  assert.equal(unbindRes.removed, true);
  assert.equal(bindingStore.isBound(macCon.id), false);
  assert.equal(bindingStore.getDeviceToken(macCon.id), null);

  const reloadedAfter = createBindingStore({ dir: bindingDir, safeStorage });
  await reloadedAfter.load();
  assert.equal(reloadedAfter.listConsoles().length, 0);

  const oldTokenCheck = await fetch(`${url}/api/mobile/session`, {
    headers: { 'x-device-token': macToken },
  });
  assert.equal(oldTokenCheck.status, 401);

  const otherTokenCheck = await fetch(`${url}/api/mobile/session`, {
    headers: { 'x-device-token': otherPhone.deviceToken },
  });
  assert.equal(otherTokenCheck.status, 200);
});
