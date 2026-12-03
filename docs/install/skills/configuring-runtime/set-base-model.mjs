// 示例脚本（随技能分发，非产品功能）：把 ACP 平台模板执行者的「基础默认模型」与 config.json.selectedPlatforms 同步改成同一精确 ID。
// 为什么需要：configure-workbuddy.mjs 不接受 --model；defaultModelOf 优先级是 command 里的 --model > agent.model > ~/.codebuddy/settings.json，
// 只改 settings.json 压不过登记里已有的 --model。本脚本在状态锁内一次改两处，先备份、先过 `agent-autoloop check`，失败自动还原，不打印任何密钥。
// 用法（默认预览，加 --apply 才写）：
//   node docs/install/skills/configuring-runtime/set-base-model.mjs --root "$AGENT_AUTOLOOP_HOME" --agent workbuddy --model <精确模型ID> [--platform codebuddy] [--apply]
// --agent 是 rules.json 里的执行者 id（登记稳定 id，常为 workbuddy）；--platform 是 config 目录 id（常为 codebuddy），两者不同。
import { chmodSync, copyFileSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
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
const writeDraft = (file, data) => {
  const mode = statSync(file).mode & 0o777;
  const draft = `${file}.draft-${process.pid}`;
  writeFileSync(draft, JSON.stringify(data, null, 2) + '\n', { mode });
  chmodSync(draft, mode);
  return draft;
};

try {
  const result = await withStateLockAsync({ root }, async () => {
    const rulesFile = path.join(root, 'rules.json');
    const configFile = path.join(root, 'config.json');
    const rules = JSON.parse(readFileSync(rulesFile, 'utf8'));
    const config = JSON.parse(readFileSync(configFile, 'utf8'));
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
    const rulesDraft = writeDraft(rulesFile, rules);
    const configDraft = writeDraft(configFile, config);
    const rulesBackup = `${rulesFile}.bak-${stamp}-base-model`;
    const configBackup = `${configFile}.bak-${stamp}-base-model`;
    try {
      await defaultCheck({ root, rulesFile, cliPath: path.join(root, 'app/bin/agent-autoloop.ts') }, rulesDraft);
      copyFileSync(rulesFile, rulesBackup);
      copyFileSync(configFile, configBackup);
      renameSync(rulesDraft, rulesFile);
      try { renameSync(configDraft, configFile); }
      catch (error) { copyFileSync(rulesBackup, rulesFile); throw error; }
    } finally {
      for (const file of [rulesDraft, configDraft]) try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    return { dryRun: false, agent, platform, model, backups: [path.basename(rulesBackup), path.basename(configBackup)] };
  });
  console.log(JSON.stringify(result));
} catch (error) { console.error(error.message); process.exitCode = 1; }
