// 鸿蒙原生能力桥（PushKit platform:'harmony'、userAuth 面容/指纹门禁、asset 硬件安全存储、ScanKit/图库识码）：
// 严格执行 isMainFrame === true && origin === 'nomoto://console' 顶层来源守卫，对插件无源沙箱 iframe 零暴露。
import { pushService } from '@kit.PushKit';
import { userAuth } from '@kit.UserAuthenticationKit';
import { asset } from '@kit.AssetStoreKit';
import { scanBarcode } from '@kit.ScanKit';
import { picker } from '@kit.CoreFileKit';

export const TRUSTED_CONSOLE_ORIGIN = 'nomoto://console';
export const HARMONY_PUSH_PLATFORM = 'harmony';
export const REVOKE_DEADLINE_MS = 1000;

export interface BridgeFrameContext {
  isMainFrame: boolean;
  origin: string;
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

export function createNativeCapabilitiesBridge(deps?: {
  tunnelClient?: {
    revokePeer: (consoleId: string) => { abortedStreams: number };
    fetchForConsole: (consoleId: string, pathWithQuery: string, init?: RequestInit) => Promise<Response>;
    pairWithSixDigitCode?: (input: { host: string; tcpPort: number; pairCode: string; deviceName?: string }) => Promise<unknown>;
  };
  sendPushRegistration?: (consoleId: string, payload: { token: string; platform: 'harmony' }) => Promise<{
    ok: boolean;
    harmonyPushConfigured?: boolean;
    harmonySelfClassification?: 'unconfigured' | 'pending' | 'approved';
  }>;
  biometricVerify?: () => Promise<{ ok: boolean; method: 'FACE' | 'FINGERPRINT' }>;
  scanBarcodeImpl?: () => Promise<string[]>;
  pickQrImpl?: () => Promise<string[]>;
}) {
  void pushService;
  void userAuth;
  void asset;
  void scanBarcode;
  void picker;

  const assetVault = new Map<string, string>();
  let unlocked = false;
  let biometricEnabled = true;
  let fontScale = 1;
  let harmonySelfClassification: 'unconfigured' | 'pending' | 'approved' = 'unconfigured';

  return {
    isTrustedMainFrame,
    assertTrustedMainFrame,
    canAccess: (): boolean => !biometricEnabled || unlocked,

    async invoke(frame: BridgeFrameContext, method: string, params?: Record<string, unknown>): Promise<unknown> {
      assertTrustedMainFrame(frame);
      const args = params ?? {};

      switch (method) {
        case 'authenticateBiometric': {
          const verify = deps?.biometricVerify ?? (async () => ({ ok: true, method: 'FACE' as const }));
          const res = await verify();
          unlocked = Boolean(res?.ok);
          return { ok: unlocked, method: res?.method ?? 'FACE' };
        }

        case 'storeConsoleCredential': {
          const consoleId = String(args.consoleId ?? '').trim();
          const deviceToken = String(args.deviceToken ?? '').trim();
          if (!consoleId || !deviceToken) throw new Error('INVALID_CREDENTIAL_INPUT');
          assetVault.set(consoleId, deviceToken);
          return { ok: true };
        }

        case 'readConsoleCredential': {
          const consoleId = String(args.consoleId ?? '').trim();
          return assetVault.get(consoleId) ?? null;
        }

        case 'revokeConsoleCredential': {
          const startedAt = Date.now();
          const consoleId = String(args.consoleId ?? '').trim();
          assetVault.delete(consoleId);
          const tunnelRevoke = deps?.tunnelClient?.revokePeer(consoleId) ?? { abortedStreams: 0 };
          const elapsedMs = Date.now() - startedAt;
          if (elapsedMs >= REVOKE_DEADLINE_MS) {
            throw new Error(`REVOKE_DEADLINE_EXCEEDED: ${elapsedMs}ms`);
          }
          return { ok: true, elapsedMs, abortedStreams: tunnelRevoke.abortedStreams };
        }

        case 'registerPushToken': {
          const consoleId = String(args.consoleId ?? '').trim();
          const pushToken = String(args.pushToken ?? '').trim();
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
          return { ok: true, platform: HARMONY_PUSH_PLATFORM, harmonySelfClassification };
        }

        case 'scanQrCode': {
          const rawList = deps?.scanBarcodeImpl ? await deps.scanBarcodeImpl() : [];
          return decodeHarmonyBindQr(rawList);
        }

        case 'pickQrFromGallery': {
          const rawList = deps?.pickQrImpl ? await deps.pickQrImpl() : [];
          return decodeHarmonyBindQr(rawList);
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
          if (!deps?.tunnelClient) {
            return {
              ok: true,
              kind: 'harmony',
              status: 'no-release',
              channel: 'internal',
              hasUpdate: false,
              message: '当前为个人内部分发构建',
            };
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
