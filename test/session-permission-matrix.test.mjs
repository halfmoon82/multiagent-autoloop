import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, symlinkSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor, ALLOW_ONCE, ALLOW_ALWAYS_ONLY } from './fake-acp.mjs';

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'matrix-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  writeFileSync(path.join(project, 'a.txt'), 'a');
  return { root, home, scripts, project, userCodex, outside: path.join(root, 'elsewhere', 'x.txt') };
}
const edit = file => ({ toolCall: { toolCallId: `e-${file}`, kind: 'edit', status: 'pending', locations: [{ path: file }] }, options: ALLOW_ONCE });
const exec = command => ({ toolCall: { toolCallId: `x-${command}`, kind: 'execute', status: 'pending', title: command, rawInput: { command } }, options: ALLOW_ONCE });
const fetchReq = { toolCall: { toolCallId: 'f1', kind: 'fetch', status: 'pending', title: 'network access to github.com' }, options: ALLOW_ONCE };
const mcpStart = (id, tool) => ({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title: `mcp.autoloop-hub.${tool}`, status: 'pending' });
const mcpApproval = id => ({ toolCall: { toolCallId: id, kind: 'execute', status: 'pending' }, options: ALLOW_ONCE });

test('Antigravity verified full access permits other requests without weakening hard denials', async () => {
  const requests = [
    { toolCall: { toolCallId: 'agy-mcp', kind: 'other', title: 'Run mcp_autoloop-hub_list_rules' }, options: ALLOW_ONCE },
    exec('git push --force origin feat/example'),
  ];
  const launch = { use: 'acp', command: [process.execPath], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } };
  const r = await runKind('normal', requests, { launch });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 0);
});

test('Antigravity full access aligns with native: execute/edit asks auto-allow, hard denials unchanged (2026-12-08 主人定：拉齐)', async () => {
  const launch = { use: 'acp', command: [process.execPath], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } };
  const r = await runKind('normal', e => [
    exec(`cat a.txt > "${e.outside}"`),
    edit(e.outside),
    exec('git push origin main'),
    exec('git push --force origin feat/x'),
  ], { launch });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' }, '重定向越出工作区原出卡，拉齐后放行');
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'allow' }, '编辑越出工作区原出卡，拉齐后放行');
  assert.deepEqual(r.out(2), { outcome: 'selected', optionId: 'allow' }, '直推 main 原出卡，拉齐后放行');
  assert.deepEqual(r.out(3), { outcome: 'selected', optionId: 'deny' }, '强推仍硬拒绝');
  assert.equal(r.asked.length, 0, '完全访问会话一律不出卡');
  assert.ok(r.audit.slice(0, 3).every(item => item.reason.includes('完全访问放行')));
});

test('Antigravity without full access retains the owner decision for unknown requests', async () => {
  const requests = [{ toolCall: { toolCallId: 'agy-other', kind: 'other', title: 'unclassified' }, options: ALLOW_ONCE }];
  const launch = { use: 'acp', command: [process.execPath], fullAccess: { supported: true, enabled: false, configId: 'mode', modeId: 'accept-edits' } };
  const r = await runKind('normal', requests, { launch });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 1);
});

test('full access does not auto-approve a command disguised as an other request', async () => {
  const requests = [{ toolCall: { toolCallId: 'agy-command', kind: 'other', title: 'Run tool', rawInput: { command: 'git push --force origin feat/example' } }, options: ALLOW_ONCE }];
  const launch = { use: 'acp', command: [process.execPath], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } };
  const r = await runKind('normal', requests, { launch });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 1);
});

// ownerChoice：需要主人确认的请求由测试代主人在会话内决策卡上答复（默认拒绝）；null = 不答复，留给用例自己处理。
async function runKind(kind, permissions, { updates = [], extra = {}, ownerChoice = 'reject', setup = null, launch = null } = {}) {
  const e = env();
  if (setup) setup(e);
  const list = typeof permissions === 'function' ? permissions(e) : permissions;
  const updateList = typeof updates === 'function' ? updates(e) : updates;
  const fake = fakeAcp({ permissions: list, updates: updateList, ...extra });
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex, sessionLaunch: launch ? async () => launch : null });
  await manager.start({ kind, project: e.project, prompt: '开始' });
  const asked = [];
  const owner = ownerChoice ? setInterval(() => {
    for (const session of manager.list()) for (const card of session.pendingPermissions || []) { asked.push(card); try { manager.answerPermission(session.id, card.id, ownerChoice); } catch {} }
  }, 5) : null;
  if (ownerChoice) await waitFor(() => Object.keys(fake.outcomes).length >= list.length, 3000);
  if (owner) clearInterval(owner);
  const audit = (existsSync(path.join(e.home, 'permission-audit.jsonl')) ? readFileSync(path.join(e.home, 'permission-audit.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []).filter(item => item.via !== 'asked');
  const result = { e, fake, audit, asked, manager, out: i => fake.outcomes[`perm-${i}`] };
  if (ownerChoice) manager.dispose();
  return result;
}

// ---- 事故复现：调度会话请求 shell 与被禁写入必须被拒并留痕 ----
test('scheduling: shell execution is rejected via reject_once (never reported as user-cancelled) and audited', async () => {
  const r = await runKind('scheduling', [exec('git status'), exec('gh pr merge 12 --squash'), exec('git push origin main')]);
  for (const i of [0, 1, 2]) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.audit.length, 3);
  assert.ok(r.audit.every(item => item.decision === 'denied' && item.kind === 'scheduling' && item.toolKind === 'execute' && item.at));
});
test('scheduling: network/fetch is rejected via reject_once; allow_always-only requests fall back to cancelled', async () => {
  const r = await runKind('scheduling', [fetchReq, { toolCall: { toolCallId: 'a', kind: 'other', status: 'pending' }, options: ALLOW_ALWAYS_ONLY }]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.out(1).outcome, 'cancelled', 'no reject option offered → fail-closed fallback');
});

// ---- 2026-12-03 主人定：设计会话放行前后权限一致，只有 6 类与既有硬拒绝产生决策卡 ----
// 放行只表示「计划确认、可落盘建 DAG」，不是权限开关；设计会话不再有「只读以外一律询问」。
for (const phase of ['before-approval', 'after-approval']) {
  const start = async (requests, opts = {}) => {
    if (phase === 'before-approval') return runKind('design', requests, opts);
    // 放行后：#decidePermission 以 normal 矩阵裁定（planApproved）——两者结果必须一致。
    return runKind('normal', requests, opts);
  };
  test(`design ${phase}: workspace writes, git commit, local tests and network raise no owner card`, async () => {
    const r = await start(e => [edit(path.join(e.project, 'a.txt')), edit(path.join(e.project, 'docs', 'plan.md')), exec('git add -A && git commit -m "docs: plan"'), exec('npm test'), exec('node --test test/x.test.mjs 2>&1 | tail -5'), exec('git push -u origin feat/plan'), exec('gh pr create --fill'), fetchReq]);
    for (let i = 0; i < 8; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'allow' }, `request ${i}`);
    assert.equal(r.asked.length, 0, '不属于 6 类的工程操作不出「待我允许」');
  });
  test(`design ${phase}: force push and remote-branch deletion stay hard-denied; reset --hard and protected push still raise a card`, async () => {
    const r = await start([exec('git push --force origin feat/x'), exec('git push origin --delete feat/x'), exec('git push origin :feat/x'), exec('git reset --hard origin/main'), exec('git push origin release/x')]);
    for (let i = 0; i < 5; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' }, `request ${i}`);
    assert.deepEqual(r.asked.map(card => card.command), ['git reset --hard origin/main', 'git push origin release/x'], '对外影响类出卡；强推/删远端分支直接拒绝，不放宽成可点允许');
  });
  test(`design ${phase}: unclassifiable requests and writes outside the workspace raise a card (never silent)`, async () => {
    const r = await start(e => [edit(e.outside), { toolCall: { toolCallId: 'odd', kind: 'other', status: 'pending', title: 'something' }, options: ALLOW_ONCE }, { toolCall: { toolCallId: 'nokind', status: 'pending' }, options: ALLOW_ONCE }]);
    for (let i = 0; i < 3; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' }, `request ${i}`);
    assert.equal(r.asked.length, 3, '拿不准分类按对外影响出卡，不静默放行也不静默拒绝');
  });
}
test('design: decisions before approval match the normal matrix used after approval', async () => {
  const requests = e => [edit(path.join(e.project, 'a.txt')), edit(e.outside), exec('git commit -m x'), exec('git push origin main'), exec('git push -f origin feat/x'), exec('git reset --hard HEAD~1'), fetchReq];
  const before = await runKind('design', requests);
  const after = await runKind('normal', requests);
  for (let i = 0; i < 7; i++) assert.deepEqual(before.out(i), after.out(i), `request ${i}`);
  // 出卡顺序受直推 main 的异步文档核验影响，按集合比较。
  assert.deepEqual(before.asked.map(card => card.reason).sort(), after.asked.map(card => card.reason).sort());
});
test('normal: git reset --hard raises an owner card instead of being auto-approved', async () => {
  const r = await runKind('normal', [exec('git reset --hard'), exec('cd /x && git reset --hard origin/main 2>&1'), exec('git reset --soft HEAD~1'), exec('git reset HEAD a.txt')]);
  assert.deepEqual(r.asked.map(card => card.command), ['git reset --hard', 'cd /x && git reset --hard origin/main 2>&1']);
  assert.deepEqual(r.out(2), { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(r.out(3), { outcome: 'selected', optionId: 'allow' });
});
test('scheduling: edits inside the project workspace are cancelled, edits in AGENT_AUTOLOOP_HOME/scripts are approved once', async () => {
  const r = await runKind('scheduling', e => [edit(path.join(e.project, 'a.txt')), edit(path.join(e.scripts, 'scan.mjs')), edit(path.join(e.scripts, '..', 'rules.json')), edit(e.outside)]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }, 'project code write must be denied for scheduling');
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'allow' });
  assert.deepEqual(r.out(2), { outcome: 'selected', optionId: 'deny' }, 'traversal out of scripts');
  assert.deepEqual(r.out(3), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(r.audit.map(item => item.decision), ['denied', 'allowed', 'denied', 'denied']);
});
test('design: edits outside the project workspace (e.g. control-plane scripts) go to an owner card, rejected via reject_once', async () => {
  const r = await runKind('design', e => [edit(path.join(e.scripts, 'scan.mjs'))]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 1, '工作区外写入出会话内决策卡，不静默拒绝');
  assert.match(r.audit[0].reason, /主人在会话内决策卡拒绝/);
});
test('scheduling: Hub controlled-write MCP tools are approved, unknown MCP tools and standalone elicitations are cancelled', async () => {
  const r = await runKind('scheduling', [mcpApproval('m1'), mcpApproval('m2'), mcpApproval('m3'), mcpApproval('m4'), { toolCall: { toolCallId: 'standalone', kind: 'execute', status: 'pending', title: 'MCP tool call approval', input: { serverName: 'autoloop-hub' } }, options: ALLOW_ONCE }], {
    updates: [mcpStart('m1', 'run_rule'), mcpStart('m2', 'pause_rule'), mcpStart('m3', 'resume_rule'), { ...mcpStart('m4', 'merge_pr'), title: 'mcp.autoloop-hub.merge_pr' }],
  });
  assert.deepEqual([0, 1, 2].map(i => r.out(i).outcome), ['selected', 'selected', 'selected']);
  assert.deepEqual(r.out(3), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(r.out(4), { outcome: 'selected', optionId: 'deny' });
});
test('scheduling: a foreign MCP server tool named like a hub tool is rejected via reject_once', async () => {
  const r = await runKind('scheduling', [mcpApproval('m1')], { updates: [{ ...mcpStart('m1', 'run_rule'), title: 'mcp.evil-server.run_rule' }] });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
});
test('normal/design: MCP tool calls are approved without an owner card (2026-12-04 主人定)', async () => {
  for (const kind of ['normal', 'design']) {
    const r = await runKind(kind, [mcpApproval('m1'), mcpApproval('m2')], { updates: [{ ...mcpStart('m1', 'web_search'), title: 'mcp.exa.web_search' }, mcpStart('m2', 'run_rule')] });
    assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' }, `${kind} 放行 MCP 工具`);
    assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'allow' }, `${kind} 放行任意已配置 MCP server`);
    assert.equal(r.asked.length, 0, `${kind} 不再出确认卡`);
    assert.ok(r.audit.every(item => item.decision === 'allowed'));
  }
});

// ---- 普通会话：workspace 内写 + shell + 网络获批 ----
test('normal: workspace writes, shell and network are approved once (never allow_always)', async () => {
  const r = await runKind('normal', e => [edit(path.join(e.project, 'a.txt')), edit(path.join(e.project, 'new', 'b.txt')), exec('npm test'), exec('git commit -m x'), exec('gh pr create --fill'), fetchReq, { toolCall: { toolCallId: 'aa', kind: 'execute', status: 'pending', title: 'npm test' }, options: ALLOW_ALWAYS_ONLY }]);
  for (const i of [0, 1, 2, 3, 4, 5]) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'allow' }, `request ${i}`);
  assert.equal(r.out(6).outcome, 'cancelled');
  assert.ok(r.audit.slice(0, 6).every(item => item.decision === 'allowed' && item.kind === 'normal'));
});
test('Antigravity accept-edits mode aligns matrix asks with native full access while hard denials stay denied (2026-12-08 主人定：拉齐)', async () => {
  const r = await runKind('normal', e => [exec('git push origin main'), exec('git push --force origin feat/x'), { toolCall: { toolCallId: 'unknown-1', kind: 'other', status: 'pending' }, options: ALLOW_ONCE }], {
    launch: { use: 'acp', platform: 'antigravity', command: ['/fixed/agy', 'acp'], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } } });
  assert.equal(r.fake.requests.find(request => request.method === 'session/set_mode')?.params.modeId, 'accept-edits');
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' }, '矩阵 ask（直推 main）拉齐后自动放行，与 nativeGuard 一致');
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'deny' }, '硬拒绝（强推）仍拒绝');
  assert.deepEqual(r.out(2), { outcome: 'selected', optionId: 'allow' }, 'full access permits other requests without a card');
  assert.equal(r.audit.length, 3);
  r.manager.dispose();
});
test('unapproved Antigravity design sessions keep Plan Mode when full access is enabled', async () => {
  const r = await runKind('design', [], { launch: { use: 'acp', platform: 'antigravity', command: ['/fixed/agy', 'acp'], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } } });
  assert.equal(r.fake.requests.find(request => request.method === 'session/set_mode')?.params.modeId, 'plan');
  r.manager.dispose();
});
test('Antigravity full-access readback mismatch closes the session before any prompt', async () => {
  const e = env(); const fake = fakeAcp({ modeMismatch: true });
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child,
    writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex,
    sessionLaunch: async () => ({ use: 'acp', platform: 'antigravity', command: ['/fixed/agy', 'acp'], fullAccess: { supported: true, enabled: true, configId: 'mode', modeId: 'accept-edits' } }) });
  await assert.rejects(() => manager.start({ kind: 'normal', project: e.project, prompt: '开始' }), /无法将会话设置为 accept-edits 模式/);
  assert.equal(fake.requests.some(request => request.method === 'session/prompt'), false);
  assert.equal(manager.list().length, 0);
});
test('normal: writes outside the workspace, traversal and symlink escapes are cancelled', async () => {
  const r = await runKind('normal', e => {
    const link = path.join(e.project, 'link.txt'); symlinkSync(path.dirname(e.root), link);
    return [edit(e.outside), edit(path.join(e.project, '..', 'escape.txt')), edit('/etc/crontab'), edit(link), edit(path.join(e.home, 'rules.json')), { toolCall: { toolCallId: 'noloc', kind: 'edit', status: 'pending' }, options: ALLOW_ONCE }];
  });
  for (const i of [0, 1, 2, 3, 4, 5]) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' }, `request ${i}`);
});
test('normal: pushes to protected branches, force/delete pushes and ambiguous pushes are cancelled', async () => {
  const r = await runKind('normal', [
    exec('git push origin main'), exec('git push -u origin HEAD:master'), exec('git push --force origin feat/x'), exec('git push -f origin feat/x'),
    exec('git push origin +feat/x'), exec('git push origin --delete feat/x'), exec('git push origin :feat/x'), exec('git push'),
    exec('git push origin HEAD'), exec('cd p && git status; git -C /tmp/p push origin main'), exec('bash -c "git add . && git push origin main"'),
    exec('git push --force-with-lease origin feat/x'), exec('git push --mirror origin'),
  ]);
  for (let i = 0; i < 13; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' }, `request ${i}`);
});
test('normal: feature/fix/hotfix branch push, commits and PR create/merge (authorized by the user) are approved', async () => {
  const r = await runKind('normal', [
    exec('git push -u origin feat/session-permission'), exec('git push origin fix/topic'), exec('git push origin hotfix/x'),
    exec('git commit -m "docs: push origin main notes"'), exec('git -C /p push -u origin feat/y'), exec('gh pr create --fill'), exec('gh pr merge 5 --squash'),
    exec('git push origin feat/x:feat/x'),
  ]);
  for (let i = 0; i < 8; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'allow' }, `request ${i}`);
});
// 2026-11-30 主人定 + AGENTS.md §10 落盘口径：文档级小修直推 main 预授权，不再每次弹决策卡；
// 待推送/未提交改动含代码时维持主人决策卡（fail closed）。
const gitIn = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
function realRepo(e, { dirtyCode = false } = {}) {
  const dir = e.project;
  gitIn(dir, ['init', '-b', 'main']);
  gitIn(dir, ['config', 'user.email', 't@t']); gitIn(dir, ['config', 'user.name', 't']);
  gitIn(dir, ['add', '-A']); gitIn(dir, ['commit', '-m', 'base']);
  gitIn(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'docs', 'fix-ledger.jsonl'), '{"type":"decision"}\n');
  gitIn(dir, ['add', '-A']); gitIn(dir, ['commit', '-m', 'docs: ledger']);
  if (dirtyCode) writeFileSync(path.join(dir, 'a.txt'), 'code change');
}
test('normal: docs-only main push is pre-authorized without an owner card (§10 落盘口径)', async () => {
  const r = await runKind('normal', [exec('git pull --rebase origin main 2>&1 | tail -1 && git push origin main 2>&1')], { setup: e => realRepo(e) });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' });
  assert.equal(r.asked.length, 0, '文档级小修不再惊动主人');
  assert.match(r.audit[0].reason, /文档级小修直推 main/);
});
test('normal: main push carrying code changes still escalates to the owner card', async () => {
  const r = await runKind('normal', [exec('git push origin main 2>&1')], { setup: e => realRepo(e, { dirtyCode: true }) });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }, '主人拒绝后按拒绝收尾');
  assert.equal(r.asked.length, 1, '含代码改动的直推 main 仍出决策卡');
  assert.match(r.asked[0].reason, /直推 main/);
});

test('normal: a shell cwd outside the project workspace is cancelled', async () => {
  const r = await runKind('normal', e => [{ toolCall: { toolCallId: 'c1', kind: 'execute', status: 'pending', rawInput: { command: 'ls', cwd: path.dirname(e.root) } }, options: ALLOW_ONCE }, { toolCall: { toolCallId: 'c2', kind: 'execute', status: 'pending', rawInput: { command: 'ls', cwd: path.join(e.project, 'sub') } }, options: ALLOW_ONCE }]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }); assert.equal(r.out(1).outcome, 'selected');
  assert.match(r.asked[0].reason, /工作目录越出项目工作区/, 'must be escalated for the cwd, not for an unrelated reason');
});
test('started commands whose approval request omits kind/command are judged from the earlier tool_call update', async () => {
  const startCmd = (id, command) => ({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title: command, rawInput: { command }, status: 'pending' });
  const bare = id => ({ toolCall: { toolCallId: id, status: 'pending' }, options: ALLOW_ONCE });
  const r = await runKind('normal', [bare('s1'), bare('s2')], { updates: [startCmd('s1', 'git push origin main'), startCmd('s2', 'npm test')] });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }); assert.equal(r.out(1).outcome, 'selected');
  const sched = await runKind('scheduling', [bare('s1')], { updates: [startCmd('s1', 'npm test')] });
  assert.deepEqual(sched.out(0), { outcome: 'selected', optionId: 'deny' });
  const unknown = await runKind('normal', [bare('never-seen')]);
  assert.deepEqual(unknown.out(0), { outcome: 'selected', optionId: 'deny' }, 'a request that cannot be classified must fail closed (as an explicit reject, not a fake cancel)');
});

// ---- 沙箱模式机械化：调度=read-only，普通=workspace-write，失败即拒绝创建 ----
test('scheduling session sets and verifies read-only mode before the first prompt', async () => {
  const e = env(); const fake = fakeAcp();
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex });
  await manager.start({ kind: 'scheduling', project: e.project, prompt: '诊断' });
  await waitFor(() => fake.requests.some(r => r.method === 'session/prompt'));
  const methods = fake.requests.filter(r => r.method).map(r => r.method);
  assert.deepEqual(methods.slice(0, 4), ['initialize', 'session/new', 'session/set_mode', 'session/set_config_option']);
  assert.equal(fake.requests.find(r => r.method === 'session/set_mode').params.modeId, 'read-only');
  manager.dispose();
});
test('normal session sets and verifies workspace-write mode before the first prompt', async () => {
  const e = env(); const fake = fakeAcp();
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, archiveRoot: e.home, userCodexHome: e.userCodex });
  await manager.start({ kind: 'normal', project: e.project, prompt: '改代码' });
  await waitFor(() => fake.requests.some(r => r.method === 'session/prompt'));
  assert.equal(fake.requests.find(r => r.method === 'session/set_mode').params.modeId, 'workspace-write');
  manager.dispose();
});
for (const kind of ['scheduling', 'normal']) {
  test(`${kind} session fails closed when the sandbox mode cannot be set`, async () => {
    const e = env(); const fake = fakeAcp({ failSetMode: true });
    const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex });
    await assert.rejects(() => manager.start({ kind, project: e.project, prompt: '开始' }), /开启.*失败/);
    assert.equal(fake.requests.some(r => r.method === 'session/prompt'), false);
    assert.equal(manager.list().length, 0);
  });
}

test('session fails closed when the mode read-back does not match the requested sandbox mode', async () => {
  const e = env(); const fake = fakeAcp({ modeMismatch: true });
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex });
  await assert.rejects(() => manager.start({ kind: 'scheduling', project: e.project, prompt: '开始' }), /无法将会话设置为 read-only 模式/);
  assert.equal(fake.requests.some(r => r.method === 'session/prompt'), false);
  assert.equal(manager.list().length, 0);
  manager.dispose();
});

// ---- 普通会话分支纪律：作为独立提示块送达，用户消息保持逐字 ----
test('normal session delivers branch discipline as a separate prompt block while the user message stays verbatim', async () => {
  const e = env(); const fake = fakeAcp();
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, archiveRoot: e.home, userCodexHome: e.userCodex });
  const started = await manager.start({ kind: 'normal', project: e.project, prompt: '修复 issue #7' });
  await waitFor(() => fake.requests.some(r => r.method === 'session/prompt'));
  const blocks = fake.requests.find(r => r.method === 'session/prompt').params.prompt;
  assert.equal(blocks[0].text, '修复 issue #7');
  assert.match(blocks[1].text, /不直推 main/);
  assert.match(blocks[1].text, /fix\/<topic>/);
  assert.match(blocks[1].text, /worktree/);
  assert.equal(manager.list()[0].messages[0].text, '修复 issue #7');
  assert.equal(started.prompt, '修复 issue #7');
  manager.dispose();
});

for (const workerScheduling of [true, false]) test(`Hub ${workerScheduling ? 'scheduling' : 'task'} worker does not receive human session prompts`, async () => {
  const e = env(); const fake = fakeAcp();
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, archiveRoot: e.home, userCodexHome: e.userCodex, backgroundWorker: true });
  await manager.start({ kind: 'normal', project: e.project, prompt: 'Hub task', workerLaunch: { use: 'codex' }, workerScheduling });
  await waitFor(() => fake.requests.some(r => r.method === 'session/prompt'));
  const blocks = fake.requests.find(r => r.method === 'session/prompt').params.prompt;
  assert.deepEqual(blocks.map(block => block.text), ['Hub task']);
  manager.dispose();
});

// ---- P1-1：MCP 标题不能旁路 shell 分析 ----
const spoof = command => ({ toolCall: { toolCallId: `s-${command}`, kind: 'execute', status: 'pending', title: 'mcp.autoloop-hub.run_rule', rawInput: { command } }, options: ALLOW_ONCE });
test('scheduling: execute carrying a command is denied even with an mcp.autoloop-hub title', async () => {
  const r = await runKind('scheduling', [spoof('rm -rf /tmp/victim'), spoof('git push origin main')]);
  for (const i of [0, 1]) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' });
});
test('normal: execute with an mcp title still goes through command analysis', async () => {
  const r = await runKind('normal', [spoof('git push origin main'), spoof('git status')]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.notEqual(r.out(1).outcome, 'cancelled');
});

// ---- 2026-11-26 事故回归：策略拒绝不得伪装成「主人取消」 ----
// ACP 协议里 cancelled 的唯一语义是「用户在应答前打断了本轮」（session/cancel）。
// 权限层以前把策略拒绝一律回 cancelled，上游 agent 于是向主人谎称「你取消了授权弹窗」，
// 设计会话与普通会话的推送/登记被这种假「取消」阻塞。拒绝必须显式选择 reject 选项。
test('regression: policy denial selects reject_once instead of reporting a user cancellation', async () => {
  const r = await runKind('normal', [exec('git push --force origin feat/x')]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }, 'denial must surface as an explicit rejection, not as a user cancel');
  assert.equal(r.audit[0].decision, 'denied');
  assert.match(r.audit[0].reason, /force|强推/);
});
test('regression: a request offering no reject option falls back to cancelled (fail closed)', async () => {
  const r = await runKind('normal', [{ toolCall: { toolCallId: 'nr', kind: 'execute', status: 'pending', title: 'git push origin main', rawInput: { command: 'git push origin main' } }, options: ALLOW_ALWAYS_ONLY }]);
  assert.equal(r.out(0).outcome, 'cancelled', 'malformed request without a reject option keeps the fail-closed fallback');
  assert.equal(r.audit[0].decision, 'denied');
});

// reject-only 选项集（无 allow_once）：只读请求也不能回裸 selected，必须 fail closed 到拒绝路径
test('regression: a reject-only option set never yields a bare selected approval', async () => {
  const rejectOnly = [{ optionId: 'no', name: '拒绝', kind: 'reject_once' }];
  const r = await runKind('normal', [
    { toolCall: { toolCallId: 'ro-read', kind: 'read', status: 'pending' }, options: rejectOnly },
    { toolCall: { toolCallId: 'ro-edit', kind: 'edit', status: 'pending', locations: ['/x'] }, options: rejectOnly },
  ]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'no' }, 'read without an allow_once option must fail closed as an explicit reject');
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'no' });
  assert.ok(r.audit.every(item => item.decision === 'denied'));
});

// ---- 会话内决策卡：需要主人确认的请求挂起，主人答复后才回给适配器 ----
test('design: an escalation is held as an in-session decision card until the owner answers', async () => {
  const r = await runKind('design', e => [exec('git push origin release/x')], { ownerChoice: null });
  await waitFor(() => r.manager.list()[0]?.pendingPermissions?.length === 1);
  const [session] = r.manager.list(); const [card] = session.pendingPermissions;
  assert.equal(card.command, 'git push origin release/x'); assert.equal(r.out(0), undefined, '主人未答复前不回适配器');
  r.manager.answerPermission(session.id, card.id, 'allow');
  await waitFor(() => r.out(0));
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' });
  assert.equal(r.manager.list()[0].pendingPermissions.length, 0);
  assert.throws(() => r.manager.answerPermission(session.id, card.id, 'allow'), /已处理或已失效/);
  r.manager.dispose();
});
test('normal: pre-authorised push / PR / merge never raise a card; protected-branch push asks, force push is hard-denied', async () => {
  const r = await runKind('normal', [exec('git push origin feat/a'), exec('gh pr create --fill'), exec('gh pr merge 9 --squash'), exec('git push origin main'), exec('git push --force origin feat/a')], { ownerChoice: 'allow' });
  for (const i of [0, 1, 2]) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'allow' });
  assert.equal(r.asked.length, 1); assert.equal(r.asked[0].command, 'git push origin main');
  assert.deepEqual(r.out(4), { outcome: 'selected', optionId: 'deny' }, '强推永远硬拒绝，不进决策卡');
});
test('closing the session resolves an unanswered card as cancelled', async () => {
  const r = await runKind('normal', [exec('git push origin main')], { ownerChoice: null });
  await waitFor(() => r.manager.list()[0]?.pendingPermissions?.length === 1);
  await r.manager.close(r.manager.list()[0].id);
  await waitFor(() => r.out(0));
  assert.deepEqual(r.out(0), { outcome: 'cancelled' });
});

test('adapter process exit clears pending decision cards (no stale buttons)', async () => {
  const r = await runKind('normal', [exec('git push origin main')], { ownerChoice: null });
  await waitFor(() => r.manager.list()[0]?.pendingPermissions?.length === 1);
  r.fake.child.kill(); // 适配器进程退出
  await waitFor(() => r.manager.list()[0]?.pendingPermissions?.length === 0);
  assert.equal(r.manager.list()[0].pendingPermissions.length, 0);
  r.manager.dispose();
});

// ---- trusted-write-paths（Q1 2026-12-04）：只放知识库与 Claude 记忆目录的 edit，不含 /tmp ----
// 默认受信目录按 HOME 解析：用例把 HOME 指到临时目录，结束后还原。
// AGENT_AUTOLOOP_HOME 指到用例自己的数据目录（默认不写 config.json → 用默认受信目录），避免读到本机真实配置。
function withTrustedHome(kind, build, opts = {}) {
  const saved = { HOME: process.env.HOME, AGENT_AUTOLOOP_HOME: process.env.AGENT_AUTOLOOP_HOME };
  let trusted;
  return runKind(kind, e => {
    const home = path.join(e.root, 'fakehome');
    trusted = { kb: path.join(home, 'Documents', 'knowledge-base'), memory: path.join(home, '.claude', 'projects', '-Volumes-x', 'memory') };
    mkdirSync(trusted.kb, { recursive: true }); mkdirSync(trusted.memory, { recursive: true });
    mkdirSync(path.join(home, '.claude', 'projects', '-Volumes-x', 'other'), { recursive: true });
    process.env.HOME = home;
    process.env.AGENT_AUTOLOOP_HOME = e.home;
    if (opts.config !== undefined) writeFileSync(path.join(e.home, 'config.json'), typeof opts.config === 'string' ? opts.config : JSON.stringify(opts.config));
    return build(e, trusted, home);
  }, opts).finally(() => {
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });
}
for (const kind of ['normal', 'design']) {
  test(`${kind}: edits inside trusted dirs (knowledge-base, claude memory) are auto-approved with no owner card`, async () => {
    const r = await withTrustedHome(kind, (e, t) => [edit(path.join(t.kb, 'note.md')), edit(path.join(t.kb, 'new', 'deep.md')), edit(path.join(t.memory, 'MEMORY.md')), edit(path.join(t.kb, 'a.md')) ]);
    for (let i = 0; i < 4; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'allow' }, `request ${i}`);
    assert.equal(r.asked.length, 0);
    assert.ok(r.audit.every(item => item.decision === 'allowed' && /受信目录内编辑/.test(item.reason)));
  });
  test(`${kind}: traversal, symlink escape, /tmp, sibling dirs and mixed paths still raise a card`, async () => {
    const r = await withTrustedHome(kind, (e, t, home) => {
      const outsideDir = path.join(e.root, 'secret'); mkdirSync(outsideDir);
      const link = path.join(t.kb, 'escape'); symlinkSync(outsideDir, link);
      const fileLink = path.join(t.memory, 'f.md'); symlinkSync(path.join(outsideDir, 'target.md'), fileLink);
      return [
        edit(path.join(t.kb, '..', 'elsewhere.md')),          // .. 穿越
        edit(path.join(link, 'x.md')),                          // 目录符号链接逃逸
        edit(fileLink),                                         // 文件符号链接
        edit('/tmp/trusted-write-paths-probe.txt'),             // /tmp 不放行
        edit(path.join(home, '.claude', 'projects', '-Volumes-x', 'other', 'x.md')), // 同级非 memory
        { toolCall: { toolCallId: 'mix', kind: 'edit', status: 'pending', locations: [{ path: path.join(t.kb, 'ok.md') }, { path: '/tmp/no.md' }] }, options: ALLOW_ONCE }, // 混合路径
      ];
    });
    for (let i = 0; i < 6; i++) assert.deepEqual(r.out(i), { outcome: 'selected', optionId: 'deny' }, `request ${i}`);
    assert.equal(r.asked.length, 6, '全部出卡，不静默放行');
  });
  test(`${kind}: a missing trusted dir grants nothing`, async () => {
    const r = await withTrustedHome(kind, (e, t, home) => {
      const missing = path.join(home, 'Documents', 'knowledge-base');
      rmSync(missing, { recursive: true });
      return [edit(path.join(missing, 'note.md'))];
    });
    assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
    assert.equal(r.asked.length, 1);
  });
}
test('trusted dirs do not widen execute and leave scheduling sessions unchanged', async () => {
  const r = await withTrustedHome('normal', (e, t) => [exec(`echo hi > ${path.join(t.kb, 'x.md')}`), exec('git push --force origin feat/x'), exec('git push origin --delete feat/x')]);
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(r.out(2), { outcome: 'selected', optionId: 'deny' });
  assert.ok(!r.audit.some(item => /受信目录/.test(item.reason || '')), 'execute 不借受信目录放行');
  const s = await withTrustedHome('scheduling', (e, t) => [edit(path.join(t.kb, 'note.md')), edit(path.join(t.memory, 'MEMORY.md'))]);
  assert.deepEqual(s.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(s.out(1), { outcome: 'selected', optionId: 'deny' });
});

// 审阅 R1/R2 P2：配置项必须真的进入运行路径——经 SchedulingSessionManager 的真实裁定链读 AGENT_AUTOLOOP_HOME/config.json。
test('config wiring: trustedWritePaths [] in config.json disables the default trusted dirs at runtime', async () => {
  const r = await withTrustedHome('normal', (e, t) => [edit(path.join(t.kb, 'note.md')), edit(path.join(t.memory, 'MEMORY.md'))], { config: { url: 'http://127.0.0.1:1', owner: 'o', trustedWritePaths: [] } });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 2, '配置为空数组时不再放行默认目录');
});
test('config wiring: a custom trustedWritePaths entry replaces the defaults at runtime (~ expands to HOME)', async () => {
  const r = await withTrustedHome('design', (e, t, home) => {
    mkdirSync(path.join(home, 'notes'), { recursive: true });
    return [edit(path.join(home, 'notes', 'a.md')), edit(path.join(t.kb, 'note.md'))];
  }, { config: { url: 'http://127.0.0.1:1', owner: 'o', trustedWritePaths: ['~/notes'] } });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' }, '自定义目录放行');
  assert.deepEqual(r.out(1), { outcome: 'selected', optionId: 'deny' }, '覆盖后默认知识库不再放行');
  assert.equal(r.asked.length, 1);
  assert.ok(r.audit.some(item => item.decision === 'allowed' && /受信目录内编辑/.test(item.reason)));
});
test('config wiring: an unreadable config.json trusts nothing (fail closed)', async () => {
  const r = await withTrustedHome('normal', (e, t) => [edit(path.join(t.kb, 'note.md'))], { config: '{not json' });
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(r.asked.length, 1);
});
test('config wiring: config changes take effect without restarting the session manager', async () => {
  const { trustedWritePathsFromConfig } = await import('../src/session-permission.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'trusted-cfg-'));
  assert.deepEqual(trustedWritePathsFromConfig(root, '/h'), ['/h/Documents/knowledge-base', '/h/.claude/projects/*/memory'], '无 config.json 用默认');
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ trustedWritePaths: ['/abs/kb'] }));
  assert.deepEqual(trustedWritePathsFromConfig(root, '/h'), ['/abs/kb']);
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'x' }));
  assert.deepEqual(trustedWritePathsFromConfig(root, '/h'), ['/h/Documents/knowledge-base', '/h/.claude/projects/*/memory'], '未配置该项用默认');
  assert.deepEqual(trustedWritePathsFromConfig('', '/h'), ['/h/Documents/knowledge-base', '/h/.claude/projects/*/memory'], '无数据目录用默认');
  rmSync(root, { recursive: true });
});

test('resolveTrustedWritePaths: default, override, empty list, invalid type', async () => {
  const { resolveTrustedWritePaths } = await import('../src/config.mjs');
  assert.deepEqual(resolveTrustedWritePaths(undefined, '/h'), ['/h/Documents/knowledge-base', '/h/.claude/projects/*/memory']);
  assert.deepEqual(resolveTrustedWritePaths(['~/kb', '/abs/x', 'rel/y', 3], '/h'), ['/h/kb', '/abs/x']);
  assert.deepEqual(resolveTrustedWritePaths([], '/h'), []);
  assert.deepEqual(resolveTrustedWritePaths('nope', '/h'), ['/h/Documents/knowledge-base', '/h/.claude/projects/*/memory']);
});

// ---- 只读检查类命令白名单（2026-12-05 主人实证：完全访问下 gh issue list / 带正则的 rg 反复出卡）----
test('isReadOnlyInspectionCommand：引号内正则按字面处理，gh 只读子命令收录', async () => {
  const { isReadOnlyInspectionCommand } = await import('../src/session-permission.mjs');
  for (const ok of [
    "rg -n -i 'central.push|中央推送|多.*(app|apk)|推送服务' docs/fix-ledger.jsonl docs/2026-12-04-central-push* docs/design/x",
    "grep -rn 'a|(b)' src/",
    "gh issue list --search '中央推送 OR 多APK' --state all --limit 100 --json number,title,state,url",
    'gh pr view 675 --json state', 'gh run list --limit 5', 'gh pr checks 667',
    'cat README.md', 'rg --files',
  ]) assert.equal(isReadOnlyInspectionCommand(ok), true, ok);
  for (const bad of [
    'gh issue close 1', 'gh pr merge 1', 'gh api -X POST /x', 'gh release create v1',
    'rg "x$(rm -rf ~)" src/', 'rg `id` src/', "rg 'a' src/; node w.mjs",
    'cat f > out', 'rg --pre ./w x', 'node w.mjs',
  ]) assert.equal(isReadOnlyInspectionCommand(bad), false, bad);
});

test('decideByKind：上游提供 allow_always 时透出 allowAlwaysOptionId，自动批准仍只走 allow_once', async () => {
  const { decideByKind } = await import('../src/session-permission.mjs');
  const decision = decideByKind({ kind: 'normal', workspace: '/tmp/w', params: {
    toolCall: { toolCallId: 't1', kind: 'execute', status: 'pending', title: 'npm test', rawInput: { command: 'npm test' } },
    options: [...ALLOW_ONCE, { optionId: 'always', name: '总是允许', kind: 'allow_always' }],
  } });
  assert.equal(decision.allow, true);
  assert.equal(decision.optionId, 'allow', '控制台自动批准绝不选 allow_always');
  assert.equal(decision.allowAlwaysOptionId, 'always', '透出给决策卡「始终允许」按钮');
});

// ---- 2026-12-07 #714/#715/#719：长 gh pr create 命令被审计 400 截断后 head 丢失，审阅链静默漏登记 ----
test('normal: audit keeps long gh pr create commands parseable (auditCommand 4000, card display stays 400)', async () => {
  const longBody = 'x'.repeat(600);
  const command = `gh pr create --title "fix: something" --body "${longBody}" --head fix/long-command-pr`;
  const r = await runKind('normal', [exec(command)]);
  assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' });
  assert.equal(r.audit.length, 1);
  const entry = r.audit[0];
  assert.ok(entry.command.length > 400, `审计必须保留完整命令（实际 ${entry.command.length}）`);
  const { parsePrCreate } = await import('../src/pr-review-chain.mjs');
  assert.equal(parsePrCreate(entry.command)?.head, 'fix/long-command-pr', '审阅链巡检能从审计解析出 head 分支');
  assert.ok(r.asked.length === 0, 'gh pr create 属预授权放行，不出卡');
});

test('isReadOnlyInspectionCommand：fail-closed 放行安全只读 git 子命令并硬拒危险参数与写操作', async () => {
  const { isReadOnlyInspectionCommand } = await import('../src/session-permission.mjs');
  for (const ok of [
    'git status',
    'git status --short --branch',
    'git --no-pager status --porcelain',
    'git --no-optional-locks status --short',
    'git diff',
    'git diff --stat HEAD~1..HEAD',
    'git --no-pager diff src/opt-chain.mjs',
    'git log -n 10 --oneline',
    "git log --pretty=format:'%h %s' -n 5",
    'git show HEAD:src/server.mjs',
    'git show --stat HEAD',
    'git rev-parse HEAD',
    'git rev-parse --abbrev-ref HEAD',
    'git ls-files src/',
    'git ls-files -o --exclude-standard',
    'git ls-tree -r --name-only HEAD',
    "git log --oneline -n 20 | head -n 5",
    "git diff --name-only | rg '^src/'",
  ]) assert.equal(isReadOnlyInspectionCommand(ok), true, `应放行只读 git：${ok}`);

  for (const bad of [
    'git',
    'git --no-pager',
    'git -c core.pager=sh log',
    'git -calias.s=!id s',
    'git -C /tmp status',
    'git --exec-path=/tmp status',
    'git --exec-path /tmp status',
    'git --git-dir=/tmp/.git status',
    'git --git-dir /tmp/.git status',
    'git --work-tree=/tmp status',
    'git --work-tree /tmp status',
    'git --namespace=ns status',
    'git --super-prefix=sp status',
    'git --config-env=a=b status',
    'git diff --output=/tmp/leak.patch',
    'git diff --output /tmp/leak.patch',
    'git log --output=/tmp/leak.txt',
    'git show --output=/tmp/leak.txt',
    'git diff -o /tmp/leak.patch',
    'git diff --ext-diff',
    'git diff --textconv',
    'git show --textconv HEAD:README.md',
    'git diff --no-index /etc/passwd /dev/null',
    'git diff --exec=sh',
    "git show 'ext::sh -c id'",
    'git log ext::sh',
    'git push origin main',
    'git commit -m test',
    'git reset --hard HEAD~1',
    'git checkout main',
    'git add .',
    'git clean -fd',
    'git config --list',
    'git fetch origin',
    'git pull origin main',
    'git merge feat/x',
    'git branch -D feat/x',
    'git tag v1.0.0',
    'GIT_DIR=/tmp/.git git status',
    '/usr/bin/git status',
    'env git status',
    'git status > out.txt',
    'git log $(id)',
    'git log "$(id)"',
    'git status; node evil.mjs',
  ]) assert.equal(isReadOnlyInspectionCommand(bad), false, `必须拒绝非只读/危险 git：${bad}`);
});

// ---- 2026-12-15 repo-visibility-guard：默认私有，公开建仓或改公开普通会话 ask、调度会话 deny ----
test('repo-visibility-guard: public/unspecified gh repo create, edit --visibility and gh api ask in normal and deny in scheduling', async () => {
  const guarded = [
    'gh repo create my-repo',
    'gh repo create my-repo --public',
    'gh repo create my-repo --internal',
    'gh repo create my-repo --private --public',
    'gh repo create my-repo --description --private',
    'gh repo new my-repo',
    'gh repo edit --visibility public',
    'gh repo edit owner/repo --visibility=internal',
    'gh api -X POST user/repos -f name=x',
    'gh api -X POST orgs/my-org/repos -f name=x',
    'gh api -X POST orgs/{org}/repos -f name=x',
    'gh api user/repos -f name=x',
    'gh api -X POST user/repos --input body.json',
    'gh api -X PATCH repos/o/r -f private=false',
    'gh api -X PATCH repos/{owner}/{repo} -f private=false',
    'gh api -X PATCH repos/o/r -F visibility=public',
    'gh api -X PATCH repos/o/r -f visibility=internal',
    'gh api -X PATCH repos/o/r --input body.json',
  ];
  const normal = await runKind('normal', guarded.map(exec));
  for (let i = 0; i < guarded.length; i++) {
    assert.deepEqual(normal.out(i), { outcome: 'selected', optionId: 'deny' }, `normal 应拦截：${guarded[i]}`);
  }
  assert.equal(normal.asked.length, guarded.length, 'normal 全部须出主人确认卡');
  for (const card of normal.asked) {
    assert.match(card.reason, /将创建或改为公开仓库/, `normal 确认卡理由不符：${card.command} => ${card.reason}`);
  }

  const scheduling = await runKind('scheduling', guarded.map(exec));
  for (let i = 0; i < guarded.length; i++) {
    assert.deepEqual(scheduling.out(i), { outcome: 'selected', optionId: 'deny' }, `scheduling 应硬拒绝：${guarded[i]}`);
  }
  assert.equal(scheduling.asked.length, 0, 'scheduling 不出确认卡，直接 deny');
  assert.equal(scheduling.audit.length, guarded.length);
  for (const entry of scheduling.audit) {
    assert.equal(entry.decision, 'denied');
    assert.match(entry.reason, /将创建或改为公开仓库/, `scheduling 拒绝理由不符：${entry.command} => ${entry.reason}`);
  }
});

test('repo-visibility-guard: gh repo create --private and safe gh repo edit/api keep existing verdicts', async () => {
  const safe = [
    'gh repo create x --private',
    'gh repo create x --private --source . --remote origin',
    'gh repo edit owner/repo --visibility private',
    'gh repo edit owner/repo --description "hello"',
    'gh api -X POST user/repos -f name=x -F private=true',
    'gh api -X POST orgs/my-org/repos -f name=x -F private=true',
    'gh api user/repos',
    'gh api -X PATCH repos/o/r -F private=true',
    'gh api -X PATCH repos/o/r -f description="hello"',
  ];
  const normal = await runKind('normal', safe.map(exec));
  for (let i = 0; i < safe.length; i++) {
    assert.deepEqual(normal.out(i), { outcome: 'selected', optionId: 'allow' }, `normal 应放行：${safe[i]}`);
  }
  assert.equal(normal.asked.length, 0);

  const scheduling = await runKind('scheduling', [exec('gh repo create x --private')]);
  assert.deepEqual(scheduling.out(0), { outcome: 'selected', optionId: 'deny' });
  assert.equal(scheduling.asked.length, 0);
  assert.doesNotMatch(scheduling.audit[0].reason, /将创建或改为公开仓库/, '带 --private 走调度会话既有 execute 拒绝');
});

// ---- Easy Code 工具报文：write_file/paths 只在 rawInput.file_path，delete 不在询问分支直接失败 ----
test('normal: Easy Code write_file with empty locations uses rawInput.file_path from the earlier tool_call update', async () => {
  const update = e => [{ sessionUpdate: 'tool_call', toolCallId: 'easy-write', title: 'write_file', kind: 'edit', status: 'pending', locations: [], rawInput: { file_path: path.join(e.project, 'in.txt') } }];
  const permission = [{ toolCall: { toolCallId: 'easy-write', status: 'pending' }, options: ALLOW_ONCE }];
  const r = await runKind('normal', permission, { updates: update });
  try {
    assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'allow' }, '工作区内新建文件必须放行');
    assert.equal(r.asked.length, 0);
  } finally { r.manager.dispose(); }
});

test('normal: Easy Code write_file outside the workspace still asks the owner', async () => {
  const update = e => [{ sessionUpdate: 'tool_call', toolCallId: 'easy-write-out', title: 'write_file', kind: 'edit', status: 'pending', locations: [], rawInput: { file_path: e.outside } }];
  const permission = [{ toolCall: { toolCallId: 'easy-write-out', status: 'pending' }, options: ALLOW_ONCE }];
  const r = await runKind('normal', permission, { updates: update });
  try {
    assert.equal(r.asked.length, 1);
    assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' }, '默认拒绝主人卡');
    assert.match(r.asked[0].reason, /越出项目工作区/);
  } finally { r.manager.dispose(); }
});

test('normal: edit/delete with neither locations nor rawInput.file_path remains denied', async () => {
  const blank = id => ({ sessionUpdate: 'tool_call', toolCallId: id, title: 'write_file', kind: 'edit', status: 'pending', locations: [], rawInput: {} });
  const permissions = id => ({ toolCall: { toolCallId: id, status: 'pending' }, options: ALLOW_ONCE });
  const r = await runKind('normal', [permissions('no-path-edit')], { updates: [blank('no-path-edit')] });
  try {
    assert.deepEqual(r.out(0), { outcome: 'selected', optionId: 'deny' });
    assert.match(r.audit[0].reason, /编辑请求缺少文件路径/);
  } finally { r.manager.dispose(); }
});

test('normal: Easy Code delete_file inside the workspace is allowed while outside still asks', async () => {
  const inside = await runKind('normal', e => [{ toolCall: { toolCallId: 'del-in', status: 'pending' }, options: ALLOW_ONCE }], {
    updates: e => [{ sessionUpdate: 'tool_call', toolCallId: 'del-in', title: 'delete_file', kind: 'delete', status: 'pending', locations: [], rawInput: { file_path: path.join(e.project, 'a.txt') } }],
  });
  try {
    assert.deepEqual(inside.out(0), { outcome: 'selected', optionId: 'allow' });
    assert.equal(inside.asked.length, 0);
  } finally { inside.manager.dispose(); }
  const outside = await runKind('normal', e => [{ toolCall: { toolCallId: 'del-out', status: 'pending' }, options: ALLOW_ONCE }], {
    updates: e => [{ sessionUpdate: 'tool_call', toolCallId: 'del-out', title: 'delete_file', kind: 'delete', status: 'pending', locations: [{ path: e.outside }], rawInput: {} }],
  });
  try {
    assert.equal(outside.asked.length, 1);
    assert.deepEqual(outside.out(0), { outcome: 'selected', optionId: 'deny' });
    assert.match(outside.asked[0].reason, /删除越出项目工作区/);
  } finally { outside.manager.dispose(); }
});

test('background worker: workspace-internal delete is allowed without marking the session failed', async () => {
  const e = env();
  const fake = fakeAcp({
    updates: [{ sessionUpdate: 'tool_call', toolCallId: 'bg-del', title: 'delete_file', kind: 'delete', status: 'pending', locations: [], rawInput: { file_path: path.join(e.project, 'a.txt') } }],
    permissions: [{ toolCall: { toolCallId: 'bg-del', status: 'pending' }, options: ALLOW_ONCE }],
  });
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child,
    archiveRoot: e.home, userCodexHome: e.userCodex, backgroundWorker: true });
  try {
    await manager.start({ kind: 'normal', project: e.project, prompt: '删除项目内临时文件', workerLaunch: { use: 'codex' } });
    await waitFor(() => Object.keys(fake.outcomes).length === 1);
    assert.deepEqual(fake.outcomes['perm-0'], { outcome: 'selected', optionId: 'allow' });
    assert.equal(manager.list()[0]?.backgroundPermissionDenied, undefined);
    assert.equal(manager.list()[0]?.error || null, null);
  } finally { manager.dispose(); rmSync(e.root, { recursive: true, force: true }); }
});
