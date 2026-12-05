import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { discoverGitProjects } from '../src/projects.mjs';
import { createProject } from '../src/project-create.mjs';

function fixture(t) {
  const root = realpathSync(mkdtempSync(path.join(process.cwd(), '.workspace-binding-')));
  t.workspaceManagers = [];
  t.after(async () => {
    for (const manager of t.workspaceManagers) for (const session of manager.list()) await manager.close(session.id);
    rmSync(root, { recursive: true, force: true });
  });
  const repo = name => {
    const dir = path.join(root, name);
    execFileSync('git', ['init', '-q', '-b', 'main', dir], { cwd: root });
    return dir;
  };
  return { root, repo };
}

function adapter({ holdPrompt = false } = {}) {
  const requests = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = { stdin, stdout, stderr: new PassThrough(), kill() { stdout.end(); } };
  let buffer = '';
  stdin.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const request = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      requests.push(request);
      if (!request.method || request.id === undefined) continue;
      if (holdPrompt && request.method === 'session/prompt') continue;
      const result = request.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fixture', version: '1' } }
        : request.method === 'session/new' ? { sessionId: 'fixture-session' }
          : request.method === 'session/set_config_option' ? { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] }
            : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  return { child, requests };
}

function managerFor(t, root, extra = {}) {
  const { holdPrompt = false, ...overrides } = extra;
  const spawned = [];
  const posts = [];
  const adapters = [];
  const launch = { use: 'acp', command: ['fixture-acp'], label: 'Fixture' };
  const manager = new SchedulingSessionManager({
    cwd: root, archiveRoot: root,
    sessionLaunch: () => launch,
    spawnFn: (command, args, options) => {
      spawned.push(options.cwd);
      const fake = adapter({ holdPrompt }); adapters.push(fake);
      return fake.child;
    },
    hubScheduling: { postTurn: async value => { posts.push(value); return { event: posts.length, routed: true, paused: false }; } },
    ...overrides,
  });
  t.workspaceManagers.push(manager);
  return { manager, spawned, posts, adapters, launch };
}

for (const kind of ['normal', 'design', 'scheduling']) {
  test(`${kind}: unavailable projects fail before spawning or posting to Hub`, async t => {
    const { root, repo } = fixture(t);
    const valid = repo('control-plane');
    const plain = path.join(root, 'plain'); mkdirSync(plain);
    const broken = path.join(root, 'broken'); mkdirSync(broken);
    writeFileSync(path.join(broken, '.git'), 'gitdir: missing-metadata\n');
    const wrongType = path.join(root, 'not-a-directory'); writeFileSync(wrongType, 'x');
    const { manager, spawned, posts } = managerFor(t, valid);
    for (const project of [path.join(root, 'gone'), 'owner/not-local', plain, broken, wrongType]) {
      await assert.rejects(manager.start({ kind, project, prompt: 'check workspace' }), /项目工作区不可用/);
    }
    assert.deepEqual(spawned, []);
    assert.deepEqual(posts, []);
    assert.deepEqual(manager.list(), []);
  });

  test(`${kind}: discovered alias uses one real workspace while preserving the registered project identity`, async t => {
    const { root, repo } = fixture(t);
    const project = repo('historical project');
    const alias = path.join(root, 'project alias'); symlinkSync(project, alias);
    const registered = discoverGitProjects({ roots: [alias], exclude: [] })[0].path;
    const { manager, spawned, posts, adapters } = managerFor(t, root);
    const session = await manager.start({ kind, project: registered, prompt: 'check workspace' });
    assert.equal(session.project, alias);
    assert.equal(session.cwd, project);
    assert.equal(manager.sessions.get(session.id).cwd, project, 'permissions consume this same cwd');
    if (kind === 'scheduling') {
      assert.deepEqual(spawned, []);
      assert.equal(posts[0].project, alias, 'existing Hub rules still match their registered identity');
    } else {
      assert.deepEqual(spawned, [project]);
      assert.equal(adapters[0].requests.find(r => r.method === 'session/new').params.cwd, project);
    }
    const archived = await manager.archive.read(session.id);
    assert.equal(archived.project, alias);
    await assert.rejects(manager.start({ kind, project, prompt: 'duplicate alias' }), /已有进行中/);
  });
}

test('worktree .git files and ACP load use the selected worktree, not its main repository', async t => {
  const { root, repo } = fixture(t);
  const main = repo('main');
  const metadata = path.join(main, '.git', 'worktrees', 'linked'); mkdirSync(metadata, { recursive: true });
  const worktree = path.join(root, 'linked worktree'); mkdirSync(worktree);
  writeFileSync(path.join(worktree, '.git'), `gitdir: ../main/.git/worktrees/linked\n`);
  const { manager, spawned, adapters, launch } = managerFor(t, root);
  const session = await manager.start({ kind: 'normal', project: worktree, prompt: 'resume', workerLaunch: launch, workerResume: 'previous-acp' });
  assert.equal(session.cwd, worktree);
  assert.deepEqual(spawned, [worktree]);
  assert.equal(adapters[0].requests.find(r => r.method === 'session/load').params.cwd, worktree);
  assert.equal(adapters[0].requests.some(r => r.method === 'session/new'), false);
});

test('Nomoto-created project supports all session kinds immediately after a discovery cache was populated', async t => {
  const { root } = fixture(t);
  discoverGitProjects({ roots: [root], exclude: [] });
  await assert.rejects(createProject({ name: 'fresh-project', root, gh: async () => { throw new Error('fixture has no remote'); } }), error => error.project?.path === path.join(root, 'fresh-project'));
  const project = path.join(root, 'fresh-project');
  const { manager, spawned, adapters, posts } = managerFor(t, root);
  for (const kind of ['normal', 'design', 'scheduling']) {
    const session = await manager.start({ kind, project, prompt: 'new project' });
    assert.equal(session.cwd, project);
  }
  assert.deepEqual(spawned, [project, project]);
  for (const fake of adapters) assert.equal(fake.requests.find(r => r.method === 'session/new').params.cwd, project);
  assert.equal(posts[0].project, project);
});

test('worker parent project mismatch fails before ACP spawn', async t => {
  const { root, repo } = fixture(t);
  const { manager, spawned, launch } = managerFor(t, root);
  const parent = await manager.start({ kind: 'scheduling', project: repo('parent'), prompt: 'parent' });
  await assert.rejects(manager.start({ kind: 'normal', project: repo('other'), prompt: 'worker', workerLaunch: launch, workerParent: parent.id }), /项目绑定不一致/);
  assert.deepEqual(spawned, []);
});

test('archive continuation rejects another project and a retargeted project symlink', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  const { manager } = managerFor(t, root);
  const session = await manager.start({ kind: 'normal', project: alias, prompt: 'original' });
  await manager.close(session.id);
  const next = managerFor(t, root);
  await assert.rejects(next.manager.start({ kind: 'normal', project: second, continuedFrom: session.id, prompt: 'mismatch' }), /项目绑定不一致/);
  unlinkSync(alias); symlinkSync(second, alias);
  await assert.rejects(next.manager.continueSession(session.id), /项目绑定不一致/);
  assert.deepEqual(next.spawned, []);
});

test('Hub restoration rejects a retargeted binding and still restores other projects', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  const { manager } = managerFor(t, root);
  const wrong = await manager.start({ project: alias, prompt: 'original' });
  const good = await manager.start({ project: second, prompt: 'valid' });
  unlinkSync(alias); symlinkSync(second, alias);
  const next = managerFor(t, root, { hubScheduling: { postTurn: async () => ({ event: 3 }), readStatus: async () => ({ runs: [] }) } });
  await assert.rejects(next.manager.restoreFromHub(), /项目绑定不一致/);
  assert.equal(next.manager.list().some(s => s.id === wrong.id), false);
  assert.equal(next.manager.list().find(s => s.id === good.id)?.cwd, second);
});

test('active follow-up rejects a moved project before sending another prompt', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  const { manager, adapters } = managerFor(t, root);
  const session = await manager.start({ kind: 'normal', project: alias, prompt: 'original' });
  await new Promise(resolve => setImmediate(resolve));
  unlinkSync(alias); symlinkSync(second, alias);
  await assert.rejects(manager.send(session.id, 'follow-up'), /项目绑定不一致/);
  assert.equal(adapters[0].requests.filter(r => r.method === 'session/prompt').length, 1);
});

test('an uncertain Hub startup cannot reuse its event identity after the project alias moves', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  let posts = 0;
  const { manager } = managerFor(t, root, { hubScheduling: {
    postTurn: async () => { posts++; throw new Error('Hub response lost'); },
  } });
  await assert.rejects(manager.start({ project: alias, prompt: 'original' }), /Hub response lost/);
  unlinkSync(alias); symlinkSync(second, alias);
  await assert.rejects(manager.start({ project: alias, prompt: 'original' }), /项目绑定不一致/);
  assert.equal(posts, 1);
});

test('restoring a legacy Hub archive saves its first validated workspace binding', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  const { manager } = managerFor(t, root);
  const original = await manager.start({ project: alias, prompt: 'legacy' });
  unlinkSync(path.join(root, 'console-sessions', `${original.id}.workspace.json`));
  const hubScheduling = { postTurn: async () => ({ event: 2 }), readStatus: async () => ({ runs: [] }) };
  const restored = managerFor(t, root, { hubScheduling });
  await restored.manager.restoreFromHub();
  assert.equal(restored.manager.list()[0].cwd, first);
  unlinkSync(alias); symlinkSync(second, alias);
  const next = managerFor(t, root, { hubScheduling });
  await assert.rejects(next.manager.restoreFromHub(), /项目绑定不一致/);
  assert.deepEqual(next.manager.list(), []);
});

test('queued steering rejects a retargeted project without losing the queued message', async t => {
  const { root, repo } = fixture(t);
  const first = repo('first'); const second = repo('second');
  const alias = path.join(root, 'selected'); symlinkSync(first, alias);
  const { manager, adapters } = managerFor(t, root, { holdPrompt: true });
  const session = await manager.start({ kind: 'normal', project: alias, prompt: 'original' });
  await manager.send(session.id, 'queued follow-up');
  const queued = manager.list()[0].queued[0];
  unlinkSync(alias); symlinkSync(second, alias);
  await assert.rejects(manager.steerQueued(session.id, queued.id), /项目绑定不一致/);
  assert.equal(manager.list()[0].queued[0].id, queued.id);
  assert.equal(adapters[0].requests.some(r => r.method === '_session/steering'), false);
});

for (const interrupt of [false, true]) {
  test(`Hub follow-up rechecks binding after async context reads (interrupt=${interrupt})`, async t => {
    const { root, repo } = fixture(t);
    const first = repo('first'); const second = repo('second');
    const alias = path.join(root, 'selected'); symlinkSync(first, alias);
    let moveOnRead = false;
    const posts = [];
    const { manager } = managerFor(t, root, { hubScheduling: {
      postTurn: async value => { posts.push(value); return { event: posts.length }; },
      readStatus: async () => ({ runs: [{ run: 1, state: 'claimed' }] }),
      cancelRun: async () => {},
      readState: async () => {
        if (moveOnRead) { unlinkSync(alias); symlinkSync(second, alias); moveOnRead = false; }
        return {};
      },
    } });
    const session = await manager.start({ project: alias, prompt: 'original' });
    moveOnRead = true;
    await assert.rejects(manager.send(session.id, 'follow-up', { interrupt }), /项目绑定不一致/);
    assert.equal(posts.length, 1, 'a changed binding must never emit a follow-up event');
    assert.equal(manager.list()[0].messages.filter(message => message.role === 'user').length, 1);
  });
}

test('closed Hub archives clear stale delivery markers even when their project is unavailable', async t => {
  const { root, repo } = fixture(t);
  const project = repo('closed-project');
  const { manager } = managerFor(t, root);
  const original = await manager.start({ project, prompt: 'original' });
  await manager.close(original.id);
  const marker = path.join(root, 'scheduling-delivery', `start-${createHash('sha256').update(project).digest('hex')}.json`);
  writeFileSync(marker, JSON.stringify({ id: original.id }));
  rmSync(path.join(project, '.git'), { recursive: true });
  const restored = managerFor(t, root, { hubScheduling: {
    postTurn: async () => ({ event: 2 }), readStatus: async () => ({ runs: [] }),
  } });
  await restored.manager.restoreFromHub();
  assert.equal(existsSync(marker), false);
  assert.deepEqual(restored.manager.list(), []);
  mkdirSync(path.join(project, '.git'));
  const next = await restored.manager.start({ project, prompt: 'new session' });
  assert.notEqual(next.id, original.id);
});

for (const lostReply of [false, true]) {
  test(`Hub child accepts its validated parent before the first response (lostReply=${lostReply})`, async t => {
    const { root, repo } = fixture(t);
    const project = repo('parent');
    let parentId;
    let child;
    const setup = managerFor(t, root, { hubScheduling: {
      postTurn: async ({ sessionId }) => {
        parentId = sessionId;
        if (lostReply) throw new Error('Hub response lost');
        child = await setup.manager.start({ kind: 'normal', project, prompt: 'child', workerLaunch: setup.launch, workerParent: sessionId });
        return { event: 1 };
      },
    } });
    if (lostReply) {
      await assert.rejects(setup.manager.start({ project, prompt: 'parent' }), /Hub response lost/);
      // A dispatched worker can arrive after the failed response and a console restart.
      const next = managerFor(t, root);
      child = await next.manager.start({ kind: 'normal', project, prompt: 'child', workerLaunch: next.launch, workerParent: parentId });
      assert.equal(next.spawned.length, 1);
    } else {
      await setup.manager.start({ project, prompt: 'parent' });
      assert.equal(setup.spawned.length, 1);
    }
    assert.equal(child.cwd, project);
  });
}
