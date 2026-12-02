// 中台排队 ≠ worker 卡住：hub 侧仍 queued（worker 未接单）时控制器刷新 run.updatedAt 心跳，
// 让 dag-stall 的 claimed 阈值从真正接单起算（2026-12-02 本链实证：多节点排队 30+ 分钟被误报卡住）。
// 注意：store 的 updatedAt 用真实时钟落盘，控制器 now() 只驱动状态机；断言分别用两种时钟。
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkNode, setup } from './dag-fakes.mjs';
import { findDagClaimedStalls, CLAIMED_STALL_THRESHOLD_MS } from '../src/dag-stall.mjs';

// 把 run 文件 updatedAt 拨回 31 分钟，模拟排队/运行已超阈值。
function ageRun(s, nodeId, role) {
  const run = s.runOf(nodeId, role);
  const file = path.join(s.directory, `${run.runId}.json`);
  const data = JSON.parse(readFileSync(file, 'utf8'));
  data.updatedAt = new Date(Date.now() - CLAIMED_STALL_THRESHOLD_MS - 60_000).toISOString();
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

test('hub 排队中：每 tick 刷新 updatedAt 心跳，dag-stall 不以排队时长报 claimed 卡住', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();                       // 派发，hub run 停在 queued（worker 未接单）
  const dispatched = s.hub.dispatched.at(-1);
  assert.equal(s.hub.runs.get(dispatched.id).status, 'queued');

  ageRun(s, 'a', 'dev');                     // 模拟已排队 31 分钟（updatedAt 拨回）
  s.clock.t = Date.now() + CLAIMED_STALL_THRESHOLD_MS + 60_000;
  await s.ctl.tick();                        // 心跳：updatedAt 用真实时钟刷新到当前
  const run = s.runOf('a');
  assert.equal(run.status, 'claimed');
  const ageMs = Date.now() - new Date(run.updatedAt).getTime();
  assert.ok(ageMs < 5000, `排队期间 updatedAt 应刷新（实际落后 ${ageMs}ms）`);
  // 评估时刻=心跳刚过的真实现在：since≈now，不得报卡住
  const stalls = findDagClaimedStalls(s.store.listRuns(), { now: Date.now() });
  assert.equal(stalls.length, 0, '排队等待不得触发 claimed 卡住');
});

test('worker 已接单（hub claimed）后停止心跳：超过阈值仍如实报卡住', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  s.claimAll();                              // worker 接单
  ageRun(s, 'a', 'dev');                     // 已接单并跑了 31 分钟未回执
  const t0 = Date.now();
  s.clock.t = t0 + CLAIMED_STALL_THRESHOLD_MS + 60_000;
  await s.ctl.tick();                        // 已接单：不刷新 updatedAt
  const run = s.runOf('a');
  assert.ok(new Date(run.updatedAt).getTime() <= t0 + 2000, '接单后不再心跳');
  const stalls = findDagClaimedStalls(s.store.listRuns(), { now: t0 + CLAIMED_STALL_THRESHOLD_MS + 60_000 });
  assert.equal(stalls.length, 1, '真实 worker 超时仍要报');
  assert.equal(stalls[0].claimedStall, true);
});
