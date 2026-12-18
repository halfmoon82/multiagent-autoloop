// 多控制台独立存储保活池：<600vp 外屏快切胶囊与 >=600vp 内屏 DMG 标签栏共享同一连接池，单台断线非阻塞隔离。
import { webview } from '@kit.ArkWeb';

export const CONSOLE_BASE_URL = 'nomoto://console/';
// shortcut: 热驻留上限 4 个活跃 ArkWeb 实例防折叠屏内存溢出, 真机内存充裕时可按设备档位动态放宽
export const DEFAULT_MAX_HOT_INSTANCES = 4;

export interface TabSnapshot {
  draftText: string;
  scrollX: number;
  scrollY: number;
  sessionId: string;
  route: string;
  cardSelections: Record<string, string>;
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
  controller: unknown;
}

function emptySnapshot(): TabSnapshot {
  return {
    draftText: '',
    scrollX: 0,
    scrollY: 0,
    sessionId: '',
    route: '#overview',
    cardSelections: {},
  };
}

export function storagePartitionForConsole(consoleId: string): string {
  const clean = String(consoleId ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '_');
  if (!clean) throw new Error('INVALID_CONSOLE_ID');
  return `nomoto_console_${clean}`;
}

export function shouldRecordMainFrameRoute(isMainFrame: boolean, url: string): boolean {
  return isMainFrame === true && typeof url === 'string' && url.startsWith('nomoto://console');
}

export function createConsoleTabPool(options?: {
  maxHotInstances?: number;
  createWebController?: (consoleId: string, partition: string) => unknown;
  onAttachController?: (consoleId: string, partition: string, controller: unknown) => void;
}) {
  const maxHot = Math.max(1, Number(options?.maxHotInstances ?? DEFAULT_MAX_HOT_INSTANCES));
  const buildTaggedController = (consoleId: string, partition: string): unknown => {
    const rawFactory = options?.createWebController ?? ((_id: string, _part: string) => {
      try {
        return typeof webview?.WebviewController === 'function' ? new webview.WebviewController() : { kind: 'arkweb' };
      } catch {
        return { kind: 'arkweb' };
      }
    });
    const ctrl = rawFactory(consoleId, partition);
    if (ctrl && typeof ctrl === 'object') {
      (ctrl as Record<string, unknown>).__nomotoPartition = partition;
      (ctrl as Record<string, unknown>).__nomotoConsoleId = consoleId;
    }
    options?.onAttachController?.(consoleId, partition, ctrl);
    return ctrl;
  };

  const tabs = new Map<string, ConsoleTabState>();
  let activeConsoleId: string | null = null;
  let foldMode: 'outer' | 'inner' = 'inner';
  let seq = 0;

  function cloneState(entry: ConsoleTabState): ConsoleTabState {
    return {
      ...entry,
      snapshot: {
        ...entry.snapshot,
        cardSelections: { ...entry.snapshot.cardSelections },
      },
    };
  }

  function evictOverflowHotTabs(protectedId: string): void {
    const hotEntries = [...tabs.values()]
      .filter(item => item.hot && item.consoleId !== protectedId)
      .sort((a, b) => a.lastActiveSeq - b.lastActiveSeq);
    let hotCount = [...tabs.values()].filter(item => item.hot).length;
    for (const victim of hotEntries) {
      if (hotCount <= maxHot) break;
      // LRU 冻结：仅卸载热 Web 控制器释放内存，保留 snapshot（未发草稿、滚动锚点与选中卡片）与独立存储分区
      victim.hot = false;
      victim.controller = null;
      hotCount -= 1;
    }
  }

  return {
    storagePartitionForConsole,

    openOrActivateTab(input: { consoleId: string; title?: string; origin?: string }): ConsoleTabState {
      const consoleId = String(input?.consoleId ?? '').trim();
      const partition = storagePartitionForConsole(consoleId);
      seq += 1;
      let entry = tabs.get(consoleId);
      if (!entry) {
        entry = {
          consoleId,
          title: String(input.title ?? consoleId),
          origin: String(input.origin ?? ''),
          partition,
          consoleUrl: CONSOLE_BASE_URL,
          hot: true,
          offline: false,
          offlineReason: '',
          keepaliveBannerAttr: 'data-keepalive-banner',
          lastActiveSeq: seq,
          snapshot: emptySnapshot(),
          controller: buildTaggedController(consoleId, partition),
        };
        tabs.set(consoleId, entry);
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
    },

    updateTabSnapshot(consoleId: string, patch: Partial<TabSnapshot>, frameCtx?: { isMainFrame: boolean; url: string }): ConsoleTabState | null {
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
      if (patch.cardSelections && typeof patch.cardSelections === 'object') {
        entry.snapshot.cardSelections = { ...entry.snapshot.cardSelections, ...patch.cardSelections };
      }
      return cloneState(entry);
    },

    setTabOffline(consoleId: string, reason: string): ConsoleTabState | null {
      const entry = tabs.get(consoleId);
      if (!entry) return null;
      entry.offline = true;
      entry.offlineReason = String(reason || '目标电脑控制台当前离线');
      return cloneState(entry);
    },

    clearTabOffline(consoleId: string): ConsoleTabState | null {
      const entry = tabs.get(consoleId);
      if (!entry) return null;
      entry.offline = false;
      entry.offlineReason = '';
      return cloneState(entry);
    },

    getTabState(consoleId: string): ConsoleTabState | null {
      const entry = tabs.get(consoleId);
      return entry ? cloneState(entry) : null;
    },

    listTabs(): ConsoleTabState[] {
      return [...tabs.values()].map(cloneState);
    },

    getHotConsoleIds(): string[] {
      return [...tabs.values()].filter(item => item.hot).map(item => item.consoleId);
    },

    getActiveConsoleId(): string | null {
      return activeConsoleId;
    },

    setFoldMode(mode: 'outer' | 'inner'): 'outer' | 'inner' {
      foldMode = mode === 'outer' ? 'outer' : 'inner';
      return foldMode;
    },

    getFoldMode(): 'outer' | 'inner' {
      return foldMode;
    },

    closeTab(consoleId: string): void {
      tabs.delete(consoleId);
      if (activeConsoleId === consoleId) {
        const remaining = [...tabs.values()].sort((a, b) => b.lastActiveSeq - a.lastActiveSeq);
        activeConsoleId = remaining[0]?.consoleId ?? null;
      }
    },

    revokeTab(consoleId: string): void {
      const entry = tabs.get(consoleId);
      if (entry) {
        entry.controller = null;
        entry.snapshot = emptySnapshot();
      }
      this.closeTab(consoleId);
    },
  };
}
