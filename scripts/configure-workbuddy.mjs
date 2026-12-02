import { configureWorkBuddy } from '../src/workbuddy-registration.mjs';

try {
  const options = {};
  for (let i = 2; i < process.argv.length; i++) {
    const flag = process.argv[i];
    if (flag === '--dry-run') { options.dryRun = true; continue; }
    const key = { '--root': 'root', '--agent': 'agent', '--intent': 'intent', '--worker': 'worker', '--console-url': 'consoleUrl', '--executable': 'executable' }[flag];
    if (!key || !process.argv[i + 1]) throw new Error('usage: configure-workbuddy.mjs --root <runtime> [--agent <id>] [--intent dev|audit] [--dry-run] [--worker <name> --executable <absolute CLI>] [--console-url http://127.0.0.1:<port>]');
    options[key] = process.argv[++i];
  }
  if (!options.root) throw new Error('--root is required');
  if (options.executable) options.command = [options.executable, '--acp'];
  console.log(JSON.stringify(await configureWorkBuddy(options)));
} catch (error) { console.error(error.message); process.exitCode = 1; }
