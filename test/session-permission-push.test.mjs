// git push 裁定回归：shell 重定向不得被当成 refspec（2026-11-30 前 `2>&1` 被误判为「直推 2>」，
// 各项目反复向主人弹推送决策卡）；受保护分支推送带 pushTargets 标记，供控制面做文档级小修核验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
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
