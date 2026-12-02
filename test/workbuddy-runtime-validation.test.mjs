import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests } from '../src/console-acp-worker.mjs';
import { readPlatformModels, sessionLaunch, sessionPlatforms } from '../src/platform-models.mjs';
import { assignmentReason, buildAdminPlatformPage } from '../mobile/src/core/admin.mjs';
import { buildNewSessionForm } from '../mobile/src/features/sessions/index.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const models = ['deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3.1-pro'];
const catalog = { acp: () => [...models, 'gpt-6.1-sol'] };
const probe = () => ({ executable: true, authStatus: 'unknown', sessionAdapter: 'verified-acp' });
function fixture(t) {
  mkdirSync('test-results', { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/workbuddy-'));
  const cli = path.join(root, 'cli.mjs');
  // Discovery is allowed to initialize, never to send an inference prompt.
  writeFileSync(cli, `process.stdin.on('data', b => { for (const line of b.toString().trim().split('\\n')) { const r=JSON.parse(line); if(r.method==='session/prompt') process.exit(9); process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:r.id,result:{protocolVersion:1}})+'\\n'); } });`);
  mkdirSync(path.join(root, '.git'));
  const agent = { name: 'WorkBuddy', use: 'console-acp', access: 'edit', command: [process.execPath, cli, '--acp', '--permission-mode', 'default'], model: 'gpt-6.1-sol' };
  const rules = { agents: { workbuddy: agent }, rules: [] };
  for (const [i, tier] of ['light', 'standard', 'heavy'].entries()) rules.agents[`workbuddy-tier-${tier}`] = { ...agent, model: models[i] };
  const config = { root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root] };
  writeFileSync(config.rulesFile, JSON.stringify(rules));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: true, platforms: { workbuddy: { light: models[0], standard: models[1], heavy: models[2] } }, sessions: { normal: { platform: 'workbuddy', tier: 'light' }, design: { platform: 'workbuddy', tier: 'standard' } } }));
  let at = new Date('2026-12-02T00:00:00Z');
  let next = {};
  const fakes = [];
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, now: () => at,
    sessionLaunch: (kind, platform) => sessionLaunch(config, kind, platform),
    spawnFn: () => { if (next.spawnError) throw new Error('fixture spawn failed'); const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } }], ...next }); fakes.push(fake); return fake.child; } });
  t.after(async () => { for (const session of manager.list()) await manager.close(session.id); manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const data = () => readPlatformModels(config, { catalog, probe, now: () => at });
  return { root, cli, config, rules, manager, fakes, data,
    advance: ms => { at = new Date(at.getTime() + ms); }, next: value => { next = value; },
    save: () => writeFileSync(config.rulesFile, JSON.stringify(rules)),
    start: (kind = 'normal') => manager.start({ kind, project: root, platform: 'workbuddy', prompt: 'fixture prompt' }),
    done: async session => { await waitFor(() => ['idle', 'error'].includes(manager.list().find(s => s.id === session.id)?.status)); return manager.list().find(s => s.id === session.id); },
  };
}

test('unknown console ACP is explicitly selectable on shared API and admin without claiming authentication', async t => {
  const f = fixture(t);
  const platform = f.data().platforms[0];
  assert.equal(platform.authStatus, 'unknown');
  assert.equal(platform.availability, 'unknown');
  assert.equal(sessionPlatforms(f.config, { catalog, probe })[0]?.id, 'workbuddy');
  assert.equal(assignmentReason(platform, 'normal', { platforms: { workbuddy: platform.tiers } }), '');
  const mobile = buildAdminPlatformPage(f.data()).platforms[0];
  assert.equal(assignmentReason(mobile, 'design', { platforms: { workbuddy: platform.tiers } }), '');
  const form = buildNewSessionForm({ platforms: sessionPlatforms(f.config, { catalog, probe }) });
  assert.match(form.platformOptions.find(item => item.id === 'workbuddy').label, /未知/);
  for (const kind of ['normal', 'design']) assert.equal((await sessionLaunch(f.config, kind, 'workbuddy')).platform, 'workbuddy');
});

test('successful text prompt records exact model with expiry; no whole-platform or other-tier green', async t => {
  const f = fixture(t);
  const session = await f.start();
  const done = await f.done(session);
  assert.equal(done.reportedModel, models[0]);
  const platform = f.data().platforms[0];
  assert.equal(platform.authStatus, 'unknown');
  assert.equal(platform.availability, 'unknown', 'the untested base model is still unknown');
  const proof = platform.runtimeValidation.models[models[0]];
  assert.equal(proof.status, 'recent-success');
  assert.equal(proof.source, 'server-acp-prompt');
  assert.equal(proof.requestedModel, models[0]);
  assert.equal(proof.reportedModel, models[0]);
  assert.ok(Date.parse(proof.expiresAt) > Date.parse(proof.verifiedAt));
  assert.equal(platform.runtimeValidation.models[models[1]].status, 'unverified');
  assert.equal(platform.runtimeValidation.models[models[2]].status, 'unverified');
  assert.equal(platform.runtimeValidation.models['gpt-6.1-sol'].status, 'unverified');
  const directory = path.join(f.root, 'acp-runtime-validation');
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  for (const file of readdirSync(directory)) assert.equal(statSync(path.join(directory, file)).mode & 0o777, 0o600);
});

test('runtime success expires and remains eligible for explicit retry', async t => {
  const f = fixture(t); await f.done(await f.start());
  f.advance(7 * 60 * 60_000);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'expired');
  assert.equal(sessionPlatforms(f.config, { catalog, probe })[0]?.id, 'workbuddy');
});

for (const [name, outcome] of [['error', { promptError: 'fixture server error' }], ['cancelled', { stopReason: 'cancelled' }], ['empty', { updates: [] }]]) {
  test(`${name} prompt invalidates old success`, async t => {
    const f = fixture(t); const first = await f.start(); await f.done(first); await f.manager.close(first.id);
    f.advance(1000); f.next(outcome); await f.done(await f.start());
    assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
  });
}

test('authentication error invalidates successes of other exact models', async t => {
  const f = fixture(t); const first = await f.start(); await f.done(first); await f.manager.close(first.id);
  f.advance(1000); f.next({ promptError: 'Authentication failed: please login' }); await f.done(await f.start('design'));
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

for (const change of ['command', 'CLI', 'model']) test(`${change} change invalidates runtime evidence`, async t => {
  const f = fixture(t); await f.done(await f.start());
  if (change === 'CLI') writeFileSync(f.cli, `${readFileSync(f.cli, 'utf8')}\n// upgrade\n`);
  if (change === 'command') f.rules.agents.workbuddy.command.push('--fixture-change');
  if (change === 'model') f.rules.agents.workbuddy.model = 'different-default';
  f.save();
  assert.notEqual(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'recent-success');
});

for (const response of [{ newModel: 'alias-model' }, { modelMismatch: true }]) test(`ACP reported mismatch blocks prompt (${JSON.stringify(response)})`, async t => {
  const f = fixture(t); f.next(response);
  await assert.rejects(f.start(), /模型/);
  assert.equal(f.fakes[0].requests.some(r => r.method === 'session/prompt'), false);
  assert.equal(f.manager.list().length, 0);
});

test('normal default and design plan then approved default preserve guards and per-model evidence', async t => {
  const f = fixture(t);
  const normal = await f.start(); await f.done(normal);
  assert.equal(f.fakes[0].requests.find(r => r.method === 'session/set_mode').params.modeId, 'default');
  const design = await f.start('design'); await f.done(design);
  assert.equal(f.fakes[1].requests.find(r => r.method === 'session/set_mode').params.modeId, 'plan');
  await f.manager.approvePlan(design.id);
  assert.equal(f.fakes[1].requests.filter(r => r.method === 'session/set_mode').at(-1).params.modeId, 'default');
  await f.manager.send(design.id, 'fixture approved'); await f.done(design);
  await waitFor(() => f.fakes[1].requests.filter(r => r.method === 'session/set_mode').length >= 4);
  assert.equal(f.fakes[1].requests.filter(r => r.method === 'session/set_mode').at(-1).params.modeId, 'default');
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'recent-success');
});

test('registered Hub worker and ordinary session share trusted records, ignoring body proof fields', async t => {
  const f = fixture(t);
  const requests = new ConsoleWorkerRequests(f.manager);
  const agent = f.rules.agents['workbuddy-tier-heavy'];
  const body = { requestId: randomUUID(), cwd: f.root, command: agent.command, model: agent.model, prompt: 'fixture', runtimeValidation: { status: 'recent-success' }, reportedModel: models[0] };
  f.next({ promptError: 'fixture failure' });
  const failed = await requests.start(f.config, body); await f.done(failed);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[2]].status, 'failed');
  await requests.cancel(body.requestId);
  f.advance(1000); f.next({});
  const session = await requests.start(f.config, { ...body, requestId: randomUUID() }); await f.done(session);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[2]].status, 'recent-success');
});

test('spawn failure replaces previous success before a process exists', async t => {
  const f = fixture(t); const first = await f.start(); await f.done(first); await f.manager.close(first.id);
  f.advance(1000); f.next({ spawnError: true });
  await assert.rejects(f.start(), /spawn failed/);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

test('closing an in-flight attempt clears old green immediately', async t => {
  const f = fixture(t); const first = await f.start(); await f.done(first); await f.manager.close(first.id);
  f.advance(1000); f.next({ promptDelayMs: 50 }); const second = await f.start();
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'pending');
  await f.manager.close(second.id);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
  await new Promise(resolve => setTimeout(resolve, 60));
});

function request(server, method, url, body, headers = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, { url, method, headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-console-request': '1', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
  return new Promise(resolve => {
    let status;
    server.emit('request', req, { writeHead(code) { status = code; }, end(text) { resolve({ status, body: JSON.parse(text) }); } });
  });
}

test('HTTP discovery matches launch eligibility and HTTP proof fields cannot mark a failed prompt successful', async t => {
  const f = fixture(t);
  const deviceAuth = createDeviceStore({ file: path.join(f.root, 'fixture-device-auth.json') });
  const binding = deviceAuth.createBinding();
  const bound = deviceAuth.bindDevice({ token: binding.token, name: 'fixture', platform: 'Android' });
  const server = createConsoleServer({ ...f.config, deviceAuth, platformCatalog: catalog, hubUrl: 'http://127.0.0.1:1' }, f.manager);
  const admin = await request(server, 'GET', '/api/admin/platform-models');
  const choices = await request(server, 'GET', '/api/session-platforms');
  assert.equal(admin.status, 200); assert.equal(choices.status, 200);
  assert.deepEqual(choices.body.platforms.map(p => p.id), admin.body.platforms.filter(p => p.sessionSelectable).map(p => p.id));
  const mobile = await request(server, 'GET', '/api/mobile/session-platforms', undefined, { 'x-device-token': bound.deviceToken, 'x-forwarded-proto': 'https' });
  assert.equal(mobile.status, 200, JSON.stringify(mobile.body));
  assert.deepEqual(mobile.body.platforms.map(p => [p.id, p.availability, p.authStatus]), choices.body.platforms.map(p => [p.id, p.availability, p.authStatus]));
  f.next({ promptError: 'fixture failure' });
  const response = await request(server, 'POST', '/api/scheduling-sessions', { kind: 'normal', project: f.root, platform: 'workbuddy', prompt: 'fixture',
    runtimeValidation: { status: 'recent-success', reportedModel: models[0] }, workerLaunch: { use: 'codex' }, reportedModel: models[0] });
  assert.equal(response.status, 201, JSON.stringify(response.body)); await f.done(response.body);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
  const imported = await request(server, 'POST', '/api/admin/runtime-validation', { status: 'recent-success' });
  assert.equal(imported.status, 404);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

test('subsequent turns recheck ACP model before prompt and clear previous success on mismatch', async t => {
  const f = fixture(t); const first = await f.start(); await f.done(first);
  f.fakes[0].reportModel('different-model');
  await f.manager.send(first.id, 'fixture followup'); await f.done(first);
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 1);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

test('generated tier command model shares evidence without relying on agent.model metadata', async t => {
  const f = fixture(t);
  const agent = f.rules.agents['workbuddy-tier-heavy'];
  agent.command = [...agent.command, '--model', models[2]]; delete agent.model; f.save();
  const requests = new ConsoleWorkerRequests(f.manager);
  const session = await requests.start(f.config, { requestId: randomUUID(), command: agent.command, cwd: f.root, prompt: 'fixture' });
  await f.done(session);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[2]].status, 'recent-success');
});

test('base-model success makes only the base runtime available while authentication stays unknown', async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'platform-models.json');
  const settings = JSON.parse(readFileSync(file, 'utf8')); delete settings.platforms.workbuddy; writeFileSync(file, JSON.stringify(settings));
  await f.done(await f.start());
  const platform = f.data().platforms[0];
  assert.equal(platform.availability, 'available'); assert.equal(platform.authStatus, 'unknown');
  assert.equal(platform.runtimeValidation.models['gpt-6.1-sol'].status, 'recent-success');
  for (const model of models) assert.equal(platform.runtimeValidation.models[model].status, 'unverified');
});

test('a worker using different startup flags cannot validate the ordinary-session launch', async t => {
  const f = fixture(t);
  const agent = f.rules.agents['workbuddy-tier-heavy'];
  agent.command = [...agent.command, '--different-host']; f.save();
  const requests = new ConsoleWorkerRequests(f.manager);
  const session = await requests.start(f.config, { requestId: randomUUID(), command: agent.command, model: agent.model, cwd: f.root, prompt: 'fixture' });
  const done = await f.done(session); assert.equal(done.stopReason, 'end_turn');
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[2]].status, 'unverified');
});
