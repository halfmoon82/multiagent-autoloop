// git-safe：树构造的安全边界——跳过根外依赖软链，但不静默吞掉真实改动。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildWorktreeTree, defaultGit, restoreWorktree, worktreeChanges } from '../src/git-safe.mjs';
import { makeRepo, sh } from './helpers-git.mjs';

const setup = () => {
  const base = makeRepo();
  const cwd = path.join(base.base, 'wt');
  sh(base.project, 'worktree', 'add', '-q', '-b', 'wt-branch', cwd, 'HEAD');
  mkdirSync(path.join(cwd, 'src'), { recursive: true });
  return { ...base, cwd };
};

test('buildWorktreeTree：未跟踪且指向根外的 node_modules 软链跳过，正常文件照常入树', async () => {
  const t = setup();
  try {
    const external = mkdtempSync(path.join(tmpdir(), 'gs-external-nm-'));
    try {
      writeFileSync(path.join(t.cwd, 'src', 'a.mjs'), 'export const a = 1;\n');
      symlinkSync(external, path.join(t.cwd, 'node_modules'), 'dir');
      const result = await buildWorktreeTree({ git: defaultGit, cwd: t.cwd, base: 'HEAD' });
      assert.equal(result.skipped.includes('node_modules'), true, 'skipped 含 node_modules');
      assert.equal(result.entries.find(e => e.file === 'node_modules')?.skipped, true, 'entries 标出 skipped');
      assert.equal(result.entries.find(e => e.file === 'src/a.mjs')?.skipped, undefined, '正常文件未标 skipped');
      assert.match((result.warnings || []).join('\n'), /node_modules/, 'warnings 可汇报');
      const treeFiles = sh(t.cwd, 'ls-tree', '-r', '--name-only', result.tree).split('\n').filter(Boolean);
      assert.equal(treeFiles.includes('src/a.mjs'), true, '正常文件入树');
      assert.equal(treeFiles.includes('node_modules'), false, '树里没有 node_modules');
    } finally { rmSync(external, { recursive: true, force: true }); }
  } finally { rmSync(t.base, { recursive: true, force: true }); }
});

test('buildWorktreeTree：工作区内部软链仍抛错', async () => {
  const t = setup();
  try {
    writeFileSync(path.join(t.cwd, 'src', 'a.mjs'), 'x\n');
    writeFileSync(path.join(t.cwd, 'target.txt'), 'inside\n');
    symlinkSync(path.join(t.cwd, 'target.txt'), path.join(t.cwd, 'link-in'));
    await assert.rejects(buildWorktreeTree({ git: defaultGit, cwd: t.cwd, base: 'HEAD' }), /符号链接|文件类型|暂不支持/);
  } finally { rmSync(t.base, { recursive: true, force: true }); }
});

test('buildWorktreeTree：已跟踪文件改成软链仍抛错，不静默吞掉真实改动', async () => {
  const t = setup();
  try {
    writeFileSync(path.join(t.cwd, 'src', 'a.mjs'), 'x\n');
    sh(t.cwd, 'add', '-A'); sh(t.cwd, 'commit', '-qm', 'init wt');
    const external = mkdtempSync(path.join(tmpdir(), 'gs-external-track-'));
    try {
      rmSync(path.join(t.cwd, 'src', 'a.mjs'));
      symlinkSync(external, path.join(t.cwd, 'src', 'a.mjs'), 'dir');
      await assert.rejects(buildWorktreeTree({ git: defaultGit, cwd: t.cwd, base: 'HEAD' }), /符号链接|文件类型|暂不支持/);
    } finally { rmSync(external, { recursive: true, force: true }); }
  } finally { rmSync(t.base, { recursive: true, force: true }); }
});

test('worktreeChanges：多文件批量 hash-object，不按文件逐个起子进程且结果准确', async () => {
  const t = setup();
  try {
    for (let i = 0; i < 205; i += 1) writeFileSync(path.join(t.cwd, 'src', `bulk-${i}.txt`), `v1-${i}\n`);
    sh(t.cwd, 'add', '-A'); sh(t.cwd, 'commit', '-qm', 'add bulk files');
    writeFileSync(path.join(t.cwd, 'src', 'bulk-3.txt'), 'v2-3\n');
    writeFileSync(path.join(t.cwd, 'src', 'bulk-204.txt'), 'v2-204\n');
    writeFileSync(path.join(t.cwd, 'src', 'untracked-new.txt'), 'new\n');
    let hashCalls = 0;
    let maxBatch = 0;
    const countingGit = async (cwd, args, opts) => {
      if (args[0] === 'hash-object') {
        hashCalls += 1;
        maxBatch = Math.max(maxBatch, args.filter(a => !a.startsWith('-') && a !== 'hash-object').length);
      }
      return defaultGit(cwd, args, opts);
    };
    const changes = (await worktreeChanges({ git: countingGit, cwd: t.cwd, base: 'HEAD' })).sort();
    assert.deepEqual(changes, ['src/bulk-204.txt', 'src/bulk-3.txt', 'src/untracked-new.txt'].sort());
    assert.equal(hashCalls <= 2, true, `205 个待核对文件应最多分 2 批哈希，实际调用 ${hashCalls} 次`);
    assert.equal(maxBatch <= 200, true, `单批文件数不得超过 200，实际 ${maxBatch}`);
  } finally { rmSync(t.base, { recursive: true, force: true }); }
});

test('restoreWorktree：批量还原多文件（含空文件、可执行权限、二进制、软链与中文路径），不逐文件起 cat-file', async () => {
  const t = setup();
  try {
    mkdirSync(path.join(t.cwd, 'sub', '中文目录'), { recursive: true });
    for (let i = 0; i < 650; i += 1) {
      writeFileSync(path.join(t.cwd, 'src', `item-${i}.txt`), `content-${i}\n`);
    }
    writeFileSync(path.join(t.cwd, 'src', 'empty.bin'), Buffer.alloc(0));
    const bin = Buffer.from([0x00, 0x0a, 0xff, 0x1b, 0x52, 0x49, 0x46, 0x46, 0x00]);
    writeFileSync(path.join(t.cwd, 'sub', '中文目录', 'audio.wav'), bin);
    writeFileSync(path.join(t.cwd, 'sub', 'run.sh'), '#!/bin/sh\necho ok\n');
    chmodSync(path.join(t.cwd, 'sub', 'run.sh'), 0o755);
    symlinkSync('item-0.txt', path.join(t.cwd, 'src', 'link.txt'));
    sh(t.cwd, 'add', '-A');
    sh(t.cwd, 'commit', '-qm', 'bulk restore fixture');

    rmSync(path.join(t.cwd, 'src'), { recursive: true, force: true });
    rmSync(path.join(t.cwd, 'sub'), { recursive: true, force: true });
    writeFileSync(path.join(t.cwd, 'stray.txt'), 'remove me\n');

    let gitCalls = 0;
    const countingGit = async (cwd, args, opts) => {
      gitCalls += 1;
      return defaultGit(cwd, args, opts);
    };
    const t0 = Date.now();
    await restoreWorktree({ git: countingGit, cwd: t.cwd, commit: 'HEAD' });
    const elapsedMs = Date.now() - t0;

    assert.equal(gitCalls <= 4, true, `650+ 文件还原只应调用有限几次 git（实际 ${gitCalls}）`);
    assert.equal(readFileSync(path.join(t.cwd, 'src', 'item-0.txt'), 'utf8'), 'content-0\n');
    assert.equal(readFileSync(path.join(t.cwd, 'src', 'item-649.txt'), 'utf8'), 'content-649\n');
    assert.equal(readFileSync(path.join(t.cwd, 'src', 'empty.bin')).length, 0);
    assert.deepEqual(readFileSync(path.join(t.cwd, 'sub', '中文目录', 'audio.wav')), bin);
    assert.equal((lstatSync(path.join(t.cwd, 'sub', 'run.sh')).mode & 0o111) !== 0, true, '保留可执行权限');
    assert.equal(lstatSync(path.join(t.cwd, 'src', 'link.txt')).isSymbolicLink(), true, '保留软链');
    assert.equal(readlinkSync(path.join(t.cwd, 'src', 'link.txt')), 'item-0.txt');
    assert.equal(lstatSync(path.join(t.cwd, 'stray.txt'), { throwIfNoEntry: false }), undefined, '多余未忽略文件应清除');
    assert.equal(elapsedMs < 10000, true, `批量还原 650+ 文件耗时异常：${elapsedMs}ms`);
  } finally { rmSync(t.base, { recursive: true, force: true }); }
});
