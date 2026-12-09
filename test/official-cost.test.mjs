import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { attachOfficialCostToRuns, calculateCodexOfficialCost, probeCodexRun } from '../src/official-cost.mjs';
const payg = dir => writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));

test('calculateCodexOfficialCost uses official Standard input, cached input and output rates', () => {
  const result = calculateCodexOfficialCost({ model: 'gpt-6.1-sol', usage: {
    input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000,
  } });
  assert.equal(result.amount, 0.2525);
  assert.equal(result.currency, 'USD');
  assert.equal(result.source, 'openai-standard-api');
});

test('calculateCodexOfficialCost fails closed for unknown models or cache write with unknown retention tier', () => {
  const usage = { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 };
  assert.equal(calculateCodexOfficialCost({ model: 'provider-alias', usage }), null);
  assert.equal(calculateCodexOfficialCost({ model: 'gpt-6-luna', usage: { ...usage, cache_write_input_tokens: 1 } }), null);
  assert.equal(calculateCodexOfficialCost({ model: 'gpt-6-luna', usage: { ...usage, input_tokens: 272_001 } }), null);
  assert.equal(calculateCodexOfficialCost({ model: 'gpt-6-luna', usage: { input_tokens: 100, output_tokens: 10 } }), null);
});

test('probe 不把缺少执行快照或套餐模式的轮次计为按量费用', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-mode-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-mode-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadId = '12341111-2222-3333-4444-555566667777';
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), '{"type":"session_meta","model":"gpt-6-luna"}\n');
  for (const id of [558, 559]) {
    const dir = path.join(root, 'worker', 'runs', `${id}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'stdout-1.log'), [
      { type: 'thread.started', thread_id: threadId },
      { type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 10 } },
    ].map(JSON.stringify).join('\n'));
    if (id === 559) writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'subscription' }));
    assert.equal(probeCodexRun({ root, homeDir: home, runId: id }), null);
  }
});

test('probe prices an accumulated turn only when per-request rollout evidence matches', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-long-turn-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-long-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadId = 'ffff1111-2222-3333-4444-555566667777';
  const dir = path.join(root, 'worker', 'runs', '555-1');
  mkdirSync(dir, { recursive: true });
  payg(dir);
  const usage = { input_tokens: 300_000, cached_input_tokens: 100_000, cache_write_input_tokens: 0, output_tokens: 2_000 };
  writeFileSync(path.join(dir, 'stdout-1.log'), [
    { type: 'thread.started', thread_id: threadId }, { type: 'turn.completed', usage },
  ].map(JSON.stringify).join('\n'));
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  const request = { input_tokens: 150_000, cached_input_tokens: 50_000, output_tokens: 1_000, cache_write_input_tokens: 0 };
  const total = { input_tokens: 300_000, cached_input_tokens: 100_000, output_tokens: 2_000, cache_write_input_tokens: 0 };
  const rollout = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } },
    { type: 'turn_context', payload: { turn_id: 'turn-1', model: 'gpt-6-luna' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: request, last_token_usage: request } } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: total, last_token_usage: request } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1' } },
  ];
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), rollout.map(JSON.stringify).join('\n'));
  assert.equal(probeCodexRun({ root, homeDir: home, runId: 555 })?.amount, 0.022);
  mkdirSync(path.join(root, 'worker', 'runs', '557-1'), { recursive: true });
  payg(path.join(root, 'worker', 'runs', '557-1'));
  writeFileSync(path.join(root, 'worker', 'runs', '557-1', 'stdout-1.log'), [
    { type: 'thread.started', thread_id: threadId }, { type: 'turn.completed', usage }, { type: 'turn.completed', usage },
  ].map(JSON.stringify).join('\n'));
  assert.equal(probeCodexRun({ root, homeDir: home, runId: 557 }), null);
  rollout[3].payload.info.last_token_usage = { ...request, input_tokens: 300_000 };
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), rollout.map(JSON.stringify).join('\n'));
  mkdirSync(path.join(root, 'worker', 'runs', '556-1'), { recursive: true });
  payg(path.join(root, 'worker', 'runs', '556-1'));
  writeFileSync(path.join(root, 'worker', 'runs', '556-1', 'stdout-1.log'), [
    { type: 'thread.started', thread_id: threadId }, { type: 'turn.completed', usage },
  ].map(JSON.stringify).join('\n'));
  assert.equal(probeCodexRun({ root, homeDir: home, runId: 556 }), null);
});

test('probeCodexRun resolves each attempt thread model and sums only completed priced turns', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-run-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadA = 'aaaa1111-2222-3333-4444-555566667777';
  const threadB = 'bbbb1111-2222-3333-4444-555566667777';
  const runs = path.join(root, 'worker', 'runs');
  mkdirSync(path.join(runs, '51-1'), { recursive: true });
  mkdirSync(path.join(runs, '51-2'), { recursive: true });
  payg(path.join(runs, '51-1'));
  payg(path.join(runs, '51-2'));
  writeFileSync(path.join(runs, '51-1', 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadA }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));
  writeFileSync(path.join(runs, '51-2', 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadB }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'retry' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-a-${threadA}.jsonl`), '{"type":"session_meta","model":"gpt-6.1-sol"}\n');
  writeFileSync(path.join(sessionDir, `rollout-b-${threadB}.jsonl`), '{"type":"session_meta","model":"gpt-6-luna"}\n');

  const result = probeCodexRun({ root, homeDir: home, runId: 51 });
  assert.ok(result);
  assert.equal(result.currency, 'USD');
  assert.deepEqual(result.models.sort(), ['gpt-6.1-sol', 'gpt-6-luna'].sort());
  assert.equal(result.amount, 0.26525);
});

test('probeCodexRun returns null when any completed turn has no official price evidence', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-unknown-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-unknown-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadId = 'cccc1111-2222-3333-4444-555566667777';
  const dir = path.join(root, 'worker', 'runs', '52-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'stdout-1.log'), `${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } })}\n`);
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), '{"type":"session_meta","model":"unpriced-model"}\n');
  assert.equal(probeCodexRun({ root, homeDir: home, runId: 52 }), null);
});

test('probeCodexRun retries a terminal miss after rollout model evidence arrives', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-late-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-late-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadId = 'eeee1111-2222-3333-4444-555566667777';
  const dir = path.join(root, 'worker', 'runs', '54-1');
  mkdirSync(dir, { recursive: true });
  payg(dir);
  writeFileSync(path.join(dir, 'stdout-1.log'), `${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10 } })}\n`);
  assert.equal(probeCodexRun({ root, homeDir: home, runId: 54, now: () => 0 }), null);

  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), '{"type":"session_meta","model":"gpt-6-luna"}\n');
  const result = probeCodexRun({ root, homeDir: home, runId: 54, now: () => 16_000 });
  assert.equal(result.amount, 0.000015);
});

test('attachOfficialCostToRuns preserves Hub cost and annotates only completed Codex estimates', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-attach-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-attach-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });
  const threadId = 'dddd1111-2222-3333-4444-555566667777';
  const dir = path.join(root, 'worker', 'runs', '53-1');
  mkdirSync(dir, { recursive: true });
  payg(dir);
  writeFileSync(path.join(dir, 'stdout-1.log'), `${JSON.stringify({ type: 'thread.started', thread_id: threadId })}\n${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10 } })}\n`);
  const sessionDir = path.join(home, '.codex', 'sessions', '2026', '12', '04');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), '{"type":"session_meta","model":"gpt-6-luna"}\n');
  const [missingCost, reportedCost] = attachOfficialCostToRuns({ root, homeDir: home, runs: [
    { id: 53, state: 'done', finishedAt: '2026-12-04T01:00:00Z', usage: { input: 100, output: 10 } },
    { id: 53, state: 'done', finishedAt: '2026-12-04T01:00:00Z', usage: { input: 100, output: 10, cost: 0.02 } },
  ] });
  assert.equal(typeof missingCost.usage.officialCost.amount, 'number');
  assert.equal(reportedCost.usage.cost, 0.02);
  assert.equal(typeof reportedCost.usage.officialCost.amount, 'number');
});
