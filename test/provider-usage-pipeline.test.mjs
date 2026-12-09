import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { fakeAcp } from './fake-acp.mjs';
import { probeCodexRun } from '../src/official-cost.mjs';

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
