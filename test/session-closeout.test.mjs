import { fixtureProject } from './session-project-fixture.mjs';
// 会话收口扫描器（无模型）：busy→idle 会话核查机器痕迹，事项 ID 去重，session.closeout 留审计 + 会话消息直达唤醒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeRepo, sh } from './helpers-git.mjs';
import {
  CHECK_WINDOW_MS, CLOSEOUT_MARKER, CLOSEOUT_REPORT_MARKER, MAX_MESSAGE_CHARS, MAX_NUDGES, NUDGE_FILE, RENUDGE_INTERVAL_MS,
  buildCloseoutMessage, buildEscalationEvent, checkLedgerGaps, checkMergedWorktrees, checkUnpushedCommits,
  pendingLedgerPrFor, readRemoteLedgerEntries, repoScope,
  closeoutItemId, createSessionCloseoutScanner, refreshOriginMain, decideCloseoutAction, isCloseoutNudge, isCloseoutReport, trackSessionTransitions,
} from '../src/session-closeout.mjs';
import { STALL_EVENT_GRACE_MS, STALL_GRACE_MS, detectStall, replyBody } from '../src/closeout-stall.mjs';
const trackRaw = trackSessionTransitions;
// 收口分流（closeout-gating）另有专门用例：这里的扫描器用例关掉静默期、调度会话视作所派 DAG 已全部完成，只测各自的核查与催办纪律。
const GATE_OFF = { quietMs: 0, resolveDagRuns: async () => [{ runId: 'r', status: 'done' }] };
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { HubSchedulingSessionAdapter } from '../src/hub-scheduling-session.mjs';
import { buildSessionReplyNotification } from '../mobile/src/features/notifications/contract.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const T0 = Date.parse('2026-12-02T10:00:00Z');
const session = (over = {}) => ({ id: SID, kind: 'scheduling', status: 'idle', busy: false, project: 'demo', cwd: '/nope', createdAt: '2026-12-02T09:00:00Z', updatedAt: '2026-12-02T09:30:00Z', ...over });
const commit = (repo, name) => { writeFileSync(path.join(repo, name), `${name}\n`); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', `add ${name}`); return sh(repo, 'rev-parse', 'HEAD'); };

test('状态跟踪：首次见到只记基线；busy→idle 或空闲期间有新活动才算收口时机；窗口内持续核查', () => {
  // 静默期（30 分钟）另见 closeout-stall.test.mjs；这里关掉静默期，只测忙闲转换与窗口。
  const trackSessionTransitions = (list, st, at) => trackRaw(list, st, at, { quietMs: 0 });
  let state = {};
  let r = trackSessionTransitions([session({ busy: true, status: 'running' })], state, T0);
  assert.deepEqual(r.due, [], '首次见到不触发（避免上线即催全部旧会话）');
  state = r.state;
  r = trackSessionTransitions([session({ busy: true, status: 'running' })], state, T0 + 1000);
  assert.deepEqual(r.due, [], '仍在忙不触发');
  r = trackSessionTransitions([session()], r.state, T0 + 2000);
  assert.deepEqual(r.due.map(s => s.id), [SID], 'busy→idle 触发');
  assert.equal(r.state.sessions[SID].idleSince, T0 + 2000);
  r = trackSessionTransitions([session()], r.state, T0 + 3000);
  assert.deepEqual(r.due.map(s => s.id), [SID], '窗口内每轮复查（靠事项去重防重复催）');
  r = trackSessionTransitions([session()], r.state, T0 + 2000 + CHECK_WINDOW_MS + 1);
  assert.deepEqual(r.due, [], '超出核查窗口不再查');
  r = trackSessionTransitions([session({ updatedAt: '2026-12-02T11:00:00Z' })], r.state, T0 + 2 * CHECK_WINDOW_MS);
  assert.deepEqual(r.due.map(s => s.id), [SID], '两次扫描之间跑完一轮（updatedAt 变化）同样算 busy→idle');
  r = trackSessionTransitions([session({ status: 'closed' })], r.state, T0 + 2 * CHECK_WINDOW_MS + 1);
  assert.deepEqual(r.due, [], '已关闭会话不查');
  r = trackSessionTransitions([], r.state, T0);
  assert.deepEqual(r.state.sessions, {}, '已不在册的会话从状态里清掉');
});

test('未推送提交：本地提交不 push 列出分支与提交号；push 后清零', async () => {
  const { project } = makeRepo();
  assert.deepEqual(await checkUnpushedCommits({ cwd: project }), []);
  const sha = commit(project, 'a.txt');
  const items = await checkUnpushedCommits({ cwd: project });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'unpushed');
  assert.match(items[0].key, new RegExp(`main:${sha}`));
  assert.match(items[0].evidence, new RegExp(sha.slice(0, 7)));
  assert.match(items[0].evidence, /领先上游 1 个提交/);
  sh(project, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await checkUnpushedCommits({ cwd: project }), []);
  // push 时没带 -u：没配上游但有同名 origin/<分支>，同样按它比较。
  sh(project, 'checkout', '-qb', 'feat/x');
  sh(project, 'push', '-q', 'origin', 'feat/x');
  const sha2 = commit(project, 'b.txt');
  assert.deepEqual((await checkUnpushedCommits({ cwd: project })).map(i => i.key), [`feat/x:${sha2}`]);
  // 从没推过、也没有远端同名分支的本地分支不算欠账（可能是草稿）。
  sh(project, 'checkout', '-qb', 'draft');
  commit(project, 'c.txt');
  assert.deepEqual((await checkUnpushedCommits({ cwd: project })).map(i => i.key), [`feat/x:${sha2}`]);
});

test('未推送提交（审阅 P2 回归）：上游是另一个名字的分支（如 origin/main）且已 squash 合并，不算未推送', async () => {
  const { project } = makeRepo();
  sh(project, 'push', '-q', 'origin', 'main');
  // git checkout -b x origin/main：上游被配成 origin/main。
  sh(project, 'checkout', '-qb', 'fix/merged', 'origin/main');
  sh(project, 'config', 'branch.fix/merged.remote', 'origin');
  sh(project, 'config', 'branch.fix/merged.merge', 'refs/heads/main');
  commit(project, 'merged.txt');
  // 分支已推到同名远端并 squash 合并进 main，随后远端分支被删（本地只剩上游 origin/main）。
  sh(project, 'push', '-q', 'origin', 'fix/merged');
  sh(project, 'checkout', '-q', 'main');
  sh(project, 'merge', '-q', '--squash', 'fix/merged');
  sh(project, 'commit', '-qm', 'squash fix/merged (#300)');
  sh(project, 'push', '-q', 'origin', 'main');
  sh(project, 'push', '-q', 'origin', '--delete', 'fix/merged');
  assert.equal(sh(project, 'rev-parse', '--abbrev-ref', 'fix/merged@{upstream}'), 'origin/main');
  assert.deepEqual(await checkUnpushedCommits({ cwd: project }), [], '上游名不同的分支不和它比较');
  // 同名远端分支还在、本地领先它：照常列出（真欠账）。
  sh(project, 'checkout', '-qb', 'feat/y', 'origin/main');
  sh(project, 'push', '-q', '-u', 'origin', 'feat/y');
  sh(project, 'config', 'branch.feat/y.merge', 'refs/heads/main'); // 上游被改成 main，也按同名远端比较
  const sha = commit(project, 'y.txt');
  assert.deepEqual((await checkUnpushedCommits({ cwd: project })).map(i => i.key), [`feat/y:${sha}`]);
  // 已随 merged PR 合并的分支（headRefName）即使同名远端还在也不催 push。
  assert.deepEqual(await checkUnpushedCommits({ cwd: project, mergedPrs: [{ number: 9, headRefName: 'feat/y' }] }), []);
});

test('状态跟踪（审阅 P3）：unknown（发出一轮、尚未对账）按忙处理，不催', () => {
  const trackSessionTransitions = (list, st, at) => trackRaw(list, st, at, { quietMs: 0 });
  let r = trackSessionTransitions([session({ status: 'idle' })], {}, T0);
  r = trackSessionTransitions([session({ status: 'unknown', updatedAt: '2026-12-02T09:31:00Z' })], r.state, T0 + 1000);
  assert.deepEqual(r.due, [], 'unknown 期间不当空闲');
  r = trackSessionTransitions([session({ status: 'idle', updatedAt: '2026-12-02T09:31:00Z' })], r.state, T0 + 2000);
  assert.deepEqual(r.due.map(s => s.id), [SID], 'unknown→idle 照常触发');
});

test('仓库级欠账（审阅 P3）：同一仓库的同一事项只催一次，不分摊到每个结束一轮的会话', async () => {
  const other = '99999999-2222-4333-8444-555555555555';
  const f = fakeScanner({ collectItems: async () => [{ kind: 'ledger', key: 'pr-9', scope: 'repo:/r', evidence: 'PR #9 缺条目' }] });
  f.setSessions([session({ busy: true }), session({ id: other, busy: true })]); await f.scanner.scan();
  f.setSessions([session(), session({ id: other, busy: true })]); f.clock.t += 60_000; await f.scanner.scan();
  f.setSessions([session(), session({ id: other })]); f.clock.t += 60_000; await f.scanner.scan();
  assert.deepEqual(f.sent.map(s => s.id), [SID], '另一个会话不再收到同一仓库旧欠账');
  assert.equal(closeoutItemId(SID, { kind: 'ledger', key: 'pr-9', scope: 'repo:/r' }), closeoutItemId(other, { kind: 'ledger', key: 'pr-9', scope: 'repo:/r' }));
  assert.match(f.sent[0].text, /项目/);
});

test('台账缺条目（审阅 P3）：格式校验没过但能解析、写明了 PR 的行也算有条目', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-ledger-'));
  mkdirSync(path.join(root, 'docs'));
  writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), [JSON.stringify({ id: 'fix-loose-601', title: '缺字段' }), JSON.stringify({ title: '见 #602' }), '{not json #603'].join('\n') + '\n');
  const prs = [601, 602, 603].map(number => ({ number, title: `pr ${number}`, mergedAt: '2026-12-02T09:40:00Z' }));
  assert.deepEqual(checkLedgerGaps({ cwd: root, mergedPrs: prs, since: '2026-12-02T09:00:00Z' }).map(i => i.key), ['pr-603']);
});

test('台账缺条目：补台账的 PR 本身不算缺条目（只改 docs/ 且含台账文件才豁免）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-ledger-self-'));
  mkdirSync(path.join(root, 'docs'));
  writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), JSON.stringify({ id: 'fix-x-701', source: { pr: 701 } }) + '\n');
  const merged = { mergedAt: '2026-12-02T09:40:00Z' };
  const prs = [
    { number: 701, title: 'fix: 有台账', ...merged, files: [{ path: 'src/a.mjs' }] },
    { number: 702, title: 'docs(ledger): 补登 #701', ...merged, files: [{ path: 'docs/fix-ledger.jsonl' }] },
    { number: 703, title: 'docs: 只改计划文档', ...merged, files: [{ path: 'docs/dag-plans/x.json' }] },
    { number: 704, title: 'docs(ledger): 顺手带代码', ...merged, files: [{ path: 'docs/fix-ledger.jsonl' }, { path: 'src/b.mjs' }] },
    { number: 705, title: 'docs(ledger): 没测出文件清单', ...merged },
  ];
  assert.deepEqual(checkLedgerGaps({ cwd: root, mergedPrs: prs, since: '2026-12-02T09:00:00Z' }).map(i => i.key), ['pr-703', 'pr-704', 'pr-705']);
});

test('残留 worktree：分支有 merged PR 的列出（带 PR 号与路径）；未合并分支、主工作区不列', async () => {
  const { project } = makeRepo();
  sh(project, 'worktree', 'add', '-q', path.join(project, '.worktrees', 'done'), '-b', 'feat/done');
  sh(project, 'worktree', 'add', '-q', path.join(project, '.worktrees', 'wip'), '-b', 'feat/wip');
  commit(path.join(project, '.worktrees', 'wip'), 'wip.txt');
  const items = await checkMergedWorktrees({ cwd: project, mergedPrs: [{ number: 7, headRefName: 'feat/done' }, { number: 8, headRefName: 'main' }] });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, 'worktree');
  assert.match(items[0].key, /^feat\/done:/);
  assert.match(items[0].evidence, /#7/);
  assert.match(items[0].evidence, /\.worktrees\/done/);
});

const fakeScanner = (over = {}) => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-scan-'));
  const sent = []; const posted = []; const logs = [];
  let sessions = [session({ busy: true, status: 'running' })];
  let items = [{ kind: 'unpushed', key: 'main:abc', evidence: 'main 领先上游 origin/main 1 个提交：abc1234 add a' }];
  const clock = { t: T0 };
  const scanner = createSessionCloseoutScanner({
    root, now: () => clock.t, log: line => logs.push(line), ...GATE_OFF,
    listSessions: async () => sessions,
    sendMessage: async (id, text) => { sent.push({ id, text }); },
    postEvent: async event => { posted.push(event); },
    collectItems: async () => items,
    ...over,
  });
  return { root, scanner, sent, posted, logs, clock, setSessions: v => { sessions = v; }, setItems: v => { items = v; } };
};

test('扫描：busy→idle 有欠账→投 session.closeout 审计事件并直达会话；重复扫描不重复催；状态变化再催', async () => {
  const f = fakeScanner();
  await f.scanner.scan();
  assert.equal(f.sent.length, 0, '首轮只建基线');
  f.setSessions([session()]); f.clock.t += 60_000;
  const r1 = await f.scanner.scan();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].id, SID);
  assert.match(f.sent[0].text, /abc1234/);
  assert.equal(f.posted.length, 1);
  assert.equal(f.posted[0].type, 'session.closeout');
  const detail = JSON.parse(f.posted[0].detail);
  assert.equal(detail.sessionId, SID);
  assert.deepEqual(detail.items.map(i => i.key), ['main:abc']);
  assert.deepEqual(r1.woken, [SID]);
  f.clock.t += 60_000; await f.scanner.scan();
  assert.equal(f.sent.length, 1, '同一事项只催一次');
  // 重启（新建扫描器、同一运行目录）也不重复催：去重表落盘。
  const again = createSessionCloseoutScanner({ root: f.root, now: () => f.clock.t, log: () => {}, ...GATE_OFF, listSessions: async () => [session()], sendMessage: async (id, text) => f.sent.push({ id, text }), postEvent: async e => f.posted.push(e), collectItems: async () => [{ kind: 'unpushed', key: 'main:abc', evidence: 'x' }] });
  f.clock.t += 60_000; await again.scan();
  assert.equal(f.sent.length, 1, '重启后仍不重复催');
  f.setItems([{ kind: 'unpushed', key: 'main:def', evidence: 'main 领先上游 2 个提交：def5678' }]);
  f.clock.t += 60_000; await f.scanner.scan();
  assert.equal(f.sent.length, 2, '状态变化（新提交）再催');
  assert.doesNotMatch(f.sent[1].text, /abc1234/);
});

test('扫描：唤醒失败不记已催（下轮重试）；审计投递失败不挡唤醒；单会话核查出错不影响其他会话；整体不抛', async () => {
  let failSend = true;
  const f = fakeScanner({ sendMessage: async (id, text) => { if (failSend) throw new Error('控制台不可达'); f.sent.push({ id, text }); }, postEvent: async () => { throw new Error('缺少事件来源密钥'); } });
  await f.scanner.scan();
  f.setSessions([session()]); f.clock.t += 60_000;
  const r = await f.scanner.scan();
  assert.equal(f.sent.length, 0);
  assert.ok(r.errors.some(e => /控制台不可达/.test(e)));
  failSend = false; f.clock.t += 60_000;
  const r2 = await f.scanner.scan();
  assert.equal(f.sent.length, 1, '下轮重试送达');
  assert.ok(r2.errors.some(e => /来源密钥/.test(e)), '审计失败只记错误');

  const g = fakeScanner({ listSessions: async () => { throw new Error('boom'); } });
  const r3 = await g.scanner.scan();
  assert.ok(r3.errors.some(e => /boom/.test(e)));
  assert.ok(g.logs.some(line => /下轮重试/.test(line)));

  const other = '99999999-2222-4333-8444-555555555555';
  const h = fakeScanner({ collectItems: async s => { if (s.id === SID) throw new Error('git 坏了'); return [{ kind: 'unpushed', key: 'main:x', evidence: 'e' }]; } });
  h.setSessions([session({ busy: true }), session({ id: other, busy: true })]); await h.scanner.scan();
  h.setSessions([session(), session({ id: other })]); h.clock.t += 60_000;
  const r4 = await h.scanner.scan();
  assert.deepEqual(h.sent.map(s => s.id), [other]);
  assert.ok(r4.errors.some(e => /git 坏了/.test(e)));
});

test('端到端：真实仓本地提交不 push → 责任会话收到含提交号的收口消息；无欠账不打扰', async () => {
  const { project } = makeRepo();
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-e2e-'));
  const sent = [];
  let sessions = [session({ cwd: project, busy: true, status: 'running' })];
  const scanner = createSessionCloseoutScanner({ root, now: () => Date.now(), log: () => {}, ...GATE_OFF, listSessions: async () => sessions, sendMessage: async (id, text) => sent.push({ id, text }), postEvent: async () => {}, listMergedPrs: async () => [] });
  await scanner.scan();
  sessions = [session({ cwd: project, updatedAt: '2026-12-02T09:40:00Z' })];
  await scanner.scan();
  assert.equal(sent.length, 0, '没有欠账不发消息');
  const sha = commit(project, 'debt.txt');
  sessions = [session({ cwd: project, updatedAt: '2026-12-02T09:50:00Z' })];
  await scanner.scan();
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, new RegExp(sha.slice(0, 7)));
  await scanner.scan();
  assert.equal(sent.length, 1);
  assert.ok(JSON.parse(readFileSync(path.join(root, NUDGE_FILE), 'utf8')).items.some(item => item.nudges === 1), '催办计数落盘');
});

test('台账缺条目：会话开始后合并的 PR 没有 fix-ledger 条目才列；按 source.pr / id 尾号 / #号匹配', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-ledger-'));
  mkdirSync(path.join(root, 'docs'));
  const entry = (id, extra = {}) => JSON.stringify({ id, date: '2026-12-02', type: 'fix', title: 't', summary: 's', files: ['a.mjs'], status: 'active', supersedes: null, regressionTest: 'test/a.test.mjs', ...extra });
  writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), [entry('fix-a', { source: { pr: 501 } }), entry('fix-b-502'), entry('fix-c', { summary: '见 #503 合并' })].join('\n') + '\n');
  const prs = [501, 502, 503, 504].map(number => ({ number, title: `pr ${number}`, mergedAt: '2026-12-02T09:40:00Z' }));
  prs.push({ number: 400, title: 'old', mergedAt: '2026-12-01T00:00:00Z' });
  const items = checkLedgerGaps({ cwd: root, mergedPrs: prs, since: '2026-12-02T09:00:00Z' });
  assert.deepEqual(items.map(i => i.key), ['pr-504']);
  assert.match(items[0].evidence, /#504/);
});

test('事项 ID 只由会话+类型+事项键决定（同一事项同 ID，状态变化换 ID）', () => {
  const a = closeoutItemId(SID, { kind: 'unpushed', key: 'main:abc' });
  assert.equal(a, closeoutItemId(SID, { kind: 'unpushed', key: 'main:abc' }));
  assert.notEqual(a, closeoutItemId(SID, { kind: 'unpushed', key: 'main:def' }));
  assert.notEqual(a, closeoutItemId('other', { kind: 'unpushed', key: 'main:abc' }));
});

test('催办文案：列机器证据与自检清单，超长截断到会话消息上限内', () => {
  const items = Array.from({ length: 200 }, (_, i) => ({ kind: 'ledger', key: `pr-${i}`, evidence: `PR #${i} 已合并但台账无条目 ${'x'.repeat(40)}` }));
  const text = buildCloseoutMessage(session(), items);
  assert.ok(text.length <= MAX_MESSAGE_CHARS);
  assert.match(text, /收口/);
  assert.match(text, /PR #0/);
  assert.match(buildCloseoutMessage(session(), [{ kind: 'unpushed', key: 'main:abc', evidence: 'main 领先上游 1 个提交：abc1234' }]), /git push/);
  assert.match(text, /会话主任务：未完成（还缺什么）/, '催办文案要求主任务未完成时列出缺口');
  assert.match(text, /每次.*会话主任务.*已完成.*未完成.*待核实/, '所有收口汇报必须先汇报主线状态');
});

test('收口自检清单：按项给自愈步骤 + 汇报段标记（只写转录不推送），第 2 次提醒带升级预告', () => {
  const items = [
    { kind: 'unpushed', key: 'main:abc', evidence: '分支 main 领先上游 1 个提交（origin/main），最新 abc1234 add a' },
    { kind: 'worktree', key: 'feat/x:/w', evidence: 'worktree .worktrees/x（分支 feat/x）已随 PR #9 合并，未回收' },
    { kind: 'ledger', key: 'pr-9', evidence: 'PR #9「x」已合并，docs/fix-ledger.jsonl 无对应条目' },
  ];
  const text = buildCloseoutMessage(session(), items, { nudge: 1 });
  assert.ok(text.startsWith(CLOSEOUT_MARKER), '催办消息以自检标记开头，会话管理器据此识别');
  assert.match(text, /git push/);
  assert.match(text, /git worktree remove/);
  assert.match(text, /fix-ledger\.jsonl/);
  assert.ok(text.includes(CLOSEOUT_REPORT_MARKER), '汇报段标记');
  assert.match(text, /只写进本会话转录/);
  assert.equal(isCloseoutNudge(text), true);
  assert.equal(isCloseoutNudge('普通消息'), false);
  const second = buildCloseoutMessage(session(), items, { nudge: 2 });
  assert.match(second, /第 2 次提醒/);
  assert.match(second, /升级主人卡片/);
});

test('催办计数：第 1、2 次催办，催满后升级；间隔内/已升级不重复催', () => {
  const t0 = T0;
  assert.equal(decideCloseoutAction(null, { now: t0 }), 'nudge', '首次发现即催');
  const first = { nudges: 1, lastAt: t0, escalatedAt: null };
  assert.equal(decideCloseoutAction(first, { now: t0 + RENUDGE_INTERVAL_MS - 1 }), 'skip', '间隔内不重复催');
  assert.equal(decideCloseoutAction(first, { now: t0 + RENUDGE_INTERVAL_MS }), 'nudge', '间隔后可再催一次');
  const second = { nudges: MAX_NUDGES, lastAt: t0, escalatedAt: null };
  assert.equal(decideCloseoutAction(second, { now: t0 + RENUDGE_INTERVAL_MS }), 'escalate', '催满 2 次仍未收口即升级');
  assert.equal(decideCloseoutAction({ ...second, escalatedAt: t0 }, { now: t0 + 10 * RENUDGE_INTERVAL_MS }), 'skip', '已升级不再重复');
});

test('升级事件：机器证据 + 发卡口径，走现有调度消息通道', () => {
  const items = [{ kind: 'worktree', key: 'feat/x:/w', evidence: 'worktree .worktrees/x（分支 feat/x）已随 PR #9 合并，未回收' }];
  const event = buildEscalationEvent(session(), items, { now: T0 });
  assert.equal(event.type, 'scheduling.message');
  assert.match(event.subject, /^scheduling:session-closeout:/);
  const detail = JSON.parse(event.detail);
  assert.equal(detail.kind, 'session.closeout.escalate');
  assert.equal(detail.sessionId, SID);
  assert.match(detail.text, /PR #9/);
  assert.match(detail.text, /升级/);
  assert.match(detail.text, /卡片/);
  assert.equal(buildEscalationEvent(session(), items, { now: T0 }).id, event.id, '同一批事项事件 ID 稳定（中台按 ID 去重）');
});

test('端到端：同一事项催 2 次仍未收口 → 投升级事件；已升级不重复；催办计数落盘重启不重催', async () => {
  const item = { kind: 'unpushed', key: 'main:abc', evidence: '分支 main 领先上游 1 个提交（origin/main），最新 abc1234 add a' };
  const f = fakeScanner({ collectItems: async () => [item] });
  await f.scanner.scan(); // 基线：只记忙闲，不催
  f.setSessions([session({ kind: 'normal' })]); f.clock.t += 60_000;
  const r1 = await f.scanner.scan();
  assert.deepEqual(r1.woken, [SID]);
  assert.deepEqual(r1.escalated, []);
  assert.equal(f.sent.length, 1);
  f.clock.t += 60_000;
  await f.scanner.scan();
  assert.equal(f.sent.length, 1, '间隔内不重复催');
  f.clock.t += RENUDGE_INTERVAL_MS - 60_000;
  const r3 = await f.scanner.scan();
  assert.equal(f.sent.length, 2, '第 2 次提醒');
  assert.match(f.sent[1].text, /第 2 次提醒/);
  assert.deepEqual(r3.escalated, [], '第 2 次催办还不升级');
  f.clock.t += RENUDGE_INTERVAL_MS;
  const r4 = await f.scanner.scan();
  assert.deepEqual(r4.escalated, [SID], '催满 2 次仍未收口即升级');
  assert.equal(f.sent.length, 2, '升级不再重复催办');
  const escalation = f.posted.find(event => event.type === 'scheduling.message');
  assert.ok(escalation, '升级走现有调度消息通道，由调度会话发卡');
  assert.match(JSON.parse(escalation.detail).text, /abc1234/);
  assert.equal(f.posted.filter(event => event.type === 'session.closeout').length, 2, '两次催办各留一条审计');
  // 计数落盘：重启（同一运行目录、同一批事项）后不重复催办、不重复升级。
  f.clock.t += 60_000;
  const again = createSessionCloseoutScanner({
    root: f.root, now: () => f.clock.t, log: () => {}, ...GATE_OFF, listSessions: async () => [session({ kind: 'normal' })],
    sendMessage: async (id, text) => f.sent.push({ id, text }), postEvent: async event => f.posted.push(event), collectItems: async () => [item],
  });
  const r5 = await again.scan();
  assert.deepEqual(r5.escalated, [], '已升级的事项重启后不再重复升级');
  assert.equal(f.sent.length, 2);
  assert.ok(JSON.parse(readFileSync(path.join(f.root, NUDGE_FILE), 'utf8')).items.some(entry => entry.escalatedAt));
});

// ---- 会话管理器：收口催办这一轮的汇报只写转录、不推送（spec §1 汇报口径）----
const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key', sourceKey: 'source-key' };

// 第一次对账仍在跑（首轮无回显），第二次对账才回结论：只有收口催办这一轮产生回复。
function fakeSessionHub(reply) {
  let eventId = 5000;
  let reads = 0;
  return {
    async postEvent() { return { event: eventId++, duplicate: false, routed: true, paused: false }; },
    async readEvent(config, id) {
      reads += 1;
      const done = reads >= 2;
      return { event: id, routed: true, paused: false, runs: [{ run: 1, rule: '调度会话执行', state: done ? 'done' : 'running', attempts: 1, error: null, finishedAt: done ? 'x' : null, summary: done ? reply : '', events: [] }] };
    },
    async readState() { return { cards: [], lines: [], runs: [] }; },
    async cancelRun() { return {}; },
  };
}

async function hubManager(reply) {
  const home = mkdtempSync(path.join(tmpdir(), 'closeout-hub-'));
  const manager = new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js', spawnFn: () => { throw new Error('收口巡检不派私有进程'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: HUB_CONFIG, hubClient: fakeSessionHub(reply) }),
    archiveRoot: home,
  });
  return { manager, home };
}

test('收口催办这一轮的【收口汇报】只写转录、不推送；普通回复照旧推送', async () => {
  const report = `已逐项处理。\n\n${CLOSEOUT_REPORT_MARKER}\n- 未推送提交：已 git push origin feat/x\n- 台账：不需要登记（PR #9 只是文档修正）`;
  const a = await hubManager(report);
  const started = await a.manager.start({ project: fixtureProject('demo'), prompt: '首轮' });
  await a.manager.send(started.id, buildCloseoutMessage(session({ project: fixtureProject('demo') }), [{ kind: 'unpushed', key: 'feat/x:abc', evidence: '分支 feat/x 领先上游 1 个提交' }]));
  const view = a.manager.list().find(item => item.id === started.id);
  const last = view.messages.at(-1);
  assert.equal(view.messages[0].role, 'user');
  assert.equal(view.messages[1].role, 'user', '催办消息本身是会话消息');
  assert.match(view.messages[1].text, /会话收口自检/);
  assert.equal(view.messages.filter(message => message.role === 'agent').length, 0, '首轮结论未回显，转录里只有收口汇报');
  assert.equal(last.role, 'closeout', '收口汇报按 closeout 角色落转录');
  assert.match(last.text, /已 git push/);
  assert.match(last.text, /会话主任务：待核实/, 'Hub 回复遗漏主线状态时补充未知而非假设完成');
  assert.equal(view.closeoutAsk, null, 'Hub 回复缺失主线状态不得出关闭卡');
  assert.equal(buildSessionReplyNotification(view), null, '收口汇报不产生「会话新回复」推送');

  const b = await hubManager('这一轮普通结论');
  const normal = await b.manager.start({ project: fixtureProject('demo'), prompt: '首轮' });
  await b.manager.send(normal.id, '看一下当前调度');
  const normalView = b.manager.list().find(item => item.id === normal.id);
  assert.equal(normalView.messages.at(-1).role, 'agent', '普通回复仍按 agent 角色（会推送）');
  assert.ok(buildSessionReplyNotification(normalView), '普通回复照旧有推送描述');
});

test('收口催办这一轮回复没带【收口汇报】段时照常按 agent 推送（不吞正常回复）', async () => {
  const { manager } = await hubManager('我先看看再说');
  const started = await manager.start({ project: fixtureProject('demo'), prompt: '首轮' });
  await manager.send(started.id, buildCloseoutMessage(session({ project: fixtureProject('demo') }), [{ kind: 'ledger', key: 'pr-9', evidence: 'PR #9 已合并，台账无条目' }]));
  const view = manager.list().find(item => item.id === started.id);
  assert.equal(view.messages.at(-1).role, 'agent');
  assert.ok(buildSessionReplyNotification(view));
});

test('收口标记识别：普通消息不算催办，汇报段标记可跨内容识别', () => {
  assert.equal(isCloseoutNudge('请看一下这个'), false);
  assert.equal(isCloseoutNudge(`${CLOSEOUT_MARKER}正文`), true);
  assert.equal(isCloseoutReport('【收口汇报】已处理'), true);
  assert.equal(isCloseoutReport('随便一段'), false);
});

const SCRIPT = fileURLToPath(new URL('../scripts/session-closeout-scan.mjs', import.meta.url));const listen = handler => new Promise(resolve => { const server = createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
const readBody = req => new Promise(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s ? JSON.parse(s) : null)); });

test('CLI：经控制台会话 API 直达唤醒、经中台 /v1/events 投 session.closeout；重复运行不重复催；退出码 0', async () => {
  const { project } = makeRepo();
  const sha = commit(project, 'debt.txt');
  const messages = []; const events = [];
  // 普通会话、推过 main（权限审计有记录），进入待命已满 31 分钟（预置忙闲基线）：走真实默认分流。
  let current = session({ kind: 'normal', cwd: project, updatedAt: '2026-12-02T09:45:00Z' });
  const consoleServer = await listen(async (req, res) => {
    const body = await readBody(req);
    res.setHeader('content-type', 'application/json');
    if (req.method === 'GET' && req.url === '/api/scheduling-sessions') return res.end(JSON.stringify([current]));
    const m = req.url.match(/^\/api\/scheduling-sessions\/([^/]+)\/messages$/);
    if (req.method === 'POST' && m && req.headers['x-console-request'] === '1') { messages.push({ id: decodeURIComponent(m[1]), text: body.text }); return res.end('{}'); }
    res.statusCode = 404; res.end('{"error":"nope"}');
  });
  const hubServer = await listen(async (req, res) => {
    const body = await readBody(req);
    if (req.method === 'POST' && req.url === '/v1/events' && req.headers.authorization === 'Bearer src-key') events.push(body);
    res.setHeader('content-type', 'application/json'); res.end('{}');
  });
  const home = mkdtempSync(path.join(tmpdir(), 'closeout-cli-'));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: `http://127.0.0.1:${hubServer.address().port}`, owner: 'owner-key', source: { key: 'src-key' } }));
  writeFileSync(path.join(home, 'permission-audit.jsonl'), `${JSON.stringify({ at: '2026-12-02T09:10:00Z', kind: 'normal', session: SID, toolKind: 'execute', decision: 'allowed', command: 'git push origin main' })}\n`);
  const seed = idleSince => writeFileSync(path.join(home, 'session-closeout-state.json'), JSON.stringify({ sessions: { [SID]: { busy: false, updatedAt: current.updatedAt, idleSince } } }));
  const run = () => promisify(execFile)(process.execPath, [SCRIPT, '--console', `http://127.0.0.1:${consoleServer.address().port}`], { env: { ...process.env, AGENT_AUTOLOOP_HOME: home } });
  try {
    seed(Date.now() - 10 * 60_000);
    await run();
    assert.equal(messages.length, 0, '待命不满 30 分钟不催');
    seed(Date.now() - 31 * 60_000);
    const out = await run();
    assert.match(out.stdout, /唤醒 1 个/);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].id, SID);
    assert.match(messages[0].text, new RegExp(sha.slice(0, 7)));
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'session.closeout');
    const again = await run();
    assert.match(again.stdout, /没事可做/);
    assert.equal(messages.length, 1, '重复运行不重复催');
  } finally { consoleServer.close(); hubServer.close(); }
});

test('CLI：控制台不可达只报错不崩，退出码 0（下轮重试）；--console 只接受本机地址', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'closeout-cli-'));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', owner: 'k' }));
  const out = await promisify(execFile)(process.execPath, [SCRIPT, '--console', 'http://127.0.0.1:9'], { env: { ...process.env, AGENT_AUTOLOOP_HOME: home } });
  assert.match(out.stderr, /连不上控制台/);
  await assert.rejects(promisify(execFile)(process.execPath, [SCRIPT, '--console', 'http://example.com'], { env: { ...process.env, AGENT_AUTOLOOP_HOME: home } }), /127\.0\.0\.1/);
});

// ---- 收口噪声治理（2026-12-03 真实命中复盘）----
const ledgerFile = 'docs/fix-ledger.jsonl';
const ledgerRow = pr => JSON.stringify({ id: `fix-x-${pr}`, type: 'fix', title: `t${pr}`, source: { pr } });

test('台账以 origin/main 为准：本地主检出落后、远端台账已有条目时不报缺', async () => {
  const { project } = makeRepo();
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  writeFileSync(path.join(project, ledgerFile), `${ledgerRow(1)}\n`);
  sh(project, 'add', '-A'); sh(project, 'commit', '-qm', 'ledger'); sh(project, 'push', '-q', 'origin', 'main');
  // 远端新增 #558 的条目，本地主检出没拉。
  const other = path.join(path.dirname(project), 'other');
  sh(path.dirname(project), 'clone', '-q', path.join(path.dirname(project), 'remote.git'), other);
  writeFileSync(path.join(other, ledgerFile), `${ledgerRow(1)}\n${ledgerRow(558)}\n`);
  sh(other, 'add', '-A'); sh(other, 'commit', '-qm', 'add 558'); sh(other, 'push', '-q', 'origin', 'main');
  sh(project, 'fetch', '-q', 'origin');
  const prs = [{ number: 558, title: 'qr', mergedAt: '2026-12-03T00:00:00Z', headRefName: 'x' }];
  assert.equal(checkLedgerGaps({ cwd: project, mergedPrs: prs }).length, 1, '只看本地文件会误报');
  const entries = await readRemoteLedgerEntries({ cwd: project });
  assert.deepEqual(checkLedgerGaps({ cwd: project, mergedPrs: prs, entries }), [], '按 origin/main 求值不误报');
  assert.equal(await readRemoteLedgerEntries({ cwd: '/nope' }), null, '读不到远端返回 null，退回本地文件');
});

test('补登 PR 已开未合并：该 PR 号的台账欠账暂不催，合并后仍缺才算', () => {
  const prs = [{ number: 555, title: 'brand', mergedAt: '2026-12-03T00:00:00Z' }];
  const open = [{ number: 566, title: 'chore(ledger): 补登 #555', headRefName: 'chore/ledger-555', body: '', files: [{ path: ledgerFile }] }];
  assert.ok(pendingLedgerPrFor(555, open));
  assert.equal(pendingLedgerPrFor(55, open), null, '号码按整数匹配，#55 不命中 #555');
  assert.equal(pendingLedgerPrFor(555, [{ ...open[0], files: [{ path: 'src/a.mjs' }] }]), null, '没改台账文件的 PR 不算补登');
  assert.deepEqual(checkLedgerGaps({ cwd: '/x', mergedPrs: prs, entries: [], openPrs: open }), []);
  assert.equal(checkLedgerGaps({ cwd: '/x', mergedPrs: prs, entries: [], openPrs: [] }).length, 1);
});

test('未推送提交：分支已在 origin/main 里、或提交与回滚相抵消的不算欠账', async () => {
  const { project } = makeRepo();
  sh(project, 'checkout', '-qb', 'feat/old'); sh(project, 'push', '-q', 'origin', 'feat/old');
  commit(project, 'old.txt');
  sh(project, 'checkout', '-q', 'main'); sh(project, 'merge', '-q', '--ff-only', 'feat/old'); sh(project, 'push', '-q', 'origin', 'main');
  assert.deepEqual(await checkUnpushedCommits({ cwd: project }), [], '同名远端分支旧，但内容已在 main 里');
  sh(project, 'checkout', '-qb', 'feat/zero'); sh(project, 'push', '-q', 'origin', 'feat/zero');
  commit(project, 'z.txt'); sh(project, 'revert', '--no-edit', 'HEAD');
  assert.deepEqual(await checkUnpushedCommits({ cwd: project }), [], '提交 + 回滚净效果为零');
  commit(project, 'real.txt');
  assert.equal((await checkUnpushedCommits({ cwd: project })).length, 1, '有真实差异仍然报');
});

test('仓库归属：软链路径与真实路径得到同一 scope', async () => {
  const { project, base } = makeRepo();
  const link = path.join(base, 'link'); symlinkSync(project, link);
  assert.equal(await repoScope({ cwd: link }), await repoScope({ cwd: project }));
});

test('调度会话：欠账只催 1 次，不二催也不升级', async () => {
  const f = fakeScanner({ collectItems: async () => [{ kind: 'ledger', key: 'pr-9', evidence: 'PR #9 缺条目' }] });
  await f.scanner.scan();
  f.setSessions([session({ kind: 'scheduling' })]); f.clock.t += 60_000; await f.scanner.scan();
  f.clock.t += RENUDGE_INTERVAL_MS; await f.scanner.scan();
  f.clock.t += RENUDGE_INTERVAL_MS; const r = await f.scanner.scan();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(r.escalated, []);
  assert.equal(f.posted.filter(e => e.type === 'scheduling.message').length, 0);
});

test('升级前必须用 origin/main 复核过：未复核（verified:false）的事项不升级，复核后才升级', async () => {
  let verified = false;
  const f = fakeScanner({ collectItems: async () => [{ kind: 'unpushed', key: 'k', evidence: 'e', verified }] });
  await f.scanner.scan();
  f.setSessions([session({ kind: 'normal' })]); f.clock.t += 60_000; await f.scanner.scan();
  f.clock.t += RENUDGE_INTERVAL_MS; await f.scanner.scan();
  f.clock.t += RENUDGE_INTERVAL_MS; let r = await f.scanner.scan();
  assert.deepEqual(r.escalated, [], '没复核成功不拿旧数据发卡');
  verified = true; f.clock.t += 60_000;
  r = await f.scanner.scan();
  assert.deepEqual(r.escalated, [SID]);
});

// ---- 「太监」检测：承诺了下一步却停了 ----
const stallView = (text, over = {}) => ({ status: 'idle', busy: false, pendingPermissions: [], queuedCount: 0, messages: [{ role: 'user', text: '继续', at: '2026-12-03T12:00:00Z' }, { role: 'agent', text, at: '2026-12-03T12:10:00Z' }], ...over });
const LATER = min => Date.parse('2026-12-03T12:10:00Z') + min * 60_000;

test('太监检测：承诺下一步、无决策请求、空闲超过宽限才算；证据带尾部原文', () => {
  const view = stallView('已核对完。\n\n接下来我先读占位逻辑，然后合并 PR。');
  assert.equal(detectStall(view, { now: LATER(29) }), null, '空闲不足 30 分钟不催，别抢主人的话');
  const hit = detectStall(view, { now: LATER(31) });
  assert.equal(hit.kind, 'stall'); assert.equal(hit.once, true);
  assert.match(hit.evidence, /接下来我先读占位逻辑/);
  assert.equal(detectStall(view, { now: LATER(31) }).key, hit.key, '同一条回复同一个键');
  assert.notEqual(detectStall(stallView('接下来我先读占位逻辑，然后合并 PR。 '), { now: LATER(31) }).key, hit.key);
});

test('太监检测：合法停点不催（等主人、等定时复查、忙、有待批权限、排队、gate=paused、末尾不是 agent）', () => {
  const now = LATER(60);
  const base = '接下来我会合并 PR。';
  assert.equal(detectStall(stallView(`${base} 你确认后我再动手，回复「继续」即可。`), { now }), null, '请主人决策');
  assert.equal(detectStall(stallView(`${base} 明早 10:00 自动复查结果。`), { now }), null, '按时间点复查');
  assert.equal(detectStall(stallView(`${base}\n<!-- johari:v1 mode=standard phase=waiting gate=paused kb=skipped -->`), { now }), null, 'gate=paused');
  assert.equal(detectStall(stallView(base, { busy: true, status: 'running' }), { now }), null);
  assert.equal(detectStall(stallView(base, { pendingPermissions: [{ id: 'p' }] }), { now }), null);
  assert.equal(detectStall(stallView(base, { queuedCount: 1 }), { now }), null);
  const userLast = stallView(base); userLast.messages.push({ role: 'user', text: '好', at: '2026-12-03T12:11:00Z' });
  assert.equal(detectStall(userLast, { now }), null, '主人刚回话，轮到 agent');
  assert.equal(detectStall(stallView('已全部完成，结果如上。'), { now }), null, '没有承诺');
});

test('太监检测：「等通知」只在宽限内算合法，超时无动静按停摆；放弃太久的旧会话不追溯', () => {
  const view = stallView('接下来我等审阅者回报结论，通过后我来合并。');
  assert.equal(detectStall(view, { now: LATER(10) }), null, '30 分钟内通知可能还会来');
  assert.ok(detectStall(view, { now: LATER(STALL_EVENT_GRACE_MS / 60_000 + 5) }), '超时仍没动静，是托词');
  assert.equal(detectStall(view, { now: LATER(60 * 7) }), null, '超过 6 小时不追溯');
  assert.ok(STALL_GRACE_MS <= STALL_EVENT_GRACE_MS, '等通知的宽限不短于一般静默期');
});

test('太监检测：上一条用户消息本身是收口催办时不再催（防催办与停摆互相触发）', () => {
  const view = stallView('接下来我先读占位逻辑，然后合并 PR。');
  view.messages[0] = { role: 'user', text: '【会话收口自检】本会话刚结束一轮……', at: '2026-12-03T12:00:00Z' };
  assert.equal(detectStall(view, { now: LATER(31) }), null);
});

test('扫描：停摆会话被唤醒一次；同一次停顿不重复催；会话继续后再停是新的一次；不升级主人卡片', async () => {
  const stalled = text => session({ kind: 'normal', messages: [{ role: 'user', text: '继续', at: '2026-12-02T09:20:00Z' }, { role: 'agent', text, at: '2026-12-02T09:30:00Z' }] });
  const f = fakeScanner({ collectItems: async () => [] });
  f.setSessions([stalled('接下来我合并 PR。')]); await f.scanner.scan();
  f.clock.t += 5 * 60_000; await f.scanner.scan(); // 事先没有 busy→idle 也要能发现：停摆会话早就空闲
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].text, /接下来要做/);
  assert.match(f.sent[0].text, /以工具调用继续/);
  f.clock.t += RENUDGE_INTERVAL_MS * 3; const r = await f.scanner.scan();
  assert.equal(f.sent.length, 1, '同一次停顿只催一次');
  assert.deepEqual(r.escalated, [], '停摆不升级主人卡片');
  f.setSessions([stalled('下一步：我再查一遍台账。')]); f.clock.t += 5 * 60_000; await f.scanner.scan();
  assert.equal(f.sent.length, 2, '新的停顿是新事项');
});

test('太监检测（审阅 P2 回归）：已完成/否定/无事可做/交给主人的收尾句式不算承诺', () => {
  const now = LATER(60);
  for (const text of [
    '审阅通过后我已完成合并，结论如上。',
    '完成后我检查了一遍，没问题。',
    '已完成。我先跑了全量测试再提交，23 项全过。',
    '接下来我不会再改动任何文件。',
    '全部完成。下一步：无。',
    '已完成。接下来：无需处理。',
    '已合并。部署须主人放行（X8）。下一步：主人放行后我来部署。',
    '我约了一次复查，看三个节点是否推进。',
  ]) assert.equal(detectStall(stallView(text), { now }), null, text);
  for (const text of ['接下来我先读占位逻辑，然后合并 PR。', '下一步：先查占位状态再合并。', '我现在写入 P3 到 PR 描述，然后合并。']) {
    assert.ok(detectStall(stallView(text), { now }), text);
  }
});

test('太监检测：出错/中断的会话不催（等人工处理，不是忘了继续）', () => {
  for (const status of ['error', 'interrupted', 'failed']) {
    assert.equal(detectStall(stallView('接下来我先读占位逻辑，然后合并 PR。', { status }), { now: LATER(60) }), null, status);
  }
});

test('refreshOriginMain：fetch 成功返回 true，失败（离线/无远端）返回 false 而不抛', async () => {
  const { project } = makeRepo();
  assert.equal(await refreshOriginMain({ cwd: project }), true);
  assert.equal(await refreshOriginMain({ cwd: project, git: async () => { throw new Error('offline'); } }), false);
});

test('回复正文：johari 标记整段截断、沉淀检查行去掉；不留注释起点，超长未闭合输入线性（CodeQL 清理告警回归）', () => {
  assert.equal(replyBody('正文。\n<!-- johari:v1 mode=light -->\n[沉淀检查] candidates=0'), '正文。');
  assert.equal(replyBody('正文。 [沉淀检查] candidates=0。\n<!-- johari:v1 -->'), '正文。');
  assert.equal(replyBody('a<!<!-- x -->-- b'), 'a<!');
  assert.equal(replyBody('x <!<!<!-- y -->-->-- z').includes('<' + '!--'), false);
  assert.equal(replyBody('没有任何标记的正文。'), '没有任何标记的正文。');
  const started = Date.now();
  replyBody(`${'<' + '!--'.repeat(1)} `.repeat(200_000));
  assert.ok(Date.now() - started < 500, '大量未闭合起点不能二次方');
});

test('太监检测：「接下来」标题 + 列表只在条目是将来动作/等事件时算承诺；已完成、交给主人、无事可做的条目不算', () => {
  const list = '已推送。\n\n**接下来**\n1. 等 CI 跑完。\n2. 等复审返回。\n3. 合并后部署。';
  assert.equal(detectStall(stallView(list), { now: LATER(10) }), null, '等 CI/复审：30 分钟内算合法等待');
  assert.ok(detectStall(stallView(list), { now: LATER(45) }), '超时仍无动静按停摆');
  for (const text of ['**接下来**\n1. 我合并 PR。\n2. 重启服务。', '下一步\n- 合并 PR\n- 回收 worktree', '接下来\n- 先查占位状态\n- 再合并']) {
    assert.ok(detectStall(stallView(text), { now: LATER(31) }), text);
  }
  for (const text of ['下一步\n1. 见上', '**下一步**\n- 已合并', '接下来\n- 已完成 PR #1', '下一步\n- 主人验收', '下一步\n- 等主人验收',
    '接下来\n- 部署（待放行）', '**接下来**\n* 观察 24 小时', '**接下来**\n- 无', '下一步\n- 无需处理', '下一步\n- 合并已完成', '接下来\n- 部署，须主人放行']) {
    assert.equal(detectStall(stallView(text), { now: LATER(60) }), null, text);
  }
});
