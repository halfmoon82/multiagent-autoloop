// 响应体停住（隧道半死：响应头到了、body 不再来）不能让页面加载永远挂起：
// 此前 fetchWithTimeout 在响应头到达时就清掉计时器，response.json() 无超时，load() 不报错也不渲染，
// 页面停在旧数据（总览 DAG 环 0%），下拉刷新每次又发起同样会挂住的加载，只有切换控制台整页重载才恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchWithTimeout, createMobileClient, createTokenStore } from '../mobile/app/www/shell.mjs';

// 响应头立即到达，body 读取永不落定（对 abort 也不响应）。
const stalledBodyResponse = () => {
  const never = new Promise(() => {});
  const make = () => ({ ok: true, status: 200, json: () => never, text: () => never, clone: make });
  return make();
};
const settles = (promise, ms) => Promise.race([
  promise.then(value => ({ value }), error => ({ error })),
  new Promise(resolve => setTimeout(() => resolve({ hung: true }), ms)),
]);

test('fetchWithTimeout：响应体停住时 json()/text() 在超时内以 TimeoutError 落定', async () => {
  const doFetch = fetchWithTimeout(async () => stalledBodyResponse(), 60);
  const response = await doFetch('https://console.example.com/x');
  const r1 = await settles(response.json(), 400);
  assert.equal(r1.hung, undefined, 'json() 不得永远挂起');
  assert.equal(r1.error?.name, 'TimeoutError');
  const r2 = await settles(response.text(), 400);
  assert.equal(r2.error?.name, 'TimeoutError');
});

test('fetchWithTimeout：正常响应体不受影响，clone() 也受同一超时保护', async () => {
  const ok = fetchWithTimeout(async () => new Response(JSON.stringify({ a: 1 }), { status: 200 }), 60);
  const response = await ok('https://console.example.com/x');
  assert.deepEqual(await response.clone().json(), { a: 1 });
  assert.deepEqual(await response.json(), { a: 1 });
  const stalled = fetchWithTimeout(async () => stalledBodyResponse(), 60);
  const res = await stalled('https://console.example.com/x');
  const r = await settles(res.clone().json(), 400);
  assert.equal(r.error?.name, 'TimeoutError');
});

test('createMobileClient.api：响应体停住按网络失败抛错并通知重连控制器，不再挂起', async () => {
  let transport = 0;
  const tokenStore = createTokenStore();
  await tokenStore.set('t'.repeat(64));
  const client = createMobileClient({
    base: 'https://console.example.com', tokenStore, timeoutMs: 60,
    fetchImpl: async () => stalledBodyResponse(), onTransportError: () => { transport += 1; },
  });
  const r = await settles(client.api('serial-progress'), 600);
  assert.equal(r.hung, undefined, 'api() 不得永远挂起');
  assert.equal(r.error?.code ?? r.error?.name, 'NETWORK');
  assert.equal(transport, 1, '应通知重连控制器');
});
