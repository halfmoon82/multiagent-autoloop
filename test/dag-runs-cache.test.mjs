// #509 /api/dag-runs 性能回归：活跃 root 的 Hub 增强按 run 摘要 TTL 缓存，列表响应裁剪大字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore, ALLOWED_ACTIONS } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { listen, close } from './helpers.mjs';
import { fakeHub, json } from './helpers.mjs';

const headers = { 'content-type': 'application/json', 'x-console-request': '1' };
const planNodes = [
  { id: 'a', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'x', files: ['src/a.mjs'] } },
  { id: 'b', depends_on: ['a'], contract: { input: 'i2', output: 'o2', error_behavior: 'e2', acceptance_example: 'x2', files: ['src/b.mjs'] } },
];

function setup() {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runs-cache-'));
  const projectsParent = mkdtempSync(path.join(tmpdir(), 'dag-runs-cache-proj-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const projects = [];
  for (const name of ['demo-a', 'demo-b']) {
    const project = path.join(projectsParent, name);
    const dir = path.join(project, '.vibe', 'plans', 'plan-one'); mkdirSync(dir, { recursive: true });
    mkdirSync(path.join(project, '.git'), { recursive: true });
    writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ plan_id: 'plan-one', decisions: [] }));
    writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(planNodes));
    writeFileSync(path.join(dir, 'product-spec.input.json'), JSON.stringify({ decisions: [] }));
    projects.push(project);
  }
  const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: 'plan-one', decisions: [] }, nodes: planNodes });
  const payload = project => JSON.stringify({ project, planId: 'plan-one', planDigest, confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true });
  return { root, projects, store, payload };
}

const allHubRuns = Array.from({ length: 259 }, (_, i) => ({
  id: i + 1,
  agent: `agent-${i + 1}`,
  usage: { input: 10, output: 2, cost: 0.01 },
  state: 'done',
}));

const listUrl = url => `${url}/api/dag-runs`;
const beforeCalls = hub => hub.requests.filter(item => item.url.startsWith('/v1/state?before=')).length;

test('#509 两个活跃 root：第二次列表请求在 TTL 内不再翻 Hub；updatedAt/状态变化立即失效；TTL 到期重取', async () => {
  const t = setup();
  const hub = await fakeHub((req, res) => {
    const before = new URL(req.url, 'http://x').searchParams.get('before');
    const pool = before == null ? allHubRuns : allHubRuns.filter(run => run.id < Number(before));
    const runs = pool.slice(-60).reverse();
    json(res, { runs, nextBefore: runs.length ? runs.at(-1).id : null });
  });
  const clock = { t: Date.now() };
  const dagService = createDagService({ root: t.root, store: t.store });
  const sessions = { async start() { return { id: 's' }; }, dispose() {} };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: t.root,
    rulesFile: path.join(t.root, 'rules.json'), projectRoots: [path.dirname(t.projects[0])],
    dagService, dagEnrichNow: () => clock.t, dagHubPageCacheMs: 0,
  }, sessions);
  const url = await listen(server);
  try {
    const roots = [];
    for (const project of t.projects) {
      const res = await fetch(listUrl(url).replace('/dag-runs', '/dag-runs'), { method: 'POST', headers, body: t.payload(project) });
      assert.equal(res.status, 201);
      roots.push(await res.json());
    }
    for (const [root, hubIds] of roots.map((root, i) => [root, i === 0 ? [77, 130] : [78, 131]])) {
      for (const [nodeId, hubRun] of [['a', hubIds[0]], ['b', hubIds[1]]]) {
        const node = t.store.createNodeRun(root.runId, { nodeId, role: 'dev' });
        t.store.updateRun(node.runId, { hub: { hubRun } });
      }
    }

    const { readRuns, listRuns } = t.store;
    let scans = 0;
    t.store.readRuns = () => { scans += 1; return readRuns(); };
    t.store.listRuns = () => assert.fail('GET must not rescan run files synchronously');
    const first = await (await fetch(listUrl(url))).json();
    assert.equal(first.runs.length, 2);
    assert.equal(scans, 1, 'list and both active-run details use the same directory scan');
    t.store.listRuns = listRuns;
    assert.ok(beforeCalls(hub) >= 2, '首次请求确实翻了 Hub 历史页');
    const afterFirst = beforeCalls(hub);

    const second = await (await fetch(listUrl(url))).json();
    assert.equal(beforeCalls(hub), afterFirst, 'TTL 内第二次请求 0 次新翻页');
    assert.equal(second.runs.find(run => run.runId === roots[0].runId).mobileSummary.ring.nodes.length, 2);
    assert.match(second.runs.find(run => run.runId === roots[0].runId).mobileSummary.ring.summary.usageText, /费用/);

    clock.t += 5_000;
    await (await fetch(listUrl(url))).json();
    assert.equal(beforeCalls(hub), afterFirst, 'TTL 内时钟前进仍命中');

    // 根摘要 updatedAt 变化（真实控制器只在 publish 有变化时写）→ 该 run 立即重新翻页
    await new Promise(resolve => setTimeout(resolve, 2));
    t.store.updateRun(roots[0].runId, { publish: { nodes: { a: { state: 'accepted' } } } });
    const afterUpdate = beforeCalls(hub);
    await (await fetch(listUrl(url))).json();
    assert.ok(beforeCalls(hub) > afterUpdate, 'updatedAt 变化后重新翻页');

    clock.t += 18_001;
    const beforeExpire = beforeCalls(hub);
    await (await fetch(listUrl(url))).json();
    assert.ok(beforeCalls(hub) > beforeExpire, 'TTL 到期后重新翻页');
  } finally {
    await close(server); await close(hub.server);
  }
});

test('#509 列表裁剪根 run 大字段，详情仍完整返回', async () => {
  const t = setup();
  const hub = await fakeHub((req, res) => json(res, { runs: [], nextBefore: null }));
  const dagService = createDagService({ root: t.root, store: t.store });
  const sessions = { async start() { return { id: 's' }; }, dispose() {} };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: t.root, rulesFile: path.join(t.root, 'rules.json'), projectRoots: [path.dirname(t.projects[0])], dagService }, sessions);
  const url = await listen(server);
  try {
    const created = await (await fetch(listUrl(url), { method: 'POST', headers, body: t.payload(t.projects[0]) })).json();
    const list = await (await fetch(listUrl(url))).json();
    const run = list.runs.find(item => item.runId === created.runId);
    assert.ok(run, '列表含新建 run');
    assert.equal(run.nodes, undefined, '顶层 nodes[].contract 等大字段不进列表');
    assert.ok(run.authorizationSnapshot, '授权快照仍保留（移动端摘要与既有契约在用）');
    assert.equal(run.designBaseline, undefined);
    assert.equal(run.publish, undefined);
    assert.ok(run.updatedAt, '保留缓存键需要的 updatedAt');
    assert.ok(run.mobileSummary?.ring?.nodes?.length, 'App 使用的 ring 投影保留');
    const detail = await (await fetch(`${url}/api/dag-runs/${created.runId}`)).json();
    assert.equal(detail.run.nodes.length, 2, '详情接口仍返回完整节点契约');
    assert.ok(detail.run.authorizationSnapshot, '详情接口仍返回授权快照');
  } finally {
    await close(server); await close(hub.server);
  }
});

test('#512 P1：同一 Hub run 被 done + claimed 节点共享时不得进终态长缓存；claimed 完成后取到最终 usage', async () => {
  const t = setup();
  const hubRun = { id: 500, agent: 'agent-x', state: 'running', usage: { input: 10, output: 0, cost: 0.1 } };
  const hub = await fakeHub((req, res) => json(res, { runs: [hubRun], nextBefore: null }));
  const dagService = createDagService({ root: t.root, store: t.store });
  const sessions = { async start() { return { id: 's' }; }, dispose() {} };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: t.root,
    rulesFile: path.join(t.root, 'rules.json'), projectRoots: [path.dirname(t.projects[0])],
    dagService, dagHubPageCacheMs: 0,
  }, sessions);
  const url = await listen(server);
  try {
    const root = await (await fetch(listUrl(url), { method: 'POST', headers, body: t.payload(t.projects[0]) })).json();

    // 先建 claimed 节点 b，再建 done 节点 a：listRuns 顺序让 a 最后处理，
    // 复现「后写覆盖」把共享 hubRun 误判为全终态。
    const b = t.store.claim(t.store.createNodeRun(root.runId, { nodeId: 'b', role: 'dev' }).runId, { slot: 2 });
    t.store.updateRun(b.runId, { hub: { hubRun: 500 } });
    let a = t.store.createNodeRun(root.runId, { nodeId: 'a', role: 'dev' });
    a = t.store.claim(a.runId, { slot: 1 });
    a = t.store.advance(a.runId, { advanceId: a.expectedAdvanceId, runId: a.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' }).run || t.store.getRun(a.runId);
    t.store.updateRun(a.runId, { hub: { hubRun: 500 } });

    const usageOf = async () => {
      const detail = await (await fetch(`${url}/api/dag-runs/${root.runId}`)).json();
      assert.equal(detail.nodeRuns.filter(run => run.sharedHubRunOf).length, 1);
      return Object.fromEntries(detail.nodeRuns.map(run => [run.nodeId, (run.usage ?? run.sharedUsage)?.input]));
    };
    assert.deepEqual(await usageOf(), { b: 10, a: 10 }, '首轮共享 hubRun 的中间用量');

    hubRun.usage = { input: 20, output: 0, cost: 0.2 };
    hubRun.state = 'done';
    t.store.advance(b.runId, { advanceId: b.expectedAdvanceId, runId: b.runId, nodeId: 'b', role: 'dev', generation: 1, attempt: 1, outcome: 'done' });

    assert.deepEqual(await usageOf(), { b: 20, a: 20 }, '共享 hubRun 全部终态后才可长缓存，且必须取到最终用量');
  } finally {
    await close(server); await close(hub.server);
  }
});
