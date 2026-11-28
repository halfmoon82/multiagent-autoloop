#!/usr/bin/env node
// 台账审阅核查 CLI：给定 PR diff 文件清单与描述，输出触碰的 active 台账条目与豁免判定（JSON）。
//   node scripts/ledger-review.mjs --root <目标项目根> --file <路径>... [--files-from <文件|->] [--body <PR 描述> | --body-file <文件>]
// 退出码：0 通过（clear/waived/no-ledger）；3 有触碰且无豁免（P2）；1 参数错误。
import { readFileSync } from 'node:fs';
import { reviewLedger } from '../src/ledger-review.mjs';

const USAGE = '用法：ledger-review.mjs --root <目标项目根> (--file <路径>... | --files-from <文件|->) [--body <PR 描述> | --body-file <文件>]';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0); }

const opts = { files: [] };
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  const value = args[i + 1];
  if (!key.startsWith('--') || value === undefined) { console.error(USAGE); process.exit(1); }
  i++;
  if (key === '--file') opts.files.push(value);
  else if (key === '--files-from') opts.files.push(...readFileSync(value === '-' ? 0 : value, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  else if (key === '--root') opts.root = value;
  else if (key === '--body') opts.body = value;
  else if (key === '--body-file') opts.body = readFileSync(value, 'utf8');
  else { console.error(USAGE); process.exit(1); }
}
if (!opts.root || opts.files.length === 0) { console.error(USAGE); process.exit(1); }

const result = reviewLedger({ root: opts.root, files: opts.files, description: opts.body ?? '' });
console.log(JSON.stringify(result, null, 2));
process.exit(result.verdict === 'blocked' ? 3 : 0);
