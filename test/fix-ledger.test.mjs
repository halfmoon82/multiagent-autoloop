// 修复台账（防回退）单测：条目校验、查询、原子写、缺失降级、种子台账自校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LEDGER_RELATIVE_PATH, validateEntry, readLedger, appendEntry, queryActive,
} from '../src/fix-ledger.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = () => mkdtempSync(path.join(tmpdir(), 'fix-ledger-'));

const fixEntry = (over = {}) => ({
  id: 'fix9-remove-design-authorize-button', date: '2026-11-26', type: 'fix',
  title: '设计会话卡单按钮化', summary: '去掉「确认执行范围」入口',
  source: { pr: 358, commit: '1173897', issue: 355 },
  regressionTest: 'test/mobile-session-actions.test.mjs',
  files: ['mobile/app/www/pages/sessions.mjs'], status: 'active', supersedes: null, ...over,
});
const decisionEntry = (over = {}) => ({
  id: 'decide-no-authorize-button', date: '2026-11-26', type: 'decision',
  title: '不再提供确认执行范围按钮', summary: '主人决定；被否决：保留双按钮',
  decisionRef: 'docs/dag-plans/2026-11-26-nomoto-app-fix9.json',
  files: ['mobile/src/features/design-authorize/'], status: 'active', supersedes: null, ...over,
});
const fields = (result) => result.errors.map((e) => e.field);

test('合法 fix / decision 条目通过校验', () => {
  assert.deepEqual(validateEntry(fixEntry()), { ok: true, errors: [] });
  assert.deepEqual(validateEntry(decisionEntry()), { ok: true, errors: [] });
});

test('fix 缺 regressionTest、decision 缺 decisionRef 均为非法并给出字段级错误', () => {
  const noTest = validateEntry(fixEntry({ regressionTest: undefined }));
  assert.equal(noTest.ok, false);
  assert.ok(fields(noTest).includes('regressionTest'));
  const noRef = validateEntry(decisionEntry({ decisionRef: '  ' }));
  assert.equal(noRef.ok, false);
  assert.ok(fields(noRef).includes('decisionRef'));
});

test('id 必须是 kebab-case ASCII；type/status/date 取值受限', () => {
  for (const id of ['Fix_9', 'fix 9', '修复', '-a', 'a--b', '']) {
    assert.ok(fields(validateEntry(fixEntry({ id }))).includes('id'), `id=${id}`);
  }
  assert.ok(fields(validateEntry(fixEntry({ type: 'bug' }))).includes('type'));
  assert.ok(fields(validateEntry(fixEntry({ status: 'done' }))).includes('status'));
  assert.ok(fields(validateEntry(fixEntry({ date: '2026/11/26' }))).includes('date'));
  assert.ok(fields(validateEntry(fixEntry({ date: '2026-02-31' }))).includes('date'));
});

test('files 必须为相对路径数组；绝对路径、.. 与个人路径被拒', () => {
  assert.ok(fields(validateEntry(fixEntry({ files: [] }))).includes('files'));
  assert.ok(fields(validateEntry(fixEntry({ files: ['/etc/passwd'] }))).includes('files'));
  assert.ok(fields(validateEntry(fixEntry({ files: ['../x'] }))).includes('files'));
  assert.ok(fields(validateEntry(fixEntry({ regressionTest: '/abs/t.mjs' }))).includes('regressionTest'));
  assert.ok(fields(validateEntry(fixEntry({ summary: '见 /Users/someone/x' }))).includes('summary'));
  assert.ok(fields(validateEntry(fixEntry({ summary: '见 /Volumes/Storage/x' }))).includes('summary'));
});

test('source 与未知字段校验', () => {
  assert.ok(fields(validateEntry(fixEntry({ source: { pr: 'abc' } }))).includes('source'));
  assert.ok(fields(validateEntry(fixEntry({ source: { commit: 'zzz' } }))).includes('source'));
  assert.ok(fields(validateEntry(fixEntry({ extra: 1 }))).includes('extra'));
  assert.equal(validateEntry(fixEntry({ gap: '无直接回归测试' })).ok, true);
  assert.equal(validateEntry(null).ok, false);
  assert.equal(validateEntry([]).ok, false);
});

test('checkPaths：回归测试文件不存在时给字段级错误', () => {
  const root = tmp();
  assert.ok(fields(validateEntry(fixEntry(), { root })).includes('regressionTest'));
  mkdirSync(path.join(root, 'test'), { recursive: true });
  writeFileSync(path.join(root, 'test/mobile-session-actions.test.mjs'), '');
  assert.equal(validateEntry(fixEntry(), { root }).ok, true);
});

test('台账缺失：读接口返回空集合并如实标注，不抛错', () => {
  const root = tmp();
  const ledger = readLedger(root);
  assert.deepEqual(ledger.entries, []);
  assert.equal(ledger.missing, true);
  assert.match(ledger.note, /缺失/);
  assert.deepEqual(queryActive(ledger, { files: ['a.mjs'] }).entries, []);
});

test('append 写入后可读回；缺目录自动创建；不留临时文件', () => {
  const root = tmp();
  const result = appendEntry(root, fixEntry());
  assert.equal(result.ok, true);
  const ledger = readLedger(root);
  assert.equal(ledger.missing, false);
  assert.equal(ledger.entries.length, 1);
  assert.equal(ledger.entries[0].id, 'fix9-remove-design-authorize-button');
  appendEntry(root, decisionEntry());
  assert.equal(readLedger(root).entries.length, 2);
  assert.deepEqual(readdirSync(path.join(root, 'docs')).sort(), ['fix-ledger.jsonl']);
  const raw = readFileSync(path.join(root, LEDGER_RELATIVE_PATH), 'utf8');
  assert.equal(raw.split('\n').filter(Boolean).length, 2);
  assert.ok(raw.endsWith('\n'));
});

test('非法条目拒绝写入：返回字段级错误且文件不变', () => {
  const root = tmp();
  appendEntry(root, fixEntry());
  const before = readFileSync(path.join(root, LEDGER_RELATIVE_PATH), 'utf8');
  const bad = appendEntry(root, fixEntry({ id: 'other-one', regressionTest: undefined }));
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.field === 'regressionTest'));
  assert.equal(readFileSync(path.join(root, LEDGER_RELATIVE_PATH), 'utf8'), before);
});

test('重复 id 拒绝；supersedes 指向不存在的 id 拒绝', () => {
  const root = tmp();
  appendEntry(root, fixEntry());
  const dup = appendEntry(root, fixEntry());
  assert.equal(dup.ok, false);
  assert.ok(dup.errors.some((e) => e.field === 'id'));
  const ghost = appendEntry(root, fixEntry({ id: 'fix11-x', supersedes: 'no-such-id' }));
  assert.equal(ghost.ok, false);
  assert.ok(ghost.errors.some((e) => e.field === 'supersedes'));
});

test('写盘失败不留半截文件：原台账字节不变、无临时文件', () => {
  const root = tmp();
  appendEntry(root, fixEntry());
  const dir = path.join(root, 'docs');
  const file = path.join(root, LEDGER_RELATIVE_PATH);
  const before = readFileSync(file, 'utf8');
  chmodSync(dir, 0o555);
  try {
    if (process.getuid?.() === 0) return; // root 无视目录权限，无法模拟
    assert.throws(() => appendEntry(root, decisionEntry()));
  } finally { chmodSync(dir, 0o755); }
  assert.equal(readFileSync(file, 'utf8'), before);
  assert.deepEqual(readdirSync(dir).sort(), ['fix-ledger.jsonl']);
});

test('读取容错：坏行被跳过并记录行号，其余条目照常返回', () => {
  const root = tmp();
  mkdirSync(path.join(root, 'docs'), { recursive: true });
  const good = JSON.stringify(fixEntry());
  writeFileSync(path.join(root, LEDGER_RELATIVE_PATH), `${good}\n{not json\n${JSON.stringify({ id: 'x' })}\n\n`);
  const ledger = readLedger(root);
  assert.equal(ledger.entries.length, 1);
  assert.deepEqual(ledger.problems.map((p) => p.line), [2, 3]);
});

test('queryActive：按文件路径（精确与目录前缀）与关键词命中 active 条目', () => {
  const root = tmp();
  appendEntry(root, fixEntry());
  appendEntry(root, decisionEntry());
  const ledger = readLedger(root);
  const exact = queryActive(ledger, { files: ['mobile/app/www/pages/sessions.mjs'] });
  assert.deepEqual(exact.entries.map((e) => e.id), ['fix9-remove-design-authorize-button']);
  const underDir = queryActive(ledger, { files: ['mobile/src/features/design-authorize/index.mjs'] });
  assert.deepEqual(underDir.entries.map((e) => e.id), ['decide-no-authorize-button']);
  const queryDir = queryActive(ledger, { files: ['mobile/app/www/pages/'] });
  assert.deepEqual(queryDir.entries.map((e) => e.id), ['fix9-remove-design-authorize-button']);
  assert.deepEqual(queryActive(ledger, { files: ['src/other.mjs'] }).entries, []);
  const kw = queryActive(ledger, { keywords: ['确认执行范围'] });
  assert.equal(kw.entries.length, 2);
  assert.deepEqual(queryActive(ledger, { keywords: ['完全无关词'] }).entries, []);
  assert.equal(queryActive(ledger, {}).entries.length, 2);
  assert.equal(queryActive(ledger, { files: ['mobile/app/www/pages/sessions.mjs'] }).total, 2);
});

test('superseded 不拦截：显式标记与被后续条目 supersedes 的旧条目都不命中，但仍可读', () => {
  const root = tmp();
  appendEntry(root, fixEntry({ status: 'superseded' }));
  appendEntry(root, decisionEntry());
  appendEntry(root, decisionEntry({ id: 'decide-v2', supersedes: 'decide-no-authorize-button', summary: '改口：新方案' }));
  const ledger = readLedger(root);
  assert.equal(ledger.entries.length, 3);
  const hits = queryActive(ledger, { files: ['mobile/app/www/pages/sessions.mjs', 'mobile/src/features/design-authorize/x.mjs'] });
  assert.deepEqual(hits.entries.map((e) => e.id), ['decide-v2']);
});

test('种子台账 docs/fix-ledger.jsonl：每行合法、回归测试路径真实存在、id 唯一', () => {
  const ledger = readLedger(repoRoot);
  assert.equal(ledger.missing, false);
  assert.deepEqual(ledger.problems, []);
  assert.ok(ledger.entries.length >= 20);
  const ids = new Set();
  for (const entry of ledger.entries) {
    const result = validateEntry(entry, { root: repoRoot });
    assert.equal(result.ok, true, `${entry.id}: ${JSON.stringify(result.errors)}`);
    assert.ok(!ids.has(entry.id), `重复 id ${entry.id}`);
    ids.add(entry.id);
    if (entry.supersedes) assert.ok(ids.has(entry.supersedes), `${entry.id} supersedes 未知 id`);
    for (const f of entry.files) assert.ok(existsSync(path.join(repoRoot, f)), `${entry.id} 守护路径不存在：${f}`);
    const publicText = [entry.title, entry.summary, entry.decisionRef].filter(Boolean).join('\n');
    assert.doesNotMatch(publicText, /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i, `${entry.id} 不得写入邮箱等联系方式`);
    assert.doesNotMatch(publicText, /(?<![0-9a-f])1[3-9]\d{9}(?![0-9a-f])/i, `${entry.id} 不得写入手机号`);
    assert.doesNotMatch(publicText, /\b(?:10(?:\.\d{1,3}){3}|192\.168(?:\.\d{1,3}){2}|172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2})\b/, `${entry.id} 不得写入内网 IP`);
  }
});

test('种子覆盖 042e210→1173897 重复修复与 55c6ba1 恢复类案例，且历史缺口如实标注', () => {
  const { entries } = readLedger(repoRoot);
  const commits = (e) => String(e.source?.commit ?? '');
  const repeat = entries.filter((e) => ['042e210', '1173897'].some((c) => commits(e).startsWith(c)));
  assert.ok(repeat.length >= 2, '须同时登记 fix9 落盘决策与 fix11 再次移除');
  assert.ok(repeat.some((e) => e.type === 'decision'));
  assert.ok(entries.some((e) => commits(e).startsWith('55c6ba1') && e.type === 'fix'));
  assert.ok(entries.some((e) => e.gap), '至少一条历史缺口被如实标注');
  const covered = new Set(entries.map((e) => (e.id.match(/^fix(\d+b?)-/) || [])[1]).filter(Boolean));
  for (const n of ['1', '2', '3', '4', '5', '5b', '6', '7', '8', '9', '10', '11', '12']) assert.ok(covered.has(n), `缺 fix${n}`);
});
