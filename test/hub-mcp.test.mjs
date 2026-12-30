// cancel_dag_run 受控取消工具（scheduling-cancel 批次 2A）测试：
// 入参收紧、可信归属核验 fail-closed、固定受控通道、取消状态机幂等与审计留痕。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { handleToolCall, createRequestHandler, TOOLS } from '../src/mcp/hub-tools.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { SessionArchive } from '../src/session-archive.mjs';

const PROJECT = '/project/a';
const OTHER_PROJECT = '/project/b';
const SESSION = 'c48ac214-4fca-4a34-89d1-60fe8e9e420b';
const OTHER_SESSION = '11111111-2222-4333-8444-555555555555';

async function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-mcp-cancel-'));
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rootRun = store.createRun({
    project: PROJECT, planId: 'plan-one', planDigest: 'a'.repeat(64),
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'one', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/one.mjs'] } }],
  });
  store.updateRun(rootRun.runId, { publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', sessionId: SESSION, project: PROJECT } } });
  await new SessionArchive(root).save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  return { root, store, rootRun };
}

function consoleSpy(result) {
  const calls = [];
  const consoleCall = async (pathname, options) => { calls.push([pathname, options]); return result; };
  return { calls, consoleCall };
}

function captureStderr(fn) {
  const lines = [];
  const original = console.error;
  console.error = message => { lines.push(String(message)); };
  return fn().then(
    value => { console.error = original; return { value, lines }; },
    error => { console.error = original; return { error, lines }; },
  );
}

test('cancel_dag_run is registered as a controlled write tool with a tight schema', () => {
  const tool = TOOLS.find(item => item.name === 'cancel_dag_run');
  assert.ok(tool, 'cancel_dag_run must appear in TOOLS');
  assert.deepEqual(Object.keys(tool.inputSchema.properties).sort(), ['reason', 'runId']);
  assert.deepEqual(tool.inputSchema.required, ['runId']);
  assert.equal(tool.inputSchema.additionalProperties, false);
});

test('cancel_dag_run cancels a proven root run through the fixed console channel', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({ runId: f.rootRun.runId, status: 'claimed', publish: { cancelRequested: true } });
  const { value, lines } = await captureStderr(() => handleToolCall('cancel_dag_run',
    { runId: f.rootRun.runId, reason: '额度耗尽，停止整条 DAG' },
    { root: f.root, sessionId: SESSION, store: f.store, consoleCall }));
  assert.equal(value.ok, true);
  assert.equal(value.runId, f.rootRun.runId);
  assert.equal(value.sessionId, SESSION);
  assert.equal(value.state, 'cancelling', 'non-terminal run with cancelRequested must report cancelling');
  assert.deepEqual(calls, [['/api/dag-runs/' + f.rootRun.runId + '/cancel', { body: {} }]], 'must hit only the fixed console cancel path');
  assert.ok(lines.some(line => line.includes('[autoloop-hub] 写工具审计: cancel_dag_run') && line.includes('ok')), 'success must leave an audit line');
});

test('cancel_dag_run fail-closed without server-injected trusted context', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({});
  const deps = { root: f.root, store: f.store, consoleCall };
  await assert.rejects(() => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, deps), /sessionId|会话/);
  await assert.rejects(() => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { sessionId: SESSION, store: f.store, consoleCall }), /root/);
  await assert.rejects(() => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { root: f.root, sessionId: 'bad session id', store: f.store, consoleCall }));
  assert.equal(calls.length, 0, 'no trusted context must never reach the console');
});

test('cancel_dag_run rejects cross-project, inactive and unproven-ownership sessions', async () => {
  const f = await fixture();
  const archive = new SessionArchive(f.root);
  await archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: OTHER_PROJECT, endStatus: 'active', messages: [] });
  await archive.save({ id: 'deadbeef-0000-4000-8000-000000000001', kind: 'scheduling', project: PROJECT, endStatus: 'closed', messages: [] });
  const { calls, consoleCall } = consoleSpy({});
  const base = { root: f.root, store: f.store, consoleCall };
  await assert.rejects(
    () => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { ...base, sessionId: OTHER_SESSION }),
    /another project|其他项目|不属于/,
  );
  await assert.rejects(
    () => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { ...base, sessionId: 'deadbeef-0000-4000-8000-000000000001' }),
    /active|活跃/,
  );
  // run 的授权归属指向别的会话：无法证明属于当前调度会话 → 拒绝
  f.store.updateRun(f.rootRun.runId, { publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', sessionId: OTHER_SESSION, project: PROJECT } } });
  await assert.rejects(() => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { ...base, sessionId: SESSION }));
  assert.equal(calls.length, 0, 'ownership failures must never reach the console');
});

test('cancel_dag_run rejects invalid runIds including path traversal', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({});
  const base = { root: f.root, sessionId: SESSION, store: f.store, consoleCall };
  for (const runId of ['../rules', 'a/b', 'with space', '', 'x'.repeat(129), 42, null, undefined]) {
    await assert.rejects(() => handleToolCall('cancel_dag_run', { runId }, base), 'runId must be rejected: ' + String(runId));
  }
  assert.equal(calls.length, 0);
});

test('cancel_dag_run refuses caller-supplied url/project/session overrides', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({});
  const base = { root: f.root, sessionId: SESSION, store: f.store, consoleCall };
  for (const extra of [{ url: 'http://evil.example/cancel' }, { consoleUrl: 'http://evil.example' }, { project: OTHER_PROJECT }, { sessionId: OTHER_SESSION }, { store: 'hack' }]) {
    await assert.rejects(
      () => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId, ...extra }, base),
      /runId\/reason|未知字段|只接受/,
    );
  }
  assert.equal(calls.length, 0, 'override attempts must never reach the console');
});

test('cancel_dag_run only cancels root runs', async () => {
  const f = await fixture();
  const node = f.store.createNodeRun(f.rootRun.runId, { nodeId: 'one', role: 'dev' });
  const { calls, consoleCall } = consoleSpy({});
  await assert.rejects(
    () => handleToolCall('cancel_dag_run', { runId: node.runId }, { root: f.root, sessionId: SESSION, store: f.store, consoleCall }),
    /root|根/,
  );
  assert.equal(calls.length, 0);
});

test('cancel_dag_run never reports console timeout/5xx/network failure as success', async () => {
  const f = await fixture();
  const base = { root: f.root, sessionId: SESSION, store: f.store };
  const failures = [
    Object.assign(new Error('console timed out'), { status: 504 }),
    Object.assign(new Error('console boom'), { status: 500 }),
    new TypeError('fetch failed'),
  ];
  for (const error of failures) {
    const { error: thrown, lines } = await captureStderr(() => handleToolCall('cancel_dag_run',
      { runId: f.rootRun.runId }, { ...base, consoleCall: async () => { throw error; } }));
    assert.ok(thrown, 'failure must throw, never resolve');
    assert.ok(lines.some(line => line.includes('[autoloop-hub] 写工具审计: cancel_dag_run') && line.includes('拒绝/失败')), 'failure must leave an audit line');
  }
});

test('cancel_dag_run is idempotent for repeat cancels and across process restart', async () => {
  const f = await fixture();
  const cancelling = { runId: f.rootRun.runId, status: 'claimed', publish: { cancelRequested: true } };
  const cancelled = { runId: f.rootRun.runId, status: 'cancelled', publish: { cancelRequested: true } };
  const first = await handleToolCall('cancel_dag_run', { runId: f.rootRun.runId },
    { root: f.root, sessionId: SESSION, store: f.store, consoleCall: async () => cancelling });
  assert.equal(first.ok, true);
  assert.equal(first.state, 'cancelling');
  // 进程重启：全新 store 实例 + 全新 handler；控制台对已受理的取消幂等返回同一 run。
  const restartedStore = createRunStore({ directory: path.join(f.root, 'dag-runs') });
  const calls = [];
  const second = await handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, {
    root: f.root, sessionId: SESSION, store: restartedStore,
    consoleCall: async (pathname, options) => { calls.push([pathname, options]); return cancelled; },
  });
  assert.equal(second.ok, true, 'repeat cancel on an already-cancel-requested run must stay successful');
  assert.equal(second.state, 'cancelled');
  // 终态 run 再次取消：控制台幂等返回终态 run，工具仍报成功与真实状态。
  const third = await handleToolCall('cancel_dag_run', { runId: f.rootRun.runId },
    { root: f.root, sessionId: SESSION, store: restartedStore, consoleCall: async () => cancelled });
  assert.equal(third.ok, true);
  assert.equal(third.state, 'cancelled');
  assert.deepEqual(calls, [['/api/dag-runs/' + f.rootRun.runId + '/cancel', { body: {} }]]);
});

test('cancel_dag_run cross-checks optional server-injected trustedProject', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({ runId: f.rootRun.runId, status: 'claimed', publish: { cancelRequested: true } });
  const base = { root: f.root, sessionId: SESSION, store: f.store, consoleCall };
  await assert.rejects(
    () => handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { ...base, trustedProject: OTHER_PROJECT }),
    /trusted|可信|项目/,
  );
  const ok = await handleToolCall('cancel_dag_run', { runId: f.rootRun.runId }, { ...base, trustedProject: PROJECT });
  assert.equal(ok.ok, true);
  assert.equal(calls.length, 1);
});

// —— tools/list 最小权限门控（scheduling-cancel 批次 3）——
// 无绑定 sessionId（如无会话上下文的默认 stdio 进程）时不暴露 cancel_dag_run（只返回原有 7 工具），
// 直接调用仍 fail-closed；有可信绑定（deps.sessionId 或 env.AGENT_AUTOLOOP_SESSION_ID）时暴露并可取消。

test('tools/list hides cancel_dag_run without a trusted scheduling session binding', async () => {
  const handler = createRequestHandler({ env: {} }); // 模拟无会话上下文的默认 stdio 进程
  const listed = await handler({ id: 1, method: 'tools/list' });
  const names = listed.tools.map(tool => tool.name);
  assert.equal(names.includes('cancel_dag_run'), false, 'unbound process must not advertise cancel_dag_run');
  assert.deepEqual(names.sort(), ['list_cards', 'list_rules', 'list_runs', 'pause_rule', 'read_console_doc', 'resume_rule', 'run_rule']);
  // 直接调用 cancel_dag_run 仍 fail-closed 拒绝（tools/call 以 isError 返回，不落控制台）。
  const called = await handler({ id: 2, method: 'tools/call', params: { name: 'cancel_dag_run', arguments: { runId: 'run-1' } } });
  assert.equal(called.isError, true, 'direct cancel without trusted context must fail closed');
  assert.match(called.content[0].text, /root|sessionId|会话/);
});

test('tools/list advertises cancel_dag_run and it cancels with a trusted deps.sessionId', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({ runId: f.rootRun.runId, status: 'claimed', publish: { cancelRequested: true } });
  const handler = createRequestHandler({ root: f.root, sessionId: SESSION, store: f.store, consoleCall });
  const listed = await handler({ id: 1, method: 'tools/list' });
  const names = listed.tools.map(tool => tool.name);
  assert.equal(names.includes('cancel_dag_run'), true, 'bound scheduling session must see cancel_dag_run');
  assert.equal(names.length, 8);
  const called = await handler({ id: 2, method: 'tools/call', params: { name: 'cancel_dag_run', arguments: { runId: f.rootRun.runId, reason: '停止整条 DAG' } } });
  const payload = JSON.parse(called.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, SESSION);
  assert.equal(payload.state, 'cancelling');
  assert.deepEqual(calls, [['/api/dag-runs/' + f.rootRun.runId + '/cancel', { body: {} }]], 'must hit only the fixed console cancel path');
});

test('tools/list reads the trusted session from AGENT_AUTOLOOP_SESSION_ID when deps omit it', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({ runId: f.rootRun.runId, status: 'claimed', publish: { cancelRequested: true } });
  // deps 只带 env（无顶层 sessionId/root）：handler 从 env 回退取可信会话与 root，注入工具调用链。
  const handler = createRequestHandler({ env: { AGENT_AUTOLOOP_SESSION_ID: SESSION, AGENT_AUTOLOOP_HOME: f.root }, store: f.store, consoleCall });
  const listed = await handler({ id: 1, method: 'tools/list' });
  const names = listed.tools.map(tool => tool.name);
  assert.equal(names.includes('cancel_dag_run'), true, 'env-injected session must expose cancel_dag_run');
  const called = await handler({ id: 2, method: 'tools/call', params: { name: 'cancel_dag_run', arguments: { runId: f.rootRun.runId } } });
  const payload = JSON.parse(called.content[0].text);
  assert.equal(payload.ok, true);
  assert.equal(payload.sessionId, SESSION);
  assert.deepEqual(calls, [['/api/dag-runs/' + f.rootRun.runId + '/cancel', { body: {} }]]);
});

test('tools/list never exposes cancel_dag_run to a caller-supplied sessionId in tool arguments', async () => {
  const f = await fixture();
  const { calls, consoleCall } = consoleSpy({});
  // 无服务端绑定，仅靠调用方在 arguments 里塞 sessionId 不得解锁：tools/list 仍 7 工具，调用 fail-closed。
  const handler = createRequestHandler({ env: {}, store: f.store, consoleCall });
  const listed = await handler({ id: 1, method: 'tools/list' });
  assert.equal(listed.tools.map(tool => tool.name).includes('cancel_dag_run'), false);
  const called = await handler({
    id: 2,
    method: 'tools/call',
    params: { name: 'cancel_dag_run', arguments: { runId: f.rootRun.runId, sessionId: SESSION, root: f.root } },
  });
  assert.equal(called.isError, true, 'caller-supplied sessionId/root in arguments must not unlock cancel_dag_run');
  assert.match(called.content[0].text, /未知字段|只接受/);
  assert.equal(calls.length, 0, 'no console call may happen without server-injected trusted context');
});