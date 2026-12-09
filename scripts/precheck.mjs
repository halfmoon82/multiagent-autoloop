#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { precheck } from '../src/precheck.mjs';

try {
  const options = {};
  let json = false;
  let body = false;
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--json') { json = true; continue; }
    if (!['--root', '--base', '--body', '--body-file'].includes(arg) || i + 1 >= args.length) throw new Error(`无效参数: ${arg}`);
    const value = args[++i];
    if (arg === '--root') options.root = value;
    else if (arg === '--base') options.base = value;
    else {
      if (body) throw new Error('--body 和 --body-file 只能指定一个');
      body = true;
      options.description = arg === '--body' ? value : readFileSync(value, 'utf8');
    }
  }
  const result = precheck(options);
  if (json) console.log(JSON.stringify(result));
  else {
    console.log(result.ledger.summary);
    for (const item of result.ledger.touched) console.log(`${item.id}: ${item.matchedFiles.join(', ')}${item.regressionTest ? `; regressionTest: ${item.regressionTest}` : ''}`);
    for (const error of result.errors) console.error(error);
  }
  process.exitCode = result.exitCode;
} catch (error) { console.error(error.message); process.exitCode = 1; }
