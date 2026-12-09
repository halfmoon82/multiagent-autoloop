// 收口巡检分流（closeout-gating）：按会话类型分流、普通会话只查自己留下的事项、静默 30 分钟才催。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { makeRepo, sh } from './helpers-git.mjs';
import {
  AUDIT_FILE, CHECK_WINDOW_MS, CLOSEOUT_QUIET_MS, createSessionCloseoutScanner, dagRunsComplete, filterOwnedItems, readSessionDagRuns, sessionOwnership,
  trackSessionTransitions,
} from '../src/session-closeout.mjs';
import { STALL_GRACE_MS, detectStall } from '../src/closeout-stall.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const OTHER = '99999999-2222-4333-8444-555555555555';
const T0 = Date.parse('2026-12-04T10:00:00Z');
const MIN = 60_000;
const session = (over = {}) => ({ id: SID, kind: 'normal', status: 'idle', busy: false, project: 'demo', cwd: '/nope', createdAt: '2026-12-04T09:00:00Z', updatedAt: '2026-12-04T09:30:00Z', ...over });
const auditRow = (command, over = {}) => JSON.stringify({ via: 'policy', at: '2026-12-04T09:10:00Z', kind: 'normal', project: '/repo', session: SID, toolKind: 'execute', command, decision: 'allowed', ...over });

function fake(over = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-gating-'));
  const sent = []; const posted = [];
  let sessions = [session({ busy: true, status: 'running' })];
  const clock = { t: T0 };
  const scanner = createSessionCloseoutScanner({
    root, now: () => clock.t, log: () => {},
    listSessions: async () => sessions,
    sendMessage: async (id, text) => { sent.push({ id, text }); },
    postEvent: async event => { posted.push(event); },
    collectItems: async () => [{ kind: 'followup', key: 'f1', evidence: '到期 followup' }],
    ...over,
  });
  return { root, scanner, sent, posted, clock, setSessions: value => { sessions = value; } };
}

// busy→idle 后推进 offset 毫秒扫描一次。
async function idleThenScan(f, offset, over = {}) {
  await f.scanner.scan(); // 基线（busy）
  f.setSessions([session(over)]); await f.scanner.scan(); // busy→idle，idleSince = T0
  f.clock.t = T0 + offset;
  return f.scanner.scan();
}

test('静默窗口：busy→idle 后 29 分 59 秒不催，30 分整催；窗口为 [idleSince+30 分, idleSince+30 分+CHECK_WINDOW]', () => {
  assert.equal(CLOSEOUT_QUIET_MS, 30 * MIN);
  let r = trackSessionTransitions([session({ busy: true, status: 'running' })], {}, T0 - 1000);
  r = trackSessionTransitions([session()], r.state, T0);
  assert.deepEqual(r.due, [], '刚进入待命不核查');
  assert.deepEqual(trackSessionTransitions([session()], r.state, T0 + 30 * MIN - 1000).due, [], '29 分 59 秒不核查');
  assert.deepEqual(trackSessionTransitions([session()], r.state, T0 + 30 * MIN).due.map(s => s.id), [SID], '30 分整开始核查');
  assert.deepEqual(trackSessionTransitions([session()], r.state, T0 + 30 * MIN + CHECK_WINDOW_MS).due.map(s => s.id), [SID], '窗口末端仍核查');
  assert.deepEqual(trackSessionTransitions([session()], r.state, T0 + 30 * MIN + CHECK_WINDOW_MS + 1).due, [], '超出窗口不再核查');
});

test('静默窗口（扫描器 fake 时钟）：29 分 59 秒不催、30 分整催', async () => {
  const early = fake();
  await idleThenScan(early, 30 * MIN - 1000);
  assert.equal(early.sent.length, 0, '29 分 59 秒不催');
  const onTime = fake();
  await idleThenScan(onTime, 30 * MIN);
  assert.equal(onTime.sent.length, 1, '30 分整催');
});

test('静默期间出现用户消息：idleSince 随下一次 busy→idle 重置，重新计满 30 分钟', async () => {
  const f = fake();
  await f.scanner.scan();
  f.setSessions([session()]); await f.scanner.scan(); // idleSince = T0
  f.clock.t = T0 + 20 * MIN;
  f.setSessions([session({ busy: true, status: 'running', updatedAt: '2026-12-04T10:20:00Z' })]); await f.scanner.scan(); // 主人发了消息
  f.clock.t = T0 + 25 * MIN;
  f.setSessions([session({ updatedAt: '2026-12-04T10:25:00Z' })]); await f.scanner.scan(); // 又进入待命
  f.clock.t = T0 + 31 * MIN; await f.scanner.scan();
  assert.equal(f.sent.length, 0, '从最初待命算已满 30 分，但期间有用户消息，不催');
  f.clock.t = T0 + 55 * MIN; await f.scanner.scan();
  assert.equal(f.sent.length, 1, '从最近一次待命起满 30 分才催');
});

test('设计会话：跳过核查与太监检测，回放无催办', async () => {
  const stalled = { messages: [{ role: 'user', text: '继续', at: '2026-12-04T09:20:00Z' }, { role: 'agent', text: '接下来我合并 PR。', at: '2026-12-04T09:30:00Z' }] };
  const f = fake();
  const r = await idleThenScan(f, 31 * MIN, { kind: 'design', ...stalled });
  f.clock.t += 60 * MIN; await f.scanner.scan();
  assert.equal(f.sent.length, 0);
  assert.deepEqual(r.checked, []);
});

test('调度会话：只在它派发的 DAG run 全部完成后核查；没派发过或对应关系查不到不核查', async () => {
  const runs = { value: null };
  const make = () => fake({ resolveDagRuns: async () => runs.value });
  let f = make();
  await idleThenScan(f, 31 * MIN, { kind: 'scheduling' });
  assert.equal(f.sent.length, 0, '对应关系查不到（null）不核查');
  runs.value = [];
  f = make(); await idleThenScan(f, 31 * MIN, { kind: 'scheduling' });
  assert.equal(f.sent.length, 0, '没派发过 DAG 不核查');
  runs.value = [{ runId: 'r1', status: 'done' }, { runId: 'r2', status: 'running' }];
  f = make(); await idleThenScan(f, 31 * MIN, { kind: 'scheduling' });
  assert.equal(f.sent.length, 0, 'DAG 未全部完成不核查');
  runs.value = [{ runId: 'r1', status: 'done' }, { runId: 'r2', status: 'done' }];
  f = make(); await idleThenScan(f, 31 * MIN, { kind: 'scheduling' });
  assert.equal(f.sent.length, 1, '全部完成才核查');
  const broken = fake({ resolveDagRuns: async () => { throw new Error('dag-runs 读不到'); } });
  const r = await idleThenScan(broken, 31 * MIN, { kind: 'scheduling' });
  assert.equal(broken.sent.length, 0, '读不到按不核查处理');
  assert.ok(r.errors.some(e => /dag-runs 读不到/.test(e)), '只记错误不抛出');
});

test('调度会话默认对应关系：dag-runs 根 run 记有本会话 id 才算它派发的；没有记录不核查', async () => {
  const f = fake();
  mkdirSync(path.join(f.root, 'dag-runs'));
  writeFileSync(path.join(f.root, 'dag-runs', 'dagrun-a.json'), JSON.stringify({ runId: 'dagrun-a', nodeId: '__root__', status: 'done' }));
  await idleThenScan(f, 31 * MIN, { kind: 'scheduling' });
  assert.equal(f.sent.length, 0, '根 run 没记派发会话：对应关系查不到，不核查');
  const g = fake();
  mkdirSync(path.join(g.root, 'dag-runs'));
  writeFileSync(path.join(g.root, 'dag-runs', 'dagrun-b.json'), JSON.stringify({ runId: 'dagrun-b', nodeId: '__root__', status: 'done', sessionId: SID }));
  await idleThenScan(g, 31 * MIN, { kind: 'scheduling' });
  assert.equal(g.sent.length, 1, '记了本会话且已完成：核查');
  assert.equal(dagRunsComplete([{ status: 'queued' }]), false);
  assert.equal(dagRunsComplete([]), false);
  assert.equal(dagRunsComplete([{ status: 'done' }]), true);
});

// 真实根 run 记录格式（取自运行目录 dag-runs/dagrun-mx8hf77a-1c741b19.json 的字段，节点从简）：不带派发会话 id，
// 只有 project 与 createdAt；控制器在全部节点 accepted 后才把 status 置为 done，其间一直是 queued。
const realRoot = (over = {}) => ({
  schema: 1, runId: 'dagrun-mx8hf77a-1c741b19', project: '/repo/auto', planId: '2026-12-04-session-flow-notify', nodeId: '__root__', role: 'dev',
  generation: 1, attempt: 1, status: 'queued', slot: null, failures: 0, outcome: null, prs: [],
  nodes: [{ id: 'closeout-gating', status: 'planned' }], remoteUrl: 'https://github.com/o/r.git', baseBranch: 'main',
  createdAt: '2026-12-04T10:30:00.000Z', updatedAt: '2026-12-04T10:40:00.000Z',
  publish: { nodes: { 'closeout-gating': { state: 'dev', slot: 5 } } }, ...over,
});
const writeRun = (root, run) => {
  mkdirSync(path.join(root, 'dag-runs'), { recursive: true });
  writeFileSync(path.join(root, 'dag-runs', `${run.runId}.json`), JSON.stringify(run));
};
const schedSession = (over = {}) => ({ kind: 'scheduling', project: '/repo/auto', cwd: '/repo/auto', createdAt: '2026-12-04T10:00:00.000Z', ...over });

test('调度会话默认对应关系（真实记录格式）：同项目、会话创建后建的根 run 算它派发的；未完成不核查，done 才核查', async () => {
  const running = fake(); writeRun(running.root, realRoot());
  await idleThenScan(running, 31 * MIN, schedSession());
  assert.equal(running.sent.length, 0, '真实格式根 run 仍 queued（DAG 未完成）：不核查');
  const done = fake(); writeRun(done.root, realRoot({ status: 'done' }));
  await idleThenScan(done, 31 * MIN, schedSession());
  assert.equal(done.sent.length, 1, '真实格式根 run 已 done：核查');
});

test('调度会话默认对应关系：别的项目、会话创建前、会话关闭后、记着别的会话 id 的根 run 都不算', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-dagmap-'));
  writeRun(root, realRoot({ runId: 'other-project', project: '/repo/else', status: 'done' }));
  writeRun(root, realRoot({ runId: 'before', createdAt: '2026-12-04T09:59:59.000Z', status: 'done' }));
  writeRun(root, realRoot({ runId: 'after-close', createdAt: '2026-12-04T12:00:00.000Z', status: 'done' }));
  writeRun(root, realRoot({ runId: 'someone-else', sessionId: OTHER, status: 'done' }));
  writeRun(root, { ...realRoot({ runId: 'node-run', status: 'done' }), nodeId: 'closeout-gating' });
  const s = { id: SID, ...schedSession({ closedAt: '2026-12-04T11:00:00.000Z' }) };
  assert.equal(readSessionDagRuns(root, s), null, '都不算本会话派发：对应关系查不到');
  writeRun(root, realRoot({ runId: 'mine', status: 'queued' }));
  assert.deepEqual(readSessionDagRuns(root, s), [{ runId: 'mine', status: 'queued' }]);
  writeRun(root, realRoot({ runId: 'explicit', project: '/repo/else', createdAt: '2026-12-01T00:00:00.000Z', sessionId: SID, status: 'done' }));
  assert.deepEqual(readSessionDagRuns(root, s).map(run => run.runId).sort(), ['explicit', 'mine'], '记着本会话 id 的根 run 照旧算');
  assert.deepEqual(readSessionDagRuns(root, { id: SID, kind: 'scheduling' }).map(run => run.runId), ['explicit'], '会话缺项目或创建时间时只认显式 id');
  assert.deepEqual(readSessionDagRuns(root, SID).map(run => run.runId), ['explicit'], '只传会话 id 时同样只认显式 id');
  assert.equal(readSessionDagRuns(path.join(root, 'missing'), s), null, '目录读不到返回 null');
});

test('调度会话接手先前的活跃 DAG：即使有其他已完成 DAG 也不得巡检', async () => {
  const f = fake();
  writeRun(f.root, realRoot({ runId: 'old-active', createdAt: '2026-12-04T09:00:00.000Z' }));
  writeRun(f.root, realRoot({ runId: 'new-done', status: 'done' }));
  await idleThenScan(f, 31 * MIN, schedSession());
  assert.equal(f.sent.length, 0);
  assert.equal(dagRunsComplete(readSessionDagRuns(f.root, { id: SID, ...schedSession() })), false);
});

test('大量节点记录不能挤掉未完成根 run', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-dagmap-'));
  writeRun(root, realRoot({ runId: 'old-active' }));
  for (let i = 0; i < 60; i++) writeRun(root, realRoot({ runId: `node-${i}`, nodeId: `node-${i}`, status: 'done' }));
  writeRun(root, realRoot({ runId: 'new-done', status: 'done' }));
  assert.equal(dagRunsComplete(readSessionDagRuns(root, { id: SID, ...schedSession() })), false);
});

test('调度会话接手其他会话创建的同项目活跃 DAG，别的项目与旧终态不干扰', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-dagmap-'));
  writeRun(root, realRoot({ runId: 'done', status: 'done' }));
  writeRun(root, realRoot({ runId: 'elsewhere', project: '/repo/else', sessionId: OTHER }));
  writeRun(root, realRoot({ runId: 'cancelled', sessionId: OTHER, status: 'cancelled' }));
  const s = { id: SID, ...schedSession() };
  assert.equal(dagRunsComplete(readSessionDagRuns(root, s)), true);
  writeRun(root, realRoot({ runId: 'adopted', sessionId: OTHER, createdAt: '2026-12-04T09:00:00.000Z' }));
  assert.equal(dagRunsComplete(readSessionDagRuns(root, s)), false);
});

test('DAG 记录损坏时不能凭其他已完成记录认定调度主线已完成', async () => {
  const f = fake();
  writeRun(f.root, realRoot({ runId: 'done', status: 'done' }));
  writeFileSync(path.join(f.root, 'dag-runs', 'broken.json'), '{');
  await idleThenScan(f, 31 * MIN, schedSession());
  assert.equal(f.sent.length, 0);
  assert.equal(readSessionDagRuns(f.root, { id: SID, ...schedSession() }), null);
});

test('太监检测同口径：空闲不满 30 分钟不催，30 分整催', () => {
  assert.equal(STALL_GRACE_MS, 30 * MIN);
  const at = '2026-12-04T09:30:00Z';
  const view = { status: 'idle', busy: false, messages: [{ role: 'user', text: '继续', at: '2026-12-04T09:20:00Z' }, { role: 'agent', text: '接下来我先读占位逻辑，然后合并 PR。', at }] };
  assert.equal(detectStall(view, { now: Date.parse(at) + 30 * MIN - 1000 }), null, '29 分 59 秒不催');
  assert.ok(detectStall(view, { now: Date.parse(at) + 30 * MIN }), '30 分整催');
});

test('归属解析：从权限审计取本会话的 git push / gh pr create / git worktree add / checkout -b', () => {
  const audit = [
    auditRow('cd /repo && git push -u origin feat/mine 2>&1 | tail -1'),
    auditRow('git push origin HEAD:refs/heads/feat/pushed-via-refspec'),
    auditRow('gh pr create --base main --head feat/pr-head --title "x"'),
    auditRow('git worktree add .worktrees/w1 -b feat/wt origin/main'),
    auditRow('git -C /repo checkout -b feat/local'),
    auditRow('git push origin feat/denied', { decision: 'denied' }),
    auditRow('git push origin feat/someone-else', { session: OTHER }),
    auditRow('git push origin --delete feat/old'),
  ].map(line => JSON.parse(line));
  const owned = sessionOwnership(audit, SID, { cwd: '/repo' });
  assert.deepEqual([...owned.branches].sort(), ['feat/local', 'feat/mine', 'feat/pr-head', 'feat/pushed-via-refspec', 'feat/wt']);
  assert.deepEqual([...owned.worktrees], [path.resolve('/repo', '.worktrees/w1')]);
  assert.equal(sessionOwnership(audit, 'nobody').branches.size, 0);
});

test('归属过滤：未推送/台账只留本会话分支，worktree 按分支或路径；followup 与停摆照留', () => {
  const owned = { branches: new Set(['feat/mine']), worktrees: new Set(['/repo/.worktrees/w1']) };
  const items = [
    { kind: 'unpushed', key: 'feat/mine:a', branch: 'feat/mine' },
    { kind: 'unpushed', key: 'main:b', branch: 'main' },
    { kind: 'ledger', key: 'pr-593', branch: 'fix/other' },
    { kind: 'ledger', key: 'pr-700', branch: 'feat/mine' },
    { kind: 'ledger', key: 'pr-701' },
    { kind: 'worktree', key: 'x', branch: 'fix/other', path: '/repo/.worktrees/w1' },
    { kind: 'worktree', key: 'y', branch: 'fix/other', path: '/repo/.worktrees/w2' },
    { kind: 'followup', key: 'f' },
  ];
  assert.deepEqual(filterOwnedItems(items, owned).map(i => i.key), ['feat/mine:a', 'pr-700', 'x', 'f']);
});

test('普通会话只查自己的事项：PR #593 与 #596 的台账欠账不会催到不相关的普通会话', async () => {
  const { project } = makeRepo();
  mkdirSync(path.join(project, 'docs'));
  writeFileSync(path.join(project, 'docs', 'fix-ledger.jsonl'), `${JSON.stringify({ id: 'fix-x-1', source: { pr: 1 } })}\n`);
  sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'ledger'); sh(project, 'push', '-q', 'origin', 'main');
  const merged = [
    { number: 593, title: 'feat: 别人的', headRefName: 'feat/dag-x-593', mergedAt: '2026-12-04T09:40:00Z', files: [{ path: 'src/a.mjs' }] },
    { number: 596, title: 'fix: 也是别人的', headRefName: 'fix/y-596', mergedAt: '2026-12-04T09:41:00Z', files: [{ path: 'src/b.mjs' }] },
  ];
  const run = async audit => {
    const f = fake({ collectItems: null, listMergedPrs: async () => merged, listOpenPrs: async () => [] });
    writeFileSync(path.join(f.root, AUDIT_FILE), audit.join('\n') + '\n');
    await idleThenScan(f, 31 * MIN, { cwd: project });
    return f;
  };
  const prd = await run([auditRow('git status', { project })]);
  assert.equal(prd.sent.length, 0, 'PRD 讨论会话没推过任何分支：仓库里别人的欠账不算它的');
  const author = await run([auditRow('git push -u origin fix/y-596', { project }), auditRow('gh pr create --head fix/y-596 --title t', { project })]);
  assert.equal(author.sent.length, 1, '真作者照常被催');
  assert.match(author.sent[0].text, /#596/);
  assert.doesNotMatch(author.sent[0].text, /#593/, '不夹带别人的欠账');
});

test('审计日志读取失败只记错误不抛出，且不退回整仓库核查', async () => {
  const { project } = makeRepo();
  sh(project, 'checkout', '-qb', 'feat/x'); sh(project, 'push', '-q', '-u', 'origin', 'feat/x');
  writeFileSync(path.join(project, 'x.txt'), 'x\n'); sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'x');
  const f = fake({ collectItems: null, listMergedPrs: async () => [], listOpenPrs: async () => [], readAudit: () => { throw new Error('审计坏了'); } });
  const r = await idleThenScan(f, 31 * MIN, { cwd: project });
  assert.equal(f.sent.length, 0, '归属证据取不到：宁可少催');
  assert.ok(r.errors.some(e => /审计坏了/.test(e)));
});

test('普通会话自己推过的分支有未推送提交：照常催', async () => {
  const { project } = makeRepo();
  sh(project, 'checkout', '-qb', 'feat/mine'); sh(project, 'push', '-q', '-u', 'origin', 'feat/mine');
  writeFileSync(path.join(project, 'm.txt'), 'm\n'); sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'mine');
  sh(project, 'checkout', '-qb', 'feat/theirs'); sh(project, 'push', '-q', '-u', 'origin', 'feat/theirs');
  writeFileSync(path.join(project, 't.txt'), 't\n'); sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'theirs');
  const f = fake({ collectItems: null, listMergedPrs: async () => [], listOpenPrs: async () => [] });
  writeFileSync(path.join(f.root, AUDIT_FILE), `${auditRow('git push -u origin feat/mine', { project })}\n`);
  await idleThenScan(f, 31 * MIN, { cwd: project });
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /feat\/mine/);
  assert.doesNotMatch(f.sent[0].text, /feat\/theirs/);
});
