// producesPr:false 节点：dev done 无提交 → 跳过 commitPr 直接进审阅，审阅 accepted 即验收；未声明节点行为不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkNode, setup } from './dag-fakes.mjs';

const nothing = s => { s.publisher.commitPr = async () => { s.publisher.calls.push(['commitPr']); const e = new Error('no commits'); e.code = 'NOTHING_TO_PUBLISH'; throw e; }; };
const commitPrCalls = s => s.publisher.calls.filter(c => c[0] === 'commitPr').length;

test('producesPr:false：dev done 无提交 → 进入 review，不调 commitPr、无失败计数、lastError 为空', async () => {
  const s = setup([{ ...mkNode('d1'), producesPr: false }]); nothing(s);
  await s.ctl.tick(); s.claimAll();
  s.receipt('d1', 'dev', 'done', { detail: { version: '1.6.1' } });
  const n = (await s.ctl.tick()).nodes.d1;
  assert.equal(n.state, 'review');
  assert.ok(!n.lastError);
  assert.equal(s.runOf('d1').failures, 0);
  assert.equal(commitPrCalls(s), 0);
  const prs = s.store.getRun(s.root.runId).prs;
  assert.equal(prs.length, 1); assert.equal(prs[0].kind, 'deploy');
});

test('producesPr:false：审阅 accepted 即验收且不合并；rework 不验收', async () => {
  const s = setup([{ ...mkNode('d1'), producesPr: false }]); nothing(s);
  await s.ctl.tick(); s.claimAll();
  s.receipt('d1', 'dev', 'done', {}); await s.ctl.tick(); s.claimAll(); await s.ctl.tick();
  assert.ok(s.runOf('d1', 'review'), '已派独立审阅');
  s.receipt('d1', 'review', 'accepted', {});
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.d1.state, 'accepted');
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 0, '无 PR 不合并');

  const r = setup([{ ...mkNode('d1'), producesPr: false }]); nothing(r);
  await r.ctl.tick(); r.claimAll();
  r.receipt('d1', 'dev', 'done', {}); await r.ctl.tick(); r.claimAll(); await r.ctl.tick();
  r.receipt('d1', 'review', 'rework', {});
  await r.ctl.tick();
  assert.notEqual(r.ctl.snapshot().nodes.d1.state, 'accepted');
});

test('未声明 producesPr：dev done 无提交仍按 nothing-to-publish 失败重派', async () => {
  const s = setup([mkNode('n1')]); nothing(s);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'done', {});
  await s.ctl.tick();
  assert.equal(commitPrCalls(s), 1);
  assert.notEqual(s.ctl.snapshot().nodes.n1.state, 'review');
});

test('integration_review：复核通过但零改动（无提交可发布）→ 直接验收，不按失败重派', async () => {
  // 2026-12-09 dagrun-mxfvl2jd：只读整合审阅通过、没有代码改动，controller 仍去开 PR，
  // 报 No commits between main and branch 并被按 nothing-to-publish 无限重派。
  const s = setup([{ ...mkNode('integration-review'), integration_review: true }]); nothing(s);
  await s.ctl.tick(); s.claimAll();
  s.receipt('integration-review', 'dev', 'done', { detail: { tests: '四项复核通过，未改代码' } });
  const n = (await s.ctl.tick()).nodes['integration-review'];
  assert.equal(n.state, 'accepted');
  assert.equal(n.slot, null);
  assert.ok(!n.lastError);
  assert.equal(s.runOf('integration-review').failures, 0);
  assert.equal(commitPrCalls(s), 1);
  assert.equal(s.publisher.calls.filter(c => c[0] === 'merge').length, 0, '没有 PR 不合并');
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'integration-review' && d.run.role === 'review').length, 0, '整合审阅不再派第二道审阅');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});
