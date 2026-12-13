import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { extractOptChainRequest, selectOptChainRoster, nextOptStage, buildOptReport, buildOptStageEvent, buildOptStagePrompt, optStageEventType, optKey, computeDesignPlanDigest, extractDesignChallengeMaterial, normalizeDesignChallengeMaterial, OPT_CHALLENGE_PROPOSAL_PATH, OPT_CHALLENGE_MATERIAL_MAX_BYTES } from '../src/opt-chain.mjs';
import { createOptChainSweeper, resolveOptStageLaunch, runOptChainStage, snapshotOptWorkspace } from '../src/opt-chain-sweep.mjs';
import { SchedulingSessionManager, buildDesignPrompt } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const platforms = [
  { id: 'creative-custom', name: 'Creative', use: 'acp', hostKey: '/tools/creative', defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'critic-custom', name: 'Critic', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'engineer-custom', name: 'Engineer', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];
const request = { goal: 'Reduce build latency', metric: 'seconds', guardrails: ['Keep coverage'], focus: ['src/'] };
const block = `\`\`\`opt-chain\n${JSON.stringify(request)}\n\`\`\``;
const settings = { roles: { dev: { primary: 'engineer-custom' } } };
function fixture(t) {
  const root = mkdtempSync(path.resolve('.opt-chain-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('maximal request and round-two evidence fit the real Hub 4000-codepoint event limit', () => {
  const chain = { id: 'opt-test', session: 'origin', project: process.cwd(), stage: 'explore', round: 2, attempt: 1,
    request: { goal: '目'.repeat(2000), metric: '标'.repeat(500), guardrails: Array(20).fill('约'.repeat(300)), focus: Array(20).fill('路'.repeat(300)) },
    evidence: Array(3).fill({ stage: 'falsify', round: 1, platform: 'critic-custom', summary: '证'.repeat(6000) }),
    roster: selectOptChainRoster({ platforms }) };
  const event = buildOptStageEvent(chain);
  assert.ok([...event.detail].length <= 4000, `Hub rejects ${[...event.detail].length} codepoints`);
});

test('full stage results survive the Hub first-line summary and reach the next stage and origin', async t => {
  const h = harness(t);
  await register(h);
  const replies = ['Proposal\nSource evidence: src/cache.mjs:42', 'OPT-VERDICT: CONVERGED\nFalsified: unsafe skip\nSurvives: exact cache', 'Verified\nSurvives: exact cache'];
  const prompts = [];
  for (const reply of replies) {
    const event = h.events.at(-1);
    const platform = JSON.parse(event.detail).platform;
    const manager = { start: async options => { prompts.push(options.prompt); return { id: 'fresh' }; },
      list: () => [{ id: 'fresh', status: 'idle', messages: [{ role: 'agent', text: reply }] }], close: async () => {} };
    await runOptChainStage({ root: h.root, platform, events: [event], manager, resolveLaunch: async () => ({ use: 'acp' }) });
    h.runs.set(h.events.length, [{ state: 'done', summary: reply.split('\n')[0] }]);
    await h.sweeper.sweep();
  }
  assert.match(prompts[1], /Source evidence: src\/cache.mjs:42/);
  assert.match(prompts[2], /Falsified: unsafe skip/);
  assert.match(h.wakes[0].text, /Falsified: unsafe skip/);
  assert.match(h.wakes[0].text, /Survives: exact cache/);
});

test('opt-chain blocks accept only bounded, typed requests and reject malformed/ambiguous input', () => {
  assert.deepEqual(extractOptChainRequest(`Start\n${block}`), request);
  assert.equal(extractOptChainRequest('ordinary reply'), null);
  for (const text of ['```opt-chain\n{\n```', '```opt-chain\n{}\n```', `${block}\n${block}`,
    `\`\`\`opt-chain\n${JSON.stringify({ goal: 'x'.repeat(20001) })}\n\`\`\``,
    '```opt-chain\n{"goal":"x","focus":"src/"}\n```']) assert.throws(() => extractOptChainRequest(text), /opt-chain/);
});

test('three platforms use three distinct hosts; two cross-check; one honestly degrades; zero diagnoses', () => {
  const tri = selectOptChainRoster({ platforms, settings });
  assert.equal(tri.mode, 'tri-platform');
  assert.deepEqual(Object.values(tri.stages).map(p => p.id), platforms.map(p => p.id));
  const dual = selectOptChainRoster({ platforms: platforms.slice(1), settings });
  assert.equal(dual.mode, 'dual-platform');
  assert.notEqual(dual.stages.explore.id, dual.stages.falsify.id);
  const single = selectOptChainRoster({ platforms: [platforms[2]], settings });
  assert.equal(single.mode, 'single-platform');
  assert.equal(single.stages.verify, null);
  assert.match(buildOptReport({ roster: single, evidence: [], status: 'done' }).split('\n')[0], /仅 1 个可用平台.*未做跨平台异构验证/);
  const empty = selectOptChainRoster({ platforms: platforms.map(p => ({ ...p, verdict: 'broken' })) });
  assert.equal(empty.mode, 'unavailable');
  assert.match(empty.note, /安装.*登录/);
});

test('vendor diversity wins over critic preference; duplicate hosts and non-AI registrations do not inflate platform count', () => {
  const p = [{ ...platforms[0], defaultModel: 'claude-large' }, platforms[1], platforms[2], { ...platforms[2], id: 'same-host-alias' }, { id: 'mail', use: 'webhook' }];
  const roster = selectOptChainRoster({ platforms: p });
  assert.equal(roster.mode, 'tri-platform');
  assert.equal(roster.stages.falsify.id, 'engineer-custom');
  assert.notEqual(roster.stages.verify.id, roster.stages.explore.id);
});

test('active agent/model detours exclude the blocked tier, then fall back to another configured tier', () => {
  const configured = { enabled: true, platforms: { 'engineer-custom': { heavy: 'gpt-heavy', standard: 'gpt-standard' } } };
  let roster = selectOptChainRoster({ platforms: [platforms[2]], settings: configured, detours: [{ status: 'detoured', blockedAgent: 'coord-acp-engineer-custom-tier-heavy', blockedModel: 'gpt-heavy' }] });
  assert.equal(roster.stages.explore.model, 'gpt-standard');
  roster = selectOptChainRoster({ platforms: [platforms[2]], settings: configured, detours: [{ status: 'detoured', blockedAgent: 'engineer-custom', blockedModel: 'gpt-heavy' }, { status: 'detoured', blockedAgent: 'engineer-custom', blockedModel: 'gpt-standard' }] });
  assert.equal(roster.mode, 'unavailable');
  assert.equal(selectOptChainRoster({ platforms: [platforms[2]], detours: [{ status: 'reverted', blockedAgent: 'engineer-custom' }] }).mode, 'single-platform');
});

test('detours on registered aliases cover the same host/model in selection and launch', async t => {
  const root = fixture(t);
  const agents = {
    'engineer-custom': { use: 'codex', model: 'gpt-large' },
    'project-engineer': { use: 'codex', model: 'gpt-large' },
    'other-host': { use: 'claude', model: 'gpt-large' },
  };
  const detours = [{ status: 'detoured', blockedAgent: 'coord-acp-project-engineer-tier-heavy', blockedModel: 'gpt-large' }];
  assert.equal(selectOptChainRoster({ platforms: [platforms[2]], agents, detours }).mode, 'unavailable');
  assert.equal(selectOptChainRoster({ platforms: [platforms[2]], agents, detours: [{ ...detours[0], blockedModel: 'gpt-other' }] }).mode, 'single-platform');
  assert.equal(selectOptChainRoster({ platforms: [platforms[2]], agents, detours: [{ ...detours[0], blockedAgent: 'other-host' }] }).mode, 'single-platform');
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents }));
  writeFileSync(path.join(root, 'detours.json'), JSON.stringify({ detours }));
  await assert.rejects(resolveOptStageLaunch({ root, platform: 'engineer-custom', model: 'gpt-large' }), /频限/);
});

test('challenge loops stop at round two and a missing verdict cannot masquerade as convergence', () => {
  assert.deepEqual(nextOptStage({ stage: 'explore', round: 1, summary: 'proposal', mode: 'tri-platform' }), { stage: 'falsify', round: 1 });
  assert.deepEqual(nextOptStage({ stage: 'falsify', round: 1, summary: 'OPT-VERDICT: CHALLENGE\nsource evidence', mode: 'tri-platform' }), { stage: 'explore', round: 2 });
  assert.deepEqual(nextOptStage({ stage: 'falsify', round: 2, summary: 'OPT-VERDICT: CHALLENGE', mode: 'tri-platform' }), { stage: 'verify', round: 2 });
  assert.equal(nextOptStage({ stage: 'falsify', round: 2, summary: 'OPT-VERDICT: CONVERGED', mode: 'single-platform' }), null);
  assert.throws(() => nextOptStage({ stage: 'falsify', round: 1, summary: 'no verdict', mode: 'tri-platform' }), /OPT-VERDICT/);
});

function harness(t, options = {}) {
  const root = fixture(t); const events = []; const wakes = [];
  const runs = new Map(); let dirty = 'baseline';
  const sweeper = createOptChainSweeper({ root, readEnvironment: async () => ({ platforms, settings, detours: [] }),
    snapshot: async () => dirty, postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }), wake: async (id, text) => { wakes.push({ id, text }); }, ...options });
  return { root, events, wakes, runs, sweeper, dirty: value => { dirty = value; } };
}
const register = h => h.sweeper.register({ session: 'origin', project: process.cwd(), request });
const finish = (h, summary = 'source proposal') => {
  const event = h.events.at(-1); const detail = JSON.parse(event.detail);
  writeFileSync(path.join(h.root, 'opt-chains', `${optKey(event.id)}.result.json`), JSON.stringify({ eventId: event.id, platform: detail.platform, model: detail.model, summary }));
  h.runs.set(h.events.length, [{ run: h.events.length, state: 'done', summary: summary.split('\n')[0] }]);
};

test('persisted registration and stage events are idempotent, evidence transfers read-only, terminal wake happens once', async t => {
  const h = harness(t);
  const first = await register(h);
  assert.equal((await register(h)).id, first.id);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, optStageEventType('creative-custom'));
  assert.equal(JSON.parse(h.events[0].detail).project, process.cwd());
  finish(h); await h.sweeper.sweep();
  assert.equal(JSON.parse(h.events[1].detail).stage, 'falsify');
  assert.match(buildOptStagePrompt(JSON.parse(readFileSync(path.join(h.root, 'opt-chain-state.json'))).chains[first.id]), /source proposal/);
  finish(h, 'OPT-VERDICT: CONVERGED\nFalsified: unsafe shortcut\nSurvives: cache'); await h.sweeper.sweep();
  finish(h, 'Survives: verified cache'); await h.sweeper.sweep();
  await h.sweeper.sweep();
  assert.equal(h.wakes.length, 1);
  assert.match(h.wakes[0].text, /Creative.*gemini-large/);
  assert.match(h.wakes[0].text, /unsafe shortcut/);
  assert.match(h.wakes[0].text, /verified cache/);
  assert.equal(statSync(path.join(h.root, 'opt-chain-state.json')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(h.root, 'opt-chains')).mode & 0o777, 0o700);
});

test('zero platforms create no zombie event and return a readable diagnostic to the origin', async t => {
  const h = harness(t, { readEnvironment: async () => ({ platforms: [] }) });
  await register(h); await register(h);
  assert.equal(h.events.length, 0);
  assert.equal(h.wakes.length, 1);
  assert.match(h.wakes[0].text, /安装.*登录/);
});

test('missing or wrong-attempt evidence never advances using a done Hub summary', async t => {
  for (const wrongAttempt of [false, true]) {
    const h = harness(t); await register(h);
    const event = h.events[0]; const detail = JSON.parse(event.detail);
    if (wrongAttempt) writeFileSync(path.join(h.root, 'opt-chains', `${optKey(event.id)}.result.json`), JSON.stringify({
      eventId: `${event.id}-old`, platform: detail.platform, model: detail.model, summary: 'stale proposal',
    }));
    h.runs.set(1, [{ state: 'done', summary: 'Proposal' }]);
    for (let i = 0; i < 3; i++) await h.sweeper.sweep();
    assert.equal(h.events.length, 1);
    assert.equal(h.wakes.length, 1);
    assert.match(h.wakes[0].text, /缺少匹配的完整结论/);
    assert.doesNotMatch(h.wakes[0].text, /完成只读核验/);
  }
});

test('bounded delivery retries preserve the event ID and wake with partial evidence after exhaustion', async t => {
  const sent = [];
  const h = harness(t, { postEvent: async event => { sent.push(event.id); throw new Error('Authorization: Bearer private-token'); } });
  await register(h);
  for (let i = 0; i < 5; i++) await h.sweeper.sweep();
  assert.equal(sent.length, 3);
  assert.equal(new Set(sent).size, 1);
  assert.equal(h.wakes.length, 1);
  assert.doesNotMatch(h.wakes[0].text, /private-token/);
  assert.match(h.wakes[0].text, /失败|异常/);
});

test('stage failures and target workspace changes stop the chain with evidence, without silent success', async t => {
  const h = harness(t);
  await register(h); finish(h); await h.sweeper.sweep();
  h.dirty('changed'); finish(h, 'OPT-VERDICT: CONVERGED'); await h.sweeper.sweep();
  assert.equal(h.events.length, 2);
  assert.match(h.wakes[0].text, /只读/);
  assert.match(h.wakes[0].text, /source proposal/);
  const f = harness(t); await register(f);
  for (let i = 0; i < 3; i++) { f.runs.set(f.events.length, [{ state: 'failed', error: 'CLI failed' }]); await f.sweeper.sweep(); }
  assert.equal(f.events.length, 3);
  assert.equal(f.wakes.length, 1);
  assert.match(f.wakes[0].text, /CLI failed/);
});

test('a failed wake is persisted and retried; corrupt state is never overwritten', async t => {
  let calls = 0;
  const h = harness(t, { readEnvironment: async () => ({ platforms: [] }), wake: async () => { if (++calls === 1) throw new Error('offline'); } });
  await register(h); await h.sweeper.sweep(); await h.sweeper.sweep();
  assert.equal(calls, 2);
  const file = path.join(h.root, 'opt-chain-state.json'); writeFileSync(file, '{broken');
  await assert.rejects(h.sweeper.sweep(), /state|状态/);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});

test('concurrent registration and process restart retain a single event and a single wake', async t => {
  const h = harness(t);
  const results = await Promise.all([register(h), register(h)]);
  assert.equal(results[0].id, results[1].id);
  assert.equal(h.events.length, 1);
  const restarted = createOptChainSweeper({ root: h.root, readEnvironment: async () => ({ platforms, settings }), snapshot: async () => 'baseline',
    postEvent: async event => { h.events.push(event); return { event: h.events.length }; }, readEvent: async id => ({ runs: h.runs.get(id) || [] }),
    wake: async (id, text) => h.wakes.push({ id, text }) });
  assert.equal((await restarted.register({ session: 'origin', project: process.cwd(), request })).id, results[0].id);
  finish(h); await restarted.sweep(); finish(h, 'OPT-VERDICT: CONVERGED'); await restarted.sweep(); finish(h, 'verified'); await restarted.sweep();
  await h.sweeper.sweep(); assert.equal(h.wakes.length, 1);
});

test('single-platform challenge is bounded end-to-end, and no third-stage event is posted', async t => {
  const h = harness(t, { readEnvironment: async () => ({ platforms: [platforms[2]] }) });
  await register(h);
  finish(h); await h.sweeper.sweep(); finish(h, 'OPT-VERDICT: CHALLENGE'); await h.sweeper.sweep();
  finish(h, 'revised'); await h.sweeper.sweep(); finish(h, 'OPT-VERDICT: CHALLENGE'); await h.sweeper.sweep();
  assert.equal(h.events.length, 4);
  assert.equal(h.wakes.length, 1);
  assert.match(h.wakes[0].text.split('\n')[0], /未做跨平台异构验证/);
});

test('three read failures or a bounded wait return evidence; a missing verdict retries only that stage', async t => {
  let broken = false;
  const h = harness(t, { snapshot: async () => { if (broken) throw new Error('git unavailable'); return 'baseline'; } });
  await register(h); broken = true;
  for (let i = 0; i < 4; i++) await h.sweeper.sweep();
  assert.equal(h.wakes.length, 1); assert.match(h.wakes[0].text, /git unavailable/);
  let at = 1;
  const timeout = harness(t, { now: () => at, stageTimeoutMs: 100 });
  await register(timeout); at = 102; await timeout.sweeper.sweep();
  assert.equal(timeout.events.length, 1); assert.match(timeout.wakes[0].text, /等待超过上限/);
  const missing = harness(t); await register(missing); finish(missing); await missing.sweeper.sweep();
  for (let i = 0; i < 3; i++) { finish(missing, 'missing verdict'); await missing.sweeper.sweep(); }
  assert.equal(missing.events.length, 4); assert.match(missing.wakes[0].text, /OPT-VERDICT/);
  assert.equal(JSON.parse(readFileSync(path.join(missing.root, 'opt-chain-state.json'))).chains[missing.events[0].subject].evidence.length, 1);
});

test('a pinned standard model remains valid when the previously blocked heavy model recovers', async t => {
  const tierSettings = { enabled: true, platforms: { 'engineer-custom': { heavy: 'gpt-heavy', standard: 'gpt-standard' } } };
  let detours = [{ status: 'detoured', blockedAgent: 'engineer-custom-tier-heavy', blockedModel: 'gpt-heavy' }];
  const h = harness(t, { readEnvironment: async () => ({ platforms: [platforms[2]], settings: tierSettings, detours }) });
  await register(h); detours = []; finish(h); await h.sweeper.sweep();
  assert.equal(JSON.parse(h.events[1].detail).model, 'gpt-standard');
});

test('workspace fingerprints detect content changes even when porcelain status remains the same', async t => {
  const root = fixture(t); const file = path.join(root, 'new.txt'); writeFileSync(file, 'before');
  const git = async (_, args) => args.includes('status') ? '?? new.txt\0' : args.includes('diff') ? '' : 'head';
  const first = await snapshotOptWorkspace(root, { git }); writeFileSync(file, 'after');
  assert.notEqual(await snapshotOptWorkspace(root, { git }), first);
});

test('stage launcher binds the registered project/model to a fresh read-only design context', async t => {
  const h = harness(t); const chain = await register(h);
  const starts = [];
  const manager = { sessions: new Map(), start: async options => { starts.push(options); return { id: 'stage-session' }; }, list: () => [{ id: 'stage-session', status: 'idle', messages: [{ role: 'agent', text: 'proposal' }] }], dispose() {} };
  const result = await runOptChainStage({ root: h.root, platform: 'creative-custom', events: [h.events[0]], manager,
    resolveLaunch: async () => ({ use: 'acp', model: 'gemini-large', command: ['/tools/creative', 'acp'] }) });
  assert.equal(result, 'proposal');
  assert.equal(starts[0].project, chain.project);
  assert.equal(starts[0].kind, 'design');
  assert.equal(starts[0].planApproved, false);
  assert.equal(starts[0].workerLaunch.fullAccess.enabled, false);
  await assert.rejects(runOptChainStage({ root: h.root, platform: 'critic-custom', events: [h.events[0]], manager }), /平台|platform/);
});

test('design prompt and successful turn closeout dispatch opt-chain once; normal turns do not', async t => {
  assert.match(buildDesignPrompt({ project: 'demo' }), /opt-chain/);
  for (const kind of ['design', 'normal']) {
    const root = fixture(t); const project = path.join(root, 'project'); mkdirSync(path.join(project, '.git'), { recursive: true });
    const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: block } }] });
    const registered = [];
    const manager = new SchedulingSessionManager({ cwd: project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child,
      archiveRoot: root, userCodexHome: path.join(root, 'user'), optChain: { register: async value => registered.push(value) } });
    t.after(() => manager.dispose());
    const session = await manager.start({ kind, project, prompt: 'optimize' });
    await waitFor(() => manager.list().find(s => s.id === session.id)?.status === 'idle');
    assert.equal(registered.length, kind === 'design' ? 1 : 0);
    if (kind === 'design') { assert.equal(registered[0].session, session.id); assert.deepEqual(registered[0].request, request); }
  }
});

test('stage design context denies writes and verifies plan/read-only mode before prompting', async t => {
  const h = harness(t); await register(h);
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'proposal' } }],
    permissions: [{ toolCall: { toolCallId: 'write', kind: 'edit', locations: [{ path: path.join(h.root, 'forbidden') }] }, options: [{ optionId: 'allow', kind: 'allow_once', name: 'allow' }] }] });
  const manager = new SchedulingSessionManager({ cwd: process.cwd(), archiveRoot: h.root, adapterPath: '/fixed/acp.js', userCodexHome: path.join(h.root, 'user'), spawnFn: () => fake.child, optChain: false, backgroundWorker: true });
  t.after(() => manager.dispose());
  assert.equal(await runOptChainStage({ root: h.root, platform: 'creative-custom', events: [h.events[0]], manager, resolveLaunch: async () => ({ use: 'codex' }) }), 'proposal');
  assert.equal(fake.outcomes['perm-0'].outcome, 'cancelled');
  const modeCalls = fake.requests.filter(r => r.method === 'session/set_config_option').map(r => r.params);
  assert.ok(modeCalls.some(p => p.configId === 'mode' && p.value === 'read-only'));
  assert.ok(modeCalls.some(p => p.configId === 'collaboration_mode' && p.value === 'plan'));
});

test('design closeout failures remain visible, and duplicate terminal HTTP messages do not queue new turns', async t => {
  const root = fixture(t); const project = path.join(root, 'project'); mkdirSync(path.join(project, '.git'), { recursive: true });
  const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: block } }] });
  const manager = new SchedulingSessionManager({ cwd: project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, archiveRoot: root,
    userCodexHome: path.join(root, 'user'), optChain: { register: async () => { throw new Error('Bearer sensitive'); } } });
  t.after(() => manager.dispose());
  const session = await manager.start({ kind: 'design', project, prompt: 'optimize' });
  await waitFor(() => manager.list().find(s => s.id === session.id)?.status === 'idle');
  const view = manager.list().find(s => s.id === session.id);
  assert.ok(view.messages.some(m => /优化编排登记失败/.test(m.text)));
  assert.ok(view.messages.every(m => !m.text.includes('sensitive')));
  const text = '【跨平台优化编排结论】\nopt-chain:opt-0123456789abcdef01234567\n核验完成';
  await manager.send(session.id, text); await manager.send(session.id, text);
  assert.equal(manager.sessions.get(session.id).queue.length, 0);
  assert.equal(manager.sessions.get(session.id).messages.filter(m => m.role === 'user' && m.text === text).length, 1);
});

test('unconfigured default-model platforms infer vendor from host/use and match design/dev aliases', () => {
  const bare = [
    { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: null, verdict: 'verified' },
    { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: null, verdict: 'verified' },
    { id: 'agy-custom', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/bin/agy', 'acp'], defaultModel: null, verdict: 'verified' },
  ];
  const tri = selectOptChainRoster({ platforms: bare });
  assert.deepEqual([tri.stages.explore.id, tri.stages.falsify.id, tri.stages.verify.id], ['agy-custom', 'claude-base', 'codex-base']);
  const agents = { 'claude-base': { use: 'claude' }, 'codex-base': { use: 'codex' }, 'codex-design-alias': { use: 'codex' } };
  const dual = selectOptChainRoster({ platforms: [bare[1], bare[0]], settings: { sessions: { design: { platform: 'codex-design-alias' } } }, agents });
  assert.equal(dual.stages.explore.id, 'codex-base');
  assert.equal(dual.stages.falsify.id, 'claude-base');
  assert.deepEqual(nextOptStage({ stage: 'falsify', round: 1, summary: '\nOPT-VERDICT: CONVERGED\nevidence', mode: 'tri-platform' }), { stage: 'verify', round: 1 });
});

test('stage worker isolates prompt from human design guidance, ignores decision cards, and coexists with open design session', async t => {
  const root = fixture(t); const project = path.join(root, 'project'); mkdirSync(path.join(project, '.git'), { recursive: true });
  const fakes = [];
  const replyWithBadDecision = '\nOPT-VERDICT: CONVERGED\n```json\n{"decisions":[{"id":"d1","question":"bad?"}]}\n```\nSurvives: exact cache';
  const manager = new SchedulingSessionManager({
    cwd: project, archiveRoot: root, adapterPath: '/fixed/acp.js', userCodexHome: path.join(root, 'user'), optChain: false,
    spawnFn: () => {
      const isStage = fakes.length === 1;
      const fake = fakeAcp({ updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: isStage ? replyWithBadDecision : 'origin ready' } }] });
      fakes.push(fake);
      return fake.child;
    },
  });
  t.after(() => manager.dispose());
  const origin = await manager.start({ kind: 'design', project, prompt: 'plan architecture' });
  await waitFor(() => manager.list().find(s => s.id === origin.id)?.status === 'idle');
  const h = harness(t);
  await h.sweeper.register({ session: origin.id, project, request });
  const out = await runOptChainStage({ root: h.root, platform: 'creative-custom', events: [h.events[0]], manager, resolveLaunch: async () => ({ use: 'codex' }) });
  assert.match(out, /^OPT-VERDICT: CONVERGED/);
  const stagePrompts = fakes[1].requests.filter(r => r.method === 'session/prompt');
  assert.equal(stagePrompts.length, 1);
  const promptText = stagePrompts[0].params.prompt.map(p => p.text).join('\n');
  assert.doesNotMatch(promptText, /【产品决策卡】|product-spec/);
});

test('stale stage replay after the chain is terminal is a no-op instead of a retryable failure', async t => {
  const h = harness(t); const chain = await register(h);
  const file = path.join(h.root, 'opt-chain-state.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  state.chains[chain.id].status = 'failed'; state.chains[chain.id].reported = true;
  writeFileSync(file, JSON.stringify(state));
  let started = 0;
  const manager = { start: async () => { started++; return { id: 'x' }; }, list: () => [], close: async () => {} };
  const out = await runOptChainStage({ root: h.root, platform: 'creative-custom', events: [h.events[0]], manager, resolveLaunch: async () => ({ use: 'acp' }) });
  assert.match(out, /已终结/);
  assert.equal(started, 0);
  await assert.rejects(runOptChainStage({ root: h.root, platform: 'critic-custom', events: [h.events[0]], manager }), /平台|platform/);
});

test('extractDesignChallengeMaterial shares digest source with computeDesignPlanDigest, redacts secrets and caps at 64KB', () => {
  const empty = extractDesignChallengeMaterial({ id: 'sess-empty', kind: 'design', messages: [{ role: 'agent', text: '普通闲聊' }] });
  assert.equal(empty.hasPlan, false);
  assert.equal(empty.digest, null);
  assert.equal(empty.content, '');

  const secretBody = [
    '# PRD：设计挑战自包含',
    '## 目标',
    '成功标准：冻结快照可读方案正文。',
    '非目标：不改 Hub 核心。',
    '```product-spec',
    '{"title":"设计挑战自包含","goals":["物化方案正文"],"verification_commands":["npm test"]}',
    '```',
    '调试凭据勿泄露：Bearer super-secret-token-12345 ghp_abcdef0123456789 sk-proj-secret987654321 api_key=rawSecretValue https://alice:pass123@example.com/repo',
    '冗余正文：' + '方案细节'.repeat(20000),
  ].join('\n');
  const session = {
    id: 'sess-plan-1',
    title: 'Open Factory 融合设计',
    kind: 'design',
    specDigest: 'spec-sha-001',
    artifacts: [{ path: 'docs/2026-12-13-demo-prd.md' }],
    messages: [{ role: 'agent', text: secretBody }],
  };
  const digestOnly = computeDesignPlanDigest(session);
  const material = extractDesignChallengeMaterial(session);
  assert.equal(material.hasPlan, true);
  assert.equal(material.digest, digestOnly.digest);
  assert.equal(material.path, OPT_CHALLENGE_PROPOSAL_PATH);
  assert.ok(material.content.includes(digestOnly.digest));
  assert.ok(material.content.includes('docs/2026-12-13-demo-prd.md'));
  assert.ok(material.content.includes('设计挑战自包含'));
  assert.equal(material.truncated, true);
  assert.ok(Buffer.byteLength(material.content, 'utf8') <= OPT_CHALLENGE_MATERIAL_MAX_BYTES);
  assert.doesNotMatch(material.content, /super-secret-token-12345|ghp_abcdef0123456789|sk-proj-secret987654321|rawSecretValue|pass123/);

  const second = extractDesignChallengeMaterial(session);
  assert.equal(second.content, material.content);

  // 纯 ASCII 超 64KB 时也必须由 UTF-8 截断器标记 truncated=true 并带截断提示，不得被 redactOptText 静默切片吞掉。
  const asciiOver = extractDesignChallengeMaterial({
    id: 'sess-ascii-over',
    kind: 'design',
    messages: [{ role: 'agent', text: `# PRD: ASCII Over\n## Goal\n成功标准：bounded.\n${'a'.repeat(OPT_CHALLENGE_MATERIAL_MAX_BYTES + 2048)}` }],
  });
  assert.equal(asciiOver.truncated, true);
  assert.ok(asciiOver.content.includes('已按上限截断'));
  assert.ok(Buffer.byteLength(asciiOver.content, 'utf8') <= OPT_CHALLENGE_MATERIAL_MAX_BYTES);

  const normalizedAscii = normalizeDesignChallengeMaterial({
    digest: 'a'.repeat(24),
    content: 'x'.repeat(OPT_CHALLENGE_MATERIAL_MAX_BYTES + 1024),
  });
  assert.equal(normalizedAscii.truncated, true);
  assert.ok(normalizedAscii.content.includes('已按上限截断'));
  assert.ok(Buffer.byteLength(normalizedAscii.content, 'utf8') <= OPT_CHALLENGE_MATERIAL_MAX_BYTES);
});

test('buildOptStagePrompt for design-challenge declares proposalPath, planDigest, snapshotCommit, frozenDocs and bounds/redacts previous evidence', () => {
  const prompt = buildOptStagePrompt({
    id: 'opt-challenge-prompt-test',
    mode: 'design-challenge',
    project: '/repo/demo',
    snapshotPath: '/repo/demo/.worktrees/opt-challenge-prompt-test',
    snapshotCommit: '1234567890abcdef1234567890abcdef12345678',
    planDigest: 'abcdef0123456789abcdef01',
    proposalPath: OPT_CHALLENGE_PROPOSAL_PATH,
    frozenDocs: ['docs/2026-12-13-runtime-audit.md', 'docs/fix-ledger.jsonl'],
    stage: 'falsify',
    round: 2,
    request: { mode: 'design-challenge', goal: '挑战设计方案', digest: 'abcdef0123456789abcdef01' },
    evidence: [
      { stage: 'explore', round: 1, platform: 'agy-base', model: 'gemini', summary: `Bearer secret-ev-1 ${'甲'.repeat(8000)}` },
      { stage: 'falsify', round: 1, platform: 'claude-base', model: 'claude', summary: `OPT-VERDICT: CHALLENGE\nghp_secret9876543210 ${'乙'.repeat(8000)}` },
      { stage: 'explore', round: 2, platform: 'agy-base', model: 'gemini', summary: `sk-secret1234567890 ${'丙'.repeat(8000)}` },
    ],
  });
  assert.ok(prompt.includes(OPT_CHALLENGE_PROPOSAL_PATH));
  assert.ok(prompt.includes('abcdef0123456789abcdef01'));
  assert.ok(prompt.includes('1234567890abcdef1234567890abcdef12345678'));
  assert.ok(prompt.includes('docs/2026-12-13-runtime-audit.md'));
  assert.ok(prompt.includes('docs/fix-ledger.jsonl'));
  assert.doesNotMatch(prompt, /secret-ev-1|ghp_secret9876543210|sk-secret1234567890/);
  assert.doesNotMatch(prompt, /【产品决策卡】|product-spec/);
  assert.ok(prompt.length < 22000, `oversized previous evidence must be bounded, got ${prompt.length}`);
});
