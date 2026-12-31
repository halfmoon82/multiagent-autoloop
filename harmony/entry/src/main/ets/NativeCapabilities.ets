// 鸿蒙原生能力桥（PushKit platform:'harmony'、userAuth 面容/指纹门禁、asset 硬件安全存储、ScanKit/图库识码）：
// 严格执行 isMainFrame === true && origin === 'nomoto://console' 顶层来源守卫，对插件无源沙箱 iframe 零暴露。
import { wantConstant } from '@kit.AbilityKit';
import type { common, Want } from '@kit.AbilityKit';
import type { BusinessError } from '@kit.BasicServicesKit';
import { pushService } from '@kit.PushKit';
import { notificationManager } from '@kit.NotificationKit';
import { userAuth } from '@kit.UserAuthenticationKit';
import { asset } from '@kit.AssetStoreKit';
import { scanBarcode, scanCore, detectBarcode } from '@kit.ScanKit';
import { picker, fileIo, fileUri } from '@kit.CoreFileKit';
import { systemShare } from '@kit.ShareKit';
import { preferences, uniformTypeDescriptor } from '@kit.ArkData';
import { vibrator } from '@kit.SensorServiceKit';
import { cryptoFramework } from '@kit.CryptoArchitectureKit';
import { decodeHarmonyUtf8, encodeHarmonyUtf8 } from './HarmonyTunnelClient';
import type {
  HarmonyFetchInit,
  HarmonyHttpResponse,
  HarmonyPeerRecord,
  HarmonyTunnelClient,
  RevokePeerResult,
  WifiPairInput,
} from './HarmonyTunnelClient';

export const TRUSTED_CONSOLE_ORIGIN = 'nomoto://console';
// 客户端版本：构建时由 scripts/build-harmony.mjs 按 package.json 改写（源码里的值只是占位）
export const HARMONY_APP_VERSION = '2.3.1';
export const HARMONY_PUSH_PLATFORM = 'harmony';
export const REVOKE_DEADLINE_MS = 1000;

export type BiometricMethod = 'FACE' | 'FINGERPRINT' | 'PIN';
export type OperationAuthAction = 'approve-plan' | 'dag-cancel';
export type HapticPattern = 'success' | 'error';
export type HarmonySelfClassification = 'unconfigured' | 'pending' | 'approved';
export type AssetValue = Uint8Array | number | boolean;
export type AssetMapLike = Map<number, AssetValue>;

export interface BridgeFrameContext {
  isMainFrame: boolean;
  origin: string;
}

export interface AbilityInfoLike {
  bundleName?: string;
}

export interface AbilityContextInfoLike {
  abilityInfo?: AbilityInfoLike;
}

export interface PersistedConsoleMeta {
  consoleId: string;
  title: string;
  peerId: string;
  origin: string;
  lanOrigin: string;
  vpnRoute: string;
  hostPubKeyFp: string;
}

export interface BiometricAuthResult {
  ok: boolean;
  method: BiometricMethod;
  error?: string;
}

export interface OperationAuthRequest {
  action: OperationAuthAction;
  targetId: string;
  consoleId?: string;
  label?: string;
}

export interface HapticResult {
  ok: boolean;
  pattern: HapticPattern;
  pulses: number;
  error?: string;
}

export interface VibrateTimeEffectLike {
  type: 'time';
  duration: number;
}

export interface VibrateAttributeLike {
  id: number;
  usage: 'touch';
}

export interface VibratorApiLike {
  startVibration?: (effect: VibrateTimeEffectLike, attribute: VibrateAttributeLike) => Promise<void>;
}

export interface BridgeAckResult {
  ok: boolean;
}

export interface RevokeCredentialResult {
  ok: boolean;
  elapsedMs: number;
  abortedStreams: number;
  error?: string;
}

export interface PushRegistrationPayload {
  token: string;
  platform: 'harmony';
  consoleId: string;
}

export interface PushRegistrationReport {
  ok: boolean;
  platform?: string;
  harmonyPushConfigured?: boolean;
  harmonySelfClassification?: HarmonySelfClassification;
}

export interface NotificationPermissionState {
  ok: boolean;
  enabled: boolean;
  error?: string;
}

interface PushTokenUpstreamBody {
  ok?: boolean;
  harmonyPushConfigured?: boolean;
  harmonySelfClassification?: string;
}

export interface QrDecodeResult {
  ok: boolean;
  bindCode?: string;
  error?: string;
}

export interface HarmonyUpdateCheckResult {
  ok: boolean;
  kind?: string;
  status?: string;
  channel?: string;
  currentVersion?: string;
  latestVersion?: string;
  hasUpdate?: boolean;
  message?: string;
}

export interface DevicePreferencesState {
  platform: string;
  bundleName: string;
  startupLockEnabled: boolean;
  fontScale: number;
  harmonySelfClassification: HarmonySelfClassification;
}

export interface DevicePreferencesUpdateResult {
  ok: boolean;
  startupLockEnabled: boolean;
  fontScale: number;
  code?: string;
  error?: string;
}

export interface StartupLockSnapshot {
  ready: boolean;
  enabled: boolean;
  promptedVersion: string;
  fontScale: number;
}

export type PreferenceValue = string | number | boolean;

export interface PreferencesStoreLike {
  get: (key: string, defValue: PreferenceValue) => Promise<PreferenceValue>;
  put: (key: string, value: PreferenceValue) => Promise<void>;
  flush: () => Promise<void>;
}

export interface PreferencesApiLike {
  open: () => Promise<PreferencesStoreLike>;
}

interface PreferencesOptionsLike {
  name: string;
}

export interface NativeBridgeInvokeParams {
  consoleId?: string;
  sessionId?: string;
  path?: string;
  uri?: string;
  fileName?: string;
  mimeType?: string;
  deviceToken?: string;
  consoles?: PersistedConsoleMeta[];
  pushToken?: string;
  host?: string;
  tcpPort?: number;
  pairCode?: string;
  deviceName?: string;
  currentVersion?: string;
  biometricEnabled?: boolean;
  fontScale?: number;
  startupLockEnabled?: boolean;
  startupLockSkip?: boolean;
  action?: OperationAuthAction;
  targetId?: string;
  label?: string;
  pattern?: HapticPattern;
}

export type NativeBridgeInvokeResult =
  | BiometricAuthResult
  | BridgeAckResult
  | RevokeCredentialResult
  | PushRegistrationReport
  | NotificationPermissionState
  | QrDecodeResult
  | HarmonyPeerRecord
  | HarmonyUpdateCheckResult
  | DevicePreferencesState
  | DevicePreferencesUpdateResult
  | ArtifactPreviewResult
  | ArtifactDownloadResult
  | ArtifactOpenResult
  | ArtifactShareResult
  | HapticResult
  | PersistedConsoleMeta[]
  | string
  | null;

export interface UserAuthResultLike {
  result: number;
  authType?: number;
}

export interface UserAuthCallbackLike {
  onResult: (res: UserAuthResultLike) => void;
}

export interface UserAuthInstanceLike {
  on: (type: 'result', callback: UserAuthCallbackLike) => void;
  off?: (type: 'result') => void;
  start: () => void;
}

export interface UserAuthTypeTable {
  PIN?: number;
  FACE?: number;
  FINGERPRINT?: number;
}

export interface AuthTrustLevelTable {
  ATL3?: number;
}

export interface UserAuthResultCodeTable {
  SUCCESS?: number;
}

export interface UserAuthParamLike {
  challenge: Uint8Array;
  authType: number[];
  authTrustLevel: number;
}

export interface UserAuthWidgetParamLike {
  title: string;
}

export interface UserAuthApiLike {
  UserAuthType?: UserAuthTypeTable;
  AuthTrustLevel?: AuthTrustLevelTable;
  UserAuthResultCode?: UserAuthResultCodeTable;
  getUserAuthInstance?: (authParam: UserAuthParamLike, widgetParam: UserAuthWidgetParamLike) => UserAuthInstanceLike;
  getAvailableStatus?: (authType: number, authTrustLevel: number) => number | void | Promise<number | void>;
}

export interface AssetTagTable {
  SECRET?: number;
  ALIAS?: number;
  ACCESSIBILITY?: number;
  CONFLICT_RESOLUTION?: number;
  RETURN_TYPE?: number;
}

export interface AssetAccessibilityTable {
  DEVICE_FIRST_UNLOCKED?: number;
}

export interface AssetConflictTable {
  OVERWRITE?: number;
}

export interface AssetReturnTypeTable {
  ALL?: number;
}

export interface AssetApiLike {
  Tag?: AssetTagTable;
  Accessibility?: AssetAccessibilityTable;
  ConflictResolution?: AssetConflictTable;
  ReturnType?: AssetReturnTypeTable;
  add?: (attributes: AssetMapLike) => Promise<void>;
  update?: (query: AssetMapLike, attributesToUpdate: AssetMapLike) => Promise<void>;
  query?: (query: AssetMapLike) => Promise<AssetMapLike[]>;
  remove?: (query: AssetMapLike) => Promise<void>;
}

export interface PushApiLike {
  getToken?: () => Promise<string>;
}

export interface NotificationManagerApiLike {
  isNotificationEnabled?: () => Promise<boolean>;
  requestEnableNotification?: (context?: common.UIAbilityContext) => Promise<void>;
}

class NotificationKitAdapter implements NotificationManagerApiLike {
  async isNotificationEnabled(): Promise<boolean> {
    return notificationManager.isNotificationEnabled();
  }

  async requestEnableNotification(context?: common.UIAbilityContext): Promise<void> {
    if (context) {
      await notificationManager.requestEnableNotification(context);
    } else {
      await notificationManager.requestEnableNotification();
    }
  }
}

export interface ScanOptionsLike {
  scanTypes: number[];
  enableMultiMode?: boolean;
  enableAlbum?: boolean;
}

export interface ScanResultItemLike {
  originalValue?: string;
}

export interface ScanBarcodeApiLike {
  startScanForResult?: (
    context: AbilityContextInfoLike | common.UIAbilityContext | undefined,
    options: ScanOptionsLike,
  ) => Promise<ScanResultItemLike | ScanResultItemLike[]>;
}

export interface DetectInputImageLike {
  uri: string;
}

export interface DetectScanOptionsLike {
  scanTypes: number[];
}

export interface DetectBarcodeApiLike {
  decode?: (inputImage: DetectInputImageLike, options: DetectScanOptionsLike) => Promise<ScanResultItemLike[]>;
}


export interface ArtifactActionInput {
  sessionId: string;
  path: string;
}

export interface ValidatedArtifactInput {
  sessionId: string;
  path: string;
}

export interface ArtifactPreviewResult {
  ok: boolean;
  kind?: string;
  mimeType?: string;
  content?: string;
  name?: string;
  error?: string;
}

export interface ArtifactDownloadResult {
  ok: boolean;
  saved?: boolean;
  cancelled?: boolean;
  fileName?: string;
  downloadId?: string;
  savedPath?: string;
  bytes?: number;
  error?: string;
}

export interface ArtifactSaveResult {
  saved: boolean;
  cancelled?: boolean;
  fileName?: string;
  uri?: string;
  error?: string;
}

// 原生下载进度事件：downloadArtifact 串联下载与保存时持续回调，供壳层实时渲染。
export type ArtifactDownloadPhase = 'downloading' | 'saving' | 'done' | 'error';

export interface ArtifactDownloadProgressEvent {
  downloadId: string;
  fileName: string;
  consoleId: string;
  sessionId: string;
  path: string;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  phase: ArtifactDownloadPhase;
  savedPath?: string;
  error?: string;
}

export interface SaveArtifactOptions {
  // 复用的应用下载目录 URI（HarmonyOS NEXT 持久授权），为空时按 DOWNLOAD 模式重新拉取。
  downloadDirUri?: string;
}

// 产物保存运行时的可注入依赖：DOWNLOAD 模式目录选择器、目录 URI 持久存储与文件操作。
export interface DocumentSavePickerOptionsLike {
  newFileNames?: string[];
  pickerMode?: number;
}

export interface DocumentSavePickerLike {
  save: (options: DocumentSavePickerOptionsLike) => Promise<string[]>;
}

export interface DownloadDirStoreLike {
  read: () => Promise<string>;
  write: (uri: string) => Promise<void>;
}

export interface ArtifactFileOpsLike {
  exists: (dirUri: string, fileName: string) => boolean;
  write: (dirUri: string, fileName: string, bytes: Uint8Array) => void;
  // 分块写盘用：在已由 write 创建的文件末尾追加；失败清理半成品用 remove。未提供时只能走整包保存。
  append?: (dirUri: string, fileName: string, bytes: Uint8Array) => void;
  remove?: (dirUri: string, fileName: string) => void;
}

export interface ArtifactSaveRuntimeLike {
  abilityContext?: common.UIAbilityContext;
  documentPicker?: DocumentSavePickerLike;
  downloadDirStore?: DownloadDirStoreLike;
  fileOps?: ArtifactFileOpsLike;
}

export type ArtifactNameExistsFn = (fileName: string) => boolean;
export type ArtifactFetchProgressFn = (loadedBytes: number, totalBytes: number) => void;

export interface ArtifactOpenResult {
  ok: boolean;
  opened: boolean;
  fileName?: string;
  uri?: string;
  mimeType?: string;
  error?: string;
}

export interface OpenArtifactInput {
  uri?: string;
  fileName?: string;
  mimeType?: string;
}

export type OpenArtifactFn = (uri: string, fileName: string, mimeType: string) => Promise<ArtifactOpenResult>;

export interface OpenArtifactOptions {
  abilityContext?: common.UIAbilityContext;
  openImpl?: OpenArtifactFn;
}

export interface ArtifactShareResult {
  ok: boolean;
  shared: boolean;
  cancelled?: boolean;
  fileName?: string;
  uri?: string;
  utd?: string;
  error?: string;
}

export type SaveArtifactFn = (
  fileName: string,
  bytes: Uint8Array,
  options?: SaveArtifactOptions,
) => Promise<ArtifactSaveResult>;
// 分块保存：首块已在手，其余按偏移向对端取；每块取回即追加落盘，内存里始终只有一块，因此不受文件大小限制。
export type ArtifactChunkReaderFn = (offset: number, length: number) => Promise<Uint8Array>;
export type SaveArtifactStreamFn = (
  fileName: string,
  firstChunk: Uint8Array,
  totalBytes: number,
  readChunk: ArtifactChunkReaderFn,
  onProgress: (loadedBytes: number) => void,
  options?: SaveArtifactOptions,
) => Promise<ArtifactSaveResult>;
export type ShareArtifactFn = (fileName: string, bytes: Uint8Array, mimeType: string) => Promise<ArtifactShareResult>;

export interface ShareArtifactOptions {
  abilityContext?: common.UIAbilityContext;
  shareImpl?: ShareArtifactFn;
}

interface ArtifactBytesFetchOutcome {
  ok: boolean;
  bytes?: Uint8Array;
  totalBytes?: number;
  error?: string;
}

// 首次探测结果：partial=true 表示对端按 Range 返回 206，bytes 只是首块，totalBytes 为整文件大小。
interface ArtifactDownloadProbe {
  ok: boolean;
  bytes?: Uint8Array;
  partial: boolean;
  totalBytes: number;
  error?: string;
}

export interface PhotoSelectOptionsLike {
  MIMEType?: string;
  maxSelectNumber?: number;
}

export interface PhotoSelectResultLike {
  photoUris?: string[];
}

export interface PhotoViewPickerInstanceLike {
  select: (options: PhotoSelectOptionsLike) => Promise<PhotoSelectResultLike>;
}

export interface PhotoViewMimeTypesTable {
  IMAGE_TYPE?: string;
}

export interface PickerApiLike {
  PhotoViewMIMETypes?: PhotoViewMimeTypesTable;
  createPhotoViewPicker?: () => PhotoViewPickerInstanceLike;
}

export interface TunnelClientForNativeLike {
  revokePeer: (consoleId: string) => RevokePeerResult;
  fetchForConsole: (consoleId: string, pathWithQuery: string, init?: HarmonyFetchInit) => Promise<HarmonyHttpResponse>;
  pairWithSixDigitCode?: (input: WifiPairInput) => Promise<HarmonyPeerRecord>;
}

export interface NativeCapabilitiesDeps {
  context?: AbilityContextInfoLike;
  abilityContext?: common.UIAbilityContext;
  tunnelClient?: HarmonyTunnelClient;
  userAuthApi?: UserAuthApiLike;
  preferencesApi?: PreferencesApiLike;
  hasSystemCredential?: () => boolean | Promise<boolean>;
  assetApi?: AssetApiLike;
  pushApi?: PushApiLike;
  notificationApi?: NotificationManagerApiLike;
  scanBarcodeApi?: ScanBarcodeApiLike;
  detectBarcodeApi?: DetectBarcodeApiLike;
  pickerApi?: PickerApiLike;
  sendPushRegistration?: (consoleId: string, payload: PushRegistrationPayload) => Promise<PushRegistrationReport>;
  biometricVerify?: () => Promise<BiometricAuthResult>;
  scanBarcodeImpl?: () => Promise<string[]>;
  pickQrImpl?: () => Promise<string[]>;
  saveArtifactImpl?: SaveArtifactFn;
  saveArtifactStreamImpl?: SaveArtifactStreamFn;
  openArtifactImpl?: OpenArtifactFn;
  // 下载进度实时上报：downloading 分块 -> saving 写盘 -> done/error 终态。
  onDownloadProgress?: (event: ArtifactDownloadProgressEvent) => void;
  // DOWNLOAD 模式目录选择器与应用下载目录 URI 持久存储的注入点（缺省走系统 picker + 模块缓存）。
  documentPicker?: DocumentSavePickerLike;
  downloadDirStore?: DownloadDirStoreLike;
  artifactFileOps?: ArtifactFileOpsLike;
}

export interface NativeCapabilitiesBridge {
  getDeviceInstallId: () => Promise<string>;
  isTrustedMainFrame: (frame: BridgeFrameContext | null | undefined) => boolean;
  assertTrustedMainFrame: (frame: BridgeFrameContext | null | undefined) => void;
  canAccess: () => boolean;
  ready: Promise<void>;
  getStartupLockState: () => StartupLockSnapshot;
  getFontScale: () => number;
  getCachedDeviceToken: (consoleId: string) => string | null;
  hydrateConsoleCredential: (consoleId: string) => Promise<string | null>;
  authenticateBiometric: (frame: BridgeFrameContext) => Promise<BiometricAuthResult>;
  verifySystemAuth: (frame: BridgeFrameContext, title?: string) => Promise<BiometricAuthResult>;
  authenticateOperationBiometric: (frame: BridgeFrameContext, req: OperationAuthRequest) => Promise<BiometricAuthResult>;
  storeConsoleCredential: (frame: BridgeFrameContext, consoleId: string, deviceToken: string) => Promise<BridgeAckResult>;
  readConsoleCredential: (frame: BridgeFrameContext, consoleId: string) => Promise<string | null>;
  storeConsoleCatalog: (frame: BridgeFrameContext, consoles: PersistedConsoleMeta[]) => Promise<BridgeAckResult>;
  readConsoleCatalog: (frame: BridgeFrameContext) => Promise<PersistedConsoleMeta[]>;
  revokeConsoleCredential: (frame: BridgeFrameContext, consoleId: string) => Promise<RevokeCredentialResult>;
  registerPushToken: (frame: BridgeFrameContext, consoleId: string, pushToken?: string) => Promise<PushRegistrationReport>;
  getNotificationPermission: (frame: BridgeFrameContext) => Promise<NotificationPermissionState>;
  requestNotificationPermission: (frame: BridgeFrameContext) => Promise<NotificationPermissionState>;
  scanQrCode: (frame: BridgeFrameContext) => Promise<QrDecodeResult>;
  pickQrFromGallery: (frame: BridgeFrameContext) => Promise<QrDecodeResult>;
  pairWifiSixDigit: (frame: BridgeFrameContext, input: WifiPairInput) => Promise<HarmonyPeerRecord>;
  checkHarmonyUpdate: (frame: BridgeFrameContext, consoleId: string, currentVersion?: string) => Promise<HarmonyUpdateCheckResult>;
  readArtifactPreview: (frame: BridgeFrameContext, consoleId: string, input: ArtifactActionInput) => Promise<ArtifactPreviewResult>;
  downloadArtifact: (frame: BridgeFrameContext, consoleId: string, input: ArtifactActionInput) => Promise<ArtifactDownloadResult>;
  openArtifact: (frame: BridgeFrameContext, input: OpenArtifactInput, options?: OpenArtifactOptions) => Promise<ArtifactOpenResult>;
  shareArtifact: (
    frame: BridgeFrameContext,
    consoleId: string,
    input: ArtifactActionInput,
    options?: ShareArtifactOptions,
  ) => Promise<ArtifactShareResult>;
  triggerHaptic: (frame: BridgeFrameContext, pattern: HapticPattern, api?: VibratorApiLike) => Promise<HapticResult>;
  getDevicePreferences: (frame: BridgeFrameContext) => Promise<DevicePreferencesState>;
  setDevicePreferences: (frame: BridgeFrameContext, prefs: NativeBridgeInvokeParams) => Promise<DevicePreferencesUpdateResult>;
  invoke: (frame: BridgeFrameContext, method: string, params?: NativeBridgeInvokeParams) => Promise<NativeBridgeInvokeResult>;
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

export function decodeHarmonyBindQr(candidates: string[]): QrDecodeResult {
  const valid = new Set<string>();
  for (let i = 0; i < candidates.length; i += 1) {
    const text = String(candidates[i] ?? '').trim();
    if (!text) continue;
    if (text.startsWith('autoloop://bind?') || /^[0-9a-f]{64}$/i.test(text) || /\/mobile\/#bind=[0-9a-f]{64}$/i.test(text)) {
      valid.add(text);
    }
  }
  if (valid.size === 0) {
    const invalidRes: QrDecodeResult = { ok: false, error: 'INVALID_BIND' };
    return invalidRes;
  }
  if (valid.size > 1) {
    const multiRes: QrDecodeResult = { ok: false, error: 'AMBIGUOUS_MULTI_QR' };
    return multiRes;
  }
  let matchedCode = '';
  valid.forEach((entry: string) => {
    matchedCode = entry;
  });
  const okRes: QrDecodeResult = { ok: true, bindCode: matchedCode };
  return okRes;
}


const ARTIFACT_SESSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ARTIFACT_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
};
const ARTIFACT_MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
// 仅约束「必须整包读进内存」的操作（分享、预览、注入的整包保存器）；下载保存走分块写盘，不设上限。
const ARTIFACT_MAX_IN_MEMORY_BYTES = 300 * 1024 * 1024;
const ARTIFACT_DOWNLOAD_CHUNK_BYTES = 1024 * 1024;
const ARTIFACT_IN_MEMORY_LIMIT_ERROR = '文件过大，无法在应用内直接分享或预览，请改用下载保存';

function readResponseHeader(res: HarmonyHttpResponse, name: string): string {
  let found = '';
  const headers = res.headers;
  if (headers && headers.forEach) {
    headers.forEach((value: string, key: string) => {
      if (key.toLowerCase() === name) found = value;
    });
  }
  return found;
}

// "bytes 0-8388607/134217728" → 134217728；解析不出返回 0。
function parseContentRangeTotal(value: string): number {
  const slash = value.lastIndexOf('/');
  if (slash < 0) return 0;
  const total = Number(value.slice(slash + 1).trim());
  return Number.isSafeInteger(total) && total > 0 ? total : 0;
}

// 解析 content-range 起始偏移（bytes 100-199/500 → 100）；格式不符返回 -1 表示无法校验。
function parseContentRangeStart(value: string): number {
  const m = /^bytes\s+(\d+)-\d+\/\d+$/.exec(String(value || '').trim());
  return m ? Number(m[1]) : -1;
}

function parsePositiveContentLength(res: HarmonyHttpResponse): number {
  const raw = readResponseHeader(res, 'content-length').trim();
  if (!raw) return 0;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

let harmonyShareContextProvider: (() => common.UIAbilityContext | undefined) | null = null;

export function setHarmonyShareContextProvider(provider: (() => common.UIAbilityContext | undefined) | null): void {
  harmonyShareContextProvider = provider;
}

export function sanitizeShareFileName(rawName: string): string {
  const base = String(rawName ?? '').split('/').pop()?.split('\\').pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f\x7f<>:"|?*]/g, '_').trim();
  if (!cleaned || cleaned === '.' || cleaned === '..') return 'artifact.bin';
  return cleaned.length > 180 ? cleaned.slice(0, 180) : cleaned;
}

function resolveUniformDataType(fileName: string): string {
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  if (ext && typeof uniformTypeDescriptor.getUniformDataTypeByFilenameExtension === 'function') {
    try {
      const detected = String(uniformTypeDescriptor.getUniformDataTypeByFilenameExtension(ext) ?? '').trim();
      if (detected) return detected;
    } catch {
      // 回落通用文件类型
    }
  }
  return uniformTypeDescriptor.UniformDataType?.FILE ?? 'general.file';
}

export async function shareArtifactBytes(
  fileName: string,
  bytes: Uint8Array,
  mimeType: string,
  options?: ShareArtifactOptions,
): Promise<ArtifactShareResult> {
  const safeName = sanitizeShareFileName(fileName);
  if (options?.shareImpl) {
    return options.shareImpl(safeName, bytes, mimeType);
  }
  const abilityContext = options?.abilityContext ?? (harmonyShareContextProvider ? harmonyShareContextProvider() : undefined);
  if (!abilityContext || typeof systemShare.ShareController !== 'function' || typeof systemShare.SharedData !== 'function') {
    const unavailable: ArtifactShareResult = { ok: false, shared: false, fileName: safeName, error: 'SHARE_KIT_UNAVAILABLE' };
    return unavailable;
  }
  const baseDir = String(abilityContext.tempDir || abilityContext.cacheDir || '').replace(/\/+$/, '');
  if (!baseDir) {
    const noDir: ArtifactShareResult = { ok: false, shared: false, fileName: safeName, error: 'SHARE_TEMP_DIR_UNAVAILABLE' };
    return noDir;
  }
  const tempPath = `${baseDir}/nomoto-share-${Date.now()}-${safeName}`;
  try {
    const opened = fileIo.openSync(tempPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(opened.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    } finally {
      fileIo.closeSync(opened);
    }
    const utd = resolveUniformDataType(safeName);
    const uri = fileUri.getUriFromPath(tempPath);
    const record: systemShare.SharedRecord = {
      utd: utd,
      uri: uri,
      title: safeName,
      label: safeName,
    };
    const sharedData = new systemShare.SharedData(record);
    const controller = new systemShare.ShareController(sharedData);
    const showOpts: systemShare.ShareControllerOptions = {
      previewMode: systemShare.SharePreviewMode.DEFAULT,
      selectionMode: systemShare.SelectionMode.SINGLE,
    };
    await controller.show(abilityContext, showOpts);
    const okRes: ArtifactShareResult = { ok: true, shared: true, fileName: safeName, uri: uri, utd: utd };
    return okRes;
  } catch (err) {
    const code = Number((err as BusinessError)?.code ?? 0);
    if (code === 13900042 || code === 201) {
      const cancelledRes: ArtifactShareResult = { ok: true, shared: false, cancelled: true, fileName: safeName };
      return cancelledRes;
    }
    const failedRes: ArtifactShareResult = {
      ok: false,
      shared: false,
      fileName: safeName,
      error: String((err as Error)?.message ?? 'SHARE_ARTIFACT_FAILED'),
    };
    return failedRes;
  }
}

const OPEN_ARTIFACT_EXTRA_MIME: Record<string, string> = {
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/plain',
  '.markdown': 'text/plain',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.csv': 'text/plain',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.zip': 'application/zip',
};

function resolveOpenArtifactMime(fileName: string, explicitMime?: string): string {
  const given = String(explicitMime ?? '').trim();
  if (given) return given;
  const base = artifactMimeForPath(fileName);
  if (base) return base;
  const lower = fileName.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  return OPEN_ARTIFACT_EXTRA_MIME[ext] ?? 'application/octet-stream';
}

export async function openArtifactUri(
  uri: string,
  fileName: string,
  mimeType: string,
  options?: OpenArtifactOptions,
): Promise<ArtifactOpenResult> {
  const cleanUri = String(uri ?? '').trim();
  const safeName = sanitizeShareFileName(fileName || cleanUri.split('/').pop() || 'artifact.bin');
  if (!cleanUri || !cleanUri.startsWith('file://')) {
    const invalid: ArtifactOpenResult = {
      ok: false,
      opened: false,
      fileName: safeName,
      error: 'INVALID_OPEN_URI',
    };
    return invalid;
  }
  const resolvedMime = resolveOpenArtifactMime(safeName, mimeType);
  if (options?.openImpl) {
    return options.openImpl(cleanUri, safeName, resolvedMime);
  }
  const abilityContext = options?.abilityContext ?? (harmonyShareContextProvider ? harmonyShareContextProvider() : undefined);
  if (!abilityContext || typeof abilityContext.startAbility !== 'function') {
    const unavailable: ArtifactOpenResult = {
      ok: false,
      opened: false,
      fileName: safeName,
      uri: cleanUri,
      mimeType: resolvedMime,
      error: 'OPEN_ARTIFACT_UNAVAILABLE',
    };
    return unavailable;
  }
  try {
    // 只授只读 URI 权限，不限制 entities 以便浏览器与本地文档/PDF/图片查看器都能响应 viewData。
    const readFlag = (wantConstant.Flags?.FLAG_AUTH_READ_URI_PERMISSION ?? 0x00000001) as number;
    const want: Want = {
      action: 'ohos.want.action.viewData',
      uri: cleanUri,
      type: resolvedMime,
      flags: readFlag,
    };
    await abilityContext.startAbility(want);
    const okRes: ArtifactOpenResult = {
      ok: true,
      opened: true,
      fileName: safeName,
      uri: cleanUri,
      mimeType: resolvedMime,
    };
    return okRes;
  } catch (err) {
    const code = Number((err as BusinessError)?.code ?? 0);
    const errorCode = (code === 16000001 || code === 16000004 || code === 16000019)
      ? 'OPEN_ARTIFACT_NO_APP'
      : 'OPEN_ARTIFACT_FAILED';
    const failRes: ArtifactOpenResult = {
      ok: false,
      opened: false,
      fileName: safeName,
      uri: cleanUri,
      mimeType: resolvedMime,
      error: errorCode,
    };
    return failRes;
  }
}

async function waitHapticGapMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => { resolve(); }, ms);
  });
}

async function triggerSingleVibration(duration: number, api?: VibratorApiLike): Promise<boolean> {
  if (api && typeof api.startVibration === 'function') {
    const effect: VibrateTimeEffectLike = { type: 'time', duration: duration };
    const attr: VibrateAttributeLike = { id: 0, usage: 'touch' };
    await api.startVibration(effect, attr);
    return true;
  }
  if (typeof vibrator.startVibration !== 'function') return false;
  const nativeEffect: vibrator.VibrateTime = { type: 'time', duration: duration };
  const nativeAttr: vibrator.VibrateAttribute = { id: 0, usage: 'touch' };
  await vibrator.startVibration(nativeEffect, nativeAttr);
  return true;
}

export async function triggerHapticFeedback(pattern: HapticPattern, api?: VibratorApiLike): Promise<HapticResult> {
  const normalized: HapticPattern = pattern === 'error' ? 'error' : 'success';
  try {
    if (normalized === 'success') {
      const ran = await triggerSingleVibration(25, api);
      const okOne: HapticResult = {
        ok: ran,
        pattern: 'success',
        pulses: ran ? 1 : 0,
        error: ran ? undefined : 'VIBRATOR_UNAVAILABLE',
      };
      return okOne;
    }
    const first = await triggerSingleVibration(35, api);
    if (!first) {
      const noVib: HapticResult = { ok: false, pattern: 'error', pulses: 0, error: 'VIBRATOR_UNAVAILABLE' };
      return noVib;
    }
    await waitHapticGapMs(65);
    await triggerSingleVibration(35, api);
    const okTwo: HapticResult = { ok: true, pattern: 'error', pulses: 2 };
    return okTwo;
  } catch (err) {
    const failed: HapticResult = {
      ok: false,
      pattern: normalized,
      pulses: 0,
      error: String((err as Error)?.message ?? 'VIBRATOR_FAILED'),
    };
    return failed;
  }
}

export function formatOperationAuthTitle(req: OperationAuthRequest): string {
  if (req.label && req.label.trim()) {
    return `验证面容、指纹或锁屏密码以${req.label.trim()}`;
  }
  return req.action === 'dag-cancel'
    ? '验证面容、指纹或锁屏密码以取消运行'
    : '验证面容、指纹或锁屏密码以放行计划';
}

export function validateArtifactActionInput(input: ArtifactActionInput): ValidatedArtifactInput {
  const sessionId = String(input?.sessionId ?? '').trim();
  if (!ARTIFACT_SESSION_RE.test(sessionId)) {
    throw new Error('INVALID_ARTIFACT_SESSION');
  }
  const relPath = String(input?.path ?? '').trim();
  if (
    !relPath || relPath.length > 512 || relPath.startsWith('/') || relPath.startsWith('\\')
    || relPath.includes('\\') || /%2e|%2f|%5c|%25/i.test(relPath) || /[\x00-\x1f\x7f]/.test(relPath)
  ) {
    throw new Error('INVALID_ARTIFACT_PATH');
  }
  const segments = relPath.split('/');
  for (let i = 0; i < segments.length; i += 1) {
    if (!segments[i] || segments[i] === '.' || segments[i] === '..') {
      throw new Error('INVALID_ARTIFACT_PATH');
    }
  }
  const out: ValidatedArtifactInput = { sessionId: sessionId, path: relPath };
  return out;
}

export function artifactMimeForPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  const dot = lower.lastIndexOf('.');
  const ext = dot >= 0 ? lower.slice(dot) : '';
  return ARTIFACT_MIME_BY_EXT[ext] ?? '';
}

export function encodeHarmonyBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += alphabet.charAt(b0 >> 2);
    out += alphabet.charAt((b0 & 3) << 4 | (b1 >> 4));
    out += i + 1 < bytes.length ? alphabet.charAt((b1 & 15) << 2 | (b2 >> 6)) : '=';
    out += i + 2 < bytes.length ? alphabet.charAt(b2 & 63) : '=';
  }
  return out;
}

// DOWNLOAD 模式直接给出应用专属下载目录，不弹文件夹选择器；目录 URI 持久化复用。
const EMPTY_ARTIFACT_SAVE_RUNTIME: ArtifactSaveRuntimeLike = {};

function artifactDownloadPickerMode(): picker.DocumentPickerMode {
  // ?? 只为单测：系统模块在测试里是空对象
  return (picker.DocumentPickerMode?.DOWNLOAD ?? 1) as picker.DocumentPickerMode;
}

export function joinArtifactFileUri(dirUri: string, fileName: string): string {
  const base = String(dirUri ?? '').endsWith('/') ? String(dirUri ?? '') : `${String(dirUri ?? '')}/`;
  return `${base}${fileName}`;
}

// HarmonyOS NEXT DOWNLOAD 模式返回 file://docs/... 目录 URI；fileIo.accessSync / openSync(CREATE)
// 在真机需要本地沙箱/挂载路径，经 fileUri.FileUri 转换后再传给 fileIo。
export function resolveArtifactFsPath(dirUri: string, fileName: string): string {
  const joined = joinArtifactFileUri(dirUri, fileName);
  if (joined.startsWith('file://')) {
    try {
      const parsed = new fileUri.FileUri(joined);
      if (parsed && parsed.path) return parsed.path;
    } catch {
      // 测试桩或非标准 URI 退回原始字符串
    }
  }
  return joined;
}

// 同名自动编号防覆盖：foo.html -> foo (1).html -> foo (2).html；无扩展名 -> foo (1)。
export function resolveUniqueFileName(fileName: string, exists: ArtifactNameExistsFn): string {
  const raw = String(fileName ?? '').trim() || 'download';
  if (!exists(raw)) return raw;
  const dot = raw.lastIndexOf('.');
  const hasExt = dot > 0;
  const base = hasExt ? raw.slice(0, dot) : raw;
  const ext = hasExt ? raw.slice(dot) : '';
  for (let n = 1; n <= 999; n += 1) {
    const candidate = `${base} (${n})${ext}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base} (${Date.now()})${ext}`;
}

const defaultArtifactFileOps: ArtifactFileOpsLike = {
  exists: (dirUri: string, fileName: string): boolean => {
    try {
      return fileIo.accessSync(resolveArtifactFsPath(dirUri, fileName));
    } catch {
      return false;
    }
  },
  write: (dirUri: string, fileName: string, bytes: Uint8Array): void => {
    const target = resolveArtifactFsPath(dirUri, fileName);
    const file = fileIo.openSync(target, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    try {
      fileIo.writeSync(file.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    } finally {
      fileIo.closeSync(file);
    }
  },
  append: (dirUri: string, fileName: string, bytes: Uint8Array): void => {
    const target = resolveArtifactFsPath(dirUri, fileName);
    const file = fileIo.openSync(target, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.APPEND);
    try {
      fileIo.writeSync(file.fd, bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    } finally {
      fileIo.closeSync(file);
    }
  },
  remove: (dirUri: string, fileName: string): void => {
    fileIo.unlinkSync(resolveArtifactFsPath(dirUri, fileName));
  },
};

// 把字节写进指定下载目录：先做同名自动编号，再落盘；返回 savedPath（目录 URI + 文件名）。
export async function saveBytesToDownloadDir(
  fileName: string,
  bytes: Uint8Array,
  dirUri: string,
  runtime: ArtifactSaveRuntimeLike,
): Promise<ArtifactSaveResult> {
  const fileOps = runtime.fileOps ?? defaultArtifactFileOps;
  const uniqueName = resolveUniqueFileName(fileName, (name: string): boolean => fileOps.exists(dirUri, name));
  fileOps.write(dirUri, uniqueName, bytes);
  const okRes: ArtifactSaveResult = { saved: true, fileName: uniqueName, uri: joinArtifactFileUri(dirUri, uniqueName) };
  return okRes;
}

// 分块落盘：首块 write 创建文件，其余块 append；任何一步失败都删除半成品，避免留下残缺文件。
export async function saveStreamToDownloadDir(
  fileName: string,
  firstChunk: Uint8Array,
  totalBytes: number,
  readChunk: ArtifactChunkReaderFn,
  onProgress: (loadedBytes: number) => void,
  dirUri: string,
  runtime: ArtifactSaveRuntimeLike,
): Promise<ArtifactSaveResult> {
  const fileOps = runtime.fileOps ?? defaultArtifactFileOps;
  const appendChunk = fileOps.append;
  if (!appendChunk) {
    throw new Error('SAVE_ARTIFACT_APPEND_UNSUPPORTED');
  }
  const uniqueName = resolveUniqueFileName(fileName, (name: string): boolean => fileOps.exists(dirUri, name));
  try {
    fileOps.write(dirUri, uniqueName, firstChunk);
    let written = firstChunk.byteLength;
    onProgress(written);
    while (written < totalBytes) {
      const want = Math.min(ARTIFACT_DOWNLOAD_CHUNK_BYTES, totalBytes - written);
      const chunk = await readChunk(written, want);
      if (chunk.byteLength === 0 || written + chunk.byteLength > totalBytes) {
        throw new Error('下载失败（分块大小异常）');
      }
      appendChunk(dirUri, uniqueName, chunk);
      written += chunk.byteLength;
      onProgress(written);
    }
  } catch (err) {
    const removeFile = fileOps.remove;
    if (removeFile) {
      try {
        removeFile(dirUri, uniqueName);
      } catch {
        // 清理失败不覆盖原始错误
      }
    }
    throw err as Error;
  }
  const okRes: ArtifactSaveResult = { saved: true, fileName: uniqueName, uri: joinArtifactFileUri(dirUri, uniqueName) };
  return okRes;
}

async function requestArtifactDownloadDirUri(runtime: ArtifactSaveRuntimeLike): Promise<string> {
  let firstUri = '';
  if (runtime.documentPicker) {
    const probeOptions: DocumentSavePickerOptionsLike = {
      pickerMode: artifactDownloadPickerMode(),
    };
    const injectedUris = await runtime.documentPicker.save(probeOptions);
    firstUri = String(injectedUris?.[0] ?? '').trim();
  } else {
    // 真机路径：HarmonyOS NEXT API 12+ DOWNLOAD 模式仅设 pickerMode 直接授权并获取应用下载目录，不弹文件夹选择器。
    const docPicker = runtime.abilityContext
      ? new picker.DocumentViewPicker(runtime.abilityContext)
      : new picker.DocumentViewPicker();
    const saveOpts = new picker.DocumentSaveOptions();
    saveOpts.pickerMode = artifactDownloadPickerMode();
    const uris = await docPicker.save(saveOpts);
    firstUri = String(uris?.[0] ?? '').trim();
  }
  if (!firstUri) {
    throw new Error('SAVE_ARTIFACT_DIR_UNAVAILABLE');
  }
  return firstUri.endsWith('/') ? firstUri : `${firstUri}/`;
}

// 下载目录解析 + 失败重试的共用骨架：整包保存器与分块保存器都经它落盘，行为一致。
// 目录失效（写盘抛错）时丢弃缓存重新拉取一次；「下载失败」类网络错误不是目录问题，直接上抛不重试。
class ArtifactDirCache {
  dirUri: string = '';
}

async function saveViaDownloadDir(
  runtime: ArtifactSaveRuntimeLike,
  cache: ArtifactDirCache,
  fileName: string,
  options: SaveArtifactOptions | undefined,
  perform: (dirUri: string) => Promise<ArtifactSaveResult>,
): Promise<ArtifactSaveResult> {
  try {
    let dirUri = String(options?.downloadDirUri ?? '').trim();
    if (!dirUri && runtime.downloadDirStore) {
      dirUri = String(await runtime.downloadDirStore.read() ?? '').trim();
    }
    if (!dirUri) {
      dirUri = cache.dirUri;
    }
    if (dirUri) {
      let writeFailed = false;
      try {
        const directRes = await perform(dirUri);
        cache.dirUri = dirUri.endsWith('/') ? dirUri : `${dirUri}/`;
        return directRes;
      } catch (err) {
        if (String((err as Error)?.message ?? '').startsWith('下载失败')) {
          throw err as Error;
        }
        writeFailed = true;
      }
      if (writeFailed && dirUri === cache.dirUri) {
        cache.dirUri = '';
      }
    }
    const freshDir = await requestArtifactDownloadDirUri(runtime);
    cache.dirUri = freshDir;
    if (runtime.downloadDirStore) {
      await runtime.downloadDirStore.write(freshDir);
    }
    const savedRes = await perform(freshDir);
    return savedRes;
  } catch (err) {
    const code = Number((err as BusinessError)?.code ?? 0);
    if (code === 13900042 || code === 201) {
      const cancelledRes: ArtifactSaveResult = { saved: false, cancelled: true, fileName: fileName, error: 'SAVE_ARTIFACT_CANCELLED' };
      return cancelledRes;
    }
    const message = String((err as Error)?.message ?? '');
    if (message === 'SAVE_ARTIFACT_DIR_UNAVAILABLE') {
      const cancelledRes: ArtifactSaveResult = { saved: false, cancelled: true, fileName: fileName, error: 'SAVE_ARTIFACT_CANCELLED' };
      return cancelledRes;
    }
    if (message.startsWith('下载失败')) {
      const netFailed: ArtifactSaveResult = { saved: false, fileName: fileName, error: message };
      return netFailed;
    }
    const failedRes: ArtifactSaveResult = { saved: false, fileName: fileName, error: 'SAVE_ARTIFACT_FAILED' };
    return failedRes;
  }
}

// 生成产物保存器：DOWNLOAD 模式目录优先复用（options > 注入存储 > 实例内缓存），
// 权限取消/目录不可得返回 cancelled。
export function createArtifactSaveFn(runtime: ArtifactSaveRuntimeLike): SaveArtifactFn {
  const cache = new ArtifactDirCache();
  const saver: SaveArtifactFn = async (fileName: string, bytes: Uint8Array, options?: SaveArtifactOptions): Promise<ArtifactSaveResult> => {
    return await saveViaDownloadDir(runtime, cache, fileName, options,
      (dirUri: string): Promise<ArtifactSaveResult> => saveBytesToDownloadDir(fileName, bytes, dirUri, runtime));
  };
  return saver;
}

// 分块保存器：与整包保存器共用目录解析/重试逻辑，区别只在落盘方式（逐块追加，内存只占一块）。
export function createArtifactStreamSaveFn(runtime: ArtifactSaveRuntimeLike): SaveArtifactStreamFn {
  const cache = new ArtifactDirCache();
  const saver: SaveArtifactStreamFn = async (
    fileName: string,
    firstChunk: Uint8Array,
    totalBytes: number,
    readChunk: ArtifactChunkReaderFn,
    onProgress: (loadedBytes: number) => void,
    options?: SaveArtifactOptions,
  ): Promise<ArtifactSaveResult> => {
    return await saveViaDownloadDir(runtime, cache, fileName, options,
      (dirUri: string): Promise<ArtifactSaveResult> =>
        saveStreamToDownloadDir(fileName, firstChunk, totalBytes, readChunk, onProgress, dirUri, runtime));
  };
  return saver;
}

const defaultArtifactSaverInstance: SaveArtifactFn = createArtifactSaveFn(EMPTY_ARTIFACT_SAVE_RUNTIME);

export async function defaultSaveArtifact(
  fileName: string,
  bytes: Uint8Array,
  options?: SaveArtifactOptions,
): Promise<ArtifactSaveResult> {
  return defaultArtifactSaverInstance(fileName, bytes, options);
}

// 稳定下载标识：同一控制台 + 会话 + 产物路径多次下载得到同一 downloadId，供壳层进度通道对账。
export function buildArtifactDownloadId(consoleId: string, sessionId: string, relPath: string): string {
  const text = `${String(consoleId ?? '')}|${String(sessionId ?? '')}|${String(relPath ?? '')}`;
  let hash = 5381;
  for (let i = 0; i < text.length; i += 1) {
    hash = (((hash << 5) + hash) ^ text.charCodeAt(i)) >>> 0;
  }
  return `dl-${hash.toString(16)}`;
}

function assetAliasForConsole(consoleId: string): Uint8Array {
  return encodeHarmonyUtf8(`nomoto.console.${consoleId}`);
}

const CATALOG_ASSET_KEY = '__catalog_v1__';
const INSTALL_ID_ASSET_KEY = '__install_id_v1__';

function buildAuthChallengeBytes(): Uint8Array {
  try {
    return cryptoFramework.createRandom().generateRandomSync(16).data;
  } catch {
    return new Uint8Array(16);
  }
}

function normalizeClassification(raw: string | undefined): HarmonySelfClassification | null {
  if (raw === 'approved') return 'approved';
  if (raw === 'pending') return 'pending';
  if (raw === 'unconfigured') return 'unconfigured';
  return null;
}

async function verifyWithInjectedUserAuth(api: UserAuthApiLike, title?: string): Promise<BiometricAuthResult> {
  if (typeof api.getUserAuthInstance !== 'function') {
    const unavailable: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_UNAVAILABLE' };
    return unavailable;
  }
  const faceType = api.UserAuthType?.FACE ?? 2;
  const fingerType = api.UserAuthType?.FINGERPRINT ?? 4;
  // 真机实测：系统认证弹窗拒绝「仅面容+指纹」组合（CheckAuthWidgetParam: only face+finger not support），必须带锁屏密码兜底
  const pinType = api.UserAuthType?.PIN ?? 1;
  const trustLevel = api.AuthTrustLevel?.ATL3 ?? 30000;
  const successCode = api.UserAuthResultCode?.SUCCESS ?? 12500000;
  const challenge = buildAuthChallengeBytes();
  const getAuth = api.getUserAuthInstance;
  const widgetTitle = title && title.trim() ? title.trim() : '验证面容、指纹或锁屏密码以解锁 NoMoTo';

  return new Promise<BiometricAuthResult>((resolve) => {
    let settled = false;
    const finish = (outcome: BiometricAuthResult): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      const timeoutOutcome: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_TIMEOUT' };
      finish(timeoutOutcome);
    }, 60000);

    try {
      const authParam: UserAuthParamLike = {
        challenge: challenge,
        authType: [faceType, fingerType, pinType],
        authTrustLevel: trustLevel,
      };
      const widgetParam: UserAuthWidgetParamLike = { title: widgetTitle };
      const instance = getAuth(authParam, widgetParam);
      const cb: UserAuthCallbackLike = {
        onResult: (res: UserAuthResultLike): void => {
          clearTimeout(timer);
          try {
            if (instance.off) instance.off('result');
          } catch {
            // ignore
          }
          const ok = Number(res?.result) === successCode;
          const authTypeNum = Number(res?.authType);
          const method: BiometricMethod = authTypeNum === fingerType ? 'FINGERPRINT' : (authTypeNum === pinType ? 'PIN' : 'FACE');
          if (ok) {
            const passOutcome: BiometricAuthResult = { ok: true, method: method };
            finish(passOutcome);
          } else {
            const failOutcome: BiometricAuthResult = {
              ok: false,
              method: method,
              error: `USER_AUTH_CODE_${String(res?.result ?? 'UNKNOWN')}`,
            };
            finish(failOutcome);
          }
        },
      };
      instance.on('result', cb);
      instance.start();
    } catch {
      clearTimeout(timer);
      const errOutcome: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_START_FAILED' };
      finish(errOutcome);
    }
  });
}

async function verifyWithNativeUserAuthKit(title?: string): Promise<BiometricAuthResult> {
  const challenge = buildAuthChallengeBytes();
  const widgetTitle = title && title.trim() ? title.trim() : '验证面容、指纹或锁屏密码以解锁 NoMoTo';
  let instance: userAuth.UserAuthInstance;
  try {
    const authParam: userAuth.AuthParam = {
      challenge: challenge,
      authType: [userAuth.UserAuthType.FACE, userAuth.UserAuthType.FINGERPRINT, userAuth.UserAuthType.PIN],
      authTrustLevel: userAuth.AuthTrustLevel.ATL3,
    };
    const widgetParam: userAuth.WidgetParam = { title: widgetTitle };
    instance = userAuth.getUserAuthInstance(authParam, widgetParam);
  } catch {
    // 缺少真实系统生物识别 Kit 时严格 fail-closed，绝不默认放行
    const unavailable: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_UNAVAILABLE' };
    return unavailable;
  }

  return new Promise<BiometricAuthResult>((resolve) => {
    let settled = false;
    const finish = (outcome: BiometricAuthResult): void => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    const timer = setTimeout(() => {
      const timeoutOutcome: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_TIMEOUT' };
      finish(timeoutOutcome);
    }, 60000);

    try {
      const callback: userAuth.IAuthCallback = {
        onResult: (res: userAuth.UserAuthResult): void => {
          clearTimeout(timer);
          try { instance.off('result'); } catch { /* ignore */ }
          const ok = Number(res.result) === Number(userAuth.UserAuthResultCode.SUCCESS);
          const method: BiometricMethod = res.authType === userAuth.UserAuthType.FINGERPRINT ? 'FINGERPRINT' : (res.authType === userAuth.UserAuthType.PIN ? 'PIN' : 'FACE');
          if (ok) {
            const passOutcome: BiometricAuthResult = { ok: true, method: method };
            finish(passOutcome);
          } else {
            const failOutcome: BiometricAuthResult = {
              ok: false,
              method: method,
              error: `USER_AUTH_CODE_${String(res.result)}`,
            };
            finish(failOutcome);
          }
        },
      };
      instance.on('result', callback);
      instance.start();
    } catch {
      clearTimeout(timer);
      const errOutcome: BiometricAuthResult = { ok: false, method: 'FACE', error: 'USER_AUTH_START_FAILED' };
      finish(errOutcome);
    }
  });
}

// 操作级系统生物识别/系统锁屏密码复核：放行计划、取消运行必须走系统级即时核验，
// 绝不以应用解锁态或应用自建 PIN 替代；未录生物识别时由系统 UserAuthType.PIN（系统锁屏密码）兜底。
export async function verifyOperationWithSystemAuth(
  req: OperationAuthRequest,
  userAuthApi?: UserAuthApiLike,
): Promise<BiometricAuthResult> {
  const cleanTarget = String(req?.targetId ?? '').trim();
  if (!cleanTarget || (req?.action !== 'approve-plan' && req?.action !== 'dag-cancel')) {
    const invalid: BiometricAuthResult = { ok: false, method: 'FACE', error: 'INVALID_OPERATION_AUTH_REQUEST' };
    return invalid;
  }
  const title = formatOperationAuthTitle(req);
  if (userAuthApi) {
    return verifyWithInjectedUserAuth(userAuthApi, title);
  }
  return verifyWithNativeUserAuthKit(title);
}

export function createNativeCapabilitiesBridge(deps?: NativeCapabilitiesDeps): NativeCapabilitiesBridge {
  let installIdPromise: Promise<string> | null = null;

  const getDeviceInstallId = (): Promise<string> => {
    if (installIdPromise) return installIdPromise;
    installIdPromise = (async (): Promise<string> => {
      let stored: string | null = null;
      try {
        stored = await readHardwareCredential(INSTALL_ID_ASSET_KEY);
      } catch (err) {
        // AssetStore rejects an absent alias instead of returning an empty result.
        if ((err as BusinessError)?.code !== 24000002) throw err as Error;
      }
      if (stored) {
        if (!/^[A-Za-z0-9._:-]{3,128}$/.test(stored)) throw new Error('INVALID_INSTALL_ID');
        return stored;
      }
      // Installation identity is a non-secret identifier, shared by every bound console.
      const id = `hm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
      await writeHardwareCredential(INSTALL_ID_ASSET_KEY, id);
      return id;
    })().catch((err: Error) => {
      installIdPromise = null;
      throw err;
    });
    return installIdPromise;
  };
  // 仅用于已从硬件 AssetStore 读取/写入后的同步协议桥头部注入缓存；持久化权威源始终为硬件 AssetStoreKit
  const hydratedTokenCache = new Map<string, string>();
  const STARTUP_PREFS_NAME = 'nomoto_startup_lock';
  const KEY_LOCK_ENABLED = 'startupLockEnabled';
  const KEY_PROMPTED_VERSION = 'startupLockPromptedVersion';
  const KEY_FONT_SCALE = 'fontScale';
  const KEY_DOWNLOAD_DIR_URI = 'artifactDownloadDirUri';
  const SUPPORTED_FONT_SCALES: number[] = [0.95, 1, 1.15, 1.25, 1.35];
  let unlocked = false;
  let startupLockEnabled = false;
  let startupLockPromptedVersion = '';
  let startupPrefsLoaded = false;
  let fontScale = 1;
  const memPrefsMap = new Map<string, PreferenceValue>();
  const memPrefsStore: PreferencesStoreLike = {
    get: async (key: string, defValue: PreferenceValue): Promise<PreferenceValue> => memPrefsMap.has(key) ? (memPrefsMap.get(key) as PreferenceValue) : defValue,
    put: async (key: string, value: PreferenceValue): Promise<void> => { memPrefsMap.set(key, value); },
    flush: async (): Promise<void> => {},
  };
  let prefsStore: PreferencesStoreLike = memPrefsStore;
  let harmonySelfClassification: HarmonySelfClassification = 'unconfigured';

  const injectedAsset = deps?.assetApi;
  const secretTag = injectedAsset?.Tag?.SECRET ?? 1;
  const aliasTag = injectedAsset?.Tag?.ALIAS ?? 2;
  const accessibilityTag = injectedAsset?.Tag?.ACCESSIBILITY ?? 3;
  const conflictTag = injectedAsset?.Tag?.CONFLICT_RESOLUTION ?? 4;
  const returnTypeTag = injectedAsset?.Tag?.RETURN_TYPE ?? 5;

  const writeHardwareCredential = async (consoleId: string, deviceToken: string): Promise<void> => {
    if (injectedAsset) {
      if (typeof injectedAsset.add !== 'function' || typeof injectedAsset.query !== 'function' || typeof injectedAsset.remove !== 'function') {
        throw new Error('ASSET_STORE_UNAVAILABLE: 硬件 AssetStoreKit 不可用，拒绝退回内存明文存储');
      }
      const attr: AssetMapLike = new Map<number, AssetValue>();
      attr.set(aliasTag, assetAliasForConsole(consoleId));
      attr.set(secretTag, encodeHarmonyUtf8(deviceToken));
      attr.set(accessibilityTag, injectedAsset.Accessibility?.DEVICE_FIRST_UNLOCKED ?? 1);
      attr.set(conflictTag, injectedAsset.ConflictResolution?.OVERWRITE ?? 1);
      try {
        await injectedAsset.add(attr);
      } catch (err) {
        if (typeof injectedAsset.update === 'function') {
          const query: AssetMapLike = new Map<number, AssetValue>();
          query.set(aliasTag, assetAliasForConsole(consoleId));
          const updateMap: AssetMapLike = new Map<number, AssetValue>();
          updateMap.set(secretTag, encodeHarmonyUtf8(deviceToken));
          await injectedAsset.update(query, updateMap);
        } else {
          throw err as Error;
        }
      }
      hydratedTokenCache.set(consoleId, deviceToken);
      return;
    }

    if (typeof asset.add !== 'function' || typeof asset.query !== 'function' || typeof asset.remove !== 'function') {
      throw new Error('ASSET_STORE_UNAVAILABLE: 硬件 AssetStoreKit 不可用，拒绝退回内存明文存储');
    }
    const nativeAttr: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    nativeAttr.set(asset.Tag.ALIAS, assetAliasForConsole(consoleId));
    nativeAttr.set(asset.Tag.SECRET, encodeHarmonyUtf8(deviceToken));
    nativeAttr.set(asset.Tag.ACCESSIBILITY, asset.Accessibility.DEVICE_FIRST_UNLOCKED);
    nativeAttr.set(asset.Tag.CONFLICT_RESOLUTION, asset.ConflictResolution.OVERWRITE);
    try {
      await asset.add(nativeAttr);
    } catch {
      const nativeQuery: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      nativeQuery.set(asset.Tag.ALIAS, assetAliasForConsole(consoleId));
      const nativeUpdate: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      nativeUpdate.set(asset.Tag.SECRET, encodeHarmonyUtf8(deviceToken));
      await asset.update(nativeQuery, nativeUpdate);
    }
    hydratedTokenCache.set(consoleId, deviceToken);
  };

  const readHardwareCredential = async (consoleId: string): Promise<string | null> => {
    if (injectedAsset) {
      if (typeof injectedAsset.query !== 'function' || typeof injectedAsset.add !== 'function' || typeof injectedAsset.remove !== 'function') {
        throw new Error('ASSET_STORE_UNAVAILABLE: 硬件 AssetStoreKit 不可用，拒绝退回内存明文存储');
      }
      const query: AssetMapLike = new Map<number, AssetValue>();
      query.set(aliasTag, assetAliasForConsole(consoleId));
      query.set(returnTypeTag, injectedAsset.ReturnType?.ALL ?? 0);
      const rows = await injectedAsset.query(query);
      if (!Array.isArray(rows) || rows.length === 0) {
        hydratedTokenCache.delete(consoleId);
        return null;
      }
      const secretVal = rows[0].get(secretTag);
      const token = secretVal instanceof Uint8Array ? decodeHarmonyUtf8(secretVal).trim() : '';
      if (!token) {
        hydratedTokenCache.delete(consoleId);
        return null;
      }
      hydratedTokenCache.set(consoleId, token);
      return token;
    }

    if (typeof asset.query !== 'function' || typeof asset.add !== 'function' || typeof asset.remove !== 'function') {
      throw new Error('ASSET_STORE_UNAVAILABLE: 硬件 AssetStoreKit 不可用，拒绝退回内存明文存储');
    }
    const nativeQuery: asset.AssetMap = new Map<asset.Tag, asset.Value>();
    nativeQuery.set(asset.Tag.ALIAS, assetAliasForConsole(consoleId));
    nativeQuery.set(asset.Tag.RETURN_TYPE, asset.ReturnType.ALL);
    const rows = await asset.query(nativeQuery);
    if (!Array.isArray(rows) || rows.length === 0) {
      hydratedTokenCache.delete(consoleId);
      return null;
    }
    const rawSecret = rows[0].get(asset.Tag.SECRET);
    const token = rawSecret instanceof Uint8Array ? decodeHarmonyUtf8(rawSecret).trim() : '';
    if (!token) {
      hydratedTokenCache.delete(consoleId);
      return null;
    }
    hydratedTokenCache.set(consoleId, token);
    return token;
  };

  const removeHardwareCredential = async (consoleId: string): Promise<void> => {
    hydratedTokenCache.delete(consoleId);
    if (injectedAsset) {
      if (typeof injectedAsset.remove === 'function') {
        const query: AssetMapLike = new Map<number, AssetValue>();
        query.set(aliasTag, assetAliasForConsole(consoleId));
        try {
          await injectedAsset.remove(query);
        } catch {
          // 条目已不存在时幂等放行
        }
      }
      return;
    }
    if (typeof asset.remove === 'function') {
      const nativeQuery: asset.AssetMap = new Map<asset.Tag, asset.Value>();
      nativeQuery.set(asset.Tag.ALIAS, assetAliasForConsole(consoleId));
      try {
        await asset.remove(nativeQuery);
      } catch {
        // 条目已不存在时幂等放行
      }
    }
  };

  const canAccess = (): boolean => {
    return startupPrefsLoaded && (!startupLockEnabled || unlocked);
  };

  const getCachedDeviceToken = (consoleId: string): string | null => {
    if (!startupPrefsLoaded || (startupLockEnabled && !unlocked)) return null;
    return hydratedTokenCache.get(String(consoleId ?? '').trim()) ?? null;
  };

  const hydrateConsoleCredential = async (consoleId: string): Promise<string | null> => {
    const cleanId = String(consoleId ?? '').trim();
    if (!cleanId) return null;
    return readHardwareCredential(cleanId);
  };

  const performSystemAuth = async (title?: string): Promise<BiometricAuthResult> => {
    if (deps?.biometricVerify) return deps.biometricVerify();
    if (deps?.userAuthApi) return verifyWithInjectedUserAuth(deps.userAuthApi, title);
    return verifyWithNativeUserAuthKit(title);
  };

  const isPermissionDeniedError = (err: Error): boolean => {
    const code = Number((err as BusinessError)?.code || 0);
    return code === 201;
  };

  const checkSystemCredential = async (): Promise<boolean> => {
    if (deps?.hasSystemCredential) {
      try { return Boolean(await deps.hasSystemCredential()); } catch { return true; }
    }
    const trustLevel = deps?.userAuthApi?.AuthTrustLevel?.ATL3 ?? 30000;
    const pinType = deps?.userAuthApi?.UserAuthType?.PIN ?? 1;
    const fingerType = deps?.userAuthApi?.UserAuthType?.FINGERPRINT ?? 4;
    const faceType = deps?.userAuthApi?.UserAuthType?.FACE ?? 2;
    const types: number[] = [pinType, fingerType, faceType];
    if (deps?.userAuthApi && typeof deps.userAuthApi.getAvailableStatus === 'function') {
      const fn = deps.userAuthApi.getAvailableStatus;
      for (let i = 0; i < types.length; i += 1) {
        try {
          const out = await fn(types[i], trustLevel);
          return typeof out === 'number' ? out === 0 : true;
        } catch (err) {
          if (isPermissionDeniedError(err as Error)) return true;
        }
      }
      return false;
    }
    const nativeTypes: userAuth.UserAuthType[] = [userAuth.UserAuthType.PIN, userAuth.UserAuthType.FINGERPRINT, userAuth.UserAuthType.FACE];
    for (let i = 0; i < nativeTypes.length; i += 1) {
      try { userAuth.getAvailableStatus(nativeTypes[i], userAuth.AuthTrustLevel.ATL3); return true; }
      catch (err) { if (isPermissionDeniedError(err as Error)) return true; }
    }
    return false;
  };

  const openPreferencesStore = async (): Promise<PreferencesStoreLike | null> => {
    if (deps?.preferencesApi) {
      try { return await deps.preferencesApi.open(); } catch (err) { console.error('[startup-prefs] open failed', String((err as Error)?.message || err)); return null; }
    }
    if (deps?.abilityContext || deps?.context) {
      try {
        const ctx = (deps.abilityContext || deps.context) as common.UIAbilityContext;
        const opt: PreferencesOptionsLike = { name: STARTUP_PREFS_NAME };
        const raw = await preferences.getPreferences(ctx, opt);
        const adapter: PreferencesStoreLike = {
          get: async (key: string, defValue: PreferenceValue): Promise<PreferenceValue> => {
            const v = await raw.get(key, defValue);
            return (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') ? v : defValue;
          },
          put: async (key: string, value: PreferenceValue): Promise<void> => { await raw.put(key, value); },
          flush: async (): Promise<void> => { await raw.flush(); },
        };
        return adapter;
      } catch (err) {
        console.error('[startup-prefs] native open failed', String((err as Error)?.message || err));
        return null;
      }
    }
    return null;
  };

  const loadStartupPreferences = async (): Promise<void> => {
    const opened = await openPreferencesStore();
    if (opened) prefsStore = opened;
    try {
      const enabledVal = await prefsStore.get(KEY_LOCK_ENABLED, false);
      const promptVal = await prefsStore.get(KEY_PROMPTED_VERSION, '');
      const fontVal = await prefsStore.get(KEY_FONT_SCALE, 1);
      startupLockEnabled = typeof enabledVal === 'boolean' ? enabledVal : false;
      startupLockPromptedVersion = typeof promptVal === 'string' ? promptVal : '';
      fontScale = typeof fontVal === 'number' && SUPPORTED_FONT_SCALES.indexOf(fontVal) >= 0 ? fontVal : 1;
    } catch (err) {
      // 读取持久化失败按关闭处理（宁可默认不锁也不把人锁死），记日志。
      console.error('[startup-prefs] read failed, fallback to unlocked default', String((err as Error)?.message || err));
      startupLockEnabled = false;
      startupLockPromptedVersion = '';
      fontScale = 1;
    }
    startupPrefsLoaded = true;
  };

  const persistStartupPreferences = async (enabled: boolean, prompted: string, scale: number): Promise<boolean> => {
    try {
      await prefsStore.put(KEY_LOCK_ENABLED, enabled);
      await prefsStore.put(KEY_PROMPTED_VERSION, prompted);
      await prefsStore.put(KEY_FONT_SCALE, scale);
      await prefsStore.flush();
      return true;
    } catch (err) {
      console.error('[startup-prefs] write failed', String((err as Error)?.message || err));
      return false;
    }
  };

  const startupPrefsReady = loadStartupPreferences();

  const getStartupLockState = (): StartupLockSnapshot => {
    const snap: StartupLockSnapshot = {
      ready: startupPrefsLoaded,
      enabled: startupLockEnabled,
      promptedVersion: startupLockPromptedVersion,
      fontScale: fontScale,
    };
    return snap;
  };

  const getFontScale = (): number => fontScale;

  const verifySystemAuth = async (frame: BridgeFrameContext, title?: string): Promise<BiometricAuthResult> => {
    assertTrustedMainFrame(frame);
    return performSystemAuth(title);
  };

  const authenticateBiometric = async (frame: BridgeFrameContext): Promise<BiometricAuthResult> => {
    assertTrustedMainFrame(frame);
    await startupPrefsReady;
    const res = await performSystemAuth();
    unlocked = Boolean(res.ok);
    if (res.error) {
      const outWithErr: BiometricAuthResult = { ok: unlocked, method: res.method ?? 'FACE', error: res.error };
      return outWithErr;
    }
    const out: BiometricAuthResult = { ok: unlocked, method: res.method ?? 'FACE' };
    return out;
  };

  const authenticateOperationBiometric = async (
    frame: BridgeFrameContext,
    req: OperationAuthRequest,
  ): Promise<BiometricAuthResult> => {
    assertTrustedMainFrame(frame);
    const cleanTarget = String(req?.targetId ?? '').trim();
    if (!cleanTarget || (req?.action !== 'approve-plan' && req?.action !== 'dag-cancel')) {
      const invalid: BiometricAuthResult = { ok: false, method: 'FACE', error: 'INVALID_OPERATION_AUTH_REQUEST' };
      return invalid;
    }
    let res: BiometricAuthResult;
    if (deps?.userAuthApi) {
      res = await verifyOperationWithSystemAuth(req, deps.userAuthApi);
    } else if (deps?.biometricVerify) {
      res = await deps.biometricVerify();
    } else {
      res = await verifyOperationWithSystemAuth(req);
    }
    if (res.error) {
      const outWithErr: BiometricAuthResult = { ok: Boolean(res.ok), method: res.method ?? 'FACE', error: res.error };
      return outWithErr;
    }
    const out: BiometricAuthResult = { ok: Boolean(res.ok), method: res.method ?? 'FACE' };
    return out;
  };

  const storeConsoleCredential = async (frame: BridgeFrameContext, consoleId: string, deviceToken: string): Promise<BridgeAckResult> => {
    assertTrustedMainFrame(frame);
    const cleanId = String(consoleId ?? '').trim();
    const cleanTok = String(deviceToken ?? '').trim();
    if (!cleanId || !cleanTok) throw new Error('INVALID_CREDENTIAL_INPUT');
    await writeHardwareCredential(cleanId, cleanTok);
    const ack: BridgeAckResult = { ok: true };
    return ack;
  };

  const readConsoleCredential = async (frame: BridgeFrameContext, consoleId: string): Promise<string | null> => {
    assertTrustedMainFrame(frame);
    const cleanId = String(consoleId ?? '').trim();
    if (!cleanId) return null;
    return readHardwareCredential(cleanId);
  };

  const storeConsoleCatalog = async (frame: BridgeFrameContext, consoles: PersistedConsoleMeta[]): Promise<BridgeAckResult> => {
    assertTrustedMainFrame(frame);
    const entries: PersistedConsoleMeta[] = Array.isArray(consoles) ? consoles : [];
    await writeHardwareCredential(CATALOG_ASSET_KEY, JSON.stringify(entries));
    const ack: BridgeAckResult = { ok: true };
    return ack;
  };

  const readConsoleCatalog = async (frame: BridgeFrameContext): Promise<PersistedConsoleMeta[]> => {
    assertTrustedMainFrame(frame);
    const raw = await readHardwareCredential(CATALOG_ASSET_KEY);
    const empty: PersistedConsoleMeta[] = [];
    if (!raw) return empty;
    try {
      const parsed: PersistedConsoleMeta[] = JSON.parse(raw) as PersistedConsoleMeta[];
      return Array.isArray(parsed) ? parsed : empty;
    } catch {
      return empty;
    }
  };

  const revokeConsoleCredential = async (frame: BridgeFrameContext, consoleId: string): Promise<RevokeCredentialResult> => {
    assertTrustedMainFrame(frame);
    const startedAt = Date.now();
    const cleanId = String(consoleId ?? '').trim();
    await removeHardwareCredential(cleanId);
    const fallbackRevoke: RevokePeerResult = { abortedStreams: 0 };
    const tunnelRevoke = deps?.tunnelClient ? deps.tunnelClient.revokePeer(cleanId) : fallbackRevoke;
    const elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= REVOKE_DEADLINE_MS) {
      throw new Error(`REVOKE_DEADLINE_EXCEEDED: ${elapsedMs}ms`);
    }
    const out: RevokeCredentialResult = {
      ok: true,
      elapsedMs: elapsedMs,
      abortedStreams: tunnelRevoke.abortedStreams,
    };
    return out;
  };

  const queryNotificationEnabled = async (): Promise<boolean> => {
    if (deps?.notificationApi && typeof deps.notificationApi.isNotificationEnabled === 'function') {
      return Boolean(await deps.notificationApi.isNotificationEnabled());
    }
    if (typeof notificationManager.isNotificationEnabled === 'function') {
      return Boolean(await notificationManager.isNotificationEnabled());
    }
    return false;
  };

  const getNotificationPermission = async (frame: BridgeFrameContext): Promise<NotificationPermissionState> => {
    assertTrustedMainFrame(frame);
    try {
      const enabled = await queryNotificationEnabled();
      const out: NotificationPermissionState = { ok: true, enabled: enabled };
      return out;
    } catch (err) {
      const failed: NotificationPermissionState = {
        ok: false,
        enabled: false,
        error: String((err as Error)?.message ?? 'NOTIFICATION_QUERY_FAILED'),
      };
      return failed;
    }
  };

  const requestNotificationPermission = async (frame: BridgeFrameContext): Promise<NotificationPermissionState> => {
    assertTrustedMainFrame(frame);
    // ArkTS 禁止把 Kit 命名空间当对象赋值（arkts-no-ns-as-obj），用类实例适配器包装默认 notificationManager 调用。
    const api: NotificationManagerApiLike = deps?.notificationApi ?? new NotificationKitAdapter();
    if (typeof api.requestEnableNotification !== 'function') {
      const unavailable: NotificationPermissionState = { ok: false, enabled: false, error: 'NOTIFICATION_KIT_UNAVAILABLE' };
      return unavailable;
    }
    try {
      if (deps?.abilityContext) {
        await api.requestEnableNotification(deps.abilityContext);
      } else {
        await api.requestEnableNotification();
      }
      const enabled = await queryNotificationEnabled();
      const out: NotificationPermissionState = { ok: true, enabled: enabled };
      return out;
    } catch (err) {
      let enabled = false;
      try {
        enabled = await queryNotificationEnabled();
      } catch {
        // 查询失败时按未开启返回，绝不向壳层抛未捕获异常
      }
      const denied: NotificationPermissionState = {
        ok: false,
        enabled: enabled,
        error: String((err as Error)?.message ?? 'NOTIFICATION_REQUEST_FAILED'),
      };
      return denied;
    }
  };

  const registerPushToken = async (
    frame: BridgeFrameContext,
    consoleId: string,
    explicitPushToken?: string,
  ): Promise<PushRegistrationReport> => {
    assertTrustedMainFrame(frame);
    const cleanId = String(consoleId ?? '').trim();
    let pushToken = String(explicitPushToken ?? '').trim();
    if (!pushToken) {
      if (deps?.pushApi && typeof deps.pushApi.getToken === 'function') {
        pushToken = String((await deps.pushApi.getToken()) ?? '').trim();
      } else if (typeof pushService.getToken === 'function') {
        pushToken = String((await pushService.getToken()) ?? '').trim();
      }
    }
    if (!cleanId || !pushToken) {
      if (!deps?.tunnelClient && !deps?.sendPushRegistration) {
        throw new Error('PUSH_TRANSPORT_UNAVAILABLE: 未绑定控制台通道，无法上报 PushKit 令牌');
      }
      throw new Error('INVALID_PUSH_TOKEN');
    }
    if (deps?.tunnelClient && !deps?.sendPushRegistration) {
      const peer = deps.tunnelClient.getPeer(cleanId);
      if (!peer || peer.revoked || !peer.deviceToken) {
        const invalidCred: PushRegistrationReport = {
          ok: false,
          platform: HARMONY_PUSH_PLATFORM,
          harmonySelfClassification: harmonySelfClassification,
        };
        return invalidCred;
      }
    }
    const payload: PushRegistrationPayload = { token: pushToken, platform: 'harmony', consoleId: cleanId };
    if (deps?.sendPushRegistration) {
      const report = await deps.sendPushRegistration(cleanId, payload);
      if (report.harmonySelfClassification) {
        harmonySelfClassification = report.harmonySelfClassification;
      }
      const out: PushRegistrationReport = {
        ok: report.ok,
        platform: HARMONY_PUSH_PLATFORM,
        harmonyPushConfigured: report.harmonyPushConfigured,
        harmonySelfClassification: report.harmonySelfClassification ?? harmonySelfClassification,
      };
      return out;
    }
    if (deps?.tunnelClient) {
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const init: HarmonyFetchInit = {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(payload),
      };
      const res = await deps.tunnelClient.fetchForConsole(cleanId, '/api/mobile/push-token', init);
      let rawText = '{}';
      try {
        rawText = await res.text();
      } catch {
        rawText = '{}';
      }
      let harmonyConfigured: boolean | undefined = undefined;
      try {
        const body: PushTokenUpstreamBody = JSON.parse(rawText || '{}') as PushTokenUpstreamBody;
        const normalized = normalizeClassification(body.harmonySelfClassification);
        if (normalized) harmonySelfClassification = normalized;
        if (typeof body.harmonyPushConfigured === 'boolean') harmonyConfigured = body.harmonyPushConfigured;
      } catch {
        // ignore malformed upstream body
      }
      const out: PushRegistrationReport = {
        ok: res.ok,
        platform: HARMONY_PUSH_PLATFORM,
        harmonySelfClassification: harmonySelfClassification,
      };
      if (harmonyConfigured !== undefined) out.harmonyPushConfigured = harmonyConfigured;
      return out;
    }
    throw new Error('PUSH_TRANSPORT_UNAVAILABLE: 未绑定控制台通道，无法上报 PushKit 令牌');
  };

  const scanQrCode = async (frame: BridgeFrameContext): Promise<QrDecodeResult> => {
    assertTrustedMainFrame(frame);
    if (deps?.scanBarcodeImpl) {
      return decodeHarmonyBindQr(await deps.scanBarcodeImpl());
    }
    if (deps?.scanBarcodeApi && typeof deps.scanBarcodeApi.startScanForResult === 'function') {
      const opts: ScanOptionsLike = { scanTypes: [11], enableMultiMode: true, enableAlbum: true };
      const scanRes = await deps.scanBarcodeApi.startScanForResult(deps.context ?? deps.abilityContext, opts);
      const rawValues: string[] = Array.isArray(scanRes)
        ? scanRes.map((item: ScanResultItemLike) => String(item?.originalValue ?? ''))
        : [String((scanRes as ScanResultItemLike)?.originalValue ?? '')];
      return decodeHarmonyBindQr(rawValues);
    }
    if (deps?.abilityContext && typeof scanBarcode.startScanForResult === 'function') {
      try {
        const nativeOpts: scanBarcode.ScanOptions = {
          scanTypes: [scanCore.ScanType.QR_CODE],
          enableMultiMode: true,
          enableAlbum: true,
        };
        const nativeRes = await scanBarcode.startScanForResult(deps.abilityContext, nativeOpts);
        return decodeHarmonyBindQr([String(nativeRes?.originalValue ?? '')]);
      } catch {
        const failRes: QrDecodeResult = { ok: false, error: 'SCAN_KIT_UNAVAILABLE' };
        return failRes;
      }
    }
    const unavailable: QrDecodeResult = { ok: false, error: 'SCAN_KIT_UNAVAILABLE' };
    return unavailable;
  };

  const pickQrFromGallery = async (frame: BridgeFrameContext): Promise<QrDecodeResult> => {
    assertTrustedMainFrame(frame);
    if (deps?.pickQrImpl) {
      return decodeHarmonyBindQr(await deps.pickQrImpl());
    }
    if (
      deps?.pickerApi &&
      typeof deps.pickerApi.createPhotoViewPicker === 'function' &&
      deps?.detectBarcodeApi &&
      typeof deps.detectBarcodeApi.decode === 'function'
    ) {
      const viewPicker = deps.pickerApi.createPhotoViewPicker();
      const selectOpts: PhotoSelectOptionsLike = {
        MIMEType: deps.pickerApi.PhotoViewMIMETypes?.IMAGE_TYPE ?? 'image/*',
        maxSelectNumber: 1,
      };
      const picked = await viewPicker.select(selectOpts);
      const uri = String(picked?.photoUris?.[0] ?? '').trim();
      if (!uri) {
        const cancelled: QrDecodeResult = { ok: false, error: 'PICK_CANCELLED' };
        return cancelled;
      }
      const imgInput: DetectInputImageLike = { uri: uri };
      const detectOpts: DetectScanOptionsLike = { scanTypes: [11] };
      const decoded = await deps.detectBarcodeApi.decode(imgInput, detectOpts);
      const rawValues: string[] = Array.isArray(decoded)
        ? decoded.map((item: ScanResultItemLike) => String(item?.originalValue ?? ''))
        : [];
      return decodeHarmonyBindQr(rawValues);
    }
    try {
      const nativePicker = new picker.PhotoViewPicker();
      const nativeSelect = new picker.PhotoSelectOptions();
      nativeSelect.MIMEType = picker.PhotoViewMIMETypes.IMAGE_TYPE;
      nativeSelect.maxSelectNumber = 1;
      const picked = await nativePicker.select(nativeSelect);
      const uri = String(picked?.photoUris?.[0] ?? '').trim();
      if (!uri) {
        const cancelled: QrDecodeResult = { ok: false, error: 'PICK_CANCELLED' };
        return cancelled;
      }
      const inputImg: detectBarcode.InputImage = { uri: uri };
      const scanOpts: scanBarcode.ScanOptions = { scanTypes: [scanCore.ScanType.QR_CODE] };
      const decoded = await detectBarcode.decode(inputImg, scanOpts);
      const values: string[] = Array.isArray(decoded)
        ? decoded.map((item: scanBarcode.ScanResult) => String(item?.originalValue ?? ''))
        : [];
      return decodeHarmonyBindQr(values);
    } catch {
      const unavailable: QrDecodeResult = { ok: false, error: 'PHOTO_PICKER_UNAVAILABLE' };
      return unavailable;
    }
  };

  const pairWifiSixDigit = async (frame: BridgeFrameContext, input: WifiPairInput): Promise<HarmonyPeerRecord> => {
    assertTrustedMainFrame(frame);
    if (!deps?.tunnelClient || typeof deps.tunnelClient.pairWithSixDigitCode !== 'function') {
      throw new Error('WIFI_PAIR_UNAVAILABLE');
    }
    return deps.tunnelClient.pairWithSixDigitCode(input);
  };

  const checkHarmonyUpdate = async (
    frame: BridgeFrameContext,
    consoleId: string,
    currentVersion?: string,
  ): Promise<HarmonyUpdateCheckResult> => {
    assertTrustedMainFrame(frame);
    const cleanId = String(consoleId ?? '').trim();
    const ver = encodeURIComponent(String(currentVersion ?? HARMONY_APP_VERSION));
    if (!deps?.tunnelClient || !cleanId) {
      throw new Error('TUNNEL_UNAVAILABLE: 请先绑定并连接控制台再检查更新');
    }
    const res = await deps.tunnelClient.fetchForConsole(
      cleanId,
      `/api/mobile/update-check?kind=harmony&currentVersion=${ver}`,
    );
    const raw = await res.text();
    return JSON.parse(raw) as HarmonyUpdateCheckResult;
  };

  const getDevicePreferences = async (frame: BridgeFrameContext): Promise<DevicePreferencesState> => {
    assertTrustedMainFrame(frame);
    await startupPrefsReady;
    const state: DevicePreferencesState = {
      platform: HARMONY_PUSH_PLATFORM,
      bundleName: 'cool.autoloop.console.hm',
      startupLockEnabled: startupLockEnabled,
      fontScale: fontScale,
      harmonySelfClassification: harmonySelfClassification,
    };
    return state;
  };

  const setDevicePreferences = async (
    frame: BridgeFrameContext,
    prefs: NativeBridgeInvokeParams,
  ): Promise<DevicePreferencesUpdateResult> => {
    assertTrustedMainFrame(frame);
    await startupPrefsReady;
    let nextEnabled = startupLockEnabled;
    let nextPrompted = startupLockPromptedVersion;
    const nextFont = typeof prefs.fontScale === 'number' && SUPPORTED_FONT_SCALES.indexOf(prefs.fontScale) >= 0 ? prefs.fontScale : fontScale;
    let nextUnlocked = unlocked;

    if (prefs.startupLockEnabled === true && !startupLockEnabled) {
      const hasCredential = await checkSystemCredential();
      if (!hasCredential) {
        const noCred: DevicePreferencesUpdateResult = { ok: false, code: 'NO_SYSTEM_CREDENTIAL', error: '请先为设备设置锁屏密码', startupLockEnabled: false, fontScale: nextFont };
        return noCred;
      }
      const auth = await performSystemAuth('开启启动锁验证');
      if (!auth.ok) {
        const authFail: DevicePreferencesUpdateResult = { ok: false, code: 'AUTH_FAILED', error: '未完成验证，启动锁未开启', startupLockEnabled: false, fontScale: nextFont };
        return authFail;
      }
      nextEnabled = true;
      nextPrompted = HARMONY_APP_VERSION;
      nextUnlocked = true;
    } else if (prefs.startupLockEnabled === false && startupLockEnabled) {
      if (!canAccess()) {
        const lockedErr: DevicePreferencesUpdateResult = { ok: false, code: 'LOCKED', error: '请先解锁后再关闭启动锁', startupLockEnabled: true, fontScale: nextFont };
        return lockedErr;
      }
      nextEnabled = false;
      nextPrompted = HARMONY_APP_VERSION;
      nextUnlocked = true;
    }
    if (prefs.startupLockSkip === true && !nextEnabled) {
      nextPrompted = HARMONY_APP_VERSION;
      nextUnlocked = true;
    }

    const saved = await persistStartupPreferences(nextEnabled, nextPrompted, nextFont);
    if (!saved) {
      const saveErr: DevicePreferencesUpdateResult = { ok: false, code: 'SAVE_FAILED', error: '本机偏好保存失败，请重试', startupLockEnabled: startupLockEnabled, fontScale: fontScale };
      return saveErr;
    }
    startupLockEnabled = nextEnabled;
    startupLockPromptedVersion = nextPrompted;
    fontScale = nextFont;
    unlocked = nextUnlocked;
    const updated: DevicePreferencesUpdateResult = { ok: true, startupLockEnabled: startupLockEnabled, fontScale: fontScale };
    return updated;
  };

  const readArtifactPreview = async (
    frame: BridgeFrameContext,
    consoleId: string,
    input: ArtifactActionInput,
  ): Promise<ArtifactPreviewResult> => {
    assertTrustedMainFrame(frame);
    const clean = validateArtifactActionInput(input);
    const cleanId = String(consoleId ?? '').trim();
    if (!cleanId || !deps?.tunnelClient) {
      const unavailable: ArtifactPreviewResult = { ok: false, error: '控制台未连接' };
      return unavailable;
    }
    const mime = artifactMimeForPath(clean.path);
    const basePath = `/api/mobile/sessions/${encodeURIComponent(clean.sessionId)}`;
    const queryPath = encodeURIComponent(clean.path);
    try {
      const isHtmlPath = /\.html?$/i.test(clean.path);
      if (isHtmlPath) {
        // HTML 预览：先 POST preview-ticket 签发票据（服务端强制 20MB 上限，超限 413），再走 downloadArtifact
        // 同款 1MB Range 分块下载通道取正文。鸿蒙 http.request 单次响应默认上限 5MB，
        // 旧版整包 GET /mobile/preview 取 8MB HTML 会直接抛错，所以这里一律分块取回再解码。
        const ticketHeaders: Record<string, string> = { 'content-type': 'application/json' };
        const ticketBody = JSON.stringify({ path: clean.path });
        const ticketInit: HarmonyFetchInit = { method: 'POST', headers: ticketHeaders, body: ticketBody };
        const ticketRes = await deps.tunnelClient.fetchForConsole(cleanId, `${basePath}/preview-ticket?path=${queryPath}`, ticketInit);
        if (ticketRes.status === 413) {
          const tooLargeTicket: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
          return tooLargeTicket;
        }
        if (!ticketRes.ok) {
          const failTicket: ArtifactPreviewResult = { ok: false, error: `读取预览失败（${ticketRes.status}）` };
          return failTicket;
        }
        const ticketParsed = JSON.parse(await ticketRes.text()) as Record<string, string>;
        const ticket = String(ticketParsed?.ticket ?? '').trim();
        if (!ticket) {
          const noTicket: ArtifactPreviewResult = { ok: false, error: '缺少预览凭证' };
          return noTicket;
        }
        // 正文改由分块下载通道取回：单次响应恒 <=1MB，绕开 http.request 的 5MB 上限。
        const fetched = await fetchArtifactBytesForConsole(cleanId, clean);
        if (!fetched.ok || !fetched.bytes) {
          const failFetch: ArtifactPreviewResult = { ok: false, error: fetched.error ?? '读取预览失败' };
          return failFetch;
        }
        const htmlBytes = fetched.bytes;
        // 先按字节数卡 20MB 预览上限，再解码，避免超限文件先把整份正文摊成字符串。
        if (htmlBytes.byteLength > ARTIFACT_MAX_PREVIEW_BYTES) {
          const tooLargeBody: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
          return tooLargeBody;
        }
        const htmlContent = decodeHarmonyUtf8(htmlBytes);
        const htmlOut: ArtifactPreviewResult = {
          ok: true,
          kind: 'html',
          mimeType: 'text/html',
          content: htmlContent,
          name: clean.path.split('/').pop() ?? '',
        };
        return htmlOut;
      }
      if (!mime) {
        const textRes = await deps.tunnelClient.fetchForConsole(cleanId, `${basePath}/file?path=${queryPath}`);
        if (!textRes.ok) {
          const failText: ArtifactPreviewResult = { ok: false, error: `读取文本失败（${textRes.status}）` };
          return failText;
        }
        const parsed = JSON.parse(await textRes.text()) as Record<string, string>;
        const textOut: ArtifactPreviewResult = {
          ok: true,
          kind: 'text',
          mimeType: 'text/plain',
          content: String(parsed?.content ?? ''),
          name: String(parsed?.name ?? clean.path.split('/').pop() ?? ''),
        };
        return textOut;
      }
      const downloadUrl = `${basePath}/download?path=${queryPath}&inline=1`;
      // 先查体积再决定是否拉正文：HEAD 零正文探测，不把 >20MB 文件整包读进内存；
      // 旧版控制台若返回 404/405/501 或未带 content-length，再退 1 字节 Range 探测。
      let knownLength = 0;
      const headInit: HarmonyFetchInit = { method: 'HEAD' };
      const headRes = await deps.tunnelClient.fetchForConsole(cleanId, downloadUrl, headInit);
      if (headRes.ok) {
        knownLength = parsePositiveContentLength(headRes);
        if (knownLength > ARTIFACT_MAX_PREVIEW_BYTES) {
          const tooLargeHead: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
          return tooLargeHead;
        }
      } else if (headRes.status !== 404 && headRes.status !== 405 && headRes.status !== 501) {
        const failHead: ArtifactPreviewResult = { ok: false, error: `读取预览失败（${headRes.status}）` };
        return failHead;
      }
      if (knownLength === 0) {
        const probeHeaders: Record<string, string> = { 'range': 'bytes=0-0' };
        const probeInit: HarmonyFetchInit = { method: 'GET', headers: probeHeaders };
        const probeRes = await deps.tunnelClient.fetchForConsole(cleanId, downloadUrl, probeInit);
        if (probeRes.status === 206) {
          knownLength = parseContentRangeTotal(readResponseHeader(probeRes, 'content-range'));
        } else if (probeRes.ok) {
          knownLength = parsePositiveContentLength(probeRes);
        } else if (probeRes.status !== 416) {
          const failProbe: ArtifactPreviewResult = { ok: false, error: `读取预览失败（${probeRes.status}）` };
          return failProbe;
        }
        if (knownLength > ARTIFACT_MAX_PREVIEW_BYTES) {
          const tooLargeProbe: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
          return tooLargeProbe;
        }
      }
      const binRes = await deps.tunnelClient.fetchForConsole(cleanId, downloadUrl);
      if (!binRes.ok) {
        const failBin: ArtifactPreviewResult = { ok: false, error: `读取预览失败（${binRes.status}）` };
        return failBin;
      }
      const binLength = parsePositiveContentLength(binRes);
      if (binLength > ARTIFACT_MAX_PREVIEW_BYTES) {
        const tooLargeHeader: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
        return tooLargeHeader;
      }
      const bytes = new Uint8Array(await binRes.arrayBuffer());
      if (bytes.byteLength > ARTIFACT_MAX_PREVIEW_BYTES) {
        const tooLarge: ArtifactPreviewResult = { ok: false, error: '文件超过 20MB，请下载后查看' };
        return tooLarge;
      }
      const kind = mime.startsWith('image/') ? 'image' : (mime.startsWith('video/') ? 'video' : 'pdf');
      const binOut: ArtifactPreviewResult = {
        ok: true,
        kind: kind,
        mimeType: mime,
        content: encodeHarmonyBase64(bytes),
        name: clean.path.split('/').pop() ?? '',
      };
      return binOut;
    } catch (err) {
      const failed: ArtifactPreviewResult = { ok: false, error: String((err as Error)?.message ?? '预览加载失败') };
      return failed;
    }
  };

  const artifactDownloadPath = (clean: ValidatedArtifactInput): string =>
    `/api/mobile/sessions/${encodeURIComponent(clean.sessionId)}/download?path=${encodeURIComponent(clean.path)}`;

  // 首次探测：只取首块（Range 0-1MB），据 206 的 content-range 得到总大小；对端不支持 Range 时 200 返回整包。
  // 大文件整包一次取回会撞上中转的单次响应上限/超时（128MB APK 报 502），所以一律按 1MB 分块。
  const probeArtifactDownload = async (cleanId: string, clean: ValidatedArtifactInput): Promise<ArtifactDownloadProbe> => {
    if (!deps?.tunnelClient) {
      const noClient: ArtifactDownloadProbe = { ok: false, partial: false, totalBytes: 0, error: '控制台未连接' };
      return noClient;
    }
    const firstHeaders: Record<string, string> = { 'range': `bytes=0-${ARTIFACT_DOWNLOAD_CHUNK_BYTES - 1}` };
    const firstInit: HarmonyFetchInit = { headers: firstHeaders };
    const res = await deps.tunnelClient.fetchForConsole(cleanId, artifactDownloadPath(clean), firstInit);
    if (!res.ok) {
      const failRes: ArtifactDownloadProbe = { ok: false, partial: false, totalBytes: 0, error: `下载失败（${res.status}）` };
      return failRes;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    if (res.status !== 206) {
      const whole: ArtifactDownloadProbe = { ok: true, bytes: bytes, partial: false, totalBytes: bytes.byteLength };
      return whole;
    }
    const total = parseContentRangeTotal(readResponseHeader(res, 'content-range'));
    if (total <= 0) {
      const badRange: ArtifactDownloadProbe = { ok: false, partial: false, totalBytes: 0, error: '下载失败（无法确定文件大小）' };
      return badRange;
    }
    const partialRes: ArtifactDownloadProbe = { ok: true, bytes: bytes, partial: true, totalBytes: total };
    return partialRes;
  };

  // 取 [offset, offset+length) 一块；后续块必须是 206，否则报错而非拼出残缺文件。
  const readArtifactRange = async (
    cleanId: string,
    clean: ValidatedArtifactInput,
    offset: number,
    length: number,
  ): Promise<Uint8Array> => {
    if (!deps?.tunnelClient) {
      throw new Error('下载失败（控制台未连接）');
    }
    const chunkHeaders: Record<string, string> = { 'range': `bytes=${offset}-${offset + length - 1}` };
    const chunkInit: HarmonyFetchInit = { headers: chunkHeaders };
    const part = await deps.tunnelClient.fetchForConsole(cleanId, artifactDownloadPath(clean), chunkInit);
    if (part.status !== 206) {
      throw new Error(`下载失败（分块 ${part.status}）`);
    }
    // 响应区段必须与请求起点一致，否则拼出的文件会错位；起点校验在 content-range 可解析时进行。
    const rangeStart = parseContentRangeStart(readResponseHeader(part, 'content-range'));
    if (rangeStart >= 0 && rangeStart !== offset) {
      throw new Error('下载失败（分块区段错位）');
    }
    try {
      return new Uint8Array(await part.arrayBuffer());
    } catch {
      // 网络中断时 arrayBuffer 抛平台错误；必须归为「下载失败」，否则会被误判为保存目录失效而从头重下。
      throw new Error('下载失败（分块读取中断）');
    }
  };

  // 整包读进内存的取回：仅用于分享、预览和注入的整包保存器，受内存保护上限约束；下载保存走分块写盘，不经这里。
  const fetchArtifactBytesForConsole = async (
    cleanId: string,
    clean: ValidatedArtifactInput,
    onProgress?: ArtifactFetchProgressFn,
    knownProbe?: ArtifactDownloadProbe,
  ): Promise<ArtifactBytesFetchOutcome> => {
    const probe = knownProbe ?? await probeArtifactDownload(cleanId, clean);
    if (!probe.ok || !probe.bytes) {
      const probeFail: ArtifactBytesFetchOutcome = { ok: false, error: probe.error ?? '下载失败，请重试' };
      return probeFail;
    }
    let bytes = probe.bytes;
    if (probe.partial) {
      const total = probe.totalBytes;
      if (total > ARTIFACT_MAX_IN_MEMORY_BYTES) {
        const tooBig: ArtifactBytesFetchOutcome = { ok: false, error: ARTIFACT_IN_MEMORY_LIMIT_ERROR };
        return tooBig;
      }
      const whole = new Uint8Array(total);
      whole.set(bytes, 0);
      let filled = bytes.byteLength;
      if (onProgress) onProgress(filled, total);
      while (filled < total) {
        const chunk = await readArtifactRange(cleanId, clean, filled, Math.min(ARTIFACT_DOWNLOAD_CHUNK_BYTES, total - filled));
        if (chunk.byteLength === 0 || filled + chunk.byteLength > total) {
          const partBad: ArtifactBytesFetchOutcome = { ok: false, error: '下载失败（分块大小异常）' };
          return partBad;
        }
        whole.set(chunk, filled);
        filled += chunk.byteLength;
        if (onProgress) onProgress(filled, total);
      }
      bytes = whole;
    }
    if (bytes.byteLength > ARTIFACT_MAX_IN_MEMORY_BYTES) {
      const tooLarge: ArtifactBytesFetchOutcome = { ok: false, error: ARTIFACT_IN_MEMORY_LIMIT_ERROR };
      return tooLarge;
    }
    // 200 全量或对端不带 Content-Length/Range 时优雅兼容：整包到手即视为 100%（206 分块路径已逐块上报，不重复）。
    if (!probe.partial && onProgress) onProgress(bytes.byteLength, bytes.byteLength);
    const okBytes: ArtifactBytesFetchOutcome = { ok: true, bytes: bytes, totalBytes: bytes.byteLength };
    return okBytes;
  };

  const prefsDownloadDirStore: DownloadDirStoreLike = {
    read: async (): Promise<string> => {
      await startupPrefsReady;
      try {
        const val = await prefsStore.get(KEY_DOWNLOAD_DIR_URI, '');
        return typeof val === 'string' ? val : '';
      } catch {
        return '';
      }
    },
    write: async (uri: string): Promise<void> => {
      await startupPrefsReady;
      try {
        await prefsStore.put(KEY_DOWNLOAD_DIR_URI, uri);
        await prefsStore.flush();
      } catch { /* 持久化失败不阻断本次保存 */ }
    },
  };
  const bridgeSaveRuntime: ArtifactSaveRuntimeLike = {
    abilityContext: deps?.abilityContext,
    documentPicker: deps?.documentPicker,
    downloadDirStore: deps?.downloadDirStore ?? prefsDownloadDirStore,
    fileOps: deps?.artifactFileOps,
  };
  const bridgeArtifactSaver: SaveArtifactFn = deps?.saveArtifactImpl ?? createArtifactSaveFn(bridgeSaveRuntime);
  const bridgeArtifactStreamSaver: SaveArtifactStreamFn = deps?.saveArtifactStreamImpl ?? createArtifactStreamSaveFn(bridgeSaveRuntime);

  const downloadArtifact = async (
    frame: BridgeFrameContext,
    consoleId: string,
    input: ArtifactActionInput,
  ): Promise<ArtifactDownloadResult> => {
    assertTrustedMainFrame(frame);
    const clean = validateArtifactActionInput(input);
    const cleanId = String(consoleId ?? '').trim();
    const fileName = clean.path.split('/').pop() ?? 'download';
    const downloadId = buildArtifactDownloadId(cleanId, clean.sessionId, clean.path);
    const progressHook = deps?.onDownloadProgress;
    const emitProgress = (
      phase: ArtifactDownloadPhase,
      loadedBytes: number,
      totalBytes: number,
      savedPath?: string,
      error?: string,
    ): void => {
      if (!progressHook) return;
      let percent = 0;
      if (totalBytes > 0) {
        percent = Math.max(0, Math.min(100, Math.floor((loadedBytes * 100) / totalBytes)));
      }
      const event: ArtifactDownloadProgressEvent = {
        downloadId: downloadId,
        fileName: fileName,
        consoleId: cleanId,
        sessionId: clean.sessionId,
        path: clean.path,
        loadedBytes: loadedBytes,
        totalBytes: totalBytes,
        percent: percent,
        phase: phase,
        savedPath: savedPath,
        error: error,
      };
      progressHook(event);
    };
    if (!cleanId || !deps?.tunnelClient) {
      emitProgress('error', 0, 0, undefined, '控制台未连接');
      const unavailable: ArtifactDownloadResult = { ok: false, downloadId: downloadId, fileName: fileName, error: '控制台未连接' };
      return unavailable;
    }
    emitProgress('downloading', 0, 0);
    try {
      const probe = await probeArtifactDownload(cleanId, clean);
      if (!probe.ok || !probe.bytes) {
        const message = probe.error ?? '下载失败，请重试';
        emitProgress('error', 0, 0, undefined, message);
        const failRes: ArtifactDownloadResult = { ok: false, downloadId: downloadId, fileName: fileName, error: message };
        return failRes;
      }
      const firstChunk = probe.bytes;
      let totalBytes = probe.totalBytes;
      let saved: ArtifactSaveResult;
      // 分块写盘：对端按 Range 返回 206、文件不止一块、且没有注入整包保存器时，逐块追加落盘，内存只占一块，下载不限大小。
      // 自定义文件接口没有 append 时退回整包保存（受内存保护上限约束），默认文件接口恒有 append。
      const canStream = !deps?.saveArtifactImpl && (!deps?.artifactFileOps || deps.artifactFileOps.append !== undefined);
      if (probe.partial && totalBytes > firstChunk.byteLength && canStream) {
        saved = await bridgeArtifactStreamSaver(
          fileName,
          firstChunk,
          totalBytes,
          (offset: number, length: number): Promise<Uint8Array> => readArtifactRange(cleanId, clean, offset, length),
          (loadedBytes: number): void => { emitProgress('downloading', loadedBytes, totalBytes); },
        );
        if (saved.saved) {
          emitProgress('saving', totalBytes, totalBytes);
        }
      } else {
        const fetched = await fetchArtifactBytesForConsole(cleanId, clean, (loadedBytes: number, loadedTotal: number): void => {
          emitProgress('downloading', loadedBytes, loadedTotal);
        }, probe);
        if (!fetched.ok || !fetched.bytes) {
          const message = fetched.error ?? '下载失败，请重试';
          emitProgress('error', 0, 0, undefined, message);
          const failRes: ArtifactDownloadResult = { ok: false, downloadId: downloadId, fileName: fileName, error: message };
          return failRes;
        }
        totalBytes = fetched.bytes.byteLength;
        emitProgress('saving', totalBytes, totalBytes);
        saved = await bridgeArtifactSaver(fileName, fetched.bytes);
      }
      if (saved.cancelled) {
        const message = saved.error ?? 'SAVE_ARTIFACT_CANCELLED';
        emitProgress('error', totalBytes, totalBytes, undefined, message);
        const cancelledRes: ArtifactDownloadResult = {
          ok: false,
          saved: false,
          cancelled: true,
          downloadId: downloadId,
          fileName: fileName,
          bytes: totalBytes,
          error: message,
        };
        return cancelledRes;
      }
      if (!saved.saved) {
        const message = saved.error ?? '保存失败，请重试';
        emitProgress('error', totalBytes, totalBytes, undefined, message);
        const failRes: ArtifactDownloadResult = { ok: false, downloadId: downloadId, fileName: fileName, bytes: totalBytes, error: message };
        return failRes;
      }
      const savedPath = String(saved.uri ?? '').trim() || String(saved.fileName ?? fileName);
      emitProgress('done', totalBytes, totalBytes, savedPath);
      const out: ArtifactDownloadResult = {
        ok: true,
        saved: true,
        downloadId: downloadId,
        fileName: saved.fileName ?? fileName,
        savedPath: savedPath,
        bytes: totalBytes,
      };
      return out;
    } catch (err) {
      const message = String((err as Error)?.message ?? '下载失败，请重试');
      emitProgress('error', 0, 0, undefined, message);
      const failed: ArtifactDownloadResult = { ok: false, downloadId: downloadId, fileName: fileName, error: message };
      return failed;
    }
  };

  const openArtifact = async (
    frame: BridgeFrameContext,
    input: OpenArtifactInput,
    options?: OpenArtifactOptions,
  ): Promise<ArtifactOpenResult> => {
    assertTrustedMainFrame(frame);
    const openOpts: OpenArtifactOptions = {
      abilityContext: options?.abilityContext ?? deps?.abilityContext,
      openImpl: options?.openImpl ?? deps?.openArtifactImpl,
    };
    return await openArtifactUri(
      String(input?.uri ?? ''),
      String(input?.fileName ?? ''),
      String(input?.mimeType ?? ''),
      openOpts,
    );
  };

  const shareArtifact = async (
    frame: BridgeFrameContext,
    consoleId: string,
    input: ArtifactActionInput,
    options?: ShareArtifactOptions,
  ): Promise<ArtifactShareResult> => {
    assertTrustedMainFrame(frame);
    const clean = validateArtifactActionInput(input);
    const cleanId = String(consoleId ?? '').trim();
    if (!cleanId || !deps?.tunnelClient) {
      const unavailable: ArtifactShareResult = { ok: false, shared: false, error: '控制台未连接' };
      return unavailable;
    }
    const fileName = sanitizeShareFileName(clean.path.split('/').pop() ?? 'artifact.bin');
    const mime = artifactMimeForPath(clean.path) || 'application/octet-stream';
    try {
      const fetched = await fetchArtifactBytesForConsole(cleanId, clean);
      if (!fetched.ok || !fetched.bytes) {
        const failShare: ArtifactShareResult = { ok: false, shared: false, fileName: fileName, error: fetched.error ?? '分享失败，请重试' };
        return failShare;
      }
      const shareOpts: ShareArtifactOptions = {
        abilityContext: options?.abilityContext ?? deps.abilityContext,
        shareImpl: options?.shareImpl,
      };
      return await shareArtifactBytes(fileName, fetched.bytes, mime, shareOpts);
    } catch (err) {
      const failed: ArtifactShareResult = {
        ok: false,
        shared: false,
        fileName: fileName,
        error: String((err as Error)?.message ?? '分享失败，请重试'),
      };
      return failed;
    }
  };

  const triggerHaptic = async (
    frame: BridgeFrameContext,
    pattern: HapticPattern,
    api?: VibratorApiLike,
  ): Promise<HapticResult> => {
    assertTrustedMainFrame(frame);
    return triggerHapticFeedback(pattern, api);
  };

  const invoke = async (
    frame: BridgeFrameContext,
    method: string,
    params?: NativeBridgeInvokeParams,
  ): Promise<NativeBridgeInvokeResult> => {
    assertTrustedMainFrame(frame);
    const emptyArgs: NativeBridgeInvokeParams = {};
    const args: NativeBridgeInvokeParams = params ?? emptyArgs;

    switch (method) {
      case 'authenticateBiometric':
        return authenticateBiometric(frame);
      case 'authenticateOperationBiometric': {
        const opReq: OperationAuthRequest = {
          action: args.action === 'dag-cancel' ? 'dag-cancel' : 'approve-plan',
          targetId: String(args.targetId ?? ''),
          consoleId: args.consoleId,
          label: args.label,
        };
        return authenticateOperationBiometric(frame, opReq);
      }
      case 'storeConsoleCredential':
        return storeConsoleCredential(frame, String(args.consoleId ?? ''), String(args.deviceToken ?? ''));
      case 'readConsoleCredential':
        return readConsoleCredential(frame, String(args.consoleId ?? ''));
      case 'storeConsoleCatalog':
        return storeConsoleCatalog(frame, Array.isArray(args.consoles) ? args.consoles : []);
      case 'readConsoleCatalog':
        return readConsoleCatalog(frame);
      case 'revokeConsoleCredential':
        return revokeConsoleCredential(frame, String(args.consoleId ?? ''));
      case 'registerPushToken':
        return registerPushToken(frame, String(args.consoleId ?? ''), args.pushToken);
      case 'getNotificationPermission':
        return getNotificationPermission(frame);
      case 'requestNotificationPermission':
        return requestNotificationPermission(frame);
      case 'scanQrCode':
        return scanQrCode(frame);
      case 'pickQrFromGallery':
        return pickQrFromGallery(frame);
      case 'pairWifiSixDigit': {
        const wifiInput: WifiPairInput = {
          host: String(args.host ?? '255.255.255.255'),
          tcpPort: Number(args.tcpPort ?? 0),
          pairCode: String(args.pairCode ?? ''),
          deviceName: String(args.deviceName ?? 'HUAWEI Pura X Max'),
        };
        return pairWifiSixDigit(frame, wifiInput);
      }
      case 'checkHarmonyUpdate':
        return checkHarmonyUpdate(frame, String(args.consoleId ?? ''), args.currentVersion);
      case 'readArtifactPreview':
        return readArtifactPreview(frame, String(args.consoleId ?? ''), {
          sessionId: String(args.sessionId ?? ''),
          path: String(args.path ?? ''),
        });
      case 'downloadArtifact':
        return downloadArtifact(frame, String(args.consoleId ?? ''), {
          sessionId: String(args.sessionId ?? ''),
          path: String(args.path ?? ''),
        });
      case 'openArtifact':
        return openArtifact(frame, {
          uri: String(args.uri ?? ''),
          fileName: String(args.fileName ?? ''),
          mimeType: String(args.mimeType ?? ''),
        });
      case 'shareArtifact':
        return shareArtifact(frame, String(args.consoleId ?? ''), {
          sessionId: String(args.sessionId ?? ''),
          path: String(args.path ?? ''),
        });
      case 'triggerHaptic':
        return triggerHaptic(frame, args.pattern === 'error' ? 'error' : 'success');
      case 'getDevicePreferences':
        return getDevicePreferences(frame);
      case 'setDevicePreferences':
        return setDevicePreferences(frame, args);
      default:
        throw new Error(`UNKNOWN_BRIDGE_METHOD: ${method}`);
    }
  };

  const bridge: NativeCapabilitiesBridge = {
    isTrustedMainFrame: isTrustedMainFrame,
    assertTrustedMainFrame: assertTrustedMainFrame,
    canAccess: canAccess,
    ready: startupPrefsReady,
    getStartupLockState: getStartupLockState,
    getFontScale: getFontScale,
    getCachedDeviceToken: getCachedDeviceToken,
    hydrateConsoleCredential: hydrateConsoleCredential,
    authenticateBiometric: authenticateBiometric,
    verifySystemAuth: verifySystemAuth,
    authenticateOperationBiometric: authenticateOperationBiometric,
    storeConsoleCredential: storeConsoleCredential,
    readConsoleCredential: readConsoleCredential,
    getDeviceInstallId: getDeviceInstallId,
    storeConsoleCatalog: storeConsoleCatalog,
    readConsoleCatalog: readConsoleCatalog,
    revokeConsoleCredential: revokeConsoleCredential,
    registerPushToken: registerPushToken,
    getNotificationPermission: getNotificationPermission,
    requestNotificationPermission: requestNotificationPermission,
    scanQrCode: scanQrCode,
    pickQrFromGallery: pickQrFromGallery,
    pairWifiSixDigit: pairWifiSixDigit,
    checkHarmonyUpdate: checkHarmonyUpdate,
    readArtifactPreview: readArtifactPreview,
    downloadArtifact: downloadArtifact,
    openArtifact: openArtifact,
    shareArtifact: shareArtifact,
    triggerHaptic: triggerHaptic,
    getDevicePreferences: getDevicePreferences,
    setDevicePreferences: setDevicePreferences,
    invoke: invoke,
  };
  return bridge;
}
