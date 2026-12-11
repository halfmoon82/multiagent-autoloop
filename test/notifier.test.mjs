import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CardNotifier, macosNotify, toNotificationEvent } from '../src/notifier.mjs';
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
  assert.equal(subtitleArg, '公司主力机 · multiagent-autoloop · 设计会话');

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
