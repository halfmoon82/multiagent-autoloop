// HarmonyOS NEXT Stage 入口 Ability：监听 windowSizeChange 与 foldStatusChange，按 600vp 同步 outer/inner 折叠态并处理推送/绑定唤起。
import { UIAbility, type Want, type AbilityConstant } from '@kit.AbilityKit';
import { display, type window } from '@kit.ArkUI';

export const FOLD_BREAKPOINT_VP = 600;
export type FoldMode = 'outer' | 'inner';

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

export class EntryAbility extends UIAbility {
  private foldMode: FoldMode = 'inner';
  private pendingWantRoute: ParsedWantRoute = null;
  private foldListeners: Array<(mode: FoldMode) => void> = [];
  private wantListeners: Array<(route: Exclude<ParsedWantRoute, null>) => void> = [];

  onCreate(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
    this.dispatchIncomingWant(want as unknown as Record<string, unknown>);
  }

  onNewWant(want: Want, _launchParam: AbilityConstant.LaunchParam): void {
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
        this.syncViewportWidthVp(pxToVp(rect.width, readDensity()));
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

    windowStage.loadContent?.('rawfile/shell.html', () => {});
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
