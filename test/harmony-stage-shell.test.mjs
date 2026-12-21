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
