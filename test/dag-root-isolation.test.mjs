import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE, effectiveAttempt, belongsToRoot } from '../src/dag-run.mjs';
import { createDagService, mobileDagSummaries } from '../src/dag-service.mjs';
import { createController } from '../src/dag-controller.mjs';
import { FakeHub, fakeRt, fakeWip, fakePublisher, mkNode } from './dag-fakes.mjs';

const input = { project: 'p', planId: 'plan', planDigest: 'd', nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] };
function fixture(t, prefix = 'isolation') {
  mkdirSync('test-results', { recursive: true });
  const directory = mkdtempSync(path.resolve(`test-results/${prefix}-`));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return createRunStore({ directory });
}

test('DAG display uses a fresh verified snapshot for the list and details', async t => {
  const store = fixture(t);
  const root = store.createRun(input);
  const node = store.createNodeRun(root.runId, { nodeId: 'a', role: 'dev' });
  const service = createDagService({ store });
  const expected = service.list();
  const expectedDetail = service.get(root.runId);
  store.listRuns = () => assert.fail('Display must not use the synchronous directory scan');
  const snapshot = await service.readSnapshot();
  assert.deepEqual(snapshot.list(), expected);
  assert.deepEqual(snapshot.get(root.runId), expectedDetail);
  store.updateRun(node.runId, { hub: { hubRun: 12 } });
  assert.equal((await service.readSnapshot()).get(root.runId).nodeRuns[0].hub.hubRun, 12);
  assert.deepEqual(snapshot.get(root.runId).nodeRuns[0].hub, expectedDetail.nodeRuns[0].hub);
  writeFileSync(path.join(store.directory, 'damaged.json'), '{}');
  await assert.rejects(service.readSnapshot(), { code: 'CORRUPT_STATE' });
});

test('cancelled root cannot be revived through completed child retries or new nodes', t => {
  const store = fixture(t);
  const old = store.createRun(input);
  const child = store.createNodeRun(old.runId, { nodeId: 'a', role: 'dev' });
  store.claim(child.runId, { slot: 1 });
  const claimed = store.getRun(child.runId);
  const receipt = { advanceId: claimed.expectedAdvanceId, runId: child.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
  store.advance(child.runId, receipt);
  store.cancel(old.runId);
  const current = store.createRun(input);
  assert.throws(() => store.createAttempt(child.runId), e => e.code === 'DAG_TERMINAL');
  assert.throws(() => store.createNodeRun(old.runId, { nodeId: 'other', role: 'dev' }), e => e.code === 'DAG_TERMINAL');
  assert.equal(store.advance(child.runId, receipt).verdict, 'duplicate', 'already applied receipt stays idempotent');
  assert.equal(store.getRun(current.runId).status, 'queued');
});

test('controller rerun dispatches fresh generation; old cancellation and receipts cannot change new progress', async t => {
  const store = fixture(t);
  const hub = new FakeHub();
  const old = store.createRun({ ...input, nodes: [mkNode('a')] });
  const make = root => createController({ store, rootRunId: root.runId, hub, rt: fakeRt('p'), wip: fakeWip(), publisher: fakePublisher(), log: () => {} });
  const first = make(old);
  await first.tick();
  const oldChild = store.listRuns().find(r => r.rootRunId === old.runId);
  const late = { advanceId: oldChild.expectedAdvanceId, runId: oldChild.runId, nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'done' };
  first.cancel(); await first.tick();
  assert.equal(store.getRun(old.runId).status, 'cancelled');
  const current = store.createRun({ ...input, nodes: [mkNode('a')] });
  const second = make(current); await second.tick();
  const currentChild = store.listRuns().find(r => r.rootRunId === current.runId);
  assert.equal(currentChild.attempt, 1);
  assert.equal(currentChild.generation, 1);
  assert.equal(store.advance(oldChild.runId, late).verdict, 'stale');
  first.cancel(); await first.tick();
  await second.tick();
  assert.equal(second.snapshot().nodes.a.state, 'dev');
  assert.equal(store.getRun(currentChild.runId).status, 'claimed');
  assert.deepEqual(hub.cancelled, [oldChild.hub.hubRunId]);
  const service = createDagService({ root: store.directory, store });
  assert.deepEqual(service.get(current.runId).nodeRuns.map(r => r.runId), [currentChild.runId]);
  assert.deepEqual(service.get(old.runId).nodeRuns.map(r => r.runId), [oldChild.runId]);
});

test('ambiguous legacy children are not charged to either same-plan instance', () => {
  const old = { runId: 'old', nodeId: ROOT_NODE, project: 'p', planId: 'plan' };
  const current = { ...old, runId: 'current' };
  const legacy = { runId: 'legacy', nodeId: 'a', role: 'dev', project: 'p', planId: 'plan', usage: { cost: 99 } };
  assert.equal(belongsToRoot(legacy, old, [old, current, legacy]), false);
  const summaries = mobileDagSummaries([old, current], [legacy]);
  for (const summary of summaries) assert.doesNotMatch(summary.usageText, /99/);
});

test('explicit roots isolate usage and waiting budgets even with identical node and attempt numbers', () => {
  const old = { runId: 'old', nodeId: ROOT_NODE, project: 'p', planId: 'plan' };
  const current = { ...old, runId: 'current' };
  const children = [
    { runId: 'old-a', project: 'p', planId: 'plan', rootRunId: 'old', nodeId: 'a', role: 'dev', generation: 1, attempt: 1, outcome: 'waiting', usage: { cost: 99 } },
    { runId: 'new-a', project: 'p', planId: 'plan', rootRunId: 'current', nodeId: 'a', role: 'dev', generation: 1, attempt: 2, usage: { cost: 2 } },
  ];
  assert.equal(effectiveAttempt([old, current, ...children], children[1]), 2);
  const summaries = mobileDagSummaries([old, current], children);
  assert.match(summaries[0].usageText, /99/);
  assert.doesNotMatch(summaries[1].usageText, /99/);
  assert.match(summaries[1].usageText, /2.00/);
});

test('legacy supersedes attribution remains usable but cycles and missing predecessors fail closed', () => {
  const root = { runId: 'root', project: 'p', planId: 'plan', nodeId: ROOT_NODE };
  const node = { runId: 'a1', project: 'p', planId: 'plan', nodeId: 'a', rootRunId: 'root' };
  const retry = { ...node, runId: 'a2', rootRunId: undefined, supersedes: 'a1' };
  assert.equal(belongsToRoot(retry, root, [root, node, retry]), true);
  assert.equal(belongsToRoot({ ...retry, supersedes: 'absent' }, root, [root]), false);
  const cycle = { ...retry, supersedes: 'a2' };
  assert.equal(belongsToRoot(cycle, root, [root, cycle]), false);
});

test('legacy root retries count waiting history and reject stale ancestors', t => {
  mkdirSync('test-results', { recursive: true });
  const directory = mkdtempSync(path.resolve('test-results/root-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createRunStore({ directory });
  const root = store.createRun({ project: 'p', planId: 'plan', planDigest: 'd', nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] });
  store.claim(root.runId, { slot: 1 });
  const claimed = store.getRun(root.runId);
  store.advance(root.runId, { advanceId: claimed.expectedAdvanceId, runId: root.runId, nodeId: ROOT_NODE, role: 'dev', generation: 1, attempt: 1, outcome: 'waiting' });
  const next = store.createAttempt(root.runId);
  assert.equal(effectiveAttempt(store.listRuns(), next), 1);
  assert.throws(() => store.createAttempt(root.runId), e => e.code === 'STALE_RUN');
  const child = store.createNodeRun(next.runId, { nodeId: 'child-of-root-retry', role: 'dev' });
  const retriedChild = store.createAttempt(child.runId);
  assert.equal(retriedChild.rootRunId, root.runId, 'active root retry must own child retries under its stable instance identity');
});

test('old instance slot-release cannot release a newer instance holder', async t => {
  mkdirSync('test-results', { recursive: true });
  const directory = mkdtempSync(path.resolve('test-results/root-slot-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createRunStore({ directory });
  const input = { project: 'p', planId: 'plan', planDigest: 'd', nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] };
  const old = store.createRun(input); store.cancel(old.runId);
  const current = store.createRun(input);
  const child = store.createNodeRun(current.runId, { nodeId: 'a', role: 'dev' });
  store.claim(child.runId, { slot: 1 });
  const service = createDagService({ root: directory, store, now: () => 200000000, hubEvidence: async () => ({ workerOnline: false, offlineSince: 1 }) });
  await assert.rejects(() => service.slotRelease(old.runId, 1, { processGroupVerified: true }), e => e.status === 404);
  assert.equal(store.getRun(child.runId).status, 'claimed');
});

test('same-plan rerun creates fresh children and retains root identity across retries', t => {
  mkdirSync('test-results', { recursive: true });
  const directory = mkdtempSync(path.resolve('test-results/root-isolation-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = createRunStore({ directory });
  const input = { project: 'demo', planId: 'same-plan', planDigest: 'digest', nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] };
  const old = store.createRun(input);
  const oldChild = store.createNodeRun(old.runId, { nodeId: 'one', role: 'dev' });
  store.cancel(oldChild.runId);
  store.cancel(old.runId);
  const root = store.createRun(input);
  const child = store.createNodeRun(root.runId, { nodeId: 'one', role: 'dev' });
  assert.equal(child.rootRunId, root.runId);
  assert.equal(child.generation, 1);
  assert.equal(child.attempt, 1);
  const retry = store.createAttempt(child.runId, { reason: 'fixture-recovery' });
  assert.equal(retry.rootRunId, root.runId);
  assert.equal(retry.attempt, 2);
  assert.equal(store.getRun(oldChild.runId).status, 'cancelled');
  assert.equal(store.getRun(old.runId).status, 'cancelled');
});
