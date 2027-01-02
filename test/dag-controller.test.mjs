import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkNode, setup, fakeRt, fakeWip, fakePublisher, FakeHub } from './dag-fakes.mjs';
import { designContractDigest } from '../src/design-baseline.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore, evaluateAdvance, isTerminal } from '../src/dag-run.mjs';
import { createPublisher } from '../src/dag-publish.mjs';

const six = () => ['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map(id => mkNode(id));

test('steady polling reads DAG runs asynchronously while a device request can complete', { timeout: 6000 }, async t => {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const s = setup([mkNode('n1'), mkNode('n2')]);
  await s.ctl.tick();
  s.claimAll();

  const deviceAuth = createDeviceStore();
  const { deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding().token, name: 'Mac regression', platform: 'macOS',
  });
  const server = createConsoleServer({ host: '127.0.0.1', deviceAuth }, false);
  const url = await listen(server);
  t.after(() => close(server));

  const readStarted = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const list = s.store.readRuns;
  t.mock.method(s.store, 'readRuns', async () => {
    readStarted.resolve();
    await resume.promise;
    return list();
  });
  const syncRead = t.mock.method(s.store, 'listRuns', () => { throw new Error('synchronous history scan'); });
  const query = t.mock.method(s.hub, 'getRun');
  const tick = s.ctl.tick();
  try {
    const first = await Promise.race([tick.then(() => 'tick'), readStarted.promise.then(() => 'read')]);
    assert.equal(first, 'read');
    const response = await fetch(`${url}/api/mobile/session`, {
      headers: { 'x-device-token': deviceToken }, signal: AbortSignal.timeout(2000),
    });
    assert.equal(response.status, 200);
    await response.json();
  } finally {
    resume.resolve();
    await tick;
  }
  assert.equal(syncRead.mock.callCount(), 0);
  assert.equal(query.mock.callCount(), 2);
});

// 驱动一个节点从开发回执到 accepted（两个 tick）。
async function accept(s, id) {
  s.claimAll(); s.receipt(id, 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt(id, 'review', 'accepted'); await s.ctl.tick();
}

test('6 个 ready 先派 5 个槽位，一个节点 accepted 后补第 6 个', async () => {
  const s = setup(six());
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 5);
  assert.deepEqual(s.hub.dispatched.map(d => d.slot).sort(), [1, 2, 3, 4, 5]);
  await s.ctl.tick(); assert.equal(s.hub.dispatched.length, 5, '重复 tick 不重复派发');
  await accept(s, 'n1');
  assert.ok(s.hub.last('n6'), '空出名额后补派 n6');
  assert.equal(s.hub.last('n6').slot, s.hub.last('n1').slot, '复用被释放的槽位');
  assert.deepEqual(s.publisher.calls.filter(c => c[0] === 'merge').map(c => c[1]), ['n1']);
});

test('并行审阅：n1 开发完成即进入审阅，不等 n2', async () => {
  const s = setup(six());
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'done'); await s.ctl.tick();
  const review = s.hub.last('n1', 'review');
  assert.ok(review); assert.equal(review.slot, s.hub.last('n1').slot, '审阅在节点同一槽位');
  assert.equal(s.runOf('n2').status, 'claimed', 'n2 不受影响');
  assert.deepEqual(s.publisher.calls.map(c => c[0]).slice(0, 2), ['commitPr', 'verify']);
});

test('单节点失联：unknown 不可取消，15 分钟后隔离槽位，节点以新 attempt 换槽继续', async () => {
  const s = setup(six().slice(0, 2));
  await s.ctl.tick(); s.claimAll();
  const first = s.hub.last('n1'); const run1 = s.runOf('n1');
  s.hub.set(first.id, { status: 'unknown' });
  await s.ctl.tick();
  assert.equal(s.runOf('n1').status, 'unknown');
  assert.equal(s.hub.dispatched.length, 2, '观察期内不重复派发');
  s.clock.t += 16 * 60 * 1000; await s.ctl.tick();
  assert.equal(s.store.getRun(run1.runId).quarantine, true);
  assert.ok(!s.hub.cancelled.includes(first.id), 'unknown 不可取消');
  const retry = s.hub.last('n1');
  assert.notEqual(retry.id, first.id); assert.notEqual(retry.slot, first.slot, '不重派到隔离槽位');
  assert.equal(s.runOf('n1').attempt, 2);
  // 旧 run 晚到回执作废
  const late = s.store.advance(run1.runId, { advanceId: run1.expectedAdvanceId, runId: run1.runId, nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, outcome: 'done' });
  assert.equal(late.verdict, 'stale');
});

test('1 个隔离 + 多 ready：隔离槽位仍占名额，不被复用', async () => {
  const s = setup(['n1', 'n2', 'n3', 'n4', 'n5', 'n6', 'n7', 'n8', 'n9'].map(id => mkNode(id)));
  await s.ctl.tick(); s.claimAll();
  const slot1 = s.hub.last('n1').slot;
  s.hub.set(s.hub.last('n1').id, { status: 'unknown' }); await s.ctl.tick();
  s.clock.t += 16 * 60 * 1000; await s.ctl.tick();
  for (const id of ['n2', 'n3', 'n4', 'n5']) await accept(s, id);
  const after = s.hub.dispatched.slice(5);
  assert.ok(after.every(d => d.slot !== slot1), '后续派发从不使用隔离槽位');
  assert.ok(after.some(d => d.run.nodeId === 'n8'));
  assert.ok(!s.hub.last('n9'), '1 个隔离 + 4 个运行 = 5，n9 等待');
});

test('blocked 隔离：blocked_unknown 的硬依赖后代暂停，无关节点继续（存量 run 注入）', async () => {
  const s = setup([mkNode('a'), mkNode('b', ['a']), mkNode('c')]);
  await s.ctl.tick(); s.claimAll();
  await s.blockNow('a', 'dev'); // 存量 blocked_unknown（回执韧性后状态机不再产生）
  assert.equal(s.runOf('a').status, 'blocked_unknown');
  await s.ctl.tick();
  assert.ok(!s.hub.last('b'), '后代暂停');
  await accept(s, 'c');
  assert.equal(s.ctl.snapshot().nodes.c.state, 'accepted');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'blocked');
});

test('3 次失败先换打法（generation+1，记录原因与 WIP），换打法仍失败才 gate', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'rework'); await s.ctl.tick(); }
  assert.equal(s.runOf('a').generation, 2, '第 3 次失败后换打法而非 gate');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.ok(s.store.getRun(s.root.runId).publish.approachChanges.length === 1);
  assert.ok(s.wip.calls.some(c => c[0] === 'save'), '换打法前保存 WIP');
  for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'rework'); await s.ctl.tick(); }
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  assert.deepEqual(s.ctl.snapshot().slots, {}, 'gate 后槽位释放');
});

test('同节点失败重派保留槽位与改动（不触发 release）', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const slot = s.hub.last('a').slot;
  s.receipt('a', 'dev', 'failed'); await s.ctl.tick();
  assert.equal(s.runOf('a').attempt, 2);
  assert.equal(s.hub.last('a').slot, slot);
  assert.ok(!s.wip.calls.some(c => c[0] === 'release'));
});

// ---- #54 重启恢复回归：控制器进程重建后只靠 run.json 恢复 ----
import { createController, reviveNode, PATCH_WAIT_UNREGISTERED_GRACE_MS } from '../src/dag-controller.mjs';
import { findDagStalls } from '../src/dag-stall.mjs';
import { buildDagProgressView } from '../src/overview-progress.mjs';
const restart = (s, extra = {}) => createController({ store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip, publisher: s.publisher, now: () => s.clock.t, ...extra });

for (const { state, answer, choice, options, reply, explicit } of [
  { state: 'decided', answer: '按原方案继续\n保留现有设置', reply: '按原方案继续\n保留现有设置' },
  { state: 'resolved', choice: 0, options: ['只修复续接', '暂停'], reply: '只修复续接', explicit: true },
]) {
  test(`主人决策卡提前复活并在重启及重试后保留答复（${reply}）`, async t => {
    const card = { id: 446, state: 'open', title: '接下来怎么做？', text: `API_KEY=fixture-secret ${'问'.repeat(900)}` };
    const cards = { list: async () => [card], resolve: async () => {} };
    const s = setup([mkNode('a')], { cards });
    t.after(() => rmSync(s.directory, { recursive: true, force: true }));
    await s.ctl.tick(); s.claimAll();
    const first = s.runOf('a');
    if (!explicit) {
      card.run_id = 13305;
      s.hub.set(first.hub.hubRunId, { hubRun: card.run_id });
    }
    const dueAt = new Date(s.clock.t + 24 * 3600_000).toISOString();
    s.receipt('a', 'dev', 'waiting', { detail: { anchor: 'owner-decision', dueAt, reason: '等本人确认', ...(explicit ? { cardId: '446' } : {}) } });
    await s.ctl.tick();
    const parked = s.ctl.snapshot().nodes.a;
    assert.equal(parked.state, 'waiting');
    assert.equal(parked.slot, null);
    Object.assign(card, { state, answer, choice, options });
    const ctl = restart(s, { cards }); await ctl.tick();
    const second = s.runOf('a');
    assert.equal(second.attempt, 2);
    assert.equal(parked.waiting.anchor, 'owner-decision');
    assert.equal(parked.waiting.cardId, explicit ? 446 : null);
    assert.equal(parked.waiting.hubRunId, card.run_id ?? null);
    assert.equal(parked.waiting.rootRunId, s.root.runId);
    assert.equal(parked.waiting.nodeId, 'a');
    assert.ok(s.hub.last('a').prompt.includes(`主人决策卡 #446 已答复（请严格按此决定继续推进，勿重复发卡）：${reply}`));
    const saved = s.store.getRun(s.root.runId).publish.nodes.a;
    assert.deepEqual(saved.revivedCardIds, [446]);
    assert.equal(saved.lastOwnerDecision.answerText, reply);
    assert.ok(saved.lastOwnerDecision.question.length <= 800);
    assert.ok(!JSON.stringify(saved.lastOwnerDecision).includes('fixture-secret'));
    assert.deepEqual(second.ownerDecision, saved.lastOwnerDecision);

    s.claimAll(); s.receipt('a', 'dev', 'failed');
    await restart(s, { cards }).tick();
    assert.equal(s.runOf('a').attempt, 3);
    assert.ok(s.hub.last('a').prompt.includes(reply));
    s.claimAll(); s.receipt('a', 'dev', 'waiting', { detail: { anchor: 'owner-decision', cardId: 446, dueAt, reason: '等本人确认' } });
    await restart(s, { cards }).tick(); await ctl.tick();
    assert.equal(s.runOf('a').attempt, 3, '已消费卡片在控制器重启后也不能再次复活节点');
  });
}

test('只用本轮卡片复活，槽位或并发满时跨重启保留答复', async t => {
  const lane = { lane: 'dag-n1', project: '/proj', state: 'decided' };
  const listed = [];
  const cards = { list: async () => listed, resolve: async () => {} };
  const nodes = six();
  const s = setup(nodes, { cards });
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));
  await s.ctl.tick(); s.claimAll();
  const first = s.runOf('n1');
  s.hub.set(first.hub.hubRunId, { hubRun: 13305 });
  const otherRoot = 'dagrun-other-root';
  listed.push(
    { ...lane, id: 501, rootRunId: otherRoot, createdAt: first.createdAt, answer: '另一条 DAG' },
    { ...lane, id: 502, createdAt: new Date(Date.parse(first.createdAt) - 1).toISOString(), answer: '上一轮答复' },
    { ...lane, id: 503, run_id: 13306, createdAt: first.createdAt, answer: '另一个轮次的答复' },
    { ...lane, id: 504, createdAt: first.createdAt, state: 'open', answer: '未确认' },
    { ...lane, id: 506, key: 'run:13307:ask:1', createdAt: first.createdAt, answer: '另一条 DAG 的答复' },
  );
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'owner-decision', dueAt: new Date(s.clock.t + 24 * 3600_000).toISOString(), reason: '等本人确认' } });
  await s.ctl.tick();
  assert.equal(s.runOf('n1').runId, first.runId);
  assert.equal(s.ctl.snapshot().nodes.n1.todo, null);
  assert.ok(s.hub.last('n6'), '其他节点占用已释放槽位');
  s.clock.t += 24 * 3600_000;
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n1.todo.reason, 'waiting-due');
  listed.push({ ...lane, id: 505, created_at: first.createdAt, answer: { text: '按这次答复继续' } });
  await s.ctl.tick();
  const todo = s.store.getRun(s.root.runId).publish.nodes.n1.todo;
  assert.equal(todo?.cardId, 505);
  assert.equal(todo.answerText, '按这次答复继续');
  s.ctl.revive('n1', 'blocked-resolved', { evidence: '确认可继续' });
  assert.deepEqual(s.store.getRun(s.root.runId).publish.nodes.n1.todo, todo);
  listed.length = 0;
  let limit = 5;
  const throttle = { refresh: () => ({ enabled: true, limit }) };
  const limited = restart(s, { cards, throttle }); await limited.tick();
  s.claimAll(); s.receipt('n2', 'dev', 'done'); await limited.tick();
  s.claimAll(); s.receipt('n2', 'review', 'accepted');
  limit = 4;
  await limited.tick();
  assert.equal(limited.snapshot().nodes.n2.state, 'accepted');
  assert.deepEqual(limited.snapshot().nodes.n1.todo, todo);
  await restart(s, { cards }).tick();
  assert.equal(s.runOf('n1').attempt, 2);
  assert.ok(s.hub.last('n1').prompt.includes(todo.answerText));
});

test('旧停靠记录从原回执找回决策卡，派发中断后收养已写盘的轮次', async t => {
  const listed = [];
  const cards = { list: async () => listed, resolve: async () => {} };
  const s = setup([mkNode('a')], { cards });
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));
  await s.ctl.tick(); s.claimAll();
  const first = s.runOf('a');
  s.hub.set(first.hub.hubRunId, { hubRun: 13305 });
  const dueAt = new Date(s.clock.t + 24 * 3600_000).toISOString();
  s.receipt('a', 'dev', 'waiting', { detail: { anchor: 'owner-decision', dueAt, reason: '等本人确认' } });
  await s.ctl.tick();
  const { nodes } = s.store.getRun(s.root.runId).publish;
  for (const key of ['anchor', 'cardId', 'hubRunId', 'rootRunId', 'nodeId', 'attemptStartedAt']) delete nodes.a.waiting[key];
  s.store.updateRun(s.root.runId, { publish: { nodes } });
  assert.equal(s.store.getRun(first.runId).hub.hubRun, undefined, '旧记录只保存了 Hub 派发事件号');
  listed.push({ id: 446, key: 'run:13305:ask:1', state: 'decided', answer: '恢复派发' });
  const createAttempt = s.store.createAttempt;
  const interrupted = t.mock.method(s.store, 'createAttempt', (...args) => {
    createAttempt(...args);
    throw new Error('interrupted after persisting attempt');
  });
  await restart(s, { cards }).tick();
  interrupted.mock.restore();
  const queued = s.runOf('a');
  assert.equal(queued.attempt, 2);
  assert.equal(queued.status, 'queued');
  assert.equal(s.hub.dispatched.length, 1);
  await restart(s, { cards }).tick();
  assert.equal(s.runOf('a').runId, queued.runId);
  assert.equal(s.hub.dispatched.length, 2);
  assert.ok(s.hub.last('a').prompt.includes('恢复派发'));
});

const turn = () => new Promise(resolve => setImmediate(resolve));

test('slow verifies are bounded to two while reviewed nodes merge and ready nodes dispatch', { timeout: 5000 }, async () => {
  const s = setup([mkNode('slow'), mkNode('second'), mkNode('queued'), mkNode('fast'), mkNode('next', ['fast'])]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('fast', 'dev', 'done'); await s.ctl.tick();
  const releases = []; const started = []; let cleaning = false;
  s.publisher.verify = input => cleaning ? Promise.resolve({ ok: true }) : new Promise(resolve => { started.push(input.nodeId); releases.push(() => resolve({ ok: true })); });
  for (const id of ['slow', 'second', 'queued']) s.receipt(id, 'dev', 'done');
  s.receipt('fast', 'review', 'accepted');
  try {
    await s.ctl.tick(); // Must finish while both verification promises are still pending.
    assert.deepEqual(started, ['slow', 'second']);
    assert.equal(s.ctl.snapshot().nodes.queued.state, 'dev');
    assert.ok(s.ctl.snapshot().nodes.queued.verifying?.commit, 'queued verification persists verifying metadata');
    const view = buildDagProgressView(s.store.getRun(s.root.runId));
    assert.ok(view.nodes.every(node => node.status.kind !== 'unknown' && node.status.label !== '未知状态'), 'verifying nodes must not regress console/mobile view to unknown state');
    assert.equal(s.ctl.snapshot().nodes.fast.state, 'accepted');
    assert.ok(s.hub.last('next'), 'newly ready node dispatches in the same tick');
    await s.ctl.tick();
    assert.equal(started.length, 2, 'in-flight verification is not duplicated');
    releases.shift()(); await turn(); await s.ctl.tick();
    assert.deepEqual(started, ['slow', 'second', 'queued']);
    assert.ok(s.hub.last('slow', 'review'));
  } finally { cleaning = true; for (const release of releases) release(); }
});

test('critical memory limits verification to one; queued verification does not burn attempts', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a'), mkNode('b'), mkNode('c')]);
  let critical = true;
  const ctl = createController({ store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip, publisher: s.publisher,
    throttle: { refresh: () => ({ enabled: true, limit: 3, phase: critical ? 'degraded' : 'normal', monitor: { level: critical ? 'critical' : 'normal' } }) } });
  await ctl.tick(); s.claimAll();
  for (const id of ['a', 'b', 'c']) s.receipt(id, 'dev', 'done');
  const releases = []; const started = []; let cleaning = false;
  s.publisher.verify = input => cleaning ? Promise.resolve({ ok: true }) : new Promise(resolve => { started.push(input.nodeId); releases.push(() => resolve({ ok: true })); });
  try {
    await ctl.tick(); // Verification remains pending under the critical-memory limit.
    assert.deepEqual(started, ['a']);
    await ctl.tick();
    assert.equal(s.runOf('b').attempt, 1);
    assert.equal(s.runOf('b').failures, 0);
    critical = false; await ctl.tick();
    assert.deepEqual(started, ['a', 'b']);
    critical = true; await ctl.tick();
    releases.shift()(); await turn(); await ctl.tick();
    assert.deepEqual(started, ['a', 'b'], 'existing verification stays alive, no new one starts');
    releases.shift()(); await turn(); await ctl.tick();
    assert.deepEqual(started, ['a', 'b', 'c']);
  } finally { cleaning = true; for (const release of releases) release(); }
});

test('persisted verifying state recovers the exact SHA without republishing or retrying development', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let release;
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  try {
    await s.ctl.tick();
    const saved = s.store.getRun(s.root.runId).publish.nodes.a;
    assert.equal(saved.state, 'dev');
    assert.equal(saved.verifying?.commit, saved.commit);
    assert.equal(typeof saved.verifying?.startedAt, 'number');
    let input;
    s.publisher.verify = async ctx => { input = ctx; return { ok: true, tests: { exitCode: 0 } }; };
    const ctl = restart(s); await ctl.tick();
    assert.equal(input.commit, saved.commit);
    assert.equal(s.publisher.calls.filter(call => call[0] === 'commitPr').length, 1);
    assert.equal(s.runOf('a').attempt, 1);
    assert.ok(s.hub.last('a', 'review'));
  } finally { release?.({ ok: true }); }
});

test('verify-failed retry includes bounded sanitized failure output, including secrets before the truncation edge', async () => {
  const s = setup([mkNode('a')]);
  const secrets = ['url-user-secret', 'url-query-secret', 'ghp_secret1234567890', 'sk-test-secret', 'bearer-secret', 'env-secret'];
  s.publisher.verify = async () => ({ ok: false, tests: { exitCode: 1,
    tail: `old-output-marker${'x'.repeat(5000)}\nhttps://url-user-secret:password@example.test/fail?token=url-query-secret\n${'ghp_secret1234567890'.repeat(200)}\nsk-test-secret\nAuthorization: Bearer bearer-secret\nAPI_KEY=env-secret\nAssertionError: expected 2, got 3` } });
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const prompt = s.hub.last('a', 'dev').prompt;
  assert.equal(s.runOf('a').attempt, 2);
  assert.match(prompt, /AssertionError: expected 2, got 3/);
  for (const secret of secrets) assert.ok(!prompt.includes(secret), secret);
  assert.ok(prompt.split('最多 2000 字符）：\n')[1].length <= 2000, 'failure output must be bounded');
  assert.ok(!prompt.includes('old-output-marker'));
});

test('cancel does not release a slot while its asynchronous verifier is using it', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let release;
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  try {
    await s.ctl.tick();
    s.ctl.cancel(); await s.ctl.tick();
    assert.equal(s.wip.calls.filter(call => call[0] === 'release').length, 0);
    assert.notEqual(s.ctl.snapshot().status, 'cancelled');
    release({ ok: true }); await turn(); await s.ctl.tick();
    assert.equal(s.ctl.snapshot().status, 'cancelled');
    assert.equal(s.ctl.snapshot().nodes.a.verifying, undefined);
    assert.equal(s.hub.last('a', 'review'), undefined, 'late completion cannot dispatch a reviewer');
  } finally { release?.({ ok: true }); }
});

test('async infrastructure errors recover verification on the same attempt without republishing', { timeout: 5000 }, async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let reject;
  s.publisher.verify = () => new Promise((resolve, fail) => { reject = fail; });
  await s.ctl.tick();
  reject(new Error('verifier process unavailable')); await turn();
  await s.ctl.tick();
  assert.match(s.ctl.snapshot().nodes.a.lastError, /verifier process unavailable/);
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.ok(s.ctl.snapshot().nodes.a.verifying);
  assert.equal(s.runOf('a').failures, 0);
  s.publisher.verify = async () => ({ ok: true });
  await s.ctl.tick();
  assert.ok(s.hub.last('a', 'review'));
  assert.equal(s.runOf('a').attempt, 1);
  assert.equal(s.publisher.calls.filter(call => call[0] === 'commitPr').length, 1);
});

test('persistent async verification infrastructure errors accumulate errorCount and preserve errorSince for stall detection', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  s.publisher.verify = () => new Promise((_, reject) => setImmediate(() => reject(new Error('verifier process unavailable'))));
  let ctl = s.ctl;
  await ctl.tick(); await turn();
  s.clock.t += 60_000;
  await ctl.tick(); await turn();
  const firstSince = ctl.snapshot().nodes.a.errorSince;
  assert.ok(Number.isFinite(firstSince), 'first harvested verify failure sets errorSince');
  assert.equal(ctl.snapshot().nodes.a.errorCount, 1);
  for (let i = 0; i < 10; i++) {
    if (i === 4) ctl = restart(s);
    s.clock.t += 60_000;
    await ctl.tick(); await turn();
    const node = ctl.snapshot().nodes.a;
    assert.match(node.lastError || '', /verifier process unavailable/, `tick ${i} must retain lastError while re-verifying`);
    assert.equal(node.errorSince, firstSince, `tick ${i} must preserve original errorSince`);
    assert.equal(node.errorCount, i + 2, `tick ${i} must increment errorCount`);
  }
  assert.equal(await ctl.releaseNode('a'), false, 'external releaseNode must not drop slot while verifying');
  const stalls = findDagStalls(s.store.listRuns(), { now: s.clock.t });
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].nodeId, 'a');
  assert.equal(stalls[0].since, firstSince);
  assert.equal(stalls[0].count, 11);
  s.publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 } });
  s.clock.t += 60_000;
  await ctl.tick();
  const settled = ctl.snapshot().nodes.a;
  assert.equal(settled.lastError, null);
  assert.equal(settled.errorSince, undefined);
  assert.equal(settled.errorCount, undefined);
  assert.equal(settled.verifying, undefined);
  assert.ok(s.hub.last('a', 'review'));
});

test('unstructured verification output is masked instead of serializing possible credentials', async () => {
  const s = setup([mkNode('a')]);
  s.publisher.verify = async () => ({ ok: false, tests: { exitCode: 1, tail: { token: 'private-fixture' } } });
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const prompt = s.hub.last('a', 'dev').prompt;
  assert.match(prompt, /failure output unavailable/);
  assert.ok(!prompt.includes('private-fixture'));
});

test('verify-failed retry masks non-HTTP credential URLs and command-line secrets', async () => {
  const s = setup([mkNode('a')]);
  const secrets = ['ssh-user-secret', 'ssh-password-secret', 'ftp-query-secret', 'flag-token-secret', 'flag-password-secret'];
  s.publisher.verify = async () => ({ ok: false, tests: { exitCode: 1,
    tail: `${'-'.repeat(65000)}\nssh://ssh-user-secret:ssh-password-secret@example.test/repo\nftp://example.test/log?token=ftp-query-secret\nrunner --access-token flag-token-secret --password "flag-password-secret"\nAssertionError: missing fixture` } });
  const t0 = Date.now();
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.ok(Date.now() - t0 < 300, 'verificationTail must stay linear on long dash runs');
  const prompt = s.hub.last('a', 'dev').prompt;
  assert.match(prompt, /AssertionError: missing fixture/);
  for (const secret of secrets) assert.ok(!prompt.includes(secret), secret);
});

// ---- Spec §2.4 structured-triage-and-timeout-rerun：瞬态超时/信号终止 → 同提交至多 1 次无模型完整复跑 ----

test('Spec §2.4：timedOut 验证瞬态失败 → 同 commit 无模型完整复跑 1 次目标验证档，通过即放行且不消耗模型重试', async () => {
  const s = setup([mkNode('a')]);
  const verifyInputs = [];
  let first = true;
  s.publisher.verify = async input => {
    verifyInputs.push(input);
    if (first) { first = false; return { ok: false, verifyTier: 'base', command: 'npm run test:base', tests: { exitCode: 124, timedOut: true } }; }
    return { ok: true, verifyTier: 'base', command: 'npm run test:base', tests: { exitCode: 0 } };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  assert.equal(verifyInputs.length, 2, '瞬态超时必须触发且仅触发 1 次完整复跑');
  // 复跑必须是同一提交、同一目标验证档参数（严禁用单测通过替代整档通过）。
  assert.equal(verifyInputs[1].commit, verifyInputs[0].commit, '复跑必须锁定同一 commit');
  assert.equal(verifyInputs[1].nodeId, verifyInputs[0].nodeId);
  assert.equal(verifyInputs[1].base, verifyInputs[0].base);
  assert.equal(verifyInputs[1].branch, verifyInputs[0].branch);
  assert.deepEqual(verifyInputs[1].verifyBudget ?? null, verifyInputs[0].verifyBudget ?? null, '复跑必须复用同一验证档预算');
  // 复跑通过 → 直接进审阅，模型重试零消耗。
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
  assert.ok(s.hub.last('a', 'review'), '复跑通过后必须照常派发审阅');
  assert.equal(s.runOf('a').attempt, 1, '复跑通过不得消耗模型重试');
  // 复跑轨迹落盘（供 dag-stall / scheduling-contract 对接的字段契约）。
  const rerun = s.ctl.snapshot().nodes.a.verifyRerun;
  assert.ok(rerun, '必须落盘复跑轨迹');
  assert.equal(rerun.commit, verifyInputs[0].commit);
  assert.equal(rerun.rerunCount, 1);
  assert.equal(rerun.reason, 'timeout');
  assert.equal(rerun.verifyTier, 'base');
  assert.equal(rerun.firstExitCode, 124);
  assert.equal(rerun.ok, true);
  assert.equal(typeof rerun.triggeredAt, 'number');
  assert.equal(typeof rerun.completedAt, 'number');
});

test('Spec §2.4：signal 终止 → 同 commit 无模型完整复跑 1 次，通过即放行且不消耗模型重试', async () => {
  const s = setup([mkNode('a')]);
  const verifyInputs = [];
  let first = true;
  s.publisher.verify = async input => {
    verifyInputs.push(input);
    if (first) { first = false; return { ok: false, verifyTier: 'base', tests: { exitCode: 143, signal: 'SIGTERM' } }; }
    return { ok: true, verifyTier: 'base', tests: { exitCode: 0 } };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  assert.equal(verifyInputs.length, 2, '信号终止必须触发且仅触发 1 次完整复跑');
  assert.equal(verifyInputs[1].commit, verifyInputs[0].commit, '复跑必须锁定同一 commit');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
  assert.ok(s.hub.last('a', 'review'));
  assert.equal(s.runOf('a').attempt, 1, '复跑通过不得消耗模型重试');
  const rerun = s.ctl.snapshot().nodes.a.verifyRerun;
  assert.equal(rerun?.reason, 'signal');
  assert.equal(rerun?.signal, 'SIGTERM');
  assert.equal(rerun?.ok, true);
});

test('Spec §2.4：timedOut 复跑 1 次仍失败 → 不再二次复跑（无循环），交回正常重试且归类 env（不升档、不进 xhigh）', async () => {
  const s = setup([mkNode('a')]);
  const verifyInputs = [];
  s.publisher.verify = async input => {
    verifyInputs.push(input);
    return { ok: false, verifyTier: 'base', tests: { exitCode: 124, timedOut: true } };
  };
  await s.ctl.tick();
  // 三个失败周期打满 MAX_ATTEMPTS，逼出换打法路径以断言结构化分流归类。
  for (let i = 0; i < 3; i++) {
    s.claimAll(); s.receipt('a', 'dev', 'done');
    await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  }
  // 第 1 个周期：初跑 + 1 次复跑；后两个周期同一 commit 已复跑过 → 绝不再复跑（无无限循环）。
  assert.equal(verifyInputs.length, 4, '同一 commit 至多复跑 1 次，不得循环复跑');
  const rerun = s.ctl.snapshot().nodes.a.verifyRerun;
  assert.equal(rerun?.rerunCount, 1);
  assert.equal(rerun?.ok, false, '复跑仍失败必须如实落盘');
  assert.equal(typeof rerun?.completedAt, 'number');
  // 换打法归类：结构化瞬态字段端到端透传 → env，不升档、不进 xhigh。
  const changes = s.store.getRun(s.root.runId).publish.approachChanges;
  assert.equal(changes.length, 1, '满 3 次失败才换打法');
  assert.equal(changes[0].failureCategory, 'env');
  assert.equal(changes[0].tierBump, 0, 'env 类失败绝不升档');
  assert.notEqual(changes[0].tier, 'xhigh');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
});

test('Spec §2.4：上一轮超时遗留的 n.tests 不污染后续未声明类别的能力不足失败（仍归 capability_gap 并升档）', async () => {
  const s = setup([mkNode('a')]);
  s.publisher.verify = async () => ({ ok: false, verifyTier: 'base', tests: { exitCode: 124, timedOut: true } });
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  for (let i = 0; i < 2; i++) {
    s.claimAll(); s.receipt('a', 'dev', 'failed', { detail: { tests: 'context window exceeded' } });
    await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  }
  const changes = s.store.getRun(s.root.runId).publish.approachChanges;
  assert.equal(changes.length, 1);
  assert.equal(changes[0].failureCategory, 'capability_gap');
  assert.equal(changes[0].tierBump, 1);
});

test('Spec §2.4：复跑进行中控制器重启 → 不再启动第 3 次验证，按复跑中断交回正常重试', async () => {
  const s = setup([mkNode('a')]);
  let calls = 0;
  s.publisher.verify = () => (++calls === 1
    ? Promise.resolve({ ok: false, verifyTier: 'base', tests: { exitCode: 124, timedOut: true } })
    : new Promise(() => {}));
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  assert.equal(calls, 2);
  const ctl = restart(s);
  await ctl.tick(); await turn(); await ctl.tick(); await turn();
  assert.equal(calls, 2, '同一 commit 重启后不得超过一次复跑');
  const node = ctl.snapshot().nodes.a;
  assert.equal(node.verifyRerun.ok, false);
  assert.equal(node.verifyRerun.interrupted, true);
  assert.equal(typeof node.verifyRerun.completedAt, 'number');
  assert.equal(node.verifying, undefined);
  assert.equal(node.state, 'dev');
  assert.equal(s.runOf('a').attempt, 2);
});

test('Spec §2.4：复跑后验证设施抛错，后续轮询和重启不得再次复跑', async () => {
  const s = setup([mkNode('a')]);
  let calls = 0;
  s.publisher.verify = async () => {
    calls++;
    if (calls === 1) return { ok: false, verifyTier: 'base', tests: { exitCode: 124, timedOut: true } };
    throw new Error('design verification infrastructure failed');
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  for (let i = 0; i < 4; i++) { await s.ctl.tick(); await turn(); }
  const ctl = restart(s);
  for (let i = 0; i < 3; i++) { await ctl.tick(); await turn(); }
  assert.equal(calls, 2, '设施异常后同一提交不得再次复跑');
  const node = ctl.snapshot().nodes.a;
  assert.equal(node.verifyRerun.ok, false);
  assert.equal(node.verifyRerun.rerunCount, 1);
  assert.equal(node.verifying, undefined);
  assert.equal(s.runOf('a').attempt, 2);
  assert.equal(s.hub.last('a', 'review'), undefined);
});

test('Spec §2.4：普通失败（exitCode=1、无超时无信号）不触发无模型复跑', async () => {
  const s = setup([mkNode('a')]);
  let calls = 0;
  s.publisher.verify = async () => { calls++; return { ok: false, tests: { exitCode: 1, timedOut: false, signal: null, tail: 'AssertionError: boom' } }; };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick(); await turn();
  assert.equal(calls, 1, '普通断言失败绝不允许触发无模型复跑');
  assert.equal(s.ctl.snapshot().nodes.a.verifyRerun, undefined, '普通失败不得落复跑轨迹');
  assert.equal(s.runOf('a').attempt, 2, '普通失败照常走模型重试');
});

test('verification rejected without an Error recovers on the same attempt', async () => {
  const s = setup([mkNode('a')]);
  s.publisher.verify = async () => { throw undefined; };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.ok(s.ctl.snapshot().nodes.a.verifying);
  s.publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 } });
  await s.ctl.tick();
  assert.ok(s.hub.last('a', 'review'), 'failed mailbox must be cleared so verification can restart');
  assert.equal(s.ctl.snapshot().nodes.a.verifying, undefined);
  assert.equal(s.runOf('a').attempt, 1);
  assert.equal(s.publisher.calls.filter(call => call[0] === 'commitPr').length, 1);
});

test('onVerifySettled fires when background verification finishes after tick returns', async () => {
  const s = setup([mkNode('a')]);
  const settled = [];
  const ctl = restart(s, { onVerifySettled: info => settled.push(info) });
  await ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  let release;
  s.publisher.verify = () => new Promise(resolve => { release = resolve; });
  await ctl.tick();
  assert.equal(settled.length, 0);
  release({ ok: true, tests: { exitCode: 0 } });
  await turn();
  assert.deepEqual(settled, [{ rootRunId: s.root.runId, nodeId: 'a' }]);
  await ctl.tick();
  assert.ok(s.hub.last('a', 'review'));
});

test('chooseApproach receives active tier/platform and persists cross-platform target on escalation', async () => {
  const seen = [];
  const s = setup([mkNode('a')], {
    chooseApproach: async ({ run }) => {
      seen.push({ tier: run.tier, platform: run.platform || null });
      return { reason: 'auto-escalate-after-3-attempts: primary -> fallback', tierBump: 1, platform: 'fallback', agent: 'fallback-tier-standard', model: 'fallback-standard' };
    },
  });
  await s.ctl.tick();
  for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  // #1655：light 档进入第 2 轮重试自动阶梯升至 standard，满 3 次换打法时 chooseApproach 收到最新活跃档位 standard
  assert.deepEqual(seen, [{ tier: 'standard', platform: null }]);
  assert.equal(s.ctl.snapshot().approachChanges[0].platform, 'fallback');
  assert.equal(s.hub.last('a', 'dev').platform, 'fallback');
  assert.equal(s.hub.last('a', 'dev').model, 'fallback-standard');
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').platform, undefined, 'independent review must not inherit dev approach platform');
  assert.equal(s.hub.last('a', 'review').model, null, 'independent review must not inherit dev approach model');
});

test('unknown 后控制器重启：仍隔离并换槽恢复，旧晚到回执不覆盖 successor', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const first = s.runOf('a'); const oldReceipt = { advanceId: first.expectedAdvanceId, runId: first.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
  s.hub.set(first.hub.hubRunId, { status: 'unknown' });
  await s.ctl.tick();
  assert.equal(s.runOf('a').status, 'unknown');
  const dispatchedBefore = s.hub.dispatched.length;
  s.clock.t += 16 * 60 * 1000;
  const ctl2 = restart(s);                       // 模拟控制台重启
  await ctl2.tick();
  const next = s.runOf('a');
  assert.equal(next.attempt, 2, '重启后以新 attempt 恢复');
  assert.notEqual(next.slot, first.slot, '隔离原槽，换槽');
  assert.equal(s.hub.dispatched.length, dispatchedBefore + 1, '只补发一次，不重复派发');
  const late = s.store.advance(first.runId, oldReceipt);
  assert.equal(late.verdict, 'stale');
  assert.equal(s.runOf('a').attempt, 2);
  assert.notEqual(s.runOf('a').status, 'done', '旧回执不得覆盖 successor');
  await restart(s).tick();                       // 重复 tick 幂等
  assert.equal(s.hub.dispatched.length, dispatchedBefore + 1);
});

test('崩溃在 createNodeRun 与节点状态落盘之间：重启后收养既有 run，不抛 NODE_EXISTS 死锁、不重复建 run', async () => {
  const s = setup([mkNode('a')]);
  s.store.createNodeRun(s.root.runId, { nodeId: 'a', role: 'dev' }); // 崩溃遗留：run 已存在，节点仍 pending
  const ctl2 = restart(s);
  await ctl2.tick();
  assert.equal(ctl2.snapshot().nodes.a.state, 'dev');
  assert.equal(s.store.listRuns().filter(r => r.nodeId === 'a').length, 1);
  assert.equal(s.hub.dispatched.length, 1, '收养后补发一次');
  assert.ok(s.runOf('a').hub?.hubRunId);
});

test('Hub 已终态但回执未消费：重启对账时补处理合法回执；畸形回执保留 WIP 路径不砖化', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const run = s.runOf('a');
  const good = { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
  const realGet = s.hub.getRun.bind(s.hub);
  s.hub.getRun = async id => ({ ...(await realGet(id)), status: 'done', receipts: [{ malformed: true }, good] });
  await restart(s).tick();
  assert.equal(s.runOf('a').status, 'done', '合法回执被补消费');
  assert.ok(s.publisher.calls.some(c => c[0] === 'commitPr'), '进入发布流程');
  assert.equal(s.runOf('a').failures, 0, '畸形回执判 stale 不计失败（非结构化输出不是 worker 失败）');
});

const designBaseline = () => ({
  designDigest: 'a'.repeat(64), manifestPath: 'docs/design/demo/design-manifest.json',
  manifest: { schema: 1, designId: 'demo', artifacts: [{ path: 'docs/design/demo/reference.png', sha256: 'b'.repeat(64) }], surfaces: [{ id: 'overview', route: '/', viewports: ['1440x900'], states: ['normal'], interactions: ['open'], referencePaths: ['docs/design/demo/reference.png'] }] },
  readOnlyPaths: ['docs/design/demo/design-manifest.json', 'docs/design/demo/reference.png'],
});

test('设计合同校验在占槽前按节点隔离，其他 ready 节点照常派发', async () => {
  const bad = mkNode('bad-ui'); bad.contract.design = { surfaceIds: ['missing'] };
  const good = mkNode('good-backend');
  const s = setup([bad, good], { designBaseline: designBaseline() });
  await s.ctl.tick();
  assert.ok(s.hub.last('good-backend'), '无关节点不得被坏 UI 合同阻断');
  assert.equal(s.hub.last('bad-ui'), undefined);
  assert.equal(s.rt.events.some(e => e[0] === 'prepare' && e[2] === 'bad-ui'), false);
  assert.equal(s.runOf('bad-ui'), undefined, '合同失败前不得创建节点 run');
  assert.match(s.ctl.snapshot().nodes['bad-ui'].lastError, /surface/);
});

test('UI worker 收到冻结的设计摘要与定向合同，新稿对象变化不影响旧 run', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'], states: ['normal'] };
  const backend = mkNode('backend');
  const baseline = designBaseline(); const s = setup([ui, backend], { designBaseline: baseline });
  await s.ctl.tick();
  const prompt = s.hub.last('ui').prompt;
  assert.match(prompt, /a{64}/);
  assert.match(prompt, /设计合同/);
  assert.match(prompt, /overview/);
  assert.doesNotMatch(s.hub.last('backend').prompt, /设计基线/);
  baseline.designDigest = 'c'.repeat(64);
  await s.ctl.tick();
  assert.match(s.hub.last('ui').prompt, /a{64}/, 'run 快照不得随外部新稿变化');
});

test('UI 证据丢失但 SHA 未变：自动补验并重新 review，不直接 merge', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'], states: ['normal'], interactions: ['open'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => {
    s.publisher.calls.push(['verify', input.nodeId]);
    return {
      ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: true,
      designEvidence: { commit: input.commit, designDigest: baseline.designDigest, contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract: ui.contract.design }), checks: [{ ok: true }] },
    };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  assert.ok(s.hub.last('ui', 'review'));
  assert.match(s.hub.last('ui', 'review').prompt, /设计验证证据/);
  const snapshot = s.ctl.snapshot(); snapshot.nodes.ui.designEvidence = null;
  s.store.updateRun(s.root.runId, { publish: { nodes: snapshot.nodes, approachChanges: snapshot.approachChanges } });
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.publisher.calls.filter(c => c[0] === 'verify').length, 2);
  assert.equal(s.publisher.calls.some(c => c[0] === 'merge'), false);
  assert.equal(s.runOf('ui', 'review').attempt, 2, '补验后必须重新独立审阅');
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 1);
});

test('设计 checks 未通过时 reviewer 误判 accepted 也只能正常返工，不 merge、不 blocked/gated', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'], states: ['normal'], interactions: ['open'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => {
    s.publisher.calls.push(['verify', input.nodeId]);
    return {
      ok: true, tests: { exitCode: 0 }, designStatus: 'deviation', designConformance: false,
      designEvidence: {
        commit: input.commit, designDigest: baseline.designDigest,
        contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract: ui.contract.design }),
        checks: [{ id: 'overview-normal', ok: false }], captures: [], visualDiffs: [], knownDeviations: [],
      },
    };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  assert.match(s.hub.last('ui', 'review').prompt, /不得宣称设计验收通过/);
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.publisher.calls.some(c => c[0] === 'merge'), false);
  assert.equal(s.ctl.snapshot().nodes.ui.state, 'dev');
  assert.equal(s.runOf('ui', 'dev').attempt, 2);
  assert.ok(!['blocked', 'gated'].includes(s.ctl.snapshot().nodes.ui.state));
  assert.match(s.hub.last('ui', 'dev').prompt, /design-deviation/);
});

test('knownDeviations 未清零时 reviewer 误判 accepted 也正常返工，不走设施重试', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'deviation', designConformance: false,
    designEvidence: { commit: input.commit, designDigest: baseline.designDigest, contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract: ui.contract.design }), checks: [{ ok: true }], knownDeviations: [{ id: 'spacing', status: 'open' }] },
  });
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  assert.ok(s.hub.last('ui', 'review'));
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.runOf('ui', 'dev').attempt, 2);
  assert.equal(s.runOf('ui', 'dev').attemptReason, 'design-deviation');
  assert.equal(s.publisher.calls.some(c => c[0] === 'merge'), false);
  assert.ok(!['blocked', 'gated'].includes(s.ctl.snapshot().nodes.ui.state));
});

test('设计 runner 设施抛错不计 worker 失败，下一 tick 同 attempt 自动重试', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const s = setup([ui], { designBaseline: designBaseline() });
  const originalVerify = s.publisher.verify; let fail = true;
  s.publisher.verify = async input => {
    if (fail) throw new Error('browser unavailable');
    return { ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: true, designEvidence: { commit: input.commit, designDigest: 'a'.repeat(64), contractDigest: designContractDigest({ designDigest: 'a'.repeat(64), contract: ui.contract.design }), checks: [{ ok: true }] } };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.runOf('ui', 'dev').attempt, 1);
  assert.equal(s.runOf('ui', 'dev').failures, 0);
  assert.match(s.ctl.snapshot().nodes.ui.lastError, /browser unavailable/);
  fail = false; await s.ctl.tick();
  assert.ok(s.hub.last('ui', 'review'));
  assert.equal(s.runOf('ui', 'dev').attempt, 1);
});

test('merge 前证据失效：回到补验与重审，不 blocked/gated、不重复硬撞 merge', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: true,
    designEvidence: { commit: input.commit, designDigest: baseline.designDigest, contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract: ui.contract.design }), checks: [{ ok: true }] },
  });
  const realMerge = s.publisher.merge; let failMerge = true;
  s.publisher.merge = async input => {
    if (failMerge) { const error = new Error('evidence disappeared'); error.code = 'DESIGN_EVIDENCE_INCOMPLETE'; throw error; }
    return realMerge(input);
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.ui.state, 'review');
  assert.equal(s.ctl.snapshot().nodes.ui.designEvidence, null);
  await s.ctl.tick();
  assert.equal(s.runOf('ui', 'review').attempt, 2);
  failMerge = false; s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.ui.state, 'accepted');
});

test('崩溃收养路径把 prepare 返回的实际 base commit 传给 commitPr', async () => {
  const s = setup([mkNode('a')]);
  s.store.createNodeRun(s.root.runId, { nodeId: 'a', role: 'dev' });
  const realPrepare = s.rt.prepare.bind(s.rt);
  s.rt.prepare = async input => ({ ...(await realPrepare(input)), baseCommit: 'frozen-abc' });
  let commitBase = null;
  s.publisher.commitPr = async input => {
    commitBase = input.base;
    return { prUrl: `https://x/pr/${input.nodeId}`, commit: `sha-${input.nodeId}` };
  };
  await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(commitBase, 'frozen-abc', '崩溃收养不得把 origin/main 传给 scope 检查');
});

test('prepare base is persisted to the server-side root run before Hub dispatch', async () => {
  const ui = mkNode('a');
  const s = setup([ui]);
  const realPrepare = s.rt.prepare.bind(s.rt);
  s.rt.prepare = async input => ({ ...(await realPrepare(input)), baseCommit: 'f'.repeat(40) });
  await s.ctl.tick();
  assert.ok(s.hub.last('a'));
  const root = s.store.getRun(s.root.runId);
  assert.equal(root.publish.nodes.a.prepareBase, 'f'.repeat(40));
});

test('claimed crash window without a server-frozen base does not redispatch', async () => {
  const s = setup([mkNode('a')]);
  const run = s.store.createNodeRun(s.root.runId, { nodeId: 'a', role: 'dev' });
  s.store.claim(run.runId, { slot: 1 });
  await s.ctl.tick();
  assert.equal(s.hub.last('a'), undefined);
  assert.match(s.ctl.snapshot().nodes.a.lastError, /冻结 prepare base/);
});

test('轮询在途节点时记下 Hub 轮次号，供界面查执行 Agent 与用量', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick();
  const sent = s.hub.last('n1');
  s.hub.set(sent.id, { status: 'claimed', hubRun: 4242 });
  await s.ctl.tick();
  assert.equal(s.runOf('n1').hub.hubRun, 4242);
});

test('审阅占位：他人占位时合并暂缓，节点保持待合并且记录原因；占位释放后下一 tick 自动合并', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick();
  let claimed = true;
  const realMerge = s.publisher.merge.bind(s.publisher);
  s.publisher.merge = async a => {
    if (claimed) { const e = new Error('PR 正被 codex-9f94e800 审阅占位，暂缓合并'); e.code = 'REVIEW_CLAIMED'; throw e; }
    return realMerge(a);
  };
  s.claimAll(); s.receipt('n1', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('n1', 'review', 'accepted'); await s.ctl.tick();
  const st = () => s.ctl.snapshot().nodes.n1;
  assert.notEqual(st().state, 'accepted');
  assert.match(st().lastError || '', /审阅占位/);
  assert.notEqual(st().state, 'blocked', '占位不是失败，不能卡成 blocked');
  claimed = false;
  await s.ctl.tick();
  assert.equal(st().state, 'accepted');
  assert.equal(st().lastError, null);
});

test('审阅通过后 PR 被变基（head 变化）：不合并旧 SHA，改在新 head 补跑测试并重审后再合并', async () => {
  const s = setup([mkNode('a')]);
  const devSha = 'a'.repeat(40), rebased = 'b'.repeat(40);
  s.publisher.commitPr = async a => { s.publisher.calls.push(['commitPr', a.nodeId]); return { prUrl: 'https://x/pr/a', commit: devSha }; };
  s.publisher.fetchHead = async a => { s.publisher.calls.push(['fetchHead', a.nodeId]); return rebased; };
  let firstMerge = true;
  s.publisher.merge = async a => {
    s.publisher.calls.push(['merge', a.nodeId, a.commit]);
    if (firstMerge) { firstMerge = false; const error = new Error('远端 PR head 与已审 SHA 不一致'); error.code = 'HEAD_MISMATCH'; error.head = rebased; throw error; }
    return { mergeCommit: 'm-a' };
  };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  // 第一次合并被拒：不落 accepted，commit 切到新 head，并挂起重审待办。
  let node = s.ctl.snapshot().nodes.a;
  assert.equal(node.state, 'review', '变基后回到审阅阶段而不是 accepted');
  assert.equal(node.commit, rebased, '审阅基准切到 PR 当前 head');
  assert.ok(s.hub.last('a', 'review'), '重审已派发');
  const prepares = s.rt.events.filter(e => e[0] === 'prepare' && e[2] === 'a');
  assert.equal(prepares.at(-1)[3], rebased, '重审槽位从新 head 起步');
  assert.equal(s.runOf('a', 'review').attempt, 2, '重审以新 attempt 进行');
  assert.ok(s.publisher.calls.some(c => c[0] === 'fetchHead'), '重审前先从远端取回变基后的 head');
  // 新 head 上必须补跑测试，再交给独立审阅裁决。
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  node = s.ctl.snapshot().nodes.a;
  assert.equal(node.state, 'accepted');
  const verifies = s.publisher.calls.filter(c => c[0] === 'verify');
  assert.equal(verifies.length, 2, '开发后 + 变基后各跑一次测试');
  assert.deepEqual(s.publisher.calls.filter(c => c[0] === 'merge').map(c => c[2]), [devSha, rebased], '第二次合并用新 head');
});

test('head 变化的错误不带合法 SHA：不采纳，按普通错误继续报（防止自造 SHA 绕过）', async () => {
  const s = setup([mkNode('a')]);
  s.publisher.commitPr = async a => ({ prUrl: 'https://x/pr/a', commit: 'a'.repeat(40) });
  s.publisher.merge = async a => { s.publisher.calls.push(['merge', a.nodeId, a.commit]); const error = new Error('bad head'); error.code = 'HEAD_MISMATCH'; error.head = 'not-a-sha'; throw error; };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  const node = s.ctl.snapshot().nodes.a;
  assert.equal(node.state, 'review');
  assert.notEqual(node.commit, 'not-a-sha');
  assert.match(node.lastError || '', /bad head|不一致/, '错误仍出现在节点 lastError，交由卡住巡检');
});

test('变基重审的第 3 次尝试排队等待时不按“排队满次”取消，避免退回开发重做', async () => {
  const s = setup([mkNode('a')]);
  const sha = c => c.repeat(40);
  s.publisher.commitPr = async a => { s.publisher.calls.push(['commitPr', a.nodeId]); return { prUrl: 'https://x/pr/a', commit: sha('a') }; };
  const heads = ['b', 'c'].map(sha);
  let merges = 0;
  s.publisher.merge = async a => {
    s.publisher.calls.push(['merge', a.nodeId, a.commit]);
    if (merges < 2) { const error = new Error('head 变化'); error.code = 'HEAD_MISMATCH'; error.head = heads[merges]; merges += 1; throw error; }
    return { mergeCommit: 'm-a' };
  };
  s.publisher.fetchHead = async a => { s.publisher.calls.push(['fetchHead', a.nodeId]); return heads[Math.min(merges, 2) - 1]; };
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick(); // 合并被拒（head=b）
  await s.ctl.tick(); // 释放+取回+重审 attempt 2
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick(); // 补测后合并再被拒（head=c）
  await s.ctl.tick(); // 重审 attempt 3 派发（不 claim，保持 queued）
  const review = s.runOf('a', 'review');
  assert.equal(review.attempt, 3);
  assert.equal(review.attemptReason, 'rebase-review');
  await s.ctl.tick(); // 旧逻辑会在这里以 queued-attempts 取消并退回 dev
  assert.ok(!s.hub.cancelled.length, '重审队列等待不应被取消');
  assert.equal(s.hub.runs.get(s.hub.last('a', 'review').id).status, 'queued', 'Hub 侧仍是排队中');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
  assert.equal(s.runOf('a', 'dev').attempt, 1, '没有退回开发重做');
  // worker 接单后仍可完成审阅并合并
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
});

test('开发重试到第 3 次尝试时只是排队等 worker，不得按“排队满次”取消并 gate', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let i = 0; i < 2; i++) { s.claimAll(); s.receipt('a', 'dev', 'rework'); await s.ctl.tick(); }
  const dev = s.runOf('a', 'dev');
  assert.equal(dev.attempt, 3, '第 3 次开发尝试已派发，尚未被 worker 接单');
  await s.ctl.tick(); await s.ctl.tick();
  assert.ok(!s.hub.cancelled.length, '排队中的重试不应被取消');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev', '不得 gate');
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.notEqual(s.ctl.snapshot().nodes.a.state, 'gated');
});

// ---- 2026-11-19 device-binding 卡住回归 ----
test('变基重审后审阅被取消走审阅重试；审阅打回时开发原槽位重试不得继承审阅基准（否则永远没有提交可发）', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick(); // 发布 → 派发审阅
  const review1 = s.runOf('a', 'review');
  assert.ok(review1);
  // 审阅通过，但远端 PR head 在审阅后被变基
  const rebasedHead = 'b'.repeat(40);
  s.publisher.fetchHead = async () => rebasedHead;
  s.publisher.merge = async () => { const error = new Error('远端 PR head 与已审 SHA 不一致'); error.code = 'HEAD_MISMATCH'; error.head = rebasedHead; throw error; };
  s.receipt('a', 'review', 'accepted');
  await s.ctl.tick();
  let n = s.store.getRun(s.root.runId).publish.nodes.a;
  assert.equal(n.commit, rebasedHead, '变基后以新 head 为审阅基准');
  // 下一轮走变基重审：释放槽位 + 在新 head prepare → prepareBase 被记成节点 commit
  await s.ctl.tick();
  n = s.store.getRun(s.root.runId).publish.nodes.a;
  assert.equal(n.prepareBase, rebasedHead);
  // #911：重审被取消后保留 role=review 重试审阅，不再误退回开发
  const review2 = s.runOf('a', 'review');
  s.hub.set(review2.hub.hubRunId, { status: 'cancelled' });
  s.store.cancel(review2.runId, { reason: 'attempts-exhausted' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
  assert.equal(s.runOf('a', 'review').attempt, 3);
  assert.equal(s.runOf('a', 'dev').attempt, 1);
  // 重审打回 rework 才退回开发重试：仍不得继承等于节点提交的审阅基准
  const releasesBefore = s.wip.calls.filter(c => c[0] === 'release').length;
  s.claimAll();
  s.receipt('a', 'review', 'rework');
  await s.ctl.tick();
  n = s.store.getRun(s.root.runId).publish.nodes.a;
  assert.notEqual(n.prepareBase, n.commit, '开发重试不得拿“等于节点提交”的审阅基准当基底');
  // 夹具控制器未注入 baseRef，默认基底是 origin/main（线上运行时为 refs/heads/<baseBranch>）。
  assert.equal(n.prepareBase, 'origin/main', '必须释放审阅槽位并在冻结基底重新 prepare');
  assert.equal(s.runOf('a', 'dev').attempt, 2);
  assert.ok(s.wip.calls.filter(c => c[0] === 'release').length > releasesBefore, '换基底前按纪律释放槽位（WIP 保全）');
  assert.ok(s.hub.last('a'), '开发重试必须真正派发出去');
});

test('开发回执 done 但没有任何提交：按失败尝试重派，不原地重复抛错', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  s.publisher.commitPr = async () => { const error = new Error('节点 a 没有任何提交可发 PR'); error.code = 'NOTHING_TO_PUBLISH'; throw error; };
  s.receipt('a', 'dev', 'done');
  await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').attempt, 2, '无提交属于一次失败尝试，必须换 attempt 重派');
  assert.ok(s.hub.last('a'), '重派开发而不是把同一个 done run 每轮重抛');
  assert.equal(s.ctl.snapshot().nodes.a.lastError, null, '已转为失败重试，不再记同一错误');
});

test('派发提示的回执模板逐字可被状态机接受（dev 与 review）', async () => {
  const templatesOf = prompt => {
    // 通过与不通过两版模板都要逐字可解析（2026-11-22：只给通过模板时 worker 自造 outcome 词）。
    const lines = prompt.split('\n').filter(item => item.trim().startsWith('{"events"'));
    assert.ok(lines.length, '派发提示必须带逐字回执模板');
    return lines.map(line => {
      const [event] = JSON.parse(line).events;
      assert.equal(typeof event.detail, "string", "Hub transport requires detail text, not an object");
      return { event, receipt: JSON.parse(event.detail) };
    });
  };
  const templateOf = prompt => templatesOf(prompt)[0];
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  const devRun = s.runOf('a');
  const dev = templateOf(s.hub.last('a').prompt);
  assert.equal(dev.event.id, devRun.expectedAdvanceId);
  assert.equal(dev.receipt.runId, devRun.runId, '回执 runId 必须是节点 run，不是根 run');
  assert.equal(dev.receipt.nodeId, 'a');
  assert.equal(dev.receipt.role, 'dev');
  assert.deepEqual(evaluateAdvance(s.store.getRun(devRun.runId), dev.receipt), { verdict: 'apply', failureCounted: false, nextStatus: 'done' });
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const reviewRun = s.runOf('a', 'review');
  const review = templateOf(s.hub.last('a', 'review').prompt);
  assert.equal(review.event.id, reviewRun.expectedAdvanceId);
  assert.equal(review.receipt.runId, reviewRun.runId);
  assert.equal(review.receipt.role, 'review');
  assert.equal(review.receipt.outcome, 'accepted');
  assert.deepEqual(evaluateAdvance(s.store.getRun(reviewRun.runId), review.receipt), { verdict: 'apply', failureCounted: false, nextStatus: 'done' });
  // 2026-11-22 事故：模板只给通过写法，审阅不通过时 worker 自造 rejected/changes_requested，被判 malformed-outcome → blocked_unknown。
  // 回执韧性（本 PR）：别名归一让 rejected/changes_requested 按 rework 生效；仍不识别的词按失败尝试收敛，不再终态阻塞。
  const reviewPrompt = s.hub.last('a', 'review').prompt;
  assert.match(reviewPrompt, /outcome[^\n]*accepted[^\n]*rework/, '审阅提示必须写明通过 accepted / 有 P0–P2 返工 rework');
  for (const alias of ['rejected', 'changes_requested', 'request-changes']) {
    assert.equal(evaluateAdvance(s.store.getRun(reviewRun.runId), { ...review.receipt, outcome: alias }).record.outcome, 'rework', `${alias} 归一为 rework`);
  }
  assert.equal(evaluateAdvance(s.store.getRun(reviewRun.runId), { ...review.receipt, outcome: 'weird-outcome' }).reason, 'malformed-outcome', '仍不识别的词按失败收敛');
  assert.deepEqual(evaluateAdvance(s.store.getRun(reviewRun.runId), { ...review.receipt, outcome: 'rework', p2: 1 }), { verdict: 'apply', failureCounted: true, nextStatus: 'done' });
  // 模板齐：review 有 accepted+rework，dev 有 done+failed+waiting（#455 长时等待）；各版逐字可被状态机接受。
  const reviewTemplates = templatesOf(reviewPrompt);
  assert.deepEqual(reviewTemplates.map(t => t.receipt.outcome).sort(), ['accepted', 'rework']);
  const devTemplates = templatesOf(s.hub.last('a').prompt);
  assert.deepEqual(devTemplates.map(t => t.receipt.outcome).sort(), ['done', 'failed', 'waiting']);
  for (const t of [...reviewTemplates, ...devTemplates.filter(t => t.receipt.outcome !== 'waiting')]) {
    const verdict = evaluateAdvance(s.store.getRun(reviewRun.runId), { ...t.receipt, advanceId: reviewRun.expectedAdvanceId, runId: reviewRun.runId, nodeId: 'a', role: 'review' });
    assert.equal(verdict.verdict, 'apply', `${t.receipt.outcome} 模板逐字可接受`);
  }
  // waiting 模板（#455）：只对 dev 开放，逐字可接受且不计失败；必须带 dueAt/reason 占位。
  const wait = devTemplates.find(t => t.receipt.outcome === 'waiting');
  assert.ok(wait.receipt.detail.dueAt !== undefined && wait.receipt.detail.reason !== undefined, 'waiting 模板带 dueAt/reason 占位');
  const fakeDevRun = { status: 'claimed', runId: 'r-wait', nodeId: 'a', role: 'dev', generation: 1, attempt: 1, expectedAdvanceId: 'adv-wait' };
  assert.deepEqual(
    evaluateAdvance(fakeDevRun, { ...wait.receipt, advanceId: 'adv-wait', runId: 'r-wait', nodeId: 'a', role: 'dev', generation: 1, attempt: 1 }),
    { verdict: 'apply', failureCounted: false, nextStatus: 'done' },
    'waiting 模板逐字可接受且不计失败',
  );
});

test('验收后残留的非终态 run 会收敛并释放槽位（Hub 已终态但 store 停在 claimed）', async () => {
  // 生产现场形态：节点已 accepted，但审阅 run 在 store 里停在 claimed，Hub 侧已 done。
  const s = setup([mkNode('a'), mkNode('b')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const reviewRun = s.runOf('a', 'review');
  const hubId = reviewRun.hub.hubRunId;
  const root = s.store.getRun(s.root.runId);
  root.publish.nodes.a.state = 'accepted'; // 验收已完成，run 没被推进（回执丢了/外部处置）
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  s.hub.set(hubId, { status: 'done' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.slot, null, 'accepted 节点不得永久占槽');
  const settled = s.store.getRun(reviewRun.runId);
  assert.ok(isTerminal(settled.status), 'Hub 已终态却残留的 run 必须收敛为终态');
  assert.equal(settled.cancelReason, 'hub-terminal-slot-release', '收敛要留原因，便于审计');
  assert.ok(!s.store.listRuns().some(r => r.slot === 1 && !isTerminal(r.status)), '槽位 1 不得再被非终态 run 占着');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.lastError, null, '补释放幂等，不重复报错');
});

test('末节点验收时 Hub 未终态：root 不提前终结，补释放后下一 tick 才收尾', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const reviewRun = s.runOf('a', 'review');
  const hubId = reviewRun.hub.hubRunId;
  s.hub.set(hubId, { status: 'claimed' });
  s.store.advance(reviewRun.runId, { advanceId: reviewRun.expectedAdvanceId, runId: reviewRun.runId, nodeId: 'a', role: 'review', generation: reviewRun.generation, attempt: reviewRun.attempt, outcome: 'accepted' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
  assert.notEqual(s.ctl.snapshot().nodes.a.slot, null, 'Hub 未终态时释放被拒，槽位暂时仍占用');
  assert.notEqual(s.store.getRun(s.root.runId).status, 'done', '槽位没还干净前不得把 root 收尾');
  assert.match(s.ctl.snapshot().nodes.a.lastError, /待释放/, '释放被拒要留痕，否则卡住巡检看不到');
  s.hub.set(hubId, { status: 'done' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.slot, null);
  assert.equal(s.store.getRun(s.root.runId).status, 'done', '槽位释放后本轮收尾');
});

// ---- #257：代码审阅与设计符合性是可独立查询、按 SHA 失效的两项结论 ----
const conformanceEvidence = (input, baseline, contract, over = {}) => ({
  commit: input.commit,
  designDigest: baseline.designDigest,
  contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract }),
  checks: [{ surfaceId: 'overview', kind: 'interaction', id: 'open', ok: true }],
  ...over,
});

test('conformance：codeReviewAccepted 与 designConformance 分源记录，并在同 SHA 有效时一起交给 merge', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'], states: ['normal'], interactions: ['open'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.commitPr = async input => ({ prUrl: 'https://x/pr/ui', commit: 'a'.repeat(40) });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: true,
    designEvidence: conformanceEvidence(input, baseline, ui.contract.design),
    designEvidenceIdentity: { source: 'publisher.verify', commit: input.commit, designDigest: baseline.designDigest, contractDigest: designContractDigest({ designDigest: baseline.designDigest, contract: ui.contract.design }) },
  });
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  let node = s.ctl.snapshot().nodes.ui;
  assert.equal(node.codeReviewAccepted, false, '尚未独立审阅，设计通过不能冒充代码审阅通过');
  assert.equal(node.designConformance, true);
  assert.equal(node.designEvidenceIdentity.source, 'publisher.verify');
  assert.equal(node.designEvidenceIdentity.commit, 'a'.repeat(40));
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  node = s.ctl.snapshot().nodes.ui;
  assert.equal(node.codeReviewAccepted, true);
  assert.equal(node.designConformance, true);
  assert.equal(node.codeReviewEvidence.source, 'independent-review');
  assert.equal(node.codeReviewEvidence.commit, 'a'.repeat(40));
  assert.equal(node.codeReviewEvidence.runId, s.runOf('ui', 'review').runId);
  const merge = s.publisher.calls.find(call => call[0] === 'merge');
  assert.ok(merge, '两项同 SHA 结论有效才进入 merge');
});

test('conformance：reviewer 误判 accepted 时仅代码结论为 true，knownDeviations 映射合同项并留下返工记录', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'deviation', designConformance: false,
    designEvidence: conformanceEvidence(input, baseline, ui.contract.design, { knownDeviations: [{ id: 'spacing', status: 'open' }] }),
  });
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  const node = s.ctl.snapshot().nodes.ui;
  assert.equal(node.codeReviewAccepted, true, '误判也如实记录代码审阅结论，但不能覆盖设计结论');
  assert.equal(node.designConformance, false);
  assert.equal(node.state, 'dev');
  assert.equal(s.publisher.calls.some(call => call[0] === 'merge'), false);
  assert.equal(node.reworkRecords.at(-1).reason, 'design-deviation');
  assert.equal(node.reworkRecords.at(-1).knownDeviations[0].contractItem.surfaceId, 'overview');
  assert.equal(node.reworkRecords.at(-1).codeReviewAccepted, true);
  assert.match(s.hub.last('ui', 'dev').prompt, /spacing/);
  assert.match(s.hub.last('ui', 'dev').prompt, /overview/);
});

test('conformance：review 回执 head 与当前 SHA 不一致时结论过期，不合并也不进入设计专用门禁', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.commitPr = async () => ({ prUrl: 'https://x/pr/ui', commit: 'a'.repeat(40) });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: true,
    designEvidence: conformanceEvidence(input, baseline, ui.contract.design),
  });
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  s.receipt('ui', 'review', 'accepted', { detail: { head: 'b'.repeat(40) } }); await s.ctl.tick();
  const node = s.ctl.snapshot().nodes.ui;
  assert.equal(node.codeReviewAccepted, false);
  assert.equal(node.codeReviewStatus, 'pending', '过期结论已失效并自动安排同 SHA 重审');
  assert.equal(node.designConformance, true, '代码审阅 SHA 过期不清空独立的设计结论');
  assert.equal(s.publisher.calls.some(call => call[0] === 'merge'), false);
  assert.ok(!['blocked', 'gated'].includes(node.state));
});

test('conformance：旧 accepted/merged 状态不反推两项结论，缺失与跨 SHA 证据显式为 stale', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const s = setup([ui], { designBaseline: designBaseline() });
  const root = s.store.getRun(s.root.runId);
  root.publish = { nodes: {} };
  root.publish.nodes.ui = {
    state: 'accepted', slot: null, branch: 'feat/ui', commit: 'a'.repeat(40),
    codeReviewAccepted: true, codeReviewEvidence: { source: 'independent-review', runId: 'old-review', commit: 'b'.repeat(40) },
    designConformance: true, designEvidence: conformanceEvidence({ commit: 'b'.repeat(40) }, root.designBaseline, ui.contract.design),
  };
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  const node = s.ctl.snapshot().nodes.ui;
  assert.equal(node.codeReviewAccepted, false);
  assert.equal(node.codeReviewStatus, 'stale');
  assert.equal(node.designConformance, false);
  assert.equal(node.designEvidenceState, 'stale');
});

test('conformance：非 UI 节点只产生代码审阅结论，designConformance 明确为 not-required', async () => {
  const s = setup([mkNode('backend')]);
  await s.ctl.tick();
  await accept(s, 'backend');
  const node = s.ctl.snapshot().nodes.backend;
  assert.equal(node.codeReviewAccepted, true);
  assert.equal(node.designConformance, null);
  assert.equal(node.designEvidenceState, 'not-required');
});

test('conformance：checks 全绿但缺显式设计结论仍不 merge，回到补验与独立重审', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline(); const s = setup([ui], { designBaseline: baseline });
  s.publisher.verify = async input => ({
    ok: true, tests: { exitCode: 0 }, designStatus: 'pass', designConformance: false,
    designEvidence: conformanceEvidence(input, baseline, ui.contract.design),
  });
  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done'); await s.ctl.tick();
  s.receipt('ui', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.publisher.calls.some(call => call[0] === 'merge'), false);
  assert.equal(s.ctl.snapshot().nodes.ui.designConformance, false);
  assert.equal(s.ctl.snapshot().nodes.ui.codeReviewAccepted, true);
  await s.ctl.tick();
  assert.equal(s.runOf('ui', 'review').attempt, 2);
  assert.ok(!['blocked', 'gated'].includes(s.ctl.snapshot().nodes.ui.state));
});

test('空 tick 不重写 root：publish 无变化时 updatedAt 不空转，DAG 列表缓存才能命中', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();                       // 首轮派发并落盘
  const before = s.store.getRun(s.root.runId).updatedAt;
  s.clock.t += 1000;
  await s.ctl.tick();                       // Hub 无新回执，节点视图无变化
  assert.equal(s.store.getRun(s.root.runId).updatedAt, before, '空 tick 不写 root');
  s.claimAll(); assert.ok(s.hub.last('a'));
  s.receipt('a', 'dev', 'done'); s.clock.t += 1000;
  await s.ctl.tick();                       // 有状态变化时必须落盘
  assert.notEqual(s.store.getRun(s.root.runId).updatedAt, before, '状态变化后更新 root');
});

// ── #971：回执非阻塞诊断、验证 not-run 与顶层 node.files 台账注入 ──
test('no-valid-advance 与 hub-terminal-slot-release 持久化去敏 receiptDiag 并只读注入重派提示词，异常 fail-open', async () => {
  const s = setup([mkNode('a'), mkNode('b')]);
  await s.ctl.tick(); s.claimAll();
  const run1 = s.runOf('a', 'dev');
  const mal = { malformed: true, sample: 'bad output ghp_secretInSample123456' };
  s.hub.set(run1.hub.hubRunId, { status: 'done', hubRun: 88, receipts: [mal] });
  await s.ctl.tick();

  const cancelled1 = s.store.getRun(run1.runId);
  assert.equal(cancelled1.status, 'cancelled');
  assert.equal(cancelled1.cancelReason, 'attempts-exhausted');
  assert.equal(cancelled1.hub.receiptDiag.category, 'malformed-receipt');
  assert.equal(cancelled1.hub.receiptDiag.hubRun, 88);
  assert.ok(!cancelled1.hub.receiptDiag.sample.includes('ghp_secretInSample123456'));
  assert.equal(s.ctl.snapshot().nodes.a.lastReceiptDiag.category, 'malformed-receipt');

  const run2 = s.runOf('a', 'dev');
  assert.equal(run2.attempt, 2);
  assert.equal(run2.attemptReason, 'no-valid-advance');
  const retryPrompt = s.hub.last('a', 'dev').prompt;
  assert.match(retryPrompt, /回执诊断.*malformed-receipt/);
  assert.ok(!retryPrompt.includes('ghp_secretInSample123456'));

  // 异常 fail-open：getter 抛错绝不阻塞重试或槽位释放
  const badHubRes = { status: 'done', hubRun: 89 };
  Object.defineProperty(badHubRes, 'receipts', { get() { throw new Error('corrupt-receipts'); } });
  const realGet = s.hub.getRun.bind(s.hub);
  let throwOnce = true;
  s.hub.getRun = async id => {
    if (throwOnce && id === run2.hub.hubRunId) { throwOnce = false; return badHubRes; }
    return realGet(id);
  };
  await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').attempt, 3, '诊断异常不得阻断失败计数与重派');
  assert.equal(s.ctl.snapshot().nodes.a.lastReceiptDiag.category, 'unknown');

  // hub-terminal-slot-release 同样记录 receiptDiag（no-receipt）
  const bDev = s.runOf('b', 'dev');
  const root = s.store.getRun(s.root.runId);
  root.publish.nodes.b.state = 'accepted';
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  s.hub.set(bDev.hub.hubRunId, { status: 'done', hubRun: 90, receipts: [] });
  await s.ctl.tick();
  assert.equal(s.store.getRun(bDev.runId).cancelReason, 'hub-terminal-slot-release');
  assert.equal(s.store.getRun(bDev.runId).hub.receiptDiag.category, 'no-receipt');
  assert.equal(s.ctl.snapshot().nodes.b.lastReceiptDiag.category, 'no-receipt');
});

test('UI 节点前置单测失败时设计验证标记 not-run，重派提示打印验证命令/提交/未执行项，且合并门禁仍 fail-closed', async () => {
  const ui = mkNode('ui'); ui.contract.design = { surfaceIds: ['overview'] };
  const baseline = designBaseline();
  const s = setup([ui], { designBaseline: baseline });
  const commitSha = '1'.repeat(40);
  s.publisher.commitPr = async () => ({ prUrl: 'https://x/pr/ui', commit: commitSha });

  let designVerifierCalled = 0;
  const pub = createPublisher({
    store: s.store, rootRunId: s.root.runId,
    rt: {
      project: '/proj',
      git: async (_cwd, args) => (args[0] === 'rev-parse' ? `${commitSha}\n` : ''),
    },
    gh: { prHead: async () => commitSha, mergePr: async () => ({ mergeCommit: '2'.repeat(40) }) },
    runTests: async () => ({ exitCode: 1, command: 'npm test', tail: '[verify] npm test (exit=1)\n[stderr]\nAssertionError: broken hook' }),
    verifyDesign: async () => { designVerifierCalled++; return { ok: true }; },
  });
  s.publisher.verify = ctx => pub.verify(ctx);

  await s.ctl.tick(); s.claimAll(); s.receipt('ui', 'dev', 'done');
  await s.ctl.tick(); await turn(); await s.ctl.tick();
  assert.equal(designVerifierCalled, 0, '单测失败短路跳过设计验证');
  const snap = s.ctl.snapshot().nodes.ui;
  assert.equal(snap.designStatus, 'not-run');
  assert.equal(snap.designEvidenceState, 'not-run');
  assert.equal(snap.designConformance, false);

  const retryPrompt = s.hub.last('ui', 'dev').prompt;
  assert.match(retryPrompt, /npm test/);
  assert.match(retryPrompt, new RegExp(commitSha));
  assert.match(retryPrompt, /designVerify:\s*not-run（因前置单测未通过未执行）/);
  assert.match(retryPrompt, /AssertionError: broken hook/);

  s.store.registerPr(s.root.runId, 'ui', 'https://x/pr/ui');
  await assert.rejects(
    () => pub.merge({
      nodeId: 'ui', prUrl: 'https://x/pr/ui', commit: commitSha, evidence: null,
      codeReviewAccepted: true,
      codeReviewEvidence: { source: 'independent-review', runId: 'rv-1', commit: commitSha },
      designConformance: snap.designConformance,
    }),
    error => ['DESIGN_EVIDENCE_INCOMPLETE', 'DESIGN_CONFORMANCE_REQUIRED'].includes(error.code),
    'not-run 状态绝不放行合并',
  );
});

test('控制器调用 buildLedgerInjection 合并 node.contract.files 与顶层 node.files，命中 Open Factory 台账决策', async () => {
  // 只取真实台账里的两条 Open Factory 决策放进临时项目：真实台账持续增长，字节上限会把旧条目挤出注入。
  const repoLedger = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'docs', 'fix-ledger.jsonl'), 'utf8');
  const openFactoryRows = repoLedger.split('\n').filter(line => /"id": ?"decision-open-factory-(no-hub-scope|fusion-plan-confirmed)-20261213"/.test(line));
  assert.equal(openFactoryRows.length, 2, '真实台账须保留两条 Open Factory 决策');
  const repoRoot = mkdtempSync(path.join(tmpdir(), 'dag-ledger-project-'));
  mkdirSync(path.join(repoRoot, 'docs'));
  writeFileSync(path.join(repoRoot, 'docs', 'fix-ledger.jsonl'), `${openFactoryRows.join('\n')}\n`);
  const topLevelOnlyNode = {
    id: 'top-files-node',
    depends_on: [],
    status: 'pending',
    files: ['src/hub.mjs', 'src/dag-controller.mjs'],
    contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: [] },
  };
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-ledger-top-'));
  try {
    const store = createRunStore({ directory: dir });
    const root = store.createRun({
      project: repoRoot, planId: 'p-ledger', planDigest: 'd',
      confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
      nodeId: ROOT_NODE, role: 'dev', nodes: [topLevelOnlyNode],
    });
    const hub = new FakeHub();
    const ctl = createController({ store, rootRunId: root.runId, hub, rt: fakeRt(repoRoot), wip: fakeWip(), publisher: fakePublisher() });
    await ctl.tick();
    const dispatchedPrompt = hub.last('top-files-node', 'dev').prompt;
    assert.match(dispatchedPrompt, /decision-open-factory-no-hub-scope-20261213/);
    assert.match(dispatchedPrompt, /decision-open-factory-fusion-plan-confirmed-20261213/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(repoRoot, { recursive: true, force: true });
  }
});

// ── #911：审阅 no-valid-advance 重试走 review 路径 + 旧无 role 待办在 dev 满次时 gate 一次不空转 ──
test('#911 审阅 no-valid-advance 重试走 review 路径（即使 dev 已满 3 次也不退回 dev 或空转）', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  // dev 先失败 2 次，第 3 次成功进入审阅（dev.attempt === 3）
  for (let i = 0; i < 2; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').attempt, 3);
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');

  const devDispatchesBefore = s.hub.dispatched.filter(d => d.run.role === 'dev').length;
  const commitPrBefore = s.publisher.calls.filter(c => c[0] === 'commitPr').length;

  // 审阅 attempt 1 终态但无合法回执（no-valid-advance）
  const rv1 = s.runOf('a', 'review');
  s.hub.set(rv1.hub.hubRunId, { status: 'done', receipts: [] });
  await s.ctl.tick();

  const nodeAfter1 = s.ctl.snapshot().nodes.a;
  assert.equal(nodeAfter1.state, 'review', '审阅失败重试必须停留在 review 路径');
  assert.equal(nodeAfter1.lastError, null, '不得每 tick 抛 CHANGE_APPROACH_REQUIRED');
  assert.equal(s.runOf('a', 'review').attempt, 2);
  assert.equal(s.runOf('a', 'review').attemptReason, 'no-valid-advance');
  assert.equal(s.hub.dispatched.filter(d => d.run.role === 'dev').length, devDispatchesBefore, '不得重跑开发');
  assert.equal(s.publisher.calls.filter(c => c[0] === 'commitPr').length, commitPrBefore, '不得重复发布 PR');

  // 审阅连续 3 次 no-valid-advance 后换打法（gen 2，角色隔离在 review），再 3 次后 gate 且 gatedRole=review
  for (const expected of [
    { gen: 1, att: 3, reason: 'no-valid-advance' },
    { gen: 2, att: 1, reason: 'change-approach' },
    { gen: 2, att: 2, reason: 'no-valid-advance' },
    { gen: 2, att: 3, reason: 'no-valid-advance' },
  ]) {
    const cur = s.runOf('a', 'review');
    s.hub.set(cur.hub.hubRunId, { status: 'done', receipts: [] });
    await s.ctl.tick();
    assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
    assert.equal(s.runOf('a', 'review').generation, expected.gen);
    assert.equal(s.runOf('a', 'review').attempt, expected.att);
    assert.equal(s.runOf('a', 'review').attemptReason, expected.reason);
  }
  assert.ok(s.ctl.snapshot().approachChanges.some(c => c.nodeId === 'a' && c.role === 'review' && c.generation === 2));

  const rvLast = s.runOf('a', 'review');
  s.hub.set(rvLast.hub.hubRunId, { status: 'done', receipts: [] });
  await s.ctl.tick();
  const gated = s.ctl.snapshot().nodes.a;
  assert.equal(gated.state, 'gated');
  assert.equal(gated.gatedRole, 'review');
  assert.equal(gated.gateReason, 'no-valid-advance');
  assert.equal(gated.slot, null);
});

test('#911 旧状态文件缺 role 的 retry 待办在 dev 已达上限时 gate 一次并留原因，后续 tick 不重复报错', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let i = 0; i < 2; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').attempt, 3);

  // 注入旧版控制器留下的无 role retry todo（n.state='dev', n.todo={kind:'retry', reason:'no-valid-advance', newSlot:false}）
  const rv = s.runOf('a', 'review');
  s.hub.set(rv.hub.hubRunId, { status: 'done', receipts: [] });
  s.store.cancel(rv.runId, { reason: 'attempts-exhausted' });
  const root = s.store.getRun(s.root.runId);
  root.publish.nodes.a.state = 'dev';
  root.publish.nodes.a.todo = { kind: 'retry', reason: 'no-valid-advance', newSlot: false };
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });

  const dispatchedBefore = s.hub.dispatched.length;
  const tick1 = await s.ctl.tick();
  const n1 = tick1.nodes.a;
  assert.equal(n1.state, 'gated', '捕获 CHANGE_APPROACH_REQUIRED 后立即 gate 一次');
  assert.equal(n1.gatedRole, 'dev');
  assert.match(n1.gateReason, /auto-escalated.*3|换打法/);
  assert.equal(n1.todo, null);
  assert.equal(n1.lastError, null);
  assert.equal(n1.slot, null);
  assert.ok(tick1.progress.some(p => p.nodeId === 'a' && p.to === 'gated'));

  // 后续多次 tick 不再报错、不再重派、不再重复唤醒
  const tick2 = await s.ctl.tick();
  const tick3 = await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, dispatchedBefore);
  assert.equal(tick2.nodes.a.state, 'gated');
  assert.equal(tick2.nodes.a.lastError, null);
  assert.equal(tick2.nodes.a.errorCount, undefined);
  assert.equal(tick2.progress.length, 0);
  assert.equal(tick3.nodes.a.lastError, null);
  assert.equal(tick3.progress.length, 0);
});

// ── #1128：reviveNode / registerPatch 与 tick 同根互斥 + persist 落盘前增量合并防覆盖 ──
test('#1128 tick 停在异步 worker 准备阶段时并发调用 reviveNode → persist 保留 revive todo 且下一轮正常派发', async t => {
  // 先让 b 跑完一轮进入 blocked，c 完成后在 dispatchReady 为 a 调用异步 rt.prepare
  const s2 = setup([mkNode('b'), mkNode('a', ['c']), mkNode('c')]);
  t.after(() => rmSync(s2.directory, { recursive: true, force: true }));
  await s2.ctl.tick();
  s2.claimAll();
  await s2.blockNow('b', 'dev');
  s2.receipt('c', 'dev', 'done');
  await s2.ctl.tick();
  assert.equal(s2.ctl.snapshot().nodes.b.state, 'blocked');
  assert.equal(s2.ctl.snapshot().nodes.c.state, 'review');

  // c 审阅通过进入 accepted，下轮 tick 会在 dispatchReady 里为 a 调用异步 rt.prepare
  s2.claimAll();
  s2.receipt('c', 'review', 'accepted');
  const preparePaused = Promise.withResolvers();
  const resumePrepare = Promise.withResolvers();
  const origPrepare = s2.rt.prepare;
  s2.rt.prepare = async args => {
    if (args.nodeId === 'a') {
      preparePaused.resolve();
      await resumePrepare.promise;
    }
    return origPrepare(args);
  };

  const tickPromise = s2.ctl.tick();
  await preparePaused.promise;

  // tick 停在 a 的异步 prepare 期间，外部并发调用 reviveNode 复活 b
  const rev = reviveNode(s2.store, s2.store.getRun(s2.root.runId), 'b', 'blocked-resolved', {
    evidence: '外部修复完成，并发 revive b',
    at: s2.clock.t + 1000,
  });
  assert.equal(rev.nodeId, 'b');
  assert.ok(s2.store.getRun(s2.root.runId).publish.nodes.b.todo?.kind === 'revive');

  resumePrepare.resolve();
  await tickPromise;

  // tick 末尾 persist 绝不能用旧内存快照把 b 的 revive todo 覆盖抹掉
  const afterTick = s2.ctl.snapshot().nodes;
  assert.equal(afterTick.a.state, 'dev', 'a 正常完成派发');
  assert.equal(afterTick.b.state, 'blocked');
  assert.equal(afterTick.b.todo?.kind, 'revive', 'b 的 revive todo 必须 100% 保留');
  assert.equal(afterTick.b.todo?.reason, 'blocked-resolved');
  assert.match(afterTick.b.todo?.evidence || '', /外部修复完成/);
  const persisted = s2.store.getRun(s2.root.runId);
  assert.ok(Array.isArray(persisted.publish?.persistMergeAudits) && persisted.publish.persistMergeAudits.some(a => a.nodeId === 'b'), '防御性增量合并必须留审计');

  // 下一轮 tick 正常消费 b 的 revive todo 并派发 attempt 2
  const beforeB = s2.hub.dispatched.filter(d => d.run.nodeId === 'b').length;
  await s2.ctl.tick();
  assert.equal(s2.ctl.snapshot().nodes.b.state, 'dev');
  assert.equal(s2.ctl.snapshot().nodes.b.todo, null);
  assert.equal(s2.hub.dispatched.filter(d => d.run.nodeId === 'b').length, beforeB + 1);
  assert.equal(s2.runOf('b', 'dev').attempt, 2);
});

// ── #1125：链外提交合入远端 main 后，dev 与 integration-review 复活前推镜像 main，review 严格锁定 PR head ──
test('#1125 链外热修推入远端 main 后 dev 与 integration-review 复活吸收新提交，review 严格锁定原 PR head', async t => {
  const { existsSync, readFileSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { ensureMirror } = await import('../src/dag-mirror.mjs');
  const { createSlotRuntime } = await import('../src/dag-slots.mjs');
  const wipMod = await import('../src/dag-wip.mjs');

  const baseDir = mkdtempSync(path.join(tmpdir(), 'dag-1125-'));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  const gitSync = (cwd, args) => execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 't@local', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 't@local' },
  }).trim();

  const remoteDir = path.join(baseDir, 'remote.git');
  const seedDir = path.join(baseDir, 'seed');
  const runsDir = path.join(baseDir, 'runs');
  gitSync(baseDir, ['init', '--bare', remoteDir]);
  gitSync(baseDir, ['init', '-b', 'main', seedDir]);
  writeFileSync(path.join(seedDir, 'README.md'), 'init\n');
  gitSync(seedDir, ['add', '.']);
  gitSync(seedDir, ['commit', '-m', 'init']);
  gitSync(seedDir, ['remote', 'add', 'origin', remoteDir]);
  gitSync(seedDir, ['push', '-u', 'origin', 'main']);
  const c1 = gitSync(seedDir, ['rev-parse', 'HEAD']);
  gitSync(remoteDir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);

  // 为审阅节点 r 预置一条独立的 PR 分支提交 prSha（从 c1 分叉，不含后续链外热修）
  gitSync(seedDir, ['checkout', '-b', 'feat/pr-r']);
  writeFileSync(path.join(seedDir, 'pr-r.txt'), 'pr-r-change\n');
  gitSync(seedDir, ['add', '.']);
  gitSync(seedDir, ['commit', '-m', 'pr-r']);
  const prSha = gitSync(seedDir, ['rev-parse', 'HEAD']);
  gitSync(seedDir, ['push', 'origin', 'feat/pr-r']);
  gitSync(seedDir, ['checkout', 'main']);

  const { mirrorPath: mirrorDir } = await ensureMirror({ root: baseDir, remoteUrl: remoteDir, baseBranch: 'main' });
  // 把 prSha 也拉进 mirror，模拟 r 节点已在本机生成并推过该 PR 提交
  gitSync(mirrorDir, ['fetch', '-q', remoteDir, '+refs/heads/feat/pr-r:refs/heads/feat/pr-r']);

  const store = createRunStore({ directory: runsDir });
  const irNode = { ...mkNode('integration-review'), integration_review: true, contract: { ...mkNode('integration-review').contract, files: [] } };
  const root = store.createRun({
    project: seedDir, planId: 'p-1125', planDigest: 'd',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev',
    nodes: [mkNode('a'), mkNode('r'), irNode],
    remoteUrl: remoteDir, mirrorPath: mirrorDir, baseBranch: 'main', baseCommit: c1,
  });
  const rt = createSlotRuntime({ project: mirrorDir, gitDir: mirrorDir, runId: root.runId });
  await rt.ensureSlots();
  const hub = new FakeHub();
  const gh = {
    async createOrUpdatePr() { return { prUrl: 'https://github.com/o/r/pull/1' }; },
    async prHead() { return prSha; },
    async mergePr() { return { mergeCommit: c1 }; },
    async closePr() { return {}; },
  };
  const publisher = createPublisher({ store, rootRunId: root.runId, rt, gh, runTests: async () => ({ exitCode: 0, tail: '' }), baseRef: 'refs/heads/main' });
  // 保留真实 publisher.baseline（验证真实 git fetch 前推 owned mirror），仅简化 r 的 commitPr/verify
  publisher.commitPr = async ({ nodeId }) => {
    if (nodeId === 'r') return { prUrl: 'https://github.com/o/r/pull/1', commit: prSha };
    const e = new Error('no commits'); e.code = 'NOTHING_TO_PUBLISH'; throw e;
  };
  publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 } });
  const clock = { t: 1_000_000_000_000 };
  const ctl = createController({ store, rootRunId: root.runId, hub, rt, wip: wipMod, publisher, baseRef: 'refs/heads/main', now: () => clock.t });

  const runOf = (nodeId, role = 'dev') => store.listRuns().filter(r => r.nodeId === nodeId && r.role === role).sort((a, b) => a.generation - b.generation || a.attempt - b.attempt).at(-1);
  const claimAll = () => { for (const d of hub.dispatched) if (hub.runs.get(d.id).status === 'queued') hub.set(d.id, { status: 'claimed' }); };
  const receipt = (nodeId, role, outcome, over = {}) => {
    const run = runOf(nodeId, role);
    if (run.hub?.hubRunId) hub.set(run.hub.hubRunId, { status: 'done' });
    return store.advance(run.runId, { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId, role, generation: run.generation, attempt: run.attempt, outcome, ...over });
  };
  const blockNow = (nodeId, role) => {
    const run = runOf(nodeId, role);
    if (run.hub?.hubRunId) hub.set(run.hub.hubRunId, { status: 'done' });
    const file = path.join(runsDir, `${run.runId}.json`);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    data.status = 'blocked_unknown'; data.expectedAdvanceId = null;
    writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
  };

  // 第 1 轮：a、r、integration-review 均在 c1 派发
  await ctl.tick();
  claimAll();
  blockNow('a', 'dev');
  receipt('r', 'dev', 'done');
  receipt('integration-review', 'dev', 'waiting', { detail: { anchor: 'upstream', head: c1, p0: 0, p1: 1, p2: 0, p3: 0, reason: '等待链外修复' } });
  await ctl.tick();
  await turn();
  await ctl.tick();
  // r 已进入 review；让 r 的 review 也阻塞，方便随后 revive review
  claimAll();
  blockNow('r', 'review');
  await ctl.tick();
  assert.equal(ctl.snapshot().nodes.a.state, 'blocked');
  assert.equal(ctl.snapshot().nodes['integration-review'].state, 'waiting');
  assert.equal(ctl.snapshot().nodes.r.state, 'blocked');
  assert.equal(ctl.snapshot().nodes.r.blockedRole, 'review');

  // 链外热修直接合入远端 main（c2）
  writeFileSync(path.join(seedDir, 'hotfix.txt'), 'out-of-band-hotfix\n');
  gitSync(seedDir, ['add', '.']);
  gitSync(seedDir, ['commit', '-m', 'hotfix on main']);
  gitSync(seedDir, ['push', 'origin', 'main']);
  const c2 = gitSync(seedDir, ['rev-parse', 'HEAD']);
  assert.notEqual(c2, c1);
  assert.equal(gitSync(mirrorDir, ['rev-parse', 'refs/heads/main']), c1, '复活前 owned mirror 仍停留在旧基线 c1');

  // 触发 dev(a)、integration-review、review(r) 复活
  ctl.revive('a', 'blocked-resolved', { evidence: '链外热修已合入' });
  ctl.revive('integration-review', 'change-approach', { evidence: '在最新 main 重审' });
  ctl.revive('r', 'blocked-resolved', { evidence: '重试审阅 PR' });
  await ctl.tick();

  const snap = ctl.snapshot().nodes;
  assert.equal(snap.a.state, 'dev');
  assert.equal(snap['integration-review'].state, 'dev');
  assert.equal(snap.r.state, 'review');
  assert.equal(gitSync(mirrorDir, ['rev-parse', 'refs/heads/main']), c2, '复活前已显式前推 owned mirror 的 refs/heads/main 至 c2');

  const aHead = gitSync(rt.slotPath(snap.a.slot), ['rev-parse', 'HEAD']);
  const irHead = gitSync(rt.slotPath(snap['integration-review'].slot), ['rev-parse', 'HEAD']);
  const rHead = gitSync(rt.slotPath(snap.r.slot), ['rev-parse', 'HEAD']);
  assert.equal(aHead, c2, 'dev 复活 worktree HEAD 必须包含链外新提交 c2');
  assert.equal(existsSync(path.join(rt.slotPath(snap.a.slot), 'hotfix.txt')), true);
  assert.equal(irHead, c2, 'integration-review 复活 worktree HEAD 必须包含链外新提交 c2');
  assert.equal(existsSync(path.join(rt.slotPath(snap['integration-review'].slot), 'hotfix.txt')), true);
  assert.equal(rHead, prSha, 'review 角色重跑必须严格锁定原 PR head SHA 不受 main 前推影响');
  assert.equal(existsSync(path.join(rt.slotPath(snap.r.slot), 'hotfix.txt')), false);
});

// ── #1139：integration-review 零登记 patchWait 记录 anchorMainSha/parkedAt，远端 main 前推下轮自动复活 ──
test('#1139 integration-review 零登记 patchWait 远端 main 前推后下轮 tick 自动复活重审，有未合入已登记补丁时不误触发', async t => {
  const irNode = { ...mkNode('integration-review'), integration_review: true, contract: { ...mkNode('integration-review').contract, files: [] } };
  const s = setup([mkNode('a'), irNode]);
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));
  let remoteMain = '1111111111111111111111111111111111111111';
  const baselineCalls = [];
  s.publisher.baseline = async args => {
    baselineCalls.push(args);
    return { head: remoteMain };
  };
  const origPrepare = s.rt.prepare;
  s.rt.prepare = async a => {
    const r = await origPrepare(a);
    return a.base === 'origin/main' ? { ...r, baseCommit: remoteMain } : r;
  };
  s.ctl = createController({
    store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip,
    publisher: s.publisher, now: () => s.clock.t, unregisteredGraceMs: 120_000,
  });

  await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'dev', 'done');
  await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'review', 'accepted');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'dev');

  // integration-review 发现 P1 进入零登记 patchWait
  s.claimAll();
  const parkAt = s.clock.t;
  s.receipt('integration-review', 'dev', 'waiting', {
    detail: { anchor: 'upstream', head: remoteMain, p0: 0, p1: 1, p2: 0, p3: 0, reason: 'P1：缺边界校验' },
  });
  await s.ctl.tick();
  const parked = s.ctl.snapshot().nodes['integration-review'];
  assert.equal(parked.state, 'waiting');
  assert.equal(parked.waiting.patchWait, true);
  assert.equal(parked.waiting.anchorMainSha, remoteMain);
  assert.equal(parked.waiting.parkedAt, parkAt);
  assert.equal(parked.waiting.unregisteredGraceMs, 120_000);
  assert.equal(PATCH_WAIT_UNREGISTERED_GRACE_MS, 300_000);

  // 主干未前推时下轮 tick 保持等待，不误复活
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting');
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'integration-review').length, 1);

  // 链外修复直接合入远端 main（零登记 patches: []），下轮 tick 立即自动复活重审
  remoteMain = '2222222222222222222222222222222222222222';
  s.clock.t += 10_000;
  await s.ctl.tick();
  const revived = s.ctl.snapshot().nodes['integration-review'];
  assert.equal(revived.state, 'dev', '主干前推且无未合入登记补丁时下轮 tick 自动复活');
  assert.equal(revived.prepareBase, remoteMain, '复活重审基线指向最新 main SHA');
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'integration-review').length, 2);
  assert.equal(s.runOf('integration-review', 'dev').attemptReason, 'upstream-main-advanced');
  assert.ok(baselineCalls.some(c => c?.refreshRemote === true), '同步与复活必须显式带 refreshRemote: true');
});

test('tierBumpByRole 按角色隔离并兼容旧单值 tierBump；非能力失败不升档且永不进入 xhigh', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  // dev 3 次 capability_gap 失败 → dev 升档到 standard，但 review 仍保持 light
  for (let i = 0; i < 3; i++) {
    s.claimAll();
    s.receipt('a', 'dev', 'failed', { detail: { failureCategory: 'capability_gap', tests: 'complex invariant failed' } });
    await s.ctl.tick();
  }
  const snapDev = s.ctl.snapshot().nodes.a;
  assert.deepEqual(snapDev.tierBumpByRole, { dev: 1, review: 0 });
  assert.equal(s.hub.last('a', 'dev').tier, 'standard');

  s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').tier, 'light', 'dev 升档不得抬高独立审阅档位');

  // 兼容旧单值 tierBump：注入无 tierBumpByRole 的旧状态（tierBump=2, approachRole=dev），review 仍为 light
  const root = s.store.getRun(s.root.runId);
  delete root.publish.nodes.a.tierBumpByRole;
  root.publish.nodes.a.tierBump = 2;
  root.publish.nodes.a.approachRole = 'dev';
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  const rv = s.runOf('a', 'review');
  s.hub.set(rv.hub.hubRunId, { status: 'done', receipts: [] });
  await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').tier, 'light', '旧单值 dev tierBump 不得泄漏到 review');

  // 审阅满 3 次非能力失败（deps）→ 换打法不升档（仍 light）
  const sDeps = setup([mkNode('d')]);
  await sDeps.ctl.tick();
  for (let i = 0; i < 3; i++) {
    sDeps.claimAll();
    sDeps.receipt('d', 'dev', 'failed', { detail: { failureCategory: 'deps', tests: 'ERR_MODULE_NOT_FOUND' } });
    await sDeps.ctl.tick();
  }
  assert.equal(sDeps.hub.last('d', 'dev').tier, 'light');
  assert.deepEqual(sDeps.ctl.snapshot().nodes.d.tierBumpByRole, { dev: 0, review: 0 });
  assert.equal(sDeps.ctl.snapshot().approachChanges[0].failureCategory, 'deps');

  // 整合审阅在控制器中按全链事实定档：普通链无敏感/换打法保守按 standard，不硬编码 heavy
  const sIr = setup([
    mkNode('n1'),
    { id: 'integration-review', depends_on: ['n1'], integration_review: true, contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: [] } },
  ]);
  await sIr.ctl.tick(); sIr.claimAll(); sIr.receipt('n1', 'dev', 'done');
  await sIr.ctl.tick(); sIr.claimAll(); sIr.receipt('n1', 'review', 'accepted');
  await sIr.ctl.tick();
  assert.equal(sIr.hub.last('integration-review', 'dev').tier, 'standard');
});

test('开发失败模板带 failureCategory 与口径：按真实模板回执或容量不足文本满 3 次可升 standard 并回传 strategy', async () => {
  const templatesOf = prompt => prompt.split('\n').filter(line => line.startsWith('{"events":')).map(line => {
    const event = JSON.parse(line).events[0];
    return { event, receipt: JSON.parse(event.detail) };
  });

  // 场景 1：严格按派发 prompt 中的 failed 模板填 failureCategory=capability_gap
  const s = setup([mkNode('cap')]);
  await s.ctl.tick();
  const firstPrompt = s.hub.last('cap', 'dev').prompt;
  const failTpl = templatesOf(firstPrompt).find(t => t.receipt.outcome === 'failed');
  assert.ok(failTpl, 'dev 提示必须提供 failed 回执模板');
  assert.match(String(failTpl.receipt.detail?.failureCategory || ''), /capability_gap.*env.*auth.*deps/, 'failed 模板必须包含 failureCategory 占位');
  assert.match(firstPrompt, /failureCategory[^\n]*capability_gap/, 'dev 提示必须写明 failureCategory 可选值口径');
  assert.equal(evaluateAdvance(s.store.getRun(s.runOf('cap', 'dev').runId), failTpl.receipt).verdict, 'apply', '含 failureCategory 占位的 failed 模板须逐字被状态机接受');

  for (let i = 0; i < 3; i++) {
    s.claimAll();
    const dispatched = s.hub.last('cap', 'dev');
    // #1655：light 档前两次（初跑与第 1 轮重试）为 light，进入第 2 轮重试自动阶梯升至 standard
    const expectedTier = i < 2 ? 'light' : 'standard';
    assert.equal(dispatched.tier, expectedTier, `第 ${i + 1} 次应为 ${expectedTier}`);
    const tpl = templatesOf(dispatched.prompt).find(t => t.receipt.outcome === 'failed');
    const receipt = { ...tpl.receipt, detail: { ...tpl.receipt.detail, failureCategory: 'capability_gap', tests: '复杂状态机未收敛' } };
    s.hub.set(dispatched.id, { status: 'done', receipts: [receipt] });
    await s.ctl.tick();
  }
  assert.equal(s.hub.last('cap', 'dev').tier, 'standard', '按真实模板报 capability_gap 满 3 次应升档到 standard');
  assert.deepEqual(s.ctl.snapshot().nodes.cap.tierBumpByRole, { dev: 1, review: 0 });
  assert.match(s.hub.last('cap', 'dev').prompt, /strategy=tier-up/, '换打法重派提示应写入 strategy');

  // 场景 2：未改占位符但 tests 写容量不足表述，同样识别为 capability_gap 并升档
  const sCapText = setup([mkNode('cap-text')]);
  await sCapText.ctl.tick();
  for (let i = 0; i < 3; i++) {
    sCapText.claimAll();
    const dispatched = sCapText.hub.last('cap-text', 'dev');
    const tpl = templatesOf(dispatched.prompt).find(t => t.receipt.outcome === 'failed');
    const receipt = { ...tpl.receipt, detail: { ...tpl.receipt.detail, tests: '确实因容量无法完成本节点，请求升档或拆批' } };
    sCapText.hub.set(dispatched.id, { status: 'done', receipts: [receipt] });
    await sCapText.ctl.tick();
  }
  assert.equal(sCapText.hub.last('cap-text', 'dev').tier, 'standard', '容量不足类文本满 3 次应识别为 capability_gap 并升档到 standard');
  assert.equal(sCapText.ctl.snapshot().approachChanges[0].failureCategory, 'capability_gap');
});

test('审阅 rework 模板带 failureCategory：三次能力不足 rework 使开发升档而审阅档位不变，env/deps/auth 不升档', async () => {
  const templatesOf = prompt => prompt.split('\n').filter(line => line.startsWith('{"events":')).map(line => {
    const event = JSON.parse(line).events[0];
    return { event, receipt: JSON.parse(event.detail) };
  });

  // 场景 1：审阅三次 rework 均标明 failureCategory=capability_gap → dev 升 standard，独立 review 仍为 light
  const s = setup([mkNode('rw')]);
  await s.ctl.tick();
  for (let i = 0; i < 3; i++) {
    s.claimAll();
    // #1655：g1a1 与 g1a2（第 1 轮返工）为 light，g1a3（第 2 轮审阅返工）自动阶梯升至 standard
    const expectedDevTier = i < 2 ? 'light' : 'standard';
    assert.equal(s.hub.last('rw', 'dev').tier, expectedDevTier, `g1a${i + 1} dev 应为 ${expectedDevTier}`);
    s.receipt('rw', 'dev', 'done', { detail: { prUrl: 'https://example.invalid/pr/1', commit: `c${i + 1}`, tests: 'npm test ok' } });
    await s.ctl.tick();
    const revDispatched = s.hub.last('rw', 'review');
    assert.equal(revDispatched.tier, 'light', `g1a${i + 1} review 应为 light`);
    if (i === 0) {
      const rwTpl = templatesOf(revDispatched.prompt).find(t => t.receipt.outcome === 'rework');
      assert.ok(rwTpl, 'review 提示必须提供 rework 回执模板');
      assert.match(String(rwTpl.receipt.detail?.failureCategory || ''), /capability_gap.*env.*auth.*deps/, 'rework 模板必须包含 failureCategory 占位');
      assert.match(revDispatched.prompt, /failureCategory[^\n]*capability_gap/, 'review 提示必须写明 failureCategory 可选值口径');
      assert.equal(evaluateAdvance(s.store.getRun(s.runOf('rw', 'review').runId), rwTpl.receipt).verdict, 'apply', '含 failureCategory 占位的 rework 模板须逐字被状态机接受');
    }
    s.claimAll();
    const rwTpl = templatesOf(revDispatched.prompt).find(t => t.receipt.outcome === 'rework');
    const reworkReceipt = {
      ...rwTpl.receipt,
      detail: { ...rwTpl.receipt.detail, pr: 1, head: s.ctl.snapshot().nodes.rw.commit, p1: 1, failureCategory: 'capability_gap', tests: '核心并发逻辑错误，当前档位模型能力不足' },
    };
    s.hub.set(revDispatched.id, { status: 'done', receipts: [reworkReceipt] });
    await s.ctl.tick();
  }
  assert.equal(s.hub.last('rw', 'dev').tier, 'standard', '审阅 rework 三次标明 capability_gap 后 dev 应升档到 standard');
  assert.deepEqual(s.ctl.snapshot().nodes.rw.tierBumpByRole, { dev: 1, review: 0 });
  assert.equal(s.ctl.snapshot().approachChanges[0].failureCategory, 'capability_gap');
  assert.equal(s.ctl.snapshot().approachChanges[0].role, 'dev');

  // g2a1 dev 通过后进入独立审阅：审阅档位仍保持 light
  s.claimAll();
  s.receipt('rw', 'dev', 'done');
  await s.ctl.tick();
  assert.equal(s.hub.last('rw', 'review').tier, 'light', 'dev 升档后独立审阅仍必须保持 light');

  // 场景 2：审阅三次 rework 分别为 env / deps / auth 时，dev 换打法但不升档
  for (const [idx, cat] of ['env', 'deps', 'auth'].entries()) {
    const nodeId = `rw-plain-${idx}`;
    const sNonCap = setup([mkNode(nodeId)]);
    await sNonCap.ctl.tick();
    assert.equal(sNonCap.hub.last(nodeId, 'dev').tier, 'light', `${cat} 初始应为 light`);
    for (let i = 0; i < 3; i++) {
      sNonCap.claimAll();
      sNonCap.receipt(nodeId, 'dev', 'done');
      await sNonCap.ctl.tick();
      sNonCap.claimAll();
      const revDispatched = sNonCap.hub.last(nodeId, 'review');
      const rwTpl = templatesOf(revDispatched.prompt).find(t => t.receipt.outcome === 'rework');
      const reworkReceipt = {
        ...rwTpl.receipt,
        detail: { ...rwTpl.receipt.detail, pr: 1, head: sNonCap.ctl.snapshot().nodes[nodeId].commit, p2: 1, failureCategory: cat, tests: `rework due to ${cat}` },
      };
      sNonCap.hub.set(revDispatched.id, { status: 'done', receipts: [reworkReceipt] });
      await sNonCap.ctl.tick();
    }
    assert.equal(sNonCap.hub.last(nodeId, 'dev').tier, 'light', `${cat} rework 不得升档`);
    assert.deepEqual(sNonCap.ctl.snapshot().nodes[nodeId].tierBumpByRole, { dev: 0, review: 0 }, `${cat} tierBumpByRole 必须保持 0`);
    assert.equal(sNonCap.ctl.snapshot().approachChanges[0].failureCategory, cat);
  }
});

// 回归：verificationTail 在回执/输出文本解析边界剥离 billion-context 压缩提示行，不破坏尾部摘要。
test('verificationTail strips billion-context compressed hint lines without corrupting the tail', async () => {
  const { verificationTail } = await import('../src/dag-controller.mjs');
  const tail = [
    '📦 [ACP] Compressed 4200->600 tokens',
    'node-a 验证通过：测试 12/12 全绿。',
    '📦 [ACP] Compressed 800->120 tokens',
  ].join('\n');
  const out = verificationTail(tail);
  assert.ok(out.includes('node-a 验证通过：测试 12/12 全绿。'), '尾部摘要必须保留');
  assert.ok(!out.includes('📦 [ACP] Compressed'), '压缩提示行必须被剥离');
});

test('旧 review run 因 hub-terminal-slot-release 取消后，新 dev 完成仍能派生下一轮独立审阅', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done');
  await s.ctl.tick();

  // 模拟旧 review run 在 Hub 侧已取消且未交回执，控制器释放槽位将其标记为 hub-terminal-slot-release。
  const oldReview = s.runOf('a', 'review');
  s.claimAll();
  s.hub.set(oldReview.hub.hubRunId, { status: 'cancelled', receipts: [] });
  s.store.cancel(oldReview.runId, { reason: 'hub-terminal-slot-release' });

  // 节点后续回到 dev 并交付新提交，控制器进入 review 时必须能基于旧 review 派生 attempt 2。
  const root = s.store.getRun(s.root.runId);
  root.publish.nodes.a.state = 'review';
  root.publish.nodes.a.todo = { kind: 'review' };
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  await s.ctl.tick();

  const snap = s.ctl.snapshot();
  assert.equal(snap.nodes.a.lastError, null, 'hub-terminal-slot-release 收口后不得阻塞下一轮审阅派生');
  assert.equal(snap.nodes.a.todo, null);
  const newReview = s.runOf('a', 'review');
  assert.equal(newReview.attempt, 2);
  assert.equal(newReview.supersedes, oldReview.runId);
  assert.equal(newReview.status, 'claimed');
});

test('已验收节点延迟释放槽位在同轮 tick 优先释放，待复活节点不再白等一轮', async () => {
  const s = setup(['n1', 'n2', 'n3', 'n4', 'n5', 'n6'].map(id => mkNode(id)));
  await s.ctl.tick(); s.claimAll();
  // n1 完成 dev + review 合并验收，但验收当下 Hub review 尚未终态，导致 n1 暂时还占着槽位 1。
  s.receipt('n1', 'dev', 'done');
  await s.ctl.tick(); s.claimAll();
  const rev = s.runOf('n1', 'review');
  // 直接通过 store.advance 让 review 变 done，但保持 Hub run 仍为 claimed，阻止验收当下释放槽位。
  s.store.advance(rev.runId, {
    advanceId: rev.expectedAdvanceId, runId: rev.runId, nodeId: 'n1', role: 'review',
    generation: rev.generation, attempt: rev.attempt, outcome: 'accepted',
    detail: { pr: 1, head: 'sha-n1', p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' },
  });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'accepted');
  assert.notEqual(s.ctl.snapshot().nodes.n1.slot, null, 'Hub 未终态时槽位先保留');

  // 让 n2 进入 blocked 并安排 revive 待办（无槽位），此时槽位 1..5 仍被占满（n1 占 1，n3..n6 占 2..5）。
  await s.blockNow('n2', 'dev');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n2.state, 'blocked');
  assert.equal(s.ctl.snapshot().nodes.n2.slot, null);
  s.ctl.revive('n2', 'blocked-resolved', { evidence: 'ready' });

  // 现在 n1 的 Hub review 到达终态：本轮 tick 必须先释放 n1 的槽位，并在同一轮派发 n2 的 revive！
  s.hub.set(rev.hub.hubRunId, { status: 'done' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n1.slot, null, 'n1 槽位已释放');
  assert.equal(s.ctl.snapshot().nodes.n2.state, 'dev', 'n2 必须在同轮 tick 获得刚释放的槽位并派发');
  assert.equal(s.ctl.snapshot().nodes.n2.todo, null);
  assert.equal(s.runOf('n2', 'dev').attempt, 2);
});

test('dispatchReady 收养未占槽 queued run 时遵守资源降级上限，不超额派发，恢复后立即推进', async () => {
  const { createController } = await import('../src/dag-controller.mjs');
  let limit = 3;
  const throttle = { refresh: () => ({ enabled: true, limit, phase: limit < 5 ? 'degraded' : 'normal', reason: `limit=${limit}`, monitor: { ok: true, level: limit < 5 ? 'critical' : 'normal' } }) };
  const s = setup(['n1', 'n2', 'n3', 'n4', 'n5'].map(id => mkNode(id)));
  s.ctl = createController({ store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip, publisher: s.publisher, now: () => s.clock.t, throttle });
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 3, '降级上限 3 只派 3 路');

  // 模拟崩溃残留：n4 已创建 queued run（slot:null），但节点视图仍 pending。
  s.store.createNodeRun(s.root.runId, { nodeId: 'n4', role: 'dev' });
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 3, '收养未占槽 queued run 时绝不能超过降级上限 3');
  assert.equal(s.ctl.snapshot().nodes.n4.state, 'pending');
  assert.equal(s.ctl.snapshot().dispatchStatus.nodes.n4.reason, 'resource_throttle');

  // 内存恢复 3→4→5：分步补派 n4 和 n5
  limit = 4;
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 4, '恢复到 4 路时立即派发 n4');
  assert.equal(s.ctl.snapshot().nodes.n4.state, 'dev');
  assert.equal(s.ctl.snapshot().dispatchStatus.nodes.n5.reason, 'resource_throttle');
  limit = 5;
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 5, '恢复到 5 路时立即派发 n5');
});

test('unknown 状态 fail-closed：cancelStep 不取消 unknown run，releaseNodeSlot 对 unknown 返回 false 不抛错', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const run1 = s.runOf('a', 'dev');
  // 场景 1：cancelStep 遇 Hub 返回 unknown，标记 unknown 且绝不调 hub.cancel、不释放槽位。
  s.hub.set(run1.hub.hubRunId, { status: 'unknown' });
  s.ctl.cancel();
  await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').status, 'unknown');
  assert.deepEqual(s.hub.cancelled, [], 'unknown run 不得调用 hub.cancel');
  assert.notEqual(s.ctl.snapshot().nodes.a.slot, null, 'unknown run 不得释放槽位');
  assert.equal(s.ctl.snapshot().dispatchStatus.nodes.a.reason, 'unknown_status');

  // 场景 2：即使 Hub 之后返回 done，releaseNodeSlot 对本地 status=unknown 仍必须 fail-closed 返回 false（不抛非法状态迁移）
  s.hub.set(run1.hub.hubRunId, { status: 'done' });
  assert.equal(await s.ctl.releaseNode('a'), false);
  assert.notEqual(s.ctl.snapshot().nodes.a.slot, null, 'unknown 槽位只能走经核验的 slot-release');
});

test('真实有效上限与可信原因数据：覆盖 N<C、N=C、N>C、串行依赖、上游阻塞、暂停/未路由、监控未知与重启恢复', async () => {
  const { createController } = await import('../src/dag-controller.mjs');

  // 1) N<C (N=2, C=4), N=C (N=3, C=3), N>C (N=5, C=2) 经 verified effectiveLimit 控制且给出可信原因
  for (const [nCount, cap] of [[2, 4], [3, 3], [5, 2]]) {
    const nodes = Array.from({ length: nCount }, (_, i) => mkNode(`n${i + 1}`));
    const s = setup(nodes);
    s.ctl = createController({
      store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip, publisher: s.publisher,
      now: () => s.clock.t,
      effectiveLimit: () => ({ limit: cap, source: 'rule_limit', reason: `规则并行上限 ${cap}` }),
    });
    await s.ctl.tick();
    assert.equal(s.hub.dispatched.length, Math.min(nCount, cap), `N=${nCount},C=${cap} 应派 min(N,C)`);
    const ds = s.ctl.snapshot().dispatchStatus;
    assert.equal(ds.limits.effective, cap);
    assert.equal(ds.counts.runnableUndispatched, Math.max(0, nCount - cap));
    if (nCount > cap) {
      assert.equal(ds.waitingReason, 'rule_limit');
      assert.equal(ds.nodes[`n${cap + 1}`].reason, 'rule_limit');
      assert.equal(ds.nodes[`n${cap + 1}`].dispatchable, true);
    }
  }

  // 2) 串行依赖 (a -> b -> c) 与独立节点 d：只有 a 和 d 同时执行，b/c 给出 dependency_waiting；a blocked 时 b/c 变 upstream_blocked
  const sDep = setup([mkNode('a'), mkNode('b', ['a']), mkNode('c', ['b']), mkNode('d')]);
  await sDep.ctl.tick();
  assert.deepEqual(sDep.hub.dispatched.map(d => d.run.nodeId).sort(), ['a', 'd']);
  sDep.claimAll();
  await sDep.ctl.tick();
  const dsDep = sDep.ctl.snapshot().dispatchStatus;
  assert.equal(dsDep.counts.running, 2);
  assert.equal(dsDep.counts.dependencyWaiting, 2);
  assert.equal(dsDep.nodes.a.reason, 'running');
  assert.equal(dsDep.nodes.d.reason, 'running');
  assert.equal(dsDep.nodes.b.reason, 'dependency_waiting');
  assert.deepEqual(dsDep.nodes.b.waitingOn, ['a']);
  assert.equal(dsDep.nodes.c.reason, 'dependency_waiting');
  assert.deepEqual(dsDep.nodes.c.waitingOn, ['b']);
  assert.equal(dsDep.waitingReason, 'dependency_waiting');

  await sDep.blockNow('a', 'dev');
  await sDep.ctl.tick();
  const dsBlocked = sDep.ctl.snapshot().dispatchStatus;
  assert.equal(dsBlocked.nodes.a.reason, 'blocked');
  assert.equal(dsBlocked.nodes.b.reason, 'upstream_blocked');
  assert.equal(dsBlocked.nodes.c.reason, 'upstream_blocked');
  assert.equal(dsBlocked.nodes.d.reason, 'running', '独立任务不被阻塞链波及');

  // 3) Hub queued 但无有效限额证据 → hub_queued_unverified（不猜容量满）；规则暂停 unrouted → rule_paused
  const sQueue = setup([mkNode('q1'), mkNode('p1')]);
  const origDispatch = sQueue.hub.dispatch.bind(sQueue.hub);
  sQueue.hub.dispatch = async req => {
    const res = await origDispatch(req);
    if (req.run.nodeId === 'p1') req.onDispatchMeta?.({ eventType: 'dag.p.dev', routed: [], unrouted: true, ruleName: 'DAG·p·dev', rulePaused: true, ruleLimit: null, agentLimit: null, hostDetoured: false });
    return res;
  };
  await sQueue.ctl.tick();
  const dsQ = sQueue.ctl.snapshot().dispatchStatus;
  assert.equal(dsQ.nodes.q1.reason, 'hub_queued_unverified', '无证据的 Hub 排队不猜容量满');
  assert.equal(dsQ.nodes.p1.reason, 'rule_paused', '规则暂停且 routed=[] 明确标 rule_paused');

  // 4) 监控不可用时显式标 monitorOk:false；控制器重启后保留 dispatchStatus 且不重复派发
  const sMon = setup([mkNode('m1')]);
  sMon.ctl = createController({
    store: sMon.store, rootRunId: sMon.root.runId, hub: sMon.hub, rt: sMon.rt, wip: sMon.wip, publisher: sMon.publisher,
    now: () => sMon.clock.t,
    throttle: { refresh: () => ({ enabled: true, limit: 5, phase: 'normal', reason: '内存监控不可用', monitor: { ok: false, problem: '状态文件过期' } }) },
  });
  await sMon.ctl.tick();
  assert.equal(sMon.ctl.snapshot().dispatchStatus.limits.memThrottle.monitorOk, false);
  const restarted = createController({
    store: sMon.store, rootRunId: sMon.root.runId, hub: sMon.hub, rt: sMon.rt, wip: sMon.wip, publisher: sMon.publisher,
    now: () => sMon.clock.t,
  });
  assert.equal(restarted.snapshot().dispatchStatus.counts.queuedAtHub, 1, '重启后立即可读落盘 dispatchStatus');
  await restarted.tick();
  assert.equal(sMon.hub.dispatched.length, 1, '重启后不重复派发');
});

const externalDelivery = ({ prUrl, nodeId }) => ({
  prUrl,
  prNumber: Number(String(prUrl).match(/\d+$/)?.[0]),
  merged: true,
  headSha: (nodeId === 'a' ? 'a' : 'b').repeat(40),
  mergeCommit: (nodeId === 'a' ? 'c' : 'd').repeat(40),
  reviewedHeadSha: (nodeId === 'a' ? 'a' : 'b').repeat(40),
  mergedAt: '2026-12-30T00:00:00.000Z',
  files: [`src/${nodeId}.mjs`],
});

test('外部交付对账只接受完整批次，拒绝部分节点且不停止现有 worker', async () => {
  const s = setup([mkNode('a'), mkNode('b', ['a'])], {
    inspectExternalDelivery: async input => externalDelivery(input),
    inspectIntegrationReview: async () => ({ closed: true, closedAt: '2026-12-30T00:00:00.000Z' }),
  });
  await s.ctl.tick();
  const before = s.ctl.snapshot();
  await assert.rejects(
    () => s.ctl.reconcileDelivery({ deliveries: [{ nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' }] }),
    /完整覆盖所有未验收节点/,
  );
  assert.equal(s.hub.cancelled.length, 0, '拒绝必须发生在取消 worker 前');
  assert.equal(s.ctl.snapshot().nodes.a.state, before.nodes.a.state);
});

test('外部交付对账先终结现有 worker，再原子登记已核验 PR 和整合审阅', async () => {
  const integration = { nodeId: 'integration-review', issueUrl: 'https://github.com/x/y/issues/9' };
  const s = setup([
    mkNode('a'),
    { ...mkNode('integration-review', ['a']), issue_url: integration.issueUrl, integration_review: true, read_only: true, contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: [] } },
  ], {
    inspectExternalDelivery: async input => externalDelivery(input),
    inspectIntegrationReview: async input => ({ ...input, closed: true, closedAt: '2026-12-30T00:00:00.000Z' }),
  });
  await s.ctl.tick();
  const live = s.runOf('a');
  assert.equal(live.status, 'claimed');
  const out = await s.ctl.reconcileDelivery({
    deliveries: [
      { nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' },
      integration,
    ],
  });
  assert.equal(s.hub.cancelled.includes(live.hub.hubRunId), true);
  assert.equal(s.store.getRun(live.runId).status, 'cancelled');
  assert.equal(s.store.getRun(live.runId).cancelReason, 'external-delivery-reconciled');
  assert.equal(out.nodes.a.state, 'accepted');
  assert.equal(out.nodes.a.externalDelivery.prUrl, 'https://github.com/x/y/pull/1');
  assert.equal(out.nodes.a.codeReviewEvidence.deliverySource, 'external-delivery-reconciliation');
  assert.equal(out.nodes['integration-review'].state, 'accepted');
  assert.equal(out.nodes['integration-review'].externalDelivery.issueUrl, integration.issueUrl);
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
  assert.equal(s.wip.calls.some(call => call[0] === 'release'), true);
});

test('外部交付对账拒绝未终结的 Hub worker，且不写任何节点验收', async () => {
  const s = setup([mkNode('a')], { inspectExternalDelivery: async input => externalDelivery(input) });
  await s.ctl.tick();
  const live = s.runOf('a');
  s.hub.cancel = async id => { s.hub.cancelled.push(id); };
  await assert.rejects(
    () => s.ctl.reconcileDelivery({ deliveries: [{ nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' }] }),
    /尚未终结/,
  );
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.equal(s.store.getRun(live.runId).status, 'claimed');
});

test('外部交付对账拒绝超出节点冻结范围的 PR 改动，且不停止 worker', async () => {
  const s = setup([mkNode('a')], { inspectExternalDelivery: async input => ({ ...externalDelivery(input), files: ['src/unrelated.mjs'] }) });
  await s.ctl.tick();
  await assert.rejects(
    () => s.ctl.reconcileDelivery({ deliveries: [{ nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' }] }),
    /超出冻结文件范围/,
  );
  assert.equal(s.hub.cancelled.length, 0);
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
});

test('外部交付对账拒绝计划快照之外的整合审阅 Issue，且不停止 worker', async () => {
  const planned = 'https://github.com/x/y/issues/9';
  const s = setup([
    mkNode('a'),
    { ...mkNode('integration-review', ['a']), issue_url: planned, integration_review: true, read_only: true, contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: [] } },
  ], {
    inspectExternalDelivery: async input => externalDelivery(input),
    inspectIntegrationReview: async () => ({ closed: true, closedAt: '2026-12-30T00:00:00.000Z' }),
  });
  await s.ctl.tick();
  await assert.rejects(
    () => s.ctl.reconcileDelivery({ deliveries: [
      { nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' },
      { nodeId: 'integration-review', issueUrl: 'https://github.com/x/y/issues/10' },
    ] }),
    /计划快照指定的 Issue/,
  );
  assert.equal(s.hub.cancelled.length, 0);
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
});

test('外部交付对账在最终节点写入失败后可用同一批证据恢复', async () => {
  const s = setup([mkNode('a')], { inspectExternalDelivery: async input => externalDelivery(input) });
  await s.ctl.tick();
  const live = s.runOf('a');
  const write = s.store.updateRun.bind(s.store);
  let failOnce = true;
  s.store.updateRun = (...args) => {
    if (failOnce) { failOnce = false; throw new Error('injected root write failure'); }
    return write(...args);
  };
  const input = { deliveries: [{ nodeId: 'a', prUrl: 'https://github.com/x/y/pull/1' }] };
  await assert.rejects(() => s.ctl.reconcileDelivery(input), /injected root write failure/);
  assert.equal(s.store.getRun(live.runId).status, 'cancelled');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  const recovered = await s.ctl.reconcileDelivery(input);
  assert.equal(recovered.nodes.a.state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});

// ── Spec §2.3 verify-budget-and-cache-contract：控制器接线层（union 定档 / 同 commit 摘要绑定 / 只读注入 / 遥测）──

const shaOf = ch => ch.repeat(40);

test('commitPr 实际改动文件与声明文件 union 最高风险定档：门禁文件必升 V3', async () => {
  const s = setup([mkNode('a')]);
  const verifies = [];
  s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit: shaOf('a'), changedFiles: ['src/dag-controller.mjs'] });
  s.publisher.verify = async input => { verifies.push(input); return { ok: true, tests: { exitCode: 0 } }; };
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(verifies.length, 1);
  const input = verifies[0];
  assert.deepEqual(input.declaredFiles, ['src/a.mjs'], '声明文件取自节点契约');
  assert.deepEqual(input.changedFiles, ['src/dag-controller.mjs'], 'commitPr 回传的实际改动文件原样传入');
  assert.equal(input.verifyBudget.verifyTier, 'V3', 'union 触及门禁/执行器文件必须升 V3');
  assert.ok(input.verifyBudget.reasons.some(reason => reason.startsWith('v3-gate-file:')));
});

test('敏感控制面文件 union 定档升 V2', async () => {
  const s = setup([mkNode('a')]);
  let input = null;
  s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit: shaOf('b'), changedFiles: ['src/config.mjs'] });
  s.publisher.verify = async ctx => { input = ctx; return { ok: true, tests: { exitCode: 0 } }; };
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(input.verifyBudget.verifyTier, 'V2');
  assert.ok(input.verifyBudget.reasons.some(reason => reason.startsWith('v2-sensitive-file:')));
});

test('文档盲区 fail-closed 回落 V1：未注册文档改动绝不进 V0 档', async () => {
  const node = mkNode('a');
  node.contract.files = ['docs/2026-12-31-unregistered-doc.md'];
  const s = setup([node]);
  let input = null;
  s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit: shaOf('c'), changedFiles: ['docs/2026-12-31-unregistered-doc.md'] });
  s.publisher.verify = async ctx => { input = ctx; return { ok: true, tests: { exitCode: 0 } }; };
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(input.verifyBudget.verifyTier, 'V1');
  assert.equal(input.verifyBudget.failClosed, true, '未映射文档必须 fail-closed');
});

test('旧 commitPr 未回传 changedFiles：不预判 verifyBudget，兼容 publisher 现取 git', async () => {
  const s = setup([mkNode('a')]);
  let input = null;
  s.publisher.verify = async ctx => { input = ctx; return { ok: true, tests: { exitCode: 0 } }; };
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(input.verifyBudget, undefined, '无实际改动清单时不得凭声明单方面降档');
  assert.equal(input.changedFiles, undefined);
  assert.deepEqual(input.declaredFiles, ['src/a.mjs']);
});

test('verify 通过后同 commit 已验证摘要绑定节点状态并只读注入审阅提示词', async () => {
  const s = setup([mkNode('a')]);
  const commit = shaOf('d');
  const verifiedAt = '2026-12-31T00:00:00.000Z';
  const summary = JSON.stringify({ commit, verifyTier: 'V1', command: 'npm run test:base', changedFiles: ['src/a.mjs'], envContractDigest: 'envdig', verifiedAt });
  s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit, changedFiles: ['src/a.mjs'] });
  s.publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 }, verifyTier: 'V1', command: 'npm run test:base', envContractDigest: 'envdig', changedFiles: ['src/a.mjs'], verifiedAt, verifiedSummary: summary, cached: true });
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const n = s.ctl.snapshot().nodes.a;
  assert.equal(n.verifyEvidence?.commit, commit, '已验证摘要绑定被验证 commit');
  assert.equal(n.verifyEvidence?.verifyTier, 'V1');
  assert.equal(n.verifyEvidence?.command, 'npm run test:base');
  assert.equal(n.verifyEvidence?.envContractDigest, 'envdig');
  assert.deepEqual(n.verifyEvidence?.changedFiles, ['src/a.mjs']);
  assert.equal(n.verifyEvidence?.verifiedAt, verifiedAt);
  assert.equal(n.verifyEvidence?.verifiedSummary, summary);
  assert.equal(n.verifyEvidence?.cached, true, '缓存命中同样绑定');
  const prompt = s.hub.last('a', 'review').prompt;
  assert.ok(prompt.includes(summary), '审阅提示词注入同 commit 只读已验证摘要');
  assert.match(prompt, /已验证摘要/);
});

test('rework 新 commit：旧 commit 已验证摘要作废，新审阅提示词不复用', async () => {
  const s = setup([mkNode('a')]);
  const c1 = shaOf('1'); const c2 = shaOf('2');
  let commit = c1;
  const summaryFor = c => JSON.stringify({ commit: c, verifyTier: 'V1', command: 'npm run test:base', changedFiles: ['src/a.mjs'], envContractDigest: 'envdig', verifiedAt: '2026-12-31T00:00:00.000Z' });
  s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit, changedFiles: ['src/a.mjs'] });
  s.publisher.verify = async input => ({ ok: true, tests: { exitCode: 0 }, verifyTier: 'V1', command: 'npm run test:base', envContractDigest: 'envdig', changedFiles: ['src/a.mjs'], verifiedAt: '2026-12-31T00:00:00.000Z', verifiedSummary: summaryFor(input.commit) });
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.verifyEvidence?.commit, c1);
  // 审阅打回 rework → 开发重试产出新 commit
  s.claimAll(); s.receipt('a', 'review', 'rework'); await s.ctl.tick();
  commit = c2;
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const n = s.ctl.snapshot().nodes.a;
  assert.equal(n.commit, c2);
  assert.equal(n.verifyEvidence?.commit, c2, '新 commit 必须重新绑定自己的已验证摘要');
  const prompt = s.hub.last('a', 'review').prompt;
  const summaryLines = prompt.split('\n').filter(line => line.startsWith('已验证摘要'));
  assert.equal(summaryLines.length, 1, '审阅提示词仅注入当前 commit 的一条已验证摘要');
  assert.ok(!prompt.includes(summaryFor(c1)) && !summaryLines[0].includes(c1), '新审阅提示词不得注入旧 commit 摘要');
  assert.ok(summaryLines[0].includes(summaryFor(c2)), '新审阅提示词注入新 commit 摘要');
});

test('控制器侧可选验证遥测：验证落定（含缓存命中）追加 0600，绝不阻塞主链路', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-ctl-tele-'));
  try {
    const store = createRunStore({ directory });
    const root = store.createRun({ project: '/proj', planId: 'p1', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')], designBaseline: null });
    const hub = new FakeHub(); const rt = fakeRt(); const wip = fakeWip(); const publisher = fakePublisher();
    const telemetryPath = path.join(directory, 'nested', 'verify-telemetry.jsonl');
    const ctl = createController({ store, rootRunId: root.runId, hub, rt, wip, publisher, now: () => 1_000_000_000_000, verifyTelemetryPath: telemetryPath });
    publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 }, verifyTier: 'V1', command: 'npm run test:base', cached: true, durationMs: 12 });
    await ctl.tick();
    const run = store.listRuns().filter(r => r.nodeId === 'a' && r.role === 'dev').at(-1);
    hub.set(run.hub.hubRunId, { status: 'done' });
    store.advance(run.runId, { advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: 'a', role: 'dev', generation: run.generation, attempt: run.attempt, outcome: 'done' });
    await ctl.tick();
    assert.ok(existsSync(telemetryPath), '验证落定后追加遥测文件');
    assert.equal(statSync(telemetryPath).mode & 0o777, 0o600, '遥测文件必须 0600');
    const entries = readFileSync(telemetryPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(entries.some(entry => entry.nodeId === 'a' && entry.cached === true
      && entry.verifyTier === 'V1' && entry.durationMs === 12 && entry.exitCode === 0), '缓存命中验证结果同样入遥测');
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

// ── 变基降级缺陷：审阅通过→合并被拒→变基重审时，控制器删除 n.actualChangedFiles 并把 prepareBase
// 记成节点 commit，于是复验以 base==commit、不带 changedFiles 调 publisher.verify。
// 这里用真实 git 仓 + 真实 publisher 作等价夹具，断言复验仍按可信主线 merge-base 定档 V3。
test('变基重审复验不得降档：控制器以 base==commit 无 changedFiles 复验，真实 publisher 仍定 V3 且摘要含越界门禁文件', async t => {
  const { ensureMirror } = await import('../src/dag-mirror.mjs');
  const { createSlotRuntime } = await import('../src/dag-slots.mjs');
  const { makeRepo, sh } = await import('./helpers-git.mjs');

  const s = setup([mkNode('a')]);
  const devSha = 'a'.repeat(40), rebased = 'b'.repeat(40);
  s.publisher.commitPr = async a => { s.publisher.calls.push(['commitPr', a.nodeId]); return { prUrl: 'https://x/pr/a', commit: devSha, changedFiles: ['src/a.mjs', 'src/server.mjs'] }; };
  s.publisher.fetchHead = async a => { s.publisher.calls.push(['fetchHead', a.nodeId]); return rebased; };
  let firstMerge = true;
  s.publisher.merge = async a => {
    s.publisher.calls.push(['merge', a.nodeId, a.commit]);
    if (firstMerge) { firstMerge = false; const error = new Error('远端 PR head 与已审 SHA 不一致'); error.code = 'HEAD_MISMATCH'; error.head = rebased; throw error; }
    return { mergeCommit: 'm-a' };
  };

  // 真实仓夹具：分支提交 src/a.mjs + 越界 src/server.mjs，主线前进后把分支变基。
  const realDirectory = mkdtempSync(path.join(tmpdir(), 'dag-ctl-rebase-'));
  t.after(() => rmSync(realDirectory, { recursive: true, force: true }));
  const { project, remote } = makeRepo();
  const realStore = createRunStore({ directory: realDirectory });
  const realMirror = await ensureMirror({ root: realDirectory, remoteUrl: remote, baseBranch: 'main' });
  const aNode = mkNode('a');
  const realRoot = realStore.createRun({
    project, remoteUrl: remote, mirrorPath: realMirror.mirrorPath, baseBranch: 'main', baseCommit: realMirror.baseCommit,
    planId: 'p', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ ...aNode, contract: { ...aNode.contract, files: ['src/a.mjs'] } }],
  });
  const realRt = createSlotRuntime({ project: realMirror.mirrorPath, gitDir: realMirror.mirrorPath, runId: realRoot.runId });
  await realRt.ensureSlots();
  const prepared = await realRt.prepare({ slot: 1, nodeId: 'a', branch: 'feat/a', base: 'refs/heads/main' });
  realStore.updateRun(realRoot.runId, { publish: { nodes: { a: { prepareBase: prepared.baseCommit } } } });
  const realPublisher = createPublisher({
    store: realStore, rootRunId: realRoot.runId, rt: realRt, gh: {},
    runTests: async () => ({ exitCode: 0, summary: '1 passed' }), baseRef: 'refs/heads/main',
  });
  const worktree = realRt.slotPath(1);
  mkdirSync(path.join(worktree, 'src'), { recursive: true });
  writeFileSync(path.join(worktree, 'src/a.mjs'), 'export const a = 1;\n');
  writeFileSync(path.join(worktree, 'src/server.mjs'), 'export const server = 1;\n'); // 越界 V3 门禁路径
  writeFileSync(path.join(project, 'main-note.md'), 'main moved\n');
  sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'main moved'); sh(project, 'push', '-q', 'origin', 'main');
  sh(worktree, 'add', '-A'); sh(worktree, 'commit', '-qm', 'node a');
  sh(worktree, 'fetch', '-q', remote, 'main'); sh(worktree, 'rebase', '-q', 'FETCH_HEAD');
  const rebasedSha = sh(worktree, 'rev-parse', 'HEAD');
  assert.notEqual(rebasedSha, prepared.baseCommit, '前置：变基后 head 已离开主线');

  // 控制器给出的 base/commit 是假 SHA，映射到真实仓变基后的 head；其余入参原样透传。
  const verifyCalls = [];
  s.publisher.verify = async args => {
    verifyCalls.push(args);
    const real = sha => (sha === rebased ? rebasedSha : sha);
    // 与生产一致：控制器状态即 publisher 读到的冻结 prepareBase。
    realStore.updateRun(realRoot.runId, { publish: { nodes: { a: { prepareBase: real(args.base) } } } });
    return await realPublisher.verify({
      nodeId: args.nodeId, worktree, commit: real(args.commit),
      ...(args.base == null ? {} : { base: real(args.base) }),
      ...(Array.isArray(args.changedFiles) ? { changedFiles: args.changedFiles } : {}),
      ...(args.verifyBudget ? { verifyBudget: args.verifyBudget } : {}),
      ...(Array.isArray(args.declaredFiles) ? { declaredFiles: args.declaredFiles } : {}),
    });
  };

  // 真实 publisher 走 git 子进程，验证跨 tick 才落定。
  const tickUntil = async (ready, what) => {
    for (let i = 0; i < 300; i += 1) {
      await s.ctl.tick();
      if (ready()) return;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail(`等待超时：${what}（${JSON.stringify(s.ctl.snapshot().nodes.a)}）`);
  };
  const reviewCount = () => s.hub.dispatched.filter(d => d.run.nodeId === 'a' && d.run.role === 'review').length;
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await tickUntil(() => reviewCount() === 1, '首审派发');
  s.claimAll(); s.receipt('a', 'review', 'accepted'); // 合并被拒 → 变基重审
  await tickUntil(() => reviewCount() === 2, '变基重审派发');
  s.claimAll(); s.receipt('a', 'review', 'accepted'); // 新 head 复验 → 合并
  await tickUntil(() => s.ctl.snapshot().nodes.a.state === 'accepted', '复验后合并');
  assert.equal(verifyCalls.length, 2, '开发后 + 变基后各复验一次');
  const second = verifyCalls.at(-1);
  assert.equal(second.base, rebased, '前置：重审基准被记成节点 commit');
  assert.equal(second.commit, rebased);
  assert.equal(second.changedFiles, undefined, '变基后 actualChangedFiles 已删除，不得再传定档清单');
  assert.equal(second.verifyBudget, undefined, '没有实际清单时不得自带定档绕过重算');
  const evidence = s.ctl.snapshot().nodes.a.verifyEvidence;
  assert.equal(evidence.verifyTier, 'V3', '越界门禁改动不得因 base==commit 降档');
  assert.ok(evidence.changedFiles.includes('src/server.mjs'), '复验摘要必须含越界门禁文件');
  assert.ok(evidence.changedFiles.includes('src/a.mjs'));
});

test('G5 外部补丁合入一次性定向核对信号在 tick 内消费：冷却期内触发核对、严格校验 reviewedHeadSha 与主干合入，不满足时不绕过复活', async t => {
  const irNode = { ...mkNode('integration-review'), integration_review: true, contract: { ...mkNode('integration-review').contract, files: [] } };
  const s = setup([mkNode('a'), irNode]);
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));
  const baseSha = '1111111111111111111111111111111111111111';
  const patchHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const mergeSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let mainHead = baseSha;
  let ancestorOk = true;
  let patchInfo = { state: 'open', merged: false, headSha: patchHead, reviewedHeadSha: patchHead, mergeCommit: null };
  let inspectCalls = 0;

  s.publisher.baseline = async () => ({ head: mainHead });
  const origPrepare = s.rt.prepare;
  s.rt.prepare = async a => {
    const r = await origPrepare(a);
    return a.base === 'origin/main' ? { ...r, baseCommit: mainHead } : r;
  };
  s.rt.git = async (_cwd, args) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      if (!ancestorOk) throw new Error('not ancestor');
      return '';
    }
    return mainHead;
  };

  s.ctl = createController({
    store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip,
    publisher: s.publisher, now: () => s.clock.t,
    inspectPatch: async () => { inspectCalls += 1; return patchInfo; },
  });

  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'review', 'accepted');
  await s.ctl.tick(); s.claimAll();
  s.receipt('integration-review', 'dev', 'waiting', {
    detail: { anchor: 'upstream', head: baseSha, p0: 0, p1: 1, p2: 0, p3: 0, reason: 'P1：待修复补丁合入' },
  });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting');

  // 登记修复 PR #77 后首次 tick 立即核对一次（patchesChanged=true），此时未合入
  s.ctl.registerPatch({
    targetNodeId: 'a', prNumber: 77, prUrl: 'https://github.com/owner/repo/pull/77',
    repo: 'owner/repo', branch: 'fix/patch-77', worktree: '/proj/.worktrees/rework-77', headSha: patchHead,
  });
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 1, '登记新补丁后首轮应核对一次');
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting');

  // 冷却期内（< 5 分钟）无定向信号不重复查远端
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 1, '冷却期内无定向信号不应重复查远端');

  // 反例 1：外部信号触发核对，但缺少 reviewedHeadSha → 绝不绕过校验直接复活，且信号一次性消费
  patchInfo = { state: 'merged', merged: true, headSha: patchHead, reviewedHeadSha: null, mergeCommit: mergeSha };
  mainHead = mergeSha;
  assert.equal(typeof s.ctl.requestPatchCheck, 'function', '控制器必须暴露 requestPatchCheck 一次性定向核对信号入口');
  assert.equal(s.ctl.requestPatchCheck({ repo: 'owner/repo', prNumber: 77 }), true);
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 2, '一次性定向核对信号必须在冷却期内触发核对');
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting', '缺 reviewedHeadSha 不得绕过校验复活');
  assert.match(s.ctl.snapshot().nodes['integration-review'].waiting.statusReason, /reviewedHeadSha/);

  // 一次性消费：下一 tick 无新信号不再查远端
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 2, '定向核对信号消费后不得在后续冷却 tick 重复触发');

  // 反例 2：headSha 与 reviewedHeadSha 不一致 → 拒绝复活
  patchInfo = { state: 'merged', merged: true, headSha: patchHead, reviewedHeadSha: 'cccccccccccccccccccccccccccccccccccccccc', mergeCommit: mergeSha };
  s.ctl.requestPatchCheck({ repo: 'owner/repo', prNumber: 77 });
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 3);
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting', 'headSha 与 reviewedHeadSha 不一致不得复活');

  // 反例 3：reviewedHeadSha 匹配但 mergeCommit 尚未进入主干基线 → 拒绝复活
  patchInfo = { state: 'merged', merged: true, headSha: patchHead, reviewedHeadSha: patchHead, mergeCommit: mergeSha };
  ancestorOk = false;
  s.ctl.requestPatchCheck({ repo: 'owner/repo', prNumber: 77 });
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 4);
  assert.equal(s.ctl.snapshot().nodes['integration-review'].state, 'waiting', 'mergeCommit 未进入主干基线不得复活');
  assert.match(s.ctl.snapshot().nodes['integration-review'].waiting.statusReason, /尚未进入主干基线/);

  // 正例：大小写无关 repo 匹配 + reviewedHeadSha 一致 + 主干祖先核验通过 → 冷却期内立即自动复活
  ancestorOk = true;
  s.ctl.requestPatchCheck({ repo: 'OWNER/REPO', prNumber: 77 });
  s.clock.t += 10_000;
  await s.ctl.tick();
  assert.equal(inspectCalls, 5);
  const revived = s.ctl.snapshot().nodes['integration-review'];
  assert.equal(revived.state, 'dev', '满足 reviewedHeadSha 与主干合入后定向核对必须立即自动复活');
  assert.equal(s.runOf('integration-review', 'dev').attemptReason, 'patch-merged');
});
