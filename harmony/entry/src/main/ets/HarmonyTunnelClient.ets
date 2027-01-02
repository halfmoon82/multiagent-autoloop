// 鸿蒙进程内用户态应用级连接通道：支持同 Wi-Fi 6 位加密对位码、autoloop://bind 解析与 vpn-service 多路复用流，零系统全局 VPN。
import { http, socket } from '@kit.NetworkKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';

export const HARMONY_CLIENT_PLATFORM = 'harmony';
export const DEFAULT_WIFI_DISCOVERY_UDP_PORT = 41761;
export const WIFI_DISCOVER_MAGIC = 'NOMOTO_WIFI_DISCOVER_V1';

export type PeerRouteState = 'p2p' | 'relay' | 'custom-domain' | 'offline';
export type HarmonyBindKind = 'app-vpn' | 'custom-domain' | 'bare-token';

export interface MuxFrameConstants {
  readonly STREAM_OPEN: number;
  readonly STREAM_HEADERS: number;
  readonly STREAM_DATA: number;
  readonly STREAM_END: number;
  readonly STREAM_RST: number;
  readonly CONTROL_REVOKE: number;
}

export const MUX_FRAME: MuxFrameConstants = {
  STREAM_OPEN: 1,
  STREAM_HEADERS: 2,
  STREAM_DATA: 3,
  STREAM_END: 4,
  STREAM_RST: 5,
  CONTROL_REVOKE: 6,
};

export interface ParsedHarmonyUrl {
  protocol: string;
  host: string;
  hostname: string;
  port: string;
  origin: string;
  pathname: string;
  search: string;
  hash: string;
  username: string;
  password: string;
}

export function encodeHarmonyUtf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >>> 6));
      bytes.push(0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(0xe0 | (code >>> 12));
      bytes.push(0x80 | ((code >>> 6) & 0x3f));
      bytes.push(0x80 | (code & 0x3f));
    } else {
      bytes.push(0xf0 | (code >>> 18));
      bytes.push(0x80 | ((code >>> 12) & 0x3f));
      bytes.push(0x80 | ((code >>> 6) & 0x3f));
      bytes.push(0x80 | (code & 0x3f));
    }
  }
  return new Uint8Array(bytes);
}

export function decodeHarmonyUtf8(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    const b0 = bytes[i];
    if (b0 < 0x80) {
      out += String.fromCharCode(b0);
      i += 1;
    } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
      const cp = ((b0 & 0x1f) << 6) | (bytes[i + 1] & 0x3f);
      out += String.fromCharCode(cp);
      i += 2;
    } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
      const cp = ((b0 & 0x0f) << 12) | ((bytes[i + 1] & 0x3f) << 6) | (bytes[i + 2] & 0x3f);
      out += String.fromCharCode(cp);
      i += 3;
    } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
      const cp = ((b0 & 0x07) << 18) | ((bytes[i + 1] & 0x3f) << 12) | ((bytes[i + 2] & 0x3f) << 6) | (bytes[i + 3] & 0x3f);
      const adjusted = cp - 0x10000;
      out += String.fromCharCode(0xd800 + (adjusted >>> 10), 0xdc00 + (adjusted & 0x3ff));
      i += 4;
    } else {
      i += 1;
    }
  }
  return out;
}

export function copyStringRecord(base?: Record<string, string>, extra?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (base) {
    const baseKeys = Object.keys(base);
    for (let i = 0; i < baseKeys.length; i += 1) {
      const k = baseKeys[i];
      const v = base[k];
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
  }
  if (extra) {
    const extraKeys = Object.keys(extra);
    for (let i = 0; i < extraKeys.length; i += 1) {
      const k = extraKeys[i];
      const v = extra[k];
      if (typeof v === 'string') {
        out[k] = v;
      }
    }
  }
  return out;
}

export function parseHarmonyUrl(raw: string): ParsedHarmonyUrl | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#[\s\S]*)?$/.exec(trimmed);
  if (!match) return null;
  const protocol = `${match[1].toLowerCase()}:`;
  const authority = match[2] ?? '';
  if (!authority) return null;

  let username = '';
  let password = '';
  let hostPort = authority;
  const atIdx = authority.lastIndexOf('@');
  if (atIdx >= 0) {
    const userInfo = authority.slice(0, atIdx);
    hostPort = authority.slice(atIdx + 1);
    const colonIdx = userInfo.indexOf(':');
    if (colonIdx >= 0) {
      username = userInfo.slice(0, colonIdx);
      password = userInfo.slice(colonIdx + 1);
    } else {
      username = userInfo;
    }
  }
  if (!hostPort) return null;

  let hostname = '';
  let port = '';
  if (hostPort.startsWith('[')) {
    const closeIdx = hostPort.indexOf(']');
    if (closeIdx < 0) return null;
    hostname = hostPort.slice(0, closeIdx + 1).toLowerCase();
    const tail = hostPort.slice(closeIdx + 1);
    if (tail) {
      if (!/^:\d+$/.test(tail)) return null;
      port = tail.slice(1);
    }
  } else {
    const parts = hostPort.split(':');
    if (parts.length > 2 || !parts[0]) return null;
    hostname = parts[0].toLowerCase();
    if (parts.length === 2 && parts[1]) {
      if (!/^\d+$/.test(parts[1])) return null;
      port = parts[1];
    }
  }

  if ((protocol === 'http:' && port === '80') || (protocol === 'https:' && port === '443')) {
    port = '';
  }
  const host = port ? `${hostname}:${port}` : hostname;
  const rawPath = match[3] ?? '';
  const pathname = rawPath ? rawPath : '/';
  if (!pathname.startsWith('/')) return null;
  const rawQuery = match[4] ?? '';
  const search = rawQuery.length > 1 ? rawQuery : '';
  const rawHash = match[5] ?? '';
  const hash = rawHash.length > 1 ? rawHash : '';

  const parsed: ParsedHarmonyUrl = {
    protocol: protocol,
    host: host,
    hostname: hostname,
    port: port,
    origin: `${protocol}//${host}`,
    pathname: pathname,
    search: search,
    hash: hash,
    username: username,
    password: password,
  };
  return parsed;
}

export function getHarmonyQueryParam(search: string, targetKey: string): string {
  if (!search) return '';
  const clean = search.startsWith('?') ? search.slice(1) : search;
  if (!clean) return '';
  const pairs = clean.split('&');
  for (let i = 0; i < pairs.length; i += 1) {
    const seg = pairs[i];
    if (!seg) continue;
    const eqIdx = seg.indexOf('=');
    const rawKey = eqIdx >= 0 ? seg.slice(0, eqIdx) : seg;
    const rawVal = eqIdx >= 0 ? seg.slice(eqIdx + 1) : '';
    try {
      const k = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      if (k === targetKey) {
        return decodeURIComponent(rawVal.replace(/\+/g, ' '));
      }
    } catch {
      if (rawKey === targetKey) return rawVal;
    }
  }
  return '';
}

export function joinOriginAndPath(origin: string, pathWithQuery: string): string {
  const parsed = parseHarmonyUrl(origin);
  if (!parsed) throw new Error('INVALID_ORIGIN');
  const suffix = pathWithQuery.startsWith('/') ? pathWithQuery : `/${pathWithQuery}`;
  return `${parsed.origin}${suffix}`;
}

export class HarmonyStreamAbortToken {
  aborted: boolean = false;
  private listeners: Array<() => void> = [];

  onAbort(listener: () => void): void {
    if (this.aborted) {
      listener();
      return;
    }
    this.listeners.push(listener);
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    const snapshot = this.listeners;
    this.listeners = [];
    for (let i = 0; i < snapshot.length; i += 1) {
      try {
        snapshot[i]();
      } catch {
        // ignore abort listener error
      }
    }
  }
}

export interface HarmonyHeadersForEachLike {
  forEach?: (callback: (value: string, key: string) => void) => void;
}

export class HarmonyHeadersMap implements HarmonyHeadersForEachLike {
  private entries: Map<string, string> = new Map<string, string>();

  constructor(initial?: Record<string, string>) {
    if (initial) {
      const keys = Object.keys(initial);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        const v = initial[k];
        if (typeof v === 'string') {
          this.entries.set(k.toLowerCase(), v);
        }
      }
    }
  }

  forEach(callback: (value: string, key: string) => void): void {
    this.entries.forEach((v: string, k: string) => {
      callback(v, k);
    });
  }
}

export interface HarmonyHttpResponse {
  status: number;
  ok: boolean;
  headers?: HarmonyHeadersForEachLike;
  text: () => Promise<string>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}

export class HarmonyHttpResponseImpl implements HarmonyHttpResponse {
  status: number;
  ok: boolean;
  headers: HarmonyHeadersMap;
  private bodyBytes: Uint8Array;

  constructor(body: string | Uint8Array, status: number, rawHeaders?: Record<string, string>) {
    this.bodyBytes = typeof body === 'string' ? encodeHarmonyUtf8(body) : body;
    this.status = status;
    this.ok = status >= 200 && status < 300;
    this.headers = new HarmonyHeadersMap(rawHeaders);
  }

  async text(): Promise<string> {
    return decodeHarmonyUtf8(this.bodyBytes);
  }

  async arrayBuffer(): Promise<ArrayBuffer> {
    return this.bodyBytes.buffer.slice(this.bodyBytes.byteOffset, this.bodyBytes.byteOffset + this.bodyBytes.byteLength) as ArrayBuffer;
  }

  async json(): Promise<Object> {
    return JSON.parse(await this.text()) as Object;
  }
}

export interface HarmonyFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array | null;
  abortToken?: HarmonyStreamAbortToken;
  timeoutMs?: number;
}

export type HarmonyFetchFn = (url: string, init?: HarmonyFetchInit) => Promise<HarmonyHttpResponse>;

export interface ParsedHarmonyBind {
  kind: HarmonyBindKind;
  token: string;
  vpnRoute: string;
  peerId: string;
  hostPubKeyFp: string;
  origin: string;
}

export interface NetworkKitHttpRequestOptions {
  method?: string;
  header?: Record<string, string>;
  extraData?: string | ArrayBuffer;
  connectTimeout?: number;
  readTimeout?: number;
  expectDataType?: number;
}

export interface NetworkKitHttpResponse {
  responseCode: number;
  header?: Record<string, string>;
  result?: string | ArrayBuffer;
}

export interface NetworkKitHttpInstance {
  request: (url: string, options: NetworkKitHttpRequestOptions) => Promise<NetworkKitHttpResponse>;
  destroy: () => void;
}

export interface NetworkKitHttpApi {
  createHttp?: () => NetworkKitHttpInstance;
}

export interface UdpBindAddress {
  address: string;
  port?: number;
}

export interface UdpSendAddress {
  address: string;
  port: number;
}

export interface UdpExtraOptions {
  broadcast: boolean;
}

export interface UdpRemoteInfo {
  address?: string;
}

export interface UdpIncomingMessage {
  message: ArrayBuffer;
  remoteInfo?: UdpRemoteInfo;
}

export interface UdpSendOptions {
  data: string | ArrayBuffer;
  address: UdpSendAddress;
}

export interface UdpSocketLike {
  bind: (addr: UdpBindAddress) => Promise<void>;
  setExtraOptions?: (opts: UdpExtraOptions) => Promise<void>;
  on: (event: 'message', cb: (value: UdpIncomingMessage) => void) => void;
  send: (opts: UdpSendOptions) => Promise<void>;
  close: () => Promise<void>;
}

export interface NetworkKitSocketApi {
  constructUDPSocketInstance?: () => UdpSocketLike;
}

export interface CryptoModeTable {
  ENCRYPT_MODE?: number;
  DECRYPT_MODE?: number;
}

export interface CryptoDataBlob {
  data: Uint8Array;
}

export interface CryptoRandomGeneratorLike {
  generateRandomSync: (len: number) => CryptoDataBlob;
}

export interface CryptoMdLike {
  update: (input: CryptoDataBlob) => Promise<void>;
  digest: () => Promise<CryptoDataBlob>;
}

export interface CryptoEncodedPubKeyLike {
  getEncoded: () => CryptoDataBlob;
}

export interface CryptoGeneratedKeyPairLike {
  pubKey: CryptoEncodedPubKeyLike;
  priKey: Object;
}

export interface CryptoConvertedKeyPairLike {
  pubKey: Object;
}

export interface CryptoAsyKeyGeneratorLike {
  generateKeyPair: () => Promise<CryptoGeneratedKeyPairLike>;
  convertKey: (pubBlob: CryptoDataBlob, priBlob: null) => Promise<CryptoConvertedKeyPairLike>;
}

export interface CryptoKeyAgreementLike {
  generateSecret: (priKey: Object, pubKey: Object) => Promise<CryptoDataBlob>;
}

export interface CryptoHkdfSpecLike {
  algName: string;
  key: Uint8Array;
  salt: Uint8Array;
  info: Uint8Array;
  keySize: number;
}

export interface CryptoKdfLike {
  generateSecret: (spec: CryptoHkdfSpecLike) => Promise<CryptoDataBlob>;
}

export interface CryptoSymKeyGeneratorLike {
  convertKey: (blob: CryptoDataBlob) => Promise<Object>;
}

export interface CryptoGcmParamsLike {
  algName: string;
  iv: CryptoDataBlob;
  aad: CryptoDataBlob;
  authTag: CryptoDataBlob;
}

export interface CryptoCipherLike {
  init: (opMode: number, key: Object, params: CryptoGcmParamsLike) => Promise<void>;
  doFinal: (data: CryptoDataBlob) => Promise<CryptoDataBlob>;
}

export interface CryptoFrameworkLike {
  CryptoMode?: CryptoModeTable;
  createRandom?: () => CryptoRandomGeneratorLike;
  createMd?: (algName: string) => CryptoMdLike;
  createAsyKeyGenerator?: (algName: string) => CryptoAsyKeyGeneratorLike;
  createKeyAgreement?: (algName: string) => CryptoKeyAgreementLike;
  createKdf?: (algName: string) => CryptoKdfLike;
  createSymKeyGenerator?: (algName: string) => CryptoSymKeyGeneratorLike;
  createCipher?: (transformation: string) => CryptoCipherLike;
}

interface WifiDiscoverHelloPayload {
  challengeId?: string;
  serverPubKey?: string;
  error?: string;
}

interface WifiPairClientPlainPayload {
  name: string;
  platform: string;
  deviceInstallId: string | null;
}

interface WifiPairExchangeRequestBody {
  challengeId: string;
  clientPubKey: string;
  iv: string;
  ciphertext: string;
  tag: string;
}

interface WifiExchangeEnvelopePayload {
  iv?: string;
  ciphertext?: string;
  tag?: string;
  error?: string;
}

interface WifiPairExchangedPayload {
  consoleId?: string;
  peerId?: string;
  lanOrigin?: string;
  vpnRoute?: string;
  vpnTicket?: string;
  hostPubKeyFp?: string;
  consoleName?: string;
  deviceToken?: string;
}

interface UdpDiscoverBeaconPayload {
  protocol?: string;
  host?: string;
  tcpPort?: number;
  consoleName?: string;
}

interface MobileBindRequestBody {
  token: string;
  name: string;
  platform: string;
  deviceInstallId: string;
}

interface MobileBindResponsePayload {
  ok?: boolean;
  deviceToken?: string;
  consoleName?: string;
  lanOrigin?: string;
  peerId?: string;
  vpnRoute?: string;
  vpnTicket?: string;
  hostPubKeyFp?: string;
  error?: string;
}

interface TunnelErrorBody {
  error: string;
  code: string;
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
  routeState: PeerRouteState;
  revoked: boolean;
}

export interface RegisterPeerInput {
  consoleId: string;
  peerId?: string;
  origin?: string;
  lanOrigin?: string;
  vpnRoute?: string;
  vpnTicket?: string;
  hostPubKeyFp?: string;
  deviceToken?: string;
}

export interface BindWithCodeInput {
  bindCode: string;
  deviceName?: string;
  consoleName?: string;
  fallbackOrigin?: string;
}

export interface BindWithCodeResult {
  consoleId: string;
  title: string;
  deviceToken: string;
  peer: HarmonyPeerRecord;
}

export interface WifiPairInput {
  host?: string;
  tcpPort?: number;
  pairCode: string;
  deviceName?: string;
  consoleName?: string;
}

export interface WifiDiscoverOptions {
  host?: string;
  udpPort?: number;
  timeoutMs?: number;
}

export interface WifiDiscoveredConsole {
  host: string;
  tcpPort: number;
  consoleName?: string;
  challengeId?: string;
  serverPubKey?: string;
}

export interface PairExchangeRequest {
  host: string;
  tcpPort: number;
  pairCode: string;
  deviceName: string;
  platform: string;
  deviceInstallId: string;
}

export interface PairExchangeResult {
  consoleId?: string;
  peerId?: string;
  lanOrigin?: string;
  vpnRoute?: string;
  vpnTicket?: string;
  hostPubKeyFp?: string;
  consoleName?: string;
  deviceToken: string;
}

export interface RouteChangeEvent {
  consoleId: string;
  state: string;
}

export interface MuxControlResult {
  revoked: boolean;
  abortedStreams: number;
}

export interface RevokePeerResult {
  abortedStreams: number;
}

export interface HarmonyTunnelClientOptions {
  getDeviceInstallId?: () => Promise<string>;
  fetchImpl?: HarmonyFetchFn;
  httpApi?: NetworkKitHttpApi;
  socketApi?: NetworkKitSocketApi;
  cryptoApi?: CryptoFrameworkLike;
  directTimeoutMs?: number;
  remoteTimeoutMs?: number;
  discoverWifiImpl?: (opts?: WifiDiscoverOptions) => Promise<WifiDiscoveredConsole>;
  pairExchangeImpl?: (req: PairExchangeRequest) => Promise<PairExchangeResult>;
  onRouteChange?: (event: RouteChangeEvent) => void;
  onRevoked?: (consoleId: string) => void;
}

export interface HarmonyTunnelClient {
  parseHarmonyBindUri: (raw: string) => ParsedHarmonyBind | null;
  validateHarmonyForwardPath: (pathWithQuery: string) => string | null;
  discoverLanConsole: (opts?: WifiDiscoverOptions) => Promise<WifiDiscoveredConsole>;
  getPeer: (consoleId: string) => HarmonyPeerRecord | null;
  listPeers: () => HarmonyPeerRecord[];
  registerPeer: (meta: RegisterPeerInput) => HarmonyPeerRecord;
  trackActiveStream: (consoleId: string, abortStream: () => void) => () => void;
  bindWithCode: (input: BindWithCodeInput) => Promise<BindWithCodeResult>;
  pairWithSixDigitCode: (input: WifiPairInput) => Promise<HarmonyPeerRecord>;
  fetchForConsole: (consoleId: string, pathWithQuery: string, init?: HarmonyFetchInit) => Promise<HarmonyHttpResponse>;
  handleMuxControlFrame: (consoleId: string, frameType: number, payloadCode?: string) => MuxControlResult;
  revokePeer: (consoleId: string) => RevokePeerResult;
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64Url(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (b0 << 16) | (b1 << 8) | b2;
    out += B64_ALPHABET.charAt((triple >>> 18) & 0x3f);
    out += B64_ALPHABET.charAt((triple >>> 12) & 0x3f);
    out += i + 1 < bytes.length ? B64_ALPHABET.charAt((triple >>> 6) & 0x3f) : '';
    out += i + 2 < bytes.length ? B64_ALPHABET.charAt(triple & 0x3f) : '';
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

function clonePeerRecord(item: HarmonyPeerRecord): HarmonyPeerRecord {
  const copy: HarmonyPeerRecord = {
    consoleId: item.consoleId,
    peerId: item.peerId,
    origin: item.origin,
    lanOrigin: item.lanOrigin,
    vpnRoute: item.vpnRoute,
    vpnTicket: item.vpnTicket,
    hostPubKeyFp: item.hostPubKeyFp,
    deviceToken: item.deviceToken,
    routeState: item.routeState,
    revoked: item.revoked,
  };
  return copy;
}

const RELAY_TICKET_ERROR_CODES: string[] = ['INVALID_TICKET', 'INSTALL_ID_MISMATCH', 'TOKEN_TICKET_MISMATCH'];

function isRelayTicketErrorBody(bodyText: string): boolean {
  try {
    const parsed = JSON.parse(bodyText || '{}') as TunnelErrorBody;
    return RELAY_TICKET_ERROR_CODES.indexOf(String(parsed?.code || '')) >= 0;
  } catch {
    return false;
  }
}

function relayTicketFailedResponse(): HarmonyHttpResponse {
  return jsonErrorResponse(502, '官方中转通道票据暂未通过校验，正在自动重连', 'RELAY_AUTH_FAILED');
}

function jsonErrorResponse(status: number, error: string, code: string): HarmonyHttpResponse {
  const body: TunnelErrorBody = { error: error, code: code };
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' };
  return new HarmonyHttpResponseImpl(JSON.stringify(body), status, headers);
}

async function readJsonTextSafe(res: HarmonyHttpResponse): Promise<string> {
  try {
    const txt = await res.text();
    return txt ? txt : '{}';
  } catch {
    return '{}';
  }
}

function tryGenerateNativeRandomBytes(len: number): Uint8Array | null {
  try {
    return cryptoFramework.createRandom().generateRandomSync(len).data;
  } catch {
    return null;
  }
}

async function exchangeWifiPairViaInjectedCrypto(
  cf: CryptoFrameworkLike,
  fetchFn: HarmonyFetchFn,
  host: string,
  tcpPort: number,
  pairCode: string,
  deviceName: string,
  deviceInstallId: string,
): Promise<WifiPairExchangedPayload> {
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
  const hello: WifiDiscoverHelloPayload = JSON.parse(await readJsonTextSafe(discRes)) as WifiDiscoverHelloPayload;
  if (!discRes.ok || typeof hello.challengeId !== 'string' || typeof hello.serverPubKey !== 'string') {
    throw new Error(`WIFI_DISCOVER_DENIED_${discRes.status}: ${String(hello.error || '局域网配对发现被拒绝')}`);
  }

  const asyGen = cf.createAsyKeyGenerator('X25519');
  const clientKp = await asyGen.generateKeyPair();
  const clientPubKey = encodeBase64Url(clientKp.pubKey.getEncoded().data);
  const serverBlob: CryptoDataBlob = { data: decodeBase64Url(hello.serverPubKey) };
  const serverConverted = await asyGen.convertKey(serverBlob, null);

  const ka = cf.createKeyAgreement('X25519');
  const sharedSecret = (await ka.generateSecret(clientKp.priKey, serverConverted.pubKey)).data;
  const ikm = concatBytes(sharedSecret, encodeHarmonyUtf8(pairCode));

  const md = cf.createMd('SHA256');
  const mdInput: CryptoDataBlob = { data: encodeHarmonyUtf8(`${hello.challengeId}:${clientPubKey}:${hello.serverPubKey}`) };
  await md.update(mdInput);
  const salt = (await md.digest()).data;

  const kdf = cf.createKdf('HKDF|SHA256|EXTRACT_AND_EXPAND');
  const clientSpec: CryptoHkdfSpecLike = {
    algName: 'HKDF',
    key: ikm,
    salt: salt,
    info: encodeHarmonyUtf8('nomoto-wifi-pair-v1:client-req'),
    keySize: 32,
  };
  const serverSpec: CryptoHkdfSpecLike = {
    algName: 'HKDF',
    key: ikm,
    salt: salt,
    info: encodeHarmonyUtf8('nomoto-wifi-pair-v1:server-res'),
    keySize: 32,
  };
  const clientKey = (await kdf.generateSecret(clientSpec)).data;
  const serverKey = (await kdf.generateSecret(serverSpec)).data;

  const iv: Uint8Array = typeof cf.createRandom === 'function'
    ? cf.createRandom().generateRandomSync(12).data
    : (tryGenerateNativeRandomBytes(12) ?? new Uint8Array(12));

  const symGen = cf.createSymKeyGenerator('AES256');
  const clientKeyBlob: CryptoDataBlob = { data: clientKey };
  const cSymKey = await symGen.convertKey(clientKeyBlob);
  const encCipher = cf.createCipher('AES256|GCM|NoPadding');
  const encParams: CryptoGcmParamsLike = {
    algName: 'GcmParamsSpec',
    iv: { data: iv },
    aad: { data: encodeHarmonyUtf8(`req:${hello.challengeId}`) },
    authTag: { data: new Uint8Array(16) },
  };
  await encCipher.init(cf.CryptoMode?.ENCRYPT_MODE ?? 0, cSymKey, encParams);
  const plainObj: WifiPairClientPlainPayload = {
    name: deviceName,
    platform: HARMONY_CLIENT_PLATFORM,
    deviceInstallId: deviceInstallId,
  };
  const plainBlob: CryptoDataBlob = { data: encodeHarmonyUtf8(JSON.stringify(plainObj)) };
  const sealed = (await encCipher.doFinal(plainBlob)).data;
  if (sealed.length < 16) throw new Error('WIFI_PAIR_ENCRYPT_FAILED');
  const cipherPart = sealed.subarray(0, sealed.length - 16);
  const tagPart = sealed.subarray(sealed.length - 16);

  const reqPayload: WifiPairExchangeRequestBody = {
    challengeId: hello.challengeId,
    clientPubKey: clientPubKey,
    iv: encodeBase64Url(iv),
    ciphertext: encodeBase64Url(cipherPart),
    tag: encodeBase64Url(tagPart),
  };
  const reqHeaders: Record<string, string> = { 'content-type': 'application/json' };
  const exInit: HarmonyFetchInit = {
    method: 'POST',
    headers: reqHeaders,
    body: JSON.stringify(reqPayload),
  };
  const exRes = await fetchFn(`${baseUrl}/pair/exchange`, exInit);
  const exBody: WifiExchangeEnvelopePayload = JSON.parse(await readJsonTextSafe(exRes)) as WifiExchangeEnvelopePayload;
  if (!exRes.ok || typeof exBody.iv !== 'string' || typeof exBody.ciphertext !== 'string' || typeof exBody.tag !== 'string') {
    throw new Error(`WIFI_PAIR_FAILED_${exRes.status}: ${String(exBody.error || '6 位对位码验证失败')}`);
  }

  const serverKeyBlob: CryptoDataBlob = { data: serverKey };
  const sSymKey = await symGen.convertKey(serverKeyBlob);
  const decCipher = cf.createCipher('AES256|GCM|NoPadding');
  const decParams: CryptoGcmParamsLike = {
    algName: 'GcmParamsSpec',
    iv: { data: decodeBase64Url(exBody.iv) },
    aad: { data: encodeHarmonyUtf8(`res:${hello.challengeId}`) },
    authTag: { data: decodeBase64Url(exBody.tag) },
  };
  await decCipher.init(cf.CryptoMode?.DECRYPT_MODE ?? 1, sSymKey, decParams);
  const cipherBlob: CryptoDataBlob = { data: decodeBase64Url(exBody.ciphertext) };
  const opened = (await decCipher.doFinal(cipherBlob)).data;
  return JSON.parse(decodeHarmonyUtf8(opened)) as WifiPairExchangedPayload;
}

function buildNativeCryptoAdapter(): CryptoFrameworkLike {
  const modeTable: CryptoModeTable = {
    ENCRYPT_MODE: Number(cryptoFramework.CryptoMode?.ENCRYPT_MODE ?? 0),
    DECRYPT_MODE: Number(cryptoFramework.CryptoMode?.DECRYPT_MODE ?? 1),
  };
  const adapter: CryptoFrameworkLike = {
    CryptoMode: modeTable,
    createRandom: (): CryptoRandomGeneratorLike => {
      const rnd = cryptoFramework.createRandom();
      const gen: CryptoRandomGeneratorLike = {
        generateRandomSync: (len: number): CryptoDataBlob => {
          const out: CryptoDataBlob = { data: rnd.generateRandomSync(len).data };
          return out;
        },
      };
      return gen;
    },
    createMd: (algName: string): CryptoMdLike => {
      const nativeMd = cryptoFramework.createMd(algName);
      const md: CryptoMdLike = {
        update: async (input: CryptoDataBlob): Promise<void> => {
          const blob: cryptoFramework.DataBlob = { data: input.data };
          await nativeMd.update(blob);
        },
        digest: async (): Promise<CryptoDataBlob> => {
          const res = await nativeMd.digest();
          const out: CryptoDataBlob = { data: res.data };
          return out;
        },
      };
      return md;
    },
    createAsyKeyGenerator: (algName: string): CryptoAsyKeyGeneratorLike => {
      const nativeGen = cryptoFramework.createAsyKeyGenerator(algName);
      const gen: CryptoAsyKeyGeneratorLike = {
        generateKeyPair: async (): Promise<CryptoGeneratedKeyPairLike> => {
          const kp = await nativeGen.generateKeyPair();
          const pub: CryptoEncodedPubKeyLike = {
            getEncoded: (): CryptoDataBlob => {
              const out: CryptoDataBlob = { data: kp.pubKey.getEncoded().data };
              return out;
            },
          };
          const outKp: CryptoGeneratedKeyPairLike = { pubKey: pub, priKey: kp.priKey };
          return outKp;
        },
        convertKey: async (pubBlob: CryptoDataBlob, _priBlob: null): Promise<CryptoConvertedKeyPairLike> => {
          const rawPub: cryptoFramework.DataBlob = { data: pubBlob.data };
          const converted = await nativeGen.convertKey(rawPub, null);
          const outConv: CryptoConvertedKeyPairLike = { pubKey: converted.pubKey };
          return outConv;
        },
      };
      return gen;
    },
    createKeyAgreement: (algName: string): CryptoKeyAgreementLike => {
      const nativeKa = cryptoFramework.createKeyAgreement(algName);
      const ka: CryptoKeyAgreementLike = {
        generateSecret: async (priKey: Object, pubKey: Object): Promise<CryptoDataBlob> => {
          const res = await nativeKa.generateSecret(priKey as cryptoFramework.PriKey, pubKey as cryptoFramework.PubKey);
          const out: CryptoDataBlob = { data: res.data };
          return out;
        },
      };
      return ka;
    },
    createKdf: (algName: string): CryptoKdfLike => {
      const nativeKdf = cryptoFramework.createKdf(algName);
      const kdf: CryptoKdfLike = {
        generateSecret: async (spec: CryptoHkdfSpecLike): Promise<CryptoDataBlob> => {
          const nativeSpec: cryptoFramework.HKDFSpec = {
            algName: 'HKDF',
            key: spec.key,
            salt: spec.salt,
            info: spec.info,
            keySize: spec.keySize,
          };
          const res = await nativeKdf.generateSecret(nativeSpec);
          const out: CryptoDataBlob = { data: res.data };
          return out;
        },
      };
      return kdf;
    },
    createSymKeyGenerator: (algName: string): CryptoSymKeyGeneratorLike => {
      const nativeSym = cryptoFramework.createSymKeyGenerator(algName);
      const sym: CryptoSymKeyGeneratorLike = {
        convertKey: async (blob: CryptoDataBlob): Promise<Object> => {
          const rawBlob: cryptoFramework.DataBlob = { data: blob.data };
          return nativeSym.convertKey(rawBlob);
        },
      };
      return sym;
    },
    createCipher: (transformation: string): CryptoCipherLike => {
      const nativeCipher = cryptoFramework.createCipher(transformation);
      const cipher: CryptoCipherLike = {
        init: async (opMode: number, key: Object, params: CryptoGcmParamsLike): Promise<void> => {
          const mode = opMode === 1 ? cryptoFramework.CryptoMode.DECRYPT_MODE : cryptoFramework.CryptoMode.ENCRYPT_MODE;
          const nativeParams: cryptoFramework.GcmParamsSpec = {
            algName: params.algName,
            iv: { data: params.iv.data },
            aad: { data: params.aad.data },
            authTag: { data: params.authTag.data },
          };
          await nativeCipher.init(mode, key as cryptoFramework.SymKey, nativeParams);
        },
        doFinal: async (data: CryptoDataBlob): Promise<CryptoDataBlob> => {
          const rawData: cryptoFramework.DataBlob = { data: data.data };
          const res = await nativeCipher.doFinal(rawData);
          const out: CryptoDataBlob = { data: res.data };
          return out;
        },
      };
      return cipher;
    },
  };
  return adapter;
}

export function parseHarmonyBindUri(raw: string): ParsedHarmonyBind | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    const bare: ParsedHarmonyBind = {
      kind: 'bare-token',
      token: trimmed.toLowerCase(),
      vpnRoute: '',
      peerId: '',
      hostPubKeyFp: '',
      origin: '',
    };
    return bare;
  }
  if (trimmed.startsWith('autoloop://bind')) {
    const parsed = parseHarmonyUrl(trimmed);
    if (!parsed || parsed.protocol !== 'autoloop:' || parsed.hostname !== 'bind') return null;
    const token = getHarmonyQueryParam(parsed.search, 'token').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(token)) return null;
    const vpnRoute = getHarmonyQueryParam(parsed.search, 'route').trim();
    const peerId = getHarmonyQueryParam(parsed.search, 'peer').trim();
    const hostPubKeyFp = getHarmonyQueryParam(parsed.search, 'fp').trim();
    const origin = getHarmonyQueryParam(parsed.search, 'origin').trim();
    const bind: ParsedHarmonyBind = {
      kind: vpnRoute || peerId ? 'app-vpn' : 'bare-token',
      token: token,
      vpnRoute: vpnRoute,
      peerId: peerId,
      hostPubKeyFp: hostPubKeyFp,
      origin: origin,
    };
    return bind;
  }
  const webUrl = parseHarmonyUrl(trimmed);
  if (!webUrl) return null;
  const hashMatch = /^#bind=([0-9a-f]{64})$/i.exec(webUrl.hash);
  if (!hashMatch || webUrl.username || webUrl.password) return null;
  const customBind: ParsedHarmonyBind = {
    kind: 'custom-domain',
    token: hashMatch[1].toLowerCase(),
    vpnRoute: '',
    peerId: '',
    hostPubKeyFp: '',
    origin: webUrl.origin,
  };
  return customBind;
}

export function validateHarmonyForwardPath(pathWithQuery: string): string | null {
  if (typeof pathWithQuery !== 'string' || /[\0\r\n\\]/.test(pathWithQuery)) return null;
  // 只对路径部分查编码穿越；子目录产物的 ?path=docs%2F... 必须放行（与安卓 validateMobileForwardPath 同口径）
  const qIdx = pathWithQuery.indexOf('?');
  const pathname = (qIdx >= 0 ? pathWithQuery.slice(0, qIdx) : pathWithQuery).split('#')[0];
  if (/%2e|%2f|%5c|%00|%25|\.\./i.test(pathname)) return null;
  if (pathname.startsWith('/api/mobile/')) return pathWithQuery;
  if (/^\/mobile\/preview\?ticket=[A-Za-z0-9._~%-]+$/.test(pathWithQuery)) return pathWithQuery;
  return null;
}

export function consoleIdFromPeerOrOrigin(peerId: string, origin: string): string {
  const cleanPeer = String(peerId ?? '').trim();
  if (cleanPeer) return `peer_${cleanPeer.replace(/[^A-Za-z0-9._-]/g, '_')}`;
  const cleanOrigin = String(origin ?? '').trim().replace(/^https?:\/\//i, '').replace(/[^A-Za-z0-9._-]/g, '_');
  return `origin_${cleanOrigin || 'console'}`;
}

function toExtraData(body?: string | Uint8Array | null): string | ArrayBuffer | undefined {
  if (typeof body === 'string') return body;
  if (body instanceof Uint8Array) {
    return body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength) as ArrayBuffer;
  }
  return undefined;
}

function resolveNativeRequestMethod(method: string): http.RequestMethod {
  const upper = method.toUpperCase();
  if (upper === 'POST') return http.RequestMethod.POST;
  if (upper === 'PUT') return http.RequestMethod.PUT;
  if (upper === 'DELETE') return http.RequestMethod.DELETE;
  if (upper === 'HEAD') return http.RequestMethod.HEAD;
  return http.RequestMethod.GET;
}

function createNetworkKitFetchAdapter(httpApi: NetworkKitHttpApi | undefined, defaultTimeoutMs: number): HarmonyFetchFn {
  return async (url: string, init?: HarmonyFetchInit): Promise<HarmonyHttpResponse> => {
    const reqTimeout = Number(init?.timeoutMs ?? defaultTimeoutMs);
    if (httpApi && typeof httpApi.createHttp === 'function') {
      const client = httpApi.createHttp();
      const abortHandler = (): void => {
        try { client.destroy(); } catch { /* ignore */ }
      };
      if (init?.abortToken) {
        init.abortToken.onAbort(abortHandler);
      }
      try {
        const reqOpts: NetworkKitHttpRequestOptions = {
          method: String(init?.method ?? 'GET').toUpperCase(),
          header: copyStringRecord(init?.headers),
          extraData: toExtraData(init?.body),
          connectTimeout: reqTimeout,
          readTimeout: Math.max(reqTimeout, 15000),
          expectDataType: 2,
        };
        const res = await client.request(url, reqOpts);
        const textBody = typeof res.result === 'string'
          ? res.result
          : (res.result instanceof ArrayBuffer ? new Uint8Array(res.result) : '');
        return new HarmonyHttpResponseImpl(textBody, Number(res.responseCode) || 502, res.header);
      } finally {
        try { client.destroy(); } catch { /* ignore */ }
      }
    }

    let nativeClient: http.HttpRequest;
    try {
      nativeClient = http.createHttp();
    } catch {
      throw new Error('NETWORK_KIT_HTTP_UNAVAILABLE: NetworkKit HTTP 通道未就绪');
    }
    const abortNative = (): void => {
      try { nativeClient.destroy(); } catch { /* ignore */ }
    };
    if (init?.abortToken) {
      init.abortToken.onAbort(abortNative);
    }
    try {
      const nativeOpts: http.HttpRequestOptions = {
        method: resolveNativeRequestMethod(String(init?.method ?? 'GET')),
        header: copyStringRecord(init?.headers),
        extraData: toExtraData(init?.body),
        connectTimeout: reqTimeout,
        readTimeout: Math.max(reqTimeout, 15000),
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
      };
      const nativeRes = await nativeClient.request(url, nativeOpts);
      const textBody = typeof nativeRes.result === 'string'
        ? nativeRes.result
        : (nativeRes.result instanceof ArrayBuffer ? new Uint8Array(nativeRes.result) : '');
      const headerMap = nativeRes.header ? (nativeRes.header as Record<string, string>) : undefined;
      return new HarmonyHttpResponseImpl(textBody, Number(nativeRes.responseCode) || 502, headerMap);
    } finally {
      try { nativeClient.destroy(); } catch { /* ignore */ }
    }
  };
}

function invokeWithAbortAndTimeout(
  fetchFn: HarmonyFetchFn,
  url: string,
  init: HarmonyFetchInit,
  abortToken: HarmonyStreamAbortToken,
  timeoutMs: number,
): Promise<HarmonyHttpResponse> {
  return new Promise<HarmonyHttpResponse>((resolve, reject) => {
    let settled = false;
    let timerId: number = -1;
    const finishOk = (res: HarmonyHttpResponse): void => {
      if (settled) return;
      settled = true;
      if (timerId >= 0) clearTimeout(timerId);
      resolve(res);
    };
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      if (timerId >= 0) clearTimeout(timerId);
      reject(err);
    };

    abortToken.onAbort(() => {
      finishErr(new Error('STREAM_ABORTED'));
    });

    if (timeoutMs > 0) {
      timerId = setTimeout(() => {
        finishErr(new Error('DIRECT_CONNECT_TIMEOUT'));
      }, timeoutMs);
    }

    void (async (): Promise<void> => {
      try {
        const res = await fetchFn(url, init);
        finishOk(res);
      } catch (err) {
        finishErr(normalizeTunnelError(err as Object));
      }
    })();
  });
}

const SESSION_CREATE_REMOTE_TIMEOUT_MS = 30000;
const NETWORK_KIT_TIMEOUT_ERROR_CODE = 2300028;

interface HarmonyErrorLike {
  code?: number | string;
  name?: string;
  message?: string;
}

function normalizeTunnelError(err: Object): Error {
  if (err instanceof Error) return err;
  const info = err as HarmonyErrorLike;
  const codeText = info && info.code !== undefined && info.code !== null ? String(info.code) : '';
  const nameText = info && typeof info.name === 'string' ? info.name : '';
  const msgText = info && typeof info.message === 'string' ? info.message : '';
  const parts: string[] = [];
  if (nameText) parts.push(nameText);
  if (codeText) parts.push(`code=${codeText}`);
  if (msgText) parts.push(msgText);
  if (parts.length > 0) return new Error(parts.join(' '));
  return new Error(String(err));
}

function isHarmonySessionCreateRequest(method: string | undefined, safePath: string): boolean {
  const verb = String(method ?? 'GET').toUpperCase();
  const qIdx = safePath.indexOf('?');
  const pathOnly = qIdx >= 0 ? safePath.slice(0, qIdx) : safePath;
  return verb === 'POST' && pathOnly === '/api/mobile/sessions';
}

function isTunnelTimeoutError(err: Object): boolean {
  if (err && typeof err === 'object') {
    const info = err as HarmonyErrorLike;
    const numCode = Number(info.code);
    if (Number.isFinite(numCode) && numCode === NETWORK_KIT_TIMEOUT_ERROR_CODE) return true;
    const codeStr = info.code !== undefined && info.code !== null ? String(info.code) : '';
    const nameStr = typeof info.name === 'string' ? info.name : '';
    const msgStr = typeof info.message === 'string' ? info.message : '';
    const combined = `${codeStr} ${nameStr} ${msgStr}`;
    if (/\b2300028\b|DIRECT_CONNECT_TIMEOUT|AbortError|TimeoutError|timed?\s*out|ETIMEDOUT/i.test(combined)) {
      return true;
    }
  }
  const text = String(err ?? '');
  return /\b2300028\b|DIRECT_CONNECT_TIMEOUT|AbortError|TimeoutError|timed?\s*out|ETIMEDOUT/i.test(text);
}

function sessionCreateUncertainResponse(): HarmonyHttpResponse {
  return jsonErrorResponse(
    502,
    '控制台响应超时或连接中断，会话可能已在后台创建，请先刷新会话列表确认，避免重复创建',
    'SESSION_CREATE_UNCERTAIN',
  );
}

export function createHarmonyTunnelClient(options?: HarmonyTunnelClientOptions): HarmonyTunnelClient {
  const directTimeoutMs = Number(options?.directTimeoutMs ?? 1500);
  const remoteTimeoutMs = Number(options?.remoteTimeoutMs ?? 12000);
  const fetchFn: HarmonyFetchFn = options?.fetchImpl
    ?? createNetworkKitFetchAdapter(options?.httpApi, directTimeoutMs);

  const peers = new Map<string, HarmonyPeerRecord>();
  const rejectedTickets = new Map<string, string>();
  const activeStreams = new Map<string, Set<() => void>>();

  const getDeviceInstallId = async (): Promise<string> => {
    if (!options?.getDeviceInstallId) throw new Error('INSTALL_ID_STORE_UNAVAILABLE');
    const id = await options.getDeviceInstallId();
    if (!/^[A-Za-z0-9._:-]{3,128}$/.test(id)) throw new Error('INVALID_INSTALL_ID');
    return id;
  };

  const setRouteState = (consoleId: string, next: PeerRouteState): void => {
    const peer = peers.get(consoleId);
    if (!peer) return;
    if (peer.routeState !== next) {
      peer.routeState = next;
      if (options?.onRouteChange) {
        const ev: RouteChangeEvent = { consoleId: consoleId, state: next };
        options.onRouteChange(ev);
      }
    }
  };

  const createUdpAdapter = (): UdpSocketLike => {
    if (options?.socketApi && typeof options.socketApi.constructUDPSocketInstance === 'function') {
      return options.socketApi.constructUDPSocketInstance();
    }
    try {
      const nativeUdp = socket.constructUDPSocketInstance();
      const adapter: UdpSocketLike = {
        bind: (addr: UdpBindAddress): Promise<void> => {
          const netAddr: socket.NetAddress = { address: addr.address, port: addr.port };
          return nativeUdp.bind(netAddr);
        },
        setExtraOptions: (opts: UdpExtraOptions): Promise<void> => {
          const extra: socket.UDPExtraOptions = { broadcast: opts.broadcast };
          return nativeUdp.setExtraOptions(extra);
        },
        on: (_event: 'message', cb: (value: UdpIncomingMessage) => void): void => {
          nativeUdp.on('message', (info: socket.SocketMessageInfo) => {
            const rInfo: UdpRemoteInfo = { address: info.remoteInfo?.address };
            const msg: UdpIncomingMessage = { message: info.message, remoteInfo: rInfo };
            cb(msg);
          });
        },
        send: (opts: UdpSendOptions): Promise<void> => {
          const dest: socket.NetAddress = { address: opts.address.address, port: opts.address.port };
          const sendOpts: socket.UDPSendOptions = { data: opts.data, address: dest };
          return nativeUdp.send(sendOpts);
        },
        close: (): Promise<void> => nativeUdp.close(),
      };
      return adapter;
    } catch {
      throw new Error('WIFI_DISCOVER_UNAVAILABLE: NetworkKit UDP 广播不可用');
    }
  };

  const discoverViaUdpSocket = async (opts?: WifiDiscoverOptions): Promise<WifiDiscoveredConsole> => {
    if (options?.discoverWifiImpl) return options.discoverWifiImpl(opts);
    const targetHost = String(opts?.host || '255.255.255.255');
    const udpPort = Number(opts?.udpPort || DEFAULT_WIFI_DISCOVERY_UDP_PORT);
    const timeoutMs = Number(opts?.timeoutMs || 1000);
    const udp = createUdpAdapter();

    return new Promise<WifiDiscoveredConsole>((resolve, reject) => {
      let settled = false;
      const done = (err: Error | null, payload?: WifiDiscoveredConsole): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void udp.close().catch(() => {});
        if (err || !payload) reject(err ?? new Error('WIFI_DISCOVER_EMPTY'));
        else resolve(payload);
      };
      const timer = setTimeout(() => {
        done(new Error('WIFI_DISCOVER_TIMEOUT: 未在当前 Wi-Fi 发现已开启配对窗口的控制台'));
      }, timeoutMs);

      udp.on('message', (value: UdpIncomingMessage) => {
        try {
          const text = decodeHarmonyUtf8(new Uint8Array(value.message));
          const parsed: UdpDiscoverBeaconPayload = JSON.parse(text) as UdpDiscoverBeaconPayload;
          if (parsed && parsed.protocol === 'nomoto-wifi-pair-v1' && Number(parsed.tcpPort) > 0) {
            const found: WifiDiscoveredConsole = {
              host: String(value.remoteInfo?.address || parsed.host || ''),
              tcpPort: Number(parsed.tcpPort),
              consoleName: typeof parsed.consoleName === 'string' ? parsed.consoleName : undefined,
            };
            done(null, found);
          }
        } catch {
          // 忽略非配对响应包
        }
      });

      const bindAddr: UdpBindAddress = { address: '0.0.0.0', port: 0 };
      const broadcastOpts: UdpExtraOptions = { broadcast: true };
      const sendTarget: UdpSendAddress = { address: targetHost, port: udpPort };
      const sendOpts: UdpSendOptions = { data: WIFI_DISCOVER_MAGIC, address: sendTarget };

      void (async (): Promise<void> => {
        try {
          await udp.bind(bindAddr);
          if (targetHost === '255.255.255.255' && udp.setExtraOptions) {
            await udp.setExtraOptions(broadcastOpts);
          }
          await udp.send(sendOpts);
        } catch (err) {
          done(err instanceof Error ? err : new Error(String(err)));
        }
      })();
    });
  };

  const getPeer = (consoleId: string): HarmonyPeerRecord | null => {
    const entry = peers.get(consoleId);
    return entry ? clonePeerRecord(entry) : null;
  };

  const listPeers = (): HarmonyPeerRecord[] => {
    const out: HarmonyPeerRecord[] = [];
    peers.forEach((item: HarmonyPeerRecord) => {
      out.push(clonePeerRecord(item));
    });
    return out;
  };

  const registerPeer = (meta: RegisterPeerInput): HarmonyPeerRecord => {
    const consoleId = String(meta.consoleId ?? '').trim();
    if (!consoleId) throw new Error('INVALID_CONSOLE_ID');
    const prev = peers.get(consoleId);
    const peerId = String(meta.peerId ?? prev?.peerId ?? '');
    const lanOrigin = String(meta.lanOrigin ?? prev?.lanOrigin ?? '');
    const routeState: PeerRouteState = !peerId ? 'custom-domain' : (lanOrigin ? 'p2p' : 'relay');
    const incomingTicket = String(meta.vpnTicket ?? prev?.vpnTicket ?? '');
    const rejectedTicket = rejectedTickets.get(consoleId) ?? '';
    if (incomingTicket !== rejectedTicket) rejectedTickets.delete(consoleId);
    const effectiveTicket = incomingTicket === rejectedTicket ? '' : incomingTicket;
    const record: HarmonyPeerRecord = {
      consoleId: consoleId,
      peerId: peerId,
      origin: String(meta.origin ?? prev?.origin ?? ''),
      lanOrigin: lanOrigin,
      vpnRoute: String(meta.vpnRoute ?? prev?.vpnRoute ?? ''),
      vpnTicket: effectiveTicket,
      hostPubKeyFp: String(meta.hostPubKeyFp ?? prev?.hostPubKeyFp ?? ''),
      deviceToken: String(meta.deviceToken ?? prev?.deviceToken ?? ''),
      routeState: routeState,
      revoked: false,
    };
    peers.set(consoleId, record);
    return clonePeerRecord(record);
  };

  const trackActiveStream = (consoleId: string, abortStream: () => void): () => void => {
    let bucket = activeStreams.get(consoleId);
    if (!bucket) {
      bucket = new Set<() => void>();
      activeStreams.set(consoleId, bucket);
    }
    const targetBucket = bucket;
    targetBucket.add(abortStream);
    return (): void => {
      targetBucket.delete(abortStream);
    };
  };

  const bindWithCode = async (input: BindWithCodeInput): Promise<BindWithCodeResult> => {
    const parsed = parseHarmonyBindUri(input.bindCode);
    if (!parsed) {
      throw new Error('BIND_INVALID: 绑定码格式无效，请在控制台重新生成');
    }
    const safeDeviceName = String(input.deviceName || 'HUAWEI Pura X Max').trim() || 'HUAWEI Pura X Max';
    const bindPayload: MobileBindRequestBody = {
      token: parsed.token,
      name: safeDeviceName,
      platform: HARMONY_CLIENT_PLATFORM,
      deviceInstallId: await getDeviceInstallId(),
    };

    if (parsed.kind === 'app-vpn' && parsed.vpnRoute && parsed.peerId) {
      const bindUrl = `${parsed.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(parsed.peerId)}/api/mobile/bind`;
      const headers: Record<string, string> = {
        'accept': 'application/json',
        'content-type': 'application/json',
        'x-console-request': '1',
        'x-device-install-id': bindPayload.deviceInstallId,
      };
      if (parsed.hostPubKeyFp) headers['x-vpn-peer-fp'] = parsed.hostPubKeyFp;
      const reqInit: HarmonyFetchInit = {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(bindPayload),
      };
      const res = await fetchFn(bindUrl, reqInit);
      const data: MobileBindResponsePayload = JSON.parse(await readJsonTextSafe(res)) as MobileBindResponsePayload;
      if (!res.ok || typeof data.deviceToken !== 'string' || !data.deviceToken) {
        throw new Error(`BIND_FAILED_${res.status}: ${String(data.error || '官方中转通道绑定失败')}`);
      }
      const consoleId = consoleIdFromPeerOrOrigin(parsed.peerId, parsed.vpnRoute);
      const title = String(input.consoleName || data.consoleName || parsed.peerId).trim();
      const regMeta: RegisterPeerInput = {
        consoleId: consoleId,
        peerId: parsed.peerId,
        origin: String(data.lanOrigin || parsed.origin || parsed.vpnRoute),
        lanOrigin: typeof data.lanOrigin === 'string' ? data.lanOrigin : '',
        vpnRoute: parsed.vpnRoute,
        vpnTicket: typeof data.vpnTicket === 'string' ? data.vpnTicket : '',
        hostPubKeyFp: parsed.hostPubKeyFp,
        deviceToken: data.deviceToken,
      };
      const peer = registerPeer(regMeta);
      const out: BindWithCodeResult = {
        consoleId: consoleId,
        title: title,
        deviceToken: data.deviceToken,
        peer: peer,
      };
      return out;
    }

    const targetOrigin = String(parsed.origin || input.fallbackOrigin || '').trim();
    if (!targetOrigin) {
      throw new Error('ORIGIN_REQUIRED: 裸令牌绑定需要提供控制台地址');
    }
    const directHeaders: Record<string, string> = {
      'accept': 'application/json',
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-install-id': bindPayload.deviceInstallId,
    };
    const directInit: HarmonyFetchInit = {
      method: 'POST',
      headers: directHeaders,
      body: JSON.stringify(bindPayload),
    };
    const res = await fetchFn(joinOriginAndPath(targetOrigin, '/api/mobile/bind'), directInit);
    const data: MobileBindResponsePayload = JSON.parse(await readJsonTextSafe(res)) as MobileBindResponsePayload;
    if (!res.ok || typeof data.deviceToken !== 'string' || !data.deviceToken) {
      throw new Error(`BIND_FAILED_${res.status}: ${String(data.error || '控制台绑定失败')}`);
    }
    const peerId = typeof data.peerId === 'string' ? data.peerId.trim() : '';
    const consoleId = consoleIdFromPeerOrOrigin(peerId, targetOrigin);
    const title = String(input.consoleName || data.consoleName || targetOrigin).trim();
    const directMeta: RegisterPeerInput = {
      consoleId: consoleId,
      peerId: peerId,
      origin: targetOrigin,
      lanOrigin: typeof data.lanOrigin === 'string' ? data.lanOrigin : '',
      vpnRoute: typeof data.vpnRoute === 'string' ? data.vpnRoute : '',
      vpnTicket: typeof data.vpnTicket === 'string' ? data.vpnTicket : '',
      hostPubKeyFp: typeof data.hostPubKeyFp === 'string' ? data.hostPubKeyFp : '',
      deviceToken: data.deviceToken,
    };
    const peer = registerPeer(directMeta);
    const out: BindWithCodeResult = {
      consoleId: consoleId,
      title: title,
      deviceToken: data.deviceToken,
      peer: peer,
    };
    return out;
  };

  const pairWithSixDigitCode = async (input: WifiPairInput): Promise<HarmonyPeerRecord> => {
    const cleanPin = String(input.pairCode ?? '').replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanPin)) {
      throw new Error('PAIR_CODE_FORMAT: 请输入电脑屏幕上的 6 位数字对位码');
    }
    let host = String(input.host ?? '').trim();
    let tcpPort = Number(input.tcpPort ?? 0);
    if ((!host || host === '255.255.255.255' || tcpPort <= 0) && !options?.pairExchangeImpl) {
      const discOpts: WifiDiscoverOptions = { host: host || '255.255.255.255' };
      const discovered = await discoverViaUdpSocket(discOpts);
      host = discovered.host;
      tcpPort = discovered.tcpPort;
    }
    if (options?.pairExchangeImpl) {
      const pairReq: PairExchangeRequest = {
        host: host || '127.0.0.1',
        tcpPort: tcpPort,
        pairCode: cleanPin,
        deviceName: String(input.deviceName || 'HUAWEI Pura X Max'),
        platform: HARMONY_CLIENT_PLATFORM,
        deviceInstallId: await getDeviceInstallId(),
      };
      const exchanged = await options.pairExchangeImpl(pairReq);
      const cid = String(exchanged.consoleId || consoleIdFromPeerOrOrigin(exchanged.peerId ?? '', exchanged.lanOrigin ?? ''));
      const meta: RegisterPeerInput = {
        consoleId: cid,
        peerId: exchanged.peerId,
        origin: exchanged.lanOrigin || exchanged.vpnRoute || '',
        lanOrigin: exchanged.lanOrigin,
        vpnRoute: exchanged.vpnRoute,
        vpnTicket: exchanged.vpnTicket,
        hostPubKeyFp: exchanged.hostPubKeyFp,
        deviceToken: exchanged.deviceToken,
      };
      return registerPeer(meta);
    }
    if (!host || host === '255.255.255.255' || tcpPort <= 0) {
      throw new Error('WIFI_PAIR_ENDPOINT_INVALID: 未获取到有效的同 Wi-Fi 控制台地址与端口');
    }
    const safeName = String(input.deviceName || 'HUAWEI Pura X Max');
    if (!options?.cryptoApi && typeof cryptoFramework.createAsyKeyGenerator !== 'function') {
      throw new Error('WIFI_PAIR_TRANSPORT_UNAVAILABLE: CryptoArchitectureKit X25519/HKDF/AES-GCM 不可用');
    }
    const cf: CryptoFrameworkLike = options?.cryptoApi ?? buildNativeCryptoAdapter();
    const exchanged = await exchangeWifiPairViaInjectedCrypto(cf, fetchFn, host, tcpPort, cleanPin, safeName, await getDeviceInstallId());

    const deviceToken = String(exchanged.deviceToken ?? '').trim();
    if (!deviceToken) throw new Error('WIFI_PAIR_MISSING_TOKEN');
    const peerId = typeof exchanged.peerId === 'string' ? exchanged.peerId.trim() : '';
    const lanOrigin = typeof exchanged.lanOrigin === 'string' ? exchanged.lanOrigin : `http://${host}:${tcpPort}`;
    const cid = String(exchanged.consoleId || consoleIdFromPeerOrOrigin(peerId, lanOrigin));
    const meta: RegisterPeerInput = {
      consoleId: cid,
      peerId: peerId,
      origin: lanOrigin,
      lanOrigin: lanOrigin,
      vpnRoute: typeof exchanged.vpnRoute === 'string' ? exchanged.vpnRoute : '',
      vpnTicket: typeof exchanged.vpnTicket === 'string' ? exchanged.vpnTicket : '',
      hostPubKeyFp: typeof exchanged.hostPubKeyFp === 'string' ? exchanged.hostPubKeyFp : '',
      deviceToken: deviceToken,
    };
    return registerPeer(meta);
  };

  const fetchForConsole = async (
    consoleId: string,
    pathWithQuery: string,
    init?: HarmonyFetchInit,
  ): Promise<HarmonyHttpResponse> => {
    const safePath = validateHarmonyForwardPath(pathWithQuery);
    if (!safePath) {
      return jsonErrorResponse(403, '应用级直连通道仅允许访问 /api/mobile/* 设备接口', 'APP_VPN_FORBIDDEN_PATH');
    }
    const peer = peers.get(consoleId);
    if (!peer || peer.revoked || !peer.deviceToken) {
      return jsonErrorResponse(401, '设备授权已失效，请重新绑定', 'DEVICE_REVOKED');
    }

    const streamAbort = new HarmonyStreamAbortToken();
    const untrack = trackActiveStream(consoleId, () => {
      streamAbort.abort();
    });

    const authHeaders: Record<string, string> = {
      'x-device-token': peer.deviceToken,
      'x-console-request': '1',
      'x-device-install-id': await getDeviceInstallId(),
    };
    const headers = copyStringRecord(init?.headers, authHeaders);

    const isSessionCreate = isHarmonySessionCreateRequest(init?.method, safePath);
    const explicitTimeout = Number(init?.timeoutMs);
    const effectiveRemoteTimeoutMs = Number.isFinite(explicitTimeout) && explicitTimeout > 0
      ? explicitTimeout
      : (isSessionCreate ? Math.max(remoteTimeoutMs, SESSION_CREATE_REMOTE_TIMEOUT_MS) : remoteTimeoutMs);
    const effectiveLanTimeoutMs = isSessionCreate && peer.routeState === 'p2p'
      ? Math.max(directTimeoutMs, effectiveRemoteTimeoutMs)
      : directTimeoutMs;

    try {
      // 1) 同 Wi-Fi 点对点直连优先
      if (peer.lanOrigin) {
        try {
          const lanInit: HarmonyFetchInit = {
            method: init?.method,
            headers: headers,
            body: init?.body,
            abortToken: streamAbort,
            timeoutMs: effectiveLanTimeoutMs,
          };
          const res = await invokeWithAbortAndTimeout(
            fetchFn,
            `${peer.lanOrigin.replace(/\/$/, '')}${safePath}`,
            lanInit,
            streamAbort,
            isSessionCreate && peer.routeState === 'p2p' ? effectiveLanTimeoutMs + 5000 : effectiveLanTimeoutMs,
          );
          if (res.status !== 502) {
            setRouteState(consoleId, 'p2p');
            return res;
          }
          // 非幂等新建会话在 lanOrigin 收到 502 后绝不穿透重发 relay/custom-domain，避免重复建会话或掩盖明确业务报错。
          if (isSessionCreate) {
            return res;
          }
        } catch (err) {
          if (streamAbort.aborted) {
            return jsonErrorResponse(401, '连接已因解绑中断', 'DEVICE_REVOKED');
          }
          // 已在同 Wi-Fi p2p 态下发出新建会话但响应超时：绝不跨通道重发非幂等 POST，直接返回不确定态让前端核对。
          if (isSessionCreate && peer.routeState === 'p2p' && isTunnelTimeoutError(err as Object)) {
            return sessionCreateUncertainResponse();
          }
        }
      }

      // 2) vpn-service 多路复用 / HTTP 中转兜底
      if (peer.peerId && peer.vpnRoute) {
        try {
          const relayUrl = `${peer.vpnRoute.replace(/\/$/, '')}/v1/relay/${encodeURIComponent(peer.peerId)}${safePath}`;
          for (let attempt = 0; attempt < 2; attempt += 1) {
            const omitTicket = attempt === 1;
            const sentTicket = omitTicket ? '' : peer.vpnTicket;
            const relayHeaders = copyStringRecord(headers);
            if (sentTicket) relayHeaders['x-vpn-ticket'] = sentTicket;
            else if (peer.hostPubKeyFp) relayHeaders['x-vpn-peer-fp'] = peer.hostPubKeyFp;
            const relayInit: HarmonyFetchInit = {
              method: init?.method,
              headers: relayHeaders,
              body: init?.body,
              abortToken: streamAbort,
              timeoutMs: effectiveRemoteTimeoutMs,
            };
            const res = await invokeWithAbortAndTimeout(fetchFn, relayUrl, relayInit, streamAbort, effectiveRemoteTimeoutMs + 5000);
            if (res.status === 401 && isRelayTicketErrorBody(await readJsonTextSafe(res))) {
              if (sentTicket) {
                rejectedTickets.set(consoleId, sentTicket);
                if (peer.vpnTicket === sentTicket) peer.vpnTicket = '';
              }
              if (!omitTicket && sentTicket && peer.hostPubKeyFp && peer.deviceToken) continue;
              setRouteState(consoleId, 'offline');
              return relayTicketFailedResponse();
            }
            setRouteState(consoleId, res.status === 502 ? 'offline' : 'relay');
            return res;
          }
        } catch (err) {
          setRouteState(consoleId, 'offline');
          // 新建会话在 relay 超时后绝不重发到自有域名，避免重复创建两个会话。
          if (isSessionCreate && isTunnelTimeoutError(err as Object)) {
            return sessionCreateUncertainResponse();
          }
        }
      }

      // 3) 自有域名 HTTPS
      if (peer.origin) {
        try {
          const customInit: HarmonyFetchInit = {
            method: init?.method,
            headers: headers,
            body: init?.body,
            abortToken: streamAbort,
            timeoutMs: effectiveRemoteTimeoutMs,
          };
          const res = await invokeWithAbortAndTimeout(
            fetchFn,
            joinOriginAndPath(peer.origin, safePath),
            customInit,
            streamAbort,
            effectiveRemoteTimeoutMs + 5000,
          );
          setRouteState(consoleId, res.status === 502 ? 'offline' : 'custom-domain');
          return res;
        } catch (err) {
          setRouteState(consoleId, 'offline');
          if (isSessionCreate && isTunnelTimeoutError(err as Object)) {
            return sessionCreateUncertainResponse();
          }
        }
      }

      setRouteState(consoleId, 'offline');
      return jsonErrorResponse(502, '目标电脑控制台当前不可达', 'HOST_OFFLINE');
    } finally {
      untrack();
    }
  };

  const revokePeer = (consoleId: string): RevokePeerResult => {
    const peer = peers.get(consoleId);
    if (peer) {
      peer.revoked = true;
      peer.deviceToken = '';
      peer.vpnTicket = '';
    }
    const streamSet = activeStreams.get(consoleId);
    let abortedStreams = 0;
    if (streamSet) {
      streamSet.forEach((abortFn: () => void) => {
        abortedStreams += 1;
        try { abortFn(); } catch { /* ignore */ }
      });
      streamSet.clear();
      activeStreams.delete(consoleId);
    }
    peers.delete(consoleId);
    if (options?.onRevoked) {
      options.onRevoked(consoleId);
    }
    const out: RevokePeerResult = { abortedStreams: abortedStreams };
    return out;
  };

  const handleMuxControlFrame = (consoleId: string, frameType: number, payloadCode?: string): MuxControlResult => {
    if (frameType === MUX_FRAME.CONTROL_REVOKE || (frameType === MUX_FRAME.STREAM_RST && payloadCode === 'DEVICE_REVOKED')) {
      const res = revokePeer(consoleId);
      const revokedRes: MuxControlResult = { revoked: true, abortedStreams: res.abortedStreams };
      return revokedRes;
    }
    const noopRes: MuxControlResult = { revoked: false, abortedStreams: 0 };
    return noopRes;
  };

  const client: HarmonyTunnelClient = {
    parseHarmonyBindUri: parseHarmonyBindUri,
    validateHarmonyForwardPath: validateHarmonyForwardPath,
    discoverLanConsole: discoverViaUdpSocket,
    getPeer: getPeer,
    listPeers: listPeers,
    registerPeer: registerPeer,
    trackActiveStream: trackActiveStream,
    bindWithCode: bindWithCode,
    pairWithSixDigitCode: pairWithSixDigitCode,
    fetchForConsole: fetchForConsole,
    handleMuxControlFrame: handleMuxControlFrame,
    revokePeer: revokePeer,
  };
  return client;
}
