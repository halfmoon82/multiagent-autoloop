import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { applyPlatformModels, buildRules, discoverPlatforms, readPlatformModels, sessionLaunch } from '../src/platform-models.mjs';
import { ConsoleWorkerRequests, resolveWorkerLaunch, runConsoleWorker, workerPluginSource } from '../src/console-acp-worker.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { loadPolicy, resolveFallback } from '../src/detour-policy.mjs';
import { recordDetour, revertDetour, markProbeResult } from '../src/detour.mjs';
import { scanForQuotaDetours } from '../src/quota-scan.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';
import { resolveSessionExecution } from '../src/session-execution.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { consoleFetch, runSchedActions } from '../src/sched-action.mjs';
import { listen, close } from './helpers.mjs';

function fixture(t) {
  mkdirSync('test-results', { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/coord-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: project });
  const userHome = path.join(root, 'user-codex');
  mkdirSync(userHome);
  writeFileSync(path.join(userHome, 'config.toml'), 'approval_policy="never"\nmodel_provider="fixture"\n[model_providers.fixture]\nbase_url="http://127.0.0.1:1234/v1"\n');
  const config = { root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root] };
  const raw = { agents: {
    codex: { use: 'codex', worker: 'local', access: 'full', model: 'codex-base' },
    claude: { use: 'claude', worker: 'local', access: 'full', program: '/fixture/claude', model: 'claude-base' },
  }, rules: [
    { name: '调度会话执行', when: { types: ['scheduling.message'] }, to: 'codex', cwd: root, resume: true, emits: { source: 'local', types: ['sched.command'] } },
    { name: '业务', when: { types: ['business'] }, to: 'codex', cwd: project },
  ] };
  writeFileSync(config.rulesFile, JSON.stringify(raw));
  const tiers = prefix => Object.fromEntries(['light', 'standard', 'heavy'].map(tier => [tier, `${prefix}-${tier}`]));
  const settings = { enabled: true, fullAccessByPlatform: { codex: false, claude: false }, platforms: { codex: tiers('cx'), claude: tiers('cl') },
    roles: { dev: { primary: 'codex', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex' }, coord: { primary: 'codex', fallback: 'claude' } },
    sessions: { coord: { tier: 'standard' }, normal: { platform: 'codex', tier: 'light' }, design: { platform: 'claude', tier: 'light' } } };
  return { config, raw, settings, project, userHome, read: () => JSON.parse(readFileSync(config.rulesFile, 'utf8')) };
}

test('project aliases consume the canonical platform full-access switch', t => {
  const f = fixture(t);
  for (const use of ['codex', 'claude']) {
    const canonical = `${use}-full`;
    const alias = `project-${use}`;
    const command = ['console-session', alias];
    const agent = { use, worker: 'local', access: 'full' };
    writeFileSync(f.config.rulesFile, JSON.stringify({ agents: {
      [canonical]: agent, [alias]: agent,
      bridge: { use: 'console-acp', access: 'edit', command },
    }, rules: [] }));
    writeFileSync(path.join(f.config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { [canonical]: false } }));
    assert.equal(resolveWorkerLaunch(f.config, { cwd: f.project, command }).launch.fullAccess.enabled, false, use);
  }
});

test('native tier models replace command model overrides while preserving provider arguments', t => {
  const f = fixture(t);
  for (const [use, args] of [
    ['codex', ['--model', 'old', '-c', 'model_provider="fixture"']],
    ['codex', ['-m=old', '--config', 'model="old-config"', '-c=model_provider="fixture"']],
    ['claude', ['--model=old', '--settings', '/fixture/settings.json']],
  ]) {
    f.raw.agents.codex = { ...f.raw.agents.codex, use, command: ['/fixture/native', ...args] };
    const next = buildRules(f.raw, f.settings);
    const bridge = next.agents['coord-acp-codex-tier-heavy'];
    assert.equal(bridge.model, 'cx-heavy');
    const source = next.agents[bridge.command[1]];
    const launch = resolveSessionExecution(f.config, bridge.command[1], source, { model: bridge.model });
    assert.equal(launch.model, 'cx-heavy');
    assert.ok(!launch.args.some(arg => arg.includes('old')), JSON.stringify(launch.args));
    assert.ok(launch.args.includes(use === 'codex' ? args.at(-1) : '/fixture/settings.json'));
  }
});

test('native Codex preserves registered program, provider and model overrides', t => {
  const f = fixture(t);
  for (const extra of [{ program: '/registered/codex-wrapper' }, { command: ['codex', '-c', 'model_provider="other"'] }]) {
    const launch = resolveSessionExecution(f.config, 'codex', { ...f.raw.agents.codex, ...extra });
    assert.equal(launch.program, extra.program || extra.command[0]);
    assert.deepEqual(launch.args, extra.command?.slice(1) || []);
  }
});

test('controlled development and review policies retain native identities in platform settings', t => {
  const f = fixture(t);
  writeFileSync(path.join(f.config.root, 'detour-policy.json'), JSON.stringify({ defaults: {
    dev: { primary: 'coord-acp-codex', fallback: 'coord-acp-claude' },
    review: { primary: 'coord-acp-claude', fallback: 'coord-acp-codex' },
  } }));
  const data = readPlatformModels(f.config, { probe: () => ({ available: true, authenticated: true }), includeAntigravity: false });
  assert.equal(data.roles.dev.primary, 'codex');
  assert.equal(data.roles.review.primary, 'claude');
});

test('per-project DAG primary and fallback aliases survive saves', t => {
  const f = fixture(t);
  f.raw.sources = { local: {} }; f.raw.rules[0].when.source = 'local';
  f.raw.agents['project-codex'] = { ...f.raw.agents.codex, model: 'project-exact' };
  const roleOverrides = { [f.project]: { dev: { primary: 'project-codex', fallback: 'claude' } } };
  const next = buildRules(f.raw, f.settings, { dagProjects: [f.project], roleOverrides });
  const base = next.rules.find(r => r.when.types.includes('dag.project.dev'));
  assert.equal(base.to, 'coord-acp-project-codex');
  const tier = next.rules.find(r => r.when.types.includes('dag.project.dev.heavy'));
  assert.equal(tier.to, 'coord-acp-project-codex-tier-heavy');
  assert.deepEqual(next.agents[tier.to].command, ['hub-session', 'project-codex']);
  assert.equal(next.agents[tier.to].model, 'project-exact');
});

test('native bridge without an explicit model uses its source model, not CodeBuddy settings', t => {
  const f = fixture(t);
  mkdirSync(path.join(f.config.root, '.codebuddy'));
  writeFileSync(path.join(f.config.root, '.codebuddy/settings.json'), JSON.stringify({ model: 'unrelated-buddy-model' }));
  const raw = f.read();
  raw.agents.bridge = { use: 'console-acp', access: 'edit', command: ['console-session', 'codex'], model: null };
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  const priorHome = process.env.HOME;
  try {
    process.env.HOME = f.config.root;
    const target = resolveWorkerLaunch(f.config, { command: raw.agents.bridge.command, cwd: f.project, scheduling: true });
    assert.equal(target.launch.model, 'codex-base');
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
  }
});

test('native default model is omitted from bridge registration when unknown, never written as null', t => {
  const f = fixture(t);
  delete f.raw.agents.claude.model;
  f.settings.enabled = false;
  const next = buildRules(f.raw, f.settings);
  assert.equal(Object.hasOwn(next.agents['coord-acp-claude'], 'model'), false);
});

test('incomplete bridge commands fail with a wiring error before launching a process', t => {
  const f = fixture(t);
  for (const command of [['console-session'], ['console-session', ''], ['console-session', 'codex', 'extra']]) {
    const raw = f.read();
    raw.agents.bridge = { use: 'console-acp', access: 'edit', command };
    writeFileSync(f.config.rulesFile, JSON.stringify(raw));
    assert.throws(() => resolveWorkerLaunch(f.config, { command, cwd: f.project, scheduling: true }), /桥接.*登记/);
  }
});

test('ACP scheduling bridge keeps the registered launcher and rejects permission bypass', async t => {
  const f = fixture(t);
  const raw = f.read();
  raw.agents.buddy = { use: 'console-acp', worker: 'local', access: 'edit', command: [process.execPath, '--acp', '--permission-mode', 'default', '--model', 'buddy-exact'] };
  raw.agents.bridge = { use: 'console-acp', access: 'edit', command: ['console-session', 'buddy'], model: 'buddy-exact' };
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  const body = { command: raw.agents.bridge.command, model: 'buddy-exact', cwd: f.project, scheduling: true };
  const target = resolveWorkerLaunch(f.config, body);
  assert.equal(target.launch.use, 'acp');
  assert.equal(target.launch.model, 'buddy-exact');
  assert.deepEqual(target.launch.command, [process.execPath, '--acp', '--permission-mode', 'default']);
  assert.equal(target.launch.runtimeValidation.platformId, 'buddy');
  raw.agents.buddy.command.push('--dangerously-skip-permissions');
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  assert.throws(() => resolveWorkerLaunch(f.config, body), /权限回调/);
});

test('manual native fallback cannot bypass a controlled scheduling rule', async t => {
  const f = fixture(t);
  await applyPlatformModels(f.config, f.settings, options);
  const before = f.read();
  const record = recordDetour(f.config, { id: 'manual', blockedAgent: before.rules[0].to,
    fallbackAgent: 'claude-tier-standard', evidence: 'fixture quota', ruleNames: [before.rules[0].name] });
  assert.equal(f.read().agents[f.read().rules[0].to].use, 'hub-acp');
  assert.equal(record.fallbackAgent, 'coord-acp-claude-tier-standard');
  revertDetour(f.config, 'manual');
  assert.equal(f.read().rules[0].to, before.rules[0].to);
});

test('project coord overrides and automatic recovery use real registered programs', async t => {
  const f = fixture(t);
  const raw = f.read();
  const cli = path.join(f.config.root, 'claude-probe');
  writeFileSync(cli, '#!/bin/sh\n[ "$1" = "-p" ] || exit 2\nprintf "probe-ok"\n');
  chmodSync(cli, 0o700);
  raw.agents.claude.program = cli;
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  f.settings.roles.coord = { primary: 'claude', fallback: 'codex' };
  writeFileSync(path.join(f.config.root, 'detour-policy.json'), JSON.stringify({ projects: { [f.config.root]: { coord: { primary: 'claude', fallback: 'codex' } } } }));
  await applyPlatformModels(f.config, f.settings, options);
  const blocked = f.read().rules[0].to;
  assert.equal(resolveFallback('coord', blocked, { policy: loadPolicy(f.config), cwd: f.config.root }), 'coord-acp-codex-tier-standard');
  for (const n of [100, 101, 102]) {
    const dir = path.join(f.config.root, 'worker/runs', `${n}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'entry.json'), JSON.stringify({ job: { agent: { id: blocked, model: 'cl-standard' }, rule: { name: '调度会话执行' } } }));
    writeFileSync(path.join(dir, 'stdout-1.log'), '{"error":"quota exhausted"}\n');
    writeFileSync(path.join(dir, 'exit-1'), '1');
  }
  const scanned = scanForQuotaDetours(f.config);
  assert.equal(scanned.detours.length, 1, JSON.stringify(scanned.skipped));
  const detour = scanned.detours[0];
  assert.equal(detour.probe.command[0], cli);
  assert.equal(execFileSync(detour.probe.command[0], detour.probe.command.slice(1), { encoding: 'utf8' }), 'probe-ok');
  markProbeResult(f.config, detour.id, true);
  assert.equal(f.read().rules[0].to, blocked);
});

test('Claude command settings cannot silently disappear from controlled launch', t => {
  const f = fixture(t);
  const launch = resolveSessionExecution(f.config, 'claude', { ...f.raw.agents.claude, command: ['/fixture/claude', '--settings', '/fixture/provider.json'] });
  assert.equal(launch.program, '/fixture/claude');
  assert.deepEqual(launch.args, ['--settings', '/fixture/provider.json']);
});

test('project executor aliases without configured tiers retain their exact model', async t => {
  const f = fixture(t);
  const raw = f.read();
  raw.agents['project-codex'] = { ...raw.agents.codex, model: 'project-exact' };
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  writeFileSync(path.join(f.config.root, 'detour-policy.json'), JSON.stringify({ projects: { [f.project]: { coord: { primary: 'claude', fallback: 'project-codex' } } } }));
  await applyPlatformModels(f.config, f.settings, options);
  const fallback = resolveFallback('coord', 'coord-acp-claude-tier-heavy', { policy: loadPolicy(f.config), cwd: f.project });
  const agent = f.read().agents[fallback];
  assert.equal(agent.model, 'project-exact');
  const target = resolveWorkerLaunch(f.config, { command: agent.command, model: agent.model, cwd: f.project, scheduling: true });
  assert.equal(target.launch.use, 'codex');
  assert.equal(target.launch.model, 'project-exact');
});
const options = { check: async () => {}, catalog: {} };

test('explicit native session platforms retain their registered model without tier settings', async t => {
  const f = fixture(t);
  for (const platform of ['codex', 'claude']) {
    assert.equal((await sessionLaunch(f.config, 'normal', platform)).model, `${platform}-base`);
  }
  await applyPlatformModels(f.config, f.settings, options);
  assert.equal((await sessionLaunch(f.config, 'normal', 'codex')).model, 'cx-light');
  await applyPlatformModels(f.config, { ...f.settings, enabled: false }, options);
  assert.equal((await sessionLaunch(f.config, 'normal', 'codex')).model, 'codex-base');
});

test('restart cannot load a bridge session into a changed underlying platform launcher', async t => {
  const f = fixture(t);
  const raw = f.read();
  const command = ['console-session', 'claude'];
  raw.agents.bridge = { use: 'console-acp', access: 'edit', command, model: 'claude-exact' };
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  let starts = 0;
  const manager = {
    start: async () => { starts++; return { id: 'fixture', sessionId: 'prior-platform-session' }; },
    list: () => [{ id: 'fixture', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: 'completed' }] }],
  };
  const first = new ConsoleWorkerRequests(manager);
  const requestId = randomUUID();
  const body = { requestId, command, model: 'claude-exact', cwd: f.project, scheduling: true, prompt: 'fixture' };
  await first.start(f.config, body);
  first.finish(requestId);
  raw.agents.claude.program = '/different/claude';
  writeFileSync(f.config.rulesFile, JSON.stringify(raw));
  const restarted = new ConsoleWorkerRequests(manager);
  assert.throws(() => restarted.start(f.config, { ...body, requestId: randomUUID(), resume: requestId }), /matching|binding|接线/);
  assert.equal(starts, 1, 'changed launch must fail before sending the old session ID to an adapter');
});

test('loopback plan digest and sched.command receipt survive the controlled worker plugin without an MCP entry', async t => {
  const f = fixture(t);
  await applyPlatformModels(f.config, f.settings, options);
  const plans = path.join(f.project, 'docs/dag-plans');
  mkdirSync(plans, { recursive: true });
  writeFileSync(path.join(plans, 'bridge-plan.json'), JSON.stringify([
    { id: 'one', depends_on: [], contract: { input: 'fixture', output: 'fixture', error_behavior: 'fail', acceptance_example: 'fixture', files: ['src/one.mjs'] } },
  ]));
  let receipt;
  const manager = new SchedulingSessionManager({ cwd: f.project, archiveRoot: f.config.root, userCodexHome: f.userHome, hubScheduling: false,
    spawnFn: () => fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: receipt } }] }).child });
  const dagService = createDagService({ root: f.config.root, storeDirectory: path.join(f.config.root, 'dag-runs') });
  const server = createConsoleServer({ ...f.config, dagService, hubUrl: 'http://127.0.0.1:1' }, manager);
  const base = await listen(server);
  t.after(async () => { manager.dispose(); await close(server); });
  const response = await fetch(`${base}/api/dag-plan?project=${encodeURIComponent(f.project)}&planId=bridge-plan`);
  assert.equal(response.status, 200);
  const plan = await response.json();
  assert.match(plan.planDigest, /^[a-f0-9]{64}$/);
  assert.ok(plan.allowedActions.length);
  const event = { id: 'bridge-create', type: 'sched.command', subject: 'bridge-plan', detail: JSON.stringify({
    action: 'dag.create', project: f.project, planId: 'bridge-plan', planDigest: plan.planDigest, confirmedActionIds: plan.allowedActions,
  }) };
  receipt = `Fixture plan ready\n\`\`\`agent-autoloop\n${JSON.stringify({ events: [event] })}\n\`\`\``;
  const contextFile = path.join(f.config.root, 'context.json');
  writeFileSync(contextFile, JSON.stringify({ events: [{ type: 'scheduling.message', detail: JSON.stringify({ project: f.project }) }] }));
  const rule = f.read().rules[0]; const agent = f.read().agents[rule.to];
  const output = [];
  const text = await runConsoleWorker({ access: agent.access, command: agent.command, model: agent.model, cwd: f.config.root, contextFile, prompt: 'Fixture authorized plan' },
    { consoleUrl: base, pollMs: 1, emit: item => output.push(item) });
  const plugin = (await import(`data:text/javascript;base64,${Buffer.from(workerPluginSource({ node: process.execPath, script: 'fixture', consoleUrl: base })).toString('base64')}`)).default;
  const result = plugin.read(output.map(item => JSON.stringify(item)).join('\n'), 0, '');
  assert.equal(result.text, text);
  const context = JSON.parse(result.text.split('```agent-autoloop\n')[1].split('\n```')[0]);
  assert.deepEqual(context.events, [event]);
  assert.ok(rule.emits.types.includes(context.events[0].type));
  const actionOptions = { context, root: f.config.root, rules: f.read().rules, hub: async () => { throw new Error('No direct Hub action expected'); },
    fetch: (pathname, opts) => consoleFetch(pathname, { ...opts, base }) };
  const created = await runSchedActions(actionOptions);
  assert.equal(created.results[0].ok, true, JSON.stringify(created));
  assert.equal((await runSchedActions(actionOptions)).skipped[0].reason, '已处理（幂等）');
  const runs = await (await fetch(`${base}/api/dag-runs`)).json();
  assert.equal(runs.runs.length, 1);
  assert.equal(runs.runs[0].planDigest, plan.planDigest);
});

for (const primary of ['codex', 'claude']) {
  test(`${primary} coord primary stays controlled across tiers, disable and re-save`, async t => {
    const f = fixture(t);
    f.settings.roles.coord = { primary, fallback: primary === 'codex' ? 'claude' : 'codex' };
    for (const enabled of [true, false, true]) {
      await applyPlatformModels(f.config, { ...f.settings, enabled }, options);
      const raw = f.read();
      const rule = raw.rules[0];
      const agent = raw.agents[rule.to];
      assert.equal(agent.use, 'hub-acp');
      assert.equal(agent.access, 'edit');
      assert.deepEqual(agent.command, ['hub-session', enabled ? `${primary}-tier-standard` : primary]);
      assert.deepEqual(raw.rules[1], f.raw.rules[1]);
      assert.deepEqual(raw.agents[primary], f.raw.agents[primary]);
      assert.deepEqual(rule.emits, f.raw.rules[0].emits);
      assert.equal(rule.resume, true);
      const policy = loadPolicy(f.config);
      const backup = resolveFallback('coord', rule.to, { policy });
      assert.equal(raw.agents[backup].use, 'hub-acp');
      recordDetour(f.config, { id: `detour-${enabled}-${primary}`, blockedAgent: rule.to, fallbackAgent: backup, evidence: 'fixture quota', ruleNames: [rule.name] });
      assert.equal(f.read().rules[0].to, backup);
      revertDetour(f.config, `detour-${enabled}-${primary}`);
      assert.equal(f.read().rules[0].to, rule.to);
      // A new save replaces the old, completed detour fixture.
      rmSync(path.join(f.config.root, 'detours.json'));
      const list = discoverPlatforms(f.read(), { catalog: {}, probe: () => ({}), includeAntigravity: false });
      assert.deepEqual(list.map(item => item.id).sort(), ['claude', 'codex']);
    }
  });
}

for (const platform of ['codex', 'claude']) {
  test(`${platform} registered bridge uses native controlled launch and project-bound resume`, async t => {
    const f = fixture(t);
    const raw = f.read();
    writeFileSync(path.join(f.config.root, 'platform-models.json'), JSON.stringify({ fullAccessByPlatform: { codex: false, claude: false } }));
    const command = ['console-session', platform];
    raw.agents.bridge = { use: 'console-acp', access: 'edit', worker: 'local', command, model: `${platform}-exact` };
    writeFileSync(f.config.rulesFile, JSON.stringify(raw));
    const target = resolveWorkerLaunch(f.config, { command, model: `${platform}-exact`, cwd: f.project, scheduling: true });
    assert.equal(target.launch.use, platform);
    if (platform === 'claude') assert.equal(target.launch.program, '/fixture/claude');
    const fakes = []; const spawned = [];
    const manager = new SchedulingSessionManager({ cwd: f.project, archiveRoot: f.config.root, hubScheduling: false,
      adapterPath: '/fixture/codex-acp.js', claudeAdapterPath: '/fixture/claude-acp.js', userCodexHome: f.userHome,
      spawnFn: (cmd, args, opts) => { spawned.push({ cmd, args, opts }); const fake = fakeAcp({ loadSession: true, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'receipt' } }] }); fakes.push(fake); return fake.child; } });
    t.after(() => manager.dispose());
    const requests = new ConsoleWorkerRequests(manager);
    const id = randomUUID();
    const body = { requestId: id, command, model: `${platform}-exact`, cwd: f.project, scheduling: true, prompt: 'fixture' };
    const first = await requests.start(f.config, body);
    await waitFor(() => manager.list()[0]?.status === 'idle');
    assert.equal(requests.finish(id).text, 'receipt');
    await requests.cancel(id);
    const restored = new ConsoleWorkerRequests(manager);
    await restored.start(f.config, { ...body, requestId: randomUUID(), resume: id, scheduling: false, prompt: 'continue' });
    assert.equal(spawned[0].opts.cwd, f.project);
    assert.equal(spawned[0].cmd, process.execPath);
    assert.deepEqual(spawned[0].args, [`/fixture/${platform}-acp.js`]);
    assert.equal(fakes[1].requests.find(item => item.method === 'session/load').params.cwd, f.project);
    for (const method of ['session/new', 'session/load']) {
      const request = fakes[method === 'session/new' ? 0 : 1].requests.find(item => item.method === method);
      assert.equal(request.params.mcpServers.length, 1, 'scheduling worker keeps its Hub MCP on new/load');
      assert.equal(request.params.mcpServers[0].env.find(item => item.name === 'AGENT_AUTOLOOP_HOME').value, f.config.root);
    }
    if (platform === 'codex') {
      const effective = readFileSync(path.join(spawned[0].opts.env.CODEX_HOME, 'config.toml'), 'utf8');
      assert.match(effective, /approval_policy = "on-request"/);
      assert.match(effective, /sandbox_mode = "workspace-write"/);
      assert.match(effective, /network_access = true/);
      assert.match(effective, /model_provider="fixture"/);
      assert.doesNotMatch(effective, /approval_policy="never"/);
    }
    assert.equal(first.model, `${platform}-exact`);
  });
}

test('read-only primary review detours to a controlled writable fallback after settings save', async t => {
  const f = fixture(t);
  const input = f.read();
  input.sources = { console: {} }; input.rules[0].when.source = 'console';
  input.agents.observer = { use: 'acp', access: 'read', command: ['/fixture/observer'], worker: 'local', model: 'review-exact' };
  writeFileSync(f.config.rulesFile, JSON.stringify(input));
  f.settings.platforms.observer = { light: 'o-light', standard: 'o-standard', heavy: 'o-heavy' };
  f.settings.roles.review = { primary: 'observer', fallback: 'claude' };
  await applyPlatformModels(f.config, f.settings, { ...options, dagProjects: [f.project] });
  const raw = f.read();
  const rule = raw.rules.find(r => r.when.types.includes(`dag.${path.basename(f.project)}.review.standard`));
  const fallback = resolveFallback('review', rule.to, { policy: loadPolicy(f.config), cwd: f.project });
  recordDetour(f.config, { id: 'readonly-primary', blockedAgent: rule.to, fallbackAgent: fallback, evidence: 'fixture quota', ruleNames: [rule.name] });
  assert.equal(f.read().agents[f.read().rules.find(r => r.name === rule.name).to].use, 'hub-acp');
  assert.equal(f.read().rules.find(r => r.name === rule.name).to, `coord-acp-${fallback}`);
});
test('policy gate still rejects a controlled tier detour to a platform other than the policy fallback', async t => {
  const f = fixture(t);
  const input = f.read();
  input.sources = { console: {} }; input.rules[0].when.source = 'console';
  input.agents.observer = { use: 'acp', access: 'read', command: ['/fixture/observer'], worker: 'local', model: 'review-exact' };
  writeFileSync(f.config.rulesFile, JSON.stringify(input));
  f.settings.platforms.observer = { light: 'o-light', standard: 'o-standard', heavy: 'o-heavy' };
  f.settings.roles.review = { primary: 'observer', fallback: 'claude' };
  await applyPlatformModels(f.config, f.settings, { ...options, dagProjects: [f.project] });
  const rule = f.read().rules.find(r => r.when.types.includes(`dag.${path.basename(f.project)}.review.standard`));
  assert.throws(() => recordDetour(f.config, { id: 'wrong-platform', blockedAgent: rule.to, fallbackAgent: 'codex-tier-standard',
    evidence: 'fixture quota', ruleNames: [rule.name] }), /政策不符|替代/);
});
