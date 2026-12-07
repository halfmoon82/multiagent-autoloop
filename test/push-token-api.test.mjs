import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

const base = { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1' };
const JSON_HEADERS = { 'content-type': 'application/json' };
const PUSH_TOKEN = 'huawei-push-token-1234567890';

async function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'push-token-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'device-auth.json');
  const store = createDeviceStore({ file });
  const qr = store.createBinding();
  const { device, deviceToken } = store.bindDevice({ token: qr.token, name: 'Mate', platform: 'HarmonyOS' });
  const server = createConsoleServer({ ...base, root, deviceAuth: store });
  const url = await listen(server);
  t.after(() => close(server));
  const call = (method, p, body, token = deviceToken) => fetch(`${url}${p}`, {
    method, headers: { ...JSON_HEADERS, ...(token ? { 'x-device-token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { store, file, device, deviceToken, call, origin: new URL(url).origin };
}

test('注册 push token：落盘绑定设备，公开结构与审计不含 token 明文', async t => {
  const { store, file, device, call } = await setup(t);
  const res = await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' });
  assert.equal(res.status, 200);
  assert.ok(!JSON.stringify(await res.json()).includes(PUSH_TOKEN));
  assert.ok(!Object.keys(store.listDevices()[0]).some(k => /push/i.test(k)), '公开结构不含 push 字段');
  assert.ok(!JSON.stringify(store.listAudit()).includes(PUSH_TOKEN));
  assert.deepEqual(store.listPushTargets().map(x => [x.id, x.pushToken]), [[device.id, PUSH_TOKEN]]);
  assert.ok(readFileSync(file, 'utf8').includes(PUSH_TOKEN));
});

test('注销 push token 后不再是推送目标', async t => {
  const { store, call } = await setup(t);
  await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' });
  assert.equal((await call('DELETE', '/api/mobile/push-token')).status, 200);
  assert.deepEqual(store.listPushTargets(), []);
});

test('解除授权即失效：token 被清除，同一凭据不能再注册', async t => {
  const { store, device, call, deviceToken } = await setup(t);
  await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' });
  store.revokeDevice(device.id);
  assert.deepEqual(store.listPushTargets(), []);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' }, deviceToken)).status, 401);
});

test('未带/错误设备凭据 401；token 非法 400；不支持的通道 400', async t => {
  const { call } = await setup(t);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' }, null)).status, 401);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' }, 'bad')).status, 401);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: 'x y', platform: 'hms' })).status, 400);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'fcm' })).status, 400);
});

test('同一 push token 换绑到另一台设备时，旧设备不再重复推送', async t => {
  const { store, call } = await setup(t);
  await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' });
  const qr = store.createBinding();
  const second = store.bindDevice({ token: qr.token, name: 'Mate2', platform: 'HarmonyOS' });
  await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' }, second.deviceToken);
  assert.deepEqual(store.listPushTargets().map(x => x.id), [second.device.id]);
});

test('通知偏好（Spec §3 notify-prefs）：缺省全开；consoles 只含本控制台自身；局部更新保留其他项；非布尔 400；设备间互不影响', async t => {
  const { store, call, origin } = await setup(t);
  assert.deepEqual(await (await call('GET', '/api/mobile/notify-prefs')).json(), { master: true, consoles: { [origin]: true } });
  const put = await call('PUT', '/api/mobile/notify-prefs', { consoles: { [origin]: false } });
  assert.deepEqual(await put.json(), { master: true, consoles: { [origin]: false } });
  const master = await call('PUT', '/api/mobile/notify-prefs', { master: false });
  assert.deepEqual(await master.json(), { master: false, consoles: { [origin]: false } }, '只改 master 不动本控制台位');
  assert.equal((await call('PUT', '/api/mobile/notify-prefs', { master: 'no' })).status, 400);
  assert.equal((await call('PUT', '/api/mobile/notify-prefs', { consoles: { [origin]: 'off' } })).status, 400);
  const qr = store.createBinding();
  const other = store.bindDevice({ token: qr.token, name: 'Other', platform: 'Android' });
  assert.deepEqual(await (await call('GET', '/api/mobile/notify-prefs', undefined, other.deviceToken)).json(), { master: true, consoles: { [origin]: true } });
});

test('通知偏好：App 上报其他控制台的位被忽略，只存本控制台自身', async t => {
  const { call, origin } = await setup(t);
  const res = await call('PUT', '/api/mobile/notify-prefs', { consoles: { 'https://other.example.com': false, [origin]: true } });
  assert.deepEqual(await res.json(), { master: true, consoles: { [origin]: true } });
});

test('旧草案路由与写法不再提供：notification-prefs 404，PUT push-token 404', async t => {
  const { call } = await setup(t);
  assert.equal((await call('GET', '/api/mobile/notification-prefs')).status, 404);
  assert.equal((await call('PUT', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' })).status, 404);
});

test('偏好与来源控制台随目标列表输出，供分发器过滤与标注', async t => {
  const { store, call, origin } = await setup(t);
  await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms' });
  await call('PUT', '/api/mobile/notify-prefs', { master: false });
  const [target] = store.listPushTargets();
  assert.deepEqual(target.prefs, { master: false, console: true });
  assert.equal(target.origin, origin);
});

test('设备登记的控制台名称随推送目标保存', async t => {
  const { store, call } = await setup(t);
  assert.equal((await call('POST', '/api/mobile/push-token', { token: PUSH_TOKEN, platform: 'hms', consoleName: '书房' })).status, 200);
  assert.equal(store.listPushTargets()[0].consoleName, '书房');
});

test('server 暴露 pushDispatcher：华为凭据未配置时停用', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'push-token-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const off = createConsoleServer({ ...base, root });
  assert.equal(off.pushDispatcher.enabled, false);
  const on = createConsoleServer({ ...base, root, huaweiPush: { clientId: 'a', clientSecret: 'b', appId: 'a', tokenUrl: 'https://x/t', apiBase: 'https://x' } });
  assert.equal(on.pushDispatcher.enabled, true);
});
