// verify-budget 单测：V0–V3 风险分层定档（声明∪真实 diff）、fail-closed 回落、
// 精确 (commit, verifyTier, envContractDigest) 缓存契约、审阅摘要、0600 遥测与环境隔离。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DOC_GUARD_REGISTRY,
  VERIFY_TIERS,
  resolveVerifyBudget,
  computeEnvContractDigest,
  computeVerifyCacheKey,
  verifyCacheFileName,
  verifyCacheEntryMatches,
  clearVerifyCache,
  formatVerifiedSummary,
  recordVerifyTelemetry,
  sanitizeVerifyChildEnv,
} from '../src/verify-budget.mjs';

const TMP_BASE = join(process.cwd(), '.tmp');
const tempDirs = [];
function tempDir(prefix) {
  mkdirSync(TMP_BASE, { recursive: true });
  const dir = mkdtempSync(join(TMP_BASE, `verify-budget-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}
after(() => {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* 已清理 */ }
  }
});

const MODERN_PKG = { scripts: { test: 'node scripts/run-tests.mjs', 'test:base': 'node scripts/run-tests.mjs --profile=base' } };
const LEGACY_PKG = { scripts: { test: 'node scripts/run-tests.mjs' } };

test('档位集合固定为 V0..V3', () => {
  assert.deepEqual([...VERIFY_TIERS], ['V0', 'V1', 'V2', 'V3']);
});

test('V0：已映射文档跑注册表内守卫测试', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['docs/scheduling-contract.md'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V0');
  assert.equal(budget.command, 'node --test test/scheduling-contract.test.mjs');
  assert.deepEqual(budget.guardTests, ['test/scheduling-contract.test.mjs']);
  assert.ok(budget.changedFiles.includes('docs/scheduling-contract.md'));
});

test('V0 反例：未映射文档 fail-closed 回落 test:base（文档守卫盲区）', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['docs/brand-new-unmapped-doc.md'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, 'npm run test:base');
  assert.equal(budget.failClosed, true);
  assert.ok(budget.reasons.some(r => r.startsWith('v0-fail-closed:')));
});

test('V0 反例：注册表缺失/为空时即使文档已映射也 fail-closed 回落 test:base', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['docs/scheduling-contract.md'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
    docGuardRegistry: {},
  });
  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, 'npm run test:base');
  assert.equal(budget.failClosed, true);
});

test('V0 只收纯文档：文档+代码混合不享 V0，回落 V1', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['docs/scheduling-contract.md', 'src/foo.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, 'npm run test:base');
});

test('V0 注册表非空且每项映射到真实守卫测试文件', () => {
  assert.ok(Object.keys(DOC_GUARD_REGISTRY).length > 0);
  for (const [doc, guards] of Object.entries(DOC_GUARD_REGISTRY)) {
    assert.ok(Array.isArray(guards) && guards.length > 0, `${doc} 映射为空`);
    for (const guard of guards) assert.match(guard, /^test\/[A-Za-z0-9._-]+\.test\.mjs$/);
  }
});

test('V1：普通非敏感文件跑 test:base', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/card-quality.mjs'],
    actualChangedFiles: ['test/card-quality.test.mjs'],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, 'npm run test:base');
});

test('V1 反例：老分支 package.json 缺 test:base 自动回落 npm test', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/card-quality.mjs'],
    actualChangedFiles: [],
    packageJson: LEGACY_PKG,
  });
  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, 'npm test');
});

test('V2 反例：声明普通文件但真实 diff 越界触及扩展敏感文件升至 V2', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/foo.mjs'],
    actualChangedFiles: ['src/session-codex-home.mjs'],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm run test:base');
  assert.ok(budget.reasons.some(r => r.startsWith('v2-sensitive-file:')));
});

test('V2：dag-tier 5 项敏感控制面文件同样升 V2', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: [],
    actualChangedFiles: ['src/session-permission.mjs'],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V2');
  assert.ok(budget.reasons.some(r => r === 'v2-sensitive-file:src/session-permission.mjs'));
});

test('V2：映射 UI 文件按确定性映射追加对应浏览器套件命令', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['public/harmony-topbar.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm run test:base && node test/browser-harmony-topbar.spec.mjs');
  assert.deepEqual(budget.browserSuites, ['test/browser-harmony-topbar.spec.mjs']);
});

test('V2：未映射 UI 路径保守运行全量 npm run test:browser', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['public/qr.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm run test:base && npm run test:browser');
  assert.deepEqual(budget.browserSuites, ['npm run test:browser']);
});

test('V3 反例：门禁/测试执行器自改强制 V3 全量', () => {
  for (const file of ['scripts/run-tests.mjs', 'src/verify-budget.mjs', 'src/dag-publish.mjs', 'package.json']) {
    const budget = resolveVerifyBudget({
      declaredFiles: ['docs/readme-touch.md'],
      actualChangedFiles: [file],
      packageJson: LEGACY_PKG,
    });
    assert.equal(budget.verifyTier, 'V3', file);
    assert.equal(budget.command, 'npm test');
    assert.ok(budget.reasons.some(r => r.startsWith('v3-gate-file:')), file);
  }
});

test('V3：glob 类门禁路径（.github/**、docs/install/**、src/plugins/notebooklm/**）', () => {
  for (const file of ['.github/workflows/ci.yml', 'docs/install/windows.md', 'src/plugins/notebooklm/tools.mjs']) {
    const budget = resolveVerifyBudget({ declaredFiles: [file], actualChangedFiles: [], packageJson: MODERN_PKG });
    assert.equal(budget.verifyTier, 'V3', file);
  }
});

test('V3：同提交触及 public/** 时全量之外必要时含浏览器', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/dag-controller.mjs', 'public/app.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_PKG,
  });
  assert.equal(budget.verifyTier, 'V3');
  assert.equal(budget.command, 'npm test && npm run test:browser');
});

test('union 取最高风险：声明普通+真实 diff 敏感/门禁文件', () => {
  const v2 = resolveVerifyBudget({ declaredFiles: ['src/foo.mjs'], actualChangedFiles: ['src/config.mjs'], packageJson: MODERN_PKG });
  assert.equal(v2.verifyTier, 'V2');
  const v3 = resolveVerifyBudget({ declaredFiles: ['src/foo.mjs'], actualChangedFiles: ['scripts/start.mjs'], packageJson: MODERN_PKG });
  assert.equal(v3.verifyTier, 'V3');
  // union 去重且排序稳定
  const union = resolveVerifyBudget({ declaredFiles: ['b.md'], actualChangedFiles: ['a.md', 'b.md'], packageJson: MODERN_PKG });
  assert.deepEqual(union.changedFiles, ['a.md', 'b.md']);
});

test('envContractDigest：确定性且覆盖 Node 版本/锁文件/run-tests/package.json', () => {
  const repo = tempDir('env');
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  writeFileSync(join(repo, 'package.json'), JSON.stringify(MODERN_PKG));
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":3}');
  writeFileSync(join(repo, 'scripts/run-tests.mjs'), 'export const x = 1;\n');
  const base = computeEnvContractDigest({ repoRoot: repo, nodeVersion: 'v24.0.0' });
  assert.equal(base, computeEnvContractDigest({ repoRoot: repo, nodeVersion: 'v24.0.0' }));
  assert.notEqual(base, computeEnvContractDigest({ repoRoot: repo, nodeVersion: 'v24.1.0' }));
  writeFileSync(join(repo, 'scripts/run-tests.mjs'), 'export const x = 2;\n');
  assert.notEqual(base, computeEnvContractDigest({ repoRoot: repo, nodeVersion: 'v24.0.0' }));
  writeFileSync(join(repo, 'scripts/run-tests.mjs'), 'export const x = 1;\n');
  writeFileSync(join(repo, 'package-lock.json'), '{"lockfileVersion":4}');
  assert.notEqual(base, computeEnvContractDigest({ repoRoot: repo, nodeVersion: 'v24.0.0' }));
  assert.match(base, /^[0-9a-f]{32}$/);
});

test('缓存键：精确三元组、跨档绝不复用、确定性', () => {
  const key = (commit, tier, digest) => computeVerifyCacheKey({ commit, verifyTier: tier, envContractDigest: digest });
  const k1 = key('c1', 'V1', 'd1');
  assert.equal(k1, key('c1', 'V1', 'd1'));
  assert.match(k1, /^[0-9a-f]{40}$/);
  // 跨档不复用
  assert.notEqual(k1, key('c1', 'V0', 'd1'));
  assert.notEqual(k1, key('c1', 'V2', 'd1'));
  assert.notEqual(k1, key('c1', 'V3', 'd1'));
  // commit / digest 变化即失效
  assert.notEqual(k1, key('c2', 'V1', 'd1'));
  assert.notEqual(k1, key('c1', 'V1', 'd2'));
  // 文件名安全且含完整键
  assert.equal(verifyCacheFileName(k1), `verify-${k1}.json`);
});

test('缓存条目校验：三元组全等才命中，任一不符即失效', () => {
  const entry = { commit: 'c1', verifyTier: 'V2', envContractDigest: 'd1' };
  assert.equal(verifyCacheEntryMatches(entry, { commit: 'c1', verifyTier: 'V2', envContractDigest: 'd1' }), true);
  assert.equal(verifyCacheEntryMatches(entry, { commit: 'c1', verifyTier: 'V1', envContractDigest: 'd1' }), false);
  assert.equal(verifyCacheEntryMatches(entry, { commit: 'c0', verifyTier: 'V2', envContractDigest: 'd1' }), false);
  assert.equal(verifyCacheEntryMatches(entry, { commit: 'c1', verifyTier: 'V2', envContractDigest: 'd0' }), false);
  assert.equal(verifyCacheEntryMatches(null, { commit: 'c1', verifyTier: 'V2', envContractDigest: 'd1' }), false);
});

test('clearVerifyCache：rmSync 精确清理目标缓存文件，不影响其它键', () => {
  const dir = tempDir('cache');
  const keyA = computeVerifyCacheKey({ commit: 'c1', verifyTier: 'V1', envContractDigest: 'd1' });
  const keyB = computeVerifyCacheKey({ commit: 'c1', verifyTier: 'V2', envContractDigest: 'd1' });
  const fileA = join(dir, verifyCacheFileName(keyA));
  const fileB = join(dir, verifyCacheFileName(keyB));
  writeFileSync(fileA, '{}');
  writeFileSync(fileB, '{}');
  assert.equal(clearVerifyCache(dir, keyA), true);
  assert.throws(() => statSync(fileA));
  assert.doesNotThrow(() => statSync(fileB));
  assert.equal(clearVerifyCache(dir, keyA), false); // 幂等
});

test('审阅摘要：结构化只读、字段固定、changedFiles 排序稳定', () => {
  const text = formatVerifiedSummary({
    commit: 'abc123',
    verifyTier: 'V2',
    command: 'npm run test:base',
    changedFiles: ['b.mjs', 'a.mjs'],
    envContractDigest: 'deadbeef',
    verifiedAt: '2026-12-31T00:00:00.000Z',
  });
  assert.equal(typeof text, 'string');
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed).sort(), ['changedFiles', 'command', 'commit', 'envContractDigest', 'verifiedAt', 'verifyTier']);
  assert.deepEqual(parsed.changedFiles, ['a.mjs', 'b.mjs']);
  assert.equal(parsed.verifyTier, 'V2');
});

test('遥测：0600 追加写、多次追加不丢行、失败静默不抛出', () => {
  const dir = tempDir('telemetry');
  const file = join(dir, 'nested', 'verify-telemetry.jsonl');
  assert.equal(recordVerifyTelemetry({ telemetryPath: file, entry: { commit: 'c1', durationMs: 12 } }), true);
  assert.equal(recordVerifyTelemetry({ telemetryPath: file, entry: { commit: 'c1', durationMs: 34 } }), true);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.map(l => l.durationMs), [12, 34]);
  // 失败静默：父路径是文件而非目录
  assert.equal(recordVerifyTelemetry({ telemetryPath: join(file, 'x.jsonl'), entry: {} }), false);
  assert.equal(recordVerifyTelemetry({ telemetryPath: '', entry: {} }), false);
});

test('环境净化：绝不向测试子进程暴露 AGENT_AUTOLOOP_HOME 等隔离键', () => {
  const env = sanitizeVerifyChildEnv({
    AGENT_AUTOLOOP_HOME: '/home/agent',
    AGENT_AUTOLOOP_RUN: 'run-1',
    AGENT_AUTOLOOP_CONTEXT: 'ctx',
    PATH: '/usr/bin',
    HOME: '/home/dev',
    HTTPS_PROXY: 'http://proxy:8080',
  });
  assert.equal(env.AGENT_AUTOLOOP_HOME, undefined);
  assert.equal(env.AGENT_AUTOLOOP_RUN, undefined);
  assert.equal(env.AGENT_AUTOLOOP_CONTEXT, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/dev');
  assert.equal(env.HTTPS_PROXY, 'http://proxy:8080');
  // 缺省取 process.env 亦不泄漏
  const fromProcess = sanitizeVerifyChildEnv();
  assert.ok(Object.keys(fromProcess).every(key => !key.toUpperCase().startsWith('AGENT_AUTOLOOP_')));
});