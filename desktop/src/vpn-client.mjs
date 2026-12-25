// 桌面端（及 Node 测试共用）应用内用户态通道桥：
// - 严禁调用或注册操作系统全局 VPN，仅在当前应用进程内转发已授权控制台的 /api/mobile/* 请求。
// - 支持同 Wi-Fi 私网发现 + 6 位对位码 X25519+HKDF-SHA256/AES-256-GCM 加密兑换（零明文令牌）。
// - 支持无相机备用完整绑定串 / 二维码载荷（autoloop://bind?route=...&peer=...&fp=...&token=...）跨网兑换。
// - 同网直连优先（点对点直连），受阻自动无缝切 vpn-service 多路复用隧道/中转（官方兜底中转），主机不可达标为「目标电脑离线」，无 peerId 标为「自有域名」。
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';
import net from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseBindPayload, consoleIdForPeer } from '../../src/device-auth.mjs';
import { validateAppVpnForwardPath } from '../../src/app-vpn.mjs';
import { exchangeWifiPairCode } from '../../src/wifi-pair.mjs';

export const DEFAULT_WIFI_DISCOVERY_UDP_PORT = 41761;
const DISCOVER_PROBE_MAGIC = 'NOMOTO_WIFI_DISCOVER_V1';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_FRAME_BYTES = 4 * 1024 * 1024;
const MUX_FRAME = Object.freeze({
  STREAM_OPEN: 1,
  STREAM_HEADERS: 2,
  STREAM_DATA: 3,
  STREAM_END: 4,
  STREAM_RST: 5,
  CONTROL_REVOKE: 6,
});

export const ROUTE_LABELS = Object.freeze({
  p2p: '点对点直连',
  relay: '官方兜底中转',
  offline: '目标电脑离线',
  'custom-domain': '自有域名',
});

export function formatVpnRouteLabel(state) {
  return ROUTE_LABELS[state] || ROUTE_LABELS['custom-domain'];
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
  for (let i = 0; i < len; i++) frame[offset + i] = data[i] ^ maskKey[i & 3];
  return frame;
}

function openDeviceMuxTunnel(relayOrigin, peerId, headers, { onRevoke, onDisconnect } = {}) {
  const base = new URL(relayOrigin);
  const isSecure = base.protocol === 'https:' || base.protocol === 'wss:';
  const lib = isSecure ? https : http;
  const wsKey = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(`${wsKey}${WS_GUID}`).digest('base64');
  const tunnelPath = `/v1/tunnel/device?peerId=${encodeURIComponent(peerId)}`;

  return new Promise((resolve, reject) => {
    const req = lib.request({
      protocol: isSecure ? 'https:' : 'http:',
      hostname: base.hostname,
      port: base.port || (isSecure ? 443 : 80),
      path: tunnelPath,
      method: 'GET',
      headers: {
        ...headers,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
      },
      timeout: 4000,
    });

    let settled = false;
    const fail = err => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch { /* ignore */ }
      reject(err);
    };
    req.once('timeout', () => fail(new Error('设备多路复用隧道握手超时')));
    req.once('error', fail);
    req.once('response', res => {
      const err = new Error(`隧道升级拒绝 (${res.statusCode})`);
      err.status = res.statusCode;
      fail(err);
    });
    req.once('upgrade', (res, socket, head) => {
      if (settled) { socket.destroy(); return; }
      if (res.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy();
        fail(new Error('隧道 Sec-WebSocket-Accept 校验不通过'));
        return;
      }
      settled = true;
      req.setTimeout(0);
      socket.setTimeout(0);
      socket.setNoDelay?.(true);

      let recvBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
      let closed = false;
      let seq = 0;
      const streams = new Map();

      const shutdown = (reason = 'TUNNEL_CLOSED') => {
        if (closed) return;
        closed = true;
        for (const [, st] of streams) st.onReset(reason);
        streams.clear();
        try { socket.destroy(); } catch { /* ignore */ }
        onDisconnect?.(reason);
      };

      const sendRaw = (opcode, payload = Buffer.alloc(0)) => {
        if (closed || socket.destroyed) return false;
        return socket.write(encodeClientWsFrame(opcode, payload));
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
            const big = recvBuf.readBigUInt64BE(2);
            if (big > BigInt(MAX_WS_FRAME_BYTES)) { shutdown('FRAME_TOO_LARGE'); return; }
            len = Number(big);
            offset = 10;
          }
          if (len > MAX_WS_FRAME_BYTES) { shutdown('FRAME_TOO_LARGE'); return; }
          const maskBytes = masked ? 4 : 0;
          if (recvBuf.length < offset + maskBytes + len) return;
          const payload = Buffer.from(recvBuf.subarray(offset + maskBytes, offset + maskBytes + len));
          if (masked) {
            const maskKey = recvBuf.subarray(offset, offset + 4);
            for (let i = 0; i < payload.length; i++) payload[i] ^= maskKey[i & 3];
          }
          recvBuf = recvBuf.subarray(offset + maskBytes + len);

          if (opcode === 0x08) {
            sendRaw(0x08);
            shutdown('REMOTE_CLOSE');
            return;
          }
          if (opcode === 0x09) {
            sendRaw(0x0a, payload);
            continue;
          }
          if (opcode === 0x02) {
            const pkt = decodeMuxPacket(payload);
            if (!pkt) continue;
            if (pkt.type === MUX_FRAME.CONTROL_REVOKE) {
              onRevoke?.();
              shutdown('DEVICE_REVOKED');
              return;
            }
            const st = streams.get(pkt.streamId);
            if (!st) continue;
            if (pkt.type === MUX_FRAME.STREAM_HEADERS) {
              try { st.onHeaders(JSON.parse(pkt.payload.toString('utf8'))); }
              catch { st.onReset('BAD_HEADERS'); }
            } else if (pkt.type === MUX_FRAME.STREAM_DATA) {
              st.onData(pkt.payload);
            } else if (pkt.type === MUX_FRAME.STREAM_END) {
              streams.delete(pkt.streamId);
              st.onEnd();
            } else if (pkt.type === MUX_FRAME.STREAM_RST) {
              streams.delete(pkt.streamId);
              let info = { code: 'STREAM_RST' };
              try { info = JSON.parse(pkt.payload.toString('utf8')); } catch { /* ignore */ }
              if (info?.code === 'DEVICE_REVOKED') onRevoke?.();
              st.onReset(info?.code || 'STREAM_RST', info?.status || null);
            }
          }
        }
      };

      socket.on('data', chunk => {
        recvBuf = recvBuf.length ? Buffer.concat([recvBuf, chunk]) : chunk;
        if (recvBuf.length > MAX_WS_FRAME_BYTES * 8) { shutdown('BUFFER_OVERFLOW'); return; }
        drain();
      });
      socket.on('close', () => shutdown('SOCKET_CLOSE'));
      socket.on('end', () => shutdown('SOCKET_END'));
      socket.on('error', () => shutdown('SOCKET_ERROR'));
      if (recvBuf.length) queueMicrotask(drain);

      resolve({
        isClosed: () => closed || socket.destroyed,
        request({ method = 'GET', path: reqPath, headers: reqHeaders = {}, body = null, signal = null }) {
          if (closed || socket.destroyed) return Promise.reject(new Error('TUNNEL_CLOSED'));
          seq = (seq + 1) & 0x7fffffff;
          if (seq === 0) seq = 1;
          const streamId = seq;

          return new Promise((resStream, rejStream) => {
            let status = 200;
            let respHeaders = {};
            const chunks = [];
            let done = false;
            let dispatched = false;

            const finishErr = (code, errStatus = null) => {
              if (done) return;
              done = true;
              streams.delete(streamId);
              if (code === 'HOST_OFFLINE' || errStatus === 502) {
                resStream(new Response(JSON.stringify({ error: '目标电脑控制台当前离线', code: 'HOST_OFFLINE' }), {
                  status: 502,
                  headers: { 'content-type': 'application/json; charset=utf-8' },
                }));
                return;
              }
              if (code === 'DEVICE_REVOKED' || errStatus === 403) {
                resStream(new Response(JSON.stringify({ error: '该设备已被控制台解除授权', code: 'DEVICE_REVOKED' }), {
                  status: 403,
                  headers: { 'content-type': 'application/json; charset=utf-8' },
                }));
                return;
              }
              const e = new Error(`MUX_${code}`);
              e.code = code;
              e.requestDispatched = dispatched;
              rejStream(e);
            };

            if (signal) {
              if (signal.aborted) { finishErr('ABORTED'); return; }
              signal.addEventListener('abort', () => {
                sendRaw(0x02, encodeMuxPacket(MUX_FRAME.STREAM_RST, streamId));
                finishErr('ABORTED');
              }, { once: true });
            }

            streams.set(streamId, {
              onHeaders(h) {
                status = Number(h?.status) || 200;
                respHeaders = h?.headers && typeof h.headers === 'object' ? h.headers : {};
              },
              onData(chunk) { chunks.push(Buffer.from(chunk)); },
              onEnd() {
                if (done) return;
                done = true;
                const flatHeaders = new Headers();
                for (const [k, v] of Object.entries(respHeaders)) {
                  if (Array.isArray(v)) {
                    for (const item of v) flatHeaders.append(k, String(item));
                  } else if (typeof v === 'string') {
                    flatHeaders.set(k, v);
                  }
                }
                const merged = Buffer.concat(chunks);
                resStream(new Response([204, 304].includes(status) ? null : merged, { status, headers: flatHeaders }));
              },
              onReset: finishErr,
            });

            dispatched = true;
            sendRaw(0x02, encodeMuxPacket(
              MUX_FRAME.STREAM_OPEN,
              streamId,
              Buffer.from(JSON.stringify({ method, path: reqPath, headers: reqHeaders }), 'utf8'),
            ));
            if (body && body.length) {
              sendRaw(0x02, encodeMuxPacket(MUX_FRAME.STREAM_DATA, streamId, body));
            }
            sendRaw(0x02, encodeMuxPacket(MUX_FRAME.STREAM_END, streamId));
          });
        },
        close(reason = 'CLIENT_CLOSE') {
          if (!closed && !socket.destroyed) {
            try { sendRaw(0x08); } catch { /* ignore */ }
          }
          shutdown(reason);
        },
      });
    });
    req.end();
  });
}

function ensureDeviceInstallId(dir) {
  const fallback = `inst_${randomBytes(12).toString('hex')}`;
  if (!dir) return fallback;
  const file = path.join(dir, 'vpn-install-id.txt');
  try {
    if (existsSync(file)) {
      const existing = readFileSync(file, 'utf8').trim();
      if (/^[A-Za-z0-9._:-]{8,128}$/.test(existing)) return existing;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(file, `${fallback}\n`, { mode: 0o600 });
    return fallback;
  } catch {
    return fallback;
  }
}

async function readBodyBuffer(body) {
  if (body == null) return null;
  if (Buffer.isBuffer(body)) return body;
  if (typeof body === 'string') return Buffer.from(body, 'utf8');
  if (body instanceof Uint8Array) return Buffer.from(body);
  if (typeof body.getReader === 'function') {
    const reader = body.getReader();
    const parts = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) parts.push(Buffer.from(value));
    }
    return Buffer.concat(parts);
  }
  return Buffer.from(String(body), 'utf8');
}

function normalizeHeadersObject(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function') {
    headers.forEach((v, k) => { out[String(k).toLowerCase()] = String(v); });
    return out;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined && v !== null) out[String(k).toLowerCase()] = String(v);
  }
  return out;
}

const DEFAULT_FETCH = (...args) => globalThis.fetch(...args);
const TRANSPORT_OFFLINE_CODES = new Set([
  'HOST_OFFLINE', 'SOCKET_CLOSE', 'SOCKET_END', 'SOCKET_ERROR', 'REMOTE_CLOSE', 'BUFFER_OVERFLOW',
]);
const PRE_CONNECT_ERROR_CODES = new Set([
  'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EADDRNOTAVAIL',
]);

async function isTransportOffline502(res) {
  if (!res || res.status !== 502) return false;
  const type = res.headers?.get?.('content-type') || '';
  if (!/^application\/json(?:;|$)/i.test(type)) return true;
  const payload = await res.clone().json().catch(() => null);
  if (!payload || typeof payload !== 'object') return true;
  return TRANSPORT_OFFLINE_CODES.has(payload.code);
}

function isPreConnectError(err) {
  const code = err?.cause?.code || err?.code || '';
  return PRE_CONNECT_ERROR_CODES.has(code);
}

function probeDirectTcpReachable(origin, timeoutMs, signal = null) {
  if (signal?.aborted) return Promise.resolve(false);
  let parsed;
  try { parsed = new URL(origin); } catch { return Promise.resolve(false); }
  const host = parsed.hostname.replace(/^\[|\]$/g, '');
  const port = Number(parsed.port) || (parsed.protocol === 'https:' ? 443 : 80);
  return new Promise(resolve => {
    let settled = false;
    const sock = net.connect({ host, port });
    const finish = ok => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const onAbort = () => finish(false);
    signal?.addEventListener('abort', onAbort, { once: true });
    sock.setTimeout(Math.max(50, Number(timeoutMs) || 1500), () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

const RELAY_TICKET_ERROR_CODES = new Set(['INVALID_TICKET', 'INSTALL_ID_MISMATCH', 'TOKEN_TICKET_MISMATCH']);

// 上层（binding-store / main）把所有 401 都视为设备撤权并自动解绑，因此中转票据失败耗尽重试后必须返回 502 而非 401。
function relayAuthUnavailableResponse() {
  return new Response(JSON.stringify({ error: '官方中转通道鉴权暂未通过，正在自动重连', code: 'RELAY_AUTH_FAILED' }), {
    status: 502,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export function createVpnClientBridge({
  dir = null,
  fetchImpl = DEFAULT_FETCH,
  directTimeoutMs = 1500,
  onRouteChange = null,
  onRevoked = null,
} = {}) {
  const usesDefaultFetch = fetchImpl === DEFAULT_FETCH;
  const deviceInstallId = ensureDeviceInstallId(dir);
  const peers = new Map(); // consoleId -> peerMeta & active tunnel
  const directBlockedTest = new Set();

  function setRouteState(consoleId, nextState) {
    const entry = peers.get(consoleId);
    const label = formatVpnRouteLabel(nextState);
    if (entry) {
      const changed = entry.routeState !== nextState;
      entry.routeState = nextState;
      entry.routeLabel = label;
      if (changed) {
        try { onRouteChange?.({ consoleId, state: nextState, label }); } catch { /* ignore */ }
      }
    }
    return { state: nextState, label };
  }

  function registerConsolePeer(meta = {}) {
    const peerId = typeof meta.peerId === 'string' && meta.peerId.trim() ? meta.peerId.trim() : null;
    const consoleId = meta.consoleId || (peerId ? consoleIdForPeer(peerId) : null);
    if (!consoleId) return null;
    const prev = peers.get(consoleId);
    if (prev) {
      // 原地更新保持 peers 中的规范引用稳定：并发请求的握手清理闭包不会写到已脱表的旧对象上
      const incomingTicket = meta.vpnTicket !== undefined ? meta.vpnTicket : (prev.vpnTicket || null);
      if (incomingTicket && incomingTicket !== prev.rejectedVpnTicket) {
        prev.rejectedVpnTicket = null;
        prev.vpnTicket = incomingTicket;
      } else if (!incomingTicket) {
        prev.rejectedVpnTicket = null;
        prev.vpnTicket = null;
      } else {
        // 调用方仍传回同一个已被中转拒绝的票据（如保险库旧值）：保持不携带票据，直接用主机指纹
        prev.vpnTicket = null;
      }
      prev.hostPubKeyFp = meta.hostPubKeyFp || prev.hostPubKeyFp || null;
      prev.lanOrigin = meta.lanOrigin !== undefined ? meta.lanOrigin : (prev.lanOrigin || null);
      prev.vpnRoute = meta.vpnRoute !== undefined ? meta.vpnRoute : (prev.vpnRoute || null);
      prev.deviceToken = meta.deviceToken !== undefined ? meta.deviceToken : (prev.deviceToken || null);
      if (Array.isArray(meta.directEndpoints)) prev.directEndpoints = [...meta.directEndpoints];
      prev.revoked = false;
      return prev;
    }
    const initialState = !peerId ? 'custom-domain' : (meta.lanOrigin ? 'p2p' : 'relay');
    const next = {
      consoleId,
      peerId,
      hostPubKeyFp: meta.hostPubKeyFp || null,
      lanOrigin: meta.lanOrigin !== undefined ? meta.lanOrigin : null,
      vpnRoute: meta.vpnRoute !== undefined ? meta.vpnRoute : null,
      vpnTicket: meta.vpnTicket !== undefined ? meta.vpnTicket : null,
      rejectedVpnTicket: null,
      deviceToken: meta.deviceToken !== undefined ? meta.deviceToken : null,
      directEndpoints: Array.isArray(meta.directEndpoints) ? [...meta.directEndpoints] : [],
      tunnel: null,
      tunnelPromise: null,
      tunnelPromiseWithoutTicket: null,
      revoked: false,
      routeState: initialState,
      routeLabel: formatVpnRouteLabel(initialState),
    };
    peers.set(consoleId, next);
    return next;

  }

  function disconnectConsolePeer(consoleIdOrObj, reason = 'UNBOUND') {
    const consoleId = typeof consoleIdOrObj === 'object' && consoleIdOrObj
      ? consoleIdOrObj.consoleId
      : consoleIdOrObj;
    const entry = peers.get(consoleId);
    if (!entry) return;
    if (entry.tunnel) {
      try { entry.tunnel.close(reason); } catch { /* ignore */ }
      entry.tunnel = null;
    }
    entry.tunnelPromise = null;
    peers.delete(consoleId);
    directBlockedTest.delete(consoleId);
  }

  function markPeerRevoked(consoleId) {
    const entry = peers.get(consoleId);
    if (!entry) return;
    entry.revoked = true;
    entry.vpnTicket = null;
    entry.deviceToken = null;
    if (entry.tunnel) {
      try { entry.tunnel.close('DEVICE_REVOKED'); } catch { /* ignore */ }
      entry.tunnel = null;
    }
    entry.tunnelPromise = null;
    try { onRevoked?.(consoleId); } catch { /* ignore */ }
  }

  function buildRelayAuthHeaders(entry, extraHeaders = {}) {
    const token = extraHeaders['x-device-token'] || entry.deviceToken || '';
    const out = {
      ...extraHeaders,
      'x-device-install-id': deviceInstallId,
    };
    if (token) out['x-device-token'] = token;
    if (entry.vpnTicket) out['x-vpn-ticket'] = entry.vpnTicket;
    else if (entry.hostPubKeyFp) out['x-vpn-peer-fp'] = entry.hostPubKeyFp;
    return out;
  }

  function markEntryTicketRejected(entry) {
    if (entry.vpnTicket) entry.rejectedVpnTicket = entry.vpnTicket;
    entry.vpnTicket = null;
  }

  async function refreshRendezvous(entry) {
    if (!entry?.vpnRoute || !entry?.peerId) return null;
    const base = entry.vpnRoute.replace(/\/$/, '');
    try {
      const rdvUrl = `${base}/v1/peers/${encodeURIComponent(entry.peerId)}/rendezvous`;
      let res = await fetchImpl(rdvUrl, {
        method: 'GET',
        headers: buildRelayAuthHeaders(entry),
        signal: AbortSignal.timeout(2000),
      });
      if (res.status === 401 && entry.vpnTicket && entry.hostPubKeyFp) {
        const errBody = await res.clone().json().catch(() => ({}));
        if (RELAY_TICKET_ERROR_CODES.has(errBody?.code)) {
          markEntryTicketRejected(entry);
          res = await fetchImpl(rdvUrl, {
            method: 'GET',
            headers: buildRelayAuthHeaders(entry),
            signal: AbortSignal.timeout(2000),
          });
        }
      }
      if (res.status === 403 || res.status === 401) {
        const errJson = await res.json().catch(() => ({}));
        if (errJson?.code === 'DEVICE_REVOKED') markPeerRevoked(entry.consoleId);
        return null;
      }
      if (!res.ok) return null;
      const data = await res.json();
      if (Array.isArray(data?.directEndpoints) && data.directEndpoints.length) {
        entry.directEndpoints = data.directEndpoints;
        if (!entry.lanOrigin) entry.lanOrigin = data.directEndpoints[0];
      }
      return data;
    } catch {
      return null;
    }
  }

  async function getOrOpenTunnel(entry, tokenOverride = '', withoutTicket = false) {
    if (entry.revoked) return null;
    const promiseKey = withoutTicket ? 'tunnelPromiseWithoutTicket' : 'tunnelPromise';
    if (entry.tunnel && !entry.tunnel.isClosed()) return entry.tunnel;
    // 无票据重试绝不复用仍在途的带票据握手（它注定会 401）
    if (entry[promiseKey]) return entry[promiseKey];
    const headerEntry = withoutTicket ? { ...entry, vpnTicket: null } : entry;
    const authHeaders = buildRelayAuthHeaders(headerEntry, tokenOverride ? { 'x-device-token': tokenOverride } : {});
    let openedTunnel = null;
    const p = openDeviceMuxTunnel(entry.vpnRoute, entry.peerId, authHeaders, {
      onRevoke: () => markPeerRevoked(entry.consoleId),
      onDisconnect: () => {
        if (entry[promiseKey] === p) entry[promiseKey] = null;
        if (openedTunnel && entry.tunnel === openedTunnel) entry.tunnel = null;
      },
    }).then(tun => {
      openedTunnel = tun;
      const isCurrent = entry[promiseKey] === p;
      if (isCurrent) entry[promiseKey] = null;
      if (isCurrent || !entry.tunnel || entry.tunnel.isClosed()) entry.tunnel = tun;
      return tun;
    }).catch(err => {
      if (entry[promiseKey] === p) entry[promiseKey] = null;
      throw err;
    });
    entry[promiseKey] = p;
    return p;
  }

  async function fetchForConsole(consoleOrMeta, pathOrUrl, init = {}) {
    const rawTarget = typeof pathOrUrl === 'string' ? pathOrUrl : String(pathOrUrl?.url || pathOrUrl);
    let pathnameAndSearch = rawTarget;
    if (/^https?:\/\//i.test(rawTarget)) {
      const u = new URL(rawTarget);
      pathnameAndSearch = `${u.pathname}${u.search}`;
    }

    const peerId = consoleOrMeta?.peerId || null;
    if (!peerId) {
      const origin = consoleOrMeta?.origin;
      return fetchImpl(new URL(pathnameAndSearch, origin).toString(), init);
    }

    const consoleId = consoleOrMeta.id || consoleOrMeta.consoleId || consoleIdForPeer(peerId);
    const safePath = validateAppVpnForwardPath(pathnameAndSearch);
    if (!safePath) {
      return new Response(JSON.stringify({
        error: '客户端应用级 VPN 通道仅允许访问 /api/mobile/* 设备接口，严禁访问管理后台',
        code: 'APP_VPN_FORBIDDEN_PATH',
      }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const entry = registerConsolePeer({
      consoleId,
      peerId,
      hostPubKeyFp: consoleOrMeta.hostPubKeyFp,
      lanOrigin: consoleOrMeta.lanOrigin,
      vpnRoute: consoleOrMeta.vpnRoute,
      vpnTicket: consoleOrMeta.vpnTicket,
      deviceToken: consoleOrMeta.deviceToken,
    });

    if (entry.revoked) {
      return new Response(JSON.stringify({ error: '设备授权已被吊销，请重新绑定', code: 'DEVICE_REVOKED' }), {
        status: 403,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    const method = String(init.method || 'GET').toUpperCase();
    const isReadOnly = method === 'GET' || method === 'HEAD';
    const inHeaders = normalizeHeadersObject(init.headers);
    const token = inHeaders['x-device-token'] || entry.deviceToken || '';
    if (token) entry.deviceToken = token;
    const bodyBuf = isReadOnly ? null : await readBodyBuffer(init.body);

    // 1) 同网点对点直连优先（非幂等写请求先以 TCP 预检确认直连端口可达，发出后不再因短超时中断或跨通道二次重发）
    if (!directBlockedTest.has(consoleId)) {
      if (!entry.lanOrigin && entry.vpnRoute) {
        await refreshRendezvous(entry);
      }
      const candidates = [...new Set([entry.lanOrigin, ...(entry.directEndpoints || [])].filter(Boolean))];
      for (const directOrigin of candidates) {
        if (init.signal?.aborted) {
          throw init.signal.reason || new DOMException('Aborted', 'AbortError');
        }
        if (!isReadOnly && usesDefaultFetch) {
          const reachable = await probeDirectTcpReachable(directOrigin, directTimeoutMs, init.signal);
          if (!reachable) {
            if (init.signal?.aborted) {
              throw init.signal.reason || new DOMException('Aborted', 'AbortError');
            }
            continue;
          }
        }
        try {
          const directSignal = isReadOnly
            ? (init.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(directTimeoutMs)]) : AbortSignal.timeout(directTimeoutMs))
            : (init.signal || AbortSignal.timeout(30000));
          const directRes = await fetchImpl(`${directOrigin.replace(/\/$/, '')}${safePath}`, {
            method,
            headers: {
              ...inHeaders,
              ...(token ? { 'x-device-token': token } : {}),
            },
            ...(bodyBuf ? { body: bodyBuf } : {}),
            signal: directSignal,
          });
          entry.lanOrigin = directOrigin;
          if (directRes.status === 401 || directRes.status === 403) {
            const cloneJson = await directRes.clone().json().catch(() => ({}));
            if (directRes.status === 401 || cloneJson?.code === 'DEVICE_REVOKED') {
              markPeerRevoked(consoleId);
            }
          } else if (directRes.status === 502 && await isTransportOffline502(directRes)) {
            setRouteState(consoleId, 'offline');
            if (isReadOnly) continue;
            return directRes;
          }
          setRouteState(consoleId, 'p2p');
          return directRes;
        } catch (directErr) {
          if (init.signal?.aborted) throw directErr;
          if (!isReadOnly && !isPreConnectError(directErr)) {
            return new Response(JSON.stringify({
              error: '请求已向局域网控制台发出但连接中断，为避免重复创建或重复执行未自动重发，请刷新确认结果',
              code: 'REQUEST_OUTCOME_UNCERTAIN',
            }), {
              status: 502,
              headers: { 'content-type': 'application/json; charset=utf-8' },
            });
          }
          // 直连在建连前不可达（跨网/切 5G/防火墙拦截），立即无缝回退官方兜底中转
        }
      }
    }

    // 2) 官方 vpn-service 多路复用隧道与 HTTP 中转无缝兜底
    if (!entry.vpnRoute) {
      setRouteState(consoleId, 'offline');
      return new Response(JSON.stringify({ error: '目标电脑控制台当前不可达', code: 'HOST_OFFLINE' }), {
        status: 502,
        headers: { 'content-type': 'application/json; charset=utf-8' },
      });
    }

    // 优先走 RFC 6455 多路复用长连接隧道（支持中转端毫秒级推送 CONTROL_REVOKE 掐断）
    let retryMuxWithoutTicket = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const withoutTicket = attempt === 1;
      if (withoutTicket && !retryMuxWithoutTicket) break;
      try {
        const tun = await getOrOpenTunnel(entry, token, withoutTicket);
        if (!tun) break;
        const muxRes = await tun.request({
          method,
          path: safePath,
          headers: {
            ...inHeaders,
            ...(token ? { 'x-device-token': token } : {}),
          },
          body: bodyBuf,
          signal: init.signal || null,
        });
        if (muxRes.status === 401 && !withoutTicket && entry.hostPubKeyFp) {
          const firstJson = await muxRes.clone().json().catch(() => ({}));
          if (RELAY_TICKET_ERROR_CODES.has(firstJson?.code)) {
            retryMuxWithoutTicket = true;
            markEntryTicketRejected(entry);
            if (entry.tunnel === tun) entry.tunnel = null;
            try { tun.close('TICKET_RETRY'); } catch { /* ignore */ }
            continue;
          }
        }
        if (muxRes.status === 502) {
          setRouteState(consoleId, await isTransportOffline502(muxRes) ? 'offline' : 'relay');
          return muxRes;
        }
        if (muxRes.status === 401 || muxRes.status === 403) {
          const cloneJson = await muxRes.clone().json().catch(() => ({}));
          if (muxRes.status === 401 && RELAY_TICKET_ERROR_CODES.has(cloneJson?.code)) {
            setRouteState(consoleId, 'offline');
            return relayAuthUnavailableResponse();
          }
          if (muxRes.status === 401 || cloneJson?.code === 'DEVICE_REVOKED') {
            markPeerRevoked(consoleId);
          }
          return muxRes;
        }
        setRouteState(consoleId, 'relay');
        return muxRes;
      } catch (err) {
        if (init.signal?.aborted) throw err;
        if (err?.status === 401) {
          // 中转隧道握手 401 来自票据/通道鉴权（真实设备撤权由中转返回 403）：先去票据回退重试
          if (!withoutTicket && entry.hostPubKeyFp) {
            retryMuxWithoutTicket = true;
            markEntryTicketRejected(entry);
            continue;
          }
          setRouteState(consoleId, 'offline');
          return relayAuthUnavailableResponse();
        }
        if (err?.status === 403) {
          markPeerRevoked(consoleId);
          return new Response(JSON.stringify({ error: '设备授权已失效或已被解除授权', code: 'DEVICE_REVOKED' }), {
            status: 403,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        if (!isReadOnly && err?.requestDispatched) {
          return new Response(JSON.stringify({
            error: '请求已通过官方中转发出但连接中断，为避免重复创建或重复执行未自动重发，请刷新确认结果',
            code: 'REQUEST_OUTCOME_UNCERTAIN',
          }), {
            status: 502,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }
        break;
      }
    }

    // HTTP /v1/relay/<peerId> 兜底转发
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const withoutTicket = attempt === 1;
      try {
        const relayBase = entry.vpnRoute.replace(/\/$/, '');
        const headerEntry = withoutTicket ? { ...entry, vpnTicket: null } : entry;
        const relayRes = await fetchImpl(`${relayBase}/v1/relay/${encodeURIComponent(entry.peerId)}${safePath}`, {
          method,
          headers: buildRelayAuthHeaders(headerEntry, inHeaders),
          ...(bodyBuf ? { body: bodyBuf } : {}),
          signal: init.signal || AbortSignal.timeout(isReadOnly ? 15000 : 30000),
        });
        const cloneJson = (relayRes.status === 401 || relayRes.status === 403) ? await relayRes.clone().json().catch(() => ({})) : null;
        if (relayRes.status === 401 && RELAY_TICKET_ERROR_CODES.has(cloneJson?.code)) {
          if (!withoutTicket && entry.hostPubKeyFp) {
            markEntryTicketRejected(entry);
            continue;
          }
          setRouteState(consoleId, 'offline');
          return relayAuthUnavailableResponse();
        }
        if (relayRes.status === 502) {
          setRouteState(consoleId, await isTransportOffline502(relayRes) ? 'offline' : 'relay');
          return relayRes;
        }
        if (relayRes.status === 401 || relayRes.status === 403) {
          if (relayRes.status === 401 || cloneJson?.code === 'DEVICE_REVOKED') {
            markPeerRevoked(consoleId);
          }
          return relayRes;
        }
        setRouteState(consoleId, 'relay');
        return relayRes;
      } catch (relayErr) {
        if (init.signal?.aborted) throw relayErr;
        break;
      }
    }
    setRouteState(consoleId, 'offline');
    return new Response(JSON.stringify({ error: '无法连接官方中转与目标控制台', code: 'HOST_OFFLINE' }), {
      status: 502,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    });
  }

  function probeLanUdp({ host = '255.255.255.255', udpPort = DEFAULT_WIFI_DISCOVERY_UDP_PORT, timeoutMs = 800 } = {}) {
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket('udp4');
      let settled = false;
      const finish = (err, data) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { sock.close(); } catch { /* ignore */ }
        if (err) reject(err);
        else resolve(data);
      };
      const timer = setTimeout(() => finish(new Error('局域网发现超时')), timeoutMs);
      sock.on('error', err => finish(err));
      sock.on('message', (msg, rinfo) => {
        try {
          const parsed = JSON.parse(msg.toString('utf8'));
          if (parsed?.protocol === 'nomoto-wifi-pair-v1') {
            finish(null, { hello: parsed, remoteAddress: rinfo?.address || null });
          }
        } catch { /* ignore unrelated packet */ }
      });
      sock.bind(0, () => {
        if (host === '255.255.255.255') {
          try { sock.setBroadcast(true); } catch { /* ignore */ }
        }
        const probe = Buffer.from(DISCOVER_PROBE_MAGIC, 'utf8');
        sock.send(probe, udpPort, host, err => {
          if (err) finish(err);
        });
      });
    });
  }

  async function discoverLanConsoles({ host = '255.255.255.255', udpPort = null, tcpPort = null, timeoutMs = 800 } = {}) {
    const effectiveUdpPort = udpPort ?? (!tcpPort ? DEFAULT_WIFI_DISCOVERY_UDP_PORT : null);
    if (effectiveUdpPort) {
      try {
        const { hello, remoteAddress } = await probeLanUdp({ host, udpPort: effectiveUdpPort, timeoutMs });
        const resolvedHost = host === '255.255.255.255'
          ? (remoteAddress || '127.0.0.1')
          : host;
        return {
          found: true,
          host: resolvedHost,
          tcpPort: hello.tcpPort || tcpPort,
          consoleId: hello.consoleId,
          consoleName: hello.consoleName || '同 Wi-Fi 控制台',
          peerId: hello.peerId || null,
          hostPubKeyFp: hello.hostPubKeyFp || null,
          expiresAt: hello.expiresAt || null,
          challenge: hello,
        };
      } catch {
        if (!tcpPort) return { found: false };
      }
    }
    if (tcpPort && host && host !== '255.255.255.255') {
      try {
        const res = await fetchImpl(`http://${host}:${tcpPort}/pair/discover`, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return { found: false };
        const hello = await res.json();
        return {
          found: true,
          host,
          tcpPort: hello.tcpPort || tcpPort,
          consoleId: hello.consoleId,
          consoleName: hello.consoleName || '同 Wi-Fi 控制台',
          peerId: hello.peerId || null,
          hostPubKeyFp: hello.hostPubKeyFp || null,
          expiresAt: hello.expiresAt || null,
          challenge: hello,
        };
      } catch {
        return { found: false };
      }
    }
    return { found: false };
  }

  async function pairWithSixDigitCode({
    host = '127.0.0.1',
    udpPort = null,
    tcpPort = null,
    pairCode,
    name = 'NoMoTo 客户端',
    platform = 'macOS',
  } = {}) {
    const cleanPin = String(pairCode ?? '').replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanPin)) {
      throw Object.assign(new Error('请输入电脑屏幕上的 6 位数字对位码'), { status: 400, code: 'PAIR_CODE_FORMAT' });
    }
    let resolvedHost = host;
    let resolvedTcpPort = tcpPort;
    let challenge = null;
    if (!resolvedTcpPort) {
      const disc = await discoverLanConsoles({ host, udpPort: udpPort ?? DEFAULT_WIFI_DISCOVERY_UDP_PORT });
      if (!disc.found || !disc.tcpPort) {
        throw Object.assign(new Error('未在当前同 Wi-Fi 网络发现开启配对窗口的控制台'), { status: 404, code: 'WIFI_NOT_FOUND' });
      }
      resolvedHost = disc.host;
      resolvedTcpPort = disc.tcpPort;
      challenge = disc.challenge;
    }
    const result = await exchangeWifiPairCode({
      host: resolvedHost,
      tcpPort: resolvedTcpPort,
      pairCode: cleanPin,
      name,
      platform,
      deviceInstallId,
      challenge,
    });
    const consoleId = result.peerId ? consoleIdForPeer(result.peerId) : result.consoleId;
    registerConsolePeer({
      consoleId,
      peerId: result.peerId || null,
      hostPubKeyFp: result.hostPubKeyFp || null,
      lanOrigin: result.lanOrigin || null,
      vpnRoute: result.vpnRoute || null,
      vpnTicket: result.vpnTicket || null,
      deviceToken: result.deviceToken,
    });
    setRouteState(consoleId, result.lanOrigin ? 'p2p' : 'relay');
    return {
      ...result,
      consoleId,
      routeState: result.lanOrigin ? 'p2p' : 'relay',
      routeLabel: formatVpnRouteLabel(result.lanOrigin ? 'p2p' : 'relay'),
    };
  }

  async function bindWithOfficialCode({
    bindCode,
    name = 'NoMoTo 客户端',
    platform = 'macOS',
  } = {}) {
    const parsed = parseBindPayload(bindCode);
    if (parsed.kind !== 'official-vpn') {
      throw Object.assign(new Error('不是有效的官方通道绑定码'), { status: 400, code: 'BINDING_INVALID' });
    }
    const relayBase = parsed.route.replace(/\/$/, '');
    const res = await fetchImpl(`${relayBase}/v1/relay/${encodeURIComponent(parsed.peerId)}/api/mobile/bind`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'x-console-request': '1',
        'x-device-install-id': deviceInstallId,
        'x-vpn-peer-fp': parsed.fp,
      },
      body: JSON.stringify({
        backupCode: String(bindCode).trim(),
        name,
        platform,
        deviceInstallId,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw Object.assign(new Error(data.error || `绑定失败（${res.status}）`), {
        status: res.status,
        code: data.code || 'BIND_FAILED',
      });
    }
    const consoleId = consoleIdForPeer(parsed.peerId);
    registerConsolePeer({
      consoleId,
      peerId: parsed.peerId,
      hostPubKeyFp: parsed.fp,
      lanOrigin: data.lanOrigin || null,
      vpnRoute: parsed.route,
      vpnTicket: data.vpnTicket || null,
      deviceToken: data.deviceToken,
    });
    setRouteState(consoleId, 'relay');
    return {
      device: data.device,
      deviceToken: data.deviceToken,
      consoleName: data.consoleName || null,
      consoleId,
      peerId: parsed.peerId,
      hostPubKeyFp: parsed.fp,
      lanOrigin: data.lanOrigin || null,
      vpnRoute: parsed.route,
      vpnTicket: data.vpnTicket || null,
      routeState: 'relay',
      routeLabel: formatVpnRouteLabel('relay'),
    };
  }

  function getRouteState(consoleId, { hasPeer = true } = {}) {
    const entry = peers.get(consoleId);
    if (!entry) {
      const fallback = hasPeer ? 'offline' : 'custom-domain';
      return { state: fallback, label: formatVpnRouteLabel(fallback) };
    }
    return { state: entry.routeState, label: entry.routeLabel };
  }

  function asWebBridge() {
    return {
      getInstallId: () => deviceInstallId,
      discoverWifi: opts => discoverLanConsoles(opts),
      exchangeWifiPair: opts => pairWithSixDigitCode(opts),
      bindOfficialCode: opts => bindWithOfficialCode(opts),
      fetchForConsole: (meta, targetPath, init) => fetchForConsole(meta, targetPath, init),
      getRouteState: id => getRouteState(id),
      disconnectPeer: id => disconnectConsolePeer(id),
    };
  }

  return {
    deviceInstallId,
    registerConsolePeer,
    disconnectConsolePeer,
    discoverLanConsoles,
    pairWithSixDigitCode,
    bindWithOfficialCode,
    fetchForConsole,
    getRouteState,
    setDirectBlockedForTest(consoleId, blocked) {
      if (blocked) directBlockedTest.add(consoleId);
      else directBlockedTest.delete(consoleId);
    },
    asWebBridge,
    close() {
      for (const id of [...peers.keys()]) disconnectConsolePeer(id, 'BRIDGE_CLOSING');
    },
  };
}
