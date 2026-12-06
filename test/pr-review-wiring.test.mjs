import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildPrReviewWiring } from '../src/pr-review-wiring.mjs';
import { createReviewClaims } from '../src/review-claim.mjs';
import { parseArgs } from '../scripts/review-claim.mjs';

const options = { source: 'local', worker: 'w', agent: 'reviewer', project: '/project', consoleDir: '/console', root: '/runtime', node: '/node' };
const rules = () => ({ sources: { local: {} }, agents: { reviewer: { use: 'codex', worker: 'w', access: 'edit' } }, rules: [] });

test('installs review, rework and sweep once without changing unrelated rules', () => {
  const input = rules();
  input.rules.push({ name: 'existing', when: { source: 'local', types: ['other'] }, to: 'reviewer' });
  const result = buildPrReviewWiring(input, options);
  assert.deepEqual(input, rulesWithExisting());
  assert.deepEqual(result.rules.map(r => r.name), ['existing', 'PR独立审阅', 'PR返工', 'PR审阅链巡检']);
  assert.deepEqual(buildPrReviewWiring(result, options), result);
  assert.equal(result.agents['pr-review-sweep'].use, 'command');
  assert.equal(result.agents['pr-review-executor'].access, 'full');
  assert.equal(result.rules.find(rule => rule.name === 'PR独立审阅').to, 'pr-review-executor');
  assert.match(result.rules.find(rule => rule.name === 'PR独立审阅').prompt, /rework-/);
  const rework = result.rules.find(rule => rule.name === 'PR返工');
  assert.match(rework.prompt, /detached worktree/);
  assert.match(rework.prompt, /HEAD:<原分支>/);
});

function rulesWithExisting() {
  const value = rules();
  value.rules.push({ name: 'existing', when: { source: 'local', types: ['other'] }, to: 'reviewer' });
  return value;
}

test('CHANGES releases this run claim so a new review run can claim the reworked head', async () => {
  const repo = 'owner/repo';
  const prompt = buildPrReviewWiring(rules(), { ...options, repo }).rules.find(rule => rule.name === 'PR独立审阅').prompt;
  const releaseCommand = /`(node scripts\/review-claim\.mjs release [^`]+)`/.exec(prompt)?.[1];
  assert.ok(releaseCommand, 'review prompt must provide the release command before ending the run');
  assert.match(prompt, /退出码 3 立即停止/);
  assert.match(prompt, /释放成功后才.*VERDICT: CHANGES/);
  assert.match(prompt, /BLOCKED.*释放/);

  let head = 'aaa1111';
  let time = Date.parse('2026-12-06T12:00:00Z');
  const comments = [];
  const claims = createReviewClaims({ now: () => time, runner: async (_command, args) => {
    assert.ok(args.includes(repo), 'all claim operations must target the configured repository');
    if (args[1] === 'view') return { stdout: JSON.stringify({ state: 'OPEN', headRefOid: head, comments }) };
    assert.equal(args[1], 'comment');
    comments.push({ body: args[args.indexOf('--body') + 1], createdAt: new Date(++time).toISOString() });
    return { stdout: '' };
  } });
  const first = { pr: '699', repo, holder: 'hub-pr-review-first' };
  const next = { ...first, holder: 'hub-pr-review-next' };
  assert.equal((await claims.claim(first)).ok, true);
  assert.deepEqual(await claims.claim(next), { ok: false, reason: 'held', holder: first.holder });
  const releaseArgs = releaseCommand.replace('<PR号>', first.pr).replace('<本次holder>', first.holder).split(' ').slice(3);
  assert.equal((await claims.release(parseArgs(releaseArgs))).ok, true);
  time += 10 * 60_000;
  head = 'bbb2222';
  assert.deepEqual(await claims.claim(next), { ok: true, holder: next.holder, head });
  assert.deepEqual(await claims.claim({ ...first, holder: 'hub-pr-review-concurrent' }), { ok: false, reason: 'held', holder: next.holder });
});

test('refuses overlapping subscriptions and existing custom names', () => {
  for (const conflict of [
    { name: 'custom', when: { source: 'local', types: ['chain.pr.*'] }, to: 'reviewer' },
    { name: 'PR独立审阅', when: { source: 'local', types: ['other'] }, to: 'reviewer' },
  ]) {
    const input = rules(); input.rules.push(conflict);
    assert.throws(() => buildPrReviewWiring(input, options), /冲突/);
  }
});

test('installer validates before replacing rules and reentry does not create another backup', t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/pr-review-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const consoleDir = path.join(root, 'console');
  mkdirSync(path.join(consoleDir, 'scripts'), { recursive: true });
  mkdirSync(path.join(root, 'app/bin'), { recursive: true });
  writeFileSync(path.join(consoleDir, 'scripts/pr-review-sweep.mjs'), '');
  const check = path.join(root, 'app/bin/agent-autoloop.ts');
  writeFileSync(check, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:1', owner: 'fixture', source: { name: 'local' }, worker: { name: 'w' } }));
  const file = path.join(root, 'rules.json');
  const original = JSON.stringify(rules());
  writeFileSync(file, original);
  const args = ['scripts/install-pr-review-wiring.mjs', '--project', root, '--console-dir', consoleDir, '--agent', 'reviewer', '--repo', 'owner/repo', '--apply'];
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: root };
  assert.notEqual(spawnSync(process.execPath, args, { env }).status, 0);
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(readdirSync(root).some(name => name.startsWith('rules.json.bak-pr-review')), false);
  writeFileSync(check, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  execFileSync(process.execPath, args, { env });
  const saved = readFileSync(file, 'utf8');
  execFileSync(process.execPath, args, { env });
  assert.equal(readFileSync(file, 'utf8'), saved);
  assert.equal(readdirSync(root).filter(name => name.startsWith('rules.json.bak-pr-review')).length, 1);
});
