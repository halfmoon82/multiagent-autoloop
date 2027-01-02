// #54 生产装配：Hub 适配（经 /v1/events，不起 ACP）、启动恢复、有界轮询、blocked 证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { createController } from '../src/dag-controller.mjs';
import { closeDagLocalReaders, createBlockedEvidence, createDagCardChannel, createHubAdapter, createDagRuntime, createVerifyTelemetryRecorder, dagEventType, defaultRunTests, deliverDagFinalReport, detectVerifyCommand, mergeHubCards, startDagControllers, wakeDagControllers, matchActivePatchWaits, MIN_POLL_MS, DEFAULT_IDLE_POLL_MS, ROOT_TICK_TIMEOUT_MS, authorizationSessionId, isSchedulingSessionLive } from '../src/dag-runtime.mjs';
import { closeAllSharedHubDbs, sharedHubDbStats } from '../src/hub-usage-db.mjs';
import { createDeliveryRecordStore, deliveryRecordFile } from '../src/dag-stall.mjs';
import { resolveVerifyBudget } from '../src/verify-budget.mjs';
import { designContractDigest } from '../src/design-baseline.mjs';
import { ensureMirror } from '../src/dag-mirror.mjs';
import { buildRules } from '../src/platform-models.mjs';
import { createCrossPlatformApproachChooser } from '../src/dag-approach.mjs';
import { resolveWorkerLaunch } from '../src/console-acp-worker.mjs';
import { dagPlatformEventType } from '../src/dag-routing.mjs';
import { makeRepo, sh } from './helpers-git.mjs';
import { createMemThrottle } from '../src/mem-throttle.mjs';
import { FakeHub, fakePublisher, fakeRt, fakeWip, mkNode, setup } from './dag-fakes.mjs';

const recorder = (responses = {}) => {
  const calls = [];
  const request = async (config, p, opts = {}) => {
    calls.push({ p, method: opts.method || 'GET', body: opts.body, auth: opts.auth });
    const r = responses[`${opts.method || 'GET'} ${p}`];
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r(opts) : r ?? {};
  };
  return { calls, request };
};
const run = { runId: 'r1', project: '/p/My Project', nodeId: 'n1', role: 'dev', generation: 1, attempt: 1 };

test('dagEventType：只含安全字符且不超过 64 字符', () => {
  assert.equal(dagEventType('/p/My Project', 'dev'), 'dag.my-project.dev');
  const long = dagEventType('/p/' + 'x'.repeat(200), 'review');
  assert.ok(long.length <= 64 && /^dag\.[a-z0-9-]+\.review$/.test(long));
});

test('hub.dispatch 走 POST /v1/events，事件 id 由 runId 决定（幂等）', async () => {
  const { calls, request } = recorder({ 'POST /v1/events': { event: 42, duplicate: false, routed: ['x'] } });
  const hub = createHubAdapter({ config: {}, request });
  const res = await hub.dispatch({ run, slot: 2, worktree: '/w', branch: 'b', expectedAdvanceId: 'e1', model: null, prompt: 'p' });
  assert.deepEqual(res, { hubRunId: 42 });
  assert.equal(calls[0].body.id, 'dag:r1');
  assert.equal(calls[0].body.type, 'dag.my-project.dev');
  assert.equal(JSON.parse(calls[0].body.detail).expectedAdvanceId, 'e1');
  await assert.rejects(() => createHubAdapter({ config: {}, request: recorder({ 'POST /v1/events': {} }).request }).dispatch({ run, slot: 1, worktree: '/w', branch: 'b', prompt: 'p' }), /未确认/);
});

test('hub.dispatch：Hub 路由按项目根匹配，worker 启动目录必须是控制器分配的槽位 worktree', async () => {
  const { calls, request } = recorder({ 'POST /v1/events': { event: 43, routed: ['dag worker'] } });
  const project = '/projects/reliability';
  const worktree = '/mirrors/reliability/.worktrees/dag-r1-slot-2';
  const hub = createHubAdapter({ config: {}, request, project });

  await hub.dispatch({ run: { ...run, project }, slot: 2, worktree, branch: 'fix/node', expectedAdvanceId: 'e2', prompt: 'p' });

  assert.equal(calls[0].body.type, 'dag.reliability.dev', '规则类型仍按登记项目根路由');
  const detail = JSON.parse(calls[0].body.detail);
  assert.equal(detail.project, project, '登记项目身份供 Hub 路由和 DAG 授权校验使用');
  assert.equal(detail.worktree, worktree, 'worker 启动目录由受信任的槽位 worktree 单独传递');
});

test('hub.dispatch：提示超 4000 字符不截断，全文落盘、事件正文只放读取路径', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-spill-'));
  const { calls, request } = recorder({ 'POST /v1/events': { event: 7 } });
  const hub = createHubAdapter({ config: { root }, request });
  const big = '节点契约'.repeat(2000);
  const res = await hub.dispatch({ run, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e1', prompt: big });
  assert.deepEqual(res, { hubRunId: 7 });
  const detail = JSON.parse(calls[0].body.detail);
  assert.ok(calls[0].body.detail.length <= 4000);
  const file = detail.prompt.slice(detail.prompt.lastIndexOf(root));
  assert.equal(readFileSync(file, 'utf8').trim(), big);
  assert.equal(detail.expectedAdvanceId, 'e1');
  rmSync(root, { recursive: true, force: true });
});

test('hub.getRun：无 run=queued，终态与回执映射；404=unknown；不可达抛错不改状态', async () => {
  const outcomes = [{ event: 1, runs: [] }, { event: 1, runs: [{ run: 3, state: 'done', events: [{ type: 'dag.x.advance', detail: '{"outcome":"done"}' }, { type: 'dag.x.advance', detail: 'not json' }] }] }];
  let i = 0;
  const { request } = recorder({ 'GET /v1/events/1': () => outcomes[i++] });
  const hub = createHubAdapter({ config: {}, request });
  assert.equal((await hub.getRun(1)).status, 'queued');
  const done = await hub.getRun(1);
  assert.equal(done.status, 'done');
  assert.deepEqual(done.receipts, [{ outcome: 'done' }, { malformed: true }]);
  const notFound = Object.assign(new Error('x'), { status: 404 });
  assert.equal((await createHubAdapter({ config: {}, request: recorder({ 'GET /v1/events/9': notFound }).request }).getRun(9)).status, 'unknown');
  await assert.rejects(() => createHubAdapter({ config: {}, request: recorder({ 'GET /v1/events/9': new Error('down') }).request }).getRun(9), /down/);
});

test('getRun 回执解析：纯文本 key=value 回执被解析为合法对象，非回执文本标记 malformed', async () => {
  const receipt = 'advanceId=r:a:dev:1:1 runId=r nodeId=a role=dev generation=1 attempt=1 outcome=done prUrl=https://x/pr/1';
  const outcomes = [{ event: 1, runs: [{ run: 3, state: 'done', events: [
    { type: 'dag.node.advance', detail: receipt },
    { type: 'dag.node.advance', detail: 'a=b c=d' },           // 无 advanceId → malformed
    { type: 'dag.auto.review.advance', detail: 'not json' },   // 非回执事件类型也走同一解析 → malformed
  ] }] }];
  let i = 0; const { request } = recorder({ 'GET /v1/events/1': () => outcomes[i++] });
  const hub = createHubAdapter({ config: {}, request });
  const { receipts } = await hub.getRun(1);
  assert.deepEqual(receipts[0], { advanceId: 'r:a:dev:1:1', runId: 'r', nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done', prUrl: 'https://x/pr/1' });
  assert.deepEqual(receipts[1], { malformed: true });
  assert.deepEqual(receipts[2], { malformed: true });
});

test('getRun 回执解析：中文分号等分隔符的纯文本回执也能逐字段解析（2026-12-02 review att2 被吞进 advanceId 事故）', async () => {
  // 真实事故原文：worker 用全角分号连写，空格切分后整条被当成一个 token，
  // advanceId 吞掉后续字段 → 有效回执被判 advance-id-mismatch，审阅通过却被取消。
  const receipt = 'advanceId=r:a:review:1:2；runId=r；nodeId=a；role=review；generation=1；attempt=2；outcome=accepted；head=f6a8cef05bcdc0239765c4adb1cfb5701b98e6a1；tests=all-green';
  const outcomes = [{ event: 1, runs: [{ run: 3, state: 'done', events: [{ type: 'dag.node.advance', detail: receipt }] }] }];
  let i = 0; const { request } = recorder({ 'GET /v1/events/1': () => outcomes[i++] });
  const { receipts } = await createHubAdapter({ config: {}, request }).getRun(1);
  assert.deepEqual(receipts[0], {
    advanceId: 'r:a:review:1:2', runId: 'r', nodeId: 'a', role: 'review', generation: 1, attempt: 2,
    outcome: 'accepted', head: 'f6a8cef05bcdc0239765c4adb1cfb5701b98e6a1', tests: 'all-green',
  });
});

test('getRun 回执解析：纯文本 advanceId 空值仍标记 malformed', async () => {
  const outcomes = [{ event: 1, runs: [{ run: 3, state: 'done', events: [{ type: 'dag.node.advance', detail: 'advanceId= runId=r outcome=done' }] }] }];
  let i = 0; const { request } = recorder({ 'GET /v1/events/1': () => outcomes[i++] });
  const { receipts } = await createHubAdapter({ config: {}, request }).getRun(1);
  assert.deepEqual(receipts, [{ malformed: true }]);
});

test('getRun 回执解析：JSON detail 含 advanceId 优先走 JSON 路径，不走纯文本', async () => {
  const outcomes = [{ event: 1, runs: [{ run: 3, state: 'done', events: [{ type: 'dag.node.advance', detail: '{"advanceId":"r:a:dev:1:1","custom":"x"}' }] }] }];
  let i = 0; const { request } = recorder({ 'GET /v1/events/1': () => outcomes[i++] });
  const { receipts } = await createHubAdapter({ config: {}, request }).getRun(1);
  assert.deepEqual(receipts, [{ advanceId: 'r:a:dev:1:1', custom: 'x' }]);
});

test('hub.cancel 只取消未终态 run', async () => {
  const { calls, request } = recorder({ 'GET /v1/events/1': { event: 1, runs: [{ run: 3, state: 'done', events: [] }, { run: 4, state: 'queued', events: [] }, { run: 5, state: 'unknown', events: [] }] } });
  await createHubAdapter({ config: {}, request }).cancel(1);
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.p), ['/v1/runs/4/cancel']);
});

// 中台授权规则（不改 hub.mjs 的前提下由调用点选密钥）：
//   /v1/events 读与写 → source；/v1/runs/:id/cancel、/v1/state → owner（默认）。
test('hub 适配器按中台授权规则选密钥：事件读写用 source，cancel/state 保持 owner 默认', async () => {
  {
    const { calls, request } = recorder({ 'POST /v1/events': { event: 42 } });
    await createHubAdapter({ config: {}, request }).dispatch({ run, slot: 2, worktree: '/w', branch: 'b', expectedAdvanceId: 'e1', model: null, prompt: 'p' });
    const post = calls.find(c => c.p === '/v1/events' && c.method === 'POST');
    assert.equal(post.auth, 'source', '派发事件必须带 source 密钥，否则中台回「要来源自己的密钥」401');
  }
  {
    const { calls, request } = recorder({ 'GET /v1/events/1': { event: 1, runs: [] } });
    await createHubAdapter({ config: {}, request }).getRun(1);
    const get = calls.find(c => c.p === '/v1/events/1' && c.method === 'GET');
    assert.equal(get.auth, 'source', '读取事件结果必须带 source 密钥，否则中台回 401');
  }
  {
    const { calls, request } = recorder({ 'GET /v1/events/1': { event: 1, runs: [{ run: 4, state: 'queued', events: [] }] } });
    await createHubAdapter({ config: {}, request }).cancel(1);
    const cancelPost = calls.find(c => c.p === '/v1/runs/4/cancel' && c.method === 'POST');
    assert.ok(cancelPost, '应发出 run cancel POST');
    assert.equal(cancelPost.auth, undefined, 'run cancel 必须走 owner 默认，不能带 source（否则中台回「要本人自己的密钥」401）');
  }
  {
    const { calls, request } = recorder({ 'GET /healthz': { ok: true } });
    await createBlockedEvidence({ config: {}, request })({ run: {} });
    const health = calls.find(c => c.p === '/healthz' && c.method === 'GET');
    assert.ok(health, '未派发探活改用免鉴权 /healthz，不再读 /v1/state');
    assert.equal(calls.some(c => c.p.startsWith('/v1/state')), false);
  }
});

test('blocked 证据（2026-11-22 回执韧性）：已派发以 Hub run 活性为证据，终态即自动复活；从未派发且 Hub 可达自动复活；Hub 不可达抛错', async () => {
  // 已派发 + Hub run 仍存活（claimed/queued）→ 保持阻塞
  const alive = createBlockedEvidence({ request: recorder({ 'GET /v1/events/7': { runs: [{ run: 3, state: 'claimed' }] } }).request, config: {} });
  assert.deepEqual(await alive({ run: { hub: { hubRunId: 7 } } }), { blocked: true, detail: 'Hub run 3 仍 claimed，worker 未交回，维持阻塞' });
  // 已派发 + Hub run 终态（done/nothing/cancelled/failed）→ 证据消失，自动复活
  for (const state of ['done', 'nothing', 'cancelled', 'failed']) {
    const done = createBlockedEvidence({ request: recorder({ 'GET /v1/events/7': { runs: [{ run: 3, state }] } }).request, config: {} });
    const verdict = await done({ run: { hub: { hubRunId: 7 } } });
    assert.equal(verdict.blocked, false, `Hub run ${state} 应视为证据消失`);
    assert.match(verdict.detail, /终态/);
  }
  // 已派发 + Hub 事件无 run 记录（派发未落地）→ 自动复活
  const empty = createBlockedEvidence({ request: recorder({ 'GET /v1/events/7': { runs: [] } }).request, config: {} });
  assert.equal((await empty({ run: { hub: { hubRunId: 7 } } })).blocked, false);
  // 已派发 + 事件 404 → 自动复活
  const gone = createBlockedEvidence({ request: recorder({ 'GET /v1/events/7': Object.assign(new Error('not found'), { status: 404 }) }).request, config: {} });
  assert.equal((await gone({ run: { hub: { hubRunId: 7 } } })).blocked, false);
  // 已派发 + Hub 探测出错（非 404）→ 保守维持阻塞
  const err = createBlockedEvidence({ request: recorder({ 'GET /v1/events/7': new Error('boom') }).request, config: {} });
  assert.equal((await err({ run: { hub: { hubRunId: 7 } } })).blocked, true);
  // 事件读取必须带 source 密钥（否则中台 401）
  const { calls, request } = recorder({ 'GET /v1/events/7': { runs: [{ run: 3, state: 'claimed' }] } });
  await createBlockedEvidence({ request, config: {} })({ run: { hub: { hubRunId: 7 } } });
  assert.equal(calls.find(c => c.p === '/v1/events/7').auth, 'source');
  // 从未派发：保持原口径（Hub 可达即复活；Hub 不可达抛错由控制器记 lastError）
  const ok = createBlockedEvidence({ request: recorder({ 'GET /healthz': { ok: true } }).request, config: {} });
  assert.equal((await ok({ run: {} })).blocked, false);
  const down = createBlockedEvidence({ request: recorder({ 'GET /healthz': new Error('down') }).request, config: {} });
  await assert.rejects(() => down({ run: {} }));
});

const mkRoot = (store, project = '/proj') => store.createRun({ project, planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')] });

test('startDagControllers 对账经同一根控制器串行，终态根拒绝', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-reconcile-manager-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const root = mkRoot(store);
  const calls = [];
  const controller = {
    async tick() { return {}; },
    async reconcileDelivery(input) { calls.push(input); return { runId: root.runId, reconciled: true }; },
  };
  const mgr = startDagControllers({
    config: { root: dir }, store, request: async () => ({}), build: async () => controller,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
  });
  try {
    const result = await mgr.reconcileDelivery(root.runId, { deliveries: [] });
    assert.deepEqual(result, { runId: root.runId, reconciled: true });
    assert.deepEqual(calls, [{ deliveries: [] }]);
    store.finishRoot(root.runId, 'done');
    await assert.rejects(() => mgr.reconcileDelivery(root.runId, { deliveries: [] }), /已终结/);
  } finally { mgr.stop(); }
});

test('startDagControllers 对账占用根链直到旧 tick 收口，轮询不插入第二个 tick', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-reconcile-serial-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const root = mkRoot(store);
  let releaseTick;
  const tickGate = new Promise(resolve => { releaseTick = resolve; });
  let ticks = 0; let reconciles = 0;
  const controller = {
    async tick() { ticks++; if (ticks === 1) await tickGate; return {}; },
    async reconcileDelivery() { reconciles++; return { reconciled: true }; },
  };
  const mgr = startDagControllers({
    config: { root: dir }, store, request: async () => ({}), build: async () => controller,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
  });
  try {
    for (let i = 0; i < 20 && ticks !== 1; i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.equal(ticks, 1);
    const reconciliation = mgr.reconcileDelivery(root.runId, { deliveries: [] });
    await mgr.tickOnce();
    assert.equal(ticks, 1, '对账等待旧 tick 时，后续轮询不得插入新的 tick');
    releaseTick();
    assert.deepEqual(await reconciliation, { reconciled: true });
    assert.equal(reconciles, 1);
  } finally { mgr.stop(); }
});

test('runtime heartbeat refreshes while publisher verification is still in flight', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let release;
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  const mgr = startDagControllers({ config: { root: s.directory }, store: s.store, request: async () => ({}),
    build: async () => s.ctl, setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {} });
  try {
    await mgr.tickOnce();
    const lock = path.join(s.directory, `${s.root.runId}.controller.lock`);
    utimesSync(lock, new Date(1000), new Date(1000));
    await mgr.tickOnce();
    assert.ok(statSync(lock).mtimeMs > 1000);
    assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
    assert.ok(s.ctl.snapshot().nodes.a.verifying);
  } finally { release?.({ ok: true }); mgr.stop(); }
});

test('startDagControllers wakes tickOnce automatically when async verification settles', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a')]);
  let release;
  const { promise: reviewDispatched, resolve: dispatchObserved } = Promise.withResolvers();
  const dispatch = s.hub.dispatch.bind(s.hub);
  s.hub.dispatch = async request => {
    const result = await dispatch(request);
    if (request.run.role === 'review') dispatchObserved();
    return result;
  };
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  const mgr = startDagControllers({
    config: { root: s.directory }, store: s.store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async ({ onVerifySettled }) => createController({
      store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip,
      publisher: s.publisher, now: () => s.clock.t, onVerifySettled,
    }),
  });
  try {
    await mgr.tickOnce();
    s.claimAll(); s.receipt('a', 'dev', 'done');
    await mgr.tickOnce();
    assert.ok(s.store.getRun(s.root.runId).publish.nodes.a.verifying);
    assert.equal(s.hub.last('a', 'review'), undefined);
    release({ ok: true, tests: { exitCode: 0 } });
    await reviewDispatched;
    await mgr.tickOnce();
    assert.ok(s.hub.last('a', 'review'), 'verify settlement must wake tickOnce without waiting for poll timer');
    assert.equal(s.store.getRun(s.root.runId).publish.nodes.a.verifying, undefined);
  } finally { release?.({ ok: true }); mgr.stop(); }
});

test('overlapping tickOnce calls coalesce into a trailing run, including calls during that rerun', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') }); mkRoot(store);
  store.readRuns = async () => store.listRuns(); // Test the scheduler interleaving with a deterministic disk fixture.
  const releases = []; let ticks = 0; let active = 0; let maxActive = 0;
  const mgr = startDagControllers({ config: { root: dir }, store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async () => ({ async tick() {
      ticks++; active++; maxActive = Math.max(active, maxActive);
      await new Promise(resolve => releases.push(resolve)); active--;
    } }) });
  t.after(() => mgr.stop());
  const turn = () => new Promise(resolve => setImmediate(resolve));
  await turn();
  const calls = [mgr.tickOnce(), mgr.tickOnce()];
  releases.shift()(); await turn();
  assert.equal(ticks, 2, 'wake received in flight must trigger a trailing tick');
  calls.push(mgr.tickOnce()); releases.shift()(); await turn();
  assert.equal(ticks, 3, 'wake during trailing tick must also survive');
  mgr.stop(); releases.shift()(); await Promise.all(calls);
  await mgr.tickOnce();
  assert.equal(ticks, 3);
  assert.equal(maxActive, 1);
});

test('startDagControllers：慢根链超时隔离后其它根链仍推进，且不重入慢根链', { timeout: 1000 }, async t => {
  assert.equal(ROOT_TICK_TIMEOUT_MS, 60_000);
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-root-isolation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const slow = mkRoot(store, '/slow-project');
  const fast = mkRoot(store, '/fast-project');
  const slowStarted = Promise.withResolvers();
  const fastTicked = Promise.withResolvers();
  const isolated = Promise.withResolvers();
  let releaseSlow; let slowTicks = 0; let fastTicks = 0;
  const logs = [];
  const mgr = startDagControllers({
    config: { root: dir }, store, request: async () => ({}), rootTickTimeoutMs: 20, log: line => { logs.push(line); if (line.includes('超时隔离')) isolated.resolve(); },
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async ({ rootRun }) => ({ async tick() {
      if (rootRun.runId === slow.runId) {
        slowTicks++; slowStarted.resolve();
        await new Promise(resolve => { releaseSlow = resolve; });
        return;
      }
      fastTicks++; fastTicked.resolve();
    } }),
  });
  try {
    await slowStarted.promise;
    await fastTicked.promise;
    // A later controller pass must proceed while the slow root remains in flight.
    await mgr.tickOnce();
    await mgr.tickOnce();
    await isolated.promise;
    assert.equal(slowTicks, 1, '超时根链仍在运行时不得重入');
    assert.equal(fastTicks, 3, '慢根链未完成时，其它根链仍须按每轮继续推进');
    assert.doesNotThrow(() => statSync(path.join(store.directory, `${slow.runId}.controller.lock`)), '隔离不释放慢根链控制器锁');
    assert.ok(logs.some(line => line.includes(slow.runId) && line.includes('超时隔离')));
  } finally {
    releaseSlow?.();
    mgr.stop();
  }
});

test('startDagControllers：启动恢复未终结 DAG、有界频率、重复 tick 幂等、终结后释放', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-rt-'));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const root = mkRoot(store);
  const ticks = []; let intervalMs = null;
  const build = async ({ rootRun }) => ({ async tick() { ticks.push(rootRun.runId); } });
  const mgr = startDagControllers({ config: { root: dir }, store, intervalMs: 1, build, setIntervalFn: (fn, ms) => { intervalMs = ms; return { unref() {} }; }, clearIntervalFn() {}, directory: path.join(dir, 'dag-runs') });
  assert.equal(intervalMs, MIN_POLL_MS, '轮询频率有下限');
  await mgr.tickOnce(); await mgr.tickOnce();
  assert.ok(ticks.length >= 2 && ticks.every(id => id === root.runId));
  store.finishRoot(root.runId, 'cancelled');
  const before = ticks.length;
  await mgr.tickOnce();
  assert.equal(ticks.length, before, '终结的 DAG 不再 tick');
  mgr.stop();
});

test('a synchronous wake at tick startup stays single-flight and runs once afterward', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-sync-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') }); mkRoot(store);
  let hold = false; let active = 0; let maxActive = 0; let ticks = 0;
  const releases = [];
  const mgr = startDagControllers({ config: { root: dir }, store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async () => ({ async tick() {
      ticks++; active++; maxActive = Math.max(maxActive, active);
      if (hold) await new Promise(resolve => releases.push(resolve));
      active--;
    } }) });
  await mgr.tickOnce();
  const before = ticks; hold = true;
  let wake = true;
  store.readRuns = async () => {
    if (wake) { wake = false; mgr.tickOnce(); }
    return store.listRuns();
  };
  const tick = mgr.tickOnce();
  const turn = () => new Promise(resolve => setImmediate(resolve));
  try {
    await turn();
    assert.equal(maxActive, 1, 'guard must be set before runOnce can synchronously trigger a wake');
    assert.equal(ticks, before + 1);
    releases.shift()(); await turn();
    assert.equal(ticks, before + 2, 'synchronous wake schedules exactly one trailing tick');
    releases.shift()(); await tick;
  } finally {
    mgr.stop(); for (const release of releases) release(); await tick;
  }
});

test('stop before the scheduled startup tick prevents adoption and leaves no controller lock', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-stop-startup-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') }); const root = mkRoot(store);
  let built = 0;
  const mgr = startDagControllers({ config: { root: dir }, store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async () => { built++; return { async tick() {} }; } });
  const tick = mgr.tickOnce(); mgr.stop(); await tick;
  assert.equal(built, 0);
  assert.throws(() => statSync(path.join(store.directory, `${root.runId}.controller.lock`)), { code: 'ENOENT' });
});

test('stop while reading DAG history prevents adoption after disk results arrive', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-stop-disk-read-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const root = mkRoot(store);
  const initial = store.listRuns();
  let finishRead;
  let built = 0;
  const diskRead = new Promise(resolve => { finishRead = resolve; });
  store.readRuns = t.mock.fn(() => diskRead);
  const mgr = startDagControllers({ config: { root: dir }, store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async () => { built++; return { async tick() {} }; } });
  const tick = mgr.tickOnce();
  await new Promise(resolve => setImmediate(resolve));
  mgr.stop();
  finishRead(initial);
  await tick;
  assert.equal(store.readRuns.mock.callCount(), 1);
  assert.equal(built, 0);
  assert.throws(() => statSync(path.join(store.directory, `${root.runId}.controller.lock`)), { code: 'ENOENT' });
});

test('wake before the first tick microtask still schedules a trailing tick', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-early-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') }); mkRoot(store);
  let ticks = 0;
  const mgr = startDagControllers({ config: { root: dir }, store, request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async () => ({ async tick() { ticks++; } }) });
  t.after(() => mgr.stop());
  await mgr.tickOnce(); const before = ticks;
  const first = mgr.tickOnce(); const second = mgr.tickOnce();
  assert.equal(first, second, 'overlapping callers share one completion promise');
  await first;
  assert.equal(ticks, before + 2, 'wake before runOnce begins must survive');
});

test('startDagControllers：另一进程持锁时不接管；装配失败只记日志不影响其它', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-rt-'));
  const directory = path.join(dir, 'dag-runs');
  const store = createRunStore({ directory });
  mkRoot(store, '/p1');
  const logs = [];
  const mgr = startDagControllers({ config: { root: dir }, store, directory, build: async () => { throw new Error('boom'); }, log: m => logs.push(m), setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {} });
  await mgr.tickOnce();
  assert.ok(logs.some(m => /恢复控制器失败.*boom/.test(m)));
  mgr.stop();
});

test('createDagRuntime：真实 publisher 使用控制器 mirror，不受 worker 移动 origin/main 影响', async () => {
  const { project, remote } = makeRepo();
  const stateRoot = mkdtempSync(path.join(tmpdir(), 'dag-runtime-mirror-'));
  const mirror = await ensureMirror({ root: stateRoot, remoteUrl: remote, baseBranch: 'main' });
  const store = createRunStore({ directory: path.join(stateRoot, 'dag-runs') });
  const designBaseline = {
    designDigest: 'a'.repeat(64), manifestPath: 'docs/design/demo/design-manifest.json',
    manifest: { schema: 1, designId: 'demo', artifacts: [{ path: 'docs/design/demo/reference.png', sha256: 'b'.repeat(64) }], surfaces: [{ id: 'overview', route: '/', viewports: ['1440x900'], states: ['normal'], interactions: [], referencePaths: ['docs/design/demo/reference.png'] }] },
    readOnlyPaths: ['docs/design/demo/design-manifest.json', 'docs/design/demo/reference.png'],
  };
  const ui = mkNode('a'); ui.contract.design = { surfaceIds: ['overview'] };
  const root = store.createRun({
    project, remoteUrl: remote, mirrorPath: mirror.mirrorPath, baseBranch: mirror.baseBranch, baseCommit: mirror.baseCommit,
    planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes: [ui], designBaseline,
  });
  // worker 在目标项目移动 origin/main，控制器 mirror 不受影响。
  mkdirSync(path.join(project, 'secret'), { recursive: true }); writeFileSync(path.join(project, 'secret/extra.txt'), 'evil\n');
  sh(project, 'add', 'secret/extra.txt'); sh(project, 'commit', '-qm', 'evil base');
  sh(project, 'update-ref', 'refs/remotes/origin/main', sh(project, 'rev-parse', 'HEAD'));
  const gh = { async findPr() { return null; }, async createPr() { return 'https://gh/pr/1'; }, async closePr() {} };
  const request = async (config, p, opts = {}) => {
    if (p === '/v1/events' && opts.method === 'POST') return { event: 42 };
    if (p === '/v1/events/42') {
      const current = store.listRuns().find(item => item.nodeId === 'a');
      const receipt = { advanceId: current.expectedAdvanceId, runId: current.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
      return { event: 42, runs: [{ run: 7, state: 'done', events: [{ type: 'dag.a.advance', detail: JSON.stringify(receipt) }] }] };
    }
    return {};
  };
  let called = 0; let received;
  const verifyDesign = async input => {
    called++; received = input;
    return { ok: true, evidence: { commit: input.commit, designDigest: designBaseline.designDigest, contractDigest: designContractDigest({ designDigest: designBaseline.designDigest, contract: ui.contract.design }), checks: [{ ok: true }] } };
  };
  let resolveVerified;
  const verified = new Promise(resolve => { resolveVerified = resolve; });
  const ctl = await createDagRuntime({
    rootRun: root, config: {}, store, request, gh,
    runTests: async () => ({ exitCode: 0 }), verifyDesign,
    readToken: async () => 'test-gh-token',
    onVerifySettled: () => resolveVerified(),
  });
  await ctl.tick();
  const slotDir = path.join(mirror.mirrorPath, '.worktrees', `dag-${root.runId}-slot-1`);
  mkdirSync(path.join(slotDir, 'src'), { recursive: true }); writeFileSync(path.join(slotDir, 'src', 'a.mjs'), 'export const a = 1;\n');
  await ctl.tick();
  assert.equal(ctl.snapshot().nodes.a.state, 'dev');
  assert.ok(ctl.snapshot().nodes.a.verifying);
  if (ctl.snapshot().nodes.a.verifying) {
    await verified;
    await ctl.tick();
  }
  assert.equal(called, 1);
  assert.equal(received.project, mirror.mirrorPath);
  assert.match(received.evidenceDir, /design-evidence/);
  assert.equal(ctl.snapshot().nodes.a.state, 'review');
  assert.equal(sh(mirror.mirrorPath, 'rev-parse', 'refs/heads/main'), mirror.baseCommit);
});

for (const { label, available, target, noRoutes, detours, disabled, paused } of [
  { label: '3 platforms', available: 3, target: 'second' },
  { label: '3 platforms with preferred fallback detoured', available: 3, target: 'third', detours: ['second'] },
  { label: '2 platforms, tiers disabled', available: 2, target: 'second', disabled: true },
  { label: '2 platforms with preferred fallback detoured', available: 2, target: 'first', detours: ['second'] },
  { label: '2 platforms without cross-platform rules', available: 2, target: 'first', noRoutes: true },
  { label: '2 platforms with Hub pausing the alternate and losing the fallback response', available: 2, target: 'first', paused: true },
  { label: '1 platform', available: 1, target: 'first' },
  { label: '0 available platforms', available: 0, target: 'first' },
]) test(`third failure routes and records the actual worker: ${label}`, async () => {
  const { project, remote } = makeRepo();
  const stateRoot = mkdtempSync(path.join(tmpdir(), 'dag-runtime-approach-'));
  const mirror = await ensureMirror({ root: stateRoot, remoteUrl: remote, baseBranch: 'main' });
  const store = createRunStore({ directory: path.join(stateRoot, 'dag-runs') });
  const root = store.createRun({ project, remoteUrl: remote, mirrorPath: mirror.mirrorPath, baseBranch: mirror.baseBranch, baseCommit: mirror.baseCommit,
    planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')] });
  const config = { root: stateRoot, rulesFile: path.join(stateRoot, 'rules.json'), sourceName: 'console' };
  const ids = ['first', 'second', 'third'].slice(0, Math.max(1, available));
  const agents = Object.fromEntries(ids.map(id => [id,
    { use: 'acp', command: [path.join(stateRoot, id)], access: 'edit', worker: 'local', model: `${id}-default` }]));
  const pair = { primary: 'first', fallback: ids[1] || 'first' };
  const settings = { enabled: !disabled, roles: { dev: pair, review: pair, coord: pair }, sessions: { coord: { tier: 'standard' } },
    platforms: Object.fromEntries(ids.map(id => [id, { light: `${id}-light`, standard: `${id}-standard`, heavy: `${id}-heavy` }])) };
  const raw = buildRules({ agents, sources: { console: {} }, rules: [] }, settings, { dagProjects: [project] });
  if (noRoutes) {
    const ordinary = ['dev', 'dev.light', 'dev.standard', 'dev.heavy', 'review', 'review.standard', 'review.heavy'];
    raw.rules = raw.rules.filter(rule => !rule.when.types[0].startsWith('dag.') || ordinary.some(role => rule.when.types[0] === dagEventType(project, role)));
  }
  writeFileSync(config.rulesFile, JSON.stringify(raw));
  writeFileSync(path.join(stateRoot, 'platform-models.json'), JSON.stringify(settings));
  writeFileSync(path.join(stateRoot, 'detour-policy.json'), JSON.stringify({ defaults: { dev: pair } }));
  writeFileSync(path.join(stateRoot, 'detours.json'), JSON.stringify({ detours: (detours || []).map(id =>
    ({ status: 'detoured', blockedAgent: `coord-acp-${id}-tier-light`, blockedModel: `${id}-light` })) }));
  const dispatched = []; const rejected = []; const duplicates = [];
  const acknowledged = new Map();
  let event = 0;
  const request = async (config, p, opts = {}) => {
    if (p === '/v1/events' && opts.method === 'POST') {
      if (acknowledged.has(opts.body.id)) {
        duplicates.push(opts.body.id);
        return acknowledged.get(opts.body.id);
      }
      const receivers = raw.rules.filter(rule => rule.when.source === 'console' && rule.when.types.includes(opts.body.type));
      assert.equal(receivers.length, 1);
      const receiver = receivers[0];
      if (paused && opts.body.type === dagPlatformEventType(project, 'dev', 'standard', 'second')) {
        rejected.push(opts.body.id);
        return { event: ++event, routed: [], paused: [receiver.name] };
      }
      const agent = raw.agents[receiver.to];
      const detail = JSON.parse(opts.body.detail);
      const { launch } = resolveWorkerLaunch(config, { cwd: detail.worktree, dagContext: detail, command: agent.command, model: agent.model });
      dispatched.push({ detail, launch });
      const result = { event: ++event, routed: [receiver.name] };
      acknowledged.set(opts.body.id, result);
      if (paused && opts.body.id.endsWith(':fallback')) throw new Error('simulated lost Hub response');
      return result;
    }
    return { runs: [{ run: 1, state: 'done' }] };
  };
  const chooseApproach = createCrossPlatformApproachChooser({ config, probe: () => ({ verdict: available ? 'unknown' : 'broken' }) });
  const ctl = await createDagRuntime({ rootRun: root, config, store, request, gh: {}, sharedDeps: null, chooseApproach });
  await ctl.tick();
  for (let i = 0; i < 3; i++) {
    const run = store.listRuns().filter(run => run.nodeId === 'a' && run.role === 'dev').sort((a, b) => a.generation - b.generation || a.attempt - b.attempt).at(-1);
    store.advance(run.runId, { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: 'a', role: 'dev', generation: run.generation, attempt: run.attempt, outcome: 'failed', detail: { failureCategory: 'capability_gap', tests: 'repeated reasoning failure' } });
    await ctl.tick();
  }
  if (paused) {
    const restarted = await createDagRuntime({ rootRun: store.getRun(root.runId), config, store, request, gh: {}, sharedDeps: null, chooseApproach });
    await restarted.tick();
    assert.equal(rejected.length, 1);
    assert.deepEqual(duplicates, [`${rejected[0]}:fallback`]);
  }
  assert.equal(dispatched.length, 4);
  const { detail, launch } = dispatched.at(-1);
  const model = `${target}-${disabled ? 'default' : 'standard'}`;
  assert.equal(launch.platform, disabled ? target : `${target}-tier-standard`);
  assert.equal(launch.model, model);
  assert.equal(detail.model, model);
  const { nodes, approachChanges } = ctl.snapshot();
  assert.equal(nodes.a.model, model);
  assert.equal(nodes.a.platform, target);
  assert.equal(approachChanges[0].model, model);
  assert.match(approachChanges[0].reason, target === 'first' ? /同平台升档（无跨平台路由）/ : new RegExp(`first.*${target}`));
});

test('defaultRunTests uses a sanitized environment without controller-only variables', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-run-tests-env-'));
  writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    private: true, type: 'module',
    scripts: { test: 'node -e "if (process.env.AGENT_AUTOLOOP_HOME !== undefined) process.exit(1)"' },
  }));
  const previous = process.env.AGENT_AUTOLOOP_HOME;
  process.env.AGENT_AUTOLOOP_HOME = 'controller-secret';
  try {
    const result = await defaultRunTests(root);
    assert.equal(result.exitCode, 0);
  } finally {
    if (previous === undefined) delete process.env.AGENT_AUTOLOOP_HOME; else process.env.AGENT_AUTOLOOP_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test('getRun 畸形回执附带只读脱敏元数据（<=160 字），不进入枚举业务字段且不改变 malformed 判定', async () => {
  const raw = `broken receipt output Authorization: Bearer topsecret123 ghp_tokenSecret987654 https://u:p@host.invalid/x?token=t1 ${'z'.repeat(240)}`;
  const outcomes = [{ event: 1, runs: [{ run: 7, state: 'done', events: [{ type: 'dag.node.advance', detail: raw }] }] }];
  const { request } = recorder({ 'GET /v1/events/1': () => outcomes[0] });
  const { receipts } = await createHubAdapter({ config: {}, request }).getRun(1);
  assert.deepEqual(receipts, [{ malformed: true }], '可枚举业务形状保持不变');
  assert.equal(JSON.stringify(receipts[0]), '{"malformed":true}');
  assert.equal(receipts[0].rawLength, raw.length);
  assert.equal(typeof receipts[0].sample, 'string');
  assert.ok(receipts[0].sample.length > 0 && receipts[0].sample.length <= 160);
  for (const s of ['topsecret123', 'ghp_tokenSecret987654', 'u:p', 'token=t1']) {
    assert.ok(!receipts[0].sample.includes(s), `畸形回执 sample 不得含凭据 ${s}`);
  }
});

test('defaultRunTests 同时采集 stderr+stdout、优先保留 stderr 断言栈、<=2000 字截断脱敏并标记超时信号', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-run-tests-stderr-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true, type: 'module',
      scripts: {
        test: 'node -e "process.stdout.write(\'STDOUT_HEAD_\' + \'o\'.repeat(2200) + \'\\nSTDOUT_TAIL_MARKER\\n\'); process.stderr.write(\'ghp_stderrSecret123456\\n\' + \'e\'.repeat(900) + \'\\nAssertionError: expected stderr stack visible\\n\'); process.exit(2);"',
      },
    }));
    const failed = await defaultRunTests(root);
    assert.equal(failed.exitCode, 2);
    assert.ok(failed.tail.length <= 2000, `tail 长度必须 <=2000，实际 ${failed.tail.length}`);
    assert.match(failed.tail, /^\[verify\] npm test \(exit=2\)/);
    assert.match(failed.tail, /AssertionError: expected stderr stack visible/, '必须捕获 stderr 尾部断言栈');
    assert.match(failed.tail, /STDOUT_TAIL_MARKER/, '剩余预算保留 stdout 尾部');
    assert.ok(!failed.tail.includes('ghp_stderrSecret123456'), 'stderr 凭据必须被脱敏');

    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true, type: 'module',
      scripts: { test: 'node -e "process.stderr.write(\'before hang\\n\'); setTimeout(() => {}, 30000);"' },
    }));
    const timedOut = await defaultRunTests(root, { timeoutMs: 6000 });
    assert.notEqual(timedOut.exitCode, 0);
    assert.equal(timedOut.timedOut, true);
    assert.ok(timedOut.tail.length <= 2000);
    assert.match(timedOut.tail, /^\[verify\] npm test \(exit=\d+, timeout(?:\/signal=[A-Z0-9]+)?\)/);
    assert.match(timedOut.tail, /before hang/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('authorizationSessionId 与 isSchedulingSessionLive：内存优先、磁盘兼容 Hub 续接、异常 fail-closed', () => {
  const sid = '22222222-2222-4222-8222-222222222222';
  assert.equal(authorizationSessionId({ publish: { authorizationBasis: { sessionId: sid } } }), sid);
  assert.equal(authorizationSessionId({ publish: {} }), null);

  const root = mkdtempSync(path.join(tmpdir(), 'dag-session-live-'));
  try {
    const dir = path.join(root, 'console-sessions');
    mkdirSync(dir, { recursive: true });
    // 无存档时返回 false
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), false);

    // 活跃调度会话存档 → true
    writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ id: sid, kind: 'scheduling', endStatus: 'active', closedAt: null }));
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), true);

    // 内存标记已关闭时优先于磁盘 → false
    const closedMem = { sessions: new Map([[sid, { id: sid, kind: 'scheduling', status: 'closed', closed: true }]]) };
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root, schedulingSessions: closedMem }), false);

    // 内存活跃 → true
    const liveMem = { sessions: new Map([[sid, { id: sid, kind: 'scheduling', status: 'idle', closed: false }]]) };
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root, schedulingSessions: liveMem }), true);

    // 重启后 interrupted 但有未关闭 Hub 旁车 → 可续接 → true
    writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ id: sid, kind: 'scheduling', endStatus: 'interrupted', closedAt: null }));
    writeFileSync(path.join(dir, `${sid}.hub.json`), JSON.stringify({ sessionId: sid, subject: `scheduling:${sid}`, lastEventId: 18, closed: false }));
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), true);

    // Hub 旁车 sessionId 不匹配 → false
    writeFileSync(path.join(dir, `${sid}.hub.json`), JSON.stringify({ sessionId: '99999999-9999-4999-8999-999999999999', subject: `scheduling:${sid}`, lastEventId: 18, closed: false }));
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), false);

    // Hub 旁车标 closed:true → false
    writeFileSync(path.join(dir, `${sid}.hub.json`), JSON.stringify({ sessionId: sid, subject: `scheduling:${sid}`, lastEventId: 18, closed: true }));
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), false);

    // 非调度会话（normal）→ false
    writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({ id: sid, kind: 'normal', endStatus: 'active', closedAt: null }));
    rmSync(path.join(dir, `${sid}.hub.json`), { force: true });
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), false);

    // 越界 ID 或损坏 JSON 或 getter 抛错 → fail-closed 返回 false 不抛异常
    assert.equal(isSchedulingSessionLive('../escape', { runtimeRoot: root }), false);
    writeFileSync(path.join(dir, `${sid}.json`), '{broken-json');
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root }), false);
    const throwingSessions = { get sessions() { throw new Error('boom'); } };
    assert.equal(isSchedulingSessionLive(sid, { runtimeRoot: root, schedulingSessions: throwingSessions }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startDagControllers：progress 唤醒优先投递存活 authorizationBasis 会话，关闭后退回 run 级 subject 并附前情摘要', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-ctrl-wake-'));
  const sid = '33333333-3333-4333-8333-333333333333';
  try {
    const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
    const root = mkRoot(store, 'p-wake');
    store.updateRun(root.runId, {
      publish: {
        authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: sid },
        nodes: { a: { state: 'blocked', blockedReason: 'first-block' } },
      },
    });
    const sessionsMap = new Map([[sid, { id: sid, kind: 'scheduling', status: 'idle', closed: false }]]);
    const posted = [];
    let phase = 1;
    let firstDoneResolve;
    const firstDone = new Promise(resolve => { firstDoneResolve = resolve; });
    const mgr = startDagControllers({
      config: { root: dir },
      store,
      directory: path.join(dir, 'dag-runs'),
      schedulingSessions: { sessions: sessionsMap },
      request: async (_cfg, url, opts) => {
        if (url === '/v1/events') {
          posted.push(opts.body);
          if (posted.length === 1) firstDoneResolve();
        }
        return { event: posted.length };
      },
      build: async () => ({
        tick: async () => {
          if (phase === 1) {
            phase = 1.5;
            return { progress: [{ nodeId: 'a', from: 'dev', to: 'blocked', at: 1000 }] };
          }
          if (phase === 2) {
            phase = 3;
            store.updateRun(root.runId, { publish: { nodes: { a: { state: 'gated', gateReason: 'second-gate' } } } });
            return { progress: [{ nodeId: 'a', from: 'blocked', to: 'gated', at: 2000 }] };
          }
          return { progress: [] };
        },
      }),
      setIntervalFn: () => ({ unref() {} }),
      clearIntervalFn() {},
    });
    await firstDone;
    // firstDone resolves inside post(); wait for the same controller tick to persist its post-delivery audit record.
    await mgr.tickOnce();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].subject, `scheduling:${sid}`, '活跃会话收到 progress 唤醒');
    const d1 = JSON.parse(posted[0].detail);
    assert.equal(d1.runId, root.runId);
    assert.deepEqual(d1.nodes, ['a']);
    const deliveryFile = path.join(dir, 'dag-runs-deliveries.json');
    const progressDeliveries = JSON.parse(readFileSync(deliveryFile, 'utf8'));
    const progressRecord = progressDeliveries.deliveries[posted[0].id];
    assert.deepEqual(
      { enqueued: progressRecord.enqueued, consumed: progressRecord.consumed, sessionWritten: progressRecord.sessionWritten, targetSessionId: progressRecord.targetSessionId },
      { enqueued: true, consumed: false, sessionWritten: false, targetSessionId: sid },
      '控制器的真实 progress 投递必须持久化为仅 Hub 已接收，不能假报下游消费或写入会话',
    );

    // 关闭会话后再次触发 progress → 退回 scheduling:dag:<runId> 并附第 1 次唤醒的前情摘要
    sessionsMap.set(sid, { id: sid, kind: 'scheduling', status: 'closed', closed: true });
    phase = 2;
    await mgr.tickOnce();
    mgr.stop();
    assert.equal(posted.length, 2);
    assert.equal(posted[1].subject, `scheduling:dag:${root.runId}`, '会话关闭后退回 run 级 subject');
    const d2 = JSON.parse(posted[1].detail);
    assert.ok(Array.isArray(d2.recentWakes) && d2.recentWakes.length === 1, '退回后附同 run 近期唤醒摘要');
    assert.match(d2.text, /前情摘要/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 2026-12-17 苏州话链 t4-smoke-verify 事故：/v1/state 的 cards 只有 open 卡，主人答复过的卡在 recentCards。
// 控制器若只读 cards，owner-decision 停靠永远看不到答复，节点只能干等远期 dueAt。
test('decision card answers reach the controller: open and answered cards are merged by id', () => {
  const state = {
    cards: [{ id: 7, state: 'open', title: '仍在等' }],
    recentCards: [
      { id: 7, state: 'done', title: '重复登记以 open 为准' },
      { id: 521, state: 'done', answer: '先修短词时长再跑一轮', lane: 'dag-t4-smoke-verify' },
      { id: 'bad', state: 'done' },
      { id: 0, state: 'done' },
    ],
  };
  const merged = mergeHubCards(state);
  assert.deepEqual(merged.map(card => card.id), [7, 521]);
  assert.equal(merged[0].state, 'open', '同一 id 以 cards（open）为准');
  assert.equal(merged[1].state, 'done', '已答复的卡必须能读到，否则 owner-decision 永远醒不来');
  assert.deepEqual(mergeHubCards(null), []);
  assert.deepEqual(mergeHubCards({}), []);
});

test('createBlockedEvidence 未派发探活走真实 /healthz（不带密钥），Hub 故障抛错维持阻塞', async t => {
  const http = await import('node:http');
  const paths = [];
  const server = http.createServer((req, res) => {
    paths.push([req.url, req.headers.authorization || null]);
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, commit: 'test' }));
      return;
    }
    res.writeHead(500).end('{}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'secret-owner' };
  const verdict = await createBlockedEvidence({ config })({ run: {} });
  assert.equal(verdict.blocked, false);
  assert.deepEqual(paths, [['/healthz', null]], '只请求免鉴权 /healthz，不携带 owner 密钥，也不读 /v1/state');

  server.removeAllListeners('request');
  server.on('request', (_req, res) => res.writeHead(503).end('{}'));
  await assert.rejects(() => createBlockedEvidence({ config })({ run: {} }), /healthz|中台|503/);
});

test('createDagRuntime 卡片通道读内存快照与本地库（合并 cards + recentCards），不直读 /v1/state', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'dag-cards-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '12', JSON.stringify({ id: 12, state: 'done', answer: '已答复', lane: 'dag-n1' }));
  db.close();
  const { calls, request } = recorder();
  const config = {
    root,
    rulesFile: path.join(root, 'rules.json'),
    hubUrl: 'http://127.0.0.1:9',
    ownerKey: 'k',
    hubSnapshot: { readSnapshot: async () => ({ state: { cards: [{ id: 11, state: 'open', title: '等确认' }], recentCards: [{ id: 11, state: 'done' }] } }) },
  };
  const cards = createDagCardChannel({ config, request });
  t.after(() => cards.close());
  const list = await cards.list();
  assert.deepEqual(list.map(c => c.id).sort(), [11, 12], '快照 open 卡、recentCards 与本地库已答复卡按 id 合并去重');
  assert.equal(list.find(c => c.id === 11).state, 'open', '同 id 以 open 卡为准');
  assert.equal(calls.some(c => c.p.startsWith('/v1/state')), false, '卡片读取不直读 /v1/state');
});

test('DAG 终态报告历史轮次改读本地 hub.db readRunsByIds，不再翻 /v1/state 历史页', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'dag-final-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = mkdtempSync(path.join(tmpdir(), 'dag-final-proj-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    agents: { claude: { name: 'Claude', use: 'claude', model: 'claude-opus-5-5' } },
    rules: [{ name: '开发', to: 'claude', cwd: project }],
  }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('runs', '931', JSON.stringify({
    id: 931, rule: '开发', agent: 'claude', state: 'done', attempts: 1,
    created_at: '2026-12-11T05:00:00Z', finished_at: '2026-12-11T05:30:00Z',
    usage: JSON.stringify({ input: 2000, output: 500, cost: 0.8 }),
  }));
  db.close();

  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rootRun = store.createRun({ project, planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('n1')] });
  const child = store.createNodeRun(rootRun.runId, { nodeId: 'n1', role: 'dev' });
  store.claim(child.runId, { slot: 1 });
  store.updateRun(child.runId, { hub: { hubRunId: 1, hubRun: 931 } });
  store.advance(child.runId, { advanceId: `${child.runId}:n1:dev:1:1`, runId: child.runId, nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, outcome: 'done', detail: { prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/1', commit: 'abc', tests: 'ok' } });
  store.finishRoot(rootRun.runId, 'done');

  const { calls, request } = recorder();
  const result = await deliverDagFinalReport({ rootRun: store.getRun(rootRun.runId), store, config: { root, rulesFile: path.join(root, 'rules.json') }, request, deliverMessage: async () => {} });
  t.after(() => closeDagLocalReaders(root));
  assert.equal(result.ok, true);
  assert.equal(calls.some(c => c.p.startsWith('/v1/state')), false, '本地库有轮次时不翻 /v1/state 历史页');
  const markdown = readFileSync(path.join(project, result.reportPath), 'utf8');
  assert.match(markdown, /已上报 \$0\.80 · 2,500 Token/, '本地库轮次用量进入终态报告');
});

test('本地库已答复卡的字符串 options 解析为数组：choice=0 时 ownerAnswer 取选项文字而非字符 [', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'dag-cards-options-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.close();
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { seq: 1, cards: [], recentCards: [], runs: [], lines: [] }, fetchedAt: Date.now(), generation: 1,
  }), { mode: 0o600 });
  const config = { root, rulesFile: path.join(root, 'rules.json'), hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' };
  const cards = createDagCardChannel({ config });
  t.after(() => cards.close());
  const s = setup([mkNode('n1')], { cards });
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));

  await s.ctl.tick();
  s.claimAll();
  const first = s.runOf('n1');
  const answerOptions = ['先出 1 镜 720p pilot', '直接批量生成'];
  const dbWriter = new DatabaseSync(path.join(root, 'hub.db'));
  dbWriter.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '555', JSON.stringify({
    id: 555, state: 'done', title: '视频生成方式？', text: '先小样还是直接批量',
    choice: 0, options: JSON.stringify(answerOptions),
    rootRunId: s.root.runId, nodeId: 'n1', generation: 1, attempt: 1, run_id: first.hub.hubRunId,
    lane: 'dag-n1', project: '/proj', createdAt: new Date(s.clock.t).toISOString(),
  }));
  dbWriter.close();

  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'owner-decision', cardId: 555, dueAt: new Date(s.clock.t + 24 * 3600_000).toISOString(), reason: '等本人确认' } });
  await s.ctl.tick();
  await s.ctl.tick();

  const saved = s.store.getRun(s.root.runId).publish.nodes.n1;
  assert.equal(saved.lastOwnerDecision?.answerText, '先出 1 镜 720p pilot', 'hub.db 字符串 options 必须解析为数组，否则 ownerAnswer 取到字符 [');
  assert.equal(s.runOf('n1').attempt, 2);
});

test('startDagControllers 接线持久化 deliveryStore：progress 唤醒入 Hub 只置 enqueued，重启可读', async t => {
  const { deliveryRecordFile, createDeliveryRecordStore } = await import('../src/dag-stall.mjs');
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-ctrl-dlv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runsDir = path.join(dir, 'dag-runs');
  const sid = '66666666-6666-4666-8666-666666666666';
  const store = createRunStore({ directory: runsDir });
  const root = mkRoot(store, '/proj-dlv');
  store.updateRun(root.runId, {
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: sid },
      nodes: { a: { state: 'blocked', blockedReason: 'stuck' } },
    },
  });
  const sessionsMap = new Map([[sid, { id: sid, kind: 'scheduling', project: '/proj-dlv', status: 'idle', closed: false }]]);
  const posted = [];
  let doneResolve;
  const done = new Promise(resolve => { doneResolve = resolve; });
  const mgr = startDagControllers({
    config: { root: dir },
    store,
    directory: runsDir,
    schedulingSessions: { sessions: sessionsMap },
    request: async (_cfg, url, opts) => {
      if (url === '/v1/events') { posted.push(opts.body); doneResolve(); }
      return { event: 1 };
    },
    build: async () => ({
      tick: async () => ({ progress: [{ nodeId: 'a', from: 'dev', to: 'blocked', at: 1000 }] }),
    }),
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
  });
  t.after(() => mgr.stop());
  await done;
  await new Promise(resolve => setTimeout(resolve, 20));
  const persisted = createDeliveryRecordStore({ file: deliveryRecordFile(runsDir) });
  const rec = persisted.get(posted[0].id);
  assert.ok(rec, 'startDagControllers 必须落盘投递三态记录');
  assert.equal(rec.enqueued, true);
  assert.equal(rec.consumed, false);
  assert.equal(rec.sessionWritten, false);
  assert.equal(rec.targetSessionId, sid);
});

test('startDagControllers：慢根链 adopt/build 超时隔离时不拖停其它根链，恢复后不重复派发', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-slow-adopt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const slow = mkRoot(store, '/slow-adopt-proj');
  const fast = mkRoot(store, '/fast-adopt-proj');
  const slowBuildStarted = Promise.withResolvers();
  const slowBuildRelease = Promise.withResolvers();
  const slowIsolated = Promise.withResolvers();
  const slowTicked = Promise.withResolvers();
  let slowBuilds = 0; let slowTicks = 0; let fastTicks = 0;
  const logs = [];
  const mgr = startDagControllers({
    config: { root: dir }, store, request: async () => ({}),
    rootTickTimeoutMs: 30, rootTickStartGraceMs: 20,
    log: line => { logs.push(line); if (line.includes('超时隔离') && line.includes(slow.runId)) slowIsolated.resolve(); },
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
    build: async ({ rootRun }) => {
      if (rootRun.runId === slow.runId) {
        slowBuilds++;
        slowBuildStarted.resolve();
        await slowBuildRelease.promise;
        return { async tick() { slowTicks++; slowTicked.resolve(); } };
      }
      return { async tick() { fastTicks++; } };
    },
  });
  try {
    await slowBuildStarted.promise;
    await mgr.tickOnce();
    await mgr.tickOnce();
    await slowIsolated.promise;
    assert.equal(slowBuilds, 1, '慢根链仍在 adopt 时不得重复 build');
    assert.ok(fastTicks >= 2, `慢根链 adopt 期间，独立根链必须能在两轮内继续推进（实际 ${fastTicks}）`);
    assert.doesNotThrow(() => statSync(path.join(store.directory, `${slow.runId}.controller.lock`)), '隔离期间保留慢根链锁');
    // 新增第三条独立根链，也必须在慢根 adopt 期间立即推进
    const third = mkRoot(store, '/third-adopt-proj');
    await mgr.tickOnce();
    assert.ok(fastTicks >= 3, '第三条根链加入后健康根继续推进');
    assert.ok(statSync(path.join(store.directory, `${third.runId}.controller.lock`)), '新健康根正常接管');
    // 慢根链恢复后只执行一次推进，不重复 build/派发
    slowBuildRelease.resolve();
    await slowTicked.promise;
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(slowBuilds, 1);
    assert.equal(slowTicks, 1, '慢根链恢复后只推进一次，不重复派发');
  } finally {
    slowBuildRelease.resolve();
    mgr.stop();
  }
});

test('startDagControllers：终态根链慢回收（pruneSlots）不阻塞活跃根链推进且不重入', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-slow-prune-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const doneRoot = store.createRun({
    project: '/done-proj', planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')], mirrorPath: '/fake-mirror',
  });
  store.finishRoot(doneRoot.runId, 'done');
  const liveRoot = mkRoot(store, '/live-proj');
  const pruneStarted = Promise.withResolvers();
  const pruneRelease = Promise.withResolvers();
  let pruneCalls = 0; let liveTicks = 0;
  const mgr = startDagControllers({
    config: { root: dir }, store, request: async () => ({}),
    rootTickStartGraceMs: 20, finalReportCutoff: false,
    removeSlots: async () => {
      pruneCalls++;
      pruneStarted.resolve();
      await pruneRelease.promise;
      return { removed: [1], kept: [] };
    },
    build: async ({ rootRun }) => ({
      async tick() { if (rootRun.runId === liveRoot.runId) liveTicks++; },
    }),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {},
  });
  try {
    await pruneStarted.promise;
    await mgr.tickOnce();
    await mgr.tickOnce();
    assert.equal(pruneCalls, 1, '慢终态回收不得重入');
    assert.ok(liveTicks >= 2, `终态慢回收期间活跃根链必须持续推进（实际 ${liveTicks}）`);
  } finally {
    pruneRelease.resolve();
    mgr.stop();
  }
});

test('createHubAdapter：通过 onDispatchMeta 回报路由限额、暂停/未命中与绕行事实，不破坏原返回值形状', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-meta-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { console: {} },
    agents: { devAgent: { use: 'codex', worker: 'local', maxActive: 2 } },
    rules: [{
      name: 'DAG·demo·dev',
      when: { source: 'console', types: [dagEventType('/proj/demo', 'dev')] },
      to: 'devAgent',
      parallel: 3,
      paused: true,
    }],
  }));
  const { request } = recorder({ 'POST /v1/events': { event: 77, routed: [] } });
  const metas = [];
  const hub = createHubAdapter({ config: { root, rulesFile, sourceName: 'console' }, request, project: '/proj/demo' });
  const res = await hub.dispatch({
    run: { ...run, project: '/proj/demo' }, slot: 1, worktree: '/w', branch: 'b',
    expectedAdvanceId: 'e1', prompt: 'p',
    onDispatchMeta: meta => metas.push(meta),
  });
  assert.equal(res.hubRunId, 77);
  assert.equal(res.target?.agent, 'devAgent');
  assert.equal('unrouted' in res, false, '不破坏原 dispatch 返回值形状');
  assert.equal(metas.length, 1);
  assert.equal(metas[0].unrouted, true);
  assert.deepEqual(metas[0].routed, []);
  assert.equal(metas[0].ruleName, 'DAG·demo·dev');
  assert.equal(metas[0].rulePaused, true);
  assert.equal(metas[0].ruleLimit, 3);
  assert.equal(metas[0].agentLimit, 2);
});

test('端到端验收：多根 + 慢根 60 秒隔离阈值 + N<C/N=C/N>C + 真实内存降级与分步恢复', { timeout: 5000 }, async t => {
  assert.equal(ROOT_TICK_TIMEOUT_MS, 60_000, '默认单根超时隔离阈值必须为 60 秒');
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-capacity-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runsDir = path.join(dir, 'dag-runs');
  const store = createRunStore({ directory: runsDir });

  // 真实内存监控文件与 createMemThrottle：先进入 critical（5→3），再连续 normal 分步恢复（3→4→5）
  const monDir = path.join(dir, 'mon');
  mkdirSync(monDir, { recursive: true });
  const stateFile = path.join(monDir, 'state.json');
  writeFileSync(path.join(dir, 'mem-throttle.json'), JSON.stringify({ enabled: true, stateFile, stepSamples: 1 }));
  let clock = 1_000_000_000;
  const writeMem = level => writeFileSync(stateFile, JSON.stringify({
    level, pressure: level, swapUsedGB: level === 'critical' ? 6.5 : 4.8, updatedAt: clock, reason: `${level} 样本`,
  }));
  writeMem('critical');
  const throttle = createMemThrottle({ root: dir, log: () => {} });

  const slowRoot = store.createRun({
    project: '/proj-slow', planId: 'p-slow', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('s1')],
  });
  // 根 B：N=5 遇内存降级 C=3（N>C），后分步恢复至 4、5（N=C）
  const memRoot = store.createRun({
    project: '/proj-mem', planId: 'p-mem', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: ['m1', 'm2', 'm3', 'm4', 'm5'].map(id => mkNode(id)),
  });
  // 根 C：N=2、有效上限 C=4（N<C），应全部 2 路立即派发
  const smallRoot = store.createRun({
    project: '/proj-small', planId: 'p-small', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: ['c1', 'c2'].map(id => mkNode(id)),
  });

  const hubs = new Map([[memRoot.runId, new FakeHub()], [smallRoot.runId, new FakeHub()]]);
  const slowStarted = Promise.withResolvers();
  const slowRelease = Promise.withResolvers();
  const slowIsolated = Promise.withResolvers();
  let slowTicks = 0;
  const waitFor = async (predicate, message) => {
    const deadline = Date.now() + 2000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(message);
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  const mgr = startDagControllers({
    config: { root: dir },
    store,
    directory: runsDir,
    request: async () => ({}),
    rootTickTimeoutMs: 200,
    rootTickStartGraceMs: 150,
    log: line => { if (line.includes('超时隔离') && line.includes(slowRoot.runId)) slowIsolated.resolve(); },
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    build: async ({ rootRun }) => {
      if (rootRun.runId === slowRoot.runId) {
        return {
          async tick() {
            slowTicks++;
            slowStarted.resolve();
            await slowRelease.promise;
          },
        };
      }
      if (rootRun.runId === memRoot.runId) {
        return createController({
          store, rootRunId: rootRun.runId, hub: hubs.get(rootRun.runId),
          rt: fakeRt('/proj-mem'), wip: fakeWip(), publisher: fakePublisher(),
          now: () => clock, throttle,
        });
      }
      return createController({
        store, rootRunId: rootRun.runId, hub: hubs.get(rootRun.runId),
        rt: fakeRt('/proj-small'), wip: fakeWip(), publisher: fakePublisher(),
        now: () => clock,
        throttle: { refresh: () => ({ enabled: false, limit: 5 }) },
        effectiveLimit: () => ({ limit: 4, source: 'rule_limit', reason: '规则并发上限 4' }),
      });
    },
  });

  try {
    await slowStarted.promise;
    await slowIsolated.promise;
    await mgr.tickOnce();

    // 慢根隔离期间：根 C（N=2 < C=4）全部 2 路派出；根 B（N=5 > C=3）严格派 3 路且给 resource_throttle 原因
    assert.equal(slowTicks, 1, '慢根不重入');
    assert.equal(hubs.get(smallRoot.runId).dispatched.length, 2, 'N<C 独立根在慢根隔离期间立即派满 N=2');
    assert.equal(hubs.get(memRoot.runId).dispatched.length, 3, '内存严重降级下 N>C 严格派 3 路不超额');
    const memSnap1 = store.getRun(memRoot.runId).publish.dispatchStatus;
    assert.equal(memSnap1.limits.effective, 3);
    assert.equal(memSnap1.waitingReason, 'resource_throttle');
    assert.equal(memSnap1.nodes.m4.reason, 'resource_throttle');
    assert.equal(memSnap1.nodes.m5.reason, 'resource_throttle');

    // 分步恢复第 1 步（3 → 4）：立即补派第 4 路
    clock += 10 * 60 * 1000;
    writeMem('normal');
    await mgr.tickOnce();
    await waitFor(() => hubs.get(memRoot.runId).dispatched.length === 4, '分步恢复到 4 路后未补派第 4 路');
    assert.equal(hubs.get(memRoot.runId).dispatched.length, 4, '分步恢复到 4 路后立即补派第 4 路');
    assert.equal(store.getRun(memRoot.runId).publish.dispatchStatus.limits.effective, 4);
    assert.equal(store.getRun(memRoot.runId).publish.dispatchStatus.nodes.m5.reason, 'resource_throttle');

    // 分步恢复第 2 步（4 → 5，N=C）：立即补派第 5 路
    clock += 10 * 60 * 1000;
    writeMem('normal');
    await mgr.tickOnce();
    await waitFor(() => hubs.get(memRoot.runId).dispatched.length === 5, '恢复到 5 路后未补派第 5 路');
    assert.equal(hubs.get(memRoot.runId).dispatched.length, 5, '恢复到 5 路（N=C）后全部 5 路派出');
    assert.equal(store.getRun(memRoot.runId).publish.dispatchStatus.limits.effective, 5);
    assert.equal(store.getRun(memRoot.runId).publish.dispatchStatus.counts.runnableUndispatched, 0);

    // 慢根解除阻塞后自然结束，不重复派发
    slowRelease.resolve();
    await new Promise(resolve => setTimeout(resolve, 40));
    assert.equal(hubs.get(memRoot.runId).dispatched.length, 5);
    assert.equal(hubs.get(smallRoot.runId).dispatched.length, 2);
  } finally {
    slowRelease.resolve();
    mgr.stop();
  }
});

test('detectVerifyCommand：budget 分档命令拆串行段，老分支缺 test:base 回落 npm test，无 budget 保持项目类型探测', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-detect-'));
  try {
    // 无 budget：既有项目类型探测行为不变（package.json → npm test）。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: {} }));
    assert.equal(detectVerifyCommand(root).label, 'npm test');
    assert.deepEqual(detectVerifyCommand(root).segments, [{ command: 'npm', args: ['test'], label: 'npm test' }]);

    // V1：test:base 存在 → 原样执行。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: { 'test:base': 'node --test test/base.test.mjs' } }));
    const v1 = detectVerifyCommand(root, { verifyTier: 'V1', command: 'npm run test:base' });
    assert.equal(v1.label, 'npm run test:base');
    assert.deepEqual(v1.segments, [{ command: 'npm', args: ['run', 'test:base'], label: 'npm run test:base' }]);

    // 老分支回落：命令要求 test:base 但仓内 package.json 无该脚本 → npm test。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test' } }));
    const legacy = detectVerifyCommand(root, { verifyTier: 'V1', command: 'npm run test:base' });
    assert.equal(legacy.label, 'npm test');
    assert.deepEqual(legacy.segments, [{ command: 'npm', args: ['test'], label: 'npm test' }]);

    // V0 文档守卫：node --test 多文件单段（引用的测试文件必须真实存在于 cwd，否则回落完整测试）。
    mkdirSync(path.join(root, 'test'), { recursive: true });
    writeFileSync(path.join(root, 'test', 'a.test.mjs'), "import test from 'node:test';\ntest('a', () => {});\n");
    writeFileSync(path.join(root, 'test', 'b.test.mjs'), "import test from 'node:test';\ntest('b', () => {});\n");
    const v0 = detectVerifyCommand(root, { verifyTier: 'V0', command: 'node --test test/a.test.mjs test/b.test.mjs' });
    assert.deepEqual(v0.segments, [{ command: 'node', args: ['--test', 'test/a.test.mjs', 'test/b.test.mjs'], label: 'node --test test/a.test.mjs test/b.test.mjs' }]);

    // 引用的守卫测试文件缺失 → fail-closed 回落目标仓完整测试（npm test），绝不执行不存在的文件。
    rmSync(path.join(root, 'test', 'b.test.mjs'));
    const v0Missing = detectVerifyCommand(root, { verifyTier: 'V0', command: 'node --test test/a.test.mjs test/b.test.mjs' });
    assert.equal(v0Missing.label, 'npm test');
    writeFileSync(path.join(root, 'test', 'b.test.mjs'), "import test from 'node:test';\ntest('b', () => {});\n");

    // V2/V3 复合命令：按 && 拆成有序串行段（test:browser 脚本存在）。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test', 'test:browser': 'node browser-probe.mjs' } }));
    const v3 = detectVerifyCommand(root, { verifyTier: 'V3', command: 'npm test && npm run test:browser' });
    assert.equal(v3.label, 'npm test && npm run test:browser');
    assert.deepEqual(v3.segments, [
      { command: 'npm', args: ['test'], label: 'npm test' },
      { command: 'npm', args: ['run', 'test:browser'], label: 'npm run test:browser' },
    ]);

    // budget 引用的 npm script 不在 package.json scripts 中 → 整条回落目标仓完整测试（npm test）。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, scripts: { test: 'node --test' } }));
    const missingScript = detectVerifyCommand(root, { verifyTier: 'V2', command: 'npm test && npm run test:browser' });
    assert.equal(missingScript.label, 'npm test');
    assert.deepEqual(missingScript.segments, [{ command: 'npm', args: ['test'], label: 'npm test' }]);

    // 空/畸形 budget.command 回落项目类型探测，不抛错。
    assert.equal(detectVerifyCommand(root, { command: '   ' }).label, 'npm test');
    assert.equal(detectVerifyCommand(root, null).label, 'npm test');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-1 defaultRunTests 子进程环境严格 4 项最小白名单：GH_TOKEN/ANTHROPIC_API_KEY/SSH_AUTH_SOCK/AGENT_AUTOLOOP_HOME 绝不透传，PATH/HOME/TMPDIR 正常存在', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-whitelist-'));
  try {
    const probeFile = path.join(root, 'probe.json');
    writeFileSync(path.join(root, 'env-probe.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      `writeFileSync(${JSON.stringify(probeFile)}, JSON.stringify({`,
      "  GH_TOKEN: process.env.GH_TOKEN ?? null,",
      "  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? null,",
      "  SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,",
      "  AGENT_AUTOLOOP_HOME: process.env.AGENT_AUTOLOOP_HOME ?? null,",
      "  hasPath: typeof process.env.PATH === 'string' && process.env.PATH.length > 0,",
      "  hasHome: typeof process.env.HOME === 'string' && process.env.HOME.length > 0,",
      "  hasTmpdir: typeof process.env.TMPDIR === 'string' && process.env.TMPDIR.length > 0,",
      '}));',
    ].join('\n'));
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true, type: 'module', scripts: { test: 'node env-probe.mjs' },
    }));
    const watched = ['GH_TOKEN', 'ANTHROPIC_API_KEY', 'SSH_AUTH_SOCK', 'AGENT_AUTOLOOP_HOME'];
    const previous = Object.fromEntries(watched.map(key => [key, process.env[key]]));
    for (const key of watched) process.env[key] = `fake-${key}-value`;
    try {
      const result = await defaultRunTests(root);
      assert.equal(result.exitCode, 0, result.tail);
      const probe = JSON.parse(readFileSync(probeFile, 'utf8'));
      for (const key of watched) {
        assert.equal(probe[key], null, `子进程绝不收到 ${key}`);
      }
      assert.equal(probe.hasPath, true, '子进程必须保留 PATH');
      assert.equal(probe.hasHome, true, '子进程必须保留临时 HOME');
      assert.equal(probe.hasTmpdir, true, '子进程必须保留 TMPDIR');
    } finally {
      for (const key of watched) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P1-2 非 Node 项目：budget 绝不压过原项目类型探测，resolveVerifyBudget→defaultRunTests 真正执行 pytest 而非 npm test', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-nonode-'));
  const bin = mkdtempSync(path.join(tmpdir(), 'dag-runtime-bin-'));
  try {
    writeFileSync(path.join(root, 'pyproject.toml'), '[project]\nname = "demo"\n');
    const marker = path.join(root, 'pytest-called.txt');
    writeFileSync(path.join(bin, 'python3'), `#!/bin/sh\nprintf 'pytest-ran' >> "${marker}"\nexit 0\n`, { mode: 0o755 });
    // 非 Node 仓定档：command 为空串、projectKind=nonNode → defaultRunTests 自然走原探测。
    const budget = resolveVerifyBudget({ actualChangedFiles: ['src/app.py'], repoRoot: root });
    assert.equal(budget.projectKind, 'nonNode');
    assert.equal(budget.command, '');
    // 即便上游误传非空 npm budget，非 Node 项目也必须保留原探测（pytest），绝不回落 npm test。
    assert.equal(detectVerifyCommand(root, { verifyTier: 'V1', command: 'npm test' }).label, 'python3 -m pytest -q');
    const previousPath = process.env.PATH;
    process.env.PATH = `${bin}:${previousPath}`;
    try {
      const result = await defaultRunTests(root, { budget });
      assert.equal(result.exitCode, 0, result.tail);
      assert.equal(result.command, 'python3 -m pytest -q');
      assert.ok(existsSync(marker), '必须真正执行原探测命令 pytest 而非 npm test');
      const bogus = await defaultRunTests(root, { budget: { verifyTier: 'V1', command: 'npm test' } });
      assert.equal(bogus.command, 'python3 -m pytest -q', '误传 npm budget 也不得压过非 Node 探测');
    } finally {
      process.env.PATH = previousPath;
    }
    // go.mod / Cargo.toml 探测同样不被 budget 压过。
    rmSync(path.join(root, 'pyproject.toml'));
    writeFileSync(path.join(root, 'go.mod'), 'module demo\n');
    assert.equal(detectVerifyCommand(root, { verifyTier: 'V1', command: 'npm test' }).label, 'go test ./...');
    rmSync(path.join(root, 'go.mod'));
    writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n');
    assert.equal(detectVerifyCommand(root, { verifyTier: 'V1', command: 'npm test' }).label, 'cargo test -q');
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(bin, { recursive: true, force: true });
  }
});

test('P1-2 外部 Node 仓缺 test:base/test:browser/映射测试文件：resolveVerifyBudget→defaultRunTests 端到端回落 npm test 并通过', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-extnode-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true, type: 'module', scripts: { test: 'node -e "process.exit(0)"' },
    }));
    for (const changed of [['public/index.html'], ['public/foo.js'], ['AGENTS.md']]) {
      const budget = resolveVerifyBudget({ actualChangedFiles: changed, repoRoot: root });
      assert.equal(budget.command, 'npm test', `${changed[0]} 应回落该仓 npm test`);
      const result = await defaultRunTests(root, { budget });
      assert.equal(result.exitCode, 0, result.tail);
      assert.equal(result.command, 'npm test');
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('defaultRunTests 执行 budget 分档命令：V0 node --test、&& 串行全跑、首段失败即停，子进程绝不收到 AGENT_AUTOLOOP_*', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-tier-'));
  try {
    // budget 分档命令仅在 Node 仓（有 package.json）生效；非 Node 项目保留原探测（P1-2 不变量）。
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, type: 'module', scripts: { test: 'node --test' } }));
    writeFileSync(path.join(root, 'a.test.mjs'), [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "test('child env is sanitized', () => {",
      "  assert.equal(process.env.AGENT_AUTOLOOP_HOME, undefined);",
      "  assert.equal(process.env.AGENT_AUTOLOOP_TOKEN, undefined);",
      "  for (const key of Object.keys(process.env)) assert.ok(!key.toUpperCase().startsWith('AGENT_AUTOLOOP_'), key);",
      '});',
    ].join('\n'));
    const previousHome = process.env.AGENT_AUTOLOOP_HOME;
    const previousToken = process.env.AGENT_AUTOLOOP_TOKEN;
    process.env.AGENT_AUTOLOOP_HOME = 'controller-secret';
    process.env.AGENT_AUTOLOOP_TOKEN = 'controller-secret-token';
    try {
      // V0：文档守卫档直接执行 node --test。
      const v0 = await defaultRunTests(root, { budget: { verifyTier: 'V0', command: 'node --test a.test.mjs' } });
      assert.equal(v0.exitCode, 0, v0.tail);

      // V3 形态：&& 复合命令两段都执行（第二段依赖第一段产物；分档命令均为无引号 npm/node 形态）。
      writeFileSync(path.join(root, 'seg1.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('chain.txt', 'ok');\n");
      writeFileSync(path.join(root, 'seg2.mjs'), "import { readFileSync } from 'node:fs';\nif (readFileSync('chain.txt', 'utf8') !== 'ok') process.exit(3);\n");
      const chained = await defaultRunTests(root, { budget: { verifyTier: 'V3', command: 'node seg1.mjs && node seg2.mjs' } });
      assert.equal(chained.exitCode, 0, chained.tail);

      // 首段失败即停：后续段不执行，退出码取首段。
      writeFileSync(path.join(root, 'fail1.mjs'), 'process.exit(4);\n');
      writeFileSync(path.join(root, 'fail2.mjs'), "import { writeFileSync } from 'node:fs';\nwriteFileSync('should-not-exist.txt', 'x');\n");
      const failFast = await defaultRunTests(root, { budget: { verifyTier: 'V1', command: 'node fail1.mjs && node fail2.mjs' } });
      assert.equal(failFast.exitCode, 4);
      const { existsSync } = await import('node:fs');
      assert.ok(!existsSync(path.join(root, 'should-not-exist.txt')), '首段失败后不得继续执行后续段');
    } finally {
      if (previousHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME; else process.env.AGENT_AUTOLOOP_HOME = previousHome;
      if (previousToken === undefined) delete process.env.AGENT_AUTOLOOP_TOKEN; else process.env.AGENT_AUTOLOOP_TOKEN = previousToken;
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('createVerifyTelemetryRecorder：0600 追加写耗时遥测，无路径/写失败静默不阻塞', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-runtime-telemetry-'));
  try {
    const file = path.join(dir, 'nested', 'verify-telemetry.jsonl');
    const record = createVerifyTelemetryRecorder({ telemetryPath: file, rootRunId: 'r1', now: () => 1767139200000 });
    record({ verifyTier: 'V1', command: 'npm run test:base' }, { exitCode: 0, durationMs: 1234 });
    record({ verifyTier: 'V0', command: 'node --test a.test.mjs' }, { exitCode: 2, durationMs: 50 });
    const lines = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.equal(lines.length, 2, '遥测必须追加写而非覆盖');
    assert.deepEqual(lines[0], { at: new Date(1767139200000).toISOString(), rootRunId: 'r1', verifyTier: 'V1', command: 'npm run test:base', exitCode: 0, durationMs: 1234 });
    assert.equal(lines[1].verifyTier, 'V0');
    assert.equal(lines[1].exitCode, 2);
    assert.equal(statSync(file).mode & 0o777, 0o600, '遥测文件权限必须 0600');

    // 无路径：静默 no-op 不抛错。
    const none = createVerifyTelemetryRecorder({});
    assert.doesNotThrow(() => none({ verifyTier: 'V1' }, { exitCode: 0 }));

    // 写失败（目录不可创建）：静默吞掉，绝不阻塞主链路。
    const broken = createVerifyTelemetryRecorder({ telemetryPath: `/dev/null/impossible-${Date.now()}/x.jsonl` });
    assert.doesNotThrow(() => broken({ verifyTier: 'V1' }, { exitCode: 0 }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveVerifyBudget → detectVerifyCommand：完整浏览器分支（public/views.mjs、src/server.mjs+public/app.mjs）展开为可执行段且 defaultRunTests 保持临时 HOME 隔离', async () => {
  const repoRoot = process.cwd();
  for (const [label, files, expectedTier, firstSeg] of [
    ['V2 未映射 UI', ['public/views.mjs'], 'V2', 'npm run test:base'],
    ['V3+UI', ['src/server.mjs', 'public/app.mjs'], 'V3', 'npm test'],
  ]) {
    const budget = resolveVerifyBudget({ declaredFiles: files, actualChangedFiles: [], repoRoot });
    assert.equal(budget.verifyTier, expectedTier, label);
    assert.ok(Array.isArray(budget.excludedBrowserSuites) && budget.excludedBrowserSuites.length === 1, label);
    assert.equal(budget.excludedBrowserSuites[0].suite, 'test/browser-notebooklm.spec.mjs', label);
    assert.ok(budget.reasons.some(r => r.startsWith('browser-suite-excluded:test/browser-notebooklm.spec.mjs:')), label);

    const detected = detectVerifyCommand(repoRoot, budget);
    assert.equal(detected.label, budget.command, `${label} 展开命令必须全部可执行、不回落整包 npm test`);
    assert.equal(detected.segments[0].label, firstSeg, label);
    assert.ok(detected.segments.length > 2, `${label} 应包含展开的确定性浏览器套件段`);
    assert.ok(detected.segments.every(seg => !seg.label.includes('test/browser-notebooklm.spec.mjs')), label);
  }

  // defaultRunTests 绝不放开真实 HOME，且结束后清理临时 HOME。
  const root = mkdtempSync(path.join(tmpdir(), 'dag-runtime-home-iso-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ private: true, type: 'module', scripts: { test: 'node check-home.mjs' } }));
    writeFileSync(path.join(root, 'check-home.mjs'), [
      "import { writeFileSync } from 'node:fs';",
      "writeFileSync('observed-home.txt', String(process.env.HOME ?? ''));",
    ].join('\n'));
    const res = await defaultRunTests(root, { budget: { verifyTier: 'V1', command: 'node check-home.mjs' } });
    assert.equal(res.exitCode, 0, res.tail);
    const observedHome = readFileSync(path.join(root, 'observed-home.txt'), 'utf8').trim();
    assert.ok(observedHome.length > 0 && observedHome !== process.env.HOME, '子进程不得收到真实 HOME');
    assert.ok(!existsSync(observedHome), 'defaultRunTests 结束后必须清理临时 HOME');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('startDagControllers.wake：高频并发唤醒合并去重，定向 rootRunId 不放大无关根链扫描与远端刷新', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-wake-coalesce-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const rootA = mkRoot(store, '/proj-a');
  const rootB = mkRoot(store, '/proj-b');
  const ticks = { [rootA.runId]: 0, [rootB.runId]: 0 };
  const mgr = startDagControllers({
    config: { root: dir },
    store,
    request: async () => ({}),
    wakeCoalesceMs: 15,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    build: async ({ rootRun }) => ({ async tick() { ticks[rootRun.runId] += 1; } }),
  });
  t.after(() => mgr.stop());
  await mgr.tickOnce();
  const baseA = ticks[rootA.runId];
  const baseB = ticks[rootB.runId];

  // 同批 8 次并发定向唤醒 rootA：共享一次合并唤醒，rootA 仅多跑 1 次 tick，无关 rootB 零扫描
  const promises = Array.from({ length: 8 }, () => mgr.wake({ reason: 'revive', rootRunId: rootA.runId }));
  assert.ok(promises.every(p => p === promises[0]), '同批高频并发唤醒必须共享同一合并承诺');
  await promises[0];
  assert.equal(ticks[rootA.runId], baseA + 1, '8 次并发唤醒合并后只执行 1 次 tick');
  assert.equal(ticks[rootB.runId], baseB, '定向唤醒不得放大无关根链扫描与远端刷新');

  // wakeDagControllers 辅助函数可安全处理 config._dagControllers 与空配置
  assert.equal(wakeDagControllers(null, { reason: 'noop' }), false);
  assert.equal(wakeDagControllers({ _dagControllers: mgr }, { reason: 'cancel', rootRunId: rootB.runId }), true);
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(ticks[rootB.runId], baseB + 1, 'wakeDagControllers 应定向唤醒 rootB');
  assert.equal(ticks[rootA.runId], baseA + 1, '唤醒 rootB 不得波及 rootA');
});

test('startDagControllers.notifyPrMerged（G5）：按仓库与 PR 号匹配活跃等待补丁发一次性定向信号，绝不外部改写 checkedAt', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-pr-merged-g5-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') });
  const rootA = store.createRun({
    project: '/proj-a', remoteUrl: 'https://github.com/owner/repo.git', baseBranch: 'main',
    planId: 'p-a', planDigest: 'd-a', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev',
    nodes: [mkNode('a'), { ...mkNode('integration-review'), integration_review: true, contract: { ...mkNode('integration-review').contract, files: [] } }],
  });
  const rootB = mkRoot(store, '/proj-b');
  const originalCheckedAt = 1_700_000_000_000;
  store.updateRun(rootA.runId, {
    publish: {
      nodes: {
        a: { state: 'accepted', slot: null },
        'integration-review': {
          state: 'waiting', slot: null, todo: null,
          waiting: {
            patchWait: true, runId: 'ir-run-1', role: 'dev',
            checkedAt: originalCheckedAt,
            patches: [{ prNumber: 88, repo: 'owner/repo', state: 'open', waitRunId: 'ir-run-1', targetNodeId: 'a', prUrl: 'https://github.com/owner/repo/pull/88' }],
          },
        },
      },
      reworkPatches: {
        'integration-review': [{ prNumber: 88, repo: 'owner/repo', state: 'open', waitRunId: 'ir-run-1', targetNodeId: 'a', prUrl: 'https://github.com/owner/repo/pull/88' }],
      },
    },
  });

  // 纯匹配函数校验
  assert.equal(matchActivePatchWaits(store.listRuns(), { repo: 'OWNER/REPO', prNumber: 88 }).length, 1);
  assert.equal(matchActivePatchWaits(store.listRuns(), { repo: 'other/repo', prNumber: 88 }).length, 0);

  const patchSignals = [];
  const ticks = { [rootA.runId]: 0, [rootB.runId]: 0 };
  const mgr = startDagControllers({
    config: { root: dir },
    store,
    request: async () => ({}),
    wakeCoalesceMs: 10,
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    build: async ({ rootRun }) => ({
      requestPatchCheck(sig) { patchSignals.push({ rootRunId: rootRun.runId, ...sig }); return true; },
      async tick() { ticks[rootRun.runId] += 1; },
    }),
  });
  t.after(() => mgr.stop());
  await mgr.tickOnce();
  const baseA = ticks[rootA.runId];
  const baseB = ticks[rootB.runId];

  // CLOSED / 未核验 / 仓库不匹配 / PR 号不匹配 → 均不唤醒
  assert.equal(mgr.notifyPrMerged({ repo: 'owner/repo', prNumber: 88, state: 'CLOSED', verified: true }).woken, false);
  assert.equal(mgr.notifyPrMerged({ repo: 'owner/repo', prNumber: 88, state: 'MERGED', verified: false }).woken, false);
  assert.equal(mgr.notifyPrMerged({ repo: 'other/repo', prNumber: 88, state: 'MERGED', verified: true }).woken, false);
  assert.equal(mgr.notifyPrMerged({ repo: 'owner/repo', prNumber: 99, state: 'MERGED', verified: true }).woken, false);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(patchSignals.length, 0);
  assert.equal(ticks[rootA.runId], baseA);
  assert.equal(ticks[rootB.runId], baseB);

  // 已核验 MERGED 命中活跃补丁 → 不外部改写 checkedAt，定向投递一次性信号并只唤醒 rootA
  const res = mgr.notifyPrMerged({ repo: 'owner/repo', prNumber: 88, state: 'MERGED', verified: true });
  assert.equal(res.woken, true);
  assert.equal(res.matched.length, 1);
  assert.equal(store.getRun(rootA.runId).publish.nodes['integration-review'].waiting.checkedAt, originalCheckedAt, '外部绝不得直接改写磁盘 checkedAt');
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(patchSignals.length, 1, '控制器应收到一次性定向核对信号');
  assert.equal(patchSignals[0].rootRunId, rootA.runId);
  assert.equal(patchSignals[0].nodeId, 'integration-review');
  assert.equal(patchSignals[0].prNumber, 88);
  assert.equal(ticks[rootA.runId], baseA + 1);
  assert.equal(ticks[rootB.runId], baseB, '补丁定向唤醒不得波及无关根链');

  // 独立巡检写盘 pr-review-chain-state.json（无 item.session 路径）也会在下一轮补发一次性定向信号且不重复触发
  writeFileSync(path.join(dir, 'pr-review-chain-state.json'), JSON.stringify({
    prs: {
      'owner/repo#fix-88': {
        number: 88, repo: 'owner/repo', done: true,
        pendingWake: { 'owner/repo#88:merged': { verdict: 'merged', repo: 'owner/repo' } },
      },
    },
    reported: {},
  }));
  await mgr.tickOnce();
  assert.equal(patchSignals.length, 2, '巡检落盘 merged 状态应触发一次定向核对信号');
  await mgr.tickOnce();
  assert.equal(patchSignals.length, 2, '同一 waitRunId+PR 的巡检状态不得重复触发信号');
});

test('startDagControllers（G6 空载安全退避）：无活跃根链且无待办时拉长轮询间隔，唤醒即恢复；存在待对账或终态收尾重试时不退避', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-idle-backoff-g6-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const directory = path.join(dir, 'dag-runs');
  const store = createRunStore({ directory });
  const deliveryStore = createDeliveryRecordStore({ file: deliveryRecordFile(directory) });

  // 1) 完全空载 → 拉长轮询间隔；wake 立即切回活跃间隔
  const scheduled = [];
  let cleared = 0;
  const mgr = startDagControllers({
    config: { root: dir },
    store,
    directory,
    deliveryStore,
    intervalMs: MIN_POLL_MS,
    idleIntervalMs: DEFAULT_IDLE_POLL_MS,
    wakeCoalesceMs: 0,
    request: async () => ({ runs: [] }),
    setIntervalFn: (fn, ms) => { const h = { fn, ms, unref() {} }; scheduled.push(h); return h; },
    clearIntervalFn: () => { cleared += 1; },
  });
  t.after(() => mgr.stop());
  assert.equal(scheduled[0].ms, MIN_POLL_MS, '启动初始间隔仍遵守 MIN_POLL_MS');
  await mgr.tickOnce();
  assert.ok(mgr.pollState().idleBackedOff, '空载首轮后应进入退避');
  assert.ok(mgr.pollState().pollIntervalMs > MIN_POLL_MS, '空载退避后轮询间隔必须大于基础间隔');
  assert.ok(cleared >= 1, '切换退避间隔前必须清理旧定时器');
  for (let i = 0; i < 6; i += 1) await mgr.tickOnce();
  assert.equal(mgr.pollState().pollIntervalMs, DEFAULT_IDLE_POLL_MS, '连续空载退避应收敛在上限');

  // 任意唤醒到达立即恢复基础间隔
  await mgr.wake({ reason: 'create' });
  assert.equal(mgr.pollState().pollIntervalMs, MIN_POLL_MS, '唤醒到达必须立即恢复活跃轮询间隔');
  assert.equal(mgr.pollState().idleBackedOff, false);
  mgr.stop();

  // 2) 反例 A：无活跃根链但存在未对账投递回执 → 不得进入空载退避；对账完成后才退避
  deliveryStore.record({ eventId: 'ev-pending-1', hubEventId: 901, enqueued: true, consumed: false, sessionWritten: false, targetSessionId: 'sid-1', project: '/p' });
  let hubRouted = false;
  const mgrDelivery = startDagControllers({
    config: { root: dir },
    store,
    directory,
    deliveryStore,
    intervalMs: MIN_POLL_MS,
    idleIntervalMs: DEFAULT_IDLE_POLL_MS,
    request: async () => (hubRouted ? { runs: [{ run: 501, state: 'done' }] } : { runs: [] }),
    schedulingSessions: { deliverDagMessage: async () => ({ delivered: true, targetSessionId: 'sid-1' }) },
    setIntervalFn: (fn, ms) => ({ fn, ms, unref() {} }),
    clearIntervalFn() {},
  });
  t.after(() => mgrDelivery.stop());
  await mgrDelivery.tickOnce();
  assert.equal(mgrDelivery.pollState().idleBackedOff, false, '存在未对账投递回执时不得进入空载退避');
  assert.ok(mgrDelivery.pollState().lastIdleBlockers.includes('pending-deliveries'));

  hubRouted = true;
  await mgrDelivery.tickOnce();
  assert.equal(mgrDelivery.pollState().idleBackedOff, true, '投递回执全部对账完成后应进入空载退避');
  mgrDelivery.stop();

  // 3) 反例 B：终态根链存在终态报告重试待办或槽位回收失败 → 不得进入空载退避；收尾完成后才退避
  const dir2 = mkdtempSync(path.join(tmpdir(), 'dag-idle-terminal-g6-'));
  t.after(() => rmSync(dir2, { recursive: true, force: true }));
  const projDir = path.join(dir2, 'proj');
  mkdirSync(projDir, { recursive: true });
  const store2 = createRunStore({ directory: path.join(dir2, 'dag-runs') });
  const termRoot = store2.createRun({
    project: projDir, mirrorPath: path.join(dir2, 'mirror'), planId: 'p-term', planDigest: 'd',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')],
  });
  store2.finishRoot(termRoot.runId, 'done');

  let slotPruneOk = false;
  let reportDone = false;
  const mgrTerm = startDagControllers({
    config: { root: dir2 },
    store: store2,
    directory: path.join(dir2, 'dag-runs'),
    intervalMs: MIN_POLL_MS,
    idleIntervalMs: DEFAULT_IDLE_POLL_MS,
    finalReportCutoff: false,
    request: async () => ({}),
    removeSlots: async () => {
      if (!slotPruneOk) throw new Error('worktree busy');
      return { removed: [1], kept: [] };
    },
    deliverFinalReport: async () => (reportDone
      ? { ok: true, reportWritten: true, artifactsRegistered: true, messageDelivered: true }
      : { ok: true, pending: true, reportWritten: true, artifactsRegistered: true, messageDelivered: false }),
    setIntervalFn: (fn, ms) => ({ fn, ms, unref() {} }),
    clearIntervalFn() {},
    log() {},
  });
  t.after(() => mgrTerm.stop());
  await mgrTerm.tickOnce();
  assert.equal(mgrTerm.pollState().idleBackedOff, false, '槽位回收失败且终态报告待补投时不得进入空载退避');
  assert.ok(mgrTerm.pollState().lastIdleBlockers.includes('pending-terminal-work'));

  slotPruneOk = true;
  await mgrTerm.tickOnce();
  assert.equal(mgrTerm.pollState().idleBackedOff, false, '终态报告仍待补投时不得进入空载退避');

  reportDone = true;
  await mgrTerm.tickOnce();
  assert.equal(mgrTerm.pollState().idleBackedOff, true, '槽位回收与终态报告均完成后应进入空载退避');
});

test('shared-hub-db：createDagCardChannel 与 deliverDagFinalReport 共享 1 条连接，stop() 释放且无 config.root 不抛错', async t => {
  closeAllSharedHubDbs();
  const { DatabaseSync } = await import('node:sqlite');
  const root = mkdtempSync(path.join(tmpdir(), 'dag-pool-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'dag-pool-proj-'));
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(root, { recursive: true, force: true });
    rmSync(project, { recursive: true, force: true });
  });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, rules: [] }));
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '21', JSON.stringify({ id: 21, state: 'open', title: 'DAG卡' }));
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('runs', '941', JSON.stringify({ id: 941, rule: '开发', agent: 'claude', state: 'done', created_at: '2027-01-02T00:00:00Z', finished_at: '2027-01-02T00:01:00Z' }));
  db.close();

  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rootRun = store.createRun({ project, planId: 'p-pool', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('n1')] });
  const child = store.createNodeRun(rootRun.runId, { nodeId: 'n1', role: 'dev' });
  store.claim(child.runId, { slot: 1 });
  store.updateRun(child.runId, { hub: { hubRunId: 1, hubRun: 941 } });
  store.advance(child.runId, { advanceId: `${child.runId}:n1:dev:1:1`, runId: child.runId, nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, outcome: 'done', detail: { prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/1', commit: 'abc', tests: 'ok' } });
  store.finishRoot(rootRun.runId, 'done');

  const config = {
    root,
    rulesFile: path.join(root, 'rules.json'),
    hubUrl: 'http://127.0.0.1:9',
    ownerKey: 'k',
    hubSnapshot: { readSnapshot: async () => ({ state: { cards: [], recentCards: [] } }) },
  };
  const cards = createDagCardChannel({ config, request: async () => ({}) });
  assert.equal((await cards.list()).length, 1);
  await deliverDagFinalReport({ rootRun: store.getRun(rootRun.runId), store, config, request: async () => ({}), deliverMessage: async () => {} });
  assert.equal(sharedHubDbStats().count, 1, '卡片通道与终态报告共享同一条 hub.db 只读连接');

  const mgr = startDagControllers({
    config,
    store,
    directory: path.join(root, 'dag-runs'),
    intervalMs: MIN_POLL_MS,
    finalReportCutoff: false,
    request: async () => ({}),
    setIntervalFn: (fn, ms) => ({ fn, ms, unref() {} }),
    clearIntervalFn() {},
    log() {},
  });
  mgr.stop();
  assert.equal(sharedHubDbStats().count, 0, 'startDagControllers.stop() 应释放共享只读句柄');

  // 缺省 config.root 时 stop() 不得抛 ERR_INVALID_ARG_TYPE
  const mgrNoRoot = startDagControllers({
    config: {},
    store,
    directory: path.join(root, 'dag-runs'),
    intervalMs: MIN_POLL_MS,
    finalReportCutoff: false,
    request: async () => ({}),
    setIntervalFn: (fn, ms) => ({ fn, ms, unref() {} }),
    clearIntervalFn() {},
    log() {},
  });
  assert.doesNotThrow(() => mgrNoRoot.stop(), '缺省 config.root 时 stop() 应安全返回');
});
