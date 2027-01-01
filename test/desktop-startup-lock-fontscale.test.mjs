import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createBindingStore, FONT_SCALE_OPTIONS } from '../desktop/src/binding-store.mjs';
import { createDesktopApp, readDesktopVersion } from '../desktop/src/main.mjs';

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`),
  decryptString: buf => {
    const s = Buffer.from(buf).toString('utf8');
    return Buffer.from(s.slice(4), 'base64').toString('utf8');
  },
};

function makeFakeElectron() {
  const handlers = new Map();
  const views = [];
  const partitions = new Map();
  const ensurePartition = name => {
    if (!partitions.has(name)) {
      partitions.set(name, { protocol: { handle() {} }, clearStorageData: async () => {}, clearCache: async () => {} });
    }
    return partitions.get(name);
  };
  class FakeView {
    constructor(opts = {}) {
      this.options = opts;
      const listeners = new Map();
      this.webContents = {
        sent: [],
        session: ensurePartition(opts?.webPreferences?.partition || '').protocol ? {
          protocol: { handle() {} },
        } : null,
        zoomFactors: [],
        setZoomFactor(f) { this.zoomFactors.push(f); },
        loadURL: async () => {},
        executeJavaScript: async () => ({}),
        on(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, []); listeners.get(ev).push(fn); },
        emit(ev, ...args) { for (const fn of listeners.get(ev) || []) fn(...args); },
        setWindowOpenHandler: () => {},
        isDestroyed: () => false,
        isLoading: () => false,
        isLoadingMainFrame: () => false,
        focus() {},
        send(ch, data) { this.sent.push({ ch, data }); },
        destroy() {},
      };
      this.setBounds = () => {};
      this.setVisible = () => {};
      views.push(this);
    }
  }
  class FakeWindow {
    constructor() {
      this.sent = [];
      this.zoomFactors = [];
      this.listeners = new Map();
      this.contentView = { addChildView() {}, removeChildView() {} };
      this.webContents = {
        send: (ch, data) => this.sent.push({ ch, data }),
        setZoomFactor: f => this.zoomFactors.push(f),
        on() {}, isDestroyed: () => false, executeJavaScript: async () => ({}),
      };
    }
    on(ev, fn) { this.listeners.set(ev, fn); }
    show() {} hide() {} focus() {} moveTop() {} restore() {}
    isMinimized() { return false; } isVisible() { return true; } isFocused() { return true; } isDestroyed() { return false; }
    getContentBounds() { return { x: 0, y: 0, width: 1360, height: 860 }; }
    loadFile() {}
  }
  class FakeTray {
    setTitle() {} setToolTip() {} setContextMenu() {} on() {} destroy() {}
  }
  class FakeNotification { static isSupported() { return false; } on() {} show() {} }
  let applicationMenu = null;
  const electron = {
    BrowserWindow: FakeWindow,
    WebContentsView: FakeView,
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: {
      buildFromTemplate: t => ({ template: t }),
      setApplicationMenu: menu => { applicationMenu = menu; },
    },
    nativeImage: { createFromPath: p => ({ path: p, isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    session: { fromPartition: ensurePartition },
    shell: { openExternal: async () => {} },
    app: { on() {}, setLoginItemSettings() {}, getLoginItemSettings: () => ({}) },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
  };
  return { electron, handlers, views, getApplicationMenu: () => applicationMenu };
}

async function bootApp(dir, { authenticate = async () => true, beforeStart = null } = {}) {
  const bindingStore = createBindingStore({ dir, safeStorage });
  await bindingStore.load();
  const fake = makeFakeElectron();
  const app = createDesktopApp({
    bindingStore, electron: fake.electron, authenticate, pollIntervalMs: 0,
    checkNotificationPermission: async () => ({ state: 'granted' }),
  });
  if (beforeStart) beforeStart(app, bindingStore);
  await app.start();
  const call = (channel, payload) => fake.handlers.get(channel)({ sender: app.mainWindow.webContents }, payload);
  return { app, bindingStore, fake, call };
}

test('Mac bindingStore 持久化启动锁开关、版本提示记录与五档字号，默认关锁默认 100%', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-lock-font-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const s1 = createBindingStore({ dir, safeStorage });
  await s1.load();
  assert.deepEqual(s1.getSettings(), {
    defaultDeviceName: '我的 MacBook Pro', launchAtLogin: false,
    startupLockEnabled: false, startupLockPromptedVersion: '', fontScale: 1, language: 'zh',
  });
  s1.setSettings({ startupLockEnabled: true, startupLockPromptedVersion: '2.4.2', fontScale: 1.35 });
  s1.setSettings({ fontScale: 1.5 });
  assert.equal(s1.getSettings().fontScale, 1.35, '非法档位回退不变');
  const s2 = createBindingStore({ dir, safeStorage });
  await s2.load();
  assert.equal(s2.getSettings().startupLockEnabled, true);
  assert.equal(s2.getSettings().startupLockPromptedVersion, '2.4.2');
  assert.equal(s2.getSettings().fontScale, 1.35);
  assert.deepEqual([...FONT_SCALE_OPTIONS], [0.95, 1, 1.15, 1.25, 1.35]);
});

test('Mac 首屏引导：未开启且当前版本未提示先弹 startup-guide，暂不开启后同版本直进、版本更新再弹', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-guide-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await bootApp(dir);
  assert.equal(first.app.getStateSnapshot().uiMode, 'startup-guide');
  const skipRes = await first.call('desktop:set-local-prefs', { startupLockSkip: true });
  assert.equal(skipRes.ok, true);
  assert.equal(first.app.getStateSnapshot().uiMode, 'bind-first');
  assert.equal(first.bindingStore.getSettings().startupLockEnabled, false);
  first.app.quit();

  const second = await bootApp(dir);
  assert.equal(second.app.getStateSnapshot().uiMode, 'bind-first', '同版本不再弹引导');
  second.app.quit();

  // 已提示旧版本号时（模拟升级）再次进入引导
  const s = createBindingStore({ dir, safeStorage });
  await s.load();
  s.setSettings({ startupLockPromptedVersion: '0.0.1' });
  const third = await bootApp(dir);
  assert.equal(third.app.getStateSnapshot().uiMode, 'startup-guide', '版本更新后再次提醒');
  assert.ok(readDesktopVersion() !== '0.0.1');
  third.app.quit();
});

test('Mac 开启需当场系统验证，取消/失败不开锁；开启后冷启动纯锁屏且不可绕过，解锁后可关闭并持久化', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-lock-flow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let authOk = false;
  const first = await bootApp(dir, { authenticate: async () => authOk });
  const failed = await first.call('desktop:set-local-prefs', { startupLockEnabled: true });
  assert.equal(failed.ok, false);
  assert.match(failed.error, /未完成验证，启动锁未开启/);
  assert.equal(first.bindingStore.getSettings().startupLockEnabled, false);
  assert.equal(first.app.getStateSnapshot().uiMode, 'startup-guide', '失败后仍留在引导页，暂不开启仍可用');

  authOk = true;
  const enabled = await first.call('desktop:set-local-prefs', { startupLockEnabled: true });
  assert.equal(enabled.ok, true);
  assert.equal(first.bindingStore.getSettings().startupLockEnabled, true);
  assert.equal(first.app.getStateSnapshot().uiMode, 'bind-first', '开启成功后直接进入主流程不再重复锁屏');
  first.app.quit();

  const cold = await bootApp(dir, { authenticate: async () => false });
  assert.equal(cold.app.getStateSnapshot().uiMode, 'locked', '开启后冷启动进锁屏');
  assert.throws(() => cold.app.tabManager.openTab('con_missing'), /解锁|未绑定/);
  await assert.rejects(async () => cold.call('desktop:set-local-prefs', { startupLockEnabled: false }), /解锁/, '锁屏状态禁止通过 IPC 关锁');
  assert.equal((await cold.call('desktop:set-language', 'en')).ok, true);
  assert.equal(cold.bindingStore.getSettings().language, 'en');
  assert.equal(cold.app.getStateSnapshot().uiMode, 'locked');
  assert.equal((await cold.call('desktop:set-language', { startupLockEnabled: false })).ok, false);
  assert.throws(() => cold.fake.handlers.get('desktop:set-language')({ sender: {} }, 'zh'), /仅桌面壳/);
  assert.equal(cold.bindingStore.getSettings().startupLockEnabled, true);
  assert.equal((await cold.call('desktop:get-state')).uiMode, 'locked');
  assert.equal(await cold.app.unlock(), false, '验证取消仍留在锁屏');
  assert.equal(cold.app.getStateSnapshot().uiMode, 'locked');
  cold.app.quit();

  const cold2 = await bootApp(dir, { authenticate: async () => true });
  assert.equal(cold2.app.getStateSnapshot().uiMode, 'locked');
  assert.equal(await cold2.app.unlock(), true);
  assert.equal(cold2.app.getStateSnapshot().uiMode, 'bind-first');
  const off = await cold2.call('desktop:set-local-prefs', { startupLockEnabled: false });
  assert.equal(off.ok, true);
  cold2.app.quit();

  const afterOff = await bootApp(dir, { authenticate: async () => false });
  assert.equal(afterOff.app.getStateSnapshot().uiMode, 'bind-first', '关闭后同版本冷启动直进不弹锁屏也不弹引导');
  afterOff.app.quit();
});

test('Mac 五档字号应用到主窗口与所有控制台 WebContentsView，新开标签同步且重启保留', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-zoom-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await bootApp(dir);
  await first.call('desktop:set-local-prefs', { startupLockSkip: true });
  first.bindingStore.isBound = () => true;
  first.bindingStore.getConsole = id => ({ id, origin: 'http://127.0.0.1:50761', partition: `persist:console-${id}`, name: id });
  first.bindingStore.getDeviceToken = () => 'tok';
  first.app.tabManager.openTab('conA');
  first.app.tabManager.openTab('conB');

  const fontRes = await first.call('desktop:set-local-prefs', { fontScale: 1.25 });
  assert.equal(fontRes.ok, true);
  assert.equal(first.app.mainWindow.zoomFactors.at(-1), 1.25);
  assert.equal(first.fake.views[0].webContents.zoomFactors.at(-1), 1.25);
  assert.equal(first.fake.views[1].webContents.zoomFactors.at(-1), 1.25);

  const langRes = await first.call('desktop:set-local-prefs', { language: 'en' });
  assert.equal(langRes.ok, true);
  for (const view of first.fake.views) {
    assert.ok(view.webContents.sent.some(event => event.ch === 'desktop:language' && event.data === 'en'));
  }

  const font2 = await first.call('desktop:set-local-prefs', { fontScale: 1.35 });
  assert.equal(font2.ok, true);
  assert.equal(first.fake.views[0].webContents.zoomFactors.at(-1), 1.35);
  first.app.tabManager.openTab('conC');
  assert.equal(first.fake.views[2].webContents.zoomFactors.at(-1), 1.35, '新开标签立即沿用已选倍率');
  first.fake.views[2].webContents.sent.length = 0;
  first.fake.views[2].webContents.emit('did-finish-load');
  assert.ok(first.fake.views[2].webContents.sent.some(event => event.ch === 'desktop:language' && event.data === 'en'));
  first.app.quit();

  const store = createBindingStore({ dir, safeStorage });
  await store.load();
  assert.equal(store.getSettings().fontScale, 1.35, '字号重启后持久保留');
  assert.equal(store.getSettings().language, 'en', '语言重启后持久保留');
});

test('Mac 壳 HTML 包含启动锁首屏、管理卡片五档选项', () => {
  const shellHtml = readFileSync(new URL('../desktop/src/shell.html', import.meta.url), 'utf8');
  assert.match(shellHtml, /id="view-startup-guide"/);
  assert.match(shellHtml, /开启启动锁（需验证一次）/);
  assert.match(shellHtml, /暂不开启，直接进入主界面/);
  assert.match(shellHtml, /id="chk-startup-lock"/);
  assert.match(shellHtml, /id="sel-font-scale"/);
  for (const v of ['0.95', '1', '1.15', '1.25', '1.35']) assert.ok(shellHtml.includes(`value="${v}"`), `缺档位 ${v}`);
});

test('Mac 启动锁关闭/暂不开启（默认路径）恢复绑定标签、启动通知轮询且应用菜单可进管理视图', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mac-lock-off-session-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seedBoundConsole = (app, store) => {
    store.listConsoles = () => [{ id: 'con-bound-1', name: '主力控制台', origin: 'http://127.0.0.1:50761' }];
    store.getConsole = id => (id === 'con-bound-1' ? { id: 'con-bound-1', name: '主力控制台', origin: 'http://127.0.0.1:50761', partition: 'persist:con-bound-1' } : null);
    store.isBound = id => id === 'con-bound-1';
    store.hasAnyBinding = () => true;
    store.getDeviceToken = () => 'tok-bound-1';
    const origStart = app.notifier.start.bind(app.notifier);
    const counter = { starts: 0 };
    app.notifier.start = () => { counter.starts += 1; origStart(); };
    app.__notifierStarts = counter;
  };

  // 首次安装（未提示版本 + 默认关锁）：先进引导页，不提前开标签；点暂不开启后恢复主界面与通知。
  const first = await bootApp(dir, { beforeStart: seedBoundConsole });
  assert.equal(first.app.getStateSnapshot().uiMode, 'startup-guide');
  assert.equal(first.app.tabManager.listTabs().length, 0);
  assert.equal(first.app.__notifierStarts.starts, 0);

  await first.call('desktop:set-local-prefs', { startupLockSkip: true });
  const afterSkip = first.app.getStateSnapshot();
  assert.equal(afterSkip.uiMode, 'tabs', '暂不开启后直接进入已绑定控制台标签页');
  assert.equal(afterSkip.activeConsoleId, 'con-bound-1');
  assert.equal(afterSkip.tabs.length, 1);
  assert.equal(first.app.__notifierStarts.starts, 1, '暂不开启后启动通知轮询');

  // 幂等：重复触发不重复 openTab / 不重复 notifier.start。
  await first.call('desktop:set-local-prefs', { startupLockSkip: true });
  assert.equal(first.app.tabManager.listTabs().length, 1);
  assert.equal(first.app.__notifierStarts.starts, 1);

  // 应用菜单「管理与绑定控制台」在关锁状态下可进入管理视图。
  const menu = first.fake.getApplicationMenu();
  assert.ok(menu, '已安装应用菜单');
  const nomotoMenu = menu.template.find(item => item.label === 'NoMoTo');
  const manageItem = nomotoMenu.submenu.find(item => item.label === '管理与绑定控制台');
  first.app.tabManager.openTab('con-bound-1');
  manageItem.click();
  assert.equal(first.app.getStateSnapshot().uiMode, 'manage', '关锁状态点击应用菜单进入管理视图');
  first.app.quit();

  // 同版本再次冷启动（关锁且已提示过当前版本）：start() 直接恢复标签并启动通知轮询。
  const second = await bootApp(dir, { beforeStart: seedBoundConsole });
  assert.equal(second.app.getStateSnapshot().uiMode, 'tabs');
  assert.equal(second.app.getStateSnapshot().activeConsoleId, 'con-bound-1');
  assert.equal(second.app.tabManager.listTabs().length, 1);
  assert.equal(second.app.__notifierStarts.starts, 1);
  second.app.quit();
});
