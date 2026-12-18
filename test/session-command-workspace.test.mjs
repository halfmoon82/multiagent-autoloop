import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import path from 'node:path';
import { decideByKind } from '../src/session-permission.mjs';
import { ALLOW_ONCE } from './fake-acp.mjs';

test('shell output targets are checked independently of command cwd and push authorization', t => {
  const root = mkdtempSync(path.resolve('.command-workspace-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project'); mkdirSync(workspace);
  const outside = path.join(root, 'outside'); mkdirSync(outside);
  symlinkSync(outside, path.join(workspace, 'linked'));
  const decide = (command, extra = {}) => decideByKind({ kind: 'normal', workspace, trustedWritePaths: [], params: {
    toolCall: { kind: 'execute', rawInput: { command, cwd: workspace }, ...extra }, options: ALLOW_ONCE,
  } });
  for (const command of [
    `printf %s WIRING_OK > '${outside}/result.txt'`,
    'printf ok >> ../outside/result.txt',
    'printf ok > linked/result.txt',
    `bash -c 'printf ok > "${outside}/result.txt"'`,
    "cd ../outside && bash -c 'printf ok > result.txt'",
    "cd ../outside && eval 'printf ok > result.txt'",
    `bash -c "cd ../outside && sh -c 'printf ok > result.txt'"`,
    'printf ok > "$OUTPUT"',
    'printf ok > result-*.txt',
    `git push origin main > '${outside}/push.log'`,
    `printf '${'x'.repeat(450)}' > '${outside}/long.txt'`,
  ]) {
    const result = decide(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.allow, false, command);
    assert.equal(result.pushTargets, undefined, 'cross-workspace writes cannot use docs-only push preauthorization');
  }
  for (const command of ['printf ok > result.txt', 'printf ok >> "file with spaces.txt"', 'git status 2>&1', 'printf "a > b"', 'printf ok >/dev/null']) {
    assert.equal(decide(command).allow, true, command);
  }
  // 2026-12-17：后台 worker 没有「问人」这一步，cd 后的无害重定向（2>/dev/null、工作区内写日志）
  // 曾被一律判成「切换目录后的写入范围需要主人确认」，AI视频工作区 PR #14 与 ftune PR #32 的返工轮
  // 因此整轮被拒。字面量 cd 现在按顺序解析：仍判工作区边界，只有判不了的目录才出卡。
  mkdirSync(path.join(workspace, 'sub'));
  for (const command of [
    `cd ${workspace} && printf ok > result.txt`,
    `cd ${workspace} && ls -la 2>/dev/null | head`,
    `cd ${workspace}/sub && bash -c 'printf ok > result.txt'`,
    `cd ${workspace} && > result.txt`,
    `(cd ${workspace} && printf ok) > build.log`,
  ]) {
    assert.equal(decide(command).allow, true, command);
  }
  for (const command of [
    `cd ${outside} && printf ok > result.txt`,
    `cd ${workspace} && printf ok > ../../outside.txt`,
    'cd "$TARGET" && printf ok > result.txt',
    `pushd ${workspace}; printf ok > result.txt`,
    // 重定向单独成段（前无命令词）时曾整条跳过：目录已换到区外、或落在子壳重定向上，都必须出卡。
    `cd ${outside} && > result.txt`,
    `cd ${workspace} && > ../../outside.txt`,
    `(cd ${workspace} && printf ok) > ${outside}/build.log`,
    // 目录判不了（变量）时，嵌套 shell 里的写入不能按外层 cwd 放行。
    `cd "$TARGET" && bash -c 'printf ok > result.txt'`,
  ]) {
    const result = decide(command);
    assert.equal(result.ask, true, command);
    assert.equal(result.allow, false, command);
  }
  assert.equal(decide('git push --force origin feat/x > ../outside/result.txt').ask, undefined, 'hard rejection remains a rejection');
});
