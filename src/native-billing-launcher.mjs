// Keep the upstream native adapter and its argv/stdio contract. Only the program
// entry is wrapped, so every Hub attempt captures its mode before the CLI starts.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export function prepareNativeBillingLauncher(root, { platform, program }) {
  // Windows needs a native executable shim; never silently install a Unix script.
  if (process.platform === 'win32') return program;
  const directory = path.join(path.resolve(root), 'billing-launchers');
  if (path.dirname(program) === directory) {
    const prior = JSON.parse(readFileSync(`${program}.json`, 'utf8'));
    program = prior.program;
  }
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
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const [target, text, mode] of [[file, source, 0o700], [`${file}.json`, JSON.stringify({ platform, program }), 0o600]]) {
    try { writeFileSync(target, text, { mode, flag: 'wx' }); }
    catch (error) { if (error.code !== 'EEXIST' || readFileSync(target, 'utf8') !== text) throw error; }
  }
  return file;
}
