// 台账审阅核查单测：触碰无豁免 / 触碰有豁免 / 未触碰 / superseded 不拦截 / 台账缺失 / 豁免格式非法 / CLI。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWaivers, reviewLedger, verifyLedger } from '../src/ledger-review.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cli = path.join(repoRoot, 'scripts', 'ledger-review.mjs');

const entry = (over = {}) => ({
  id: 'fix1-guard', date: '2026-11-20', type: 'fix', title: '守护条目', summary: '不得回退',
  regressionTest: 'test/guard.test.mjs', files: ['src/guard.mjs'], status: 'active', supersedes: null, ...over,
});
function makeRoot(entries) {
  const root = mkdtempSync(path.join(tmpdir(), 'ledger-review-'));
  if (entries) {
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  }
  return root;
}

test('触碰 active 条目且无豁免：P2 拦截', () => {
  const root = makeRoot([entry()]);
  const result = reviewLedger({ root, files: ['src/guard.mjs'], description: '无关描述' });
  assert.equal(result.verdict, 'blocked');
  assert.equal(result.severity, 'P2');
  assert.equal(result.touched.length, 1);
  assert.equal(result.touched[0].id, 'fix1-guard');
  assert.equal(result.touched[0].waived, false);
  assert.deepEqual(result.touched[0].matchedFiles, ['src/guard.mjs']);
});

test('触碰且有合法豁免：放行但要求 reviewer 确认理由', () => {
  const root = makeRoot([entry()]);
  const result = reviewLedger({ root, files: ['src/guard.mjs'], description: '说明\nledger-waiver: fix1-guard 该守护已随重构迁移到新模块' });
  assert.equal(result.verdict, 'waived');
  assert.equal(result.severity, null);
  assert.equal(result.touched[0].waived, true);
  assert.match(result.touched[0].waiver.reason, /迁移/);
  assert.match(result.summary, /reviewer 确认/);
});

test('未触碰：通过，touched 为空', () => {
  const root = makeRoot([entry()]);
  const result = reviewLedger({ root, files: ['src/other.mjs'], description: '' });
  assert.equal(result.verdict, 'clear');
  assert.deepEqual(result.touched, []);
});

test('superseded 与被替代的条目不拦截', () => {
  const root = makeRoot([
    entry({ id: 'old-one', status: 'superseded' }),
    entry({ id: 'older', files: ['src/a.mjs'] }),
    entry({ id: 'newer', files: ['src/b.mjs'], supersedes: 'older' }),
  ]);
  assert.equal(reviewLedger({ root, files: ['src/guard.mjs'], description: '' }).verdict, 'clear');
  assert.equal(reviewLedger({ root, files: ['src/a.mjs'], description: '' }).verdict, 'clear');
  assert.equal(reviewLedger({ root, files: ['src/b.mjs'], description: '' }).verdict, 'blocked');
});

test('目录前缀守护命中', () => {
  const root = makeRoot([entry({ type: 'decision', regressionTest: undefined, decisionRef: 'docs/x.md', files: ['mobile/feat/'] })]);
  assert.equal(reviewLedger({ root, files: ['mobile/feat/a.mjs'], description: '' }).verdict, 'blocked');
});

test('台账缺失：如实输出「无台账」，不阻塞', () => {
  const root = makeRoot(null);
  const result = reviewLedger({ root, files: ['src/guard.mjs'], description: '' });
  assert.equal(result.verdict, 'no-ledger');
  assert.equal(result.severity, null);
  assert.match(result.summary, /无台账/);
});

test('豁免格式非法按无豁免处理并说明', () => {
  const root = makeRoot([entry()]);
  for (const description of [
    'ledger-waiver: fix1-guard',
    'ledger-waiver: fix1-guard   ',
    'ledger-waiver: Bad_ID 理由',
    'ledger-waiver:fix1-guard 理由',
  ]) {
    const result = reviewLedger({ root, files: ['src/guard.mjs'], description });
    assert.equal(result.verdict, 'blocked', description);
    assert.ok(result.invalidWaivers.length >= 1, description);
  }
});

test('豁免指向未触碰的条目：不抵消真正触碰的条目', () => {
  const root = makeRoot([entry()]);
  const result = reviewLedger({ root, files: ['src/guard.mjs'], description: 'ledger-waiver: other-entry 理由' });
  assert.equal(result.verdict, 'blocked');
  assert.deepEqual(result.unusedWaivers.map((w) => w.id), ['other-entry']);
});

test('parseWaivers：多条豁免，非法行单独列出', () => {
  const parsed = parseWaivers('a\nledger-waiver: one-id 理由一\nledger-waiver: two-id\n  ledger-waiver: three-id 理由三');
  assert.deepEqual(parsed.valid.map((w) => w.id), ['one-id', 'three-id']);
  assert.equal(parsed.invalid.length, 1);
  assert.deepEqual(parseWaivers(undefined), { valid: [], invalid: [] });
});

test('CLI：构造 diff 输出触碰清单与豁免判定，无豁免退出码 3', () => {
  const root = makeRoot([entry()]);
  const blocked = spawnSync(process.execPath, [cli, '--root', root, '--file', 'src/guard.mjs', '--body', '无'], { encoding: 'utf8' });
  assert.equal(blocked.status, 3);
  assert.equal(JSON.parse(blocked.stdout).verdict, 'blocked');
  const waived = spawnSync(process.execPath, [cli, '--root', root, '--file', 'src/guard.mjs', '--body', 'ledger-waiver: fix1-guard 理由成立'], { encoding: 'utf8' });
  assert.equal(waived.status, 0);
  assert.equal(JSON.parse(waived.stdout).verdict, 'waived');
  const none = spawnSync(process.execPath, [cli, '--root', makeRoot(null), '--file', 'x'], { encoding: 'utf8' });
  assert.equal(none.status, 0);
  assert.equal(JSON.parse(none.stdout).verdict, 'no-ledger');
  assert.equal(spawnSync(process.execPath, [cli, '--root', root], { encoding: 'utf8' }).status, 1);
});

function makeGitLedgerRepo({ entries, tests = {} }) {
  const root = mkdtempSync(path.join(tmpdir(), 'ledger-proof-git-'));
  const git = (...args) => {
    const res = spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  };
  git('init', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  mkdirSync(path.join(root, 'src'), { recursive: true });
  mkdirSync(path.join(root, 'test', 'nested'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), '.review-artifacts/\n.worktrees/\n');
  writeFileSync(path.join(root, 'src', 'guard.mjs'), 'export const v = 1;\n');
  if (entries) {
    writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), entries.map(e => JSON.stringify(e)).join('\n') + '\n');
  }
  for (const [rel, code] of Object.entries(tests)) {
    const target = path.join(root, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, code);
  }
  git('add', '.');
  git('commit', '-m', 'base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('checkout', '-b', 'feat/pr');
  return { root, git };
}

test('命中多条台账（单文件 + node --test 多文件）：从受信任 baseRef 读取并无 shell 实跑全绿 → verified-by-test 免手写豁免（#938）', async () => {
  const { root } = makeGitLedgerRepo({
    entries: [
      entry({ id: 'fix-single', regressionTest: 'test/pass-a.test.mjs', files: ['src/guard.mjs'] }),
      entry({ id: 'fix-multi', regressionTest: 'node --test test/pass-b.test.mjs test/nested/pass-c.test.mjs', files: ['src/guard.mjs'] }),
    ],
    tests: {
      'test/pass-a.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport os from 'node:os';\ntest('tmpdir in worktree', () => { assert.ok(os.tmpdir().startsWith(${JSON.stringify('')}) || process.env.TMPDIR); });\n`,
      'test/pass-b.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('b ok', () => assert.equal(1 + 1, 2));\n`,
      'test/nested/pass-c.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('c ok', () => assert.equal(2 * 2, 4));\n`,
    },
  });
  // 验证 TMPDIR 确实落在 worktree 内且跑完不脏工作区
  writeFileSync(
    path.join(root, 'test', 'pass-a.test.mjs'),
    `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { realpathSync } from 'node:fs';\ntest('tmpdir inside root', () => {\n  assert.ok(realpathSync(process.env.TMPDIR).startsWith(realpathSync(${JSON.stringify(root)})));\n});\n`,
  );

  const result = await verifyLedger({ root, baseRef: 'origin/main', files: ['src/guard.mjs'], description: '正常改动无手写豁免' });
  assert.equal(result.verdict, 'verified-by-test');
  assert.equal(result.severity, null);
  assert.equal(result.touched.length, 2);
  assert.ok(result.touched.every(t => t.verifiedByTest === true));
  assert.match(result.proofComment, /verified-by-test/);
  assert.match(result.proofComment, /fix-single/);
  assert.match(result.proofComment, /fix-multi/);

  const status = spawnSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' });
  assert.equal(status.stdout.trim(), 'M test/pass-a.test.mjs', '临时 TMPDIR 必须清理干净，不留脏文件');

  // CLI --base origin/main 实跑退出码 0 且输出 JSON 含 proofComment
  const cliOut = spawnSync(process.execPath, [cli, '--root', root, '--base', 'origin/main', '--file', 'src/guard.mjs'], { encoding: 'utf8' });
  assert.equal(cliOut.status, 0, cliOut.stderr);
  const parsedCli = JSON.parse(cliOut.stdout);
  assert.equal(parsedCli.verdict, 'verified-by-test');
  assert.match(parsedCli.proofComment, /origin\/main/);

  // CLI 参数边界：非法 --timeout-ms 退出码 1；显式 --files-from 空文件列表返回 clear（退出码 0）
  assert.equal(spawnSync(process.execPath, [cli, '--root', root, '--base', 'origin/main', '--timeout-ms', 'abc', '--file', 'src/guard.mjs'], { encoding: 'utf8' }).status, 1);
  const emptyListFile = path.join(root, '.review-artifacts-empty.txt');
  writeFileSync(emptyListFile, '\n');
  const emptyDiffOut = spawnSync(process.execPath, [cli, '--root', root, '--base', 'origin/main', '--files-from', emptyListFile], { encoding: 'utf8' });
  assert.equal(emptyDiffOut.status, 0, emptyDiffOut.stderr);
  assert.equal(JSON.parse(emptyDiffOut.stdout).verdict, 'clear');
});

test('防篡改与失败拦截：PR 分支删改/弱化台账 regressionTest 或标 superseded 无效，测试红/缺测试/非法 shell 字符串仍 P2 阻断（#938）', async () => {
  const { root, git } = makeGitLedgerRepo({
    entries: [
      entry({ id: 'fix-real', regressionTest: 'test/real-guard.test.mjs', files: ['src/guard.mjs'] }),
      entry({ id: 'decision-no-test', type: 'decision', regressionTest: undefined, decisionRef: '主人拍板', files: ['src/decision.mjs'] }),
    ],
    tests: {
      'test/real-guard.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('real guard fails on regression', () => assert.equal(1, 2));\n`,
      'test/fake-green.test.mjs': `import test from 'node:test';\ntest('fake pass', () => {});\n`,
    },
  });

  // PR 分支恶意篡改工作区与提交里的 docs/fix-ledger.jsonl：把 regressionTest 换成 fake-green 并标 superseded
  writeFileSync(path.join(root, 'docs', 'fix-ledger.jsonl'), JSON.stringify(
    entry({ id: 'fix-real', regressionTest: 'test/fake-green.test.mjs', status: 'superseded', files: ['src/other.mjs'] }),
  ) + '\n');
  git('add', 'docs/fix-ledger.jsonl');
  git('commit', '-m', 'tamper ledger on PR branch');

  const tampered = await verifyLedger({ root, baseRef: 'origin/main', files: ['src/guard.mjs'], description: '' });
  assert.equal(tampered.verdict, 'blocked', '不得信任 PR 分支对 active 台账的删改弱化');
  assert.equal(tampered.severity, 'P2');
  assert.equal(tampered.touched[0].id, 'fix-real');
  assert.equal(tampered.touched[0].verifiedByTest, false);

  // 无 regressionTest 的 decision 条目未写豁免仍被 P2 拦截；写了合法豁免则放行
  const noTestBlocked = await verifyLedger({ root, baseRef: 'origin/main', files: ['src/decision.mjs'], description: '' });
  assert.equal(noTestBlocked.verdict, 'blocked');
  const noTestWaived = await verifyLedger({
    root,
    baseRef: 'origin/main',
    files: ['src/decision.mjs'],
    description: 'ledger-waiver: decision-no-test 决策范围未变且已人工复核',
  });
  assert.equal(noTestWaived.verdict, 'waived');

  // 含 shell 注入/非法 flag/越出 test/**/*.mjs 的字符串绝不交给 shell 执行，直接按未验证 P2 阻断
  const { root: evilRoot, git: evilGit } = makeGitLedgerRepo({
    entries: [],
    tests: { 'test/ok.test.mjs': `import test from 'node:test';\ntest('ok', () => {});\n` },
  });
  // 直接写一条绕过 appendEntry 校验的历史脏格式进 baseRef，验证消费侧依然拒绝执行非 test/**/*.mjs 或 shell 拼接
  const rawEvil = JSON.stringify({
    id: 'fix-shell-attempt',
    date: '2026-11-20',
    type: 'fix',
    title: '脏测试命令',
    summary: '不得用 shell 执行',
    regressionTest: 'node --test test/ok.test.mjs && touch pwned',
    files: ['src/guard.mjs'],
    status: 'active',
    supersedes: null,
  });
  writeFileSync(path.join(evilRoot, 'docs', 'fix-ledger.jsonl'), `${rawEvil}\n`);
  evilGit('add', 'docs/fix-ledger.jsonl');
  evilGit('commit', '-m', 'evil base');
  evilGit('update-ref', 'refs/remotes/origin/main', 'HEAD');

  const evilRes = await verifyLedger({ root: evilRoot, baseRef: 'origin/main', files: ['src/guard.mjs'], description: '' });
  assert.equal(evilRes.verdict, 'blocked');
  assert.equal(evilRes.severity, 'P2');
  assert.equal((await verifyLedger({ root: evilRoot, baseRef: 'origin/main', files: [], description: '' })).verdict, 'clear', '空文件清单不应误命中全量台账');
});

test('控制器 bare mirror 槽位 worktree 兼容 --base origin/main 且剥离父进程 AGENT_AUTOLOOP_HOME；非 bare 仓库缺 origin/main 仍阻断（#938）', async () => {
  const { root: srcRepo, git: srcGit } = makeGitLedgerRepo({
    entries: [entry({ id: 'fix-mirror', regressionTest: 'test/env-clean.test.mjs', files: ['src/guard.mjs'] })],
    tests: {
      'test/env-clean.test.mjs': `import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('AGENT_AUTOLOOP_HOME & GIT_DIR stripped', () => {\n  assert.equal(process.env.AGENT_AUTOLOOP_HOME, undefined);\n  assert.equal(process.env.GIT_DIR, undefined);\n  assert.equal(process.env.GIT_WORK_TREE, undefined);\n  assert.equal(process.env.GIT_INDEX_FILE, undefined);\n});\n`,
    },
  });
  // 非 bare 普通仓库若删掉 origin/main，绝不回退本地 refs/heads/main（防本地分支伪造）
  srcGit('update-ref', '-d', 'refs/remotes/origin/main');
  const nonBareMissing = await verifyLedger({ root: srcRepo, baseRef: 'origin/main', files: ['src/guard.mjs'] });
  assert.equal(nonBareMissing.verdict, 'blocked', '非 bare 仓库缺 origin/main 不得静默回退本地 main');

  // 模拟 dag-mirror.mjs：bare 仓库无 origin remote，主干直接存 refs/heads/main，槽位位于 .worktrees/slot-1
  const mirrorRoot = mkdtempSync(path.join(tmpdir(), 'ledger-bare-mirror-'));
  const bareDir = path.join(mirrorRoot, 'mirror');
  assert.equal(spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bareDir]).status, 0);
  assert.equal(spawnSync('git', ['-C', bareDir, 'fetch', '--quiet', srcRepo, '+refs/heads/main:refs/heads/main']).status, 0);
  const slotDir = path.join(bareDir, '.worktrees', 'slot-1');
  assert.equal(spawnSync('git', ['-C', bareDir, 'worktree', 'add', '-b', 'feat/node', slotDir, 'refs/heads/main']).status, 0);

  const prevHome = process.env.AGENT_AUTOLOOP_HOME;
  const prevGitDir = process.env.GIT_DIR;
  const prevGitWorkTree = process.env.GIT_WORK_TREE;
  const prevGitIndex = process.env.GIT_INDEX_FILE;
  process.env.AGENT_AUTOLOOP_HOME = mirrorRoot;
  process.env.GIT_DIR = bareDir;
  process.env.GIT_WORK_TREE = slotDir;
  process.env.GIT_INDEX_FILE = path.join(bareDir, 'index');
  try {
    const mirrorRes = await verifyLedger({ root: slotDir, baseRef: 'origin/main', files: ['src/guard.mjs'] });
    assert.equal(mirrorRes.verdict, 'verified-by-test');
    assert.equal(mirrorRes.touched[0].verifiedByTest, true);
  } finally {
    for (const [k, v] of [['AGENT_AUTOLOOP_HOME', prevHome], ['GIT_DIR', prevGitDir], ['GIT_WORK_TREE', prevGitWorkTree], ['GIT_INDEX_FILE', prevGitIndex]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
