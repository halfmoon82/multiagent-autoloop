import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SWEEP_STATE_FILE, createPrReviewSweeper, isDagOwnedPr } from '../src/pr-review-sweep.mjs';

const AT = Date.parse('2026-12-25T00:00:00Z');
const HEAD = 'a'.repeat(40);
const BRANCH = 'feat/dag-dagrun-test1234-abcdef-node-a';

function fixture(t) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'pr-dag-owner-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, 'repo');
  const worktree = path.join(project, '.worktrees', 'node-a');
  const root = path.join(base, 'home');
  mkdirSync(project);
  mkdirSync(root);
  const git = args => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/name.git']);
  git(['worktree', 'add', '-qb', BRANCH, worktree]);
  const rules = [
    { name: 'PR独立审阅', cwd: project, when: { source: 'local', types: ['chain.pr.review'] } },
    { name: 'PR返工', cwd: project, when: { source: 'local', types: ['chain.pr.rework'] } },
  ];
  const pr = { number: 7, state: 'OPEN', title: 'DAG node PR', isDraft: false, headRefName: BRANCH, headSha: HEAD, repo: 'owner/name' };
  const item = { number: 7, repo: 'owner/name', branch: BRANCH, project, session: 'author', round: 1, reviewHead: HEAD, at: AT };
  const audit = [{ at: new Date(AT).toISOString(), kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'worker-session', project: worktree, command: `gh pr create --head ${BRANCH} --repo owner/name` }];
  const dagRun = {
    runId: 'dagrun-test1234-abcdef', status: 'claimed', project,
    prs: [{ prUrl: 'https://github.com/owner/name/pull/7', nodeId: 'node-a', state: 'open' }],
    publish: { nodes: { 'node-a': { branch: BRANCH, prUrl: 'https://github.com/owner/name/pull/7', state: 'review' } } },
  };
  const readState = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  return { root, project, worktree, rules, pr, item, audit, dagRun, readState };
}

test('isDagOwnedPr matches registered PRs and publish branch, and ignores finished DAG runs', () => {
  const project = '/tmp/dag-owner-project';
  const active = { status: 'claimed', project, prs: [{ prUrl: 'https://github.com/owner/name/pull/7' }, { prUrl: 'https://github.com/owner/name/pull/12', branch: 'feat/rework-patch' }], publish: { nodes: { n1: { branch: BRANCH, prUrl: 'https://github.com/owner/name/pull/7' } } } };
  assert.equal(isDagOwnedPr([active], { number: 7, repo: 'owner/name' }, [project]), true);
  assert.equal(isDagOwnedPr([{ status: 'queued', project, publish: { nodes: { n1: { branch: BRANCH } } } }], { number: 8, repo: 'owner/name', branch: BRANCH }, [project]), true);
  assert.equal(isDagOwnedPr([{ ...active, status: 'done' }], { number: 7, repo: 'owner/name' }, [project]), false);
  assert.equal(isDagOwnedPr([{ ...active, status: 'cancelled' }], { number: 7, repo: 'owner/name' }, [project]), false);
  assert.equal(isDagOwnedPr([active], { number: 99, repo: 'owner/name', branch: 'feat/other' }, [project]), false);
  assert.equal(isDagOwnedPr([active], { number: 12, repo: 'owner/name', branch: 'feat/rework-patch' }, [project]), false, '关联但非节点自身的补丁 PR 仍由独立 PR 审阅链负责');
});

test('active DAG node PR is not auto-registered into standalone PR review chain', async t => {
  const f = fixture(t);
  const posted = [];
  const sweeper = createPrReviewSweeper({
    root: f.root, now: () => AT, log: () => {}, readRules: async () => f.rules,
    readAudit: async () => f.audit, lookupPr: async () => f.pr, readRuns: async () => [], wake: async () => {},
    readDagRuns: async () => [f.dagRun], postEvent: async event => { posted.push(event); },
  });
  const result = await sweeper.sweep();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.requested, []);
  assert.deepEqual(result.skippedDag, [7]);
  assert.equal(posted.filter(event => /review|rework/.test(String(event.type))).length, 0);
  assert.deepEqual(Object.keys(f.readState().prs), []);
});

test('already tracked DAG node PR does not trigger PR-chain rework, wake or self-heal, then falls back after DAG done', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify({ prs: { 'owner/name#feat-dag': { ...f.item } }, reported: {} }));
  const posted = [];
  const woken = [];
  const changesRun = { id: 91, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES', events: [{ type: 'chain.pr.review', subject: 'pr-7' }] };
  const sweeper = createPrReviewSweeper({
    root: f.root, now: () => AT + 60_000, log: () => {}, readRules: async () => f.rules,
    readAudit: async () => [], lookupPr: async () => f.pr, lookupPrState: async () => f.pr,
    readRuns: async () => [changesRun], wake: async (id, text) => { woken.push([id, text]); },
    readDagRuns: async () => [f.dagRun], postEvent: async event => { posted.push(event); return { event: 500 + posted.length }; },
  });
  const skipped = await sweeper.sweep();
  assert.deepEqual(skipped.errors, []);
  assert.deepEqual(skipped.reworked, []);
  assert.equal(posted.filter(event => /rework/.test(String(event.type))).length, 0);
  assert.deepEqual(woken, []);

  f.dagRun.status = 'done';
  const fallback = await sweeper.sweep();
  assert.deepEqual(fallback.errors, []);
  assert.ok(fallback.requested.includes(7) || fallback.reworked.includes(7), 'once DAG ends, open PR returns to standalone PR review chain');
  assert.ok(posted.length > 0);
});
