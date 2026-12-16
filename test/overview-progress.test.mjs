import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadDagProgress, buildDagProgressView, mergeDagProgress } from '../src/overview-progress.mjs';

const plan = [
  { id: 'a', title: 'A 节点', depends_on: [], contract: { files: ['x.mjs'], output: 'o' } },
  { id: 'b', title: 'B 节点', depends_on: ['a'] },
  { id: 'c', title: 'C 节点', depends_on: ['a'] },
  { id: 'integration-review', title: '终审', depends_on: ['b', 'c'], integration_review: true },
];
const root = (over = {}) => ({
  runId: 'dagrun-1', nodeId: '__root__', role: 'root', project: '/p/proj', planId: 'plan-1', status: 'running',
  createdAt: '2026-11-29T01:00:00.000Z', updatedAt: '2026-11-29T02:00:00.000Z', nodes: plan,
  publish: { nodes: { a: { state: 'accepted', slot: 1 }, b: { state: 'dev', slot: 2, branch: 'feat/b' }, c: { state: 'review' } } },
  ...over,
});
const dirWith = files => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), 'ovp-')), 'dag-runs');
  mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  return dir;
};

test('large progress scans yield to the event loop and share overlapping reads', async () => {
  const files = { 'active.json': root() };
  for (let i = 0; i < 400; i++) files[`history-${i}.json`] = root({ runId: `history-${i}`, status: 'done' });
  const options = { directory: dirWith(files) };
  const first = Promise.resolve(loadDagProgress(options));
  const second = Promise.resolve(loadDagProgress(options));
  const completed = await Promise.race([
    first.then(() => 'scan'),
    new Promise(resolve => setImmediate(() => resolve('event-loop'))),
  ]);
  assert.equal(completed, 'event-loop', 'the scan must yield before it completes');
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one, two, 'simultaneous requests share the scan result');
  assert.deepEqual(one.runs.map(run => run.runId), ['dagrun-1']);
});

test('aggregates an active run into a progress-view shaped dag view', () => {
  const view = buildDagProgressView(root());
  assert.equal(view.kind, 'dag');
  assert.equal(view.runId, 'dagrun-1');
  assert.equal(view.project, '/p/proj');
  assert.equal(view.nodes.length, 4);
  assert.deepEqual(view.nodes.map(n => n.wave), [1, 2, 2, 3]);
  assert.equal(view.nodes[0].status.kind, 'done');
  assert.equal(view.nodes[1].status.kind, 'active');
  assert.equal(view.nodes[2].status.kind, 'review');
  assert.equal(view.nodes[3].status.kind, 'pending');
  // (1 + .5 + .75 + 0) / 4
  assert.equal(view.percent, 56);
  assert.equal(view.extra.current.id, 'b');
  assert.equal(view.extra.currentWave, 2);
  assert.equal(view.extra.totalWaves, 3);
  assert.equal(view.status.kind, 'active');
  assert.ok(view.title.includes('proj'));
});

// 2026-11-30 主人定：已完结 DAG run 收进「已归档」（/api/archive），不再滞留项目任务进度区；
// 与 App 端 2026-11-25 口径一致（活跃项直接展示环，完成的收进已归档）。
test('loadDagProgress keeps only active runs; finished runs live in the archive instead', async () => {
  const files = { 'live.json': root({ runId: 'live' }) };
  for (let i = 0; i < 8; i += 1) {
    files[`d${i}.json`] = root({ runId: `d${i}`, status: 'done', updatedAt: `2026-11-2${i}T00:00:00.000Z` });
  }
  files['cancelled.json'] = root({ runId: 'cxl', status: 'cancelled', updatedAt: '2026-11-29T09:00:00.000Z' });
  const result = await loadDagProgress({ directory: dirWith(files) });
  assert.equal(result.degraded, false);
  assert.deepEqual(result.runs.map(r => r.runId), ['live'], '已完结（done/cancelled）run 一律不进进度区');
});

test('ignores non-root node runs, skips corrupt files and counts them', async () => {
  const dir = dirWith({
    'ok.json': root(),
    'node.json': { runId: 'n1', nodeId: 'a', role: 'dev', project: '/p/proj', status: 'done' },
    'bad.json': '{not json',
    'noid.json': { nodeId: '__root__' },
    '.tmp.json': root({ runId: 'tmp' }),
    'readme.txt': 'x',
  });
  const result = await loadDagProgress({ directory: dir });
  assert.deepEqual(result.runs.map(r => r.runId), ['dagrun-1']);
  assert.equal(result.skipped, 2);
  assert.equal(result.degraded, false);
});

test('missing directory degrades without throwing', async () => {
  const result = await loadDagProgress({ directory: path.join(tmpdir(), 'ovp-nonexistent-xyz', 'dag-runs') });
  assert.deepEqual(result.runs, []);
  assert.equal(result.degraded, true);
  assert.match(result.reason, /不可读|缺失/);
  const none = await loadDagProgress({ directory: '' });
  assert.equal(none.degraded, true);
});

test('output is whitelisted: no directory path, no authorization snapshot, no raw run fields', async () => {
  const dir = dirWith({ 'r.json': root({ authorizationSnapshot: { secret: 'S3CR3T' }, remoteUrl: 'https://tok@example.com/r.git', leaked: '/very/private/path' }) });
  const result = await loadDagProgress({ directory: dir });
  const json = JSON.stringify(result);
  assert.ok(!json.includes(dir), 'run directory must not leak');
  assert.ok(!json.includes('S3CR3T'));
  assert.ok(!json.includes('tok@example.com'));
  assert.ok(!json.includes('/very/private/path'));
  assert.ok(!('detail' in result.runs[0].extra));
});

test('cache honours TTL and refreshes afterwards', async () => {
  const dir = dirWith({ 'r.json': root() });
  let t = 1000;
  const now = () => t;
  const first = await loadDagProgress({ directory: dir, now });
  writeFileSync(path.join(dir, 'r2.json'), JSON.stringify(root({ runId: 'second' })));
  assert.equal((await loadDagProgress({ directory: dir, now })).runs.length, first.runs.length, 'within TTL: cached');
  t += 60_000;
  assert.equal((await loadDagProgress({ directory: dir, now })).runs.length, 2, 'after TTL: refreshed');
});

test('blocked and cancelled node states map to blocked/pending kinds; blocked run is flagged', () => {
  const view = buildDagProgressView(root({ status: 'blocked_unknown', publish: { nodes: { a: { state: 'blocked', blockedReason: '依赖缺失' }, b: { state: 'cancelled' } } } }));
  assert.equal(view.nodes[0].status.kind, 'blocked');
  assert.equal(view.nodes[1].status.kind, 'pending');
  assert.equal(view.status.kind, 'blocked');
  assert.match(view.nodes[0].summary, /依赖缺失/);
});

test('mergeDagProgress keeps serial fields untouched and adds dagRuns + dagRunsMeta', async () => {
  const serial = { chains: [{ sourceFile: 'a-serial.json' }], errors: ['x'] };
  const merged = await mergeDagProgress(serial, { directory: dirWith({ 'r.json': root() }) });
  assert.deepEqual(merged.chains, serial.chains);
  assert.deepEqual(merged.errors, serial.errors);
  assert.equal(merged.dagRuns.length, 1);
  assert.deepEqual(merged.dagRunsMeta, { skipped: 0, degraded: false, reason: null });
  assert.ok(!('dagRuns' in serial), 'input is not mutated');
});

test('mergeDagProgress degrades to serial-only with an honest note when the directory is missing', async () => {
  const serial = { chains: [], errors: [] };
  const merged = await mergeDagProgress(serial, { directory: path.join(tmpdir(), 'ovp-missing-abc', 'dag-runs') });
  assert.deepEqual(merged.dagRuns, []);
  assert.equal(merged.dagRunsMeta.degraded, true);
  assert.ok(merged.dagRunsMeta.reason);
  assert.deepEqual(merged.chains, []);
});

test('mergeDagProgress never throws even if the loader fails', async () => {
  const merged = await mergeDagProgress({ chains: [], errors: [] }, { directory: {} });
  assert.equal(merged.dagRunsMeta.degraded, true);
});
