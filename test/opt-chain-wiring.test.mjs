import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildOptChainWiring } from '../src/opt-chain-wiring.mjs';
import { optKey, optStageEventType } from '../src/opt-chain.mjs';
import { applyPlatformModels } from '../src/platform-models.mjs';
import { planSessionWiring } from '../src/session-wiring-migration.mjs';
import { createRuntimeOptChain } from '../scripts/opt-chain-sweep.mjs';
import { readOptEnvironment } from '../src/opt-chain-sweep.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';

const consoleDir = fileURLToPath(new URL('..', import.meta.url));
function fixture(t) {
  const root = mkdtempSync(path.resolve('.opt-wiring-中文 space-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = { sources: { local: {} }, agents: { custom: { use: 'codex', worker: 'local-worker', model: 'gpt-large', access: 'edit' } }, rules: [] };
  const pair = { primary: 'custom', fallback: 'custom' };
  const settings = { enabled: false, platforms: {}, roles: { dev: pair, review: pair, coord: pair }, sessions: { coord: { tier: 'standard' }, design: { platform: 'custom', tier: 'standard' }, normal: { platform: 'custom', tier: 'standard' } } };
  const config = { source: { name: 'local', key: 'test-source' }, worker: { name: 'local-worker' }, url: 'http://127.0.0.1:1', owner: 'test-owner', projectRoots: [consoleDir] };
  for (const [name, data] of Object.entries({ 'rules.json': raw, 'config.json': config, 'platform-models.json': settings })) writeFileSync(path.join(root, name), JSON.stringify(data));
  const platforms = [{ id: 'custom', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' }];
  return { root, raw, settings, config, platforms, options: { root, source: 'local', worker: 'local-worker', consoleDir, platforms, settings } };
}

test('wiring is idempotent, uses current absolute node/script/root argv, read-only isolated stages and custom IDs', t => {
  const f = fixture(t);
  const wired = buildOptChainWiring(f.raw, f.options);
  assert.deepEqual(buildOptChainWiring(wired, f.options), wired);
  assert.deepEqual(wired.agents.custom, f.raw.agents.custom);
  const rule = wired.rules.find(r => r.when.types?.includes(optStageEventType('custom')));
  assert.equal(rule.resume, false);
  assert.equal(wired.agents[rule.to].access, 'read');
  assert.match(rule.prompt, /只读/);
  assert.match(rule.prompt, /禁止.*业务代码.*分支.*PR.*配置/);
  const command = wired.agents['opt-chain-sweep'].command;
  assert.deepEqual(command.slice(0, 2), [process.execPath, path.join(consoleDir, 'scripts', 'opt-chain-sweep.mjs')]);
  assert.equal(command[command.indexOf('--root') + 1], f.root);
  const child = spawnSync(command[0], [...command.slice(1), '--help'], { cwd: f.root, env: { PATH: '', AGENT_AUTOLOOP_HOME: f.root }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /opt-chain/);
});

test('owned wiring refreshes paths/platforms and rejects overlapping custom subscriptions without mutation', t => {
  const f = fixture(t);
  const wired = buildOptChainWiring(f.raw, f.options);
  const updated = buildOptChainWiring(wired, { ...f.options, node: path.resolve('different node'), platforms: [] });
  assert.equal(updated.rules.filter(r => r.when.types?.some(type => type.startsWith('chain.opt.run.'))).length, 0);
  assert.equal(updated.agents['opt-chain-sweep'].command[0], path.resolve('different node'));
  f.raw.rules.push({ name: 'custom listener', when: { source: 'local', types: ['chain.opt.*'] }, to: 'custom' });
  const before = structuredClone(f.raw);
  assert.throws(() => buildOptChainWiring(f.raw, f.options), /冲突/);
  assert.deepEqual(f.raw, before);
});

test('a Chinese/space installation symlink executes the script with no interactive PATH', t => {
  const f = fixture(t); const alias = path.join(f.root, '控制台 install');
  symlinkSync(consoleDir, alias, 'dir');
  const wired = buildOptChainWiring(f.raw, { ...f.options, consoleDir: alias });
  const command = wired.agents['opt-chain-sweep'].command;
  const child = spawnSync(command[0], [...command.slice(1), '--help'], { cwd: f.root, env: { PATH: '' }, encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr); assert.match(child.stdout, /opt-chain/);
});

test('runtime bridge uses source-authenticated Hub events and the local protected session-message endpoint', async t => {
  const f = fixture(t); const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url === 'http://hub.test/v1/events') return new Response(JSON.stringify({ event: 77 }));
    if (url === 'http://hub.test/v1/events/77') return new Response(JSON.stringify({ runs: [{ state: 'failed', error: 'worker failed' }] }));
    return new Response('{}');
  };
  t.after(() => { globalThis.fetch = original; });
  const runtime = createRuntimeOptChain({ root: f.root, hubUrl: 'http://hub.test', ownerKey: 'test-owner', sourceKey: 'test-source' }, {
    consoleUrl: 'http://127.0.0.1:50999', readEnvironment: async () => ({ platforms: f.platforms }), snapshot: async () => 'baseline',
  });
  await runtime.register({ session: 'design-origin', project: f.root, request: { goal: 'reduce cost' } });
  for (let i = 0; i < 3; i++) await runtime.sweep();
  assert.equal(calls[0].options.headers.authorization, 'Bearer test-source');
  const message = calls.find(call => call.url.includes('/messages'));
  assert.equal(message.url, 'http://127.0.0.1:50999/api/scheduling-sessions/design-origin/messages');
  assert.equal(message.options.headers['x-console-request'], '1');
  assert.equal(message.options.headers['content-type'], 'application/json');
  assert.match(JSON.parse(message.options.body).text, /worker failed/);
});

test('terminal reports retain the origin listening port across standalone sweeper restarts', async t => {
  const f = fixture(t);
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => {
    calls.push({ url, options });
    return new Response('{}');
  };
  t.after(() => { globalThis.fetch = original; });
  const config = { root: f.root, port: 50997 };
  const runtime = createRuntimeOptChain(config, {
    readEnvironment: async () => ({ platforms: [] }),
    wake: async () => { throw new Error('origin temporarily unavailable'); },
  });
  await runtime.register({ session: 'origin-port', project: f.root, request: { goal: 'reduce cost' } });
  const restarted = createRuntimeOptChain({ root: f.root }, { consoleUrl: 'http://127.0.0.1:50998' });
  await restarted.sweep();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:50997/api/scheduling-sessions/origin-port/messages');
  await restarted.sweep();
  assert.equal(calls.length, 1);
});

test('a runtime bridge uses the actual listening port for immediate diagnostics', async t => {
  const f = fixture(t);
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => { calls.push(url); return new Response('{}'); };
  t.after(() => { globalThis.fetch = original; });
  const runtime = createRuntimeOptChain({ root: f.root, port: 50996 }, { readEnvironment: async () => ({ platforms: [] }) });
  await runtime.register({ session: 'diagnostic-port', project: f.root, request: { goal: 'reduce cost' } });
  assert.deepEqual(calls, ['http://127.0.0.1:50996/api/scheduling-sessions/diagnostic-port/messages']);
});

test('default design registration reads the shared config after the server binds its port', async t => {
  const f = fixture(t);
  const config = { root: f.root, port: 0 };
  const manager = new SchedulingSessionManager({ cwd: f.root, archiveRoot: f.root,
    hubScheduling: { hubConfig: config, postTurn() {} }, reviewDispatch: false });
  t.after(() => manager.dispose());
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => { calls.push(url); return new Response('{}'); };
  t.after(() => { globalThis.fetch = original; });
  config.port = 50995;
  await manager.optChain.register({ session: 'bound-port', project: f.root, request: { goal: 'reduce cost' } });
  assert.deepEqual(calls, ['http://127.0.0.1:50995/api/scheduling-sessions/bound-port/messages']);
});

test('offline migration installs opt-chain wiring in its existing recoverable transaction', t => {
  const f = fixture(t);
  const plan = planSessionWiring({ root: f.root, consoleDir, projects: [consoleDir], optPlatforms: f.platforms });
  assert.ok(plan.rules.agents['opt-chain-sweep']);
  assert.ok(plan.rules.rules.some(r => r.when.types?.includes(optStageEventType('custom'))));
  assert.deepEqual(JSON.parse(plan.files['rules.json']), plan.rules);
});

test('runtime discovery preserves the wired platform when design uses another alias of the same host', async t => {
  const f = fixture(t);
  f.raw.agents.custom.program = path.join(f.root, 'uninstalled-cli');
  f.raw.agents['design-alias'] = { ...f.raw.agents.custom };
  f.settings.sessions.design.platform = 'design-alias';
  const plan = planSessionWiring({ root: f.root, consoleDir, raw: f.raw, settings: f.settings, projects: [consoleDir], optPlatforms: f.platforms });
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(plan.rules));
  writeFileSync(path.join(f.root, 'platform-models.json'), JSON.stringify(f.settings));
  const environment = await readOptEnvironment(f.root, {
    probePlatform: async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'native' }),
  });
  assert.deepEqual(environment.platforms.map(p => p.id), ['custom']);
  assert.equal(environment.platforms[0].verdict, 'verified');
  plan.rules.agents['design-alias'].access = 'full';
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(plan.rules));
  const elevatedAlias = await readOptEnvironment(f.root, {
    probePlatform: async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'native' }),
  });
  assert.deepEqual(elevatedAlias.platforms.map(p => p.id), ['custom']);
});

test('platform save installs opt-chain alongside tier rules under existing validation and backup', async t => {
  const f = fixture(t);
  f.raw.agents['other-custom'] = { use: 'claude', worker: 'local-worker', model: 'claude-large', access: 'edit' };
  for (const pair of Object.values(f.settings.roles)) pair.fallback = 'other-custom';
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(f.raw));
  const config = { root: f.root, rulesFile: path.join(f.root, 'rules.json') };
  let checked;
  await applyPlatformModels(config, f.settings, { catalog: {}, env: { PATH: '', HOME: f.root }, probePlatform: async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'native' }), check: async (_, draft) => { checked = JSON.parse(readFileSync(draft, 'utf8')); } });
  assert.ok(checked.agents['opt-chain-sweep']);
  assert.deepEqual(JSON.parse(readFileSync(config.rulesFile, 'utf8')), checked);
  assert.ok(checked.rules.some(r => r.when.types?.includes(optStageEventType('custom'))));
});

test('opt-chain wiring coexists with native billing snapshots and legacy settings saves', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  f.raw.agents.custom.program = process.execPath;
  f.raw.agents['other-custom'] = { use: 'claude', worker: 'local-worker', model: 'claude-large', access: 'edit' };
  for (const pair of Object.values(f.settings.roles)) pair.fallback = 'other-custom';
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(f.raw));
  const config = { root: f.root, rulesFile: path.join(f.root, 'rules.json') };
  const options = { catalog: {}, env: { PATH: '', HOME: f.root }, check: async () => {},
    probePlatform: async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'native' }) };
  await applyPlatformModels(config, { ...f.settings, billingByPlatform: { custom: 'pay-as-you-go' } }, options);
  await applyPlatformModels(config, f.settings, options);
  const saved = JSON.parse(readFileSync(config.rulesFile, 'utf8'));
  assert.ok(saved.rules.some(r => r.when.types?.includes(optStageEventType('custom'))));
  const run = path.join(f.root, 'worker', 'runs', '1-1');
  mkdirSync(run, { recursive: true });
  const contextFile = path.join(run, 'context.json');
  writeFileSync(contextFile, '{}');
  const code = "const fs=require('node:fs'),path=require('node:path');const f=path.join(path.dirname(process.env.AGENT_AUTOLOOP_CONTEXT),'billing-snapshot.json');console.log(fs.existsSync(f)?fs.readFileSync(f,'utf8'):'null')";
  const child = spawnSync(saved.agents.custom.program, ['-e', code], {
    cwd: f.root, encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_CONTEXT: contextFile },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { platform: 'custom', mode: 'pay-as-you-go' });
});

test('session manager retains worker capacity alongside an injected opt-chain', () => {
  const optChain = { register() {} };
  const manager = new SchedulingSessionManager({ workerCapacity: 4, optChain, reviewDispatch: false });
  try {
    assert.equal(manager.workerCapacity, 4);
    assert.equal(manager.optChain, optChain);
  } finally { manager.dispose(); }
});

test('cron wiring omits empty types, offline migration wires uninstalled CLIs without host probe, and closed sessions retire wake', async t => {
  const f = fixture(t);
  const wired = buildOptChainWiring(f.raw, f.options);
  assert.deepEqual(wired.rules.find(r => r.name === '优化编排巡检').when, { cron: '*/2 * * * *' });
  assert.deepEqual(Object.keys(JSON.parse(JSON.stringify(wired)).rules.find(r => r.name === '优化编排巡检').when), ['cron']);

  const idle = spawnSync(process.execPath, [path.join(consoleDir, 'scripts', 'opt-chain-sweep.mjs'), '--root', f.root], { cwd: f.root, env: { PATH: '', AGENT_AUTOLOOP_HOME: f.root }, encoding: 'utf8' });
  assert.equal(idle.status, 0, idle.stderr);
  assert.match(idle.stdout, /^没事可做：/);

  f.raw.agents.custom.program = path.join(f.root, 'not-installed-yet');
  const offlinePlan = planSessionWiring({ root: f.root, consoleDir, raw: f.raw, settings: f.settings, projects: [consoleDir], env: { PATH: '', HOME: f.root } });
  assert.ok(offlinePlan.rules.rules.some(r => r.when.types?.includes(optStageEventType('custom'))));

  const originalHome = process.env.HOME;
  try {
    process.env.HOME = f.root;
    mkdirSync(path.join(f.root, '.codebuddy'), { recursive: true });
    writeFileSync(path.join(f.root, '.codebuddy', 'settings.json'), JSON.stringify({ model: 'kimi-k3.1-pro' }));
    const agyBin = path.join(f.root, 'agy');
    writeFileSync(agyBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const agyRaw = { sources: { local: {} }, agents: { antigravity: { use: 'acp', worker: 'local-worker', command: [agyBin, 'acp'], access: 'edit' } }, rules: [] };
    const agyWired = buildOptChainWiring(agyRaw, { ...f.options, platforms: [{ id: 'antigravity', use: 'acp', verdict: 'verified' }] });
    writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify(agyWired));
    const envOut = await readOptEnvironment(f.root, { probePlatform: async () => ({ executable: true, authStatus: 'authenticated', sessionAdapter: 'verified-acp' }) });
    assert.equal(envOut.platforms[0].defaultModel, null);
    const { resolveOptStageLaunch } = await import('../src/opt-chain-sweep.mjs');
    const launch = await resolveOptStageLaunch({ root: f.root, platform: 'antigravity', model: null });
    assert.equal(launch.model, null);
  } finally {
    process.env.HOME = originalHome;
  }

  const statuses = [503, 404];
  let messageCalls = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async url => {
    if (String(url).includes('/messages')) {
      const status = statuses[Math.min(messageCalls++, statuses.length - 1)];
      return new Response(JSON.stringify({ error: 'gone' }), { status });
    }
    return new Response('{}');
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  const runtime = createRuntimeOptChain({ root: f.root, port: 50994 }, { readEnvironment: async () => ({ platforms: [] }) });
  await runtime.register({ session: 'closed-origin', project: f.root, request: { goal: 'retire closed wake' } });
  assert.equal(messageCalls, 1);
  await runtime.sweep();
  assert.equal(messageCalls, 2);
  await runtime.sweep();
  assert.equal(messageCalls, 2);
});

test('createRuntimeOptChain wires postCard for background source-audit and delivers confirmation card to local console once', async t => {
  const f = fixture(t);
  const calls = [];
  let hubEventNo = 0;
  const postedEvents = [];
  const hubRuns = new Map();
  const originalFetch = globalThis.fetch;
  let failCardOnce = true;
  globalThis.fetch = async (url, options) => {
    const href = String(url);
    calls.push({ url: href, options });
    if (href === 'http://hub.test/v1/events') {
      postedEvents.push(JSON.parse(options.body));
      hubEventNo += 1;
      return new Response(JSON.stringify({ event: hubEventNo }));
    }
    const evMatch = /^http:\/\/hub\.test\/v1\/events\/(\d+)$/.exec(href);
    if (evMatch) {
      return new Response(JSON.stringify({ runs: hubRuns.get(Number(evMatch[1])) || [] }));
    }
    if (href.includes('/api/source-audits/') && href.endsWith('/card')) {
      if (failCardOnce) {
        failCardOnce = false;
        return new Response(JSON.stringify({ error: 'console restarting' }), { status: 503 });
      }
      const chainId = decodeURIComponent(href.split('/api/source-audits/')[1].split('/card')[0]);
      return new Response(JSON.stringify({ ok: true, id: `audit-${chainId}` }), { status: 200 });
    }
    return new Response('{}');
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const runtime = createRuntimeOptChain(
    { root: f.root, hubUrl: 'http://hub.test', ownerKey: 'test-owner', sourceKey: 'test-source' },
    {
      consoleUrl: 'http://127.0.0.1:50993',
      readEnvironment: async () => ({ platforms: f.platforms }),
      snapshot: async () => 'clean-baseline',
    },
  );
  const chain = await runtime.register({
    session: null,
    project: f.root,
    mode: 'source-audit',
    backgroundAudit: true,
    request: { mode: 'source-audit', goal: '后台源码提速体检', directions: ['speed'] },
  });

  // Single-platform mode: explore -> falsify -> done with findings
  for (const summary of [
    '发现轮询冗余扫描',
    'OPT-VERDICT: CONVERGED\nOPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n{"rejectedCount":0,"findings":[{"title":"增量扫描","benefit":"耗时减半","risk":"低","files":["src/scan.mjs"]}]}\n```',
  ]) {
    const ev = postedEvents.at(-1);
    const det = JSON.parse(ev.detail);
    mkdirSync(path.join(f.root, 'opt-chains'), { recursive: true });
    writeFileSync(
      path.join(f.root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    hubRuns.set(postedEvents.length, [{ run: postedEvents.length, state: 'done', summary: summary.split('\n')[0] }]);
    await runtime.sweep();
  }

  // First postCard attempt hit 503 -> chain kept pending & unreported; next sweep retries postCard and succeeds!
  const cardCallsAfterFail = calls.filter(c => c.url.endsWith('/card'));
  assert.equal(cardCallsAfterFail.length, 1);
  assert.equal(cardCallsAfterFail[0].url, `http://127.0.0.1:50993/api/source-audits/${encodeURIComponent(chain.id)}/card`);
  assert.equal(cardCallsAfterFail[0].options.headers['x-console-request'], '1');

  await runtime.sweep();
  const cardCallsAfterRetry = calls.filter(c => c.url.endsWith('/card'));
  assert.equal(cardCallsAfterRetry.length, 2, 'must retry postCard after transient console failure');

  // Once reported, further sweeps must NOT re-post the card
  await runtime.sweep();
  assert.equal(calls.filter(c => c.url.endsWith('/card')).length, 2, 'must not re-post confirmation card once reported');
  const finalChain = runtime.list().find(c => c.id === chain.id);
  assert.equal(finalChain.reported, true);
  assert.equal(finalChain.cardId, `audit-${chain.id}`);
});
