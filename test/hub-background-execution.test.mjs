import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildCoordExecutors } from '../src/session-execution.mjs';
import { runBackgroundWorker } from '../src/hub-acp-worker.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, ALLOW_ONCE } from './fake-acp.mjs';
import { hubWorkerPluginSource } from '../src/console-acp-plugin.mjs';

test('scheduling executors use a Hub-owned backend for all supported platforms', () => {
  for (const agent of [
    { use: 'codex', worker: 'w', access: 'edit', model: 'model-a' },
    { use: 'claude', worker: 'w', access: 'edit', model: 'model-b' },
    { use: 'acp', worker: 'w', access: 'edit', command: ['/fixture/agy', 'acp'], model: 'gemini-high' },
  ]) {
    const raw = { agents: { selected: agent }, rules: [{ when: { types: ['scheduling.message'] }, to: 'selected' }] };
    const settings = { enabled: false, platforms: {}, roles: { coord: { primary: 'selected', fallback: 'selected' } }, sessions: { coord: { tier: 'standard' } } };
    const next = buildCoordExecutors(raw, settings);
    const executor = next.agents[next.rules[0].to];
    assert.equal(executor.use, 'hub-acp');
    assert.deepEqual(executor.command, ['hub-session', 'selected']);
  }
});

test('Hub plugin preserves launch context and returns failure instead of false success', async () => {
  const source = hubWorkerPluginSource({ node: '/fixture/node', script: '/fixture/hub-worker.mjs', root: '/fixture/runtime' });
  const plugin = (await import(`data:text/javascript,${encodeURIComponent(source)}`)).default;
  const turn = { command: ['hub-session', 'fixture'], cwd: '/fixture/project', prompt: 'fixture' };
  assert.deepEqual(plugin.command(turn), ['/fixture/node', '/fixture/hub-worker.mjs', '/fixture/runtime', JSON.stringify(turn)]);
  assert.equal(plugin.read('{"finished":true,"text":"ok"}\n', 0, '').text, 'ok');
  assert.ok(plugin.read('{"finished":false}\n', 1, 'failed').error);
});

test('installed upstream accepts a hub-acp executor in an isolated rules draft', { skip: !process.env.AUTOLOOP_UPSTREAM_APP }, t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-upstream-check-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'rules.json');
  writeFileSync(file, JSON.stringify({ sources: { local: { name: 'local' } }, agents: {
    fixture: { name: 'fixture', use: 'hub-acp', worker: 'w', access: 'edit', command: ['hub-session', 'codex'] },
  }, rules: [], channels: {} }));
  const cli = path.join(process.env.AUTOLOOP_UPSTREAM_APP, 'bin', 'agent-autoloop.ts');
  const output = execFileSync(process.execPath, [cli, 'check', file], {
    cwd: root, encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, HOME: root },
  });
  assert.match(output, /规则没问题/);
});

test('Hub worker executes and returns its receipt without a console HTTP session', async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-worker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
  const command = ['hub-session', 'fixture'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {
    fixture: { use: 'acp', access: 'edit', worker: 'w', command: [process.execPath] },
    controlled: { use: 'hub-acp', access: 'edit', worker: 'w', command },
  }, rules: [] }));
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture receipt' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false, spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const emitted = [];
  const text = await runBackgroundWorker({ access: 'edit', command, cwd: root, prompt: 'fixture' }, {
    config: { root, rulesFile, projectRoots: [root] }, manager, pollMs: 1, emit: value => emitted.push(value),
  });
  assert.equal(text, 'fixture receipt');
  assert.equal(emitted.at(-1).finished, true);
  assert.equal(manager.list().length, 0);
});

test('background worker rejects an unresolved owner permission instead of waiting for a console card', async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-worker-permission-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
  const command = ['hub-session', 'fixture'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {
    fixture: { use: 'acp', access: 'edit', worker: 'w', command: [process.execPath] },
    controlled: { use: 'hub-acp', access: 'edit', worker: 'w', command },
  }, rules: [] }));
  const fake = fakeAcp({ waitForPermissions: true,
    permissions: [{ toolCall: { toolCallId: 'one', kind: 'other', title: 'unknown' }, options: ALLOW_ONCE }],
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture receipt' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false, spawnFn: () => fake.child, backgroundWorker: true });
  t.after(() => manager.dispose());
  await assert.rejects(runBackgroundWorker({ access: 'edit', command, cwd: root, prompt: 'fixture' }, {
    config: { root, rulesFile, projectRoots: [root] }, manager, pollMs: 1, emit: () => {},
  }), /background.*permission/i);
  assert.deepEqual(fake.outcomes['perm-0'], { outcome: 'selected', optionId: 'deny' });
});

test('background ACP startup timeout prevents a late task prompt', async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-worker-timeout-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
  const command = ['hub-session', 'fixture'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: {
    fixture: { use: 'acp', access: 'edit', worker: 'w', command: [process.execPath] },
    controlled: { use: 'hub-acp', access: 'edit', worker: 'w', command },
  }, rules: [] }));
  const fake = fakeAcp({ initializeDelayMs: 200, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'late' } }] });
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false, spawnFn: () => fake.child, backgroundWorker: true });
  t.after(() => manager.dispose());
  await assert.rejects(runBackgroundWorker({ access: 'edit', command, cwd: root, prompt: 'fixture' }, {
    config: { root, rulesFile, projectRoots: [root] }, manager, requestTimeoutMs: 30, createTimeoutMs: 30, pollMs: 1, emit: () => {},
  }), /timeout|timed out/i);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(fake.requests.some(item => item.method === 'session/prompt'), false);
});

test('background scheduling validates a persisted parent binding and rejects a closed parent', async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-parent-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', root], { cwd: root, stdio: 'ignore' });
  const parent = '12345678-1234-4234-8234-123456789012';
  const archive = path.join(root, 'runtime', 'console-sessions');
  mkdirSync(archive, { recursive: true });
  writeFileSync(path.join(archive, `${parent}.workspace.json`), JSON.stringify({ project: root, cwd: root }));
  const state = { sessionId: parent, subject: `scheduling:${parent}`, lastEventId: 1 };
  writeFileSync(path.join(archive, `${parent}.hub.json`), JSON.stringify(state));
  const fake = fakeAcp();
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: path.join(root, 'runtime'), hubScheduling: false, backgroundWorker: true, spawnFn: () => fake.child });
  t.after(() => manager.dispose());
  const session = await manager.start({ kind: 'normal', project: root, prompt: 'fixture', workerLaunch: { use: 'acp', command: [process.execPath] }, workerParent: parent });
  await manager.close(session.id);
  writeFileSync(path.join(archive, `${parent}.hub.json`), JSON.stringify({ ...state, closed: true }));
  await assert.rejects(manager.start({ kind: 'normal', project: root, prompt: 'fixture', workerLaunch: { use: 'acp', command: [process.execPath] }, workerParent: parent }), /项目绑定不一致/);
});

test('Hub worker CLI starts a fake ACP process without a running console', t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/hub-worker-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project);
  execFileSync('git', ['init', project], { cwd: root, stdio: 'ignore' });
  const command = ['hub-session', 'fixture'];
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 'fixture', projectRoots: [project], maxSessions: 6 }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {
    fixture: { use: 'acp', access: 'edit', worker: 'w', model: 'fixture-model', command: [process.execPath, path.resolve('test/fixtures/hub-fake-acp.mjs')] },
    controlled: { use: 'hub-acp', access: 'edit', worker: 'w', model: 'fixture-model', command },
  }, rules: [] }));
  const turn = { access: 'edit', command, model: 'fixture-model', cwd: project, prompt: 'fixture' };
  const output = execFileSync(process.execPath, ['scripts/hub-acp-worker.mjs', root, JSON.stringify(turn)], {
    cwd: path.resolve('.'), encoding: 'utf8', timeout: 10000,
    env: { ...process.env, AGENT_AUTOLOOP_HOME: '', AUTOLOOP_CONSOLE_PORT: '1', AUTOLOOP_PROJECT_ROOTS: '' },
  });
  const messages = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(messages.at(-1).text, 'background receipt');
  assert.equal(messages.at(-1).finished, true);
  assert.equal(existsSync(path.join(root, 'console-sessions')), false);
});
