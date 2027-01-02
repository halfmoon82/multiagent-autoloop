import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// notify-events 节点边界测试：会话新回复（session-reply）与待我允许（permission-request）通知事件源 + 移动端桥接 + 原生通知接线。
// 2026-12-01 决策（台账 decision-remove-keepalive-20261201 / decision-notify-permission-request-20261201）：常驻保活移除，通知收敛华为推送。
// 纯逻辑 / 注入 transport / 读源码断言，不调用真实模型、真机推送。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import {
  NOTIFICATION_KINDS, buildSessionReplyNotification, buildPermissionNotification, shouldPushSessionReply,
  badgeCount,
  createNotifyBridge, openSessionFromNotification,
  setActiveSession, takePendingSession, takeLaunchRoute, OPEN_SESSION_EVENT,
} from '../mobile/src/features/notifications/index.mjs';
import * as notifyFeature from '../mobile/src/features/notifications/index.mjs';
import { mount as mountNotifyPage } from '../mobile/app/www/pages/notify.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(root, rel), 'utf8');

const session = (id, kind, replies, extra = {}) => ({
  id, kind, prompt: `${kind} 会话 ${id}`, project: '/work/demo', status: 'idle',
  messages: [
    { role: 'user', text: '开始', at: '2026-11-24T01:00:00Z' },
    ...Array.from({ length: replies }, (_, i) => ({ role: 'agent', text: `回复${i + 1}`, at: `2026-11-24T01:0${i + 1}:00Z` })),
  ],
  updatedAt: '2026-11-24T01:09:00Z', ...extra,
});

test('session-reply 描述符：字段含 sessionId/type/title，三类会话都能构建', () => {
  for (const kind of ['normal', 'scheduling', 'design']) {
    const d = buildSessionReplyNotification(session('s1', kind, 1));
    assert.equal(d.kind, NOTIFICATION_KINDS.SESSION_REPLY);
    assert.equal(d.sessionId, 's1');
    assert.equal(d.sessionType, kind);
    assert.match(d.title, /s1|会话/);
    assert.deepEqual(d.click, { page: 'session', sessionId: 's1', requiresBiometric: false });
    assert.equal(d.reply, null);
    assert.equal(d.badgeKey, null, '会话回复不占角标');
  }
});

test('session-reply 去重键随新回复变化，同一回复稳定', () => {
  const a = buildSessionReplyNotification(session('s1', 'normal', 1));
  const a2 = buildSessionReplyNotification(session('s1', 'normal', 1));
  const b = buildSessionReplyNotification(session('s1', 'normal', 2));
  assert.equal(a.key, a2.key);
  assert.notEqual(a.key, b.key);
});

test('字段缺失不崩溃：无 id / 无 agent 回复 / 非对象返回 null', () => {
  assert.equal(buildSessionReplyNotification(null), null);
  assert.equal(buildSessionReplyNotification({}), null);
  assert.equal(buildSessionReplyNotification({ id: 's', kind: 'normal' }), null);
  assert.equal(buildSessionReplyNotification(session('s', 'normal', 0)), null);
  const odd = buildSessionReplyNotification({ id: 's', messages: [{ role: 'agent' }, null] });
  assert.ok(odd === null || typeof odd.key === 'string');
});

test('session-reply 不泄露疑似凭据', () => {
  const d = buildSessionReplyNotification(session('s1', 'normal', 1, { prompt: 'token=sk-abcdef123456 做事' }));
  assert.ok(!JSON.stringify(d).includes('sk-abcdef123456'));
});

// ---- permission-request（待我允许，decision-notify-permission-request-20261201）----
const withPerms = (id, kind, perms) => ({ id, kind, prompt: `${kind} 会话 ${id}`, project: '/work/demo', status: 'running', messages: [], pendingPermissions: perms });
const perm = (id, extra = {}) => ({ id, toolKind: 'shell', title: '运行命令', command: 'rm -rf /tmp/x --token=sk-secretCMD', paths: ['/tmp/x'], reason: '需要清理临时目录', at: '2026-12-01T01:00:00Z', ...extra });

test('permission-request 描述符：去重键=sessionId+permission id，点击落到会话详情，计入角标', () => {
  const d = buildPermissionNotification(withPerms('s1', 'scheduling', [perm('p1')]));
  assert.equal(d.kind, NOTIFICATION_KINDS.PERMISSION);
  assert.equal(d.kind, 'permission-request');
  assert.equal(d.sessionId, 's1');
  assert.equal(d.key, 'permission-request:s1:p1');
  assert.equal(d.id, 'permission-request:s1');
  assert.deepEqual({ page: d.click.page, sessionId: d.click.sessionId }, { page: 'session', sessionId: 's1' });
  assert.ok(d.badgeKey, '待我允许计入桌面角标');
  assert.match(d.title, /允许/);
});

test('permission-request 安全口径：白名单字段（会话标题/toolKind/reason），完整 command 不进通知', () => {
  const d = buildPermissionNotification(withPerms('s1', 'scheduling', [perm('p1')]));
  const text = JSON.stringify(d);
  assert.ok(!text.includes('rm -rf'), '完整命令不进通知载荷');
  assert.ok(!text.includes('sk-secretCMD'), '命令里的敏感参数不进通知载荷');
  assert.ok(text.includes('shell'), 'toolKind 进通知');
  assert.ok(text.includes('需要清理临时目录'), 'reason 进通知');
  const dirty = buildPermissionNotification(withPerms('s2', 'normal', [perm('p2', { reason: 'token=sk-abcdef123456 需要' })]));
  assert.ok(!JSON.stringify(dirty).includes('sk-abcdef123456'), 'reason 沿用 clean() 凭据清洗');
});

test('permission-request 字段缺失容忍：无会话 id / 无未决权限 / 非对象返回 null', () => {
  assert.equal(buildPermissionNotification(null), null);
  assert.equal(buildPermissionNotification({}), null);
  assert.equal(buildPermissionNotification({ id: 's', pendingPermissions: [] }), null);
  assert.equal(buildPermissionNotification({ id: 's', pendingPermissions: [null, {}, { id: '' }] }), null);
});

test('badgeCount 统一口径：开放待办 + 有未决权限的会话（decision-notify-permission-request-20261201）', () => {
  const cards = [{ id: 1, state: 'open' }, { id: 2, state: 'decided' }];
  assert.equal(badgeCount(cards), 1, '不传会话时保持旧口径');
  assert.equal(badgeCount(cards, null), 1);
  assert.equal(badgeCount(cards, [withPerms('s1', 'scheduling', [perm('p1')]), withPerms('s2', 'normal', [])]), 2);
  assert.equal(badgeCount([], [withPerms('s1', 'normal', [perm('a'), perm('b')])]), 1, '同一会话多个未决权限只算 1');
});

test('shouldPushSessionReply：仅 App 后台或不在该会话详情页时推送', () => {
  assert.equal(shouldPushSessionReply({ appVisible: false, activeSessionId: 's1', sessionId: 's1' }), true);
  assert.equal(shouldPushSessionReply({ appVisible: true, activeSessionId: 's2', sessionId: 's1' }), true);
  assert.equal(shouldPushSessionReply({ appVisible: true, activeSessionId: null, sessionId: 's1' }), true);
  assert.equal(shouldPushSessionReply({ appVisible: true, activeSessionId: 's1', sessionId: 's1' }), false);
});

// ---- CardNotifier 事件源 ----
function driver(states, sessionsSeq, extra = {}) {
  const notes = [];
  const notifier = new CardNotifier({
    intervalMs: 60000, routing: null,
    fetchState: async () => states.shift() ?? states.at(-1),
    fetchSessions: async () => { const v = sessionsSeq.shift() ?? sessionsSeq.at(-1); if (v instanceof Error) throw v; return v; },
    notify: d => notes.push(d), ...extra,
  });
  return { notes, notifier };
}

test('事件源：首次轮询只种子，新回复通知一次，重复轮询不刷屏', async () => {
  const { notes, notifier } = driver([{ cards: [] }], [
    [session('s1', 'normal', 1)],
    [session('s1', 'normal', 1)],
    [session('s1', 'normal', 2)],
    [session('s1', 'normal', 2)],
  ]);
  await notifier.poll();
  assert.equal(notes.length, 0, '重启后存量回复不刷屏');
  await notifier.poll();
  assert.equal(notes.length, 0);
  await notifier.poll();
  assert.equal(notes.filter(n => n.kind === 'session-reply').length, 1);
  await notifier.poll();
  assert.equal(notes.length, 1, '同一回复不重复通知');
  assert.equal(notes[0].sessionId, 's1');
});

test('事件源：普通/设计/调度三类会话都发，且与待办、节点完成并存', async () => {
  const { notes, notifier } = driver(
    [{ cards: [] }, { cards: [{ id: 1, state: 'open', title: 't', createdAt: 'c1' }] }],
    [[], [session('a', 'normal', 1), session('b', 'design', 1), session('c', 'scheduling', 1)]],
    { now: () => Date.parse('2026-11-24T00:00:00Z') }, // 会话在控制台启动后新建并回复
  );
  await notifier.poll();
  await notifier.poll();
  assert.deepEqual(notes.filter(n => n.kind === 'session-reply').map(n => n.sessionType).sort(), ['design', 'normal', 'scheduling']);
  assert.equal(notes.filter(n => n.kind === 'todo').length, 1);
});

test('事件源：有未决权限的会话产出 permission-request；权限处理掉后同键不再通知、新权限再通知', async () => {
  const { notes, notifier } = driver([{ cards: [] }], [
    [withPerms('s1', 'scheduling', [perm('p1')])],
    [withPerms('s1', 'scheduling', [perm('p1')])],
    [withPerms('s1', 'scheduling', [])],          // 已处理
    [withPerms('s1', 'scheduling', [perm('p2')])], // 新权限请求
  ]);
  await notifier.poll(); // 首轮种子
  assert.equal(notes.length, 0, '重启时存量未决权限不刷屏（角标仍计数）');
  await notifier.poll();
  assert.equal(notes.filter(n => n.kind === 'permission-request').length, 0, '同键不重复');
  await notifier.poll();
  await notifier.poll();
  const perms = notes.filter(n => n.kind === 'permission-request');
  assert.equal(perms.length, 1);
  assert.equal(perms[0].key, 'permission-request:s1:p2');
  assert.ok(!JSON.stringify(perms[0]).includes('rm -rf'), 'command 不进通知');
});

test('事件源：待办描述符携带 badgeCount（开放待办+未决权限），供 Push Kit 角标 set_num', async () => {
  const { notes, notifier } = driver(
    [{ cards: [] }, { cards: [{ id: 1, state: 'open', title: 't', createdAt: 'c1' }] }],
    [[], [withPerms('s1', 'scheduling', [perm('p1')])]],
  );
  await notifier.poll();
  await notifier.poll();
  const todo = notes.find(n => n.kind === 'todo');
  const permission = notes.find(n => n.kind === 'permission-request');
  assert.equal(todo.badgeCount, 2, '1 开放待办 + 1 未决权限会话');
  assert.equal(permission.badgeCount, 2, 'permission-request 同口径');
});

test('事件源：角标同步把未决权限计入（setBadge = 开放待办 + 未决权限会话）', async () => {
  const badges = [];
  const { notifier } = driver(
    [{ cards: [{ id: 1, state: 'open', title: 't', createdAt: 'c1' }] }, { cards: [] }],
    [[withPerms('s1', 'normal', [perm('p1')])], [withPerms('s1', 'normal', [])]],
    { setBadge: n => badges.push(n) },
  );
  await notifier.poll();
  assert.equal(badges.at(-1), 2);
  await notifier.poll();
  assert.equal(badges.at(-1), 0, '待办与权限都处理后角标清零');
});

test('事件源：会话来源失败/脏数据不影响主流程与其他通知', async () => {
  const { notes, notifier } = driver(
    [{ cards: [] }, { cards: [{ id: 2, state: 'open', title: 'x', createdAt: 'c' }] }],
    [[], new Error('boom')],
  );
  await notifier.poll();
  await notifier.poll();
  assert.equal(notes.filter(n => n.kind === 'todo').length, 1);
  const bad = driver([{ cards: [] }, { cards: [] }], [[], [null, 3, { id: 'z' }, { messages: 'x' }]]);
  await bad.notifier.poll();
  await bad.notifier.poll();
  assert.equal(bad.notes.length, 0);
});

test('事件源：notify 抛错不影响后续轮询与去重', async () => {
  let calls = 0;
  const { notifier } = driver([{ cards: [] }], [[session('s', 'normal', 1)], [session('s', 'normal', 2)], [session('s', 'normal', 2)]], {
    notify: () => { calls += 1; throw new Error('osascript gone'); },
  });
  await notifier.poll();
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls, 1);
});

// ---- 移动端桥接 ----
function fakeBridge() {
  const log = [];
  return { log, start: () => {}, stop: () => {}, setBadge: n => log.push(['badge', n]), notify: json => log.push(['notify', JSON.parse(json)]), cancel: () => {} };
}

test('桥接：后台或不在该会话时推送，在该会话详情页不推送但记为已读', () => {
  const api = fakeBridge();
  const bridge = createNotifyBridge({ bridge: api });
  const s = session('s1', 'design', 1);
  assert.equal(bridge.publishSessionReply(s, { appVisible: true, activeSessionId: 's1' }), false);
  assert.equal(bridge.publishSessionReply(s, { appVisible: false, activeSessionId: 's1' }), false, '同一回复已读，离开后不补发');
  assert.equal(api.log.filter(([k]) => k === 'notify').length, 0);
  const s2 = session('s1', 'design', 2);
  assert.equal(bridge.publishSessionReply(s2, { appVisible: true, activeSessionId: 'other' }), true);
  assert.equal(bridge.publishSessionReply(s2, { appVisible: true, activeSessionId: 'other' }), false);
  assert.equal(api.log.filter(([k]) => k === 'notify').length, 1);
});

test('桥接：syncCards 带会话时一并推送，角标仍只算待办', () => {
  const api = fakeBridge();
  const bridge = createNotifyBridge({ bridge: api });
  bridge.syncCards([], [], [], { appVisible: false }); // 会话首轮种子（此时还没有会话）
  const sent = bridge.syncCards([{ id: 1, state: 'open', title: 'x', createdAt: 'c' }], [], [session('s9', 'normal', 1)], { appVisible: false });
  assert.equal(sent, 2);
  assert.deepEqual(api.log.filter(([k]) => k === 'badge').at(-1), ['badge', 1]);
});

test('点击通知回到对应会话页：切到会话 Tab 并交付 sessionId', () => {
  const calls = [];
  const win = {
    AutoloopNav: { selectTab: name => calls.push(['tab', name]) },
    AutoloopHooks: {},
    dispatchEvent: e => calls.push(['event', e.type, e.detail]),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  assert.equal(openSessionFromNotification(win, { page: 'session', sessionId: 's1' }), true);
  assert.deepEqual(calls[0], ['tab', 'sessions']);
  assert.deepEqual(calls[1], ['event', 'autoloop:open-session', { sessionId: 's1' }]);
  assert.equal(win.AutoloopPendingSession, 's1');
  assert.equal(openSessionFromNotification(win, { page: 'todos' }), false);
  assert.equal(openSessionFromNotification(null, { page: 'session', sessionId: 's1' }), false);
});

// ---- 原生通知接线（2026-12-01 起：无常驻保活，存活本地通知由 H5 轮询与 onMessageReceived 两路产出）----
const NATIVE = 'mobile/app/native/java/cool/autoloop/console/notify';

test('直复接收器在清单声明（显式 Intent 投递）；服务内不得动态注册无 flag 的 receiver', () => {
  const manifest = read('mobile/app/native/manifest-additions.xml');
  assert.match(manifest, /<receiver[^>]*cool\.autoloop\.console\.notify\.NotifyReplyReceiver/);
  assert.match(manifest, /<receiver[^>]*android:exported="false"/);
  for (const rel of ['AutoloopNotifyBridge.java', 'AutoLoopNotifications.java', 'NotifyChannels.java']) {
    assert.ok(!/registerReceiver\s*\(/.test(read(`${NATIVE}/${rel}`).replace(/\/\/.*$/gm, '')), `${rel} 不应 registerReceiver`);
  }
});

test('去重持久化 + 通知带点击意图 + 会话渠道；正在看的会话详情不推送', () => {
  const channels = read(`${NATIVE}/NotifyChannels.java`);
  assert.match(channels, /putStringSet|getStringSet/, '去重键需持久化');
  assert.match(channels, /setContentIntent/, '通知必须可点击');
  assert.match(channels, /CHANNEL_SESSION/);
  const push = read('mobile/app/native/java/cool/autoloop/console/push/AutoLoopPushService.java');
  assert.match(push, /AppVisibility|shouldPushSession/, '前台且在该会话详情页时不推送');
});

test('通知渠道三类齐全，权限声明含通知与华为角标、不含前台服务', () => {
  // 直接断言原始清单（不做标签剥离）：负向断言只匹配权限声明形态，注释里的决策出处不会误伤。
  const manifest = read('mobile/app/native/manifest-additions.xml');
  for (const p of ['POST_NOTIFICATIONS', 'com.huawei.android.launcher.permission.CHANGE_BADGE']) assert.match(manifest, new RegExp(p));
  assert.ok(!/android\.permission\.FOREGROUND_SERVICE/.test(manifest), '保活移除后不再声明前台服务权限');
  const channels = read(`${NATIVE}/NotifyChannels.java`);
  for (const c of ['CHANNEL_TODO', 'CHANNEL_NODE_DONE', 'CHANNEL_SESSION']) assert.match(channels, new RegExp(c));
});

test('原生桥与推送服务把 permission-request 归入会话渠道（高重要度、无直复动作）', () => {
  for (const rel of [`${NATIVE}/AutoloopNotifyBridge.java`, 'mobile/app/native/java/cool/autoloop/console/push/AutoLoopPushService.java']) {
    assert.match(read(rel), /permission-request/, `${rel} 需识别 permission-request`);
  }
});

test('事件源默认惰性读控制台会话管理器；未装配时不通知也不报错', async () => {
  const config = {};
  const notes = [];
  const notifier = new CardNotifier({ config, routing: null, fetchState: async () => ({ cards: [] }), notify: d => notes.push(d), now: () => Date.parse('2026-11-24T00:00:00Z') });
  await notifier.poll(); // seed，会话管理器尚未装配
  config.schedulingSessions = { list: async () => [session('late', 'design', 1)] };
  await notifier.poll();
  assert.equal(notes.filter(n => n.kind === 'session-reply').length, 1);
});

// ---- 审阅 P2 返工（g1 两轮）：会话页接线——正在看的会话不推送、点击通知打开具体会话 ----
test('setActiveSession：同步 H5 全局与原生桥；空值清除；原生抛错不影响', () => {
  const calls = [];
  const win = { AutoloopNotify: { setActiveSession: id => calls.push(id) } };
  assert.equal(setActiveSession(win, 's1'), true);
  assert.equal(win.AutoloopActiveSession, 's1');
  setActiveSession(win, null);
  assert.equal(win.AutoloopActiveSession, null);
  assert.deepEqual(calls, ['s1', '']);
  const broken = { AutoloopNotify: { setActiveSession() { throw new Error('bridge gone'); } } };
  assert.equal(setActiveSession(broken, 's2'), true);
  assert.equal(broken.AutoloopActiveSession, 's2');
  assert.equal(setActiveSession({}, 's3'), true, '无原生桥（浏览器）也能记录');
  assert.equal(setActiveSession(null, 's1'), false);
});

test('正在看的会话经 setActiveSession 记下后，前台不再推送它的新回复', () => {
  const log = [];
  const win = {};
  const bridge = createNotifyBridge({ bridge: { start() {}, stop() {}, setBadge() {}, notify: j => log.push(JSON.parse(j)) } });
  setActiveSession(win, 's1');
  const view = { appVisible: true, activeSessionId: win.AutoloopActiveSession };
  assert.equal(bridge.publishSessionReply(session('s1', 'normal', 1), view), false);
  assert.equal(bridge.publishSessionReply(session('s2', 'normal', 1), view), true);
  assert.deepEqual(log.map(d => d.sessionId), ['s2']);
});

test('takePendingSession：只消费一次；缺失返回 null', () => {
  const win = { AutoloopPendingSession: ' s7 ' };
  assert.equal(takePendingSession(win), 's7');
  assert.equal(takePendingSession(win), null);
  assert.equal(takePendingSession(null), null);
  assert.equal(OPEN_SESSION_EVENT, 'autoloop:open-session');
});

test('takeLaunchRoute：读原生暂存的冷启动点击路由；空/坏 JSON/无桥都返回 null', () => {
  assert.deepEqual(takeLaunchRoute({ AutoloopNotify: { takeLaunchRoute: () => '{"page":"session","sessionId":"s1"}' } }), { page: 'session', sessionId: 's1' });
  assert.equal(takeLaunchRoute({ AutoloopNotify: { takeLaunchRoute: () => '' } }), null);
  assert.equal(takeLaunchRoute({ AutoloopNotify: { takeLaunchRoute: () => '{bad' } }), null);
  assert.equal(takeLaunchRoute({ AutoloopNotify: { takeLaunchRoute() { throw new Error('x'); } } }), null);
  assert.equal(takeLaunchRoute({}), null);
});

function miniDoc() {
  const mk = () => ({ children: [], attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, addEventListener() {}, replaceChildren(...c) { this.children = c; } });
  const root = mk();
  return { getElementById: id => (id === 'notify-root' ? root : null), createElement: () => mk() };
}

test('通知页挂载时消费冷启动路由：点通知冷启动 App 也能定位到该会话', () => {
  const calls = [];
  const listeners = {};
  const win = {
    AutoloopNotify: { takeLaunchRoute: () => '{"page":"session","sessionId":"cold-1"}', onReply() {} },
    AutoloopNav: { selectTab: name => calls.push(['tab', name]) },
    addEventListener: (t, fn) => { listeners[t] = fn; }, removeEventListener() {},
    dispatchEvent: e => calls.push(['event', e.type, e.detail]),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const ctx = { state: {}, hooks: { notify: {} }, client: {} };
  const dispose = mountNotifyPage(ctx, { doc: miniDoc(), win, feature: notifyFeature, setTimer: () => 1, clearTimer() {} });
  assert.deepEqual(calls[0], ['tab', 'sessions']);
  assert.deepEqual(calls[1], ['event', 'autoloop:open-session', { sessionId: 'cold-1' }]);
  assert.equal(win.AutoloopPendingSession, 'cold-1');
  // 热启动：原生事件到达后也要清掉暂存路由，避免之后页面重载再次误跳。
  let drained = 0;
  win.AutoloopNotify.takeLaunchRoute = () => { drained += 1; return ''; };
  listeners['autoloop:notify-open']({ detail: { page: 'session', sessionId: 'warm-1' } });
  assert.equal(win.AutoloopPendingSession, 'warm-1');
  assert.equal(drained, 1);
  dispose();
});

test('会话页接线：进出详情同步正在看的会话，消费待开会话并监听 open-session', () => {
  const page = read('mobile/app/www/pages/sessions.mjs');
  assert.match(page, /setActiveSession/);
  assert.match(page, /takePendingSession/);
  assert.match(page, /OPEN_SESSION_EVENT|autoloop:open-session/);
});

test('原生：JS 桥暴露 setActiveSession/takeLaunchRoute；冷启动路由暂存；会话回复走会话渠道', () => {
  const bridge = read(`${NATIVE}/AutoloopNotifyBridge.java`);
  assert.match(bridge, /@JavascriptInterface\s+public void setActiveSession\(/);
  assert.match(bridge, /@JavascriptInterface\s+public String takeLaunchRoute\(/);
  assert.match(bridge, /CHANNEL_SESSION/, 'JS 发来的会话回复不能落到节点完成渠道');
  const plugin = read(`${NATIVE}/AutoLoopNotifications.java`);
  assert.match(plugin, /pendingLaunchRoute/);
  assert.match(plugin, /removeExtra\(NotifyChannels\.EXTRA_ROUTE_PAGE\)/, '读过的路由要从 Intent 移除，避免重复跳转');
});

// 真实浏览器：点击通知 → 打开该会话详情；在详情页时登记正在看的会话，返回列表后清除。
const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('浏览器：点通知打开对应会话详情，正在看的会话同步给原生，离开后清除', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'notify-events-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const mk = (id, prompt, at) => ({ id, kind: 'normal', project: root, status: 'idle', prompt, messages: [{ role: 'user', text: '开始', at }, { role: 'agent', text: `${prompt} 的回复`, at }], createdAt: at, updatedAt: at });
  const sessions = {
    records: [mk('n-old', '较早的会话甲', '2026-11-20T00:00:00Z'), mk('n-new', '最新的会话乙', '2026-11-24T00:00:00Z')],
    async list() { return this.records; }, async listArchived() { return []; },
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), deviceAuth, projectRoots: [root] }, sessions);
  const url = await listen(server);
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const qr = deviceAuth.createBinding();
  browser = await chromium.launch({ headless: true });
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
    window.__active = [];
    window.AutoloopNotify = {
      start() {}, stop() {}, notify() {}, cancel() {}, onReply() {}, setBadge() {},
      setActiveSession(id) { window.__active.push(id); }, takeLaunchRoute() { return ''; },
    };
  });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, qr.qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.waitForTimeout(300); // 通知页接线是异步 import

  // 原生点击回拨：打开较早的那个会话（不是列表默认的当前会话）
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('autoloop:notify-open', { detail: { page: 'session', sessionId: 'n-old' } })));
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-view[data-view="detail"]')?.hidden === false, null, { timeout: 15000 });
  assert.equal(await page.locator('.sessions-detail-title').innerText(), '较早的会话甲');
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#tab-bar .tab')].find(x => x.getAttribute('aria-selected') === 'true')?.dataset.tab), 'sessions');
  await page.waitForFunction(() => window.AutoloopActiveSession === 'n-old');
  assert.equal(await page.evaluate(() => window.__active.at(-1)), 'n-old', '原生前台服务据此不推送正在看的会话');
  assert.equal(await page.evaluate(() => window.AutoloopPendingSession ?? null), null, '待开会话已消费');

  // 返回列表：清除
  await page.locator('.sessions-back').first().click();
  await page.waitForFunction(() => window.AutoloopActiveSession === null);
  assert.equal(await page.evaluate(() => window.__active.at(-1)), '');

  // 在详情页时切到别的 Tab：也视为不在会话详情
  await page.locator('.sessions-item[data-session-id="n-new"]').click();
  await page.waitForFunction(() => window.AutoloopActiveSession === 'n-new');
  await page.locator('[data-tab="core"]').click();
  await page.waitForFunction(() => window.AutoloopActiveSession === null);
  assert.deepEqual(errors, []);
});

// ---- 审阅返工（g1a3 P1）：生产启动路径要真的接上会话来源 ----
test('生产装配：createConsoleNotifier 从 server 的会话管理器读会话，原始 config 没有会话也能通知', async () => {
  const { createConsoleNotifier } = await import('../src/notifier.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'notify-wire-'));
  const records = [session('w1', 'normal', 1)];
  const sessions = { async list() { return records; }, async listArchived() { return []; } };
  const config = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root] };
  const server = createConsoleServer(config, sessions);
  try {
    assert.equal(config.schedulingSessions, undefined, '前提：启动脚本手里的原始 config 不带会话管理器');
    const notes = [];
    const notifier = createConsoleNotifier({ config, server, routing: null, fetchState: async () => ({ cards: [] }), notify: d => notes.push(d) });
    await notifier.poll(); // 种子
    records.splice(0, 1, session('w1', 'normal', 2));
    await notifier.poll();
    assert.deepEqual(notes.map(n => [n.kind, n.sessionId]), [['session-reply', 'w1']]);
  } finally { server.close(); rmSync(root, { recursive: true, force: true }); }
});

test('生产装配：scripts/start.mjs 用 createConsoleNotifier 并传入 server', () => {
  const start = read('scripts/start.mjs');
  assert.match(start, /createConsoleNotifier\(\{[^}]*server[^}]*\}\)/);
  assert.ok(!/new CardNotifier\(\{\s*config\s*\}\)/.test(start), '不能再只传原始 config');
});

// ---- 审阅返工（g1a3 P2）：App 冷启动/页面重载不对历史会话刷屏 ----
test('桥接：首次带会话的同步只种子历史回复，之后的新回复才推送', () => {
  const api = fakeBridge();
  const bridge = createNotifyBridge({ bridge: api });
  const old = [1, 2, 3, 4, 5].map(i => session(`h${i}`, 'normal', 1));
  assert.equal(bridge.syncCards([], [], old, { appVisible: false }), 0, '历史回复不刷屏');
  assert.equal(bridge.syncCards([], [], old, { appVisible: false }), 0);
  assert.equal(bridge.syncCards([], [], [...old.slice(1), session('h1', 'normal', 2)], { appVisible: false }), 1);
  assert.equal(api.log.filter(([k]) => k === 'notify').length, 1);
});

test('桥接：会话来源不可用（null）时不种子，恢复后首轮仍只种子', () => {
  const api = fakeBridge();
  const bridge = createNotifyBridge({ bridge: api });
  assert.equal(bridge.syncCards([], [], null, { appVisible: false }), 0);
  assert.equal(bridge.syncCards([], [], [session('a', 'design', 1)], { appVisible: false }), 0, '来源恢复后的首轮是种子');
  assert.equal(bridge.syncCards([], [], [session('a', 'design', 2)], { appVisible: false }), 1);
});

test('桥接：授权失效重绑后重新种子，不对历史会话补发', () => {
  const api = fakeBridge();
  const bridge = createNotifyBridge({ bridge: api });
  bridge.syncCards([], [], [session('r', 'normal', 1)], { appVisible: false });
  bridge.handleUnauthorized();
  assert.equal(bridge.syncCards([], [], [session('r', 'normal', 1), session('q', 'normal', 1)], { appVisible: false }), 0);
});

test('通知页：会话接口失败时传 null（不种子），不是空数组', () => {
  const page = read('mobile/app/www/pages/notify.mjs');
  assert.match(page, /let sessions = null;/);
});

test('原生：JS 转发的通知走持久化去重，与常驻服务共用同一键，进程重启不重复', () => {
  const bridge = read(`${NATIVE}/AutoloopNotifyBridge.java`);
  assert.match(bridge, /claimPersistent\(plugin\.getContext\(\), key\)/);
  assert.ok(!/"notified:"\s*\+/.test(bridge), '键不加前缀，与 kind:id:revision 契约一致');
  assert.ok(!/NotifyChannels\.claim\(key\)/.test(bridge));
});

// ---- 审阅返工（g2a1 P2）：控制台重启时，首轮轮询之后才恢复的调度会话不补推历史回复 ----
test('事件源：首轮之后才逐个恢复的会话带着历史回复出现，不补推；启动后的新回复照常推送', async () => {
  const startedAt = Date.parse('2026-11-24T05:00:00Z');
  const fresh = (id, kind) => ({ ...session(id, kind, 0), messages: [
    { role: 'user', text: '开始', at: '2026-11-24T05:00:30Z' },
    { role: 'agent', text: '新回复', at: '2026-11-24T05:01:00Z' },
  ] });
  const { notes, notifier } = driver([{ cards: [] }], [
    [], // 首轮：恢复还没把会话放进列表
    [session('r1', 'scheduling', 2)], // 恢复出第一个会话（回复都在启动前）
    [session('r1', 'scheduling', 2), session('r2', 'scheduling', 3)], // 和中台对完状态后再进一个
    [session('r1', 'scheduling', 2), session('r2', 'scheduling', 3), fresh('n1', 'normal')], // 启动后新建并回复
  ], { now: () => startedAt });
  await notifier.poll();
  await notifier.poll();
  await notifier.poll();
  assert.equal(notes.length, 0, '恢复出来的历史回复不补推');
  await notifier.poll();
  assert.deepEqual(notes.map(n => [n.kind, n.sessionId]), [['session-reply', 'n1']]);
});

test('事件源：已见过的会话在启动后有新回复照常推送；回复时间缺失的新会话按历史处理', async () => {
  const startedAt = Date.parse('2026-11-24T05:00:00Z');
  const withReplies = (id, ats) => ({ ...session(id, 'design', 0), messages: ats.map((at, i) => ({ role: 'agent', text: `r${i}`, at })) });
  const { notes, notifier } = driver([{ cards: [] }], [
    [withReplies('k', ['2026-11-24T04:00:00Z'])],
    [withReplies('k', ['2026-11-24T04:00:00Z', '2026-11-24T05:02:00Z']), withReplies('x', [undefined])],
  ], { now: () => startedAt });
  await notifier.poll();
  await notifier.poll();
  assert.deepEqual(notes.map(n => n.sessionId), ['k']);
});
