import test from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { lockDigest } from '../src/dag-deps.mjs';
import { prepareWorktreeDeps } from '../scripts/worktree-deps.mjs';

function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'deps 空格-'));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const root = join(home, '.worktrees', 'review');
  const target = join(root, 'node_modules');
  const pkg = JSON.stringify({ dependencies: { demo: '1.0.0' } });
  const lock = JSON.stringify({ packages: { '': JSON.parse(pkg), 'node_modules/demo': { version: '1.0.0' } } });
  const cache = join(home, 'dag-deps', lockDigest(lock));
  const source = join(cache, 'node_modules');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, '.git'), 'gitdir: ../example');
  mkdirSync(join(source, 'demo'), { recursive: true });
  for (const dir of [root, cache]) {
    writeFileSync(join(dir, 'package.json'), pkg);
    writeFileSync(join(dir, 'package-lock.json'), lock);
  }
  writeFileSync(join(source, '.package-lock.json'), lock);
  writeFileSync(join(source, 'demo/index.js'), 'original');
  const copy = (from, to) => cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  const run = (opts = {}) => prepareWorktreeDeps(root, { home, platform: 'darwin', copy, ...opts });
  return { home, root, target, source, cache, run };
}

test('新工作树复用同锁缓存，写入互相隔离，再次执行保留改动', t => {
  const { target, source, run } = setup(t);
  assert.equal(run(), 'cloned');
  const file = join(target, 'demo/index.js');
  assert.equal(readFileSync(file, 'utf8'), 'original');
  writeFileSync(file, 'edited');
  assert.equal(run(), 'existing');
  assert.equal(readFileSync(file, 'utf8'), 'edited');
  assert.equal(readFileSync(join(source, 'demo/index.js'), 'utf8'), 'original');
});

test('仅准备 Mac 独立工作树，已有目录及断开的链接均不覆盖', t => {
  const { root, target, run } = setup(t);
  assert.equal(run({ platform: 'linux' }), 'skip');
  rmSync(join(root, '.git'));
  assert.equal(run(), 'skip');
  writeFileSync(join(root, '.git'), 'gitdir: ../example');
  symlinkSync('missing', target, 'dir');
  assert.equal(run(), 'existing');
  assert.ok(lstatSync(target).isSymbolicLink());
});

test('缓存锁文件、清单或已安装的依赖不匹配时不接入', t => {
  const { target, cache, source, run } = setup(t);
  for (const file of ['package-lock.json', 'package.json', 'node_modules/.package-lock.json']) {
    const path = join(cache, file);
    const before = readFileSync(path);
    writeFileSync(path, '{}');
    assert.throws(() => run(), /npm ci/);
    assert.ok(!existsSync(target));
    writeFileSync(path, before);
  }
  rmSync(join(source, 'demo'), { recursive: true });
  assert.throws(() => run(), /npm ci/);
  assert.ok(!existsSync(target));
});

test('复制失败不残留半份依赖，竞争写入不覆盖另一方', t => {
  const { root, target, run } = setup(t);
  const before = readdirSync(root);
  assert.throws(() => run({ copy(_, to) { mkdirSync(to); throw new Error('disk full'); } }), /disk full/);
  assert.deepEqual(readdirSync(root), before);
  assert.equal(run({ copy(_, to) { mkdirSync(to); mkdirSync(target); writeFileSync(join(target, 'other'), '1'); } }), 'existing');
  assert.deepEqual(readdirSync(target), ['other']);
});

test('macOS 实际克隆保留相对链接与独立文件', { skip: process.platform !== 'darwin' }, t => {
  const { source, target, run } = setup(t);
  symlinkSync('demo/index.js', join(source, 'bin'));
  assert.equal(run({ copy: undefined }), 'cloned');
  assert.ok(lstatSync(join(target, 'bin')).isSymbolicLink());
  writeFileSync(join(target, 'bin'), 'local');
  assert.equal(readFileSync(join(source, 'bin'), 'utf8'), 'original');
});

test('拒绝指向缓存外的依赖链接，复制后不暴露半成品', t => {
  const { source, target, run } = setup(t);
  symlinkSync('../package.json', join(source, 'escape'));
  assert.throws(() => run(), /越出工作树|ENOENT/);
  assert.ok(!existsSync(target));
});

test('macOS 真实测试入口在启动子测试之前准备依赖，CI 不接入', { skip: process.platform !== 'darwin' }, t => {
  const { home, root, target } = setup(t);
  for (const file of ['scripts/run-tests.mjs', 'scripts/lib/with-sandbox.mjs', 'scripts/worktree-deps.mjs', 'src/dag-deps.mjs']) {
    cpSync(new URL('../' + file, import.meta.url), join(root, file));
  }
  writeFileSync(join(root, 'probe.test.mjs'),
    "import { existsSync } from 'node:fs'; import assert from 'node:assert/strict';\n" +
    "assert.equal(existsSync('node_modules/demo/index.js'), !process.env.CI);\n");
  for (const CI of ['true', '']) {
    const env = { ...process.env, CI, AGENT_AUTOLOOP_HOME: home };
    delete env.NODE_TEST_CONTEXT;
    const result = spawnSync(process.execPath, ['scripts/run-tests.mjs', 'probe.test.mjs'], { cwd: root, env, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(existsSync(target), !CI);
  }
});
