import { spawnSync } from 'node:child_process';
import { readLedger } from './fix-ledger.mjs';
import { reviewLedger } from './ledger-review.mjs';

export function precheck({ root = process.cwd(), base = 'HEAD', description } = {}) {
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error(result.stderr || result.stdout || result.error?.message || 'git failed');
    return result.stdout;
  };
  const errors = [];
  for (const args of [['diff', '--check', base, 'HEAD'], ['diff', '--check', base], ['diff', '--check', '--cached'], ['diff', '--check']]) {
    try { git(...args); } catch (error) { errors.push(error.message.trim()); }
  }
  const files = new Set();
  // Renames must include the old path so moving a guarded file cannot bypass its ledger entry.
  for (const args of [['diff', '--no-renames', '--name-only', '-z', base, 'HEAD'], ['diff', '--no-renames', '--name-only', '-z', base], ['diff', '--no-renames', '--name-only', '-z', '--cached'], ['diff', '--no-renames', '--name-only', '-z']]) {
    for (const file of git(...args).split('\0').filter(Boolean)) files.add(file);
  }
  const ledger = reviewLedger({ root, files: files.size ? [...files] : [''], description });
  const entries = new Map(readLedger(root).entries.map(entry => [entry.id, entry]));
  ledger.touched = ledger.touched.map(item => ({ ...item, regressionTest: entries.get(item.id)?.regressionTest || null }));
  return { exitCode: errors.length || (description !== undefined && ledger.verdict === 'blocked') ? 1 : 0, errors, files: [...files], ledger };
}
