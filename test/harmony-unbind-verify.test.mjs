import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compileArkTsSource } from '../scripts/build-harmony.mjs';

async function importEts(rel) {
  const code = compileArkTsSource(readFileSync(rel, 'utf8'), rel);
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

function fakeAssetStore() {
  const items = new Map();
  return {
    Tag: { SECRET: 1, ALIAS: 2, ACCESSIBILITY: 3, CONFLICT_RESOLUTION: 4, RETURN_TYPE: 5 },
    Accessibility: { DEVICE_FIRST_UNLOCKED: 1 },
    ConflictResolution: { OVERWRITE: 1 },
    async add(attr) { items.set(String(attr.get(2)), attr); },
    async query(attr) { const item = items.get(String(attr.get(2))); return item ? [item] : []; },
    async update(q, u) { const k = String(q.get(2)); if (!items.has(k)) throw new Error('not found'); items.set(k, u); },
    async remove(attr) { items.delete(String(attr.get(2))); },
  };
}

test('鸿蒙手动解绑在原生桥先过系统验证：取消/失败不解绑，通过才撤销并保留安全存储一致性', async () => {
  const abilityMod = await importEts('harmony/entry/src/main/ets/EntryAbility.ets');
  const nativeMod = await importEts('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const trusted = { isMainFrame: true, origin: 'nomoto://console' };
  let authOk = false;
  let authCalls = 0;
  const rt = abilityMod.createHarmonyStageRuntime({
    assetApi: fakeAssetStore(),
    biometricVerify: async () => { authCalls += 1; return authOk ? { ok: true, method: 'FINGERPRINT' } : { ok: false, method: 'FINGERPRINT', error: 'USER_AUTH_CANCEL' }; },
  });
  const nativeBridge = rt.getNativeBridge();
  await nativeBridge.storeConsoleCredential(trusted, 'con_hm_test', 'tok-secret');
  let revokeCalls = 0;
  authOk = true;
  await rt.getShellBridge().authenticateBiometric();
  assert.equal(nativeBridge.canAccess(), true);
  authOk = false;
  authCalls = 0;
  const origRevoke = nativeBridge.revokeConsoleCredential.bind(nativeBridge);
  nativeBridge.revokeConsoleCredential = async (...args) => { revokeCalls += 1; return origRevoke(...args); };

  const failRes = await rt.getShellBridge().revokeConsole('con_hm_test');
  assert.equal(failRes.ok, false);
  assert.match(String(failRes.error), /未完成验证/);
  assert.equal(authCalls, 1);
  assert.equal(revokeCalls, 0, '验证未通过时原生撤销函数不得被调用');
  assert.equal(await nativeBridge.readConsoleCredential(trusted, 'con_hm_test'), 'tok-secret', '验证取消后硬件凭据仍在');
  assert.equal(nativeBridge.canAccess(), true, '取消解绑验证不得把已解锁会话顺带锁掉');

  authOk = true;
  const okRes = await rt.getShellBridge().revokeConsole('con_hm_test');
  assert.equal(okRes.ok, true);
  assert.equal(revokeCalls, 1);
  assert.equal(await nativeBridge.readConsoleCredential(trusted, 'con_hm_test'), null, '验证通过后凭据已清除');
  assert.equal(nativeMod.isTrustedMainFrame({ isMainFrame: false, origin: 'nomoto://console' }), false);
});
