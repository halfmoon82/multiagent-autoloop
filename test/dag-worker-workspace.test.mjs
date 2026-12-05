import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { resolveDagWorkerContext } from '../src/console-acp-worker.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';

test('DAG event uses only the claimed root instance slot and rejects stale or forged worktrees', t => {
  const root = mkdtempSync(path.resolve('.dag-worker-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const mirror = path.join(root, 'controller-mirror');
  const parent = store.createRun({ project, mirrorPath: mirror, planId: 'plan', planDigest: 'digest', nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] });
  const node = store.createNodeRun(parent.runId, { nodeId: 'a', role: 'dev' });
  const claimed = store.claim(node.runId, { slot: 1 });
  const worktree = path.join(mirror, '.worktrees', `dag-${parent.runId}-slot-1`);
  mkdirSync(path.join(worktree, '.git'), { recursive: true });
  const context = { project, rootRunId: parent.runId, runId: claimed.runId, nodeId: 'a', role: 'dev', generation: claimed.generation, attempt: claimed.attempt, slot: 1, worktree, expectedAdvanceId: claimed.expectedAdvanceId };
  assert.equal(resolveDagWorkerContext({ root }, context), worktree);
  assert.throws(() => resolveDagWorkerContext({ root }, { ...context, worktree: project }), /工作区|worktree/);
  assert.throws(() => resolveDagWorkerContext({ root }, { ...context, expectedAdvanceId: 'stale' }), /过期|stale/);
  store.cancel(parent.runId);
  assert.throws(() => resolveDagWorkerContext({ root }, context), /取消|终结|terminal/);
});
