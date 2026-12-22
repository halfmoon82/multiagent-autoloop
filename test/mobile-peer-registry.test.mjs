import test from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleRegistry, CONSOLES_KEY, CURRENT_CONSOLE_KEY } from '../mobile/app/www/shell.mjs';
import { consoleIdForPeer } from '../mobile/src/features/vpn-bind/index.mjs';
import { createPushRegistration } from '../mobile/src/features/push-registration/registration.mjs';
import { resolvePushRoute } from '../mobile/src/features/push-registration/routing.mjs';

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return { data, async get(k) { return data.get(k) ?? null; }, async set(k, v) { data.set(k, String(v)); }, async remove(k) { data.delete(k); } };
}

test('同一个中转地址的两个 peer 独立保存、切换、重启及移除', async () => {
  const storage = memoryStorage();
  const registry = createConsoleRegistry({ storage });
  const origin = 'https://relay.westatement.cn';
  const a = consoleIdForPeer('peer_a');
  const b = consoleIdForPeer('peer_b');
  await registry.load();
  for (const [peerId, token] of [['peer_a', 'token-a'], ['peer_b', 'token-b']]) {
    await registry.addConsole({ base: origin, peerId }, async (_, tokens) => { await tokens.set(token); });
  }
  assert.equal(registry.list().length, 2);
  assert.equal(registry.current(), b);
  assert.equal(await registry.tokenStoreFor(a).get(), 'token-a');
  assert.equal(await registry.tokenStoreFor(b).get(), 'token-b');
  await registry.selectConsole(a);
  assert.equal(registry.currentEntry().peerId, 'peer_a');
  const restored = createConsoleRegistry({ storage });
  await restored.load();
  assert.equal(restored.current(), a);
  assert.equal(restored.list().filter(c => c.current).length, 1);
  await restored.removeConsole(b);
  assert.equal(await restored.tokenStoreFor(a).get(), 'token-a');
  assert.equal(storage.data.has(`${b}:device-token`), false);
});

test('中转相同的两个 peer 分别登记推送并按标识路由', async () => {
  const origin = 'https://relay.westatement.cn';
  const consoles = ['peer_a', 'peer_b'].map(peerId => ({ peerId, consoleId: consoleIdForPeer(peerId), origin }));
  const calls = [];
  const registration = createPushRegistration({
    bridge: { start() {}, currentToken: () => 'push-token-fixture' },
    listConsoles: () => consoles,
    tokenFor: async id => id,
    fetchImpl: async (_url, init, entry) => { calls.push({ entry, body: JSON.parse(init.body) }); return { status: 200 }; },
  });
  registration.start();
  await registration.idle();
  assert.deepEqual(calls.map(c => c.entry.consoleId), consoles.map(c => c.consoleId));
  assert.deepEqual(calls.map(c => c.body.consoleId), consoles.map(c => c.consoleId));
  assert.equal(resolvePushRoute({ route: { origin, consoleId: consoles[1].consoleId, page: 'session', sessionId: 's1' }, consoles, current: consoles[0].consoleId }).switchTo, consoles[1].consoleId);
  assert.equal(resolvePushRoute({ route: { origin, page: 'session', sessionId: 's1' }, consoles, current: consoles[0].consoleId }).action, 'notice');
});

test('旧版按地址保存的当前控制台能恢复并转换成 peer 标识', async () => {
  const origin = 'https://relay.westatement.cn';
  const id = consoleIdForPeer('peer_legacy');
  const storage = memoryStorage({ [CONSOLES_KEY]: JSON.stringify([{ origin, peerId: 'peer_legacy' }]), [CURRENT_CONSOLE_KEY]: origin, [`${id}:device-token`]: 'legacy-token' });
  const registry = createConsoleRegistry({ storage });
  await registry.load();
  assert.equal(registry.current(), id);
  assert.equal(await registry.tokenStoreFor(id).get(), 'legacy-token');
});

test('重绑失败不影响相同中转地址上的其他 peer', async () => {
  const storage = memoryStorage();
  const registry = createConsoleRegistry({ storage });
  const origin = 'https://relay.westatement.cn';
  const a = consoleIdForPeer('peer_a');
  const b = consoleIdForPeer('peer_b');
  await registry.load();
  for (const [peerId, token] of [['peer_a', 'token-a'], ['peer_b', 'token-b']]) {
    await registry.addConsole({ base: origin, peerId }, async (_, tokens) => { await tokens.set(token); });
  }
  const set = storage.set;
  storage.set = async (key, value) => { if (key === CONSOLES_KEY) throw new Error('disk'); return set(key, value); };
  await assert.rejects(registry.addConsole({ base: origin, peerId: 'peer_a' }, async (_, tokens) => { await tokens.set('new-token'); }));
  assert.equal(await registry.tokenStoreFor(a).get(), 'token-a');
  assert.equal(await registry.tokenStoreFor(b).get(), 'token-b');
  assert.equal(registry.current(), b);
});
