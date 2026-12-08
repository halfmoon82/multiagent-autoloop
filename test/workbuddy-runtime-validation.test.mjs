import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync, statSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests } from '../src/console-acp-worker.mjs';
import { applyPlatformModels, readPlatformModels, sessionLaunch, sessionPlatforms } from '../src/platform-models.mjs';
import { runBackgroundWorker } from '../src/hub-acp-worker.mjs';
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
  const spawned = [];
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: root, now: () => at,
    sessionLaunch: (kind, platform) => sessionLaunch(config, kind, platform),
    spawnFn: (command, args) => {
      spawned.push({ command, args });
      if (next.spawnError) throw new Error('fixture spawn failed');
      const { transformResponse, ...options } = next;
      const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture reply' } }], ...options });
      if (transformResponse) {
        const write = fake.child.stdout.write.bind(fake.child.stdout);
        fake.child.stdout.write = chunk => {
          const response = JSON.parse(chunk.toString());
          const delay = transformResponse(response, fake.requests.find(request => request.id === response.id), fake);
          if (delay) {
            setTimeout(() => { if (!fake.child.stdout.writableEnded) write(`${JSON.stringify(response)}\n`); }, delay);
            return true;
          }
          return write(`${JSON.stringify(response)}\n`);
        };
      }
      fakes.push(fake); return fake.child;
    } });
  t.after(async () => { for (const session of manager.list()) await manager.close(session.id); manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const data = () => readPlatformModels(config, { catalog, probe, now: () => at });
  return { root, cli, config, rules, manager, fakes, spawned, data,
    advance: ms => { at = new Date(at.getTime() + ms); }, next: value => { next = value; },
    save: () => writeFileSync(config.rulesFile, JSON.stringify(rules)),
    start: (kind = 'normal') => manager.start({ kind, project: root, platform: 'workbuddy', prompt: 'fixture prompt' }),
    done: async session => { await waitFor(() => ['idle', 'error'].includes(manager.list().find(s => s.id === session.id)?.status)); return manager.list().find(s => s.id === session.id); },
  };
}

for (const hasOptions of [true, false]) test(`Antigravity resumed worker verifies its configured model when load ${hasOptions ? 'returns' : 'omits'} options`, async t => {
  const f = fixture(t);
  f.next({ loadSession: true, transformResponse(response, request) {
    if (request?.method === 'session/load' && hasOptions) response.result.configOptions = [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'xhigh' }] },
    ];
    if (request?.method === 'session/set_config_option') response.result.configOptions = [
      { id: request.params.configId, currentValue: request.params.value },
    ];
  } });
  const launch = { use: 'acp', platform: 'antigravity', command: [process.execPath, f.cli], model: 'gemini-4-neon-xhigh' };
  const session = await f.manager.start({ kind: 'normal', project: f.root, prompt: 'resume', workerLaunch: launch, workerResume: 'previous-acp' });
  await f.done(session);
  const calls = f.fakes[0].requests;
  assert.ok(calls.some(r => r.method === 'session/load'));
  assert.deepEqual(calls.filter(r => r.method === 'session/set_config_option').slice(0, 2).map(r => [r.params.configId, r.params.value]), [['model', 'gemini-4-neon'], ['thought_level', 'xhigh']]);
  assert.ok(calls.some(r => r.method === 'session/prompt'));
});

test('Antigravity resumed worker never prompts when the selected model cannot be verified', async t => {
  const f = fixture(t);
  f.next({ loadSession: true, modelMismatch: true });
  const launch = { use: 'acp', platform: 'antigravity', command: [process.execPath, f.cli], model: 'gemini-4-neon-xhigh' };
  await assert.rejects(f.manager.start({ kind: 'normal', project: f.root, prompt: 'resume', workerLaunch: launch, workerResume: 'previous-acp' }), /启动中台执行任务失败.*未能核实所选基础模型/);
  assert.equal(f.fakes[0].requests.some(r => r.method === 'session/prompt'), false);
});

test('Antigravity ACP selects tiered model through model and thought-level options without CLI model flags', async t => {
  const f = fixture(t);
  const configured = JSON.parse(readFileSync(path.join(f.root, 'platform-models.json'), 'utf8'));
  configured.platforms.antigravity = { ...configured.platforms.workbuddy, light: 'gemini-4-neon-high' };
  delete configured.platforms.workbuddy;
  configured.sessions.normal.platform = 'antigravity';
  writeFileSync(path.join(f.root, 'platform-models.json'), JSON.stringify(configured));
  f.rules.agents.antigravity = { ...f.rules.agents.workbuddy, use: 'acp', command: [process.execPath, f.cli], name: 'Antigravity' };
  delete f.rules.agents.workbuddy;
  f.save();
  let thoughtLevel = 'xhigh';
  let modeChanges = 0;
  f.next({ transformResponse(response, request) {
    if (request?.method === 'session/new') response.result.configOptions = [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
    ];
    if (request?.method === 'session/set_config_option') {
      if (request.params.configId === 'thought_level') thoughtLevel = request.params.value;
      if (request.params.configId === 'mode' && ++modeChanges > 1) thoughtLevel = 'xhigh';
      const model = request.params.configId === 'model' ? request.params.value : 'gemini-4-neon';
      response.result.configOptions = [
        { id: 'model', category: 'model', currentValue: model, options: [{ value: 'gemini-4-neon' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: thoughtLevel, options: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
        ...(request.params.configId === 'mode' ? [{ id: 'mode', category: 'mode', currentValue: request.params.value }] : []),
      ];
    }
  } });
  const session = await f.manager.start({ kind: 'normal', project: f.root, platform: 'antigravity', prompt: 'fixture prompt' });
  await f.done(session);
  assert.equal(f.spawned[0].args.includes('--model'), false);
  assert.deepEqual(f.fakes[0].requests.filter(r => r.method === 'session/set_config_option').slice(0, 3).map(r => [r.params.configId, r.params.value]), [
    ['model', 'gemini-4-neon'], ['thought_level', 'high'], ['mode', 'default'],
  ]);
  assert.equal(f.manager.list()[0].reportedModel, 'gemini-4-neon-high');
  await f.manager.send(session.id, 'follow up');
  await f.done(session);
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 2);
  assert.deepEqual(f.fakes[0].requests.filter(r => r.method === 'session/set_config_option').slice(-3).map(r => [r.params.configId, r.params.value]), [
    ['mode', 'default'], ['model', 'gemini-4-neon'], ['thought_level', 'high'],
  ]);
  assert.equal(f.manager.list()[0].reportedModel, 'gemini-4-neon-high');
});

for (const [fullAccessEnabled, expectedMode] of [[true, 'accept-edits'], [false, 'default']]) test(`Antigravity task tier applies its model and thought level before prompting (full access ${fullAccessEnabled ? 'on' : 'off'})`, async t => {
  const f = fixture(t);
  const model = 'gemini-4-neon-high';
  if (!fullAccessEnabled) {
    const file = path.join(f.root, 'platform-models.json');
    const settings = JSON.parse(readFileSync(file, 'utf8'));
    settings.fullAccessByPlatform = { antigravity: false };
    writeFileSync(file, JSON.stringify(settings));
  }
  const agy = path.join(f.root, 'agy');
  writeFileSync(agy, `#!${process.execPath}\nprocess.stdin.resume();\n`);
  chmodSync(agy, 0o755);
  const command = [agy, 'acp', '--model', model];
  f.rules.agents['antigravity-tier-heavy'] = {
    name: 'Antigravity·heavy', worker: 'local', use: 'console-acp', access: 'edit', command,
  };
  f.save();
  let thoughtLevel = 'xhigh';
  f.next({ transformResponse(response, request) {
    if (request?.method === 'session/new') response.result.configOptions = [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'xhigh', options: [{ value: 'high' }, { value: 'xhigh' }] },
    ];
    if (request?.method === 'session/set_config_option') {
      if (request.params.configId === 'thought_level') thoughtLevel = request.params.value;
      response.result.configOptions = [
        { id: 'model', category: 'model', currentValue: request.params.configId === 'model' ? request.params.value : 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
        { id: 'thought_level', category: 'thought_level', currentValue: thoughtLevel, options: [{ value: 'high' }, { value: 'xhigh' }] },
        ...(request.params.configId === 'mode' ? [{ id: 'mode', category: 'mode', currentValue: request.params.value }] : []),
      ];
    }
  } });
  const session = await new ConsoleWorkerRequests(f.manager).start(f.config, {
    requestId: randomUUID(), command, cwd: f.root, prompt: 'controlled task',
  });
  await f.done(session);
  assert.deepEqual(f.spawned[0].args, ['acp'], 'the model marker must not reach agy');
  const calls = f.fakes[0].requests;
  assert.deepEqual(calls.filter(request => request.method === 'session/set_config_option').slice(0, 3).map(request => [request.params.configId, request.params.value]), [
    ['model', 'gemini-4-neon'], ['thought_level', 'high'], ['mode', expectedMode],
  ]);
  assert.ok(calls.findIndex(request => request.method === 'session/prompt') > calls.findIndex(request => request.method === 'session/set_config_option' && request.params.configId === 'thought_level'));
  assert.equal(f.manager.list()[0].reportedModel, model);
});

test('Antigravity ACP fails closed when the permission-mode change alters the selected thought level', async t => {
  const f = fixture(t);
  const configured = JSON.parse(readFileSync(path.join(f.root, 'platform-models.json'), 'utf8'));
  configured.platforms.antigravity = { ...configured.platforms.workbuddy, light: 'gemini-4-neon-high' };
  delete configured.platforms.workbuddy;
  configured.sessions.normal.platform = 'antigravity';
  writeFileSync(path.join(f.root, 'platform-models.json'), JSON.stringify(configured));
  f.rules.agents.antigravity = { ...f.rules.agents.workbuddy, use: 'acp', command: [process.execPath, f.cli], name: 'Antigravity' };
  delete f.rules.agents.workbuddy;
  f.save();
  f.next({ transformResponse(response, request) {
    if (request?.method === 'session/new') response.result.configOptions = [
      { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon' }] },
      { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high' }, { value: 'xhigh' }] },
    ];
    if (request?.method === 'session/set_config_option') {
      const thought = request.params.configId === 'thought_level' ? request.params.value : 'xhigh';
      response.result.configOptions = [
        { id: 'model', category: 'model', currentValue: 'gemini-4-neon' },
        { id: 'thought_level', category: 'thought_level', currentValue: thought },
        ...(request.params.configId === 'mode' ? [{ id: 'mode', category: 'mode', currentValue: request.params.value }] : []),
      ];
    }
  } });
  await assert.rejects(f.manager.start({ kind: 'normal', project: f.root, platform: 'antigravity', prompt: 'fixture prompt' }), /思考档位/);
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 0);
});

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

for (const [name, outcome] of [
  ['successful', {}],
  ['failed', { promptError: 'fixture server error' }],
  ['model mismatch', { modelMismatch: true }],
]) {
  test(`generated hub-acp tier records ${name} runtime evidence visible in platform models`, async t => {
    const f = fixture(t);
    const saved = JSON.parse(readFileSync(path.join(f.root, 'platform-models.json'), 'utf8'));
    saved.roles = Object.fromEntries(['dev', 'review', 'coord'].map(role => [role, { primary: 'workbuddy', fallback: 'workbuddy' }]));
    saved.sessions.coord = { tier: 'light' };
    await applyPlatformModels(f.config, saved, { check: async () => {}, catalog, probePlatform: async () => probe() });
    const tier = JSON.parse(readFileSync(f.config.rulesFile, 'utf8')).agents['workbuddy-tier-light'];
    assert.equal(tier.use, 'hub-acp');
    const turn = { access: tier.access, command: tier.command, model: models[0], cwd: f.root, prompt: 'fixture prompt' };
    const run = () => runBackgroundWorker(turn, { config: f.config, manager: f.manager, pollMs: 1, emit: () => {} });
    await run();
    const proof = () => f.data().platforms.find(platform => platform.id === 'workbuddy').runtimeValidation.models[models[0]];
    assert.equal(proof().status, 'recent-success');
    assert.equal(proof().reportedModel, models[0]);
    assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'unverified');
    if (name !== 'successful') {
      f.next(outcome);
      await assert.rejects(run());
      assert.equal(proof().status, 'failed', 'a failed background task must invalidate earlier success');
    }
    assert.ok(readdirSync(path.join(f.root, 'acp-runtime-validation')).some(file => file.endsWith('.json')));
  });
}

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

for (const conflicting of ['models', 'configOptions', 'duplicate-option']) test(`session/new rejects conflicting ${conflicting} model reports`, async t => {
  const f = fixture(t);
  f.next({ transformResponse(response, request) {
    if (request?.method !== 'session/new') return;
    response.result.configOptions = [{ id: 'model', currentValue: conflicting === 'configOptions' ? 'other-model' : models[0] }];
    response.result.models = { currentModelId: conflicting === 'models' ? 'other-model' : models[0], availableModels: [] };
    if (conflicting === 'duplicate-option') response.result.configOptions.push({ id: 'provider-model', category: 'model', currentValue: 'other-model' });
  } });
  await assert.rejects(f.start(), /模型/);
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 0);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

for (const kind of ['normal', 'design']) for (const method of ['session/set_mode', 'session/set_config_option']) {
  test(`${kind} rejects a model change reported by ${method} before its first prompt`, async t => {
    const f = fixture(t);
    const model = kind === 'normal' ? models[0] : models[1];
    f.next({ transformResponse(response, request) {
      if (request?.method === method && (method === 'session/set_mode' || request.params.configId === 'mode')) {
        response.result.configOptions = [...(response.result.configOptions || []), { id: 'model', category: 'model', currentValue: 'other-model' }];
      }
    } });
    await assert.rejects(f.start(kind), /模型/);
    assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 0);
    assert.equal(f.data().platforms[0].runtimeValidation.models[model].status, 'failed');
  });
}

for (const kind of ['normal', 'design']) test(`${kind} rechecks all model reports before a subsequent prompt`, async t => {
  const f = fixture(t);
  let conflict = false;
  f.next({ transformResponse(response, request) {
    if (conflict && request?.method === 'session/set_config_option' && request.params.configId === 'model') {
      response.result.models = { currentModelId: 'other-model', availableModels: [] };
    }
  } });
  const session = await f.start(kind); await f.done(session);
  conflict = true;
  await f.manager.send(session.id, 'followup'); await f.done(session);
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 1);
  assert.equal(f.data().platforms[0].runtimeValidation.models[kind === 'normal' ? models[0] : models[1]].status, 'failed');
});

for (const method of ['session/set_mode', 'session/set_config_option']) test(`approvePlan rejects a model change reported by ${method} and clears old green`, async t => {
  const f = fixture(t);
  let conflict = false;
  f.next({ transformResponse(response, request) {
    if (conflict && request?.method === method && (method === 'session/set_mode' || request.params.configId === 'mode')) {
      response.result.models = { currentModelId: 'other-model', availableModels: [] };
    }
  } });
  const session = await f.start('design'); await f.done(session);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'recent-success');
  conflict = true;
  await assert.rejects(f.manager.approvePlan(session.id), /模型/);
  assert.equal(f.manager.list()[0].planApproved, false);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'failed');
  assert.equal(f.fakes[0].requests.filter(r => r.method === 'session/prompt').length, 1);
});

test('design mode recheck after a prompt cannot validate success using an old model readback', async t => {
  const f = fixture(t);
  f.next({ transformResponse(response, request, fake) {
    if (request?.method === 'session/set_config_option' && request.params.configId === 'mode' && fake.requests.some(r => r.method === 'session/prompt')) {
      response.result.configOptions.push({ id: 'model', currentValue: 'other-model' });
    }
  } });
  const session = await f.start('design'); await f.done(session);
  await waitFor(() => f.fakes[0].requests.filter(r => r.method === 'session/set_config_option' && r.params.configId === 'mode').length === 2);
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.manager.list()[0].status, 'error');
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'failed');
});

for (const action of ['close', 'interrupt', 'dispose']) test(`${action} prevents a late successful prompt from restoring green`, async t => {
  const f = fixture(t);
  f.next({ promptDelayMs: 25, transformResponse(response, request) {
    if (request?.method === 'session/cancel') return 60;
  } });
  const session = await f.start();
  if (action === 'close') await f.manager.close(session.id);
  if (action === 'interrupt') await f.manager.send(session.id, '', { interrupt: true });
  if (action === 'dispose') f.manager.dispose();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

for (const worker of [false, true]) test(`closing a completed ${worker ? 'worker' : 'ordinary session'} preserves successful evidence`, async t => {
  const f = fixture(t);
  const agent = f.rules.agents['workbuddy-tier-heavy'];
  const session = worker ? await new ConsoleWorkerRequests(f.manager).start(f.config, { requestId: randomUUID(), cwd: f.root, command: agent.command, model: agent.model, prompt: 'fixture' }) : await f.start();
  await f.done(session);
  await f.manager.close(session.id);
  assert.equal(f.data().platforms[0].runtimeValidation.models[worker ? models[2] : models[0]].status, 'recent-success');
});

test('explicit authentication failure on idle exit invalidates the current and other-family-model successes', async t => {
  const f = fixture(t);
  const old = await f.start(); await f.done(old); await f.manager.close(old.id);
  const session = await f.start('design'); await f.done(session);
  const fake = f.fakes[1];
  fake.child.stderr.write('Authentication failed: please login');
  fake.child.exitCode = 1;
  fake.child.stdout.end();
  await waitFor(() => f.manager.list().find(s => s.id === session.id)?.status === 'error');
  for (const model of [models[0], models[1]]) assert.equal(f.data().platforms[0].runtimeValidation.models[model].status, 'failed');
});

test('authentication stderr drained after stdout closes still invalidates idle success', async t => {
  const f = fixture(t); const session = await f.start(); await f.done(session);
  f.fakes[0].child.exitCode = 1; f.fakes[0].child.stdout.end();
  await waitFor(() => f.manager.list()[0]?.status === 'error');
  f.fakes[0].child.stderr.write('Authentication failed: please login');
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

test('a clean ACP exit after a completed prompt preserves successful evidence', async t => {
  const f = fixture(t); const session = await f.start(); await f.done(session);
  f.fakes[0].child.stderr.write('Authentication successful');
  f.fakes[0].child.exitCode = 0; f.fakes[0].child.stdout.end();
  await waitFor(() => f.manager.list()[0]?.status === 'closed');
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'recent-success');
});

test('approvePlan rechecks the model even when mode responses omit model metadata', async t => {
  const f = fixture(t); const session = await f.start('design'); await f.done(session);
  f.fakes[0].reportModel('other-model');
  await assert.rejects(f.manager.approvePlan(session.id), /模型/);
  assert.equal(f.manager.list()[0].planApproved, false);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[1]].status, 'failed');
});

test('approvePlan waits for an in-flight design guard so a late plan response cannot undo default', async t => {
  const f = fixture(t);
  f.next({ transformResponse(response, request, fake) {
    if (request?.method === 'session/set_mode' && request.params.modeId === 'plan' && fake.requests.some(r => r.method === 'session/prompt')) return 40;
  } });
  const session = await f.start('design');
  await waitFor(() => f.fakes[0].requests.filter(r => r.method === 'session/set_mode').length === 2);
  await f.manager.approvePlan(session.id); await f.done(session);
  assert.equal(f.manager.list()[0].planApproved, true);
  const calls = f.fakes[0].requests.filter(r => r.method === 'session/set_config_option' && r.params.configId === 'mode');
  assert.equal(calls.at(-1).params.value, 'default');
});

test('a superseded successful prompt cannot overwrite the latest failed attempt', async t => {
  const f = fixture(t); f.next({ promptDelayMs: 50 });
  const older = await f.start();
  const project = path.join(f.root, 'second-project'); mkdirSync(path.join(project, '.git'), { recursive: true });
  f.next({ promptError: 'fixture failure' });
  await f.done(await f.manager.start({ kind: 'normal', project, platform: 'workbuddy', prompt: 'fixture' }));
  await f.done(older);
  assert.equal(f.data().platforms[0].runtimeValidation.models[models[0]].status, 'failed');
});

test('authentication failure from a superseded idle session also invalidates newer family green', async t => {
  const f = fixture(t); const older = await f.start(); await f.done(older);
  const project = path.join(f.root, 'second-project'); mkdirSync(path.join(project, '.git'), { recursive: true });
  await f.done(await f.manager.start({ kind: 'normal', project, platform: 'workbuddy', prompt: 'fixture' }));
  await f.done(await f.start('design'));
  f.fakes[0].child.stderr.write('Authentication failed: please login');
  f.fakes[0].child.exitCode = 1; f.fakes[0].child.stdout.end();
  await waitFor(() => f.manager.list().find(s => s.id === older.id)?.status === 'error');
  for (const model of [models[0], models[1]]) assert.equal(f.data().platforms[0].runtimeValidation.models[model].status, 'failed');
});
