// settings-notify-ui：通知偏好 = 总开关 + 按控制台开关（设计稿 app-notify-prefs）。
// 假 DOM + 假 fetch：总开关置灰联动、按控制台开关往返、离线暂存恢复补报、解绑设备不出现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as feature from '../mobile/src/features/notifications/bridge.mjs';
import { mount, CONSOLE_PREFS_KEY } from '../mobile/app/www/pages/notify.mjs';
import { consoleIdForPeer, consoleTokenKey } from '../mobile/app/www/shell.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createAppVpnHost } from '../src/app-vpn.mjs';
import { createConsoleServer } from '../src/server.mjs';

const TMP_BASE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.tmp');

const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };
function makeNode(tag = 'div') {
  return {
    tag, className: '', children: [], attrs: {}, listeners: {}, textContent: '',
    setAttribute(k, v) { this.attrs[k] = String(v); },
    addEventListener(t, fn) { (this.listeners[t] ||= []).push(fn); },
    replaceChildren(...kids) { this.children = kids; },
    appendChild(kid) { this.children.push(kid); return kid; },
    async click() { if ('disabled' in this.attrs) return; for (const fn of this.listeners.click || []) await fn(); },
  };
}
const all = (n, out = []) => { for (const c of n.children) { out.push(c); all(c, out); } return out; };
const text = n => [n, ...all(n)].map(x => x.textContent).join(' ');
function setupDoc() {
  const root = makeNode();
  return { root, doc: { getElementById: id => (id === 'notify-root' ? root : null), createElement: tag => makeNode(tag) } };
}
const switches = root => all(root).filter(n => n.tag === 'button' && n.attrs['data-origin']);
const master = root => root.children[0];

function keyedStorage() {
  const data = new Map();
  return { data, get: key => Promise.resolve(data.has(key) ? data.get(key) : null), set(key, v) { data.set(key, v); return Promise.resolve(); } };
}
// 假控制台网络：每个 origin 可独立断线/撤销，记录收到的 PUT。
function fakeNet() {
  const net = { down: new Set(), revoked: new Set(), puts: [], remote: {} };
  net.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (net.down.has(u.origin)) throw new Error('network');
    const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
    if (net.revoked.has(u.origin)) return reply(403, { error: '设备未授权或已解除授权' });
    assert.equal(u.pathname, '/api/mobile/notify-prefs');
    assert.ok(init.headers['x-device-token'], '带设备凭证');
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      net.puts.push({ origin: u.origin, body });
      const r = (net.remote[u.origin] ||= { master: true, console: true });
      if (body.master !== undefined) r.master = body.master;
      if (body.consoles?.[u.origin] !== undefined) r.console = body.consoles[u.origin];
    }
    const r = (net.remote[u.origin] ||= { master: true, console: true });
    return reply(200, { master: r.master, consoles: { [u.origin]: r.console } });
  };
  return net;
}
function build({ consoles, net = fakeNet(), storage = keyedStorage() } = {}) {
  const { doc, root } = setupDoc();
  const list = consoles || [
    { origin: 'https://a.example', name: '台式机（书房）', current: true },
    { origin: 'https://b.example', name: '笔记本', current: false },
  ];
  const listeners = new Set();
  const hub = { available: true, list: () => list, current: () => list.find(c => c.current)?.origin || null, subscribe: fn => { listeners.add(fn); return () => listeners.delete(fn); } };
  const win = { AutoloopSecureStorage: storage };
  // 非当前控制台的凭证走按键安全存储（AutoloopConsoleStorage）
  const keyedPlugin = {
    async nativeGet({ key }) { return { value: `tok:${key}` }; },
    async nativeSet() { return {}; }, async nativeRemove() { return {}; },
  };
  win.AutoloopConsoleStorage = keyedPlugin;
  const timers = [];
  const ctx = {
    state: { phase: 'locked', connection: 'offline', needsBind: false, canShowMain() { return false; } },
    hooks: { notify: {}, consoles: hub },
    client: { tokenStore: { get: async () => 'tok-current' }, api: async () => ({}) },
  };
  const dispose = mount(ctx, { doc, win, feature, setTimer: fn => { timers.push(fn); return timers.length; }, clearTimer() {}, fetchImpl: net.fetch });
  return { root, net, storage, list, timers, dispose, listeners, hub };
}

test('notification settings translate on language change and preserve console names', async () => {
  const { setLang } = await import('../mobile/app/www/i18n.mjs');
  globalThis.localStorage = { setItem() {} };
  const h = build();
  try {
    await flush();
    setLang('en');
    assert.match(text(h.root), /System notifications: on/i);
    assert.match(text(h.root), /台式机（书房）/);
    assert.match(text(h.root), /Sending notifications/i);
    setLang('zh');
    assert.match(text(h.root), /系统通知：已开启/);
  } finally {
    h.dispose();
    setLang('zh');
    delete globalThis.localStorage;
  }
});

test('列表：每台已绑定控制台一行，显示名称+origin，解绑设备不出现', async () => {
  const h = build();
  await flush();
  assert.equal(switches(h.root).length, 2);
  const t = text(h.root);
  assert.match(t, /台式机（书房）/); assert.match(t, /https:\/\/a\.example/); assert.match(t, /笔记本/);
  // 控制台侧撤销授权（403）：该行不再出现
  h.net.revoked.add('https://b.example');
  await switches(h.root)[1].click(); // 非当前控制台只在用户改动时通讯；403 = 本机已被解除授权
  await flush();
  assert.equal(switches(h.root).length, 1);
  assert.doesNotMatch(text(h.root), /笔记本/);
});

test('共用中转地址的主机按各自 peer 通道更新通知偏好', async () => {
  const origin = 'https://relay.example';
  const serverOrigins = {
    con_aaaaaaaaaaaaaaaa: 'https://127.0.0.1:50761',
    con_bbbbbbbbbbbbbbbb: 'https://127.0.0.1:50762',
  };
  const remote = {};
  const h = build({ consoles: [
    { origin, name: 'A', peerId: 'peer_a', consoleId: 'con_aaaaaaaaaaaaaaaa', current: true },
    { origin, name: 'B', peerId: 'peer_b', consoleId: 'con_bbbbbbbbbbbbbbbb', current: false },
  ] });
  const calls = [];
  h.hub.current = () => 'con_aaaaaaaaaaaaaaaa';
  h.hub.fetchForConsole = async (entry, _path, init) => {
    const ownOrigin = serverOrigins[entry.consoleId];
    const r = (remote[entry.consoleId] ||= { master: true, console: true });
    const parsed = init.body ? JSON.parse(init.body) : null;
    calls.push({ id: entry.consoleId, token: init.headers['x-device-token'], method: init.method, body: parsed });
    if (init.method === 'PUT' && parsed) {
      if (typeof parsed.master === 'boolean') r.master = parsed.master;
      if (typeof parsed.consoles?.[ownOrigin] === 'boolean') r.console = parsed.consoles[ownOrigin];
    }
    return { ok: true, status: 200, json: async () => ({ master: r.master, consoles: { [ownOrigin]: r.console } }) };
  };
  await flush();
  assert.equal(switches(h.root).length, 2);
  await switches(h.root)[1].click();
  await flush();
  assert.ok(calls.some(c => c.id === 'con_bbbbbbbbbbbbbbbb' && c.method === 'PUT' && c.token.includes(':device-token') && c.body?.consoles?.[serverOrigins.con_bbbbbbbbbbbbbbbb] === false));
  assert.equal(remote.con_bbbbbbbbbbbbbbbb.console, false);
  assert.equal(switches(h.root)[1].attrs['aria-pressed'], 'false');
  assert.equal(switches(h.root)[0].attrs['aria-pressed'], 'true');
});

function legacyPeerPrefs({ ambiguous = false, offline = false, pending = true, identity = null } = {}) {
  const origin = 'https://relay.example';
  const serverOrigin = 'https://127.0.0.1:50761';
  const consoleId = 'con_aaaaaaaaaaaaaaaa';
  const storage = keyedStorage();
  const saved = { on: { [origin]: false }, pending: pending ? { [origin]: { on: false, master: false } } : {} };
  if (identity) {
    saved.on[consoleId] = identity.on;
    saved.pending[consoleId] = identity;
  }
  storage.data.set(CONSOLE_PREFS_KEY, JSON.stringify(saved));
  const consoles = [{ origin, consoleId, peerId: 'peer_a', current: true }];
  if (ambiguous) consoles.push({ origin, consoleId: 'con_bbbbbbbbbbbbbbbb', peerId: 'peer_b', current: false });
  const h = build({ consoles, storage });
  const calls = [];
  const remote = {};
  h.hub.current = () => consoleId;
  h.hub.fetchForConsole = async (entry, _path, init) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ consoleId: entry.consoleId, method: init.method, body });
    if (offline) throw new Error('offline');
    const r = (remote[entry.consoleId] ||= { master: true, console: true });
    if (init.method === 'PUT' && body) {
      if (typeof body.master === 'boolean') r.master = body.master;
      if (typeof body.consoles?.[serverOrigin] === 'boolean') r.console = body.consoles[serverOrigin];
    }
    return { ok: true, status: 200, json: async () => ({ master: r.master, consoles: { [serverOrigin]: r.console } }) };
  };
  return { ...h, origin, serverOrigin, consoleId, calls, remote, saved: () => JSON.parse(storage.data.get(CONSOLE_PREFS_KEY)) };
}

test('升级：唯一 peer 的旧地址偏好先补报，再清空待报记录', async () => {
  const h = legacyPeerPrefs();
  await flush();
  assert.deepEqual(h.calls, [
    { consoleId: h.consoleId, method: 'GET', body: null },
    { consoleId: h.consoleId, method: 'PUT', body: { master: false, consoles: { [h.serverOrigin]: false } } },
  ]);
  assert.deepEqual(h.saved(), { on: { [h.consoleId]: false }, pending: {} });
  assert.equal(switches(h.root)[0].attrs['aria-pressed'], 'false');
  h.dispose();
});

test('升级：只有旧本机开关也不会被远端旧开启值覆盖', async () => {
  const h = legacyPeerPrefs({ pending: false });
  await flush();
  const puts = h.calls.filter(c => c.method === 'PUT');
  assert.equal(puts.length, 1);
  assert.deepEqual(puts[0]?.body, { consoles: { [h.serverOrigin]: false } });
  assert.deepEqual(h.saved(), { on: { [h.consoleId]: false }, pending: {} });
  h.dispose();
});

test('升级：离线迁移结果重挂载仍保留，恢复后补报', async () => {
  const h = legacyPeerPrefs({ offline: true });
  await flush();
  assert.deepEqual(h.saved(), { on: { [h.consoleId]: false }, pending: { [h.consoleId]: { on: false, master: false } } });
  h.dispose();
  const next = build({ consoles: h.list, storage: h.storage });
  next.hub.current = () => h.consoleId;
  const puts = [];
  const remote = { master: true, console: true };
  next.hub.fetchForConsole = async (_entry, _path, init) => {
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      puts.push(body);
      if (typeof body.master === 'boolean') remote.master = body.master;
      if (typeof body.consoles?.[h.serverOrigin] === 'boolean') remote.console = body.consoles[h.serverOrigin];
    }
    return { ok: true, status: 200, json: async () => ({ master: remote.master, consoles: { [h.serverOrigin]: remote.console } }) };
  };
  await flush();
  assert.deepEqual(puts, [{ master: false, consoles: { [h.serverOrigin]: false } }]);
  assert.deepEqual(h.saved().pending, {});
  next.dispose();
});

test('升级：共用地址保留旧记录且定时补报不猜目标，唯一后再迁移', async () => {
  const h = legacyPeerPrefs({ ambiguous: true });
  await flush();
  await assert.doesNotReject(async () => { for (const timer of h.timers) await timer(); await flush(); });
  assert.equal(h.calls.filter(c => c.method === 'PUT').length, 0);
  assert.deepEqual(h.saved().pending[h.origin], { on: false, master: false });
  assert.equal(h.saved().on[h.origin], false);
  h.list.pop();
  for (const timer of h.timers) await timer();
  await flush();
  assert.deepEqual(h.calls.filter(c => c.method === 'PUT'), [{ consoleId: h.consoleId, method: 'PUT', body: { master: false, consoles: { [h.serverOrigin]: false } } }]);
  assert.deepEqual(h.saved(), { on: { [h.consoleId]: false }, pending: {} });
  h.dispose();
});

test('升级：身份键已有的较新设置优先于旧地址设置', async () => {
  const h = legacyPeerPrefs({ identity: { on: true, master: true } });
  await flush();
  assert.deepEqual(h.calls.find(c => c.method === 'PUT')?.body, { master: true, consoles: { [h.serverOrigin]: true } });
  assert.deepEqual(h.saved(), { on: { [h.consoleId]: true }, pending: {} });
  h.dispose();
});

test('升级：列表暂缺时保留旧记录，定时补报不抛错', async () => {
  const h = legacyPeerPrefs();
  const [entry] = h.list.splice(0);
  await flush();
  for (const timer of h.timers) await timer();
  await flush();
  assert.deepEqual(h.calls, []);
  assert.deepEqual(h.saved().pending[h.origin], { on: false, master: false });
  h.list.push(entry);
  for (const timer of h.timers) await timer();
  await flush();
  assert.deepEqual(h.calls.find(c => c.method === 'PUT')?.body, { master: false, consoles: { [h.serverOrigin]: false } });
  assert.deepEqual(h.saved().pending, {});
  h.dispose();
});

test('按控制台开关往返：关闭上报 false、不解绑；再开恢复', async () => {
  const h = build();
  await flush();
  const [a] = switches(h.root);
  assert.equal(a.attrs['aria-pressed'], 'true');
  await a.click(); await flush();
  assert.deepEqual(h.net.puts.at(-1), { origin: 'https://a.example', body: { consoles: { 'https://a.example': false } } });
  assert.equal(switches(h.root)[0].attrs['aria-pressed'], 'false');
  assert.match(text(h.root), /已屏蔽该控制台推送/);
  assert.equal(switches(h.root).length, 2, '屏蔽不解绑');
  await switches(h.root)[0].click(); await flush();
  assert.deepEqual(h.net.puts.at(-1).body, { consoles: { 'https://a.example': true } });
  assert.equal(switches(h.root)[0].attrs['aria-pressed'], 'true');
});

test('总开关关闭：列表置灰不可点，并上报 master=false；开启后恢复', async () => {
  const h = build();
  await flush();
  await master(h.root).click(); await flush();
  assert.match(master(h.root).textContent, /已关闭/);
  const sws = switches(h.root);
  assert.ok(sws.every(s => 'disabled' in s.attrs && /disabled/.test(s.className)), '全部置灰');
  assert.match(text(h.root), /已被总开关停用/);
  const before = h.net.puts.length;
  await sws[0].click(); await flush();
  assert.equal(h.net.puts.length, before, '置灰后点击无效');
  assert.deepEqual(h.net.puts.filter(p => p.body.master === false).map(p => p.origin).sort(), ['https://a.example', 'https://b.example']);
  await master(h.root).click(); await flush();
  assert.ok(switches(h.root).every(s => !('disabled' in s.attrs)));
});

test('离线暂存：改动不弹错，行内显示「离线，恢复后生效」，恢复连接后自动补报', async () => {
  const h = build();
  await flush();
  h.net.down.add('https://b.example');
  await switches(h.root)[1].click(); await flush();
  assert.match(text(h.root), /离线，恢复后生效/);
  assert.equal(switches(h.root)[1].attrs['aria-pressed'], 'false', '本地状态已变');
  assert.equal(h.net.puts.filter(p => p.origin === 'https://b.example').length, 0);
  assert.match(h.storage.data.get(CONSOLE_PREFS_KEY), /pending/, '暂存落安全存储');
  h.net.down.delete('https://b.example');
  await h.timers[0](); await flush(); // 既有重连口径：定时检查里补报
  assert.deepEqual(h.net.puts.filter(p => p.origin === 'https://b.example').at(-1).body, { consoles: { 'https://b.example': false } });
  assert.doesNotMatch(text(h.root), /离线，恢复后生效/);
  assert.deepEqual(JSON.parse(h.storage.data.get(CONSOLE_PREFS_KEY)).pending, {});
});

test('重启后暂存仍在：重新挂载后补报', async () => {
  const storage = keyedStorage();
  const net = fakeNet();
  const h1 = build({ storage, net });
  await flush();
  net.down.add('https://a.example');
  await switches(h1.root)[0].click(); await flush();
  h1.dispose();
  net.down.clear();
  const h2 = build({ storage, net });
  await flush();
  assert.deepEqual(net.puts.at(-1), { origin: 'https://a.example', body: { consoles: { 'https://a.example': false } } });
  assert.equal(switches(h2.root)[0].attrs['aria-pressed'], 'false');
});

test('渲染只用 textContent：恶意名称不被当作 HTML', async () => {
  const h = build({ consoles: [{ origin: 'https://a.example', name: '<img src=x onerror=alert(1)>', current: true }] });
  await flush();
  assert.match(text(h.root), /<img src=x/);
  const src = readFileSync(new URL('../mobile/app/www/pages/notify.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /innerHTML|outerHTML|insertAdjacentHTML/);
});

test('控制台列表读取失败：显示既有错误口径，总开关仍可用', async () => {
  const { doc, root } = setupDoc();
  const ctx = { state: { canShowMain: () => false }, hooks: { notify: {}, consoles: { list() { throw new Error('boom'); } } }, client: {} };
  mount(ctx, { doc, win: {}, feature, setTimer: () => 1, clearTimer() {} });
  await flush();
  assert.match(text(root), /读取控制台列表失败/);
  assert.match(master(root).textContent, /系统通知/);
});

test('无按键安全存储：偏好仅保留会话内存值，不抛错', async () => {
  const { doc, root } = setupDoc();
  const net = fakeNet();
  const list = [{ origin: 'https://a.example', name: 'A', current: true }];
  const ctx = { state: { canShowMain: () => false }, hooks: { notify: {}, consoles: { list: () => list, current: () => 'https://a.example' } }, client: { tokenStore: { get: async () => 't' } } };
  mount(ctx, { doc, win: {}, feature, setTimer: () => 1, clearTimer() {}, fetchImpl: net.fetch });
  await flush();
  await switches(root)[0].click(); await flush();
  assert.equal(switches(root)[0].attrs['aria-pressed'], 'false');
});

test('数据隔离：挂载只读当前控制台，非当前控制台在用户改动前不发请求', async () => {
  const urls = [];
  const net = fakeNet();
  const spy = (url, init) => { urls.push(new URL(url).origin); return net.fetch(url, init); };
  const { doc, root } = setupDoc();
  const list = [{ origin: 'https://a.example', name: 'A', current: true }, { origin: 'https://b.example', name: 'B', current: false }];
  const ctx = { state: { canShowMain: () => false }, hooks: { notify: {}, consoles: { list: () => list, current: () => 'https://a.example' } }, client: { tokenStore: { get: async () => 't' } } };
  mount(ctx, { doc, win: { AutoloopConsoleStorage: { async nativeGet({ key }) { return { value: `tok:${key}` }; } } }, feature, setTimer: () => 1, clearTimer() {}, fetchImpl: spy });
  await flush();
  assert.deepEqual([...new Set(urls)], ['https://a.example']);
  await switches(root)[1].click(); await flush();
  assert.ok(urls.includes('https://b.example'), '用户改动 B 后才向 B 上报');
});

async function startRealAppVpnConsole(t, consoleName = '家里主力控制台') {
  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(path.join(TMP_BASE, 'notify-prefs-vpn-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = store.createBinding('admin');
  const { deviceToken } = store.consumeBinding({
    qrPayload: binding.qrPayload,
    name: '测试手机',
    platform: 'Android',
  });
  store.setPushToken(deviceToken, { platform: 'hms', token: 'push-token-12345678' });
  const consoleServer = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'test-owner-secret',
    host: '127.0.0.1',
    root,
    deviceAuth: store,
    consoleName,
  });
  await new Promise(resolve => consoleServer.listen(0, '127.0.0.1', resolve));
  const consolePort = consoleServer.address().port;
  t.after(() => new Promise(resolve => consoleServer.close(() => resolve())));
  const appVpn = createAppVpnHost({
    root,
    consolePort,
    deviceAuth: store,
    enableLanBridge: true,
    lanBindHost: '127.0.0.1',
  });
  const started = await appVpn.start();
  t.after(() => appVpn.stop());
  return { store, deviceToken, consolePort, lanOrigin: started.lanOrigin, peerId: appVpn.identity.peerId };
}

function mountRealVpnNotify({ consoles, storage = keyedStorage(), tokenByConsoleId, lanByConsoleId }) {
  const { doc, root } = setupDoc();
  const currentId = consoles.find(c => c.current)?.consoleId || null;
  const hub = {
    available: true,
    list: () => consoles,
    current: () => currentId,
    subscribe: () => () => {},
    fetchForConsole: (entry, targetPath, init) => fetch(new URL(targetPath, lanByConsoleId[entry.consoleId]), init),
  };
  const win = {
    AutoloopSecureStorage: storage,
    AutoloopConsoleStorage: {
      async nativeGet({ key }) {
        const hit = consoles.find(c => consoleTokenKey(c.origin, c.peerId) === key);
        return { value: hit ? tokenByConsoleId[hit.consoleId] : null };
      },
      async nativeSet() { return {}; },
      async nativeRemove() { return {}; },
    },
  };
  const ctx = {
    state: { phase: 'locked', connection: 'offline', needsBind: false, canShowMain: () => false },
    hooks: { notify: {}, consoles: hub },
    client: { tokenStore: { get: async () => (currentId ? tokenByConsoleId[currentId] : null) }, api: async () => ({}) },
  };
  const dispose = mount(ctx, { doc, win, feature, setTimer: () => 1, clearTimer() {}, fetchImpl: fetch });
  return { root, storage, dispose, saved: () => JSON.parse(storage.data.get(CONSOLE_PREFS_KEY) || '{"on":{},"pending":{}}') };
}

test('真实 app-vpn 转发：当前与非当前 peer 静音往返写入服务端 prefs.console=false，重挂载后仍保持关闭', async t => {
  const a = await startRealAppVpnConsole(t, '主力主机');
  const b = await startRealAppVpnConsole(t, '公司主机');
  const consoleA = consoleIdForPeer(a.peerId);
  const consoleB = consoleIdForPeer(b.peerId);
  const consoles = [
    { origin: 'https://relay.example', name: '主力主机', peerId: a.peerId, consoleId: consoleA, current: true },
    { origin: 'https://relay.example', name: '公司主机', peerId: b.peerId, consoleId: consoleB, current: false },
  ];
  const tokenByConsoleId = { [consoleA]: a.deviceToken, [consoleB]: b.deviceToken };
  const lanByConsoleId = { [consoleA]: a.lanOrigin, [consoleB]: b.lanOrigin };
  const storage = keyedStorage();

  const first = mountRealVpnNotify({ consoles, storage, tokenByConsoleId, lanByConsoleId });
  await new Promise(r => setTimeout(r, 40));
  await flush();
  await switches(first.root)[0].click();
  await switches(first.root)[1].click();
  await new Promise(r => setTimeout(r, 60));
  await flush();

  assert.equal(a.store.listPushTargets()[0].prefs.console, false, '当前控制台服务端 prefs.console 应为 false');
  assert.equal(b.store.listPushTargets()[0].prefs.console, false, '非当前 peer 服务端 prefs.console 应为 false');
  assert.deepEqual(first.saved(), { on: { [consoleA]: false, [consoleB]: false }, pending: {} });
  first.dispose();

  const second = mountRealVpnNotify({ consoles, storage, tokenByConsoleId, lanByConsoleId });
  await new Promise(r => setTimeout(r, 40));
  await flush();
  assert.equal(switches(second.root)[0].attrs['aria-pressed'], 'false', '重挂载后当前控制台仍为关闭');
  assert.equal(switches(second.root)[1].attrs['aria-pressed'], 'false', '重挂载后非当前控制台仍为关闭');
  assert.deepEqual(second.saved().on, { [consoleA]: false, [consoleB]: false });

  await switches(second.root)[0].click();
  await new Promise(r => setTimeout(r, 60));
  await flush();
  assert.equal(a.store.listPushTargets()[0].prefs.console, true, '重新开启后服务端 prefs.console 恢复 true');
  assert.equal(switches(second.root)[0].attrs['aria-pressed'], 'true');
  second.dispose();
});

test('真实 app-vpn 转发：旧 origin 键 on=false 迁移写入服务端 prefs.console=false，第二次挂载不回跳为 true', async t => {
  const host = await startRealAppVpnConsole(t, '书房主机');
  const consoleId = consoleIdForPeer(host.peerId);
  const relayOrigin = 'https://relay.example';
  const consoles = [{ origin: relayOrigin, name: '书房主机', peerId: host.peerId, consoleId, current: true }];
  const storage = keyedStorage();
  storage.data.set(CONSOLE_PREFS_KEY, JSON.stringify({ on: { [relayOrigin]: false }, pending: {} }));

  const first = mountRealVpnNotify({
    consoles,
    storage,
    tokenByConsoleId: { [consoleId]: host.deviceToken },
    lanByConsoleId: { [consoleId]: host.lanOrigin },
  });
  await new Promise(r => setTimeout(r, 60));
  await flush();
  assert.equal(host.store.listPushTargets()[0].prefs.console, false, '迁移补报后服务端 prefs.console 应为 false');
  assert.deepEqual(first.saved(), { on: { [consoleId]: false }, pending: {} });
  first.dispose();

  const second = mountRealVpnNotify({
    consoles,
    storage,
    tokenByConsoleId: { [consoleId]: host.deviceToken },
    lanByConsoleId: { [consoleId]: host.lanOrigin },
  });
  await new Promise(r => setTimeout(r, 60));
  await flush();
  assert.equal(switches(second.root)[0].attrs['aria-pressed'], 'false', '第二次挂载后开关不得被覆盖为 true');
  assert.equal(second.saved().on[consoleId], false);
  second.dispose();
});

test('PUT 响应值与所设不一致时保留 pending 与旧值，重挂载不被远端 true 覆盖', async () => {
  const origin = 'https://relay.example';
  const serverOrigin = 'https://127.0.0.1:50761';
  const consoleId = 'con_4444444444444444';
  const storage = keyedStorage();
  storage.data.set(CONSOLE_PREFS_KEY, JSON.stringify({ on: { [origin]: false }, pending: {} }));
  const consoles = [{ origin, name: '异常网关主机', peerId: 'peer_bad', consoleId, current: true }];

  const first = build({ consoles, storage });
  first.hub.current = () => consoleId;
  first.hub.fetchForConsole = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ master: true, consoles: { [serverOrigin]: true } }),
  });
  await flush();
  assert.deepEqual(JSON.parse(storage.data.get(CONSOLE_PREFS_KEY)), {
    on: { [consoleId]: false },
    pending: { [consoleId]: { on: false } },
  });
  first.dispose();

  const second = build({ consoles, storage });
  second.hub.current = () => consoleId;
  second.hub.fetchForConsole = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ master: true, consoles: { [serverOrigin]: true } }),
  });
  await flush();
  assert.equal(switches(second.root)[0].attrs['aria-pressed'], 'false');
  assert.deepEqual(JSON.parse(storage.data.get(CONSOLE_PREFS_KEY)), {
    on: { [consoleId]: false },
    pending: { [consoleId]: { on: false } },
  });
  second.dispose();

  const remote = { master: true, console: true };
  const third = build({ consoles, storage });
  third.hub.current = () => consoleId;
  third.hub.fetchForConsole = async (_entry, _path, init) => {
    if (init.method === 'PUT') {
      const body = JSON.parse(init.body);
      if (typeof body.consoles?.[serverOrigin] === 'boolean') remote.console = body.consoles[serverOrigin];
    }
    return { ok: true, status: 200, json: async () => ({ master: remote.master, consoles: { [serverOrigin]: remote.console } }) };
  };
  await flush();
  assert.equal(remote.console, false);
  assert.deepEqual(JSON.parse(storage.data.get(CONSOLE_PREFS_KEY)), { on: { [consoleId]: false }, pending: {} });
  third.dispose();
});
