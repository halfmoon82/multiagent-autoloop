// PR #52 返工回归：blocked 复活、无 hubRunId 槽位 fail closed、abandoned review 原 commit 重派、verify 改槽位。
import test from 'node:test';
import assert from 'node:assert/strict';
import { ALLOWED_ACTIONS, ROOT_NODE, MAX_RECEIPT_REPAIRS, effectiveAttempt, isTerminal } from '../src/dag-run.mjs';
import { mkNode, setup } from './dag-fakes.mjs';

async function blockDev(s, id = 'a') {
  await s.ctl.tick(); s.claimAll();
  await s.blockNow(id, 'dev'); // 存量 blocked_unknown 注入（回执韧性后状态机不再产生）
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes[id].state, 'blocked');
}

test('blocked 复活：blocked-resolved 以同节点新 attempt 重派，完成后根 run done 且项目锁释放', async () => {
  const s = setup([mkNode('a')]);
  await blockDev(s);
  assert.throws(() => s.ctl.revive('a', 'whatever'), /reason/);
  assert.equal(s.ctl.snapshot().nodes.a.slot, null);
  s.ctl.revive('a', 'blocked-resolved', { evidence: 'Hub 卡片已消除' });
  await s.ctl.tick();
  const run = s.runOf('a');
  assert.equal(run.attempt, 2); assert.equal(run.attemptReason, 'blocked-resolved');
  assert.equal(run.status, 'claimed'); assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
  assert.equal(s.store.slotUsage('/proj'), 0);
});

test('blocked 复活：change-approach 换模型并留痕；复活前节点仍可取消', async () => {
  const s = setup([mkNode('a'), mkNode('b')]);
  await blockDev(s);
  s.ctl.revive('a', 'change-approach'); await s.ctl.tick();
  assert.equal(s.runOf('a').attemptReason, 'change-approach');
  assert.ok(s.ctl.snapshot().approachChanges.some(c => c.nodeId === 'a'));
  const t = setup([mkNode('a')]);
  await blockDev(t); t.ctl.cancel(); await t.ctl.tick();
  assert.equal(t.store.getRun(t.root.runId).status, 'cancelled');
});

test('blocked 的 review 复活：新槽位从原 commit 重派审阅，不重跑开发', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick(); s.claimAll();
  await s.blockNow('a', 'review'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'blocked');
  s.ctl.revive('a', 'blocked-resolved'); await s.ctl.tick();
  assert.equal(s.runOf('a', 'review').attempt, 2);
  assert.equal(s.hub.dispatched.filter(d => d.run.role === 'dev').length, 1, '没有重跑开发');
  assert.ok(s.rt.events.some(e => e[0] === 'prepare' && e[3] === 'sha-a'), '以原 commit 为基准准备槽位');
});

test('releaseNode：同槽位存在无 hubRunId 的存活 run 时 fail closed，不放槽位', async () => {
  const s = setup([mkNode('a')]);
  s.hub.dispatch = async () => { throw new Error('hub down'); };
  await s.ctl.tick();
  assert.equal(s.runOf('a').status, 'claimed'); assert.ok(!s.runOf('a').hub?.hubRunId);
  assert.equal(await s.ctl.releaseNode('a'), false);
  assert.equal(s.wip.calls.filter(c => c[0] === 'release').length, 0);
  assert.equal(s.store.slotUsage('/proj'), 1);
});

test('abandoned 的 review run 以原 commit 重派审阅（不退回 dev）；abandoned dev 仍重派 dev', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick(); s.claimAll();
  const rv = s.runOf('a', 'review'); s.hub.set(s.hub.last('a', 'review').id, { status: 'unknown' }); await s.ctl.tick();
  s.store.releaseSlot(rv.runId, { now: s.clock.t + 25 * 3600e3, offlineSince: s.clock.t - 1, workerOnline: false, processGroupVerified: true });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');
  assert.equal(s.runOf('a', 'review').attempt, 2);
  assert.equal(s.hub.dispatched.filter(d => d.run.role === 'dev').length, 1);
  assert.equal(s.publisher.calls.filter(c => c[0] === 'commitPr').length, 1);
});

test('verify 改动了槽位状态（slotStateChanged）→ 节点 blocked，不进入审阅', async () => {
  const s = setup([mkNode('a')]);
  s.publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 }, slotStateChanged: true });
  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'blocked');
  assert.ok(!s.hub.last('a', 'review'));
});

test('代码审阅 rework 阻断摘要直达 outcome:rework 重派 dev 与 rework-cycle 复审 review，跨 SHA 仍强制重审且异常静默降级', async () => {
  const s = setup([mkNode('a')]);
  const sha1 = 'a'.repeat(40);
  const sha2 = 'b'.repeat(40);
  const sha3 = 'c'.repeat(40);
  let currentSha = sha1;
  s.publisher.commitPr = async () => ({ prUrl: 'https://x/pr/a', commit: currentSha });

  await s.ctl.tick(); s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  const firstReviewPrompt = s.hub.last('a', 'review').prompt;
  assert.match(firstReviewPrompt, /detail\.tests.*阻断项定位.*复验条件|阻断.*证据.*复验/);

  s.claimAll();
  s.receipt('a', 'review', 'rework', {
    detail: {
      pr: 42, head: sha1, p0: 0, p1: 1, p2: 2, p3: 1,
      tests: 'P1: src/dag-controller.mjs:810 漏注入返工摘要；Bearer leak-token-999；复验：补单测并通过 npm test',
    },
  });
  await s.ctl.tick();

  const savedRework = s.ctl.snapshot().nodes.a.lastCodeRework;
  assert.equal(savedRework.head, sha1);
  assert.equal(savedRework.p1, 1);
  assert.equal(savedRework.p2, 2);
  assert.equal(savedRework.p3, 1);
  assert.ok(!savedRework.summary.includes('leak-token-999'), '返工摘要必须经凭据脱敏');

  const devReworkPrompt = s.hub.last('a', 'dev').prompt;
  assert.equal(s.runOf('a', 'dev').attemptReason, 'outcome:rework');
  assert.match(devReworkPrompt, new RegExp(`上次独立代码审阅返工摘要（受审提交 ${sha1}，P0=0/P1=1/P2=2/P3=1）`));
  assert.match(devReworkPrompt, /src\/dag-controller\.mjs:810 漏注入返工摘要/);
  assert.ok(!devReworkPrompt.includes('leak-token-999'));

  // 修复后产生新提交 sha2 → rework-cycle 复审提示词携带上一轮阻断摘要与受审 head
  currentSha = sha2;
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.runOf('a', 'review').attemptReason, 'rework-cycle');
  const cycleReviewPrompt = s.hub.last('a', 'review').prompt;
  assert.match(cycleReviewPrompt, new RegExp(sha1));
  assert.match(cycleReviewPrompt, new RegExp(sha2));
  assert.match(cycleReviewPrompt, /P0=0\/P1=1\/P2=2\/P3=1/);
  assert.match(cycleReviewPrompt, /src\/dag-controller\.mjs:810 漏注入返工摘要/);

  // 跨 SHA 仍强制重审：审阅回执写错旧 SHA sha1 时不得合并，必须重新审阅当前 sha2
  s.claimAll();
  s.receipt('a', 'review', 'accepted', { detail: { pr: 42, head: sha1, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' } });
  await s.ctl.tick();
  assert.equal(s.publisher.calls.some(c => c[0] === 'merge'), false, '跨 SHA 回执绝不能放行合并');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');

  // 当前 sha2 被真实独立审阅通过后可正常合并
  s.claimAll();
  s.receipt('a', 'review', 'accepted', { detail: { pr: 42, head: sha2, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');

  // 远端变基到 sha3（HEAD_MISMATCH）时同样强制重审；损坏的 lastCodeRework 在 prompt() 中静默降级不阻塞派发
  const r = setup([mkNode('b')]);
  let bSha = sha2;
  r.publisher.commitPr = async () => ({ prUrl: 'https://x/pr/b', commit: bSha });
  let failRebaseOnce = true;
  r.publisher.fetchHead = async () => sha3;
  r.publisher.merge = async a => {
    r.publisher.calls.push(['merge', a.nodeId, a.commit]);
    if (failRebaseOnce) {
      failRebaseOnce = false;
      const err = new Error('head changed'); err.code = 'HEAD_MISMATCH'; err.head = sha3;
      throw err;
    }
    return { mergeCommit: 'm-b' };
  };
  await r.ctl.tick(); r.claimAll(); r.receipt('b', 'dev', 'done'); await r.ctl.tick();
  r.claimAll();
  r.receipt('b', 'review', 'accepted', { detail: { pr: 43, head: sha2, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' } });
  await r.ctl.tick();
  assert.equal(r.ctl.snapshot().nodes.b.state, 'review', '变基后必须在新 SHA 重审');
  await r.ctl.tick();
  r.claimAll();
  r.receipt('b', 'review', 'accepted', { detail: { pr: 43, head: sha3, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' } });
  await r.ctl.tick();
  assert.equal(r.ctl.snapshot().nodes.b.state, 'accepted');

  // 损坏的 lastCodeRework 在重派 prompt() 拼装时必须静默降级（观测 fail-open），绝不阻塞派发
  const f = setup([mkNode('c')]);
  await f.ctl.tick(); f.claimAll(); f.receipt('c', 'dev', 'done'); await f.ctl.tick();
  f.claimAll();
  const rootBefore = f.store.getRun(f.root.runId);
  rootBefore.publish.nodes.c.lastCodeRework = { head: sha1, p1: 1, summary: { badObject: 'secret-not-string' } };
  f.store.updateRun(f.root.runId, { publish: { nodes: rootBefore.publish.nodes } });
  f.receipt('c', 'review', 'rework', { detail: { pr: 44, head: 'sha-c', p1: 1, tests: 'fix null check' } });
  await f.ctl.tick();
  assert.equal(f.runOf('c', 'dev').attempt, 2, '返工重派正常推进不被阻断');
});

test('#766 审阅 rework 触发 gate 时 gatedRole 记为 dev，复活走开发返工（不走审阅）', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  // dev 走完 gen 1 三次失败 → 换打法进 gen 2，再失败两次到 gen 2 attempt 3 后交付进入 review
  for (let i = 0; i < 5; i++) { s.claimAll(); s.receipt('a', 'dev', 'failed'); await s.ctl.tick(); }
  assert.equal(s.runOf('a', 'dev').generation, 2);
  assert.equal(s.runOf('a', 'dev').attempt, 3);
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'review');

  const reviewDispatchesBefore = s.hub.dispatched.filter(d => d.run.role === 'review').length;
  s.claimAll();
  s.receipt('a', 'review', 'rework', { detail: { pr: 99, head: 'sha-a', p0: 0, p1: 1, p2: 0, p3: 0, tests: 'P1: 需补边界校验' } });
  await s.ctl.tick();

  const gated = s.ctl.snapshot().nodes.a;
  assert.equal(gated.state, 'gated');
  assert.equal(gated.gateReason, 'outcome:rework');
  assert.equal(gated.gatedRole, 'dev', '审阅打回触发 gate 时责任角色必须是返工方 dev');
  assert.equal(gated.todo, null);
  assert.equal(gated.slot, null);

  s.ctl.revive('a', 'gated-resolved', { evidence: '已确认返工方案' });
  await s.ctl.tick();
  const revived = s.ctl.snapshot().nodes.a;
  assert.equal(revived.state, 'dev', '复活必须走开发返工而非审阅');
  assert.equal(s.runOf('a', 'dev').generation, 3);
  assert.equal(s.runOf('a', 'dev').attempt, 1);
  assert.equal(s.runOf('a', 'dev').attemptReason, 'change-approach');
  assert.equal(s.hub.dispatched.filter(d => d.run.role === 'review').length, reviewDispatchesBefore, '不得误派审阅');
  assert.match(s.hub.last('a', 'dev').prompt, /需补边界校验/);
});

test('#911 dev 状态支持合理原因 dag.revive：换打法/阻塞已解均可恢复，满次不放宽 MAX_ATTEMPTS', async () => {
  // 1) 运行中 claimed dev 卡住：change-approach 换槽重派，非法原因仍拒绝
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.throws(() => s.ctl.revive('a', 'gated-resolved'), /REVIVE_REASON_REQUIRED|只能是/);
  assert.throws(() => s.ctl.revive('a', 'whatever'), /REVIVE_REASON_REQUIRED|只能是/);

  s.ctl.revive('a', 'change-approach', { evidence: 'worker 失联，换打法重派' });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'dev');
  assert.equal(s.runOf('a', 'dev').attempt, 2);
  assert.equal(s.runOf('a', 'dev').attemptReason, 'change-approach');
  assert.ok(s.ctl.snapshot().approachChanges.some(c => c.nodeId === 'a' && c.role === 'dev'));
  assert.equal(s.ctl.snapshot().nodes.a.lastError, null);

  // 2) dev 终态但仍占槽位且 attempt 未满：blocked-resolved 释放旧槽并干净重派（不报 SLOT_STATE_MISMATCH）
  const t = setup([mkNode('a')]);
  await t.ctl.tick(); t.claimAll();
  const dev1 = t.runOf('a', 'dev');
  t.hub.set(dev1.hub.hubRunId, { status: 'done', receipts: [] });
  t.store.cancel(dev1.runId, { reason: 'attempts-exhausted' });
  t.ctl.revive('a', 'blocked-resolved', { evidence: '环境恢复，重试' });
  await t.ctl.tick();
  assert.equal(t.ctl.snapshot().nodes.a.state, 'dev');
  assert.equal(t.runOf('a', 'dev').attempt, 2);
  assert.equal(t.runOf('a', 'dev').attemptReason, 'blocked-resolved');
  assert.equal(t.ctl.snapshot().nodes.a.lastError, null);

  // 3) dev 已满 3 次时 blocked-resolved 不放宽 MAX_ATTEMPTS（自动 gate 一次）；旧 claimed run 须已取消且释放槽位
  const u = setup([mkNode('a')]);
  await u.ctl.tick();
  for (let i = 0; i < 2; i++) { u.claimAll(); u.receipt('a', 'dev', 'failed'); await u.ctl.tick(); }
  u.claimAll();
  const dev3 = u.runOf('a', 'dev');
  assert.equal(dev3.attempt, 3);
  u.ctl.revive('a', 'blocked-resolved', { evidence: '尝试同打法复活' });
  await u.ctl.tick();
  assert.equal(u.ctl.snapshot().nodes.a.state, 'gated', '满 3 次用 blocked-resolved 必须自动 gate，不放宽 MAX_ATTEMPTS');
  assert.equal(u.ctl.snapshot().nodes.a.gatedRole, 'dev');
  assert.equal(u.ctl.snapshot().nodes.a.todo, null);
  assert.equal(u.ctl.snapshot().nodes.a.slot, null, 'gate 后槽位必须已释放');
  assert.equal(u.store.getRun(dev3.runId).status, 'cancelled', '自动 gate 前旧 claimed run 须已终态取消');
  assert.equal(u.store.slotUsage('/proj'), 0, 'gate 后不得残留占槽');
});

test('#911 返工：claimed dev 复活前先取消旧 run（Hub+store）并释放槽位，链收尾无残留且可新建 DAG', async () => {
  // 1) claimed dev + change-approach：取消旧 run（Hub+store）、释放旧槽、不双跑，链收尾后项目无非终态 run 且新 createRun 不 CONFLICT
  const s = setup([mkNode('a')]);
  await s.ctl.tick(); s.claimAll();
  const dev1 = s.runOf('a', 'dev');
  assert.equal(dev1.status, 'claimed');
  assert.equal(s.store.slotUsage('/proj'), 1);

  s.ctl.revive('a', 'change-approach', { evidence: 'worker 僵死，换打法重派' });
  await s.ctl.tick();

  assert.ok(s.hub.cancelled.includes(dev1.hub.hubRunId), '必须先向 Hub 取消旧 run');
  assert.equal((await s.hub.getRun(dev1.hub.hubRunId)).status, 'cancelled', '旧 Hub run 必须已终态');
  assert.equal(s.store.getRun(dev1.runId).status, 'cancelled', '旧 store run 必须已终态取消');
  assert.ok(s.wip.calls.some(c => c[0] === 'release'), '复活重派前必须释放旧槽位');
  const dev2 = s.runOf('a', 'dev');
  assert.equal(dev2.attempt, 2);
  assert.equal(dev2.status, 'claimed');
  assert.equal(s.store.slotUsage('/proj'), 1, '不能双 worker 同时占槽');

  // 驱动新 attempt 完成并通过审阅，整条链收尾
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); await s.ctl.tick();
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
  assert.equal(s.store.slotUsage('/proj'), 0, '链收尾后不得残留槽位占用');
  assert.deepEqual(
    s.store.listRuns().filter(r => r.project === '/proj' && !isTerminal(r.status)),
    [],
    '链收尾后项目不得有任何非终态 run',
  );
  const nextRoot = s.store.createRun({
    project: '/proj', planId: 'p2', planDigest: 'd2',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('b')],
  });
  assert.equal(nextRoot.status, 'queued', '同项目新建 DAG 不得报 CONFLICT');

  // 2) Hub 取消未确认终态时 fail closed：不取消 store、不双派；下一轮 Hub 确认终态后再重派
  const t = setup([mkNode('a')]);
  await t.ctl.tick(); t.claimAll();
  const tDev1 = t.runOf('a', 'dev');
  const origCancel = t.hub.cancel.bind(t.hub);
  t.hub.cancel = async id => { t.hub.cancelled.push(id); return {}; }; // 模拟 Hub 暂未落终态
  t.ctl.revive('a', 'change-approach', { evidence: '测试 fail closed' });
  await t.ctl.tick();
  assert.equal(t.store.getRun(tDev1.runId).status, 'claimed', 'Hub 未终态前不得取消 store run');
  assert.equal(t.runOf('a', 'dev').runId, tDev1.runId, 'Hub 未终态前不得双派新 attempt');
  assert.equal(t.hub.dispatched.length, 1);
  assert.match(t.ctl.snapshot().nodes.a.lastError || '', /尚未终态/);

  t.hub.cancel = origCancel;
  await t.ctl.tick();
  assert.equal(t.store.getRun(tDev1.runId).status, 'cancelled');
  assert.equal(t.runOf('a', 'dev').attempt, 2);
  assert.equal(t.store.slotUsage('/proj'), 1);

  // 3) 5 槽全满时复活 claimed dev：先取消并释放本节点槽位，再复用空槽重派
  const f = setup(['n1', 'n2', 'n3', 'n4', 'n5'].map(id => mkNode(id)));
  await f.ctl.tick(); f.claimAll();
  const n1Dev1 = f.runOf('n1', 'dev');
  assert.equal(f.store.slotUsage('/proj'), 5);
  f.ctl.revive('n1', 'change-approach', { evidence: '满槽换打法复活' });
  await f.ctl.tick();
  assert.equal(f.store.getRun(n1Dev1.runId).status, 'cancelled');
  assert.equal(f.runOf('n1', 'dev').attempt, 2);
  assert.equal(f.store.slotUsage('/proj'), 5);

  // 4) dev run 处于 unknown（不可取消）时拒绝 revive，且不调用 hub.cancel
  const u = setup([mkNode('a')]);
  await u.ctl.tick(); u.claimAll();
  const uDev1 = u.runOf('a', 'dev');
  u.hub.set(uDev1.hub.hubRunId, { status: 'unknown' });
  await u.ctl.tick();
  assert.equal(u.runOf('a', 'dev').status, 'unknown');
  assert.throws(() => u.ctl.revive('a', 'change-approach'), /RUN_UNKNOWN|unknown/);
  assert.deepEqual(u.hub.cancelled, [], 'unknown 不可取消');
});

test('#1655 控制器收尾纯回执补修：已完成业务（工作区有新提交）最多 2 次不烧正式预算、复用槽位不重做业务，超限回落失败收口', async () => {
  assert.equal(MAX_RECEIPT_REPAIRS, 2);
  const s = setup([mkNode('a')]);
  let revListCount = '0';
  s.rt.git = async (_cwd, args) => {
    if (args[0] === 'rev-list' && args[1] === '--count') return `${revListCount}\n`;
    return '';
  };

  await s.ctl.tick();
  // 前 2 次正式失败，消耗到 attempt=3（正式第 3 次尝试）
  for (let i = 0; i < 2; i++) {
    s.claimAll();
    s.receipt('a', 'dev', 'failed', { detail: { failureCategory: 'env', tests: 'transient env error' } });
    await s.ctl.tick();
  }
  const dev3 = s.runOf('a', 'dev');
  assert.equal(dev3.attempt, 3);
  assert.equal(effectiveAttempt(s.store.listRuns(), dev3), 3);

  // 第 3 次业务已完成（工作区有新提交），但收尾仅因回执缺失/格式坏未入账 → 走第 1 次 receipt-repair（不烧预算、不换代、不重做 prepare）
  revListCount = '1';
  const prepareCountBefore = s.rt.events.filter(e => e[0] === 'prepare').length;
  const slotBefore = s.ctl.snapshot().nodes.a.slot;
  s.claimAll();
  s.hub.set(dev3.hub.hubRunId, { status: 'done', hubRun: 301, receipts: [{ malformed: true, sample: 'bad receipt json' }] });
  await s.ctl.tick();

  assert.equal(s.store.getRun(dev3.runId).cancelReason, 'receipt-repair');
  const rep1 = s.runOf('a', 'dev');
  assert.equal(rep1.generation, 1, '第 1 次回执补修保持同代');
  assert.equal(rep1.attempt, 4);
  assert.equal(rep1.attemptReason, 'receipt-repair');
  assert.equal(effectiveAttempt(s.store.listRuns(), rep1), 3, '扣除 1 次补修后仍为第 3 次正式尝试');
  assert.equal(s.ctl.snapshot().nodes.a.slot, slotBefore, '回执补修复用原槽位');
  assert.equal(s.rt.events.filter(e => e[0] === 'prepare').length, prepareCountBefore, '回执补修不得重新 prepare 重做业务');
  assert.match(s.hub.last('a', 'dev').prompt, /纯回执格式补修|禁止重做/);
  assert.match(s.hub.last('a', 'dev').prompt, /malformed-receipt/);

  // 第 1 次补修仍无合法回执 → 走第 2 次 receipt-repair
  s.claimAll();
  s.hub.set(rep1.hub.hubRunId, { status: 'done', hubRun: 302, receipts: [] });
  await s.ctl.tick();
  assert.equal(s.store.getRun(rep1.runId).cancelReason, 'receipt-repair');
  const rep2 = s.runOf('a', 'dev');
  assert.equal(rep2.generation, 1);
  assert.equal(rep2.attempt, 5);
  assert.equal(rep2.attemptReason, 'receipt-repair');
  assert.equal(effectiveAttempt(s.store.listRuns(), rep2), 3);

  // 第 2 次补修仍无法产出合法回执 → 超出 MAX_RECEIPT_REPAIRS=2，按既有失败路径收口（满 3 次换打法进 gen 2，绝不死循环）
  s.claimAll();
  s.hub.set(rep2.hub.hubRunId, { status: 'done', hubRun: 303, receipts: [] });
  await s.ctl.tick();
  assert.equal(s.store.getRun(rep2.runId).cancelReason, 'attempts-exhausted', '超 2 次补修后按既有失败收口');
  const afterExhausted = s.runOf('a', 'dev');
  assert.equal(afterExhausted.generation, 2, '超限后按既有满次路径换打法，绝不死循环');
  assert.equal(afterExhausted.attemptReason, 'change-approach');

  // 补充：review 角色产出畸形回执（malformed-receipt）同样走有界 receipt-repair（最多 2 次，不重跑开发），超限按既有失败收口
  const rv = setup([mkNode('r')]);
  await rv.ctl.tick(); rv.claimAll(); rv.receipt('r', 'dev', 'done'); await rv.ctl.tick();
  const devCountBefore = rv.hub.dispatched.filter(d => d.run.role === 'dev').length;
  const rv1 = rv.runOf('r', 'review');
  rv.claimAll();
  rv.hub.set(rv1.hub.hubRunId, { status: 'done', hubRun: 401, receipts: [{ malformed: true, sample: 'bad review receipt' }] });
  await rv.ctl.tick();
  assert.equal(rv.store.getRun(rv1.runId).cancelReason, 'receipt-repair');
  assert.equal(rv.runOf('r', 'review').attemptReason, 'receipt-repair');
  assert.equal(rv.runOf('r', 'review').attempt, 2);
  assert.equal(effectiveAttempt(rv.store.listRuns(), rv.runOf('r', 'review')), 1, '审阅补修不烧正式尝试');
  assert.equal(rv.hub.dispatched.filter(d => d.run.role === 'dev').length, devCountBefore, '审阅回执补修不得重跑开发');

  // 补修成功产出合法 accepted 后直接合并收口
  rv.claimAll(); rv.receipt('r', 'review', 'accepted'); await rv.ctl.tick();
  assert.equal(rv.ctl.snapshot().nodes.r.state, 'accepted');
});

test('#1655 light 档第 2 轮逻辑/审阅打回返工自动阶梯升一档（light -> standard），外部/瞬态故障不误升，standard/heavy 保持满 3 次与 heavy 封顶', async () => {
  // 1) light 节点审阅打回：第 1 次返工保持 light，第 2 次审阅打回（逻辑缺陷）自动阶梯升 standard，且独立审阅保持 light
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  assert.equal(s.hub.last('a', 'dev').tier, 'light', '初始 dev 为 light');
  // 第 1 轮开发 → 第 1 轮审阅打回（普通逻辑问题）→ 第 1 次返工仍 light
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'review', 'rework', { detail: { pr: 10, head: 'sha-a', p1: 1, tests: '边界条件遗漏' } });
  await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').generation, 1);
  assert.equal(s.runOf('a', 'dev').attempt, 2);
  assert.equal(s.hub.last('a', 'dev').tier, 'light', '第 1 次返工保持 light');
  assert.equal(s.hub.last('a', 'review').tier, 'light');

  // 第 1 次返工提交 → 第 2 轮审阅再次打回（逻辑缺陷）→ 进入第 2 轮返工自动升 standard（不等满 3 次！）
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  s.claimAll();
  s.receipt('a', 'review', 'rework', { detail: { pr: 10, head: 'sha-a', p1: 1, tests: '核心状态转移逻辑仍有缺陷' } });
  await s.ctl.tick();
  assert.equal(s.runOf('a', 'dev').generation, 1, '同代阶梯升档不提前跳代');
  assert.equal(s.runOf('a', 'dev').attempt, 3);
  assert.equal(s.hub.last('a', 'dev').tier, 'standard', 'light 第 2 轮审阅返工自动阶梯升一档到 standard');
  assert.equal(s.ctl.snapshot().nodes.a.tierBumpByRole.dev, 1);
  assert.equal(s.ctl.snapshot().nodes.a.tierBumpByRole.review, 0, 'dev 升档不得抬高独立审阅');

  // 第 2 轮返工（standard）交付后，独立审阅仍保持 light
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').tier, 'light', '独立审阅保持 light');

  // 2) 外部/瞬态故障（env/auth/deps/test_baseline/timedOut/signal）绝不触发 light 提前升档
  for (const [label, detail, verifyRes] of [
    ['env', { failureCategory: 'env', tests: 'ECONNREFUSED' }, null],
    ['auth', { failureCategory: 'auth', tests: '401 Unauthorized' }, null],
    ['deps', { failureCategory: 'deps', tests: 'ERR_MODULE_NOT_FOUND' }, null],
    ['test_baseline', { failureCategory: 'test_baseline', tests: 'pre-existing flaky test' }, null],
    ['timedOut', { tests: 'verify timed out' }, { ok: false, tests: { exitCode: 124, timedOut: true } }],
    ['signal', { tests: 'killed by signal' }, { ok: false, tests: { exitCode: 1, signal: 'SIGTERM' } }],
  ]) {
    const ext = setup([mkNode('b')]);
    if (verifyRes) ext.publisher.verify = async () => verifyRes;
    await ext.ctl.tick();
    for (let i = 0; i < 2; i++) {
      ext.claimAll();
      if (verifyRes) {
        ext.receipt('b', 'dev', 'done');
        await ext.ctl.tick();
        await new Promise(resolve => setTimeout(resolve, 0));
        await ext.ctl.tick();
        await new Promise(resolve => setTimeout(resolve, 0));
        await ext.ctl.tick();
      } else {
        ext.receipt('b', 'dev', 'failed', { detail });
        await ext.ctl.tick();
      }
    }
    assert.equal(ext.runOf('b', 'dev').attempt, 3, `${label} 应正常进入 attempt 3`);
    assert.equal(ext.hub.last('b', 'dev').tier, 'light', `${label} 绝不触发 light 提前升档`);
  }

  // 3) standard 与 heavy 节点保持既有 MAX_ATTEMPTS=3 契约，且封顶 heavy 绝不自动进 xhigh
  for (const complexity of ['standard', 'heavy']) {
    const node = { ...mkNode('c'), complexity };
    const st = setup([node]);
    await st.ctl.tick();
    for (let i = 0; i < 2; i++) {
      st.claimAll();
      st.receipt('c', 'dev', 'failed', { detail: { failureCategory: 'capability_gap', tests: 'logic failure' } });
      await st.ctl.tick();
    }
    assert.equal(st.runOf('c', 'dev').attempt, 3);
    assert.equal(st.hub.last('c', 'dev').tier, complexity, `${complexity} 第 2 轮失败不得提前升档`);
    st.claimAll();
    st.receipt('c', 'dev', 'failed', { detail: { failureCategory: 'capability_gap', tests: 'logic failure' } });
    await st.ctl.tick();
    assert.equal(st.runOf('c', 'dev').generation, 2);
    assert.equal(st.hub.last('c', 'dev').tier, 'heavy', `${complexity} 满 3 次后封顶 heavy`);
    assert.notEqual(st.hub.last('c', 'dev').tier, 'xhigh', '绝不自动进入 xhigh');
  }
});

test('#1655 P2-1 回归：review 在 attempt=3 走 receipt-repair 不被改写为 change-approach，且前序含补修时 rework-cycle 按 effectiveAttempt 判定', async () => {
  // 1) review 经 2 轮正常返工循环来到 attempt=3（effectiveAttempt=3）后产出畸形回执：
  //    补修轮必须保持 generation=1、attemptReason=receipt-repair 且带纯回执补修提示词
  const s = setup([mkNode('r3')]);
  await s.ctl.tick();
  for (let i = 0; i < 2; i++) {
    s.claimAll(); s.receipt('r3', 'dev', 'done'); await s.ctl.tick();
    s.claimAll(); s.receipt('r3', 'review', 'rework', { detail: { pr: 10, head: 'sha-r3', p1: 1, tests: `round ${i + 1}` } }); await s.ctl.tick();
  }
  s.claimAll(); s.receipt('r3', 'dev', 'done'); await s.ctl.tick();
  const rv3 = s.runOf('r3', 'review');
  assert.equal(rv3.generation, 1);
  assert.equal(rv3.attempt, 3);
  assert.equal(effectiveAttempt(s.store.listRuns(), rv3), 3);

  s.claimAll();
  s.hub.set(rv3.hub.hubRunId, { status: 'done', hubRun: 501, receipts: [{ malformed: true, sample: 'bad review receipt on a3' }] });
  await s.ctl.tick();

  assert.equal(s.store.getRun(rv3.runId).cancelReason, 'receipt-repair');
  const rvRepair = s.runOf('r3', 'review');
  assert.equal(rvRepair.generation, 1, 'review attempt=3 补修轮必须保持同代');
  assert.equal(rvRepair.attempt, 4);
  assert.equal(rvRepair.attemptReason, 'receipt-repair', '不得被覆盖成 change-approach');
  assert.equal(effectiveAttempt(s.store.listRuns(), rvRepair), 3, '扣除 1 次补修后有效尝试仍为 3');
  assert.match(s.hub.last('r3', 'review').prompt, /纯回执格式补修|禁止重做/, '补修轮提示词必须包含纯回执补修指引');

  // 2) review 前序经历过 2 次 receipt-repair（attempt=3, effectiveAttempt=1）后正常 rework，
  //    dev 修完再次进入 review（todo.kind='review'）时必须保持 rework-cycle，不被裸 attempt>=3 误标为 change-approach
  const s2 = setup([mkNode('r-eff')]);
  await s2.ctl.tick(); s2.claimAll(); s2.receipt('r-eff', 'dev', 'done'); await s2.ctl.tick();
  for (let i = 0; i < 2; i++) {
    const cur = s2.runOf('r-eff', 'review');
    s2.claimAll();
    s2.hub.set(cur.hub.hubRunId, { status: 'done', hubRun: 510 + i, receipts: [{ malformed: true, sample: `bad ${i}` }] });
    await s2.ctl.tick();
  }
  const rvAfterRepairs = s2.runOf('r-eff', 'review');
  assert.equal(rvAfterRepairs.attempt, 3);
  assert.equal(effectiveAttempt(s2.store.listRuns(), rvAfterRepairs), 1);

  s2.claimAll();
  s2.receipt('r-eff', 'review', 'rework', { detail: { pr: 11, head: 'sha-r-eff', p1: 1, tests: 'fix edge case' } });
  await s2.ctl.tick();
  s2.claimAll(); s2.receipt('r-eff', 'dev', 'done'); await s2.ctl.tick();

  const rvNext = s2.runOf('r-eff', 'review');
  assert.equal(rvNext.generation, 1);
  assert.equal(rvNext.attempt, 4);
  assert.equal(rvNext.attemptReason, 'rework-cycle', 'effectiveAttempt=1<3 时下一轮复审必须标为 rework-cycle 而非 change-approach');
});

test('#1655 P2-2 回归：dev 工作区为脏但 Hub 终态为 cancelled/failed 时绝不进入 receipt-repair，走既有失败收口', async () => {
  for (const terminalStatus of ['cancelled', 'failed']) {
    const s = setup([mkNode(`d-${terminalStatus}`)]);
    const id = `d-${terminalStatus}`;
    s.rt.dirty = async () => true;
    s.rt.git = async (_cwd, args) => (args[0] === 'rev-list' && args[1] === '--count' ? '1\n' : '');

    await s.ctl.tick();
    const dev1 = s.runOf(id, 'dev');
    s.claimAll();
    s.hub.set(dev1.hub.hubRunId, { status: terminalStatus, hubRun: 601, receipts: [] });
    await s.ctl.tick();

    assert.equal(s.store.getRun(dev1.runId).cancelReason, 'attempts-exhausted', `${terminalStatus} 终态不得进入 receipt-repair`);
    const dev2 = s.runOf(id, 'dev');
    assert.equal(dev2.attempt, 2);
    assert.equal(effectiveAttempt(s.store.listRuns(), dev2), 2, `${terminalStatus} 必须消耗正式尝试预算`);
    assert.notEqual(dev2.attemptReason, 'receipt-repair');
    assert.doesNotMatch(s.hub.last(id, 'dev').prompt, /纯回执格式补修/, `${terminalStatus} 不得注入纯回执补修提示词`);
  }
});
