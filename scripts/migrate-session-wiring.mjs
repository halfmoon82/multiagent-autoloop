import path from 'node:path';
import { migrateSessionWiring } from '../src/session-wiring-migration.mjs';
try {
  const options = { projects: [] };
  for (let i = 2; i < process.argv.length; i++) {
    const flag = process.argv[i];
    const boolean = { '--dry-run': 'dryRun', '--maintenance': 'maintenance', '--recover': 'recover' }[flag];
    if (boolean) { options[boolean] = true; continue; }
    const key = { '--root': 'root', '--console-dir': 'consoleDir', '--project': 'project', '--console-url': 'consoleUrl' }[flag];
    if (!key || !process.argv[i + 1] || process.argv[i + 1].startsWith('--')) throw new Error('usage: --root <runtime> --console-dir <installed console> [--project <absolute workspace>] [--dry-run | --maintenance [--recover]]');
    const value = process.argv[++i];
    if (key === 'project') options.projects.push(path.resolve(value)); else options[key] = value;
  }
  if (!options.projects.length) delete options.projects;
  if (options.dryRun && (options.maintenance || options.recover)) throw new Error('--dry-run cannot apply/recover');
  console.log(JSON.stringify(await migrateSessionWiring(options)));
} catch (error) { console.error(error.message); process.exitCode = 1; }
