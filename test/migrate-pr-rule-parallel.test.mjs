// scripts/migrate-pr-rule-parallel.mjs 的 RED 测试：一次性幂等迁移 + 成对回滚。
// 契约（spec 2.4 第 2 点 / 修正 F5 / G6）：
// - 状态锁内扫描存量事件型 PR独立审阅*/PR返工* 规则（含分档副本），缺 parallel 的一次性写入 parallel: 2；
// - 已有显式 parallel 保留；写前备份；幂等（重跑零改动）；
// - --rollback 成对清除基础规则与分档副本的 parallel；
// - cron 规则与单一 subject 规则不动；不随重存覆盖已回滚的规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runPrRuleParallelMigration } from '../scripts/migrate-pr-rule-parallel.mjs';
import { withStateLockAsync } from '../src/detour.mjs';

function makeRoot(t, prefix = 'migrate-parallel-') {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  mkdirSync(path.join(root, 'state'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeConfig(root) {
  return {
    root,
    rulesFile: path.join(root, 'rules.json'),
  };
}

const BASE_RULES = {
  rules: [
    { name: 'PR独立审阅', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
    { name: 'PR返工', when: { event: 'pr-rework' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
    { name: 'PR独立审阅·heavy', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', minTier: 'heavy' },
    { name: 'PR返工·heavy', when: { event: 'pr-rework' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', minTier: 'heavy' },
  ],
  agents: { worker: { use: 'claude', access: 'edit' } },
};

function readRules(root) {
  return JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
}

test('迁移：缺 parallel 的事件型 PR 规则（含分档副本）写入 parallel: 2', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES));
  const result = await runPrRuleParallelMigration(makeConfig(root));
  assert.equal(result.changed, 4, '四条事件型 PR 规则全部补上');
  assert.deepEqual(result.changedNames.sort(), ['PR独立审阅', 'PR独立审阅·heavy', 'PR返工', 'PR返工·heavy']);
  const rules = readRules(root).rules;
  for (const name of result.changedNames) {
    assert.equal(rules.find(rule => rule.name === name).parallel, 2);
  }
  assert.ok(result.backupFile, '写前要有备份文件');
  assert.ok(result.backupFile.startsWith(path.join(root, 'state')), '备份落在 state/ 下');
});

test('迁移幂等：重跑零改动，且不新建备份', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES));
  await runPrRuleParallelMigration(makeConfig(root));
  const second = await runPrRuleParallelMigration(makeConfig(root));
  assert.equal(second.changed, 0);
  assert.deepEqual(second.changedNames, []);
  assert.equal(second.backupFile, null, '零改动时不写备份');
});

test('迁移保留已有显式 parallel，cron 与单一 subject 规则不动', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [
      { name: 'PR独立审阅', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 1 },
      { name: 'PR巡检', when: { cron: '*/5 * * * *' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: '单事件规则', when: { subject: '只处理 PR #42 的审阅' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: 'PR返工', when: { event: 'pr-rework' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
    ],
    agents: { worker: { use: 'claude', access: 'edit' } },
  }));
  const result = await runPrRuleParallelMigration(makeConfig(root));
  const rules = readRules(root).rules;
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅').parallel, 1, '已有显式 parallel 保留');
  assert.equal(rules.find(rule => rule.name === 'PR巡检').parallel, undefined, 'cron 规则不动');
  assert.equal(rules.find(rule => rule.name === '单事件规则').parallel, undefined, '单一 subject 规则不动');
  assert.equal(result.changed, 1);
  assert.deepEqual(result.changedNames, ['PR返工']);
});

test('回滚：--rollback 成对清除基础规则与分档副本的 parallel，cron 规则不动', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [
      { name: 'PR独立审阅', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
      { name: 'PR独立审阅·heavy', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 3 },
      { name: 'PR返工', when: { event: 'pr-rework' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
      { name: 'PR巡检', when: { cron: '*/5 * * * *' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
    ],
    agents: { worker: { use: 'claude' } },
  }));
  const result = await runPrRuleParallelMigration(makeConfig(root), { rollback: true });
  const rules = readRules(root).rules;
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·heavy').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR返工').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR巡检').parallel, 2, 'cron 规则的 parallel 回滚不动');
  assert.equal(result.changed, 3);
  assert.ok(result.backupFile);
});

test('回滚幂等：无可清除时零改动不写备份', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [{ name: 'PR独立审阅', when: { event: 'pr-review' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' }],
    agents: { worker: { use: 'claude' } },
  }));
  const result = await runPrRuleParallelMigration(makeConfig(root), { rollback: true });
  assert.equal(result.changed, 0);
  assert.equal(result.backupFile, null);
});

test('迁移在状态锁内执行：锁被占用时不写文件，拿锁后完成', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES));
  const config = makeConfig(root);
  // 先把状态锁占住；迁移必须等锁而不是绕开锁写文件。
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const holding = withStateLockAsync(config, async () => { await gate; }, { timeoutMs: 5000 });
  let migrationSettled = false;
  const migration = runPrRuleParallelMigration(config).then(result => { migrationSettled = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(migrationSettled, false, '迁移在等锁，不许立刻完成');
  assert.equal(readRules(root).rules.find(rule => rule.name === 'PR独立审阅').parallel, undefined, '锁在别人手里时不许写');
  release();
  const result = await migration;
  await holding;
  assert.equal(result.changed, 4);
});

test('写前备份可恢复：备份文件内容等于迁移前的 rules.json', async t => {
  const root = makeRoot(t);
  const before = JSON.stringify(BASE_RULES, null, 2) + '\n';
  writeFileSync(path.join(root, 'rules.json'), before);
  const result = await runPrRuleParallelMigration(makeConfig(root));
  const backup = readFileSync(result.backupFile, 'utf8');
  assert.equal(backup, before, '备份文件字节级等于迁移前的 rules.json');
});

test('rules.json 缺失时不抛异常，报告 skipped', async t => {
  const root = makeRoot(t);
  const result = await runPrRuleParallelMigration(makeConfig(root));
  assert.equal(result.changed, 0);
  assert.equal(result.skipped, true);
  assert.equal(result.backupFile, null);
});
