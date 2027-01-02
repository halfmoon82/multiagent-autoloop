import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, textOf } from './mobile-dag-ring-fake-dom.test.mjs';
import { renderRuns } from '../public/views.mjs';
import { renderProgressDetail } from '../public/progress-view.mjs';

installFakeDom();

function withLocation(t, protocol) {
  const prior = globalThis.location;
  globalThis.location = { protocol, hostname: protocol === 'nomoto:' ? 'console' : '127.0.0.1' };
  t.after(() => { if (prior === undefined) delete globalThis.location; else globalThis.location = prior; });
}

for (const protocol of ['http:', 'nomoto:']) {
  test(`${protocol} only presents supported per-round cancellation`, t => {
    withLocation(t, protocol);
    const text = textOf(renderRuns({ runs: [{ id: 1, state: 'claimed', rule: 'demo' }] })[0]);
    assert.equal(text.includes('停止这一轮'), protocol === 'http:');
  });
  test(`${protocol} keeps DAG cancellation but only presents local slot release`, t => {
    withLocation(t, protocol);
    const text = textOf(renderProgressDetail({
      kind: 'dag', id: 'demo', title: 'Demo', nodes: [], groups: [], metrics: [],
      extra: { sum: { quarantined: [{ slot: 1, nodeId: 'a' }] } },
    }, { active: true }));
    assert.ok(text.includes('取消运行'));
    assert.equal(text.includes('释放槽位 1'), protocol === 'http:');
    if (protocol === 'nomoto:') assert.match(text, /请在本机控制台.*释放/);
  });
}
