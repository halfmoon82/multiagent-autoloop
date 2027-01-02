// 移动端 App 壳：只做路由与装配。业务逻辑在 mobile/src（视图模型）与 pages/（页面模块）。
// 页面模块由下方清单登记：首屏页立即加载，其余延迟到首屏渲染后；各页导出 mount(ctx)，ctx 含 client / state / hooks。
// 跨页互调一律走 ctx.hooks，不直接 import 其他页面模块。
import {
  ShellState, createTokenStore, createMobileClient, createBiometricGate, parseAndroidBindTarget, androidBindingNeedsMigration, MobileShellError,
  createKeyedSecureStorage, createConsoleRegistry, createReconnectController, attachReconnectLifecycle,
  bootScreen, reconnectStatusText, createStartupTimeline,
  createPullRefreshGesture, createVersionWatcher, extractMobileAssetVersion, isBundledShell,
  readSessionValue, writeSessionValue, restoreTab, REFRESH_TAB_KEY, REFRESH_VERSION_KEY,
  reloadAfterReconnect, TAB_REFRESH_EVENT, createAutoRefresher,
  resolveConsoleRouteLabel, normalizeAndroidStartupLock, decideStartupLockEnable,
} from './shell.mjs';
import { t, initI18n, mountLangButtons, onLangChange } from './i18n.mjs';
import { readAppVersion } from './update.mjs';
import { createScanSession, createUserMediaCamera, SCAN_MESSAGES } from './scan.mjs';
import { createNativeScanSession, nativeScanBridge } from './native-scan.mjs';
import { pickBrowserImage } from './album.mjs';
import { clearSessionsCaches, readSessionsCache, sessionsCacheKey } from './pages/sessions.mjs';

export const MOBILE_PAGES = Object.freeze([
  'core', 'sessions', 'artifacts', 'dag', 'project-filter', 'notify', 'voice', 'font-touch', 'devices', 'admin', 'settings',
]);
// 统一的 import / 懒加载清单（本文件是唯一维护点，其他节点只在这里登记）。
// 首屏页：解锁后立刻 mount（总览、全局筛选、通知角标、字体层、设置入口）。
// 延迟页：首屏渲染后按清单顺序逐个动态 import 并 mount；单页失败只跳过，不影响首屏与其他页。
export const EAGER_PAGES = Object.freeze(['core', 'project-filter', 'notify', 'font-touch', 'settings']);
export const DEFERRED_PAGES = Object.freeze(MOBILE_PAGES.filter(name => !EAGER_PAGES.includes(name)));
const PAGE_LOADERS = {
  core: () => import('./pages/core.mjs'),
  sessions: () => import('./pages/sessions.mjs'),
  artifacts: () => import('./pages/artifacts.mjs'),
  dag: () => import('./pages/dag.mjs'),
  'project-filter': () => import('./pages/project-filter.mjs'),
  notify: () => import('./pages/notify.mjs'),
  voice: () => import('./pages/voice.mjs'),
  'font-touch': () => import('./pages/font-touch.mjs'),
  devices: () => import('./pages/devices.mjs'),
  admin: () => import('./pages/admin.mjs'),
  settings: () => import('./pages/settings.mjs'),
};
// 按需功能模块登记（不预加载）：页面经 hooks.loadFeature(name) 在用到时才 import；失败返回 null，由调用方降级。
export const FEATURE_LOADERS = Object.freeze({
  'design-authorize': () => import('./src/features/design-authorize/index.mjs'),
});

// App 刷新机制（DAG 节点 app-refresh-mechanism）：
// 下拉刷新只作用于根 Tab 顶部；界面版本自检走入口 no-store + ?v= 内容 hash，同源网页变化才整页重载。
// 安装版 App 的原生内置壳界面随包冻结，重载拿不到新界面：版本变化如实提示需更新安装包，不重载、不丢状态。
const PULL_REFRESH_TAB_LABELS = Object.freeze({
  core: '总览', rules: '规则', rounds: '轮次', todos: '待办',
  sessions: '会话', artifacts: '产物', dag: 'DAG',
});
const VERSION_CHECK_INTERVAL_MS = 120000; // 回前台立即探测；后台最多两分钟轻量探测一次
const REFRESH_EVENT = 'autoloop:pull-refresh';

// 默认钩子全部是空操作：未就绪时调用不抛错，后续节点只覆盖自己的钩子。
export function createDefaultHooks() {
  const projectFilterListeners = new Set();
  return {
    attachVoice() {},
    isVoiceActive() { return false; },
    notify: { setBadge() {}, refresh() {} },
    // 待办 Tab 角标（issue #452）：boot 时装配真实渲染；未装配前空操作不抛错。
    tabs: { setTodoBadge() {} },
    openSessionArtifacts() {},
    projectFilter: {
      _listeners: projectFilterListeners,
      current() { return null; },
      onChange(listener) { if (typeof listener !== 'function') return () => {}; projectFilterListeners.add(listener); return () => projectFilterListeners.delete(listener); },
    },
    pushView() {},
    popView() {},
    currentView() { return null; },
    haptic: { tap() {}, success() {} },
    download() {},
    openSettings() {},
    admin: { onShow() {} },
    loadFeature(name) { const load = FEATURE_LOADERS[name]; return load ? load().catch(() => null) : Promise.resolve(null); },
    // 多控制台数据源（首屏列表与设置页共用）；网页单控制台模式下不可管理。
    consoles: {
      available: false,
      list() { return []; },
      current() { return null; },
      async switchConsole() {},
      async removeConsole() {},
      async addConsole() {},
      subscribe() { return () => {}; },
    },
  };
}

// 页面栈：Tab 根页 → 详情 → 产物阅读。有上一级就回上一级，根页才提示二次退出。
export function createViewStack() {
  const views = [];
  return {
    get depth() { return views.length; },
    push(view) { views.push(view); return views.length; },
    pop() { return views.length ? views.pop() : null; },
    current() { return views.length ? views[views.length - 1] : null; },
    clear() { views.length = 0; },
    back() {
      if (views.length) return { action: 'pop', view: views.pop() };
      return { action: 'confirm-exit' };
    },
  };
}

// 返回键二次确认：只在短时间窗内连按两次才退出，且只有 Tab 根页才会走到这里。
export function createBackGuard({ now = () => Date.now(), windowMs = 2500 } = {}) {
  let last = 0;
  return {
    press() {
      const time = now();
      if (last && time - last <= windowMs) { last = 0; return 'exit'; }
      last = time;
      return 'confirm';
    },
    reset() { last = 0; },
  };
}

export function formatMobileCardAnswer(card) {
  if (!card || typeof card !== 'object') return '—';
  const opts = Array.isArray(card.options) ? card.options : [];
  if (Number.isInteger(card.choice) && opts[card.choice] !== undefined) return String(opts[card.choice]);
  if (typeof card.choice === 'string' && /^\d+$/.test(card.choice.trim()) && opts[Number(card.choice.trim())] !== undefined) {
    return String(opts[Number(card.choice.trim())]);
  }
  if (card.answer && typeof card.answer === 'object') {
    const idx = Number(card.answer.choice);
    if (Number.isInteger(idx) && opts[idx] !== undefined) return String(opts[idx]);
    const txt = String(card.answer.text ?? card.answer.choice ?? '').trim();
    if (txt) return txt;
  }
  const direct = String(card.answer ?? card.choice ?? '').trim();
  return direct || '—';
}

function shortProjectLabel(project) {
  const raw = String(project || '').trim().replace(/\/+$/, '');
  if (!raw) return '未识别';
  return raw.split('/').filter(Boolean).pop() || raw;
}

function boot() {
  const $ = id => document.getElementById(id);
  const els = {
    lockScreen: $('lock-screen'), appMain: $('app-main'),
    startupLoadingCard: $('startup-loading-card'), startupGuideCard: $('startup-guide-card'),
    startupGuideEnable: $('startup-guide-enable'), startupGuideSkip: $('startup-guide-skip'), startupGuideStatus: $('startup-guide-status'),
    chkStartupLock: $('chk-startup-lock'), startupLockStatus: $('startup-lock-status'),
    bindCard: $('bind-card'), unlockCard: $('unlock-card'), toast: $('toast'),
    baseUrl: $('base-url'), bindName: $('bind-name'), bindPayload: $('bind-payload'), bindSubmit: $('bind-submit'), bindStatus: $('bind-status'),
    scanBind: $('scan-bind'), albumBind: $('album-bind'), scanCancel: $('scan-cancel'), scanVideo: $('scan-video'), scanStatus: $('scan-status'),
    wifiDiscoverBtn: $('wifi-discover-btn'), wifiDiscoverStatus: $('wifi-discover-status'), wifiPairCode: $('wifi-pair-code'), wifiPairSubmit: $('wifi-pair-submit'),
    pasteBindSubmit: $('paste-bind-submit'), routeModeBadge: $('route-mode-badge'), settingsRouteStatus: $('settings-route-status'),
    unlock: $('unlock'), lockError: $('lock-error'),
    deviceName: $('device-name'), consoleIndicator: $('console-indicator'), connectionStatus: $('connection-status'),
    connectionError: $('connection-error'), reconnect: $('reconnect'), rebind: $('rebind'),
  };

  const state = new ShellState();
  const detectStartupBridge = () => typeof window.AutoloopBiometric?.getStartupLock === 'function';
  const isAndroidNativeHost = () => detectStartupBridge()
    || window.Capacitor?.getPlatform?.() === 'android' || window.Capacitor?.platform === 'android';
  const startupLock = { active: isAndroidNativeHost(), ready: !isAndroidNativeHost(), enabled: false, promptedVersion: '', version: '', hasCredential: false, promptNeeded: false };
  // 原生桥由 Android App（Capacitor 插件）注入；网页回归注入等价的假桥。
  // 原生桥可能在页面脚本之后才被注入（远程页面加载时序），所以每次调用时才去取，不在启动时一次性捕获。
  // 没有桥（普通浏览器）时退回内存，绝不写 localStorage。
  let memoryToken = null;
  const secureStorage = {
    async get() { const bridge = window.AutoloopSecureStorage; return bridge ? bridge.get() : memoryToken; },
    async set(token) { const bridge = window.AutoloopSecureStorage; if (bridge) await bridge.set(token); else memoryToken = token; },
    async remove() { const bridge = window.AutoloopSecureStorage; if (bridge) await bridge.remove(); else memoryToken = null; },
  };
  const legacyTokenStore = createTokenStore({ secureStorage });
  let tokenStore = legacyTokenStore;
  const biometric = createBiometricGate({ bridge: window.AutoloopBiometric || null });
  let client = null;
  let clientBase = null;
  let clientTokens = null;
  let bindMessage = '';
  const bindMessageKey = Symbol('bindMessageKey');
  const fixedBindMessage = key => ({ [bindMessageKey]: key });
  let scanSession = null;
  let bindPending = false;
  let toastTimer = null;

  // ---- 多控制台（console-hub）----
  // App（原生安全存储支持按键分存）时启用多控制台：首屏控制台列表 + 设置页「当前控制台」，凭证按 <host>:device-token 分 key。
  // 网页同源部署（无按键存储）保持单控制台：地址即页面同源，行为与以前一致。
  const hub = { enabled: false, registry: null, storage: null, booted: null, bootedOrigin: null, entered: false, adding: false, storageFailed: false, enterAfterUnlock: false };
  const consoleListeners = new Set();
  // 本地壳下页面 origin 是 https://localhost 而不是控制台：通知后台轮询/通知内回复、产物下载都读
  // window.AutoloopConsoleBase 取控制台地址，多控制台时让它始终跟随当前控制台（没有则清掉）。
  const syncConsoleBase = () => {
    if (!hub.enabled) return;
    const current = hub.registry.currentEntry()?.origin;
    if (current) window.AutoloopConsoleBase = current;
    else delete window.AutoloopConsoleBase;
  };
  const notifyConsoles = () => {
    syncConsoleBase();
    for (const fn of consoleListeners) { try { fn(); } catch { /* 单个订阅者异常不影响其他 */ } }
  };
  // 切换控制台 = 整页重建 shell 连接上下文：页面模块缓存的客户端/数据全部随页面重建，杜绝跨控制台串数据；
  // 会话解锁标记在原生进程内存里，重建后免重复生物识别。
  const enterRequested = window.location.hash === '#enter';
  if (enterRequested) history.replaceState(null, '', window.location.pathname + window.location.search);
  const listStorageKeys = storage => {
    const keys = new Set();
    if (!storage) return keys;
    try {
      const len = Number(storage.length) || 0;
      for (let i = 0; i < len; i += 1) {
        const k = storage.key?.(i);
        if (typeof k === 'string') keys.add(k);
      }
      for (const k of Object.keys(storage)) keys.add(k);
    } catch { /* ignore */ }
    return keys;
  };
  const clearTodoDraftsForOrigin = (origin = '') => {
    const norm = String(origin || '').trim().replace(/\/+$/, '');
    const prefix = norm ? `nomoto-todo-draft:${norm}:` : 'nomoto-todo-draft:';
    try {
      for (const key of listStorageKeys(window.sessionStorage)) {
        if (key.startsWith(prefix)) window.sessionStorage.removeItem(key);
      }
    } catch { /* ignore */ }
    try { hooks?.todos?.clearDrafts?.(norm); } catch { /* ignore */ }
  };
  // 页面级上下文（打开中的会话、输入草稿等 nomoto-* 键）属于原控制台，换控制台时清掉，避免跨控制台串数据。
  const clearPageContext = () => {
    try {
      for (const key of listStorageKeys(window.sessionStorage)) {
        if (key.startsWith('nomoto-')) window.sessionStorage.removeItem(key);
      }
    } catch { /* 存储不可用时页面重建同样不带旧上下文 */ }
    try { hooks?.todos?.clearDrafts?.(''); } catch { /* ignore */ }
  };
  const SESSIONS_CACHE_OWNER_PREFIX = 'autoloop:sessions-cache-owner:v1:';
  const clearOriginSessionsCache = (origin, clearOwner = false) => {
    if (!origin) return;
    try {
      window.localStorage.removeItem(sessionsCacheKey(origin));
      if (clearOwner) window.localStorage.removeItem(`${SESSIONS_CACHE_OWNER_PREFIX}${origin}`);
    } catch { /* 存储不可用 */ }
  };
  const clearRemovedPeerSessionsCache = entry => {
    if (!entry?.origin) return;
    const ownerKey = `${SESSIONS_CACHE_OWNER_PREFIX}${entry.origin}`;
    const consoleKey = entry.consoleId || entry.origin;
    try {
      if (window.localStorage.getItem(ownerKey) === consoleKey) {
        clearOriginSessionsCache(entry.origin, true);
      }
    } catch { /* 存储不可用 */ }
  };
  const syncSessionsCacheOwner = entry => {
    if (!hub.enabled || !entry?.origin) return;
    const ownerKey = `${SESSIONS_CACHE_OWNER_PREFIX}${entry.origin}`;
    const consoleKey = entry.consoleId || entry.origin;
    try {
      const prevOwner = window.localStorage.getItem(ownerKey);
      const sharedOrigin = (hub.registry?.list?.() || []).filter(item => item.origin === entry.origin).length > 1;
      if ((prevOwner && prevOwner !== consoleKey) || (!prevOwner && sharedOrigin)) {
        clearOriginSessionsCache(entry.origin);
      }
      window.localStorage.setItem(ownerKey, consoleKey);
    } catch { /* 存储不可用 */ }
  };
  const clearPeerSwitchSessionsCache = () => {
    if (!hub.enabled || !hub.booted) return;
    const nextConsole = hub.registry?.current?.() || null;
    if (nextConsole === hub.booted) return;
    const nextOrigin = hub.registry?.currentEntry?.()?.origin || null;
    if (hub.bootedOrigin && (!nextOrigin || hub.bootedOrigin === nextOrigin)) {
      clearOriginSessionsCache(hub.bootedOrigin, !nextOrigin);
    }
  };
  const rebuildShell = enter => {
    const clearBeforeReload = () => {
      clearPageContext();
      clearPeerSwitchSessionsCache();
    };
    clearBeforeReload();
    // 页面模块会在 pagehide 时再存一次上下文；本监听晚于它们注册，最后再清一次。
    window.addEventListener('pagehide', clearBeforeReload, { once: true });
    window.location.hash = enter ? 'enter' : '';
    window.location.reload();
  };

  // 网页同源部署时用 location.origin；多控制台 App 由用户添加（不预置任何烧死的地址）。
  els.baseUrl.value = window.AutoloopConsoleBase || window.location.origin;
  const consoleBase = () => (hub.enabled
    ? hub.registry.currentEntry()?.origin
    : (window.AutoloopConsoleBase || els.baseUrl.value || window.location.origin));
  // 页面请求连不上控制台时立即探测；控制器在下方创建，这里按名字延迟引用。
  const onTransportError = () => { void reconnector?.onTransportError(); };
  // 启动计时线：解锁→存储读取→连接探测→首个 API→首渲染，逐段耗时（地址已脱敏）供真机读取：
  // window.__autoloopStartup() 取数组；同时 console.info 一行 JSON（adb logcat 可见）。无凭证、无响应内容。
  const startup = createStartupTimeline({ sink: entry => { try { console.info(`[autoloop-startup] ${JSON.stringify(entry)}`); } catch { /* 日志不可用不影响启动 */ } } });
  window.__autoloopStartup = () => startup.entries();
  startup.mark('boot');
  let mobileCardEpoch = 0;
  let hasInitialContent = false;
  let keepaliveSwitching = false;
  let latestMobileCards = [];
  let activeMobileTodosError = '';
  const mobileSubmittingCards = new Map();
  const mobileInFlightFetch = new Set();
  const mobileAnsweredReceipts = new Map();
  const mobileDismissedIds = new Set();
  let renderMobileDecidedCards = () => {};
  let syncMobileErrorBanners = () => {};
  let showMobileTodosBanner = () => {};
  let syncMobilePostLoadDom = () => {};

  const rawWindowFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;
  let vpnTransport = null;
  let activeRouteMode = 'custom-domain';
  let singleVpnPeerMeta = null;
  let discoveredWifiConsole = null;
  let wifiDiscoverPending = false;
  let wifiDiscoverGeneration = 0;
  const vpnTransportReady = import('./src/features/vpn-bind/index.mjs').then(mod => {
    vpnTransport = mod.createMobileVpnTransport({
      ...(rawWindowFetch ? { fetchImpl: rawWindowFetch } : {}),
      onRouteChange: ({ state: nextRouteState }) => {
        activeRouteMode = nextRouteState || 'custom-domain';
        render();
      },
    });
    return vpnTransport;
  }).catch(() => null);
  const ensureVpnTransport = async () => vpnTransport || vpnTransportReady;

  const currentPeerMeta = () => {
    if (hub.enabled) return hub.registry?.currentEntry?.() || null;
    return singleVpnPeerMeta;
  };

  // 子页面（如 pages/sessions.mjs 的 fetchWithTimeout / globalThis.fetch）直接请求当前控制台 /api/mobile/* 时，
  // 统一收口到当前官方通道 peer 传输（直连优先 -> 官方 vpn-service 中转）；自有域名无 peerId 时零干预原样放行。
  if (rawWindowFetch) {
    window.fetch = (input, init) => {
      const peerMeta = currentPeerMeta();
      if (peerMeta?.peerId && vpnTransport) {
        const urlStr = typeof input === 'string'
          ? input
          : (typeof URL !== 'undefined' && input instanceof URL ? input.toString() : String(input?.url || ''));
        try {
          const parsed = new URL(urlStr, window.location.origin);
          const activeBase = consoleBase();
          const activeOrigin = activeBase ? new URL(activeBase, window.location.origin).origin : null;
          const matchesActivePeer = parsed.origin === activeOrigin
            || (peerMeta.vpnRoute && parsed.origin === new URL(peerMeta.vpnRoute).origin)
            || (peerMeta.lanOrigin && parsed.origin === new URL(peerMeta.lanOrigin).origin);
          if (matchesActivePeer && parsed.pathname.startsWith('/api/mobile/')) {
            const mergedInit = (typeof Request !== 'undefined' && input instanceof Request && !init)
              ? { method: input.method, headers: input.headers }
              : init;
            return vpnTransport.createFetchForConsole(peerMeta)(`${parsed.pathname}${parsed.search}`, mergedInit);
          }
        } catch { /* 非标准 URL 输入原样走原生 fetch */ }
      }
      return rawWindowFetch(input, init);
    };
  }

  const getClient = () => {
    const base = consoleBase();
    const peerMeta = currentPeerMeta();
    const peerFetch = peerMeta?.peerId && vpnTransport ? vpnTransport.createFetchForConsole(peerMeta) : null;
    if (!client || clientBase !== base || clientTokens !== tokenStore) {
      const rawClient = createMobileClient({
        base,
        state,
        tokenStore,
        onTransportError,
        timeline: startup,
        ...(peerFetch ? { fetchImpl: peerFetch } : {}),
        allowPrivateLanHttp: Boolean(peerMeta?.peerId), // 已绑定 peerId 的局域网应用内通道端点才放行私网 http
      }); // 内部强制 HTTPS / 站点根校验
      const origApi = rawClient.api.bind(rawClient);
      rawClient.api = async key => {
        const epochAtStart = mobileCardEpoch;
        try {
          const data = await origApi(key);
          if (state.canShowMain()) hasInitialContent = true;
          if (key === 'state' && data && typeof data === 'object') {
            activeMobileTodosError = '';
            latestMobileCards = Array.isArray(data.cards) ? data.cards : [];
            for (const [id, receipt] of mobileAnsweredReceipts) {
              const found = latestMobileCards.find(item => String(item?.id) === id);
              if (epochAtStart >= receipt.epoch && (!found || found.state === 'closed')) {
                mobileAnsweredReceipts.delete(id);
              }
            }
            for (const id of [...mobileDismissedIds]) {
              const found = latestMobileCards.find(item => String(item?.id) === id);
              if (!found || found.state === 'closed') mobileDismissedIds.delete(id);
            }
            if (state.connection === 'online' && els.connectionError) els.connectionError.textContent = '';
            setTimeout(() => {
              syncMobileErrorBanners('core');
              syncMobilePostLoadDom();
            }, 0);
          } else if (key === 'sessions') {
            setTimeout(() => syncMobileErrorBanners('sessions'), 0);
          } else {
            setTimeout(() => {
              syncMobileErrorBanners(false);
              syncMobilePostLoadDom();
            }, 0);
          }
          return data;
        } catch (err) {
          if (key === 'state') {
            const msg = String(err?.message || err || '读取失败');
            activeMobileTodosError = `读取失败：${msg}`;
            setTimeout(() => showMobileTodosBanner(activeMobileTodosError), 0);
          } else {
            setTimeout(() => {
              syncMobileErrorBanners(false);
              syncMobilePostLoadDom();
            }, 0);
          }
          throw err;
        }
      };
      client = rawClient;
      clientBase = base;
      clientTokens = tokenStore;
    }
    return client;
  };

  const currentRouteLabel = () => {
    const meta = currentPeerMeta();
    return t(resolveConsoleRouteLabel({
      peerId: meta?.peerId || null,
      routeMode: activeRouteMode,
      connection: state.connection,
    }));
  };

  const connectionLabel = (connection = state.connection) => {
    const routeText = currentRouteLabel();
    return ({
      connecting: t('正在连接…'),
      online: t('已安全连接 · {0}', routeText),
      offline: t('网络已断开，等待重连 · {0}', routeText),
      error: t('连接异常，准备重试 · {0}', routeText),
    })[connection] || t('未连接');
  };

  // ---- 路由与接缝 ----
  const hooks = createDefaultHooks();
  hooks.consoles = {
    get available() { return hub.enabled; },
    list() {
      if (hub.enabled) return hub.registry.list();
      try {
        const origin = new URL(consoleBase()).origin;
        return state.token ? [{ origin, name: new URL(origin).host, current: true }] : [];
      } catch { return []; }
    },
    current() { return hub.enabled ? hub.registry.current() : null; },
    fetchForConsole: async (entry, path, init) => {
      if (entry?.peerId) {
        const vt = await ensureVpnTransport();
        if (!vt) throw new Error('控制台连接通道未就绪');
        return vt.createFetchForConsole(entry)(path, init);
      }
      return fetch(new URL(path, entry.origin), init);
    },
    switchConsole: origin => selectConsole(origin),
    removeConsole: origin => removeConsole(origin),
    addConsole: () => startAddConsole(),
    changed: notifyConsoles,
    subscribe(fn) { consoleListeners.add(fn); return () => consoleListeners.delete(fn); },
  };
  // 原生桥缺省时保持空操作；注入后只覆盖对应钩子，不改其他节点的实现。
  if (window.AutoloopHaptics && typeof window.AutoloopHaptics.tap === 'function') hooks.haptic = window.AutoloopHaptics;
  if (window.AutoloopDownload && typeof window.AutoloopDownload.start === 'function') {
    hooks.download = (url, name) => window.AutoloopDownload.start(url, name);
  }
  // 点对点直连 / 官方中转：由原生 VPN 桥探测局域网直连（不可达自动切 HTTPS 中转）并落盘到系统「下载」。
  hooks.downloadVpn = effect => {
    const plugin = window.AutoloopVpn || window.Capacitor?.Plugins?.AutoloopVpn;
    if (!plugin || typeof plugin.downloadArtifact !== 'function') {
      return Promise.resolve({ started: false, reason: 'NO_BRIDGE' });
    }
    return plugin.downloadArtifact({
      consoleId: effect.vpn.consoleId,
      peerId: effect.vpn.peerId,
      lanOrigin: effect.vpn.lanOrigin,
      vpnRoute: effect.vpn.vpnRoute,
      hostPubKeyFp: effect.vpn.hostPubKeyFp,
      vpnTicket: effect.vpn.vpnTicket,
      sessionId: effect.sessionId,
      path: effect.path,
      name: effect.name,
    }).catch(error => ({
      started: false,
      reason: `${String(error?.message || '')} ${String(error?.code || '')}`.trim(),
    }));
  };
  // 产物数据源（artifacts-sync）：全局聚合 / 会话级列表都走设备鉴权移动网关，返回 Promise；
  // 产物页负责异步接管与失败降级，此处不阻塞启动。未绑定时直接空列表——不发起必然 401 的请求，
  // 避免绑定前页面装载产生资源错误噪音（2026-11-24 移动端壳回归实测）。
  hooks.artifacts = () => (state.token ? getClient().artifacts() : Promise.resolve([]));
  hooks.artifactsForSession = sessionId => (state.token ? getClient().sessionArtifacts(sessionId) : Promise.resolve([]));
  const stack = createViewStack();
  const guard = createBackGuard();
  const ctx = {
    // 绑定前不让后台页面用备用地址创建客户端；错误手填值交由 doBind 就地处理。
    get client() { return !state.token || (hub.enabled && !hub.registry.current()) ? null : getClient(); },
    get peerMeta() { return currentPeerMeta(); },
    state,
    hooks,
  };

  // 图标与折叠是全局增强：动态 import 不阻塞首屏（app-startup-perf #293 的诉求），
  // 加载完成后对整个 document 生效；懒加载页面后渲染的卡片由折叠观察器接管，
  // 各页面内部图标由页面 mount 时自渲染（renderIcons 幂等）。
  import('./icons.mjs').then(m => m.renderIcons(document)).catch(() => {});
  import('./collapsible-cards.mjs').then(m => m.observeCollapsibleCards(document)).catch(() => {});
  const tabBar = $('tab-bar');
  const tabs = tabBar ? [...tabBar.querySelectorAll('.tab')] : [];
  // 待办 Tab 条数角标（issue #452）：计数由 core 页待办数据流推送（与通知角标同一个 open 计数），
  // 这里只渲染。渲染模块按需加载；就绪前先记住最新计数，就绪后补齐——不新增轮询，
  // 也不依赖将被 #451 移除的通知轮询桥。
  let todoBadgeCtl = null;
  let pendingTodoBadge = 0;
  hooks.tabs = {
    setTodoBadge(count) {
      pendingTodoBadge = count;
      todoBadgeCtl?.setTodoBadge(count);
    },
  };
  import('./src/features/tab-badge/index.mjs')
    .then(m => { todoBadgeCtl = m.mountTabBadge(tabBar); todoBadgeCtl.setTodoBadge(pendingTodoBadge); })
    .catch(() => {});
  const pageEls = new Map([...document.querySelectorAll('.content .page')].map(el => [el.dataset.page, el]));
  let activeTab = 'core';
  // 设置页不是 Tab，经页面栈进入：栈顶是 settings 时显示设置页，弹出后回到当前 Tab 根页。
  const visiblePage = () => (stack.current()?.id === 'settings' ? 'settings' : activeTab);
  const renderViewState = () => {
    els.appMain.dataset.activeTab = activeTab;
    els.appMain.dataset.viewDepth = String(stack.depth);
    const shown = visiblePage();
    for (const [key, el] of pageEls) el.hidden = key !== shown;
  };
  // 页面可达但不在 Tab 栏的页（产物/DAG）也走 selectTab：不高亮任何 Tab，页面照常显示。
  function selectTab(name) {
    if (!pageEls.has(name) || name === 'settings') return;
    activeTab = name;
    // 界面版本变化整页重载后回到原 Tab：切换时写入会话存储，控制台切换时由 clearPageContext 清掉。
    writeSessionValue(REFRESH_TAB_KEY, name);
    stack.clear();
    guard.reset();
    for (const tab of tabs) tab.setAttribute('aria-selected', String(tab.dataset.tab === name));
    if (name === 'admin') { hooks.admin?.onShow?.(); if (!mounted.has('admin')) void ensurePage('admin').then(() => { if (activeTab === 'admin') hooks.admin?.onShow?.(); }); }
    else if (!mounted.has(name)) void ensurePage(name);
    renderViewState();
  }
  function openSettings() {
    if (stack.current()?.id === 'settings') return;
    guard.reset();
    stack.push({ id: 'settings' });
    renderViewState();
  }
  hooks.openSettings = openSettings;
  els.consoleIndicator.addEventListener('click', () => {
    if (!reconnectPanel.hidden && hub.enabled) openReconnectSwitcher();
    else openSettings();
  });
  // 切换/改名/添加控制台后即时刷新顶栏指示（consoleListeners 由 hooks.consoles 各动作触发）。
  hooks.consoles.subscribe(() => render());
  for (const tab of tabs) tab.addEventListener('click', () => selectTab(tab.dataset.tab));

  hooks.pushView = view => { stack.push(view); renderViewState(); };
  hooks.popView = () => { const view = stack.pop(); renderViewState(); return view; };
  // 栈顶只读：页面据此判断自己登记的子视图是否仍在栈上（避免重复入栈/漏出栈，见会话页 syncNavStack）。
  hooks.currentView = () => stack.current();

  function showToast(text) {
    els.toast.textContent = text;
    els.toast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { els.toast.hidden = true; els.toast.textContent = ''; }, 2200);
  }
  // 原生 MainActivity 把返回键转成 autoloop:back；Capacitor 标准 backbutton 同样受理。
  function onBack() {
    if (!reconnectPanel.hidden && !reconnectSwitcher.hidden) { closeReconnectSwitcher(); return; }
    const step = stack.back();
    if (step.action === 'pop') {
      window.dispatchEvent(new CustomEvent('autoloop:view-popped', { detail: step.view }));
      renderViewState();
      return;
    }
    if (guard.press() === 'confirm') { showToast(t('再按一次退出')); return; }
    if (typeof window.AutoloopApp?.exit === 'function') window.AutoloopApp.exit();
  }
  window.addEventListener('autoloop:back', onBack);
  window.addEventListener('backbutton', onBack);

  // 软键盘高度写进 CSS 变量，供页面固定底部输入栏使用（visualViewport 不可用时保持 0）。
  const syncViewport = () => {
    const vv = window.visualViewport;
    const keyboard = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
    document.documentElement.style.setProperty('--keyboard-height', `${keyboard}px`);
  };
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', syncViewport);
    window.visualViewport.addEventListener('scroll', syncViewport);
    syncViewport();
  }

  // H5 / 原生共用的接缝出口；各页与回归脚本通过这里覆盖钩子与驱动导航。
  window.AutoloopHooks = hooks;
  window.AutoloopNav = {
    pushView: hooks.pushView,
    popView: hooks.popView,
    back: onBack,
    selectTab,
    current: () => stack.current(),
    depth: () => stack.depth,
  };

  // 页面挂载：按名去重；动态 import 失败只记录，页面保持空白，事后再次进入会重试。
  const mounted = new Map();
  function ensurePage(name) {
    if (!PAGE_LOADERS[name]) return Promise.resolve(false);
    if (!mounted.has(name)) {
      const task = PAGE_LOADERS[name]().then(mod => { mod.mount(ctx); return true; }).catch(() => { mounted.delete(name); return false; });
      mounted.set(name, task);
    }
    return mounted.get(name);
  }
  // 首屏页同步顺序 mount，保持原有钩子覆盖顺序；其余页在首屏渲染后的空闲时段逐个加载。
  // 版本自检触发的整页重载后，按会话存储恢复原 Tab（会话页自己的 nomoto-sessions-context 不动）。
  selectTab(restoreTab(tabs.map(tab => tab.dataset.tab), readSessionValue(REFRESH_TAB_KEY), 'core'));
  void (async () => {
    for (const name of EAGER_PAGES) await ensurePage(name);
    const idle = window.requestIdleCallback ? cb => window.requestIdleCallback(cb, { timeout: 500 }) : cb => setTimeout(cb, 0);
    await new Promise(resolve => requestAnimationFrame ? requestAnimationFrame(() => idle(resolve)) : idle(resolve));
    for (const name of DEFERRED_PAGES) await ensurePage(name);
    window.__autoloopPagesReady = true;
    window.dispatchEvent(new CustomEvent('autoloop:pages-ready'));
  })();

  // 主内容区左右滑动切相邻 Tab：与点击共用 selectTab；不支持 PointerEvent 时 feature 自行退化为纯点击。
  // 浏览器里 ./src 指 /mobile/src（与页面模块同一受限目录规则），失败不影响点击切页。
  const content = document.querySelector('.content');
  import('./src/features/tab-swipe/index.mjs').then(({ attachTabSwipe }) => {
    attachTabSwipe({
      surface: content,
      tabOrder: () => tabs.map(tab => tab.dataset.tab),
      getActive: () => activeTab,
      isEnabled: () => stack.depth === 0,
      select: selectTab,
    });
  }).catch(() => {});

  // ---- App 刷新机制（pullRefresh / versionCheck）----
  // 下拉刷新滚动守卫（issue #349）：仅起拉时已到顶、明确向下且非惯性才接管；
  // 会话页上滑浏览历史与长列表滚动浏览不误触；横向由 tab-swipe 与会话行左滑关闭处理，互不拦截。
  const ptrIndicator = document.createElement('div');
  ptrIndicator.id = 'pull-refresh-indicator';
  ptrIndicator.className = 'pull-refresh-indicator';
  ptrIndicator.setAttribute('role', 'status');
  ptrIndicator.setAttribute('aria-live', 'polite');
  const ptrIcon = document.createElement('span');
  ptrIcon.className = 'ptr-icon';
  ptrIcon.textContent = '↓';
  const ptrText = document.createElement('span');
  ptrText.id = 'pull-refresh-label';
  ptrIndicator.append(ptrIcon, ptrText);
  ptrIndicator.hidden = true;
  ptrIndicator.dataset.state = 'idle';
  if (content) content.insertBefore(ptrIndicator, content.firstChild);

  // 滚动守卫的到顶判定：测量异常一律当作「不在顶部」，宁可不触发也不误触。
  const isAtTop = () => {
    try {
      if (content && content.scrollHeight > content.clientHeight + 2) return content.scrollTop <= 1;
      const root = document.scrollingElement || document.documentElement;
      return (root?.scrollTop || 0) <= 1;
    } catch { return false; }
  };
  const ptrShow = (distance, ready, refreshing, text) => {
    ptrIndicator.hidden = false;
    ptrIndicator.dataset.state = refreshing ? 'refreshing' : 'idle';
    ptrText.textContent = text;
    ptrIndicator.classList.add('ptr-visible');
    ptrIndicator.classList.toggle('ptr-ready', Boolean(ready));
    ptrIndicator.classList.toggle('ptr-refreshing', Boolean(refreshing));
    // 跟手阶段去掉过渡，避免每帧 move 都被 180ms 动画拖慢；刷新态恢复过渡。
    ptrIndicator.style.transition = refreshing ? '' : 'none';
    ptrIndicator.style.transform = refreshing
      ? 'translateY(0)'
      : `translateY(${Math.max(-40, Math.min(distance, 40) - 40)}px)`;
  };
  const ptrHide = () => {
    ptrIndicator.hidden = true;
    ptrIndicator.dataset.state = 'idle';
    ptrIndicator.classList.remove('ptr-visible', 'ptr-ready', 'ptr-refreshing');
    ptrIndicator.style.transition = '';
    ptrIndicator.style.transform = '';
  };

  let refreshing = false;
  // 控制台间歇冻结时，一次请求超时就会把连接态打到 error；此时若下拉刷新直接放弃，页面只能靠杀 App
  // 重来（2026-12-02 主人真机反馈）。改为先就地探测一次：连回来就照常刷新当前页。
  let reconnectForRefresh = null;
  const refreshActiveTab = async () => {
    if (refreshing || !state.canShowMain()) return;
    refreshing = true;
    const label = t(PULL_REFRESH_TAB_LABELS[activeTab] || '当前页');
    if (state.connection !== 'online') {
      ptrShow(48, false, true, t('正在重连控制台…'));
      const online = typeof reconnectForRefresh === 'function' ? await reconnectForRefresh() : false;
      if (!online) { refreshing = false; ptrHide(); showToast(t('控制台暂时连不上，稍后会自动重试')); return; }
    }
    ptrShow(48, false, true, t('正在刷新{0}…', label));
    try {
      // 下拉只管当前 Tab：派发带 tab 的刷新事件，各页只响应自己的 Tab（不再广播 online 让所有页一起重载）。
      // 页面通过 detail.track 登记自己的加载，指示器等它们落定（最多 8 秒）再收起，不再固定 600ms 就假装完成。
      const tracked = [];
      window.dispatchEvent(new CustomEvent(TAB_REFRESH_EVENT, { detail: { tab: activeTab, source: 'pull', track: p => { tracked.push(Promise.resolve(p)); } } }));
      hooks.notify?.refresh?.();
      hooks.haptic?.success?.();
      window.dispatchEvent(new CustomEvent(REFRESH_EVENT, { detail: { tab: activeTab } }));
      await Promise.race([Promise.allSettled(tracked), new Promise(resolve => setTimeout(resolve, 8000))]);
      await new Promise(resolve => setTimeout(resolve, 300));
    } finally {
      refreshing = false;
      ptrHide();
    }
  };

  const pull = createPullRefreshGesture();
  const ptrTime = e => (typeof e.timeStamp === 'number' ? e.timeStamp : Date.now());
  // 真机有 TouchEvent 时走非被动 touch 路径：只有它能在到顶下拉时 preventDefault 挡住原生 overscroll。
  // 否则 WebView 会在 pointermove 途中发 pointercancel，手势被吃掉、指示器一闪即没（真机不可见的根因）。
  // pointer 路径保留给鼠标/笔与无 TouchEvent 的旧 WebView。
  const useTouch = typeof window.TouchEvent === 'function'
    && (typeof navigator !== 'undefined' && (navigator.maxTouchPoints > 0 || 'ontouchstart' in window));
  const ptrPoint = e => {
    if (e.touches?.length) return { x: e.touches[0].clientX, y: e.touches[0].clientY };
    if (e.changedTouches?.length) return { x: e.changedTouches[0].clientX, y: e.changedTouches[0].clientY };
    return { x: e.clientX, y: e.clientY };
  };
  // 嵌套纵向滚动区守卫（2026-11-30 误触治理）：手势落在自己可滚动的嵌套容器里
  // （会话转录窗、展开的折叠卡片等）时，那段滚动归容器自己，下拉刷新整段不武装——
  // 否则容器滚到中段时下拉，.content 仍在顶部，56px 就误触刷新。
  const inNestedScroller = target => {
    let el = target instanceof Element ? target : null;
    while (el && el !== content) {
      try {
        const overflowY = getComputedStyle(el).overflowY;
        if ((overflowY === 'auto' || overflowY === 'scroll') && el.scrollHeight > el.clientHeight + 2) return true;
      } catch { /* 测量异常不拦 */ }
      el = el.parentElement;
    }
    return false;
  };
  const ptrBegin = e => {
    if (!state.canShowMain() || stack.depth > 0) return false;
    if (e.touches && e.touches.length > 1) return false;
    const p = ptrPoint(e);
    if (!p || e.target?.closest?.('input, textarea, [contenteditable="true"], .card-expand, .card-expand-retry')) return false;
    if (inNestedScroller(e.target)) return false;
    // 不在顶部也先接管：move 实时重测 atTop，但起拉未到顶或中途离开顶部即永久解除武装，
    // 滚动始终交还浏览器（2026-11-30 误触治理后的语义）。
    return pull.start({ x: p.x, y: p.y, t: ptrTime(e), atTop: isAtTop() });
  };
  const ptrPullLabel = () => t(PULL_REFRESH_TAB_LABELS[activeTab] || '当前页');
  let ptrDragging = false;
  let touchActive = false;
  const onTouchDown = e => {
    if (touchActive) return;
    if (ptrBegin(e)) touchActive = true;
  };
  const onTouchMove = e => {
    if (!touchActive) return;
    const p = ptrPoint(e);
    if (!p) return;
    const r = pull.move({ x: p.x, y: p.y, atTop: isAtTop(), t: ptrTime(e) });
    if (r.disarmed) { ptrHide(); return; } // 已解除武装：收起指示，不冻结在「松开立即刷新」；ptrDragging 保留到松手，维持「拖拽后不当成点击」抑制
    if (!r.pulling) return; // 未到顶：不阻止默认，列表照常滚动（触发失败不阻塞滚动）
    ptrDragging = true;
    if (e.cancelable !== false) e.preventDefault(); // 到顶下拉：挡住原生 overscroll / pointercancel
    ptrShow(r.distance, r.ready, false, r.ready ? t('松开立即刷新{0}', ptrPullLabel()) : t('下拉刷新{0}', ptrPullLabel()));
  };
  const onTouchEnd = e => {
    if (!touchActive) return;
    touchActive = false;
    const r = pull.end({ t: ptrTime(e) });
    const wasDragging = ptrDragging;
    ptrDragging = false;
    if (wasDragging && e.cancelable !== false) e.preventDefault(); // 拖拽后不当成点击
    if (r.fired) void refreshActiveTab();
    else ptrHide();
  };
  const onTouchCancel = () => {
    if (!touchActive) return;
    touchActive = false;
    ptrDragging = false;
    pull.cancel();
    ptrHide();
  };
  let pointerActiveId = null;
  const onPtrDown = e => {
    if (useTouch && e.pointerType === 'touch') return; // 真机 touch 交给上面的非被动监听
    if (pointerActiveId !== null) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (ptrBegin(e)) pointerActiveId = e.pointerId;
  };
  const onPtrMove = e => {
    if (pointerActiveId === null || e.pointerId !== pointerActiveId) return;
    const p = ptrPoint(e);
    if (!p) return;
    const r = pull.move({ x: p.x, y: p.y, atTop: isAtTop(), t: ptrTime(e) });
    if (r.disarmed) { ptrHide(); return; } // 与 touch 路径一致：解除武装即收起指示
    if (!r.pulling) return;
    ptrDragging = true;
    ptrShow(r.distance, r.ready, false, r.ready ? t('松开立即刷新{0}', ptrPullLabel()) : t('下拉刷新{0}', ptrPullLabel()));
  };
  const onPtrUp = e => {
    if (pointerActiveId === null || e.pointerId !== pointerActiveId) return;
    const r = pull.end({ t: ptrTime(e) });
    const wasDragging = ptrDragging;
    pointerActiveId = null;
    ptrDragging = false;
    if (wasDragging && e.cancelable !== false) e.preventDefault();
    if (r.fired) void refreshActiveTab();
    else ptrHide();
  };
  const onPtrCancel = e => {
    if (pointerActiveId === null || e.pointerId !== pointerActiveId) return;
    pointerActiveId = null;
    ptrDragging = false;
    pull.cancel();
    ptrHide();
  };
  if (content) {
    // 非被动 touch 监听是真机可用的关键；pointer 监听服务鼠标/笔与旧 WebView。
    content.addEventListener('touchstart', onTouchDown, { passive: false });
    content.addEventListener('touchmove', onTouchMove, { passive: false });
    content.addEventListener('touchend', onTouchEnd, { passive: false });
    content.addEventListener('touchcancel', onTouchCancel, { passive: false });
    content.addEventListener('pointerdown', onPtrDown);
    content.addEventListener('pointermove', onPtrMove);
    content.addEventListener('pointerup', onPtrUp);
    content.addEventListener('pointercancel', onPtrCancel);
  }

  // 界面版本自检：入口 no-store + ?v= 内容 hash；回前台/定时轻量探测，变化即整页重载拿新界面。
  // 当前 tab 已写入 REFRESH_TAB_KEY，会话页的 nomoto-sessions-context 不动，重载后回到原位置。
  const getVersionEntryUrl = () => {
    const base = consoleBase();
    if (!base) return null;
    try { return new URL('/mobile/index.html', base).toString(); }
    catch { return null; }
  };
  const versionCheck = createVersionWatcher({
    getEntryUrl: getVersionEntryUrl,
    baseline: extractMobileAssetVersion(document.documentElement.outerHTML),
    intervalMs: VERSION_CHECK_INTERVAL_MS,
    onChanged: ({ version }) => {
      try {
        if (readSessionValue(REFRESH_VERSION_KEY) === version) return; // 已处理过该版本，防重复提示/循环
        writeSessionValue(REFRESH_VERSION_KEY, version);
      } catch { /* 存储不可用仍继续，至多多一次 */ }
      // 原生内置壳：界面随安装包冻结，重载只会重放随包资源，拿不到控制台新界面。
      // 如实提示需更新安装包，不伪称已切换，也不重载丢掉当前 tab 与输入。
      if (isBundledShell(window.location.href, consoleBase())) {
        showToast(t('控制台界面已更新，请更新安装包以获得新界面'));
        return;
      }
      // 网页同源部署：入口 ?v= 来自服务端改写，整页重载可拿到新界面。
      showToast(t('控制台界面已更新，自动为你切换到新版…'));
      setTimeout(() => { window.location.reload(); }, 600);
    },
  });
  versionCheck.start();
  void versionCheck.check();
  // 定时自动刷新当前 Tab（与网页控制台双端一致）：可见、在线、不在输入时按各 Tab 间隔派发；
  // 下拉刷新是兜底，同一事件、只管当前 Tab。输入中（焦点在输入框/文本域）不刷新，避免打断编辑。
  const autoRefresher = createAutoRefresher({
    getTab: () => visiblePage(),
    isActive: () => state.canShowMain() && !state.needsBind && state.connection === 'online' && stack.depth === 0,
    isVisible: () => document.visibilityState !== 'hidden',
    isTyping: () => { const el = document.activeElement; return Boolean(el && el.matches?.('input, textarea, [contenteditable="true"]')); },
    dispatch: detail => window.dispatchEvent(new CustomEvent(TAB_REFRESH_EVENT, { detail })),
  });
  autoRefresher.start();
  const onVersionForeground = () => {
    autoRefresher.nudge();
    void versionCheck.onForeground();
    // 回前台按开放决策卡 + 未决权限会话重新校准桌面角标；桥不可用（网页版）时钩子静默降级。
    try { void hooks.notify?.refresh?.({ force: true }); } catch { /* 角标校准失败不影响回前台 */ }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'hidden') onVersionForeground();
  });
  window.addEventListener('resume', onVersionForeground);

  // ---- 首屏控制台列表（console-picker）与重连页（reconnect）：运行时创建，文本一律 textContent ----
  const make = (tag, props = {}, text) => {
    const el = document.createElement(tag);
    Object.assign(el, props);
    if (text !== undefined) el.textContent = text;
    return el;
  };
  const picker = make('div', { id: 'console-picker', className: 'card', hidden: true });
  const pickerList = make('div', { id: 'console-picker-list' });
  const pickerAdd = make('button', { id: 'console-add', type: 'button' }, '＋ 添加新控制台');
  const pickerError = make('p', { id: 'console-picker-error', className: 'status error' });
  pickerError.setAttribute('role', 'alert');
  const pickerTitle = make('h2');
  const pickerHint = make('p', { className: 'hint' });
  picker.append(pickerTitle, pickerHint, pickerList, pickerAdd, pickerError);
  els.unlockCard.after(picker);
  const addCancel = make('button', { id: 'console-add-cancel', type: 'button', hidden: true }, '返回控制台列表');
  els.bindCard.append(addCancel);
  const updatePickerLanguage = () => {
    pickerTitle.textContent = t('选择控制台');
    pickerHint.textContent = t('解锁一次，管理全部已绑定的控制台');
    pickerAdd.textContent = t('＋ 添加新控制台');
    addCancel.textContent = t('返回控制台列表');
  };
  updatePickerLanguage();
  onLangChange(updatePickerLanguage);

  const reconnectBanner = make('p', { id: 'reconnect-banner', className: 'reconnect-banner', hidden: true });
  reconnectBanner.setAttribute('role', 'status');
  const keepaliveBanner = make('div', { id: 'keepalive-banner', className: 'reconnect-banner keepalive-banner', hidden: true });
  keepaliveBanner.setAttribute('data-keepalive-banner', '');
  keepaliveBanner.setAttribute('role', 'status');
  const keepaliveText = make('span', { className: 'keepalive-banner-text' }, '连接中断，正在自动重连（已保留当前页面与输入草稿）');
  const keepaliveActions = make('span', { className: 'reconnect-actions keepalive-banner-actions' });
  const keepaliveRetry = make('button', { id: 'keepalive-retry', type: 'button', className: 'primary' }, '立即重试');
  const keepaliveSwitch = make('button', { id: 'keepalive-switch', type: 'button' }, '切换控制台');
  keepaliveActions.append(keepaliveRetry, keepaliveSwitch);
  keepaliveBanner.append(keepaliveText, keepaliveActions);
  const reconnectPanel = make('div', { id: 'reconnect-panel', className: 'reconnect-panel card', hidden: true });
  const reconnectNow = make('button', { id: 'reconnect-now', type: 'button', className: 'primary' }, '立即重试');
  const reconnectSwitch = make('button', { id: 'reconnect-switch', type: 'button' }, '切换控制台');
  const reconnectFeedback = make('p', { id: 'reconnect-feedback', className: 'reconnect-error', hidden: true });
  reconnectFeedback.setAttribute('role', 'status');
  const reconnectActions = make('div', { className: 'reconnect-actions' });
  reconnectActions.append(reconnectNow, reconnectSwitch);
  const reconnectRetry = make('div');
  const reconnectErrorText = make('p', { className: 'reconnect-error' });
  const reconnectHint = make('p', { className: 'hint' });
  reconnectRetry.append(
    reconnectErrorText,
    reconnectActions,
    reconnectFeedback,
    reconnectHint,
  );
  const reconnectSwitcher = make('div', { hidden: true });
  const reconnectList = make('div', { id: 'reconnect-console-list' });
  const reconnectBack = make('button', { type: 'button' }, '返回连不上页');
  const reconnectSwitchError = make('p', { id: 'reconnect-switch-error', className: 'status error' });
  reconnectSwitchError.setAttribute('role', 'alert');
  const reconnectTitle = make('h2');
  reconnectSwitcher.append(reconnectTitle, reconnectList, reconnectSwitchError, reconnectBack);
  const updateReconnectLanguage = () => {
    keepaliveSwitch.textContent = t('切换控制台');
    reconnectSwitch.textContent = t('切换控制台');
    reconnectBack.textContent = t('返回连不上页');
    reconnectTitle.textContent = t('选择控制台');
    reconnectErrorText.textContent = t('长时间连不上：已切换到中台不可达。原页面状态已保留。');
    reconnectHint.textContent = t('恢复后自动回到原来的页面，不停留在错误页。');
  };
  updateReconnectLanguage();
  onLangChange(updateReconnectLanguage);
  reconnectPanel.append(reconnectRetry, reconnectSwitcher);
  reconnectSwitch.addEventListener('click', openReconnectSwitcher);
  reconnectBack.addEventListener('click', () => { keepaliveSwitching = false; closeReconnectSwitcher(); render(); reconnectSwitch.focus(); });
  keepaliveRetry.addEventListener('click', () => { void reconnector.manualRetry().catch(() => {}); });
  keepaliveSwitch.addEventListener('click', () => {
    if (hub.enabled) {
      keepaliveSwitching = true;
      render();
      openReconnectSwitcher();
    } else {
      openSettings();
    }
  });
  const contentEl = document.querySelector('.content');
  if (contentEl) { contentEl.before(reconnectBanner); contentEl.before(keepaliveBanner); contentEl.before(reconnectPanel); }

  // 首屏与重连列表复用设置页渲染，保留页面模块的懒加载（#293）。
  function renderPicker() {
    pickerError.textContent = '';
    void PAGE_LOADERS.settings().then(settingsPage => {
      if (picker.hidden) return;
      settingsPage.renderConsoleList(pickerList, {
        consoles: hub.enabled ? hub.registry.list() : [],
        onSelect: origin => { void selectConsole(origin).catch(error => { pickerError.textContent = error?.message || t('切换失败，请重试'); }); },
      });
    }).catch(() => { pickerError.textContent = t('控制台列表加载失败，请重试'); });
  }

  let switchingFromReconnect = false;
  function openReconnectSwitcher() {
    if (!reconnectSwitcher.hidden) return;
    reconnectRetry.hidden = true;
    reconnectSwitcher.hidden = false;
    reconnectSwitchError.textContent = '';
    void PAGE_LOADERS.settings().then(settingsPage => {
      if (reconnectSwitcher.hidden) return;
      settingsPage.renderConsoleList(reconnectList, {
        consoles: hooks.consoles.list(),
        currentHint: '当前 · 连不上',
        onSelect: async origin => {
          if (switchingFromReconnect || origin === hub.registry.current()) return;
          switchingFromReconnect = true;
          reconnectSwitchError.textContent = '';
          try { await selectConsole(origin, { requireBound: true }); }
          catch (error) { reconnectSwitchError.textContent = error?.message || t('切换失败，请重试'); }
          finally { switchingFromReconnect = false; }
        },
      });
    }).catch(() => { reconnectSwitchError.textContent = t('控制台列表加载失败，请返回后重试'); });
    reconnectBack.focus();
  }
  function closeReconnectSwitcher() {
    reconnectSwitcher.hidden = true;
    reconnectRetry.hidden = false;
  }

  function hasKeepaliveContent(showMain) {
    if (!showMain || state.needsBind) return false;
    if (hasInitialContent) return true;
    try { if (hooks.todos?.hasDrafts?.()) return true; } catch { /* ignore */ }
    const origin = String(consoleBase() || '').trim().replace(/\/+$/, '');
    if (origin) {
      try { if (readSessionsCache(window.localStorage, origin)) return true; } catch { /* ignore */ }
    }
    const draftPrefix = origin ? `nomoto-todo-draft:${origin}:` : 'nomoto-todo-draft:';
    for (const k of listStorageKeys(window.sessionStorage)) {
      if (k.startsWith(draftPrefix)) return true;
    }
    if (contentEl) {
      if (contentEl.querySelector?.('[data-card-id], .core-card, .sessions-item, .sessions-row, .sessions-question-card')) return true;
      for (const field of contentEl.querySelectorAll?.('textarea, [data-card-text], [data-inline-prompt-input], .sessions-composer-input, .sessions-question-input') || []) {
        if (typeof field.value === 'string' && field.value.trim()) return true;
      }
    }
    return false;
  }

  let firstRenderMarked = false;
  function render() {
    const screen = bootScreen({
      hub: hub.enabled, phase: state.phase,
      bound: Boolean(state.token) && !state.needsBind,
      consoles: hub.enabled ? hub.registry.list().length : 0,
      entered: hub.entered, adding: hub.adding, storageFailed: hub.storageFailed,
      startup: startupLock.active ? { ready: startupLock.ready, enabled: startupLock.enabled, promptNeeded: startupLock.promptNeeded } : null,
    });
    const showMain = screen === 'main' && state.canShowMain();
    if (showMain && !firstRenderMarked) { firstRenderMarked = true; startup.mark('first-render'); }
    els.lockScreen.hidden = showMain;
    els.appMain.hidden = !showMain;
    // 锁屏几态：添加（绑定）卡 / 解锁卡 / 控制台列表，同一时刻只显示一块。
    if (els.startupLoadingCard) els.startupLoadingCard.hidden = screen !== 'startup-loading';
    if (els.startupGuideCard) els.startupGuideCard.hidden = screen !== 'startup-guide';
    if (els.chkStartupLock && document.activeElement !== els.chkStartupLock) els.chkStartupLock.checked = Boolean(startupLock.enabled);
    const bindHint = document.getElementById('bind-security-hint');
    if (bindHint) bindHint.hidden = screen !== 'bind';
    els.bindCard.hidden = screen !== 'bind';
    els.unlockCard.hidden = screen !== 'unlock';
    picker.hidden = screen !== 'picker';
    if (screen === 'picker') renderPicker();
    addCancel.hidden = !(hub.enabled && hub.adding && state.canShowMain() && hub.registry.list().length > 0);
    const view = reconnector.view();
    if (!showMain || state.needsBind) {
      keepaliveSwitching = false;
      reconnectBanner.hidden = true;
      reconnectBanner.textContent = '';
      keepaliveBanner.hidden = true;
      reconnectPanel.hidden = true;
      closeReconnectSwitcher();
      if (contentEl) { contentEl.classList.remove('connection-stale'); contentEl.style.opacity = ''; }
      if (contentEl) contentEl.hidden = true;
    } else {
      if (view.connection === 'online') {
        hasInitialContent = true;
        keepaliveSwitching = false;
      }
      // 首次连接中不算重连；失败过（error/offline）或第二次起的探测才显示「重连中」。
      // 离线计时统一（PRD R1）：连续约 15 秒没有任何成功响应前不出任何重连提示，内容照常。
      const reconnecting = view.connection !== 'online' && Boolean(view.alert);
      const keepAlive = hasKeepaliveContent(showMain);
      const failure = view.manualError;
      const feedback = failure ? t('{0} 重试失败：{1}', failure.at.toLocaleTimeString('zh-CN', { hourCycle: 'h23' }), failure.message) : '';
      if (reconnectFeedback.textContent !== feedback) reconnectFeedback.textContent = feedback;
      reconnectFeedback.hidden = !failure;
      const statusText = reconnecting ? reconnectStatusText(view, t) : '';
      const showKeepalive = reconnecting && keepAlive;
      keepaliveBanner.hidden = !showKeepalive;
      keepaliveRetry.disabled = view.manualRetrying;
      keepaliveRetry.textContent = view.manualRetrying ? t('正在重试…') : t('立即重试');
      const consoleLabel = (hooks.consoles?.list?.() || []).find(item => item.current)?.name || t('控制台');
      const reason = view.alert === 'network'
        ? t('手机网络不通：请检查 Wi-Fi 或移动数据，恢复后自动刷新')
        : t('控制台没有回应：{0} 已 15 秒无响应，可能休眠、断电或断网', consoleLabel);
      const bannerMsg = failure
        ? t('{0}（{1}）· 已保留当前页面与输入草稿', reason, feedback)
        : t('{0} · 已保留当前页面与输入草稿', reason);
      if (keepaliveText.textContent !== bannerMsg) keepaliveText.textContent = bannerMsg;
      reconnectBanner.hidden = !reconnecting || showKeepalive;
      reconnectBanner.textContent = statusText;
      reconnectPanel.hidden = keepAlive
        ? !(showKeepalive && keepaliveSwitching)
        : !reconnecting;
      if (reconnectPanel.hidden) closeReconnectSwitcher();
      reconnectSwitch.hidden = !hub.enabled;
      reconnectNow.disabled = view.manualRetrying;
      reconnectNow.textContent = view.manualRetrying ? t('正在重试…') : t('立即重试');
      if (contentEl) contentEl.hidden = keepAlive ? false : !reconnectPanel.hidden;
      // 超时后内容保留但变浅；任何一次成功立即恢复。
      if (contentEl) { contentEl.classList.toggle('connection-stale', showKeepalive); contentEl.style.opacity = showKeepalive ? '0.55' : ''; }
    }
    els.bindStatus.textContent = bindMessage?.[bindMessageKey] ? t(bindMessage[bindMessageKey]) : bindMessage;
    for (const button of document.querySelectorAll('#app-main [data-dismiss-banner]')) {
      button.title = t('关闭报错');
      button.setAttribute('aria-label', t('关闭报错'));
    }
    els.lockError.textContent = state.lockError?.[bindMessageKey] ? t(state.lockError[bindMessageKey]) : state.lockError || '';
    els.deviceName.textContent = state.device?.name || t('未绑定设备');
    // 当前控制台常显（2026-12-05 主人定，设计稿 docs/2026-12-05-app-header-console-indicator.md）：
    // 与设置页「当前控制台」同一数据源，自定义名优先、缺省地址；未绑定不显示。
    const currentConsole = (hooks.consoles?.list?.() || []).find(item => item.current) || null;
    const consoleName = currentConsole ? String(currentConsole.name || currentConsole.origin || '') : '';
    els.consoleIndicator.hidden = !consoleName;
    if (consoleName) {
      const label = t('控制台：{0}', consoleName);
      if (els.consoleIndicator.textContent !== label) els.consoleIndicator.textContent = label;
      els.consoleIndicator.title = String(currentConsole.origin || consoleName);
    }
    const routeBadgeText = currentRouteLabel();
    if (els.routeModeBadge) {
      els.routeModeBadge.hidden = !showMain;
      if (els.routeModeBadge.textContent !== routeBadgeText) els.routeModeBadge.textContent = routeBadgeText;
    }
    if (els.settingsRouteStatus) {
      const nextSettingsRoute = t('当前链路状态：{0}', routeBadgeText);
      if (els.settingsRouteStatus.textContent !== nextSettingsRoute) els.settingsRouteStatus.textContent = nextSettingsRoute;
    }
    // 宽限期内失败不改顶栏圆点与文字：已有内容时仍显示在线，首连时显示正在连接。
    const inGrace = ['error', 'offline'].includes(state.connection) && !view.alert && !state.needsBind;
    const shownConnection = inGrace ? (hasInitialContent ? 'online' : 'connecting') : state.connection;
    els.connectionStatus.setAttribute('aria-label', connectionLabel(shownConnection));
    els.connectionStatus.title = connectionLabel(shownConnection);
    els.connectionStatus.dataset.state = shownConnection;
    els.connectionError.textContent = ['error', 'offline'].includes(shownConnection) ? (state.error || '') : '';
    els.unlock.disabled = state.phase === 'unlocking';
    renderViewState();
  }

  // 连接探测与断联重连统一交给控制器：退避自动重连、回前台立即探测、页面请求失败立即探测、在线心跳；
  // 地址非法/授权失效/未绑定不排重试（shouldAutoRetry）。401 由 session() 清凭证回锁定。
  const reconnect = () => { reconnector.start(); return reconnector.attempt(); };
  const cancelRetry = () => reconnector.stop();

  for (const mode of ['wifi', 'remote']) {
    $(`bind-tab-${mode}`)?.addEventListener('click', () => {
      wifiDiscoverGeneration += 1;
      discoveredWifiConsole = null;
      if (els.wifiDiscoverStatus) els.wifiDiscoverStatus.textContent = '';
      for (const choice of ['wifi', 'remote']) $(`bind-tab-${choice}`)?.setAttribute('aria-selected', String(choice === mode));
      const wifiBox = $('wifi-pair-box');
      const remoteBox = $('bind-remote');
      if (wifiBox) wifiBox.hidden = mode !== 'wifi';
      if (remoteBox) remoteBox.hidden = mode !== 'remote';
    });
  }

  // 手工粘贴与扫码共用同一条绑定路径：一次性载荷只在内存里流转，不写日志/存储。
  // 多控制台：添加 = 在该地址上绑定；绑定成功才写入清单（地址非法/不可达不写入，就地报错）。
  async function bindHubConsole(payloadText, targetMeta) {
    const wasUnlocked = state.canShowMain();
    await hub.registry.addConsole({
      base: targetMeta.route,
      peerId: targetMeta.peerId,
      hostPubKeyFp: targetMeta.fp,
      vpnRoute: targetMeta.route,
    }, async (_origin, consoleTokens) => {
      const vt = await ensureVpnTransport();
      if (!vt) throw new MobileShellError('VPN_UNAVAILABLE', t('官方通道模块未就绪，请重试'));
      const res = await vt.bindWithBackupOrQr({
        payloadText,
        name: els.bindName.value || 'Android 设备',
        platform: 'Android',
      });
      if (typeof res?.deviceToken !== 'string' || !res.deviceToken) throw new MobileShellError('BIND_FAILED', t('绑定失败：未取得设备凭证'));
      await consoleTokens.set(res.deviceToken);
      state.setToken(res.deviceToken);
      return res;
    });
    notifyConsoles();
    if (wasUnlocked) {
      // 已解锁时添加：新控制台即当前，整页重建连接上下文并直接进入，免重复生物识别。
      rebuildShell(true);
      return fixedBindMessage('绑定成功，正在切换到新控制台…');
    }
    tokenStore = hub.registry.tokenStoreFor(hub.registry.current());
    if (!hub.booted) {
      hub.booted = hub.registry.current(); // 首启：本页还没连过任何控制台，无需重建
      hub.bootedOrigin = hub.registry.currentEntry()?.origin || null;
    }
    hub.adding = false;
    hub.enterAfterUnlock = true;
    return fixedBindMessage('绑定成功，请通过系统验证解锁');
  }

  async function doBind(payloadText) {
    if (bindPending || scanSession || els.bindSubmit.disabled) return false;
    bindPending = true;
    els.bindSubmit.disabled = true; // 同时也是「有绑定请求在途」的唯一标记：期间不允许开始新的扫码
    els.scanBind.disabled = true;
    els.albumBind.disabled = true;
    bindMessage = '';
    render();
    try {
      const target = parseAndroidBindTarget(payloadText);
      if (target.base) {
        els.baseUrl.value = target.base;
        // 单控制台壳可能有旧注入值；新码携带的目标同样优先于它。
        if (!hub.enabled) window.AutoloopConsoleBase = target.base;
      }
      if (hub.enabled) bindMessage = await bindHubConsole(payloadText, target);
      else {
        const vt = await ensureVpnTransport();
        if (!vt) throw new MobileShellError('VPN_UNAVAILABLE', t('官方通道模块未就绪，请重试'));
        const res = await vt.bindWithBackupOrQr({
          payloadText,
          name: els.bindName.value || 'Android 设备',
          platform: 'Android',
        });
        if (typeof res?.deviceToken !== 'string' || !res.deviceToken) throw new MobileShellError('BIND_FAILED', t('绑定失败：未取得设备凭证'));
        await tokenStore.set(res.deviceToken);
        state.setToken(res.deviceToken);
        singleVpnPeerMeta = res;
        activeRouteMode = 'relay';
        client = null;
        bindMessage = fixedBindMessage('绑定成功，请通过系统验证解锁');
      }
      els.bindPayload.value = ''; // 一次性二维码内容不留在输入框里
      hub.storageFailed = false;
      state.lockError = null;
      render();
      await tryAutomaticUnlock();
      return true;
    } catch (error) {
      bindMessage = error?.message || fixedBindMessage('绑定失败，请检查二维码是否有效或已过期');
      render();
      return false;
    } finally {
      bindPending = false;
      els.bindSubmit.disabled = false;
      if (!scanSession) els.scanBind.disabled = false; // 请求落定后才允许重新扫码；扫码进行中则保持由扫码会话管理
      if (!scanSession) els.albumBind.disabled = false;
    }
  }

  els.bindSubmit.addEventListener('click', () => {
    if (bindPending || scanSession) return;
    showScanStatus('');
    void doBind(els.bindPayload.value);
  });

  els.pasteBindSubmit?.addEventListener('click', async () => {
    if (bindPending || scanSession) return;
    showScanStatus('');
    let code = els.bindPayload.value.trim();
    if (!code && navigator.clipboard?.readText) {
      try {
        code = (await navigator.clipboard.readText()).trim();
        if (code) els.bindPayload.value = code;
      } catch { /* 无剪贴板权限时由输入框承接 */ }
    }
    void doBind(code);
  });

  els.wifiDiscoverBtn?.addEventListener('click', async () => {
    if (wifiDiscoverPending || bindPending || scanSession) return;
    wifiDiscoverPending = true;
    const generation = ++wifiDiscoverGeneration;
    discoveredWifiConsole = null;
    els.wifiDiscoverBtn.disabled = true;
    if (els.wifiPairSubmit) els.wifiPairSubmit.disabled = true;
    if (els.wifiDiscoverStatus) els.wifiDiscoverStatus.textContent = t('正在扫描同 Wi-Fi 控制台…');
    try {
      const vt = await ensureVpnTransport();
      if (!vt) throw new Error(t('连接通道未就绪，请重试'));
      const res = await vt.discoverWifi();
      if (generation !== wifiDiscoverGeneration) return;
      if (res?.found) {
        discoveredWifiConsole = res;
        if (els.wifiDiscoverStatus) els.wifiDiscoverStatus.textContent = t('已发现同 Wi-Fi 控制台：「{0}」，请输入 6 位对位码', res.consoleName || t('NoMoTo 控制台'));
      } else if (els.wifiDiscoverStatus) {
        els.wifiDiscoverStatus.textContent = t('未发现开启 10 分钟配对窗口的同 Wi-Fi 控制台（也可直接粘贴完整备用绑定码）');
      }
    } catch (error) {
      if (generation === wifiDiscoverGeneration && els.wifiDiscoverStatus) els.wifiDiscoverStatus.textContent = error?.message || t('局域网扫描失败，请改用备用绑定码粘贴连接');
    } finally {
      wifiDiscoverPending = false;
      els.wifiDiscoverBtn.disabled = false;
      if (els.wifiPairSubmit) els.wifiPairSubmit.disabled = false;
    }
  });

  els.wifiPairSubmit?.addEventListener('click', async () => {
    if (wifiDiscoverPending || bindPending || scanSession) return;
    const vt = await ensureVpnTransport();
    if (wifiDiscoverPending || bindPending || scanSession) return;
    if (!vt) { bindMessage = fixedBindMessage('连接通道未就绪，请重试'); render(); return; }
    const pin = (els.wifiPairCode?.value || '').replace(/[\s-]+/g, '');
    bindPending = true;
    if (els.wifiPairSubmit) els.wifiPairSubmit.disabled = true;
    els.bindSubmit.disabled = true;
    els.scanBind.disabled = true;
    els.albumBind.disabled = true;
    bindMessage = '';
    render();
    try {
      if (!/^\d{6}$/.test(pin)) { bindMessage = fixedBindMessage('请输入 6 位对位码'); render(); return; }
      const targetWifi = discoveredWifiConsole || await vt.discoverWifi();
      discoveredWifiConsole = null;
      if (!targetWifi?.found) { bindMessage = fixedBindMessage('未发现同一 Wi-Fi 的控制台，请确认对位码已生成'); render(); return; }
      const res = await vt.pairWithSixDigitCode({
        pairCode: pin,
        name: els.bindName.value || 'Android 设备',
        platform: 'Android',
        host: targetWifi?.host,
        tcpPort: targetWifi?.tcpPort,
        udpPort: targetWifi?.udpPort,
      });
      if (typeof res?.deviceToken !== 'string' || !res.deviceToken || !res.peerId) { bindMessage = fixedBindMessage('绑定失败：未取得设备凭证'); render(); return; }
      const targetOrigin = res.lanOrigin || res.vpnRoute || window.location.origin;
      if (hub.enabled) {
        const wasUnlocked = state.canShowMain();
        await hub.registry.addConsole({
          base: targetOrigin,
          name: res.consoleName || undefined,
          peerId: res.peerId,
          hostPubKeyFp: res.hostPubKeyFp,
          lanOrigin: res.lanOrigin,
          vpnRoute: res.vpnRoute,
        }, async (_origin, consoleTokens) => {
          await consoleTokens.set(res.deviceToken);
          state.setToken(res.deviceToken);
          return res;
        });
        notifyConsoles();
        if (wasUnlocked) {
          activeRouteMode = res.lanOrigin ? 'p2p' : 'relay';
          client = null;
          if (els.wifiPairCode) els.wifiPairCode.value = '';
          bindMessage = fixedBindMessage('同 Wi-Fi 6 位码配对成功，正在切换到新控制台…');
          rebuildShell(true);
          return;
        }
        tokenStore = hub.registry.tokenStoreFor(hub.registry.current());
        if (!hub.booted) {
          hub.booted = hub.registry.current();
          hub.bootedOrigin = hub.registry.currentEntry()?.origin || null;
        }
        hub.adding = false;
        hub.enterAfterUnlock = true;
      } else {
        await tokenStore.set(res.deviceToken);
        state.setToken(res.deviceToken);
        singleVpnPeerMeta = res;
        window.AutoloopConsoleBase = targetOrigin;
        els.baseUrl.value = targetOrigin;
      }
      activeRouteMode = res.lanOrigin ? 'p2p' : 'relay';
      client = null;
      if (els.wifiPairCode) els.wifiPairCode.value = '';
      hub.storageFailed = false;
      state.lockError = null;
      bindMessage = fixedBindMessage('同 Wi-Fi 6 位码配对成功，请通过系统验证解锁');
      render();
      await tryAutomaticUnlock();
    } catch (error) {
      const raw = String(error?.message || '').replace(/autoloop:\/\/bind\S*|[0-9a-f]{64}/gi, '').trim();
      bindMessage = raw || fixedBindMessage('6 位对位码验证失败，请核对电脑屏幕上的数字');
      render();
    } finally {
      bindPending = false;
      if (els.wifiPairSubmit) els.wifiPairSubmit.disabled = false;
      els.bindSubmit.disabled = false;
      if (!scanSession) els.scanBind.disabled = false;
      if (!scanSession) els.albumBind.disabled = false;
    }
  });

  // 取景框收起后文案会上移：把状态行滚进可视区，保证失败原因手机上看得见（非浏览器环境无此方法时忽略）。
  let scanStatusValue = '';
  const showScanStatus = value => {
    scanStatusValue = value;
    const text = typeof value === 'function' ? value() : value;
    els.scanStatus.textContent = text;
    els.scanStatus.dataset.state = text ? 'shown' : '';
    if (text) { try { els.scanStatus.scrollIntoView?.({ block: 'nearest' }); } catch { /* 滚动失败不影响提示 */ } }
  };
  onLangChange(() => {
    if (typeof scanStatusValue === 'function') els.scanStatus.textContent = scanStatusValue();
  });

  // 只清理「当前」会话：被取消/取代的旧启动晚归时不得误关新会话（pending start 与重启隔离）。
  const stopScan = (target = scanSession) => {
    if (!target) return;
    target.stop();
    if (scanSession !== target) return;
    scanSession = null;
    els.scanVideo.hidden = true;
    els.scanCancel.hidden = true;
    els.bindSubmit.disabled = bindPending;
    els.scanBind.disabled = bindPending;
    els.albumBind.disabled = bindPending;
  };

  const startScan = async (album = false) => {
    if (bindPending || els.bindSubmit.disabled || scanSession || els.scanBind.disabled) return;
    showScanStatus(() => album ? t('正在选择图片…') : t('正在打开摄像头，请对准二维码…'));
    const native = Boolean(window.Capacitor);
    els.scanVideo.hidden = native || album;
    els.scanCancel.hidden = false;
    els.scanBind.disabled = true;
    els.albumBind.disabled = true;
    els.bindSubmit.disabled = true;
    const camera = native || album ? null : window.AutoloopScanCamera || createUserMediaCamera({ video: els.scanVideo });
    const callbacks = {
      onProgress: message => { if (scanSession === session) showScanStatus(() => t(message)); },
      onPayload: payloadText => {
        if (scanSession !== session) return;
        // 相机已先关闭，取景框收起；识别成功与绑定结果都落在固定状态行，不依赖输入框是否有内容。
        stopScan(session);
        showScanStatus(() => t(SCAN_MESSAGES.recognized));
        els.bindPayload.value = payloadText; // 自动填入后走同一提交路径
        void doBind(payloadText).then(ok => {
          els.bindPayload.value = ''; // 扫到的码无论成败都不留在输入框
          // 成功：绑定成功文案在 bind-status；失败：把原因同时留在扫码状态行并提示可重试，且不出现任何成功文案。
          const reason = bindMessage;
          showScanStatus(ok ? '' : () => t('{0}（二维码已识别但绑定未完成，可重新扫码或手工粘贴）', reason?.[bindMessageKey] ? t(reason[bindMessageKey]) : reason || t('绑定未完成')));
        });
      },
      onError: message => {
        if (scanSession !== session) return;
        stopScan(session);
        showScanStatus(() => t('{0}（可继续手工粘贴）', t(message)));
      },
    };
    const session = native || album
      ? createNativeScanSession({ ...callbacks, run: ({ signal }) => native
        ? nativeScanBridge(window)[album ? 'pickImage' : 'startCamera']()
        : pickBrowserImage({ signal }) })
      : createScanSession({ ...callbacks, openCamera: () => camera.open(),
        abortOpen: () => { try { camera.abort?.(); } catch { /* cancellation is best effort */ } } });
    scanSession = session;
    try {
      const started = await session.start();
      if (!started && scanSession === session) stopScan(session);
    } catch {
      // start 内部已覆盖已知失败；兜底：未知异常也必须关相机并给出可读提示，不再静默吞掉。
      if (scanSession === session) {
        stopScan(session);
        showScanStatus(() => t(SCAN_MESSAGES.generic));
      }
    }
  };

  els.scanBind.addEventListener('click', () => { void startScan(); });
  els.albumBind.addEventListener('click', () => { void startScan(true); });
  els.scanCancel.addEventListener('click', () => { stopScan(); showScanStatus(() => t('已取消，可重新扫码或从相册选择。')); });
  // 事件对象不能当作 stopScan 的 target 传入：用无参包装，离开页面时关闭当前会话的相机。
  const stopCurrentScan = () => { stopScan(); };
  window.addEventListener('pagehide', stopCurrentScan);
  window.addEventListener('beforeunload', stopCurrentScan);

  const refreshStartupPromptFlag = () => {
    startupLock.promptNeeded = !startupLock.enabled && String(startupLock.promptedVersion || '') !== String(startupLock.version || '');
  };

  const loadStartupLockPrefs = async () => {
    for (let i = 0; startupLock.active && !detectStartupBridge() && i < 20; i++) {
      await new Promise(r => setTimeout(r, 100));
    }
    if (!detectStartupBridge()) { startupLock.active = false; startupLock.ready = true; render(); return; }
    startupLock.active = true;
    let appVersion = '';
    try { appVersion = String((await readAppVersion()) || ''); } catch { appVersion = ''; }
    let raw = null;
    try { raw = await window.AutoloopBiometric.getStartupLock(); } catch { raw = null; }
    const norm = normalizeAndroidStartupLock(raw || {});
    startupLock.enabled = norm.enabled;
    startupLock.promptedVersion = norm.promptedVersion;
    startupLock.version = appVersion || norm.version || 'app';
    startupLock.hasCredential = norm.hasCredential;
    startupLock.ready = true;
    refreshStartupPromptFlag();
    if (!startupLock.enabled) {
      if (!startupLock.promptNeeded) state.unlockSuccess();
      else state.lock();
    } else {
      state.lock();
    }
    render();
  };

  const persistStartupLock = async (enabled, promptedVersion) => {
    const res = await window.AutoloopBiometric?.setStartupLock?.(enabled, promptedVersion);
    if (!res || res.ok !== true) throw new Error(res?.message || t('启动锁偏好保存失败'));
    startupLock.enabled = Boolean(res.enabled);
    startupLock.promptedVersion = String(res.promptedVersion ?? promptedVersion ?? '');
    refreshStartupPromptFlag();
  };

  const afterStartupChoice = async () => {
    state.unlockSuccess();
    try { await hub.storage?.markSessionUnlocked?.(true); } catch { /* 标记失败只会下次多一次验证 */ }
    notifyConsoles();
    if (state.token && hub.registry?.current()) {
      try { await enterConsole(hub.registry.current()); return; } catch { /* 进入失败回落普通列表页 */ }
    }
    render();
  };

  els.startupGuideSkip?.addEventListener('click', async () => {
    els.startupGuideSkip.disabled = true;
    els.startupGuideEnable.disabled = true;
    if (els.startupGuideStatus) els.startupGuideStatus.textContent = '';
    try {
      await persistStartupLock(false, startupLock.version);
      await afterStartupChoice();
    } catch (error) {
      if (els.startupGuideStatus) els.startupGuideStatus.textContent = error?.message || t('保存失败，请重试');
    } finally { els.startupGuideSkip.disabled = false; els.startupGuideEnable.disabled = false; }
  });

  els.startupGuideEnable?.addEventListener('click', async () => {
    els.startupGuideEnable.disabled = true;
    els.startupGuideSkip.disabled = true;
    try {
      try { startupLock.hasCredential = Boolean((await window.AutoloopBiometric?.getStartupLock?.())?.hasCredential); } catch { /* 用已读状态 */ }
      if (!startupLock.hasCredential) {
        if (els.startupGuideStatus) els.startupGuideStatus.textContent = t('请先为设备设置锁屏密码');
        return;
      }
      let verified = false;
      try { verified = await biometric.verify(); } catch { verified = false; }
      const decision = decideStartupLockEnable({ hasCredential: true, verified });
      if (!decision.ok) {
        if (els.startupGuideStatus) els.startupGuideStatus.textContent = t(decision.message);
        return;
      }
      try {
        await persistStartupLock(true, startupLock.version);
      } catch (error) {
        if (els.startupGuideStatus) els.startupGuideStatus.textContent = error?.message || t('未完成验证，启动锁未开启');
        return;
      }
      await afterStartupChoice();
    } finally { els.startupGuideEnable.disabled = false; els.startupGuideSkip.disabled = false; }
  });

  els.chkStartupLock?.addEventListener('change', async () => {
    const want = Boolean(els.chkStartupLock.checked);
    els.chkStartupLock.disabled = true;
    if (els.startupLockStatus) els.startupLockStatus.textContent = '';
    try {
      if (!want) {
        await persistStartupLock(false, startupLock.version);
        if (els.startupLockStatus) els.startupLockStatus.textContent = t('已关闭启动锁，下次冷启动直接进入');
        render();
        return;
      }
      try { startupLock.hasCredential = Boolean((await window.AutoloopBiometric?.getStartupLock?.())?.hasCredential); } catch { /* 用已读状态 */ }
      if (!startupLock.hasCredential) {
        els.chkStartupLock.checked = false;
        if (els.startupLockStatus) els.startupLockStatus.textContent = t('请先为设备设置锁屏密码');
        return;
      }
      let verified = false;
      try { verified = await biometric.verify(); } catch { verified = false; }
      const decision = decideStartupLockEnable({ hasCredential: true, verified });
      if (!decision.ok) {
        els.chkStartupLock.checked = false;
        if (els.startupLockStatus) els.startupLockStatus.textContent = t(decision.message);
        return;
      }
      await persistStartupLock(true, startupLock.version);
      state.unlockSuccess();
      try { await hub.storage?.markSessionUnlocked?.(true); } catch { /* 忽略标记失败 */ }
      if (els.startupLockStatus) els.startupLockStatus.textContent = t('已开启启动锁');
    } catch (error) {
      els.chkStartupLock.checked = Boolean(startupLock.enabled);
      if (els.startupLockStatus) els.startupLockStatus.textContent = error?.message || t('设置失败，请重试');
    } finally { els.chkStartupLock.disabled = false; }
  });

  async function tryAutomaticUnlock() {
    if (startupLock.active) return; // 原生启动锁策略由首屏状态机决定，不在后台自动触发系统验证
    const token = state.token;
    if (!token || state.phase !== 'locked' || !(await biometric.canAutoUnlock())) return;
    if (state.token === token && state.phase === 'locked') els.unlock.click();
  }

  els.unlock.addEventListener('click', async () => {
    state.beginUnlock();
    render();
    try {
      startup.mark('unlock-start');
      const ok = await startup.span('unlock-verify', () => biometric.verify());
      if (!ok) { state.unlockFailure(fixedBindMessage('系统验证未通过，请重试')); render(); return; }
      state.unlockSuccess();
      if (hub.enabled) {
        void hub.storage.markSessionUnlocked(true);
        if (hub.enterAfterUnlock) { hub.enterAfterUnlock = false; await enterConsole(hub.registry.current()); return; }
        render(); // 解锁后首屏 = 控制台列表
        return;
      }
      render();
      await reconnect();
    } catch (error) {
      state.unlockFailure(error?.message || t('生物识别不可用，请在已安装的 App 内打开'));
      render();
    }
  });

  els.reconnect.addEventListener('click', () => { void reconnect().catch(() => {}); });
  // 「重新绑定 / 退出」一键清凭证且不可恢复：第一次点击只转为确认提示，3 秒内再点一次才执行。
  let rebindArmed = false;
  let rebindArmTimer = null;
  const disarmRebind = () => {
    rebindArmed = false;
    if (rebindArmTimer) { clearTimeout(rebindArmTimer); rebindArmTimer = null; }
    els.rebind.textContent = t('重新绑定 / 退出');
  };
  reconnectNow.addEventListener('click', () => { void reconnector.manualRetry().catch(() => {}); });
  els.rebind.addEventListener('click', () => {
    if (!rebindArmed) {
      rebindArmed = true;
      els.rebind.textContent = t('确认退出绑定？');
      rebindArmTimer = setTimeout(disarmRebind, 3000);
      return;
    }
    disarmRebind();
    void (async () => {
      cancelRetry();
      const prevOrigin = consoleBase();
      const prevMeta = currentPeerMeta();
      if (prevMeta?.consoleId) vpnTransport?.disconnectPeer?.(prevMeta.consoleId);
      singleVpnPeerMeta = null;
      hasInitialContent = false;
      clearTodoDraftsForOrigin(prevOrigin);
      clearPageContext();
      await tokenStore.clear();
      // 解除绑定同时清掉会话列表本地缓存：标题等摘要属于授权期数据，授权失效即清。
      try {
        clearSessionsCaches(window.localStorage);
        for (const key of listStorageKeys(window.localStorage)) {
          if (key.startsWith(SESSIONS_CACHE_OWNER_PREFIX)) window.localStorage.removeItem(key);
        }
      } catch { /* 存储不可用 */ }
      state.clearToken();
      state.lock();
      state.connection = 'offline';
      state.error = null;
      state.lockError = fixedBindMessage('已退出绑定，请重新扫码绑定');
      bindMessage = '';
      if (hub.enabled) {
        hub.entered = false;
        void hub.storage.markSessionUnlocked(false);
        if (hub.registry.currentEntry()) els.baseUrl.value = hub.registry.currentEntry().origin;
        hub.adding = true;
      }
      render();
    })().catch(() => {});
  });

  // 原生安全存储不可用（如 Keystore 在覆盖安装后失效）：原生桥广播此事件，必须变成绑定页上的
  // 可读指引，而不是停在一个毫无提示的绑定页（2026-11-24 真机事故：用户无从知晓需要重新绑定）。
  window.addEventListener('autoloop:secure-storage-error', event => {
    bindMessage = event?.detail?.message || fixedBindMessage('安全存储不可用，请重新扫码绑定');
    render();
  });

  // ---- 卡片即时反馈、已回答未结案展示与旧报错关闭（card-answer-feedback #931）----
  syncMobileErrorBanners = (clearTarget = false) => {
    for (const banner of document.querySelectorAll('#app-main .core-banner, #app-main .sessions-banner')) {
      if ((clearTarget === true || clearTarget === 'core') && banner.classList.contains('core-banner')) banner.hidden = true;
      if ((clearTarget === true || clearTarget === 'sessions') && banner.classList.contains('sessions-banner')) banner.hidden = true;
      if (!banner.querySelector('[data-dismiss-banner]')) {
        const dismiss = make('button', { type: 'button', className: 'core-banner-dismiss', title: t('关闭报错') }, '×');
        dismiss.setAttribute('aria-label', t('关闭报错'));
        dismiss.dataset.dismissBanner = '';
        banner.appendChild(dismiss);
      }
    }
  };
  showMobileTodosBanner = text => {
    const banner = document.querySelector('#page-todos .core-banner');
    if (!banner) return;
    const msgEl = banner.querySelector('.core-banner-text');
    if (msgEl) msgEl.textContent = String(text || t('操作失败'));
    banner.hidden = false;
    syncMobileErrorBanners(false);
  };

  const setCardSubmittingDom = (cardId, answerText) => {
    const cardEl = document.querySelector(`#page-todos [data-card-id="${CSS.escape(String(cardId))}"]`);
    if (!cardEl) return;
    cardEl.dataset.state = 'submitting';
    let statusEl = cardEl.querySelector('[data-card-feedback]');
    if (!statusEl) {
      statusEl = make('p', { className: 'core-answer-status' });
      statusEl.dataset.cardFeedback = '';
      statusEl.setAttribute('role', 'status');
      statusEl.setAttribute('aria-live', 'polite');
      const errEl = cardEl.querySelector('[data-card-error]');
      if (errEl) cardEl.insertBefore(statusEl, errEl);
      else cardEl.appendChild(statusEl);
    }
    statusEl.textContent = t('已提交，等会话接手');
    statusEl.hidden = false;
    if (answerText) statusEl.dataset.answer = answerText;
  };

  const clearCardSubmittingDom = cardId => {
    const cardEl = document.querySelector(`#page-todos [data-card-id="${CSS.escape(String(cardId))}"]`);
    if (!cardEl) return;
    delete cardEl.dataset.state;
    cardEl.querySelector('[data-card-feedback]')?.remove();
  };

  renderMobileDecidedCards = () => {
    const todosPage = document.getElementById('page-todos');
    if (!todosPage) return;
    let host = document.getElementById('mobile-decided-cards');
    if (!host) {
      host = make('div', { id: 'mobile-decided-cards', className: 'mobile-decided-cards' });
      const todosSection = todosPage.querySelector('[data-core-section="todos"]');
      if (todosSection) todosSection.after(host);
      else todosPage.appendChild(host);
    }
    const activeFilter = hooks.projectFilter?.current?.() || null;
    const filterId = activeFilter && !activeFilter.isAll ? String(activeFilter.selectedId || '').trim() : '';
    const filterLabel = activeFilter && !activeFilter.isAll ? shortProjectLabel(activeFilter.selectedLabel || filterId) : '';
    const merged = new Map();
    for (const card of latestMobileCards) {
      if (card?.state === 'decided' && card.id !== undefined && card.id !== null) {
        const id = String(card.id);
        const ans = formatMobileCardAnswer(card);
        if (mobileDismissedIds.has(id) || (ans === '—' && !mobileAnsweredReceipts.has(id))) continue;
        merged.set(id, {
          id,
          title: String(card.title || '已回答事项'),
          project: String(card.project || card.cwd || ''),
          options: Array.isArray(card.options) ? card.options : [],
          answer: ans,
        });
      }
    }
    for (const [id, receipt] of mobileAnsweredReceipts) {
      const existing = merged.get(id);
      merged.set(id, {
        id,
        title: existing?.title || receipt.title || '已回答事项',
        project: existing?.project || receipt.project || '',
        options: existing?.options?.length ? existing.options : (receipt.options || []),
        answer: (existing && existing.answer !== '—' ? existing.answer : receipt.answer) || '已提交',
      });
    }
    const visible = [...merged.values()].filter(item => {
      if (!filterId) return true;
      const proj = String(item.project || '').trim();
      return proj === filterId || shortProjectLabel(proj) === filterLabel;
    });
    host.replaceChildren(...visible.map(item => {
      const cardBox = make('article', { className: 'core-card core-card-decided' });
      cardBox.dataset.decidedCard = item.id;
      cardBox.dataset.state = 'answered';
      cardBox.appendChild(make('strong', {}, item.title));
      cardBox.appendChild(make('p', { className: 'core-meta' }, ['已回答', shortProjectLabel(item.project)].filter(Boolean).join(' · ')));
      if (item.options.length) {
        const choices = make('div', { className: 'core-choices' });
        for (const opt of item.options) {
          const btn = make('button', { type: 'button', className: 'core-choice' }, String(opt));
          btn.dataset.decidedOption = '';
          btn.setAttribute('aria-pressed', String(opt === item.answer));
          choices.appendChild(btn);
        }
        cardBox.appendChild(choices);
      }
      const status = make('p', { className: 'core-answer-status' }, `已回答：${item.answer}`);
      status.setAttribute('role', 'status');
      status.setAttribute('aria-live', 'polite');
      cardBox.appendChild(status);
      return cardBox;
    }));
    host.hidden = visible.length === 0;
  };

  syncMobilePostLoadDom = () => {
    for (const [cid, sub] of mobileSubmittingCards) setCardSubmittingDom(cid, sub.answer);
    renderMobileDecidedCards();
    if (activeMobileTodosError) showMobileTodosBanner(activeMobileTodosError);
  };

  hooks.projectFilter?.onChange?.(() => renderMobileDecidedCards());

  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const dismissBtn = target.closest('[data-dismiss-banner]');
    if (dismissBtn) {
      const banner = dismissBtn.closest('.core-banner, .sessions-banner');
      if (banner?.classList.contains('core-banner')) activeMobileTodosError = '';
      if (banner) banner.hidden = true;
      return;
    }
    const decidedBtn = target.closest('[data-decided-card] button');
    if (decidedBtn) {
      event.preventDefault();
      event.stopImmediatePropagation();
      showToast(t('这张卡已经回答过了'));
      return;
    }
    const cardEl = target.closest('#page-todos [data-card-id]');
    if (!cardEl || cardEl.hasAttribute('data-source-audit-card')) return;
    const cardId = String(cardEl.dataset.cardId || '').trim();
    if (!cardId) return;
    const isOption = Boolean(target.closest('[data-card-option]'));
    const isSubmit = Boolean(target.closest('[data-card-submit]'));
    if ((isOption || isSubmit) && (mobileSubmittingCards.has(cardId) || mobileAnsweredReceipts.has(cardId))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      showToast(t('这张卡已经回答过了'));
      return;
    }
    if (isSubmit) {
      const submitBtn = cardEl.querySelector('[data-card-submit]');
      if (submitBtn?.disabled) return;
      const pressed = cardEl.querySelector('[data-card-option][aria-pressed="true"]');
      const textVal = cardEl.querySelector('[data-card-text]')?.value?.trim() || '';
      const chosen = pressed ? pressed.textContent.trim() : textVal;
      if (!chosen) return;
      const rawCard = latestMobileCards.find(item => String(item?.id) === cardId);
      const options = [...cardEl.querySelectorAll('[data-card-option]')].map(btn => btn.textContent.trim());
      mobileSubmittingCards.set(cardId, {
        answer: chosen,
        title: rawCard?.title || cardEl.querySelector('strong')?.textContent?.trim() || '',
        project: rawCard?.project || rawCard?.cwd || '',
        options: rawCard?.options || options,
      });
      setCardSubmittingDom(cardId, chosen);
      queueMicrotask(() => {
        if (!submitBtn?.disabled && !mobileInFlightFetch.has(cardId)) {
          mobileSubmittingCards.delete(cardId);
          clearCardSubmittingDom(cardId);
        }
      });
    }
  }, true);

  if (typeof window.fetch === 'function' && !window.__nomotoCardFeedbackFetchWrapped) {
    const rawFetch = window.fetch.bind(window);
    window.__nomotoCardFeedbackFetchWrapped = true;
    window.fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : (input?.url || String(input));
      let answerMatch = null;
      let closeoutMatch = null;
      try {
        const parsed = new URL(urlStr, window.location.origin);
        if ((init?.method || input?.method || 'GET').toUpperCase() === 'POST') {
          answerMatch = /^\/api\/mobile\/cards\/([^/]+)\/answer$/.exec(parsed.pathname);
          closeoutMatch = /^\/api\/mobile\/cards\/([^/]+)\/(resolve|delegate)$/.exec(parsed.pathname);
        }
      } catch { answerMatch = null; closeoutMatch = null; }
      if (closeoutMatch) {
        const response = await rawFetch(input, init);
        if (response.ok || response.status === 409) {
          const cid = decodeURIComponent(closeoutMatch[1]);
          mobileAnsweredReceipts.delete(cid);
          mobileDismissedIds.add(cid);
          queueMicrotask(() => renderMobileDecidedCards());
        }
        return response;
      }
      if (!answerMatch) return rawFetch(input, init);

      const cardId = decodeURIComponent(answerMatch[1]);
      let reqPayload = null;
      try { if (typeof init?.body === 'string') reqPayload = JSON.parse(init.body); } catch { reqPayload = null; }
      mobileInFlightFetch.add(cardId);
      try {
        const response = await rawFetch(input, init);
        let payload = null;
        try { payload = await response.clone().json(); } catch { payload = null; }
        const sub = mobileSubmittingCards.get(cardId);
        mobileSubmittingCards.delete(cardId);
        const okOrIdempotent = response.ok || (response.status === 409 && payload?.idempotent === true);
        if (!okOrIdempotent) {
          clearCardSubmittingDom(cardId);
          activeMobileTodosError = payload?.error || `提交失败（${response.status}）`;
          setTimeout(() => showMobileTodosBanner(activeMobileTodosError), 0);
          return response;
        }
        const isDup = payload?.idempotent === true || payload?.alreadyAnswered === true;
        if (isDup) {
          showToast(t('这张卡已经回答过了'));
        }
        const rawCard = latestMobileCards.find(item => String(item?.id) === cardId);
        const priorAns = mobileAnsweredReceipts.get(cardId)?.answer || formatMobileCardAnswer({ ...(rawCard || {}), ...(payload || {}) });
        const fallbackAns = reqPayload?.choice !== undefined && Array.isArray(rawCard?.options) && rawCard.options[Number(reqPayload.choice)] !== undefined
          ? String(rawCard.options[Number(reqPayload.choice)])
          : (typeof reqPayload?.text === 'string' && reqPayload.text.trim() ? reqPayload.text.trim() : formatMobileCardAnswer(payload));
        const submittedAns = sub?.answer || (fallbackAns !== '—' ? fallbackAns : '已提交');
        mobileAnsweredReceipts.set(cardId, {
          id: cardId,
          title: sub?.title || rawCard?.title || `事项 #${cardId}`,
          project: sub?.project || rawCard?.project || rawCard?.cwd || '',
          options: sub?.options || rawCard?.options || [],
          answer: isDup && priorAns !== '—' ? priorAns : submittedAns,
          epoch: ++mobileCardEpoch,
        });
        queueMicrotask(() => renderMobileDecidedCards());
        return response;
      } catch (error) {
        mobileSubmittingCards.delete(cardId);
        clearCardSubmittingDom(cardId);
        activeMobileTodosError = error?.message || t('无法连接控制台，请重试');
        setTimeout(() => showMobileTodosBanner(activeMobileTodosError), 0);
        throw error;
      } finally {
        mobileInFlightFetch.delete(cardId);
      }
    };
  }

  // ---- 多控制台动作（首屏列表与设置页共用）----
  // 进入某台控制台：凭证不在位（被解除授权或读失败）回添加页并预填地址；不是本页当前构建的控制台则整页重建。
  async function enterConsole(origin, { requireBound = false } = {}) {
    if (!origin) { hub.adding = true; render(); return; }
    const list = hub.registry.list();
    const entry = list.find(item => (item.consoleId || item.origin) === origin)
      || (list.filter(item => item.origin === origin).length === 1 ? list.find(item => item.origin === origin) : undefined);
    if (androidBindingNeedsMigration(entry)) {
      const error = new MobileShellError('BIND_REQUIRES_REISSUE', t('旧版自有域名连接已停用，请重新绑定控制台'));
      if (requireBound) throw error;
      hub.adding = true;
      bindMessage = fixedBindMessage('旧版自有域名连接已停用，请重新绑定控制台');
      render();
      return;
    }
    let token = null;
    try { token = await hub.registry.tokenStoreFor(origin).get(); }
    catch (error) { if (requireBound) throw error; hub.storageFailed = true; }
    if (!token) {
      if (requireBound) throw new MobileShellError('DEVICE_NOT_BOUND', t('该控制台需要重新扫码绑定'));
      els.baseUrl.value = entry?.origin || '';
      hub.adding = true;
      bindMessage = fixedBindMessage(hub.storageFailed ? '安全存储读写失败，请重新添加控制台' : '该控制台需要重新扫码绑定');
      render();
      return;
    }
    if (origin !== hub.booted) {
      const prevBooted = hub.booted;
      const prevBootedOrigin = list.find(item => (item.consoleId || item.origin) === prevBooted)?.origin || prevBooted;
      await hub.registry.selectConsole(origin);
      if (prevBootedOrigin) clearTodoDraftsForOrigin(prevBootedOrigin);
      rebuildShell(true);
      return;
    }
    tokenStore = hub.registry.tokenStoreFor(origin);
    syncSessionsCacheOwner(entry);
    state.setToken(token);
    hub.entered = true;
    hub.adding = false;
    reconnector.start();
    render();
    await reconnect();
    void push?.drain();
  }
  async function selectConsole(origin, options) {
    if (!hub.enabled) return;
    const currentOrigin = hub.registry.current();
    if (hub.entered && origin === currentOrigin) return; // 已在使用中
    await enterConsole(origin, options);
    if (currentOrigin && currentOrigin !== origin && hub.registry.current() === origin) {
      clearTodoDraftsForOrigin(currentOrigin);
    }
  }
  async function removeConsole(origin) {
    if (!hub.enabled) return;
    const wasCurrent = origin === hub.registry.current();
    const currentList = hub.registry.list();
    const removedEntry = currentList.find(item => (item.consoleId || item.origin) === origin)
      || (currentList.filter(item => item.origin === origin).length === 1 ? currentList.find(item => item.origin === origin) : null);
    if (removedEntry?.consoleId) vpnTransport?.disconnectPeer?.(removedEntry.consoleId);
    // 解绑：先趁凭证还在向该控制台注销 push token（失败只丢注销，不挡解绑）。
    if (push && removedEntry) { try { await push.unregister(removedEntry, await hub.registry.tokenStoreFor(origin).get()); } catch { /* 同上 */ } }
    clearTodoDraftsForOrigin(origin);
    clearRemovedPeerSessionsCache(removedEntry);
    if (removedEntry?.origin && (wasCurrent || currentList.filter(item => item.origin === removedEntry.origin).length <= 1)) {
      clearTodoDraftsForOrigin(removedEntry.origin);
      clearOriginSessionsCache(removedEntry.origin, true);
    }
    await hub.registry.removeConsole(origin);
    notifyConsoles();
    // 移除正在使用的控制台：重建页面回到控制台列表（没有剩余时引导添加）；移除其他控制台只刷新列表。
    if (wasCurrent && hub.entered) { rebuildShell(false); return; }
    render();
  }
  function startAddConsole() {
    if (!hub.enabled) return;
    wifiDiscoverGeneration += 1;
    discoveredWifiConsole = null;
    if (els.wifiDiscoverStatus) els.wifiDiscoverStatus.textContent = '';
    els.baseUrl.value = '';
    bindMessage = '';
    hub.adding = true;
    render();
  }
  pickerAdd.addEventListener('click', startAddConsole);
  addCancel.addEventListener('click', () => { hub.adding = false; bindMessage = ''; render(); });

  const reconnector = createReconnectController({
    state,
    probe: signal => startup.span('connect-probe', async () => {
      const client = getClient();
      const result = await client.session({ signal });
      if (hub.enabled && !signal.aborted) {
        void hub.registry.syncConsoleName(hub.registry.current(), result?.consoleName).catch(() => render());
      }
      return result;
    }),
    // 控制器给的是「已结算」的前后连接态（attempt 内部的 connecting 中间态不算）：
    // 从 error/offline 真正连回来时让各页重取数据，否则界面停在失败时的旧画面，只能杀 App 重来。
    onChange: (previous, next) => {
      if (next === 'online' && state.canShowMain()) hasInitialContent = true;
      if (reloadAfterReconnect(previous, next)) window.dispatchEvent(new Event('online'));
      if (state.needsBind) {
        hasInitialContent = false;
        clearTodoDraftsForOrigin(consoleBase());
      }
      // 授权失效（401）：该控制台凭证已清，撤销会话解锁标记，回锁定后需重新验证与绑定。
      if (hub.enabled && state.needsBind && hub.entered) {
        hub.entered = false;
        void hub.storage.markSessionUnlocked(false);
      }
      render();
    },
    // 恢复原页：重连页只隐藏页面本体，不清栈不切 Tab；恢复后按原栈与 Tab 重画，回到原来的页面。
    resumePage: () => renderViewState(),
    isVisible: () => document.visibilityState !== 'hidden',
  });
  reconnectForRefresh = () => reconnector.attempt();
  attachReconnectLifecycle({ win: window, doc: document, controller: reconnector });

  // ---- 华为推送（app-push-client）----
  // token 上传每台已绑定控制台、刷新自动重传、解绑注销；点击推送按 consoleOrigin 切到来源控制台。
  // 推送不可用（无凭据/初始化失败）只在通知偏好旁如实标注，既有轮询通知照常兜底；任何失败都不阻塞启动。
  let push = null;
  const pushStatusLine = () => {
    const root = document.getElementById('notify-root');
    if (!root?.parentNode) return null;
    let line = document.getElementById('push-status');
    if (!line) { line = document.createElement('p'); line.id = 'push-status'; line.className = 'hint'; line.hidden = true; root.after(line); }
    return line;
  };
  const showPushStatus = status => {
    window.AutoloopPushStatus = status;
    const line = pushStatusLine();
    if (!line) return;
    line.hidden = status.available;
    line.textContent = status.available ? '' : '系统推送不可用，已使用轮询通知';
  };
  if (hub.enabled || window.AutoloopPush) {
    void Promise.all([import('./src/features/push-registration/index.mjs'), import('./src/features/notifications/index.mjs')]).then(([P, N]) => {
      if (!hub.enabled) return; // 网页单控制台模式没有按控制台分存的凭证，不登记
      push = P.attachPushClient({
        win: window,
        storage: window.sessionStorage,
        listConsoles: () => (hub.registry ? hub.registry.list() : []),
        current: () => hub.registry?.current() ?? null,
        tokenFor: async origin => { try { return await hub.registry.tokenStoreFor(origin).get(); } catch { return null; } },
        switchConsole: origin => selectConsole(origin),
        isReady: () => hub.entered && state.canShowMain(),
        notice: showToast,
        openSession: N.openSessionFromNotification,
        onStatus: showPushStatus,
        fetchImpl: async (url, init, entry) => {
          if (entry?.peerId) {
            const vt = await ensureVpnTransport();
            if (!vt) throw new Error('控制台连接通道未就绪');
            return vt.createFetchForConsole(entry)(`${new URL(url).pathname}${new URL(url).search}`, init);
          }
          return fetch(url, init);
        },
      });
      push.start();
      showPushStatus(push.registration.status);
      consoleListeners.add(() => { void push.sync(); });
      if (hub.entered) void push.drain();
    }).catch(() => { showPushStatus({ available: false, reason: 'LOAD_FAILED' }); });
  }

  onLangChange(render);
  render();

  // 重启 App：安全存储里已有设备凭证时恢复「已绑定」状态，显示解锁卡而不是再次要求绑定。
  // 在 Capacitor 里原生桥可能稍晚注入，最多等约 10 秒；读不到凭证才保持绑定页。
  // 多控制台：App 内有按键安全存储（原生插件，或回归注入的等价假桥 AutoloopConsoleStorage）时启用。
  const keyedPlugin = () => window.AutoloopConsoleStorage || window.Capacitor?.Plugins?.AutoloopSecureStorage || null;
  void (async () => {
    const inApp = Boolean(window.Capacitor);
    for (let i = 0; inApp && !window.AutoloopSecureStorage && !keyedPlugin() && i < 20; i++) await new Promise(r => setTimeout(r, 500));
    const keyed = createKeyedSecureStorage(keyedPlugin());
    if (keyed && !state.token) {
      hub.enabled = true;
      hub.storage = keyed;
      hub.registry = createConsoleRegistry({ storage: keyed });
      els.baseUrl.value = ''; // 不预置烧死的地址：首启引导用户填写或扫码
      try {
        await startup.span('storage-load', () => hub.registry.load());
        hub.booted = hub.registry.current();
        hub.bootedOrigin = hub.registry.currentEntry()?.origin || null;
        syncSessionsCacheOwner(hub.registry.currentEntry());
        if (hub.booted) {
          tokenStore = hub.registry.tokenStoreFor(hub.booted);
          const stored = await startup.span('token-read', () => tokenStore.get());
          if (typeof stored === 'string' && stored) state.setToken(stored);
        }
      } catch {
        hub.storageFailed = true; // 凭证读写失败 fail-closed 回添加页
        bindMessage = fixedBindMessage('安全存储读写失败，请重新添加控制台');
      }
      if (startupLock.active) await loadStartupLockPrefs();
      notifyConsoles();
      // 切换控制台的整页重建：原生进程内会话已解锁时免重复生物识别，直接进入目标控制台。
      if (!hub.storageFailed && hub.registry.list().length && (!startupLock.active || !startupLock.promptNeeded) && await keyed.sessionUnlocked()) {
        state.unlockSuccess();
        if (enterRequested) {
          try { await enterConsole(hub.registry.current()); return; }
          catch (error) { hub.adding = true; bindMessage = error?.message || fixedBindMessage('连接失败，请重试'); }
        }
      }
      render();
      await tryAutomaticUnlock();
      return;
    }
    if (startupLock.active) await loadStartupLockPrefs();
    if (state.token) { render(); return; } // 等待期间用户已手动绑定
    const stored = await tokenStore.get();
    if (typeof stored === 'string' && stored) { state.setToken(stored); render(); await tryAutomaticUnlock(); }
    else render();
  })().catch(error => { console.error('[boot]', error?.message || 'boot failed'); render(); });
}

if (typeof document !== 'undefined') {
  initI18n();
  mountLangButtons(document.getElementById('lang-switch'));
  mountLangButtons(document.getElementById('entry-lang-switch'));
  boot();
}
