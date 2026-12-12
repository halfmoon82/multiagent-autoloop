import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunStore, buildGrantRecord, snapshotIntact, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { buildDagRingView, selectRing, buildNodeDetailView } from '../mobile/src/features/dag-ring/index.mjs';
import { buildProjectProgress } from '../mobile/src/features/dag-ring/progress.mjs';
import { buildAuthorization, buildOverview } from '../mobile/src/core/pages.mjs';
import { deriveNodeEventsFromDagRuns } from '../desktop/src/main.mjs';

function makeFixtureDir(t, prefix = 'dag-service-perf') {
  const dir = mkdtempSync(path.join(tmpdir(), `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeNodes(count = 20) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `node-${idx + 1}`,
    title: `节点 ${idx + 1}`,
    depends_on: idx === 0 ? [] : [`node-${idx}`],
    ...(idx === count - 1 ? { integration_review: true } : {}),
    contract: {
      input: `Spec §${idx + 1} 输入契约：`.padEnd(360, '甲'),
      output: `节点 ${idx + 1} 输出产物与验收口径：`.padEnd(420, '乙'),
      error_behavior: `节点 ${idx + 1} 失败处理与回退规则：`.padEnd(320, '丙'),
      acceptance_example: `节点 ${idx + 1} 验收命令与通过标准：`.padEnd(340, '丁'),
      files: idx === count - 1 ? [] : [`src/mod-${idx + 1}.mjs`, `test/mod-${idx + 1}.test.mjs`],
    },
  }));
}

test('#909 createDagService.readSnapshot 增量读取：未变化零重解析，单文件变化仅重解析 1 个，损坏文件 fail-closed', async t => {
  const base = makeFixtureDir(t);
  const dagDir = path.join(base, 'dag-runs');
  const store = createRunStore({ directory: dagDir });
  const nodes = makeNodes(6);
  const root1 = store.createRun({
    project: '/work/proj-a', planId: 'plan-a', planDigest: 'a'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes,
  });
  const nr1 = store.createNodeRun(root1.runId, { nodeId: 'node-1', role: 'dev' });
  const nr2 = store.createNodeRun(root1.runId, { nodeId: 'node-2', role: 'dev' });

  const service = createDagService({ root: base, store });
  const snap1 = await service.readSnapshot();
  assert.equal(typeof snap1.revision, 'number');
  assert.equal(snap1.list().length, 1);
  assert.equal(snap1.get(root1.runId).nodeRuns.length, 2);

  const origParse = JSON.parse;
  let parses = 0;
  JSON.parse = (...args) => { parses += 1; return origParse(...args); };
  try {
    const snap2 = await service.readSnapshot();
    assert.equal(parses, 0, '磁盘文件未变化时 readSnapshot 零 JSON.parse');
    assert.equal(snap2.revision, snap1.revision);
  } finally {
    JSON.parse = origParse;
  }

  await new Promise(resolve => setTimeout(resolve, 5));
  store.updateRun(nr1.runId, { hub: { hubRun: 88 } });

  parses = 0;
  JSON.parse = (...args) => { parses += 1; return origParse(...args); };
  let snap3;
  try {
    snap3 = await service.readSnapshot();
    assert.equal(parses, 1, '只修改 1 个 nodeRun 文件时仅增量 JSON.parse 1 次');
  } finally {
    JSON.parse = origParse;
  }
  assert.ok(snap3.revision > snap1.revision);
  assert.equal(snap3.get(root1.runId).nodeRuns.find(r => r.runId === nr1.runId).hub.hubRun, 88);
  assert.equal(snap3.get(root1.runId).nodeRuns.find(r => r.runId === nr2.runId).runId, nr2.runId);

  // 源损坏必须立即报错，不得回退旧缓存
  writeFileSync(path.join(dagDir, `${nr2.runId}.json`), '{broken-json');
  await assert.rejects(() => service.readSnapshot(), { code: 'CORRUPT_STATE' });
});

test('#909 listSlim 精简默认列表载荷 ≥70%，同时保持网页、手机 App 与 Mac 桌面三端字段及 get(id) 详情完整', async t => {
  const base = makeFixtureDir(t, 'dag-slim');
  const dagDir = path.join(base, 'dag-runs');
  mkdirSync(dagDir, { recursive: true });
  const nodes = makeNodes(20);

  for (let r = 0; r < 10; r++) {
    const project = `/work/proj-${r}`;
    const planDigest = String(r).padStart(64, 'b');
    const remoteUrl = `https://github.com/example/proj-${r}.git`;
    const grant = buildGrantRecord({ project, remoteUrl, planDigest, confirmedActionIds: [...ALLOWED_ACTIONS] });
    const rootId = `dagrun-slim-${r}`;
    const terminal = r < 9;
    const pubNodes = {};
    const prs = [];
    for (let n = 0; n < 20; n++) {
      const nodeId = `node-${n + 1}`;
      pubNodes[nodeId] = { state: terminal || n < 8 ? 'accepted' : 'dev', slot: (n % 5) + 1, branch: `feat/${nodeId}`, mergeCommit: 'c'.repeat(40) };
      prs.push({ nodeId, prUrl: `https://github.com/example/proj-${r}/pull/${n + 1}`, state: 'merged', mergeCommit: 'c'.repeat(40), mergedAt: '2026-12-12T01:00:00Z' });
      const nrId = `dagrun-slim-${r}-n-${n}`;
      writeFileSync(path.join(dagDir, `${nrId}.json`), JSON.stringify({
        schema: 2, runId: nrId, rootRunId: rootId, project, planId: `plan-${r}`, planDigest,
        nodeId, role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'done',
        agent: 'codex-tier-heavy', usage: { input: 200, output: 50, cost: 0.05 },
        createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:10:00Z', authorizationSnapshot: grant,
      }));
    }
    writeFileSync(path.join(dagDir, `${rootId}.json`), JSON.stringify({
      schema: 2, runId: rootId, project, planId: `plan-${r}`, planDigest,
      nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1,
      status: terminal ? 'done' : 'running', outcome: terminal ? 'done' : null,
      prs, nodes, publish: { nodes: pubNodes }, remoteUrl,
      createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T01:00:00Z',
      finishedAt: terminal ? '2026-12-12T01:30:00Z' : null,
      authorizationSnapshot: grant,
    }));
  }

  const store = createRunStore({ directory: dagDir });
  const service = createDagService({ root: base, store });
  const snap = await service.readSnapshot();
  const fullBytes = Buffer.byteLength(JSON.stringify({ runs: snap.list(), creations: [] }));
  const slimRuns = snap.listSlim();
  const slimBytes = Buffer.byteLength(JSON.stringify({ runs: slimRuns, creations: [] }));
  const reduction = 1 - slimBytes / fullBytes;
  assert.ok(reduction >= 0.70, `默认列表载荷应减少 >=70%，实测减少 ${(reduction * 100).toFixed(1)}% (${fullBytes} -> ${slimBytes})`);

  // 移动端总览、授权页、项目进度环与 DAG 页四段契约均正常工作
  const mobileSnap = {
    available: { state: true, rules: true, projects: true, 'dag-runs': true, 'serial-progress': true, archive: true, 'project-usage': true },
    errors: {},
    state: { runs: [], cards: [], lines: [] },
    rules: { rules: [], models: {}, agents: [] },
    projects: [],
    dagRuns: slimRuns,
    serial: { chains: [] },
    archive: [],
    projectUsage: { projects: [] },
  };
  const overview = buildOverview(mobileSnap);
  assert.equal(overview.projects.items.length, 10);
  const auth = buildAuthorization(mobileSnap);
  assert.equal(auth.items.items.length, 10);
  assert.equal(auth.items.items[0].authorizationPresent, true);
  assert.ok(auth.items.items[0].files.length > 0);
  const progress = buildProjectProgress(mobileSnap);
  assert.equal(progress.cards.length, 1);

  const ringView = buildDagRingView(mobileSnap);
  assert.equal(ringView.rings.items.length, 1);
  assert.equal(ringView.rings.archived.length, 9);
  const pickedActive = selectRing(ringView, ringView.rings.items[0].taskId);
  const nodeDetail = buildNodeDetailView(pickedActive.selected.nodes[0]);
  assert.equal(nodeDetail.contract.length, 4, '在途环节点点击仍可查看契约四段');

  const pickedArchived = selectRing(ringView, ringView.rings.archived[0].taskId);
  const archivedNodeDetail = buildNodeDetailView(pickedArchived.selected.nodes[0]);
  assert.equal(archivedNodeDetail.contract.length, 4, '已归档环节点点击仍保留裁剪后的契约四段');
  assert.ok(archivedNodeDetail.evidence.length > 0, '已归档环节点点击仍保留证据列');
  assert.ok(slimRuns.every(item => snapshotIntact(item.authorizationSnapshot)), '精简列表不得破坏任何 run 的授权快照 digest 完整性');

  // Mac 桌面端从根 run.prs 派生节点完成与整链完成通知事件保持逐字兼容
  const desktopEvents = deriveNodeEventsFromDagRuns({ runs: slimRuns });
  assert.ok(desktopEvents.some(ev => ev.type === 'dag.node.advance' && ev.detail?.commit === 'c'.repeat(40)));
  assert.ok(desktopEvents.some(ev => ev.type === 'dag.chain.complete' && ev.completedAt === '2026-12-12T01:30:00Z'));

  // 详情接口数据仍完整保留完整节点契约
  const fullDetail = snap.get('dagrun-slim-0');
  assert.equal(fullDetail.run.nodes.length, 20);
  assert.equal(fullDetail.run.nodes[0].contract.output.length, 420);
});
