import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { claimMarker, createReviewClaims, parseClaims } from '../src/review-claim.mjs';
import {
  CLAIM_RELEASE_AUDIT_FILE,
  createPrReviewSweeper,
  readClaimReleaseAudit,
} from '../src/pr-review-sweep.mjs';

const T0 = Date.parse('2026-12-12T10:00:00Z');
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];

function makePrClaimRig({ head = 'sha1', initialHolder = null, clock = { t: T0 } } = {}) {
  const comments = initialHolder
    ? [{ body: claimMarker({ holder: initialHolder, head, state: 'active' }), createdAt: new Date(clock.t - 60_000).toISOString() }]
    : [];
  const runner = async (_cmd, args) => {
    if (args[0] === 'pr' && args[1] === 'view') {
      return { stdout: JSON.stringify({ headRefOid: head, state: 'OPEN', comments }) };
    }
    if (args[0] === 'pr' && args[1] === 'comment') {
      clock.t += 1000;
      comments.push({ body: args[args.indexOf('--body') + 1], createdAt: new Date(clock.t).toISOString() });
      return { stdout: '' };
    }
    throw new Error(`unexpected gh ${args.join(' ')}`);
  };
  const claims = createReviewClaims({ runner, now: () => clock.t });
  return { comments, claims };
}

function makeSweeperRig({ initialHolder = null, cancelRun = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-review-sweep-938-'));
  const clock = { t: T0 };
  const claimRig = makePrClaimRig({ initialHolder, clock });
  const posted = [];
  const woken = [];
  const logs = [];
  const releasedCalls = [];
  const world = {
    audit: [{
      at: '2026-12-12T09:55:00Z',
      kind: 'normal',
      decision: 'allowed',
      toolKind: 'execute',
      session: 'sess-author',
      project: '/p',
      command: 'gh pr create --head feat/938 --base main --title "fix 938"',
    }],
    prs: { 'feat/938': { number: 42, title: 'fix 938', headSha: 'sha1', repo: 'o/r' } },
    runs: [],
  };
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: line => logs.push(line),
    readAudit: async () => world.audit,
    lookupPr: async ({ head }) => world.prs[head] ?? null,
    readRules: async () => RULES,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { posted.push(event); },
    readRuns: async () => world.runs,
    wake: async (id, text) => { woken.push({ id, text }); },
    cancelRun,
    inspectClaim: ({ repo, pr }) => claimRig.claims.inspect({ repo, pr }),
    releaseClaim: async ({ repo, pr, holder }) => {
      releasedCalls.push({ repo, pr, holder });
      return claimRig.claims.release({ repo, pr, holder });
    },
  });
  return { root, clock, claimRig, posted, woken, logs, releasedCalls, world, sweeper };
}

test('终态即释放占位：done/failed/cancelled/timeout/error/nothing 的真实 holder 立即释放并留审计（#938）', async () => {
  for (const [idx, terminalState] of ['done', 'failed', 'cancelled', 'timeout', 'error', 'nothing'].entries()) {
    const runId = 7100 + idx;
    const holder = `hub-pr-review-${runId}-2`;
    const rig = makeSweeperRig({ initialHolder: holder });
    await rig.sweeper.sweep(); // 首次登记跟踪 PR #42
    rig.world.runs = [{
      id: runId,
      rule: 'PR独立审阅',
      state: terminalState,
      summary: terminalState === 'done' ? 'VERDICT: CHANGES\n1. P1 src/x.mjs:1' : `run ${terminalState}`,
      events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
    }];
    const res = await rig.sweeper.sweep();
    assert.deepEqual(rig.releasedCalls, [{ repo: 'o/r', pr: 42, holder }], `${terminalState} 必须按精确 holder 立即释放`);
    assert.equal(parseClaims(rig.claimRig.comments, rig.clock.t).active, null, `${terminalState} 释放后 PR 无残留占位`);
    assert.equal(res.releasedClaims?.length, 1);
    const audits = readClaimReleaseAudit(rig.root);
    assert.equal(audits.length, 1, `${CLAIM_RELEASE_AUDIT_FILE} 必须落一条释放审计`);
    assert.equal(audits[0].holder, holder);
    assert.equal(audits[0].runId, String(runId));
    assert.equal(audits[0].pr, 42);

    // 下一轮巡检不重复释放已解开的占位
    await rig.sweeper.sweep();
    assert.equal(rig.releasedCalls.length, 1);
  }
});

test('运行中 run 与非 Hub 占位照旧保护；僵死取消时按真实 holder 精确释放（#938）', async () => {
  const cancelled = [];
  const rig = makeSweeperRig({
    initialHolder: 'hub-pr-review-8200-1',
    cancelRun: async id => { cancelled.push(id); },
  });
  await rig.sweeper.sweep();
  // 运行中（未超僵死阈值）→ 绝不释放
  rig.world.runs = [{
    id: 8200,
    rule: 'PR独立审阅',
    state: 'claimed',
    createdAt: new Date(rig.clock.t - 5 * 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await rig.sweeper.sweep();
  assert.equal(rig.releasedCalls.length, 0, '运行中审阅 run 占位必须受保护');
  assert.equal(parseClaims(rig.claimRig.comments, rig.clock.t).active?.holder, 'hub-pr-review-8200-1');

  // 超过僵死阈值被取消 → 按真实 holder hub-pr-review-8200-1 精确释放（不再误拼 hub-pr-review-42）
  rig.clock.t += 25 * 60_000;
  await rig.sweeper.sweep();
  assert.deepEqual(cancelled, [8200]);
  assert.deepEqual(rig.releasedCalls, [{ repo: 'o/r', pr: 42, holder: 'hub-pr-review-8200-1' }]);
  assert.equal(parseClaims(rig.claimRig.comments, rig.clock.t).active, null);
  const audits = readClaimReleaseAudit(rig.root);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].holder, 'hub-pr-review-8200-1');
});

test('复审事件携带 priorReview 线索：从 worker 运行日志提取 continuationId 与上轮结论摘要（#938）', async () => {
  const rig = makeSweeperRig();
  await rig.sweeper.sweep();
  const continuationId = randomUUID();
  const runDir = path.join(rig.root, 'worker', 'runs', '9100-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'stdout-1.log'), [
    JSON.stringify({ session: continuationId, started: true }),
    JSON.stringify({ type: 'result', session: continuationId, finished: true, text: 'VERDICT: CHANGES' }),
  ].join('\n') + '\n');

  rig.world.runs = [
    {
      id: 9100,
      rule: 'PR独立审阅',
      state: 'done',
      summary: 'VERDICT: CHANGES\n1. P1 src/foo.mjs:12 缺少边界校验',
      events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
    },
  ];
  await rig.sweeper.sweep();
  rig.world.prs['feat/938'] = { number: 42, title: 'fix 938', headSha: 'sha2', repo: 'o/r' };
  rig.world.runs.push({
    id: 9101,
    rule: 'PR返工',
    state: 'done',
    summary: 'REWORK-DONE: 1',
    events: [{ type: 'chain.pr.rework', subject: 'pr-42' }],
  });
  await rig.sweeper.sweep();

  const round2Event = rig.posted.at(-1);
  assert.equal(round2Event.type, 'chain.pr.review');
  const detail = JSON.parse(round2Event.detail);
  assert.equal(detail.round, 2);
  assert.ok(detail.priorReview, '第 2 轮起复审事件必须携带 priorReview');
  assert.equal(detail.priorReview.runId, 9100);
  assert.equal(detail.priorReview.round, 1);
  assert.equal(detail.priorReview.headSha, 'sha1');
  assert.equal(detail.priorReview.continuationId, continuationId);
  assert.match(detail.priorReview.summary, /P1 src\/foo\.mjs:12/);

  // 第 2 轮已审过 CLEAN 后作者又推新提交（head 前进）：第 2 轮重派应携带最新第 2 轮 CLEAN 的 priorReview，而非陈旧的第 1 轮 CHANGES
  const round2ContinuationId = randomUUID();
  const run2Dir = path.join(rig.root, 'worker', 'runs', '9102-1');
  mkdirSync(run2Dir, { recursive: true });
  writeFileSync(path.join(run2Dir, 'stdout-1.log'), `${JSON.stringify({ session: round2ContinuationId, started: true })}\n`);
  rig.world.runs.push({
    id: 9102,
    rule: 'PR独立审阅',
    state: 'done',
    summary: 'VERDICT: CLEAN sha2',
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  });
  await rig.sweeper.sweep();
  rig.world.prs['feat/938'] = { number: 42, title: 'fix 938', headSha: 'sha3', repo: 'o/r' };
  await rig.sweeper.sweep();
  const reheadDetail = JSON.parse(rig.posted.at(-1).detail);
  assert.equal(reheadDetail.priorReview.runId, 9102);
  assert.equal(reheadDetail.priorReview.verdict, 'clean');
  assert.equal(reheadDetail.priorReview.continuationId, round2ContinuationId);
});

test('翻出 /v1/state 首页的终态 run 经 findRun 补查及同 run 更高 attempt 接替后均立即释放旧占位（#938）', async () => {
  // 场景 A：首页 runs 不含 6500，但 findRun 翻页查到 6500 已 done → 立即释放
  const archived = { 6500: { id: 6500, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: 缺少测试' } };
  const rig = makeSweeperRig({ initialHolder: 'hub-pr-review-6500-1' });
  const pagedSweeper = createPrReviewSweeper({
    root: rig.root,
    now: () => rig.clock.t,
    log: line => rig.logs.push(line),
    readAudit: async () => rig.world.audit,
    lookupPr: async ({ head }) => rig.world.prs[head] ?? null,
    readRules: async () => RULES,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { rig.posted.push(event); },
    readRuns: async () => rig.world.runs,
    findRun: async runId => archived[runId] ?? null,
    wake: async (id, text) => { rig.woken.push({ id, text }); },
    inspectClaim: ({ repo, pr }) => rig.claimRig.claims.inspect({ repo, pr }),
    releaseClaim: async ({ repo, pr, holder }) => {
      rig.releasedCalls.push({ repo, pr, holder });
      return rig.claimRig.claims.release({ repo, pr, holder });
    },
  });
  await pagedSweeper.sweep();
  assert.deepEqual(rig.releasedCalls, [{ repo: 'o/r', pr: 42, holder: 'hub-pr-review-6500-1' }]);

  // 场景 B：同一 Hub run 已推进到更高 attempt（attempt=2 > 1）但旧 attempt=1 占位仍挂着 → 立即释放旧 attempt=1 占位
  const retryRig = makeSweeperRig({ initialHolder: 'hub-pr-review-8300-1' });
  await retryRig.sweeper.sweep();
  retryRig.world.runs = [{
    id: 8300,
    rule: 'PR独立审阅',
    state: 'claimed',
    attempt: 2,
    createdAt: new Date(retryRig.clock.t - 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await retryRig.sweeper.sweep();
  assert.deepEqual(retryRig.releasedCalls, [{ repo: 'o/r', pr: 42, holder: 'hub-pr-review-8300-1' }]);
});
