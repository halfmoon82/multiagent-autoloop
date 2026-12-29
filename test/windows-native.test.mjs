import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConsoleConfig } from '../src/config.mjs';
import { defaultCheck } from '../src/rules.mjs';
import { resolveExecutable } from '../src/platform-probe.mjs';
import { nativeFullAccessCapability } from '../src/session-full-access.mjs';
import { validateLocal, validatePorts } from '../scripts/windows.mjs';
import { spawnSync } from 'node:child_process';

function scratch(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'NoMoTo 测试 [win] '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const windows = { skip: process.platform !== 'win32' };
test('Windows: project lists preserve drive letters and spaces, including legacy separators', windows, t => {
  const root = scratch(t);
  const roots = ['C:\\first project', 'D:\\second', 'E:/third', 'F:\\fourth'];
  const before = process.env.AUTOLOOP_PROJECT_ROOTS;
  t.after(() => {
    if (before === undefined) delete process.env.AUTOLOOP_PROJECT_ROOTS;
    else process.env.AUTOLOOP_PROJECT_ROOTS = before;
  });
  process.env.AUTOLOOP_PROJECT_ROOTS = `${roots[0]};${roots[1]},${roots[2]}:${roots[3]}`;
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:3350', owner: 'test' }));
  assert.deepEqual(loadConsoleConfig(root).projectRoots.slice(0, 4), roots.map(p => path.resolve(p)));
});

test('Windows: rule validator runs .ts with Node, preserves argv and propagates failure', windows, t => {
  const root = scratch(t);
  const cliPath = path.join(root, 'agent-autoloop.ts');
  const draft = path.join(root, 'rules & check.json');
  writeFileSync(cliPath, `const ok: boolean = process.argv[2] === 'check'
    && process.argv[3] === ${JSON.stringify(draft)}
    && process.env.AGENT_AUTOLOOP_HOME === ${JSON.stringify(root)};
    if (!ok) { console.error('rejected draft'); process.exit(1); }`);
  defaultCheck({ root, cliPath }, draft);
  assert.throws(() => defaultCheck({ root, cliPath }, draft + '.bad'), /rejected draft/);
});

test('Windows: prefer a real executable to non-executable npm shell shims', windows, t => {
  const root = scratch(t);
  for (const file of ['codex', 'codex.cmd', 'codex.ps1']) writeFileSync(path.join(root, file), '');
  const env = { PATH: root, HOME: root };
  assert.equal(resolveExecutable('codex', env), null);
  const dir = path.join(root, 'node_modules/@openai/codex/node_modules/@openai',
    `codex-win32-${process.arch}`, 'vendor', `${process.arch === 'arm64' ? 'aarch64' : 'x86_64'}-pc-windows-msvc`, 'bin');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'codex.exe'), '');
  assert.equal(resolveExecutable('codex', env).path, path.join(dir, 'codex.exe'));
  writeFileSync(path.join(root, 'claude.exe'), '');
  assert.equal(resolveExecutable('claude', env).path, path.join(root, 'claude.exe'));
});

test('Windows launcher rejects unsafe bindings, missing credentials and conflicting ports', () => {
  const config = { url: 'http://127.0.0.1:3350', hub: { listen: '127.0.0.1:3350' },
    worker: { key: 'test' }, source: { key: 'test' }, owner: 'test' };
  assert.equal(validateLocal(config, '50761'), '3350');
  for (const value of ['0', '3350', '65536', '-1', '1234@localhost', ' 80', '80.0']) {
    assert.throws(() => validatePorts(value, '3350'));
  }
  for (const change of [{ url: 'http://localhost:3350' }, { hub: { listen: '0.0.0.0:3350' } },
    { publicHost: 'example.org' }, { owner: '' }, { source: undefined }, { worker: {} }]) {
    assert.throws(() => validateLocal({ ...config, ...change }, '50761'));
  }
});

test('Windows: POSIX-only permission hooks cannot grant full access', windows, () => {
  for (const use of ['codex', 'claude']) {
    assert.equal(nativeFullAccessCapability({ use }, { sessionAdapter: 'native' }), null);
  }
});

test('Windows: refusing to initialize an existing directory never changes its files', windows, t => {
  const root = scratch(t);
  const rules = path.join(root, 'rules.json');
  writeFileSync(rules, 'keep');
  const child = spawnSync(process.execPath, ['scripts/windows.mjs', 'install', 'codex'], {
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AGENT_AUTOLOOP_RULES: '', AGENT_AUTOLOOP_PUBLIC_URL: '' },
    windowsHide: true, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(child.status, 1);
  assert.match(child.stderr, /已有数据/);
  assert.deepEqual(readdirSync(root), ['rules.json']);
  assert.equal(readFileSync(rules, 'utf8'), 'keep');
});
