// 多控制台独立存储保活池：<600vp 外屏快切胶囊与 >=600vp 内屏 DMG 标签栏共享同一连接池，单台断线非阻塞隔离。
import { webview } from '@kit.ArkWeb';

export const CONSOLE_BASE_URL = 'nomoto://console/';
// shortcut: 热驻留上限 4 个活跃 ArkWeb 实例防折叠屏内存溢出, 真机内存充裕时可按设备档位动态放宽
export const DEFAULT_MAX_HOT_INSTANCES = 4;

export type TabFoldMode = 'outer' | 'inner';

export class TaggedWebController {
  __nomotoPartition: string = '';
  __nomotoConsoleId: string = '';
  kind: string = 'arkweb';
  registerJavaScriptProxy?: (obj: Object, name: string, methodList: string[]) => void;
  setWebSchemeHandler?: (scheme: string, handler: Object) => void;
  onInterceptRequest?: (callback: Object) => void;
  runJavaScript?: (script: string) => Promise<string>;
}

export type WebControllerLike = webview.WebviewController | TaggedWebController;

export interface WebDebuggingStaticLike {
  setWebDebuggingAccess?: (enabled: boolean) => void;
}

// ArkWeb 远程调试（CDP）全局开关：仅显式调试构建传入 true 时开启，默认 release 保持关闭。
export function applyHarmonyWebDebuggingAccess(api: WebDebuggingStaticLike | null | undefined, enabled: boolean): boolean {
  if (enabled !== true || !api || typeof api.setWebDebuggingAccess !== 'function') return false;
  api.setWebDebuggingAccess(true);
  return true;
}

const nativeArkWebControllers = new Set<WebControllerLike>();

export function tryCreateNativeArkWebController(): WebControllerLike {
  try {
    const nativeCtrl = new webview.WebviewController();
    nativeArkWebControllers.add(nativeCtrl);
    return nativeCtrl;
  } catch {
    return new TaggedWebController();
  }
}

export function isNativeArkWebController(ctrl: WebControllerLike | null | undefined): boolean {
  if (!ctrl) return false;
  return nativeArkWebControllers.has(ctrl);
}

export interface TabSnapshot {
  draftText: string;
  scrollX: number;
  scrollY: number;
  sessionId: string;
  route: string;
  cardSelections: Record<string, string>;
}

export interface TabSnapshotPatch {
  draftText?: string;
  scrollX?: number;
  scrollY?: number;
  sessionId?: string;
  route?: string;
  cardSelections?: Record<string, string>;
}

export interface FrameRouteContext {
  isMainFrame: boolean;
  url: string;
}

export interface OpenTabInput {
  consoleId: string;
  title?: string;
  origin?: string;
}

export interface ConsoleTabState {
  consoleId: string;
  title: string;
  origin: string;
  partition: string;
  consoleUrl: string;
  hot: boolean;
  offline: boolean;
  offlineReason: string;
  keepaliveBannerAttr: string;
  lastActiveSeq: number;
  snapshot: TabSnapshot;
  controller: WebControllerLike | null;
}

export interface ConsoleTabPoolOptions {
  maxHotInstances?: number;
  createWebController?: (consoleId: string, partition: string) => WebControllerLike;
  onAttachController?: (consoleId: string, partition: string, controller: WebControllerLike) => void;
}

export interface ConsoleTabPool {
  storagePartitionForConsole: (consoleId: string) => string;
  openOrActivateTab: (input: OpenTabInput) => ConsoleTabState;
  updateTabSnapshot: (consoleId: string, patch: TabSnapshotPatch, frameCtx?: FrameRouteContext) => ConsoleTabState | null;
  setTabOffline: (consoleId: string, reason: string) => ConsoleTabState | null;
  clearTabOffline: (consoleId: string) => ConsoleTabState | null;
  getTabState: (consoleId: string) => ConsoleTabState | null;
  listTabs: () => ConsoleTabState[];
  getHotConsoleIds: () => string[];
  getActiveConsoleId: () => string | null;
  setFoldMode: (mode: TabFoldMode) => TabFoldMode;
  getFoldMode: () => TabFoldMode;
  closeTab: (consoleId: string) => void;
  revokeTab: (consoleId: string) => void;
}

function copyCardSelections(base: Record<string, string>, patch?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const baseKeys = Object.keys(base);
  for (let i = 0; i < baseKeys.length; i += 1) {
    const key = baseKeys[i];
    const val = base[key];
    if (typeof val === 'string') {
      out[key] = val;
    }
  }
  if (patch) {
    const patchKeys = Object.keys(patch);
    for (let i = 0; i < patchKeys.length; i += 1) {
      const key = patchKeys[i];
      const val = patch[key];
      if (typeof val === 'string') {
        out[key] = val;
      }
    }
  }
  return out;
}

function emptySnapshot(): TabSnapshot {
  const emptyCards: Record<string, string> = {};
  const snap: TabSnapshot = {
    draftText: '',
    scrollX: 0,
    scrollY: 0,
    sessionId: '',
    route: '#overview',
    cardSelections: emptyCards,
  };
  return snap;
}

export function storagePartitionForConsole(consoleId: string): string {
  const clean = String(consoleId ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '_');
  if (!clean) throw new Error('INVALID_CONSOLE_ID');
  return `nomoto_console_${clean}`;
}

export function shouldRecordMainFrameRoute(isMainFrame: boolean, url: string): boolean {
  return isMainFrame === true && typeof url === 'string' && url.startsWith('nomoto://console');
}

function collectMapTabs(tabs: Map<string, ConsoleTabState>): ConsoleTabState[] {
  const items: ConsoleTabState[] = [];
  tabs.forEach((value: ConsoleTabState) => {
    items.push(value);
  });
  return items;
}

export function createConsoleTabPool(options?: ConsoleTabPoolOptions): ConsoleTabPool {
  const maxHot = Math.max(1, Number(options?.maxHotInstances ?? DEFAULT_MAX_HOT_INSTANCES));

  const buildTaggedController = (consoleId: string, partition: string): WebControllerLike => {
    const ctrl: WebControllerLike = options?.createWebController
      ? options.createWebController(consoleId, partition)
      : tryCreateNativeArkWebController();
    if (!isNativeArkWebController(ctrl)) {
      const tagged = ctrl as TaggedWebController;
      tagged.__nomotoPartition = partition;
      tagged.__nomotoConsoleId = consoleId;
    }
    if (options?.onAttachController) {
      options.onAttachController(consoleId, partition, ctrl);
    }
    return ctrl;
  };

  const tabs = new Map<string, ConsoleTabState>();
  let activeConsoleId: string | null = null;
  let foldMode: TabFoldMode = 'inner';
  let seq = 0;

  const cloneState = (entry: ConsoleTabState): ConsoleTabState => {
    const snapCopy: TabSnapshot = {
      draftText: entry.snapshot.draftText,
      scrollX: entry.snapshot.scrollX,
      scrollY: entry.snapshot.scrollY,
      sessionId: entry.snapshot.sessionId,
      route: entry.snapshot.route,
      cardSelections: copyCardSelections(entry.snapshot.cardSelections),
    };
    const stateCopy: ConsoleTabState = {
      consoleId: entry.consoleId,
      title: entry.title,
      origin: entry.origin,
      partition: entry.partition,
      consoleUrl: entry.consoleUrl,
      hot: entry.hot,
      offline: entry.offline,
      offlineReason: entry.offlineReason,
      keepaliveBannerAttr: entry.keepaliveBannerAttr,
      lastActiveSeq: entry.lastActiveSeq,
      snapshot: snapCopy,
      controller: entry.controller,
    };
    return stateCopy;
  };

  const evictOverflowHotTabs = (protectedId: string): void => {
    const allEntries = collectMapTabs(tabs);
    const hotEntries = allEntries
      .filter((item: ConsoleTabState) => item.hot && item.consoleId !== protectedId)
      .sort((a: ConsoleTabState, b: ConsoleTabState) => a.lastActiveSeq - b.lastActiveSeq);
    let hotCount = allEntries.filter((item: ConsoleTabState) => item.hot).length;
    for (let i = 0; i < hotEntries.length; i += 1) {
      if (hotCount <= maxHot) break;
      const victim = hotEntries[i];
      // LRU 冻结：仅卸载热 Web 控制器释放内存，保留 snapshot（未发草稿、滚动锚点与选中卡片）与独立存储分区
      victim.hot = false;
      victim.controller = null;
      hotCount -= 1;
    }
  };

  const openOrActivateTab = (input: OpenTabInput): ConsoleTabState => {
    const consoleId = String(input?.consoleId ?? '').trim();
    const partition = storagePartitionForConsole(consoleId);
    seq += 1;
    let entry = tabs.get(consoleId);
    if (!entry) {
      const created: ConsoleTabState = {
        consoleId: consoleId,
        title: String(input.title ?? consoleId),
        origin: String(input.origin ?? ''),
        partition: partition,
        consoleUrl: CONSOLE_BASE_URL,
        hot: true,
        offline: false,
        offlineReason: '',
        keepaliveBannerAttr: 'data-keepalive-banner',
        lastActiveSeq: seq,
        snapshot: emptySnapshot(),
        controller: buildTaggedController(consoleId, partition),
      };
      tabs.set(consoleId, created);
      entry = created;
    } else {
      if (input.title) entry.title = input.title;
      if (input.origin) entry.origin = input.origin;
      entry.lastActiveSeq = seq;
      if (!entry.hot) {
        entry.hot = true;
        entry.controller = buildTaggedController(consoleId, partition);
      }
    }
    activeConsoleId = consoleId;
    evictOverflowHotTabs(consoleId);
    return cloneState(entry);
  };

  const updateTabSnapshot = (
    consoleId: string,
    patch: TabSnapshotPatch,
    frameCtx?: FrameRouteContext,
  ): ConsoleTabState | null => {
    const entry = tabs.get(consoleId);
    if (!entry) return null;
    if (frameCtx && !shouldRecordMainFrameRoute(frameCtx.isMainFrame, frameCtx.url)) {
      return cloneState(entry);
    }
    if (typeof patch.draftText === 'string') entry.snapshot.draftText = patch.draftText;
    if (typeof patch.scrollX === 'number') entry.snapshot.scrollX = patch.scrollX;
    if (typeof patch.scrollY === 'number') entry.snapshot.scrollY = patch.scrollY;
    if (typeof patch.sessionId === 'string') entry.snapshot.sessionId = patch.sessionId;
    if (typeof patch.route === 'string') entry.snapshot.route = patch.route;
    if (patch.cardSelections) {
      entry.snapshot.cardSelections = copyCardSelections(entry.snapshot.cardSelections, patch.cardSelections);
    }
    return cloneState(entry);
  };

  const setTabOffline = (consoleId: string, reason: string): ConsoleTabState | null => {
    const entry = tabs.get(consoleId);
    if (!entry) return null;
    entry.offline = true;
    entry.offlineReason = String(reason || '目标电脑控制台当前离线');
    return cloneState(entry);
  };

  const clearTabOffline = (consoleId: string): ConsoleTabState | null => {
    const entry = tabs.get(consoleId);
    if (!entry) return null;
    entry.offline = false;
    entry.offlineReason = '';
    return cloneState(entry);
  };

  const getTabState = (consoleId: string): ConsoleTabState | null => {
    const entry = tabs.get(consoleId);
    return entry ? cloneState(entry) : null;
  };

  const listTabs = (): ConsoleTabState[] => {
    return collectMapTabs(tabs).map((item: ConsoleTabState) => cloneState(item));
  };

  const getHotConsoleIds = (): string[] => {
    return collectMapTabs(tabs)
      .filter((item: ConsoleTabState) => item.hot)
      .map((item: ConsoleTabState) => item.consoleId);
  };

  const getActiveConsoleId = (): string | null => {
    return activeConsoleId;
  };

  const setFoldMode = (mode: TabFoldMode): TabFoldMode => {
    foldMode = mode === 'outer' ? 'outer' : 'inner';
    return foldMode;
  };

  const getFoldMode = (): TabFoldMode => {
    return foldMode;
  };

  const closeTab = (consoleId: string): void => {
    tabs.delete(consoleId);
    if (activeConsoleId === consoleId) {
      const remaining = collectMapTabs(tabs).sort(
        (a: ConsoleTabState, b: ConsoleTabState) => b.lastActiveSeq - a.lastActiveSeq,
      );
      activeConsoleId = remaining.length > 0 ? remaining[0].consoleId : null;
    }
  };

  const revokeTab = (consoleId: string): void => {
    const entry = tabs.get(consoleId);
    if (entry) {
      entry.controller = null;
      entry.snapshot = emptySnapshot();
    }
    closeTab(consoleId);
  };

  const pool: ConsoleTabPool = {
    storagePartitionForConsole: storagePartitionForConsole,
    openOrActivateTab: openOrActivateTab,
    updateTabSnapshot: updateTabSnapshot,
    setTabOffline: setTabOffline,
    clearTabOffline: clearTabOffline,
    getTabState: getTabState,
    listTabs: listTabs,
    getHotConsoleIds: getHotConsoleIds,
    getActiveConsoleId: getActiveConsoleId,
    setFoldMode: setFoldMode,
    getFoldMode: getFoldMode,
    closeTab: closeTab,
    revokeTab: revokeTab,
  };
  return pool;
}
