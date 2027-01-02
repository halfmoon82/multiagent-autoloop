// 审阅轮跑完但认不出结论时不得静默结案（2026-12-19 实证 halfmoon82/tjfund PR #294 run 67180），
// 以及对旧版解析误标为 unknown 的历史记录做一次对账。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { claimMarker, createReviewClaims } from '../src/review-claim.mjs';
import { SWEEP_STATE_FILE, createPrReviewSweeper, readClaimReleaseAudit, recordRegisteredPr } from '../src/pr-review-sweep.mjs';
import { appendAgentChunk } from '../src/scheduling-session.mjs';

const T0 = Date.parse('2026-12-19T16:00:00Z');
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];
const RUN_67180 = '[对齐门] 模式：standard｜持久开放区：未检索（开放区足够）｜当前开放区：足够｜隐藏区：无触发｜盲区：无触发Still reviewing PR #294: tests pass (all green), now checking the weekly-close retry and pool-decision paths for real failure modes.';

function makeRig(t, { head = '7a5c901', claimHolder = null, wake = null } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'pr-review-unparsed-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, { repo: 'halfmoon82/tjfund', pr: 294, branch: 'feat/weekly-close', session: 'sess-author', project: '/p', headSha: head, at: T0 });
  const clock = { t: T0 };
  const world = { head, runs: [] };
  const comments = claimHolder
    ? [{ body: claimMarker({ holder: claimHolder, head, state: 'active' }), createdAt: new Date(T0 - 60_000).toISOString() }]
    : [];
  const claims = createReviewClaims({
    now: () => clock.t,
    runner: async (_cmd, args) => {
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify({ headRefOid: world.head, state: 'OPEN', comments }) };
      if (args[0] === 'pr' && args[1] === 'comment') {
        clock.t += 1000;
        comments.push({ body: args[args.indexOf('--body') + 1], createdAt: new Date(clock.t).toISOString() });
        return { stdout: '' };
      }
      throw new Error(`unexpected gh ${args.join(' ')}`);
    },
  });
  const posted = [];
  const woken = [];
  const released = [];
  const logs = [];
  const sweeper = createPrReviewSweeper({
    root, now: () => clock.t, log: line => logs.push(line),
    readAudit: async () => [], readRules: async () => RULES, repoOf: async () => 'halfmoon82/tjfund',
    lookupPr: async () => ({ number: 294, headSha: world.head }),
    postEvent: async event => { posted.push(event); },
    readRuns: async () => world.runs,
    wake: wake || (async (id, text) => { woken.push({ id, text }); }),
    inspectClaim: ({ repo, pr }) => claims.inspect({ repo, pr }),
    releaseClaim: async input => { released.push(input.holder); return claims.release(input); },
  });
  const readState = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const writeState = state => writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify(state));
  const reviewRun = (id, summary, reviewedHead = head) => ({
    id, rule: 'PR独立审阅', state: 'done', summary, finished_at: new Date(clock.t).toISOString(),
    events: [{ type: 'chain.pr.review', subject: 'pr-294', detail: JSON.stringify({ pr: 294, headSha: reviewedHead }) }],
  });
  return { root, clock, world, posted, woken, released, logs, sweeper, readState, writeState, reviewRun };
}

test('run 67180 实况：结论粘在前置叙述后面也能认出 CHANGES，串返工并回传作者', async t => {
  const rig = makeRig(t);
  rig.world.runs.push(rig.reviewRun(67180, `${RUN_67180}VERDICT: CHANGES`));
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.reworked, [294]);
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 1);
  assert.equal(rig.woken.length, 1);
  assert.match(rig.woken[0].text, /halfmoon82\/tjfund PR #294（第 1 轮）：VERDICT: CHANGES\n/, '标题只带结论，不带前置卡片');
  assert.equal(rig.readState().reported['run-67180'].verdict, 'changes');
});

test('审阅轮认不出结论：不静默结案，回传作者并附输出尾部；送达后记 unparsed，不重复打扰', async t => {
  const rig = makeRig(t);
  rig.world.runs.push(rig.reviewRun(67181, RUN_67180));
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.unparsed, [294]);
  assert.equal(rig.posted.length, 0, '认不出结论不派返工也不派复审');
  assert.equal(rig.woken.length, 1);
  assert.match(rig.woken[0].text, /未识别到结论/);
  assert.match(rig.woken[0].text, /run 67181/);
  assert.match(rig.woken[0].text, /failure modes\./, '附输出尾部');
  assert.equal(rig.readState().reported['run-67181'].verdict, 'unparsed');
  await rig.sweeper.sweep();
  assert.equal(rig.woken.length, 1);
});

test('认不出结论的回传送达失败：不写 reported，下一轮重试', async t => {
  let attempts = 0;
  const rig = makeRig(t, { wake: async () => { attempts += 1; if (attempts === 1) throw new Error('timeout'); } });
  rig.world.runs.push(rig.reviewRun(67182, RUN_67180));
  await rig.sweeper.sweep();
  assert.equal(rig.readState().reported['run-67182'], undefined);
  await rig.sweeper.sweep();
  assert.equal(attempts, 2);
  assert.equal(rig.readState().reported['run-67182'].verdict, 'unparsed');
});

test('中台 summary 认不出时读本机完整回复：完整回复里有结论就按结论走', async t => {
  const rig = makeRig(t);
  const dir = path.join(rig.root, 'worker', 'runs', '67183-1');
  mkdirSync(dir, { recursive: true });
  const full = `${RUN_67180}\n\nVERDICT: CHANGES\n1. P1 src/pool.mjs:88 重试路径吞掉错误`;
  writeFileSync(path.join(dir, 'stdout-1.log'), `${JSON.stringify({ type: 'result', subtype: 'success', result: full })}\n`);
  rig.world.runs.push(rig.reviewRun(67183, RUN_67180));
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.unparsed, []);
  assert.deepEqual(res.reworked, [294]);
  const rework = rig.posted.find(e => e.type === 'chain.pr.rework');
  assert.match(JSON.parse(rework.detail).findingsSummary, /src\/pool\.mjs:88/);
});

test('认不出结论后释放旧式单段占位 hub-pr-review-<号>，留审计；有在途审阅时不动', async t => {
  const rig = makeRig(t, { claimHolder: 'hub-pr-review-294' });
  rig.world.runs.push(rig.reviewRun(67184, RUN_67180));
  rig.world.runs.push({ id: 67190, rule: 'PR独立审阅', state: 'claimed', createdAt: new Date(T0).toISOString(), events: [{ type: 'chain.pr.review', subject: 'pr-294' }] });
  await rig.sweeper.sweep();
  assert.deepEqual(rig.released, [], '在途审阅持有时不释放');
  rig.world.runs.pop();
  await rig.sweeper.sweep();
  assert.deepEqual(rig.released, ['hub-pr-review-294']);
  assert.equal(readClaimReleaseAudit(rig.root)[0].trigger, 'unparsed-verdict');
  await rig.sweeper.sweep();
  assert.equal(rig.released.length, 1, '只释放一次');
});

test('正常终态审阅也释放旧式单段占位，且等待同一 PR 的在途审阅结束', async t => {
  const rig = makeRig(t, { claimHolder: 'hub-pr-review-294' });
  rig.world.runs.push(rig.reviewRun(67185, 'VERDICT: CLEAN (P0=0 P1=0 P2=0)'));
  rig.world.runs.push({ id: 67191, rule: 'PR独立审阅', state: 'claimed', createdAt: new Date(T0).toISOString(), events: [{ type: 'chain.pr.review', subject: 'pr-294' }] });
  await rig.sweeper.sweep();
  assert.deepEqual(rig.released, [], '另一轮审阅仍在途时不能释放');
  rig.world.runs.pop();
  await rig.sweeper.sweep();
  assert.deepEqual(rig.released, ['hub-pr-review-294']);
  assert.equal(readClaimReleaseAudit(rig.root)[0].trigger, 'terminal-run');
});

test('历史对账：旧版误标 unknown、同一提交的 CHANGES 补派返工并回传，之后不再重复', async t => {
  const rig = makeRig(t);
  rig.world.runs.push(rig.reviewRun(67180, `${RUN_67180}VERDICT: CHANGES`));
  const state = rig.readState();
  state.reported['run-67180'] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'unknown' };
  rig.writeState(state);
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.reconciled, [294]);
  assert.deepEqual(res.reworked, [294]);
  assert.equal(rig.woken.length, 1);
  assert.equal(rig.readState().reported['run-67180'].verdict, 'changes');
  await rig.sweeper.sweep();
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 1);
  assert.equal(rig.woken.length, 1);
});

test('历史对账（#294）：结论审的是旧提交 7a5c901、PR 已到 080cdcb → 不按旧 findings 返工，对新提交重新审阅并释放旧占位', async t => {
  const rig = makeRig(t, { head: '7a5c901', claimHolder: 'hub-pr-review-294' });
  rig.world.head = '080cdcb';
  rig.world.runs.push(rig.reviewRun(67180, `${RUN_67180}VERDICT: CHANGES`, '7a5c901'));
  // 不预写 reviewHead：登记项仍停在旧提交 7a5c901，只有 GitHub 当前 head 是 080cdcb（升级后首轮巡检的真实状态）。
  const state = rig.readState();
  state.reported['run-67180'] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'unknown' };
  rig.writeState(state);
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.reconciled, [294]);
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 0, '旧提交的 findings 不派返工');
  const reviews = rig.posted.filter(e => e.type === 'chain.pr.review');
  assert.equal(reviews.length, 1);
  assert.equal(JSON.parse(reviews[0].detail).headSha, '080cdcb');
  assert.match(reviews[0].id, /:reconcile-67180$/);
  assert.deepEqual(rig.released, ['hub-pr-review-294']);
  assert.equal(rig.readState().reported['run-67180'].staleHead, '7a5c901');
  await rig.sweeper.sweep();
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.review').length, 1, '对账只做一次');
});

test('历史对账回归（PR #1262 审阅）：持久化 head=A、审阅事件不带 head、实际 head=B → 同一轮只对 B 派一次审阅，不按 A 返工', async t => {
  const rig = makeRig(t, { head: '7a5c901' });
  rig.world.head = '080cdcb';
  const run = rig.reviewRun(67180, `${RUN_67180}VERDICT: CHANGES`);
  run.events = [{ type: 'chain.pr.review', subject: 'pr-294', detail: JSON.stringify({ pr: 294 }) }];
  rig.world.runs.push(run);
  const state = rig.readState();
  state.reported['run-67180'] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'unknown' };
  rig.writeState(state);
  const res = await rig.sweeper.sweep();
  assert.deepEqual(res.reworked, []);
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 0, '不按旧提交 A 的 findings 返工');
  const reviews = rig.posted.filter(e => e.type === 'chain.pr.review');
  assert.equal(reviews.length, 1, '对账与自愈不得在同一轮各派一次审阅');
  assert.equal(JSON.parse(reviews[0].detail).headSha, '080cdcb');
  assert.equal(Object.values(rig.readState().prs)[0].reviewHead, '080cdcb');
  rig.clock.t += 24 * 3600_000;
  await rig.sweeper.sweep();
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.review').length, 1, '宽限期过后也不对 B 重复派审阅');
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 0);
});

test('历史对账：重放旧结论前查当前 head 失败 → 不重放、不标记完成，下轮查到后再对账', async t => {
  const rig = makeRig(t);
  let fail = true;
  rig.world.runs.push(rig.reviewRun(67180, `${RUN_67180}VERDICT: CHANGES`));
  const state = rig.readState();
  state.reported['run-67180'] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'unknown' };
  rig.writeState(state);
  const sweeper = createPrReviewSweeper({
    root: rig.root, now: () => rig.clock.t, log: () => {},
    readAudit: async () => [], readRules: async () => RULES, repoOf: async () => 'halfmoon82/tjfund',
    lookupPr: async () => { if (fail) throw new Error('gh 超时'); return { number: 294, headSha: rig.world.head }; },
    postEvent: async event => { rig.posted.push(event); },
    readRuns: async () => rig.world.runs,
    wake: async (id, text) => { rig.woken.push({ id, text }); },
  });
  const first = await sweeper.sweep();
  assert.deepEqual(first.reconciled, []);
  assert.equal(rig.posted.length, 0);
  assert.equal(rig.woken.length, 0);
  assert.ok(first.errors.some(e => /对账前查 PR 当前 head 失败/.test(e)));
  const kept = rig.readState().reported['run-67180'];
  assert.equal(kept.verdict, 'unknown');
  assert.notEqual(kept.reconciled, true);
  fail = false;
  const second = await sweeper.sweep();
  assert.deepEqual(second.reconciled, [294]);
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 1);
});

test('历史对账：已被后续轮次取代、仍认不出结论但不是最近一轮的旧记录只标记，不补动作', async t => {
  const rig = makeRig(t);
  rig.world.runs.push(rig.reviewRun(65000, `${RUN_67180}VERDICT: CHANGES`));
  rig.clock.t += 60_000;
  rig.world.runs.push(rig.reviewRun(65001, 'VERDICT: CLEAN 7a5c901'));
  rig.world.runs.push({ ...rig.reviewRun(64999, RUN_67180), finished_at: new Date(T0 - 60_000).toISOString() });
  const state = rig.readState();
  for (const id of [64999, 65000]) state.reported[`run-${id}`] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'unknown' };
  state.reported['run-65001'] = { at: T0, pr: 294, repo: 'halfmoon82/tjfund', verdict: 'clean' };
  rig.writeState(state);
  await rig.sweeper.sweep();
  assert.equal(rig.posted.filter(e => e.type === 'chain.pr.rework').length, 0);
  assert.equal(rig.woken.length, 0);
  const reported = rig.readState().reported;
  assert.equal(reported['run-65000'].reconciled, true);
  assert.equal(reported['run-64999'].reconciled, true);
});

test('ACP 分片聚合：新消息（messageId 变化或隔着工具调用）补换行，同一消息内原样拼接', () => {
  assert.equal(appendAgentChunk('…failure modes.', 'VERDICT: CHANGES', { newMessage: true }), '…failure modes.\nVERDICT: CHANGES');
  assert.equal(appendAgentChunk('VERDI', 'CT: CHANGES'), 'VERDICT: CHANGES');
  assert.equal(appendAgentChunk('', 'VERDICT: CHANGES', { newMessage: true }), 'VERDICT: CHANGES');
  assert.equal(appendAgentChunk('段落一\n', '段落二', { newMessage: true }), '段落一\n段落二');
});
