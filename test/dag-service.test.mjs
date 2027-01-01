import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRunStore, buildGrantRecord, snapshotIntact, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createDagService, createDagBounded, slimDagRing, CREATION_AUDIT_FILE, CREATION_AUDIT_MAX_RESULTS, CREATION_RESULT_TTL_MS } from '../src/dag-service.mjs';
import { loadNativePlan } from '../src/dag-plan.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { loadDesignManifest } from '../src/design-baseline.mjs';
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
  assert.equal(nodeDetail.usage.input, 200, '节点结构化用量经过完整投影保留');
  assert.equal(pickedActive.selected.summary.usage.input, 4000, '任务环结构化用量经过完整投影保留');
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
      agent: 'codex', model: 'gpt-5.4', usageText: '费用 $0.01', usage: { cost: 0.01, input: 30, output: 10, tokens: 40 }, summary: longText,
      contract: { input: longText, output: longText, error_behavior: longText, acceptance_example: longText, files: ['src/a.mjs'] },
      evidence: [{ kind: 'branch', label: '分支', value: 'feat/n1' }],
    }],
    summary: { totalWaves: 1, currentWave: 1, nodeCount: 1, doneCount: 0, slotsUsed: 1, quarantined: [], usageText: '费用 $0.01', usage: { cost: 0.01, input: 30, output: 10, tokens: 40 } },
    empty: false, emptyReason: null,
  };
  const slimActive = slimDagRing(sampleRing, { superseded: false });
  assert.deepEqual(slimActive.nodes[0].usage, sampleRing.nodes[0].usage);
  assert.deepEqual(slimActive.summary.usage, sampleRing.summary.usage);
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

function makeNativePlanProject(base, planId = '2026-12-15-audit-plan', { projectName = 'repo' } = {}) {
  const project = path.join(base, projectName);
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'dag-plans', `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title: `测试计划 ${planId}`,
    status: 'confirmed',
    nodes: [{
      id: 'only-node',
      title: '单节点',
      depends_on: [],
      contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/x.mjs'] },
    }],
  }));
  const loaded = loadNativePlan({ projectRoot: project, planId });
  const planDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  return {
    project,
    planId,
    planDigest,
    payload: extra => ({
      planId,
      planDigest,
      confirm: true,
      confirmedActionIds: [...ALLOWED_ACTIONS],
      ...extra,
    }),
  };
}

test('#769 失败创建在 TTL 过后 creations[] 仍从审计返回原因，不重复唤醒；成功后最新终态覆盖同计划旧失败且有条数上限', async t => {
  const base = makeFixtureDir(t, 'dag-audit-ttl');
  const { project, planId, payload } = makeNativePlanProject(base, '2026-12-15-ttl-plan');
  const sessionId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  mkdirSync(path.join(base, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(base, 'console-sessions', `${sessionId}.json`), JSON.stringify({
    id: sessionId, kind: 'scheduling', project, endStatus: 'active',
    createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:01:00Z', messages: [],
  }));
  writeFileSync(path.join(base, 'console-sessions', `${sessionId}.hub.json`), JSON.stringify({
    sessionId, subject: `scheduling:${sessionId}`, turn: 1, lastEventId: 200,
  }));

  let clock = Date.parse('2026-12-15T08:00:00Z');
  let shouldFail = true;
  const wakes = [];
  const logs = [];
  const store = createRunStore({ directory: path.join(base, 'dag-runs') });
  const wrappedStore = {
    ...store,
    directory: store.directory,
    listRuns: () => store.listRuns(),
    readRuns: () => store.readRuns(),
    getRun: id => store.getRun(id),
    updateRun: (id, patch) => store.updateRun(id, patch),
    createRun: input => {
      if (shouldFail) throw new Error('镜像同步超时：无法连接远端');
      return store.createRun(input);
    },
  };
  const service = createDagService({
    root: base,
    store: wrappedStore,
    now: () => clock,
    log: msg => logs.push(String(msg)),
    postSchedulingEvent: async event => { wakes.push(event); return { event: 1 }; },
  });

  // 走 202 后台失败路径：记审计、触发一次唤醒
  const res202 = await createDagBounded({ root: base, dagService: service, dagCreateWaitMs: 0 }, payload(), project);
  assert.equal(res202.status, 202);
  const deadline = Date.now() + 2000;
  while (service.creationOf(project)?.stage !== 'failed' || wakes.length < 1) {
    if (Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(wakes.length, 1);
  assert.ok(logs.some(line => line.includes('镜像同步超时')), '创建失败应写脱敏日志');

  const auditPath = path.join(base, CREATION_AUDIT_FILE);
  assert.equal(existsSync(auditPath), true, '应在 AGENT_AUTOLOOP_HOME 下落盘创建审计');
  const auditLinesAfterFail = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(auditLinesAfterFail.some(r => r.event === 'started' && r.planId === planId));
  assert.ok(auditLinesAfterFail.some(r => r.event === 'finished' && r.stage === 'failed' && r.error.includes('镜像同步超时')));

  // 越过 CREATION_RESULT_TTL_MS（10 分钟）后，creations[] 仍能从审计读到该失败及原因，且不重复发唤醒
  clock += CREATION_RESULT_TTL_MS + 5 * 60 * 1000;
  const afterTtl = service.creations();
  assert.equal(afterTtl.length, 1);
  assert.equal(afterTtl[0].stage, 'failed');
  assert.equal(afterTtl[0].planId, planId);
  assert.match(afterTtl[0].error, /镜像同步超时/);
  assert.match(afterTtl[0].text, /创建失败：.*镜像同步超时/);
  assert.equal(service.creationOf(project)?.stage, 'failed');
  assert.equal(wakes.length, 1, 'TTL 后查询审计不得重复发唤醒');

  // 修复后重新提交同一计划成功：creations[] 反映最新成功终态，而审计仍保留追加历史
  shouldFail = false;
  clock += 10_000;
  const createdRun = await service.create(payload(), project);
  assert.ok(createdRun.runId);
  clock += CREATION_RESULT_TTL_MS + 60_000;
  const afterRetrySuccess = service.creations();
  assert.equal(afterRetrySuccess.length, 1);
  assert.equal(afterRetrySuccess[0].stage, 'created');
  assert.equal(afterRetrySuccess[0].runId, createdRun.runId);
  assert.match(afterRetrySuccess[0].text, /已创建 /);
  const auditLinesAfterSuccess = readFileSync(auditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(auditLinesAfterSuccess.length > auditLinesAfterFail.length, '审计文件为追加式，保留失败与成功两条记录');
  assert.ok(auditLinesAfterSuccess.some(r => r.event === 'finished' && r.stage === 'failed'));
  assert.ok(auditLinesAfterSuccess.some(r => r.event === 'finished' && r.stage === 'created' && r.runId === createdRun.runId));

  // 条数上限校验：超过 CREATION_AUDIT_MAX_RESULTS 个不同计划终态时，creations[] 按上限裁剪并最新在前
  const capBase = makeFixtureDir(t, 'dag-audit-cap');
  const capStore = createRunStore({ directory: path.join(capBase, 'dag-runs') });
  let capClock = Date.parse('2026-12-15T09:00:00Z');
  const capService = createDagService({
    root: capBase,
    store: {
      ...capStore,
      directory: capStore.directory,
      listRuns: () => capStore.listRuns(),
      readRuns: () => capStore.readRuns(),
      createRun: () => { throw new Error('统一模拟失败'); },
    },
    now: () => capClock,
    log() {},
  });
  const totalPlans = CREATION_AUDIT_MAX_RESULTS + 5;
  for (let i = 1; i <= totalPlans; i += 1) {
    capClock += 1000;
    const pid = `2026-12-15-cap-${String(i).padStart(2, '0')}`;
    const p = makeNativePlanProject(capBase, pid, { projectName: `repo-${i}` });
    await assert.rejects(() => capService.create(p.payload(), p.project), /统一模拟失败/);
  }
  capClock += CREATION_RESULT_TTL_MS + 60_000;
  const capped = capService.creations();
  assert.equal(capped.length, CREATION_AUDIT_MAX_RESULTS, `creations[] 应受上限 ${CREATION_AUDIT_MAX_RESULTS} 约束`);
  assert.equal(capped[0].planId, `2026-12-15-cap-${String(totalPlans).padStart(2, '0')}`, '最新终态应排在最前');
});

test('#769 模拟控制台重启：在途创建标记为「已中断」并保留原因，不当成功也不静默丢弃，重提不受阻塞', async t => {
  const base = makeFixtureDir(t, 'dag-restart-origin');
  const { project, planId, payload } = makeNativePlanProject(base, '2026-12-15-inflight-plan');
  let clock = Date.parse('2026-12-15T10:00:00Z');

  let releaseCreate;
  const gate = new Promise(resolve => { releaseCreate = resolve; });
  t.after(() => releaseCreate?.());

  const store1 = createRunStore({ directory: path.join(base, 'dag-runs') });
  const slowStore = {
    ...store1,
    directory: store1.directory,
    listRuns: () => store1.listRuns(),
    readRuns: () => store1.readRuns(),
    createRun: input => store1.createRun(input),
  };
  // 借助真实原生设计基线计划让 createNow 在 design-preflight 的 resolveDesignCommit 挂起
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const uiPlanId = 'console-hub-native-and-card-routing';
  const uiPlan = JSON.parse(readFileSync(path.join(repoRoot, 'docs', 'dag-plans', `${uiPlanId}.json`), 'utf8'));
  for (const node of uiPlan.nodes.filter(item => item.contract?.design)) {
    delete node.contract.design.states;
    delete node.contract.design.viewports;
    delete node.contract.design.interactions;
  }
  writeFileSync(path.join(project, 'docs', 'dag-plans', `${uiPlanId}.json`), JSON.stringify(uiPlan));
  cpSync(path.join(repoRoot, 'docs', 'design', '2026-11-16-parallel-dag'), path.join(project, 'docs', 'design', '2026-11-16-parallel-dag'), { recursive: true });
  cpSync(path.join(repoRoot, 'docs', 'prd', uiPlanId), path.join(project, 'docs', 'prd', uiPlanId), { recursive: true });
  const manifestPath = uiPlan.design.manifestPath;
  const manifest = JSON.parse(readFileSync(path.join(project, manifestPath), 'utf8'));
  manifest.fallbackVerifierPath = 'docs/design/2026-11-16-parallel-dag/render.mjs';
  writeFileSync(path.join(project, manifestPath), JSON.stringify(manifest));
  const designDigest = loadDesignManifest({ projectRoot: project, manifestPath }).designDigest;
  writeFileSync(path.join(project, uiPlan.design.approvalPath), JSON.stringify({ schema: 1, designDigest, confirmedAt: '2026-12-15T00:00:00.000Z' }));
  const loadedUi = loadNativePlan({ projectRoot: project, planId: uiPlanId });
  const uiDigest = createPlanDigest({ ...loadedUi, authorizationSnapshot: null });
  const uiPayload = { planId: uiPlanId, planDigest: uiDigest, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] };

  const service1 = createDagService({
    root: base,
    store: slowStore,
    now: () => clock,
    log() {},
    resolveDesignCommit: async () => { await gate; return 'a'.repeat(40); },
    smokeApprovedDesign: async () => ({ ok: true, status: 'pass', evidence: { collector: 'approved-sample' } }),
    verifyDesign: async () => ({ ok: true, status: 'pass', evidence: { collector: 'fallback' } }),
  });

  // 启动 202 后台创建，挂起在 design-preflight
  const res202 = await createDagBounded({ root: base, dagService: service1, dagCreateWaitMs: 10 }, uiPayload, project);
  assert.equal(res202.status, 202);
  const auditOrigin = path.join(base, CREATION_AUDIT_FILE);
  assert.equal(existsSync(auditOrigin), true, '在途创建进入 createNow 时即应写 started 审计');

  // 同进程另一个 createDagService 实例共享在途表，不得误把当前活跃创建标成已中断
  const siblingService = createDagService({ root: base, store: slowStore, now: () => clock, log() {} });
  const siblingCreations = siblingService.creations();
  assert.equal(siblingCreations.length, 1);
  assert.equal(siblingCreations[0].finishedAt, null);
  assert.equal(siblingCreations[0].interrupted, undefined);

  // 模拟控制台重启：把审计文件拷入全新运行目录（等价于新进程无内存 SHARED_CREATIONS）
  const restartedRoot = makeFixtureDir(t, 'dag-restart-newproc');
  copyFileSync(auditOrigin, path.join(restartedRoot, CREATION_AUDIT_FILE));
  const restartedStore = createRunStore({ directory: path.join(restartedRoot, 'dag-runs') });
  const wakesAfterRestart = [];
  const restartedLogs = [];
  clock += 30_000;
  const restartedService = createDagService({
    root: restartedRoot,
    store: restartedStore,
    now: () => clock,
    log: msg => restartedLogs.push(String(msg)),
    postSchedulingEvent: async event => { wakesAfterRestart.push(event); return { event: 1 }; },
    resolveDesignCommit: async () => 'a'.repeat(40),
    smokeApprovedDesign: async () => ({ ok: true, status: 'pass', evidence: { collector: 'approved-sample' } }),
  });

  const listAfterRestart = restartedService.creations();
  assert.equal(listAfterRestart.length, 1);
  assert.equal(listAfterRestart[0].planId, uiPlanId);
  assert.equal(listAfterRestart[0].stage, 'failed', '已中断不当成功，且兼容现有界面错误横幅');
  assert.equal(listAfterRestart[0].interrupted, true);
  assert.equal(listAfterRestart[0].runId, null);
  assert.ok(listAfterRestart[0].finishedAt, '已中断应带终态时间戳，不再阻塞后续重提');
  assert.match(listAfterRestart[0].text, /已中断/);
  assert.match(listAfterRestart[0].error, /控制台重启.*已中断/);
  assert.equal(restartedService.creationOf(project)?.interrupted, true);
  assert.equal(wakesAfterRestart.length, 0, '重启恢复已中断不得重复/误发后台唤醒');

  // 再次重启读取：幂等，不重复追加 interrupted 行
  const auditCountAfterFirstRestart = readFileSync(path.join(restartedRoot, CREATION_AUDIT_FILE), 'utf8').trim().split('\n').length;
  const restartedAgainRoot = makeFixtureDir(t, 'dag-restart-again');
  copyFileSync(path.join(restartedRoot, CREATION_AUDIT_FILE), path.join(restartedAgainRoot, CREATION_AUDIT_FILE));
  const thirdService = createDagService({
    root: restartedAgainRoot,
    store: createRunStore({ directory: path.join(restartedAgainRoot, 'dag-runs') }),
    now: () => clock + 60_000,
    log() {},
  });
  assert.equal(thirdService.creations()[0].interrupted, true);
  const auditCountAfterSecondRestart = readFileSync(path.join(restartedAgainRoot, CREATION_AUDIT_FILE), 'utf8').trim().split('\n').length;
  assert.equal(auditCountAfterSecondRestart, auditCountAfterFirstRestart, '已标记中断的记录不得在后续重启重复追加');

  // 重启后允许重新提交同一计划并正常成功
  const retryRun = await restartedService.create(payload(), project);
  assert.ok(retryRun.runId);
  assert.equal(restartedService.creationOf(project)?.stage, 'created');

  // 释放原 gate 让 service1 干净收尾
  releaseCreate();
  await new Promise(resolve => setTimeout(resolve, 20));
});

test('#769 审计与日志严格去敏（不含凭据、remote 令牌或完整命令），且审计写入失败不影响创建本身', async t => {
  const base = makeFixtureDir(t, 'dag-audit-redact');
  const { project, payload } = makeNativePlanProject(base, '2026-12-15-redact-plan');
  const logs = [];
  const store = createRunStore({ directory: path.join(base, 'dag-runs') });
  const secretTokens = [
    'ghp_SecretToken1234567890',
    'basic_secret_header_val',
    'querySecret99',
    'eyJhbGciOiJIUzI1NiJ9',
    'sigSecretValue',
    'sk-projSecretKey1234567890abcdef',
    'mySecretApiKey',
    'remote_pass_xyz',
    'git -c http.extraheader',
  ];
  const failingService = createDagService({
    root: base,
    store: {
      ...store,
      directory: store.directory,
      listRuns: () => store.listRuns(),
      readRuns: () => store.readRuns(),
      createRun: () => {
        throw new Error(
          'Command failed: git -c http.extraheader=AUTHORIZATION:basic_secret_header_val clone https://x-access-token:ghp_SecretToken1234567890@github.com/org/private.git?token=querySecret99\n'
          + 'fatal: auth failed for https://bot:remote_pass_xyz@github.com/org/private.git Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sigSecretValue sk-projSecretKey1234567890abcdef api_key=mySecretApiKey',
        );
      },
    },
    log: msg => logs.push(String(msg)),
  });

  await assert.rejects(
    () => failingService.create(payload(), project),
    /fatal: auth failed/,
  );

  const rawAudit = readFileSync(path.join(base, CREATION_AUDIT_FILE), 'utf8');
  const creations = failingService.creations();
  const joinedLogs = logs.join('\n');
  for (const secret of secretTokens) {
    assert.equal(rawAudit.includes(secret), false, `审计文件不得包含敏感内容：${secret}`);
    assert.equal(JSON.stringify(creations).includes(secret), false, `creations[] 不得包含敏感内容：${secret}`);
    assert.equal(joinedLogs.includes(secret), false, `日志不得包含敏感内容：${secret}`);
  }
  assert.match(creations[0].error, /fatal: auth failed/, '去敏后仍保留可读故障根因');

  // 审计写入失败（路径被目录占用触发 EISDIR）：不影响创建本身，只记日志
  const brokenBase = makeFixtureDir(t, 'dag-audit-unwritable');
  const brokenPlan = makeNativePlanProject(brokenBase, '2026-12-15-unwritable-plan');
  mkdirSync(path.join(brokenBase, CREATION_AUDIT_FILE), { recursive: true });
  const brokenLogs = [];
  const brokenStore = createRunStore({ directory: path.join(brokenBase, 'dag-runs') });
  const brokenService = createDagService({
    root: brokenBase,
    store: brokenStore,
    log: msg => brokenLogs.push(String(msg)),
  });
  const okRun = await brokenService.create(brokenPlan.payload(), brokenPlan.project);
  assert.ok(okRun.runId, '审计写入失败不得阻塞 DAG 创建成功');
  assert.ok(brokenLogs.some(line => line.includes('审计')), '审计写入失败应记日志');
});

test('#769 成功路径与 409/202 行为不回归：同计划复用、异计划 409、活跃 run 409 不污染审计', async t => {
  const base = makeFixtureDir(t, 'dag-audit-compat');
  const p1 = makeNativePlanProject(base, '2026-12-15-compat-a');
  const p2 = makeNativePlanProject(base, '2026-12-15-compat-b');
  const store = createRunStore({ directory: path.join(base, 'dag-runs') });
  const service = createDagService({ root: base, store, log() {} });

  // 成功创建
  const created = await service.create(p1.payload(), p1.project);
  assert.ok(created.runId);
  const auditPath = path.join(base, CREATION_AUDIT_FILE);
  const linesAfterCreate = readFileSync(auditPath, 'utf8').trim().split('\n');
  assert.equal(linesAfterCreate.length, 2, '一次成功创建应写入 started + finished 共 2 条审计');

  // 已有活跃 run 时提交返回 409 CONFLICT，且不写多余审计
  await assert.rejects(
    () => service.create(p2.payload(), p1.project),
    err => err.status === 409 && err.code === 'CONFLICT',
  );
  const linesAfter409 = readFileSync(auditPath, 'utf8').trim().split('\n');
  assert.equal(linesAfter409.length, 2, '409 CONFLICT 不应写入多余审计或污染已有结果');
  assert.equal(service.creations()[0].stage, 'created');

  // 在途 202 同计划复用 + 异计划 409 CREATE_IN_PROGRESS：不重复写 started 审计
  const slowBase = makeFixtureDir(t, 'dag-audit-202-reuse');
  const slowProj = path.join(slowBase, 'repo');
  mkdirSync(path.join(slowProj, '.git'), { recursive: true });
  mkdirSync(path.join(slowProj, 'docs', 'dag-plans'), { recursive: true });
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const uiPlanId = 'console-hub-native-and-card-routing';
  const uiPlan = JSON.parse(readFileSync(path.join(repoRoot, 'docs', 'dag-plans', `${uiPlanId}.json`), 'utf8'));
  for (const node of uiPlan.nodes.filter(item => item.contract?.design)) {
    delete node.contract.design.states;
    delete node.contract.design.viewports;
    delete node.contract.design.interactions;
  }
  writeFileSync(path.join(slowProj, 'docs', 'dag-plans', `${uiPlanId}.json`), JSON.stringify(uiPlan));
  cpSync(path.join(repoRoot, 'docs', 'design', '2026-11-16-parallel-dag'), path.join(slowProj, 'docs', 'design', '2026-11-16-parallel-dag'), { recursive: true });
  cpSync(path.join(repoRoot, 'docs', 'prd', uiPlanId), path.join(slowProj, 'docs', 'prd', uiPlanId), { recursive: true });
  const manifestPath = uiPlan.design.manifestPath;
  const manifest = JSON.parse(readFileSync(path.join(slowProj, manifestPath), 'utf8'));
  manifest.fallbackVerifierPath = 'docs/design/2026-11-16-parallel-dag/render.mjs';
  writeFileSync(path.join(slowProj, manifestPath), JSON.stringify(manifest));
  const designDigest = loadDesignManifest({ projectRoot: slowProj, manifestPath }).designDigest;
  writeFileSync(path.join(slowProj, uiPlan.design.approvalPath), JSON.stringify({ schema: 1, designDigest, confirmedAt: '2026-12-15T00:00:00.000Z' }));
  const loadedUi = loadNativePlan({ projectRoot: slowProj, planId: uiPlanId });
  const uiDigest = createPlanDigest({ ...loadedUi, authorizationSnapshot: null });
  const uiPayload = { planId: uiPlanId, planDigest: uiDigest, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] };
  const otherPlan = makeNativePlanProject(slowBase, '2026-12-15-other-plan', { projectName: 'repo' });

  let release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release?.());
  const slowStore = createRunStore({ directory: path.join(slowBase, 'dag-runs') });
  const slowService = createDagService({
    root: slowBase,
    store: slowStore,
    log() {},
    resolveDesignCommit: async () => { await gate; return 'a'.repeat(40); },
    smokeApprovedDesign: async () => ({ ok: true, status: 'pass', evidence: { collector: 'approved-sample' } }),
    verifyDesign: async () => ({ ok: true, status: 'pass', evidence: { collector: 'fallback' } }),
  });

  const first202 = await createDagBounded({ root: slowBase, dagService: slowService, dagCreateWaitMs: 10 }, uiPayload, slowProj);
  assert.equal(first202.status, 202);
  const second202 = await createDagBounded({ root: slowBase, dagService: slowService, dagCreateWaitMs: 10 }, uiPayload, slowProj);
  assert.equal(second202.status, 202, '同计划重提继续返回 202 复用在途任务');
  await assert.rejects(
    () => slowService.create(otherPlan.payload(), slowProj),
    err => err.status === 409 && err.code === 'CREATE_IN_PROGRESS',
  );
  const slowAuditPath = path.join(slowBase, CREATION_AUDIT_FILE);
  const inflightLines = readFileSync(slowAuditPath, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(inflightLines.filter(r => r.event === 'started').length, 1, '同计划复用与异计划 409 均不写重复 started 审计');

  release();
  const deadline = Date.now() + 5000;
  while (slowService.creationOf(slowProj)?.stage !== 'created') {
    if (Date.now() > deadline) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(slowService.creationOf(slowProj)?.stage, 'created');
});

test('#1381 & #1491 后台 202 建链失败唤醒：孤儿会话先补建活动态与旁车再投递、续跑跟链、跨项目拒投、错误保留脱敏子命令与退出码', async t => {
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const { HubSchedulingSessionAdapter } = await import('../src/hub-scheduling-session.mjs');
  const base = makeFixtureDir(t, 'dag-bg-fail-1381');
  const { project, payload } = makeNativePlanProject(base, '2026-12-30-bg-fail');
  const otherProj = path.join(base, 'other-repo');
  mkdirSync(otherProj, { recursive: true });
  const store = createRunStore({ directory: path.join(base, 'dag-runs') });

  // 1) 构造 #1381 孤儿调度会话：有主存档（endStatus=active），无 .hub.json，不在 manager.sessions
  const orphanId = 'ce000000-0000-4000-8000-000000001381';
  const sessDir = path.join(base, 'console-sessions');
  mkdirSync(sessDir, { recursive: true });
  writeFileSync(path.join(sessDir, `${orphanId}.json`), JSON.stringify({
    id: orphanId, kind: 'scheduling', project, agent: 'Hub 调度会话',
    prompt: '按已确认计划建链派发', messages: [],
    createdAt: '2026-12-30T01:00:00.000Z', updatedAt: '2026-12-30T01:00:00.000Z', closedAt: null, endStatus: 'active',
  }));
  const postedEvents = [];
  const hubClient = {
    async postEvent(_cfg, ev) { postedEvents.push(ev); return { event: 101 }; },
    async readEvent() { return { event: 101, runs: [] }; },
    async readState() {
      return {
        runs: [{ id: 82834, state: 'done', subject: `scheduling:${orphanId}`, agent: 'claude', summary: '已修好本地同步配置并成功建链' }],
      };
    },
    async cancelRun() { return { ok: true }; },
  };
  const manager = new SchedulingSessionManager({
    cwd: project,
    archiveRoot: base,
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', sourceKey: 's' }, hubClient }),
    reviewDispatch: false,
    optChain: false,
  });
  t.after(() => manager.dispose());
  assert.equal(manager.sessions.has(orphanId), false, '前提：孤儿会话不在活动列表');

  // 让后台 202 建链在 mirror/create 阶段抛出带 git 子命令、退出码与凭据的错误
  let releaseFail;
  const failGate = new Promise(resolve => { releaseFail = resolve; });
  // 先完成服务构造，再替换 readRuns。createDagService 会缓存构造时的读取函数；
  // 只有替换后才会走这个延迟读取桩，而不是在快机器上从目录缓存直接越过它。
  const origReadRuns = store.readRuns.bind(store);
  const slowStore = {
    ...store,
    directory: store.directory,
    listRuns: () => store.listRuns(),
    readRuns: () => origReadRuns(),
    createRun: () => {
      const err = new Error('Command failed: git -c http.extraheader=AUTHORIZATION:secret123 fetch https://u:ghp_SecretToken9999999@github.com/org/repo.git');
      err.code = 128;
      throw err;
    },
  };
  const bgService = createDagService({
    root: base,
    store: slowStore,
    schedulingSessions: manager,
    postSchedulingEvent: async ev => { postedEvents.push(ev); },
    log() {},
  });
  slowStore.readRuns = async () => { await failGate; return origReadRuns(); };
  const body = { ...payload(), authorizationBasis: { sessionId: orphanId } };
  const r202 = await createDagBounded({
    root: base, dagService: bgService, dagCreateWaitMs: 10,
    schedulingSessions: manager,
    postSchedulingEvent: async ev => { postedEvents.push(ev); },
  }, body, project);
  assert.equal(r202.status, 202);
  releaseFail();
  const deadline = Date.now() + 3000;
  while (postedEvents.length === 0 && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(postedEvents.length, 1, '孤儿补建后必须投递后台建链失败唤醒');
  assert.equal(postedEvents[0].subject, `scheduling:${orphanId}`);
  assert.equal(manager.sessions.has(orphanId), true, '#1381 唤醒前孤儿会话必须已进入活动列表');
  assert.equal(existsSync(path.join(sessDir, `${orphanId}.hub.json`)), true, '#1381 唤醒前必须补建 .hub.json 旁车');

  // 审计与创建错误必须保留脱敏后的 git 子命令与退出码，且绝不泄露凭据或 extraheader
  const failedJob = bgService.creationOf(project);
  assert.equal(failedJob.stage, 'failed');
  assert.match(failedJob.error, /git fetch/, '保留脱敏后的 git 子命令以便排障');
  assert.match(failedJob.error, /128/, '保留退出码');
  assert.ok(!failedJob.error.includes('extraheader') && !failedJob.error.includes('ghp_SecretToken'), '绝不泄露凭据');

  // 2) 续跑跟链 + 跨项目拒投：preferredSessionId 指向已关闭且续跑到 B 的旧会话 → 唤醒 B；指向他项目会话 → 拒投
  const contOld = 'ce111111-0000-4000-8000-000000001491';
  const contNew = 'ce222222-0000-4000-8000-000000001491';
  const foreignSid = 'ce333333-0000-4000-8000-000000001491';
  writeFileSync(path.join(sessDir, `${contOld}.json`), JSON.stringify({
    id: contOld, kind: 'scheduling', project, agent: 'Hub 调度会话', prompt: '旧', messages: [],
    createdAt: '2026-12-30T01:00:00.000Z', updatedAt: '2026-12-30T01:01:00.000Z', closedAt: '2026-12-30T01:01:00.000Z',
    endStatus: 'closed', continuedTo: contNew,
  }));
  writeFileSync(path.join(sessDir, `${contNew}.json`), JSON.stringify({
    id: contNew, kind: 'scheduling', project, agent: 'Hub 调度会话', prompt: '新', messages: [],
    createdAt: '2026-12-30T01:02:00.000Z', updatedAt: '2026-12-30T01:02:00.000Z', closedAt: null,
    endStatus: 'active', continuedFrom: contOld,
  }));
  writeFileSync(path.join(sessDir, `${foreignSid}.json`), JSON.stringify({
    id: foreignSid, kind: 'scheduling', project: otherProj, agent: 'Hub 调度会话', prompt: '他项目', messages: [],
    createdAt: '2026-12-30T01:02:00.000Z', updatedAt: '2026-12-30T01:02:00.000Z', closedAt: null, endStatus: 'active',
  }));

  const contEvents = [];
  let releaseCont;
  const contGate = new Promise(resolve => { releaseCont = resolve; });
  const contReadRuns = () => [];
  const contStore = {
    ...store, directory: path.join(base, 'dag-runs-cont'),
    listRuns: () => [], readRuns: contReadRuns,
    createRun: () => { throw new Error('mirror sync error'); },
  };
  const contService = createDagService({
    root: base, store: contStore, schedulingSessions: manager,
    postSchedulingEvent: async ev => { contEvents.push(ev); }, log() {},
  });
  // Keep construction synchronous, then gate the background 202 path.
  contStore.readRuns = async () => { await contGate; return []; };
  await createDagBounded({
    root: base, dagService: contService, dagCreateWaitMs: 10,
    schedulingSessions: manager, postSchedulingEvent: async ev => { contEvents.push(ev); },
  }, { ...payload(), authorizationBasis: { sessionId: contOld } }, project);
  releaseCont();
  const contDeadline = Date.now() + 3000;
  while (contEvents.length === 0 && Date.now() < contDeadline) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal(contEvents.length, 1);
  assert.equal(contEvents[0].subject, `scheduling:${contNew}`, 'preferredSessionId 已续跑时必须唤醒存活后继');
  assert.equal(JSON.parse(contEvents[0].detail).continuedFrom, contOld);

  // 跨项目 preferredSessionId → 绝不向他项目投递
  const crossEvents = [];
  let releaseCross;
  const crossGate = new Promise(resolve => { releaseCross = resolve; });
  const crossReadRuns = () => [];
  const crossStore = {
    ...store, directory: path.join(base, 'dag-runs-cross'),
    listRuns: () => [], readRuns: crossReadRuns,
    createRun: () => { throw new Error('mirror sync error'); },
  };
  const crossService = createDagService({
    root: base, store: crossStore, schedulingSessions: manager,
    postSchedulingEvent: async ev => { crossEvents.push(ev); }, log() {},
  });
  // Keep construction synchronous, then gate the background 202 path.
  crossStore.readRuns = async () => { await crossGate; return []; };
  await createDagBounded({
    root: base, dagService: crossService, dagCreateWaitMs: 10,
    schedulingSessions: manager, postSchedulingEvent: async ev => { crossEvents.push(ev); },
  }, { ...payload(), authorizationBasis: { sessionId: foreignSid } }, project);
  releaseCross();
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(crossEvents.length, 0, '跨项目 preferredSessionId 必须拒绝唤醒，不得跨项目投递');
});
