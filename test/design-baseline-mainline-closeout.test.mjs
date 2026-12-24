// 2026-12-23 mainline closeout 设计基线回归：本仓真实基线必须能被 loadDesignBaseline 加载，
// schema 为 2，designDigest 与批准记录一致，且主/备 verifier 为存在的不同文件。
// 基线/计划只读；采集与布局回归使用独立临时夹具，不 mock，不改产品代码。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDesignBaseline } from '../src/design-baseline.mjs';
import { loadNativePlan, assertDesignCoverage } from '../src/dag-plan.mjs';
import * as verifier from '../docs/design/2026-12-23-mainline-closeout/verifier.mjs';
import * as fallback from '../docs/design/2026-12-23-mainline-closeout/fallback.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifestPath = 'docs/design/2026-12-23-mainline-closeout/design-manifest.json';
const approvalPath = 'docs/design/2026-12-23-mainline-closeout/design-approval.json';

test('2026-12-23-mainline-closeout schema2 设计基线可加载且批准记录与主/备 verifier 一致', () => {
  const baseline = loadDesignBaseline({ projectRoot: repoRoot, manifestPath, approvalPath });
  // 加载结果非空且为 schema 2。
  assert.match(baseline.designDigest, /^[0-9a-f]{64}$/);
  assert.equal(baseline.manifest.schema, 2);
  assert.ok(Array.isArray(baseline.manifest.surfaces) && baseline.manifest.surfaces.length > 0);
  assert.ok(baseline.readOnlyPaths.includes(manifestPath));
  assert.ok(baseline.readOnlyPaths.includes(approvalPath));
  // designDigest 必须等于批准记录（直接读取批准文件对照）。
  const approval = JSON.parse(readFileSync(path.join(repoRoot, approvalPath), 'utf8'));
  assert.equal(approval.designDigest, baseline.designDigest, '批准记录 designDigest 必须与设计清单一致');
  // 主/备 verifier：均为存在的项目内文件，且互不相同。
  const { verifierPath, fallbackVerifierPath } = baseline.manifest;
  assert.ok(typeof verifierPath === 'string' && verifierPath.trim(), 'manifest 必须声明 verifierPath');
  assert.ok(typeof fallbackVerifierPath === 'string' && fallbackVerifierPath.trim(), 'manifest 必须声明 fallbackVerifierPath');
  assert.notEqual(verifierPath, fallbackVerifierPath, '主/备 verifier 必须为不同文件');
  for (const relative of [verifierPath, fallbackVerifierPath]) {
    assert.equal(existsSync(path.join(repoRoot, relative)), true, `verifier 文件必须存在：${relative}`);
  }
});

test('每个批准 surface 的主/备采集均有非空 checks 和完整证据矩阵', async t => {
  const evidenceRoot = mkdtempSync(path.join(tmpdir(), 'closeout-evidence-'));
  t.after(() => rmSync(evidenceRoot, { recursive: true, force: true }));
  const designBaseline = loadDesignBaseline({ projectRoot: repoRoot, manifestPath, approvalPath });
  for (const surface of designBaseline.manifest.surfaces) {
    for (const [name, collect] of [['primary', verifier.smoke], ['fallback', fallback.capture]]) {
      const evidenceDir = path.join(evidenceRoot, surface.id, name);
      const contract = { surfaceIds: [surface.id] };
      const evidence = await collect({ worktree: repoRoot, designBaseline, contract, evidenceDir,
        approvedSamples: [{ surfaceId: surface.id, path: path.join(repoRoot, surface.referencePaths[0]) }] });
      assert.equal(evidence.ok, true, `${surface.id}/${name}`);
      assert.ok(evidence.checks.length > 0, `${surface.id}/${name} 不得空检查放行`);
      assert.doesNotThrow(() => validateDesignEvidence({ evidence, designBaseline, contract, evidenceDir }));
    }
  }
});

test('身份隔离 verifier 允许纯逻辑变更，拒绝可见布局变更及无法读取的比较基线', async t => {
  const worktree = mkdtempSync(path.join(tmpdir(), 'closeout-layout-'));
  t.after(() => rmSync(worktree, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], { cwd: worktree, encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const files = ['mobile/app/www/app.mjs', 'mobile/app/www/pages/notify.mjs', 'mobile/app/www/pages/settings.mjs', 'mobile/app/www/shell.mjs'];
  for (const file of files) {
    mkdirSync(path.dirname(path.join(worktree, file)), { recursive: true });
    writeFileSync(path.join(worktree, file), 'const view = `<div class="panel">Ready</div>`;\nconst peer = "old";\n');
  }
  const commit = () => { git('add', '--', ...files); git('commit', '--quiet', '-m', 'fixture'); return git('rev-parse', 'HEAD'); };
  let head = commit();
  const surface = { id: 'peer-isolation-layout', viewports: ['1080x1952'], states: ['layout-unchanged'], interactions: [] };
  const verify = () => verifier.verify({ worktree, commit: head, evidenceDir: path.join(worktree, 'evidence'),
    contract: { surfaceIds: [surface.id] }, designBaseline: { manifest: { surfaces: [surface] } } });
  assert.equal((await verify()).ok, false, '无首父基线时不得宣称布局不变');
  writeFileSync(path.join(worktree, files[0]), 'const view = `<div class="panel">Ready</div>`;\nconst peer = "isolated";\n');
  head = commit();
  const logic = await verify();
  assert.equal(logic.ok, true);
  assert.ok(logic.checks.some(check => check.kind === 'state' && check.id === 'layout-unchanged' && check.ok));
  writeFileSync(path.join(worktree, files[0]), 'const view = `<section class="changed">Ready</section>`;\nconst peer = "isolated";\n');
  head = commit();
  assert.equal((await verify()).ok, false, '改动可见布局必须报告偏差');
});

test('主线收口真实计划可加载，七个节点独占完整设计覆盖且保留整合审阅', () => {
  const loaded = loadNativePlan({ projectRoot: repoRoot, planId: '2026-12-23-mainline-closeout' });
  const raw = JSON.parse(readFileSync(path.join(repoRoot, 'docs/dag-plans/2026-12-23-mainline-closeout.json'), 'utf8'));
  assert.deepEqual(raw.design, { manifestPath, approvalPath });
  const expected = {
    'project-create': 'web-project-create',
    timezone: 'web-time-display',
    'harmony-binding': 'harmony-device-bind',
    'mac-binding': 'mac-device-bind',
    'android-binding': 'android-device-bind',
    'peer-isolation': 'peer-isolation-layout',
    'binding-integration': 'web-device-credentials',
  };
  for (const [nodeId, surfaceId] of Object.entries(expected)) {
    assert.deepEqual(loaded.nodes.find(node => node.id === nodeId)?.contract.design, { surfaceIds: [surfaceId] });
  }
  const baseline = loaded.designBaseline;
  assert.deepEqual(baseline.manifest.surfaces.map(surface => surface.id).sort(), Object.values(expected).sort());
  assert.equal(assertDesignCoverage({ designBaseline: baseline, nodes: loaded.nodes }).ok, true);
  const peer = baseline.manifest.surfaces.find(surface => surface.id === 'peer-isolation-layout');
  assert.deepEqual(peer.states, ['layout-unchanged']);
  assert.deepEqual(peer.interactions, []);
  const time = baseline.manifest.surfaces.find(surface => surface.id === 'web-time-display');
  assert.deepEqual(time.states, ['device-timezone', 'cross-midnight']);
  const review = loaded.nodes.find(node => node.id === 'integration-review');
  assert.ok(review);
  assert.deepEqual(review.contract.files, []);
});
