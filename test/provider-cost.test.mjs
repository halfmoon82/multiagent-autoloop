import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { calculateProviderCost, claudeTokenUsage, extractClaudeTokenObservation } from '../src/provider-cost.mjs';
import { ClaudeUsageCollector, promptBillingUsage } from '../src/provider-usage.mjs';
import { probeCodexRun } from '../src/official-cost.mjs';

const codexCount = { inputTokens: 75_000, cachedInputTokens: 25_000, cacheWriteInputTokens: 0, outputTokens: 10_000, reasoningOutputTokens: 1_000, totalTokens: 110_000 };
const claudeUsage = { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 25_000,
  cache_creation_input_tokens: 20_000, cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 } };
const claudeCount = { inputTokens: 100_000, outputTokens: 10_000, cachedInputTokens: 25_000, cachedWriteTokens: 20_000, totalTokens: 155_000, reasoningOutputTokens: 0 };
const claudeResponse = { _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5', token_count: claudeCount }] } } };
const sdkAssistant = (usage = claudeUsage) => ({ type: 'assistant', message: { id: 'msg-1', model: 'claude-opus-5-5', usage, content: [{ type: 'text', text: 'private prompt must not persist' }] } });

test('现用 Codex 模型按标准官价计算；逐请求证据才允许长上下文单价', () => {
  const usage = { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 };
  assert.equal(calculateProviderCost({ provider: 'openai', model: 'gpt-6.2-sol', usage }).amount, 0.2525);
  assert.equal(calculateProviderCost({ provider: 'openai', model: 'gpt-6.2-astra', usage }).amount, 1.01);
  assert.equal(calculateProviderCost({ provider: 'openai', model: 'gpt-6.2-sol', usage: { ...usage, input_tokens: 300_000 } }), null);
  assert.equal(calculateProviderCost({ provider: 'openai', model: 'gpt-6.2-sol', perRequest: true, usage: { ...usage, input_tokens: 300_000 } }).amount, 1.255);
  assert.equal(calculateProviderCost({ provider: 'openai', model: 'gpt-6.2-sol', usage: { ...usage, cache_write_input_tokens: undefined } }), null);
});

test('Claude 的输入不包含缓存，按两种写入时长分别计费', () => {
  for (const [model, expected] of [['claude-opus-5-5', 0.72], ['claude-sonnet-5-5', 0.36], ['claude-fable-5-2', 1.435]]) {
    const result = calculateProviderCost({ provider: 'anthropic', model, usage: claudeUsage });
    assert.ok(Math.abs(result.amount - expected) < 1e-12);
    assert.equal(result.priceDate, '2026-12-09');
    assert.equal(new URL(result.sourceUrl).hostname, 'platform.claude.com');
  }
  // 缺 cache_creation 细分但 cacheWriteTokens 仍在：严格定价拒绝，但保留原始观测计数、标注 partial
  const missingBreakdownResult = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation: undefined } });
  assert.equal(missingBreakdownResult.amount, null);
  assert.equal(missingBreakdownResult.costUsd, null);
  assert.equal(missingBreakdownResult.unpricedReason, 'reconcile_not_verified');
  assert.equal(extractClaudeTokenObservation({ ...claudeUsage, cache_creation: undefined }).observed.cacheWriteTokens, 20_000);
  // 缺 cache_creation_input_tokens 总量但细分仍在：同样不定价，观测计数保留
  const missingWriteTotalResult = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation_input_tokens: undefined } });
  assert.equal(missingWriteTotalResult.amount, null);
  assert.equal(missingWriteTotalResult.costUsd, null);
  assert.equal(missingWriteTotalResult.unpricedReason, 'reconcile_not_verified');
  // cache_creation_input_tokens 与 5m/1h 细分矛盾：升级为 mismatch
  const mismatchedTotalResult = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation_input_tokens: 1 } });
  assert.equal(mismatchedTotalResult.amount, null);
  assert.equal(mismatchedTotalResult.costUsd, null);
  assert.equal(mismatchedTotalResult.unpricedReason, 'reconcile_not_verified');
});

test('Gemini 标准价格包含 thinking 输出，未知别名与缺分类不猜测', () => {
  const usage = { promptTokenCount: 100_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 8_000, thoughtsTokenCount: 2_000, totalTokenCount: 110_000 };
  assert.equal(calculateProviderCost({ provider: 'google', model: 'gemini-4-neon', usage }).amount, 0.37875);
  assert.equal(calculateProviderCost({ provider: 'google', model: 'gemini-4-carbon', usage }).amount, 0.505);
  for (const invalid of [{ ...usage, thoughtsTokenCount: undefined }, { ...usage, cachedContentTokenCount: undefined }, { ...usage, totalTokenCount: 120_000 }]) {
    assert.equal(calculateProviderCost({ provider: 'google', model: 'gemini-4-neon', usage: invalid }), null);
  }
  for (const [model, expected] of [['gemini-4-neon-low', 0.37875], ['gemini-4-neon-medium', 0.37875],
    ['gemini-4-neon-high', 0.37875], ['gemini-4-neon-xhigh', 0.37875],
    ['gemini-4-carbon-low', 0.505], ['gemini-4-carbon-medium', 0.505], ['gemini-4-carbon-high', 0.505]]) {
    const result = calculateProviderCost({ provider: 'google', model, usage });
    assert.equal(result?.amount, expected, model);
    assert.equal(result.model, model);
  }
  for (const model of ['gemini-4-carbon-xhigh', 'gemini-4-neon-unknown', 'gemini-4-neon-high-extra']) {
    assert.equal(calculateProviderCost({ provider: 'google', model, usage }), null);
  }
});

test('Codex ACP prompt quota 是本轮增量且 input 不含缓存；上下文占用不能替代', () => {
  const response = { _meta: { quota: { model_usage: [{ model: 'gpt-6.2-sol', token_count: codexCount }] } } };
  const evidence = promptBillingUsage({ use: 'codex', sessionId: 'session-1', response });
  assert.equal(evidence.rows[0].usage.input_tokens, 100_000);
  assert.equal(evidence.rows[0].usage.cached_input_tokens, 25_000);
  assert.equal(promptBillingUsage({ use: 'codex', response: { usage: { used: 123, size: 272000 } } }), null);
  const bad = structuredClone(response); bad._meta.quota.model_usage[0].token_count.cachedInputTokens = undefined;
  assert.equal(promptBillingUsage({ use: 'codex', response: bad }), null);
});

test('Claude ACP 只留下分类和模型；同一消息最终用量覆盖分片，缺原始分类或模型总量不匹配则 unknown', () => {
  const collector = new ClaudeUsageCollector();
  collector.observe(sdkAssistant({ ...claudeUsage, output_tokens: 1 }));
  collector.observe(sdkAssistant());
  const evidence = promptBillingUsage({ use: 'claude', response: claudeResponse, claude: collector });
  assert.equal(evidence.rows.length, 1);
  assert.equal(evidence.rows[0].usage.output_tokens, 10_000);
  assert.equal(JSON.stringify(evidence).includes('private prompt'), false);
  assert.equal(promptBillingUsage({ use: 'claude', response: claudeResponse, claude: new ClaudeUsageCollector() }), null);
  const wrong = structuredClone(claudeResponse); wrong._meta.quota.model_usage[0].token_count.outputTokens++;
  assert.equal(promptBillingUsage({ use: 'claude', response: wrong, claude: collector }), null);
});

test('真实探针入口按执行快照计价 ACP 回执，重读不重复，套餐与历史不估算', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'provider-cost-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const billingUsage = promptBillingUsage({ use: 'codex', sessionId: 's-1', response: { _meta: { quota: { model_usage: [{ model: 'gpt-6.2-sol', token_count: codexCount }] } } } });
  const event = { type: 'result', session: 'request-1', billingUsage };
  const setup = (id, mode, events) => {
    const dir = path.join(root, 'worker', 'runs', `${id}-1`); mkdirSync(dir, { recursive: true });
    if (mode) writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'fixture-platform', mode }));
    writeFileSync(path.join(dir, 'stdout-1.log'), events.map(JSON.stringify).join('\n'));
  };
  setup(101, 'pay-as-you-go', [event, event]);
  assert.equal(probeCodexRun({ root, runId: 101 }).amount, 0.2525);
  assert.equal(probeCodexRun({ root, runId: 101 }).amount, 0.2525);
  setup(102, 'subscription', [event]); assert.equal(probeCodexRun({ root, runId: 102 }), null);
  setup(103, null, [event]); assert.equal(probeCodexRun({ root, runId: 103 }), null);
  setup(104, 'pay-as-you-go', [event, { ...event, billingUsage: { ...billingUsage, rows: [] } }]);
  assert.equal(probeCodexRun({ root, runId: 104 }), null);
});

test('原生 Claude 探针核对完整模型分账，续接累计无法分解时不把旧账再计一次', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'claude-cost-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = { type: 'result', session_id: 'claude-session', usage: claudeUsage, modelUsage: {
    'claude-opus-5-5': { inputTokens: 100_000, outputTokens: 10_000, cacheReadInputTokens: 25_000, cacheCreationInputTokens: 20_000 },
  } };
  const dir = path.join(root, 'worker', 'runs', '105-1'); mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify(result));
  assert.ok(Math.abs(probeCodexRun({ root, runId: 105 }).amount - 0.72) < 1e-12);
  const next = path.join(root, 'worker', 'runs', '106-1'); mkdirSync(next, { recursive: true });
  writeFileSync(path.join(next, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  result.modelUsage['claude-opus-5-5'].inputTokens *= 2;
  writeFileSync(path.join(next, 'stdout-1.log'), JSON.stringify(result));
  assert.equal(probeCodexRun({ root, runId: 106 }), null);
});

test('付费业务轮成功但修复轮用量不完整时，不把部分金额当成整轮估算', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cost-incomplete-repair-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const event = { type: 'result', session: 'business-request', billingUsage: promptBillingUsage({ use: 'codex',
    response: { _meta: { quota: { model_usage: [{ model: 'gpt-6.2-sol', token_count: codexCount }] } } } }) };
  const failures = ['', JSON.stringify({ finished: true, error: 'worker console session timed out' }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'timeout' } })];
  for (const [index, failure] of failures.entries()) {
    const id = 120 + index;
    const dir = path.join(root, 'worker', 'runs', `${id}-1`); mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
    writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify(event));
    writeFileSync(path.join(dir, 'stdout-2.log'), failure);
    assert.equal(probeCodexRun({ root, runId: id }), null, `unaccounted repair ${index}`);
  }
  const dir = path.join(root, 'worker', 'runs', '123-1'); mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir, 'stdout-1.log'), [JSON.stringify(event), failures[2]].join('\n'));
  assert.equal(probeCodexRun({ root, runId: 123 }), null, 'failed turn in the same stdout also invalidates partial evidence');
});

test('同一 Codex 线程换模型后，旧轮次按自己的 turn_context 计价', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cost-model-rotation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const threadId = '11111111-2222-3333-4444-555555555555';
  const sessionDir = path.join(root, '.codex', 'sessions', '2026', '12', '09'); mkdirSync(sessionDir, { recursive: true });
  const usage = { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10 };
  const newer = { input_tokens: 200, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 20 };
  const events = [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'a' } },
    { type: 'turn_context', payload: { turn_id: 'a', model: 'gpt-6.2-sol' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: usage, last_token_usage: usage } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'a' } },
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'b' } },
    { type: 'turn_context', payload: { turn_id: 'b', model: 'gpt-6.2-astra' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 300, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 30 }, last_token_usage: newer } } },
    { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'b' } },
  ];
  writeFileSync(path.join(sessionDir, `rollout-${threadId}.jsonl`), events.map(JSON.stringify).join('\n'));
  const dir = path.join(root, 'worker', 'runs', '108-1'); mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir, 'stdout-1.log'), [{ type: 'thread.started', thread_id: threadId }, { type: 'turn.completed', usage }].map(JSON.stringify).join('\n'));
  assert.equal(probeCodexRun({ root, homeDir: root, runId: 108 }).amount, 0.0003);
});

test('终态探针缓存到期后重新核对新增 attempt，不把第一次的金额永久冻结', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cost-late-attempt-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const evidence = promptBillingUsage({ use: 'codex', response: { _meta: { quota: { model_usage: [{ model: 'gpt-6.2-sol', token_count: codexCount }] } } } });
  const writeAttempt = attempt => {
    const dir = path.join(root, 'worker', 'runs', `109-${attempt}`); mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
    writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify({ type: 'result', session: `request-${attempt}`, billingUsage: evidence }));
  };
  writeAttempt(1);
  assert.equal(probeCodexRun({ root, runId: 109, now: () => 0 }).amount, 0.2525);
  writeAttempt(2);
  assert.equal(probeCodexRun({ root, runId: 109, now: () => 16_000 }).amount, 0.505);
});

test('extractClaudeTokenObservation 宽松保留任意原始计数，绝不因缺失或矛盾清零', () => {
  // 完整一致：verified + breakdown 匹配
  const full = extractClaudeTokenObservation(claudeUsage);
  assert.equal(full.reconcileStatus, 'verified');
  assert.equal(full.cacheWriteBreakdownPresent, true);
  assert.deepEqual(full.observed, { inputTokens: 100_000, cacheReadTokens: 25_000, cacheWriteTokens: 20_000, outputTokens: 10_000, cacheWrite5mTokens: 15_000, cacheWrite1hTokens: 5_000 });

  // 缺 outputTokens：不清零已有计数，标 partial
  const missingOutput = extractClaudeTokenObservation({ ...claudeUsage, output_tokens: undefined });
  assert.equal(missingOutput.observed.outputTokens, undefined);
  assert.equal(missingOutput.observed.inputTokens, 100_000);
  assert.equal(missingOutput.reconcileStatus, 'partial');

  // cacheWriteTokens > 0 但缺 5m/1h 细分：标 partial，不清零其它计数
  const missingBreakdown = extractClaudeTokenObservation({ ...claudeUsage, cache_creation: undefined });
  assert.equal(missingBreakdown.cacheWriteBreakdownPresent, false);
  assert.equal(missingBreakdown.reconcileStatus, 'partial');
  assert.equal(missingBreakdown.observed.cacheWriteTokens, 20_000);

  // 5m+1h 与 cacheWriteTokens 矛盾：升级 mismatch，但不清零任何原始计数
  const mismatch = extractClaudeTokenObservation({ ...claudeUsage, cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 15_000 } });
  assert.equal(mismatch.reconcileStatus, 'mismatch');
  assert.equal(mismatch.cacheWriteBreakdownPresent, false);
  assert.deepEqual(mismatch.observed, { inputTokens: 100_000, cacheReadTokens: 25_000, cacheWriteTokens: 20_000, outputTokens: 10_000, cacheWrite5mTokens: 15_000, cacheWrite1hTokens: 15_000 });

  // cacheWriteTokens === 0 且无缓存写：breakdownPresent 为 true，verified
  const noWrite = extractClaudeTokenObservation({ input_tokens: 100, cache_read_input_tokens: 10, cache_creation_input_tokens: 0, output_tokens: 20 });
  assert.equal(noWrite.reconcileStatus, 'verified');
  assert.equal(noWrite.cacheWriteBreakdownPresent, true);

  // 上游显式声明 verified 但数值矛盾：升级为 mismatch
  const declaredButWrong = extractClaudeTokenObservation({ ...claudeUsage, reconcileStatus: 'verified', cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 } });
  assert.equal(declaredButWrong.reconcileStatus, 'mismatch');

  // 上游显式声明 partial：即使数值一致也遵循 partial
  const declaredPartial = extractClaudeTokenObservation({ ...claudeUsage, reconcileStatus: 'partial' });
  assert.equal(declaredPartial.reconcileStatus, 'partial');

  // 非 Claude 形状（inputTokens 驼峰别名 + 扁平 cacheWrite5mTokens/cacheWrite1hTokens）
  const flatAliases = extractClaudeTokenObservation({ inputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 50, cacheWrite5mTokens: 30, cacheWrite1hTokens: 20, outputTokens: 60 });
  assert.equal(flatAliases.reconcileStatus, 'verified');
  assert.equal(flatAliases.cacheWriteBreakdownPresent, true);

  // 完全无法识别的形状返回 null
  assert.equal(extractClaudeTokenObservation({ foo: 'bar' }), null);
  assert.equal(extractClaudeTokenObservation(null), null);
});

test('claudeTokenUsage 严格门控：只有完整一致的观测才可用于严格定价', () => {
  assert.deepEqual(claudeTokenUsage(claudeUsage), {
    input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000,
    cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
  });
  assert.equal(claudeTokenUsage({ ...claudeUsage, output_tokens: undefined }), null);
  assert.equal(claudeTokenUsage({ ...claudeUsage, cache_creation: undefined }), null);
  assert.equal(claudeTokenUsage({ ...claudeUsage, cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 } }), null);
  assert.equal(claudeTokenUsage(null), null);
});

test('calculateProviderCost Anthropic 严格定价：verified 才计算，否则 costUsd:null 且保留观测', () => {
  const verified = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: claudeUsage });
  assert.ok(Math.abs(verified.amount - 0.72) < 1e-12);
  assert.equal(verified.costUsd, verified.amount);
  assert.equal(verified.totalCostUsd, verified.amount);
  assert.equal(verified.unpricedReason, undefined);

  // 缺费率表 -> rate_unavailable，但不清零观测计数
  const noRate = calculateProviderCost({ provider: 'anthropic', model: 'claude-unknown-model', usage: claudeUsage });
  assert.equal(noRate.costUsd, null);
  assert.equal(noRate.amount, null);
  assert.equal(noRate.unpricedReason, 'rate_unavailable');

  // 缺 outputTokens -> reconcile 不是 verified -> reconcile_not_verified，观测计数仍保留
  const missingOutput = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, output_tokens: undefined } });
  assert.equal(missingOutput.costUsd, null);
  assert.equal(missingOutput.unpricedReason, 'reconcile_not_verified');

  // 有 cacheWriteTokens 但缺 5m/1h 细分（其余字段完整，reconcile 判为 partial 而非 breakdown 缺失）-> reconcile_not_verified
  const missingBreakdown = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation: undefined } });
  assert.equal(missingBreakdown.costUsd, null);
  assert.equal(missingBreakdown.unpricedReason, 'reconcile_not_verified');

  // 上游显式 verified 但 5m/1h 与总量矛盾 -> 升级为 mismatch -> reconcile_not_verified
  const mismatch = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, reconcileStatus: 'verified', cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 } } });
  assert.equal(mismatch.costUsd, null);
  assert.equal(mismatch.unpricedReason, 'reconcile_not_verified');

  // cacheWriteTokens === 0（无需细分）+ verified -> 可定价，且 breakdownPresent 为 true
  const zeroWrite = calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 0, output_tokens: 10_000 } });
  // 100k*4 + 25k*0.2 + 10k*20 (opus) = 0.605；零缓存写不引入任何写入费。
  assert.ok(Math.abs(zeroWrite.amount - 0.605) < 1e-12);
  assert.equal(zeroWrite.costUsd, zeroWrite.amount);
});
