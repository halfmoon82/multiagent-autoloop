import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, ALLOW_ONCE, waitFor } from './fake-acp.mjs';
import { runConsoleWorker } from '../src/console-acp-worker.mjs';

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

for (const ending of ['end_turn', 'cancelled', 'error', 'timeout']) {
  test(`console worker reports ${ending} and closes its session; never treats a partial response as success`, async () => {
    const calls = []; const output = [];
    const fetchFn = async (url, options) => {
      calls.push({ url, options });
      let body;
      if (url.endsWith('/api/worker-sessions')) body = { id: 'worker-1' };
      else if (url.endsWith('/finish')) body = { text: 'fixture answer' };
      else if (url.endsWith('/cancel')) body = {};
      else body = [{ id: 'worker-1', status: ending === 'error' ? 'error' : ending === 'timeout' ? 'running' : 'idle', stopReason: ending,
        error: ending === 'error' ? 'agent failed' : null, messages: [{ role: 'agent', text: 'fixture answer' }] }];
      return { ok: true, json: async () => body };
    };
    const run = runConsoleWorker({ access: 'edit', command: ['/fixture/codebuddy', '--acp'], cwd: '/fixture/project', prompt: 'fixture' }, {
      consoleUrl: 'http://127.0.0.1:50761', fetchFn, emit: entry => output.push(entry), timeoutMs: 0, pollMs: 0,
    });
    if (ending === 'end_turn') {
      assert.equal(await run, 'fixture answer');
      assert.equal(output.at(-1).finished, true);
    } else {
      await assert.rejects(run, ending === 'error' ? /agent failed/ : ending === 'timeout' ? /timed out/ : /completed text/);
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
  const command = ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'default'];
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
    assert.deepEqual(spawned, ['/opt/bin/codebuddy', ['--acp', '--permission-mode', 'default', '--model', 'metadata-model']]);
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
    client: { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 1, timeoutMs: 1000, emit: () => {} } };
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
  const f = workerFixture(index => ({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: index ? fixedReply : brokenReply } }],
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
    await assert.rejects(runConsoleWorker({ ...f.turn, resume: session, prompt: 'repeat the business' }, f.client), /receipt|回执|resume/);
    await assert.rejects(runConsoleWorker({ ...f.turn, resume: randomUUID(), prompt }, f.client), /receipt|回执|resume/);
    assert.equal(f.fakes.length, 2, 'invalid resume must not run business');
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
