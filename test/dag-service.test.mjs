import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunStore, buildGrantRecord, snapshotIntact, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createDagService, slimDagRing } from '../src/dag-service.mjs';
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
    const planIndex = r % 3;
    const project = `/work/proj-${planIndex}`;
    const planId = `plan-${planIndex}`;
    const planDigest = String(r).padStart(64, 'b');
    const remoteUrl = `https://github.com/example/proj-${planIndex}.git`;
    const grant = buildGrantRecord({ project, remoteUrl, planDigest, confirmedActionIds: [...ALLOWED_ACTIONS] });
    const rootId = `dagrun-slim-${r}`;
    const terminal = r < 9;
    const pubNodes = {};
    const prs = [];
    for (let n = 0; n < 20; n++) {
      const nodeId = `node-${n + 1}`;
      pubNodes[nodeId] = { state: terminal || n < 8 ? 'accepted' : 'dev', slot: (n % 5) + 1, branch: `feat/${nodeId}`, mergeCommit: 'c'.repeat(40) };
      prs.push({ nodeId, prUrl: `https://github.com/example/proj-${planIndex}/pull/${n + 1}`, state: 'merged', mergeCommit: 'c'.repeat(40), mergedAt: '2026-12-12T01:00:00Z' });
      const nrId = `dagrun-slim-${r}-n-${n}`;
      writeFileSync(path.join(dagDir, `${nrId}.json`), JSON.stringify({
        schema: 2, runId: nrId, rootRunId: rootId, project, planId, planDigest,
        nodeId, role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'done',
        agent: 'codex-tier-heavy', usage: { input: 200, output: 50, cost: 0.05 },
        createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:10:00Z', authorizationSnapshot: grant,
      }));
    }
    writeFileSync(path.join(dagDir, `${rootId}.json`), JSON.stringify({
      schema: 2, runId: rootId, project, planId, planDigest,
      nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1,
      status: terminal ? 'done' : 'running', outcome: terminal ? 'done' : null,
      prs, nodes, publish: { nodes: pubNodes }, remoteUrl,
      createdAt: `2026-12-12T00:0${r}:00Z`, updatedAt: `2026-12-12T01:0${r}:00Z`,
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
  assert.equal(ringView.rings.archived.length, 2);
  const pickedActive = selectRing(ringView, ringView.rings.items[0].taskId);
  const activeNode0 = pickedActive.selected.nodes[0];
  const nodeDetail = buildNodeDetailView(activeNode0);
  assert.equal(nodeDetail.contract.length, 4, '在途环节点点击仍可查看完整契约四段');
  assert.equal(nodeDetail.contract.find(row => row.key === 'input')?.value, nodes[0].contract.input, '在途环节点 input 契约不得被截断');
  assert.equal(nodeDetail.contract.find(row => row.key === 'output')?.value, nodes[0].contract.output, '在途环节点 output 契约不得被截断');
  assert.equal(nodeDetail.contract.find(row => row.key === 'error_behavior')?.value, nodes[0].contract.error_behavior, '在途环节点 error_behavior 契约不得被截断');
  assert.equal(nodeDetail.contract.find(row => row.key === 'acceptance_example')?.value, nodes[0].contract.acceptance_example, '在途环节点 acceptance_example 契约不得被截断');
  assert.deepEqual(activeNode0.contract.files, nodes[0].contract.files, '节点 contract.files 不得丢失');
  assert.equal(nodeDetail.summary, `产出契约：${nodes[0].contract.output}`, '节点 summary 不得被截断');

  const pickedArchived = selectRing(ringView, ringView.rings.archived[0].taskId);
  const archivedNode0 = pickedArchived.selected.nodes[0];
  const archivedNodeDetail = buildNodeDetailView(archivedNode0);
  assert.equal(archivedNodeDetail.contract.length, 4, '已归档环节点点击仍完整保留契约四段');
  assert.equal(archivedNodeDetail.contract.find(row => row.key === 'output')?.value, nodes[0].contract.output, '已归档环节点契约同样不得截断到 72 字');
  assert.deepEqual(archivedNode0.contract.files, nodes[0].contract.files, '已归档环节点 contract.files 不得丢失');
  assert.ok(archivedNodeDetail.evidence.length > 0, '已归档环节点点击仍保留证据列');
  assert.ok(slimRuns.every(item => snapshotIntact(item.authorizationSnapshot)), '精简列表不得破坏任何 run 的授权快照 digest 完整性');

  // 直接调用 slimDagRing（500 字契约，含在途与已完结两种参数）均不得截断契约或丢弃 files
  const longText = '契'.repeat(500);
  const sampleRing = {
    runId: 'dagrun-sample', project: '/work/p', planId: 'plan-s', status: 'running', createdAt: '2026-12-12T00:00:00Z',
    ring: { segments: 1, percent: 50, gradient: 'conic-gradient(#000 0% 100%)' },
    waves: [{ wave: 1, nodes: [{ id: 'n1', title: 'N1', statusKind: 'active' }] }],
    nodes: [{
      id: 'n1', title: 'N1', wave: 1, state: 'dev', statusLabel: '开发中', statusKind: 'active',
      agent: 'codex', model: 'gpt-5.4', usageText: '费用 $0.01', summary: longText,
      contract: { input: longText, output: longText, error_behavior: longText, acceptance_example: longText, files: ['src/a.mjs'] },
      evidence: [{ kind: 'branch', label: '分支', value: 'feat/n1' }],
    }],
    summary: { totalWaves: 1, currentWave: 1, nodeCount: 1, doneCount: 0, slotsUsed: 1, quarantined: [], usageText: '费用 $0.01' },
    empty: false, emptyReason: null,
  };
  const slimActive = slimDagRing(sampleRing, { superseded: false });
  assert.equal(slimActive.nodes[0].contract.input.length, 500);
  assert.equal(slimActive.nodes[0].contract.output.length, 500);
  assert.equal(slimActive.nodes[0].contract.error_behavior.length, 500);
  assert.equal(slimActive.nodes[0].contract.acceptance_example.length, 500);
  assert.deepEqual(slimActive.nodes[0].contract.files, ['src/a.mjs']);
  assert.equal(slimActive.nodes[0].summary.length, 500);
  const slimSuperseded = slimDagRing(sampleRing, { superseded: true });
  assert.equal(slimSuperseded.nodes[0].contract, undefined);
  assert.deepEqual(slimSuperseded.waves, []);
  assert.equal(slimSuperseded.nodes[0].summary.length, 500);

  // Mac 桌面端从根 run.prs 派生节点完成与整链完成通知事件保持逐字兼容
  const desktopEvents = deriveNodeEventsFromDagRuns({ runs: slimRuns });
  assert.ok(desktopEvents.some(ev => ev.type === 'dag.node.advance' && ev.detail?.commit === 'c'.repeat(40)));
  assert.ok(desktopEvents.some(ev => ev.type === 'dag.chain.complete' && ev.completedAt === '2026-12-12T01:30:00Z'));

  // 详情接口数据仍完整保留完整节点契约
  const fullDetail = snap.get('dagrun-slim-0');
  assert.equal(fullDetail.run.nodes.length, 20);
  assert.equal(fullDetail.run.nodes[0].contract.output.length, 420);

  // 新增同 (project, planId) 更新运行后，perRootCache 自动将旧最新归档环降级为 superseded 并为新环保留完整契约
  const nextGrant = buildGrantRecord({
    project: '/work/proj-1',
    remoteUrl: 'https://github.com/example/proj-1.git',
    planDigest: 'f'.repeat(64),
    confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  writeFileSync(path.join(dagDir, 'dagrun-slim-10.json'), JSON.stringify({
    schema: 2, runId: 'dagrun-slim-10', project: '/work/proj-1', planId: 'plan-1', planDigest: 'f'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1,
    status: 'done', outcome: 'done', prs: [], nodes, publish: { nodes: {} },
    remoteUrl: 'https://github.com/example/proj-1.git',
    createdAt: '2026-12-12T00:59:00Z', updatedAt: '2026-12-12T01:59:00Z', finishedAt: '2026-12-12T01:59:00Z',
    authorizationSnapshot: nextGrant,
  }));
  const nextSnap = await service.readSnapshot();
  const nextSlim = nextSnap.listSlim();
  assert.equal(nextSlim.find(r => r.runId === 'dagrun-slim-7').mobileSummary.ring.nodes[0].contract, undefined);
  assert.equal(nextSlim.find(r => r.runId === 'dagrun-slim-10').mobileSummary.ring.nodes[0].contract.output, nodes[0].contract.output);

  // 冷启动跨越 setImmediate 分片让步时，多个并发 readSnapshot() 调用必须合并同一次投影构建
  const coldService = createDagService({ root: base, store });
  const [c1, c2, c3] = await Promise.all([
    coldService.readSnapshot(),
    coldService.readSnapshot(),
    coldService.readSnapshot(),
  ]);
  assert.equal(c1, c2, '并发 readSnapshot 跨越分片让步仍共享同一快照视图实例');
  assert.equal(c2, c3);
});

test('#935 同步建链失败不误发后台唤醒，仅 HTTP 202 后台异步 createNow 失败（stage==="failed"）才幂等投递一次 scheduling.message', async t => {
  const base = makeFixtureDir(t, 'dag-202-fail-unit');
  const project = path.join(base, 'repo');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  const planId = '2026-12-12-unit-plan';
  writeFileSync(path.join(project, 'docs', 'dag-plans', `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title: '单元测试计划',
    status: 'confirmed',
    nodes: [{
      id: 'only-node',
      title: '单节点',
      depends_on: [],
      contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/x.mjs'] },
    }],
  }));
  const sessionId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  mkdirSync(path.join(base, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(base, 'console-sessions', `${sessionId}.json`), JSON.stringify({
    id: sessionId, kind: 'scheduling', project, endStatus: 'active',
    createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:01:00Z', messages: [],
  }));
  writeFileSync(path.join(base, 'console-sessions', `${sessionId}.hub.json`), JSON.stringify({
    sessionId, subject: `scheduling:${sessionId}`, turn: 1, lastEventId: 100,
  }));

  const { createDagBounded } = await import('../src/dag-service.mjs');
  const { loadNativePlan } = await import('../src/dag-plan.mjs');
  const { createPlanDigest } = await import('../src/vibe-plan.mjs');
  const loaded = loadNativePlan({ projectRoot: project, planId });
  const planDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });

  const wakes = [];
  const store = createRunStore({ directory: path.join(base, 'dag-runs') });
  const dagService = createDagService({
    root: base,
    store,
    postSchedulingEvent: async event => { wakes.push(event); return { event: 1 }; },
  });

  // 同步摘要错误（未进入 202）：直接抛给调用方，不发后台唤醒
  await assert.rejects(
    () => createDagBounded({ root: base, dagService, dagCreateWaitMs: 50 }, { planId, planDigest: 'bad', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] }, project),
    /PLAN_DIGEST_MISMATCH/,
  );
  assert.equal(wakes.length, 0);

  // 进入 202 后台路径后 createRun 失败落 stage='failed'：必须触发一次幂等唤醒
  const delayedStore = {
    ...store,
    directory: store.directory,
    listRuns: () => store.listRuns(),
    createRun: () => { throw new Error('store write failed after 202'); },
  };
  const asyncService = createDagService({
    root: base,
    store: delayedStore,
    postSchedulingEvent: async event => { wakes.push(event); return { event: 2 }; },
  });
  const res202 = await createDagBounded(
    { root: base, dagService: asyncService, dagCreateWaitMs: 0 },
    { planId, planDigest, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] },
    project,
  );
  assert.equal(res202.status, 202);
  const deadline = Date.now() + 2000;
  while (asyncService.creationOf(project)?.stage !== 'failed' || wakes.length < 1) {
    if (Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(asyncService.creationOf(project)?.stage, 'failed');
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].type, 'scheduling.message');
  assert.equal(wakes[0].subject, `scheduling:${sessionId}`);
});
