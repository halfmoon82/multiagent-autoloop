import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, textOf } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const { renderCapacityStatus, renderSummary } = await import('../public/views.mjs');

test('容量状态面板显示观测事实与待核验派发，不改变四格总览', () => {
  const [panel] = renderCapacityStatus({
    running: 2,
    queued: 1,
    configuredCapacity: 2,
    dispatchable: null,
    waitingReason: 'configured-capacity-reached',
  });
  assert.equal(panel.dataset.capacityStatus, 'configured-capacity-reached');
  assert.match(textOf(panel), /调度状态/);
  assert.match(textOf(panel), /正在执行2/);
  assert.match(textOf(panel), /可立即派发待核验/);
  assert.match(textOf(panel), /已配置容量2/);
  assert.match(textOf(panel), /已达配置上限/);
  assert.equal(renderSummary({ totals: {}, runs: [], cards: [] }).length, 4);
});

test('容量状态缺失时呈现待核验而不呈现空闲容量', () => {
  const [panel] = renderCapacityStatus(null);
  assert.match(textOf(panel), /正在执行待核验/);
  assert.match(textOf(panel), /可立即派发待核验/);
  assert.match(textOf(panel), /已配置容量待核验/);
  assert.match(textOf(panel), /调度状态待核验/);
  assert.doesNotMatch(textOf(panel), /空闲|可派发 0/);
});
