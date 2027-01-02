import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { CardNotifier, macosNotify, toNotificationEvent } from '../src/notifier.mjs';
import { closeAllSharedHubDbs, createUsageRunsReader, sharedHubDbStats } from '../src/hub-usage-db.mjs';
import { hubRequest, resetHubStateCache } from '../src/hub.mjs';
import {
  buildSessionReplyNotification,
  buildTodoNotification,
} from '../mobile/src/features/notifications/index.mjs';
import {
  MACOS_NOTIFICATION_SETTINGS_URL,
  evaluateNotifyPermissionState,
  mountNotifyPermissionBanner,
  routeFromNotificationClick,
} from '../public/notify-banner.mjs';

const openCard = (id, title, createdAt = '2026-11-14T01:00:00Z', project = '/workspace/demo') => ({ id, state: 'open', title, createdAt, project });

test('first poll only seeds, then new open cards notify exactly once', async () => {
  const calls = [];
  const states = [
    { cards: [openCard(1, '旧卡片')] },
    { cards: [openCard(1, '旧卡片'), openCard(2, '是否上线新定价')] },
    { cards: [openCard(1, '旧卡片'), openCard(2, '是否上线新定价')] },
    { cards: [openCard(1, '旧卡片'), openCard(2, '是否上线新定价')] },
  ];
  const notifier = new CardNotifier({ intervalMs: 60000, fetchState: async () => states.shift() ?? states.at(-1), notify: item => calls.push(item) });
  await notifier.poll();
  assert.deepEqual(calls, [], 'initial snapshot must seed without notifying');
  await notifier.poll();
  assert.equal(calls.length, 1, 'exactly one notification for the new card');
  assert.match(calls[0].title, /待/);
  assert.match(calls[0].body, /是否上线新定价/);
  assert.match(calls[0].body, /demo/);
  await notifier.poll();
  assert.equal(calls.length, 1, 'the same open card must not notify again');
});

test('a closed card that reopens with a new createdAt notifies again', async () => {
  const calls = [];
  const states = [
    { cards: [openCard(1, '凭据过期')] },
    { cards: [] },
    { cards: [openCard(1, '凭据过期', '2026-11-14T03:00:00Z')] },
  ];
  const notifier = new CardNotifier({ intervalMs: 60000, fetchState: async () => states.shift() ?? states.at(-1), notify: item => calls.push(item) });
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls.length, 0, 'card disappearing must not notify');
  await notifier.poll();
  assert.equal(calls.length, 1, 'reopened card with a new createdAt is a new decision');
});

test('hub failures are swallowed and notification errors never break polling', async () => {
  const calls = [];
  let failFetch = true;
  let step = 0;
  const states = [
    { cards: [openCard(1, '新卡片')] },
    { cards: [openCard(1, '新卡片'), openCard(2, '凭据门禁')] },
    { cards: [openCard(1, '新卡片'), openCard(2, '凭据门禁')] },
  ];
  const notifier = new CardNotifier({
    intervalMs: 60000,
    fetchState: async () => {
      if (failFetch) throw new Error('中台断线');
      return states[Math.min(step++, states.length - 1)];
    },
    notify: item => { calls.push(item); throw new Error('通知失败'); },
  });
  await notifier.poll();
  failFetch = false;
  await notifier.poll();
  assert.equal(calls.length, 0, 'the first successful poll after an outage only seeds');
  await notifier.poll();
  assert.equal(calls.length, 1, 'notification attempted exactly once despite notifier errors');
  await notifier.poll();
  assert.equal(calls.length, 1, 'a throwing notifier must not break later dedupe');
});

test('the polling handle is unref’d so notifications never keep the process alive', () => {
  let captured = null;
  const fakeTimer = { unref: () => { fakeTimer.unrefCalled = true; } };
  const notifier = new CardNotifier({
    intervalMs: 60000,
    fetchState: async () => ({ cards: [] }),
    setTimer: () => captured = fakeTimer,
    clearTimer: () => {},
  });
  notifier.start();
  assert.equal(captured, fakeTimer);
  assert.equal(fakeTimer.unrefCalled, true, 'interval handle must be unref’d');
  notifier.stop();
});

test('macosNotify 支持原生 subtitle 与多行长正文（取消 180 字截断、argv 传参防注入、凭据脱敏）', () => {
  const spawned = [];
  const fakeSpawn = (cmd, args, opts) => {
    spawned.push({ cmd, args, opts });
    return { on() {} };
  };
  const longParagraph = `${'已完成多控制台标签切换与原生菜单栏通知核对，草稿与滚动位置保持隔离。'.repeat(8)}\n\n请打开产物页确认，token=sk-macSecret12345`;
  const descriptor = buildSessionReplyNotification({
    id: 's-mac',
    kind: 'design',
    consoleName: '公司主力机',
    title: 'Mac 客户端设计确认',
    project: '/workspace/multiagent-autoloop',
    messages: [{ role: 'agent', text: longParagraph, at: '2026-12-10T02:00:00Z' }],
  });
  macosNotify(descriptor, { platform: 'darwin', spawnImpl: fakeSpawn });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].cmd, 'osascript');
  const joinedArgs = spawned[0].args.join('\n');
  assert.match(joinedArgs, /subtitle/);
  const sepIndex = spawned[0].args.indexOf('--');
  assert.ok(sepIndex > 0, '通过 argv -- 安全传参，避免 AppleScript 字符串拼接注入');
  const [bodyArg, titleArg, subtitleArg] = spawned[0].args.slice(sepIndex + 1);
  assert.ok(bodyArg.length > 220 && bodyArg.includes('\n\n'), '保留多行长正文并取消 180 字上限');
  assert.ok(!bodyArg.includes('sk-macSecret12345'), 'macOS 通知正文强制脱敏');
  assert.match(titleArg, /回复/);
  assert.equal(subtitleArg, '公司主力机 · multiagent-autoloop · 【设计】');

  // 非 darwin 平台静默跳过；spawn 抛错不阻塞控制台主流程
  macosNotify(descriptor, { platform: 'linux', spawnImpl: () => assert.fail('linux should skip osascript') });
  assert.doesNotThrow(() => macosNotify(descriptor, {
    platform: 'darwin',
    spawnImpl: () => { throw new Error('osascript missing'); },
  }));
});

test('CardNotifier 输出统一结构化通知事件流，携带 subtitle/longBody/route/targetUrl 且订阅异常不阻断', async () => {
  const events = [];
  const states = [
    { cards: [] },
    { cards: [{ id: 312, state: 'open', title: '是否启用菜单栏常驻？', text: '关闭窗口后继续收通知。\n选项利弊说明。', options: ['常驻菜单栏', '彻底退出'], recommend: 0, createdAt: '2026-12-10T02:00:00Z', project: '/workspace/multiagent-autoloop' }] },
  ];
  const notifier = new CardNotifier({
    config: { consoleName: '公司主力机', publicHost: 'console.example.com' },
    intervalMs: 60000,
    routing: null,
    fetchState: async () => states.shift() ?? states.at(-1),
    notify: () => {},
  });
  notifier.subscribe(() => { throw new Error('subscriber crash'); });
  const unsub = notifier.subscribe(ev => events.push(ev));
  await notifier.poll();
  await notifier.poll();
  assert.equal(events.length, 1);
  assert.equal(events[0].subtitle, '公司主力机 · multiagent-autoloop · 待办 #312');
  assert.match(events[0].longBody, /选项 1（推荐）：常驻菜单栏/);
  assert.equal(events[0].route.page, 'todos');
  assert.equal(events[0].targetUrl, 'https://console.example.com/#cards');
  assert.equal(notifier.recentEvents().length, 1);
  unsub();
  const localEv = toNotificationEvent(buildTodoNotification({ id: 5, title: '决策', project: '/p/demo' }), { consoleName: '家里 Mac' });
  assert.equal(localEv.subtitle, '家里 Mac · demo · 待办 #5');
  assert.equal(localEv.targetUrl, '/#cards');
});

test('界面权限关闭可恢复提示与点击路由：textContent 安全渲染、一键跳系统设置、授权恢复后自动收起', () => {
  const denied = evaluateNotifyPermissionState({ permission: 'denied', platform: 'MacIntel' });
  assert.equal(denied.denied, true);
  assert.match(denied.message, /Mac 通知权限已关闭/);
  assert.equal(denied.actionLabel, '前往系统设置开启');
  assert.equal(denied.settingsUrl, MACOS_NOTIFICATION_SETTINGS_URL);

  const makeEl = tag => ({
    tag,
    className: '',
    textContent: '',
    hidden: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.unshift(child); return child; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
  });
  const main = makeEl('main');
  const doc = {
    createElement: tag => makeEl(tag),
    getElementById: () => null,
    querySelector: sel => (sel === 'main' ? main : null),
  };
  let currentPerm = 'denied';
  const opened = [];
  const win = {
    navigator: { platform: 'MacIntel' },
    Notification: { get permission() { return currentPerm; } },
    open: url => opened.push(url),
    location: { hash: '#overview' },
    dispatchEvent: ev => opened.push(ev),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const banner = mountNotifyPermissionBanner({ doc, win, container: main });
  assert.equal(banner.element.hidden, false, '权限被拒时展示可恢复横幅');
  const button = banner.element.children.find(c => c.tag === 'button');
  assert.equal(button.textContent, '前往系统设置开启');
  button.click();
  assert.equal(opened[0], MACOS_NOTIFICATION_SETTINGS_URL);

  currentPerm = 'granted';
  banner.refresh();
  assert.equal(banner.element.hidden, true, '权限恢复后自动隐藏横幅');

  const navClicked = [];
  const navDoc = {
    querySelector: sel => (sel === '[data-view="sessions"]' ? { click: () => navClicked.push('sessions') } : null),
  };
  const routed = routeFromNotificationClick({ ...win, document: navDoc }, {
    route: { page: 'session', sessionId: 'sess-9', permissionId: 'perm-2' },
  });
  assert.equal(routed, true);
  assert.deepEqual(navClicked, ['sessions']);
  assert.equal(win.location.hash, '#sessions');
});

test('Android NotifyChannels 与 AutoLoopPushService 源码契约：启用 BigTextStyle 并透传 shortBody/longBody', () => {
  const channels = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/notify/NotifyChannels.java', import.meta.url), 'utf8');
  const pushService = readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/push/AutoLoopPushService.java', import.meta.url), 'utf8');
  assert.match(channels, /NotificationCompat\.BigTextStyle\(\)/);
  assert.match(channels, /\.bigText\(/);
  assert.match(channels, /longBody/);
  assert.match(pushService, /longBody/);
});

test('rich-notifications 设计基线 verifier 在实现核对模式（verify）下全部通过', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { loadDesignManifest } = await import('../src/design-baseline.mjs');
  const { verify } = await import('../docs/design/2026-12-10-macos-plugin-notify/verifiers/rich-notify-design.verify.mjs');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'rich-notify-verify-'));
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-10-macos-plugin-notify/design-manifest.json',
  });
  const result = await verify({
    contract: {
      surfaceIds: ['rich-notifications'],
      viewports: ['1440x900', '390x844'],
      states: ['reply-expanded', 'reply-collapsed', 'todo-expanded', 'permission-expanded', 'node-done-expanded', 'chain-done-expanded', 'permission-denied-hint'],
      interactions: ['expand-long-notification', 'click-route-to-target'],
    },
    designBaseline: { manifest },
    evidenceDir,
    worktree: repoRoot,
    mode: 'implementation',
    commit: 'test',
    approvedSamples: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok)));
  assert.equal(result.captures.length, 14);
});

test('通知落盘快照与自定义告警强制脱敏，重复挂载权限横幅保持幂等且点击路由直达目标会话', async () => {
  const logs = [];
  const states = [
    { cards: [] },
    { cards: [{ id: 88, state: 'open', title: '确认发布 token=sk-cardLogSecret999', createdAt: '2026-12-10T04:00:00Z', project: '/w/demo' }] },
  ];
  let emitAlert = false;
  const notifier = new CardNotifier({
    intervalMs: 60000,
    routing: null,
    fetchState: async () => states.shift() ?? states.at(-1),
    fetchSessions: async () => [{ id: 's-log', kind: 'normal', title: '排查 Bearer secretBearerToken123', pendingPermissions: [{ id: 'p-1', toolKind: 'shell' }] }],
    fetchAlerts: async () => (emitAlert ? [{ kind: 'mem-alert', key: 'mem:1', title: '内存告警 api_key=rawAlertSecret456', body: '详情 password=rawAlertPass789' }] : []),
    notify: () => {},
    log: entry => logs.push(entry),
  });
  await notifier.poll();
  emitAlert = true;
  await notifier.poll();
  const rawLogs = JSON.stringify(logs);
  for (const secret of ['sk-cardLogSecret999', 'secretBearerToken123', 'rawAlertSecret456', 'rawAlertPass789']) {
    assert.ok(!rawLogs.includes(secret), `落盘日志不得泄露凭据 ${secret}`);
  }

  // 幂等挂载：二次调用替换/复用同一横幅，不产生重复 #notify-permission-banner；点击路由可定位具体会话按钮。
  const makeEl = tag => ({
    tag,
    className: '',
    textContent: '',
    hidden: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) { this.children.push(child); return child; },
    insertBefore(child) { this.children.unshift(child); return child; },
    remove() { main.children = main.children.filter(c => c !== this); },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
  });
  const main = makeEl('main');
  const doc = {
    createElement: tag => makeEl(tag),
    getElementById: id => main.children.find(c => c.attrs?.id === id) || null,
    querySelector: sel => (sel === 'main' ? main : null),
  };
  const win = {
    navigator: { platform: 'MacIntel' },
    Notification: { permission: 'denied' },
    location: { hash: '#overview' },
  };
  mountNotifyPermissionBanner({ doc, win, container: main });
  mountNotifyPermissionBanner({ doc, win, container: main });
  assert.equal(main.children.filter(c => c.attrs?.id === 'notify-permission-banner').length, 1, '重复挂载不得产生多个权限横幅');

  const clicked = [];
  const routeDoc = {
    querySelector: sel => {
      if (sel === '[data-view="sessions"]') return { click: () => clicked.push('view:sessions') };
      if (sel === '.session-item[data-session="sess-42"]') return { dataset: { kind: 'design' } };
      if (sel === '.session-kind-tabs [data-kind="design"]') return { click: () => clicked.push('kind:design') };
      if (sel === '[data-action="select-session"][data-id="sess-42"]') return { click: () => clicked.push('select:sess-42') };
      return null;
    },
  };
  assert.equal(routeFromNotificationClick({ ...win, document: routeDoc }, { route: { page: 'session', sessionId: 'sess-42' } }), true);
  assert.deepEqual(clicked, ['view:sessions', 'kind:design', 'select:sess-42']);
});

test('P1-2 回归：routeFromNotificationClick 按载荷 sessionType 切换到非激活类型（normal/design）后再定位，目标缺失落回总览并提示', () => {
  // 模拟真实控制台：初始激活 scheduling，非激活类型的条目在切换 tab 前并不在 #session-items DOM 中
  let activeKind = 'scheduling';
  let currentView = 'overview';
  const actions = [];
  const noticeBox = {
    hidden: true,
    textContent: '',
    classList: { remove: cls => actions.push(`notice-remove:${cls}`) },
  };
  const sessionsByKind = {
    scheduling: ['sess-sched-1'],
    normal: ['sess-normal-7'],
    design: ['sess-design-9'],
  };
  const doc = {
    getElementById: id => (id === 'notice' ? noticeBox : null),
    querySelector: sel => {
      const viewMatch = /^\[data-view="([^"]+)"\]$/.exec(sel);
      if (viewMatch) {
        return {
          click: () => {
            currentView = viewMatch[1];
            actions.push(`view:${currentView}`);
          },
        };
      }
      const kindMatch = /^\.session-kind-tabs \[data-kind="([^"]+)"\]$/.exec(sel);
      if (kindMatch) {
        return {
          dataset: { kind: kindMatch[1] },
          click: () => {
            activeKind = kindMatch[1];
            actions.push(`kind:${activeKind}`);
          },
        };
      }
      const itemMatch = /^\.session-item\[data-session="([^"]+)"\]$/.exec(sel);
      if (itemMatch) {
        const id = itemMatch[1];
        return (sessionsByKind[activeKind] || []).includes(id) ? { dataset: { kind: activeKind, session: id } } : null;
      }
      const selectMatch = /^\[data-action="select-session"\]\[data-id="([^"]+)"\]$/.exec(sel);
      if (selectMatch) {
        const id = selectMatch[1];
        return (sessionsByKind[activeKind] || []).includes(id)
          ? { click: () => actions.push(`select:${id}`) }
          : null;
      }
      if (sel === '.permission-card[data-permission="perm-5"]') {
        return activeKind === 'normal' ? { scrollIntoView: () => actions.push('scroll-perm:perm-5') } : null;
      }
      if (sel === '#session-items' || sel === '#cards-list') return { id: sel.slice(1) };
      if (sel === '.decision-card[data-card="312"]') {
        return { scrollIntoView: () => actions.push('scroll-card:312') };
      }
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '.session-kind-tabs [data-kind]') {
        return ['normal', 'scheduling', 'design'].map(k => ({
          dataset: { kind: k },
          click: () => {
            activeKind = k;
            actions.push(`kind:${k}`);
          },
        }));
      }
      return [];
    },
  };
  const events = [];
  const win = {
    document: doc,
    location: { hash: '#overview' },
    dispatchEvent: ev => events.push(ev),
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };

  // 1) 携带 sessionType: 'normal'（初始在 scheduling，DOM 中尚无 sess-normal-7）→ 先切 normal tab 再选中并滚到权限卡
  assert.equal(routeFromNotificationClick(win, {
    route: { page: 'session', sessionId: 'sess-normal-7', sessionType: 'normal', permissionId: 'perm-5' },
  }), true);
  assert.equal(currentView, 'sessions');
  assert.equal(activeKind, 'normal');
  assert.ok(actions.includes('kind:normal'));
  assert.ok(actions.includes('select:sess-normal-7'));
  assert.ok(actions.includes('scroll-perm:perm-5'));
  assert.equal(win.location.hash, '#sessions');

  // 2) 未带 sessionType 的旧载荷及过期 sessionType（如普通会话已升级为设计会话）→ 扫描类型标签定位到 sess-design-9
  actions.length = 0;
  assert.equal(routeFromNotificationClick(win, {
    route: { page: 'session', sessionId: 'sess-design-9' },
  }), true);
  assert.equal(activeKind, 'design');
  assert.ok(actions.includes('select:sess-design-9'));
  activeKind = 'scheduling';
  actions.length = 0;
  assert.equal(routeFromNotificationClick(win, {
    route: { page: 'session', sessionId: 'sess-design-9', sessionType: 'normal' },
  }), true);
  assert.equal(activeKind, 'design');
  assert.ok(actions.includes('select:sess-design-9'));

  // 3) 目标会话已不存在 → 落回总览并展示降级提示，不得静默无反应
  actions.length = 0;
  events.length = 0;
  assert.equal(routeFromNotificationClick(win, {
    route: { page: 'session', sessionId: 'sess-missing-404', sessionType: 'design' },
  }), true);
  assert.equal(currentView, 'overview');
  assert.equal(win.location.hash, '#overview');
  assert.equal(noticeBox.hidden, false);
  assert.match(noticeBox.textContent, /总览/);
  assert.equal(events.at(-1)?.detail?.fallback, true);
  assert.equal(events.at(-1)?.detail?.view, 'overview');

  // 4) 目标卡片已不存在 → 同样落回总览并提示
  currentView = 'sessions';
  win.location.hash = '#sessions';
  noticeBox.hidden = true;
  noticeBox.textContent = '';
  assert.equal(routeFromNotificationClick(win, {
    route: { page: 'todos', cardId: 9999 },
  }), true);
  assert.equal(currentView, 'overview');
  assert.equal(win.location.hash, '#overview');
  assert.equal(noticeBox.hidden, false);
  assert.match(noticeBox.textContent, /总览/);
});

test('CardNotifier 默认状态读取对齐 /v1/state 30s 超时且不拖垮并发共享读取', async t => {
  resetHubStateCache();
  let hits = 0;
  let onFirstRequest;
  const firstRequestReceived = new Promise(resolve => { onFirstRequest = resolve; });
  const server = http.createServer((req, res) => {
    hits += 1;
    if (hits === 1) onFirstRequest();
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ cards: [openCard(1, '慢状态种子')] }));
    }, 5200);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'owner-k' };
  const notifier = new CardNotifier({ config, intervalMs: 60000, routing: null, notify: () => {} });

  // notifier 先发起 /v1/state（旧代码带 5s 超时会把共享 single-flight 一起中止）
  const pollPromise = notifier.poll();
  await firstRequestReceived;
  const sharedPromise = hubRequest(config, '/v1/state');
  const [, shared] = await Promise.all([pollPromise, sharedPromise]);
  assert.equal(hits, 1, 'CardNotifier 与其他 /v1/state 读取共享单次在途请求');
  assert.equal(notifier.seeded, true, '5.2s 慢状态读取不再因旧 5s 超时失败');
  assert.equal(notifier.hubFailures, 0);
  assert.equal(shared.cards.length, 1);
});

test('CardNotifier 防止定时轮询重入与堆积，显式并发 poll 串行合并且 stop 取消排队补轮', async () => {
  let tick = null;
  let inFlight = 0;
  let maxInFlight = 0;
  let fetchCount = 0;
  let onFirstFetch;
  const firstFetchEntered = new Promise(resolve => { onFirstFetch = resolve; });
  let releaseFirst;
  let currentCards = [openCard(1, '种子卡片')];
  const calls = [];

  const notifier = new CardNotifier({
    intervalMs: 15000,
    routing: null,
    notify: item => calls.push(item),
    setTimer: fn => { tick = fn; return { unref() {} }; },
    clearTimer: () => {},
    fetchState: async () => {
      fetchCount += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (fetchCount === 1) {
          onFirstFetch();
          await new Promise(resolve => { releaseFirst = resolve; });
        }
        return { cards: currentCards };
      } finally {
        inFlight -= 1;
      }
    },
  });

  notifier.start();
  await firstFetchEntered;
  assert.equal(fetchCount, 1);
  // 首次慢读取尚未返回时，定时 tick 多次触发不得重入，也不得排队立即连发二次轮询
  tick();
  tick();
  releaseFirst();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(maxInFlight, 1, '定时 tick 不得并发重入 poll');
  assert.equal(fetchCount, 1, '在途期间被跳过的定时 tick 不得在结束后立即连发');
  assert.equal(calls.length, 0);

  // 空闲后定时 tick 正常执行并通知新卡
  currentCards = [openCard(1, '种子卡片'), openCard(2, '定时新卡')];
  tick();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(fetchCount, 2);
  assert.equal(calls.length, 1);

  // 显式并发 poll（如新卡即时触发）串行合并为一次补轮，去重不重复发
  let onPhase3Fetch;
  const phase3Entered = new Promise(resolve => { onPhase3Fetch = resolve; });
  let releaseThird;
  let phase3Count = 0;
  notifier.fetchState = async () => {
    phase3Count += 1;
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      if (phase3Count === 1) {
        onPhase3Fetch();
        await new Promise(resolve => { releaseThird = resolve; });
      }
      return { cards: currentCards };
    } finally {
      inFlight -= 1;
    }
  };
  const p1 = notifier.poll();
  await phase3Entered;
  currentCards = [openCard(1, '种子卡片'), openCard(2, '定时新卡'), openCard(3, '即时触发新卡')];
  const p2 = notifier.poll();
  const p3 = notifier.poll();
  releaseThird();
  await Promise.all([p1, p2, p3]);
  assert.equal(maxInFlight, 1, '显式并发 poll 必须串行执行');
  assert.equal(phase3Count, 2, '多次并发显式 poll 合并为至多一次补轮');
  assert.equal(calls.length, 2, '去重保持一致，新卡仅通知一次');

  // stop() 期间取消已排队的补轮，避免停机后继续发请求
  let onStopFetch;
  const stopEntered = new Promise(resolve => { onStopFetch = resolve; });
  let releaseStop;
  let stopCount = 0;
  notifier.fetchState = async () => {
    stopCount += 1;
    if (stopCount === 1) {
      onStopFetch();
      await new Promise(resolve => { releaseStop = resolve; });
    }
    return { cards: currentCards };
  };
  const pending = notifier.poll();
  await stopEntered;
  notifier.poll();
  notifier.stop();
  releaseStop();
  await pending;
  assert.equal(stopCount, 1, 'stop() 应取消在途期间排队的补轮');
});

test('CardNotifier 轮次与规则读快照、新决策卡读本地 hub.db：快照未更新时新卡也能实时通知且不直读 /v1/state', async t => {
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const path = await import('node:path');
  const root = mkdtempSync(path.join(tmpdir(), 'notifier-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [{ name: 'V6开发', tags: ['v6'] }] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  const putCard = (handle, id, title) => handle.prepare('INSERT OR REPLACE INTO projections(collection,key,data) VALUES(?,?,?)')
    .run('cards', String(id), JSON.stringify({ id, state: 'open', title, rule: 'V6开发', createdAt: '2026-12-20T00:00:00Z' }));
  putCard(db, 1, '快照里的旧卡');
  db.close();
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { seq: 1, cards: [{ id: 1, state: 'open', title: '快照里的旧卡', rule: 'V6开发' }], runs: [], lines: [] },
    fetchedAt: Date.now(),
    generation: 1,
  }), { mode: 0o600 });

  let stateHits = 0;
  const hub = http.createServer((req, res) => {
    if (req.url === '/v1/state') stateHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ cards: [], runs: [], lines: [] }));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const config = { root, rulesFile: path.join(root, 'rules.json'), hubUrl: `http://127.0.0.1:${hub.address().port}`, ownerKey: 'k' };

  const calls = [];
  const notifier = new CardNotifier({ config, intervalMs: 60000, routing: null, fetchSessions: () => [], notify: item => calls.push(item) });
  t.after(() => notifier.stop());
  await notifier.poll(); // seed
  assert.equal(notifier.hubFailures, 0);

  const db2 = new DatabaseSync(path.join(root, 'hub.db'));
  putCard(db2, 2, '本地库刚出现的新决策卡');
  db2.close();
  await notifier.poll();
  assert.equal(stateHits, 0, '有新鲜快照与本地库时不直读 /v1/state');
  assert.equal(calls.length, 1, '本地库新出现的开放决策卡立即通知');
  assert.match(calls[0].body, /本地库刚出现的新决策卡/);
});

test('CardNotifier 读本地 hub.db 字符串 options：单选人工门禁卡仍被质量门退回且退回事件保留选项数组', async t => {
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const path = await import('node:path');
  const { createCardRouting } = await import('../src/card-routing.mjs');
  const { createCardDelegateStore } = await import('../src/card-delegate.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'notifier-options-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '9', JSON.stringify({
    id: 9, state: 'open', title: '需要 API Key 才能继续发布', text: '请提供发布凭据',
    options: JSON.stringify(['知道了']), project: '/w/demo', createdAt: '2026-12-20T00:00:00Z',
  }));
  db.close();
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { seq: 1, cards: [], runs: [], lines: [] }, fetchedAt: Date.now(), generation: 1,
  }), { mode: 0o600 });

  const posted = [];
  const resolved = [];
  const routing = createCardRouting({
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { posted.push(ev); return { event: 1 }; },
    resolveCard: async id => { resolved.push(id); },
  });
  const v = routing.store.createVersion({ rules: [{ id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.9 }] });
  routing.store.recordValidation(v.version, { total: 17, humanGateFalseAuto: 0, passed: true });
  routing.activate(v.version);

  const config = { root, rulesFile: path.join(root, 'rules.json'), hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' };
  const notes = [];
  const notifier = new CardNotifier({ config, intervalMs: 60000, routing, fetchSessions: () => [], notify: n => notes.push(n) });
  t.after(() => notifier.stop());
  await notifier.poll();

  assert.deepEqual(resolved, [9], '本地库单选门禁卡应被质量门退回结案');
  assert.equal(posted.length, 1);
  const detail = JSON.parse(posted[0].detail);
  assert.equal(detail.gateQualityRewrite, true, '人工门禁单选卡应触发质量退回重写');
  assert.deepEqual(detail.options, ['知道了'], '退回事件 options 应为解析后的数组而非空数组');
  assert.deepEqual(notes, [], '被质量门退回的卡不再作为待办通知主人');
});

test('CardNotifier 复用 hub.db 共享只读单例，stop() 释放句柄后再次 poll 可重建', async t => {
  closeAllSharedHubDbs();
  const { mkdtempSync, rmSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { DatabaseSync } = await import('node:sqlite');
  const path = await import('node:path');
  const root = mkdtempSync(path.join(tmpdir(), 'notifier-pool-'));
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(root, { recursive: true, force: true });
  });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)')
    .run('cards', '1', JSON.stringify({ id: 1, state: 'open', title: '共享池卡', createdAt: '2027-01-02T00:00:00Z' }));
  db.close();
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { seq: 1, cards: [], runs: [], lines: [] }, fetchedAt: Date.now(), generation: 1,
  }), { mode: 0o600 });

  const config = { root, rulesFile: path.join(root, 'rules.json'), hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' };
  const runs = createUsageRunsReader(root);
  const notifier = new CardNotifier({ config, intervalMs: 60000, routing: null, fetchSessions: () => [], notify: () => {} });

  await runs(0, 10);
  await notifier.poll();
  assert.equal(sharedHubDbStats().count, 1, 'CardNotifier 与 runsReader 共用 1 条只读连接');

  // 未调用 start() 时 stop() 仍应释放共享句柄
  notifier.stop();
  assert.equal(sharedHubDbStats().count, 0, 'notifier.stop() 释放只读句柄');

  // 释放后再次 poll 可自动重开
  await notifier.poll();
  assert.equal(sharedHubDbStats().count, 1);
  notifier.stop();
});
