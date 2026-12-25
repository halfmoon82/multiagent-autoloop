// 同 Wi-Fi 10 分钟显式窗口局域网发现与 6 位对位码 X25519 + HKDF-SHA256 / AES-256-GCM 零明文令牌配对核。
import http from 'node:http';
import dgram from 'node:dgram';
import os from 'node:os';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { consoleIdForPeer, DeviceAuthError } from './device-auth.mjs';

export const WIFI_PAIR_WINDOW_MS = 10 * 60 * 1000;
const DISCOVER_PROBE_MAGIC = 'NOMOTO_WIFI_DISCOVER_V1';
const MAX_CHALLENGES = 256;
const MAX_BODY_BYTES = 16 * 1024;
// 关闭监听前先给在途连接一个极短排空窗口，避免内核 accept 队列中已完成握手的连接被 RST。
const TCP_CLOSE_DRAIN_MS = 30;

function normalizeIp(rawIp) {
  if (typeof rawIp !== 'string') return '';
  const trimmed = rawIp.trim().split('%')[0];
  if (trimmed.toLowerCase().startsWith('::ffff:')) return trimmed.slice(7);
  return trimmed;
}

function ipv4ToU32(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let acc = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    acc = ((acc << 8) | n) >>> 0;
  }
  return acc >>> 0;
}

export function isPrivateLanIp(rawIp) {
  const ip = normalizeIp(rawIp);
  const u32 = ipv4ToU32(ip);
  if (u32 === null) return false;
  const a = (u32 >>> 24) & 0xff;
  const b = (u32 >>> 16) & 0xff;
  // 严格限定 RFC 1918 局域网私网段（10/8、172.16/12、192.168/16），排除公网与运营商级 100.64/10 CGNAT。
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isLoopbackIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (ip === '::1') return true;
  const u32 = ipv4ToU32(ip);
  return u32 !== null && ((u32 >>> 24) & 0xff) === 127;
}

export function isSameSubnetLanPeer(remoteIp, networkInterfaces = os.networkInterfaces(), { allowLoopback = false } = {}) {
  const ip = normalizeIp(remoteIp);
  if (!ip) return false;
  if (isLoopbackIp(ip)) return Boolean(allowLoopback);
  if (!isPrivateLanIp(ip)) return false;

  const remoteU32 = ipv4ToU32(ip);
  if (remoteU32 === null) return false;

  const entries = Object.values(networkInterfaces || {}).flat().filter(Boolean);
  for (const entry of entries) {
    const isV4 = entry.family === 'IPv4' || entry.family === 4;
    if (!isV4 || entry.internal) continue;
    if (!isPrivateLanIp(entry.address)) continue;
    const localU32 = ipv4ToU32(entry.address);
    const maskU32 = ipv4ToU32(entry.netmask || '');
    if (localU32 === null || maskU32 === null || maskU32 === 0) continue;
    if (((remoteU32 & maskU32) >>> 0) === ((localU32 & maskU32) >>> 0)) {
      return true;
    }
  }
  return false;
}

export function deriveWifiPairKeys({ sharedSecret, pairCode, challengeId, clientPubKey, serverPubKey }) {
  const ikm = Buffer.concat([
    Buffer.isBuffer(sharedSecret) ? sharedSecret : Buffer.from(sharedSecret),
    Buffer.from(String(pairCode), 'utf8'),
  ]);
  const salt = createHash('sha256')
    .update(`${challengeId}:${clientPubKey}:${serverPubKey}`, 'utf8')
    .digest();
  const clientKey = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('nomoto-wifi-pair-v1:client-req', 'utf8'), 32),
  );
  const serverKey = Buffer.from(
    hkdfSync('sha256', ikm, salt, Buffer.from('nomoto-wifi-pair-v1:server-res', 'utf8'), 32),
  );
  return { clientKey, serverKey };
}

export function encryptWifiEnvelope(key, payloadObj, aadText) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aadText, 'utf8'));
  const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64url'),
    ciphertext: ciphertext.toString('base64url'),
    tag: tag.toString('base64url'),
  };
}

export function decryptWifiEnvelope(key, envelope, aadText) {
  if (!envelope || typeof envelope.iv !== 'string' || typeof envelope.ciphertext !== 'string' || typeof envelope.tag !== 'string') {
    throw new Error('加密信封格式不合法');
  }
  const iv = Buffer.from(envelope.iv, 'base64url');
  const ciphertext = Buffer.from(envelope.ciphertext, 'base64url');
  const tag = Buffer.from(envelope.tag, 'base64url');
  if (iv.length !== 12 || tag.length !== 16) throw new Error('加密信封参数长度不合法');
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(Buffer.from(aadText, 'utf8'));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plain.toString('utf8'));
}

function generateEphemeralX25519() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519');
  return {
    publicKeySpkiB64: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey,
  };
}

function computeX25519Secret(privateKeyObj, peerSpkiB64) {
  const privKey = privateKeyObj.type === 'private' ? privateKeyObj : createPrivateKey(privateKeyObj);
  const pubKey = createPublicKey({
    key: Buffer.from(peerSpkiB64, 'base64url'),
    format: 'der',
    type: 'spki',
  });
  return diffieHellman({ privateKey: privKey, publicKey: pubKey });
}

function sendJson(res, status, body) {
  if (res.headersSent || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    connection: 'close',
  });
  res.end(payload);
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('配对载荷过大'), { status: 413 });
    chunks.push(chunk);
  }
  if (!size) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export function createWifiPairManager({
  deviceAuth,
  now = () => new Date(),
  getNetworkInterfaces = () => os.networkInterfaces(),
  allowLoopback = false,
  bindHost = '0.0.0.0',
  enableUdp = true,
} = {}) {
  if (!deviceAuth) throw new Error('createWifiPairManager 需要传入 deviceAuth');

  let current = null;

  function stopListenersSync(win, { destroyConnections = true, reason = 'manual' } = {}) {
    if (!win) return;
    if (!win.closedReason) win.closedReason = reason;
    if (win.timer) {
      clearTimeout(win.timer);
      win.timer = null;
    }
    if (win.udpListening && win.udpSocket) {
      win.udpListening = false;
      try { win.udpSocket.close(); } catch { /* ignore */ }
    }
    if (win.tcpListening && win.tcpServer) {
      const srv = win.tcpServer;
      win.tcpListening = false;
      // 逻辑端口已立即归零（win.tcpListening = false），后续请求只会收到精确的 409/403/410；
      // 底层监听 socket 延迟一个极短排空窗口、并在下一轮 I/O 轮询后的 setImmediate 再关闭，
      // 让已完成 TCP 三次握手但尚在系统 accept 队列中的并发连接先被 Node 接收并返回明确状态码，
      // 避免 server.close() / closeAllConnections() 直接重置内核 backlog 与刚建立的在途连接（ECONNRESET）。
      let tcpClosed = false;
      const closeNow = () => {
        if (tcpClosed) return;
        tcpClosed = true;
        try { srv.closeAllConnections?.(); } catch { /* ignore */ }
        try { srv.close(); } catch { /* ignore */ }
      };
      setTimeout(() => setImmediate(closeNow), TCP_CLOSE_DRAIN_MS).unref?.();
    }
    win.challenges.clear();
    if (current === win) current = null;
  }

  const unsubInvalidated = typeof deviceAuth.onBindingInvalidated === 'function'
    ? deviceAuth.onBindingInvalidated((bindingId, reason) => {
        if (current && current.bindingId === bindingId) {
          // 若当前正处于 HTTP 握手回包中，先立即关闭监听端口归零，保留在途响应返回精确 200/409/403 后断开。
          stopListenersSync(current, {
            destroyConnections: !current.inFlightResponses,
            reason: reason || 'consumed',
          });
        }
      })
    : () => {};

  function activePortCount() {
    if (!current) return 0;
    return (current.tcpListening ? 1 : 0) + (current.udpListening ? 1 : 0);
  }

  function getStatus() {
    const ports = activePortCount();
    if (!current || ports === 0) {
      return {
        active: false,
        listeningPorts: 0,
        tcpPort: null,
        udpPort: null,
        bindingId: null,
        expiresAt: null,
      };
    }
    return {
      active: true,
      listeningPorts: ports,
      tcpPort: current.tcpPort,
      udpPort: current.udpPort,
      bindingId: current.bindingId,
      expiresAt: current.expiresAt,
    };
  }

  async function closeWindow() {
    const win = current;
    if (!win) return;
    const srv = win.tcpListening ? win.tcpServer : null;
    stopListenersSync(win, { destroyConnections: true });
    if (srv) {
      await new Promise(resolve => {
        try { srv.once('close', resolve); } catch { resolve(); }
        setTimeout(resolve, TCP_CLOSE_DRAIN_MS + 50).unref?.();
      });
    }
  }

  async function openWindow({
    bindingId = null,
    consoleId = null,
    consoleName = null,
    peerId = null,
    hostPubKeyFp = null,
    lanOrigin = null,
    vpnRoute = null,
    issueVpnTicket = null,
    tcpPort = 0,
    udpPort = 0,
    ttlMs = WIFI_PAIR_WINDOW_MS,
  } = {}) {
    await closeWindow();

    const slot = deviceAuth.getActivePairSlot(bindingId);
    if (!slot) {
      throw new DeviceAuthError(410, '没有处于有效期内的待配对凭证，请先生成绑定码', 'BINDING_EXPIRED');
    }

    const slotRemainingMs = Math.max(1, Date.parse(slot.expiresAt) - now().getTime());
    const windowMs = Math.min(slotRemainingMs, Math.max(1, Number(ttlMs) || WIFI_PAIR_WINDOW_MS));
    const expiresAt = new Date(now().getTime() + windowMs).toISOString();
    const resolvedConsoleId = consoleId || (peerId ? consoleIdForPeer(peerId) : `con_${createHash('sha256').update(String(lanOrigin || 'local')).digest('hex').slice(0, 16)}`);

    const win = {
      bindingId: slot.bindingId,
      consoleId: resolvedConsoleId,
      consoleName: consoleName || null,
      peerId: peerId || null,
      hostPubKeyFp: hostPubKeyFp || null,
      lanOrigin: lanOrigin || null,
      vpnRoute: vpnRoute || null,
      issueVpnTicket: typeof issueVpnTicket === 'function' ? issueVpnTicket : null,
      expiresAt,
      tcpServer: null,
      udpSocket: null,
      tcpPort: null,
      udpPort: null,
      tcpListening: false,
      udpListening: false,
      closedReason: null,
      inFlightResponses: 0,
      challenges: new Map(),
      timer: null,
    };

    function mintChallenge() {
      if (win.challenges.size >= MAX_CHALLENGES) {
        const oldest = win.challenges.keys().next().value;
        if (oldest) win.challenges.delete(oldest);
      }
      const challengeId = randomBytes(16).toString('hex');
      const eph = generateEphemeralX25519();
      win.challenges.set(challengeId, {
        challengeId,
        serverPubKey: eph.publicKeySpkiB64,
        serverPrivKey: eph.privateKey,
        createdAt: now().getTime(),
      });
      return {
        protocol: 'nomoto-wifi-pair-v1',
        consoleId: win.consoleId,
        consoleName: win.consoleName,
        peerId: win.peerId,
        hostPubKeyFp: win.hostPubKeyFp,
        tcpPort: win.tcpPort,
        expiresAt: win.expiresAt,
        challengeId,
        serverPubKey: eph.publicKeySpkiB64,
      };
    }

    function checkPeerAllowed(remoteAddress) {
      return isSameSubnetLanPeer(remoteAddress, getNetworkInterfaces(), { allowLoopback });
    }

    const tcpServer = http.createServer(async (req, res) => {
      if (current !== win || !win.tcpListening) {
        if (win.closedReason === 'consumed') {
          sendJson(res, 409, { error: '绑定凭证已使用', code: 'BINDING_ALREADY_USED' });
          return;
        }
        if (win.closedReason === 'pair_max_attempts') {
          sendJson(res, 403, { error: '绑定凭证已作废', code: 'BINDING_DESTROYED' });
          return;
        }
        sendJson(res, 410, { error: '局域网配对窗口已关闭', code: 'WINDOW_CLOSED' });
        return;
      }
      if (!checkPeerAllowed(req.socket?.remoteAddress || '')) {
        sendJson(res, 403, { error: '仅允许同子网私网设备访问局域网配对接口', code: 'FORBIDDEN_LAN_ORIGIN' });
        return;
      }
      if (Date.parse(win.expiresAt) <= now().getTime()) {
        stopListenersSync(win, { destroyConnections: false });
        sendJson(res, 410, { error: '局域网配对窗口已过期', code: 'BINDING_EXPIRED' });
        return;
      }

      const url = new URL(req.url || '/', 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/pair/discover') {
        sendJson(res, 200, mintChallenge());
        return;
      }

      if (req.method === 'POST' && url.pathname === '/pair/exchange') {
        win.inFlightResponses += 1;
        try {
          let body;
          try {
            body = await readJsonBody(req);
          } catch (err) {
            sendJson(res, err.status || 400, { error: '配对请求格式不合法', code: 'INVALID_INPUT' });
            return;
          }

          if (win.closedReason === 'consumed') {
            sendJson(res, 409, { error: '绑定凭证已使用', code: 'BINDING_ALREADY_USED' });
            return;
          }
          if (win.closedReason === 'pair_max_attempts') {
            sendJson(res, 403, { error: '绑定凭证已作废', code: 'BINDING_DESTROYED' });
            return;
          }

          const { challengeId, clientPubKey, iv, ciphertext, tag } = body || {};
          if (typeof challengeId !== 'string' || typeof clientPubKey !== 'string') {
            sendJson(res, 400, { error: '缺少密钥交换参数', code: 'INVALID_INPUT' });
            return;
          }
          const challenge = win.challenges.get(challengeId);
          // 挑战单次消费，彻底阻断重放
          win.challenges.delete(challengeId);
          if (!challenge) {
            sendJson(res, 400, { error: '配对握手挑战不存在或已失效', code: 'CHALLENGE_INVALID' });
            return;
          }

          const activeSlot = deviceAuth.getActivePairSlot(win.bindingId);
          if (!activeSlot) {
            stopListenersSync(win, { destroyConnections: false });
            // 只读状态检查，返回精确的 409 BINDING_ALREADY_USED / 410 BINDING_DESTROYED 状态码，不消费、不计错码
            try {
              deviceAuth.assertPairBindingLive(win.bindingId);
            } catch (err) {
              sendJson(res, err.status || 410, { error: err.message, code: err.code || 'BINDING_EXPIRED' });
              return;
            }
            sendJson(res, 410, { error: '6 位对位码已失效，请重新生成', code: 'BINDING_EXPIRED' });
            return;
          }

          let sharedSecret;
          try {
            sharedSecret = computeX25519Secret(challenge.serverPrivKey, clientPubKey);
          } catch {
            sendJson(res, 400, { error: '客户端临时 X25519 公钥无效', code: 'INVALID_PUBLIC_KEY' });
            return;
          }

          const { clientKey, serverKey } = deriveWifiPairKeys({
            sharedSecret,
            pairCode: activeSlot.pairCode,
            challengeId,
            clientPubKey,
            serverPubKey: challenge.serverPubKey,
          });

          let clientRequest;
          try {
            clientRequest = decryptWifiEnvelope(clientKey, { iv, ciphertext, tag }, `req:${challengeId}`);
          } catch {
            // AEAD 鉴权标签解密失败 = 对端 6 位对位码错误，计入连续失败次数（满 3 次立即销毁整个 bindingId）
            try {
              deviceAuth.recordPairFailure(win.bindingId, 'wifi-pair');
            } catch (failErr) {
              sendJson(res, failErr.status || 401, { error: failErr.message, code: failErr.code || 'PAIR_CODE_INVALID' });
              return;
            }
            sendJson(res, 401, { error: '6 位对位码不正确', code: 'PAIR_CODE_INVALID' });
            return;
          }

          let bound;
          try {
            bound = deviceAuth.consumeLanPairBinding(
              win.bindingId,
              { name: clientRequest?.name, platform: clientRequest?.platform },
              'wifi-pair',
            );
          } catch (consumeErr) {
            sendJson(res, consumeErr.status || 409, {
              error: consumeErr.message,
              code: consumeErr.code || 'BINDING_ALREADY_USED',
            });
            return;
          }

          const vpnTicket = win.issueVpnTicket
            ? win.issueVpnTicket({
                deviceToken: bound.deviceToken,
                deviceId: bound.device?.id || null,
                deviceInstallId: clientRequest?.deviceInstallId || null,
              })
            : null;
          const responseEnvelope = encryptWifiEnvelope(
            serverKey,
            {
              deviceToken: bound.deviceToken,
              device: bound.device,
              consoleId: win.consoleId,
              consoleName: win.consoleName,
              peerId: win.peerId,
              hostPubKeyFp: win.hostPubKeyFp,
              lanOrigin: win.lanOrigin,
              vpnRoute: win.vpnRoute,
              ...(vpnTicket ? { vpnTicket } : {}),
            },
            `res:${challengeId}`,
          );
          stopListenersSync(win, { destroyConnections: false, reason: 'consumed' });
          sendJson(res, 200, responseEnvelope);
        } finally {
          win.inFlightResponses = Math.max(0, win.inFlightResponses - 1);
        }
        return;
      }

      sendJson(res, 404, { error: '不存在的配对路径', code: 'NOT_FOUND' });
    });

    await new Promise((resolve, reject) => {
      tcpServer.once('error', reject);
      tcpServer.listen(tcpPort, bindHost, () => {
        tcpServer.off('error', reject);
        tcpServer.on('error', () => {});
        win.tcpServer = tcpServer;
        win.tcpPort = tcpServer.address().port;
        win.tcpListening = true;
        resolve();
      });
    });

    if (enableUdp) {
      const udpSocket = dgram.createSocket('udp4');
      try {
        udpSocket.on('message', (msg, rinfo) => {
          if (current !== win || !win.udpListening) return;
          // 非同子网私网源 IP 直接静默丢弃，零响应包防公网扫描与反射放大
          if (!checkPeerAllowed(rinfo.address)) return;
          if (Date.parse(win.expiresAt) <= now().getTime()) {
            stopListenersSync(win, { destroyConnections: true });
            return;
          }
          const text = msg.toString('utf8').trim();
          if (!text.startsWith(DISCOVER_PROBE_MAGIC)) return;
          const reply = Buffer.from(JSON.stringify(mintChallenge()), 'utf8');
          try {
            udpSocket.send(reply, rinfo.port, rinfo.address);
          } catch { /* ignore transient send error */ }
        });
        await new Promise((resolve, reject) => {
          udpSocket.once('error', reject);
          udpSocket.bind(udpPort, bindHost, () => {
            udpSocket.off('error', reject);
            udpSocket.on('error', () => { win.udpListening = false; });
            try { udpSocket.setBroadcast(true); } catch { /* ignore on loopback */ }
            win.udpSocket = udpSocket;
            win.udpPort = udpSocket.address().port;
            win.udpListening = true;
            resolve();
          });
        });
      } catch (err) {
        try { udpSocket.close(); } catch { /* ignore */ }
        const srv = win.tcpListening ? win.tcpServer : null;
        stopListenersSync(win, { destroyConnections: true, reason: 'open_failed' });
        if (srv) {
          await new Promise(resolve => {
            try { srv.once('close', resolve); } catch { resolve(); }
            setTimeout(resolve, TCP_CLOSE_DRAIN_MS + 50).unref?.();
          });
        }
        throw err;
      }
    }

    win.timer = setTimeout(() => {
      stopListenersSync(win, { destroyConnections: true });
    }, windowMs);
    win.timer.unref?.();

    current = win;
    return getStatus();
  }

  return {
    openWindow,
    closeWindow,
    activePortCount,
    getStatus,
    dispose() {
      unsubInvalidated();
      return closeWindow();
    },
  };
}

export function discoverWifiPairServer({ host = '255.255.255.255', udpPort, timeoutMs = 800 } = {}) {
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
    const timer = setTimeout(() => finish(new Error('局域网发现超时 (timeout)')), timeoutMs);
    sock.on('error', err => finish(err));
    sock.on('message', msg => {
      try {
        const parsed = JSON.parse(msg.toString('utf8'));
        if (parsed?.protocol === 'nomoto-wifi-pair-v1') finish(null, parsed);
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

export async function exchangeWifiPairCode({
  host,
  tcpPort,
  pairCode,
  name,
  platform,
  deviceInstallId = null,
  challenge = null,
} = {}) {
  const baseUrl = `http://${host}:${tcpPort}`;
  let hello = challenge;
  if (!hello || !hello.challengeId || !hello.serverPubKey) {
    const discRes = await fetch(`${baseUrl}/pair/discover`);
    const discBody = await discRes.json().catch(() => ({}));
    if (!discRes.ok) {
      throw Object.assign(new Error(discBody.error || '局域网配对发现被拒绝'), {
        status: discRes.status,
        code: discBody.code || 'DISCOVER_DENIED',
      });
    }
    hello = discBody;
  }

  const clientEph = generateEphemeralX25519();
  const sharedSecret = computeX25519Secret(clientEph.privateKey, hello.serverPubKey);
  const { clientKey, serverKey } = deriveWifiPairKeys({
    sharedSecret,
    pairCode: String(pairCode ?? '').trim(),
    challengeId: hello.challengeId,
    clientPubKey: clientEph.publicKeySpkiB64,
    serverPubKey: hello.serverPubKey,
  });

  const reqEnvelope = encryptWifiEnvelope(
    clientKey,
    { name, platform, deviceInstallId },
    `req:${hello.challengeId}`,
  );

  const exRes = await fetch(`${baseUrl}/pair/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId: hello.challengeId,
      clientPubKey: clientEph.publicKeySpkiB64,
      ...reqEnvelope,
    }),
  });
  const exBody = await exRes.json().catch(() => ({}));
  if (!exRes.ok) {
    throw Object.assign(new Error(exBody.error || '局域网配对失败'), {
      status: exRes.status,
      code: exBody.code || 'PAIR_FAILED',
    });
  }

  return decryptWifiEnvelope(serverKey, exBody, `res:${hello.challengeId}`);
}
