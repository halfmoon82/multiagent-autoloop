import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, statSync, existsSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyPlatformModels, discoverPlatforms } from '../src/platform-models.mjs';

const fixture = () => {
  const root = mkdtempSync(path.join(tmpdir(), 'wb-register-'));
  const rulesFile = path.join(root, 'rules.json');
  const raw = { sources: { local: { name: 'local' } }, agents: {
    workbuddy: { name: 'WorkBuddy', use: 'acp', worker: 'local', access: 'read', command: ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'plan'], model: 'base-model' },
    'workbuddy-tier-heavy': { name: 'heavy', use: 'acp', worker: 'local', access: 'read', command: ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'plan', '--model', 'heavy-model'], model: 'heavy-model' },
    other: { use: 'codex', worker: 'local', access: 'full' },
  }, rules: [{ name: 'dev', to: 'workbuddy', when: { source: 'local', types: ['dev'] }, prompt: 'keep', cwd: root }], elsewhere: [] };
  writeFileSync(rulesFile, JSON.stringify(raw), { mode: 0o640 });
  chmodSync(rulesFile, 0o640);
  return { root, rulesFile, raw };
};

test('registration preserves read intent by default, previews explicit developer migration, validates before atomic backup', async () => {
  const { configureWorkBuddy } = await import('../src/workbuddy-registration.mjs');
  const f = fixture();
  const options = { ...f, agent: 'workbuddy', consoleUrl: 'http://127.0.0.1:50761', check: () => {} };
  const unchanged = await configureWorkBuddy(options);
  assert.equal(unchanged.changed, false);
  const before = readFileSync(f.rulesFile, 'utf8');
  const preview = await configureWorkBuddy({ ...options, intent: 'dev', dryRun: true });
  assert.equal(preview.changed, true);
  assert.equal(readFileSync(f.rulesFile, 'utf8'), before);
  assert.equal(existsSync(path.join(f.root, 'plugins')), false);
  await assert.rejects(configureWorkBuddy({ ...options, intent: 'dev', check: () => { throw Error('invalid draft'); } }), /invalid draft/);
  assert.equal(readFileSync(f.rulesFile, 'utf8'), before);
  const result = await configureWorkBuddy({ ...options, intent: 'dev' });
  const saved = JSON.parse(readFileSync(f.rulesFile, 'utf8'));
  const pluginText = readFileSync(path.join(f.root, 'plugins/console-acp/agent.ts'), 'utf8');
  const plugin = (await import(`data:text/javascript;base64,${Buffer.from(pluginText).toString('base64')}`)).default;
  const pluginCommand = plugin.command({ prompt: 'fixture', access: 'edit' });
  assert.equal(pluginCommand[0], process.execPath);
  assert.equal(pluginCommand[2], 'http://127.0.0.1:50761');
  assert.equal(JSON.parse(pluginCommand[3]).prompt, 'fixture');
  assert.deepEqual(plugin.read('{"started":true,"session":"fixture"}\n{"finished":true,"text":"reply"}\n', 0, ''), { started: true, session: 'fixture', finished: true, text: 'reply' });
  assert.match(plugin.read('{"started":true}\n', 1, 'fixture failure').error, /fixture failure/);
  assert.equal(readFileSync(result.backup, 'utf8'), before);
  assert.equal(statSync(f.rulesFile).mode & 0o777, 0o640);
  assert.deepEqual(saved.rules, f.raw.rules);
  assert.deepEqual(saved.agents.other, f.raw.agents.other);
  assert.equal(saved.agents.workbuddy.use, 'console-acp');
  assert.equal(saved.agents.workbuddy.access, 'edit');
  assert.deepEqual(saved.agents.workbuddy.command, ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'default']);
  assert.equal(saved.agents['workbuddy-tier-heavy'].model, 'heavy-model');
  assert.deepEqual(saved.agents['workbuddy-tier-heavy'].command, ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'default', '--model', 'heavy-model']);
  assert.deepEqual(Object.keys(saved.agents.workbuddy).sort(), ['access', 'command', 'model', 'name', 'use', 'worker']);
  const platforms = discoverPlatforms(saved, { catalog: { acp: () => ['base-model', 'heavy-model'] }, probe: () => ({ executable: true, sessionAdapter: 'verified-acp', authStatus: 'unknown' }) });
  const buddy = platforms.find(item => item.id === 'workbuddy');
  assert.equal(buddy.sessionCapable, true);
  assert.equal(buddy.models.includes('heavy-model'), true);
  assert.equal(buddy.availability, 'unknown', 'handshake must not fabricate authentication');
  assert.equal((await configureWorkBuddy(options)).changed, false, 're-running without intent preserves developer intent too');
  await configureWorkBuddy({ ...options, intent: 'audit' });
  const audit = JSON.parse(readFileSync(f.rulesFile, 'utf8'));
  assert.equal(audit.agents.workbuddy.use, 'acp');
  assert.equal(audit.agents.workbuddy.access, 'read');
  assert.deepEqual(audit.agents['workbuddy-tier-heavy'].command, ['/opt/bin/codebuddy', '--acp', '--permission-mode', 'plan', '--model', 'heavy-model']);
});

test('registration requires explicit intent for a new executor and rejects unsafe modes or remote console', async () => {
  const { configureWorkBuddy } = await import('../src/workbuddy-registration.mjs');
  const f = fixture();
  for (const patch of [{ agent: 'new-buddy' }, { intent: 'full' }, { intent: 'dev', consoleUrl: 'https://example.com' }]) {
    await assert.rejects(configureWorkBuddy({ ...f, agent: 'workbuddy', check: () => {}, ...patch }));
  }
});

test('saved Hub tiers can be reconfigured for development and switched to audit', async () => {
  const { configureWorkBuddy } = await import('../src/workbuddy-registration.mjs');
  const f = fixture();
  const options = { ...f, intent: 'dev', check: async () => {} };
  await configureWorkBuddy(options);
  await applyPlatformModels(f, {
    enabled: true,
    platforms: { workbuddy: { light: 'light-model', standard: 'standard-model', heavy: 'heavy-model' }, other: { light: 'fallback-model', standard: 'fallback-model', heavy: 'fallback-model' } },
    roles: Object.fromEntries(['dev', 'review', 'coord'].map(role => [role, { primary: 'workbuddy', fallback: 'other' }])),
    sessions: { coord: { tier: 'light' }, normal: { platform: 'workbuddy', tier: 'light' }, design: { platform: 'workbuddy', tier: 'standard' } },
  }, { check: async () => {}, catalog: { acp: () => ['light-model', 'standard-model', 'heavy-model'] },
    probePlatform: async () => ({ executable: true, authStatus: 'unknown', sessionAdapter: 'verified-acp' }) });
  const before = readFileSync(f.rulesFile, 'utf8');
  assert.equal(JSON.parse(before).agents['workbuddy-tier-heavy'].use, 'hub-acp');
  await configureWorkBuddy({ ...options, dryRun: true });
  assert.equal(readFileSync(f.rulesFile, 'utf8'), before);
  await configureWorkBuddy(options);
  const dev = JSON.parse(readFileSync(f.rulesFile, 'utf8'));
  assert.equal(dev.agents.workbuddy.use, 'console-acp');
  for (const tier of ['light', 'standard', 'heavy']) {
    const agent = dev.agents[`workbuddy-tier-${tier}`];
    assert.equal(agent.use, 'hub-acp');
    assert.equal(agent.access, 'edit');
    assert.ok(agent.command.includes('default'));
    assert.ok(agent.command.includes(`${tier}-model`));
  }
  await configureWorkBuddy({ ...options, intent: 'audit', dryRun: true });
  assert.equal(readFileSync(f.rulesFile, 'utf8'), JSON.stringify(dev, null, 2) + '\n');
  await configureWorkBuddy({ ...options, intent: 'audit' });
  const audit = JSON.parse(readFileSync(f.rulesFile, 'utf8'));
  for (const id of ['workbuddy', ...['light', 'standard', 'heavy'].map(tier => `workbuddy-tier-${tier}`)]) {
    assert.equal(audit.agents[id].use, 'acp');
    assert.equal(audit.agents[id].access, 'read');
    assert.ok(audit.agents[id].command.includes('plan'));
  }
  assert.deepEqual(audit.rules, dev.rules);
  assert.deepEqual(audit.agents.other, dev.agents.other);
});
