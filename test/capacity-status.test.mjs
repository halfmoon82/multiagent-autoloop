import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapacityStatus, createEmptySlotAnomalyTracker, resetEmptySlotAnomalyTracking } from '../src/capacity-status.mjs';

test('容量摘要只陈述观测到的运行与配置，不把静态上限当作可派发槽位', () => {
  const status = buildCapacityStatus({
    runs: [
      { id: 1, state: 'claimed' },
      { id: 2, state: 'claimed' },
      { id: 3, state: 'queued' },
    ],
  }, { workerCapacity: 2 });

  assert.deepEqual(status, {
    running: 2,
    queued: 1,
    configuredCapacity: 2,
    dispatchable: null,
    waitingReason: 'configured-capacity-reached',
    emptySlotReason: 'capacity-reached',
  });
});

test('容量摘要在运行状态缺失时全部待核验，且不伪造空闲槽位', () => {
  assert.deepEqual(buildCapacityStatus({ runs: null }, { workerCapacity: 8 }), {
    running: null,
    queued: null,
    configuredCapacity: 8,
    dispatchable: null,
    waitingReason: 'unknown',
    emptySlotReason: null,
  });
});

test('未到已配置容量的排队任务不被归因于容量已满', () => {
  assert.deepEqual(buildCapacityStatus({
    runs: [{ id: 1, state: 'claimed' }, { id: 2, state: 'queued' }],
  }, { workerCapacity: 8 }), {
    running: 1,
    queued: 1,
    configuredCapacity: 8,
    dispatchable: null,
    waitingReason: 'unverified',
    emptySlotReason: 'unverified',
  });
});

test('空槽归因：无排队 → no-queue；排队被 not-before 挡 → not-before', () => {
  const noQueue = buildCapacityStatus({ now: '2027-01-01T00:00:00.000Z', runs: [{ id: 1, state: 'claimed' }] }, { workerCapacity: 5, rules: [] });
  assert.equal(noQueue.emptySlotReason, 'no-queue');
  const backoff = buildCapacityStatus({
    now: '2027-01-01T00:00:00.000Z',
    runs: [{ id: 1, state: 'queued', rule: 'r', notBefore: '2027-01-01T00:05:00.000Z' }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(backoff.emptySlotReason, 'not-before');
});

test('空槽归因：同规则串行 → lane-busy；可派却没派 → dispatchable-pending', () => {
  const shared = { now: '2027-01-01T00:00:00.000Z' };
  const laneBusy = buildCapacityStatus({
    ...shared,
    runs: [{ id: 1, state: 'claimed', rule: 'r', agent: 'a' }, { id: 2, state: 'queued', rule: 'r', events: [{ subject: 'pr-1' }] }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(laneBusy.emptySlotReason, 'lane-busy');
  const dispatchable = buildCapacityStatus({
    ...shared,
    runs: [{ id: 1, state: 'claimed', rule: 'other', agent: 'a' }, { id: 2, state: 'queued', rule: 'r', events: [{ subject: 'pr-1' }] }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(dispatchable.emptySlotReason, 'dispatchable-pending');
});

// —— 复审补测（PR #1623 第 1 轮 P3 清单）：闸门顺序逐条可核验，缺依据时不给假归因 ——
const NOW = '2027-01-01T00:00:00.000Z';
const reasonOf = (runs, { rules, agents, pauses } = {}) =>
  buildCapacityStatus({ now: NOW, runs, ...(pauses ? { pauses } : {}) }, { workerCapacity: 5, rules, agents }).emptySlotReason;
const claimed = (id, rule, extra = {}) => ({ id, state: 'claimed', rule, ...extra });
const queued = (id, rule, extra = {}) => ({ id, state: 'queued', rule, ...extra });

test('空槽归因：规则被暂停 → paused（无限期与未到期都算，到期后不再算）', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const runs = [queued(1, 'r', { events: [{ subject: 'x-1' }] })];
  assert.equal(reasonOf(runs, { rules, agents, pauses: [{ name: 'r', until: null }] }), 'paused', '无限期暂停须归因 paused');
  assert.equal(reasonOf(runs, { rules, agents, pauses: [{ name: 'r', until: '2027-01-01T00:30:00.000Z' }] }), 'paused', '未到期的定时暂停须归因 paused');
  assert.equal(reasonOf(runs, { rules, agents, pauses: [{ name: 'r', until: '2026-12-31T23:00:00.000Z' }] }), 'dispatchable-pending', '暂停已到期就不得再算 paused');
});

test('空槽归因：暂停到期时间读不懂时按仍在暂停处理，不误报成可派发', () => {
  assert.equal(reasonOf([queued(1, 'r', { events: [{ subject: 'x-1' }] })], {
    rules: [{ name: 'r', to: 'a', parallel: 2 }], agents: { a: {} }, pauses: [{ name: 'r', until: '不是时间' }],
  }), 'paused');
});

test('空槽归因：无 Agent 与 Agent 不在配置 → no-agent；Agent 表缺失时不给该归因', () => {
  assert.equal(reasonOf([queued(1, 'r')], { rules: [{ name: 'r' }] }), 'no-agent', '规则没写 to 时归因 no-agent');
  assert.equal(reasonOf([queued(1, 'r')], { rules: [{ name: 'r', to: 'ghost' }], agents: { a: {} } }), 'no-agent', '规则指向的 Agent 不在配置中时归因 no-agent');
  assert.equal(reasonOf([queued(1, 'r')], { rules: [{ name: 'r', to: 'ghost' }] }), 'dispatchable-pending', 'Agent 配置读不到时不给 no-agent，避免凭空归因');
});

test('空槽归因：同 group 的 parallel 已满 → group-parallel', () => {
  const rules = [
    { name: 'a1', to: 'x', group: 'g', parallel: 2 },
    { name: 'a2', to: 'x', group: 'g', parallel: 2 },
  ];
  assert.equal(reasonOf([
    claimed(1, 'a1', { agent: 'x', events: [{ subject: 'pr-1' }] }),
    claimed(2, 'a1', { agent: 'x', events: [{ subject: 'pr-2' }] }),
    queued(3, 'a2', { events: [{ subject: 'pr-3' }] }),
  ], { rules, agents: { x: {} } }), 'group-parallel');
});

test('空槽归因：rule.maxActive 已满 → rule-max-active（同规则不同 subject）', () => {
  assert.equal(reasonOf([
    claimed(1, 'r', { agent: 'a', events: [{ subject: 'pr-1' }] }),
    queued(2, 'r', { events: [{ subject: 'pr-2' }] }),
  ], { rules: [{ name: 'r', to: 'a', parallel: 2, maxActive: 1 }], agents: { a: {} } }), 'rule-max-active');
});

test('空槽归因：agent.maxActive 已满 → agent-max-active；缺 agent 的运行按规则 to 计入', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }, { name: 'other', to: 'a' }];
  const agents = { a: { maxActive: 1 } };
  assert.equal(reasonOf([
    claimed(1, 'other', { agent: 'a' }),
    queued(2, 'r', { events: [{ subject: 'pr-2' }] }),
  ], { rules, agents }), 'agent-max-active');
  assert.equal(reasonOf([
    claimed(1, 'other'),
    queued(2, 'r', { events: [{ subject: 'pr-2' }] }),
  ], { rules, agents }), 'agent-max-active', 'claimed run 不带 agent 时按规则 to 计入该 Agent 的占用');
});

test('空槽归因：parallel>1 时同 subject 串行（lane-busy），不同 subject 仍可派发', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const sameLane = [
    claimed(1, 'r', { agent: 'a', events: [{ subject: 'pr-1' }] }),
    queued(2, 'r', { events: [{ subject: 'pr-1' }] }),
  ];
  const otherLane = [
    claimed(1, 'r', { agent: 'a', events: [{ subject: 'pr-1' }] }),
    queued(2, 'r', { events: [{ subject: 'pr-2' }] }),
  ];
  assert.equal(reasonOf(sameLane, { rules, agents }), 'lane-busy', '同一 subject 仍须串行，不能因为开了 parallel 就放行为可派');
  assert.equal(reasonOf(otherLane, { rules, agents }), 'dispatchable-pending', '不同 subject 在同规则 parallel 下可并行');
});

test('空槽归因：多条排队取最高频闸门，同数时按更靠前的闸门', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  assert.equal(reasonOf([
    claimed(1, 'r', { agent: 'a', events: [{ subject: 'pr-1' }] }),
    queued(2, 'r', { events: [{ subject: 'pr-1' }] }),
    queued(3, 'r', { events: [{ subject: 'pr-2' }] }),
  ], { rules, agents }), 'lane-busy', '同 subject 被 lane 挡住占多数');
  assert.equal(reasonOf([
    queued(1, 'g'),
    queued(2, 'r', { notBefore: '2027-01-01T00:05:00.000Z' }),
  ], { rules: [{ name: 'g' }, ...rules], agents }), 'no-agent', '各 1 条时按闸门顺序取更早命中的缺 Agent');
  assert.equal(reasonOf([
    queued(2, 'r', { notBefore: '2027-01-01T00:05:00.000Z' }),
    queued(1, 'g'),
  ], { rules: [{ name: 'g' }, ...rules], agents }), 'not-before', '各 1 条时取先出现的那条排队轮次的闸门');
});

test('空槽归因：Hub 只给 lines[].paused 时也认暂停；两条来源冲突时以 pauses 为准', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const runs = [queued(1, 'r', { events: [{ subject: 'x-1' }] })];
  const viaLines = buildCapacityStatus({ now: NOW, runs, lines: [{ name: 'r', paused: { until: null } }] },
    { workerCapacity: 5, rules, agents });
  assert.equal(viaLines.emptySlotReason, 'paused', 'lines[].paused 是 Hub 响应里的暂停事实，不能漏读');
  const resumed = buildCapacityStatus({
    now: NOW,
    runs,
    lines: [{ name: 'r', paused: { until: null } }],
    pauses: [{ name: 'r', until: '2026-12-31T23:00:00.000Z' }],
  }, { workerCapacity: 5, rules, agents });
  assert.equal(resumed.emptySlotReason, 'dispatchable-pending', 'pauses 是权威来源，已恢复时不得再用 lines 兜底判成暂停');
});

test('空槽归因：优先用 Hub run 自带的 lane 判同 subject 串行', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const shared = buildCapacityStatus({
    now: NOW,
    runs: [claimed(1, 'r', { agent: 'a', lane: 'pr-1' }), queued(2, 'r', { lane: 'pr-1' })],
  }, { workerCapacity: 5, rules, agents });
  assert.equal(shared.emptySlotReason, 'lane-busy', '不带 events 的 run 也要按 lane 认串行，不能退化成可派发');
  const conflicting = buildCapacityStatus({
    now: NOW,
    runs: [
      claimed(1, 'r', { agent: 'a', lane: 'pr-1', events: [{ subject: 'pr-9' }] }),
      queued(2, 'r', { lane: 'pr-1', events: [{ subject: 'pr-9' }] }),
    ],
  }, { workerCapacity: 5, rules, agents });
  assert.equal(conflicting.emptySlotReason, 'lane-busy', 'lane 与事件 subject 不一致时以 Hub 的 lane 为准');
  const freeLane = buildCapacityStatus({
    now: NOW,
    runs: [claimed(1, 'r', { agent: 'a', lane: 'pr-1' }), queued(2, 'r', { lane: 'pr-2' })],
  }, { workerCapacity: 5, rules, agents });
  assert.equal(freeLane.emptySlotReason, 'dispatchable-pending', '不同 lane 仍可并行');
});

// ── F8：并列原因计数 reasonCounts + 连续两次可派空闲才报异常 ──

test('reasonCounts：并列原因逐条计数，不再被单一主原因遮蔽', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: { maxActive: 1 } };
  const status = buildCapacityStatus({
    now: NOW,
    runs: [
      claimed(1, 'r', { agent: 'a', lane: 'x' }),
      queued(2, 'r', { lane: 'x' }),
      queued(3, 'r', { lane: 'y' }),
    ],
  }, { workerCapacity: 5, rules, agents, anomalyTracker: createEmptySlotAnomalyTracker() });
  assert.equal(status.emptySlotReason, 'lane-busy', '主原因保持最高计数兼容口径');
  assert.deepEqual(status.reasonCounts, { 'lane-busy': 1, 'agent-max-active': 1 }, '并列原因都要计数');
});

test('F8 防单原因遮蔽：lane-busy 占多数但并存 dispatchable-pending 时，连续两次快照仍报异常', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 3 }];
  const agents = { a: {} };
  const tracker = createEmptySlotAnomalyTracker();
  const runs = [
    claimed(1, 'r', { agent: 'a', lane: 'pr-1' }),
    queued(2, 'r', { lane: 'pr-1' }),
    queued(3, 'r', { lane: 'pr-1' }),
    queued(4, 'r', { lane: 'pr-2' }),
  ];
  const first = buildCapacityStatus({ seq: 1, now: '2027-01-01T00:00:00.000Z', runs }, { workerCapacity: 5, rules, agents, anomalyTracker: tracker });
  assert.equal(first.emptySlotReason, 'lane-busy', '最高频原因保持向后兼容');
  assert.deepEqual(first.reasonCounts, { 'lane-busy': 2, 'dispatchable-pending': 1 });
  assert.equal(Boolean(first.emptySlotAnomaly), false, '单次快照不报异常');

  const second = buildCapacityStatus({ seq: 2, now: '2027-01-01T00:00:30.000Z', runs }, { workerCapacity: 5, rules, agents, anomalyTracker: tracker });
  assert.equal(second.emptySlotReason, 'lane-busy');
  assert.equal(second.emptySlotAnomaly, true, '连续两次并存 dispatchable-pending 必须报异常，不能被 lane-busy 遮蔽');
});

test('可派空闲异常：同一次快照重复渲染不误计成两次，连续两次不同快照才报异常', () => {
  resetEmptySlotAnomalyTracking();
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const runs = [claimed(1, 'r', { agent: 'a', lane: 'pr-1' }), queued(2, 'r', { lane: 'pr-2' })];
  const options = { workerCapacity: 5, rules, agents };

  const first = buildCapacityStatus({ seq: 10, now: '2027-01-01T00:00:00.000Z', runs }, options);
  assert.equal(first.emptySlotReason, 'dispatchable-pending');
  assert.equal(Boolean(first.emptySlotAnomaly), false, '首次快照不报异常');

  // 模拟同一快照被 onTick 与 GET /api/state 重复读取：seq+now 相同不得误报
  const sameSnapAgain = buildCapacityStatus({ seq: 10, now: '2027-01-01T00:00:00.000Z', runs }, options);
  assert.equal(Boolean(sameSnapAgain.emptySlotAnomaly), false, '同一快照重复读取不重复计次');

  const second = buildCapacityStatus({ seq: 10, now: '2027-01-01T00:00:30.000Z', runs }, options);
  assert.equal(second.emptySlotReason, 'dispatchable-pending');
  assert.equal(second.emptySlotAnomaly, true, '连续第二次不同快照仍可派空闲才报异常');
  resetEmptySlotAnomalyTracking();
});

test('可派空闲异常：中间隔一次其他原因或 unverified，计数中断不报异常', () => {
  const rules = [{ name: 'r', to: 'a', parallel: 2 }];
  const agents = { a: {} };
  const tracker = createEmptySlotAnomalyTracker();
  const options = { workerCapacity: 5, rules, agents, anomalyTracker: tracker };
  const idleRuns = [claimed(1, 'r', { agent: 'a', lane: 'pr-1' }), queued(2, 'r', { lane: 'pr-2' })];
  const blockedRuns = [claimed(1, 'r', { agent: 'a', lane: 'pr-1' }), queued(2, 'r', { lane: 'pr-1' })];

  buildCapacityStatus({ seq: 1, now: '2027-01-01T00:00:00.000Z', runs: idleRuns }, options);
  const interrupted = buildCapacityStatus({ seq: 2, now: '2027-01-01T00:00:30.000Z', runs: blockedRuns }, options);
  assert.equal(interrupted.emptySlotReason, 'lane-busy');
  assert.equal(Boolean(interrupted.emptySlotAnomaly), false);
  const resumed = buildCapacityStatus({ seq: 3, now: '2027-01-01T00:01:00.000Z', runs: idleRuns }, options);
  assert.equal(Boolean(resumed.emptySlotAnomaly), false, '中断后重新计次，单次不报');

  // unverified / 缺失规则不得进入异常计数，连续多次也不误报
  const unv1 = buildCapacityStatus({ seq: 4, now: '2027-01-01T00:01:30.000Z', runs: idleRuns }, { workerCapacity: 5, rules: [], anomalyTracker: tracker });
  assert.equal(unv1.emptySlotReason, 'unverified');
  assert.equal(unv1.reasonCounts, undefined);
  assert.equal(Boolean(unv1.emptySlotAnomaly), false);
  const unv2 = buildCapacityStatus({ seq: 5, now: '2027-01-01T00:02:00.000Z', runs: idleRuns }, { workerCapacity: 5, rules: [], anomalyTracker: tracker });
  assert.equal(Boolean(unv2.emptySlotAnomaly), false, '连续 unverified 不误报异常');
});
