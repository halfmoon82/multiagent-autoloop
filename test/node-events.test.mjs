// 节点完成通知的生产数据源：dag-runs 已应用的 done 回执 → 通知事件 → CardNotifier 去重通知。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeDoneEventFromRun, createNodeEventSource } from '../src/node-events.mjs';
import { createConsoleNotifier } from '../src/notifier.mjs';

const doneRun = (over = {}) => ({
  runId: 'run-1', project: '/w/demo', nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'done',
  appliedAdvance: {
    advanceId: 'run-1:n1:dev:1:1',
    result: { outcome: 'done', detail: { prUrl: 'https://github.com/o/r/pull/9', commit: 'abc', tests: 'npm test 全绿' }, receivedAt: '2026-12-02T00:00:00.000Z' },
  },
  ...over,
});

test('done 回执转成通知事件：带 advanceId、runId、nodeId 与白名单交付字段', () => {
  const event = nodeDoneEventFromRun(doneRun());
  assert.equal(event.type, 'dag.node.advance');
  assert.equal(event.outcome, 'done');
  assert.equal(event.advanceId, 'run-1:n1:dev:1:1');
  assert.equal(event.runId, 'run-1');
  assert.equal(event.nodeId, 'n1');
  assert.equal(event.detail.prUrl, 'https://github.com/o/r/pull/9');
});

test('未应用回执、失败、review accepted、根 run、缺 advanceId 都不产生事件', () => {
  assert.equal(nodeDoneEventFromRun(doneRun({ appliedAdvance: null })), null);
  assert.equal(nodeDoneEventFromRun(doneRun({ appliedAdvance: { advanceId: 'x', result: { outcome: 'failed' } } })), null);
  assert.equal(nodeDoneEventFromRun(doneRun({ appliedAdvance: { advanceId: 'x', result: { outcome: 'accepted' } } })), null);
  assert.equal(nodeDoneEventFromRun(doneRun({ nodeId: '__root__' })), null);
  assert.equal(nodeDoneEventFromRun(doneRun({ appliedAdvance: { result: { outcome: 'done' } } })), null);
  assert.equal(nodeDoneEventFromRun(null), null);
});

test('事件源读目录：跳过损坏文件与非 json，缺目录返回空，文件变化后重读', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'node-events-'));
  const source = createNodeEventSource({ directory: dir });
  assert.deepEqual(await createNodeEventSource({ directory: path.join(dir, 'missing') })(), []);
  writeFileSync(path.join(dir, 'a.json'), JSON.stringify(doneRun()));
  writeFileSync(path.join(dir, 'broken.json'), '{not json');
  writeFileSync(path.join(dir, 'a.json.bak'), JSON.stringify(doneRun({ runId: 'bak' })));
  const first = await source();
  assert.equal(first.length, 1);
  assert.equal(first[0].runId, 'run-1');
  writeFileSync(path.join(dir, 'b.json'), JSON.stringify(doneRun({ runId: 'run-2', nodeId: 'n2', appliedAdvance: { advanceId: 'run-2:n2:dev:1:1', result: { outcome: 'done' } } })));
  assert.equal((await source()).length, 2);
});

test('生产装配：新完成的节点触发一条通知，重复轮询不重发，首次存量只做种子', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'node-notify-'));
  const dir = path.join(root, 'dag-runs');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'old.json'), JSON.stringify(doneRun({ runId: 'old', nodeId: 'n0', appliedAdvance: { advanceId: 'old:n0:dev:1:1', result: { outcome: 'done' } } })));
  const calls = [];
  const notifier = createConsoleNotifier({
    config: { root }, intervalMs: 60000, fetchState: async () => ({ cards: [] }), fetchSessions: async () => [], routing: null,
    notify: d => calls.push(d),
  });
  await notifier.poll(); // seed：存量不通知
  assert.equal(calls.length, 0);
  writeFileSync(path.join(dir, 'new.json'), JSON.stringify(doneRun()));
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'node-done');
  assert.equal(calls[0].nodeId, 'n1');
});
