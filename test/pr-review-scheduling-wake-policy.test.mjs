import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SCHEDULING_HANDOFF_WAKE_VERDICTS, SWEEP_STATE_FILE, createPrReviewSweeper, recordRegisteredPr } from '../src/pr-review-sweep.mjs';

const T0 = Date.parse('2026-12-24T12:00:00.000Z');
const RULES = [
  { name: 'PR独立审阅', cwd: '/p', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: 'PR返工', cwd: '/p', when: { source: 'local', types: ['chain.pr.rework'] } },
];

function makePolicyRig(t, { sessionId = 'sess-author', liveSessions = null, round = 1, workerContinuationParent = null, schedulingIds = [] } = {}) {
  mkdirSync(path.resolve('.tmp'), { recursive: true });
  const root = mkdtempSync(path.resolve('.tmp/pr-wake-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  recordRegisteredPr(root, { repo: 'o/r', pr: 42, branch: 'feat/wake', session: sessionId, project: '/p', round, at: T0 - 60_000 });

  if (workerContinuationParent) {
    mkdirSync(path.join(root, 'console-worker-continuations'), { recursive: true });
    writeFileSync(path.join(root, 'console-worker-continuations', `${sessionId}.json`), JSON.stringify({
      scheduling: true, parentSession: workerContinuationParent, session: { sessionId: sessionId },
    }));
  }

  for (const sid of schedulingIds) {
    mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
    writeFileSync(path.join(root, 'console-sessions', `${sid}.json`), JSON.stringify({
      id: sid, kind: 'scheduling', project: '/p', endStatus: 'active',
    }));
  }

  const runs = [];
  const woken = [];
  const posted = [];
  const readState = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  const auditRows = () => {
    try { return readFileSync(path.join(root, 'pr-review-wakes.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); }
    catch { return []; }
  };
  const hubWakes = () => posted.filter(e => e.type === 'scheduling.message' && String(e.subject || '').startsWith('pr-review-wake-'));
  let failNextNormalWake = false;
  const options = {
    root, now: () => T0, log: () => {}, readAudit: async () => [], readRules: async () => RULES,
    readRuns: async () => runs, lookupPr: async () => ({ number: 42, headSha: 'sha1', repo: 'o/r' }),
    listSessions: liveSessions ? async () => liveSessions : null,
    wake: async (id, text) => {
      if (failNextNormalWake) { failNextNormalWake = false; throw new Error('timeout connection lost'); }
      woken.push({ id, text });
    },
    postEvent: async event => { posted.push(event); return { event: posted.length }; },
  };
  const sweep = () => createPrReviewSweeper(options).sweep();
  return {
    root, sweep, runs, woken, posted, readState, auditRows, hubWakes,
    pushRun: (summary, id = 1001) => { runs.push({ id, rule: 'PR独立审阅', state: 'done', summary, events: [{ subject: 'pr-42' }] }); },
    failNextWakeOnce: () => { failNextNormalWake = true; },
  };
}

test('普通作者会话回传保持原样：merged/changes/needs-owner/unparsed 均照常直达普通会话，不投 Hub 调度任务', async t => {
  const cases = [
    ['MERGED: #42', 1],
    ['VERDICT: CHANGES', 1],
    ['VERDICT: APPROVE-PENDING-CONFIRM', 1],
    ['测试还在跑，我等监视器的通知。', 1],
  ];
  for (const [summary, round] of cases) {
    const r = makePolicyRig(t, { sessionId: 'sess-author-normal', round });
    r.pushRun(summary);
    await r.sweep();
    assert.equal(r.woken.length, 1, `普通会话应收到回传：${summary}`);
    assert.equal(r.woken[0].id, 'sess-author-normal');
    assert.equal(r.hubWakes().length, 0, '普通会话回传不投 Hub 调度任务');
  }
});

test('普通作者会话瞬时失败重试语义不变', async t => {
  const r = makePolicyRig(t, { sessionId: 'sess-author-normal' });
  r.pushRun('MERGED: #42');
  r.failNextWakeOnce();
  const first = await r.sweep();
  assert.deepEqual(first.reported, []);
  await r.sweep();
  assert.equal(r.woken.length, 1);
  assert.equal(r.woken[0].id, 'sess-author-normal');
});

test('目标是调度会话时：merged、普通 changes、needs-owner、unparsed 均不发聊天也不投 Hub 任务，且不反复重试', async t => {
  const schedId = randomUUID();
  for (const [summary, label] of [
    ['MERGED: #42', 'merged'],
    ['VERDICT: CHANGES', 'changes'],
    ['VERDICT: APPROVE-PENDING-CONFIRM', 'needs-owner'],
    ['测试还在跑，我等监视器的通知。', 'unparsed'],
  ]) {
    const r = makePolicyRig(t, {
      sessionId: schedId,
      liveSessions: [{ id: schedId, kind: 'scheduling', status: 'idle', project: '/p' }],
    });
    r.pushRun(summary);
    const res = await r.sweep();
    assert.equal(r.woken.length, 0, `${label} 不得向调度会话发聊天唤醒`);
    assert.equal(r.hubWakes().length, 0, `${label} 不得回落投 Hub 调度任务`);
    assert.ok(res.reported.includes(42), `${label} 应正常落 reported 结案，避免无限重试`);
    const audit = r.auditRows().filter(row => row.verdict !== undefined);
    assert.ok(audit.some(row => row.channel === 'skipped'), `${label} 审计应记录跳过原因`);
    await r.sweep();
    assert.equal(r.woken.length, 0);
    assert.equal(r.hubWakes().length, 0);
  }
});

test('普通 changes 在调度会话名下跳过聊天，但链自身的自动返工投递照常触发', async t => {
  const schedId = randomUUID();
  const r = makePolicyRig(t, { sessionId: schedId, liveSessions: [{ id: schedId, kind: 'scheduling', status: 'idle' }] });
  r.pushRun('VERDICT: CHANGES');
  const res = await r.sweep();
  assert.ok(res.reworked.includes(42), '链自动返工事件必须照常投递');
  assert.equal(r.woken.length, 0);
  assert.equal(r.hubWakes().length, 0);
});

test('worker 登记的 PR 归并到父调度会话后，例行 merged 同样不塞父会话聊天', async t => {
  const schedId = randomUUID();
  const workerId = randomUUID();
  const r = makePolicyRig(t, { sessionId: workerId, workerContinuationParent: schedId, schedulingIds: [schedId] });
  r.pushRun('MERGED: #42');
  await r.sweep();
  assert.equal(r.woken.length, 0, '临时 worker 会话号与父调度会话都不收聊天');
  assert.equal(r.hubWakes().length, 0);

  // 停手接力在原始临时 worker 会话号名下也只投独立 Hub 任务、不碰 worker/父会话聊天
  const rb = makePolicyRig(t, { sessionId: workerId, workerContinuationParent: schedId, schedulingIds: [schedId] });
  rb.pushRun('BLOCKED: CI 故障');
  await rb.sweep();
  assert.equal(rb.woken.length, 0);
  assert.equal(rb.hubWakes().length, 1);
});

test('停手接力窄口：作者为调度会话时 blocked 不塞聊天，改投一次独立 pr-review-wake Hub 任务并去重', async t => {
  const schedId = randomUUID();
  const r = makePolicyRig(t, { sessionId: schedId, liveSessions: [{ id: schedId, kind: 'scheduling', status: 'idle' }] });
  r.pushRun('BLOCKED: CI 故障');
  const res = await r.sweep();
  assert.equal(r.woken.length, 0, 'blocked 也不得往调度会话塞聊天');
  assert.equal(r.hubWakes().length, 1, 'blocked 且无可用普通作者会话时应投一次独立 Hub 任务');
  const ev = r.hubWakes()[0];
  assert.equal(ev.subject, 'pr-review-wake-42');
  assert.equal(JSON.parse(ev.detail).project, '/p');
  assert.ok(res.reported.includes(42));
  await r.sweep();
  assert.equal(r.hubWakes().length, 1, '同一结论不得重复投 Hub 接力任务');
});

test('停手接力窄口：第 3 轮 CHANGES 耗尽（verdict=blocked）在调度会话名下走独立任务；over-limit 判定集合明确', async t => {
  const schedId = randomUUID();
  const r = makePolicyRig(t, { sessionId: schedId, round: 3, schedulingIds: [schedId] });
  r.pushRun('VERDICT: CHANGES');
  await r.sweep();
  assert.equal(r.woken.length, 0);
  assert.equal(r.hubWakes().length, 1, '第 3 轮仍 CHANGES 触发 blocked 接力');
});

test('原作者为普通会话但已关闭/不可用：非停手结论不回落别的调度会话，停手结论只投独立 Hub 任务', async t => {
  const normalGone = randomUUID();
  const otherSched = randomUUID();
  const live = [
    { id: normalGone, kind: 'normal', status: 'closed' },
    { id: otherSched, kind: 'scheduling', status: 'idle', project: '/p', updatedAt: '2026-12-24T11:00:00Z' },
  ];
  const merged = makePolicyRig(t, { sessionId: normalGone, liveSessions: live });
  merged.pushRun('MERGED: #42');
  await merged.sweep();
  assert.equal(merged.woken.length, 0, '不得回落到其他活跃调度会话发聊天');
  assert.equal(merged.hubWakes().length, 0, 'merged 作者会话已关时不再派 Hub 调度任务');

  const blocked = makePolicyRig(t, { sessionId: normalGone, liveSessions: live });
  blocked.pushRun('BLOCKED: CI 故障');
  await blocked.sweep();
  assert.equal(blocked.woken.length, 0, '停手接力也只走独立任务，不走会话聊天');
  assert.equal(blocked.hubWakes().length, 1);
});

test('停手接力窄口 verdict 集合严格限定：不含 merged/changes/needs-owner/unparsed/rework-empty/clean', () => {
  for (const v of ['blocked', 'over-limit-changes', 'review-stuck', 'merge-stuck']) {
    assert.ok(SCHEDULING_HANDOFF_WAKE_VERDICTS.has(v), v);
  }
  for (const v of ['merged', 'changes', 'needs-owner', 'unparsed', 'rework-empty', 'clean', 'unknown', undefined]) {
    assert.equal(SCHEDULING_HANDOFF_WAKE_VERDICTS.has(v), false, String(v));
  }
});
