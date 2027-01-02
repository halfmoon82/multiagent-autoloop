// 移动端官方免域名应用级 VPN 三合一绑定与用户态通道桥适配（受 resolveMobileAsset 自动放行）：
// - 统一按 con_${sha256(peerId).slice(0, 16)} 派生稳定 consoleId（纯 JS 同步 SHA-256，Node 与 WebView 零差异）；
// - 支持同 Wi-Fi 自动发现 + 6 位对位码（wifi-pair / pairCode）加密兑换、无相机一键复制完整备用绑定码（autoloop://bind?...）粘贴连接与扫码连接；
// - 如实维护「点对点直连 / 官方兜底中转 / 目标电脑离线 / 自有域名」四态链路状态，严禁转发非 /api/mobile/* 管理路由。

export const RELAY_TICKET_ERROR_CODES = Object.freeze(['INVALID_TICKET', 'INSTALL_ID_MISMATCH', 'TOKEN_TICKET_MISMATCH']);

function isRelayTicketError(status, code) {
  return status === 401 && RELAY_TICKET_ERROR_CODES.includes(code);
}

// 持续票据鉴权失败必须返回非 401：shell 会话、通知与项目页都把 401 当授权失效处理。
function relayAuthFailedResponse() {
  return new Response(JSON.stringify({
    error: '官方中转通道票据暂未通过校验，正在自动重连',
    code: 'RELAY_AUTH_FAILED',
  }), {
    status: 502,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export const ROUTE_STATES = Object.freeze({
  p2p: '点对点直连',
  relay: '官方兜底中转',
  offline: '目标电脑离线',
  'custom-domain': '自有域名',
});

export function formatRouteStateLabel(mode) {
  return ROUTE_STATES[mode] || ROUTE_STATES['custom-domain'];
}

// 纯 JS 标准 FIPS 180-4 SHA-256：确保 WebView（含同步调用上下文）与 Node createHash('sha256') 输出 100% 一致。
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256HexSync(text) {
  const bytes = new TextEncoder().encode(String(text ?? ''));
  const bitLen = bytes.length * 8;
  const totalLen = (((bytes.length + 9 + 63) >> 6) << 6);
  const padded = new Uint8Array(totalLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < totalLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = ((w[i - 15] >>> 7) | (w[i - 15] << 25)) ^ ((w[i - 15] >>> 18) | (w[i - 15] << 14)) ^ (w[i - 15] >>> 3);
      const s1 = ((w[i - 2] >>> 17) | (w[i - 2] << 15)) ^ ((w[i - 2] >>> 19) | (w[i - 2] << 13)) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0;
      d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7].map(n => n.toString(16).padStart(8, '0')).join('');
}

export function consoleIdForPeer(peerId) {
  const safe = typeof peerId === 'string' ? peerId.trim() : '';
  if (!safe) throw new Error('控制台 peerId 无效');
  return `con_${sha256HexSync(safe).slice(0, 16)}`;
}

export function normalizePairCode(raw) {
  const cleaned = String(raw ?? '').replace(/[\s-]+/g, '');
  if (!/^\d{6}$/.test(cleaned)) {
    const err = new Error('请输入电脑屏幕上的 6 位数字对位码');
    err.code = 'INVALID_PAIR_CODE';
    throw err;
  }
  return cleaned;
}

function normalizeSafeRouteOrigin(raw) {
  const u = new URL(raw);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  const okHttps = u.protocol === 'https:' || u.protocol === 'wss:';
  const okLocal = local && (u.protocol === 'http:' || u.protocol === 'ws:');
  if ((!okHttps && !okLocal) || u.username || u.password || (raw !== u.origin && raw !== `${u.origin}/`)) {
    throw new Error('INVALID_ROUTE');
  }
  return u.origin;
}

export function parseOfficialBindCode(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    const err = new Error('请粘贴完整的备用绑定码或识别二维码');
    err.code = 'INVALID_BIND';
    throw err;
  }
  const value = raw.trim();
  if (/^[0-9a-f]{64}$/.test(value)) {
    return { kind: 'legacy-token', token: value, origin: null, route: null, peerId: null, fp: null, consoleId: null };
  }
  if (/^autoloop:\/\/bind\?token=([0-9a-f]{64})$/.test(value)) {
    const token = value.slice('autoloop://bind?token='.length);
    return { kind: 'legacy-token', token, origin: null, route: null, peerId: null, fp: null, consoleId: null };
  }
  if (value.startsWith('autoloop://bind?')) {
    let u;
    try { u = new URL(value); } catch {
      const err = new Error('绑定码格式无效，请在电脑管理后台重新生成');
      err.code = 'INVALID_BIND';
      throw err;
    }
    const keys = [...u.searchParams.keys()];
    const allowed = new Set(['route', 'peer', 'fp', 'token']);
    if (
      u.username || u.password || u.hash ||
      keys.length !== 4 || keys.some(k => !allowed.has(k))
    ) {
      const err = new Error('绑定码格式无效，请在电脑管理后台重新生成');
      err.code = 'INVALID_BIND';
      throw err;
    }
    const token = u.searchParams.get('token') || '';
    const peerId = (u.searchParams.get('peer') || '').trim();
    const fp = (u.searchParams.get('fp') || '').trim();
    const routeRaw = (u.searchParams.get('route') || '').trim();
    if (!/^[0-9a-f]{64}$/.test(token) || !peerId || !fp || !routeRaw) {
      const err = new Error('官方通道绑定码缺少必要寻址参数');
      err.code = 'INVALID_BIND';
      throw err;
    }
    let route;
    try { route = normalizeSafeRouteOrigin(routeRaw); } catch {
      const err = new Error('官方通道中转地址无效');
      err.code = 'INVALID_BIND';
      throw err;
    }
    return {
      kind: 'official-vpn',
      token,
      origin: null,
      route,
      peerId,
      fp,
      consoleId: consoleIdForPeer(peerId),
    };
  }
  try {
    const u = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
    const m = /^#bind=([0-9a-f]{64})$/.exec(u.hash);
    if (m && !u.username && !u.password && value === `${u.origin}/mobile/${u.hash}` && (u.protocol === 'https:' || (local && u.protocol === 'http:'))) {
      return { kind: 'custom-domain', token: m[1], origin: u.origin, route: null, peerId: null, fp: null, consoleId: null };
    }
  } catch { /* fallthrough */ }
  const err = new Error('请粘贴完整的备用绑定码或二维码内容');
  err.code = 'INVALID_BIND';
  throw err;
}

function validateMobileForwardPath(rawTarget) {
  let pathnameAndSearch = String(rawTarget || '');
  if (/^https?:\/\//i.test(pathnameAndSearch)) {
    try {
      const u = new URL(pathnameAndSearch);
      pathnameAndSearch = `${u.pathname}${u.search}`;
    } catch { return null; }
  }
  if (!pathnameAndSearch.startsWith('/') || pathnameAndSearch.startsWith('//')) return null;
  if (/[\\\0\r\n]/.test(pathnameAndSearch)) return null;
  const qIdx = pathnameAndSearch.indexOf('?');
  const rawPath = (qIdx >= 0 ? pathnameAndSearch.slice(0, qIdx) : pathnameAndSearch).split('#')[0];
  const rawSearch = qIdx >= 0 ? pathnameAndSearch.slice(qIdx).split('#')[0] : '';
  if (rawPath.includes('..') || /%2e|%2f|%5c|%00/i.test(rawPath)) return null;
  if (!rawPath.startsWith('/api/mobile/')) return null;
  return `${rawPath}${rawSearch}`;
}

function normalizePlainHeaders(rawHeaders) {
  const out = {};
  if (!rawHeaders) return out;
  if (typeof Headers !== 'undefined' && rawHeaders instanceof Headers) {
    rawHeaders.forEach((v, k) => { out[k.toLowerCase()] = v; });
    return out;
  }
  if (Array.isArray(rawHeaders)) {
    for (const [k, v] of rawHeaders) {
      if (k) out[String(k).toLowerCase()] = String(v ?? '');
    }
    return out;
  }
  if (typeof rawHeaders === 'object') {
    for (const [k, v] of Object.entries(rawHeaders)) {
      if (v !== undefined && v !== null) out[String(k).toLowerCase()] = String(v);
    }
  }
  return out;
}

function toFetchResponse(raw) {
  if (typeof Response !== 'undefined' && raw instanceof Response) return raw;
  const status = Number(raw?.status) || 502;
  const body = typeof raw?.body === 'string' ? raw.body : JSON.stringify(raw?.body ?? {});
  const headers = raw?.headers && typeof raw.headers === 'object'
    ? raw.headers
    : { 'content-type': 'application/json; charset=utf-8' };
  return new Response(body, { status, headers });
}

export function createMobileVpnTransport({
  bridge = null,
  fetchImpl = (...args) => globalThis.fetch(...args),
  getInstallId = null,
  onRouteChange = null,
} = {}) {
  const resolveBridge = () => bridge
    || (typeof globalThis !== 'undefined'
      ? (globalThis.AutoloopVpn || globalThis.Capacitor?.Plugins?.AutoloopVpn || null)
      : null);
  let fallbackInstallId = null;
  const resolveInstallId = () => {
    if (typeof getInstallId === 'function') return getInstallId();
    const b = resolveBridge();
    if (b && typeof b.getInstallId === 'function') return b.getInstallId();
    if (!fallbackInstallId) {
      const rand = Array.from({ length: 16 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
      fallbackInstallId = `mob_${rand}`;
    }
    return fallbackInstallId;
  };
  const routeStateByConsole = new Map();

  function bindError(status, code, message) {
    const httpStatus = Number.isInteger(status)
      ? status
      : (Number(/绑定失败（(\d{3})）/.exec(String(message || ''))?.[1]) || undefined);
    const mapping = httpStatus === 410 || ['BINDING_EXPIRED', 'BINDING_DESTROYED'].includes(code)
      ? ['BIND_EXPIRED', '绑定码已过期，请重新生成']
      : httpStatus === 409 || code === 'BINDING_ALREADY_USED'
        ? ['BIND_USED', '绑定码已使用，请重新生成']
        : httpStatus === 400 || code === 'BINDING_INVALID'
          ? ['BIND_INVALID', '绑定码无效，请重新生成']
          : ['BIND_FAILED', '无法连接控制台，请检查连接后重试'];
    const error = new Error(mapping[1]);
    error.code = mapping[0];
    if (Number.isInteger(httpStatus)) error.status = httpStatus;
    return error;
  }

  function recordRoute(consoleKey, state) {
    const label = formatRouteStateLabel(state);
    routeStateByConsole.set(consoleKey, { state, label });
    try { onRouteChange?.({ consoleId: consoleKey, state, label }); } catch { /* ignore */ }
    return { state, label };
  }

  return {
    async discoverWifi(options = {}) {
      const b = resolveBridge();
      if (b && typeof b.discoverWifi === 'function') {
        return b.discoverWifi(options);
      }
      return { found: false, reason: 'NO_NATIVE_WIFI_BRIDGE' };
    },

    async pairWithSixDigitCode({ pairCode, name = 'Android 设备', platform = 'Android', host, udpPort, tcpPort } = {}) {
      const cleanCode = normalizePairCode(pairCode);
      const b = resolveBridge();
      if (!b || typeof b.exchangeWifiPair !== 'function') {
        const err = new Error('同 Wi-Fi 6 位码配对需要在已安装的 NoMoTo 客户端内执行，或直接粘贴完整备用绑定码');
        err.code = 'WIFI_BRIDGE_REQUIRED';
        throw err;
      }
      const bound = await b.exchangeWifiPair({ pairCode: cleanCode, name, platform, host, udpPort, tcpPort });
      const cid = bound.peerId ? consoleIdForPeer(bound.peerId) : bound.consoleId;
      recordRoute(cid, bound.lanOrigin ? 'p2p' : 'relay');
      return { ...bound, consoleId: cid };
    },

    async bindWithBackupOrQr({ payloadText, name = 'Android 设备', platform = 'Android' } = {}) {
      const parsed = parseOfficialBindCode(payloadText);
      if (parsed.kind !== 'official-vpn') return null;
      const b = resolveBridge();
      if (b && typeof b.bindOfficialCode === 'function') {
        let bound;
        try {
          bound = await b.bindOfficialCode({ bindCode: String(payloadText).trim(), name, platform });
        } catch (error) {
          throw bindError(error?.status, error?.code, error?.message);
        }
        recordRoute(parsed.consoleId, 'relay');
        return { ...bound, consoleId: parsed.consoleId };
      }
      const installId = resolveInstallId();
      let res;
      try {
        res = await fetchImpl(`${parsed.route.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(parsed.peerId)}/api/mobile/bind`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            'x-console-request': '1',
            'x-device-install-id': installId,
            'x-vpn-peer-fp': parsed.fp,
          },
          body: JSON.stringify({
            backupCode: String(payloadText).trim(),
            name,
            platform,
            deviceInstallId: installId,
          }),
        });
      } catch {
        throw bindError();
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw bindError(res.status, data.code);
      }
      recordRoute(parsed.consoleId, 'relay');
      return {
        device: data.device,
        deviceToken: data.deviceToken,
        consoleName: data.consoleName || null,
        consoleId: parsed.consoleId,
        peerId: parsed.peerId,
        hostPubKeyFp: parsed.fp,
        lanOrigin: data.lanOrigin || null,
        vpnRoute: parsed.route,
        vpnTicket: data.vpnTicket || null,
      };
    },

    createFetchForConsole(consoleMeta = {}) {
      const peerId = consoleMeta?.peerId || null;
      const consoleKey = consoleMeta?.consoleId || (peerId ? consoleIdForPeer(peerId) : consoleMeta?.origin || 'default');
      let ticketRejected = false;
      if (!peerId) {
        recordRoute(consoleKey, 'custom-domain');
        return (url, init) => fetchImpl(url, init);
      }

      return async (urlOrPath, init = {}) => {
        const safePath = validateMobileForwardPath(urlOrPath);
        if (!safePath) {
          return new Response(JSON.stringify({
            error: '应用级 VPN 通道仅放行 /api/mobile/* 路由，严禁访问管理后台',
            code: 'APP_VPN_FORBIDDEN_PATH',
          }), {
            status: 403,
            headers: { 'content-type': 'application/json; charset=utf-8' },
          });
        }

        const b = resolveBridge();
        const plainHeaders = normalizePlainHeaders(init.headers);
        const plainInit = {
          method: init.method || 'GET',
          headers: plainHeaders,
          ...(typeof init.body === 'string' ? { body: init.body } : {}),
        };
        if (b && typeof b.fetchForConsole === 'function') {
          const raw = await b.fetchForConsole({ ...consoleMeta, consoleId: consoleKey }, safePath, plainInit);
          const st = typeof b.getRouteState === 'function' ? await b.getRouteState(consoleKey) : null;
          const res = toFetchResponse(raw);
          const nextState = raw?.routeState || st?.state || (res.status === 502 ? 'offline' : null);
          if (nextState) recordRoute(consoleKey, nextState);
          return res;
        }
        if (b && typeof b.proxyMobileRequest === 'function') {
          const proxyArgs = {
            consoleId: consoleKey,
            path: safePath,
            method: plainInit.method,
            lanOrigin: consoleMeta.lanOrigin || '',
            vpnRoute: consoleMeta.vpnRoute || '',
            peerId,
            deviceToken: plainHeaders['x-device-token'] || consoleMeta.deviceToken || '',
            vpnTicket: ticketRejected ? '' : (consoleMeta.vpnTicket || ''),
            hostPubKeyFp: consoleMeta.hostPubKeyFp || '',
            ...(plainInit.body !== undefined ? { body: plainInit.body } : {}),
          };
          let raw = await b.proxyMobileRequest(proxyArgs);
          let code = '';
          try { code = JSON.parse(raw?.body || '{}').code || ''; } catch { /* keep the original response */ }
          if (raw?.status === 401 && RELAY_TICKET_ERROR_CODES.includes(code)
            && proxyArgs.vpnTicket && proxyArgs.hostPubKeyFp && proxyArgs.deviceToken) {
            ticketRejected = true;
            raw = await b.proxyMobileRequest({ ...proxyArgs, vpnTicket: '' });
            try { code = JSON.parse(raw?.body || '{}').code || ''; } catch { code = ''; }
          }
          if (isRelayTicketError(raw?.status, code)) {
            recordRoute(consoleKey, 'offline');
            return relayAuthFailedResponse();
          }
          const res = toFetchResponse(raw);
          recordRoute(consoleKey, raw?.routeState || (res.status === 502 ? 'offline' : 'relay'));
          return res;
        }

        // 无原生桥（浏览器直连 HTTPS 中转兜底）
        if (consoleMeta.lanOrigin) {
          try {
            const directRes = await fetchImpl(`${consoleMeta.lanOrigin.replace(/\/$/, '')}${safePath}`, init);
            if (directRes.status !== 502) {
              recordRoute(consoleKey, 'p2p');
              return directRes;
            }
          } catch { /* 自动回退官方兜底中转 */ }
        }
        if (consoleMeta.vpnRoute) {
          const installId = resolveInstallId();
          try {
            for (let attempt = 0; attempt < 2; attempt += 1) {
              const withoutTicket = attempt === 1;
              const hdrs = new Headers(init.headers || {});
              hdrs.set('x-device-install-id', installId);
              if (!withoutTicket && consoleMeta.vpnTicket) hdrs.set('x-vpn-ticket', consoleMeta.vpnTicket);
              else if (consoleMeta.hostPubKeyFp) hdrs.set('x-vpn-peer-fp', consoleMeta.hostPubKeyFp);
              const relayRes = await fetchImpl(
                `${consoleMeta.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(peerId)}${safePath}`,
                { ...init, headers: hdrs },
              );
              if (relayRes.status === 401) {
                const code = await relayRes.clone().json().then(j => j?.code || '').catch(() => '');
                if (isRelayTicketError(relayRes.status, code)) {
                  if (!withoutTicket && consoleMeta.hostPubKeyFp && consoleMeta.vpnTicket) continue;
                  recordRoute(consoleKey, 'offline');
                  return relayAuthFailedResponse();
                }
              }
              recordRoute(consoleKey, relayRes.status === 502 ? 'offline' : 'relay');
              return relayRes;
            }
          } catch {
            recordRoute(consoleKey, 'offline');
            throw new Error('无法连接官方中转服务');
          }
        }
        recordRoute(consoleKey, 'offline');
        throw new Error('未配置可用的控制台通道地址');
      };
    },

    getRouteState(consoleKey, { hasPeer = false } = {}) {
      return routeStateByConsole.get(consoleKey) || {
        state: hasPeer ? 'offline' : 'custom-domain',
        label: formatRouteStateLabel(hasPeer ? 'offline' : 'custom-domain'),
      };
    },

    disconnectPeer(consoleKey) {
      routeStateByConsole.delete(consoleKey);
      const b = resolveBridge();
      try { b?.disconnectPeer?.({ consoleId: consoleKey }); } catch { /* ignore */ }
    },
  };
}
