#!/usr/bin/env node
// 统一测试入口：所有测试共用一个一次性沙箱（系统 tmpdir 下的唯一目录），
// 跑完无论成败整目录删除。各测试用 mkdtempSync(tmpdir()) 建的夹具因此不会再
// 堆在系统 $TMPDIR 里（曾累积 121 万个目录、每天新增约 15 万个）。
import { globSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join } from 'node:path';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withSandbox } from './lib/with-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

if (process.platform === 'darwin' && !process.env.CI && basename(dirname(root)) === '.worktrees') {
  const { prepareWorktreeDeps } = await import('./worktree-deps.mjs');
  if (prepareWorktreeDeps(root) === 'cloned') console.log('已从 DAG 缓存克隆工作树依赖');
}

const extra = process.argv.slice(2);
// Node 24 的带值测试选项；值（如名称正则、reporter 路径）不能被当成测试目标。
const stringOptions = [
  'test-concurrency', 'test-coverage-branches', 'test-coverage-exclude',
  'test-coverage-functions', 'test-coverage-include', 'test-coverage-lines',
  'test-global-setup', 'test-isolation', 'experimental-test-isolation',
  'test-name-pattern', 'test-reporter', 'test-reporter-destination',
  'test-rerun-failures', 'test-shard', 'test-skip-pattern', 'test-timeout',
  'import', 'require', 'loader', 'experimental-loader', 'conditions',
];
const { positionals, tokens } = parseArgs({ args: extra, strict: false, allowPositionals: true, tokens: true,
  options: { ...Object.fromEntries(stringOptions.map(name => [name, { type: 'string', multiple: true }])),
    require: { type: 'string', short: 'r', multiple: true }, conditions: { type: 'string', short: 'C', multiple: true } },
});
const targetIndexes = new Set(tokens.filter(token => token.kind !== 'option').map(token => token.index));
const options = extra.filter((_, index) => !targetIndexes.has(index));
const files = positionals.length ? positionals : globSync('test/*.test.mjs', { cwd: root })
  .sort()
  .map((f) => join(root, f));

// 在 worker/调度会话里跑测试时，父进程带着 AGENT_AUTOLOOP_HOME/RUN/CONTEXT 等
// 运行时变量；测试会因此读写真实运行目录，约百项用例假失败（卡 406：worker 反复
// 追查这些假失败直到会话超时）。测试一律在干净环境下跑，需要的用例自行设置。
function testEnv(env) {
  return Object.fromEntries(Object.entries(env).filter(([key]) => !key.startsWith('AGENT_AUTOLOOP_') && key !== 'CODEX_HOME'));
}

const code = await withSandbox(async (tmp) => {
  const env = testEnv(process.env);
  if (!env.PLAYWRIGHT_BROWSERS_PATH && env.HOME && process.platform !== 'win32') {
    const cache = process.platform === 'darwin' ? join(env.HOME, 'Library', 'Caches') : (env.XDG_CACHE_HOME || join(env.HOME, '.cache'));
    env.PLAYWRIGHT_BROWSERS_PATH = join(cache, 'ms-playwright');
  }
  // macOS 本地默认并发上限 3（共享机常并行多个 agent 会话，多组 Chromium 抢 CPU 会触发浏览器测试 5s 偶发超时）；Linux/CI 与显式传参不变。
  const hasConcurrency = options.some(token => token === '--test-concurrency' || token.startsWith('--test-concurrency='));
  const defaultConcurrency = process.platform === 'darwin' ? Math.min(availableParallelism(), 3) : availableParallelism();
  const concurrencyArgs = hasConcurrency ? [] : ['--test-concurrency', String(defaultConcurrency)];
  const child = spawn(process.execPath, ['--test', ...concurrencyArgs, ...options, '--', ...files], {
    stdio: 'inherit',
    cwd: root,
    env: { ...env, HOME: tmp, TMPDIR: tmp, TMP: tmp, TEMP: tmp },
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
