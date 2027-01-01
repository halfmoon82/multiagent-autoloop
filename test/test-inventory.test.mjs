// RED -> GREEN 回归测试：scripts/test-inventory.mjs 6 维度只读测试盘点、浏览器 spec 归属核查与冷/共享缓存实测（Spec §2.1）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  DIMENSIONS,
  benchmarkReleaseCache,
  collectTestInventory,
  formatInventoryMarkdown,
} from '../scripts/test-inventory.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('collectTestInventory 在合成仓库中正确完成 6 维度盘点与浏览器 spec 三类归属核查', () => {
  const repo = mkdtempSync(join(tmpdir(), 'inventory-synth-'));
  try {
    mkdirSync(join(repo, 'test'), { recursive: true });
    mkdirSync(join(repo, 'docs'), { recursive: true });

    writeFileSync(join(repo, 'package.json'), JSON.stringify({
      name: 'synth-repo',
      scripts: {
        test: 'node scripts/run-tests.mjs',
        'test:base': 'node scripts/run-tests.mjs --profile=base',
        'test:release': 'node scripts/run-tests.mjs --profile=release',
        'test:browser': 'node test/browser.spec.mjs && node test/browser-dag.spec.mjs',
      },
    }, null, 2));

    writeFileSync(join(repo, 'docs/fix-ledger.jsonl'), [
      JSON.stringify({ id: 'fix-perm-1', regressionTest: 'test/perm.test.mjs', files: ['src/session-permission.mjs'] }),
      JSON.stringify({ id: 'fix-doc-2', regressionTest: 'test/doc-guard.test.mjs', files: ['docs/guide.md'] }),
    ].join('\n') + '\n');

    writeFileSync(join(repo, 'test/perm.test.mjs'), [
      "// 回归 #101：权限边界",
      "import test from 'node:test';",
      "import { checkPermission } from '../src/session-permission.mjs';",
      "import {",
      "  pairWifi,",
      "} from '../src/wifi-pair.mjs';",
      "test('perm case 1', () => { checkPermission(); pairWifi(); });",
      "test('perm case 2', () => { checkPermission(); pairWifi(); });",
    ].join('\n'));

    writeFileSync(join(repo, 'test/perm-extra.test.mjs'), [
      "import test from 'node:test';",
      "import {",
      "  signDeviceRequest,",
      "} from '../src/device-auth.mjs';",
      "import {",
      "  pairWifi,",
      "} from '../src/wifi-pair.mjs';",
      "test('perm overlap', () => { signDeviceRequest(); pairWifi(); });",
    ].join('\n'));

    writeFileSync(join(repo, 'test/doc-guard.test.mjs'), [
      "import test from 'node:test';",
      "import { readFileSync } from 'node:fs';",
      "test('doc check', () => {",
      "  readFileSync('docs/guide.md', 'utf8');",
      "  readFileSync(new URL('../docs/guide.md', import.meta.url), 'utf8');",
      "  readFileSync(new URL('../AGENTS.md', import.meta.url), 'utf8');",
      "});",
    ].join('\n'));

    writeFileSync(join(repo, 'test/release-runtime-smoke.test.mjs'), [
      "import test from 'node:test';",
      "import { spawnSync } from 'node:child_process';",
      "test('smoke', { timeout: 180000 }, () => { spawnSync('npm', ['ci']); });",
    ].join('\n'));

    writeFileSync(join(repo, 'test/browser.spec.mjs'), "import { chromium } from '@playwright/test';\nconsole.log(chromium);\n");
    writeFileSync(join(repo, 'test/browser-dag.spec.mjs'), [
      "import { chromium } from '@playwright/test';",
      "import { runOverview } from './browser-overview.spec.mjs';",
      "import './browser-scheduling-rework.spec.mjs';",
      "console.log(chromium, runOverview);",
    ].join('\n'));
    writeFileSync(join(repo, 'test/browser-overview.spec.mjs'), "export function runOverview() {}\n");
    writeFileSync(join(repo, 'test/browser-scheduling-rework.spec.mjs'), "console.log('rework');\n");
    writeFileSync(join(repo, 'test/browser-orphan.spec.mjs'), "import { chromium } from '@playwright/test';\nconsole.log(chromium);\n");

    const historyFile = join(repo, 'history.jsonl');
    writeFileSync(historyFile, [
      JSON.stringify({ file: 'test/perm.test.mjs', durationMs: 42, passed: true }),
      JSON.stringify({ file: 'test/perm.test.mjs', durationMs: 58, passed: false }),
    ].join('\n') + '\n');

    const report = collectTestInventory({ root: repo, historyPath: historyFile });
    assert.deepEqual(report.dimensions, DIMENSIONS);
    assert.equal(DIMENSIONS.length, 6);
    assert.equal(report.summary.unitTotal, 4);
    assert.equal(report.summary.baseUnitTotal, 3);
    assert.equal(report.summary.releaseUnitTotal, 1);
    assert.equal(report.summary.browserSpecTotal, 5);
    assert.equal(report.summary.browserOwnership.wiredDirect, 2);
    assert.equal(report.summary.browserOwnership.wiredViaImport, 2);
    assert.equal(report.summary.browserOwnership.unwiredStandalone, 1);

    const byPath = new Map([...report.unitTests, ...report.browserSpecs].map(item => [item.path, item]));
    const perm = byPath.get('test/perm.test.mjs');
    assert.deepEqual(perm.dimensions.defectCapture.ledgerReferences, ['fix-perm-1']);
    assert.equal(perm.dimensions.defectCapture.testCaseCount, 2);
    assert.equal(perm.dimensions.singleRunDuration.measuredMs, 50);
    assert.equal(perm.dimensions.flakinessFailureRate.observedRuns, 2);
    assert.equal(perm.dimensions.flakinessFailureRate.observedFailures, 1);
    assert.equal(perm.dimensions.flakinessFailureRate.failureRate, 0.5);
    assert.ok(perm.dimensions.overlap.sharedWithFiles.includes('test/perm-extra.test.mjs'));
    assert.ok(perm.dimensions.riskCoverage.domains.includes('security-permission'));
    assert.equal(perm.dimensions.riskCoverage.criticality, 'critical');

    // P2-1 回归：跨行 import { ... } from '...' 必须被提取并参与 overlap/criticality 判定
    assert.ok(perm.importedModules.includes('src/wifi-pair.mjs'), '跨行 import 必须被提取');
    assert.ok(perm.dimensions.overlap.importedSourceModules.includes('src/wifi-pair.mjs'));
    const permExtra = byPath.get('test/perm-extra.test.mjs');
    assert.ok(permExtra.importedModules.includes('src/device-auth.mjs'), '跨行 import 必须被提取');
    assert.ok(permExtra.importedModules.includes('src/wifi-pair.mjs'), '跨行 import 必须被提取');
    assert.equal(permExtra.dimensions.riskCoverage.criticality, 'critical');
    assert.ok(permExtra.dimensions.overlap.sharedWithFiles.includes('test/perm.test.mjs'));
    assert.equal(permExtra.dimensions.overlap.overlapBucket, 'low');

    const docGuard = byPath.get('test/doc-guard.test.mjs');
    assert.equal(docGuard.dimensions.riskCoverage.readsDocs, true);
    // P2-2 回归：'../docs/...' 字面量与 new URL('../docs/...', import.meta.url) 必须归一化为 repo-relative
    assert.deepEqual(docGuard.dimensions.riskCoverage.docReferences, ['AGENTS.md', 'docs/guide.md']);
    assert.equal(docGuard.dimensions.singleRunDuration.measuredMs, null, '无实测数据时不得编造耗时');
    assert.equal(docGuard.dimensions.flakinessFailureRate.failureRate, null, '无实测数据时不得编造失败率');

    const smoke = byPath.get('test/release-runtime-smoke.test.mjs');
    assert.equal(smoke.profile, 'release');
    assert.equal(smoke.dimensions.singleRunDuration.costClass, 'heavy-packaging');
    assert.equal(smoke.dimensions.singleRunDuration.timeoutMs, 180000);

    const overview = byPath.get('test/browser-overview.spec.mjs');
    assert.equal(overview.ownership, 'wired-via-import');
    assert.deepEqual(overview.importedBy, ['test/browser-dag.spec.mjs']);
    assert.equal(overview.inPackageTestBrowser, false);

    const rework = byPath.get('test/browser-scheduling-rework.spec.mjs');
    assert.equal(rework.ownership, 'wired-via-import');
    assert.deepEqual(rework.importedBy, ['test/browser-dag.spec.mjs']);

    const orphan = byPath.get('test/browser-orphan.spec.mjs');
    assert.equal(orphan.ownership, 'unwired-standalone');
    assert.deepEqual(orphan.importedBy, []);

    const md = formatInventoryMarkdown(report);
    assert.match(md, /浏览器 Spec 归属核查/);
    assert.match(md, /test\/browser-overview\.spec\.mjs/);
    assert.match(md, /test\/browser-orphan\.spec\.mjs/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('真实仓库只读盘点覆盖全部单测、2 个发布烟测与 19+ 浏览器 spec 且不写仓内文件', () => {
  const beforeEntries = readdirSync(join(root, 'test')).sort();
  const report = collectTestInventory({ root });

  assert.ok(report.summary.unitTotal >= 400, `应盘点到 400+ 单测，实际 ${report.summary.unitTotal}`);
  assert.equal(report.summary.releaseUnitTotal, 2);
  assert.equal(report.summary.baseUnitTotal + report.summary.releaseUnitTotal, report.summary.unitTotal);
  assert.equal(report.summary.browserOwnership.wiredDirect, 23);

  const specByPath = new Map(report.browserSpecs.map(s => [s.path, s]));
  for (const name of ['browser-i18n.spec.mjs', 'browser-mobile-i18n.spec.mjs', 'browser-desktop-i18n.spec.mjs']) {
    assert.equal(specByPath.get(`test/${name}`)?.ownership, 'wired-direct');
  }
  assert.equal(specByPath.get('test/browser-overview.spec.mjs')?.ownership, 'wired-via-import');
  assert.ok(specByPath.get('test/browser-overview.spec.mjs')?.importedBy.includes('test/browser-dag.spec.mjs'));
  assert.equal(specByPath.get('test/browser-scheduling-rework.spec.mjs')?.ownership, 'wired-via-import');
  assert.ok(specByPath.get('test/browser-scheduling-rework.spec.mjs')?.importedBy.includes('test/browser-dag.spec.mjs'));

  // P2-1 回归（真实仓库）：跨行 import { ... } from '...' 必须被提取并驱动 criticality
  const unitByPath = new Map(report.unitTests.map(t => [t.path, t]));

  const wifi = unitByPath.get('test/wifi-6digit-pair.test.mjs');
  assert.ok(wifi, 'wifi-6digit-pair 应被盘点');
  assert.ok(wifi.importedModules.includes('src/device-auth.mjs'), '跨行 import src/device-auth.mjs 必须被提取');
  assert.ok(wifi.importedModules.includes('src/wifi-pair.mjs'), '跨行 import src/wifi-pair.mjs 必须被提取');
  assert.ok(wifi.dimensions.riskCoverage.domains.includes('security-permission'));
  assert.equal(wifi.dimensions.riskCoverage.criticality, 'critical');

  const heal = unitByPath.get('test/hub-self-heal-loop.test.mjs');
  assert.ok(heal, 'hub-self-heal-loop 应被盘点');
  assert.ok(heal.importedModules.includes('src/dag-stall.mjs'), '跨行 import src/dag-stall.mjs 必须被提取');
  assert.ok(heal.dimensions.riskCoverage.domains.includes('service-ops'));
  assert.equal(heal.dimensions.riskCoverage.criticality, 'critical');

  // P2-2 回归（真实仓库）：'../docs/...' 字面量与 new URL('../docs/...', import.meta.url) 读文档必须被识别
  for (const docGuardPath of [
    'test/scheduling-contract.test.mjs',
    'test/installer-safety.test.mjs',
    'test/doctor.test.mjs',
    'test/oss-release-mirror.test.mjs',
    'test/card-quality.test.mjs',
  ]) {
    const entry = unitByPath.get(docGuardPath);
    assert.ok(entry, `${docGuardPath} 应被盘点`);
    assert.equal(entry.dimensions.riskCoverage.readsDocs, true, `${docGuardPath} 应识别文档读取`);
    assert.ok(entry.dimensions.riskCoverage.docReferences.length > 0, `${docGuardPath} docReferences 不得为空`);
  }

  const cli = spawnSync(process.execPath, [join(root, 'scripts/test-inventory.mjs'), '--format=json'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(cli.status, 0, cli.stderr || cli.error?.message);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.summary.unitTotal, report.summary.unitTotal);
  assert.equal(parsed.summary.browserOwnership.wiredDirect, 23);
  const nbSmoke = parsed.unitTests.find(t => t.path === 'test/notebooklm-release.test.mjs');
  assert.equal(nbSmoke?.dimensions.flakinessFailureRate.riskSignals.includes('browser-chromium'), false);

  const afterEntries = readdirSync(join(root, 'test')).sort();
  assert.deepEqual(afterEntries, beforeEntries, '盘点脚本必须纯只读，不得增删测试目录文件');
});

test('benchmarkReleaseCache 对照冷/共享 npm_config_cache，保留代理、剥离 API 基址并清理临时沙箱', () => {
  const seenRuns = [];
  let capturedSandboxCacheDir = null;
  const fakeEnv = {
    PATH: '/usr/bin:/bin',
    OPENAI_BASE_URL: 'https://bad-relay.invalid/v1',
    ANTHROPIC_BASE_URL: 'https://bad-anthropic.invalid',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    NO_PROXY: '.corp.local',
  };

  const result = benchmarkReleaseCache({
    root,
    targets: ['test/release-runtime-smoke.test.mjs', 'test/notebooklm-release.test.mjs'],
    baseEnv: fakeEnv,
    execRunner: ({ mode, target, cacheDir, env }) => {
      seenRuns.push({ mode, target, cacheDir, env: { ...env } });
      if (mode === 'cold') {
        capturedSandboxCacheDir = cacheDir;
        assert.equal(existsSync(cacheDir), true);
        assert.deepEqual(readdirSync(cacheDir), [], `冷缓存目录初始必须为空（${target}）`);
        writeFileSync(join(cacheDir, 'seeded.txt'), `warm-${target}`);
        return { exitCode: 0, durationMs: 2400 };
      }
      assert.equal(existsSync(join(cacheDir, 'seeded.txt')), true, '共享/热缓存轮应复用已预热缓存');
      return { exitCode: 0, durationMs: 600 };
    },
  });

  assert.equal(seenRuns.length, 4);
  assert.equal(seenRuns[0].mode, 'cold');
  assert.equal(seenRuns[1].mode, 'shared');
  assert.equal(seenRuns[0].cacheDir, seenRuns[1].cacheDir);
  assert.equal(seenRuns[2].mode, 'cold');
  assert.equal(seenRuns[3].mode, 'shared');
  assert.equal(seenRuns[2].cacheDir, seenRuns[3].cacheDir);
  assert.notEqual(seenRuns[0].cacheDir, seenRuns[2].cacheDir, '多目标冷缓存目录必须相互隔离');

  for (const run of seenRuns) {
    assert.equal('OPENAI_BASE_URL' in run.env, false);
    assert.equal('ANTHROPIC_BASE_URL' in run.env, false);
    assert.equal(run.env.HTTPS_PROXY, 'http://127.0.0.1:7890');
    assert.ok(run.env.NO_PROXY.includes('127.0.0.1'));
    assert.ok(run.env.NO_PROXY.includes('localhost'));
    assert.ok(run.env.NO_PROXY.includes('.corp.local'));
    assert.equal(run.env.npm_config_cache, run.cacheDir);
  }

  assert.equal(result.sharedCacheSource, 'reused-after-cold');
  assert.equal(result.targets.length, 2);
  assert.equal(result.targets[0].cold.durationMs, 2400);
  assert.equal(result.targets[0].shared.durationMs, 600);
  assert.equal(result.targets[0].deltaMs, 1800);
  assert.equal(result.targets[0].speedupRatio, 4);
  assert.equal(existsSync(capturedSandboxCacheDir), false, '实测结束后必须清理临时缓存沙箱');

  const failed = benchmarkReleaseCache({
    root,
    targets: ['test/release-runtime-smoke.test.mjs'],
    baseEnv: fakeEnv,
    execRunner: () => ({ exitCode: 1, durationMs: 50 }),
  });
  assert.equal(failed.targets[0].deltaMs, null, '失败轮不得输出伪造差值');
  assert.equal(failed.targets[0].speedupRatio, null, '失败轮不得输出伪造加速比');
});
