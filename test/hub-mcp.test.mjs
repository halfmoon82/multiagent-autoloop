// #1512 autoloop-hub MCP 受控取消契约测试（2026-12-30 主人授权）：
// dag_cancel 只能取消「宿主注入的可信调度会话所属」的 root DAG run，走控制台既有取消端点，
// 幂等、可重试、失败不谎报成功。所有临时目录与临时 server 在每个用例结束后彻底清理，
// 不留任何句柄/定时器（否则 node:test 事件循环挂住）。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALLOWED_ACTIONS, createRunStore, ROOT_NODE } from '../src/dag-run.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { consoleFetch } from '../src/sched-action.mjs';
import { HUB_CANCEL_TOOL } from '../src/session-permission.mjs';
import { advertisedTools, createRequestHandler, handleToolCall, trustedSessionBinding } from '../src/mcp/hub-tools.mjs';
import { close, json } from './helpers.mjs';

const PROJECT = '/project/a';
const OTHER_PROJECT = '/project/b';
const SESSION = 'c48ac214-4fca-4a34-89d1-60fe8e9e420b';
const OTHER_SESSION = '11111111-2222-4333-8444-555555555555';
const NODE_ID = 'one';

function rootRunSpec(project = PROJECT, planId = 'plan-one') {
  return {
    project,
    planId,
    planDigest: 'a'.repeat(64),
    confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true,
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes: [{ id: NODE_ID, depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/one.mjs'] } }],
  };
}

function journalFile(root, runId) {
  return path.join(root, 'mcp-dag-cancel', `${runId}.json`);
}

async function fixture(t, { bindOwnership = true, sessionProject = PROJECT, sessionStatus = 'active' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-mcp-cancel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const run = store.createRun(rootRunSpec());
  if (bindOwnership) {
    store.updateRun(run.runId, {
      publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', sessionId: SESSION, project: PROJECT } },
    });
  }
  const archive = new SessionArchive(root);
  await archive.save({ id: SESSION, kind: 'scheduling', project: sessionProject, endStatus: sessionStatus, messages: [] });
  return { root, store, run };
}

// 可信上下文由宿主注入：deps.session（进程内）或宿主启动子进程时的 env。模型只给 runId。
function boundDeps(fixtureState, extra = {}) {
  return {
    config: { root: fixtureState.root },
    session: { subject: `scheduling:${SESSION}` },
    runStore: fixtureState.store,
    cancelInFlight: new Map(),
    ...extra,
  };
}

function recordingConsole(calls, result = { runId: 'x', publish: { cancelRequested: true } }) {
  return async (pathname, options) => { calls.push([pathname, options]); return result; };
}

test('dag_cancel cancels the owning session root DAG run through the fixed console endpoint and journals success', async t => {
  const f = await fixture(t);
  const calls = [];
  const out = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId, reason: '主人要求收口' }, {
    ...boundDeps(f),
    consoleCall: recordingConsole(calls),
  });
  assert.equal(out.ok, true);
  assert.equal(out.duplicate, false);
  assert.equal(out.sessionId, SESSION);
  assert.deepEqual(calls, [[`/api/dag-runs/${f.run.runId}/cancel`, { body: { reason: '主人要求收口' } }]]);
  const journal = JSON.parse(readFileSync(journalFile(f.root, f.run.runId), 'utf8'));
  assert.equal(journal.status, 'cancelled');
  assert.equal(journal.sessionId, SESSION);
});

test('dag_cancel keeps the console URL fixed: a real console only ever sees POST /api/dag-runs/<id>/cancel', async t => {
  const f = await fixture(t);
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, body });
      json(res, { runId: f.run.runId, publish: { cancelRequested: true } });
    });
  });
  t.after(() => close(server));
  const base = await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)).once('error', reject));
  const out = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, {
    ...boundDeps(f),
    consoleCall: (pathname, options) => consoleFetch(pathname, { ...options, base }),
  });
  assert.equal(out.ok, true);
  assert.deepEqual(seen.map(item => [item.method, item.url]), [['POST', `/api/dag-runs/${f.run.runId}/cancel`]]);
  assert.deepEqual(JSON.parse(seen[0].body), {});
});

test('dag_cancel accepts only the live same-project continuation of the frozen owner', async t => {
  const f = await fixture(t);
  const archive = new SessionArchive(f.root);
  await archive.save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'closed', messages: [] });
  await archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', continuedFrom: SESSION, messages: [] });
  const calls = [];
  const out = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, boundDeps(f, {
    session: `scheduling:${OTHER_SESSION}`, consoleCall: recordingConsole(calls),
  }));
  assert.equal(out.ok, true);
  assert.equal(out.sessionId, OTHER_SESSION);
  assert.equal(calls.length, 1);
});

test('dag_cancel rejects a continuation crossing another project even if its endpoint returns to the owner project', async t => {
  const f = await fixture(t);
  const archive = new SessionArchive(f.root);
  const middle = '33333333-3333-4333-8333-333333333333';
  await archive.save({ id: SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'closed', continuedTo: middle, messages: [] });
  await archive.save({ id: middle, kind: 'scheduling', project: OTHER_PROJECT, endStatus: 'closed', continuedTo: OTHER_SESSION, messages: [] });
  await archive.save({ id: OTHER_SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  await assert.rejects(handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, boundDeps(f, {
    session: `scheduling:${OTHER_SESSION}`, consoleCall: async () => assert.fail('must not cancel'),
  })), /not proven to belong/);
});

test('dag_cancel refuses another project, another session, a node run and unprovable ownership without touching the console', async t => {
  const crossProject = await fixture(t, { sessionProject: OTHER_PROJECT });
  const wrongOwner = await fixture(t);
  await new SessionArchive(wrongOwner.root).save({ id: OTHER_SESSION, kind: 'scheduling', project: PROJECT, endStatus: 'active', messages: [] });
  const nodeRun = await fixture(t);
  const child = nodeRun.store.createNodeRun(nodeRun.run.runId, { nodeId: NODE_ID, role: 'dev' });
  const unbound = await fixture(t, { bindOwnership: false });
  const closed = await fixture(t, { sessionStatus: 'closed' });

  const cases = [
    ['cross-project', crossProject, f => ({ ...boundDeps(f) }), /another project/],
    ['other active session in same project', wrongOwner, f => ({ ...boundDeps(f, { session: { subject: `scheduling:${OTHER_SESSION}` } }) }), /not proven to belong/],
    ['node run', nodeRun, f => ({ ...boundDeps(f) }), /not a DAG root run/, child.runId],
    ['unprovable ownership', unbound, f => ({ ...boundDeps(f) }), /not proven to belong/],
    ['inactive session', closed, f => ({ ...boundDeps(f) }), /no longer active/],
  ];
  for (const [label, state, depsOf, pattern, runId = state.run.runId] of cases) {
    const calls = [];
    await assert.rejects(
      () => handleToolCall(HUB_CANCEL_TOOL, { runId }, { ...depsOf(state), consoleCall: recordingConsole(calls) }),
      pattern,
      label,
    );
    assert.deepEqual(calls, [], `${label} must not reach the console`);
    const file = journalFile(state.root, runId);
    if (existsSync(file)) assert.notEqual(JSON.parse(readFileSync(file, 'utf8')).status, 'cancelled', `${label} must not journal success`);
  }
  // 节点 run 的 id 也不能被换成 root 端点：拒绝时不产生任何取消端点调用（上面 calls 已断言）。
  assert.notEqual(child.nodeId, ROOT_NODE);
});

test('dag_cancel rejects missing, malformed, unknown runIds and any model-supplied session/project/url override', async t => {
  const f = await fixture(t);
  const calls = [];
  const deps = { ...boundDeps(f), consoleCall: recordingConsole(calls) };
  for (const bad of [undefined, '', '../rules', 'a/b', 'run id', 'x'.repeat(129), { toString: () => '../escape' }]) {
    await assert.rejects(() => handleToolCall(HUB_CANCEL_TOOL, bad === undefined ? {} : { runId: bad }, deps), /invalid runId|只接受 runId/);
  }
  await assert.rejects(() => handleToolCall(HUB_CANCEL_TOOL, { runId: 'no-such-run' }, deps), /failed to read DAG run/);
  // 模型试图自带会话/项目/URL 覆盖：一律拒绝，绝不据此放行。
  for (const override of [{ sessionId: SESSION }, { project: OTHER_PROJECT }, { url: 'http://evil.example/cancel' }, { reason: 'r', runId: f.run.runId, subject: `scheduling:${OTHER_SESSION}` }]) {
    await assert.rejects(() => handleToolCall(HUB_CANCEL_TOOL, override, deps), /只接受 runId/);
  }
  assert.deepEqual(calls, []);

  // 宿主未注入可信绑定：工具根本不可见，直接调用也 fail closed。
  await assert.rejects(
    () => handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, { config: { root: f.root }, runStore: f.store, consoleCall: recordingConsole(calls) }),
    /缺少宿主注入的可信调度会话绑定/,
  );
  assert.deepEqual(calls, []);
});

test('dag_cancel is idempotent for repeats, including after a process restart, and reclaims a failed attempt', async t => {
  const f = await fixture(t);
  const calls = [];
  const consoleCall = recordingConsole(calls);
  const first = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, { ...boundDeps(f), consoleCall });
  assert.equal(first.duplicate, false);

  // 同进程重复取消：命中台账，不再打控制台。
  const again = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, { ...boundDeps(f), consoleCall });
  assert.deepEqual(again, { ok: true, runId: f.run.runId, sessionId: SESSION, duplicate: true, result: first.result });
  assert.equal(calls.length, 1);

  // 进程重启：全新 deps（新 in-flight map、台账从磁盘重读）仍幂等。
  const restarted = await handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, { ...boundDeps(f, { runStore: createRunStore({ directory: path.join(f.root, 'dag-runs') }) }), consoleCall });
  assert.equal(restarted.duplicate, true);
  assert.equal(calls.length, 1);

  // 失败不固化为已取消：首次超时 → 台账 failed + retryable；重启后重试成功并回收状态。
  const failing = await fixture(t);
  const attempts = [];
  const timeout = Object.assign(new Error('request timed out'), { name: 'TimeoutError', status: 504, permanent: false });
  const flaky = async pathname => { attempts.push(pathname); if (attempts.length === 1) throw timeout; return { runId: failing.run.runId }; };
  const baseDeps = { ...boundDeps(failing), consoleCall: flaky };
  await assert.rejects(() => handleToolCall(HUB_CANCEL_TOOL, { runId: failing.run.runId }, baseDeps), /timed out/);
  const failedJournal = JSON.parse(readFileSync(journalFile(failing.root, failing.run.runId), 'utf8'));
  assert.equal(failedJournal.status, 'failed');
  assert.equal(failedJournal.retryable, true);
  const retried = await handleToolCall(HUB_CANCEL_TOOL, { runId: failing.run.runId }, { ...boundDeps(failing, { runStore: createRunStore({ directory: path.join(failing.root, 'dag-runs') }) }), consoleCall: flaky });
  assert.equal(retried.ok, true);
  assert.equal(retried.duplicate, false);
  assert.equal(attempts.length, 2);
  assert.equal(JSON.parse(readFileSync(journalFile(failing.root, failing.run.runId), 'utf8')).status, 'cancelled');
});

test('dag_cancel never reports success on a non-2xx console response', async t => {
  const f = await fixture(t);
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => json(res, { error: 'run already finished' }, 409));
  });
  t.after(() => close(server));
  const base = await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)).once('error', reject));
  await assert.rejects(
    () => handleToolCall(HUB_CANCEL_TOOL, { runId: f.run.runId }, { ...boundDeps(f), consoleCall: (pathname, options) => consoleFetch(pathname, { ...options, base }) }),
    /run already finished|409/,
  );
  const journal = JSON.parse(readFileSync(journalFile(f.root, f.run.runId), 'utf8'));
  assert.equal(journal.status, 'failed');
  assert.equal(journal.retryable, false, '4xx is permanent and must not be retried blindly');
  assert.notEqual(journal.status, 'cancelled');
});

test('dag_cancel is only advertised when the host injected a trusted scheduling binding', () => {
  const base = advertisedTools({});
  assert.equal(base.some(tool => tool.name === HUB_CANCEL_TOOL), false);
  const fromEnv = advertisedTools({ env: { AGENT_AUTOLOOP_SCHEDULING_SESSION: `scheduling:${SESSION}` } });
  assert.deepEqual(fromEnv.map(tool => tool.name).filter(name => name === HUB_CANCEL_TOOL), [HUB_CANCEL_TOOL]);
  const spec = fromEnv.find(tool => tool.name === HUB_CANCEL_TOOL);
  assert.deepEqual(spec.inputSchema.required, ['runId']);
  assert.equal(spec.inputSchema.additionalProperties, false);
  assert.deepEqual(Object.keys(spec.inputSchema.properties).sort(), ['reason', 'runId']);
  // 畸形 env 绑定不广告（fail closed）。
  assert.equal(advertisedTools({ env: { AGENT_AUTOLOOP_SCHEDULING_SESSION: 'dag:unbound' } }).some(tool => tool.name === HUB_CANCEL_TOOL), false);
  assert.equal(trustedSessionBinding({ session: 'bad id/../x' }, {}), null);
  assert.equal(trustedSessionBinding({ session: { id: 'ok_id-1' } }, {}).sessionId, 'ok_id-1');
});

test('stdio tools/list surfaces dag_cancel only with a host-injected binding, and tools/call stays fail closed', async t => {
  const f = await fixture(t);
  const unbound = createRequestHandler({ config: { root: f.root }, env: {} });
  const listed = await unbound({ id: 1, method: 'tools/list' });
  assert.equal(listed.tools.some(tool => tool.name === HUB_CANCEL_TOOL), false);
  const unboundCall = await unbound({ id: 2, method: 'tools/call', params: { name: HUB_CANCEL_TOOL, arguments: { runId: f.run.runId } } });
  assert.equal(unboundCall.isError, true);
  assert.match(unboundCall.content[0].text, /缺少宿主注入的可信调度会话绑定/);

  const bound = createRequestHandler({ config: { root: f.root }, env: { AGENT_AUTOLOOP_SCHEDULING_SESSION: `scheduling:${SESSION}` } });
  const boundListed = await bound({ id: 3, method: 'tools/list' });
  assert.equal(boundListed.tools.some(tool => tool.name === HUB_CANCEL_TOOL), true);
});
