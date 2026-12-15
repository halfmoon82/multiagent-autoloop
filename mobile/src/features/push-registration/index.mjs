// 华为推送客户端接线：登记（registration）+ 点击路由（routing），经 attachPushClient 一次装配。
export * from './registration.mjs';
export * from './routing.mjs';
import { createPushRegistration } from './registration.mjs';
import { applyPushRoute, parsePushRoute, stashPushRoute, takeStashedPushRoute } from './routing.mjs';

export const NOTIFY_OPEN_EVENT = 'autoloop:notify-open';
export const PUSH_UNAVAILABLE_TEXT = '系统推送不可用，已使用轮询通知';

/**
 * 装配：app.mjs 只提供控制台清单/当前控制台/凭证读取/切换/就绪判断/提示这几个回调。
 * 点击路由复用 autoloop:notify-open 热路径（原生回拨）与冷路径（挂载后取暂存），带 consoleOrigin 的载荷由本模块接管，
 * 不再交给只认当前控制台的旧处理，避免在错误的控制台里误开会话。
 */
export function attachPushClient({
  win, storage = null, bridge, fetchImpl, listConsoles, current, tokenFor,
  switchConsole, isReady, notice, openSession, onStatus, onUnauthorized,
}) {
  const resolveBridge = () => (bridge !== undefined ? bridge : (win?.AutoloopPush || null));
  const registration = createPushRegistration({ win, bridge, listConsoles, tokenFor, fetchImpl, onStatus, onUnauthorized });
  const apply = raw => applyPushRoute({ raw, win, storage, consoles: listConsoles, current, switchConsole, notice, openSession });

  const route = raw => {
    if (!parsePushRoute(raw)) return false;
    if (!isReady()) { stashPushRoute(storage, parsePushRoute(raw)); return true; } // 未解锁/未进入控制台：进入后再 drain
    void apply(raw).catch(() => {});
    return true;
  };
  const onOpen = event => {
    if (!route(event?.detail)) return; // 无来源标识：交给原有通知处理
    event.stopImmediatePropagation?.();
  };
  // 捕获阶段先于 pages/notify.mjs 的监听执行。
  win?.addEventListener?.(NOTIFY_OPEN_EVENT, onOpen, true);

  /** 进入控制台后调用：处理暂存路由与原生冷启动暂存的点击路由（各只取一次）。 */
  async function drain() {
    const stashed = takeStashedPushRoute(storage);
    if (stashed) await apply(stashed);
    let launch = null;
    try { const raw = await resolveBridge()?.takeLaunchRoute?.(); launch = raw ? JSON.parse(raw) : null; } catch { launch = null; }
    if (launch && parsePushRoute(launch)) await apply(launch);
  }
  return {
    registration,
    start: () => registration.start(),
    sync: () => registration.sync(),
    unregister: (origin, deviceToken) => registration.unregister(origin, deviceToken),
    drain,
    stop: () => win?.removeEventListener?.(NOTIFY_OPEN_EVENT, onOpen, true),
  };
}
