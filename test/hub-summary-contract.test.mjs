import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHubSnapshot } from '../src/hub-snapshot.mjs';
import { fakeHub, json, close } from './helpers.mjs';

// 上游已明确拒绝 /v1/plugins/<name> 路由插件（上游 PR #589 未合入关闭，2026-12-20）。
// 默认快照必须直接读 /v1/state，不再每轮先打一次必 404 的摘要探测。
test('快照默认传输直接读 /v1/state，不探测不存在的 /v1/plugins/summary', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-snap-transport-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = [];
  const hub = await fakeHub((req, res) => {
    paths.push(req.url);
    if (req.url.startsWith('/v1/state')) return json(res, { seq: 11, runs: [], cards: [], lines: [] });
    return json(res, { error: '没有这个地址' }, 404);
  });
  t.after(() => close(hub.server));

  const snap = createHubSnapshot({ config: { root, hubUrl: hub.url, ownerKey: 'k' }, intervalMs: 60_000 });
  t.after(() => snap.stop());
  await snap.start();
  const view = await snap.readSnapshot();
  assert.equal(view.state.seq, 11);
  assert.equal(snap.meta().transport, 'state');
  assert.deepEqual(paths, ['/v1/state'], `默认路径只允许一次 /v1/state，实际：${paths.join(', ')}`);
});
