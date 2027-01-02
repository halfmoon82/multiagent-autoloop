import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { attachOfficialCostToNodeRuns, attachOfficialCostToRuns, calculateCodexOfficialCost, formatOfficialUnpricedReason, isSubscriptionOnlyBilling, probeCodexRun, runBilling, sessionBilling } from '../src/official-cost.mjs';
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

test('R6 · #862：Codex 会话明细仅落在临时 root/codex-home/model-x/sessions 时也能按 thread_id 估算官价', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-codex-home-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-empty-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  const threadId = '77771111-2222-3333-4444-555566667777';
  const dir = path.join(root, 'worker', 'runs', '701-1');
  mkdirSync(dir, { recursive: true });
  payg(dir);
  writeFileSync(path.join(dir, 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadId }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));

  const isolatedSessionDir = path.join(root, 'codex-home', 'model-abcdef123456', 'sessions', '2026', '12', '15');
  mkdirSync(isolatedSessionDir, { recursive: true });
  writeFileSync(path.join(isolatedSessionDir, `rollout-${threadId}.jsonl`), '{"type":"session_meta","model":"gpt-6.1-sol"}\n');

  const priced = probeCodexRun({ root, homeDir: emptyHome, runId: 701 });
  assert.ok(priced, '应在 root/codex-home/model-*/sessions 下命中会话明细');
  assert.equal(priced.amount, 0.2525);
  assert.deepEqual(priced.models, ['gpt-6.1-sol']);
});

test('R6 · #862：估算模型优先每轮实采模型，缺实采回退 rules.json 配置具体模型并标注，别名无价目如实写原因不猜', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-model-fallback-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-fallback-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    agents: {
      'antigravity-tier-standard': { use: 'hub-acp', command: ['/usr/local/bin/agy', 'acp', '--model', 'gemini-4-neon'], model: 'gemini-4-neon' },
      'coord-acp-antigravity-tier-standard': { use: 'hub-acp', command: ['hub-session', 'antigravity-tier-standard'], model: 'gemini-4-neon' },
      'agy-alias': { use: 'hub-acp', command: ['/usr/local/bin/agy', 'acp', '--model', 'gemini-4-neon-high'], model: 'gemini-4-neon-high' },
    },
    rules: [],
  }));

  // 711: 实采模型 gemini-4-carbon 优先于执行者配置模型 gemini-4-neon
  const dir711 = path.join(root, 'worker', 'runs', '711-1');
  mkdirSync(dir711, { recursive: true });
  writeFileSync(path.join(dir711, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir711, 'stdout-1.log'), [
    JSON.stringify({ type: 'system', model: 'gemini-4-carbon' }),
    JSON.stringify({
      type: 'result', session: 'req-711', finished: true,
      billingUsage: { version: 1, provider: 'acp', sessionId: 's-711', rows: [], hubUsage: { input: 100_000, cached: 25_000, output: 10_000 } },
    }),
  ].join('\n'));

  // 712: 无实采模型 → 回退 rules.json 配置的具体模型 gemini-4-neon，标注 modelBasis='configured'
  const dir712 = path.join(root, 'worker', 'runs', '712-1');
  mkdirSync(dir712, { recursive: true });
  writeFileSync(path.join(dir712, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir712, 'stdout-1.log'), JSON.stringify({
    type: 'result', session: 'req-712', finished: true,
    billingUsage: { version: 1, provider: 'acp', sessionId: 's-712', rows: [], hubUsage: { input: 100_000, cached: 25_000, output: 10_000 } },
  }));

  // 713: 配置模型包含思考等级，按基础模型价格估算并保留原名
  const dir713 = path.join(root, 'worker', 'runs', '713-1');
  mkdirSync(dir713, { recursive: true });
  writeFileSync(path.join(dir713, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir713, 'stdout-1.log'), JSON.stringify({
    type: 'result', session: 'req-713', finished: true,
    billingUsage: { version: 1, provider: 'acp', sessionId: 's-713', rows: [], hubUsage: { input: 100_000, cached: 25_000, output: 10_000 } },
  }));

  const now = '2026-12-15T01:00:00Z';
  const projected = attachOfficialCostToRuns({
    root,
    homeDir: emptyHome,
    runs: [
      { id: 711, agent: 'coord-acp-antigravity-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 712, agent: 'coord-acp-antigravity-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 713, agent: 'agy-alias', state: 'done', finishedAt: now, claimedAt: now, usage: null },
    ],
  });

  // gemini-4-carbon: (75_000 * 4 + 25_000 * 0.2 + 10_000 * 20) / 1e6 = 0.505
  assert.equal(projected[0].usage.officialCost.amount, 0.505);
  assert.equal(projected[0].usage.officialCost.modelBasis, 'actual');
  assert.deepEqual(projected[0].usage.officialCost.models, ['gemini-4-carbon']);

  // gemini-4-neon: (75_000 * 3 + 25_000 * 0.15 + 10_000 * 15) / 1e6 = 0.37875
  assert.equal(projected[1].usage.officialCost.amount, 0.37875);
  assert.equal(projected[1].usage.officialCost.modelBasis, 'configured');
  assert.equal(projected[1].usage.officialCost.configuredModelFallback, true);
  assert.deepEqual(projected[1].usage.officialCost.models, ['gemini-4-neon']);

  assert.equal(projected[2].usage.officialCost.amount, 0.37875);
  assert.equal(projected[2].usage.officialCost.modelBasis, 'configured');
  assert.deepEqual(projected[2].usage.officialCost.models, ['gemini-4-neon-high']);
});

test('R6 · #862：runBilling 单轮部分 attempt 缺证据时仍返回已证 attempt 估算并如实记录缺失数', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-partial-attempt-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-partial-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  // Attempt 1：完整按量计价证据 ($0.2525)
  const dir1 = path.join(root, 'worker', 'runs', '720-1');
  mkdirSync(dir1, { recursive: true });
  payg(dir1);
  writeFileSync(path.join(dir1, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-720-1',
    billingUsage: {
      version: 1,
      provider: 'openai',
      rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }],
    },
  }));

  // Attempt 2：按量快照但 stdout 为空（缺证据 -> unavailable）
  const dir2 = path.join(root, 'worker', 'runs', '720-2');
  mkdirSync(dir2, { recursive: true });
  payg(dir2);

  // Attempt 3：Hub 报告 attempts=3，但第 3 次目录缺失（缺快照 -> unknown）
  const res = runBilling({ root, homeDir: emptyHome, runId: 720, attempts: 3 });
  assert.ok(res.officialCost, '单轮部分 attempt 缺证据仍应返回已证部分估算');
  assert.equal(res.officialCost.amount, 0.2525);
  assert.equal(res.officialCost.partial, true);
  assert.equal(res.officialCost.missingAttempts, 2);
  assert.deepEqual(res.billing, { priced: 1, unavailable: 1, unknown: 1 });
});

test('R6 · #862：usage_update 兜底对带键更新按键覆盖并逐键累加、无键累计更新保留最新且不被上下文帧冲掉（与 Hub 口径一致）', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-usage-update-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-usage-update-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    agents: {
      'codex-acp': { use: 'hub-acp', command: ['/usr/local/bin/codex-acp', '--model', 'gpt-6.2-sol'], model: 'gpt-6.2-sol' },
      'agy-acp': { use: 'hub-acp', command: ['/usr/local/bin/agy', 'acp', '--model', 'gemini-4-neon'], model: 'gemini-4-neon' },
    },
    rules: [],
  }));

  // 731: 带 messageId 的多消息更新（m1 分片更新 + m2 新增消息）必须按键合并累加为 101_000 / 10_100
  const dir731 = path.join(root, 'worker', 'runs', '731-1');
  mkdirSync(dir731, { recursive: true });
  writeFileSync(path.join(dir731, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir731, 'stdout-1.log'), [
    JSON.stringify({ type: 'usage_update', messageId: 'm1', usage: { input_tokens: 50_000, output_tokens: 2_000 } }),
    JSON.stringify({ type: 'usage_update', messageId: 'm1', usage: { input_tokens: 100_000, output_tokens: 10_000 } }),
    JSON.stringify({ type: 'usage_update', messageId: 'm2', usage: { input_tokens: 1_000, output_tokens: 100 } }),
    JSON.stringify({ type: 'result', session: 'req-731', finished: true }),
  ].join('\n'));

  // 732: 无键累计更新取最后一条有效 Token 帧，且后续仅含 used/size 的上下文帧不得覆盖
  const dir732 = path.join(root, 'worker', 'runs', '732-1');
  mkdirSync(dir732, { recursive: true });
  writeFileSync(path.join(dir732, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir732, 'stdout-1.log'), [
    JSON.stringify({ sessionUpdate: 'usage_update', usage: { input_tokens: 40_000, cached_input_tokens: 10_000, output_tokens: 4_000 } }),
    JSON.stringify({ sessionUpdate: 'usage_update', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, output_tokens: 10_000 } }),
    JSON.stringify({ sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 }),
    JSON.stringify({ type: 'result', session: 'req-732', finished: true }),
  ].join('\n'));

  const now = '2026-12-15T02:00:00Z';
  const [keyedRun, cumulativeRun] = attachOfficialCostToRuns({
    root,
    homeDir: emptyHome,
    runs: [
      { id: 731, agent: 'codex-acp', state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 732, agent: 'agy-acp', state: 'done', finishedAt: now, claimedAt: now, usage: null },
    ],
  });

  // Hub 回填的 Token 与官价估算必须同源一致：gpt-6.2-sol (101_000 * 2 + 10_100 * 10) / 1e6 = 0.303
  assert.equal(keyedRun.usage.input, 101_000);
  assert.equal(keyedRun.usage.output, 10_100);
  assert.ok(keyedRun.usage.officialCost, '带键 usage_update 兜底必须产出官价估算');
  assert.ok(Math.abs(keyedRun.usage.officialCost.amount - 0.303) < 1e-12);

  // gemini-4-neon: (75_000 * 3 + 25_000 * 0.15 + 10_000 * 15) / 1e6 = 0.37875
  assert.equal(cumulativeRun.usage.input, 100_000);
  assert.equal(cumulativeRun.usage.cached, 25_000);
  assert.equal(cumulativeRun.usage.output, 10_000);
  assert.ok(cumulativeRun.usage.officialCost, '无键累计 usage_update 兜底必须产出官价估算');
  assert.ok(Math.abs(cumulativeRun.usage.officialCost.amount - 0.37875) < 1e-12);
});

test('R6 · #862：在表模型因长上下文缺会话明细或缓存细分缺失无法计价时不误标 alias-unpriced，仅表外模型标别名无官价', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-unpriced-reason-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-unpriced-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  // 741: rows 分支 gpt-6.2-sol（在价目表）但 input > 272_000 且无会话明细 → 不得误标 alias-unpriced
  const dir741 = path.join(root, 'worker', 'runs', '741-1');
  mkdirSync(dir741, { recursive: true });
  payg(dir741);
  writeFileSync(path.join(dir741, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-741',
    billingUsage: {
      version: 1,
      provider: 'openai',
      sessionId: '88881111-2222-3333-4444-555566667777',
      rows: [{ model: 'gpt-6.2-sol', usage: { input_tokens: 300_000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10_000 } }],
    },
  }));

  // 742: rows 分支 gpt-6.2-sol-fast（不在价目表）→ 如实标 alias-unpriced
  const dir742 = path.join(root, 'worker', 'runs', '742-1');
  mkdirSync(dir742, { recursive: true });
  payg(dir742);
  writeFileSync(path.join(dir742, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-742',
    billingUsage: {
      version: 1,
      provider: 'openai',
      rows: [{ model: 'gpt-6.2-sol-fast', usage: { input_tokens: 10_000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 1_000 } }],
    },
  }));

  // 743: hubUsage 分支 gpt-6.2-sol（在价目表）因 input > 272_000 无法按短上下文估价 → 同样不得误标 alias-unpriced
  const dir743 = path.join(root, 'worker', 'runs', '743-1');
  mkdirSync(dir743, { recursive: true });
  writeFileSync(path.join(dir743, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir743, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-743',
    billingUsage: { version: 1, provider: 'acp', rows: [], hubUsage: { input: 300_000, output: 10_000 } },
  }));

  const r741 = runBilling({ root, homeDir: emptyHome, runId: 741, attempts: 1 });
  assert.equal(r741.officialCost, undefined);
  assert.deepEqual(r741.billing, { unavailable: 1 });
  assert.equal(r741.unpricedReason, undefined);
  assert.equal(r741.unpricedModel, undefined);

  const r742 = runBilling({ root, homeDir: emptyHome, runId: 742, attempts: 1 });
  assert.equal(r742.officialCost, undefined);
  assert.deepEqual(r742.billing, { unavailable: 1 });
  assert.equal(r742.unpricedReason, 'alias-unpriced');
  assert.equal(r742.unpricedModel, 'gpt-6.2-sol-fast');

  const r743 = runBilling({ root, homeDir: emptyHome, runId: 743, attempts: 1, configuredModel: 'gpt-6.2-sol' });
  assert.equal(r743.officialCost, undefined);
  assert.deepEqual(r743.billing, { unavailable: 1 });
  assert.equal(r743.unpricedReason, undefined);
});

test('Claude 缺 5m/1h 缓存写细分或对账异常轮次：保留原始脱敏计数且 officialCost 为空不编造费用', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-claude-unpriced-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-claude-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  // 751: cache_creation_input_tokens > 0 但缺少 5m/1h 细分 -> 不得估算费用，保留原始脱敏计数
  const dir751 = path.join(root, 'worker', 'runs', '751-1');
  mkdirSync(dir751, { recursive: true });
  writeFileSync(path.join(dir751, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir751, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-751',
    usage: { input_tokens: 10_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 5_000, output_tokens: 800 },
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      rows: [{ model: 'claude-opus-4-6', usage: { input_tokens: 10_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 5_000, output_tokens: 800 } }],
    },
  }));

  // 752: 5m + 1h 与 cache_creation_input_tokens 矛盾（mismatch）-> 不得估算费用，保留原始脱敏计数
  const dir752 = path.join(root, 'worker', 'runs', '752-1');
  mkdirSync(dir752, { recursive: true });
  writeFileSync(path.join(dir752, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir752, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-752',
    usage: { input_tokens: 4_000, cache_read_input_tokens: 500, cache_creation_input_tokens: 1_000, output_tokens: 300 },
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      rows: [{ model: 'claude-opus-4-6', usage: {
        input_tokens: 4_000, cache_read_input_tokens: 500, cache_creation_input_tokens: 1_000, output_tokens: 300,
        cache_creation: { ephemeral_5m_input_tokens: 700, ephemeral_1h_input_tokens: 700 },
      } }],
    },
  }));

  const r751 = runBilling({ root, homeDir: emptyHome, runId: 751, attempts: 1 });
  assert.equal(r751.officialCost, undefined, '缺 5m/1h 缓存写细分绝不编造费用');
  assert.equal(r751.billing.unavailable, 1);

  const r752 = runBilling({ root, homeDir: emptyHome, runId: 752, attempts: 1 });
  assert.equal(r752.officialCost, undefined, '对账异常绝不编造费用');
  assert.equal(r752.billing.unavailable, 1);

  const projected = attachOfficialCostToRuns({
    root,
    homeDir: emptyHome,
    runs: [
      { id: 751, state: 'done', agent: 'claude-dev', attempts: 1, usage: null },
      { id: 752, state: 'done', agent: 'claude-dev', attempts: 1, usage: null },
    ],
  });
  assert.equal(projected[0].usage.input, 17_000);
  assert.equal(projected[0].usage.cached, 2_000);
  assert.equal(projected[0].usage.cacheWrite, 5_000);
  assert.equal(projected[0].usage.output, 800);
  assert.equal(projected[0].usage.cost, undefined);
  assert.equal(projected[0].usage.officialCost, undefined);

  assert.equal(projected[1].usage.input, 5_500);
  assert.equal(projected[1].usage.cached, 500);
  assert.equal(projected[1].usage.cacheWrite, 1_000);
  assert.equal(projected[1].usage.output, 300);
  assert.equal(projected[1].usage.cost, undefined);
  assert.equal(projected[1].usage.officialCost, undefined);
});

test('P2-1：Claude 表外模型在 rows 与 hubUsage 两条分支都恢复 alias-unpriced 并携带 unpricedModel', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-claude-alias-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-claude-alias-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });

  // 801: rows 分支 Claude 表外别名 sonnet → 必须标 alias-unpriced + unpricedModel，而非 rate_unavailable
  const dir801 = path.join(root, 'worker', 'runs', '801-1');
  mkdirSync(dir801, { recursive: true });
  writeFileSync(path.join(dir801, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir801, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-801',
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      rows: [{ model: 'sonnet', usage: { input_tokens: 10_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0, output_tokens: 800 } }],
    },
  }));

  // 802: hubUsage 分支 Claude 表外别名 sonnet（无缓存写）→ 同样必须恢复 alias-unpriced + unpricedModel
  // 真实 claude result 事件自带 model 字段，模型证据由此解析（否则只会得到 model-missing）
  const dir802 = path.join(root, 'worker', 'runs', '802-1');
  mkdirSync(dir802, { recursive: true });
  writeFileSync(path.join(dir802, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir802, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-802',
    model: 'sonnet',
    billingUsage: { version: 1, provider: 'anthropic', rows: [], hubUsage: { input: 10_000, cached: 2_000, output: 800 } },
  }));

  // 803: 对照组——在表模型 claude-opus-5-5 完整一致 → 正常定价，不带 unpricedReason
  const dir803 = path.join(root, 'worker', 'runs', '803-1');
  mkdirSync(dir803, { recursive: true });
  writeFileSync(path.join(dir803, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir803, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-803',
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      rows: [{ model: 'claude-opus-5-5', usage: {
        input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000,
        cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
      } }],
    },
  }));

  const r801 = runBilling({ root, homeDir: emptyHome, runId: 801, attempts: 1 });
  assert.equal(r801.officialCost, undefined);
  assert.equal(r801.unpricedReason, 'alias-unpriced', 'Claude 表外别名必须恢复 alias-unpriced 而非 rate_unavailable');
  assert.equal(r801.unpricedModel, 'sonnet');
  assert.deepEqual(r801.billing.unpricedReasons, ['模型别名 sonnet 无官价']);

  const r802 = runBilling({ root, homeDir: emptyHome, runId: 802, attempts: 1 });
  assert.equal(r802.officialCost, undefined);
  assert.equal(r802.unpricedReason, 'alias-unpriced', 'hubUsage 分支同样必须恢复 alias-unpriced');
  assert.equal(r802.unpricedModel, 'sonnet');
  assert.deepEqual(r802.billing.unpricedReasons, ['模型别名 sonnet 无官价']);

  const r803 = runBilling({ root, homeDir: emptyHome, runId: 803, attempts: 1 });
  assert.equal(r803.billing.priced, 1);
  assert.ok(Math.abs(r803.officialCost.amount - 0.72) < 1e-12);
  assert.equal(r803.unpricedReason, undefined);
});

test('P2-1：新原因码文案清晰不退化为「原因未知」', t => {
  assert.equal(formatOfficialUnpricedReason('rate_unavailable'), '缺费率表');
  assert.equal(formatOfficialUnpricedReason('cache_write_breakdown_missing'), '缺缓存写 5m/1h 细分');
  assert.equal(formatOfficialUnpricedReason('reconcile_not_verified'), '对账未通过');
  assert.equal(formatOfficialUnpricedReason('usage_unavailable'), '缺用量记录');
  assert.equal(formatOfficialUnpricedReason('turn_failed'), '轮次执行失败');
  assert.equal(formatOfficialUnpricedReason('turn_cancelled'), '轮次已取消');
  assert.equal(formatOfficialUnpricedReason('turn_steered'), '轮次被转向中断');
  // 其余原因码仍委托共享 formatter（mobile 侧合同不变）
  assert.equal(formatOfficialUnpricedReason('alias-unpriced', 'sonnet'), '模型别名 sonnet 无官价');
  assert.equal(formatOfficialUnpricedReason('model-missing'), '缺少模型证据');

  // 端到端：表外别名 run 的台账只呈现具体原因，billing.unpricedReasons 不退化为「原因未知」
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-reason-text-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'official-cost-reason-text-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(emptyHome, { recursive: true, force: true }); });
  const dir = path.join(root, 'worker', 'runs', '901-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-901',
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      rows: [{ model: 'sonnet', usage: { input_tokens: 10_000, cache_read_input_tokens: 2_000, cache_creation_input_tokens: 0, output_tokens: 800 } }],
    },
  }));
  const r = runBilling({ root, homeDir: emptyHome, runId: 901, attempts: 1 });
  assert.deepEqual(r.billing.unpricedReasons, ['模型别名 sonnet 无官价']);
  assert.ok(!r.billing.unpricedReasons.includes('原因未知'), 'billing.unpricedReasons 不得退化为「原因未知」');
});

test('#1645 d5-3/P2-5：包月套餐全平台仅标 billing.subscription 且不做官价折算、不回填合成 log 费用，同时完整保留 pay-as-you-go 官价契约', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-subscription-policy-'));
  const home = mkdtempSync(path.join(tmpdir(), 'official-cost-subscription-home-'));
  t.after(() => { rmSync(root, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); });

  const threadSub = '11112222-3333-4444-5555-666677778888';
  const threadPayg = '99992222-3333-4444-5555-666677778888';
  const sessionDir = path.join(home, '.codex', 'sessions', '2027', '01', '01');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(path.join(sessionDir, `rollout-${threadSub}.jsonl`), '{"type":"session_meta","model":"gpt-6.1-sol"}\n');
  writeFileSync(path.join(sessionDir, `rollout-${threadPayg}.jsonl`), '{"type":"session_meta","model":"gpt-6-luna"}\n');

  // 951: Codex subscription（即便完整 stdout + rollout 齐全，也绝不折算官价）
  const dir951 = path.join(root, 'worker', 'runs', '951-1');
  mkdirSync(dir951, { recursive: true });
  writeFileSync(path.join(dir951, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'subscription' }));
  writeFileSync(path.join(dir951, 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadSub }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));

  // 952: Claude subscription（即便 stdout 含完整 5m/1h 细分与 total_cost_usd，也仅标 subscription、保留 Token、不生 officialCost、不把合成 total_cost_usd 写入 usage.cost）
  const dir952 = path.join(root, 'worker', 'runs', '952-1');
  mkdirSync(dir952, { recursive: true });
  writeFileSync(path.join(dir952, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'subscription' }));
  writeFileSync(path.join(dir952, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-952',
    total_cost_usd: 0.72,
    usage: { input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000 },
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      total_cost_usd: 0.72,
      rows: [{ model: 'claude-opus-5-5', usage: {
        input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000,
        cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
      } }],
    },
  }));

  // 953: Antigravity/Google subscription（有完整 usageMetadata 与在表模型，也绝不折算官价）
  const dir953 = path.join(root, 'worker', 'runs', '953-1');
  mkdirSync(dir953, { recursive: true });
  writeFileSync(path.join(dir953, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'subscription' }));
  writeFileSync(path.join(dir953, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-953',
    model: 'gemini-4-neon',
    usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 10_000, thoughtsTokenCount: 0, totalTokenCount: 110_000 },
  }));

  // 954: 混合 attempt（attempt 1 subscription + attempt 2 pay-as-you-go）：只估算 attempt 2，绝不折算 attempt 1
  const dir954a = path.join(root, 'worker', 'runs', '954-1');
  const dir954b = path.join(root, 'worker', 'runs', '954-2');
  mkdirSync(dir954a, { recursive: true });
  mkdirSync(dir954b, { recursive: true });
  writeFileSync(path.join(dir954a, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'subscription' }));
  writeFileSync(path.join(dir954a, 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadSub }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));
  writeFileSync(path.join(dir954b, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir954b, 'stdout-1.log'), [
    JSON.stringify({ type: 'thread.started', thread_id: threadPayg }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }),
  ].join('\n'));

  // 955: 对照组 pay-as-you-go（P2-5 契约必须保持完整不变）
  const dir955 = path.join(root, 'worker', 'runs', '955-1');
  mkdirSync(dir955, { recursive: true });
  writeFileSync(path.join(dir955, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir955, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-955',
    total_cost_usd: 0.72,
    usage: { input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000 },
    billingUsage: {
      version: 1,
      provider: 'anthropic',
      total_cost_usd: 0.72,
      rows: [{ model: 'claude-opus-5-5', usage: {
        input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000,
        cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
      } }],
    },
  }));

  for (const id of [951, 952, 953]) {
    const rb = runBilling({ root, homeDir: home, runId: id, attempts: 1 });
    assert.deepEqual(rb.billing, { subscription: 1 }, `run ${id} 套餐轮次仅标 billing.subscription`);
    assert.equal(isSubscriptionOnlyBilling(rb.billing), true);
    assert.equal(rb.officialCost, undefined, `run ${id} 套餐轮次绝不生成 officialCost`);
    assert.equal(rb.unpricedReason, undefined);
    assert.equal(probeCodexRun({ root, homeDir: home, runId: id }), null);
  }

  const now = '2027-01-01T08:00:00Z';
  const projected = attachOfficialCostToRuns({
    root,
    homeDir: home,
    runs: [
      { id: 951, state: 'done', finishedAt: now, claimedAt: now, usage: { officialCost: { amount: 9.99 } } },
      { id: 952, state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 953, state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 954, state: 'done', finishedAt: now, claimedAt: now, attempts: 2, usage: null },
      { id: 955, state: 'done', finishedAt: now, claimedAt: now, usage: null },
    ],
  });

  // 951: 剥离任何残留 officialCost，保留 Token，仅标 subscription
  assert.deepEqual(projected[0].usage.billing, { subscription: 1 });
  assert.equal(projected[0].usage.officialCost, undefined);
  assert.equal(projected[0].usage.input, 100_000);
  assert.equal(projected[0].usage.output, 10_000);

  // 952: Claude 套餐保留 Token，不生成 officialCost，也不回填日志合成 total_cost_usd
  assert.deepEqual(projected[1].usage.billing, { subscription: 1 });
  assert.equal(projected[1].usage.officialCost, undefined);
  assert.equal(projected[1].usage.cost, undefined);
  assert.equal(projected[1].usage.input, 145_000);
  assert.equal(projected[1].usage.output, 10_000);

  // 953: Antigravity 套餐保留 Token，不生成 officialCost
  assert.deepEqual(projected[2].usage.billing, { subscription: 1 });
  assert.equal(projected[2].usage.officialCost, undefined);
  assert.equal(projected[2].usage.input, 100_000);
  assert.equal(projected[2].usage.output, 10_000);

  // 954: 混合 attempt 只计算 pay-as-you-go attempt 2（gpt-6-luna = 0.01275），绝不折算 attempt 1
  assert.deepEqual(projected[3].usage.billing, { subscription: 1, priced: 1 });
  assert.equal(isSubscriptionOnlyBilling(projected[3].usage.billing), false);
  assert.equal(projected[3].usage.officialCost.amount, 0.01275);
  assert.equal(projected[3].usage.officialCost.completedTurns, 1);

  // 955: 按量付费对照组完整保留 officialCost 与日志实报 cost
  assert.deepEqual(projected[4].usage.billing, { priced: 1 });
  assert.ok(Math.abs(projected[4].usage.officialCost.amount - 0.72) < 1e-12);
  assert.equal(projected[4].usage.cost, 0.72);

  // NodeRuns 同样保持一致
  const nodeRuns = attachOfficialCostToNodeRuns({
    root,
    homeDir: home,
    nodeRuns: [{ hub: { hubRun: 952 }, status: 'done', usage: null }],
  });
  assert.deepEqual(nodeRuns[0].usage.billing, { subscription: 1 });
  assert.equal(nodeRuns[0].usage.officialCost, undefined);
  assert.equal(nodeRuns[0].usage.cost, undefined);
});

test('#1645 sessionBilling：直连会话读取 console-billing 冻结快照，套餐仅标 subscription 不折算官价，非法/缺失回落 unknown', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'official-cost-session-billing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const subId = 'aaaaaaaa-1111-4111-8111-111111111111';
  const paygId = 'bbbbbbbb-2222-4222-8222-222222222222';
  const missingId = 'cccccccc-3333-4333-8333-333333333333';

  mkdirSync(path.join(root, 'console-billing', subId), { recursive: true });
  writeFileSync(path.join(root, 'console-billing', subId, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'subscription' }));
  mkdirSync(path.join(root, 'console-billing', paygId), { recursive: true });
  writeFileSync(path.join(root, 'console-billing', paygId, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));

  const sub = sessionBilling({ root, sessionId: subId });
  assert.deepEqual(sub, { billing: { subscription: 1 }, mode: 'subscription', platform: 'claude' });
  assert.equal(sub.officialCost, undefined);
  assert.equal(isSubscriptionOnlyBilling(sub.billing), true);

  const paygRes = sessionBilling({ root, sessionId: paygId });
  assert.deepEqual(paygRes, { billing: { unavailable: 1 }, mode: 'pay-as-you-go', platform: 'codex' });
  assert.equal(isSubscriptionOnlyBilling(paygRes.billing), false);

  assert.deepEqual(sessionBilling({ root, sessionId: missingId }), { billing: { unknown: 1 }, mode: 'unknown', platform: null });
  assert.deepEqual(sessionBilling({ root, sessionId: '../escape' }), { billing: { unknown: 1 }, mode: 'unknown', platform: null });
});
