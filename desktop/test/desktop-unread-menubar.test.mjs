// Mac 顶部菜单栏未读列表、脱敏持久化、upToSeq 水位线清除、离线/锁定保留、死项清理与设计基线校验回归测试（#1068 / Surface 1）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import { validateDesignEvidence } from '../../src/design-verify.mjs';
import { createBindingStore } from '../src/binding-store.mjs';
import { createDesktopApp } from '../src/main.mjs';
import { MAX_UNREAD_ENTRIES, createUnreadStore } from '../src/unread-store.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');

function makeTempDir(prefix = 'nomoto-unread-menubar-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => Buffer.from(String(buf).slice(4), 'base64').toString('utf8'),
  };
}

async function startFakeConsoleServer({ name = '主力控制台' } = {}) {
  const deviceAuth = createDeviceStore();
  let statePayload = { cards: [], nodeEvents: [], runs: [] };
  let sessionsPayload = { sessions: [] };
  let dagRunsPayload = { runs: [], creations: [] };
  let sourceAuditsPayload = { active: [], pendingCards: [], history: [] };
  let failEndpoints = new Set();

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const readJson = async () => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
    };
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(body));
    };
    try {
      if (req.method === 'POST' && url.pathname === '/api/mobile/bind') {
        return send(201, deviceAuth.bindDevice(await readJson()));
      }
      if (url.pathname.startsWith('/api/mobile/')) {
        const token = req.headers['x-device-token'];
        if (!token || !deviceAuth.isAuthorizedToken(token)) return send(401, { error: 'unauthorized' });
        const device = deviceAuth.touch(token);
        if (failEndpoints.has(url.pathname)) return send(503, { error: 'simulated timeout' });
        if (req.method === 'GET' && url.pathname === '/api/mobile/session') return send(200, { device, consoleName: name, secure: true });
        if (req.method === 'POST' && url.pathname === '/api/mobile/revoke') {
          return send(200, { device: deviceAuth.revokeDevice(device.id, { type: 'device', deviceId: device.id, token }) });
        }
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/state') return send(200, statePayload);
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/sessions') return send(200, sessionsPayload);
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/dag-runs') return send(200, dagRunsPayload);
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/source-audits') return send(200, sourceAuditsPayload);
        return send(404, { error: 'not found' });
      }
      send(404, { error: 'not found' });
    } catch (error) {
      send(error.status || 500, { error: error.message || 'internal error' });
    }
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin,
    createBinding: (opts = {}) => deviceAuth.createBinding('admin', { origin, ...opts }),
    setState: next => { statePayload = next; },
    setSessions: next => { sessionsPayload = next; },
    setDagRuns: next => { dagRunsPayload = next; },
    setSourceAudits: next => { sourceAuditsPayload = next; },
    setFailEndpoints: list => { failEndpoints = new Set(list); },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function createControllableElectron({ userDataDir = null, onRouteInPartition = null } = {}) {
  const notifications = [];
  const dialogMessages = [];
  const viewsByPartition = new Map();
  let trayInstance = null;

  class FakeNotification {
    static isSupported() { return true; }
    constructor(options = {}) {
      this.options = options;
      this.listeners = new Map();
      notifications.push(this);
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    show() {}
    click() {
      for (const fn of this.listeners.get('click') || []) fn();
    }
  }

  class FakeWebContentsView {
    constructor(options = {}) {
      this.partition = options?.webPreferences?.partition || '';
      this.visible = true;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.destroyed = false;
      this.currentUrl = 'about:blank';
      this.loading = false;
      this.executedScripts = [];
      this.listeners = new Map();
      this.autoFinishLoad = true;
      this.failNextLoad = false;
      this.pendingFinish = null;
      viewsByPartition.set(this.partition, this);

      this.webContents = {
        getURL: () => this.currentUrl,
        isLoading: () => this.loading,
        isLoadingMainFrame: () => this.loading,
        focus: () => {},
        on: (event, fn) => {
          if (!this.listeners.has(event)) this.listeners.set(event, []);
          this.listeners.get(event).push(fn);
        },
        emit: (event, ...args) => {
          for (const fn of this.listeners.get(event) || []) fn(...args);
        },
        loadURL: url => {
          if (this.failNextLoad) {
            this.loading = false;
            this.currentUrl = 'chrome-error://chromewebdata/';
            this.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', url, true);
            return Promise.reject(new Error('ERR_CONNECTION_REFUSED'));
          }
          this.currentUrl = url;
          if (this.autoFinishLoad) {
            this.loading = false;
            this.webContents.emit('did-finish-load');
            return Promise.resolve();
          }
          this.loading = true;
          return new Promise(resolve => {
            this.pendingFinish = () => {
              this.loading = false;
              this.webContents.emit('did-finish-load');
              resolve();
            };
          });
        },
        executeJavaScript: async script => {
          this.executedScripts.push(script);
          const win = {
            __nomotoPendingNotificationRoute: null,
            __nomotoRouteNotification: args => (typeof onRouteInPartition === 'function'
              ? onRouteInPartition(this.partition, args)
              : { found: true, located: true, view: args?.view || 'overview' }),
            addEventListener() {},
            dispatchEvent() {},
          };
          const doc = { readyState: 'complete', addEventListener() {} };
          class FakeCustomEvent {
            constructor(type, init = {}) {
              this.type = type;
              this.detail = init.detail;
            }
          }
          const fn = new Function('window', 'document', 'CustomEvent', `return ${script}`);
          return await fn(win, doc, FakeCustomEvent);
        },
        setWindowOpenHandler() {},
        send() {},
        isDestroyed: () => this.destroyed,
        destroy: () => { this.destroyed = true; },
      };
    }
    setVisible(v) { this.visible = Boolean(v); }
    setBounds(rect) { this.bounds = { ...rect }; }
  }

  class FakeBrowserWindow {
    constructor() {
      this.visible = true;
      this.focused = true;
      this.destroyed = false;
      this.listeners = new Map();
      this.contentView = { addChildView() {}, removeChildView() {} };
      this.webContents = {
        send() {},
        isDestroyed: () => this.destroyed,
        setWindowOpenHandler() {},
        on() {},
      };
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    emit(event, ...args) {
      for (const fn of this.listeners.get(event) || []) fn(...args);
    }
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 840 }; }
    isVisible() { return this.visible; }
    isFocused() { return this.visible && this.focused; }
    isMinimized() { return false; }
    isDestroyed() { return this.destroyed; }
    show() { this.visible = true; }
    hide() { this.visible = false; this.focused = false; }
    focus() { this.focused = true; }
    moveTop() {}
    restore() { this.visible = true; }
    loadFile() {}
  }

  class FakeTray {
    constructor() {
      this.title = '';
      this.tooltip = '';
      this.menu = null;
      this.destroyed = false;
      trayInstance = this;
    }
    setTitle(t) { this.title = String(t); }
    setToolTip(t) { this.tooltip = String(t); }
    setContextMenu(m) { this.menu = m; }
    on() {}
    destroy() { this.destroyed = true; }
  }

  const electron = {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: {
      buildFromTemplate: template => ({ template }),
      setApplicationMenu() {},
    },
    dialog: {
      showMessageBox: async (_win, opts) => {
        dialogMessages.push(opts);
        return { response: 0 };
      },
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    session: {
      fromPartition: () => ({
        protocol: { handle() {} },
        async clearStorageData() {},
        async clearCache() {},
        async clearAuthCache() {},
      }),
    },
    shell: { openExternal: async () => {} },
    app: {
      show() {},
      focus() {},
      on() {},
      quit() {},
      getPath: name => (name === 'userData' && userDataDir ? userDataDir : tmpdir()),
      dock: { setIcon() {} },
    },
  };

  return {
    electron,
    notifications,
    dialogMessages,
    viewsByPartition,
    getTray: () => trayInstance,
  };
}

test('unread-store：0600 原子持久化、重启保留、200 条上限、严格白名单脱敏（零正文零令牌）与跨会话交错 upToSeq 水位线清除', t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const filePath = path.join(dir, 'unread-notifications.json');

  assert.equal(MAX_UNREAD_ENTRIES, 200);
  const store = createUnreadStore({ filePath });

  // 1) 同控制台同会话合并累加 count 与单调 seq，且混入敏感正文/令牌绝不落盘
  const r1 = store.record({
    mergeKey: 'session:con_a:sess-1',
    consoleId: 'con_a',
    consoleName: '主力机 token=ghp_superSecretToken123456',
    kind: 'session-reply',
    projectLabel: '/Users/secret/work/multiagent-autoloop',
    targetLabel: '调度会话 Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    route: { page: 'session', view: 'sessions', sessionId: 'sess-1', sessionType: 'scheduling' },
    body: '绝密会话回复正文：客户生产数据库连接串 postgres://admin: hunter2@db',
    longBody: '绝密长文正文不可落盘',
    deviceToken: 'dtok_secret_device_999999',
  });
  const r2 = store.record({
    mergeKey: 'session:con_a:sess-1',
    consoleId: 'con_a',
    consoleName: '主力机',
    kind: 'session-reply',
    projectLabel: 'multiagent-autoloop',
    targetLabel: '调度会话',
    route: { page: 'session', view: 'sessions', sessionId: 'sess-1', sessionType: 'scheduling' },
    text: '第二条绝密聊天正文',
  });
  assert.equal(r1.count, 1);
  assert.equal(r2.count, 2);
  assert.ok(r2.seq > r1.seq);

  // 跨台交错插入一条，随后原会话在点击期间又新到 +1 条（seq 跳号验证）
  const clickedUpToSeq = r2.seq;
  const other = store.record({
    mergeKey: 'todo:con_b:312',
    consoleId: 'con_b',
    consoleName: '远端机',
    kind: 'todo',
    projectLabel: 'project-c',
    targetLabel: '待我决定',
    route: { page: 'todos', view: 'cards', cardId: '312' },
    options: ['绝密选项一', '绝密选项二'],
  });
  const inflight = store.record({
    mergeKey: 'session:con_a:sess-1',
    consoleId: 'con_a',
    consoleName: '主力机',
    kind: 'session-reply',
    projectLabel: 'multiagent-autoloop',
    targetLabel: '调度会话',
    route: { page: 'session', view: 'sessions', sessionId: 'sess-1', sessionType: 'scheduling' },
  });
  assert.equal(inflight.count, 3);
  assert.ok(inflight.seq > other.seq && other.seq > clickedUpToSeq);

  // 按点击时刻记录的 upToSeq 水位线清除：旧 2 条被清，仅保留点击期间新到的 1 条（不被跨台 seq 差值误算成 2）
  store.clearUpTo('session:con_a:sess-1', { upToSeq: clickedUpToSeq });
  const remaining = store.get('session:con_a:sess-1');
  assert.ok(remaining, '点击期间有新到消息时不得整条删掉');
  assert.equal(remaining.count, 1, '跨台交错 seq 下也必须精确保留点击期间新到的 1 条计数');
  assert.equal(remaining.seq, inflight.seq);

  // 文件权限 0600 + 严格 11 字段白名单 + 零敏感内容
  assert.ok(existsSync(filePath));
  const mode = statSync(filePath).mode & 0o777;
  assert.equal(mode, 0o600, `unread-notifications.json 权限必须为 0600（实际: ${mode.toString(8)}）`);
  const rawDisk = readFileSync(filePath, 'utf8');
  for (const forbidden of [
    '绝密会话回复正文',
    'postgres://',
    'hunter2',
    '绝密长文正文不可落盘',
    'dtok_secret_device_999999',
    '第二条绝密聊天正文',
    '绝密选项一',
    'ghp_superSecretToken123456',
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
  ]) {
    assert.equal(rawDisk.includes(forbidden), false, `落盘文件严禁包含敏感内容：${forbidden}`);
  }
  const allowedKeys = [
    'mergeKey', 'consoleId', 'consoleName', 'kind', 'projectLabel',
    'targetLabel', 'count', 'seq', 'firstAt', 'updatedAt', 'route',
  ].sort();
  for (const item of store.list()) {
    assert.deepEqual(Object.keys(item).sort(), allowedKeys);
  }

  // 2) 重启保留且 seq 继续单调递增；seeded 首次同步同 mergeKey 不重复累加
  const reloaded = createUnreadStore({ filePath });
  assert.equal(reloaded.list().length, 2);
  assert.equal(reloaded.totalCount(), 2);
  reloaded.record({
    mergeKey: 'todo:con_b:312',
    consoleId: 'con_b',
    consoleName: '远端机',
    kind: 'todo',
    projectLabel: 'project-c',
    targetLabel: '待我决定',
    route: { page: 'todos', view: 'cards', cardId: '312' },
  }, { seedOnly: true });
  assert.equal(reloaded.get('todo:con_b:312').count, 1, '重启后首轮 seeded 同 mergeKey 不得重复累加未读计数');

  const afterRestart = reloaded.record({
    mergeKey: 'session:con_a:sess-2',
    consoleId: 'con_a',
    consoleName: '主力机',
    kind: 'session-reply',
    projectLabel: 'multiagent-autoloop',
    targetLabel: '普通会话',
    route: { page: 'session', view: 'sessions', sessionId: 'sess-2', sessionType: 'normal' },
  });
  assert.ok(afterRestart.seq > inflight.seq, '重启后 seq 必须继续保持严格单调递增');

  // 3) 200 条上限裁剪最旧项
  for (let i = 0; i < 210; i += 1) {
    reloaded.record({
      mergeKey: `session:con_cap:s-${i}`,
      consoleId: 'con_cap',
      consoleName: '压力台',
      kind: 'session-reply',
      projectLabel: 'demo',
      targetLabel: '普通会话',
      route: { page: 'session', view: 'sessions', sessionId: `s-${i}` },
    });
  }
  assert.equal(reloaded.list().length, 200);
});

test('菜单栏未读全链路：seeded 仅纳 open 待办、同会话合并、点击期间 +1 水位线保留、离线/APP_LOCKED 保留提示、found:false 死项清理、轮询结案自消、解绑即清与全部标为已读', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '主力机' });
  const serverB = await startFakeConsoleServer({ name: '远端机' });
  t.after(async () => {
    await serverA.close();
    await serverB.close();
  });

  // 启动前存量：主力机有 1 条历史空闲会话 + 1 条已结案卡片 + 1 条 open 待办；远端机有 1 条 open 待办
  serverA.setSessions({
    sessions: [{
      id: 'sess-history-idle',
      kind: 'normal',
      title: '昨天的历史会话',
      cwd: '/work/proj-history',
      messages: [{ role: 'agent', at: '2026-12-15T10:00:00Z', text: '历史存量消息不应在启动时刷成未读' }],
    }],
  });
  serverA.setState({
    cards: [
      { id: 101, state: 'open', title: '待办 101 标题勿落盘', text: '敏感卡面详情勿落盘', project: '/work/proj-a', createdAt: '2026-12-16T01:00:00Z' },
      { id: 102, state: 'decided', choice: 0, title: '已答卡片', text: '不应算未读', project: '/work/proj-a', createdAt: '2026-12-16T01:01:00Z' },
    ],
    nodeEvents: [],
  });
  serverB.setState({
    cards: [
      { id: 201, state: 'open', title: '远端待办 201', text: '远端敏感详情', project: '/work/proj-c', createdAt: '2026-12-16T01:02:00Z' },
    ],
    nodeEvents: [],
  });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: conA } = await bindingStore.bindConsole({
    bindCode: serverA.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力机',
  });
  const { console: conB } = await bindingStore.bindConsole({
    bindCode: serverB.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '远端机',
  });

  let routeHandler = (_partition, args) => ({ found: true, located: true, view: args?.view || 'overview' });
  const fake = createControllableElectron({
    userDataDir: dir,
    onRouteInPartition: (partition, args) => routeHandler(partition, args),
  });

  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => 'granted',
    dataDir: dir,
  });
  await app.start();

  // 未解锁无未读初始态：置灰显示「当前无未读通知」
  let menuItems = fake.getTray().menu.template;
  const initialEmpty = menuItems.find(item => item.label?.includes('当前无未读通知'));
  assert.ok(initialEmpty, '无未读时菜单前部必须显示「当前无未读通知」');
  assert.equal(initialEmpty.enabled, false, '「当前无未读通知」应为置灰禁用态');
  assert.equal(fake.getTray().title, '');

  await app.unlock();
  await app.notifier.pollAll(); // 首轮 seeded

  // 1) 首轮 seeded 仅纳入当前仍 open 的 2 条待办（#101 与 #201），历史空闲会话与已 decided 卡绝不算未读
  assert.equal(app.getStateSnapshot().totalUnread, 2);
  assert.match(fake.getTray().title, /2/);
  const seededUnread = app.notifier.listUnreadNotifications();
  assert.equal(seededUnread.length, 2);
  assert.equal(seededUnread.some(u => u.route?.sessionId === 'sess-history-idle'), false, '历史存量会话绝不可刷成未读');
  assert.equal(seededUnread.some(u => u.route?.cardId === '102'), false, '已 decided 卡片不得算未读');

  // 2) 主力机同一调度会话连续来 2 条新回复：合并为同一条 count=2，总未读数变为 4（2 + 1 + 1）
  serverA.setSessions({
    sessions: [
      {
        id: 'sess-history-idle',
        kind: 'normal',
        title: '昨天的历史会话',
        cwd: '/work/proj-history',
        messages: [{ role: 'agent', at: '2026-12-15T10:00:00Z', text: '历史存量消息' }],
      },
      {
        id: 'sess-sched-1',
        kind: 'scheduling',
        title: '调度主线',
        cwd: '/work/proj-a',
        messages: [{ role: 'agent', at: '2026-12-16T02:00:00Z', text: '第一条私密调度回复正文' }],
      },
    ],
  });
  await app.notifier.pollConsole(conA.id);
  serverA.setSessions({
    sessions: [
      {
        id: 'sess-history-idle',
        kind: 'normal',
        title: '昨天的历史会话',
        cwd: '/work/proj-history',
        messages: [{ role: 'agent', at: '2026-12-15T10:00:00Z', text: '历史存量消息' }],
      },
      {
        id: 'sess-sched-1',
        kind: 'scheduling',
        title: '调度主线',
        cwd: '/work/proj-a',
        messages: [
          { role: 'agent', at: '2026-12-16T02:00:00Z', text: '第一条私密调度回复正文' },
          { role: 'agent', at: '2026-12-16T02:01:00Z', text: '第二条私密调度回复正文' },
        ],
      },
    ],
  });
  await app.notifier.pollConsole(conA.id);

  assert.equal(app.getStateSnapshot().totalUnread, 4);
  assert.match(fake.getTray().title, /4/);
  menuItems = fake.getTray().menu.template;
  const schedMenuRow = menuItems.find(item => item.mergeKey === `session:${conA.id}:sess-sched-1`);
  assert.ok(schedMenuRow, '菜单前部应渲染合并后的调度会话未读项');
  assert.match(schedMenuRow.label, /2/);
  assert.match(schedMenuRow.label, /主力机.*proj-a.*调度会话/);
  assert.ok(menuItems.some(item => item.label === '全部标为已读'), '存在未读时必须渲染「全部标为已读」');

  // 3) 点击菜单栏调度会话未读行：等待页面异步定位回执期间同一会话新到第 3 条消息 -> 只清旧 2 条，保留新到 1 条！
  let resolveInflightRoute;
  routeHandler = (_partition, args) => ({
    view: args?.view || 'sessions',
    pending: true,
    promise: new Promise(resolve => { resolveInflightRoute = resolve; }),
  });

  const clickPromise = schedMenuRow.click();
  // 点击跳转尚未回执期间，第 3 条消息到达
  serverA.setSessions({
    sessions: [
      {
        id: 'sess-history-idle',
        kind: 'normal',
        title: '昨天的历史会话',
        cwd: '/work/proj-history',
        messages: [{ role: 'agent', at: '2026-12-15T10:00:00Z', text: '历史存量消息' }],
      },
      {
        id: 'sess-sched-1',
        kind: 'scheduling',
        title: '调度主线',
        cwd: '/work/proj-a',
        messages: [
          { role: 'agent', at: '2026-12-16T02:00:00Z', text: '第一条私密调度回复正文' },
          { role: 'agent', at: '2026-12-16T02:01:00Z', text: '第二条私密调度回复正文' },
          { role: 'agent', at: '2026-12-16T02:02:00Z', text: '点击期间新到的第三条消息' },
        ],
      },
    ],
  });
  await app.notifier.pollConsole(conA.id);
  assert.equal(app.notifier.getUnreadNotification(`session:${conA.id}:sess-sched-1`)?.count, 3);

  resolveInflightRoute({ found: true, located: true, view: 'sessions', sessionId: 'sess-sched-1' });
  await clickPromise;

  const afterWatermarkClear = app.notifier.getUnreadNotification(`session:${conA.id}:sess-sched-1`);
  assert.ok(afterWatermarkClear, '点击期间新到的 +1 消息不得被误清');
  assert.equal(afterWatermarkClear.count, 1, '旧 2 条应被按水位线清除，仅保留新到的 1 条');
  assert.equal(app.getStateSnapshot().totalUnread, 3);

  // 4) 远端机离线（页面回执 offline:true）时点击未读项：保留未读并触发 CONSOLE_OFFLINE 提示
  routeHandler = () => ({ located: false, fallback: true, view: 'overview', offline: true });
  const remoteRow = fake.getTray().menu.template.find(item => item.mergeKey === `todo:${conB.id}:201`);
  assert.ok(remoteRow);
  await remoteRow.click();
  assert.equal(app.notifier.getUnreadNotification(`todo:${conB.id}:201`)?.count, 1, '控制台离线时必须保留未读');
  assert.equal(app.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_OFFLINE');

  // 5) 未解锁（APP_LOCKED）时点击菜单栏或派发路由：保留未读并触发 APP_LOCKED 提示
  const lockedFake = createControllableElectron({ userDataDir: dir });
  const lockedApp = createDesktopApp({
    bindingStore,
    electron: lockedFake.electron,
    pollIntervalMs: 0,
    authenticate: async () => false,
    dataDir: dir,
  });
  await lockedApp.start();
  assert.equal(lockedApp.getStateSnapshot().totalUnread, 3, '重启后未解锁前也应从持久化恢复未读计数');
  const lockedRow = lockedFake.getTray().menu.template.find(item => item.mergeKey === `todo:${conB.id}:201`);
  assert.ok(lockedRow);
  await lockedRow.click();
  assert.equal(lockedApp.getStateSnapshot().notificationRouteNotice?.code, 'APP_LOCKED');
  assert.equal(lockedApp.notifier.getUnreadNotification(`todo:${conB.id}:201`)?.count, 1, 'APP_LOCKED 时必须保留未读');

  // 6) 在线且页面明确返回 found:false（目标会话已归档或不存在）：清除该条死项并透出页面原因提示
  routeHandler = () => ({
    found: false,
    located: false,
    fallback: true,
    view: 'overview',
    reason: '该通知对应的会话已结束或不存在，已返回总览。',
  });
  const deadSchedRow = fake.getTray().menu.template.find(item => item.mergeKey === `session:${conA.id}:sess-sched-1`);
  await deadSchedRow.click();
  assert.equal(app.notifier.getUnreadNotification(`session:${conA.id}:sess-sched-1`), null, '在线明确返回 found:false 的死项应被清理');
  assert.match(app.getStateSnapshot().notificationRouteNotice?.message || '', /会话已结束或不存在/);

  // 7) 轮询发现待办卡 #101 已在网页或手机端结案（变为 decided），自动消除该待办未读（部分接口 503 时绝不误消）
  serverA.setFailEndpoints(['/api/mobile/api/state']);
  await app.notifier.pollConsole(conA.id);
  assert.ok(app.notifier.getUnreadNotification(`todo:${conA.id}:101`), 'state 503 部分失败时绝不可误清待办未读');

  serverA.setFailEndpoints([]);
  serverA.setState({
    cards: [{ id: 101, state: 'decided', choice: 1, title: '待办 101 已在手机处理', project: '/work/proj-a' }],
    nodeEvents: [],
  });
  await app.notifier.pollConsole(conA.id);
  assert.equal(app.notifier.getUnreadNotification(`todo:${conA.id}:101`), null, '待办卡已不再 open 时轮询应自动清除对应未读');

  // 8) 解绑远端机（unbindAndCleanup）：立即清空该控制台全部未读
  assert.ok(app.notifier.getUnreadNotification(`todo:${conB.id}:201`));
  await app.notifier.unbindAndCleanup(conB.id);
  assert.equal(app.notifier.getUnreadNotification(`todo:${conB.id}:201`), null, '解绑控制台必须立即清空其所属未读');
  assert.equal(app.getStateSnapshot().totalUnread, 0);

  // 9) 再产生 2 条不同会话未读后点击「全部标为已读」：清空未读并回到置灰「当前无未读通知」
  routeHandler = (_partition, args) => ({ found: true, located: true, view: args?.view || 'sessions' });
  serverA.setSessions({
    sessions: [
      {
        id: 'sess-m1',
        kind: 'normal',
        title: '会话一',
        cwd: '/work/proj-1',
        messages: [{ role: 'agent', at: '2026-12-16T03:00:00Z', text: '新消息一' }],
      },
      {
        id: 'sess-m2',
        kind: 'design',
        title: '会话二',
        cwd: '/work/proj-2',
        messages: [{ role: 'agent', at: '2026-12-16T03:01:00Z', text: '新消息二' }],
      },
    ],
  });
  await app.notifier.pollConsole(conA.id);
  assert.equal(app.getStateSnapshot().totalUnread, 2);
  const markAllItem = fake.getTray().menu.template.find(item => item.label === '全部标为已读');
  assert.ok(markAllItem, '有未读时应显示「全部标为已读」');
  markAllItem.click();
  assert.equal(app.getStateSnapshot().totalUnread, 0);
  assert.equal(fake.getTray().title, '');
  const emptyAfterClear = fake.getTray().menu.template.find(item => item.label?.includes('当前无未读通知'));
  assert.ok(emptyAfterClear && emptyAfterClear.enabled === false);

  // 落盘文件内容终检：不含任何聊天正文或卡面详情
  const unreadRaw = readFileSync(path.join(dir, 'unread-notifications.json'), 'utf8');
  for (const secretText of ['第一条私密调度回复正文', '点击期间新到的第三条消息', '敏感卡面详情勿落盘', '待办 101 标题勿落盘']) {
    assert.equal(unreadRaw.includes(secretText), false, `unread-notifications.json 严禁出现正文/详情：${secretText}`);
  }
});

test('系统通知点击与冷开加载失败：共用 dispatchNotificationRoute 回执确认按 upToSeq 清除，冷开失败/CONSOLE_UNBOUND 保留未读并提示', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力机' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力机',
  });

  let routeHandler = (_partition, args) => ({ found: true, located: true, view: args?.view || 'sessions' });
  const fake = createControllableElectron({
    userDataDir: dir,
    onRouteInPartition: (partition, args) => routeHandler(partition, args),
  });
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => 'granted',
    dataDir: dir,
  });
  await app.start();
  await app.unlock();
  await app.notifier.pollAll(); // seeded

  // 关闭标签进入后台冷开场景，随后产生 1 条新会话回复通知
  app.tabManager.closeTab(con.id);
  server.setSessions({
    sessions: [{
      id: 'sess-sys-click',
      kind: 'scheduling',
      title: '系统通知点击会话',
      cwd: '/work/proj-sys',
      messages: [{ role: 'agent', at: '2026-12-16T04:00:00Z', text: '第一条系统通知正文' }],
    }],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(app.getStateSnapshot().totalUnread, 1);
  const sysNotif = fake.notifications.at(-1);
  assert.ok(sysNotif);

  // 1) 模拟冷开标签加载失败（did-fail-load）：点击系统通知不得清除菜单栏未读，且应提示 CONSOLE_OFFLINE
  const OrigView = fake.electron.WebContentsView;
  let failColdLoad = true;
  fake.electron.WebContentsView = class extends OrigView {
    constructor(opts) {
      super(opts);
      this.failNextLoad = failColdLoad;
    }
  };
  sysNotif.click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.getStateSnapshot().totalUnread, 1, '冷开标签加载失败时系统通知点击不得误清未读');
  assert.equal(app.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_OFFLINE');

  // 2) 网络恢复后再次点击同一系统通知（等待回执期间新到第 2 条消息）：旧 1 条按 upToSeq 清除，新到 1 条保留
  app.tabManager.closeTab(con.id);
  failColdLoad = false;
  let resolveRoute;
  routeHandler = (_partition, args) => ({
    view: args?.view || 'sessions',
    pending: true,
    promise: new Promise(resolve => { resolveRoute = resolve; }),
  });
  sysNotif.click();
  await new Promise(r => setTimeout(r, 10));
  server.setSessions({
    sessions: [{
      id: 'sess-sys-click',
      kind: 'scheduling',
      title: '系统通知点击会话',
      cwd: '/work/proj-sys',
      messages: [
        { role: 'agent', at: '2026-12-16T04:00:00Z', text: '第一条系统通知正文' },
        { role: 'agent', at: '2026-12-16T04:01:00Z', text: '系统通知点击期间新到的第二条正文' },
      ],
    }],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(app.getStateSnapshot().totalUnread, 2);

  resolveRoute({ found: true, located: true, view: 'sessions', sessionId: 'sess-sys-click' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.getStateSnapshot().totalUnread, 1, '系统通知点击确认后应按水位线清掉旧未读并保留在途 +1');

  // 3) 页面返回 502 错误页（未挂载 __nomotoRouteNotification 也无监听消费）：绝不可误清未读，必须报 CONSOLE_OFFLINE
  routeHandler = null;
  const currentTab = app.tabManager.getTab(con.id);
  const origExec = currentTab.view.webContents.executeJavaScript;
  currentTab.view.webContents.executeJavaScript = async script => {
    const win = { __nomotoPendingNotificationRoute: null, addEventListener() {}, dispatchEvent() {} };
    const doc = { readyState: 'complete', addEventListener() {} };
    class FakeCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } }
    const fn = new Function('window', 'document', 'CustomEvent', `return ${script}`);
    return await fn(win, doc, FakeCustomEvent);
  };
  const menuRow = fake.getTray().menu.template.find(item => item.mergeKey === `session:${con.id}:sess-sys-click`);
  await menuRow.click();
  assert.equal(app.getStateSnapshot().totalUnread, 1, '错误页未挂载路由处理器时不得误清未读');
  assert.equal(app.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_OFFLINE');
  currentTab.view.webContents.executeJavaScript = origExec;
});

test('设计基线 mac-menubar-unread 主/备 verifier 与证据矩阵完整性全绿', async t => {
  const evidenceDir = makeTempDir('nomoto-menubar-design-ev-');
  const fallbackDir = makeTempDir('nomoto-menubar-design-fb-');
  t.after(() => {
    rmSync(evidenceDir, { recursive: true, force: true });
    rmSync(fallbackDir, { recursive: true, force: true });
  });

  const designBaseline = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-16-mac-notify-and-reliability/design-manifest.json',
    approvalPath: 'docs/design/2026-12-16-mac-notify-and-reliability/design-approval.json',
  });
  const verifierMod = await import(pathToFileURL(
    path.join(repoRoot, designBaseline.manifest.verifierPath),
  ).href);
  const fallbackMod = await import(pathToFileURL(
    path.join(repoRoot, designBaseline.manifest.fallbackVerifierPath),
  ).href);
  const contract = { surfaceIds: ['mac-menubar-unread'] };
  const result = await verifierMod.verify({
    worktree: repoRoot,
    evidenceDir,
    contract,
    designBaseline,
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok), null, 2));
  const validated = validateDesignEvidence({
    evidence: result,
    designBaseline,
    contract,
    nodeId: 'mac-notify-unread-menubar',
    evidenceDir,
  });
  assert.equal(validated.coverage.complete, true);
  assert.equal(validated.coverage.captures, 8);

  const fallbackRes = await fallbackMod.verify({
    worktree: repoRoot,
    evidenceDir: fallbackDir,
    contract,
    designBaseline,
  });
  assert.equal(fallbackRes.ok, true);
});

test('边界回归：系统通知权限拒绝期新消息照进菜单栏、陈旧页面快照下控制台断线不误删未读、已清空后点旧横幅不误清在途新消息', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力机' });
  t.after(async () => { await server.close(); });

  // 启动存量含 1 条 open 待办，且系统通知权限为 denied（首轮 startupSummary 无法弹出，tracker.seeded 保持 false 等补发）
  server.setState({
    cards: [{ id: 501, state: 'open', title: '待办 501', project: '/work/proj-denied', createdAt: '2026-12-16T05:00:00Z' }],
    nodeEvents: [],
  });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力机',
  });

  let routeHandler = (_partition, args) => ({ found: true, located: true, view: args?.view || 'sessions' });
  const fake = createControllableElectron({
    userDataDir: dir,
    onRouteInPartition: (partition, args) => routeHandler(partition, args),
  });
  let currentPerm = 'denied';
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => currentPerm,
    dataDir: dir,
  });
  await app.start();
  await app.unlock();

  // 1) 权限 denied 下首轮轮询：open 待办 #501 进入菜单栏未读；下一轮新会话回复到达时即便系统横幅仍被拒，也必须立即进入菜单栏未读
  await app.notifier.pollConsole(con.id);
  assert.equal(app.getStateSnapshot().totalUnread, 1);
  server.setSessions({
    sessions: [{
      id: 'sess-denied-new',
      kind: 'scheduling',
      title: '权限拒绝期新会话',
      cwd: '/work/proj-denied',
      messages: [{ role: 'agent', at: '2026-12-16T05:01:00Z', text: '权限拒绝期回复' }],
    }],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(app.getStateSnapshot().totalUnread, 2, '系统通知权限为 denied 时后续新会话回复仍必须进入菜单栏未读');

  // 2) 已打开标签存有旧页面快照时控制台突断线（/api/mobile/session 返回 503，页面回执 located:false 且未标 offline）：探活失败必须保留未读并报 CONSOLE_OFFLINE
  app.tabManager.openTab(con.id);
  server.setFailEndpoints(['/api/mobile/session']);
  routeHandler = () => ({ located: false, fallback: true, view: 'overview', reason: '旧快照未找到目标' });
  const deniedRow = fake.getTray().menu.template.find(item => item.mergeKey === `session:${con.id}:sess-denied-new`);
  assert.ok(deniedRow);
  await deniedRow.click();
  assert.equal(app.notifier.getUnreadNotification(`session:${con.id}:sess-denied-new`)?.count, 1, '控制台实际断线时不得按 found:false 误删未读');
  assert.equal(app.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_OFFLINE');
  server.setFailEndpoints([]);
  app.tabManager.markOnline(con.id);

  // 3) 恢复权限并清空菜单栏全部未读后，点击此前留存的系统通知横幅，且跳转在途又新到 1 条同会话消息 -> 在途新消息不得被 upToSeq:null 误清
  currentPerm = 'granted';
  app.notifier.setNotificationPermission('granted');
  await app.notifier.pollConsole(con.id);
  server.setSessions({
    sessions: [{
      id: 'sess-banner-after-clear',
      kind: 'normal',
      title: '横幅后置点击会话',
      cwd: '/work/proj-denied',
      messages: [{ role: 'agent', at: '2026-12-16T05:02:00Z', text: '第一条横幅消息' }],
    }],
  });
  await app.notifier.pollConsole(con.id);
  const banner = fake.notifications.at(-1);
  assert.ok(banner);
  app.notifier.markAllUnreadRead();
  assert.equal(app.getStateSnapshot().totalUnread, 0);

  let resolveBannerRoute;
  routeHandler = (_partition, args) => ({
    view: args?.view || 'sessions',
    pending: true,
    promise: new Promise(resolve => { resolveBannerRoute = resolve; }),
  });
  banner.click();
  await new Promise(r => setTimeout(r, 10));
  server.setSessions({
    sessions: [{
      id: 'sess-banner-after-clear',
      kind: 'normal',
      title: '横幅后置点击会话',
      cwd: '/work/proj-denied',
      messages: [
        { role: 'agent', at: '2026-12-16T05:02:00Z', text: '第一条横幅消息' },
        { role: 'agent', at: '2026-12-16T05:03:00Z', text: '旧横幅点击在途新到的第二条消息' },
      ],
    }],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(app.getStateSnapshot().totalUnread, 1);
  resolveBannerRoute({ found: true, located: true, view: 'sessions', sessionId: 'sess-banner-after-clear' });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(app.getStateSnapshot().totalUnread, 1, '已标已读后点击旧横幅不得误清点击期间新到的消息');

  // 4) 首轮启动若 /api/mobile/api/dag-runs 暂回 503，下一轮恢复时历史已完结 DAG 节点与整链绝不可误刷进菜单栏未读
  const dagBootServer = await startFakeConsoleServer({ name: '历史链机' });
  t.after(async () => { await dagBootServer.close(); });
  dagBootServer.setDagRuns({
    runs: [{
      runId: 'dagrun-hist-old',
      nodeId: '__root__',
      planId: 'hist-plan',
      project: '/work/proj-hist',
      status: 'done',
      finishedAt: '2026-12-15T12:00:00Z',
      prs: [{ nodeId: 'node-hist', state: 'merged', prUrl: 'https://example.invalid/pr/9', mergeCommit: 'deadbeef' }],
    }],
  });
  dagBootServer.setFailEndpoints(['/api/mobile/api/dag-runs']);
  const { console: conHist } = await bindingStore.bindConsole({
    bindCode: dagBootServer.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '历史链机',
  });
  await app.notifier.pollConsole(conHist.id);
  dagBootServer.setFailEndpoints([]);
  await app.notifier.pollConsole(conHist.id);
  assert.equal(
    app.notifier.listUnreadNotifications().some(item => item.consoleId === conHist.id),
    false,
    '首轮 dag-runs 503 恢复后历史已完结 DAG 记录不得误记为菜单栏未读',
  );
});
