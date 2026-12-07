import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withStateLockAsync } from './detour.mjs';
import { defaultCheck } from './rules.mjs';
import { consoleAcpPluginPath as pluginPathFor, localConsoleUrl, workerPluginSource } from './console-acp-plugin.mjs';

const workerScript = fileURLToPath(new URL('../scripts/console-acp-worker.mjs', import.meta.url));
function permissionMode(command, mode) {
  if (!Array.isArray(command) || !command.length || !command.every(part => typeof part === 'string')) throw new Error('WorkBuddy requires a command array');
  const next = [];
  for (let i = 0; i < command.length; i++) {
    if (/bypass|dontAsk|dangerously|skip-permissions/i.test(command[i])) throw new Error('unsupported permission bypass flag');
    if (command[i] === '--permission-mode') { i++; continue; }
    if (command[i].startsWith('--permission-mode=')) continue;
    next.push(command[i]);
  }
  if (!next.includes('--acp')) next.push('--acp');
  // Keep model flags and all other launcher arguments in their original order.
  const index = next.indexOf('--acp') + 1;
  next.splice(index, 0, '--permission-mode', mode);
  return next;
}

export async function configureWorkBuddy({ root, rulesFile = path.join(root, 'rules.json'), agent = 'workbuddy', intent, command, worker, consoleUrl = 'http://127.0.0.1:50761', dryRun = false, check = defaultCheck, cliPath = path.join(root, 'app/bin/agent-autoloop.ts') }) {
  if (intent !== undefined && !['dev', 'audit'].includes(intent)) throw new Error('intent must be dev or audit');
  const origin = localConsoleUrl(consoleUrl);
  return withStateLockAsync({ root }, async () => {
    const original = readFileSync(rulesFile, 'utf8');
    const raw = JSON.parse(original);
    if (!raw.agents || typeof raw.agents !== 'object' || Array.isArray(raw.agents)) throw new Error('rules agents must be an object');
    if (!raw.agents[agent] && (!intent || !command || !worker)) throw new Error('new WorkBuddy registration requires intent, command and worker');
    if (raw.agents[agent] && !['acp', 'console-acp', 'hub-acp'].includes(raw.agents[agent].use)) throw new Error('existing executor is not an ACP executor');
    if (!intent) return { changed: false, intent: raw.agents[agent].access === 'read' ? 'audit' : 'dev' };
    const next = structuredClone(raw);
    if (!next.agents[agent]) next.agents[agent] = { name: 'WorkBuddy / CodeBuddy', worker, use: 'acp', command };
    for (const [id, entry] of Object.entries(next.agents)) {
      if (id !== agent && !['light', 'standard', 'heavy'].some(tier => id === `${agent}-tier-${tier}`)) continue;
      if (!['acp', 'console-acp', 'hub-acp'].includes(entry.use)) throw new Error('generated tier has a different adapter; refusing migration');
      entry.use = intent === 'dev' ? (entry.use === 'hub-acp' ? 'hub-acp' : 'console-acp') : 'acp';
      entry.access = intent === 'dev' ? 'edit' : 'read';
      entry.command = permissionMode(command && id === agent ? command : entry.command, intent === 'dev' ? 'default' : 'plan');
    }
    const plugin = pluginPathFor(root);
    const pluginSource = workerPluginSource({ node: process.execPath, script: workerScript, consoleUrl: origin });
    const rulesChanged = JSON.stringify(raw) !== JSON.stringify(next);
    const pluginChanged = intent === 'dev' && (!existsSync(plugin) || readFileSync(plugin, 'utf8') !== pluginSource);
    if (!rulesChanged && !pluginChanged) return { changed: false, intent };
    if (dryRun) return { changed: true, intent, agents: Object.keys(next.agents).filter(id => id === agent || id.startsWith(`${agent}-tier-`)), plugin: pluginChanged };
    const draft = `${rulesFile}.draft-${process.pid}`;
    let pluginDraft;
    try {
      writeFileSync(draft, JSON.stringify(next, null, 2) + '\n', { mode: statSync(rulesFile).mode & 0o777 });
      chmodSync(draft, statSync(rulesFile).mode & 0o777);
      await check({ root, rulesFile, cliPath }, draft);
      const stamp = `${Date.now()}-${process.pid}`;
      const backup = `${rulesFile}.bak-${stamp}-workbuddy`;
      copyFileSync(rulesFile, backup);
      if (pluginChanged) {
        mkdirSync(path.dirname(plugin), { recursive: true });
        if (existsSync(plugin)) copyFileSync(plugin, `${plugin}.bak-${stamp}`);
        pluginDraft = `${plugin}.draft-${process.pid}`;
        writeFileSync(pluginDraft, pluginSource, { mode: 0o600 });
        renameSync(pluginDraft, plugin);
      }
      renameSync(draft, rulesFile);
      return { changed: true, intent, backup, plugin: pluginChanged };
    } finally {
      for (const file of [draft, pluginDraft].filter(Boolean)) try { unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  });
}
