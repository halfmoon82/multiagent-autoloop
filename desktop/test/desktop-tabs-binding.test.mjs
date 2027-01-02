// Mac 桌面客户端自动化测试（RED -> GREEN）：
// 覆盖未绑定门禁、双控制台真实绑定、safeStorage/Keychain 令牌隔离、多标签保活与分区隔离、
// 关闭标签 vs 解绑、单台断线隔离、五类长文通知在三态下的送达与点击路由、关窗常驻与 Cmd+Q 停推、
// 权限关闭可恢复提示、官方原图标解析与设计基线 verifier 核验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createDeviceStore } from '../../src/device-auth.mjs';
import { createDeviceView, desktopDevicePath } from '../src/device-view.mjs';
import { loadDesignManifest } from '../../src/design-baseline.mjs';
import {
  createBindingStore,
  normalizeConsoleOrigin,
  parseBindCode,
  partitionForConsole,
} from '../src/binding-store.mjs';
import {
  buildDesktopNotificationsFromPoll,
  createDesktopApp,
  createDesktopNotificationCenter,
  createTabManager,
  deriveNodeEventsFromDagRuns,
  resolveDesktopRouteLabel,
  resolveOfficialIcons,
  shouldAutoStartElectronMain,
} from '../src/main.mjs';
import { createPreloadApi, isShellLocation, wireShellVpnUi } from '../src/preload.mjs';
import {
  createShellController,
  decodeQrFromTextList,
  isValidBindCodeText,
} from '../src/shell.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

for (const prefix of ['first', 'multi']) {
  test(`${prefix} 连接方式标签切换与连接本机保留设备名称和控制台别名`, async () => {
    const makeTab = selected => {
      const attrs = new Map([['aria-selected', selected ? 'true' : 'false']]);
      const listeners = new Map();
      const classes = new Set(selected ? ['primary'] : []);
      return {
        setAttribute: (k, v) => attrs.set(k, String(v)),
        getAttribute: k => attrs.get(k) || null,
        classList: {
          toggle: (cls, force) => {
            if (force) classes.add(cls);
            else classes.delete(cls);
          },
          contains: cls => classes.has(cls),
        },
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        click: () => listeners.get('click')?.(),
      };
    };
    const connectListeners = new Map();
    const elements = new Map([
      [`${prefix}-tab-wifi`, makeTab(false)],
      [`${prefix}-tab-remote`, makeTab(false)],
      [`${prefix}-tab-local`, makeTab(true)],
      [`${prefix}-panel-wifi`, { hidden: true }],
      [`${prefix}-bind-form`, { hidden: true, addEventListener() {} }],
      [`${prefix}-panel-local`, { hidden: false }],
      [`${prefix}-connect-local`, { addEventListener: (ev, fn) => connectListeners.set(ev, fn) }],
      [`${prefix}-fallback-origin`, { value: ' http://127.0.0.1:50761 ' }],
      [`${prefix}-device-name`, { value: ' Office Mac ' }],
      [`${prefix}-console-name`, { value: ' Office Console ' }],
      [`${prefix}-bind-status`, { textContent: '', classList: { toggle() {} } }],
    ]);
    const calls = [];
    wireShellVpnUi({
      doc: { getElementById: id => elements.get(id) || null },
      api: {
        onStateChange() {},
        bindLocalConsole: async payload => { calls.push(payload); },
      },
    });

    elements.get(`${prefix}-tab-wifi`).click();
    assert.equal(elements.get(`${prefix}-panel-wifi`).hidden, false);
    assert.equal(elements.get(`${prefix}-bind-form`).hidden, true);
    assert.equal(elements.get(`${prefix}-panel-local`).hidden, true);
    assert.equal(elements.get(`${prefix}-tab-wifi`).getAttribute('aria-selected'), 'true');

    elements.get(`${prefix}-tab-remote`).click();
    assert.equal(elements.get(`${prefix}-panel-wifi`).hidden, true);
    assert.equal(elements.get(`${prefix}-bind-form`).hidden, false);
    assert.equal(elements.get(`${prefix}-panel-local`).hidden, true);

    elements.get(`${prefix}-tab-local`).click();
    assert.equal(elements.get(`${prefix}-panel-local`).hidden, false);

    await connectListeners.get('click')();
    assert.deepEqual(calls, [{
      origin: 'http://127.0.0.1:50761',
      deviceName: 'Office Mac',
      consoleName: 'Office Console',
    }]);
    assert.equal(elements.get(`${prefix}-bind-status`).textContent, '本机控制台已连接');
  });
}

test('preload binding status follows the shell language and preserves upstream errors', async () => {
  const handlers = new Map();
  const languageHandlers = [];
  const status = { textContent: '', classList: { toggle() {} } };
  const doc = { documentElement: { lang: 'en' }, defaultView: { addEventListener: (name, fn) => { if (name === 'console-langchange') languageHandlers.push(fn); } }, getElementById: id => nodes.get(id) || null };
  const nodes = new Map([
    ['first-connect-local', { addEventListener: (name, fn) => handlers.set(name, fn) }],
    ['first-bind-status', status],
  ]);
  let reject = false;
  wireShellVpnUi({
    doc,
    api: { onStateChange() {}, bindLocalConsole: async () => { if (reject) throw new Error('用户错误'); } },
  });
  await handlers.get('click')();
  assert.match(status.textContent, /Local console connected/i);
  doc.documentElement.lang = 'zh-CN';
  for (const handler of languageHandlers) handler();
  assert.equal(status.textContent, '本机控制台已连接');
  doc.documentElement.lang = 'en';
  reject = true;
  await handlers.get('click')();
  assert.equal(status.textContent, '用户错误');
});

test('preload route badge translates on state and language changes', () => {
  let updateState;
  const events = [];
  const badge = { hidden: true, textContent: '', dataset: {} };
  const doc = { documentElement: { lang: 'en' }, defaultView: { addEventListener: (name, fn) => { if (name === 'console-langchange') events.push(fn); } }, getElementById: id => id === 'active-route-badge' ? badge : null };
  wireShellVpnUi({ doc, api: { onStateChange: fn => { updateState = fn; } } });
  updateState({ uiMode: 'tabs', tabs: [{ active: true, routeLabel: '点对点直连' }] });
  assert.equal(badge.textContent, 'Peer-to-peer');
  doc.documentElement.lang = 'zh-CN';
  for (const event of events) event();
  assert.equal(badge.textContent, '点对点直连');
});

test('Mac mission PUT maps only the exact session mission route', () => {
  assert.equal(desktopDevicePath('PUT', '/api/scheduling-sessions/session-1/mission'), '/api/mobile/sessions/session-1/mission');
  for (const [method, pathname] of [
    ['POST', '/api/scheduling-sessions/session-1/mission'],
    ['PATCH', '/api/scheduling-sessions/session-1/mission'],
    ['DELETE', '/api/scheduling-sessions/session-1/mission'],
    ['PUT', '/api/scheduling-sessions//mission'],
    ['PUT', '/api/scheduling-sessions/session-1/extra/mission'],
    ['PUT', '/api/scheduling-sessions/session-1/mission/extra'],
  ]) {
    assert.equal(desktopDevicePath(method, pathname), null, `${method} ${pathname}`);
  }
});

test('source audit proxy explains uncertain starts after non-JSON, invalid JSON, or a broken stream', async t => {
  const message = '控制台响应超时，体检可能已在后台开始，请在列表里查看';
  for (const [name, fetchImpl] of [
    ['non-JSON', async () => new Response('<html>timeout</html>', { status: 502, headers: { 'content-type': 'text/html' } })],
    ['invalid JSON', async () => new Response('{', { headers: { 'content-type': 'application/json' } })],
    ['connection closed', async () => { throw new TypeError('stream closed'); }],
    ['body stream closed', async () => new Response(new ReadableStream({ start(controller) { controller.error(new Error('stream closed')); } }), { headers: { 'content-type': 'application/json' } })],
  ]) {
    await t.test(name, async () => {
      const view = createDeviceView({
        consoleId: 'test', canAccess: () => true,
        bindingStore: { getConsole: () => ({ origin: 'https://bound.example' }), getDeviceToken: () => 'fixture-token' },
        fetchImpl,
      });
      const response = await view(new Request('nomoto://console/api/source-audits', { method: 'POST' }));
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: message, code: 'SOURCE_AUDIT_START_UNCERTAIN' });
    });
  }
});

test('source audit proxy preserves a structured upstream rejection', async () => {
  const view = createDeviceView({
    consoleId: 'test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://bound.example' }), getDeviceToken: () => 'fixture-token' },
    fetchImpl: async () => Response.json({ error: '项目不在列表中' }, { status: 400 }),
  });
  const response = await view(new Request('nomoto://console/api/source-audits', { method: 'POST' }));
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: '项目不在列表中' });
});

test('Mac 控制台/Hub 检查更新映射到设备只读镜像路由，不撞 App 的 APK 检查；交给会话处理映射到会话创建', async () => {
  assert.equal(desktopDevicePath('GET', '/api/update-check'), '/api/mobile/console-update-check');
  assert.equal(desktopDevicePath('GET', '/api/hub-update-check'), '/api/mobile/hub-update-check');
  assert.equal(desktopDevicePath('POST', '/api/admin/platform-models/probe'), '/api/mobile/admin/platform-models/probe');
  assert.equal(desktopDevicePath('GET', '/api/admin/platform-models/probe'), '/api/mobile/admin/platform-models/probe');
  assert.equal(desktopDevicePath('POST', '/api/update-check'), null);
  assert.equal(desktopDevicePath('POST', '/api/hub-update-check'), null);
  assert.equal(desktopDevicePath('POST', '/api/scheduling-sessions'), '/api/mobile/sessions');
  const seen = [];
  const view = createDeviceView({
    consoleId: 'test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://bound.example' }), getDeviceToken: () => 'fixture-token' },
    fetchImpl: async (url, init) => { seen.push({ url: String(url), token: init.headers['x-device-token'] }); return Response.json({ status: 'up-to-date' }); },
  });
  assert.equal((await view(new Request('nomoto://console/api/update-check?source=github'))).status, 200);
  assert.equal((await view(new Request('nomoto://console/api/hub-update-check'))).status, 200);
  assert.deepEqual(seen, [
    { url: 'https://bound.example/api/mobile/console-update-check?source=github', token: 'fixture-token' },
    { url: 'https://bound.example/api/mobile/hub-update-check', token: 'fixture-token' },
  ]);
});

test('Mac 手动刷新各视图所需只读接口均已映射到设备路由，且不放开设备管理或写权限', () => {
  const expectedReads = [
    ['/api/state', '/api/mobile/api/state'],
    ['/api/rules', '/api/mobile/api/rules'],
    ['/api/projects', '/api/mobile/api/projects'],
    ['/api/serial-progress', '/api/mobile/api/serial-progress'],
    ['/api/session-archives', '/api/mobile/api/session-archives'],
    ['/api/detours', '/api/mobile/api/detours'],
    ['/api/project-usage', '/api/mobile/api/project-usage'],
    ['/api/source-audits', '/api/mobile/api/source-audits'],
    ['/api/archive', '/api/mobile/api/archive'],
    ['/api/scheduling-sessions', '/api/mobile/api/sessions'],
    ['/api/session-plugins', '/api/mobile/desktop-plugins'],
    ['/api/dag-runs', '/api/mobile/api/dag-runs'],
    ['/api/dag-runs/dagrun-demo-1', '/api/mobile/api/dag-runs/dagrun-demo-1'],
    ['/api/dag-plan', '/api/mobile/dag-plan'],
    ['/api/dag-preflight', '/api/mobile/dag-preflight'],
    ['/api/admin/platform-models', '/api/mobile/admin/platform-models'],
    ['/api/session-limit', '/api/mobile/session-limit'],
    ['/api/session-closeout-setting', '/api/mobile/session-closeout-setting'],
    ['/api/admin/service-restart', '/api/mobile/service-restart'],
    ['/api/update-check', '/api/mobile/console-update-check'],
    ['/api/hub-update-check', '/api/mobile/hub-update-check'],
  ];
  for (const [pathname, mapped] of expectedReads) {
    assert.equal(desktopDevicePath('GET', pathname), mapped, `GET ${pathname}`);
  }
  assert.equal(desktopDevicePath('GET', '/api/devices'), null, '设备授权管理仅限网页端，Mac 端必须保持拒绝');
  assert.equal(desktopDevicePath('POST', '/api/devices/bindings'), null, '设备绑定写接口必须保持拒绝');
});

function makeTempDir(prefix = 'nomoto-desktop-test-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createFakeSafeStorage({ available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => {
      const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      if (!raw.startsWith('enc:')) throw new Error('corrupt ciphertext');
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    },
  };
}

// 轻量假控制台 HTTP 服务：使用真实 createDeviceStore 验证绑定、会话、API 鉴权、撤销与离线模拟。
async function startFakeConsoleServer({ name = '测试控制台', withPeer = false, peerId = 'peer_fixture' } = {}) {
  const deviceAuth = createDeviceStore();
  let offline = false;
  let statePayload = { cards: [], nodeEvents: [], runs: [] };
  let sessionsPayload = { sessions: [] };
  let dagRunsPayload = { runs: [], creations: [] };
  const observedRequests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    observedRequests.push({
      method: req.method,
      path: url.pathname,
      deviceToken: req.headers['x-device-token'] || null,
      ownerKey: req.headers['x-autoloop-owner-key'] || req.headers.authorization || null,
    });
    if (offline) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: '控制台离线' }));
      return;
    }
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
      if (req.method === 'POST' && url.pathname === '/api/devices/bindings') {
        const body = await readJson();
        if (body.mode !== 'local') return send(400, { error: 'unsupported' });
        return send(201, deviceAuth.createBinding());
      }
      if (req.method === 'POST' && url.pathname === '/api/mobile/bind') {
        const body = await readJson();
        return send(201, {
          ...deviceAuth.bindDevice(body),
          ...(withPeer ? { peerId, vpnRoute: 'https://relay.example' } : {}),
        });
      }
      if (url.pathname.startsWith('/api/mobile/')) {
        const token = req.headers['x-device-token'];
        if (!token || !deviceAuth.isAuthorizedToken(token)) {
          return send(401, { error: '设备未授权或授权已失效，请重新绑定' });
        }
        const device = deviceAuth.touch(token);
        if (req.method === 'GET' && url.pathname === '/api/mobile/session') {
          return send(200, { device, consoleName: name, secure: true });
        }
        if (req.method === 'POST' && url.pathname === '/api/mobile/revoke') {
          if (req.headers['x-console-request'] !== '1') {
            return send(403, { error: '缺少控制台请求标记' });
          }
          if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
            return send(415, { error: '操作内容必须是 JSON' });
          }
          const body = await readJson();
          if ((body.deviceId !== undefined && body.deviceId !== device.id)
            || (body.id !== undefined && body.id !== device.id)
            || body.token !== undefined) {
            return send(403, { error: '设备令牌只能撤销本设备自身' });
          }
          return send(200, { device: deviceAuth.revokeDevice(device.id, { type: 'device', deviceId: device.id, token }) });
        }
        if (req.method === 'DELETE' && url.pathname === '/api/mobile/push-token') {
          return send(200, { device: deviceAuth.clearPushToken(token) });
        }
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/state') {
          return send(200, statePayload);
        }
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/sessions') {
          return send(200, sessionsPayload);
        }
        if (req.method === 'GET' && url.pathname === '/api/mobile/api/dag-runs') {
          return send(200, dagRunsPayload);
        }
        return send(404, { error: 'not found' });
      }
      if (url.pathname === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><title>${name}</title><body>${name}</body>`);
        return;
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
    deviceAuth,
    observedRequests,
    setName: value => { name = value; },
    setOffline: value => { offline = Boolean(value); },
    setState: next => { statePayload = next; },
    setSessions: next => { sessionsPayload = next; },
    setDagRuns: next => { dagRunsPayload = next; },
    createBinding: (opts = {}) => deviceAuth.createBinding('admin', { origin, ...opts }),
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

// 假 Electron 运行时：模拟 BrowserWindow、WebContentsView、session.fromPartition、Tray、Notification、Menu、shell。
function createFakeElectron() {
  const partitions = new Map();
  const views = [];
  const notifications = [];
  const openedExternalUrls = [];
  const appListeners = new Map();
  let trayInstance = null;
  let loginItemSettings = { openAtLogin: false };
  let quitCalled = false;

  const ensurePartition = name => {
    if (!partitions.has(name)) {
      const state = {
        name,
        clearedStorageCount: 0,
        clearedCacheCount: 0,
        session: {
          partition: name,
          protocol: {
            handle(scheme, handler) { state[scheme] = handler; },
          },
          async clearStorageData() { state.clearedStorageCount += 1; },
          async clearCache() { state.clearedCacheCount += 1; },
          async clearAuthCache() {},
        },
      };
      partitions.set(name, state);
    }
    return partitions.get(name);
  };

  class FakeWebContentsView {
    constructor(options = {}) {
      this.options = options;
      this.partition = options?.webPreferences?.partition || '';
      this.visible = true;
      this.bounds = { x: 0, y: 0, width: 0, height: 0 };
      this.destroyed = false;
      this.loadedUrls = [];
      this.executedScripts = [];
      this.listeners = new Map();
      // 模拟标签内保留的草稿与滚动位置：重载时会被清空，仅切换可见性时完整保留。
      this.pageState = { draft: '', scrollY: 0, activeSessionId: null };
      this.webContents = {
        id: views.length + 1,
        session: ensurePartition(this.partition).session,
        loadURL: async url => {
          this.loadedUrls.push(url);
          this.pageState = { draft: '', scrollY: 0, activeSessionId: null };
        },
        executeJavaScript: async code => {
          this.executedScripts.push(code);
          return { located: true };
        },
        on: (event, fn) => {
          if (!this.listeners.has(event)) this.listeners.set(event, []);
          this.listeners.get(event).push(fn);
        },
        emit: (event, ...args) => {
          for (const fn of this.listeners.get(event) || []) fn(...args);
        },
        setWindowOpenHandler: fn => { this.windowOpenHandler = fn; },
        isDestroyed: () => this.destroyed,
        destroy: () => { this.destroyed = true; },
      };
      views.push(this);
    }
    setBounds(rect) { this.bounds = { ...rect }; }
    setVisible(v) { this.visible = Boolean(v); }
  }

  class FakeBrowserWindow {
    constructor(options = {}) {
      this.options = options;
      this.visible = true;
      this.focused = true;
      this.destroyed = false;
      this.listeners = new Map();
      this.childViews = [];
      this.sentMessages = [];
      this.contentView = {
        addChildView: v => { if (!this.childViews.includes(v)) this.childViews.push(v); },
        removeChildView: v => { this.childViews = this.childViews.filter(x => x !== v); },
      };
      this.webContents = {
        send: (channel, payload) => { this.sentMessages.push({ channel, payload }); },
        isDestroyed: () => this.destroyed,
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
    blur() { this.focused = false; }
    restore() { this.visible = true; }
    loadFile(file) { this.loadedFile = file; }
    close() {
      let prevented = false;
      const ev = { preventDefault: () => { prevented = true; } };
      this.emit('close', ev);
      if (!prevented) {
        this.destroyed = true;
        this.emit('closed');
      }
      return !prevented;
    }
  }

  class FakeTray {
    constructor(icon) {
      this.icon = icon;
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
    show() { this.shown = true; }
    click() {
      for (const fn of this.listeners.get('click') || []) fn();
    }
  }

  const electron = {
    BrowserWindow: FakeBrowserWindow,
    WebContentsView: FakeWebContentsView,
    Tray: FakeTray,
    Notification: FakeNotification,
    Menu: { buildFromTemplate: template => ({ template }) },
    nativeImage: {
      createFromPath: p => ({
        path: p,
        isTemplate: false,
        setTemplateImage(flag) { this.isTemplate = Boolean(flag); },
        isEmpty: () => !p || !existsSync(p),
      }),
    },
    session: {
      fromPartition: name => ensurePartition(name).session,
    },
    shell: {
      openExternal: async url => { openedExternalUrls.push(url); },
    },
    app: {
      on: (event, fn) => {
        if (!appListeners.has(event)) appListeners.set(event, []);
        appListeners.get(event).push(fn);
      },
      emit: (event, ...args) => {
        for (const fn of appListeners.get(event) || []) fn(...args);
      },
      quit: () => {
        quitCalled = true;
        electron.app.emit('before-quit');
        electron.app.emit('will-quit');
      },
      setLoginItemSettings: settings => { loginItemSettings = { ...loginItemSettings, ...settings }; },
      getLoginItemSettings: () => ({ ...loginItemSettings }),
    },
  };

  return {
    electron,
    partitions,
    views,
    notifications,
    openedExternalUrls,
    getTray: () => trayInstance,
    isQuitCalled: () => quitCalled,
    setNotificationSupported: val => { FakeNotification.supported = Boolean(val); },
  };
}

test('官方原图标资产解析正确且满幅样式无白底双框', () => {
  const icons = resolveOfficialIcons();
  assert.ok(existsSync(icons.appIconPath), 'appIconPath 必须存在');
  assert.ok(existsSync(icons.trayIconPath), 'trayIconPath 必须存在');
  assert.ok(icons.appIconPath.endsWith('old-o-.png'));
  assert.ok(icons.trayIconPath.endsWith('old-Tr.png'));
  assert.ok(icons.appIconDataUrl.startsWith('data:image/png;base64,'));
  assert.ok(icons.trayIconDataUrl.startsWith('data:image/png;base64,'));

  const css = readFileSync(path.resolve(__dirname, '../src/shell.css'), 'utf8');
  assert.match(css, /\.icon-slot\s*\{[^}]*background:\s*none/);
  assert.match(css, /\.icon-slot\s+img\s*\{[^}]*object-fit:\s*cover/);
});

test('绑定码解析与地址校验：支持三类格式、拒绝非 HTTPS 远程地址且报错不泄露令牌', () => {
  const token = 'a'.repeat(64);
  assert.deepEqual(
    parseBindCode(`https://work.example.com/mobile/#bind=${token}`),
    { origin: 'https://work.example.com', token },
  );
  assert.deepEqual(
    parseBindCode(`autoloop://bind?token=${token}`),
    { origin: null, token },
  );
  assert.deepEqual(parseBindCode(token), { origin: null, token });

  assert.equal(normalizeConsoleOrigin('http://127.0.0.1:50761/'), 'http://127.0.0.1:50761');
  assert.throws(() => normalizeConsoleOrigin('http://remote.example.com'), /HTTPS/);
  assert.throws(() => normalizeConsoleOrigin('https://user:pass@remote.example.com'), /账号密码/);

  const badSecret = 'secret-token-xyz-12345';
  assert.throws(
    () => parseBindCode(badSecret),
    err => !String(err.message).includes(badSecret),
  );

  // 多二维码截图歧义检测
  assert.deepEqual(
    decodeQrFromTextList([`https://a.example.com/mobile/#bind=${'1'.repeat(64)}`]),
    { ok: true, bindCode: `https://a.example.com/mobile/#bind=${'1'.repeat(64)}` },
  );
  assert.equal(
    decodeQrFromTextList([
      `https://a.example.com/mobile/#bind=${'1'.repeat(64)}`,
      `https://b.example.com/mobile/#bind=${'2'.repeat(64)}`,
    ]).error,
    'AMBIGUOUS',
  );
});

test('Mac 扫码器识别官方中转绑定码并拒绝歧义或多余路径绑定码', () => {
  const code = `autoloop://bind?route=https%3A%2F%2Frelay.westatement.cn&peer=peer_test&fp=fingerprint&token=${'a'.repeat(64)}`;
  assert.equal(isValidBindCodeText(code), true);
  assert.equal(isValidBindCodeText(`autoloop://bind/extra?route=https%3A%2F%2Frelay.westatement.cn&peer=peer_test&fp=fingerprint&token=${'a'.repeat(64)}`), false);
  assert.deepEqual(decodeQrFromTextList([code]), { ok: true, bindCode: code });
  assert.equal(decodeQrFromTextList([code, `autoloop://bind?token=${'b'.repeat(64)}`]).error, 'AMBIGUOUS');
});

test('Mac 本机连接只允许回环地址、忽略远端 peerId 并正确标记路由标签', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ withPeer: true });
  t.after(() => server.close());
  const store = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await store.load();
  const result = await store.bindLocalConsole({
    origin: server.origin,
    deviceName: 'Office Mac',
    consoleName: '本机控制台',
  });
  assert.ok(store.getDeviceToken(result.console.id));
  assert.ok(!result.console.peerId);
  assert.equal(result.console.routeLabel, '本机连接');
  assert.equal(resolveDesktopRouteLabel({ consoleInfo: result.console }), '本机连接');
  assert.equal(resolveDesktopRouteLabel({ consoleInfo: { origin: 'https://legacy.example.com', peerId: null } }), '需要重新绑定');
  await assert.rejects(() => store.bindLocalConsole({ origin: 'https://example.com' }), /127\.0\.0\.1|本机/);
  await assert.rejects(() => store.bindLocalConsole({ origin: 'http://localhost:50761' }), /127\.0\.0\.1|本机/);
});

test('设计基线主 verifier 对 mac-device-bind 实现核对全绿', async t => {
  const evidenceDir = makeTempDir('nomoto-mac-bind-verify-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-23-mainline-closeout/design-manifest.json',
  });
  const { verify } = await import(pathToFileURL(path.join(repoRoot, manifest.verifierPath)).href);
  const result = await verify({
    worktree: repoRoot,
    evidenceDir,
    contract: { surfaceIds: ['mac-device-bind'] },
    designBaseline: { manifest },
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks));
});

test('未绑定设备无法进入主界面；双控制台绑定与 safeStorage 隔离、绝不泄露主密钥与明文令牌', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司主力机' });
  const serverB = await startFakeConsoleServer({ name: '家里 Mac Studio' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const safeStorage = createFakeSafeStorage();
  const bindingStore = createBindingStore({ dir, safeStorage });
  await bindingStore.load();
  const fake = createFakeElectron();
  const tabManager = createTabManager({ bindingStore, electron: fake.electron });

  // 未绑定状态：不能进入主界面或打开任意控制台标签
  assert.equal(bindingStore.hasAnyBinding(), false);
  assert.equal(tabManager.getUiMode(), 'bind-first');
  assert.throws(() => tabManager.openTab('con_fake'), /未绑定/);

  // 绑定控制台 A（完整二维码绑定码）与控制台 B（旧版 autoloop:// 绑定码 + 备用地址）
  const bindA = serverA.createBinding();
  const bindB = serverB.createBinding({ origin: null });
  const resA = await bindingStore.bindConsole({
    bindCode: bindA.qrPayload,
    deviceName: '我的 MacBook Pro',
    consoleName: '公司主力机',
  });
  const resB = await bindingStore.bindConsole({
    bindCode: bindB.qrPayload,
    fallbackOrigin: serverB.origin,
    deviceName: '我的 MacBook Pro',
    consoleName: '家里 Mac Studio',
  });

  assert.equal(bindingStore.listConsoles().length, 2);
  assert.notEqual(resA.console.id, resB.console.id);
  assert.equal(resA.console.partition, partitionForConsole(resA.console.id));
  assert.equal(resB.console.partition, partitionForConsole(resB.console.id));
  assert.notEqual(resA.console.partition, resB.console.partition);

  // 公开元数据、磁盘 bindings.json 与 tokens.enc.json 均不得出现明文令牌或 ownerKey
  const tokenA = bindingStore.getDeviceToken(resA.console.id);
  const tokenB = bindingStore.getDeviceToken(resB.console.id);
  assert.ok(tokenA && tokenB && tokenA !== tokenB);
  assert.equal(resA.console.deviceToken, undefined);
  assert.equal(JSON.stringify(bindingStore.listConsoles()).includes(tokenA), false);
  const bindingsRaw = readFileSync(path.join(dir, 'bindings.json'), 'utf8');
  const tokensRaw = readFileSync(path.join(dir, 'tokens.enc.json'), 'utf8');
  assert.equal(bindingsRaw.includes(tokenA), false);
  assert.equal(bindingsRaw.includes(tokenB), false);
  assert.equal(tokensRaw.includes(tokenA), false);
  assert.equal(tokensRaw.includes(tokenB), false);
  assert.equal(bindingsRaw.includes('ownerKey'), false);

  // 重新加载新实例验证持久化恢复
  const reloaded = createBindingStore({ dir, safeStorage });
  await reloaded.load();
  assert.equal(reloaded.listConsoles().length, 2);
  assert.equal(reloaded.getDeviceToken(resA.console.id), tokenA);
  assert.equal(reloaded.getDeviceToken(resB.console.id), tokenB);
});

test('覆盖安装沿用已存绑定，系统验证失败保持锁定，成功后进入设备界面', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const consoleServer = await startFakeConsoleServer({ name: '升级前绑定' });
  t.after(() => consoleServer.close());
  const safeStorage = createFakeSafeStorage();
  const previous = createBindingStore({ dir, safeStorage });
  await previous.load();
  const { console: original } = await previous.bindConsole({ bindCode: consoleServer.createBinding().qrPayload });
  const storedToken = previous.getDeviceToken(original.id);
  previous.setSettings({ startupLockEnabled: true, startupLockPromptedVersion: 'test-version' });

  const bindingStore = createBindingStore({ dir, safeStorage });
  const fake = createFakeElectron();
  let approved = false;
  const app = createDesktopApp({
    bindingStore, electron: fake.electron, pollIntervalMs: 0, authenticate: async () => approved,
  });
  await app.start();
  assert.equal(app.getStateSnapshot().uiMode, 'locked');
  assert.equal(fake.views.length, 0);
  assert.equal(await app.unlock(), false);
  assert.throws(() => app.tabManager.openTab(original.id), /解锁/);
  approved = true;
  assert.equal(await app.unlock(), true);
  assert.equal(app.tabManager.getActiveConsoleId(), original.id);
  assert.deepEqual(fake.views[0].loadedUrls, ['nomoto://console/']);
  assert.equal(bindingStore.getDeviceToken(original.id), storedToken);
  assert.equal(consoleServer.deviceAuth.listDevices().length, 1);
});

test('多控制台并行保活标签切换不重载、存储与请求头令牌严格隔离、单台断线隔离', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司主力机' });
  const serverB = await startFakeConsoleServer({ name: '家里 Mac Studio' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: conA } = await bindingStore.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac', consoleName: '公司主力机' });
  const { console: conB } = await bindingStore.bindConsole({ bindCode: serverB.createBinding().qrPayload, deviceName: 'Mac', consoleName: '家里 Mac Studio' });

  const fake = createFakeElectron();
  const win = new fake.electron.BrowserWindow();
  const tabManager = createTabManager({ bindingStore, electron: fake.electron, mainWindow: win });

  const tabA = tabManager.openTab(conA.id);
  const tabB = tabManager.openTab(conB.id);
  assert.equal(tabA.view.loadedUrls.length, 1);
  assert.equal(tabA.view.loadedUrls[0], 'nomoto://console/');
  assert.equal(tabB.view.loadedUrls.length, 1);
  assert.notEqual(tabA.partition, tabB.partition);

  // 在两个标签分别写入草稿与滚动位置，切换标签不应触发重载，状态完整保留
  tabA.view.pageState.draft = '公司台未发送草稿';
  tabA.view.pageState.scrollY = 420;
  tabB.view.pageState.draft = '家里台未发送草稿';
  tabB.view.pageState.scrollY = 880;

  tabManager.switchTab(conA.id);
  assert.equal(tabManager.getActiveConsoleId(), conA.id);
  assert.equal(tabA.view.visible, true);
  assert.equal(tabB.view.visible, false);

  tabManager.switchTab(conB.id);
  assert.equal(tabManager.getActiveConsoleId(), conB.id);
  assert.equal(tabA.view.visible, false);
  assert.equal(tabB.view.visible, true);

  tabManager.switchTab(conA.id);
  assert.equal(tabA.view.loadedUrls.length, 1, '切换标签不得重载 A');
  assert.equal(tabB.view.loadedUrls.length, 1, '切换标签不得重载 B');
  assert.equal(tabA.view.pageState.draft, '公司台未发送草稿');
  assert.equal(tabA.view.pageState.scrollY, 420);
  assert.equal(tabB.view.pageState.draft, '家里台未发送草稿');
  assert.equal(tabB.view.pageState.scrollY, 880);

  const request = url => new Request(url, { headers: { 'x-device-token': 'renderer-input' } });
  const handlerA = fake.partitions.get(conA.partition).nomoto;
  const handlerB = fake.partitions.get(conB.partition).nomoto;
  serverA.setState({ seq: 1 });
  serverB.setState({ seq: 2 });
  assert.equal((await (await handlerA(request('nomoto://console/api/state'))).json()).seq, 1);
  assert.equal((await (await handlerB(request('nomoto://console/api/state'))).json()).seq, 2);
  const page = await (await handlerA(request('nomoto://console/'))).text();
  assert.match(page, /data-view="sessions">会话管理/);
  assert.match(page, /data-view="admin">管理后台/);
  assert.equal((await handlerA(request('nomoto://console/api/devices'))).status, 403);
  assert.equal((await handlerA(request('nomoto://console/api/mobile/session'))).status, 403);
  assert.equal((await handlerA(request('https://evil.example/'))).status, 403);

  // 单台离线隔离：控制台 B 断线时仅 B 进入 offline，A 保持 online 不受影响
  serverB.setOffline(true);
  await tabManager.probeTab(conA.id);
  await tabManager.probeTab(conB.id);
  assert.equal(tabManager.getTab(conA.id).status, 'online');
  assert.equal(tabManager.getTab(conB.id).status, 'offline');
  assert.equal(tabA.view.pageState.draft, '公司台未发送草稿');

  // B 恢复在线后点击重连恢复
  serverB.setOffline(false);
  await tabManager.reconnectTab(conB.id);
  assert.equal(tabManager.getTab(conB.id).status, 'online');
});

test('关闭标签保留绑定与通知 vs 解绑立即撤销访问、清除分区存储并停发通知', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司主力机' });
  const serverB = await startFakeConsoleServer({ name: '家里 Mac Studio' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: conA } = await bindingStore.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac', consoleName: '公司主力机' });
  const { console: conB } = await bindingStore.bindConsole({ bindCode: serverB.createBinding().qrPayload, deviceName: 'Mac', consoleName: '家里 Mac Studio' });

  const fake = createFakeElectron();
  const win = new fake.electron.BrowserWindow();
  const tabManager = createTabManager({ bindingStore, electron: fake.electron, mainWindow: win });
  const notifier = createDesktopNotificationCenter({
    bindingStore,
    tabManager,
    electron: fake.electron,
    mainWindow: win,
    pollIntervalMs: 0,
  });

  tabManager.openTab(conA.id);
  tabManager.openTab(conB.id);
  await notifier.pollAll(); // 首轮种子

  // 关闭 A 的标签：视图关闭，但绑定仍在，且 A 仍可继续收到后台通知并点击重新打开标签
  tabManager.closeTab(conA.id);
  assert.equal(tabManager.getTab(conA.id), null);
  assert.equal(bindingStore.isBound(conA.id), true);

  serverA.setState({
    cards: [{ id: 101, state: 'open', title: '确认灰度放量比例', text: '准备将新版本灰度放量从 10% 提到 50%，请确认是否现在放行并记录回滚预案。', options: ['立即放量', '保持观察'], recommend: 0, project: 'demo-app', createdAt: '2026-12-11T04:01:00Z' }],
    nodeEvents: [],
  });
  await notifier.pollConsole(conA.id);
  assert.equal(fake.notifications.length, 1);
  assert.match(fake.notifications[0].options.subtitle, /公司主力机/);

  // 解绑 B：立即停发通知、关闭标签、清空分区存储与令牌，且无法再次打开或点击路由
  const partB = fake.partitions.get(conB.partition);
  await notifier.unbindAndCleanup(conB.id);
  assert.equal(bindingStore.isBound(conB.id), false);
  assert.equal(bindingStore.getDeviceToken(conB.id), null);
  assert.equal(tabManager.getTab(conB.id), null);
  assert.ok(partB.clearedStorageCount >= 1, '解绑必须清空独立分区存储');
  assert.throws(() => tabManager.openTab(conB.id), /未绑定/);

  // 即使 B 服务端有新待办，已解绑来源也不得再发通知
  serverB.setState({
    cards: [{ id: 202, state: 'open', title: '已解绑不应弹窗', text: '这条消息绝不能出现在 Mac 通知中心', project: 'secret-proj', createdAt: '2026-12-11T04:02:00Z' }],
    nodeEvents: [],
  });
  await notifier.pollConsole(conB.id);
  assert.equal(fake.notifications.length, 1, '已解绑来源必须立即停发通知');

  // 解绑最后一台 A：强制回到首次绑定页门禁
  await notifier.unbindAndCleanup(conA.id);
  assert.equal(bindingStore.hasAnyBinding(), false);
  assert.equal(tabManager.getUiMode(), 'bind-first');
});

test('五类多行长文通知：前台/后台/关窗常驻菜单栏三态送达、点击路由到对应控制台与事项、Cmd+Q 彻底退出停推与权限恢复', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司主力机' });
  const serverB = await startFakeConsoleServer({ name: '家里 Mac Studio' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: conA } = await bindingStore.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac', consoleName: '公司主力机' });
  const { console: conB } = await bindingStore.bindConsole({ bindCode: serverB.createBinding().qrPayload, deviceName: 'Mac', consoleName: '家里 Mac Studio' });

  const fake = createFakeElectron();
  const desktopApp = createDesktopApp({
    authenticate: async () => true, bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
  });
  await desktopApp.start();
  await desktopApp.unlock();
  const win = desktopApp.mainWindow;
  const tray = fake.getTray();
  assert.ok(tray, '必须创建顶部菜单栏 Tray');
  assert.equal(tray.icon.isTemplate, true, '菜单栏图标必须设为透明单色模板图');

  await desktopApp.notifier.pollAll(); // 首轮种子

  // 状态 1：前台（窗口可见且聚焦）→ 发出待我决策(todo) + 待我允许(permission-request)
  assert.equal(desktopApp.getWindowLifecycleState(), 'foreground');
  serverA.setState({
    cards: [{
      id: 312,
      state: 'open',
      title: '发布前是否开启灰度开关并携带 token=ghp_secret1234567890',
      text: '已完成两套方案压测，方案 A 延迟更低但需同步迁移配置；方案 B 零迁移且可直接回滚。',
      options: ['先开 10% 灰度（推荐）', '暂缓至明早发布'],
      recommend: 0,
      project: '/work/multiagent-autoloop',
      createdAt: '2026-12-11T04:10:00Z',
    }],
    nodeEvents: [],
  });
  serverA.setSessions({
    sessions: [{
      id: 'sess-perm-1',
      kind: 'design',
      title: '结算页视觉方案',
      cwd: '/work/multiagent-autoloop',
      pendingPermissions: [{
        id: 'perm-88',
        toolKind: 'edit',
        title: '写入设计基线文档',
        reason: '需要把已确认的交互设计基线落盘到 docs/design 目录并登记验收清单。',
      }],
      messages: [],
    }],
  });
  await desktopApp.notifier.pollAll();
  assert.equal(fake.notifications.length, 2);
  const todoNotif = fake.notifications.find(n => n.options.subtitle.includes('待办 #312'));
  const permNotif = fake.notifications.find(n => n.options.title.includes('待您允许'));
  assert.ok(todoNotif && permNotif);
  assert.ok(todoNotif.options.body.length > 30, '待办通知必须是长文（突破 30 字上限）');
  assert.equal(todoNotif.options.body.includes('ghp_secret1234567890'), false, '疑似凭据必须脱敏');
  assert.match(todoNotif.options.body, /\[已隐藏\]/);
  assert.ok(permNotif.options.body.length > 30);

  // 状态 2：后台（窗口失焦）→ 发出会话新回复(session-reply) + 节点完成(node-done)
  win.blur();
  assert.equal(desktopApp.getWindowLifecycleState(), 'background');
  serverB.setSessions({
    sessions: [{
      id: 'sess-reply-2',
      kind: 'normal',
      title: '本地脚本整理',
      cwd: '/home/multiagent-autoloop',
      messages: [{
        role: 'agent',
        at: '2026-12-11T04:11:00Z',
        text: '已完成两套结算卡片对比，推荐方案 B（增大主按钮间距至 14px，显著降低移动端误触，并保留金额明细一屏可见），结果已整理完毕请查看。',
      }],
    }],
  });
  serverB.setState({
    cards: [],
    nodeEvents: [{
      type: 'dag.node.advance',
      outcome: 'done',
      runId: 'dagrun-99',
      nodeId: 'rich-notifications-dual',
      advanceId: 'adv-1',
      project: '/home/multiagent-autoloop',
      title: '双端长文本通知升级完成',
      summary: '已移除 30 字硬上限并启用 BigTextStyle 与 Mac 多行副标题通知。',
      detail: { prUrl: 'https://github.com/example/repo/pull/846', commit: '4bc2d60', tests: '120/120 通过' },
    }],
  });
  await desktopApp.notifier.pollAll();
  assert.equal(fake.notifications.length, 4);
  const replyNotif = fake.notifications.find(n => n.options.title.includes('新回复'));
  const nodeNotif = fake.notifications.find(n => n.options.title.includes('节点已完成'));
  assert.ok(replyNotif && nodeNotif);
  assert.match(replyNotif.options.subtitle, /家里 Mac Studio/);
  assert.ok(replyNotif.options.body.length > 30);
  assert.ok(nodeNotif.options.body.includes('4bc2d60'));

  // 状态 3：关闭窗口 → 自动隐藏并常驻菜单栏（不退出），发出整链完成(chain-done)
  const destroyedOnClose = win.close();
  assert.equal(destroyedOnClose, false, '点窗口关闭按钮应隐藏到菜单栏，不得销毁退出');
  assert.equal(win.isVisible(), false);
  assert.equal(desktopApp.getWindowLifecycleState(), 'window-closed');

  serverA.setState({
    cards: [],
    nodeEvents: [{
      type: 'dag.chain.complete',
      runId: 'dagrun-99',
      planId: '2026-12-10-macos-plugin-rich-notify-challenge',
      planName: 'Mac 客户端与长文通知迭代',
      project: '/work/multiagent-autoloop',
      completedAt: '2026-12-11T04:12:00Z',
      summary: '全部 6 个业务节点与整合审阅均已交付通过。',
      nodes: [{ nodeId: 'macos-desktop-client', prUrl: 'https://github.com/example/repo/pull/847', tests: 'pass' }],
    }],
  });
  await desktopApp.notifier.pollConsole(conA.id);
  assert.equal(fake.notifications.length, 5, '关窗常驻菜单栏期间仍应送达第 5 类整链完成通知');
  const chainNotif = fake.notifications[4];
  assert.match(chainNotif.options.title, /整条链已完成/);
  assert.ok(chainNotif.options.body.length > 30);

  // 点击通知：从关窗态唤醒主窗口、切到对应控制台标签并向页面派发定位事件
  replyNotif.click();
  assert.equal(win.isVisible(), true, '点击通知必须唤醒已隐藏的窗口');
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), conB.id, '点击家里台通知必须切到家里台标签');
  const tabBView = desktopApp.tabManager.getTab(conB.id).view;
  await new Promise(setImmediate);
  assert.ok(
    tabBView.executedScripts.some(code => code.includes('__nomotoRouteNotification') && code.includes('sess-reply-2')),
    '点击会话回复通知必须把 sessionId 路由进对应控制台标签',
  );

  // 点击公司台待办通知：切回公司台并派发 cardId=312
  todoNotif.click();
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), conA.id);
  const tabAView = desktopApp.tabManager.getTab(conA.id).view;
  await new Promise(setImmediate);
  assert.ok(
    tabAView.executedScripts.some(code => code.includes('__nomotoRouteNotification') && code.includes('312')),
    '点击待办通知必须把 cardId 路由进公司台标签',
  );

  // 权限关闭可恢复提示与跳转系统设置
  desktopApp.notifier.setNotificationPermission('denied');
  assert.equal(desktopApp.getStateSnapshot().notificationPermission, 'denied');
  await desktopApp.openNotificationSettings();
  assert.ok(fake.openedExternalUrls.some(u => u.startsWith('x-apple.systempreferences:com.apple.Notifications-Settings')));

  // 彻底退出（Cmd+Q）：停止后台监听、不再弹窗
  desktopApp.notifier.setNotificationPermission('granted');
  desktopApp.quit();
  assert.equal(desktopApp.isQuitting(), true);
  assert.equal(tray.destroyed, true);
  serverA.setState({
    cards: [{ id: 999, state: 'open', title: '退出后不应弹窗', text: 'Cmd+Q 后绝对禁止再弹窗', project: 'demo', createdAt: '2026-12-11T04:15:00Z' }],
    nodeEvents: [],
  });
  await desktopApp.notifier.pollAll();
  assert.equal(fake.notifications.length, 5, 'Cmd+Q 彻底退出后不得再发送任何通知');
});

test('Preload 信任边界与 Shell 控制器：控制台页拿不到壳管理能力与设备令牌', () => {
  const invoked = [];
  const ipcRenderer = {
    invoke: async (ch, arg) => { invoked.push({ ch, arg }); return { ok: true }; },
    on: () => {},
    removeListener: () => {},
  };

  // 控制台 WebContentsView 仅暴露 nomotoDesktop（无绑定/无令牌/无跨台控制）
  const consoleApi = createPreloadApi({ ipcRenderer, isShell: false });
  assert.equal(consoleApi.nomotoShell, undefined);
  assert.equal(typeof consoleApi.nomotoDesktop.getNotificationPermission, 'function');
  assert.equal(typeof consoleApi.nomotoDesktop.openNotificationSettings, 'function');
  assert.equal(consoleApi.nomotoDesktop.getDeviceToken, undefined);

  // 桌面壳自身暴露 nomotoShell，同样不暴露明文设备令牌
  const shellApi = createPreloadApi({ ipcRenderer, isShell: true });
  assert.equal(typeof shellApi.nomotoShell.bindConsole, 'function');
  assert.equal(typeof shellApi.nomotoShell.openTab, 'function');
  assert.equal(typeof shellApi.nomotoShell.closeTab, 'function');
  assert.equal(typeof shellApi.nomotoShell.unbindConsole, 'function');
  assert.equal(shellApi.nomotoShell.getDeviceToken, undefined);

  // Preload 信任边界与 Shell 控制器：控制台页拿不到壳管理能力与设备令牌
  const controller = createShellController({ api: shellApi.nomotoShell });
  assert.equal(typeof controller.submitBind, 'function');
});

test('安全边界补充：safeStorage 不可用 fail-closed、服务端撤销(401)自动清理且已解绑通知点击不得打开受限历史', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司主力机' });
  const serverB = await startFakeConsoleServer({ name: '家里 Mac Studio' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  // 1) safeStorage 不可用时 fail-closed，绝不明文落盘令牌
  const brokenStore = createBindingStore({ dir: path.join(dir, 'no-keychain'), safeStorage: createFakeSafeStorage({ available: false }) });
  await brokenStore.load();
  await assert.rejects(
    () => brokenStore.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac' }),
    /钥匙串/,
  );
  assert.equal(existsSync(path.join(dir, 'no-keychain', 'tokens.enc.json')), false);

  // 2) 服务端主动撤销 B（401）后：自动清理 B 的令牌/分区/标签，A 不受影响；点击 B 的旧通知不得打开 B 标签
  let verifiedAt = new Date();
  const store = createBindingStore({
    dir: path.join(dir, 'live'), safeStorage: createFakeSafeStorage(), now: () => verifiedAt,
  });
  await store.load();
  const { console: conA } = await store.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac', consoleName: '公司主力机' });
  const { console: conB } = await store.bindConsole({ bindCode: serverB.createBinding().qrPayload, deviceName: 'Mac', consoleName: '家里 Mac Studio' });

  const fake = createFakeElectron();
  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore: store, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();
  desktopApp.tabManager.openTab(conB.id);
  await desktopApp.notifier.pollAll();

  const originalA = store.getDeviceToken(conA.id);
  assert.equal(store.getConsole(conA.id).name, '公司主力机');
  verifiedAt = new Date(Date.now() - 61_000);
  await desktopApp.tabManager.probeTab(conA.id);
  verifiedAt = new Date();
  serverA.setName('公司');
  await desktopApp.notifier.pollHealth(conA.id);
  assert.equal(desktopApp.tabManager.listTabs().find(tab => tab.consoleId === conA.id).name, '公司');
  assert.equal(store.getDeviceToken(conA.id), originalA);

  // 先让 B 发出一条通知
  serverB.setState({
    cards: [{ id: 501, state: 'open', title: '解绑前的敏感待办', text: '仅授权设备可见的业务背景详情。', project: 'priv', createdAt: '2026-12-11T04:20:00Z' }],
    nodeEvents: [],
  });
  await desktopApp.notifier.pollConsole(conB.id);
  assert.equal(fake.notifications.length, 1);
  const staleNotifB = fake.notifications[0];

  // 控制台 B 网页后台撤销该 Mac 设备授权
  const devB = serverB.deviceAuth.listDevices()[0];
  serverB.deviceAuth.revokeDevice(devB.id, { type: 'admin' });
  await desktopApp.notifier.pollConsole(conB.id);

  assert.equal(store.isBound(conB.id), false, '服务端 401 后必须自动清除本机 B 绑定');
  assert.equal(desktopApp.tabManager.getTab(conB.id), null, '服务端 401 后必须关闭 B 标签');
  assert.equal(store.isBound(conA.id), true, 'B 被撤销绝不能影响 A');

  // 点击已撤销来源的旧通知：绝不可重新打开 B 标签或访问受限历史
  staleNotifB.click();
  assert.equal(desktopApp.tabManager.getTab(conB.id), null, '已解绑来源点击旧通知不得打开受限历史');
  assert.notEqual(desktopApp.tabManager.getActiveConsoleId(), conB.id);

  // 3) 跨站 will-navigate 拦截：A 标签页试图跳转到 B 或外部地址必须被阻止
  const tabA = desktopApp.tabManager.openTab(conA.id);
  let preventedCross = false;
  tabA.view.webContents.emit('will-navigate', { preventDefault: () => { preventedCross = true; } }, `${serverB.origin}/#cards`);
  assert.equal(preventedCross, true, '控制台视图不得跨 origin 导航到其他控制台');
});

test('设计基线主 verifier 对 mac-binding-and-dmg 与 mac-console-tabs 实现核对全绿', async t => {
  const evidenceDir = makeTempDir('nomoto-design-verify-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-10-macos-plugin-notify/design-manifest.json',
  });
  const { verify } = await import(pathToFileURL(path.join(repoRoot, manifest.verifierPath)).href);
  const result = await verify({
    contract: { surfaceIds: ['mac-binding-and-dmg', 'mac-console-tabs'] },
    designBaseline: { manifest },
    evidenceDir,
    worktree: repoRoot,
    mode: 'implementation',
    commit: 'test',
    approvedSamples: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok), null, 2));
});

test('P1 回归：shouldAutoStartElectronMain 兼容 electron .、打包 .app 与主脚本直启，Node 单测不自启', () => {
  const desktopDir = path.resolve(repoRoot, 'desktop');
  const mainUrl = pathToFileURL(path.join(desktopDir, 'src/main.mjs')).href;

  // Node 单测进程绝不自动启动
  assert.equal(shouldAutoStartElectronMain({ proc: { versions: {}, type: undefined, argv: ['node', 'test.mjs'] }, metaUrl: mainUrl, cwd: desktopDir }), false);
  // Electron 渲染进程不启动主进程入口
  assert.equal(shouldAutoStartElectronMain({ proc: { versions: { electron: '35.0.0' }, type: 'renderer', defaultApp: false, argv: ['NoMoTo'] }, metaUrl: mainUrl, cwd: desktopDir }), false);
  // 打包后的 macOS .app（无 defaultApp，argv 无脚本路径）必须启动
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: false, argv: ['/Applications/NoMoTo.app/Contents/MacOS/NoMoTo'] },
    metaUrl: mainUrl,
    cwd: '/',
  }), true);
  // 开发期 npm start（electron .）必须启动
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: true, argv: ['/path/to/Electron', '.'] },
    metaUrl: mainUrl,
    cwd: desktopDir,
  }), true);
  // 仓库根执行 electron ./desktop 或带参数 electron --inspect . 必须启动
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: true, argv: ['/path/to/Electron', './desktop'] },
    metaUrl: mainUrl,
    cwd: repoRoot,
  }), true);
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: true, argv: ['/path/to/Electron', '--inspect', '.'] },
    metaUrl: mainUrl,
    cwd: desktopDir,
  }), true);
  // 直接指定主脚本 electron src/main.mjs 必须启动
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: true, argv: ['/path/to/Electron', 'src/main.mjs'] },
    metaUrl: mainUrl,
    cwd: desktopDir,
  }), true);
  // 其他 Electron 脚本 import main.mjs 或显式禁用自启时不得启动
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: true, argv: ['/path/to/Electron', 'other-entry.mjs'] },
    metaUrl: mainUrl,
    cwd: desktopDir,
  }), false);
  assert.equal(shouldAutoStartElectronMain({
    proc: { versions: { electron: '35.0.0' }, type: 'browser', defaultApp: false, argv: ['/Applications/NoMoTo.app/Contents/MacOS/NoMoTo'], env: { NOMOTO_DESKTOP_NO_AUTOSTART: '1' } },
    metaUrl: mainUrl,
    cwd: desktopDir,
  }), false);
});

test('Electron 主模块先完成加载，随后才启动 ready 回调', () => {
  const mainUrl = new URL('../src/main.mjs', import.meta.url).href;
  const electronStub = `export const app = {
    whenReady() {
      globalThis.waitsForReady = true;
      return new Promise(() => {});
    },
  };`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { registerHooks } from 'node:module';

    process.versions.electron = '35.7.5';
    process.type = 'browser';
    delete process.env.NOMOTO_DESKTOP_NO_AUTOSTART;
    registerHooks({
      resolve(specifier, context, nextResolve) {
        const stub = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(electronStub)}`)};
        return nextResolve(specifier === 'electron' ? stub : specifier, context);
      },
    });
    await import(${JSON.stringify(mainUrl)});
    assert.equal(globalThis.waitsForReady, true);
  `], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.error?.message || result.stderr);
});

test('P2 回归：reconnectTab 不依赖测试替身专有属性，真实视图加载失败后重连会重载且健康页保活不重载', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '真实视图测试台' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '真实视图测试台',
  });

  // 故意不提供 loadedUrls 属性，仅提供真实 Electron WebContentsView API
  let loadCalls = 0;
  let currentUrl = '';
  const listeners = new Map();
  const executedScripts = [];
  const fakeWin = {
    getContentBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }),
    contentView: { addChildView() {}, removeChildView() {} },
  };
  const minimalElectron = {
    WebContentsView: class RealisticView {
      constructor() {
        this.webContents = {
          loadURL: async url => {
            loadCalls += 1;
            if (serverOfflineForView) {
              currentUrl = 'chrome-error://chromewebdata/';
              for (const fn of listeners.get('did-fail-load') || []) {
                fn({}, -102, 'ERR_CONNECTION_REFUSED', url, true);
              }
              return;
            }
            currentUrl = url;
            for (const fn of listeners.get('did-finish-load') || []) fn();
          },
          getURL: () => currentUrl,
          on: (ev, fn) => {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
          },
          executeJavaScript: async code => { executedScripts.push(code); return true; },
          setWindowOpenHandler() {},
          isDestroyed: () => false,
          destroy() {},
        };
      }
      setVisible() {}
      setBounds() {}
    },
    session: {
      fromPartition: () => ({
        webRequest: { onBeforeSendHeaders() {} },
        async clearStorageData() {},
        async clearCache() {},
        async clearAuthCache() {},
      }),
    },
  };

  const tabManager = createTabManager({ bindingStore, electron: minimalElectron, mainWindow: fakeWin });

  // 1) 首次打开时服务端离线 → 视图加载失败进入 offline
  let serverOfflineForView = true;
  server.setOffline(true);
  const tab = tabManager.openTab(con.id);
  await new Promise(r => setTimeout(r, 10));
  assert.equal(loadCalls, 1);
  assert.equal(tab.status, 'offline');

  // 2) 服务端恢复在线 → 点击重连必须重新调用 loadURL 加载真实页面
  serverOfflineForView = false;
  server.setOffline(false);
  const rec = await tabManager.reconnectTab(con.id);
  assert.equal(rec.ok, true);
  assert.equal(loadCalls, 2, '加载失败过的真实视图重连后必须重新 loadURL');
  assert.equal(tab.status, 'online');
  assert.equal(currentUrl, 'nomoto://console/');

  const deviceToken = bindingStore.getDeviceToken(con.id);
  server.setName('公司');
  await tabManager.reconnectTab(con.id);
  assert.equal(tabManager.listTabs()[0].name, '公司');
  assert.equal(bindingStore.getConsole(con.id).name, '公司');
  assert.equal(bindingStore.getDeviceToken(con.id), deviceToken);
  assert.equal(loadCalls, 2);

  // 3) 子帧加载失败（isMainFrame=false）与 ERR_ABORTED(-3) 不应误判控制台离线
  for (const fn of listeners.get('did-fail-load') || []) fn({}, -102, 'ERR_CONNECTION_REFUSED', 'https://sub.example', false);
  for (const fn of listeners.get('did-fail-load') || []) fn({}, -3, 'ERR_ABORTED', `${server.origin}/`, true);
  assert.equal(tab.status, 'online');

  // 4) 已正常加载的标签仅因轮询抖动离线后重连，不得重新 loadURL（保留草稿）
  server.setOffline(true);
  await tabManager.probeTab(con.id);
  assert.equal(tab.status, 'offline');
  server.setOffline(false);
  await tabManager.reconnectTab(con.id);
  assert.equal(tab.status, 'online');
  assert.equal(loadCalls, 2, '已正常加载的视图仅轮询抖动恢复时不应重载');

  // 5) 视图再次加载失败后点击通知路由：应自动重载并在 did-finish-load 后派发定位事件
  for (const fn of listeners.get('did-fail-load') || []) fn({}, -105, 'ERR_NAME_NOT_RESOLVED', `${server.origin}/`, true);
  assert.equal(tab.status, 'offline');
  await tabManager.dispatchNotificationRoute(con.id, { route: { page: 'todos', cardId: 77 } });
  assert.equal(loadCalls, 3, '加载失败的视图收到通知点击时应重新加载');
  assert.ok(executedScripts.some(s => s.includes('__nomotoRouteNotification') && s.includes('77')));
});

test('P3 与 CodeQL 回归：通知 failed 事件自动触发权限提示并支持设置返回恢复；超长斜杠输入线性耗时', async t => {
  // 1) 超长重复斜杠输入（防止多项式回溯 ReDoS）
  const started = Date.now();
  const res = buildDesktopNotificationsFromPoll({
    consoleInfo: { name: '测试台', origin: `https://console.example.com${'/'.repeat(40000)}` },
    state: {
      cards: [{
        id: 1,
        state: 'open',
        title: '长路径校验',
        cwd: `${'/'.repeat(40000)}proj-demo///`,
        createdAt: '2026-12-11T04:20:00Z',
      }],
    },
  });
  const elapsedMs = Date.now() - started;
  assert.ok(elapsedMs < 200, `线性处理耗时应 <200ms，实测 ${elapsedMs}ms`);
  assert.equal(res.descriptors[0].targetUrl, 'https://console.example.com/#cards');
  assert.match(res.descriptors[0].subtitle, /proj-demo/);

  // 2) Notification failed 事件触发权限关闭提示；前往系统设置并切回焦点后可按探针恢复
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '权限探测台' });
  t.after(async () => { await server.close(); });
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '权限探测台',
  });

  const fake = createFakeElectron();
  let probedPerm = 'granted';
  const desktopApp = createDesktopApp({
    authenticate: async () => true, bindingStore,
    electron: fake.electron,
    pollIntervalMs: 0,
    checkNotificationPermission: () => probedPerm,
  });
  await desktopApp.start();
  await desktopApp.unlock();
  await desktopApp.notifier.pollAll(); // 种子

  server.setState({
    cards: [{ id: 801, state: 'open', title: '触发系统通知拒绝', text: '模拟 macOS 系统设置关闭通知后的失败回执。', project: 'demo', createdAt: '2026-12-11T04:25:00Z' }],
    nodeEvents: [],
  });
  await desktopApp.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1);

  // 模拟 Electron Notification 触发 failed 事件
  probedPerm = 'denied';
  for (const fn of fake.notifications[0].listeners.get('failed') || []) fn({}, 'notification denied');
  assert.equal(desktopApp.getStateSnapshot().notificationPermission, 'denied');

  // 用户点前往系统设置开启并切回窗口：若系统仍关闭保持 denied，开启后焦点回来即恢复 granted
  await desktopApp.openNotificationSettings();
  desktopApp.mainWindow.emit('focus');
  assert.equal(desktopApp.getStateSnapshot().notificationPermission, 'denied');

  probedPerm = 'granted';
  await desktopApp.openNotificationSettings();
  desktopApp.mainWindow.emit('focus');
  assert.equal(desktopApp.getStateSnapshot().notificationPermission, 'granted');
});

test('主进程 IPC 发送者隔离：控制台 WebContentsView 不得调用壳管理 IPC，但可打开通知设置', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();

  const handlers = new Map();
  const fake = createFakeElectron();
  fake.electron.ipcMain = {
    handle(channel, fn) { handlers.set(channel, fn); },
  };
  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();

  const shellSender = desktopApp.mainWindow.webContents;
  const rogueConsoleSender = { id: 999 };

  // 壳主窗口正常调用 desktop:get-state
  const state = await handlers.get('desktop:get-state')({ sender: shellSender });
  assert.equal(state.uiMode, 'bind-first');

  // 非主窗口（控制台 WebContentsView）调用壳管理 IPC 必须被拒绝
  assert.throws(
    () => handlers.get('desktop:get-state')({ sender: rogueConsoleSender }),
    /仅桌面壳主窗口/,
  );
  assert.throws(
    () => handlers.get('desktop:unbind-console')({ sender: rogueConsoleSender }, 'con_0000000000000000'),
    /仅桌面壳主窗口/,
  );

  // 打开系统通知设置允许控制台页调用
  const opened = await handlers.get('desktop:open-notification-settings')({ sender: rogueConsoleSender });
  assert.equal(opened.ok, true);
});

test('Rework P1 回归：真实服务端无 state.nodeEvents 时从 /api/mobile/api/dag-runs 派生节点与整链完成通知且不重复推送', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '真实口径控制台' });
  t.after(async () => { await server.close(); });

  // 真实 src/server.mjs 的 /api/state 不含 nodeEvents
  server.setState({ cards: [], runs: [] });
  server.setDagRuns({ runs: [], creations: [] });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '真实口径控制台',
  });

  const fake = createFakeElectron();
  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();
  await desktopApp.notifier.pollAll(); // 首轮种子

  // 1) DAG 某节点 PR 合并 → 应触发 node-done 长文通知
  server.setDagRuns({
    runs: [{
      runId: 'dagrun-real-1',
      nodeId: '__root__',
      planId: 'plan-real-notify',
      project: '/work/multiagent-autoloop',
      status: 'running',
      updatedAt: '2026-12-11T05:00:00Z',
      prs: [{
        nodeId: 'macos-desktop-client',
        prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/847',
        state: 'merged',
        mergeCommit: 'deadbeef1234',
        mergedAt: '2026-12-11T05:00:00Z',
      }],
    }],
    creations: [],
  });
  await desktopApp.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 1);
  assert.match(fake.notifications[0].options.title, /节点已完成/);
  assert.match(fake.notifications[0].options.body, /deadbeef1234/);
  assert.match(fake.notifications[0].options.body, /pull\/847/);

  // 2) 整条 DAG 进入 done → 应触发 chain-done 长文通知
  server.setDagRuns({
    runs: [{
      runId: 'dagrun-real-1',
      nodeId: '__root__',
      planId: 'plan-real-notify',
      project: '/work/multiagent-autoloop',
      status: 'done',
      updatedAt: '2026-12-11T05:05:00Z',
      prs: [{
        nodeId: 'macos-desktop-client',
        prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/847',
        state: 'merged',
        mergeCommit: 'deadbeef1234',
        mergedAt: '2026-12-11T05:00:00Z',
      }],
    }],
    creations: [],
  });
  await desktopApp.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 2);
  assert.match(fake.notifications[1].options.title, /整条链已完成/);
  assert.match(fake.notifications[1].options.body, /plan-real-notify/);

  // 3) 即使已完结 run 的 updatedAt 再次变动，也不得重复弹同一条整链通知
  server.setDagRuns({
    runs: [{
      runId: 'dagrun-real-1',
      nodeId: '__root__',
      planId: 'plan-real-notify',
      project: '/work/multiagent-autoloop',
      status: 'done',
      updatedAt: '2026-12-11T05:09:00Z',
      prs: [{
        nodeId: 'macos-desktop-client',
        prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/847',
        state: 'merged',
        mergeCommit: 'deadbeef1234',
        mergedAt: '2026-12-11T05:00:00Z',
      }],
    }],
    creations: [],
  });
  await desktopApp.notifier.pollConsole(con.id);
  assert.equal(fake.notifications.length, 2, '同一 runId 的整链完成通知不得因 updatedAt 变化重复弹窗');

  // 直接校验纯派生函数忽略非根 run 与未合并 PR
  const derived = deriveNodeEventsFromDagRuns({
    runs: [
      { runId: 'r-child', nodeId: 'n1', status: 'done', prs: [] },
      { runId: 'r-root', nodeId: '__root__', status: 'running', prs: [{ nodeId: 'n1', prUrl: 'https://x/1', state: 'open' }] },
    ],
  });
  assert.equal(derived.length, 0);
});

test('Rework P1 回归：Preload 同步加载避免竞态且严格校验 shell.html 同路径', () => {
  const preloadSrc = readFileSync(path.resolve(__dirname, '../src/preload.mjs'), 'utf8');
  assert.equal(/await\s+import\(['"]electron['"]\)/.test(preloadSrc), false, 'preload 不得用顶层 await import("electron") 以免与 shell.mjs 竞态');

  const preloadUrl = pathToFileURL(path.resolve(__dirname, '../src/preload.mjs')).href;
  const realShellUrl = pathToFileURL(path.resolve(__dirname, '../src/shell.html')).href;
  assert.equal(isShellLocation(realShellUrl, preloadUrl), true);
  assert.equal(isShellLocation(`${realShellUrl}?v=1#top`, preloadUrl), true);
  assert.equal(isShellLocation('file:///tmp/evil/shell.html', preloadUrl), false);
  assert.equal(isShellLocation('http://127.0.0.1:50761/shell.html', preloadUrl), false);
});

test('Rework P1 回归：Chromium 加载失败后的 chrome-error did-finish-load 不得误置 online；通知权限变更必须重算视图 y 偏移防遮挡横幅', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '离线与横幅测试台' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '离线与横幅测试台',
  });

  const fake = createFakeElectron();
  const permEvents = [];
  let simulatedUrl = `${server.origin}/`;
  const OrigView = fake.electron.WebContentsView;
  fake.electron.WebContentsView = class extends OrigView {
    constructor(opts) {
      super(opts);
      this.webContents.getURL = () => simulatedUrl;
      this.webContents.send = (ch, val) => { permEvents.push({ ch, val }); };
    }
  };

  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();
  const tab = desktopApp.tabManager.getTab(con.id);
  assert.equal(tab.view.bounds.y, 48, '无横幅时视图应紧贴 48px 标签栏');

  // 1) 模拟 Chromium 加载失败后先发 did-fail-load，再为 chrome-error:// 发 did-finish-load
  simulatedUrl = 'chrome-error://chromewebdata/';
  tab.view.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', `${server.origin}/`, true);
  tab.view.webContents.emit('did-finish-load');
  assert.equal(tab.status, 'offline', 'chrome-error 页的 did-finish-load 绝不可把离线状态覆盖回 online');
  assert.equal(tab.loadFailed, true);
  assert.equal(tab.view.bounds.y, 48, '加载失败不足约 15 秒不出离线横幅，视图不下移');
  assert.equal(desktopApp.tabManager.offlineAlert(con.id), null);
  const realNow = Date.now;
  Date.now = () => realNow() + 16000;
  try {
    assert.equal(desktopApp.tabManager.offlineAlert(con.id), 'console', '满约 15 秒控制台无响应');
    desktopApp.tabManager.switchTab(con.id);
    assert.equal(tab.view.bounds.y, 92, '离线横幅出现时视图必须下移 44px 不遮挡重连条');
  } finally {
    Date.now = realNow;
  }

  // 2) 恢复正常页面后，通知权限变为 denied 时视图必须立即下移 44px 露出「前往系统设置开启」横幅
  simulatedUrl = `${server.origin}/`;
  tab.view.webContents.emit('did-finish-load');
  assert.equal(tab.status, 'online');
  assert.equal(tab.view.bounds.y, 48);

  desktopApp.notifier.setNotificationPermission('denied');
  assert.equal(tab.view.bounds.y, 92, '通知权限关闭横幅出现时视图必须下移防遮挡');

  // 3) 权限为 denied 时页面完成加载也应同步收到当前 denied 权限态
  permEvents.length = 0;
  tab.view.webContents.emit('did-finish-load');
  assert.ok(permEvents.some(e => e.ch === 'desktop:notification-permission' && e.val === 'denied'));

  desktopApp.notifier.setNotificationPermission('granted');
  assert.equal(tab.view.bounds.y, 48, '权限恢复后视图应复位回 48px');
});

test('Rework P2 回归：IPC fail-closed、弹窗分区锁定、钥匙串失活安全降级可解绑与摄像头错误可见提示', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '安全收口台' });
  t.after(async () => { await server.close(); });

  let keychainAvailable = true;
  const dynamicSafeStorage = {
    isEncryptionAvailable: () => keychainAvailable,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => Buffer.from(Buffer.from(buf).toString('utf8').slice(4), 'base64').toString('utf8'),
  };

  const bindingStore = createBindingStore({ dir, safeStorage: dynamicSafeStorage });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '安全收口台',
  });

  const handlers = new Map();
  const fake = createFakeElectron();
  fake.electron.ipcMain = { handle(ch, fn) { handlers.set(ch, fn); } };
  fake.electron.nativeImage.createFromPath = p => ({
    path: p,
    isTemplate: false,
    resized: null,
    resize(opts) {
      return { ...this, resized: opts, setTemplateImage(flag) { this.isTemplate = Boolean(flag); } };
    },
    setTemplateImage(flag) { this.isTemplate = Boolean(flag); },
    isEmpty: () => !p || !existsSync(p),
  });

  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();

  // 1) 菜单栏图标按 18x18pt 缩放并设为模板图
  assert.deepEqual(fake.getTray().icon.resized, { width: 18, height: 18 });
  assert.equal(fake.getTray().icon.isTemplate, true);

  // 2) IPC fail-closed：缺 sender 或空事件对象必须拒绝
  assert.throws(() => handlers.get('desktop:get-state')({}), /仅桌面壳主窗口/);
  assert.throws(() => handlers.get('desktop:get-state')(undefined), /仅桌面壳主窗口/);

  // 3) 远程页面在系统浏览器打开，不继承设备页面的分区
  const tab = desktopApp.tabManager.getTab(con.id);
  const openRes = tab.view.windowOpenHandler({ url: `${server.origin}/#sessions` });
  assert.equal(openRes.action, 'deny');
  assert.ok(fake.openedExternalUrls.includes(`${server.origin}/#sessions`));
  assert.equal(tab.view.options.webPreferences.partition, con.partition);
  assert.equal(tab.view.options.webPreferences.contextIsolation, true);
  assert.equal(tab.view.options.webPreferences.nodeIntegration, false);

  // 4) 钥匙串运行中临时不可用时：isBound/hasAnyBinding/getDeviceToken 必须 fail-closed 不抛错，且仍可解绑
  keychainAvailable = false;
  assert.equal(bindingStore.isBound(con.id), false);
  assert.equal(bindingStore.hasAnyBinding(), false);
  assert.equal(bindingStore.getDeviceToken(con.id), null);
  const unbindRes = await bindingStore.unbindConsole(con.id);
  assert.equal(unbindRes.removed, true);
  assert.equal(bindingStore.listConsoles().length, 0);

  // 5) shell.mjs 摄像头错误必须写到可见表单状态行而非隐藏 scan-box 内
  const shellSrc = readFileSync(path.resolve(__dirname, '../src/shell.mjs'), 'utf8');
  assert.match(shellSrc, /formStatusEl/);
});

test('P1-3 回归：Mac 解绑先撤销服务端令牌（原令牌立即 401、他设备不受影响）；撤销失败保留绑定与标签并提示重试', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力控制台' });
  t.after(async () => { await server.close(); });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: macCon } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'MacBook Pro',
    consoleName: '主力控制台',
  });
  const otherDevice = server.deviceAuth.bindDevice({
    token: server.createBinding().token,
    name: 'iPhone',
    platform: 'iOS',
  });

  const macToken = bindingStore.getDeviceToken(macCon.id);
  assert.ok(macToken);

  const handlers = new Map();
  const fake = createFakeElectron();
  fake.electron.ipcMain = { handle(ch, fn) { handlers.set(ch, fn); } };
  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();
  const shellSender = desktopApp.mainWindow.webContents;
  const part = fake.partitions.get(macCon.partition);

  // 1) 服务端离线（503）导致撤销失败：不得宣称已解绑，必须保留本地绑定、已开标签与分区数据并提示重试
  server.setOffline(true);
  await assert.rejects(
    () => handlers.get('desktop:unbind-console')({ sender: shellSender }, macCon.id),
    err => /本地绑定已保留/.test(err.message) && /重试/.test(err.message),
  );
  assert.equal(bindingStore.isBound(macCon.id), true);
  assert.equal(bindingStore.getDeviceToken(macCon.id), macToken);
  assert.notEqual(desktopApp.tabManager.getTab(macCon.id), null, '撤销失败不得销毁控制台标签');
  assert.equal(part.clearedStorageCount, 0, '撤销失败不得清空分区存储');

  // 2) 服务端恢复在线后重试解绑：先撤销服务端令牌再清本地绑定，原令牌访问受保护路由立即 401，他设备不受影响
  server.setOffline(false);
  const res = await handlers.get('desktop:unbind-console')({ sender: shellSender }, macCon.id);
  assert.equal(res.ok, true);
  assert.equal(res.removed, true);
  assert.equal(bindingStore.isBound(macCon.id), false);
  assert.equal(bindingStore.getDeviceToken(macCon.id), null);
  assert.equal(desktopApp.tabManager.getTab(macCon.id), null);
  assert.ok(part.clearedStorageCount >= 1);

  const revokedSessionRes = await fetch(`${server.origin}/api/mobile/session`, {
    headers: { 'x-device-token': macToken },
  });
  assert.equal(revokedSessionRes.status, 401, '解绑后原设备令牌访问 /api/mobile/session 必须返回 401');
  const revokedStateRes = await fetch(`${server.origin}/api/mobile/api/state`, {
    headers: { 'x-device-token': macToken },
  });
  assert.equal(revokedStateRes.status, 401, '解绑后原设备令牌访问受保护数据路由必须返回 401');

  const otherSessionRes = await fetch(`${server.origin}/api/mobile/session`, {
    headers: { 'x-device-token': otherDevice.deviceToken },
  });
  assert.equal(otherSessionRes.status, 200, '他设备令牌不得受本设备解绑影响');
});

test('迟到的解绑响应保留同一控制台的新绑定和标签', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '重连测试台' });
  t.after(async () => { await server.close(); });

  const revokeStarted = Promise.withResolvers();
  const revokeResponse = Promise.withResolvers();
  const bindingStore = createBindingStore({
    dir,
    safeStorage: createFakeSafeStorage(),
    fetchImpl(url, options) {
      if (new URL(url).pathname !== '/api/mobile/revoke') return fetch(url, options);
      revokeStarted.resolve();
      return revokeResponse.promise;
    },
  });
  await bindingStore.load();
  const bind = () => bindingStore.bindConsole({ bindCode: server.createBinding().qrPayload, deviceName: 'Mac' });
  const { console: original } = await bind();
  const originalToken = bindingStore.getDeviceToken(original.id);
  const fake = createFakeElectron();
  const tabManager = createTabManager({ bindingStore, electron: fake.electron });
  const notifier = createDesktopNotificationCenter({ bindingStore, tabManager, electron: fake.electron, pollIntervalMs: 0 });
  const unbinding = notifier.unbindAndCleanup(original.id);
  await revokeStarted.promise;

  const { console: rebound } = await bind();
  const replacementToken = bindingStore.getDeviceToken(rebound.id);
  assert.equal(rebound.id, original.id);
  assert.notEqual(replacementToken, originalToken);
  tabManager.openTab(rebound.id);
  revokeResponse.resolve(new Response('{}', { status: 401 }));

  assert.equal((await unbinding).removed, false);
  assert.equal(bindingStore.getDeviceToken(rebound.id), replacementToken);
  assert.ok(tabManager.getTab(rebound.id));
  assert.equal(fake.partitions.get(rebound.partition).clearedStorageCount, 0);
});

test('菜单栏未读等待定位回执，离线保留，待办结案、全部已读和解绑即时更新', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '主力机' });
  t.after(() => server.close());
  const store = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await store.load();
  const { console: con } = await store.bindConsole({ bindCode: server.createBinding().qrPayload });
  store.setSettings({ startupLockEnabled: true, startupLockPromptedVersion: 'test-version' });
  const fake = createFakeElectron();
  let sessionsOffline = false;
  const app = createDesktopApp({ bindingStore: store, electron: fake.electron,
    fetchImpl: (url, init) => sessionsOffline && new URL(url).pathname === '/api/mobile/api/sessions'
      ? Promise.resolve(Response.json({}, { status: 503 }))
      : fetch(url, init),
    pollIntervalMs: 0, authenticate: async () => true, checkNotificationPermission: () => 'granted', dataDir: dir });
  await app.start();
  t.after(() => app.quit());
  const tray = fake.getTray();
  const historical = { id: 'historical', kind: 'scheduling', project: '项目 A', messages: [{ role: 'agent', text: '历史正文' }] };
  const openCard = { id: 7, state: 'open', title: '待办私密详情', project: '项目 A' };
  server.setSessions({ sessions: [historical] });
  server.setState({ cards: [openCard] });
  await app.notifier.pollAll();
  assert.equal(tray.title, '● 1');
  assert.ok(tray.menu.template.some(item => item.label === '1 · 未读通知'));
  assert.equal(await app.notifier.openUnread(app.notifier.listUnread()[0]), false);
  assert.equal(app.getStateSnapshot().notificationRouteNotice.code, 'APP_LOCKED');
  assert.equal(tray.title, '● 1');
  await app.unlock();
  const view = app.tabManager.getTab(con.id).view;
  sessionsOffline = true;
  server.setState({ cards: [] });
  await app.notifier.pollAll();
  assert.equal(tray.title, '');
  assert.ok(tray.menu.template.some(item => item.label === '当前无未读通知' && item.enabled === false));
  sessionsOffline = false;

  const setReplyCount = count => server.setSessions({ sessions: [historical, {
    id: 'new-session', kind: 'scheduling', project: '项目 A',
    messages: Array.from({ length: count }, (_, i) => ({ role: 'agent', at: String(i), text: '私密正文' })),
  }] });
  setReplyCount(1);
  await app.notifier.pollAll();
  assert.equal(tray.title, '● 1');
  const { promise, resolve } = Promise.withResolvers();
  view.webContents.executeJavaScript = () => promise;
  fake.notifications.at(-1).click();
  setReplyCount(3);
  await app.notifier.pollAll();
  const unreadWhileRouting = tray.title;
  resolve({ located: true });
  await new Promise(setImmediate);
  assert.equal(unreadWhileRouting, '● 3', '同一轮拉到的两条新回复都计入未读');
  assert.equal(tray.title, '● 2');

  const clickUnread = () => tray.menu.template.find(item => item.label.includes('调度会话')).click();
  view.webContents.executeJavaScript = async () => ({ offline: true, found: false });
  clickUnread();
  await new Promise(setImmediate);
  assert.equal(app.getStateSnapshot().notificationRouteNotice.code, 'CONSOLE_OFFLINE');
  assert.equal(tray.title, '● 2');
  view.webContents.executeJavaScript = async () => ({ found: false });
  clickUnread();
  await new Promise(setImmediate);
  assert.equal(app.getStateSnapshot().notificationRouteNotice.code, 'TARGET_GONE');
  assert.equal(tray.title, '');

  setReplyCount(4);
  await app.notifier.pollAll();
  tray.menu.template.find(item => item.label === '全部标为已读').click();
  assert.equal(tray.title, '');
  setReplyCount(5);
  await app.notifier.pollAll();
  await app.notifier.unbindAndCleanup(con.id);
  assert.equal(tray.title, '');
  assert.deepEqual(JSON.parse(readFileSync(path.join(dir, 'unread-notifications.json'), 'utf8')), []);
});

test('P1-2 回归：会话通知携带真实 sessionType（normal/design），且关闭标签后点击通知冷开重连须等 did-finish-load 后再派发路由', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeConsoleServer({ name: '冷开路由测试台' });
  t.after(async () => { await server.close(); });

  // 1) buildDesktopNotificationsFromPoll 必须在 session-reply 与 permission-request 路由载荷中携带 sessionType
  const pollBuilt = buildDesktopNotificationsFromPoll({
    consoleInfo: { name: '冷开路由测试台', origin: server.origin },
    state: { cards: [], nodeEvents: [] },
    sessions: [
      {
        id: 'sess-norm-1',
        kind: 'normal',
        title: '普通排查会话',
        cwd: '/repo/demo',
        messages: [{ role: 'agent', at: '2026-12-11T05:00:00Z', text: '普通会话回复正文超过三十字以验证长文本通知与路由载荷' }],
      },
      {
        id: 'sess-design-2',
        kind: 'design',
        title: '设计评审会话',
        cwd: '/repo/demo',
        pendingPermissions: [{ id: 'perm-9', toolKind: 'edit', title: '写入设计稿', reason: '保存已批准基线' }],
        messages: [],
      },
    ],
  });
  const replyDesc = pollBuilt.descriptors.find(d => d.kind === 'session-reply');
  const permDesc = pollBuilt.descriptors.find(d => d.kind === 'permission-request');
  assert.equal(replyDesc?.route?.sessionType, 'normal', 'session-reply 通知路由必须携带 sessionType=normal');
  assert.equal(permDesc?.route?.sessionType, 'design', 'permission-request 通知路由必须携带 sessionType=design');

  // 2) 关闭标签后冷开点击通知：真实异步加载期间（即使 getURL 已提交为目标 origin、isLoading 在间隙为 false）
  // 也不得在 did-finish-load 前提前 executeJavaScript 丢失事件，必须在加载完成后注入待消费载荷并派发点击事件
  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await bindingStore.load();
  const { console: con } = await bindingStore.bindConsole({
    bindCode: server.createBinding().qrPayload,
    deviceName: 'Mac',
    consoleName: '冷开路由测试台',
  });

  const fake = createFakeElectron();
  let latestView = null;
  const OrigView = fake.electron.WebContentsView;
  fake.electron.WebContentsView = class AsyncColdOpenView extends OrigView {
    constructor(opts) {
      super(opts);
      this.currentUrl = 'about:blank';
      this.loading = false;
      this.pendingFinish = null;
      this.webContents.getURL = () => this.currentUrl;
      this.webContents.isLoading = () => this.loading;
      this.webContents.loadURL = url => {
        this.loadedUrls.push(url);
        // 模拟真实 Chromium：导航刚提交时 getURL 已变为目标 origin，但文档与模块尚未 did-finish-load，
        // 且模拟 openTab 返回时尚未完成加载（通过手动 finish 完成加载）
        this.currentUrl = url;
        this.loading = false;
        return new Promise(resolve => {
          this.pendingFinish = () => {
            this.webContents.emit('did-finish-load');
            resolve();
          };
        });
      };
      latestView = this;
    }
  };

  const desktopApp = createDesktopApp({ authenticate: async () => true, bindingStore, electron: fake.electron, pollIntervalMs: 0 });
  await desktopApp.start();
  await desktopApp.unlock();
  latestView.pendingFinish();

  await desktopApp.notifier.pollAll(); // 首轮种子

  // 关闭唯一标签页（进入 manage 页，仅保留后台通知监听）
  desktopApp.tabManager.closeTab(con.id);
  assert.equal(desktopApp.tabManager.getTab(con.id), null);
  assert.equal(desktopApp.tabManager.getUiMode(), 'manage');

  // 后台产生新的 design 会话通知
  server.setSessions({
    sessions: [{
      id: 'sess-cold-design',
      kind: 'design',
      title: '冷开设计会话',
      cwd: '/repo/demo',
      messages: [{ role: 'agent', at: '2026-12-11T05:10:00Z', text: '设计稿评审通过，请点击通知冷开标签并直达设计会话。' }],
    }],
  });
  await desktopApp.notifier.pollAll();
  assert.equal(fake.notifications.length, 1);

  // 点击通知：重新打开该控制台标签并切回 tabs 模式，但在 did-finish-load 前不得提前执行路由脚本
  fake.notifications[0].click();
  const reopenedTab = desktopApp.tabManager.getTab(con.id);
  assert.ok(reopenedTab, '点击已关闭标签的通知必须重新打开该控制台标签');
  assert.equal(desktopApp.tabManager.getUiMode(), 'tabs');
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), con.id);
  assert.equal(reopenedTab.view.loadedUrls.length, 1);
  assert.equal(reopenedTab.view.executedScripts.length, 0, '冷开标签在 did-finish-load 前不得提前派发路由脚本');

  // 冷开加载尚未完成期间若再次收到新点击路由，应只更新 pendingRoute，不得中断在途加载重复调用 loadURL
  const routeResult = desktopApp.tabManager.dispatchNotificationRoute(con.id, {
    consoleId: con.id,
    consoleOrigin: con.origin,
    route: { page: 'session', view: 'sessions', sessionId: 'sess-cold-design', sessionType: 'design' },
    targetUrl: `${con.origin}/#sessions`,
  });
  assert.equal(reopenedTab.view.loadedUrls.length, 1, '在途冷开加载期间不得重复调用 loadURL 打断导航');
  assert.equal(reopenedTab.view.executedScripts.length, 0);

  // 页面加载完成（did-finish-load）后立即派发一次路由，包含 sessionType 与冷开待消费载荷
  reopenedTab.view.pendingFinish();
  assert.equal(await routeResult, true);
  assert.equal(reopenedTab.view.executedScripts.length, 1, 'did-finish-load 后必须派发一次路由脚本');
  const script = reopenedTab.view.executedScripts[0];
  assert.match(script, /__nomotoRouteNotification/);
  assert.match(script, /"sessionId":"sess-cold-design"/);
  assert.match(script, /"sessionType":"design"/);
});

test('#1068 真机断点回归：关窗常驻+遮罩唤醒、冷开单次派发、多控制台 consoleId 校验、未绑定/无效目标提示与重复点击去重', async t => {
  const dir = makeTempDir('nomoto-notify-click-1068-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '公司控制台' });
  const serverB = await startFakeConsoleServer({ name: '家里控制台' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const store = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  await store.load();
  const { console: conA } = await store.bindConsole({ bindCode: serverA.createBinding().qrPayload, deviceName: 'Mac', consoleName: '公司控制台' });
  const { console: conB } = await store.bindConsole({ bindCode: serverB.createBinding().qrPayload, deviceName: 'Mac', consoleName: '家里控制台' });

  const fake = createFakeElectron();
  let appShowCalls = 0;
  let appFocusStealCalls = 0;
  let winMoveTopCalls = 0;
  const dialogMessages = [];
  const BaseView = fake.electron.WebContentsView;
  const BaseWin = fake.electron.BrowserWindow;
  fake.electron.app.show = () => { appShowCalls += 1; };
  fake.electron.app.focus = opts => { if (opts?.steal) appFocusStealCalls += 1; };
  fake.electron.dialog = {
    showMessageBox: async (_win, opts) => {
      dialogMessages.push(opts);
      return { response: 0 };
    },
  };
  fake.electron.BrowserWindow = class extends BaseWin {
    constructor(opts) {
      super(opts);
      this.minimized = false;
    }
    isMinimized() { return this.minimized; }
    minimize() { this.minimized = true; this.focused = false; }
    restore() { this.minimized = false; this.visible = true; }
    moveTop() { winMoveTopCalls += 1; }
  };
  fake.electron.WebContentsView = class extends BaseView {
    constructor(opts) {
      super(opts);
      this.currentUrl = 'about:blank';
      this.loadingFlag = false;
      this.focusedCount = 0;
      this.pendingFinish = null;
      this.webContents.getURL = () => this.currentUrl;
      this.webContents.isLoading = () => this.loadingFlag;
      this.webContents.isLoadingMainFrame = () => this.loadingFlag;
      this.webContents.focus = () => { this.focusedCount += 1; };
      this.webContents.loadURL = url => {
        this.loadedUrls.push(url);
        this.loadingFlag = true;
        this.currentUrl = url;
        return new Promise(resolve => {
          this.pendingFinish = () => {
            this.loadingFlag = false;
            this.webContents.emit('did-finish-load');
            resolve();
          };
        });
      };
    }
  };

  const desktopApp = createDesktopApp({
    authenticate: async () => true,
    bindingStore: store,
    electron: fake.electron,
    pollIntervalMs: 0,
    checkNotificationPermission: () => 'granted',
    dataDir: dir,
  });
  await desktopApp.start();
  await desktopApp.unlock();
  // 首开 conA 完成加载
  const tabA = desktopApp.tabManager.getTab(conA.id);
  tabA.view.pendingFinish();
  await desktopApp.notifier.pollAll(); // 首轮种子

  // 场景 1：关窗常驻菜单栏 + 打开了下载浮层 + 收到家里控制台（未开标签）的新会话通知
  desktopApp.downloadManager.setPanelOpen(true);
  assert.equal(desktopApp.downloadManager.isPanelOpen(), true);
  assert.equal(tabA.view.visible, false, '下载浮层打开时标签视图被遮挡');
  desktopApp.mainWindow.close();
  assert.equal(desktopApp.mainWindow.isVisible(), false);
  assert.equal(desktopApp.getWindowLifecycleState(), 'window-closed');

  serverB.setSessions({
    sessions: [{
      id: 'sess-b-1068',
      kind: 'normal',
      title: '家里台排查会话',
      cwd: '/repo/home',
      messages: [{ role: 'agent', at: '2026-12-15T02:00:00Z', text: '已定位问题，请点击通知查看。' }],
    }],
  });
  await desktopApp.notifier.pollConsole(conB.id);
  assert.equal(fake.notifications.length, 1);
  const notifB = fake.notifications[0];

  // 点击通知：应 unhide + 显示聚焦窗口 + 关闭下载浮层 + 切到 conB 并挂起 pendingRoute 等 did-finish-load
  notifB.click();
  assert.ok(appShowCalls >= 1, '关窗常驻点击通知必须调用 app.show 唤醒隐藏应用');
  assert.ok(appFocusStealCalls >= 1, '点击通知必须调用 app.focus({ steal: true }) 抢回前台焦点');
  assert.equal(desktopApp.mainWindow.isVisible(), true, '点击通知必须显示主窗口');
  assert.equal(desktopApp.mainWindow.isFocused(), true, '点击通知必须聚焦主窗口');
  assert.ok(winMoveTopCalls >= 1, '点击通知应置顶主窗口');
  assert.equal(desktopApp.downloadManager.isPanelOpen(), false, '点击业务通知必须关闭遮挡标签的下载浮层');
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), conB.id, '多控制台必须按 consoleId 切到家里控制台');
  const tabB = desktopApp.tabManager.getTab(conB.id);
  assert.ok(tabB);
  assert.equal(tabB.view.visible, true, '切到目标标签后 WebContentsView 必须可见');
  assert.equal(tabB.view.executedScripts.length, 0, '目标标签未加载完成前不得提前派发路由');

  // 场景 2：同一通知在冷开加载中重复点击，不得重复 loadURL；加载完成后只派发一次
  notifB.click();
  assert.equal(tabB.view.loadedUrls.length, 1, '同一通知重复点击不得重复加载标签');
  tabB.view.pendingFinish();
  assert.equal(tabB.view.executedScripts.length, 1, 'did-finish-load 后应派发且仅派发一次');
  assert.match(tabB.view.executedScripts[0], /"sessionId":"sess-b-1068"/);
  assert.equal(tabA.view.executedScripts.length, 0, '不得误路由到公司控制台标签');

  // did-finish-load 再次触发（如子资源/重复事件）也不得重复派发
  tabB.view.webContents.emit('did-finish-load');
  assert.equal(tabB.view.executedScripts.length, 1);

  // 场景 3：同一通知在已打开标签上再次重复点击，仍唤醒聚焦窗口但不重复派发路由
  desktopApp.mainWindow.minimize();
  assert.equal(desktopApp.mainWindow.isMinimized(), true);
  notifB.click();
  assert.equal(desktopApp.mainWindow.isMinimized(), false, '重复点击仍应恢复最小化窗口');
  assert.equal(desktopApp.mainWindow.isFocused(), true);
  assert.equal(tabB.view.executedScripts.length, 1, '同一通知重复点击不得重复派发打开路由');

  // 场景 4：多控制台切回公司台（窗口在后台且目标标签已打开），不重载标签并正确派发 DAG 节点路由
  desktopApp.mainWindow.blur();
  assert.equal(desktopApp.getWindowLifecycleState(), 'background');
  serverA.setState({
    cards: [],
    nodeEvents: [{
      type: 'dag.node.advance',
      outcome: 'done',
      runId: 'dagrun-a-1',
      nodeId: 'mac-notify-click-route',
      advanceId: 'adv-a-1',
      project: '/repo/company',
      summary: '节点已完成',
    }],
  });
  await desktopApp.notifier.pollConsole(conA.id);
  const notifA = fake.notifications[1];
  notifA.click();
  assert.equal(desktopApp.mainWindow.isFocused(), true);
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), conA.id);
  assert.equal(tabA.view.loadedUrls.length, 1, '已打开健康标签切换不得重载');
  assert.equal(tabA.view.executedScripts.length, 1);
  assert.match(tabA.view.executedScripts[0], /"runId":"dagrun-a-1"/);
  assert.match(tabA.view.executedScripts[0], /"nodeId":"mac-notify-click-route"/);

  // 场景 5：多控制台 consoleId 对不上时拒绝跨台派发并给出清晰提示
  const mismatchOk = await desktopApp.tabManager.dispatchNotificationRoute(conA.id, {
    consoleId: conB.id,
    route: { page: 'todos', cardId: 99 },
  });
  assert.equal(mismatchOk, false, 'consoleId 不匹配必须拒绝派发');
  assert.equal(tabA.view.executedScripts.length, 1);
  assert.equal(tabB.view.executedScripts.length, 1);
  assert.equal(desktopApp.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_MISMATCH');

  // 场景 6：目标失效/非法路由给出清晰提示且不注入错误脚本、不跳错页
  const invalidOk = await desktopApp.tabManager.dispatchNotificationRoute(conA.id, {
    consoleId: conA.id,
    route: { page: 'non-existent-page' },
  });
  assert.equal(invalidOk, false, '非法路由目标必须拒绝');
  assert.equal(tabA.view.executedScripts.length, 1, '非法路由不得向页面注入脚本');
  assert.equal(desktopApp.getStateSnapshot().notificationRouteNotice?.code, 'INVALID_ROUTE');
  assert.ok(dialogMessages.some(m => /失效|不支持/.test(m.message || '')), '目标失效时应给出清晰用户提示');

  // 场景 7：来源控制台解绑后点击旧通知，给出清晰提示、不打开已解绑标签、不跳错页
  serverB.setState({
    cards: [{ id: 777, state: 'open', title: '解绑前待办', project: 'home', createdAt: '2026-12-15T02:05:00Z' }],
    nodeEvents: [],
  });
  await desktopApp.notifier.pollConsole(conB.id);
  const staleNotifB = fake.notifications[2];
  await desktopApp.notifier.unbindAndCleanup(conB.id);
  assert.equal(store.isBound(conB.id), false);

  staleNotifB.click();
  assert.equal(desktopApp.tabManager.getTab(conB.id), null, '已解绑控制台旧通知绝不可重新打开标签');
  assert.equal(desktopApp.tabManager.getActiveConsoleId(), conA.id, '应停留在有效已绑定标签，不跳错页');
  assert.equal(desktopApp.getStateSnapshot().notificationRouteNotice?.code, 'CONSOLE_UNBOUND');
  assert.ok(dialogMessages.some(m => /未绑定|已失效/.test(m.message || '')), '来源未绑定时应给出清晰用户提示');

  // 场景 8：锁定态下派发通知路由不得绕过解锁，并给出解锁提示
  store.setSettings({ startupLockEnabled: true, startupLockPromptedVersion: 'test-version' });
  const lockedFake = createFakeElectron();
  const lockedDialogs = [];
  lockedFake.electron.dialog = { showMessageBox: async (_w, opts) => { lockedDialogs.push(opts); return { response: 0 }; } };
  const lockedApp = createDesktopApp({
    authenticate: async () => false,
    bindingStore: store,
    electron: lockedFake.electron,
    pollIntervalMs: 0,
    dataDir: dir,
  });
  await lockedApp.start();
  const lockedOk = await lockedApp.tabManager.dispatchNotificationRoute(conA.id, {
    consoleId: conA.id,
    route: { page: 'todos', cardId: 1 },
  });
  assert.equal(lockedOk, false, '未解锁时不得绕过解锁打开控制台标签');
  assert.equal(lockedApp.tabManager.getTab(conA.id), null);
  assert.equal(lockedApp.getStateSnapshot().notificationRouteNotice?.code, 'APP_LOCKED');
  assert.ok(lockedDialogs.some(m => /解锁/.test(m.message || '')));
});

test('同中转双控制台按 peerId 隔离凭证与标签，撤销单台不影响另一台', async t => {
  const dir = makeTempDir('nomoto-mac-same-relay-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const serverA = await startFakeConsoleServer({ name: '同中转主机甲', withPeer: true, peerId: 'peer_alpha' });
  const serverB = await startFakeConsoleServer({ name: '同中转主机乙', withPeer: true, peerId: 'peer_beta' });
  t.after(async () => { await serverA.close(); await serverB.close(); });

  const relayOrigin = 'https://relay.example';
  const serverByPeer = new Map([['peer_alpha', serverA], ['peer_beta', serverB]]);
  const vpnClient = {
    async bindWithOfficialCode({ bindCode, name, platform }) {
      const parsed = parseBindCode(bindCode);
      const targetServer = serverByPeer.get(parsed.peerId);
      assert.ok(targetServer, `unknown peer ${parsed.peerId}`);
      const res = await fetch(`${targetServer.origin}/api/mobile/bind`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1' },
        body: JSON.stringify({ token: parsed.token, name, platform }),
      });
      assert.equal(res.status, 201);
      return res.json();
    },
    async fetchForConsole(meta, targetPath, init = {}) {
      const targetServer = serverByPeer.get(meta.peerId);
      assert.ok(targetServer, `unknown peer ${meta.peerId}`);
      return fetch(`${targetServer.origin}${targetPath}`, init);
    },
    getRouteState() { return { state: 'relay', label: '官方兜底中转' }; },
    disconnectPeer() {},
  };

  const safeStorage = createFakeSafeStorage();
  const bindingStore = createBindingStore({ dir, safeStorage, vpnClient });
  await bindingStore.load();
  const bindA = serverA.deviceAuth.createBinding('admin', { vpn: { route: relayOrigin, peerId: 'peer_alpha', fp: 'fp-alpha' } });
  const bindB = serverB.deviceAuth.createBinding('admin', { vpn: { route: relayOrigin, peerId: 'peer_beta', fp: 'fp-beta' } });

  const { console: conA } = await bindingStore.bindConsole({ bindCode: bindA.qrPayload, deviceName: 'MacBook Pro', consoleName: '同中转主机甲' });
  const { console: conB } = await bindingStore.bindConsole({ bindCode: bindB.qrPayload, deviceName: 'MacBook Pro', consoleName: '同中转主机乙' });
  assert.equal(bindingStore.listConsoles().length, 2);
  assert.equal(conA.vpnRoute, relayOrigin);
  assert.equal(conB.vpnRoute, relayOrigin);
  assert.notEqual(conA.id, conB.id);
  assert.notEqual(conA.partition, conB.partition);

  const tokenA = bindingStore.getDeviceToken(conA.id);
  const tokenB = bindingStore.getDeviceToken(conB.id);
  assert.ok(tokenA && tokenB && tokenA !== tokenB);

  const fake = createFakeElectron();
  const tabManager = createTabManager({ bindingStore, electron: fake.electron });
  const tabA = tabManager.openTab(conA.id);
  const tabB = tabManager.openTab(conB.id);
  assert.notEqual(tabA.partition, tabB.partition);

  // 撤销同中转主机甲：甲凭证与服务端授权清除，主机乙在同中转下继续 200
  const unbindRes = await bindingStore.unbindConsole(conA.id);
  assert.equal(unbindRes.removed, true);
  assert.equal(bindingStore.isBound(conA.id), false);
  assert.equal(bindingStore.getDeviceToken(conA.id), null);
  assert.equal(bindingStore.isBound(conB.id), true);
  assert.equal(bindingStore.getDeviceToken(conB.id), tokenB);

  const afterA = await fetch(`${serverA.origin}/api/mobile/session`, { headers: { 'x-device-token': tokenA } });
  const afterB = await fetch(`${serverB.origin}/api/mobile/session`, { headers: { 'x-device-token': tokenB } });
  assert.equal(afterA.status, 401);
  assert.equal(afterB.status, 200);
  assert.equal((await afterB.json()).consoleName, '同中转主机乙');
});
