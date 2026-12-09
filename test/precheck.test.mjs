import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';

const cli = path.resolve('scripts/precheck.mjs');
test('precheck handles external repositories, ledger waivers and whitespace', () => {
  const root = mkdtempSync(path.resolve('test/precheck-中文 空格-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const run = (...args) => spawnSync(process.execPath, [cli, '--root', root, '--json', ...args], { encoding: 'utf8' });
  try {
    git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    writeFileSync(path.join(root, 'file.txt'), 'ok\n'); git('add', '.'); git('commit', '-m', 'base');
    writeFileSync(path.join(root, 'file.txt'), 'changed\n');
    const noLedger = run();
    assert.equal(noLedger.status, 0);
    assert.equal(JSON.parse(noLedger.stdout).ledger.verdict, 'no-ledger');
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'docs/fix-ledger.jsonl'), JSON.stringify({ id:'guard', date:'2026-12-01', type:'fix', title:'guard', summary:'guard', status:'active', files:['file.txt'], regressionTest:'test/a' }) + '\n');
    assert.equal(run().status, 0, 'without a PR description, ledger touches are advisory');
    assert.equal(run('--body', 'description').status, 1);
    assert.equal(run('--body', 'ledger-waiver: guard').status, 1);
    const waived = run('--body', 'ledger-waiver: guard reason');
    assert.equal(waived.status, 0);
    assert.equal(JSON.parse(waived.stdout).ledger.touched[0].regressionTest, 'test/a');
    git('add', 'file.txt');
    writeFileSync(path.join(root, 'file.txt'), 'ok\n');
    assert.equal(run('--body', 'description').status, 1, 'staged change remains subject to ledger even if worktree reverses it');
    writeFileSync(path.join(root, 'file.txt'), 'bad \n');
    assert.equal(run().status, 1);
  } finally { rmSync(root, { recursive:true, force:true }); }
});

test('precheck checks committed changes, staged renames and an empty diff', () => {
  const root = mkdtempSync(path.resolve('test/precheck-history-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' });
  const run = (...args) => spawnSync(process.execPath, [cli, '--root', root, '--json', ...args], { encoding: 'utf8' });
  try {
    git('init'); git('config', 'user.email', 'test@example.invalid'); git('config', 'user.name', 'Test');
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'guarded.txt'), 'original\n');
    writeFileSync(path.join(root, 'docs/fix-ledger.jsonl'), JSON.stringify({ id: 'rename-guard', date: '2026-12-01', type: 'fix', title: 'guard', summary: 'guard', status: 'active', files: ['guarded.txt'], regressionTest: 'tests/regression.py' }) + '\n');
    git('add', '.'); git('commit', '-m', 'base');
    assert.equal(JSON.parse(run('--body', 'unchanged').stdout).ledger.verdict, 'clear');
    renameSync(path.join(root, 'guarded.txt'), path.join(root, 'renamed.txt'));
    git('add', '.');
    assert.equal(run('--body', 'rename').status, 1, 'the original guarded path must still be checked');
    git('commit', '-m', 'rename');
    assert.equal(run('--base', 'HEAD~1', '--body', 'rename').status, 1);
    const body = path.join(root, 'pr description.txt');
    writeFileSync(body, 'ledger-waiver: rename-guard moved without changing behavior\n');
    assert.equal(run('--base', 'HEAD~1', '--body-file', body).status, 0);
    writeFileSync(path.join(root, 'renamed.txt'), 'bad \n');
    git('add', '.'); git('commit', '-m', 'whitespace');
    const whitespace = run('--base', 'HEAD~1');
    assert.equal(whitespace.status, 1);
    assert.match(JSON.parse(whitespace.stdout).errors.join('\n'), /trailing whitespace/);
    assert.equal(run('--base', 'missing-ref').status, 1);
    assert.equal(run('--unknown').status, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
