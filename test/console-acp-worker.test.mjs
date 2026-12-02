import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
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
  mkdirSync(path.join(root, '.git'));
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
      else if (url.endsWith('/close')) body = {};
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
    assert.equal(calls.at(-1).url, 'http://127.0.0.1:50761/api/scheduling-sessions/worker-1/close');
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
    const response = await post({ command, model: 'metadata-model', cwd: project, prompt: 'fixture development task' });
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
      const rejected = await post({ command, model: 'metadata-model', cwd: project, prompt: 'fixture', ...patch });
      assert.equal(rejected.status, 400, JSON.stringify(patch));
    }
    for (const guard of [{ headers: { origin: 'https://foreign.example' } }, { headers: { 'x-console-request': '' } }, { headers: { 'x-forwarded-for': '127.0.0.1' } }, { remoteAddress: '192.0.2.1' }]) {
      assert.equal((await request(server, { command, model: 'metadata-model', cwd: project, prompt: 'fixture' }, guard)).status, 403);
    }
  } finally { manager.dispose(); }
});

test('worker mode readback mismatch fails before any prompt reaches ACP', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-worker-mode-'));
  mkdirSync(path.join(root, '.git'));
  const fake = fakeAcp({ modeMismatch: true });
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, hubScheduling: false, spawnFn: () => fake.child });
  try {
    await assert.rejects(manager.start({ kind: 'normal', project: root, prompt: 'fixture', workerLaunch: { use: 'acp', command: ['/fixture/codebuddy', '--acp'], label: 'fixture' } }), /default/);
    assert.equal(fake.requests.some(item => item.method === 'session/prompt'), false);
  } finally { manager.dispose(); }
});
