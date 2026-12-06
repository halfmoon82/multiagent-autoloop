// 登记待审阅 PR CLI：缺作者会话不投递（审阅链会因 authorSession 为空而 BLOCKED，PR #703 实证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

test('register CLI refuses to post a review event without an author session', () => {
  const run = spawnSync(process.execPath, [path.resolve('scripts/pr-review-register.mjs'), '--repo', 'owner/name', '--pr', '7'], { encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_HOME: '' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--session/);
});

test('register CLI rejects malformed session ids', () => {
  const run = spawnSync(process.execPath, [path.resolve('scripts/pr-review-register.mjs'), '--repo', 'owner/name', '--pr', '7', '--session', '../x y'], { encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_HOME: '' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--session/);
});
