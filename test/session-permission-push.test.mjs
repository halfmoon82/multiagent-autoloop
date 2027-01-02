// git push 裁定回归：shell 重定向不得被当成 refspec（2026-11-30 前 `2>&1` 被误判为「直推 2>」，
// 各项目反复向主人弹推送决策卡）；受保护分支推送带 pushTargets 标记，供控制面做文档级小修核验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyzeCommand, decideByKind } from '../src/session-permission.mjs';

const ALLOW_ONCE = [{ optionId: 'allow', name: '允许', kind: 'allow_once' }, { optionId: 'deny', name: '拒绝', kind: 'reject_once' }];
const execReq = (command, cwd) => ({ toolCall: { toolCallId: 'x1', kind: 'execute', status: 'pending', title: command, rawInput: { command, cwd } }, options: ALLOW_ONCE });

test('feature 分支推送带重定向不再误判为直推（2>&1 / 2>file / >file 2>&1）', () => {
  for (const command of [
    'git push -u origin fix/scan-crash 2>&1 | tail -3',
    'cd /ws && git push -u origin feat/new-ring 2>&1 | tail -1',
    'git push origin fix/a 2>/tmp/push.err',
    'git push origin feat/a feat/b > /tmp/push.log 2>&1',
    'git push -u origin chore/release-v1.4.0 2>&1 | tail -3',
    'git push origin fix/x >> /tmp/push.log',
    'git push origin fix/x 2>&1',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.allow, true, `${command} 应放行：${result.reason}`);
  }
});

test('feature/ 分支推送放行（主人全局分支规范前缀，2026-12-27 返工 worker 被拒两次）', () => {
  for (const command of ['git push origin feature/deidentify-consent', 'git push -u origin HEAD:feature/official-site 2>&1 | tail -2']) {
    const result = analyzeCommand(command);
    assert.equal(result.allow, true, `${command} 应放行：${result.reason}`);
    assert.equal(result.ask, undefined, command);
  }
  for (const command of ['git push origin feature', 'git push origin features/x', 'git push origin feature/../main']) {
    assert.equal(analyzeCommand(command).ask, true, command);
  }
});

test('rework 分支推送放行（PR 返工 worker 推送原分支，2026-12-26 补白名单）', () => {
  for (const command of [
    'git push origin rework/ir-my434bpj-model-consent-ui',
    'git push origin rework/ir-my434bpj-sport-ingest-dedupe',
    'cd /ws && git push origin rework/dag-mxof6pb3-cleanup 2>&1 | tail -2',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.allow, true, `${command} 应放行：${result.reason}`);
    assert.equal(result.ask, undefined, command);
  }
  // 其他未授权分支仍出决策卡
  for (const command of ['git push origin release/v1.0', 'git push origin random/x', 'git push origin rework']) {
    assert.equal(analyzeCommand(command).ask, true, command);
  }
});

test('edit 相对路径按会话工作区解析后再判边界（2026-12-26 DAG worker 被误拒）', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'perm-ws-'));
  mkdirSync(path.join(workspace, 'tools', 'blender'), { recursive: true });
  const editReq = file => ({ toolCall: { toolCallId: 'e-rel', kind: 'edit', status: 'pending', locations: [{ path: file }] }, options: ALLOW_ONCE });
  const inside = decideByKind({ kind: 'normal', params: editReq('tools/blender/geometry_plan.py'), known: null, workspace, writableDir: null });
  assert.equal(inside.allow, true, `工作区内相对路径应放行：${inside.reason}`);
  assert.equal(inside.ask, undefined);
  const escape = decideByKind({ kind: 'normal', params: editReq('../escape.txt'), known: null, workspace, writableDir: null });
  assert.equal(escape.ask, true, '相对路径逃逸出工作区仍需主人确认');
  const abs = decideByKind({ kind: 'normal', params: editReq('/etc/passwd'), known: null, workspace, writableDir: null });
  assert.equal(abs.ask, true, '绝对路径越界仍需主人确认');
});

test('重定向不影响既有裁定：强推仍拒绝、直推 main 仍需主人确认、引号内容原样保留', () => {
  assert.equal(analyzeCommand('git push -f origin fix/x 2>&1').allow, false);
  assert.equal(analyzeCommand('git push -f origin fix/x 2>&1').ask, undefined);
  const main = analyzeCommand('git pull --rebase origin main 2>&1 | tail -1 && git push origin main 2>&1');
  assert.equal(main.allow, false);
  assert.equal(main.ask, true, '直推 main 仍出决策卡');
  assert.deepEqual(main.pushTargets, ['main'], '受保护分支目标带出标记，供文档级小修核验');
  const tag = analyzeCommand('git push origin v1.4.0 2>&1');
  assert.equal(tag.ask, true);
  assert.equal(tag.pushTargets, undefined, 'tag 推送不带文档落盘标记');
  // 引号里的 > 是数据不是重定向
  assert.equal(analyzeCommand('echo "a > b" && git push origin fix/x').allow, true);
});

test('混合 refspec：feature + main 一起推时按受保护分支处理', () => {
  const result = analyzeCommand('git push origin fix/a main');
  assert.equal(result.ask, true);
  assert.deepEqual(result.pushTargets, ['main']);
});

test('decideByKind：execute 裁定携带 cwd 与 pushTargets，供调度会话做落盘核验', () => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'perm-ws-'));
  const decision = decideByKind({ kind: 'normal', params: execReq('git push origin main 2>&1', workspace), known: null, workspace, writableDir: null });
  assert.equal(decision.ask, true);
  assert.deepEqual(decision.pushTargets, ['main']);
  assert.equal(decision.cwd, workspace);
  // cwd 越出工作区：整单按越界决策卡处理，不带落盘标记
  const outside = decideByKind({ kind: 'normal', params: execReq('git push origin main', tmpdir()), known: null, workspace, writableDir: null });
  assert.equal(outside.ask, true);
  assert.equal(outside.pushTargets, undefined);
});

test('混合命令不做部分放行：main + tag 一起推时不带落盘标记', () => {
  const mixed = analyzeCommand('git push origin main && git push origin v1.4.0');
  assert.equal(mixed.ask, true);
  assert.equal(mixed.pushTargets, undefined, '未核验的 tag 不得搭 main 的预授权便车');
  const both = analyzeCommand('git push origin main && git push origin master 2>&1');
  assert.equal(both.ask, true);
  assert.deepEqual(both.pushTargets, ['main', 'master'], '都是受保护分支时取并集，逐一核验');
});

// ---- 独立审阅返工（2026-11-30）：预授权门禁的三个绕过面 ----
test('P1-1 mutating 链条剥标记：add/commit/merge/stash 等段出现在 push 前一律维持决策卡', () => {
  for (const command of [
    'git add -A && git commit -m x && git push origin main',
    'git commit -am x && git push origin main',
    'git merge feat/code && git push origin main',
    'git stash pop && git push origin main',
    'git cherry-pick abc123 && git push origin main',
    'git pull origin feat/code && git push origin main',
    'git rebase origin/main && git push origin main',
    'git checkout main && git push origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
  }
  // §10 落盘真实链形态不受影响：pull 只从 origin 拉受保护分支本身
  for (const command of [
    'git pull --rebase origin main && git push origin main',
    'git pull origin main && git push origin main 2>&1 | tail -1',
    'git fetch origin main && git push origin main',
    'git status --short && git push origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.deepEqual(result.pushTargets, ['main'], `${command} 应保留落盘标记`);
  }
});

test('P1-2 refspec src 只允许同名或 HEAD：feat:main / main~1:main 维持决策卡，HEAD:main 携带 pushSources', () => {
  for (const command of ['git push origin feat/code:main', 'git push origin main~1:main', 'git push origin HEAD~1:main']) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
    assert.equal(result.pushSources, undefined, `${command} 不得带源 ref 标记`);
  }
  const headToMain = analyzeCommand('git push origin HEAD:main');
  assert.equal(headToMain.ask, true);
  assert.deepEqual(headToMain.pushTargets, ['main'], 'HEAD:main 保留落盘标记');
  assert.deepEqual(headToMain.pushSources, ['HEAD'], 'HEAD:main 带上真实源 ref HEAD');

  const chainedHead = analyzeCommand('git fetch origin main && git push origin HEAD:main');
  assert.deepEqual(chainedHead.pushTargets, ['main']);
  assert.deepEqual(chainedHead.pushSources, ['HEAD']);

  const overrideHead = analyzeCommand('git -C /other/repo push origin HEAD:main');
  assert.equal(overrideHead.pushTargets, undefined);
  assert.equal(overrideHead.pushSources, undefined);

  const same = analyzeCommand('git push origin main:main');
  assert.deepEqual(same.pushTargets, ['main'], 'main:main 同名 refspec 保留标记');
  assert.equal(same.pushSources, undefined, '同名 refspec 无需额外 pushSources');
});

test('P2-1 cd 链推出 push 目录并随裁定带出；越出工作区或 -C 覆盖即剥标记', () => {
  const tracked = analyzeCommand('cd /repo/sub && git push origin main');
  assert.deepEqual(tracked.pushTargets, ['main']);
  assert.equal(tracked.pushCwd, '/repo/sub', 'pushCwd 随裁定带出，核验用同一目录');
  // 分组/子壳括号：cd 作用域静态不可判定，剥标记
  const grouped = analyzeCommand('(cd /other) && git push origin main');
  assert.equal(grouped.pushTargets, undefined);
  // git -C 覆盖仓库：剥标记
  const dashC = analyzeCommand('git -C /other/repo push origin main');
  assert.equal(dashC.ask, true);
  assert.equal(dashC.pushTargets, undefined);
  // decideByKind：cd 出工作区 → 剥标记；cd 在工作区内 → 核验目录跟随
  const workspace = mkdtempSync(path.join(tmpdir(), 'perm-ws-'));
  const inside = path.join(workspace, 'sub');
  mkdirSync(inside, { recursive: true });
  const inWs = decideByKind({ kind: 'normal', params: execReq(`cd ${inside} && git push origin main`, workspace), known: null, workspace, writableDir: null });
  assert.deepEqual(inWs.pushTargets, ['main']);
  assert.equal(inWs.cwd, inside, '核验目录 = push 实际目录');
  const outWs = decideByKind({ kind: 'normal', params: execReq('cd /tmp && git push origin main', workspace), known: null, workspace, writableDir: null });
  assert.equal(outWs.ask, true);
  assert.equal(outWs.pushTargets, undefined, 'cd 出工作区不得带落盘标记');
});

// ---- 复审 R2 返工：段白名单 / 赋值名检查 / per-push 目录绑定 ----
test('R2-P1 包装层绕过闭合：sh -c / eval / 脚本 / make 出现即剥标记', () => {
  for (const command of [
    "sh -c 'git add -A && git commit -qm x' && git push origin main",
    "bash -c 'git push origin main'",
    "eval 'git commit -am x' && git push origin main",
    'node scripts/land.mjs && git push origin main',
    'make land && git push origin main',
    'python3 gen.py && git push origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
  }
  // 无害只读命令白名单内的真实落盘形态保留标记
  for (const command of [
    'grep -c "2026-11-29" docs/fix-ledger.jsonl && tail -3 docs/fix-ledger.jsonl && git push origin main',
    'git pull --rebase origin main 2>&1 | tail -1 && git push origin main 2>&1',
    'echo done && git push origin main',
  ]) {
    assert.deepEqual(analyzeCommand(command).pushTargets, ['main'], command);
  }
});

test('R2-P2 GIT_DIR/GIT_WORK_TREE 等赋值与 -C 同效，出现即剥标记', () => {
  for (const command of [
    'GIT_DIR=/other/.git git push origin main',
    'GIT_WORK_TREE=/other git push origin main',
    'GIT_OBJECT_DIRECTORY=/other/objects git push origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
  }
});

test('R2-P2 per-push 目录绑定：push 之后的 cd 不重绑核验目录；目录不一致剥标记', () => {
  const trailing = analyzeCommand('git push origin main && cd /repo/sub');
  assert.deepEqual(trailing.pushTargets, ['main']);
  assert.equal(trailing.pushCwd ?? null, null, 'push 时目录是调用方 cwd，尾部 cd 不影响');
  const wrapped = analyzeCommand("git push origin main && bash -c 'cd /repo/sub && git push origin main'");
  assert.equal(wrapped.pushTargets, undefined, 'bash -c 段直接剥标记（白名单外）');
  const twoDirs = analyzeCommand('cd /repo/a && git push origin main && cd /repo/b && git push origin main');
  assert.equal(twoDirs.pushTargets, undefined, '两个 push 绑定目录不一致，剥标记');
  const sameDir = analyzeCommand('cd /repo/a && git push origin main && git push origin master');
  assert.deepEqual(sameDir.pushTargets, ['main', 'master']);
  assert.equal(sameDir.pushCwd, '/repo/a');
});

test('R2-P3 pull/fetch 收紧：裸 pull、跨分支 refspec、fetch 移动本地分支均剥标记', () => {
  for (const command of [
    'git pull && git push origin main',
    'git pull origin && git push origin main',
    'git pull origin main:master && git push origin main',
    'git fetch origin feat/x:main && git push origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
  }
  assert.deepEqual(analyzeCommand('git pull origin main:main && git push origin main').pushTargets, ['main'], '同名 refspec 保留');
});

// ---- 既有缺口（main 遗留，2026-11-30 主人交办）：非 push 子命令的推送路径 ----
test('git send-pack / push-pack 与 push 同等分析：直推 main 弹卡、feature 放行、强推拒绝', () => {
  const main = analyzeCommand('git send-pack origin main');
  assert.equal(main.ask, true, 'send-pack 直推 main 必须弹卡，不得按「非 push 命令」放行');
  assert.deepEqual(main.pushTargets, ['main'], 'send-pack 与 push 同口径带落盘标记');
  assert.equal(analyzeCommand('git send-pack --force origin main').allow, false, 'send-pack 强推拒绝');
  assert.equal(analyzeCommand('git send-pack origin feat/x').allow, true, 'feature 分支放行');
  const legacy = analyzeCommand('git push-pack origin main');
  assert.equal(legacy.ask, true, '旧名 push-pack 同口径');
  // 落盘链形态：pull + send-pack 同样自动放行
  assert.deepEqual(analyzeCommand('git pull --rebase origin main && git send-pack origin main').pushTargets, ['main']);
});

test('git -c alias.* 动态别名无法静态审查，一律弹卡（不带落盘标记）', () => {
  for (const command of [
    'git -c alias.p=push p origin main',
    "git -c alias.p='!git push origin main' p",
    'git -c alias.deploy=send-pack deploy origin main',
  ]) {
    const result = analyzeCommand(command);
    assert.equal(result.allow, false, command);
    assert.equal(result.ask, true, `${command} 必须弹卡`);
    assert.equal(result.pushTargets, undefined, `${command} 不得带落盘标记`);
  }
  // 非 alias 的 -c 配置不受影响
  assert.equal(analyzeCommand('git -c core.pager=cat log --oneline').allow, true);
});

test('内联别名检测大小写不敏感：Alias./ALIAS. 同样弹卡（git config section 不区分大小写）', () => {
  for (const command of ['git -c Alias.p=push p origin main', 'git -c ALIAS.p=push p origin main', "git -c aLiAs.p='!git push origin main' p"]) {
    const result = analyzeCommand(command);
    assert.equal(result.ask, true, `${command} 必须弹卡`);
    assert.equal(result.allow, false);
  }
});
