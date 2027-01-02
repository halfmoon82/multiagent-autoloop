import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { runExtendedSchedActions } from '../scripts/sched-action.mjs';

const PROJECT = '/project/a';
const OTHER_PROJECT = '/project/b';
const SESSION = 'c48ac214-4fca-4a34-89d1-60fe8e9e420b';
const OTHER_SESSION = '11111111-2222-4333-8444-555555555555';

function command(action, subject = 'scheduling:' + SESSION, eventId = 'cancel-event') {
  return { events: [{ id: eventId, type: 'sched.command', subject, detail: JSON.stringify(action) }] };
}

async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'scheduling-cancel-'));
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rootRun = store.createRun({
    project: PROJECT, planId: 'plan-one', planDigest: 'a'.repeat(64),
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'one', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/one.mjs'] } }],
  });
  store.updateRun(rootRun.runId, { publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', sessionId: SESSION, project: PROJECT } } });
  const archive = new SessionArchive(root);
  await archive.save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  return { root, store, rootRun, archive };
}

test('dag.cancel requires the exact active same-project scheduling subject and persists idempotency across restart', async () => {
  const f = await fixture();
  const calls = [];
  const fetch = async (pathname, options) => { calls.push([pathname, options]); return { runId: f.rootRun.runId, publish: { cancelRequested: true } }; };
  const context = command({ action: 'dag.cancel', runId: f.rootRun.runId });
  const first = await runExtendedSchedActions({ context, root: f.root, store: f.store, fetch });
  assert.equal(first.results[0].ok, true);
  assert.deepEqual(calls, [['/api/dag-runs/' + f.rootRun.runId + '/cancel', { body: {} }]]);
  assert.equal(first.results[0].result.sessionId, SESSION);
  const restarted = createRunStore({ directory: path.join(f.root, 'dag-runs') });
  const retry = await runExtendedSchedActions({ context, root: f.root, store: restarted, fetch });
  assert.equal(calls.length, 1);
  assert.equal(retry.skipped[0].reason, '已处理（幂等）');
  assert.equal(existsSync(path.join(f.root, 'sched-actions-processed')), true);
});

test('dag.cancel rejects missing, inactive, and cross-project session proof without calling the console', async () => {
  const f = await fixture();
  const calls = [];
  const fetch = async () => { calls.push(true); return {}; };
  const noSubject = await runExtendedSchedActions({ context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, 'dag:unbound', 'no-subject'), root: f.root, store: f.store, fetch });
  assert.match(noSubject.results[0].result.error, /scheduling/);
  await f.archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: OTHER_PROJECT, endStatus: 'active', messages: [] });
  const crossProject = await runExtendedSchedActions({ context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, 'scheduling:' + OTHER_SESSION, 'cross-project'), root: f.root, store: f.store, fetch });
  assert.match(crossProject.results[0].result.error, /another project/);
  await f.archive.save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'closed', messages: [] });
  const closed = await runExtendedSchedActions({ context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, undefined, 'closed'), root: f.root, store: f.store, fetch });
  assert.match(closed.results[0].result.error, /no longer active/);
  assert.equal(calls.length, 0);
});

test('dag.cancel rejects bad IDs and leaves console timeout retryable', async () => {
  const f = await fixture();
  const invalid = await runExtendedSchedActions({ context: command({ action: 'dag.cancel', runId: '../rules' }, undefined, 'invalid'), root: f.root, store: f.store, fetch: async () => assert.fail('must not call console') });
  assert.equal(invalid.results[0].permanent, true);
  assert.match(invalid.results[0].result.error, /invalid runId/);
  const timeout = new Error('request timed out'); timeout.status = 504;
  const retryable = await runExtendedSchedActions({ context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, undefined, 'timeout'), root: f.root, store: f.store, fetch: async () => { throw timeout; } });
  assert.equal(retryable.results[0].ok, false);
  assert.equal(retryable.results[0].permanent, false);
});


test('dag.cancel rejects a node run and never exposes the root cancellation endpoint', async () => {
  const f = await fixture();
  const node = f.store.createNodeRun(f.rootRun.runId, { nodeId: 'one', role: 'dev' });
  const attempted = [];
  const out = await runExtendedSchedActions({
    context: command({ action: 'dag.cancel', runId: node.runId }, undefined, 'node-run'),
    root: f.root,
    store: f.store,
    fetch: async pathname => { attempted.push(pathname); return {}; },
  });
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].permanent, true);
  assert.match(out.results[0].result.error, /not a DAG root/);
  assert.deepEqual(attempted, []);
});


test('dag.cancel rejects another active scheduling session in the same project without exact ownership proof', async () => {
  const f = await fixture();
  await f.archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  const calls = [];
  const out = await runExtendedSchedActions({
    context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, 'scheduling:' + OTHER_SESSION, 'wrong-owner'),
    root: f.root,
    store: f.store,
    fetch: async pathname => { calls.push(pathname); return {}; },
  });
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].permanent, true);
  assert.match(out.results[0].result.error, /not proven to belong/);
  assert.deepEqual(calls, []);
});

test('dag.cancel fails closed when the root lacks a scheduling-session ownership record', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'scheduling-cancel-unbound-'));
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rootRun = store.createRun({
    project: PROJECT, planId: 'plan-unbound', planDigest: 'b'.repeat(64),
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'one', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/one.mjs'] } }],
  });
  await new SessionArchive(root).save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  const calls = [];
  const out = await runExtendedSchedActions({
    context: command({ action: 'dag.cancel', runId: rootRun.runId }, undefined, 'unbound-root'),
    root,
    store,
    fetch: async pathname => { calls.push(pathname); return {}; },
  });
  assert.equal(out.results[0].ok, false);
  assert.equal(out.results[0].permanent, true);
  assert.match(out.results[0].result.error, /not proven to belong/);
  assert.deepEqual(calls, []);
});

test('dag.cancel follows the frozen owner continuation rather than any active same-project session', async () => {
  const f = await fixture();
  await f.archive.save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'closed', messages: [] });
  await f.archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', continuedFrom: SESSION, messages: [] });
  const calls = [];
  const out = await runExtendedSchedActions({
    context: command({ action: 'dag.cancel', runId: f.rootRun.runId }, `scheduling:${OTHER_SESSION}`, 'continued-owner'),
    root: f.root, store: f.store, fetch: async pathname => { calls.push(pathname); return {}; },
  });
  assert.equal(out.results[0].ok, true);
  assert.equal(calls.length, 1);
});
