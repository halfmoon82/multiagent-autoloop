// 鸿蒙进程内用户态应用级连接通道：支持同 Wi-Fi 6 位加密对位码、autoloop://bind 解析与 vpn-service 多路复用流，零系统全局 VPN。
import { http } from '@kit.NetworkKit';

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
  if (typeof pathWithQuery !== 'string' || !pathWithQuery.startsWith('/api/mobile/')) return null;
  if (/%2f|%5c|%25|\.\./i.test(pathWithQuery)) return null;
  return pathWithQuery;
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

export function createHarmonyTunnelClient(options?: {
  fetchImpl?: typeof fetch;
  directTimeoutMs?: number;
  pairExchangeImpl?: (req: {
    host: string;
    tcpPort: number;
    pairCode: string;
    deviceName: string;
    platform: string;
  }) => Promise<{
    consoleId: string;
    peerId?: string;
    lanOrigin?: string;
    vpnRoute?: string;
    vpnTicket?: string;
    hostPubKeyFp?: string;
    deviceToken: string;
  }>;
  onRouteChange?: (event: { consoleId: string; state: string }) => void;
  onRevoked?: (consoleId: string) => void;
}) {
  void http;
  const fetchFn = options?.fetchImpl ?? ((...args: Parameters<typeof fetch>) => globalThis.fetch(...args));
  const directTimeoutMs = Number(options?.directTimeoutMs ?? 1500);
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

  return {
    parseHarmonyBindUri,
    validateHarmonyForwardPath,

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

    async pairWithSixDigitCode(input: {
      host: string;
      tcpPort: number;
      pairCode: string;
      deviceName?: string;
    }): Promise<HarmonyPeerRecord> {
      const cleanPin = String(input.pairCode ?? '').replace(/[\s-]+/g, '');
      if (!/^\d{6}$/.test(cleanPin)) {
        throw new Error('PAIR_CODE_FORMAT: 请输入电脑屏幕上的 6 位数字对位码');
      }
      if (!options?.pairExchangeImpl) {
        throw new Error('WIFI_PAIR_TRANSPORT_UNAVAILABLE');
      }
      const exchanged = await options.pairExchangeImpl({
        host: input.host,
        tcpPort: input.tcpPort,
        pairCode: cleanPin,
        deviceName: String(input.deviceName || 'HUAWEI Pura X Max'),
        platform: HARMONY_CLIENT_PLATFORM,
      });
      return this.registerPeer({
        consoleId: exchanged.consoleId,
        peerId: exchanged.peerId,
        lanOrigin: exchanged.lanOrigin,
        vpnRoute: exchanged.vpnRoute,
        vpnTicket: exchanged.vpnTicket,
        hostPubKeyFp: exchanged.hostPubKeyFp,
        deviceToken: exchanged.deviceToken,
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

      const headers: Record<string, string> = {
        ...((init?.headers as Record<string, string>) ?? {}),
        'x-device-token': peer.deviceToken,
        'x-console-request': '1',
      };

      // 1) 同 Wi-Fi 点对点直连优先
      if (peer.lanOrigin) {
        try {
          const res = await fetchFn(`${peer.lanOrigin.replace(/\/$/, '')}${safePath}`, {
            ...init,
            headers,
            signal: init?.signal ?? AbortSignal.timeout(directTimeoutMs),
          });
          if (res.status !== 502) {
            setRouteState(consoleId, 'p2p');
            return res;
          }
        } catch {
          // 局域网不可达时无感回退 vpn-service 中转或自有域名
        }
      }

      // 2) vpn-service 多路复用 / HTTP 中转兜底
      if (peer.peerId && peer.vpnRoute) {
        try {
          const relayHeaders: Record<string, string> = { ...headers };
          if (peer.vpnTicket) relayHeaders['x-vpn-ticket'] = peer.vpnTicket;
          else if (peer.hostPubKeyFp) relayHeaders['x-vpn-peer-fp'] = peer.hostPubKeyFp;
          const relayUrl = `${peer.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(peer.peerId)}${safePath}`;
          const res = await fetchFn(relayUrl, { ...init, headers: relayHeaders });
          setRouteState(consoleId, res.status === 502 ? 'offline' : 'relay');
          return res;
        } catch {
          setRouteState(consoleId, 'offline');
        }
      }

      // 3) 自有域名 HTTPS
      if (peer.origin) {
        try {
          const res = await fetchFn(new URL(safePath, peer.origin).toString(), { ...init, headers });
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
