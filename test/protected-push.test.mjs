// 文档级小修直推 main 的机械化核验（AGENTS.md §10 落盘口径：仅限本仓库文档与计划文件）。
// 只有「待推送提交 + 未提交改动」全部落在 docs/** 或根目录 Markdown 时才预授权，其余维持主人决策卡。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { verifyDocsOnlyPush, DOCS_ONLY_PATTERN } from '../src/protected-push.mjs';

const git = (cwd, args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });

// 造一个带 origin/main 远端跟踪引用的本地仓库：base 提交 → origin/main；之后按需加本地提交。
function repo({ commits = [], dirty = [] } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'docs-push-'));
  git(dir, ['init', '-b', 'main']);
  git(dir, ['config', 'user.email', 't@t']); git(dir, ['config', 'user.name', 't']);
  mkdirSync(path.join(dir, 'docs'), { recursive: true });
  writeFileSync(path.join(dir, 'docs', 'a.md'), 'a');
  writeFileSync(path.join(dir, 'code.mjs'), 'a');
  git(dir, ['add', '-A']); git(dir, ['commit', '-m', 'base']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'main']);
  for (const files of commits) {
    for (const file of files) {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), `x${Math.random()}`);
    }
    git(dir, ['add', '-A']); git(dir, ['commit', '-m', files.join(',')]);
  }
  for (const file of dirty) writeFileSync(path.join(dir, file), `dirty${Math.random()}`);
  return dir;
}

test('待推送提交只动 docs/ 与根 Markdown → 预授权', async () => {
  const cwd = repo({ commits: [['docs/fix-ledger.jsonl'], ['docs/dag-plans/p.json', 'README.md']] });
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'] }), true);
});

test('待推送提交含代码文件 → 不预授权（维持决策卡）', async () => {
  const cwd = repo({ commits: [['docs/a.md', 'src/server.mjs']] });
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'] }), false);
});

test('链条内 add+commit 的未提交改动也纳入核验：脏文件是代码 → 不预授权', async () => {
  const docsDirty = repo({ dirty: ['docs/a.md'] });
  assert.equal(await verifyDocsOnlyPush({ cwd: docsDirty, targets: ['main'] }), true);
  const codeDirty = repo({ dirty: ['code.mjs'] });
  assert.equal(await verifyDocsOnlyPush({ cwd: codeDirty, targets: ['main'] }), false);
});

test('没有待推送内容（本地与 origin/main 齐平且干净）→ 空推无操作，预授权', async () => {
  const cwd = repo();
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'] }), true);
});

test('非 main/master 目标、非 git 仓库、缺 origin 引用 → 一律不预授权（fail closed）', async () => {
  const cwd = repo({ commits: [['docs/a.md']] });
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['v1.4.0'] }), false);
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main', 'v1.4.0'] }), false);
  assert.equal(await verifyDocsOnlyPush({ cwd: mkdtempSync(path.join(tmpdir(), 'nogit-')), targets: ['main'] }), false);
  const noOrigin = mkdtempSync(path.join(tmpdir(), 'noorigin-'));
  git(noOrigin, ['init', '-b', 'main']);
  assert.equal(await verifyDocsOnlyPush({ cwd: noOrigin, targets: ['main'] }), false);
});

test('DOCS_ONLY_PATTERN：docs/** 与根目录 Markdown，不含子目录 Markdown 与代码', () => {
  for (const ok of ['docs/a.md', 'docs/dag-plans/p.json', 'docs/design/x.html', 'README.md', 'AGENTS.md']) assert.ok(DOCS_ONLY_PATTERN.test(ok), ok);
  for (const no of ['src/server.mjs', 'public/app.mjs', 'docs/../src/x', 'sub/README.md', 'package.json', 'docs2/a.md']) assert.ok(!DOCS_ONLY_PATTERN.test(no), no);
});

test('P3-1 rename 双向核查：代码文件改名进 docs/ 不算 docs-only（旧路径参与判定）', async () => {
  const cwd = repo();
  git(cwd, ['mv', 'code.mjs', 'docs/code.mjs']);
  git(cwd, ['commit', '-m', 'rename into docs']);
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'] }), false, 'committed rename：旧路径 code.mjs 被删除，不放行');
  const dirty = repo();
  git(dirty, ['mv', 'code.mjs', 'docs/code.mjs']); // 未提交的 rename（在 index 里）
  assert.equal(await verifyDocsOnlyPush({ cwd: dirty, targets: ['main'] }), false, 'porcelain rename：新旧路径都核查');
});

test('detached HEAD worktree 推 HEAD:main：核验源 ref HEAD（纯文档放行，含代码拒放）', async () => {
  const cwd = repo();
  git(cwd, ['checkout', '--detach', 'origin/main']);
  // 本地 main 分支故意停在含代码改动的位置，验证核验看的是 HEAD 而不是 stale/dirty main。
  mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  writeFileSync(path.join(cwd, 'docs/fix-ledger.jsonl'), '{"id":"demo"}\n');
  git(cwd, ['add', 'docs/fix-ledger.jsonl']);
  git(cwd, ['commit', '-m', 'docs only on detached HEAD']);
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'], sources: ['HEAD'] }), true);

  // HEAD 多了一个代码改动 → 拒放
  writeFileSync(path.join(cwd, 'code.mjs'), 'export const bad = 1;\n');
  git(cwd, ['add', 'code.mjs']);
  git(cwd, ['commit', '-m', 'code on detached HEAD']);
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'], sources: ['HEAD'] }), false);

  // 非白名单 source ref / 长度不匹配 → fail closed
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'], sources: ['feat/code'] }), false);
  assert.equal(await verifyDocsOnlyPush({ cwd, targets: ['main'], sources: [] }), false);
});
