import test from 'node:test';
import assert from 'node:assert/strict';
import { sweepDagStalls, createWakeHistoryStore, WAKE_COOLDOWN_MS, buildStallEvent } from '../src/dag-stall.mjs';
import { CONTEXT_ECONOMY_PROMPT } from '../src/ponytail-guide.mjs';
import { buildSchedulingPrompt, shouldAutoCompactWorker, WORKER_AUTO_COMPACT_TOKENS } from '../src/scheduling-session.mjs';

test('非 patchWait 的普通 stall 在重启或 errorSince 刷新后仍遵守持久化冷却，且告警携带禁轮询纪律', async () => {
  const now = Date.parse('2026-12-29T05:00:00.000Z');
  const wakeHistory = createWakeHistoryStore({});
  const posted = [];
  const makeRoot = errorSince => ({
    runId: 'dagrun-demo',
    planId: 'plan-1',
    project: '/tmp/demo',
    nodeId: '__root__',
    status: 'running',
    publish: {
      nodes: {
        'node-a': { state: 'dev', lastError: 'transient err', errorSince, errorCount: 3 },
      },
    },
  });

  // 首次唤醒
  const r1 = await sweepDagStalls({
    runs: [makeRoot(now - 20 * 60 * 1000)],
    post: async e => posted.push(e),
    sent: new Set(),
    lastWoke: new Map(),
    wakeHistory,
    now,
  });
  assert.equal(r1.posted.length, 1);

  // 模拟进程重启（sent/lastWoke 全空）且节点 errorSince 变化，但仍在冷却期内 -> 必须抑制
  const r2 = await sweepDagStalls({
    runs: [makeRoot(now - 11 * 60 * 1000)],
    post: async e => posted.push(e),
    sent: new Set(),
    lastWoke: new Map(),
    wakeHistory,
    now: now + WAKE_COOLDOWN_MS - 1000,
  });
  assert.equal(r2.posted.length, 0);

  // 冷却期过后允许再次唤醒
  const r3 = await sweepDagStalls({
    runs: [makeRoot(now - 11 * 60 * 1000)],
    post: async e => posted.push(e),
    sent: new Set(),
    lastWoke: new Map(),
    wakeHistory,
    now: now + WAKE_COOLDOWN_MS + 1000,
  });
  assert.equal(r3.posted.length, 1);

  const event = buildStallEvent({
    runId: 'dagrun-demo', planId: 'plan-1', project: '/tmp/demo', nodeId: 'node-a',
    state: 'dev', since: now - 15 * 60 * 1000, count: 2, error: 'boom',
  }, now);
  assert.match(event.detail, /manage_task status/);
});

test('buildSchedulingPrompt 注入上下文与工具调用纪律（含禁轮询与分段读）', () => {
  const prompt = buildSchedulingPrompt({ project: '/tmp/demo', hub: true });
  assert.ok(prompt.includes(CONTEXT_ECONOMY_PROMPT));
  assert.match(prompt, /manage_task status/);
});

test('shouldAutoCompactWorker 仅在无人值守原生压缩宿主超阈值且未刚压过时触发', () => {
  const base = {
    workerSession: true,
    workerReceiptRepair: false,
    hub: null,
    contextUsage: { compactMode: 'native', usedTokens: WORKER_AUTO_COMPACT_TOKENS },
  };
  assert.equal(shouldAutoCompactWorker(base), true);
  assert.equal(shouldAutoCompactWorker({ ...base, workerSession: false }), false);
  assert.equal(shouldAutoCompactWorker({ ...base, workerReceiptRepair: true }), false);
  assert.equal(shouldAutoCompactWorker({ ...base, contextUsage: { compactMode: 'plugin-fold', usedTokens: 200_000 } }), false);
  assert.equal(shouldAutoCompactWorker({ ...base, contextUsage: { compactMode: 'native', usedTokens: 120_000 } }), false);
  assert.equal(shouldAutoCompactWorker({ ...base, lastAutoCompactUsedTokens: 150_000, contextUsage: { compactMode: 'native', usedTokens: 165_000 } }), false);
  assert.equal(shouldAutoCompactWorker({ ...base, lastAutoCompactUsedTokens: 150_000, contextUsage: { compactMode: 'native', usedTokens: 175_000 } }), true);
});

test('shouldAutoCompactWorker 二次触发不漂移：压缩后基线随用量回落，涨回 150k 软阈值会再次触发', () => {
  const record = {
    workerSession: true,
    workerReceiptRepair: false,
    hub: null,
    contextUsage: { compactMode: 'native', usedTokens: 300_000 },
  };
  assert.equal(shouldAutoCompactWorker(record), true);
  record.lastAutoCompactUsedTokens = record.contextUsage.usedTokens; // send() 触发时写入压缩前峰值
  // /compact 生效：用量落回 90k，基线同步为压缩后的真实用量
  record.contextUsage = { compactMode: 'native', usedTokens: 90_000 };
  assert.equal(shouldAutoCompactWorker(record), false);
  assert.equal(record.lastAutoCompactUsedTokens, 90_000);
  // 再涨回 150k 软阈值必须再次触发（旧实现要到 320001 才触发）
  record.contextUsage = { compactMode: 'native', usedTokens: 150_000 };
  assert.equal(shouldAutoCompactWorker(record), true);
  // 压缩没降（用量不变）：+20k 防死循环仍生效
  record.lastAutoCompactUsedTokens = 300_000;
  record.contextUsage = { compactMode: 'native', usedTokens: 300_000 };
  assert.equal(shouldAutoCompactWorker(record), false);
  record.contextUsage = { compactMode: 'native', usedTokens: 320_001 };
  assert.equal(shouldAutoCompactWorker(record), true);
});

test('progress 唤醒不占用 stall 冷却：刚发过 progress 的链仍会立即唤醒卡住告警', async () => {
  const now = Date.parse('2026-12-29T05:00:00.000Z');
  const wakeHistory = createWakeHistoryStore({});
  wakeHistory.record({
    runId: 'dagrun-demo', nodeId: 'node-a', kind: 'progress',
    reason: '节点推进', at: new Date(now - 60_000).toISOString(),
  });
  const root = {
    runId: 'dagrun-demo', planId: 'plan-1', project: '/tmp/demo', nodeId: '__root__', status: 'running',
    publish: { nodes: { 'node-a': { state: 'dev', lastError: 'transient err', errorSince: now - 20 * 60 * 1000, errorCount: 3 } } },
  };
  const r = await sweepDagStalls({
    runs: [root],
    post: async () => {},
    sent: new Set(),
    lastWoke: new Map(),
    wakeHistory,
    now,
  });
  assert.equal(r.posted.length, 1);
});
