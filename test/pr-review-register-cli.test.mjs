// 登记待审阅 PR CLI：缺作者会话不投递（审阅链会因 authorSession 为空而 BLOCKED，PR #703 实证）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { promisify } from 'node:util';
import { SWEEP_STATE_FILE } from '../src/pr-review-sweep.mjs';

const execFileAsync = promisify(execFile);

test('register CLI refuses to post a review event without an author session', () => {
  const run = spawnSync(process.execPath, [path.resolve('scripts/pr-review-register.mjs'), '--repo', 'owner/name', '--pr', '7'], { encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_HOME: '' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--session/);
});

test('register CLI rejects malformed session ids', () => {
  const run = spawnSync(process.execPath, [path.resolve('scripts/pr-review-register.mjs'), '--repo', 'owner/name', '--pr', '7', '--session', '../x y'], { encoding: 'utf8', env: { ...process.env, AGENT_AUTOLOOP_HOME: '' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /--session/);
});

for (const linked of [false, true]) {
test(`register CLI resolves scheduling worker session and main project (${linked ? 'linked worktree' : 'main checkout'})`, async t => {
  const base = realpathSync(mkdtempSync(path.join(tmpdir(), 'pr-register-1058-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'home');
  const repoDir = path.join(base, 'repo');
  mkdirSync(root, { recursive: true });
  mkdirSync(repoDir, { recursive: true });

  execFileSync('git', ['init', '-q'], { cwd: repoDir });
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/owner/name.git'], { cwd: repoDir });
  const cwd = linked ? path.join(repoDir, '.worktrees', 'cli-test') : repoDir;
  if (linked) {
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], { cwd: repoDir });
    execFileSync('git', ['worktree', 'add', '-qb', 'fix/cli-test', cwd], { cwd: repoDir });
  }

  const schedSid = '581335f5-1111-4111-8111-111111111111';
  const workerSid = 'af36a02c-2222-4222-8222-222222222222';
  mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(root, 'console-sessions', `${schedSid}.json`), JSON.stringify({
    id: schedSid,
    kind: 'scheduling',
    project: repoDir,
    endStatus: 'active',
    updatedAt: '2026-12-15T07:00:00Z',
  }));
  mkdirSync(path.join(root, 'console-worker-continuations'), { recursive: true });
  writeFileSync(path.join(root, 'console-worker-continuations', `${workerSid}.json`), JSON.stringify({
    scheduling: true,
    parentSession: schedSid,
    session: { sessionId: workerSid },
  }));

  const posted = [];
  const hub = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/v1/events') posted.push(JSON.parse(body));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, duplicate: false }));
    });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => hub.close(resolve)));

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: `http://127.0.0.1:${hub.address().port}`,
    owner: 'owner-k',
    source: { name: 'local', key: 'src-k' },
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [{ name: 'PR独立审阅', cwd: repoDir, when: { source: 'local', types: ['chain.pr.review'] } }],
  }));

  const fakeGh = path.join(base, 'fake-gh.sh');
  writeFileSync(fakeGh, `#!/bin/sh\necho '{"number":15,"state":"OPEN","title":"feat: bench","isDraft":false,"headRefName":"feat/benchmark-plan-docs","headRefOid":"sha15"}'\n`);
  chmodSync(fakeGh, 0o755);

  const run = await execFileAsync(process.execPath, [
    path.resolve('scripts/pr-review-register.mjs'),
    '--repo', 'owner/name',
    '--pr', '15',
    '--session', workerSid,
  ], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_GH: fakeGh },
    timeout: 15000,
  });

  assert.match(run.stderr, /改为控制台调度会话/);
  assert.equal(posted.length, 1);
  assert.equal(JSON.parse(posted[0].detail).authorSession, schedSid, '投递事件的 authorSession 应自动解析为控制台调度会话 ID');
  assert.equal(JSON.parse(posted[0].detail).project, repoDir);
  const state = JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));
  assert.equal(state.prs['owner/name#feat/benchmark-plan-docs']?.session, schedSid);
  assert.equal(state.prs['owner/name#feat/benchmark-plan-docs']?.project, repoDir);
  assert.equal(state.prs['#feat/benchmark-plan-docs'], undefined);
});
}
