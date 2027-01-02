#!/usr/bin/env node
// 存量事件型 PR 规则一次性幂等迁移（spec 2.4 第 2 点 / 修正 F5 / G6）：
// 扫描「PR独立审阅*」「PR返工*」事件型规则（含基础规则及 ·pr-tier-* 分档副本），
// 缺 parallel 的一次性写入 parallel: 2（PR_RULE_PARALLEL）。
// 严守：cron 规则与单一 subject 规则不动；已有显式 parallel 保留；同 group 一致；
// 写前字节级备份；--rollback 成对清除（保留迁移前已有显式 parallel 的规则）。
// 不改 src/rules.mjs saveRule 留空清空语义，不随重存自动覆盖已回滚的规则。
// 用法：node scripts/migrate-pr-rule-parallel.mjs [--console <运行目录>] [--rollback] [--json]
import path from 'node:path';
import process from 'node:process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConsoleConfig } from '../src/config.mjs';
import { withStateLockAsync } from '../src/detour.mjs';
import { PR_RULE_PARALLEL } from '../src/pr-review-chain.mjs';
import { defaultCheck } from '../src/rules.mjs';

const MIGRATION_MANIFEST = 'pr-rule-parallel-migration.json';
const PR_TIER_SUFFIX_RE = /·pr-tier-(?:light|standard|heavy)$/;

/**
 * 识别存量事件型 PR 审阅/返工规则（含基础规则及分档副本）：
 * - 名称以 PR独立审阅 或 PR返工 开头；
 * - 触发器为 Hub 事件形态 when: { source, types: [...] }；
 * - 排除 cron 定时规则与限定单一 subject 的规则。
 */
export function isEventPrRule(rule) {
  const name = typeof rule?.name === 'string' ? rule.name : '';
  if (!name.startsWith('PR独立审阅') && !name.startsWith('PR返工')) return false;
  const when = rule?.when;
  if (!when || typeof when !== 'object') return false;
  if (when.cron) return false;
  if (when.subject || rule.subject) return false;
  if (Array.isArray(when.subjects) && when.subjects.length > 0) return false;
  if (typeof when.source !== 'string' || !when.source.trim()) return false;
  if (!Array.isArray(when.types) || when.types.length === 0) return false;
  return when.types.every(type => typeof type === 'string' && type.trim().length > 0);
}

function baseRuleName(name) {
  return String(name || '').replace(PR_TIER_SUFFIX_RE, '');
}

function rulesFilePath(config) {
  if (config?.rulesFile) return config.rulesFile;
  const root = config?.root;
  return root ? path.join(root, 'rules.json') : null;
}

function backupFileFor(root, at) {
  return path.join(root, 'state', `rules-backup-parallel-migration-${at}.json`);
}

function manifestFileFor(root) {
  return path.join(root, 'state', MIGRATION_MANIFEST);
}

function readManifest(root) {
  const file = manifestFileFor(root);
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } finally {
    try { unlinkSync(tmp); } catch { /* 已替换或未创建 */ }
  }
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function selectRollbackTargets(targets, manifest) {
  if (!manifest) return targets.filter(rule => rule.parallel !== undefined && rule.parallel !== null);
  const recorded = new Set(Array.isArray(manifest.migratedNames) ? manifest.migratedNames : []);
  if (!recorded.size) return [];
  // 成对清除：记录里的规则及其配对的基础/分档副本一并清除，不误清迁移前已有显式 parallel 的规则。
  const baseSet = new Set([...recorded].map(baseRuleName));
  return targets.filter(rule => {
    if (rule.parallel === undefined || rule.parallel === null) return false;
    return recorded.has(rule.name) || (PR_TIER_SUFFIX_RE.test(rule.name) && baseSet.has(baseRuleName(rule.name)));
  });
}

async function migrate(config, { rollback = false, check = null } = {}) {
  const file = rulesFilePath(config);
  const root = config?.root || (file ? path.dirname(file) : null);
  const result = {
    action: rollback ? 'rollback' : 'migrate',
    changed: 0,
    changedNames: [],
    backupFile: null,
    skipped: false,
    scanned: 0,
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
    const targetSet = new Set(raw.rules.filter(isEventPrRule));
    const targets = [...targetSet];
    result.scanned = targets.length;
    const manifest = readManifest(root);

    let pending;
    const desiredParallel = new Map();
    if (rollback) {
      pending = selectRollbackTargets(targets, manifest);
    } else {
      // 同 group 一致性校验：若规则显式归属某 group 且与非 PR 规则混组，跳过以防破坏 Hub 校验；
      // 同组已有显式 parallel 时沿用该值，否则写入 PR_RULE_PARALLEL（2）。
      const groupMembers = new Map();
      for (const rule of raw.rules) {
        const grp = rule?.group || rule?.name;
        if (!grp) continue;
        if (!groupMembers.has(grp)) groupMembers.set(grp, []);
        groupMembers.get(grp).push(rule);
      }
      pending = [];
      for (const rule of targets) {
        if (rule.parallel !== undefined && rule.parallel !== null) continue;
        const grp = rule.group || rule.name;
        const members = groupMembers.get(grp) || [rule];
        if (members.some(member => !targetSet.has(member))) continue;
        const existingGroupParallel = members.map(member => positiveInt(member.parallel)).find(Boolean);
        desiredParallel.set(rule, existingGroupParallel || PR_RULE_PARALLEL);
        pending.push(rule);
      }
    }

    if (!pending.length) return result;

    const at = new Date().toISOString().replace(/[:.]/g, '-');
    for (const rule of pending) {
      if (rollback) delete rule.parallel;
      else rule.parallel = desiredParallel.get(rule) || PR_RULE_PARALLEL;
      result.changedNames.push(rule.name);
    }
    result.changed = pending.length;

    const draft = `${file}.migrate-${process.pid}-${at}.tmp`;
    const validator = typeof check === 'function'
      ? check
      : (config?.cliPath && existsSync(config.cliPath) ? defaultCheck : null);
    try {
      writeFileSync(draft, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
      if (validator) validator(config, draft);
      // 校验通过后再落写前字节级备份并原子替换，避免校验失败留空备份。
      const backup = backupFileFor(root, at);
      mkdirSync(path.dirname(backup), { recursive: true });
      copyFileSync(file, backup);
      result.backupFile = backup;
      renameSync(draft, file);
    } finally {
      try { unlinkSync(draft); } catch { /* 已替换或未创建 */ }
    }

    if (rollback) {
      writeJsonAtomic(manifestFileFor(root), {
        migratedNames: [],
        rolledBackNames: result.changedNames,
        rolledBackAt: new Date().toISOString(),
        lastBackupFile: result.backupFile,
      });
    } else {
      const merged = [...new Set([...(Array.isArray(manifest?.migratedNames) ? manifest.migratedNames : []), ...result.changedNames])];
      writeJsonAtomic(manifestFileFor(root), {
        migratedNames: merged,
        migratedAt: new Date().toISOString(),
        lastBackupFile: result.backupFile,
      });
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
  if (!root) {
    console.error('用法：AGENT_AUTOLOOP_HOME=<运行目录> node scripts/migrate-pr-rule-parallel.mjs [--console <运行目录>] [--rollback] [--json]');
    process.exit(1);
  }
  let target;
  try { target = loadConsoleConfig(root); }
  catch { target = { root, rulesFile: path.join(root, 'rules.json') }; }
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
