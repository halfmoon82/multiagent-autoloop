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
