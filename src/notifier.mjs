import { spawn } from 'node:child_process';
import path from 'node:path';
import { hubRequest } from './hub.mjs';
import { createNodeEventSource } from './node-events.mjs';
import { withPush } from './push-dispatch.mjs';
import { getCardRouting } from './card-routing.mjs';
import { createMemAlertSource } from './mem-throttle.mjs';
import {
  buildTodoNotification, buildNodeDoneNotification, buildSessionReplyNotification, buildPermissionNotification, isNotifiableNodeEvent, badgeCount,
  isChainDoneEvent, buildChainDoneNotification,
} from '../mobile/src/features/notifications/index.mjs';
import { createSyncState, reconcile, processedCardKeys, syncPrompt } from '../mobile/src/features/device-sync/index.mjs';
import { createNotificationLog } from './notification-log.mjs';

// macOS 桌面系统通知：文本做 AppleScript 安全清洗（去引号/反斜杠/控制字符并截断），
// 通知失败绝不影响控制台主流程。移动端系统通知复用同一事件分发（见 CardNotifier），
// 通知内容/去重/角标由 mobile/src/features/notifications 提供，不新建第二套通知状态。
const sanitize = value => String(value || '').replace(/["\\\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180);

export function macosNotify({ title, body }) {
  if (process.platform !== 'darwin') return;
  const script = `display notification ${JSON.stringify(sanitize(body))} with title ${JSON.stringify(sanitize(title))} sound name "Glass"`;
  try {
    const child = spawn('osascript', ['-e', script], { stdio: 'ignore' });
    child.on('error', () => { /* 通知不可用则静默跳过 */ });
  } catch { /* 同上 */ }
}

// 生产装配：会话管理器由 createConsoleServer 装进它自己的 config 副本，启动脚本的原始 config 里没有，
// 所以会话来源必须从 server 取；server 未暴露时退回 CardNotifier 的缺省（读 config，没有则不启用）。
export function createConsoleNotifier({ config, server, ...options } = {}) {
  const fetchSessions = options.fetchSessions
    || (typeof server?.listSessions === 'function' ? () => server.listSessions() : undefined);
  // 推送装配：事件通知除原通道（macOS 桌面/测试桩）外，fire-and-forget 走华为推送分发。
  // server 未装分发器或凭据未配置（enabled=false）时行为与接线前完全一致。
  const notify = withPush(options.notify || macosNotify, server?.pushDispatcher);
  // 节点完成事件源：Hub /v1/state 不返回 nodeEvents，缺省读 dag-runs 根 run 里已合并 PR（节点真正完成）。
  const fetchNodeEvents = options.fetchNodeEvents
    || (config?.root ? createNodeEventSource({ directory: path.join(config.root, 'dag-runs') }) : undefined);
  // 内存告警（PRD 8.2）：读 mem-monitor 状态文件，配置缺省关闭（关闭时不产生任何通知）。
  const fetchAlerts = options.fetchAlerts || (config?.root ? createMemAlertSource({ root: config.root }) : undefined);
  return new CardNotifier({ config, ...options, notify, fetchSessions, fetchNodeEvents, fetchAlerts });
}

// 单一通知事件分发：轮询「待我处理」开放卡片、「节点成功完成」回执与「会话新回复」，分别构建独立系统通知并去重。
// 去重状态只此一份（this.notified）；角标数量由 badgeCount(open) 同步；通知失败不影响主流程。
// 首次轮询只做种子（避免重启后对存量刷屏）；重开产生新 revision 才是新决策，已处理事项不重复提交。
// 普通失败、自动重试、调度自愈不通知：isNotifiableNodeEvent 只放行 done 回执；
// 失败若形成待办，则只发该待办通知（卡片照常分发）。
export class CardNotifier {
  constructor({ config, intervalMs = 15000, notify = macosNotify, fetchState, setTimer = setInterval, clearTimer = clearInterval, routing, fetchNodeEvents, fetchSessions, fetchAlerts, setBadge, syncState = null, onSyncPrompt = null, now = Date.now, log = undefined } = {}) {
    // 路由装配复用本轮询周期；无数据目录（如纯通知测试）则不启用。
    this.routing = routing === undefined ? getCardRouting(config) : routing;
    this.intervalMs = intervalMs;
    this.notify = notify;
    this.fetchState = fetchState || (() => hubRequest(config, '/v1/state', { timeout: 5000 }));
    this.fetchNodeEvents = fetchNodeEvents || null;
    // 本机告警来源（内存紧张/严重/恢复）：来源自己去重，返回的每条都是新告警；未注入则不启用。
    this.fetchAlerts = typeof fetchAlerts === 'function' ? fetchAlerts : null;
    // 会话新回复事件源（普通/设计/调度全类型）：缺省惰性读控制台会话管理器（server 装配后才存在），没有则不启用。
    this.fetchSessions = fetchSessions || (() => config?.schedulingSessions?.list?.() ?? []);
    this.setBadge = setBadge || (() => {});
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.seeded = false;
    this.notified = new Map();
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
    this.poll();
    this.handle = this.setTimer(() => { this.poll(); }, this.intervalMs);
    this.handle?.unref?.(); // 通知轮询不得阻止进程退出
  }

  stop() {
    if (!this.handle) return;
    this.clearTimer(this.handle);
    this.handle = null;
    this.#writeLog({ type: 'stop' });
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

  markSessionSeen(session) {
    const id = session && typeof session === 'object' ? String(session.id ?? '').trim() : '';
    if (id) this.seenSessions.add(id);
  }

  // 单行落盘；日志自身失败不抛（通知主流程优先）。
  #writeLog(record) {
    if (!this.log) return;
    try { this.log(record); } catch { /* 日志失败不影响主流程 */ }
  }

  // 发送快照：待办卡与未决权限会话（只留诊断字段，不含正文命令或凭据）。
  #snapshot(open, sessions) {
    return {
      openCards: (open || []).slice(0, 10).map(card => ({ id: card?.id, title: card?.title })),
      pendingSessions: (sessions || []).slice(0, 10).map(session => ({ sessionId: session?.id, title: session?.title, kind: session?.kind })),
    };
  }

  // 发一条并对结果落盘：sent / error（error 带简短原因，供事后定位「发了没到」）。
  #send(descriptor, snapshot) {
    let result = 'sent';
    let error = null;
    try { this.notify(descriptor); } catch (caught) { result = 'error'; error = String(caught?.message ?? caught).slice(0, 200); }
    this.#writeLog({
      type: 'notification', kind: descriptor.kind, key: descriptor.key, title: descriptor.title, body: descriptor.body,
      badgeCount: descriptor.badgeCount, result, ...(error ? { error } : {}), ...snapshot,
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

  async poll() {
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

    // 多设备同步：已被任意设备处理的卡片从本地待办/角标视图移除；失败时沿用上次一致状态。
    await this.loadSharedState();
    let open = (state?.cards || []).filter(card => card?.state === 'open');
    const processed = processedCardKeys(this.sharedSyncState);
    if (processed.size) open = open.filter(card => !processed.has(String(card?.id)));
    if (this.routing) {
      try {
        const delegated = new Set((await this.routing.routeOpenCards(open)).map(String));
        open = open.filter(card => !delegated.has(String(card.id))); // 已自动退回调度的卡不再打扰人
      } catch { /* 路由失败不隐藏卡片、不影响通知 */ }
    }
    const events = await this.nodeCompletionEvents(state);
    const sessions = await this.sessionList();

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
