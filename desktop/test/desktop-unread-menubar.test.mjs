import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { createDesktopApp } from '../src/main.mjs';
import { createUnreadStore } from '../src/unread-store.mjs';

test('未读存储只保留最近更新的 200 个目标，旧水位无法清除重新出现的待办', () => {
  const store = createUnreadStore();
  const deviceToken = 'ab'.repeat(32);
  const consoleInfo = { id: 'con_0123456789abcdef', name: `控制台 ${deviceToken}` };
  const todos = Array.from({ length: 201 }, (_, i) => ({
    kind: 'todo', projectLabel: `demo ${deviceToken}`, route: { page: 'todos', cardId: i + 1 },
  }));
  store.recordAll(consoleInfo, todos.slice(0, 1));
  const old = store.watermark(consoleInfo.id, todos[0]);
  store.recordAll(consoleInfo, todos.slice(1));
  assert.equal(store.list().length, 200);
  assert.equal(store.watermark(consoleInfo.id, todos[0]), null);
  store.recordAll(consoleInfo, todos.slice(0, 1));
  assert.equal(store.clearUpTo(old.mergeKey, old), false);
  assert.equal(store.list()[0].route.cardId, '1');
  assert.equal(store.list()[0].count, 1);
  assert.equal(JSON.stringify(store.list()).includes(deviceToken), false);
});

test('菜单栏未读跨重启保留，双入口等定位回执后按水位清除', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nomoto-unread-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'unread-notifications.json');
  const consoleInfo = { id: 'con_0123456789abcdef', name: '主力台', origin: 'https://console.example' };
  let bound = true;
  const bindingStore = {
    load: async () => {},
    getConsole: id => bound && id === consoleInfo.id ? consoleInfo : null,
    isBound: id => bound && id === consoleInfo.id,
    hasAnyBinding: () => bound,
    getDeviceToken: () => 'fake-device-token',
    listConsoles: () => bound ? [consoleInfo] : [],
    getSettings: () => ({}),
    unbindConsole: async () => { bound = false; return { removed: true }; },
  };
  const session = { id: 'sess-1', kind: 'scheduling', title: '私密会话标题', project: '/private/demo', messages: [] };
  const card = { id: 1, state: 'open', text: '私密卡片内容', options: ['私密选项'] };
  let cards = [card, { id: 2, state: 'closed' }];
  const fetchImpl = async url => {
    switch (new URL(url).pathname.split('/').at(-1)) {
      case 'state': return Response.json({ cards });
      case 'sessions': return Response.json({ sessions: [session] });
      case 'dag-runs': return Response.json({ runs: [] });
      case 'source-audits': return Response.json({ pendingCards: [] });
      default: throw new Error(`Unexpected request ${url}`);
    }
  };
  const notices = [];
  const notifications = [];
  let routeResult;
  let routed = 0;
  const electron = {
    app: new EventEmitter(),
    dialog: { showMessageBox: async (_window, options) => notices.push(options.message) },
    BrowserWindow: class extends EventEmitter {
      contentView = { addChildView() {}, removeChildView() {} };
      loadFile() {}
      getContentBounds() { return { x: 0, y: 0, width: 1024, height: 768 }; }
    },
    WebContentsView: class {
      webContents = Object.assign(new EventEmitter(), {
        loadURL: async () => {},
        executeJavaScript: async () => { routed++; return routeResult; },
      });
      setVisible() {}
      setBounds() {}
    },
    session: { fromPartition: () => ({ protocol: { handle() {} } }) },
    Tray: class extends EventEmitter {
      setTitle(title) { this.title = title; }
      setContextMenu(menu) { this.menu = menu; }
    },
    Menu: { buildFromTemplate: template => template },
    Notification: class extends EventEmitter {
      static isSupported() { return true; }
      constructor(options) { super(); this.options = options; notifications.push(this); }
      show() {}
    },
  };
  async function start({ unlock = true } = {}) {
    const app = createDesktopApp({ bindingStore, electron, fetchImpl, dataDir: dir, pollIntervalMs: 0,
      authenticate: async () => true, checkNotificationPermission: () => 'granted' });
    await app.start();
    if (unlock) assert.equal(await app.unlock(), true);
    t.after(() => app.quit());
    return app;
  }
  const read = () => JSON.parse(readFileSync(file, 'utf8')).entries;
  const reply = index => session.messages.push({ role: 'agent', at: `2026-12-16T00:00:0${index}Z`, text: `秘密正文 ${index}` });
  const menuItem = (app, label) => app.tray.menu.find(item => item.label?.includes(label));

  reply(1);
  const app = await start();
  await app.notifier.pollConsole(consoleInfo.id);
  assert.match(app.tray.title, /1/);
  assert.deepEqual(read().map(entry => entry.kind), ['todo']);
  assert.equal(statSync(file).mode & 0o777, 0o600);

  reply(2);
  await app.notifier.pollConsole(consoleInfo.id);
  reply(3);
  await app.notifier.pollConsole(consoleInfo.id);
  assert.match(app.tray.title, /3/);
  const sessionRow = read().find(entry => entry.kind === 'session-reply');
  assert.equal(sessionRow.count, 2);
  assert.deepEqual(Object.keys(sessionRow).sort(),
    ['mergeKey', 'consoleId', 'consoleName', 'kind', 'projectLabel', 'targetLabel', 'count', 'seq', 'firstAt', 'updatedAt', 'route'].sort());
  assert.doesNotMatch(readFileSync(file, 'utf8'), /秘密正文|私密|fake-device-token|\/private/);

  const positioned = Promise.withResolvers();
  routeResult = positioned.promise;
  notifications.at(-1).emit('click');
  await setImmediate();
  assert.equal(routed, 1);
  reply(4);
  await app.notifier.pollConsole(consoleInfo.id);
  positioned.resolve({ found: true });
  await setImmediate();
  assert.equal(read().find(entry => entry.kind === 'session-reply').count, 1);

  app.quit();
  const reopened = await start({ unlock: false });
  assert.match(reopened.tray.title, /2/);
  menuItem(reopened, '待办').click();
  await setImmediate();
  assert.match(notices.at(-1), /解锁/);
  assert.equal(read().length, 2);
  await reopened.unlock();
  await reopened.notifier.pollConsole(consoleInfo.id);
  assert.equal(read().find(entry => entry.kind === 'todo').count, 1);

  routeResult = { offline: true };
  menuItem(reopened, '调度会话').click();
  await setImmediate();
  assert.match(notices.at(-1), /连接/);
  assert.equal(read().length, 2);

  t.mock.timers.enable({ apis: ['setTimeout'] });
  routeResult = new Promise(() => {});
  menuItem(reopened, '调度会话').click();
  t.mock.timers.tick(15_000);
  await setImmediate();
  t.mock.timers.reset();
  assert.match(notices.at(-1), /超时/);
  assert.equal(read().length, 2);

  routeResult = { found: false, reason: '会话已归档' };
  menuItem(reopened, '调度会话').click();
  await setImmediate();
  assert.equal(notices.at(-1), '会话已归档');
  assert.deepEqual(read().map(entry => entry.kind), ['todo']);

  cards = [{ ...card, state: 'decided' }];
  await reopened.notifier.pollConsole(consoleInfo.id);
  assert.equal(menuItem(reopened, '当前无未读通知').enabled, false);
  assert.deepEqual(read(), []);

  reply(5);
  await reopened.notifier.pollConsole(consoleInfo.id);
  menuItem(reopened, '全部标为已读').click();
  await reopened.notifier.pollConsole(consoleInfo.id);
  assert.deepEqual(read(), []);

  reply(6);
  await reopened.notifier.pollConsole(consoleInfo.id);
  assert.equal(read().length, 1);
  await reopened.notifier.unbindAndCleanup(consoleInfo.id);
  assert.deepEqual(read(), []);
});
