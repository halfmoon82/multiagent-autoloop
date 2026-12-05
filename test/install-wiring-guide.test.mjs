import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectFiles } from '../scripts/release.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
test('完整会话接线教程随包分发，playbook 不再以静态 cwd 提示词作为项目绑定', () => {
  const guide = readFileSync(path.join(repo, 'docs/install/session-wiring-guide.md'), 'utf8');
  const playbook = readFileSync(path.join(repo, 'docs/install/playbook.md'), 'utf8');
  const shipped = new Set(collectFiles(repo).map(file => file.rel));
  assert.ok(shipped.has('docs/install/session-wiring-guide.md'));
  for (const match of guide.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z][a-z0-9+.-]*:/i.test(match[1]) || match[1].startsWith('#')) continue;
    assert.ok(shipped.has(path.posix.normalize(path.posix.join('docs/install', match[1]))), `包内教程死链：${match[1]}`);
  }
  assert.match(playbook, /session-wiring-guide\.md/);
  assert.doesNotMatch(playbook, /二者可能不同，执行者须显式核对目标项目路径/);
  for (const command of ['--dry-run', '--maintenance', '--maintenance --recover']) assert.ok(guide.includes(command));
  for (const topic of ['worker.capacity', 'sched.command', 'dag.create', '允许', '拒绝', 'worktree', 'provider', '202', 'recovery conflict']) assert.ok(guide.includes(topic), topic);
  for (const topic of ['native-permission-hook.mjs', 'fullAccess.supported/enabled', 'SessionFlags', '显式关闭', '许可桥未加载', '计划未批准']) assert.ok(guide.includes(topic), topic);
  assert.ok(shipped.has('scripts/native-permission-hook.mjs'));
  for (const topic of ['全新安装', '已有安装升级', '新增项目或修改平台设置', 'changed=false', '原角色', '唯一消费者', '未连接手机']) assert.ok(playbook.includes(topic), topic);
  assert.ok(guide.includes('SessionStart 认证回连'));
});
