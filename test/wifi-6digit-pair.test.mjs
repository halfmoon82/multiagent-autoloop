import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import dgram from 'node:dgram';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createDeviceStore,
  DeviceAuthError,
  BINDING_TTL_MS,
  consoleIdForPeer,
  parseBindPayload,
} from '../src/device-auth.mjs';
import {
  createWifiPairManager,
  discoverWifiPairServer,
  exchangeWifiPairCode,
  isSameSubnetLanPeer,
} from '../src/wifi-pair.mjs';

function makeFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'wifi-6digit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-17T04:00:00.000Z');
  const store = createDeviceStore({
    file: path.join(root, 'device-auth.json'),
    now: () => new Date(clock),
  });
  return {
    root,
    file: path.join(root, 'device-auth.json'),
    store,
    now: () => new Date(clock),
    advance: ms => { clock += ms; },
  };
}

// TCP 抓包代理：原样转发客户端 <-> 配对服务端全部字节并记录线上原始抓包，验证零明文 token 与零明文 6 位码。
async function startWireTapProxy(t, targetPort) {
  const capturedChunks = [];
  const proxy = net.createServer(clientSock => {
    const upstream = net.connect(targetPort, '127.0.0.1');
    clientSock.on('data', chunk => {
      capturedChunks.push(Buffer.from(chunk));
      upstream.write(chunk);
    });
    upstream.on('data', chunk => {
      capturedChunks.push(Buffer.from(chunk));
      clientSock.write(chunk);
    });
    clientSock.on('end', () => upstream.end());
    upstream.on('end', () => clientSock.end());
    clientSock.on('error', () => upstream.destroy());
    upstream.on('error', () => clientSock.destroy());
  });
  await new Promise((resolve, reject) => {
    proxy.once('error', reject);
    proxy.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise(resolve => proxy.close(() => resolve())));
  return {
    port: proxy.address().port,
    rawAscii: () => Buffer.concat(capturedChunks).toString('utf8'),
    rawHex: () => Buffer.concat(capturedChunks).toString('hex'),
  };
}

test('createBinding 10 分钟有效并派生同源三码（二维码载荷、完整备用串、仅存内存的 6 位 CSPRNG 对位码）', t => {
  assert.equal(BINDING_TTL_MS, 10 * 60 * 1000);
  const { store, file } = makeFixture(t);

  // 官方通道模式
  const official = store.createBinding('admin', {
    vpn: {
      route: 'https://vpn.nomoto.example.cn',
      peerId: 'peer_112233445566778899aabbcc',
      fp: 'deadbeefcafebabe0011223344556677',
    },
  });
  assert.match(official.pairCode, /^\d{6}$/);
  assert.equal(
    official.backupCode,
    `autoloop://bind?route=${encodeURIComponent('https://vpn.nomoto.example.cn')}&peer=peer_112233445566778899aabbcc&fp=deadbeefcafebabe0011223344556677&token=${official.token}`,
  );
  assert.equal(official.qrPayload, official.backupCode);
  const parsedOfficial = parseBindPayload(official.backupCode);
  assert.equal(parsedOfficial.route, 'https://vpn.nomoto.example.cn');
  assert.equal(parsedOfficial.peerId, 'peer_112233445566778899aabbcc');
  assert.equal(parsedOfficial.fp, 'deadbeefcafebabe0011223344556677');
  assert.equal(parsedOfficial.token, official.token);

  // 自有域名模式保持 https://<host>/mobile/#bind=<64hex>
  const domainBind = store.createBinding('admin', { origin: 'https://my.console.example' });
  assert.equal(domainBind.qrPayload, `https://my.console.example/mobile/#bind=${domainBind.token}`);
  assert.equal(domainBind.backupCode, `https://my.console.example/mobile/#bind=${domainBind.token}`);
  assert.match(domainBind.pairCode, /^\d{6}$/);

  // 磁盘文件与审计绝不落盘明文 token 或 6 位 pairCode
  const disk = readFileSync(file, 'utf8');
  assert.equal(disk.includes(official.token), false);
  assert.equal(disk.includes('pairCode'), false);
});

test('10 分钟配对窗口开关端口严格归零：未开启时为 0，开启后响应发现，到期/手动关闭立即归零', async t => {
  const { store, now } = makeFixture(t);
  const manager = createWifiPairManager({
    deviceAuth: store,
    now,
    allowLoopback: true,
    bindHost: '127.0.0.1',
  });
  t.after(() => manager.closeWindow());

  // 未显式开启配对窗口前，监听端口数严格为 0
  assert.equal(manager.activePortCount(), 0);
  assert.equal(manager.getStatus().active, false);

  const binding = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId: 'peer_abc123', fp: 'fp_abc123' },
  });
  const win = await manager.openWindow({
    bindingId: binding.bindingId,
    consoleName: '书房 Mac mini',
    peerId: 'peer_abc123',
    hostPubKeyFp: 'fp_abc123',
    lanOrigin: 'http://192.168.1.10:51900',
    vpnRoute: 'https://vpn.nomoto.example.cn',
    ttlMs: 120, // 短窗口验证到期自动归零端口
  });
  assert.equal(manager.activePortCount(), 2, '活跃窗口期间临时开启 TCP 配对端口 + UDP 发现端口');
  assert.ok(win.tcpPort > 0 && win.udpPort > 0);

  // UDP 同子网发现应答成功且不泄露 token 或 6 位码
  const discovered = await discoverWifiPairServer({
    host: '127.0.0.1',
    udpPort: win.udpPort,
    timeoutMs: 500,
  });
  assert.equal(discovered.peerId, 'peer_abc123');
  assert.equal(discovered.tcpPort, win.tcpPort);
  assert.equal(JSON.stringify(discovered).includes(binding.token), false);
  assert.equal(JSON.stringify(discovered).includes(binding.pairCode), false);

  // 等待窗口到期自动 close 归零端口
  await new Promise(r => setTimeout(r, 180));
  assert.equal(manager.activePortCount(), 0, '窗口到期后所有临时监听端口必须立即归零');
  assert.equal(manager.getStatus().active, false);

  // 若开启窗口时 UDP 端口冲突绑定失败，已绑定的 TCP 端口也必须立即回滚关闭，绝不泄漏残留监听端口
  const occupiedUdp = dgram.createSocket('udp4');
  await new Promise((resolve, reject) => {
    occupiedUdp.once('error', reject);
    occupiedUdp.bind(0, '127.0.0.1', resolve);
  });
  t.after(() => { try { occupiedUdp.close(); } catch { /* ignore */ } });
  const occupiedPort = occupiedUdp.address().port;

  const binding2 = store.createBinding('admin');
  let capturedTcpPort = 0;
  const probeTcp = net.createServer();
  t.after(() => { try { probeTcp.close(); } catch { /* ignore */ } });
  await new Promise(r => probeTcp.listen(0, '127.0.0.1', r));
  capturedTcpPort = probeTcp.address().port;
  await new Promise(r => probeTcp.close(r));

  await assert.rejects(
    () => manager.openWindow({
      bindingId: binding2.bindingId,
      tcpPort: capturedTcpPort,
      udpPort: occupiedPort,
    }),
  );
  assert.equal(manager.activePortCount(), 0);
  // 验证刚才占过的 capturedTcpPort 已真实释放可立即重绑
  const verifyFreed = net.createServer();
  await new Promise((resolve, reject) => {
    verifyFreed.once('error', reject);
    verifyFreed.listen(capturedTcpPort, '127.0.0.1', resolve);
  });
  await new Promise(r => verifyFreed.close(r));
});

test('非私网源 IP 与跨子网私网 IP 直接丢弃/拒绝，仅同子网私网 IP 放行', async t => {
  const fakeInterfaces = () => ({
    en0: [{ address: '192.168.31.18', netmask: '255.255.255.0', family: 'IPv4', internal: false }],
  });

  // 纯函数严苛校验：公网 IP、CGNAT IP、跨子网私网 IP 一律拒绝，仅同子网 192.168.31.0/24 放行
  assert.equal(isSameSubnetLanPeer('203.0.113.9', fakeInterfaces()), false);
  assert.equal(isSameSubnetLanPeer('8.8.8.8', fakeInterfaces()), false);
  assert.equal(isSameSubnetLanPeer('100.64.0.8', fakeInterfaces()), false);
  assert.equal(isSameSubnetLanPeer('10.0.0.5', fakeInterfaces()), false);
  assert.equal(isSameSubnetLanPeer('192.168.32.5', fakeInterfaces()), false);
  assert.equal(isSameSubnetLanPeer('192.168.31.99', fakeInterfaces()), true);
  assert.equal(isSameSubnetLanPeer('::ffff:192.168.31.42', fakeInterfaces()), true);

  // 真实 socket 校验：当 allowLoopback=false 且网卡仅有 192.168.31.0/24 时，来自 127.0.0.1（非同子网私网）的 UDP 探测直接丢弃、HTTP 配对直接 403
  const { store, now } = makeFixture(t);
  const manager = createWifiPairManager({
    deviceAuth: store,
    now,
    getNetworkInterfaces: fakeInterfaces,
    allowLoopback: false,
    bindHost: '127.0.0.1',
  });
  t.after(() => manager.closeWindow());

  const binding = store.createBinding('admin');
  const win = await manager.openWindow({
    bindingId: binding.bindingId,
    peerId: 'peer_subnet_guard',
    hostPubKeyFp: 'fp_guard',
    lanOrigin: 'http://192.168.31.18:51900',
    vpnRoute: 'https://vpn.nomoto.example.cn',
  });

  // UDP 发现直接丢弃，超时无任何响应包
  await assert.rejects(
    () => discoverWifiPairServer({ host: '127.0.0.1', udpPort: win.udpPort, timeoutMs: 180 }),
    /超时|timeout/i,
  );

  // HTTP 配对接口直接返回 403
  const res = await fetch(`http://127.0.0.1:${win.tcpPort}/pair/discover`);
  assert.equal(res.status, 403);
});

test('X25519 + 6 位码 HKDF-SHA256 / AES-256-GCM 加密信封交付内外网完整凭证，线上抓包零明文 token 与零明文对位码，兑换后端口立即归零', async t => {
  const { store, now } = makeFixture(t);
  const manager = createWifiPairManager({
    deviceAuth: store,
    now,
    allowLoopback: true,
    bindHost: '127.0.0.1',
  });
  t.after(() => manager.closeWindow());

  const peerId = 'peer_a1b2c3d4e5f60718293a4b5c';
  const binding = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId, fp: 'fp_1234567890abcdef' },
  });
  const win = await manager.openWindow({
    bindingId: binding.bindingId,
    consoleName: '办公室主机',
    peerId,
    hostPubKeyFp: 'fp_1234567890abcdef',
    lanOrigin: 'http://192.168.1.88:50999',
    vpnRoute: 'https://vpn.nomoto.example.cn',
  });

  const tap = await startWireTapProxy(t, win.tcpPort);
  const result = await exchangeWifiPairCode({
    host: '127.0.0.1',
    tcpPort: tap.port,
    pairCode: binding.pairCode,
    name: '华为 Pura 70 Ultra',
    platform: 'Android',
    deviceInstallId: 'inst_pura70',
  });

  assert.match(result.deviceToken, /^[0-9a-f]{64}$/);
  assert.equal(result.consoleId, consoleIdForPeer(peerId));
  assert.equal(result.peerId, peerId);
  assert.equal(result.lanOrigin, 'http://192.168.1.88:50999');
  assert.equal(result.vpnRoute, 'https://vpn.nomoto.example.cn');
  assert.equal(store.isAuthorizedToken(result.deviceToken), true);

  // 抓包验证：TCP 全量明文与十六进制载荷中绝不包含 deviceToken、绑定 token 或 6 位 pairCode
  const rawAscii = tap.rawAscii();
  const rawHex = tap.rawHex();
  assert.equal(rawAscii.includes(result.deviceToken), false, '线上抓包严禁出现明文 deviceToken');
  assert.equal(rawHex.includes(Buffer.from(result.deviceToken, 'utf8').toString('hex')), false);
  assert.equal(rawHex.includes( result.deviceToken ), false, '即使是原始二进制字节也不得含裸 token');
  assert.equal(rawAscii.includes(binding.token), false, '线上抓包严禁出现绑定 token');
  assert.equal(rawAscii.includes(`"pairCode"`), false);

  // 兑换成功后配对窗口端口立即关闭归零，且同源二维码与备用串并发兑换均返回 409 BINDING_ALREADY_USED
  assert.equal(manager.activePortCount(), 0, '兑换成功后配对端口必须立即归零');
  assert.throws(
    () => store.consumeBinding({ qrPayload: binding.qrPayload, name: '第二台设备', platform: 'macOS' }),
    err => err instanceof DeviceAuthError && err.status === 409 && err.code === 'BINDING_ALREADY_USED',
  );
  assert.throws(
    () => store.consumeBinding({ backupCode: binding.backupCode, name: '第三台设备', platform: 'iOS' }),
    err => err instanceof DeviceAuthError && err.status === 409 && err.code === 'BINDING_ALREADY_USED',
  );
});

test('6 位对位码连续输错第 3 次立即销毁整个 bindingId、记 pair.denied 审计、归零端口，且原二维码与备用码同步失效', async t => {
  const { store, now } = makeFixture(t);
  const manager = createWifiPairManager({
    deviceAuth: store,
    now,
    allowLoopback: true,
    bindHost: '127.0.0.1',
  });
  t.after(() => manager.closeWindow());

  const binding = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId: 'peer_3strike', fp: 'fp_3strike' },
  });
  const wrongCode = binding.pairCode === '999999' ? '000000' : '999999';
  const win = await manager.openWindow({
    bindingId: binding.bindingId,
    peerId: 'peer_3strike',
    hostPubKeyFp: 'fp_3strike',
    lanOrigin: 'http://192.168.1.88:50999',
    vpnRoute: 'https://vpn.nomoto.example.cn',
  });

  // 第 1、2 次错误：返回 401，窗口仍存活
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(
      () => exchangeWifiPairCode({
        host: '127.0.0.1',
        tcpPort: win.tcpPort,
        pairCode: wrongCode,
        name: '爆破端',
        platform: 'Android',
      }),
      err => err.status === 401 && err.code === 'PAIR_CODE_INVALID',
    );
    assert.equal(manager.activePortCount(), 2, `第 ${attempt} 次错误后窗口尚未作废`);
  }

  // 第 3 次错误：立即作废整个 bindingId、写 pair.denied 审计并关闭全部配对端口
  await assert.rejects(
    () => exchangeWifiPairCode({
      host: '127.0.0.1',
      tcpPort: win.tcpPort,
      pairCode: wrongCode,
      name: '爆破端',
      platform: 'Android',
    }),
    err => err.status === 403 && err.code === 'BINDING_DESTROYED',
  );
  assert.equal(manager.activePortCount(), 0, '连错满 3 次必须立即关闭配对监听端口归零');

  const deniedAudit = store.listAudit().find(item => item.action === 'pair.denied' && item.bindingId === binding.bindingId);
  assert.ok(deniedAudit, '必须写入 pair.denied 审计');
  assert.equal(deniedAudit.result, 'denied');

  // 原二维码与完整备用码同步彻底失效（无论走 consumeBinding 还是旧 bindDevice 均拒绝）
  assert.throws(
    () => store.consumeBinding({ qrPayload: binding.qrPayload, name: '合法手机', platform: 'Android' }),
    err => err instanceof DeviceAuthError && err.code === 'BINDING_DESTROYED',
  );
  assert.throws(
    () => store.consumeBinding({ backupCode: binding.backupCode, name: '无相机平板', platform: 'Windows' }),
    err => err instanceof DeviceAuthError && err.code === 'BINDING_DESTROYED',
  );
  assert.throws(
    () => store.bindDevice({ token: binding.token, name: '旧入口', platform: 'Android' }),
    err => err instanceof DeviceAuthError && err.code === 'BINDING_DESTROYED',
  );
});

test('三码单次原子消费：二维码、备用绑定串、6 位对位码任一成功，其余两路并发兑换一律返回 409 BINDING_ALREADY_USED', async t => {
  const { store, now } = makeFixture(t);

  for (const winner of ['qr', 'backup', 'pair']) {
    const manager = createWifiPairManager({
      deviceAuth: store,
      now,
      allowLoopback: true,
      bindHost: '127.0.0.1',
    });
    const binding = store.createBinding('admin', {
      vpn: { route: 'https://vpn.nomoto.example.cn', peerId: `peer_${winner}`, fp: `fp_${winner}` },
    });
    const win = await manager.openWindow({
      bindingId: binding.bindingId,
      peerId: `peer_${winner}`,
      hostPubKeyFp: `fp_${winner}`,
      lanOrigin: 'http://192.168.1.50:50900',
      vpnRoute: 'https://vpn.nomoto.example.cn',
    });

    let winnerResult;
    if (winner === 'pair') {
      // 先预取两个并发局域网握手挑战，模拟两台同 Wi-Fi 设备同时点连接 + 扫码 + 粘贴并发抢兑同一 bindingId
      const c1 = await (await fetch(`http://127.0.0.1:${win.tcpPort}/pair/discover`)).json();
      winnerResult = await exchangeWifiPairCode({
        host: '127.0.0.1',
        tcpPort: win.tcpPort,
        pairCode: binding.pairCode,
        name: 'WiFi设备',
        platform: 'Android',
        challenge: c1,
      });
    } else if (winner === 'qr') {
      winnerResult = store.consumeBinding({ qrPayload: binding.qrPayload, name: '扫码设备', platform: 'Android' });
    } else {
      winnerResult = store.consumeBinding({ backupCode: binding.backupCode, name: '粘贴设备', platform: 'macOS' });
    }
    assert.match(winnerResult.deviceToken, /^[0-9a-f]{64}$/);
    assert.equal(manager.activePortCount(), 0, '任一入口消费后配对端口立即归零');

    const followUps = await Promise.allSettled([
      Promise.resolve().then(() => store.consumeBinding({ qrPayload: binding.qrPayload, name: '并发扫码', platform: 'iOS' })),
      Promise.resolve().then(() => store.consumeBinding({ backupCode: binding.backupCode, name: '并发粘贴', platform: 'Windows' })),
      Promise.resolve().then(() => store.consumeLanPairBinding(binding.bindingId, { name: '并发对位码', platform: 'Android' })),
    ]);

    assert.equal(followUps.every(item => item.status === 'rejected'), true, '其余三路并发二次兑换必须全部失败');
    for (const r of followUps) {
      assert.equal(r.reason.status, 409);
      assert.equal(r.reason.code, 'BINDING_ALREADY_USED');
    }
  }

  // 双客户端同刻在局域网 TCP 通道上并发提交 6 位码抢兑同一 bindingId：1 个 200 成功、另 1 个精确返回 409 BINDING_ALREADY_USED
  const raceMgr = createWifiPairManager({
    deviceAuth: store,
    now,
    allowLoopback: true,
    bindHost: '127.0.0.1',
  });
  t.after(() => raceMgr.closeWindow());
  const raceBind = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId: 'peer_tcp_race', fp: 'fp_tcp_race' },
  });
  const raceWin = await raceMgr.openWindow({
    bindingId: raceBind.bindingId,
    peerId: 'peer_tcp_race',
    hostPubKeyFp: 'fp_tcp_race',
    lanOrigin: 'http://192.168.1.50:50900',
    vpnRoute: 'https://vpn.nomoto.example.cn',
  });
  const [chA, chB] = await Promise.all([
    fetch(`http://127.0.0.1:${raceWin.tcpPort}/pair/discover`).then(r => r.json()),
    fetch(`http://127.0.0.1:${raceWin.tcpPort}/pair/discover`).then(r => r.json()),
  ]);
  const tcpRace = await Promise.allSettled([
    exchangeWifiPairCode({ host: '127.0.0.1', tcpPort: raceWin.tcpPort, pairCode: raceBind.pairCode, name: '抢兑A', platform: 'Android', challenge: chA }),
    exchangeWifiPairCode({ host: '127.0.0.1', tcpPort: raceWin.tcpPort, pairCode: raceBind.pairCode, name: '抢兑B', platform: 'macOS', challenge: chB }),
  ]);
  assert.equal(tcpRace.filter(x => x.status === 'fulfilled').length, 1);
  const loser = tcpRace.find(x => x.status === 'rejected');
  assert.equal(loser.reason.status, 409);
  assert.equal(loser.reason.code, 'BINDING_ALREADY_USED');
  assert.equal(raceMgr.activePortCount(), 0);

  // 先经裸 token（扫码端拆出 #bind=<64hex>）消费后，再用完整备用串 URI 走 bindDevice 二次兑换同样返回 409 BINDING_ALREADY_USED
  const mixedBind = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId: 'peer_mixed', fp: 'fp_mixed' },
  });
  store.bindDevice({ token: mixedBind.token, name: '先扫码端', platform: 'Android' });
  assert.throws(
    () => store.bindDevice({ token: mixedBind.backupCode, name: '后粘贴端', platform: 'macOS' }),
    err => err instanceof DeviceAuthError && err.status === 409 && err.code === 'BINDING_ALREADY_USED',
  );
});

test('高并发抢兑与扫码并发消费下，败方在途连接稳定返回 409 BINDING_ALREADY_USED 而非 ECONNRESET，排空后端口真实关闭', async t => {
  const { store, now } = makeFixture(t);
  const manager = createWifiPairManager({
    deviceAuth: store,
    now,
    allowLoopback: true,
    bindHost: '127.0.0.1',
  });
  t.after(() => manager.closeWindow());

  const openRaceWindow = async tag => {
    const binding = store.createBinding('admin', {
      vpn: { route: 'https://vpn.nomoto.example.cn', peerId: `peer_${tag}`, fp: `fp_${tag}` },
    });
    const win = await manager.openWindow({
      bindingId: binding.bindingId,
      peerId: `peer_${tag}`,
      hostPubKeyFp: `fp_${tag}`,
      lanOrigin: 'http://192.168.1.50:50900',
      vpnRoute: 'https://vpn.nomoto.example.cn',
    });
    const base = `http://127.0.0.1:${win.tcpPort}`;
    const challenges = await Promise.all(
      Array.from({ length: 8 }, () => fetch(`${base}/pair/discover`).then(r => r.json())),
    );
    return { binding, win, challenges };
  };

  const assertSingleWinnerWith409Losers = settled => {
    assert.equal(settled.filter(x => x.status === 'fulfilled').length, 1, '并发抢兑必须且只能有 1 个成功');
    const losers = settled.filter(x => x.status === 'rejected');
    assert.equal(losers.length, settled.length - 1);
    for (const loser of losers) {
      assert.equal(loser.reason.status, 409, `败方必须返回明确 HTTP 状态而非连接错误: ${loser.reason.cause?.code || loser.reason.message}`);
      assert.equal(loser.reason.code, 'BINDING_ALREADY_USED');
    }
    assert.equal(manager.activePortCount(), 0, '任一胜方产生后逻辑端口必须立即归零');
  };

  // 1) 8 路并发局域网对位码抢兑同一 bindingId：多轮覆盖高负载下监听 socket 关闭与 TCP accept 队列的竞争
  for (let round = 0; round < 4; round++) {
    const { binding, win, challenges } = await openRaceWindow(`lan_race_${round}`);
    const settled = await Promise.allSettled(
      challenges.map((challenge, idx) => exchangeWifiPairCode({
        host: '127.0.0.1',
        tcpPort: win.tcpPort,
        pairCode: binding.pairCode,
        name: `并发对位设备${idx}`,
        platform: 'Android',
        challenge,
      })),
    );
    assertSingleWinnerWith409Losers(settled);
  }

  // 2) 扫码端与 8 路并发局域网对位码同时抢兑：扫码路径在请求头解析前（inFlightResponses=0）消费 binding 时，
  //    已在途的 TCP 连接也不得被 closeAllConnections 重置，必须收到明确 409
  for (let round = 0; round < 4; round++) {
    const { binding, win, challenges } = await openRaceWindow(`qr_race_${round}`);
    const racers = challenges.map((challenge, idx) => exchangeWifiPairCode({
      host: '127.0.0.1',
      tcpPort: win.tcpPort,
      pairCode: binding.pairCode,
      name: `扫码并发对位${idx}`,
      platform: 'Android',
      challenge,
    }));
    const qrWinner = Promise.resolve().then(() =>
      store.consumeBinding({ qrPayload: binding.qrPayload, name: '扫码设备', platform: 'iOS' }));
    const settled = await Promise.allSettled([...racers, qrWinner]);
    assertSingleWinnerWith409Losers(settled);
  }

  // 3) 裸 TCP 连接已完成三次握手但尚未发出 HTTP 请求时被胜方消费：不得直接 RST；
  //    排空窗口结束后底层监听端口必须真实释放（重新连接被拒绝）
  const { binding, win } = await openRaceWindow('raw_tcp_race');
  const rawSock = net.createConnection({ host: '127.0.0.1', port: win.tcpPort });
  t.after(() => rawSock.destroy());
  await new Promise((resolve, reject) => {
    rawSock.once('connect', resolve);
    rawSock.once('error', reject);
  });
  store.consumeBinding({ qrPayload: binding.qrPayload, name: '抢先扫码', platform: 'Android' });
  const rawResponse = new Promise((resolve, reject) => {
    const chunks = [];
    rawSock.on('data', chunk => chunks.push(chunk));
    rawSock.once('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    rawSock.once('error', reject);
  });
  rawSock.write(
    'POST /pair/exchange HTTP/1.1\r\n'
    + `Host: 127.0.0.1:${win.tcpPort}\r\n`
    + 'content-type: application/json\r\n'
    + 'content-length: 2\r\n'
    + 'connection: close\r\n\r\n{}',
  );
  const rawText = await rawResponse;
  assert.match(rawText, /^HTTP\/1\.1 409 /);
  assert.match(rawText, /BINDING_ALREADY_USED/);

  await new Promise(resolve => setTimeout(resolve, 90));
  const probe = net.createConnection({ host: '127.0.0.1', port: win.tcpPort });
  await assert.rejects(
    new Promise((resolve, reject) => {
      probe.once('connect', resolve);
      probe.once('error', reject);
    }),
    err => err.code === 'ECONNREFUSED',
    '排空窗口结束后配对 TCP 端口必须真实关闭，不得残留监听',
  );
  probe.destroy();
});

test('公网绑定入口拒收 6 位对位码且不计错码：bindDevice/consumeBinding 连提 3 次错码后原二维码仍可绑定，明文正确码也拿不到设备令牌', async t => {
  const { store } = makeFixture(t);
  const binding = store.createBinding('admin', {
    vpn: { route: 'https://vpn.nomoto.example.cn', peerId: 'peer_public', fp: 'fp_public' },
  });
  const wrongCode = binding.pairCode === '000000' ? '111111' : '000000';
  for (let i = 0; i < 3; i++) {
    assert.throws(
      () => store.bindDevice({ pairCode: wrongCode, name: '攻击端', platform: 'Android' }),
      err => err instanceof DeviceAuthError && err.status === 400 && err.code === 'PAIR_CODE_LAN_ONLY',
    );
    assert.throws(
      () => store.consumeBinding({ bindingId: binding.bindingId, pairCode: wrongCode, name: '攻击端', platform: 'Android' }),
      err => err instanceof DeviceAuthError && err.status === 400 && err.code === 'PAIR_CODE_LAN_ONLY',
    );
  }
  assert.throws(
    () => store.bindDevice({ bindingId: binding.bindingId, pairCode: binding.pairCode, name: '明文正确码', platform: 'Android' }),
    err => err instanceof DeviceAuthError && err.code === 'PAIR_CODE_LAN_ONLY',
  );
  assert.equal(store.listAudit().some(item => item.action === 'pair.denied'), false, '公网入口不得计入错码');
  assert.ok(store.getActivePairSlot(binding.bindingId), '对位码槽位仍然存活');
  const bound = store.bindDevice({ qrPayload: binding.qrPayload, name: '合法手机', platform: 'Android' });
  assert.match(bound.deviceToken, /^[0-9a-f]{64}$/);
});

test('原生 discoverWifi：广播无回应时退到本网段单播探测，且只认协议合法回包', () => {
  const src = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/vpn/AutoLoopVpnBridge.java', import.meta.url), 'utf8');
  assert.match(src, /for \(int i = 1; i <= 254; i\+\+\)/, '缺少 /24 单播扫描回退');
  assert.match(src, /catch \(Exception broadcastFailed\)/, "广播发送失败也必须继续单播回退");
  assert.match(src, /catch \(Exception oneFailed\)/, "单个地址发送失败不得中止整段扫描");
  assert.match(src, /localIpv4Prefix\(\)/);
  assert.match(src, /getName\(\)\.startsWith\("wlan"\)/, "扫描网段必须取 Wi-Fi 网卡，不能取蜂窝网卡");
  assert.match(src, /"nomoto-wifi-pair-v1"\.equals\(parsed\.optString\("protocol"\)\)/, '回包必须校验协议字段');
});

test('原生配对：清单放开明文仅为私网 HTTP，且 Java 只接受私网 IPv4 字面量', () => {
  const add = readFileSync(new URL('../mobile/app/native/manifest-additions.xml', import.meta.url), 'utf8');
  assert.match(add, /<application android:usesCleartextTraffic="true">/);
  const src = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/vpn/AutoLoopVpnBridge.java', import.meta.url), 'utf8');
  assert.match(src, /!isPrivateIpv4Literal\(host\)/, '兑换前必须校验 host 是私网 IP');
  const main = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/MainActivity.java', import.meta.url), 'utf8');
  assert.match(main, /registerPlugin\(AutoLoopVpnBridge\.class\)/, 'AutoLoopVpnBridge 必须在 MainActivity 注册，否则 6 位码原生桥不存在');
});

test('原生 X25519：Java 手拼 SPKI 前缀与 Node 导出的 x25519 SPKI 前缀一致，且不再依赖系统 JCA 的 X25519', async () => {
  const { generateKeyPairSync } = await import('node:crypto');
  const der = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' });
  const src = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/vpn/AutoLoopVpnBridge.java', import.meta.url), 'utf8');
  const m = /X25519_SPKI_PREFIX = \{([^}]+)\}/.exec(src);
  assert.ok(m, '缺少 X25519_SPKI_PREFIX');
  const prefix = Buffer.from(m[1].split(',').map(x => Number(x.trim())));
  assert.equal(prefix.toString('hex'), der.subarray(0, 12).toString('hex'));
  assert.equal(der.length, 44);
  assert.doesNotMatch(src, /getInstance\("X25519"\)/, 'vivo 等机型系统 JCA 无 X25519，必须走 Tink');
});

test('原生安全存储键名正则必须接受 JS 实际生成的 con_<hex>:device-token（否则 vivo 上绑定成功也存不下凭证）', async () => {
  const { consoleTokenKey } = await import('../mobile/app/www/shell.mjs');
  const java = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/auth/AutoLoopSecureStorage.java', import.meta.url), 'utf8');
  const m = /TOKEN_KEY = Pattern\.compile\("(.+?)"\)/.exec(java);
  assert.ok(m, '缺少 TOKEN_KEY');
  const re = new RegExp(m[1].replace(/\\\\/g, '\\'));
  for (const key of [
    consoleTokenKey('https://relay.westatement.cn', 'peer_6367d304c7280770f729e375'),
    consoleTokenKey('https://192.168.50.214:60160'),
  ]) assert.ok(re.test(key), `原生键名正则拒绝了 ${key}`);
});

test('壳：已绑定 peerId 的局域网 http 端点可建客户端，无 peerId 的私网 http 仍被拒', async () => {
  const { createMobileClient } = await import('../mobile/app/www/shell.mjs');
  assert.doesNotThrow(() => createMobileClient({ base: 'http://192.168.50.214:54259', allowPrivateLanHttp: true }));
  assert.throws(() => createMobileClient({ base: 'http://192.168.50.214:54259' }), /HTTPS/);
  assert.throws(() => createMobileClient({ base: 'http://203.0.113.9', allowPrivateLanHttp: true }), /HTTPS/);
});
