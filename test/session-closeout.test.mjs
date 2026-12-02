// 会话收口扫描器（无模型）：busy→idle 会话核查机器痕迹，事项 ID 去重，session.closeout 留审计 + 会话消息直达唤醒。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { makeRepo, sh } from './helpers-git.mjs';
import {
  CHECK_WINDOW_MS, MAX_MESSAGE_CHARS, buildCloseoutMessage, checkLedgerGaps, checkMergedWorktrees, checkUnpushedCommits,
  closeoutItemId, createSessionCloseoutScanner, trackSessionTransitions,
} from '../src/session-closeout.mjs';

const SID = '11111111-2222-4333-8444-555555555555';
const T0 = Date.parse('2026-12-02T10:00:00Z');
const session = (over = {}) => ({ id: SID, kind: 'scheduling', status: 'idle', busy: false, project: 'demo', cwd: '/nope', createdAt: '2026-12-02T09:00:00Z', updatedAt: '2026-12-02T09:30:00Z', ...over });
const commit = (repo, name) => { writeFileSync(path.join(repo, name), `${name}\n`); sh(repo, 'add', '-A'); sh(repo, 'commit', '-qm', `add ${name}`); return sh(repo, 'rev-parse', 'HEAD'); };

test('状态跟踪：首次见到只记基线；busy→idle 或空闲期间有新活动才算收口时机；窗口内持续核查', () => {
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
    root, now: () => clock.t, log: line => logs.push(line),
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
  const again = createSessionCloseoutScanner({ root: f.root, now: () => f.clock.t, log: () => {}, listSessions: async () => [session()], sendMessage: async (id, text) => f.sent.push({ id, text }), postEvent: async e => f.posted.push(e), collectItems: async () => [{ kind: 'unpushed', key: 'main:abc', evidence: 'x' }] });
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
  const scanner = createSessionCloseoutScanner({ root, now: () => Date.now(), log: () => {}, listSessions: async () => sessions, sendMessage: async (id, text) => sent.push({ id, text }), postEvent: async () => {}, listMergedPrs: async () => [] });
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
  assert.ok(JSON.parse(readFileSync(path.join(root, 'session-closeout-sent.json'), 'utf8')).sent.length >= 1);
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
});

const SCRIPT = fileURLToPath(new URL('../scripts/session-closeout-scan.mjs', import.meta.url));
const listen = handler => new Promise(resolve => { const server = createServer(handler); server.listen(0, '127.0.0.1', () => resolve(server)); });
const readBody = req => new Promise(resolve => { let s = ''; req.on('data', c => { s += c; }); req.on('end', () => resolve(s ? JSON.parse(s) : null)); });

test('CLI：经控制台会话 API 直达唤醒、经中台 /v1/events 投 session.closeout；重复运行不重复催；退出码 0', async () => {
  const { project } = makeRepo();
  const sha = commit(project, 'debt.txt');
  const messages = []; const events = [];
  let current = session({ cwd: project, busy: true, status: 'running' });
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
  const run = () => promisify(execFile)(process.execPath, [SCRIPT, '--console', `http://127.0.0.1:${consoleServer.address().port}`], { env: { ...process.env, AGENT_AUTOLOOP_HOME: home } });
  try {
    await run();
    assert.equal(messages.length, 0, '首轮只建基线');
    current = session({ cwd: project, updatedAt: '2026-12-02T09:45:00Z' });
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
