import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';

const execFileAsync = promisify(execFile);
import { claimMarker, createReviewClaims, parseClaims } from '../src/review-claim.mjs';
import {
  CLAIM_RELEASE_AUDIT_FILE,
  MAX_PENDING_WAKE_ATTEMPTS,
  SWEEP_STATE_FILE,
  WAKE_AUDIT_FILE,
  buildWakeEventId,
  buildWakeKey,
  checkSweepVersion,
  createPrReviewSweeper,
  dedupeTrackedPrs,
  formatWakeMarker,
  mergeExternalTables,
  readClaimReleaseAudit,
  readWakeAudit,
  recordRegisteredPr,
  resolveRunPr,
} from '../src/pr-review-sweep.mjs';

const T0 = Date.parse('2026-12-12T10:00:00Z');
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];

function makePrClaimRig({ head = 'sha1', initialHolder = null, clock = { t: T0 }, ttlMs } = {}) {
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
  const claims = createReviewClaims({ runner, now: () => clock.t, ...(ttlMs ? { ttlMs } : {}) });
  return { comments, claims };
}

function makeSweeperRig({ initialHolder = null, cancelRun = null, ttlMs } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-review-sweep-938-'));
  const clock = { t: T0 };
  const claimRig = makePrClaimRig({ initialHolder, clock, ttlMs });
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
    // 僵死阈值 45 分钟 > 默认占位有效期 30 分钟；此用例要覆盖「占位仍有效时按真实 holder 释放」，故放宽 TTL
    ttlMs: 3 * 60 * 60_000,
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
  rig.clock.t += 45 * 60_000;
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

test('card.answered 续跑审阅 run（subject 为空）追溯到原 PR 并唤醒作者会话、记入 reported 且不重复（#1058）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1058-card-'));
  const clock = { t: Date.parse('2026-12-15T06:00:00Z') };
  const woken = [];
  const logs = [];
  const rules = [
    { name: 'PR独立审阅·loacl-token-mcp', cwd: '/proj/ltm', when: { source: 'local', types: ['prchain.loacl-token-mcp.pr.review'] } },
    { name: 'PR独立审阅·loacl-token-mcp·pr-tier-standard', cwd: '/proj/ltm', when: { source: 'local', types: ['prchain.loacl-token-mcp.pr.review.standard'] } },
  ];
  recordRegisteredPr(root, {
    repo: 'halfmoon82/loacl-token-mcp',
    pr: 15,
    branch: 'feat/benchmark-plan-docs',
    session: '581335f5-1111-4111-8111-111111111111',
    project: '/proj/ltm',
    round: 1,
    at: clock.t - 60_000,
  });

  // 场景 A：通过真实 /v1/state 卡片形状（数字 answer_event + title/text，无 about）追溯；
  // 场景 B：通过 worker context.json（answers[].about）追溯；
  // 场景 C：卡片已结案离开 /v1/state 时由 MERGED: #<n> 兜底；场景 D：无法对应 PR 写明跳过原因。
  const cards = [
    {
      id: 410,
      answer_event: 33891,
      title: 'loacl-token-mcp PR #15 基准指标确认',
      text: '确认后继续推进审阅',
      state: 'decided',
    },
  ];
  const ctxDir = path.join(root, 'worker', 'runs', '11061-1');
  mkdirSync(ctxDir, { recursive: true });
  writeFileSync(path.join(ctxDir, 'context.json'), JSON.stringify({
    events: [{ id: 'ev-card-ans-11061', type: 'card.answered', subject: '' }],
    answers: [{ id: 409, about: 'loacl-token-mcp PR #15 待主人确认' }],
  }));

  const runs = [
    {
      id: 11061,
      rule: 'PR独立审阅·loacl-token-mcp·pr-tier-standard',
      state: 'done',
      summary: 'VERDICT: APPROVE-PENDING-CONFIRM\n需要主人确认基准指标口径',
      events: [{ id: 'ev-card-ans-11061', type: 'card.answered', subject: '' }],
    },
    {
      id: 11064,
      rule: 'PR独立审阅·loacl-token-mcp·pr-tier-standard',
      state: 'done',
      summary: 'BLOCKED: 等待补充实测日志',
      events: [{ id: 33891, type: 'card.answered', subject: '' }],
    },
    {
      id: 11067,
      rule: 'PR独立审阅·loacl-token-mcp·pr-tier-standard',
      state: 'done',
      summary: 'MERGED: #15\n验证全绿已合并',
      events: [{ id: 33899, type: 'card.answered', subject: '' }],
    },
    {
      id: 11099,
      rule: 'PR独立审阅·loacl-token-mcp·pr-tier-standard',
      state: 'done',
      summary: 'BLOCKED: 缺少上下文',
      events: [{ id: 'ev-orphan', type: 'card.answered', subject: '' }],
    },
  ];

  // resolveRunPr 可独立复用（供 #1055 timer.due 等节点复用）
  assert.equal(resolveRunPr(runs[0], { root, runs, cards }).number, 15);
  assert.equal(resolveRunPr(runs[1], { root, runs, cards }).number, 15);
  assert.equal(resolveRunPr(runs[2], { root, runs, cards }).number, 15);
  const orphan = resolveRunPr(runs[3], { root, runs, cards });
  assert.equal(orphan.number, null);
  assert.ok(orphan.reason, '对应不到 PR 时应给出明确原因');

  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: line => logs.push(line),
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => rules,
    repoOf: async () => 'halfmoon82/loacl-token-mcp',
    postEvent: async () => {},
    readRuns: async () => runs,
    readCards: async () => cards,
    wake: async (id, text) => { woken.push({ id, text }); },
  });

  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.reported, [15, 15, 15]);
  assert.equal(woken.length, 3);
  assert.equal(woken[0].id, '581335f5-1111-4111-8111-111111111111');
  assert.match(woken[0].text, /主人确认/);
  assert.equal(woken[1].id, '581335f5-1111-4111-8111-111111111111');
  assert.match(woken[1].text, /阻塞/);
  assert.equal(woken[2].id, '581335f5-1111-4111-8111-111111111111');
  assert.match(woken[2].text, /已合并/);
  assert.ok(logs.some(line => /11099/.test(line) && /跳过/.test(line)), '对应不到 PR 的 run 跳过并写明原因');

  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.reported['run-11061']?.pr, 15);
  assert.equal(state.reported['run-11064']?.pr, 15);
  assert.equal(state.reported['run-11067']?.verdict, 'merged');
  assert.equal(state.prs['halfmoon82/loacl-token-mcp#feat/benchmark-plan-docs']?.done, true);

  // 下一轮巡检不重复唤醒
  const r2 = await sweeper.sweep();
  assert.deepEqual(r2.reported, []);
  assert.equal(woken.length, 3);
  rmSync(root, { recursive: true, force: true });
});

test('needs-owner 与 blocked 结论均唤醒作者会话；唤醒失败留痕下轮重试、成功后不重复（#1058）', async () => {
  const rig = makeSweeperRig();
  await rig.sweeper.sweep();
  let shouldFail = true;
  const retryingWoken = [];
  const sweeper = createPrReviewSweeper({
    root: rig.root,
    now: () => rig.clock.t,
    log: line => rig.logs.push(line),
    readAudit: async () => [],
    lookupPr: async ({ head }) => rig.world.prs[head] ?? null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => {},
    readRuns: async () => rig.world.runs,
    wake: async (id, text) => {
      if (shouldFail) throw new Error('控制台暂不可达');
      retryingWoken.push({ id, text });
    },
  });

  rig.world.runs = [
    { id: 2001, rule: 'PR独立审阅', state: 'done', summary: 'NEED-DESIGN-CONFIRM\n界面方案未确认', events: [{ subject: 'pr-42' }] },
    { id: 2002, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: 缺少测试命令', events: [{ subject: 'pr-42' }] },
  ];

  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.reported, []);
  assert.equal(r1.errors.length, 2, '唤醒失败必须留痕，不能静默跳过');
  const stateAfterFail = JSON.parse(readFileSync(path.join(rig.root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(stateAfterFail.reported['run-2001'], undefined);
  assert.equal(stateAfterFail.reported['run-2002'], undefined);

  shouldFail = false;
  const r2 = await sweeper.sweep();
  assert.deepEqual(r2.reported, [42, 42]);
  assert.equal(retryingWoken.length, 2);
  assert.match(retryingWoken[0].text, /主人确认/);
  assert.match(retryingWoken[1].text, /阻塞/);

  // 成功后下轮不再重复唤醒
  const r3 = await sweeper.sweep();
  assert.deepEqual(r3.reported, []);
  assert.equal(retryingWoken.length, 2);
  rmSync(rig.root, { recursive: true, force: true });
});

test('作者会话不存在时回落项目活跃调度会话，优先 PR 所属 DAG 的 authorizationBasis.sessionId（#1058）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1058-fallback-'));
  const clock = { t: Date.parse('2026-12-15T06:30:00Z') };
  const dagAuthSid = '11111111-1111-4111-8111-111111111111';
  const otherSchedSid = '22222222-2222-4222-8222-222222222222';
  const goneSid = '99999999-9999-4999-8999-999999999999';

  mkdirSync(path.join(root, 'dag-runs'), { recursive: true });
  writeFileSync(path.join(root, 'dag-runs', 'dagrun-abc.json'), JSON.stringify({
    runId: 'dagrun-abc',
    project: '/p',
    updatedAt: '2026-12-15T06:20:00Z',
    publish: { authorizationBasis: { sessionId: dagAuthSid } },
    prs: [{ prUrl: 'https://github.com/o/r/pull/42', prNumber: 42, repo: 'o/r', branch: 'feat/fallback', state: 'open' }],
  }));

  recordRegisteredPr(root, { repo: 'o/r', pr: 42, branch: 'feat/fallback', session: goneSid, project: '/p', round: 1, at: clock.t - 60_000 });

  const woken = [];
  let liveSessions = [
    { id: otherSchedSid, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:29:00Z' },
    { id: dagAuthSid, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:10:00Z' },
  ];
  const runs = [{ id: 3001, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #42', events: [{ subject: 'pr-42' }] }];

  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => {},
    readRuns: async () => runs,
    listSessions: async () => liveSessions,
    wake: async (id, text) => {
      if (id === goneSid) {
        const err = new Error('调度会话不存在');
        err.status = 404;
        throw err;
      }
      woken.push({ id, text });
    },
  });

  // 场景 A：DAG authorizationBasis.sessionId 存活 → 优先唤醒它（即使另一个调度会话更新时间更新）
  await sweeper.sweep();
  assert.equal(woken.length, 1);
  assert.equal(woken[0].id, dagAuthSid, '应优先回落 PR 所属 DAG 的 authorizationBasis.sessionId');

  // 场景 B：DAG 授权会话已关闭 → 回落项目另一个活跃调度会话
  liveSessions = [
    { id: dagAuthSid, kind: 'scheduling', project: '/p', status: 'closed', updatedAt: '2026-12-15T06:10:00Z' },
    { id: otherSchedSid, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:29:00Z' },
  ];
  runs.push({ id: 3002, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: CI 故障', events: [{ subject: 'pr-42' }] });
  await sweeper.sweep();
  assert.equal(woken.length, 2);
  assert.equal(woken[1].id, otherSchedSid, 'DAG 授权会话关闭后应回落同项目活跃调度会话');
  rmSync(root, { recursive: true, force: true });
});

test('调度轮登记的 PR 作者取控制台调度会话 id，审计扫描不再生成无 repo 重复条目（#1058）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1058-author-'));
  const clock = { t: Date.parse('2026-12-15T07:00:00Z') };
  const schedSid = '581335f5-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const workerSid = 'af36a02c-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

  // 控制台真实调度会话在 console-sessions/ 有存档；worker 会话 af36a02c 无存档，仅在 console-worker-continuations 或运行态存在
  mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(root, 'console-sessions', `${schedSid}.json`), JSON.stringify({
    id: schedSid,
    kind: 'scheduling',
    project: '/p',
    endStatus: 'active',
    updatedAt: '2026-12-15T06:55:00Z',
  }));
  mkdirSync(path.join(root, 'console-worker-continuations'), { recursive: true });
  writeFileSync(path.join(root, 'console-worker-continuations', `${workerSid}.json`), JSON.stringify({
    scheduling: true,
    parentSession: schedSid,
    session: { sessionId: workerSid },
  }));

  const posted = [];
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [{
      at: '2026-12-15T06:56:00Z',
      kind: 'normal',
      decision: 'allowed',
      toolKind: 'execute',
      session: workerSid,
      project: '/p',
      command: 'gh pr create --head feat/benchmark-plan-docs --base main --title "bench"',
    }],
    lookupPr: async () => ({ number: 15, title: 'bench', headSha: 'sha15', repo: 'halfmoon82/loacl-token-mcp' }),
    readRules: async () => RULES,
    repoOf: async () => 'halfmoon82/loacl-token-mcp',
    postEvent: async event => { posted.push(event); },
    readRuns: async () => [],
    wake: async () => {},
  });

  await sweeper.sweep();
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(posted[0].detail).authorSession, schedSid, '审阅请求 authorSession 必须是控制台调度会话 ID');

  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['#feat/benchmark-plan-docs'], undefined, '不得生成无 repo 的 #branch 条目');
  assert.equal(state.prs['halfmoon82/loacl-token-mcp#feat/benchmark-plan-docs']?.session, schedSid);

  // 并发/外部合并存在无 repo 重复条目时，自动归并消除重复
  const merged = mergeExternalTables(
    { prs: { '#feat/benchmark-plan-docs': { number: 15, repo: 'halfmoon82/loacl-token-mcp', session: workerSid, branch: 'feat/benchmark-plan-docs', round: 1 } }, reported: {} },
    { prs: { 'halfmoon82/loacl-token-mcp#feat/benchmark-plan-docs': { number: 15, repo: 'halfmoon82/loacl-token-mcp', session: schedSid, branch: 'feat/benchmark-plan-docs', round: 1 } }, reported: {} },
  );
  assert.equal(merged.prs['#feat/benchmark-plan-docs'], undefined, 'mergeExternalTables 必须消除无 repo 重复条目');
  assert.equal(merged.prs['halfmoon82/loacl-token-mcp#feat/benchmark-plan-docs']?.number, 15);
  rmSync(root, { recursive: true, force: true });
});

test('版本自检：与当前发行版不一致时输出可见告警，CLI --json 与日志均报出（#1058）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1058-ver-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const oldDir = path.join(root, 'releases', 'v1.9.8');
  const newDir = path.join(root, 'releases', 'v2.2.0');
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });
  writeFileSync(path.join(oldDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '1.9.8' }));
  writeFileSync(path.join(newDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.2.0' }));

  const mismatch = checkSweepVersion({ scriptDir: oldDir, root });
  assert.equal(mismatch.mismatch, true);
  assert.equal(mismatch.scriptVersion, '1.9.8');
  assert.equal(mismatch.currentVersion, '2.2.0');
  assert.match(mismatch.warning, /1\.9\.8.*2\.2\.0/);

  const aligned = checkSweepVersion({ scriptDir: newDir, root });
  assert.equal(aligned.mismatch, false);
  assert.equal(aligned.warning, null);

  // CLI 端到端验证：当当前发行版（AUTOLOOP_EXPECTED_VERSION 或 releases）高于当前脚本时，--json 与 stderr 日志均可见告警
  const hub = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(req.url === '/api/scheduling-sessions' ? [] : { runs: [], cards: [] }));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: `http://127.0.0.1:${hub.address().port}`,
    owner: 'owner-k',
    source: { name: 'local', key: 'src-k' },
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
  // 在 releases 中放一个更高版本号触发自检不一致
  const newerDir = path.join(root, 'releases', 'v9.9.9');
  mkdirSync(newerDir, { recursive: true });
  writeFileSync(path.join(newerDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '9.9.9' }));

  const cli = await execFileAsync(process.execPath, [
    path.resolve('scripts/pr-review-sweep.mjs'),
    '--console', `http://127.0.0.1:${hub.address().port}`,
    '--json',
  ], {
    encoding: 'utf8',
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root },
    timeout: 15000,
  });
  const json = JSON.parse(cli.stdout);
  assert.equal(json.versionCheck?.mismatch, true);
  assert.equal(json.versionCheck?.currentVersion, '9.9.9');
  assert.match(json.versionCheck?.warning || '', /9\.9\.9/);
  assert.match(cli.stderr, /版本不一致/);
});

test('CHANGES 结论回传作者会话与返工事件附带 findings 摘要（#778）', async () => {
  const rig = makeSweeperRig();
  await rig.sweeper.sweep();
  rig.world.runs = [{
    id: 5001,
    rule: 'PR独立审阅',
    state: 'done',
    summary: 'VERDICT: CHANGES\n1. P1 src/auth.mjs:42 未校验空令牌\n2. P2 src/auth.mjs:88 缺少单测',
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await rig.sweeper.sweep();
  assert.equal(rig.woken.length, 1);
  assert.match(rig.woken[0].text, /P1 src\/auth\.mjs:42 未校验空令牌/);
  const reworkEv = rig.posted.find(e => e.type === 'chain.pr.rework');
  assert.ok(reworkEv);
  assert.match(JSON.parse(reworkEv.detail).findingsSummary || '', /P1 src\/auth\.mjs:42/);
  rmSync(rig.root, { recursive: true, force: true });
});

test('dedupeTrackedPrs 批量去重复用单次会话/续接索引，保留控制台调度会话而非 worker 会话（#1058）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1058-dedupe-'));
  const schedSid = '581335f5-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const workerSid = 'af36a02c-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(root, 'console-sessions', `${schedSid}.json`), JSON.stringify({
    id: schedSid, kind: 'scheduling', project: '/p', endStatus: 'active', updatedAt: '2026-12-15T06:55:00Z',
  }));
  const contDir = path.join(root, 'console-worker-continuations');
  mkdirSync(contDir, { recursive: true });
  for (let i = 0; i < 60; i += 1) {
    writeFileSync(path.join(contDir, `req-${i}.json`), JSON.stringify({
      scheduling: true, parentSession: schedSid, session: { sessionId: `worker-noise-${i}` },
    }));
  }
  writeFileSync(path.join(contDir, 'req-target.json'), JSON.stringify({
    scheduling: true, parentSession: schedSid, session: { sessionId: workerSid },
  }));

  const prs = {};
  for (let i = 1; i <= 15; i += 1) {
    prs[`o/r#feat/b-${i}`] = { number: i, repo: 'o/r', branch: `feat/b-${i}`, session: workerSid, round: 1 };
    prs[`#feat/b-${i}`] = { number: i, repo: null, branch: `feat/b-${i}`, session: schedSid, round: 2 };
  }
  dedupeTrackedPrs(prs, { root });
  for (let i = 1; i <= 15; i += 1) {
    assert.equal(prs[`#feat/b-${i}`], undefined);
    assert.equal(prs[`o/r#feat/b-${i}`]?.session, schedSid);
    assert.equal(prs[`o/r#feat/b-${i}`]?.round, 2);
  }
  rmSync(root, { recursive: true, force: true });
});

test('超限复审：round=3 CHANGES 后 head 前进发起一次超限复审，同 head 不重复；超限复审仍 CHANGES 交调度并停止自动循环（#1055）', async () => {
  const rig = makeSweeperRig();
  await rig.sweeper.sweep(); // round 1, reviewHead = sha1
  // 推进到第 3 轮 CHANGES
  rig.world.runs = [{ id: 101, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES\n1. P1 fix1', events: [{ type: 'chain.pr.review', subject: 'pr-42' }] }];
  await rig.sweeper.sweep();
  rig.world.prs['feat/938'].headSha = 'sha2';
  rig.world.runs.push({ id: 102, rule: 'PR返工', state: 'done', summary: 'REWORK-DONE: 1', events: [{ type: 'chain.pr.rework', subject: 'pr-42' }] });
  await rig.sweeper.sweep();
  rig.world.runs.push({ id: 103, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES\n1. P1 fix2', events: [{ type: 'chain.pr.review', subject: 'pr-42' }] });
  await rig.sweeper.sweep();
  rig.world.prs['feat/938'].headSha = 'sha3';
  rig.world.runs.push({ id: 104, rule: 'PR返工', state: 'done', summary: 'REWORK-DONE: 1', events: [{ type: 'chain.pr.rework', subject: 'pr-42' }] });
  await rig.sweeper.sweep();
  rig.world.runs.push({ id: 105, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES\n1. P1 fix3', events: [{ type: 'chain.pr.review', subject: 'pr-42' }] });
  const beforeOver = rig.posted.length;
  await rig.sweeper.sweep();
  assert.equal(rig.posted.length, beforeOver, '满 3 轮 CHANGES 不自动派返工');

  // 作者推送新提交 sha4 → 发起一次超限复审
  rig.world.prs['feat/938'].headSha = 'sha4';
  rig.clock.t += 20 * 60_000;
  const rOver = await rig.sweeper.sweep();
  assert.deepEqual(rOver.healed, [42]);
  const overEv = rig.posted.at(-1);
  assert.equal(overEv.type, 'chain.pr.review');
  assert.match(overEv.summary, /超限复审/);
  const overDetail = JSON.parse(overEv.detail);
  assert.equal(overDetail.headSha, 'sha4');
  assert.equal(overDetail.overLimit, true);
  assert.equal(overDetail.round, 4);

  // 同 head 再跑不重复派审
  rig.clock.t += 20 * 60_000;
  const countAfterOver = rig.posted.length;
  const rDup = await rig.sweeper.sweep();
  assert.deepEqual(rDup.healed, []);
  assert.equal(rig.posted.length, countAfterOver, '同一 head 不重复发起超限复审');

  // 超限复审仍 CHANGES → 唤醒调度会话并停止自动循环，后续 head 再前进也不再派审
  const wokenBefore = rig.woken.length;
  rig.world.runs.push({ id: 106, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES\n1. P1 仍未修清', events: [{ type: 'chain.pr.review', subject: 'pr-42' }] });
  await rig.sweeper.sweep();
  assert.equal(rig.posted.length, countAfterOver, '超限复审 CHANGES 不再自动派返工');
  assert.equal(rig.woken.length, wokenBefore + 1);
  assert.match(rig.woken.at(-1).text, /超限复审.*停止自动循环|已停止自动循环/);
  assert.match(rig.woken.at(-1).text, /P1 仍未修清/);

  rig.world.prs['feat/938'].headSha = 'sha5';
  rig.clock.t += 20 * 60_000;
  const rStopped = await rig.sweeper.sweep();
  assert.deepEqual(rStopped.healed, []);
  assert.equal(rig.posted.length, countAfterOver, '停止自动循环后不再自动派审');
  rmSync(rig.root, { recursive: true, force: true });
});

test('timer.due 返工轮 REWORK-DONE: 1 关联到 PR 并触发超限复审；REWORK-DONE: 0 不重复派审且仅通知一次调度会话（#1055）', async () => {
  const rig = makeSweeperRig();
  await rig.sweeper.sweep();
  const statePath = path.join(rig.root, SWEEP_STATE_FILE);
  const st = JSON.parse(readFileSync(statePath, 'utf8'));
  const key = Object.keys(st.prs)[0];
  st.prs[key].round = 3;
  st.prs[key].reviewHead = 'sha3';
  st.prs[key].lastReviewedHead = 'sha3';
  writeFileSync(statePath, JSON.stringify(st));

  // timer.due 返工轮（subject 为空），通过 worker/runs/<runId>-1/context.json 里的 timers 关联 PR #42
  const runDir1 = path.join(rig.root, 'worker', 'runs', '301-1');
  mkdirSync(runDir1, { recursive: true });
  writeFileSync(path.join(runDir1, 'context.json'), JSON.stringify({
    events: [{ id: 'timer:301', type: 'timer.due', subject: '' }],
    timers: [{ key: 'pr-42-rework-check', about: '复查 PR 42 返工状态' }],
  }));
  rig.world.prs['feat/938'].headSha = '3b67fc13';
  rig.world.runs = [{
    id: 301,
    rule: 'PR返工',
    state: 'done',
    summary: 'REWORK-DONE: 1\n修复测试边界并推送 3b67fc13',
    events: [{ id: 'timer:301', type: 'timer.due', subject: '' }],
  }];
  const r1 = await rig.sweeper.sweep();
  assert.deepEqual(r1.reworked, [42]);
  const ev = rig.posted.at(-1);
  assert.equal(ev.type, 'chain.pr.review');
  const detail = JSON.parse(ev.detail);
  assert.equal(detail.headSha, '3b67fc13', '必须使用真实 head，不用 rework-<runId> 占位');
  assert.equal(detail.overLimit, true);

  // 后续 timer.due 空查 REWORK-DONE: 0（head 未前进）不触发复审，仅一次通知调度会话
  const countAfter = rig.posted.length;
  for (const runId of [302, 303]) {
    const dir = path.join(rig.root, 'worker', 'runs', `${runId}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'context.json'), JSON.stringify({
      events: [{ id: `timer:${runId}`, type: 'timer.due', subject: '' }],
      timers: [{ key: 'pr-42-rework-check', about: '复查 PR #42' }],
    }));
    rig.world.runs.push({
      id: runId,
      rule: 'PR返工',
      state: 'done',
      summary: 'REWORK-DONE: 0\n等待复审，无新改动',
      events: [{ id: `timer:${runId}`, type: 'timer.due', subject: '' }],
    });
  }
  const wokenBefore = rig.woken.length;
  await rig.sweeper.sweep();
  assert.equal(rig.posted.length, countAfter, 'REWORK-DONE: 0 且 head 未变不得派审');
  assert.equal(rig.woken.length, wokenBefore + 1, '同 head 多次 REWORK-DONE: 0 最多通知调度会话一次');
  assert.match(rig.woken.at(-1).text, /REWORK-DONE: 0|未产生新改动/);
  rmSync(rig.root, { recursive: true, force: true });
});

test('查 head 失败时 reviewHead 保持待补且不派审，下一轮取到真实 head 后正常比较触发复审（#1055）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1055-head-pending-'));
  const clock = { t: T0 };
  const posted = [];
  const woken = [];
  let lookupFails = false;
  let currentHead = 'sha1';
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [{
      at: '2026-12-12T09:55:00Z',
      kind: 'normal',
      decision: 'allowed',
      toolKind: 'execute',
      session: 'sess-author',
      project: '/p',
      command: 'gh pr create --head feat/1055 --base main --title "fix 1055"',
    }],
    lookupPr: async () => {
      if (lookupFails) throw new Error('gh api timeout');
      return { number: 42, title: 'fix 1055', headSha: currentHead, repo: 'o/r' };
    },
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async ev => { posted.push(ev); },
    readRuns: async () => runs,
    wake: async (id, text) => { woken.push({ id, text }); },
  });
  const runs = [];
  await sweeper.sweep(); // 登记 reviewHead = sha1
  assert.equal(posted.length, 1);

  // 返工完成时查 head 失败 → 不派审、不置空 reviewHead、保留待补标记、记录错误
  lookupFails = true;
  currentHead = 'sha2';
  runs.push(
    { id: 401, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES', events: [{ type: 'chain.pr.review', subject: 'pr-42' }] },
    { id: 402, rule: 'PR返工', state: 'done', summary: 'REWORK-DONE: 1', events: [{ type: 'chain.pr.rework', subject: 'pr-42' }] },
  );
  const rFail = await sweeper.sweep();
  assert.ok(rFail.errors.some(e => /gh api timeout|head/.test(e)), '查 head 失败必须记入错误');
  assert.equal(posted.filter(e => e.type === 'chain.pr.review').length, 1, '查不到真实 head 不得派审');
  const stFail = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const itemFail = Object.values(stFail.prs)[0];
  assert.equal(itemFail.reviewHead, 'sha1', '查 head 失败不得清空原 reviewHead');
  assert.equal(itemFail.reviewHeadPending, true, '必须保留 reviewHeadPending 待补标记');
  assert.equal(stFail.reported['run-402'], undefined, '未派审的返工 run 不记 reported，下轮重试');

  // 下一轮查 head 恢复并返回 sha2 → 清除待补标记并用真实 head sha2 发起复审
  lookupFails = false;
  const rOk = await sweeper.sweep();
  assert.deepEqual(rOk.reworked, [42]);
  const reviews = posted.filter(e => e.type === 'chain.pr.review');
  assert.equal(reviews.length, 2);
  assert.equal(JSON.parse(reviews.at(-1).detail).headSha, 'sha2');
  assert.doesNotMatch(reviews.at(-1).id, /rework-/);
  const stOk = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const itemOk = Object.values(stOk.prs)[0];
  assert.equal(itemOk.reviewHead, 'sha2');
  assert.equal(itemOk.reviewHeadPending, undefined);
  rmSync(root, { recursive: true, force: true });
});

test('作者会话不存在且项目无活跃调度会话时，走原 run 级 scheduling.message 唤醒并保留原因（#1055）', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1055-run-wake-'));
  const clock = { t: T0 };
  const posted = [];
  recordRegisteredPr(root, { repo: 'o/r', pr: 42, branch: 'feat/no-sched', session: 'gone-session-id', project: '/p', round: 1, at: clock.t - 60_000 });
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async ev => { posted.push(ev); },
    readRuns: async () => [{ id: 501, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #42', events: [{ subject: 'pr-42' }] }],
    listSessions: async () => [], // 无任何活跃调度会话
    wake: async () => { const err = new Error('调度会话不存在'); err.status = 404; throw err; },
  });
  const res = await sweeper.sweep();
  assert.deepEqual(res.reported, [42]);
  const wakeEv = posted.find(e => e.type === 'scheduling.message');
  assert.ok(wakeEv, '无活跃调度会话时必须回落为 run 级 scheduling.message 唤醒');
  const detail = JSON.parse(wakeEv.detail);
  assert.equal(detail.project, '/p');
  assert.match(detail.fallbackReason || '', /不存在|无活跃调度会话/);
  assert.match(detail.text || '', /MERGED: #42/);
  rmSync(root, { recursive: true, force: true });
});

test('审阅僵死判定（#823）：接单超 20 分钟但仍有输出增长不被取消；无心跳超阈值或进程不存在才取消，重试上限与升级文案不回归', async () => {
  const cancelled = [];
  const rig = makeSweeperRig({
    initialHolder: 'hub-pr-review-8400-1',
    cancelRun: async id => { cancelled.push(id); },
  });
  await rig.sweeper.sweep();

  // 场景 A：接单 25 分钟（超旧 20 分钟阈值），默认 45 分钟阈值下不取消
  rig.clock.t += 25 * 60_000;
  rig.world.runs = [{
    id: 8400,
    rule: 'PR独立审阅',
    state: 'claimed',
    createdAt: new Date(rig.clock.t - 25 * 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await rig.sweeper.sweep();
  assert.deepEqual(cancelled, [], '默认阈值放宽后，接单 25 分钟的审阅 run 不得被取消');

  // 场景 B：即使超过 45 分钟（或自定义 20 分钟阈值），但 worker 输出仍在增长 → 不得取消
  const runDir = path.join(rig.root, 'worker', 'runs', '8400-1');
  mkdirSync(runDir, { recursive: true });
  const stdoutLog = path.join(runDir, 'stdout-1.log');
  writeFileSync(stdoutLog, 'running npm test...\n');
  rig.clock.t += 25 * 60_000; // 接单已达 50 分钟
  await rig.sweeper.sweep(); // 首次观测输出增长（0 -> 20 bytes）
  assert.deepEqual(cancelled, [], '输出仍在增长时即使超阈值也不得取消');

  rig.clock.t += 10 * 60_000; // 接单 60 分钟，又写入新输出
  writeFileSync(stdoutLog, 'running npm test...\nrunning npm run test:browser...\n');
  await rig.sweeper.sweep();
  assert.deepEqual(cancelled, [], '持续有输出增长不得取消');

  // 场景 C：停止输出且静默超过静默窗口（15 分钟）→ 判定僵死并取消
  rig.clock.t += 20 * 60_000;
  await rig.sweeper.sweep();
  assert.deepEqual(cancelled, [8400], '无心跳且无输出增长超阈值才取消');

  // 场景 D：接单超阈值且 worker PID 已不存在 → 即使刚写过输出也立即判定僵死取消
  const deadCancelled = [];
  const deadRoot = mkdtempSync(path.join(tmpdir(), 'pr-sweep-823-deadpid-'));
  const deadClock = { t: T0 };
  const deadSweeper = createPrReviewSweeper({
    root: deadRoot,
    now: () => deadClock.t,
    log: () => {},
    readAudit: async () => rig.world.audit,
    lookupPr: async () => ({ number: 42, title: 'fix 823', headSha: 'sha1', repo: 'o/r' }),
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => {},
    readRuns: async () => deadRuns,
    wake: async () => {},
    cancelRun: async id => { deadCancelled.push(id); },
    releaseClaim: async () => {},
    isProcessAlive: pid => pid !== 999999,
  });
  const deadRuns = [];
  await deadSweeper.sweep();
  deadClock.t += 50 * 60_000;
  deadRuns.push({
    id: 8500,
    rule: 'PR独立审阅',
    state: 'claimed',
    pid: 999999,
    heartbeatAt: new Date(deadClock.t - 60_000).toISOString(),
    createdAt: new Date(deadClock.t - 50 * 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  });
  await deadSweeper.sweep();
  assert.deepEqual(deadCancelled, [8500], '进程已不存在且超阈值时必须取消');

  // 场景 E：环境变量 PR_REVIEW_STUCK_MS 覆盖仍然生效（接单超 20 分钟但有心跳不取消，无心跳才取消）
  const prevEnv = process.env.PR_REVIEW_STUCK_MS;
  process.env.PR_REVIEW_STUCK_MS = String(20 * 60_000);
  try {
    const envCancelled = [];
    const envRoot = mkdtempSync(path.join(tmpdir(), 'pr-sweep-823-env-'));
    const envClock = { t: T0 };
    const envRuns = [];
    const envSweeper = createPrReviewSweeper({
      root: envRoot,
      now: () => envClock.t,
      log: () => {},
      readAudit: async () => rig.world.audit,
      lookupPr: async () => ({ number: 42, title: 'fix env', headSha: 'sha1', repo: 'o/r' }),
      readRules: async () => RULES,
      repoOf: async () => 'o/r',
      postEvent: async () => {},
      readRuns: async () => envRuns,
      wake: async () => {},
      cancelRun: async id => { envCancelled.push(id); },
      releaseClaim: async () => {},
    });
    await envSweeper.sweep();
    envClock.t += 25 * 60_000;
    envRuns.push({
      id: 8600,
      rule: 'PR独立审阅',
      state: 'claimed',
      heartbeatAt: new Date(envClock.t - 2 * 60_000).toISOString(),
      createdAt: new Date(envClock.t - 25 * 60_000).toISOString(),
      events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
    });
    await envSweeper.sweep();
    assert.deepEqual(envCancelled, [], 'PR_REVIEW_STUCK_MS=20min 时有近期心跳不取消');

    envClock.t += 20 * 60_000; // 心跳已停 22 分钟
    await envSweeper.sweep();
    assert.deepEqual(envCancelled, [8600], 'PR_REVIEW_STUCK_MS=20min 且无心跳超静默窗后取消');
    rmSync(envRoot, { recursive: true, force: true });
  } finally {
    if (prevEnv === undefined) delete process.env.PR_REVIEW_STUCK_MS;
    else process.env.PR_REVIEW_STUCK_MS = prevEnv;
  }

  rmSync(deadRoot, { recursive: true, force: true });
  rmSync(rig.root, { recursive: true, force: true });
});

test('唤醒审计与解耦重试：首次会话唤醒失败落去敏审计，即使 item.done=true 下轮仍自动重试直至 deliveredAt，同结论不同 run 不重复唤醒，且超 12 次封顶（#1088）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { t: T0 };
  const woken = [];
  const comments = [];
  let shouldFail = true;
  let runs = [];

  recordRegisteredPr(root, {
    repo: 'halfmoon82/multiagent-autoloop',
    pr: 42,
    branch: 'feat/1088',
    session: 'sess-author',
    project: '/Users/alice/secret-proj',
    round: 1,
    at: clock.t - 60_000,
  });

  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => [{ name: 'PR独立审阅', cwd: '/Users/alice/secret-proj', when: { source: 'local', types: ['chain.pr.review'] } }],
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    postEvent: async () => ({ routed: ['r1'] }),
    readRuns: async () => runs,
    wake: async (id, text) => {
      if (shouldFail) {
        throw new Error('POST /Users/alice/secret-proj failed with Bearer secret_token_1234567890abcdef and ghp_1234567890abcdef1234');
      }
      woken.push({ id, text });
    },
    commentPr: async ({ repo, pr, body }) => {
      comments.push({ repo, pr, body });
      return { ok: true };
    },
  });

  const expectedKey = buildWakeKey('halfmoon82/multiagent-autoloop', 42, 'merged');
  assert.equal(expectedKey, 'halfmoon82/nomoto#42:merged');

  // Sweep 1：MERGED 审阅 run 回传，首次唤醒失败 → item.done=true 但 pendingWake 未 deliveredAt，pr-review-wakes.jsonl 留去敏失败记录
  runs = [{ id: 9001, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #42', events: [{ subject: 'pr-42' }] }];
  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.reported, []);
  assert.equal(r1.errors.length, 1);
  assert.equal(woken.length, 0);
  assert.equal(comments.length, 0);

  const st1 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item1 = Object.values(st1.prs)[0];
  assert.equal(item1.done, true, 'PR 已合并应置 item.done=true 停止返工/僵死自愈');
  assert.equal(item1.pendingWake?.wakeKey, expectedKey);
  assert.equal(item1.pendingWake?.deliveredAt, null);
  assert.equal(item1.pendingWake?.attempts, 1);

  const audits1 = readWakeAudit(root);
  assert.equal(audits1.length, 1);
  for (const field of ['at', 'repo', 'pr', 'runId', 'verdict', 'wakeKey', 'targetSession', 'channel', 'ok', 'fallbackSource', 'reason', 'markerOk', 'markerError']) {
    assert.ok(field in audits1[0], `pr-review-wakes.jsonl 必须包含字段 ${field}`);
  }
  assert.equal(audits1[0].ok, false);
  assert.equal(audits1[0].wakeKey, expectedKey);
  assert.equal(audits1[0].verdict, 'merged');
  assert.equal(audits1[0].runId, '9001');
  assert.equal(audits1[0].targetSession, 'sess-author');
  assert.equal(audits1[0].channel, 'session');
  assert.equal(audits1[0].markerOk, null);
  assert.equal(audits1[0].markerError, null);
  const rawAudit1 = readFileSync(path.join(root, WAKE_AUDIT_FILE), 'utf8');
  assert.doesNotMatch(rawAudit1, /\/Users\/alice\/secret-proj/, '审计日志不得包含本地绝对路径');
  assert.doesNotMatch(rawAudit1, /secret_token_1234567890abcdef|ghp_1234567890abcdef1234/, '审计日志不得包含令牌或凭据');

  // Sweep 2：即使 item.done=true 且原 run 已滚出 /v1/state，仍自动重试直至 deliveredAt，并附去重尾注与 PR 机器评论
  shouldFail = false;
  runs = [];
  clock.t += 5 * 60_000;
  const r2 = await sweeper.sweep();
  assert.deepEqual(r2.reported, [42]);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].id, 'sess-author');
  assert.match(woken[0].text, /【PR 审阅结论】/);
  assert.match(woken[0].text, new RegExp(expectedKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.equal(comments.length, 1);
  assert.equal(comments[0].body, formatWakeMarker({ pr: 42, verdict: 'merged', at: new Date(clock.t).toISOString() }));
  assert.doesNotMatch(comments[0].body, /\/Users\/alice/);

  const st2 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item2 = Object.values(st2.prs)[0];
  assert.equal(item2.pendingWake?.deliveredAt, clock.t);
  assert.equal(item2.pendingWake?.markerAt, clock.t);

  const audits2 = readWakeAudit(root);
  assert.equal(audits2.length, 2);
  assert.equal(audits2[1].ok, true);
  assert.equal(audits2[1].markerOk, true);
  assert.equal(audits2[1].markerError, null);

  // Sweep 3：同结论不同 run 到来 → 按 wakeKey 幂等去重，不再重复唤醒也不再追加评论
  runs = [{ id: 9002, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #42', events: [{ subject: 'pr-42' }] }];
  clock.t += 5 * 60_000;
  const r3 = await sweeper.sweep();
  assert.deepEqual(r3.reported, []);
  assert.equal(woken.length, 1, '同结论不同 run 绝不重复唤醒');
  assert.equal(comments.length, 1, '已写入 PR 机器评论不再重复追加');

  // 重试封顶验证：最多 12 次尝试后停止重试
  const capRoot = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-cap-'));
  t.after(() => rmSync(capRoot, { recursive: true, force: true }));
  recordRegisteredPr(capRoot, { repo: 'o/r', pr: 77, branch: 'feat/cap', session: 'sess-cap', project: '/p', round: 1, at: clock.t });
  let attempts = 0;
  const capSweeper = createPrReviewSweeper({
    root: capRoot,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => ({ routed: ['r1'] }),
    readRuns: async () => [{ id: 9500, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #77', events: [{ subject: 'pr-77' }] }],
    wake: async () => { attempts += 1; throw new Error('session timeout'); },
  });
  for (let i = 0; i < MAX_PENDING_WAKE_ATTEMPTS + 3; i += 1) {
    clock.t += 5 * 60_000;
    await capSweeper.sweep();
  }
  assert.equal(attempts, MAX_PENDING_WAKE_ATTEMPTS, 'pendingWake 重试次数必须封顶在 12 次');
  assert.equal(readWakeAudit(capRoot).length, MAX_PENDING_WAKE_ATTEMPTS);
});

test('Hub 回落事件返回 routed:[] 时不判成功并留痕重试，稳定事件 ID 且 routed 非空后置 deliveredAt（#1088）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-routed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { t: T0 };
  const posted = [];
  let hubResponse = { ok: true, routed: [] };

  recordRegisteredPr(root, { repo: 'o/r', pr: 55, branch: 'feat/routed', session: 'gone-sid', project: '/p', round: 1, at: clock.t - 60_000 });
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async ev => { posted.push(ev); return hubResponse; },
    readRuns: async () => [{ id: 6001, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #55', events: [{ subject: 'pr-55' }] }],
    listSessions: async () => [],
    wake: async () => { const err = new Error('调度会话不存在'); err.status = 404; throw err; },
  });

  // Sweep 1：Hub 返回 routed: [] → 判失败，不置 deliveredAt，写审计留痕
  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.reported, []);
  assert.equal(r1.errors.length, 1);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].id, buildWakeEventId('o/r', 55, 'merged'));
  assert.equal(posted[0].id, 'console:pr-review-wake:o_r:55:merged');

  const st1 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item1 = Object.values(st1.prs)[0];
  assert.equal(item1.pendingWake?.deliveredAt, null);
  assert.equal(item1.pendingWake?.attempts, 1);
  const audits1 = readWakeAudit(root);
  assert.equal(audits1.length, 1);
  assert.equal(audits1[0].channel, 'hub-event');
  assert.equal(audits1[0].ok, false);
  assert.equal(audits1[0].fallbackSource, 'run-level-scheduling-event');
  assert.match(audits1[0].reason || '', /routed/);

  // Sweep 2：Hub 返回 routed: ['sched-rule'] → 判成功，置 deliveredAt
  hubResponse = { ok: true, routed: ['sched-rule'] };
  clock.t += 5 * 60_000;
  const r2 = await sweeper.sweep();
  assert.deepEqual(r2.reported, [55]);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].id, 'console:pr-review-wake:o_r:55:merged');

  const st2 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item2 = Object.values(st2.prs)[0];
  assert.equal(item2.pendingWake?.deliveredAt, clock.t);
  const audits2 = readWakeAudit(root);
  assert.equal(audits2.length, 2);
  assert.equal(audits2[1].ok, true);
  assert.equal(audits2[1].channel, 'hub-event');

  // Sweep 3：已 deliveredAt 不再重复发事件
  clock.t += 5 * 60_000;
  const r3 = await sweeper.sweep();
  assert.deepEqual(r3.reported, []);
  assert.equal(posted.length, 2);
});

test('PR 从 open 列表消失时单查真实状态：MERGED 补建 pendingWake 唤醒一次，未合并 CLOSED 静默收口（#1088）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-disappear-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { t: T0 };
  const woken = [];
  const stateQueries = [];
  const prStates = {
    61: { state: 'MERGED', merged: true, mergedAt: '2026-12-12T09:59:00Z' },
    62: { state: 'CLOSED', merged: false, mergedAt: null },
  };
  let runs = [];

  recordRegisteredPr(root, { repo: 'o/r', pr: 61, branch: 'feat/merged-early', session: 'sess-61', project: '/p', round: 1, at: clock.t - 60_000 });
  recordRegisteredPr(root, { repo: 'o/r', pr: 62, branch: 'feat/closed-unmerged', session: 'sess-62', project: '/p', round: 1, at: clock.t - 60_000 });

  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null, // 两个 PR 均已从 open 列表消失
    lookupPrState: async ({ repo, pr }) => {
      stateQueries.push({ repo, pr });
      return prStates[pr] || null;
    },
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => ({ routed: ['r1'] }),
    readRuns: async () => runs,
    wake: async (id, text) => { woken.push({ id, text }); },
  });

  // Sweep 1：#61 查到 MERGED → 补建 pendingWake 并立即唤醒；#62 查到 CLOSED → 静默标 done 不唤醒
  const r1 = await sweeper.sweep();
  assert.deepEqual(stateQueries.map(q => q.pr).sort(), [61, 62], '消失的 PR 各单查一次真实状态');
  assert.deepEqual(r1.reported, [61]);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].id, 'sess-61');
  assert.match(woken[0].text, /PR #61/);
  assert.match(woken[0].text, /MERGED: #61/);

  const st1 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(st1.prs['o/r#feat/merged-early']?.done, true);
  assert.equal(st1.prs['o/r#feat/merged-early']?.pendingWake?.deliveredAt, clock.t);
  assert.equal(st1.prs['o/r#feat/closed-unmerged']?.done, true);
  assert.equal(st1.prs['o/r#feat/closed-unmerged']?.pendingWake, undefined);

  // Sweep 2：迟到的 MERGED 审阅 run 回来，也不重复唤醒，也不再查询 PR 状态
  runs = [{ id: 7061, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #61', events: [{ subject: 'pr-61' }] }];
  clock.t += 5 * 60_000;
  const r2 = await sweeper.sweep();
  assert.deepEqual(r2.reported, []);
  assert.equal(woken.length, 1, '补救唤醒后迟到的 MERGED run 不得重复唤醒');
  assert.equal(stateQueries.length, 2, '已标 done 后不再重复查 PR 状态');
});

test('PR 机器评论失败只记 markerError，下轮只补标记或封顶放弃，作者会话仅收到 1 次唤醒（#1088）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-marker-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const clock = { t: T0 };
  const woken = [];
  let commentAttempts = 0;
  let commentShouldFail = true;

  recordRegisteredPr(root, { repo: 'o/r', pr: 88, branch: 'feat/marker', session: 'sess-88', project: '/p', round: 1, at: clock.t - 60_000 });
  const sweeper = createPrReviewSweeper({
    root,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => ({ routed: ['r1'] }),
    readRuns: async () => [{ id: 8088, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #88', events: [{ subject: 'pr-88' }] }],
    wake: async (id, text) => { woken.push({ id, text }); },
    commentPr: async ({ body }) => {
      commentAttempts += 1;
      if (commentShouldFail) throw new Error('gh comment 403 at /Users/bob/repo with ghp_9999999999abcdef');
      return { ok: true, body };
    },
  });

  // Sweep 1：会话唤醒成功，PR 评论失败 → deliveredAt 已置位，仅记 markerError
  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.reported, [88]);
  assert.equal(woken.length, 1);
  assert.equal(commentAttempts, 1);

  const st1 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item1 = st1.prs['o/r#feat/marker'];
  assert.equal(item1.pendingWake?.deliveredAt, clock.t);
  assert.equal(item1.pendingWake?.markerPending, true);
  assert.ok(item1.pendingWake?.markerError);
  assert.doesNotMatch(item1.pendingWake.markerError, /\/Users\/bob|ghp_9999999999abcdef/);

  const audits1 = readWakeAudit(root);
  assert.equal(audits1.length, 1);
  assert.equal(audits1[0].ok, true);
  assert.equal(audits1[0].markerOk, false);
  assert.ok(audits1[0].markerError);
  assert.doesNotMatch(audits1[0].markerError, /\/Users\/bob|ghp_9999999999abcdef/);

  // Sweep 2：评论仍失败 → 只补评论，绝不再唤醒作者会话
  clock.t += 5 * 60_000;
  await sweeper.sweep();
  assert.equal(woken.length, 1, '评论重试期间绝不重复唤醒作者会话');
  assert.equal(commentAttempts, 2);

  // Sweep 3：评论恢复成功 → 补标完成，作者会话全程仅 1 次唤醒
  commentShouldFail = false;
  clock.t += 5 * 60_000;
  await sweeper.sweep();
  assert.equal(woken.length, 1);
  assert.equal(commentAttempts, 3);
  const st3 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(st3.prs['o/r#feat/marker']?.pendingWake?.markerPending, false);
  assert.equal(st3.prs['o/r#feat/marker']?.pendingWake?.markerAt, clock.t);

  // Sweep 4：评论已成功，不再发评论也不再唤醒
  clock.t += 5 * 60_000;
  await sweeper.sweep();
  assert.equal(woken.length, 1);
  assert.equal(commentAttempts, 3);

  // 评论持续失败时封顶放弃（最多尝试 3 次），作者会话全程仅收到 1 次唤醒
  const capRoot = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1088-marker-cap-'));
  t.after(() => rmSync(capRoot, { recursive: true, force: true }));
  const capWoken = [];
  let capComments = 0;
  recordRegisteredPr(capRoot, { repo: 'o/r', pr: 89, branch: 'feat/marker-cap', session: 'sess-89', project: '/p', round: 1, at: clock.t - 60_000 });
  const capSweeper = createPrReviewSweeper({
    root: capRoot,
    now: () => clock.t,
    log: () => {},
    readAudit: async () => [],
    lookupPr: async () => null,
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async () => ({ routed: ['r1'] }),
    readRuns: async () => [{ id: 8089, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #89', events: [{ subject: 'pr-89' }] }],
    wake: async (id, text) => { capWoken.push({ id, text }); },
    commentPr: async () => { capComments += 1; throw new Error('gh comment 500'); },
  });
  for (let i = 0; i < 6; i += 1) {
    clock.t += 5 * 60_000;
    await capSweeper.sweep();
  }
  assert.equal(capWoken.length, 1, '评论持续失败封顶期间作者会话绝不重复唤醒');
  assert.equal(capComments, 3, 'PR 评论补标失败达上限后停止重试');
  const capState = JSON.parse(readFileSync(path.join(capRoot, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(capState.prs['o/r#feat/marker-cap']?.pendingWake?.markerPending, false);
});

test('Hub 回落事件 ID：终态结论稳定，非终态结论（返工/僵死）按 run 区分以免被 Hub 去重吞掉后续轮次（#1088）', () => {
  assert.equal(buildWakeEventId('o/r', 7, 'merged', 'run-a'), 'console:pr-review-wake:o_r:7:merged');
  assert.equal(buildWakeEventId('o/r', 7, 'merged', 'run-b'), 'console:pr-review-wake:o_r:7:merged');
  assert.equal(buildWakeEventId('o/r', 7, 'changes', 'run-a'), 'console:pr-review-wake:o_r:7:changes:run-a');
  assert.notEqual(buildWakeEventId('o/r', 7, 'stuck', 'run-a'), buildWakeEventId('o/r', 7, 'stuck', 'run-b'));
});
