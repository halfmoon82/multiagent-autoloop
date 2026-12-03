// 回归测试：守住「npm test 指向沙箱入口」与「入口把 TMPDIR 注入子测试并清理沙箱」。
// 起因：测试夹具曾堆在系统 $TMPDIR（累计 121 万个目录、每天新增约 15 万个）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { withSandbox } from '../scripts/lib/with-sandbox.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('npm test 指向沙箱入口', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts.test, 'node scripts/run-tests.mjs');
  assert.ok(existsSync(join(root, 'scripts/run-tests.mjs')), '入口脚本应存在');
});

test('withSandbox 建在系统 tmpdir，且结束后整目录删除', async () => {
  const parent = tmpdir();
  let seen;
  const code = await withSandbox(async (dir) => {
    seen = dir;
    assert.ok(dir.startsWith(parent), `沙箱应在系统 tmpdir 下，实际 ${dir}`);
    return 0;
  });
  assert.equal(code, 0);
  assert.equal(existsSync(seen), false, '沙箱应在结束后删除');
});

// 真实跑一次入口：用最小仓库副本，确认入口确实把 TMPDIR 注入了子测试。
test('入口把 TMPDIR 注入子测试，退出后删除沙箱', () => {
  const repo = mkdtempSync(join(tmpdir(), 'entry-probe-'));
  try {
    mkdirSync(join(repo, 'scripts/lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    copyFileSync(join(root, 'scripts/run-tests.mjs'), join(repo, 'scripts/run-tests.mjs'));
    copyFileSync(join(root, 'scripts/lib/with-sandbox.mjs'), join(repo, 'scripts/lib/with-sandbox.mjs'));

    const marker = join(repo, 'seen-tmpdir.txt');
    writeFileSync(
      join(repo, 'test/tiny.test.mjs'),
      "import test from 'node:test';\n" +
        "import { writeFileSync } from 'node:fs';\n" +
        `test('record tmpdir', () => writeFileSync(${JSON.stringify(marker)}, String(process.env.TMPDIR ?? '')));\n`,
    );

    // 去掉 NODE_TEST_CONTEXT，否则子进程会被判定为「测试里再跑测试」而拒绝执行
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs')], { encoding: 'utf8', env });
    assert.equal(run.status, 0, `入口应成功退出：${run.stderr}`);

    const seen = readFileSync(marker, 'utf8');
    assert.match(seen, /autoloop-test-/, `子测试应看到沙箱 TMPDIR，实际 ${seen}`);
    assert.equal(existsSync(seen), false, '沙箱应在入口退出后删除');
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
