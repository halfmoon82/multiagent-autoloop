#!/usr/bin/env node
// 统一测试入口：所有测试共用一个一次性沙箱（系统 tmpdir 下的唯一目录），
// 跑完无论成败整目录删除。各测试用 mkdtempSync(tmpdir()) 建的夹具因此不会再
// 堆在系统 $TMPDIR 里（曾累积 121 万个目录、每天新增约 15 万个）。
import { globSync, realpathSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { withSandbox } from './lib/with-sandbox.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');

// 重型打包烟测（在临时目录执行真实 npm ci）；普通非敏感子任务通过 --profile=base 剥离，
// 发布/门禁验证通过 --profile=release 或默认全量（--profile=all）执行。
export const RELEASE_TEST_FILES = Object.freeze([
  'test/release-runtime-smoke.test.mjs',
  'test/notebooklm-release.test.mjs',
]);

export const TEST_PROFILES = Object.freeze(['all', 'base', 'release']);

// 仅剥离供应商 API 基址变量，严禁剥离 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY（保障打包烟测联网安装）。
export const STRIPPED_PROVIDER_BASE_URL_KEYS = Object.freeze([
  'OPENAI_BASE_URL',
  'OPENAI_API_BASE',
  'OPENAI_API_BASE_URL',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_BASE',
  'ANTHROPIC_API_BASE_URL',
  'GEMINI_API_BASE',
  'GEMINI_BASE_URL',
  'GOOGLE_GEMINI_BASE_URL',
  'GOOGLE_API_BASE',
  'CLOUD_CODE_URL',
  'AGY_LLM_GATEWAY_URL',
]);

const STRIPPED_PROVIDER_BASE_URL_SET = new Set(STRIPPED_PROVIDER_BASE_URL_KEYS);
const REQUIRED_NO_PROXY_ENTRIES = Object.freeze(['127.0.0.1', 'localhost']);

// Node 24 的带值测试选项；值（如名称正则、reporter 路径）不能被当成测试目标。
const STRING_OPTIONS = [
  'test-concurrency', 'test-coverage-branches', 'test-coverage-exclude',
  'test-coverage-functions', 'test-coverage-include', 'test-coverage-lines',
  'test-global-setup', 'test-isolation', 'experimental-test-isolation',
  'test-name-pattern', 'test-reporter', 'test-reporter-destination',
  'test-rerun-failures', 'test-shard', 'test-skip-pattern', 'test-timeout',
  'import', 'require', 'loader', 'experimental-loader', 'conditions',
  'profile',
];

export function parseRunTestsArgs(extra = process.argv.slice(2)) {
  const { positionals, tokens } = parseArgs({
    args: extra,
    strict: false,
    allowPositionals: true,
    tokens: true,
    options: {
      ...Object.fromEntries(STRING_OPTIONS.map((name) => [name, { type: 'string', multiple: true }])),
      require: { type: 'string', short: 'r', multiple: true },
      conditions: { type: 'string', short: 'C', multiple: true },
    },
  });
  let profile = 'all';
  const excludedIndexes = new Set();
  for (const token of tokens) {
    if (token.kind !== 'option') {
      excludedIndexes.add(token.index);
      continue;
    }
    if (token.name === 'profile') {
      excludedIndexes.add(token.index);
      if (token.inlineValue === false && token.value !== undefined) {
        excludedIndexes.add(token.index + 1);
      }
      if (typeof token.value !== 'string' || !TEST_PROFILES.includes(token.value)) {
        throw new Error(`无效的 --profile 值：${JSON.stringify(token.value ?? '')}，允许值：${TEST_PROFILES.join(' | ')}`);
      }
      profile = token.value;
    }
  }
  const options = extra.filter((_, index) => !excludedIndexes.has(index));
  return { profile, options, positionals };
}

export function resolveTestFiles({ root: repoRoot = root, profile = 'all', positionals = [] } = {}) {
  if (!TEST_PROFILES.includes(profile)) {
    throw new Error(`无效的 --profile 值：${JSON.stringify(profile)}，允许值：${TEST_PROFILES.join(' | ')}`);
  }
  if (positionals.length) return positionals;
  const releaseSet = new Set(RELEASE_TEST_FILES);
  const all = globSync('test/*.test.mjs', { cwd: repoRoot })
    .map((f) => f.replace(/\\/g, '/'))
    .sort();
  const selected = profile === 'all'
    ? all
    : profile === 'release'
      ? all.filter((f) => releaseSet.has(f))
      : all.filter((f) => !releaseSet.has(f));
  return selected.map((f) => join(repoRoot, f));
}

function mergeNoProxy(env) {
  const seen = new Set();
  const entries = [];
  const add = (raw) => {
    if (typeof raw !== 'string') return;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase();
      if (seen.has(norm)) continue;
      seen.add(norm);
      entries.push(trimmed);
    }
  };
  add(env.NO_PROXY);
  add(env.no_proxy);
  for (const host of REQUIRED_NO_PROXY_ENTRIES) add(host);
  return entries.join(',');
}

// 在 worker/调度会话里跑测试时，父进程带着 AGENT_AUTOLOOP_HOME/RUN/CONTEXT 与外部供应商 API 基址等
// 运行时变量；测试一律剥离这些隔离键，同时保留 HTTP(S)/ALL 代理并确保 NO_PROXY 含回环地址。
export function testEnv(env = process.env) {
  const filtered = Object.fromEntries(
    Object.entries(env).filter(([key]) =>
      !key.startsWith('AGENT_AUTOLOOP_') &&
      key !== 'CODEX_HOME' &&
      !STRIPPED_PROVIDER_BASE_URL_SET.has(key.toUpperCase()),
    ),
  );
  const noProxy = mergeNoProxy(filtered);
  filtered.NO_PROXY = noProxy;
  filtered.no_proxy = noProxy;
  return filtered;
}

function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
}

async function main() {
  if (process.platform === 'darwin' && !process.env.CI && basename(dirname(root)) === '.worktrees') {
    const { prepareWorktreeDeps } = await import('./worktree-deps.mjs');
    if (prepareWorktreeDeps(root) === 'cloned') console.log('已从 DAG 缓存克隆工作树依赖');
  }

  let parsed;
  try {
    parsed = parseRunTestsArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const { profile, options, positionals } = parsed;
  const files = resolveTestFiles({ root, profile, positionals });
  if (files.length === 0) {
    console.error(`profile=${profile} 未匹配到任何测试文件`);
    process.exit(1);
  }

  const code = await withSandbox(async (tmp) => {
    const env = testEnv(process.env);
    if (!env.PLAYWRIGHT_BROWSERS_PATH && env.HOME && process.platform !== 'win32') {
      const cache = process.platform === 'darwin' ? join(env.HOME, 'Library', 'Caches') : (env.XDG_CACHE_HOME || join(env.HOME, '.cache'));
      env.PLAYWRIGHT_BROWSERS_PATH = join(cache, 'ms-playwright');
    }
    // macOS 本地默认并发上限 3（共享机常并行多个 agent 会话，多组 Chromium 抢 CPU 会触发浏览器测试 5s 偶发超时）；Linux/CI 与显式传参不变。
    const hasConcurrency = options.some((token) => token === '--test-concurrency' || token.startsWith('--test-concurrency='));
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
      return await new Promise((resolveExit) => {
        child.on('error', (err) => {
          console.error(`无法启动测试进程：${err.message}`);
          resolveExit(1);
        });
        child.on('exit', (status, signal) => resolveExit(status ?? (signal ? 130 : 1)));
      });
    } finally {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    }
  });

  process.exit(code);
}

if (sameFile(process.argv[1], fileURLToPath(import.meta.url))) {
  await main();
}
