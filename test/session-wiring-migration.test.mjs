import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { migrateSessionWiring, planSessionWiring } from '../src/session-wiring-migration.mjs';
import { resolveFallback } from '../src/detour-policy.mjs';
import { dagPlatformEventType } from '../src/dag-routing.mjs';
import { prepareNativeBillingLauncher } from '../src/native-billing-launcher.mjs';
import { resolveWorkerLaunch } from '../src/console-acp-worker.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.resolve('.wiring-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'runtime');
  const project = path.join(dir, 'project');
  mkdirSync(root); mkdirSync(path.join(project, '.git'), { recursive: true });
  const config = { url: 'http://127.0.0.1:1', worker: { name: 'local' }, source: { name: 'console', key: 'test' }, projectRoots: [project] };
  const raw = { sources: { console: {} }, agents: { codex: { worker: 'local', use: 'codex', model: 'exact-codex' }, claude: { worker: 'local', use: 'claude', model: 'exact-claude' } }, rules: [] };
  const pair = { primary: 'codex', fallback: 'claude' };
  const settings = { enabled: false, roles: { coord: pair, dev: pair, review: { primary: 'claude', fallback: 'codex' } }, sessions: { coord: { tier: 'standard' } }, platforms: {} };
  for (const [file, value] of Object.entries({ 'config.json': config, 'rules.json': raw, 'platform-models.json': settings })) writeFileSync(path.join(root, file), JSON.stringify(value));
  return { root, project, raw, settings, config, consoleDir: path.resolve('.') };
}
test('planner preserves exact platform registration and defaults only absent worker capacity', t => {
  const f = fixture(t);
  const p = planSessionWiring({ ...f, projects: [f.project] });
  assert.equal(p.config.worker.capacity, 4);
  assert.deepEqual(p.rules.agents.codex, f.raw.agents.codex);
  assert.equal(p.rules.rules.filter(r => r.when.types.includes('dag.project.dev')).length, 1);
  assert.equal(p.rules.agents[p.rules.rules.find(r => r.when.types.includes('scheduling.message')).to].use, 'hub-acp');
  const dev = p.rules.rules.find(r => r.when.types.includes('dag.project.dev'));
  assert.deepEqual(dev.emits, { source: 'console', types: ['dag.node.advance'] });
  const alternate = p.rules.rules.find(rule => rule.when.types.includes(dagPlatformEventType(f.project, 'dev', null, 'claude')));
  assert.equal(alternate.cwd, f.project);
  assert.deepEqual(alternate.emits, dev.emits);
  assert.deepEqual(p.rules.agents[alternate.to].command, ['hub-session', 'claude']);
  const policy = JSON.parse(p.files['detour-policy.json']);
  assert.equal(resolveFallback('dev', dev.to, { policy, cwd: f.project }), 'coord-acp-claude');
  f.config.worker.capacity = 7;
  assert.equal(planSessionWiring({ ...f, projects: [f.project] }).config.worker.capacity, 7);
  f.config.worker.capacity = 0;
  assert.throws(() => planSessionWiring({ ...f, projects: [f.project] }), /capacity/);
});
test('dry-run has zero filesystem writes; apply requires maintenance and rejects a live service', async t => {
  const f = fixture(t);
  const before = readdirSync(f.root);
  const result = await migrateSessionWiring({ ...f, projects: [f.project], dryRun: true });
  assert.equal(result.changed, true);
  assert.deepEqual(readdirSync(f.root), before);
  await assert.rejects(migrateSessionWiring({ ...f, projects: [f.project] }), /maintenance/);
  await assert.rejects(migrateSessionWiring({ ...f, projects: [f.project], maintenance: true, assertOffline: async () => { throw new Error('live service'); } }), /live service/);
});

test('upgrade previews and installs launchers for saved native billing modes, including tier and bridge calls', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const bin = path.join(f.root, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  f.raw.agents.claude.program = process.execPath;
  f.settings.enabled = true;
  f.settings.platforms = { codex: { light: 'c1', standard: 'c2', heavy: 'c3' }, claude: { light: 'a1', standard: 'a2', heavy: 'a3' } };
  f.settings.billingByPlatform = { codex: 'pay-as-you-go', claude: 'subscription' };
  const rulesFile = path.join(f.root, 'rules.json');
  const settingsFile = path.join(f.root, 'platform-models.json');
  writeFileSync(rulesFile, JSON.stringify(f.raw));
  writeFileSync(settingsFile, JSON.stringify(f.settings));
  const env = { ...process.env, PATH: bin, HOME: f.root };
  const before = new Map(readdirSync(f.root, { recursive: true, withFileTypes: true })
    .map(entry => [path.join(entry.parentPath, entry.name), entry.isFile() ? readFileSync(path.join(entry.parentPath, entry.name)) : null]));
  const preview = spawnSync(process.execPath, [path.join(f.consoleDir, 'scripts/migrate-session-wiring.mjs'),
    '--root', f.root, '--console-dir', f.consoleDir, '--project', f.project, '--dry-run'], { env, encoding: 'utf8', timeout: 10000 });
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(JSON.parse(preview.stdout).billingLaunchers, { install: ['claude', 'codex'], skipped: [] });
  assert.deepEqual(readdirSync(f.root, { recursive: true }).sort(), [...before.keys()].map(file => path.relative(f.root, file)).sort());
  for (const [file, bytes] of before) if (bytes) assert.deepEqual(readFileSync(file), bytes);

  const options = { root: f.root, consoleDir: f.consoleDir, projects: [f.project], env };
  let checks = 0;
  const maintenance = { ...options, maintenance: true, assertOffline: async () => {}, check: async (_config, draft) => {
    checks++;
    const rules = JSON.parse(readFileSync(draft));
    for (const id of ['codex', 'claude']) assert.equal(existsSync(rules.agents[id].program), true);
  } };
  assert.deepEqual((await migrateSessionWiring(maintenance)).billingLaunchers, { install: ['claude', 'codex'], skipped: [] });
  const directory = path.join(f.root, 'billing-launchers');
  const rules = JSON.parse(readFileSync(rulesFile));
  for (const [id, original] of [['codex', path.join(bin, 'codex')], ['claude', process.execPath]]) {
    const launcher = rules.agents[id].program;
    assert.equal(path.dirname(launcher), directory);
    assert.deepEqual(JSON.parse(readFileSync(`${launcher}.json`)), { platform: id, program: original });
    for (const tier of ['light', 'standard', 'heavy']) {
      const source = `${id}-tier-${tier}`;
      assert.equal(rules.agents[source].program, launcher);
      const bridge = rules.agents[`coord-acp-${source}`];
      assert.deepEqual(bridge.command, ['hub-session', source]);
      const { launch } = resolveWorkerLaunch({ root: f.root, rulesFile, projectRoots: [f.project] }, { cwd: f.project, command: bridge.command, model: bridge.model });
      assert.equal(launch.program, launcher);
    }
  }
  assert.deepEqual(readFileSync(settingsFile), before.get(settingsFile));
  const files = readdirSync(directory);
  assert.equal(files.length, 4);
  const second = await migrateSessionWiring(maintenance);
  assert.equal(second.changed, false);
  assert.deepEqual(second.billingLaunchers, { install: [], skipped: [] });
  assert.deepEqual(readdirSync(directory), files);
  assert.equal(checks, 1);
  assert.equal((await migrateSessionWiring({ ...options, dryRun: true })).changed, false);

  rmSync(rules.agents.codex.program);
  assert.deepEqual((await migrateSessionWiring({ ...options, dryRun: true })).billingLaunchers.install, ['codex']);
  assert.equal(existsSync(rules.agents.codex.program), false);
  assert.equal((await migrateSessionWiring(maintenance)).changed, true);
  assert.deepEqual(readdirSync(directory), files);
  assert.equal((await migrateSessionWiring(maintenance)).changed, false);
});

test('upgrade skips absent and unset billing modes and reports missing native executables', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const rulesFile = path.join(f.root, 'rules.json');
  const settingsFile = path.join(f.root, 'platform-models.json');
  const directory = path.join(f.root, 'billing-launchers');
  f.raw.agents.codex.program = path.join(f.root, 'missing-codex');
  f.raw.agents.claude.program = process.execPath;
  writeFileSync(rulesFile, JSON.stringify(f.raw));
  const options = { root: f.root, consoleDir: f.consoleDir, projects: [f.project], maintenance: true, assertOffline: async () => {}, check: async () => {} };
  for (const modes of [undefined, { codex: 'subscription', claude: 'unknown' }]) {
    const saved = JSON.stringify({ ...f.settings, billingByPlatform: modes });
    writeFileSync(settingsFile, saved);
    const result = await migrateSessionWiring(options);
    assert.deepEqual(result.billingLaunchers, { install: [], skipped: modes ? [{ platform: 'codex', agent: 'codex', reason: 'executable-not-found' }] : [] });
    assert.equal(existsSync(directory), false);
    const rules = JSON.parse(readFileSync(rulesFile));
    assert.deepEqual(rules.agents.codex, f.raw.agents.codex);
    assert.deepEqual(rules.agents.claude, f.raw.agents.claude);
    assert.equal(readFileSync(settingsFile, 'utf8'), saved);
  }
});

test('Windows migration leaves the executable and launcher directory unchanged', async t => {
  const f = fixture(t);
  f.settings.billingByPlatform = { codex: 'subscription' };
  f.raw.agents.codex.program = process.execPath;
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  t.after(() => Object.defineProperty(process, 'platform', platform));
  assert.equal(prepareNativeBillingLauncher(f.root, { platform: 'codex', program: process.execPath }), process.execPath);
  const options = { ...f, projects: [f.project], maintenance: true, assertOffline: async () => {}, check: async () => {} };
  const result = await migrateSessionWiring(options);
  assert.deepEqual(result.billingLaunchers, { install: [], skipped: [{ platform: 'codex', reason: 'unsupported-platform' }] });
  assert.equal(existsSync(path.join(f.root, 'billing-launchers')), false);
  const rules = JSON.parse(readFileSync(path.join(f.root, 'rules.json')));
  assert.equal(rules.agents.codex.program, process.execPath);
});
test('validated migration is idempotent and failed multi-file install restores original bytes', async t => {
  const f = fixture(t);
  const original = readFileSync(path.join(f.root, 'rules.json'), 'utf8');
  let writes = 0;
  const options = { ...f, projects: [f.project], maintenance: true, assertOffline: async () => {}, check: async () => {} };
  await assert.rejects(migrateSessionWiring({ ...options, afterWrite: () => { if (++writes === 2) throw new Error('injected interruption'); } }), /injected interruption/);
  assert.equal(readFileSync(path.join(f.root, 'rules.json'), 'utf8'), original);
  const applied = await migrateSessionWiring(options);
  assert.equal(applied.changed, true);
  assert.equal(JSON.parse(readFileSync(path.join(f.root, 'config.json'))).worker.capacity, 4);
  assert.equal((await migrateSessionWiring(options)).changed, false);
});
test('overlapping custom subscriptions fail before any mutation', t => {
  const f = fixture(t);
  f.raw.rules.push({ name: 'custom', when: { source: 'console', types: ['dag.*'] }, to: 'codex' });
  assert.throws(() => planSessionWiring({ ...f, projects: [f.project] }), /接收|consumer|订阅/);
});
test('tier wildcard collision fails even when base events have exactly one receiver', t => {
  const f = fixture(t);
  f.settings.enabled = true;
  f.settings.platforms = { codex: { light: 'c1', standard: 'c2', heavy: 'c3' }, claude: { light: 'a1', standard: 'a2', heavy: 'a3' } };
  f.raw.rules.push({ name: 'tier-custom', when: { source: 'console', types: ['dag.project.dev.*'] }, to: 'codex' });
  assert.throws(() => planSessionWiring({ ...f, projects: [f.project] }), /接收|consumer|订阅/);
});

test('migration reuses custom exact DAG receivers and preserves their execution settings', t => {
  const f = fixture(t);
  const custom = { name: 'my-project-developer', when: { source: 'console', types: ['dag.project.dev'] }, to: 'codex', cwd: f.project,
    prompt: 'Keep my project guidance', parallel: 2, resume: true, emits: { source: 'console', types: ['custom.audit'] } };
  f.raw.rules.push(custom);
  const plan = planSessionWiring({ ...f, projects: [f.project] });
  const installed = plan.rules.rules.filter(rule => rule.when.types.includes('dag.project.dev'));
  assert.equal(installed.length, 1);
  assert.deepEqual(installed[0], { ...custom, to: 'coord-acp-codex', emits: { source: 'console', types: ['custom.audit', 'dag.node.advance'] } });
});

test('an existing scheduling receiver gains its missing command outlet without losing custom settings', t => {
  const f = fixture(t);
  f.raw.rules.push({ name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: f.consoleDir, prompt: 'custom coord', parallel: 3, emits: { source: 'console', types: ['custom.audit'] } });
  const receiver = planSessionWiring({ ...f, projects: [f.project] }).rules.rules.find(rule => rule.when.types.includes('scheduling.message'));
  assert.equal(receiver.prompt, 'custom coord');
  assert.equal(receiver.parallel, 3);
  assert.deepEqual(receiver.emits, { source: 'console', types: ['custom.audit', 'sched.command'] });
});

function killMigrationAfter(f, count) {
  const moduleUrl = pathToFileURL(path.resolve('src/session-wiring-migration.mjs')).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { migrateSessionWiring } from ${JSON.stringify(moduleUrl)};
    const options = JSON.parse(process.argv[1]);
    let writes = 0;
    await migrateSessionWiring({ ...options, maintenance: true, assertOffline: async () => {}, check: async () => {},
      afterWrite: () => { if (++writes === ${count}) process.kill(process.pid, 'SIGKILL'); } });
  `, JSON.stringify({ root: f.root, consoleDir: f.consoleDir, projects: [f.project] })], { cwd: f.consoleDir, encoding: 'utf8', timeout: 10000 });
  assert.equal(child.error, undefined, child.stderr);
  // Windows TerminateProcess returns exit status 1, not a POSIX signal.
  if (process.platform === 'win32') assert.equal(child.status, 1, child.stderr);
  else assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.equal(existsSync(path.join(f.root, '.session-wiring-transaction.json')), true);
  assert.equal(existsSync(path.join(f.root, '.session-wiring-maintenance')), true);
  // A killed process leaves the shared lock until its documented stale interval expires.
  // Age only that lock to exercise recovery without making the test sleep for a minute.
  const stale = new Date(Date.now() - 61000);
  utimesSync(path.join(f.root, '.console-state.lock'), stale, stale);
}

for (const writes of [1, 2, 4]) test(`SIGKILL after file ${writes} leaves a recoverable journal and restores bytes/modes`, async t => {
  const f = fixture(t);
  chmodSync(path.join(f.root, 'rules.json'), 0o640);
  const before = Object.fromEntries(['config.json', 'rules.json', 'platform-models.json'].map(name => [name, { bytes: readFileSync(path.join(f.root, name)), mode: statSync(path.join(f.root, name)).mode & 0o777 }]));
  killMigrationAfter(f, writes);
  const journalFile = path.join(f.root, '.session-wiring-transaction.json');
  if (process.platform !== 'win32') assert.equal(statSync(journalFile).mode & 0o777, 0o600);
  if (writes === 2) {
    // Exercise the shipped CLI and its actual offline checks after a real killed process.
    const recovered = spawnSync(process.execPath, [path.resolve('scripts/migrate-session-wiring.mjs'), '--root', f.root, '--maintenance', '--recover', '--console-url', 'http://127.0.0.1:1'], { cwd: f.consoleDir, encoding: 'utf8', timeout: 10000 });
    assert.equal(recovered.status, 0, recovered.stderr);
    assert.deepEqual(JSON.parse(recovered.stdout), { recovered: true, changed: false });
  } else assert.deepEqual(await migrateSessionWiring({ root: f.root, maintenance: true, recover: true, assertOffline: async () => {} }), { recovered: true, changed: false });
  for (const [name, original] of Object.entries(before)) {
    assert.deepEqual(readFileSync(path.join(f.root, name)), original.bytes);
    assert.equal(statSync(path.join(f.root, name)).mode & 0o777, original.mode);
  }
  for (const name of ['detour-policy.json', 'plugins/console-acp/agent.ts', 'plugins/hub-acp/agent.ts', '.session-wiring-transaction.json', '.session-wiring-maintenance']) assert.equal(existsSync(path.join(f.root, name)), false, name);
  const options = { root: f.root, consoleDir: f.consoleDir, projects: [f.project], maintenance: true, assertOffline: async () => {}, check: async () => {} };
  assert.equal((await migrateSessionWiring(options)).changed, true);
  assert.equal((await migrateSessionWiring(options)).changed, false);
});

test('crash recovery refuses intervening edits and retains the private journal and maintenance marker', async t => {
  const f = fixture(t);
  killMigrationAfter(f, 2);
  const file = path.join(f.root, 'rules.json');
  const external = Buffer.from('external edit after process crash\n');
  writeFileSync(file, external);
  const journal = readFileSync(path.join(f.root, '.session-wiring-transaction.json'));
  await assert.rejects(migrateSessionWiring({ root: f.root, maintenance: true, recover: true, assertOffline: async () => {} }), /recovery conflict: rules.json/);
  assert.deepEqual(readFileSync(file), external);
  assert.deepEqual(readFileSync(path.join(f.root, '.session-wiring-transaction.json')), journal);
  assert.equal(existsSync(path.join(f.root, '.session-wiring-maintenance')), true);
});

test('configured console URL is emitted into the installed plugin rather than the default port', t => {
  const f = fixture(t);
  const plan = planSessionWiring({ ...f, projects: [f.project], consoleUrl: 'http://127.0.0.1:50888' });
  assert.match(plan.files['plugins/console-acp/agent.ts'], /http:\/\/127\.0\.0\.1:50888/);
  assert.doesNotMatch(plan.files['plugins/console-acp/agent.ts'], /50761/);
});

test('project role overrides and read-only review policies remain executable after migration', t => {
  const f = fixture(t);
  f.raw.agents.special = { ...f.raw.agents.codex, model: 'project-model' };
  f.raw.agents.claude.access = 'read';
  f.settings.roles.coord = { primary: 'codex', fallback: 'special' };
  f.settings.roles.dev = { primary: 'codex', fallback: 'special' };
  writeFileSync(path.join(f.root, 'detour-policy.json'), JSON.stringify({ projects: { [f.project]: { dev: { primary: 'special', fallback: 'codex' } } } }));
  const plan = planSessionWiring({ ...f, projects: [f.project] });
  assert.equal(plan.rules.rules.find(rule => rule.when.types.includes('dag.project.dev')).to, 'coord-acp-special');
  const policy = JSON.parse(plan.files['detour-policy.json']);
  assert.equal(policy.defaults.review.primary, 'claude');
  assert.equal(policy.projects[f.project].dev.primary, 'coord-acp-special');
  assert.equal(plan.rules.agents[policy.projects[f.project].dev.fallback].use, 'hub-acp');
});

test('active detours prevent preview and apply with zero config writes', async t => {
  const f = fixture(t);
  const installed = planSessionWiring({ ...f, projects: [f.project] });
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(installed.rules));
  const rule = installed.rules.rules.find(r => r.when.types.includes('dag.project.dev'));
  writeFileSync(path.join(f.root, 'detours.json'), JSON.stringify({ detours: [{ id: 'cooldown', status: 'detoured', rules: [{ name: rule.name, originalTo: rule.to }], blockedAgent: rule.to, fallbackAgent: 'coord-acp-claude' }] }));
  const before = readFileSync(path.join(f.root, 'rules.json'));
  const options = { root: f.root, consoleDir: f.consoleDir, projects: [f.project] };
  await assert.rejects(migrateSessionWiring({ ...options, dryRun: true }), /频限绕行/);
  await assert.rejects(migrateSessionWiring({ ...options, maintenance: true, assertOffline: async () => {}, check: async () => {} }), /频限绕行/);
  assert.deepEqual(readFileSync(path.join(f.root, 'rules.json')), before);
  assert.equal(existsSync(path.join(f.root, '.session-wiring-transaction.json')), false);
});
test('a single registered platform can install without prior tier settings and reenter', async t => {
  const f = fixture(t); delete f.raw.agents.claude;
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(f.raw));
  rmSync(path.join(f.root, 'platform-models.json'));
  const options = { root: f.root, consoleDir: f.consoleDir, projects: [f.project], maintenance: true, assertOffline: async () => {}, check: async () => {} };
  assert.equal((await migrateSessionWiring(options)).changed, true);
  const settings = JSON.parse(readFileSync(path.join(f.root, 'platform-models.json')));
  assert.equal(settings.enabled, false);
  assert.deepEqual(settings.roles.coord, { primary: 'codex', fallback: 'codex' });
  assert.equal((await migrateSessionWiring(options)).changed, false);
});
test('upgrading into a new release directory relocates only the recognized scheduling action command', t => {
  const f = fixture(t);
  const removed = path.join(f.root, 'removed-release');
  f.raw.rules.push({ name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: removed });
  f.raw.agents['sched-action'] = { use: 'command', worker: 'local', command: [process.execPath, '/previous-release/scripts/sched-action.mjs'] };
  f.raw.rules.push({ name: '调度动作执行', when: { source: 'console', types: ['sched.command'] }, to: 'sched-action', cwd: '/previous-release' });
  const result = planSessionWiring({ ...f, projects: [f.project] });
  assert.deepEqual(result.rules.agents['sched-action'].command, [process.execPath, path.join(f.consoleDir, 'scripts/sched-action.mjs')]);
  assert.equal(result.rules.rules.find(r => r.name === '调度动作执行').cwd, f.consoleDir);
  assert.equal(existsSync(removed), false);
  assert.equal(result.rules.rules.find(r => r.name === '调度会话执行').cwd, f.consoleDir);
  f.raw.agents['sched-action'].command.push('--custom');
  assert.throws(() => planSessionWiring({ ...f, projects: [f.project] }), /冲突/);
});
