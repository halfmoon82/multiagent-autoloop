#!/usr/bin/env node
import { copyFileSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { loadConsoleConfig } from '../src/config.mjs';
import { withStateLockAsync } from '../src/detour.mjs';
import { defaultCheck } from '../src/rules.mjs';
import { buildPrReviewWiring } from '../src/pr-review-wiring.mjs';

const options = {};
for (let i = 2; i < process.argv.length; i++) {
  const key = process.argv[i];
  if (key === '--apply') options.apply = true;
  else if (['--project', '--console-dir', '--agent', '--repo'].includes(key) && process.argv[i + 1]) options[key.slice(2)] = process.argv[++i];
  else throw new Error(`无效参数：${key}`);
}
const config = loadConsoleConfig();
const runtime = JSON.parse(readFileSync(path.join(config.root, 'config.json'), 'utf8'));
if (!options.project || !options['console-dir'] || !options.agent || !options.repo || !runtime.source?.name || !runtime.worker?.name) throw new Error('需要 --project、--console-dir、--agent、--repo 和已登记来源/worker');
if (!existsSync(path.join(options['console-dir'], 'scripts/pr-review-sweep.mjs'))) throw new Error('安装目录缺少巡检脚本');
const build = raw => buildPrReviewWiring(raw, { source: runtime.source.name, worker: runtime.worker.name, agent: options.agent,
  project: options.project, consoleDir: options['console-dir'], root: config.root, node: process.execPath, repo: options.repo });

await withStateLockAsync(config, async () => {
  const original = readFileSync(config.rulesFile, 'utf8');
  const next = JSON.stringify(build(JSON.parse(original)), null, 2) + '\n';
  const changed = JSON.stringify(JSON.parse(original)) !== JSON.stringify(JSON.parse(next));
  if (!changed) { console.log('审阅接线已存在，无需更改'); return; }
  if (!options.apply) { console.log('预览：将添加 PR 独立审阅、返工和巡检规则；未写入'); return; }
  const suffix = randomUUID();
  const draft = path.join(config.root, `.pr-review-wiring-${suffix}.json`);
  const backup = path.join(config.root, `rules.json.bak-pr-review-wiring-${suffix}`);
  try {
    writeFileSync(draft, next, { mode: 0o600, flag: 'wx' });
    await defaultCheck(config, draft);
    copyFileSync(config.rulesFile, backup);
    renameSync(draft, config.rulesFile);
    console.log(`审阅接线已写入；备份 ${path.basename(backup)}`);
  } finally { try { unlinkSync(draft); } catch {} }
});
