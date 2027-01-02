import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { fakeAcp } from './fake-acp.mjs';
import { probeCodexRun } from '../src/official-cost.mjs';
import { observeTokenUsage, observePromptUsage, sanitizeScalarUsage, sanitizeUsageLedgerRecord, appendUsageRequestLedger,
  ClaudeUsageCollector, promptBillingUsage, USAGE_LEDGER_FILENAME, USAGE_LEDGER_BACKUP_FILENAME } from '../src/provider-usage.mjs';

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


test('appendUsageRequestLedger：超限轮转保留 .1 备份（0600）防止清空丢失当日账', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-ledger-rotate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const activeFile = path.join(root, USAGE_LEDGER_FILENAME);
  const backupFile = path.join(root, USAGE_LEDGER_BACKUP_FILENAME);
  assert.equal(USAGE_LEDGER_BACKUP_FILENAME, 'usage-requests.jsonl.1');

  const r1 = appendUsageRequestLedger({ root, maxBytes: 180, record: { runId: '1001', outcome: 'ok', inputTokens: 100, outputTokens: 10 } });
  const r2 = appendUsageRequestLedger({ root, maxBytes: 180, record: { runId: '1002', outcome: 'ok', inputTokens: 200, outputTokens: 20 } });
  assert.equal(r1.ok, true);
  assert.equal(r1.rotated, false);
  assert.equal(r2.ok, true);
  assert.equal(r2.rotated, false);

  // 第三条越过 maxBytes：必须先把旧文件改名保留为 .1 备份，再把新行写入主文件
  const r3 = appendUsageRequestLedger({ root, maxBytes: 180, record: { runId: '1003', outcome: 'ok', inputTokens: 300, outputTokens: 30 } });
  assert.equal(r3.ok, true);
  assert.equal(r3.rotated, true);
  assert.equal(r3.backupPath, backupFile);
  assert.equal(statSync(activeFile).mode & 0o777, 0o600);
  assert.equal(statSync(backupFile).mode & 0o777, 0o600);

  const backupRows = readFileSync(backupFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const activeRows = readFileSync(activeFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(backupRows.map(r => r.runId), ['1001', '1002'], '轮转前的历史账目必须完整保留在 .1 备份');
  assert.deepEqual(activeRows.map(r => r.runId), ['1003'], '新写入行进入主文件');
});

test('Claude 对账修正：流式空 usage 分片、synthetic 消息、inclusive/别名 quota 与续跑累计 quota 不误判 mismatch', async t => {
  const model = 'claude-opus-5-5';

  // 1) ClaudeUsageCollector：空 usage 分片与 <synthetic> 空消息不抹掉已采集用量；支持 inclusive totalTokens 与别名键
  const collector = new ClaudeUsageCollector();
  collector.observe({ type: 'assistant', message: { id: 'm1', model, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 100 } } } });
  collector.observe({ type: 'assistant', message: { id: 'm1', model, content: [{ type: 'text', text: 'trailing chunk without usage' }] } });
  collector.observe({ type: 'assistant', message: { id: 'm-syn', model: '<synthetic>', content: [{ type: 'text', text: 'local note' }] } });
  collector.observe({ type: 'assistant', message: { id: 'm2', model, usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 100, cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 40 } } } });

  const inclusiveBilling = promptBillingUsage({
    use: 'claude-tier-heavy',
    sessionId: 'sess-inc',
    claude: collector,
    response: {
      _meta: {
        quota: {
          model_usage: [{
            model,
            token_count: { inputTokens: 3750, cacheReadInputTokens: 3000, cacheCreationInputTokens: 600, outputTokens: 30, totalTokens: 3780 },
          }],
        },
      },
    },
  });
  assert.ok(inclusiveBilling, 'inclusive quota + 别名键 + 尾部空 usage 分片必须通过严格对账');
  assert.equal(inclusiveBilling.rows.length, 2);

  // 2) 短键 Claude 观测（cached + cacheWrite > input）二次脱敏绝不误标 mismatch
  const shortObs = observeTokenUsage({ input: 100, output: 10, cached: 2000, cacheWrite: 500 });
  assert.notEqual(shortObs.reconcileStatus, 'mismatch', 'Claude 独立缓存语义不得误判为 mismatch');
  assert.equal(shortObs.reconcileStatus, 'partial');
  const shortScalar = sanitizeScalarUsage({ input: 100, output: 10, cached: 2000, cacheWrite: 500 });
  assert.notEqual(shortScalar.reconcileStatus, 'mismatch');

  // 3) 多轮续跑累计 quota（quota 严格大于本轮 SDK 合计）：会话收口不把有效 SDK 消息误判为 mismatch
  const root = mkdtempSync(path.join(tmpdir(), 'claude-cum-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project'); execFileSync('git', ['init', project], { stdio: 'ignore' });
  const dir = path.join(root, 'worker', 'runs', '310-1'); mkdirSync(dir, { recursive: true });
  const contextFile = path.join(dir, 'context.json'); writeFileSync(contextFile, '{}');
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
    sdkMessages: [
      { type: 'assistant', message: { id: 'turn2-a', model, usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 } } },
      { type: 'assistant', message: { id: 'turn2-b', model, usage: { input_tokens: 50, output_tokens: 20, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } },
    ],
    // 模拟续跑会话：quota 含前序轮次累计，严格大于本轮两条 SDK 之和（150 / 30 / 3000）
    promptResponse: {
      _meta: {
        quota: {
          model_usage: [{
            model,
            token_count: { inputTokens: 500, outputTokens: 120, cachedInputTokens: 9000, cachedWriteTokens: 0, totalTokens: 9620 },
          }],
        },
      },
    },
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'turn2 done' } }],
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
  assert.equal(await runConsoleWorker({ command: ['hub-session', 'claude'], model, cwd: project, prompt: 'fixture', access: 'edit', contextFile }, {
    requestFn, pollMs: 1, emit: event => emitted.push(event),
  }), 'turn2 done');
  const result = emitted.find(event => event.type === 'result');
  assert.ok(result, '必须产出终态 result 事件');
  assert.notEqual(result.reconcileStatus, 'mismatch', '续跑会话累计 quota 不得将本轮有效 SDK 消息误判为 mismatch');
  // 本轮真实 SDK Token（150+3000=3150 input, 30 output）写回 Hub result.usage，且不编造费用
  assert.deepEqual(result.usage, { input: 3150, output: 30, cached: 3000 });
  const ledgerRows = readFileSync(path.join(root, USAGE_LEDGER_FILENAME), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(ledgerRows.every(row => row.reconcileStatus !== 'mismatch'), '旁车账本不得出现误判 mismatch');
  assert.ok(ledgerRows.every(row => row.runId === '310'), '普通 Hub run 的数字 runId 必须落账');
});

test('回归(P1-1b)：observePromptUsage 折叠无 key 累计更新且同帧 total+last 只取其一，带 key 更新保留独立消息', () => {
  // 1) 3 条递增无 key 累计 usage_update：必须折叠为末帧 12000/800，绝不堆叠成 24000/1500
  const cumulative = observePromptUsage({
    use: 'workbuddy',
    sessionId: 'sess-cum',
    updates: [
      { sessionUpdate: 'usage_update', usage: { inputTokens: 4_000, outputTokens: 200 } },
      { sessionUpdate: 'usage_update', usage: { inputTokens: 8_000, outputTokens: 500 } },
      { sessionUpdate: 'usage_update', usage: { inputTokens: 12_000, outputTokens: 800, cachedReadTokens: 3_000 } },
      { sessionUpdate: 'usage_update', used: 50_000, size: 200_000 }, // 上下文占用帧不得覆盖已捕获计数
    ],
  });
  assert.equal(cumulative.observations.length, 1, '无 key 累计更新必须折叠为单条末帧观测');
  assert.equal(cumulative.observations[0].input, 12_000);
  assert.equal(cumulative.observations[0].output, 800);
  assert.equal(cumulative.observations[0].cached, 3_000);

  // 2) 同帧同时带 total_token_usage 与 last_token_usage：只取 total_token_usage 一条
  const bothInOneFrame = observePromptUsage({
    use: 'codex',
    sessionId: 'sess-both',
    updates: [{
      type: 'token_count',
      info: { total_token_usage: { input_tokens: 9_000, cached_input_tokens: 2_000, output_tokens: 600 } },
      total_token_usage: { input_tokens: 9_000, cached_input_tokens: 2_000, output_tokens: 600 },
      last_token_usage: { input_tokens: 3_000, cached_input_tokens: 500, output_tokens: 200 },
    }],
  });
  assert.equal(bothInOneFrame.observations.length, 1, '同帧 total_token_usage 与 last_token_usage 绝不重复入账');
  assert.equal(bothInOneFrame.observations[0].input, 9_000);
  assert.equal(bothInOneFrame.observations[0].output, 600);

  // 3) 带 id/messageId 的分消息更新：同 key 覆盖，不同 key 保留
  const keyed = observePromptUsage({
    use: 'workbuddy',
    sessionId: 'sess-keyed',
    updates: [
      { id: 'u1', usage: { inputTokens: 1_000, outputTokens: 50 } },
      { id: 'u1', usage: { inputTokens: 1_000, outputTokens: 120 } },
      { messageId: 'u2', usage: { inputTokens: 2_000, outputTokens: 80 } },
    ],
  });
  assert.equal(keyed.observations.length, 2);
  assert.deepEqual(keyed.observations.map(o => [o.messageId, o.input, o.output]), [
    ['u1', 1_000, 120],
    ['u2', 2_000, 80],
  ]);
});

test('回归(P1-2)：appendUsageRequestLedger 并发越界轮转加锁防二次覆写 .1 备份且零丢行', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-ledger-concurrent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const activeFile = path.join(root, USAGE_LEDGER_FILENAME);
  const backupFile = path.join(root, USAGE_LEDGER_BACKUP_FILENAME);

  // 预写 18 条历史账目（约 1800 字节）并设 maxBytes = preSize + 20：
  // 8 个并发写入总计约 800 字节远小于 maxBytes，正确加锁时只会触发一次轮转：.1 完整保留 18 条历史，主文件收下全部 8 条并发写入。
  const historicalIds = Array.from({ length: 18 }, (_, i) => `hist-${i + 1}`);
  for (const id of historicalIds) {
    const res = appendUsageRequestLedger({ root, maxBytes: 100_000, record: { runId: id, outcome: 'ok', inputTokens: 1000, outputTokens: 100 } });
    assert.equal(res.ok, true);
  }
  const preSize = statSync(activeFile).size;
  const maxBytes = preSize + 20; // 仅差 20 字节即越界，所有并发子进程都会同时撞线

  const providerUsageUrl = new URL('../src/provider-usage.mjs', import.meta.url).href;
  const workerScript = `
    import { appendUsageRequestLedger } from ${JSON.stringify(providerUsageUrl)};
    const [root, maxBytes, runId] = process.argv.slice(1);
    const res = appendUsageRequestLedger({
      root,
      maxBytes: Number(maxBytes),
      record: { runId, outcome: 'ok', inputTokens: 500, outputTokens: 50 },
    });
    if (!res.ok) { console.error(JSON.stringify(res)); process.exit(1); }
  `;

  // 同时拉起 8 个并发子进程写入（均在 maxBytes 附近竞争轮转）
  const concurrentIds = Array.from({ length: 8 }, (_, i) => `conc-${i + 1}`);
  const results = await Promise.all(concurrentIds.map(id => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, root, String(maxBytes), id], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child ${id} failed (${code}): ${stderr}`))));
  })));
  assert.equal(results.length, concurrentIds.length);

  assert.equal(statSync(activeFile).mode & 0o777, 0o600);
  assert.equal(statSync(backupFile).mode & 0o777, 0o600);
  const backupRows = readFileSync(backupFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const activeRows = readFileSync(activeFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const backupIdSet = new Set(backupRows.map(r => r.runId));
  const allIdSet = new Set([...backupRows, ...activeRows].map(r => r.runId));

  // 历史 4 条必须完好留在 .1 备份（若发生并发二次 rename 覆写 .1，hist-1..4 会全部丢失）
  for (const id of historicalIds) {
    assert.ok(backupIdSet.has(id), `历史账目 ${id} 必须完整保留在 .1 备份，不得被并发二次轮转覆写`);
  }
  // 所有并发写入行也必须全部存活（绝无 writeFileSync 截断丢行）
  for (const id of concurrentIds) {
    assert.ok(allIdSet.has(id), `并发写入行 ${id} 不得丢失`);
  }
});

test('回归(P2-3)：observeTokenUsage 严格拒收后的 5 类畸形样本绝不误标 verified 且 unpricedReason 非空', () => {
  const cases = [
    {
      name: 'WorkBuddy cached > prompt_tokens',
      raw: { prompt_tokens: 1_000, completion_tokens: 100, cached_tokens: 1_500 },
      opts: { provider: 'workbuddy' },
      expectStatus: 'mismatch',
    },
    {
      name: '冲突缓存字段（camelCase cachedReadTokens != cachedInputTokens）',
      raw: { inputTokens: 1_000, outputTokens: 100, cachedReadTokens: 200, cachedInputTokens: 300 },
      opts: { provider: 'workbuddy' },
      expectStatus: 'mismatch',
    },
    {
      name: '冲突缓存字段（混合 Anthropic 与 OpenAI 缓存键）',
      raw: { input_tokens: 1_000, output_tokens: 100, cache_read_input_tokens: 200, cached_input_tokens: 200 },
      opts: {},
      expectStatus: 'mismatch',
    },
    {
      name: '超界 reasoningOutputTokens > outputTokens',
      raw: { inputTokens: 1_000, outputTokens: 100, reasoningOutputTokens: 200 },
      opts: { provider: 'openai' },
      expectStatus: 'mismatch',
    },
    {
      name: '缺 provider 短键 cached > input（非 verified 且不误判为 mismatch）',
      raw: { input: 100, output: 10, cached: 2_000 },
      opts: {},
      expectStatus: 'partial',
    },
    {
      name: '负值次级字段被严格腿拒收',
      raw: { input_tokens: 1_000, output_tokens: 100, cached_input_tokens: -5 },
      opts: { provider: 'openai' },
      expectNotVerified: true,
    },
    {
      name: 'Gemini thoughts > candidates 且 total === prompt + candidates',
      raw: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 20, totalTokenCount: 110 },
      opts: { provider: 'google' },
      expectStatus: 'mismatch',
    },
  ];
  for (const c of cases) {
    const obs = observeTokenUsage(c.raw, c.opts);
    assert.ok(obs, `${c.name}: 宽松观测应保留可用计数`);
    assert.notEqual(obs.reconcileStatus, 'verified', `${c.name}: 严格拒收样本绝不可标 verified`);
    if (c.expectStatus) {
      assert.equal(obs.reconcileStatus, c.expectStatus, `${c.name}: 期望 reconcileStatus=${c.expectStatus}`);
    }
    assert.equal(obs.costUsd, null, `${c.name}: costUsd 恒 null`);
    assert.equal(obs.unpricedReason, 'reconcile_not_verified', `${c.name}: unpricedReason 必须为 reconcile_not_verified`);
  }
});

test('回归(P1-2)：sanitizeUsageLedgerRecord 严格放行直连 turnId(UUID) 与 sessionKind(normal/design)，畸形值一律丢弃', () => {
  const turnId = 'turn-123e4567-e89b-42d3-a456-426614174000';
  const kept = sanitizeUsageLedgerRecord({ sessionId: 'sess-1', outcome: 'ok', role: 'session', turnId, sessionKind: 'design', inputTokens: 10, outputTokens: 2 });
  assert.equal(kept.turnId, turnId, '合法 turnId 必须保留');
  assert.equal(kept.sessionKind, 'design', '合法 sessionKind 必须保留');
  assert.deepEqual(sanitizeUsageLedgerRecord({ turnId, sessionKind: 'normal' }), { turnId, sessionKind: 'normal' });
  const cases = [
    [{ turnId: 'turn-not-a-uuid', sessionKind: 'normal' }, { sessionKind: 'normal' }],
    [{ turnId: `/Users/smy/${turnId}`, sessionKind: 'normal' }, { sessionKind: 'normal' }],
    [{ turnId: `${turnId}-suffix`, sessionKind: 'normal' }, { sessionKind: 'normal' }],
    [{ turnId: 'turn-123e4567-e89b-42d3-a456-42661417400', sessionKind: 'normal' }, { sessionKind: 'normal' }],
    [{ turnId, sessionKind: 'scheduling' }, { turnId }],
    [{ turnId, sessionKind: 'normal ' }, { turnId }],
    [{ turnId, sessionKind: 'design; rm -rf /' }, { turnId }],
    [{ sessionKind: 'designx' }, null],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(sanitizeUsageLedgerRecord(input), expected, `畸形字段必须丢弃：${JSON.stringify(input)}`);
  }
});

test('回归(P1-2)：直连会话行（turnId/sessionKind）与 worker 行共用账本锁并发轮转，.1 不丢历史且字段保留', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-ledger-mixed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const activeFile = path.join(root, USAGE_LEDGER_FILENAME);
  const backupFile = path.join(root, USAGE_LEDGER_BACKUP_FILENAME);
  const histIds = Array.from({ length: 40 }, (_, i) => `hist-${i + 1}`);
  for (const id of histIds) {
    const res = appendUsageRequestLedger({ root, maxBytes: 100_000, record: { runId: id, outcome: 'ok', inputTokens: 100, outputTokens: 10 } });
    assert.equal(res.ok, true);
  }
  const maxBytes = statSync(activeFile).size + 20;
  const providerUsageUrl = new URL('../src/provider-usage.mjs', import.meta.url).href;
  const workerScript = `
    import { appendUsageRequestLedger } from ${JSON.stringify(providerUsageUrl)};
    const [root, maxBytes, runId, turnId, sessionKind] = process.argv.slice(1);
    const record = { runId, outcome: 'ok', inputTokens: 500, outputTokens: 50,
      ...(turnId ? { turnId } : {}), ...(sessionKind ? { sessionKind } : {}) };
    const res = appendUsageRequestLedger({ root, maxBytes: Number(maxBytes), record });
    if (!res.ok) { console.error(JSON.stringify(res)); process.exit(1); }
  `;
  const specs = Array.from({ length: 8 }, (_, i) => ({
    runId: `mix-${i + 1}`,
    turnId: i % 2 === 0 ? `turn-123e4567-e89b-42d3-a456-42661417400${i}` : '',
    sessionKind: i % 2 === 0 ? (i % 4 === 0 ? 'normal' : 'design') : '',
  }));
  await Promise.all(specs.map(spec => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, root, String(maxBytes), spec.runId, spec.turnId, spec.sessionKind], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child ${spec.runId} failed (${code}): ${stderr}`))));
  })));
  const backupRows = readFileSync(backupFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const activeRows = readFileSync(activeFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.deepEqual(backupRows.map(r => r.runId), histIds, '并发轮转时历史账目必须完整留在 .1');
  const allRows = [...backupRows, ...activeRows];
  for (const spec of specs) {
    const row = allRows.find(r => r.runId === spec.runId);
    assert.ok(row, `并发行 ${spec.runId} 不得丢失`);
    if (spec.turnId) {
      assert.equal(row.turnId, spec.turnId, '直连会话行 turnId 必须随行落盘');
      assert.equal(row.sessionKind, spec.sessionKind, '直连会话行 sessionKind 必须随行落盘');
    } else {
      assert.equal(row.turnId, undefined);
      assert.equal(row.sessionKind, undefined);
    }
  }
});
