// 验证第 4 条已批准四面设计基线、节点覆盖与交互校验器契约；不调用模型或真实控制台。
import test from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadDesignManifest } from '../../../../src/design-baseline.mjs';
import { loadNativePlan, assertDesignCoverage } from '../../../../src/dag-plan.mjs';
import { validateDesignEvidence } from '../../../../src/design-verify.mjs';
import { smoke, verify } from './mac-client.verify.mjs';
import { capture } from './mac-client-fallback.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const planId = '2026-12-12-opt-chain-frozen-snapshot';
const manifestPath = `docs/design/${planId}/design-manifest.json`;
const planPath = `docs/dag-plans/${planId}.json`;
const plan = JSON.parse(readFileSync(path.join(root, planPath), 'utf8'));

function fixture(t, { approve = true } = {}) {
  // 所有临时文件留在本 worktree；批准只写入此测试镜像。
  const scratch = path.join(root, '.worktree-local', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const project = mkdtempSync(path.join(scratch, 'mac-design-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const manifest = loadDesignManifest({ projectRoot: root, manifestPath });
  for (const relative of [planPath, ...manifest.readOnlyPaths]) {
    const target = path.join(project, relative);
    mkdirSync(path.dirname(target), { recursive: true });
    cpSync(path.join(root, relative), target);
  }
  if (approve) writeFileSync(path.join(project, plan.design.approvalPath), JSON.stringify({ schema: 1, designDigest: manifest.designDigest, confirmedAt: '2026-12-12T00:00:00Z' }));
  return project;
}

function payload(project, node, directory) {
  return { worktree: project, designBaseline: loadDesignManifest({ projectRoot: project, manifestPath }), contract: node.contract.design, evidenceDir: path.join(project, directory) };
}

test('真实仓库一次设计批准可直接加载 revision 7 并完整唯一覆盖；缺批准镜像仍拒绝加载', t => {
  assert.equal(plan.revision, 7);
  const unapproved = fixture(t, { approve: false });
  assert.equal(existsSync(path.join(unapproved, plan.design.approvalPath)), false);
  assert.throws(() => loadNativePlan({ projectRoot: unapproved, planId }), error => error.code === 'DESIGN_FILE_MISSING' && error.message.includes('批准'));
  const loaded = loadNativePlan({ projectRoot: root, planId });
  assert.equal(loaded.designBaseline.designDigest, '885506c1e7e8a26e8365e8664bfc0a9e1af792576699ad770458af90aca02aee');
  const coverage = assertDesignCoverage(loaded);
  assert.deepEqual(coverage.nodeIds, ['mac-notify-and-badge', 'mac-download-panel', 'dag-fallback-and-utf8-stream', 'card-answer-feedback']);
  assert.ok(coverage.covered > 30);
  assert.deepEqual(loaded.nodes.find(node => node.id === 'mac-download-panel').depends_on, ['mac-notify-and-badge']);
});

test('卡片、性能、会话保序与去轮询闹钟节点按写范围串行避免冲突，后三者无 UI 文件，整合审阅覆盖全部 8 个业务节点', () => {
  const card = plan.nodes.find(node => node.id === 'card-answer-feedback');
  const performance = plan.nodes.find(node => node.id === 'console-poll-performance');
  const turnOrder = plan.nodes.find(node => node.id === 'scheduling-turn-and-timer-stream');
  const reviewProof = plan.nodes.find(node => node.id === 'review-claim-and-ledger-proof');
  assert.ok(card, '缺少 #931 节点');
  assert.ok(performance, '缺少 #909 节点');
  assert.ok(turnOrder, '缺少 #935 节点');
  assert.ok(reviewProof, '缺少 #938 节点');
  assert.deepEqual(card.contract.design.surfaceIds, ['card-answer-feedback']);
  assert.ok(card.contract.files.includes('src/server.mjs'));
  assert.ok(performance.contract.files.includes('src/server.mjs'));
  assert.ok(performance.depends_on.includes(card.id));
  assert.ok(turnOrder.depends_on.includes('dag-fallback-and-utf8-stream'));
  assert.ok(turnOrder.depends_on.includes('console-poll-performance'));
  assert.ok(turnOrder.depends_on.includes('review-claim-and-ledger-proof'));
  assert.ok(!performance.contract.design);
  assert.ok(!turnOrder.contract.design);
  assert.ok(!reviewProof.contract.design);
  for (const pureBackend of [performance, turnOrder, reviewProof]) {
    assert.ok(pureBackend.contract.files.every(file => !/^(public|mobile|desktop)\//.test(file)), pureBackend.id);
  }
  const business = plan.nodes.filter(node => node.id !== 'integration-review');
  assert.equal(business.length, 8);
  assert.deepEqual(new Set(plan.nodes.find(node => node.id === 'integration-review').depends_on), new Set(business.map(node => node.id)));
  assert.ok(card.issue > 0 && performance.issue > 0 && turnOrder.issue > 0 && reviewProof.issue > 0);
});

test('原型交互脚本缺失时主 verifier 拒绝，即使所有静态标注仍存在', async t => {
  const project = fixture(t);
  const html = path.join(project, 'docs/2026-12-12-mac-client-design.html');
  const source = readFileSync(html, 'utf8');
  const node = plan.nodes.find(item => item.id === 'card-answer-feedback');
  const input = payload(project, node, 'evidence/missing-script');
  assert.match(source, /<script id="prototype-state">/);
  writeFileSync(html, source.replace(/<script id="prototype-state">[\s\S]*?<\/script>/, ''));
  const result = await smoke(input);
  assert.equal(result.ok, false);
  assert.ok(result.checks.some(check => check.kind === 'prototype-transition' && !check.ok));
});

test('原型保留静态维度但提交状态转换失效时 verifier 拒绝', async t => {
  const project = fixture(t);
  const html = path.join(project, 'docs/2026-12-12-mac-client-design.html');
  const input = payload(project, plan.nodes.find(node => node.id === 'card-answer-feedback'), 'evidence/broken-transition');
  const source = readFileSync(html, 'utf8');
  const broken = source.replace("status: 'submitting', answer: value", "status: 'pending', answer: value");
  assert.notEqual(source, broken);
  writeFileSync(html, broken);
  const result = await smoke(input);
  assert.equal(result.ok, false);
  assert.ok(result.checks.some(check => check.kind === 'prototype-transition' && check.id === 'submitting' && !check.ok));
});

test('每个 UI owner 的主样例和独立备用采集均覆盖全部维度', async t => {
  const project = fixture(t);
  for (const node of plan.nodes.filter(item => item.contract.design)) {
    for (const [name, collect] of [['smoke', smoke], ['fallback', capture]]) {
      const input = payload(project, node, `evidence/${node.id}/${name}`);
      const result = await collect(input);
      assert.equal(result.ok, true, JSON.stringify(result.checks));
      const evidence = validateDesignEvidence({ evidence: result, designBaseline: input.designBaseline, contract: input.contract, evidenceDir: input.evidenceDir });
      assert.equal(evidence.coverage.complete, true);
    }
  }
});

test('源码实现尚未交付时主 verifier 不得把静态参考稿说成产品通过', async t => {
  const project = fixture(t);
  const node = plan.nodes.find(item => item.id === 'mac-download-panel');
  const result = await verify(payload(project, node, 'evidence/missing-implementation'));
  assert.equal(result.ok, false);
  assert.ok(result.checks.some(item => item.kind === 'implementation-source' && !item.ok));
});

test('参考稿缺少状态或交互标注时主与备用采集均拒绝', async t => {
  const project = fixture(t);
  const html = path.join(project, 'docs/2026-12-12-mac-client-design.html');
  const input = payload(project, plan.nodes.find(item => item.id === 'mac-download-panel'), 'evidence/missing-contract');
  writeFileSync(html, readFileSync(html, 'utf8').replace('data-state="failed"', '').replace('data-interaction="retry-download"', ''));
  for (const collect of [smoke, capture]) {
    const result = await collect(input);
    assert.equal(result.ok, false);
    assert.ok(result.checks.some(item => !item.ok));
  }
});

test('缺失或重复的 surface owner 会被覆盖校验拒绝', t => {
  const project = fixture(t);
  const loaded = loadNativePlan({ projectRoot: project, planId });
  assert.throws(() => assertDesignCoverage({ ...loaded, nodes: loaded.nodes.filter(node => node.id !== 'mac-download-panel') }), error => error.code === 'DESIGN_COVERAGE_MISSING');
  assert.throws(() => assertDesignCoverage({ ...loaded, nodes: [...loaded.nodes, { ...loaded.nodes.find(node => node.id === 'mac-download-panel'), id: 'duplicate' }] }), error => error.code === 'DESIGN_COVERAGE_DUPLICATE');
});

test('修改参考稿字节会触发 artifact sha256 拒绝', t => {
  const project = fixture(t);
  const html = path.join(project, 'docs/2026-12-12-mac-client-design.html');
  writeFileSync(html, readFileSync(html, 'utf8') + '\n');
  assert.throws(() => loadDesignManifest({ projectRoot: project, manifestPath }), error => error.code === 'DESIGN_ARTIFACT_DIGEST_MISMATCH');
});
