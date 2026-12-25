import test from 'node:test';
import assert from 'node:assert/strict';
import { createMobileVpnTransport } from '../mobile/src/features/vpn-bind/index.mjs';
import { createMobileClient, createTokenStore, ShellState } from '../mobile/app/www/shell.mjs';

test('expired relay ticket falls back to the existing host identity without losing the device token', async () => {
  const calls = [];
  const transport = createMobileVpnTransport({ bridge: {
    async proxyMobileRequest(args) {
      calls.push(args);
      return args.vpnTicket
        ? { status: 401, routeState: 'relay', body: JSON.stringify({ code: 'INVALID_TICKET', error: '票据过期' }) }
        : { status: 200, routeState: 'relay', body: JSON.stringify({ device: { id: 'device' } }) };
    },
  } });
  const state = new ShellState();
  const tokenStore = createTokenStore();
  await tokenStore.set('device-secret');
  state.setToken('device-secret');
  state.unlockSuccess();
  const fetchImpl = transport.createFetchForConsole({ peerId: 'peer-test', vpnRoute: 'https://relay.example', hostPubKeyFp: 'fp', vpnTicket: 'expired' });
  const client = createMobileClient({ base: 'https://relay.example', state, tokenStore, fetchImpl });
  assert.equal((await client.session()).device.id, 'device');
  assert.equal(await tokenStore.get(), 'device-secret');
  assert.deepEqual(calls.map(call => call.vpnTicket), ['expired', '']);
});

test('relay ticket identity failure does not erase a device credential', async () => {
  const state = new ShellState();
  const tokenStore = createTokenStore();
  await tokenStore.set('device-secret');
  state.setToken('device-secret');
  state.unlockSuccess();
  const client = createMobileClient({ base: 'https://relay.example', state, tokenStore, fetchImpl: async () => Response.json({ code: 'INSTALL_ID_MISMATCH', error: '通道身份不匹配' }, { status: 401 }) });
  await assert.rejects(() => client.session());
  assert.equal(await tokenStore.get(), 'device-secret');
  assert.equal(state.needsBind, false);
  assert.equal(state.phase, 'unlocked');
});
