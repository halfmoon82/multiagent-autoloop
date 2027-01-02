import { spawn } from 'node:child_process';
import path from 'node:path';
import { createNodeEventSource } from './node-events.mjs';
import { withPush } from './push-dispatch.mjs';
import { getCardRouting } from './card-routing.mjs';
import {
  decorateFallbackHumanCard,
  shouldHideCardFromHumanTodo,
  classifyCardSessionScope,
  buildDecisionCardDedupKey,
} from './card-router.mjs';
import { createMemAlertSource } from './mem-throttle.mjs';
import {
  buildTodoNotification, buildNodeDoneNotification, buildSessionReplyNotification, buildPermissionNotification, isNotifiableNodeEvent, badgeCount,
  isChainDoneEvent, buildChainDoneNotification, clean, cleanMultiline, formatNotificationSubtitle, normalizeSessionType, sessionKindBadge, toWellFormedText, truncateGraphemes,
} from '../mobile/src/features/notifications/index.mjs';
import { createSyncState, reconcile, processedCardKeys, syncPrompt } from '../mobile/src/features/device-sync/index.mjs';
import { createNotificationLog } from './notification-log.mjs';
import { sourceAuditTodoCards } from './opt-chain.mjs';
import { readOptChainState } from './opt-chain-sweep.mjs';
import { readHubSnapshotState } from './card-closeout.mjs';
import { createHubCardReaders } from './hub-usage-db.mjs';

const MAX_RECENT_EVENTS = 100;
const HAS_KIND_BADGE_RE = /【(?:普通|设计|调度)】/;

function routeForDescriptor(descriptor = {}, consoleOrigin = '') {
  const click = descriptor?.click && typeof descriptor.click === 'object' ? descriptor.click : {};
  const route = {};
  for (const key of ['page', 'cardId', 'runId', 'nodeId', 'sessionId', 'permissionId', 'sessionType']) {
    if (click[key] !== undefined && click[key] !== null) route[key] = truncateGraphemes(toWellFormedText(click[key]), 120, '');
  }
  if (descriptor?.kind === 'session-reply') {
    route.sessionType = normalizeSessionType(route.sessionType || descriptor?.sessionType || descriptor?.sessionKind, 'normal');
  } else if (!route.sessionType && descriptor?.kind === 'permission-request' && descriptor?.sessionType) {
    route.sessionType = truncateGraphemes(toWellFormedText(descriptor.sessionType), 40, '');
  }
  const hash = route.page === 'todos' ? '#cards' : route.page === 'session' ? '#sessions' : '#overview';
  route.view = hash.slice(1);
  const origin = truncateGraphemes(toWellFormedText(consoleOrigin || '').trim().replace(/\/+$/, ''), 200, '');
  const targetUrl = origin ? `${origin}/${hash}` : `/${hash}`;
  return { route, targetUrl };
}

// 统一结构化通知事件：供 Mac 桌面客户端多控制台监听、权限恢复引导与点击直达路由消费。
export function toNotificationEvent(descriptor = {}, { consoleName = null, consoleOrigin = '', now = Date.now } = {}) {
  const resolvedConsole = clean(descriptor.consoleName || consoleName || '') || '本机控制台';
  const isReply = String(descriptor.kind || '') === 'session-reply';
  const replyType = isReply ? normalizeSessionType(descriptor.sessionType ?? descriptor.sessionKind ?? descriptor.click?.sessionType, 'normal') : null;
  const subtitle = descriptor.consoleName && descriptor.subtitle && (!isReply || HAS_KIND_BADGE_RE.test(descriptor.subtitle))
    ? clean(descriptor.subtitle)
    : formatNotificationSubtitle({ ...descriptor, ...(isReply ? { sessionType: replyType } : {}), consoleName: resolvedConsole }, resolvedConsole);
  const title = truncateGraphemes(clean(descriptor.title || 'NoMoTo 通知'), 120, '…') || 'NoMoTo 通知';
  const shortBody = truncateGraphemes(clean(descriptor.shortBody || descriptor.body || ''), 240, '…');
  const longBody = cleanMultiline(descriptor.longBody || descriptor.shortBody || descriptor.body || '', 1600);
  const { route, targetUrl } = routeForDescriptor(descriptor, consoleOrigin);
  const ts = Number(typeof now === 'function' ? now() : now);
  return {
    kind: String(descriptor.kind || ''),
    id: String(descriptor.id || ''),
    key: String(descriptor.key || ''),
    title,
    subtitle,
    shortBody,
    longBody,
    body: clean(descriptor.body || shortBody),
    project: clean(descriptor.project || '') || '未识别',
    consoleName: resolvedConsole,
    consoleOrigin: truncateGraphemes(toWellFormedText(consoleOrigin || ''), 200, ''),
    ...(isReply ? { sessionType: replyType, sessionKindBadge: sessionKindBadge(replyType) } : {}),
    route,
    targetUrl,
    badgeCount: Number.isFinite(Number(descriptor.badgeCount)) ? Number(descriptor.badgeCount) : null,
    at: Number.isFinite(ts) ? new Date(ts).toISOString() : new Date().toISOString(),
  };
}

// macOS 原生系统通知：通过 osascript on run argv 传参（防引号/换行注入），支持副标题与多行长正文。
export function macosNotify(descriptor = {}, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (platform !== 'darwin') return;
  const title = truncateGraphemes(clean(descriptor?.title || 'NoMoTo 通知'), 120, '…') || 'NoMoTo 通知';
  const rawSubtitle = String(descriptor?.subtitle || '');
  const resolvedSubtitle = descriptor?.kind === 'session-reply' && !HAS_KIND_BADGE_RE.test(rawSubtitle)
    ? formatNotificationSubtitle(descriptor)
    : rawSubtitle;
  const subtitle = truncateGraphemes(clean(resolvedSubtitle), 160, '…');
  const body = cleanMultiline(descriptor?.longBody || descriptor?.shortBody || descriptor?.body || '', 1600);
  const scriptLines = subtitle
    ? ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv) sound name "Glass"', 'end run']
    : ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv) sound name "Glass"', 'end run'];
  const args = [...scriptLines.flatMap(line => ['-e', line]), '--', body, title, ...(subtitle ? [subtitle] : [])];
  try {
    const child = spawnImpl('osascript', args, { stdio: 'ignore' });
    child?.on?.('error', () => { /* 通知不可用则静默跳过 */ });
  } catch { /* 同上 */ }
}

// 生产装配：会话管理器由 createConsoleServer 装进它自己的 config 副本，启动脚本的原始 config 里没有，
// 所以会话来源必须从 server 取；server 未暴露时退回 CardNotifier 的缺省（读 config，没有则不启用）。
export function createConsoleNotifier({ config, server, ...options } = {}) {
  const fetchSessions = options.fetchSessions
    || (typeof server?.listSessions === 'function' ? () => server.listSessions() : undefined);
  const fetchSourceAudits = options.fetchSourceAudits
    || (typeof server?.listSourceAudits === 'function' ? () => server.listSourceAudits() : undefined);
  // 推送装配：事件通知除原通道（macOS 桌面/测试桩）外，fire-and-forget 走华为推送分发。
  // server 未装分发器或凭据未配置（enabled=false）时行为与接线前完全一致。
  const notify = withPush(options.notify || macosNotify, server?.pushDispatcher);
  // 节点完成事件源：Hub /v1/state 不返回 nodeEvents，缺省读 dag-runs 根 run 里已合并 PR（节点真正完成）。
  const fetchNodeEvents = options.fetchNodeEvents
    || (config?.root ? createNodeEventSource({ directory: path.join(config.root, 'dag-runs') }) : undefined);
  // 内存告警（PRD 8.2）：读 mem-monitor 状态文件，配置缺省关闭（关闭时不产生任何通知）。
  const fetchAlerts = options.fetchAlerts || (config?.root ? createMemAlertSource({ root: config.root }) : undefined);
  // 自动退回与控制台共用同一 cardRouting / cardDelegateStore / sessionDecisions（原始 config 不含 server 装配出的持久化台账）。
  const effectiveConfig = config
    ? {
        ...config,
        ...(!config.cardDelegateStore && server?.cardDelegateStore ? { cardDelegateStore: server.cardDelegateStore } : {}),
        ...(!config.sessionDecisions && server?.sessionDecisions ? { sessionDecisions: server.sessionDecisions } : {}),
        ...(!config.schedulingSessions && server?.schedulingSessions ? { schedulingSessions: server.schedulingSessions } : {}),
      }
    : config;
  const routing = options.routing !== undefined ? options.routing : server?.cardRouting;
  const notifier = new CardNotifier({ config: effectiveConfig, ...options, routing, notify, fetchSessions, fetchNodeEvents, fetchAlerts, fetchSourceAudits });
  server?.attachNotifier?.(notifier);
  return notifier;
}

// hub.db 投影里 options 是 JSON 字符串，/v1/state 的 cardView 则是数组；对齐供路由质量门与退回事件读取。
function parseLocalCardOptions(card) {
  if (typeof card?.options !== 'string') return card;
  let options = [];
  try { const parsed = JSON.parse(card.options); if (Array.isArray(parsed)) options = parsed; } catch { /* 非法 JSON 按空选项 */ }
  return { ...card, options };
}

// 单一通知事件分发：轮询「待我处理」开放卡片、「节点成功完成」回执与「会话新回复」，分别构建独立系统通知并去重。
// 去重状态只此一份（this.notified）；角标数量由 badgeCount(open) 同步；通知失败不影响主流程。
// 首次轮询只做种子（避免重启后对存量刷屏）；重开产生新 revision 才是新决策，已处理事项不重复提交。
// 普通失败、自动重试、调度自愈不通知：isNotifiableNodeEvent 只放行 done 回执；
// 失败若形成待办，则只发该待办通知（卡片照常分发）。
export class CardNotifier {
  #pollPromise = null;
  #pollQueued = false;

  constructor({ config, intervalMs = 15000, notify = macosNotify, fetchState, fetchOpenCards, setTimer = setInterval, clearTimer = clearInterval, routing, fetchNodeEvents, fetchSessions, fetchAlerts, fetchSourceAudits, setBadge, syncState = null, onSyncPrompt = null, onEvent = null, now = Date.now, log = undefined } = {}) {
    // 路由装配复用本轮询周期；无数据目录（如纯通知测试）则不启用。
    this.config = config || null;
    this.now = now;
    this.consoleName = clean(config?.consoleName || config?.publicHost || '') || null;
    this.consoleOrigin = config?.publicHost ? `https://${String(config.publicHost).trim()}` : '';
    this.routing = routing === undefined ? getCardRouting(config) : routing;
    this.intervalMs = intervalMs;
    this.notify = notify;
    this.fetchState = fetchState || (() => readHubSnapshotState(config));
    const localCardsEnabled = Boolean(config?.root) && process.env.HUB_SNAPSHOT_ENABLED !== '0' && config?.hubSnapshot !== false;
    const cardReaders = fetchOpenCards === undefined && localCardsEnabled
      ? createHubCardReaders(config.root, { rulesFile: config.rulesFile || path.join(config.root, 'rules.json') })
      : null;
    this.cardReaders = cardReaders;
    this.fetchOpenCards = fetchOpenCards !== undefined ? fetchOpenCards : (cardReaders ? async () => (await cardReaders.readCards()).map(parseLocalCardOptions) : null);
    this.fetchNodeEvents = fetchNodeEvents || null;
    this.fetchSourceAudits = typeof fetchSourceAudits === 'function'
      ? fetchSourceAudits
      : (config?.root ? () => readOptChainState(config.root) : null);
    // 本机告警来源（内存紧张/严重/恢复）：来源自己去重，返回的每条都是新告警；未注入则不启用。
    this.fetchAlerts = typeof fetchAlerts === 'function' ? fetchAlerts : null;
    // 会话新回复事件源（普通/设计/调度全类型）：缺省惰性读控制台会话管理器（server 装配后才存在），没有则不启用。
    this.fetchSessions = fetchSessions || (() => config?.schedulingSessions?.list?.() ?? []);
    this.setBadge = setBadge || (() => {});
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.seeded = false;
    this.notified = new Map();
    this.subscribers = new Set();
    if (typeof onEvent === 'function') this.subscribers.add(onEvent);
    this.eventBuffer = [];
    // 会话按自身首次出现种子：重启时调度会话是在首轮轮询之后逐个恢复的，
    // 首次出现的会话只有最新回复晚于本进程启动才算新回复，否则只记为已读（重启不刷屏）。
    this.startedAt = Number(now()) || 0;
    this.seenSessions = new Set();
    this.handle = null;
    // 跨设备同步（Spec §7 / issue 12）：注入共享状态来源后，任意设备提交即在本设备生效；
    // 未注入时维持原有桌面通知行为，不改变现有调用方（含 scripts/start.mjs）。
    this.syncStateProvider = typeof syncState === 'function' ? syncState : null;
    this.onSyncPrompt = typeof onSyncPrompt === 'function' ? onSyncPrompt : null;
    this.sharedSyncState = createSyncState();
    // 通知链路落盘（#520/#465）：未显式注入时按数据目录写 logs/notifications.jsonl；无数据目录则整体关闭。
    this.log = typeof log === 'function' ? log : (config?.root ? createNotificationLog(config.root) : null);
    this.hubFailures = 0;
  }

  // 拉取并对账共享状态：远端缺失/更旧/同步失败时保留本地最新一致状态（不回退），
  // 仅失败时把可读提示交给调用方呈现；提示失败不影响通知主流程。
  async loadSharedState() {
    if (!this.syncStateProvider) return;
    let remote = null;
    let error = null;
    try { remote = await this.syncStateProvider(); } catch (err) { error = err; }
    this.sharedSyncState = reconcile(this.sharedSyncState, remote);
    if (error && this.onSyncPrompt) {
      try { this.onSyncPrompt(syncPrompt(this.sharedSyncState, error)); } catch { /* 提示失败不影响主流程 */ }
    }
  }

  start() {
    if (this.handle) return;
    this.#writeLog({ type: 'start', intervalMs: this.intervalMs });
    if (!this.#pollPromise) this.poll();
    this.handle = this.setTimer(() => { if (!this.#pollPromise) this.poll(); }, this.intervalMs);
    this.handle?.unref?.(); // 通知轮询不得阻止进程退出
  }

  stop() {
    this.#pollQueued = false;
    if (this.handle) {
      this.clearTimer(this.handle);
      this.handle = null;
      this.#writeLog({ type: 'stop' });
    }
    this.cardReaders?.close?.();
  }

  async nodeCompletionEvents(state) {
    if (this.fetchNodeEvents) {
      try { const list = await this.fetchNodeEvents(); return Array.isArray(list) ? list : []; }
      catch { return []; }
    }
    return Array.isArray(state?.nodeEvents) ? state.nodeEvents : [];
  }

  // 会话列表来源失败/脏数据一律当作没有新回复，不影响待办与节点完成通知。
  async sessionList() {
    if (!this.fetchSessions) return [];
    try { const list = await this.fetchSessions(); return Array.isArray(list) ? list : []; }
    catch { return []; }
  }

  async sourceAuditCards(state) {
    if (this.fetchSourceAudits) {
      try { return sourceAuditTodoCards(await this.fetchSourceAudits()); }
      catch { return []; }
    }
    return state?.sourceAudits ? sourceAuditTodoCards(state.sourceAudits) : [];
  }

  markSessionSeen(session) {
    const id = session && typeof session === 'object' ? String(session.id ?? '').trim() : '';
    if (id) this.seenSessions.add(id);
  }

  // 单行落盘；日志自身失败不抛（通知主流程优先）。
  #writeLog(record) {
    if (!this.log) return;
    try { this.log(record); } catch { /* 日志失败不影响主流程 */ }
  }

  // 发送快照：待办卡与未决权限会话（只留脱敏后的诊断字段，不含正文命令或凭据）。
  #snapshot(open, sessions) {
    return {
      openCards: (open || []).slice(0, 10).map(card => ({ id: card?.id, title: clean(card?.title) })),
      pendingSessions: (sessions || []).slice(0, 10).map(session => ({ sessionId: session?.id, title: clean(session?.title), kind: session?.kind })),
    };
  }

  subscribe(listener) {
    if (typeof listener !== 'function') return () => {};
    this.subscribers.add(listener);
    return () => { this.subscribers.delete(listener); };
  }

  recentEvents(limit = 50) {
    const count = Math.max(0, Math.min(MAX_RECENT_EVENTS, Math.floor(Number(limit) || 50)));
    return this.eventBuffer.slice(-count);
  }

  // 发一条并对结果落盘：sent / error（error 带简短原因，供事后定位「发了没到」）；同时推送结构化事件流。
  #send(descriptor, snapshot) {
    const event = toNotificationEvent(descriptor, {
      consoleName: this.consoleName,
      consoleOrigin: this.consoleOrigin,
      now: this.now,
    });
    const needsConsole = !descriptor.consoleName && this.consoleName;
    const needsSubtitle = Boolean(event.subtitle) && event.subtitle !== descriptor.subtitle;
    const outbound = needsConsole || needsSubtitle
      ? { ...descriptor, ...(needsConsole ? { consoleName: this.consoleName } : {}), ...(needsSubtitle ? { subtitle: event.subtitle } : {}) }
      : descriptor;
    let result = 'sent';
    let error = null;
    try { this.notify(outbound); } catch (caught) { result = 'error'; error = clean(caught?.message ?? caught); }
    this.eventBuffer.push(event);
    if (this.eventBuffer.length > MAX_RECENT_EVENTS) this.eventBuffer.shift();
    for (const listener of this.subscribers) {
      try { listener(event); } catch { /* 订阅方异常不影响通知主流程 */ }
    }
    this.#writeLog({
      type: 'notification', kind: event.kind, key: clean(descriptor.key), title: event.title, subtitle: event.subtitle,
      body: event.body, shortBody: event.shortBody, badgeCount: descriptor.badgeCount, result, ...(error ? { error } : {}), ...snapshot,
    });
    return result === 'sent';
  }

  // 首次出现的会话：最新回复早于启动（或时间缺失/无法解析）视为历史，只种子不推送。
  isRestoredHistory(descriptor) {
    const id = String(descriptor.sessionId);
    if (this.seenSessions.has(id)) return false;
    this.seenSessions.add(id);
    const at = Date.parse(descriptor.replyAt || '');
    return !(Number.isFinite(at) && at > this.startedAt);
  }

  // 角标 = 开放待办 + 有未决权限请求的会话（2026-12-01 主人口径）；处理后清零。
  syncBadge(open, sessions = null) {
    try { this.setBadge(badgeCount(open, sessions)); } catch { /* 角标同步失败不影响主流程 */ }
  }

  // 本机告警不依赖中台（中台变慢往往正是内存紧张的结果），也不参与首轮种子；来源失败静默跳过。
  async sendAlerts() {
    if (!this.fetchAlerts) return;
    let list;
    try { list = await this.fetchAlerts(); } catch { return; }
    for (const descriptor of Array.isArray(list) ? list : []) {
      if (!descriptor?.key || this.notified.has(descriptor.key)) continue;
      this.notified.set(descriptor.key, true);
      this.#send(descriptor, { openCards: [], pendingSessions: [] });
    }
  }

  poll() {
    if (this.#pollPromise) {
      this.#pollQueued = true;
      return this.#pollPromise;
    }
    this.#pollPromise = (async () => {
      do {
        this.#pollQueued = false;
        await this.#pollOnce();
      } while (this.#pollQueued);
    })().finally(() => {
      this.#pollPromise = null;
      this.#pollQueued = false;
    });
    return this.#pollPromise;
  }

  async #pollOnce() {
    await this.sendAlerts();
    let state;
    try { state = await this.fetchState(); }
    catch (error) {
      // 中台断线等下次轮询；连续失败逐次落盘（#465：静默死亡事故后要求有可查信号）。
      this.hubFailures += 1;
      this.#writeLog({ type: 'poll', ok: false, error: String(error?.message ?? error).slice(0, 200), consecutive: this.hubFailures });
      return;
    }
    this.hubFailures = 0;

    const sessions = await this.sessionList();

    // 多设备同步：已被任意设备处理的卡片从本地待办/角标视图移除；失败时沿用上次一致状态。
    await this.loadSharedState();
    let hubOpen = (state?.cards || []).filter(card => card?.state === 'open');
    if (this.fetchOpenCards) {
      try {
        const localOpen = await this.fetchOpenCards();
        if (Array.isArray(localOpen)) hubOpen = localOpen.filter(card => card?.state === 'open');
      } catch { /* 本地库不可读时沿用快照卡片，不把旧待办静默清空 */ }
    }
    const processed = processedCardKeys(this.sharedSyncState);
    if (processed.size) hubOpen = hubOpen.filter(card => !processed.has(String(card?.id)));
    let implementationOpen = [];
    if (this.routing) {
      try {
        const delegated = new Set((await this.routing.routeOpenCards(hubOpen)).map(String));
        const remaining = hubOpen.filter(card => !delegated.has(String(card.id)));
        if (typeof this.routing.reconcileOpenCards === 'function') {
          const reconciled = this.routing.reconcileOpenCards(remaining, {
            sessions,
            sessionDecisions: this.config?.sessionDecisions || null,
            rawSessions: this.config?.schedulingSessions || null,
          });
          implementationOpen = Array.isArray(reconciled?.implementationCards) ? reconciled.implementationCards : [];
        }
        hubOpen = remaining
          .filter(card => !shouldHideCardFromHumanTodo(card, this.routing))
          .map(card => (typeof this.routing.decorateHumanCard === 'function' ? this.routing.decorateHumanCard(card) : (card?.fallbackPresented ? decorateFallbackHumanCard(card) : card)));
      } catch { /* 路由失败不隐藏卡片、不影响通知 */ }
    } else {
      const seenDedup = new Set();
      hubOpen = hubOpen.filter(card => {
        if (classifyCardSessionScope(card, { sessions }).scope === 'session') return false;
        const dKey = buildDecisionCardDedupKey(card);
        if (dKey) {
          if (seenDedup.has(dKey)) return false;
          seenDedup.add(dKey);
        }
        return true;
      });
      if (typeof this.config?.sessionDecisions?.reconcileImplementationTodos === 'function') {
        implementationOpen = this.config.sessionDecisions.reconcileImplementationTodos(sessions, hubOpen);
      }
    }
    if (implementationOpen.length) {
      const existingIds = new Set(hubOpen.map(card => String(card?.id)));
      for (const item of implementationOpen) {
        if (item && !existingIds.has(String(item.id)) && !processed.has(String(item.id))) {
          existingIds.add(String(item.id));
          hubOpen.push(item);
        }
      }
    }
    // 后台源码体检待批准确认卡只由主人拍板，不进调度退回路由；与 Hub 开放卡同源计入通知与角标。
    const hubIds = new Set(hubOpen.map(card => String(card?.id)));
    const auditOpen = (await this.sourceAuditCards(state))
      .filter(card => !hubIds.has(String(card.id)) && !processed.has(String(card.id)));
    const open = [...hubOpen, ...auditOpen];
    const events = await this.nodeCompletionEvents(state);

    // 待办/待我允许描述符携带 badgeCount（开放待办+未决权限），供 Push Kit 角标 set_num 精确设置（#450）。
    const badge = badgeCount(open, sessions);
    const descriptors = [
      ...open.map(card => ({ ...buildTodoNotification(card), badgeCount: badge })),
      ...events.filter(isNotifiableNodeEvent).map(event => buildNodeDoneNotification(event)),
      ...events.filter(isChainDoneEvent).map(event => buildChainDoneNotification(event)),
      ...sessions.map(session => buildSessionReplyNotification(session)).filter(Boolean),
      ...sessions.map(session => buildPermissionNotification(session)).filter(Boolean)
        .map(descriptor => ({ ...descriptor, badgeCount: badge })),
    ];

    const snapshot = this.#snapshot(open, sessions);
    const summary = { type: 'poll', ok: true, openCards: open.length, pendingSessions: snapshot.pendingSessions.length, badge, nodeEvents: events.length, sessions: sessions.length };
    if (!this.seeded) {
      this.seeded = true;
      this.notified = new Map(descriptors.map(d => [d.key, true]));
      for (const session of sessions) this.markSessionSeen(session);
      this.syncBadge(open, sessions);
      this.#writeLog({ ...summary, seeded: true });
      return;
    }

    for (const descriptor of descriptors) {
      if (this.notified.has(descriptor.key)) continue;
      this.notified.set(descriptor.key, true);
      // 「恢复出来的历史会话不补推」只适用会话回复；待我允许是待办性质，重启后未决仍要提醒。
      if (descriptor.kind === 'session-reply' && descriptor.sessionId && this.isRestoredHistory(descriptor)) continue;
      this.#send(descriptor, snapshot);
    }
    this.syncBadge(open, sessions);
    this.#writeLog({ ...summary, sent: descriptors.filter(d => this.notified.has(d.key)).length });
  }
}
