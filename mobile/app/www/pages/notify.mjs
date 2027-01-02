// 通知接线挂载点（DAG 节点 notify-wiring）：不对应 Tab，由 app.mjs 装配阶段 mount 一次。
// 解锁连上后把设备令牌/基址作为直复上下文下发原生（2026-12-01 起常驻保活移除，不再 start 前台服务），
// 覆盖 ctx.hooks.notify，直复回写 App 状态。
// 只改本文件；内容/去重/角标契约在 ../src/features/notifications（纯逻辑），跨页互调一律走 ctx.hooks。
const loadViewModel = typeof window === 'undefined'
  ? () => import('../../../src/features/notifications/index.mjs')
  : () => import('../src/features/notifications/index.mjs');

export { loadViewModel };

import { fetchWithTimeout, consoleTokenKey, createKeyedSecureStorage } from '../shell.mjs';
import { t, onLangChange } from '../i18n.mjs';

export const CONSOLE_PREFS_KEY = 'notify-console-prefs';
const PREFS_PATH = '/api/mobile/notify-prefs';

const str = value => String(value ?? '');
const CHECK_MS = 1200;
const HANDLED_HINT = '这条请求已处理';
const HINT_MS = 2500;
const HIGHLIGHT_MS = 2000;
const LOCATE_TRIES = 6;
const LOCATE_WAIT_MS = 250;
const REFRESH_MIN_MS = 5000; // 页面钩子触发的刷新节流：各页加载常连发多次，只留一次真请求

/** 挂载点。ctx 含 client / state / hooks；其余参数仅供测试注入，浏览器走默认。 */
export function mount(ctx, {
  doc = globalThis.document,
  win = globalThis.window,
  feature,
  setTimer = setInterval,
  clearTimer = clearInterval,
  checkMs = CHECK_MS,
  now = Date.now,
  fetchImpl = null,
  initialRefresh = true,
} = {}) {
  if (!ctx || !doc || !ctx.hooks) return () => {};
  const root = doc.getElementById('notify-root');
  if (!root) return () => {};

  if (feature) return setup(ctx, doc, win, root, feature, { setTimer, clearTimer, checkMs, now, fetchImpl, initialRefresh });

  let disposed = false;
  let detach = () => {};
  const loaded = loadViewModel();
  if (loaded && typeof loaded.then === 'function') {
    loaded.then(mod => {
      if (!disposed && mod) detach = setup(ctx, doc, win, root, mod, { setTimer, clearTimer, checkMs, now, fetchImpl, initialRefresh });
    }).catch(() => {});
  } else if (loaded) {
    detach = setup(ctx, doc, win, root, loaded, { setTimer, clearTimer, checkMs, now, fetchImpl, initialRefresh });
  }
  return () => { disposed = true; detach(); };
}

function setup(ctx, doc, win, root, F, { setTimer, clearTimer, checkMs, now, fetchImpl, initialRefresh }) {
  const hooks = ctx.hooks || {};
  const {
    createNotifyBridge, createNotifyPreference,
    REPLY_CALLBACK_NAME = 'AutoloopNotifyReply',
  } = F;
  if (typeof createNotifyBridge !== 'function') return () => {};

  const preference = createNotifyPreference({ storage: win?.AutoloopSecureStorage || null });
  const controller = createNotifyBridge({
    bridge: win?.AutoloopNotify || null,
    preference,
    getDeviceToken: async () => {
      const store = ctx.client?.tokenStore;
      return store && typeof store.get === 'function' ? await store.get() : null;
    },
    getBaseUrl: () => str(win?.AutoloopConsoleBase || win?.location?.origin || ''),
    onRefresh: () => { void refreshState({ force: true }); },
  });

  let enabled = true;

  // ---- 按控制台偏好：状态存本机（安全存储按键），上报到各控制台，控制台侧过滤推送 ----
  const prefsStorage = win?.AutoloopSecureStorage && typeof win.AutoloopSecureStorage.get === 'function' && win.AutoloopSecureStorage.get.length > 0
    ? win.AutoloopSecureStorage : null;
  const doFetch = fetchWithTimeout(fetchImpl);
  const consolePrefs = { on: {}, pending: {} }; // 按 consoleId（旧直连按 origin）保存开关与待补报值
  const rows = new Map();                       // 控制台身份 -> { key, origin, name, offline, revoked }
  let listError = false;
  let lastSaved = JSON.stringify({ on: {}, pending: {} });
  const persistPrefs = async () => {
    if (!prefsStorage) return;
    const text = JSON.stringify(consolePrefs);
    if (text === lastSaved) return; // 无变化不写安全存储
    lastSaved = text;
    try { await prefsStorage.set(CONSOLE_PREFS_KEY, text); } catch { /* 持久化失败仅保留会话内存值 */ }
  };
  const loadPrefs = async () => {
    if (!prefsStorage) return;
    try {
      const saved = JSON.parse(await prefsStorage.get(CONSOLE_PREFS_KEY) || 'null');
      if (saved && typeof saved === 'object') {
        Object.assign(consolePrefs.on, saved.on && typeof saved.on === 'object' ? saved.on : {}, consolePrefs.on);
        Object.assign(consolePrefs.pending, saved.pending && typeof saved.pending === 'object' ? saved.pending : {}, consolePrefs.pending);
      }
    } catch { /* 读取失败沿用内存值 */ }
  };
  const keyedConsoleStorage = () => createKeyedSecureStorage(win?.AutoloopConsoleStorage || win?.Capacitor?.Plugins?.AutoloopSecureStorage || null);
  const tokenFor = async key => {
    const current = typeof hooks.consoles?.current === 'function' ? hooks.consoles.current() : null;
    const item = consoleItems().find(entry => (entry.consoleId || entry.origin) === key);
    if ((key === current || item?.current) && ctx.client?.tokenStore?.get) return ctx.client.tokenStore.get();
    const keyed = keyedConsoleStorage();
    return keyed && item ? keyed.get(consoleTokenKey(item.origin, item.peerId)) : null;
  };
  function consoleItems() {
    try { const list = hooks.consoles?.list?.(); return Array.isArray(list) ? list : []; } catch { return []; }
  }
  const migrateLegacyPrefs = items => {
    for (const origin of new Set([...Object.keys(consolePrefs.on), ...Object.keys(consolePrefs.pending)])) {
      if (rows.has(origin)) continue;
      const matches = items.filter(item => item?.origin === origin);
      // 共用地址或暂缺的绑定无法确定旧设置属于谁，保留原记录，等待清单可唯一解析。
      if (matches.length !== 1 || !matches[0].consoleId) continue;
      const key = matches[0].consoleId;
      const pending = { ...consolePrefs.pending[origin], ...consolePrefs.pending[key] };
      const on = consolePrefs.pending[key]?.on ?? consolePrefs.on[key] ?? pending.on ?? consolePrefs.on[origin];
      if (typeof on === 'boolean') {
        consolePrefs.on[key] = on;
        pending.on = on;
      }
      if (Object.keys(pending).length) consolePrefs.pending[key] = pending;
      delete consolePrefs.on[origin];
      delete consolePrefs.pending[origin];
    }
  };
  // 与控制台通讯：返回 { ok, status, body }；网络失败 ok=false,status=0。
  const callPrefs = async (key, method, body) => {
    const item = consoleItems().find(entry => (entry.consoleId || entry.origin) === key);
    const token = await tokenFor(key);
    if (!token || !item) return { ok: false, status: 0 };
    const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      const init = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
      const response = item.peerId && hooks.consoles?.fetchForConsole
        ? await hooks.consoles.fetchForConsole(item, PREFS_PATH, init)
        : await doFetch(new URL(PREFS_PATH, item.origin).toString(), init);
      let payload = {};
      try { payload = await response.json(); } catch { /* 非 JSON */ }
      return { ok: response.ok, status: response.status, body: payload };
    } catch { return { ok: false, status: 0 }; }
  };
  const isRevoked = result => result.status === 401 || result.status === 403;
  const consoleOn = origin => consolePrefs.on[origin] !== false;
  const markRevoked = origin => {
    const row = rows.get(origin);
    if (row) row.revoked = true;
    delete consolePrefs.pending[origin];
    delete consolePrefs.on[origin];
  };
  const readOwnOrigin = body => {
    const map = body?.consoles;
    if (!map || typeof map !== 'object' || Array.isArray(map)) return '';
    return Object.keys(map).find(Boolean) || '';
  };
  const inflight = new Set();
  const flushOne = async origin => {
    const patch = consolePrefs.pending[origin];
    if (!patch || inflight.has(origin) || !rows.has(origin)) return;
    inflight.add(origin);
    try {
      const body = {};
      if (patch.master !== undefined) body.master = patch.master;
      let targetOrigin = '';
      if (patch.on !== undefined) {
        const pre = await callPrefs(origin, 'GET');
        const row = rows.get(origin);
        if (!pre.ok) {
          if (isRevoked(pre)) markRevoked(origin);
          else if (row) row.offline = true;
          await persistPrefs();
          return;
        }
        targetOrigin = readOwnOrigin(pre.body);
        if (!targetOrigin) {
          try { targetOrigin = new URL(row?.origin).origin; } catch { targetOrigin = ''; }
        }
        if (!targetOrigin) {
          if (row) row.offline = true;
          await persistPrefs();
          return;
        }
        body.consoles = { [targetOrigin]: patch.on };
      }
      const result = await callPrefs(origin, 'PUT', body);
      const row = rows.get(origin);
      const applied = result.ok
        && (patch.master === undefined || result.body?.master === patch.master)
        && (patch.on === undefined || result.body?.consoles?.[targetOrigin] === patch.on);
      if (applied) {
        // 期间又有新改动则保留新的待报值，不被旧响应覆盖
        const latest = consolePrefs.pending[origin];
        if (latest === patch) delete consolePrefs.pending[origin];
        if (row) row.offline = false;
      } else if (isRevoked(result)) markRevoked(origin);
      else if (row) row.offline = true; // 失败或响应值与所设不一致：保留待报记录，等下次补报
      await persistPrefs();
    } finally { inflight.delete(origin); }
  };
  const flushPending = async () => {
    const origins = Object.keys(consolePrefs.pending);
    if (!origins.length) return;
    await Promise.all(origins.map(flushOne));
    render();
  };
  const queue = (origin, patch) => { consolePrefs.pending[origin] = { ...consolePrefs.pending[origin], ...patch }; };

  let refreshing = null;
  const refreshConsoles = () => {
    refreshing = (async () => {
      await loadPrefs();
      let items = [];
      try { listError = false; items = hooks.consoles?.list ? hooks.consoles.list() : []; if (!Array.isArray(items)) items = []; } catch { listError = true; items = []; }
      const seen = new Set();
      for (const item of items) {
        if (!item?.origin) continue;
        const key = item.consoleId || item.origin;
        seen.add(key);
        const row = rows.get(key) || { key, origin: item.origin, offline: false, revoked: false };
        row.origin = item.origin;
        row.name = str(item.name || item.origin);
        row.current = item.current === true;
        rows.set(key, row);
      }
      for (const origin of [...rows.keys()]) if (!seen.has(origin)) rows.delete(origin);
      migrateLegacyPrefs(items);
      await persistPrefs();
      render();
      await Promise.all([...rows.values()].map(async row => {
        if (consolePrefs.pending[row.key]) { await flushOne(row.key); return; }
        // 歧义旧键未迁移前，不用远端旧值制造一个看似更新的身份键偏好。
        if (row.key !== row.origin && (Object.hasOwn(consolePrefs.on, row.origin) || Object.hasOwn(consolePrefs.pending, row.origin))) return;
        // 数据隔离：挂载/刷新只读当前控制台；其他控制台仅在用户改动或有暂存时才发请求。
        if (!row.current) return;
        const result = await callPrefs(row.key, 'GET');
        if (result.ok) {
          row.offline = false;
          const remote = Object.values(result.body?.consoles || {})[0];
          if (typeof remote === 'boolean') consolePrefs.on[row.key] = remote;
        } else if (isRevoked(result)) markRevoked(row.key);
        else row.offline = true;
      }));
      await persistPrefs();
      render();
    })().catch(() => {});
    return refreshing;
  };
  const reportMaster = async value => {
    for (const row of rows.values()) if (!row.revoked) queue(row.key, { master: value });
    await persistPrefs();
    await flushPending();
  };
  const toggleConsole = async origin => {
    if (!enabled) return;
    const value = !consoleOn(origin);
    consolePrefs.on[origin] = value;
    queue(origin, { on: value });
    render();
    await persistPrefs();
    await flushOne(origin);
    render();
  };
  void preference.get().then(value => { enabled = value !== false; render(); }).catch(() => {});

  // 最近一次成功读取的会话列表与源码体检列表：桌面角标统一由开放待办（含源码体检确认卡）+ 未决权限会话同源计算。
  let badgeSessions = null;
  let badgeSourceAudits = null;

  const mergeOpenTodoCards = (cards, sourceAudits) => {
    const hidden = hooks.todos?.hiddenIds?.() instanceof Set ? hooks.todos.hiddenIds() : new Set();
    const base = Array.isArray(cards)
      ? cards.filter(card => !hidden.has(str(card?.id ?? card?.cardId).trim()))
      : [];
    const seen = new Set(base.map(card => str(card?.id ?? card?.cardId).trim()).filter(Boolean));
    const pending = Array.isArray(sourceAudits?.pendingCards) ? sourceAudits.pendingCards : [];
    const extra = [];
    for (const item of pending) {
      if (!item || typeof item !== 'object') continue;
      if (item.approvalState && item.approvalState !== 'pending') continue;
      const chainId = str(item.id || item.card?.chainId).trim();
      const id = str(item.cardId || item.card?.id || (chainId ? `audit-${chainId}` : '')).trim();
      if (!id || seen.has(id) || hidden.has(id) || (chainId && hidden.has(chainId))) continue;
      seen.add(id);
      extra.push({ id, state: 'open' });
    }
    return [...base, ...extra];
  };

  // 解锁且安全连上才把直复上下文（设备令牌+基址）下发原生；断线/未解锁保持现状（上下文保留，直复仍可用），
  // 授权失效（401/重绑）无条件清除。推送过滤在控制台侧按偏好执行，这里只管直复回写所需的凭据下发。
  const syncContext = async () => {
    const state = ctx.state || {};
    const unlocked = typeof state.canShowMain === 'function' ? state.canShowMain() : false;
    const online = str(state.connection).trim() === 'online';
    const revoked = state.needsBind === true;
    if (revoked) { controller.handleUnauthorized(); return false; } // 401/重绑：清去重并撤下原生上下文
    if (enabled === false || !unlocked || !online) return false;
    return controller.syncReplyContext();
  };

  // ---- 通知随已读消失（Spec notify-clear-on-read；PRD Q3 (a)：「看过」只算手机 App 内打开会话详情）----
  // 原生按 tag（服务端 <kind>:<id 摘要>）与存活期本地通知 id 撤销；桥缺方法（旧安装包）或抛错一律静默，
  // 撤销失败不影响通知与角标主流程。
  const native = (method, payload) => {
    try {
      const api = win?.AutoloopNotify;
      if (api && typeof api[method] === 'function') api[method](JSON.stringify(payload));
    } catch { /* 撤销失败不影响主流程 */ }
  };
  // 当前控制台（规范化 origin）：tag 带来源摘要，撤销与批量清理只动当前控制台的通知；一部手机绑多台控制台时
  // 其他控制台的通知不动（复审 P2）。拿不到当前控制台时不撤也不清理。
  const currentOrigin = () => {
    try { return new URL(str(win?.AutoloopConsoleBase || win?.location?.origin || '')).origin.replace(/^null$/, ''); } catch { return ''; }
  };
  const clearIds = (kind, ids) => {
    const origin = currentOrigin();
    if (ids.length && origin) native('clearNotifications', { kind, ids, origin });
  };
  const isVisible = () => doc?.visibilityState !== 'hidden';
  // design:notify-clear-on-open-session：App 前台停在某会话详情即撤销该会话的「新会话回复」通知；
  // 未打开的会话不动。同一会话之后的新回复产生新通知（去重键含回复序号，见 contract）。
  let clearedActive = null;
  const clearActiveSession = ({ force = false } = {}) => {
    if (!isVisible()) { clearedActive = null; return; } // 后台停在详情不算看过；回前台再算
    const id = str(win?.AutoloopActiveSession).trim() || null;
    if (!id) { clearedActive = null; return; }
    if (!force && id === clearedActive) return;
    clearedActive = id;
    clearIds('session-reply', [id]);
  };
  // design:notify-clear-on-decision：决策卡（待办、待我允许）处理后撤销对应通知，角标由 syncCards 同轮重算。
  // 存活期：与上一轮开放集合比对，消失的逐条撤销（覆盖本地通知与推送通知）。
  // design:notify-clear-on-foreground：每次刷新（挂载首轮、app.mjs 回前台 force 刷新、答卡后刷新）把
  // 「仍开放」的集合交给原生，按 tag 批量撤销其余已处理项——App 被杀期间处理过的，降级为下次打开时一次性清理。
  // 会话列表本轮没拿到时不知道权限是否已处理，「待我允许」不清理也不比对。
  let lastOpen = null; // { todo: Set, 'permission-request': Set | null }
  // 存活期本地通知没有 tag（原生按 descriptor.id 的 hashCode 发布）：强制刷新时把「已无未决权限」的会话逐个交给
  // 原生按 id 撤销，覆盖进程被杀前发出、仍留在通知栏的本地「待我允许」。
  const clearHandled = (cards, sessions, { force = false } = {}) => {
    if (!Array.isArray(cards)) return; // 状态缺卡片列表：不知道哪些已处理，不清理
    const todo = new Set((Array.isArray(cards) ? cards : [])
      .filter(card => str(card?.state).trim() === 'open')
      .map(card => str(card?.id ?? card?.cardId).trim()).filter(Boolean));
    const permission = Array.isArray(sessions)
      ? new Set(sessions.filter(item => Array.isArray(item?.pendingPermissions) && item.pendingPermissions.some(p => p && str(p.id).trim()))
        .map(item => str(item.id).trim()).filter(Boolean))
      : null;
    if (lastOpen) {
      clearIds('todo', [...lastOpen.todo].filter(id => !todo.has(id)));
      if (permission && lastOpen['permission-request']) clearIds('permission-request', [...lastOpen['permission-request']].filter(id => !permission.has(id)));
    }
    if (permission && force) clearIds('permission-request', sessions.map(item => str(item?.id).trim()).filter(id => id && !permission.has(id) && !lastOpen?.['permission-request']?.has(id)));
    lastOpen = { todo, 'permission-request': permission || lastOpen?.['permission-request'] || null };
    const keep = { todo: [...todo] };
    if (permission) keep['permission-request'] = [...permission];
    const origin = currentOrigin();
    if (origin) native('pruneNotifications', { keep, origin });
  };

  // 刷新 App 内状态和角标；通知由推送链展示，避免重复提醒。
  let lastRefresh = -Infinity;
  const refreshState = async ({ force = false, sourceAudits: providedAudits } = {}) => {
    if (typeof ctx.client?.api !== 'function') return;
    if (!force && now() - lastRefresh < REFRESH_MIN_MS) return;
    // 未解锁或授权已失效时不再发请求，避免对已撤销的设备再打一次 401。
    const current = ctx.state || {};
    if (current.needsBind === true) return;
    if (typeof current.canShowMain === 'function' && !current.canShowMain()) return;
    lastRefresh = now();
    try {
      const state = await ctx.client.api('state');
      let sessions = null;
      try { const list = await ctx.client.api('sessions'); sessions = Array.isArray(list) ? list : (Array.isArray(list?.sessions) ? list.sessions : null); } catch (error) { if (error?.status === 401) throw error; }
      if (providedAudits && typeof providedAudits === 'object') {
        badgeSourceAudits = providedAudits;
      } else {
        let fetchedAudits = null;
        try {
          const data = await ctx.client.api('source-audits');
          if (data && Array.isArray(data.pendingCards)) fetchedAudits = data;
        } catch (error) {
          if (error?.status === 401) throw error;
        }
        badgeSourceAudits = fetchedAudits || hooks.todos?.sourceAudits?.() || badgeSourceAudits;
      }
      if (Array.isArray(sessions)) { badgeSessions = sessions; try { renderDesignConfirm(sessions); } catch { /* 确认卡渲染失败不影响通知 */ } }
      const mergedCards = Array.isArray(state?.cards) ? mergeOpenTodoCards(state.cards, badgeSourceAudits) : state?.cards;
      controller.setBadge(F.badgeCount(mergedCards, sessions));
      try { clearHandled(mergedCards, sessions, { force }); clearActiveSession({ force: true }); } catch { /* 撤销失败不影响主流程 */ }
    } catch (error) {
      if (error?.status === 401) controller.handleUnauthorized();
    }
  };

  // ---- 设计稿确认卡（设计稿 ⑥，与网页同文案）：待我处理页顶部，待确认 / 已确认 / 需要修改 / 失效 四态 ----
  // design:confirm-by-click（App）：点「确认设计稿」即记录；摘要随卡片带回，设计稿已更新则服务端拒绝并提示重新确认。
  // 点卡与会话里口头确认等效，确认只由主人产生，App 不代确认。
  let designBox = null;
  const ensureDesignBox = () => {
    if (designBox) return designBox;
    const page = doc.getElementById?.('page-todos');
    if (!page || typeof doc.createElement !== 'function') return null;
    designBox = doc.createElement('div');
    designBox.setAttribute?.('data-design-confirm-root', '');
    if (typeof page.prepend === 'function') page.prepend(designBox); else page.appendChild(designBox);
    return designBox;
  };
  const designBase = () => str(ctx.client?.origin || win?.AutoloopConsoleBase || win?.location?.origin || '');
  const postDesign = async (sessionId, body) => {
    const store = ctx.client?.tokenStore;
    const token = store && typeof store.get === 'function' ? await store.get() : null;
    if (!token) throw new Error(t('尚未绑定设备，请重新绑定后再操作'));
    let response;
    try {
      response = await doFetch(new URL(`/api/mobile/sessions/${encodeURIComponent(sessionId)}/design-confirm`, designBase()).toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token },
        body: JSON.stringify(body),
      });
    } catch { throw new Error(t('无法连接控制台，操作未提交，请重试')); }
    let payload = {};
    try { payload = await response.json(); } catch { /* 非 JSON */ }
    if (!response.ok) throw new Error(str(payload?.error) || t('操作失败（{0}）', response.status));
    return payload;
  };
  const openDesignPreview = async (sessionId, previewPath) => {
    const issued = await ctx.client.sessionPreviewTicket(sessionId, previewPath);
    win?.open?.(designBase() + str(issued?.url), '_blank');
  };
  const DESIGN_INVALIDATED_TEXT = '设计稿已更新，之前的确认失效，需重新确认';
  const DESIGN_REVISE_TEXT = '请输入修改意见（回到设计会话，旧确认作废）';
  let designTranslations = [];
  const unsubscribeLanguage = onLangChange(() => { for (const update of designTranslations) update(); render(); });
  const renderDesignConfirm = sessions => {
    const box = ensureDesignBox();
    if (!box) return;
    const list = (Array.isArray(sessions) ? sessions : []).filter(item => item?.designConfirm && (item.kind || 'scheduling') === 'design');
    const fmt = iso => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? str(iso) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    designTranslations = [];
    const localize = (element, key, ...args) => {
      const update = () => { element.textContent = t(key, ...args); };
      designTranslations.push(update); update();
      return element;
    };
    const cards = list.map(session => {
      const info = session.designConfirm;
      const card = doc.createElement('div');
      card.className = `design-confirm-card ${info.status}`;
      card.setAttribute?.('data-design-confirm', info.status);
      card.setAttribute?.('data-card-id', `design-${session.id}`);
      const title = localize(doc.createElement('b'), '设计稿待确认');
      const summary = doc.createElement('p'); summary.className = 'design-confirm-summary'; summary.textContent = str(info.summary);
      card.append(title, summary);
      const banner = (text, kind) => { const b = doc.createElement('div'); b.className = `design-confirm-banner ${kind || ''}`.trim(); b.textContent = text; card.appendChild(b); return b; };
      if (info.status === 'confirmed' && info.confirmation) {
        localize(banner('', 'ok'), '已确认 · 确认人：{0} · {1}{2}', str(info.confirmation.by), fmt(info.confirmation.at), info.confirmation.sourceLabel ? ` · ${str(info.confirmation.sourceLabel)}` : '');
        return card;
      }
      if (info.status === 'invalidated') localize(banner('', 'bad'), DESIGN_INVALIDATED_TEXT);
      if (info.status === 'revise') localize(banner(''), DESIGN_REVISE_TEXT);
      const errorLine = doc.createElement('div'); errorLine.className = 'design-confirm-error'; errorLine.hidden = true;
      const run = async (body, button) => {
        button.disabled = true; errorLine.hidden = true;
        try { await postDesign(session.id, { ...body, digest: info.digest }); await refreshState({ force: true }); }
        catch (error) { errorLine.textContent = str(error?.message) || t('操作失败，请重试'); errorLine.hidden = false; }
        finally { button.disabled = false; }
      };
      const actions = doc.createElement('div'); actions.className = 'design-confirm-actions';
      const mk = (text, onClick, primary) => { const b = localize(doc.createElement('button'), text); b.setAttribute('type', 'button'); b.className = primary ? 'design-confirm-btn primary' : 'design-confirm-btn'; b.addEventListener('click', () => onClick(b)); actions.appendChild(b); return b; };
      if (info.previewPath) mk('打开预览', async button => { button.disabled = true; try { await openDesignPreview(session.id, info.previewPath); } catch { errorLine.textContent = t('预览加载失败，可重试'); errorLine.hidden = false; } finally { button.disabled = false; } });
      mk('确认设计稿', button => run({ action: 'confirm' }, button), true);
      const form = doc.createElement('div'); form.className = 'design-confirm-revise'; form.hidden = true;
      const input = doc.createElement('input'); input.setAttribute('type', 'text');
      const translateInput = () => { input.setAttribute('placeholder', t(DESIGN_REVISE_TEXT)); input.setAttribute('aria-label', t('设计稿修改意见')); };
      designTranslations.push(translateInput); translateInput();
      const send = localize(doc.createElement('button'), '发送修改意见'); send.setAttribute('type', 'button'); send.className = 'design-confirm-btn';
      send.addEventListener('click', () => { const note = str(input.value).trim(); if (!note) { errorLine.textContent = t('请写明要改什么'); errorLine.hidden = false; return; } void run({ action: 'revise', note }, send); });
      form.append(input, send);
      mk('需要修改', () => { form.hidden = !form.hidden; });
      card.append(actions, form, errorLine);
      return card;
    });
    box.replaceChildren(...cards);
  };

  // core 页每次重渲染只交开放待办数；叠加最近会话里的未决权限后，统一复用 badgeCount 口径。
  const setBadge = count => {
    const open = Number(count);
    const normalized = Number.isFinite(open) && open >= 0 ? Math.floor(open) : 0;
    return controller.setBadge(normalized + F.badgeCount([], badgeSessions));
  };

  // 与已有钩子串联而非覆盖：先前挂的 setBadge/refresh（含外部包装）继续生效。
  const prev = hooks.notify && typeof hooks.notify === 'object' ? hooks.notify : {};
  hooks.notify = {
    ...prev,
    setBadge: count => { try { prev.setBadge?.(count); } catch { /* 前序钩子失败不影响原生角标 */ } return setBadge(count); },
    refresh: options => { try { prev.refresh?.(); } catch { /* 同上 */ } return refreshState(options); },
    syncContext: () => syncContext(),
    handleUnauthorized: () => controller.handleUnauthorized(),
  };

  // 设置开关：偏好存安全存储（带 key 的接口），切换后同步直复上下文并向各控制台上报（控制台侧过滤推送）。
  function node(tag, className, text) {
    const el = doc.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text; // 上游文本一律 textContent
    return el;
  }
  function render() {
    const toggle = doc.createElement('button');
    toggle.setAttribute('type', 'button');
    toggle.setAttribute('aria-pressed', String(enabled));
    toggle.textContent = enabled ? t('系统通知：已开启') : t('系统通知：已关闭');
    toggle.addEventListener('click', async () => {
      // controller.setEnabled 持久化偏好并在关闭时撤下原生直复上下文（单次写入）。
      enabled = await controller.setEnabled(!enabled);
      if (enabled) await syncContext();
      render();
      await reportMaster(enabled);
    });
    const visible = [...rows.values()].filter(row => !row.revoked);
    const list = node('div', 'notify-consoles');
    list.setAttribute('aria-label', t('按控制台'));
    if (listError) list.appendChild(node('p', 'notify-hint', t('读取控制台列表失败，请稍后重试')));
    for (const row of visible) {
      const muted = !consoleOn(row.key);
      const item = node('div', 'notify-console-row');
      const meta = node('div', 'notify-console-meta');
      meta.appendChild(node('div', 'notify-console-name', row.name));
      const status = !enabled ? t('已被总开关停用') : muted ? t('已屏蔽该控制台推送') : row.offline ? t('离线，恢复后生效') : t('推送中');
      meta.appendChild(node('div', 'notify-console-sub', `${row.origin} · ${status}`));
      if (enabled && muted && row.offline) meta.appendChild(node('div', 'notify-console-sub', t('离线，恢复后生效')));
      const sw = doc.createElement('button');
      sw.className = enabled ? 'notify-sw' : 'notify-sw disabled';
      sw.setAttribute('type', 'button');
      sw.setAttribute('aria-pressed', String(!muted));
      sw.setAttribute('aria-label', t('屏蔽或恢复 {0} 的通知', row.name));
      sw.setAttribute('data-origin', row.origin);
      if (!enabled) { sw.setAttribute('disabled', ''); sw.setAttribute('aria-disabled', 'true'); }
      sw.addEventListener('click', () => toggleConsole(row.key));
      item.appendChild(meta);
      item.appendChild(sw);
      list.appendChild(item);
    }
    root.replaceChildren(toggle, list);
  }
  render();
  void refreshConsoles();
  const unsubscribe = typeof hooks.consoles?.subscribe === 'function' ? hooks.consoles.subscribe(() => { void refreshConsoles(); }) : null;

  controller.registerReply(win, REPLY_CALLBACK_NAME);
  // App 启动进入主界面后首轮校准：锁定/待重绑时 refreshState 自行跳过，不新增轮询。
  if (initialRefresh) void refreshState({ force: true });
  // 点击系统通知拉起 App：热启动由原生回拨 autoloop:notify-open；冷启动时回拨早于页面就绪会丢，
  // 挂载时再向原生取一次暂存路由。两条路径都清掉暂存，避免之后重载再次误跳。
  const openRoute = route => { try { F.openSessionFromNotification?.(win, route); } catch { /* 定位失败不影响 App */ } };
  // design:notify-locate-highlight：点「待我允许/待我决策」通知后切到待办、滚动到对应卡并高亮 2 秒；
  // 点会话新回复停在最新回复（会话页取待开会话）。定位失败降级为打开待我处理列表，不丢通知。
  // design:notify-handled-hint：卡已处理/会话已关闭时提示「这条请求已处理」，不报错不空白。
  const locate = route => {
    if (!route || typeof route !== 'object') return Promise.resolve();
    if (route.page === 'session') {
      openRoute(route);
      return checkSessionHandled(route.sessionId).catch(() => {});
    }
    if (route.page === 'todos') return locateTodo(route.cardId).catch(() => { selectPage('todos'); });
    return Promise.resolve();
  };
  const selectPage = name => {
    try { (hooks.selectTab || win?.AutoloopNav?.selectTab)?.(name); } catch { /* 导航失败不影响通知 */ }
  };
  const showHint = () => {
    try {
      const host = doc.body || root;
      const hint = doc.createElement('div'); // 每次独立一条，连续多条互不覆盖
      hint.className = 'notify-handled-hint';
      hint.setAttribute?.('role', 'status');
      hint.textContent = HANDLED_HINT;
      host.appendChild(hint);
      setTimeout(() => { try { hint.remove?.(); } catch { /* 已移除 */ } }, HINT_MS);
    } catch { /* 提示失败不影响主流程 */ }
  };
  const apiList = async (name, key) => {
    if (typeof ctx.client?.api !== 'function') return null;
    const data = await ctx.client.api(name);
    return Array.isArray(data) ? data : (Array.isArray(data?.[key]) ? data[key] : null);
  };
  async function checkSessionHandled(sessionId) {
    const id = str(sessionId).trim();
    if (!id) return;
    const list = await apiList('sessions', 'sessions');
    if (list && !list.some(item => str(item?.id) === id)) showHint(); // 会话已关闭：停在列表并提示
  }
  const findCardEl = id => {
    const all = typeof doc.querySelectorAll === 'function' ? doc.querySelectorAll('[data-card-id]') : [];
    return [...all].find(el => el.getAttribute?.('data-card-id') === id) || null;
  };
  async function locateTodo(cardId) {
    const id = str(cardId).trim();
    selectPage('todos'); // 先落到待我处理列表：后续任何一步失败都停在这里
    if (!id) return;
    let refreshed = null;
    try { win?.dispatchEvent?.(new win.CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'push', track: promise => { refreshed = promise; } } })); } catch { /* 继续用当前数据定位 */ }
    if (refreshed) await refreshed;
    let cards = null;
    try { cards = await apiList('state', 'cards'); } catch { cards = null; }
    if (cards === null) { try { const state = typeof ctx.client?.api === 'function' ? await ctx.client.api('state') : null; cards = Array.isArray(state?.cards) ? state.cards : null; } catch { cards = null; } }
    if (cards) {
      let audits = hooks.todos?.sourceAudits?.() || badgeSourceAudits;
      try {
        const data = typeof ctx.client?.api === 'function' ? await ctx.client.api('source-audits') : null;
        if (data && Array.isArray(data.pendingCards)) audits = data;
      } catch { /* 维持已有快照 */ }
      cards = mergeOpenTodoCards(cards, audits);
    }
    if (cards && !cards.some(card => str(card?.id ?? card?.cardId) === id && (card?.state ?? 'open') === 'open')) { showHint(); return; }
    for (let i = 0; i < LOCATE_TRIES; i++) {
      const el = findCardEl(id);
      if (el) {
        try { el.scrollIntoView?.({ block: 'center', behavior: 'smooth' }); } catch { /* 滚动失败仍高亮 */ }
        el.classList?.add('notify-highlight');
        setTimeout(() => { try { el.classList?.remove('notify-highlight'); } catch { /* 节点已卸载 */ } }, HIGHLIGHT_MS);
        return;
      }
      await new Promise(resolve => setTimeout(resolve, LOCATE_WAIT_MS));
    }
  }
  const onNotifyOpen = event => { F.takeLaunchRoute?.(win); void locate(event?.detail); };
  win?.addEventListener?.('autoloop:notify-open', onNotifyOpen);
  const onPushOpen = event => {
    if (event?.detail?.page !== 'todos') return;
    win.AutoloopPendingCard = null;
    hooks.projectFilter?.selectAll?.();
    void locate(event.detail);
  };
  win?.addEventListener?.('autoloop:push-open', onPushOpen);
  if (win?.AutoloopPendingCard) onPushOpen({ detail: { page: 'todos', cardId: win.AutoloopPendingCard } });
  const launch = F.takeLaunchRoute?.(win);
  if (launch) void locate(launch);
  // 定时检查顺带：控制台集合变化（单控制台模式绑定后才出现）即重读；有暂存则补报。
  const signature = () => { try { return JSON.stringify((hooks.consoles?.list?.() || []).map(item => [item?.consoleId || item?.origin, item?.current])); } catch { return 'error'; } };
  let lastSignature = signature();
  const handle = setTimer(() => {
    const next = signature();
    if (next !== lastSignature) { lastSignature = next; void refreshConsoles(); } else void flushPending();
    try { clearActiveSession(); } catch { /* 撤销失败不影响定时检查 */ }
    return syncContext();
  }, checkMs);
  return () => {
    clearTimer(handle);
    unsubscribeLanguage();
    try { if (typeof unsubscribe === 'function') unsubscribe(); } catch { /* 退订失败不影响卸载 */ }
    controller.unregisterReply(win, REPLY_CALLBACK_NAME);
    win?.removeEventListener?.('autoloop:notify-open', onNotifyOpen);
    win?.removeEventListener?.('autoloop:push-open', onPushOpen);
  };
}
