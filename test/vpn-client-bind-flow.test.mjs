// Wave 2 RED -> GREEN 端到端回归：
// 覆盖本地临时 vpn-service + 控制台 + 客户端用户态通道桥的三合一单次消费绑定（同 Wi-Fi 6 位码加密配对后切中转无缝续连且 consoleId 不变、
// 无相机一键复制备用串粘贴绑定、扫码绑定）、四态链路状态切换、x-app-vpn-forward 回环 /api/mobile/* 严格隔离、
// /api/state 劣质卡隐藏与控制面维护卡退回、解绑秒级断流、Android 原生桥零系统全局 VPN 及 Playbook 同步。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import dgram from 'node:dgram';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVpnServiceServer } from '../vpn-service/src/server.mjs';
import { createConsoleServer, resolveMobileAsset } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { loadDesignBaseline } from '../src/design-baseline.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';
import { fakeHub, json, listen } from './helpers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'nomoto-vpn-e2e-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function listenHttpServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => {
      server.off('error', reject);
      const addr = server.address();
      resolve(`http://${host}:${addr.port}`);
    });
  });
}

async function closeServer(server) {
  if (!server) return;
  try { server.closeIdleConnections?.(); } catch { /* ignore */ }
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

async function teardownResources({ contexts = [], bridges = [], servers = [], dirs = [] } = {}) {
  for (const ctx of contexts) {
    if (!ctx) continue;
    try { await ctx.close(); } catch { /* ignore */ }
  }
  for (const bridge of bridges) {
    if (!bridge) continue;
    try { bridge.close(); } catch { /* ignore */ }
  }
  for (const srv of servers) {
    await closeServer(srv);
  }
  for (const dir of dirs) {
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch { /* ignore */ }
  }
}

test('同网发现端口被占用时拒绝生成不可发现的配对码', async t => {
  const root = makeTempDir('wifi-port-conflict-');
  const socket = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => { socket.once('error', reject); socket.bind(0, '127.0.0.1', resolve); });
  const port = socket.address().port;
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-secret', sourceKey: 'source-secret', root,
    rulesFile: path.join(root, 'rules.json'), wifiPair: { allowLoopback: true, bindHost: '127.0.0.1', udpPort: port },
    appVpn: { lanBindHost: '127.0.0.1' } }, false);
  t.after(async () => { try { socket.close(); } catch {} await teardownResources({ servers: [server, hub.server], dirs: [root] }); });
  const url = await listen(server);
  const headers = { 'content-type': 'application/json', 'x-console-request': '1', origin: url };
  assert.equal((await fetch(`${url}/api/devices/vpn`, { method: 'POST', headers, body: JSON.stringify({ enabled: true }) })).status, 200);
  const res = await fetch(`${url}/api/devices/bindings`, { method: 'POST', headers, body: JSON.stringify({ mode: 'wifi' }) });
  assert.equal(res.status, 503);
  const body = await res.json();
  assert.match(body.error, /端口.*占用/);
  assert.equal(body.pairCode, undefined);
  await new Promise(resolve => socket.close(resolve));
  const retry = await fetch(`${url}/api/devices/bindings`, { method: 'POST', headers, body: JSON.stringify({ mode: 'wifi' }) });
  assert.equal(retry.status, 201);
  const retried = await retry.json();
  assert.equal(retried.wifiPair.udpPort, port);
  assert.match(retried.pairCode, /^\d{6}$/);
});

test('端到端：同 Wi-Fi 6 位码绑定（切中转无缝续连且 consoleId 不变）、无相机备用码粘贴绑定、扫码绑定、四态链路与解绑秒断', async t => {
  const { createVpnClientBridge } = await import('../desktop/src/vpn-client.mjs');
  const {
    consoleIdForPeer,
    createMobileVpnTransport,
    formatRouteStateLabel,
    parseOfficialBindCode,
  } = await import('../mobile/src/features/vpn-bind/index.mjs');
  const {
    createConsoleRegistry,
    resolveConsoleRouteLabel,
  } = await import('../mobile/app/www/shell.mjs');

  const vpnDataDir = makeTempDir('vpn-svc-data-');
  const pushDataDir = makeTempDir('push-svc-data-');
  const consoleRoot = makeTempDir('console-vpn-root-');
  const clientDir = makeTempDir('vpn-client-dir-');
  let hub;
  let vpnService;
  let consoleServer;
  let clientBridge;
  t.after(async () => {
    await teardownResources({
      bridges: [clientBridge],
      servers: [consoleServer, vpnService?.server, hub?.server],
      dirs: [vpnDataDir, pushDataDir, consoleRoot, clientDir],
    });
  });

  const snapshot = {
    seq: 1,
    totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    cards: [],
    agents: [],
    channels: [],
    lines: [],
    runs: [],
    timers: [],
  };
  hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) return json(res, snapshot);
    return json(res, { ok: true });
  });

  const rulesFile = path.join(consoleRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {},
    rules: [],
  }));

  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    publicHost: 'old.example.com',
    rulesFile,
    consoleName: '家里主力控制台',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const consoleUrl = await listen(consoleServer);

  const adminWriteHeaders = {
    'content-type': 'application/json',
    'x-console-request': '1',
    origin: consoleUrl,
  };

  const unavailableRemote = await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST', headers: adminWriteHeaders, body: JSON.stringify({ mode: 'remote' }),
  });
  assert.equal(unavailableRemote.status, 503, '中转未启用时不能回退到旧域名二维码');

  const lanOnly = await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST', headers: adminWriteHeaders, body: JSON.stringify({ enabled: true }),
  });
  assert.equal(lanOnly.status, 200);
  const noRelay = await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST', headers: adminWriteHeaders, body: JSON.stringify({ mode: 'remote' }),
  });
  assert.equal(noRelay.status, 503, '没有中转时远端二维码不能回退旧域名');
  const lanBinding = await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST', headers: adminWriteHeaders, body: JSON.stringify({ mode: 'wifi' }),
  });
  const lanBody = await lanBinding.json();
  assert.equal(lanBinding.status, 201);
  assert.match(lanBody.pairCode, /^\d{6}$/);
  assert.equal(lanBody.wifiPair.active, true);

  // 1) 管理后台开启官方免域名应用级 VPN 通道
  const enableRes = await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: JSON.stringify({ enabled: true, relayOrigin }),
  });
  assert.equal(enableRes.status, 200);
  const enabledBody = await enableRes.json();
  assert.equal(enabledBody.vpn.enabled, true);
  assert.equal(enabledBody.vpn.running, true);
  assert.equal(enabledBody.vpn.relayConnected, true);
  assert.match(enabledBody.vpn.peerId, /^peer_[0-9a-f]{24}$/);
  const expectedConsoleId = `con_${createHash('sha256').update(enabledBody.vpn.peerId).digest('hex').slice(0, 16)}`;
  assert.equal(consoleIdForPeer(enabledBody.vpn.peerId), expectedConsoleId);

  // 2) 生成三合一绑定凭证：同源返回一次性二维码载荷、带完整寻址的备用绑定码、6 位对位码与 10 分钟局域网配对窗口
  const bindGen1 = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: JSON.stringify({ mode: 'wifi' }),
  })).json();
  assert.match(bindGen1.pairCode, /^\d{6}$/);
  assert.equal(bindGen1.qrPayload, undefined, '同网配对不返回二维码载荷');
  assert.equal(bindGen1.wifiPair?.active, true);
  assert.ok(bindGen1.wifiPair?.tcpPort > 0);

  // 3) 方式一：同 Wi-Fi 自动发现 + 6 位对位码加密绑定（零明文令牌，一次配齐局域网直连与外网中转凭证）
  clientBridge = createVpnClientBridge({ dir: clientDir });

  const discovered = await clientBridge.discoverLanConsoles({
    host: '127.0.0.1',
    udpPort: bindGen1.wifiPair.udpPort,
    tcpPort: bindGen1.wifiPair.tcpPort,
  });
  assert.equal(discovered.found, true);
  assert.equal(discovered.peerId, enabledBody.vpn.peerId);

  const wifiBound = await clientBridge.pairWithSixDigitCode({
    host: '127.0.0.1',
    tcpPort: bindGen1.wifiPair.tcpPort,
    pairCode: bindGen1.pairCode,
    name: '测试手机 A（Wi-Fi 配对）',
    platform: 'Android',
  });
  assert.match(wifiBound.deviceToken, /^[0-9a-f]{64}$/);
  assert.equal(wifiBound.consoleId, expectedConsoleId);
  assert.ok(wifiBound.lanOrigin, '同 Wi-Fi 配对必须同时交付局域网直连地址');
  assert.equal(wifiBound.vpnRoute, relayOrigin, '同 Wi-Fi 配对必须同时交付外网 vpn-service 寻址');

  // 重复消费与配对窗口关闭由 wifi-6digit-pair.test.mjs 覆盖。

  // 移动端 ConsoleRegistry 统一按 peerId 派生稳定 consoleId，使内外网切换共享同一令牌与草稿分区
  const memStore = new Map();
  const storage = {
    async get(k) { return memStore.has(k) ? memStore.get(k) : null; },
    async set(k, v) { memStore.set(k, String(v)); },
    async remove(k) { memStore.delete(k); },
  };
  const registry = createConsoleRegistry({ storage });
  await registry.load();
  await registry.addConsole(
    {
      base: wifiBound.lanOrigin,
      name: wifiBound.consoleName || '家里主力控制台',
      peerId: wifiBound.peerId,
      hostPubKeyFp: wifiBound.hostPubKeyFp,
      lanOrigin: wifiBound.lanOrigin,
      vpnRoute: wifiBound.vpnRoute,
    },
    async (_origin, tokenStore) => {
      await tokenStore.set(wifiBound.deviceToken);
      return { consoleName: wifiBound.consoleName };
    },
  );
  const entryBeforeSwitch = registry.currentEntry();
  assert.equal(entryBeforeSwitch.consoleId, expectedConsoleId);

  // 同网直连优先：状态应为「点对点直连」
  const mobileTransport = createMobileVpnTransport({
    bridge: clientBridge.asWebBridge(),
  });
  const consoleFetch = mobileTransport.createFetchForConsole({
    consoleId: expectedConsoleId,
    peerId: wifiBound.peerId,
    hostPubKeyFp: wifiBound.hostPubKeyFp,
    lanOrigin: wifiBound.lanOrigin,
    vpnRoute: wifiBound.vpnRoute,
    vpnTicket: wifiBound.vpnTicket,
    deviceToken: wifiBound.deviceToken,
  });

  const directSessionRes = await consoleFetch('/api/mobile/session', {
    headers: { 'x-device-token': wifiBound.deviceToken, 'x-console-request': '1' },
  });
  assert.equal(directSessionRes.status, 200);
  assert.equal(clientBridge.getRouteState(expectedConsoleId).state, 'p2p');
  assert.equal(clientBridge.getRouteState(expectedConsoleId).label, '点对点直连');
  assert.equal(resolveConsoleRouteLabel({ peerId: wifiBound.peerId, routeMode: 'p2p', connection: 'online' }), '点对点直连');

  // 模拟出门离开同 Wi-Fi（直连受阻）：自动无缝切换到 vpn-service 多路复用中转，consoleId 与令牌存储键保持 100% 不变
  clientBridge.setDirectBlockedForTest(expectedConsoleId, true);
  const relaySessionRes = await consoleFetch('/api/mobile/session', {
    headers: { 'x-device-token': wifiBound.deviceToken, 'x-console-request': '1' },
  });
  assert.equal(relaySessionRes.status, 200);
  const relaySessionJson = await relaySessionRes.json();
  assert.equal(relaySessionJson.device.name, '测试手机 A（Wi-Fi 配对）');
  assert.equal(clientBridge.getRouteState(expectedConsoleId).state, 'relay');
  assert.equal(clientBridge.getRouteState(expectedConsoleId).label, '官方兜底中转');
  assert.equal(registry.currentEntry().consoleId, expectedConsoleId, '切中转后 consoleId 必须保持不变');
  assert.equal(await registry.tokenStoreFor(registry.current()).get(), wifiBound.deviceToken, '内外网切换共享同一设备令牌');

  // 经客户端通道桥访问非 /api/mobile/* 管理路由严格拦截 403
  const forbiddenBridgeRes = await consoleFetch('/api/devices', {
    headers: { 'x-device-token': wifiBound.deviceToken },
  });
  assert.equal(forbiddenBridgeRes.status, 403);

  // 4) 方式二：无相机一键复制完整备用绑定码粘贴绑定
  const bindGen2 = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: '{}',
  })).json();
  assert.equal(parseOfficialBindCode(bindGen2.qrPayload).route, relayOrigin);
  assert.doesNotMatch(bindGen2.qrPayload, /old\.example\.com/);
  const pasteBound = await clientBridge.bindWithOfficialCode({
    bindCode: bindGen2.backupCode,
    name: '无相机 Mac 台式机',
    platform: 'macOS',
  });
  assert.match(pasteBound.deviceToken, /^[0-9a-f]{64}$/);
  assert.equal(pasteBound.consoleId, expectedConsoleId);

  // 5) 方式三：扫码载荷绑定
  const bindGen3 = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: '{}',
  })).json();
  const qrBound = await clientBridge.bindWithOfficialCode({
    bindCode: bindGen3.qrPayload,
    name: '扫码绑定手机 B',
    platform: 'Android',
  });
  assert.match(qrBound.deviceToken, /^[0-9a-f]{64}$/);
  assert.equal(qrBound.consoleId, expectedConsoleId);

  // 6) 解绑设备秒级断开活跃通道并清理凭证
  const t0 = Date.now();
  const revokeRes = await fetch(`${consoleUrl}/api/devices/${encodeURIComponent(wifiBound.device.id)}/revoke`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: '{}',
  });
  assert.equal(revokeRes.status, 200);
  const afterRevokeRes = await consoleFetch('/api/mobile/session', {
    headers: { 'x-device-token': wifiBound.deviceToken, 'x-console-request': '1' },
  });
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 1000, `解绑断流耗时必须在 1s 内（实际 ${elapsedMs}ms）`);
  assert.ok([401, 403].includes(afterRevokeRes.status), `解绑后凭证必须立即失效（实际 ${afterRevokeRes.status}）`);

  // 7) 四态链路切换：暂停本机远程通道 -> 目标电脑离线；无 peerId 自有域名 -> 自有域名（100% 向后兼容）
  await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: JSON.stringify({ enabled: false }),
  });
  const pasteFetch = mobileTransport.createFetchForConsole({
    consoleId: expectedConsoleId,
    peerId: pasteBound.peerId,
    hostPubKeyFp: pasteBound.hostPubKeyFp,
    lanOrigin: null,
    vpnRoute: relayOrigin,
    vpnTicket: pasteBound.vpnTicket,
    deviceToken: pasteBound.deviceToken,
  });
  const offlineRes = await pasteFetch('/api/mobile/session', {
    headers: { 'x-device-token': pasteBound.deviceToken, 'x-console-request': '1' },
  });
  assert.equal(offlineRes.status, 502);
  assert.equal(clientBridge.getRouteState(expectedConsoleId).state, 'offline');
  assert.equal(clientBridge.getRouteState(expectedConsoleId).label, '目标电脑离线');
  assert.equal(formatRouteStateLabel('custom-domain'), '自有域名');
  assert.equal(resolveConsoleRouteLabel({ peerId: null, routeMode: 'custom-domain', connection: 'online' }), '自有域名');

  // 关闭官方通道后禁止回退生成旧域名二维码。
  const legacyGen = await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminWriteHeaders,
    body: '{}',
  });
  assert.equal(legacyGen.status, 503);
});

test('安全边界与卡片接线：x-app-vpn-forward 严格限定 /api/mobile/*、/api/state 劣质卡隐藏与控制面维护卡双端退回、原生桥零系统 VPN 与 Playbook 同步', async t => {
  const root = makeTempDir('console-guard-root-');
  let hub;
  let server;
  t.after(async () => {
    await teardownResources({
      servers: [server, hub?.server],
      dirs: [root],
    });
  });

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {
      coord: { name: '调度 Agent', use: 'command', command: ['/bin/echo', '{prompt}'] },
    },
    rules: [
      {
        name: '调度会话执行',
        when: { source: 'local', types: ['scheduling.message', 'sched.command'] },
        to: 'coord',
        cwd: root,
        prompt: '控制面调度',
      },
    ],
  }));

  const cards = [
    // 非门禁单选劣质卡：必须在 /api/state 中被 shouldHideCardFromHumanTodo 隐藏
    {
      id: 901,
      state: 'open',
      title: '单选工程劣质卡',
      text: 'src/foo.mjs 内部重构选项',
      options: ['继续执行'],
      createdAt: '2026-12-17T06:00:00Z',
    },
    // 无项目控制面维护卡：必须保留并填充 projectLabel: '控制台本机维护'，且支持网页与移动端退回
    {
      id: 902,
      state: 'open',
      rule: '调度会话执行',
      project: '未识别',
      title: '公司主机恢复电源后，是否重新连接远程构建节点？',
      text: '当前构建节点离线，影响定时构建，不决定将维持暂停。',
      options: ['恢复节点连接', '暂不恢复维持暂停'],
      createdAt: '2026-12-17T06:01:00Z',
    },
    // 无项目控制面维护卡 #903（供移动端 /api/mobile/cards/:id/delegate 验收）
    {
      id: 903,
      state: 'open',
      rule: '调度会话执行',
      project: '未识别',
      title: '备份磁盘空间不足时，是否切换归档保留天数？',
      text: '本机磁盘剩余不足 10%，不决定将暂停归档写入。',
      options: ['改为保留 14 天', '保持 30 天并手工清理'],
      createdAt: '2026-12-17T06:02:00Z',
    },
  ];
  const postedEvents = [];
  hub = await fakeHub((req, res, rawBody) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, {
        seq: 1,
        totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
        cards,
        agents: [],
        channels: [],
        lines: [],
        runs: [],
        timers: [],
      });
    }
    if (req.url === '/v1/events' && req.method === 'POST') {
      const ev = JSON.parse(rawBody || '{}');
      postedEvents.push(ev);
      return json(res, { event: 80000 + postedEvents.length });
    }
    const resolveMatch = /^\/v1\/cards\/(\d+)\/resolve$/.exec(req.url);
    if (resolveMatch && req.method === 'POST') {
      const target = cards.find(c => c.id === Number(resolveMatch[1]));
      if (target) target.state = 'closed';
      return json(res, { changed: true });
    }
    return json(res, { ok: true });
  });

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root,
    deviceAuth,
    rulesFile,
    projectRoots: [root],
  }, false);
  const url = await listen(server);

  // 1) 带 x-app-vpn-forward 头直打本机控制台：任何非 /api/mobile/* 路径一律 403
  for (const forbiddenPath of ['/', '/api/state', '/api/devices', '/api/devices/bindings', '/api/mobile/../devices', '/api/mobile/%2e%2e/devices']) {
    const res = await fetch(`${url}${forbiddenPath}`, {
      headers: { 'x-app-vpn-forward': '1' },
    });
    assert.equal(res.status, 403, `带 x-app-vpn-forward 访问 ${forbiddenPath} 必须被 403 拒绝`);
  }

  // 2) /api/state 接入 shouldHideCardFromHumanTodo 与 projectLabel:'控制台本机维护'
  const stateRes = await fetch(`${url}/api/state`);
  assert.equal(stateRes.status, 200);
  const stateBody = await stateRes.json();
  const visibleIds = stateBody.cards.map(c => c.id);
  assert.equal(visibleIds.includes(901), false, '非门禁单选劣质卡必须在 /api/state 被隐藏');
  const maint902 = stateBody.cards.find(c => c.id === 902);
  assert.ok(maint902, '合规控制面卡必须保留展示');
  assert.equal(maint902.projectLabel, '控制台本机维护');

  // 3) 网页端与移动端退回无项目控制面维护卡均走 sched.command (card.delegate.control-plane) 并结案
  const webDelRes = await fetch(`${url}/api/cards/902/delegate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: url },
    body: '{}',
  });
  assert.equal(webDelRes.status, 200);
  assert.equal(postedEvents.length, 1);
  assert.equal(postedEvents[0].type, 'sched.command');
  assert.equal(JSON.parse(postedEvents[0].detail).kind, 'card.delegate.control-plane');

  // 绑定一台移动设备并用 x-app-vpn-forward: 1 调用 /api/mobile/cards/903/delegate
  const qr = deviceAuth.createBinding();
  const bound = await (await fetch(`${url}/api/mobile/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-proto': 'https', 'x-app-vpn-forward': '1' },
    body: JSON.stringify({ token: qr.token, name: '移动退回测试机', platform: 'Android' }),
  })).json();
  const mobDelRes = await fetch(`${url}/api/mobile/cards/903/delegate`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-token': bound.deviceToken,
      'x-forwarded-proto': 'https',
      'x-app-vpn-forward': '1',
    },
    body: '{}',
  });
  assert.equal(mobDelRes.status, 200);
  assert.equal(postedEvents.length, 2);
  assert.equal(postedEvents[1].type, 'sched.command');
  assert.equal(JSON.parse(postedEvents[1].detail).kind, 'card.delegate.control-plane');

  // 4) resolveMobileAsset 自动放行 mobile/src/features/vpn-bind/index.mjs
  const asset = await resolveMobileAsset('/mobile/src/features/vpn-bind/index.mjs');
  assert.ok(asset && asset.body.length > 0, 'resolveMobileAsset 必须放行 /mobile/src/features/vpn-bind/index.mjs');

  // 5) Android 原生桥 AutoLoopVpnBridge.java 存在且严禁引用操作系统全局 VpnService
  const javaBridge = readFileSync(path.join(REPO_ROOT, 'mobile/app/native/java/cool/autoloop/console/vpn/AutoLoopVpnBridge.java'), 'utf8');
  assert.doesNotMatch(javaBridge, /android\.net\.VpnService|\bextends\s+VpnService\b/, '严禁调用 Android 系统全局 VpnService');
  assert.match(javaBridge, /AES\/GCM\/NoPadding/);

  // 6) Playbook 已同步更新官方免域名通道、同机轻量云隔离部署与三合一绑定说明
  const playbook = readFileSync(path.join(REPO_ROOT, 'docs/install/playbook.md'), 'utf8');
  assert.match(playbook, /官方免域名/);
  assert.match(playbook, /vpn-service/);
  assert.match(playbook, /6 位/);
  assert.match(playbook, /一键复制/);
});

test('浏览器端到端（Chromium）：Surface 3 管理后台官方通道开关 + 三合一出码 与 移动端三合一绑定 + 四态链路徽标（零 CSP/脚本报错、零横向溢出）', async t => {
  let chromium;
  try {
    ({ chromium } = await import('@playwright/test'));
  } catch {
    t.skip('Playwright 未安装');
    return;
  }

  const { createVpnClientBridge } = await import('../desktop/src/vpn-client.mjs');
  const vpnDataDir = makeTempDir('pw-vpn-svc-');
  const pushDataDir = makeTempDir('pw-push-svc-');
  const consoleRoot = makeTempDir('pw-console-root-');
  const profileDir = makeTempDir('pw-profile-');
  const clientDir = makeTempDir('pw-client-');
  let hub;
  let vpnService;
  let consoleServer;
  let context;
  let clientBridge;
  t.after(async () => {
    await teardownResources({
      contexts: [context],
      bridges: [clientBridge],
      servers: [consoleServer, vpnService?.server, hub?.server],
      dirs: [vpnDataDir, pushDataDir, consoleRoot, profileDir, clientDir],
    });
  });

  const rulesFile = path.join(consoleRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));

  hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, { seq: 1, totals: {}, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] });
    }
    return json(res, { ok: true });
  });

  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    rulesFile,
    consoleName: '浏览器测试主力台',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    // 假中转通过服务端 cfg.appVpn.relayOrigin 的本机回环覆盖注入，设备页不再提供中转地址输入框
    appVpn: { lanBindHost: '127.0.0.1', relayOrigin },
  }, false);
  const consoleUrl = await listen(consoleServer);

  try {
    context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: true,
      viewport: { width: 1440, height: 900 },
    });
  } catch {
    t.skip('本机未安装 Chrome 浏览器通道');
    return;
  }

  const page = await context.newPage();
  await page.addInitScript(() => {
    window.__copiedTexts = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { async writeText(text) { window.__copiedTexts.push(String(text)); } },
    });
  });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });

  // 1) 电脑网页管理后台：开启官方免域名通道并生成三合一凭证
  await page.goto(consoleUrl);
  await page.locator('.header-actions [data-go="devices"]').click();
  await page.locator('#device-vpn-panel').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.getElementById('device-vpn-body')?.children.length > 0);
  const assertRelayAddressHidden = async () => {
    const view = await page.evaluate(() => ({
      inputs: document.querySelectorAll('#device-vpn-relay').length,
      text: document.getElementById('view-devices').innerText,
    }));
    assert.equal(view.inputs, 0, '设备页不得提供中转地址输入框');
    assert.equal(view.text.includes(relayOrigin), false, '设备页不得显示中转地址');
  };
  await assertRelayAddressHidden();
  const enableRequest = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/devices/vpn');
  await page.locator('#device-vpn-toggle').click();
  assert.deepEqual((await enableRequest).postDataJSON(), { enabled: true }, '开启请求不得携带 relayOrigin');
  await page.waitForFunction(() => document.getElementById('device-vpn-status')?.textContent?.includes('官方通道在线'));
  await assertRelayAddressHidden();

  await page.locator('#device-pair-create').click();
  const pairCode = await page.locator('#device-pair-code').getAttribute('data-pair-code');
  await page.locator('#device-pair-create').click();
  const pairCodeRegenerated = await page.locator('#device-pair-code').getAttribute('data-pair-code');
  assert.match(pairCode, /^\d{6}$/);
  assert.match(pairCodeRegenerated, /^\d{6}$/);
  await page.locator('#device-mode-remote').click();
  assert.equal(await page.locator('#device-pair-create').isHidden(), true, '切到远程连接后隐藏同网出码按钮');
  assert.equal(await page.locator('#device-qr-create').isVisible(), true, '切到远程连接后展示远程二维码按钮');
  await page.locator('#device-qr-create').click();
  await page.locator('#device-qr .qr-grid').waitFor({ state: 'visible' });
  const firstBackupCode = await page.locator('#device-qr-token').inputValue();
  await page.locator('#device-qr-create').click();
  await page.waitForFunction(prev => {
    const cur = document.getElementById('device-qr-token')?.value || '';
    return cur.startsWith('autoloop://bind?route=') && cur !== prev;
  }, firstBackupCode);
  const backupCode = await page.locator('#device-qr-token').inputValue();
  assert.ok(firstBackupCode.startsWith('autoloop://bind?route='));
  assert.ok(backupCode.startsWith('autoloop://bind?route='));
  assert.notEqual(backupCode, firstBackupCode, '重新生成远程凭证必须产出全新绑定码');
  await page.locator('#device-qr button.text-button').click();
  await page.waitForFunction(expected => window.__copiedTexts.at(-1) === expected, backupCode);
  await page.locator('#device-mode-wifi').click();
  assert.equal(await page.locator('#device-qr').isHidden(), true, '切回同一 Wi-Fi 时隐藏远程二维码');
  assert.equal(await page.locator('#device-pair-create').isVisible(), true);
  await page.locator('#device-mode-remote').click();
  assert.equal(await page.locator('#device-qr .qr-grid').isVisible(), true, '切回远程连接后恢复当前远程二维码');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '1440x900 无横向溢出');

  // 2) 移动端 402x874 视口：注入原生客户端桥（模拟 Android AutoLoopVpnBridge）粘贴完整备用绑定码连接 -> 解锁 -> 顶栏展示「官方兜底中转」四态徽标
  clientBridge = createVpnClientBridge({ dir: clientDir });
  // 禁用直连使桥只走官方 vpn-service 中转，确定性断言「官方兜底中转」徽标
  const webBridge = clientBridge.asWebBridge();

  const mobilePage = await context.newPage();
  await mobilePage.setViewportSize({ width: 402, height: 874 });
  mobilePage.on('pageerror', err => errors.push(err.message));
  mobilePage.on('console', msg => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  await mobilePage.exposeFunction('__vpnBindOfficialCode', async opts => {
    const bound = await webBridge.bindOfficialCode(opts);
    clientBridge.setDirectBlockedForTest(bound.consoleId, true);
    return bound;
  });
  await mobilePage.exposeFunction('__vpnDiscoverWifi', opts => webBridge.discoverWifi(opts));
  await mobilePage.exposeFunction('__vpnExchangeWifiPair', opts => webBridge.exchangeWifiPair(opts));
  await mobilePage.exposeFunction('__vpnFetchForConsole', async (meta, targetPath, init) => {
    const res = await webBridge.fetchForConsole(meta, targetPath, init);
    const body = await res.text();
    const st = webBridge.getRouteState(meta?.consoleId);
    return { status: res.status, body, routeState: st?.state || null };
  });
  await mobilePage.exposeFunction('__vpnGetRouteState', id => webBridge.getRouteState(id));
  await mobilePage.exposeFunction('__vpnDisconnectPeer', arg => webBridge.disconnectPeer(arg));
  await mobilePage.addInitScript(() => {
    let tok = null;
    window.AutoloopSecureStorage = {
      async get() { return tok; },
      async set(v) { tok = v; },
      async remove() { tok = null; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
    window.AutoloopVpn = {
      bindOfficialCode: opts => window.__vpnBindOfficialCode(opts),
      discoverWifi: opts => window.__vpnDiscoverWifi(opts),
      exchangeWifiPair: opts => window.__vpnExchangeWifiPair(opts),
      fetchForConsole: (meta, targetPath, init) => window.__vpnFetchForConsole(meta, targetPath, init),
      getRouteState: id => window.__vpnGetRouteState(id),
      disconnectPeer: arg => window.__vpnDisconnectPeer(arg),
    };
  });

  await mobilePage.goto(`${consoleUrl}/mobile/`);
  await mobilePage.locator('#bind-card').waitFor({ state: 'visible' });
  assert.equal(await mobilePage.locator('[data-wifi-6digit-client]').isVisible(), true);
  await mobilePage.locator('#bind-tab-remote').click();
  assert.equal(await mobilePage.locator('#paste-bind-submit').isVisible(), true);
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '402x874 绑定页无横向溢出');

  await mobilePage.locator('#bind-payload').fill(backupCode);
  await mobilePage.locator('#paste-bind-submit').click();
  await mobilePage.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await mobilePage.locator('#unlock').click();
  await mobilePage.locator('#app-main').waitFor({ state: 'visible' });
  await mobilePage.waitForFunction(() => window.__autoloopPagesReady === true);
  await mobilePage.waitForFunction(() => document.getElementById('route-mode-badge')?.textContent?.includes('官方兜底中转'));
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '402x874 主界面无横向溢出');
  const disableRequest = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === '/api/devices/vpn');
  await page.locator('#device-vpn-toggle').click();
  assert.deepEqual((await disableRequest).postDataJSON(), { enabled: false }, '关闭请求不得携带 relayOrigin');
  await page.waitForFunction(() => document.getElementById('device-vpn-status')?.textContent === '未启用');
  await assertRelayAddressHidden();
  assert.deepEqual(errors, [], `浏览器运行零 CSP / JS 错误: ${JSON.stringify(errors)}`);
});

test('保活连接与并发清理回归：空闲 keep-alive 连接不挂起服务关闭，且目录清理严格排在客户端与服务关闭之后', async () => {
  const vpnDataDir = makeTempDir('ka-vpn-svc-');
  const pushDataDir = makeTempDir('ka-push-svc-');
  const consoleRoot = makeTempDir('ka-console-root-');
  const profileDir = makeTempDir('ka-profile-');

  const rulesFile = path.join(consoleRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));

  const hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, { seq: 1, totals: {}, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] });
    }
    return json(res, { ok: true });
  });
  const vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);
  const consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    rulesFile,
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const consoleUrl = await listen(consoleServer);
  const consolePort = new URL(consoleUrl).port;

  let keepAliveSocket = null;
  try {
    const enableRes = await fetch(`${consoleUrl}/api/devices/vpn`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleUrl },
      body: JSON.stringify({ enabled: true, relayOrigin }),
    });
    assert.equal(enableRes.status, 200);

    // 模拟浏览器轮询 / 保持活跃 ESTABLISHED 请求尚未收尾时进入测试收尾阶段（裸 server.close 会被活跃连接挂起）
    keepAliveSocket = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: Number(consolePort) }, () => {
        sock.write('POST /api/devices/vpn HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: keep-alive\r\nContent-Length: 32\r\n\r\n{"enabled":true');
        setTimeout(() => resolve(sock), 20);
      });
      sock.once('error', reject);
    });

    // 模拟浏览器持有活跃 profileDir 写入句柄（仅在 context.close() 后停写），验证目录清理严格排在所有关闭之后
    const order = [];
    let profileBusy = true;
    const writerTimer = setInterval(() => {
      if (!profileBusy) return;
      writeFileSync(path.join(profileDir, `lock-${Date.now()}`), 'busy');
    }, 5);
    const fakeContext = {
      async close() {
        await new Promise(r => setTimeout(r, 25));
        profileBusy = false;
        clearInterval(writerTimer);
        order.push('context.close');
      },
    };
    const fakeBridge = {
      close() {
        order.push('bridge.close');
      },
    };

    // teardownResources 必须在 400ms 内完成：先关 context/bridge，再 closeAllConnections 关各服务，最后清理目录
    const closedFast = await Promise.race([
      teardownResources({
        contexts: [fakeContext],
        bridges: [fakeBridge],
        servers: [consoleServer, vpnService.server, hub.server],
        dirs: [vpnDataDir, pushDataDir, consoleRoot, profileDir],
      }).then(() => {
        order.push('dirs.removed');
        return true;
      }),
      new Promise(resolve => setTimeout(() => resolve(false), 400)),
    ]);
    clearInterval(writerTimer);
    assert.equal(closedFast, true, '服务关闭前调用 closeAllConnections() 应立即切断 ESTABLISHED 连接而不挂起');
    assert.deepEqual(order, ['context.close', 'bridge.close', 'dirs.removed']);
    assert.equal(existsSync(profileDir), false, 'context 关闭后再执行 rmSync 必须干净回收 profileDir');
  } finally {
    try { keepAliveSocket?.destroy(); } catch { /* ignore */ }
    await teardownResources({
      servers: [consoleServer, vpnService.server, hub.server],
      dirs: [vpnDataDir, pushDataDir, consoleRoot, profileDir],
    });
  }
});

test('Mac 通道桥与设备视图创建会话防重：慢启动直连不因短超时二次重发中转，应用层 502 原样透传不误判离线不重发，断网直连自动切中转单次创建', async t => {
  const { createVpnClientBridge } = await import('../desktop/src/vpn-client.mjs');
  const { createDeviceView, DEVICE_VIEW } = await import('../desktop/src/device-view.mjs');
  const { SchedulingSessionError } = await import('../src/scheduling-session.mjs');

  const vpnDataDir = makeTempDir('mac-dedup-vpn-');
  const pushDataDir = makeTempDir('mac-dedup-push-');
  const consoleRoot = makeTempDir('mac-dedup-root-');
  const clientDir = makeTempDir('mac-dedup-client-');
  const repoDir = path.join(consoleRoot, 'demo-project');
  writeFileSync(path.join(consoleRoot, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  rmSync(repoDir, { recursive: true, force: true });
  writeFileSync(path.join(consoleRoot, 'placeholder'), '');
  const { mkdirSync } = await import('node:fs');
  mkdirSync(path.join(repoDir, '.git'), { recursive: true });

  let hub;
  let vpnService;
  let consoleServer;
  let clientBridge;
  t.after(async () => {
    await teardownResources({
      bridges: [clientBridge],
      servers: [consoleServer, vpnService?.server, hub?.server],
      dirs: [vpnDataDir, pushDataDir, consoleRoot, clientDir],
    });
  });

  hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, { seq: 1, totals: {}, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] });
    }
    return json(res, { ok: true });
  });
  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  let startBehavior = async () => ({ id: 'sess-1', kind: 'design', status: 'running' });
  const startCalls = [];
  const fakeSessions = {
    list() { return []; },
    async listArchived() { return []; },
    restoreFromArchive() {},
    dispose() {},
    async start(opts) {
      startCalls.push({ kind: opts.kind, prompt: opts.prompt, project: opts.project });
      return startBehavior(opts);
    },
  };

  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    rulesFile: path.join(consoleRoot, 'rules.json'),
    projectRoots: [consoleRoot],
    consoleName: 'Mac 防重控制台',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, fakeSessions);
  const consoleUrl = await listen(consoleServer);
  const adminHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleUrl };

  const enableRes = await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ enabled: true, relayOrigin }),
  });
  assert.equal(enableRes.status, 200);

  const wifiGen = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ mode: 'wifi' }),
  })).json();

  clientBridge = createVpnClientBridge({ dir: clientDir, directTimeoutMs: 120 });
  const bound = await clientBridge.pairWithSixDigitCode({
    host: '127.0.0.1',
    tcpPort: wifiGen.wifiPair.tcpPort,
    pairCode: wifiGen.pairCode,
    name: 'Mac 客户端测试机',
    platform: 'macOS',
  });

  let currentMeta = {
    id: bound.consoleId,
    consoleId: bound.consoleId,
    origin: bound.lanOrigin,
    peerId: bound.peerId,
    hostPubKeyFp: bound.hostPubKeyFp,
    lanOrigin: bound.lanOrigin,
    vpnRoute: bound.vpnRoute,
    vpnTicket: bound.vpnTicket,
  };
  const makeView = (timeoutMs = 3000) => createDeviceView({
    consoleId: bound.consoleId,
    canAccess: () => true,
    vpnClient: clientBridge,
    jsonTimeoutMs: timeoutMs,
    bindingStore: {
      getConsole: () => currentMeta,
      getDeviceToken: () => bound.deviceToken,
    },
  });
  const macView = makeView(3000);

  // 1) 直连可达但 ACP 会话创建耗时 350ms（超过 directTimeoutMs=120ms）：必须在直连一次完成，严禁中途掐断并重发到官方中转造成二次创建
  startCalls.length = 0;
  startBehavior = async opts => {
    await new Promise(r => setTimeout(r, 350));
    return { id: 'sess-slow-direct', kind: opts.kind, project: opts.project, status: 'running' };
  };
  const slowDirectRes = await macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'design', project: repoDir, prompt: '慢启动直连防重' }),
  }));
  assert.equal(slowDirectRes.status, 201);
  assert.equal((await slowDirectRes.json()).id, 'sess-slow-direct');
  assert.equal(startCalls.length, 1, '直连慢创建只能向控制台发送 1 次请求，不得回退中转重复创建');
  assert.equal(clientBridge.getRouteState(bound.consoleId).state, 'p2p');

  // 2) 控制台返回应用层 502（如 Authentication required，经移动写网关脱敏为 502 JSON）：直连与官方中转都必须原样返回错误、不误标离线、不二次重发
  startCalls.length = 0;
  startBehavior = async () => {
    throw new SchedulingSessionError('开启会话失败（设计会话，已按只读 + Plan Mode 要求关闭）：Authentication required', { status: 502 });
  };
  const direct502 = await macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'design', project: repoDir, prompt: '认证报错直连反馈' }),
  }));
  assert.equal(direct502.status, 502);
  assert.match((await direct502.json()).error, /操作暂时不可用/);
  assert.equal(startCalls.length, 1, '直连收到控制台应用层 502 时严禁回退中转再发第二次 POST');
  assert.equal(clientBridge.getRouteState(bound.consoleId).state, 'p2p', '应用层 502 不得误标为目标电脑离线');

  clientBridge.setDirectBlockedForTest(bound.consoleId, true);
  startCalls.length = 0;
  const relay502 = await macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'design', project: repoDir, prompt: '认证报错中转反馈' }),
  }));
  assert.equal(relay502.status, 502);
  assert.match((await relay502.json()).error, /操作暂时不可用/);
  assert.equal(startCalls.length, 1, '官方中转收到控制台应用层 502 时只能发送 1 次');
  assert.equal(clientBridge.getRouteState(bound.consoleId).state, 'relay', '官方中转透传应用层 502 不得误标离线');

  // 3) 局域网直连端口不可达（离家切外网）：在发送 HTTP POST 前探测不可达并无缝切官方中转单次创建成功
  clientBridge.setDirectBlockedForTest(bound.consoleId, false);
  const deadPortServer = net.createServer();
  const deadPort = await new Promise(resolve => deadPortServer.listen(0, '127.0.0.1', () => {
    const p = deadPortServer.address().port;
    deadPortServer.close(() => resolve(p));
  }));
  currentMeta = { ...currentMeta, lanOrigin: `http://127.0.0.1:${deadPort}` };
  // 刷新桥内缓存的 lanOrigin：断开旧 peer 让新请求按不可达直连 -> 官方中转走通
  clientBridge.disconnectConsolePeer(bound.consoleId);
  startCalls.length = 0;
  startBehavior = async opts => ({ id: 'sess-via-relay', kind: opts.kind, project: opts.project, status: 'running' });
  const failoverCreateRes = await macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'design', project: repoDir, prompt: '跨网中转单次创建' }),
  }));
  assert.equal(failoverCreateRes.status, 201);
  assert.equal((await failoverCreateRes.json()).id, 'sess-via-relay');
  assert.equal(startCalls.length, 1, '直连不可达切官方中转必须仅在控制台执行 1 次创建');
  assert.equal(clientBridge.getRouteState(bound.consoleId).state, 'relay');

  // 4) 客户端等待创建响应超时时返回明确 SESSION_CREATE_UNCERTAIN 提示，防止盲目二次点击重复创建
  startCalls.length = 0;
  startBehavior = async () => {
    await new Promise(r => setTimeout(r, 250));
    return { id: 'sess-late', kind: 'normal', project: repoDir, status: 'running' };
  };
  const shortTimeoutView = makeView(80);
  const uncertainRes = await shortTimeoutView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'normal', project: repoDir, prompt: '客户端超时提示' }),
  }));
  assert.equal(uncertainRes.status, 502);
  const uncertainBody = await uncertainRes.json();
  assert.equal(uncertainBody.code, 'SESSION_CREATE_UNCERTAIN');
  assert.match(uncertainBody.error, /刷新/);
  assert.equal(startCalls.length, 1, '超时中止后不得在中转补发第二次创建');
});

test('Mac 官方中转结合真实会话管理器（服务等价认证环境）：普通与设计会话均单次创建并核验护栏，并发不重复派生', async t => {
  const { createVpnClientBridge } = await import('../desktop/src/vpn-client.mjs');
  const { createDeviceView, DEVICE_VIEW } = await import('../desktop/src/device-view.mjs');
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { mkdirSync } = await import('node:fs');

  const vpnDataDir = makeTempDir('mac-real-mgr-vpn-');
  const pushDataDir = makeTempDir('mac-real-mgr-push-');
  const consoleRoot = makeTempDir('mac-real-mgr-root-');
  const clientDir = makeTempDir('mac-real-mgr-client-');
  const userHome = makeTempDir('mac-real-mgr-home-');
  const projectsDir = path.join(consoleRoot, 'projects');
  const repoA = path.join(projectsDir, 'mac-relay-a');
  const repoB = path.join(projectsDir, 'mac-relay-b');
  mkdirSync(path.join(repoA, '.git'), { recursive: true });
  mkdirSync(path.join(repoB, '.git'), { recursive: true });
  writeFileSync(path.join(consoleRoot, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));

  mkdirSync(path.join(userHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(userHome, '.gemini', 'antigravity-cli', '.env'), [
    'GEMINI_API_KEY="mac-relay-gemini-key"',
    'AGY_LLM_GATEWAY_URL="https://gw-mac-relay.example"',
    'AGY_LLM_GATEWAY_API_KEY="mac-relay-gw-key"',
    'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS="1"',
  ].join('\n'), { mode: 0o600 });

  const envKeys = ['GEMINI_API_KEY', 'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY', 'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS'];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  process.env.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS = '1';

  let hub;
  let vpnService;
  let consoleServer;
  let clientBridge;
  let manager;
  t.after(async () => {
    manager?.dispose();
    await teardownResources({
      bridges: [clientBridge],
      servers: [consoleServer, vpnService?.server, hub?.server],
      dirs: [vpnDataDir, pushDataDir, consoleRoot, clientDir, userHome],
    });
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, { seq: 1, totals: {}, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] });
    }
    return json(res, { ok: true });
  });
  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  const spawns = [];
  manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: consoleRoot,
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot: consoleRoot,
    userHome,
    sessionLaunch: async () => ({
      use: 'acp',
      platform: 'antigravity',
      label: 'Antigravity',
      command: ['/fixed/agy', 'acp'],
    }),
    spawnFn: (_cmd, _args, opts) => {
      const fake = fakeAcp({ sessionId: `mac-agy-${spawns.length + 1}` });
      spawns.push({ env: { ...opts.env }, requests: fake.requests });
      return fake.child;
    },
  });

  consoleServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    root: consoleRoot,
    rulesFile: path.join(consoleRoot, 'rules.json'),
    projectRoots: [projectsDir],
    consoleName: 'Mac 中转真实验证台',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, manager);
  const consoleUrl = await listen(consoleServer);
  const adminHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: consoleUrl };

  await fetch(`${consoleUrl}/api/devices/vpn`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ enabled: true, relayOrigin }),
  });
  const wifiGen = await (await fetch(`${consoleUrl}/api/devices/bindings`, {
    method: 'POST',
    headers: adminHeaders,
    body: JSON.stringify({ mode: 'wifi' }),
  })).json();

  clientBridge = createVpnClientBridge({ dir: clientDir, directTimeoutMs: 120 });
  const bound = await clientBridge.pairWithSixDigitCode({
    host: '127.0.0.1',
    tcpPort: wifiGen.wifiPair.tcpPort,
    pairCode: wifiGen.pairCode,
    name: 'Mac 中转端',
    platform: 'macOS',
  });
  // 强制走官方中转链路（模拟跨网/外网环境）
  clientBridge.setDirectBlockedForTest(bound.consoleId, true);

  const macView = createDeviceView({
    consoleId: bound.consoleId,
    canAccess: () => true,
    vpnClient: clientBridge,
    jsonTimeoutMs: 5000,
    bindingStore: {
      getConsole: () => ({
        id: bound.consoleId,
        consoleId: bound.consoleId,
        origin: bound.lanOrigin,
        peerId: bound.peerId,
        hostPubKeyFp: bound.hostPubKeyFp,
        lanOrigin: bound.lanOrigin,
        vpnRoute: bound.vpnRoute,
        vpnTicket: bound.vpnTicket,
      }),
      getDeviceToken: () => bound.deviceToken,
    },
  });

  // 1) Mac 官方中转创建普通会话 + 设计会话
  for (const [kind, expectedMode] of [['normal', 'default'], ['design', 'plan']]) {
    const before = spawns.length;
    const res = await macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, project: repoA, prompt: `Mac 中转 ${kind} 验证` }),
    }));
    assert.equal(res.status, 201, `Mac 官方中转创建 ${kind} 应返回 201`);
    const created = await res.json();
    assert.equal(created.kind, kind);
    if (kind === 'design') assert.equal(created.planApproved, false);
    assert.equal(clientBridge.getRouteState(bound.consoleId).state, 'relay');
    assert.equal(spawns.length, before + 1);
    const spawned = spawns[spawns.length - 1];
    assert.equal(spawned.env.GEMINI_API_KEY, 'mac-relay-gemini-key');
    assert.equal(spawned.env.AGY_LLM_GATEWAY_API_KEY, 'mac-relay-gw-key');
    assert.equal(spawned.env.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS, undefined);
    const steps = spawned.requests.map(r => r.method === 'session/set_config_option' ? `config:${r.params.configId}=${r.params.value}` : r.method);
    assert.ok(steps.indexOf(`config:mode=${expectedMode}`) > 0, `Mac 中转 ${kind} 必须先切 mode=${expectedMode}`);
  }

  // 2) Mac 官方中转并发提交两次相同设计会话创建请求：仅成功 1 次（201），另一次返回 409 冲突且不重复派生
  const beforeConcurrent = spawns.length;
  const makeConcurrentReq = () => macView(new Request(`${DEVICE_VIEW}api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ kind: 'design', project: repoB, prompt: 'Mac 中转并发设计会话防重' }),
  }));
  const [c1, c2] = await Promise.all([makeConcurrentReq(), makeConcurrentReq()]);
  assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [201, 409]);
  const winner = c1.status === 201 ? await c1.json() : await c2.json();
  const loser = c1.status === 201 ? await c2.json() : await c1.json();
  assert.match(loser.error || '', /已有进行中的设计会话/);
  assert.ok((loser.error || '').includes(winner.id.slice(0, 8)));
  assert.equal(spawns.length, beforeConcurrent + 1, 'Mac 官方中转并发创建不得重复派生第二个 ACP 进程');
});

test('设计基线 web-device-credentials（2026-12-23 主线收口）主备 verifier 校验通过', async t => {
  const baseline = loadDesignBaseline({
    projectRoot: REPO_ROOT,
    manifestPath: 'docs/design/2026-12-23-mainline-closeout/design-manifest.json',
    approvalPath: 'docs/design/2026-12-23-mainline-closeout/design-approval.json',
  });
  const verifier = await import('../docs/design/2026-12-23-mainline-closeout/verifier.mjs');
  const fallback = await import('../docs/design/2026-12-23-mainline-closeout/fallback.mjs');
  const evidenceRoot = makeTempDir('web-device-credentials-ev-');
  t.after(() => rmSync(evidenceRoot, { recursive: true, force: true }));
  const contract = { surfaceIds: ['web-device-credentials'] };
  const approvedSamples = [{
    surfaceId: 'web-device-credentials',
    path: path.join(REPO_ROOT, 'docs/2026-12-22-device-binding-redesign.html'),
  }];
  for (const [name, mod] of [['primary', verifier], ['fallback', fallback]]) {
    const evidenceDir = path.join(evidenceRoot, name);
    const evidence = await mod.verify({ worktree: REPO_ROOT, evidenceDir, designBaseline: baseline, contract, approvedSamples });
    assert.equal(evidence.ok, true, `${name}: ${JSON.stringify(evidence.checks)}`);
    validateDesignEvidence({ evidence, designBaseline: baseline, contract, nodeId: 'binding-integration', evidenceDir });
  }
});

test('同中转双控制台跨端集成：同网 6 位码与远端绑定码分别绑定不同 peerId，请求严格隔离且单台撤销不影响另一台', async t => {
  const { createVpnClientBridge } = await import('../desktop/src/vpn-client.mjs');
  const { consoleIdForPeer } = await import('../mobile/src/features/vpn-bind/index.mjs');

  const vpnDataDir = makeTempDir('vpn-iso-svc-');
  const pushDataDir = makeTempDir('vpn-iso-push-');
  const rootA = makeTempDir('vpn-iso-a-');
  const rootB = makeTempDir('vpn-iso-b-');
  const clientDir = makeTempDir('vpn-iso-client-');
  let hub;
  let vpnService;
  let serverA;
  let serverB;
  let clientBridge;
  t.after(async () => {
    await teardownResources({
      bridges: [clientBridge],
      servers: [serverA, serverB, vpnService?.server, hub?.server],
      dirs: [vpnDataDir, pushDataDir, rootA, rootB, clientDir],
    });
  });

  hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, cards: [], runs: [], lines: [] }));
  for (const dir of [rootA, rootB]) {
    writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  }
  vpnService = createVpnServiceServer({ dataDir: vpnDataDir, pushDataDir });
  const relayOrigin = await listenHttpServer(vpnService.server);

  serverA = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-a',
    sourceKey: 'source-a',
    root: rootA,
    rulesFile: path.join(rootA, 'rules.json'),
    consoleName: '控制台甲',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  serverB = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-b',
    sourceKey: 'source-b',
    root: rootB,
    rulesFile: path.join(rootB, 'rules.json'),
    consoleName: '控制台乙',
    wifiPair: { allowLoopback: true, bindHost: '127.0.0.1' },
    appVpn: { lanBindHost: '127.0.0.1' },
  }, false);
  const [urlA, urlB] = await Promise.all([listen(serverA), listen(serverB)]);
  const headersFor = origin => ({ 'content-type': 'application/json', 'x-console-request': '1', origin });

  const [enA, enB] = await Promise.all([
    fetch(`${urlA}/api/devices/vpn`, { method: 'POST', headers: headersFor(urlA), body: JSON.stringify({ enabled: true, relayOrigin }) }).then(r => r.json()),
    fetch(`${urlB}/api/devices/vpn`, { method: 'POST', headers: headersFor(urlB), body: JSON.stringify({ enabled: true, relayOrigin }) }).then(r => r.json()),
  ]);
  assert.notEqual(enA.vpn.peerId, enB.vpn.peerId, '两台同中转控制台必须持有独立 peerId');

  const wifiGenA = await fetch(`${urlA}/api/devices/bindings`, { method: 'POST', headers: headersFor(urlA), body: JSON.stringify({ mode: 'wifi' }) }).then(r => r.json());
  const remoteGenB = await fetch(`${urlB}/api/devices/bindings`, { method: 'POST', headers: headersFor(urlB), body: JSON.stringify({ mode: 'remote' }) }).then(r => r.json());

  clientBridge = createVpnClientBridge({ dir: clientDir });
  const boundA = await clientBridge.pairWithSixDigitCode({
    host: '127.0.0.1',
    tcpPort: wifiGenA.wifiPair.tcpPort,
    pairCode: wifiGenA.pairCode,
    name: '共享设备（甲）',
    platform: 'Android',
  });
  const boundB = await clientBridge.bindWithOfficialCode({
    bindCode: remoteGenB.qrPayload,
    name: '共享设备（乙）',
    platform: 'Android',
  });
  assert.equal(boundA.consoleId, consoleIdForPeer(enA.vpn.peerId));
  assert.equal(boundB.consoleId, consoleIdForPeer(enB.vpn.peerId));
  assert.notEqual(boundA.consoleId, boundB.consoleId);

  // 强制两台都经同一官方中转转发，验证按 peerId 严格隔离
  clientBridge.setDirectBlockedForTest(boundA.consoleId, true);
  clientBridge.setDirectBlockedForTest(boundB.consoleId, true);
  const metaA = { consoleId: boundA.consoleId, peerId: boundA.peerId, hostPubKeyFp: boundA.hostPubKeyFp, lanOrigin: null, vpnRoute: relayOrigin, vpnTicket: boundA.vpnTicket };
  const metaB = { consoleId: boundB.consoleId, peerId: boundB.peerId, hostPubKeyFp: boundB.hostPubKeyFp, lanOrigin: null, vpnRoute: relayOrigin, vpnTicket: boundB.vpnTicket };

  const [sessA, sessB, crossRes] = await Promise.all([
    clientBridge.fetchForConsole(metaA, '/api/mobile/session', { headers: { 'x-device-token': boundA.deviceToken, 'x-console-request': '1' } }),
    clientBridge.fetchForConsole(metaB, '/api/mobile/session', { headers: { 'x-device-token': boundB.deviceToken, 'x-console-request': '1' } }),
    clientBridge.fetchForConsole(metaB, '/api/mobile/session', { headers: { 'x-device-token': boundA.deviceToken, 'x-console-request': '1' } }),
  ]);
  assert.equal(sessA.status, 200);
  assert.equal((await sessA.json()).consoleName, '控制台甲');
  assert.equal(sessB.status, 200);
  assert.equal((await sessB.json()).consoleName, '控制台乙');
  assert.equal(crossRes.status, 401, '甲控制台凭证不得访问同中转的乙控制台');

  // 撤销甲控制台设备：甲在 1 秒内失效，乙在同中转下继续 200
  const t0 = Date.now();
  const revokeA = await fetch(`${urlA}/api/devices/${encodeURIComponent(boundA.device.id)}/revoke`, { method: 'POST', headers: headersFor(urlA), body: '{}' });
  assert.equal(revokeA.status, 200);
  const [afterA, afterB] = await Promise.all([
    clientBridge.fetchForConsole(metaA, '/api/mobile/session', { headers: { 'x-device-token': boundA.deviceToken, 'x-console-request': '1' } }),
    clientBridge.fetchForConsole(metaB, '/api/mobile/session', { headers: { 'x-device-token': boundB.deviceToken, 'x-console-request': '1' } }),
  ]);
  assert.ok(Date.now() - t0 < 1000, '单台撤销断流应在 1 秒内生效');
  assert.ok([401, 403].includes(afterA.status), `甲撤销后必须失效（实际 ${afterA.status}）`);
  assert.equal(afterB.status, 200, '同中转乙控制台不得受甲撤销影响');
  assert.equal((await afterB.json()).consoleName, '控制台乙');
});
