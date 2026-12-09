import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPrecheck } from '../src/precheck.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(repo, 'scripts/precheck.mjs');
const guarded = '源 码.py';
const entry = {
  id: 'guard-behavior', date: '2026-12-09', type: 'fix', title: 'Guard behavior',
  summary: 'Keep the regression fixed', files: [guarded], status: 'active',
  regressionTest: 'tests/test_guard.py',
};
function git(root, ...args) {
  const out = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr || out.stdout);
  return out.stdout.trim();
}
function project(t, { ledger = true } = {}) {
  const root = mkdtempSync(path.join(repo, '.precheck-中文 空格-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, 'init', '--quiet');
  if (ledger) {
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'docs/fix-ledger.jsonl'), JSON.stringify(entry) + '\n');
  }
  writeFileSync(path.join(root, guarded), 'answer = 1\n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'baseline');
  return root;
}
function invoke(root, ...args) {
  const out = spawnSync(process.execPath, [cli, '--root', root, '--json', ...args], { cwd: repo, encoding: 'utf8' });
  return { ...out, result: JSON.parse(out.stdout) };
}

test('non-Node repository with no ledger passes from a Chinese/space path', t => {
  const root = project(t, { ledger: false });
  writeFileSync(path.join(root, guarded), 'answer = 2\n');
  const out = invoke(root);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(out.result.ledger.verdict, 'no-ledger');
  assert.deepEqual(out.result.files, [guarded]);
});

test('without a PR body, ledger touches only advise regression tests; empty body enforces waivers', t => {
  const root = project(t);
  writeFileSync(path.join(root, guarded), 'answer = 2\n');
  const result = runPrecheck({ root });
  assert.equal(result.exitCode, 0);
  assert.equal(result.ledger.verdict, 'blocked');
  assert.deepEqual(result.regressionTests, [{ id: entry.id, file: entry.regressionTest }]);
  assert.equal(invoke(root, '--body', '').status, 3);
  const waived = invoke(root, '--body', 'ledger-waiver: guard-behavior Regression checked');
  assert.equal(waived.status, 0);
  assert.equal(waived.result.ledger.verdict, 'waived');
  assert.equal(invoke(root, '--body', 'ledger-waiver: guard-behavior').status, 3);
});

test('clean repositories do not report all active ledger entries as touched', t => {
  const root = project(t);
  const result = runPrecheck({ root, description: '' });
  assert.equal(result.exitCode, 0);
  assert.equal(result.ledger.verdict, 'clear');
  assert.deepEqual(result.ledger.touched, []);
  assert.deepEqual(result.regressionTests, []);
});

test('staged whitespace is checked even when the working tree reverses it', t => {
  const root = project(t, { ledger: false });
  writeFileSync(path.join(root, guarded), 'answer = 2  \n');
  git(root, 'add', '.');
  writeFileSync(path.join(root, guarded), 'answer = 1\n');
  const out = invoke(root);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /trailing whitespace/);
});

test('unstaged conflict markers are rejected even without a ledger', t => {
  const root = project(t, { ledger: false });
  writeFileSync(path.join(root, guarded), '<<<<<<< ours\nanswer = 2\n=======\nanswer = 3\n>>>>>>> theirs\n');
  const out = invoke(root);
  assert.equal(out.status, 1);
  assert.match(out.stdout, /conflict marker/);
});

test('base includes committed changes and cannot be hidden by a working-tree reversal', t => {
  const root = project(t);
  const base = git(root, 'rev-parse', 'HEAD');
  writeFileSync(path.join(root, guarded), 'answer = 2  \n');
  git(root, 'add', '.');
  git(root, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=/dev/null', 'commit', '--quiet', '-m', 'change');
  writeFileSync(path.join(root, guarded), 'answer = 1\n');
  const out = invoke(root, '--base', base, '--body', '');
  assert.equal(out.status, 1);
  assert.match(out.stdout, /trailing whitespace/);
  assert.equal(out.result.ledger.verdict, 'blocked');
  assert.ok(out.result.files.includes(guarded));
});

test('both rename paths and untracked guarded paths participate in ledger review', t => {
  const root = project(t);
  git(root, 'mv', guarded, 'renamed.py');
  assert.equal(runPrecheck({ root, description: '' }).ledger.verdict, 'blocked');
  const untracked = project(t);
  writeFileSync(path.join(untracked, 'docs/fix-ledger.jsonl'), JSON.stringify({ ...entry, files: ['new.py'] }) + '\n');
  writeFileSync(path.join(untracked, 'new.py'), 'answer = 3\n');
  assert.equal(runPrecheck({ root: untracked, description: '' }).exitCode, 3);
});

test('body-file and default cwd work; malformed arguments and bad refs fail readably', t => {
  const root = project(t);
  writeFileSync(path.join(root, guarded), 'answer = 2\n');
  writeFileSync(path.join(root, 'body.txt'), 'ledger-waiver: guard-behavior Regression checked\n');
  const out = spawnSync(process.execPath, [cli, '--body-file', 'body.txt', '--json'], { cwd: root, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(out.stdout).ledger.verdict, 'waived');
  assert.equal(invoke(root, '--base', 'missing-ref').status, 1);
  for (const args of [['--unknown'], ['--body'], ['--body', '', '--body-file', 'body.txt'], ['--body-file', 'missing']]) {
    const bad = spawnSync(process.execPath, [cli, ...args], { cwd: root, encoding: 'utf8' });
    assert.notEqual(bad.status, 0);
    assert.doesNotMatch(bad.stderr, /\n\s+at /);
  }
});

test('a non-repository or missing project fails instead of reporting no-ledger success', t => {
  const root = project(t);
  assert.equal(runPrecheck({ root: path.join(root, 'missing') }).exitCode, 1);
});
