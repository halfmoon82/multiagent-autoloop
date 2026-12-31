import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  TIERS,
  HEAVY_REASON_CODES,
  SENSITIVE_CONTROL_FILES,
  isSensitiveFile,
  isSensitiveNode,
  nodeTier,
  bumpTier,
  resolveIntegrationReviewTier,
  loadEnabledTiers,
} from '../src/dag-tier.mjs';
import { createHubAdapter, dagEventType } from '../src/dag-runtime.mjs';
import { canBumpTierForFailure } from '../src/dag-approach.mjs';
import { setup, mkNode } from './dag-fakes.mjs';

const node = (files, extra = {}) => ({ id: 'n', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files }, ...extra });

test('成本优先：取消按文件数推档，7 个普通文件开发与首审均判 light', () => {
  assert.deepEqual(TIERS, ['light', 'standard', 'heavy']);
  const sevenOrdinary = ['a', 'b', 'c', 'd', 'e', 'f', 'g'].map(f => `src/${f}.mjs`);
  assert.equal(nodeTier(node(['src/a.mjs']), 'dev'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs', 'test/a.test.mjs']), 'dev'), 'light');
  assert.equal(nodeTier(node(['a', 'b', 'c'].map(f => `src/${f}.mjs`)), 'dev'), 'light');
  assert.equal(nodeTier(node(sevenOrdinary), 'dev'), 'light');
  assert.equal(nodeTier(node(sevenOrdinary), 'review'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs']), 'review'), 'light');
});

test('节点显式 complexity 优先于默认；非法值与 xhigh 均忽略并回落 light', () => {
  assert.equal(nodeTier(node(['a', 'b', 'c', 'd', 'e', 'f', 'g'], { complexity: 'light' }), 'dev'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'standard' }), 'dev'), 'standard');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'standard' }), 'review'), 'standard');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'heavy' }), 'dev'), 'heavy');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'huge' }), 'dev'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'xhigh' }), 'dev'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs'], { complexity: 'xhigh' }), 'review'), 'light');
});

test('敏感路径双向修正：精确豁免 docs/fix-ledger.jsonl 并补齐控制面安全文件底线', () => {
  assert.equal(isSensitiveFile('docs/fix-ledger.jsonl'), false);
  assert.equal(isSensitiveFile('./docs/fix-ledger.jsonl'), false);
  assert.equal(isSensitiveFile('src/ledger.mjs'), true);
  assert.equal(nodeTier(node(['src/a.mjs', 'docs/fix-ledger.jsonl']), 'dev'), 'light');
  assert.equal(nodeTier(node(['src/a.mjs', 'docs/fix-ledger.jsonl']), 'review'), 'light');

  for (const file of [
    'src/session-permission.mjs',
    'src/protected-push.mjs',
    'src/git-safe.mjs',
    'src/review-claim.mjs',
    'src/service-restart.mjs',
  ]) {
    assert.ok(SENSITIVE_CONTROL_FILES.has(file), file);
    assert.equal(isSensitiveFile(file), true, file);
    assert.equal(isSensitiveNode(node([file])), true, file);
    assert.equal(nodeTier(node([file], { complexity: 'light' }), 'dev'), 'standard', file);
    assert.equal(nodeTier(node([file], { complexity: 'light' }), 'review'), 'heavy', file);
  }

  const flagged = node(['src/a.mjs'], { risk: ['funds'] });
  assert.equal(nodeTier(flagged, 'dev'), 'standard');
  assert.equal(nodeTier(flagged, 'review'), 'heavy');
  for (const file of ['src/payment.mjs', 'src/auth/session.mjs', 'db/migrations/001.sql', 'src/ledger.mjs', 'src/credential-store.mjs']) {
    assert.equal(nodeTier(node([file]), 'review'), 'heavy', file);
    assert.equal(nodeTier(node([file], { complexity: 'light' }), 'dev'), 'standard', file);
  }
  assert.equal(nodeTier(node(['src/author-list.mjs']), 'review'), 'light', '不能把 author 误判为 auth');
  for (const file of ['src/paymentService.ts', 'src/AuthProvider.tsx', 'src/userAuth.ts', 'src/authentication.mjs', 'src/password-reset.mjs', '.env.local']) {
    assert.equal(nodeTier(node([file]), 'review'), 'heavy', file);
  }
});

test('合法高档理由枚举包含 Spec §2.1 全部 7 项稳定代码', () => {
  assert.deepEqual([...HEAVY_REASON_CODES].sort(), [
    'concurrency-recovery',
    'cross-system-protocol',
    'data-migration-or-consistency',
    'failed-standard-approach',
    'funds-or-privacy',
    'security-boundary',
    'unknown-root-cause',
  ]);
});

test('整合审阅全链事实定档：不继承历史 complexity:heavy 标签，按风险/契约/拓扑/换打法动态定档', () => {
  const ir = { id: 'integration-review', depends_on: ['a', 'b'], integration_review: true, contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: [] } };
  const legacyHeavyNodes = [
    { ...node(['src/a.mjs'], { id: 'a', complexity: 'heavy' }) },
    { ...node(['src/b.mjs'], { id: 'b', complexity: 'heavy' }) },
    ir,
  ];
  // 未声明是否含共享契约时保守按 standard，绝不简单继承历史 complexity:heavy
  assert.equal(resolveIntegrationReviewTier({ nodes: legacyHeavyNodes }), 'standard');
  assert.equal(nodeTier(ir, 'dev', { plan: { nodes: legacyHeavyNodes } }), 'standard');

  // 显式声明无共享契约与跨端交互、无敏感/理由/换打法 → light
  assert.equal(resolveIntegrationReviewTier({ nodes: legacyHeavyNodes, sharedContract: false }), 'light');
  assert.equal(resolveIntegrationReviewTier({
    nodes: [node(['src/a.mjs', 'docs/fix-ledger.jsonl'], { id: 'a' }), ir],
    sharedContract: false,
  }), 'light');

  // 敏感边界（含控制面安全文件）→ heavy
  assert.equal(resolveIntegrationReviewTier({
    nodes: [node(['src/git-safe.mjs'], { id: 'a' }), ir],
    sharedContract: false,
  }), 'heavy');

  // 合法 heavyReasons → heavy
  assert.equal(resolveIntegrationReviewTier({
    nodes: [node(['src/a.mjs'], { id: 'a', heavyReasons: ['concurrency-recovery'] }), ir],
    sharedContract: false,
  }), 'heavy');

  // 多波并行 + 依赖汇聚 + 共享契约/跨端声明 → heavy
  const multiWave = [
    node(['src/a.mjs'], { id: 'a' }),
    node(['src/b.mjs'], { id: 'b' }),
    node(['src/c.mjs'], { id: 'c', depends_on: ['a'] }),
    node(['src/d.mjs'], { id: 'd', depends_on: ['b'] }),
    { ...ir, depends_on: ['a', 'b', 'c', 'd'] },
  ];
  assert.equal(resolveIntegrationReviewTier({ nodes: multiWave, sharedContract: true }), 'heavy');
  assert.equal(resolveIntegrationReviewTier({ nodes: multiWave }, { crossSurface: true }), 'heavy');

  // 实际换打法证据（能力不足升档）→ heavy
  assert.equal(resolveIntegrationReviewTier(
    { nodes: [node(['src/a.mjs'], { id: 'a' }), ir], sharedContract: false },
    { approachChanges: [{ nodeId: 'a', failureCategory: 'capability_gap', tierBump: 1 }] },
  ), 'heavy');
});

test('升档：light→standard→heavy，heavy 封顶，永不进入 xhigh', () => {
  assert.equal(bumpTier('light', 1), 'standard');
  assert.equal(bumpTier('light', 2), 'heavy');
  assert.equal(bumpTier('heavy', 3), 'heavy');
  assert.equal(bumpTier('heavy', 99), 'heavy');
  assert.equal(bumpTier('standard', 0), 'standard');
  assert.equal(nodeTier(node(['src/a.mjs']), 'dev', { bump: 1 }), 'standard');
  assert.equal(nodeTier(node(['src/a.mjs']), 'dev', { bump: 10 }), 'heavy');
  assert.equal(nodeTier(node(['src/a.mjs']), 'review', { bump: 1 }), 'standard');
  assert.equal(nodeTier(node(['src/a.mjs']), 'review', { bump: 2 }), 'heavy');
  assert.equal(nodeTier(node(['src/a.mjs']), 'review', { bump: 10 }), 'heavy');
});

test('分档开关：读后台 platform-models.json；缺文件/坏文件/未开启都视为未启用', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tier-'));
  assert.deepEqual([...loadEnabledTiers(dir)], []);
  writeFileSync(path.join(dir, 'platform-models.json'), 'not json');
  assert.deepEqual([...loadEnabledTiers(dir)], []);
  writeFileSync(path.join(dir, 'platform-models.json'), JSON.stringify({ enabled: false }));
  assert.deepEqual([...loadEnabledTiers(dir)], []);
  writeFileSync(path.join(dir, 'platform-models.json'), JSON.stringify({ enabled: true }));
  assert.deepEqual([...loadEnabledTiers(dir)].sort(), ['heavy', 'light', 'standard']);
  assert.deepEqual([...loadEnabledTiers(undefined)], []);
});

const recorder = () => { const calls = []; return { calls, request: async (cfg, p, opts = {}) => { calls.push({ p, ...opts }); return { event: calls.length }; } }; };
const run = { runId: 'r1', project: '/p/My Project', nodeId: 'n1', role: 'dev', generation: 1, attempt: 1 };

test('派发：开关开启且有规则接收时事件类型带档位后缀；旧规则缺 light 审阅确定性回退 standard 不落回平台默认', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'tier-'));
  const rulesFile = path.join(dir, 'rules.json');
  writeFileSync(path.join(dir, 'platform-models.json'), JSON.stringify({ enabled: true }));
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      'codex-tier-light': { use: 'codex', model: 'm-light', access: 'edit', worker: 'local' },
      'codex-tier-standard': { use: 'codex', model: 'm-standard', access: 'edit', worker: 'local' },
      'codex': { use: 'codex', model: 'm-default', access: 'edit', worker: 'local' },
    },
    rules: [
      { name: 'dev·light', when: { source: 'local', types: ['dag.my-project.dev.light'] }, to: 'codex-tier-light' },
      { name: 'review·standard', when: { source: 'local', types: ['dag.my-project.review.standard'] }, to: 'codex-tier-standard' },
      { name: 'review·base', when: { source: 'local', types: ['dag.my-project.review'] }, to: 'codex' },
    ],
  }));
  const { calls, request } = recorder();
  const hub = createHubAdapter({ config: { root: dir, rulesFile }, request });
  await hub.dispatch({ run, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e', tier: 'light', prompt: 'p' });
  await hub.dispatch({ run, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e', tier: 'heavy', prompt: 'p' });
  await hub.dispatch({ run, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e', prompt: 'p' });
  assert.equal(calls[0].body.type, 'dag.my-project.dev.light');
  assert.equal(JSON.parse(calls[0].body.detail).tier, 'light');
  assert.equal(calls[1].body.type, 'dag.my-project.dev', 'heavy 没有规则接收：回落原类型，不派到不存在的规则');
  assert.equal(JSON.parse(calls[1].body.detail).tier, 'heavy');
  assert.equal(calls[2].body.type, 'dag.my-project.dev');

  // 旧规则缺 review.light 时，必须确定性回落 review.standard，并记录实际执行档位，严禁落回 dag.my-project.review（平台默认模型）
  const reviewRun = { ...run, runId: 'r2', role: 'review' };
  const dispatched = await hub.dispatch({ run: reviewRun, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e', tier: 'light', prompt: 'p' });
  assert.equal(calls[3].body.type, 'dag.my-project.review.standard');
  const reviewDetail = JSON.parse(calls[3].body.detail);
  assert.equal(reviewDetail.tier, 'standard');
  assert.equal(reviewDetail.requestedTier, 'light');
  assert.equal(reviewDetail.model, 'm-standard');
  assert.equal(dispatched.actualTier, 'standard');

  writeFileSync(path.join(dir, 'platform-models.json'), JSON.stringify({ enabled: false }));
  await hub.dispatch({ run, slot: 1, worktree: '/w', branch: 'b', expectedAdvanceId: 'e', tier: 'light', prompt: 'p' });
  assert.equal(calls[4].body.type, 'dag.my-project.dev', '关闭后立即回落，无需重启');
  const long = dagEventType('/p/' + 'x'.repeat(200), 'review.standard');
  assert.ok(long.length <= 64 && long.endsWith('.review.standard'));
});

test('控制器：常规开发与普通首次独立审阅均默认 light', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  assert.equal(s.hub.last('a').tier, 'light');
  s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').tier, 'light');
});

test('控制器：仅 capability_gap 失败 3 次升档且按角色隔离（不抬高独立审阅）；环境类失败不升档', async () => {
  const s = setup([mkNode('a')]);
  await s.ctl.tick();
  for (let i = 0; i < 3; i++) {
    s.claimAll();
    s.receipt('a', 'dev', 'failed', { detail: { failureCategory: 'capability_gap', tests: 'reasoning invariant failed' } });
    await s.ctl.tick();
  }
  assert.equal(s.runOf('a').generation, 2);
  assert.equal(s.hub.last('a').tier, 'standard');
  const change = s.ctl.snapshot().approachChanges.find(c => c.nodeId === 'a');
  assert.equal(change.tier, 'standard');
  assert.equal(change.failureCategory, 'capability_gap');
  assert.match(change.reason, /升/);

  // 开发通过后进入独立审阅：不得继承开发的 tierBump
  s.claimAll(); s.receipt('a', 'dev', 'done');
  await s.ctl.tick(); await s.ctl.tick();
  assert.equal(s.hub.last('a', 'review').tier, 'light', '开发升档不得抬高独立审阅档位');

  // 非能力类失败（env）满 3 次换打法但不升档
  const sEnv = setup([mkNode('b')]);
  await sEnv.ctl.tick();
  for (let i = 0; i < 3; i++) {
    sEnv.claimAll();
    sEnv.receipt('b', 'dev', 'failed', { detail: { failureCategory: 'env', tests: 'ECONNREFUSED 127.0.0.1:5432' } });
    await sEnv.ctl.tick();
  }
  assert.equal(sEnv.runOf('b').generation, 2);
  assert.equal(sEnv.hub.last('b').tier, 'light', '环境失败换打法不升档');
  const envChange = sEnv.ctl.snapshot().approachChanges.find(c => c.nodeId === 'b');
  assert.equal(envChange.tier, 'light');
  assert.equal(envChange.failureCategory, 'env');
});

test('§2.4 底线回归：敏感/审阅 heavy 底线、仅 capability_gap 允许升档、永不自动进入 xhigh', () => {
  // 敏感节点审阅 heavy 底线不受 bump 影响
  assert.equal(nodeTier(node(['src/service-restart.mjs'], { complexity: 'light' }), 'review', { bump: 0 }), 'heavy');
  // 非法 reviewFloor（如 xhigh）不得突破 TIERS 边界；任意 bump 均封顶 heavy
  assert.equal(nodeTier(node(['src/a.mjs']), 'review', { reviewFloor: 'xhigh', bump: 99 }), 'heavy');
  assert.equal(nodeTier(node(['src/a.mjs']), 'dev', { bump: 99 }), 'heavy');
  assert.ok(!TIERS.includes('xhigh'), 'TIERS 永不含 xhigh');
  // 仅 capability_gap 允许升档（Spec §2.4：其余类别一律不升档）
  assert.equal(canBumpTierForFailure('capability_gap'), true);
  for (const cat of ['env', 'auth', 'deps', 'test_baseline', 'approach', 'unknown']) {
    assert.equal(canBumpTierForFailure(cat), false, cat);
  }
  // capability_gap 换打法事实 → 整合审阅 heavy
  assert.equal(resolveIntegrationReviewTier([node(['src/a.mjs'])], { approachChanges: [{ failureCategory: 'capability_gap', tierBump: 1 }] }), 'heavy');
});
