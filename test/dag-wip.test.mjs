// WIP 精确保留（refs/dag-wip）与 slot-release 还原：含新文件可找回，不丢改动。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, rmSync } from 'node:fs';
import { createSlotRuntime } from '../src/dag-slots.mjs';
import { saveWip, releaseSlotWorktree, wipRef } from '../src/dag-wip.mjs';
import { makeRepo, sh } from './helpers-git.mjs';

const boot = async () => {
  const { project } = makeRepo();
  const rt = createSlotRuntime({ project, runId: 'run1' });
  await rt.ensureSlots();
  await rt.prepare({ slot: 1, nodeId: 'a', branch: 'feat/a', base: 'main' });
  const dir = rt.slotPath(1);
  writeFileSync(path.join(dir, 'README.md'), 'changed\n');
  writeFileSync(path.join(dir, 'new-file.txt'), 'brand new\n');
  return { project, rt, dir };
};

test('saveWip 保存含新文件的完整 WIP，不改动槽位工作区，ref 精确可找回', async () => {
  const { project, rt, dir } = await boot();
  const ref = await saveWip(rt, { slot: 1, nodeId: 'a', attempt: 2 });
  assert.equal(ref, wipRef('run1', 'a', 2));
  assert.match(ref, /^refs\/dag-wip\/run1\/a\/2$/);
  assert.equal(readFileSync(path.join(dir, 'new-file.txt'), 'utf8'), 'brand new\n'); // 保存不动工作区
  assert.equal(sh(project, 'show', `${ref}:new-file.txt`), 'brand new');
  assert.equal(sh(project, 'show', `${ref}:README.md`), 'changed');
  assert.equal(sh(project, 'rev-parse', `${ref}^`), sh(dir, 'rev-parse', 'HEAD'));
  // 不污染真实索引/分支历史
  assert.match(sh(dir, 'status', '--porcelain'), /new-file\.txt/);
});

test('saveWip 对干净槽位返回 null 且不建 ref', async () => {
  const { project, rt, dir } = await boot();
  sh(dir, 'checkout', '-q', '--', '.'); sh(dir, 'clean', '-fdq');
  assert.equal(await saveWip(rt, { slot: 1, nodeId: 'a', attempt: 1 }), null);
  assert.equal(sh(project, 'for-each-ref', 'refs/dag-wip'), '');
});

test('releaseSlotWorktree：先存 WIP，核验后还原并清理；新文件仍可从 ref 找回', async () => {
  const { project, rt, dir } = await boot();
  const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
  assert.match(out.wipRef, /dag-wip/);
  assert.equal(sh(dir, 'status', '--porcelain'), '');
  assert.ok(!existsSync(path.join(dir, 'new-file.txt')));
  assert.equal(sh(project, 'show', `${out.wipRef}:new-file.txt`), 'brand new');
  assert.equal(rt.loadState()[1], undefined); // 槽位已释放
  // 释放后另一节点可 prepare
  await rt.prepare({ slot: 1, nodeId: 'b', branch: 'feat/b', base: 'main' });
});

test('releaseSlotWorktree 在 WIP 保存失败时不清理工作区（fail closed）', async () => {
  const { rt, dir } = await boot();
  const broken = { ...rt, git: async (cwd, args, o) => { if (args[0] === 'update-ref') throw new Error('boom'); return rt.git(cwd, args, o); } };
  await assert.rejects(releaseSlotWorktree(broken, { slot: 1, nodeId: 'a', attempt: 1 }), /boom|失败/);
  assert.equal(readFileSync(path.join(dir, 'new-file.txt'), 'utf8'), 'brand new\n');
});

test('saveWip does not execute Git clean filters configured by worker', async () => {
  const { rt, dir } = await boot();
  const marker = path.join(tmpdir(), `wip-filter-${process.pid}.txt`);
  const script = path.join(tmpdir(), `wip-filter-${process.pid}.sh`);
  writeFileSync(script, `#!/bin/sh\nprintf 'filter-ran\\n' > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  mkdirSync(path.join(rt.project, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(rt.project, '.git', 'info', 'attributes'), '*.txt filter=bad\n');
  sh(rt.project, 'config', 'filter.bad.clean', script);
  try {
    const ref = await saveWip(rt, { slot: 1, nodeId: 'a', attempt: 1 });
    assert.ok(ref);
    assert.equal(existsSync(marker), false, 'WIP 不得执行 clean filter');
  } finally { rmSync(marker, { force: true }); rmSync(script, { force: true }); }
});

test('slot restore does not execute Git smudge filters', async () => {
  const { rt, dir } = await boot();
  const marker = path.join(tmpdir(), `restore-smudge-${process.pid}.txt`);
  const script = path.join(tmpdir(), `restore-smudge-${process.pid}.sh`);
  writeFileSync(script, `#!/bin/sh\nprintf 'smudge-ran\\n' > ${JSON.stringify(marker)}\n`, { mode: 0o755 });
  mkdirSync(path.join(rt.project, '.git', 'info'), { recursive: true });
  writeFileSync(path.join(rt.project, '.git', 'info', 'attributes'), '*.md filter=bad\n');
  sh(rt.project, 'config', 'filter.bad.smudge', script);
  try {
    writeFileSync(path.join(dir, 'README.md'), 'changed\n');
    await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
    assert.equal(existsSync(marker), false, 'restore 不得执行 smudge filter');
  } finally { rmSync(marker, { force: true }); rmSync(script, { force: true }); }
});

const ignoreProjects = rt => {
  mkdirSync(path.join(rt.gitDir, 'info'), { recursive: true });
  writeFileSync(path.join(rt.gitDir, 'info', 'exclude'), 'projects/\nnode_modules\n__pycache__/\n.venv/\n');
};
const writeArtifacts = dir => {
  mkdirSync(path.join(dir, 'projects', 'demo'), { recursive: true });
  writeFileSync(path.join(dir, 'projects', 'demo', 'film.mp4'), 'paid film');
  writeFileSync(path.join(dir, 'projects', 'demo', 'cost.jsonl'), 'ledger');
};
const keptFiles = (rt, nodeId) => {
  const base = path.join(rt.gitDir, 'dag-kept', 'run1', nodeId);
  return existsSync(base) ? readdirSync(base).map(name => path.join(base, name)) : [];
};

test('清槽：不进 WIP 的忽略产物移到保留目录，可再生缓存照常删', async () => {
  const { rt, dir } = await boot();
  ignoreProjects(rt);
  writeArtifacts(dir);
  const shared = mkdtempSync(path.join(tmpdir(), 'wip-shared-deps-'));
  symlinkSync(shared, path.join(dir, 'node_modules'), 'dir');
  mkdirSync(path.join(dir, '__pycache__'));
  writeFileSync(path.join(dir, '__pycache__', 'x.pyc'), 'x');
  mkdirSync(path.join(dir, '.venv'));
  writeFileSync(path.join(dir, '.venv', 'pyvenv.cfg'), 'x');
  const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 3 });
  const [kept] = keptFiles(rt, 'a');
  assert.equal(out.keptDir, kept);
  assert.match(path.basename(kept), /^3-/);
  assert.equal(readFileSync(path.join(kept, 'projects', 'demo', 'film.mp4'), 'utf8'), 'paid film');
  assert.equal(readFileSync(path.join(kept, 'projects', 'demo', 'cost.jsonl'), 'utf8'), 'ledger');
  assert.deepEqual(readdirSync(kept), ['projects']);
  assert.deepEqual(readdirSync(dir).filter(name => ['projects', 'node_modules', '__pycache__', '.venv'].includes(name)), []);
  assert.ok(existsSync(shared));
  rmSync(shared, { recursive: true, force: true });
});

test('只剩忽略文件（无 WIP）的槽位：release 与换节点 prepare 都不丢产物', async () => {
  const { rt, dir } = await boot();
  ignoreProjects(rt);
  sh(dir, 'checkout', '-q', '--', '.'); sh(dir, 'clean', '-fdq');
  writeArtifacts(dir);
  const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
  assert.equal(out.wipRef, null);
  assert.equal(readFileSync(path.join(out.keptDir, 'projects', 'demo', 'film.mp4'), 'utf8'), 'paid film');
  writeArtifacts(dir);
  await rt.prepare({ slot: 1, nodeId: 'b', branch: 'feat/b', base: 'main' });
  const [kept] = keptFiles(rt, 'prepare-b');
  assert.equal(readFileSync(path.join(kept, 'projects', 'demo', 'film.mp4'), 'utf8'), 'paid film');
});

test('removeSlots 回收槽位前同样保留忽略产物', async () => {
  const { rt, dir } = await boot();
  ignoreProjects(rt);
  sh(dir, 'checkout', '-q', '--', '.'); sh(dir, 'clean', '-fdq');
  writeArtifacts(dir);
  await rt.removeSlots();
  assert.ok(!existsSync(dir));
  const [kept] = keptFiles(rt, 'remove');
  assert.equal(readFileSync(path.join(kept, 'projects', 'demo', 'cost.jsonl'), 'utf8'), 'ledger');
});

test('忽略产物移不走时 fail closed，工作区原样保留', async () => {
  const { rt, dir } = await boot();
  ignoreProjects(rt);
  writeArtifacts(dir);
  writeFileSync(path.join(rt.gitDir, 'dag-kept'), 'not a directory');
  await assert.rejects(releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 }));
  assert.equal(readFileSync(path.join(dir, 'projects', 'demo', 'film.mp4'), 'utf8'), 'paid film');
  assert.equal(readFileSync(path.join(dir, 'new-file.txt'), 'utf8'), 'brand new\n');
});

test('只读目录不会导致清到一半', async () => {
  const { rt, dir } = await boot();
  ignoreProjects(rt);
  writeArtifacts(dir);
  const locked = [path.join(dir, 'assets'), path.join(dir, 'projects', 'demo'), path.join(dir, 'projects')];
  mkdirSync(locked[0]);
  writeFileSync(path.join(locked[0], 'copy.bin'), 'copy', { mode: 0o444 });
  for (const item of locked) chmodSync(item, 0o555);
  try {
    const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
    assert.equal(sh(dir, 'status', '--porcelain'), '');
    assert.ok(!existsSync(locked[0]));
    assert.equal(readFileSync(path.join(out.keptDir, 'projects', 'demo', 'film.mp4'), 'utf8'), 'paid film');
  } finally { for (const item of locked) if (existsSync(item)) chmodSync(item, 0o755); }
});

test('清理失败后的重试不覆盖已有的完好 WIP 存档', async () => {
  const { project, rt, dir } = await boot();
  const first = await saveWip(rt, { slot: 1, nodeId: 'a', attempt: 1 });
  const good = sh(project, 'rev-parse', first);
  assert.equal(await saveWip(rt, { slot: 1, nodeId: 'a', attempt: 1 }), first); // 同状态复用
  rmSync(path.join(dir, 'new-file.txt')); // 模拟清到一半
  const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
  assert.notEqual(out.wipRef, first);
  assert.equal(sh(project, 'rev-parse', first), good);
  assert.equal(sh(project, 'show', `${first}:new-file.txt`), 'brand new');
  assert.equal(sh(project, 'show', `${out.wipRef}:README.md`), 'changed');
  await rt.prepare({ slot: 1, nodeId: 'b', branch: 'feat/b', base: 'main' });
});

test('未忽略的指向工作区外符号链接跳过不报 WIP_INCOMPLETE，清槽不删外部目标', async () => {
  const { project, rt, dir } = await boot();
  const external = mkdtempSync(path.join(tmpdir(), 'wip-ext-symlink-'));
  try {
    writeFileSync(path.join(external, 'keep.wav'), 'audio');
    mkdirSync(path.join(dir, 'data'), { recursive: true });
    symlinkSync(external, path.join(dir, 'data', 'clips_ext'), 'dir');
    writeFileSync(path.join(dir, '中文文件.txt'), 'utf8');
    const out = await releaseSlotWorktree(rt, { slot: 1, nodeId: 'a', attempt: 1 });
    assert.match(out.wipRef, /dag-wip/);
    assert.equal(sh(dir, 'status', '--porcelain'), '');
    assert.equal(existsSync(path.join(dir, 'data', 'clips_ext')), false);
    assert.equal(readFileSync(path.join(external, 'keep.wav'), 'utf8'), 'audio');
    assert.equal(sh(project, 'show', `${out.wipRef}:new-file.txt`), 'brand new');
    assert.equal(sh(project, 'show', `${out.wipRef}:中文文件.txt`), 'utf8');
    await rt.prepare({ slot: 1, nodeId: 'b', branch: 'feat/b', base: 'main' });
    // 仅剩根外符号链接时，清槽同样安全移除符号链接并恢复干净槽位
    const dirB = rt.slotPath(1);
    mkdirSync(path.join(dirB, 'data'), { recursive: true });
    symlinkSync(external, path.join(dirB, 'data', 'only_ext'), 'dir');
    await releaseSlotWorktree(rt, { slot: 1, nodeId: 'b', attempt: 1 });
    assert.equal(sh(dirB, 'status', '--porcelain'), '');
    assert.equal(readFileSync(path.join(external, 'keep.wav'), 'utf8'), 'audio');
  } finally {
    rmSync(external, { recursive: true, force: true });
  }
});
