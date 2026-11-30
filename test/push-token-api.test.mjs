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
  return { store, file, device, deviceToken, call };
}

test('注册 push token：落盘绑定设备，公开结构与审计不含 token 明文', async t => {
  const { store, file, device, call } = await setup(t);
  const res = await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN });
  assert.equal(res.status, 200);
  assert.ok(!JSON.stringify(await res.json()).includes(PUSH_TOKEN));
  assert.ok(!Object.keys(store.listDevices()[0]).some(k => /push/i.test(k)), '公开结构不含 push 字段');
  assert.ok(!JSON.stringify(store.listAudit()).includes(PUSH_TOKEN));
  assert.deepEqual(store.listPushTargets().map(x => [x.id, x.pushToken]), [[device.id, PUSH_TOKEN]]);
  assert.ok(readFileSync(file, 'utf8').includes(PUSH_TOKEN));
});

test('注销 push token 后不再是推送目标', async t => {
  const { store, call } = await setup(t);
  await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN });
  assert.equal((await call('DELETE', '/api/mobile/push-token')).status, 200);
  assert.deepEqual(store.listPushTargets(), []);
});

test('解除授权即失效：token 被清除，同一凭据不能再注册', async t => {
  const { store, device, call, deviceToken } = await setup(t);
  await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN });
  store.revokeDevice(device.id);
  assert.deepEqual(store.listPushTargets(), []);
  assert.equal((await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN }, deviceToken)).status, 401);
});

test('未带/错误设备凭据 401；token 非法 400；不支持的通道 400', async t => {
  const { call } = await setup(t);
  assert.equal((await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN }, null)).status, 401);
  assert.equal((await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN }, 'bad')).status, 401);
  assert.equal((await call('PUT', '/api/mobile/push-token', { pushToken: 'x y' })).status, 400);
  assert.equal((await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN, provider: 'fcm' })).status, 400);
});

test('同一 push token 换绑到另一台设备时，旧设备不再重复推送', async t => {
  const { store, call } = await setup(t);
  await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN });
  const qr = store.createBinding();
  const second = store.bindDevice({ token: qr.token, name: 'Mate2', platform: 'HarmonyOS' });
  await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN }, second.deviceToken);
  assert.deepEqual(store.listPushTargets().map(x => x.id), [second.device.id]);
});

test('通知偏好：缺省全开；局部更新保留其他项；非布尔 400；设备间互不影响', async t => {
  const { store, call } = await setup(t);
  assert.deepEqual(await (await call('GET', '/api/mobile/notification-prefs')).json(), { global: true, console: true });
  const put = await call('PUT', '/api/mobile/notification-prefs', { console: false });
  assert.deepEqual(await put.json(), { global: true, console: false });
  assert.equal((await call('PUT', '/api/mobile/notification-prefs', { global: 'no' })).status, 400);
  const qr = store.createBinding();
  const other = store.bindDevice({ token: qr.token, name: 'Other', platform: 'Android' });
  assert.deepEqual(await (await call('GET', '/api/mobile/notification-prefs', undefined, other.deviceToken)).json(), { global: true, console: true });
});

test('偏好随目标列表输出，供分发器过滤', async t => {
  const { store, call } = await setup(t);
  await call('PUT', '/api/mobile/push-token', { pushToken: PUSH_TOKEN });
  await call('PUT', '/api/mobile/notification-prefs', { global: false });
  assert.deepEqual(store.listPushTargets()[0].prefs, { global: false, console: true });
});

test('server 暴露 pushDispatcher：华为凭据未配置时停用', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'push-token-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const off = createConsoleServer({ ...base, root });
  assert.equal(off.pushDispatcher.enabled, false);
  const on = createConsoleServer({ ...base, root, huaweiPush: { clientId: 'a', clientSecret: 'b', appId: 'a', tokenUrl: 'https://x/t', apiBase: 'https://x' } });
  assert.equal(on.pushDispatcher.enabled, true);
});
