// 台账审阅核查单测：触碰无豁免 / 触碰有豁免 / 未触碰 / superseded 不拦截 / 台账缺失 / 豁免格式非法 / CLI。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWaivers, reviewLedger } from '../src/ledger-review.mjs';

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
