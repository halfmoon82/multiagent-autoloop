import { configureScheduling } from '../src/configure-scheduling.mjs';

try {
  const options = {};
  for (let i = 2; i < process.argv.length; i++) {
    const flag = process.argv[i];
    if (flag === '--dry-run') { options.dryRun = true; continue; }
    const key = { '--root': 'root', '--agent': 'agent', '--cwd': 'cwd' }[flag];
    if (!key || !process.argv[i + 1]) throw new Error('用法：configure-scheduling.mjs --root <运行目录> --agent <现有执行者> --cwd <控制面目录> [--dry-run]');
    options[key] = process.argv[++i];
  }
  console.log(JSON.stringify(await configureScheduling(options)));
} catch (error) { console.error(error.message); process.exitCode = 1; }
