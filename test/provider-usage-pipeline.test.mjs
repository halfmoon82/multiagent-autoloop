import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { fakeAcp } from './fake-acp.mjs';
import { probeCodexRun } from '../src/official-cost.mjs';
import { observeTokenUsage, observePromptUsage, sanitizeScalarUsage, appendUsageRequestLedger,
  ClaudeUsageCollector, USAGE_LEDGER_FILENAME } from '../src/provider-usage.mjs';

for (const use of ['codex', 'claude']) test(`${use} ACP：prompt 计费证据经 manager、finish、worker stdout 到探针，重复 finish 不重计`, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'provider-usage-pipeline-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'); execFileSync('git', ['init', project], { stdio: 'ignore' });
  const dir = path.join(root, 'worker', 'runs', '107-1'); mkdirSync(dir, { recursive: true });
  const contextFile = path.join(dir, 'context.json'); writeFileSync(contextFile, '{}');
  const model = use === 'codex' ? 'gpt-6.2-sol' : 'claude-opus-5-5';
  const count = { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0, totalTokens: 110,
    ...(use === 'codex' ? { cacheWriteInputTokens: 0 } : { cachedWriteTokens: 0 }) };
  const rulesFile = path.join(root, 'rules.json');
  const command = ['hub-session', use];
  writeFileSync(rulesFile, JSON.stringify({ agents: {
    [use]: { worker: 'w', use, access: 'edit', model },
    bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command, model },
  }, rules: [] }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { [use]: 'pay-as-you-go' }, fullAccessByPlatform: { [use]: false } }));
  const fake = fakeAcp({ promptResponse: { _meta: { quota: { model_usage: [{ model, token_count: count }] } } },
    updates: [{ sessionUpdate: 'usage_update', used: 900_000, size: 1_000_000 }, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed' } }],
    sdkMessages: use === 'claude' ? [{ type: 'assistant', message: { id: 'msg-1', model,
      usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      content: [{ type: 'text', text: 'secret content excluded from billing evidence' }] } }] : [],
  });
  const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const requests = new ConsoleWorkerRequests(manager, { contextFile });
  const emitted = [];
  const requestFn = async (endpoint, body) => {
    if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
    if (endpoint === '/api/scheduling-sessions') return manager.list();
    const [, id, action] = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
    if (action === 'finish') {
      const result = requests.finish(id); assert.deepEqual(requests.finish(id), result); return result;
    }
    return requests.cancel(id);
  };
  assert.equal(await runConsoleWorker({ command, model, cwd: project, prompt: 'fixture', access: 'edit', contextFile }, {
    requestFn, pollMs: 1, emit: event => emitted.push(event),
  }), 'completed');
  const result = emitted.find(event => event.type === 'result');
  assert.equal(result.billingUsage.provider, use === 'codex' ? 'openai' : 'anthropic');
  assert.equal(JSON.stringify(result.billingUsage).includes('secret content'), false);
  writeFileSync(path.join(dir, 'stdout-1.log'), emitted.map(JSON.stringify).join('\n'));
  assert.equal(probeCodexRun({ root, runId: 107 }).amount, use === 'codex' ? 0.0003 : 0.0006);
  if (use === 'claude') assert.deepEqual(fake.requests.find(request => request.method === 'session/new').params._meta.claudeCode.emitRawSDKMessages, [{ type: 'assistant' }]);
});

test('observeTokenUsage：缺 5m/1h 细分、partial、mismatch 都保留脱敏计数且 costUsd 恒 null', () => {
  // 缺 5m/1h 细分：cache-write 总量已知但没有可交叉核验的 TTL 拆分。
  const missingBreakdown = observeTokenUsage({ input_tokens: 100, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 500 }, { provider: 'anthropic' });
  assert.equal(missingBreakdown.input, 100);
  assert.equal(missingBreakdown.output, 5);
  assert.equal(missingBreakdown.cacheWrite, 500);
  assert.equal(missingBreakdown.reconcileStatus, 'partial');
  assert.equal(missingBreakdown.cacheWriteBreakdownPresent, false);
  assert.equal(missingBreakdown.costUsd, null, '观测旁车绝不编造费用');
  assert.equal(missingBreakdown.unpricedReason, 'reconcile_not_verified');
  // mismatch：5m+1h 与上报的 cache-write 总量对不上，计数照样留下。
  const mismatch = observeTokenUsage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0,
    cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 30, ephemeral_1h_input_tokens: 30 } }, { provider: 'anthropic' });
  assert.equal(mismatch.reconcileStatus, 'mismatch');
  assert.equal(mismatch.cacheWrite, 100);
  assert.equal(mismatch.costUsd, null);
  assert.equal(mismatch.unpricedReason, 'reconcile_not_verified');
  // partial：严格计费拒绝（缺 output）后仍收割已上报标量。
  const partial = observeTokenUsage({ inputTokens: 10 }, { provider: 'openai' });
  assert.equal(partial.input, 10);
  assert.equal(partial.output, null);
  assert.equal(partial.reconcileStatus, 'partial');
  assert.equal(partial.costUsd, null);
  assert.equal(partial.unpricedReason, 'reconcile_not_verified');
  // 完全没有可辨识 token 键时诚实返回 null，不编造计数。
  assert.equal(observeTokenUsage({ used: 900_000, size: 1_000_000 }), null);
});

test('observePromptUsage：取消/失败轮次的 SDK 行与回包计数都保留，不编造价格', () => {
  const collector = new ClaudeUsageCollector();
  collector.observe({ type: 'assistant', message: { id: 'msg-fail', model: 'claude-opus-5-5',
    usage: { input_tokens: 300, output_tokens: 9, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
  const cancelled = observePromptUsage({
    use: 'claude', sessionId: 'sess-cancel', claude: collector,
    response: { stopReason: 'cancelled', _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5',
      token_count: { inputTokens: 120, cachedInputTokens: 0, cachedWriteTokens: 0, outputTokens: 4, totalTokens: 124 } }] } } },
  });
  assert.equal(cancelled.provider, 'anthropic');
  assert.equal(cancelled.sessionId, 'sess-cancel');
  assert.ok(cancelled.observations.length >= 2, '取消轮次的 SDK 行与回包行都不该丢');
  for (const row of cancelled.observations) {
    assert.equal(row.costUsd, null);
    assert.ok(Number.isFinite(row.input) && Number.isFinite(row.output));
  }
  // 彻底失败的轮次（无回包、无 SDK 行）：观测为空数组而不是伪造计数。
  const failed = observePromptUsage({ use: 'codex', sessionId: 'sess-fail', response: null, claude: null });
  assert.deepEqual(failed.observations, []);
  assert.equal(failed.provider, 'openai');
});

test('sanitizeScalarUsage：只输出纯标量归一化计数，正文/密钥/路径零携带', () => {
  const scalars = sanitizeScalarUsage({
    input: 5, output: 2, cached: 1, cacheWrite: 0, reconcileStatus: 'verified',
    prompt: 'Bearer sk-AAAAAAAAAAAAAAAAAAAA 正文 /Users/smy/private/secret.txt',
    reply: 'x'.repeat(400), apiKey: 'sk-AAAAAAAAAAAAAAAAAAAA', headers: { authorization: 'Bearer tok' },
    cwd: '/Users/smy/private',
  });
  // cacheWrite 为 0 时严格腿归一化会丢掉该键并标记「无细分可拆」，标量投影只保留纯数字/布尔/短标识。
  assert.deepEqual(Object.keys(scalars).sort(), ['cacheWriteBreakdownPresent', 'cached', 'input', 'output', 'reconcileStatus']);
  const text = JSON.stringify(scalars);
  for (const leak of ['Bearer', 'sk-AAAA', 'private', '/Users/smy', 'xxxx'.repeat(2)]) assert.equal(text.includes(leak), false, `泄漏 ${leak}`);
  assert.equal(sanitizeScalarUsage(null), null);
  assert.equal(sanitizeScalarUsage({ prompt: 'nothing numeric here' }), null);
});

test('sanitizeScalarUsage：严格幂等，且 cached+cacheWrite>input（Claude 常态）二次脱敏不丢计数', () => {
  const cases = [
    // 缺 5m/1h 细分（Claude 常态：缓存远大于未缓存 input）
    { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 },
    // 带完整 5m/1h 细分
    { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500,
      cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 100 } },
    // 无缓存写但缓存读大于 input
    { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 },
    // 已归一化短键对象（cached+cacheWrite > input）
    { input: 100, output: 10, cached: 2000, cacheWrite: 500, reconcileStatus: 'partial',
      cacheWriteBreakdownPresent: false, costUsd: null, unpricedReason: 'reconcile_not_verified' },
    // 已归一化短键裸对象（无状态字段）
    { input: 100, output: 10, cached: 2000, cacheWrite: 500 },
  ];
  for (const sample of cases) {
    const once = sanitizeScalarUsage(sample);
    assert.ok(once, '首次脱敏必须保留观测对象');
    assert.equal(once.input, 100, '首次脱敏不得丢 input');
    assert.equal(once.output, 10, '首次脱敏不得丢 output');
    assert.equal(once.cached, 2000, '首次脱敏不得丢 cached');
    if ((sample.cache_creation_input_tokens ?? sample.cacheWrite ?? 0) > 0) {
      assert.equal(once.cacheWrite, 500, '首次脱敏不得丢 cacheWrite');
    }
    const twice = sanitizeScalarUsage(once);
    assert.deepEqual(twice, once, `二次脱敏必须与一次严格一致：${JSON.stringify(sample)}`);
  }
});

test('appendUsageRequestLedger：写 usage-requests.jsonl 且 0600 权限、零泄漏、写盘异常不抛错', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-ledger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const written = appendUsageRequestLedger({ root, record: {
    ts: 1_700_000_000_000, sessionId: 'sess-1', runId: 'run-1', platform: 'anthropic', provider: 'anthropic',
    model: 'claude-opus-5-5', role: 'worker', outcome: 'cancelled', reconcileStatus: 'partial',
    unpricedReason: 'reconcile_not_verified', costSource: 'unpriced',
    inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 500, outputTokens: 5, totalTokens: 605,
    cacheWriteBreakdownPresent: false, compacted: false, continued: true, resumed: false, durationMs: 1200,
    prompt: 'Bearer sk-AAAAAAAAAAAAAAAAAAAA /Users/smy/private/notes.md',
    reply: 'ghp_BBBBBBBBBBBBBBBBBBBB 正文正文正文',
    env: { OPENAI_API_KEY: 'sk-AAAAAAAAAAAAAAAAAAAA' },
  } });
  assert.equal(written.ok, true);
  const file = path.join(root, USAGE_LEDGER_FILENAME);
  assert.equal(written.path, file);
  assert.equal(statSync(file).mode & 0o777, 0o600, '用量旁车必须 0600');
  const line = JSON.parse(readFileSync(file, 'utf8').trim());
  assert.equal(line.outcome, 'cancelled');
  assert.equal(line.inputTokens, 100);
  assert.equal(line.cacheWriteTokens, 500);
  assert.equal(line.continued, true);
  assert.equal(line.costUsd, undefined, '未定价时绝不写费用');
  const text = readFileSync(file, 'utf8');
  for (const leak of ['Bearer', 'sk-AAAA', 'ghp_', '/Users/smy', 'private', '正文']) assert.equal(text.includes(leak), false, `泄漏 ${leak}`);
  // 无可用记录（全被脱敏丢弃）时诚实报错，不落盘。
  const unusable = appendUsageRequestLedger({ root, record: { prompt: 'Bearer sk-AAAAAAAAAAAAAAAAAAAA' } });
  assert.equal(unusable.ok, false);
  assert.equal(unusable.error, 'ledger_record_unusable');
  // 目标路径是已存在目录：写盘异常只回报，不抛出。
  const blocked = path.join(root, 'blocked-dir'); mkdirSync(blocked, { recursive: true });
  const failed = appendUsageRequestLedger({ filePath: blocked, record: { sessionId: 'sess-2', outcome: 'error' } });
  assert.equal(failed.ok, false);
  assert.ok(failed.error);
  // 没有受管目录时无法解析路径，同样只回报。
  assert.equal(appendUsageRequestLedger({ record: { sessionId: 'sess-3', outcome: 'error' } }).ok, false);
});

for (const [outcome, options] of [['cancelled', { stopReason: 'cancelled' }], ['error', { promptError: 'upstream turn error Bearer sk-AAAAAAAAAAAAAAAAAAAA' }]]) {
  test(`SchedulingSessionManager ${outcome} 轮次：保留 observedUsage 脱敏计数并写 0600 usage-requests.jsonl`, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'usage-observed-turn-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const project = path.join(root, 'project'); mkdirSync(project, { recursive: true }); execFileSync('git', ['init', project], { stdio: 'ignore' });
    writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
    // 缺 cache-write 细分且总量与 input 矛盾的 token_count：严格计费会拒绝，观测必须留下计数。
    const fake = fakeAcp({
      ...options,
      promptResponse: { _meta: { quota: { model_usage: [{ model: 'claude-opus-5-5',
        token_count: { inputTokens: 100, outputTokens: 5, cachedWriteTokens: 500 } }] } } },
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial reply' } }],
    });
    const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root, adapterPath: '/fixed/codex-acp.js',
      cwd: project, spawnFn: () => fake.child });
    t.after(() => manager.dispose());
    const started = await manager.start({ kind: 'normal', project, prompt: 'Bearer sk-AAAAAAAAAAAAAAAAAAAA 私密正文 /Users/smy/private/notes.md' });
    const settled = await new Promise(resolve => {
      const timer = setInterval(() => {
        const view = manager.list({ id: started.id })[0];
        if (view && ['idle', 'error'].includes(view.status)) { clearInterval(timer); resolve(view); }
      }, 5);
    });
    assert.equal(settled.status, outcome === 'error' ? 'error' : 'idle');
    const observed = settled.observedUsage;
    assert.ok(observed, '观测结果必须随会话视图导出');
    assert.equal(observed.outcome, outcome);
    if (outcome === 'cancelled') {
      assert.ok(observed.observations.length >= 1, '取消轮次的计数不该丢');
      for (const row of observed.observations) {
        assert.equal(row.costUsd, null, '绝不编造费用');
        assert.equal(row.unpricedReason, 'reconcile_not_verified');
        assert.ok(Number.isFinite(row.input) && Number.isFinite(row.output));
      }
    } else assert.deepEqual(observed.observations, [], '彻底失败且无回包时不伪造计数');
    const file = path.join(root, USAGE_LEDGER_FILENAME);
    assert.ok(statSync(file).isFile(), '受管目录下必须落下用量旁车');
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const text = readFileSync(file, 'utf8');
    const lines = text.trim().split('\n').map(item => JSON.parse(item));
    assert.ok(lines.length >= 1);
    assert.ok(lines.every(line => line.outcome === outcome));
    for (const leak of ['Bearer', 'sk-AAAA', '私密正文', '/Users/smy', 'private', 'partial reply']) {
      assert.equal(text.includes(leak), false, `旁车泄漏 ${leak}`);
    }
  });
}
