// scripts/migrate-pr-rule-parallel.mjs 回归测试：存量事件型 PR 规则一次性幂等迁移 + 成对回滚。
// 契约（spec 2.4 第 2 点 / 修正 F5 / G6）：
// - 状态锁内扫描存量事件型 PR独立审阅*/PR返工* 规则（真实 rules.json 形态 when: { source, types }，含基础与 ·pr-tier-* 分档副本），
//   缺 parallel 的一次性写入 parallel: 2；
// - 已有显式 parallel 保留；写前字节级备份；幂等（重跑零改动不写备份）；
// - --rollback 成对清除本次迁移的基础规则与分档副本（含后续生成的分档副本），不误清迁移前已有显式 parallel 的规则；
// - cron 规则与单一 subject 规则不动；不改 src/rules.mjs saveRule 留空清空语义，且不随重存覆盖回滚。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isEventPrRule, runPrRuleParallelMigration } from '../scripts/migrate-pr-rule-parallel.mjs';
import { withStateLockAsync } from '../src/detour.mjs';
import { saveRule } from '../src/rules.mjs';

const execFileAsync = promisify(execFile);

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
    { name: 'PR独立审阅·app', when: { source: 'local', types: ['proj.app.pr.review'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', resume: false },
    { name: 'PR返工·app', when: { source: 'local', types: ['proj.app.pr.rework'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', resume: false },
    { name: 'PR独立审阅·app·pr-tier-heavy', when: { source: 'local', types: ['proj.app.pr.review.heavy'] }, to: 'worker-heavy', cwd: '/tmp/p1', prompt: 'p', resume: false },
    { name: 'PR返工·app·pr-tier-light', when: { source: 'local', types: ['proj.app.pr.rework.light'] }, to: 'worker-light', cwd: '/tmp/p1', prompt: 'p', resume: false },
  ],
  agents: { worker: { use: 'claude', access: 'edit' } },
};

function readRules(root) {
  return JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
}

test('识别口径：只命中 when:{source,types} 的 PR独立审阅*/PR返工* 规则，排除 cron 与单 subject', () => {
  assert.equal(isEventPrRule({ name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] } }), true);
  assert.equal(isEventPrRule({ name: 'PR返工·demo·pr-tier-standard', when: { source: 'local', types: ['proj.demo.pr.rework.standard'] } }), true);
  assert.equal(isEventPrRule({ name: 'PR审阅链巡检', when: { cron: '*/5 * * * *' } }), false);
  assert.equal(isEventPrRule({ name: 'PR独立审阅·定时', when: { cron: '*/5 * * * *' } }), false);
  assert.equal(isEventPrRule({ name: 'PR独立审阅·单卡', when: { source: 'local', types: ['chain.pr.review'], subject: 'pr-42' } }), false);
  assert.equal(isEventPrRule({ name: 'PR独立审阅·单组', when: { source: 'local', types: ['chain.pr.review'], subjects: ['pr-42'] } }), false);
  assert.equal(isEventPrRule({ name: '调度自愈处理', when: { source: 'local', types: ['scheduling.message'] } }), false);
});

test('迁移：缺 parallel 的事件型 PR 规则（含基础与分档副本）写入 parallel: 2', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES));
  const result = await runPrRuleParallelMigration(makeConfig(root));
  assert.equal(result.changed, 4, '四条事件型 PR 规则全部补上');
  assert.deepEqual(result.changedNames.sort(), [
    'PR独立审阅·app',
    'PR独立审阅·app·pr-tier-heavy',
    'PR返工·app',
    'PR返工·app·pr-tier-light',
  ]);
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

test('迁移保留已有显式 parallel，cron 与单一 subject 规则不动；成对回滚只清迁移过的规则', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [
      { name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 4 },
      { name: 'PR独立审阅·app', when: { source: 'local', types: ['proj.app.pr.review'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: 'PR独立审阅·app·pr-tier-heavy', when: { source: 'local', types: ['proj.app.pr.review.heavy'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: 'PR审阅链巡检', when: { cron: '*/5 * * * *' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: 'PR独立审阅·单subject', when: { source: 'local', types: ['chain.pr.review'], subject: 'pr-42' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
      { name: 'PR返工·app', when: { source: 'local', types: ['proj.app.pr.rework'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p' },
    ],
    agents: { worker: { use: 'claude', access: 'edit' } },
  }));

  const migrated = await runPrRuleParallelMigration(makeConfig(root));
  let rules = readRules(root).rules;
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅').parallel, 4, '已有显式 parallel 保留');
  assert.equal(rules.find(rule => rule.name === 'PR审阅链巡检').parallel, undefined, 'cron 规则不动');
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·单subject').parallel, undefined, '单一 subject 规则不动');
  assert.equal(migrated.changed, 3);
  assert.deepEqual(migrated.changedNames.sort(), ['PR独立审阅·app', 'PR独立审阅·app·pr-tier-heavy', 'PR返工·app']);

  // 模拟迁移后又新建了一条同 base 的分档副本：回滚时应成对一并清除，但迁移前已有 parallel:4 的基础规则必须保留。
  const afterMigrate = readRules(root);
  afterMigrate.rules.push({
    name: 'PR独立审阅·app·pr-tier-light',
    when: { source: 'local', types: ['proj.app.pr.review.light'] },
    to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2,
  });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(afterMigrate, null, 2));

  const rolled = await runPrRuleParallelMigration(makeConfig(root), { rollback: true });
  rules = readRules(root).rules;
  assert.equal(rolled.changed, 4, '基础规则与新旧分档副本成对清除');
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·app').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·app·pr-tier-heavy').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·app·pr-tier-light').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR返工·app').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅').parallel, 4, '迁移前已有显式 parallel 绝不误清');

  // 再次回滚幂等：零改动、不写备份、仍保留原显式 parallel。
  const rolledAgain = await runPrRuleParallelMigration(makeConfig(root), { rollback: true });
  assert.equal(rolledAgain.changed, 0);
  assert.equal(rolledAgain.backupFile, null);
  assert.equal(readRules(root).rules.find(rule => rule.name === 'PR独立审阅').parallel, 4);
});

test('直接回滚（无迁移清单时）：成对清除事件型 PR 规则的 parallel，cron 规则不动', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [
      { name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
      { name: 'PR独立审阅·pr-tier-heavy', when: { source: 'local', types: ['chain.pr.review.heavy'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
      { name: 'PR返工', when: { source: 'local', types: ['chain.pr.rework'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
      { name: 'PR审阅链巡检', when: { cron: '*/5 * * * *' }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 },
    ],
    agents: { worker: { use: 'claude' } },
  }));
  const result = await runPrRuleParallelMigration(makeConfig(root), { rollback: true });
  const rules = readRules(root).rules;
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR独立审阅·pr-tier-heavy').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR返工').parallel, undefined);
  assert.equal(rules.find(rule => rule.name === 'PR审阅链巡检').parallel, 2, 'cron 规则的 parallel 回滚不动');
  assert.equal(result.changed, 3);
  assert.ok(result.backupFile);
});

test('saveRule 留空清空语义不变：回滚或留空保存不会被自动覆写回 parallel', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [{ name: 'PR独立审阅', when: { source: 'local', types: ['chain.pr.review'] }, to: 'worker', cwd: '/tmp/p1', prompt: 'p', parallel: 2 }],
    agents: { worker: { use: 'claude' } },
    sources: { local: { name: 'local' } },
  }));
  const config = makeConfig(root);
  await saveRule(config, {
    name: 'PR独立审阅',
    trigger: 'event',
    source: 'local',
    types: 'chain.pr.review',
    to: 'worker',
    cwd: '/tmp/p1',
    prompt: 'p',
    parallel: '',
  }, 'PR独立审阅', () => {});
  assert.equal(readRules(root).rules[0].parallel, undefined, 'saveRule 留空清空语义保持不变');
});

test('迁移在状态锁内执行：锁被占用时不写文件，拿锁后完成', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES));
  const config = makeConfig(root);
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const holding = withStateLockAsync(config, async () => { await gate; }, { timeoutMs: 5000 });
  let migrationSettled = false;
  const migration = runPrRuleParallelMigration(config).then(result => { migrationSettled = true; return result; });
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(migrationSettled, false, '迁移在等锁，不许立刻完成');
  assert.equal(readRules(root).rules.find(rule => rule.name === 'PR独立审阅·app').parallel, undefined, '锁在别人手里时不许写');
  release();
  const result = await migration;
  await holding;
  assert.equal(result.changed, 4);
});

test('写前备份可恢复且校验失败不改原文件', async t => {
  const root = makeRoot(t);
  const before = JSON.stringify(BASE_RULES, null, 2) + '\n';
  writeFileSync(path.join(root, 'rules.json'), before);
  await assert.rejects(
    runPrRuleParallelMigration(makeConfig(root), { check: () => { throw new Error('check failed'); } }),
    /check failed/,
  );
  assert.equal(readFileSync(path.join(root, 'rules.json'), 'utf8'), before, '校验失败原 rules.json 字节不变');

  const result = await runPrRuleParallelMigration(makeConfig(root), { check: () => {} });
  const backup = readFileSync(result.backupFile, 'utf8');
  assert.equal(backup, before, '备份文件字节级等于迁移前的 rules.json');
});

test('CLI 端到端：--console + --json 迁移与 --rollback 真实子进程跑通', async t => {
  const root = makeRoot(t, 'migrate-cli-');
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9999', owner: 'k' }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(BASE_RULES, null, 2));
  const script = path.resolve('scripts/migrate-pr-rule-parallel.mjs');

  const { stdout: out1 } = await execFileAsync(process.execPath, [script, '--console', root, '--json'], { timeout: 15000 });
  const migrated = JSON.parse(out1);
  assert.equal(migrated.action, 'migrate');
  assert.equal(migrated.changed, 4);

  const { stdout: out2 } = await execFileAsync(process.execPath, [script, '--console', root, '--rollback', '--json'], { timeout: 15000 });
  const rolled = JSON.parse(out2);
  assert.equal(rolled.action, 'rollback');
  assert.equal(rolled.changed, 4);
  assert.equal(readRules(root).rules.every(rule => rule.parallel === undefined), true);
});

test('rules.json 缺失时不抛异常，报告 skipped', async t => {
  const root = makeRoot(t);
  const result = await runPrRuleParallelMigration(makeConfig(root));
  assert.equal(result.changed, 0);
  assert.equal(result.skipped, true);
  assert.equal(result.backupFile, null);
});
