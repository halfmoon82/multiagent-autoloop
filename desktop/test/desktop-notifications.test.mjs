// Mac 桌面端通知权限探针、三态提示、带声音测试通知、200 条投递记录、启动汇总提醒与角标口径回归测试（#904 / #927）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import { createBindingStore } from '../src/binding-store.mjs';
import {
  buildDesktopNotificationsFromPoll,
  createDesktopApp,
  createDesktopNotificationCenter,
  createTabManager,
} from '../src/main.mjs';
import {
  DEFAULT_NOTIFICATION_SOUND,
  MAX_DELIVERY_LOG_ENTRIES,
  countPendingTodos,
  createDeliveryLog,
  describeNotificationPermission,
  isPendingTodoCard,
  normalizeNotificationPermission,
  parseNativePermissionOutput,
  probeMacNotificationPermission,
} from '../src/notifications.mjs';
import { formatShellPermissionState } from '../src/shell.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(desktopRoot, '..');
const IS_MAC_ARM64 = process.platform === 'darwin' && process.arch === 'arm64';

function makeTempDir(prefix = 'nomoto-notify-test-') {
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
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    setState: next => { statePayload = next; },
    setSessions: next => { sessionsPayload = next; },
    setDagRuns: next => { dagRunsPayload = next; },
    setSourceAudits: next => { sourceAuditsPayload = next; },
    setFailEndpoints: list => { failEndpoints = new Set(list); },
    createBinding: (opts = {}) => deviceAuth.createBinding('admin', { origin, ...opts }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function createFakeElectron({ userDataDir = null } = {}) {
  const notifications = [];
  const openedExternalUrls = [];
  let appMenuTemplate = null;
  let trayInstance = null;

  class FakeNotification {
    static supported = true;
    static isSupported() { return FakeNotification.supported; }
    constructor(options = {}) {
      this.options = options;
      this.shown = false;
      this.listeners = new Map();
      notifications.push(this);
    }
    on(event, fn) {
      if (!this.listeners.has(event)) this.listeners.set(event, []);
      this.listeners.get(event).push(fn);
    }
    emit(event, ...args) {
      for (const fn of this.listeners.get(event) || []) fn(...args);
    }
    show() { this.shown = true; }
  }

  class FakeBrowserWindow {
    constructor() {
      this.visible = true;
      this.focused = true;
      this.destroyed = false;
      this.listeners = new Map();
      this.sentMessages = [];
      this.contentView = { addChildView() {}, removeChildView() {} };
      this.webContents = {
        send: (channel, payload) => { this.sentMessages.push({ channel, payload }); },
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
    WebContentsView: class {
      constructor() {
        this.webContents = { on() {}, loadURL: async () => {}, isDestroyed: () => false, send() {} };
      }
      setVisible() {}
      setBounds() {}
    },
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: {
      buildFromTemplate: template => ({ template }),
      setApplicationMenu: menu => { appMenuTemplate = menu?.template || menu; },
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    session: { fromPartition: () => ({ protocol: { handle() {} }, async clearStorageData() {}, async clearCache() {}, async clearAuthCache() {} }) },
    shell: { openExternal: async url => { openedExternalUrls.push(url); } },
    app: {
      on() {},
      quit() {},
      getPath: name => (name === 'userData' && userDataDir ? userDataDir : tmpdir()),
      dock: { setIcon() {} },
    },
  };

  return {
    electron,
    notifications,
    openedExternalUrls,
    getTray: () => trayInstance,
    getAppMenu: () => appMenuTemplate,
    setNotificationSupported: val => { FakeNotification.supported = Boolean(val); },
  };
}

test('原生 Swift 通知权限探针源码存在、在 arm64 macOS 可编译执行且无 bundle 时安全返回 unknown', { skip: !IS_MAC_ARM64 }, t => {
  const swiftPath = path.join(desktopRoot, 'native/notify-permission.swift');
  assert.equal(existsSync(swiftPath), true, '缺少 desktop/native/notify-permission.swift');
  const source = readFileSync(swiftPath, 'utf8');
  assert.match(source, /UNUserNotificationCenter/);
  assert.match(source, /getNotificationSettings/);
  assert.doesNotMatch(source, /requestAuthorization/, '探针不得弹出额外授权请求');
  assert.doesNotMatch(
    source,
    /case\s+\.notDetermined:[\s\S]{0,80}"unknown"/,
    'Swift 探针不得再将 .notDetermined 映射为 unknown',
  );

  const tmp = makeTempDir('nomoto-swift-probe-');
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const compiled = path.join(tmp, 'notify-permission');
  const compileRes = spawnSync('/usr/bin/xcrun', ['swiftc', '-target', 'arm64-apple-macos13.0', swiftPath, '-o', compiled], { encoding: 'utf8' });
  assert.equal(compileRes.status, 0, `swiftc 编译失败: ${compileRes.stderr}`);

  const runRes = spawnSync(compiled, [], { encoding: 'utf8', timeout: 5000 });
  assert.equal(runRes.status, 0, `探针独立执行不应崩溃: ${runRes.stderr}`);
  const parsed = parseNativePermissionOutput(runRes.stdout);
  assert.ok(['granted', 'denied', 'unknown'].includes(parsed.permission));
  assert.equal(parsed.permission, 'unknown', '无 .app bundle 时应诚实返回 unknown 而非假定 granted');
});

test('三态映射与 notDetermined 区分：authorized→granted、denied→denied、notDetermined 不归入 unknown，真正读不到仍为 unknown（#960）', async t => {
  // 1) normalizeNotificationPermission 与 parseNativePermissionOutput 映射
  for (const okStatus of ['authorized', 'provisional', 'ephemeral', 'granted']) {
    assert.equal(normalizeNotificationPermission(okStatus), 'granted');
    const parsed = parseNativePermissionOutput(JSON.stringify({
      permission: 'granted',
      authorizationStatus: okStatus,
      alertSetting: 'enabled',
      soundSetting: 'enabled',
      bundleIdentifier: 'cool.autoloop.nomoto.desktop',
    }));
    assert.equal(parsed.permission, 'granted');
    assert.equal(parsed.authorizationStatus, okStatus);
    assert.equal(parsed.bundleIdentifier, 'cool.autoloop.nomoto.desktop');
  }

  assert.equal(normalizeNotificationPermission('denied'), 'denied');
  const parsedDenied = parseNativePermissionOutput(JSON.stringify({
    permission: 'denied',
    authorizationStatus: 'denied',
    alertSetting: 'disabled',
    soundSetting: 'disabled',
  }));
  assert.equal(parsedDenied.permission, 'denied');
  assert.equal(parsedDenied.authorizationStatus, 'denied');

  // notDetermined 不再映射为 unknown，按既有文案口径给出可引导首次授权的未授权状态（denied）
  assert.equal(normalizeNotificationPermission('notDetermined'), 'denied');
  assert.notEqual(normalizeNotificationPermission('notDetermined'), 'unknown');
  for (const rawJson of [
    JSON.stringify({ permission: 'denied', authorizationStatus: 'notDetermined', alertSetting: 'notSupported', soundSetting: 'notSupported' }),
    JSON.stringify({ permission: 'unknown', authorizationStatus: 'notDetermined', alertSetting: 'notSupported', soundSetting: 'notSupported' }),
  ]) {
    const parsedNotDetermined = parseNativePermissionOutput(rawJson);
    assert.equal(parsedNotDetermined.permission, 'denied', 'notDetermined 不得映射为 unknown');
    assert.equal(parsedNotDetermined.authorizationStatus, 'notDetermined');
  }
  const parsedPlainNotDetermined = parseNativePermissionOutput('notDetermined');
  assert.equal(parsedPlainNotDetermined.permission, 'denied');
  assert.equal(parsedPlainNotDetermined.authorizationStatus, 'notDetermined');

  const notDeterminedDesc = describeNotificationPermission('notDetermined');
  assert.equal(notDeterminedDesc.state, 'denied');
  assert.equal(notDeterminedDesc.label, '通知：未授权');
  assert.equal(notDeterminedDesc.actionLabel, '打开系统通知设置');

  // 真正读不到时严格保持 unknown（「无法确认通知权限」），绝不默认 granted
  for (const unreadable of [
    JSON.stringify({ permission: 'unknown', authorizationStatus: 'noBundleIdentifier' }),
    JSON.stringify({ permission: 'unknown', authorizationStatus: 'timeout' }),
    JSON.stringify({ permission: 'unknown', authorizationStatus: 'unknown' }),
    '',
  ]) {
    const parsedUnreadable = parseNativePermissionOutput(unreadable);
    assert.equal(parsedUnreadable.permission, 'unknown');
  }

  // 2) 集成到 createDesktopApp / createDesktopNotificationCenter：notDetermined 与明确 denied、读不到区分行为
  const dir = makeTempDir('nomoto-notdet-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();

  let probePayload = {
    permission: 'denied',
    authorizationStatus: 'notDetermined',
    alertSetting: 'notSupported',
    soundSetting: 'notSupported',
    bundleIdentifier: 'cool.autoloop.nomoto.desktop',
    source: 'native-probe',
  };
  const fake = createFakeElectron({ userDataDir: dir });
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => probePayload,
    dataDir: dir,
  });
  await app.start();

  assert.equal(app.getStateSnapshot().notificationPermission, 'denied', 'notDetermined 不得再归入 unknown');
  assert.equal(app.notifier.getNotificationPermissionDetail().authorizationStatus, 'notDetermined');
  assert.ok(
    fake.getTray().menu.template.some(item => item.label?.includes('通知：未授权')),
    'notDetermined 应按既有未授权文案引导首次授权而非显示无法确认',
  );
  const shellNotDet = formatShellPermissionState(app.getStateSnapshot().notificationPermission, 'tabs');
  assert.equal(shellNotDet.showBanner, true);
  assert.equal(shellNotDet.pillText, '通知：未授权');

  // notDetermined 态下不误抑制常规通知（例如下载完成），明确 denied 态仍抑制常规通知
  const dlNotDet = app.notifier.notifyDownloadCompleted({ id: 'dl-1', filename: 'a.txt', state: 'completed' });
  assert.equal(dlNotDet, true, 'notDetermined 不应吞掉首次常规通知');

  // 切到已授权（authorized）→ granted
  probePayload = {
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
    bundleIdentifier: 'cool.autoloop.nomoto.desktop',
    source: 'native-probe',
  };
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'granted');
  assert.equal(app.notifier.getNotificationPermissionDetail().authorizationStatus, 'authorized');

  // 切到明确拒绝（denied）→ denied，常规通知被抑制，测试通知仍可发
  probePayload = {
    permission: 'denied',
    authorizationStatus: 'denied',
    alertSetting: 'disabled',
    soundSetting: 'disabled',
    source: 'native-probe',
  };
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'denied');
  assert.equal(app.notifier.getNotificationPermissionDetail().authorizationStatus, 'denied');
  assert.equal(
    app.notifier.notifyDownloadCompleted({ id: 'dl-2', filename: 'b.txt', state: 'completed' }),
    false,
    '明确 denied 态下常规通知应被抑制',
  );
  assert.equal(app.sendTestNotification().ok, true, '明确 denied 态下测试通知仍允许发起');

  // 探针读不到（unavailable）→ unknown（「无法确认通知权限」）
  probePayload = {
    permission: 'unknown',
    authorizationStatus: 'probeUnavailable',
    alertSetting: 'unknown',
    soundSetting: 'unknown',
    source: 'unavailable',
  };
  await app.notifier.refreshNotificationPermission({ recheckAfterSettings: true });
  assert.equal(app.getStateSnapshot().notificationPermission, 'unknown');
});

test('权限三态提示与菜单一致：探针不可用显示「无法确认通知权限」而非「已开启」，一键打开系统通知设置', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();

  // 1) 探针缺失时必须为 unknown，不得假定 granted
  const missingProbe = await probeMacNotificationPermission({
    probePath: path.join(dir, 'does-not-exist'),
    platform: 'darwin',
  });
  assert.equal(missingProbe.permission, 'unknown');

  const fake = createFakeElectron({ userDataDir: dir });
  let probed = 'unknown';
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => probed,
    dataDir: dir,
  });
  await app.start();

  // unknown 态
  assert.equal(app.getStateSnapshot().notificationPermission, 'unknown');
  let trayItems = fake.getTray().menu.template;
  assert.ok(trayItems.some(item => item.label?.includes('无法确认通知权限')), 'unknown 时菜单栏必须显示无法确认通知权限');
  assert.ok(!trayItems.some(item => item.label?.includes('通知已开启')), '绝不可误报通知已开启');
  const shellUnknown = formatShellPermissionState('unknown', 'tabs');
  assert.equal(shellUnknown.pillText, '无法确认通知权限');
  assert.equal(shellUnknown.state, 'unknown');

  // 点击打开系统通知设置
  const openSettingsItem = trayItems.find(item => item.label?.includes('打开系统通知设置'));
  assert.ok(openSettingsItem && typeof openSettingsItem.click === 'function', '菜单栏必须提供一键打开系统通知设置');
  await openSettingsItem.click();
  assert.ok(fake.openedExternalUrls.some(u => u.startsWith('x-apple.systempreferences:com.apple.Notifications-Settings')));

  // denied 态
  probed = 'denied';
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'denied');
  trayItems = fake.getTray().menu.template;
  assert.ok(trayItems.some(item => item.label?.includes('未授权')));
  const shellDenied = formatShellPermissionState('denied', 'tabs');
  assert.equal(shellDenied.pillText, '通知：未授权');
  assert.equal(shellDenied.showBanner, true);
  assert.match(shellDenied.bannerText, /未授权/);

  // granted 态
  probed = 'granted';
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'granted');
  trayItems = fake.getTray().menu.template;
  assert.ok(trayItems.some(item => item.label?.includes('已授权')));
  const shellGranted = formatShellPermissionState('granted', 'tabs');
  assert.equal(shellGranted.pillText, '通知：已授权');
  assert.equal(shellGranted.showBanner, false);

  // 无探针时返回设置页焦点不得盲目从 denied 假定成 granted
  const noProbeFake = createFakeElectron({ userDataDir: dir });
  const noProbeApp = createDesktopApp({
    bindingStore,
    electron: noProbeFake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    probePath: path.join(dir, 'missing-probe'),
    dataDir: dir,
  });
  await noProbeApp.start();
  assert.equal(noProbeApp.getStateSnapshot().notificationPermission, 'unknown');
  noProbeApp.notifier.setNotificationPermission('denied');
  await noProbeApp.openNotificationSettings();
  noProbeApp.mainWindow.emit('focus');
  await new Promise(r => setTimeout(r, 20));
  assert.notEqual(noProbeApp.getStateSnapshot().notificationPermission, 'granted', '无探针证实不得盲目将权限改回 granted');
});

test('菜单新增带声音「发送测试通知」并留存投递记录（不含敏感正文，上限 200 条）', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();

  const fake = createFakeElectron({ userDataDir: dir });
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => 'granted',
    dataDir: dir,
  });
  await app.start();

  const trayItems = fake.getTray().menu.template;
  const testItem = trayItems.find(item => item.label?.includes('发送测试通知'));
  assert.ok(testItem && typeof testItem.click === 'function', '菜单栏必须包含「发送测试通知」');
  const appMenuLabels = (fake.getAppMenu() || []).flatMap(item => (item.submenu || []).map(s => s.label).filter(Boolean));
  assert.ok(appMenuLabels.some(l => l.includes('发送测试通知')), '应用菜单也应包含「发送测试通知」');

  testItem.click();
  assert.equal(fake.notifications.length, 1);
  assert.equal(fake.notifications[0].options.silent, false);
  assert.equal(fake.notifications[0].options.sound, DEFAULT_NOTIFICATION_SOUND);
  assert.ok(fake.notifications[0].options.sound, '测试通知必须带 sound');

  // 模拟系统投递 show 回执
  fake.notifications[0].emit('show');
  const records = app.getDeliveryLog();
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'test');
  assert.equal(records[0].sound, DEFAULT_NOTIFICATION_SOUND);
  assert.equal(records[0].status, 'shown');
  assert.equal(records[0].body, undefined, '投递记录不得包含正文');

  // 200 条上限与落盘重读验证，且不保存敏感正文
  const logFile = path.join(dir, 'notification-delivery-log.json');
  const log = createDeliveryLog({ filePath: logFile, maxEntries: MAX_DELIVERY_LOG_ENTRIES });
  assert.equal(MAX_DELIVERY_LOG_ENTRIES, 200);
  for (let i = 0; i < 235; i += 1) {
    log.record({
      kind: 'todo',
      key: `todo:${i}`,
      consoleId: 'con_0123456789abcdef',
      consoleName: '主力控制台',
      permission: 'granted',
      sound: DEFAULT_NOTIFICATION_SOUND,
      status: 'triggered',
      body: `绝密业务内容-${i}-ghp_secret1234567890`,
    });
  }
  assert.equal(log.list().length, 200);
  assert.equal(log.list()[0].key, 'todo:35');
  assert.equal(log.list().at(-1).key, 'todo:234');
  const persistedRaw = readFileSync(logFile, 'utf8');
  assert.equal(persistedRaw.includes('绝密业务内容'), false, '落盘记录不得包含敏感正文');
  assert.equal(persistedRaw.includes('ghp_secret1234567890'), false, '落盘记录不得包含凭据');
  const reloaded = createDeliveryLog({ filePath: logFile });
  assert.equal(reloaded.list().length, 200);
});

test('Electron show 回调不得在权限为 denied 或 unknown 时将状态误改回 granted', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();

  for (const initialState of ['denied', 'unknown']) {
    const fake = createFakeElectron({ userDataDir: dir });
    const app = createDesktopApp({
      bindingStore,
      electron: fake.electron,
      pollIntervalMs: 0,
      authenticate: async () => true,
      checkNotificationPermission: () => initialState,
      dataDir: path.join(dir, initialState),
    });
    await app.start();
    assert.equal(app.getStateSnapshot().notificationPermission, initialState);

    const res = app.sendTestNotification();
    assert.equal(res.ok, true);
    assert.equal(fake.notifications.length, 1);
    fake.notifications[0].emit('show');

    assert.equal(
      app.getStateSnapshot().notificationPermission,
      initialState,
      `权限为 ${initialState} 时收到 show 回调不得误报为 granted`,
    );
    const records = app.getDeliveryLog();
    assert.equal(records.length, 1);
    assert.equal(records[0].status, 'shown');
    assert.equal(records[0].permission, initialState);
  }
});

test('启动首轮对未作答 pending 待办汇总提醒一条；已 decided 等接手不计角标也不提醒；新增待办触发一次并留记录', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力控制台' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力控制台',
  });

  // 启动前已有 2 条未作答 open 待办 + 1 条已作答 decided 待办（等接手）+ 1 条已关闭 closed
  server.setState({
    cards: [
      { id: 1, state: 'open', title: '待办一：确认发布窗口', text: '绝密正文一不要进日志', project: 'proj-a', createdAt: '2026-12-12T01:00:00Z' },
      { id: 2, state: 'open', title: '待办二：确认灰度比例', text: '绝密正文二不要进日志', project: 'proj-b', createdAt: '2026-12-12T01:01:00Z' },
      { id: 3, state: 'decided', choice: 0, title: '已回答等接手的卡片', text: '不应计角标也不应催办', project: 'proj-c', createdAt: '2026-12-12T01:02:00Z' },
      { id: 4, state: 'closed', title: '已结案卡片', text: '不应计角标', project: 'proj-d', createdAt: '2026-12-12T01:03:00Z' },
    ],
    nodeEvents: [],
  });

  assert.equal(isPendingTodoCard({ id: 1, state: 'open' }), true);
  assert.equal(isPendingTodoCard({ id: 3, state: 'decided' }), false);
  assert.equal(isPendingTodoCard({ id: 4, state: 'closed' }), false);
  assert.equal(countPendingTodos({
    state: { cards: [{ id: 1, state: 'open' }, { id: 3, state: 'decided' }] },
    sessions: [{ id: 's1', kind: 'design', designConfirm: { status: 'pending' } }],
    sourceAudits: { pendingCards: [{ id: 'a1', approvalState: 'pending' }, { id: 'a2', approvalState: 'approved' }] },
  }), 3);

  const fake = createFakeElectron({ userDataDir: dir });
  const tabManager = createTabManager({ bindingStore, electron: fake.electron });
  const notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron: fake.electron,
    pollIntervalMs: 0,
    checkNotificationPermission: () => 'granted',
    logDir: dir,
  });
  await notifier.refreshNotificationPermission();

  // 启动首轮轮询：2 条未作答 pending 待办汇总提醒 1 条（不刷 2 条），角标为 2（不含 decided）
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 2, '角标只计未作答 pending 待办，不计 decided');
  assert.equal(fake.notifications.length, 1, '启动后对存量未作答待办应汇总提醒一条');
  assert.match(fake.notifications[0].options.body, /2/);
  assert.equal(fake.notifications[0].options.sound, DEFAULT_NOTIFICATION_SOUND);
  assert.equal(notifier.getDeliveryLog().length, 1);
  assert.equal(notifier.getDeliveryLog()[0].kind, 'todo-summary');

  // 再次轮询（无变化）：不重复提醒
  await notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1);

  // 将卡片 #1 回答变为 decided，同时新增未作答卡片 #5：
  // 角标仍为 2（#2 + #5），仅对 #5 发一次新通知，#1（已答等接手）绝不重复提醒
  server.setState({
    cards: [
      { id: 1, state: 'decided', choice: 0, title: '待办一：确认发布窗口', text: '绝密正文一', project: 'proj-a', createdAt: '2026-12-12T01:00:00Z' },
      { id: 2, state: 'open', title: '待办二：确认灰度比例', text: '绝密正文二', project: 'proj-b', createdAt: '2026-12-12T01:01:00Z' },
      { id: 3, state: 'decided', choice: 0, title: '已回答等接手的卡片', text: '不应催办', project: 'proj-c', createdAt: '2026-12-12T01:02:00Z' },
      { id: 5, state: 'open', title: '新增未作答待办五', text: '绝密正文五绝不能落盘', project: 'proj-e', createdAt: '2026-12-12T01:05:00Z' },
    ],
    nodeEvents: [],
  });
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 2);
  assert.equal(fake.notifications.length, 2, '新增未作答待办应触发一次通知');
  assert.match(fake.notifications[1].options.subtitle, /待办 #5/);
  fake.notifications[1].emit('show');

  const logEntries = notifier.getDeliveryLog();
  assert.equal(logEntries.length, 2);
  assert.equal(logEntries[1].kind, 'todo');
  assert.equal(logEntries[1].status, 'shown');
  const logRaw = readFileSync(path.join(dir, 'notification-delivery-log.json'), 'utf8');
  assert.equal(logRaw.includes('绝密正文五绝不能落盘'), false, '投递记录文件不得包含敏感正文');
});

test('轮询失败（全离线或单接口超时 503）保留上次角标不归零，恢复后按最新状态更新', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力控制台' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '主力控制台',
  });

  server.setState({
    cards: [
      { id: 10, state: 'open', title: '待办 A', project: 'p', createdAt: '2026-12-12T02:00:00Z' },
      { id: 11, state: 'open', title: '待办 B', project: 'p', createdAt: '2026-12-12T02:01:00Z' },
      { id: 12, state: 'open', title: '待办 C', project: 'p', createdAt: '2026-12-12T02:02:00Z' },
    ],
    nodeEvents: [],
  });

  const fake = createFakeElectron({ userDataDir: dir });
  const tabManager = createTabManager({ bindingStore, electron: fake.electron });
  const notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron: fake.electron,
    pollIntervalMs: 0,
    checkNotificationPermission: () => 'granted',
    logDir: dir,
  });

  // 0) 首轮部分接口失败（state 503）不提前置 seeded；待首次完整成功时仍汇总提醒 1 条（不刷 3 条）
  server.setFailEndpoints(['/api/mobile/api/state']);
  await notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 0);
  server.setFailEndpoints([]);

  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3);
  assert.equal(fake.notifications.length, 1, '首轮恢复完整后应汇总提醒 1 条而非刷屏');

  // 1) 仅 /api/mobile/api/state 超时失败（sessions 仍 200）：绝不能把角标清零！
  server.setFailEndpoints(['/api/mobile/api/state']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3, 'state 轮询失败时必须保留上次角标 3 不归零');

  // 2) 仅 /api/mobile/api/source-audits 503：同样保留上次角标
  server.setFailEndpoints(['/api/mobile/api/source-audits']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3, 'source-audits 失败时必须保留上次角标不归零');

  // 3) state + sessions 同时失败进入离线：依然保留上次角标不归零
  server.setFailEndpoints(['/api/mobile/api/state', '/api/mobile/api/sessions']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).status, 'offline');
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3, '离线后必须保留上次角标不归零');

  // 4) 恢复正常且全部待办已处理（decided/closed）：角标正确降为 0
  server.setFailEndpoints([]);
  server.setState({
    cards: [
      { id: 10, state: 'decided', choice: 0, title: '待办 A', project: 'p' },
      { id: 11, state: 'closed', title: '待办 B', project: 'p' },
      { id: 12, state: 'closed', title: '待办 C', project: 'p' },
    ],
    nodeEvents: [],
  });
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 0);
});

test('设计基线 mac-notify-permission 实现校验器通过', async t => {
  const evidenceDir = makeTempDir('nomoto-notify-design-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-12-opt-chain-frozen-snapshot/design-manifest.json',
  });
  const { verify } = await import(pathToFileURL(path.join(repoRoot, manifest.verifierPath)).href);
  const result = await verify({
    contract: { surfaceIds: ['mac-notify-permission'] },
    designBaseline: { manifest },
    evidenceDir,
    worktree: repoRoot,
    mode: 'implementation',
    commit: 'test',
    approvedSamples: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok), null, 2));
});
