// 调度会话受控取消 DAG run 的权限矩阵单元测试（#1512 / scheduling-cancel 节点）。
// 只测 src/session-permission.mjs 的 decideByKind 裁定：受控取消入口精确放行，
// 其余 HTTP/curl 写操作、任意 URL、越权 MCP 调用维持既有硬拒绝，不降级。
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeCommand, decideByKind, HUB_SERVER, HUB_CANCEL_TOOL } from '../src/session-permission.mjs';

const ALLOW_ONCE = [{ optionId: 'allow', kind: 'allow_once' }];
const REJECT_ONCE = [{ optionId: 'deny', kind: 'reject_once' }];
const options = [...ALLOW_ONCE, ...REJECT_ONCE];

const cancelCall = (id, rawInput, title = `mcp.${HUB_SERVER}.${HUB_CANCEL_TOOL}`) => ({
  toolCall: { toolCallId: id, kind: 'execute', status: 'pending', title, rawInput },
  options,
});
const decide = (kind, params) => decideByKind({ kind, params, known: {}, workspace: '/tmp/project', writableDir: '/tmp/home/scripts' });

test('scheduling: controlled dag_cancel with a well-formed runId is approved once', () => {
  for (const runId of ['run-123', 'abc_DEF-09', 'x'.repeat(128)]) {
    const r = decide('scheduling', cancelCall(`ok-${runId.length}`, { runId }));
    assert.equal(r.allow, true, `runId=${runId.slice(0, 20)} must be permitted`);
    assert.equal(r.optionId, 'allow');
    assert.ok(r.reason.includes(HUB_CANCEL_TOOL));
  }
});

test('scheduling: dag_cancel missing or malformed runId is denied (fail closed, never ask)', () => {
  const bad = [undefined, null, '', '   ', '../rules', 'a/b', 'run id', 'x'.repeat(129), 42, { id: 'run-1' }, ['run-1']];
  for (const [i, runId] of bad.entries()) {
    const r = decide('scheduling', cancelCall(`bad-${i}`, runId === undefined ? {} : { runId }));
    assert.equal(r.allow, false, `runId=${JSON.stringify(runId)} must be denied`);
    assert.equal(r.ask, undefined, 'denials must not fall back to ask');
    assert.equal(r.optionId, 'deny');
    assert.ok(r.reason.includes(HUB_CANCEL_TOOL) || r.reason.includes('runId'));
  }
});

test('scheduling: dag_cancel carrying a command is denied even with the hub title (spoof guard)', () => {
  const r = decide('scheduling', cancelCall('spoof', { runId: 'run-1', command: 'curl -X POST http://127.0.0.1:50761/api/dag-runs/1/cancel' }));
  assert.equal(r.allow, false);
  assert.equal(r.optionId, 'deny');
});

test('scheduling: foreign server named like the hub, or non-hub cancel tool, stays denied', () => {
  const foreign = decide('scheduling', cancelCall('evil', { runId: 'run-1' }, `mcp.evil-server.${HUB_CANCEL_TOOL}`));
  assert.equal(foreign.allow, false);
  assert.equal(foreign.optionId, 'deny');
  const otherTool = decide('scheduling', cancelCall('other', { runId: 'run-1' }, `mcp.${HUB_SERVER}.merge_pr`));
  assert.equal(otherTool.allow, false, 'unlisted hub tool remains denied for scheduling');
});

test('scheduling: raw curl/execute/fetch toward the cancel endpoint or any URL stays hard-denied', () => {
  const exec = command => ({ toolCall: { toolCallId: `x-${command}`, kind: 'execute', status: 'pending', title: command, rawInput: { command } }, options });
  const curl = decide('scheduling', exec('curl -X POST http://127.0.0.1:50761/api/dag-runs/run-1/cancel'));
  assert.equal(curl.allow, false);
  assert.equal(curl.optionId, 'deny');
  const anyUrl = decide('scheduling', exec('curl -X POST https://evil.example.com/anything'));
  assert.equal(anyUrl.allow, false);
  const fetchReq = decide('scheduling', { toolCall: { toolCallId: 'f1', kind: 'fetch', status: 'pending', title: 'network access' }, options });
  assert.equal(fetchReq.allow, false);
  assert.equal(fetchReq.optionId, 'deny');
});

test('normal/design sessions keep the pre-existing generic MCP policy for dag_cancel (no matrix change)', () => {
  for (const kind of ['normal', 'design']) {
    const r = decide(kind, cancelCall(`${kind}-1`, { runId: 'run-1' }));
    assert.equal(r.allow, true, `${kind} sessions follow the owner-approved generic MCP policy`);
    assert.equal(r.optionId, 'allow');
  }
});

test('scheduling: hard denials untouched — force push, cross-workspace delete, unknown request', () => {
  const exec = (id, command) => ({ toolCall: { toolCallId: id, kind: 'execute', status: 'pending', title: command, rawInput: { command } }, options });
  const forcePush = decide('normal', exec('fp', 'git push --force origin feat/x'));
  assert.equal(forcePush.allow, false, 'force push remains a hard denial');
  const unknown = decide('scheduling', { toolCall: { toolCallId: 'u1', status: 'pending' }, options });
  assert.equal(unknown.allow, false);
  assert.equal(unknown.optionId, 'deny');
});

// ---- 2.6.3 后台 worker 权限误拦五连修（#1624/#1487/#1618/#1486/#1613，含 P0-6 安全反例） ----
function makeTempDirs(t, prefix = 'worker-perm-') {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  const workspace = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, workspace, outside };
}

function execReq(command, cwd) {
  return {
    toolCall: { toolCallId: `cmd-${command.slice(0, 24)}`, kind: 'execute', status: 'pending', title: 'bash', rawInput: cwd ? { command, cwd } : { command } },
    options,
  };
}

function gitIn(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
}

function initGitRepo(dir, branch = 'feat/test-branch') {
  mkdirSync(dir, { recursive: true });
  gitIn(dir, ['init', '-b', branch]);
  gitIn(dir, ['config', 'user.email', 'test@example.com']);
  gitIn(dir, ['config', 'user.name', 'Test User']);
  writeFileSync(path.join(dir, 'README.md'), 'init\n');
  gitIn(dir, ['add', 'README.md']);
  gitIn(dir, ['commit', '-m', 'init']);
}

test('#1624: cd with command substitution allows /dev/null redirects while blocking real writes', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-1624-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });
  for (const command of [
    'cd "$(pwd)" && ls scripts 2>/dev/null',
    'cd "$(pwd)" && git status --short && git log --oneline -3 && git branch --show-current && ls scripts | head -30 && ls tests/scripts 2>/dev/null && ls docs/design-review-annotator-dmg 2>/dev/null',
    'cd "$(pwd)" && ls scripts > /dev/null',
    'cd "$(pwd)" && ls scripts 2>&1',
    '(cd "$(pwd)" && ls scripts 2>/dev/null) > /dev/null',
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }
  for (const command of [
    'cd "$(pwd)" && echo hi > /etc/x',
    'cd "$(pwd)" && echo hi > result.txt',
    'cd "$(pwd)" && ls 2>/dev/null && echo hi > /etc/x',
    'cd "$(pwd)" && ls > /dev/null/foo',
    "cd \"$(pwd)\" && bash -c 'echo hi > result.txt'",
    `cd "$TARGET" && > ${outside}/x.txt`,
    `(cd "$(pwd)" && ls 2>/dev/null) > ${outside}/build.log`,
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must stay blocked`);
    assert.equal(r.ask, true, `${command} must ask`);
  }
});

test('#1487: quoted heredoc bodies skip redirects; unquoted heredocs block command substitutions; headers stay checked', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-1487-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });

  const reproQuoted = [
    'mkdir -p .tmp',
    "cat > .tmp/run-accept.sh <<'EOF'",
    '#!/bin/zsh',
    'WT=$(pwd)',
    'LOG=$WT/.tmp/accept-results.txt',
    ': > $LOG',
    'run_cmd() { local logf="$WT/.tmp/$name.log"; echo ok > $logf; }',
    'EOF',
    'echo done',
  ].join('\n');
  for (const command of [
    reproQuoted,
    'cat > .tmp/run.sh <<"EOF"\nWT=$(pwd)\n: > $LOG\nEOF',
    'cat > .tmp/run.sh <<\\EOF\nWT=$(pwd)\n: > $LOG\nEOF',
    "cat > .tmp/run.sh <<'E'OF\nWT=$(pwd)\n: > $LOG\nEOF",
    "cat > .tmp/run.sh <<-'EOF'\n\t: > $LOG\n\tEOF",
    'cat > .tmp/run.sh <<EOF\n: > $LOG\necho ok > $logf\nEOF',
    "cat <<'EOF' > .tmp/a.sh\n: > $LOG\nEOF",
    'cat <<< hi',
    "paste <<'A' <<'B'\n: > $X\nA\n: > $Y\nB",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }

  // 反例：头部越界、正文后越界、无引号 heredoc 命令替换、未闭合与缺定界符全部拦截。
  for (const command of [
    `cat > ${outside}/run.sh <<'EOF'\n: > $LOG\nEOF`,
    `cat <<'EOF' > ${outside}/run.sh\n: > $LOG\nEOF`,
    `cat > .tmp/run.sh <<'EOF'\nhello\nEOF\necho hi > ${outside}/bad.txt`,
    'cat > .tmp/run.sh <<EOF\nWT=$(pwd)\n: > $LOG\nEOF',
    'cat > .tmp/run.sh <<EOF\nX=`id`\nEOF',
    'cat > .tmp/run.sh <<EOF\nX=\\\\$(id)\nEOF',
    "cat > .tmp/run.sh <<'EOF'\n: > $LOG",
    'cat <<\nhello',
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must stay blocked`);
    assert.equal(r.ask, true, `${command} must ask`);
  }

  // 无引号 heredoc 内嵌硬拒绝命令仍按 deny 拦截。
  const hardDeny = decideIn('cat > .tmp/run.sh <<EOF\n$(git push --force origin feat/x)\nEOF');
  assert.equal(hardDeny.allow, false);
  assert.equal(hardDeny.ask, undefined);

  // 无引号 heredoc 含命令替换时不得保留 docs-only main push 标记。
  const mainPush = analyzeCommand('true <<EOF\n$(id)\nEOF\ngit push origin main');
  assert.equal(mainPush.ask, true);
  assert.equal(mainPush.pushTargets, undefined);
});

test('#1618: ViewImage permits only non-empty workspace paths and keeps scheduling/outside/spoof blocked', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-1618-');
  const sub = path.join(workspace, 'qa');
  mkdirSync(sub, { recursive: true });
  const insideFile = path.join(sub, 'frame.png');
  const outsideFile = path.join(outside, 'secret.png');
  const linkFile = path.join(workspace, 'escape.png');
  writeFileSync(insideFile, 'png');
  writeFileSync(outsideFile, 'png');
  symlinkSync(outsideFile, linkFile);

  const viewReq = (rawInput, locations = [], title = 'ViewImage') => ({
    toolCall: { toolCallId: 'vi', kind: 'other', status: 'pending', title, locations, rawInput },
    options,
  });
  const call = (kind, rawInput, locations = [], title = 'ViewImage') =>
    decideByKind({ kind, params: viewReq(rawInput, locations, title), known: {}, workspace, writableDir: outside });

  assert.equal(call('normal', { file_path: insideFile }).allow, true);
  assert.equal(call('normal', { image_path: insideFile }).allow, true);
  assert.equal(call('normal', { path: 'qa/frame.png' }).allow, true);
  assert.equal(call('design', { file_path: insideFile }).allow, true);

  for (const bad of [
    [{ file_path: outsideFile }, []],
    [{ image_path: outsideFile }, []],
    [{ path: '../outside/secret.png' }, []],
    [{ file_path: linkFile }, []],
    [{}, []],
    [{ file_path: '   ' }, []],
    [{ file_path: 42 }, []],
    [{ file_path: insideFile, image_path: outsideFile }, []],
    [{ path: outsideFile }, [{ path: insideFile }]],
    [{ file_path: insideFile }, [{ path: outsideFile }]],
    [{ file_path: insideFile, command: 'rm -rf /' }, []],
    [{ file_path: insideFile }, [], 'ViewImageAndUpload'],
  ]) {
    const r = call('normal', bad[0], bad[1], bad[2]);
    assert.equal(r.allow, false, `ViewImage ${JSON.stringify(bad)} must be blocked`);
    assert.equal(r.ask, true, `ViewImage ${JSON.stringify(bad)} must ask`);
  }

  const sched = call('scheduling', { file_path: insideFile });
  assert.equal(sched.allow, false);
  assert.equal(sched.ask, undefined);
});

test('#1486: DeferExecuteTool unwraps valid MCP tool names and preserves scheduling HUB_SERVER isolation', () => {
  const deferReq = (rawInput, title = 'DeferExecuteTool') => ({
    toolCall: { toolCallId: 'df', kind: 'other', status: 'pending', title, rawInput },
    options,
  });
  const call = (kind, rawInput, title = 'DeferExecuteTool') =>
    decideByKind({ kind, params: deferReq(rawInput, title), known: {}, workspace: '/tmp/project', writableDir: '/tmp/home/scripts' });

  // 正例：普通/设计会话解包合法 MCP；调度会话仅放行 Hub 白名单与合法 dag_cancel。
  assert.equal(call('normal', { toolName: 'mcp__autoloop-hub__list_runs', arguments: {} }).allow, true);
  assert.equal(call('normal', { toolName: 'mcp__exa__web_search', arguments: {} }).allow, true);
  assert.equal(call('design', { toolName: 'mcp__autoloop-hub__list_runs', arguments: {} }).allow, true);
  assert.equal(call('scheduling', { toolName: 'mcp__autoloop-hub__list_runs', arguments: {} }).allow, true);
  assert.equal(call('scheduling', { toolName: 'mcp__autoloop-hub__dag_cancel', arguments: { runId: 'run-123' } }).allow, true);

  // 反例：调度会话严守 HUB_SERVER 白名单；非 MCP / 畸形 / 带 command 均拦截。
  for (const rawInput of [
    { toolName: 'mcp__evil-server__run_rule', arguments: {} },
    { toolName: 'mcp__autoloop-hub__merge_pr', arguments: {} },
    { toolName: 'mcp__autoloop-hub__dag_cancel', arguments: { runId: '../bad' } },
    { toolName: 'mcp__autoloop-hub__dag_cancel', arguments: {} },
    { toolName: 'Bash', arguments: {} },
    {},
  ]) {
    const r = call('scheduling', rawInput);
    assert.equal(r.allow, false, `scheduling DeferExecuteTool ${JSON.stringify(rawInput)} must be denied`);
    assert.equal(r.ask, undefined);
  }
  for (const [rawInput, title] of [
    [{ toolName: 'Bash', arguments: {} }, 'DeferExecuteTool'],
    [{}, 'DeferExecuteTool'],
    [{ toolName: 'mcp__autoloop-hub__', arguments: {} }, 'DeferExecuteTool'],
    [{ toolName: 'mcp____list_runs', arguments: {} }, 'DeferExecuteTool'],
    [{ toolName: 'mcp__a.b__list_runs', arguments: {} }, 'DeferExecuteTool'],
    [{ toolName: 'mcp__autoloop-hub__list_runs', command: 'id' }, 'DeferExecuteTool'],
    [{ toolName: 'mcp__autoloop-hub__list_runs', arguments: { command: 'id' } }, 'DeferExecuteTool'],
    [{ toolName: 'mcp__autoloop-hub__list_runs', arguments: {} }, 'NotDeferExecuteTool'],
  ]) {
    const r = call('normal', rawInput, title);
    assert.equal(r.allow, false, `normal DeferExecuteTool ${JSON.stringify({ rawInput, title })} must stay blocked`);
    assert.equal(r.ask, true);
  }
});

test('#1613: git push [-u] origin HEAD resolves current branch inside trusted workspace and blocks TOCTOU/protected/detached', t => {
  const { root, workspace, outside } = makeTempDirs(t, 'perm-1613-');
  const decideIn = (command, ws = workspace, cwd = ws) =>
    decideByKind({ kind: 'normal', workspace: ws, trustedWritePaths: [], params: execReq(command, cwd) });

  // 正例：普通仓库 feat 分支、子目录 cd、以及真实 git worktree（.git 为文件）。
  initGitRepo(workspace, 'feat/dag-worker-head');
  const sub = path.join(workspace, 'sub');
  mkdirSync(sub, { recursive: true });
  assert.equal(decideIn('git push -u origin HEAD 2>&1 | tail -15').allow, true);
  assert.equal(decideIn('git status && git push -u origin HEAD').allow, true);
  assert.equal(decideIn(`cd ${sub} && git push -u origin HEAD 2>&1 | tail -15`).allow, true);

  const worktreeDir = path.join(root, 'wt-feat');
  gitIn(workspace, ['worktree', 'add', '-b', 'fix/wt-branch', worktreeDir]);
  assert.equal(decideIn('git push -u origin HEAD 2>&1 | tail -15', worktreeDir).allow, true);

  // 反例：前序切分支/改目录/命令替换/混合推送/越界重定向必须 fail-closed。
  for (const command of [
    'git checkout main && git push -u origin HEAD',
    'git switch main && git push -u origin HEAD',
    'git branch -M main && git push -u origin HEAD',
    'git reset --soft main && git push -u origin HEAD',
    `git -C ${outside} push -u origin HEAD`,
    `git -C ${workspace} push -u origin HEAD`,
    `GIT_DIR=${outside}/.git git push -u origin HEAD`,
    'cd "$DIR" && git push -u origin HEAD',
    `cd ${outside} && git push -u origin HEAD`,
    'echo $(git switch main) && git push -u origin HEAD',
    'git push -u origin HEAD && git push -u origin main',
    `git push -u origin HEAD 2>${outside}/err.log`,
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must stay blocked`);
    assert.equal(r.ask, true, `${command} must ask`);
    assert.equal(r.pushTargets, undefined, `${command} must not carry pushTargets`);
  }

  // 反例：强推 HEAD 仍为硬拒绝；HEAD:main 维持既有 pushTargets/pushSources。
  const forceHead = decideIn('git push --force origin HEAD');
  assert.equal(forceHead.allow, false);
  assert.equal(forceHead.ask, undefined);
  const plusHead = decideIn('git push origin +HEAD');
  assert.equal(plusHead.allow, false);
  assert.equal(plusHead.ask, undefined);
  const headToMain = decideIn('git push origin HEAD:main');
  assert.equal(headToMain.ask, true);
  assert.deepEqual(headToMain.pushTargets, ['main']);
  assert.deepEqual(headToMain.pushSources, ['HEAD']);

  // 反例：main / master / release / detached HEAD。
  for (const branch of ['main', 'master', 'release/v1']) {
    const repo = path.join(root, `repo-${branch.replace('/', '-')}`);
    initGitRepo(repo, branch);
    const r = decideIn('git push -u origin HEAD', repo);
    assert.equal(r.allow, false, `branch ${branch} must stay blocked`);
    assert.equal(r.ask, true, `branch ${branch} must ask`);
    assert.equal(r.pushTargets, undefined);
  }
  const detached = path.join(root, 'repo-detached');
  initGitRepo(detached, 'feat/detach');
  gitIn(detached, ['checkout', '--detach', 'HEAD']);
  const detachedRes = decideIn('git push -u origin HEAD', detached);
  assert.equal(detachedRes.allow, false);
  assert.equal(detachedRes.ask, true);

  // 反例：workspace 非 git 仓库，即使父目录是 feat 分支 repo 也绝不能越界向上读取 .git。
  const childNonRepo = path.join(workspace, 'nested-non-repo');
  mkdirSync(childNonRepo, { recursive: true });
  assert.equal(decideIn('git push -u origin HEAD', childNonRepo).ask, true);

  // 反例：refs/heads/<branch> 被篡改为 symref（指向 main）时 fail-closed。
  const spoofRepo = path.join(root, 'repo-symref');
  initGitRepo(spoofRepo, 'feat/symref');
  writeFileSync(path.join(spoofRepo, '.git', 'refs', 'heads', 'feat', 'symref'), 'ref: refs/heads/main\n');
  assert.equal(decideIn('git push -u origin HEAD', spoofRepo).ask, true);
});

test('rework P1-1: SHELLS heredoc bodies are recursively analyzed and write-boundary checked', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-rework-p1-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });

  // 硬拒绝命令不得被 bash/env bash/管道/命令替换 heredoc 绕过。
  for (const command of [
    "bash <<'EOF'\ngit push --force origin feat/x\nEOF",
    "bash <<-'EOF'\n\tgit push --force origin feat/x\n\tEOF",
    "env bash -s <<'EOF'\ngit push --force origin feat/x\nEOF",
    "cat <<'EOF' | bash\ngit push --force origin feat/x\nEOF",
    "cat <<'EOF' |& bash\ngit push --force origin feat/x\nEOF",
    "cat <<'EOF' 2>&1 | bash\ngit push --force origin feat/x\nEOF",
    "bash -c \"$(cat <<'EOF'\ngit push --force origin feat/x\nEOF\n)\"",
    "echo \"$(bash <<'EOF'\ngit push --force origin feat/x\nEOF\n)\"",
    "bash <<'EOF'\nsh <<'INNER'\ngit push --force origin feat/x\nINNER\nEOF",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must be denied`);
    assert.equal(r.ask, undefined, `${command} must hard-deny, not ask`);
  }

  // sh heredoc 直推 main 必须拦截且不带 pushTargets。
  const shMain = decideIn("sh <<'EOF'\ngit push origin main\nEOF");
  assert.equal(shMain.allow, false);
  assert.equal(shMain.ask, true);
  assert.equal(shMain.pushTargets, undefined);
  const subShMain = analyzeCommand("echo \"$(sh <<'EOF'\ngit push origin main\nEOF\n)\"");
  assert.equal(subShMain.ask, true);
  assert.equal(subShMain.pushTargets, undefined);

  // zsh/bash heredoc 越界写入与 cd 后的相对写入必须拦截。
  for (const command of [
    `zsh <<'EOF'\necho hi > ${outside}/pwn.txt\nEOF`,
    `cd ${outside} && zsh <<'EOF'\necho hi > pwn.txt\nEOF`,
    "cd \"$DIR\" && zsh <<'EOF'\necho hi > pwn.txt\nEOF",
    `cat <<'EOF' | sh\necho hi > ${outside}/pwn.txt\nEOF`,
    `echo "$(cd ${outside} && bash <<'EOF'\necho hi > pwn.txt\nEOF\n)"`,
    `bash <<'EOF'\ncd ${outside}\necho hi > pwn.txt\nEOF`,
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must stay blocked`);
    assert.equal(r.ask, true, `${command} must ask`);
  }

  // 非 shell 命令（cat 写脚本）保持跳过正文；无害 shell heredoc 与工作区内写入仍放行。
  for (const command of [
    "cat > .tmp/run.sh <<'EOF'\ngit push --force origin feat/x\n: > $LOG\nEOF",
    "cat > .tmp/run.sh <<'EOF'\necho ok\nEOF\nbash .tmp/run.sh",
    "bash <<'EOF'\necho ok\nEOF",
    "zsh <<'EOF'\necho hi > .tmp/ok.txt\nEOF",
    "cd \"$DIR\" && zsh <<'EOF'\necho hi 2>/dev/null\nEOF",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }
});

test('rework P2-1: pushDirs keeps caller cwd (null) in consistency check so child repo cd cannot bind main HEAD push', t => {
  const { workspace } = makeTempDirs(t, 'perm-rework-p2-1-');
  initGitRepo(workspace, 'main');
  const sub = path.join(workspace, 'sub');
  initGitRepo(sub, 'feat/sub');

  const mixedHead = `git push -u origin HEAD && cd ${sub} && git push origin feat/sub`;
  const r = decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(mixedHead, workspace) });
  assert.equal(r.allow, false, 'main HEAD push must not be bound to child feat/sub repo');
  assert.equal(r.ask, true);
  assert.equal(r.headPush, undefined);
  assert.equal(r.pushTargets, undefined);

  const analyzed = analyzeCommand(`git push origin main && cd ${sub} && git push origin main`);
  assert.equal(analyzed.ask, true);
  assert.equal(analyzed.pushTargets, undefined, 'caller cwd and child repo push must drop pushTargets');
});

test('rework P2-2: arithmetic bit-shifts and double-quoted $(cat <<EOF) with inner quotes are allowed while unterminated heredocs stay blocked', t => {
  const { workspace } = makeTempDirs(t, 'perm-rework-p2-2-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });

  for (const command of [
    'echo $((1 << 2))',
    'echo "$((1 << 2))"',
    'echo $(((1 + 2) << 2))',
    '((1 << 2))',
    'if ((a << 2)); then echo ok; fi',
    'for ((i = 1 << 2; i < 10; i++)); do echo $i; done',
    'gh pr create --title "fix" --body "$(cat <<\'EOF\'\nFix "cat <<\'EOF\'" handling\nEOF\n)"',
    'git commit -m "$(cat <<\'EOF\'\nFix "cat <<\'EOF\'" and ) paren\nEOF\n)"',
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }

  // 反例：真实未闭合 heredoc（含双引号 $(...) 内）与多行双括号子壳里的 shell heredoc 仍拦截。
  const unterminatedInSub = decideIn('gh pr create --title "fix" --body "$(cat <<\'EOF\'\nhello\n)"');
  assert.equal(unterminatedInSub.allow, false);
  assert.equal(unterminatedInSub.ask, true);

  const subshellInDoubleParen = decideIn("((bash <<'EOF'\ngit push --force origin feat/x\nEOF\n))");
  assert.equal(subshellInDoubleParen.allow, false);
  assert.equal(subshellInDoubleParen.ask, undefined);
});
test('rework#2 P1-1: shell heredoc after command substitution args / reserved words is still reviewed', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-rework2-p1-1-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });
  for (const command of [
    "bash -s $(echo arg) <<'EOF'\ngit push --force origin main\nEOF",
    "cat <<'EOF' | bash -s $(echo arg)\ngit push --force origin main\nEOF",
    "if true; then bash <<'EOF'\ngit push --force origin main\nEOF\nfi",
    "for i in 1; do sh <<'EOF'\ngit push --force origin main\nEOF\ndone",
    `for i in 1; do sh <<'EOF'\necho hi > ${outside}/p.txt\nEOF\ndone`,
    `if true; then bash <<'EOF'\necho hi > ${outside}/p.txt\nEOF\nfi`,
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command} must stay blocked`);
  }
  // 正例：同形态的无害 shell heredoc 仍放行。
  for (const command of [
    "bash -s $(echo arg) <<'EOF'\necho ok\nEOF",
    "if true; then bash <<'EOF'\necho ok\nEOF\nfi",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }
});

test('rework#2 P1-2: command substitutions before cd do not shift the heredoc segment index', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-rework2-p1-2-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });
  for (const prefix of ['VAR=$(pwd)', 'echo $(pwd)', 'echo $((1<<2))', 'echo $(pwd) $(pwd)']) {
    const r = decideIn(`${prefix} && cd ${outside} && bash <<'EOF'\necho hi > pwn.txt\nEOF`);
    assert.equal(r.allow, false, `${prefix}: relative write after outside cd must be blocked`);
    assert.equal(r.ask, true);
  }
});

test('rework#2 P2-1: closed heredoc inside bash -c/eval "$(cat <<EOF)" is not reported as unterminated', t => {
  const { workspace } = makeTempDirs(t, 'perm-rework2-p2-1-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });
  for (const command of [
    "bash -c \"$(cat <<'EOF'\necho ok\nEOF\n)\"",
    "sh -c \"$(cat <<'EOF'\necho ok\nEOF\n)\"",
    "eval \"$(cat <<'EOF'\necho ok\nEOF\n)\"",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }
  // 反例：内层越界写入与真正未闭合仍拦截。
  assert.equal(decideIn("bash -c \"$(cat <<'EOF'\necho hi > /etc/pwn\nEOF\n)\"").allow, false);
  assert.equal(decideIn("bash -c \"$(cat <<'EOF'\necho ok\n)\"").allow, false);
  assert.equal(decideIn("bash -c \"$(cat <<'EOF'\ngit push --force origin main\nEOF\n)\"").allow, false);
});

test('rework#3 P1-1: quoted/command-substitution assignments before the shell word do not skip heredoc review', t => {
  const { workspace, outside } = makeTempDirs(t, 'perm-rework3-p1-1-');
  const decideIn = command => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: execReq(command, workspace) });

  // 反例：段首带引号赋值或含命令替换的赋值时，真实命令词仍是 shell，正文硬拒绝必须拦下。
  for (const prefix of [
    'FOO=$(pwd) bash',
    'FOO="$(pwd)" bash',
    'FOO="bar" bash',
    "FOO='bar' sh",
    'FOO=bar zsh',
    'env FOO="bar" bash',
    "env -i FOO='bar' sh",
    'command FOO="bar" bash',
  ]) {
    const force = decideIn(`${prefix} <<'EOF'\ngit push --force origin feat/x\nEOF`);
    assert.equal(force.allow, false, `${prefix}: force push in heredoc must be denied`);
    assert.equal(force.ask, undefined, `${prefix}: force push must hard-deny, not ask`);
    const write = decideIn(`${prefix} <<'EOF'\necho hi > ${outside}/pwn.txt\nEOF`);
    assert.equal(write.allow, false, `${prefix}: outside write in heredoc must stay blocked`);
    assert.equal(write.ask, true, `${prefix}: outside write must ask`);
    const mainPush = decideIn(`${prefix} <<'EOF'\ngit push origin main\nEOF`);
    assert.equal(mainPush.allow, false, `${prefix}: main push in heredoc must not be allowed`);
    assert.equal(mainPush.pushTargets, undefined, `${prefix}: main push in heredoc must not carry pushTargets`);
  }

  // 管道右侧的赋值前缀同样不得漏审（ef32bc10 退化）。
  for (const command of [
    "cat <<'EOF'|FOO=$(pwd) bash\ngit push --force origin feat/x\nEOF",
    "cat <<'EOF' | FOO=\"bar\" sh\necho hi > " + outside + "/pwn.txt\nEOF",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, false, `${command.split('\n')[0]} must stay blocked`);
  }

  // bash -c "$(cat <<EOF)" 形式：赋值前缀后的 shell 仍要把内层 heredoc 当 shell 审查。
  const innerShell = decideIn("FOO=\"bar\" bash -c \"$(cat <<'EOF'\ngit push --force origin feat/x\nEOF\n)\"");
  assert.equal(innerShell.allow, false, 'assignment before bash -c "$(cat <<EOF)" must still review the body');
  assert.equal(innerShell.ask, undefined);

  // 正例：同样形态的无害 shell heredoc 仍放行；非 shell 命令（cat 写脚本）继续跳过正文。
  for (const command of [
    "FOO=$(pwd) bash <<'EOF'\necho ok\nEOF",
    "FOO=\"bar\" bash <<'EOF'\necho ok\nEOF",
    "FOO='bar' sh <<'EOF'\necho ok\nEOF",
    "env FOO=\"bar\" bash <<'EOF'\necho ok\nEOF",
    "cat <<'EOF'|FOO=$(pwd) bash\necho ok\nEOF",
    "FOO=\"bar\" bash -c \"$(cat <<'EOF'\necho ok\nEOF\n)\"",
    "FOO=\"bar\" cat > .tmp/run.sh <<'EOF'\ngit push --force origin feat/x\nEOF",
  ]) {
    const r = decideIn(command);
    assert.equal(r.allow, true, `${command} should be allowed, got: ${r.reason}`);
  }
});
