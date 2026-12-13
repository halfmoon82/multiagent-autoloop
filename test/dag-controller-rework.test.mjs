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

test('独立审阅 rework 闭环：记录去敏 lastCodeRework，直达注入 outcome:rework dev 与 rework-cycle review，跨 SHA 仍强制重审', async () => {
  const s = setup([mkNode('a')]);
  let commitCount = 0;
  s.publisher.commitPr = async input => {
    commitCount += 1;
    return { prUrl: `https://x/pr/${input.nodeId}`, commit: `${commitCount}`.repeat(40) };
  };
  s.publisher.verify = async () => ({ ok: true, tests: { exitCode: 0 } });

  // 首轮 dev -> review，且审阅提示明确写清 rework 需在 detail.tests 写阻断定位与复验条件
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); await s.ctl.tick(); s.claimAll();
  const firstReviewPrompt = s.hub.last('a', 'review').prompt;
  assert.match(firstReviewPrompt, /detail\.tests.*阻断.*复验/);

  // 首轮 review 返回 rework（夹带凭据），控制器记录脱敏 lastCodeRework 并重派 dev（outcome:rework）
  const sha1 = '1'.repeat(40);
  s.receipt('a', 'review', 'rework', {
    detail: {
      pr: 971,
      head: sha1,
      p0: 0,
      p1: 1,
      p2: 2,
      p3: 1,
      tests: 'P1: src/a.mjs:18 空指针未防；P2: 缺边界断言 Authorization: Bearer rev_secret_tok；复验：npm test 全绿',
    },
  });
  await s.ctl.tick();

  const nodeAfterRework = s.ctl.snapshot().nodes.a;
  assert.equal(nodeAfterRework.state, 'dev');
  assert.ok(nodeAfterRework.lastCodeRework, '必须持久化 n.lastCodeRework');
  assert.equal(nodeAfterRework.lastCodeRework.head, sha1);
  assert.equal(nodeAfterRework.lastCodeRework.p1, 1);
  assert.equal(nodeAfterRework.lastCodeRework.p2, 2);
  assert.equal(nodeAfterRework.lastCodeRework.p3, 1);
  assert.ok(!nodeAfterRework.lastCodeRework.summary.includes('rev_secret_tok'));

  const dev2 = s.runOf('a', 'dev');
  assert.equal(dev2.attempt, 2);
  assert.equal(dev2.attemptReason, 'outcome:rework');
  const devReworkPrompt = s.hub.last('a', 'dev').prompt;
  assert.match(devReworkPrompt, new RegExp(`上次独立代码审阅返工摘要（受审提交 ${sha1}，P0=0/P1=1/P2=2/P3=1）`));
  assert.match(devReworkPrompt, /src\/a\.mjs:18 空指针未防/);
  assert.ok(!devReworkPrompt.includes('rev_secret_tok'), 'dev 返工提示不得泄露凭据');

  // dev 修复产出新提交 sha2 -> 派发 rework-cycle 复审，提示词带上一轮阻断摘要与受审 head 及当前新 commit
  s.claimAll(); s.receipt('a', 'dev', 'done'); await s.ctl.tick(); s.claimAll();
  const sha2 = '2'.repeat(40);
  const rev2 = s.runOf('a', 'review');
  assert.equal(rev2.attempt, 2);
  assert.equal(rev2.attemptReason, 'rework-cycle');
  const revCyclePrompt = s.hub.last('a', 'review').prompt;
  assert.match(revCyclePrompt, new RegExp(`${sha1}`));
  assert.match(revCyclePrompt, new RegExp(`${sha2}`));
  assert.match(revCyclePrompt, /P0=0\/P1=1\/P2=2\/P3=1/);
  assert.match(revCyclePrompt, /src\/a\.mjs:18 空指针未防/);
  assert.match(revCyclePrompt, /P3[^\n]*不阻塞合并/);
  assert.ok(!revCyclePrompt.includes('rev_secret_tok'));

  // 跨 SHA 防线零降级：若复审回执误填旧提交 sha1，仍判 stale 强制重审、绝不合并
  s.receipt('a', 'review', 'accepted', { detail: { pr: 971, head: sha1, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'stale head' } });
  await s.ctl.tick();
  assert.equal(s.publisher.calls.some(c => c[0] === 'merge'), false, '跨 SHA 回执严禁合并');
  assert.equal(s.runOf('a', 'review').attempt, 3, '跨 SHA 自动重派新审阅');

  // 对新提交 sha2 审阅 accepted 后，若合并前触发重审（如 CODE_REVIEW_REQUIRED）：已过审闭环的旧 lastCodeRework 必须已清零，不再重复注入旧阻断项
  let failMergeOnce = true;
  const origMerge = s.publisher.merge;
  s.publisher.merge = async input => {
    if (failMergeOnce) {
      failMergeOnce = false;
      const err = new Error('CODE_REVIEW_REQUIRED');
      err.code = 'CODE_REVIEW_REQUIRED';
      throw err;
    }
    return origMerge(input);
  };
  s.claimAll();
  s.receipt('a', 'review', 'accepted', { detail: { pr: 971, head: sha2, p0: 0, p1: 0, p2: 0, p3: 1, tests: 'P1/P2 已闭环' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.lastCodeRework ?? null, null, '过审后应清理已闭环的 lastCodeRework');
  await s.ctl.tick();
  s.claimAll();
  const postAcceptRevPrompt = s.hub.last('a', 'review').prompt;
  assert.equal(s.runOf('a', 'review').generation, 2);
  assert.doesNotMatch(postAcceptRevPrompt, /src\/a\.mjs:18 空指针未防/, '过审后重审不得重复注入已闭环旧阻断摘要');

  s.receipt('a', 'review', 'accepted', { detail: { pr: 971, head: sha2, p0: 0, p1: 0, p2: 0, p3: 0, tests: 'clean' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});
