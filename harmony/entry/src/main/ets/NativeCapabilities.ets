// 鸿蒙原生能力桥（PushKit platform:'harmony'、userAuth 面容/指纹门禁、asset 硬件安全存储、ScanKit/图库识码）：
// 严格执行 isMainFrame === true && origin === 'nomoto://console' 顶层来源守卫，对插件无源沙箱 iframe 零暴露。
import { pushService } from '@kit.PushKit';
import { userAuth } from '@kit.UserAuthenticationKit';
import { asset } from '@kit.AssetStoreKit';
import { scanBarcode, scanCore, detectBarcode } from '@kit.ScanKit';
import { picker } from '@kit.CoreFileKit';

export const TRUSTED_CONSOLE_ORIGIN = 'nomoto://console';
export const HARMONY_PUSH_PLATFORM = 'harmony';
export const REVOKE_DEADLINE_MS = 1000;

export interface BridgeFrameContext {
  isMainFrame: boolean;
  origin: string;
}

export interface UserAuthResultLike {
  result: number;
  authType?: number;
}

export interface UserAuthInstanceLike {
  on: (type: 'result', callback: { onResult: (res: UserAuthResultLike) => void }) => void;
  off?: (type: 'result') => void;
  start: () => void;
}

export interface UserAuthApiLike {
  UserAuthType?: { FACE?: number; FINGERPRINT?: number };
  AuthTrustLevel?: { ATL3?: number };
  UserAuthResultCode?: { SUCCESS?: number };
  getUserAuthInstance?: (
    authParam: { challenge: Uint8Array; authType: number[]; authTrustLevel: number },
    widgetParam: { title: string },
  ) => UserAuthInstanceLike;
}

export interface AssetApiLike {
  Tag?: {
    SECRET?: number;
    ALIAS?: number;
    ACCESSIBILITY?: number;
    CONFLICT_RESOLUTION?: number;
    RETURN_TYPE?: number;
  };
  Accessibility?: { DEVICE_FIRST_UNLOCKED?: number };
  ConflictResolution?: { OVERWRITE?: number };
  ReturnType?: { ALL?: number };
  add?: (attributes: Map<number, unknown>) => Promise<void>;
  update?: (query: Map<number, unknown>, attributesToUpdate: Map<number, unknown>) => Promise<void>;
  query?: (query: Map<number, unknown>) => Promise<Array<Map<number, unknown>>>;
  remove?: (query: Map<number, unknown>) => Promise<void>;
}

export interface PushApiLike {
  getToken?: () => Promise<string>;
}

export interface ScanBarcodeApiLike {
  startScanForResult?: (
    context: unknown,
    options: { scanTypes: number[]; enableMultiMode?: boolean; enableAlbum?: boolean },
  ) => Promise<{ originalValue?: string } | Array<{ originalValue?: string }>>;
}

export interface DetectBarcodeApiLike {
  decode?: (
    inputImage: { uri: string },
    options: { scanTypes: number[] },
  ) => Promise<Array<{ originalValue?: string }>>;
}

export interface PhotoViewPickerInstanceLike {
  select: (options: { MIMEType?: string; maxSelectNumber?: number }) => Promise<{ photoUris?: string[] }>;
}

export interface PickerApiLike {
  PhotoViewMIMETypes?: { IMAGE_TYPE?: string };
  PhotoViewPicker?: new (context?: unknown) => PhotoViewPickerInstanceLike;
}

export function isTrustedMainFrame(frame: BridgeFrameContext | null | undefined): boolean {
  if (!frame || typeof frame !== 'object') return false;
  if (frame.isMainFrame !== true) return false;
  const normalized = String(frame.origin ?? '').trim().replace(/\/+$/, '');
  return normalized === TRUSTED_CONSOLE_ORIGIN;
}

export function assertTrustedMainFrame(frame: BridgeFrameContext | null | undefined): void {
  if (!isTrustedMainFrame(frame)) {
    throw new Error('BRIDGE_FORBIDDEN_FRAME: 原生能力桥仅向顶层 nomoto://console 主框架开放');
  }
}

export function decodeHarmonyBindQr(candidates: string[]): { ok: boolean; bindCode?: string; error?: string } {
  const valid = new Set<string>();
  for (const raw of candidates) {
    const text = String(raw ?? '').trim();
    if (!text) continue;
    if (text.startsWith('autoloop://bind?') || /^[0-9a-f]{64}$/i.test(text) || /\/mobile\/#bind=[0-9a-f]{64}$/i.test(text)) {
      valid.add(text);
    }
  }
  if (valid.size === 0) return { ok: false, error: 'INVALID_BIND' };
  if (valid.size > 1) return { ok: false, error: 'AMBIGUOUS_MULTI_QR' };
  return { ok: true, bindCode: [...valid][0] };
}

function encodeUtf8(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function decodeUtf8(bytes: unknown): string {
  if (bytes instanceof Uint8Array) return new TextDecoder('utf-8').decode(bytes);
  if (ArrayBuffer.isView(bytes)) {
    return new TextDecoder('utf-8').decode(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  }
  return '';
}

function assetAliasForConsole(consoleId: string): Uint8Array {
  return encodeUtf8(`nomoto.console.${consoleId}`);
}

const CATALOG_ASSET_KEY = '__catalog_v1__';

async function verifyWithUserAuthKit(
  api: UserAuthApiLike | undefined,
): Promise<{ ok: boolean; method: 'FACE' | 'FINGERPRINT'; error?: string }> {
  if (!api || typeof api.getUserAuthInstance !== 'function') {
    // 缺少真实系统生物识别 Kit 时严格 fail-closed，绝不默认放行
    return { ok: false, method: 'FACE', error: 'USER_AUTH_UNAVAILABLE' };
  }
  const faceType = api.UserAuthType?.FACE ?? 2;
  const fingerType = api.UserAuthType?.FINGERPRINT ?? 4;
  const trustLevel = api.AuthTrustLevel?.ATL3 ?? 30000;
  const successCode = api.UserAuthResultCode?.SUCCESS ?? 12500000;
  const challenge = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === 'function') {
    globalThis.crypto.getRandomValues(challenge);
  }

  return new Promise(resolve => {
    let settled = false;
    const finish = (outcome: { ok: boolean; method: 'FACE' | 'FINGERPRINT'; error?: string }) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, method: 'FACE', error: 'USER_AUTH_TIMEOUT' });
    }, 15000);

    try {
      const instance = api.getUserAuthInstance!(
        { challenge, authType: [faceType, fingerType], authTrustLevel: trustLevel },
        { title: '验证面容或指纹以解锁 NoMoTo' },
      );
      instance.on('result', {
        onResult(res: UserAuthResultLike) {
          clearTimeout(timer);
          try { instance.off?.('result'); } catch { /* ignore */ }
          const ok = Number(res?.result) === successCode;
          const method = Number(res?.authType) === fingerType ? 'FINGERPRINT' : 'FACE';
          finish(ok ? { ok: true, method } : { ok: false, method, error: `USER_AUTH_CODE_${String(res?.result ?? 'UNKNOWN')}` });
        },
      });
      instance.start();
    } catch {
      clearTimeout(timer);
      finish({ ok: false, method: 'FACE', error: 'USER_AUTH_START_FAILED' });
    }
  });
}

function assertHardwareAssetApi(api: AssetApiLike | undefined): Required<Pick<AssetApiLike, 'add' | 'query' | 'remove'>> {
  if (!api || typeof api.add !== 'function' || typeof api.query !== 'function' || typeof api.remove !== 'function') {
    throw new Error('ASSET_STORE_UNAVAILABLE: 硬件 AssetStoreKit 不可用，拒绝退回内存明文存储');
  }
  return { add: api.add.bind(api), query: api.query.bind(api), remove: api.remove.bind(api) };
}

export function createNativeCapabilitiesBridge(deps?: {
  context?: unknown;
  tunnelClient?: {
    revokePeer: (consoleId: string) => { abortedStreams: number };
    fetchForConsole: (consoleId: string, pathWithQuery: string, init?: RequestInit) => Promise<Response>;
    pairWithSixDigitCode?: (input: { host: string; tcpPort: number; pairCode: string; deviceName?: string }) => Promise<unknown>;
  };
  userAuthApi?: UserAuthApiLike;
  assetApi?: AssetApiLike;
  pushApi?: PushApiLike;
  scanBarcodeApi?: ScanBarcodeApiLike;
  detectBarcodeApi?: DetectBarcodeApiLike;
  pickerApi?: PickerApiLike;
  sendPushRegistration?: (consoleId: string, payload: { token: string; platform: 'harmony' }) => Promise<{
    ok: boolean;
    harmonyPushConfigured?: boolean;
    harmonySelfClassification?: 'unconfigured' | 'pending' | 'approved';
  }>;
  biometricVerify?: () => Promise<{ ok: boolean; method: 'FACE' | 'FINGERPRINT'; error?: string }>;
  scanBarcodeImpl?: () => Promise<string[]>;
  pickQrImpl?: () => Promise<string[]>;
}) {
  const resolvedUserAuth = (deps?.userAuthApi ?? (userAuth as unknown as UserAuthApiLike));
  const resolvedAsset = (deps?.assetApi ?? (asset as unknown as AssetApiLike));
  const resolvedPush = (deps?.pushApi ?? (pushService as unknown as PushApiLike));
  const resolvedScanBarcode = (deps?.scanBarcodeApi ?? (scanBarcode as unknown as ScanBarcodeApiLike));
  const resolvedDetectBarcode = (deps?.detectBarcodeApi ?? (detectBarcode as unknown as DetectBarcodeApiLike));
  const resolvedPicker = (deps?.pickerApi ?? (picker as unknown as PickerApiLike));
  const qrScanType = (scanCore as unknown as { ScanType?: { QR_CODE?: number } })?.ScanType?.QR_CODE ?? 11;

  // 仅用于已从硬件 AssetStore 读取/写入后的同步协议桥头部注入缓存；持久化权威源始终为硬件 AssetStoreKit
  const hydratedTokenCache = new Map<string, string>();
  let unlocked = false;
  let biometricEnabled = true;
  let fontScale = 1;
  let harmonySelfClassification: 'unconfigured' | 'pending' | 'approved' = 'unconfigured';

  const secretTag = resolvedAsset?.Tag?.SECRET ?? 1;
  const aliasTag = resolvedAsset?.Tag?.ALIAS ?? 2;
  const accessibilityTag = resolvedAsset?.Tag?.ACCESSIBILITY ?? 3;
  const conflictTag = resolvedAsset?.Tag?.CONFLICT_RESOLUTION ?? 4;
  const returnTypeTag = resolvedAsset?.Tag?.RETURN_TYPE ?? 5;

  async function writeHardwareCredential(consoleId: string, deviceToken: string): Promise<void> {
    const hw = assertHardwareAssetApi(resolvedAsset);
    const attr = new Map<number, unknown>();
    attr.set(aliasTag, assetAliasForConsole(consoleId));
    attr.set(secretTag, encodeUtf8(deviceToken));
    attr.set(accessibilityTag, resolvedAsset?.Accessibility?.DEVICE_FIRST_UNLOCKED ?? 1);
    attr.set(conflictTag, resolvedAsset?.ConflictResolution?.OVERWRITE ?? 1);
    try {
      await hw.add(attr);
    } catch (err) {
      if (typeof resolvedAsset?.update === 'function') {
        const query = new Map<number, unknown>();
        query.set(aliasTag, assetAliasForConsole(consoleId));
        const updateMap = new Map<number, unknown>();
        updateMap.set(secretTag, encodeUtf8(deviceToken));
        await resolvedAsset.update(query, updateMap);
      } else {
        throw err;
      }
    }
    hydratedTokenCache.set(consoleId, deviceToken);
  }

  async function readHardwareCredential(consoleId: string): Promise<string | null> {
    const hw = assertHardwareAssetApi(resolvedAsset);
    const query = new Map<number, unknown>();
    query.set(aliasTag, assetAliasForConsole(consoleId));
    query.set(returnTypeTag, resolvedAsset?.ReturnType?.ALL ?? 0);
    const rows = await hw.query(query);
    if (!Array.isArray(rows) || rows.length === 0) {
      hydratedTokenCache.delete(consoleId);
      return null;
    }
    const token = decodeUtf8(rows[0]?.get(secretTag)).trim();
    if (!token) {
      hydratedTokenCache.delete(consoleId);
      return null;
    }
    hydratedTokenCache.set(consoleId, token);
    return token;
  }

  async function removeHardwareCredential(consoleId: string): Promise<void> {
    hydratedTokenCache.delete(consoleId);
    if (resolvedAsset && typeof resolvedAsset.remove === 'function') {
      const query = new Map<number, unknown>();
      query.set(aliasTag, assetAliasForConsole(consoleId));
      try {
        await resolvedAsset.remove(query);
      } catch {
        // 条目已不存在时幂等放行
      }
    }
  }

  return {
    isTrustedMainFrame,
    assertTrustedMainFrame,
    canAccess: (): boolean => !biometricEnabled || unlocked,

    getCachedDeviceToken(consoleId: string): string | null {
      if (biometricEnabled && !unlocked) return null;
      return hydratedTokenCache.get(String(consoleId ?? '').trim()) ?? null;
    },

    async hydrateConsoleCredential(consoleId: string): Promise<string | null> {
      const cleanId = String(consoleId ?? '').trim();
      if (!cleanId) return null;
      return readHardwareCredential(cleanId);
    },

    async invoke(frame: BridgeFrameContext, method: string, params?: Record<string, unknown>): Promise<unknown> {
      assertTrustedMainFrame(frame);
      const args = params ?? {};

      switch (method) {
        case 'authenticateBiometric': {
          const verify = deps?.biometricVerify ?? (() => verifyWithUserAuthKit(resolvedUserAuth));
          const res = await verify();
          unlocked = Boolean(res?.ok);
          return {
            ok: unlocked,
            method: res?.method ?? 'FACE',
            ...(res?.error ? { error: res.error } : {}),
          };
        }

        case 'storeConsoleCredential': {
          const consoleId = String(args.consoleId ?? '').trim();
          const deviceToken = String(args.deviceToken ?? '').trim();
          if (!consoleId || !deviceToken) throw new Error('INVALID_CREDENTIAL_INPUT');
          await writeHardwareCredential(consoleId, deviceToken);
          return { ok: true };
        }

        case 'readConsoleCredential': {
          const consoleId = String(args.consoleId ?? '').trim();
          if (!consoleId) return null;
          return readHardwareCredential(consoleId);
        }

        case 'storeConsoleCatalog': {
          const entries = Array.isArray(args.consoles) ? args.consoles : [];
          await writeHardwareCredential(CATALOG_ASSET_KEY, JSON.stringify(entries));
          return { ok: true };
        }

        case 'readConsoleCatalog': {
          const raw = await readHardwareCredential(CATALOG_ASSET_KEY);
          if (!raw) return [];
          try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? parsed : [];
          } catch {
            return [];
          }
        }

        case 'revokeConsoleCredential': {
          const startedAt = Date.now();
          const consoleId = String(args.consoleId ?? '').trim();
          await removeHardwareCredential(consoleId);
          const tunnelRevoke = deps?.tunnelClient?.revokePeer(consoleId) ?? { abortedStreams: 0 };
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs >= REVOKE_DEADLINE_MS) {
            throw new Error(`REVOKE_DEADLINE_EXCEEDED: ${elapsedMs}ms`);
          }
          return { ok: true, elapsedMs, abortedStreams: tunnelRevoke.abortedStreams };
        }

        case 'registerPushToken': {
          const consoleId = String(args.consoleId ?? '').trim();
          let pushToken = String(args.pushToken ?? '').trim();
          if (!pushToken && typeof resolvedPush?.getToken === 'function') {
            pushToken = String((await resolvedPush.getToken()) ?? '').trim();
          }
          if (!consoleId || !pushToken) throw new Error('INVALID_PUSH_TOKEN');
          const payload = { token: pushToken, platform: HARMONY_PUSH_PLATFORM as 'harmony' };
          if (deps?.sendPushRegistration) {
            const report = await deps.sendPushRegistration(consoleId, payload);
            if (report?.harmonySelfClassification) {
              harmonySelfClassification = report.harmonySelfClassification;
            }
            return { ...report, platform: HARMONY_PUSH_PLATFORM };
          }
          if (deps?.tunnelClient) {
            const res = await deps.tunnelClient.fetchForConsole(consoleId, '/api/mobile/push-token', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(payload),
            });
            const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
            if (typeof body.harmonySelfClassification === 'string') {
              harmonySelfClassification = body.harmonySelfClassification as 'unconfigured' | 'pending' | 'approved';
            }
            return { ok: res.ok, platform: HARMONY_PUSH_PLATFORM, harmonySelfClassification };
          }
          throw new Error('PUSH_TRANSPORT_UNAVAILABLE: 未绑定控制台通道，无法上报 PushKit 令牌');
        }

        case 'scanQrCode': {
          if (deps?.scanBarcodeImpl) {
            return decodeHarmonyBindQr(await deps.scanBarcodeImpl());
          }
          if (typeof resolvedScanBarcode?.startScanForResult !== 'function') {
            return { ok: false, error: 'SCAN_KIT_UNAVAILABLE' };
          }
          const scanRes = await resolvedScanBarcode.startScanForResult(deps?.context, {
            scanTypes: [qrScanType],
            enableMultiMode: true,
            enableAlbum: true,
          });
          const rawValues = Array.isArray(scanRes)
            ? scanRes.map(item => String(item?.originalValue ?? ''))
            : [String(scanRes?.originalValue ?? '')];
          return decodeHarmonyBindQr(rawValues);
        }

        case 'pickQrFromGallery': {
          if (deps?.pickQrImpl) {
            return decodeHarmonyBindQr(await deps.pickQrImpl());
          }
          if (typeof resolvedPicker?.PhotoViewPicker !== 'function' || typeof resolvedDetectBarcode?.decode !== 'function') {
            return { ok: false, error: 'PHOTO_PICKER_UNAVAILABLE' };
          }
          const viewPicker = new resolvedPicker.PhotoViewPicker(deps?.context);
          const picked = await viewPicker.select({
            MIMEType: resolvedPicker.PhotoViewMIMETypes?.IMAGE_TYPE ?? 'image/*',
            maxSelectNumber: 1,
          });
          const uri = String(picked?.photoUris?.[0] ?? '').trim();
          if (!uri) return { ok: false, error: 'PICK_CANCELLED' };
          const decoded = await resolvedDetectBarcode.decode({ uri }, { scanTypes: [qrScanType] });
          const rawValues = Array.isArray(decoded) ? decoded.map(item => String(item?.originalValue ?? '')) : [];
          return decodeHarmonyBindQr(rawValues);
        }

        case 'pairWifiSixDigit': {
          if (!deps?.tunnelClient?.pairWithSixDigitCode) throw new Error('WIFI_PAIR_UNAVAILABLE');
          return deps.tunnelClient.pairWithSixDigitCode({
            host: String(args.host ?? '255.255.255.255'),
            tcpPort: Number(args.tcpPort ?? 0),
            pairCode: String(args.pairCode ?? ''),
            deviceName: String(args.deviceName ?? 'HUAWEI Pura X Max'),
          });
        }

        case 'checkHarmonyUpdate': {
          const consoleId = String(args.consoleId ?? '').trim();
          const currentVersion = encodeURIComponent(String(args.currentVersion ?? '2.3.1'));
          if (!deps?.tunnelClient || !consoleId) {
            throw new Error('TUNNEL_UNAVAILABLE: 请先绑定并连接控制台再检查更新');
          }
          const res = await deps.tunnelClient.fetchForConsole(
            consoleId,
            `/api/mobile/update-check?kind=harmony&currentVersion=${currentVersion}`,
          );
          return res.json();
        }

        case 'getDevicePreferences': {
          return {
            platform: HARMONY_PUSH_PLATFORM,
            bundleName: 'cool.autoloop.console.hm',
            biometricEnabled,
            fontScale,
            harmonySelfClassification,
          };
        }

        case 'setDevicePreferences': {
          if (typeof args.biometricEnabled === 'boolean') biometricEnabled = args.biometricEnabled;
          if (typeof args.fontScale === 'number' && args.fontScale >= 0.85 && args.fontScale <= 1.35) {
            fontScale = args.fontScale;
          }
          return { ok: true, biometricEnabled, fontScale };
        }

        default:
          throw new Error(`UNKNOWN_BRIDGE_METHOD: ${method}`);
      }
    },
  };
}
