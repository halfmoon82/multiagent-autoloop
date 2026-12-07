// #455：dev 回执 waiting（长时等待/停靠）——节点转等待态不计失败、不烧 attempt、不 gate；
// 到期由控制器巡检自动复活（等价调度会话手工 dag.revive），复活动作留审计。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkNode, setup } from './dag-fakes.mjs';

const DUE = '2026-12-15T00:00:00.000Z';

test('dev 回执 waiting：节点转等待态，不计失败、不 gate、释放槽位，到期前不重派（#455）', async () => {
  const s = setup([mkNode('n1'), mkNode('n2')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: DUE, reason: '14 天采样窗口未满' } });
  const snap = await s.ctl.tick();
  const n1 = snap.nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(n1.waiting.dueAt, DUE);
  assert.equal(n1.waiting.reason, '14 天采样窗口未满');
  assert.equal(n1.slot, null, '等待即释放槽位');
  assert.equal(n1.gateReason ?? null, null, '不得 gate');
  assert.equal(s.runOf('n1').failures, 0, 'waiting 不计失败');
  assert.ok(s.hub.last('n2'), '无关节点照常派发');
  await s.ctl.tick(); await s.ctl.tick();
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length, 1, '到期前不重派、不空转');
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'waiting');
});

test('waiting 唤醒口径：已约自动复活的等待不叫醒调度会话；缺 dueAt 的等待才叫醒人工接手', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: DUE, reason: '窗口未满' } });
  const snap = await s.ctl.tick();
  assert.deepEqual(snap.progress, [], '已约自动复活，无需调度会话动手，不叫醒');
  const s2 = setup([mkNode('n1')]);
  await s2.ctl.tick(); s2.claimAll();
  s2.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'external-event', reason: '等外部条件，未给到期时间' } });
  const snap2 = await s2.ctl.tick();
  assert.deepEqual(snap2.progress.map(p => [p.nodeId, p.to]), [['n1', 'waiting']], '无 dueAt 的等待必须叫醒调度会话接手');
  assert.equal(s2.ctl.snapshot().nodes.n1.state, 'waiting', '无 dueAt 也如实停靠，不计失败');
});

test('到期自动复活：控制器巡检到 dueAt 到期即按 revive 路径重派，写审计（#455）', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: new Date(s.clock.t + 60_000).toISOString(), reason: '窗口未满' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'waiting');
  s.clock.t += 61_000;
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.equal(n1.state, 'dev', '到期自动复活重派');
  const run = s.runOf('n1');
  assert.equal(run.attemptReason, 'waiting-due');
  assert.equal(run.attempt, 2);
  assert.equal(n1.waiting ?? null, null, '复活后清除等待标记');
  assert.equal(n1.waitHistory?.length, 1, '复活动作留审计');
  assert.equal(n1.waitHistory[0].auto, true);
  assert.equal(n1.waitHistory[0].dueAt, new Date(s.clock.t - 61_000 + 60_000).toISOString());
  assert.ok(s.hub.last('n1'), '新一班已派发');
});

test('连续多班 waiting 不烧重试：之后一次真失败仍走普通重试，不得 gate 成 outcome:failed（#455 核心回归）', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  for (let i = 0; i < 3; i++) {
    s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: new Date(s.clock.t + 60_000).toISOString(), reason: '窗口未满' } });
    await s.ctl.tick();
    s.clock.t += 61_000;
    await s.ctl.tick();
    s.claimAll();
  }
  assert.equal(s.runOf('n1').attempt, 4, '三班等待 + 首班 = 第 4 班（编号单调）');
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'dev');
  s.receipt('n1', 'dev', 'failed', { detail: { tests: '真失败一次' } });
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.notEqual(n1.state, 'gated', '真失败仅 1 次，waiting 班不得计入满次判定');
  assert.equal(n1.state, 'dev', '普通重试');
  assert.equal(s.runOf('n1').attempt, 5, '重试已派出');
});

test('历史写法 DEV-BLOCKED 端到端：与 waiting 同语义，不再记 no-valid-advance 失败满次 gate（#455 原始事故回归）', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'DEV-BLOCKED', { detail: { anchor: 'time-window', dueAt: DUE, reason: '窗口未满，到期 2026-12-15' } });
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(n1.gateReason ?? null, null);
  assert.equal(s.runOf('n1').failures, 0);
});

test('调度会话手工 revive 仍可用：waiting 节点 blocked-resolved 提前复活并留审计', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: DUE, reason: '窗口未满' } });
  await s.ctl.tick();
  s.ctl.revive('n1', 'blocked-resolved', { evidence: '主人确认提前取样' });
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.equal(n1.state, 'dev');
  assert.equal(s.runOf('n1').attemptReason, 'blocked-resolved');
  assert.equal(n1.waitHistory?.length, 1);
  assert.equal(n1.waitHistory[0].auto, false, '手工复活与自动复活可区分');
});

// ── 复审 P2-1：过去的 dueAt 不得同 tick 立即复活（防无限重派烧钱循环） ──────────
import { WAIT_MIN_PARK_MS, WAIT_STALL_LIMIT } from '../src/dag-controller.mjs';

test('P2-1：过去的 dueAt 不同 tick 立即复活——冷却最小停靠，冷却到期后才自动复活', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  const past = new Date(s.clock.t - 60_000).toISOString();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: past, reason: '窗口未满' } });
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length, 1, '过去 dueAt 不得同 tick 立即复活');
  assert.ok(n1.waiting.dueAtMs > s.clock.t, '复活时间被冷却到未来');
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length, 1, '冷却期内不重派');
  s.clock.t += WAIT_MIN_PARK_MS + 1000;
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length, 2, '冷却到期后自动复活');
});

test(`P2-1：dueAt 连续未推进满 ${'3'} 次转调度会话接手——不再自动复活、发唤醒（烧钱循环兜底）`, async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  const due = new Date(s.clock.t + 60_000).toISOString();
  const park = async () => { s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: due, reason: '窗口未满' } }); return s.ctl.tick(); };
  const revives = async () => { s.clock.t += WAIT_MIN_PARK_MS + 1000; await s.ctl.tick(); s.claimAll(); };
  await park();                                   // 第 1 班 waiting：未推进计数 0，约 due 复活
  s.clock.t += 61_000; await s.ctl.tick(); s.claimAll(); // 复活第 2 班
  await park();                                   // 第 2 班：同 dueAt（已过去）→ 冷却 + 计数 1
  await revives();                                // 复活第 3 班
  await park();                                   // 第 3 班：计数 2
  await revives();                                // 复活第 4 班
  const snap = await park();                      // 第 4 班：计数满 3 → 转人工
  const n1 = snap.nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(n1.waiting.escalated, true, 'dueAt 连续未推进满 N 转人工');
  assert.equal(n1.waiting.dueAtMs ?? null, null, '转人工后不再排自动复活');
  assert.deepEqual(snap.progress.map(p => [p.nodeId, p.to]), [['n1', 'waiting']], '转人工必须唤醒调度会话');
  const dispatched = s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length;
  s.clock.t += 30 * 24 * 3600 * 1000;
  await s.ctl.tick(); await s.ctl.tick();
  assert.equal(s.hub.dispatched.filter(d => d.run.nodeId === 'n1').length, dispatched, '转人工后无论过多久都不再自动复活');
  assert.equal(WAIT_STALL_LIMIT, 3);
});

test('P2-1：dueAt 有推进则计数重置，正常等待不转人工', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  const d1 = new Date(s.clock.t + 60_000).toISOString();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: d1, reason: '窗口未满' } });
  await s.ctl.tick();
  s.clock.t += 61_000; await s.ctl.tick(); s.claimAll();
  const d2 = new Date(s.clock.t + 120_000).toISOString();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: d2, reason: '窗口仍差两天' } });
  await s.ctl.tick();
  const n1 = s.ctl.snapshot().nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(n1.waiting.stallCount, 0, 'dueAt 推进则计数重置');
  assert.ok(!n1.waiting.escalated);
  assert.equal(n1.waiting.dueAtMs, Date.parse(d2), '按新到期时间排自动复活');
});

// 2026-12-04 整合审阅事故：worker 报的 dueAt 在回执落地前就过去时，不能只靠 4 小时冷却静默重试，
// 必须打 needsReview 让巡检叫醒调度会话核实阻塞条件（PR 是否已合并/窗口是否已到）。
test('`dueAt` 在回执落地时已过去：标 needsReview，由巡检交代调度会话核实', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  const past = new Date(s.clock.t - 5 * 60 * 1000).toISOString();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'upstream', dueAt: past, reason: '等待 PR 合并' } });
  const snap = await s.ctl.tick();
  const n1 = snap.nodes.n1;
  assert.equal(n1.state, 'waiting');
  assert.equal(n1.waiting.needsReview, true, '到期时间已过 → 必须标记待核实');
  assert.equal(n1.waiting.escalated, false, '首次过期不算未推进，仍保留冷却复活');
  assert.ok(n1.waiting.dueAtMs > s.clock.t, '冷却复活仍然保留，needsReview 只是加叫醒');
});

test('`dueAt` 在未来 4 小时内：不设 needsReview，安静等到期自动复活', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: new Date(s.clock.t + 3600_000).toISOString(), reason: '窗口未满' } });
  const snap = await s.ctl.tick();
  assert.equal(snap.nodes.n1.waiting.needsReview, false, '近端未过期不叫醒，保持原有安静等待');
});

test('waiting 锚点闸（#711）：缺 anchor 或理由含自助动作的 waiting 不受理，降级 failed 烧 attempt 走重试', async () => {
  // 事故现场形态：worker 把「自己该做的推送/开 PR」报成 waiting + 24 小时后 dueAt，静默停靠无人发现。
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { dueAt: new Date(s.clock.t + 24 * 3600_000).toISOString(), reason: '等待推送远端配置后推送分支并开 PR' } });
  const snap = await s.ctl.tick();
  const n1 = snap.nodes.n1;
  assert.notEqual(n1.state, 'waiting', '自助动作包装成的 waiting 不得停靠');
  assert.equal(n1.state, 'dev', '降级 failed 走重试/换打法');
  assert.match(s.runOf('n1').attemptReason || '', /waiting-unverifiable/);
  // 缺 anchor 本身即拒（理由无辜也不例外）：旧写法不再受理。
  const s2 = setup([mkNode('n1')]);
  await s2.ctl.tick(); s2.claimAll();
  s2.receipt('n1', 'dev', 'waiting', { detail: { dueAt: DUE, reason: '14 天采样窗口未满' } });
  const snap2 = await s2.ctl.tick();
  assert.equal(snap2.nodes.n1.state, 'dev', '缺 anchor 的 waiting 降级 failed');
  assert.match(s2.runOf('n1').attemptReason || '', /waiting-unverifiable/);
});

test('waiting 锚点闸（#711）：合法 anchor 照常停靠；owner-decision 不受自助动作词误伤', async () => {
  const s = setup([mkNode('n1'), mkNode('n2')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: DUE, reason: '14 天采样窗口未满' } });
  s.receipt('n2', 'dev', 'waiting', { detail: { anchor: 'owner-decision', dueAt: DUE, reason: '等主人配置 API key 并授权' } });
  const snap = await s.ctl.tick();
  assert.equal(snap.nodes.n1.state, 'waiting');
  assert.equal(snap.nodes.n2.state, 'waiting', '等主人配置属 owner-decision，含「配置」不降级');
});

test('远期 dueAt（#711）：超过 4 小时的等待即便受理也标 needsReview，dag-stall 15 分钟叫醒核实', async () => {
  const s = setup([mkNode('n1')]);
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: new Date(s.clock.t + 24 * 3600_000).toISOString(), reason: '等 2026-12-09 09:30 开盘窗口' } });
  const snap = await s.ctl.tick();
  const n1 = snap.nodes.n1;
  assert.equal(n1.state, 'waiting', '合法 anchor 的远期等待仍受理停靠');
  assert.equal(n1.waiting.needsReview, true, '远期 dueAt 必须标 needsReview');
  const { findDagWaitingNeedsReview } = await import('../src/dag-stall.mjs');
  const runs = [{ runId: 'r1', planId: 'p1', project: '/p', nodeId: '__root__', status: 'claimed', publish: { nodes: { n1 } } }];
  assert.equal(findDagWaitingNeedsReview(runs, { now: s.clock.t + 16 * 60_000 }).length, 1, '15 分钟后巡检捞出');
  assert.match(findDagWaitingNeedsReview(runs, { now: s.clock.t + 16 * 60_000 })[0].error, /远期|超过/);
  // 近端合法等待不标 review：4 小时内到期的照常静默停靠。
  const s2 = setup([mkNode('n1')]);
  await s2.ctl.tick(); s2.claimAll();
  s2.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'time-window', dueAt: new Date(s2.clock.t + 3600_000).toISOString(), reason: '窗口未满' } });
  const snap2 = await s2.ctl.tick();
  assert.equal(snap2.nodes.n1.waiting.needsReview, false, '4 小时内到期的等待不打扰调度会话');
});
