// 通知接线纯逻辑：把 notifications 契约生成的 descriptor 交给原生 AutoloopNotify 桥，
// 并负责去重、角标、直复回写与授权失效清理。无 DOM、无 Node 内置模块，浏览器与 Node 都可导入。
// 内容/去重/冷却的权威口径在 contract.mjs，这里不新建第二套通知状态。
// 2026-12-01 决策（decision-remove-keepalive-20261201）：常驻保活前台服务移除，不再 start/stop 原生服务；
// 改为向原生下发「直复上下文」（设备令牌+控制台基址），供存活场景本地通知的 RemoteInput 直复回写。
import {
  buildTodoNotification, buildNodeDoneNotification, buildSessionReplyNotification, buildPermissionNotification,
  shouldPushSessionReply, isNotifiableNodeEvent, badgeCount,
} from './contract.mjs';

export const NOTIFY_PREFERENCE_KEY = 'autoloop.notify.enabled';
export const REPLY_CALLBACK_NAME = 'AutoloopNotifyReply';
const NOTIFY_ENABLED_DEFAULT = true;

const str = value => String(value ?? '');
function parseEnabled(value) {
  if (value === true || value === 1 || value === '1' || value === 'true') return true;
  if (value === false || value === 0 || value === '0' || value === 'false') return false;
  return null;
}

// 通知偏好存 AutoloopSecureStorage：只认带 key 的键值接口，单值设备令牌存储一律不写，
// 避免把设备凭证槽覆盖成开关值。宿主不支持键值或写入失败时仅保留本次会话内存值。
export function createNotifyPreference({ storage = null } = {}) {
  let memory = null;
  const keyed = Boolean(storage && typeof storage.get === 'function' && typeof storage.set === 'function'
    && storage.get.length > 0);
  return {
    get keyed() { return keyed; },
    async get() {
      if (keyed) {
        try {
          const parsed = parseEnabled(await storage.get(NOTIFY_PREFERENCE_KEY));
          if (parsed !== null) return parsed;
        } catch { /* 读取失败沿用内存值 */ }
      }
      return memory === null ? NOTIFY_ENABLED_DEFAULT : memory;
    },
    async set(enabled) {
      memory = Boolean(enabled);
      if (keyed) {
        try { await storage.set(NOTIFY_PREFERENCE_KEY, memory ? '1' : '0'); }
        catch { /* 持久化失败不影响本次会话 */ }
      }
      return memory;
    },
  };
}

export function createNotifyBridge({
  win = undefined,
  bridge = undefined,
  preference = createNotifyPreference(),
  getDeviceToken = async () => null,
  getBaseUrl = () => '',
  onRefresh = null,
} = {}) {
  const notified = new Set();
  const descriptors = new Map();
  let enabled = null;
  let sessionsSeeded = false;
  let lastContext = null; // 已下发的直复上下文（内容不变不重复写原生偏好）

  const resolveApi = () => {
    const candidate = bridge !== undefined ? bridge : win?.AutoloopNotify;
    return candidate && typeof candidate === 'object' ? candidate : null;
  };
  const has = method => {
    const api = resolveApi();
    return Boolean(api && typeof api[method] === 'function');
  };
  const call = (method, ...args) => {
    const api = resolveApi();
    if (!api || typeof api[method] !== 'function') return undefined;
    try {
      const out = api[method](...args);
      if (out && typeof out.catch === 'function') out.catch(() => {});
      return out;
    } catch { return undefined; } // 桥调用失败静默降级，不影响 App 主流程
  };

  const pushContext = payload => {
    const text = JSON.stringify(payload);
    if (text === lastContext) return payload.deviceToken !== ''; // 内容不变不重复下发
    call('setReplyContext', text);
    lastContext = text;
    return payload.deviceToken !== '';
  };

  return {
    get available() { return has('notify') && has('setBadge'); },
    get enabled() { return enabled; },
    get notifiedKeys() { return [...notified]; },

    async loadEnabled() { enabled = await preference.get(); return enabled; },
    async setEnabled(value) {
      enabled = await preference.set(value);
      if (!enabled) pushContext({ deviceToken: '', baseUrl: '' }); // 关闭偏好即撤下原生直复上下文
      return enabled;
    },

    // 解锁连上后把设备令牌与控制台基址下发原生，供存活本地通知的 RemoteInput 直复回写；
    // 未绑定/关闭偏好时清空。令牌不进通知载荷，只进原生私有偏好。
    async syncReplyContext() {
      if (!has('setReplyContext')) return false;
      if (enabled === false) return pushContext({ deviceToken: '', baseUrl: '' });
      const token = await getDeviceToken();
      if (!token) return pushContext({ deviceToken: '', baseUrl: '' });
      return pushContext({ deviceToken: str(token), baseUrl: str(getBaseUrl()) });
    },

    // 授权失效（401）：清空去重并撤下原生直复上下文，重新绑定后才下发新令牌并重新提醒。
    handleUnauthorized() {
      pushContext({ deviceToken: '', baseUrl: '' });
      notified.clear();
      descriptors.clear();
      sessionsSeeded = false; // 重绑后会话回复重新种子，不对历史会话补发
      return true;
    },

    // 同一 kind:id:revision 只通知一次；descriptor 由契约生成，凭证不进通知载荷。
    publish(descriptor) {
      if (!descriptor || !descriptor.key || !has('notify')) return false;
      if (notified.has(descriptor.key)) return false;
      notified.add(descriptor.key);
      // 直复回传的是 cardId，通知撤销用的是 descriptor.id，两者都要能定位同一 descriptor。
      if (descriptor.id) descriptors.set(str(descriptor.id), descriptor);
      if (descriptor.click?.cardId !== undefined && descriptor.click?.cardId !== null) {
        descriptors.set(str(descriptor.click.cardId), descriptor);
      }
      call('notify', JSON.stringify(descriptor));
      return true;
    },
    publishCard(card) { return this.publish(buildTodoNotification(card)); },
    publishNodeDone(event) {
      if (!isNotifiableNodeEvent(event)) return false;
      return this.publish(buildNodeDoneNotification(event));
    },

    // 待我允许：与 session-reply 同口径——正在看该会话详情时记为已读，离开后不补发同一条。
    publishPermission(session, view = {}) {
      const descriptor = buildPermissionNotification(session);
      if (!descriptor) return false;
      if (!shouldPushSessionReply({ ...view, sessionId: descriptor.sessionId })) {
        notified.add(descriptor.key);
        return false;
      }
      return this.publish(descriptor);
    },

    // 会话新回复：不在推送条件内（正在看该会话）也记为已读，离开后不补发同一条。
    publishSessionReply(session, view = {}) {
      const descriptor = buildSessionReplyNotification(session);
      if (!descriptor) return false;
      if (!shouldPushSessionReply({ ...view, sessionId: descriptor.sessionId })) {
        notified.add(descriptor.key);
        return false;
      }
      return this.publish(descriptor);
    },

    // 会话首轮种子：App 冷启动/页面重载后第一次拿到会话列表，只把已有回复记为已读，不推送，
    // 与原生常驻服务、桌面 CardNotifier 的「重启不刷屏」口径一致。来源不可用（非数组）时不算种子。
    seedSessions(sessions) {
      for (const session of sessions) {
        const descriptor = buildSessionReplyNotification(session);
        if (descriptor) notified.add(descriptor.key);
        const permission = buildPermissionNotification(session);
        if (permission) notified.add(permission.key); // 存量未决权限不刷屏，角标仍计数
      }
      sessionsSeeded = true;
    },

    // 拉取一次状态：开放待办各一条、成功完成节点各一条、会话新回复各一条，角标按开放待办数同步。
    // sessions 传 null 表示本轮没拿到会话列表（接口失败等），既不推送也不消耗首轮种子。
    syncCards(cards, events = [], sessions = null, view = {}) {
      const open = (Array.isArray(cards) ? cards : []).filter(card => str(card?.state).trim() === 'open');
      let sent = 0;
      for (const card of open) if (this.publishCard(card)) sent += 1;
      for (const event of (Array.isArray(events) ? events : [])) if (this.publishNodeDone(event)) sent += 1;
      if (Array.isArray(sessions)) {
        if (!sessionsSeeded) this.seedSessions(sessions);
        else for (const session of sessions) {
          if (this.publishSessionReply(session, view)) sent += 1;
          if (this.publishPermission(session, view)) sent += 1;
        }
      }
      // 角标 = 开放待办 + 有未决权限的会话；会话来源本轮不可用（null）时按待办口径降级。
      this.setBadge(badgeCount(open, Array.isArray(sessions) ? sessions : null));
      return sent;
    },

    // 锁屏直复：撤销对应系统通知、回调 App 刷新本地状态；去重键保留，避免刷新后重发同一事项。
    onReply(cardId, answer) {
      const id = str(cardId);
      const descriptor = descriptors.get(id);
      if (!descriptor) return false;
      call('cancel', str(descriptor.id)); // 原生按 descriptor.id 撤销通知
      descriptors.delete(id);
      if (typeof onRefresh === 'function') {
        try { onRefresh({ cardId: id, answer, descriptor }); }
        catch { /* 刷新失败不影响直复回执 */ }
      }
      return true;
    },

    setBadge(count) {
      const value = Number(count);
      return call('setBadge', Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0);
    },

    // onReply 在原生侧接收的是回调名，不是函数本体；用安全 JS 标识符注册全局回调。
    registerReply(win, callbackName = REPLY_CALLBACK_NAME) {
      if (!has('onReply') || !win || typeof win !== 'object') return false;
      win[callbackName] = (cardId, answer) => this.onReply(cardId, answer);
      call('onReply', callbackName);
      return true;
    },
    unregisterReply(win, callbackName = REPLY_CALLBACK_NAME) {
      if (win && typeof win === 'object') delete win[callbackName];
    },
  };
}

export const OPEN_SESSION_EVENT = 'autoloop:open-session';

// 点击通知回到对应会话页：切到会话 Tab，并经事件 + 待开会话标记交付 sessionId（会话页就绪后用 takePendingSession 自取）。
export function openSessionFromNotification(win, click) {
  if (!win || typeof win !== 'object' || !click || click.page !== 'session') return false;
  const sessionId = str(click.sessionId).trim();
  if (!sessionId) return false;
  try { win.AutoloopNav?.selectTab?.('sessions'); } catch { /* 导航失败不影响通知 */ }
  win.AutoloopPendingSession = sessionId;
  win.AutoloopPendingPermission = str(click.permissionId).trim() || null;
  try {
    const Ctor = win.CustomEvent || globalThis.CustomEvent;
    if (Ctor && typeof win.dispatchEvent === 'function') win.dispatchEvent(new Ctor(OPEN_SESSION_EVENT, { detail: { sessionId } }));
  } catch { /* 同上 */ }
  return true;
}

// 会话页取走待开会话（只取一次）：事件先于会话页就绪到达时也不丢。
export function takePendingSession(win) {
  if (!win || typeof win !== 'object') return null;
  const sessionId = str(win.AutoloopPendingSession).trim();
  win.AutoloopPendingSession = null;
  return sessionId || null;
}

// 会话页进入/离开详情时登记「正在看的会话」：H5 侧供 syncCards 判断，原生侧供前台服务判断，
// 两边都只在 App 前台且停在该会话详情时抑制它的新回复通知。原生桥缺失或抛错只降级，不影响页面。
export function setActiveSession(win, sessionId) {
  if (!win || typeof win !== 'object') return false;
  const id = str(sessionId).trim() || null;
  win.AutoloopActiveSession = id;
  try {
    if (typeof win.AutoloopNotify?.setActiveSession === 'function') {
      const out = win.AutoloopNotify.setActiveSession(id || '');
      if (out && typeof out.catch === 'function') out.catch(() => {});
    }
  } catch { /* 原生桥失败不影响页面 */ }
  return true;
}

function parseLaunchRouteValue(value) {
  const raw = str(value).trim();
  if (!raw) return null;
  const route = JSON.parse(raw);
  return route && typeof route === 'object' && !Array.isArray(route) ? route : null;
}

// 冷启动点击路由：原生在 WebView 就绪前收到点击 Intent，事件会丢，故暂存一份由 H5 挂载后来取（只取一次，兼容同步缓存与异步返回）。
export function takeLaunchRoute(win) {
  if (!win || typeof win !== 'object' || typeof win.AutoloopNotify?.takeLaunchRoute !== 'function') return null;
  try {
    const out = win.AutoloopNotify.takeLaunchRoute();
    if (out && typeof out.then === 'function') {
      return Promise.resolve(out).then(v => {
        try { return parseLaunchRouteValue(v); } catch { return null; }
      }, () => null);
    }
    return parseLaunchRouteValue(out);
  } catch { return null; }
}
