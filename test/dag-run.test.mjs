// DAG run 状态机核心：创建/授权快照、迁移校验、advance 回执、失败计数、槽位、publish、持久化。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createRunStore, ALLOWED_ACTIONS, DENIED_ACTIONS, MAX_SLOTS, MAX_ATTEMPTS, MAX_RECEIPT_REPAIRS,
  transition, isTerminal, evaluateSlotRelease, snapshotDigest, TERMINAL_STATUSES, ROOT_NODE,
  RECEIPT_DIAG_CATEGORIES, redactDiagText, buildReceiptDiag, effectiveAttempt, receiptRepairCount,
} from '../src/dag-run.mjs';

const setup = () => createRunStore({ directory: mkdtempSync(path.join(tmpdir(), 'dag-run-')) });

// 历史 blocked_unknown run 注入：回执韧性改造后状态机不再产生该终态，但复活/归档口径必须继续覆盖旧 run。
const forceBlockedUnknown = (store, runId) => {
  const file = path.join(store.directory, `${runId}.json`);
  const run = JSON.parse(readFileSync(file, 'utf8'));
  run.status = 'blocked_unknown';
  run.expectedAdvanceId = null;
  writeFileSync(file, JSON.stringify(run, null, 2) + '\n');
};

const ALL_ACTIONS = [...ALLOWED_ACTIONS];
const baseInput = over => ({
  project: 'demo-project',
  planId: 'plan-1',
  planDigest: 'sha256:plandigest',
  confirmedActionIds: ALL_ACTIONS,
  confirm: true,
  nodeId: 'node-a',
  role: 'dev',
  ...over,
});

test('createRun 生成授权快照（含 planDigest 摘要），confirm 缺失或非 true 拒绝', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  assert.equal(run.status, 'queued');
  assert.equal(run.generation, 1);
  assert.equal(run.attempt, 1);
  const snap = run.authorizationSnapshot;
  assert.deepEqual(snap.allowedActions, [...ALL_ACTIONS].sort());
  assert.equal(snap.planDigest, 'sha256:plandigest');
  assert.equal(snap.mergeStrategy, 'squash');
  assert.match(snap.digest, /^[a-f0-9]{64}$/);
  assert.throws(() => store.createRun(baseInput({ confirm: false })), /confirm/);
  assert.throws(() => store.createRun(baseInput({ confirm: 'yes' })), /confirm/);
  const other = setup();
  assert.notEqual(snapshotDigest(other.createRun(baseInput({ planDigest: 'sha256:other' })).authorizationSnapshot), snap.digest, 'planDigest 变化必须改变快照摘要');
  const third = setup();
  assert.equal(snapshotDigest(third.createRun(baseInput()).authorizationSnapshot), snap.digest, '相同授权内容摘要必须稳定');
});

test('createRun 白名单：deploy/release/凭据/对外通信出现即整体拒绝，未知动作同样拒绝', () => {
  const store = setup();
  for (const bad of ['deploy', 'release', 'production-write', 'credentials', 'external-communication', 'rm-rf']) {
    assert.throws(() => store.createRun(baseInput({ confirmedActionIds: ['worktree', bad] })), new RegExp(bad), `应拒绝 ${bad}`);
  }
  assert.throws(() => store.createRun(baseInput({ confirmedActionIds: [] })), /动作/);
});

test('createRun 同项目已有活跃 run 返回 409 语义错误（code=CONFLICT），查重键为纯 project 级', () => {
  const store = setup();
  const first = store.createRun(baseInput());
  // 相同 planId：拒绝
  let conflict = null;
  try { store.createRun(baseInput({ nodeId: 'node-b' })); } catch (error) { conflict = error; }
  assert.ok(conflict, '同项目活跃 run 必须拒绝创建');
  assert.equal(conflict.code, 'CONFLICT');
  // 不同 planId：同样拒绝（每项目最多一个活跃 DAG，查重不看 planId）
  let crossPlan = null;
  try { store.createRun(baseInput({ nodeId: 'node-c', planId: 'plan-2' })); } catch (error) { crossPlan = error; }
  assert.ok(crossPlan, '同项目不同 planId 的第二个活跃 run 必须拒绝');
  assert.equal(crossPlan.code, 'CONFLICT');
  // 其他项目不受影响
  assert.equal(store.createRun(baseInput({ project: 'demo-2' })).status, 'queued');
  store.cancel(first.runId, { reason: 'user-request' });
  const second = store.createRun(baseInput({ nodeId: 'node-b' }));
  assert.equal(second.status, 'queued');
});

test('createRun 查重按归一后的 project：\' demo \' 与 \'demo\' 视为同项目冲突', () => {
  const store = setup();
  const first = store.createRun(baseInput({ project: 'demo' }));
  assert.equal(first.project, 'demo');
  let conflict = null;
  try { store.createRun(baseInput({ project: '  demo ', planId: 'plan-2' })); } catch (error) { conflict = error; }
  assert.ok(conflict, '带空白的同项目名不得绕过活跃查重');
  assert.equal(conflict.code, 'CONFLICT');
});

test('状态机：queued→claimed→done 合法，非法迁移报错不静默纠正', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  const claimed = transition(run, 'claimed');
  assert.equal(claimed.status, 'claimed');
  assert.equal(transition(claimed, 'done').status, 'done');
  assert.throws(() => transition(claimed, 'queued'), /迁移/);
  assert.throws(() => transition({ ...run, status: 'done' }, 'claimed'), /迁移/);
  assert.equal(isTerminal('done'), true);
  assert.equal(isTerminal('unknown'), false);
  assert.deepEqual([...TERMINAL_STATUSES].sort(), ['abandoned', 'blocked_unknown', 'cancelled', 'done']);
});

test('状态机：unknown 不可取消；queued/claimed 可取消；unknown→abandoned 合法', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  store.markUnknown(run.runId);
  assert.throws(() => store.cancel(run.runId, { reason: 'user-request' }), /迁移|unknown/);
  assert.equal(transition(store.getRun(run.runId), 'abandoned').status, 'abandoned');
  const other = store.createRun(baseInput({ nodeId: 'node-b', project: 'demo-2' }));
  store.claim(other.runId, { slot: 1 });
  store.cancel(other.runId, { reason: 'user-request' });
  assert.equal(store.getRun(other.runId).status, 'cancelled');
});

// project 级 409 后，同项目多活跃 run 只能来自同一 DAG 内的 attempt 链（quarantine/换打法重派）。
const fillSlots = (store, project) => {
  const ids = [store.createRun(baseInput({ project })).runId];
  while (ids.length < MAX_SLOTS) {
    const prev = store.getRun(ids[ids.length - 1]);
    const needApproach = prev.attempt >= MAX_ATTEMPTS;
    ids.push(store.createAttempt(prev.runId, needApproach ? { reason: 'change-approach' } : {}).runId);
  }
  return ids;
};

test('claim 校验槽位 1-5 且互斥，第 6 路占用被拒绝', () => {
  const store = setup();
  const ids = fillSlots(store, 'p');
  for (let i = 0; i < MAX_SLOTS; i++) store.claim(ids[i], { slot: i + 1 });
  const sixth = store.createAttempt(ids[MAX_SLOTS - 1], { reason: 'change-approach' });
  assert.throws(() => store.claim(sixth.runId, { slot: 1 }), /槽位|占用/);
  assert.throws(() => store.claim(ids[0], { slot: 6 }), /1-5/);
  assert.equal(store.slotUsage('p'), MAX_SLOTS);
  // 终态释放槽位
  store.cancel(sixth.runId, { reason: 'user-request' });
  store.claim(ids[0], { slot: 1 }); // 幂等重复 claim 同一槽位
});

const validReceipt = run => ({
  advanceId: run.expectedAdvanceId,
  runId: run.runId,
  nodeId: run.nodeId,
  role: run.role,
  generation: run.generation,
  attempt: run.attempt,
  outcome: 'done',
  detail: { branch: 'feat/x', commit: 'abc', tests: 'pass', prUrl: 'https://example/pr/1', evidenceRef: 'ev/1' },
});

test('advance：回执必须逐字一致，合法回执迁移 done', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 2 });
  const claimed = store.getRun(run.runId);
  assert.match(claimed.expectedAdvanceId, new RegExp(`^${claimed.runId}:${claimed.nodeId}:${claimed.role}:1:1`));
  const result = store.advance(run.runId, validReceipt(claimed));
  assert.equal(result.verdict, 'apply');
  assert.equal(store.getRun(run.runId).status, 'done');
});

test('advance：id 不符/类型错误计一次失败；done 后的无合法 advance 回执也计失败', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const forged = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), advanceId: 'forged-id' });
  assert.equal(forged.verdict, 'invalid');
  assert.equal(store.getRun(run.runId).failures, 1);
  const typeError = store.advance(run.runId, 'not-an-object');
  assert.equal(typeError.verdict, 'invalid');
  assert.equal(typeError.failureCounted, true);
  assert.equal(store.getRun(run.runId).failures, 2);
  store.advance(run.runId, validReceipt(store.getRun(run.runId)));
  assert.equal(store.getRun(run.runId).status, 'done');
  const late = store.advance(run.runId, validReceipt(store.getRun(run.runId)));
  assert.equal(late.verdict, 'invalid');
  assert.equal(store.getRun(run.runId).failures, 3, 'done 后无合法 advance 回须计一次失败');
});

test('advance：重复回执幂等，返回相同结果且不重复计数', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const receipt = validReceipt(store.getRun(run.runId));
  const first = store.advance(run.runId, receipt);
  const replay = store.advance(run.runId, receipt);
  assert.equal(replay.verdict, 'duplicate');
  assert.deepEqual(replay.result, first.result);
  assert.equal(store.getRun(run.runId).failures, 0);
  assert.equal(store.getRun(run.runId).status, 'done');
});

test('advance：畸形 detail 保留 outcome 结论、坏字段丢弃留痕（2026-11-22 回执韧性：不再进 blocked_unknown）', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const bad = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), detail: { good: 'kept', bad: { nested: 'object' }, n: 2 } });
  assert.equal(bad.verdict, 'apply');
  assert.equal(store.getRun(run.runId).status, 'done');
  assert.equal(store.getRun(run.runId).outcome, 'done', 'validReceipt 默认 outcome done，detail 畸形不影响结论');
  assert.equal(store.getRun(run.runId).failures, 0);
  assert.deepEqual(store.getRun(run.runId).appliedAdvance.result.detail, { good: 'kept', n: 2, malformedDetail: true });
});

test('advance：无法识别的 outcome 按失败尝试收敛（落 done/failed 走既有重派阶梯），不再产生 blocked_unknown 终态', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const bad = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'weird-outcome' });
  assert.equal(bad.verdict, 'apply');
  assert.equal(store.getRun(run.runId).status, 'done');
  assert.equal(store.getRun(run.runId).outcome, 'failed');
  assert.equal(store.getRun(run.runId).failures, 1);
  assert.equal(store.getRun(run.runId).appliedAdvance.result.detail.malformedOutcome, 'weird-outcome');
});

test('advance：平台别名 outcome 归一为契约词（changes_requested→rework，分级 detail 原样保留）', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const verdict = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'changes_requested', detail: { p0: 0, p1: 0, p2: 1, p3: 0, head: 'abc123', tests: 'ok' } });
  assert.equal(verdict.verdict, 'apply');
  assert.equal(store.getRun(run.runId).status, 'done');
  assert.equal(store.getRun(run.runId).outcome, 'rework');
  assert.equal(store.getRun(run.runId).failures, 1, 'rework 计一次失败');
  assert.equal(store.getRun(run.runId).appliedAdvance.result.detail.p2, 1, '审阅分级 detail 原样保留');
});

test('advance：outcome 大小写/连字符/下划线/空格变体归一（DONE→done，request changes→rework）', () => {
  const store = setup();
  const upper = store.createRun(baseInput());
  store.claim(upper.runId, { slot: 1 });
  store.advance(upper.runId, { ...validReceipt(store.getRun(upper.runId)), outcome: 'DONE' });
  assert.equal(store.getRun(upper.runId).outcome, 'done');
  const store2 = setup();
  const r = store2.createRun(baseInput());
  store2.claim(r.runId, { slot: 1 });
  store2.advance(r.runId, { ...validReceipt(store2.getRun(r.runId)), outcome: 'request changes' });
  assert.equal(store2.getRun(r.runId).outcome, 'rework');
});

test('失败计数：cancelled 计一次失败，attempts-exhausted 取消不重复计数', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'rework', detail: { note: 'rework' } });
  assert.equal(store.getRun(run.runId).failures, 1, 'rework 计一次失败');
  const exhausted = store.createRun(baseInput({ nodeId: 'n2', project: 'p2' }));
  store.cancel(exhausted.runId, { reason: 'attempts-exhausted' });
  assert.equal(store.getRun(exhausted.runId).failures, 0, 'attempts-exhausted 取消不得重复计数');
  const plain = store.createRun(baseInput({ nodeId: 'n3', project: 'p3' }));
  store.cancel(plain.runId, { reason: 'user-request' });
  assert.equal(store.getRun(plain.runId).failures, 1);
});

test('换打法：新 generation/attempt 的 run 创建后旧 run 晚到 advance 因 attempt 不符作废且不计失败', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'rework', detail: {} });
  const next = store.createAttempt(run.runId, { reason: 'retry' });
  assert.equal(next.attempt, 2);
  assert.equal(next.generation, 1);
  const stale = store.advance(run.runId, validReceipt(store.getRun(run.runId)));
  assert.equal(stale.verdict, 'stale');
  assert.equal(store.getRun(next.runId).failures, 0, '旧 run 晚到回执不得给新 attempt 计失败');
  // 契约（R10）：同一任务累计满 3 次才必须换打法；第 2→3 次仍可同打法重派。
  const third = store.createAttempt(next.runId, { reason: 'same-approach' });
  assert.equal(third.attempt, 3);
  assert.throws(() => store.createAttempt(third.runId, { reason: 'same-approach' }), /换打法/);
  const gen2 = store.createAttempt(third.runId, { reason: 'change-approach' });
  assert.equal(gen2.generation, 2);
  assert.equal(gen2.attempt, 1);
  const crossGen = store.advance(run.runId, { ...validReceipt(store.getRun(gen2.runId)), advanceId: store.getRun(gen2.runId).expectedAdvanceId || 'x' });
  assert.notEqual(crossGen.verdict, 'apply', '跨 generation 复用 id 不得生效');
});

test('槽位：unknown 超 15 分钟可隔离，隔离槽位仍占 5 路名额直到终态', () => {
  const store = setup();
  const runs = fillSlots(store, 'p');
  for (let i = 0; i < MAX_SLOTS; i++) store.claim(runs[i], { slot: i + 1 });
  const now = Date.now();
  store.markUnknown(runs[0], { at: now - 16 * 60 * 1000 });
  store.quarantineSlot(runs[0]);
  assert.equal(store.getRun(runs[0]).quarantine, true);
  assert.equal(store.slotUsage('p'), MAX_SLOTS, 'quarantine 槽位仍占名额');
  const extra = store.createAttempt(runs[MAX_SLOTS - 1], { reason: 'change-approach' });
  assert.throws(() => store.claim(extra.runId, { slot: 1 }), /占用/);
});

test('slot-release 判定：queued/在线 claimed 拒绝；未满 24 小时拒绝；证据缺失 fail closed；超 24h+进程组核实才允许', () => {
  const store = setup();
  const now = Date.now();
  const queued = store.createRun(baseInput({ nodeId: 'q', project: 'rel-a', planId: 'plan-q' }));
  assert.equal(evaluateSlotRelease(store.getRun(queued.runId), { processGroupVerified: true }).allowed, false);

  const claimed = store.createRun(baseInput({ nodeId: 'c', project: 'rel-b', planId: 'plan-c' }));
  store.claim(claimed.runId, { slot: 1 });
  const online = evaluateSlotRelease(store.getRun(claimed.runId), { workerOnline: true, offlineSince: now - 25 * 3600 * 1000, processGroupVerified: true });
  assert.equal(online.allowed, false, '在线 claimed 一律拒绝');

  const unknownRun = store.createRun(baseInput({ nodeId: 'u', project: 'rel-c', planId: 'plan-u' }));
  store.claim(unknownRun.runId, { slot: 2 });
  store.markUnknown(unknownRun.runId, { at: now - 23 * 3600 * 1000 });
  const tooSoon = evaluateSlotRelease(store.getRun(unknownRun.runId), { processGroupVerified: true, now });
  assert.equal(tooSoon.allowed, false, '未满 24 小时拒绝');

  // unknownSince 只在首次进入 unknown 时记录（重复 markUnknown 不刷新），25h 场景用独立 run。
  const longUnknown = store.createRun(baseInput({ nodeId: 'lu', project: 'rel-e', planId: 'plan-lu' }));
  store.claim(longUnknown.runId, { slot: 4 });
  store.markUnknown(longUnknown.runId, { at: now - 25 * 3600 * 1000 });
  assert.equal(evaluateSlotRelease(store.getRun(longUnknown.runId), { now }).allowed, false, '进程组核实依据缺失 fail closed');
  const ok = evaluateSlotRelease(store.getRun(longUnknown.runId), { processGroupVerified: true, now });
  assert.equal(ok.allowed, true);

  const offlineClaimed = store.createRun(baseInput({ nodeId: 'oc', project: 'rel-d', planId: 'plan-oc' }));
  store.claim(offlineClaimed.runId, { slot: 3 });
  const deniedEvidence = evaluateSlotRelease(store.getRun(offlineClaimed.runId), { workerOnline: false, now });
  assert.equal(deniedEvidence.allowed, false, 'claimed 离线但 offlineSince 证据缺失 fail closed');
  const allowedOffline = evaluateSlotRelease(store.getRun(offlineClaimed.runId), {
    workerOnline: false, offlineSince: now - 26 * 3600 * 1000, processGroupVerified: true, now,
  });
  assert.equal(allowedOffline.allowed, true, 'claimed 且 worker 离线超 24h 且有核实依据允许');

  store.releaseSlot(longUnknown.runId, { processGroupVerified: true, now });
  assert.equal(store.getRun(longUnknown.runId).status, 'abandoned');
  assert.equal(store.slotUsage('rel-e'), 0, 'abandoned 后槽位释放');
  assert.equal(store.slotUsage('rel-d'), 1, '仍占用的槽位继续计数');
  const late = store.advance(longUnknown.runId, { runId: longUnknown.runId, advanceId: 'whatever' });
  assert.notEqual(late.verdict, 'apply', 'abandoned 后晚到回执一律作废');
});

test('publish 只能关闭 run.json 登记且同 runId/nodeId 的 PR，外链 PR 一律拒绝', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.registerPr(run.runId, 'node-a', 'https://github.com/o/r/pull/1');
  const closed = store.publishClosePr(run.runId, 'node-a', 'https://github.com/o/r/pull/1', { supersededBy: 'https://github.com/o/r/pull/2' });
  assert.equal(closed.state, 'closed');
  assert.match(closed.closedNote, /superseded-by .*pull\/2/);
  assert.throws(() => store.publishClosePr(run.runId, 'node-a', 'https://github.com/o/r/pull/999'), /登记/);
  assert.throws(() => store.publishClosePr(run.runId, 'node-b', 'https://github.com/o/r/pull/1'), /登记/);
  const replay = store.publishClosePr(run.runId, 'node-a', 'https://github.com/o/r/pull/1', { supersededBy: 'x' });
  assert.equal(replay.closedNote, closed.closedNote, '重复关闭幂等');
});

test('publish 关闭 PR 需要快照授权 close-superseded-pr 动作', () => {
  const store = setup();
  const run = store.createRun(baseInput({ confirmedActionIds: ['worktree', 'run-tests'] }));
  store.registerPr(run.runId, 'node-a', 'https://github.com/o/r/pull/1');
  assert.throws(() => store.publishClosePr(run.runId, 'node-a', 'https://github.com/o/r/pull/1'), /授权/);
});

test('run.json 原子落盘：注入目录、可重读、无临时残留、损坏文件报 blocked 语义错误', async () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-run-persist-'));
  const store = createRunStore({ directory });
  const run = store.createRun(baseInput());
  const file = path.join(directory, `${run.runId}.json`);
  assert.equal(existsSync(file), true);
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(parsed.runId, run.runId);
  assert.equal(readdirSync(directory).filter(name => name.endsWith('.tmp')).length, 0, '原子写不得残留 tmp');
  const reloaded = createRunStore({ directory }).getRun(run.runId);
  assert.equal(reloaded.status, 'queued');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(path.join(directory, 'dag-corrupt.json'), '{broken');
  let corrupt = null;
  try { createRunStore({ directory }).getRun('dag-corrupt'); } catch (error) { corrupt = error; }
  assert.ok(corrupt, '损坏状态文件必须报错');
  assert.match(corrupt.message, /损坏|blocked/);
  assert.equal(corrupt.code, 'CORRUPT_STATE');
});

// ---- PR #44 返工回归（reviewer P1-1 / P2-1 / P2-3 / P3）----
import { writeFileSync as fsWrite } from 'node:fs';
import { canClosePr, buildAuthorizationSnapshot, buildGrantRecord, canExecuteAction, grantDiagnostic, reconcileGrant, snapshotDigest as sd, GRANT_SCHEMA, HIGH_RISK_ACTIONS, HIGH_RISK_ACTION_INFO } from '../src/dag-run.mjs';

test('P1-1 授权快照被篡改（allowedActions 加项）后 digest 校验失败，publish 与读取 fail closed', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-run-tamper-'));
  const store = createRunStore({ directory });
  const run = store.createRun(baseInput({ confirmedActionIds: ['worktree', 'run-tests'] }));
  store.registerPr(run.runId, 'node-a', 'https://github.com/o/r/pull/1');
  const file = path.join(directory, `${run.runId}.json`);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.authorizationSnapshot.allowedActions.push('close-superseded-pr');
  fsWrite(file, JSON.stringify(raw));
  assert.equal(canClosePr(raw, 'node-a', 'https://github.com/o/r/pull/1').ok, false, '纯判定也必须拒绝被篡改快照');
  assert.throws(() => store.publishClosePr(run.runId, 'node-a', 'https://github.com/o/r/pull/1'), error => ['CORRUPT_STATE', 'PR_ACTION_NOT_AUTHORIZED'].includes(error.code));
  assert.throws(() => store.getRun(run.runId), error => error.code === 'CORRUPT_STATE');
});

test('P3-2 快照输入与 run 字段同口径归一（带空白 project/planDigest 不致 digest 失配）', () => {
  const store = setup();
  const run = store.createRun(baseInput({ project: '  demo-project ', planDigest: ' sha256:plandigest\n' }));
  assert.equal(run.authorizationSnapshot.project, 'demo-project');
  assert.equal(run.authorizationSnapshot.planDigest, 'sha256:plandigest');
  assert.equal(run.authorizationSnapshot.digest, snapshotDigest(run.authorizationSnapshot));
  assert.equal(store.getRun(run.runId).project, run.authorizationSnapshot.project);
  assert.equal(buildAuthorizationSnapshot({ project: ' x ', planDigest: ' d ', confirmedActionIds: ['worktree'] }).project, 'x');
});

test('P2-1 换打法按契约：第 2 次失败仍可同打法重派，满 3 次才要求 change-approach', () => {
  const store = setup();
  const r1 = store.createRun(baseInput());
  const r2 = store.createAttempt(r1.runId);
  assert.equal(r2.attempt, 2);
  const r3 = store.createAttempt(r2.runId);
  assert.equal(r3.attempt, 3);
  assert.throws(() => store.createAttempt(r3.runId), error => error.code === 'CHANGE_APPROACH_REQUIRED' && /3/.test(error.message));
  assert.equal(store.createAttempt(r3.runId, { reason: 'change-approach' }).generation, 2);
});

test('P2-3 listRuns 遇损坏 run 文件 fail closed：不得静默忽略而放行第二个 DAG/第 6 路', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-run-corrupt-list-'));
  const store = createRunStore({ directory });
  store.createRun(baseInput());
  fsWrite(path.join(directory, 'dagrun-broken.json'), '{broken');
  assert.throws(() => store.listRuns(), error => error.code === 'CORRUPT_STATE');
  assert.throws(() => store.createRun(baseInput({ project: 'demo-project', planId: 'plan-2' })), error => error.code === 'CORRUPT_STATE');
  assert.throws(() => store.slotUsage('demo-project'), error => error.code === 'CORRUPT_STATE');
});

test('readRuns observes external changes and protects cached data from callers', async () => {
  const store = setup();
  const run = store.createRun(baseInput());
  const file = path.join(store.directory, `${run.runId}.json`);
  const [first] = await store.readRuns();
  first.status = 'failed';
  assert.equal((await store.readRuns())[0].status, 'queued');

  const other = createRunStore({ directory: store.directory });
  other.claim(run.runId, { slot: 1 });
  assert.equal((await store.readRuns())[0].status, 'claimed');
  writeFileSync(file, '{broken');
  await assert.rejects(store.readRuns(), { code: 'CORRUPT_STATE' });
});

test('P3 createAttempt 前置状态守卫：用户取消的 run 不得再派生 attempt；attempts-exhausted 取消仍可换打法', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.cancel(run.runId, { reason: 'user-request' });
  assert.throws(() => store.createAttempt(run.runId), error => error.code === 'RUN_CANCELLED');
  const other = setup();
  const r1 = other.createRun(baseInput());
  const r2 = other.createAttempt(r1.runId); const r3 = other.createAttempt(r2.runId);
  other.cancel(r3.runId, { reason: 'attempts-exhausted' });
  assert.equal(other.createAttempt(r3.runId, { reason: 'change-approach' }).generation, 2);
});

test('P3 markUnknown 重复调用不刷新 unknownSince（观察期从首次进入起算）', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.markUnknown(run.runId, { at: 1000 });
  const again = store.markUnknown(run.runId, { at: 999999 });
  assert.equal(again.unknownSince, 1000);
});

test('阻塞解除自动恢复（2026-11-16 b7 教训入契约）：blocked_unknown 经 createAttempt 复活', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  forceBlockedUnknown(store, run.runId);
  assert.equal(store.getRun(run.runId).status, 'blocked_unknown');

  // 复活必须注明原因：blocked-resolved（阻塞证据已消失）或 change-approach（换打法）。
  assert.throws(() => store.createAttempt(run.runId), error => error.code === 'REVIVE_REASON_REQUIRED');
  assert.throws(() => store.createAttempt(run.runId, { reason: 'retry' }), error => error.code === 'REVIVE_REASON_REQUIRED', 'blocked_unknown 不是普通重派，retry 不构成复活依据');

  // blocked-resolved 复活：同 generation、attempt+1（复活计一次执行尝试）、授权快照逐字继承、留痕。
  const revived = store.createAttempt(run.runId, { reason: 'blocked-resolved' });
  assert.equal(revived.status, 'queued');
  assert.equal(revived.generation, 1);
  assert.equal(revived.attempt, 2);
  assert.equal(revived.revivedFrom, run.runId);
  assert.equal(revived.reviveReason, 'blocked-resolved');
  assert.deepEqual(revived.authorizationSnapshot, store.getRun(run.runId).authorizationSnapshot, '复活不得变更授权快照，借复活换授权即拒');

  // 复活后的旧 run 保持终态：晚到回执作废、不重复计数（evaluateAdvance terminal-run 口径）。
  const late = store.advance(run.runId, validReceipt(store.getRun(run.runId)));
  assert.equal(late.verdict, 'stale');
  assert.equal(store.getRun(revived.runId).failures, 0, '旧 run 晚到回执不得给复活 run 计失败');
});

test('终态复活白名单：blocked_unknown 满 3 次必须 change-approach；done/abandoned 永不复活', () => {
  const store = setup();
  const r1 = store.createRun(baseInput());
  forceBlockedUnknown(store, r1.runId);
  const r2 = store.createAttempt(r1.runId, { reason: 'blocked-resolved' });
  forceBlockedUnknown(store, r2.runId);
  const r3 = store.createAttempt(r2.runId, { reason: 'blocked-resolved' });
  assert.equal(r3.attempt, 3);
  assert.throws(() => store.createAttempt(r3.runId, { reason: 'blocked-resolved' }), error => error.code === 'CHANGE_APPROACH_REQUIRED', '复活计入执行尝试，满 3 次必须换打法，防无限复活循环');
  assert.equal(store.createAttempt(r3.runId, { reason: 'change-approach' }).generation, 2);

  // done 的语义是「本轮回合结束」（rework 回执同样落 done 并由调度方重派），允许无原因重派，不属复活。
  const doneStore = setup();
  const doneRun = doneStore.createRun(baseInput());
  doneStore.claim(doneRun.runId, { slot: 1 });
  doneStore.advance(doneRun.runId, validReceipt(doneStore.getRun(doneRun.runId)));
  assert.equal(doneStore.getRun(doneRun.runId).status, 'done');
  assert.equal(doneStore.createAttempt(doneRun.runId).attempt, 2, 'done（含 rework 落 done）维持既有重派口径');
});

// ---- #67 execution-grants：轻量执行授权记录、可选高风险动作、可重建 ----

const HIGH_RISK = ['deploy', 'release', 'production-write', 'credentials', 'external-communication'];

test('授权记录 schema2：标准动作自动继承、高风险动作默认关闭，digest 覆盖 actionIds', () => {
  const grant = buildGrantRecord({ project: ' demo ', planDigest: ' d ', confirmedActionIds: ['worktree', 'run-tests'] });
  assert.equal(grant.schema, 2);
  assert.equal(grant.project, 'demo');
  assert.equal(grant.planDigest, 'd');
  assert.deepEqual(grant.standardActions, ['run-tests', 'worktree']);
  assert.deepEqual(grant.optionalGrants, []);
  assert.deepEqual(grant.allowedActions, ['run-tests', 'worktree']);
  assert.equal(grant.revision, 1);
  assert.match(grant.digest, /^[a-f0-9]{64}$/);
  assert.equal(sd(grant), grant.digest, 'digest 必须覆盖授权记录字段且稳定');

  // 高风险动作默认关闭：未进入 allowedActions，执行层拒绝
  assert.equal(canExecuteAction(grant, 'deploy').ok, false);
  assert.equal(canExecuteAction(grant, 'deploy').reason, 'HIGH_RISK_NOT_SELECTED');
  // 摘要变化必须改变 digest（动作范围扩大形成新修订的数据基础）
  const wider = buildGrantRecord({ project: 'demo', planDigest: 'd', confirmedActionIds: ['worktree', 'run-tests', 'create-pr'] });
  assert.notEqual(wider.digest, grant.digest);
});

test('可选高风险动作：显式勾选且计划包含才生效，每项带产品语言收益/代价', () => {
  const grant = buildGrantRecord({
    project: 'demo', planDigest: 'd',
    confirmedActionIds: [...ALLOWED_ACTIONS],
    selectedOptionalActions: ['deploy'],
    planOptionalActions: ['deploy', 'release'],
  });
  assert.deepEqual(grant.optionalGrants, ['deploy']);
  assert.ok(grant.allowedActions.includes('deploy'), '勾选且计划包含的高风险动作进入 allowedActions');
  assert.ok(!grant.allowedActions.includes('release'), '未勾选的高风险动作不进入');
  const decision = canExecuteAction(grant, 'deploy');
  assert.equal(decision.ok, true);
  assert.ok(decision.benefit && decision.cost, '每项高风险动作必须带产品语言收益与代价');
  const labels = HIGH_RISK_ACTION_INFO;
  assert.match(labels.deploy.benefit, /\S/);
  assert.match(labels.deploy.cost, /\S/);
});

test('可选高风险动作白名单：选择未列入计划或不在目录的动作整体拒绝', () => {
  assert.throws(() => buildGrantRecord({ project: 'p', planDigest: 'd', confirmedActionIds: ['worktree'], selectedOptionalActions: ['deploy'], planOptionalActions: [] }), /计划/);
  assert.throws(() => buildGrantRecord({ project: 'p', planDigest: 'd', confirmedActionIds: ['worktree'], selectedOptionalActions: ['rm-rf'], planOptionalActions: ['rm-rf'] }), /高风险目录/);
});

test('createRun 生成 schema2 授权记录，默认无高风险动作；摘要稳定', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  assert.equal(run.authorizationSnapshot.schema, 2);
  assert.deepEqual(run.authorizationSnapshot.optionalGrants, []);
  assert.deepEqual(run.authorizationSnapshot.allowedActions, [...ALL_ACTIONS].sort());
  assert.equal(run.authorizationSnapshot.digest, sd(run.authorizationSnapshot));
});

test('授权记录继承：换打法/new attempt 逐字继承不重新授权，范围扩大才升 revision', () => {
  const store = setup();
  const root = store.createRun(baseInput({ project: 'p', planDigest: 'd', selectedOptionalActions: ['deploy'], planOptionalActions: ['deploy'] }));
  const grant = root.authorizationSnapshot;
  assert.equal(grant.schema, 2);
  assert.deepEqual(grant.optionalGrants, ['deploy']);
  assert.ok(grant.allowedActions.includes('deploy'));
  const next = store.createAttempt(root.runId, { reason: 'change-approach' });
  assert.deepEqual(next.authorizationSnapshot, grant, '换打法不重新授权、不升 revision');
  // 未扩大范围：不形成新修订
  const same = reconcileGrant(grant, { confirmedActionIds: [...ALLOWED_ACTIONS], selectedOptionalActions: ['deploy'], planOptionalActions: ['deploy'] });
  assert.equal(same.changed, false);
  // 扩大动作范围：revision+1
  const wider = reconcileGrant(grant, { confirmedActionIds: [...ALLOWED_ACTIONS], selectedOptionalActions: ['deploy', 'release'], planOptionalActions: ['deploy', 'release'] });
  assert.equal(wider.changed, true);
  assert.equal(wider.grant.revision, grant.revision + 1);
  assert.ok(wider.grant.allowedActions.includes('release'));
});

test('摘要不一致给可诊断错误并可重建，不永久砖化；无结构则不可重建', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-grant-rebuild-'));
  const store = createRunStore({ directory });
  const run = store.createRun(baseInput());
  const file = path.join(directory, `${run.runId}.json`);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.authorizationSnapshot.allowedActions.push('deploy'); // 篡改：签名不再匹配
  fsWrite(file, JSON.stringify(raw));
  const diag = grantDiagnostic(raw.authorizationSnapshot);
  assert.equal(diag.intact, false);
  const before = (() => { try { store.getRun(run.runId); return null; } catch (e) { return e; } })();
  assert.ok(before && /授权记录摘要不一致|可重建/.test(before.message), '失败必须是可诊断错误且给出修复入口');
  const rebuilt = store.rebuildGrant(run.runId);
  assert.equal(rebuilt.rebuilt, true);
  assert.deepEqual(rebuilt.authorizationSnapshot.allowedActions, [...ALL_ACTIONS].sort(), '重建剥离越权动作）；');
  assert.equal(store.getRun(run.runId).status, 'queued', '重建后 DAG 不再砖化');
  // 完全无结构的记录不可重建
  const bad = grantDiagnostic({ digest: 'x' });
  assert.equal(bad.repairable, false);
});

test('兼容读取旧快照格式（schema1）：digest 公式原样保留，只读验证不砖化', () => {
  const legacy = { project: '/Volumes/Storage/auto调度', repo: null, mergeStrategy: 'squash',
    planDigest: 'a491da735a05fc71cb976cb4256f7b4e5417b16439364f9e82e7af5d77f7d620',
    allowedActions: ['close-superseded-pr', 'create-pr', 'independent-review', 'push-branch', 'rework-p0-p2', 'run-tests', 'squash-merge', 'worktree'],
    createdAt: '2026-11-17T11:13:41.844Z' };
  legacy.digest = sd(legacy);
  assert.equal(legacy.digest, '7c764cada1d0eb51fd22af8b3eef5dceba4b441f01bf6c000334a1c98ce137a5', 'schema1 digest 必须逐字保持');
  assert.equal(snapshotDigest(legacy), legacy.digest);
  const directory = mkdtempSync(path.join(tmpdir(), 'dag-grant-legacy-'));
  const store = createRunStore({ directory });
  const raw = { schema: 1, runId: 'dagrun-mwklgr10-e4c17e57', project: legacy.project, planId: 'console-hub-native-and-card-routing',
    planDigest: legacy.planDigest, nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1, status: 'queued',
    failures: 0, prs: [], nodes: [], authorizationSnapshot: legacy, createdAt: legacy.createdAt, updatedAt: legacy.createdAt };
  fsWrite(path.join(directory, `${raw.runId}.json`), JSON.stringify(raw));
  assert.equal(store.getRun(raw.runId).status, 'queued', '旧 run 必须只读验证通过，不得砖化');
  assert.equal(canExecuteAction(store.getRun(raw.runId).authorizationSnapshot, 'worktree').ok, true);
  assert.equal(canExecuteAction(store.getRun(raw.runId).authorizationSnapshot, 'deploy').ok, false);
});

test('设计基线快照由根 run 传到节点 run 与新 attempt，且序列化后互不影响', () => {
  const store = setup();
  const designBaseline = { designDigest: 'a'.repeat(64), manifest: { surfaces: [] }, readOnlyPaths: ['docs/design/demo.json'] };
  const root = store.createRun(baseInput({ nodeId: ROOT_NODE, nodes: [{ id: 'ui', contract: { design: { surfaceIds: ['overview'] } } }], designBaseline }));
  designBaseline.manifest.surfaces.push({ id: 'mutated-outside-store' });
  assert.equal(root.designBaseline.manifest.surfaces.length, 0);
  const node = store.createNodeRun(root.runId, { nodeId: 'ui', role: 'dev' });
  assert.deepEqual(node.designBaseline, root.designBaseline);
  const attempt = store.createAttempt(node.runId, { reason: 'retry' });
  assert.deepEqual(attempt.designBaseline, root.designBaseline);
});

test('授权记录摘要覆盖冻结 remote URL', () => {
  const base = { project: 'p', planDigest: 'd', confirmedActionIds: ['worktree', 'run-tests'] };
  const first = buildGrantRecord({ ...base, remoteUrl: 'https://example.invalid/repo.git' });
  const second = buildGrantRecord({ ...base, remoteUrl: 'https://evil.example/repo.git' });
  assert.equal(first.remoteUrl, 'https://example.invalid/repo.git');
  assert.notEqual(first.digest, second.digest);
});

// ── #455：dev 回执 waiting（长时等待/停靠）语义 ──────────────────────────────
test('advance：dev 回执 waiting 合法落 done/waiting，不计失败（窗口未满如实上报，#455）', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  const verdict = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'waiting', detail: { dueAt: '2026-12-15', reason: '14 天采样窗口未满' } });
  assert.equal(verdict.verdict, 'apply');
  assert.equal(verdict.failureCounted, false, 'waiting 不得计失败');
  const saved = store.getRun(run.runId);
  assert.equal(saved.status, 'done');
  assert.equal(saved.outcome, 'waiting');
  assert.equal(saved.failures, 0);
  assert.equal(saved.appliedAdvance.result.detail.dueAt, '2026-12-15');
});

test('advance：历史写法 DEV-BLOCKED / blocked 映射为 waiting（dev 角色，#455 兼容口径）', () => {
  for (const wording of ['DEV-BLOCKED', 'blocked', 'dev_blocked']) {
    const store = setup();
    const run = store.createRun(baseInput());
    store.claim(run.runId, { slot: 1 });
    const verdict = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: wording, detail: { dueAt: '2026-12-15', reason: '窗口未满' } });
    assert.equal(verdict.verdict, 'apply', `${wording} 应被收下`);
    assert.equal(verdict.failureCounted, false, `${wording} 不得计失败`);
    assert.equal(store.getRun(run.runId).outcome, 'waiting', `${wording} 归一为 waiting`);
  }
});

test('advance：review 回执写 waiting 不开放——按无法识别 outcome 收敛（review 契约只有 accepted/rework）', () => {
  const store = setup();
  const run = store.createRun(baseInput({ role: 'review', nodeId: 'node-rv' }));
  store.claim(run.runId, { slot: 1 });
  const verdict = store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'waiting', detail: { dueAt: '2026-12-15' } });
  assert.equal(verdict.verdict, 'apply');
  assert.equal(verdict.failureCounted, true, 'review 的 waiting 按既有 malformed-outcome 口径计一次失败');
  assert.equal(store.getRun(run.runId).outcome, 'failed');
  assert.equal(store.getRun(run.runId).appliedAdvance.result.detail.malformedOutcome, 'waiting');
});

test('createAttempt：waiting 不烧 attempt 预算——同 generation 内 waiting 班从满次判定中扣除（#455）', () => {
  const store = setup();
  const run = store.createRun(baseInput());
  store.claim(run.runId, { slot: 1 });
  // 第 1 班真失败
  store.advance(run.runId, { ...validReceipt(store.getRun(run.runId)), outcome: 'failed', detail: { tests: 'boom' } });
  const att2 = store.createAttempt(run.runId, { reason: 'outcome:failed' });
  store.claim(att2.runId, { slot: 1 });
  // 第 2 班 waiting（不烧预算）
  store.advance(att2.runId, { ...validReceipt(store.getRun(att2.runId)), outcome: 'waiting', detail: { dueAt: '2026-12-15' } });
  const att3 = store.createAttempt(att2.runId, { reason: 'waiting-due' });
  assert.equal(att3.generation, 1);
  assert.equal(att3.attempt, 3, 'attempt 编号照常递增（单调可追溯）');
  store.claim(att3.runId, { slot: 1 });
  // 第 3 班 waiting 后再复活：有效失败只有 1 次，仍不得要求换打法
  store.advance(att3.runId, { ...validReceipt(store.getRun(att3.runId)), outcome: 'waiting', detail: { dueAt: '2026-12-20' } });
  const att4 = store.createAttempt(att3.runId, { reason: 'waiting-due' });
  assert.equal(att4.generation, 1, 'waiting 班不得把节点推向换打法/generation+1');
  store.claim(att4.runId, { slot: 1 });
  // 第 4、5 班真失败：有效失败累计 1+2=3，满 3 必须换打法
  store.advance(att4.runId, { ...validReceipt(store.getRun(att4.runId)), outcome: 'failed', detail: { tests: 'boom' } });
  const att5 = store.createAttempt(att4.runId, { reason: 'outcome:failed' });
  assert.equal(att5.generation, 1, '有效失败 2 次仍可同打法重派');
  store.claim(att5.runId, { slot: 1 });
  store.advance(att5.runId, { ...validReceipt(store.getRun(att5.runId)), outcome: 'failed', detail: { tests: 'boom' } });
  assert.throws(() => store.createAttempt(att5.runId, { reason: 'outcome:failed' }), /换打法|change-approach/, '有效失败满 3 必须换打法');
  const gen2 = store.createAttempt(att5.runId, { reason: 'change-approach' });
  assert.equal(gen2.generation, 2);
  assert.equal(gen2.attempt, 1);
});

// ── #971：回执非阻塞只读诊断（receiptDiag）确定性分类、脱敏与异常静默降级 ──
test('buildReceiptDiag：覆盖全部确定性类别、凭据脱敏 <=200 字与异常静默降级 unknown', () => {
  assert.deepEqual(RECEIPT_DIAG_CATEGORIES, [
    'no-receipt', 'malformed-receipt', 'advance-id-mismatch',
    'id-mismatch', 'attempt-mismatch', 'terminal-run', 'unknown',
  ]);
  const store = setup();
  const base = store.createRun(baseInput());
  const claimed = store.claim(base.runId, { slot: 1 });
  const at = 1_700_000_000_000;

  const noReceipt = buildReceiptDiag({ run: claimed, hubState: 'done', hubRunId: 11, hubRun: 101, receipts: [], at });
  assert.equal(noReceipt.category, 'no-receipt');
  assert.equal(noReceipt.receiptCount, 0);
  assert.equal(noReceipt.hubRunId, 11);
  assert.equal(noReceipt.hubRun, 101);
  assert.equal(noReceipt.hubState, 'done');

  const secretSample = `not json Authorization: Bearer secret-bearer-tok ghp_secretToken123456 https://alice:hunter2@example.test/cb?token=qsec API_KEY=my-env-secret --access-token cli-secret ${'x'.repeat(260)}`;
  const malObj = { malformed: true };
  Object.defineProperties(malObj, {
    rawLength: { value: secretSample.length, enumerable: false },
    sample: { value: redactDiagText(secretSample, 160), enumerable: false },
  });
  const malformed = buildReceiptDiag({ run: claimed, hubState: 'done', hubRunId: 12, hubRun: 102, receipts: [malObj], at });
  assert.equal(malformed.category, 'malformed-receipt');
  assert.equal(malformed.receiptCount, 1);
  assert.ok(malformed.sample.length <= 200);
  assert.ok(malformed.reason.length <= 200);
  for (const leaked of ['secret-bearer-tok', 'ghp_secretToken123456', 'alice', 'qsec', 'my-env-secret', 'cli-secret']) {
    assert.ok(!malformed.sample.includes(leaked), `sample 不得残留凭据 ${leaked}`);
    assert.ok(!malformed.reason.includes(leaked), `reason 不得残留凭据 ${leaked}`);
  }

  const advMismatch = buildReceiptDiag({
    run: claimed, hubState: 'done', hubRunId: 13, hubRun: 103, at,
    receipts: [{ ...validReceipt(claimed), advanceId: 'wrong-advance-id', detail: { tests: 'sk-liveSecret987654321' } }],
  });
  assert.equal(advMismatch.category, 'advance-id-mismatch');
  assert.ok(!advMismatch.sample.includes('sk-liveSecret987654321'));
  assert.ok(advMismatch.sample.length <= 200);

  const idMismatch = buildReceiptDiag({
    run: claimed, hubState: 'done', hubRunId: 14, hubRun: 104, at,
    receipts: [{ ...validReceipt(claimed), nodeId: 'other-node' }],
  });
  assert.equal(idMismatch.category, 'id-mismatch');

  const attMismatchDirect = buildReceiptDiag({
    run: claimed, hubState: 'done', hubRunId: 15, hubRun: 105, at,
    receipts: [{ ...validReceipt(claimed), attempt: 2 }],
  });
  assert.equal(attMismatchDirect.category, 'attempt-mismatch');

  const attMismatchWithOldAdv = buildReceiptDiag({
    run: { ...claimed, attempt: 2, expectedAdvanceId: `${claimed.runId}:${claimed.nodeId}:${claimed.role}:1:2` },
    hubState: 'done', hubRunId: 16, hubRun: 106, at,
    receipts: [{ ...validReceipt(claimed), attempt: 1, advanceId: `${claimed.runId}:${claimed.nodeId}:${claimed.role}:1:1` }],
  });
  assert.equal(attMismatchWithOldAdv.category, 'attempt-mismatch');

  store.cancel(claimed.runId, { reason: 'attempts-exhausted' });
  const cancelledRun = store.getRun(claimed.runId);
  const terminalDiag = buildReceiptDiag({
    run: cancelledRun, hubState: 'done', hubRunId: 17, hubRun: 107, at,
    receipts: [validReceipt(claimed)],
  });
  assert.equal(terminalDiag.category, 'terminal-run');

  const unknownExplicit = buildReceiptDiag({
    run: claimed, hubState: 'done', hubRunId: 18, hubRun: 108, at,
    receipts: [validReceipt(claimed)],
    evaluations: [{ receipt: validReceipt(claimed), decision: { verdict: 'stale', reason: 'unclassified-custom' } }],
  });
  assert.equal(unknownExplicit.category, 'unknown');

  const poisoned = {};
  Object.defineProperty(poisoned, 'receipts', { get() { throw new Error('boom-getter-secret-ghp_123456'); } });
  const degraded = buildReceiptDiag({ run: claimed, hubResult: poisoned, at });
  assert.equal(degraded.category, 'unknown', '诊断自身异常必须静默降级为 unknown');
  assert.ok(!JSON.stringify(degraded).includes('ghp_123456'));
});

test('createAttempt 允许 hub-terminal-slot-release 收口 run 派生后续 attempt，仍拒绝用户或整链取消', () => {
  const store = setup();
  const slotReleased = store.createRun(baseInput());
  store.claim(slotReleased.runId, { slot: 1 });
  store.cancel(slotReleased.runId, { reason: 'hub-terminal-slot-release' });
  const next = store.createAttempt(slotReleased.runId, { reason: 'rework-cycle' });
  assert.equal(next.generation, 1);
  assert.equal(next.attempt, 2);
  assert.equal(next.supersedes, slotReleased.runId);

  for (const reason of ['user-request', 'dag-cancel', undefined]) {
    const blockedStore = setup();
    const run = blockedStore.createRun(baseInput());
    blockedStore.cancel(run.runId, reason ? { reason } : {});
    assert.throws(() => blockedStore.createAttempt(run.runId), error => error.code === 'RUN_CANCELLED');
  }
});

test('#1655 receipt-repair 有界补修：最多 2 次不扣 effectiveAttempt 且列入可恢复取消白名单，超限拒绝无界补修', () => {
  assert.equal(MAX_RECEIPT_REPAIRS, 2);
  const store = setup();
  const root = store.createRun(baseInput({ nodeId: ROOT_NODE }));
  const r1 = store.createNodeRun(root.runId, { nodeId: 'node-a', role: 'dev' });
  store.claim(r1.runId, { slot: 1 });
  // 前 2 次正式失败消耗到 attempt=3（正式第 3 次）
  store.advance(r1.runId, { advanceId: store.getRun(r1.runId).expectedAdvanceId, runId: r1.runId, nodeId: 'node-a', role: 'dev', generation: 1, attempt: 1, outcome: 'failed' });
  const r2 = store.createAttempt(r1.runId, { reason: 'retry' });
  store.claim(r2.runId, { slot: 1 });
  store.advance(r2.runId, { advanceId: store.getRun(r2.runId).expectedAdvanceId, runId: r2.runId, nodeId: 'node-a', role: 'dev', generation: 1, attempt: 2, outcome: 'failed' });
  const r3 = store.createAttempt(r2.runId, { reason: 'retry' });
  store.claim(r3.runId, { slot: 1 });
  assert.equal(effectiveAttempt(store.listRuns(), r3), 3);

  // 第 3 次业务已完成但仅回执坏 → cancel('receipt-repair') 不加 failures、不烧 MAX_ATTEMPTS，允许派生第 1 次补修轮
  const cancelledR3 = store.cancel(r3.runId, { reason: 'receipt-repair' });
  assert.equal(cancelledR3.failures, 0, 'receipt-repair 取消不增加 failures');
  assert.equal(receiptRepairCount(store.listRuns(), cancelledR3), 1);
  assert.equal(effectiveAttempt(store.listRuns(), cancelledR3), 2, '第 1 次 receipt-repair 从 effectiveAttempt 扣除');
  const repair1 = store.createAttempt(r3.runId, { reason: 'receipt-repair' });
  assert.equal(repair1.generation, 1, '补修轮保持同代不触发换打法');
  assert.equal(repair1.attempt, 4);
  assert.equal(repair1.attemptReason, 'receipt-repair');
  store.claim(repair1.runId, { slot: 1 });

  // 第 2 次补修轮
  const cancelledRepair1 = store.cancel(repair1.runId, { reason: 'receipt-repair' });
  assert.equal(receiptRepairCount(store.listRuns(), cancelledRepair1), 2);
  assert.equal(effectiveAttempt(store.listRuns(), cancelledRepair1), 2);
  const repair2 = store.createAttempt(repair1.runId, { reason: 'receipt-repair' });
  assert.equal(repair2.generation, 1);
  assert.equal(repair2.attempt, 5);
  assert.equal(effectiveAttempt(store.listRuns(), repair2), 3, '2 次补修均扣除后本轮仍为第 3 次正式尝试');
  store.claim(repair2.runId, { slot: 1 });

  // 超过 MAX_RECEIPT_REPAIRS=2：继续试图 cancel('receipt-repair') 并派生第 3 次补修轮会被状态机硬拒
  const cancelledRepair2 = store.cancel(repair2.runId, { reason: 'receipt-repair' });
  assert.equal(receiptRepairCount(store.listRuns(), cancelledRepair2), 3);
  assert.equal(effectiveAttempt(store.listRuns(), cancelledRepair2), 3, 'effectiveAttempt 至多扣除 MAX_RECEIPT_REPAIRS=2 次，防止无限续命');
  assert.throws(
    () => store.createAttempt(repair2.runId, { reason: 'receipt-repair' }),
    error => error.code === 'RECEIPT_REPAIR_LIMIT',
  );
  // 超限后必须走 change-approach 换打法进入 gen 2
  const nextGen = store.createAttempt(repair2.runId, { reason: 'change-approach' });
  assert.equal(nextGen.generation, 2);
  assert.equal(nextGen.attempt, 1);
});
