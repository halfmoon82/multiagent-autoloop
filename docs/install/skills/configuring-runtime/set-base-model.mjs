// 示例脚本（随技能分发，非产品功能）：把 ACP 平台模板执行者的「基础默认模型」与 config.json.selectedPlatforms 同步改成同一精确 ID。
// 为什么需要：configure-workbuddy.mjs 不接受 --model；defaultModelOf 优先级是 command 里的 --model > agent.model > ~/.codebuddy/settings.json，
// 只改 settings.json 压不过登记里已有的 --model。本脚本在状态锁内一次改两处，先备份、先过 `agent-autoloop check`，不打印任何密钥或配置内容。
// 两个文件无法单次原子替换，所以用事务日志 .base-model-txn.json 保证进程被中断也能收口：
//   写日志（含两份文件的前后 sha256 与草稿/备份文件名）→ 依次 rename → 删日志。
//   中断后再次 `--apply` 先在锁内恢复：已写入的保留，未写入且仍是原内容的用草稿补完（前滚）；
//   任一文件既不是原内容也不是新内容（有人在中断后改过）则拒绝覆盖，保留日志并报错。预览模式遇到未完成事务只报告，不写。
// 用法（默认预览，加 --apply 才写）：
//   node docs/install/skills/configuring-runtime/set-base-model.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --model <精确模型ID> [--platform codebuddy] [--apply]
// --agent 是 rules.json 里的执行者 id（登记稳定 id，常为 workbuddy）；--platform 是 config 目录 id（常为 codebuddy），两者不同。
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { withStateLockAsync } from '../../../../src/detour.mjs';
import { defaultCheck } from '../../../../src/rules.mjs';

const MODEL_RE = /^[A-Za-z0-9][\w.:/@+-]{0,99}$/;
const args = { platform: 'codebuddy' };
let apply = false;
for (let i = 2; i < process.argv.length; i++) {
  const flag = process.argv[i];
  if (flag === '--apply') { apply = true; continue; }
  const key = { '--root': 'root', '--agent': 'agent', '--model': 'model', '--platform': 'platform' }[flag];
  if (!key || !process.argv[i + 1]) { console.error('usage: set-base-model.mjs --root <runtime> --agent <id> --model <exact id> [--platform codebuddy] [--apply]'); process.exit(1); }
  args[key] = process.argv[++i];
}
const { root, agent, model, platform } = args;
if (!root || !agent || !MODEL_RE.test(model || '')) { console.error('--root, --agent and a valid --model are required'); process.exit(1); }

const withModel = command => {
  const next = [];
  for (let i = 0; i < command.length; i++) {
    if (i > 0 && (command[i] === '--model' || command[i] === '-m')) { i++; continue; }
    if (i > 0 && /^(?:--model|-m)=/.test(command[i])) continue;
    next.push(command[i]);
  }
  return [...next, '--model', model];
};
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const unlinkQuiet = file => { try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; } };
// 解析失败只报文件名：原生 JSON.parse 的报错会带出内容片段，配置里有密钥。
const readJson = file => {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error instanceof SyntaxError) throw new Error(`${path.basename(file)} is not valid JSON (content not shown)`); throw error; }
};
const writeDraft = (file, data) => {
  const mode = statSync(file).mode & 0o777;
  const draft = `${file}.draft-${process.pid}`;
  writeFileSync(draft, JSON.stringify(data, null, 2) + '\n', { mode });
  chmodSync(draft, mode);
  return draft;
};

const journalFile = path.join(root, '.base-model-txn.json');
// 事务日志只含文件名与 sha256，不含配置内容。用临时文件 + rename 写，读到的要么没有要么完整。
const writeJournal = journal => {
  const tmp = `${journalFile}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(journal, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, journalFile);
};
const readJournal = () => {
  const journal = readJson(journalFile);
  const files = journal?.files;
  if (!Array.isArray(files) || files.length !== 2 || !files.every(f => f && ['file', 'before', 'after', 'draft'].every(k => typeof f[k] === 'string') && path.dirname(f.file) === root && path.dirname(f.draft) === root)) {
    throw new Error(`${path.basename(journalFile)} is malformed; refusing to guess. Keep it and the .bak-*-base-model files, then inspect manually`);
  }
  return journal;
};
const dropDrafts = journal => { for (const f of journal.files) unlinkQuiet(f.draft); };

// 重入恢复：中断可发生在两次 rename 之间。按文件当前内容与日志里的前/后 sha256 判定，永远不覆盖日志之外的改动。
const recover = () => {
  if (!existsSync(journalFile)) return null;
  const journal = readJournal();
  const state = journal.files.map(f => {
    if (!existsSync(f.file)) return 'other';
    const now = sha(f.file);
    return now === f.after ? 'new' : now === f.before ? 'old' : 'other';
  });
  const name = f => path.basename(f.file);
  if (state.includes('other')) {
    const where = journal.files.filter((f, i) => state[i] === 'other').map(name).join(', ');
    throw new Error(`unfinished base-model transaction, but ${where} changed since it started; not overwriting. Compare with the .bak-*-base-model files and resolve manually, then remove ${path.basename(journalFile)}`);
  }
  if (state.every(x => x === 'new')) { dropDrafts(journal); unlinkQuiet(journalFile); return { recovered: 'already-complete', model: journal.model }; }
  if (state.every(x => x === 'old')) { dropDrafts(journal); unlinkQuiet(journalFile); return { recovered: 'discarded-uncommitted', model: journal.model }; }
  // rules 已写入而 config 没有（写入顺序固定）：用日志里校验过的草稿前滚。
  const pending = journal.files.filter((f, i) => state[i] === 'old');
  for (const f of pending) {
    if (!existsSync(f.draft) || sha(f.draft) !== f.after) throw new Error(`unfinished base-model transaction: draft for ${name(f)} is missing or altered; restore ${name(f)} and the other file from the .bak-*-base-model backups`);
  }
  if (state[0] !== 'new') throw new Error('unfinished base-model transaction in an unexpected order; resolve manually from the .bak-*-base-model backups');
  for (const f of pending) renameSync(f.draft, f.file);
  dropDrafts(journal); unlinkQuiet(journalFile);
  return { recovered: 'rolled-forward', model: journal.model };
};

try {
  const result = await withStateLockAsync({ root }, async () => {
    const rulesFile = path.join(root, 'rules.json');
    const configFile = path.join(root, 'config.json');
    let recovery = null;
    if (apply) recovery = recover();
    else if (existsSync(journalFile)) return { dryRun: true, pendingTransaction: true, note: 'unfinished base-model transaction; rerun with --apply to recover it first' };
    const rules = readJson(rulesFile);
    const config = readJson(configFile);
    const entry = rules.agents?.[agent];
    if (!entry || !['acp', 'console-acp'].includes(entry.use) || !Array.isArray(entry.command)) throw new Error('agent is not a registered ACP executor with a command array');
    const selected = Array.isArray(config.selectedPlatforms) ? config.selectedPlatforms : [];
    const item = selected.find(p => p && typeof p === 'object' && p.id === platform);
    if (!item) throw new Error(`config.selectedPlatforms has no ${platform} entry; select the platform first`);
    entry.command = withModel(entry.command);
    delete entry.model; // 避免 agent.model 与 command 里的 --model 两个来源并存
    item.model = model;
    if (!apply) return { dryRun: true, agent, platform, model };
    const stamp = `${Date.now()}-${process.pid}`;
    const rulesBackup = `${rulesFile}.bak-${stamp}-base-model`;
    const configBackup = `${configFile}.bak-${stamp}-base-model`;
    const rulesDraft = writeDraft(rulesFile, rules);
    const configDraft = writeDraft(configFile, config);
    let journal = null;
    try {
      await defaultCheck({ root, rulesFile, cliPath: path.join(root, 'app/bin/agent-autoloop.ts') }, rulesDraft);
      copyFileSync(rulesFile, rulesBackup);
      copyFileSync(configFile, configBackup);
      journal = { version: 1, model, agent, platform, files: [
        { file: rulesFile, before: sha(rulesFile), after: sha(rulesDraft), draft: rulesDraft, backup: rulesBackup },
        { file: configFile, before: sha(configFile), after: sha(configDraft), draft: configDraft, backup: configBackup },
      ] };
      writeJournal(journal);
      renameSync(rulesDraft, rulesFile);
      try { renameSync(configDraft, configFile); }
      catch (error) { copyFileSync(rulesBackup, rulesFile); throw error; }
      unlinkQuiet(journalFile);
    } catch (error) {
      if (journal) unlinkQuiet(journalFile); // 能走到 catch 说明进程还在：已同步还原，事务作废
      throw error;
    } finally {
      for (const file of [rulesDraft, configDraft]) unlinkQuiet(file);
    }
    return { dryRun: false, agent, platform, model, ...(recovery ? { recovery } : {}), backups: [path.basename(rulesBackup), path.basename(configBackup)] };
  }, { timeoutMs: 65000 }); // 被 kill 的进程留下的锁 60 秒后按过期回收；重入要能等到
  console.log(JSON.stringify(result));
} catch (error) { console.error(error.message); process.exitCode = 1; }
