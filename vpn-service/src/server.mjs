// 官方免账号应用级 VPN 牵线与多路复用兜底中转独立服务（仅用 Node 24 原生库，与 push-service 物理隔离）。
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_LARGE_STREAM_THRESHOLD_BYTES,
  DEFAULT_RELAY_RATE_BYTES_PER_SEC,
  createDualRateLimiter,
  createStreamPacer,
} from './rate-limit.mjs';

export const DEFAULT_VPN_SERVICE_PORT = 50881;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_JSON_BYTES = 64 * 1024;
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MUX_DATA_CHUNK = 64 * 1024;
const MAX_NONCE_CACHE = 4096;
const SAFE_RELAY_HEADERS = [
  'content-type',
  'content-length',
  'accept',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'x-device-token',
  'x-console-request',
  'x-archive-summary',
  'sec-fetch-site',
];

export const MUX_FRAME = Object.freeze({
  STREAM_OPEN: 1,
  STREAM_HEADERS: 2,
  STREAM_DATA: 3,
  STREAM_END: 4,
  STREAM_RST: 5,
  CONTROL_REVOKE: 6,
  CONTROL_ACK: 7,
  SIGNAL_UPDATE: 8,
});

function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function derivePubKeyFingerprint(signPublicKey) {
  const der = createPublicKey(signPublicKey).export({ type: 'spki', format: 'der' });
  return sha256Hex(der).slice(0, 32);
}

export function derivePeerIdFromPublicKey(signPublicKey) {
  const der = createPublicKey(signPublicKey).export({ type: 'spki', format: 'der' });
  return `peer_${sha256Hex(der).slice(0, 24)}`;
}

export function encodeMuxPacket(type, streamId, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(streamId >>> 0, 1);
  header.writeUInt32BE(body.length >>> 0, 5);
  return Buffer.concat([header, body]);
}

export function decodeMuxPacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 9) return null;
  const type = buffer.readUInt8(0);
  const streamId = buffer.readUInt32BE(1);
  const len = buffer.readUInt32BE(5);
  if (buffer.length < 9 + len) return null;
  return {
    type,
    streamId,
    payload: buffer.subarray(9, 9 + len),
  };
}

export function encodeRfc6455Frame(opcode, payload = Buffer.alloc(0), { mask = false } = {}) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;
  const maskKey = mask ? randomBytes(4) : null;
  if (maskKey) headerLen += 4;

  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  const maskBit = mask ? 0x80 : 0x00;
  if (len < 126) {
    frame[1] = maskBit | len;
  } else if (len <= 0xffff) {
    frame[1] = maskBit | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = maskBit | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  if (maskKey) {
    maskKey.copy(frame, offset);
    offset += 4;
    for (let i = 0; i < len; i++) {
      frame[offset + i] = data[i] ^ maskKey[i & 3];
    }
  } else {
    data.copy(frame, offset);
  }
  return frame;
}

export function attachRfc6455Channel(socket, initialHead = Buffer.alloc(0), { isClient = false } = {}) {
  let recvBuf = initialHead && initialHead.length ? Buffer.from(initialHead) : Buffer.alloc(0);
  let closed = false;
  const muxListeners = new Set();
  const closeListeners = new Set();

  socket.setNoDelay?.(true);

  function sendRawFrame(opcode, payload = Buffer.alloc(0)) {
    if (closed || socket.destroyed) return false;
    const frame = encodeRfc6455Frame(opcode, payload, { mask: isClient });
    return socket.write(frame);
  }

  function shutdown() {
    if (closed) return;
    closed = true;
    try { socket.destroy(); } catch { /* ignore */ }
    for (const fn of closeListeners) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  function drainFrames() {
    while (recvBuf.length >= 2) {
      const first = recvBuf[0];
      const second = recvBuf[1];
      const opcode = first & 0x0f;
      const masked = (second & 0x80) !== 0;
      let len = second & 0x7f;
      let offset = 2;

      if (len === 126) {
        if (recvBuf.length < 4) return;
        len = recvBuf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (recvBuf.length < 10) return;
        const bigLen = recvBuf.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) {
          shutdown();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      if (len > MAX_WS_FRAME_BYTES) {
        shutdown();
        return;
      }
      const maskBytes = masked ? 4 : 0;
      if (recvBuf.length < offset + maskBytes + len) return;

      let payload = Buffer.from(recvBuf.subarray(offset + maskBytes, offset + maskBytes + len));
      if (masked) {
        const maskKey = recvBuf.subarray(offset, offset + 4);
        for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
      }
      recvBuf = recvBuf.subarray(offset + maskBytes + len);

      if (opcode === 0x08) {
        sendRawFrame(0x08);
        shutdown();
        return;
      }
      if (opcode === 0x09) {
        sendRawFrame(0x0a, payload);
        continue;
      }
      if (opcode === 0x02) {
        const packet = decodeMuxPacket(payload);
        if (!packet) continue;
        for (const fn of muxListeners) {
          Promise.resolve(fn(packet)).catch(() => {});
        }
      }
    }
  }

  socket.on('data', chunk => {
    recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk;
    if (recvBuf.length > MAX_WS_FRAME_BYTES * 8) {
      shutdown();
      return;
    }
    drainFrames();
  });
  socket.on('close', shutdown);
  socket.on('end', shutdown);
  socket.on('error', shutdown);

  if (recvBuf.length) queueMicrotask(drainFrames);

  return {
    socket,
    isClosed: () => closed || socket.destroyed,
    sendBinary: payload => {
      const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || []);
      if (buf.length > MAX_MUX_DATA_CHUNK + 9 && buf[0] === MUX_FRAME.STREAM_DATA) {
        const declaredLen = buf.readUInt32BE(5);
        if (9 + declaredLen === buf.length) {
          const streamId = buf.readUInt32BE(1);
          const body = buf.subarray(9);
          let ok = true;
          for (let off = 0; off < body.length; off += MAX_MUX_DATA_CHUNK) {
            ok = sendRawFrame(0x02, encodeMuxPacket(MUX_FRAME.STREAM_DATA, streamId, body.subarray(off, Math.min(body.length, off + MAX_MUX_DATA_CHUNK)))) && ok;
          }
          return ok;
        }
      }
      return sendRawFrame(0x02, buf);
    },
    ping: () => sendRawFrame(0x09),
    onMuxFrame: fn => {
      muxListeners.add(fn);
      return () => muxListeners.delete(fn);
    },
    onClose: fn => {
      closeListeners.add(fn);
      return () => closeListeners.delete(fn);
    },
    close() {
      if (!closed && !socket.destroyed) {
        try { sendRawFrame(0x08); } catch { /* ignore */ }
      }
      shutdown();
    },
  };
}

export function acceptRfc6455Upgrade(req, socket, head) {
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const key = req.headers['sec-websocket-key'];
  if (upgrade !== 'websocket' || typeof key !== 'string' || !key.trim()) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }
  const accept = createHash('sha1').update(`${key.trim()}${WS_GUID}`).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return attachRfc6455Channel(socket, head, { isClient: false });
}

export function openRfc6455Client(targetUrl, { headers = {}, timeoutMs = 8000 } = {}) {
  const parsed = new URL(targetUrl);
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const lib = isSecure ? https : http;
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');

  return new Promise((resolve, reject) => {
    const req = lib.request({
      protocol: isSecure ? 'https:' : 'http:',
      hostname: parsed.hostname,
      port: parsed.port || (isSecure ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': key,
      },
      timeout: timeoutMs,
    });
    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    req.once('timeout', () => fail(new Error('VPN 隧道握手超时')));
    req.once('error', fail);
    req.once('response', res => {
      fail(Object.assign(new Error(`VPN 隧道升级被拒 (${res.statusCode})`), { status: res.statusCode }));
    });
    req.once('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        fail(new Error('Sec-WebSocket-Accept 校验失败'));
        return;
      }
      settled = true;
      req.setTimeout(0);
      socket.setTimeout(0);
      resolve(attachRfc6455Channel(socket, head, { isClient: true }));
    });
    req.end();
  });
}

export function verifyDeviceTicket(signPublicKey, ticket, { peerId, now = () => Date.now() } = {}) {
  if (typeof ticket !== 'string' || !ticket.startsWith('v1.')) return null;
  const parts = ticket.split('.');
  if (parts.length !== 3) return null;
  const [, payloadB64, sigB64] = parts;
  try {
    const pubKey = createPublicKey(signPublicKey);
    const sigOk = verify(
      null,
      Buffer.from(`nomoto-vpn-ticket-v1.${payloadB64}`, 'utf8'),
      pubKey,
      Buffer.from(sigB64, 'base64url'),
    );
    if (!sigOk) return null;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || payload.v !== 1) return null;
    if (peerId && payload.peerId !== peerId) return null;
    if (typeof payload.exp !== 'number' || payload.exp <= now()) return null;
    return payload;
  } catch {
    return null;
  }
}

function normalizeRelayMobilePath(rawSubpath, search = '') {
  if (typeof rawSubpath !== 'string' || !rawSubpath) return null;
  if (
    rawSubpath.includes('\\') ||
    rawSubpath.includes('\0') ||
    rawSubpath.includes('\r') ||
    rawSubpath.includes('\n') ||
    /%2e|%2f|%5c|%00/i.test(rawSubpath)
  ) {
    return null;
  }
  if (typeof search === 'string' && (search.includes('\0') || search.includes('\r') || search.includes('\n'))) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(rawSubpath);
  } catch {
    return null;
  }
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return null;
  const normalized = path.posix.normalize(rawSubpath.startsWith('/') ? rawSubpath : `/${rawSubpath}`);
  const normalizedDecoded = path.posix.normalize(decoded.startsWith('/') ? decoded : `/${decoded}`);
  if (!normalized.startsWith('/api/mobile/') || !normalizedDecoded.startsWith('/api/mobile/')) return null;
  return `${normalized}${search || ''}`;
}

function json(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.destroyed) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  let total = 0;
  const chunks = [];
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error('请求体超出上限'), { status: 413 });
    chunks.push(chunk);
  }
  if (!total) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw Object.assign(new Error('无效的 JSON 请求体'), { status: 400 });
  }
}

export function createVpnServiceServer({
  dataDir = process.env.VPN_SERVICE_DATA_DIR || null,
  pushDataDir = process.env.PUSH_SERVICE_DATA_DIR || null,
  now = () => Date.now(),
  rateLimit = {},
  maxRelayBytesPerSec = Number(process.env.VPN_SERVICE_MAX_RELAY_BYTES_PER_SEC) || DEFAULT_RELAY_RATE_BYTES_PER_SEC,
  largeStreamThresholdBytes = DEFAULT_LARGE_STREAM_THRESHOLD_BYTES,
  maxSkewMs = 5 * 60 * 1000,
  tls = null,
  useHttp2 = false,
} = {}) {
  if (dataDir && pushDataDir && path.resolve(dataDir) === path.resolve(pushDataDir)) {
    throw new Error('vpn-service 数据目录必须与 push-service 完全物理隔离，禁止共用同一目录');
  }

  const hostsFile = dataDir ? path.join(dataDir, 'vpn-hosts.json') : null;
  const hosts = new Map();
  const activeTunnels = new Map();
  const activeDeviceTunnels = new Set();
  const seenNonces = new Map();
  const limiter = createDualRateLimiter({ ...rateLimit, now });
  const installPacing = new Map();

  const pacerForInstall = (deviceInstallId, options) => {
    let meter = installPacing.get(deviceInstallId);
    if (!meter) {
      meter = { nextAvailableAt: 0, tail: Promise.resolve(), writeTail: Promise.resolve() };
      installPacing.set(deviceInstallId, meter);
      // shortcut: Keep at most 10,000 recent install IDs in memory; multi-instance deployments need shared coordination.
      if (installPacing.size > 10_000) installPacing.delete(installPacing.keys().next().value);
    } else {
      installPacing.delete(deviceInstallId);
      installPacing.set(deviceInstallId, meter);
    }
    return createStreamPacer({ ...options, state: meter });
  };

  if (hostsFile && existsSync(hostsFile)) {
    try {
      const saved = JSON.parse(readFileSync(hostsFile, 'utf8'));
      for (const item of Array.isArray(saved?.hosts) ? saved.hosts : []) {
        if (item?.peerId && item?.signPublicKey) {
          hosts.set(item.peerId, {
            ...item,
            revokedDevices: new Set(Array.isArray(item.revokedDevices) ? item.revokedDevices : []),
            revokedTokenHashes: new Set(Array.isArray(item.revokedTokenHashes) ? item.revokedTokenHashes : []),
          });
        }
      }
    } catch { /* 损坏快照按空注册表恢复，主机重连自动重注册 */ }
  }

  function flushHosts() {
    if (!hostsFile) return;
    mkdirSync(path.dirname(hostsFile), { recursive: true, mode: 0o700 });
    const serializable = [...hosts.values()].map(h => ({
      peerId: h.peerId,
      signPublicKey: h.signPublicKey,
      kxPublicKey: h.kxPublicKey,
      hostPubKeyFp: h.hostPubKeyFp,
      directEndpoints: h.directEndpoints,
      registeredAt: h.registeredAt,
      updatedAt: h.updatedAt,
      revokedDevices: [...h.revokedDevices],
      revokedTokenHashes: [...h.revokedTokenHashes],
    }));
    const tmp = `${hostsFile}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ hosts: serializable }, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, hostsFile);
    chmodSync(hostsFile, 0o600);
  }

  function checkFreshNonce(nonce, ts) {
    if (typeof nonce !== 'string' || nonce.length < 6 || nonce.length > 128) return false;
    const cutoff = now() - maxSkewMs * 2;
    if (seenNonces.size >= MAX_NONCE_CACHE) {
      for (const [k, seenAt] of seenNonces) {
        if (seenAt < cutoff) seenNonces.delete(k);
      }
      if (seenNonces.size >= MAX_NONCE_CACHE) {
        const oldest = seenNonces.keys().next().value;
        if (oldest !== undefined) seenNonces.delete(oldest);
      }
    }
    if (seenNonces.has(nonce)) return false;
    seenNonces.set(nonce, ts);
    return true;
  }

  function authenticateDeviceRequest(req, host, { allowBindBootstrap = false, method = 'GET', mobilePath = '' } = {}) {
    const installId = String(req.headers['x-device-install-id'] || '').trim();
    if (!/^[A-Za-z0-9._:-]{3,128}$/.test(installId)) {
      return { ok: false, status: 400, code: 'INVALID_INSTALL_ID', error: '缺少合法的 x-device-install-id' };
    }

    const ticket = req.headers['x-vpn-ticket'];
    if (typeof ticket === 'string' && ticket.length > 0) {
      const claims = verifyDeviceTicket(host.signPublicKey, ticket, { peerId: host.peerId, now });
      if (!claims) {
        return { ok: false, status: 401, code: 'INVALID_TICKET', error: '设备通道票据无效或已过期' };
      }
      if (claims.deviceInstallId && claims.deviceInstallId !== installId) {
        return { ok: false, status: 401, code: 'INSTALL_ID_MISMATCH', error: '票据与设备安装身份不匹配' };
      }
      if (
        (claims.deviceId && host.revokedDevices.has(claims.deviceId)) ||
        (claims.tokenHash && host.revokedTokenHashes.has(claims.tokenHash))
      ) {
        return { ok: false, status: 403, code: 'DEVICE_REVOKED', error: '该设备已被控制台解除授权' };
      }
      const rawHeaderToken = typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
      if (rawHeaderToken && claims.tokenHash && sha256Hex(rawHeaderToken) !== claims.tokenHash) {
        return { ok: false, status: 401, code: 'TOKEN_TICKET_MISMATCH', error: '设备令牌与通道票据不匹配' };
      }
      return {
        ok: true,
        deviceInstallId: installId,
        deviceId: claims.deviceId || null,
        tokenHash: claims.tokenHash || null,
      };
    }

    // 跨网粘贴备用码首次绑定或携带主机公钥指纹的已绑定设备令牌通道
    const peerFp = String(req.headers['x-vpn-peer-fp'] || '').trim();
    if (!peerFp || peerFp !== host.hostPubKeyFp) {
      return { ok: false, status: 401, code: 'INVALID_TICKET', error: '缺少有效通道票据或主机公钥指纹不匹配' };
    }
    const rawToken = typeof req.headers['x-device-token'] === 'string' ? req.headers['x-device-token'].trim() : '';
    if (/^[0-9a-f]{64}$/.test(rawToken)) {
      const tokenHash = sha256Hex(rawToken);
      if (host.revokedTokenHashes.has(tokenHash)) {
        return { ok: false, status: 403, code: 'DEVICE_REVOKED', error: '该设备已被控制台解除授权' };
      }
      return { ok: true, deviceInstallId: installId, deviceId: null, tokenHash };
    }
    if (allowBindBootstrap && method === 'POST' && mobilePath === '/api/mobile/bind') {
      return { ok: true, deviceInstallId: installId, deviceId: null, tokenHash: null };
    }
    return { ok: false, status: 401, code: 'INVALID_TICKET', error: '未提供有效的设备通道鉴权凭证' };
  }

  function applyRevocation(host, { deviceId = null, tokenHash = null } = {}) {
    if (deviceId) host.revokedDevices.add(String(deviceId));
    if (tokenHash) host.revokedTokenHashes.add(String(tokenHash));
    host.updatedAt = new Date(now()).toISOString();
    flushHosts();

    let killed = 0;
    for (const devEntry of [...activeDeviceTunnels]) {
      if (devEntry.peerId !== host.peerId) continue;
      const matchDev = deviceId && devEntry.deviceId === deviceId;
      const matchTok = tokenHash && devEntry.tokenHash === tokenHash;
      if (matchDev || matchTok) {
        activeDeviceTunnels.delete(devEntry);
        try {
          devEntry.channel.sendBinary(encodeMuxPacket(
            MUX_FRAME.CONTROL_REVOKE,
            0,
            Buffer.from(JSON.stringify({ code: 'DEVICE_REVOKED' }), 'utf8'),
          ));
        } catch { /* ignore */ }
        devEntry.channel.close();
      }
    }

    const session = activeTunnels.get(host.peerId);
    if (!session) return killed;
    for (const [streamId, stream] of session.streams.entries()) {
      const matchDevice = deviceId && stream.deviceId === deviceId;
      const matchToken = tokenHash && stream.tokenHash === tokenHash;
      if (matchDevice || matchToken) {
        killed += 1;
        session.streams.delete(streamId);
        stream.abort('DEVICE_REVOKED');
        session.channel.sendBinary(encodeMuxPacket(
          MUX_FRAME.STREAM_RST,
          streamId,
          Buffer.from(JSON.stringify({ code: 'DEVICE_REVOKED' }), 'utf8'),
        ));
      }
    }
    return killed;
  }

  async function handleHttpRequest(req, res) {
    try {
      const url = new URL(req.url || '/', 'http://localhost');

      if (req.method === 'GET' && url.pathname === '/healthz') {
        return json(res, 200, {
          ok: true,
          service: 'nomoto-vpn-service',
          connectedHosts: activeTunnels.size,
        });
      }

      if (req.method === 'POST' && url.pathname === '/v1/hosts/register') {
        const body = await readJsonBody(req);
        const { peerId, signPublicKey, kxPublicKey, directEndpoints = [], timestamp, signature } = body;
        if (
          typeof peerId !== 'string' ||
          typeof signPublicKey !== 'string' ||
          typeof kxPublicKey !== 'string' ||
          typeof signature !== 'string' ||
          typeof timestamp !== 'number' ||
          !Array.isArray(directEndpoints)
        ) {
          return json(res, 400, { error: '主机注册参数缺失', code: 'INVALID_INPUT' });
        }
        if (Math.abs(now() - timestamp) > maxSkewMs) {
          return json(res, 401, { error: '主机注册签名时间戳超出允许窗口', code: 'TIMESTAMP_EXPIRED' });
        }
        let derivedPeerId;
        let hostPubKeyFp;
        try {
          derivedPeerId = derivePeerIdFromPublicKey(signPublicKey);
          hostPubKeyFp = derivePubKeyFingerprint(signPublicKey);
          createPublicKey(kxPublicKey);
        } catch {
          return json(res, 400, { error: '主机公钥格式无效', code: 'INVALID_PUBLIC_KEY' });
        }
        if (derivedPeerId !== peerId) {
          return json(res, 403, { error: 'peerId 与主机 Ed25519 公钥身份不一致', code: 'PEER_ID_MISMATCH' });
        }
        const safeEndpoints = directEndpoints
          .filter(item => typeof item === 'string' && item.length <= 256)
          .slice(0, 8);
        const payloadText = `nomoto-vpn-register-v1\n${peerId}\n${kxPublicKey}\n${timestamp}\n${JSON.stringify(safeEndpoints)}`;
        const sigValid = verify(
          null,
          Buffer.from(payloadText, 'utf8'),
          createPublicKey(signPublicKey),
          Buffer.from(signature, 'base64url'),
        );
        if (!sigValid) {
          return json(res, 401, { error: '主机注册 Ed25519 签名校验失败', code: 'INVALID_SIGNATURE' });
        }

        const existing = hosts.get(peerId);
        const tsIso = new Date(now()).toISOString();
        hosts.set(peerId, {
          peerId,
          signPublicKey,
          kxPublicKey,
          hostPubKeyFp,
          directEndpoints: safeEndpoints,
          registeredAt: existing?.registeredAt || tsIso,
          updatedAt: tsIso,
          revokedDevices: existing?.revokedDevices || new Set(),
          revokedTokenHashes: existing?.revokedTokenHashes || new Set(),
        });
        flushHosts();
        return json(res, 200, { ok: true, peerId, hostPubKeyFp });
      }

      if (req.method === 'POST' && url.pathname === '/v1/hosts/revoke') {
        const body = await readJsonBody(req);
        const { peerId, deviceId = null, tokenHash = null, timestamp, signature } = body;
        const host = hosts.get(peerId);
        if (!host) return json(res, 404, { error: '未知主机', code: 'HOST_NOT_FOUND' });
        if (typeof timestamp !== 'number' || Math.abs(now() - timestamp) > maxSkewMs || typeof signature !== 'string') {
          return json(res, 401, { error: '吊销签名无效', code: 'INVALID_SIGNATURE' });
        }
        const msg = `nomoto-vpn-revoke-v1\n${peerId}\n${deviceId || ''}\n${tokenHash || ''}\n${timestamp}`;
        const ok = verify(null, Buffer.from(msg, 'utf8'), createPublicKey(host.signPublicKey), Buffer.from(signature, 'base64url'));
        if (!ok) return json(res, 401, { error: '吊销签名校验失败', code: 'INVALID_SIGNATURE' });
        const terminatedStreams = applyRevocation(host, { deviceId, tokenHash });
        return json(res, 200, { ok: true, terminatedStreams });
      }

      const rdvMatch = /^\/v1\/peers\/([a-z0-9_]{6,64})\/rendezvous$/.exec(url.pathname);
      if (rdvMatch && req.method === 'GET') {
        const peerId = rdvMatch[1];
        const host = hosts.get(peerId);
        if (!host) return json(res, 404, { error: '目标控制台未注册', code: 'HOST_NOT_FOUND' });

        const auth = authenticateDeviceRequest(req, host);
        if (!auth.ok) return json(res, auth.status, { error: auth.error, code: auth.code });

        const rate = limiter.check({ peerId, deviceInstallId: auth.deviceInstallId });
        if (!rate.allowed) {
          return json(
            res,
            429,
            { error: '请求过于频繁，请稍后重试', code: 'RATE_LIMITED', scope: rate.scope },
            { 'retry-after': String(Math.ceil(rate.retryAfterMs / 1000)) },
          );
        }

        const online = activeTunnels.has(peerId);
        return json(res, 200, {
          peerId,
          online,
          hostPubKeyFp: host.hostPubKeyFp,
          kxPublicKey: host.kxPublicKey,
          directEndpoints: host.directEndpoints,
          relayPath: `/v1/relay/${peerId}`,
          mode: online ? (host.directEndpoints.length ? 'direct-or-relay' : 'relay') : 'offline',
        });
      }

      const relayMatch = /^\/v1\/relay\/([a-z0-9_]{6,64})(\/.*)?$/.exec(url.pathname);
      if (relayMatch) {
        const peerId = relayMatch[1];
        const rawSubpath = relayMatch[2] || '/';
        const host = hosts.get(peerId);
        if (!host) return json(res, 404, { error: '目标控制台未注册', code: 'HOST_NOT_FOUND' });

        const mobileTarget = normalizeRelayMobilePath(rawSubpath, url.search);
        const mobilePathnameOnly = mobileTarget ? mobileTarget.split('?')[0] : '';

        const auth = authenticateDeviceRequest(req, host, {
          allowBindBootstrap: true,
          method: req.method,
          mobilePath: mobilePathnameOnly,
        });
        if (!auth.ok) return json(res, auth.status, { error: auth.error, code: auth.code });

        if (!mobileTarget) {
          return json(res, 403, {
            error: '应用级 VPN 中转严禁访问非 /api/mobile/* 管理路由',
            code: 'FORBIDDEN_PATH',
          });
        }

        const rate = limiter.check({ peerId, deviceInstallId: auth.deviceInstallId });
        if (!rate.allowed) {
          return json(
            res,
            429,
            { error: '设备通道请求过于频繁，请稍后再试', code: 'RATE_LIMITED', scope: rate.scope },
            { 'retry-after': String(Math.ceil(rate.retryAfterMs / 1000)) },
          );
        }

        const session = activeTunnels.get(peerId);
        if (!session || session.channel.isClosed()) {
          return json(res, 502, { error: '目标电脑控制台当前离线', code: 'HOST_OFFLINE' });
        }

        await relayRequestOverSession(session, req, res, {
          targetPath: mobileTarget,
          auth,
        });
        return;
      }

      return json(res, 404, { error: '接口不存在', code: 'NOT_FOUND' });
    } catch (err) {
      return json(res, err.status || 500, { error: err.message || '服务内部错误', code: 'INTERNAL_ERROR' });
    }
  }

  async function relayRequestOverSession(session, req, res, { targetPath, auth }) {
    const streamId = session.allocateStreamId();
    const ac = new AbortController();
    const pacer = pacerForInstall(auth.deviceInstallId, {
      pathname: targetPath,
      thresholdBytes: largeStreamThresholdBytes,
      maxBytesPerSec: maxRelayBytesPerSec,
      now,
    });

    const forwardedHeaders = {};
    for (const key of SAFE_RELAY_HEADERS) {
      if (typeof req.headers[key] === 'string') forwardedHeaders[key] = req.headers[key];
    }

    let writeChain = Promise.resolve();
    let settled = false;

    await new Promise(resolve => {
      const finish = () => {
        if (settled) return;
        settled = true;
        session.streams.delete(streamId);
        resolve();
      };

      const abortStream = reason => {
        if (settled) return;
        ac.abort(reason);
        if (!res.headersSent) {
          const status = reason === 'DEVICE_REVOKED' ? 403 : 502;
          json(res, status, {
            error: reason === 'DEVICE_REVOKED' ? '设备授权已被吊销' : '主机通道连接已断开',
            code: reason,
          });
        } else {
          try { res.destroy(); } catch { /* ignore */ }
        }
        finish();
      };

      session.streams.set(streamId, {
        streamId,
        deviceId: auth.deviceId,
        tokenHash: auth.tokenHash || (typeof req.headers['x-device-token'] === 'string' ? sha256Hex(req.headers['x-device-token']) : null),
        deviceInstallId: auth.deviceInstallId,
        onHeaders({ status = 200, headers = {} } = {}) {
          writeChain = writeChain.then(() => {
            if (ac.signal.aborted || res.headersSent || res.destroyed) return;
            const safeHeaders = {};
            for (const [k, v] of Object.entries(headers)) {
              const lk = k.toLowerCase();
              if (['transfer-encoding', 'connection', 'keep-alive', 'upgrade'].includes(lk)) continue;
              if (typeof v === 'string' || Array.isArray(v)) safeHeaders[lk] = v;
            }
            res.writeHead(status, safeHeaders);
          });
        },
        onData(chunk) {
          writeChain = writeChain.then(() =>
            pacer.deliver(
              chunk,
              slice => new Promise(done => {
                if (ac.signal.aborted || res.destroyed) { done(); return; }
                let settled = false;
                const finishWrite = () => {
                  if (settled) return;
                  settled = true;
                  res.off('drain', onDrain);
                  res.off('close', onClose);
                  res.off('error', onClose);
                  ac.signal.removeEventListener('abort', onAbort);
                  done();
                };
                const onDrain = () => finishWrite();
                const onClose = () => finishWrite();
                const onAbort = () => finishWrite();
                if (res.write(slice)) { finishWrite(); return; }
                res.once('drain', onDrain);
                res.once('close', onClose);
                res.once('error', onClose);
                ac.signal.addEventListener('abort', onAbort, { once: true });
              }),
              ac.signal,
            ),
          );
        },
        onEnd() {
          writeChain = writeChain.then(() => {
            if (!ac.signal.aborted && !res.destroyed) res.end();
            finish();
          });
        },
        abort: abortStream,
      });

      res.once('close', () => {
        if (!settled) {
          ac.abort('CLIENT_CLOSED');
          session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_RST, streamId));
          finish();
        }
      });

      const openMeta = {
        method: req.method,
        path: targetPath,
        headers: forwardedHeaders,
        deviceId: auth.deviceId,
        deviceInstallId: auth.deviceInstallId,
      };
      session.channel.sendBinary(encodeMuxPacket(
        MUX_FRAME.STREAM_OPEN,
        streamId,
        Buffer.from(JSON.stringify(openMeta), 'utf8'),
      ));

      req.on('data', chunk => {
        if (!ac.signal.aborted && !session.channel.isClosed()) {
          session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_DATA, streamId, chunk));
        }
      });
      req.once('end', () => {
        if (!ac.signal.aborted && !session.channel.isClosed()) {
          session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, streamId));
        }
      });
      req.once('error', () => {
        abortStream('CLIENT_REQ_ERROR');
      });
    });
  }

  function handleDeviceTunnelUpgrade(req, socket, head, url) {
    const peerId = String(url.searchParams.get('peerId') || req.headers['x-vpn-peer-id'] || '').trim();
    const host = hosts.get(peerId);
    if (!host) {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const auth = authenticateDeviceRequest(req, host);
    if (!auth.ok) {
      const statusText = auth.status === 403
        ? '403 Forbidden'
        : (auth.status === 400 ? '400 Bad Request' : '401 Unauthorized');
      socket.write(`HTTP/1.1 ${statusText}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    const devChannel = acceptRfc6455Upgrade(req, socket, head);
    if (!devChannel) return;
    const devTunnelEntry = {
      channel: devChannel,
      peerId,
      deviceId: auth.deviceId,
      tokenHash: auth.tokenHash,
    };
    activeDeviceTunnels.add(devTunnelEntry);

    const deviceStreams = new Map();

    devChannel.onMuxFrame(frame => {
      const session = activeTunnels.get(peerId);
      if (frame.type === MUX_FRAME.STREAM_OPEN) {
        if (!session || session.channel.isClosed()) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_RST,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 502, code: 'HOST_OFFLINE' }), 'utf8'),
          ));
          return;
        }
        if (
          (auth.deviceId && host.revokedDevices.has(auth.deviceId)) ||
          (auth.tokenHash && host.revokedTokenHashes.has(auth.tokenHash))
        ) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_RST,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 403, code: 'DEVICE_REVOKED' }), 'utf8'),
          ));
          devChannel.close();
          return;
        }
        let meta;
        try { meta = JSON.parse(frame.payload.toString('utf8')); } catch { return; }
        const rawPath = String(meta?.path || '');
        const qIdx = rawPath.indexOf('?');
        const sub = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
        const search = qIdx >= 0 ? rawPath.slice(qIdx) : '';
        const safeTarget = normalizeRelayMobilePath(sub, search);
        if (!safeTarget) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_HEADERS,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 403, headers: { 'content-type': 'application/json' } }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_DATA,
            frame.streamId,
            Buffer.from(JSON.stringify({ error: '严禁访问非 /api/mobile/* 路由', code: 'FORBIDDEN_PATH' }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, frame.streamId));
          return;
        }
        const safeMetaHeaders = {};
        if (meta.headers && typeof meta.headers === 'object') {
          for (const [hk, hv] of Object.entries(meta.headers)) {
            const lk = hk.toLowerCase();
            if (typeof hv === 'string' && SAFE_RELAY_HEADERS.includes(lk)) safeMetaHeaders[lk] = hv;
          }
        }
        if (!safeMetaHeaders['x-device-token'] && typeof req.headers['x-device-token'] === 'string') {
          safeMetaHeaders['x-device-token'] = req.headers['x-device-token'];
        }
        const streamToken = typeof safeMetaHeaders['x-device-token'] === 'string'
          ? safeMetaHeaders['x-device-token'].trim()
          : '';
        const streamTokenHash = streamToken ? sha256Hex(streamToken) : null;
        if (streamToken && auth.tokenHash && streamTokenHash !== auth.tokenHash) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_HEADERS,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 401, headers: { 'content-type': 'application/json' } }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_DATA,
            frame.streamId,
            Buffer.from(JSON.stringify({ error: '设备令牌与通道票据不匹配', code: 'TOKEN_TICKET_MISMATCH' }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, frame.streamId));
          return;
        }
        if (streamTokenHash && host.revokedTokenHashes.has(streamTokenHash)) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_RST,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 403, code: 'DEVICE_REVOKED' }), 'utf8'),
          ));
          devChannel.close();
          return;
        }
        const rate = limiter.check({ peerId, deviceInstallId: auth.deviceInstallId });
        if (!rate.allowed) {
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_HEADERS,
            frame.streamId,
            Buffer.from(JSON.stringify({ status: 429, headers: { 'content-type': 'application/json' } }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(
            MUX_FRAME.STREAM_DATA,
            frame.streamId,
            Buffer.from(JSON.stringify({ error: '请求过于频繁', code: 'RATE_LIMITED', scope: rate.scope }), 'utf8'),
          ));
          devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, frame.streamId));
          return;
        }

        const clientStreamId = frame.streamId;
        const hostStreamId = session.allocateStreamId();
        const ac = new AbortController();
        const pacer = pacerForInstall(auth.deviceInstallId, {
          pathname: safeTarget,
          thresholdBytes: largeStreamThresholdBytes,
          maxBytesPerSec: maxRelayBytesPerSec,
          now,
        });
        let chain = Promise.resolve();
        deviceStreams.set(clientStreamId, { hostStreamId, session, ac });

        session.streams.set(hostStreamId, {
          streamId: hostStreamId,
          deviceId: auth.deviceId,
          tokenHash: auth.tokenHash || streamTokenHash,
          deviceInstallId: auth.deviceInstallId,
          onHeaders(hdr) {
            chain = chain.then(() => {
              if (!ac.signal.aborted && !devChannel.isClosed()) {
                devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_HEADERS, clientStreamId, Buffer.from(JSON.stringify(hdr), 'utf8')));
              }
            });
          },
          onData(chunk) {
            chain = chain.then(() =>
              pacer.deliver(
                chunk,
                slice => {
                  if (!ac.signal.aborted && !devChannel.isClosed()) {
                    devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_DATA, clientStreamId, slice));
                  }
                },
                ac.signal,
              ),
            );
          },
          onEnd() {
            chain = chain.then(() => {
              deviceStreams.delete(clientStreamId);
              session.streams.delete(hostStreamId);
              if (!ac.signal.aborted && !devChannel.isClosed()) {
                devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, clientStreamId));
              }
            });
          },
          abort(code) {
            ac.abort(code);
            deviceStreams.delete(clientStreamId);
            session.streams.delete(hostStreamId);
            if (!devChannel.isClosed()) {
              devChannel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_RST, clientStreamId, Buffer.from(JSON.stringify({ code }), 'utf8')));
              if (code === 'DEVICE_REVOKED') devChannel.close();
            }
          },
        });

        session.channel.sendBinary(encodeMuxPacket(
          MUX_FRAME.STREAM_OPEN,
          hostStreamId,
          Buffer.from(JSON.stringify({
            method: meta.method || 'GET',
            path: safeTarget,
            headers: safeMetaHeaders,
            deviceId: auth.deviceId,
            deviceInstallId: auth.deviceInstallId,
          }), 'utf8'),
        ));
        return;
      }

      const mapped = deviceStreams.get(frame.streamId);
      if (!mapped) return;
      if (frame.type === MUX_FRAME.STREAM_DATA) {
        mapped.session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_DATA, mapped.hostStreamId, frame.payload));
      } else if (frame.type === MUX_FRAME.STREAM_END) {
        mapped.session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_END, mapped.hostStreamId));
      } else if (frame.type === MUX_FRAME.STREAM_RST) {
        mapped.ac.abort('CLIENT_RST');
        deviceStreams.delete(frame.streamId);
        mapped.session.streams.delete(mapped.hostStreamId);
        mapped.session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_RST, mapped.hostStreamId));
      }
    });

    devChannel.onClose(() => {
      activeDeviceTunnels.delete(devTunnelEntry);
      for (const [, mapped] of deviceStreams) {
        mapped.ac.abort('DEVICE_DISCONNECTED');
        mapped.session.streams.delete(mapped.hostStreamId);
        mapped.session.channel.sendBinary(encodeMuxPacket(MUX_FRAME.STREAM_RST, mapped.hostStreamId));
      }
      deviceStreams.clear();
    });
  }

  function handleUpgrade(req, socket, head) {
    const url = new URL(req.url || '/', 'http://localhost');
    if (url.pathname === '/v1/tunnel/device') {
      handleDeviceTunnelUpgrade(req, socket, head, url);
      return;
    }
    if (url.pathname !== '/v1/tunnel/host') {
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const peerId = String(req.headers['x-vpn-peer-id'] || '').trim();
    const ts = Number(req.headers['x-vpn-timestamp']);
    const nonce = String(req.headers['x-vpn-nonce'] || '').trim();
    const sig = String(req.headers['x-vpn-signature'] || '').trim();
    const host = hosts.get(peerId);

    if (!host || !Number.isFinite(ts) || Math.abs(now() - ts) > maxSkewMs || !checkFreshNonce(nonce, ts)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const msg = `nomoto-vpn-tunnel-v1\n${peerId}\n${ts}\n${nonce}`;
    let sigOk = false;
    try {
      sigOk = verify(null, Buffer.from(msg, 'utf8'), createPublicKey(host.signPublicKey), Buffer.from(sig, 'base64url'));
    } catch {
      sigOk = false;
    }
    if (!sigOk) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    const channel = acceptRfc6455Upgrade(req, socket, head);
    if (!channel) return;

    const prev = activeTunnels.get(peerId);
    if (prev) prev.closeAll('REPLACED');

    let seq = 0;
    const streams = new Map();
    const session = {
      peerId,
      channel,
      streams,
      allocateStreamId() {
        seq = (seq + 1) & 0x7fffffff;
        if (seq === 0) seq = 1;
        return seq;
      },
      closeAll(reason = 'HOST_DISCONNECTED') {
        for (const [, st] of streams.entries()) st.abort(reason);
        streams.clear();
        channel.close();
      },
    };
    activeTunnels.set(peerId, session);

    channel.onMuxFrame(frame => {
      if (frame.type === MUX_FRAME.CONTROL_REVOKE) {
        try {
          const payload = JSON.parse(frame.payload.toString('utf8'));
          applyRevocation(host, {
            deviceId: payload.deviceId || null,
            tokenHash: payload.tokenHash || null,
          });
          channel.sendBinary(encodeMuxPacket(
            MUX_FRAME.CONTROL_ACK,
            0,
            Buffer.from(JSON.stringify({ ok: true, kind: 'revoke', deviceId: payload.deviceId || null }), 'utf8'),
          ));
        } catch { /* ignore malformed control packet */ }
        return;
      }
      if (frame.type === MUX_FRAME.SIGNAL_UPDATE) {
        try {
          const payload = JSON.parse(frame.payload.toString('utf8'));
          if (Array.isArray(payload.directEndpoints)) {
            host.directEndpoints = payload.directEndpoints.filter(e => typeof e === 'string' && e.length <= 256).slice(0, 8);
            flushHosts();
          }
        } catch { /* ignore */ }
        return;
      }

      const stream = streams.get(frame.streamId);
      if (!stream) return;
      if (frame.type === MUX_FRAME.STREAM_HEADERS) {
        try {
          stream.onHeaders(JSON.parse(frame.payload.toString('utf8')));
        } catch {
          stream.abort('BAD_UPSTREAM_HEADERS');
        }
      } else if (frame.type === MUX_FRAME.STREAM_DATA) {
        stream.onData(frame.payload);
      } else if (frame.type === MUX_FRAME.STREAM_END) {
        stream.onEnd();
      } else if (frame.type === MUX_FRAME.STREAM_RST) {
        let code = 'UPSTREAM_RESET';
        try { code = JSON.parse(frame.payload.toString('utf8'))?.code || code; } catch { /* ignore */ }
        stream.abort(code);
      }
    });

    channel.onClose(() => {
      if (activeTunnels.get(peerId) === session) {
        activeTunnels.delete(peerId);
      }
      for (const [, st] of streams.entries()) st.abort('HOST_DISCONNECTED');
      streams.clear();
    });
  }

  const server = tls
    ? (useHttp2
      ? http2.createSecureServer({ ...tls, allowHTTP1: true }, handleHttpRequest)
      : https.createServer(tls, handleHttpRequest))
    : http.createServer(handleHttpRequest);

  server.on('upgrade', handleUpgrade);
  const rawClose = server.close.bind(server);
  server.close = callback => {
    for (const devEntry of activeDeviceTunnels) {
      devEntry.channel.close();
    }
    activeDeviceTunnels.clear();
    for (const [, session] of activeTunnels.entries()) {
      session.closeAll('SERVER_CLOSING');
    }
    activeTunnels.clear();
    server.closeAllConnections?.();
    return rawClose(callback);
  };

  return {
    server,
    hosts,
    activeTunnels,
  };
}

// 独立进程启动入口（与 push-service 完全隔离的端口与数据目录）
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.VPN_SERVICE_PORT) || DEFAULT_VPN_SERVICE_PORT;
  const host = process.env.VPN_SERVICE_HOST || '127.0.0.1';
  const { server } = createVpnServiceServer({
    dataDir: process.env.VPN_SERVICE_DATA_DIR || null,
    pushDataDir: process.env.PUSH_SERVICE_DATA_DIR || null,
  });
  server.listen(port, host, () => {
    console.log(`[nomoto-vpn-service] listening on http://${host}:${port}`);
  });
}
