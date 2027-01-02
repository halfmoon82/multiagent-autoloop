import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createDeviceStore, parseBindPayload } from '../src/device-auth.mjs';
import {
  OFFICIAL_VPN_RELAY_ORIGIN,
  createAppVpnHost,
  ensureVpnHostKey,
  normalizeVpnRelayOrigin,
  resolveFixedVpnRelayOrigin,
  validateAppVpnForwardPath,
} from '../src/app-vpn.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createVpnServiceServer } from '../vpn-service/src/server.mjs';

function makeTempDir(t, prefix = 'app-vpn-host-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise(resolve => {
    try {
      server.closeAllConnections?.();
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

test('ensureVpnHostKey 以严格 0600 权限持久化 Ed25519/X25519 密钥对，重启复用稳定 peerId', t => {
  const root = makeTempDir(t);
  const first = ensureVpnHostKey({ root });
  const keyFile = path.join(root, 'vpn-host-key.json');
  const mode = statSync(keyFile).mode & 0o777;
  assert.equal(mode, 0o600, '主机私钥文件权限必须严格为 0600');
  assert.match(first.peerId, /^peer_[0-9a-f]{24}$/);
  assert.match(first.hostPubKeyFp, /^[0-9a-f]{32}$/);

  const second = ensureVpnHostKey({ root });
  assert.equal(second.peerId, first.peerId, '重新加载必须保持稳定 peerId 不变');
  assert.equal(second.hostPubKeyFp, first.hostPubKeyFp);
});

test('validateAppVpnForwardPath 严格放行 /api/mobile/* 并拦截一切管理后台路由与路径穿越变种', () => {
  assert.equal(validateAppVpnForwardPath('/api/mobile/session?probe=1'), '/api/mobile/session?probe=1');
  assert.equal(validateAppVpnForwardPath('/api/mobile/api/state'), '/api/mobile/api/state');
  for (const forbidden of [
    '/api/devices',
    '/api/devices/bindings',
    '/api/state',
    '/api/rules',
    '/api/mobile',
    '/api/mobile-admin/x',
    '/api/mobile/../devices',
    '/api/mobile/%2e%2e/devices',
    '/api/mobile/%2e%2e%2fdevices',
    '/api/mobile/a/../../devices',
    '//api/mobile/../devices',
    '/api/mobile/\\..\\devices',
  ]) {
    assert.equal(validateAppVpnForwardPath(forbidden), null, `路径 ${forbidden} 必须被硬拦截`);
  }
});

test('回环转发零提权守卫：拦截 /api/devices 等管理路由返回 403（零流量落本机控制台），仅放行已授权 /api/mobile/* 并强制注入 x-app-vpn-forward: 1 与 x-device-token', async t => {
  const root = makeTempDir(t);
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = store.createBinding('admin');
  const { device, deviceToken } = store.consumeBinding({
    qrPayload: binding.qrPayload,
    name: '测试手机',
    platform: 'Android',
  });

  const receivedAtConsole = [];
  let holdStreamRelease = null;
  let streamEnteredResolve = null;
  const streamEntered = new Promise(resolve => { streamEnteredResolve = resolve; });

  // 模拟仅监听 127.0.0.1 的控制台主服务
  const fakeConsole = http.createServer((req, res) => {
    receivedAtConsole.push({
      method: req.method,
      url: req.url,
      vpnForward: req.headers['x-app-vpn-forward'],
      deviceToken: req.headers['x-device-token'],
    });
    if (req.url === '/api/mobile/sessions/s1/download') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.write('stream-head\n');
      streamEnteredResolve();
      holdStreamRelease = () => res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      url: req.url,
      vpnForward: req.headers['x-app-vpn-forward'],
      hasToken: req.headers['x-device-token'] === deviceToken,
    }));
  });
  const consolePort = await listen(fakeConsole);
  t.after(() => {
    holdStreamRelease?.();
    return closeServer(fakeConsole);
  });

  // 启动独立 vpn-service 与主机出站通道桥 + 局域网移动桥
  const vpnSvc = createVpnServiceServer({});
  const vpnPort = await listen(vpnSvc.server);
  const relayOrigin = `http://127.0.0.1:${vpnPort}`;
  t.after(() => closeServer(vpnSvc.server));

  const appVpn = createAppVpnHost({
    root,
    consolePort,
    deviceAuth: store,
    relayOrigin,
    enableLanBridge: true,
    lanBindHost: '127.0.0.1',
  });
  const started = await appVpn.start();
  t.after(() => appVpn.stop());

  const ticket = appVpn.issueTicket({
    deviceToken,
    deviceInstallId: 'inst_mobile_e2e',
  });

  // 1) 无论经局域网通道桥还是经 vpn-service 中转，访问 /api/devices 与路径穿越一律 403，且本机控制台收到 0 个管理路由请求
  for (const evilPath of ['/api/devices', '/api/state', '/api/mobile/%2e%2e/devices']) {
    const lanDenied = await fetch(`${started.lanOrigin}${evilPath}`, {
      headers: { 'x-device-token': deviceToken },
    });
    assert.equal(lanDenied.status, 403);

    const relayDenied = await fetch(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}${evilPath}`, {
      headers: {
        'x-device-install-id': 'inst_mobile_e2e',
        'x-vpn-ticket': ticket,
        'x-device-token': deviceToken,
      },
    });
    assert.equal(relayDenied.status, 403);
  }
  assert.equal(receivedAtConsole.length, 0, '任何非 /api/mobile/* 请求绝不能触达 127.0.0.1 控制台');

  // 2) 未携带有效设备令牌访问受保护 /api/mobile/session 一律 401
  const unauthRes = await fetch(`${started.lanOrigin}/api/mobile/session`);
  assert.equal(unauthRes.status, 401);

  // 3) 合法设备令牌经 vpn-service 中转访问 /api/mobile/session：正常放行且强制注入 x-app-vpn-forward: 1 与 x-device-token
  const okRes = await fetch(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}/api/mobile/session?probe=1`, {
    headers: {
      'x-device-install-id': 'inst_mobile_e2e',
      'x-vpn-ticket': ticket,
      'x-device-token': deviceToken,
      'x-app-vpn-forward': '0', // 试图伪造为 0 必须被覆盖为 '1'
    },
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.vpnForward, '1');
  assert.equal(okBody.hasToken, true);
  assert.equal(receivedAtConsole.length, 1);
  assert.equal(receivedAtConsole[0].vpnForward, '1');
  assert.equal(receivedAtConsole[0].deviceToken, deviceToken);

  // 4) revokeDevice 触发时：1 秒内主动掐断该设备活跃流并通知 vpn-service 吊销票据
  let firstChunkArrivedResolve;
  const firstChunkArrived = new Promise(resolve => { firstChunkArrivedResolve = resolve; });
  const activeDownload = new Promise(resolve => {
    const req = http.get(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}/api/mobile/sessions/s1/download`, {
      headers: {
        'x-device-install-id': 'inst_mobile_e2e',
        'x-vpn-ticket': ticket,
        'x-device-token': deviceToken,
      },
    }, res => {
      res.on('data', () => { firstChunkArrivedResolve(); });
      res.on('aborted', () => resolve('aborted'));
      res.on('error', () => resolve('error'));
      res.on('close', () => resolve(res.complete ? 'complete' : 'closed-incomplete'));
    });
    req.on('error', () => resolve('req-error'));
  });

  await streamEntered;
  await firstChunkArrived;
  const t0 = Date.now();
  store.revokeDevice(device.id, { type: 'admin' });
  const term = await activeDownload;
  const elapsed = Date.now() - t0;
  assert.notEqual(term, 'complete', '解绑后活跃流必须被主动掐断');
  assert.ok(elapsed < 1000, `解绑断流必须在 1 秒内完成（实际 ${elapsed}ms）`);

  // 中转端也已收到吊销通知，持旧票据再次访问立即 403
  const afterRevoke = await fetch(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}/api/mobile/session`, {
    headers: {
      'x-device-install-id': 'inst_mobile_e2e',
      'x-vpn-ticket': ticket,
      'x-device-token': deviceToken,
    },
  });
  assert.equal(afterRevoke.status, 403);
});

test('跨网粘贴完整备用绑定串经 vpn-service 与 app-vpn 回环对接真实 createConsoleServer 完成单次绑定与会话探活', async t => {
  const root = makeTempDir(t, 'app-vpn-real-console-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const consoleServer = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'test-owner-secret',
    host: '127.0.0.1',
    root,
    deviceAuth: store,
    consoleName: '家里主力控制台',
  });
  const consolePort = await listen(consoleServer);
  t.after(() => closeServer(consoleServer));

  const vpnSvc = createVpnServiceServer({});
  const vpnPort = await listen(vpnSvc.server);
  const relayOrigin = `http://127.0.0.1:${vpnPort}`;
  t.after(() => closeServer(vpnSvc.server));

  const appVpn = createAppVpnHost({
    root,
    consolePort,
    deviceAuth: store,
    relayOrigin,
  });
  await appVpn.start();
  t.after(() => appVpn.stop());

  const threeWay = appVpn.createThreeWayBinding('admin');
  const parsed = parseBindPayload(threeWay.backupCode);
  assert.equal(parsed.kind, 'official-vpn');
  assert.equal(parsed.route, relayOrigin);
  assert.equal(parsed.peerId, appVpn.identity.peerId);
  assert.equal(parsed.fp, appVpn.identity.hostPubKeyFp);

  // 异地无相机设备凭备用串里的 route + peer + fp + token 经中转调用 /api/mobile/bind
  const bindRes = await fetch(`${parsed.route}/v1/relay/${parsed.peerId}/api/mobile/bind`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-device-install-id': 'inst_surface3_01',
      'x-vpn-peer-fp': parsed.fp,
    },
    body: JSON.stringify({
      token: threeWay.backupCode,
      name: 'Surface 3 无相机平板',
      platform: 'Windows',
    }),
  });
  assert.equal(bindRes.status, 201);
  const bound = await bindRes.json();
  assert.equal(bound.consoleName, '家里主力控制台');
  assert.match(bound.deviceToken, /^[0-9a-f]{64}$/);

    // 同一备用串二次绑定立即返回 409 BINDING_ALREADY_USED
  const dupRes = await fetch(`${parsed.route}/v1/relay/${parsed.peerId}/api/mobile/bind`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-device-install-id': 'inst_surface3_02',
      'x-vpn-peer-fp': parsed.fp,
    },
    body: JSON.stringify({
      token: parsed.token,
      name: '重复设备',
      platform: 'macOS',
    }),
  });
  assert.equal(dupRes.status, 409);
  const dupBody = await dupRes.json();
  assert.match(dupBody.error || '', /已使用/);
  assert.throws(
    () => store.bindDevice({ token: parsed.token, name: '重复2', platform: 'macOS' }),
    err => err.status === 409 && err.code === 'BINDING_ALREADY_USED',
  );

  // 绑定所得 deviceToken + 主机公钥指纹经中转正常读取 /api/mobile/session，而 /api/devices 仍严格 403
  const sessRes = await fetch(`${parsed.route}/v1/relay/${parsed.peerId}/api/mobile/session?probe=1`, {
    headers: {
      'x-device-install-id': 'inst_surface3_01',
      'x-vpn-peer-fp': parsed.fp,
      'x-device-token': bound.deviceToken,
    },
  });
  assert.equal(sessRes.status, 200);
  const sess = await sessRes.json();
  assert.equal(sess.consoleName, '家里主力控制台');

  const adminRes = await fetch(`${parsed.route}/v1/relay/${parsed.peerId}/api/devices`, {
    headers: {
      'x-device-install-id': 'inst_surface3_01',
      'x-vpn-peer-fp': parsed.fp,
      'x-device-token': bound.deviceToken,
    },
  });
  assert.equal(adminRes.status, 403);
});

test('回环转发完整透传 Range/If-Range 断点续传头，且单次 >4MB 大响应自动分片不断连', async t => {
  const root = makeTempDir(t, 'app-vpn-range-large-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = store.createBinding('admin');
  const { deviceToken } = store.consumeBinding({
    qrPayload: binding.qrPayload,
    name: '大文件设备',
    platform: 'macOS',
  });

  const bigPayload = Buffer.alloc(4.5 * 1024 * 1024, 0x6b); // 4.5MB 单次 end()
  const fakeConsole = http.createServer((req, res) => {
    if (req.url === '/api/mobile/sessions/s1/range-check') {
      res.writeHead(req.headers.range ? 206 : 200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        range: req.headers.range || null,
        ifRange: req.headers['if-range'] || null,
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(bigPayload);
  });
  const consolePort = await listen(fakeConsole);
  t.after(() => closeServer(fakeConsole));

  const vpnSvc = createVpnServiceServer({ maxRelayBytesPerSec: 64 * 1024 * 1024 });
  const vpnPort = await listen(vpnSvc.server);
  const relayOrigin = `http://127.0.0.1:${vpnPort}`;
  t.after(() => closeServer(vpnSvc.server));

  const appVpn = createAppVpnHost({ root, consolePort, deviceAuth: store, relayOrigin });
  await appVpn.start();
  t.after(() => appVpn.stop());

  const ticket = appVpn.issueTicket({ deviceToken, deviceInstallId: 'inst_mac_01' });

  const rangeRes = await fetch(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}/api/mobile/sessions/s1/range-check`, {
    headers: {
      'x-device-install-id': 'inst_mac_01',
      'x-vpn-ticket': ticket,
      'x-device-token': deviceToken,
      range: 'bytes=1024-2047',
      'if-range': '"etag-v1"',
    },
  });
  assert.equal(rangeRes.status, 206);
  const rangeBody = await rangeRes.json();
  assert.equal(rangeBody.range, 'bytes=1024-2047');
  assert.equal(rangeBody.ifRange, '"etag-v1"');

  const bigRes = await fetch(`${relayOrigin}/v1/relay/${appVpn.identity.peerId}/api/mobile/sessions/s1/big`, {
    headers: {
      'x-device-install-id': 'inst_mac_01',
      'x-vpn-ticket': ticket,
      'x-device-token': deviceToken,
    },
  });
  assert.equal(bigRes.status, 200);
  const gotBuf = Buffer.from(await bigRes.arrayBuffer());
  assert.equal(gotBuf.length, bigPayload.length);
});

test('lanBindHost 为 0.0.0.0 时 lanOrigin 与中转注册 directEndpoints 自动通告私网网卡 IPv4 而非 127.0.0.1', async t => {
  const root = makeTempDir(t, 'app-vpn-lan-adv-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const fakeConsole = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  const consolePort = await listen(fakeConsole);
  t.after(() => closeServer(fakeConsole));

  const vpnSvc = createVpnServiceServer({});
  const vpnPort = await listen(vpnSvc.server);
  const relayOrigin = `http://127.0.0.1:${vpnPort}`;
  t.after(() => closeServer(vpnSvc.server));

  const appVpn = createAppVpnHost({
    root,
    consolePort,
    deviceAuth: store,
    relayOrigin,
    enableLanBridge: true,
    lanBindHost: '0.0.0.0',
    getNetworkInterfaces: () => ({
      lo0: [{ address: '127.0.0.1', netmask: '255.0.0.0', family: 'IPv4', internal: true }],
      en0: [{ address: '192.168.31.77', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
    }),
  });
  const started = await appVpn.start();
  t.after(() => appVpn.stop());

  assert.match(started.lanOrigin, /^http:\/\/192\.168\.31\.77:\d+$/);
  const registeredHost = vpnSvc.hosts.get(appVpn.identity.peerId);
  assert.deepEqual(registeredHost.directEndpoints, [started.lanOrigin]);
});

test('重启后复用上次的局域网端口，端口被占用时回退到新端口', async t => {
  const root = makeTempDir(t, 'app-vpn-lan-port-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const fakeConsole = http.createServer((_req, res) => res.end('{}'));
  const consolePort = await listen(fakeConsole);
  t.after(() => closeServer(fakeConsole));
  const make = () => createAppVpnHost({ root, consolePort, deviceAuth: store, enableLanBridge: true, lanBindHost: '127.0.0.1' });

  const first = make();
  const firstPort = new URL((await first.start()).lanOrigin).port;
  await first.stop();
  const second = make();
  const secondPort = new URL((await second.start()).lanOrigin).port;
  assert.equal(secondPort, firstPort, '重启后端口应保持不变，否则已绑定手机的局域网地址会失效');

  const third = make();
  const thirdPort = new URL((await third.start()).lanOrigin).port;
  assert.notEqual(thirdPort, firstPort, '端口被占用时必须回退到新端口而不是启动失败');
  await third.stop();
  await second.stop();
});

test('中转服务重启：主机必须持续退避重试直到连回（曾因只重试一次，撞上中转还没起来就永久离线）', async t => {
  const root = makeTempDir(t, 'app-vpn-reconnect-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const fakeConsole = http.createServer((_req, res) => res.end('{}'));
  const consolePort = await listen(fakeConsole);
  t.after(() => closeServer(fakeConsole));

  let relay = createVpnServiceServer({});
  const relayPort = await listen(relay.server);
  const relayOrigin = `http://127.0.0.1:${relayPort}`;
  t.after(() => closeServer(relay.server));

  const appVpn = createAppVpnHost({
    root, consolePort, deviceAuth: store, relayOrigin,
    enableLanBridge: false, reconnectDelayMs: 40, reconnectMaxDelayMs: 160,
  });
  await appVpn.start();
  t.after(() => appVpn.stop());
  const waitFor = async (fn, ms, label) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await fn()) return; await new Promise(r => setTimeout(r, 25)); }
    assert.fail(`超时未满足: ${label}`);
  };
  await waitFor(() => relay.hosts.get(appVpn.identity.peerId), 3000, '首次上线');

  // 中转宕机，且停留足够久，让主机的前几次重试必然失败
  await closeServer(relay.server);
  await waitFor(() => appVpn.getStatus().relayConnected === false, 3000, '感知断线');
  await new Promise(r => setTimeout(r, 600));
  assert.equal(appVpn.getStatus().relayConnected, false, '中转还没起来时不应显示在线');

  // 中转在同一端口重新起来：主机必须自己连回，不需要任何人手动重新开启
  relay = createVpnServiceServer({});
  await new Promise((resolve, reject) => { relay.server.once('error', reject); relay.server.listen(relayPort, '127.0.0.1', resolve); });
  t.after(() => closeServer(relay.server));
  await waitFor(() => relay.hosts.get(appVpn.identity.peerId), 5000, '中转恢复后主机自动重连');
  await waitFor(() => appVpn.getStatus().relayConnected === true, 3000, '状态回到在线');
});

test('中转隧道半开无心跳响应时自动断线重连', async t => {
  const root = makeTempDir(t, 'app-vpn-half-open-');
  const consoleServer = http.createServer((_req, res) => res.end('{}'));
  const consolePort = await listen(consoleServer);
  t.after(() => closeServer(consoleServer));
  let connections = 0;
  const sockets = new Set();
  const relay = http.createServer((_req, res) => { res.writeHead(200); res.end('{}'); });
  relay.on('upgrade', (req, socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  const port = await listen(relay);
  t.after(async () => { for (const socket of sockets) socket.destroy(); await closeServer(relay); });
  const host = createAppVpnHost({ root, consolePort, deviceAuth: createDeviceStore(), relayOrigin: `http://127.0.0.1:${port}`, heartbeatIntervalMs: 40, reconnectDelayMs: 20 });
  await host.start();
  t.after(() => host.stop());
  const end = Date.now() + 1500;
  while (connections < 2 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(connections >= 2, '无响应的半开隧道必须重新连接');
});

test('tunnel heartbeat tolerates one delayed pong within its grace timeout', async t => {
  const root = makeTempDir(t, 'app-vpn-delayed-pong-');
  const consoleServer = http.createServer((_req, res) => res.end('{}'));
  const consolePort = await listen(consoleServer);
  t.after(() => closeServer(consoleServer));
  let connections = 0;
  const sockets = new Set();
  const relay = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/v1/hosts/register') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  relay.on('upgrade', (req, socket) => {
    connections++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', chunk => {
      if (chunk.length < 6 || (chunk[0] & 0x0f) !== 0x09) return;
      const length = chunk[1] & 0x7f;
      if ((chunk[1] & 0x80) === 0 || chunk.length < 6 + length) return;
      const mask = chunk.subarray(2, 6);
      const payload = Buffer.from(chunk.subarray(6, 6 + length));
      for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
      // Model transient network jitter: pong arrives after an interval, within the deadline.
      setTimeout(() => {
        if (!socket.destroyed) socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload]));
      }, 120);
    });
  });
  const relayPort = await listen(relay);
  t.after(async () => { for (const socket of sockets) socket.destroy(); await closeServer(relay); });
  const host = createAppVpnHost({
    root, consolePort, deviceAuth: createDeviceStore(), relayOrigin: `http://127.0.0.1:${relayPort}`,
    heartbeatIntervalMs: 80, reconnectDelayMs: 20,
  });
  await host.start();
  t.after(() => host.stop());
  await new Promise(resolve => setTimeout(resolve, 260));
  assert.equal(connections, 1, 'one delayed pong should not destroy and reconnect the tunnel');
  assert.equal(host.getStatus().relayConnected, true);
});

test('中转正常回应心跳时保持隧道在线', async t => {
  const root = makeTempDir(t, 'app-vpn-heartbeat-');
  const consoleServer = http.createServer((_req, res) => res.end('{}'));
  const consolePort = await listen(consoleServer);
  t.after(() => closeServer(consoleServer));
  const relay = createVpnServiceServer({});
  const port = await listen(relay.server);
  t.after(() => closeServer(relay.server));
  const host = createAppVpnHost({ root, consolePort, deviceAuth: createDeviceStore(), relayOrigin: `http://127.0.0.1:${port}`, heartbeatIntervalMs: 40 });
  await host.start();
  t.after(() => host.stop());
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(host.getStatus().relayConnected, true);
  const response = await fetch(`http://127.0.0.1:${port}/v1/peers/${host.identity.peerId}/rendezvous`, { headers: { 'x-device-install-id': 'heartbeat-test', 'x-vpn-peer-fp': host.identity.hostPubKeyFp, 'x-device-token': '0'.repeat(64) } });
  assert.equal((await response.json()).online, true);
});

test('官方中转地址规范化与固定约束：仅放行官方根地址并拒绝更改与凭据泄露', () => {
  assert.equal(OFFICIAL_VPN_RELAY_ORIGIN, 'https://relay.westatement.cn');
  assert.equal(normalizeVpnRelayOrigin('https://relay.westatement.cn/'), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(normalizeVpnRelayOrigin('HTTPS://RELAY.WESTATEMENT.CN:443/'), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(normalizeVpnRelayOrigin('wss://relay.westatement.cn'), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(normalizeVpnRelayOrigin(''), null);
  assert.equal(normalizeVpnRelayOrigin(null), null);

  assert.equal(resolveFixedVpnRelayOrigin(undefined), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(resolveFixedVpnRelayOrigin(null), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(resolveFixedVpnRelayOrigin(''), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(resolveFixedVpnRelayOrigin('https://relay.westatement.cn/'), OFFICIAL_VPN_RELAY_ORIGIN);
  assert.equal(resolveFixedVpnRelayOrigin('wss://relay.westatement.cn'), OFFICIAL_VPN_RELAY_ORIGIN);

  const credUrl = ['https://', 'alice', ':', 'dummy-cred-88', '@relay.westatement.cn'].join('');
  for (const rejected of [
    'https://evil.example.com',
    'http://127.0.0.1:9999',
    'https://relay.westatement.cn:8443',
    'https://relay.westatement.cn/path',
    'https://relay.westatement.cn?a=1',
    'https://relay.westatement.cn.evil.com',
    credUrl,
    'http://relay.westatement.cn',
    12345,
  ]) {
    assert.throws(
      () => resolveFixedVpnRelayOrigin(rejected),
      err => !String(err?.message || '').includes('dummy-cred-88'),
      `非法或非官方中转地址必须被拒绝: ${String(rejected)}`,
    );
  }
});

test('createAppVpnHost 拒绝非官方远端中转地址（触盘前拦截，不泄露凭据），同时保留本机回环与官方地址规范化', t => {
  const root = makeTempDir(t, 'app-vpn-reject-relay-');
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const credUrl = ['https://', 'alice', ':', 'host-cred-77', '@relay.westatement.cn'].join('');

  for (const badRelay of [
    'https://evil.example.com',
    credUrl,
    'http://192.168.1.10:8080',
    'https://relay.westatement.cn/hijack',
  ]) {
    assert.throws(
      () => createAppVpnHost({ root, consolePort: 50761, deviceAuth: store, relayOrigin: badRelay }),
      err => !String(err?.message || '').includes('host-cred-77'),
      `createAppVpnHost 必须拒绝非官方中转: ${badRelay}`,
    );
  }
  assert.equal(existsSync(path.join(root, 'vpn-host-key.json')), false, '拒绝非法中转时不得提前写入主机密钥文件');

  const officialHost = createAppVpnHost({
    root,
    consolePort: 50761,
    deviceAuth: store,
    relayOrigin: 'wss://relay.westatement.cn/',
  });
  assert.equal(officialHost.getStatus().relayOrigin, OFFICIAL_VPN_RELAY_ORIGIN);
});
