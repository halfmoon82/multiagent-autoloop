// DAG 节点卡住发现：控制器记录持续报错，无模型巡检把超阈值的卡住交给调度会话。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkNode, setup } from './dag-fakes.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSentStore, wakeSentFile, wakeHistoryFile, createWakeHistoryStore, createDeliveryRecordStore, deliveryRecordFile, reconcileDeliveryRecords, normalizeFailureSignature, buildProgressEvent, createProgressNotifier, createWorkerActivityProbe, WORKER_ACTIVITY_WINDOW_MS, findDagStalls, findDagGated, findDagClaimedStalls, findDagBlockedDormant, findDagWaitingDormant, findDagWaitingNeedsReview, findDagPatchWaitUnregistered, findDagControllerStalled, WAITING_DORMANT_THRESHOLD_MS, WAITING_REVIEW_THRESHOLD_MS, PATCH_WAIT_GRACE_MS, CONTROLLER_HEARTBEAT_STALL_MS, WAKE_COOLDOWN_MS, BLOCKED_STALL_THRESHOLD_MS, CLAIMED_STALL_THRESHOLD_MS, buildStallEvent, sweepDagStalls, sweepDagSelfHeal, createDagStallSweeper, STALL_THRESHOLD_MS } from '../src/dag-stall.mjs';

const pushFails = s => { s.publisher.commitPr = async () => { throw new Error("git push failed: could not read Username for 'https://github.com': terminal prompts disabled"); }; };
const toReview = async s => { await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); };
const rootRuns = s => s.store.listRuns().filter(run => run.nodeId === ROOT_NODE);

test('控制器：同一错误连续出现时保留首次时间并累计次数，恢复后清空', async () => {
  const s = setup([mkNode('a')]);
  await toReview(s); pushFails(s);
  await s.ctl.tick();
  const first = s.ctl.snapshot().nodes.a;
  assert.match(first.lastError, /could not read Username/);
  assert.equal(first.errorSince, s.clock.t);
  assert.equal(first.errorCount, 1);
  const since = s.clock.t;
  s.clock.t += 60_000; await s.ctl.tick();
  s.clock.t += 60_000; await s.ctl.tick();
  const later = s.ctl.snapshot().nodes.a;
  assert.equal(later.errorSince, since, '同一错误不重置首次时间');
  assert.equal(later.errorCount, 3);
  s.publisher.commitPr = async () => { throw new Error('另一个错误'); };
  s.clock.t += 60_000; await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.errorSince, s.clock.t, '换了错误就重新计时');
  assert.equal(s.ctl.snapshot().nodes.a.errorCount, 1);
  delete s.publisher.commitPr; s.publisher.commitPr = async a => ({ prUrl: `https://x/pr/${a.nodeId}`, commit: 'sha' });
  s.clock.t += 60_000; await s.ctl.tick();
  const ok = s.ctl.snapshot().nodes.a;
  assert.equal(ok.lastError, null);
  assert.equal(ok.errorSince, undefined);
  assert.equal(ok.errorCount, undefined);
});

test('巡检：未到阈值不报；超过阈值报出节点、项目与错误原文', async () => {
  const s = setup([mkNode('a'), mkNode('b')]);
  await toReview(s); pushFails(s);
  await s.ctl.tick();
  assert.deepEqual(findDagStalls(rootRuns(s), { now: s.clock.t + STALL_THRESHOLD_MS - 1 }), []);
  const stalls = findDagStalls(rootRuns(s), { now: s.clock.t + STALL_THRESHOLD_MS });
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].nodeId, 'a');
  assert.equal(stalls[0].project, '/proj');
  assert.equal(stalls[0].runId, s.root.runId);
  assert.match(stalls[0].error, /could not read Username/);
});

test('巡检：终态 DAG 不报', async () => {
  const s = setup([mkNode('a')]);
  await toReview(s); pushFails(s); await s.ctl.tick();
  s.store.finishRoot(s.root.runId, 'cancelled');
  assert.deepEqual(findDagStalls(rootRuns(s), { now: s.clock.t + STALL_THRESHOLD_MS * 10 }), []);
});

test('控制器：推进步骤自己写入的错误（未抛出）不被同轮清空，能累计成卡住', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  // 模拟派发中断：节点 run 已 claimed 但中台从未接单（无 hubRunId），且丢了冻结 prepare base
  const run = s.runOf('a');
  assert.equal(run.status, 'claimed');
  s.store.updateRun(run.runId, { hub: { hubRunId: undefined } });
  const root = s.store.getRun(s.root.runId);
  delete root.publish.nodes.a.prepareBase;
  s.store.updateRun(s.root.runId, { publish: { nodes: root.publish.nodes } });
  await s.ctl.tick();
  const since = s.clock.t;
  s.clock.t += 60_000; await s.ctl.tick();
  const n = s.ctl.snapshot().nodes.a;
  assert.match(n.lastError || '', /prepare base/);
  assert.equal(n.errorSince, since);
  assert.equal(n.errorCount, 2);
});

test('巡检：正在取消的 DAG 不报旧错误', async () => {
  const s = setup([mkNode('a')]);
  await toReview(s); pushFails(s); await s.ctl.tick();
  s.store.updateRun(s.root.runId, { publish: { cancelRequested: true } });
  assert.deepEqual(findDagStalls(rootRuns(s), { now: s.clock.t + STALL_THRESHOLD_MS * 10 }), []);
});

test('事件：发往调度会话通道，同一次卡住事件 ID 稳定，错误里的凭证被抹掉', () => {
  const stall = { runId: 'dagrun-x', planId: 'p1', project: '/proj', nodeId: 'a', since: 1000, count: 7,
    error: 'push https://bot:ghp_abcdefghijklmnopqrstuvwxyz0123456789@github.com/o/r.git failed; token gho_ABCDEFGHIJKLMNOPQRSTUV1234567890ab' };
  const event = buildStallEvent(stall);
  assert.equal(event.type, 'scheduling.message');
  assert.equal(event.subject, 'scheduling:dag-stall:dagrun-x');
  assert.equal(event.id, 'console:dag-stall:dagrun-x:a:1000');
  assert.equal(buildStallEvent({ ...stall, count: 9 }).id, event.id, '次数变化不产生新事件');
  assert.doesNotMatch(event.id + event.subject, /\s/);
  const detail = JSON.parse(event.detail);
  assert.equal(detail.project, '/proj');
  assert.match(detail.text, /dagrun-x/);
  assert.match(detail.text, /本轮结束/);
  assert.doesNotMatch(event.detail, /ghp_|gho_|bot:/);
  assert.ok(Buffer.byteLength(event.detail) <= 4000);
});

test('巡检器：从 dag-runs 目录读真实文件，用来源密钥投到 /v1/events，重复 tick 不重投', async () => {
  const s = setup([mkNode('a')]);
  await toReview(s); pushFails(s); await s.ctl.tick();
  const calls = [];
  const hub = async (config, url, opts) => { calls.push({ url, opts }); return { event: 42 }; };
  const realNow = Date.now; Date.now = () => s.clock.t + STALL_THRESHOLD_MS;
  try {
    const sweeper = createDagStallSweeper({ config: { root: '/unused' }, directory: s.directory, hub, log: () => {} });
    await sweeper.tick(); await sweeper.tick();
  } finally { Date.now = realNow; }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/v1/events');
  assert.equal(calls[0].opts.method, 'POST');
  assert.equal(calls[0].opts.auth, 'source');
  assert.equal(calls[0].opts.body.type, 'scheduling.message');
});

test('sweep：只为新卡住发一次事件；发送失败下轮重试', async () => {
  const s = setup([mkNode('a')]);
  await toReview(s); pushFails(s); await s.ctl.tick();
  const posted = []; let fail = true; const sent = new Set();
  const post = async event => { if (fail) throw new Error('hub down'); posted.push(event); return { event: 1 }; };
  const now = s.clock.t + STALL_THRESHOLD_MS;
  const r1 = await sweepDagStalls({ runs: rootRuns(s), post, sent, now });
  assert.equal(posted.length, 0); assert.equal(r1.errors.length, 1);
  fail = false;
  await sweepDagStalls({ runs: rootRuns(s), post, sent, now });
  await sweepDagStalls({ runs: rootRuns(s), post, sent, now: now + 60_000 });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].id, `console:dag-stall:${s.root.runId}:a:${s.clock.t}`);
});

test('findDagGated：gated 节点超过阈值才报，有 gateAt 用 gateAt，没有按已达阈值处理', () => {
  const now = 1_000_000_000_000;
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    fresh: { state: 'gated', gateAt: now - 1000, gateReason: 'x' },
    old: { state: 'gated', gateAt: now - STALL_THRESHOLD_MS - 1, gateReason: 'y' },
    legacy: { state: 'gated', gateReason: 'z' },
    busy: { state: 'gated', gateAt: 0, gateReason: 'w', todo: { kind: 'revive' } },
  } } };
  const gated = findDagGated([run], { now });
  assert.deepEqual(gated.map(s => s.nodeId).sort(), ['legacy', 'old']);
  assert.equal(gated.find(s => s.nodeId === 'old').since, now - STALL_THRESHOLD_MS - 1);
});

test('findDagBlockedDormant：blocked 超阈值才报；有 todo/阈值内/latest run 活跃不报', () => {
  const now = 1_000_000_000_000;
  const root = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    old: { state: 'blocked', blockedRole: 'dev', todo: null },
    fresh: { state: 'blocked', blockedRole: 'dev', todo: null },
    busy: { state: 'blocked', blockedRole: 'dev', todo: { kind: 'revive' } },
  } } };
  const nodeRuns = [
    { runId: 'n-old', project: '/p', planId: 'p1', nodeId: 'old', role: 'dev', generation: 1, attempt: 1, status: 'blocked_unknown', updatedAt: new Date(now - BLOCKED_STALL_THRESHOLD_MS - 1).toISOString() },
    { runId: 'n-fresh', project: '/p', planId: 'p1', nodeId: 'fresh', role: 'dev', generation: 1, attempt: 1, status: 'blocked_unknown', updatedAt: new Date(now - 1000).toISOString() },
    { runId: 'n-busy', project: '/p', planId: 'p1', nodeId: 'busy', role: 'dev', generation: 1, attempt: 1, status: 'blocked_unknown', updatedAt: new Date(now - BLOCKED_STALL_THRESHOLD_MS - 1).toISOString() },
  ];
  const stalled = findDagBlockedDormant([root, ...nodeRuns], { now });
  assert.deepEqual(stalled.map(s => s.nodeId), ['old']);
  assert.equal(stalled[0].blockedDormant, true);
  assert.equal(stalled[0].since, now - BLOCKED_STALL_THRESHOLD_MS - 1);
});

test('sweep：blocked 长期无人接手唤醒调度会话；同段去重；复活换新段再报', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  await s.blockNow('a', 'dev');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'blocked');
  const posted = []; const sent = new Set();
  const post = async event => { posted.push(event); return { event: 1 }; };
  const t0 = Date.parse(s.runOf('a').updatedAt);
  // 阈值内不报（findDagBlockedDormant 需要全量 runs 找节点角色 run，与 claimed 巡检同口径）
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: t0 + BLOCKED_STALL_THRESHOLD_MS - 1 });
  assert.equal(posted.length, 0);
  // 超阈值报一次，事件 ID 含 since（同段去重）
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: t0 + BLOCKED_STALL_THRESHOLD_MS });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'scheduling.message');
  assert.match(posted[0].id, new RegExp(`:${t0}$`));
  assert.match(JSON.parse(posted[0].detail).text, /a（状态 blocked）/);
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: t0 + BLOCKED_STALL_THRESHOLD_MS * 2 });
  assert.equal(posted.length, 1, '同一阻塞段不重复报');
  // 复活后新 attempt → 新 since → 新段再报（若仍阻塞）
  s.ctl.revive('a', 'blocked-resolved');
  await s.ctl.tick(); s.claimAll();
  await s.blockNow('a', 'dev');
  await s.ctl.tick();
  const t1 = Date.parse(s.runOf('a').updatedAt);
  assert.ok(t1 > t0, '复活换 attempt 后 updatedAt 前进');
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: t1 + BLOCKED_STALL_THRESHOLD_MS });
  assert.equal(posted.length, 2, '新阻塞段再报一次');
});

test('sweep：gated 节点也唤醒调度会话，事件走同一去重通道', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  // 满 3 次失败 → 换打法再满 3 次 → gate（等待人工决策）
  for (let g = 0; g < 2; g++) for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  const posted = []; const sent = new Set();
  const post = async event => { posted.push(event); return { event: 1 }; };
  await sweepDagStalls({ runs: rootRuns(s), post, sent, now: s.clock.t + STALL_THRESHOLD_MS });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'scheduling.message');
  assert.match(JSON.parse(posted[0].detail).text, /a（状态 gated）/);
});

test('gated 节点受控复活：调度会话修好后 revive 回 dev/review，不留在死胡同', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let g = 0; g < 2; g++) for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  // gated 状态下 revive 的 reason 走 gated-resolved（内部必须换打法，因为尝试已满）
  s.ctl.revive('a', 'gated-resolved', { evidence: '调度会话已修好根因' });
  await s.ctl.tick();
  const n = s.ctl.snapshot().nodes.a;
  assert.equal(n.state, 'dev');
  assert.equal(s.runOf('a').generation, 3, '换新代');
  assert.equal(s.runOf('a').attemptReason, 'change-approach');
  assert.ok(s.hub.last('a'), '已重新派发');
});

test('gated 拒绝 blocked-resolved 复活（与 blocked 的语义区分）', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let g = 0; g < 2; g++) for (let i = 0; i < 3; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  assert.throws(() => s.ctl.revive('a', 'blocked-resolved'), /REVIVE_REASON_REQUIRED|只能是/);
});

test('claimed 超时巡检：节点已派发但 worker 未接单超阈值 → 告警给调度会话', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); // 派发并被 worker 接单 → claimed，但 worker 不回执
  assert.equal(s.runOf('a').status, 'claimed');
  // 未达阈值不报（now 只比 since 晚 1ms）
  assert.deepEqual(await findDagClaimedStalls(s.store.listRuns(), { now: Date.now() + 1 }), []);
  // 超阈值报
  const stalled = await findDagClaimedStalls(s.store.listRuns(), { now: Date.now() + CLAIMED_STALL_THRESHOLD_MS });
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].nodeId, 'a');
  assert.equal(stalled[0].state, 'dev');
  assert.match(stalled[0].error, /claimed.*未回执/);
  // 同一 since 只报一次
  const posted = []; const sent = new Set();
  const post = async e => { posted.push(e); return { event: 1 }; };
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: Date.now() + CLAIMED_STALL_THRESHOLD_MS });
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent, now: Date.now() + CLAIMED_STALL_THRESHOLD_MS });
  const stallPosts = posted.filter(e => e.id.includes('dag-stall'));
  assert.equal(stallPosts.length, 1, '同一 since 只报一次');
  assert.match(JSON.parse(stallPosts[0].detail).text, /控制器不会自动重试/);
});

test('claimed 超时巡检：终态/新 run 不误报', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  // dev run 已 done（终态），review run claimed 未达阈值 → 都不报
  assert.equal(s.runOf('a').status, 'done');
  assert.equal(s.runOf('a', 'review').status, 'claimed');
  assert.deepEqual(await findDagClaimedStalls(s.store.listRuns(), { now: Date.now() + 1000 }), [], '终态+未达阈值不报');
});

test('claimed 超时巡检：异项目同 nodeId 的 claimed run 不误取', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  // 塞入一个异项目/异计划、更新的 claimed run
  const other = s.store.createRun({ project: '/other', planId: 'p9', planDigest: 'd', nodeId: 'a', role: 'dev', nodes: s.root.nodes, confirmedActionIds: ['run-tests'], confirm: true });
  // 异项目 run 也是 claimed 状态，slot 用空闲的 2
  s.store.claim(other.runId, { slot: 2, expectedAdvanceId: 'x' });
  const stalled = await findDagClaimedStalls(s.store.listRuns(), { now: Date.now() + CLAIMED_STALL_THRESHOLD_MS });
  assert.equal(stalled.length, 1);
  assert.equal(stalled[0].runId, s.root.runId, '报的是本链 run，不是异项目 run');
  const ownDevRun = s.store.listRuns().find(r => r.project === '/proj' && r.nodeId === 'a' && r.role === 'dev');
  assert.match(stalled[0].error, new RegExp(`Hub run ${ownDevRun.runId}`), 'error 引用本链 dev run');
});

test('createSentStore 持久化去重：写入文件，重启（重建实例）后仍记得已投事件', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sent-'));
  const file = path.join(dir, 'wake-sent.json');
  const first = createSentStore({ file });
  first.add('console:dag-progress:x:a1');
  first.add('console:dag-stall:x:y:1700000000');
  assert.equal(first.size(), 2);
  // 模拟进程重启：新实例读同一文件
  const second = createSentStore({ file });
  assert.equal(second.has('console:dag-progress:x:a1'), true, '重启后不重投');
  assert.equal(second.has('other'), false);
  // 文件确实是持久化的 JSON
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(raw.sent.includes('console:dag-stall:x:y:1700000000'));
});

test('createSentStore 文件损坏时按空表，不抛错', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sent-bad-'));
  const file = path.join(dir, 'wake-sent.json');
  writeFileSync(file, 'not json{{{');
  const store = createSentStore({ file });
  assert.equal(store.size(), 0);
  store.add('x');
  assert.equal(store.has('x'), true);
});

test('sweepDagStalls 用持久化 sent 时，重建后同事件不重投', async () => {
  // 持久化 sent 与 plain Set 同接口（has/add），sweep 只调这两个方法。
  const dir = mkdtempSync(path.join(tmpdir(), 'sent-sweep-'));
  const file = path.join(dir, 'wake-sent.json');
  const sent = createSentStore({ file });
  const posts = [];
  const post = async (e) => posts.push(e.id);
  await sweepDagStalls({ runs: [], post, sent, now: Date.now() });
  // 没有 stall 时什么都不投，但接口兼容（has/add 都走 Set 语义）
  assert.deepEqual(posts, []);
});

test('两个 createSentStore 实例共用同一文件：add 前重读磁盘合并，不丢对方写的事件', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sent-share-'));
  const file = path.join(dir, 'wake-sent.json');
  const a = createSentStore({ file });
  const b = createSentStore({ file });
  a.add('evt-1'); b.add('evt-2');
  // b.add 前会重读磁盘，把 a 写的 evt-1 并进来，文件里两者都有
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(raw.sent.includes('evt-1') && raw.sent.includes('evt-2'), '共享文件的写者不互相覆盖');
  assert.equal(b.has('evt-1'), true, 'b 也读到了 a 写的事件');
});

// #181 回归：去重表曾写进 dag-runs/ 目录里，listRuns 把它当 run 读、因缺 runId fail closed，DAG 控制器整体停摆。
test('wakeSentFile 放在 run 目录之外，listRuns 不受影响', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wake-loc-'));
  const runs = path.join(root, 'dag-runs');
  mkdirSync(runs);
  const file = wakeSentFile(runs);
  assert.notEqual(path.dirname(file), runs, '去重表不得放进 run 目录');
  createSentStore({ file }).add('evt-1');
  assert.deepEqual(createRunStore({ directory: runs }).listRuns(), [], '空 run 目录列出空表，不抛 CORRUPT_STATE');
});

test('wakeSentFile 迁移旧位置的去重表：合并已投事件并移除旧文件', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wake-mig-'));
  const runs = path.join(root, 'dag-runs');
  mkdirSync(runs);
  const legacy = path.join(runs, 'wake-sent.json');
  writeFileSync(legacy, JSON.stringify({ sent: ['old-1'] }));
  const file = wakeSentFile(runs);
  assert.equal(existsSync(legacy), false, '旧文件已移出 run 目录');
  assert.equal(createSentStore({ file }).has('old-1'), true, '迁移不丢已投事件，重启不重投');
  // 新旧同时存在（例如旧版本进程又写了一次）：合并
  writeFileSync(legacy, JSON.stringify({ sent: ['old-2'] }));
  const again = wakeSentFile(runs);
  const store = createSentStore({ file: again });
  assert.equal(store.has('old-1') && store.has('old-2'), true);
  assert.equal(existsSync(legacy), false);
  assert.deepEqual(createRunStore({ directory: runs }).listRuns(), []);
});

// ── 复审 P2-2（#455）：waiting 无自动复活计划的静默停靠兜底 ──────────────────
test('findDagWaitingDormant：waiting 无自动复活计划超阈值才报；已约复活/阈值内/有 todo 不报', () => {
  const now = 1_000_000_000_000;
  const old = now - WAITING_DORMANT_THRESHOLD_MS - 1;
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    dormant: { state: 'waiting', waiting: { dueAt: null, dueAtMs: null, at: old } },
    scheduled: { state: 'waiting', waiting: { dueAt: '2026-12-15', dueAtMs: now + 3600_000, at: old } },
    fresh: { state: 'waiting', waiting: { dueAt: null, dueAtMs: null, at: now - 1000 } },
    busy: { state: 'waiting', todo: { kind: 'revive' }, waiting: { dueAt: null, dueAtMs: null, at: old } },
    working: { state: 'dev' },
  } } };
  const stalled = findDagWaitingDormant([run], { now });
  assert.deepEqual(stalled.map(s => s.nodeId), ['dormant'], '只报无自动复活计划且超阈值的 waiting');
  assert.equal(stalled[0].waitingDormant, true);
  assert.equal(stalled[0].since, old);
  const ev = buildStallEvent(stalled[0], now);
  assert.match(JSON.parse(ev.detail).text, /revive/, '唤醒文本给出 revive 接手指引');
});

test('sweep：waiting 静默停靠超阈值唤醒一次；waitingDormant 走独立事件段', async () => {
  const now = 1_000_000_000_000;
  const old = now - WAITING_DORMANT_THRESHOLD_MS - 1;
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    n1: { state: 'waiting', waiting: { dueAt: null, dueAtMs: null, at: old } },
  } } };
  const posted = []; const sent = new Set();
  const post = async event => { posted.push(event); return { event: 1 }; };
  await sweepDagStalls({ runs: [run], post, sent, now });
  assert.equal(posted.length, 1);
  assert.match(JSON.parse(posted[0].detail).text, /waiting/);
  await sweepDagStalls({ runs: [run], post, sent, now: now + 60_000 });
  assert.equal(posted.length, 1, '同一段静默停靠不重复唤醒');
});

// ── 2026-12-04 整合审阅事故：过期等待叫醒 + 控制器心跳 ─────────────────────
test('findDagWaitingNeedsReview：needsReview 超 15 分钟才报；未标记/阈值内/有 todo 不报', () => {
  const now = 1_000_000_000_000;
  const old = now - WAITING_REVIEW_THRESHOLD_MS - 1;
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    overdue: { state: 'waiting', waiting: { dueAt: '2026-12-03T23:45:00.000Z', dueAtMs: now + 3600_000, needsReview: true, at: old } },
    fresh: { state: 'waiting', waiting: { dueAt: '2026-12-03T23:45:00.000Z', dueAtMs: now + 3600_000, needsReview: true, at: now - 1000 } },
    quiet: { state: 'waiting', waiting: { dueAt: '2026-12-15', dueAtMs: now + 3600_000, needsReview: false, at: old } },
    busy: { state: 'waiting', todo: { kind: 'revive' }, waiting: { dueAt: '2026-12-03T23:45:00.000Z', needsReview: true, at: old } },
  } } };
  const stalled = findDagWaitingNeedsReview([run], { now });
  assert.deepEqual(stalled.map(s => s.nodeId), ['overdue'], '只报标记待核实且超阈值的 waiting');
  assert.equal(stalled[0].waitingReview, true);
  const ev = buildStallEvent(stalled[0], now);
  assert.match(JSON.parse(ev.detail).text, /阻塞条件可能已解除/);
  assert.match(JSON.parse(ev.detail).text, /revive/, '唤醒文本给出 revive 接手指引');
});

test('findDagControllerStalled：心跳超 5 分钟才报；新鲜心跳/终态/无锁文件不报', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-hb-'));
  const now = 1_000_000_000_000;
  const stale = path.join(dir, 'r1.controller.lock');
  const fresh = path.join(dir, 'r2.controller.lock');
  writeFileSync(stale, '111');
  writeFileSync(fresh, '222');
  const old = new Date(now - CONTROLLER_HEARTBEAT_STALL_MS - 60_000);
  utimesSync(stale, old, old);
  const runs = [
    { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {} } },
    { runId: 'r2', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {} } },
    { runId: 'r3', nodeId: ROOT_NODE, status: 'done', project: '/p', planId: 'p1', publish: { nodes: {} } },
    { runId: 'r4', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {} } },
  ];
  const stalled = findDagControllerStalled(runs, { directory: dir, now });
  assert.deepEqual(stalled.map(s => s.runId), ['r1'], '只报心跳过期且未终结的链');
  assert.equal(stalled[0].controllerStalled, true);
  assert.match(buildStallEvent(stalled[0], now).detail, /控制器/, '文案说清是控制器停摆');
  assert.deepEqual(findDagControllerStalled(runs, { now }), [], '缺 directory 时不报，避免误报');
});

test('sweep：needsReview 唤醒一次后不重复；心跳停摆独立唤醒', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-hb-sweep-'));
  const now = 1_000_000_000_000;
  const lock = path.join(dir, 'r1.controller.lock');
  writeFileSync(lock, '111');
  const old = new Date(now - WAITING_REVIEW_THRESHOLD_MS - 1);
  utimesSync(lock, old, old);
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    n1: { state: 'waiting', waiting: { dueAt: '2026-12-03T23:45:00.000Z', dueAtMs: now + 3600_000, needsReview: true, at: old.getTime() } },
  } } };
  const posted = []; const sent = new Set(); const lastWoke = new Map();
  const post = async event => { posted.push(event); return { event: 1 }; };
  await sweepDagStalls({ runs: [run], post, sent, now, directory: dir, lastWoke });
  assert.equal(posted.length, 1, '同一条链一轮巡检只叫醒一次（等待与心跳合并）');
  assert.ok(posted[0].id.includes(`:${ROOT_NODE}:`), '控制器停摆优先于节点等待被报出');
  const before = posted.length;
  await sweepDagStalls({ runs: [run], post, sent, now: now + 60_000, directory: dir, lastWoke });
  assert.equal(posted.length, before, '同一段等待/同一次停摆/冷却期内不重复唤醒');
  // 心跳正常但等待仍待核实的链：单独一条链时由等待那一路叫醒
  const dir2 = mkdtempSync(path.join(tmpdir(), 'dag-hb-sweep2-'));
  const lock2 = path.join(dir2, 'r2.controller.lock');
  writeFileSync(lock2, '222');
  const run2 = { ...run, runId: 'r2' };
  const posted2 = []; const sent2 = new Set();
  await sweepDagStalls({ runs: [run2], post: async e => { posted2.push(e); return { event: 1 }; }, sent: sent2, now, directory: dir2 });
  assert.equal(posted2.length, 1);
  assert.ok(posted2[0].id.includes(':n1:'), '心跳正常时由过期等待那一路叫醒');
});

// ── 2026-12-04 唤醒经济性：同链一轮只叫一次 + 30 分钟冷却 ─────────────────────
test('sweep：同一条链多节点卡住只叫一次（合并），冷却内再现故障不再叫', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-cool-'));
  const now = 1_000_000_000_000;
  const old = now - STALL_THRESHOLD_MS - 1;
  const run = { runId: 'r1', nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    n1: { state: 'dev', lastError: 'boom-1', errorSince: old, errorCount: 2 },
    n2: { state: 'dev', lastError: 'boom-2', errorSince: old, errorCount: 2 },
    n3: { state: 'dev', lastError: 'boom-3', errorSince: old, errorCount: 2 },
  } } };
  const posted = []; const sent = new Set(); const lastWoke = new Map();
  const post = async event => { posted.push(event); return { event: 1 }; };
  await sweepDagStalls({ runs: [run], post, sent, now, directory: dir, lastWoke });
  assert.equal(posted.length, 1, '三个节点同时卡住只叫一次调度会话');
  const first = posted[0];
  // 30 分钟冷却内换了故障（新事件 ID）也不再叫醒
  const later = { ...run, publish: { nodes: { n1: { state: 'dev', lastError: 'another', errorSince: now + 1000, errorCount: 1 } } } };
  await sweepDagStalls({ runs: [later], post, sent, now: now + 60_000, directory: dir, lastWoke });
  assert.equal(posted.length, 1, '冷却期内同链不再唤醒');
  // 冷却过去后可以再叫
  await sweepDagStalls({ runs: [later], post, sent, now: now + WAKE_COOLDOWN_MS + 1000, directory: dir, lastWoke });
  assert.equal(posted.length, 2, '冷却过后新故障可以再唤醒一次');
  assert.ok(first.id.includes(':n1:'), '合并后取本轮第一条故障');
});

test('sweep：不同链互不影响冷却', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-cool2-'));
  const now = 1_000_000_000_000;
  const old = now - STALL_THRESHOLD_MS - 1;
  const mk = id => ({ runId: id, nodeId: ROOT_NODE, status: 'running', project: '/p', planId: 'p1', publish: { nodes: {
    a: { state: 'dev', lastError: 'boom', errorSince: old, errorCount: 2 },
  } } });
  const posted = []; const sent = new Set(); const lastWoke = new Map();
  const post = async event => { posted.push(event); return { event: 1 }; };
  await sweepDagStalls({ runs: [mk('r1'), mk('r2')], post, sent, now, directory: dir, lastWoke });
  assert.equal(posted.length, 2, '两条不同的链各叫一次');
});

test('worker 存活探测：按 hub 轮次号找 worker 运行目录，看最新文件时间判断是否还在跑', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'worker-home-'));
  const dir = path.join(home, 'worker', 'runs', '26005-1');
  mkdirSync(dir, { recursive: true });
  const log = path.join(dir, 'stdout-1.log');
  writeFileSync(log, 'x');
  const now = 1_800_000_000_000;
  const at = new Date(now - 60_000);
  utimesSync(log, at, at);
  utimesSync(dir, at, at);
  const alive = createWorkerActivityProbe({ home, now: () => now });
  assert.equal((await alive({ hub: { hubRun: 26005 } })).active, true, '一分钟前还在写输出 → 活跃');

  const stale = new Date(now - WORKER_ACTIVITY_WINDOW_MS - 60_000);
  utimesSync(log, stale, stale);
  utimesSync(dir, stale, stale);
  const idle = createWorkerActivityProbe({ home, now: () => now });
  assert.equal((await idle({ hub: { hubRun: 26005 } })).active, false, '超过窗口没有新输出 → 不算活跃');

  assert.equal(await alive({ hub: {} }), null, '没有轮次号 → 未知');
  assert.deepEqual(await alive({ hub: { hubRun: 999999 } }), { active: false, at: null }, '有轮次号但没有 worker 目录 → 无证据');
  assert.equal(createWorkerActivityProbe({})({ hub: { hubRun: 26005 } }), null, '没有运行目录时不做探测');
});

test('claimed 超时巡检：worker 仍在写输出时不误报，输出停滞超窗口才报并注明停在哪', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const runs = s.store.listRuns();
  const due = Date.now() + CLAIMED_STALL_THRESHOLD_MS;
  assert.deepEqual(await findDagClaimedStalls(runs, { now: due, workerActivity: () => ({ active: true, at: Date.now() }) }), [],
    'worker 活着就不叫醒调度会话');

  const stale = await findDagClaimedStalls(runs, { now: due, workerActivity: () => ({ active: false, at: due - 40 * 60_000 }) });
  assert.equal(stale.length, 1);
  assert.match(stale[0].error, /最后一次输出在 40 分钟前/);

  const unknown = await findDagClaimedStalls(runs, { now: due, workerActivity: () => null });
  assert.equal(unknown.length, 1, '看不到存活证据时按原口径上报');
  assert.match(unknown[0].error, /claimed.*未回执/);
});

test('claimed 超时巡检：sweep 把存活探测透传下去，worker 活着时一条都不投', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const posted = [];
  const post = async e => { posted.push(e); return { event: 1 }; };
  const due = Date.now() + CLAIMED_STALL_THRESHOLD_MS;
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent: new Set(), now: due, workerActivity: async () => ({ active: true, at: due }) });
  assert.equal(posted.filter(e => e.id.includes('dag-stall')).length, 0);
  await sweepDagStalls({ runs: s.store.listRuns(), post, sent: new Set(), now: due, workerActivity: () => null });
  assert.equal(posted.filter(e => e.id.includes('dag-stall')).length, 1, '无证据时照常投递');
});

// ── #995：唤醒路由至创建 DAG 的调度会话 + 退回前情摘要 + 同失败签名重复标注 ──
const SEED_SID = '11111111-1111-4111-8111-111111111111';

function writeSessionArchive(runtimeRoot, sid, record, hub = null) {
  const dir = path.join(runtimeRoot, 'console-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sid}.json`), JSON.stringify({
    version: 1,
    id: sid,
    kind: 'scheduling',
    project: '/proj',
    messages: [],
    createdAt: '2026-12-13T01:00:00.000Z',
    updatedAt: '2026-12-13T01:05:00.000Z',
    closedAt: null,
    endStatus: 'active',
    ...record,
  }, null, 2));
  if (hub !== null) {
    writeFileSync(path.join(dir, `${sid}.hub.json`), JSON.stringify({
      sessionId: sid,
      subject: `scheduling:${sid}`,
      lastEventId: 10,
      closed: false,
      ...hub,
    }, null, 2));
  }
}

test('唤醒路由：authorizationBasis 会话存活（含重启后 Hub 可续接）→ subject=scheduling:<sessionId> 且 detail 含 runId/节点/原因', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-route-live-'));
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'interrupted' }, { lastEventId: 42, closed: false });

  const now = 1_700_000_000_000;
  const old = now - STALL_THRESHOLD_MS - 1;
  const root = {
    runId: 'dagrun-live-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-live',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: SEED_SID },
      nodes: {
        a: { state: 'dev', lastError: 'dispatch rule pinned old plan', errorSince: old, errorCount: 3 },
      },
    },
  };
  const posted = [];
  const wakeHistory = createWakeHistoryStore();
  await sweepDagStalls({
    runs: [root],
    post: async ev => { posted.push(ev); return { event: 1 }; },
    sent: new Set(),
    now,
    runtimeRoot,
    wakeHistory,
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].subject, `scheduling:${SEED_SID}`, 'stall 唤醒直投存活的 authorizationBasis 会话');
  const stallDetail = JSON.parse(posted[0].detail);
  assert.equal(stallDetail.runId, 'dagrun-live-0001');
  assert.equal(stallDetail.nodeId, 'a');
  assert.match(stallDetail.reason, /dispatch rule pinned old plan/);
  assert.equal(stallDetail.recentWakes, undefined, '存活会话已有上下文，不附退回前情摘要');

  const progressPosted = [];
  const notify = createProgressNotifier({
    post: async ev => { progressPosted.push(ev); return { event: 2 }; },
    sent: new Set(),
    runtimeRoot,
    wakeHistory,
  });
  await notify(root, { progress: [{ nodeId: 'a', from: 'dev', to: 'blocked', at: now }] });
  assert.equal(progressPosted.length, 1);
  assert.equal(progressPosted[0].subject, `scheduling:${SEED_SID}`, 'progress 唤醒直投存活的 authorizationBasis 会话');
  const progDetail = JSON.parse(progressPosted[0].detail);
  assert.equal(progDetail.runId, 'dagrun-live-0001');
  assert.deepEqual(progDetail.nodes, ['a']);
  assert.ok(progDetail.reason && progDetail.reason.includes('a'), 'progress detail 带原因');
  assert.equal(progDetail.recentWakes, undefined);
});

test('唤醒路由：authorizationBasis 会话已关闭或存活判定异常 → 退回原 run 级 subject 并附同 run 去敏前情摘要', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-route-fallback-'));
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'active' });

  const now = 1_700_000_000_000;
  const wakeHistory = createWakeHistoryStore({ file: wakeHistoryFile(path.join(runtimeRoot, 'dag-runs')) });
  const baseRoot = (error, since) => ({
    runId: 'dagrun-fb-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-fb',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: SEED_SID },
      nodes: { a: { state: 'dev', lastError: error, errorSince: since, errorCount: 2 } },
    },
  });

  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  // 第 1 次：会话存活，含敏感 token 的报错记入唤醒历史（必须去敏）
  await sweepDagStalls({
    runs: [baseRoot('push https://u:secretpass@github.com/o/r.git failed token ghp_1234567890abcdef', now - STALL_THRESHOLD_MS - 1)],
    post: async ev => { posted.push(ev); return { event: 1 }; },
    sent,
    lastWoke,
    now,
    runtimeRoot,
    wakeHistory,
  });
  assert.equal(posted.length, 1);
  assert.equal(posted[0].subject, `scheduling:${SEED_SID}`);

  // 会话关闭后，过冷却触发第 2 次唤醒 → 退回原 run 级 subject 且附前情摘要（去敏）
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'closed', closedAt: '2026-12-13T02:00:00.000Z' }, { closed: true });
  const t2 = now + WAKE_COOLDOWN_MS + 1000;
  await sweepDagStalls({
    runs: [baseRoot('another error after close', t2 - STALL_THRESHOLD_MS - 1)],
    post: async ev => { posted.push(ev); return { event: 2 }; },
    sent,
    lastWoke,
    now: t2,
    runtimeRoot,
    wakeHistory,
  });
  assert.equal(posted.length, 2);
  assert.equal(posted[1].subject, 'scheduling:dag-stall:dagrun-fb-0001', '关闭会话退回原 run 级 subject');
  const d2 = JSON.parse(posted[1].detail);
  assert.equal(d2.runId, 'dagrun-fb-0001');
  assert.equal(d2.nodeId, 'a');
  assert.ok(Array.isArray(d2.recentWakes) && d2.recentWakes.length === 1, '退回路径附同 run 近期唤醒摘要');
  assert.doesNotMatch(posted[1].detail, /secretpass|ghp_1234567890abcdef/, '前情摘要不得泄露凭据');
  assert.match(d2.text, /前情摘要/, '唤醒文案包含前情摘要');
  assert.ok(Buffer.byteLength(posted[1].detail) <= 4000);

  // 存活判定抛错 → fail-closed 退回原路径，不丢唤醒（progress 路径同样验证）
  const progressPosted = [];
  const notify = createProgressNotifier({
    post: async ev => { progressPosted.push(ev); return { event: 3 }; },
    sent: new Set(),
    runtimeRoot,
    wakeHistory,
    isSessionLive: () => { throw new Error('probe crashed'); },
  });
  await notify(baseRoot('still blocked', t2), { progress: [{ nodeId: 'a', from: 'dev', to: 'gated', at: t2 }] });
  assert.equal(progressPosted.length, 1, '存活判定抛错不丢唤醒');
  assert.equal(progressPosted[0].subject, 'scheduling:dag:dagrun-fb-0001');
  const pd = JSON.parse(progressPosted[0].detail);
  assert.ok(Array.isArray(pd.recentWakes) && pd.recentWakes.length === 2, 'progress 退回附同 run 近 N 次唤醒原因摘要');
  assert.doesNotMatch(progressPosted[0].detail, /secretpass|ghp_1234567890abcdef/);
  assert.match(pd.text, /前情摘要/);
});

test('重复失败签名标注：verify 失败用例集合归一，第 2 次起标注「重复原因（第 N 次）」，换签名不标注', async () => {
  const wakeHistory = createWakeHistoryStore();
  const sent = new Set();
  const lastWoke = new Map();
  const posted = [];
  const post = async ev => { posted.push(ev); return { event: posted.length + 1 }; };

  const mkRun = (tail, since) => ({
    runId: 'dagrun-sig-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-sig',
    publish: {
      nodes: {
        a: {
          state: 'gated',
          gateReason: 'verify-failed',
          gateAt: since,
          tests: { exitCode: 1, command: 'npm test', tail },
        },
      },
    },
  });

  // 1st wake: verify fails with {alpha, beta}
  const t1 = 1_700_000_000_000;
  await sweepDagStalls({
    runs: [mkRun('[verify] npm test (exit=1)\n✖ test alpha (12.4ms)\n✖ test beta (8.1ms)', t1 - STALL_THRESHOLD_MS - 1)],
    post, sent, lastWoke, now: t1, wakeHistory,
  });
  assert.equal(posted.length, 1);
  assert.doesNotMatch(JSON.parse(posted[0].detail).text, /重复原因/, '首次出现不标注重复原因');

  // 2nd wake: same failing test set in different order & durations -> 第 2 次
  const t2 = t1 + WAKE_COOLDOWN_MS + 1000;
  await sweepDagStalls({
    runs: [mkRun('[verify] npm test (exit=1)\n✖ test beta (91.0ms)\n✖ test alpha (3.2ms)', t2 - STALL_THRESHOLD_MS - 1)],
    post, sent, lastWoke, now: t2, wakeHistory,
  });
  assert.equal(posted.length, 2);
  const text2 = JSON.parse(posted[1].detail).text;
  assert.match(text2, /重复原因（第 2 次）：.*先定位根因，勿原样重派/);

  // 3rd wake: same failing test set again -> 第 3 次
  const t3 = t2 + WAKE_COOLDOWN_MS + 1000;
  await sweepDagStalls({
    runs: [mkRun('[verify] npm test (exit=1)\n✖ test alpha (5.0ms)\n✖ test beta (6.0ms)', t3 - STALL_THRESHOLD_MS - 1)],
    post, sent, lastWoke, now: t3, wakeHistory,
  });
  assert.equal(posted.length, 3);
  assert.match(JSON.parse(posted[2].detail).text, /重复原因（第 3 次）：.*先定位根因，勿原样重派/);

  // 4th wake: different failing test case -> 不标注重复原因
  const t4 = t3 + WAKE_COOLDOWN_MS + 1000;
  await sweepDagStalls({
    runs: [mkRun('[verify] npm test (exit=1)\n✖ test gamma (4.0ms)', t4 - STALL_THRESHOLD_MS - 1)],
    post, sent, lastWoke, now: t4, wakeHistory,
  });
  assert.equal(posted.length, 4);
  assert.doesNotMatch(JSON.parse(posted[3].detail).text, /重复原因/, '不同失败签名不标注');
});

test('chain completion wake leaves notification delivery to the controller instead of rejected worker events', () => {
  const event = buildProgressEvent({ runId: 'dag-complete', project: '/proj', planId: 'plan', status: 'done', publish: {} },
    { progress: [{ nodeId: ROOT_NODE, from: 'running', to: 'done' }] });
  const text = JSON.parse(event.detail).text;
  assert.doesNotMatch(text, /dag\.chain\.complete/);
  assert.match(text, /控制器.*独立通知/);
  assert.match(text, /调度会话转录/);
});

test('重复失败签名标注：worker 回执失败原因归一（连续子 run 相同原因首次唤醒即标第 N 次；不同原因不标）', () => {
  const sigA1 = normalizeFailureSignature({ reason: '派发规则写死旧计划 2026-12-12-old dagrun-aaa-11111111 g1a1 at 2026-12-13T10:00:00Z (120ms)' });
  const sigA2 = normalizeFailureSignature({ reason: '派发规则写死旧计划 2026-12-12-old dagrun-bbb-22222222 g1a2 at 2026-12-13T11:30:00Z (450ms)' });
  const sigB = normalizeFailureSignature({ reason: 'TypeError: cannot read properties of undefined' });
  assert.ok(sigA1.signature);
  assert.equal(sigA1.signature, sigA2.signature, '同根因不同时间戳/runId/耗时归一为同一签名');
  assert.notEqual(sigA1.signature, sigB.signature, '不同失败原因签名不同');

  const root = {
    runId: 'dagrun-rec-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-rec',
    publish: {
      nodes: { a: { state: 'gated', gateReason: 'failed', gateAt: 1000 } },
    },
  };
  const sameChildren = [
    { runId: 'dagrun-c1-11111111', rootRunId: root.runId, project: '/proj', planId: 'p-rec', nodeId: 'a', role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'failed', appliedAdvance: { result: { outcome: 'failed', detail: { tests: '派发规则写死旧计划 2026-12-12-old at 2026-12-13T10:00:00Z (120ms)' } } } },
    { runId: 'dagrun-c2-22222222', rootRunId: root.runId, project: '/proj', planId: 'p-rec', nodeId: 'a', role: 'dev', generation: 1, attempt: 2, status: 'done', outcome: 'failed', appliedAdvance: { result: { outcome: 'failed', detail: { tests: '派发规则写死旧计划 2026-12-12-old at 2026-12-13T10:25:00Z (380ms)' } } } },
  ];
  const evRepeat = buildProgressEvent(root, { progress: [{ nodeId: 'a', from: 'dev', to: 'gated', at: 2000 }] }, { runs: [root, ...sameChildren] });
  assert.match(JSON.parse(evRepeat.detail).text, /重复原因（第 2 次）：.*先定位根因，勿原样重派/);

  const diffChildren = [
    sameChildren[0],
    { ...sameChildren[1], appliedAdvance: { result: { outcome: 'failed', detail: { tests: 'SyntaxError: unexpected token }' } } } },
  ];
  const evDiff = buildProgressEvent(root, { progress: [{ nodeId: 'a', from: 'dev', to: 'gated', at: 2000 }] }, { runs: [root, ...diffChildren] });
  assert.doesNotMatch(JSON.parse(evDiff.detail).text, /重复原因/, '连续两次不同回执原因不标注');
});

test('唤醒路由不破坏事件 ID 去重、冷却与 dag-runs 目录洁净', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-route-dedup-'));
  const runsDir = path.join(runtimeRoot, 'dag-runs');
  mkdirSync(runsDir, { recursive: true });
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'active' });

  const histFile = wakeHistoryFile(runsDir);
  assert.notEqual(path.dirname(histFile), runsDir, 'wake-history 必须放在 dag-runs 目录之外');
  const wakeHistory = createWakeHistoryStore({ file: histFile });

  const now = 1_700_000_000_000;
  const old = now - STALL_THRESHOLD_MS - 1;
  const mkRun = (err, since) => ({
    runId: 'dagrun-dedup-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-dedup',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: SEED_SID },
      nodes: { a: { state: 'dev', lastError: err, errorSince: since, errorCount: 2 } },
    },
  });

  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  const post = async ev => { posted.push(ev); return { event: posted.length + 1 }; };

  await sweepDagStalls({ runs: [mkRun('err-1', old)], post, sent, lastWoke, now, directory: runsDir, runtimeRoot, wakeHistory });
  // 同事件 ID 去重
  await sweepDagStalls({ runs: [mkRun('err-1', old)], post, sent, lastWoke, now: now + WAKE_COOLDOWN_MS + 1000, directory: runsDir, runtimeRoot, wakeHistory });
  assert.equal(posted.length, 1, '同事件 ID 过冷却也不重投');
  // 冷却期内新事件 ID 仍被拦下
  await sweepDagStalls({ runs: [mkRun('err-2', now + 1000)], post, sent, lastWoke, now: now + 60_000, directory: runsDir, runtimeRoot, wakeHistory });
  assert.equal(posted.length, 1, '冷却期内新事件不投递');
  // listRuns 不受 wake-history 文件影响
  assert.deepEqual(createRunStore({ directory: runsDir }).listRuns(), []);
});

test('delivery 对账只在 Hub 显示 routed run 后写入同项目会话，并可重启续接', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delivery-reconcile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dag-runs-deliveries.json');
  const store = createDeliveryRecordStore({ file });
  store.record({ eventId: 'wake-1', hubEventId: 42, targetSessionId: SEED_SID, project: '/proj', summary: 'DAG 推进', enqueued: true, consumed: false, sessionWritten: false });
  const calls = [];
  const sessions = { async deliverDagMessage(id, message, options) { calls.push({ id, message, options }); return { delivered: true, targetSessionId: 'next-session' }; } };
  const pending = await reconcileDeliveryRecords({ deliveryStore: store, readStatus: async () => ({ runs: [] }), schedulingSessions: sessions });
  assert.deepEqual(pending, { consumed: [], sessionWritten: [], errors: [] });
  assert.equal(calls.length, 0, 'Hub 未路由时不能伪造会话回执');
  const malformed = await reconcileDeliveryRecords({ deliveryStore: store, readStatus: async () => ({ runs: [{ run: null }, { id: 88 }] }), schedulingSessions: sessions });
  assert.deepEqual(malformed, { consumed: [], sessionWritten: [], errors: [] }, '缺少 Hub runs[].run 的响应不能被当作已路由');
  assert.equal(calls.length, 0);
  const routed = await reconcileDeliveryRecords({ deliveryStore: store, readStatus: async () => ({ runs: [{ run: 88, state: 'queued' }] }), schedulingSessions: sessions });
  assert.deepEqual(routed.consumed, ['wake-1']);
  assert.deepEqual(routed.sessionWritten, ['wake-1']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].id, SEED_SID);
  assert.deepEqual(calls[0].options, { project: '/proj' });
  assert.equal(calls[0].message.deliveryKey, 'dag-delivery:wake-1');
  const reloaded = createDeliveryRecordStore({ file });
  assert.deepEqual(reloaded.get('wake-1'), { ...reloaded.get('wake-1'), eventId: 'wake-1', consumed: true, sessionWritten: true, targetSessionId: 'next-session' });
  await reconcileDeliveryRecords({ deliveryStore: reloaded, readStatus: async () => { throw new Error('must not read complete receipt'); }, schedulingSessions: sessions });
  assert.equal(calls.length, 1, '已完成回执重启后不重复写入');
});

test('createDagStallSweeper：按 config.root 校验 authorizationBasis 会话存活并路由至 scheduling:<sessionId>', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'sweeper-wake-route-'));
  const runsDir = path.join(runtimeRoot, 'dag-runs');
  mkdirSync(runsDir, { recursive: true });
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'active' });
  const store = createRunStore({ directory: runsDir });
  const root = store.createRun({
    project: '/proj', planId: 'p-sweeper', planDigest: 'd1',
    confirmedActionIds: ['run-tests'], confirm: true, nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')],
  });
  const since = Date.now() - STALL_THRESHOLD_MS - 60_000;
  store.updateRun(root.runId, {
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: SEED_SID },
      nodes: { a: { state: 'dev', lastError: 'pinned old plan', errorSince: since, errorCount: 3 } },
    },
  });
  const posted = [];
  const sweeper = createDagStallSweeper({
    config: { root: runtimeRoot },
    directory: runsDir,
    hub: async (_cfg, _url, opts) => { posted.push(opts.body); return { event: 1 }; },
    selfHeal: false,
    log: () => {},
  });
  await sweeper.tick();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].subject, `scheduling:${SEED_SID}`);
  const stallDeliveries = JSON.parse(readFileSync(path.join(runtimeRoot, 'dag-runs-deliveries.json'), 'utf8'));
  const stallRecord = stallDeliveries.deliveries[posted[0].id];
  assert.deepEqual(
    { enqueued: stallRecord.enqueued, consumed: stallRecord.consumed, sessionWritten: stallRecord.sessionWritten, targetSessionId: stallRecord.targetSessionId },
    { enqueued: true, consumed: false, sessionWritten: false, targetSessionId: SEED_SID },
    '巡检器自己的真实投递也必须落三态审计，且只确认 Hub 已接收',
  );
  assert.deepEqual(store.listRuns().map(r => r.runId), [root.runId], 'wake-sent 与 wake-history 均在 dag-runs 外');
});

test('唤醒历史多持有者超过上限淘汰时保持时间顺序与连续签名计数', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'wake-hist-evict-'));
  const file = path.join(dir, 'dag-runs-wake-history.json');
  const h1 = createWakeHistoryStore({ file, maxPerRun: 3 });
  const h2 = createWakeHistoryStore({ file, maxPerRun: 3 });
  h1.record({ eventId: 'e1', runId: 'r1', nodeId: 'a', kind: 'stall', reason: 'old-err', signature: 'reason:old', at: '2026-12-15T01:00:00.000Z' });
  h1.record({ eventId: 'e2', runId: 'r1', nodeId: 'a', kind: 'stall', reason: 'same-err', signature: 'reason:same', at: '2026-12-15T02:00:00.000Z' });
  h1.record({ eventId: 'e3', runId: 'r1', nodeId: 'a', kind: 'stall', reason: 'same-err', signature: 'reason:same', at: '2026-12-15T03:00:00.000Z' });
  // 第二个持有者写入第 4 条触发淘汰 e1，磁盘保留 [e2, e3, e4]
  h2.record({ eventId: 'e4', runId: 'r1', nodeId: 'a', kind: 'stall', reason: 'same-err', signature: 'reason:same', at: '2026-12-15T04:00:00.000Z' });
  // h1 重读合并后不得把已淘汰的旧条目 e1 排到末尾
  assert.deepEqual(h1.recent('r1', 3).map(x => x.at), [
    '2026-12-15T02:00:00.000Z',
    '2026-12-15T03:00:00.000Z',
    '2026-12-15T04:00:00.000Z',
  ]);
  assert.equal(h1.consecutiveCount('r1', 'a', 'reason:same'), 3);
});

test('verify 失败用例归一：剥离长 worktree 路径前缀，跨槽位一致且不同长文件名不误碰撞', () => {
  const s1 = normalizeFailureSignature({
    verifyResult: {
      exitCode: 1,
      tail: '✖ /Users/smy/.agent-autoloop/dag-mirrors/411cfe3dbb70b0efe1c88b8a/.worktrees/dag-dagrun-mxo5f1zm-94000ca0-slot-1/test/usage-settlement-accuracy.test.mjs (51.08ms)',
    },
  });
  const s2 = normalizeFailureSignature({
    verifyResult: {
      exitCode: 1,
      tail: '✖ /Users/smy/.agent-autoloop/dag-mirrors/411cfe3dbb70b0efe1c88b8a/.worktrees/dag-dagrun-mxo5f1zm-94000ca0-slot-2/test/usage-settlement-accuracy.test.mjs (19.22ms)',
    },
  });
  const s3 = normalizeFailureSignature({
    verifyResult: {
      exitCode: 1,
      tail: '✖ /Users/smy/.agent-autoloop/dag-mirrors/411cfe3dbb70b0efe1c88b8a/.worktrees/dag-dagrun-mxo5f1zm-94000ca0-slot-1/test/usage-other-case.test.mjs (12.00ms)',
    },
  });
  assert.equal(s1.signature, s2.signature, '换槽位跑同一失败用例必须归一为同一签名');
  assert.notEqual(s1.signature, s3.signature, '长 worktree 路径下不同测试文件不得截断碰撞');
  assert.deepEqual(s1.cases, ['test/usage-settlement-accuracy.test.mjs']);
});

// ── Spec §2.4（#1590）：结构化瞬态分流——stall 汇总/唤醒签名归一对 timedOut/signal 结构化优先，不被普通文本误导 ──
test('Spec §2.4 结构化瞬态分流：timedOut/signal 归一为稳定瞬态签名，不被 tail 文本噪声分流，普通失败不误入瞬态', () => {
  const t1 = normalizeFailureSignature({ verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms (pid=4321)' } });
  const t2 = normalizeFailureSignature({ verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 30000ms (pid=9999)' } });
  const sig = normalizeFailureSignature({ verifyResult: { ok: false, signal: 'SIGKILL', summary: 'worker killed by signal' } });
  assert.ok(t1.signature && t2.signature && sig.signature, '结构化瞬态失败不得退化为空签名');
  assert.equal(t1.signature, t2.signature, '不同耗时/pid 的超时归一为同一瞬态签名');
  assert.match(t1.signature, /^verify:transient:.*timeout/, '超时归一为 verify:transient 稳定签名');
  assert.match(sig.signature, /^verify:transient:.*sigkill/, '信号终止归一为可区分的瞬态签名');
  assert.notEqual(t1.signature, sig.signature, '超时与信号终止签名必须可区分，不得误归为无关错误');
  assert.match(t1.label, /瞬态/);

  // 结构化优先：timedOut 为真时即使带失败用例/文本，也走瞬态签名（与控制器复跑判定同口径）。
  const mix = normalizeFailureSignature({ verifyResult: { exitCode: 124, timedOut: true, failedTests: ['test/b.test.mjs'], tail: '✖ test/b.test.mjs' } });
  assert.equal(mix.signature, t1.signature, 'timedOut 为真时结构化瞬态优先于失败用例文本签名');

  // 抗误报回归：普通验证失败（断言文本 200 !== 401、测试名含 context window）不得误入瞬态签名。
  const plain = normalizeFailureSignature({
    verifyResult: { exitCode: 1, tail: '✖ test/auth.test.mjs\nExpected 200 !== 401\n✖ context window limit overflow test' },
  });
  assert.doesNotMatch(String(plain.signature), /transient/, '普通失败不因文本噪声误入瞬态签名');
  assert.deepEqual(plain.cases, ['context window limit overflow test', 'test/auth.test.mjs']);
});

test('Spec §2.4 stall 唤醒：节点因验证瞬态超时停靠时，wake 签名与原因用瞬态签名而非无关文本', () => {
  const now = 1_700_000_600_000;
  const rootRun = { runId: 'dagrun-ts-0001', nodeId: ROOT_NODE, status: 'running', project: '/proj', planId: 'p-ts', publish: { nodes: {} } };
  const ev = buildStallEvent({
    runId: rootRun.runId, planId: rootRun.planId, project: '/proj', nodeId: 'n1', state: 'blocked',
    since: now - 10 * 60_000, count: 1, error: 'verify-failed',
    verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms (pid=4321)' },
  }, now, { rootRun });
  assert.match(String(ev._wakeMeta.signature), /^verify:transient:.*timeout/);
  assert.match(String(ev._wakeMeta.reason), /瞬态/);
});

test('Spec §2.4 连续同错判断：连续瞬态超时子 run 归一为同一签名并触发重复原因标注', () => {
  const root = {
    runId: 'dagrun-tsrec-0001', nodeId: ROOT_NODE, status: 'running', project: '/proj', planId: 'p-tsrec',
    publish: {
      nodes: {
        a: {
          state: 'gated', gateReason: 'verify-failed', gateAt: 2000,
          verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms' },
        },
      },
    },
  };
  const children = [
    { runId: 'dagrun-c1-11111111', rootRunId: root.runId, project: '/proj', planId: 'p-tsrec', nodeId: 'a', role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'failed', verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms (pid=4321)' } },
    { runId: 'dagrun-c2-22222222', rootRunId: root.runId, project: '/proj', planId: 'p-tsrec', nodeId: 'a', role: 'dev', generation: 1, attempt: 2, status: 'done', outcome: 'failed', verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 30000ms (pid=9999)' } },
  ];
  const ev = buildProgressEvent(root, { progress: [{ nodeId: 'a', from: 'dev', to: 'gated', at: 3000 }] }, { runs: [root, ...children] });
  assert.match(JSON.parse(ev.detail).text, /重复原因（第 2 次）：verify 瞬态失败（timedOut）/, '连续瞬态超时跨不同 tail 文本仍判为同一错误');
  assert.equal(ev._wakeMeta.signals[0].signature, 'verify:transient:timeout', '唤醒信号携带结构化瞬态签名，不漏传 timedOut 字段');
});

test('Spec §2.4 回归：先前 timeout 留在 node.tests 后出现独立 disk ENOSPC 错误，不得误记为 timeout 签名或连续同错', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stall-stale-tests-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const wakeHistory = createWakeHistoryStore({ file: path.join(dir, 'wake-history.json') });

  const t1 = 1_700_000_000_000;
  const priorTimeoutChild = {
    runId: 'dagrun-c1-11111111', rootRunId: 'dagrun-stale-0001', project: '/proj', planId: 'p-stale',
    nodeId: 'a', role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'failed',
    verifyResult: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms (pid=4321)' },
  };
  // 第 1 次唤醒：节点确实因 verify timeout 被 gate
  const rootTimeout = {
    runId: 'dagrun-stale-0001', nodeId: ROOT_NODE, status: 'running', project: '/proj', planId: 'p-stale',
    publish: {
      nodes: {
        a: {
          state: 'gated', gateReason: 'verify-failed', gateAt: t1 - STALL_THRESHOLD_MS - 1,
          tests: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms' },
        },
      },
    },
  };
  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  const post = async ev => { posted.push(ev); return { event: posted.length }; };

  await sweepDagStalls({ runs: [rootTimeout, priorTimeoutChild], post, sent, lastWoke, now: t1, wakeHistory });
  assert.equal(posted.length, 1);
  assert.equal(posted[0]._wakeMeta.signature, 'verify:transient:timeout', '首次 timeout gate 仍归一为瞬态超时签名');

  // 第 2 次唤醒（复活后跨冷却）：旧 node.tests（timeout）与旧 gateReason 仍在节点上，
  // 但当前持续报错已是独立的磁盘 ENOSPC 错误。
  const t2 = t1 + WAKE_COOLDOWN_MS + 1000;
  const rootEnospc = {
    runId: 'dagrun-stale-0001', nodeId: ROOT_NODE, status: 'running', project: '/proj', planId: 'p-stale',
    publish: {
      nodes: {
        a: {
          state: 'dev',
          gateReason: 'verify-failed',
          tests: { exitCode: 124, timedOut: true, tail: 'verify timed out after 300000ms' },
          lastError: 'ENOSPC: no space left on device, write',
          errorSince: t2 - STALL_THRESHOLD_MS - 1,
          errorCount: 3,
        },
      },
    },
  };
  const stalls = findDagStalls([rootEnospc], { now: t2 });
  assert.equal(stalls.length, 1);
  assert.equal(stalls[0].verifyResult, undefined, '具体非验证错误（ENOSPC）不得携带过期的 node.tests');

  await sweepDagStalls({ runs: [rootEnospc, priorTimeoutChild], post, sent, lastWoke, now: t2, wakeHistory });
  assert.equal(posted.length, 2);
  const enospcEv = posted[1];
  assert.notEqual(enospcEv._wakeMeta.signature, 'verify:transient:timeout', '独立 ENOSPC 错误不得沿用旧 timeout 签名');
  assert.match(String(enospcEv._wakeMeta.signature), /^reason:.*enospc/);
  assert.doesNotMatch(JSON.parse(enospcEv.detail).text, /重复原因/, '与前次 timeout 不同错误，不得误判为连续同错');
  assert.equal(JSON.parse(enospcEv.detail).repeat, undefined);

  // 第 3 次唤醒（再次 ENOSPC 跨冷却）：同为 ENOSPC 才触发连续同错（第 2 次）
  const t3 = t2 + WAKE_COOLDOWN_MS + 1000;
  const rootEnospcAgain = {
    ...rootEnospc,
    publish: {
      nodes: {
        a: {
          ...rootEnospc.publish.nodes.a,
          errorSince: t3 - STALL_THRESHOLD_MS - 1,
          errorCount: 4,
        },
      },
    },
  };
  await sweepDagStalls({ runs: [rootEnospcAgain, priorTimeoutChild], post, sent, lastWoke, now: t3, wakeHistory });
  assert.equal(posted.length, 3);
  assert.equal(posted[2]._wakeMeta.signature, enospcEv._wakeMeta.signature);
  assert.match(JSON.parse(posted[2].detail).text, /重复原因（第 2 次）：.*ENOSPC/, '连续独立 ENOSPC 才触发第 2 次重复原因标注');
});

// ── #1139：integration-review 零登记 patchWait 满 5 分钟主干未推进即唤醒，冷却内不重复轰炸 ──
test('#1139 findDagPatchWaitUnregistered 与 sweep：零登记 patchWait 满 5 分钟主干未推进即触发一次唤醒，冷却期内不重复轰炸，已登记补丁不误报', async () => {
  assert.equal(PATCH_WAIT_GRACE_MS, 5 * 60 * 1000);
  const now = 1_000_000_000_000;
  const parkedAt = now - PATCH_WAIT_GRACE_MS;
  const run = {
    runId: 'r-pw-1',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-pw',
    publish: {
      nodes: {
        'integration-review': {
          state: 'waiting',
          waiting: {
            patchWait: true,
            runId: 'ir-run-1',
            anchorMainSha: '1111111111111111111111111111111111111111',
            parkedAt,
            unregisteredGraceMs: PATCH_WAIT_GRACE_MS,
            patches: [],
            dueAt: null,
            dueAtMs: null,
            at: parkedAt,
            reason: 'P1 缺校验 token=ghp_1234567890abcdef1234567890abcdef1234',
          },
        },
        fresh: {
          state: 'waiting',
          waiting: {
            patchWait: true,
            runId: 'ir-run-2',
            anchorMainSha: '2222222222222222222222222222222222222222',
            parkedAt: now - 4 * 60 * 1000,
            unregisteredGraceMs: PATCH_WAIT_GRACE_MS,
            patches: [],
            dueAt: null,
            dueAtMs: null,
            at: now - 4 * 60 * 1000,
          },
        },
        registered: {
          state: 'waiting',
          waiting: {
            patchWait: true,
            runId: 'ir-run-3',
            anchorMainSha: '3333333333333333333333333333333333333333',
            parkedAt,
            unregisteredGraceMs: PATCH_WAIT_GRACE_MS,
            patches: [{ prNumber: 901, waitRunId: 'ir-run-3', state: 'open' }],
            dueAt: null,
            dueAtMs: null,
            at: parkedAt,
          },
        },
      },
    },
  };

  // 未满 5 分钟不报
  assert.deepEqual(findDagPatchWaitUnregistered([run], { now: parkedAt + PATCH_WAIT_GRACE_MS - 1 }), []);

  // 满 5 分钟仅报零登记的 integration-review
  const found = findDagPatchWaitUnregistered([run], { now });
  assert.deepEqual(found.map(x => x.nodeId), ['integration-review']);
  assert.equal(found[0].patchWaitUnregistered, true);
  assert.equal(found[0].since, parkedAt);
  assert.doesNotMatch(found[0].error, /ghp_/, '错误摘要必须去敏');

  // sweep 触发一次唤醒，且去重与冷却期内不重复轰炸
  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  const post = async ev => { posted.push(ev); return { event: posted.length }; };
  const r1 = await sweepDagStalls({ runs: [run], post, sent, lastWoke, now });
  assert.equal(r1.posted.length, 1);
  assert.equal(posted.length, 1);
  const detail = JSON.parse(posted[0].detail);
  assert.match(detail.text, /patchWait|补丁等待/);
  assert.match(detail.text, /dag\.register_patch/);
  assert.doesNotMatch(posted[0].detail, /ghp_/, '唤醒事件全文去敏');

  // 同轮/冷却期内多次 sweep 不重复轰炸（即使换了新 sent 表也受冷却拦截，同一 sent 表受事件 ID 去重拦截）
  const r2 = await sweepDagStalls({ runs: [run], post, sent, lastWoke, now: now + 60_000 });
  assert.equal(r2.posted.length, 0);
  const r3 = await sweepDagStalls({ runs: [run], post, sent: new Set(), lastWoke, now: now + 60_000 });
  assert.equal(r3.posted.length, 0, '冷却期内即使去重表未命中也不得重复轰炸');
  assert.equal(posted.length, 1);
});

test('createDagStallSweeper：新鲜磁盘快照存在时读快照，不直读 /v1/state', async t => {
  const { fakeHub, json, close } = await import('./helpers.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'dag-stall-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { pauses: [], runs: [], cards: [] },
    fetchedAt: Date.now(),
    generation: 1,
  }), { mode: 0o600 });
  let stateHits = 0;
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') stateHits += 1;
    return json(res, { ok: true });
  });
  t.after(() => close(hub.server));
  const sweeper = createDagStallSweeper({
    config: { root, hubUrl: hub.url, ownerKey: 'k', sourceKey: 's' },
    directory: path.join(root, 'dag-runs'),
    log: () => {},
  });
  await sweeper.tick();
  assert.equal(stateHits, 0, '有新鲜磁盘快照时巡检不直读 /v1/state');
});

// —— 批次 2c：续跑路由 / 跨项目拒投 / 投递三态记录 / 未来 dueAt 防重唤 ——
const CONT_OLD_SID = 'aaaaaaaa-1111-4111-8111-111111111111';
const CONT_NEW_SID = 'bbbbbbbb-2222-4222-8222-222222222222';
const FOREIGN_SID = 'cccccccc-3333-4333-8333-333333333333';
const readArchiveMsgs = (runtimeRoot, sid) => JSON.parse(
  readFileSync(path.join(runtimeRoot, 'console-sessions', `${sid}.json`), 'utf8'),
).messages || [];

test('批次2c·唤醒路由：原会话已续跑 → progress/stall 唤醒改投同项目存活后继，旧会话不收', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-continued-'));
  writeSessionArchive(runtimeRoot, CONT_OLD_SID, {
    endStatus: 'closed', closedAt: '2026-12-13T02:00:00.000Z', continuedTo: CONT_NEW_SID,
  });
  writeSessionArchive(runtimeRoot, CONT_NEW_SID, { endStatus: 'active', continuedFrom: CONT_OLD_SID }, { lastEventId: 7, closed: false });

  const now = 1_700_000_000_000;
  const root = {
    runId: 'dagrun-cont-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-cont',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: CONT_OLD_SID },
      nodes: { a: { state: 'dev', lastError: 'push failed before续跑', errorSince: now - STALL_THRESHOLD_MS - 1, errorCount: 2 } },
    },
  };

  const posted = [];
  const stallRes = await sweepDagStalls({
    runs: [root],
    post: async ev => { posted.push(ev); return { event: 1 }; },
    sent: new Set(),
    now,
    runtimeRoot,
    wakeHistory: createWakeHistoryStore(),
  });
  assert.equal(stallRes.posted.length, 1);
  assert.equal(posted[0].subject, `scheduling:${CONT_NEW_SID}`, '续跑后 stall 唤醒改投存活后继会话');
  assert.equal(posted[0]._wakeMeta.continuedFrom, CONT_OLD_SID);
  assert.equal(posted[0]._wakeMeta.crossProject, false);
  const stallDetail = JSON.parse(posted[0].detail);
  assert.equal(stallDetail.continuedFrom, CONT_OLD_SID, '事件正文透传续跑来源，便于对齐历史上下文');
  assert.equal(stallDetail.runId, 'dagrun-cont-0001');

  const progressPosted = [];
  const notify = createProgressNotifier({
    post: async ev => { progressPosted.push(ev); return { event: 2 }; },
    sent: new Set(),
    runtimeRoot,
    wakeHistory: createWakeHistoryStore(),
  });
  await notify(root, { progress: [{ nodeId: 'a', from: 'dev', to: 'blocked', at: now }] });
  assert.equal(progressPosted.length, 1);
  assert.equal(progressPosted[0].subject, `scheduling:${CONT_NEW_SID}`, 'progress 唤醒同样改投存活后继');
  assert.equal(JSON.parse(progressPosted[0].detail).continuedFrom, CONT_OLD_SID);

  assert.equal(readArchiveMsgs(runtimeRoot, CONT_OLD_SID).length, 0, '旧会话不收任何唤醒消息');
  assert.equal(readArchiveMsgs(runtimeRoot, CONT_NEW_SID).length, 0, '唤醒只走 Hub 投递，不写死存档');
});

test('批次2c·跨项目冻结会话：stall/progress 一律拒投并保留错误，不入去重表，下轮仍可重试', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-crossproj-'));
  writeSessionArchive(runtimeRoot, FOREIGN_SID, { project: '/other-project', endStatus: 'active' }, { lastEventId: 3, closed: false });

  const now = 1_700_000_000_000;
  const baseRoot = project => ({
    runId: 'dagrun-xp-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project,
    planId: 'p-xp',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: FOREIGN_SID },
      nodes: { a: { state: 'dev', lastError: 'cross project dispatch', errorSince: now - STALL_THRESHOLD_MS - 1, errorCount: 1 } },
    },
  });

  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  const wakeHistory = createWakeHistoryStore();
  const res = await sweepDagStalls({
    runs: [baseRoot('/proj')],
    post: async ev => { posted.push(ev); return { event: 1 }; },
    sent,
    lastWoke,
    now,
    runtimeRoot,
    wakeHistory,
  });
  assert.equal(posted.length, 0, '绝不把本链唤醒投往他项目会话');
  assert.equal(res.posted.length, 0);
  assert.equal(res.errors.length, 1, '拒投必须留错');
  assert.match(res.errors[0], /cross_project|其他项目/);
  assert.equal(sent.size, 0, '拒投不入去重表，否则下轮永久失声');
  assert.equal(lastWoke.size, 0, '拒投不记冷却，下轮可重试');
  assert.equal((wakeHistory.recent?.('dagrun-xp-0001', 5) || []).length, 0, '拒投不写唤醒历史');

  const logs = [];
  const notify = createProgressNotifier({
    post: async ev => { posted.push(ev); return { event: 2 }; },
    sent: new Set(),
    runtimeRoot,
    log: msg => logs.push(String(msg)),
  });
  await notify(baseRoot('/proj'), { progress: [{ nodeId: 'a', from: 'dev', to: 'blocked', at: now }] });
  assert.equal(posted.length, 0, 'progress 路径同样拒投');
  assert.ok(logs.some(line => /cross_project|其他项目/.test(line)), 'progress 拒投留日志');

  // 同项目会话合法后重试成功（证明拒投是临时状态，不是永久静默）
  const retry = await sweepDagStalls({
    runs: [baseRoot('/other-project')],
    post: async ev => { posted.push(ev); return { event: 3 }; },
    sent: new Set(),
    lastWoke: new Map(),
    now,
    runtimeRoot,
    wakeHistory,
  });
  assert.equal(retry.posted.length, 1);
  assert.equal(posted.at(-1).subject, `scheduling:${FOREIGN_SID}`);
});

test('批次2c·投递记录：显式区分 enqueued 与 sessionWritten，不假报写入会话；失败后补投成功且同事件幂等', async () => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'wake-delivery-'));
  const directory = path.join(runtimeRoot, 'dag-runs');
  writeSessionArchive(runtimeRoot, SEED_SID, { endStatus: 'active' }, { lastEventId: 9, closed: false });
  const now = 1_700_000_000_000;
  const deliveryStore = createDeliveryRecordStore({ file: deliveryRecordFile(directory), now: () => now });
  const baseRoot = since => ({
    runId: 'dagrun-dlv-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-dlv',
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: SEED_SID },
      nodes: { a: { state: 'dev', lastError: 'dispatch failed', errorSince: since, errorCount: 1 } },
    },
  });

  let fail = true;
  const posted = [];
  const post = async ev => { if (fail) throw new Error('hub 502 bad gateway'); posted.push(ev); return { event: 1 }; };
  const probe = { isEventConsumed: () => false, isSessionWritten: () => false };

  // 第 1 次：投递中断 → 不落任何成功记录
  const r1 = await sweepDagStalls({ runs: [baseRoot(now - STALL_THRESHOLD_MS - 1)], post, sent: new Set(), lastWoke: new Map(), now, runtimeRoot, deliveryStore, ...probe });
  assert.equal(r1.posted.length, 0);
  assert.equal(r1.errors.length, 1);
  assert.equal(deliveryStore.size(), 0, '投递失败绝不落成功记录');

  // 第 2 次：恢复补投 → 落记录，且未实测的 consumed/sessionWritten 保持 false
  fail = false;
  const sent = new Set();
  const lastWoke = new Map();
  const r2 = await sweepDagStalls({ runs: [baseRoot(now - STALL_THRESHOLD_MS - 1)], post, sent, lastWoke, now, runtimeRoot, deliveryStore, ...probe });
  assert.equal(r2.posted.length, 1);
  const entry = deliveryStore.get(posted[0].id);
  assert.equal(entry.enqueued, true, '入 Hub 成功只置 enqueued');
  assert.equal(entry.consumed, false);
  assert.equal(entry.sessionWritten, false, '未实测写入会话时绝不假报 true');
  assert.equal(entry.targetSessionId, SEED_SID);
  assert.equal(entry.continuedFrom, null);

  // 落盘持久化：控制器重启后仍读得到同一条记录
  const reloaded = createDeliveryRecordStore({ file: deliveryRecordFile(directory) });
  assert.equal(reloaded.get(posted[0].id)?.enqueued, true);
  assert.equal(reloaded.get(posted[0].id)?.sessionWritten, false);

  // 实测确认钩子：确认写入会话后才把 sessionWritten 翻真（换一个 since 产生新事件）
  const confirmed = await sweepDagStalls({
    runs: [baseRoot(now - STALL_THRESHOLD_MS - 5000)],
    post, sent: new Set(), lastWoke: new Map(), now, runtimeRoot, deliveryStore,
    isEventConsumed: () => true,
    isSessionWritten: () => false,
    confirmDelivery: item => ({ ...item, sessionWritten: true }),
  });
  assert.equal(confirmed.posted.length, 1);
  const confirmedEntry = deliveryStore.get(posted.at(-1).id);
  assert.equal(confirmedEntry.consumed, true);
  assert.equal(confirmedEntry.sessionWritten, true, '确认钩子实测后才刷新 sessionWritten');

  // 同事件幂等：重复扫描不重投、不重复记录（冷却表清空以专测 sent 去重）
  const before = deliveryStore.size();
  const r4 = await sweepDagStalls({ runs: [baseRoot(now - STALL_THRESHOLD_MS - 1)], post, sent, lastWoke: new Map(), now, runtimeRoot, deliveryStore, ...probe });
  assert.equal(r4.posted.length, 0, '已投递事件不得重复投递');
  assert.equal(posted.length, 2);
  assert.equal(deliveryStore.size(), before, '同事件重复扫描不新增记录');
});

test('批次2c·正常 waiting：未来 dueAt 的停靠不触发唤醒，到期转人工核实后也只叫一次', async () => {
  const now = 1_700_000_000_000;
  const parkedAt = now - 60 * 60 * 1000;
  const dueAtMs = now + 3 * 60 * 60 * 1000;
  const waitingRoot = ({ needsReview = false, at = parkedAt } = {}) => ({
    runId: 'dagrun-wait-0001',
    nodeId: ROOT_NODE,
    status: 'running',
    project: '/proj',
    planId: 'p-wait',
    publish: {
      nodes: {
        a: {
          state: 'waiting',
          waiting: {
            at,
            reason: '等外部发布窗口',
            dueAt: new Date(dueAtMs).toISOString(),
            dueAtMs,
            ...(needsReview ? { needsReview: true } : {}),
          },
        },
      },
    },
  });

  const posted = [];
  const sent = new Set();
  const lastWoke = new Map();
  const wakeHistory = createWakeHistoryStore();
  const post = async ev => { posted.push(ev); return { event: 1 }; };
  const sweep = at => sweepDagStalls({ runs: [waitingRoot()], post, sent, lastWoke, now: at, wakeHistory });

  assert.equal((await sweep(now)).posted.length, 0, '已约自动复活的未来 dueAt 停靠不属静默停靠');
  assert.equal((await sweep(now + 30 * 60 * 1000)).posted.length, 0, '多轮巡检不重复唤醒');
  assert.equal((await sweep(dueAtMs + 1000)).posted.length, 0, '到期时间刚过仍未核实前不唤醒');
  assert.equal(posted.length, 0);

  // 控制器把到期等待标记 needsReview 后，超阈值才叫醒一次。
  // waiting.at 是「停靠时刻」，标记 needsReview 不改写它；阈值从停靠时刻起算，故仍用 parkedAt。
  const reviewAt = parkedAt + WAITING_REVIEW_THRESHOLD_MS;
  const parked = waitingRoot({ needsReview: true }).publish.nodes.a.waiting;
  const runs = [{ ...waitingRoot({ needsReview: true }), publish: { nodes: { a: { state: 'waiting', waiting: { ...parked, at: parkedAt } } } } }];
  const first = await sweepDagStalls({ runs, post, sent, lastWoke, now: reviewAt, wakeHistory });
  assert.equal(first.posted.length, 1);
  assert.match(JSON.parse(posted[0].detail).text, /远期停靠|到期时间/);
  const again = await sweepDagStalls({ runs, post, sent: new Set(), lastWoke: new Map(), now: reviewAt + 60_000, wakeHistory });
  assert.equal(again.posted.length, 0, '冷却与唤醒历史期内不重复轰炸');
  assert.equal(posted.length, 1);
});

test('createDagStallSweeper 落盘投递三态记录，且旧会话缺档时仍沿 continuedFrom 唤醒存活后继', async t => {
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'sweeper-dlv-1491-'));
  t.after(() => rmSync(runtimeRoot, { recursive: true, force: true }));
  const directory = path.join(runtimeRoot, 'dag-runs');
  const store = createRunStore({ directory });
  const missingOld = '77777777-7777-4777-8777-777777777777';
  const liveNew = '88888888-8888-4888-8888-888888888888';
  // 只写新会话存档（continuedFrom 指向缺档旧会话），复现 #1491 旧会话 404 场景
  writeSessionArchive(runtimeRoot, liveNew, { project: '/proj', endStatus: 'active', continuedFrom: missingOld }, { lastEventId: 12, closed: false });
  const { ALLOWED_ACTIONS } = await import('../src/dag-run.mjs');
  const root = store.createRun({
    project: '/proj', planId: 'p-sweeper', planDigest: 'd',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'a', title: 'A' }],
  });
  store.updateRun(root.runId, {
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: missingOld },
      nodes: { a: { state: 'dev', lastError: 'stuck on mirror', errorSince: Date.now() - STALL_THRESHOLD_MS - 60_000, errorCount: 2 } },
    },
  });
  const posted = [];
  const sweeper = createDagStallSweeper({
    config: { root: runtimeRoot },
    directory,
    selfHeal: false,
    workerActivity: () => null,
    log() {},
    hub: async (_cfg, url, opts) => {
      if (url === '/v1/events') posted.push(opts.body);
      return { event: 1 };
    },
  });
  await sweeper.tick();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].subject, `scheduling:${liveNew}`, '旧会话缺档时仍须路由到 continuedFrom 后继');
  const reloaded = createDeliveryRecordStore({ file: deliveryRecordFile(directory) });
  const rec = reloaded.get(posted[0].id);
  assert.ok(rec, 'createDagStallSweeper 必须持久化投递记录');
  assert.equal(rec.enqueued, true);
  assert.equal(rec.consumed, false);
  assert.equal(rec.sessionWritten, false);
  assert.equal(rec.targetSessionId, liveNew);
  assert.equal(rec.continuedFrom, missingOld);
});

test('P1-1 双实例交替写盘：两实例指向同一 file 分别写不同 eventId 与同 eventId 状态更新，磁盘与重读均保留两方写入', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dual-instance-write-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'dag-runs-deliveries.json');
  const storeA = createDeliveryRecordStore({ file });
  const storeB = createDeliveryRecordStore({ file });

  // 实例 A 写入第一条记录
  storeA.record({ eventId: 'wake-a', hubEventId: 100, targetSessionId: SEED_SID, project: '/proj', summary: 'A 事件', enqueued: true, consumed: false, sessionWritten: false });

  // 实例 B 写入第二条不同 eventId（B 的 record() 先 read() 合并磁盘，不会抹掉 A 的记录）
  storeB.record({ eventId: 'wake-b', hubEventId: 200, targetSessionId: SEED_SID, project: '/proj', summary: 'B 事件', enqueued: true, consumed: false, sessionWritten: false });

  // 实例 A 更新 wake-a 状态（A 的 record() 先 read() 合并磁盘，保留 B 刚写的 wake-b）
  storeA.record({ eventId: 'wake-a', consumed: true, sessionWritten: true });

  // 实例 B 更新 wake-b 状态（B 的 record() 先 read() 合并磁盘，保留 A 刚更新的 wake-a）
  storeB.record({ eventId: 'wake-b', consumed: true });

  // 从磁盘重新加载两个独立实例，验证两方写入均持久化
  const reloaded1 = createDeliveryRecordStore({ file });
  const reloaded2 = createDeliveryRecordStore({ file });

  const recA = reloaded1.get('wake-a');
  const recB = reloaded1.get('wake-b');
  assert.ok(recA, '实例 A 写入的 wake-a 必须持久化到磁盘');
  assert.ok(recB, '实例 B 写入的 wake-b 必须持久化到磁盘');
  assert.equal(recA.consumed, true, 'wake-a 的 consumed 更新必须保留');
  assert.equal(recA.sessionWritten, true, 'wake-a 的 sessionWritten 更新必须保留');
  assert.equal(recA.enqueued, true);
  assert.equal(recB.consumed, true, 'wake-b 的 consumed 更新必须保留');
  assert.equal(recB.sessionWritten, false, 'wake-b 未更新的 sessionWritten 保持 false');
  assert.equal(recB.enqueued, true);

  // 第二个重读实例结果一致
  const recA2 = reloaded2.get('wake-a');
  const recB2 = reloaded2.get('wake-b');
  assert.equal(recA2.consumed, true);
  assert.equal(recA2.sessionWritten, true);
  assert.equal(recB2.consumed, true);
  assert.equal(recB2.sessionWritten, false);
  assert.equal(reloaded1.size(), 2, '两条记录均不得丢失');
  assert.equal(reloaded2.size(), 2);

  // 验证磁盘文件同时包含两条记录
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(disk.deliveries['wake-a'], '磁盘文件必须含 wake-a');
  assert.ok(disk.deliveries['wake-b'], '磁盘文件必须含 wake-b');
  assert.equal(disk.deliveries['wake-a'].consumed, true);
  assert.equal(disk.deliveries['wake-b'].consumed, true);
});

test('P2-1 生产接线集成：createDagStallSweeper 真实 tick 经假 Hub 与真实 SchedulingSessionManager 推进三态至 consumed+sessionWritten', async t => {
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const runtimeRoot = mkdtempSync(path.join(tmpdir(), 'sweeper-integration-p2-'));
  t.after(() => rmSync(runtimeRoot, { recursive: true, force: true }));
  const directory = path.join(runtimeRoot, 'dag-runs');
  mkdirSync(directory, { recursive: true });
  const liveNew = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  writeSessionArchive(runtimeRoot, liveNew, { project: '/proj', endStatus: 'active' }, { lastEventId: 1, closed: false });

  const store = createRunStore({ directory });
  const { ALLOWED_ACTIONS } = await import('../src/dag-run.mjs');
  const root = store.createRun({
    project: '/proj', planId: 'p-integ', planDigest: 'd',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'a', title: 'A' }],
  });
  store.updateRun(root.runId, {
    publish: {
      authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId: liveNew },
      nodes: { a: { state: 'dev', lastError: 'stuck on integration', errorSince: Date.now() - STALL_THRESHOLD_MS - 60_000, errorCount: 2 } },
    },
  });

  // 真实 SchedulingSessionManager（不启用 hubScheduling），内存中注册存活会话
  const mgr = new SchedulingSessionManager({ hubScheduling: false });
  t.after(() => mgr.dispose());
  mgr.sessions.set(liveNew, {
    id: liveNew, kind: 'scheduling', project: '/proj', status: 'idle',
    closed: false, messages: [], updatedAt: new Date().toISOString(),
  });

  const posted = [];
  let hubEventGets = 0;
  const sweeper = createDagStallSweeper({
    config: { root: runtimeRoot, hubUrl: 'http://fake-hub.invalid' },
    directory,
    selfHeal: false,
    workerActivity: () => null,
    schedulingSessions: mgr,
    log() {},
    hub: async (_cfg, url, opts) => {
      if (url === '/v1/events') {
        posted.push(opts.body);
        return { event: 101 };
      }
      if (/^\/v1\/events\//.test(url)) {
        hubEventGets++;
        // 首次返回空 runs（未路由），次轮返回含 run 501 的已路由状态
        return hubEventGets === 1
          ? { runs: [] }
          : { runs: [{ run: 501, state: 'queued' }] };
      }
      return { event: 1 };
    },
  });

  // 第 1 次 tick：投递 stall 事件，落 enqueued=true, consumed=false, sessionWritten=false
  await sweeper.tick();
  assert.equal(posted.length, 1, '第 1 次 tick 必须投递 stall 事件');
  const file = deliveryRecordFile(directory);
  const store1 = createDeliveryRecordStore({ file });
  const rec1 = store1.get(posted[0].id);
  assert.ok(rec1, '第 1 次 tick 后必须持久化投递记录');
  assert.equal(rec1.enqueued, true, '入 Hub 成功只置 enqueued');
  assert.equal(rec1.consumed, false, 'Hub 未路由时 consumed 保持 false');
  assert.equal(rec1.sessionWritten, false, '未写入会话时 sessionWritten 保持 false');
  assert.equal(rec1.hubEventId, 101);
  assert.equal(rec1.targetSessionId, liveNew);

  // 第 2 次 tick：reconcileDeliveryRecords 查 Hub 发现未路由（runs=[]）→ consumed 保持 false，不假报；
  await sweeper.tick();
  const store2Pending = createDeliveryRecordStore({ file });
  const rec2Pending = store2Pending.get(posted[0].id);
  assert.equal(rec2Pending.consumed, false, 'Hub 仍未路由时 consumed 必须保持 false');
  assert.equal(rec2Pending.sessionWritten, false, 'Hub 仍未路由时 sessionWritten 必须保持 false');
  assert.equal(mgr.sessions.get(liveNew).messages.length, 0, '未路由时不能写入会话');

  // 第 3 次 tick：reconcileDeliveryRecords 查 Hub 发现 run 501 已路由 → consumed=true；
  // 再经 mgr.deliverDagMessage 写入存活会话 → sessionWritten=true
  await sweeper.tick();
  const store2 = createDeliveryRecordStore({ file });
  const rec2 = store2.get(posted[0].id);
  assert.ok(rec2, '第 3 次 tick 后记录仍存在');
  assert.equal(rec2.consumed, true, 'Hub 路由到 run 501 后 consumed 必须推进为 true');
  assert.equal(rec2.sessionWritten, true, 'deliverDagMessage 写入存活会话后 sessionWritten 必须推进为 true');
  assert.equal(rec2.targetSessionId, liveNew);

  // 验证消息确实写入了同项目存活会话（而非跨项目或假报）
  const sessionRecord = mgr.sessions.get(liveNew);
  assert.ok(sessionRecord.messages.length >= 1, '消息必须写入同项目存活会话');
  const msg = sessionRecord.messages.find(m => m.deliveryKey === `dag-delivery:${posted[0].id}`);
  assert.ok(msg, '会话消息必须含正确的 deliveryKey');
  assert.match(msg.text, /中台接单|事件/);
});

test('sweepDagSelfHeal / createDagStallSweeper：自动复活节点后合并唤醒控制器，无复活不误唤醒', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'dag-stall-wake-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const directory = path.join(dir, 'dag-runs');
  const store = createRunStore({ directory });
  const now = 1_767_225_600_000;
  const root = store.createRun({
    project: '/proj-wake', planId: 'p-wake', planDigest: 'd-wake',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('n1'), mkNode('n2')],
  });
  store.updateRun(root.runId, {
    publish: {
      nodes: {
        n1: { state: 'waiting', slot: null, todo: null, waiting: { selfHeal: true, selfHealDueAtMs: now - 1000, dueAt: new Date(now - 1000).toISOString(), role: 'dev' } },
        n2: { state: 'waiting', slot: null, todo: null, waiting: { selfHeal: true, selfHealDueAtMs: now - 1000, dueAt: new Date(now - 1000).toISOString(), role: 'dev' } },
      },
    },
  });

  const wakeCalls = [];
  const summary = await sweepDagSelfHeal({
    store,
    directory,
    now,
    wake: signal => { wakeCalls.push(signal); },
  });
  assert.equal(summary.freshRevives.length, 2, '两个到期 selfHeal waiting 节点都应被自动复活');
  assert.equal(wakeCalls.length, 1, '同一根链多个节点同轮自动复活必须合并为一次控制器唤醒');
  assert.equal(wakeCalls[0].rootRunId, root.runId);
  assert.equal(wakeCalls[0].reason, 'self-heal-revive');

  // 无新复活时不重复唤醒
  const wakeCalls2 = [];
  await sweepDagSelfHeal({ store, directory, now, wake: signal => { wakeCalls2.push(signal); } });
  assert.equal(wakeCalls2.length, 0, '无自动复活时不得误唤醒控制器');

  // createDagStallSweeper 延迟读取 config._dagControllers（兼容 scripts/start.mjs 先建巡检器后挂控制器顺序）
  const root2 = store.createRun({
    project: '/proj-wake-2', planId: 'p-wake-2', planDigest: 'd-wake-2',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('n1')],
  });
  store.updateRun(root2.runId, {
    publish: {
      nodes: {
        n1: { state: 'waiting', slot: null, todo: null, waiting: { selfHeal: true, selfHealDueAtMs: Date.now() - 1000, dueAt: new Date(Date.now() - 1000).toISOString(), role: 'dev' } },
      },
    },
  });
  const sharedConfig = { root: dir };
  const sweeper = createDagStallSweeper({ config: sharedConfig, directory, workerActivity: () => null, log() {} });
  const lateWakes = [];
  sharedConfig._dagControllers = { wake: signal => { lateWakes.push(signal); } };
  await sweeper.tick();
  assert.equal(lateWakes.length, 1, 'createDagStallSweeper 自动复活后必须通过延迟绑定的 _dagControllers 唤醒');
  assert.equal(lateWakes[0].rootRunId, root2.runId);
});
