// notify-clear-on-read：推送 tag 带会话/卡片摘要（design:notify-tag-has-session），App 打开会话详情、
// 处理决策卡、回前台三个时机按 tag 撤销已展示的通知并重算角标（Spec notify-clear-on-read，PRD Q3 (a)）。
// 原生源码由打包期拷入 Android 工程，CI 无 Android SDK：Java 只做源码契约校验，真机行为见 PR 验收清单。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as notifyIndex from '../mobile/src/features/notifications/index.mjs';
import { mount } from '../mobile/app/www/pages/notify.mjs';
import { createPushDispatcher, notifyTag } from '../src/push-dispatch.mjs';
import {
  buildTodoNotification, buildSessionReplyNotification, buildPermissionNotification,
} from '../mobile/src/features/notifications/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const flush = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const digest = id => createHash('sha256').update(String(id), 'utf8').digest('hex').slice(0, 16);
// 来源控制台摘要：SHA-256(规范化 origin) 前 2 字节 hex。多台控制台同绑一部手机时，按它区分通知来自哪台（复审 P2）。
const src = origin => createHash('sha256').update(new URL(origin).origin, 'utf8').digest('hex').slice(0, 4);

// ---------- 服务端：tag = <kind>:<id 摘要> ----------
const huawei = { clientId: 'cid', clientSecret: 'secret-xxxxxxxx', appId: 'app', tokenUrl: 'https://oauth.fake/token', apiBase: 'https://push.fake' };
function fakeHuawei() {
  const sends = [];
  const fetchImpl = async (url, init) => {
    if (url === huawei.tokenUrl) return { status: 200, json: async () => ({ access_token: 'a', expires_in: 3600 }) };
    sends.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ code: '80000000' }) };
  };
  return { fetchImpl, sends };
}
const device = { id: 'd1', pushToken: 'push-token-d1-xxxxxxxx', platform: 'hms', origin: 'https://laptop.example', prefs: {} };
const reply = (id, count = 1) => buildSessionReplyNotification({
  id, kind: 'normal', title: `会话 ${id}`, project: '/p/demo',
  messages: Array.from({ length: count }, (_, i) => ({ role: 'agent', at: `2026-12-04T00:0${i}:00Z` })),
});
const tagOf = send => send.message.android.notification.tag;
const O = src('https://laptop.example');

test('tag 带会话摘要：session-reply / permission-request 用 sessionId，todo 用 cardId', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device], fetchImpl: fake.fetchImpl });
  const sid = '0b3b5b78-dee4-401f-ae53-5793036a57b6';
  await dispatcher.dispatch(reply(sid));
  await dispatcher.dispatch(buildPermissionNotification({ id: sid, kind: 'normal', title: 't', pendingPermissions: [{ id: 'p1', toolKind: 'edit' }] }));
  await dispatcher.dispatch(buildTodoNotification({ id: 'card-42', title: '决策', createdAt: 't1', project: '/p' }));
  assert.deepEqual(fake.sends.map(tagOf), [
    `session-reply:${O}${digest(sid)}`, `permission-request:${O}${digest(sid)}`, `todo:${O}${digest('card-42')}`,
  ]);
  for (const tag of fake.sends.map(tagOf)) assert.ok(tag.length <= 40, `tag 过长：${tag}`);
});

test('不同会话 tag 不同（华为同 tag 互相覆盖，不能再按类型共用一个）', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device], fetchImpl: fake.fetchImpl });
  for (const id of ['s1', 's2', 's3']) await dispatcher.dispatch(reply(id));
  assert.equal(new Set(fake.sends.map(tagOf)).size, 3);
});

test('同一会话新回复：新去重键照常推送一条新通知，tag 不变', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device], fetchImpl: fake.fetchImpl });
  await dispatcher.dispatch(reply('s1', 1));
  await dispatcher.dispatch(reply('s1', 2));
  assert.equal(fake.sends.length, 2);
  assert.equal(tagOf(fake.sends[0]), tagOf(fake.sends[1]));
});

test('两台控制台同一会话 id：tag 不同（来源摘要区分），同一台的 origin 写法差异不影响', async () => {
  const fake = fakeHuawei();
  const other = { ...device, id: 'd2', origin: 'https://desk.example' };
  const dispatcher = createPushDispatcher({ huawei, listTargets: () => [device, other], fetchImpl: fake.fetchImpl });
  await dispatcher.dispatch(reply('s1'));
  assert.deepEqual(fake.sends.map(tagOf), [`session-reply:${O}${digest('s1')}`, `session-reply:${src('https://desk.example')}${digest('s1')}`]);
  assert.equal(notifyTag({ kind: 'todo', click: { cardId: 'c' } }, 'HTTPS://Laptop.Example:443/'), `todo:${O}${digest('c')}`);
});

test('notifyTag：缺对象 id 时回退为纯类型；缺来源时只用 id 摘要；导出与分发同口径', () => {
  assert.equal(notifyTag({ kind: 'session-reply', click: { sessionId: 's1' } }, 'https://laptop.example'), `session-reply:${O}${digest('s1')}`);
  assert.equal(notifyTag({ kind: 'todo', click: { cardId: 7 } }), `todo:${digest('7')}`);
  assert.equal(notifyTag({ kind: 'todo', click: { cardId: 7 } }, 'not a url'), `todo:${digest('7')}`);
  assert.equal(notifyTag({ kind: 'node-done', click: {} }), 'node-done');
  assert.equal(notifyTag({}), 'autoloop');
});

// ---------- App：三个撤销时机 ----------
function el() {
  return { children: [], attrs: {}, className: '', textContent: '', setAttribute(k, v) { this.attrs[k] = String(v); }, getAttribute(k) { return this.attrs[k] ?? null; }, addEventListener() {}, replaceChildren(...k) { this.children = k; }, appendChild(k) { this.children.push(k); return k; } };
}

function setup({ cards = [], sessions = [], failSessions = false, failState = false, nativeThrows = false, consoleBase = 'https://auto.example' } = {}) {
  const root = el();
  const doc = { visibilityState: 'visible', body: el(), getElementById: id => (id === 'notify-root' ? root : null), createElement: () => el(), querySelectorAll: () => [] };
  const calls = { clear: [], prune: [], badge: [] };
  const guard = fn => (...args) => { if (nativeThrows) throw new Error('native down'); return fn(...args); };
  const win = {
    AutoloopNotify: {
      notify() {}, setBadge: n => calls.badge.push(n), takeLaunchRoute: () => '',
      clearNotifications: guard(text => calls.clear.push(JSON.parse(text))),
      pruneNotifications: guard(text => calls.prune.push(JSON.parse(text))),
    },
    location: { origin: 'https://localhost' },
    ...(consoleBase ? { AutoloopConsoleBase: consoleBase } : {}),
    addEventListener() {}, removeEventListener() {},
  };
  const data = { cards, sessions };
  const ctx = {
    state: { connection: 'online', needsBind: false, canShowMain: () => true },
    hooks: { notify: {} },
    client: {
      tokenStore: { get: async () => 't' },
      api: async name => {
        if (name === 'sessions') { if (failSessions) throw new Error('boom'); return data.sessions; }
        if (failState) throw new Error('boom');
        return { cards: data.cards, nodeEvents: [] };
      },
    },
  };
  let tick = () => {};
  mount(ctx, { doc, win, feature: notifyIndex, initialRefresh: true, setTimer: fn => { tick = fn; return 1; }, clearTimer() {} });
  return { ctx, win, doc, calls, data, tick: () => tick() };
}

const session = (id, pending = false) => ({ id, kind: 'normal', title: id, messages: [{ role: 'agent', at: '2026-12-04T00:00:00Z' }], pendingPermissions: pending ? [{ id: `p-${id}` }] : [] });
const clearedSessions = calls => calls.clear.filter(c => c.kind === 'session-reply').flatMap(c => c.ids);

test('打开会话详情：撤销该会话的回复通知；三条里打开两条，只剩未打开的那条', async () => {
  const t = setup({ sessions: [session('s1'), session('s2'), session('s3')] });
  await flush(5);
  t.win.AutoloopActiveSession = 's1'; t.tick(); await flush(5);
  t.win.AutoloopActiveSession = null; t.tick(); await flush(5);
  t.win.AutoloopActiveSession = 's3'; t.tick(); await flush(5);
  t.tick(); await flush(5); // 停在同一会话不重复撤销
  assert.deepEqual(clearedSessions(t.calls), ['s1', 's3']);
  assert.ok(!clearedSessions(t.calls).includes('s2'), '未打开的会话通知不动');
});

test('后台打开的会话详情不算看过；回到前台仍停在该详情时撤销', async () => {
  const t = setup({ sessions: [session('s1')] });
  await flush(5);
  t.doc.visibilityState = 'hidden';
  t.win.AutoloopActiveSession = 's1'; t.tick(); await flush(5);
  assert.deepEqual(clearedSessions(t.calls), []);
  t.doc.visibilityState = 'visible';
  await t.ctx.hooks.notify.refresh({ force: true }); // app.mjs 回前台统一走 force 刷新
  assert.deepEqual(clearedSessions(t.calls), ['s1']);
});

test('处理决策卡：权限处理完后撤销该会话「待我允许」，角标同时归零', async () => {
  const t = setup({ sessions: [session('s1', true)] });
  await flush(5);
  assert.deepEqual(t.calls.prune.at(-1).keep['permission-request'], ['s1']);
  assert.equal(t.calls.badge.at(-1), 1);
  t.data.sessions = [session('s1', false)];
  await t.ctx.hooks.notify.refresh({ force: true }); // sessions.mjs 答卡成功后的调用
  assert.deepEqual(t.calls.prune.at(-1).keep['permission-request'], []);
  assert.ok(t.calls.clear.some(c => c.kind === 'permission-request' && c.ids.includes('s1')));
  assert.equal(t.calls.badge.at(-1), 0);
});

test('处理待办卡：已处理卡不在保留集合，开放卡保留，角标按开放数', async () => {
  const t = setup({ cards: [{ id: 'c1', state: 'open' }, { id: 'c2', state: 'open' }] });
  await flush(5);
  assert.deepEqual(t.calls.prune.at(-1).keep.todo, ['c1', 'c2']);
  t.data.cards = [{ id: 'c1', state: 'answered' }, { id: 'c2', state: 'open' }];
  await t.ctx.hooks.notify.refresh({ force: true });
  assert.deepEqual(t.calls.prune.at(-1).keep.todo, ['c2']);
  assert.ok(t.calls.clear.some(c => c.kind === 'todo' && c.ids.includes('c1')));
  assert.equal(t.calls.badge.at(-1), 1);
});

test('启动/回前台一次性清理：挂载首轮刷新即按当前状态清理（App 被杀期间处理过的也清掉）', async () => {
  const t = setup({ cards: [], sessions: [session('s1', false)] });
  await flush(5);
  assert.equal(t.calls.prune.length, 1);
  assert.deepEqual(t.calls.prune[0].keep, { todo: [], 'permission-request': [] });
  assert.equal(t.calls.prune[0].origin, 'https://auto.example', '只清理当前控制台的通知');
});

test('多台控制台：撤销与清理都带当前控制台来源，其他控制台的通知不动（复审 P2）', async () => {
  const t = setup({ cards: [{ id: 'c1', state: 'open' }], sessions: [session('s1', true)], consoleBase: 'HTTPS://A.example/' });
  await flush(5);
  t.data.cards = [];
  await t.ctx.hooks.notify.refresh({ force: true });
  t.win.AutoloopActiveSession = 's1'; t.tick(); await flush(5);
  assert.ok(t.calls.prune.length > 0 && t.calls.prune.every(c => c.origin === 'https://a.example'));
  assert.ok(t.calls.clear.length > 0 && t.calls.clear.every(c => c.origin === 'https://a.example'));
});

test('不知道当前控制台（无控制台地址）：不做批量清理，避免误撤其他控制台的通知', async () => {
  const t = setup({ cards: [{ id: 'c1', state: 'open' }], consoleBase: null });
  t.win.location = { origin: 'null' };
  await t.ctx.hooks.notify.refresh({ force: true });
  assert.equal(t.calls.prune.length, 0);
});

test('会话列表没拿到：不清理「待我允许」（不知道是否已处理），待办照常', async () => {
  const t = setup({ cards: [{ id: 'c1', state: 'open' }], failSessions: true });
  await flush(5);
  assert.deepEqual(t.calls.prune.at(-1).keep, { todo: ['c1'] });
});

test('状态没拿到：不做任何清理', async () => {
  const t = setup({ failState: true });
  await flush(5);
  assert.equal(t.calls.prune.length, 0);
});

test('撤销失败不影响主流程：原生抛错时角标照常更新，打开会话不报错', async () => {
  const t = setup({ sessions: [session('s1', true)], nativeThrows: true });
  await flush(5);
  assert.equal(t.calls.badge.at(-1), 1);
  t.win.AutoloopActiveSession = 's1';
  assert.doesNotThrow(() => t.tick());
  await flush(5);
});

test('原生桥缺撤销方法（旧版安装包）：静默降级', async () => {
  const t = setup({ sessions: [session('s1')] });
  delete t.win.AutoloopNotify.clearNotifications;
  delete t.win.AutoloopNotify.pruneNotifications;
  await t.ctx.hooks.notify.refresh({ force: true });
  t.win.AutoloopActiveSession = 's1'; t.tick(); await flush(5);
});

// ---------- 设计标记与原生源码契约 ----------
test('设计交互标记落在 verifier 指定文件', () => {
  const page = read('mobile/app/www/pages/notify.mjs');
  for (const id of ['notify-clear-on-open-session', 'notify-clear-on-decision', 'notify-clear-on-foreground']) assert.ok(page.includes(`design:${id}`), id);
  assert.ok(read('src/push-dispatch.mjs').includes('design:notify-tag-has-session'));
});

test('原生：桥暴露 clearNotifications / pruneNotifications，按 tag 遍历已展示通知撤销', () => {
  const bridge = read('mobile/app/native/java/cool/autoloop/console/notify/AutoloopNotifyBridge.java');
  assert.match(bridge, /@JavascriptInterface\s+public void clearNotifications\(String \w+\)/);
  assert.match(bridge, /@JavascriptInterface\s+public void pruneNotifications\(String \w+\)/);
  assert.match(bridge, /getActiveNotifications\(\)/);
  assert.match(bridge, /\.cancel\(tag, \w+\.getId\(\)\)/);
  assert.match(bridge, /AutoLoopPushService\.notifyTag\(kind, \w+, origin\)/, '与服务端同一 tag 算法，带来源控制台');
  assert.match(bridge, /AutoLoopPushService\.sourceDigest\(origin\)/, '批量清理只匹配当前控制台前缀');
  assert.match(bridge, /if \(origin\.isEmpty\(\)\) return;/, '缺来源不做批量清理');
  assert.match(bridge, /tag\.startsWith\(/, '按 kind:来源 前缀匹配');
  assert.match(bridge, /\(kind \+ ":" \+ id\)\.hashCode\(\)/, '存活期本地通知按 descriptor.id 的 hashCode 撤销');
});

test('原生 notifyTag 与服务端同算法：SHA-256、UTF-8、前 8 字节小写 hex', () => {
  const push = read('mobile/app/native/java/cool/autoloop/console/push/AutoLoopPushService.java');
  assert.match(push, /public static String notifyTag\(String kind, String id, String origin\)/);
  assert.match(push, /public static String sourceDigest\(String origin\)/);
  assert.match(push, /i < 2/, '来源摘要取前 2 字节');
  assert.match(push, /MessageDigest\.getInstance\("SHA-256"\)/);
  assert.match(push, /StandardCharsets\.UTF_8/);
  assert.match(push, /hexDigest\(id, 8\)/, 'id 摘要取前 8 字节');
  assert.match(push, /String\.format\("%02x"/);
  assert.match(push, /sourceDigest\(origin\) \+ hex/, '来源摘要在 id 摘要之前');
  assert.match(push, /\+ ":" \+ suffix/);
});
