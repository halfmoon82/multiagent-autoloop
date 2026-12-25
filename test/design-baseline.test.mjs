import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  loadDesignManifest, loadDesignBaseline, freezeDesignBaseline, restoreDesignBaseline, assertNodeDesignSnapshot, designContractDigest,
} from '../src/design-baseline.mjs';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'design-baseline-'));
  mkdirSync(path.join(root, 'docs', 'design', 'demo'), { recursive: true });
  writeFileSync(path.join(root, 'docs', 'design', 'demo', 'reference.png'), 'png-fixture');
  const manifest = {
    schema: 1,
    designId: 'demo',
    artifacts: [{ path: 'docs/design/demo/reference.png', sha256: sha256('png-fixture') }],
    surfaces: [{
      id: 'dag-detail', route: '/dag/:id', viewports: ['1440x900', '390x844'],
      states: ['normal', 'blocked'], interactions: ['open-node'],
      referencePaths: ['docs/design/demo/reference.png'],
    }],
  };
  const manifestPath = 'docs/design/demo/design-manifest.json';
  writeFileSync(path.join(root, manifestPath), JSON.stringify(manifest));
  return { root, projectRoot: root, manifest, manifestPath };
}

function approvedProject() {
  const fixture = project();
  const loaded = loadDesignManifest({ projectRoot: fixture.root, manifestPath: fixture.manifestPath });
  const approvalPath = 'docs/prd/demo/design-approval.json';
  mkdirSync(path.join(fixture.root, path.dirname(approvalPath)), { recursive: true });
  writeFileSync(path.join(fixture.root, approvalPath), JSON.stringify({
    schema: 1, designDigest: loaded.designDigest, confirmedAt: '2026-11-17T12:00:00.000Z',
  }));
  return { ...fixture, loaded, approvalPath };
}

test('loads a content-hashed design manifest and its matching approval', () => {
  const fixture = approvedProject();
  const baseline = loadDesignBaseline(fixture);
  assert.match(baseline.designDigest, /^[0-9a-f]{64}$/);
  assert.equal(baseline.designDigest, fixture.loaded.designDigest);
  assert.equal(baseline.approval.confirmedAt, '2026-11-17T12:00:00.000Z');
  assert.deepEqual(baseline.readOnlyPaths.sort(), [
    'docs/design/demo/design-manifest.json',
    'docs/design/demo/reference.png',
    'docs/prd/demo/design-approval.json',
  ].sort());
});

test('freezes every approved design byte and restores it after mutable source loss', () => {
  const fixture = approvedProject();
  const baseline = loadDesignBaseline(fixture);
  const directory = mkdtempSync(path.join(tmpdir(), 'design-frozen-store-'));
  const frozen = freezeDesignBaseline({ projectRoot: fixture.root, designBaseline: baseline, directory });
  assert.equal(frozen.designDigest, baseline.designDigest);
  assert.ok(frozen.snapshotFiles[fixture.manifestPath]);
  assert.ok(frozen.snapshotFiles[fixture.approvalPath]);
  for (const relative of baseline.readOnlyPaths) rmSync(path.join(fixture.root, relative));
  const restored = restoreDesignBaseline({ designBaseline: frozen, targetRoot: fixture.root });
  assert.deepEqual(restored.restored.sort(), baseline.readOnlyPaths.sort());
  for (const relative of baseline.readOnlyPaths) assert.equal(existsSync(path.join(fixture.root, relative)), true);
  const reloaded = loadDesignBaseline({ projectRoot: fixture.root, manifestPath: fixture.manifestPath, approvalPath: fixture.approvalPath });
  assert.equal(reloaded.designDigest, baseline.designDigest);
  assert.match(readFileSync(path.join(fixture.root, fixture.manifestPath), 'utf8'), /dag-detail/);
});

test('frozen restore refuses a symlinked target parent instead of writing outside the worktree', () => {
  const fixture = approvedProject();
  const baseline = loadDesignBaseline(fixture);
  const frozen = freezeDesignBaseline({ projectRoot: fixture.root, designBaseline: baseline, directory: mkdtempSync(path.join(tmpdir(), 'design-frozen-store-')) });
  const targetRoot = mkdtempSync(path.join(tmpdir(), 'design-restore-target-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'design-restore-outside-'));
  symlinkSync(outside, path.join(targetRoot, 'docs'));
  assert.throws(() => restoreDesignBaseline({ designBaseline: frozen, targetRoot }), /逃逸/);
  assert.equal(existsSync(path.join(outside, 'design', 'demo', 'reference.png')), false);
});

test('freeze revalidates approved hashes after the load-to-freeze window and publishes no partial snapshot', () => {
  const fixture = approvedProject();
  const baseline = loadDesignBaseline(fixture);
  const directory = mkdtempSync(path.join(tmpdir(), 'design-frozen-store-'));
  writeFileSync(path.join(fixture.root, 'docs/design/demo/reference.png'), 'changed-after-validation');
  assert.throws(() => freezeDesignBaseline({ projectRoot: fixture.root, designBaseline: baseline, directory }), /sha256|摘要/);
  assert.equal(existsSync(path.join(directory, baseline.designDigest)), false);
});

test('rejects modified artifacts and references not covered by artifact hashes', () => {
  const changed = project();
  writeFileSync(path.join(changed.root, 'docs/design/demo/reference.png'), 'changed');
  assert.throws(() => loadDesignManifest(changed), /sha256|摘要不符/);
  const uncovered = project();
  const manifest = { ...uncovered.manifest, artifacts: [] };
  writeFileSync(path.join(uncovered.root, uncovered.manifestPath), JSON.stringify(manifest));
  assert.throws(() => loadDesignManifest(uncovered), /referencePaths|产物/);
});

test('rejects absolute, traversal and symlink-escaping design paths', () => {
  const traversal = project();
  assert.throws(() => loadDesignManifest({ projectRoot: traversal.root, manifestPath: '../outside.json' }), /路径/);
  const linked = project();
  const outside = path.join(tmpdir(), `outside-${process.pid}.json`);
  writeFileSync(outside, '{}');
  const link = path.join(linked.root, 'docs', 'design', 'demo', 'linked.json');
  symlinkSync(outside, link);
  assert.throws(() => loadDesignManifest({ projectRoot: linked.root, manifestPath: 'docs/design/demo/linked.json' }), /逃逸|项目根/);
});

test('requires a matching explicit approval only for a declared design', () => {
  const fixture = project();
  assert.throws(() => loadDesignBaseline({ ...fixture, approvalPath: 'docs/prd/demo/missing.json' }), /批准|确认/);
  const mismatch = approvedProject();
  writeFileSync(path.join(mismatch.root, mismatch.approvalPath), JSON.stringify({
    schema: 1, designDigest: '0'.repeat(64), confirmedAt: '2026-11-17T12:00:00.000Z',
  }));
  assert.throws(() => loadDesignBaseline(mismatch), /designDigest|批准/);
});

test('validates node surface, viewport, state and interaction subsets from the frozen snapshot', () => {
  const fixture = approvedProject();
  const baseline = loadDesignBaseline(fixture);
  const root = { designBaseline: baseline };
  const node = { id: 'ui', contract: { design: { surfaceIds: ['dag-detail'], viewports: ['390x844'], states: ['blocked'], interactions: ['open-node'] } } };
  assert.equal(assertNodeDesignSnapshot(root, node).ok, true);
  assert.equal(assertNodeDesignSnapshot(root, { id: 'backend', contract: {} }).ok, true);
  assert.throws(() => assertNodeDesignSnapshot(root, { id: 'bad', contract: { design: { surfaceIds: ['missing'] } } }), /surfaceIds|surface/);
  assert.throws(() => assertNodeDesignSnapshot(root, { id: 'bad', contract: { design: { surfaceIds: ['dag-detail'], states: ['loading'] } } }), /states|state/);
  const first = designContractDigest({ designDigest: baseline.designDigest, contract: node.contract.design });
  assert.equal(first, designContractDigest({ designDigest: baseline.designDigest, contract: node.contract.design }));
  assert.notEqual(first, designContractDigest({ designDigest: '0'.repeat(64), contract: node.contract.design }));
});

test('verifierPath is optional but must be an existing hash-covered read-only artifact', () => {
  const fixture = project();
  const manifest = { ...fixture.manifest, verifierPath: 'docs/design/demo/verify.mjs' };
  writeFileSync(path.join(fixture.root, fixture.manifestPath), JSON.stringify(manifest));
  assert.throws(() => loadDesignManifest(fixture), /verifier|artifacts/);
  writeFileSync(path.join(fixture.root, 'docs/design/demo/verify.mjs'), 'export async function verify() {}');
  manifest.artifacts.push({ path: 'docs/design/demo/verify.mjs', sha256: sha256('export async function verify() {}') });
  writeFileSync(path.join(fixture.root, fixture.manifestPath), JSON.stringify(manifest));
  const loaded = loadDesignManifest(fixture);
  assert.ok(loaded.readOnlyPaths.includes('docs/design/demo/verify.mjs'));
});

function projectV2({
  surfaces = null,
  includeComparisonArtifact = true,
  writeComparisonFile = true,
  comparisonContent = '<html><body>before-after</body></html>',
  confirmedAt = '2026-12-23T00:00:00.000Z',
} = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'design-baseline-v2-'));
  mkdirSync(path.join(root, 'docs', 'design', 'demo'), { recursive: true });
  const referencePath = 'docs/design/demo/reference.png';
  const comparisonPath = 'docs/design/demo/before-after.html';
  writeFileSync(path.join(root, referencePath), 'png-fixture');
  if (writeComparisonFile) writeFileSync(path.join(root, comparisonPath), comparisonContent);
  const artifacts = [{ path: referencePath, sha256: sha256('png-fixture') }];
  if (includeComparisonArtifact && writeComparisonFile) {
    artifacts.push({ path: comparisonPath, sha256: sha256(comparisonContent) });
  }
  const manifest = {
    schema: 2,
    designId: 'demo-v2',
    artifacts,
    surfaces: surfaces || [
      {
        id: 'overview-mod', route: '/', viewports: ['1440x900'], states: ['normal'],
        interactions: [], referencePaths: [referencePath], change: 'modify', comparisonPath,
      },
      {
        id: 'settings-new', route: '/settings', viewports: ['1440x900'], states: ['normal'],
        interactions: [], referencePaths: [referencePath], change: 'new',
      },
    ],
  };
  const manifestPath = 'docs/design/demo/design-manifest.json';
  writeFileSync(path.join(root, manifestPath), JSON.stringify(manifest));
  const approvalPath = 'docs/prd/demo/design-approval.json';
  return { root, projectRoot: root, manifest, manifestPath, approvalPath, referencePath, comparisonPath, confirmedAt };
}

function writeApproval(fixture, confirmedAt = fixture.confirmedAt || '2026-12-23T00:00:00.000Z') {
  const loaded = loadDesignManifest({ projectRoot: fixture.root, manifestPath: fixture.manifestPath });
  mkdirSync(path.join(fixture.root, path.dirname(fixture.approvalPath)), { recursive: true });
  writeFileSync(path.join(fixture.root, fixture.approvalPath), JSON.stringify({
    schema: 1, designDigest: loaded.designDigest, confirmedAt,
  }));
  return loaded;
}

test('schema 2 accepts modify with hashed comparisonPath and new without comparisonPath, and freezes comparisonPath', () => {
  const fixture = projectV2();
  const loaded = writeApproval(fixture);
  const baseline = loadDesignBaseline(fixture);
  assert.equal(baseline.manifest.schema, 2);
  assert.equal(baseline.designDigest, loaded.designDigest);
  assert.ok(baseline.readOnlyPaths.includes(fixture.comparisonPath));
  const directory = mkdtempSync(path.join(tmpdir(), 'design-frozen-v2-'));
  const frozen = freezeDesignBaseline({ projectRoot: fixture.root, designBaseline: baseline, directory });
  assert.ok(frozen.snapshotFiles[fixture.comparisonPath]);
  rmSync(path.join(fixture.root, fixture.comparisonPath));
  restoreDesignBaseline({ designBaseline: frozen, targetRoot: fixture.root });
  assert.equal(readFileSync(path.join(fixture.root, fixture.comparisonPath), 'utf8'), '<html><body>before-after</body></html>');
});

test('schema 2 rejects missing or invalid surface.change with INVALID_DESIGN_MANIFEST', () => {
  const missingChange = projectV2({
    surfaces: [{
      id: 'missing-change-surface', route: '/', viewports: ['1440x900'], states: ['normal'],
      interactions: [], referencePaths: ['docs/design/demo/reference.png'],
    }],
  });
  assert.throws(() => loadDesignManifest(missingChange), error => {
    assert.equal(error.code, 'INVALID_DESIGN_MANIFEST');
    assert.match(error.message, /missing-change-surface/);
    return true;
  });

  const invalidChange = projectV2({
    surfaces: [{
      id: 'bad-change-surface', route: '/', viewports: ['1440x900'], states: ['normal'],
      interactions: [], referencePaths: ['docs/design/demo/reference.png'], change: 'edit',
    }],
  });
  assert.throws(() => loadDesignManifest(invalidChange), error => {
    assert.equal(error.code, 'INVALID_DESIGN_MANIFEST');
    assert.match(error.message, /bad-change-surface/);
    return true;
  });
});

test('schema 2 rejects modify surface missing comparisonPath or missing comparison file with DESIGN_COMPARISON_MISSING', () => {
  const omitted = projectV2({
    surfaces: [{
      id: 'top-row', route: '/', viewports: ['1440x900'], states: ['normal'],
      interactions: [], referencePaths: ['docs/design/demo/reference.png'], change: 'modify',
    }],
  });
  assert.throws(() => loadDesignManifest(omitted), error => {
    assert.equal(error.code, 'DESIGN_COMPARISON_MISSING');
    assert.match(error.message, /top-row/);
    return true;
  });

  const missingFile = projectV2({ writeComparisonFile: false, includeComparisonArtifact: false });
  assert.throws(() => loadDesignManifest(missingFile), error => {
    assert.equal(error.code, 'DESIGN_COMPARISON_MISSING');
    assert.match(error.message, /overview-mod/);
    return true;
  });
});

test('schema 2 requires comparisonPath to be covered by artifacts hash and invalidates approval on edit', () => {
  const unhashed = projectV2({ includeComparisonArtifact: false });
  assert.throws(() => loadDesignManifest(unhashed), error => {
    assert.equal(error.code, 'DESIGN_COMPARISON_UNHASHED');
    assert.match(error.message, /overview-mod/);
    return true;
  });

  const tampered = projectV2();
  writeApproval(tampered);
  writeFileSync(path.join(tampered.root, tampered.comparisonPath), '<html>tampered</html>');
  assert.throws(() => loadDesignBaseline(tampered), error => {
    assert.equal(error.code, 'DESIGN_ARTIFACT_DIGEST_MISMATCH');
    return true;
  });

  const updatedWithoutReapproval = projectV2();
  writeApproval(updatedWithoutReapproval);
  const newHtml = '<html><body>updated comparison</body></html>';
  writeFileSync(path.join(updatedWithoutReapproval.root, updatedWithoutReapproval.comparisonPath), newHtml);
  const nextManifest = JSON.parse(readFileSync(path.join(updatedWithoutReapproval.root, updatedWithoutReapproval.manifestPath), 'utf8'));
  const entry = nextManifest.artifacts.find(item => item.path === updatedWithoutReapproval.comparisonPath);
  entry.sha256 = sha256(newHtml);
  writeFileSync(path.join(updatedWithoutReapproval.root, updatedWithoutReapproval.manifestPath), JSON.stringify(nextManifest));
  assert.throws(() => loadDesignBaseline(updatedWithoutReapproval), error => {
    assert.equal(error.code, 'DESIGN_APPROVAL_MISMATCH');
    return true;
  });
});

test('schema 2 maps a deleted hashed comparisonPath to DESIGN_COMPARISON_MISSING with surface id, digest mismatch stays original error', () => {
  const fixture = projectV2();
  writeApproval(fixture);
  rmSync(path.join(fixture.root, fixture.comparisonPath));
  assert.throws(() => loadDesignManifest(fixture), error => {
    assert.equal(error.code, 'DESIGN_COMPARISON_MISSING');
    assert.match(error.message, /overview-mod/);
    return true;
  });

  // 文件仍在但内容被改：仍必须保持 DESIGN_ARTIFACT_DIGEST_MISMATCH，不得误映射。
  const tampered = projectV2();
  writeApproval(tampered);
  writeFileSync(path.join(tampered.root, tampered.comparisonPath), '<html>tampered</html>');
  assert.throws(() => loadDesignManifest(tampered), error => {
    assert.equal(error.code, 'DESIGN_ARTIFACT_DIGEST_MISMATCH');
    return true;
  });
});

test('schema 2 allows new surface without comparisonPath', () => {
  const onlyNew = projectV2({
    includeComparisonArtifact: false,
    writeComparisonFile: false,
    surfaces: [{
      id: 'brand-new-page', route: '/brand-new', viewports: ['1440x900'], states: ['normal'],
      interactions: [], referencePaths: ['docs/design/demo/reference.png'], change: 'new',
    }],
  });
  writeApproval(onlyNew);
  const baseline = loadDesignBaseline(onlyNew);
  assert.equal(baseline.manifest.schema, 2);
  assert.equal(baseline.manifest.surfaces[0].id, 'brand-new-page');
});

test('schema 1 transition allows pre-rollout approval and frozen snapshots, rejects post-rollout new approvals', () => {
  const preRollout = project();
  const loadedPre = loadDesignManifest(preRollout);
  const preApproval = 'docs/prd/demo/design-approval.json';
  mkdirSync(path.join(preRollout.root, path.dirname(preApproval)), { recursive: true });
  writeFileSync(path.join(preRollout.root, preApproval), JSON.stringify({
    schema: 1, designDigest: loadedPre.designDigest, confirmedAt: '2026-12-22T04:36:48.189Z',
  }));
  const baselinePre = loadDesignBaseline({ ...preRollout, approvalPath: preApproval });
  assert.equal(baselinePre.manifest.schema, 1);

  const postRollout = project();
  const loadedPost = loadDesignManifest(postRollout);
  const postApproval = 'docs/prd/demo/design-approval.json';
  mkdirSync(path.join(postRollout.root, path.dirname(postApproval)), { recursive: true });
  writeFileSync(path.join(postRollout.root, postApproval), JSON.stringify({
    schema: 1, designDigest: loadedPost.designDigest, confirmedAt: '2026-12-23T00:00:00.000Z',
  }));
  assert.throws(() => loadDesignBaseline({ ...postRollout, approvalPath: postApproval }), error => {
    assert.equal(error.code, 'INVALID_DESIGN_MANIFEST');
    return true;
  });

  // Frozen schema 1 snapshot restores cleanly and still validates node contracts.
  const directory = mkdtempSync(path.join(tmpdir(), 'design-frozen-legacy-'));
  const frozen = freezeDesignBaseline({ projectRoot: preRollout.root, designBaseline: baselinePre, directory });
  const targetRoot = mkdtempSync(path.join(tmpdir(), 'design-restore-legacy-'));
  restoreDesignBaseline({ designBaseline: frozen, targetRoot });
  assert.equal(assertNodeDesignSnapshot({ designBaseline: frozen }, { id: 'ui', contract: { design: { surfaceIds: ['dag-detail'] } } }).ok, true);
});

test('scripts/design-compare.mjs generates self-contained comparison HTML without local paths', async () => {
  const { buildComparisonHtml } = await import('../scripts/design-compare.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'design-compare-test-'));
  writeFileSync(path.join(dir, 'before.png'), Buffer.from('fake-before-png'));
  writeFileSync(path.join(dir, 'after.png'), Buffer.from('fake-after-png'));
  const html = buildComparisonHtml({
    title: '对照测试 <script>alert(1)</script>',
    subtitle: '基于生产页面',
    baseDir: dir,
    items: [
      {
        id: '01-top-row',
        title: '顶部两行合一',
        change: 'modify',
        beforePath: 'before.png',
        afterPath: 'after.png',
        changes: ['原顶部两行合并为一行', '移除设备授权入口（远端不展示）'],
        preserved: ['NoMoTo 品牌与刷新按钮保持原逻辑'],
      },
      {
        id: '02-new-panel',
        title: '全新面板',
        change: 'new',
        afterPath: 'after.png',
        changes: ['新增面板入口'],
        preserved: ['其余页面不变'],
      },
    ],
  });
  assert.match(html, /data:image\/png;base64,/);
  assert.match(html, /并排/);
  assert.match(html, /只看改动前/);
  assert.match(html, /只看改动后/);
  assert.match(html, /改动点/);
  assert.match(html, /完整保留/);
  assert.match(html, /01-top-row/);
  assert.match(html, /顶部两行合一/);
  assert.match(html, /改现有界面/);
  assert.match(html, /全新界面/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.equal(html.includes(dir), false, '生成的 HTML 不得包含本机绝对路径');
});
