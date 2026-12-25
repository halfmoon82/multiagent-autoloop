import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createBindingStore } from '../desktop/src/binding-store.mjs';
import { createDesktopApp } from '../desktop/src/main.mjs';
import { formatAuditOriginLabel } from '../public/device.mjs';
import { listen, close } from './helpers.mjs';

const safeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: text => Buffer.from(`enc:${Buffer.from(String(text)).toString('base64')}`),
  decryptString: buf => Buffer.from(Buffer.from(buf).toString('utf8').slice(4), 'base64').toString('utf8'),
};

async function setupServer(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'unbind-audit-srv-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {}, rules: [] }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1', root, rulesFile, deviceAuth: store }, false);
  const url = await listen(server);
  t.after(() => close(server));
  return { root, store, server, url };
}

test('解绑审计记录来源通道、真实连接 IP、转发头与客户端标签，清洗控制字符且不记令牌', async t => {
  const { store, url } = await setupServer(t);
  const a = store.bindDevice({ token: store.createBinding().token, name: '旧手机', platform: 'Android' });
  const res = await fetch(`${url}/api/devices/${a.device.id}/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', 'user-agent': 'TestBrowser/1.0 (Audit Test)', 'x-forwarded-for': '203.0.113.9' },
    body: '{}',
  });
  assert.equal(res.status, 200);
  const adminAudit = store.listAudit().filter(x => x.action === 'revoke').at(-1);
  assert.equal(adminAudit.source, 'admin');
  assert.equal(adminAudit.channel, 'admin-api');
  assert.match(String(adminAudit.remoteAddress), /127\.0\.0\.1|::1/, '必须记录真实 socket 来源地址');
  assert.equal(adminAudit.forwardedFor, '203.0.113.9');
  assert.equal(adminAudit.userAgent, 'TestBrowser/1.0 (Audit Test)');
  assert.equal(adminAudit.platform, 'Android');

  // 桌面客户端真实解绑流程发出的自撤销请求带客户端标签
  const bDir = mkdtempSync(path.join(tmpdir(), 'unbind-audit-bs-'));
  t.after(() => rmSync(bDir, { recursive: true, force: true }));
  const bs = createBindingStore({ dir: bDir, safeStorage });
  await bs.load();
  const qr = store.createBinding('admin', { origin: url });
  const { console: bound } = await bs.bindConsole({ bindCode: qr.qrPayload, deviceName: 'MacBook Pro' });
  await bs.unbindConsole(bound.id);
  const selfAudit = store.listAudit().filter(x => x.action === 'revoke').at(-1);
  assert.equal(selfAudit.source, 'device');
  assert.equal(selfAudit.channel, 'self-revoke-api');
  assert.equal(selfAudit.clientTag, 'mac-desktop');
  assert.ok(selfAudit.remoteAddress);
  assert.ok(!JSON.stringify(store.listAudit()).includes(bound.deviceId + ':token'));

  // 超长字段截断与令牌字段绝不落审计
  const c = store.bindDevice({ token: store.createBinding().token, name: 'C', platform: 'Android' });
  store.revokeDevice(c.device.id, { type: 'admin', meta: { channel: 'admin-api', remoteAddress: '10.0.0.1\nspoof', userAgent: 'u'.repeat(500), token: 'secret-token-value' } });
  const metaAudit = store.listAudit().filter(x => x.action === 'revoke').at(-1);
  assert.equal(metaAudit.remoteAddress, '10.0.0.1 spoof');
  assert.ok(metaAudit.userAgent.length <= 120);
  assert.ok(!('token' in metaAudit));
});

test('审计来源展示文案人话可读且不含令牌', () => {
  assert.equal(formatAuditOriginLabel({ action: 'revoke', channel: 'admin-api', remoteAddress: '127.0.0.1' }), '管理后台接口 · 127.0.0.1');
  assert.equal(formatAuditOriginLabel({ action: 'revoke', channel: 'self-revoke-api', clientTag: 'mac-desktop', remoteAddress: '127.0.0.1' }), '客户端自解绑（mac-desktop） · 127.0.0.1');
  assert.equal(formatAuditOriginLabel({ action: 'revoke' }), '');
});

function makeFakeElectron(handlers) {
  class V { constructor(opts = {}) { this.webContents = { session: { protocol: { handle() {} } }, loadURL: async () => {}, executeJavaScript: async () => ({}), on() {}, setWindowOpenHandler() {}, isDestroyed: () => false, send() {} }; } setBounds() {} setVisible() {} }
  class W {
    constructor() { this.webContents = { send() {}, on() {}, isDestroyed: () => false }; this.contentView = { addChildView() {}, removeChildView() {} }; }
    on() {} show() {} hide() {} focus() {} moveTop() {} isMinimized() { return false; } isDestroyed() { return false; } loadFile() {}
    getContentBounds() { return { x: 0, y: 0, width: 1280, height: 800 }; }
  }
  return {
    BrowserWindow: W, WebContentsView: V,
    Tray: class { setTitle() {} setToolTip() {} setContextMenu() {} on() {} },
    Notification: class { static isSupported() { return false; } on() {} show() {} },
    Menu: { buildFromTemplate: t => ({ template: t }) },
    nativeImage: { createFromPath: () => ({ isEmpty: () => true, resize() { return this; }, setTemplateImage() {} }) },
    session: { fromPartition: () => ({ protocol: { handle() {} } }) },
    shell: { openExternal: async () => {} },
    app: { on() {}, setLoginItemSettings() {}, getLoginItemSettings: () => ({}) },
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    dialog: { showMessageBox: async () => ({ response: 0 }) },
  };
}

test('Mac 手动解绑在原生主进程强制系统验证（取消不撤销），后台 401 自动清理不弹验证', async t => {
  const { store, url } = await setupServer(t);
  const bDir = mkdtempSync(path.join(tmpdir(), 'mac-unbind-verify-'));
  t.after(() => rmSync(bDir, { recursive: true, force: true }));
  const bindingStore = createBindingStore({ dir: bDir, safeStorage });
  await bindingStore.load();
  const qr = store.createBinding('admin', { origin: url });
  const { console: bound } = await bindingStore.bindConsole({ bindCode: qr.qrPayload, deviceName: '我的 Mac' });

  let authOk = true;
  let authCalls = 0;
  const handlers = new Map();
  const app = createDesktopApp({
    bindingStore, electron: makeFakeElectron(handlers), pollIntervalMs: 0,
    authenticate: async () => { authCalls += 1; return authOk; },
  });
  await app.start();
  t.after(() => app.quit());
  await app.unlock(); // 会话已解锁进入管理页
  authCalls = 0;
  const ev = { sender: app.mainWindow.webContents };

  // 手动解绑：取消验证 -> 保留绑定
  authOk = false;
  const denyRes = await handlers.get('desktop:unbind-console')(ev, bound.id);
  assert.equal(denyRes.removed, false);
  assert.equal(denyRes.ok, false);
  assert.match(String(denyRes.error), /未完成验证/);
  assert.equal(authCalls, 1, '已解锁状态下手动解绑仍必须重新做一次系统验证');
  assert.equal(bindingStore.isBound(bound.id), true, '验证取消后本地绑定仍在');
  assert.equal(store.listDevices().find(d => d.id === bound.deviceId)?.status, 'authorized', '服务端授权也未被撤销');

  // 验证通过 -> 正常解绑
  authOk = true;
  const okRes = await handlers.get('desktop:unbind-console')(ev, bound.id);
  assert.equal(okRes.removed, true);
  assert.equal(bindingStore.isBound(bound.id), false);
  assert.equal(authCalls, 2);

  // 自动清理路径（后台探活收到 401）不得调起系统验证
  const qr2 = store.createBinding('admin', { origin: url });
  const { console: bound2 } = await bindingStore.bindConsole({ bindCode: qr2.qrPayload, deviceName: '自动清理机' });
  authOk = false;
  authCalls = 0;
  await app.notifier.unbindAndCleanup(bound2.id);
  assert.equal(authCalls, 0, '后台自动清理不弹系统验证');
  assert.equal(bindingStore.isBound(bound2.id), false);
});
