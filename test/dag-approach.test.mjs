import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createCrossPlatformApproachChooser,
  FAILURE_CATEGORIES,
  classifyFailure,
  canBumpTierForFailure,
  shouldEarlyStepUpLightTier,
  isTransientFailure,
  isTransientVerifyExitCode,
} from '../src/dag-approach.mjs';
import { dagPlatformEventType } from '../src/dag-routing.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const fallback = { reason: '同平台升档（无跨平台路由）', tierBump: 1, failureCategory: 'capability_gap', strategy: 'tier-up' };
const project = path.join(repo, 'demo');
const probe = agent => ({ verdict: agent.model === 'broken-model' ? 'broken' : 'unknown', executable: true });
function setup(t, { enabled = true } = {}) {
  const root = mkdtempSync(path.join(repo, '.approach-中文 空格-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = { root, rulesFile: path.join(root, 'rules.json'), sourceName: 'console' };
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
  const raw = { agents, rules: [] };
  for (const platform of ['engineer', 'critic', 'spare']) for (const tier of ['light', 'standard', 'heavy']) {
    const source = `${platform}-tier-${tier}`;
    const to = `coord-acp-${source}`;
    agents[to] = { use: 'hub-acp', command: ['hub-session', source], access: 'edit', worker: 'local', model: agents[source].model };
    raw.rules.push({ to, when: { source: 'console', types: [dagPlatformEventType(project, 'dev', tier, platform)] },
      emits: { source: 'console', types: ['dag.node.advance'] } });
  }
  const write = (file, value) => writeFileSync(path.join(root, file), JSON.stringify(value));
  const save = () => { write('rules.json', raw); write('platform-models.json', settings); };
  save();
  const choose = createCrossPlatformApproachChooser({ config, probe });
  const run = { role: 'dev', attempt: 3, platform: 'engineer', tier: 'standard', failureCategory: 'capability_gap' };
  return { config, raw, settings, write, save, choose, run };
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
  s.raw.rules.push({ to: 'engineer-tier-standard', when: { source: 'console', types: ['dag.demo.dev.standard'] } });
  s.save();
  const out = await s.choose({ nodeId: 'repair', run: { role: 'dev', project: path.join(repo, 'demo'), tier: 'standard', attempt: 3, failureCategory: 'capability_gap' } });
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

test('disabled tiers use the registered template model, not stale saved tier models', async t => {
  const s = setup(t, { enabled: false });
  const out = await s.choose({ run: s.run });
  assert.equal(out.platform, 'critic');
  assert.equal(out.agent, 'critic');
  assert.equal(out.model, 'claude-fixture');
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
  assert.deepEqual(await s.choose({ run: { role: 'dev', attempt: 3, failureCategory: 'capability_gap' } }), fallback);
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
  s.raw.rules.push({ to: 'critic-tier-light', when: { source: 'console', types: ['dag.demo.dev.light'] } });
  s.save();
  const run = { role: 'dev', project: path.join(repo, 'demo'), attempt: 3, failureCategory: 'capability_gap',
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
    { to: 'engineer-tier-standard', when: { source: 'console', types: ['dag.demo.dev.standard'] } },
    { to: 'critic-tier-standard', when: { source: 'console', types: ['dag.demo.dev.standard'] } },
  );
  s.save();
  assert.deepEqual(await s.choose({ nodeId: 'repair', run: { role: 'dev', project: path.join(repo, 'demo'), tier: 'standard', failureCategory: 'capability_gap' } }), fallback);
});

test('structured failureCategory: only capability_gap bumps tier (capped at heavy); env/auth/deps/test_baseline/approach/unknown never bump', async t => {
  assert.deepEqual(FAILURE_CATEGORIES, ['capability_gap', 'env', 'auth', 'deps', 'test_baseline', 'approach', 'unknown']);
  assert.equal(canBumpTierForFailure('capability_gap'), true);
  assert.equal(classifyFailure({ lastError: '401 Unauthorized invalid token' }), 'auth');
  assert.equal(classifyFailure({ detail: { tests: 'ERR_MODULE_NOT_FOUND Cannot find package foo' } }), 'deps');
  assert.equal(classifyFailure({ lastError: 'ECONNREFUSED 127.0.0.1:5432' }), 'env');
  assert.equal(classifyFailure({ reason: 'nothing-to-publish' }), 'approach');
  assert.equal(classifyFailure({ detail: { tests: 'pre-existing baseline flaky test' } }), 'test_baseline');
  assert.equal(classifyFailure({}), 'unknown');

  const s = setup(t);
  for (const cat of ['env', 'auth', 'deps', 'test_baseline', 'approach', 'unknown']) {
    assert.equal(canBumpTierForFailure(cat), false, cat);
    const out = await s.choose({
      nodeId: 'repair',
      run: { role: 'dev', attempt: 3, platform: 'engineer', tier: 'light', failureCategory: cat },
      nextTier: 'standard',
    });
    assert.equal(out.tierBump, 0, `${cat} 不得升档`);
    assert.equal(out.tier, 'light', `${cat} 必须保持当前档位`);
    assert.equal(out.failureCategory, cat);
    assert.equal(out.platform, 'critic', `${cat} 仍可执行异构平台切换`);
  }

  // capability_gap 在 heavy 封顶，永不进入 xhigh
  const capped = await s.choose({
    nodeId: 'repair',
    run: { role: 'dev', attempt: 3, platform: 'engineer', tier: 'heavy', failureCategory: 'capability_gap' },
    nextTier: 'xhigh',
  });
  assert.equal(capped.tier, 'heavy');
  assert.notEqual(capped.tier, 'xhigh');
});

test('classifyFailure 识别容量不足表述与 npm ERR!，且能力不足不被 auth 领域词误覆盖、通过测试日志不污染分类', () => {
  for (const text of [
    '确实因容量无法完成本节点，建议升档或拆批',
    '单轮容量不足，无法完成全部改造',
    '本节点任务量超出容量，未收敛',
    '上下文超限导致推理中断',
    'capacity limit reached before finishing refactor',
    'context window exceeded while resolving state machine',
  ]) {
    assert.equal(classifyFailure({ detail: { tests: text } }), 'capability_gap', text);
  }
  // 磁盘容量属于 env，不得误判为 capability_gap
  assert.equal(classifyFailure({ detail: { tests: '磁盘容量不足，写入失败' } }), 'env');
  assert.equal(classifyFailure({ lastError: 'ENOSPC disk capacity exceeded' }), 'env');
  // 能力/容量不足文本提到 auth/oauth/credentials 领域词时仍判 capability_gap，纯 401 仍判 auth
  assert.equal(classifyFailure({ detail: { tests: '因容量不足无法完成 oauth credentials 边界重构' } }), 'capability_gap');
  assert.equal(classifyFailure({ detail: { tests: '401 Unauthorized: invalid token' } }), 'auth');
  // npm ERR! 带空格后缀应命中 deps
  assert.equal(classifyFailure({ detail: { tests: 'npm ERR! code E404 Not Found' } }), 'deps');
  assert.equal(classifyFailure({ lastError: 'npm ERR! peer dep conflict' }), 'deps');
  // 已通过的验证日志（exitCode === 0）不得污染分类
  assert.equal(
    classifyFailure({ reason: 'outcome:rework', detail: { tests: '实现缺边界处理' }, tests: { exitCode: 0, tail: 'ok - 401 Unauthorized test passed' } }),
    'unknown',
  );
});

test('§2.4 结构化字段优先：timedOut/signal/exitCode/receiptDiag 优先于文本，瞬态超时/信号归 env', () => {
  // 结构化瞬态信号优先于文本命中（即使文本看似 auth/capability）
  assert.equal(classifyFailure({ tests: { exitCode: 124, timedOut: true, tail: '401 Unauthorized' } }), 'env');
  assert.equal(classifyFailure({ tests: { exitCode: 1, signal: 'SIGTERM', tail: 'context window exceeded' } }), 'env');
  assert.equal(classifyFailure({ timedOut: true, lastError: 'reasoning invariant failed' }), 'env');
  assert.equal(classifyFailure({ verifyResult: { exitCode: 137, tail: '401 Unauthorized' } }), 'env');
  assert.equal(classifyFailure({ detail: { timedOut: true } }), 'env');
  assert.equal(classifyFailure({ exitCode: 143 }), 'env');
  assert.equal(classifyFailure({ receiptDiag: { timedOut: true, category: 'no-receipt' } }), 'env');
  // 非瞬态结构化字段不劫持分类，仍走文本回落
  assert.equal(classifyFailure({ tests: { exitCode: 1, tail: '401 Unauthorized: invalid token' } }), 'auth');
  assert.equal(classifyFailure({ verifyResult: { exitCode: 1, tail: 'ERR_MODULE_NOT_FOUND Cannot find package foo' } }), 'deps');
  // exitCode 0 / 空信号不是瞬态
  assert.equal(classifyFailure({ tests: { exitCode: 0, tail: '401 Unauthorized' } }), 'unknown');
  assert.equal(classifyFailure({ signal: 0, exitCode: 1 }), 'unknown');
  // 显式 failureCategory 仍是最高优先级结构化字段
  assert.equal(classifyFailure({ failureCategory: 'test_baseline', timedOut: true }), 'test_baseline');
});

test('isTransientFailure / isTransientVerifyExitCode：超时、信号与 124/128+N 退出码为瞬态，普通失败不是', () => {
  assert.equal(isTransientFailure(), false);
  assert.equal(isTransientFailure({}), false);
  assert.equal(isTransientFailure({ timedOut: false }), false);
  assert.equal(isTransientFailure({ timedOut: true }), true);
  assert.equal(isTransientFailure({ signal: 'SIGKILL' }), true);
  assert.equal(isTransientFailure({ signal: '' }), false);
  assert.equal(isTransientFailure({ signal: 0 }), false);
  assert.equal(isTransientFailure({ signal: 15 }), true);
  assert.equal(isTransientVerifyExitCode(124), true);
  assert.equal(isTransientVerifyExitCode(137), true);
  assert.equal(isTransientVerifyExitCode(143), true);
  assert.equal(isTransientVerifyExitCode(127), false);
  assert.equal(isTransientVerifyExitCode(1), false);
  assert.equal(isTransientVerifyExitCode('abc'), false);
  assert.equal(isTransientVerifyExitCode(undefined), false);
  assert.equal(isTransientFailure({ exitCode: 124 }), true);
  assert.equal(isTransientFailure({ exitCode: 1 }), false);
});

test('§2.4 文本回落抗误报：200 !== 401 断言与 context window 测试名不误判 auth / capability_gap', () => {
  // HTTP 状态码断言失败行不是真实 auth 故障
  assert.notEqual(classifyFailure({ detail: { tests: 'AssertionError [ERR_ASSERTION]: Expected 200 !== 401' } }), 'auth');
  assert.equal(classifyFailure({ detail: { tests: 'AssertionError: Expected 200 !== 401' } }), 'unknown');
  assert.notEqual(classifyFailure({ lastError: 'expected 200 to equal 401' }), 'auth');
  // 测试名/用例标题噪声不得误触发 capability_gap 升档
  assert.notEqual(classifyFailure({ detail: { tests: 'not ok 1 - handles context window limit gracefully' } }), 'capability_gap');
  assert.notEqual(classifyFailure({ lastError: 'FAIL test/worker.test.mjs > context window overflow' }), 'capability_gap');
  assert.notEqual(classifyFailure({ detail: { tests: '✗ context window limit exceeded handling' } }), 'capability_gap');
  // 真实 auth / capability / env / deps / test_baseline / approach 仍正确命中
  assert.equal(classifyFailure({ lastError: '401 Unauthorized: invalid token' }), 'auth');
  assert.equal(classifyFailure({ detail: { tests: '403 Forbidden: access denied' } }), 'auth');
  assert.equal(classifyFailure({ detail: { tests: 'Error: expected valid auth token, got 401 Unauthorized' } }), 'auth');
  assert.equal(classifyFailure({ detail: { tests: 'context window exceeded while resolving state machine' } }), 'capability_gap');
  assert.equal(classifyFailure({ detail: { tests: 'ECONNREFUSED 127.0.0.1:5432' } }), 'env');
  assert.equal(classifyFailure({ detail: { tests: 'ERR_MODULE_NOT_FOUND Cannot find package foo' } }), 'deps');
  assert.equal(classifyFailure({ detail: { tests: 'pre-existing flaky test baseline' } }), 'test_baseline');
  assert.equal(classifyFailure({ reason: 'wrong approach: sensitive-path' }), 'approach');
});

test('§2.4 真实 TAP 与 spec 回归：# Subtest: context window 与 expected: 401 断言不误判 capability_gap 或 auth', () => {
  const realTap = [
    'TAP version 13',
    '# Subtest: context window limit handling',
    'not ok 1 - context window limit handling',
    '  ---',
    '  duration_ms: 0.5555',
    '  type: \'test\'',
    '  location: \'/repo/test/context-window.test.mjs:4:1\'',
    '  failureType: \'testCodeFailure\'',
    '  error: |-',
    '    Expected values to be strictly equal:',
    '    ',
    '    200 !== 401',
    '    ',
    '  code: \'ERR_ASSERTION\'',
    '  name: \'AssertionError\'',
    '  expected: 401',
    '  actual: 200',
    '  operator: \'strictEqual\'',
    '  stack: |-',
    '    TestContext.<anonymous> (file:///repo/test/context-window.test.mjs:5:10)',
    '    Test.runInAsyncScope (node:async_hooks:228:14)',
    '  ...',
    '1..1',
  ].join('\n');
  assert.equal(classifyFailure({ tests: { exitCode: 1, tail: realTap } }), 'unknown');

  const nestedTap = [
    'TAP version 13',
    '# Subtest: returns 401 when token missing',
    '    # Subtest: context window overflow assertion',
    '    not ok 1 - context window overflow assertion',
    '      ---',
    '      code: \'ERR_ASSERTION\'',
    '      expected: 401',
    '      actual: 200',
    '      ...',
  ].join('\n');
  assert.equal(classifyFailure({ verifyResult: { exitCode: 1, tail: nestedTap } }), 'unknown');

  const realSpec = [
    '▶ context window suite',
    '  ✖ context window limit handling (0.45ms)',
    '  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:',
    '  200 !== 401',
    '      at TestContext.<anonymous> (file:///repo/test/context-window.test.mjs:5:10) {',
    '    generatedMessage: true,',
    '    code: \'ERR_ASSERTION\',',
    '    actual: 200,',
    '    expected: 401,',
    '    operator: \'strictEqual\'',
    '  }',
  ].join('\n');
  assert.equal(classifyFailure({ tests: { exitCode: 1, tail: realSpec } }), 'unknown');

  // 真实 auth 错误嵌在 TAP error 字段中时仍准确归类为 auth
  const realAuthInTap = [
    'TAP version 13',
    '# Subtest: calls upstream API',
    'not ok 1 - calls upstream API',
    '  ---',
    '  error: \'HTTP 401 Unauthorized: invalid token\'',
    '  code: \'ERR_HTTP\'',
    '  ...',
  ].join('\n');
  assert.equal(classifyFailure({ tests: { exitCode: 1, tail: realAuthInTap } }), 'auth');
});

test('chooseApproach 透传结构化字段：failure.verifyResult / failure.timedOut 参与分流且不升档', async t => {
  const s = setup(t);
  const out = await s.choose({
    nodeId: 'repair',
    run: { role: 'dev', attempt: 3, platform: 'engineer', tier: 'standard' },
    failure: { verifyResult: { exitCode: 124, timedOut: true, tail: '401 Unauthorized' } },
    nextTier: 'heavy',
  });
  assert.equal(out.failureCategory, 'env');
  assert.equal(out.tierBump, 0);
  const out2 = await s.choose({
    nodeId: 'repair',
    run: { role: 'dev', attempt: 3, platform: 'engineer', tier: 'standard' },
    failure: { timedOut: true, lastError: '401 Unauthorized' },
    nextTier: 'xhigh',
  });
  assert.equal(out2.failureCategory, 'env');
  assert.equal(out2.tierBump, 0);
  assert.notEqual(out2.tier, 'xhigh');
});

test('#1655 shouldEarlyStepUpLightTier：仅 light 第 2 轮非外部/非瞬态返工升档，排除 env/auth/deps/test_baseline/超时/信号，封顶 heavy 不破既有契约', () => {
  // 第 1 轮失败或第 1 次返工：不提前升档
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'approach', effectiveAttempt: 1, reworkCount: 0 }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 1, reworkCount: 1 }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'capability_gap', effectiveAttempt: 1, reworkCount: 1 }), false);

  // 第 2 轮返工/重试（effectiveAttempt >= 2 或 reworkCount >= 2）且为逻辑/审阅/能力原因：升档 light -> standard
  for (const cat of ['capability_gap', 'approach', 'unknown', '']) {
    assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: cat, effectiveAttempt: 2, reworkCount: 0 }), true, `effectiveAttempt=2 (${cat})`);
    assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: cat, effectiveAttempt: 1, reworkCount: 2 }), true, `reworkCount=2 (${cat})`);
  }

  // 严格排除外部/测试基线故障：即使到第 2、3 轮也绝不提前升档
  for (const cat of ['env', 'auth', 'deps', 'test_baseline']) {
    assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: cat, effectiveAttempt: 2, reworkCount: 2 }), false, `${cat} 必须排除`);
  }

  // 严格排除瞬态超时与信号终止（顶层 / verifyResult / tests / detail / receiptDiag）
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, timedOut: true }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'approach', effectiveAttempt: 2, reworkCount: 2, signal: 'SIGTERM' }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, exitCode: 124 }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, verifyResult: { exitCode: 137 } }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, tests: { timedOut: true } }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, detail: { signal: 'SIGKILL' } }), false);
  assert.equal(shouldEarlyStepUpLightTier({ currentTier: 'light', failureCategory: 'unknown', effectiveAttempt: 2, reworkCount: 2, receiptDiag: { timedOut: true } }), false);

  // standard / heavy / xhigh 绝不触发轻模型提前升档（保持 standard/heavy 既有 MAX_ATTEMPTS=3 与封顶 heavy 契约）
  for (const tier of ['standard', 'heavy', 'xhigh', '', null, undefined]) {
    assert.equal(shouldEarlyStepUpLightTier({ currentTier: tier, failureCategory: 'capability_gap', effectiveAttempt: 2, reworkCount: 2 }), false, `tier=${tier}`);
  }
  // 既有 canBumpTierForFailure 契约完全不变
  assert.equal(canBumpTierForFailure('capability_gap'), true);
  for (const cat of ['env', 'auth', 'deps', 'test_baseline', 'approach', 'unknown']) {
    assert.equal(canBumpTierForFailure(cat), false);
  }
});
