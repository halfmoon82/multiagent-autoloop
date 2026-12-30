import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCapacityStatus } from '../src/capacity-status.mjs';

test('容量摘要只陈述观测到的运行与配置，不把静态上限当作可派发槽位', () => {
  const status = buildCapacityStatus({
    runs: [
      { id: 1, state: 'claimed' },
      { id: 2, state: 'claimed' },
      { id: 3, state: 'queued' },
    ],
  }, { workerCapacity: 2 });

  assert.deepEqual(status, {
    running: 2,
    queued: 1,
    configuredCapacity: 2,
    dispatchable: null,
    waitingReason: 'configured-capacity-reached',
  });
});

test('容量摘要在运行状态缺失时全部待核验，且不伪造空闲槽位', () => {
  assert.deepEqual(buildCapacityStatus({ runs: null }, { workerCapacity: 8 }), {
    running: null,
    queued: null,
    configuredCapacity: 8,
    dispatchable: null,
    waitingReason: 'unknown',
  });
});

test('未到已配置容量的排队任务不被归因于容量已满', () => {
  assert.deepEqual(buildCapacityStatus({
    runs: [{ id: 1, state: 'claimed' }, { id: 2, state: 'queued' }],
  }, { workerCapacity: 8 }), {
    running: 1,
    queued: 1,
    configuredCapacity: 8,
    dispatchable: null,
    waitingReason: 'unverified',
  });
});
