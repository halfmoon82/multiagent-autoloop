import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildIndexPageArkTs, compileArkTsSource, verifyArkTsStrictSubset } from '../scripts/build-harmony.mjs';
import { harmonyShellScreen } from '../harmony/entry/src/main/resources/rawfile/shell.mjs';

const trusted = { isMainFrame: true, origin: 'nomoto://console' };

async function importEts(rel) {
  const code = compileArkTsSource(readFileSync(rel, 'utf8'), rel);
  return import(`data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`);
}

function makePrefsStore(seed = {}, { failRead = false } = {}) {
  const map = new Map(Object.entries(seed));
  const writes = [];
  return {
    map, writes,
    store: {
      async get(key, def) { if (failRead) throw new Error('read failed'); return map.has(key) ? map.get(key) : def; },
      async put(key, value) { map.set(key, value); writes.push([key, value]); },
      async flush() {},
    },
  };
}

function prefsApiFrom(h) {
  return { open: async () => h.store };
}

test('鸿蒙 NativeCapabilities：启动锁默认关闭并持久化偏好，读取失败按关闭处理', async () => {
  const mod = await importEts('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const h = makePrefsStore();
  const bridge = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await bridge.ready;
  const st = bridge.getStartupLockState();
  assert.equal(st.ready, true);
  assert.equal(st.enabled, false);
  assert.equal(st.promptedVersion, '');
  assert.equal(st.fontScale, 1);
  assert.equal(bridge.canAccess(), true, '默认未开启启动锁可直接访问');

  const failBridge = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(makePrefsStore({}, { failRead: true })) });
  await failBridge.ready;
  assert.equal(failBridge.getStartupLockState().enabled, false, '读取持久化失败按关闭处理不锁死');
  assert.equal(failBridge.canAccess(), true);
});

test('鸿蒙 暂不开启记录当前版本号并持久化，同版本不再引导、新版本号再引导', async () => {
  const mod = await importEts('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const h = makePrefsStore();
  const b1 = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await b1.ready;
  const skip = await b1.setDevicePreferences(trusted, { startupLockSkip: true });
  assert.equal(skip.ok, true);
  assert.equal(skip.startupLockEnabled, false);
  assert.equal(h.map.get('startupLockPromptedVersion'), mod.HARMONY_APP_VERSION);

  const b2 = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await b2.ready;
  assert.equal(b2.getStartupLockState().promptedVersion, mod.HARMONY_APP_VERSION);
  assert.equal(b2.getStartupLockState().enabled, false);
  assert.equal(b2.canAccess(), true);
});

test('鸿蒙 开启前检查凭据与当场验证：无凭据/取消不开锁，成功后立即进入且下次冷启动纯解锁不可绕过', async () => {
  const mod = await importEts('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const h = makePrefsStore();

  const noCred = mod.createNativeCapabilitiesBridge({
    preferencesApi: prefsApiFrom(h), hasSystemCredential: async () => false,
    biometricVerify: async () => ({ ok: true, method: 'PIN' }),
  });
  await noCred.ready;
  const ncRes = await noCred.setDevicePreferences(trusted, { startupLockEnabled: true });
  assert.equal(ncRes.ok, false);
  assert.match(ncRes.error, /请先为设备设置锁屏密码/);
  assert.equal(ncRes.startupLockEnabled, false);
  assert.equal(h.map.get('startupLockEnabled'), undefined, '无凭据拒绝时不得把开启写入磁盘');

  let authOk = false;
  const b1 = mod.createNativeCapabilitiesBridge({
    preferencesApi: prefsApiFrom(h), hasSystemCredential: async () => true,
    biometricVerify: async () => ({ ok: authOk, method: 'FINGERPRINT', ...(authOk ? {} : { error: 'USER_AUTH_CANCEL' }) }),
  });
  await b1.ready;
  const cancel = await b1.setDevicePreferences(trusted, { startupLockEnabled: true });
  assert.equal(cancel.ok, false);
  assert.match(cancel.error, /未完成验证，启动锁未开启/);
  assert.equal(b1.getStartupLockState().enabled, false);
  assert.equal(cancel.startupLockEnabled, false);

  authOk = true;
  const okRes = await b1.setDevicePreferences(trusted, { startupLockEnabled: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.startupLockEnabled, true);
  assert.equal(b1.canAccess(), true, '开启当场已验证，直接进入不再二次弹锁');

  // 模拟杀进程冷启动：新实例未验证 -> 纯锁屏，锁屏下禁止关锁
  const cold = mod.createNativeCapabilitiesBridge({
    preferencesApi: prefsApiFrom(h), biometricVerify: async () => ({ ok: true, method: 'PIN' }),
  });
  await cold.ready;
  assert.equal(cold.getStartupLockState().enabled, true);
  assert.equal(cold.getStartupLockState().promptedVersion, mod.HARMONY_APP_VERSION);
  assert.equal(cold.canAccess(), false, '开启后冷启动未验证不可访问');
  const bypass = await cold.setDevicePreferences(trusted, { startupLockEnabled: false });
  assert.equal(bypass.ok, false, '锁屏状态禁止绕过验证关锁');
  assert.equal(cold.getStartupLockState().enabled, true);
  const unlocked = await cold.authenticateBiometric(trusted);
  assert.equal(unlocked.ok, true);
  assert.equal(cold.canAccess(), true);
  const off = await cold.setDevicePreferences(trusted, { startupLockEnabled: false });
  assert.equal(off.ok, true);
  assert.equal(off.startupLockEnabled, false);

  const afterOff = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await afterOff.ready;
  assert.equal(afterOff.getStartupLockState().enabled, false);
  assert.equal(afterOff.getStartupLockState().promptedVersion, mod.HARMONY_APP_VERSION, '解锁后设置内关锁不再触发同版本引导');
  assert.equal(afterOff.canAccess(), true);
});

test('鸿蒙 五档字号持久化、重启保留、非法档不覆盖、Index 页对壳与控制台 Web 应用 textZoomRatio', async () => {
  const mod = await importEts('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const h = makePrefsStore();
  const b = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await b.ready;
  for (const scale of [0.95, 1, 1.15, 1.25, 1.35]) {
    const res = await b.setDevicePreferences(trusted, { fontScale: scale });
    assert.equal(res.ok, true);
    assert.equal(res.fontScale, scale);
  }
  const bad = await b.setDevicePreferences(trusted, { fontScale: 1.5 });
  assert.equal(bad.fontScale, 1.35, '五档之外非法值不覆盖');
  assert.equal(b.getFontScale(), 1.35);
  const reload = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(h) });
  await reload.ready;
  assert.equal(reload.getFontScale(), 1.35, '重启后字号档位保留');
  const legacy = makePrefsStore({ fontScale: 1.1 });
  const legacyBridge = mod.createNativeCapabilitiesBridge({ preferencesApi: prefsApiFrom(legacy) });
  await legacyBridge.ready;
  assert.equal(legacyBridge.getFontScale(), 1, '旧版 110% 等非五档值重启回退 100%，与下拉框一致');

  const indexSrc = buildIndexPageArkTs();
  assert.equal((indexSrc.match(/\.textZoomRatio\(this\.fontScalePercent\)/g) || []).length >= 2, true, '壳 Web 与控制标签 Web 都要接原生整页缩放');
  assert.doesNotThrow(() => verifyArkTsStrictSubset(indexSrc, 'Index.ets'));
});

test('鸿蒙壳状态机与 HTML：引导/锁屏优先于普通首屏，锁屏隐藏顶栏设置，五档下拉与纯解锁按钮文案', () => {
  assert.equal(harmonyShellScreen({ startupReady: false, unlocked: false, startupGuideNeeded: false }), 'loading');
  assert.equal(harmonyShellScreen({ startupReady: true, startupGuideNeeded: true, unlocked: true }), 'guide');
  assert.equal(harmonyShellScreen({ startupReady: true, startupGuideNeeded: false, unlocked: false }), 'locked');
  assert.equal(harmonyShellScreen({ startupReady: true, startupGuideNeeded: false, unlocked: true }), 'main');

  const html = readFileSync('harmony/entry/src/main/resources/rawfile/shell.html', 'utf8');
  assert.match(html, /id="view-startup-loading"/);
  assert.match(html, /id="view-startup-guide"/);
  assert.match(html, /开启启动锁（需验证一次）/);
  assert.match(html, /暂不开启，直接进入主界面/);
  assert.match(html, /id="chk-startup-lock"/);
  assert.match(html, /id="sel-font-scale"/);
  assert.match(html, /使用系统验证解锁/);
  const sel = html.slice(html.indexOf('id="sel-font-scale"'), html.indexOf('</select>', html.indexOf('id="sel-font-scale"')));
  for (const v of ['0.95', '1', '1.15', '1.25', '1.35']) assert.ok(sel.includes(`value="${v}"`), `鸿蒙缺档位 ${v}`);
  assert.ok(!sel.includes('1.1"'), '旧 110% 档应替换为五档');

  const css = readFileSync('public/harmony-topbar.css', 'utf8');
  assert.ok(!css.includes('14.3px'), '不得再把大于 100% 的字号压成固定 14.3px');
});
