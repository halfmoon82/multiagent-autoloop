import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  createVpnServiceServer,
  derivePeerIdFromPublicKey,
  derivePubKeyFingerprint,
  openRfc6455Client,
  MUX_FRAME,
  encodeMuxPacket,
} from '../src/server.mjs';
import {
  createDualRateLimiter,
  createStreamPacer,
  createTokenBucketLimiter,
} from '../src/rate-limit.mjs';

function makeTempDir(t, prefix = 'vpn-svc-') {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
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

function makeHostKeys() {
  const ed = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const x = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const peerId = derivePeerIdFromPublicKey(ed.publicKey);
  const hostPubKeyFp = derivePubKeyFingerprint(ed.publicKey);
  return { ed, x, peerId, hostPubKeyFp };
}

function signDeviceTicket(host, { deviceId, tokenHash, deviceInstallId, exp }) {
  const payload = Buffer.from(JSON.stringify({
    v: 1,
    peerId: host.peerId,
    deviceId,
    tokenHash,
    deviceInstallId,
    exp,
  }), 'utf8').toString('base64url');
  const sig = sign(null, Buffer.from(`nomoto-vpn-ticket-v1.${payload}`, 'utf8'), host.ed.privateKey).toString('base64url');
  return `v1.${payload}.${sig}`;
}

async function registerHost(baseUrl, host, directEndpoints = ['http://192.168.1.20:51234']) {
  const timestamp = Date.now();
  const message = `nomoto-vpn-register-v1\n${host.peerId}\n${host.x.publicKey}\n${timestamp}\n${JSON.stringify(directEndpoints)}`;
  const signature = sign(null, Buffer.from(message, 'utf8'), host.ed.privateKey).toString('base64url');
  const res = await fetch(`${baseUrl}/v1/hosts/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      peerId: host.peerId,
      signPublicKey: host.ed.publicKey,
      kxPublicKey: host.x.publicKey,
      directEndpoints,
      timestamp,
      signature,
    }),
  });
  return { status: res.status, body: await res.json() };
}

async function connectFakeHostTunnel(baseUrl, host, handler) {
  const timestamp = Date.now();
  const nonce = Math.random().toString(36).slice(2) + Date.now();
  const msg = `nomoto-vpn-tunnel-v1\n${host.peerId}\n${timestamp}\n${nonce}`;
  const signature = sign(null, Buffer.from(msg, 'utf8'), host.ed.privateKey).toString('base64url');
  const ws = await openRfc6455Client(`${baseUrl}/v1/tunnel/host`, {
    headers: {
      'x-vpn-peer-id': host.peerId,
      'x-vpn-timestamp': String(timestamp),
      'x-vpn-nonce': nonce,
      'x-vpn-signature': signature,
    },
  });
  const streams = new Map();
  ws.onMuxFrame(async frame => {
    if (frame.type === MUX_FRAME.STREAM_OPEN) {
      const meta = JSON.parse(frame.payload.toString('utf8'));
      streams.set(frame.streamId, { meta, chunks: [], aborted: false });
    } else if (frame.type === MUX_FRAME.STREAM_DATA) {
      const entry = streams.get(frame.streamId);
      if (entry) entry.chunks.push(frame.payload);
    } else if (frame.type === MUX_FRAME.STREAM_RST) {
      const entry = streams.get(frame.streamId);
      if (entry) {
        entry.aborted = true;
        entry.onAbort?.();
        streams.delete(frame.streamId);
      }
    } else if (frame.type === MUX_FRAME.STREAM_END) {
      const entry = streams.get(frame.streamId);
      if (!entry) return;
      const reqBody = Buffer.concat(entry.chunks);
      await handler({
        streamId: frame.streamId,
        meta: entry.meta,
        reqBody,
        isAborted: () => entry.aborted,
        onAbort: fn => { entry.onAbort = fn; },
        sendHeaders: (status, headers = {}) => {
          ws.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_HEADERS,
            frame.streamId,
            Buffer.from(JSON.stringify({ status, headers }), 'utf8'),
          ));
        },
        sendData: buf => {
          ws.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_DATA, frame.streamId, Buffer.isBuffer(buf) ? buf : Buffer.from(buf)));
        },
        sendEnd: () => {
          streams.delete(frame.streamId);
          ws.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, frame.streamId));
        },
      });
    }
  });
  return ws;
}

test('数据目录与 push-service 物理隔离：与 pushDataDir 相同目录时拒绝启动', t => {
  const shared = makeTempDir(t, 'shared-dir-');
  assert.throws(
    () => createVpnServiceServer({ dataDir: shared, pushDataDir: shared }),
    /物理隔离|隔离/,
  );
});

test('令牌桶双维度独立限流：单一异常 deviceInstallId 耗尽配额不影响同 peerId 下其他设备', () => {
  let clock = 1_000_000;
  const limiter = createDualRateLimiter({
    peer: { capacity: 10, refillPerSec: 5 },
    install: { capacity: 3, refillPerSec: 1 },
    now: () => clock,
  });
  for (let i = 0; i < 3; i++) {
    assert.equal(limiter.check({ peerId: 'peer_a', deviceInstallId: 'inst_noisy' }).allowed, true);
  }
  const blocked = limiter.check({ peerId: 'peer_a', deviceInstallId: 'inst_noisy' });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.scope, 'deviceInstallId');

  // 另一台正常设备完全不受影响
  const cleanDevice = limiter.check({ peerId: 'peer_a', deviceInstallId: 'inst_clean' });
  assert.equal(cleanDevice.allowed, true);

  // 时间推进 1 秒后令牌桶自动补充
  clock += 1000;
  assert.equal(limiter.check({ peerId: 'peer_a', deviceInstallId: 'inst_noisy' }).allowed, true);
});

test('控制台主机 Ed25519/X25519 身份注册、防伪造签名与设备鉴权牵线 + 多路复用并发中转', async t => {
  const dataDir = makeTempDir(t);
  const host = makeHostKeys();
  const attacker = makeHostKeys();
  const svc = createVpnServiceServer({ dataDir });
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));

  // 伪造 peerId（用他人密钥签名冒充 host.peerId）必须被 403/401 拒绝
  const forgedMsg = `nomoto-vpn-register-v1\n${host.peerId}\n${attacker.x.publicKey}\n${Date.now()}\n[]`;
  const forgedSig = sign(null, Buffer.from(forgedMsg, 'utf8'), attacker.ed.privateKey).toString('base64url');
  const forgedRes = await fetch(`${baseUrl}/v1/hosts/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      peerId: host.peerId,
      signPublicKey: attacker.ed.publicKey,
      kxPublicKey: attacker.x.publicKey,
      directEndpoints: [],
      timestamp: Date.now(),
      signature: forgedSig,
    }),
  });
  assert.equal(forgedRes.status, 403);

  // 合法注册成功
  const reg = await registerHost(baseUrl, host, ['http://192.168.50.10:52100']);
  assert.equal(reg.status, 200);
  assert.equal(reg.body.peerId, host.peerId);
  assert.equal(reg.body.hostPubKeyFp, host.hostPubKeyFp);

  // 建立主机 upgrade 多路复用隧道
  const tunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    stream.sendHeaders(200, { 'content-type': 'application/json' });
    stream.sendData(JSON.stringify({
      ok: true,
      echoPath: stream.meta.path,
      echoMethod: stream.meta.method,
      echoBody: stream.reqBody.toString('utf8'),
    }));
    stream.sendEnd();
  });
  t.after(() => tunnel.close());

  const tokenHash = createHash('sha256').update('a'.repeat(64)).digest('hex');
  const ticket = signDeviceTicket(host, {
    deviceId: 'dev_1',
    tokenHash,
    deviceInstallId: 'install_phone_01',
    exp: Date.now() + 60_000,
  });

  // 非法票据（篡改签名 / 错 peerFp / 过期票据）一律 401 拒绝
  const badTicketRes = await fetch(`${baseUrl}/v1/peers/${host.peerId}/rendezvous`, {
    headers: {
      'x-device-install-id': 'install_phone_01',
      'x-vpn-ticket': `${ticket}tampered`,
    },
  });
  assert.equal(badTicketRes.status, 401);

  const expiredTicket = signDeviceTicket(host, {
    deviceId: 'dev_1',
    tokenHash,
    deviceInstallId: 'install_phone_01',
    exp: Date.now() - 1000,
  });
  const expiredRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: {
      'x-device-install-id': 'install_phone_01',
      'x-vpn-ticket': expiredTicket,
    },
  });
  assert.equal(expiredRes.status, 401);

  // 合法设备牵线（rendezvous）返回在线态、主机 X25519 公钥与直连候选
  const rdv = await fetch(`${baseUrl}/v1/peers/${host.peerId}/rendezvous`, {
    headers: {
      'x-device-install-id': 'install_phone_01',
      'x-vpn-ticket': ticket,
    },
  });
  assert.equal(rdv.status, 200);
  const rdvBody = await rdv.json();
  assert.equal(rdvBody.online, true);
  assert.equal(rdvBody.hostPubKeyFp, host.hostPubKeyFp);
  assert.deepEqual(rdvBody.directEndpoints, ['http://192.168.50.10:52100']);

  // 非 /api/mobile/* 路径在中转边缘直接 403 拦截
  const adminAttempt = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/devices`, {
    headers: {
      'x-device-install-id': 'install_phone_01',
      'x-vpn-ticket': ticket,
    },
  });
  assert.equal(adminAttempt.status, 403);

  // 同一条 upgrade 连接上并发多路复用 6 个流，互不串包
  const concurrent = await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/cards/${idx + 1}/answer`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-install-id': 'install_phone_01',
          'x-vpn-ticket': ticket,
          'x-device-token': 'a'.repeat(64),
        },
        body: JSON.stringify({ seq: idx }),
      }).then(async r => ({ status: r.status, json: await r.json() })),
    ),
  );
  for (let idx = 0; idx < 6; idx++) {
    assert.equal(concurrent[idx].status, 200);
    assert.equal(concurrent[idx].json.echoPath, `/api/mobile/cards/${idx + 1}/answer`);
    assert.deepEqual(JSON.parse(concurrent[idx].json.echoBody), { seq: idx });
  }
});

test('streams for one install share a pacing budget while retaining per-stream free windows', async () => {
  const state = { nextAvailableAt: 0, tail: Promise.resolve() };
  const makePacer = () => createStreamPacer({ pathname: '/api/mobile/a/download', maxBytesPerSec: 1024, chunkBytes: 1024, state });
  const startedAt = Date.now();
  await Promise.all([0, 1].map(fill => makePacer().deliver(Buffer.alloc(2048, fill), async () => {})));
  assert.ok(Date.now() - startedAt >= 1800, 'each stream keeps its 1KB free first chunk and queues the remaining 2KB at the shared 1KB/s pace');
});

test('small stream chunks accumulate pacing debt instead of bypassing the configured rate', async () => {
  const state = { nextAvailableAt: 0, tail: Promise.resolve() };
  const pacer = createStreamPacer({ pathname: '/api/mobile/a/download', maxBytesPerSec: 512 * 1024, chunkBytes: 1024, state });
  const payload = Buffer.alloc(128 * 1024);
  let delivered = 0;
  const startedAt = Date.now();
  await pacer.deliver(payload, async chunk => { delivered += chunk.length; });
  assert.equal(delivered, payload.length);
  assert.ok(Date.now() - startedAt >= 220, '128KB split into 1KB chunks at 512KB/s must not stream essentially instantly');
});

test('pacer preserves bytes across a non-aligned free-window boundary and releases cancelled reservations', async () => {
  const state = { nextAvailableAt: 0, tail: Promise.resolve() };
  const payload = Buffer.from('abcdefgh');
  const output = [];
  const pacer = createStreamPacer({ pathname: '/api/mobile/large', thresholdBytes: 3, maxBytesPerSec: 1024, chunkBytes: 4, state });
  await pacer.deliver(payload, async chunk => output.push(Buffer.from(chunk)));
  assert.deepEqual(Buffer.concat(output), payload);

  const cancelledState = { nextAvailableAt: 0, tail: Promise.resolve() };
  const slow = createStreamPacer({ pathname: '/api/mobile/a/download', maxBytesPerSec: 1024, chunkBytes: 1024, state: cancelledState });
  const controller = new AbortController();
  const pending = slow.deliver(Buffer.alloc(2048), async () => {}, controller.signal);
  await new Promise(resolve => setTimeout(resolve, 30));
  controller.abort();
  const afterCancel = createStreamPacer({ pathname: '/api/mobile/a/download', maxBytesPerSec: 1024, chunkBytes: 1024, state: cancelledState });
  const resumedAt = Date.now();
  await afterCancel.deliver(Buffer.alloc(2048), async () => {});
  assert.ok(Date.now() - resumedAt < 1500, 'cancelled pacing must not hold later queued streams');
});

test('client disconnect while an HTTP paced stream is backpressured releases the device queue', async t => {
  const host = makeHostKeys();
  const svc = createVpnServiceServer({ maxRelayBytesPerSec: 64 * 1024 * 1024 });
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));
  await registerHost(baseUrl, host, []);
  let bulkStartedResolve;
  const bulkStarted = new Promise(resolve => { bulkStartedResolve = resolve; });
  const tunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    if (stream.meta.path.endsWith('/download')) {
      stream.sendHeaders(200, { 'content-type': 'application/octet-stream' });
      const chunk = Buffer.alloc(64 * 1024, 0x61);
      for (let i = 0; i < 256; i += 1) {
        if (stream.isAborted()) return;
        stream.sendData(chunk);
      }
      stream.sendEnd();
      bulkStartedResolve();
      return;
    }
    stream.sendHeaders(200, { 'content-type': 'application/json' });
    stream.sendData('{"ok":true}');
    stream.sendEnd();
  });
  t.after(() => tunnel.close());
  const installId = 'inst_backpressure';
  const token = 'b'.repeat(64);
  const ticket = signDeviceTicket(host, {
    deviceId: 'dev_backpressure',
    tokenHash: createHash('sha256').update(token).digest('hex'),
    deviceInstallId: installId,
    exp: Date.now() + 60_000,
  });
  const headers = { 'x-device-install-id': installId, 'x-vpn-ticket': ticket, 'x-device-token': token };
  let closeClient;
  const firstClosed = new Promise(resolve => { closeClient = resolve; });
  const req = http.get(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/sessions/s1/download`, { headers }, res => {
    res.pause();
    res.once('close', closeClient);
  });
  req.once('error', () => {});
  await bulkStarted;
  await new Promise(resolve => setTimeout(resolve, 250));
  req.destroy();
  await Promise.race([firstClosed, new Promise((_, reject) => setTimeout(() => reject(new Error('backpressured client did not close')), 2000))]);

  const fastTunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    stream.sendHeaders(200, { 'content-type': 'application/json' });
    stream.sendData('{"ok":true}');
    stream.sendEnd();
  });
  t.after(() => fastTunnel.close());
  let timeout;
  try {
    const second = await Promise.race([
      fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, { headers }),
      new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('shared device pacing queue stayed blocked')), 2500); }),
    ]);
    assert.equal(second.status, 200, 'a closed HTTP response must not leave the shared per-device pacing queue pending');
    assert.deepEqual(await second.json(), { ok: true });
  } finally {
    clearTimeout(timeout);
  }
});

test('按安装身份限流返回 429，且 >5MB 响应流与 /download 路径自动按配置速率限速（默认 512KB/s 可配）', async t => {
  const host = makeHostKeys();
  // 默认 512KB/s：5.25MB 响应流超出 5MB 阈值的 256KB 按 512KB/s 限速应耗时 ~500ms（至少 >= 380ms），而小 JSON < 80ms
  const svc = createVpnServiceServer({
    rateLimit: {
      peer: { capacity: 50, refillPerSec: 50 },
      install: { capacity: 4, refillPerSec: 0.2 },
    },
  });
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));

  await registerHost(baseUrl, host, []);
  const bigChunk = Buffer.alloc(64 * 1024, 0x61); // 64KB chunk
  const totalChunks = 84; // 84 * 64KB = 5.25 MB (> 5MB)

  const tunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    if (stream.meta.path.includes('large-artifact')) {
      stream.sendHeaders(200, { 'content-type': 'application/octet-stream' });
      for (let i = 0; i < totalChunks; i++) {
        if (stream.isAborted()) return;
        stream.sendData(bigChunk);
      }
      stream.sendEnd();
      return;
    }
    if (stream.meta.path.includes('/download')) {
      stream.sendHeaders(200, { 'content-type': 'application/octet-stream' });
      // 4 * 64KB = 256KB（首包 32KB 免等待，后续 224KB 按 512KB/s 限速约 ~437ms）
      for (let i = 0; i < 4; i++) {
        if (stream.isAborted()) return;
        stream.sendData(bigChunk);
      }
      stream.sendEnd();
      return;
    }
    stream.sendHeaders(200, { 'content-type': 'application/json' });
    stream.sendData(JSON.stringify({ fast: true }));
    stream.sendEnd();
  });
  t.after(() => tunnel.close());

  const makeTicket = installId => signDeviceTicket(host, {
    deviceId: `dev_${installId}`,
    tokenHash: createHash('sha256').update(installId).digest('hex'),
    deviceInstallId: installId,
    exp: Date.now() + 60_000,
  });

  // 1) 普通 JSON 状态流无感优先转发（零人为限速延迟）
  const tFast0 = Date.now();
  const fastRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: { 'x-device-install-id': 'inst_stream', 'x-vpn-ticket': makeTicket('inst_stream') },
  });
  assert.equal(fastRes.status, 200);
  await fastRes.json();
  assert.ok(Date.now() - tFast0 < 250, '普通 JSON 状态流不应触发限速延迟');

  // 2) > 5MB (5.25MB) 响应流自动触发 512KB/s 兜底中转限速（超出 5MB 的 256KB 至少需要 ~450ms）
  const tBig0 = Date.now();
  const bigRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/sessions/s1/file?name=large-artifact`, {
    headers: { 'x-device-install-id': 'inst_stream', 'x-vpn-ticket': makeTicket('inst_stream') },
  });
  assert.equal(bigRes.status, 200);
  const received = Buffer.from(await bigRes.arrayBuffer());
  const elapsedMs = Date.now() - tBig0;
  assert.equal(received.length, totalChunks * bigChunk.length);
  assert.ok(elapsedMs >= 380, `>5MB 响应流应触发 512KB/s 限速（实际耗时 ${elapsedMs}ms）`);

  // 2b) /download 路径即使 < 5MB 也立即按 512KB/s 限速
  const tDl0 = Date.now();
  const dlRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/sessions/s1/download`, {
    headers: { 'x-device-install-id': 'inst_stream', 'x-vpn-ticket': makeTicket('inst_stream') },
  });
  assert.equal(dlRes.status, 200);
  const dlBuf = Buffer.from(await dlRes.arrayBuffer());
  const dlElapsed = Date.now() - tDl0;
  assert.equal(dlBuf.length, 4 * bigChunk.length);
  assert.ok(dlElapsed >= 320, `/download 响应流应立即触发 512KB/s 限速（实际耗时 ${dlElapsed}ms）`);

  // 3) 安装身份令牌桶耗尽后返回 429，且不影响另一安装身份
  const spamTicket = makeTicket('inst_spam');
  for (let i = 0; i < 4; i++) {
    const ok = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
      headers: { 'x-device-install-id': 'inst_spam', 'x-vpn-ticket': spamTicket },
    });
    assert.equal(ok.status, 200);
  }
  const throttled = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: { 'x-device-install-id': 'inst_spam', 'x-vpn-ticket': spamTicket },
  });
  assert.equal(throttled.status, 429);

  const otherOk = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: { 'x-device-install-id': 'inst_other', 'x-vpn-ticket': makeTicket('inst_other') },
  });
  assert.equal(otherOk.status, 200);
});

test('主机推送 CONTROL_REVOKE 吊销设备时，1 秒内主动掐断活跃中转流并拒绝后续票据', async t => {
  const host = makeHostKeys();
  const svc = createVpnServiceServer({});
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));
  await registerHost(baseUrl, host, []);

  let streamStartedResolve;
  const streamStarted = new Promise(resolve => { streamStartedResolve = resolve; });

  const tunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    stream.sendHeaders(200, { 'content-type': 'application/octet-stream' });
    stream.sendData(Buffer.from('chunk-1\n'));
    streamStartedResolve();
    // 保持长连接流打开，等待被吊销秒断
    await new Promise(resolve => stream.onAbort(resolve));
  });
  t.after(() => tunnel.close());

  const tokenHash = createHash('sha256').update('b'.repeat(64)).digest('hex');
  const ticket = signDeviceTicket(host, {
    deviceId: 'dev_revokable',
    tokenHash,
    deviceInstallId: 'inst_rev_1',
    exp: Date.now() + 60_000,
  });

  // 发起一条持续流式响应，等待客户端真实收到首包字节后再触发吊销
  let firstChunkArrivedResolve;
  const firstChunkArrived = new Promise(resolve => { firstChunkArrivedResolve = resolve; });
  const inflightPromise = new Promise(resolve => {
    const req = http.get(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/sessions/s1/download`, {
      headers: { 'x-device-install-id': 'inst_rev_1', 'x-vpn-ticket': ticket },
    }, res => {
      let bytes = 0;
      res.on('data', chunk => {
        bytes += chunk.length;
        firstChunkArrivedResolve();
      });
      res.on('aborted', () => resolve({ terminated: 'aborted', bytes, status: res.statusCode }));
      res.on('error', () => resolve({ terminated: 'error', bytes, status: res.statusCode }));
      res.on('close', () => resolve({ terminated: res.complete ? 'complete' : 'closed-incomplete', bytes, status: res.statusCode }));
    });
    req.on('error', err => resolve({ terminated: err.code || 'req-error', bytes: 0, status: 0 }));
  });

  await streamStarted;
  await firstChunkArrived;
  const tRevoke0 = Date.now();
  const revokePayload = {
    peerId: host.peerId,
    deviceId: 'dev_revokable',
    tokenHash,
    revokedAt: new Date().toISOString(),
  };
  tunnel.sendBinary(encodeMuxPacket(
    MUX_FRAME.CONTROL_REVOKE,
    0,
    Buffer.from(JSON.stringify(revokePayload), 'utf8'),
  ));

  const outcome = await inflightPromise;
  const cutMs = Date.now() - tRevoke0;
  assert.notEqual(outcome.terminated, 'complete', '吊销后进行中的流必须被强制中断而非完整结束');
  assert.ok(cutMs < 1000, `吊销断流必须在 1 秒内完成（实际 ${cutMs}ms）`);

  // 吊销后同一票据再次请求立即返回 403
  const afterRevoke = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: { 'x-device-install-id': 'inst_rev_1', 'x-vpn-ticket': ticket },
  });
  assert.equal(afterRevoke.status, 403);
});

test('客户端长连接 /v1/tunnel/device upgrade 多路复用帧双向透传并拦截非 /api/mobile/* 路径', async t => {
  const host = makeHostKeys();
  const svc = createVpnServiceServer({});
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));
  await registerHost(baseUrl, host, []);

  const hostTunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    stream.sendHeaders(200, { 'content-type': 'application/json' });
    stream.sendData(JSON.stringify({ muxOk: true, path: stream.meta.path }));
    stream.sendEnd();
  });
  t.after(() => hostTunnel.close());

  const ticket = signDeviceTicket(host, {
    deviceId: 'dev_mux_client',
    tokenHash: createHash('sha256').update('c'.repeat(64)).digest('hex'),
    deviceInstallId: 'inst_mux_client',
    exp: Date.now() + 60_000,
  });

  const devWs = await openRfc6455Client(`${baseUrl}/v1/tunnel/device?peerId=${host.peerId}`, {
    headers: {
      'x-device-install-id': 'inst_mux_client',
      'x-vpn-ticket': ticket,
    },
  });
  t.after(() => devWs.close());

  const responses = new Map();
  devWs.onMuxFrame(frame => {
    let entry = responses.get(frame.streamId);
    if (!entry) {
      entry = { status: null, chunks: [], resolve: null };
      responses.set(frame.streamId, entry);
    }
    if (frame.type === MUX_FRAME.STREAM_HEADERS) {
      entry.status = JSON.parse(frame.payload.toString('utf8')).status;
    } else if (frame.type === MUX_FRAME.STREAM_DATA) {
      entry.chunks.push(frame.payload);
    } else if (frame.type === MUX_FRAME.STREAM_END) {
      entry.resolve?.({ status: entry.status, body: JSON.parse(Buffer.concat(entry.chunks).toString('utf8')) });
    }
  });

  const sendDeviceMuxReq = (streamId, reqPath, headers = {}) => new Promise(resolve => {
    responses.set(streamId, { status: null, chunks: [], resolve });
    devWs.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_OPEN, streamId, Buffer.from(JSON.stringify({ method: 'GET', path: reqPath, headers }), 'utf8')));
    devWs.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, streamId));
  });

  const [allowedRes, deniedRes, mismatchMuxRes, crlfMuxRes] = await Promise.all([
    sendDeviceMuxReq(1, '/api/mobile/session?probe=1'),
    sendDeviceMuxReq(2, '/api/devices'),
    sendDeviceMuxReq(3, '/api/mobile/session', { 'x-device-token': 'f'.repeat(64) }),
    sendDeviceMuxReq(4, '/api/mobile/session?probe=1\r\nx-injected: 1'),
  ]);
  assert.equal(allowedRes.status, 200);
  assert.equal(allowedRes.body.muxOk, true);
  assert.equal(allowedRes.body.path, '/api/mobile/session?probe=1');
  assert.equal(deniedRes.status, 403);
  assert.equal(mismatchMuxRes.status, 401, '长连接子流夹带与票据不一致的 x-device-token 必须在边缘 401 拦截');
  assert.equal(mismatchMuxRes.body.code, 'TOKEN_TICKET_MISMATCH');
  assert.equal(crlfMuxRes.status, 403, '长连接子流路径含 CR/LF 必须 403 拦截');
});

test('票据与 x-device-token 不一致时拒绝 401；空闲 /v1/tunnel/device 长连接在设备吊销时 1 秒内主动断开；单块 >4MB 载荷自动分片不炸毁隧道', async t => {
  const host = makeHostKeys();
  const svc = createVpnServiceServer({
    maxRelayBytesPerSec: 64 * 1024 * 1024, // 测试大包分片完整性，设高速率免等待
  });
  const baseUrl = await listen(svc.server);
  t.after(() => closeServer(svc.server));
  await registerHost(baseUrl, host, []);

  const hugeSingleBuffer = Buffer.alloc(4.5 * 1024 * 1024, 0x5a); // 4.5MB > 4MB 单帧上限
  const hostTunnel = await connectFakeHostTunnel(baseUrl, host, async stream => {
    stream.sendHeaders(200, { 'content-type': 'application/octet-stream' });
    stream.sendData(hugeSingleBuffer);
    stream.sendEnd();
  });
  t.after(() => hostTunnel.close());

  const realToken = 'd'.repeat(64);
  const otherToken = 'e'.repeat(64);
  const tokenHash = createHash('sha256').update(realToken).digest('hex');
  const ticket = signDeviceTicket(host, {
    deviceId: 'dev_edge_guard',
    tokenHash,
    deviceInstallId: 'inst_edge_guard',
    exp: Date.now() + 60_000,
  });

  // 1) 持有效 ticket 但夹带另一设备的 x-device-token，必须在边缘 401 拒绝
  const mismatchRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/session`, {
    headers: {
      'x-device-install-id': 'inst_edge_guard',
      'x-vpn-ticket': ticket,
      'x-device-token': otherToken,
    },
  });
  assert.equal(mismatchRes.status, 401);

  // 1b) 主机单次 sendData 4.5MB（超出 4MB 单帧上限）必须自动分片完整送达，不炸毁多路复用隧道
  const hugeRes = await fetch(`${baseUrl}/v1/relay/${host.peerId}/api/mobile/sessions/s1/huge`, {
    headers: {
      'x-device-install-id': 'inst_edge_guard',
      'x-vpn-ticket': ticket,
      'x-device-token': realToken,
    },
  });
  assert.equal(hugeRes.status, 200);
  const hugeBody = Buffer.from(await hugeRes.arrayBuffer());
  assert.equal(hugeBody.length, hugeSingleBuffer.length);

  // 2) 空闲 /v1/tunnel/device 长连接在收到 CONTROL_REVOKE 时 1 秒内主动关闭连接
  const devWs = await openRfc6455Client(`${baseUrl}/v1/tunnel/device?peerId=${host.peerId}`, {
    headers: {
      'x-device-install-id': 'inst_edge_guard',
      'x-vpn-ticket': ticket,
    },
  });
  const closedPromise = new Promise(resolve => devWs.onClose(resolve));
  const t0 = Date.now();
  hostTunnel.sendBinary(encodeMuxPacket(
    MUX_FRAME.CONTROL_REVOKE,
    0,
    Buffer.from(JSON.stringify({ peerId: host.peerId, deviceId: 'dev_edge_guard', tokenHash }), 'utf8'),
  ));
  await closedPromise;
  assert.ok(Date.now() - t0 < 1000, '空闲设备长连接也必须在吊销后 1 秒内主动掐断');
});
