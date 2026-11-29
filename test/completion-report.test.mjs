import test from 'node:test';
import assert from 'node:assert/strict';
import { CardNotifier } from '../src/notifier.mjs';
import { buildProgressEvent } from '../src/dag-stall.mjs';
import {
  isChainDoneEvent, buildChainDoneNotification, formatCompletionReport, badgeCount,
} from '../mobile/src/features/notifications/index.mjs';

const chain = (over = {}) => ({
  type: 'dag.chain.complete', runId: 'run-1', planId: 'plan-a', planName: '完成汇报机制', project: '/w/demo',
  nodes: [{ nodeId: 'n1', prUrl: 'https://github.com/o/r/pull/9', tests: 'npm test 全绿 120/120' }],
  artifacts: [{ path: '/out/app.apk', sha256: 'abc123' }],
  rework: [{ nodeId: 'n1', note: 'review 退回 1 次' }],
  ...over,
});

test('chain-complete event → exactly one notification with all report fields; repeat ticks do not resend', async () => {
  const calls = [];
  let events = [];
  const notifier = new CardNotifier({ intervalMs: 60000, fetchState: async () => ({ cards: [] }), fetchNodeEvents: async () => events, notify: d => calls.push(d) });
  await notifier.poll(); // seed
  events = [chain()];
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls.length, 1);
  const n = calls[0];
  assert.equal(n.kind, 'chain-done');
  assert.match(n.title, /整条链/);
  for (const s of ['完成汇报机制', 'n1', 'pull/9', '120/120', '/out/app.apk', 'abc123', 'review 退回 1 次']) assert.ok(n.report.includes(s), `report missing ${s}`);
  assert.equal(n.badgeKey, null);
});

test('chain events present at first poll are seeded, not sent', async () => {
  const calls = [];
  const notifier = new CardNotifier({ intervalMs: 60000, fetchState: async () => ({ cards: [] }), fetchNodeEvents: async () => [chain()], notify: d => calls.push(d) });
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls.length, 0);
});

test('missing fields are reported honestly, not invented', () => {
  const report = formatCompletionReport({ type: 'dag.chain.complete', runId: 'r2' });
  assert.match(report, /无产物/);
  assert.match(report, /未知/);
  assert.match(report, /费用未上报/);
  assert.ok(!/undefined|null/.test(report));
});

test('non-chain events are ignored; notify failure does not break polling', async () => {
  assert.equal(isChainDoneEvent({ type: 'dag.node.advance', outcome: 'done' }), false);
  assert.equal(isChainDoneEvent(null), false);
  assert.equal(buildChainDoneNotification(null), null);
  let events = [];
  const notifier = new CardNotifier({ intervalMs: 60000, fetchState: async () => ({ cards: [] }), fetchNodeEvents: async () => events, notify: () => { throw new Error('boom'); } });
  await notifier.poll();
  events = [chain()];
  await assert.doesNotReject(notifier.poll());
});

test('completion wake instruction requires an owner-readable report', () => {
  const event = buildProgressEvent({ runId: 'r', planId: 'p', status: 'done', project: '/w' }, { progress: [{ nodeId: '__root__', from: 'running', to: 'done' }] });
  const text = JSON.parse(event.detail).text;
  for (const s of ['完成报告', '计划名', '产物路径与校验和', '失败与返工', '调度会话转录', '无产物']) assert.ok(text.includes(s), `wake text missing ${s}`);
});
