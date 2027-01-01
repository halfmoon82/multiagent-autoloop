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
    emptySlotReason: 'capacity-reached',
  });
});

test('容量摘要在运行状态缺失时全部待核验，且不伪造空闲槽位', () => {
  assert.deepEqual(buildCapacityStatus({ runs: null }, { workerCapacity: 8 }), {
    running: null,
    queued: null,
    configuredCapacity: 8,
    dispatchable: null,
    waitingReason: 'unknown',
    emptySlotReason: null,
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
    emptySlotReason: 'unverified',
  });
});

test('空槽归因：无排队 → no-queue；排队被 not-before 挡 → not-before', () => {
  const noQueue = buildCapacityStatus({ now: '2027-01-01T00:00:00.000Z', runs: [{ id: 1, state: 'claimed' }] }, { workerCapacity: 5, rules: [] });
  assert.equal(noQueue.emptySlotReason, 'no-queue');
  const backoff = buildCapacityStatus({
    now: '2027-01-01T00:00:00.000Z',
    runs: [{ id: 1, state: 'queued', rule: 'r', notBefore: '2027-01-01T00:05:00.000Z' }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(backoff.emptySlotReason, 'not-before');
});

test('空槽归因：同规则串行 → lane-busy；可派却没派 → dispatchable-pending', () => {
  const shared = { now: '2027-01-01T00:00:00.000Z' };
  const laneBusy = buildCapacityStatus({
    ...shared,
    runs: [{ id: 1, state: 'claimed', rule: 'r', agent: 'a' }, { id: 2, state: 'queued', rule: 'r', events: [{ subject: 'pr-1' }] }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(laneBusy.emptySlotReason, 'lane-busy');
  const dispatchable = buildCapacityStatus({
    ...shared,
    runs: [{ id: 1, state: 'claimed', rule: 'other', agent: 'a' }, { id: 2, state: 'queued', rule: 'r', events: [{ subject: 'pr-1' }] }],
  }, { workerCapacity: 5, rules: [{ name: 'r', to: 'a' }], agents: { a: {} } });
  assert.equal(dispatchable.emptySlotReason, 'dispatchable-pending');
});
