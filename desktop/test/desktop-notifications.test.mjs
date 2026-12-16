// Mac 桌面端通知权限探针、三态提示、带声音测试通知、200 条投递记录、启动汇总提醒与角标口径回归测试（#904 / #927）
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import { createBindingStore } from '../src/binding-store.mjs';
import { routeFromNotificationClick } from '../../public/notify-banner.mjs';
import {
  buildDesktopNotificationsFromPoll,
  createDesktopApp,
  createDesktopNotificationCenter,
  createTabManager,
} from '../src/main.mjs';
import {
  DEFAULT_NOTIFICATION_SOUND,
  MAX_DELIVERY_LOG_ENTRIES,
  buildNotificationRouteScript,
  buildStartupPendingSummaryDescriptor,
  countPendingTodos,
  createDeliveryLog,
  describeNotificationPermission,
  isPendingTodoCard,
  normalizeDesktopNotificationRoute,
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
  let unchangedStateResponses = 0;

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
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/state') {
          const etag = '"' + Buffer.from(JSON.stringify(statePayload)).toString('base64url') + '"';
          res.setHeader('etag', etag);
          if (req.headers['if-none-match'] === etag) {
            unchangedStateResponses++;
            res.writeHead(304).end();
            return;
          }
          return send(200, statePayload);
        }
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
    unchangedStateResponses: () => unchangedStateResponses,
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
        this.lastBounds = null;
        this.webContents = { on() {}, loadURL: async () => {}, isDestroyed: () => false, send() {} };
      }
      setVisible() {}
      setBounds(bounds) { this.lastBounds = bounds; }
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

test('原生 Swift 通知权限探针源码存在、不触发授权弹窗，无 bundle 返回 unknown，有效 bundle 内 notDetermined 不映射为 unknown', { skip: !IS_MAC_ARM64 }, t => {
  const swiftPath = path.join(desktopRoot, 'native/notify-permission.swift');
  assert.equal(existsSync(swiftPath), true, '缺少 desktop/native/notify-permission.swift');
  const source = readFileSync(swiftPath, 'utf8');
  assert.match(source, /UNUserNotificationCenter/);
  assert.match(source, /getNotificationSettings/);
  assert.match(source, /alertStyle/);
  assert.doesNotMatch(source, /requestAuthorization/, '探针只读查询权限，不得弹额外授权请求');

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
  assert.equal(parsed.authorizationStatus, 'noBundleIdentifier');
  assert.equal(parsed.alertStyle, 'unknown');

  // 置于带 CFBundleIdentifier 的最小 .app 包内并用同一标识签名：首次未授权（notDetermined）不得映射为 unknown
  const testBundleId = `cool.autoloop.nomoto.probe-test-${process.pid}`;
  const appDir = path.join(tmp, 'ProbeTest.app');
  const macosDir = path.join(appDir, 'Contents/MacOS');
  mkdirSync(macosDir, { recursive: true });
  writeFileSync(
    path.join(appDir, 'Contents/Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleExecutable</key><string>notify-permission</string>
  <key>CFBundleIdentifier</key><string>${testBundleId}</string>
  <key>CFBundleName</key><string>ProbeTest</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>1.0.0</string>
</dict></plist>
`,
  );
  const bundledProbe = path.join(macosDir, 'notify-permission');
  copyFileSync(compiled, bundledProbe);
  const signBundled = spawnSync('/usr/bin/codesign', ['--force', '--sign', '-', '--identifier', testBundleId, bundledProbe], { encoding: 'utf8' });
  assert.equal(signBundled.status, 0, `codesign 签名包内探针失败: ${signBundled.stderr}`);

  const bundledRun = spawnSync(bundledProbe, [], { encoding: 'utf8', timeout: 5000 });
  assert.equal(bundledRun.status, 0, `包内探针执行失败: ${bundledRun.stderr}`);
  const bundledParsed = parseNativePermissionOutput(bundledRun.stdout);
  assert.equal(bundledParsed.authorizationStatus, 'notDetermined');
  assert.notEqual(bundledParsed.permission, 'unknown', 'notDetermined 必须与读不到区分，不得映射为 unknown');
  assert.equal(bundledParsed.permission, 'denied', 'notDetermined 应按既有三态口径映射到 denied（未授权）以引导首次授权');
  assert.equal(bundledParsed.bundleIdentifier, testBundleId);
  assert.ok(['none', 'banner', 'alert', 'unknown'].includes(bundledParsed.alertStyle), `探针应回传合法 alertStyle，实际: ${bundledParsed.alertStyle}`);
});

test('通知样式 alertStyle=banner 时提示改为常驻，alert/none/缺失时不提示，且不回归三态映射与壳/菜单同步', async t => {
  const bannerParsed = parseNativePermissionOutput(JSON.stringify({
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
    alertStyle: 'banner',
  }));
  assert.equal(bannerParsed.permission, 'granted');
  assert.equal(bannerParsed.alertStyle, 'banner');

  const bannerDesc = describeNotificationPermission(bannerParsed);
  assert.equal(bannerDesc.state, 'granted');
  assert.equal(bannerDesc.alertStyle, 'banner');
  assert.equal(bannerDesc.actionLabel, '打开系统通知设置');
  assert.match(bannerDesc.bannerText, /通知会自动消失，可在系统设置把 NoMoTo 改为常驻/);
  assert.match(bannerDesc.trayLabel, /通知：已授权/);
  assert.match(bannerDesc.trayLabel, /通知会自动消失，可在系统设置把 NoMoTo 改为常驻/);
  assert.equal(bannerDesc.isAlert, true);

  const bannerByArgs = describeNotificationPermission('granted', { alertStyle: 'banner' });
  assert.match(bannerByArgs.bannerText, /通知会自动消失，可在系统设置把 NoMoTo 改为常驻/);

  // alert / none / 缺失 / 无法识别时均不提示且不当作异常
  for (const rawStyle of ['alert', 'none', undefined, '', 'unexpected']) {
    const parsed = parseNativePermissionOutput(JSON.stringify({
      permission: 'granted',
      authorizationStatus: 'authorized',
      alertSetting: 'enabled',
      soundSetting: 'enabled',
      ...(rawStyle !== undefined ? { alertStyle: rawStyle } : {}),
    }));
    const expectedStyle = rawStyle === 'alert' || rawStyle === 'none' ? rawStyle : 'unknown';
    assert.equal(parsed.alertStyle, expectedStyle);
    const desc = describeNotificationPermission(parsed);
    assert.equal(desc.state, 'granted');
    assert.equal(desc.bannerText, '', `alertStyle=${String(rawStyle)} 不应提示改为常驻`);
    assert.equal(desc.trayLabel, 'NoMoTo 桌面端 · 通知：已授权');
    assert.equal(desc.isAlert, false);
  }

  // denied / unknown 下即使带 alertStyle=banner 仍保持原有权限三态文案，不混入常驻提示
  const deniedBanner = describeNotificationPermission('denied', { alertStyle: 'banner' });
  assert.equal(deniedBanner.state, 'denied');
  assert.match(deniedBanner.bannerText, /未授权/);
  assert.doesNotMatch(deniedBanner.bannerText, /改为常驻/);
  const unknownBanner = describeNotificationPermission('unknown', { alertStyle: 'banner' });
  assert.equal(unknownBanner.state, 'unknown');
  assert.match(unknownBanner.bannerText, /无法确认通知权限/);
  assert.doesNotMatch(unknownBanner.bannerText, /改为常驻/);

  // 壳层通知权限状态行文案与横幅显隐同步（复用既有横幅与「打开系统通知设置」入口）
  const shellBanner = formatShellPermissionState('granted', 'tabs', { alertStyle: 'banner' });
  assert.equal(shellBanner.state, 'granted');
  assert.equal(shellBanner.showBanner, true);
  assert.match(shellBanner.bannerText, /通知会自动消失，可在系统设置把 NoMoTo 改为常驻/);
  assert.equal(shellBanner.actionLabel, '打开系统通知设置');
  for (const style of ['alert', 'none', 'unknown', undefined]) {
    const view = formatShellPermissionState('granted', 'tabs', style ? { alertStyle: style } : null);
    assert.equal(view.showBanner, false, `shell alertStyle=${String(style)} 不应显示横幅`);
    assert.equal(view.bannerText, '');
  }

  // 主进程集成：探针返回 banner -> 权限详情/菜单栏/状态快照透传并提示；改为 alert 后自动消除提示
  const dir = makeTempDir('nomoto-notify-style-');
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

  const fake = createFakeElectron({ userDataDir: dir });
  let nextProbe = {
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
    alertStyle: 'banner',
    source: 'native-probe',
  };
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => nextProbe,
    dataDir: dir,
  });
  await app.start();
  await app.unlock();

  assert.equal(app.getStateSnapshot().notificationPermission, 'granted');
  assert.equal(app.getStateSnapshot().notificationPermissionDetail.alertStyle, 'banner');
  const tabWithBanner = app.tabManager.getTab(con.id);
  assert.ok(tabWithBanner?.view?.lastBounds, '已打开控制台标签应设置视图边界');
  const yWithBanner = tabWithBanner.view.lastBounds.y;
  assert.ok(
    fake.getTray().menu.template.some(item => item.label?.includes('通知会自动消失，可在系统设置把 NoMoTo 改为常驻')),
    'alertStyle=banner 时菜单栏权限状态行应包含改为常驻提示',
  );

  // 切到 alert 后刷新（权限仍为 granted，仅 alertStyle 变化），应同步撤销提示并回收横幅高度
  nextProbe = {
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
    alertStyle: 'alert',
    source: 'native-probe',
  };
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermissionDetail.alertStyle, 'alert');
  assert.ok(tabWithBanner.view.lastBounds.y < yWithBanner, '切回 alert 后应回收横幅占位高度');
  assert.ok(
    !fake.getTray().menu.template.some(item => item.label?.includes('改为常驻')),
    'alertStyle=alert 时菜单栏不应再显示改为常驻提示',
  );
  assert.ok(fake.getTray().menu.template.some(item => item.label === 'NoMoTo 桌面端 · 通知：已授权'));
});

test('三态映射契约：authorized→granted、denied→denied、notDetermined→denied（不归为 unknown），读不到仍为 unknown', async t => {
  assert.equal(normalizeNotificationPermission('authorized'), 'granted');
  assert.equal(normalizeNotificationPermission('provisional'), 'granted');
  assert.equal(normalizeNotificationPermission('ephemeral'), 'granted');
  assert.equal(normalizeNotificationPermission('denied'), 'denied');
  assert.equal(normalizeNotificationPermission('notDetermined'), 'denied');
  assert.equal(normalizeNotificationPermission('not_determined'), 'denied');
  assert.equal(normalizeNotificationPermission('unknown'), 'unknown');
  assert.equal(normalizeNotificationPermission('noBundleIdentifier'), 'unknown');
  assert.equal(normalizeNotificationPermission('timeout'), 'unknown');

  const authOut = parseNativePermissionOutput(JSON.stringify({
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
  }));
  assert.equal(authOut.permission, 'granted');
  assert.equal(authOut.authorizationStatus, 'authorized');

  const deniedOut = parseNativePermissionOutput(JSON.stringify({
    permission: 'denied',
    authorizationStatus: 'denied',
    alertSetting: 'disabled',
    soundSetting: 'disabled',
  }));
  assert.equal(deniedOut.permission, 'denied');
  assert.equal(deniedOut.authorizationStatus, 'denied');

  // 新旧探针输出 notDetermined 均不得映射为 unknown
  const notDetNew = parseNativePermissionOutput(JSON.stringify({
    permission: 'denied',
    authorizationStatus: 'notDetermined',
    alertSetting: 'notSupported',
    soundSetting: 'notSupported',
  }));
  assert.equal(notDetNew.permission, 'denied');
  assert.equal(notDetNew.authorizationStatus, 'notDetermined');

  const notDetLegacy = parseNativePermissionOutput(JSON.stringify({
    permission: 'unknown',
    authorizationStatus: 'notDetermined',
  }));
  assert.equal(notDetLegacy.permission, 'denied');
  assert.equal(notDetLegacy.authorizationStatus, 'notDetermined');

  const notDetText = parseNativePermissionOutput('notDetermined');
  assert.equal(notDetText.permission, 'denied');
  assert.equal(notDetText.authorizationStatus, 'notDetermined');

  // 真正读不到保持 unknown
  const unreadable = parseNativePermissionOutput(JSON.stringify({
    permission: 'unknown',
    authorizationStatus: 'noBundleIdentifier',
  }));
  assert.equal(unreadable.permission, 'unknown');
  assert.equal(unreadable.authorizationStatus, 'noBundleIdentifier');
  assert.equal(parseNativePermissionOutput('').permission, 'unknown');

  // 既有文案口径：notDetermined 展示「通知：未授权」，真正读不到才展示「无法确认通知权限」
  const notDetDesc = describeNotificationPermission('notDetermined');
  assert.equal(notDetDesc.state, 'denied');
  assert.equal(notDetDesc.label, '通知：未授权');
  assert.equal(notDetDesc.actionLabel, '打开系统通知设置');
  assert.equal(describeNotificationPermission('unknown').label, '无法确认通知权限');

  // 主进程集成：native-probe 返回 notDetermined 时界面为 denied（未授权）而非 unknown，
  // 且不因未决定误抑制首次通知投递，同时 show 回调也不误标为 granted；真正 denied 仍抑制。
  const dir = makeTempDir('nomoto-notify-notdet-');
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

  const fake = createFakeElectron({ userDataDir: dir });
  let nextProbe = {
    permission: 'denied',
    authorizationStatus: 'notDetermined',
    alertSetting: 'notSupported',
    soundSetting: 'notSupported',
    source: 'native-probe',
  };
  const app = createDesktopApp({
    bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    checkNotificationPermission: () => nextProbe,
    dataDir: dir,
  });
  await app.start();

  assert.equal(app.getStateSnapshot().notificationPermission, 'denied');
  assert.equal(app.notifier.getNotificationPermissionDetail().authorizationStatus, 'notDetermined');
  const trayNotDet = fake.getTray().menu.template;
  assert.ok(trayNotDet.some(item => item.label?.includes('通知：未授权')), 'notDetermined 时菜单栏应提示未授权以引导首次开启');
  assert.ok(!trayNotDet.some(item => item.label?.includes('无法确认通知权限')), 'notDetermined 不得再显示无法确认通知权限');

  // notDetermined 下普通待办通知仍可派发以触发系统首次通知注册，且 show 回调不误判为 granted
  server.setState({
    cards: [{ id: 1, state: 'open', title: '首次待办提醒', project: 'demo', createdAt: '2026-12-13T01:00:00Z' }],
    nodeEvents: [],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1, 'notDetermined 下首次待办通知不应被静默抑制');
  fake.notifications[0].emit('show');
  assert.equal(app.getStateSnapshot().notificationPermission, 'denied', 'show 回调不得在 notDetermined 时误改为 granted');

  // 切换为系统明确拒绝（denied）后，普通通知应被抑制
  nextProbe = {
    permission: 'denied',
    authorizationStatus: 'denied',
    alertSetting: 'disabled',
    soundSetting: 'disabled',
    source: 'native-probe',
  };
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'denied');
  assert.equal(app.notifier.getNotificationPermissionDetail().authorizationStatus, 'denied');
  server.setState({
    cards: [
      { id: 1, state: 'open', title: '首次待办提醒', project: 'demo', createdAt: '2026-12-13T01:00:00Z' },
      { id: 2, state: 'open', title: '拒绝后新增待办', project: 'demo', createdAt: '2026-12-13T01:01:00Z' },
    ],
    nodeEvents: [],
  });
  await app.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1, '明确 denied 后普通通知应继续抑制');

  // 系统开启后探针返回 authorized → granted
  nextProbe = {
    permission: 'granted',
    authorizationStatus: 'authorized',
    alertSetting: 'enabled',
    soundSetting: 'enabled',
    source: 'native-probe',
  };
  await app.notifier.refreshNotificationPermission();
  assert.equal(app.getStateSnapshot().notificationPermission, 'granted');
  assert.ok(fake.getTray().menu.template.some(item => item.label?.includes('通知：已授权')));
  await app.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 2, '恢复授权后补发此前未能投递的待办');
  fake.notifications[1].emit('failed', null, 'delivery failed');
  assert.equal(app.getStateSnapshot().notificationPermission, 'granted', '投递错误不等于权限被拒');
  await app.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 3, '系统报告投递失败后允许恢复再试');
});

test('首次待办汇总未发出后恢复授权会补发', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer();
  t.after(() => server.close());
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({ bindCode: server.createBinding().qrPayload, deviceName: 'Mac' });
  server.setState({ cards: [{ id: 1, state: 'open', title: '待办', createdAt: '2026-12-13T01:00:00Z' }] });
  const fake = createFakeElectron({ userDataDir: dir });
  const notifier = createDesktopNotificationCenter({ bindingStore, tabManager: createTabManager({ bindingStore, electron: fake.electron }), electron: fake.electron, pollIntervalMs: 0, checkNotificationPermission: () => 'denied' });
  await notifier.refreshNotificationPermission();
  await notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 0);
  notifier.setNotificationPermission('granted');
  await notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1);
  assert.match(fake.notifications[0].options.title, /汇总/);
  fake.notifications[0].emit('failed', null, 'delivery failed');
  notifier.setNotificationPermission('granted');
  await notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 2, '系统报告汇总投递失败后可重试');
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
  await notifier.pollConsole(con.id);
  assert.equal(server.unchangedStateResponses(), 1);
  assert.equal(fake.notifications.length, 1);

  // 1) 仅 /api/mobile/api/state 超时失败（sessions 仍 200）：绝不能把角标清零！
  server.setFailEndpoints(['/api/mobile/api/state']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3, 'state 轮询失败时必须保留上次角标 3 不归零');

  // 2) 仅 /api/mobile/api/source-audits 503：同样保留上次角标
  server.setFailEndpoints(['/api/mobile/api/source-audits']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3, 'source-audits 失败时必须保留上次角标不归零');

  // 3) 业务刷新失败时，独立探活成功，不打掉连接和角标。
  server.setFailEndpoints(['/api/mobile/api/state', '/api/mobile/api/sessions']);
  await notifier.pollConsole(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).status, 'online');
  assert.equal(tabManager.getConsoleHealth(con.id).unreadCount, 3);

  server.setFailEndpoints(['/api/mobile/api/state', '/api/mobile/api/sessions', '/api/mobile/session']);
  await notifier.pollHealth(con.id);
  await notifier.pollHealth(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).status, 'online');
  await notifier.pollHealth(con.id);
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
  await notifier.pollHealth(con.id);
  assert.equal(tabManager.getConsoleHealth(con.id).status, 'online');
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

test('#1068 路由校验、启动汇总直达权限会话与页面监听后挂载不丢失路由', async () => {
  // 1) 各类有效路由（对齐手机端 todos / session / node-delivery / dag）校验与 targetUrl 收敛
  const todoNorm = normalizeDesktopNotificationRoute(
    { route: { page: 'todos', cardId: 312 }, targetUrl: 'https://console.example/#cards' },
    { consoleOrigin: 'https://console.example' },
  );
  assert.equal(todoNorm.ok, true);
  assert.equal(todoNorm.route.view, 'cards');
  assert.equal(todoNorm.route.cardId, '312');
  assert.equal(todoNorm.targetUrl, 'https://console.example/#cards');

  const dagNorm = normalizeDesktopNotificationRoute(
    { route: { page: 'dag', runId: 'dagrun-1', nodeId: 'n1' }, targetUrl: 'javascript:alert(1)' },
    { consoleOrigin: 'https://console.example' },
  );
  assert.equal(dagNorm.ok, true);
  assert.equal(dagNorm.route.page, 'node-delivery');
  assert.equal(dagNorm.route.view, 'overview');
  assert.equal(dagNorm.route.runId, 'dagrun-1');
  assert.equal(dagNorm.route.nodeId, 'n1');
  assert.equal(dagNorm.targetUrl, 'https://console.example/#overview', '非法/跨站 targetUrl 必须收敛到同源安全锚点');

  // 2) 无效路由必须明确拒绝并给出可读提示，不注入错误目标
  for (const invalid of [
    null,
    {},
    { route: { page: 'unknown-page' } },
    { route: { page: 'session', permissionId: 'perm-1' } },
    { route: { page: 'node-delivery', nodeId: 'node-only' } },
  ]) {
    const res = normalizeDesktopNotificationRoute(invalid, { consoleOrigin: 'https://console.example' });
    assert.equal(res.ok, false, `无效路由 ${JSON.stringify(invalid)} 必须被拒绝`);
    assert.equal(res.code, 'INVALID_ROUTE');
    assert.match(res.message, /失效|不支持/);
  }

  // 3) 启动汇总：仅有待允许操作（无待办卡/设计确认）时应直达对应会话而非空待办页
  const permSummary = buildStartupPendingSummaryDescriptor({
    consoleInfo: { id: 'con_0123456789abcdef', name: '主力控制台', origin: 'https://console.example' },
    pendingCards: [],
    pendingDesignConfirms: 0,
    pendingPermCount: 1,
    pendingPermTarget: { sessionId: 'sess-perm-1', sessionType: 'design', permissionId: 'perm-9' },
  });
  assert.equal(permSummary.consoleId, 'con_0123456789abcdef');
  assert.equal(permSummary.route.page, 'session');
  assert.equal(permSummary.route.view, 'sessions');
  assert.equal(permSummary.route.sessionId, 'sess-perm-1');
  assert.equal(permSummary.route.sessionType, 'design');
  assert.equal(permSummary.route.permissionId, 'perm-9');
  assert.equal(permSummary.targetUrl, 'https://console.example/#sessions');

  // 4) 页面监听在注入之后才挂上：DOMContentLoaded / load 后补发一次且不重复派发
  const runScriptInStub = (script, { initialReadyState = 'complete', attachBeforeRun = false } = {}) => {
    const docListeners = new Map();
    const winListeners = new Map();
    const received = [];
    const add = (map, type, fn, opts) => {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push({ fn, once: Boolean(opts?.once) });
    };
    const emit = (map, type, event) => {
      const list = [...(map.get(type) || [])];
      for (const entry of list) {
        if (entry.once) {
          const rest = (map.get(type) || []).filter(item => item !== entry);
          map.set(type, rest);
        }
        entry.fn(event);
      }
    };
    const doc = {
      readyState: initialReadyState,
      addEventListener: (type, fn, opts) => add(docListeners, type, fn, opts),
    };
    const win = {
      __nomotoPendingNotificationRoute: null,
      addEventListener: (type, fn, opts) => add(winListeners, type, fn, opts),
      dispatchEvent: event => emit(winListeners, event.type, event),
    };
    const attachListener = ({ clearPending = true } = {}) => {
      win.addEventListener('nomoto:notification-click', ev => {
        if (clearPending) win.__nomotoPendingNotificationRoute = null;
        received.push(ev.detail);
      });
    };
    if (attachBeforeRun) attachListener();
    const fn = new Function('window', 'document', 'CustomEvent', script);
    fn(win, doc, class FakeCustomEvent { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } });
    return {
      win,
      doc,
      received,
      attachListener,
      fireDomReady: () => { doc.readyState = 'interactive'; emit(docListeners, 'DOMContentLoaded', { type: 'DOMContentLoaded' }); },
      fireLoad: () => { doc.readyState = 'complete'; emit(winListeners, 'load', { type: 'load' }); },
    };
  };

  const payload = { consoleId: 'con_0123456789abcdef', route: { page: 'session', view: 'sessions', sessionId: 'sess-late' }, targetUrl: '#sessions' };
  const script = buildNotificationRouteScript(payload);

  // 4a) 注入时页面已就绪且监听已挂载：立即可路由且仅一次
  const readyCase = runScriptInStub(script, { initialReadyState: 'complete', attachBeforeRun: true });
  assert.equal(readyCase.received.length, 1);
  assert.equal(readyCase.received[0].route.sessionId, 'sess-late');

  // 4b) 注入时页面仍在 loading，监听在 DOMContentLoaded 时才挂上（仅监听事件未读 pending）：load 后补发且仅一次
  const lateEventOnly = runScriptInStub(script, { initialReadyState: 'loading', attachBeforeRun: false });
  assert.equal(lateEventOnly.received.length, 0);
  assert.equal(lateEventOnly.win.__nomotoPendingNotificationRoute.route.sessionId, 'sess-late');
  lateEventOnly.attachListener({ clearPending: true });
  lateEventOnly.fireDomReady();
  lateEventOnly.fireLoad();
  assert.equal(lateEventOnly.received.length, 1, '页面监听在注入之后挂上时应补发一次且不重复');

  // 4c) 注入时页面在 loading，notify-banner 挂上时主动消费了 __nomotoPendingNotificationRoute：后续 load 不得重复派发
  const bannerConsumed = runScriptInStub(script, { initialReadyState: 'loading', attachBeforeRun: false });
  bannerConsumed.win.__nomotoRouteNotification = ({ view, route }) => {
    bannerConsumed.received.push({ view, route });
    return { view, located: true, fallback: false };
  };
  bannerConsumed.win.addEventListener('nomoto:notification-click', ev => {
    routeFromNotificationClick(bannerConsumed.win, ev.detail);
  });
  if (bannerConsumed.win.__nomotoPendingNotificationRoute) {
    const pending = bannerConsumed.win.__nomotoPendingNotificationRoute;
    bannerConsumed.win.__nomotoPendingNotificationRoute = null;
    routeFromNotificationClick(bannerConsumed.win, pending);
  }
  bannerConsumed.fireDomReady();
  bannerConsumed.fireLoad();
  assert.equal(bannerConsumed.received.length, 1, '已被 notify-banner 主动消费的 pendingRoute 在 load 后不得重复派发');
  assert.equal(bannerConsumed.received[0].view, 'sessions');
  assert.equal(bannerConsumed.received[0].route.sessionId, 'sess-late');
});

test('#1068 通知实例强引用防 GC 回收：close 不丢点击监听，failed/unbind/quit 正确释放', async t => {
  const dir = makeTempDir('nomoto-notify-retain-');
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

  // 不在测试数组强引用 Notification，仅通过 WeakRef + lastListeners 验证主进程确实强持有活跃通知实例。
  const weakRefs = [];
  const lastEmitters = [];
  const fake = createFakeElectron({ userDataDir: dir });
  class EphemeralNotification {
    static isSupported() { return true; }
    constructor(options = {}) {
      this.options = options;
      const listeners = new Map();
      this.on = (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, []);
        listeners.get(event).push(fn);
      };
      this.show = () => {};
      weakRefs.push(new WeakRef(this));
      lastEmitters.push((event, ...args) => {
        for (const fn of listeners.get(event) || []) fn(...args);
      });
    }
  }
  fake.electron.Notification = EphemeralNotification;

  const routed = [];
  const tabManager = {
    ...createTabManager({ bindingStore, electron: fake.electron }),
    dispatchNotificationRoute: async (consoleId, payload) => {
      routed.push({ consoleId, payload });
      return true;
    },
  };
  const notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron: fake.electron,
    pollIntervalMs: 0,
    checkNotificationPermission: () => 'granted',
    logDir: dir,
  });
  await notifier.refreshNotificationPermission();
  await notifier.pollConsole(con.id); // 首轮种子

  server.setState({
    cards: [{ id: 901, state: 'open', title: '通知中心待点击事项', project: 'demo', createdAt: '2026-12-15T01:00:00Z' }],
    nodeEvents: [],
  });
  await notifier.pollConsole(con.id);
  assert.equal(notifier.getActiveNotificationCount(), 1, '已发出的系统通知必须被主进程强持有以防 GC 回收 click 回调');
  assert.ok(weakRefs[0].deref(), '通知实例应保持存活');

  // 模拟 macOS 横幅自动收进通知中心触发 close：仍应保留在活跃集合中并可响应点击
  lastEmitters[0]('close');
  assert.equal(notifier.getActiveNotificationCount(), 1, 'close 后横幅可能仍在 macOS 通知中心，不得提前释放引用');
  lastEmitters[0]('click');
  assert.equal(routed.length, 1);
  assert.equal(routed[0].consoleId, con.id);
  assert.equal(routed[0].payload.route.cardId, '901');

  // 投递失败（failed）释放引用且保留 #1029 重试能力
  server.setState({
    cards: [
      { id: 901, state: 'open', title: '通知中心待点击事项', project: 'demo', createdAt: '2026-12-15T01:00:00Z' },
      { id: 902, state: 'open', title: '投递失败后重试事项', project: 'demo', createdAt: '2026-12-15T01:01:00Z' },
    ],
    nodeEvents: [],
  });
  await notifier.pollConsole(con.id);
  assert.equal(notifier.getActiveNotificationCount(), 2);
  assert.equal(notifier.getUnreadNotification(`todo:${con.id}:902`)?.count, 1);
  lastEmitters[1]('failed', null, 'delivery-failed');
  assert.equal(notifier.getActiveNotificationCount(), 1, 'failed 后必须释放该失败通知实例引用');
  // #1029 补发系统通知时，不得将同一待办的菜单栏未读计数重复 +1
  await notifier.pollConsole(con.id);
  assert.equal(notifier.getActiveNotificationCount(), 2, 'failed 释放记账后下一轮应补发系统通知');
  assert.equal(notifier.getUnreadNotification(`todo:${con.id}:902`)?.count, 1, '系统通知补发不得重复累加菜单栏未读计数');

  // 退出清理释放全部活跃通知引用
  notifier.stopAllForQuit();
  assert.equal(notifier.getActiveNotificationCount(), 0, '退出时必须释放全部活跃通知引用');
});
