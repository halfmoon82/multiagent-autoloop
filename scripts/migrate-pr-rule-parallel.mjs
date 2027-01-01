#!/usr/bin/env node
// 存量事件型 PR 规则一次性幂等迁移（spec 2.4 第 2 点 / 修正 F5 / G6）：
// 扫描「PR独立审阅*」「PR返工*」事件型规则（含分档副本），缺 parallel 的一次性写入 parallel: 2。
// 严守：cron 规则与单一 subject 规则不动；已有显式 parallel 保留；写前备份；--rollback 成对清除。
// 不改 src/rules.mjs saveRule 留空清空语义，不随重存自动覆盖已回滚的规则。
// 用法：node scripts/migrate-pr-rule-parallel.mjs [--console <运行目录>] [--rollback] [--json]
import path from 'node:path';
import process from 'node:process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConsoleConfig } from '../src/config.mjs';
import { withStateLockAsync } from '../src/detour.mjs';

const CONSOLE_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PARALLEL_MIGRATED_MARKER = 'parallel-migrated';

// 事件型 PR 审阅/返工规则（含分档副本）的识别口径：
// - 名字以 PR独立审阅 / PR返工 开头（分档副本如「PR独立审阅·heavy」天然匹配）；
// - 触发器是事件（when.event），不是 cron 也不是单一 subject。
function isEventPrRule(rule) {
  const name = typeof rule?.name === 'string' ? rule.name : '';
  if (!name.startsWith('PR独立审阅') && !name.startsWith('PR返工')) return false;
  const when = rule?.when;
  if (!when || typeof when !== 'object') return false;
  if (when.cron) return false;
  if (when.subject) return false;
  return typeof when.event === 'string' && when.event.length > 0;
}

function rulesFilePath(config) {
  if (config?.rulesFile) return config.rulesFile;
  const root = config?.root;
  return root ? path.join(root, 'rules.json') : null;
}

function backupFileFor(root, at) {
  return path.join(root, 'state', `rules-backup-parallel-migration-${at}.json`);
}

async function migrate(config, { rollback = false } = {}) {
  const file = rulesFilePath(config);
  const root = config?.root || path.dirname(file);
  const result = {
    action: rollback ? 'rollback' : 'migrate',
    changed: 0,
    changedNames: [],
    backupFile: null,
    skipped: false,
    scanned: 0,
    marker: PARALLEL_MIGRATED_MARKER,
  };
  if (!file || !existsSync(file)) {
    result.skipped = true;
    result.reason = 'rules.json 不存在，无事可做';
    return result;
  }

  return withStateLockAsync({ root, rulesFile: file }, async () => {
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(raw.rules)) {
      result.skipped = true;
      result.reason = 'rules.json 没有 rules 数组，无事可做';
      return result;
    }
    const targets = raw.rules.filter(isEventPrRule);
    result.scanned = targets.length;

    const pending = targets.filter(rule => (rollback ? rule.parallel !== undefined : rule.parallel === undefined));
    if (pending.length) {
      // 写前备份：字节级原样拷贝，供成对回滚或人工恢复。
      const at = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = backupFileFor(root, at);
      mkdirSync(path.join(backup, '..'), { recursive: true });
      copyFileSync(file, backup);
      result.backupFile = backup;

      for (const rule of pending) {
        if (rollback) delete rule.parallel;
        else rule.parallel = 2;
        result.changedNames.push(rule.name);
      }
      result.changed = pending.length;
      const draft = `${file}.migrate-${process.pid}-${at}.tmp`;
      try {
        writeFileSync(draft, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
        const { renameSync, unlinkSync } = await import('node:fs');
        try { renameSync(draft, file); } catch (error) { try { unlinkSync(draft); } catch { /* 临时文件未创建 */ } throw error; }
      } finally { try { (await import('node:fs')).unlinkSync(draft); } catch { /* 已改名或未创建 */ } }
    }
    return result;
  }, { timeoutMs: 15_000, staleMs: 60_000 });
}

export async function runPrRuleParallelMigration(config, options = {}) {
  return migrate(config, options);
}

function main() {
  const argv = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = argv[i].replace(/^--/, '');
    options[key] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  const root = typeof options.console === 'string' ? options.console : process.env.AGENT_AUTOLOOP_HOME;
  const config = root ? loadConsoleConfig({ root }) : {};
  if (!config.root && !root) {
    console.error('用法：AGENT_AUTOLOOP_HOME=<运行目录> node scripts/migrate-pr-rule-parallel.mjs [--rollback] [--json]');
    process.exit(1);
  }
  const target = config.root ? config : { root, rulesFile: rulesFilePath({ root }) };
  runPrRuleParallelMigration(target, { rollback: options.rollback === true })
    .then(result => {
      if (options.json === true) console.log(JSON.stringify(result, null, 2));
      else {
        const verb = result.action === 'rollback' ? '清除' : '补齐';
        if (result.skipped) console.log(`没事可做：${result.reason}`);
        else if (!result.changed) console.log(`没事可做：没有需要${verb} parallel 的事件型 PR 规则。`);
        else console.log(`已${verb} ${result.changed} 条规则的 parallel（${result.changedNames.join('、')}）。备份：${result.backupFile}`);
      }
      process.exit(0);
    })
    .catch(error => {
      console.error(`PR 规则并行迁移失败：${error.message}`);
      process.exit(1);
    });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) main();
