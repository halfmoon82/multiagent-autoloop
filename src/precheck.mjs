import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { readLedger } from './fix-ledger.mjs';
import { reviewLedger } from './ledger-review.mjs';

// No project test runner is invoked: regression tests are hints, not a replacement for verification.
export function runPrecheck({ root = process.cwd(), base, description } = {}) {
  const result = { exitCode: 0, files: [], checks: [], ledger: null, regressionTests: [] };
  const git = args => {
    const out = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 30_000, maxBuffer: 8 * 1024 * 1024 });
    if (out.error || out.status !== 0) throw new Error([out.error?.message, out.stdout, out.stderr].filter(Boolean).join('\n').trim() || `git exited ${out.status}`);
    return out.stdout;
  };
  try {
    root = path.resolve(root);
    root = git(['rev-parse', '--show-toplevel']).trim();
    // Check each layer separately so opposing edits cannot conceal an invalid staged/committed patch.
    const layers = [[], ['--cached'], ...(base ? [[base, 'HEAD']] : [])];
    for (const revisions of layers) {
      const name = `git diff --check ${revisions.join(' ')}`.trim();
      try {
        git(['diff', '--no-ext-diff', '--no-textconv', '--check', ...revisions, '--']);
        result.checks.push({ name, ok: true, detail: '' });
      } catch (error) {
        result.checks.push({ name, ok: false, detail: error.message });
        result.exitCode = 1;
      }
    }
    result.files = [...new Set([
      ...layers.flatMap(revisions => git(['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--name-only', '-z', ...revisions, '--']).split('\0')),
      ...git(['ls-files', '--others', '--exclude-standard', '-z']).split('\0'),
    ].filter(Boolean))].sort();
    const ledger = readLedger(root);
    result.ledger = result.files.length
      ? reviewLedger({ root, files: result.files, description })
      : { verdict: ledger.missing ? 'no-ledger' : 'clear', touched: [], ledgerProblems: ledger.problems, summary: ledger.missing ? ledger.note : 'No changed files touch active ledger entries' };
    const touched = new Set(result.ledger.touched.map(item => item.id));
    result.regressionTests = ledger.entries.filter(entry => touched.has(entry.id) && entry.regressionTest)
      .map(entry => ({ id: entry.id, file: entry.regressionTest }));
    if (description !== undefined && result.ledger.verdict === 'blocked' && result.exitCode === 0) result.exitCode = 3;
  } catch (error) {
    result.exitCode = 1;
    result.checks.push({ name: 'precheck', ok: false, detail: error.message });
  }
  return result;
}
