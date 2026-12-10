// 2026-12-10 macOS 插件面板 / 长文通知 / 设计挑战 / 源码体检 设计基线：
// 清单可加载、verifier 哈希、主/备分离、主 verifier 对参考 HTML 的真实检查，以及
// loadNativePlan → dag.create 设计预检（批准样例 smoke + fallback 探测）的端到端等价验证。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDesignManifest } from '../src/design-baseline.mjs';
import { assertDesignCoverage, loadNativePlan } from '../src/dag-plan.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { sh } from './helpers-git.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLAN_ID = '2026-12-10-macos-plugin-rich-notify-challenge';
const planPath = `docs/dag-plans/${PLAN_ID}.json`;
const manifestPath = 'docs/design/2026-12-10-macos-plugin-notify/design-manifest.json';
const referencePath = 'docs/2026-12-10-macos-plugin-notify-design.html';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const plan = JSON.parse(readFileSync(path.join(repoRoot, planPath), 'utf8'));
const loadManifest = () => loadDesignManifest({ projectRoot: repoRoot, manifestPath });
const SURFACES = ['mac-binding-and-dmg', 'mac-console-tabs', 'session-plugin-panel', 'rich-notifications', 'design-challenge-button', 'project-source-audit'];

async function primaryModule() {
  const { manifest } = loadManifest();
  return import(pathToFileURL(path.join(repoRoot, manifest.verifierPath)).href);
}

function smokePayload(manifest, surfaceId, evidenceDir, referenceFile = path.join(repoRoot, referencePath)) {
  return { contract: { surfaceIds: [surfaceId] }, designBaseline: { manifest }, evidenceDir, worktree: repoRoot,
    mode: 'approved-sample', commit: 'test', approvedSamples: [{ surfaceId, path: referenceFile }] };
}

test('rich-notify 设计清单可加载，六个设计面语义不变，主/备 verifier 为不同文件且哈希匹配', () => {
  const loaded = loadManifest();
  const { manifest } = loaded;
  assert.deepEqual(manifest.surfaces.map(surface => surface.id), SURFACES);
  assert.ok(manifest.verifierPath && manifest.fallbackVerifierPath);
  assert.notEqual(manifest.verifierPath, manifest.fallbackVerifierPath);
  for (const relative of [referencePath, manifest.verifierPath, manifest.fallbackVerifierPath]) {
    const artifact = manifest.artifacts.find(item => item.path === relative);
    assert.ok(artifact, `${relative} 必须纳入 artifacts`);
    assert.equal(artifact.sha256, sha256(readFileSync(path.join(repoRoot, relative))), `${relative} sha256 必须与文件一致`);
    assert.ok(loaded.readOnlyPaths.includes(relative));
  }
  for (const surface of manifest.surfaces) assert.deepEqual(surface.referencePaths, [referencePath]);
  // verifier 只依赖 node 内置模块，无需额外依赖纳入 artifacts。
  for (const relative of [manifest.verifierPath, manifest.fallbackVerifierPath]) {
    const imports = [...readFileSync(path.join(repoRoot, relative), 'utf8').matchAll(/^import .* from '([^']+)'/gm)].map(match => match[1]);
    assert.ok(imports.every(name => name.startsWith('node:')), `${relative} 只允许 node: 内置依赖：${imports.join(', ')}`);
  }
});

test('rich-notify 计划各 UI 节点的 contract.design 恰好覆盖设计基线', () => {
  const designBaseline = loadManifest();
  assert.doesNotThrow(() => assertDesignCoverage({ designBaseline, nodes: plan.nodes }));
  const owned = plan.nodes.filter(node => node.contract?.design).flatMap(node => node.contract.design.surfaceIds);
  assert.deepEqual([...owned].sort(), [...SURFACES].sort());
});

test('主 verifier smoke 对批准参考 HTML 逐项通过，且每个 viewport/state/interaction 都有真实检查', async () => {
  const { manifest } = loadManifest();
  const { smoke } = await primaryModule();
  const base = mkdtempSync(path.join(tmpdir(), 'rich-notify-smoke-'));
  for (const surface of manifest.surfaces) {
    const result = await smoke(smokePayload(manifest, surface.id, path.join(base, surface.id)));
    assert.equal(result.ok, true, JSON.stringify(result.checks.filter(check => !check.ok)));
    for (const [kind, ids] of [['viewport', surface.viewports], ['state', surface.states], ['interaction', surface.interactions]]) {
      for (const id of ids) assert.ok(result.checks.some(check => check.kind === kind && check.id === id && check.ok), `${surface.id} ${kind} ${id}`);
    }
    assert.equal(result.captures.length, surface.viewports.length * surface.states.length);
    for (const capture of result.captures) assert.match(readFileSync(capture.path, 'utf8'), /\[state .+\] pass/);
  }
});

test('主 verifier 不是恒绿：参考 HTML 缺失状态或交互时 smoke 失败；无实现时 verify 报偏差', async () => {
  const { manifest } = loadManifest();
  const { smoke, verify } = await primaryModule();
  const base = mkdtempSync(path.join(tmpdir(), 'rich-notify-negative-'));
  const original = readFileSync(path.join(repoRoot, referencePath), 'utf8');
  const broken = path.join(base, 'broken.html');
  writeFileSync(broken, original.replace(/重新连接插件/g, '').replace(/data-cmode="grey-draft"/g, 'data-cmode="x"'));
  const plugin = await smoke(smokePayload(manifest, 'session-plugin-panel', path.join(base, 'plugin'), broken));
  assert.equal(plugin.ok, false);
  assert.ok(plugin.checks.some(check => check.id === 'retry-after-error' && !check.ok));
  const challenge = await smoke(smokePayload(manifest, 'design-challenge-button', path.join(base, 'challenge'), broken));
  assert.ok(challenge.checks.some(check => check.id === 'blocked-grey' && !check.ok));

  const emptyWorktree = mkdtempSync(path.join(tmpdir(), 'rich-notify-empty-'));
  mkdirSync(path.dirname(path.join(emptyWorktree, referencePath)), { recursive: true });
  cpSync(path.join(repoRoot, referencePath), path.join(emptyWorktree, referencePath));
  const deviation = await verify({ contract: { surfaceIds: ['mac-console-tabs'] }, designBaseline: { manifest },
    evidenceDir: path.join(base, 'impl'), worktree: emptyWorktree, mode: 'implementation', commit: 'test', approvedSamples: [] });
  assert.equal(deviation.ok, false);
  assert.ok(deviation.checks.some(check => check.kind === 'interaction' && check.id === 'switch-console-tab' && !check.ok));
});

// 端到端：在离线 git 夹具中复制计划与设计产物，写入夹具批准（仅测试用，按新 designDigest），
// 使用真实 smokeApprovedDesign / verifyDesign（默认依赖）跑 dag.create 的设计预检；store 为临时目录。
test('dag.create 设计预检：批准样例 smoke 与 fallback 探测在真实 design-verify 路径上通过', { timeout: 300_000 }, async () => {
  const project = mkdtempSync(path.join(tmpdir(), 'rich-notify-preflight-'));
  sh(project, 'init', '-q', '-b', 'main');
  const { manifest, designDigest } = loadManifest();
  for (const relative of [planPath, manifestPath, ...manifest.artifacts.map(artifact => artifact.path)]) {
    mkdirSync(path.dirname(path.join(project, relative)), { recursive: true });
    cpSync(path.join(repoRoot, relative), path.join(project, relative));
  }
  const approvalPath = plan.design.approvalPath;
  writeFileSync(path.join(project, approvalPath), JSON.stringify({ schema: 1, designDigest, confirmedAt: '2026-12-10T00:00:00.000Z', decisionRef: 'test fixture' }));
  writeFileSync(path.join(project, '.gitignore'), '.worktrees/\n');
  sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'fixture');
  const loaded = loadNativePlan({ projectRoot: project, planId: PLAN_ID });
  assert.equal(loaded.designBaseline.designDigest, designDigest);
  const planDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  const store = createRunStore({ directory: mkdtempSync(path.join(tmpdir(), 'rich-notify-store-')) });
  const service = createDagService({ root: mkdtempSync(path.join(tmpdir(), 'rich-notify-root-')), store });
  const run = await service.create({ planId: PLAN_ID, planDigest, confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true }, project);
  assert.equal(run.nodeId, ROOT_NODE);
  assert.equal(run.designBaseline.designDigest, designDigest);
  assert.equal(service.creationOf(project).stage, 'created');
  assert.equal(service.creationOf(project).total, plan.nodes.filter(node => node.contract?.design).length);
});
