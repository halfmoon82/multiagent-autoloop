// PR #52 返工回归：blocked 复活、无 hubRunId 槽位 fail closed、abandoned review 原 commit 重派、verify 改槽位。
import test from 'node:test';
import assert from 'node:assert/strict';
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
