import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { ConsoleWorkerRequests } from '../src/console-acp-worker.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

function fixture(t, { initializeDelayMs = 0, modeMismatch = false, sessionLaunch } = {}) {
  const temporary = mkdtempSync(path.resolve('node_modules/worker-identity-'));
  const git = name => {
    const dir = path.join(temporary, name);
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', dir], { cwd: temporary, stdio: 'ignore' });
    return realpathSync(dir);
  };
  const root = git('registered');
  const metadata = git('metadata');
  const outside = git('registered-extra');
  const nested = git('registered/nested');
  const alias = path.join(temporary, 'alias');
  symlinkSync(root, alias, 'dir');
  symlinkSync(outside, path.join(root, 'escape'), 'dir');
  symlinkSync(nested, path.join(root, 'nested-alias'), 'dir');
  const command = ['/fixture/codebuddy', '--acp', '--permission-mode', 'default'];
  const model = 'fixture-registered-model';
  const rulesFile = path.join(metadata, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { buddy: { use: 'console-acp', access: 'edit', command, model } }, rules: [] }));
  const fakes = [];
  const launch = { use: 'acp', platform: 'buddy', label: 'fixture', command, model };
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false,
    sessionLaunch: sessionLaunch || (() => launch),
    spawnFn: () => {
      const fake = fakeAcp({ initializeDelayMs, modeMismatch, updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'fixture final reply' } }] });
      fakes.push(fake);
      return fake.child;
    } });
  const requests = new ConsoleWorkerRequests(manager);
  const config = { rulesFile, projectRoots: [root] };
  const body = { cwd: root, command, model, prompt: 'fixture business', requestId: randomUUID() };
  t.after(async () => {
    for (const session of manager.list()) await manager.close(session.id);
    manager.dispose();
    rmSync(temporary, { recursive: true, force: true });
  });
  return { root, nested, outside, alias, config, body, requests, manager, fakes, launch };
}

const aliases = {
  'trailing slash': f => `${f.root}/`,
  dot: f => `${f.root}/.`,
  'dot-dot': f => `${f.root}/nested/..`,
  symlink: f => f.alias,
  'symlink trailing slash': f => `${f.alias}/`,
};

for (const [name, alias] of Object.entries(aliases)) for (const aliasFirst of [false, true]) {
  test(`worker ${name} shares one workspace identity (${aliasFirst ? 'alias' : 'canonical'} first)`, async t => {
    const f = fixture(t);
    const first = await f.requests.start(f.config, { ...f.body, cwd: aliasFirst ? alias(f) : f.root });
    await assert.rejects(async () => f.requests.start(f.config, { ...f.body, requestId: randomUUID(), cwd: aliasFirst ? f.root : alias(f) }), error => {
      assert.equal(error.status, 409);
      assert.equal(error.conflict.sessionId, first.id);
      return true;
    });
    assert.equal(first.project, f.root);
    assert.equal(first.cwd, f.root);
    assert.equal(f.fakes.length, 1, 'an alias must not spawn a second writer');
    assert.equal(f.fakes[0].requests.find(item => item.method === 'session/new').params.cwd, f.root);
  });
}

test('worker containment uses real paths for both registered roots and nested workspace symlinks', async t => {
  const f = fixture(t);
  const config = { ...f.config, projectRoots: [f.alias] };
  const session = await f.requests.start(config, { ...f.body, cwd: path.join(f.root, 'nested-alias') });
  assert.equal(session.project, f.nested);
  assert.equal(session.cwd, f.nested);
  await assert.rejects(async () => f.requests.start(config, { ...f.body, requestId: randomUUID(), cwd: f.nested }), error => error.status === 409);
  assert.equal(f.fakes.length, 1);
});

test('worker containment rejects sibling, dot-dot escape, and out-of-root symlink workspaces before spawn', async t => {
  const f = fixture(t);
  for (const cwd of [f.outside, `${f.root}/../registered-extra`, path.join(f.root, 'escape'), `${f.root}/escape/`]) {
    assert.throws(() => f.requests.start(f.config, { ...f.body, requestId: randomUUID(), cwd }), /inside a registered project root/);
  }
  assert.equal(f.fakes.length, 0);
});

test('worker containment follows symlinks before dot-dot in cwd and registered roots', async t => {
  const f = fixture(t);
  await assert.rejects(async () => f.requests.start(f.config, { ...f.body, cwd: `${f.root}/escape/..` }), /inside a registered project root/);
  // escape/.. is the fixture parent on disk, so it contains the outside Git repository.
  const session = await f.requests.start({ ...f.config, projectRoots: [`${f.root}/escape/..`] }, { ...f.body, cwd: f.outside });
  assert.equal(session.cwd, f.outside);
  assert.equal(f.fakes.length, 1);
});

for (const workerFirst of [false, true]) test(`worker and normal sessions share the actual workspace (${workerFirst ? 'worker' : 'normal'} first)`, async t => {
  const f = fixture(t);
  const first = workerFirst ? await f.requests.start(f.config, f.body)
    : await f.manager.start({ kind: 'normal', project: f.alias, prompt: 'normal fixture' });
  await assert.rejects(async () => workerFirst
    ? f.manager.start({ kind: 'normal', project: f.alias, prompt: 'normal fixture' })
    : f.requests.start(f.config, f.body), error => error.status === 409 && error.conflict.sessionId === first.id);
  assert.equal(f.fakes.length, 1);
});

test('concurrent worker aliases cannot pass the slot guard during ACP initialization', async t => {
  const f = fixture(t, { initializeDelayMs: 40 });
  const starts = [f.root, `${f.root}/`, `${f.root}/nested/..`, `${f.alias}/`].map(cwd =>
    Promise.resolve().then(() => f.requests.start(f.config, { ...f.body, requestId: randomUUID(), cwd })));
  const results = await Promise.allSettled(starts);
  assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
  assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason.status), [409, 409, 409]);
  assert.equal(f.fakes.length, 1);
});

test('normal launch rechecks the slot after an overlapping worker reserves an alias', async t => {
  let releaseLaunch;
  const f = fixture(t, { sessionLaunch: () => new Promise(resolve => { releaseLaunch = resolve; }) });
  const normal = f.manager.start({ kind: 'normal', project: f.alias, prompt: 'normal fixture' });
  const checked = assert.rejects(normal, error => error.status === 409);
  try {
    await f.requests.start(f.config, f.body);
  } finally { releaseLaunch(f.launch); }
  await checked;
  assert.equal(f.fakes.length, 1);
});

test('normal initialization reserves its aliased workspace against a concurrent worker', async t => {
  const f = fixture(t, { initializeDelayMs: 40 });
  const normal = f.manager.start({ kind: 'normal', project: f.alias, prompt: 'normal fixture' });
  await waitFor(() => f.fakes[0]?.requests.some(item => item.method === 'initialize'));
  const checked = assert.rejects(Promise.resolve().then(() => f.requests.start(f.config, f.body)), error => error.status === 409);
  await Promise.all([normal, checked]);
  assert.equal(f.fakes.length, 1);
});

test('canonical identity preserves registered command/model checks and raw request/receipt binding', async t => {
  const f = fixture(t);
  for (const patch of [{ command: ['/fixture/unregistered'] }, { model: 'unregistered-model' }]) {
    assert.throws(() => f.requests.start(f.config, { ...f.body, ...patch }), /command\/model is not registered/);
  }
  const session = await f.requests.start(f.config, f.body);
  assert.throws(() => f.requests.start(f.config, { ...f.body, cwd: `${f.root}/` }), /different payload/);
  await waitFor(() => f.manager.list().find(item => item.id === session.id)?.status === 'idle');
  assert.deepEqual(f.requests.finish(f.body.requestId), { text: 'fixture final reply' });
  await f.requests.cancel(f.body.requestId);
  const repair = { ...f.body, requestId: randomUUID(), resume: f.body.requestId,
    prompt: '你上一条消息的回执读不懂（fixture）。你做过的事不要重做，也不要调用任何工具，只把最后一条消息按格式重写一遍：第一行是结论，末尾一个标记为 agent-autoloop 的代码块，里面是合法的 JSON。' };
  // #707/#708 起：resume 不再要求 cwd 逐字节一致——工作区以原请求档案为准（Hub 修复/投递轮带的是规则 cwd），
  // 身份改由启动器/命令/模型比对兜底；同一 requestId 的重放按幂等返回同一会话。
  await f.requests.start(f.config, { ...repair, cwd: `${f.root}/` });
  await f.requests.start(f.config, repair);
  assert.equal(f.fakes.length, 2);
  await waitFor(() => f.fakes[1].requests.some(item => item.method === 'session/prompt'));
  const sent = f.fakes[1].requests.find(item => item.method === 'session/prompt').params.prompt;
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(JSON.stringify('fixture final reply')));
});

test('canonical worker identity still requires ACP mode readback before sending business', async t => {
  const f = fixture(t, { modeMismatch: true });
  await assert.rejects(f.requests.start(f.config, { ...f.body, cwd: f.alias }), /default/);
  assert.equal(f.fakes.length, 1);
  assert.equal(f.fakes[0].requests.some(item => item.method === 'session/prompt'), false);
  assert.equal(f.manager.list().length, 0);
});

test('identity guard preserves separate workspace and kind slots and releases closed worker aliases', async t => {
  const f = fixture(t);
  await f.requests.start(f.config, f.body);
  await f.requests.start(f.config, { ...f.body, requestId: randomUUID(), cwd: f.nested });
  await f.manager.start({ kind: 'design', project: f.root, prompt: 'fixture design' });
  assert.equal(f.manager.list().length, 3);
  await f.requests.cancel(f.body.requestId);
  const replacement = await f.requests.start(f.config, { ...f.body, requestId: randomUUID(), cwd: f.alias });
  assert.equal(replacement.cwd, f.root);
  assert.equal(f.manager.list().length, 3);
  assert.equal(f.fakes.length, 4);
});
