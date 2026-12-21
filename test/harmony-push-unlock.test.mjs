// 鸿蒙推送真机跟进（#1244）：
// 1) 已绑定控制台在生物识别解锁进入主界面、以及切换/激活标签时补注册 PushKit 令牌（节流 + 失败静默 + 失效凭证不误报）；
// 2) 顶栏「通知」胶囊点击调用 notificationManager.requestEnableNotification() 并展示真实授权状态；
// 3) release 构建权限保持零新增（不申请通知控制器等多余权限）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const mainFrame = { isMainFrame: true, origin: 'nomoto://console' };

function readRepoText(relPath) {
  return readFileSync(path.join(repoRoot, relPath), 'utf8');
}

async function importArkTsModule(relPath) {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const jsCode = compileArkTsSource(readRepoText(relPath), relPath);
  return import(`data:text/javascript;base64,${Buffer.from(jsCode, 'utf8').toString('base64')}`);
}

function makeAssetStore() {
  const rows = new Map();
  return {
    async add(attrs) { rows.set(Buffer.from(attrs.get(2)).toString(), new Map(attrs)); },
    async update(query, attrs) {
      const key = Buffer.from(query.get(2)).toString();
      const prev = rows.get(key) || new Map();
      rows.set(key, new Map([...prev, ...attrs]));
    },
    async query(attrs) {
      const found = rows.get(Buffer.from(attrs.get(2)).toString());
      if (!found) throw Object.assign(new Error('not found'), { code: 24000002 });
      return [new Map(found)];
    },
    async remove(attrs) { rows.delete(Buffer.from(attrs.get(2)).toString()); },
  };
}

function flushMicrotasks() {
  return new Promise(resolve => setImmediate(resolve));
}

const bindCode = (peer, tokenChar) => `autoloop://bind?route=https%3A%2F%2Fvpn.example&peer=${peer}&token=${tokenChar.repeat(64)}`;

async function seedBoundConsoles(abilityMod, assets) {
  const seedRt = abilityMod.createHarmonyStageRuntime({
    assetApi: assets,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pushApi: { getToken: async () => 'seed-token' },
    fetchImpl: async url => new Response(JSON.stringify({ ok: true, deviceToken: 'd'.repeat(64), vpnTicket: 'ticket' })),
  });
  await seedRt.getShellBridge().authenticateBiometric();
  const first = await seedRt.getShellBridge().bindConsole({ bindCode: bindCode('home', 'a') });
  const second = await seedRt.getShellBridge().bindConsole({ bindCode: bindCode('studio', 'b') });
  return [first.consoleId, second.consoleId];
}

test('解锁成功为已绑定控制台补注册 PushKit 令牌，带节流且凭证失效/获取失败静默不阻塞主流程', async () => {
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  const assets = makeAssetStore();
  const [homeId, studioId] = await seedBoundConsoles(abilityMod, assets);

  const requests = [];
  let tokenCalls = 0;
  const rt = abilityMod.createHarmonyStageRuntime({
    assetApi: assets,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pushApi: { getToken: async () => { tokenCalls += 1; return `pura-push-token-${tokenCalls}`; } },
    pushTokenThrottleMs: 60_000,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ ok: true, harmonySelfClassification: 'approved' }));
    },
  });

  // 新进程尚未解锁时无标签、无凭证可读，切标签不得误报
  rt.getShellBridge().switchTab(homeId);
  await flushMicrotasks();
  assert.equal(tokenCalls, 0, '锁定态不得尝试拉取推送令牌');

  const unlock = await rt.getShellBridge().authenticateBiometric();
  assert.equal(unlock.ok, true);
  await flushMicrotasks();
  await flushMicrotasks();
  const pushPosts = () => requests.filter(r => String(r.url).endsWith('/api/mobile/push-token'));
  assert.equal(pushPosts().length, 2, '解锁进入主界面必须为两台已绑定控制台各补注册一次令牌');
  assert.deepEqual(
    pushPosts().map(r => JSON.parse(r.init.body).consoleId).sort(),
    [homeId, studioId].sort(),
  );

  // 节流窗口内连续切换标签不重复上报
  rt.getShellBridge().switchTab(homeId);
  rt.getShellBridge().switchTab(studioId);
  await flushMicrotasks();
  assert.equal(pushPosts().length, 2, '节流窗口内切换标签不得重复上报令牌');
  assert.equal(tokenCalls, 2);

  // 节流窗口外切标签重新补注册（模拟令牌轮换或控制台重启后补齐）
  const rtZero = abilityMod.createHarmonyStageRuntime({
    assetApi: assets,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pushApi: { getToken: async () => { tokenCalls += 1; return `pura-push-token-${tokenCalls}`; } },
    pushTokenThrottleMs: 0,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  await rtZero.getShellBridge().authenticateBiometric();
  await flushMicrotasks();
  const beforeSwitch = pushPosts().length;
  rtZero.getShellBridge().switchTab(studioId);
  await flushMicrotasks();
  assert.equal(pushPosts().length, beforeSwitch + 1, '激活标签在节流窗口外应重新检查并补注册');

  // PushKit 获取令牌失败：解锁与切标签均不抛错、不上报
  const failing = abilityMod.createHarmonyStageRuntime({
    assetApi: assets,
    biometricVerify: async () => ({ ok: true, method: 'FACE' }),
    pushApi: { getToken: async () => { throw new Error('PushKit unavailable'); } },
    pushTokenThrottleMs: 0,
    fetchImpl: async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ ok: true }));
    },
  });
  const failUnlock = await failing.getShellBridge().authenticateBiometric();
  assert.equal(failUnlock.ok, true, '推送失败不得阻塞生物识别解锁');
  assert.doesNotThrow(() => failing.getShellBridge().switchTab(homeId));
  await flushMicrotasks();

  // 无有效凭证的控制台：切标签不拉令牌、不上报
  const callsBeforeInvalid = tokenCalls;
  rtZero.getShellBridge().switchTab('peer_revoked_or_missing');
  await flushMicrotasks();
  assert.equal(tokenCalls, callsBeforeInvalid, '无有效控制台凭证时不得拉取或上报推送令牌');
});

test('通知权限桥：顶层来源守卫 + requestEnableNotification 申请与真实状态查询', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  let enabled = false;
  let requestCalls = 0;
  const notificationApi = {
    async isNotificationEnabled() { return enabled; },
    async requestEnableNotification(ctx) {
      requestCalls += 1;
      assert.equal(ctx?.abilityInfo?.bundleName, 'cool.autoloop.console.hm');
      enabled = true;
    },
  };
  const bridge = nativeMod.createNativeCapabilitiesBridge({
    abilityContext: { abilityInfo: { bundleName: 'cool.autoloop.console.hm' } },
    notificationApi,
  });

  for (const badFrame of [{ isMainFrame: false, origin: 'nomoto://console' }, { isMainFrame: true, origin: 'https://evil.example' }]) {
    await assert.rejects(() => bridge.invoke(badFrame, 'getNotificationPermission'), /BRIDGE_FORBIDDEN_FRAME/);
    await assert.rejects(() => bridge.invoke(badFrame, 'requestNotificationPermission'), /BRIDGE_FORBIDDEN_FRAME/);
  }

  const initial = await bridge.invoke(mainFrame, 'getNotificationPermission');
  assert.deepEqual(initial, { ok: true, enabled: false });
  const requested = await bridge.invoke(mainFrame, 'requestNotificationPermission');
  assert.equal(requestCalls, 1, '必须调用 notificationManager.requestEnableNotification');
  assert.equal(requested.ok, true);
  assert.equal(requested.enabled, true, '申请后必须回读真实授权状态');

  // 用户拒绝/关闭系统弹窗：静默返回未开启，不抛未捕获异常
  const deniedBridge = nativeMod.createNativeCapabilitiesBridge({
    notificationApi: {
      async isNotificationEnabled() { return false; },
      async requestEnableNotification() { throw new Error('1600004 user cancelled'); },
    },
  });
  const denied = await deniedBridge.invoke(mainFrame, 'requestNotificationPermission');
  assert.equal(denied.ok, false);
  assert.equal(denied.enabled, false);

  // 壳桥暴露通知权限方法，供 shell.mjs 胶囊调用
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  assert.ok(abilityMod.SHELL_PROXY_METHODS.includes('getNotificationPermission'));
  assert.ok(abilityMod.SHELL_PROXY_METHODS.includes('requestNotificationPermission'));
});

test('shell.mjs：顶栏「通知」胶囊点击申请系统通知权限并反映真实状态', async () => {
  const shellMod = await import('../harmony/entry/src/main/resources/rawfile/shell.mjs');
  assert.equal(typeof shellMod.formatNotificationPermissionPill, 'function');
  assert.equal(shellMod.formatNotificationPermissionPill(true).text, '通知：已开启');
  assert.equal(shellMod.formatNotificationPermissionPill(false).text, '通知：未开启');
  assert.equal(shellMod.formatNotificationPermissionPill(null).text, '通知：待核实');

  const listeners = new Map();
  const makeEl = id => ({
    id, hidden: false, textContent: '', dataset: {}, value: '', children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    addEventListener: (type, fn) => { if (!listeners.has(`${id}:${type}`)) listeners.set(`${id}:${type}`, []); listeners.get(`${id}:${type}`).push(fn); },
    setAttribute() {}, appendChild() {}, replaceChildren() {}, append() {}, remove() {},
  });
  const els = new Map();
  const getEl = id => (els.get(id) || (els.set(id, makeEl(id)), els.get(id)));
  const fakeDoc = {
    getElementById: getEl,
    documentElement: { dataset: {} },
    createElement: () => makeEl('dyn'),
    activeElement: null,
  };
  const prev = { document: globalThis.document, window: globalThis.window };
  globalThis.document = fakeDoc;
  globalThis.window = { innerWidth: 800, addEventListener() {}, setInterval() {} };
  let permissionGranted = false;
  let requestCount = 0;
  const fakeBridge = {
    getActiveConsoleId: () => '',
    getShellState: () => ({ unlocked: true, activeConsoleId: null, tabs: [] }),
    setShellOverlayExpanded: () => ({ ok: true }),
    getNotificationPermission: async () => ({ ok: true, enabled: permissionGranted }),
    requestNotificationPermission: async () => { requestCount += 1; permissionGranted = true; return { ok: true, enabled: true }; },
  };
  try {
    const ctrl = shellMod.createHarmonyShellController({ bridge: fakeBridge });
    assert.equal(typeof ctrl.getNotificationPermission, 'function');
    assert.equal(typeof ctrl.requestNotificationPermission, 'function');

    globalThis.window.nomotoHarmonyShell = fakeBridge;
    shellMod.mountHarmonyShellDom();
    await flushMicrotasks();
    const pill = getEl('btn-notify-perm');
    assert.equal(pill.dataset.permission, 'denied');
    assert.equal(pill.textContent, '通知：未开启');
    const handlers = listeners.get('btn-notify-perm:click') || [];
    assert.equal(handlers.length, 1, '通知胶囊必须挂载点击处理');
    await handlers[0]();
    assert.equal(requestCount, 1, '点击通知胶囊必须申请系统通知权限');
    assert.equal(pill.dataset.permission, 'granted');
    assert.equal(pill.textContent, '通知：已开启');
  } finally {
    globalThis.document = prev.document;
    globalThis.window = prev.window;
  }
});

test('release 构建零多余权限且 verifyHarmonyContract 全绿', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  assert.deepEqual(buildMod.ALLOWED_PERMISSIONS, [
    'ohos.permission.INTERNET',
    'ohos.permission.GET_NETWORK_INFO',
    'ohos.permission.ACCESS_BIOMETRIC',
  ]);
  const report = await buildMod.verifyHarmonyContract({ repoRoot });
  assert.equal(report.ok, true);
});
