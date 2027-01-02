import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';
import { buildRules, ensureProjectDagRoutes } from '../src/platform-models.mjs';
import { recordDetour, revertDetour, readDetours, setDetourPersisterForTest } from '../src/detour.mjs';
import { loadPolicy, resolveFallback } from '../src/detour-policy.mjs';
import { assertDagConsumers } from '../src/dag-wiring.mjs';
import { prChainEventType, resolvePrRoute } from '../src/pr-review-chain.mjs';

const pair = { primary: 'codex', fallback: 'claude' };
const settings = enabled => ({ enabled, platforms: { codex: { light: 'c-light', standard: 'c-standard', heavy: 'c-heavy' }, claude: { light: 'a-light', standard: 'a-standard', heavy: 'a-heavy' } }, roles: { coord: pair, dev: pair, review: { primary: 'claude', fallback: 'codex' } }, sessions: { coord: { tier: 'standard' } } });
const raw = () => ({ sources: { console: {} }, agents: { codex: { use: 'codex', worker: 'local', model: 'c-exact' }, claude: { use: 'claude', worker: 'local', model: 'a-exact' } }, rules: [{ name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: '/control' }] });

for (const enabled of [false, true]) test(`project routes are controlled and stable after repeated saves (tiers=${enabled})`, () => {
  const source = raw();
  const first = buildRules(source, settings(enabled), { dagProjects: ['/projects/old', '/projects/new'] });
  for (const project of ['old', 'new']) for (const role of ['dev', 'review']) {
    const rule = first.rules.find(r => r.when.types.includes(`dag.${project}.${role}`));
    assert.ok(rule, 'missing base receiver');
    assert.equal(rule.cwd, `/projects/${project}`);
    assert.equal(first.agents[rule.to].use, 'hub-acp');
    assert.deepEqual(first.agents[rule.to].command, ['hub-session', role === 'dev' ? 'codex' : 'claude']);
    if (enabled) {
      const tier = first.rules.find(r => r.when.types.includes(`dag.${project}.${role}.standard`));
      assert.deepEqual(first.agents[tier.to].command, ['hub-session', `${role === 'dev' ? 'codex' : 'claude'}-tier-standard`]);
    }
  }
  assert.deepEqual(first.agents.codex, source.agents.codex);
  assert.deepEqual(buildRules(first, settings(enabled), { dagProjects: ['/projects/old', '/projects/new'] }), first);
  const disabled = buildRules(first, settings(false), { dagProjects: ['/projects/old', '/projects/new'] });
  assert.ok(disabled.rules.every(r => !r.when.types.some(type => /\.(light|standard|heavy)$/.test(type))));
  assert.equal(disabled.agents['coord-acp-claude'].model, 'a-exact');
});
test('overlapping or cross-project consumers fail instead of silently changing custom routes', () => {
  const source = raw();
  source.rules.push({ name: 'custom', when: { source: 'console', types: ['dag.*'] }, to: 'codex', cwd: '/projects/old' });
  assert.throws(() => buildRules(source, settings(false), { dagProjects: ['/projects/old'] }), /订阅|接收|冲突/);
});
test('project onboarding without saved settings is explicitly skipped', async () => {
  assert.deepEqual(await ensureProjectDagRoutes({}, '/projects/new'), { changed: false, skipped: 'platform-settings-missing' });
});
test('new project onboarding validates, persists controlled routes and reenters without changes', async t => {
  const root = mkdtempSync(path.resolve('.route-lifecycle-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(raw()));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify(settings(true)));
  let checks = 0;
  const check = async (_config, draft) => {
    checks++;
    assert.ok(JSON.parse(readFileSync(draft)).rules.some(r => r.when.types.includes('dag.new.dev')));
  };
  assert.equal((await ensureProjectDagRoutes(config, '/projects/new', { check })).changed, true);
  assert.equal((await ensureProjectDagRoutes(config, '/projects/new', { check })).changed, false);
  assert.equal(checks, 1);
  const installed = JSON.parse(readFileSync(config.rulesFile));
  assert.deepEqual(installed.agents[installed.rules.find(r => r.when.types.includes('dag.new.review.standard')).to].command, ['hub-session', 'claude-tier-standard']);
  const bytes = readFileSync(config.rulesFile, 'utf8');
  await assert.rejects(ensureProjectDagRoutes(config, '/projects/another', { check: async () => { throw new Error('upstream rejected'); } }), /upstream rejected/);
  assert.equal(readFileSync(config.rulesFile, 'utf8'), bytes);
});
test('onboarding preserves active DAG detours and restores new routes after recovery', async t => {
  const root = mkdtempSync(path.resolve('.route-detour-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  const saved = settings(true);
  writeFileSync(config.rulesFile, JSON.stringify(buildRules(raw(), saved, { dagProjects: ['/projects/old'] })));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify(saved));
  const before = JSON.parse(readFileSync(config.rulesFile));
  const old = before.rules.find(r => r.when.types.includes('dag.old.dev.standard'));
  const fallback = old.to.replace('codex', 'claude');
  recordDetour(config, { id: 'quota', blockedAgent: old.to, fallbackAgent: fallback, evidence: '429', ruleNames: [old.name] });
  const check = async () => {};
  const beforeRules = readFileSync(config.rulesFile, 'utf8');
  const beforeDetours = readFileSync(path.join(root, 'detours.json'), 'utf8');
  await assert.rejects(ensureProjectDagRoutes(config, '/projects/new', { check: async () => { throw new Error('invalid draft'); } }), /invalid draft/);
  assert.equal(readFileSync(config.rulesFile, 'utf8'), beforeRules);
  assert.equal(readFileSync(path.join(root, 'detours.json'), 'utf8'), beforeDetours);
  setDetourPersisterForTest(() => { throw new Error('disk full'); });
  try {
    await assert.rejects(ensureProjectDagRoutes(config, '/projects/new', { check }), /disk full/);
  } finally { setDetourPersisterForTest(null); }
  assert.equal(readFileSync(config.rulesFile, 'utf8'), beforeRules);
  assert.equal(readFileSync(path.join(root, 'detours.json'), 'utf8'), beforeDetours);
  await ensureProjectDagRoutes(config, '/projects/new', { check });
  const installed = JSON.parse(readFileSync(config.rulesFile));
  const newRule = installed.rules.find(r => r.when.types.includes('dag.new.dev.standard'));
  assert.equal(installed.rules.find(r => r.name === old.name).to, fallback);
  assert.equal(newRule.to, fallback);
  assert.ok(readDetours(config)[0].rules.some(r => r.name === newRule.name && r.originalTo === old.to));
  assert.equal((await ensureProjectDagRoutes(config, '/projects/new', { check })).changed, false);
  const wiredRules = readFileSync(config.rulesFile, 'utf8');
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify(settings(false)));
  await assert.rejects(ensureProjectDagRoutes(config, '/projects/another', { check }), /无法保留规则/);
  assert.equal(readFileSync(config.rulesFile, 'utf8'), wiredRules);
  revertDetour(config, 'quota');
  const restored = JSON.parse(readFileSync(config.rulesFile));
  assert.equal(restored.rules.find(r => r.name === old.name).to, old.to);
  assert.equal(restored.rules.find(r => r.name === newRule.name).to, old.to);
});
test('explicit read-only reviewers remain read-only while development stays controlled', () => {
  const input = raw(); input.agents.claude.access = 'read';
  const saved = settings(true); saved.roles.coord = { primary: 'codex', fallback: 'codex' }; saved.roles.dev = { primary: 'codex', fallback: 'codex' };
  const result = buildRules(input, saved, { dagProjects: ['/projects/new'] });
  assert.equal(result.rules.find(r => r.when.types.includes('dag.new.review')).to, 'claude');
  assert.equal(result.agents.claude.access, 'read');
  assert.equal(result.rules.find(r => r.when.types.includes('dag.new.review.standard')).to, 'claude-tier-standard');
  assert.equal(result.agents['claude-tier-standard'].access, 'read');
});

test('DAG creation preflight accepts read-only review but rejects read-only development', t => {
  const root = mkdtempSync(path.resolve('.readonly-routing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = raw(); input.agents.claude.access = 'read';
  const saved = settings(true); saved.roles.coord = { primary: 'codex', fallback: 'codex' }; saved.roles.dev = { primary: 'codex', fallback: 'codex' };
  const result = buildRules(input, saved, { dagProjects: ['/projects/new'] });
  const rulesFile = path.join(root, 'rules.json'); writeFileSync(rulesFile, JSON.stringify(result));
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: '/projects/new', tiers: true }));
  result.rules.find(r => r.when.types.includes('dag.new.dev')).to = 'claude';
  writeFileSync(rulesFile, JSON.stringify(result));
  assert.throws(() => assertDagConsumers({ rulesFile, source: 'console', project: '/projects/new', tiers: true }), /只读/);
});
test('POST new project installs DAG routes using saved settings before reporting success', async t => {
  const root = mkdtempSync(path.resolve('.route-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectsRoot = path.join(root, 'projects'); mkdirSync(projectsRoot);
  const rulesFile = path.join(root, 'rules.json'); writeFileSync(rulesFile, JSON.stringify(raw()));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify(settings(false)));
  const server = createConsoleServer({ root, rulesFile, projectsRoot, projectRoots: [projectsRoot], platformCheck: async () => {}, projectCreateGh: async args => {
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    const bare = path.join(root, `${args[2]}.git`);
    execFileSync('git', ['init', '--bare', '-b', 'main', bare], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: args[args.indexOf('--source') + 1], stdio: 'ignore' });
    return `https://github.com/tester/${args[2]}\n`;
  } }, false);
  const base = await listen(server); t.after(() => close(server));
  const response = await fetch(`${base}/api/projects`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: JSON.stringify({ name: 'fresh' }) });
  assert.equal(response.status, 201, JSON.stringify(await response.json()));
  const installed = JSON.parse(readFileSync(rulesFile));
  for (const role of ['dev', 'review']) {
    const route = installed.rules.find(rule => rule.when.types.includes(`dag.fresh.${role}`));
    assert.ok(route); assert.equal(route.cwd, path.join(projectsRoot, 'fresh'));
    assert.equal(installed.agents[route.to].use, 'hub-acp');
  }
  server.closeAllConnections();
});

for (const tier of [null, 'standard']) test(`controlled review can detour to a read-only reviewer without widening access (tier=${tier})`, t => {
  const root = mkdtempSync(path.resolve('.readonly-detour-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = raw(); input.agents.claude.access = 'read';
  const saved = settings(true);
  saved.roles.coord = saved.roles.dev = { primary: 'codex', fallback: 'codex' };
  saved.roles.review = { primary: 'codex', fallback: 'claude' };
  const result = buildRules(input, saved, { dagProjects: ['/projects/new'] });
  const config = { root, rulesFile: path.join(root, 'rules.json') };
  writeFileSync(config.rulesFile, JSON.stringify(result));
  writeFileSync(path.join(root, 'detour-policy.json'), JSON.stringify({ defaults: { review: saved.roles.review } }));
  const rule = result.rules.find(r => r.when.types.includes(`dag.new.review${tier ? '.' + tier : ''}`));
  const fallback = resolveFallback('review', rule.to, { policy: loadPolicy(config) });
  recordDetour(config, { id: 'readonly-review', blockedAgent: rule.to, fallbackAgent: fallback, evidence: 'quota fixture', ruleNames: [rule.name] });
  const installed = JSON.parse(readFileSync(config.rulesFile));
  const target = installed.rules.find(r => r.name === rule.name).to;
  assert.equal(target, `claude${tier ? '-tier-' + tier : ''}`);
  assert.equal(installed.agents[target].access, 'read');
  revertDetour(config, 'readonly-review');
  assert.equal(JSON.parse(readFileSync(config.rulesFile)).rules.find(r => r.name === rule.name).to, rule.to);
  const dev = result.rules.find(r => r.when.types.includes('dag.new.dev'));
  assert.throws(() => recordDetour(config, { id: 'readonly-dev', blockedAgent: dev.to, fallbackAgent: 'claude', evidence: 'quota fixture', ruleNames: [dev.name] }), /受控 ACP/);
});
test('project read-only review override without tier choices retains its exact model for generated routes', () => {
  const input = raw(); input.agents.observer = { use: 'claude', access: 'read', worker: 'local', model: 'review-exact' };
  const result = buildRules(input, settings(true), { dagProjects: ['/projects/new'], roleOverrides: {
    '/projects': { review: { primary: 'observer', fallback: 'codex' } },
  } });
  for (const tier of ['standard', 'heavy']) {
    const route = result.rules.find(r => r.when.types.includes(`dag.new.review.${tier}`));
    assert.equal(result.agents[route.to]?.access, 'read');
    assert.equal(result.agents[route.to]?.model, 'review-exact');
  }
});

// 2026-12-06：PR 审阅链按项目接入——每个项目一对审阅/返工规则，已有专属 <前缀>.pr.review 的沿用，重复保存不变。
test('project PR review routes: generated per project, existing project-owned chains kept, stable on resave', () => {
  const source = raw();
  source.rules.push(
    { name: 'PR独立审阅', when: { source: 'console', types: ['chain.pr.review'] }, to: 'claude', cwd: '/control', resume: false },
    { name: '留学辅导PR审阅', when: { source: 'console', types: ['liuxue.pr.review'] }, to: 'claude', cwd: '/projects/liuxue', resume: false },
  );
  const input = settings(true); input.roles.review = { primary: 'codex', fallback: 'claude' };
  const first = buildRules(source, input, { dagProjects: ['/projects/old', '/projects/liuxue', '/control'] });
  const review = resolvePrRoute(first.rules, '/projects/old');
  assert.equal(review.reviewType, prChainEventType('/projects/old', 'review'));
  assert.equal(review.reworkType, prChainEventType('/projects/old', 'rework'));
  assert.equal(first.agents[first.rules.find(rule => rule.name === review.reviewRule).to].use, 'command', '旧事件经分档路由进入当前配置');
  assert.equal(resolvePrRoute(first.rules, '/projects/liuxue').reviewType, 'liuxue.pr.review', '专属规则沿用，不再生成');
  assert.equal(resolvePrRoute(first.rules, '/control').reviewType, 'chain.pr.review');
  assert.equal(first.rules.filter(rule => /^PR(独立审阅|返工)·/.test(rule.name) && !rule.name.includes('·pr-tier-')).length, 2, '只给没有审阅规则的 /projects/old 生成一对');
  assert.deepEqual(buildRules(first, input, { dagProjects: ['/projects/old', '/projects/liuxue', '/control'] }), first, '重复保存不变');
});
