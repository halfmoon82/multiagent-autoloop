// 控制台主机应用级 VPN 身份密钥管理（0600 vpn-host-key.json）、出站多路复用连接与 127.0.0.1 回环零提权转发守卫。
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { consoleIdForPeer } from './device-auth.mjs';
import { isPrivateLanIp } from './wifi-pair.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_MUX_DATA_CHUNK = 64 * 1024;
const SAFE_FORWARD_HEADERS = [
  'content-type',
  'content-length',
  'accept',
  'range',
  'if-range',
  'if-none-match',
  'if-modified-since',
  'x-console-request',
  'x-archive-summary',
  'sec-fetch-site',
];
const MUX_FRAME = Object.freeze({
  STREAM_OPEN: 1,
  STREAM_HEADERS: 2,
  STREAM_DATA: 3,
  STREAM_END: 4,
  STREAM_RST: 5,
  CONTROL_REVOKE: 6,
  CONTROL_ACK: 7,
  SIGNAL_UPDATE: 8,
});

export const OFFICIAL_VPN_RELAY_ORIGIN = 'https://relay.westatement.cn';
const LOOPBACK_RELAY_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function isLoopbackVpnRelayOrigin(origin) {
  if (typeof origin !== 'string' || !origin) return false;
  try {
    return LOOPBACK_RELAY_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function normalizeVpnRelayOrigin(raw, { allowLoopback = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw !== 'string') throw new Error('官方通道中转地址格式无效');
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`官方通道中转地址必须是 HTTPS 站点根地址（${OFFICIAL_VPN_RELAY_ORIGIN}）`);
  }
  const isLocal = LOOPBACK_RELAY_HOSTS.has(parsed.hostname);
  const okHttps = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const okLocal = allowLoopback && isLocal && (parsed.protocol === 'http:' || parsed.protocol === 'ws:');
  if ((!okHttps && !okLocal) || parsed.username || parsed.password || parsed.hash || parsed.search || (parsed.pathname !== '/' && parsed.pathname !== '')) {
    throw new Error(`官方通道中转地址必须是 HTTPS 站点根地址（${OFFICIAL_VPN_RELAY_ORIGIN}）`);
  }
  const scheme = okHttps ? 'https:' : 'http:';
  return `${scheme}//${parsed.host}`;
}

export function resolveFixedVpnRelayOrigin(
  raw,
  { fixedOrigin = OFFICIAL_VPN_RELAY_ORIGIN, allowLoopbackOverride = false, fallbackOrigin = null } = {},
) {
  const allowLoopback = allowLoopbackOverride || isLoopbackVpnRelayOrigin(fixedOrigin);
  if (raw === undefined) {
    return fixedOrigin ?? fallbackOrigin ?? null;
  }
  const normalized = normalizeVpnRelayOrigin(raw, { allowLoopback });
  if (normalized === null) {
    return fixedOrigin ?? null;
  }
  if (fixedOrigin) {
    if (normalized === fixedOrigin) return fixedOrigin;
    throw new Error(`官方通道中转地址已固定为 ${fixedOrigin}，不允许更改`);
  }
  if (normalized === OFFICIAL_VPN_RELAY_ORIGIN || (allowLoopbackOverride && isLoopbackVpnRelayOrigin(normalized))) {
    return normalized;
  }
  throw new Error(`官方通道中转地址已固定为 ${OFFICIAL_VPN_RELAY_ORIGIN}，不允许更改`);
}

function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex');
}

function resolveLanAdvertiseHost(lanBindHost, networkInterfaces) {
  if (lanBindHost && lanBindHost !== '0.0.0.0' && lanBindHost !== '::') return lanBindHost;
  const entries = Object.values(networkInterfaces || {}).flat().filter(Boolean);
  for (const entry of entries) {
    const isV4 = entry.family === 'IPv4' || entry.family === 4;
    if (isV4 && !entry.internal && isPrivateLanIp(entry.address)) return entry.address;
  }
  return '127.0.0.1';
}

export function ensureVpnHostKey({ root = process.env.AGENT_AUTOLOOP_HOME, keyFile = null } = {}) {
  const target = keyFile || (root ? path.join(root, 'vpn-host-key.json') : null);
  if (!target) throw new Error('ensureVpnHostKey 需要指定 root 或 keyFile');

  if (existsSync(target)) {
    const parsed = JSON.parse(readFileSync(target, 'utf8'));
    if (parsed?.ed25519?.publicKey && parsed?.ed25519?.privateKey && parsed?.x25519?.publicKey && parsed?.x25519?.privateKey) {
      chmodSync(target, 0o600);
      const spkiDer = createPublicKey(parsed.ed25519.publicKey).export({ type: 'spki', format: 'der' });
      const peerId = `peer_${sha256Hex(spkiDer).slice(0, 24)}`;
      const hostPubKeyFp = sha256Hex(spkiDer).slice(0, 32);
      return {
        version: 1,
        peerId,
        consoleId: consoleIdForPeer(peerId),
        hostPubKeyFp,
        ed25519: parsed.ed25519,
        x25519: parsed.x25519,
        createdAt: parsed.createdAt || new Date().toISOString(),
      };
    }
  }

  const ed25519 = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const x25519 = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const spkiDer = createPublicKey(ed25519.publicKey).export({ type: 'spki', format: 'der' });
  const peerId = `peer_${sha256Hex(spkiDer).slice(0, 24)}`;
  const hostPubKeyFp = sha256Hex(spkiDer).slice(0, 32);
  const record = {
    version: 1,
    peerId,
    consoleId: consoleIdForPeer(peerId),
    hostPubKeyFp,
    ed25519,
    x25519,
    createdAt: new Date().toISOString(),
  };

  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  const tmp = `${target}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(record, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
  chmodSync(target, 0o600);
  return record;
}

export function issueDeviceChannelTicket(
  hostKey,
  {
    deviceId = null,
    tokenHash = null,
    deviceToken = null,
    deviceInstallId,
    ttlMs = 24 * 60 * 60 * 1000,
    now = () => Date.now(),
  } = {},
) {
  const resolvedHash = tokenHash || (typeof deviceToken === 'string' && deviceToken ? sha256Hex(deviceToken) : null);
  const payloadB64 = Buffer.from(JSON.stringify({
    v: 1,
    peerId: hostKey.peerId,
    deviceId,
    tokenHash: resolvedHash,
    deviceInstallId,
    exp: now() + ttlMs,
  }), 'utf8').toString('base64url');
  const sigB64 = sign(
    null,
    Buffer.from(`nomoto-vpn-ticket-v1.${payloadB64}`, 'utf8'),
    hostKey.ed25519.privateKey,
  ).toString('base64url');
  return `v1.${payloadB64}.${sigB64}`;
}

// 严格白名单规范化：仅允许 /api/mobile/*，封死一切路径穿越、双重编码、反斜杠与管理后台路径。
export function validateAppVpnForwardPath(rawUrlOrPath) {
  if (typeof rawUrlOrPath !== 'string' || !rawUrlOrPath.startsWith('/')) return null;
  if (rawUrlOrPath.startsWith('//')) return null;
  if (
    rawUrlOrPath.includes('\\') ||
    rawUrlOrPath.includes('\0') ||
    rawUrlOrPath.includes('\r') ||
    rawUrlOrPath.includes('\n')
  ) {
    return null;
  }
  const qIdx = rawUrlOrPath.indexOf('?');
  const rawPathname = (qIdx >= 0 ? rawUrlOrPath.slice(0, qIdx) : rawUrlOrPath).split('#')[0];
  const rawSearch = qIdx >= 0 ? rawUrlOrPath.slice(qIdx).split('#')[0] : '';

  if (rawPathname.includes('..') || /%2e|%2f|%5c|%00/i.test(rawPathname)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }
  if (decoded.includes('..') || decoded.includes('\\') || decoded.includes('\0')) return null;

  const normRaw = path.posix.normalize(rawPathname);
  const normDecoded = path.posix.normalize(decoded);
  if (!normRaw.startsWith('/api/mobile/') || !normDecoded.startsWith('/api/mobile/')) {
    return null;
  }
  return `${normRaw}${rawSearch}`;
}

function encodeMuxPacket(type, streamId, payload = Buffer.alloc(0)) {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const header = Buffer.allocUnsafe(9);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(streamId >>> 0, 1);
  header.writeUInt32BE(body.length >>> 0, 5);
  return Buffer.concat([header, body]);
}

function decodeMuxPacket(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 9) return null;
  const type = buffer.readUInt8(0);
  const streamId = buffer.readUInt32BE(1);
  const len = buffer.readUInt32BE(5);
  if (buffer.length < 9 + len) return null;
  return { type, streamId, payload: buffer.subarray(9, 9 + len) };
}

function encodeClientWsFrame(opcode, payload = Buffer.alloc(0)) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = data.length;
  let headerLen = 6;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const maskKey = randomBytes(4);
  const frame = Buffer.allocUnsafe(headerLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }
  maskKey.copy(frame, offset);
  offset += 4;
  for (let i = 0; i < len; i++) {
    frame[offset + i] = data[i] ^ maskKey[i & 3];
  }
  return frame;
}

function connectHostUpgradeChannel(targetUrl, headers, onMux, onDisconnect, heartbeatIntervalMs, heartbeatTimeoutMs) {
  const parsed = new URL(targetUrl);
  const isSecure = parsed.protocol === 'https:' || parsed.protocol === 'wss:';
  const lib = isSecure ? https : http;
  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');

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
        'Sec-WebSocket-Key': wsKey,
      },
      timeout: 8000,
    });

    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    req.once('timeout', () => fail(new Error('出站连接 vpn-service 握手超时')));
    req.once('error', fail);
    req.once('response', res => fail(new Error(`vpn-service 拒绝隧道升级 (${res.statusCode})`)));
    req.once('upgrade', (res, socket, head) => {
      if (settled) {
        socket.destroy();
        return;
      }
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        fail(new Error('vpn-service Sec-WebSocket-Accept 校验不通过'));
        return;
      }
      settled = true;
      req.setTimeout(0);
      socket.setTimeout(0);
      socket.setNoDelay?.(true);

      let recvBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let closed = false;
      let pendingPing = null;
      let heartbeatTimer;
      let heartbeatDeadlineTimer;

      const shutdown = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeatTimer);
        clearTimeout(heartbeatDeadlineTimer);
        try { socket.destroy(); } catch { /* ignore */ }
        onDisconnect?.();
      };

      const sendRaw = (opcode, payload = Buffer.alloc(0)) => {
        if (closed || socket.destroyed) return false;
        try {
          socket.write(encodeClientWsFrame(opcode, payload));
          return !socket.destroyed;
        } catch {
          return false;
        }
      };

      const drain = () => {
        while (recvBuf.length >= 2) {
          const opcode = recvBuf[0] & 0x0f;
          const masked = (recvBuf[1] & 0x80) !== 0;
          let len = recvBuf[1] & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (recvBuf.length < 4) return;
            len = recvBuf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (recvBuf.length < 10) return;
            const bigLen = recvBuf.readBigUInt64BE(2);
            if (bigLen > BigInt(MAX_WS_FRAME_BYTES)) { shutdown(); return; }
            len = Number(bigLen);
            offset = 10;
          }
          if (len > MAX_WS_FRAME_BYTES) { shutdown(); return; }
          const maskBytes = masked ? 4 : 0;
          if (recvBuf.length < offset + maskBytes + len) return;

          let payload = Buffer.from(recvBuf.subarray(offset + maskBytes, offset + maskBytes + len));
          if (masked) {
            const maskKey = recvBuf.subarray(offset, offset + 4);
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
          }
          recvBuf = recvBuf.subarray(offset + maskBytes + len);

          if (opcode === 0x08) {
            sendRaw(0x08);
            shutdown();
            return;
          }
          if (opcode === 0x09) {
            sendRaw(0x0a, payload);
            continue;
          }
          if (opcode === 0x0a && pendingPing?.equals(payload)) {
            pendingPing = null;
            clearTimeout(heartbeatDeadlineTimer);
            continue;
          }
          if (opcode === 0x02) {
            const pkt = decodeMuxPacket(payload);
            if (pkt) Promise.resolve(onMux(pkt)).catch(() => {});
          }
        }
      };

      socket.on('data', chunk => {
        recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk;
        if (recvBuf.length > MAX_WS_FRAME_BYTES * 8) { shutdown(); return; }
        drain();
      });
      socket.on('close', shutdown);
      socket.on('end', shutdown);
      socket.on('error', shutdown);
      if (recvBuf.length) queueMicrotask(drain);
      heartbeatTimer = setInterval(() => {
        if (pendingPing) return;
        pendingPing = randomBytes(8);
        if (!sendRaw(0x09, pendingPing)) { shutdown(); return; }
        heartbeatDeadlineTimer = setTimeout(shutdown, heartbeatTimeoutMs);
        heartbeatDeadlineTimer.unref?.();
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();

      resolve({
        isClosed: () => closed || socket.destroyed,
        sendMux: (type, streamId, payload) => {
          if (type === MUX_FRAME.STREAM_DATA && payload) {
            const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
            if (buf.length > MAX_MUX_DATA_CHUNK) {
              let ok = true;
              for (let off = 0; off < buf.length; off += MAX_MUX_DATA_CHUNK) {
                ok = sendRaw(0x02, encodeMuxPacket(type, streamId, buf.subarray(off, Math.min(buf.length, off + MAX_MUX_DATA_CHUNK)))) && ok;
              }
              return ok;
            }
          }
          return sendRaw(0x02, encodeMuxPacket(type, streamId, payload));
        },
        close() {
          if (!closed && !socket.destroyed) {
            try { sendRaw(0x08); } catch { /* ignore */ }
          }
          shutdown();
        },
      });
    });
    req.end();
  });
}

export function createAppVpnHost({
  root = process.env.AGENT_AUTOLOOP_HOME,
  keyFile = null,
  consolePort,
  consoleHost = '127.0.0.1',
  deviceAuth,
  relayOrigin = null,
  directEndpoints = [],
  enableLanBridge = false,
  lanBindHost = '127.0.0.1',
  lanPort = 0,
  getNetworkInterfaces = () => os.networkInterfaces(),
  autoReconnect = true,
  reconnectDelayMs = 600,
  reconnectMaxDelayMs = 30000,
  heartbeatIntervalMs = 20000,
  heartbeatTimeoutMs = Math.max(heartbeatIntervalMs * 3, heartbeatIntervalMs + 1000),
  now = () => Date.now(),
} = {}) {
  if (!Number.isInteger(consolePort) || consolePort <= 0) {
    throw new Error('createAppVpnHost 必须提供有效的本机 consolePort');
  }
  if (consoleHost !== '127.0.0.1' && consoleHost !== 'localhost') {
    throw new Error('回环转发目标严格限定为本机 127.0.0.1');
  }

  if (relayOrigin !== null && relayOrigin !== undefined && relayOrigin !== '') {
    relayOrigin = resolveFixedVpnRelayOrigin(relayOrigin, {
      fixedOrigin: null,
      allowLoopbackOverride: true,
    });
  } else {
    relayOrigin = null;
  }

  const hostKey = ensureVpnHostKey({ root, keyFile });
  const activeByDeviceId = new Map();
  const activeByTokenHash = new Map();
  const muxStreams = new Map();

  let running = false;
  let tunnel = null;
  let lanServer = null;
  let lanOrigin = null;
  let reconnectTimer = null;
  let reconnectAttempt = 0;

  function trackStream(handle, { deviceId, tokenHash }) {
    if (deviceId) {
      let set = activeByDeviceId.get(deviceId);
      if (!set) { set = new Set(); activeByDeviceId.set(deviceId, set); }
      set.add(handle);
    }
    if (tokenHash) {
      let set = activeByTokenHash.get(tokenHash);
      if (!set) { set = new Set(); activeByTokenHash.set(tokenHash, set); }
      set.add(handle);
    }
    return () => {
      if (deviceId) {
        const s = activeByDeviceId.get(deviceId);
        if (s) { s.delete(handle); if (!s.size) activeByDeviceId.delete(deviceId); }
      }
      if (tokenHash) {
        const s = activeByTokenHash.get(tokenHash);
        if (s) { s.delete(handle); if (!s.size) activeByTokenHash.delete(tokenHash); }
      }
    };
  }

  function authorizeAndBuildLoopbackHeaders({ method, safePath, incomingHeaders = {} }) {
    if (incomingHeaders['sec-fetch-site'] === 'cross-site') {
      return {
        ok: false,
        status: 403,
        body: { error: '拒绝跨站请求', code: 'CROSS_SITE_FORBIDDEN' },
      };
    }

    const pathnameOnly = safePath.split('?')[0];
    const isBindEndpoint = method === 'POST' && pathnameOnly === '/api/mobile/bind';
    let deviceId = null;
    let tokenHash = null;
    let rawToken = null;

    if (!isBindEndpoint) {
      rawToken = typeof incomingHeaders['x-device-token'] === 'string'
        ? incomingHeaders['x-device-token'].trim()
        : '';
      if (!rawToken || !deviceAuth || !deviceAuth.isAuthorizedToken(rawToken)) {
        return {
          ok: false,
          status: 401,
          body: { error: '设备未授权或授权已失效，请重新绑定', code: 'DEVICE_UNAUTHORIZED' },
        };
      }
      const dev = typeof deviceAuth.touch === 'function'
        ? deviceAuth.touch(rawToken, { recordActivity: false })
        : null;
      deviceId = dev?.id || null;
      tokenHash = sha256Hex(rawToken);
    }

    const outHeaders = {};
    for (const k of SAFE_FORWARD_HEADERS) {
      if (typeof incomingHeaders[k] === 'string') outHeaders[k] = incomingHeaders[k];
    }
    // 强制注入回环隔离头与已验真设备令牌，严禁调用方覆盖或携带管理后台跨源头。
    outHeaders.host = `127.0.0.1:${consolePort}`;
    outHeaders['x-forwarded-proto'] = 'https';
    outHeaders['x-app-vpn-forward'] = '1';
    if (rawToken) outHeaders['x-device-token'] = rawToken;

    return {
      ok: true,
      headers: outHeaders,
      deviceId,
      tokenHash,
    };
  }

  async function notifyRelayRevoke({ deviceId = null, tokenHash = null } = {}) {
    if (!relayOrigin) return;
    const payload = {
      peerId: hostKey.peerId,
      deviceId,
      tokenHash,
      revokedAt: new Date(now()).toISOString(),
    };
    if (tunnel && !tunnel.isClosed()) {
      tunnel.sendMux(MUX_FRAME.CONTROL_REVOKE, 0, Buffer.from(JSON.stringify(payload), 'utf8'));
    }
    // 同步通过签名 HTTP 接口双保险上报吊销，确保即使隧道闪断重连期间中转端也立即封禁票据
    const ts = now();
    const msg = `nomoto-vpn-revoke-v1\n${hostKey.peerId}\n${deviceId || ''}\n${tokenHash || ''}\n${ts}`;
    const signature = sign(null, Buffer.from(msg, 'utf8'), hostKey.ed25519.privateKey).toString('base64url');
    try {
      await fetch(`${relayOrigin.replace(/\/$/, '')}/v1/hosts/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          peerId: hostKey.peerId,
          deviceId,
          tokenHash,
          timestamp: ts,
          signature,
        }),
      });
    } catch { /* 中转端离线不阻塞本机秒断流 */ }
  }

  function revokeDeviceStreams(deviceId, { tokenHash = null } = {}) {
    const targets = new Set();
    if (deviceId && activeByDeviceId.has(deviceId)) {
      for (const h of activeByDeviceId.get(deviceId)) targets.add(h);
    }
    if (tokenHash && activeByTokenHash.has(tokenHash)) {
      for (const h of activeByTokenHash.get(tokenHash)) targets.add(h);
    }
    for (const handle of targets) {
      try { handle.abort('DEVICE_REVOKED'); } catch { /* ignore */ }
    }
    void notifyRelayRevoke({ deviceId, tokenHash });
    return targets.size;
  }

  const unsubRevoke = typeof deviceAuth?.onRevoke === 'function'
    ? deviceAuth.onRevoke(({ deviceId, tokenHash }) => {
        revokeDeviceStreams(deviceId, { tokenHash });
      })
    : () => {};

  function handleLanHttpRequest(req, res) {
    const safePath = validateAppVpnForwardPath(req.url || '');
    if (!safePath) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({
        error: '应用级 VPN 回环转发仅放行 /api/mobile/* 路由，严禁访问管理后台',
        code: 'APP_VPN_FORBIDDEN_PATH',
      }));
      return;
    }

    const auth = authorizeAndBuildLoopbackHeaders({
      method: req.method,
      safePath,
      incomingHeaders: req.headers,
    });
    if (!auth.ok) {
      res.writeHead(auth.status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(auth.body));
      return;
    }

    const upstreamReq = http.request({
      hostname: '127.0.0.1',
      port: consolePort,
      method: req.method,
      path: safePath,
      headers: auth.headers,
    }, upstreamRes => {
      if (res.destroyed) {
        upstreamRes.destroy();
        return;
      }
      res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
      upstreamRes.pipe(res);
    });

    const untrack = trackStream({
      abort() {
        try { upstreamReq.destroy(); } catch { /* ignore */ }
        try { res.destroy(); } catch { /* ignore */ }
      },
    }, auth);

    const cleanup = () => untrack();
    res.once('close', cleanup);
    upstreamReq.once('close', cleanup);
    upstreamReq.once('error', () => {
      untrack();
      if (!res.headersSent && !res.destroyed) {
        res.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: '本机控制台服务暂不可达', code: 'CONSOLE_UNAVAILABLE' }));
      } else {
        try { res.destroy(); } catch { /* ignore */ }
      }
    });
    req.pipe(upstreamReq);
  }

  function handleIncomingMuxPacket(packet) {
    if (packet.type === MUX_FRAME.STREAM_OPEN) {
      let meta;
      try {
        meta = JSON.parse(packet.payload.toString('utf8'));
      } catch {
        tunnel?.sendMux(MUX_FRAME.STREAM_RST, packet.streamId, Buffer.from(JSON.stringify({ code: 'BAD_OPEN' })));
        return;
      }

      const safePath = validateAppVpnForwardPath(meta?.path || '');
      if (!safePath) {
        const body = Buffer.from(JSON.stringify({
          error: '应用级 VPN 回环转发严禁访问非 /api/mobile/* 管理路由',
          code: 'APP_VPN_FORBIDDEN_PATH',
        }), 'utf8');
        tunnel?.sendMux(MUX_FRAME.STREAM_HEADERS, packet.streamId, Buffer.from(JSON.stringify({
          status: 403,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }), 'utf8'));
        tunnel?.sendMux(MUX_FRAME.STREAM_DATA, packet.streamId, body);
        tunnel?.sendMux(MUX_FRAME.STREAM_END, packet.streamId);
        return;
      }

      const normalizedHeaders = {};
      for (const [k, v] of Object.entries(meta?.headers || {})) {
        if (typeof v === 'string') normalizedHeaders[k.toLowerCase()] = v;
      }
      const auth = authorizeAndBuildLoopbackHeaders({
        method: String(meta?.method || 'GET').toUpperCase(),
        safePath,
        incomingHeaders: normalizedHeaders,
      });
      if (!auth.ok) {
        const body = Buffer.from(JSON.stringify(auth.body), 'utf8');
        tunnel?.sendMux(MUX_FRAME.STREAM_HEADERS, packet.streamId, Buffer.from(JSON.stringify({
          status: auth.status,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }), 'utf8'));
        tunnel?.sendMux(MUX_FRAME.STREAM_DATA, packet.streamId, body);
        tunnel?.sendMux(MUX_FRAME.STREAM_END, packet.streamId);
        return;
      }

      const streamId = packet.streamId;
      let closed = false;
      const upstreamReq = http.request({
        hostname: '127.0.0.1',
        port: consolePort,
        method: String(meta?.method || 'GET').toUpperCase(),
        path: safePath,
        headers: auth.headers,
      }, upstreamRes => {
        if (closed) {
          upstreamRes.destroy();
          return;
        }
        const safeRespHeaders = {};
        for (const [k, v] of Object.entries(upstreamRes.headers)) {
          if (typeof v === 'string' || Array.isArray(v)) safeRespHeaders[k] = v;
        }
        tunnel?.sendMux(MUX_FRAME.STREAM_HEADERS, streamId, Buffer.from(JSON.stringify({
          status: upstreamRes.statusCode || 200,
          headers: safeRespHeaders,
        }), 'utf8'));

        upstreamRes.on('data', chunk => {
          if (!closed) tunnel?.sendMux(MUX_FRAME.STREAM_DATA, streamId, chunk);
        });
        upstreamRes.once('end', () => {
          if (!closed) {
            closed = true;
            cleanup();
            tunnel?.sendMux(MUX_FRAME.STREAM_END, streamId);
          }
        });
        upstreamRes.once('error', () => {
          abortStream('UPSTREAM_RES_ERROR');
        });
      });

      const abortStream = code => {
        if (closed) return;
        closed = true;
        cleanup();
        try { upstreamReq.destroy(); } catch { /* ignore */ }
        tunnel?.sendMux(MUX_FRAME.STREAM_RST, streamId, Buffer.from(JSON.stringify({ code }), 'utf8'));
      };

      const untrack = trackStream({ abort: abortStream }, auth);
      const cleanup = () => {
        muxStreams.delete(streamId);
        untrack();
      };

      muxStreams.set(streamId, {
        upstreamReq,
        abort: abortStream,
      });

      upstreamReq.once('error', () => {
        if (closed) return;
        closed = true;
        cleanup();
        const errBody = Buffer.from(JSON.stringify({ error: '本机控制台连接失败', code: 'CONSOLE_UNAVAILABLE' }), 'utf8');
        tunnel?.sendMux(MUX_FRAME.STREAM_HEADERS, streamId, Buffer.from(JSON.stringify({
          status: 502,
          headers: { 'content-type': 'application/json; charset=utf-8' },
        }), 'utf8'));
        tunnel?.sendMux(MUX_FRAME.STREAM_DATA, streamId, errBody);
        tunnel?.sendMux(MUX_FRAME.STREAM_END, streamId);
      });
      return;
    }

    const active = muxStreams.get(packet.streamId);
    if (!active) return;
    if (packet.type === MUX_FRAME.STREAM_DATA) {
      active.upstreamReq.write(packet.payload);
    } else if (packet.type === MUX_FRAME.STREAM_END) {
      active.upstreamReq.end();
    } else if (packet.type === MUX_FRAME.STREAM_RST) {
      active.abort('PEER_RST');
    }
  }

  async function registerAndConnectRelay() {
    if (!relayOrigin || !running) return;
    const base = relayOrigin.replace(/\/$/, '');
    const endpoints = lanOrigin ? [...new Set([lanOrigin, ...directEndpoints])] : [...directEndpoints];
    const ts = now();
    const regMsg = `nomoto-vpn-register-v1\n${hostKey.peerId}\n${hostKey.x25519.publicKey}\n${ts}\n${JSON.stringify(endpoints)}`;
    const regSig = sign(null, Buffer.from(regMsg, 'utf8'), hostKey.ed25519.privateKey).toString('base64url');

    const regRes = await fetch(`${base}/v1/hosts/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        peerId: hostKey.peerId,
        signPublicKey: hostKey.ed25519.publicKey,
        kxPublicKey: hostKey.x25519.publicKey,
        directEndpoints: endpoints,
        timestamp: ts,
        signature: regSig,
      }),
    });
    if (!regRes.ok) {
      const errBody = await regRes.json().catch(() => ({}));
      throw new Error(errBody.error || `vpn-service 主机注册失败 (${regRes.status})`);
    }
    if (!running) return;

    const tunnelTs = now();
    const nonce = randomBytes(16).toString('hex');
    const tunnelMsg = `nomoto-vpn-tunnel-v1\n${hostKey.peerId}\n${tunnelTs}\n${nonce}`;
    const tunnelSig = sign(null, Buffer.from(tunnelMsg, 'utf8'), hostKey.ed25519.privateKey).toString('base64url');

    const nextTunnel = await connectHostUpgradeChannel(
      `${base}/v1/tunnel/host`,
      {
        'x-vpn-peer-id': hostKey.peerId,
        'x-vpn-timestamp': String(tunnelTs),
        'x-vpn-nonce': nonce,
        'x-vpn-signature': tunnelSig,
      },
      handleIncomingMuxPacket,
      () => {
        for (const [, st] of muxStreams.entries()) {
          try { st.upstreamReq.destroy(); } catch { /* ignore */ }
        }
        muxStreams.clear();
        tunnel = null;
        scheduleReconnect();
      },
      heartbeatIntervalMs,
      heartbeatTimeoutMs,
    );
    if (!running) {
      nextTunnel.close();
      return;
    }
    tunnel = nextTunnel;
    reconnectAttempt = 0;
  }

  // 重连必须持续重试直到成功：2026-12-19 中转服务重启时，主机 600ms 后只试一次，
  // 恰逢中转尚未起来就失败，且错误被吞掉，此后永久离线（鸿蒙/安卓端一直 502）。
  // 指数退避（reconnectDelayMs 起，封顶 reconnectMaxDelayMs），关闭或停用后不再重试。
  function scheduleReconnect() {
    if (!running || !autoReconnect) return;
    clearTimeout(reconnectTimer);
    const delay = Math.min(reconnectMaxDelayMs, reconnectDelayMs * (2 ** Math.min(reconnectAttempt, 16)));
    reconnectAttempt += 1;
    reconnectTimer = setTimeout(async () => {
      if (!running) return;
      try {
        await registerAndConnectRelay();
      } catch {
        scheduleReconnect();
      }
    }, delay);
    reconnectTimer.unref?.();
  }

  return {
    identity: {
      peerId: hostKey.peerId,
      consoleId: hostKey.consoleId,
      hostPubKeyFp: hostKey.hostPubKeyFp,
      signPublicKey: hostKey.ed25519.publicKey,
      kxPublicKey: hostKey.x25519.publicKey,
    },

    issueTicket({ deviceToken, deviceId = null, deviceInstallId, ttlMs } = {}) {
      const dev = deviceToken && typeof deviceAuth?.touch === 'function'
        ? deviceAuth.touch(deviceToken, { recordActivity: false })
        : null;
      return issueDeviceChannelTicket(hostKey, {
        deviceId: deviceId || dev?.id || null,
        deviceToken,
        deviceInstallId,
        ttlMs,
        now,
      });
    },

    createThreeWayBinding(source = 'admin', { origin = null } = {}) {
      if (!deviceAuth) throw new Error('未配置 deviceAuth');
      return deviceAuth.createBinding(source, {
        origin,
        vpn: relayOrigin
          ? { route: relayOrigin, peerId: hostKey.peerId, fp: hostKey.hostPubKeyFp }
          : null,
      });
    },

    revokeDeviceStreams,
    forwardRequest: handleLanHttpRequest,

    async start() {
      running = true;
      if (enableLanBridge && !lanServer) {
        // 复用上次的局域网端口，避免重启后已绑定手机里的 lanOrigin 失效；被占用时才换随机端口
        const lanPortFile = path.join(path.dirname(keyFile || path.join(root, 'vpn-host-key.json')), 'vpn-lan-port');
        let savedPort = 0;
        try { savedPort = Number.parseInt(readFileSync(lanPortFile, 'utf8'), 10) || 0; } catch { /* 首次启动 */ }
        const listenOn = port => new Promise((resolve, reject) => {
          const srv = http.createServer(handleLanHttpRequest);
          srv.once('error', reject);
          srv.listen(port, lanBindHost, () => resolve(srv));
        });
        if (lanPort === 0 && savedPort > 0) {
          lanServer = await listenOn(savedPort).catch(() => null);
        }
        lanServer = lanServer || await listenOn(lanPort);
        const addr = lanServer.address();
        const hostForUrl = resolveLanAdvertiseHost(lanBindHost, getNetworkInterfaces());
        lanOrigin = `http://${hostForUrl}:${addr.port}`;
        try { writeFileSync(lanPortFile, String(addr.port), { mode: 0o600 }); } catch { /* 记不住只影响下次端口是否稳定 */ }
      }
      if (relayOrigin) {
        await registerAndConnectRelay();
      }
      return {
        peerId: hostKey.peerId,
        consoleId: hostKey.consoleId,
        hostPubKeyFp: hostKey.hostPubKeyFp,
        relayConnected: Boolean(tunnel && !tunnel.isClosed()),
        lanOrigin,
      };
    },

    async stop() {
      running = false;
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
      unsubRevoke();
      for (const [, set] of activeByDeviceId) {
        for (const h of set) {
          try { h.abort('HOST_STOPPING'); } catch { /* ignore */ }
        }
      }
      activeByDeviceId.clear();
      activeByTokenHash.clear();
      muxStreams.clear();
      if (tunnel) {
        tunnel.close();
        tunnel = null;
      }
      if (lanServer) {
        const srv = lanServer;
        lanServer = null;
        lanOrigin = null;
        await new Promise(resolve => {
          try {
            srv.closeAllConnections?.();
            srv.close(() => resolve());
          } catch {
            resolve();
          }
        });
      }
    },

    getStatus() {
      return {
        running,
        peerId: hostKey.peerId,
        consoleId: hostKey.consoleId,
        hostPubKeyFp: hostKey.hostPubKeyFp,
        relayOrigin,
        relayConnected: Boolean(tunnel && !tunnel.isClosed()),
        lanOrigin,
      };
    },
  };
}
