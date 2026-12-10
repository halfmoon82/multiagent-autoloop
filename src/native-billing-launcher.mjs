// Keep the upstream native adapter and its argv/stdio contract. Only the program
// entry is wrapped, so every Hub attempt captures its mode before the CLI starts.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { resolveExecutable } from './platform-probe.mjs';

const nativeUses = ['codex', 'claude'];
const billingModes = ['subscription', 'pay-as-you-go'];

export function prepareNativeBillingLauncher(root, { platform, program }, { env = process.env, install = installNativeBillingLauncher } = {}) {
  // Windows needs a native executable shim; never silently install a Unix script.
  if (process.platform === 'win32') return program;
  const directory = path.join(path.resolve(root), 'billing-launchers');
  if (path.dirname(program) === directory) {
    try { program = JSON.parse(readFileSync(`${program}.json`, 'utf8')).program; }
    catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  }
  const resolved = resolveExecutable(program, env);
  if (!resolved || !statSync(resolved.path, { throwIfNoEntry: false })?.isFile()) return null;
  program = path.resolve(resolved.path);
  const source = [
    '#!' + process.execPath,
    "import { spawnSync } from 'node:child_process';",
    `import { captureBillingSnapshot } from ${JSON.stringify(new URL('./billing-snapshot.mjs', import.meta.url).href)};`,
    'if (process.env.AGENT_AUTOLOOP_CONTEXT) {',
    `  try { captureBillingSnapshot({ root: ${JSON.stringify(root)}, contextFile: process.env.AGENT_AUTOLOOP_CONTEXT, platform: ${JSON.stringify(platform)} }); }`,
    // A missing snapshot means unknown cost, not a reason to lose the user's work.
    "  catch (error) { if (error.code === 'BILLING_SNAPSHOT_UNSAFE') throw error; console.error('[billing] 执行计费快照不可用：' + error.message); }",
    '}',
    `const child = spawnSync(${JSON.stringify(program)}, process.argv.slice(2), { stdio: 'inherit', shell: false });`,
    'if (child.error) { console.error(child.error.message); process.exit(127); }',
    'if (child.signal) process.kill(process.pid, child.signal); else process.exit(child.status ?? 1);',
    '',
  ].join('\n');
  const file = path.join(directory, createHash('sha256').update(source).digest('hex') + '.mjs');
  install({ file, source, platform, program });
  return file;
}

export function installNativeBillingLauncher({ file, source, platform, program }) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // Publish metadata first so any visible executable can be unwrapped on retry.
  for (const [target, text, mode] of [[`${file}.json`, JSON.stringify({ platform, program }), 0o600], [file, source, 0o700]]) {
    if (existsSync(target) && readFileSync(target, 'utf8') === text) continue;
    const draft = `${target}.${randomUUID()}.tmp`;
    try {
      writeFileSync(draft, text, { mode, flag: 'wx' });
      linkSync(draft, target);
    } catch (error) {
      if (error.code !== 'EEXIST' || readFileSync(target, 'utf8') !== text) throw error;
    } finally {
      if (existsSync(draft)) unlinkSync(draft);
    }
  }
}

// Bridges keep their hub-session references to the native agents rewritten here.
export function planNativeBillingLaunchers(root, rules, platforms, billingByPlatform, { env = process.env } = {}) {
  const launchers = new Map();
  const skipped = [];
  const saved = billingByPlatform || {};
  for (const { id, use } of platforms) {
    if (!nativeUses.includes(use)) continue;
    const platform = Object.hasOwn(saved, id) ? id : Object.keys(saved)
      .find(alias => rules.agents[alias]?.use === use && billingModes.includes(saved[alias]));
    if (!billingModes.includes(saved[platform])) continue;
    if (process.platform === 'win32') {
      skipped.push({ platform, reason: 'unsupported-platform' });
      continue;
    }
    for (const [id, agent] of Object.entries(rules.agents)) {
      if (agent.use !== use) continue;
      const { program, ...native } = agent;
      const launcher = prepareNativeBillingLauncher(root, { platform, program: program || use },
        { env, install: asset => launchers.set(asset.file, asset) });
      // Keep program last even when a tier copied it from an already-wrapped base agent.
      if (launcher) rules.agents[id] = { ...native, program: launcher };
      else skipped.push({ platform, agent: id, reason: 'executable-not-found' });
    }
  }
  const install = [...new Set([...launchers.values()]
    .filter(({ file }) => !existsSync(file) || !existsSync(`${file}.json`))
    .map(({ platform }) => platform))].sort();
  return { launchers, billingLaunchers: { install, skipped } };
}
