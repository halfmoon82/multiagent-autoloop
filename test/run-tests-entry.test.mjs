// 回归测试：守住「npm test 指向沙箱入口」与「沙箱在系统 tmpdir 且跑完删除」。
// 起因：测试夹具曾堆在系统 $TMPDIR（累计 121 万个目录、每天新增约 15 万个）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { withSandbox } from '../scripts/lib/test-sandbox.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('npm test 指向沙箱入口', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  assert.ok(existsSync(join(root, 'scripts/run-tests.mjs')), '入口脚本应存在');
});

test('沙箱建在系统 tmpdir，且结束后整目录删除', async () => {
  const parent = resolve(tmpdir());
  let seen;
  const code = await withSandbox(async (dir) => {
    seen = dir;
    assert.ok(dir.startsWith(parent), `沙箱应在系统 tmpdir 下，实际 ${dir}`);
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.env.TMPDIR))'], {
      env: { ...process.env, TMPDIR: dir },
      encoding: 'utf8',
    });
    assert.equal(child.stdout, dir, '子进程应继承沙箱 TMPDIR');
    return 0;
  });
  assert.equal(code, 0);
  assert.equal(existsSync(seen), false, '沙箱应在结束后删除');
});
