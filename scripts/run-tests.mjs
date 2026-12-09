#!/usr/bin/env node
// 统一测试入口：所有测试共用一个一次性沙箱（系统 tmpdir 下的唯一目录），
// 跑完无论成败整目录删除。各测试用 mkdtempSync(tmpdir()) 建的夹具因此不会再
// 堆在系统 $TMPDIR 里（曾累积 121 万个目录、每天新增约 15 万个）。
import { globSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withSandbox } from './lib/with-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// Node 24 的带值测试选项不能被当成位置目标；参数仍原样透传。
const extra = process.argv.slice(2);
const valueOptions = new Set([
  '--test-name-pattern', '--test-skip-pattern', '--test-concurrency', '--test-reporter',
  '--test-reporter-destination', '--test-shard', '--test-timeout', '--test-isolation',
  '--experimental-test-isolation', '--test-coverage-branches', '--test-coverage-functions',
  '--test-coverage-lines', '--test-coverage-exclude', '--test-coverage-include',
  '--test-global-setup', '--test-rerun-failures', '--require', '-r', '--import', '--conditions', '-C',
]);
let hasTarget = false;
for (let i = 0; i < extra.length; i++) {
  const arg = extra[i];
  if (arg === '--') { hasTarget = i + 1 < extra.length; break; }
  if (valueOptions.has(arg)) { i++; continue; }
  if (!arg.startsWith('-')) { hasTarget = true; break; }
}
const files = hasTarget ? [] : globSync('test/*.test.mjs', { cwd: root }).sort().map((f) => join(root, f));

const code = await withSandbox(async (tmp) => {
  const child = spawn(process.execPath, ['--test', ...extra, ...files], {
    stdio: 'inherit',
    cwd: root,
    env: { ...process.env, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
  });

  const forward = (sig) => {
    try { child.kill(sig); } catch { /* 子进程已退出 */ }
  };
  const onSigint = () => forward('SIGINT');
  const onSigterm = () => forward('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);

  try {
    return await new Promise((resolve) => {
      child.on('error', (err) => {
        console.error(`无法启动测试进程：${err.message}`);
        resolve(1);
      });
      child.on('exit', (status, signal) => resolve(status ?? (signal ? 130 : 1)));
    });
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
});

process.exit(code);
