import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, ALLOW_ONCE, waitFor } from './fake-acp.mjs';
import { ConsoleWorkerRequests, resolveWorkerLaunch, runConsoleWorker, stripAcpCompressionFailureNoise, workerPluginSource } from '../src/console-acp-worker.mjs';
import { ALLOWED_ACTIONS, createRunStore, ROOT_NODE } from '../src/dag-run.mjs';

test('worker continues beyond 30 minutes until a completed result arrives', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  let polls = 0;
  const operations = [];
  const fetchFn = async url => {
    operations.push(new URL(url).pathname);
    let body;
    if (url.endsWith('/api/worker-sessions')) body = { id: 'worker-1' };
    else if (url.endsWith('/finish')) body = { text: 'completed' };
    else if (url.endsWith('/cancel')) body = {};
    else if (++polls === 1) { now = 31 * 60_000; body = [{ id: 'worker-1', status: 'running' }]; }
    else body = [{ id: 'worker-1', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: 'completed' }] }];
    return { ok: true, json: async () => body };
  };
  assert.equal(await runConsoleWorker({ access: 'edit', command: ['fixture'], cwd: '/fixture', prompt: 'task' }, {
    consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 0, emit: () => {},
  }), 'completed');
  assert.equal(polls, 2);
  assert.match(operations.at(-2), /^\/api\/worker-sessions\/[^/]+\/finish$/);
  assert.equal(operations.at(-1), operations.at(-2).replace('/finish', '/cancel'));
  assert.equal(operations.filter(operation => operation.endsWith('/cancel')).length, 1);
});

test('后台 worker 启动模型前冻结该轮计费方式', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'worker-billing-snapshot-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const run = path.join(root, 'worker', 'runs', '42-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  const command = ['/fixture/codebuddy', '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { name: 'Buddy', worker: 'w', use: 'hub-acp', access: 'edit', command } }, rules: [] }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { buddy: 'pay-as-you-go' } }));
  const manager = { start: async () => {
    assert.equal(JSON.parse(readFileSync(path.join(run, 'billing-snapshot.json'))).mode, 'pay-as-you-go');
    return { id: 'fixture' };
  } };
  const requests = new ConsoleWorkerRequests(manager, { contextFile });
  await requests.start({ root, rulesFile, projectRoots: [root] }, { requestId: randomUUID(), command, cwd: project, prompt: 'fixture' });
});

test('Hub 桥接分档 ACP 在启动前冻结原平台计费方式', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'worker-tier-billing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const run = path.join(root, 'worker', 'runs', '43-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  const command = ['hub-session', 'antigravity-tier-light'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {
    antigravity: { worker: 'w', use: 'acp', access: 'edit', command: [process.execPath, 'acp'] },
    'antigravity-tier-light': { worker: 'w', use: 'hub-acp', access: 'edit', command: [process.execPath, 'acp', '--model', 'fixture-model'], model: 'fixture-model' },
    'coord-acp-antigravity-tier-light': { worker: 'w', use: 'hub-acp', access: 'edit', command, model: 'fixture-model' },
  }, rules: [] }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { antigravity: 'pay-as-you-go' } }));
  const manager = { start: async () => {
    assert.deepEqual(JSON.parse(readFileSync(path.join(run, 'billing-snapshot.json'))), { platform: 'antigravity', mode: 'pay-as-you-go' });
    return { id: 'fixture' };
  } };
  await new ConsoleWorkerRequests(manager, { contextFile }).start({ root, rulesFile, projectRoots: [root] }, {
    requestId: randomUUID(), command, model: 'fixture-model', cwd: project, prompt: 'fixture',
  });
});

function request(server, body, { headers = {}, remoteAddress = '127.0.0.1', url = '/api/worker-sessions', method = 'POST' } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { url, method, headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-console-request': '1', ...headers }, socket: { remoteAddress } });
  return new Promise(resolve => {
    let status;
    server.emit('request', req, { writeHead(code) { status = code; }, end(text) { resolve({ status, body: JSON.parse(text) }); } });
  });
}

test('worker plugin roundtrip consumes the actual console transcript and closes the fake ACP process', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-roundtrip-'));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'actual ACP final reply' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  const fetchFn = async (url, options) => {
    const response = await request(server, options.body ? JSON.parse(options.body) : undefined, { url: new URL(url).pathname, method: options.method });
    return { ok: response.status < 400, json: async () => response.body };
  };
  try {
    assert.equal(await runConsoleWorker({ access: 'edit', command, cwd: root, prompt: 'fixture' }, { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {} }), 'actual ACP final reply');
    assert.equal(manager.list().length, 0);
  } finally { manager.dispose(); }
});

test('HTTP worker 传递执行上下文并在 ACP spawn 前冻结快照', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-http-billing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const run = path.join(root, 'worker', 'runs', '44-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  const command = ['/fixture/codebuddy', '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { worker: 'w', use: 'console-acp', access: 'edit', command } }, rules: [] }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { buddy: 'subscription' } }));
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'completed' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => {
    assert.deepEqual(JSON.parse(readFileSync(path.join(run, 'billing-snapshot.json'))), { platform: 'buddy', mode: 'subscription' });
    return fake.child;
  } });
  t.after(() => manager.dispose());
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  const fetchFn = async (url, options) => {
    const response = await request(server, options.body ? JSON.parse(options.body) : undefined, { url: new URL(url).pathname, method: options.method });
    return { ok: response.status < 400, json: async () => response.body };
  };
  assert.equal(await runConsoleWorker({ access: 'edit', command, cwd: root, prompt: 'fixture', contextFile }, {
    consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {},
  }), 'completed');
});

test('卡片退回调度的定时复查轮在续接档案缺失时仍按调度身份派发，不被工作区闸门拒掉（run-44522）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-card-timer-'));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const project = mkdtempSync(path.join(tmpdir(), 'console-worker-card-project-'));
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [{ name: '调度会话执行', cwd: project }] }));
  // 定时复查轮的资料只有 timer.due：没有 scheduling.message，也没有会话 UUID 的 subject。
  const runDir = path.join(root, 'worker', 'runs', '44522-2');
  mkdirSync(runDir, { recursive: true });
  const contextFile = path.join(runDir, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'timer.due', subject: 'scheduling:card-delegate:346' }] }));
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  const fetchFn = async (url, options) => {
    const response = await request(server, options.body ? JSON.parse(options.body) : undefined, { url: new URL(url).pathname, method: options.method });
    return { ok: response.status < 400, json: async () => response.body };
  };
  try {
    // 没有续接（上层改开新会话后就是这样）：按调度身份在规则 cwd 跑起来，不再撞工作区闸门。
    assert.equal(await runConsoleWorker({ access: 'edit', command, cwd: project, prompt: 'fixture', contextFile }, {
      consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {},
    }), '完成');
    assert.equal(manager.list().length, 0);
    // 续接 id 没有完成档案（首轮超时，run-44522 第 2、3 轮实况）：必须报「确定续不上」，
    // 上层 worker 才会改开新会话；不能再被 cwd 闸门先拦下，那条错误只会在同一死会话上反复重试。
    const output = [];
    await assert.rejects(runConsoleWorker({ access: 'edit', command, cwd: project, prompt: 'fixture', contextFile, resume: randomUUID() }, {
      consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: value => output.push(value),
    }), /requires a completed matching worker request/);
    assert.ok(!output.some(value => value.started === true), '确定续不上时不得报 started');
  } finally { manager.dispose(); }
});

test('调度 worker 接受由现有规则明确登记的项目，即使不在项目根目录下', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-rules-'));
  const project = mkdtempSync(path.join(tmpdir(), 'console-worker-registered-'));
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [{ name: '项目规则', cwd: project }] }));
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  try {
    const ordinary = await request(server, { requestId: randomUUID(), command, cwd: project, prompt: '检查' });
    assert.equal(ordinary.status, 400);
    const response = await request(server, { requestId: randomUUID(), command, cwd: project, prompt: '检查', scheduling: true });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    await manager.close(response.body.id);
  } finally { manager.dispose(); }
});

for (const ending of ['end_turn', 'cancelled', 'error']) {
  test(`console worker reports ${ending} and closes its session; never treats a partial response as success`, async () => {
    const calls = []; const output = [];
    const fetchFn = async (url, options) => {
      calls.push({ url, options });
      let body;
      if (url.endsWith('/api/worker-sessions')) body = { id: 'worker-1' };
      else if (url.endsWith('/finish')) body = { text: 'fixture answer' };
      else if (url.endsWith('/cancel')) body = {};
      else body = [{ id: 'worker-1', status: ending === 'error' ? 'error' : 'idle', stopReason: ending,
        error: ending === 'error' ? 'agent failed' : null, messages: [{ role: 'agent', text: 'fixture answer' }] }];
      return { ok: true, json: async () => body };
    };
    const run = runConsoleWorker({ access: 'edit', command: ['/fixture/codebuddy', '--acp'], cwd: '/fixture/project', prompt: 'fixture' }, {
      consoleUrl: 'http://127.0.0.1:50761', fetchFn, emit: entry => output.push(entry), pollMs: 0,
    });
    if (ending === 'end_turn') {
      assert.equal(await run, 'fixture answer');
      assert.equal(output.at(-1).finished, true);
    } else {
      await assert.rejects(run, ending === 'error' ? /agent failed/ : /completed text/);
      assert.equal(output.some(entry => entry.finished), false);
    }
    const requestId = JSON.parse(calls[0].options.body).requestId;
    assert.equal(calls.at(-1).url, `http://127.0.0.1:50761/api/worker-sessions/${requestId}/cancel`);
    assert.equal(calls[0].options.headers['x-console-request'], '1');
  });
}

test('Hub worker runs through console mode verification and permission callbacks, including owner approval', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-'));
  const project = path.join(root, 'project'); mkdirSync(project, { recursive: true }); execFileSync('git', ['init', project], { stdio: 'ignore' });
  const command = [process.execPath, '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', worker: 'local', command, model: 'metadata-model' } }, rules: [] }));
  const calls = [
    { kind: 'edit', locations: [{ path: path.join(project, 'file.mjs') }] },
    { kind: 'execute', rawInput: { command: 'npm test', cwd: project } },
    { kind: 'execute', rawInput: { command: 'git push --force origin main', cwd: project } },
    { kind: 'execute', rawInput: { command: 'git push origin main', cwd: project } },
    { kind: 'edit', locations: [{ path: path.join(root, 'outside') }] },
  ];
  const fake = fakeAcp({ permissions: calls.map((call, i) => ({ toolCall: { toolCallId: `t${i}`, ...call }, options: ALLOW_ONCE })) });
  let spawned;
  const manager = new SchedulingSessionManager({ cwd: project, archiveRoot: root, hubScheduling: false, spawnFn: (program, args) => { spawned = [program, args]; return fake.child; } });
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1', ownerKey: 'fixture' }, manager);
  const post = body => request(server, body);
  try {
    const response = await post({ requestId: randomUUID(), command, model: 'metadata-model', cwd: project, prompt: 'fixture development task' });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const started = response.body;
    assert.deepEqual(spawned, [process.execPath, ['--acp', '--permission-mode', 'default', '--model', 'metadata-model']]);
    await waitFor(() => manager.list()[0]?.pendingPermissions?.length === 2);
    assert.deepEqual(fake.outcomes['perm-0'], { outcome: 'selected', optionId: 'allow' });
    assert.deepEqual(fake.outcomes['perm-1'], { outcome: 'selected', optionId: 'allow' });
    assert.deepEqual(fake.outcomes['perm-2'], { outcome: 'selected', optionId: 'deny' });
    for (const pending of manager.list()[0].pendingPermissions) manager.answerPermission(started.id, pending.id, pending.toolKind === 'edit' ? 'reject' : 'allow');
    await waitFor(() => fake.outcomes['perm-4']);
    assert.deepEqual(fake.outcomes['perm-3'], { outcome: 'selected', optionId: 'allow' });
    assert.deepEqual(fake.outcomes['perm-4'], { outcome: 'selected', optionId: 'deny' });
    assert.deepEqual(fake.requests.filter(r => r.method === 'session/set_mode').map(r => r.params.modeId), ['default']);
    assert.equal(fake.requests.find(r => r.params?.configId === 'mode').params.value, 'default');
    await manager.close(started.id);
    for (const patch of [{ command: ['/bin/unknown'] }, { model: 'unregistered' }, { cwd: root }, { cwd: '/outside' }, { resume: 'old-session' }]) {
      const rejected = await post({ requestId: randomUUID(), command, model: 'metadata-model', cwd: project, prompt: 'fixture', ...patch });
      assert.equal(rejected.status, 400, JSON.stringify(patch));
    }
    for (const guard of [{ headers: { origin: 'https://foreign.example' } }, { headers: { 'x-console-request': '' } }, { headers: { 'x-forwarded-for': '127.0.0.1' } }, { remoteAddress: '192.0.2.1' }]) {
      assert.equal((await request(server, { command, model: 'metadata-model', cwd: project, prompt: 'fixture' }, guard)).status, 403);
    }
  } finally { manager.dispose(); }
});

test('worker mode readback mismatch fails before any prompt reaches ACP', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-mode-'));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const fake = fakeAcp({ modeMismatch: true });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  try {
    await assert.rejects(manager.start({ kind: 'normal', project: root, prompt: 'fixture', workerLaunch: { use: 'acp', command: ['/fixture/codebuddy', '--acp'], label: 'fixture' } }), /default/);
    assert.equal(fake.requests.some(item => item.method === 'session/prompt'), false);
  } finally { manager.dispose(); }
});

function workerFixture(options = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-lifecycle-'));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
  const fakes = [];
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false,
    spawnFn: () => { const fake = fakeAcp(typeof options === 'function' ? options(fakes.length) : options); fakes.push(fake); return fake.child; } });
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  const fetchFn = async (url, init) => {
    const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
    return { ok: response.status < 400, json: async () => response.body };
  };
  return { root, command, manager, server, fakes, fetchFn, turn: { access: 'edit', command, cwd: root, prompt: 'business task' },
    client: { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {} } };
}

test('DAG worker keeps the registered project identity but starts in its claimed slot worktree', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-dag-cwd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const mirror = path.join(root, 'mirror');
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const parent = store.createRun({ project, mirrorPath: mirror, planId: 'fixture', planDigest: 'fixture', nodeId: ROOT_NODE, role: 'dev',
    nodes: [], confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true });
  const node = store.claim(store.createNodeRun(parent.runId, { nodeId: 'a', role: 'dev' }).runId, { slot: 1 });
  const worktree = path.join(mirror, '.worktrees', 'dag-' + parent.runId + '-slot-1');
  mkdirSync(path.join(worktree, '.git'), { recursive: true });
  const contextFile = path.join(root, 'worker', 'runs', 'fixture-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  const dagContext = { project, rootRunId: parent.runId, runId: node.runId, nodeId: 'a', role: 'dev', generation: node.generation,
    attempt: node.attempt, slot: 1, worktree, expectedAdvanceId: node.expectedAdvanceId };
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'dag.fixture.dev', detail: JSON.stringify(dagContext) }] }));

  let start;
  const result = await runConsoleWorker({ access: 'edit', command: ['/fixture/codebuddy', '--acp'], cwd: project, prompt: 'fixture', contextFile }, {
    requestFn: async (endpoint, body) => {
      assert.equal(endpoint, '/api/worker-sessions');
      start = body;
      return { completedText: 'completed' };
    },
    emit: () => {},
  });

  assert.equal(result, 'completed');
  assert.equal(start.cwd, worktree);
  assert.equal(start.dagContext.project, project);
  assert.equal(start.dagContext.worktree, worktree);
});

for (const cleanup of ['ok', 'http-error', 'lost-response', 'rejection', 'body-timeout']) {
  test(`confirmed reply and asks survive cleanup ${cleanup} through the plugin`, async () => {
    const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fixedReply } }] });
    const output = [];
    try {
      const text = await runConsoleWorker(f.turn, { ...f.client, requestTimeoutMs: 40, emit: value => output.push(value), fetchFn: async (url, init) => {
        const response = await f.fetchFn(url, init);
        if (!url.endsWith('/cancel') || cleanup === 'ok') return response;
        if (cleanup === 'http-error') return { ok: false, status: 502, json: async () => ({ error: 'fixture cleanup rejected' }) };
        if (cleanup === 'body-timeout') return { ok: true, json: () => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })) };
        throw new Error(`fixture cleanup ${cleanup}`);
      } });
      assert.equal(text, fixedReply);
      const plugin = (await import(`data:text/javascript;base64,${Buffer.from(workerPluginSource({ node: process.execPath, script: 'fixture', consoleUrl: f.client.consoleUrl })).toString('base64')}`)).default;
      const result = plugin.read(output.map(value => JSON.stringify(value)).join('\n'), 0, '');
      assert.equal(result.text, fixedReply);
      assert.equal(JSON.parse(result.text.split('```agent-autoloop\n')[1].split('\n```')[0]).ask[0].key, 'quota');
      assert.equal(result.error, undefined);
      if (cleanup === 'ok') assert.equal(result.cleanupWarning, undefined);
      else assert.match(result.cleanupWarning, /cleanup|timeout/i);
      assert.equal(f.manager.list().length, 0, 'server teardown completes even when its HTTP response is lost');
    } finally { f.manager.dispose(); }
  });
}

for (const completed of [true, false]) for (const cleanup of ['http-error', 'lost-response', 'rejection']) {
  test(`worker script/plugin preserve ${completed ? 'completed asks' : 'pre-completion failure'} after cleanup ${cleanup}`, async () => {
    const script = fileURLToPath(new URL('../scripts/console-acp-worker.mjs', import.meta.url));
    const source = `
      process.argv = [process.execPath, ${JSON.stringify(script)}, 'http://127.0.0.1:50761', JSON.stringify({ access: 'edit', command: ['fixture'], cwd: '/fixture', prompt: 'fixture' })];
      globalThis.fetch = async url => {
        if (url.endsWith('/cancel')) {
          if (${JSON.stringify(cleanup)} === 'http-error') return { ok: false, status: 502, json: async () => ({ error: 'fixture cleanup rejected' }) };
          throw new Error('fixture cleanup ${cleanup}');
        }
        const value = url.endsWith('/api/worker-sessions') ? { id: 'fixture' }
          : url.endsWith('/finish') ? { text: ${JSON.stringify(fixedReply)} }
          : [{ id: 'fixture', status: ${completed ? "'idle'" : "'error'"}, error: 'fixture business failed', stopReason: 'end_turn', messages: [{ role: 'agent', text: ${JSON.stringify(fixedReply)} }] }];
        return { ok: true, json: async () => value };
      };
      await import(${JSON.stringify(pathToFileURL(script).href)});
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', source], { cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
    const plugin = (await import(`data:text/javascript;base64,${Buffer.from(workerPluginSource({ node: process.execPath, script, consoleUrl: 'http://127.0.0.1:50761' })).toString('base64')}`)).default;
    const result = plugin.read(stdout, code, stderr);
    if (completed) {
      assert.equal(code, 0, stdout);
      assert.equal(result.text, fixedReply);
      assert.equal(result.error, undefined);
      assert.match(result.cleanupWarning, /fixture cleanup/);
    } else {
      assert.equal(code, 1);
      assert.match(result.error, /fixture business failed/);
      assert.equal(result.text, undefined);
      assert.match(stdout, /cleanupWarning/);
    }
  });
}

const processAlive = pid => {
  try { process.kill(pid, 0); } catch { return false; }
  try {
    return !/^Z/.test(execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim());
  } catch { return true; }
};

for (const [ending, ignored] of [['stop', 'both'], ['success', 'both'], ['success', 'close'], ['success', 'none']]) {
  test(`worker ${ending} cleans owned processes when ACP ignores ${ignored}, preserves evidence, and frees the workspace`, { skip: process.platform === 'win32' }, async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'worker-owned-teardown-'));
    execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
    const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
    const children = []; const journals = [];
    const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, maxSessions: 1,
      spawnFn: (_program, _args, options) => {
        const journal = path.join(root, `child-${children.length}.jsonl`);
        journals.push(journal);
        const child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/worker-acp-teardown.mjs', import.meta.url)), children.length ? 'success' : ending, ignored, journal], options);
        children.push(child);
        return child;
      } });
    const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
    const fetchFn = async (url, init) => {
      const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
      return { ok: response.status < 400, json: async () => response.body };
    };
    const controller = new AbortController();
    const turn = { access: 'edit', command, cwd: root, prompt: 'fixture teardown task' };
    const output = [];
    const client = { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, requestTimeoutMs: 5000, emit: value => output.push(value) };
    const journalEntries = i => readFileSync(journals[i], 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const bounded = async promise => {
      let timer;
      try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('worker cleanup did not settle')), 4500); })]); }
      finally { clearTimeout(timer); }
    };
    try {
      const run = runConsoleWorker(turn, { ...client, signal: controller.signal });
      const checked = ending === 'success' ? assert.doesNotReject(bounded(run).then(text => assert.equal(text, 'completed fixture task')))
        : assert.rejects(bounded(run), /fixture stop/);
      await waitFor(() => children.length && manager.list()[0]?.sessionId);
      const id = manager.list()[0].id;
      const connection = manager.sessions.get(id).connection;
      if (ending === 'stop') {
        await waitFor(() => manager.list()[0]?.pendingPermissions?.length === 1);
        controller.abort(new Error('fixture stop'));
      }
      await waitFor(() => journalEntries(0).some(entry => entry.signal === 'SIGTERM'), 3500);
      const overlap = await request(server, { requestId: randomUUID(), command, cwd: root, prompt: 'overlapping task' });
      assert.equal(overlap.status, 409, 'workspace stays reserved until process termination finishes');
      await checked;
      if (ignored !== 'none') assert.ok(output.some(entry => /session\/(cancel|close).*timed out/.test(entry.cleanupWarning)), 'unresponsive ACP shutdown must leave a cleanup warning');
      await bounded(connection.closed);
      assert.ok(children[0].exitCode !== null || children[0].signalCode !== null, 'owned child exit must be observed before cleanup returns');
      const entries = journalEntries(0);
      await waitFor(() => !processAlive(entries[0].descendant));
      assert.equal(processAlive(entries[0].child), false);
      assert.ok(entries.some(entry => entry.method === 'session/cancel'));
      assert.ok(entries.some(entry => entry.method === 'session/close'));
      if (ending === 'stop') assert.deepEqual(entries.find(entry => entry.id === 'permission' && entry.result)?.result.outcome, { outcome: 'cancelled' });
      assert.equal(manager.list().length, 0, 'no closing session may occupy the only slot');
      const archive = await manager.archive.read(id);
      assert.equal(archive.endStatus, 'closed');
      assert.ok(archive.closedAt);
      if (ending === 'success') assert.equal(archive.messages.at(-1).text, 'completed fixture task');
      const auditFile = path.join(root, 'permission-audit.jsonl');
      assert.ok(existsSync(auditFile));
      const audit = readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      assert.ok(audit.some(entry => entry.session === id && entry.toolCallId === 'owned-tool'));
      assert.equal(await bounded(runConsoleWorker(turn, client)), 'completed fixture task');
      assert.equal(manager.list().length, 0);
      assert.ok(children[1].exitCode !== null || children[1].signalCode !== null);
      await waitFor(() => !processAlive(journalEntries(1)[0].descendant));
    } finally {
      manager.dispose();
      for (let i = 0; i < children.length; i++) {
        const pids = [children[i].pid];
        try { pids.push(journalEntries(i)[0].descendant); } catch {}
        for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch {} }
      }
    }
  });
}

test('lost startup response closes the real ACP session by client identity', async () => {
  const f = workerFixture();
  const calls = [];
  try {
    await assert.rejects(runConsoleWorker(f.turn, { ...f.client, fetchFn: async (url, init) => {
      calls.push({ url, init });
      const response = await f.fetchFn(url, init);
      if (url.endsWith('/api/worker-sessions')) throw new Error('startup response lost');
      return response;
    } }), /startup response lost/);
    assert.equal(f.manager.list().length, 0, 'lost response must not orphan the running business');
    assert.ok(JSON.parse(calls[0].init.body).requestId);
    assert.equal(f.fakes.length, 1);
  } finally { f.manager.dispose(); }
});

for (const stop of ['abort', 'timeout']) test(`startup ${stop} during ACP initialize prevents a late business prompt`, async () => {
  const f = workerFixture({ initializeDelayMs: 100 });
  const controller = new AbortController();
  try {
    const run = runConsoleWorker(f.turn, { ...f.client, signal: controller.signal, requestTimeoutMs: stop === 'timeout' ? 30 : 15000, fetchFn: (url, init) => {
      const response = f.fetchFn(url, init);
      if (!url.endsWith('/api/worker-sessions')) return response;
      return Promise.race([response, new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))]);
    } });
    await waitFor(() => f.fakes[0]?.requests.some(item => item.method === 'initialize'));
    if (stop === 'abort') controller.abort(new Error('startup cancelled'));
    await assert.rejects(run, stop === 'abort' ? /startup cancelled/ : /timeout/i);
    await new Promise(resolve => setTimeout(resolve, 120));
    assert.equal(f.manager.list().length, 0);
    assert.equal(f.fakes[0].requests.some(item => item.method === 'session/prompt'), false);
  } finally { f.manager.dispose(); }
});

test('#1544 session create gets its own wider createTimeoutMs while other requests keep requestTimeoutMs', async () => {
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fixedReply } }] });
  const output = [];
  try {
    const text = await runConsoleWorker(f.turn, { ...f.client, requestTimeoutMs: 40, createTimeoutMs: 5000, emit: value => output.push(value), fetchFn: async (url, init) => {
      // 建会话比普通请求的 40ms 慢得多，但在 createTimeoutMs 内：旧实现会在 40ms 处 abort 成 timeout
      if (url.endsWith('/api/worker-sessions')) await new Promise(resolve => setTimeout(resolve, 160));
      return f.fetchFn(url, init);
    } });
    assert.equal(text, fixedReply);
  } finally { f.manager.dispose(); }
});

test('#1544 background hub worker widens session-create timeout by default with env override', async () => {
  const { DEFAULT_WORKER_CREATE_TIMEOUT_MS, workerCreateTimeoutMs } = await import('../src/hub-acp-worker.mjs');
  assert.equal(DEFAULT_WORKER_CREATE_TIMEOUT_MS, 420_000);
  assert.equal(workerCreateTimeoutMs({}), 420_000);
  assert.equal(workerCreateTimeoutMs({ AUTOLOOP_WORKER_CREATE_TIMEOUT_MS: '180000' }), 180_000);
  assert.equal(workerCreateTimeoutMs({ AUTOLOOP_WORKER_CREATE_TIMEOUT_MS: 'not-a-number' }), 420_000);
  assert.equal(workerCreateTimeoutMs({ AUTOLOOP_WORKER_CREATE_TIMEOUT_MS: '-5' }), 420_000);
});

test('a repair that still has invalid JSON is returned intact for Hub validation', async () => {
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: brokenReply } }] });
  const output = [];
  try {
    await runConsoleWorker(f.turn, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    assert.equal(await runConsoleWorker({ ...f.turn, resume: session, prompt: repairPrompt('不是合法的 JSON') }, f.client), brokenReply);
    assert.equal(f.manager.list().length, 0);
  } finally { f.manager.dispose(); }
});

test('#1622 压缩失败回执从助手正文中剥离；仅含压缩失败时不静默清空', () => {
  const noise = '❌ [ACP] Compression FAILED: no valid ranges parsed (kind=content-not-array, dropped=1). Rejected entries: entry 0.';
  const body = '待你处理：需要主人在控制台确认凭据后继续。';
  // 1) 开头被污染：剥离后取真实正文
  assert.equal(stripAcpCompressionFailureNoise(`${noise}\n${body}`), body);
  assert.equal(stripAcpCompressionFailureNoise(`${noise}\n${noise}\n${body}`), body);
  // 2) 无污染原样返回
  assert.equal(stripAcpCompressionFailureNoise(body), body);
  // 3) 中间出现也剥离该行
  assert.equal(stripAcpCompressionFailureNoise(`第一行\n${noise}\n第三行`), '第一行\n第三行');
  // 4) 确认 marker 不误伤
  assert.equal(stripAcpCompressionFailureNoise(`📦 [ACP] Compressed m00001–m00010 Auth\n${body}`), `📦 [ACP] Compressed m00001–m00010 Auth\n${body}`);
  // 5) 仅含压缩失败无正文：不静默清空，保留原文
  assert.equal(stripAcpCompressionFailureNoise(noise), noise);
  assert.equal(stripAcpCompressionFailureNoise(`${noise}\n`), `${noise}\n`);
  // 6) refused/no-op 变体与 [Compressed 失败前缀同样剥离
  assert.equal(stripAcpCompressionFailureNoise(`❌ [ACP] Compression refused: quota\n${body}`), body);
  assert.equal(stripAcpCompressionFailureNoise(`❌ [ACP] Compression no-op\n${body}`), body);
  assert.equal(stripAcpCompressionFailureNoise(`[Compressed] entry 0 rejected\n${body}`), body);
  // 7) 回执块不受影响
  const receipt = `${noise}\n结论：交付完成\n\`\`\`agent-autoloop\n{"events":[]}\n\`\`\``;
  assert.equal(stripAcpCompressionFailureNoise(receipt), `结论：交付完成\n\`\`\`agent-autoloop\n{"events":[]}\n\`\`\``);
});

test('#1622 复审 P2-3：finish 端到端净化 archive.reply 与 2000 字截断前的 recentRounds', async t => {
  // 1980 字压缩失败前缀 + 真实业务结论：旧实现先 slice(0, 2000) 把真实结论挤丢，且 archive.reply 未净化。
  const longNoise = `❌ [ACP] Compression FAILED: ${'x'.repeat(1960)}`;
  const realConclusion = '真实结论：已完成全量核验并交付 PR #1654。';
  const userPrompt = '排查日志里的 [Compressed] entry 0 rejected 问题';
  const f = workerFixture({
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `${longNoise}\n${realConclusion}` } }],
  });
  t.after(() => { f.manager.dispose(); rmSync(f.root, { recursive: true, force: true }); });
  const output = [];
  const reply = await runConsoleWorker(
    { ...f.turn, prompt: userPrompt },
    { ...f.client, emit: value => output.push(value) },
  );
  assert.equal(reply, realConclusion);
  const requestId = output.at(-1).session;
  const archive = JSON.parse(readFileSync(path.join(f.root, 'console-worker-continuations', `${requestId}.json`), 'utf8'));
  assert.equal(archive.reply, realConclusion, 'archive.reply 应已剥离压缩报错噪声');
  assert.doesNotMatch(archive.reply, /Compression FAILED/);
  const agentRound = archive.recentRounds.find(item => item.role === 'agent');
  const userRound = archive.recentRounds.find(item => item.role === 'user');
  assert.equal(agentRound?.text, realConclusion, 'recentRounds 应在 2000 字截断前净化，避免超长报错前缀挤丢真实结论');
  assert.equal(userRound?.text, userPrompt, 'user 原始提问不被误删');
});

test('#1621 复审 P1：session/load 返回 -32603+data.details(no rollout found) 端到端命中不可续接分支并写入 resumeInvalidated:true', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-no-rollout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
  const contextFile = path.join(root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project: root, text: '首轮' }) }] }));

  let spawnCount = 0;
  const makeNoRolloutLoadChild = () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let buffer = '';
    const child = { stdin, stdout, stderr, pid: 5254, kill() { stdout.end(); } };
    stdin.on('data', chunk => {
      buffer += chunk.toString();
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const raw = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!raw) continue;
        const msg = JSON.parse(raw);
        if (msg.method === 'initialize') {
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { agentInfo: { name: 'fake-codex' }, agentCapabilities: { loadSession: true } } })}\n`);
        } else if (msg.method === 'session/load') {
          stdout.write(`${JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: 'Internal error', data: { details: 'no rollout found for thread-x' } },
          })}\n`);
        }
      }
    });
    return child;
  };

  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: false,
    spawnFn: () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return fakeAcp({
          loadSession: true,
          updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '首轮完成' } }],
        }).child;
      }
      return makeNoRolloutLoadChild();
    },
  });
  t.after(() => manager.dispose());
  const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1' }, manager);
  const fetchFn = async (url, init) => {
    const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
    return { ok: response.status < 400, json: async () => response.body };
  };
  const client = { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {} };

  const output = [];
  await runConsoleWorker({ access: 'edit', command, cwd: root, prompt: '首轮任务', contextFile }, { ...client, emit: v => output.push(v) });
  const priorSession = output.at(-1).session;

  // 第二轮续跑遇到 -32603 + data.details(no rollout found)：必须命中不可续接分支，不空转重试
  await assert.rejects(
    () => runConsoleWorker({ access: 'edit', command, cwd: root, prompt: '继续', contextFile, resume: priorSession }, client),
    error => {
      assert.match(error.message, /resume or receipt repair requires a completed matching worker request/);
      assert.match(error.message, /no rollout found for thread-x/);
      return true;
    },
  );
  const contArchive = JSON.parse(readFileSync(path.join(root, 'console-worker-continuations', `${priorSession}.json`), 'utf8'));
  assert.equal(contArchive.resumeInvalidated, true, '命中不可续接分支后必须标记 resumeInvalidated: true');
  assert.match(contArchive.recoveryFailure?.reason || '', /no rollout found for thread-x/);

  // 再次用同一失效档案续跑应直接拒掉，不再 spawn 新 ACP 进程
  await assert.rejects(
    () => runConsoleWorker({ access: 'edit', command, cwd: root, prompt: '再次继续', contextFile, resume: priorSession }, client),
    /resume or receipt repair requires a completed matching worker request/,
  );
  assert.equal(spawnCount, 2, '已标记 resumeInvalidated 后不得再次 spawn ACP 进程');
});

test('调度轮次通过 WorkBuddy 桥接续接原会话', async () => {
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const contextFile = path.join(f.root, 'context.json');
  const project = path.join(f.root, 'target');
  mkdirSync(project); execFileSync('git', ['init', project], { stdio: 'ignore' });
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project, text: '检查' }) }] }));
  const output = [];
  try {
    await runConsoleWorker({ ...f.turn, contextFile }, { ...f.client, emit: value => output.push(value) });
    assert.equal(f.fakes[0].requests.find(item => item.method === 'session/new').params.cwd, realpathSync(project));
    const session = output.at(-1).session;
    await runConsoleWorker({ ...f.turn, contextFile, resume: session, prompt: '继续' }, f.client);
    assert.ok(f.fakes[1].requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'));
    assert.ok(!f.fakes[1].requests.some(item => item.method === 'session/new'));
  } finally { f.manager.dispose(); }
});

for (const restart of [false, true]) {
  test(`调度桥接改名后仅在实际执行器不变时续接（重启：${restart}）`, async () => {
    const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
    const rulesFile = path.join(f.root, 'rules.json');
    const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
    rules.agents.buddy.command = [process.execPath, '--acp'];
    rules.agents.buddy.model = 'fixture-model';
    rules.agents.bridge = { use: 'console-acp', access: 'edit', command: ['console-session', 'buddy'], model: 'fixture-model' };
    writeFileSync(rulesFile, JSON.stringify(rules));
    const contextFile = path.join(f.root, 'context.json');
    writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project: f.root }) }] }));
    const output = [];
    let next;
    try {
      await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile }, { ...f.client, emit: value => output.push(value) });
      const session = output.at(-1).session;
      rules.agents.bridge = { use: 'hub-acp', access: 'edit', command: ['hub-session', 'buddy'], model: 'fixture-model' };
      rules.agents.buddy.use = 'hub-acp';
      writeFileSync(rulesFile, JSON.stringify(rules));
      let fetchFn = f.fetchFn;
      if (restart) {
        f.manager.dispose();
        next = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root, hubScheduling: false,
          spawnFn: () => { const fake = fakeAcp({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] }); f.fakes.push(fake); return fake.child; } });
        const server = createConsoleServer({ root: f.root, rulesFile, projectRoots: [f.root], hubUrl: 'http://127.0.0.1:1' }, next);
        fetchFn = async (url, init) => {
          const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
          return { ok: response.status < 400, json: async () => response.body };
        };
      }
      const turn = { ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile, resume: session, prompt: '继续' };
      rules.agents.buddy.command = [process.execPath, '--acp', '--changed'];
      writeFileSync(rulesFile, JSON.stringify(rules));
      await assert.rejects(runConsoleWorker(turn, { ...f.client, fetchFn }), /requires a completed matching worker request/);
      rules.agents.buddy.command = [process.execPath, '--acp'];
      writeFileSync(rulesFile, JSON.stringify(rules));
      await runConsoleWorker(turn, { ...f.client, fetchFn });
      assert.ok(f.fakes.at(-1).requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'));
    } finally { next?.dispose(); f.manager.dispose(); }
  });
}

test('续接档案的工作区已被回收时判为「续不上」，不在已删除目录上重派（run-39241）', async t => {
  // 2026-12-11：DAG 收尾清空 mirror 槽位 worktree 后，续接档案仍指向它；定时复查轮 resume 时把已删除
  // 路径当 cwd 交给启动校验，三次重试全撞同一句错误，被 Hub 当成临时失败反复重试。
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-gone-cwd-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const command = [process.execPath, '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { name: 'Buddy', worker: 'w', use: 'hub-acp', access: 'edit', command } }, rules: [] }));
  const resume = randomUUID();
  const gone = path.join(root, 'dag-mirrors', 'slot-gone');
  mkdirSync(path.join(root, 'console-worker-continuations'), { recursive: true, mode: 0o700 });
  writeFileSync(path.join(root, 'console-worker-continuations', `${resume}.json`), JSON.stringify({
    binding: JSON.stringify([gone, command, null]), scheduling: false, parentSession: null,
    session: { sessionId: 'fake-session' }, reply: '上一轮答复', resumeBinding: null,
  }));
  let started = 0;
  const manager = { start: async () => { started += 1; return { id: 'fixture', sessionId: 'fake-session' }; } };
  const requests = new ConsoleWorkerRequests(manager);
  assert.throws(() => requests.start({ root, rulesFile, projectRoots: [root] },
    { requestId: randomUUID(), command, cwd: root, prompt: '继续', resume }), /requires a completed matching worker request/);
  assert.equal(started, 0, '不得在已删除的工作区上启动任何一轮');
});

for (const status of ['waiting', 'terminal', 'superseded']) {
  test(`DAG 卡片答复续接在 ${status} 时零启动、零槽位探查`, async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'console-worker-dag-card-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = createRunStore({ directory: path.join(root, 'dag-runs') });
    const dag = store.createRun({ project: root, planId: 'fixture', planDigest: 'fixture', nodeId: ROOT_NODE, role: 'dev',
      nodes: [], confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true });
    const run = store.claim(store.createNodeRun(dag.runId, { nodeId: 'a', role: 'dev' }).runId, { slot: 1 });
    if (status === 'waiting') store.updateRun(dag.runId, { publish: { nodes: { a: { state: 'waiting', waiting: { runId: run.runId } } } } });
    if (status === 'terminal') store.advance(run.runId, { ...run, advanceId: run.expectedAdvanceId, outcome: 'done' });
    if (status === 'superseded') store.createAttempt(run.runId, { reason: 'retry' });
    const slot = path.join(root, '.worktrees', `dag-${dag.runId}-slot-1`);
    mkdirSync(path.join(slot, '.git'), { recursive: true });
    const command = ['/fixture/codebuddy', '--acp'];
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } } }));
    const resume = randomUUID();
    const continuations = path.join(root, 'console-worker-continuations');
    mkdirSync(continuations);
    writeFileSync(path.join(continuations, `${resume}.json`), JSON.stringify({
      binding: JSON.stringify([slot, command, null, run.runId, run.expectedAdvanceId]), scheduling: false,
      session: { sessionId: 'old-session' }, reply: '等答复', resumeBinding: { cwd: slot, command, model: null },
    }));
    const contextFile = path.join(root, 'context.json');
    writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'card.answered' }] }));
    const probes = [];
    const inspect = fn => (file, ...args) => {
      if (typeof file === 'string' && (file === slot || file.startsWith(slot + path.sep))) probes.push(file);
      return fn(file, ...args);
    };
    const exists = t.mock.method(fs, 'existsSync', inspect(fs.existsSync));
    const realpath = t.mock.method(fs.realpathSync, 'native', inspect(fs.realpathSync.native));
    syncBuiltinESMExports();
    t.after(() => { exists.mock.restore(); realpath.mock.restore(); syncBuiltinESMExports(); });
    let starts = 0;
    const manager = { start: async () => { starts += 1; throw new Error('ACP must not start'); }, list: () => [] };
    const requests = new ConsoleWorkerRequests(manager);
    const calls = [];
    const output = [];
    const reply = await runConsoleWorker({ access: 'edit', command, cwd: slot, prompt: '主人已答复', resume, contextFile }, {
      requestFn: async (endpoint, body) => {
        calls.push(endpoint);
        if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
        if (endpoint.endsWith('/cancel')) return requests.cancel(body.requestId || endpoint.split('/')[3]);
        throw new Error(`unexpected endpoint ${endpoint}`);
      }, emit: event => output.push(event),
    });
    assert.match(reply, /DAG 控制器.*接管/);
    assert.equal(output.at(-1).finished, true);
    assert.equal(starts, 0);
    assert.deepEqual(probes, []);
    assert.deepEqual(calls, ['/api/worker-sessions']);
  });
}

test('调度续接在模型轮换后仍续接原会话（卡 323 / run-35241）', async () => {
  // 2026-12-09：平台模型从 kimi-for-coding 换到 deepseek-v4.1-flash 后，旧续接档案的绑定里模型名过期，
  // 调度轮 resume 全部被拒（"resume or receipt repair requires a completed matching worker request"），
  // 同一件事连续失败到发卡。模型由当前配置轮换，不应改变线程身份；工作区/启动器不变时按续接处理。
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.agents.buddy.command = [process.execPath, '--acp'];
  rules.agents.buddy.model = 'fixture-model';
  rules.agents.bridge = { use: 'console-acp', access: 'edit', command: ['console-session', 'buddy'], model: 'fixture-model' };
  writeFileSync(rulesFile, JSON.stringify(rules));
  const contextFile = path.join(f.root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project: f.root, text: '检查' }) }] }));
  const output = [];
  try {
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile }, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    rules.agents.bridge.model = 'fixture-model-2';
    rules.agents.buddy.model = 'fixture-model-2';
    writeFileSync(rulesFile, JSON.stringify(rules));
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model-2', contextFile, resume: session, prompt: '继续' }, f.client);
    assert.ok(f.fakes[1].requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'), '模型轮换后必须续上原线程，而不是报续接失败');
    assert.ok(!f.fakes[1].requests.some(item => item.method === 'session/new'));
  } finally { f.manager.dispose(); }
});

test('调度续接：只有启动器指纹漂移时仍续接原会话（2026-12-10 v2.0.0 升级，run-36687）', async () => {
  // 本机升级把 codex 启动器换成计费启动器后，续接档案的 binding 只有第 4 段（启动器指纹）变化，
  // 工作区/命令/模型完全相同。按整段严格比对会拒绝续接，把全部在跑的调度会话打断一轮。
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.agents.buddy.command = [process.execPath, '--acp'];
  rules.agents.buddy.model = 'fixture-model';
  rules.agents.bridge = { use: 'console-acp', access: 'edit', command: ['console-session', 'buddy'], model: 'fixture-model' };
  writeFileSync(rulesFile, JSON.stringify(rules));
  const contextFile = path.join(f.root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project: f.root, text: '检查' }) }] }));
  const output = [];
  try {
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile }, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    const file = path.join(f.root, 'console-worker-continuations', `${session}.json`);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    const binding = JSON.parse(saved.binding);
    binding[3] = 'f'.repeat(64);
    saved.binding = JSON.stringify(binding);
    writeFileSync(file, JSON.stringify(saved));
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile, resume: session, prompt: '继续' }, f.client);
    assert.ok(f.fakes[1].requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'), '启动器换代后必须续上原线程');
    assert.ok(!f.fakes[1].requests.some(item => item.method === 'session/new'));
  } finally { f.manager.dispose(); }
});

for (const [label, events] of [
  ['调度事件', [{ type: 'scheduling.message', detail: JSON.stringify({ project: 'PLACEHOLDER', text: '检查' }) }]],
  ['定时复查', [{ type: 'timer.due' }]],
]) {
  test(`续接没有已完成档案时不预发 started（${label}，run-35839/36083）`, async () => {
    // 超时轮没有 continuation：resume 必被拒。此时若先报 started，上层会以为已在原会话继续，
    // 「新开会话」的兜底失效，同一件事每次重试都在 1 秒内失败。
    const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
    const contextFile = path.join(f.root, 'context.json');
    writeFileSync(contextFile, JSON.stringify({ events: events.map(event => (
      event.type === 'scheduling.message' ? { ...event, detail: JSON.stringify({ project: f.root, text: '检查' }) } : event
    )) }));
    const output = [];
    try {
      await assert.rejects(runConsoleWorker({ ...f.turn, contextFile, resume: randomUUID(), prompt: '继续' },
        { ...f.client, emit: value => output.push(value) }), /requires a completed matching worker request/);
      assert.ok(!output.some(value => value.started === true), '续接确定失败时不得报 started');
    } finally { f.manager.dispose(); }
  });
}

test('模型轮换后定时复查轮同样接回原会话（timer.due，卡 323 / run-35241 实况路径）', async () => {
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.agents.buddy.command = [process.execPath, '--acp'];
  rules.agents.buddy.model = 'fixture-model';
  rules.agents.bridge = { use: 'hub-acp', access: 'edit', command: ['hub-session', 'buddy'], model: 'fixture-model' };
  writeFileSync(rulesFile, JSON.stringify(rules));
  const project = path.join(f.root, 'target'); mkdirSync(project); execFileSync('git', ['init', project], { stdio: 'ignore' });
  const first = path.join(f.root, 'context-scheduling.json');
  writeFileSync(first, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project, text: '检查' }) }] }));
  const timer = path.join(f.root, 'context-timer.json');
  writeFileSync(timer, JSON.stringify({ events: [{ type: 'timer.due', subject: 'scheduling:card-delegate:312' }] }));
  const output = [];
  try {
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile: first }, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    rules.agents.bridge.model = 'fixture-model-2';
    rules.agents.buddy.model = 'fixture-model-2';
    writeFileSync(rulesFile, JSON.stringify(rules));
    const text = await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model-2', contextFile: timer, resume: session, prompt: '复查' }, f.client);
    assert.equal(text, '完成');
    const next = f.fakes.at(-1);
    assert.ok(next.requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'), '定时复查轮回原项目续接，而不是报续接失败');
    assert.equal(next.requests.find(item => item.method === 'session/new'), undefined);
  } finally { f.manager.dispose(); }
});

test('调度会话定时复查轮按该会话项目派发（run-41752 实况：父会话已归档、规则 cwd 是控制台）', async () => {
  // 2026-12-12：ramanger 调度会话的每日复查由 timer.due 事件唤醒，事件只有 subject=scheduling:<会话id>，
  // 没有 scheduling.message 的 project 明细。此前只认 scheduling.message，cwd 退回规则 cwd（控制台目录），
  // 于是一路撞「项目绑定不一致：调度父会话与 worker 项目不同或不可用」：先续接对不上工作区，
  // 改开新会话又被父会话挡下，连续三轮失败后整条会话休眠（run-41752）。
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const lane = path.join(f.root, 'lane');
  mkdirSync(lane); execFileSync('git', ['init', lane], { stdio: 'ignore' });
  const laneId = randomUUID();
  const sessions = path.join(f.root, 'console-sessions');
  mkdirSync(sessions, { recursive: true });
  // 存档里记的是解析后的真实目录（与生产 #projectCwd/#saveWorkspace 一致）。
  const laneReal = realpathSync(lane);
  writeFileSync(path.join(sessions, `${laneId}.json`), JSON.stringify({ version: 1, id: laneId, kind: 'scheduling', project: laneReal, messages: [] }));
  writeFileSync(path.join(sessions, `${laneId}.workspace.json`), JSON.stringify({ project: laneReal, cwd: laneReal }));
  writeFileSync(path.join(sessions, `${laneId}.hub.json`), JSON.stringify({ sessionId: laneId, subject: `scheduling:${laneId}`, turn: 1, lastEventId: 36017, runId: 32790, closed: true }));
  const contextFile = path.join(f.root, 'worker', 'runs', '41752-3', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, JSON.stringify({ events: [{ id: 'timer:331', type: 'timer.due', subject: `scheduling:${laneId}` }], timers: [{ key: 'recheck' }] }));
  // 生产路径是后台 worker（scripts/hub-acp-worker.mjs），由它自己建后台管理器；这里走同一入口。
  const background = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root, hubScheduling: false, backgroundWorker: true,
    spawnFn: () => { const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] }); f.fakes.push(fake); return fake.child; } });
  const { runBackgroundWorker } = await import('../src/hub-acp-worker.mjs');
  const started = [];
  const originalStart = background.start.bind(background);
  background.start = async options => { started.push(options); return originalStart(options); };
  try {
    await runBackgroundWorker({ ...f.turn, contextFile, prompt: '复查' },
      { config: { root: f.root, rulesFile: path.join(f.root, 'rules.json'), projectRoots: [f.root] }, manager: background, timeoutMs: 5000 });
    assert.equal(f.fakes[0].requests.find(item => item.method === 'session/new').params.cwd, laneReal, '定时复查轮必须在该会话自己的项目里跑');
    assert.equal(started.at(-1).project, laneReal);
    assert.equal(started.at(-1).workerScheduling, true, '定时复查轮仍是调度轮（带 Hub 工具），不是普通任务轮');
    assert.equal(started.at(-1).workerParent, null, '会话已归档时不再挂父会话，只按该会话项目与线程续跑');
  } finally { background.dispose(); f.manager.dispose(); }
});

test('续接档案写于 launchIdentity 之前（无该字段）时仍按工作区+命令续接（run-41752）', async () => {
  // 2026-12-12：ramanger 调度会话的续接档案写于 12-08，那时还没有 launchIdentity 字段；
  // 换模型后 resumeBinding.launchIdentity 是 undefined，与当前身份比较永远不等，
  // 这条旧线程就永久续不上，定时复查轮连续两轮失败（run-41752）。
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.agents.buddy.command = [process.execPath, '--acp'];
  rules.agents.buddy.model = 'fixture-model';
  rules.agents.bridge = { use: 'hub-acp', access: 'edit', command: ['hub-session', 'buddy'], model: 'fixture-model' };
  writeFileSync(rulesFile, JSON.stringify(rules));
  const project = path.join(f.root, 'target'); mkdirSync(project); execFileSync('git', ['init', project], { stdio: 'ignore' });
  const first = path.join(f.root, 'context-scheduling.json');
  writeFileSync(first, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project, text: '检查' }) }] }));
  const timer = path.join(f.root, 'context-timer.json');
  writeFileSync(timer, JSON.stringify({ events: [{ type: 'timer.due', subject: 'scheduling:card-delegate:331' }] }));
  const output = [];
  try {
    await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model', contextFile: first }, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    const file = path.join(f.root, 'console-worker-continuations', `${session}.json`);
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    delete saved.resumeBinding.launchIdentity;
    writeFileSync(file, JSON.stringify(saved));
    rules.agents.bridge.model = 'fixture-model-2';
    rules.agents.buddy.model = 'fixture-model-2';
    writeFileSync(rulesFile, JSON.stringify(rules));
    const text = await runConsoleWorker({ ...f.turn, command: rules.agents.bridge.command, model: 'fixture-model-2', contextFile: timer, resume: session, prompt: '复查' }, f.client);
    assert.equal(text, '完成');
    const next = f.fakes.at(-1);
    assert.ok(next.requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'), '旧档案没有 launchIdentity 时仍须续上原线程');
    assert.equal(next.requests.find(item => item.method === 'session/new'), undefined);
  } finally { f.manager.dispose(); }
});

test('WorkBuddy 桥接输出可被调度会话读取完整答复', async () => {
  const { finalMessageFromStdout } = await import('../src/run-output.mjs');
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完整答复' } }] });
  const output = [];
  try {
    await runConsoleWorker(f.turn, { ...f.client, emit: value => output.push(value) });
    assert.equal(finalMessageFromStdout(output.map(value => JSON.stringify(value)).join('\n')), '完整答复');
  } finally { f.manager.dispose(); }
});

test('WorkBuddy 调度执行权限请求显示在对应 Hub 会话并可答复', async () => {
  const f = workerFixture({ waitForPermissions: true, permissions: [{ toolCall: { toolCallId: 'push', kind: 'execute', title: 'git push', rawInput: { command: 'git push origin main' } }, options: ALLOW_ONCE }],
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }], promptDelayMs: 20 });
  const contextFile = path.join(f.root, 'context.json');
  const parent = randomUUID();
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', subject: `scheduling:${parent}`, detail: JSON.stringify({ project: f.root }) }] }));
  const hub = { postTurn: async () => ({ event: 1 }), readStatus: async () => ({ runs: [{ run: 1, state: 'claimed' }] }), readState: async () => ({}) };
  const fake = f.fakes;
  f.manager.hubScheduling = hub;
  try {
    // Reuse the manager's own Hub session id so that the permission card has a real parent.
    const parentSession = await f.manager.start({ project: f.root, prompt: '检查' });
    writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', subject: `scheduling:${parentSession.id}`, detail: JSON.stringify({ project: f.root }) }] }));
    const running = runConsoleWorker({ ...f.turn, contextFile }, f.client);
    await waitFor(() => f.manager.list().find(item => item.id === parentSession.id)?.pendingPermissions.length);
    const card = f.manager.list().find(item => item.id === parentSession.id).pendingPermissions[0];
    f.manager.answerPermission(parentSession.id, card.id, 'reject');
    await running;
    assert.equal(fake[0].outcomes['perm-0'].optionId, 'deny');
  } finally { f.manager.dispose(); }
});

test('控制台重启后 WorkBuddy 调度轮次仍续接原会话', async () => {
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const project = mkdtempSync(path.join(tmpdir(), 'console-worker-registered-'));
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.rules.push({ name: '项目规则', cwd: project });
  writeFileSync(rulesFile, JSON.stringify(rules));
  const contextFile = path.join(f.root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project }) }] }));
  const output = [];
  let next;
  try {
    await runConsoleWorker({ ...f.turn, contextFile }, { ...f.client, emit: value => output.push(value) });
    const session = output.at(-1).session;
    f.manager.dispose();
    const fake = fakeAcp({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
    next = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root, hubScheduling: false, spawnFn: () => fake.child });
    const server = createConsoleServer({ root: f.root, rulesFile: path.join(f.root, 'rules.json'), projectRoots: [f.root], hubUrl: 'http://127.0.0.1:1' }, next);
    const fetchFn = async (url, init) => {
      const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
      return { ok: response.status < 400, json: async () => response.body };
    };
    writeFileSync(contextFile, JSON.stringify({ events: [], answers: [{ text: '同意' }] }));
    await runConsoleWorker({ ...f.turn, contextFile, resume: session, prompt: '继续' }, { ...f.client, fetchFn });
    assert.ok(fake.requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'));
  } finally { next?.dispose(); f.manager.dispose(); }
});

test('续接失败时先报告原会话已开始，防止 Hub 自动以空上下文新开', async () => {
  const output = [];
  await assert.rejects(runConsoleWorker({ access: 'edit', command: ['fake'], cwd: '/p', prompt: '继续', resume: randomUUID() }, {
    consoleUrl: 'http://127.0.0.1:50761', emit: value => output.push(value),
    fetchFn: async () => ({ ok: false, json: async () => ({ error: 'resume unavailable' }) }),
  }), /resume unavailable/);
  assert.equal(output[0].started, true);
});

test('worker identity is idempotent, payload-bound, and cancellation wins over late create', async () => {
  const f = workerFixture();
  const body = { ...f.turn, requestId: randomUUID() };
  try {
    const [first, repeat] = await Promise.all([request(f.server, body), request(f.server, body)]);
    assert.equal(first.status, 201);
    assert.equal(repeat.status, 201);
    assert.equal(first.body.id, repeat.body.id);
    assert.equal(f.fakes.length, 1);
    assert.equal((await request(f.server, { ...body, prompt: 'different business' })).status, 400);
    const url = `/api/worker-sessions/${body.requestId}/cancel`;
    assert.equal((await request(f.server, {}, { url })).status, 200);
    assert.equal((await request(f.server, body)).status, 400);
    const lateId = randomUUID();
    assert.equal((await request(f.server, {}, { url: `/api/worker-sessions/${lateId}/cancel` })).status, 200);
    assert.equal((await request(f.server, { ...body, requestId: lateId })).status, 400);
    assert.equal(f.fakes.length, 1);
  } finally { f.manager.dispose(); }
});

// Installed Hub worker/contract.ts repairPrompt; this is a receipt-only turn even for rules.resume=false.
const repairPrompt = problem => `你上一条消息的回执读不懂（${problem}）。你做过的事不要重做，也不要调用任何工具，` +
  '只把最后一条消息按格式重写一遍：第一行是结论，末尾一个标记为 agent-autoloop 的代码块，里面是合法的 JSON。';
const brokenReply = '业务已完成，等待本人确认额度\n```agent-autoloop\n{"ask":[{"title":"确认额度",}]}\n```';
const fixedReply = '业务已完成，等待本人确认额度\n```agent-autoloop\n{"ask":[{"title":"确认额度","text":"需要确认可用额度","options":["允许","暂停"],"recommend":0,"about":"只继续未验收部分","key":"quota"}]}\n```';

async function receiptRoundtrip(prompt = repairPrompt('不是合法的 JSON')) {
  const f = workerFixture(index => ({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: index ? fixedReply : brokenReply } }],
    permissions: [{ toolCall: { toolCallId: 'edit', kind: 'edit', locations: [{ path: path.join(f.root, 'business.mjs') }] }, options: ALLOW_ONCE },
      { toolCall: { toolCallId: 'exec', kind: 'execute', rawInput: { command: 'npm test', cwd: f.root } }, options: ALLOW_ONCE }] }));
  const output = [];
  try {
    assert.equal(await runConsoleWorker(f.turn, { ...f.client, emit: value => output.push(value) }), brokenReply);
    const session = output.at(-1).session;
    assert.deepEqual(f.fakes[0].outcomes['perm-0'], { outcome: 'selected', optionId: 'allow' });
    assert.equal(await runConsoleWorker({ ...f.turn, session, resume: session, prompt }, f.client), fixedReply);
    await waitFor(() => f.fakes[1].outcomes['perm-1']);
    const repair = f.fakes[1];
    assert.deepEqual(repair.outcomes['perm-0'], { outcome: 'selected', optionId: 'deny' });
    assert.deepEqual(repair.outcomes['perm-1'], { outcome: 'selected', optionId: 'deny' });
    assert.deepEqual(repair.requests.filter(item => item.method === 'session/set_mode').map(item => item.params.modeId), ['plan']);
    const sent = repair.requests.find(item => item.method === 'session/prompt').params.prompt;
    assert.equal(sent.length, 1, 'receipt repair must not carry business branch/edit instructions');
    assert.ok(sent[0].text.includes(JSON.stringify(brokenReply)), 'repair must receive the original final reply, including asks');
    assert.equal(f.manager.list().length, 0);
    // #708 起：身份匹配（requestId + 启动器/命令/模型一致）的场外 resume 合法——card.answered 投递依赖这条路径续接原会话。
    assert.equal(await runConsoleWorker({ ...f.turn, resume: session, prompt: 'repeat the business' }, f.client), fixedReply);
    assert.ok(f.fakes[2].requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session'));
    await assert.rejects(runConsoleWorker({ ...f.turn, resume: randomUUID(), prompt }, f.client), /receipt|回执|resume/);
    assert.equal(f.fakes.length, 3, '未知 resume 不得启动新业务');
    return fixedReply;
  } finally { f.manager.dispose(); }
}

test('Hub receipt-only resume repairs the stored final reply with no tool permissions or repeated edits', async () => {
  await receiptRoundtrip();
});

test('receipt repair matches the installed upstream contract and preserves asks in its parsed result', { skip: !process.env.AUTOLOOP_UPSTREAM_APP }, async () => {
  const contract = await import(pathToFileURL(path.join(process.env.AUTOLOOP_UPSTREAM_APP, 'worker/contract.ts')));
  const prompt = contract.repairPrompt('不是合法的 JSON');
  assert.equal(prompt, repairPrompt('不是合法的 JSON'));
  const reply = await receiptRoundtrip(prompt);
  const { result, problem } = contract.resultFrom(contract.readMessage(reply), {});
  assert.equal(problem, undefined);
  assert.equal(result.ask[0].key, 'quota');
});

test('回执修复轮继承调度身份落续接档案，重启后裸 resume 修复轮仍续接业务会话（#707）', async () => {
  const f = workerFixture(index => ({ sessionId: `fake-session-${index}`, loadSession: true,
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: index === 1 ? fixedReply : brokenReply } }] }));
  const project = mkdtempSync(path.join(tmpdir(), 'console-worker-registered-'));
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const rulesFile = path.join(f.root, 'rules.json');
  const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  rules.rules.push({ name: '项目规则', cwd: project });
  writeFileSync(rulesFile, JSON.stringify(rules));
  const contextFile = path.join(f.root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project }) }] }));
  const output = [];
  let next;
  try {
    await runConsoleWorker({ ...f.turn, contextFile }, { ...f.client, emit: value => output.push(value) });
    const first = output.at(-1).session;
    // 生产形态的修复轮：Hub 只发 resume + 修复提示词，不带调度事件、用规则 cwd（#707）。
    await runConsoleWorker({ ...f.turn, resume: first, prompt: repairPrompt('不是合法的 JSON') }, { ...f.client, emit: value => output.push(value) });
    const repair = output.at(-1).session;
    const stored = JSON.parse(readFileSync(path.join(f.root, 'console-worker-continuations', `${repair}.json`), 'utf8'));
    assert.equal(stored.scheduling, true, '修复轮必须落调度续接档案，下一轮 resume 才能命中');
    assert.equal(stored.session.sessionId, 'fake-session-0', '档案必须指向业务会话，而不是修复用的一次性会话');
    // 控制台重启：内存台账清空，只能从档案恢复。
    f.manager.dispose();
    const fake = fakeAcp({ sessionId: 'fake-session-2', loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
    next = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root, hubScheduling: false, spawnFn: () => fake.child });
    const server = createConsoleServer({ root: f.root, rulesFile, projectRoots: [f.root], hubUrl: 'http://127.0.0.1:1' }, next);
    const fetchFn = async (url, init) => {
      const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
      return { ok: response.status < 400, json: async () => response.body };
    };
    // 重启后的裸 resume（无新事件、规则 cwd）：从档案恢复并续接业务会话。
    await runConsoleWorker({ ...f.turn, resume: repair, prompt: '继续' }, { ...f.client, fetchFn });
    assert.ok(fake.requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session-0'));
  } finally { next?.dispose(); f.manager.dispose(); }
});

test('非调度 worker 请求落续接档案，重启后场外投递 resume 续接原会话；身份不符拒绝（#708）', async () => {
  const f = workerFixture(index => ({ sessionId: `fake-session-${index}`, loadSession: true,
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: index ? '投递完成' : '等待卡片答复' } }] }));
  const output = [];
  let next;
  try {
    await runConsoleWorker(f.turn, { ...f.client, emit: value => output.push(value) });
    const worker = output.at(-1).session;
    const stored = JSON.parse(readFileSync(path.join(f.root, 'console-worker-continuations', `${worker}.json`), 'utf8'));
    assert.equal(stored.scheduling, false);
    assert.equal(stored.session.sessionId, 'fake-session-0');
    // 登记第二个启动器，用于验证「命令不符的 resume 必须拒绝」。
    const rulesFile = path.join(f.root, 'rules.json');
    const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
    rules.agents.other = { use: 'console-acp', access: 'edit', command: ['/fixture/other', '--acp'] };
    writeFileSync(rulesFile, JSON.stringify(rules));
    f.manager.dispose();
    const fake = fakeAcp({ sessionId: 'fake-session-1', loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '投递完成' } }] });
    next = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root, hubScheduling: false, spawnFn: () => fake.child });
    const server = createConsoleServer({ root: f.root, rulesFile, projectRoots: [f.root], hubUrl: 'http://127.0.0.1:1' }, next);
    const fetchFn = async (url, init) => {
      const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
      return { ok: response.status < 400, json: async () => response.body };
    };
    // card.answered 投递形态：resume + 答复文本，不带 dagContext/scheduling，用规则 cwd。
    await runConsoleWorker({ ...f.turn, resume: worker, prompt: '主人已答复：允许' }, { ...f.client, fetchFn });
    assert.ok(fake.requests.some(item => item.method === 'session/load' && item.params.sessionId === 'fake-session-0'));
    await assert.rejects(runConsoleWorker({ ...f.turn, command: ['/fixture/other', '--acp'], resume: worker, prompt: '借档案续到别的启动器' }, { ...f.client, fetchFn }), /requires a completed matching worker request/);
  } finally { next?.dispose(); f.manager.dispose(); }
});

test('续接已登记 worker 时放宽工作区登记校验（DAG mirror 在项目根之外），无 resume 不放宽（#708）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-prior-'));
  const outside = mkdtempSync(path.join(tmpdir(), 'console-worker-mirror-'));
  execFileSync('git', ['init', outside], { stdio: 'ignore' });
  const command = ['/fixture/codebuddy', '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
  const config = { root, rulesFile, projectRoots: [root] };
  assert.throws(() => resolveWorkerLaunch(config, { cwd: outside, command }), /registered project root|Git workspace/);
  assert.equal(resolveWorkerLaunch(config, { cwd: outside, command }, { priorWorkspace: true }).project, realpathSync.native(outside));
});

test('退回调度事件缺 project 时按卡号只读兜底（claude CLI 源 run，卡 302/run-33112 生产路径）', async () => {
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const root = f.root;
  const project = path.join(root, 'proj');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const contextFile = path.join(root, 'worker', 'runs', '33112-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  // 源 run 33100 是 claude CLI 派发：command 文件没有 "cwd" JSON，卡片投影只有 run_id。
  const runDir = path.join(root, 'worker', 'runs', '33100-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'command-1.sh'), `unset AGENT_AUTOLOOP_COMMAND\nexec '/bin/claude' '-p' 'prompt'\n`);
  execFileSync('/usr/bin/sqlite3', [path.join(root, 'hub.db'),
    "create table projections (collection text, data text);",
    "create table runs (id integer, rule text);",
    "insert into projections values ('cards', '{\"id\":302,\"run_id\":33100}');",
    "insert into runs values (33100, '项目规则');"]);
  const rules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
  rules.rules.push({ name: '项目规则', cwd: project });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(rules));
  writeFileSync(contextFile, JSON.stringify({ events: [{ id: 'console:card:302:delegate:r1', type: 'scheduling.message', subject: 'scheduling:card-delegate:302', detail: JSON.stringify({ project: null, text: '复审' }) }] }));
  try {
    await runConsoleWorker({ ...f.turn, contextFile }, f.client);
    assert.equal(f.fakes[0].requests.find(item => item.method === 'session/new').params.cwd, realpathSync(project));
  } finally { f.manager.dispose(); }
});

test('调度会话交付回执缺 project 时按该会话 workspace 旁车解析（run 107579 / 卡 871 实况）', async () => {
  // 2027-01-02：熟小麦批付后端核心规则跑完，回执事件 type=scheduling.message、subject=scheduling:<会话id>，但没带
  // detail.project；worker 只对 scheduling:card-delegate:<卡号> 有兜底，整批撞「调度项目资料缺失或不一致」，
  // 源 run 107579 连败 3 次（卡 871）。回执类事件按该会话存档的 workspace 旁车解析项目，与定时复查轮同一口径。
  const f = workerFixture({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const lane = path.join(f.root, 'lane');
  mkdirSync(lane); execFileSync('git', ['init', lane], { stdio: 'ignore' });
  const laneId = randomUUID();
  const sessions = path.join(f.root, 'console-sessions');
  mkdirSync(sessions, { recursive: true });
  const laneReal = realpathSync(lane);
  writeFileSync(path.join(sessions, `${laneId}.workspace.json`), JSON.stringify({ project: laneReal, cwd: laneReal }));
  const contextFile = path.join(f.root, 'worker', 'runs', '107579-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, JSON.stringify({ events: [{ id: 'sxm-sft-payout-backend-core', type: 'scheduling.message', subject: `scheduling:${laneId}`, summary: '批付后端核心已完成', detail: '' }] }));
  try {
    await runConsoleWorker({ ...f.turn, contextFile }, f.client);
    assert.equal(f.fakes[0].requests.find(item => item.method === 'session/new').params.cwd, laneReal, '会话回执轮必须落回该会话自己的项目');
  } finally { f.manager.dispose(); }
});

test('调度会话交付回执缺 project 且该会话无 workspace 旁车时仍报原错误', async () => {
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const laneId = randomUUID();
  const contextFile = path.join(f.root, 'worker', 'runs', '107580-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, JSON.stringify({ events: [{ id: 'x', type: 'scheduling.message', subject: `scheduling:${laneId}`, detail: '' }] }));
  try {
    await assert.rejects(runConsoleWorker({ ...f.turn, contextFile }, f.client), new RegExp(`调度项目资料缺失或不一致（scheduling:${laneId}）`));
  } finally { f.manager.dispose(); }
});

test('退回调度事件缺 project 且兜底解析不到时仍报原错误', async () => {
  const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '完成' } }] });
  const contextFile = path.join(f.root, 'worker', 'runs', '33113-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, JSON.stringify({ events: [{ id: 'console:card:399:delegate:r1', type: 'scheduling.message', subject: 'scheduling:card-delegate:399', detail: JSON.stringify({ project: null }) }] }));
  try {
    await assert.rejects(runConsoleWorker({ ...f.turn, contextFile }, f.client), /调度项目资料缺失或不一致（scheduling:card-delegate:399）/);
  } finally { f.manager.dispose(); }
});

test('PR 复审优先续接上一轮审阅会话核对返工增量；不可续接时自动回退新开独立审阅并注入上轮结论摘要（#938）', async () => {
  // 路径 1：loadSession 可用且启动器一致 → 优先通过 console-worker-continuations 续接上一轮审阅会话
  const f = workerFixture(index => ({
    sessionId: `review-acp-${index}`,
    loadSession: true,
    updates: [{
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: index === 0 ? 'VERDICT: CHANGES\n1. P1 src/x.mjs:9 缺空值校验' : 'MERGED: #42' },
    }],
  }));
  const r1Context = path.join(f.root, 'worker', 'runs', '5001-1', 'context.json');
  const r2Context = path.join(f.root, 'worker', 'runs', '5002-1', 'context.json');
  mkdirSync(path.dirname(r1Context), { recursive: true });
  mkdirSync(path.dirname(r2Context), { recursive: true });
  writeFileSync(r1Context, JSON.stringify({
    events: [{
      id: 'console:pr-review:o_r:42:sha1',
      type: 'chain.pr.review',
      subject: 'pr-42',
      detail: JSON.stringify({ pr: 42, branch: 'feat/x', repo: 'o/r', headSha: 'sha1', project: f.root, round: 1 }),
    }],
  }));
  const r1Out = [];
  try {
    await runConsoleWorker({ ...f.turn, contextFile: r1Context, prompt: '执行 PR #42 独立审阅' }, { ...f.client, emit: v => r1Out.push(v) });
    const round1ContinuationId = r1Out.at(-1).session;
    assert.ok(round1ContinuationId);

    writeFileSync(r2Context, JSON.stringify({
      events: [{
        id: 'console:pr-review:o_r:42:rework-5001',
        type: 'chain.pr.review',
        subject: 'pr-42',
        detail: JSON.stringify({
          pr: 42,
          branch: 'feat/x',
          repo: 'o/r',
          headSha: 'rework-5001',
          project: f.root,
          round: 2,
          priorReview: {
            runId: 5001,
            round: 1,
            headSha: 'sha1',
            verdict: 'changes',
            summary: 'VERDICT: CHANGES\n1. P1 src/x.mjs:9 缺空值校验',
            continuationId: round1ContinuationId,
          },
        }),
      }],
    }));
    const r2Reply = await runConsoleWorker({ ...f.turn, contextFile: r2Context, prompt: '执行 PR #42 独立审阅' }, f.client);
    assert.equal(r2Reply, 'MERGED: #42');
    assert.equal(f.fakes.length, 2);
    assert.ok(
      f.fakes[1].requests.some(item => item.method === 'session/load' && item.params.sessionId === 'review-acp-0'),
      '第 2 轮复审必须优先通过 session/load 续接第 1 轮审阅会话',
    );
    const r2Prompt = f.fakes[1].requests.find(item => item.method === 'session/prompt').params.prompt[0].text;
    assert.match(r2Prompt, /返工增量/);
  } finally {
    f.manager.dispose();
  }

  // 路径 2：原续接档案不可用或宿主不支持 loadSession → 自动回退新开独立审阅（session/new）并注入上轮结论摘要
  const g = workerFixture(index => ({
    sessionId: `fallback-acp-${index}`,
    loadSession: false,
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'VERDICT: CLEAN sha2' } }],
  }));
  const fbContext = path.join(g.root, 'worker', 'runs', '6002-1', 'context.json');
  mkdirSync(path.dirname(fbContext), { recursive: true });
  // 写入一份合法档案但 ACP loadSession=false，验证即使 session/load 阶段拒绝也能自动回退新开独立审阅
  const staleId = randomUUID();
  mkdirSync(path.join(g.root, 'console-worker-continuations'), { recursive: true });
  writeFileSync(path.join(g.root, 'console-worker-continuations', `${staleId}.json`), JSON.stringify({
    binding: JSON.stringify([g.root, g.command, null]),
    scheduling: false,
    parentSession: null,
    session: { sessionId: 'old-review-session' },
    reply: 'VERDICT: CHANGES\n1. P2 src/y.mjs:33 漏释放句柄',
    resumeBinding: { cwd: g.root, command: g.command, model: null, launchBinding: [], launchIdentity: null },
  }));
  writeFileSync(fbContext, JSON.stringify({
    events: [{
      id: 'console:pr-review:o_r:88:rework-6001',
      type: 'chain.pr.review',
      subject: 'pr-88',
      detail: JSON.stringify({
        pr: 88,
        branch: 'fix/y',
        repo: 'o/r',
        headSha: 'rework-6001',
        project: g.root,
        round: 2,
        priorReview: {
          runId: 6001,
          round: 1,
          headSha: 'abc1111',
          verdict: 'changes',
          summary: 'VERDICT: CHANGES\n1. P2 src/y.mjs:33 漏释放句柄',
          continuationId: staleId,
        },
      }),
    }],
  }));
  const fbOut = [];
  try {
    const fbReply = await runConsoleWorker({ ...g.turn, contextFile: fbContext, prompt: '执行 PR #88 独立审阅' }, { ...g.client, emit: v => fbOut.push(v) });
    assert.equal(fbReply, 'VERDICT: CLEAN sha2');
    const newSessionFake = g.fakes.at(-1);
    assert.ok(newSessionFake.requests.some(item => item.method === 'session/new'), '不可续接时必须自动回退 session/new 新开独立审阅');
    const fbPrompt = newSessionFake.requests.find(item => item.method === 'session/prompt').params.prompt[0].text;
    assert.match(fbPrompt, /P2 src\/y\.mjs:33 漏释放句柄/, '回退新开时必须注入上一轮审阅结论摘要');
    const startedEvents = fbOut.filter(item => item.started === true);
    assert.equal(startedEvents.length, 1, '回退新开只对最终真实启动的会话发一次 started');
  } finally {
    g.manager.dispose();
  }

  // 路径 3：Claude/Codex 原生 ACP 返回 "No conversation found..." / "no rollout found..." 时同样识别为确定性续接拒绝并回退新开
  for (const loadErr of ['No conversation found with session ID: old-review-session', 'no rollout found for thread id old-review-session']) {
    const root = mkdtempSync(path.join(tmpdir(), 'worker-review-load-err-'));
    try {
      const project = path.join(root, 'project');
      mkdirSync(project, { recursive: true });
      execFileSync('git', ['init', project], { stdio: 'ignore' });
      const command = [process.execPath, 'acp'];
      const rulesFile = path.join(root, 'rules.json');
      writeFileSync(rulesFile, JSON.stringify({ agents: { reviewer: { worker: 'w', use: 'console-acp', access: 'edit', command } }, rules: [] }));
      const contId = randomUUID();
      mkdirSync(path.join(root, 'console-worker-continuations'), { recursive: true });
      const realProject = realpathSync.native(project);
      writeFileSync(path.join(root, 'console-worker-continuations', `${contId}.json`), JSON.stringify({
        binding: JSON.stringify([realProject, command, null]),
        scheduling: false,
        parentSession: null,
        session: { sessionId: 'old-review-session' },
        reply: 'VERDICT: CHANGES',
        resumeBinding: { cwd: realProject, command, model: null, launchBinding: [], launchIdentity: null },
      }));
      const requests = new ConsoleWorkerRequests({
        start: async () => { throw new Error(loadErr); },
        list: () => [],
      });
      await assert.rejects(
        requests.start({ root, rulesFile, projectRoots: [root] }, {
          requestId: randomUUID(), command, cwd: project, prompt: '复审', resume: contId,
        }),
        /requires a completed matching worker request/,
        loadErr,
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test('PR 返工与审阅规则（含项目/分档变体及 timer.due 续跑）回执自动剥离自设 later/timers，保留 cancel:true 且不回归普通轮（#1055）', async () => {
  const receiptWithLater = {
    later: [
      { key: 'poll-pr-89', at: '2026-12-15T12:00:00+08:00', about: '30 分钟后复查 PR #89' },
      { key: 'old-timer', cancel: true },
    ],
    timers: [{ key: 'legacy-poll', at: '2026-12-15T12:00:00+08:00', about: '空查' }],
    ask: [{ title: '需确认', text: '测试保留 ask', options: ['好'], recommend: 0, about: '保留', key: 'keep-ask' }],
  };
  const replyText = `REWORK-DONE: 0\n\`\`\`agent-autoloop\n${JSON.stringify(receiptWithLater)}\n\`\`\``;

  const variants = [
    { label: 'PR返工·MCP A2A (timer.due)', prompt: 'Agent 自动化中台按规则「PR返工·MCP A2A」把这件活派给你。', events: [{ id: 'timer:1', type: 'timer.due', subject: '' }] },
    { label: 'PR返工·pr-tier-light', prompt: 'Agent 自动化中台按规则「PR返工·pr-tier-light」把这件活派给你。', events: [{ id: 'console:pr-rework:o_r:89:1', type: 'chain.pr.rework.light', subject: 'pr-89' }] },
    { label: 'PR独立审阅·demo·pr-tier-standard', prompt: 'Agent 自动化中台按规则「PR独立审阅·demo·pr-tier-standard」把这件活派给你。', events: [{ id: 'console:pr-review:o_r:89:sha1', type: 'prchain.demo.pr.review.standard', subject: 'pr-89' }] },
  ];

  for (const [idx, variant] of variants.entries()) {
    const f = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } }] });
    const ctxFile = path.join(f.root, 'worker', 'runs', `950${idx}-1`, 'context.json');
    mkdirSync(path.dirname(ctxFile), { recursive: true });
    writeFileSync(ctxFile, JSON.stringify({ events: variant.events }));
    try {
      const out = await runConsoleWorker({ ...f.turn, contextFile: ctxFile, prompt: variant.prompt }, f.client);
      const parsed = JSON.parse(out.split('```agent-autoloop\n')[1].split('\n```')[0]);
      assert.equal(parsed.timers, undefined, `${variant.label} 必须剥离 timers`);
      assert.deepEqual(parsed.later, [{ key: 'old-timer', cancel: true }], `${variant.label} 必须剥离非 cancel later 并保留 cancel:true`);
      assert.deepEqual(parsed.ask, receiptWithLater.ask, `${variant.label} 必须保留合法 ask`);
      const sentPrompt = f.fakes[0].requests.find(item => item.method === 'session/prompt').params.prompt[0].text;
      assert.match(sentPrompt, /禁止.*(?:timers|later)/i, `${variant.label} 提示词应注入禁止自设复查约束`);
    } finally {
      f.manager.dispose();
    }
  }

  // 非调度、非 PR 审阅/返工规则仍原样保留 later/timers
  const plain = workerFixture({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: replyText } }] });
  const plainCtx = path.join(plain.root, 'worker', 'runs', '9599-1', 'context.json');
  mkdirSync(path.dirname(plainCtx), { recursive: true });
  writeFileSync(plainCtx, JSON.stringify({ events: [{ id: 'ev-plain', type: 'custom.task', subject: 'other' }] }));
  try {
    const plainOut = await runConsoleWorker({ ...plain.turn, contextFile: plainCtx, prompt: '普通自定义规则执行' }, plain.client);
    const parsed = JSON.parse(plainOut.split('```agent-autoloop\n')[1].split('\n```')[0]);
    assert.equal(parsed.later.length, 2, '非调度且非 PR 审阅/返工规则的 later 应原样保留');
    assert.equal(parsed.timers.length, 1);
  } finally {
    plain.manager.dispose();
  }
});

test('后台 worker 按 applyToBackgroundTasks 接线 billion-context，代理不健康或关闭时自动直连不阻塞', async () => {
  const seen = [];
  const spawnEnvs = [];
  const runCase = async wiringReturn => {
    seen.length = 0;
    spawnEnvs.length = 0;
    const root = mkdtempSync(path.join(tmpdir(), 'console-worker-bc-'));
    execFileSync('git', ['init', root], { stdio: 'ignore' });
    const command = ['/fixture/codex', '--acp'];
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ agents: { codex: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
    const manager = new SchedulingSessionManager({
      cwd: root, archiveRoot: root, hubScheduling: false, backgroundWorker: true,
      spawnFn: (_p, _a, options) => { spawnEnvs.push(options?.env || {}); return fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台完成' } }] }).child; },
    });
    const sessionPlugins = {
      resolveBillionContextWiring: input => { seen.push(input); return wiringReturn; },
    };
    const server = createConsoleServer({ root, rulesFile, projectRoots: [root], hubUrl: 'http://127.0.0.1:1', sessionPlugins }, manager);
    const fetchFn = async (url, init) => {
      const response = await request(server, init.body ? JSON.parse(init.body) : undefined, { url: new URL(url).pathname, method: init.method });
      return { ok: response.status < 400, json: async () => response.body };
    };
    try {
      return await runConsoleWorker({ access: 'edit', command, cwd: root, prompt: '后台任务' }, { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, emit: () => {} });
    } finally {
      manager.dispose();
    }
  };

  // 1) applyToBackgroundTasks 开启且代理健康：以 backgroundTask 身份接线并注入代理 env
  const wiredReply = await runCase({ wired: true, degraded: false, host: 'codex', sessionKind: 'backgroundTask', env: { OPENAI_BASE_URL: 'http://127.0.0.1:19876/v1' } });
  assert.equal(wiredReply, '后台完成');
  assert.equal(seen[0]?.sessionKind, 'backgroundTask');
  assert.equal(spawnEnvs[0]?.OPENAI_BASE_URL, 'http://127.0.0.1:19876/v1');

  // 2) 代理不健康或关闭：降级原样直连，不注入代理 env、不阻塞后台任务
  const degradedReply = await runCase({ wired: false, degraded: true, degradedReason: '代理未就绪', host: 'codex', sessionKind: 'backgroundTask', env: null });
  assert.equal(degradedReply, '后台完成');
  assert.equal(seen[0]?.sessionKind, 'backgroundTask');
  assert.notEqual(spawnEnvs[0]?.OPENAI_BASE_URL, 'http://127.0.0.1:19876/v1');
});

// ─── Job 1B / P1-2：独立后台 worker 进程的 billion-context 接线（懒启动/收养 + 零孤儿回收）───

const bcPidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

async function waitBcPidGone(pid, timeoutMs = 10000) {
  const startedAt = Date.now();
  while (bcPidAlive(pid)) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`代理子进程 ${pid} 未在 ${timeoutMs}ms 内被回收（零孤儿泄漏）`);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

// 假 bili 代理：监听 createProxyManager 下发的 --port，/__bili/health 按状态文件返回（默认 200），
// 启动时把自身 PID 追加进 $AGENT_AUTOLOOP_HOME/bili-pids.log，供测试断言收养不重复 spawn 与零孤儿回收。
function writeFakeBiliProxy(pluginDir) {
  const binDir = path.join(pluginDir, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'bili');
  writeFileSync(binPath, `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
const home = process.env.AGENT_AUTOLOOP_HOME;
try { fs.appendFileSync(path.join(home, 'bili-pids.log'), process.pid + '\\n'); } catch {}
try { fs.appendFileSync(path.join(home, 'bili-ports.log'), port + '\\n'); } catch {}
function currentStatus() {
  try { return Number(JSON.parse(fs.readFileSync(path.join(home, 'bili-status.json'), 'utf8')).status) || 200; } catch { return 200; }
}
http.createServer((req, res) => {
  if (req.url === '/__bili/health') {
    const status = currentStatus();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: status === 200 }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
}).listen(port, '127.0.0.1');
`, { mode: 0o755 });
  fs.chmodSync(binPath, 0o755);
  return binPath;
}

// 「控制台重启前已安装+启用+后台任务开关开启」的落盘配置：新 worker 进程尚未启动任何代理。
function writeBillionContextConfig(pluginDir, overrides = {}) {
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({
    schema: 1,
    installed: true,
    version: '0.1.219',
    consent: { accepted: true, acceptedAt: '2026-01-01T00:00:00.000Z', version: 'v1' },
    enabled: true,
    applyToUserSessions: true,
    applyToBackgroundTasks: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }));
}

function makeBackgroundWorkerFixture(t, { configOverrides = {}, proxyStatus = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-bc-live-'));
  const userCodexHome = path.join(root, 'user-codex');
  mkdirSync(userCodexHome, { recursive: true });
  writeFileSync(path.join(userCodexHome, 'config.toml'), 'model_provider = "relay"\n[model_providers.relay]\nname = "Relay"\nbase_url = "https://api.openai.com/v1"\nwire_api = "responses"\n');
  execFileSync('git', ['init', root], { stdio: 'ignore' });
  const pluginDir = path.join(root, 'plugins', 'billion-context');
  writeBillionContextConfig(pluginDir, configOverrides);
  writeFakeBiliProxy(pluginDir);
  if (proxyStatus) writeFileSync(path.join(root, 'bili-status.json'), JSON.stringify({ status: proxyStatus }));
  const command = ['/fixture/codex', '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { codex: { use: 'console-acp', access: 'edit', command } }, rules: [] }));
  const spawnEnvs = [];
  const manager = new SchedulingSessionManager({
    cwd: root, archiveRoot: root, hubScheduling: false, backgroundWorker: true,
    userCodexHome,
    env: { ...process.env, HOME: root, CODEX_HOME: userCodexHome },
    spawnFn: (_p, _a, options) => { spawnEnvs.push(options?.env || {}); return fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台完成' } }] }).child; },
  });
  // 独立后台 worker 进程：config 不带 sessionPlugins，ConsoleWorkerRequests 必须自建接线服务
  const requests = new ConsoleWorkerRequests(manager, {});
  const config = { root, rulesFile, projectRoots: [root] };
  const pidFile = path.join(root, 'bili-pids.log');
  const portFile = path.join(root, 'bili-ports.log');
  const spawnedPids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  const spawnedProxyOrigins = () => (existsSync(portFile) ? readFileSync(portFile, 'utf8').split('\n').filter(Boolean).map(port => 'http://127.0.0.1:' + Number(port)) : []);
  const runTurn = async () => {
    const requestId = randomUUID();
    const session = await requests.start(config, { requestId, command, cwd: root, prompt: '后台任务' });
    await waitFor(() => manager.list({ id: session.id })[0]?.status === 'idle');
    const finished = requests.finish(requestId);
    // 同一项目同时只允许一个普通会话：本轮收尾即关闭，下一轮才能再开
    await manager.close(session.id).catch(() => {});
    return { requestId, session, finished };
  };
  t.after(async () => {
    try { await requests.close(); } catch { /* 忽略回收异常 */ }
    try { manager.dispose(); } catch { /* 忽略回收异常 */ }
    // 兜底强杀假代理，避免任何用例泄漏的子进程污染后续测试
    for (const pid of spawnedPids()) { try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ } }
    rmSync(root, { recursive: true, force: true });
  });
  return { root, pluginDir, manager, requests, config, spawnEnvs, spawnedPids, spawnedProxyOrigins, runTurn };
}

function assertNoFixtureProxyEnv(env, proxyOrigins, message) {
  const value = String(env?.OPENAI_BASE_URL || '');
  assert.ok(!proxyOrigins.some(origin => value.startsWith(origin + '/bili/')), message);
}

test('P1-2 回归：独立后台 worker 按盘上 installed+enabled 懒启动代理并接线，第二轮收养健康代理不重复 spawn，close 零孤儿回收', async t => {
  const f = makeBackgroundWorkerFixture(t);

  // Case B：代理原本未运行——第一轮接线懒启动代理（<=800ms 活体探测）并按 backgroundTask 注入代理 env
  const first = await f.runTurn();
  assert.equal(first.finished.text, '后台完成');
  assert.match(f.spawnEnvs[0]?.OPENAI_BASE_URL || '', /^http:\/\/127\.0\.0\.1:\d+\/bili\/https:\/\/api\.openai\.com\/v1$/, '后台任务必须接线到真实代理地址 127.0.0.1:<port>/bili/...');
  const pidsAfterFirst = f.spawnedPids();
  assert.equal(pidsAfterFirst.length, 1, '第一轮必须恰好懒启动一个代理子进程');
  assert.ok(bcPidAlive(pidsAfterFirst[0]), '接线完成后代理子进程必须存活');

  // Case A：健康代理已在运行——第二轮接线活体探测后直接收养，绝不重复 spawn、绝不 EADDRINUSE
  const second = await f.runTurn();
  assert.equal(second.finished.text, '后台完成');
  assert.match(f.spawnEnvs[1]?.OPENAI_BASE_URL || '', /^http:\/\/127\.0\.0\.1:\d+\/bili\//, '第二轮仍必须接线到同一代理');
  assert.equal(f.spawnEnvs[1]?.OPENAI_BASE_URL, f.spawnEnvs[0]?.OPENAI_BASE_URL, '收养必须复用同一代理端口');
  assert.deepEqual(f.spawnedPids(), pidsAfterFirst, '收养健康代理时绝不重复 spawn 第二个子进程');

  // close：回收本实例自建的代理子进程，零孤儿；解绑 resolver，close 之后绝不复活再启
  await f.requests.close();
  await waitBcPidGone(pidsAfterFirst[0]);
  assert.equal(f.manager.billionContextWiring, null, 'close 后必须解绑管理器接线 resolver');
  const afterClose = await f.runTurn();
  assert.equal(afterClose.finished.text, '后台完成', 'close 后后台任务仍必须正常直连完成');
  assertNoFixtureProxyEnv(f.spawnEnvs[2], f.spawnedProxyOrigins(), 'close 后绝不注入本实例已回收的代理地址');
  assert.deepEqual(f.spawnedPids(), pidsAfterFirst, 'close 之后绝不再启动代理子进程（零孤儿复活）');
});

test('P1-2 回归：后台 worker 管理器 dispose（runBackgroundWorker 收尾路径）同步回收自建接线服务，代理子进程零孤儿', async t => {
  const f = makeBackgroundWorkerFixture(t);
  await f.runTurn();
  const pids = f.spawnedPids();
  assert.equal(pids.length, 1);
  // runBackgroundWorker 的 finally 只调用 localManager.dispose()：必须连带回收自建接线的代理子进程
  f.manager.dispose();
  for (const pid of pids) await waitBcPidGone(pid);
  assert.equal(f.manager.billionContextWiring, null, 'dispose 后必须解绑接线 resolver');
});

test('P1-2 回归：代理不健康（503）或 applyToBackgroundTasks 关闭时后台 worker 干净降级直连不阻塞，close 零孤儿', async t => {
  // Case C-a：代理返回 503——活体探测捕获 unhealthy，降级原样直连，任务照常完成
  {
    const f = makeBackgroundWorkerFixture(t, { proxyStatus: 503 });
    const done = await f.runTurn();
    assert.equal(done.finished.text, '后台完成', '代理不健康绝不阻塞后台任务');
    assertNoFixtureProxyEnv(f.spawnEnvs[0], f.spawnedProxyOrigins(), '不健康代理绝不注入本实例代理地址');
    const pids = f.spawnedPids();
    await f.requests.close();
    for (const pid of pids) await waitBcPidGone(pid);
  }
  // Case C-b：applyToBackgroundTasks 关闭——后台任务不接线，原样直连
  {
    const f = makeBackgroundWorkerFixture(t, { configOverrides: { applyToBackgroundTasks: false } });
    const done = await f.runTurn();
    assert.equal(done.finished.text, '后台完成');
    assertNoFixtureProxyEnv(f.spawnEnvs[0], f.spawnedProxyOrigins(), 'applyToBackgroundTasks 关闭时绝不注入本实例代理地址');
    const pids = f.spawnedPids();
    await f.requests.close();
    for (const pid of pids) await waitBcPidGone(pid);
  }
});

test('P2-1 回归：真实后台 worker 启用 billion-context 时收到 SIGTERM 不抢杀，ACP 收到 cancel/close 且进程组与代理子进程全回收', { skip: process.platform === 'win32' }, async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-worker-bc-sigterm-'));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const userCodexHome = path.join(root, 'user-codex');
  mkdirSync(userCodexHome, { recursive: true });
  writeFileSync(path.join(userCodexHome, 'config.toml'), 'model_provider = "relay"\n[model_providers.relay]\nname = "Relay"\nbase_url = "https://api.openai.com/v1"\nwire_api = "responses"\n');
  execFileSync('git', ['init', project], { cwd: root, stdio: 'ignore' });
  const pluginDir = path.join(root, 'plugins', 'billion-context');
  writeBillionContextConfig(pluginDir);
  writeFakeBiliProxy(pluginDir);

  const journalFile = path.join(root, 'acp-journal.jsonl');
  const markerFile = path.join(root, 'cmd-marker.log');
  const fakeAcpScript = path.join(root, 'fake-acp-sigterm.mjs');
  writeFileSync(fakeAcpScript, `import { spawn } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [journal, marker] = process.argv.slice(2);
const log = value => appendFileSync(journal, JSON.stringify(value) + '\\n');
const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n');
const respond = (req, result) => send({ id: req.id, result });
let cmd = null;
log({ event: 'started', acpPid: process.pid, openaiBaseUrl: process.env.OPENAI_BASE_URL || null });
createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  log({ method: req.method, id: req.id ?? null });
  switch (req.method) {
    case 'initialize': respond(req, { protocolVersion: 1, agentCapabilities: {} }); break;
    case 'session/new': respond(req, { sessionId: 'bc-sigterm-session' }); break;
    case 'session/set_mode': respond(req, {}); break;
    case 'session/set_config_option': respond(req, { configOptions: [{ id: req.params.configId, currentValue: req.params.value }] }); break;
    case 'session/prompt':
      cmd = spawn(process.execPath, ['-e', \`const fs = require('node:fs'); setInterval(() => fs.appendFileSync(\${JSON.stringify(marker)}, 'tick\\\\n'), 40);\`], { stdio: 'ignore' });
      log({ event: 'prompt-active', cmdPid: cmd.pid });
      break;
    case 'session/cancel':
      respond(req, {});
      break;
    case 'session/close':
      try { cmd?.kill('SIGTERM'); } catch {}
      respond(req, {});
      break;
  }
});
setInterval(() => {}, 1000);
`);

  const command = ['hub-session', 'codex'];
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 'fixture', projectRoots: [project], maxSessions: 6 }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    agents: {
      codex: { use: 'acp', access: 'edit', worker: 'w', model: 'gpt-5', command: [process.execPath, fakeAcpScript, journalFile, markerFile] },
      controlled: { use: 'hub-acp', access: 'edit', worker: 'w', model: 'gpt-5', command },
    },
    rules: [],
  }));

  const pidFile = path.join(root, 'bili-pids.log');
  const readBiliPids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  const readJournal = () => (existsSync(journalFile) ? readFileSync(journalFile, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []);

  const turn = { access: 'edit', command, model: 'gpt-5', cwd: project, prompt: 'keep running until SIGTERM' };
  const worker = spawn(process.execPath, ['scripts/hub-acp-worker.mjs', root, JSON.stringify(turn)], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, HOME: root, CODEX_HOME: userCodexHome, AGENT_AUTOLOOP_HOME: '', AUTOLOOP_CONSOLE_PORT: '1', AUTOLOOP_PROJECT_ROOTS: '' },
  });
  let stdout = '';
  let stderr = '';
  worker.stdout.on('data', chunk => { stdout += String(chunk); });
  worker.stderr.on('data', chunk => { stderr += String(chunk); });
  const workerExit = new Promise(resolve => worker.once('exit', (code, signal) => resolve({ code, signal })));

  t.after(() => {
    try { worker.kill('SIGKILL'); } catch {}
    for (const entry of readJournal()) {
      if (entry.acpPid) {
        try { process.kill(-entry.acpPid, 'SIGKILL'); } catch {}
        try { process.kill(entry.acpPid, 'SIGKILL'); } catch {}
      }
      if (entry.cmdPid) { try { process.kill(entry.cmdPid, 'SIGKILL'); } catch {} }
    }
    for (const pid of readBiliPids()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    rmSync(root, { recursive: true, force: true });
  });

  await waitFor(() => readJournal().some(entry => entry.event === 'prompt-active') && existsSync(markerFile) && readFileSync(markerFile, 'utf8').length > 0 && readBiliPids().length === 1, 10000);
  const started = readJournal().find(entry => entry.event === 'started');
  const active = readJournal().find(entry => entry.event === 'prompt-active');
  const biliPid = readBiliPids()[0];
  assert.match(started?.openaiBaseUrl || '', /^http:\/\/127\.0\.0\.1:\d+\/bili\//, `真实后台 worker 必须已接线健康代理：${started?.openaiBaseUrl}`);
  assert.ok(bcPidAlive(biliPid), '发送 SIGTERM 前代理子进程必须存活');

  worker.kill('SIGTERM');
  const exit = await Promise.race([
    workerExit,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`worker 收到 SIGTERM 后超时未退出\nstdout=${stdout}\nstderr=${stderr}`)), 10000).unref()),
  ]);

  assert.equal(exit.signal, null, `worker 不得被代理钩子抢发 SIGTERM 杀死（stdout=${stdout} stderr=${stderr}）`);
  assert.equal(exit.code, 1, `worker 优雅中止后应返回退出码 1（stdout=${stdout} stderr=${stderr}）`);
  const entries = readJournal();
  assert.ok(entries.some(entry => entry.method === 'session/cancel'), '收到 SIGTERM 后 ACP 必须收到 session/cancel');
  assert.ok(entries.some(entry => entry.method === 'session/close'), '收到 SIGTERM 后 ACP 必须收到 session/close');
  await waitFor(() => !processAlive(started.acpPid) && !processAlive(active.cmdPid), 5000);
  await waitBcPidGone(biliPid, 5000);
  const markerAtExit = readFileSync(markerFile, 'utf8');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(readFileSync(markerFile, 'utf8'), markerAtExit, 'worker 退出后 detached 进程组内命令子进程不得继续写文件');
});

// ---------------------------------------------------------------------------
// §2.2 usage-requests side-channel ledger: counts and accounting state only.
// ---------------------------------------------------------------------------

const LEDGER_KEYS = new Set(['ts', 'outcome', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'cacheWrite5mTokens', 'cacheWrite1hTokens', 'totalTokens', 'reconcileStatus', 'cacheWriteBreakdownPresent',
  'costUsd', 'unpricedReason', 'costSource', 'compacted', 'continued', 'resumed', 'attempt', 'retryCount',
  'durationMs', 'waitMs', 'runId', 'rootRunId', 'nodeId', 'requestId', 'sessionId', 'reworkId', 'acceptanceId']);

function ledgerFixture(t, { stateRoot = null } = {}) {
  const root = stateRoot || mkdtempSync(path.join(tmpdir(), 'console-worker-usage-ledger-'));
  if (!stateRoot) t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const runDir = path.join(root, 'worker', 'runs', '7-1');
  mkdirSync(runDir, { recursive: true });
  const contextFile = path.join(runDir, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [] }));
  const ledgerPath = path.join(root, 'usage-requests.jsonl');
  const readLedger = () => (existsSync(ledgerPath)
    ? readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []);
  return { root, project, contextFile, ledgerPath, readLedger,
    turn: { access: 'edit', command: ['/fixture/claude', '--acp'], cwd: project, prompt: 'SECRET-PROMPT-BODY', contextFile } };
}

test('成功轮写入 usage-requests.jsonl：0600 权限、脱敏计数、零正文泄漏', async t => {
  const f = ledgerFixture(t);
  const client = {
    requestFn: async () => ({
      completedText: 'SECRET-REPLY-BODY',
      billingUsage: { rows: [{ model: 'claude-opus-5-5', usage: { inputTokens: 900, outputTokens: 120, cacheReadTokens: 300, cacheWriteTokens: 0 } }], hubUsage: { input: 900, output: 120, cached: 300, cacheWrite: 0, costUsd: null, unpricedReason: 'reconcile_not_verified' } },
    }),
    emit: () => {},
  };

  assert.equal(await runConsoleWorker(f.turn, client), 'SECRET-REPLY-BODY');

  const rows = f.readLedger();
  assert.equal(rows.length, 1, '成功轮必须留下一条台账记录');
  assert.equal(statSync(f.ledgerPath).mode & 0o777, 0o600, '台账文件权限必须为 0600');
  const row = rows[0];
  assert.equal(row.outcome, 'ok');
  assert.equal(row.inputTokens, 900);
  assert.equal(row.outputTokens, 120);
  assert.equal(row.cacheReadTokens, 300);
  for (const key of Object.keys(row)) assert.ok(LEDGER_KEYS.has(key), `台账不得出现白名单外的键：${key}`);
  const dump = JSON.stringify(row);
  assert.doesNotMatch(dump, /SECRET-PROMPT-BODY|SECRET-REPLY-BODY/);
  assert.doesNotMatch(dump, /"text"|"prompt"|api[_-]?key|secret|password/i);
  assert.doesNotMatch(dump, /\/Users\/|\/home\/|\/private\/|\/var\/|\/tmp\//, '台账不得泄漏个人绝对路径');
});

test('失败轮只透传纯标量脱敏观测，绝不编造费用', async t => {
  const f = ledgerFixture(t);
  const client = {
    requestFn: async () => { throw new Error('SECRET-REPLY-BODY launch failed'); },
    emit: () => {},
  };

  await assert.rejects(runConsoleWorker({ ...f.turn, usage: { input_tokens: 1_000, cache_read_input_tokens: 200, output_tokens: 300 } }, client), /launch failed/);

  const rows = f.readLedger();
  assert.equal(rows.length, 1, '失败轮同样必须留下台账记录');
  const row = rows[0];
  assert.equal(row.outcome, 'failed');
  assert.equal(row.inputTokens, 1_000);
  assert.equal(row.outputTokens, 300);
  assert.equal(row.cacheReadTokens, 200);
  assert.equal(row.costUsd, null, '失败分支绝不编造费用');
  assert.equal(typeof row.unpricedReason, 'string');
  for (const key of Object.keys(row)) assert.ok(LEDGER_KEYS.has(key), `台账不得出现白名单外的键：${key}`);
  const dump = JSON.stringify(row);
  assert.doesNotMatch(dump, /SECRET-REPLY-BODY|SECRET-PROMPT-BODY/);
  assert.doesNotMatch(dump, /"text"|"prompt"|billingUsage|rows/);
});

test('取消轮记录 outcome=cancelled 且仅带纯标量计数', async t => {
  const f = ledgerFixture(t);
  const controller = new AbortController();
  const client = {
    signal: controller.signal,
    requestFn: async endpoint => {
      if (endpoint === '/api/worker-sessions') return { id: 'worker-cancel' };
      controller.abort(new Error('AbortError'));
      throw controller.signal.reason;
    },
    emit: () => {},
  };

  await assert.rejects(runConsoleWorker({ ...f.turn, usage: { input_tokens: 500, output_tokens: 40 } }, client));

  const rows = f.readLedger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'cancelled');
  assert.equal(rows[0].costUsd, null);
  assert.equal(statSync(f.ledgerPath).mode & 0o777, 0o600);
});

test('steer 轮记录 outcome=steer，且不带正文', async t => {
  const f = ledgerFixture(t);
  const client = {
    requestFn: async () => { throw Object.assign(new Error('steered mid-turn'), { steer: true }); },
    emit: () => {},
  };

  await assert.rejects(runConsoleWorker({ ...f.turn, usage: { input_tokens: 700, output_tokens: 90 } }, client), /steered/);

  const rows = f.readLedger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'steer');
  assert.equal(rows[0].inputTokens, 700);
  assert.equal(rows[0].costUsd, null);
  assert.doesNotMatch(JSON.stringify(rows[0]), /mid-turn|SECRET/);
});

test('对账异常轮记录 reconcile_anomaly 并保留 mismatch 状态', async t => {
  const f = ledgerFixture(t);
  // 5m + 1h 与上报的 cache write 总数不一致：数值上不可能，必须记为对账异常。
  const client = {
    requestFn: async () => ({ completedText: 'done', billingUsage: {
      hubUsage: { input: 800, output: 100, cached: 0, cacheWrite: 10, cacheWrite5mTokens: 4, cacheWrite1hTokens: 4, reconcileStatus: 'mismatch' } } }),
    emit: () => {},
  };

  assert.equal(await runConsoleWorker(f.turn, client), 'done');

  const rows = f.readLedger();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'reconcile_anomaly');
  assert.equal(rows[0].reconcileStatus, 'mismatch');
  assert.equal(rows[0].cacheWrite5mTokens, 4);
  assert.equal(rows[0].cacheWrite1hTokens, 4);
  assert.equal(rows[0].costUsd, null);
});

test('缺 5m/1h 细分的轮次保留脱敏计数与 unpricedReason，不伪造细分', async t => {
  const f = ledgerFixture(t);
  const client = {
    requestFn: async () => ({ completedText: 'done', billingUsage: {
      hubUsage: { input: 640, output: 80, cached: 0, cacheWrite: 25, costUsd: null, unpricedReason: 'cache_write_breakdown_missing' } } }),
    emit: () => {},
  };

  assert.equal(await runConsoleWorker(f.turn, client), 'done');

  const rows = f.readLedger();
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.inputTokens, 640);
  assert.equal(row.cacheWriteTokens, 25);
  assert.equal(row.cacheWrite5mTokens, undefined, '缺细分绝不补零伪造');
  assert.equal(row.cacheWrite1hTokens, undefined);
  assert.equal(row.cacheWriteBreakdownPresent, false);
  assert.equal(row.costUsd, null);
  assert.equal(row.unpricedReason, 'cache_write_breakdown_missing');
});

test('受管目录缺失时静默跳过台账，不影响本轮结果', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-no-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  const home = process.env.AGENT_AUTOLOOP_HOME;
  process.env.AGENT_AUTOLOOP_HOME = '';
  t.after(() => { if (home === undefined) delete process.env.AGENT_AUTOLOOP_HOME; else process.env.AGENT_AUTOLOOP_HOME = home; });

  const text = await runConsoleWorker({ access: 'edit', command: ['/fixture/claude'], cwd: project, prompt: 'no root' }, {
    requestFn: async () => ({ completedText: 'ok-without-ledger' }),
    emit: () => {},
  });

  assert.equal(text, 'ok-without-ledger', '台账缺失绝不得反噬业务轮次');
  assert.equal(existsSync(path.join(root, 'usage-requests.jsonl')), false);
});

test('非受管 context 与显式空环境不得写入沙箱外或宿主台账', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-ledger-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = path.join(root, 'host');
  const nested = path.join(root, 'nested', 'one', 'two', 'three');
  mkdirSync(host, { recursive: true });
  mkdirSync(nested, { recursive: true });
  const home = process.env.AGENT_AUTOLOOP_HOME;
  process.env.AGENT_AUTOLOOP_HOME = host;
  t.after(() => { if (home === undefined) delete process.env.AGENT_AUTOLOOP_HOME; else process.env.AGENT_AUTOLOOP_HOME = home; });
  const contextFile = path.join(nested, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [] }));
  const client = { requestFn: async () => ({ completedText: 'ok' }), emit: () => {} };
  const turn = { access: 'edit', command: ['/fixture/claude'], cwd: nested, prompt: 'test', env: {} };
  assert.equal(await runConsoleWorker({ ...turn, contextFile }, client), 'ok');
  assert.equal(existsSync(path.join(root, 'nested', 'usage-requests.jsonl')), false);
  assert.equal(await runConsoleWorker(turn, client), 'ok');
  assert.equal(existsSync(path.join(host, 'usage-requests.jsonl')), false);
});

test('台账写入失败绝不反噬业务轮次', async t => {
  const f = ledgerFixture(t);
  // 把台账路径变成一个文件：appendUsageRequestLedger 内部会抛，worker 必须照常返回。
  mkdirSync(path.join(f.root, 'blocker'), { recursive: true });
  writeFileSync(path.join(f.root, 'usage-requests.jsonl'), '');
  const chmodSync = (await import('node:fs')).chmodSync;
  chmodSync(path.join(f.root, 'usage-requests.jsonl'), 0o400);
  t.after(() => { try { chmodSync(path.join(f.root, 'usage-requests.jsonl'), 0o600); } catch {} });

  const text = await runConsoleWorker(f.turn, { requestFn: async () => ({ completedText: 'survives-ledger-failure' }), emit: () => {} });
  assert.equal(text, 'survives-ledger-failure');
});

// P2-3: real manager + fakeAcp + runConsoleWorker ledger regressions (with real DAG runId correlation).
function usageLedgerFixture(t, { fakeOptions = {} } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-p2-3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', project], { stdio: 'ignore' });
  const mirror = path.join(root, 'mirror');
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const parent = store.createRun({
    project, mirrorPath: mirror, planId: 'p2-3-plan', planDigest: 'p2-3-digest',
    nodeId: ROOT_NODE, role: 'dev', nodes: [], confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
  });
  const node = store.claim(store.createNodeRun(parent.runId, { nodeId: 'usage-obs', role: 'dev' }).runId, { slot: 1 });
  const worktree = path.join(mirror, '.worktrees', `dag-${parent.runId}-slot-1`);
  mkdirSync(path.join(worktree, '.git'), { recursive: true });
  const runDir = path.join(root, 'worker', 'runs', '88-1');
  mkdirSync(runDir, { recursive: true });
  const contextFile = path.join(runDir, 'context.json');
  const dagContext = {
    project, rootRunId: parent.runId, runId: node.runId, nodeId: 'usage-obs', role: 'dev',
    generation: node.generation, attempt: node.attempt, slot: 1, worktree, expectedAdvanceId: node.expectedAdvanceId,
  };
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'dag.p2-3.dev.heavy', detail: JSON.stringify(dagContext) }] }));
  const model = 'claude-opus-5-5';
  const command = ['hub-session', 'claude'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      claude: { worker: 'w', use: 'claude', access: 'edit', model },
      bridge: { worker: 'w', use: 'hub-acp', access: 'edit', command, model },
    },
    rules: [],
  }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    billingByPlatform: { claude: 'pay-as-you-go' }, fullAccessByPlatform: { claude: false },
  }));
  const fake = fakeAcp(fakeOptions);
  const manager = new SchedulingSessionManager({
    cwd: project, archiveRoot: root, hubScheduling: false,
    userCodexHome: path.join(root, 'empty'), spawnFn: () => fake.child,
  });
  t.after(() => manager.dispose());
  const requests = new ConsoleWorkerRequests(manager, { contextFile });
  const ledgerPath = path.join(root, 'usage-requests.jsonl');
  const readLedger = () => (existsSync(ledgerPath)
    ? readFileSync(ledgerPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    : []);
  const requestFn = async (endpoint, body) => {
    if (endpoint === '/api/worker-sessions') return requests.start({ root, rulesFile, projectRoots: [root] }, body);
    if (endpoint === '/api/scheduling-sessions') return manager.list();
    const match = /^\/api\/worker-sessions\/([^/]+)\/(finish|cancel)$/.exec(endpoint);
    return match?.[2] === 'finish' ? requests.finish(match[1]) : requests.cancel(match[1]);
  };
  return {
    root, project, worktree, contextFile, dagContext, model, manager, fake, requestFn, ledgerPath, readLedger,
    turn: { access: 'edit', command, model, cwd: worktree, prompt: 'SECRET-PROMPT-BODY', contextFile },
  };
}

test('P2-3 成功轮：真实 manager 解包 Claude rows 并保留 5m/1h 细分与 runId 关联', async t => {
  const model = 'claude-opus-5-5';
  const f = usageLedgerFixture(t, {
    fakeOptions: {
      sdkMessages: [{
        type: 'assistant',
        message: {
          id: 'msg-p2-3-ok',
          model,
          usage: {
            input_tokens: 120,
            output_tokens: 30,
            cache_read_input_tokens: 80,
            cache_creation_input_tokens: 10,
            cache_creation: { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 },
          },
          content: [{ type: 'text', text: 'P2-3 OK reply' }],
        },
      }],
      promptResponse: {
        _meta: {
          quota: {
            model_usage: [{
              model,
              token_count: {
                inputTokens: 120,
                outputTokens: 30,
                cachedInputTokens: 80,
                cachedWriteTokens: 10,
                totalTokens: 240,
              },
            }],
          },
        },
      },
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P2-3 OK reply' } }],
    },
  });

  assert.equal(await runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }), 'P2-3 OK reply');

  await waitFor(() => f.readLedger().length >= 2, 1000);
  const allRows = f.readLedger();
  const workerRow = allRows.find(line => !line.role);
  const sessionRow = allRows.find(line => line.role === 'worker');
  assert.ok(workerRow, '成功轮必须有 worker 台账行');
  assert.ok(sessionRow, '成功轮必须有会话台账行');

  assert.equal(workerRow.outcome, 'ok');
  assert.equal(workerRow.inputTokens, 120);
  assert.equal(workerRow.outputTokens, 30);
  assert.equal(workerRow.cacheReadTokens, 80);
  assert.equal(workerRow.cacheWriteTokens, 10);
  assert.equal(workerRow.cacheWrite5mTokens, 6);
  assert.equal(workerRow.cacheWrite1hTokens, 4);
  assert.equal(workerRow.reconcileStatus, 'verified');
  assert.equal(workerRow.cacheWriteBreakdownPresent, true);
  assert.equal(workerRow.costUsd, null, '观测台账绝不编造费用');

  assert.equal(workerRow.runId, f.dagContext.runId, 'worker 行必须带真实 runId');
  assert.equal(sessionRow.runId, f.dagContext.runId, '会话行必须带真实 runId');
  assert.equal(workerRow.rootRunId, f.dagContext.rootRunId);
  assert.equal(sessionRow.rootRunId, f.dagContext.rootRunId);
  assert.equal(workerRow.requestId, sessionRow.requestId, '两行 requestId 必须对齐');
  assert.equal(workerRow.sessionId, sessionRow.sessionId, '两行 sessionId 必须对齐');
  assert.ok(workerRow.sessionId && workerRow.requestId);
  for (const key of Object.keys(workerRow)) assert.ok(LEDGER_KEYS.has(key), `台账不得出现白名单外的键：${key}`);
  assert.doesNotMatch(JSON.stringify(allRows), /SECRET-PROMPT-BODY|P2-3 OK reply/);
});

test('P2-3 缺 5m/1h 细分轮：保留 partial/unpricedReason 且不伪造细分', async t => {
  const model = 'claude-opus-5-5';
  const f = usageLedgerFixture(t, {
    fakeOptions: {
      sdkMessages: [{
        type: 'assistant',
        message: {
          id: 'msg-p2-3-missing',
          model,
          usage: {
            input_tokens: 200,
            output_tokens: 40,
            cache_read_input_tokens: 150,
            cache_creation_input_tokens: 20,
          },
          content: [{ type: 'text', text: 'P2-3 missing reply' }],
        },
      }],
      promptResponse: {
        _meta: {
          quota: {
            model_usage: [{
              model,
              token_count: {
                inputTokens: 200,
                outputTokens: 40,
                cachedInputTokens: 150,
                cachedWriteTokens: 20,
                totalTokens: 410,
              },
            }],
          },
        },
      },
      updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'P2-3 missing reply' } }],
    },
  });

  assert.equal(await runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }), 'P2-3 missing reply');

  await waitFor(() => f.readLedger().length >= 2, 1000);
  const allRows = f.readLedger();
  const workerRow = allRows.find(line => !line.role);
  const sessionRow = allRows.find(line => line.role === 'worker');
  assert.ok(workerRow && sessionRow);

  assert.equal(workerRow.outcome, 'reconcile_anomaly', '缺细分轮 worker 行不得记为 outcome=ok');
  assert.equal(workerRow.inputTokens, 200);
  assert.equal(workerRow.outputTokens, 40);
  assert.equal(workerRow.cacheReadTokens, 150);
  assert.equal(workerRow.cacheWriteTokens, 20);
  assert.equal(workerRow.cacheWrite5mTokens, undefined, '缺细分绝不补零伪造');
  assert.equal(workerRow.cacheWrite1hTokens, undefined);
  assert.equal(workerRow.cacheWriteBreakdownPresent, false);
  assert.equal(workerRow.costUsd, null);
  assert.equal(workerRow.unpricedReason, 'reconcile_not_verified');
  assert.equal(workerRow.reconcileStatus, 'partial');

  assert.equal(workerRow.runId, f.dagContext.runId);
  assert.equal(sessionRow.runId, f.dagContext.runId);
  assert.equal(workerRow.requestId, sessionRow.requestId);
  assert.equal(workerRow.sessionId, sessionRow.sessionId);
});

test('P2-3 失败轮：不注入 turn.usage，仍从真实会话观测链路保留脱敏计数', async t => {
  const model = 'claude-opus-5-5';
  const f = usageLedgerFixture(t, {
    fakeOptions: {
      promptError: 'P2-3 failed prompt',
      sdkMessages: [{
        type: 'assistant',
        message: {
          id: 'msg-p2-3-failed',
          model,
          usage: {
            input_tokens: 500,
            output_tokens: 70,
            cache_read_input_tokens: 120,
            cache_creation_input_tokens: 30,
          },
          content: [{ type: 'text', text: 'SECRET-PARTIAL-REPLY' }],
        },
      }],
    },
  });

  // 确认测试不靠人工注入 turn.usage
  assert.equal(f.turn.usage, undefined);
  await assert.rejects(
    runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }),
    /P2-3 failed prompt|worker ended|worker console session/,
  );

  await waitFor(() => f.readLedger().length >= 2, 1000);
  const allRows = f.readLedger();
  const workerRow = allRows.find(line => !line.role);
  const sessionRow = allRows.find(line => line.role === 'worker');
  assert.ok(workerRow && sessionRow);

  assert.equal(workerRow.outcome, 'failed');
  assert.equal(workerRow.inputTokens, 500, '失败轮应从真实会话链路保留 inputTokens');
  assert.equal(workerRow.outputTokens, 70);
  assert.equal(workerRow.cacheReadTokens, 120);
  assert.equal(workerRow.cacheWriteTokens, 30);
  assert.equal(workerRow.costUsd, null);
  assert.equal(typeof workerRow.unpricedReason, 'string');
  assert.equal(workerRow.runId, f.dagContext.runId);
  assert.equal(sessionRow.runId, f.dagContext.runId);
  assert.equal(workerRow.requestId, sessionRow.requestId);
  assert.equal(workerRow.sessionId, sessionRow.sessionId);
  assert.doesNotMatch(JSON.stringify(allRows), /SECRET-PROMPT-BODY|SECRET-PARTIAL-REPLY/);
});

test('P2-3 缓存大于输入（100/10/2000/500）：成功、缺细分、失败三类 run 行计数完整且多消息失败等于整轮合计', async t => {
  const model = 'claude-opus-5-5';
  // 1) 单消息成功（带 5m/1h 细分）
  {
    const f = usageLedgerFixture(t, {
      fakeOptions: {
        sdkMessages: [{ type: 'assistant', message: { id: 'msg-big-ok', model,
          usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500,
            cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 100 } },
          content: [{ type: 'text', text: 'ok' }] } }],
        promptResponse: { _meta: { quota: { model_usage: [{ model, token_count: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 2000, cachedWriteTokens: 500, totalTokens: 2610 } }] } } },
        updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }],
      },
    });
    assert.equal(await runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }), 'ok');
    await waitFor(() => f.readLedger().length >= 2, 1000);
    const runRow = f.readLedger().find(line => !line.role);
    assert.equal(runRow.outcome, 'ok');
    assert.equal(runRow.inputTokens, 100);
    assert.equal(runRow.outputTokens, 10);
    assert.equal(runRow.cacheReadTokens, 2000);
    assert.equal(runRow.cacheWriteTokens, 500);
    assert.equal(runRow.cacheWrite5mTokens, 400);
    assert.equal(runRow.cacheWrite1hTokens, 100);
    assert.equal(runRow.costUsd, null);
  }
  // 2) 单消息缺 5m/1h 细分
  {
    const f = usageLedgerFixture(t, {
      fakeOptions: {
        sdkMessages: [{ type: 'assistant', message: { id: 'msg-big-nb', model,
          usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 },
          content: [{ type: 'text', text: 'ok-nb' }] } }],
        promptResponse: { _meta: { quota: { model_usage: [{ model, token_count: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 2000, cachedWriteTokens: 500, totalTokens: 2610 } }] } } },
        updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok-nb' } }],
      },
    });
    assert.equal(await runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }), 'ok-nb');
    await waitFor(() => f.readLedger().length >= 2, 1000);
    const runRow = f.readLedger().find(line => !line.role);
    assert.equal(runRow.outcome, 'reconcile_anomaly');
    assert.equal(runRow.inputTokens, 100);
    assert.equal(runRow.outputTokens, 10);
    assert.equal(runRow.cacheReadTokens, 2000);
    assert.equal(runRow.cacheWriteTokens, 500);
    assert.equal(runRow.reconcileStatus, 'partial');
    assert.equal(runRow.cacheWriteBreakdownPresent, false);
    assert.equal(runRow.costUsd, null);
  }
  // 3) 单消息与多消息失败（cached+cacheWrite > input）
  {
    const f = usageLedgerFixture(t, {
      fakeOptions: {
        promptError: 'big cache multi failed',
        sdkMessages: [
          { type: 'assistant', message: { id: 'msg-big-fail-a', model,
            usage: { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 2000, cache_creation_input_tokens: 500 } } },
          { type: 'assistant', message: { id: 'msg-big-fail-b', model,
            usage: { input_tokens: 7, output_tokens: 20, cache_read_input_tokens: 2500, cache_creation_input_tokens: 60 } } },
        ],
      },
    });
    await assert.rejects(runConsoleWorker(f.turn, { requestFn: f.requestFn, pollMs: 1, emit: () => {} }), /big cache multi failed|worker/);
    await waitFor(() => f.readLedger().length >= 3, 1000);
    const runRow = f.readLedger().find(line => !line.role);
    assert.equal(runRow.outcome, 'failed');
    assert.equal(runRow.inputTokens, 107);
    assert.equal(runRow.outputTokens, 30);
    assert.equal(runRow.cacheReadTokens, 4500);
    assert.equal(runRow.cacheWriteTokens, 560);
    assert.equal(runRow.costUsd, null);
  }
});

test('#1655 workerReceiptRepair 独立短时限预算：与主任务 180 分钟墙钟解耦，超短时限即中止且不影响普通业务轮', async () => {
  const {
    DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS,
    MAX_RECEIPT_REPAIR_TIMEOUT_MS,
    workerReceiptRepairTimeoutMs,
  } = await import('../src/console-acp-worker.mjs');

  assert.equal(DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS, 180_000, '回执补修默认短时限为 3 分钟（远小于全局 180 分钟上限）');
  assert.ok(DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS < 180 * 60_000, '回执补修预算必须与 180 分钟主任务上限解耦');
  assert.equal(workerReceiptRepairTimeoutMs({}), DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS);
  assert.equal(workerReceiptRepairTimeoutMs({ AUTOLOOP_RECEIPT_REPAIR_TIMEOUT_MS: '45000' }), 45_000);
  assert.equal(workerReceiptRepairTimeoutMs({ AUTOLOOP_RECEIPT_REPAIR_TIMEOUT_MS: String(180 * 60_000) }), MAX_RECEIPT_REPAIR_TIMEOUT_MS, '即使 env 配超大值也受短时限上限封顶，绝不放大成 180 分钟');
  assert.equal(workerReceiptRepairTimeoutMs({ AUTOLOOP_RECEIPT_REPAIR_TIMEOUT_MS: 'invalid' }), DEFAULT_RECEIPT_REPAIR_TIMEOUT_MS);
  assert.equal(workerReceiptRepairTimeoutMs({}, 60_000), 60_000);

  // 端到端：第 1 轮普通业务（耗时 > receiptRepairTimeoutMs）正常完成不受短时限误杀；
  // 第 2 轮 workerReceiptRepair 挂起时在独立短时限内超时中止并释放会话
  const f = workerFixture(index => (index === 0
    ? { loadSession: true, promptDelayMs: 120, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: brokenReply } }] }
    : { loadSession: true, promptDelayMs: 5_000, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: fixedReply } }] }));
  const output = [];
  try {
    const firstText = await runConsoleWorker(f.turn, { ...f.client, pollMs: 10, receiptRepairTimeoutMs: 60, emit: value => output.push(value) });
    assert.equal(firstText, brokenReply, '普通业务轮不得受 workerReceiptRepair 短时限误杀');
    const session = output.at(-1).session;
    const startedAt = Date.now();
    await assert.rejects(
      runConsoleWorker(
        { ...f.turn, session, resume: session, prompt: repairPrompt('不是合法的 JSON') },
        { ...f.client, pollMs: 10, receiptRepairTimeoutMs: 60, emit: () => {} },
      ),
      /receipt repair timed out|timed out|abort/i,
      '轻量无工具补修轮必须在独立短时限内中止',
    );
    assert.ok(Date.now() - startedAt < 2_500, '独立短时限应快速收敛而非等待主任务长超时');
    assert.equal(f.manager.list().length, 0, '补修轮超时后必须清理会话');
  } finally {
    f.manager.dispose();
  }

  // 直接校验 ConsoleWorkerRequests 对 workerReceiptRepair 注入独立短时限并按时中止信号
  const { ConsoleWorkerRequests } = await import('../src/console-acp-worker.mjs');
  const starts = [];
  const fakeManager = {
    start: async opts => {
      starts.push(opts);
      return { id: `sess-${starts.length}`, sessionId: `acp-${starts.length}`, status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: brokenReply }] };
    },
    list: () => starts.map((_, idx) => ({ id: `sess-${idx + 1}`, sessionId: `acp-${idx + 1}`, status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: brokenReply }] })),
    close: async () => ({}),
  };
  const f2 = workerFixture();
  try {
    const reqs = new ConsoleWorkerRequests(fakeManager, { receiptRepairTimeoutMs: 50 });
    const config = { root: f2.root, rulesFile: path.join(f2.root, 'rules.json'), projectRoots: [f2.root] };
    const req1 = randomUUID();
    await reqs.start(config, { requestId: req1, command: f2.turn.command, model: f2.turn.model, cwd: f2.turn.cwd, prompt: 'normal work' });
    assert.equal(starts[0].workerReceiptRepair, false);
    assert.equal(starts[0].workerReceiptRepairTimeoutMs, undefined, '普通业务轮不得绑定短时限');
    reqs.finish(req1);

    const req2 = randomUUID();
    await reqs.start(config, { requestId: req2, command: f2.turn.command, model: f2.turn.model, cwd: f2.turn.cwd, resume: req1, prompt: repairPrompt('不是合法的 JSON') });
    assert.equal(starts[1].workerReceiptRepair, true);
    assert.equal(starts[1].workerReceiptRepairTimeoutMs, 50);
    await waitFor(() => starts[1].workerSignal.aborted, 1_000);
    assert.match(String(starts[1].workerSignal.reason?.message || starts[1].workerSignal.reason), /receipt repair timed out/);
    assert.throws(() => reqs.finish(req2), /receipt repair timed out/);
    await reqs.cancel(req2);
  } finally {
    f2.manager.dispose();
  }
});
