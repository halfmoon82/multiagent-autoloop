// 鸿蒙推送真机跟进（#1244）：
// 1) 已绑定控制台在生物识别解锁进入主界面、以及切换/激活标签时补注册 PushKit 令牌（节流 + 失败静默 + 失效凭证不误报）；
// 2) 顶栏「通知」胶囊点击调用 notificationManager.requestEnableNotification() 并展示真实授权状态；
// 3) release 构建权限保持零新增（不申请通知控制器等多余权限）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const mainFrame = { isMainFrame: true, origin: 'nomoto://console' };
const WORKSPACE_TMP_BASE = path.join(repoRoot, '.harmony-test-tmp');

function makeWorkspaceTempDir(prefix) {
  mkdirSync(WORKSPACE_TMP_BASE, { recursive: true });
  return mkdtempSync(path.join(WORKSPACE_TMP_BASE, prefix));
}

function cleanupWorkspaceTempDir(dir) {
  rmSync(dir, { recursive: true, force: true });
  try {
    if (existsSync(WORKSPACE_TMP_BASE) && readdirSync(WORKSPACE_TMP_BASE).length === 0) {
      rmSync(WORKSPACE_TMP_BASE, { recursive: true, force: true });
    }
  } catch { /* 并发清理时忽略 */ }
}

function makeRepoFixture(tempRoot) {
  for (const rel of ['harmony', 'public', 'mobile/src']) {
    cpSync(path.join(repoRoot, rel), path.join(tempRoot, rel), { recursive: true });
  }
  mkdirSync(path.join(tempRoot, 'mobile/app/www'), { recursive: true });
  cpSync(path.join(repoRoot, 'mobile/app/www/icon.svg'), path.join(tempRoot, 'mobile/app/www/icon.svg'));
  cpSync(path.join(repoRoot, 'package.json'), path.join(tempRoot, 'package.json'));
  return tempRoot;
}

function readRepoText(relPath) {
  return readFileSync(path.join(repoRoot, relPath), 'utf8');
}

async function importArkTsModule(relPath) {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const jsCode = compileArkTsSource(readRepoText(relPath), relPath);
  return import(`data:text/javascript;base64,${Buffer.from(jsCode, 'utf8').toString('base64')}`);
}

function withoutHolderNotificationApi(source) {
  return source.replace(
    /(class NativeDepsHolder implements NativeCapabilitiesDeps \{[\s\S]*?)  notificationApi\?: NotificationManagerApiLike;\n/,
    '$1',
  );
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

function lockedStartupPrefs() {
  const kv = new Map([['startupLockEnabled', true], ['startupLockPromptedVersion', '2.4.3']]);
  return {
    open: async () => ({
      get: async (k, d) => (kv.has(k) ? kv.get(k) : d),
      put: async (k, v) => { kv.set(k, v); },
      flush: async () => {},
    }),
  };
}

async function seedBoundConsoles(abilityMod, assets) {
  const seedRt = abilityMod.createHarmonyStageRuntime({
    assetApi: assets,
    preferencesApi: lockedStartupPrefs(),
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
    preferencesApi: lockedStartupPrefs(),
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
    preferencesApi: lockedStartupPrefs(),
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
    preferencesApi: lockedStartupPrefs(),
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
  assert.deepEqual(shellMod.formatNotificationPermissionPill(true), { text: '通知', permission: 'granted' });
  assert.deepEqual(shellMod.formatNotificationPermissionPill(false), { text: '通知', permission: 'denied' });
  assert.deepEqual(shellMod.formatNotificationPermissionPill(null), { text: '通知', permission: 'unknown' });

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
    assert.equal(pill.textContent, '通知');
    const handlers = listeners.get('btn-notify-perm:click') || [];
    assert.equal(handlers.length, 1, '通知胶囊必须挂载点击处理');
    await handlers[0]();
    assert.equal(requestCount, 1, '点击通知胶囊必须申请系统通知权限');
    assert.equal(pill.dataset.permission, 'granted');
    assert.equal(pill.textContent, '通知');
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
    'ohos.permission.VIBRATE',
  ]);
  const report = await buildMod.verifyHarmonyContract({ repoRoot });
  assert.equal(report.ok, true);
});

test('通知权限默认分支：未注入 notificationApi 时直接调用 notificationManager，不把命名空间当对象', async () => {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const relPath = 'harmony/entry/src/main/ets/NativeCapabilities.ets';
  const runnable = compileArkTsSource(readRepoText(relPath), relPath);
  const calls = [];
  const stubbed = runnable.replace(
    /const notificationManager = \{\};/,
    `const notificationManager = {
      async isNotificationEnabled() { return globalThis.__harmonyNotifyMock.enabled; },
      async requestEnableNotification(ctx) { globalThis.__harmonyNotifyMock.calls.push(ctx ?? null); globalThis.__harmonyNotifyMock.enabled = true; },
    };`,
  );
  assert.notEqual(stubbed, runnable, '测试夹具必须能替换 NotificationKit 默认桩');
  const mod = await import(`data:text/javascript;base64,${Buffer.from(stubbed, 'utf8').toString('base64')}`);
  const mock = { enabled: false, calls };
  globalThis.__harmonyNotifyMock = mock;
  try {
    const bridge = mod.createNativeCapabilitiesBridge({
      abilityContext: { abilityInfo: { bundleName: 'cool.autoloop.console.hm' } },
    });
    const before = await bridge.invoke(mainFrame, 'getNotificationPermission');
    assert.deepEqual(before, { ok: true, enabled: false });
    const after = await bridge.invoke(mainFrame, 'requestNotificationPermission');
    assert.equal(calls.length, 1, '默认分支必须直接调用 notificationManager.requestEnableNotification');
    assert.equal(calls[0]?.abilityInfo?.bundleName, 'cool.autoloop.console.hm');
    assert.deepEqual(after, { ok: true, enabled: true });
  } finally {
    delete globalThis.__harmonyNotifyMock;
  }
});

test('ArkTS 静态守门：拦截 Kit 命名空间当对象使用（arkts-no-ns-as-obj）', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  assert.equal(typeof buildMod.verifyArkTsNoNamespaceAsObject, 'function', '构建脚本必须导出 verifyArkTsNoNamespaceAsObject');

  const header = "import { notificationManager } from '@kit.NotificationKit';\nimport { common } from '@kit.AbilityKit';\n";
  for (const bad of [
    'const api = deps?.notificationApi ?? notificationManager;',
    'const api = notificationManager;',
    'consume(notificationManager);',
    'const opts = { notificationManager };',
    'const list = [notificationManager];',
  ]) {
    assert.throws(
      () => buildMod.verifyArkTsNoNamespaceAsObject(`${header}${bad}`, 'NativeCapabilities.ets'),
      /arkts-no-ns-as-obj/,
      `必须拦截命名空间当对象：${bad}`,
    );
  }
  assert.throws(
    () => buildMod.verifyArkTsNoNamespaceAsObject(
      "import { notificationManager as nm } from '@kit.NotificationKit';\nconst api = nm;",
      'NativeCapabilities.ets',
    ),
    /arkts-no-ns-as-obj/,
    '别名导入的命名空间当对象也必须拦截',
  );

  assert.doesNotThrow(() => buildMod.verifyArkTsNoNamespaceAsObject(`${header}
    async function ok(ctx: common.UIAbilityContext): Promise<void> {
      if (typeof notificationManager.isNotificationEnabled === 'function') {
        await notificationManager.requestEnableNotification(ctx);
      }
    }
  `, 'NativeCapabilities.ets'), '直接静态调用与类型位置引用不得误报');
});

test('ArkTS 静态守门：拦截 class implements 接口缺字段（NativeDepsHolder 漏 notificationApi）', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  assert.equal(typeof buildMod.verifyArkTsImplementsContract, 'function', '构建脚本必须导出 verifyArkTsImplementsContract');

  const entryDir = path.join(repoRoot, 'harmony/entry/src/main/ets');
  const entryFile = path.join(entryDir, 'EntryAbility.ets');
  const original = readRepoText('harmony/entry/src/main/ets/EntryAbility.ets');
  const missingField = withoutHolderNotificationApi(original);
  assert.notEqual(missingField, original, '必须能构造缺失 notificationApi 的 EntryAbility 样本');
  assert.throws(
    () => buildMod.verifyArkTsImplementsContract(missingField, entryFile, { repoRoot }),
    /arkts-implements-missing-member[\s\S]*notificationApi/,
    'NativeDepsHolder 缺少 notificationApi 字段时必须报错',
  );
  assert.doesNotThrow(() => buildMod.verifyArkTsImplementsContract(original, entryFile, { repoRoot }));
  assert.doesNotThrow(() => buildMod.verifyArkTsImplementsContract(
    readRepoText('harmony/entry/src/main/ets/HarmonyTunnelClient.ets'),
    path.join(entryDir, 'HarmonyTunnelClient.ets'),
    { repoRoot },
  ));
});

test('verifyHarmonyContract 在临时副本上拦截命名空间当对象与 Holder 缺字段回归', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const tempRoot = makeWorkspaceTempDir('harmony-arkts-ns-holder-');
  try {
    makeRepoFixture(tempRoot);
    const nativePath = path.join(tempRoot, 'harmony/entry/src/main/ets/NativeCapabilities.ets');
    const entryPath = path.join(tempRoot, 'harmony/entry/src/main/ets/EntryAbility.ets');
    const nativeOrig = readFileSync(nativePath, 'utf8');
    const entryOrig = readFileSync(entryPath, 'utf8');

    const nsRegression = nativeOrig.replace(
      'const api: NotificationManagerApiLike = deps?.notificationApi ?? new NotificationKitAdapter();',
      'const api = deps?.notificationApi ?? notificationManager;',
    );
    assert.notEqual(nsRegression, nativeOrig, '必须能构造 ?? notificationManager 回归样本');
    writeFileSync(nativePath, nsRegression, 'utf8');
    await assert.rejects(
      () => buildMod.verifyHarmonyContract({ repoRoot: tempRoot }),
      /arkts-no-ns-as-obj/,
      'verifyHarmonyContract 必须拦截 ?? notificationManager 回归',
    );
    writeFileSync(nativePath, nativeOrig, 'utf8');

    writeFileSync(entryPath, withoutHolderNotificationApi(entryOrig), 'utf8');
    await assert.rejects(
      () => buildMod.verifyHarmonyContract({ repoRoot: tempRoot }),
      /arkts-implements-missing-member[\s\S]*notificationApi/,
      'verifyHarmonyContract 必须拦截 NativeDepsHolder 缺字段回归',
    );
  } finally {
    cleanupWorkspaceTempDir(tempRoot);
  }
});
