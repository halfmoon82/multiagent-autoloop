// Run explicitly on Windows. No real project, account, provider CLI or Hub checkout.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '@playwright/test';
import { UPSTREAM_URL } from '../src/doctor.mjs';
import { buildRelease } from '../scripts/release.mjs';

const host = '127.0.0.1';
const repo = resolve(import.meta.dirname, '..');
const launcher = join(repo, 'scripts', 'windows.mjs');
const read = file => readFileSync(file, 'utf8');

async function bind(port) {
  const server = createServer().listen(port, host);
  await once(server, 'listening');
  return server;
}

async function ports(first = 0, second = 0) {
  const a = await bind(first);
  try {
    const b = await bind(second);
    try { return [a.address().port, b.address().port]; }
    finally { await new Promise(done => b.close(done)); }
  } finally { await new Promise(done => a.close(done)); }
}

function prepareFixtures(env) {
  const app = join(env.AGENT_AUTOLOOP_HOME, 'app');
  mkdirSync(join(app, 'bin'), { recursive: true });
  copyFileSync(join(import.meta.dirname, 'fixtures/windows-hub.ts'), join(app, 'bin/agent-autoloop.ts'));
  const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: app, env, windowsHide: true, timeout: 30000 });
  run('git.exe', 'init', '-q');
  run('git.exe', 'add', 'bin/agent-autoloop.ts');
  run('git.exe', '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  // The launcher checks the URL and status locally. Network Git protocols are disabled.
  run('git.exe', 'remote', 'add', 'origin', `${UPSTREAM_URL}.git`);
  run(join(env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), '-NoProfile', '-NonInteractive', '-Command', `
    $ErrorActionPreference = 'Stop'
    Add-Type -OutputAssembly (Join-Path $env:HOME 'codex.exe') -OutputType ConsoleApplication -TypeDefinition '
      public class Fixture {
        public static int Main(string[] args) {
          if (args.Length != 1 || args[0] != "--help") return 2;
          System.Console.WriteLine("exec");
          return 0;
        }
      }'`);
}

async function checkPage(origin) {
  const browser = await chromium.launch({ executablePath: process.env.TEST_CHROME || undefined });
  try {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const response = await page.goto(origin, { waitUntil: 'domcontentloaded' });
    assert.equal(response.status(), 200);
    assert.equal(await page.title(), 'NoMoTo');
    await page.locator('#connection.online').filter({ hasText: '已连接' }).waitFor({ timeout: 15000 });
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

test('Windows release, isolated install, browser, duplicate start and shutdown', async t => {
  assert.equal(process.platform, 'win32');
  const home = mkdtempSync(join(tmpdir(), 'NoMoTo 中文 '));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }));
  const release = join(home, 'release');
  buildRelease({ sourceRoot: repo, outDir: release });
  const files = JSON.parse(read(join(release, 'manifest.json'))).files.map(f => f.path);
  for (const file of ['NoMoTo.cmd', 'scripts/windows.mjs', 'scripts/windows-child.mjs', 'docs/install/windows.md']) {
    assert.ok(files.includes(file) && existsSync(join(release, file)), `missing ${file}`);
  }
  t.diagnostic('release includes launcher and Windows documentation');

  const [port, hub] = await ports();
  const root = join(home, 'runtime');
  const origin = `http://${host}:${port}`;
  const git = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0];
  const { SystemRoot, ComSpec } = process.env;
  const env = {
    SystemRoot, ComSpec, PATH: [home, dirname(process.execPath), dirname(git), join(SystemRoot, 'System32')].join(';'),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, TEMP: home, TMP: home,
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: 'NUL', GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0',
    AGENT_AUTOLOOP_HOME: root, AUTOLOOP_CONSOLE_PORT: String(port), NOMOTO_HUB_PORT: String(hub),
  };
  const options = { cwd: repo, env, windowsHide: true, encoding: 'utf8', timeout: 30000 };
  const menu = execFileSync(ComSpec, ['/d', '/c', 'NoMoTo.cmd'], { ...options, input: '0\r\n' });
  assert.match(menu, /Codex/);
  assert.equal(existsSync(root), false);
  prepareFixtures(env);
  const install = () => execFileSync(process.execPath, [launcher, 'install', 'codex'], options);
  install();
  const snapshot = () => ['config.json', 'rules.json'].map(file => read(join(root, file)));
  const before = snapshot();
  assert.equal(JSON.parse(before[1]).agents.agent.program, join(home, 'codex.exe'));
  install();
  assert.deepEqual(snapshot(), before);
  t.diagnostic('menu cancellation, fixture installation and repeat installation passed');

  const proc = spawn(process.execPath, [launcher, 'start'], { cwd: repo, env, windowsHide: true });
  const exit = once(proc, 'close');
  let output = '';
  for (const stream of [proc.stdout, proc.stderr]) stream.setEncoding('utf8').on('data', chunk => { output += chunk; });
  let code;
  try {
    const deadline = Date.now() + 75000;
    while (!output.includes('/api/state') && proc.exitCode === null && Date.now() < deadline) await delay(100);
    assert.ok(output.includes('/api/state'), `launcher not ready: ${output}`);
    const duplicate = spawnSync(process.execPath, [launcher, 'start'], options);
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /EADDRINUSE/);
    for (const key of ['state', 'rules', 'projects']) {
      const res = await fetch(`${origin}/api/${key}`, { redirect: 'error', signal: AbortSignal.timeout(10000) });
      assert.equal(res.status, 200, key);
      const body = await res.text();
      assert.doesNotMatch(body, /fixture-(owner|source|worker)-secret/);
      const value = JSON.parse(body);
      if (key === 'state') assert.equal(value.agents[0].id, 'fixture-agent');
      if (key === 'projects') assert.deepEqual(value.projects, []);
      if (key === 'rules') for (const type of ['scheduling.message', 'sched.command']) {
        assert.equal(value.rules.filter(rule => rule.when?.types?.includes(type)).length, 1, type);
      }
    }
    await checkPage(origin);
    t.diagnostic('duplicate refused, original console APIs and connected browser passed');
  } finally {
    if (proc.exitCode === null) proc.stdin.end('\n');
    const timer = setTimeout(() => proc.kill(), 16000);
    try { [code] = await exit; } finally { clearTimeout(timer); }
  }
  assert.equal(code, 0, output);
  await ports(port, hub);
  t.diagnostic('Enter stopped the launcher and both loopback ports could be rebound');
});
