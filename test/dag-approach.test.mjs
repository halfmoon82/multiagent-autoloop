import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCrossPlatformApproachChooser } from '../src/dag-approach.mjs';
import { dagPlatformEventType } from '../src/dag-runtime.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const fallback = { reason: 'auto-escalate-after-3-attempts', tierBump: 1 };
const probe = agent => ({ verdict: agent.model === 'broken-model' ? 'broken' : 'unknown', executable: true });
function setup(t, { enabled = true } = {}) {
  const root = mkdtempSync(path.join(repo, '.approach-中文 空格-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  const agents = {
    engineer: { use: 'codex', worker: 'local', access: 'edit', model: 'gpt-fixture' },
    critic: { use: 'claude', worker: 'local', access: 'edit', model: 'claude-fixture' },
    spare: { use: 'acp', command: ['fixture-acp', '--acp'], worker: 'local', access: 'edit', model: 'gemini-fixture' },
    scanner: { use: 'command', command: ['fixture-scan'], worker: 'local', access: 'full' },
  };
  const settings = {
    enabled,
    roles: { dev: { primary: 'engineer', fallback: 'critic' }, review: { primary: 'engineer', fallback: 'critic' } },
    platforms: Object.fromEntries(['engineer', 'critic', 'spare'].map(id => [id, { light: `${id}-light`, standard: `${id}-standard`, heavy: `${id}-heavy` }])),
  };
  for (const [id, tiers] of Object.entries(settings.platforms)) {
    for (const [tier, model] of Object.entries(tiers)) agents[`${id}-tier-${tier}`] = { ...agents[id], model };
  }
  const project = path.join(repo, 'demo');
  // 生产由 buildRules 生成：每个备用平台每档一条换打法路由；这里为全部平台预置，便于单测按平台筛选。
  const via = ['engineer', 'critic', 'spare'].flatMap(id => ['dev', 'review'].flatMap(role => ['light', 'standard', 'heavy']
    .map(tier => ({ to: `${id}-tier-${tier}`, when: { types: [dagPlatformEventType(project, role, tier, id)] } }))));
  const raw = { agents, rules: via };
  const write = (file, value) => writeFileSync(path.join(root, file), JSON.stringify(value));
  const save = () => { write('rules.json', raw); write('platform-models.json', settings); };
  save();
  const choose = createCrossPlatformApproachChooser({ config, probe });
  const run = { role: 'dev', attempt: 3, platform: 'engineer', tier: 'standard', project };
  return { config, raw, settings, write, save, choose, run, project };
}

test('prefers the configured heterogeneous fallback and preserves tier escalation', async t => {
  const s = setup(t);
  const before = readFileSync(s.config.rulesFile, 'utf8');
  const out = await s.choose({ nodeId: 'repair', run: s.run });
  assert.equal(out.platform, 'critic');
  assert.equal(out.agent, 'critic-tier-heavy');
  assert.equal(out.model, 'critic-heavy');
  assert.equal(out.tierBump, 1);
  assert.match(out.reason, /engineer.*critic/);
  assert.equal(readFileSync(s.config.rulesFile, 'utf8'), before);
});

test('uses policy defaults and discovers the current executor from the DAG route', async t => {
  const s = setup(t);
  delete s.settings.roles;
  s.write('detour-policy.json', { defaults: { dev: { primary: 'engineer', fallback: 'spare' } } });
  s.raw.rules.push({ to: 'engineer-tier-standard', when: { types: ['dag.demo.dev.standard'] } });
  s.save();
  const out = await s.choose({ nodeId: 'repair', run: { role: 'dev', project: path.join(repo, 'demo'), tier: 'standard', attempt: 3 } });
  assert.equal(out.platform, 'spare');
});

test('active quota detours exclude the blocked platform, including other models and same-host aliases', async t => {
  const s = setup(t);
  s.raw.agents['critic-alias'] = { ...s.raw.agents.critic };
  s.save();
  s.write('detours.json', { detours: [{ status: 'detoured', blockedAgent: 'critic-alias', blockedModel: 'critic-heavy' }] });
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
  s.write('detours.json', { detours: [{ status: 'detoured', blockedAgent: 'critic-tier-light', blockedModel: 'critic-light' }] });
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
  s.write('detours.json', { detours: [{ status: 'reverted', blockedAgent: 'critic-tier-heavy' }] });
  assert.equal((await s.choose({ run: s.run })).platform, 'critic');
});

test('skips broken and non-AI targets; reads changed configuration on each call', async t => {
  const s = setup(t);
  s.raw.agents.critic.model = 'broken-model';
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
  s.settings.roles.dev.fallback = 'scanner';
  delete s.raw.agents.spare;
  s.save();
  assert.deepEqual(await s.choose({ run: s.run }), fallback);
});

test('dev needs a writable selected executor, while review can use read-only', async t => {
  const s = setup(t);
  s.raw.agents.critic.access = 'read';
  s.raw.agents['critic-tier-heavy'].access = 'read';
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
  assert.equal((await s.choose({ run: { ...s.run, role: 'review' } })).platform, 'critic');
  s.raw.agents.critic.access = 'edit';
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare', 'tier executor permissions are also checked');
});

test('same-host aliases are never advertised as a platform switch', async t => {
  const s = setup(t, { enabled: false });
  s.raw.agents.alias = { ...s.raw.agents.engineer };
  s.settings.roles.dev.fallback = 'alias';
  s.save();
  assert.notEqual((await s.choose({ run: s.run })).platform, 'alias');
});

test('disabled tiers have no per-platform route, so escalation stays on the current platform', async t => {
  const s = setup(t, { enabled: false });
  assert.deepEqual(await s.choose({ run: s.run }), fallback);
});

test('a platform switch is proposed only when a rule consumes that platform route', async t => {
  const s = setup(t);
  const heavy = dagPlatformEventType(s.project, 'dev', 'heavy', 'critic');
  s.raw.rules = s.raw.rules.filter(rule => rule.when.types[0] !== heavy);
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare', 'unroutable fallback is skipped');
  s.raw.rules = s.raw.rules.filter(rule => !rule.when.types[0].includes('.dev.heavy.'));
  s.save();
  assert.deepEqual(await s.choose({ run: s.run }), fallback, 'no executable route keeps a truthful same-platform escalation');
  s.raw.rules.push({ to: 'engineer-tier-heavy', when: { types: [heavy] } });
  s.save();
  assert.deepEqual(await s.choose({ run: s.run }), fallback, 'a route bound to another platform is not a switch');
  assert.deepEqual(await s.choose({ run: { ...s.run, project: undefined } }), fallback, 'unknown project cannot be routed');
});

test('unconfigured or missing tier executors are excluded', async t => {
  const s = setup(t);
  s.settings.platforms.critic.heavy = '';
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
  s.settings.platforms.critic.heavy = 'critic-heavy';
  delete s.raw.agents['critic-tier-heavy'];
  s.save();
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
});

test('single-platform and unknown-current environments safely keep the default escalation', async t => {
  const s = setup(t);
  delete s.raw.agents.critic;
  delete s.raw.agents.spare;
  s.save();
  assert.deepEqual(await s.choose({ run: s.run }), fallback);
  delete s.settings.roles;
  s.save();
  assert.deepEqual(await s.choose({ run: { role: 'dev', attempt: 3 } }), fallback);
});

test('missing or corrupt runtime files and probe failures do not throw', async t => {
  const s = setup(t);
  for (const file of ['platform-models.json', 'rules.json', 'detours.json', 'detour-policy.json']) {
    s.save();
    s.write('detours.json', { detours: [] });
    s.write('detour-policy.json', {});
    writeFileSync(path.join(s.config.root, file), '{');
    assert.deepEqual(await s.choose({ run: s.run }), fallback, file);
  }
  const missing = createCrossPlatformApproachChooser({ config: { root: path.join(s.config.root, 'missing') } });
  assert.deepEqual(await missing({ run: s.run }), fallback);
  s.save();
  const brokenProbe = createCrossPlatformApproachChooser({ config: s.config, probe: () => { throw new Error('probe unavailable'); } });
  assert.deepEqual(await brokenProbe({ run: s.run }), fallback);
});

test('derives the failing route and bumped tier from the node contract when run.tier is absent', async t => {
  const s = setup(t);
  s.raw.rules.push({ to: 'critic-tier-light', when: { types: ['dag.demo.dev.light'] } });
  s.save();
  const run = { role: 'dev', project: path.join(repo, 'demo'), attempt: 3,
    nodes: [{ id: 'repair', complexity: 'light', contract: { files: ['src/view.mjs'] } }] };
  const out = await s.choose({ nodeId: 'repair', run });
  assert.notEqual(out.platform, 'critic');
  assert.equal(out.tier, 'standard');
  assert.equal(out.model, `${out.platform}-standard`);
});

test('review escalation respects the sensitive-node heavy floor even with a stale light tier', async t => {
  const s = setup(t);
  const out = await s.choose({ nodeId: 'repair', run: { ...s.run, role: 'review', tier: 'light',
    nodes: [{ id: 'repair', complexity: 'light', risk: ['security'] }] } });
  assert.equal(out.tier, 'heavy');
  assert.equal(out.model, 'critic-heavy');
});

test('controlled tier aliases in detour records exclude the same platform', async t => {
  const s = setup(t);
  s.raw.agents['critic-alias'] = { ...s.raw.agents.critic };
  s.save();
  s.write('detours.json', { detours: [{ status: 'detoured', blockedAgent: 'coord-acp-critic-alias-tier-light', blockedModel: 'old-model' }] });
  assert.equal((await s.choose({ run: s.run })).platform, 'spare');
});

test('ambiguous actual routes preserve the default escalation instead of guessing a failed platform', async t => {
  const s = setup(t);
  s.raw.rules.push(
    { to: 'engineer-tier-standard', when: { types: ['dag.demo.dev.standard'] } },
    { to: 'critic-tier-standard', when: { types: ['dag.demo.dev.standard'] } },
  );
  s.save();
  assert.deepEqual(await s.choose({ nodeId: 'repair', run: { role: 'dev', project: path.join(repo, 'demo'), tier: 'standard' } }), fallback);
});
