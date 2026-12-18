// 鸿蒙进程内用户态应用级连接通道：支持同 Wi-Fi 6 位加密对位码、autoloop://bind 解析与 vpn-service 多路复用流，零系统全局 VPN。
import { http, socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

export const HARMONY_CLIENT_PLATFORM = 'harmony';
export const DEFAULT_WIFI_DISCOVERY_UDP_PORT = 41761;
export const WIFI_DISCOVER_MAGIC = 'NOMOTO_WIFI_DISCOVER_V1';

export const MUX_FRAME = {
  STREAM_OPEN: 1,
  STREAM_HEADERS: 2,
  STREAM_DATA: 3,
  STREAM_END: 4,
  STREAM_RST: 5,
  CONTROL_REVOKE: 6,
} as const;

export interface ParsedHarmonyBind {
  kind: 'app-vpn' | 'custom-domain' | 'bare-token';
  token: string;
  vpnRoute: string;
  peerId: string;
  hostPubKeyFp: string;
  origin: string;
}

interface NetworkKitHttpInstance {
  request: (
    url: string,
    options: {
      method?: string;
      header?: Record<string, string>;
      extraData?: string | ArrayBuffer;
      connectTimeout?: number;
      readTimeout?: number;
    },
  ) => Promise<{ responseCode: number; header?: Record<string, string>; result?: string | ArrayBuffer }>;
  destroy: () => void;
}

interface NetworkKitHttpApi {
  createHttp?: () => NetworkKitHttpInstance;
}

interface UdpSocketLike {
  bind: (addr: { address: string; port?: number }) => Promise<void>;
  setExtraOptions?: (opts: { broadcast: boolean }) => Promise<void>;
  on: (event: 'message', cb: (value: { message: ArrayBuffer; remoteInfo?: { address?: string } }) => void) => void;
  send: (opts: { data: string | ArrayBuffer; address: { address: string; port: number } }) => Promise<void>;
  close: () => Promise<void>;
}

interface NetworkKitSocketApi {
  constructUDPSocketInstance?: () => UdpSocketLike;
}

export interface CryptoFrameworkLike {
  CryptoMode?: { ENCRYPT_MODE?: number; DECRYPT_MODE?: number };
  createRandom?: () => { generateRandomSync: (len: number) => { data: Uint8Array } };
  createMd?: (algName: string) => {
    update: (input: { data: Uint8Array }) => Promise<void>;
    digest: () => Promise<{ data: Uint8Array }>;
  };
  createAsyKeyGenerator?: (algName: string) => {
    generateKeyPair: () => Promise<{
      pubKey: { getEncoded: () => { data: Uint8Array } };
      priKey: unknown;
    }>;
    convertKey: (pubBlob: { data: Uint8Array }, priBlob: null) => Promise<{ pubKey: unknown }>;
  };
  createKeyAgreement?: (algName: string) => {
    generateSecret: (priKey: unknown, pubKey: unknown) => Promise<{ data: Uint8Array }>;
  };
  createKdf?: (algName: string) => {
    generateSecret: (spec: {
      algName: string;
      key: Uint8Array;
      salt: Uint8Array;
      info: Uint8Array;
      keySize: number;
    }) => Promise<{ data: Uint8Array }>;
  };
  createSymKeyGenerator?: (algName: string) => {
    convertKey: (blob: { data: Uint8Array }) => Promise<unknown>;
  };
  createCipher?: (transformation: string) => {
    init: (
      opMode: number,
      key: unknown,
      params: {
        algName: string;
        iv: { data: Uint8Array };
        aad: { data: Uint8Array };
        authTag: { data: Uint8Array };
      },
    ) => Promise<void>;
    doFinal: (data: { data: Uint8Array }) => Promise<{ data: Uint8Array }>;
  };
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET[(triple >>> 18) & 0x3f];
    out += B64_ALPHABET[(triple >>> 12) & 0x3f];
    out += i + 1 < bytes.length ? B64_ALPHABET[(triple >>> 6) & 0x3f] : '';
    out += i + 2 < bytes.length ? B64_ALPHABET[triple & 0x3f] : '';
  }
  return out.replace(/\+/g, '-').replace(/\//g, '_');
}

function decodeBase64Url(input: string): Uint8Array {
  const std = String(input ?? '').replace(/-/g, '+').replace(/_/g, '/');
  const clean = std.replace(/=+$/, '');
  const out: number[] = [];
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_ALPHABET.indexOf(clean[i]);
    const c1 = B64_ALPHABET.indexOf(clean[i + 1]);
    const c2 = i + 2 < clean.length ? B64_ALPHABET.indexOf(clean[i + 2]) : 0;
    const c3 = i + 3 < clean.length ? B64_ALPHABET.indexOf(clean[i + 3]) : 0;
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) throw new Error('INVALID_BASE64URL');
    const triple = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    out.push((triple >>> 16) & 0xff);
    if (i + 2 < clean.length) out.push((triple >>> 8) & 0xff);
    if (i + 3 < clean.length) out.push(triple & 0xff);
  }
  return new Uint8Array(out);
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

async function exchangeWifiPairViaCryptoKit(params: {
  cf: CryptoFrameworkLike;
  fetchFn: typeof fetch;
  host: string;
  tcpPort: number;
  pairCode: string;
  deviceName: string;
}): Promise<Record<string, unknown>> {
  const { cf, fetchFn, host, tcpPort, pairCode, deviceName } = params;
  if (
    typeof cf.createAsyKeyGenerator !== 'function' ||
    typeof cf.createKeyAgreement !== 'function' ||
    typeof cf.createMd !== 'function' ||
    typeof cf.createKdf !== 'function' ||
    typeof cf.createSymKeyGenerator !== 'function' ||
    typeof cf.createCipher !== 'function'
  ) {
    throw new Error('WIFI_PAIR_TRANSPORT_UNAVAILABLE: CryptoArchitectureKit X25519/HKDF/AES-GCM 不可用');
  }
  const baseUrl = `http://${host}:${tcpPort}`;
  const discRes = await fetchFn(`${baseUrl}/pair/discover`);
  const hello = (await discRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!discRes.ok || typeof hello.challengeId !== 'string' || typeof hello.serverPubKey !== 'string') {
    throw new Error(`WIFI_DISCOVER_DENIED_${discRes.status}: ${String(hello.error || '局域网配对发现被拒绝')}`);
  }

  const encUtf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
  const asyGen = cf.createAsyKeyGenerator('X25519');
  const clientKp = await asyGen.generateKeyPair();
  const clientPubKey = encodeBase64Url(clientKp.pubKey.getEncoded().data);
  const serverConverted = await asyGen.convertKey({ data: decodeBase64Url(hello.serverPubKey) }, null);

  const ka = cf.createKeyAgreement('X25519');
  const sharedSecret = (await ka.generateSecret(clientKp.priKey, serverConverted.pubKey)).data;
  const ikm = concatBytes(sharedSecret, encUtf8(pairCode));

  const md = cf.createMd('SHA256');
  await md.update({ data: encUtf8(`${hello.challengeId}:${clientPubKey}:${hello.serverPubKey}`) });
  const salt = (await md.digest()).data;

  const kdf = cf.createKdf('HKDF|SHA256|EXTRACT_AND_EXPAND');
  const clientKey = (await kdf.generateSecret({
    algName: 'HKDF',
    key: ikm,
    salt,
    info: encUtf8('nomoto-wifi-pair-v1:client-req'),
    keySize: 32,
  })).data;
  const serverKey = (await kdf.generateSecret({
    algName: 'HKDF',
    key: ikm,
    salt,
    info: encUtf8('nomoto-wifi-pair-v1:server-res'),
    keySize: 32,
  })).data;

  const iv = typeof cf.createRandom === 'function'
    ? cf.createRandom().generateRandomSync(12).data
    : (globalThis.crypto?.getRandomValues ? globalThis.crypto.getRandomValues(new Uint8Array(12)) : new Uint8Array(12));

  const symGen = cf.createSymKeyGenerator('AES256');
  const cSymKey = await symGen.convertKey({ data: clientKey });
  const encCipher = cf.createCipher('AES256|GCM|NoPadding');
  const encParams = {
    algName: 'GcmParamsSpec',
    iv: { data: iv },
    aad: { data: encUtf8(`req:${hello.challengeId}`) },
    authTag: { data: new Uint8Array(16) },
  };
  await encCipher.init(cf.CryptoMode?.ENCRYPT_MODE ?? 0, cSymKey, encParams);
  const plainBytes = encUtf8(JSON.stringify({ name: deviceName, platform: HARMONY_CLIENT_PLATFORM, deviceInstallId: null }));
  const sealed = (await encCipher.doFinal({ data: plainBytes })).data;
  if (sealed.length < 16) throw new Error('WIFI_PAIR_ENCRYPT_FAILED');
  const cipherPart = sealed.subarray(0, sealed.length - 16);
  const tagPart = sealed.subarray(sealed.length - 16);

  const exRes = await fetchFn(`${baseUrl}/pair/exchange`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      challengeId: hello.challengeId,
      clientPubKey,
      iv: encodeBase64Url(iv),
      ciphertext: encodeBase64Url(cipherPart),
      tag: encodeBase64Url(tagPart),
    }),
  });
  const exBody = (await exRes.json().catch(() => ({}))) as Record<string, unknown>;
  if (!exRes.ok || typeof exBody.iv !== 'string' || typeof exBody.ciphertext !== 'string' || typeof exBody.tag !== 'string') {
    throw new Error(`WIFI_PAIR_FAILED_${exRes.status}: ${String(exBody.error || '6 位对位码验证失败')}`);
  }

  const sSymKey = await symGen.convertKey({ data: serverKey });
  const decCipher = cf.createCipher('AES256|GCM|NoPadding');
  const resTag = decodeBase64Url(exBody.tag);
  const resCipher = decodeBase64Url(exBody.ciphertext);
  await decCipher.init(cf.CryptoMode?.DECRYPT_MODE ?? 1, sSymKey, {
    algName: 'GcmParamsSpec',
    iv: { data: decodeBase64Url(exBody.iv) },
    aad: { data: encUtf8(`res:${hello.challengeId}`) },
    authTag: { data: resTag },
  });
  const opened = (await decCipher.doFinal({ data: resCipher })).data;
  return JSON.parse(new TextDecoder('utf-8').decode(opened)) as Record<string, unknown>;
}

export function parseHarmonyBindUri(raw: string): ParsedHarmonyBind | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return { kind: 'bare-token', token: trimmed.toLowerCase(), vpnRoute: '', peerId: '', hostPubKeyFp: '', origin: '' };
  }
  if (trimmed.startsWith('autoloop://bind')) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol !== 'autoloop:' || parsed.hostname !== 'bind') return null;
      const token = (parsed.searchParams.get('token') ?? '').trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(token)) return null;
      const vpnRoute = (parsed.searchParams.get('route') ?? '').trim();
      const peerId = (parsed.searchParams.get('peer') ?? '').trim();
      const hostPubKeyFp = (parsed.searchParams.get('fp') ?? '').trim();
      return {
        kind: vpnRoute || peerId ? 'app-vpn' : 'bare-token',
        token,
        vpnRoute,
        peerId,
        hostPubKeyFp,
        origin: (parsed.searchParams.get('origin') ?? '').trim(),
      };
    } catch {
      return null;
    }
  }
  try {
    const webUrl = new URL(trimmed);
    const hashMatch = /^#bind=([0-9a-f]{64})$/i.exec(webUrl.hash);
    if (!hashMatch || webUrl.username || webUrl.password) return null;
    return {
      kind: 'custom-domain',
      token: hashMatch[1].toLowerCase(),
      vpnRoute: '',
      peerId: '',
      hostPubKeyFp: '',
      origin: webUrl.origin,
    };
  } catch {
    return null;
  }
}

export function validateHarmonyForwardPath(pathWithQuery: string): string | null {
  if (typeof pathWithQuery !== 'string') return null;
  if (/%2f|%5c|%25|\.\./i.test(pathWithQuery)) return null;
  if (pathWithQuery.startsWith('/api/mobile/')) return pathWithQuery;
  if (/^\/mobile\/preview\?ticket=[A-Za-z0-9._~%-]+$/.test(pathWithQuery)) return pathWithQuery;
  return null;
}

export function consoleIdFromPeerOrOrigin(peerId: string, origin: string): string {
  const cleanPeer = String(peerId ?? '').trim();
  if (cleanPeer) return `peer_${cleanPeer.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  const cleanOrigin = String(origin ?? '').trim().replace(/^https?:\/\//i, '').replace(/[^A-Za-z0-9._-]/g, '_');
  return `origin_${cleanOrigin || 'console'}`;
}

export interface HarmonyPeerRecord {
  consoleId: string;
  peerId: string;
  origin: string;
  lanOrigin: string;
  vpnRoute: string;
  vpnTicket: string;
  hostPubKeyFp: string;
  deviceToken: string;
  routeState: 'p2p' | 'relay' | 'custom-domain' | 'offline';
  revoked: boolean;
}

function createNetworkKitFetchAdapter(httpApi: NetworkKitHttpApi, timeoutMs: number): typeof fetch | null {
  if (typeof httpApi?.createHttp !== 'function') return null;
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const client = httpApi.createHttp!();
    const abortHandler = () => {
      try { client.destroy(); } catch { /* ignore */ }
    };
    init?.signal?.addEventListener?.('abort', abortHandler, { once: true });
    try {
      const rawBody = typeof init?.body === 'string'
        ? init.body
        : (init?.body instanceof Uint8Array ? init.body.buffer.slice(init.body.byteOffset, init.body.byteOffset + init.body.byteLength) as ArrayBuffer : undefined);
      const res = await client.request(String(input), {
        method: String(init?.method ?? 'GET').toUpperCase(),
        header: (init?.headers as Record<string, string>) ?? {},
        extraData: rawBody,
        connectTimeout: timeoutMs,
        readTimeout: Math.max(timeoutMs, 15000),
      });
      const textBody = typeof res.result === 'string'
        ? res.result
        : (res.result instanceof ArrayBuffer ? new TextDecoder('utf-8').decode(new Uint8Array(res.result)) : '');
      return new Response(textBody, {
        status: Number(res.responseCode) || 502,
        headers: res.header ?? {},
      });
    } finally {
      init?.signal?.removeEventListener?.('abort', abortHandler);
      try { client.destroy(); } catch { /* ignore */ }
    }
  }) as typeof fetch;
}

export function createHarmonyTunnelClient(options?: {
  fetchImpl?: typeof fetch;
  httpApi?: NetworkKitHttpApi;
  socketApi?: NetworkKitSocketApi;
  cryptoApi?: CryptoFrameworkLike;
  directTimeoutMs?: number;
  discoverWifiImpl?: (opts?: { host?: string; udpPort?: number; timeoutMs?: number }) => Promise<{
    host: string;
    tcpPort: number;
    consoleName?: string;
    challengeId?: string;
    serverPubKey?: string;
  }>;
  pairExchangeImpl?: (req: {
    host: string;
    tcpPort: number;
    pairCode: string;
    deviceName: string;
    platform: string;
  }) => Promise<{
    consoleId?: string;
    peerId?: string;
    lanOrigin?: string;
    vpnRoute?: string;
    vpnTicket?: string;
    hostPubKeyFp?: string;
    consoleName?: string;
    deviceToken: string;
  }>;
  onRouteChange?: (event: { consoleId: string; state: string }) => void;
  onRevoked?: (consoleId: string) => void;
}) {
  const directTimeoutMs = Number(options?.directTimeoutMs ?? 1500);
  const resolvedHttpApi = options?.httpApi ?? (http as unknown as NetworkKitHttpApi);
  const resolvedSocketApi = options?.socketApi ?? (socket as unknown as NetworkKitSocketApi);
  const networkKitFetch = createNetworkKitFetchAdapter(resolvedHttpApi, directTimeoutMs);
  const fetchFn: typeof fetch = options?.fetchImpl
    ?? networkKitFetch
    ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));

  const peers = new Map<string, HarmonyPeerRecord>();
  const activeStreams = new Map<string, Set<() => void>>();

  function setRouteState(consoleId: string, next: 'p2p' | 'relay' | 'custom-domain' | 'offline'): void {
    const peer = peers.get(consoleId);
    if (!peer) return;
    if (peer.routeState !== next) {
      peer.routeState = next;
      options?.onRouteChange?.({ consoleId, state: next });
    }
  }

  async function discoverViaUdpSocket(opts?: { host?: string; udpPort?: number; timeoutMs?: number }): Promise<{
    host: string;
    tcpPort: number;
    consoleName?: string;
  }> {
    if (options?.discoverWifiImpl) return options.discoverWifiImpl(opts);
    if (typeof resolvedSocketApi?.constructUDPSocketInstance !== 'function') {
      throw new Error('WIFI_DISCOVER_UNAVAILABLE: NetworkKit UDP 广播不可用');
    }
    const targetHost = String(opts?.host || '255.255.255.255');
    const udpPort = Number(opts?.udpPort || DEFAULT_WIFI_DISCOVERY_UDP_PORT);
    const timeoutMs = Number(opts?.timeoutMs || 1000);
    const udp = resolvedSocketApi.constructUDPSocketInstance();
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, payload?: { host: string; tcpPort: number; consoleName?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void udp.close().catch(() => {});
        if (err || !payload) reject(err ?? new Error('WIFI_DISCOVER_EMPTY'));
        else resolve(payload);
      };
      const timer = setTimeout(() => done(new Error('WIFI_DISCOVER_TIMEOUT: 未在当前 Wi-Fi 发现已开启配对窗口的控制台')), timeoutMs);
      udp.on('message', value => {
        try {
          const text = new TextDecoder('utf-8').decode(new Uint8Array(value.message));
          const parsed = JSON.parse(text) as Record<string, unknown>;
          if (parsed?.protocol === 'nomoto-wifi-pair-v1' && Number(parsed.tcpPort) > 0) {
            done(null, {
              host: String(value.remoteInfo?.address || parsed.host || ''),
              tcpPort: Number(parsed.tcpPort),
              consoleName: typeof parsed.consoleName === 'string' ? parsed.consoleName : undefined,
            });
          }
        } catch { /* 忽略非配对响应包 */ }
      });
      void (async () => {
        try {
          await udp.bind({ address: '0.0.0.0', port: 0 });
          if (targetHost === '255.255.255.255') {
            await udp.setExtraOptions?.({ broadcast: true });
          }
          await udp.send({ data: WIFI_DISCOVER_MAGIC, address: { address: targetHost, port: udpPort } });
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  }

  return {
    parseHarmonyBindUri,
    validateHarmonyForwardPath,
    discoverLanConsole: discoverViaUdpSocket,

    getPeer(consoleId: string): HarmonyPeerRecord | null {
      const entry = peers.get(consoleId);
      return entry ? { ...entry } : null;
    },

    listPeers(): HarmonyPeerRecord[] {
      return [...peers.values()].map(item => ({ ...item }));
    },

    registerPeer(meta: {
      consoleId: string;
      peerId?: string;
      origin?: string;
      lanOrigin?: string;
      vpnRoute?: string;
      vpnTicket?: string;
      hostPubKeyFp?: string;
      deviceToken?: string;
    }): HarmonyPeerRecord {
      const consoleId = String(meta.consoleId ?? '').trim();
      if (!consoleId) throw new Error('INVALID_CONSOLE_ID');
      const prev = peers.get(consoleId);
      const peerId = String(meta.peerId ?? prev?.peerId ?? '');
      const lanOrigin = String(meta.lanOrigin ?? prev?.lanOrigin ?? '');
      const record: HarmonyPeerRecord = {
        consoleId,
        peerId,
        origin: String(meta.origin ?? prev?.origin ?? ''),
        lanOrigin,
        vpnRoute: String(meta.vpnRoute ?? prev?.vpnRoute ?? ''),
        vpnTicket: String(meta.vpnTicket ?? prev?.vpnTicket ?? ''),
        hostPubKeyFp: String(meta.hostPubKeyFp ?? prev?.hostPubKeyFp ?? ''),
        deviceToken: String(meta.deviceToken ?? prev?.deviceToken ?? ''),
        routeState: !peerId ? 'custom-domain' : (lanOrigin ? 'p2p' : 'relay'),
        revoked: false,
      };
      peers.set(consoleId, record);
      return { ...record };
    },

    trackActiveStream(consoleId: string, abortStream: () => void): () => void {
      let bucket = activeStreams.get(consoleId);
      if (!bucket) {
        bucket = new Set<() => void>();
        activeStreams.set(consoleId, bucket);
      }
      bucket.add(abortStream);
      return () => {
        bucket?.delete(abortStream);
      };
    },

    async bindWithCode(input: {
      bindCode: string;
      deviceName?: string;
      consoleName?: string;
      fallbackOrigin?: string;
    }): Promise<{ consoleId: string; title: string; deviceToken: string; peer: HarmonyPeerRecord }> {
      const parsed = parseHarmonyBindUri(input.bindCode);
      if (!parsed) {
        throw new Error('BIND_INVALID: 绑定码格式无效，请在控制台重新生成');
      }
      const safeDeviceName = String(input.deviceName || 'HUAWEI Pura X Max').trim() || 'HUAWEI Pura X Max';

      if (parsed.kind === 'app-vpn' && parsed.vpnRoute && parsed.peerId) {
        const bindUrl = `${parsed.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(parsed.peerId)}/api/mobile/bind`;
        const headers: Record<string, string> = {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-console-request': '1',
        };
        if (parsed.hostPubKeyFp) headers['x-vpn-peer-fp'] = parsed.hostPubKeyFp;
        const res = await fetchFn(bindUrl, {
          method: 'POST',
          headers,
          body: JSON.stringify({ token: parsed.token, name: safeDeviceName, platform: HARMONY_CLIENT_PLATFORM }),
        });
        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (!res.ok || typeof data.deviceToken !== 'string' || !data.deviceToken) {
          throw new Error(`BIND_FAILED_${res.status}: ${String(data.error || '官方中转通道绑定失败')}`);
        }
        const consoleId = consoleIdFromPeerOrOrigin(parsed.peerId, parsed.vpnRoute);
        const title = String(input.consoleName || data.consoleName || parsed.peerId).trim();
        const peer = this.registerPeer({
          consoleId,
          peerId: parsed.peerId,
          origin: String(data.lanOrigin || parsed.origin || parsed.vpnRoute),
          lanOrigin: typeof data.lanOrigin === 'string' ? data.lanOrigin : '',
          vpnRoute: parsed.vpnRoute,
          vpnTicket: typeof data.vpnTicket === 'string' ? data.vpnTicket : '',
          hostPubKeyFp: parsed.hostPubKeyFp,
          deviceToken: data.deviceToken,
        });
        return { consoleId, title, deviceToken: data.deviceToken, peer };
      }

      const targetOrigin = String(parsed.origin || input.fallbackOrigin || '').trim();
      if (!targetOrigin) {
        throw new Error('ORIGIN_REQUIRED: 裸令牌绑定需要提供控制台地址');
      }
      const res = await fetchFn(new URL('/api/mobile/bind', targetOrigin).toString(), {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-console-request': '1',
        },
        body: JSON.stringify({ token: parsed.token, name: safeDeviceName, platform: HARMONY_CLIENT_PLATFORM }),
      });
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (!res.ok || typeof data.deviceToken !== 'string' || !data.deviceToken) {
        throw new Error(`BIND_FAILED_${res.status}: ${String(data.error || '控制台绑定失败')}`);
      }
      const peerId = typeof data.peerId === 'string' ? data.peerId.trim() : '';
      const consoleId = consoleIdFromPeerOrOrigin(peerId, targetOrigin);
      const title = String(input.consoleName || data.consoleName || targetOrigin).trim();
      const peer = this.registerPeer({
        consoleId,
        peerId,
        origin: targetOrigin,
        lanOrigin: typeof data.lanOrigin === 'string' ? data.lanOrigin : '',
        vpnRoute: typeof data.vpnRoute === 'string' ? data.vpnRoute : '',
        vpnTicket: typeof data.vpnTicket === 'string' ? data.vpnTicket : '',
        hostPubKeyFp: typeof data.hostPubKeyFp === 'string' ? data.hostPubKeyFp : '',
        deviceToken: data.deviceToken,
      });
      return { consoleId, title, deviceToken: data.deviceToken, peer };
    },

    async pairWithSixDigitCode(input: {
      host?: string;
      tcpPort?: number;
      pairCode: string;
      deviceName?: string;
    }): Promise<HarmonyPeerRecord> {
      const cleanPin = String(input.pairCode ?? '').replace(/[\s-]+/g, '');
      if (!/^\d{6}$/.test(cleanPin)) {
        throw new Error('PAIR_CODE_FORMAT: 请输入电脑屏幕上的 6 位数字对位码');
      }
      let host = String(input.host ?? '').trim();
      let tcpPort = Number(input.tcpPort ?? 0);
      if ((!host || host === '255.255.255.255' || tcpPort <= 0) && !options?.pairExchangeImpl) {
        const discovered = await discoverViaUdpSocket({ host: host || '255.255.255.255' });
        host = discovered.host;
        tcpPort = discovered.tcpPort;
      }
      if (options?.pairExchangeImpl) {
        const exchanged = await options.pairExchangeImpl({
          host: host || '127.0.0.1',
          tcpPort,
          pairCode: cleanPin,
          deviceName: String(input.deviceName || 'HUAWEI Pura X Max'),
          platform: HARMONY_CLIENT_PLATFORM,
        });
        const cid = String(exchanged.consoleId || consoleIdFromPeerOrOrigin(exchanged.peerId ?? '', exchanged.lanOrigin ?? ''));
        return this.registerPeer({
          consoleId: cid,
          peerId: exchanged.peerId,
          origin: exchanged.lanOrigin || exchanged.vpnRoute || '',
          lanOrigin: exchanged.lanOrigin,
          vpnRoute: exchanged.vpnRoute,
          vpnTicket: exchanged.vpnTicket,
          hostPubKeyFp: exchanged.hostPubKeyFp,
          deviceToken: exchanged.deviceToken,
        });
      }
      const cf = options?.cryptoApi ?? (cryptoFramework as unknown as CryptoFrameworkLike);
      if (!host || host === '255.255.255.255' || tcpPort <= 0) {
        throw new Error('WIFI_PAIR_ENDPOINT_INVALID: 未获取到有效的同 Wi-Fi 控制台地址与端口');
      }
      const exchanged = await exchangeWifiPairViaCryptoKit({
        cf,
        fetchFn,
        host,
        tcpPort,
        pairCode: cleanPin,
        deviceName: String(input.deviceName || 'HUAWEI Pura X Max'),
      });
      const deviceToken = String(exchanged.deviceToken ?? '').trim();
      if (!deviceToken) throw new Error('WIFI_PAIR_MISSING_TOKEN');
      const peerId = typeof exchanged.peerId === 'string' ? exchanged.peerId.trim() : '';
      const lanOrigin = typeof exchanged.lanOrigin === 'string' ? exchanged.lanOrigin : `http://${host}:${tcpPort}`;
      const cid = consoleIdFromPeerOrOrigin(peerId, lanOrigin);
      return this.registerPeer({
        consoleId: cid,
        peerId,
        origin: lanOrigin,
        lanOrigin,
        vpnRoute: typeof exchanged.vpnRoute === 'string' ? exchanged.vpnRoute : '',
        vpnTicket: typeof exchanged.vpnTicket === 'string' ? exchanged.vpnTicket : '',
        hostPubKeyFp: typeof exchanged.hostPubKeyFp === 'string' ? exchanged.hostPubKeyFp : '',
        deviceToken,
      });
    },

    async fetchForConsole(consoleId: string, pathWithQuery: string, init?: RequestInit): Promise<Response> {
      const safePath = validateHarmonyForwardPath(pathWithQuery);
      if (!safePath) {
        return new Response(JSON.stringify({
          error: '应用级直连通道仅允许访问 /api/mobile/* 设备接口',
          code: 'APP_VPN_FORBIDDEN_PATH',
        }), { status: 403, headers: { 'content-type': 'application/json; charset=utf-8' } });
      }
      const peer = peers.get(consoleId);
      if (!peer || peer.revoked || !peer.deviceToken) {
        return new Response(JSON.stringify({
          error: '设备授权已失效，请重新绑定',
          code: 'DEVICE_REVOKED',
        }), { status: 401, headers: { 'content-type': 'application/json; charset=utf-8' } });
      }

      const streamAbort = new AbortController();
      const untrack = this.trackActiveStream(consoleId, () => streamAbort.abort());

      const headers: Record<string, string> = {
        ...((init?.headers as Record<string, string>) ?? {}),
        'x-device-token': peer.deviceToken,
        'x-console-request': '1',
      };

      try {
        // 1) 同 Wi-Fi 点对点直连优先
        if (peer.lanOrigin) {
          try {
            const lanSignal = init?.signal ?? AbortSignal.any([streamAbort.signal, AbortSignal.timeout(directTimeoutMs)]);
            const res = await fetchFn(`${peer.lanOrigin.replace(/\/$/, '')}${safePath}`, {
              ...init,
              headers,
              signal: lanSignal,
            });
            if (res.status !== 502) {
              setRouteState(consoleId, 'p2p');
              return res;
            }
          } catch {
            if (streamAbort.signal.aborted) {
              return new Response(JSON.stringify({ error: '连接已因解绑中断', code: 'DEVICE_REVOKED' }), { status: 401 });
            }
          }
        }

        // 2) vpn-service 多路复用 / HTTP 中转兜底
        if (peer.peerId && peer.vpnRoute) {
          try {
            const relayHeaders: Record<string, string> = { ...headers };
            if (peer.vpnTicket) relayHeaders['x-vpn-ticket'] = peer.vpnTicket;
            else if (peer.hostPubKeyFp) relayHeaders['x-vpn-peer-fp'] = peer.hostPubKeyFp;
            const relayUrl = `${peer.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(peer.peerId)}${safePath}`;
            const res = await fetchFn(relayUrl, { ...init, headers: relayHeaders, signal: init?.signal ?? streamAbort.signal });
            setRouteState(consoleId, res.status === 502 ? 'offline' : 'relay');
            return res;
          } catch {
            setRouteState(consoleId, 'offline');
          }
        }

        // 3) 自有域名 HTTPS
        if (peer.origin) {
          try {
            const res = await fetchFn(new URL(safePath, peer.origin).toString(), {
              ...init,
              headers,
              signal: init?.signal ?? streamAbort.signal,
            });
            setRouteState(consoleId, res.status === 502 ? 'offline' : 'custom-domain');
            return res;
          } catch {
            setRouteState(consoleId, 'offline');
          }
        }

        setRouteState(consoleId, 'offline');
        return new Response(JSON.stringify({
          error: '目标电脑控制台当前不可达',
          code: 'HOST_OFFLINE',
        }), { status: 502, headers: { 'content-type': 'application/json; charset=utf-8' } });
      } finally {
        untrack();
      }
    },

    handleMuxControlFrame(consoleId: string, frameType: number, payloadCode?: string): { revoked: boolean; abortedStreams: number } {
      if (frameType === MUX_FRAME.CONTROL_REVOKE || (frameType === MUX_FRAME.STREAM_RST && payloadCode === 'DEVICE_REVOKED')) {
        const res = this.revokePeer(consoleId);
        return { revoked: true, abortedStreams: res.abortedStreams };
      }
      return { revoked: false, abortedStreams: 0 };
    },

    revokePeer(consoleId: string): { abortedStreams: number } {
      const peer = peers.get(consoleId);
      if (peer) {
        peer.revoked = true;
        peer.deviceToken = '';
        peer.vpnTicket = '';
      }
      const streamSet = activeStreams.get(consoleId);
      let abortedStreams = 0;
      if (streamSet) {
        for (const abortFn of streamSet) {
          abortedStreams += 1;
          try { abortFn(); } catch { /* ignore */ }
        }
        streamSet.clear();
        activeStreams.delete(consoleId);
      }
      peers.delete(consoleId);
      options?.onRevoked?.(consoleId);
      return { abortedStreams };
    },
  };
}
