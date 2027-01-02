// verify-budget 单测：V0–V3 风险分层定档（声明∪真实 diff）、fail-closed 回落、
// 精确 (commit, verifyTier, envContractDigest) 缓存契约、审阅摘要、0600 遥测与环境隔离。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DOC_GUARD_REGISTRY,
  TEMP_HOME_INCOMPATIBLE_BROWSER_SUITES,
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
  // 现在有两个守卫测试：scheduling-contract 和 ponytail-injection
  assert.ok(budget.command.includes('test/scheduling-contract.test.mjs'));
  assert.ok(budget.command.includes('test/ponytail-injection.test.mjs'));
  assert.ok(budget.guardTests.includes('test/scheduling-contract.test.mjs'));
  assert.ok(budget.guardTests.includes('test/ponytail-injection.test.mjs'));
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
  const MODERN_WITH_BROWSER = { ...MODERN_PKG, scripts: { ...MODERN_PKG.scripts, 'test:browser': 'node test/browser.js' } };
  const budget = resolveVerifyBudget({
    declaredFiles: ['public/qr.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_WITH_BROWSER,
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
  const MODERN_WITH_BROWSER = { ...MODERN_PKG, scripts: { ...MODERN_PKG.scripts, 'test:browser': 'node test/browser.js' } };
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/dag-controller.mjs', 'public/app.mjs'],
    actualChangedFiles: [],
    packageJson: MODERN_WITH_BROWSER,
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

test('环境净化：严格最小白名单，仅透传 PATH/HOME/TMPDIR/NODE_OPTIONS', () => {
  const env = sanitizeVerifyChildEnv({
    AGENT_AUTOLOOP_HOME: '/home/agent',
    AGENT_AUTOLOOP_RUN: 'run-1',
    PATH: '/usr/bin',
    HOME: '/home/dev',
    TMPDIR: '/tmp',
    NODE_OPTIONS: '--max-old-space-size=4096',
    GH_TOKEN: 'ghp_xxx',
    ANTHROPIC_API_KEY: 'sk-ant-xxx',
    SSH_AUTH_SOCK: '/tmp/ssh.sock',
    CUSTOM_SECRET: 'secret123',
  });
  // 仅白名单 4 项存在
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/dev');
  assert.equal(env.TMPDIR, '/tmp');
  assert.equal(env.NODE_OPTIONS, '--max-old-space-size=4096');
  // 绝不泄露任何密钥或隔离键
  assert.equal(env.AGENT_AUTOLOOP_HOME, undefined);
  assert.equal(env.AGENT_AUTOLOOP_RUN, undefined);
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.SSH_AUTH_SOCK, undefined);
  assert.equal(env.CUSTOM_SECRET, undefined);
  // 输出仅含白名单键（或空对象）
  assert.deepEqual(Object.keys(env).sort(), ['HOME', 'NODE_OPTIONS', 'PATH', 'TMPDIR']);
  // 缺省取 process.env 亦不泄漏（仅白名单键可能存在）
  const fromProcess = sanitizeVerifyChildEnv();
  assert.ok(Object.keys(fromProcess).every(key => ['PATH', 'HOME', 'TMPDIR', 'NODE_OPTIONS'].includes(key)));
});

test('环境净化：空值白名单键不透传', () => {
  const env = sanitizeVerifyChildEnv({
    PATH: '',
    HOME: null,
    TMPDIR: undefined,
    NODE_OPTIONS: 0,
  });
  assert.deepEqual(env, {});
});

// DOC_GUARD_REGISTRY 完整性测试
test('DOC_GUARD_REGISTRY 完整性：注册表中的每个文档和测试文件在本仓真实存在', () => {
  for (const [doc, guards] of Object.entries(DOC_GUARD_REGISTRY)) {
    // 检查文档文件存在
    assert.ok(existsSync(doc), `文档不存在: ${doc}`);

    // 检查每个守卫测试文件存在
    for (const guard of guards) {
      assert.ok(existsSync(guard), `守卫测试文件不存在: ${guard} (注册于 ${doc})`);
    }
  }
});

test('DOC_GUARD_REGISTRY 完整性：扫描仓内读取已注册文档的测试必须包含在注册表中', () => {
  const testFiles = readdirSync('test', { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    // 排除扫描器自身：本文件源码以字面量/注释形式内嵌全部扫描模式与文档路径示例，自扫必然误报
    .filter(entry => entry.name !== 'verify-budget.test.mjs')
    .map(entry => `test/${entry.name}`);

  // 对每个已注册的文档，扫描所有测试文件，看哪些测试实际读取该文档
  const expectedMappings = new Map();
  for (const doc of Object.keys(DOC_GUARD_REGISTRY)) {
    expectedMappings.set(doc, new Set());
    for (const testFile of testFiles) {
      try {
        const content = readFileSync(testFile, 'utf8');

        // 更精确的检测：检查是否有实际的 readFileSync 或 URL 构造来读取该文档
        // 模式1: readFileSync(new URL('../docs/scheduling-contract.md', import.meta.url))
        // 模式2: readFileSync(path.join(REPO_ROOT, 'docs', 'scheduling-contract.md'))
        // 模式3: readFileSync(join(..., 'scheduling-contract.md'))

        const docBase = doc.split('/').pop(); // 如 scheduling-contract.md
        const docDir = doc.includes('/') ? doc.split('/')[0] : ''; // 如 docs

        // 检查是否静态读取该文档的多种模式
        const readPatterns = [
          // new URL('../docs/scheduling-contract.md', ...)
          new RegExp(`new URL\\([^)]*${docBase.replace('.', '\\.')}[^)]*\\)`),
          // readFileSync(path.join(REPO_ROOT, 'docs', 'scheduling-contract.md'))——仅认读取构造；
          // writeFileSync(path.join(临时目录, 'docs', …)) 之类夹具写盘是假路径，不算文档守卫
          new RegExp(`readFileSync\\([^)]*(?:path\\.)?join\\([^)]*['"]${docDir}['"][^)]*['"]${docBase.replace('.', '\\.')}['"]`),
          // readFileSync(...docs/...scheduling-contract.md...)
          new RegExp(`readFileSync\\([^)]*${docDir}/${docBase.replace('.', '\\.')}[^)]*\\)`),
        ];

        // 仅扫描真实代码行：以引号开头的行是字符串字面量夹具（如 test-inventory 生成的
        // 合成测试源码行），其中的 new URL('…md') 只是被写入临时仓的假路径数据，不算守卫。
        const codeLines = content.split('\n').filter(line => !/^\s*['"]/.test(line));
        const matches = readPatterns.some(pattern => codeLines.some(line => pattern.test(line)));

        if (matches) {
          expectedMappings.get(doc).add(testFile);
        }
      } catch {
        // 文件读取失败，忽略
      }
    }
  }

  // 断言：所有实际读取已注册文档的测试都在注册表中
  for (const [doc, expectedTests] of expectedMappings) {
    const registeredTests = new Set(DOC_GUARD_REGISTRY[doc] || []);
    for (const expectedTest of expectedTests) {
      assert.ok(
        registeredTests.has(expectedTest),
        `测试文件 ${expectedTest} 读取文档 ${doc} 但未在 DOC_GUARD_REGISTRY 中注册`
      );
    }
  }

  // 特别断言：docs/scheduling-contract.md 必须包含 test/ponytail-injection.test.mjs
  assert.ok(
    DOC_GUARD_REGISTRY['docs/scheduling-contract.md'].includes('test/ponytail-injection.test.mjs'),
    'docs/scheduling-contract.md 未注册 test/ponytail-injection.test.mjs'
  );
});

// 非 Node 项目回落测试
test('非 Node 项目回落：Python 仓（仅 pyproject.toml）返回 nonNode', () => {
  const repo = tempDir('python-repo');
  writeFileSync(join(repo, 'pyproject.toml'), '[project]\nname = "test"\n');

  const budget = resolveVerifyBudget({
    declaredFiles: ['src/app.py'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: null,
  });

  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, '');
  assert.equal(budget.projectKind, 'nonNode');
  assert.equal(budget.failClosed, false);
  assert.ok(budget.reasons.some(r => r === 'non-node-project:fallback'));
  // 非 Node 仓改动未映射文档仍保留 failClosed 风险语义，但命令保持空串由原探测接管
  const docBudget = resolveVerifyBudget({
    declaredFiles: ['docs/some-doc.md'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: null,
  });
  assert.equal(docBudget.verifyTier, 'V1');
  assert.equal(docBudget.command, '');
  assert.equal(docBudget.projectKind, 'nonNode');
  assert.equal(docBudget.failClosed, true);
});

test('非 Node 项目回落：Go 仓（仅 go.mod）返回 nonNode', () => {
  const repo = tempDir('go-repo');
  writeFileSync(join(repo, 'go.mod'), 'module test\n\ngo 1.21\n');

  const budget = resolveVerifyBudget({
    declaredFiles: ['src/main.go'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: null,
  });

  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, '');
  assert.equal(budget.projectKind, 'nonNode');
});

test('非 Node 项目回落：Rust 仓（仅 Cargo.toml）返回 nonNode', () => {
  const repo = tempDir('rust-repo');
  writeFileSync(join(repo, 'Cargo.toml'), '[package]\nname = "test"\nversion = "0.1.0"\n');

  const budget = resolveVerifyBudget({
    declaredFiles: ['src/lib.rs'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: null,
  });

  assert.equal(budget.verifyTier, 'V1');
  assert.equal(budget.command, '');
  assert.equal(budget.projectKind, 'nonNode');
});

// 外部 Node 仓缺脚本/缺测试文件回落测试
test('外部 Node 仓修改 public/index.html：回落 npm test，不引用不存在的测试文件', () => {
  const repo = tempDir('external-node-html');
  const pkg = { scripts: { test: 'node -e 0' } }; // 仅有 test，无 test:base 和 test:browser
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));

  const budget = resolveVerifyBudget({
    declaredFiles: ['public/index.html'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: pkg,
  });

  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm test'); // 只运行基础测试，不引用不存在的浏览器测试
  assert.ok(!budget.command.includes('test/browser')); // 不引用不存在的测试文件
  assert.ok(!budget.command.includes('npm run test:browser')); // 不调用不存在的脚本
});

test('外部 Node 仓修改 public/foo.js：回落 npm test，不引用不存在的测试文件', () => {
  const repo = tempDir('external-node-js');
  const pkg = { scripts: { test: 'node -e 0' } };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));

  const budget = resolveVerifyBudget({
    declaredFiles: ['public/foo.js'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: pkg,
  });

  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm test');
  assert.ok(!budget.command.includes('test/browser'));
  assert.ok(!budget.command.includes('npm run test:browser'));
});

test('外部 Node 仓修改 AGENTS.md：回落 npm test，不引用不存在的文档守卫测试', () => {
  const repo = tempDir('external-node-agents');
  const pkg = { scripts: { test: 'node -e 0' } };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));

  const budget = resolveVerifyBudget({
    declaredFiles: ['AGENTS.md'],
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: pkg,
  });

  assert.equal(budget.verifyTier, 'V1'); // fail-closed 回落到 V1
  assert.equal(budget.command, 'npm test');
  assert.equal(budget.failClosed, true);
  assert.ok(!budget.command.includes('test/scheduling-contract.test.mjs'));
  assert.ok(budget.reasons.some(r => r.startsWith('v0-guard-missing:')));
});

test('外部 Node 仓有 test:browser 脚本但无测试文件：运行 npm test && npm run test:browser', () => {
  const repo = tempDir('external-node-with-browser-script');
  const pkg = {
    scripts: {
      test: 'node -e 0',
      'test:browser': 'node -e 0',
    },
  };
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));

  const budget = resolveVerifyBudget({
    declaredFiles: ['public/harmony-topbar.mjs'], // 映射到不存在的 test/browser-harmony-topbar.spec.mjs
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: pkg,
  });

  assert.equal(budget.verifyTier, 'V2');
  assert.equal(budget.command, 'npm test && npm run test:browser'); // 有 test:browser 脚本，即使测试文件不存在也运行
});

test('外部 Node 仓 V3 门禁文件修改：回落 npm test，不引用不存在的浏览器测试', () => {
  const repo = tempDir('external-node-v3');
  const pkg = { scripts: { test: 'node -e 0' } }; // 无 test:browser
  writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg));

  const budget = resolveVerifyBudget({
    declaredFiles: ['scripts/run-tests.mjs', 'public/app.mjs'], // V3 + UI
    actualChangedFiles: [],
    repoRoot: repo,
    packageJson: pkg,
  });

  assert.equal(budget.verifyTier, 'V3');
  assert.equal(budget.command, 'npm test'); // 无 test:browser 脚本，不拼接浏览器测试
  assert.ok(!budget.command.includes('npm run test:browser'));
});

test('V2 未映射 UI（public/views.mjs）展开非 notebooklm 浏览器套件并显式记录排除依据', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['public/views.mjs'],
    actualChangedFiles: [],
    repoRoot: process.cwd(),
  });
  assert.equal(budget.verifyTier, 'V2');
  assert.ok(budget.command.startsWith('npm run test:base && '));
  assert.ok(!budget.command.includes('npm run test:browser'), '应展开为具体可运行套件而非整体 test:browser');
  assert.ok(!budget.command.includes('test/browser-notebooklm.spec.mjs'), '临时 HOME 不兼容套件不得进入执行命令');
  assert.ok(budget.browserSuites.includes('test/browser.spec.mjs'));
  assert.ok(!budget.browserSuites.includes('test/browser-notebooklm.spec.mjs'));
  assert.deepEqual(budget.excludedBrowserSuites, [{
    suite: 'test/browser-notebooklm.spec.mjs',
    reason: TEMP_HOME_INCOMPATIBLE_BROWSER_SUITES['test/browser-notebooklm.spec.mjs'],
  }]);
  assert.ok(budget.reasons.some(r => r.startsWith('browser-suite-excluded:test/browser-notebooklm.spec.mjs:')));
});

test('V3+UI（src/server.mjs + public/app.mjs）展开非 notebooklm 浏览器套件并在定档依据与审阅摘要显式披露', () => {
  const budget = resolveVerifyBudget({
    declaredFiles: ['src/server.mjs', 'public/app.mjs'],
    actualChangedFiles: [],
    repoRoot: process.cwd(),
  });
  assert.equal(budget.verifyTier, 'V3');
  assert.ok(budget.command.startsWith('npm test && '));
  assert.ok(!budget.command.includes('npm run test:browser'));
  assert.ok(!budget.command.includes('test/browser-notebooklm.spec.mjs'));
  assert.ok(budget.browserSuites.includes('test/browser.spec.mjs'));
  assert.equal(budget.excludedBrowserSuites.length, 1);
  assert.equal(budget.excludedBrowserSuites[0].suite, 'test/browser-notebooklm.spec.mjs');
  assert.ok(budget.reasons.some(r => r.startsWith('browser-suite-excluded:test/browser-notebooklm.spec.mjs:')));

  const summary = JSON.parse(formatVerifiedSummary({
    commit: 'abc123',
    verifyTier: budget.verifyTier,
    command: budget.command,
    changedFiles: budget.changedFiles,
    envContractDigest: 'deadbeef',
    verifiedAt: '2026-12-31T00:00:00.000Z',
    excludedBrowserSuites: budget.excludedBrowserSuites,
  }));
  assert.deepEqual(summary.excludedBrowserSuites, budget.excludedBrowserSuites);
});

test('清单未知（failClosedReason）强制 V3 并跑全量浏览器，不伪造改动文件；非 Node 仍置空命令', () => {
  const budget = resolveVerifyBudget({ declaredFiles: ['src/a.mjs'], repoRoot: process.cwd(), failClosedReason: 'fetch-failed' });
  assert.equal(budget.verifyTier, 'V3');
  assert.equal(budget.failClosed, true);
  assert.equal(budget.reasons[0], 'fetch-failed');
  assert.deepEqual(budget.changedFiles, ['src/a.mjs']);
  assert.ok(budget.command.startsWith('npm test && '));
  assert.ok(budget.browserSuites.includes('test/browser.spec.mjs'));

  const root = mkdtempSync(join(process.cwd(), '.tmp-verify-budget-'));
  try {
    const nonNode = resolveVerifyBudget({ declaredFiles: ['app.py'], repoRoot: root, failClosedReason: 'fetch-failed' });
    assert.equal(nonNode.verifyTier, 'V3');
    assert.equal(nonNode.command, '');
    assert.equal(nonNode.projectKind, 'nonNode');
  } finally { rmSync(root, { recursive: true, force: true }); }
});
