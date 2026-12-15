import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { calculateProviderCost } from '../src/provider-cost.mjs';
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
  assert.equal(calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation: undefined } }), null);
  assert.equal(calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation_input_tokens: undefined } }), null);
  assert.equal(calculateProviderCost({ provider: 'anthropic', model: 'claude-opus-5-5', usage: { ...claudeUsage, cache_creation_input_tokens: 1 } }), null);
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
