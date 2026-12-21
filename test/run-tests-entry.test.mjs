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

test('入口区分 runner 选项和位置目标，目标只跑一次且失败也清理沙箱', async (t) => {
  const repo = mkdtempSync(join(tmpdir(), 'entry-中文 空格-'));
  try {
    mkdirSync(join(repo, 'scripts/lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    copyFileSync(join(root, 'scripts/run-tests.mjs'), join(repo, 'scripts/run-tests.mjs'));
    copyFileSync(join(root, 'scripts/lib/with-sandbox.mjs'), join(repo, 'scripts/lib/with-sandbox.mjs'));
    const marker = join(repo, 'executions.jsonl');
    for (const name of ['目标 空格', 'other']) {
      writeFileSync(join(repo, `test/${name}.test.mjs`),
        "import test from 'node:test';\nimport { appendFileSync } from 'node:fs';\n" +
        `appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ name: ${JSON.stringify(name)}, tmp: process.env.TMPDIR }) + '\\n');\n` +
        "test('selected case', () => {});\ntest('excluded case', () => { throw new Error('pattern ignored'); });\n");
    }
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    for (const [name, args, expected, success] of [
      ['explicit single', ['--test-name-pattern', 'selected case', 'test/目标 空格.test.mjs'], ['目标 空格'], true],
      ['options after target', ['test/目标 空格.test.mjs', '--test-name-pattern', 'selected case'], ['目标 空格'], true],
      ['explicit multiple', ['--test-name-pattern=selected case', 'test/目标 空格.test.mjs', 'test/other.test.mjs'], ['other', '目标 空格'], true],
      ['options only', ['--test-name-pattern', 'selected case'], ['other', '目标 空格'], true],
      ['no arguments', [], ['other', '目标 空格'], false],
      ['separator', ['--test-name-pattern=selected case', '--', 'test/目标 空格.test.mjs'], ['目标 空格'], true],
      ['missing target', ['test/missing.test.mjs'], [], false],
    ]) {
      await t.test(name, () => {
        rmSync(marker, { force: true });
        const argsWithSandboxProbe = ['--import', `data:text/javascript,import { writeFileSync } from 'node:fs';writeFileSync(${JSON.stringify(join(repo, 'sandbox.txt'))}, process.env.TMPDIR);`, ...args];
        const run = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs'), ...argsWithSandboxProbe], { encoding: 'utf8', env });
        assert.equal(run.status === 0, success, `${run.stdout}\n${run.stderr}`);
        const records = existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n').map(JSON.parse) : [];
        assert.deepEqual(records.map(record => record.name).sort(), expected);
        const sandbox = readFileSync(join(repo, 'sandbox.txt'), 'utf8');
        assert.match(sandbox, /autoloop-test-/);
        assert.equal(existsSync(sandbox), false, '成功或失败后都要清理沙箱');
      });
    }
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// 卡 406：worker/调度会话继承 AGENT_AUTOLOOP_* 运行时变量，测试读写真实运行目录导致约百项假失败。
test('入口剥离父进程的 AGENT_AUTOLOOP_* 运行时变量', () => {
  const repo = mkdtempSync(join(tmpdir(), 'entry-env-'));
  try {
    mkdirSync(join(repo, 'scripts/lib'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    copyFileSync(join(root, 'scripts/run-tests.mjs'), join(repo, 'scripts/run-tests.mjs'));
    copyFileSync(join(root, 'scripts/lib/with-sandbox.mjs'), join(repo, 'scripts/lib/with-sandbox.mjs'));
    const marker = join(repo, 'seen-env.json');
    writeFileSync(
      join(repo, 'test/tiny.test.mjs'),
      "import test from 'node:test';\n" +
        "import { writeFileSync } from 'node:fs';\n" +
        `test('record env', () => writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ keys: Object.keys(process.env).filter(k => k.startsWith('AGENT_AUTOLOOP_') || k === 'KEEP_ME' || k === 'CODEX_HOME'), home: process.env.HOME, tmp: process.env.TMPDIR })));\n`,
    );
    const env = { ...process.env, HOME: '/real-user-home', CODEX_HOME: '/real-codex-home', AGENT_AUTOLOOP_HOME: '/nonexistent-home', AGENT_AUTOLOOP_RUN: '1', KEEP_ME: 'x' };
    delete env.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, [join(repo, 'scripts/run-tests.mjs')], { encoding: 'utf8', env });
    assert.equal(run.status, 0, `入口应成功退出：${run.stderr}`);
    const seen = JSON.parse(readFileSync(marker, 'utf8'));
    assert.deepEqual(seen.keys, ['KEEP_ME']);
    assert.equal(seen.home, seen.tmp);
    assert.notEqual(seen.home, env.HOME);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});
