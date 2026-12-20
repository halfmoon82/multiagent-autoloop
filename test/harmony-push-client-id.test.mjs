// Push Kit client_id 元数据契约回归（#1242）：
// 2026-12-20 Pura X Max 真机验证：module.json5 缺 ohos.client_id 导致 pushService.getToken() 拿不到设备令牌。
// 本文件守门：
// 1) 仓库 module.json5 声明 ohos.client_id = 6917624813723295469；
// 2) scripts/build-harmony.mjs 契约校验与 Stage 合成工作区均覆盖该元数据；
// 3) 缺失或写错 client_id 时，契约校验与 Stage 合成显式失败，不静默产出无法推送的包。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const WORKSPACE_TMP_BASE = path.join(repoRoot, '.harmony-test-tmp');
const EXPECTED_CLIENT_ID = '6917624813723295469';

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

function findPushClientId(moduleJson) {
  const entries = moduleJson?.module?.metadata || [];
  return entries.find(item => item?.name === 'ohos.client_id')?.value;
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

test('module.json5 声明 Push Kit 必需的 ohos.client_id 元数据', async () => {
  const { parseJson5, EXPECTED_PUSH_CLIENT_ID } = await import('../scripts/build-harmony.mjs');
  assert.equal(EXPECTED_PUSH_CLIENT_ID, EXPECTED_CLIENT_ID, '构建脚本必须固定校验已开通推送服务的 Client ID');
  const moduleJson = parseJson5(readFileSync(path.join(repoRoot, 'harmony/entry/src/main/module.json5'), 'utf8'));
  assert.equal(findPushClientId(moduleJson), EXPECTED_CLIENT_ID);
});

test('verifyHarmonyContract 校验源码与 Stage 合成产物均带齐 ohos.client_id，缺失或错误时拒绝通过', async () => {
  const buildMod = await import('../scripts/build-harmony.mjs');
  const report = await buildMod.verifyHarmonyContract({ repoRoot });
  assert.equal(report.ok, true);
  assert.equal(report.pushClientId, EXPECTED_CLIENT_ID);

  const tempRoot = makeWorkspaceTempDir('harmony-client-id-');
  try {
    makeRepoFixture(tempRoot);
    const modulePath = path.join(tempRoot, 'harmony/entry/src/main/module.json5');
    const stageDir = path.join(tempRoot, 'stage-out');

    buildMod.stageHarmonyWorkspace({ repoRoot: tempRoot, stageDir });
    const stagedModule = buildMod.parseJson5(readFileSync(path.join(stageDir, 'entry/src/main/module.json5'), 'utf8'));
    assert.equal(findPushClientId(stagedModule), EXPECTED_CLIENT_ID, 'Stage 合成工作区必须保留 Push Kit client_id');

    const original = readFileSync(modulePath, 'utf8');
    writeFileSync(modulePath, original.replace(EXPECTED_CLIENT_ID, '0000000000000000000'), 'utf8');
    assert.throws(() => buildMod.stageHarmonyWorkspace({ repoRoot: tempRoot, stageDir }), /ohos\.client_id|client_id/i);
    await assert.rejects(() => buildMod.verifyHarmonyContract({ repoRoot: tempRoot }), /ohos\.client_id|client_id/i);

    const withoutMeta = buildMod.parseJson5(original);
    delete withoutMeta.module.metadata;
    writeFileSync(modulePath, `${JSON.stringify(withoutMeta, null, 2)}\n`, 'utf8');
    await assert.rejects(() => buildMod.verifyHarmonyContract({ repoRoot: tempRoot }), /ohos\.client_id|client_id/i);
  } finally {
    cleanupWorkspaceTempDir(tempRoot);
  }
});
