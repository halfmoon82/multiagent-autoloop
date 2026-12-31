// HarmonyOS NEXT Stage 入口 Ability 与端到端运行时：
// 1) 监听 windowSizeChange 与 foldStatusChange 按 600vp 同步 outer/inner 折叠态；
// 2) 组装 HarmonyTunnelClient、ConsoleTabPool、NativeCapabilitiesBridge 与每控制台独立存储分区的 NomotoSchemeHandler；
// 3) 加载有效 ArkUI 页面路由 pages/Index，并向顶层壳 WebviewController 注册 window.nomotoHarmonyShell。
import { UIAbility } from '@kit.AbilityKit';
import type { AbilityConstant, Want, common } from '@kit.AbilityKit';
import { display } from '@kit.ArkUI';
import type { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import {
  applyHarmonyWebDebuggingAccess,
  createConsoleTabPool,
  isNativeArkWebController,
  storagePartitionForConsole,
  tryCreateNativeArkWebController,
} from './ConsoleTabPool';
import type {
  ConsoleTabPool,
  ConsoleTabPoolOptions,
  ConsoleTabState,
  OpenTabInput,
  TabSnapshotPatch,
  TaggedWebController,
  WebControllerLike,
  WebDebuggingStaticLike,
} from './ConsoleTabPool';
import { createHarmonyTunnelClient, decodeHarmonyUtf8 } from './HarmonyTunnelClient';
import type {
  BindWithCodeInput,
  HarmonyFetchFn,
  HarmonyFetchInit,
  HarmonyTunnelClient,
  HarmonyTunnelClientOptions,
  PairExchangeRequest,
  PairExchangeResult,
  PeerRouteState,
  RegisterPeerInput,
  RouteChangeEvent,
  WifiDiscoveredConsole,
  WifiPairInput,
} from './HarmonyTunnelClient';
import {
  createNativeCapabilitiesBridge,
  HARMONY_APP_VERSION,
  TRUSTED_CONSOLE_ORIGIN,
} from './NativeCapabilities';
import type {
  AbilityContextInfoLike,
  ArtifactActionInput,
  ArtifactDownloadProgressEvent,
  ArtifactDownloadResult,
  ArtifactFileOpsLike,
  ArtifactOpenResult,
  ArtifactPreviewResult,
  ArtifactShareResult,
  AssetApiLike,
  BiometricAuthResult,
  BridgeFrameContext,
  DetectBarcodeApiLike,
  DevicePreferencesState,
  DevicePreferencesUpdateResult,
  DocumentSavePickerLike,
  DownloadDirStoreLike,
  HarmonyUpdateCheckResult,
  NativeBridgeInvokeParams,
  NativeCapabilitiesBridge,
  NativeCapabilitiesDeps,
  NotificationManagerApiLike,
  NotificationPermissionState,
  OpenArtifactFn,
  OpenArtifactInput,
  PersistedConsoleMeta,
  PickerApiLike,
  PreferencesApiLike,
  PushApiLike,
  PushRegistrationPayload,
  PushRegistrationReport,
  QrDecodeResult,
  RevokeCredentialResult,
  SaveArtifactFn,
  SaveArtifactStreamFn,
  ScanBarcodeApiLike,
  UserAuthApiLike,
} from './NativeCapabilities';
import {
  createNomotoSchemeHandler,
  ensureNomotoCustomSchemeRegistered,
  registerArkWebSchemeHandler,
} from './NomotoSchemeHandler';
import type {
  ArkWebviewApiLike,
  ForwardApiInit,
  ForwardApiResponse,
  HarmonyTopbarConsole,
  HarmonyTopbarState,
  NomotoSchemeHandlerDeps,
  RegisterSchemeOptions,
} from './NomotoSchemeHandler';

export const FOLD_BREAKPOINT_VP = 600;
export const PUSH_TOKEN_SYNC_THROTTLE_MS = 30000;
export const MAIN_STAGE_PAGE_ROUTE = 'pages/Index';
export type FoldMode = 'outer' | 'inner';

export const SHELL_PROXY_METHODS: string[] = [
  'getActiveConsoleId',
  'getShellState',
  'acknowledgeAddConsole',
  'acknowledgeSettings',
  'setShellOverlayExpanded',
  'authenticateBiometric',
  'bindConsole',
  'discoverWifiConsoles',
  'pairWifiSixDigit',
  'scanQrCode',
  'pickQrFromGallery',
  'switchTab',
  'retryTab',
  'revokeConsole',
  'listDownloads',
  'downloadArtifact',
  'openArtifact',
  'shareArtifact',
  'readArtifactPreview',
  'getLatestDownloadProgress',
  'clearDownloadProgress',
  'checkHarmonyUpdate',
  'getDevicePreferences',
  'setDevicePreferences',
  'getNotificationPermission',
  'requestNotificationPermission',
];

export interface OpenConsoleWantRoute {
  kind: 'open';
  consoleId: string;
  consoleOrigin: string;
  route: string | NotificationWantRoute;
  tag: string;
}

export interface NotificationWantRoute {
  page?: string;
  cardId?: string;
  runId?: string;
  nodeId?: string;
  sessionId?: string;
  permissionId?: string;
}

export interface BindConsoleWantRoute {
  kind: 'bind';
  bindUri: string;
}

export type ActiveWantRoute = OpenConsoleWantRoute | BindConsoleWantRoute;
export type ParsedWantRoute = ActiveWantRoute | null;

export interface OpenWantInput {
  action?: string;
  uri?: string;
  parameters?: Record<string, Object>;
}

export interface HarmonyStageRuntimeOptions {
  readRawFileBytes?: (rawPath: string) => Uint8Array | null;
  abilityContext?: common.UIAbilityContext;
  contextInfo?: AbilityContextInfoLike;
  webviewApi?: ArkWebviewApiLike;
  assetApi?: AssetApiLike;
  userAuthApi?: UserAuthApiLike;
  preferencesApi?: PreferencesApiLike;
  hasSystemCredential?: () => boolean | Promise<boolean>;
  pushApi?: PushApiLike;
  notificationApi?: NotificationManagerApiLike;
  scanBarcodeApi?: ScanBarcodeApiLike;
  detectBarcodeApi?: DetectBarcodeApiLike;
  pickerApi?: PickerApiLike;
  fetchImpl?: HarmonyFetchFn;
  readStaticAsset?: (relativePath: string) => string | null;
  biometricVerify?: () => Promise<BiometricAuthResult>;
  scanBarcodeImpl?: () => Promise<string[]>;
  pickQrImpl?: () => Promise<string[]>;
  saveArtifactImpl?: SaveArtifactFn;
  saveArtifactStreamImpl?: SaveArtifactStreamFn;
  openArtifactImpl?: OpenArtifactFn;
  documentPicker?: DocumentSavePickerLike;
  downloadDirStore?: DownloadDirStoreLike;
  artifactFileOps?: ArtifactFileOpsLike;
  onDownloadProgress?: (event: ArtifactDownloadProgressEvent) => void;
  pairExchangeImpl?: (req: PairExchangeRequest) => Promise<PairExchangeResult>;
  maxHotInstances?: number;
  webDebugging?: boolean;
  pushTokenThrottleMs?: number;
}

export interface ShellOverlayResult {
  ok: boolean;
  shellOverlayExpanded: boolean;
}

export interface ShellTabSummary {
  consoleId: string;
  title: string;
  origin: string;
  partition: string;
  consoleUrl: string;
  hot: boolean;
  offline: boolean;
  offlineReason: string;
  routeState: PeerRouteState;
}

export interface PushSyncSummary {
  consoleId: string;
  ok: boolean;
  harmonyPushConfigured: boolean | null;
  reason: string;
  updatedAt: number;
}

export interface ShellStateSnapshot {
  foldMode: FoldMode;
  unlocked: boolean;
  startupReady: boolean;
  startupLockEnabled: boolean;
  startupGuideNeeded: boolean;
  fontScale: number;
  activeConsoleId: string | null;
  pendingBindUri: string;
  pendingAddConsole: boolean;
  pendingSettings: boolean;
  shellOverlayExpanded: boolean;
  shellHeight: number | string;
  downloadProgress: ArtifactDownloadProgressEvent | null;
  tabs: ShellTabSummary[];
  pushSync?: PushSyncSummary[];
}

export interface ShellBindInput {
  bindCode: string;
  deviceName?: string;
  consoleName?: string;
  fallbackOrigin?: string;
}

export interface ShellBindResult {
  ok: boolean;
  consoleId: string;
  title: string;
  partition: string;
  routeState: PeerRouteState;
}

export interface ShellWifiPairResult {
  ok: boolean;
  consoleId: string;
  partition: string;
  routeState: PeerRouteState;
}

export interface ShellRetryResult {
  ok: boolean;
  status: number;
}

export interface ListDownloadsOptions {
  includeFiles?: boolean;
}

export interface ArtifactDownloadEntry {
  name?: string;
  path?: string;
  kind?: string;
  size?: number;
}

export interface ConsoleDownloadsResult {
  files?: ArtifactDownloadEntry[];
  artifacts?: ArtifactDownloadEntry[];
}

export interface HarmonyShellBridge {
  getActiveConsoleId: () => string;
  acknowledgeAddConsole: () => void;
  acknowledgeSettings: () => void;
  setShellOverlayExpanded: (expanded: boolean) => ShellOverlayResult;
  getShellState: () => ShellStateSnapshot;
  authenticateBiometric: () => Promise<BiometricAuthResult>;
  bindConsole: (input: ShellBindInput) => Promise<ShellBindResult>;
  discoverWifiConsoles: () => Promise<WifiDiscoveredConsole>;
  pairWifiSixDigit: (input: WifiPairInput) => Promise<ShellWifiPairResult>;
  scanQrCode: () => Promise<QrDecodeResult>;
  pickQrFromGallery: () => Promise<QrDecodeResult>;
  switchTab: (consoleId: string) => ConsoleTabState;
  retryTab: (consoleId: string) => Promise<ShellRetryResult>;
  revokeConsole: (consoleId: string) => Promise<RevokeCredentialResult>;
  listDownloads: (consoleId: string, opts?: ListDownloadsOptions) => Promise<ConsoleDownloadsResult>;
  downloadArtifact: (consoleId: string, input: ArtifactActionInput) => Promise<ArtifactDownloadResult>;
  openArtifact: (input: OpenArtifactInput) => Promise<ArtifactOpenResult>;
  shareArtifact: (consoleId: string, input: ArtifactActionInput) => Promise<ArtifactShareResult>;
  readArtifactPreview: (consoleId: string, input: ArtifactActionInput) => Promise<ArtifactPreviewResult>;
  getLatestDownloadProgress: () => ArtifactDownloadProgressEvent | null;
  clearDownloadProgress: () => void;
  checkHarmonyUpdate: (consoleId: string, currentVersion?: string) => Promise<HarmonyUpdateCheckResult>;
  getDevicePreferences: () => Promise<DevicePreferencesState>;
  setDevicePreferences: (prefs: NativeBridgeInvokeParams) => Promise<DevicePreferencesUpdateResult>;
  getNotificationPermission: () => Promise<NotificationPermissionState>;
  requestNotificationPermission: () => Promise<NotificationPermissionState>;
}

export interface HarmonyStageRuntime {
  getShellWebController: () => WebControllerLike;
  getShellBridge: () => HarmonyShellBridge;
  getTabPool: () => ConsoleTabPool;
  getTunnelClient: () => HarmonyTunnelClient;
  getNativeBridge: () => NativeCapabilitiesBridge;
  getShellBarHeightVp: () => number | string;
  getLatestDownloadProgress: () => ArtifactDownloadProgressEvent | null;
  clearDownloadProgress: () => void;
  attachConsoleWebController: (consoleId: string, controller: WebControllerLike | null) => void;
  subscribeState: (listener: () => void) => () => void;
  attachShellWebController: (controller?: WebControllerLike) => void;
  syncFoldMode: (mode: FoldMode) => FoldMode;
  handleWantRoute: (route: ActiveWantRoute) => void;
  isWebDebuggingEnabled: () => boolean;
}

export function computeFoldMode(widthVp: number): FoldMode {
  return Number(widthVp) < FOLD_BREAKPOINT_VP ? 'outer' : 'inner';
}

export function pxToVp(widthPx: number, densityPixels: number): number {
  const density = Number(densityPixels) > 0 ? Number(densityPixels) : 1;
  return Number(widthPx) / density;
}

function readWantParamString(params: Record<string, Object> | undefined, key: string, fallback: string): string {
  if (!params) return fallback;
  const val: Object | undefined = params[key];
  if (val === undefined || val === null) return fallback;
  return String(val);
}

function readNotificationWantRoute(params: Record<string, Object> | undefined): string | NotificationWantRoute {
  if (!params) return '#overview';
  if (typeof params.route === 'string') return params.route;
  const source = params.route && typeof params.route === 'object' ? params.route as Record<string, Object> : params;
  const route: NotificationWantRoute = {};
  const keys: string[] = ['page', 'cardId', 'runId', 'nodeId', 'sessionId', 'permissionId'];
  const fields: Record<string, string> = {};
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const value = source[key] ?? params[key];
    if (typeof value === 'string' || typeof value === 'number') fields[key] = String(value);
  }
  if (Object.keys(fields).length === 0) return '#overview';
  route.page = fields.page || (fields.cardId ? 'todos' : (fields.sessionId || fields.permissionId ? 'sessions' : 'node-delivery'));
  if (fields.cardId) route.cardId = fields.cardId;
  if (fields.runId) route.runId = fields.runId;
  if (fields.nodeId) route.nodeId = fields.nodeId;
  if (fields.sessionId) route.sessionId = fields.sessionId;
  if (fields.permissionId) route.permissionId = fields.permissionId;
  return route;
}

export function parseOpenWant(want: OpenWantInput | null | undefined): ParsedWantRoute {
  if (!want || typeof want !== 'object') return null;
  if (want.action === 'autoloop.intent.OPEN') {
    const rawParams = want.parameters;
    const openRoute: OpenConsoleWantRoute = {
      kind: 'open',
      consoleId: readWantParamString(rawParams, 'consoleId', ''),
      consoleOrigin: readWantParamString(rawParams, 'consoleOrigin', ''),
      route: readNotificationWantRoute(rawParams),
      tag: readWantParamString(rawParams, 'tag', ''),
    };
    return openRoute;
  }
  const uri = typeof want.uri === 'string' ? want.uri.trim() : '';
  if (uri.startsWith('autoloop://bind')) {
    const bindRoute: BindConsoleWantRoute = { kind: 'bind', bindUri: uri };
    return bindRoute;
  }
  return null;
}

function supportsSchemeBinding(ctrl: WebControllerLike | null | undefined): boolean {
  if (!ctrl || typeof ctrl !== 'object') return false;
  if (isNativeArkWebController(ctrl)) return true;
  const tagged = ctrl as TaggedWebController;
  return typeof tagged.setWebSchemeHandler === 'function' || typeof tagged.onInterceptRequest === 'function';
}

function executeControllerJs(ctrl: WebControllerLike | null | undefined, script: string): void {
  if (!ctrl || typeof ctrl !== 'object') return;
  if (isNativeArkWebController(ctrl)) {
    const nativeCtrl = ctrl as webview.WebviewController;
    void nativeCtrl.runJavaScript(script);
    return;
  }
  const tagged = ctrl as TaggedWebController;
  if (typeof tagged.runJavaScript === 'function') {
    void tagged.runJavaScript(script);
  }
}

export function createHarmonyStageRuntime(options?: HarmonyStageRuntimeOptions): HarmonyStageRuntime {
  const mainFrame: BridgeFrameContext = { isMainFrame: true, origin: TRUSTED_CONSOLE_ORIGIN };
  const injectedWebviewApi = options?.webviewApi;
  const webDebuggingActive = applyHarmonyWebDebuggingAccess(
    injectedWebviewApi ? (injectedWebviewApi as WebDebuggingStaticLike) : webview.WebviewController,
    options?.webDebugging === true,
  );
  ensureNomotoCustomSchemeRegistered(injectedWebviewApi);

  const createRawWebController = (): WebControllerLike => {
    if (injectedWebviewApi && typeof injectedWebviewApi.createWebController === 'function') {
      return injectedWebviewApi.createWebController();
    }
    return tryCreateNativeArkWebController();
  };

  let pendingBindUri = '';
  let pendingAddConsole = false;
  let pendingSettings = false;
  let shellOverlayExpanded = false;
  let latestDownloadProgress: ArtifactDownloadProgressEvent | null = null;
  let catalogHydrated = false;
  const stateListeners = new Set<() => void>();
  const shellWebController: WebControllerLike = createRawWebController();

  const emitStateChange = (): void => {
    stateListeners.forEach((fn: () => void) => {
      try { fn(); } catch { /* ignore listener error */ }
    });
  };

  // 先声明引用槽以便 tunnelClient / tabPool / nativeBridge 双向联动
  let tabPoolRef: ConsoleTabPool | null = null;
  // 离线计时统一（PRD R1）：路由连续约 15 秒离线才标记标签离线并弹横幅；任何一次成功立即清除。
  const offlineGraceMs: number = 15000;
  const offlineSince: Map<string, number> = new Map<string, number>();
  const offlineTimers: Map<string, number> = new Map<string, number>();
  const clearOfflineGrace = (consoleId: string): void => {
    offlineSince.delete(consoleId);
    const timer: number | undefined = offlineTimers.get(consoleId);
    if (timer !== undefined) { clearTimeout(timer); offlineTimers.delete(consoleId); }
  };
  const markOfflineAfterGrace = (consoleId: string, reason: string): void => {
    if (!offlineSince.has(consoleId)) offlineSince.set(consoleId, Date.now());
    const since: number = offlineSince.get(consoleId) as number;
    const remaining: number = offlineGraceMs - (Date.now() - since);
    if (remaining <= 0) {
      if (tabPoolRef) tabPoolRef.setTabOffline(consoleId, reason);
      return;
    }
    if (offlineTimers.has(consoleId)) return;
    const timer: number = setTimeout((): void => {
      offlineTimers.delete(consoleId);
      if (!offlineSince.has(consoleId)) return;
      if (tabPoolRef) tabPoolRef.setTabOffline(consoleId, reason);
      emitStateChange();
    }, remaining);
    offlineTimers.set(consoleId, timer);
  };

  const tunnelOpts: HarmonyTunnelClientOptions = {
    getDeviceInstallId: (): Promise<string> => nativeBridge.getDeviceInstallId(),
    fetchImpl: options?.fetchImpl,
    pairExchangeImpl: options?.pairExchangeImpl,
    onRouteChange: (ev: RouteChangeEvent): void => {
      if (tabPoolRef) {
        if (ev.state === 'offline') markOfflineAfterGrace(ev.consoleId, '目标电脑控制台当前离线');
        else { clearOfflineGrace(ev.consoleId); tabPoolRef.clearTabOffline(ev.consoleId); }
      }
      emitStateChange();
    },
    onRevoked: (consoleId: string): void => {
      if (tabPoolRef) {
        tabPoolRef.revokeTab(consoleId);
      }
      emitStateChange();
    },
  };
  const tunnelClient = createHarmonyTunnelClient(tunnelOpts);

  const nativeDeps = new NativeDepsHolder();
  nativeDeps.context = options?.contextInfo;
  nativeDeps.abilityContext = options?.abilityContext;
  nativeDeps.tunnelClient = tunnelClient;
  nativeDeps.userAuthApi = options?.userAuthApi;
  nativeDeps.preferencesApi = options?.preferencesApi;
  nativeDeps.hasSystemCredential = options?.hasSystemCredential;
  nativeDeps.assetApi = options?.assetApi;
  nativeDeps.pushApi = options?.pushApi;
  nativeDeps.notificationApi = options?.notificationApi;
  nativeDeps.scanBarcodeApi = options?.scanBarcodeApi;
  nativeDeps.detectBarcodeApi = options?.detectBarcodeApi;
  nativeDeps.pickerApi = options?.pickerApi;
  nativeDeps.biometricVerify = options?.biometricVerify;
  nativeDeps.scanBarcodeImpl = options?.scanBarcodeImpl;
  nativeDeps.pickQrImpl = options?.pickQrImpl;
  nativeDeps.saveArtifactImpl = options?.saveArtifactImpl;
  nativeDeps.saveArtifactStreamImpl = options?.saveArtifactStreamImpl;
  nativeDeps.openArtifactImpl = options?.openArtifactImpl;
  nativeDeps.documentPicker = options?.documentPicker;
  nativeDeps.downloadDirStore = options?.downloadDirStore;
  nativeDeps.artifactFileOps = options?.artifactFileOps;
  nativeDeps.onDownloadProgress = (event: ArtifactDownloadProgressEvent): void => {
    latestDownloadProgress = event;
    if (options?.onDownloadProgress) {
      try { options.onDownloadProgress(event); } catch { /* ignore listener error */ }
    }
    notifyShellJs(`window.dispatchEvent(new CustomEvent('nomoto:download-progress',{detail:${JSON.stringify(event)}}));`);
    emitStateChange();
  };
  const nativeBridge = createNativeCapabilitiesBridge(nativeDeps);

  const readBundledConsoleAsset = (relativePath: string): string | null => {
    if (options?.readStaticAsset) return options.readStaticAsset(relativePath);
    if (!options?.readRawFileBytes) return null;
    const bytes = options.readRawFileBytes(`console/${relativePath}`);
    if (!bytes) return null;
    return decodeHarmonyUtf8(bytes);
  };

  const attachConsoleWebController = (consoleId: string, controller: WebControllerLike | null): void => {
    if (!controller) return;
    const partition = storagePartitionForConsole(consoleId);
    if (!isNativeArkWebController(controller)) {
      const tagged = controller as TaggedWebController;
      tagged.__nomotoPartition = partition;
      tagged.__nomotoConsoleId = consoleId;
    }
    if (!supportsSchemeBinding(controller)) return;

    const schemeDeps: NomotoSchemeHandlerDeps = {
      consoleId: consoleId,
      storagePartition: partition,
      getFoldMode: (): FoldMode => tabPool.getFoldMode(),
      canAccess: (): boolean => nativeBridge.canAccess(),
      getDeviceToken: (id: string): string | null => nativeBridge.getCachedDeviceToken(id),
      getActiveConsoleId: (): string => tabPool.getActiveConsoleId() ?? '',
      getTopbarState: async (): Promise<HarmonyTopbarState> => {
        const notification = await nativeBridge.getNotificationPermission(mainFrame);
        const prefs = await nativeBridge.getDevicePreferences(mainFrame);
        const tabs: HarmonyTopbarConsole[] = tabPool.listTabs().map((tab: ConsoleTabState): HarmonyTopbarConsole => {
          return { consoleId: tab.consoleId, title: tab.title };
        });
        const state: HarmonyTopbarState = {
          activeConsoleId: tabPool.getActiveConsoleId() ?? '',
          tabs: tabs,
          routeState: tunnelClient.getPeer(consoleId)?.routeState ?? '',
          offline: tabPool.getTabState(consoleId)?.offline ?? false,
          notificationEnabled: notification.ok ? notification.enabled : null,
          fontScale: prefs.fontScale,
        };
        return state;
      },
      performTopbarAction: async (action: string, target: string): Promise<boolean> => {
        if (!nativeBridge.canAccess() || tabPool.getActiveConsoleId() !== consoleId) return false;
        if (action === 'switch-console') {
          if (!tabPool.getTabState(target) || !tunnelClient.getPeer(target)) return false;
          shellBridge.switchTab(target);
          return true;
        }
        if (action === 'notification') {
          const permission = await nativeBridge.requestNotificationPermission(mainFrame);
          return permission.ok;
        }
        if (action === 'add-console') {
          pendingAddConsole = true;
          shellOverlayExpanded = true;
          emitStateChange();
          return true;
        }
        if (action === 'settings') {
          pendingSettings = true;
          shellOverlayExpanded = true;
          emitStateChange();
          return true;
        }
        if (action !== 'downloads') return false;
        notifyShellJs(`window.dispatchEvent(new CustomEvent('nomoto:topbar-action',{detail:${JSON.stringify(action)}}));`);
        return true;
      },
      readStaticAsset: readBundledConsoleAsset,
      forwardApi: async (targetPathWithQuery: string, init: ForwardApiInit): Promise<ForwardApiResponse> => {
        const fetchInit: HarmonyFetchInit = {
          method: init.method,
          headers: init.headers,
          body: init.body ?? null,
        };
        const res = await tunnelClient.fetchForConsole(consoleId, targetPathWithQuery, fetchInit);
        const respHeaders: Record<string, string> = {};
        if (res.headers && typeof res.headers.forEach === 'function') {
          res.headers.forEach((v: string, k: string) => {
            respHeaders[k] = v;
          });
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        const contentType = respHeaders['content-type'] ?? '';
        const isText = !contentType || /^(?:text\/|application\/(?:json|javascript)|image\/svg\+xml)/i.test(contentType);
        const fwdRes: ForwardApiResponse = {
          status: res.status,
          headers: respHeaders,
          body: isText ? decodeHarmonyUtf8(bytes) : '',
          bodyBytes: bytes,
        };
        return fwdRes;
      },
    };
    const handler = createNomotoSchemeHandler(schemeDeps);
    const regOpts: RegisterSchemeOptions = {
      partition: partition,
      webviewApi: injectedWebviewApi,
    };
    registerArkWebSchemeHandler(controller, handler, regOpts);
  };

  const poolOpts: ConsoleTabPoolOptions = {
    maxHotInstances: options?.maxHotInstances,
    createWebController: (_cid: string, _part: string): WebControllerLike => createRawWebController(),
    onAttachController: (consoleId: string, _partition: string, ctrl: WebControllerLike): void => {
      // 真机实测：原生 WebviewController 在 Web 组件挂载前调用 setWebSchemeHandler 会抛
      // "The WebviewController must be associated with a Web component"，导致绑定后打开控制台整体失败。
      // 这里提前尝试，失败就吞掉；真正生效的是 Index 页 Web 组件 onControllerAttached 里的那次注册。
      try {
        attachConsoleWebController(consoleId, ctrl);
      } catch (err) {
        if (!isNativeArkWebController(ctrl)) throw err as Error;
      }
    },
  };
  const tabPool = createConsoleTabPool(poolOpts);
  tabPoolRef = tabPool;

  // 解锁或切换/激活标签时为已绑定控制台补注册 PushKit 令牌：按控制台节流、并发去重、失败静默，绝不阻塞主流程。
  const pushTokenThrottleMs = options?.pushTokenThrottleMs ?? PUSH_TOKEN_SYNC_THROTTLE_MS;
  const lastPushSyncAt = new Map<string, number>();
  const pushSyncResults = new Map<string, PushSyncSummary>();
  const recordPushSync = (consoleId: string, ok: boolean, configured: boolean | null, reason: string): void => {
    pushSyncResults.set(consoleId, { consoleId: consoleId, ok: ok, harmonyPushConfigured: configured, reason: reason, updatedAt: Date.now() });
  };
  const pushSyncInFlight = new Set<string>();
  const ensurePushTokenRegistered = async (consoleId: string, force: boolean): Promise<void> => {
    const cid = String(consoleId ?? '').trim();
    if (!cid || !nativeBridge.canAccess() || !nativeBridge.getCachedDeviceToken(cid)) { recordPushSync(cid, false, null, 'missing-credential'); return; }
    const peer = tunnelClient.getPeer(cid);
    if (!peer || peer.revoked || !peer.deviceToken) { recordPushSync(cid, false, null, 'peer-unavailable'); return; }
    const now = Date.now();
    const lastAt = lastPushSyncAt.get(cid) ?? 0;
    if (!force && pushTokenThrottleMs > 0 && now - lastAt < pushTokenThrottleMs) return;
    if (pushSyncInFlight.has(cid)) return;
    lastPushSyncAt.set(cid, now);
    pushSyncInFlight.add(cid);
    try {
      const report = await nativeBridge.registerPushToken(mainFrame, cid);
      recordPushSync(cid, report.ok, report.harmonyPushConfigured ?? null, report.ok ? 'ok' : 'upstream-rejected');
    } catch {
      recordPushSync(cid, false, null, 'transport-error');
      // 未签发 PushKit 令牌或控制台暂不可达时静默，下个节流窗口再补注册
    } finally {
      pushSyncInFlight.delete(cid);
    }
  };
  const syncPushTokenInBackground = (consoleId: string, force = false): void => {
    void ensurePushTokenRegistered(consoleId, force).catch(() => {});
  };
  const syncAllBoundPushTokens = (): void => {
    const allTabs = tabPool.listTabs();
    for (let i = 0; i < allTabs.length; i += 1) {
      syncPushTokenInBackground(allTabs[i].consoleId);
    }
  };

  const persistConsoleCatalog = async (): Promise<void> => {
    const items: PersistedConsoleMeta[] = tabPool.listTabs().map((t: ConsoleTabState): PersistedConsoleMeta => {
      const peer = tunnelClient.getPeer(t.consoleId);
      const item: PersistedConsoleMeta = {
        consoleId: t.consoleId,
        title: t.title,
        peerId: peer?.peerId ?? '',
        origin: peer?.origin || t.origin,
        lanOrigin: peer?.lanOrigin ?? '',
        vpnRoute: peer?.vpnRoute ?? '',
        hostPubKeyFp: peer?.hostPubKeyFp ?? '',
      };
      return item;
    });
    try {
      await nativeBridge.storeConsoleCatalog(mainFrame, items);
    } catch {
      // 未挂载硬件 AssetStore 时忽略目录落盘
    }
  };

  const restorePersistedConsoles = async (): Promise<void> => {
    if (catalogHydrated || !nativeBridge.canAccess()) return;
    catalogHydrated = true;
    try {
      const rawList = await nativeBridge.readConsoleCatalog(mainFrame);
      if (!Array.isArray(rawList)) return;
      for (let i = 0; i < rawList.length; i += 1) {
        const item = rawList[i];
        const cid = String(item?.consoleId ?? '').trim();
        if (!cid) continue;
        const token = await nativeBridge.hydrateConsoleCredential(cid);
        if (!token) continue;
        const peerMeta: RegisterPeerInput = {
          consoleId: cid,
          peerId: String(item.peerId ?? ''),
          origin: String(item.origin ?? ''),
          lanOrigin: String(item.lanOrigin ?? ''),
          vpnRoute: String(item.vpnRoute ?? ''),
          hostPubKeyFp: String(item.hostPubKeyFp ?? ''),
          deviceToken: token,
        };
        tunnelClient.registerPeer(peerMeta);
        const tabInput: OpenTabInput = {
          consoleId: cid,
          title: String(item.title || cid),
          origin: String(item.origin ?? ''),
        };
        tabPool.openOrActivateTab(tabInput);
      }
      emitStateChange();
    } catch {
      // 无已保存目录时保持空池待绑
    }
  };

  const getShellBarHeightVp = (): number | string => {
    if (!nativeBridge.canAccess() || shellOverlayExpanded) return '100%';
    const activeId = tabPool.getActiveConsoleId();
    if (!activeId) return '100%';
    const activeTab = tabPool.getTabState(activeId);
    if (!activeTab) return '100%';
    return activeTab.offline ? 82 : 0;
  };

  const notifyShellJs = (code: string): void => {
    executeControllerJs(shellWebController, code);
  };

  const isStartupGuideNeeded = (): boolean => {
    const ls = nativeBridge.getStartupLockState();
    return !ls.enabled && ls.promptedVersion !== HARMONY_APP_VERSION;
  };

  const shellBridge: HarmonyShellBridge = {
    getActiveConsoleId: (): string => tabPool.getActiveConsoleId() ?? '',
    acknowledgeAddConsole: (): void => { pendingAddConsole = false; },
    acknowledgeSettings: (): void => { pendingSettings = false; },

    setShellOverlayExpanded: (expanded: boolean): ShellOverlayResult => {
      const next = nativeBridge.canAccess() && !isStartupGuideNeeded() ? Boolean(expanded) : false;
      if (shellOverlayExpanded !== next) {
        shellOverlayExpanded = next;
        emitStateChange();
      }
      const res: ShellOverlayResult = { ok: true, shellOverlayExpanded: shellOverlayExpanded };
      return res;
    },

    getShellState: (): ShellStateSnapshot => {
      const summaries: ShellTabSummary[] = tabPool.listTabs().map((t: ConsoleTabState): ShellTabSummary => {
        const peer = tunnelClient.getPeer(t.consoleId);
        const routeState: PeerRouteState = peer ? peer.routeState : 'offline';
        const row: ShellTabSummary = {
          consoleId: t.consoleId,
          title: t.title,
          origin: t.origin,
          partition: t.partition,
          consoleUrl: t.consoleUrl,
          hot: t.hot,
          offline: t.offline,
          offlineReason: t.offlineReason,
          routeState: routeState,
        };
        return row;
      });
      const pushSyncList: PushSyncSummary[] = [];
      pushSyncResults.forEach(item => pushSyncList.push(item));
      const ls = nativeBridge.getStartupLockState();
      const snap: ShellStateSnapshot = {
        foldMode: tabPool.getFoldMode(),
        unlocked: nativeBridge.canAccess(),
        startupReady: ls.ready,
        startupLockEnabled: ls.enabled,
        startupGuideNeeded: isStartupGuideNeeded(),
        fontScale: ls.fontScale,
        activeConsoleId: tabPool.getActiveConsoleId(),
        pendingBindUri: pendingBindUri,
        pendingAddConsole: pendingAddConsole,
        pendingSettings: pendingSettings,
        shellOverlayExpanded: shellOverlayExpanded,
        shellHeight: getShellBarHeightVp(),
        downloadProgress: latestDownloadProgress,
        tabs: summaries,
        pushSync: pushSyncList,
      };
      return snap;
    },

    authenticateBiometric: async (): Promise<BiometricAuthResult> => {
      const res = await nativeBridge.authenticateBiometric(mainFrame);
      if (res.ok) {
        await restorePersistedConsoles();
        syncAllBoundPushTokens();
      }
      emitStateChange();
      return res;
    },

    bindConsole: async (input: ShellBindInput): Promise<ShellBindResult> => {
      const bindInput: BindWithCodeInput = {
        bindCode: String(input?.bindCode ?? ''),
        deviceName: input?.deviceName,
        consoleName: input?.consoleName,
        fallbackOrigin: input?.fallbackOrigin,
      };
      const bound = await tunnelClient.bindWithCode(bindInput);
      await nativeBridge.storeConsoleCredential(mainFrame, bound.consoleId, bound.deviceToken);
      const openInput: OpenTabInput = {
        consoleId: bound.consoleId,
        title: bound.title,
        origin: bound.peer.origin,
      };
      const tab = tabPool.openOrActivateTab(openInput);
      pendingBindUri = '';
      shellOverlayExpanded = false;
      await persistConsoleCatalog();
      emitStateChange();
      await ensurePushTokenRegistered(bound.consoleId, true);
      const out: ShellBindResult = {
        ok: true,
        consoleId: bound.consoleId,
        title: bound.title,
        partition: tab.partition,
        routeState: bound.peer.routeState,
      };
      return out;
    },

    discoverWifiConsoles: async (): Promise<WifiDiscoveredConsole> => tunnelClient.discoverLanConsole(),

    pairWifiSixDigit: async (input: WifiPairInput): Promise<ShellWifiPairResult> => {
      const pairReq: WifiPairInput = {
        pairCode: input?.pairCode ?? '',
        deviceName: input?.deviceName,
        host: input?.host,
        tcpPort: input?.tcpPort,
        consoleName: input?.consoleName,
      };
      const paired = await nativeBridge.pairWifiSixDigit(mainFrame, pairReq);
      await nativeBridge.storeConsoleCredential(mainFrame, paired.consoleId, paired.deviceToken);
      const openInput: OpenTabInput = {
        consoleId: paired.consoleId,
        title: String(input?.consoleName ?? '').trim() || paired.consoleId,
        origin: paired.origin,
      };
      const tab = tabPool.openOrActivateTab(openInput);
      shellOverlayExpanded = false;
      await persistConsoleCatalog();
      emitStateChange();
      await ensurePushTokenRegistered(paired.consoleId, true);
      const out: ShellWifiPairResult = {
        ok: true,
        consoleId: paired.consoleId,
        partition: tab.partition,
        routeState: paired.routeState,
      };
      return out;
    },

    scanQrCode: async (): Promise<QrDecodeResult> => nativeBridge.scanQrCode(mainFrame),

    pickQrFromGallery: async (): Promise<QrDecodeResult> => nativeBridge.pickQrFromGallery(mainFrame),

    switchTab: (consoleId: string): ConsoleTabState => {
      shellOverlayExpanded = false;
      const openInput: OpenTabInput = { consoleId: consoleId };
      const tab = tabPool.openOrActivateTab(openInput);
      syncPushTokenInBackground(consoleId);
      emitStateChange();
      return tab;
    },

    retryTab: async (consoleId: string): Promise<ShellRetryResult> => {
      const res = await tunnelClient.fetchForConsole(consoleId, '/api/mobile/api/state');
      if (res.ok) { clearOfflineGrace(consoleId); tabPool.clearTabOffline(consoleId); }
      else markOfflineAfterGrace(consoleId, '目标电脑控制台当前离线');
      emitStateChange();
      const out: ShellRetryResult = { ok: res.ok, status: res.status };
      return out;
    },

    revokeConsole: async (consoleId: string): Promise<RevokeCredentialResult> => {
      const startedAt = Date.now();
      const auth = await nativeBridge.verifySystemAuth(mainFrame, '解绑控制台验证');
      if (!auth.ok) {
        const denied: RevokeCredentialResult = { ok: false, error: '未完成验证，未解绑', elapsedMs: Math.max(0, Date.now() - startedAt), abortedStreams: 0 };
        notifyShellJs("var s=document.getElementById('bind-status');if(s)s.textContent='未完成验证，未解绑';");
        emitStateChange();
        return denied;
      }
      const res = await nativeBridge.revokeConsoleCredential(mainFrame, consoleId);
      tabPool.revokeTab(consoleId);
      await persistConsoleCatalog();
      emitStateChange();
      return res;
    },

    listDownloads: async (consoleId: string, opts?: ListDownloadsOptions): Promise<ConsoleDownloadsResult> => {
      const query = opts?.includeFiles !== false ? '?includeFiles=1' : '';
      const res = await tunnelClient.fetchForConsole(consoleId, `/api/mobile/artifacts${query}`);
      const raw = await res.text();
      return JSON.parse(raw) as ConsoleDownloadsResult;
    },

    downloadArtifact: async (consoleId: string, input: ArtifactActionInput): Promise<ArtifactDownloadResult> => {
      return nativeBridge.downloadArtifact(mainFrame, consoleId, input);
    },

    openArtifact: async (input: OpenArtifactInput): Promise<ArtifactOpenResult> => {
      return nativeBridge.openArtifact(mainFrame, input);
    },

    shareArtifact: async (consoleId: string, input: ArtifactActionInput): Promise<ArtifactShareResult> => {
      return nativeBridge.shareArtifact(mainFrame, consoleId, input);
    },

    readArtifactPreview: async (consoleId: string, input: ArtifactActionInput): Promise<ArtifactPreviewResult> => {
      return nativeBridge.readArtifactPreview(mainFrame, consoleId, input);
    },

    getLatestDownloadProgress: (): ArtifactDownloadProgressEvent | null => latestDownloadProgress,

    clearDownloadProgress: (): void => {
      if (latestDownloadProgress !== null) {
        latestDownloadProgress = null;
        notifyShellJs(`window.dispatchEvent(new CustomEvent('nomoto:download-progress',{detail:null}));`);
        emitStateChange();
      }
    },

    checkHarmonyUpdate: async (consoleId: string, currentVersion?: string): Promise<HarmonyUpdateCheckResult> => {
      return nativeBridge.checkHarmonyUpdate(mainFrame, consoleId, currentVersion ?? HARMONY_APP_VERSION);
    },

    getDevicePreferences: async (): Promise<DevicePreferencesState> => nativeBridge.getDevicePreferences(mainFrame),

    getNotificationPermission: async (): Promise<NotificationPermissionState> => {
      return nativeBridge.getNotificationPermission(mainFrame);
    },

    requestNotificationPermission: async (): Promise<NotificationPermissionState> => {
      return nativeBridge.requestNotificationPermission(mainFrame);
    },

    setDevicePreferences: async (prefs: NativeBridgeInvokeParams): Promise<DevicePreferencesUpdateResult> => {
      const updated = await nativeBridge.setDevicePreferences(mainFrame, prefs);
      // 关闭启动锁或完成引导后可直接访问：恢复已保存的控制台并通知页面刷新（含字号缩放）。
      if (nativeBridge.canAccess()) {
        await restorePersistedConsoles();
        syncAllBoundPushTokens();
      }
      emitStateChange();
      return updated;
    },
  };

  const subscribeState = (listener: () => void): () => void => {
    stateListeners.add(listener);
    return (): void => {
      stateListeners.delete(listener);
    };
  };

  const attachShellWebController = (controller?: WebControllerLike): void => {
    const targetCtrl: WebControllerLike = controller ?? shellWebController;
    ensureNomotoCustomSchemeRegistered(injectedWebviewApi);
    if (!targetCtrl || typeof targetCtrl !== 'object') return;
    if (isNativeArkWebController(targetCtrl)) {
      const nativeCtrl = targetCtrl as webview.WebviewController;
      nativeCtrl.registerJavaScriptProxy(shellBridge, 'nomotoHarmonyShell', SHELL_PROXY_METHODS);
      return;
    }
    const tagged = targetCtrl as TaggedWebController;
    if (typeof tagged.registerJavaScriptProxy === 'function') {
      tagged.registerJavaScriptProxy(shellBridge, 'nomotoHarmonyShell', SHELL_PROXY_METHODS);
    }
  };

  const syncFoldMode = (mode: FoldMode): FoldMode => {
    const next = tabPool.setFoldMode(mode);
    notifyShellJs(`document.documentElement.dataset.foldMode=${JSON.stringify(next)};`);
    emitStateChange();
    return next;
  };

  const handleWantRoute = (route: ActiveWantRoute): void => {
    if (route.kind === 'bind') {
      pendingBindUri = route.bindUri;
      shellOverlayExpanded = true;
      emitStateChange();
      notifyShellJs(`window.dispatchEvent(new CustomEvent('nomoto:bind-uri',{detail:${JSON.stringify(route.bindUri)}}));`);
      return;
    }
    if (route.consoleId && tunnelClient.getPeer(route.consoleId)) {
      shellOverlayExpanded = false;
      const openInput: OpenTabInput = { consoleId: route.consoleId, origin: route.consoleOrigin };
      const tab = tabPool.openOrActivateTab(openInput);
      syncPushTokenInBackground(route.consoleId);
      const hashRoute = typeof route.route === 'string' ? route.route : '#overview';
      const patch: TabSnapshotPatch = { route: hashRoute };
      tabPool.updateTabSnapshot(route.consoleId, patch);
      emitStateChange();
      if (typeof route.route === 'object') {
        const payload = JSON.stringify(route.route);
        executeControllerJs(tab.controller, `window.__nomotoPendingNotificationRoute={route:${payload}};window.dispatchEvent(new CustomEvent('nomoto:notification-click',{detail:{route:${payload}}}));`);
      } else if (route.route.startsWith('#')) {
        executeControllerJs(tab.controller, `location.hash=${JSON.stringify(route.route)};`);
      }
    }
  };

  void nativeBridge.ready.then(async (): Promise<void> => {
    if (nativeBridge.canAccess()) await restorePersistedConsoles();
    emitStateChange();
  }).catch((): void => { emitStateChange(); });

  const runtime: HarmonyStageRuntime = {
    getShellWebController: (): WebControllerLike => shellWebController,
    getShellBridge: (): HarmonyShellBridge => shellBridge,
    getTabPool: (): ConsoleTabPool => tabPool,
    getTunnelClient: (): HarmonyTunnelClient => tunnelClient,
    getNativeBridge: (): NativeCapabilitiesBridge => nativeBridge,
    getShellBarHeightVp: getShellBarHeightVp,
    getLatestDownloadProgress: (): ArtifactDownloadProgressEvent | null => latestDownloadProgress,
    clearDownloadProgress: (): void => shellBridge.clearDownloadProgress(),
    attachConsoleWebController: attachConsoleWebController,
    subscribeState: subscribeState,
    attachShellWebController: attachShellWebController,
    syncFoldMode: syncFoldMode,
    handleWantRoute: handleWantRoute,
    isWebDebuggingEnabled: (): boolean => webDebuggingActive,
  };
  return runtime;
}

let activeStageRuntime: HarmonyStageRuntime | null = null;

export function getActiveHarmonyStageRuntime(): HarmonyStageRuntime | null {
  return activeStageRuntime;
}

function mergeRuntimeOptions(
  overrides: HarmonyStageRuntimeOptions | undefined,
  readRawFileBytes: (rawPath: string) => Uint8Array | null,
  abilityContext: common.UIAbilityContext | undefined,
): HarmonyStageRuntimeOptions {
  const merged: HarmonyStageRuntimeOptions = {
    readRawFileBytes: overrides?.readRawFileBytes ?? readRawFileBytes,
    abilityContext: overrides?.abilityContext ?? abilityContext,
    contextInfo: overrides?.contextInfo,
    webviewApi: overrides?.webviewApi,
    assetApi: overrides?.assetApi,
    userAuthApi: overrides?.userAuthApi,
    preferencesApi: overrides?.preferencesApi,
    hasSystemCredential: overrides?.hasSystemCredential,
    pushApi: overrides?.pushApi,
    notificationApi: overrides?.notificationApi,
    scanBarcodeApi: overrides?.scanBarcodeApi,
    detectBarcodeApi: overrides?.detectBarcodeApi,
    pickerApi: overrides?.pickerApi,
    fetchImpl: overrides?.fetchImpl,
    readStaticAsset: overrides?.readStaticAsset,
    biometricVerify: overrides?.biometricVerify,
    scanBarcodeImpl: overrides?.scanBarcodeImpl,
    pickQrImpl: overrides?.pickQrImpl,
    saveArtifactImpl: overrides?.saveArtifactImpl,
    saveArtifactStreamImpl: overrides?.saveArtifactStreamImpl,
    openArtifactImpl: overrides?.openArtifactImpl,
    documentPicker: overrides?.documentPicker,
    downloadDirStore: overrides?.downloadDirStore,
    artifactFileOps: overrides?.artifactFileOps,
    onDownloadProgress: overrides?.onDownloadProgress,
    pairExchangeImpl: overrides?.pairExchangeImpl,
    maxHotInstances: overrides?.maxHotInstances,
    webDebugging: overrides?.webDebugging ?? false,
    pushTokenThrottleMs: overrides?.pushTokenThrottleMs,
  };
  return merged;
}

// ArkTS 不允许用对象字面量初始化接口（arkts-no-untyped-obj-literals），这里用显式类实例承载依赖。
class NativeDepsHolder implements NativeCapabilitiesDeps {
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
  onDownloadProgress?: (event: ArtifactDownloadProgressEvent) => void;
  documentPicker?: DocumentSavePickerLike;
  downloadDirStore?: DownloadDirStoreLike;
  artifactFileOps?: ArtifactFileOpsLike;
}

export class EntryAbility extends UIAbility {
  private foldMode: FoldMode = 'inner';
  private pendingWantRoute: ParsedWantRoute = null;
  private foldListeners: Array<(mode: FoldMode) => void> = [];
  private wantListeners: Array<(route: ActiveWantRoute) => void> = [];
  private runtimeOverrides: HarmonyStageRuntimeOptions | undefined;
  private runtime: HarmonyStageRuntime | null = null;

  configureRuntimeForTest(overrides: HarmonyStageRuntimeOptions): void {
    this.runtimeOverrides = overrides;
  }

  private readContextRawFile(rawPath: string): Uint8Array | null {
    try {
      if (!this.context || !this.context.resourceManager) return null;
      return this.context.resourceManager.getRawFileContentSync(rawPath);
    } catch {
      return null;
    }
  }

  getRuntime(): HarmonyStageRuntime {
    if (!this.runtime) {
      const opts = mergeRuntimeOptions(
        this.runtimeOverrides,
        (rawPath: string): Uint8Array | null => this.readContextRawFile(rawPath),
        this.context,
      );
      const created = createHarmonyStageRuntime(opts);
      this.runtime = created;
      activeStageRuntime = created;
      this.onFoldModeChange((mode: FoldMode): void => {
        created.syncFoldMode(mode);
      });
      this.onWantRoute((route: ActiveWantRoute): void => {
        created.handleWantRoute(route);
      });
    }
    return this.runtime;
  }

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.getRuntime();
    const normalized: OpenWantInput = {
      action: want?.action,
      uri: want?.uri,
      parameters: want?.parameters,
    };
    this.dispatchIncomingWant(normalized);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.getRuntime();
    const normalized: OpenWantInput = {
      action: want?.action,
      uri: want?.uri,
      parameters: want?.parameters,
    };
    this.dispatchIncomingWant(normalized);
  }

  onFoldModeChange(listener: (mode: FoldMode) => void): () => void {
    this.foldListeners.push(listener);
    return (): void => {
      this.foldListeners = this.foldListeners.filter((item: (mode: FoldMode) => void) => item !== listener);
    };
  }

  onWantRoute(listener: (route: ActiveWantRoute) => void): () => void {
    this.wantListeners.push(listener);
    if (this.pendingWantRoute) {
      const route = this.pendingWantRoute;
      this.pendingWantRoute = null;
      listener(route);
    }
    return (): void => {
      this.wantListeners = this.wantListeners.filter((item: (route: ActiveWantRoute) => void) => item !== listener);
    };
  }

  getFoldMode(): FoldMode {
    return this.foldMode;
  }

  syncViewportWidthVp(widthVp: number): FoldMode {
    const next = computeFoldMode(widthVp);
    if (next !== this.foldMode) {
      this.foldMode = next;
      for (let i = 0; i < this.foldListeners.length; i += 1) {
        this.foldListeners[i](next);
      }
    }
    return this.foldMode;
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    const rt = this.getRuntime();
    const readDensity = (): number => {
      try {
        const def = display.getDefaultDisplaySync();
        return Number(def?.densityPixels) > 0 ? Number(def.densityPixels) : 1;
      } catch {
        return 1;
      }
    };

    try {
      const mainWindow = windowStage.getMainWindowSync();
      const props = mainWindow.getWindowProperties();
      const rect = props ? props.windowRect : undefined;
      if (rect && typeof rect.width === 'number') {
        rt.syncFoldMode(this.syncViewportWidthVp(pxToVp(rect.width, readDensity())));
      }
      // 监听窗口尺寸与开合变化：只切 outer/inner 断点，绝不销毁重建 ArkWeb 实例，100% 保留会话与草稿。
      mainWindow.on('windowSizeChange', (size: window.Size): void => {
        this.syncViewportWidthVp(pxToVp(size.width, readDensity()));
      });
      display.on('foldStatusChange', (): void => {
        try {
          const nextProps = mainWindow.getWindowProperties();
          const nextRect = nextProps ? nextProps.windowRect : undefined;
          if (nextRect && typeof nextRect.width === 'number') {
            this.syncViewportWidthVp(pxToVp(nextRect.width, readDensity()));
          }
        } catch {
          // ignore transient display read failure
        }
      });
    } catch {
      // 离线契约测试无真实窗口句柄时保持当前 foldMode
    }

    if (typeof windowStage.loadContent === 'function') {
      windowStage.loadContent(MAIN_STAGE_PAGE_ROUTE, () => {});
    }
  }

  private dispatchIncomingWant(rawWant: OpenWantInput | null): void {
    const parsed = parseOpenWant(rawWant);
    if (!parsed) return;
    if (this.wantListeners.length === 0) {
      this.pendingWantRoute = parsed;
      return;
    }
    for (let i = 0; i < this.wantListeners.length; i += 1) {
      this.wantListeners[i](parsed);
    }
  }
}

export default EntryAbility;
