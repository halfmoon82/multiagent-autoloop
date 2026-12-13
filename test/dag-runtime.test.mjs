// #54 生产装配：Hub 适配（经 /v1/events，不起 ACP）、启动恢复、有界轮询、blocked 证据。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { createController } from '../src/dag-controller.mjs';
import { createBlockedEvidence, createHubAdapter, createDagRuntime, dagEventType, defaultRunTests, startDagControllers, MIN_POLL_MS } from '../src/dag-runtime.mjs';
import { designContractDigest } from '../src/design-baseline.mjs';
import { ensureMirror } from '../src/dag-mirror.mjs';
import { buildRules } from '../src/platform-models.mjs';
import { createCrossPlatformApproachChooser } from '../src/dag-approach.mjs';
import { resolveWorkerLaunch } from '../src/console-acp-worker.mjs';
import { dagPlatformEventType } from '../src/dag-routing.mjs';
import { makeRepo, sh } from './helpers-git.mjs';
import { mkNode, setup } from './dag-fakes.mjs';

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
    const { calls, request } = recorder({ 'GET /v1/state': {} });
    await createBlockedEvidence({ config: {}, request })({ run: {} });
    const state = calls.find(c => c.p === '/v1/state' && c.method === 'GET');
    assert.equal(state.auth, undefined, 'state 读取保持 owner 默认');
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
  const ok = createBlockedEvidence({ request: recorder({ 'GET /v1/state': {} }).request, config: {} });
  assert.equal((await ok({ run: {} })).blocked, false);
  const down = createBlockedEvidence({ request: recorder({ 'GET /v1/state': new Error('down') }).request, config: {} });
  await assert.rejects(() => down({ run: {} }));
});

const mkRoot = (store, project = '/proj') => store.createRun({ project, planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')] });

test('runtime heartbeat refreshes while publisher verification is still in flight', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let release;
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  const mgr = startDagControllers({ config: { root: s.directory }, store: s.store, request: async () => ({}),
    build: async () => s.ctl, setIntervalFn: () => ({ unref() {} }), clearIntervalFn() {} });
  let finished = false;
  const tick = mgr.tickOnce().then(() => { finished = true; });
  try {
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(finished, true);
    const lock = path.join(s.directory, `${s.root.runId}.controller.lock`);
    utimesSync(lock, new Date(1000), new Date(1000));
    await mgr.tickOnce();
    assert.ok(statSync(lock).mtimeMs > 1000);
    assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
    assert.ok(s.ctl.snapshot().nodes.a.verifying);
  } finally { release?.({ ok: true }); await tick; mgr.stop(); }
});

test('startDagControllers wakes tickOnce automatically when async verification settles', async () => {
  const s = setup([mkNode('a')]);
  let release;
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
    for (let i = 0; i < 50 && !s.hub.last('a', 'review'); i++) await new Promise(resolve => setImmediate(resolve));
    assert.ok(s.hub.last('a', 'review'), 'verify settlement must wake tickOnce without waiting for poll timer');
    assert.equal(s.store.getRun(s.root.runId).publish.nodes.a.verifying, undefined);
  } finally { release?.({ ok: true }); mgr.stop(); }
});

test('overlapping tickOnce calls coalesce into a trailing run, including calls during that rerun', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-rerun-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(dir, 'dag-runs') }); mkRoot(store);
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
  const listRuns = store.listRuns.bind(store); let wake = true;
  store.listRuns = () => {
    if (wake) { wake = false; mgr.tickOnce(); }
    return listRuns();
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
  let notifyVerify;
  const verifySettled = new Promise(resolve => { notifyVerify = resolve; });
  const ctl = await createDagRuntime({ rootRun: root, config: {}, store, request, gh, runTests: async () => ({ exitCode: 0 }), verifyDesign, readToken: async () => 'test-gh-token', onVerifySettled: () => notifyVerify?.() });
  await ctl.tick();
  const slotDir = path.join(mirror.mirrorPath, '.worktrees', `dag-${root.runId}-slot-1`);
  mkdirSync(path.join(slotDir, 'src'), { recursive: true }); writeFileSync(path.join(slotDir, 'src', 'a.mjs'), 'export const a = 1;\n');
  await ctl.tick();
  assert.equal(ctl.snapshot().nodes.a.state, 'dev');
  assert.ok(ctl.snapshot().nodes.a.verifying);
  if (ctl.snapshot().nodes.a.verifying) {
    await verifySettled;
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
    store.advance(run.runId, { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: 'a', role: 'dev', generation: run.generation, attempt: run.attempt, outcome: 'failed' });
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

test('getRun 畸形回执附带只读脱敏元数据且不破坏既有 deepEqual 与状态机判定', async () => {
  const raw = `plain text without advanceId Authorization: Bearer secret_bearer_999 https://user:pw_secret@example.test/hook ${'z'.repeat(200)}`;
  const outcomes = [{ event: 5, runs: [{ run: 12, state: 'nothing', events: [{ type: 'dag.node.advance', detail: raw }] }] }];
  const { request } = recorder({ 'GET /v1/events/5': () => outcomes[0] });
  const out = await createHubAdapter({ config: {}, request }).getRun(5);
  assert.equal(out.status, 'done');
  assert.equal(out.hubState, 'nothing');
  assert.deepEqual(out.receipts, [{ malformed: true }], '既有枚举键形状保持不变');
  assert.equal(out.receipts[0].rawLength, raw.length);
  assert.ok(typeof out.receipts[0].sample === 'string' && out.receipts[0].sample.length > 0 && out.receipts[0].sample.length <= 160);
  assert.ok(!out.receipts[0].sample.includes('secret_bearer_999'));
  assert.ok(!out.receipts[0].sample.includes('pw_secret'));
});

test('defaultRunTests 采集 stderr+stdout、超时信号、<=2000 字截断脱敏，且单测失败时 UI 设计验证标为 not-run', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'dag-run-tests-stderr-'));
  try {
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true,
      type: 'module',
      scripts: {
        test: 'node -e "process.stdout.write(\'STDOUT-PAD-\' + \'o\'.repeat(1600) + \'\\nstdout-tail-marker\\n\'); process.stderr.write(\'Authorization: Bearer stderr_secret_tok\\nhttps://u:url_pw@example.test/p\\n\' + \'e\'.repeat(1400) + \'\\nAssertionError: expected stderr stack visible\\n\'); process.exit(2);"',
      },
    }));
    const failed = await defaultRunTests(root);
    assert.equal(failed.exitCode, 2);
    assert.ok(failed.tail.length <= 2000, `tail 必须 <= 2000 字符，实际 ${failed.tail.length}`);
    assert.match(failed.tail, /^\[verify\] npm test \(exit=2\)/);
    assert.match(failed.tail, /AssertionError: expected stderr stack visible/, '必须保留 stderr 关键断言栈尾部');
    assert.ok(!failed.tail.includes('stderr_secret_tok'), 'stderr 凭据必须脱敏');
    assert.ok(!failed.tail.includes('url_pw'), 'URL 凭据必须脱敏');

    writeFileSync(path.join(root, 'package.json'), JSON.stringify({
      private: true,
      type: 'module',
      scripts: {
        test: 'node -e "process.stderr.write(\'hanging before timeout\\n\'); setTimeout(() => {}, 10000);"',
      },
    }));
    const timed = await defaultRunTests(root, { timeoutMs: 1200 });
    assert.notEqual(timed.exitCode, 0);
    assert.equal(timed.timedOut, true);
    assert.match(timed.tail, /^\[verify\] npm test \(exit=\d+, timeout\/signal=/);
    assert.match(timed.tail, /hanging before timeout/);
    assert.ok(timed.tail.length <= 2000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  // 端到端接线：UI 节点前置单测失败短路时，verifyDesign 不执行，designStatus/designEvidenceState 显式标为 not-run 且提示词写明
  const { project, remote } = makeRepo();
  const stateRoot = mkdtempSync(path.join(tmpdir(), 'dag-runtime-notrun-'));
  try {
    const mirror = await ensureMirror({ root: stateRoot, remoteUrl: remote, baseBranch: 'main' });
    const store = createRunStore({ directory: path.join(stateRoot, 'dag-runs') });
    const designBaseline = {
      designDigest: 'a'.repeat(64),
      manifestPath: 'docs/design/demo/design-manifest.json',
      manifest: { schema: 1, designId: 'demo', artifacts: [{ path: 'docs/design/demo/reference.png', sha256: 'b'.repeat(64) }], surfaces: [{ id: 'overview', route: '/', viewports: ['1440x900'], states: ['normal'], interactions: [], referencePaths: ['docs/design/demo/reference.png'] }] },
      readOnlyPaths: ['docs/design/demo/design-manifest.json', 'docs/design/demo/reference.png'],
    };
    const ui = mkNode('a');
    ui.contract.design = { surfaceIds: ['overview'] };
    const rootRun = store.createRun({
      project, remoteUrl: remote, mirrorPath: mirror.mirrorPath, baseBranch: mirror.baseBranch, baseCommit: mirror.baseCommit,
      planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
      nodeId: ROOT_NODE, role: 'dev', nodes: [ui], designBaseline,
    });
    const dispatched = [];
    let eventNo = 0;
    const request = async (_cfg, p, opts = {}) => {
      if (p === '/v1/events' && opts.method === 'POST') {
        const ev = ++eventNo;
        dispatched.push({ event: ev, detail: JSON.parse(opts.body.detail) });
        return { event: ev };
      }
      if (p === '/v1/events/1') {
        const current = store.listRuns().find(item => item.nodeId === 'a' && item.attempt === 1);
        const receipt = { advanceId: current.expectedAdvanceId, runId: current.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
        return { event: 1, runs: [{ run: 1, state: 'done', events: [{ type: 'dag.a.advance', detail: JSON.stringify(receipt) }] }] };
      }
      return { runs: [] };
    };
    const gh = { async findPr() { return null; }, async createPr() { return 'https://gh/pr/1'; }, async closePr() {} };
    let designCalls = 0;
    const verifyDesign = async () => { designCalls++; return { ok: true }; };
    const runTests = async () => ({ exitCode: 1, command: 'npm test', tail: '[verify] npm test (exit=1)\n[stderr]\nReferenceError: brokenUi is not defined' });
    let notifyVerify;
    const verifySettled = new Promise(resolve => { notifyVerify = resolve; });
    const ctl = await createDagRuntime({ rootRun, config: { root: stateRoot }, store, request, gh, runTests, verifyDesign, readToken: async () => 'test-gh-token', sharedDeps: null, onVerifySettled: () => notifyVerify?.() });
    await ctl.tick();
    const slotDir = path.join(mirror.mirrorPath, '.worktrees', `dag-${rootRun.runId}-slot-1`);
    mkdirSync(path.join(slotDir, 'src'), { recursive: true });
    writeFileSync(path.join(slotDir, 'src', 'a.mjs'), 'export const a = 1;\n');
    await ctl.tick();
    if (ctl.snapshot().nodes.a.verifying) {
      await verifySettled;
      await ctl.tick();
    }
    assert.equal(designCalls, 0, '单测未过短路时不得调用 verifyDesign');
    const snap = ctl.snapshot().nodes.a;
    assert.equal(snap.designStatus, 'not-run');
    assert.equal(snap.designEvidenceState, 'not-run');
    assert.equal(snap.designConformance, false);
    assert.equal(dispatched.length, 2, 'verify-failed 后应重派 dev attempt 2');
    const rawPrompt = dispatched[1].detail.prompt;
    assert.ok(JSON.stringify(dispatched[1].detail).length <= 4000, 'Hub 事件 detail 严守 4000 字符上限');
    const promptPathMatch = /阅读此文件再动手[^：]*：(.+)$/.exec(rawPrompt);
    const retryPrompt = promptPathMatch ? readFileSync(promptPathMatch[1].trim(), 'utf8') : rawPrompt;
    assert.match(retryPrompt, /designVerify:\s*not-run（因前置单测未通过未执行）/);
    assert.match(retryPrompt, /ReferenceError: brokenUi is not defined/);
  } finally {
    rmSync(stateRoot, { recursive: true, force: true });
  }
});
