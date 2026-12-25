import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createVpnServiceServer } from '../vpn-service/src/server.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { ensureVpnHostKey, issueDeviceChannelTicket } from '../src/app-vpn.mjs';
import { createVpnClientBridge } from '../desktop/src/vpn-client.mjs';
import { fakeHub, json } from './helpers.mjs';

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function listenHttp(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  try { server.closeAllConnections?.(); } catch { /* ignore */ }
  await new Promise(resolve => {
    try {
      if (!server.listening) { resolve(); return; }
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function rejectUpgradeWith(statusLine) {
  return (req, socket) => {
    socket.write(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
    socket.destroy();
  };
}

test('Mac 跨网远程连接：24 小时中转票据过期后自动回退主机指纹恢复连接，不误删本地绑定；真实撤权仍生效', async t => {
  const dirs = [makeTempDir('mac-exp-svc-'), makeTempDir('mac-exp-push-'), makeTempDir('mac-exp-root-'), makeTempDir('mac-exp-client-')];
  const [vpnDataDir, pushDataDir, consoleRoot, clientDir] = dirs;
  let hub;
  let vpnService;
  let consoleServer;
  let bridge;
  t.after(async () => {
    try { bridge?.close(); } catch { /* ignore */ }
    await closeServer(consoleServer);
    await closeServer(vpnService?.server);
    await closeServer(hub?.server);
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  });

  hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, cards: [], runs: [], lines: [] }));
  writeFileSync(path.join(consoleRoot, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttp(vpnService.server);

  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-mac-exp',
    sourceKey: 'source-mac-exp',
    root: consoleRoot,
    rulesFile: path.join(consoleRoot, 'rules.json'),
    consoleName: '家',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const consoleOrigin = await new Promise((resolve, reject) => {
    consoleServer.once('error', reject);
    consoleServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${consoleServer.address().port}`));
  });
  const adminHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleOrigin };
  const en = await fetch(`${consoleOrigin}/api/devices/vpn`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: true, relayOrigin }),
  }).then(r => r.json());
  assert.ok(en.vpn?.peerId);
  const remoteGen = await fetch(`${consoleOrigin}/api/devices/bindings`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'remote' }),
  }).then(r => r.json());

  let revokedCallbackCount = 0;
  bridge = createVpnClientBridge({ dir: clientDir, onRevoked: () => { revokedCallbackCount += 1; } });
  const bound = await bridge.bindWithOfficialCode({ bindCode: remoteGen.qrPayload, name: '我的 MacBook Pro', platform: 'macOS' });
  assert.ok(bound.vpnTicket);

  // 用家里主机真实签名私钥签发一张已过期（exp 在过去）的 24 小时票据
  const hostKey = ensureVpnHostKey({ root: consoleRoot });
  const expiredTicket = issueDeviceChannelTicket(hostKey, {
    deviceToken: bound.deviceToken,
    deviceId: bound.device.id,
    deviceInstallId: bridge.deviceInstallId,
    ttlMs: -60_000,
  });
  const meta = {
    consoleId: bound.consoleId,
    peerId: bound.peerId,
    hostPubKeyFp: bound.hostPubKeyFp,
    lanOrigin: null,
    vpnRoute: relayOrigin,
    vpnTicket: expiredTicket,
    deviceToken: bound.deviceToken,
  };
  bridge.setDirectBlockedForTest(bound.consoleId, true);

  const res = await bridge.fetchForConsole(meta, '/api/mobile/session', {
    headers: { 'x-device-token': bound.deviceToken, 'x-console-request': '1' },
  });
  assert.equal(res.status, 200, '票据过期应自动换用主机指纹+设备令牌恢复，不得把 401 当作设备撤权');
  assert.equal((await res.json()).device?.id, bound.device.id);
  assert.equal(revokedCallbackCount, 0, '票据过期不得触发解绑回调');

  // 隧道断开后重建也不应因保险库里的旧票据而误判解绑
  bridge.disconnectConsolePeer(bound.consoleId, 'TEST_RECONNECT');
  const res2 = await bridge.fetchForConsole(meta, '/api/mobile/session', {
    headers: { 'x-device-token': bound.deviceToken, 'x-console-request': '1' },
  });
  assert.equal(res2.status, 200);
  assert.equal(revokedCallbackCount, 0);

  // 对照：设备授权真被家里撤销时，即使票据已过期仍须识别并撤权
  const revokeRes = await fetch(`${consoleOrigin}/api/devices/${encodeURIComponent(bound.device.id)}/revoke`, {
    method: 'POST', headers: adminHeaders, body: '{}',
  });
  assert.equal(revokeRes.status, 200);
  bridge.disconnectConsolePeer(bound.consoleId, 'TEST_AFTER_REVOKE');
  const afterRevoke = await bridge.fetchForConsole(meta, '/api/mobile/session', {
    headers: { 'x-device-token': bound.deviceToken, 'x-console-request': '1' },
  });
  assert.ok([401, 403].includes(afterRevoke.status), `真实撤权后必须返回 401/403（实际 ${afterRevoke.status}）`);
  assert.ok(revokedCallbackCount > 0, '真实撤权仍应通知上层解绑');
});

test('Mac 中转票据与回退鉴权持续 401 时按连接失败返回（502 RELAY_AUTH_FAILED），绝不返回触发自动解绑的 401', async t => {
  const server = http.createServer((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'INVALID_TICKET', error: '票据无效或已过期' }));
  });
  server.on('upgrade', rejectUpgradeWith('401 Unauthorized'));
  const origin = await listenHttp(server);
  const clientDir = makeTempDir('mac-persist-401-');
  let revokedCallbackCount = 0;
  const bridge = createVpnClientBridge({ dir: clientDir, onRevoked: () => { revokedCallbackCount += 1; } });
  t.after(async () => {
    bridge.close();
    server.closeAllConnections?.();
    await closeServer(server);
    rmSync(clientDir, { recursive: true, force: true });
  });

  const meta = {
    consoleId: 'con_persistent401',
    peerId: 'peer_persistent401',
    hostPubKeyFp: 'fp-persist',
    lanOrigin: null,
    vpnRoute: origin,
    vpnTicket: 'expired-ticket',
    deviceToken: 'a'.repeat(64),
  };
  const res = await bridge.fetchForConsole(meta, '/api/mobile/session', {
    headers: { 'x-device-token': meta.deviceToken },
  });
  assert.equal(res.status, 502, '上层会把 401 判为授权失效并解绑，持续票据失败必须返回非 401');
  assert.equal((await res.json()).code, 'RELAY_AUTH_FAILED');
  assert.equal(revokedCallbackCount, 0);
});

test('Mac HTTP 中转兜底遇票据 401 时改用主机指纹重试一次，重试成功即恢复', async t => {
  let alwaysReject = false;
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    if (req.url.includes('/rendezvous')) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    const ticket = req.headers['x-vpn-ticket'] || '';
    const peerFp = req.headers['x-vpn-peer-fp'] || '';
    seenAuth.push({ ticket, peerFp });
    if (alwaysReject || ticket) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'INVALID_TICKET', error: '票据无效或已过期' }));
      return;
    }
    if (peerFp !== 'fp-http-good') {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'INVALID_TICKET' }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  server.on('upgrade', rejectUpgradeWith('503 Service Unavailable'));
  const origin = await listenHttp(server);
  const clientDir = makeTempDir('mac-http-fallback-');
  let revokedCallbackCount = 0;
  const bridge = createVpnClientBridge({ dir: clientDir, onRevoked: () => { revokedCallbackCount += 1; } });
  t.after(async () => {
    bridge.close();
    server.closeAllConnections?.();
    await closeServer(server);
    rmSync(clientDir, { recursive: true, force: true });
  });

  const meta = {
    consoleId: 'con_http_fb',
    peerId: 'peer_http_fb',
    hostPubKeyFp: 'fp-http-good',
    lanOrigin: null,
    vpnRoute: origin,
    vpnTicket: 'expired-ticket',
    deviceToken: 'b'.repeat(64),
  };
  const okRes = await bridge.fetchForConsole(meta, '/api/mobile/session', { headers: { 'x-device-token': meta.deviceToken } });
  assert.equal(okRes.status, 200);
  assert.ok(seenAuth.some(x => x.ticket === 'expired-ticket'), '首次会携带原票据尝试');
  assert.ok(seenAuth.some(x => x.ticket === '' && x.peerFp === 'fp-http-good'), '票据被拒后应改用主机指纹重试');
  assert.equal(revokedCallbackCount, 0);

  alwaysReject = true;
  bridge.disconnectConsolePeer(meta.consoleId);
  const failRes = await bridge.fetchForConsole(meta, '/api/mobile/session', { headers: { 'x-device-token': meta.deviceToken } });
  assert.equal(failRes.status, 502);
  assert.equal((await failRes.json()).code, 'RELAY_AUTH_FAILED');
  assert.equal(revokedCallbackCount, 0);
});

test('回归 P1：票据过期首个握手在途期间并发请求，全部及后续请求均恢复 200 且不残留 rejected tunnelPromise', async t => {
  const dirs = [makeTempDir('mac-conc-svc-'), makeTempDir('mac-conc-push-'), makeTempDir('mac-conc-root-'), makeTempDir('mac-conc-client-')];
  const [vpnDataDir, pushDataDir, consoleRoot, clientDir] = dirs;
  let hub;
  let vpnService;
  let consoleServer;
  let bridge;
  t.after(async () => {
    try { bridge?.close(); } catch { /* ignore */ }
    await closeServer(consoleServer);
    await closeServer(vpnService?.server);
    await closeServer(hub?.server);
    for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
  });

  hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, cards: [], runs: [], lines: [] }));
  writeFileSync(path.join(consoleRoot, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttp(vpnService.server);
  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-mac-conc',
    sourceKey: 'source-mac-conc',
    root: consoleRoot,
    rulesFile: path.join(consoleRoot, 'rules.json'),
    consoleName: '家',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const consoleOrigin = await new Promise((resolve, reject) => {
    consoleServer.once('error', reject);
    consoleServer.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${consoleServer.address().port}`));
  });
  const adminHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleOrigin };
  await fetch(`${consoleOrigin}/api/devices/vpn`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ enabled: true, relayOrigin }),
  });
  const remoteGen = await fetch(`${consoleOrigin}/api/devices/bindings`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ mode: 'remote' }),
  }).then(r => r.json());

  let revokedCallbackCount = 0;
  bridge = createVpnClientBridge({ dir: clientDir, onRevoked: () => { revokedCallbackCount += 1; } });
  const bound = await bridge.bindWithOfficialCode({ bindCode: remoteGen.qrPayload, name: '我的 MacBook Pro', platform: 'macOS' });
  const hostKey = ensureVpnHostKey({ root: consoleRoot });
  const expiredTicket = issueDeviceChannelTicket(hostKey, {
    deviceToken: bound.deviceToken,
    deviceId: bound.device.id,
    deviceInstallId: bridge.deviceInstallId,
    ttlMs: -60_000,
  });
  const meta = {
    consoleId: bound.consoleId,
    peerId: bound.peerId,
    hostPubKeyFp: bound.hostPubKeyFp,
    lanOrigin: null,
    vpnRoute: relayOrigin,
    vpnTicket: expiredTicket,
    deviceToken: bound.deviceToken,
  };
  bridge.setDirectBlockedForTest(bound.consoleId, true);
  const callOpts = { headers: { 'x-device-token': bound.deviceToken, 'x-console-request': '1' } };

  const firstBatch = await Promise.all(Array.from({ length: 12 }, () => bridge.fetchForConsole(meta, '/api/mobile/session', callOpts)));
  assert.ok(firstBatch.every(r => r.status === 200), `并发批次必须全部 200（实际 ${firstBatch.map(r => r.status).join(',')}）`);
  assert.equal(revokedCallbackCount, 0);

  bridge.disconnectConsolePeer(bound.consoleId, 'TEST_RECONNECT_AGAIN');
  const nextBatch = await Promise.all(Array.from({ length: 6 }, () => bridge.fetchForConsole(meta, '/api/mobile/session', callOpts)));
  assert.ok(nextBatch.every(r => r.status === 200), `后续并发批次必须全部 200（实际 ${nextBatch.map(r => r.status).join(',')}）`);
  const seq1 = await bridge.fetchForConsole(meta, '/api/mobile/session', callOpts);
  const seq2 = await bridge.fetchForConsole(meta, '/api/mobile/api/state', callOpts);
  assert.equal(seq1.status, 200);
  assert.equal(seq2.status, 200);
  assert.equal(revokedCallbackCount, 0);
});

test('回归 P2：HTTP /v1/relay 兜底收到 403 DEVICE_REVOKED 仍触发 markPeerRevoked 与 onRevoked', async t => {
  const server = http.createServer((req, res) => {
    if (req.url.includes('/rendezvous')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ directEndpoints: [] }));
      return;
    }
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 'DEVICE_REVOKED', error: '该设备已被控制台解除授权' }));
  });
  server.on('upgrade', rejectUpgradeWith('503 Service Unavailable'));
  const origin = await listenHttp(server);
  const clientDir = makeTempDir('mac-http-403-');
  let revokedCallbackCount = 0;
  const bridge = createVpnClientBridge({ dir: clientDir, onRevoked: () => { revokedCallbackCount += 1; } });
  t.after(async () => {
    bridge.close();
    server.closeAllConnections?.();
    await closeServer(server);
    rmSync(clientDir, { recursive: true, force: true });
  });

  const meta = {
    consoleId: 'con_http_403',
    peerId: 'peer_http_403',
    hostPubKeyFp: 'fp-403',
    lanOrigin: null,
    vpnRoute: origin,
    vpnTicket: 'ticket-valid-or-not',
    deviceToken: 'c'.repeat(64),
  };
  const res = await bridge.fetchForConsole(meta, '/api/mobile/session', { headers: { 'x-device-token': meta.deviceToken } });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).code, 'DEVICE_REVOKED');
  assert.equal(revokedCallbackCount, 1, 'HTTP 中转兜底收到 403 DEVICE_REVOKED 必须触发撤权回调');
});
