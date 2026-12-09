#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runPrecheck } from '../src/precheck.mjs';

const usage = 'Usage: precheck.mjs [--root <project>] [--base <ref>] [--body <description> | --body-file <file>] [--json]';
const args = process.argv.slice(2);
try {
  const options = {};
  let json = false;
  for (let i = 0; i < args.length; i++) {
    const key = args[i];
    if (key === '--help' || key === '-h') { console.log(usage); process.exit(0); }
    if (key === '--json') { json = true; continue; }
    if (!['--root', '--base', '--body', '--body-file'].includes(key) || args[i + 1] === undefined || args[i + 1].startsWith('--')) throw new Error(usage);
    const value = args[++i];
    if (key === '--root') options.root = value;
    else if (key === '--base') options.base = value;
    else {
      if (options.description !== undefined) throw new Error('Use only one of --body and --body-file');
      options.description = key === '--body' ? value : readFileSync(value, 'utf8');
    }
  }
  const result = runPrecheck(options);
  if (json) console.log(JSON.stringify(result, null, 2));
  else {
    for (const check of result.checks) console.log(`${check.ok ? 'OK' : 'FAIL'} ${check.name}${check.detail ? `\n${check.detail}` : ''}`);
    if (result.ledger) {
      console.log(`${result.ledger.verdict}: ${result.ledger.summary}`);
      for (const item of result.ledger.touched) console.log(`  ${item.id}: ${item.waived ? 'waived' : 'unwaived'} (${item.matchedFiles.join(', ')})`);
    }
    for (const hint of result.regressionTests) console.log(`regressionTest: ${hint.file} (${hint.id}; run with the project's test runner)`);
  }
  process.exitCode = result.exitCode;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
