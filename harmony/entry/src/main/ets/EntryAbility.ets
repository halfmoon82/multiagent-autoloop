// HarmonyOS NEXT Stage 入口 Ability 与端到端运行时：
// 1) 监听 windowSizeChange 与 foldStatusChange 按 600vp 同步 outer/inner 折叠态；
// 2) 组装 HarmonyTunnelClient、ConsoleTabPool、NativeCapabilitiesBridge 与每控制台独立存储分区的 NomotoSchemeHandler；
// 3) 加载有效 ArkUI 页面路由 pages/Index，并向顶层壳 WebviewController 注册 window.nomotoHarmonyShell。
import { UIAbility, type Want, type AbilityConstant } from '@kit.AbilityKit';
import { display, type window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';
import { createConsoleTabPool, storagePartitionForConsole, type ConsoleTabState } from './ConsoleTabPool';
import { createHarmonyTunnelClient } from './HarmonyTunnelClient';
import {
  createNativeCapabilitiesBridge,
  TRUSTED_CONSOLE_ORIGIN,
  type AssetApiLike,
  type DetectBarcodeApiLike,
  type PickerApiLike,
  type PushApiLike,
  type ScanBarcodeApiLike,
  type UserAuthApiLike,
} from './NativeCapabilities';
import {
  createNomotoSchemeHandler,
  ensureNomotoCustomSchemeRegistered,
  registerArkWebSchemeHandler,
  type ArkWebviewApiLike,
} from './NomotoSchemeHandler';

export const FOLD_BREAKPOINT_VP = 600;
export const MAIN_STAGE_PAGE_ROUTE = 'pages/Index';
export type FoldMode = 'outer' | 'inner';

export const SHELL_PROXY_METHODS: string[] = [
  'getActiveConsoleId',
  'getShellState',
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
  'checkHarmonyUpdate',
  'getDevicePreferences',
  'setDevicePreferences',
];

export interface OpenConsoleWantRoute {
  kind: 'open';
  consoleId: string;
  consoleOrigin: string;
  route: string;
  tag: string;
}

export interface BindConsoleWantRoute {
  kind: 'bind';
  bindUri: string;
}

export type ParsedWantRoute = OpenConsoleWantRoute | BindConsoleWantRoute | null;

export interface AbilityContextLike {
  resourceManager?: {
    getRawFileContentSync?: (relPath: string) => Uint8Array;
  };
}

export interface HarmonyStageRuntimeOptions {
  getContext?: () => AbilityContextLike | undefined;
  webviewApi?: ArkWebviewApiLike & { WebviewController?: new () => unknown };
  assetApi?: AssetApiLike;
  userAuthApi?: UserAuthApiLike;
  pushApi?: PushApiLike;
  scanBarcodeApi?: ScanBarcodeApiLike;
  detectBarcodeApi?: DetectBarcodeApiLike;
  pickerApi?: PickerApiLike;
  fetchImpl?: typeof fetch;
  readStaticAsset?: (relativePath: string) => string | null;
  biometricVerify?: () => Promise<{ ok: boolean; method: 'FACE' | 'FINGERPRINT'; error?: string }>;
  scanBarcodeImpl?: () => Promise<string[]>;
  pickQrImpl?: () => Promise<string[]>;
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
  maxHotInstances?: number;
}

export function computeFoldMode(widthVp: number): FoldMode {
  return Number(widthVp) < FOLD_BREAKPOINT_VP ? 'outer' : 'inner';
}

export function pxToVp(widthPx: number, densityPixels: number): number {
  const density = Number(densityPixels) > 0 ? Number(densityPixels) : 1;
  return Number(widthPx) / density;
}

export function parseOpenWant(want: Record<string, unknown> | null | undefined): ParsedWantRoute {
  if (!want || typeof want !== 'object') return null;
  if (want.action === 'autoloop.intent.OPEN') {
    const rawParams = want.parameters && typeof want.parameters === 'object'
      ? (want.parameters as Record<string, unknown>)
      : {};
    return {
      kind: 'open',
      consoleId: String(rawParams.consoleId ?? ''),
      consoleOrigin: String(rawParams.consoleOrigin ?? ''),
      route: String(rawParams.route ?? '#overview'),
      tag: String(rawParams.tag ?? ''),
    };
  }
  const uri = typeof want.uri === 'string' ? want.uri.trim() : '';
  if (uri.startsWith('autoloop://bind')) {
    return { kind: 'bind', bindUri: uri };
  }
  return null;
}

function supportsSchemeBinding(ctrl: unknown): boolean {
  if (!ctrl || typeof ctrl !== 'object') return false;
  const rec = ctrl as Record<string, unknown>;
  return typeof rec.setWebSchemeHandler === 'function' || typeof rec.onInterceptRequest === 'function';
}

export function createHarmonyStageRuntime(options?: HarmonyStageRuntimeOptions) {
  const mainFrame = { isMainFrame: true, origin: TRUSTED_CONSOLE_ORIGIN };
  const resolvedWebviewApi = (options?.webviewApi ?? (webview as unknown as ArkWebviewApiLike & { WebviewController?: new () => unknown }));
  ensureNomotoCustomSchemeRegistered(resolvedWebviewApi);

  const createRawWebController = (): unknown => {
    const Ctor = resolvedWebviewApi?.WebviewController;
    if (typeof Ctor === 'function') {
      try {
        return new (Ctor as unknown as new () => unknown)();
      } catch {
        return { kind: 'arkweb' };
      }
    }
    return { kind: 'arkweb' };
  };

  let pendingBindUri = '';
  let shellOverlayExpanded = false;
  let catalogHydrated = false;
  const stateListeners = new Set<() => void>();
  const shellWebController = createRawWebController();

  function emitStateChange(): void {
    for (const fn of stateListeners) {
      try { fn(); } catch { /* ignore listener error */ }
    }
  }

  // 先声明引用槽以便 tunnelClient / tabPool / nativeBridge 双向联动
  let tabPoolRef: ReturnType<typeof createConsoleTabPool> | null = null;

  const tunnelClient = createHarmonyTunnelClient({
    fetchImpl: options?.fetchImpl,
    pairExchangeImpl: options?.pairExchangeImpl,
    onRouteChange: ({ consoleId, state }) => {
      if (state === 'offline') tabPoolRef?.setTabOffline(consoleId, '目标电脑控制台当前离线');
      else tabPoolRef?.clearTabOffline(consoleId);
      emitStateChange();
    },
    onRevoked: consoleId => {
      tabPoolRef?.revokeTab(consoleId);
      emitStateChange();
    },
  });

  const nativeBridge = createNativeCapabilitiesBridge({
    context: options?.getContext?.(),
    tunnelClient,
    userAuthApi: options?.userAuthApi,
    assetApi: options?.assetApi,
    pushApi: options?.pushApi,
    scanBarcodeApi: options?.scanBarcodeApi,
    detectBarcodeApi: options?.detectBarcodeApi,
    pickerApi: options?.pickerApi,
    biometricVerify: options?.biometricVerify,
    scanBarcodeImpl: options?.scanBarcodeImpl,
    pickQrImpl: options?.pickQrImpl,
  });

  function readBundledConsoleAsset(relativePath: string): string | null {
    if (options?.readStaticAsset) return options.readStaticAsset(relativePath);
    const mgr = options?.getContext?.()?.resourceManager;
    if (typeof mgr?.getRawFileContentSync !== 'function') return null;
    try {
      const bytes = mgr.getRawFileContentSync(`console/${relativePath}`);
      return new TextDecoder('utf-8').decode(bytes);
    } catch {
      return null;
    }
  }

  function attachConsoleWebController(consoleId: string, controller: unknown): void {
    const partition = storagePartitionForConsole(consoleId);
    if (controller && typeof controller === 'object') {
      (controller as Record<string, unknown>).__nomotoPartition = partition;
      (controller as Record<string, unknown>).__nomotoConsoleId = consoleId;
    }
    if (!supportsSchemeBinding(controller)) return;
    const handler = createNomotoSchemeHandler({
      consoleId,
      storagePartition: partition,
      getFoldMode: () => tabPool.getFoldMode(),
      canAccess: () => nativeBridge.canAccess(),
      getDeviceToken: id => nativeBridge.getCachedDeviceToken(id),
      readStaticAsset: readBundledConsoleAsset,
      forwardApi: async (targetPathWithQuery, init) => {
        const res = await tunnelClient.fetchForConsole(consoleId, targetPathWithQuery, {
          method: init.method,
          headers: init.headers,
          body: (init.body ?? undefined) as BodyInit | undefined,
        });
        const respHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        return {
          status: res.status,
          headers: respHeaders,
          body: await res.text(),
        };
      },
    });
    registerArkWebSchemeHandler(controller, handler, {
      partition,
      webviewApi: resolvedWebviewApi,
    });
  }

  const tabPool = createConsoleTabPool({
    maxHotInstances: options?.maxHotInstances,
    createWebController: () => createRawWebController(),
    onAttachController: (consoleId, _partition, ctrl) => {
      attachConsoleWebController(consoleId, ctrl);
    },
  });
  tabPoolRef = tabPool;

  interface PersistedConsoleMeta {
    consoleId: string;
    title: string;
    peerId: string;
    origin: string;
    lanOrigin: string;
    vpnRoute: string;
    hostPubKeyFp: string;
  }

  async function persistConsoleCatalog(): Promise<void> {
    const items: PersistedConsoleMeta[] = tabPool.listTabs().map((t: ConsoleTabState) => {
      const peer = tunnelClient.getPeer(t.consoleId);
      return {
        consoleId: t.consoleId,
        title: t.title,
        peerId: peer?.peerId ?? '',
        origin: peer?.origin || t.origin,
        lanOrigin: peer?.lanOrigin ?? '',
        vpnRoute: peer?.vpnRoute ?? '',
        hostPubKeyFp: peer?.hostPubKeyFp ?? '',
      };
    });
    try {
      await nativeBridge.invoke(mainFrame, 'storeConsoleCatalog', { consoles: items });
    } catch {
      // 未挂载硬件 AssetStore 时忽略目录落盘
    }
  }

  async function restorePersistedConsoles(): Promise<void> {
    if (catalogHydrated || !nativeBridge.canAccess()) return;
    catalogHydrated = true;
    try {
      const rawList = (await nativeBridge.invoke(mainFrame, 'readConsoleCatalog')) as PersistedConsoleMeta[];
      if (!Array.isArray(rawList)) return;
      for (const item of rawList) {
        const cid = String(item?.consoleId ?? '').trim();
        if (!cid) continue;
        const token = await nativeBridge.hydrateConsoleCredential(cid);
        if (!token) continue;
        tunnelClient.registerPeer({
          consoleId: cid,
          peerId: String(item.peerId ?? ''),
          origin: String(item.origin ?? ''),
          lanOrigin: String(item.lanOrigin ?? ''),
          vpnRoute: String(item.vpnRoute ?? ''),
          hostPubKeyFp: String(item.hostPubKeyFp ?? ''),
          deviceToken: token,
        });
        tabPool.openOrActivateTab({
          consoleId: cid,
          title: String(item.title || cid),
          origin: String(item.origin ?? ''),
        });
      }
      emitStateChange();
    } catch {
      // 无已保存目录时保持空池待绑
    }
  }

  function getShellBarHeightVp(): number | string {
    if (!nativeBridge.canAccess() || shellOverlayExpanded) return '100%';
    const activeId = tabPool.getActiveConsoleId();
    if (!activeId) return '100%';
    const activeTab = tabPool.getTabState(activeId);
    if (!activeTab) return '100%';
    return activeTab.offline ? 82 : 44;
  }

  const shellBridge = {
    getActiveConsoleId(): string {
      return tabPool.getActiveConsoleId() ?? '';
    },

    setShellOverlayExpanded(expanded: boolean) {
      const next = Boolean(expanded);
      if (shellOverlayExpanded !== next) {
        shellOverlayExpanded = next;
        emitStateChange();
      }
      return { ok: true, shellOverlayExpanded };
    },

    getShellState() {
      return {
        foldMode: tabPool.getFoldMode(),
        unlocked: nativeBridge.canAccess(),
        activeConsoleId: tabPool.getActiveConsoleId(),
        pendingBindUri,
        shellOverlayExpanded,
        shellHeight: getShellBarHeightVp(),
        tabs: tabPool.listTabs().map((t: ConsoleTabState) => ({
          consoleId: t.consoleId,
          title: t.title,
          origin: t.origin,
          partition: t.partition,
          consoleUrl: t.consoleUrl,
          hot: t.hot,
          offline: t.offline,
          offlineReason: t.offlineReason,
          routeState: tunnelClient.getPeer(t.consoleId)?.routeState ?? 'offline',
        })),
      };
    },

    async authenticateBiometric() {
      const res = (await nativeBridge.invoke(mainFrame, 'authenticateBiometric')) as { ok: boolean; method?: string; error?: string };
      if (res?.ok) {
        await restorePersistedConsoles();
      }
      emitStateChange();
      return res;
    },

    async bindConsole(input: { bindCode: string; deviceName?: string; consoleName?: string; fallbackOrigin?: string }) {
      const bound = await tunnelClient.bindWithCode({
        bindCode: String(input?.bindCode ?? ''),
        deviceName: input?.deviceName,
        consoleName: input?.consoleName,
        fallbackOrigin: input?.fallbackOrigin,
      });
      await nativeBridge.invoke(mainFrame, 'storeConsoleCredential', {
        consoleId: bound.consoleId,
        deviceToken: bound.deviceToken,
      });
      const tab = tabPool.openOrActivateTab({
        consoleId: bound.consoleId,
        title: bound.title,
        origin: bound.peer.origin,
      });
      pendingBindUri = '';
      shellOverlayExpanded = false;
      await persistConsoleCatalog();
      emitStateChange();
      try {
        await nativeBridge.invoke(mainFrame, 'registerPushToken', { consoleId: bound.consoleId });
      } catch {
        // 未签发系统 PushKit 令牌时不阻断绑定主流程
      }
      return {
        ok: true,
        consoleId: bound.consoleId,
        title: bound.title,
        partition: tab.partition,
        routeState: bound.peer.routeState,
      };
    },

    async discoverWifiConsoles() {
      return tunnelClient.discoverLanConsole();
    },

    async pairWifiSixDigit(input: { pairCode: string; deviceName?: string; host?: string; tcpPort?: number }) {
      const paired = (await nativeBridge.invoke(mainFrame, 'pairWifiSixDigit', {
        pairCode: input?.pairCode,
        deviceName: input?.deviceName,
        host: input?.host,
        tcpPort: input?.tcpPort,
      })) as { consoleId: string; origin: string; deviceToken: string; routeState: string };
      await nativeBridge.invoke(mainFrame, 'storeConsoleCredential', {
        consoleId: paired.consoleId,
        deviceToken: paired.deviceToken,
      });
      const tab = tabPool.openOrActivateTab({
        consoleId: paired.consoleId,
        title: paired.consoleId,
        origin: paired.origin,
      });
      shellOverlayExpanded = false;
      await persistConsoleCatalog();
      emitStateChange();
      return {
        ok: true,
        consoleId: paired.consoleId,
        partition: tab.partition,
        routeState: paired.routeState,
      };
    },

    async scanQrCode() {
      return nativeBridge.invoke(mainFrame, 'scanQrCode');
    },

    async pickQrFromGallery() {
      return nativeBridge.invoke(mainFrame, 'pickQrFromGallery');
    },

    switchTab(consoleId: string) {
      shellOverlayExpanded = false;
      const tab = tabPool.openOrActivateTab({ consoleId });
      emitStateChange();
      return tab;
    },

    async retryTab(consoleId: string) {
      const res = await tunnelClient.fetchForConsole(consoleId, '/api/mobile/api/state');
      if (res.ok) tabPool.clearTabOffline(consoleId);
      else tabPool.setTabOffline(consoleId, '目标电脑控制台当前离线');
      emitStateChange();
      return { ok: res.ok, status: res.status };
    },

    async revokeConsole(consoleId: string) {
      const res = await nativeBridge.invoke(mainFrame, 'revokeConsoleCredential', { consoleId });
      tabPool.revokeTab(consoleId);
      await persistConsoleCatalog();
      emitStateChange();
      return res;
    },

    async listDownloads(consoleId: string, opts?: { includeFiles?: boolean }) {
      const query = opts?.includeFiles !== false ? '?includeFiles=1' : '';
      const res = await tunnelClient.fetchForConsole(consoleId, `/api/mobile/artifacts${query}`);
      return res.json();
    },

    async checkHarmonyUpdate(consoleId: string, currentVersion?: string) {
      return nativeBridge.invoke(mainFrame, 'checkHarmonyUpdate', {
        consoleId,
        currentVersion: currentVersion ?? '2.3.1',
      });
    },

    async getDevicePreferences() {
      return nativeBridge.invoke(mainFrame, 'getDevicePreferences');
    },

    async setDevicePreferences(prefs: Record<string, unknown>) {
      return nativeBridge.invoke(mainFrame, 'setDevicePreferences', prefs);
    },
  };

  function notifyShellJs(code: string): void {
    const rec = shellWebController as Record<string, unknown>;
    if (typeof rec?.runJavaScript === 'function') {
      void (rec.runJavaScript as (js: string) => unknown)(code);
    }
  }

  return {
    getShellWebController: () => shellWebController,
    getShellBridge: () => shellBridge,
    getTabPool: () => tabPool,
    getTunnelClient: () => tunnelClient,
    getNativeBridge: () => nativeBridge,
    getShellBarHeightVp,
    attachConsoleWebController,

    subscribeState(listener: () => void): () => void {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },

    attachShellWebController(controller: unknown = shellWebController): void {
      ensureNomotoCustomSchemeRegistered(resolvedWebviewApi);
      if (!controller || typeof controller !== 'object') return;
      const rec = controller as Record<string, unknown>;
      if (typeof rec.registerJavaScriptProxy === 'function') {
        (rec.registerJavaScriptProxy as (obj: unknown, name: string, methods: string[]) => void)(
          shellBridge,
          'nomotoHarmonyShell',
          SHELL_PROXY_METHODS,
        );
      }
    },

    syncFoldMode(mode: FoldMode): FoldMode {
      const next = tabPool.setFoldMode(mode);
      notifyShellJs(`document.documentElement.dataset.foldMode=${JSON.stringify(next)};`);
      emitStateChange();
      return next;
    },

    handleWantRoute(route: Exclude<ParsedWantRoute, null>): void {
      if (route.kind === 'bind') {
        pendingBindUri = route.bindUri;
        shellOverlayExpanded = true;
        emitStateChange();
        notifyShellJs(`window.dispatchEvent(new CustomEvent('nomoto:bind-uri',{detail:${JSON.stringify(route.bindUri)}}));`);
        return;
      }
      if (route.consoleId && tunnelClient.getPeer(route.consoleId)) {
        shellOverlayExpanded = false;
        const tab = tabPool.openOrActivateTab({ consoleId: route.consoleId, origin: route.consoleOrigin });
        tabPool.updateTabSnapshot(route.consoleId, { route: route.route });
        emitStateChange();
        const ctrl = tab.controller as Record<string, unknown> | null;
        if (typeof ctrl?.runJavaScript === 'function' && route.route.startsWith('#')) {
          void (ctrl.runJavaScript as (js: string) => unknown)(`location.hash=${JSON.stringify(route.route)};`);
        }
      }
    },
  };
}

let activeStageRuntime: ReturnType<typeof createHarmonyStageRuntime> | null = null;

export function getActiveHarmonyStageRuntime(): ReturnType<typeof createHarmonyStageRuntime> | null {
  return activeStageRuntime;
}

export class EntryAbility extends UIAbility {
  private foldMode: FoldMode = 'inner';
  private pendingWantRoute: ParsedWantRoute = null;
  private foldListeners: Array<(mode: FoldMode) => void> = [];
  private wantListeners: Array<(route: Exclude<ParsedWantRoute, null>) => void> = [];
  private runtimeOverrides: HarmonyStageRuntimeOptions | undefined;
  private runtime: ReturnType<typeof createHarmonyStageRuntime> | null = null;

  configureRuntimeForTest(overrides: HarmonyStageRuntimeOptions): void {
    this.runtimeOverrides = overrides;
  }

  getRuntime(): ReturnType<typeof createHarmonyStageRuntime> {
    if (!this.runtime) {
      this.runtime = createHarmonyStageRuntime({
        ...(this.runtimeOverrides ?? {}),
        getContext: () => (this as unknown as { context?: AbilityContextLike }).context,
      });
      activeStageRuntime = this.runtime;
      this.onFoldModeChange(mode => {
        this.runtime?.syncFoldMode(mode);
      });
      this.onWantRoute(route => {
        this.runtime?.handleWantRoute(route);
      });
    }
    return this.runtime;
  }

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.getRuntime();
    this.dispatchIncomingWant(want as unknown as Record<string, unknown>);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.getRuntime();
    this.dispatchIncomingWant(want as unknown as Record<string, unknown>);
  }

  onFoldModeChange(listener: (mode: FoldMode) => void): () => void {
    this.foldListeners.push(listener);
    return () => {
      this.foldListeners = this.foldListeners.filter(item => item !== listener);
    };
  }

  onWantRoute(listener: (route: Exclude<ParsedWantRoute, null>) => void): () => void {
    this.wantListeners.push(listener);
    if (this.pendingWantRoute) {
      const route = this.pendingWantRoute;
      this.pendingWantRoute = null;
      listener(route);
    }
    return () => {
      this.wantListeners = this.wantListeners.filter(item => item !== listener);
    };
  }

  getFoldMode(): FoldMode {
    return this.foldMode;
  }

  syncViewportWidthVp(widthVp: number): FoldMode {
    const next = computeFoldMode(widthVp);
    if (next !== this.foldMode) {
      this.foldMode = next;
      for (const listener of this.foldListeners) listener(next);
    }
    return this.foldMode;
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    const rt = this.getRuntime();
    const readDensity = (): number => {
      try {
        const def = display.getDefaultDisplaySync?.();
        return Number(def?.densityPixels) > 0 ? Number(def.densityPixels) : 1;
      } catch {
        return 1;
      }
    };

    try {
      const mainWindow = windowStage.getMainWindowSync?.();
      const rect = mainWindow?.getWindowProperties?.()?.windowRect;
      if (rect && typeof rect.width === 'number') {
        rt.syncFoldMode(this.syncViewportWidthVp(pxToVp(rect.width, readDensity())));
      }
      // 监听窗口尺寸与开合变化：只切 outer/inner 断点，绝不销毁重建 ArkWeb 实例，100% 保留会话与草稿。
      mainWindow?.on?.('windowSizeChange', (size: { width: number; height: number }) => {
        this.syncViewportWidthVp(pxToVp(size.width, readDensity()));
      });
      display.on?.('foldStatusChange', () => {
        const nextRect = mainWindow?.getWindowProperties?.()?.windowRect;
        if (nextRect && typeof nextRect.width === 'number') {
          this.syncViewportWidthVp(pxToVp(nextRect.width, readDensity()));
        }
      });
    } catch {
      // 离线契约测试无真实窗口句柄时保持当前 foldMode
    }

    windowStage.loadContent?.(MAIN_STAGE_PAGE_ROUTE, () => {});
  }

  private dispatchIncomingWant(rawWant: Record<string, unknown> | null): void {
    const parsed = parseOpenWant(rawWant);
    if (!parsed) return;
    if (this.wantListeners.length === 0) {
      this.pendingWantRoute = parsed;
      return;
    }
    for (const listener of this.wantListeners) listener(parsed);
  }
}

export default EntryAbility;
