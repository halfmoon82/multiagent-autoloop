import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SWEEP_STATE_FILE, createPrReviewSweeper, recordRegisteredPr, registerPrForReview } from '../src/pr-review-sweep.mjs';

const AT = Date.parse('2026-12-22T00:00:00Z');
const HEAD = 'a'.repeat(40);

function fixture(t) {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'pr-project-root-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const project = path.join(base, 'repo');
  const worktree = path.join(project, '.worktrees', 'fix-review');
  const root = path.join(base, 'home');
  mkdirSync(project);
  mkdirSync(root);
  const git = args => execFileSync('git', args, { cwd: project, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture']);
  git(['remote', 'add', 'origin', 'https://github.com/owner/name.git']);
  git(['worktree', 'add', '-qb', 'fix/review', worktree]);
  const rules = [
    { name: 'PR独立审阅', cwd: project, when: { source: 'local', types: ['chain.pr.review'] } },
    { name: 'PR返工', cwd: project, when: { source: 'local', types: ['chain.pr.rework'] } },
  ];
  const pr = { number: 7, state: 'OPEN', title: 'Fix review routing', isDraft: false, headRefName: 'fix/review', headSha: HEAD, repo: 'owner/name' };
  const item = { number: 7, repo: 'owner/name', branch: 'fix/review', project: worktree, session: 'author', round: 1, reviewHead: HEAD, at: AT };
  const readState = () => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  return { base, root, project, worktree, rules, pr, item, readState };
}

test('direct tracking writes the main checkout and repairs a repeated legacy registration', t => {
  const f = fixture(t);
  const registration = { repo: 'owner/name', pr: 7, branch: 'fix/review', project: f.worktree, session: 'author' };
  assert.equal(recordRegisteredPr(f.root, registration), true);
  assert.equal(f.readState().prs['owner/name#fix/review'].project, f.project);

  const legacy = { prs: { 'owner/name#fix/review': { ...f.item, round: 2 } }, reported: {} };
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify(legacy));
  recordRegisteredPr(f.root, registration);
  const repaired = f.readState().prs['owner/name#fix/review'];
  assert.equal(repaired.project, f.project);
  assert.equal(repaired.round, 2, 're-registration preserves review progress');
});

test('tracking preserves a project directory outside Git', t => {
  const f = fixture(t);
  const project = path.join(f.base, 'not-a-repo');
  mkdirSync(project);
  recordRegisteredPr(f.root, { repo: 'owner/name', pr: 8, branch: 'fix/non-git', project });
  assert.equal(f.readState().prs['owner/name#fix/non-git'].project, project);
});

test('programmatic review registration emits the main checkout project', async t => {
  const f = fixture(t);
  const posted = [];
  const result = await registerPrForReview({
    repo: 'owner/name', pr: 7, project: f.worktree, session: 'author', rules: f.rules,
    lookupPr: async () => f.pr, postEvent: async event => { posted.push(event); },
  });
  assert.equal(result.registered, true);
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(posted[0].detail).project, f.project);
});

test('automatic registration from a linked worktree tracks the main checkout', async t => {
  const f = fixture(t);
  const posted = [];
  const sweeper = createPrReviewSweeper({
    root: f.root, now: () => AT, log: () => {}, readRules: async () => f.rules,
    readAudit: async () => [{ at: new Date(AT).toISOString(), kind: 'normal', decision: 'allowed', toolKind: 'execute', session: 'author', project: f.worktree, command: 'gh pr create --head fix/review --repo owner/name' }],
    lookupPr: async () => f.pr, readRuns: async () => [], wake: async () => {},
    postEvent: async event => { posted.push(event); },
  });
  const result = await sweeper.sweep();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.requested, [7]);
  assert.equal(f.readState().prs['owner/name#fix/review'].project, f.project);
  assert.equal(JSON.parse(posted[0].detail).project, f.project);
});

test('legacy worktree tracking routes CHANGES and persists the normalized project', async t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, SWEEP_STATE_FILE), JSON.stringify({ prs: { 'owner/name#fix/review': f.item }, reported: {} }));
  const posted = [];
  const sweeper = createPrReviewSweeper({
    root: f.root, now: () => AT, log: () => {}, readRules: async () => f.rules,
    readAudit: async () => [], lookupPr: async () => f.pr, wake: async () => {},
    readRuns: async () => [{ id: 91, rule: 'PR独立审阅', state: 'done', summary: 'VERDICT: CHANGES', events: [{ type: 'chain.pr.review', subject: 'pr-7' }] }],
    postEvent: async event => { posted.push(event); },
  });
  const result = await sweeper.sweep();
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.reworked, [7]);
  const event = posted.find(event => event.type === 'chain.pr.rework');
  assert.ok(event, 'CHANGES is handed to the project rework rule');
  assert.equal(JSON.parse(event.detail).pr, 7);
  assert.equal(f.readState().prs['owner/name#fix/review'].project, f.project);
});
