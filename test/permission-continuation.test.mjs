import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { ConsoleWorkerRequests } from '../src/console-acp-worker.mjs';
import { randomUUID } from 'node:crypto';
import { fakeAcp, ALLOW_ONCE, waitFor } from './fake-acp.mjs';

function fixture(t, { platform = 'codex', operation = 'absolute', hub = false, waitForPermissions = true } = {}) {
  const root = realpathSync(mkdtempSync(path.join(process.cwd(), '.permission-continuation-')));
  const project = path.join(root, 'project'); const outside = path.join(root, 'outside');
  mkdirSync(project); mkdirSync(outside);
  execFileSync('git', ['init', '-q', '-b', 'main', project], { cwd: root });
  const destination = path.join(outside, 'result.txt');
  const link = path.join(project, 'linked'); symlinkSync(outside, link);
  const target = operation === 'symlink' ? path.join(link, 'result.txt') : destination;
  const toolCall = operation === 'redirect'
    ? { toolCallId: 'original-operation', kind: 'execute', title: 'write result', rawInput: { command: `printf %s WIRING_OK > '${target}'`, cwd: project } }
    : operation === 'cwd'
    ? { toolCallId: 'original-operation', kind: 'execute', title: 'write result', rawInput: { command: 'node write-result.mjs', cwd: outside } }
    : { toolCallId: 'original-operation', kind: 'edit', title: 'write result', locations: [{ path: target }] };
  const fake = fakeAcp({ permissions: [{ toolCall, options: ALLOW_ONCE }], waitForPermissions,
    updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'operation completed' } }] });
  // A real side effect occurs only after the original permission response, not when a new task is dispatched.
  let buffer = ''; let writes = 0;
  fake.child.stdin.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      if (message.id === 'perm-0' && message.result?.outcome?.optionId === 'allow') { appendFileSync(target, 'original operation\n'); writes++; }
    }
  });
  const launch = { use: platform, platform, label: platform, ...(platform === 'acp' ? { command: ['/fixture/acp'] } : {}) };
  const hubAdapter = hub ? { postTurn: async () => ({ event: 1 }), readStatus: async () => ({ runs: [{ run: 1, state: 'claimed' }] }), readState: async () => ({}), cancelRun: async () => ({}) } : false;
  const manager = new SchedulingSessionManager({ cwd: root, archiveRoot: path.join(root, 'runtime'), hubScheduling: hubAdapter, spawnFn: () => fake.child, settleMs: 0 });
  t.after(async () => {
    for (const session of manager.list()) await manager.close(session.id);
    manager.dispose();
    await new Promise(resolve => setImmediate(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  return { root, project, destination, fake, manager, launch, writes: () => writes };
}

for (const platform of ['codex', 'claude', 'acp']) for (const operation of ['absolute', 'cwd', 'symlink', 'redirect']) for (const choice of ['allow', 'reject']) {
  test(`${platform}: ${operation} cross-workspace ${choice} resumes the original operation exactly once or writes nothing`, async t => {
    const f = fixture(t, { platform, operation });
    const session = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch });
    await waitFor(() => f.manager.list()[0]?.pendingPermissions.length === 1);
    assert.equal(existsSync(f.destination), false, 'no write before owner approval');
    const card = f.manager.list()[0].pendingPermissions[0];
    f.manager.answerPermission(session.id, card.id, choice);
    await waitFor(() => f.fake.outcomes['perm-0']);
    assert.equal(f.writes(), choice === 'allow' ? 1 : 0);
    assert.equal(existsSync(f.destination), choice === 'allow');
    if (choice === 'allow') assert.equal(readFileSync(f.destination, 'utf8'), 'original operation\n');
    assert.throws(() => f.manager.answerPermission(session.id, card.id, 'allow'), /已处理或已失效/);
    assert.equal(f.fake.requests.filter(request => request.method === 'session/prompt').length, 1, 'never redispatches the task');
    assert.ok(!f.fake.requests.some(request => request.params?.modeId === 'full-access' || request.params?.modeId === 'bypassPermissions'));
    await f.manager.close(session.id);
  });
}

for (const lifecycle of ['close', 'interrupt', 'restart']) {
  test(`unanswered authorization is invalidated on ${lifecycle}, with zero writes`, async t => {
    const f = fixture(t);
    const session = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch });
    await waitFor(() => f.manager.list()[0]?.pendingPermissions.length === 1);
    const card = f.manager.list()[0].pendingPermissions[0];
    if (lifecycle === 'close') await f.manager.close(session.id);
    else if (lifecycle === 'interrupt') await f.manager.send(session.id, '', { interrupt: true });
    else f.manager.dispose();
    assert.throws(() => f.manager.answerPermission(session.id, card.id, 'allow'), /不存在|已处理或已失效/);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.writes(), 0); assert.equal(existsSync(f.destination), false);
  });
}

test('Hub parent owns the permission card, notification and answer; one approval causes one write', async t => {
  const f = fixture(t, { hub: true });
  const parent = await f.manager.start({ project: f.project, prompt: 'schedule operation' });
  const notices = [];
  const notifier = new CardNotifier({ fetchState: async () => ({ cards: [] }), fetchSessions: () => f.manager.list(), notify: n => notices.push(n), routing: null });
  await notifier.poll();
  const child = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch, workerParent: parent.id });
  await waitFor(() => f.manager.list().find(s => s.id === parent.id)?.pendingPermissions.length === 1);
  await notifier.poll();
  const permissions = notices.filter(n => n.kind === 'permission-request');
  assert.equal(permissions.length, 1, 'one card must not notify for both parent and internal worker');
  assert.equal(permissions[0].sessionId, parent.id); assert.equal(permissions[0].badgeCount, 1);
  const card = f.manager.list().find(s => s.id === parent.id).pendingPermissions[0];
  f.manager.answerPermission(parent.id, card.id, 'allow');
  await waitFor(() => f.writes() === 1);
  await notifier.poll();
  assert.equal(notices.filter(n => n.kind === 'permission-request').length, 1);
  assert.throws(() => f.manager.answerPermission(parent.id, card.id, 'allow'), /已处理或已失效/);
  assert.equal(f.fake.requests.filter(request => request.method === 'session/prompt').length, 1);
  await f.manager.close(child.id); await f.manager.close(parent.id);
});

for (const lifecycle of ['close', 'interrupt']) {
  test(`Hub parent ${lifecycle} invalidates outstanding child approval`, async t => {
    const f = fixture(t, { hub: true });
    const parent = await f.manager.start({ project: f.project, prompt: 'schedule operation' });
    const child = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch, workerParent: parent.id });
    await waitFor(() => f.manager.list().find(s => s.id === parent.id)?.pendingPermissions.length === 1);
    const card = f.manager.list().find(s => s.id === parent.id).pendingPermissions[0];
    if (lifecycle === 'close') await f.manager.close(parent.id);
    else await f.manager.send(parent.id, '', { interrupt: true });
    assert.throws(() => f.manager.answerPermission(child.id, card.id, 'allow'), /已处理或已失效/);
    await waitFor(() => f.fake.outcomes['perm-0']);
    assert.equal(f.fake.outcomes['perm-0'].outcome, 'cancelled');
    f.fake.child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: 'late-permission', method: 'session/request_permission', params: { sessionId: 'fake-session', toolCall: { toolCallId: 'late-call', kind: 'edit', locations: [{ path: f.destination }] }, options: ALLOW_ONCE } })}\n`);
    await waitFor(() => f.fake.outcomes['late-permission']);
    assert.equal(f.fake.outcomes['late-permission'].outcome, 'cancelled', 'a late request cannot recreate a card after parent shutdown');
    assert.equal(f.writes(), 0); assert.equal(existsSync(f.destination), false);
    await f.manager.close(child.id);
  });
}

test('a malformed adapter cannot finish a child while its permission is displayed only on the parent', async t => {
  const f = fixture(t, { hub: true, waitForPermissions: false });
  const parent = await f.manager.start({ project: f.project, prompt: 'schedule operation' });
  const child = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch, workerParent: parent.id });
  await waitFor(() => f.manager.list().find(s => s.id === child.id)?.status === 'idle');
  const current = f.manager.list().find(s => s.id === child.id);
  assert.equal(current.pendingPermissions.length, 0); assert.equal(current.hasPendingPermissions, true);
  const requests = new ConsoleWorkerRequests(f.manager); const id = randomUUID();
  requests.requests.set(id, { session: { id: child.id } });
  assert.throws(() => requests.finish(id), /without a completed text response/);
  await f.manager.close(child.id); await f.manager.close(parent.id);
});

test('决策卡无 allow_always 选项时 canAlways=false，答 always 被拒且不消费卡片', async t => {
  const f = fixture(t, { platform: 'acp', operation: 'absolute' });
  const session = await f.manager.start({ kind: 'normal', project: f.project, prompt: 'perform one operation', workerLaunch: f.launch });
  await waitFor(() => f.manager.list()[0]?.pendingPermissions.length === 1);
  const card = f.manager.list()[0].pendingPermissions[0];
  assert.equal(card.canAlways, false, '上游只给 allow_once 时没有「始终允许」');
  assert.throws(() => f.manager.answerPermission(session.id, card.id, 'always'), /没有「始终允许」选项/);
  assert.equal(f.manager.list()[0].pendingPermissions.length, 1, '卡片未被消费，仍可正常答复');
  f.manager.answerPermission(session.id, card.id, 'reject');
  await waitFor(() => f.fake.outcomes['perm-0']);
});
