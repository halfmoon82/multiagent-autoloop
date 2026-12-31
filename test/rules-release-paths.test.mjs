import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alignRulesReleasePaths, alignAgentReleasePaths, rewriteReleasePaths } from '../src/rules-release-paths.mjs';

const touch = (file) => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, ''); };

test('rewriteReleasePaths：目标在当前版本存在才改写（#1604）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  touch(path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  const oldPath = path.join(dir, 'releases', 'multiagent-autoloop-2.4.2-b95a718b', 'scripts', 'pr-review-sweep.mjs');
  const r = rewriteReleasePaths(oldPath, { currentDir: current });
  assert.equal(r.text, path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  assert.equal(r.rewrites.length, 1);

  // 当前版本没有这个脚本：不改写
  const missing = rewriteReleasePaths(`node ${dir}/releases/multiagent-autoloop-2.1.0/scripts/gone.mjs`, { currentDir: current });
  assert.equal(missing.rewrites.length, 0);
  assert.match(missing.text, /multiagent-autoloop-2\.1\.0/);
});

test('alignAgentReleasePaths：command 数组与 sh -c 内嵌路径都对齐', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  for (const name of ['pr-review-sweep.mjs', 'quota-scan.mjs']) touch(path.join(current, 'scripts', name));
  const old = path.join(dir, 'releases', 'multiagent-autoloop-2.4.2', 'scripts');
  const agents = {
    'pr-review-sweep': { use: 'command', command: ['node', path.join(old, 'pr-review-sweep.mjs'), '--json'] },
    'quota-scan': { use: 'command', command: ['sh', '-c', `AGENT_AUTOLOOP_HOME=/x node ${old}/quota-scan.mjs --json`] },
    untouched: { use: 'command', command: ['node', '/somewhere/else/scripts/other.mjs'] },
  };
  const rewrites = alignAgentReleasePaths(agents, { currentDir: current });
  assert.equal(rewrites.length, 2);
  assert.deepEqual(agents['pr-review-sweep'].command, ['node', path.join(current, 'scripts', 'pr-review-sweep.mjs'), '--json']);
  assert.match(agents['quota-scan'].command[2], new RegExp(`multiagent-autoloop-2\\.6\\.3/scripts/quota-scan\\.mjs`));
  assert.deepEqual(agents.untouched.command, ['node', '/somewhere/else/scripts/other.mjs']);
  // 幂等：再跑一次没有改写
  assert.equal(alignAgentReleasePaths(agents, { currentDir: current }).length, 0);
});

test('alignRulesReleasePaths：写回前备份并记审计，重复执行不再改动', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  touch(path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  const rulesFile = path.join(dir, 'rules.json');
  const before = { agents: { 'pr-review-sweep': { command: ['node', `${dir}/releases/multiagent-autoloop-2.4.2/scripts/pr-review-sweep.mjs`] } }, rules: [] };
  writeFileSync(rulesFile, JSON.stringify(before, null, 2) + '\n');
  const first = alignRulesReleasePaths({ rulesFile, currentDir: current });
  assert.equal(first.changed, true);
  assert.ok(existsSync(first.backup));
  assert.equal(JSON.parse(readFileSync(rulesFile, 'utf8')).agents['pr-review-sweep'].command[1], path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  const audit = readFileSync(path.join(dir, 'logs', 'rules-release-path-align.jsonl'), 'utf8').trim().split('\n');
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0]).rewrites.length, 1);
  const second = alignRulesReleasePaths({ rulesFile, currentDir: current });
  assert.equal(second.changed, false);
  assert.equal(readdirSync(dir).filter(n => n.startsWith('rules.json.bak-align-')).length, 1);
});
