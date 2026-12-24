// 鸿蒙 Stage 壳 ArkWeb DevTools 开关回归（#1242）：
// 2026-12-20 Pura X Max 真机 DOM 诊断困难：正式包默认关闭 Web 调试，仅在显式调试构建
// （NOMOTO_HARMONY_WEB_DEBUG=1 / HARMONY_WEB_DEBUG=1）时开启 setWebDebuggingAccess(true)。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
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

async function importArkTsModule(relPath) {
  const { compileArkTsSource } = await import('../scripts/build-harmony.mjs');
  const jsCode = compileArkTsSource(readFileSync(path.join(repoRoot, relPath), 'utf8'), relPath);
  return import(`data:text/javascript;base64,${Buffer.from(jsCode, 'utf8').toString('base64')}`);
}

test('Harmony mission saves and archive HEAD use exact device bridge routes', async t => {
  const { harmonyDevicePath } = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  await t.test('mission PUT maps to the mobile session mission', () => {
    assert.equal(harmonyDevicePath('PUT', '/api/scheduling-sessions/session-1/mission'), '/api/mobile/sessions/session-1/mission');
  });
  await t.test('archive download HEAD maps to the mobile archive download', () => {
    assert.equal(harmonyDevicePath('HEAD', '/api/archive/download'), '/api/mobile/archive/download');
  });
  await t.test('other methods and neighboring paths remain blocked', () => {
    for (const [method, pathname] of [
      ['POST', '/api/scheduling-sessions/session-1/mission'],
      ['PATCH', '/api/scheduling-sessions/session-1/mission'],
      ['DELETE', '/api/scheduling-sessions/session-1/mission'],
      ['PUT', '/api/scheduling-sessions//mission'],
      ['PUT', '/api/scheduling-sessions/session-1/extra/mission'],
      ['PUT', '/api/scheduling-sessions/session-1/mission/extra'],
      ['HEAD', '/api/archive/file'],
      ['HEAD', '/api/archive/download/extra'],
    ]) {
      assert.equal(harmonyDevicePath(method, pathname), null, `${method} ${pathname}`);
    }
  });
});

test('默认构建关闭 ArkWeb DevTools，仅显式调试构建（NOMOTO_HARMONY_WEB_DEBUG=1）开启', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  assert.equal(buildMod.isHarmonyWebDebugEnabled({}), false);
  assert.equal(buildMod.isHarmonyWebDebugEnabled({ NOMOTO_HARMONY_WEB_DEBUG: '0' }), false);
  assert.equal(buildMod.isHarmonyWebDebugEnabled({ NOMOTO_HARMONY_WEB_DEBUG: 'true' }), false);
  assert.equal(buildMod.isHarmonyWebDebugEnabled({ NOMOTO_HARMONY_WEB_DEBUG: '1' }), true);
  assert.equal(buildMod.isHarmonyWebDebugEnabled({ HARMONY_WEB_DEBUG: '1' }), true);

  const releaseIndex = buildMod.buildIndexPageArkTs({ webDebugging: false });
  assert.doesNotMatch(releaseIndex, /setWebDebuggingAccess\(true\)/, '默认 release 包不得开启 Web 调试');

  const debugIndex = buildMod.buildIndexPageArkTs({ webDebugging: true });
  assert.match(debugIndex, /webview\.WebviewController\.setWebDebuggingAccess\(true\)/, '调试构建必须开启 Web 调试供 CDP 检查 DOM');
  assert.doesNotThrow(() => buildMod.verifyArkTsStrictSubset(debugIndex, 'entry/src/main/ets/pages/Index.ets'));

  const stageDir = makeWorkspaceTempDir('harmony-web-debug-stage-');
  try {
    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir, webDebugging: false });
    const stagedRelease = readFileSync(path.join(stageDir, 'entry/src/main/ets/pages/Index.ets'), 'utf8');
    assert.doesNotMatch(stagedRelease, /setWebDebuggingAccess\(true\)/);

    buildMod.stageHarmonyWorkspace({ repoRoot, stageDir, webDebugging: true });
    const stagedDebug = readFileSync(path.join(stageDir, 'entry/src/main/ets/pages/Index.ets'), 'utf8');
    assert.match(stagedDebug, /webview\.WebviewController\.setWebDebuggingAccess\(true\)/);
    assert.doesNotThrow(() => buildMod.verifyArkTsStrictSubset(stagedDebug, 'entry/src/main/ets/pages/Index.ets'));
  } finally {
    cleanupWorkspaceTempDir(stageDir);
  }
});

test('生成的 ArkWeb 页面接管网页对话框与文件选择并回传结果', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const indexSource = buildMod.buildIndexPageArkTs();

  for (const required of [
    '.onConfirm(',
    '.onAlert(',
    '.onPrompt(',
    '.onBeforeUnload(',
    'result.handleConfirm()',
    'result.handleCancel()',
    '.handlePromptConfirm(',
    '.onShowFileSelector(',
    'result.handleFileList(',
  ]) {
    assert.ok(indexSource.includes(required), `生成的 Index.ets 缺少 ${required}`);
  }
  for (const callback of ['.onConfirm((event)', '.onAlert((event)', '.onPrompt((event)', '.onBeforeUnload((event)', '.onShowFileSelector((event)']) {
    assert.equal(indexSource.split(callback).length - 1, 2, `${callback} 必须同时覆盖 shell 与控制台 Web`);
  }
  assert.equal(indexSource.split('this.promptDialogController.close()').length - 1, 2, 'prompt 的取消与确定都必须关闭原生对话框');
  assert.match(indexSource, /FileSelectorMode\.FileOpenMultipleMode/, '文件多选必须使用 ArkWeb 枚举，不得猜测数字值');
  assert.doesNotThrow(() => buildMod.verifyArkTsStrictSubset(indexSource, 'entry/src/main/ets/pages/Index.ets'));
});

test('系统返回/遮罩关闭 prompt（#1264）：onWillDismiss 回传 handleCancel 且关闭原生对话框各一次', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const indexSource = buildMod.buildIndexPageArkTs();

  // 提取生成的 onWillDismiss 回调（行为测试，非字符串匹配）：转成普通 function 以便注入 this 上下文
  const match = /onWillDismiss:\s*\(([^)]*)\)\s*=>\s*\{([\s\S]*?)\n\s*\},/.exec(indexSource);
  assert.ok(match, '生成的 Index.ets 必须带 onWillDismiss 回调（系统返回键 / 点击遮罩关闭路径）');
  const onWillDismiss = new Function('action', match[2]);

  const cancelled = [];
  let dismissed = 0;
  const action = { dismiss: () => { dismissed += 1; } };
  onWillDismiss.call({ promptResult: { handleCancel: () => cancelled.push('cancel') } }, action);
  assert.equal(cancelled.length, 1, '遮罩/返回键取消必须恰好回传一次 handleCancel');
  assert.equal(dismissed, 1, '取消后必须调用 DismissDialogAction.dismiss() 关闭原生对话框，否则对话框残留');

  // 结合生成方法验证 prompt 状态清理：showPrompt 打开 -> onWillDismiss 取消 -> handleCancel 恰好一次且 promptResult 清空
  const methodMatch = /private showPrompt\(message: string, value: string, result: JsResult\): void \{([\s\S]*?)\n  \}/.exec(indexSource);
  assert.ok(methodMatch, '生成的 Index.ets 必须带 showPrompt 方法');
  const showPrompt = new Function('message', 'value', 'result', methodMatch[1]);
  let openCount = 0;
  let promptCancelCount = 0;
  const page = {
    promptResult: null,
    promptMessage: '',
    promptValue: '',
    promptDialogController: { open: () => { openCount += 1; } },
  };
  showPrompt.call(page, '请输入内容', 'seed', { handleCancel: () => { promptCancelCount += 1; } });
  assert.equal(openCount, 1, 'showPrompt 必须打开原生 prompt 对话框');
  onWillDismiss.call(page, action);
  assert.equal(promptCancelCount, 1, '取消时 prompt 结果必须恰好回传一次 handleCancel');
  assert.equal(page.promptResult, null, '取消后必须清空 promptResult 状态');
  assert.equal(dismissed, 2, 'dismissed 应累计为两次（独立回调 + showPrompt 流程各一次）');
});

test('原生运行时仅在显式 webDebugging=true 时调用 setWebDebuggingAccess(true)，默认关闭', async () => {
  const poolMod = await importArkTsModule('harmony/entry/src/main/ets/ConsoleTabPool.ets');
  const abilityMod = await importArkTsModule('harmony/entry/src/main/ets/EntryAbility.ets');
  assert.equal(typeof poolMod.applyHarmonyWebDebuggingAccess, 'function');

  const calls = [];
  const staticApi = { setWebDebuggingAccess: enabled => calls.push(enabled) };
  assert.equal(poolMod.applyHarmonyWebDebuggingAccess(staticApi, false), false);
  assert.equal(poolMod.applyHarmonyWebDebuggingAccess(staticApi, undefined), false);
  assert.equal(poolMod.applyHarmonyWebDebuggingAccess(null, true), false);
  assert.deepEqual(calls, [], '未显式开启时绝不调用 setWebDebuggingAccess');
  assert.equal(poolMod.applyHarmonyWebDebuggingAccess(staticApi, true), true);
  assert.deepEqual(calls, [true]);

  const defaultRt = abilityMod.createHarmonyStageRuntime({ webviewApi: { setWebDebuggingAccess: enabled => calls.push(enabled) } });
  assert.equal(defaultRt.isWebDebuggingEnabled(), false);

  calls.length = 0;
  const debugRt = abilityMod.createHarmonyStageRuntime({
    webDebugging: true,
    webviewApi: { setWebDebuggingAccess: enabled => calls.push(enabled) },
  });
  assert.equal(debugRt.isWebDebuggingEnabled(), true);
  assert.deepEqual(calls, [true], '调试运行时启动即开启 Web 调试，覆盖壳层与全部控制台标签页');
});

// ---------- harmony-native-write-auth：操作级认证、运行取消、分享、触觉与先查体积预览 ----------
function makeFakeUserAuthApi({ result = 12500000, authType = 4, onStart } = {}) {
  const seen = [];
  return {
    seen,
    api: {
      UserAuthType: { PIN: 1, FACE: 2, FINGERPRINT: 4 },
      AuthTrustLevel: { ATL3: 30000 },
      UserAuthResultCode: { SUCCESS: 12500000 },
      getUserAuthInstance(authParam, widgetParam) {
        seen.push({ authParam, widgetParam });
        let cb = null;
        return {
          on(_type, callback) { cb = callback; },
          off() {},
          start() {
            if (onStart) onStart({ authParam, widgetParam });
            cb?.onResult({ result, authType });
          },
        };
      },
    },
  };
}

test('harmony-native-write-auth：确认设计稿（design-confirm）与关闭会话（close）不走操作级生物识别，直接放行', async () => {
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const authCalls = [];
  const forwarded = [];
  const handler = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    verifyOperationAuth: async req => { authCalls.push(req); return { ok: true, method: 'FINGERPRINT' }; },
    forwardApi: async (target, init) => {
      forwarded.push({ target, method: init.method });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
    },
  });

  const confirmRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/sess-1/design-confirm',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(confirmRes.status, 200);

  const closeRes = await handler({
    url: 'nomoto://console/api/scheduling-sessions/sess-1/close',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(closeRes.status, 200);

  assert.equal(authCalls.length, 0, '确认设计稿与关闭会话不应触发操作级生物识别');
  assert.deepEqual(forwarded, [
    { target: '/api/mobile/sessions/sess-1/design-confirm', method: 'POST' },
    { target: '/api/mobile/sessions/sess-1/close', method: 'POST' },
  ]);
});

test('harmony-native-write-auth：放行计划（approve-plan）操作级生物识别通过才转发，失败/取消/切控制台/目标变化零请求+403+双震', async () => {
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const cases = [
    {
      name: '认证失败',
      verify: async () => ({ ok: false, method: 'FINGERPRINT', error: 'USER_AUTH_CODE_12500001' }),
      code: 'OPERATION_AUTH_FAILED',
    },
    {
      name: '用户取消认证',
      verify: async () => ({ ok: false, method: 'FACE', error: 'USER_AUTH_CODE_12500003' }),
      code: 'OPERATION_AUTH_FAILED',
    },
    {
      name: '认证期间切换控制台',
      verify: async (_req, state) => { state.activeConsoleId = 'c2'; return { ok: true, method: 'FINGERPRINT' }; },
      code: 'OPERATION_AUTH_CONSOLE_SWITCHED',
    },
    {
      name: '认证期间目标对象变化',
      verify: async (_req, state) => { state.fingerprint = 'plan-v2'; return { ok: true, method: 'PIN' }; },
      code: 'OPERATION_AUTH_TARGET_CHANGED',
    },
  ];

  for (const item of cases) {
    const state = { activeConsoleId: 'c1', fingerprint: 'plan-v1' };
    const forwarded = [];
    const haptics = [];
    const handler = schemeMod.createNomotoSchemeHandler({
      consoleId: 'c1',
      getFoldMode: () => 'outer',
      canAccess: () => true,
      getDeviceToken: () => 'tok-1',
      readStaticAsset: () => null,
      getActiveConsoleId: () => state.activeConsoleId,
      getOperationTargetFingerprint: () => state.fingerprint,
      verifyOperationAuth: req => item.verify(req, state),
      triggerHaptic: async pattern => { haptics.push(pattern); return { ok: true, pattern, pulses: pattern === 'error' ? 2 : 1 }; },
      forwardApi: async (target, init) => {
        forwarded.push({ target, method: init.method });
        return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"ok":true}' };
      },
    });
    const res = await handler({
      url: 'nomoto://console/api/scheduling-sessions/sess-approve/approve-plan',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 403, `${item.name} 必须返回 403`);
    const body = JSON.parse(res.body);
    assert.equal(body.error, '验证未通过，操作未执行', `${item.name} 必须返回固定拒绝文案`);
    assert.equal(body.code, item.code);
    assert.equal(forwarded.length, 0, `${item.name} 不得发出任何写请求`);
    assert.deepEqual(haptics, ['error'], `${item.name} 必须触发错误双震`);
  }

  // 验证通过且上下文稳定时正常放行
  const forwardedOk = [];
  const authReqs = [];
  const handlerOk = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    getActiveConsoleId: () => 'c1',
    getOperationTargetFingerprint: () => 'plan-v1',
    verifyOperationAuth: async req => { authReqs.push(req); return { ok: true, method: 'PIN' }; },
    forwardApi: async (target, init) => {
      forwardedOk.push({ target, method: init.method });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"approved":true}' };
    },
  });
  const okRes = await handlerOk({
    url: 'nomoto://console/api/scheduling-sessions/sess-approve/approve-plan',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(okRes.status, 200);
  assert.equal(authReqs.length, 1);
  assert.equal(authReqs[0].action, 'approve-plan');
  assert.equal(authReqs[0].targetId, 'sess-approve');
  assert.deepEqual(forwardedOk, [{ target: '/api/mobile/sessions/sess-approve/approve-plan', method: 'POST' }]);
});

test('harmony-native-write-auth：取消运行（POST /api/dag-runs/:id/cancel）受操作级认证保护，且其余运行写按钮隐藏并硬拦截', async () => {
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  assert.equal(schemeMod.harmonyDevicePath('POST', '/api/dag-runs/dagrun-123/cancel'), '/api/mobile/dag-runs/dagrun-123/cancel');
  assert.equal(schemeMod.harmonyDevicePath('POST', '/api/dag-runs/dagrun-123/slot-release'), null);
  assert.equal(schemeMod.harmonyDevicePath('POST', '/api/dag-runs/dagrun-123/revive'), null);

  const html = schemeMod.injectHarmonyShellAttributes('<!doctype html><html><head><title>x</title></head><body></body></html>', 'outer', 'p1');
  assert.match(html, /harmony-native-write-auth-style/);
  assert.match(html, /\[data-slot-release\]/);
  assert.match(html, /\[data-slot-verify\]/);
  assert.match(html, /\[data-dag-revive\]/);

  const state = { activeConsoleId: 'c1', targetFp: 'run-active' };
  const forwarded = [];
  const haptics = [];
  let allow = false;
  const handler = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'outer',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    getActiveConsoleId: () => state.activeConsoleId,
    getOperationTargetFingerprint: () => state.targetFp,
    verifyOperationAuth: async req => {
      assert.equal(req.action, 'dag-cancel');
      assert.equal(req.targetId, 'dagrun-123');
      return allow ? { ok: true, method: 'FINGERPRINT' } : { ok: false, method: 'FINGERPRINT', error: 'USER_AUTH_CANCELLED' };
    },
    triggerHaptic: async pattern => { haptics.push(pattern); return { ok: true, pattern, pulses: pattern === 'error' ? 2 : 1 }; },
    forwardApi: async (target, init) => {
      forwarded.push({ target, method: init.method });
      return { status: 200, headers: { 'content-type': 'application/json' }, body: '{"runId":"dagrun-123","publish":{"cancelRequested":true}}' };
    },
  });

  // 认证失败：0 请求 + 403 固定文案 + 双震
  const denied = await handler({
    url: 'nomoto://console/api/dag-runs/dagrun-123/cancel',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(denied.status, 403);
  assert.equal(JSON.parse(denied.body).error, '验证未通过，操作未执行');
  assert.equal(forwarded.length, 0);
  assert.deepEqual(haptics, ['error']);

  // slot-release / revive 硬拦截
  for (const blockedPath of ['/api/dag-runs/dagrun-123/slot-release', '/api/dag-runs/dagrun-123/revive']) {
    const blocked = await handler({
      url: `nomoto://console${blockedPath}`,
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(blocked.status, 403);
  }
  assert.equal(forwarded.length, 0);

  // 认证通过：转发至 /api/mobile/dag-runs/dagrun-123/cancel
  allow = true;
  const ok = await handler({
    url: 'nomoto://console/api/dag-runs/dagrun-123/cancel',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(forwarded, [{ target: '/api/mobile/dag-runs/dagrun-123/cancel', method: 'POST' }]);
});

test('harmony-native-write-auth：操作级系统认证含系统锁屏密码兜底，不因 startupLockEnabled=false 或已解锁跳过，且拒绝子 frame', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const fakeAuth = makeFakeUserAuthApi({ result: 12500000, authType: 1 });
  const bridge = nativeMod.createNativeCapabilitiesBridge({ userAuthApi: fakeAuth.api });
  const trusted = { isMainFrame: true, origin: 'nomoto://console' };

  // 即便先解锁并关闭应用生物识别开关，操作级确认仍必须触发系统级验证（含系统锁屏 PIN 兜底）
  await bridge.authenticateBiometric(trusted);
  await bridge.setDevicePreferences(trusted, { startupLockEnabled: false });
  fakeAuth.seen.length = 0;

  const resApprove = await bridge.authenticateOperationBiometric(trusted, { action: 'approve-plan', targetId: 'sess-9' });
  assert.equal(resApprove.ok, true);
  assert.equal(resApprove.method, 'PIN');
  assert.equal(fakeAuth.seen.length, 1);
  assert.deepEqual(fakeAuth.seen[0].authParam.authType, [2, 4, 1], '必须传 FACE/FINGERPRINT/PIN（系统锁屏密码兜底）');
  assert.match(fakeAuth.seen[0].widgetParam.title, /放行计划/);

  const resCancel = await bridge.authenticateOperationBiometric(trusted, { action: 'dag-cancel', targetId: 'dagrun-9' });
  assert.equal(resCancel.ok, true);
  assert.equal(fakeAuth.seen.length, 2);
  assert.match(fakeAuth.seen[1].widgetParam.title, /取消运行/);

  // 子 frame / 无源沙箱一律拒绝
  await assert.rejects(
    () => bridge.authenticateOperationBiometric({ isMainFrame: false, origin: 'nomoto://console' }, { action: 'dag-cancel', targetId: 'dagrun-9' }),
    /BRIDGE_FORBIDDEN_FRAME/,
  );
  await assert.rejects(
    () => bridge.authenticateOperationBiometric({ isMainFrame: true, origin: 'null' }, { action: 'approve-plan', targetId: 'sess-9' }),
    /BRIDGE_FORBIDDEN_FRAME/,
  );
});

test('harmony-native-write-auth：产物系统分享（bridge + scheme 端点）强制同源/顶层与路径校验', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const sharedCalls = [];
  const sampleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

  const bridge = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async () => new Response(sampleBytes, { status: 200, headers: { 'content-type': 'image/png' } }),
    },
  });
  const trusted = { isMainFrame: true, origin: 'nomoto://console' };
  const bridgeShare = await bridge.shareArtifact(
    trusted,
    'c1',
    { sessionId: 'sess-1', path: 'docs/report.png' },
    {
      shareImpl: async (fileName, bytes, mimeType) => {
        sharedCalls.push({ fileName, size: bytes.byteLength, mimeType });
        return { ok: true, shared: true, fileName };
      },
    },
  );
  assert.equal(bridgeShare.ok, true);
  assert.equal(bridgeShare.shared, true);
  assert.deepEqual(sharedCalls, [{ fileName: 'report.png', size: 4, mimeType: 'image/png' }]);

  await assert.rejects(
    () => bridge.shareArtifact({ isMainFrame: false, origin: 'nomoto://console' }, 'c1', { sessionId: 'sess-1', path: 'docs/report.png' }),
    /BRIDGE_FORBIDDEN_FRAME/,
  );
  await assert.rejects(
    () => bridge.shareArtifact(trusted, 'c1', { sessionId: 'sess-1', path: '../secret.png' }),
    /INVALID_ARTIFACT_PATH/,
  );

  // scheme 内部同源分享端点
  const schemeShared = [];
  const handler = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    shareArtifact: async (fileName, bytes, mimeType) => {
      schemeShared.push({ fileName, size: bytes.byteLength, mimeType });
      return { ok: true, shared: true, fileName };
    },
    forwardApi: async target => {
      assert.equal(target, '/api/mobile/sessions/sess-1/download?path=docs%2Fpic.png');
      return { status: 200, headers: { 'content-type': 'image/png' }, body: '', bodyBytes: sampleBytes };
    },
  });

  // 缺控制台头或跨站/无源沙箱拒绝
  assert.equal((await handler({
    url: 'nomoto://console/__harmony_native__/share-artifact',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 'sess-1', path: 'docs/pic.png' }),
  })).status, 403);
  assert.equal((await handler({
    url: 'nomoto://console/__harmony_native__/share-artifact',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', 'sec-fetch-site': 'cross-site' },
    body: JSON.stringify({ sessionId: 'sess-1', path: 'docs/pic.png' }),
  })).status, 403);
  assert.equal((await handler({
    url: 'nomoto://console/__harmony_native__/share-artifact',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: 'null' },
    body: JSON.stringify({ sessionId: 'sess-1', path: 'docs/pic.png' }),
  })).status, 403);
  // 越界路径 400
  assert.equal((await handler({
    url: 'nomoto://console/__harmony_native__/share-artifact',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ sessionId: 'sess-1', path: '../etc/passwd' }),
  })).status, 400);
  // 合法同源请求触发系统分享
  const okShare = await handler({
    url: 'nomoto://console/__harmony_native__/share-artifact',
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', 'sec-fetch-site': 'same-origin' },
    body: JSON.stringify({ sessionId: 'sess-1', path: 'docs/pic.png' }),
  });
  assert.equal(okShare.status, 200);
  assert.equal(JSON.parse(okShare.body).shared, true);
  assert.deepEqual(schemeShared, [{ fileName: 'pic.png', size: 4, mimeType: 'image/png' }]);
});

test('harmony-native-write-auth：触觉反馈（发送成功轻震一次，失败双震）', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');

  const pulses = [];
  const fakeVibrator = {
    startVibration: async (effect, attr) => { pulses.push({ duration: effect.duration, usage: attr.usage }); },
  };
  const okVib = await nativeMod.triggerHapticFeedback('success', fakeVibrator);
  assert.equal(okVib.ok, true);
  assert.equal(okVib.pulses, 1);
  assert.equal(pulses.length, 1);
  assert.equal(pulses[0].duration, 25);

  pulses.length = 0;
  const errVib = await nativeMod.triggerHapticFeedback('error', fakeVibrator);
  assert.equal(errVib.ok, true);
  assert.equal(errVib.pulses, 2);
  assert.equal(pulses.length, 2);

  // 消息发送 200 -> success，500/网络异常 -> error
  const triggered = [];
  let mode = 'ok';
  const handler = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    triggerHaptic: async pattern => { triggered.push(pattern); return { ok: true, pattern, pulses: pattern === 'error' ? 2 : 1 }; },
    forwardApi: async () => {
      if (mode === 'throw') throw new Error('network down');
      return { status: mode === 'ok' ? 200 : 500, headers: { 'content-type': 'application/json' }, body: '{}' };
    },
  });

  const msgOk = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/messages',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(msgOk.status, 200);

  mode = 'fail';
  const msgFail = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/messages',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(msgFail.status, 500);

  mode = 'throw';
  const msgErr = await handler({
    url: 'nomoto://console/api/scheduling-sessions/s1/messages',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(msgErr.status, 502);
  assert.deepEqual(triggered, ['success', 'error', 'error']);
});

test('harmony-native-write-auth：原生预览先查体积（HEAD 优先、1 字节 Range 兜底），>20MB 不下载正文', async () => {
  const nativeMod = await importArkTsModule('harmony/entry/src/main/ets/NativeCapabilities.ets');
  const schemeMod = await importArkTsModule('harmony/entry/src/main/ets/NomotoSchemeHandler.ets');
  const trusted = { isMainFrame: true, origin: 'nomoto://console' };
  const over20Mb = 21 * 1024 * 1024;

  // 1) HEAD 返回 >20MB：零 GET 请求、零 arrayBuffer 读取
  const callsHead = [];
  let arrayBufferReads = 0;
  const bridgeHead = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (_cid, target, init) => {
        const method = init?.method ?? 'GET';
        callsHead.push({ method, target, range: init?.headers?.range ?? null });
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(over20Mb) }),
          arrayBuffer: async () => { arrayBufferReads += 1; return new ArrayBuffer(0); },
          text: async () => '',
        };
      },
    },
  });
  const resHead = await bridgeHead.readArtifactPreview(trusted, 'c1', { sessionId: 's1', path: 'media/huge.mp4' });
  assert.equal(resHead.ok, false);
  assert.equal(resHead.error, '文件超过 20MB，请下载后查看');
  assert.equal(callsHead.length, 1);
  assert.equal(callsHead[0].method, 'HEAD');
  assert.equal(arrayBufferReads, 0, 'HEAD 命中超限后不得触发任何正文读取');

  // 2) HEAD 返回 405 时降级 1 字节 Range 探测：零全量 GET、零全量正文读取
  const callsRange = [];
  const bridgeRange = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (_cid, target, init) => {
        const method = init?.method ?? 'GET';
        const range = init?.headers?.range ?? null;
        callsRange.push({ method, target, range });
        if (method === 'HEAD') {
          return { ok: false, status: 405, headers: new Headers(), arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
        }
        if (range === 'bytes=0-0') {
          return {
            ok: true,
            status: 206,
            headers: new Headers({ 'content-range': `bytes 0-0/${over20Mb}` }),
            arrayBuffer: async () => { arrayBufferReads += 1; return new ArrayBuffer(1); },
            text: async () => '',
          };
        }
        throw new Error('不应发起全量 GET');
      },
    },
  });
  const resRange = await bridgeRange.readArtifactPreview(trusted, 'c1', { sessionId: 's1', path: 'media/huge.pdf' });
  assert.equal(resRange.ok, false);
  assert.equal(resRange.error, '文件超过 20MB，请下载后查看');
  assert.deepEqual(callsRange.map(c => [c.method, c.range]), [['HEAD', null], ['GET', 'bytes=0-0']]);
  assert.equal(arrayBufferReads, 0);

  // 3) 小图（<=20MB）：HEAD + GET 成功返回 base64
  const callsSmall = [];
  const tinyPng = new Uint8Array([1, 2, 3, 4]);
  const bridgeSmall = nativeMod.createNativeCapabilitiesBridge({
    tunnelClient: {
      fetchForConsole: async (_cid, _target, init) => {
        const method = init?.method ?? 'GET';
        callsSmall.push(method);
        if (method === 'HEAD') {
          return { ok: true, status: 200, headers: new Headers({ 'content-length': String(tinyPng.byteLength) }), arrayBuffer: async () => new ArrayBuffer(0), text: async () => '' };
        }
        return new Response(tinyPng, { status: 200, headers: { 'content-length': String(tinyPng.byteLength), 'content-type': 'image/png' } });
      },
    },
  });
  const resSmall = await bridgeSmall.readArtifactPreview(trusted, 'c1', { sessionId: 's1', path: 'docs/tiny.png' });
  assert.equal(resSmall.ok, true);
  assert.equal(resSmall.kind, 'image');
  assert.equal(resSmall.mimeType, 'image/png');
  assert.deepEqual(callsSmall, ['HEAD', 'GET']);

  // 4) NomotoSchemeHandler 转发 HEAD /download 保持 HEAD 方法而非退化成 GET
  const forwardedMethods = [];
  const schemeHandler = schemeMod.createNomotoSchemeHandler({
    consoleId: 'c1',
    getFoldMode: () => 'inner',
    canAccess: () => true,
    getDeviceToken: () => 'tok-1',
    readStaticAsset: () => null,
    forwardApi: async (_target, init) => {
      forwardedMethods.push(init.method);
      return { status: 200, headers: { 'content-length': '2048', 'content-type': 'image/png' }, body: '' };
    },
  });
  const headResp = await schemeHandler({
    url: 'nomoto://console/api/scheduling-sessions/s1/download?path=docs%2Ftiny.png&inline=1',
    method: 'HEAD',
  });
  assert.equal(headResp.status, 200);
  assert.equal(headResp.headers['content-length'], '2048');
  assert.equal(headResp.body, '');
  assert.deepEqual(forwardedMethods, ['HEAD']);
});

test('harmony-native-write-auth：生成的 Index.ets 接线当前控制台提供者与系统分享上下文提供者并过严格 ArkTS 守门', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const indexSource = buildMod.buildIndexPageArkTs();
  assert.match(indexSource, /import \{ setHarmonyActiveConsoleProvider \} from '\.\.\/NomotoSchemeHandler';/);
  assert.match(indexSource, /import \{ setHarmonyShareContextProvider \} from '\.\.\/NativeCapabilities';/);
  assert.match(indexSource, /setHarmonyActiveConsoleProvider\(/);
  assert.match(indexSource, /setHarmonyShareContextProvider\(/);
  assert.match(indexSource, /setHarmonyActiveConsoleProvider\(null\)/);
  assert.match(indexSource, /setHarmonyShareContextProvider\(null\)/);
  assert.doesNotThrow(() => buildMod.verifyArkTsStrictSubset(indexSource, 'entry/src/main/ets/pages/Index.ets'));
});
