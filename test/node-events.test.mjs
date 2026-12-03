// 节点完成通知的生产数据源：只在节点真正完成（根 run 的 PR 已合并）时产出事件，
// 重试/换打法/被取代 PR 产生的子 run done 回执一律不通知。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { nodeDoneEventsFromRoot, createNodeEventSource } from '../src/node-events.mjs';
import { createConsoleNotifier } from '../src/notifier.mjs';

const merged = (nodeId, over = {}) => ({ prUrl: `https://github.com/o/r/pull/${nodeId}`, nodeId, state: 'merged', mergeCommit: `sha-${nodeId}`, mergedAt: '2026-12-02T00:00:00.000Z', ...over });
const root = (prs = [], over = {}) => ({
  runId: 'root-1', project: '/w/demo', nodeId: '__root__', role: 'dev', status: 'running',
  nodes: [{ id: 'n1', title: '设备绑定' }, { id: 'n2', title: '扫码' }], prs, ...over,
});
// 子 run：dev 的 done 回执只是一轮交付，不是节点完成。
const childDoneRun = (over = {}) => ({
  runId: 'child-1', project: '/w/demo', nodeId: 'n1', role: 'dev', generation: 1, attempt: 1, status: 'done', outcome: 'done',
  appliedAdvance: { advanceId: 'child-1:n1:dev:1:1', result: { outcome: 'done', detail: { prUrl: 'https://github.com/o/r/pull/9' } } },
  prs: [], ...over,
});

test('只有已合并 PR 才产出节点完成事件：带 runId、nodeId、标题、PR 与合并 commit', () => {
  const events = nodeDoneEventsFromRoot(root([merged('n1')]));
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.type, 'dag.node.advance');
  assert.equal(event.outcome, 'done');
  assert.equal(event.runId, 'root-1');
  assert.equal(event.nodeId, 'n1');
  assert.equal(event.advanceId, 'root-1:n1:accepted:sha-n1');
  assert.match(event.summary, /设备绑定/);
  assert.equal(event.detail.prUrl, 'https://github.com/o/r/pull/n1');
  assert.equal(event.detail.commit, 'sha-n1');
});

test('未合并、被取代关闭、缺字段的 PR 与非根 run 都不产生事件', () => {
  assert.deepEqual(nodeDoneEventsFromRoot(root([merged('n1', { state: 'open' })])), []);
  assert.deepEqual(nodeDoneEventsFromRoot(root([merged('n1', { state: 'closed', supersededBy: 'x' })])), []);
  assert.deepEqual(nodeDoneEventsFromRoot(root([merged('n1', { nodeId: '' })])), []);
  assert.deepEqual(nodeDoneEventsFromRoot(root([merged('n1', { prUrl: '' })])), []);
  assert.deepEqual(nodeDoneEventsFromRoot(childDoneRun()), []);
  assert.deepEqual(nodeDoneEventsFromRoot(null), []);
});

test('同一节点被取代 PR + 最终合并 PR：只对合并的那一个通知一次', () => {
  const events = nodeDoneEventsFromRoot(root([
    merged('n1', { prUrl: 'https://github.com/o/r/pull/121', state: 'closed', mergeCommit: undefined }),
    merged('n1', { prUrl: 'https://github.com/o/r/pull/136', mergeCommit: 'final' }),
  ]));
  assert.equal(events.length, 1);
  assert.equal(events[0].detail.prUrl, 'https://github.com/o/r/pull/136');
});

test('事件源读目录：子 run 的多轮 done 不计入；跳过损坏文件与非 json；缺目录返回空；文件变化后重读', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'node-events-'));
  const source = createNodeEventSource({ directory: dir });
  assert.deepEqual(await createNodeEventSource({ directory: path.join(dir, 'missing') })(), []);
  writeFileSync(path.join(dir, 'root.json'), JSON.stringify(root([merged('n1')])));
  for (const attempt of [1, 2, 3]) writeFileSync(path.join(dir, `child-${attempt}.json`), JSON.stringify(childDoneRun({ runId: `child-${attempt}`, attempt })));
  writeFileSync(path.join(dir, 'broken.json'), '{not json');
  writeFileSync(path.join(dir, 'root.json.bak'), JSON.stringify(root([merged('bak')])));
  const first = await source();
  assert.equal(first.length, 1);
  assert.equal(first[0].nodeId, 'n1');
  writeFileSync(path.join(dir, 'root.json'), JSON.stringify(root([merged('n1'), merged('n2')])));
  assert.deepEqual((await source()).map(e => e.nodeId).sort(), ['n1', 'n2']);
});

test('生产装配：重试轮次 done 不通知；节点合并才通知一次；重复轮询不重发；首次存量只做种子', async () => {
  const dataRoot = mkdtempSync(path.join(tmpdir(), 'node-notify-'));
  const dir = path.join(dataRoot, 'dag-runs');
  mkdirSync(dir);
  writeFileSync(path.join(dir, 'root.json'), JSON.stringify(root([merged('n0', { nodeId: 'n0' })])));
  const calls = [];
  const notifier = createConsoleNotifier({
    config: { root: dataRoot }, intervalMs: 60000, fetchState: async () => ({ cards: [] }), fetchSessions: async () => [], routing: null,
    notify: d => calls.push(d),
  });
  await notifier.poll(); // seed：存量不通知
  assert.equal(calls.length, 0);
  // 节点 n1 的两轮 dev done（重试）：不是节点完成，不通知。
  writeFileSync(path.join(dir, 'child-1.json'), JSON.stringify(childDoneRun({ runId: 'child-1', attempt: 1 })));
  writeFileSync(path.join(dir, 'child-2.json'), JSON.stringify(childDoneRun({ runId: 'child-2', attempt: 2 })));
  await notifier.poll();
  assert.equal(calls.length, 0);
  // n1 的 PR 合并 = 节点完成：通知一次，重复轮询不重发。
  writeFileSync(path.join(dir, 'root.json'), JSON.stringify(root([merged('n0', { nodeId: 'n0' }), merged('n1')])));
  await notifier.poll();
  await notifier.poll();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'node-done');
  assert.equal(calls[0].nodeId, 'n1');
});
