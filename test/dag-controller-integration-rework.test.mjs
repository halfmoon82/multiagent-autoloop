// #857：整合审阅发现 P0–P2 时在原 DAG run 内返工与复审——不取消原 run、不另建替代 run、
// 等补丁期间不对同一主干提交重复派审、不烧失败次数；补丁合入 main 后在原整合审阅节点以含补丁的主干复审。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkNode, setup } from './dag-fakes.mjs';
import { ROOT_NODE } from '../src/dag-run.mjs';
import { INTEGRATION_PATCH_POLL_MS } from '../src/dag-controller.mjs';
import { buildProgressEvent, findDagWaitingDormant } from '../src/dag-stall.mjs';
import { buildSchedulingPrompt } from '../src/scheduling-session.mjs';

const IR = 'integration-review';
const irNode = () => ({ ...mkNode(IR, ['a', 'b']), integration_review: true, contract: { ...mkNode(IR).contract, files: [] } });

// 主干 head 可变的夹具：prepare 以当前主干解析冻结 base；baseline 取回远端主干并回报 head。
function rig() {
  const s = setup([mkNode('a'), mkNode('b'), irNode()]);
  s.main = 'main-0';
  const prepare = s.rt.prepare;
  s.rt.prepare = async a => { const r = await prepare(a); return a.base === 'origin/main' ? { ...r, baseCommit: s.main } : r; };
  s.publisher.baseline = async () => { s.publisher.calls.push(['baseline']); return { head: s.main }; };
  const merge = s.publisher.merge;
  s.publisher.merge = async a => { const r = await merge(a); s.main = r.mergeCommit; return r; };
  const commitPr = s.publisher.commitPr;
  s.publisher.commitPr = async a => {
    if (a.nodeId !== IR) return commitPr(a);
    s.publisher.calls.push(['commitPr', a.nodeId]);
    const e = new Error('no commits'); e.code = 'NOTHING_TO_PUBLISH'; throw e;
  };
  return s;
}
const dispatches = (s, id, role = 'dev') => s.hub.dispatched.filter(d => d.run.nodeId === id && d.run.role === role);
const rootRuns = s => s.store.listRuns().filter(r => r.nodeId === ROOT_NODE);

// 业务节点 a/b 开发 → 独立审阅 → 合并，整合审阅随即派发。
async function mergeBusinessNodes(s) {
  await s.ctl.tick(); s.claimAll();
  s.receipt('a', 'dev', 'done'); s.receipt('b', 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt('a', 'review', 'accepted'); s.receipt('b', 'review', 'accepted');
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.a.state, 'accepted');
  assert.equal(s.ctl.snapshot().nodes.b.state, 'accepted');
  assert.equal(dispatches(s, IR).length, 1, '业务节点合并后派整合审阅');
  s.claimAll();
}

const blocking = (s, over = {}) => ({ detail: {
  anchor: 'upstream', head: s.main, p0: 0, p1: 1, p2: 0, p3: 1,
  reason: 'P1：a 与 b 的字段名不一致（责任节点 a，已合并），等待修复 PR 合入主干、补丁提交后复审', ...over,
} });

test('整合审阅发现 P0–P2 → 等补丁（不重复审旧提交、不烧次数）→ 补丁合入 → 原节点复审通过，根 run 不变', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  const reviewedMain = s.main;
  assert.equal(s.ctl.snapshot().nodes[IR].prepareBase, reviewedMain, '整合审阅基于合并后的主干');

  s.receipt(IR, 'dev', 'waiting', blocking(s));
  const parked = await s.ctl.tick();
  const n = parked.nodes[IR];
  assert.equal(n.state, 'waiting', '有阻断项进入等待补丁，不按失败处理');
  assert.equal(n.waiting.patchWait?.reviewedBase, reviewedMain, '记录审阅所用主干提交');
  assert.deepEqual([n.waiting.patchWait.p0, n.waiting.patchWait.p1, n.waiting.patchWait.p2, n.waiting.patchWait.p3], [0, 1, 0, 1]);
  assert.equal(n.waiting.dueAtMs, null, '补丁等待不按时间自动复活');
  assert.equal(n.slot, null);
  assert.deepEqual(parked.progress.map(p => [p.nodeId, p.to]), [[IR, 'waiting']], '叫醒调度会话组织返工');
  assert.equal(s.runOf(IR).failures, 0);

  // 主干未变：多轮巡检（跨过轮询间隔与旧的 4 小时冷却）都不重复派审。
  for (let i = 0; i < 6; i++) { s.clock.t += 5 * 3600 * 1000; await s.ctl.tick(); }
  assert.equal(dispatches(s, IR).length, 1, '证据未变化不重复派审');
  // 调度会话误 revive：主干没变仍不派审，保持等待。
  s.ctl.revive(IR, 'blocked-resolved', { evidence: '以为修好了' });
  await s.ctl.tick();
  assert.equal(dispatches(s, IR).length, 1, '主干未含补丁时 revive 不对旧提交复审');
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'waiting');
  assert.equal(s.ctl.snapshot().nodes[IR].todo, null);

  // 修复 PR 在 DAG 外正常分支 + 独立审阅后合入 main。
  s.main = 'main-patched';
  s.clock.t += INTEGRATION_PATCH_POLL_MS + 1;
  await s.ctl.tick();
  const again = dispatches(s, IR);
  assert.equal(again.length, 2, '补丁合入后原整合审阅节点复审');
  const rerun = s.runOf(IR);
  assert.equal(rerun.attemptReason, 'patch-merged');
  assert.equal(rerun.generation, 1, '等待班不烧失败次数，不触发换打法');
  assert.equal(s.ctl.snapshot().nodes[IR].prepareBase, 'main-patched', '以含补丁的主干提交复审');
  assert.equal(s.ctl.snapshot().nodes[IR].waitHistory.at(-1).auto, true);

  s.claimAll();
  s.receipt(IR, 'dev', 'done', { detail: { head: 'main-patched', p0: 0, p1: 0, p2: 0, p3: 1, tests: '阻断项清零' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done', '原根 run 收口');
  assert.equal(rootRuns(s).length, 1, '没有替代 run');
  assert.equal(s.store.getRun(s.root.runId).publish?.cancelRequested ?? false, false, '原 run 未被取消');
  for (const id of ['a', 'b']) {
    assert.equal(dispatches(s, id).length, 1, `已验收节点 ${id} 未重派开发`);
    assert.equal(dispatches(s, id, 'review').length, 1, `已验收节点 ${id} 未重派审阅`);
  }
  assert.ok(s.store.listRuns().filter(r => r.nodeId === IR).every(r => r.failures === 0), '整合审阅全程不计失败');
});

test('仅有 P3：整合审阅 done 即收口，不阻塞', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'done', { detail: { head: s.main, p0: 0, p1: 0, p2: 0, p3: 2, tests: '仅 P3，已登记已知后续' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes[IR].state, 'accepted');
  assert.equal(s.store.getRun(s.root.runId).status, 'done');
});

test('整合审阅派发提示写清：P0–P2 报 waiting(upstream) 等补丁，仅 P3 报 done；普通节点不带', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  const text = dispatches(s, IR)[0].prompt;
  assert.match(text, /整合审阅/);
  assert.match(text, /P0–P2/);
  assert.match(text, /upstream/);
  assert.match(text, /P3.{0,20}不阻塞/);
  assert.match(text, /不要.{0,6}(报 failed|failed)/);
  assert.doesNotMatch(dispatches(s, 'a')[0].prompt, /整合审阅返工/);
});

test('调度提示与进度唤醒写清：在原 run 内返工，不取消、不另建 run', () => {
  const prompt = buildSchedulingPrompt({ project: '/w' });
  assert.match(prompt, /整合审阅/);
  assert.match(prompt, /原 run/);
  assert.match(prompt, /不取消/);
  assert.match(prompt, /用户明确取消|批准改变执行范围/);
  const event = buildProgressEvent({ runId: 'r', planId: 'p', status: 'running', project: '/w' }, { progress: [{ nodeId: IR, from: 'dev', to: 'waiting' }] });
  const text = JSON.parse(event.detail).text;
  assert.match(text, /整合审阅/);
  assert.match(text, /不要取消/);
});

test('等补丁的整合审阅久未推进：兜底唤醒提示在原 run 内推进修复，不取消不另建', async () => {
  const s = rig();
  await mergeBusinessNodes(s);
  s.receipt(IR, 'dev', 'waiting', blocking(s));
  await s.ctl.tick();
  const [stall] = findDagWaitingDormant(s.store.listRuns(), { now: s.clock.t + 2 * 3600 * 1000 });
  assert.equal(stall?.nodeId, IR);
  assert.match(stall.error, /等待补丁合入/);
  assert.match(stall.error, /不要取消原 run/);
});
