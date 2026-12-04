import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  PolicyError, DEFAULT_POLICY, classifyKind, loadPolicy, effectivePolicy, resolveFallback,
} from '../src/detour-policy.mjs';

function rootWithPolicy(doc) {
  const root = mkdtempSync(path.join(tmpdir(), 'detour-policy-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 't' }));
  if (doc !== undefined) writeFileSync(path.join(root, 'detour-policy.json'), JSON.stringify(doc, null, 2));
  return { root, config: { root } };
}

test('DEFAULT_POLICY fixes dev=workbuddy/claude and review=claude/codex-full', () => {
  assert.deepEqual({ ...DEFAULT_POLICY.dev }, { primary: 'workbuddy', fallback: 'claude' });
  assert.deepEqual({ ...DEFAULT_POLICY.review }, { primary: 'claude', fallback: 'codex-full' });
});

test('classifyKind recognizes Chinese and English rule names and explicit override', () => {
  assert.equal(classifyKind('Phase1开发'), 'dev');
  assert.equal(classifyKind('V6审阅'), 'review');
  assert.equal(classifyKind('MT开发'), 'dev');
  assert.equal(classifyKind('执行波审阅返工'), 'review');
  assert.equal(classifyKind('frontend dev work'), 'dev');
  assert.equal(classifyKind('independent code review'), 'review');
  assert.equal(classifyKind('审阅', 'dev'), 'dev'); // 显式参数优先
  assert.equal(classifyKind('扫描'), null);
  assert.equal(classifyKind(''), null);
});

test('loadPolicy without a file returns pure defaults', () => {
  const { config } = rootWithPolicy();
  const policy = loadPolicy(config);
  assert.deepEqual(policy.defaults, { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } });
  assert.deepEqual(policy.projects, {});
});

test('loadPolicy merges project overrides on top of defaults', () => {
  const { config } = rootWithPolicy({
    projects: { '/proj/a': { dev: { primary: 'codex', fallback: 'claude' } } },
  });
  const policy = loadPolicy(config);
  assert.equal(policy.projects['/proj/a'].dev.primary, 'codex');
  assert.equal(policy.projects['/proj/a'].dev.fallback, 'claude');
  assert.deepEqual(effectivePolicy(policy, '/proj/a').review, { primary: 'claude', fallback: 'codex-full' });
  assert.deepEqual(effectivePolicy(policy, '/other').dev, { primary: 'workbuddy', fallback: 'claude' });
});

test('effectivePolicy prefers the longest matching project cwd prefix', () => {
  const { config } = rootWithPolicy({
    projects: {
      '/proj': { dev: { primary: 'codex', fallback: 'claude' } },
      '/proj/sub': { dev: { primary: 'codex-full', fallback: 'workbuddy' } },
    },
  });
  const policy = loadPolicy(config);
  assert.equal(effectivePolicy(policy, '/proj/sub/rules').dev.primary, 'codex-full');
  assert.equal(effectivePolicy(policy, '/proj/other').dev.primary, 'codex');
});

test('resolveFallback routes primary to backup and refuses further hops', () => {
  const { config } = rootWithPolicy();
  const policy = loadPolicy(config);
  assert.equal(resolveFallback('dev', 'workbuddy', { policy }), 'claude');
  assert.equal(resolveFallback('review', 'claude', { policy }), 'codex-full');
  assert.equal(resolveFallback('dev', 'claude', { policy }), null); // 已在备选，不再往下绕
  assert.equal(resolveFallback('review', 'codex-full', { policy }), null);
  assert.throws(() => resolveFallback('scan', 'workbuddy', { policy }), PolicyError);
});

test('resolveFallback applies per-project override only to matching cwd', () => {
  const { config } = rootWithPolicy({
    projects: { '/proj/a': { dev: { primary: 'codex', fallback: 'claude' } } },
  });
  const policy = loadPolicy(config);
  assert.equal(resolveFallback('dev', 'codex', { policy, cwd: '/proj/a' }), 'claude'); // /proj/a 下 codex 是 dev 主
  assert.equal(resolveFallback('dev', 'codex', { policy, cwd: '/elsewhere' }), null); // 默认 dev 主=workbuddy，codex 非主不改派
  assert.equal(resolveFallback('dev', 'workbuddy', { policy, cwd: '/elsewhere' }), 'claude'); // 默认主 workbuddy 仍改派
});

test('resolveFallback only reroutes the primary agent, never a third or fallback agent (P1-b)', () => {
  const { config } = rootWithPolicy();
  const policy = loadPolicy(config);
  // dev 主=workbuddy 备=claude；review 主=claude 备=codex-full
  assert.equal(resolveFallback('dev', 'workbuddy', { policy }), 'claude'); // dev 主改派
  assert.equal(resolveFallback('review', 'claude', { policy }), 'codex-full'); // review 主改派
  assert.equal(resolveFallback('dev', 'codex', { policy }), null); // 第三 Agent（codex 开发规则）不自动拽到 claude
  assert.equal(resolveFallback('dev', 'codex-full', { policy }), null);
  assert.equal(resolveFallback('review', 'workbuddy', { policy }), null);
  assert.equal(resolveFallback('dev', 'claude', { policy }), null); // 已在备选，不再往下绕
  assert.equal(resolveFallback('review', 'codex-full', { policy }), null);
});

test('loadPolicy rejects malformed override files loudly', () => {
  const { config } = rootWithPolicy({ projects: { '/p': { dev: { primary: 'x' } } } });
  assert.throws(() => loadPolicy(config), PolicyError);
});

test('DEFAULT_POLICY adds coord: primary codex-full, fallback claude', () => {
  assert.deepEqual({ ...DEFAULT_POLICY.coord }, { primary: 'codex-full', fallback: 'claude' });
});

test('classifyKind recognizes coordinator rules (调度会话/协调/诊断)', () => {
  assert.equal(classifyKind('调度会话执行'), 'coord');
  assert.equal(classifyKind('调度自愈协调处理'), 'coord');
  assert.equal(classifyKind('异常诊断'), 'coord');
  assert.equal(classifyKind('调度会话执行', 'review'), 'review'); // 显式参数仍优先
  // 既有类型不受影响
  assert.equal(classifyKind('执行波开发'), 'dev');
  assert.equal(classifyKind('V6审阅'), 'review');
  assert.equal(classifyKind('扫描'), null);
});

test('resolveFallback routes coord primary codex-full to claude and refuses further hops', () => {
  const { config } = rootWithPolicy();
  const policy = loadPolicy(config);
  assert.equal(resolveFallback('coord', 'codex-full', { policy }), 'claude');
  assert.equal(resolveFallback('coord', 'claude', { policy }), null); // 已在备选，不再往下绕
  assert.equal(resolveFallback('coord', 'workbuddy', { policy }), null); // 第三 Agent 不自动拽
});

test('loadPolicy accepts coord override in defaults and projects', () => {
  const { config } = rootWithPolicy({
    defaults: { coord: { primary: 'claude', fallback: 'workbuddy' } },
    projects: { '/proj/a': { coord: { primary: 'x', fallback: 'y' } } },
  });
  const policy = loadPolicy(config);
  assert.deepEqual(policy.defaults.coord, { primary: 'claude', fallback: 'workbuddy' });
  assert.deepEqual(effectivePolicy(policy, '/proj/a').coord, { primary: 'x', fallback: 'y' });
  // 未覆盖 coord 的项目继承 defaults 覆盖后的值
  assert.deepEqual(effectivePolicy(policy, '/other').coord, { primary: 'claude', fallback: 'workbuddy' });
});

test('classifyKind honours an explicit coord kind', () => {
  assert.equal(classifyKind('执行波开发', 'coord'), 'coord');
  assert.equal(classifyKind('执行波开发', 'bogus'), 'dev'); // 未知显式值不生效，回退关键词
});
test('controlled DAG fallback keeps its adapter for native or controlled policy IDs and tiers', () => {
  const policy = { defaults: { ...DEFAULT_POLICY }, projects: {} };
  assert.equal(resolveFallback('dev', 'coord-acp-workbuddy', { policy }), 'coord-acp-claude');
  assert.equal(resolveFallback('dev', 'coord-acp-workbuddy-tier-heavy', { policy }), 'coord-acp-claude-tier-heavy');
  assert.equal(resolveFallback('dev', 'coord-acp-claude', { policy }), null);
});

test('single-platform policy explicitly disables self detours at every tier', () => {
  const { config } = rootWithPolicy({ defaults: { coord: { primary: 'coord-acp-only', fallback: 'coord-acp-only' } } });
  const policy = loadPolicy(config);
  assert.equal(resolveFallback('coord', 'coord-acp-only', { policy }), null);
  assert.equal(resolveFallback('coord', 'coord-acp-only-tier-standard', { policy }), null);
});

test('controlled policy IDs preserve native business fallback routing with and without tiers', () => {
  const { config } = rootWithPolicy({ defaults: { dev: { primary: 'coord-acp-codex', fallback: 'coord-acp-claude' } } });
  const policy = loadPolicy(config);
  assert.equal(resolveFallback('dev', 'codex', { policy }), 'claude');
  assert.equal(resolveFallback('dev', 'codex-tier-standard', { policy }), 'claude-tier-standard');
  assert.equal(resolveFallback('dev', 'coord-acp-codex-tier-standard', { policy }), 'coord-acp-claude-tier-standard');
});
