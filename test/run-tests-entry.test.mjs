// 回归测试：守住「npm test 指向沙箱入口」与「入口把 TMPDIR 注入子测试并清理沙箱」。
// 起因：测试夹具曾堆在系统 $TMPDIR（累计 121 万个目录、每天新增约 15 万个）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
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

test('指定测试目标只运行该文件，并支持带值选项和不存在的路径', () => {
  const repo = mkdtempSync(join(tmpdir(), 'entry 中文 space-'));
  try {
    mkdirSync(join(repo, 'scripts/lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    copyFileSync(join(root, 'scripts/run-tests.mjs'), join(repo, 'scripts/run-tests.mjs'));
    copyFileSync(join(root, 'scripts/lib/with-sandbox.mjs'), join(repo, 'scripts/lib/with-sandbox.mjs'));
    const target = 'test/目标 space.test.mjs';
    const trace = join(repo, 'executed.txt');
    const source = (name, tests) => `import test from 'node:test'; import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(trace)}, '${name}\\n'); ${tests}\n`;
    writeFileSync(join(repo, target), source('target', "test('selected', () => {}); test('other', () => {});"));
    writeFileSync(join(repo, 'test/extra.test.mjs'), source('extra', "test('extra', () => {});"));
    mkdirSync(join(repo, 'test/nested'));
    writeFileSync(join(repo, 'test/nested/extra.test.mjs'), "throw new Error('nested discovery');\n");
    const sandboxParent = join(repo, 'sandboxes'); mkdirSync(sandboxParent);
    const env = { ...process.env, TMPDIR: sandboxParent, TMP: sandboxParent, TEMP: sandboxParent }; delete env.NODE_TEST_CONTEXT;
    const run = (args, passed, executed) => {
      rmSync(trace, { force: true });
      const result = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs'), ...args], { cwd: repo, encoding: 'utf8', env });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      assert.match(result.stdout, new RegExp(`(?:#|ℹ) pass ${passed}(?:\\s|$)`));
      assert.deepEqual(readFileSync(trace, 'utf8').trim().split('\n').sort(), executed.sort(), '每个目标文件恰好执行一次');
      assert.deepEqual(readdirSync(sandboxParent), [], '成功退出后清理沙箱');
    };
    run([target], 2, ['target']);
    run([target, 'test/extra.test.mjs'], 3, ['target', 'extra']);
    run(['--test-name-pattern', 'selected', target], 1, ['target']);
    run(['--test-name-pattern=selected', target], 1, ['target']);
    run(['--', target], 2, ['target']);
    run([], 3, ['target', 'extra']);
    // Node 把没有匹配子测试的 extra 文件计作一项文件级成功。
    run(['--test-name-pattern', 'selected'], 2, ['target', 'extra']);
    run(['--test-coverage-lines', '80'], 3, ['target', 'extra']);
    const missing = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs'), 'test/missing.test.mjs'], { cwd: repo, encoding: 'utf8', env });
    const direct = spawnSync(process.execPath, ['--test', 'test/missing.test.mjs'], { cwd: repo, encoding: 'utf8', env });
    assert.notEqual(missing.status, 0);
    assert.equal(missing.status, direct.status, '不存在的路径原样返回 node --test 退出码');
    assert.deepEqual(readdirSync(sandboxParent), [], '失败退出后也清理沙箱');
  } finally { rmSync(repo, { recursive: true, force: true }); }
});
