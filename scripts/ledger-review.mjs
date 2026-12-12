#!/usr/bin/env node
// 台账审阅核查 CLI：给定 PR diff 文件清单与描述，输出触碰的 active 台账条目、回归自动举证与豁免判定（JSON 或 PR 评论摘要）。
//   node scripts/ledger-review.mjs --root <目标项目根> [--base <baseRef>] [--verify-tests | --no-verify-tests] [--timeout-ms <毫秒>] [--comment] --file <路径>... [--files-from <文件|->] [--body <PR 描述> | --body-file <文件>]
// 退出码：0 通过（clear/waived/verified-by-test/no-ledger）；3 有触碰且无豁免或回归失败（P2）；1 参数错误。
import { readFileSync } from 'node:fs';
import { reviewLedger, verifyLedger } from '../src/ledger-review.mjs';

const USAGE = '用法：ledger-review.mjs --root <目标项目根> [--base <受信任基线如 origin/main>] [--verify-tests | --no-verify-tests] [--timeout-ms <毫秒>] [--comment] (--file <路径>... | --files-from <文件|->) [--body <PR 描述> | --body-file <文件>]';
const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) { console.log(USAGE); process.exit(0); }

const opts = { files: [], hasFilesArg: false, base: null, verifyTests: null, timeoutMs: undefined, commentOnly: false };
for (let i = 0; i < args.length; i++) {
  const key = args[i];
  if (key === '--verify-tests') { opts.verifyTests = true; continue; }
  if (key === '--no-verify-tests') { opts.verifyTests = false; continue; }
  if (key === '--comment') { opts.commentOnly = true; continue; }
  const value = args[i + 1];
  if (!key.startsWith('--') || value === undefined) { console.error(USAGE); process.exit(1); }
  i++;
  if (key === '--file') { opts.hasFilesArg = true; opts.files.push(value); }
  else if (key === '--files-from') { opts.hasFilesArg = true; opts.files.push(...readFileSync(value === '-' ? 0 : value, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean)); }
  else if (key === '--root') opts.root = value;
  else if (key === '--base') opts.base = value;
  else if (key === '--timeout-ms') {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) { console.error(USAGE); process.exit(1); }
    opts.timeoutMs = parsed;
  }
  else if (key === '--body') opts.body = value;
  else if (key === '--body-file') opts.body = readFileSync(value, 'utf8');
  else { console.error(USAGE); process.exit(1); }
}
if (!opts.root || !opts.hasFilesArg) { console.error(USAGE); process.exit(1); }

const shouldVerifyTests = opts.verifyTests === true || (opts.verifyTests !== false && Boolean(opts.base));
const result = shouldVerifyTests
  ? await verifyLedger({
    root: opts.root,
    baseRef: opts.base || 'origin/main',
    files: opts.files,
    description: opts.body ?? '',
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
  })
  : reviewLedger({
    root: opts.root,
    files: opts.files,
    description: opts.body ?? '',
    ...(opts.base ? { baseRef: opts.base } : {}),
  });

if (opts.commentOnly) console.log(result.proofComment || result.summary);
else console.log(JSON.stringify(result, null, 2));
process.exit(result.verdict === 'blocked' ? 3 : 0);
