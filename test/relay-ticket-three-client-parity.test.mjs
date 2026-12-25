import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMobileVpnTransport } from '../mobile/src/features/vpn-bind/index.mjs';
import { createMobileClient, createTokenStore, ShellState } from '../mobile/app/www/shell.mjs';
import { compileArkTsSource } from '../scripts/build-harmony.mjs';

const RELAY_TICKET_CODES = ['INVALID_TICKET', 'INSTALL_ID_MISMATCH', 'TOKEN_TICKET_MISMATCH'];

async function importHarmonyTunnel() {
  const raw = readFileSync(new URL('../harmony/entry/src/main/ets/HarmonyTunnelClient.ets', import.meta.url), 'utf8');
  const code = compileArkTsSource(raw, 'harmony/entry/src/main/ets/HarmonyTunnelClient.ets');
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

test('三端同模式 · APK：任一票据类 401 都回退主机指纹重试；重试仍票据 401 时返回非 401 且不清设备钥匙', async t => {
  // 1) TOKEN_TICKET_MISMATCH 也应触发去票据回退（不只 INVALID_TICKET）
  const calls = [];
  const transport = createMobileVpnTransport({ bridge: {
    async proxyMobileRequest(args) {
      calls.push({ ...args });
      return args.vpnTicket
        ? { status: 401, routeState: 'relay', body: JSON.stringify({ code: 'TOKEN_TICKET_MISMATCH' }) }
        : { status: 200, routeState: 'relay', body: JSON.stringify({ device: { id: 'apk-device' } }) };
    },
  } });
  const fetchImpl = transport.createFetchForConsole({ peerId: 'peer-apk-1', vpnRoute: 'https://relay.example', hostPubKeyFp: 'fp-apk', vpnTicket: 'stale-ticket', deviceToken: 'device-secret-apk' });
  const ok = await fetchImpl('https://relay.example/api/mobile/session', { headers: { 'x-device-token': 'device-secret-apk' } });
  assert.equal(ok.status, 200);
  assert.deepEqual(calls.map(c => c.vpnTicket), ['stale-ticket', '']);

  // 2) 去票据后仍票据类 401：底层返回 502，shell 层不解绑、不清凭证
  const failTransport = createMobileVpnTransport({ bridge: {
    async proxyMobileRequest(args) {
      return { status: 401, routeState: 'relay', body: JSON.stringify({ code: 'INSTALL_ID_MISMATCH' }) };
    },
  } });
  const state = new ShellState();
  const tokenStore = createTokenStore();
  await tokenStore.set('device-secret-apk');
  state.setToken('device-secret-apk');
  state.unlockSuccess();
  const failFetch = failTransport.createFetchForConsole({ peerId: 'peer-apk-1', vpnRoute: 'https://relay.example', hostPubKeyFp: 'fp-apk', vpnTicket: 'stale-ticket', deviceToken: 'device-secret-apk' });
  const client = createMobileClient({ base: 'https://relay.example', state, tokenStore, fetchImpl: failFetch });
  await assert.rejects(() => client.session());
  assert.equal(await tokenStore.get(), 'device-secret-apk');
  assert.equal(state.needsBind, false);
  assert.equal(state.phase, 'unlocked');
  assert.ok(RELAY_TICKET_CODES.length === 3);
});

test('三端同模式 · 无原生桥 HTTPS 兜底：票据 401 时去 x-vpn-ticket 改发 x-vpn-peer-fp 重试', async () => {
  const seen = [];
  const fetchImpl = async (_url, init) => {
    const h = init?.headers instanceof Headers ? Object.fromEntries(init.headers.entries()) : { ...(init?.headers || {}) };
    seen.push({ ticket: h['x-vpn-ticket'] || '', fp: h['x-vpn-peer-fp'] || '' });
    if (h['x-vpn-ticket']) return new Response(JSON.stringify({ code: 'INVALID_TICKET' }), { status: 401 });
    if (h['x-vpn-peer-fp'] === 'fp-web') return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({ code: 'INVALID_TICKET' }), { status: 401 });
  };
  const transport = createMobileVpnTransport({ bridge: null, fetchImpl, resolveInstallId: () => 'inst-web-parity' });
  const f = transport.createFetchForConsole({ peerId: 'peer-web-1', vpnRoute: 'https://relay.example', hostPubKeyFp: 'fp-web', vpnTicket: 'expired' });
  const res = await f('/api/mobile/session');
  assert.equal(res.status, 200);
  assert.deepEqual(seen[0], { ticket: 'expired', fp: '' });
  assert.deepEqual(seen[1], { ticket: '', fp: 'fp-web' });
});

test('三端同模式 · 鸿蒙：票据过期自动去票据换主机指纹重试；持续票据 401 返回 502 保留绑定；真实撤权仍生效', async () => {
  const mod = await importHarmonyTunnel();
  const calls = [];
  let persistent = false;
  const fetchImpl = async (_url, init = {}) => {
    const h = { ...(init.headers || {}) };
    calls.push({ ticket: h['x-vpn-ticket'] || '', fp: h['x-vpn-peer-fp'] || '' });
    if (persistent || h['x-vpn-ticket']) {
      return new mod.HarmonyHttpResponseImpl(JSON.stringify({ code: 'INVALID_TICKET', error: '设备通道票据无效或已过期' }), 401, { 'content-type': 'application/json' });
    }
    if (h['x-vpn-peer-fp'] === 'fp-hm') {
      return new mod.HarmonyHttpResponseImpl(JSON.stringify({ device: { id: 'hm-dev' } }), 200, { 'content-type': 'application/json' });
    }
    return new mod.HarmonyHttpResponseImpl(JSON.stringify({ code: 'INVALID_TICKET' }), 401, { 'content-type': 'application/json' });
  };
  let revokedCount = 0;
  const tunnel = mod.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'hm_ticket_parity_01',
    fetchImpl,
    onRevoked: () => { revokedCount += 1; },
  });
  tunnel.registerPeer({
    consoleId: 'c-hm-1',
    peerId: 'peer_hm_parity_1',
    hostPubKeyFp: 'fp-hm',
    vpnRoute: 'https://relay.example',
    vpnTicket: 'expired-ticket',
    deviceToken: 'hm-device-secret-token',
  });

  const res = await tunnel.fetchForConsole('c-hm-1', '/api/mobile/session');
  assert.equal(res.status, 200, '票据过期必须自动换主机指纹恢复 200');
  assert.equal((JSON.parse(await res.text())).device.id, 'hm-dev');
  assert.equal(calls[0].ticket, 'expired-ticket');
  assert.equal(calls[1].ticket, '');
  assert.equal(calls[1].fp, 'fp-hm');
  assert.equal(revokedCount, 0);

  // 持续票据 401：不得把 401 交给 ArkWeb 页面或上层，也不得触发撤权
  persistent = true;
  calls.length = 0;
  const failRes = await tunnel.fetchForConsole('c-hm-1', '/api/mobile/session');
  assert.equal(failRes.status, 502);
  assert.equal(JSON.parse(await failRes.text()).code, 'RELAY_AUTH_FAILED');
  assert.equal(tunnel.getPeer('c-hm-1')?.deviceToken, 'hm-device-secret-token');
  assert.equal(revokedCount, 0);

  // 恢复非持久拒绝后：同一旧票据已被记为失效，后续请求应直接走主机指纹、不再每次先撞一次 401
  persistent = false;
  calls.length = 0;
  const cachedSkipRes = await tunnel.fetchForConsole('c-hm-1', '/api/mobile/session');
  assert.equal(cachedSkipRes.status, 200);
  assert.deepEqual(calls, [{ ticket: '', fp: 'fp-hm' }], '被拒票据应只在内存里跳过旧票据，不得每次请求都先打 401');

  // 调用方传入全新票据时，不被旧的失效记忆屏蔽（模拟 fetch 只对过期旧票据回 401，新票据回 200）
  const newTicketTunnel = mod.createHarmonyTunnelClient({
    getDeviceInstallId: async () => 'hm_ticket_parity_02',
    fetchImpl: async (_url, init = {}) => {
      const h = { ...(init.headers || {}) };
      return h['x-vpn-ticket'] === 'expired-ticket'
        ? new mod.HarmonyHttpResponseImpl(JSON.stringify({ code: 'INVALID_TICKET' }), 401, { 'content-type': 'application/json' })
        : new mod.HarmonyHttpResponseImpl(JSON.stringify({ ok: true }), 200, { 'content-type': 'application/json' });
    },
  });
  newTicketTunnel.registerPeer({
    consoleId: 'c-hm-1', peerId: 'peer_hm_parity_1', hostPubKeyFp: 'fp-hm',
    vpnRoute: 'https://relay.example', vpnTicket: 'expired-ticket', deviceToken: 'hm-device-secret-token',
  });
  assert.equal((await newTicketTunnel.fetchForConsole('c-hm-1', '/api/mobile/session')).status, 200);
  newTicketTunnel.registerPeer({ consoleId: 'c-hm-1', vpnTicket: 'brand-new-ticket' });
  assert.equal(newTicketTunnel.getPeer('c-hm-1')?.vpnTicket, 'brand-new-ticket');

  // 对照：真实 CONTROL_REVOKE 与 403 DEVICE_REVOKED 仍然触发撤权
  tunnel.handleMuxControlFrame('c-hm-1', 6, 'DEVICE_REVOKED');
  assert.equal(revokedCount, 1);
});
