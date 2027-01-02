import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import http from 'node:http';

const execFileAsync = promisify(execFile);
import { claimMarker, createReviewClaims, parseClaims } from '../src/review-claim.mjs';
import { withStateLockAsync } from '../src/detour.mjs';
import { createHubSnapshot } from '../src/hub-snapshot.mjs';
import {
  CLAIM_RELEASE_AUDIT_FILE,
  HANDOFF_METRICS_FILE,
  SWEEP_LOCK_BUSY_EXIT_CODE,
  SWEEP_LOCK_BUSY_STATUS,
  SWEEP_STATE_FILE,
  attachPrReviewEdgeSweeper,
  checkSweepVersion,
  createConsoleReviewDispatch,
  createPrReviewEdgeSweeper,
  createPrReviewSweeper,
  dedupeTrackedPrs,
  gitMainCheckout,
  isDagOwnedPr,
  isSweepLockBusyResult,
  isTrackedPrTerminalRun,
  mergeExternalTables,
  normalizePrProject,
  readClaimReleaseAudit,
  readHandoffMetrics,
  recordRegisteredPr,
  resolveGhExecutable,
  resolveRunPr,
} from '../src/pr-review-sweep.mjs';

const T0 = Date.parse('2026-12-12T10:00:00Z');
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];

function makeWakeRig(t, overrides = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-review-wake-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, { repo: 'O/R', pr: 42, branch: 'feat/wake', session: 'sess-author', project: '/p', at: T0 });
  const runs = [];
  const readState = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const item = () => readState().prs['O/R#feat/wake'];
  const audit = () => readFileSync(path.join(root, 'pr-review-wakes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const options = {
    root, now: () => T0, log: () => {}, readAudit: async () => [], readRules: async () => RULES,
    readRuns: async () => runs, lookupPr: async () => ({ number: 42, headSha: 'sha1' }),
    wake: async () => {}, postEvent: async () => {}, ...overrides,
  };
  const sweep = () => createPrReviewSweeper(options).sweep();
  const merged = id => ({ id, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #42', events: [{ subject: 'pr-42' }] });
  return { root, sweep, item, audit, runs, merged };
}

test('合并唤醒失败落盘，PR done 且原 run 滚出窗口后继续重试，同结论的新 run 去重', async t => {
  const attempts = [];
  const rig = makeWakeRig(t, { wake: async (id, _text, { eventId }) => {
    attempts.push([id, eventId]);
    if (attempts.length === 1) throw new Error('timeout /Users/private/run token=secret');
  } });
  rig.runs.push(rig.merged(101));
  assert.deepEqual((await rig.sweep()).reported, []);
  assert.equal(rig.item().done, true);
  assert.equal(rig.item().pendingWake['o/r#42:merged'].deliveredAt, undefined);
  assert.equal(rig.audit()[0].ok, false);
  assert.doesNotMatch(JSON.stringify(rig.audit()), /private|secret/);
  rig.runs.length = 0;
  assert.deepEqual((await rig.sweep()).reported, [42]);
  assert.ok(rig.item().pendingWake['o/r#42:merged'].deliveredAt);
  rig.runs.push(rig.merged(102));
  await rig.sweep();
  assert.deepEqual(attempts, Array.from({ length: 2 }, () => ['sess-author', 'console:pr-review-wake:o/r:42:merged']));
  assert.deepEqual(rig.audit().map(row => [row.ok, row.runId, row.channel]), [[false, 101, 'session'], [true, 101, 'session']]);
});

test('同 PR 两个不同 run 的 needs-owner 各唤醒一次，同一 run 重复出现不重复唤醒', async t => {
  const woken = [];
  const rig = makeWakeRig(t, { wake: async (id, text, { eventId }) => { woken.push([text, eventId]); } });
  const needsOwner = (id, why) => ({ id, rule: 'PR独立审阅', state: 'done', summary: `NEED-DESIGN-CONFIRM\n${why}`, events: [{ subject: 'pr-42' }] });
  rig.runs.push(needsOwner(201, '界面方案未确认'));
  await rig.sweep();
  rig.runs.push(needsOwner(202, '计费口径未确认'));
  await rig.sweep();
  await rig.sweep();
  assert.equal(woken.length, 2);
  assert.match(woken[0][0], /界面方案/);
  assert.match(woken[1][0], /计费口径/);
  assert.notEqual(woken[0][1], woken[1][1]);
  assert.deepEqual(rig.audit().map(row => [row.ok, row.runId]), [[true, 201], [true, 202]]);
});

test('Hub 回落空路由持续失败并留痕，后续有路由才确认送达', async t => {
  const events = [];
  const rig = makeWakeRig(t, {
    listSessions: async () => [],
    postEvent: async event => {
      events.push(event);
      return { routed: events.length === 1 ? [] : ['调度'] };
    },
  });
  rig.runs.push({ id: 103, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: CI 故障', events: [{ subject: 'pr-42' }] });
  await rig.sweep();
  assert.equal(rig.item().pendingWake['o/r#42:blocked:103'].deliveredAt, undefined);
  assert.equal(rig.audit()[0].ok, false);
  assert.equal(rig.audit()[0].channel, 'hub');
  await rig.sweep();
  assert.ok(rig.item().pendingWake['o/r#42:blocked:103'].deliveredAt);
  assert.deepEqual(events.map(e => e.id), Array(2).fill('console:pr-review-wake:o/r:42:blocked:103'));
  assert.equal(rig.audit().at(-1).fallbackSource, 'run-level-scheduling-event');
});

test('Hub 确认空路由才换投递 ID，响应丢失沿用同一 ID', async t => {
  const ids = [];
  const woken = [];
  const key = 'console:pr-review-wake:o/r:42:blocked:105';
  const rig = makeWakeRig(t, {
    listSessions: async () => [],
    wake: async id => { woken.push(id); },
    postEvent: async event => {
      assert.equal(JSON.parse(event.detail).idempotencyKey, key);
      ids.push(event.id);
      if (event.id === key) return { event: 10, routed: [] };
      if (ids.length === 2) throw new Error('response lost');
      return { event: 11, duplicate: true, routed: ['调度'] };
    },
  });
  rig.runs.push({ id: 105, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: CI 故障', events: [{ subject: 'pr-42' }] });
  for (let i = 0; i < 4; i += 1) await rig.sweep();
  assert.deepEqual(ids, [key, `${key}:retry-1`, `${key}:retry-1`]);
  assert.deepEqual(woken, []);
  assert.deepEqual(rig.audit().map(row => row.ok), [false, false, true]);
});

test('待送达的合并唤醒最多尝试十二轮', async t => {
  const rig = makeWakeRig(t, { wake: async () => { throw new Error('timeout'); } });
  rig.runs.push(rig.merged(106));
  for (let i = 0; i < 14; i += 1) await rig.sweep();
  assert.equal(rig.audit().length, 12);
  assert.equal(rig.item().pendingWake['o/r#42:merged'].attempts, 12);
});

test('开放列表查不到时按 PR 号核实，MERGED 补回传，CLOSED 静默收口', async t => {
  for (const state of ['MERGED', 'CLOSED']) {
    const lookups = [];
    const messages = [];
    const rig = makeWakeRig(t, {
      lookupPr: async () => null,
      lookupPrState: async query => { lookups.push(query); return { number: 42, state }; },
      wake: async (_id, text) => { messages.push(text); },
    });
    await rig.sweep();
    await rig.sweep();
    assert.equal(rig.item().done, true);
    assert.equal(lookups.filter(q => q.pr === 42).length, 1);
    if (state === 'MERGED') {
      assert.equal(messages.length, 1);
      assert.match(messages[0], /已合并/);
      assert.doesNotMatch(messages[0], /独立审阅已无/);
    } else {
      assert.deepEqual(messages, []);
    }
  }
});

test('按 PR 号查不到明确状态时保留跟踪，下轮核实后补发', async t => {
  let queries = 0;
  const rig = makeWakeRig(t, {
    lookupPr: async () => null,
    lookupPrState: async () => {
      if (++queries === 1) throw new Error('network error');
      return { number: 42, state: 'MERGED' };
    },
  });
  assert.equal((await rig.sweep()).errors.length, 1);
  assert.equal(rig.item().done, undefined);
  assert.deepEqual((await rig.sweep()).reported, [42]);
  assert.equal(rig.item().done, true);
});

test('机器评论失败只补标记，送达写入状态后才调用评论', async t => {
  const messages = [];
  const markers = [];
  const rig = makeWakeRig(t, {
    wake: async (_id, text) => { messages.push(text); },
    ensureWakeMarker: async ({ body }) => {
      assert.ok(rig.item().pendingWake['o/r#42:merged'].deliveredAt);
      markers.push(body);
      if (markers.length === 1) throw new Error('gh stderr /Users/private/run token=secret');
    },
  });
  rig.runs.push(rig.merged(104));
  await rig.sweep();
  assert.equal(rig.audit().at(-1).ok, true);
  assert.equal(rig.audit().at(-1).markerOk, false);
  assert.ok(rig.audit().at(-1).markerError);
  assert.doesNotMatch(JSON.stringify(rig.audit()), /private|secret/);
  await rig.sweep();
  await rig.sweep();
  assert.equal(messages.length, 1);
  assert.deepEqual(markers, Array(2).fill('<!-- autoloop-review-wake:v1 {"pr":42,"verdict":"merged","at":"2026-12-12T10:00:00.000Z"} -->'));
  assert.equal(rig.audit().at(-1).markerOk, true);
});

test('CLI 从已关闭会话转录与 PR 评论恢复丢失的写入响应', async t => {
  const rig = makeWakeRig(t);
  const { root } = rig;
  const key = 'console:pr-review-wake:o/r:42:merged';
  const session = { id: 'sess-author', status: 'idle', messages: [] };
  const fallbacks = [];
  const hub = http.createServer(async (req, res) => {
    let payload;
    if (req.url === '/v1/state') payload = { runs: [rig.merged(107)], cards: [] };
    else if (req.method === 'GET') payload = [session];
    else {
      let body = '';
      for await (const chunk of req) body += chunk;
      const message = JSON.parse(body);
      if (req.url === '/api/scheduling-sessions/sess-author/messages') {
        session.messages.push({ role: 'user', ...message });
        session.status = 'closed';
        req.socket.destroy();
        return;
      }
      fallbacks.push(message);
      payload = { routed: ['调度'] };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const url = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url, owner: 'test', source: { name: 'local', key: 'test' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: RULES }));
  const gh = path.join(root, 'fake-gh.cjs');
  const comments = path.join(root, 'comments.jsonl');
  writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const file = ${JSON.stringify(comments)};
if (args[0] === 'api') {
  const rows = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\\n').map(JSON.parse) : [];
  console.log(JSON.stringify([rows]));
} else if (args[1] === 'comment') {
  fs.appendFileSync(file, JSON.stringify({ body: args.at(-1) }) + '\\n');
  process.exitCode = 1;
} else {
  process.exitCode = 2;
}
`, { mode: 0o700 });
  const sweep = () => execFileAsync(process.execPath, ['scripts/pr-review-sweep.mjs', '--console', url, '--json'], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_GH: gh }, timeout: 15000,
  });
  await sweep();
  await sweep();
  await sweep();
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0].idempotencyKey, key);
  assert.ok(session.messages[0].text.endsWith(`<!-- ${key} -->`));
  assert.deepEqual(fallbacks, []);
  assert.equal(readFileSync(comments, 'utf8').trim().split('\n').length, 1);
  assert.deepEqual(rig.audit().map(row => [row.ok, row.markerOk]), [[false, null], [true, false], [true, true]]);
});

test('CLI 用事件来源身份确认响应丢失前已路由的 Hub 回落', async t => {
  const { root, item, audit, merged } = makeWakeRig(t);
  const ids = [];
  const readAuth = [];
  const hub = http.createServer(async (req, res) => {
    let payload = [];
    if (req.url === '/v1/state') payload = { runs: [{ id: 108, rule: 'PR独立审阅', state: 'done', summary: 'BLOCKED: CI 故障', events: [{ subject: 'pr-42' }] }], cards: [] };
    if (req.url === '/v1/events/10') {
      readAuth.push(req.headers.authorization);
      if (req.headers.authorization !== 'Bearer source-fixture') res.statusCode = 401;
      else payload = { event: 10, routed: true, runs: [{ run: 11, state: 'queued' }] };
    }
    if (req.method === 'POST' && req.url === '/v1/events') {
      let body = '';
      for await (const chunk of req) body += chunk;
      ids.push(JSON.parse(body).id);
      if (ids.length === 1) return req.socket.destroy();
      payload = { event: 10, duplicate: true, routed: [] };
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const url = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url, owner: 'owner-fixture', source: { name: 'local', key: 'source-fixture' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: RULES }));
  const sweep = () => execFileAsync(process.execPath, ['scripts/pr-review-sweep.mjs', '--console', url, '--json'], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_GH: path.join(root, 'missing-gh') }, timeout: 15000,
  });
  await sweep();
  assert.equal(audit()[0].ok, false);
  await sweep();
  await sweep();
  assert.deepEqual(readAuth, ['Bearer source-fixture']);
  assert.deepEqual(ids, Array(2).fill('console:pr-review-wake:o/r:42:blocked:108'));
  assert.ok(item().pendingWake['o/r#42:blocked:108'].deliveredAt);
});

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

function makeSweeperRig({ initialHolder = null, cancelRun = null, ttlMs, lookupPrState = null } = {}) {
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
    ...(lookupPrState ? { lookupPrState } : {}),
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

test('作者会话不存在时不再回落调度会话聊天：例行结论只落审计，停手结论走独立 Hub 任务（修正版方案 1 更新 #1058 口径）', async t => {
  const runScenario = async (summary, liveSessions) => {
    const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-narrow-fallback-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const clock = { t: Date.parse('2026-12-15T06:30:00Z') };
    const dagAuthSid = '11111111-1111-4111-8111-111111111111';
    const otherSchedSid = '22222222-2222-4222-8222-222222222222';
    const goneSid = '33333333-3333-4333-8333-333333333333';
    mkdirSync(path.join(root, 'dag-runs'), { recursive: true });
    writeFileSync(path.join(root, 'dag-runs', 'dagrun-abc.json'), JSON.stringify({
      runId: 'dagrun-abc', project: '/p', updatedAt: '2026-12-15T06:20:00Z',
      publish: { authorizationBasis: { sessionId: dagAuthSid } },
      prs: [{ prUrl: 'https://github.com/o/r/pull/42', prNumber: 42, repo: 'o/r', branch: 'feat/fallback', state: 'open' }],
    }));
    recordRegisteredPr(root, { repo: 'o/r', pr: 42, branch: 'feat/fallback', session: goneSid, project: '/p', round: 1, at: clock.t - 60_000 });
    const woken = [];
    const posted = [];
    const sweeper = createPrReviewSweeper({
      root, now: () => clock.t, log: () => {}, readAudit: async () => [],
      lookupPr: async () => ({ number: 42, headSha: 'sha2', repo: 'o/r' }),
      readRules: async () => RULES, repoOf: async () => 'o/r',
      postEvent: async ev => { posted.push(ev); return { event: posted.length, routed: ['调度'] }; },
      readRuns: async () => [{ id: summary.startsWith('MERGED') ? 3001 : 3002, rule: 'PR独立审阅', state: 'done', summary, events: [{ subject: 'pr-42' }] }],
      listSessions: async () => liveSessions,
      wake: async (id, text) => { woken.push({ id, text }); },
    });
    await sweeper.sweep();
    return { woken, hubWakes: posted.filter(e => e.type === 'scheduling.message'), dagAuthSid, otherSchedSid };
  };
  const otherSched = '22222222-2222-4222-8222-222222222222';
  const dagAuth = '11111111-1111-4111-8111-111111111111';
  // merged 即便项目里有活跃调度会话，也不再往它们发聊天或投 Hub 任务
  const a = await runScenario('MERGED: #42', [
    { id: otherSched, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:29:00Z' },
    { id: dagAuth, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:10:00Z' },
  ]);
  assert.equal(a.woken.length, 0, '不再回落 DAG 授权会话或项目活跃调度会话聊天');
  assert.equal(a.hubWakes.length, 0, 'merged 无普通作者会话时不派 Hub 调度任务');

  // 停手结论不发给任何会话聊天，只投一次独立 Hub 任务
  const b = await runScenario('BLOCKED: CI 故障', [
    { id: otherSched, kind: 'scheduling', project: '/p', status: 'idle', updatedAt: '2026-12-15T06:29:00Z' },
  ]);
  assert.equal(b.woken.length, 0, '停手接力不走会话聊天');
  assert.equal(b.hubWakes.length, 1, '停手接力投独立 Hub 任务');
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

test('作者会话不存在且项目无活跃调度会话时：merged 不投 run 级调度唤醒，停手结论走独立任务并保留原因（修正版方案 1 更新 #1055 口径）', async t => {
  const runOne = async summary => {
    const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1055-run-wake-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const posted = [];
    recordRegisteredPr(root, { repo: 'o/r', pr: 42, branch: 'feat/no-sched', session: 'gone-session-id', project: '/p', round: 1, at: T0 - 60_000 });
    const sweeper = createPrReviewSweeper({
      root, now: () => T0, log: () => {}, readAudit: async () => [], lookupPr: async () => null,
      readRules: async () => RULES, repoOf: async () => 'o/r',
      postEvent: async ev => { posted.push(ev); return { event: posted.length, routed: ['调度'] }; },
      readRuns: async () => [{ id: 501, rule: 'PR独立审阅', state: 'done', summary, events: [{ subject: 'pr-42' }] }],
      listSessions: async () => [],
      wake: async () => { const err = new Error('调度会话不存在'); err.status = 404; throw err; },
    });
    const res = await sweeper.sweep();
    return { res, posted, wakeEv: posted.find(e => e.type === 'scheduling.message') };
  };
  const m = await runOne('MERGED: #42');
  assert.deepEqual(m.res.reported, [42], '例行结论记为已处理，不反复重试');
  assert.equal(m.wakeEv, undefined, 'merged 作者会话已关时不再投 run 级调度任务');

  const b = await runOne('BLOCKED: CI 故障');
  assert.deepEqual(b.res.reported, [42]);
  assert.ok(b.wakeEv, '停手结论在无普通作者会话时投 run 级独立调度任务');
  const detail = JSON.parse(b.wakeEv.detail);
  assert.equal(b.wakeEv.subject, 'pr-review-wake-42');
  assert.equal(detail.project, '/p');
  assert.match(detail.fallbackReason || '', /不存在|关闭/);
  assert.match(detail.text || '', /BLOCKED/);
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

test('CLI 有新鲜磁盘快照时从快照读 runs/cards，不直读 /v1/state', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-snap-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: RULES }));
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { runs: [], cards: [] },
    fetchedAt: Date.now(),
    generation: 1,
  }), { mode: 0o600 });
  let stateHits = 0;
  const hub = http.createServer((req, res) => {
    if (req.url === '/v1/state') stateHits += 1;
    res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ runs: [], cards: [] }));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const url = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url, owner: 'test', source: { name: 'local', key: 'test' } }));

  const { stdout } = await execFileAsync(process.execPath, ['scripts/pr-review-sweep.mjs', '--console', url, '--json'], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root },
    timeout: 15000,
  });
  const out = JSON.parse(stdout);
  assert.equal(out.errors.length, 0);
  assert.equal(stateHits, 0, '磁盘快照新鲜时 CLI 不直读 /v1/state');
});

test('main checkout resolution preserves the logical symlink prefix of the caller project', async t => {
  const base = mkdtempSync(path.join(tmpdir(), 'pr-sweep-logical-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const realRepo = path.join(base, 'real', 'repo');
  mkdirSync(realRepo, { recursive: true });
  await execFileAsync('git', ['init', '-q'], { cwd: realRepo });
  await execFileAsync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: realRepo });
  const worktree = path.join(realRepo, '.worktrees', 'wt');
  await execFileAsync('git', ['worktree', 'add', '-qb', 'fix/wt', worktree], { cwd: realRepo });
  symlinkSync(path.join(base, 'real'), path.join(base, 'alias'));

  const logicalWorktree = path.join(base, 'alias', 'repo', '.worktrees', 'wt');
  const logicalRepo = path.join(base, 'alias', 'repo');
  assert.equal(await gitMainCheckout(logicalWorktree), logicalRepo);
  assert.equal(normalizePrProject(logicalWorktree), logicalRepo);
  const realCwd = (await execFileAsync('git', ['-C', logicalWorktree, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' })).stdout.trim();
  const tmpReal = realpathSync(tmpdir());
  assert.equal(normalizePrProject(realCwd), path.join(tmpdir(), path.relative(tmpReal, realCwd.split('/.worktrees/')[0])));
});

test('gh 解析与直接送审：极简 PATH 回退可执行路径、已删 worktree 目录不报 ENOENT', async t => {
  assert.equal(
    resolveGhExecutable({ PATH: '/usr/bin:/bin' }, { resolve: (cmd) => (cmd === 'gh' ? { path: '/opt/homebrew/bin/gh', source: 'fallback' } : null) }),
    '/opt/homebrew/bin/gh',
  );
  assert.equal(
    resolveGhExecutable({ AUTOLOOP_GH: '/custom/bin/gh', PATH: '/usr/bin:/bin' }, { resolve: () => null }),
    '/custom/bin/gh',
  );

  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-gh-resolve-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fakeBin = path.join(root, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const fakeGh = path.join(fakeBin, 'gh');
  writeFileSync(fakeGh, `#!${process.execPath}
console.log(JSON.stringify({ number: 1349, headRefOid: 'a'.repeat(40), headRefName: 'feat/review-chain', title: 'review chain', url: 'https://github.com/halfmoon82/multiagent-autoloop/pull/1349' }));
`, { mode: 0o700 });
  assert.equal(resolveGhExecutable({ PATH: `${fakeBin}:/usr/bin:/bin` }), fakeGh);

  const savedPath = process.env.PATH;
  const savedGh = process.env.AUTOLOOP_GH;
  t.after(() => {
    process.env.PATH = savedPath;
    if (savedGh === undefined) delete process.env.AUTOLOOP_GH;
    else process.env.AUTOLOOP_GH = savedGh;
  });
  process.env.PATH = `${fakeBin}:/usr/bin:/bin`;
  delete process.env.AUTOLOOP_GH;
  const dispatch = createConsoleReviewDispatch({ root });
  const pr = await dispatch.lookupPr({ target: '1349', repo: 'halfmoon82/multiagent-autoloop', cwd: path.join(root, 'deleted-worktree') });
  assert.equal(pr?.number, 1349);
  assert.equal(pr?.repo, 'halfmoon82/multiagent-autoloop');
});

test('CLI 优先按 PATH 解析 gh 且 PR 机器标记按仓库别名 404 回退，不重复唤醒', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-cli-gh-alias-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, {
    repo: 'halfmoon82/multiagent-autoloop', pr: 1349, branch: 'feat/review-chain',
    session: 'sess-author', project: '/p', at: T0,
  });
  const messages = [];
  const hub = http.createServer(async (req, res) => {
    let payload = [];
    if (req.url === '/v1/state') {
      payload = { runs: [{ id: 20901, rule: 'PR独立审阅', state: 'done', summary: 'MERGED: #1349', events: [{ subject: 'pr-1349' }] }], cards: [] };
    } else if (req.method === 'GET' && req.url.startsWith('/api/scheduling-sessions')) {
      payload = [{ id: 'sess-author', status: 'idle', messages: [] }];
    } else if (req.method === 'POST' && req.url === '/api/scheduling-sessions/sess-author/messages') {
      let body = '';
      for await (const chunk of req) body += chunk;
      messages.push(JSON.parse(body));
      payload = { ok: true };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const url = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url, owner: 'test', source: { name: 'local', key: 'test' } }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: RULES }));

  const fakeBin = path.join(root, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const commentsFile = path.join(root, 'comments.jsonl');
  const callsFile = path.join(root, 'gh-calls.jsonl');
  writeFileSync(path.join(fakeBin, 'gh'), `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const joined = args.join(' ');
if (joined.includes('halfmoon82/nomoto')) {
  console.error('gh: Not Found (HTTP 404)');
  process.exit(1);
}
if (args[0] === 'api') {
  const rows = fs.existsSync(${JSON.stringify(commentsFile)})
    ? fs.readFileSync(${JSON.stringify(commentsFile)}, 'utf8').trim().split('\\n').filter(Boolean).map(JSON.parse)
    : [];
  console.log(JSON.stringify([rows]));
} else if (args[0] === 'pr' && args[1] === 'comment') {
  fs.appendFileSync(${JSON.stringify(commentsFile)}, JSON.stringify({ body: args.at(-1) }) + '\\n');
} else {
  console.log(JSON.stringify({ number: 1349, state: 'MERGED' }));
}
`, { mode: 0o700 });

  const env = { ...process.env, AGENT_AUTOLOOP_HOME: root, PATH: `${fakeBin}:${process.env.PATH || '/usr/bin:/bin'}` };
  delete env.AUTOLOOP_GH;
  const runCli = () => execFileAsync(process.execPath, ['scripts/pr-review-sweep.mjs', '--console', url, '--json'], { env, timeout: 15000 });
  const first = JSON.parse((await runCli()).stdout);
  const second = JSON.parse((await runCli()).stdout);
  assert.deepEqual(first.reported, [1349]);
  assert.deepEqual(second.reported, []);
  assert.equal(messages.length, 1);
  const auditRows = readFileSync(path.join(root, 'pr-review-wakes.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(auditRows.length, 1);
  assert.equal(auditRows[0].ok, true);
  assert.equal(auditRows[0].markerOk, true);
  assert.equal(readFileSync(commentsFile, 'utf8').trim().split('\n').length, 1);
});

test('重复事件防重投：已登记 PR 与 Hub duplicate 响应不重复投递，自愈重派保留 hubEventId', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-dedupe-events-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify({
    prs: {
      '#feat/already-reg': {
        number: 1311, repo: 'halfmoon82/multiagent-autoloop', session: 'sess-author',
        project: '/p', branch: 'feat/already-reg', round: 1, at: T0, reviewHead: '1'.repeat(40),
      },
    },
    reported: {},
  }));

  const posted = [];
  let lookupCount = 0;
  let headFor1349 = 'a'.repeat(40);
  const audit = [
    { at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-author', project: '/p', command: 'gh pr create --head feat/already-reg --repo halfmoon82/nomoto' },
    { at: '2026-12-12T09:56:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-author', project: '/p', command: 'gh pr create --head feat/review-dup --repo halfmoon82/multiagent-autoloop' },
  ];
  let nowTs = T0;
  const sweeper = createPrReviewSweeper({
    root, now: () => nowTs, log: () => {},
    readAudit: async () => audit,
    readRules: async () => RULES,
    repoOf: async () => 'halfmoon82/multiagent-autoloop',
    rootOf: async p => p,
    readRuns: async () => [],
    wake: async () => {},
    lookupPr: async ({ head }) => {
      lookupCount += 1;
      if (head === 'feat/already-reg') return { number: 1311, title: 'already', headSha: '1'.repeat(40), repo: 'halfmoon82/multiagent-autoloop' };
      if (head === 'feat/review-dup') return { number: 1349, title: 'dup', headSha: headFor1349, repo: 'halfmoon82/multiagent-autoloop' };
      return null;
    },
    postEvent: async event => {
      posted.push(event);
      if (posted.length === 1) return { event: 555, duplicate: true };
      return { event: 666, duplicate: false };
    },
  });

  const r1 = await sweeper.sweep();
  assert.equal(posted.length, 1, '已登记的 #1311 不得重投');
  assert.deepEqual(r1.requested, [], 'Hub 返回 duplicate:true 时不计为新投递');
  const state1 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const tracked1349 = state1.prs['halfmoon82/multiagent-autoloop#feat/review-dup'];
  assert.equal(tracked1349?.number, 1349);
  assert.equal(tracked1349?.hubEventId, 555);

  const lookupsBeforeR2 = lookupCount;
  nowTs += 60_000;
  const r2 = await sweeper.sweep();
  assert.equal(posted.length, 1, '已落入追踪表的 PR 下轮不再重投');
  assert.deepEqual(r2.requested, []);
  assert.equal(lookupCount, lookupsBeforeR2 + 2, '登记阶段直接跳过已跟踪 PR，仅自愈阶段查开放 PR');

  headFor1349 = 'b'.repeat(40);
  nowTs += 20 * 60_000;
  const r3 = await sweeper.sweep();
  assert.ok(r3.healed.includes(1349));
  const state3 = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state3.prs['halfmoon82/multiagent-autoloop#feat/review-dup']?.hubEventId, 666);
  assert.ok(state3.prs['halfmoon82/multiagent-autoloop#feat/review-dup']?.hubEventIds?.includes(666));
});

test('不把 CI 当审阅结论：仅报告 CI 全绿的审阅轮不标 clean/done、不触发合并重试且只唤醒一次 unparsed', async t => {
  const posted = [];
  const woken = [];
  let nowTs = T0;
  const rig = makeWakeRig(t, {
    now: () => nowTs,
    postEvent: async event => { posted.push(event); return { event: 777 }; },
    wake: async (id, text) => { woken.push({ id, text }); },
  });
  rig.runs.push({
    id: 20910,
    rule: 'PR独立审阅',
    state: 'done',
    finishedAt: new Date(T0 - 60_000).toISOString(),
    summary: 'CI passed: all 12 checks green (GitHub Actions)',
    events: [{ subject: 'pr-42' }],
  });

  const r1 = await rig.sweep();
  assert.deepEqual(r1.unparsed, [42]);
  assert.deepEqual(r1.reported, [42]);
  assert.equal(rig.item().done, undefined);
  assert.equal(woken.length, 1);
  assert.match(woken[0].text, /未识别到结论/);
  assert.equal(posted.length, 0);

  nowTs = T0 + 30 * 60_000;
  const r2 = await rig.sweep();
  assert.deepEqual(r2.healed, []);
  assert.deepEqual(r2.reported, []);
  assert.equal(posted.length, 0);
  assert.equal(woken.length, 1);
  assert.equal(rig.item().done, undefined);
});

test('版本自检识别同级 releases 目录中的新版发行目录（独立于 AGENT_AUTOLOOP_HOME）', async t => {
  const base = mkdtempSync(path.join(tmpdir(), 'pr-sweep-sibling-releases-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'autoloop-home');
  const oldDir = path.join(base, 'releases', 'multiagent-autoloop-1.9.8');
  const newDir = path.join(base, 'releases', 'multiagent-autoloop-2.4.2-b95a718b');
  mkdirSync(root, { recursive: true });
  mkdirSync(oldDir, { recursive: true });
  mkdirSync(newDir, { recursive: true });
  writeFileSync(path.join(oldDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '1.9.8' }));
  writeFileSync(path.join(newDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.4.3' }));

  const check = checkSweepVersion({ scriptDir: oldDir, root });
  assert.equal(check.mismatch, true);
  assert.equal(check.scriptVersion, '1.9.8');
  assert.equal(check.currentVersion, '2.4.3');
  assert.match(check.warning || '', /1\.9\.8.*2\.4\.3/);
});

test('ESCALATE 升档闭环：释放占位、同提交带 minTier/escalationRound 与新 ID 重派、封顶 heavy 防循环、持久延续返工复审', async () => {
  const tierRules = [
    ...RULES,
    { name: 'PR独立审阅·pr-tier-light', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.light'] } },
    { name: 'PR独立审阅·pr-tier-standard', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.standard'] } },
    { name: 'PR独立审阅·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.heavy'] } },
    { name: 'PR返工·pr-tier-light', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.light'] } },
  ];
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-escalate-'));
  const clock = { t: T0 };
  const claimRig = makePrClaimRig({ initialHolder: 'hub-pr-review-9100-1', clock });
  const posted = [];
  const woken = [];
  const released = [];
  const timeline = [];
  const world = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/esc --base main --title "esc"',
    }],
    prs: { 'feat/esc': { number: 42, title: 'esc', headSha: 'sha1', repo: 'o/r' } },
    runs: [],
  };
  const makeSweeper = () => createPrReviewSweeper({
    root, now: () => clock.t, log: () => {},
    readAudit: async () => world.audit,
    lookupPr: async ({ head }) => world.prs[head] ?? null,
    readRules: async () => tierRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { timeline.push(`post:${event.id}`); posted.push(event); return { event: 100 + posted.length }; },
    readRuns: async () => world.runs,
    wake: async (id, text) => { woken.push({ id, text }); },
    inspectClaim: ({ repo, pr }) => claimRig.claims.inspect({ repo, pr }),
    releaseClaim: async ({ repo, pr, holder }) => {
      timeline.push(`release:${holder}`);
      released.push({ repo, pr, holder });
      return claimRig.claims.release({ repo, pr, holder });
    },
  });

  const sweeper = makeSweeper();
  await sweeper.sweep();
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(posted[0].detail).minTier, 'light');
  assert.equal(JSON.parse(posted[0].detail).escalationRound, 0);

  // 1. light 审阅返回 ESCALATE（仍持有占位）→ 先释放占位，再同提交重派 standard（escalationRound=1，新事件 ID），不视为通过也不打扰作者
  world.runs = [{
    id: 9100, rule: 'PR独立审阅·pr-tier-light', state: 'done', finishedAt: new Date(clock.t - 1000).toISOString(),
    summary: 'VERDICT: ESCALATE — 跨模块状态同步需中档复审\n需要检查并发写入路径',
    events: [{ type: 'chain.pr.review.light', subject: 'pr-42', detail: posted[0].detail }],
  }];
  const r1 = await sweeper.sweep();
  assert.deepEqual(r1.escalated, [42]);
  assert.equal(released.length, 1, 'ESCALATE 必须释放当前审阅占位');
  assert.equal(released[0].holder, 'hub-pr-review-9100-1');
  assert.equal(parseClaims(claimRig.comments, clock.t).active, null);
  assert.equal(posted.length, 2);
  assert.ok(timeline.indexOf('release:hub-pr-review-9100-1') < timeline.indexOf(`post:${posted[1].id}`), '必须先释放旧占位再派升档审阅，防止高档审阅撞他人占位');
  assert.notEqual(posted[1].id, posted[0].id, '同提交升档事件 ID 必须区分以防 Hub 去重');
  assert.match(posted[1].id, /:esc-1$/);
  const d1 = JSON.parse(posted[1].detail);
  assert.equal(d1.headSha, 'sha1');
  assert.equal(d1.minTier, 'standard');
  assert.equal(d1.escalationRound, 1);
  assert.equal(d1.round, 1, '升档不消耗返工轮次');
  assert.equal(d1.priorReview?.verdict, 'escalate');
  assert.equal(woken.length, 0, '正常自动升档不打扰作者');

  // 2. 晚到的重复 light ESCALATE 不会重复升档到 heavy
  world.runs.push({
    id: 9101, rule: 'PR独立审阅·pr-tier-light', state: 'done', finishedAt: new Date(clock.t - 500).toISOString(),
    summary: 'VERDICT: ESCALATE — 重复低档轮次',
    events: [{ type: 'chain.pr.review.light', subject: 'pr-42', detail: posted[0].detail }],
  });
  await sweeper.sweep();
  assert.equal(posted.length, 2, '已升档后晚到的低档 ESCALATE 不再重复升档');

  // 3. standard 审阅返回 CHANGES → 返工完成推新提交 sha2 → 重启巡检后复审仍持久化延续 minTier=standard
  world.runs.push({
    id: 9102, rule: 'PR独立审阅·pr-tier-standard', state: 'done', finishedAt: new Date(clock.t + 1000).toISOString(),
    summary: 'VERDICT: CHANGES\n1. P1 补状态校验',
    events: [{ type: 'chain.pr.review.standard', subject: 'pr-42', detail: posted[1].detail }],
  });
  await sweeper.sweep();
  assert.equal(posted.at(-1).type, 'chain.pr.rework');
  world.prs['feat/esc'].headSha = 'sha2';
  world.runs.push({
    id: 9103, rule: 'PR返工·pr-tier-light', state: 'done', finishedAt: new Date(clock.t + 2000).toISOString(),
    summary: 'REWORK-DONE: 1',
    events: [{ type: 'chain.pr.rework.light', subject: 'pr-42' }],
  });
  const restartedSweeper = makeSweeper(); // 模拟进程重启从磁盘恢复 minTier
  await restartedSweeper.sweep();
  const reReview = posted.at(-1);
  assert.equal(reReview.type, 'chain.pr.review');
  const dReReview = JSON.parse(reReview.detail);
  assert.equal(dReReview.headSha, 'sha2');
  assert.equal(dReReview.round, 2);
  assert.equal(dReReview.minTier, 'standard', '巡检持久化 minTier 必须延续到返工复审');

  // 4. standard 复审再返回 ESCALATE → 升至 heavy（escalationRound=2）
  claimRig.comments.push({ id: 99, body: claimMarker({ action: 'claim', pr: 42, holder: 'hub-pr-review-9104-1', at: new Date(clock.t + 3000).toISOString() }), created_at: new Date(clock.t + 3000).toISOString() });
  world.runs.push({
    id: 9104, rule: 'PR独立审阅·pr-tier-standard', state: 'done', finishedAt: new Date(clock.t + 4000).toISOString(),
    summary: 'VERDICT: ESCALATE — 需高档核查边界',
    events: [{ type: 'chain.pr.review.standard', subject: 'pr-42', detail: reReview.detail }],
  });
  await restartedSweeper.sweep();
  const heavyReq = posted.at(-1);
  assert.equal(JSON.parse(heavyReq.detail).minTier, 'heavy');
  assert.equal(JSON.parse(heavyReq.detail).escalationRound, 2);
  assert.match(heavyReq.id, /:esc-2$/);
  assert.equal(parseClaims(claimRig.comments, clock.t + 4000).active, null, '二次升档也释放占位');

  // 5. heavy 审阅再返回 ESCALATE → 封顶不再循环重派，释放占位并唤醒作者
  const countBeforeCap = posted.length;
  claimRig.comments.push({ id: 100, body: claimMarker({ action: 'claim', pr: 42, holder: 'hub-pr-review-9105-1', at: new Date(clock.t + 5000).toISOString() }), created_at: new Date(clock.t + 5000).toISOString() });
  world.runs.push({
    id: 9105, rule: 'PR独立审阅·pr-tier-heavy', state: 'done', finishedAt: new Date(clock.t + 6000).toISOString(),
    summary: 'VERDICT: ESCALATE — 仍无法裁定',
    events: [{ type: 'chain.pr.review.heavy', subject: 'pr-42', detail: heavyReq.detail }],
  });
  await restartedSweeper.sweep();
  assert.equal(posted.length, countBeforeCap, '已在 heavy 封顶时绝不再派发循环');
  assert.equal(parseClaims(claimRig.comments, clock.t + 6000).active, null, '封顶停止前也释放占位');
  assert.ok(woken.some(w => /heavy|最高档/.test(w.text)), '封顶停止后唤醒作者接手');
  // 过宽限期再巡检也不会误当成 clean 触发合并重试或重复循环
  clock.t += 30 * 60 * 1000;
  await restartedSweeper.sweep();
  assert.equal(posted.length, countBeforeCap);
});

test('旧规则回落 standard 后返回 ESCALATE 直接跳到 heavy（不原地重跑 standard），且投递失败不误增轮次', async () => {
  const legacyRules = [
    ...RULES,
    { name: 'PR独立审阅·pr-tier-standard', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.standard'] } },
    { name: 'PR独立审阅·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.review.heavy'] } },
  ];
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-escalate-legacy-'));
  const posted = [];
  let failEscalate = true;
  const world = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/leg --base main --title "leg"',
    }],
    prs: { 'feat/leg': { number: 55, title: 'leg', headSha: 'sha1', repo: 'o/r' } },
    runs: [],
  };
  const sweeper = createPrReviewSweeper({
    root, now: () => T0, log: () => {},
    readAudit: async () => world.audit,
    lookupPr: async ({ head }) => world.prs[head] ?? null,
    readRules: async () => legacyRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => {
      if (failEscalate && event.id.includes(':esc-')) throw new Error('Hub 临时不可达');
      posted.push(event);
      return { event: 200 + posted.length };
    },
    readRuns: async () => world.runs,
    wake: async () => {},
  });
  await sweeper.sweep();
  assert.equal(posted.length, 1);
  // 首审因旧规则缺 light 回落到 standard，返回 ESCALATE
  world.runs = [{
    id: 9200, rule: 'PR独立审阅·pr-tier-standard', state: 'done', finishedAt: new Date(T0 - 1000).toISOString(),
    summary: 'VERDICT: ESCALATE — 需高档复审',
    events: [{ type: 'chain.pr.review.standard', subject: 'pr-55', detail: posted[0].detail }],
  }];
  const rFail = await sweeper.sweep();
  assert.ok(rFail.errors.length > 0, '投递失败记错但不推进状态');
  assert.equal(posted.length, 1);

  failEscalate = false;
  const rOk = await sweeper.sweep();
  assert.deepEqual(rOk.escalated, [55]);
  assert.equal(posted.length, 2);
  const d = JSON.parse(posted[1].detail);
  assert.equal(d.minTier, 'heavy', '实际跑的是 standard，升档必须跳到 heavy 而非重跑 standard');
  assert.equal(d.escalationRound, 1, '失败重试后轮次不重复累加');
  assert.match(posted[1].id, /:esc-1$/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 批次3（#1500 / #1222 / #1504）：跨仓同名分支漏登、DAG 归属隔离、终态占位释放
// ─────────────────────────────────────────────────────────────────────────────

test('#1500：同会话双仓同名分支（审计缺 --repo）各自独立登记，不互相短路', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1500-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const audit = [
    { at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-x', project: '/p-a', command: 'gh pr create --head feat/shared --base main --title "a"' },
    { at: '2026-12-12T09:55:10Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-x', project: '/p-b', command: 'gh pr create --head feat/shared --base main --title "b"' },
  ];
  const rules = [
    { name: 'PR独立审阅', cwd: '/p-a', when: { source: 'local', types: ['chain.pr.review'] } },
    { name: 'PR独立审阅', cwd: '/p-b', when: { source: 'local', types: ['chain.pr.review'] } },
  ];
  const posted = [];
  const sweeper = createPrReviewSweeper({
    root, now: () => T0, log: () => {},
    readAudit: async () => audit,
    lookupPr: async ({ repo, head }) => {
      if (repo === 'o/aaa' && head === 'feat/shared') return { number: 101, title: 'a', headSha: 'sha-a', repo: 'o/aaa' };
      if (repo === 'o/bbb' && head === 'feat/shared') return { number: 202, title: 'b', headSha: 'sha-b', repo: 'o/bbb' };
      return null;
    },
    readRules: async () => rules,
    repoOf: async project => (project === '/p-a' ? 'o/aaa' : project === '/p-b' ? 'o/bbb' : null),
    postEvent: async event => { posted.push(event); return { event: posted.length }; },
    readRuns: async () => [],
    wake: async () => {},
  });
  await sweeper.sweep();
  assert.equal(posted.length, 2, '两个仓库的同名分支 PR 都必须投出审阅请求，不得跨仓短路');
  assert.deepEqual(posted.map(e => JSON.parse(e.detail).repo).sort(), ['o/aaa', 'o/bbb']);
  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['o/aaa#feat/shared']?.number, 101);
  assert.equal(state.prs['o/bbb#feat/shared']?.number, 202);
  assert.equal(state.prs['#feat/shared'], undefined, '已知仓库时不得写裸 #branch 键');
  // 幂等：再扫一轮不重复投递
  await sweeper.sweep();
  assert.equal(posted.length, 2, '已登记的双仓条目下一轮不重投');
});

test('#1500：历史裸 #branch 键必须核对条目 repo/project 才命中，A 仓裸键不得挡住 B 仓登记', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1500-bare-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify({
    prs: {
      '#feat/shared': { number: 101, repo: 'o/aaa', session: 'sess-a', project: '/p-a', branch: 'feat/shared', round: 1, at: T0 - 60_000, reviewHead: 'sha-a' },
    },
    reported: {},
  }));
  const audit = [{ at: '2026-12-12T09:55:10Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-b', project: '/p-b', command: 'gh pr create --head feat/shared --base main --title "b"' }];
  const posted = [];
  const rules = [
    { name: 'PR独立审阅', cwd: '/p-a', when: { source: 'local', types: ['chain.pr.review'] } },
    { name: 'PR独立审阅', cwd: '/p-b', when: { source: 'local', types: ['chain.pr.review'] } },
  ];
  const sweeper = createPrReviewSweeper({
    root, now: () => T0, log: () => {},
    readAudit: async () => audit,
    lookupPr: async ({ repo, head }) => {
      if (repo === 'o/bbb' && head === 'feat/shared') return { number: 202, title: 'b', headSha: 'sha-b', repo: 'o/bbb' };
      if (repo === 'o/aaa' && head === 'feat/shared') return { number: 101, title: 'a', headSha: 'sha-a', repo: 'o/aaa' };
      return null;
    },
    readRules: async () => rules,
    repoOf: async project => (project === '/p-a' ? 'o/aaa' : project === '/p-b' ? 'o/bbb' : null),
    postEvent: async event => { posted.push(event); return { event: posted.length }; },
    readRuns: async () => [],
    wake: async () => {},
  });
  await sweeper.sweep();
  assert.equal(posted.length, 1, 'B 仓同名分支 PR 必须登记，不被 A 仓裸键短路');
  assert.equal(JSON.parse(posted[0].detail).repo, 'o/bbb');
  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['o/bbb#feat/shared']?.number, 202);
  // A 仓自己的同名分支仍按裸键归属命中（同 repo 核对通过），不重复登记
  assert.equal(state.prs['o/aaa#feat/shared'], undefined);
  assert.equal(state.prs['#feat/shared']?.number, 101);
});

test('#1222：DAG 节点分支 PR 被通用审阅链跳过，即使 dag-runs 磁盘记录缺失', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-1222-dag-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const audit = [{ at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'sess-author', project: '/p', command: 'gh pr create --head feat/dag-dagrun-xyz1-node-2 --base main --title "dag node"' }];
  const posted = [];
  const sweeper = createPrReviewSweeper({
    root, now: () => T0, log: () => {},
    readAudit: async () => audit,
    lookupPr: async () => ({ number: 777, title: 'dag node', headSha: 'sha-dag', repo: 'o/r' }),
    readRules: async () => RULES,
    repoOf: async () => 'o/r',
    postEvent: async event => { posted.push(event); return { event: posted.length }; },
    readRuns: async () => [],
    wake: async () => {},
  });
  const res = await sweeper.sweep();
  assert.deepEqual(res.skippedDag, [777], 'DAG 节点分支 PR 记入 skippedDag，由 DAG·<project>·review 负责');
  assert.equal(posted.length, 0, '不得投通用 PR 审阅请求造成重复占位');
  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['o/r#feat/dag-dagrun-xyz1-node-2'], undefined, '不得登记追踪条目');
  // 分支形态判定本身：只认 feat/dag-<id>-<node>，普通与形近分支不受影响
  assert.equal(isDagOwnedPr([], { number: 1, branch: 'feat/dag-run1-node-9' }), true);
  assert.equal(isDagOwnedPr([], { number: 2, branch: 'feat/dagx-node-9' }), false);
  assert.equal(isDagOwnedPr([], { number: 3, branch: 'feat/normal-branch' }), false);
  assert.equal(isDagOwnedPr([], { number: 4 }), false);
});

test('#1222：旧式单段占位在 terminal-run 下——无活跃 run 且 head 未变才释放，否则照旧保护', async t => {
  // ① 释放：Hub 中该 PR 无活跃审阅 run、远端 head 与跟踪 head 一致 → 释放并留审计
  const okRig = makeSweeperRig({ initialHolder: 'hub-pr-review-42', lookupPrState: async () => ({ number: 42, state: 'OPEN', headSha: 'sha1' }) });
  await okRig.sweeper.sweep();
  assert.deepEqual(okRig.releasedCalls, [{ repo: 'o/r', pr: 42, holder: 'hub-pr-review-42' }], 'terminal-run 且无活跃 run/head 未变时必须释放旧式占位');
  assert.equal(parseClaims(okRig.claimRig.comments, okRig.clock.t).active, null);
  const okAudits = readClaimReleaseAudit(okRig.root);
  assert.equal(okAudits.length, 1);
  assert.equal(okAudits[0].holder, 'hub-pr-review-42');
  assert.equal(okAudits[0].runId, null);
  assert.equal(okAudits[0].runState, 'legacy-idle-verified');
  assert.equal(okAudits[0].trigger, 'terminal-run');

  // ② 保护：该 PR 还有活跃（claimed）审阅 run → 绝不释放
  const activeRig = makeSweeperRig({ initialHolder: 'hub-pr-review-42', lookupPrState: async () => ({ number: 42, state: 'OPEN', headSha: 'sha1' }) });
  activeRig.world.runs = [{
    id: 9301, rule: 'PR独立审阅', state: 'claimed',
    createdAt: new Date(T0 - 5 * 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await activeRig.sweeper.sweep();
  assert.equal(activeRig.releasedCalls.length, 0, '存在活跃审阅 run 时旧式占位必须受保护');
  assert.equal(parseClaims(activeRig.claimRig.comments, activeRig.clock.t).active?.holder, 'hub-pr-review-42');

  // ③ 保护：head 已前进且 PR 未合并/关闭 → 无法证实稳定，照旧保护
  const movedRig = makeSweeperRig({ initialHolder: 'hub-pr-review-42', lookupPrState: async () => ({ number: 42, state: 'OPEN', headSha: 'sha2' }) });
  await movedRig.sweeper.sweep();
  assert.equal(movedRig.releasedCalls.length, 0, 'head 已变且 PR 未终态时不得释放旧式占位');
  assert.equal(parseClaims(movedRig.claimRig.comments, movedRig.clock.t).active?.holder, 'hub-pr-review-42');
});

test('#1504：run-<runId>-<attempt> 占位按 Hub run 终态释放，活跃或查无此 run 时保护', async () => {
  // ① 释放：run 9400 已 done → 按精确 holder 释放并留审计
  const doneRig = makeSweeperRig({ initialHolder: 'run-9400-1' });
  await doneRig.sweeper.sweep(); // 首次登记跟踪 PR #42
  doneRig.world.runs = [{
    id: 9400, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 1000).toISOString(),
    summary: 'VERDICT: CHANGES\n1. P1 src/x.mjs:1',
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  const res = await doneRig.sweeper.sweep();
  assert.deepEqual(doneRig.releasedCalls, [{ repo: 'o/r', pr: 42, holder: 'run-9400-1' }], 'run 终态后必须按 run-<id>-<attempt> 精确 holder 释放');
  assert.equal(parseClaims(doneRig.claimRig.comments, doneRig.clock.t).active, null);
  assert.equal(res.releasedClaims?.length, 1);
  const audits = readClaimReleaseAudit(doneRig.root);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].holder, 'run-9400-1');
  assert.equal(audits[0].runId, '9400');

  // ② 保护：run 9401 仍 claimed（未超僵死阈值）→ 绝不释放
  const activeRig = makeSweeperRig({ initialHolder: 'run-9401-1' });
  await activeRig.sweeper.sweep();
  activeRig.world.runs = [{
    id: 9401, rule: 'PR独立审阅', state: 'claimed',
    createdAt: new Date(T0 - 5 * 60_000).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-42' }],
  }];
  await activeRig.sweeper.sweep();
  assert.equal(activeRig.releasedCalls.length, 0, '运行中 run 的 run- 型占位必须受保护');
  assert.equal(parseClaims(activeRig.claimRig.comments, activeRig.clock.t).active?.holder, 'run-9401-1');

  // ③ 保护：Hub 查无该 run（快照与 findRun 都未注入）→ 不能证实终态，照旧保护
  const unknownRig = makeSweeperRig({ initialHolder: 'run-9402-1' });
  await unknownRig.sweeper.sweep();
  assert.equal(unknownRig.releasedCalls.length, 0, 'run 终态无法证实时不得释放 run- 型占位');
  assert.equal(parseClaims(unknownRig.claimRig.comments, unknownRig.clock.t).active?.holder, 'run-9402-1');
});

// ---- #1497 / #1499 / #1504：迟到无结论的真值核验与同 head 有界自动重审（假 GitHub / 假 Hub 端到端） ----

const GATE_ONLY_SUMMARY = '[对齐门] 全部门禁通过';
const waitingCiRun = id => ({
  id, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(),
  summary: 'Waiting for CI to finish.', events: [{ subject: 'pr-42' }],
});

/** 假 GitHub + 假 Hub：PR 状态、CI 汇总与 head 都可按轮次改写，sweep 每次都是全新实例（模拟 Hub 重启）。 */
function makeLiveRig(t, { state = 'OPEN', head = 'sha1', rollup = null } = {}) {
  const world = { state, head, rollup };
  const posted = [];
  const woken = [];
  const rig = makeWakeRig(t, {
    lookupPrState: async () => ({ number: 42, state: world.state, headSha: world.head, statusCheckRollup: world.rollup }),
    lookupPr: async () => ({ number: 42, headSha: world.head, state: world.state, statusCheckRollup: world.rollup }),
    postEvent: async event => { posted.push(event); return { event: 900 + posted.length }; },
    wake: async (id, text) => { woken.push({ id, text }); },
  });
  return { rig, world, posted, woken, sweeps: () => woken.filter(w => /未识别到结论|认不出结论|停止自动重审|CI 检查未通过/.test(w.text)), merged: () => woken.filter(w => /已合并/.test(w.text)) };
}

test('#1497/#1499：PR 已 MERGED 后收到仅「[对齐门]」的迟到无结论——只发 1 次 merged、0 次 unparsed 且重跑去重', async t => {
  const env = makeLiveRig(t, { state: 'MERGED' });
  env.rig.runs.push({ id: 25801, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: GATE_ONLY_SUMMARY, events: [{ subject: 'pr-42' }] });

  const r1 = await env.rig.sweep();
  assert.equal(env.merged().length, 1, '已合并的 PR 必须补发 1 次幂等 merged 唤醒');
  assert.equal(env.sweeps().length, 0, '严禁对已合并 PR 发 unparsed 重审提示');
  assert.equal(r1.unparsed.includes(42), false, '迟到的无结论不得记为 unparsed 回传');
  assert.equal(env.rig.item().done, true, '按 GitHub 实际状态标记结案');
  assert.equal(env.posted.length, 0, '已合并的 PR 不得再派审阅');

  const r2 = await env.rig.sweep();
  const r3 = await env.rig.sweep();
  assert.equal(env.merged().length, 1, '重复 sweep 不得重复合并唤醒');
  assert.equal(env.sweeps().length, 0);
  assert.deepEqual([r2.reported.includes(42), r3.reported.includes(42)], [false, false], '已结案条目不再重复回传');
});

test('#1499：PR 已 CLOSED（非合并）不当 MERGED 处理，抑制无结论重审提示并结案', async t => {
  const env = makeLiveRig(t, { state: 'CLOSED' });
  env.rig.runs.push({ id: 25802, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: GATE_ONLY_SUMMARY, events: [{ subject: 'pr-42' }] });

  await env.rig.sweep();
  assert.equal(env.merged().length, 0, 'CLOSED 绝不能按 MERGED 处理');
  assert.equal(env.sweeps().length, 0, '已关闭的 PR 不发任何重审/无结论提示');
  assert.equal(env.rig.item().done, true);
  assert.equal(env.posted.length, 0);
  await env.rig.sweep();
  assert.equal(env.merged().length + env.sweeps().length, 0, '重跑保持静默');
});

test('#1497：GitHub 状态核实失败时不虚报终态、不标已处理，保留下轮重试', async t => {
  const env = makeLiveRig(t, { state: 'OPEN' });
  env.rig.runs.push({ id: 25803, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: GATE_ONLY_SUMMARY, events: [{ subject: 'pr-42' }] });
  let boom = true;
  const options = {
    lookupPrState: async () => { if (boom) throw new Error('gh: API rate limit'); return { number: 42, state: 'OPEN', headSha: 'sha1' }; },
  };
  const rig = makeWakeRig(t, {
    ...options,
    lookupPr: async () => ({ number: 42, headSha: 'sha1', state: 'OPEN' }),
    postEvent: async event => { env.posted.push(event); return { event: 1 }; },
    wake: async (id, text) => { env.woken.push({ id, text }); },
  });
  rig.runs.push({ id: 25803, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: GATE_ONLY_SUMMARY, events: [{ subject: 'pr-42' }] });

  const r1 = await rig.sweep();
  assert.equal(rig.item().done, undefined, '核实失败绝不能标为已处理');
  assert.equal(env.merged().length, 0, '核实失败绝不虚报已合并');
  assert.ok(r1.errors.some(line => /状态核实失败/.test(line)), '记下核实失败供下轮重试');
  boom = false;
  await rig.sweep();
  assert.equal(rig.item().done, undefined, 'OPEN PR 恢复后不得误标结案');
  assert.equal(env.posted.length, 1, '恢复后按 OPEN 补做一次同 head 重审');
  assert.equal(rig.item().rereviewCount, 1);
});

test('#1504：等 CI 无结论 → CI pending 暂缓 → CI 转绿释放占位并自动派发 :r1 重审，Hub 重启不并发', async t => {
  const env = makeLiveRig(t, { rollup: [{ status: 'IN_PROGRESS' }] });
  env.rig.runs.push(waitingCiRun(25817));

  // ① CI 未跑完：本轮既不误报也不重审，落盘 pendingRereview 待下轮复查。
  const r1 = await env.rig.sweep();
  assert.equal(env.posted.length, 0, 'CI 未跑完时不得派发重审');
  assert.equal(env.sweeps().length, 0, 'CI 未跑完时不发误报唤醒');
  assert.equal(env.rig.item().pendingRereview?.head, 'sha1');
  assert.equal(env.rig.item().pendingRereview?.runId, '25817');
  assert.equal(env.rig.item().rereviewCount, undefined, '暂缓不得预扣重审次数');
  assert.deepEqual(r1.healed, []);

  // ② 模拟 Hub 重启（全新 sweeper 实例读回磁盘状态），CI 仍未跑完 → 继续暂缓，不并发。
  env.world.rollup = [{ status: 'IN_PROGRESS' }];
  await env.rig.sweep();
  assert.equal(env.posted.length, 0, '重启后 CI 仍未跑完不得派发');

  // ③ CI 转绿：释放占位并按同 head 派发第 1 轮重审（幂等 ID 带 :r1）。
  env.world.rollup = [{ status: 'COMPLETED', conclusion: 'SUCCESS' }];
  const r2 = await env.rig.sweep();
  assert.equal(env.posted.length, 1, 'CI 转绿后必须自动派发重审');
  assert.match(env.posted[0].id, /:r1$/, '同 head 重审事件 ID 必须带 :r1 幂等后缀');
  const rereviewDetail = JSON.parse(env.posted[0].detail);
  assert.equal(rereviewDetail.rereviewRound, 1);
  assert.equal(rereviewDetail.rereviewReason, 'waiting-for-ci');
  assert.equal(env.rig.item().rereviewCount, 1, '只有派发成功才递增计数');
  assert.equal(env.rig.item().pendingRereview, undefined, '派发成功后清除暂缓标记');
  assert.equal(env.rig.item().rereviewHead, 'sha1');
  assert.deepEqual(r2.healed, [42]);
  assert.equal(env.sweeps().length, 0, '自动重审期间不发误报');

  // ④ 重审 run 被 Hub 接单（claimed）后重启：绝不并发重复派发。
  env.rig.runs.push({ id: 25818, rule: 'PR独立审阅', state: 'claimed', createdAt: new Date(T0 - 60_000).toISOString(), events: [{ subject: 'pr-42' }] });
  await env.rig.sweep();
  assert.equal(env.posted.length, 1, '已有活跃审阅 run 时绝不并发重复派发');

  // ⑤ 重审 run 回传终态结论：正常收口，不再重审。
  env.rig.runs.length = 0;
  env.rig.runs.push({ id: 25818, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 1000).toISOString(), summary: 'VERDICT: CHANGES\n1. P1 src/x.mjs:1', events: [{ subject: 'pr-42' }] });
  const r3 = await env.rig.sweep();
  assert.deepEqual(r3.reworked, [42], '重审结论按正常返工闭环回传');
  assert.equal(env.posted.length, 2, '返工事件投递一次');
  assert.equal(env.rig.item().rereviewCount, 1, '有结论的轮次不再消耗重审配额');
});

test('#1504：同 head 重审达上限 3 次后停止自动重审并唤醒；新 head 重置计数；CI 失败不死循环', async t => {
  const env = makeLiveRig(t, { rollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] });
  let nextRunId = 25900;
  const pushWaiting = () => env.rig.runs.push(waitingCiRun(nextRunId++));

  // 连续三轮无结论 → 恰好派发 r1/r2/r3 三次有界重审。
  for (let i = 0; i < 3; i++) {
    pushWaiting();
    await env.rig.sweep();
  }
  assert.equal(env.posted.length, 3, '同 head 最多自动重审 3 次');
  assert.deepEqual(env.posted.map(event => event.id.slice(-3)), [':r1', ':r2', ':r3'], '重审轮次依次幂等递增');
  assert.equal(env.rig.item().rereviewCount, 3);

  // 第四轮无结论：停止自动重审，只唤醒一次说明已达上限。
  pushWaiting();
  await env.rig.sweep();
  assert.equal(env.posted.length, 3, '达上限后不得再自动派发（防无限循环）');
  const limitWakes = env.woken.filter(w => /停止自动重审/.test(w.text));
  assert.equal(limitWakes.length, 1, '达上限时发出 1 次明确唤醒');
  await env.rig.sweep();
  assert.equal(env.woken.filter(w => /停止自动重审/.test(w.text)).length, 1, '上限唤醒只发一次');

  // 新 head 到达：计数清零，重新获得配额。
  env.world.head = 'sha2';
  pushWaiting();
  await env.rig.sweep();
  assert.equal(env.rig.item().rereviewCount, 1, 'head 前进后重审计数清零');
  assert.equal(env.rig.item().rereviewHead, 'sha2');
  assert.equal(env.posted.length, 4);
  assert.match(env.posted[3].id, /:r1$/, '新 head 重新从 :r1 开始');

  // CI 失败：不误合并、不死循环，清暂缓标记并唤醒作者。
  env.world.rollup = [{ status: 'COMPLETED', conclusion: 'FAILURE' }];
  pushWaiting();
  await env.rig.sweep();
  assert.equal(env.posted.length, 4, 'CI 失败时不再自动重审');
  assert.equal(env.rig.item().rereviewCount, 1, 'CI 失败不消耗重审配额');
  assert.equal(env.rig.item().done, undefined, 'CI 失败绝不按已合并/已结案处理');
  assert.equal(env.merged().length, 0, 'CI 失败不得误判为已合并');
  assert.equal(env.woken.filter(w => /CI 检查未通过/.test(w.text)).length, 1);
  await env.rig.sweep();
  assert.equal(env.posted.length, 4, 'CI 失败后反复 sweep 不死循环');
});


async function makeCliCiRig(t, { rollup = [{ status: 'IN_PROGRESS' }], runId = 25817, pr = 42, branch = 'feat/ci', headSha = 'sha1' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-cli-ci-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: RULES }));
  recordRegisteredPr(root, { repo: 'o/r', pr, branch, session: 'sess-author', project: '/p', headSha, at: T0 });
  const callsFile = path.join(root, 'gh-calls.jsonl');
  const rollupFile = path.join(root, 'rollup.json');
  writeFileSync(rollupFile, JSON.stringify(rollup));
  const posted = [];
  const woken = [];
  const hub = http.createServer(async (req, res) => {
    let payload = [];
    if (req.url === '/v1/state') {
      payload = { runs: [{ id: runId, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: 'Waiting for CI to finish.', events: [{ subject: `pr-${pr}` }] }], cards: [] };
    } else if (req.method === 'POST' && req.url === '/v1/events') {
      let body = '';
      for await (const chunk of req) body += chunk;
      posted.push(JSON.parse(body));
      payload = { event: 900 + posted.length };
    } else if (req.method === 'POST' && req.url.endsWith('/messages')) {
      let body = '';
      for await (const chunk of req) body += chunk;
      woken.push(JSON.parse(body));
      payload = { ok: true };
    } else if (req.url.startsWith('/api/scheduling-sessions')) {
      payload = [{ id: 'sess-author', status: 'idle', messages: [], queued: [] }];
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));
  const url = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url, owner: 'test', source: { name: 'local', key: 'test' } }));
  const fakeBin = path.join(root, 'bin');
  mkdirSync(fakeBin, { recursive: true });
  const gh = path.join(fakeBin, 'gh');
  writeFileSync(gh, `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify(args) + '\\n');
const rollup = JSON.parse(fs.readFileSync(${JSON.stringify(rollupFile)}, 'utf8'));
const jsonArg = args.includes('--json') ? String(args[args.indexOf('--json') + 1] || '') : '';
if (args[0] === 'pr' && args[1] === 'view') {
  if (jsonArg.includes('comments')) console.log(JSON.stringify({ headRefOid: '${headSha}', state: 'OPEN', comments: [] }));
  else console.log(JSON.stringify({ number: ${pr}, state: 'OPEN', headRefOid: '${headSha}', statusCheckRollup: rollup }));
} else if (args[0] === 'pr' && args[1] === 'list') {
  console.log(JSON.stringify([{ number: ${pr}, title: 'ci', headRefOid: '${headSha}', url: 'https://github.com/o/r/pull/${pr}', statusCheckRollup: rollup }]));
} else if (args[0] === 'api') {
  console.log(JSON.stringify([[]]));
} else {
  console.log(JSON.stringify({}));
}
`, { mode: 0o700 });
  const sweep = () => execFileAsync(process.execPath, ['scripts/pr-review-sweep.mjs', '--console', url, '--json'], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_GH: gh, HUB_SNAPSHOT_ENABLED: '0' }, timeout: 15000,
  });
  const stateItem = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8')).prs[`o/r#${branch}`];
  return { root, callsFile, rollupFile, posted, woken, sweep, stateItem };
}

test('#1504 真实接线：CLI lookupPr 取回 statusCheckRollup，CI 未跑完暂缓、转绿后派发 :r1', async t => {
  const rig = await makeCliCiRig(t);
  await rig.sweep();
  const calls = readFileSync(rig.callsFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(calls.some(args => args.some(arg => String(arg).includes('statusCheckRollup'))), '真实接线 lookupPr 必须向 gh 请求 statusCheckRollup');
  assert.equal(rig.posted.length, 0, 'CI 未跑完时生产接线不得立即派发重审');
  assert.equal(rig.stateItem().pendingRereview?.head, 'sha1', 'CI 未跑完应落盘暂缓待下轮复查');
  assert.equal(rig.stateItem().rereviewCount, undefined, '暂缓不得预扣重审次数');

  writeFileSync(rig.rollupFile, JSON.stringify([{ status: 'COMPLETED', conclusion: 'SUCCESS' }]));
  await rig.sweep();
  assert.equal(rig.posted.length, 1, 'CI 转绿后生产接线应派发同 head 重审');
  assert.match(rig.posted[0].id, /:r1$/, '派发的重审事件 ID 带 :r1');
  assert.equal(JSON.parse(rig.posted[0].detail).rereviewReason, 'waiting-for-ci');
  assert.equal(rig.stateItem().rereviewCount, 1);
  assert.equal(rig.stateItem().pendingRereview, undefined);
});

test('#1504 真实接线：CI 失败时不自动重审，清暂缓并唤醒作者（statusCheckRollup 生效）', async t => {
  const rig = await makeCliCiRig(t, { rollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] });
  await rig.sweep();
  assert.equal(rig.posted.length, 0, 'CI 失败时不得自动派发重审');
  assert.equal(rig.stateItem().rereviewCount, undefined, 'CI 失败不消耗重审配额');
  assert.equal(rig.stateItem().pendingRereview, undefined, 'CI 失败清掉暂缓标记');
  assert.match(rig.woken.map(m => m.text).join('\n'), /CI 检查未通过/, 'CI 失败时唤醒作者交人工处理');
});

// ---- PRD R5/#1501：PR 真值核验接入主线对账（reconcilePrFacts）----

const gateOnlyRun = id => ({ id, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 - 60_000).toISOString(), summary: '[对齐门] 全部门禁通过', events: [{ subject: 'pr-42' }] });

test('#1501：已 MERGED 的 PR 迟到无结论——抑制矛盾唤醒，向对账传 verified MERGED 事实（带真实项目与作者会话）', async t => {
  const facts = [];
  const woken = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => ({ number: 42, headSha: 'sha1', state: 'MERGED' }),
    lookupPrState: async () => ({ number: 42, state: 'MERGED', headSha: 'sha1' }),
    wake: async (_id, text) => { woken.push(text); },
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  rig.runs.push(gateOnlyRun(26001));
  const res = await rig.sweep();
  assert.equal(rig.item().done, true, '按 GitHub 实际 MERGED 结案');
  assert.equal(res.unparsed.includes(42), false, '与已确认终态矛盾的无结论唤醒必须被抑制');
  assert.equal(woken.filter(text => /已合并/.test(text)).length, 1);
  assert.equal(woken.filter(text => /未识别到结论|认不出结论/.test(text)).length, 0, '严禁发 unparsed/返工类矛盾唤醒');
  const fact = facts.find(item => item?.state === 'MERGED');
  assert.ok(fact, 'MERGED 必须触发主线对账');
  assert.equal(fact.number, 42);
  assert.equal(fact.verified, true, 'GitHub 实核的 MERGED 必须标 verified');
  assert.equal(fact.project, '/p', '对账必须携带 PR 归属的真实项目（repo+PR+project 严格边界）');
  assert.equal(fact.session, 'sess-author', '事实须带归属作者会话，续跑链由对账端同项目解析');
  assert.match(String(fact.repo), /r/i, '事实须带 PR 仓库');
});

test('#1501：已 CLOSED（未合并）的 PR——对账明确收到 CLOSED，绝不当 MERGED', async t => {
  const facts = [];
  const woken = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => ({ number: 42, headSha: 'sha1', state: 'CLOSED' }),
    lookupPrState: async () => ({ number: 42, state: 'CLOSED', headSha: 'sha1' }),
    wake: async (_id, text) => { woken.push(text); },
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  rig.runs.push(gateOnlyRun(26002));
  const res = await rig.sweep();
  assert.equal(rig.item().done, true);
  assert.equal(woken.filter(text => /已合并/.test(text)).length, 0, 'CLOSED 绝不触发合并唤醒');
  assert.equal(woken.length, 0, 'CLOSED 静默收口，不发无结论/返工提示');
  const fact = facts.find(item => item?.state === 'CLOSED');
  assert.ok(fact, 'CLOSED 必须作为明确终态传给对账');
  assert.equal(fact.verified, true);
  assert.equal(fact.project, '/p');
  assert.equal(res.reconciled.includes(42), true);
  assert.equal(facts.some(item => item?.state === 'MERGED'), false, 'CLOSED 绝不按 MERGED 上报');
});

test('#1501 生产巡检默认接线：未显式注入回调时把实核终态提交到控制台主线对账接口', async t => {
  const requests = [];
  const previousHome = process.env.AGENT_AUTOLOOP_HOME;
  const previousPort = process.env.AUTOLOOP_CONSOLE_PORT;
  t.after(() => {
    if (previousHome === undefined) delete process.env.AGENT_AUTOLOOP_HOME;
    else process.env.AGENT_AUTOLOOP_HOME = previousHome;
    if (previousPort === undefined) delete process.env.AUTOLOOP_CONSOLE_PORT;
    else process.env.AUTOLOOP_CONSOLE_PORT = previousPort;
  });
  const rig = makeWakeRig(t, {
    lookupPr: async () => null,
    lookupPrState: async () => ({ number: 42, state: 'MERGED', headSha: 'sha1' }),
    fetchImpl: async (url, options) => {
      requests.push({ url: String(url), options });
      return { ok: true, status: 200, json: async () => ({ applied: 1 }) };
    },
  });
  process.env.AGENT_AUTOLOOP_HOME = rig.root;
  process.env.AUTOLOOP_CONSOLE_PORT = '59999';

  await rig.sweep();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'http://127.0.0.1:59999/api/scheduling-sessions/sess-author/mission/reconcile');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.headers['x-console-request'], '1');
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    facts: [{ number: 42, repo: 'O/R', state: 'MERGED', verified: true, project: '/p', session: 'sess-author' }],
    project: '/p',
  });
});

test('#1501：GitHub 状态核实失败——对账收到 unknown（state:null、verified:false），绝不虚报终态', async t => {
  const facts = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => null,
    lookupPrState: async () => { throw new Error('gh: API rate limit'); },
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  const res = await rig.sweep();
  assert.ok(res.errors.some(line => /未核实到实际 PR 状态/.test(line)));
  assert.equal(rig.item().done, undefined, '核实失败不标已处理');
  assert.ok(facts.length >= 1, '核实失败也必须把 unknown 事实传给对账');
  for (const fact of facts) {
    assert.equal(fact.state, null, 'GitHub 不可用时绝不虚报 MERGED/CLOSED');
    assert.equal(fact.verified, false, '未核验事实必须标 verified:false（对账端只记 unknown，不覆盖可信态）');
    assert.equal(fact.number, 42);
  }
});

test('#1501：跨项目隔离——对账事实严格携带被跟踪 PR 自己的项目，别的项目/仓库的事实不得混入', async t => {
  const facts = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => ({ number: 42, headSha: 'sha1', state: 'MERGED' }),
    lookupPrState: async () => ({ number: 42, state: 'MERGED', headSha: 'sha1' }),
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  rig.runs.push(gateOnlyRun(26004));
  await rig.sweep();
  assert.ok(facts.length >= 1);
  for (const fact of facts) {
    assert.equal(fact.project, '/p', '事实只能落在 PR 归属项目 /p，不得跨项目外溢');
    assert.match(String(fact.repo), /r/i, '事实仓库必须是 PR 自己的仓库');
    assert.equal(fact.number, 42);
  }
});

test('#1501：对账事实带归属作者会话与项目锚点——续跑链可由 reconcileMissionPrFacts 同项目解析落位', async t => {
  const facts = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => null,
    lookupPrState: async () => ({ number: 42, state: 'MERGED', headSha: 'sha1' }),
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  await rig.sweep();
  const fact = facts.find(item => item?.state === 'MERGED');
  assert.ok(fact);
  assert.equal(fact.session, 'sess-author', '原作者会话是对账端解析 continuedFrom/continuedTo 续跑链的锚点');
  assert.equal(fact.project, '/p', '续跑只在同项目内解析，事实必须带项目');
});

test('#1501：对账回调抛错不阻断、不弄崩审阅主链路（收口与唤醒照常）', async t => {
  const calls = [];
  const woken = [];
  const rig = makeWakeRig(t, {
    lookupPr: async () => null,
    lookupPrState: async () => ({ number: 42, state: 'MERGED', headSha: 'sha1' }),
    wake: async (_id, text) => { woken.push(text); },
    reconcilePrFacts: async fact => { calls.push(fact); throw new Error('reconcile boom'); },
  });
  const res = await rig.sweep(); // 不得抛出
  assert.ok(calls.length >= 1, '回调仍被调用');
  assert.equal(rig.item().done, true, '对账失败不影响审阅链按 GitHub 真值结案');
  assert.equal(woken.filter(text => /已合并/.test(text)).length, 1, 'merged 回传照常送达');
  assert.equal(res.errors.some(line => /reconcile|对账/.test(line)), false, '对账异常不得混入审阅链错误');
});

test('#1501：createConsoleReviewDispatch 暴露安全对账回调——lookupPr 查到终态顺带传事实，回调缺失/抛错均不阻断', async () => {
  const facts = [];
  const dispatch = createConsoleReviewDispatch({ root: '/nonexistent-root' }, {
    lookupPr: async () => ({ number: 7, repo: 'o/r', state: 'MERGED', headSha: 'sha', headRefName: 'feat/x', title: 't', url: 'https://github.com/o/r/pull/7' }),
    reconcilePrFacts: async fact => { facts.push(fact); },
  });
  const pr = await dispatch.lookupPr({ repo: 'o/r', project: '/p', session: 'sess-a' });
  assert.equal(pr.number, 7, 'lookupPr 原结果不受对账影响');
  assert.equal(facts.length, 1);
  assert.equal(facts[0].number, 7);
  assert.equal(facts[0].repo, 'o/r');
  assert.equal(facts[0].state, 'MERGED');
  assert.equal(facts[0].verified, true);
  assert.equal(facts[0].project, '/p', '项目取调用方传入的 project（回退 cwd）');
  assert.equal(facts[0].session, 'sess-a');

  // CLOSED 同样明确传递，不当 MERGED
  const closedFacts = [];
  const closedDispatch = createConsoleReviewDispatch({ root: '/nonexistent-root' }, {
    lookupPr: async () => ({ number: 8, repo: 'o/r', state: 'CLOSED' }),
    reconcilePrFacts: async fact => { closedFacts.push(fact); },
  });
  await closedDispatch.lookupPr({ repo: 'o/r', cwd: '/proj-b' });
  assert.equal(closedFacts[0].state, 'CLOSED');
  assert.equal(closedFacts[0].verified, true);
  assert.equal(closedFacts[0].project, '/proj-b', '未传 project 时回退 cwd');

  // 回调抛错不得击穿 dispatch
  const broken = createConsoleReviewDispatch({ root: '/nonexistent-root' }, { reconcilePrFacts: () => { throw new Error('boom'); } });
  await broken.reconcilePrFacts({ number: 1, repo: 'o/r', state: 'MERGED', verified: true, project: '/p' }); // 不抛
  // 回调缺失时暴露 null，且 lookupPr 照常
  const noop = createConsoleReviewDispatch({ root: '/nonexistent-root' }, { lookupPr: async () => ({ number: 9, state: 'MERGED' }) });
  assert.equal(noop.reconcilePrFacts, null);
  const openPr = await noop.lookupPr({ repo: 'o/r' });
  assert.equal(openPr.number, 9);
});

// ── #1639（Spec 2.4）：全链路 4 时间点交接度量、单飞边沿补位与撞锁重试 ──

test('#1639 度量：记录 run 终态/被观测/后续入队/被领取 4 时间点与巡检耗时、Hub/GitHub 请求数', async t => {
  let clock = Date.parse('2027-01-01T10:00:30.000Z');
  const finishedAt = '2027-01-01T10:00:00.000Z';
  const edgeObservedAt = '2027-01-01T10:00:25.000Z';
  const posted = [];
  const rig = makeWakeRig(t, {
    now: () => clock,
    edgeObservedAt,
    postEvent: async event => {
      clock += 2000;
      posted.push(event);
      return { event: 7001, routed: ['PR返工'] };
    },
    lookupPr: async () => ({ number: 42, headSha: 'sha1' }),
  });

  // 第一轮：审阅 CHANGES 结束 → 观测 → 派发返工事件入队
  rig.runs.push({
    id: 501,
    rule: 'PR独立审阅',
    state: 'done',
    finishedAt,
    summary: 'VERDICT: CHANGES\nP1: 修复边界条件',
    events: [{ subject: 'pr-42' }],
  });
  const first = await rig.sweep();
  assert.equal(first.reworked.includes(42), true);
  assert.equal(typeof first.metrics.durationMs, 'number');
  assert.ok(first.metrics.durationMs >= 0);
  assert.ok(first.metrics.hubRequests >= 2, '应计入 readRuns / readCards / postEvent 等 Hub 请求');
  assert.ok(first.metrics.githubRequests >= 1, '应计入 lookupPr 等 GitHub 请求');
  const enqueued = first.metrics.handoffs.find(h => h.stage === 'enqueued' && h.kind === 'review-to-rework');
  assert.ok(enqueued, '应记录 review-to-rework 入队度量');
  assert.equal(enqueued.runFinishedAt, finishedAt);
  assert.equal(enqueued.observedAt, edgeObservedAt);
  assert.equal(enqueued.nextEnqueuedAt, '2027-01-01T10:00:32.000Z');
  assert.equal(enqueued.nextClaimedAt, null);
  assert.equal(enqueued.observeDelayMs, 25_000);
  assert.equal(enqueued.enqueueDelayMs, 7_000);

  // 第二轮：返工 run 被领取（claimedAt）→ 补齐第 4 个时间点并持久化到 JSONL
  clock = Date.parse('2027-01-01T10:00:40.000Z');
  const claimedAt = '2027-01-01T10:00:35.000Z';
  rig.runs.push({
    id: 502,
    rule: 'PR返工',
    state: 'claimed',
    claimedAt,
    events: [{ id: posted[0].id, event: 7001, subject: 'pr-42' }],
  });
  const second = await rig.sweep();
  const claimed = second.metrics.handoffs.find(h => h.stage === 'claimed' && h.nextRunId === 502);
  assert.ok(claimed, '第二轮应匹配到被领取的返工 run 并产出完整 4 时间点记录');
  assert.equal(claimed.runFinishedAt, finishedAt);
  assert.equal(claimed.observedAt, edgeObservedAt);
  assert.equal(claimed.nextEnqueuedAt, '2027-01-01T10:00:32.000Z');
  assert.equal(claimed.nextClaimedAt, claimedAt);
  assert.equal(claimed.observeDelayMs, 25_000);
  assert.equal(claimed.enqueueDelayMs, 7_000);
  assert.equal(claimed.claimDelayMs, 3_000);
  assert.equal(claimed.totalHandoffMs, 35_000);

  const persisted = readHandoffMetrics(rig.root);
  assert.equal(persisted.length, 2, `${HANDOFF_METRICS_FILE} 应留存入队与领取两条记录`);
  assert.equal(persisted[1].nextClaimedAt, claimedAt);
});

test('#1639 F3：边沿过滤仅响应已追踪 PR 的审阅/返工全终态（done/failed/canceled），忽略未追踪/非 PR/路由/在途 run', () => {
  const trackedPrs = {
    'o/r#feat/a': { number: 42, repo: 'o/r', done: false, reviewRunIds: [801] },
    'o/r#feat/done': { number: 43, repo: 'o/r', done: true },
  };
  const check = run => isTrackedPrTerminalRun(run, { trackedPrs });

  assert.equal(check({ id: 801, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-42' }] })?.state, 'done');
  assert.equal(check({ id: 802, rule: 'PR独立审阅·app·pr-tier-heavy', state: 'failed', events: [{ subject: 'pr-42' }] })?.state, 'failed');
  assert.equal(check({ id: 803, rule: 'PR返工·app', state: 'canceled', events: [{ subject: 'pr-42' }] })?.state, 'canceled');
  assert.equal(check({ id: 804, rule: 'PR独立审阅', state: 'claimed', events: [{ subject: 'pr-42' }] }), null, '在途不触发');
  assert.equal(check({ id: 805, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-999' }] }), null, '未追踪 PR 不触发');
  assert.equal(check({ id: 806, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-43' }] }), null, '已结案 PR 不触发');
  assert.equal(check({ id: 807, rule: 'DAG·app·dev', state: 'done', events: [{ subject: 'pr-42' }] }), null, '非 PR 审阅/返工规则不触发');
  assert.equal(check({ id: 808, rule: 'PR独立审阅', agent: 'pr-dispatch-router-1234', state: 'done', events: [{ subject: 'pr-42' }] }), null, '分档路由 run 不触发');
});

test('#1639 G3：边沿同批合并 + 单飞 + 最小防抖间隔 + 启动补扫一次', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-edge-coalesce-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, { repo: 'o/r', pr: 11, branch: 'feat/a', session: 's1', project: '/p', at: T0 });
  recordRegisteredPr(root, { repo: 'o/r', pr: 12, branch: 'feat/b', session: 's2', project: '/p', at: T0 });

  let clock = T0;
  const timers = [];
  const setTimer = (fn, ms) => {
    const entry = { fn, at: clock + ms, cancelled: false, unref() {} };
    timers.push(entry);
    return entry;
  };
  const clearTimer = entry => { if (entry) entry.cancelled = true; };
  const advance = async ms => {
    const target = clock + ms;
    while (true) {
      timers.sort((a, b) => a.at - b.at);
      const idx = timers.findIndex(item => !item.cancelled && item.at <= target);
      if (idx < 0) break;
      const [next] = timers.splice(idx, 1);
      clock = next.at;
      next.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = target;
  };

  let active = 0;
  let maxActive = 0;
  const launches = [];
  let releaseFirst = null;
  const sweeper = createPrReviewEdgeSweeper({
    root,
    debounceMs: 1000,
    minIntervalMs: 10_000,
    startupSweep: true,
    now: () => clock,
    setTimer,
    clearTimer,
    runSweep: async ctx => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      launches.push(ctx);
      if (launches.length === 1) {
        await new Promise(resolve => { releaseFirst = resolve; });
      }
      active -= 1;
      return { ok: true, code: 0, lockBusy: false };
    },
  });
  t.after(() => sweeper.stop());

  // 1) 启动立即排一次补扫（防重启期间漏边沿）
  sweeper.start();
  await advance(0);
  assert.equal(launches.length, 1, '启动应补扫一次');
  assert.equal(sweeper.state().inFlight, true);

  // 2) 在途期间同批到达两个已追踪 PR 终态（done + failed）：不并发启动第二个子进程，合并成一次待补位
  const triggered = sweeper.onSnapshot({
    state: {
      runs: [
        { id: 901, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-11' }] },
        { id: 902, rule: 'PR返工', state: 'failed', events: [{ subject: 'pr-12' }] },
      ],
    },
  });
  assert.equal(triggered, true);
  assert.equal(launches.length, 1, '单飞期间不得并发拉起第二个巡检');

  // 3) 首次巡检完成后，受 minIntervalMs=10s 约束，不立即放大巡检；满 10s 后合并跑 1 次
  releaseFirst();
  await sweeper.waitForIdle();
  await advance(9_000);
  assert.equal(launches.length, 1, '最小防抖/冷却间隔内不重复触发');
  await advance(1_500);
  assert.equal(launches.length, 2, '冷却结束后同批合并的边沿只触发一次');
  assert.equal(maxActive, 1, '全程严格单飞');
  assert.equal(launches[1].triggers.length, 2, '同批两个终态 run 合并进同一次巡检');

  // 4) 相同快照再次到达不重复触发
  const duplicate = sweeper.onSnapshot({
    state: {
      runs: [
        { id: 901, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-11' }] },
        { id: 902, rule: 'PR返工', state: 'failed', events: [{ subject: 'pr-12' }] },
      ],
    },
  });
  assert.equal(duplicate, false, '已见过的终态 run 不得重复触发');
});

test('#1639 G4：scripts/pr-review-sweep.mjs 撞锁返回机器可读 lock_busy + 退出码 75，且父进程保留标记自动重试', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-lock-busy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 'k' }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  const lockDir = path.join(root, '.pr-review-sweep');
  mkdirSync(lockDir, { recursive: true });

  // 真实子进程撞锁验证：提前占住 .pr-review-sweep 锁，运行 scripts/pr-review-sweep.mjs --json
  let releaseLock;
  const lockHeld = new Promise(resolve => { releaseLock = resolve; });
  const holder = withStateLockAsync({ root: lockDir }, async () => { await lockHeld; }, { timeoutMs: 5000 });
  let cliResult;
  try {
    await execFileAsync(process.execPath, [path.resolve('scripts/pr-review-sweep.mjs'), '--json'], {
      env: { ...process.env, AGENT_AUTOLOOP_HOME: root },
      timeout: 15_000,
    });
    assert.fail('撞锁时不得静默以 0 退出');
  } catch (error) {
    cliResult = error;
  } finally {
    releaseLock();
    await holder;
  }
  assert.equal(cliResult.code, SWEEP_LOCK_BUSY_EXIT_CODE, '撞锁应返回独立退出码 75');
  const payload = JSON.parse(String(cliResult.stdout || '{}'));
  assert.equal(payload.ok, false);
  assert.equal(payload.status, SWEEP_LOCK_BUSY_STATUS);
  assert.equal(payload.lockBusy, true);
  assert.equal(payload.code, 'LOCK_BUSY');
  assert.equal(isSweepLockBusyResult({ code: cliResult.code, stdout: cliResult.stdout }), true);

  // 父进程边沿触发器撞锁重试验证：前两次返回 lock_busy，保留标记自动重试，第三次成功
  recordRegisteredPr(root, { repo: 'o/r', pr: 77, branch: 'feat/lock', session: 's1', project: '/p', at: T0 });
  let clock = T0;
  const timers = [];
  const setTimer = (fn, ms) => { const e = { fn, at: clock + ms, cancelled: false, unref() {} }; timers.push(e); return e; };
  const clearTimer = e => { if (e) e.cancelled = true; };
  const advance = async ms => {
    const target = clock + ms;
    while (true) {
      timers.sort((a, b) => a.at - b.at);
      const idx = timers.findIndex(item => !item.cancelled && item.at <= target);
      if (idx < 0) break;
      const [next] = timers.splice(idx, 1);
      clock = next.at;
      next.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    clock = target;
  };

  let attempts = 0;
  const edge = createPrReviewEdgeSweeper({
    root,
    startupSweep: false,
    debounceMs: 500,
    minIntervalMs: 1000,
    lockRetryMs: 2000,
    now: () => clock,
    setTimer,
    clearTimer,
    runSweep: async () => {
      attempts += 1;
      if (attempts <= 2) return { ok: false, code: SWEEP_LOCK_BUSY_EXIT_CODE, lockBusy: true, status: SWEEP_LOCK_BUSY_STATUS };
      return { ok: true, code: 0, lockBusy: false };
    },
  });
  t.after(() => edge.stop());
  edge.start();
  edge.onSnapshot({ state: { runs: [{ id: 950, rule: 'PR独立审阅', state: 'canceled', events: [{ subject: 'pr-77' }] }] } });
  await advance(500);
  assert.equal(attempts, 1, '首次边沿触发执行');
  assert.equal(edge.state().stats.lockBusyRetries, 1);
  assert.equal(edge.state().pending, true, '撞锁后必须保留待执行标记');
  await advance(2_000);
  assert.equal(attempts, 2, '退避 2s 后第 1 次撞锁重试');
  assert.equal(edge.state().stats.lockBusyRetries, 2);
  await advance(4_000);
  assert.equal(attempts, 3, '退避 4s 后第 2 次撞锁重试成功');
  assert.equal(edge.state().pending, false);
  assert.equal(edge.state().lockRetryCount, 0);
});

test('#1639 F2/P1-1：attachPrReviewEdgeSweeper 挂到 hubSnapshot.onPersisted 不阻塞快照刷新与 precomputing', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-edge-snap-f2-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, { repo: 'o/r', pr: 88, branch: 'feat/f2', session: 's1', project: '/p', at: T0 });

  let seq = 1;
  const snapshot = createHubSnapshot({
    config: { hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', root },
    intervalMs: 30_000,
    readState: async () => ({
      state: {
        seq,
        runs: seq === 1
          ? [{ id: 1001, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-88' }] }]
          : [{ id: 1001, rule: 'PR独立审阅', state: 'done', events: [{ subject: 'pr-88' }] }],
        cards: [],
      },
      transport: 'test',
    }),
  });
  t.after(() => snapshot.stop());

  let sweepStarted;
  const sweepStartedPromise = new Promise(resolve => { sweepStarted = resolve; });
  let releaseSweep;
  const attached = attachPrReviewEdgeSweeper(snapshot, {
    root,
    startupSweep: false,
    debounceMs: 10,
    minIntervalMs: 10,
    runSweep: async () => {
      sweepStarted();
      await new Promise(resolve => { releaseSweep = resolve; });
      return { ok: true, code: 0, lockBusy: false };
    },
  });
  t.after(() => { releaseSweep?.(); attached.stop(); });

  // 即使边沿巡检一直挂起，snapshot.start() 与 readSnapshot() 必须立刻完成（零死锁）
  await snapshot.start();
  const view = await snapshot.readSnapshot();
  assert.equal(view.state.seq, 1);
  await sweepStartedPromise;
  assert.equal(attached.sweeper.state().inFlight, true, '边沿巡检已在回调外异步启动');
  releaseSweep();
  await attached.sweeper.waitForIdle();
  assert.equal(attached.sweeper.state().inFlight, false);
});

test('#1639 P1-1 生产装配：scripts/start.mjs 在 listen 后把边沿补位挂到 server.hubSnapshot 并在关闭时停止', () => {
  const startSrc = readFileSync(new URL('../scripts/start.mjs', import.meta.url), 'utf8');
  assert.match(startSrc, /import \{[^}]*attachPrReviewEdgeSweeper[^}]*\} from '\.\.\/src\/pr-review-sweep\.mjs'/, '必须引入 attachPrReviewEdgeSweeper');
  assert.match(startSrc, /attachPrReviewEdgeSweeper\(server\.hubSnapshot,\s*\{[^}]*root:\s*config\.root/, '必须在生产入口把边沿补位挂到 server.hubSnapshot 并传运行目录');
  assert.match(startSrc, /AUTOLOOP_PR_EDGE_SWEEP !== '0'/, '必须保留环境变量开关');
  assert.match(startSrc, /prEdgeSweep\?\.stop\(\)/, 'stopNotifier 必须停止边沿补位（不泄漏定时器/子进程）');
  assert.match(startSrc, /server\.on\('close', stopNotifier\)/, '关闭事件必须串起 stopNotifier');
  const listenAt = startSrc.indexOf('server.listen(');
  const attachAt = startSrc.indexOf('attachPrReviewEdgeSweeper(server.hubSnapshot');
  assert.ok(listenAt > 0 && attachAt > listenAt, '边沿补位必须在 listen 就绪后才挂载');
});

test('#1655 独立 PR 审阅链第 2 轮返工自动阶梯升档（light -> standard），无分档规则安全回落基础返工规则，封顶 heavy 绝不进 xhigh', async () => {
  const { resolvePrReworkTier, resolvePrReworkDispatchType, prDispatchType } = await import('../src/pr-review-chain.mjs');

  // 1) 纯函数契约校验
  assert.deepEqual(resolvePrReworkTier({ round: 1, currentTier: 'light' }), { tier: 'light', escalated: false, fromTier: 'light' });
  assert.deepEqual(resolvePrReworkTier({ round: 2, currentTier: 'light' }), { tier: 'standard', escalated: true, fromTier: 'light' });
  assert.deepEqual(resolvePrReworkTier({ round: 2, currentTier: 'standard' }), { tier: 'standard', escalated: false, fromTier: 'standard' });
  assert.deepEqual(resolvePrReworkTier({ round: 2, currentTier: 'heavy' }), { tier: 'heavy', escalated: false, fromTier: 'heavy' });
  assert.deepEqual(resolvePrReworkTier({ round: 2, currentTier: 'xhigh' }), { tier: 'heavy', escalated: false, fromTier: 'heavy' });

  const tieredReworkRules = [
    ...RULES,
    { name: 'PR返工·pr-tier-light', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.light'] } },
    { name: 'PR返工·pr-tier-standard', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.standard'] } },
    { name: 'PR返工·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.heavy'] } },
  ];
  assert.equal(resolvePrReworkDispatchType(tieredReworkRules, 'chain.pr.rework', { round: 1, currentTier: 'light' }).type, 'chain.pr.rework');
  assert.equal(resolvePrReworkDispatchType(tieredReworkRules, 'chain.pr.rework', { round: 2, currentTier: 'light' }).type, 'chain.pr.rework.standard');
  assert.equal(resolvePrReworkDispatchType(RULES, 'chain.pr.rework', { round: 2, currentTier: 'light' }).type, 'chain.pr.rework', '无分档返工规则安全回落基础返工规则');
  assert.equal(prDispatchType(tieredReworkRules, 'chain.pr.rework', 'xhigh'), 'chain.pr.rework.heavy', 'prDispatchType 绝不输出 xhigh');

  // 2) 端到端 PR 审阅链：第 1 轮 CHANGES 走原返工规则；第 1 轮 light 返工后第 2 轮 CHANGES 自动经 prDispatchType 升 standard
  const root = mkdtempSync(path.join(tmpdir(), 'pr-sweep-light-rework-'));
  const posted = [];
  const world = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/rw --base main --title "rw"',
    }],
    prs: { 'feat/rw': { number: 77, title: 'rw', headSha: 'sha1', repo: 'o/r' } },
    runs: [],
  };
  const sweeper = createPrReviewSweeper({
    root, now: () => T0, log: () => {},
    readAudit: async () => world.audit,
    lookupPr: async ({ head }) => world.prs[head] ?? null,
    readRules: async () => tieredReworkRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { posted.push(event); return { event: 200 + posted.length }; },
    readRuns: async () => world.runs,
    wake: async () => {},
  });

  await sweeper.sweep();
  assert.equal(posted.length, 1);

  // 第 1 轮审阅 CHANGES → 第 1 轮返工（仍走基础路由 chain.pr.rework）
  world.runs.push({
    id: 9201, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 1000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 首轮逻辑缺边界校验',
    events: [{ type: 'chain.pr.review', subject: 'pr-77', detail: posted[0].detail }],
  });
  await sweeper.sweep();
  const rw1 = posted.at(-1);
  assert.equal(rw1.type, 'chain.pr.rework', '第 1 轮返工不提前升档');

  // 第 1 轮返工（light）完成推 sha2 → 派第 2 轮复审（round=2）
  world.prs['feat/rw'].headSha = 'sha2';
  world.runs.push({
    id: 9202, rule: 'PR返工·pr-tier-light', state: 'done', finishedAt: new Date(T0 + 2000).toISOString(),
    summary: 'REWORK-DONE: 1',
    events: [{ type: 'chain.pr.rework.light', subject: 'pr-77' }],
  });
  await sweeper.sweep();
  const rv2Event = posted.at(-1);
  assert.equal(JSON.parse(rv2Event.detail).round, 2);

  // 第 2 轮复审再次 CHANGES → 第 2 轮返工（round >= 2 且原返工档为 light）自动阶梯升一档到 chain.pr.rework.standard
  world.runs.push({
    id: 9203, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 3000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 返工后边界仍未闭环',
    events: [{ type: 'chain.pr.review', subject: 'pr-77', detail: rv2Event.detail }],
  });
  await sweeper.sweep();
  const rw2 = posted.at(-1);
  assert.equal(rw2.type, 'chain.pr.rework.standard', '第 2 轮返工且原档为 light 时必须自动升至 standard');
  const rw2Detail = JSON.parse(rw2.detail);
  assert.equal(rw2Detail.reworkTier, 'standard');
  assert.equal(rw2Detail.escalatedFromTier, 'light');

  // 3) 若原返工档已为 heavy，第 2 轮 CHANGES 保持基础路由不越级、绝不自动进 xhigh
  const rootHeavy = mkdtempSync(path.join(tmpdir(), 'pr-sweep-heavy-rework-'));
  const postedHeavy = [];
  const worldHeavy = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/hv --base main --title "hv"',
    }],
    prs: { 'feat/hv': { number: 78, title: 'hv', headSha: 'sha-h1', repo: 'o/r' } },
    runs: [],
  };
  const sweeperHeavy = createPrReviewSweeper({
    root: rootHeavy, now: () => T0, log: () => {},
    readAudit: async () => worldHeavy.audit,
    lookupPr: async ({ head }) => worldHeavy.prs[head] ?? null,
    readRules: async () => tieredReworkRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { postedHeavy.push(event); return { event: 300 + postedHeavy.length }; },
    readRuns: async () => worldHeavy.runs,
    wake: async () => {},
  });
  await sweeperHeavy.sweep();
  worldHeavy.runs.push({
    id: 9301, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 1000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 首轮',
    events: [{ type: 'chain.pr.review', subject: 'pr-78', detail: postedHeavy[0].detail }],
  });
  await sweeperHeavy.sweep();
  worldHeavy.prs['feat/hv'].headSha = 'sha-h2';
  worldHeavy.runs.push({
    id: 9302, rule: 'PR返工·pr-tier-heavy', state: 'done', finishedAt: new Date(T0 + 2000).toISOString(),
    summary: 'REWORK-DONE: 1',
    events: [{ type: 'chain.pr.rework.heavy', subject: 'pr-78' }],
  });
  await sweeperHeavy.sweep();
  const rv2Heavy = postedHeavy.at(-1);
  worldHeavy.runs.push({
    id: 9303, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 3000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 二轮仍未过',
    events: [{ type: 'chain.pr.review', subject: 'pr-78', detail: rv2Heavy.detail }],
  });
  await sweeperHeavy.sweep();
  const rw2Heavy = postedHeavy.at(-1);
  assert.equal(rw2Heavy.type, 'chain.pr.rework', '原返工档为 heavy 时不得再自动升档或进 xhigh');
  assert.ok(!rw2Heavy.type.includes('xhigh'), '绝不出现 xhigh');
});

test('#1655 P1-1 回归：未观测返工档位不预设/回落 light，且 pr-dispatch-router 轮次不遮蔽真实返工档位', async () => {
  const { resolvePrReworkTier, resolvePrReworkDispatchType } = await import('../src/pr-review-chain.mjs');
  const tieredReworkRules = [
    ...RULES,
    { name: 'PR返工·pr-tier-light', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.light'] } },
    { name: 'PR返工·pr-tier-standard', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.standard'] } },
    { name: 'PR返工·pr-tier-heavy', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework.heavy'] } },
  ];

  // 纯函数：未观测到档位时返回 null、不升档、保持基础路由
  assert.deepEqual(resolvePrReworkTier({ round: 2, currentTier: null }), { tier: null, escalated: false, fromTier: null });
  assert.deepEqual(resolvePrReworkTier({ round: 2 }), { tier: null, escalated: false, fromTier: null });
  const unknownDispatch = resolvePrReworkDispatchType(tieredReworkRules, 'chain.pr.rework', { round: 2, currentTier: null });
  assert.equal(unknownDispatch.type, 'chain.pr.rework');
  assert.equal(unknownDispatch.escalated, false);

  // (a) 第 1 轮 CHANGES 后仅跑了 pr-dispatch-router 路由轮（无真实分档返工轮），进入第 2 轮 CHANGES 不得回落 light 误降档为 standard
  const rootNoTier = mkdtempSync(path.join(tmpdir(), 'pr-sweep-no-tier-rework-'));
  const postedNoTier = [];
  const worldNoTier = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/hv-unobserved --base main --title "hv"',
    }],
    prs: { 'feat/hv-unobserved': { number: 79, title: 'hv', headSha: 'sha-u1', repo: 'o/r' } },
    runs: [],
  };
  const sweeperNoTier = createPrReviewSweeper({
    root: rootNoTier, now: () => T0, log: () => {},
    readAudit: async () => worldNoTier.audit,
    lookupPr: async ({ head }) => worldNoTier.prs[head] ?? null,
    readRules: async () => tieredReworkRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { postedNoTier.push(event); return { event: 400 + postedNoTier.length }; },
    readRuns: async () => worldNoTier.runs,
    wake: async () => {},
  });

  await sweeperNoTier.sweep();
  // 第 1 轮审阅 CHANGES → 派基础 chain.pr.rework，且不得预设 item.reworkTier='light'
  worldNoTier.runs.push({
    id: 9401, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 1000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 首轮',
    events: [{ type: 'chain.pr.review', subject: 'pr-79', detail: postedNoTier[0].detail }],
  });
  await sweeperNoTier.sweep();
  assert.equal(postedNoTier.at(-1).type, 'chain.pr.rework');
  const stateAfterR1 = JSON.parse(readFileSync(path.join(rootNoTier, SWEEP_STATE_FILE), 'utf8'));
  const trackedPr79 = Object.values(stateAfterR1.prs).find(p => p.number === 79);
  assert.equal(trackedPr79.reworkTier, undefined, '第 1 轮未观测到真实返工档位前，绝不能预设 reworkTier=light');

  // 作者直接推新提交导致 pr-dispatch-router 路由轮判 superseded（无分档返工 run），并进入第 2 轮审阅 CHANGES
  worldNoTier.runs.push({
    id: 9402, rule: 'PR返工', agent: 'pr-dispatch-router-1', state: 'done', finishedAt: new Date(T0 + 1500).toISOString(),
    summary: 'PR 分档路由已投递 superseded',
    events: [{ type: 'chain.pr.rework', subject: 'pr-79' }],
  });
  // 模拟进入第 2 轮审阅（例如作者推新提交触发重审，reviewHead 已切到 sha-u2）
  trackedPr79.round = 2;
  trackedPr79.reviewHead = 'sha-u2';
  writeFileSync(path.join(rootNoTier, SWEEP_STATE_FILE), JSON.stringify(stateAfterR1));
  worldNoTier.prs['feat/hv-unobserved'].headSha = 'sha-u2';
  worldNoTier.runs.push({
    id: 9403, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 3000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 第 2 轮仍需修',
    events: [{ type: 'chain.pr.review', subject: 'pr-79', detail: JSON.stringify({ pr: 79, repo: 'o/r', round: 2, headSha: 'sha-u2' }) }],
  });
  await sweeperNoTier.sweep();
  const rw2NoTier = postedNoTier.find(ev => ev.id.endsWith(':9403'));
  assert.ok(rw2NoTier, '第 2 轮 CHANGES 必须派发返工事件');
  assert.equal(rw2NoTier.type, 'chain.pr.rework', '未观测真实返工档位时第 2 轮必须走基础路由交由 pr-dispatch-router 定档，不得回落 light 绕过路由');
  assert.equal(JSON.parse(rw2NoTier.detail).reworkTier, undefined);

  // (b) runs 中较新的 pr-dispatch-router run 不遮蔽先前的 PR返工·pr-tier-heavy，且非 rework-done 返工轮也能记录 reworkTier（轮转后仍不降档）
  const rootRouterShadow = mkdtempSync(path.join(tmpdir(), 'pr-sweep-router-shadow-'));
  const postedShadow = [];
  const worldShadow = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/hv-shadow --base main --title "hv"',
    }],
    prs: { 'feat/hv-shadow': { number: 80, title: 'hv', headSha: 'sha-s1', repo: 'o/r' } },
    runs: [],
  };
  const sweeperShadow = createPrReviewSweeper({
    root: rootRouterShadow, now: () => T0, log: () => {},
    readAudit: async () => worldShadow.audit,
    lookupPr: async ({ head }) => worldShadow.prs[head] ?? null,
    readRules: async () => tieredReworkRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { postedShadow.push(event); return { event: 500 + postedShadow.length }; },
    readRuns: async () => worldShadow.runs,
    wake: async () => {},
  });

  await sweeperShadow.sweep();
  // 第 1 轮审阅 CHANGES
  worldShadow.runs.push({
    id: 9501, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 1000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 首轮',
    events: [{ type: 'chain.pr.review', subject: 'pr-80', detail: postedShadow[0].detail }],
  });
  await sweeperShadow.sweep();

  // 第 1 轮返工以 heavy 跑出但非 rework-done（failed），且随后还有更新的 pr-dispatch-router 路由轮
  worldShadow.runs.push(
    {
      id: 9502, rule: 'PR返工·pr-tier-heavy', state: 'failed', finishedAt: new Date(T0 + 2000).toISOString(),
      summary: 'REWORK-BLOCKED: 临时网络故障',
      events: [{ type: 'chain.pr.rework.heavy', subject: 'pr-80' }],
    },
    {
      id: 9503, rule: 'PR返工', agent: 'pr-dispatch-router-2', state: 'done', finishedAt: new Date(T0 + 2500).toISOString(),
      summary: 'PR 分档路由已投递 chain.pr.rework.heavy',
      events: [{ type: 'chain.pr.rework', subject: 'pr-80' }],
    },
  );
  await sweeperShadow.sweep();
  const stateAfterHeavyFail = JSON.parse(readFileSync(path.join(rootRouterShadow, SWEEP_STATE_FILE), 'utf8'));
  const trackedPr80 = Object.values(stateAfterHeavyFail.prs).find(p => p.number === 80);
  assert.equal(trackedPr80.reworkTier, 'heavy', '非 rework-done 的分档返工轮也应记录观测到的 heavy 档位');

  // 即使后续 runs 窗口轮转清掉 9502（仅剩 router 轮 9503），进入第 2 轮 CHANGES 仍不降档
  worldShadow.runs = worldShadow.runs.filter(r => r.id !== 9502);
  trackedPr80.round = 2;
  trackedPr80.reviewHead = 'sha-s2';
  writeFileSync(path.join(rootRouterShadow, SWEEP_STATE_FILE), JSON.stringify(stateAfterHeavyFail));
  worldShadow.prs['feat/hv-shadow'].headSha = 'sha-s2';
  worldShadow.runs.push({
    id: 9504, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 4000).toISOString(),
    summary: 'VERDICT: CHANGES\nP1: 第 2 轮仍需修',
    events: [{ type: 'chain.pr.review', subject: 'pr-80', detail: JSON.stringify({ pr: 80, repo: 'o/r', round: 2, headSha: 'sha-s2' }) }],
  });
  await sweeperShadow.sweep();
  const rw2Shadow = postedShadow.find(ev => ev.id.endsWith(':9504'));
  assert.ok(rw2Shadow, '第 2 轮 CHANGES 必须派发返工事件');
  assert.equal(rw2Shadow.type, 'chain.pr.rework', 'router 轮不得遮蔽 heavy 档位，第 2 轮保持基础路由不降档为 standard');

  // 同时验证 runs 中 9601（heavy）+ 9602（更新的 router 轮）共存、且 item.reworkTier 尚未写入时，
  // 即使 9603（第 2 轮 CHANGES）排在 9601 前面被处理，latestObservedReworkTier 仍跳过 router 轮取到 heavy（绝不误降档）
  const rootCoexist = mkdtempSync(path.join(tmpdir(), 'pr-sweep-router-coexist-'));
  const postedCoexist = [];
  const worldCoexist = {
    audit: [{
      at: '2026-12-12T09:55:00Z', kind: 'normal', decision: 'allowed', toolKind: 'execute',
      session: 'sess-author', project: '/p', command: 'gh pr create --head feat/hv-co --base main --title "hv"',
    }],
    prs: { 'feat/hv-co': { number: 81, title: 'hv', headSha: 'sha-c1', repo: 'o/r' } },
    runs: [],
  };
  const sweeperCoexist = createPrReviewSweeper({
    root: rootCoexist, now: () => T0, log: () => {},
    readAudit: async () => worldCoexist.audit,
    lookupPr: async ({ head }) => worldCoexist.prs[head] ?? null,
    readRules: async () => tieredReworkRules,
    repoOf: async project => (project === '/p' ? 'o/r' : null),
    postEvent: async event => { postedCoexist.push(event); return { event: 600 + postedCoexist.length }; },
    readRuns: async () => worldCoexist.runs,
    wake: async () => {},
  });
  await sweeperCoexist.sweep();
  const stCo = JSON.parse(readFileSync(path.join(rootCoexist, SWEEP_STATE_FILE), 'utf8'));
  const trackedPr81 = Object.values(stCo.prs).find(p => p.number === 81);
  trackedPr81.round = 2;
  stCo.reported['run-9601'] = { at: T0 + 2100, pr: 81, repo: 'o/r', verdict: 'rework-done' };
  writeFileSync(path.join(rootCoexist, SWEEP_STATE_FILE), JSON.stringify(stCo));
  worldCoexist.runs.push(
    {
      id: 9603, rule: 'PR独立审阅', state: 'done', finishedAt: new Date(T0 + 3000).toISOString(),
      summary: 'VERDICT: CHANGES\nP1: 第 2 轮',
      events: [{ type: 'chain.pr.review', subject: 'pr-81', detail: JSON.stringify({ pr: 81, repo: 'o/r', round: 2, headSha: 'sha-c1' }) }],
    },
    {
      id: 9601, rule: 'PR返工·pr-tier-heavy', state: 'done', finishedAt: new Date(T0 + 2000).toISOString(),
      summary: 'REWORK-DONE: 1',
      events: [{ type: 'chain.pr.rework.heavy', subject: 'pr-81' }],
    },
    {
      id: 9602, rule: 'PR返工', agent: 'pr-dispatch-router-3', state: 'done', finishedAt: new Date(T0 + 2500).toISOString(),
      summary: 'PR 分档路由已投递 chain.pr.rework.heavy',
      events: [{ type: 'chain.pr.rework', subject: 'pr-81' }],
    },
  );
  await sweeperCoexist.sweep();
  const rwCo = postedCoexist.find(ev => ev.id.endsWith(':9603'));
  assert.ok(rwCo, '第 2 轮 CHANGES 必须派发返工事件');
  assert.equal(rwCo.type, 'chain.pr.rework', '较新的 router run 绝不遮蔽先前的 heavy 返工 run');
  const stCoAfter = JSON.parse(readFileSync(path.join(rootCoexist, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(Object.values(stCoAfter.prs).find(p => p.number === 81).reworkTier, 'heavy');
});
