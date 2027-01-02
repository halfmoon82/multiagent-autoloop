import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { alignRulesReleasePaths, alignAgentReleasePaths, alignRuleReleasePaths, rewriteReleasePaths } from '../src/rules-release-paths.mjs';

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

  // 裸 release 目录（无尾斜杠 / 带尾斜杠）对齐，当前版本自身不产生伪改写
  const oldRoot = path.join(dir, 'releases', 'multiagent-autoloop-2.2.0');
  const bare = rewriteReleasePaths(oldRoot, { currentDir: current });
  assert.equal(bare.text, current);
  assert.equal(bare.rewrites.length, 1);
  const trailing = rewriteReleasePaths(`${oldRoot}/`, { currentDir: current });
  assert.equal(trailing.text, `${current}/`);
  assert.equal(trailing.rewrites.length, 1);
  assert.equal(rewriteReleasePaths(current, { currentDir: current }).rewrites.length, 0);
  assert.equal(rewriteReleasePaths(`${current}/`, { currentDir: current }).rewrites.length, 0);

  // 提示词标点分隔符不被吞入路径
  const withPunct = rewriteReleasePaths(`（见 ${oldPath}，或 ${oldRoot}）；结束`, { currentDir: current });
  assert.equal(withPunct.rewrites.length, 2);
  assert.equal(withPunct.text, `（见 ${path.join(current, 'scripts', 'pr-review-sweep.mjs')}，或 ${current}）；结束`);

  // 越界 .. 路径 fail-closed 不改写
  const traversal = `${oldRoot}/../../etc/passwd`;
  assert.equal(rewriteReleasePaths(traversal, { currentDir: current, exists: () => true }).rewrites.length, 0);

  // currentDir 不存在时裸目录也不改写
  const absentDir = path.join(dir, 'releases', 'multiagent-autoloop-9.9.9');
  assert.equal(rewriteReleasePaths(oldRoot, { currentDir: absentDir }).rewrites.length, 0);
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

test('alignRuleReleasePaths：rules[*].cwd 与 rules[*].prompt 对齐且缺目标不改写（#1609）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  touch(path.join(current, 'scripts', 'review-claim.mjs'));
  touch(path.join(current, 'scripts', 'pr-review-register.mjs'));
  const old220 = path.join(dir, 'releases', 'multiagent-autoloop-2.2.0');
  const old242 = path.join(dir, 'releases', 'multiagent-autoloop-2.4.2-b95a718b');
  const old261 = path.join(dir, 'releases', 'multiagent-autoloop-2.6.1');
  const rules = [
    {
      name: '调度会话执行',
      cwd: old220,
      prompt: `sh -c 'node "${old242}/scripts/review-claim.mjs" merge && node ${old261}/scripts/pr-review-register.mjs'`,
      note: `保留非路径字段 ${old220}/scripts/review-claim.mjs`,
    },
    {
      name: '缺失目标反例',
      cwd: `${old261}/nonexistent-dir`,
      prompt: `node "${old242}/scripts/gone.mjs"`,
    },
    {
      name: '外部项目不受影响',
      cwd: '/Volumes/Storage/other-project',
      prompt: '运行 npm test',
    },
  ];
  const rewrites = alignRuleReleasePaths(rules, { currentDir: current });
  assert.equal(rewrites.length, 3);
  assert.deepEqual(rewrites.map(r => r.field), ['cwd', 'prompt', 'prompt']);
  assert.equal(rules[0].cwd, current);
  assert.equal(
    rules[0].prompt,
    `sh -c 'node "${path.join(current, 'scripts', 'review-claim.mjs')}" merge && node ${path.join(current, 'scripts', 'pr-review-register.mjs')}'`,
  );
  assert.equal(rules[0].note, `保留非路径字段 ${old220}/scripts/review-claim.mjs`);
  assert.equal(rules[1].cwd, `${old261}/nonexistent-dir`);
  assert.equal(rules[1].prompt, `node "${old242}/scripts/gone.mjs"`);
  assert.equal(rules[2].cwd, '/Volumes/Storage/other-project');
  // 幂等
  assert.equal(alignRuleReleasePaths(rules, { currentDir: current }).length, 0);
});

test('alignRulesReleasePaths：写回前备份并记审计，重复执行不再改动', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  touch(path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  touch(path.join(current, 'scripts', 'review-claim.mjs'));
  const rulesFile = path.join(dir, 'rules.json');
  const before = {
    agents: { 'pr-review-sweep': { command: ['node', `${dir}/releases/multiagent-autoloop-2.4.2/scripts/pr-review-sweep.mjs`] } },
    rules: [
      {
        name: 'PR独立审阅',
        cwd: `${dir}/releases/multiagent-autoloop-2.2.0`,
        prompt: `node "${dir}/releases/multiagent-autoloop-2.4.2/scripts/review-claim.mjs" && node "${dir}/releases/multiagent-autoloop-2.1.0/scripts/gone.mjs"`,
      },
    ],
  };
  writeFileSync(rulesFile, JSON.stringify(before, null, 2) + '\n');
  const first = alignRulesReleasePaths({ rulesFile, currentDir: current });
  assert.equal(first.changed, true);
  assert.ok(existsSync(first.backup));
  const after = JSON.parse(readFileSync(rulesFile, 'utf8'));
  assert.equal(after.agents['pr-review-sweep'].command[1], path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  assert.equal(after.rules[0].cwd, current);
  assert.equal(
    after.rules[0].prompt,
    `node "${path.join(current, 'scripts', 'review-claim.mjs')}" && node "${dir}/releases/multiagent-autoloop-2.1.0/scripts/gone.mjs"`,
  );
  const audit = readFileSync(path.join(dir, 'logs', 'rules-release-path-align.jsonl'), 'utf8').trim().split('\n');
  assert.equal(audit.length, 1);
  assert.equal(JSON.parse(audit[0]).rewrites.length, 3);
  const second = alignRulesReleasePaths({ rulesFile, currentDir: current });
  assert.equal(second.changed, false);
  assert.equal(readdirSync(dir).filter(n => n.startsWith('rules.json.bak-align-')).length, 1);
});

test('alignRulesReleasePaths：全部目标缺失时 fail-closed 不改写也不写备份或审计', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-'));
  const current = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3');
  mkdirSync(current, { recursive: true });
  const rulesFile = path.join(dir, 'rules.json');
  const rawText = JSON.stringify({
    agents: {},
    rules: [{ name: '缺失规则', cwd: `${dir}/releases/multiagent-autoloop-2.2.0/missing`, prompt: `node ${dir}/releases/multiagent-autoloop-2.2.0/scripts/missing.mjs` }],
  }, null, 2) + '\n';
  writeFileSync(rulesFile, rawText);
  const result = alignRulesReleasePaths({ rulesFile, currentDir: current });
  assert.equal(result.changed, false);
  assert.equal(result.rewrites.length, 0);
  assert.equal(readFileSync(rulesFile, 'utf8'), rawText);
  assert.equal(readdirSync(dir).filter(n => n.startsWith('rules.json.bak-align-')).length, 0);
  assert.equal(existsSync(path.join(dir, 'logs', 'rules-release-path-align.jsonl')), false);
});

test('rewriteReleasePaths：同时对齐 releases/multiagent-autoloop-* 与 releases/nomoto-* 且缺文件不改写', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'rules-align-dual-'));
  const current = path.join(dir, 'releases', 'nomoto-2.7.0');
  touch(path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  const oldLegacy = path.join(dir, 'releases', 'multiagent-autoloop-2.6.3', 'scripts', 'pr-review-sweep.mjs');
  const oldNomoto = path.join(dir, 'releases', 'nomoto-2.6.4', 'scripts', 'pr-review-sweep.mjs');
  assert.equal(rewriteReleasePaths(oldLegacy, { currentDir: current }).text, path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  assert.equal(rewriteReleasePaths(oldNomoto, { currentDir: current }).text, path.join(current, 'scripts', 'pr-review-sweep.mjs'));
  const missingNomoto = rewriteReleasePaths(`node ${dir}/releases/nomoto-2.6.4/scripts/gone.mjs`, { currentDir: current });
  assert.equal(missingNomoto.rewrites.length, 0);
  assert.match(missingNomoto.text, /nomoto-2\.6\.4/);
});
