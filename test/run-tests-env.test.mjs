// RED -> GREEN 回归测试：scripts/run-tests.mjs 分层 profile 与 testEnv 环境隔离契约（Spec §2.1）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import {
  RELEASE_TEST_FILES,
  STRIPPED_PROVIDER_BASE_URL_KEYS,
  parseRunTestsArgs,
  resolveTestFiles,
  testEnv,
} from '../scripts/run-tests.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('package.json 声明 test:base 与 test:release 且保持 npm test 全量默认兼容', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  assert.equal(pkg.scripts['test:base'], 'node scripts/run-tests.mjs --profile=base');
  assert.equal(pkg.scripts['test:release'], 'node scripts/run-tests.mjs --profile=release');
});

test('testEnv 仅剥离供应商 API 基址与运行时隔离变量，保留 HTTP(S)/ALL 代理并确保 NO_PROXY 含回环', () => {
  const input = {
    PATH: '/usr/bin:/bin',
    KEEP_ME: 'ok',
    AGENT_AUTOLOOP_HOME: '/tmp/real-home',
    AGENT_AUTOLOOP_RUN: '1',
    CODEX_HOME: '/tmp/real-codex',
    OPENAI_BASE_URL: 'https://relay.example.invalid/v1',
    OPENAI_API_BASE: 'https://relay.example.invalid/v1',
    OPENAI_API_BASE_URL: 'https://relay.example.invalid/v1',
    ANTHROPIC_BASE_URL: 'https://relay.example.invalid/anthropic',
    ANTHROPIC_API_BASE: 'https://relay.example.invalid/anthropic',
    ANTHROPIC_API_BASE_URL: 'https://relay.example.invalid/anthropic',
    GEMINI_API_BASE: 'https://relay.example.invalid/gemini',
    GEMINI_BASE_URL: 'https://relay.example.invalid/gemini',
    GOOGLE_GEMINI_BASE_URL: 'https://relay.example.invalid/gemini',
    GOOGLE_API_BASE: 'https://relay.example.invalid/google',
    CLOUD_CODE_URL: 'https://relay.example.invalid/cloudcode',
    AGY_LLM_GATEWAY_URL: 'https://relay.example.invalid/agy',
    HTTP_PROXY: 'http://127.0.0.1:7890',
    http_proxy: 'http://127.0.0.1:7890',
    HTTPS_PROXY: 'http://127.0.0.1:7890',
    https_proxy: 'http://127.0.0.1:7890',
    ALL_PROXY: 'socks5://127.0.0.1:7891',
    all_proxy: 'socks5://127.0.0.1:7891',
    npm_config_cache: '/tmp/shared-npm-cache',
  };
  const snapshot = { ...input };
  const out = testEnv(input);

  assert.deepEqual(input, snapshot, 'testEnv 不得原地修改入参对象');
  for (const key of STRIPPED_PROVIDER_BASE_URL_KEYS) {
    assert.equal(key in out, false, `应剥离供应商基址变量 ${key}`);
  }
  assert.equal('AGENT_AUTOLOOP_HOME' in out, false);
  assert.equal('AGENT_AUTOLOOP_RUN' in out, false);
  assert.equal('CODEX_HOME' in out, false);

  assert.equal(out.HTTP_PROXY, 'http://127.0.0.1:7890');
  assert.equal(out.http_proxy, 'http://127.0.0.1:7890');
  assert.equal(out.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(out.https_proxy, 'http://127.0.0.1:7890');
  assert.equal(out.ALL_PROXY, 'socks5://127.0.0.1:7891');
  assert.equal(out.all_proxy, 'socks5://127.0.0.1:7891');
  assert.equal(out.npm_config_cache, '/tmp/shared-npm-cache');
  assert.equal(out.KEEP_ME, 'ok');

  for (const key of ['NO_PROXY', 'no_proxy']) {
    const items = String(out[key] || '').split(',').map(s => s.trim()).filter(Boolean);
    assert.ok(items.includes('127.0.0.1'), `${key} 必须包含 127.0.0.1`);
    assert.ok(items.includes('localhost'), `${key} 必须包含 localhost`);
  }
});

test('testEnv 合并既有 NO_PROXY/no_proxy 并去重，不丢弃企业代理白名单', () => {
  const out = testEnv({
    NO_PROXY: '.corp.internal, localhost ,10.0.0.0/8',
    no_proxy: '10.0.0.0/8,.svc.local',
    HTTPS_PROXY: 'http://proxy.corp.internal:8080',
  });
  assert.equal(out.HTTPS_PROXY, 'http://proxy.corp.internal:8080');
  assert.equal(out.NO_PROXY, out.no_proxy);
  const entries = out.NO_PROXY.split(',');
  assert.deepEqual(entries, ['.corp.internal', 'localhost', '10.0.0.0/8', '.svc.local', '127.0.0.1']);
});

test('parseRunTestsArgs 正确解析并剥离 --profile=base|release|all，非法 profile 显式失败', () => {
  const baseEq = parseRunTestsArgs(['--profile=base', '--test-name-pattern', 'foo']);
  assert.equal(baseEq.profile, 'base');
  assert.deepEqual(baseEq.options, ['--test-name-pattern', 'foo']);
  assert.deepEqual(baseEq.positionals, []);

  const relSp = parseRunTestsArgs(['--profile', 'release', '--test-concurrency=2']);
  assert.equal(relSp.profile, 'release');
  assert.deepEqual(relSp.options, ['--test-concurrency=2']);
  assert.deepEqual(relSp.positionals, []);

  const def = parseRunTestsArgs(['test/a.test.mjs']);
  assert.equal(def.profile, 'all');
  assert.deepEqual(def.positionals, ['test/a.test.mjs']);

  assert.throws(() => parseRunTestsArgs(['--profile=unknown']), /无效的 --profile/);
  assert.throws(() => parseRunTestsArgs(['--profile']), /无效的 --profile/);
});

test('resolveTestFiles 按 base / release / all 正确切分且不丢弃任何现有测试', () => {
  const all = resolveTestFiles({ root, profile: 'all', positionals: [] });
  const base = resolveTestFiles({ root, profile: 'base', positionals: [] });
  const release = resolveTestFiles({ root, profile: 'release', positionals: [] });

  assert.deepEqual(
    release.map(p => p.slice(root.length + 1).replace(/\\/g, '/')),
    [...RELEASE_TEST_FILES].sort(),
  );
  assert.equal(base.length + release.length, all.length, 'base 与 release 必须是 all 的严格划分');
  const releaseSet = new Set(release);
  for (const file of base) {
    assert.equal(releaseSet.has(file), false, `base 不得包含重型发布烟测 ${file}`);
  }
});

test('入口子进程验证 --profile=base|release|all 切分与环境变量净化', () => {
  const repo = mkdtempSync(join(tmpdir(), 'entry-profile-env-'));
  try {
    mkdirSync(join(repo, 'scripts/lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    copyFileSync(join(root, 'scripts/run-tests.mjs'), join(repo, 'scripts/run-tests.mjs'));
    copyFileSync(join(root, 'scripts/lib/with-sandbox.mjs'), join(repo, 'scripts/lib/with-sandbox.mjs'));

    const logFile = join(repo, 'ran.jsonl');
    const mkTest = (label) =>
      "import test from 'node:test';\n" +
      "import { appendFileSync } from 'node:fs';\n" +
      `test(${JSON.stringify(label)}, () => appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({\n` +
      `  label: ${JSON.stringify(label)},\n` +
      "  openai: process.env.OPENAI_BASE_URL ?? null,\n" +
      "  anthropic: process.env.ANTHROPIC_BASE_URL ?? null,\n" +
      "  gemini: process.env.GOOGLE_GEMINI_BASE_URL ?? null,\n" +
      "  httpsProxy: process.env.HTTPS_PROXY ?? null,\n" +
      "  httpProxy: process.env.HTTP_PROXY ?? null,\n" +
      "  noProxy: process.env.NO_PROXY ?? null,\n" +
      "  noProxyLower: process.env.no_proxy ?? null,\n" +
      "}) + '\\n'));\n";

    writeFileSync(join(repo, 'test/unit-fast.test.mjs'), mkTest('unit-fast'));
    writeFileSync(join(repo, 'test/release-runtime-smoke.test.mjs'), mkTest('release-runtime-smoke'));
    writeFileSync(join(repo, 'test/notebooklm-release.test.mjs'), mkTest('notebooklm-release'));

    const baseEnv = {
      ...process.env,
      OPENAI_BASE_URL: 'https://bad-openai.invalid/v1',
      ANTHROPIC_BASE_URL: 'https://bad-anthropic.invalid',
      GOOGLE_GEMINI_BASE_URL: 'https://bad-gemini.invalid',
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: '.internal.local',
    };
    delete baseEnv.NODE_TEST_CONTEXT;

    const runProfile = (args) => {
      rmSync(logFile, { force: true });
      const res = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs'), ...args], {
        encoding: 'utf8',
        env: baseEnv,
      });
      const records = existsSync(logFile)
        ? readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [];
      return { res, records };
    };

    const baseRun = runProfile(['--profile=base']);
    assert.equal(baseRun.res.status, 0, baseRun.res.stderr);
    assert.deepEqual(baseRun.records.map(r => r.label), ['unit-fast']);
    assert.equal(baseRun.records[0].openai, null);
    assert.equal(baseRun.records[0].anthropic, null);
    assert.equal(baseRun.records[0].gemini, null);
    assert.equal(baseRun.records[0].httpsProxy, 'http://127.0.0.1:7890');
    assert.equal(baseRun.records[0].httpProxy, 'http://127.0.0.1:7890');
    assert.ok(baseRun.records[0].noProxy.includes('127.0.0.1'));
    assert.ok(baseRun.records[0].noProxy.includes('localhost'));
    assert.ok(baseRun.records[0].noProxy.includes('.internal.local'));
    assert.equal(baseRun.records[0].noProxy, baseRun.records[0].noProxyLower);

    const relRun = runProfile(['--profile=release']);
    assert.equal(relRun.res.status, 0, relRun.res.stderr);
    assert.deepEqual(relRun.records.map(r => r.label).sort(), ['notebooklm-release', 'release-runtime-smoke']);

    const allRun = runProfile([]);
    assert.equal(allRun.res.status, 0, allRun.res.stderr);
    assert.deepEqual(allRun.records.map(r => r.label).sort(), ['notebooklm-release', 'release-runtime-smoke', 'unit-fast']);

    const badRun = runProfile(['--profile=nonexistent']);
    assert.notEqual(badRun.res.status, 0);
    assert.match(badRun.res.stderr, /无效的 --profile/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
