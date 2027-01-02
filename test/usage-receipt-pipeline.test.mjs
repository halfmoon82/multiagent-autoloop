import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  ClaudeUsageCollector,
  billingUsageToHubUsage,
  extractProviderUsage,
  extractReportedCostUsd,
  nativeGoogleBillingUsage,
  normalizeTokenUsage,
  promptBillingUsage,
  USAGE_LEDGER_FILENAME,
} from '../src/provider-usage.mjs';
import {
  buildHubAcpResultEvent,
  canonicalPlatformFromHint,
  diagnoseUsageReceipts,
  extractRunUsageFromLogs,
  parseHubAcpPluginOutput,
  readHubAcpReceipt,
} from '../src/hub-acp-usage.mjs';
import { runBackgroundWorker } from '../src/hub-acp-worker.mjs';
import { optStageAgentId } from '../src/opt-chain.mjs';
import { execFileSync } from 'node:child_process';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { hubWorkerPluginSource, workerPluginSource } from '../src/console-acp-plugin.mjs';
import { fakeAcp } from './fake-acp.mjs';
import {
  attachOfficialCostToNodeRuns,
  attachOfficialCostToRuns,
  probeCodexRun,
} from '../src/official-cost.mjs';

const makeRoot = t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-receipt-pipeline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};

const writeAttempt = (root, runId, attempt, { platform = null, mode = null, stdout = [], file = 'stdout-1.log' } = {}) => {
  const dir = path.join(root, 'worker', 'runs', `${runId}-${attempt}`);
  mkdirSync(dir, { recursive: true });
  if (platform && mode) writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform, mode }));
  const content = typeof stdout === 'string' ? stdout : stdout.map(line => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
  writeFileSync(path.join(dir, file), content);
  return dir;
};

test('四平台缓存 Token 语义归一化：已含在 input 内的缓存绝不二次累加，且重复归一化幂等', () => {
  // Codex 原生：input_tokens 已含 cached_input_tokens
  const codexNative = normalizeTokenUsage({ input_tokens: 100_000, cached_input_tokens: 25_000, output_tokens: 10_000 }, { provider: 'openai' });
  assert.deepEqual(codexNative, { input: 100_000, output: 10_000, cached: 25_000 });

  // Codex ACP token_count（非含缓存形式：totalTokens = input + cached + cacheWrite + output）
  const codexAcpExclusive = normalizeTokenUsage({
    inputTokens: 75_000, cachedInputTokens: 25_000, cacheWriteInputTokens: 0,
    outputTokens: 10_000, reasoningOutputTokens: 1_000, totalTokens: 110_000,
  }, { provider: 'openai' });
  assert.deepEqual(codexAcpExclusive, { input: 100_000, output: 10_000, cached: 25_000 });

  // Codex ACP 含缓存形式（totalTokens = input + output，cached <= input）：绝不二次加 25_000
  const codexAcpInclusive = normalizeTokenUsage({
    inputTokens: 100_000, cachedInputTokens: 25_000, cacheWriteInputTokens: 0,
    outputTokens: 10_000, reasoningOutputTokens: 1_000, totalTokens: 110_000,
  }, { provider: 'openai' });
  assert.deepEqual(codexAcpInclusive, { input: 100_000, output: 10_000, cached: 25_000 });

  // Claude 原生：input_tokens 不含 cache_read/cache_creation，应合入总 input
  const claudeNative = normalizeTokenUsage({
    input_tokens: 100_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000, output_tokens: 10_000,
  }, { provider: 'anthropic' });
  assert.deepEqual(claudeNative, { input: 145_000, output: 10_000, cached: 25_000, cacheWrite: 20_000 });

  // Antigravity / Gemini：promptTokenCount 已含 cachedContentTokenCount，output 含独立 thoughtsTokenCount
  const gemini = normalizeTokenUsage({
    promptTokenCount: 100_000, cachedContentTokenCount: 25_000,
    candidatesTokenCount: 8_000, thoughtsTokenCount: 2_000, totalTokenCount: 110_000,
  }, { provider: 'google' });
  assert.deepEqual(gemini, { input: 100_000, output: 10_000, cached: 25_000 });

  // ACP 标准 Usage（含 cachedReadTokens 在 inputTokens 内，且 totalTokens 证明不重加）
  const acpInclusive = normalizeTokenUsage({
    inputTokens: 80_000, cachedReadTokens: 20_000, outputTokens: 5_000, thoughtTokens: 1_000, totalTokens: 86_000,
  });
  assert.deepEqual(acpInclusive, { input: 80_000, output: 6_000, cached: 20_000 });

  // 对已归一化 Hub usage 再次归一化必须幂等（cached 不再加回 input）
  assert.deepEqual(normalizeTokenUsage(codexNative), { input: 100_000, output: 10_000, cached: 25_000 });
  assert.deepEqual(normalizeTokenUsage(claudeNative), { input: 145_000, output: 10_000, cached: 25_000, cacheWrite: 20_000 });

  // 上下文占用 usage_update（used/size）与非法/矛盾计数一律 fail-closed 返回 null
  assert.equal(normalizeTokenUsage({ used: 900_000, size: 1_000_000 }), null);
  assert.equal(normalizeTokenUsage({ input_tokens: 100, cached_input_tokens: 200, output_tokens: 10 }, { provider: 'openai' }), null);
  assert.equal(normalizeTokenUsage({ inputTokens: 100, cachedReadTokens: 20, outputTokens: 10, totalTokens: 999 }), null);
  assert.equal(normalizeTokenUsage({ input: -1, output: 10 }), null);
});

test('实报费用提取仅采信明确 USD 金额，绝不把 credits 或未知币种伪造成美元', () => {
  assert.equal(extractReportedCostUsd({ total_cost_usd: 0.72 }), 0.72);
  assert.equal(extractReportedCostUsd({ cost_usd: 0.15 }), 0.15);
  assert.equal(extractReportedCostUsd({ cost: { amount: 0.42, currency: 'USD' } }), 0.42);
  assert.equal(extractReportedCostUsd({ cost: { amount: 12, currency: 'credits' } }), null);
  assert.equal(extractReportedCostUsd({ credits: 12 }), null);
  assert.equal(extractReportedCostUsd({ total_cost_usd: -1 }), null);
  assert.equal(extractReportedCostUsd({ total_cost_usd: Number.NaN }), null);
});

test('四平台原生启动器与 hub-acp 回执帧解析：Token、实报费用、部分取消回退与无用量诚实标记', () => {
  // 1) Codex 原生多 turn 累加（不缺 cache_write_input_tokens 也能提取 Token）
  const codexNativeReceipt = readHubAcpReceipt([
    JSON.stringify({ type: 'thread.started', thread_id: '11111111-2222-3333-4444-555566667777' }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50_000, cached_input_tokens: 10_000, output_tokens: 2_000 } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30_000, cached_input_tokens: 5_000, output_tokens: 1_000 } }),
  ].join('\n'), { platform: 'codex', channel: 'native' });
  assert.equal(codexNativeReceipt.reported, true);
  assert.deepEqual(codexNativeReceipt.usage, { input: 80_000, output: 3_000, cached: 15_000 });
  assert.equal(codexNativeReceipt.usage.cost, undefined);
  assert.equal(codexNativeReceipt.protocolUnreported, false);

  // 2) Claude 原生 stream-json：assistant + result 不双倍累加，提取 total_cost_usd
  const claudeNativeReceipt = readHubAcpReceipt([
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-opus-5-5', usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000 } } }),
    JSON.stringify({
      type: 'result', uuid: 'r1', total_cost_usd: 0.72,
      usage: { input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000 },
      modelUsage: { 'claude-opus-5-5': { inputTokens: 100_000, outputTokens: 10_000, cacheReadInputTokens: 25_000, cacheCreationInputTokens: 20_000 } },
    }),
  ].join('\n'), { platform: 'claude', channel: 'native' });
  assert.deepEqual(claudeNativeReceipt.usage, { input: 145_000, output: 10_000, cached: 25_000, cacheWrite: 20_000, cost: 0.72 });

  // 2b) Claude 原生中途取消无 result 帧：按 message.id 去重保留已生 assistant 用量
  const claudeCancelled = readHubAcpReceipt([
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000, output_tokens: 20, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } }),
    JSON.stringify({ type: 'assistant', message: { id: 'm1', model: 'claude-sonnet-5-5', usage: { input_tokens: 1_000, output_tokens: 200, cache_read_input_tokens: 500, cache_creation_input_tokens: 0 } } }),
  ].join('\n'), { platform: 'claude', channel: 'native' });
  assert.deepEqual(claudeCancelled.usage, { input: 1_500, output: 200, cached: 500 });

  // 3) Antigravity / Gemini 原生 usageMetadata 帧
  const agyNative = readHubAcpReceipt([
    JSON.stringify({
      type: 'result', model: 'gemini-4-neon',
      usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 8_000, thoughtsTokenCount: 2_000, totalTokenCount: 110_000 },
    }),
  ].join('\n'), { platform: 'antigravity', channel: 'native' });
  assert.deepEqual(agyNative.usage, { input: 100_000, output: 10_000, cached: 25_000 });
  assert.equal(agyNative.usage.cost, undefined);

  // 4) WorkBuddy 原生 --print stream-json 带 Token 与 credits：提取 Token，绝不把 credits 当美元
  const wbNative = readHubAcpReceipt([
    JSON.stringify({ type: 'usage_update', usage: { input_tokens: 4_000, cached_input_tokens: 1_000, output_tokens: 500 }, credits: 12 }),
    JSON.stringify({ type: 'result', subtype: 'success', finished: true, text: 'done' }),
  ].join('\n'), { platform: 'workbuddy', channel: 'native' });
  assert.deepEqual(wbNative.usage, { input: 4_000, output: 500, cached: 1_000 });
  assert.equal(wbNative.usage.cost, undefined);

  // 5) WorkBuddy / Antigravity ACP 协议无用量帧（仅有上下文 usage_update 和终态 text）：如实标未上报，不编造
  const wbAcpEmpty = readHubAcpReceipt([
    JSON.stringify({ session: 'req-1', started: true }),
    JSON.stringify({ sessionUpdate: 'usage_update', used: 900_000, size: 1_000_000 }),
    JSON.stringify({ type: 'result', subtype: 'success', session: 'req-1', text: 'ok', finished: true }),
  ].join('\n'), { platform: 'workbuddy', channel: 'hub-acp' });
  assert.equal(wbAcpEmpty.reported, false);
  assert.equal(wbAcpEmpty.tokenReported, false);
  assert.equal(wbAcpEmpty.usage, null);
  assert.equal(wbAcpEmpty.protocolUnreported, true);
});

test('hub-acp 回执构建与插件输出解析：四平台 ACP 帧正确写回 Hub usage，解析异常不阻断业务收口', () => {
  // Antigravity ACP 标准 Usage（非严格 Gemini 计价字段）：promptBillingUsage 传递 hubUsage 但不伪造计价 rows
  const agyResponse = {
    stopReason: 'end_turn',
    usage: { inputTokens: 60_000, cachedReadTokens: 15_000, outputTokens: 4_000, thoughtTokens: 1_000, totalTokens: 65_000 },
  };
  const agyBilling = promptBillingUsage({ use: 'acp', sessionId: 's-agy', response: agyResponse });
  assert.ok(agyBilling);
  assert.deepEqual(billingUsageToHubUsage(agyBilling), { input: 60_000, output: 5_000, cached: 15_000 });

  // Antigravity ACP 完整 Gemini usageMetadata + 规范模型：既提取 Token 也产出 Google 计价证据
  const geminiResponse = {
    stopReason: 'end_turn',
    _meta: {
      quota: {
        model_usage: [{
          model: 'gemini-4-neon',
          usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 8_000, thoughtsTokenCount: 2_000, totalTokenCount: 110_000 },
        }],
      },
    },
  };
  const geminiBilling = promptBillingUsage({ use: 'acp', sessionId: 's-gem', response: geminiResponse });
  assert.equal(geminiBilling.provider, 'google');
  assert.equal(geminiBilling.rows.length, 1);
  assert.deepEqual(billingUsageToHubUsage(geminiBilling), { input: 100_000, output: 10_000, cached: 25_000 });

  // Claude ACP 无原始 SDK 消息：promptBillingUsage 保持 fail-closed（null），但 extractProviderUsage 与 buildHubAcpResultEvent 仍可提取真实 Token
  const claudeQuotaResponse = {
    stopReason: 'end_turn',
    _meta: {
      quota: {
        model_usage: [{
          model: 'claude-opus-5-5',
          token_count: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 5_000, cachedWriteTokens: 1_000, totalTokens: 18_000 },
        }],
      },
    },
  };
  assert.equal(promptBillingUsage({ use: 'claude', response: claudeQuotaResponse, claude: new ClaudeUsageCollector() }), null);
  const claudeExtracted = extractProviderUsage({ use: 'claude', platform: 'claude', response: claudeQuotaResponse });
  assert.deepEqual({ input: claudeExtracted.input, output: claudeExtracted.output, cached: claudeExtracted.cached, cacheWrite: claudeExtracted.cacheWrite }, {
    input: 16_000, output: 2_000, cached: 5_000, cacheWrite: 1_000,
  });

  // buildHubAcpResultEvent 写回 Hub usage 字段；无用量协议帧不写假 usage
  const built = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-claude', text: 'completed', finished: true },
    { platform: 'claude', use: 'claude', response: claudeQuotaResponse },
  );
  assert.deepEqual(built.usage, { input: 16_000, output: 2_000, cached: 5_000, cacheWrite: 1_000 });

  const builtEmpty = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-wb', text: 'completed', finished: true },
    { platform: 'workbuddy', use: 'acp', response: { stopReason: 'end_turn' }, updates: [{ sessionUpdate: 'usage_update', used: 50_000, size: 200_000 }] },
  );
  assert.equal(builtEmpty.usage, undefined);

  // parseHubAcpPluginOutput 从只含 billingUsage 的旧式 worker stdout 也能补出 Hub result.usage
  const parsed = parseHubAcpPluginOutput([
    JSON.stringify({ session: 'req-agy', started: true }),
    JSON.stringify({ type: 'result', subtype: 'success', session: 'req-agy', text: 'done', finished: true, billingUsage: agyBilling }),
  ].join('\n'), 0, '');
  assert.equal(parsed.finished, true);
  assert.deepEqual(parsed.usage, { input: 60_000, output: 5_000, cached: 15_000 });

  // 畸形对象 / getter 抛错的异常回执绝不阻断业务轮次收口
  const throwingResponse = {};
  Object.defineProperty(throwingResponse, '_meta', { get() { throw new Error('boom'); } });
  const safeBuilt = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-err', text: 'business-ok', finished: true },
    { platform: 'antigravity', use: 'acp', response: throwingResponse },
  );
  assert.equal(safeBuilt.finished, true);
  assert.equal(safeBuilt.text, 'business-ok');
  assert.equal(safeBuilt.usage, undefined);

  // 畸形 JSON 行混杂在 stdout 中也不阻断有效帧提取
  const noisy = readHubAcpReceipt('{broken json\n{"type":"turn.completed","usage":{"input_tokens":500,"cached_input_tokens":100,"output_tokens":50}}\nnot-json', { platform: 'codex' });
  assert.deepEqual(noisy.usage, { input: 500, output: 50, cached: 100 });
});

test('official-cost 与日志探针协同：补齐 Hub 缺失 Token 与实报费用、不覆盖已有 Hub 费用、不把官价写入 cost、支持原生 Gemini 规范模型', t => {
  const root = makeRoot(t);
  const now = new Date().toISOString();

  // Run 201：Claude 原生完成但 Hub run.usage 缺失 -> 从 stdout 补齐 Token 与 total_cost_usd，且按量官价独立在 officialCost
  writeAttempt(root, 201, 1, {
    platform: 'claude', mode: 'pay-as-you-go',
    stdout: [{
      type: 'result', uuid: 'u-201', total_cost_usd: 0.72,
      usage: {
        input_tokens: 100_000, output_tokens: 10_000, cache_read_input_tokens: 25_000, cache_creation_input_tokens: 20_000,
        cache_creation: { ephemeral_5m_input_tokens: 15_000, ephemeral_1h_input_tokens: 5_000 },
      },
      modelUsage: { 'claude-opus-5-5': { inputTokens: 100_000, outputTokens: 10_000, cacheReadInputTokens: 25_000, cacheCreationInputTokens: 20_000 } },
    }],
  });

  // Run 202：Antigravity 原生规范模型 gemini-4-neon -> 补齐 Token（不重加 cached）+ 独立 officialCost，不写 usage.cost
  const geminiNativeEvent = {
    type: 'result', uuid: 'u-202', model: 'gemini-4-neon',
    usageMetadata: { promptTokenCount: 100_000, cachedContentTokenCount: 25_000, candidatesTokenCount: 8_000, thoughtsTokenCount: 2_000, totalTokenCount: 110_000 },
  };
  assert.ok(nativeGoogleBillingUsage(geminiNativeEvent));
  writeAttempt(root, 202, 1, { platform: 'antigravity', mode: 'pay-as-you-go', stdout: [geminiNativeEvent] });

  // Run 203：Antigravity 未知显示别名 -> 补齐 Token，officialCost 必须保持 undefined（不猜测）
  writeAttempt(root, 203, 1, {
    platform: 'antigravity', mode: 'pay-as-you-go',
    stdout: [{ ...geminiNativeEvent, uuid: 'u-203', model: 'gemini-4-neon-unknown' }],
  });

  // Run 204：WorkBuddy 套餐原生 stream-json -> 补齐 Token，credits 不当美元，officialCost 保持 undefined
  writeAttempt(root, 204, 1, {
    platform: 'workbuddy', mode: 'subscription',
    stdout: [{ type: 'usage_update', usage: { input_tokens: 8_000, cached_input_tokens: 2_000, output_tokens: 1_000 }, credits: 9 }],
  });

  // Run 205：Hub 已上报 cost: 1.50 与 input: 500 -> 绝不覆盖 Hub 原值
  writeAttempt(root, 205, 1, {
    platform: 'claude', mode: 'pay-as-you-go',
    stdout: [{ type: 'result', uuid: 'u-205', total_cost_usd: 9.99, usage: { input_tokens: 99_000, output_tokens: 9_000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }],
  });

  // Run 206：两次重试 attempt（同一 attempt 内重复 result 去重，跨 attempt 累加）
  const dupEvent = { type: 'result', session: 'req-a1', billingUsage: promptBillingUsage({
    use: 'acp', sessionId: 's-206-1',
    response: { stopReason: 'end_turn', usage: { inputTokens: 10_000, cachedReadTokens: 2_000, outputTokens: 1_000, totalTokens: 11_000 } },
  }) };
  writeAttempt(root, 206, 1, { platform: 'antigravity', mode: 'pay-as-you-go', stdout: [dupEvent, dupEvent] });
  writeAttempt(root, 206, 2, {
    platform: 'antigravity', mode: 'pay-as-you-go',
    stdout: [{ type: 'result', session: 'req-a2', billingUsage: promptBillingUsage({
      use: 'acp', sessionId: 's-206-2',
      response: { stopReason: 'end_turn', usage: { inputTokens: 20_000, cachedReadTokens: 5_000, outputTokens: 2_000, totalTokens: 22_000 } },
    }) }],
  });

  const runs = [
    { id: 201, state: 'done', finishedAt: now, claimedAt: now, usage: null },
    { id: 202, state: 'done', finishedAt: now, claimedAt: now, usage: null },
    { id: 203, state: 'done', finishedAt: now, claimedAt: now, usage: null },
    { id: 204, state: 'done', finishedAt: now, claimedAt: now, usage: null },
    { id: 205, state: 'done', finishedAt: now, claimedAt: now, usage: { input: 500, output: 50, cost: 1.5 } },
    { id: 206, state: 'done', finishedAt: now, claimedAt: now, attempts: 2, usage: null },
  ];
  const projected = attachOfficialCostToRuns({ root, runs });

  // 201
  assert.equal(projected[0].usage.input, 145_000);
  assert.equal(projected[0].usage.output, 10_000);
  assert.equal(projected[0].usage.cached, 25_000);
  assert.equal(projected[0].usage.cost, 0.72);
  assert.ok(Math.abs(projected[0].usage.officialCost.amount - 0.72) < 1e-12);
  assert.deepEqual(projected[0].usage.billing, { priced: 1 });

  // 202
  assert.equal(projected[1].usage.input, 100_000);
  assert.equal(projected[1].usage.output, 10_000);
  assert.equal(projected[1].usage.cached, 25_000);
  assert.equal(projected[1].usage.cost, undefined);
  assert.equal(projected[1].usage.officialCost.amount, 0.37875);
  assert.equal(probeCodexRun({ root, runId: 202 }).amount, 0.37875);

  // 203（显示别名 fail-closed）
  assert.equal(projected[2].usage.input, 100_000);
  assert.equal(projected[2].usage.cost, undefined);
  assert.equal(projected[2].usage.officialCost, undefined);
  assert.deepEqual(projected[2].usage.billing, { unavailable: 1 });

  // 204（套餐）
  assert.equal(projected[3].usage.input, 8_000);
  assert.equal(projected[3].usage.output, 1_000);
  assert.equal(projected[3].usage.cached, 2_000);
  assert.equal(projected[3].usage.cost, undefined);
  assert.equal(projected[3].usage.officialCost, undefined);
  assert.deepEqual(projected[3].usage.billing, { subscription: 1 });

  // 205（保留 Hub 原值）
  assert.equal(projected[4].usage.input, 500);
  assert.equal(projected[4].usage.output, 50);
  assert.equal(projected[4].usage.cost, 1.5);

  // 206（重读去重 + 跨 attempt 累加）
  assert.equal(projected[5].usage.input, 30_000);
  assert.equal(projected[5].usage.output, 3_000);
  assert.equal(projected[5].usage.cached, 7_000);

  // NodeRuns 投影与 Runs 完全对齐
  const nodeRuns = attachOfficialCostToNodeRuns({
    root,
    nodeRuns: runs.map(r => ({ hub: { hubRun: r.id }, hubAttempts: r.attempts, status: 'done', usage: r.usage })),
  });
  assert.deepEqual(nodeRuns.map(n => n.usage), projected.map(r => r.usage));

  // extractRunUsageFromLogs 直接校验
  const logReceipt = extractRunUsageFromLogs({ root, runId: 206 });
  assert.deepEqual(logReceipt.usage, { input: 30_000, output: 3_000, cached: 7_000 });
});

test('只读诊断聚合 diagnoseUsageReceipts：按平台与通道准确输出总轮次、Token/计费覆盖与缺失率，区分协议不上报与真实漏采', t => {
  const root = makeRoot(t);
  const now = new Date().toISOString();
  const agents = {
    'codex-tier-standard': { use: 'codex', command: ['codex'] },
    'coord-acp-claude-tier-standard': { use: 'hub-acp', command: ['hub-session', 'claude-tier-standard'] },
    'claude-tier-standard': { use: 'claude', command: ['claude'] },
    'coord-acp-antigravity-tier-standard': { use: 'hub-acp', command: ['hub-session', 'antigravity-tier-standard'] },
    'antigravity-tier-standard': { use: 'acp', command: ['/usr/local/bin/agy', 'acp'] },
    'coord-acp-workbuddy-tier-standard': { use: 'hub-acp', command: ['hub-session', 'workbuddy-tier-standard'] },
    'workbuddy-tier-standard': { use: 'acp', command: ['/usr/local/bin/codebuddy', '--acp'] },
    'dag-stall-scan': { use: 'command', command: ['node', 'scan.mjs'] },
  };

  // Run 301：Codex 原生有 Token + 官价
  // Run 302：Claude hub-acp 有 Token + 实报费用
  // Run 303：Claude hub-acp 缺 Token 且缺计费（真实漏采，无日志）
  // Run 304：Antigravity hub-acp 有 Token + 按量无法计算（有明确计费状态 unavailable）
  // Run 305：Antigravity hub-acp 协议未上报（日志只有 context usage_update + end_turn）
  writeAttempt(root, 305, 1, {
    platform: 'antigravity', mode: 'pay-as-you-go',
    stdout: [
      { sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 },
      { type: 'result', subtype: 'success', session: 'req-305', text: 'ok', finished: true },
    ],
  });
  // Run 306：WorkBuddy hub-acp 协议未上报 + 套餐状态
  writeAttempt(root, 306, 1, {
    platform: 'workbuddy', mode: 'subscription',
    stdout: [{ type: 'result', subtype: 'success', session: 'req-306', text: 'ok', finished: true }],
  });

  const runs = [
    { id: 301, agent: 'codex-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { input: 1000, output: 100, billing: { priced: 1 }, officialCost: { amount: 0.01 } } },
    { id: 302, agent: 'coord-acp-claude-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { input: 2000, output: 200, cost: 0.05, billing: { priced: 1 } } },
    { id: 303, agent: 'coord-acp-claude-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { billing: { unknown: 1 } } },
    { id: 304, agent: 'coord-acp-antigravity-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { input: 3000, output: 300, billing: { unavailable: 1 } } },
    { id: 305, agent: 'coord-acp-antigravity-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { billing: { unavailable: 1 } } },
    { id: 306, agent: 'coord-acp-workbuddy-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { billing: { subscription: 1 } } },
    { id: 307, agent: 'dag-stall-scan', state: 'done', finishedAt: now, claimedAt: now, usageNoModel: true },
    { id: 308, agent: 'codex-tier-standard', state: 'running', claimedAt: now },
  ];

  const snapshot = JSON.stringify(runs);
  const report = diagnoseUsageReceipts({ runs, agents, root });

  // 只读不改原输入
  assert.equal(JSON.stringify(runs), snapshot);
  assert.equal(report.excludedNoModel, 1);
  assert.equal(report.excludedIncomplete, 1);

  // 总计：6 条模型终态轮次，3 条有 Token（缺失率 0.5），5 条有明确计费状态（缺失率 1/6），2 条协议未上报，1 条真实漏采
  assert.equal(report.totals.totalRounds, 6);
  assert.equal(report.totals.tokenRounds, 3);
  assert.equal(report.totals.missingTokenRounds, 3);
  assert.equal(report.totals.tokenMissingRate, 0.5);
  assert.equal(report.totals.billingStateRounds, 5);
  assert.equal(report.totals.missingBillingRounds, 1);
  assert.ok(Math.abs(report.totals.billingMissingRate - 1 / 6) < 1e-12);
  assert.equal(report.totals.protocolUnreportedRounds, 2);
  assert.equal(report.totals.unexpectedMissingTokenRounds, 1);

  // 分平台验证
  assert.equal(report.byPlatform.codex.tokenMissingRate, 0);
  assert.equal(report.byPlatform.claude.totalRounds, 2);
  assert.equal(report.byPlatform.claude.tokenMissingRate, 0.5);
  assert.equal(report.byPlatform.claude.billingMissingRate, 0.5);
  assert.equal(report.byPlatform.claude.unexpectedMissingTokenRounds, 1);
  assert.equal(report.byPlatform.antigravity.totalRounds, 2);
  assert.equal(report.byPlatform.antigravity.tokenMissingRate, 0.5);
  assert.equal(report.byPlatform.antigravity.protocolUnreportedRounds, 1);
  assert.equal(report.byPlatform.antigravity.unexpectedMissingTokenRounds, 0);
  assert.equal(report.byPlatform.workbuddy.totalRounds, 1);
  assert.equal(report.byPlatform.workbuddy.tokenMissingRate, 1);
  assert.equal(report.byPlatform.workbuddy.billingMissingRate, 0);
  assert.equal(report.byPlatform.workbuddy.protocolUnreportedRounds, 1);

  // 分通道与平台+通道组合验证
  assert.equal(report.byChannel.native.totalRounds, 1);
  assert.equal(report.byChannel.native.tokenMissingRate, 0);
  assert.equal(report.byChannel['hub-acp'].totalRounds, 5);
  assert.equal(report.byChannel['hub-acp'].tokenRounds, 2);
  assert.equal(report.byPlatformChannel['claude:hub-acp'].tokenMissingRate, 0.5);
  assert.equal(report.byPlatformChannel['workbuddy:hub-acp'].protocolUnreportedRounds, 1);

  // 循环桥接定义不会导致栈溢出
  const cyclic = diagnoseUsageReceipts({
    runs: [{ id: 399, agent: 'loop-a', state: 'done', finishedAt: now, claimedAt: now, usage: null }],
    agents: {
      'loop-a': { use: 'hub-acp', command: ['hub-session', 'loop-b'] },
      'loop-b': { use: 'hub-acp', command: ['hub-session', 'loop-a'] },
    },
  });
  assert.equal(cyclic.byPlatform.unknown.totalRounds, 1);
});

test('端到端 hub-acp 链路：Antigravity 与 WorkBuddy 经真实 manager、finish、worker stdout 到 attachOfficialCostToRuns 与诊断', async t => {
  const root = makeRoot(t);
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      antigravity: { worker: 'w', use: 'acp', access: 'edit', command: ['/usr/local/bin/agy', 'acp'] },
      'coord-acp-antigravity': { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'antigravity'] },
      workbuddy: { worker: 'w', use: 'acp', access: 'edit', command: ['/usr/local/bin/codebuddy', '--acp'] },
      'coord-acp-workbuddy': { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'workbuddy'] },
    },
    rules: [],
  }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    billingByPlatform: { antigravity: 'pay-as-you-go', workbuddy: 'subscription' },
    fullAccessByPlatform: { antigravity: false, workbuddy: false },
  }));

  const runBridgeTurn = async ({ runId, command, model, promptResponse }) => {
    const dir = path.join(root, 'worker', 'runs', `${runId}-1`);
    mkdirSync(dir, { recursive: true });
    const contextFile = path.join(dir, 'context.json');
    writeFileSync(contextFile, '{}');
    const fake = fakeAcp({
      newModel: model,
      modelValue: model,
      promptResponse,
      updates: [
        { sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 },
        { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed' } },
      ],
    });
    const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child });
    t.after(() => manager.dispose());
    const requests = new ConsoleWorkerRequests(manager, { contextFile });
    const emitted = [];
    const requestFn = async (endpoint, body) => {
      if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
      if (endpoint === '/api/scheduling-sessions') return manager.list();
      const [, id, action] = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
      return action === 'finish' ? requests.finish(id) : requests.cancel(id);
    };
    assert.equal(await runConsoleWorker({ command, model, cwd: project, prompt: 'fixture', access: 'edit', contextFile }, {
      requestFn, pollMs: 1, emit: event => emitted.push(event),
    }), 'completed');
    writeFileSync(path.join(dir, 'stdout-1.log'), emitted.map(JSON.stringify).join('\n'));
    return emitted;
  };

  // Antigravity ACP 带标准 Usage（缓存已含在 inputTokens 内，不二次累加）
  await runBridgeTurn({
    runId: 401,
    command: ['hub-session', 'antigravity'],
    model: null,
    promptResponse: {
      usage: { inputTokens: 50_000, cachedReadTokens: 10_000, outputTokens: 3_000, thoughtTokens: 1_000, totalTokens: 54_000 },
    },
  });

  // WorkBuddy ACP 无用量协议帧（仅上下文 usage_update + end_turn）：如实标未上报
  await runBridgeTurn({
    runId: 402,
    command: ['hub-session', 'workbuddy'],
    model: null,
    promptResponse: {},
  });

  const now = new Date().toISOString();
  const projected = attachOfficialCostToRuns({
    root,
    runs: [
      { id: 401, agent: 'coord-acp-antigravity', state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 402, agent: 'coord-acp-workbuddy', state: 'done', finishedAt: now, claimedAt: now, usage: null },
    ],
  });
  assert.equal(projected[0].usage.input, 50_000);
  assert.equal(projected[0].usage.output, 4_000);
  assert.equal(projected[0].usage.cached, 10_000);
  assert.equal(projected[0].usage.cost, undefined);
  assert.equal(projected[0].usage.officialCost, undefined);
  assert.deepEqual(projected[0].usage.billing, { unavailable: 1 });

  assert.equal(projected[1].usage.input, undefined);
  assert.equal(projected[1].usage.output, undefined);
  assert.equal(projected[1].usage.cost, undefined);
  assert.deepEqual(projected[1].usage.billing, { subscription: 1 });

  const diag = diagnoseUsageReceipts({
    runs: projected,
    agents: JSON.parse(readFileSync(rulesFile, 'utf8')).agents,
    root,
  });
  assert.equal(diag.byPlatform.antigravity.tokenMissingRate, 0);
  assert.equal(diag.byPlatform.workbuddy.tokenMissingRate, 1);
  assert.equal(diag.byPlatform.workbuddy.protocolUnreportedRounds, 1);
  assert.equal(diag.byPlatform.workbuddy.unexpectedMissingTokenRounds, 0);
});

test('回归：OpenAI reasoningOutputTokens 与 total_tokens 语义、非法混合缓存字段及非 USD 裸 cost 防误算', () => {
  // OpenAI reasoningOutputTokens 恒在 outputTokens 内部：totalTokens=1700 必须唯一解出 input=1200, output=500（绝不把 reasoning 加进 output）
  const codexReasoning = normalizeTokenUsage({
    inputTokens: 1_000, cachedInputTokens: 200, cacheWriteInputTokens: 0,
    outputTokens: 500, reasoningOutputTokens: 200, totalTokens: 1_700,
  }, { provider: 'openai' });
  assert.deepEqual(codexReasoning, { input: 1_200, output: 500, cached: 200 });

  // OpenAI input_tokens_details.cached_tokens 已含在 input_tokens 内，不二次累加
  const openAiDetails = normalizeTokenUsage({
    input_tokens: 10_000, output_tokens: 1_000, input_tokens_details: { cached_tokens: 3_000 },
  }, { provider: 'openai' });
  assert.deepEqual(openAiDetails, { input: 10_000, output: 1_000, cached: 3_000 });

  // snake_case 带 total_tokens 时按 total_tokens 防缓存重复累加（如 WorkBuddy cache_read 已含在 input_tokens）
  const wbInclusiveTotal = normalizeTokenUsage({
    input_tokens: 1_000, cache_read_input_tokens: 400, output_tokens: 100, total_tokens: 1_100,
  }, { provider: 'workbuddy' });
  assert.deepEqual(wbInclusiveTotal, { input: 1_000, output: 100, cached: 400 });

  // 矛盾的混合缓存字段、Hub 缓存之和超过 input 必须 fail-closed
  assert.equal(normalizeTokenUsage({
    input_tokens: 1_000, cached_input_tokens: 100, cache_read_input_tokens: 100, output_tokens: 10,
  }), null);
  assert.equal(normalizeTokenUsage({ input: 100, output: 10, cached: 60, cacheWrite: 60 }), null);

  // 原始 provider usage 上无币种或非 USD 的裸 cost 绝不当美元采信
  const rawCredits = extractProviderUsage({
    platform: 'workbuddy',
    event: { type: 'usage_update', usage: { input_tokens: 1_000, output_tokens: 100, cost: 12, currency: 'credits' } },
  });
  assert.equal(rawCredits.input, 1_000);
  assert.equal(rawCredits.cost, undefined);
  const rawBareCost = extractProviderUsage({
    platform: 'workbuddy',
    event: { type: 'usage_update', usage: { input_tokens: 1_000, output_tokens: 100, cost: 12 } },
  });
  assert.equal(rawBareCost.cost, undefined);

  // buildHubAcpResultEvent / extractProviderUsage 能从带真实 Token 的 updates 提取用量（仍拒绝上下文占用帧）
  const fromUpdates = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-u', text: 'ok', finished: true },
    {
      platform: 'workbuddy', use: 'acp', response: { stopReason: 'end_turn' },
      updates: [
        { sessionUpdate: 'usage_update', used: 50_000, size: 200_000 },
        { sessionUpdate: 'usage_update', usage: { input_tokens: 4_000, cached_input_tokens: 1_000, output_tokens: 500 } },
      ],
    },
  );
  assert.deepEqual(fromUpdates.usage, { input: 4_000, output: 500, cached: 1_000 });
});

test('回归：多轮/多尝试回执合并、纯费用 result 不丢 Token、冲突 identity 闭环与 Gemini CLI 多行 JSON 解析', t => {
  const root = makeRoot(t);

  // 1) usage_update 带 Token + result 仅带 total_cost_usd：Token 与实报费用必须同时保留
  const merged = readHubAcpReceipt([
    JSON.stringify({ type: 'usage_update', usage: { input_tokens: 4_000, cached_input_tokens: 1_000, output_tokens: 500 } }),
    JSON.stringify({ type: 'result', subtype: 'success', finished: true, total_cost_usd: 0.12 }),
  ].join('\n'), { platform: 'workbuddy', channel: 'native' });
  assert.deepEqual(merged.usage, { input: 4_000, output: 500, cached: 1_000, cost: 0.12 });

  // 2) 跨 attempt 的 context usage_update USD 费用必须逐次累加，不因首次置位丢弃后续 attempt 费用
  writeAttempt(root, 501, 1, {
    platform: 'antigravity', mode: 'pay-as-you-go',
    stdout: [
      { sessionUpdate: 'usage_update', used: 100, size: 1000, cost: { amount: 0.05, currency: 'USD' } },
      { type: 'result', session: 'req-501-1', finished: true },
    ],
  });
  writeAttempt(root, 501, 2, {
    platform: 'antigravity', mode: 'pay-as-you-go',
    stdout: [
      { sessionUpdate: 'usage_update', used: 200, size: 1000, cost: { amount: 0.07, currency: 'USD' } },
      { type: 'result', session: 'req-501-2', finished: true },
    ],
  });
  const multiCost = extractRunUsageFromLogs({ root, runId: 501 });
  assert.ok(Math.abs(multiCost.usage.cost - 0.12) < 1e-12);

  // 3) 同一 session 出现冲突 result（不同用量或第二个为空 billingUsage）必须 fail-closed
  const conflicted = readHubAcpReceipt([
    JSON.stringify({ type: 'result', session: 'req-dup', usage: { input: 1_000, output: 100 } }),
    JSON.stringify({ type: 'result', session: 'req-dup', usage: { input: 9_999, output: 999 } }),
  ].join('\n'), { platform: 'antigravity', channel: 'hub-acp' });
  assert.equal(conflicted.reported, false);
  assert.equal(conflicted.usage, null);
  assert.equal(conflicted.conflicted, true);

  const conflictedEmptyBilling = readHubAcpReceipt([
    JSON.stringify({ type: 'result', session: 'req-dup-2', billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.2-sol', usage: { input_tokens: 1_000, cached_input_tokens: 200, cache_write_input_tokens: 0, output_tokens: 100 } }] } }),
    JSON.stringify({ type: 'result', session: 'req-dup-2', billingUsage: { version: 1, provider: 'openai', rows: [] } }),
  ].join('\n'), { platform: 'codex', channel: 'hub-acp' });
  assert.equal(conflictedEmptyBilling.reported, false);
  assert.equal(conflictedEmptyBilling.usage, null);
  assert.equal(conflictedEmptyBilling.conflicted, true);

  // 3b) promptBillingUsage 保留显式 USD 实报费用，且无 quota 时对标准 ACP usage 转发 hubUsage（rows=[] 不编造官价）
  const codexWithCost = promptBillingUsage({
    use: 'codex', sessionId: 's-cost',
    response: {
      total_cost_usd: 0.31,
      _meta: { quota: { model_usage: [{ model: 'gpt-6.2-sol', token_count: { inputTokens: 800, cachedInputTokens: 200, cacheWriteInputTokens: 0, outputTokens: 100, reasoningOutputTokens: 0, totalTokens: 1_100 } }] } },
    },
  });
  assert.deepEqual(billingUsageToHubUsage(codexWithCost), { input: 1_000, output: 100, cached: 200, cost: 0.31 });
  const claudeStdAcp = promptBillingUsage({
    use: 'claude', sessionId: 's-claude-acp',
    response: { stopReason: 'end_turn', usage: { inputTokens: 1_000, cachedReadTokens: 300, outputTokens: 200 } },
  });
  assert.deepEqual(claudeStdAcp.rows, []);
  assert.deepEqual(billingUsageToHubUsage(claudeStdAcp), { input: 1_300, output: 200, cached: 300 });

  // 4) Gemini / Antigravity CLI 格式化多行 JSON 输出（无 type:result，带 stats.models）正确提取且不重复计 cached
  const geminiCliPretty = JSON.stringify({
    response: 'done',
    stats: {
      models: {
        'gemini-4-neon': {
          tokens: { prompt: 12_000, cached: 3_000, candidates: 800, thoughts: 200, total: 13_000 },
        },
      },
    },
  }, null, 2);
  const geminiPrettyReceipt = readHubAcpReceipt(geminiCliPretty, { platform: 'antigravity', channel: 'native' });
  assert.deepEqual(geminiPrettyReceipt.usage, { input: 12_000, output: 1_000, cached: 3_000 });

  // 5) parseHubAcpPluginOutput 多 turn 保留汇总（不被最后一行覆盖）、保留顶层 total_cost_usd、不泄漏上下文 usage
  const multiTurnOut = parseHubAcpPluginOutput([
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50_000, cached_input_tokens: 10_000, output_tokens: 2_000 } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30_000, cached_input_tokens: 5_000, output_tokens: 1_000 } }),
    JSON.stringify({ type: 'result', finished: true, text: 'ok', total_cost_usd: 0.25 }),
  ].join('\n'), 0, '', { platform: 'codex' });
  assert.deepEqual(multiTurnOut.usage, { input: 80_000, output: 3_000, cached: 15_000, cost: 0.25 });

  const ctxLeakOut = parseHubAcpPluginOutput([
    JSON.stringify({ type: 'result', finished: true, text: 'ok', usage: { used: 900_000, size: 1_000_000 } }),
  ].join('\n'), 0, '', { platform: 'workbuddy' });
  assert.equal(ctxLeakOut.usage, undefined);
});

test('回归：诊断不把 Claude/Codex 真实漏采或中途崩溃误标为协议不上报，且按 attempt 快照优先判定平台', t => {
  const root = makeRoot(t);
  const now = new Date().toISOString();
  const agents = {
    'coord-acp-claude-tier-standard': { use: 'hub-acp', command: ['hub-session', 'claude-tier-standard'] },
    'claude-tier-standard': { use: 'claude', command: ['claude'] },
    'coord-acp-workbuddy-tier-standard': { use: 'hub-acp', command: ['hub-session', 'workbuddy-tier-standard'] },
    'workbuddy-tier-standard': { use: 'acp', command: ['C:\\Tools\\codebuddy.exe', '--acp'] },
  };

  // Run 601：Claude hub-acp 有完整 stdout 日志但缺用量 -> 必须算真实漏采，绝不能误标为协议不上报
  writeAttempt(root, 601, 1, {
    platform: 'claude', mode: 'pay-as-you-go',
    stdout: [
      { session: 'req-601', started: true },
      { type: 'result', subtype: 'success', session: 'req-601', text: 'ok', finished: true },
    ],
  });

  // Run 602：WorkBuddy hub-acp 只发了 started 就崩溃（未完成轮次）-> 不能标为协议不上报
  writeAttempt(root, 602, 1, {
    platform: 'workbuddy', mode: 'subscription',
    stdout: [{ session: 'req-602', started: true }],
  });

  // Run 603：单轮跨 attempt 换平台（attempt 1 codex，attempt 2 claude），per-attempt snapshot 优先于调用方 fallback platform
  writeAttempt(root, 603, 1, {
    platform: 'codex', mode: 'pay-as-you-go',
    stdout: [{ type: 'turn.completed', usage: { input_tokens: 1_000, cached_input_tokens: 200, output_tokens: 100 } }],
  });
  writeAttempt(root, 603, 2, {
    platform: 'claude', mode: 'pay-as-you-go',
    stdout: [{ type: 'result', uuid: 'u-603', usage: { input_tokens: 1_000, cache_read_input_tokens: 200, cache_creation_input_tokens: 0, output_tokens: 100 } }],
  });
  const switched = extractRunUsageFromLogs({ root, runId: 603, platform: 'codex' });
  assert.deepEqual(switched.usage, { input: 2_200, output: 200, cached: 400 });

  const diag = diagnoseUsageReceipts({
    runs: [
      { id: 601, agent: 'coord-acp-claude-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: { billing: { unavailable: 1 } } },
      { id: 602, agent: 'coord-acp-workbuddy-tier-standard', state: 'failed', finishedAt: now, claimedAt: now, usage: { billing: { subscription: 1 } } },
    ],
    agents,
    root,
  });
  assert.equal(diag.byPlatform.claude.protocolUnreportedRounds, 0);
  assert.equal(diag.byPlatform.claude.unexpectedMissingTokenRounds, 1);
  assert.equal(diag.byPlatform.workbuddy.protocolUnreportedRounds, 0);
  assert.equal(diag.byPlatform.workbuddy.unexpectedMissingTokenRounds, 1);

  // Run 604：无 billing-snapshot.json 的历史轮次通过 run.agent 推导平台兜底，正确归一化 Claude 独立缓存语义
  writeAttempt(root, 604, 1, {
    stdout: [{ type: 'result', uuid: 'u-604', usage: { inputTokens: 1_000, cachedReadTokens: 300, outputTokens: 200 } }],
  });
  const [histClaude] = attachOfficialCostToRuns({
    root,
    runs: [{ id: 604, agent: 'coord-acp-claude-tier-standard', state: 'done', finishedAt: now, claimedAt: now, usage: null }],
  });
  assert.equal(histClaude.usage.input, 1_300);
  assert.equal(histClaude.usage.output, 200);
  assert.equal(histClaude.usage.cached, 300);
  assert.equal(histClaude.usage.officialCost, undefined);
});

const assertScalarOnly = value => {
  for (const [key, item] of Object.entries(value || {})) {
    if (typeof item === 'number') { assert.ok(Number.isFinite(item) && item >= 0, `${key} 必须是有限非负数`); continue; }
    if (typeof item === 'boolean') continue;
    assert.match(String(item), /^[A-Za-z0-9][A-Za-z0-9._:\/+-]{0,199}$/, `${key} 只能是状态标识符，不得携带正文/路径/密钥`);
  }
};

test('回归：失败/取消/缺 5m·1h 细分轮次仅透传纯标量观测，绝不编造费用或泄漏正文', async () => {
  // a) 失败分支（ok:false / error）：只有脱敏标量观测跨边界，无正文、无 billingUsage、无编造费用
  const failed = buildHubAcpResultEvent(
    { ok: false, error: 'worker exited 1', session: 'req-fail' },
    {
      platform: 'claude', use: 'claude', sessionId: 'req-fail',
      response: { stopReason: 'end_turn', text: 'SECRET-REPLY-BODY', prompt: 'SECRET-PROMPT-BODY' },
      updates: [{ sessionUpdate: 'usage_update', usage: { input_tokens: 1_000, cache_read_input_tokens: 200, output_tokens: 300 } }],
    },
  );
  assert.equal(failed.ok, false);
  assert.equal(failed.usage, undefined, '失败分支不得写出可能被误读为已计价的 usage');
  assert.equal(failed.billingUsage, undefined, '失败分支不得附带计费证据对象');
  assert.equal(failed.observedUsage.length, 1);
  assert.equal(failed.observedUsage[0].input, 1_000);
  assert.equal(failed.observedUsage[0].output, 300);
  assert.equal(failed.observedUsage[0].cached, 200);
  assert.equal(failed.observedUsage[0].costUsd, null, '绝不编造费用');
  assert.equal(typeof failed.reconcileStatus, 'string');
  assertScalarOnly(failed.observedUsage[0]);
  const failedJson = JSON.stringify(failed);
  assert.doesNotMatch(failedJson, /SECRET-REPLY-BODY|SECRET-PROMPT-BODY/);
  assert.doesNotMatch(failedJson, /"text"|"prompt"/);

  // 显式 failureMode / includeScalarUsageOnly：对账异常轮次同样只留纯标量观测
  const scalarOnly = buildHubAcpResultEvent(
    { type: 'result', session: 'req-steer', text: 'SECRET-REPLY-BODY', finished: true },
    {
      platform: 'claude', use: 'claude', includeScalarUsageOnly: true,
      response: { stopReason: 'end_turn', text: 'SECRET-REPLY-BODY' },
      updates: [{ sessionUpdate: 'usage_update', usage: { input_tokens: 400, cached_input_tokens: 0, output_tokens: 60 } }],
    },
  );
  assert.equal(scalarOnly.usage, undefined);
  assert.equal(scalarOnly.observedUsage[0].input, 400);
  assert.equal(scalarOnly.observedUsage[0].costUsd, null);
  assert.doesNotMatch(JSON.stringify(scalarOnly.observedUsage), /SECRET-REPLY-BODY/);

  // 无观测的失败轮次保持原样，绝不补零
  const emptyFailed = buildHubAcpResultEvent({ ok: false, error: 'launch failed' }, { platform: 'claude', use: 'claude' });
  assert.equal(emptyFailed.observedUsage, undefined);
  assert.equal(emptyFailed.usage, undefined);

  // 失败分支传入 cached+cacheWrite>input 的 response（quota 与裸归一化 usage）：不得丢 input/output/cacheWrite
  const failedClaudeQuota = buildHubAcpResultEvent(
    { ok: false, error: 'worker failed', session: 'req-fail-claude-quota' },
    {
      platform: 'claude', use: 'claude', sessionId: 'req-fail-claude-quota',
      response: {
        stopReason: 'error',
        _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5',
          token_count: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 2000, cachedWriteTokens: 500, totalTokens: 2610 } }] } },
      },
    },
  );
  assert.equal(failedClaudeQuota.observedUsage.length, 1);
  assert.equal(failedClaudeQuota.observedUsage[0].input, 100);
  assert.equal(failedClaudeQuota.observedUsage[0].output, 10);
  assert.equal(failedClaudeQuota.observedUsage[0].cached, 2000);
  assert.equal(failedClaudeQuota.observedUsage[0].cacheWrite, 500);
  assert.equal(failedClaudeQuota.observedUsage[0].costUsd, null);

  const failedClaudeShort = buildHubAcpResultEvent(
    { ok: false, error: 'worker failed', session: 'req-fail-claude-short' },
    {
      platform: 'claude', use: 'claude', sessionId: 'req-fail-claude-short',
      response: { usage: { input: 100, output: 10, cached: 2000, cacheWrite: 500 } },
    },
  );
  assert.equal(failedClaudeShort.observedUsage.length, 1);
  assert.equal(failedClaudeShort.observedUsage[0].input, 100);
  assert.equal(failedClaudeShort.observedUsage[0].output, 10);
  assert.equal(failedClaudeShort.observedUsage[0].cached, 2000);
  assert.equal(failedClaudeShort.observedUsage[0].cacheWrite, 500);
  assert.equal(failedClaudeShort.observedUsage[0].costUsd, null);

  // b) 成功但对不齐（缺 5m/1h 细分、缺费率）：保留脱敏计数 + costUsd null + unpricedReason
  const unpriced = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-unpriced', text: 'done', finished: true },
    {
      platform: 'claude', use: 'claude',
      response: {
        stopReason: 'end_turn',
        _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5', token_count: { inputTokens: 900, outputTokens: 120, cachedInputTokens: 300, cachedWriteTokens: 0, totalTokens: 1_020 } }] } },
      },
    },
  );
  assert.deepEqual(unpriced.usage, { input: 900, output: 120, cached: 300 }, 'Claude 独立缓存语义：缓存不重复计入 input');
  assert.equal(unpriced.usage.cost, undefined, '缺费率绝不编造费用');
  assert.equal(unpriced.observedUsage[0].costUsd, null);
  assert.equal(unpriced.unpricedReason, 'reconcile_not_verified');
  assertScalarOnly(unpriced.observedUsage[0]);

  // c) readHubAcpReceipt：中途崩溃（无 result 帧）仍保留纯标量观测与对账状态
  const crashed = readHubAcpReceipt([
    '{"session":"req-crash","started":true}',
    '{"sessionUpdate":"usage_update","usage":{"input_tokens":900,"cache_read_input_tokens":100,"output_tokens":50}}',
  ].join('\n'), { platform: 'claude' });
  assert.equal(crashed.reported, false);
  assert.equal(crashed.usage, null, '未完成轮次不得凭空累出计费 usage');
  assert.equal(crashed.observedUsage[0].input, 900);
  assert.equal(crashed.observedUsage[0].costUsd, null);
  assert.equal(crashed.reconcileStatus, 'verified');
  assertScalarOnly(crashed.observedUsage[0]);

  // d) parseHubAcpPluginOutput 失败分支：保留标量 usage 观测，绝不透传正文
  const failedOut = parseHubAcpPluginOutput([
    JSON.stringify({ session: 'req-f', started: true }),
    JSON.stringify({ session: 'req-f', finished: true, text: 'SECRET-REPLY-BODY', usage: { input_tokens: 1_200, cache_read_input_tokens: 300, output_tokens: 400 } }),
  ].join('\n'), 1, 'boom');
  assert.match(failedOut.error, /boom/);
  assert.equal(failedOut.text, undefined);
  assert.deepEqual(failedOut.usage, { input: 1_500, output: 400, cached: 300 });
  assert.equal(failedOut.usage.cost, undefined);
  assert.equal(failedOut.observedUsage[0].costUsd, null);
  assert.doesNotMatch(JSON.stringify(failedOut), /SECRET-REPLY-BODY/);

  // e) 插件 read() 失败分支（非零退出 / stderr）不再丢失用量观测，且不带正文或敏感元数据
  const hubPlugin = (await import(`data:text/javascript,${encodeURIComponent(hubWorkerPluginSource({ node: '/n', script: '/s', root: '/r' }))}`)).default;
  const hubFailed = hubPlugin.read(
    `${JSON.stringify({ session: 'req-p', started: true })}\n${JSON.stringify({ session: 'req-p', usage: { input_tokens: 700, cache_read_input_tokens: 50, output_tokens: 80 }, text: 'SECRET-REPLY-BODY' })}\n`,
    1, 'worker died',
  );
  assert.match(hubFailed.error, /worker died/);
  assert.deepEqual(hubFailed.usage, { input: 700, output: 80, cached: 50 });
  assert.equal(hubFailed.text, undefined);
  assert.equal(hubPlugin.read('{"finished":true,"text":"ok"}\n', 0, '').text, 'ok', '成功分支保持既有契约');
  assert.equal(hubPlugin.read('{"finished":false}\n', 1, 'failed').error, 'failed');

  const consolePlugin = (await import(`data:text/javascript,${encodeURIComponent(workerPluginSource({ node: '/n', script: '/s', consoleUrl: 'http://127.0.0.1:50761' }))}`)).default;
  const consoleFailed = consolePlugin.read(
    `${JSON.stringify({ session: 'req-c', started: true })}\n${JSON.stringify({ finished: false, error: 'console rejected', prompt: 'SECRET-PROMPT-BODY', usage: { input_tokens: 10, output_tokens: 2 } })}\n`,
    0, '',
  );
  assert.ok(consoleFailed.error);
  assert.deepEqual(consoleFailed.usage, { input: 10, output: 2 });
  assert.equal(consoleFailed.text, undefined);
  assert.doesNotMatch(JSON.stringify(consoleFailed), /SECRET-PROMPT-BODY/);
});

test('回归：同一笔 Claude 用量的 SDK 行与残缺 quota 行去重——旁车账本只记一行完整计数，绝不虚假 verified（#1586 P2-2）', async t => {
  const root = makeRoot(t);
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const dir = path.join(root, 'worker', 'runs', '901-1');
  mkdirSync(dir, { recursive: true });
  const contextFile = path.join(dir, 'context.json');
  writeFileSync(contextFile, '{}');
  const model = 'claude-opus-5-5';
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      claude: { worker: 'w', use: 'claude', access: 'edit', model },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'claude'], model },
    },
    rules: [],
  }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    billingByPlatform: { claude: 'pay-as-you-go' }, fullAccessByPlatform: { claude: false },
  }));
  const fake = fakeAcp({
    // SDK 行：同一笔用量，带 cached=2000 / cacheWrite=500，但缺 5m/1h 细分。
    sdkMessages: [{ type: 'assistant', message: { id: 'msg-dedup', model,
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 },
      content: [{ type: 'text', text: 'completed' }] } }],
    // quota 行：同一笔用量，观测丢了 cachedInputTokens/cacheWriteTokens，只剩 input/output——
    // 残缺呈现自身会被宽松观测标成 verified，去重时必须并入完整行，绝不能留下第二行或虚假对账状态。
    promptResponse: { _meta: { quota: { model_usage: [{ model, token_count: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } }] } } },
    updates: [
      { sessionUpdate: 'usage_update', used: 200_000, size: 1_000_000 },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed' } },
    ],
  });
  const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const requests = new ConsoleWorkerRequests(manager, { contextFile });
  const emitted = [];
  const captured = new Map();
  const requestFn = async (endpoint, body) => {
    if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
    if (endpoint === '/api/scheduling-sessions') {
      const views = manager.list();
      // finish 前抓一份带观测的会话视图（收口后会话可能已关闭/移出列表）。
      for (const view of views) if (view.observedUsage?.observations?.length) captured.set(view.id, view);
      return views;
    }
    const [, id, action] = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
    return action === 'finish' ? requests.finish(id) : requests.cancel(id);
  };
  assert.equal(await runConsoleWorker({ command: ['hub-session', 'claude'], model, cwd: project, prompt: 'fixture', access: 'edit', contextFile }, {
    requestFn, pollMs: 1, emit: event => emitted.push(event),
  }), 'completed');

  const view = captured.get([...captured.keys()].at(-1));
  assert.ok(view, '观测结果必须随会话视图导出');
  const observations = view.observedUsage.observations;
  assert.equal(observations.length, 1, '同一笔用量的 SDK 行与残缺 quota 行必须去重，绝不留两行');
  const [row] = observations;
  assert.equal(row.input, 100);
  assert.equal(row.output, 10);
  assert.equal(row.cached, 2000, '绝不丢 cachedInputTokens');
  assert.equal(row.cacheWrite, 500, '绝不丢 cacheWriteTokens');
  assert.equal(row.cacheWrite5mTokens, null);
  assert.equal(row.cacheWrite1hTokens, null);
  assert.equal(row.reconcileStatus, 'partial', '缺 5m/1h 细分的轮次绝不是 verified');
  assert.equal(row.costUsd, null, '绝不编造费用');
  assert.equal(row.unpricedReason, 'reconcile_not_verified', '缺细分轮次必须携带可解释的未定价原因');

  // 旁车账本：settle 落盘的计数行只有一条，input/output 不重复计，且不携带虚假 verified。
  const ledgerFile = path.join(root, USAGE_LEDGER_FILENAME);
  let ledger = [];
  for (let attempt = 0; attempt < 400 && !ledger.length; attempt++) {
    try {
      ledger = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch { await new Promise(resolve => setTimeout(resolve, 5)); }
  }
  const settleRows = ledger.filter(line => line.role === 'worker');
  assert.equal(settleRows.length, 1, '旁车账本对同一笔用量绝不多记一行');
  const [entry] = settleRows;
  assert.equal(entry.inputTokens, 100);
  assert.equal(entry.outputTokens, 10);
  assert.equal(entry.cacheReadTokens, 2000, '绝不丢缓存读计数');
  assert.equal(entry.cacheWriteTokens, 500, '绝不丢缓存写计数');
  assert.equal(entry.reconcileStatus, 'partial', '残缺 quota 行绝不产出虚假 verified');
  assert.equal(entry.cacheWriteBreakdownPresent, false);
  assert.equal(entry.costUsd, null);
});

async function runMultiMessageClaudeScenario(t, { sdkMessages, quotaTokenCount }) {
  const root = makeRoot(t);
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const dir = path.join(root, 'worker', 'runs', '902-1');
  mkdirSync(dir, { recursive: true });
  const contextFile = path.join(dir, 'context.json');
  writeFileSync(contextFile, '{}');
  const model = 'claude-opus-5-5';
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      claude: { worker: 'w', use: 'claude', access: 'edit', model },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'claude'], model },
    },
    rules: [],
  }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    billingByPlatform: { claude: 'pay-as-you-go' }, fullAccessByPlatform: { claude: false },
  }));
  const fake = fakeAcp({
    sdkMessages,
    promptResponse: { _meta: { quota: { model_usage: [{ model, token_count: quotaTokenCount }] } } },
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed' } }],
  });
  const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const requests = new ConsoleWorkerRequests(manager, { contextFile });
  const captured = new Map();
  const requestFn = async (endpoint, body) => {
    if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
    if (endpoint === '/api/scheduling-sessions') {
      const views = manager.list();
      for (const view of views) if (view.observedUsage?.observations?.length) captured.set(view.id, view);
      return views;
    }
    const [, id, action] = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
    return action === 'finish' ? requests.finish(id) : requests.cancel(id);
  };
  assert.equal(await runConsoleWorker({ command: ['hub-session', 'claude'], model, cwd: project, prompt: 'fixture', access: 'edit', contextFile }, {
    requestFn, pollMs: 1, emit: () => {},
  }), 'completed');
  const ledgerFile = path.join(root, USAGE_LEDGER_FILENAME);
  let ledger = [];
  for (let attempt = 0; attempt < 400 && ledger.length < 3; attempt++) {
    try {
      ledger = readFileSync(ledgerFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
    } catch { /* wait */ }
    if (ledger.length < 3) await new Promise(resolve => setTimeout(resolve, 5));
  }
  return {
    view: captured.get([...captured.keys()].at(-1)),
    sessionRows: ledger.filter(line => line.role === 'worker'),
    runRows: ledger.filter(line => !line.role),
  };
}

test('回归：多消息 Claude 成功轮不把 quota 累计行另记一笔，会话与 run 行合计等于 quota（#1586 P2-2 / P2-3）', async t => {
  const model = 'claude-opus-5-5';
  const { view, sessionRows, runRows } = await runMultiMessageClaudeScenario(t, {
    sdkMessages: [
      { type: 'assistant', message: { id: 'msg-a', model, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 100 } } } },
      { type: 'assistant', message: { id: 'msg-b', model, usage: { input_tokens: 7, output_tokens: 20, cache_read_input_tokens: 2500, cache_creation_input_tokens: 60, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 20 } } } },
    ],
    quotaTokenCount: { inputTokens: 107, outputTokens: 30, cachedInputTokens: 4500, cachedWriteTokens: 560, totalTokens: 5197 },
  });
  assert.equal(view.observedUsage.observations.length, 2, '只留两条 SDK 消息，绝不把 quota 累计行另记第三行');
  assert.equal(sessionRows.length, 2, '会话账本只写两条 SDK 消息行');
  const sum = field => sessionRows.reduce((acc, row) => acc + (row[field] || 0), 0);
  assert.equal(sum('inputTokens'), 107);
  assert.equal(sum('outputTokens'), 30);
  assert.equal(sum('cacheReadTokens'), 4500);
  assert.equal(sum('cacheWriteTokens'), 560);
  assert.equal(sum('cacheWrite5mTokens'), 440);
  assert.equal(sum('cacheWrite1hTokens'), 120);
  assert.ok(sessionRows.every(row => row.reconcileStatus === 'verified' && row.costUsd === null));

  assert.equal(runRows.length, 1);
  assert.equal(runRows[0].outcome, 'ok');
  assert.equal(runRows[0].inputTokens, 107);
  assert.equal(runRows[0].outputTokens, 30);
  assert.equal(runRows[0].cacheReadTokens, 4500);
  assert.equal(runRows[0].cacheWriteTokens, 560);
  assert.equal(runRows[0].cacheWrite5mTokens, 440);
  assert.equal(runRows[0].cacheWrite1hTokens, 120);
  assert.equal(runRows[0].reconcileStatus, 'verified');
  assert.equal(runRows[0].costUsd, null);
});

test('回归：多消息 Claude 缺 5m/1h 细分轮绝不落出虚假 verified quota 行，run 行合计完整（#1586 P2-2 / P2-3）', async t => {
  const model = 'claude-opus-5-5';
  const { sessionRows, runRows } = await runMultiMessageClaudeScenario(t, {
    sdkMessages: [
      { type: 'assistant', message: { id: 'msg-nb-a', model, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 } } },
      { type: 'assistant', message: { id: 'msg-nb-b', model, usage: { input_tokens: 7, output_tokens: 20, cache_read_input_tokens: 2500, cache_creation_input_tokens: 60 } } },
    ],
    quotaTokenCount: { inputTokens: 107, outputTokens: 30, cachedInputTokens: 4500, cachedWriteTokens: 560, totalTokens: 5197 },
  });
  assert.equal(sessionRows.length, 2, '缺细分多消息轮绝不多写第三条 quota 行');
  assert.ok(sessionRows.every(row => row.reconcileStatus === 'partial' && row.cacheWriteBreakdownPresent === false && row.costUsd === null),
    '会话账本绝不出现虚假 verified');
  const sum = field => sessionRows.reduce((acc, row) => acc + (row[field] || 0), 0);
  assert.equal(sum('inputTokens'), 107);
  assert.equal(sum('outputTokens'), 30);
  assert.equal(sum('cacheReadTokens'), 4500);
  assert.equal(sum('cacheWriteTokens'), 560);

  assert.equal(runRows.length, 1);
  assert.equal(runRows[0].outcome, 'reconcile_anomaly');
  assert.equal(runRows[0].inputTokens, 107);
  assert.equal(runRows[0].outputTokens, 30);
  assert.equal(runRows[0].cacheReadTokens, 4500);
  assert.equal(runRows[0].cacheWriteTokens, 560);
  assert.equal(runRows[0].reconcileStatus, 'partial');
  assert.equal(runRows[0].cacheWriteBreakdownPresent, false);
  assert.equal(runRows[0].costUsd, null);
});

test('回归：不同 message id 同为 3/1 而缓存不同绝不合并，合计等于 quota（#1586 P2-2）', async t => {
  const model = 'claude-opus-5-5';
  const { view, sessionRows, runRows } = await runMultiMessageClaudeScenario(t, {
    sdkMessages: [
      { type: 'assistant', message: { id: 'msg-same-1', model, usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 100, cache_creation_input_tokens: 0 } } },
      { type: 'assistant', message: { id: 'msg-same-2', model, usage: { input_tokens: 3, output_tokens: 1, cache_read_input_tokens: 500, cache_creation_input_tokens: 20 } } },
    ],
    quotaTokenCount: { inputTokens: 6, outputTokens: 2, cachedInputTokens: 600, cachedWriteTokens: 20, totalTokens: 628 },
  });
  assert.equal(view.observedUsage.observations.length, 2, '不同 message id 不得因 input/output 相同被合并');
  assert.equal(sessionRows.length, 2);
  const sum = field => sessionRows.reduce((acc, row) => acc + (row[field] || 0), 0);
  assert.equal(sum('inputTokens'), 6);
  assert.equal(sum('outputTokens'), 2);
  assert.equal(sum('cacheReadTokens'), 600);
  assert.equal(sum('cacheWriteTokens'), 20);
  assert.equal(runRows.length, 1);
  assert.equal(runRows[0].inputTokens, 6);
  assert.equal(runRows[0].outputTokens, 2);
  assert.equal(runRows[0].cacheReadTokens, 600);
  assert.equal(runRows[0].cacheWriteTokens, 20);
  assert.equal(runRows[0].reconcileStatus, 'partial');
  assert.equal(runRows[0].costUsd, null);
});


test('d5-2：WorkBuddy/Antigravity/Codex/Claude/opt-chain 多源采集与普通 Hub 数字 runId 落账', async t => {
  // 1) WorkBuddy / OpenAI-compatible Chat Completions (prompt_tokens / completion_tokens + cached) 与扁平 usage_update
  const wbChat = normalizeTokenUsage({
    prompt_tokens: 12_000,
    completion_tokens: 800,
    total_tokens: 12_800,
    prompt_tokens_details: { cached_tokens: 3_000 },
  }, { provider: 'workbuddy' });
  assert.deepEqual(wbChat, { input: 12_000, output: 800, cached: 3_000 });

  const wbFlatReceipt = readHubAcpReceipt([
    JSON.stringify({ type: 'usage_update', prompt_tokens: 5_000, completion_tokens: 400, total_tokens: 5_400, cached_tokens: 1_000 }),
    JSON.stringify({ type: 'result', subtype: 'success', finished: true, text: 'ok' }),
  ].join('\n'), { platform: 'workbuddy', channel: 'native' });
  assert.deepEqual(wbFlatReceipt.usage, { input: 5_000, output: 400, cached: 1_000 });

  // 2) Antigravity / Gemini snake_case usage_metadata 与 agy/分档别名路由
  const agySnake = normalizeTokenUsage({
    prompt_token_count: 8_000,
    cached_content_token_count: 2_000,
    candidates_token_count: 600,
    thoughts_token_count: 200,
    total_token_count: 8_800,
  }, { provider: 'antigravity-tier-heavy' });
  assert.deepEqual(agySnake, { input: 8_000, output: 800, cached: 2_000 });

  const agyTierBilling = promptBillingUsage({
    use: 'agy',
    sessionId: 's-agy-tier',
    response: { usage: { inputTokens: 20_000, cachedReadTokens: 4_000, outputTokens: 1_500, totalTokens: 21_500 } },
  });
  assert.deepEqual(billingUsageToHubUsage(agyTierBilling), { input: 20_000, output: 1_500, cached: 4_000 });

  // 3) Codex token_count event_msg 帧采集
  const codexTokenCount = readHubAcpReceipt([
    JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 9_000, cached_input_tokens: 2_000, output_tokens: 700 } } } }),
    JSON.stringify({ type: 'result', subtype: 'success', finished: true, text: 'ok' }),
  ].join('\n'), { platform: 'codex', channel: 'hub-acp' });
  assert.deepEqual(codexTokenCount.usage, { input: 9_000, output: 700, cached: 2_000 });

  // 4) Claude 多消息已核验轮经 buildHubAcpResultEvent 不被覆盖的 quota 行污染成 partial / 多出第三行
  const collector = new ClaudeUsageCollector();
  const model = 'claude-opus-5-5';
  collector.observe({ type: 'assistant', message: { id: 'v1', model, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 100 } } } });
  collector.observe({ type: 'assistant', message: { id: 'v2', model, usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 } } } });
  const verifiedEvent = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-v', text: 'done', finished: true },
    {
      platform: 'claude',
      use: 'claude',
      sessionId: 'req-v',
      claude: collector,
      response: {
        stopReason: 'end_turn',
        _meta: { quota: { model_usage: [{ model, token_count: { inputTokens: 150, outputTokens: 30, cachedInputTokens: 3000, cachedWriteTokens: 600, totalTokens: 3780 } }] } },
      },
    },
  );
  assert.deepEqual(verifiedEvent.usage, { input: 3750, output: 30, cached: 3000, cacheWrite: 600 });
  assert.equal(verifiedEvent.reconcileStatus, 'verified', '已完整核验的多消息 Claude 轮次不得被累计 quota 降级为 partial');
  assert.equal(verifiedEvent.observedUsage.length, 2, '不得把已被 SDK 覆盖的 quota 行重复塞成第三行');

  // 5) opt-chain-stage-* 平台归属与诊断：不排除为无模型，归属底层平台与 opt-chain 通道
  const stageClaude = optStageAgentId('claude');
  const stageWb = optStageAgentId('workbuddy');
  const agents = {
    claude: { use: 'claude', command: ['claude'] },
    workbuddy: { use: 'acp', command: ['/usr/local/bin/codebuddy', '--acp'] },
    'opt-chain-sweep': { use: 'command', command: [process.execPath, '/c/scripts/opt-chain-sweep.mjs', '--root', '/r'] },
    [stageClaude]: { use: 'command', command: [process.execPath, '/c/scripts/opt-chain-sweep.mjs', '--root', '/r', '--stage', 'claude'] },
    [stageWb]: { use: 'command', command: [process.execPath, '/c/scripts/opt-chain-sweep.mjs', '--root', '/r', '--stage', 'workbuddy'] },
  };
  assert.equal(canonicalPlatformFromHint(stageClaude, agents[stageClaude], agents), 'claude');
  assert.equal(canonicalPlatformFromHint(stageWb, agents[stageWb], agents), 'workbuddy');
  const now = new Date().toISOString();
  const diag = diagnoseUsageReceipts({
    runs: [
      { id: 801, agent: 'opt-chain-sweep', state: 'done', finishedAt: now, claimedAt: now, usage: null },
      { id: 802, agent: stageClaude, state: 'done', finishedAt: now, claimedAt: now, usage: { input: 4000, output: 500, billing: { priced: 1 } } },
      { id: 803, agent: stageWb, state: 'done', finishedAt: now, claimedAt: now, usage: { input: 2000, output: 300, billing: { subscription: 1 } } },
    ],
    agents,
  });
  assert.equal(diag.excludedNoModel, 1, '仅 opt-chain-sweep 排除为无模型，opt-chain-stage-* 不得误杀');
  assert.equal(diag.totals.totalRounds, 2);
  assert.equal(diag.byChannel['opt-chain'].totalRounds, 2);
  assert.equal(diag.byPlatform.claude.tokenRounds, 1);
  assert.equal(diag.byPlatform.workbuddy.tokenRounds, 1);

  // 6) 普通 Hub run（非 DAG）经 runBackgroundWorker 落账：数字 runId + attempt 写入 usage-requests.jsonl，且缺 5m/1h 的 Claude 仍回填 Hub result.usage
  const root = makeRoot(t);
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const runDir = path.join(root, 'worker', 'runs', '108138-2');
  mkdirSync(runDir, { recursive: true });
  const contextFile = path.join(runDir, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [] }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      claude: { worker: 'w', use: 'claude', access: 'edit', model },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'claude'], model },
    },
    rules: [],
  }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { claude: 'pay-as-you-go' }, fullAccessByPlatform: { claude: false } }));
  const fake = fakeAcp({
    sdkMessages: [{
      type: 'assistant',
      message: { id: 'hub-msg-1', model, usage: { input_tokens: 100, output_tokens: 25, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 } },
    }],
    promptResponse: {
      _meta: { quota: { model_usage: [{ model, token_count: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 2000, cachedWriteTokens: 400, totalTokens: 2525 } }] } },
    },
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hub ok' } }],
  });
  const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const emitted = [];
  assert.equal(await runBackgroundWorker(
    { command: ['hub-session', 'claude'], model, cwd: project, prompt: 'fixture', access: 'edit', contextFile },
    { config: { root, rulesFile, projectRoots: [root] }, manager, pollMs: 1, emit: event => emitted.push(event) },
  ), 'hub ok');

  const resultFrame = emitted.find(ev => ev.type === 'result');
  assert.deepEqual(resultFrame?.usage, { input: 2500, output: 25, cached: 2000, cacheWrite: 400 }, '缺 5m/1h 细分时 Hub result.usage 仍应回填真实 Token（绝不编造费用）');
  assert.equal(resultFrame.usage.cost, undefined);

  const ledgerFile = path.join(root, USAGE_LEDGER_FILENAME);
  const ledgerRows = readFileSync(ledgerFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const workerRow = ledgerRows.find(r => !r.role);
  const sessionRow = ledgerRows.find(r => r.role === 'worker');
  assert.ok(workerRow && sessionRow, '应同时记录会话行与 worker 汇总行');
  assert.equal(workerRow.runId, '108138', '普通 Hub run 的数字 runId 必须落入 worker 账本行');
  assert.equal(workerRow.attempt, 2);
  assert.equal(sessionRow.runId, '108138', '普通 Hub run 的数字 runId 必须落入会话账本行');
  assert.equal(sessionRow.attempt, 2);
});

test('回归(P1-1)：WorkBuddy 跑 claude-sonnet-5-5 经 ACP _meta.usage 不双算缓存，且无 key 累计更新与同帧 total+last 不翻倍', async t => {
  // 1) usageFromObservedRows / buildHubAcpResultEvent / readHubAcpReceipt：canonical platform 为 workbuddy 时，row.model=claude-sonnet-5-5 不得覆盖为 anthropic 导致 input 双加 cached
  const wbObservedOnly = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-wb-claude', text: 'ok', finished: true },
    {
      platform: 'workbuddy',
      use: 'acp',
      sessionId: 'req-wb-claude',
      observedUsage: {
        provider: 'workbuddy',
        model: 'claude-sonnet-5-5',
        observations: [{ model: 'claude-sonnet-5-5', input: 12_000, output: 800, cached: 3_000, reconcileStatus: 'verified' }],
      },
    },
  );
  assert.deepEqual(wbObservedOnly.usage, { input: 12_000, output: 800, cached: 3_000 }, 'WorkBuddy 跑 claude 模型不得双算缓存为 15000');

  const wbObservedNoPlatform = buildHubAcpResultEvent(
    { type: 'result', subtype: 'success', session: 'req-wb-acp', text: 'ok', finished: true },
    {
      use: 'acp',
      sessionId: 'req-wb-acp',
      observedUsage: [{ model: 'claude-sonnet-5-5', input: 12_000, output: 800, cached: 3_000, reconcileStatus: 'verified' }],
    },
  );
  assert.deepEqual(wbObservedNoPlatform.usage, { input: 12_000, output: 800, cached: 3_000 }, '匿名 ACP 跑 claude 模型也不得误按 SDK exclusive 双算缓存');

  const wbReceipt = readHubAcpReceipt(
    JSON.stringify({
      type: 'result', subtype: 'success', finished: true, text: 'ok',
      observedUsage: [{ model: 'claude-sonnet-5-5', input: 12_000, output: 800, cached: 3_000, reconcileStatus: 'verified' }],
    }),
    { platform: 'workbuddy', channel: 'hub-acp' },
  );
  assert.deepEqual(wbReceipt.usage, { input: 12_000, output: 800, cached: 3_000 });

  // 2) E2E：WorkBuddy 通过真实 SchedulingSessionManager + runConsoleWorker 跑 claude-sonnet-5-5（ACP _meta.usage）
  const root1 = makeRoot(t);
  const project1 = path.join(root1, 'project');
  execFileSync('git', ['init', project1], { stdio: 'ignore' });
  const runDir1 = path.join(root1, 'worker', 'runs', '901-1');
  mkdirSync(runDir1, { recursive: true });
  const contextFile1 = path.join(runDir1, 'context.json');
  writeFileSync(contextFile1, JSON.stringify({ events: [] }));
  const rulesFile1 = path.join(root1, 'rules.json');
  writeFileSync(rulesFile1, JSON.stringify({
    agents: {
      workbuddy: { worker: 'w', use: 'acp', access: 'edit', command: ['/usr/local/bin/codebuddy', '--acp'], model: 'claude-sonnet-5-5' },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'workbuddy'], model: 'claude-sonnet-5-5' },
    },
    rules: [],
  }));
  writeFileSync(path.join(root1, 'platform-models.json'), JSON.stringify({ billingByPlatform: { workbuddy: 'subscription' }, fullAccessByPlatform: { workbuddy: false } }));
  const fakeWb = fakeAcp({
    promptResponse: {
      stopReason: 'end_turn',
      _meta: { usage: { inputTokens: 12_000, outputTokens: 800, cachedReadTokens: 3_000 } },
    },
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wb claude ok' } }],
  });
  const manager1 = new SchedulingSessionManager({ cwd: project1, archiveRoot: root1, hubScheduling: false, userCodexHome: path.join(root1, 'empty'), spawnFn: () => fakeWb.child });
  t.after(() => manager1.dispose());
  const emitted1 = [];
  assert.equal(await runBackgroundWorker(
    { command: ['hub-session', 'workbuddy'], model: 'claude-sonnet-5-5', cwd: project1, prompt: 'fixture', access: 'edit', contextFile: contextFile1 },
    { config: { root: root1, rulesFile: rulesFile1, projectRoots: [root1] }, manager: manager1, pollMs: 1, emit: event => emitted1.push(event) },
  ), 'wb claude ok');
  const result1 = emitted1.find(ev => ev.type === 'result');
  assert.deepEqual(result1?.usage, { input: 12_000, output: 800, cached: 3_000 }, 'WorkBuddy 跑 claude-sonnet-5-5 E2E 产出必须保持 input=12000');

  // 3) E2E：3 条递增无 key 累计 usage_update（4000/200 -> 8000/500 -> 12000/800）经真实管线必须折叠为 12000/800，绝不翻倍成 24000/1500
  const root2 = makeRoot(t);
  const project2 = path.join(root2, 'project');
  execFileSync('git', ['init', project2], { stdio: 'ignore' });
  const runDir2 = path.join(root2, 'worker', 'runs', '902-1');
  mkdirSync(runDir2, { recursive: true });
  const contextFile2 = path.join(runDir2, 'context.json');
  writeFileSync(contextFile2, JSON.stringify({ events: [] }));
  const rulesFile2 = path.join(root2, 'rules.json');
  writeFileSync(rulesFile2, JSON.stringify({
    agents: {
      workbuddy: { worker: 'w', use: 'acp', access: 'edit', command: ['/usr/local/bin/codebuddy', '--acp'], model: 'claude-sonnet-5-5' },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command: ['hub-session', 'workbuddy'], model: 'claude-sonnet-5-5' },
    },
    rules: [],
  }));
  writeFileSync(path.join(root2, 'platform-models.json'), JSON.stringify({ billingByPlatform: { workbuddy: 'subscription' }, fullAccessByPlatform: { workbuddy: false } }));
  const fakeCumulative = fakeAcp({
    promptResponse: { stopReason: 'end_turn' },
    updates: [
      { sessionUpdate: 'usage_update', used: 4_200, size: 200_000, _meta: { usage: { inputTokens: 4_000, outputTokens: 200 } } },
      { sessionUpdate: 'usage_update', used: 8_500, size: 200_000, _meta: { usage: { inputTokens: 8_000, outputTokens: 500 } } },
      { sessionUpdate: 'usage_update', used: 12_800, size: 200_000, _meta: { usage: { inputTokens: 12_000, outputTokens: 800, cachedReadTokens: 3_000 } } },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cumulative ok' } },
    ],
  });
  const manager2 = new SchedulingSessionManager({ cwd: project2, archiveRoot: root2, hubScheduling: false, userCodexHome: path.join(root2, 'empty'), spawnFn: () => fakeCumulative.child });
  t.after(() => manager2.dispose());
  const emitted2 = [];
  assert.equal(await runBackgroundWorker(
    { command: ['hub-session', 'workbuddy'], model: 'claude-sonnet-5-5', cwd: project2, prompt: 'fixture', access: 'edit', contextFile: contextFile2 },
    { config: { root: root2, rulesFile: rulesFile2, projectRoots: [root2] }, manager: manager2, pollMs: 1, emit: event => emitted2.push(event) },
  ), 'cumulative ok');
  const result2 = emitted2.find(ev => ev.type === 'result');
  assert.deepEqual(result2?.usage, { input: 12_000, output: 800, cached: 3_000 }, '3 条递增无 key 累计更新必须折叠为末帧 12000/800');
  const ledger2 = readFileSync(path.join(root2, USAGE_LEDGER_FILENAME), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  for (const row of ledger2) {
    assert.equal(row.inputTokens, 12_000, '旁车账本 inputTokens 不得翻倍成 24000');
    assert.equal(row.outputTokens, 800, '旁车账本 outputTokens 不得翻倍成 1500');
  }
});
