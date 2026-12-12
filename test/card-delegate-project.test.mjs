import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  CardDelegateError,
  buildDelegateRetryEvent,
  createCardDelegateStore,
  delegateOpenCard,
  delegateSubject,
  resolveProjectFromRunCwd,
} from '../src/card-delegate.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function makeFixture(t) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'card-delegate-proj-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const root = path.join(base, 'autoloop-home');
  mkdirSync(root, { recursive: true });
  const projectsRoot = path.join(base, 'projects');
  mkdirSync(projectsRoot, { recursive: true });

  const projectA = initGitRepo(path.join(projectsRoot, 'shop-api'));
  const registeredSchedProject = initGitRepo(path.join(base, 'external-registered', 'sched-biz'));
  const unregisteredGitDir = initGitRepo(path.join(base, 'unregistered', 'rogue-app'));

  // 打包/发布态控制台安装目录（无 .git）与 Git 检出态控制台安装目录（未登记为业务项目）
  const consoleReleaseDir = path.join(base, 'releases', 'nomoto-2.1.0');
  const consoleGitInstallDir = initGitRepo(path.join(base, 'console-install'));
  for (const dir of [consoleReleaseDir, consoleGitInstallDir]) {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.1.0' }));
    writeFileSync(path.join(dir, 'src', 'server.mjs'), '// console\n');
    writeFileSync(path.join(dir, 'scripts', 'sched-action.mjs'), '// sched-action\n');
  }
  const mirrorWorktree = path.join(root, 'dag-mirrors', 'abc123', '.worktrees', 'dag-run-1-slot-1');
  mkdirSync(mirrorWorktree, { recursive: true });

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: 'http://127.0.0.1:9',
    owner: 'owner-key',
    source: { name: 'local', key: 'source-key' },
    projectRoots: [projectsRoot],
  }, null, 2));

  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: {} },
    agents: {
      'sched-action': { use: 'command', worker: 'local', command: [process.execPath, path.join(consoleGitInstallDir, 'scripts', 'sched-action.mjs')] },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord', cwd: consoleGitInstallDir },
      { name: '调度动作执行', when: { source: 'local', types: ['sched.command'] }, to: 'sched-action', cwd: consoleGitInstallDir },
      { name: '业务巡检', when: { source: 'local', types: ['biz.check'] }, to: 'worker', cwd: registeredSchedProject },
    ],
  }, null, 2));

  return {
    base,
    root,
    projectsRoot,
    projectA,
    registeredSchedProject,
    unregisteredGitDir,
    consoleReleaseDir,
    consoleGitInstallDir,
    mirrorWorktree,
  };
}

test('源 run cwd 为控制台安装目录时，优先取源 run 触发事件 detail.project', async t => {
  const f = makeFixture(t);
  const runDir = path.join(f.root, 'worker', 'runs', '41001-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'command-1.sh'),
    `exec node worker.mjs '{"prompt":"x","cwd":"${f.consoleGitInstallDir}"}'\n`);
  writeFileSync(path.join(runDir, 'context.json'), JSON.stringify({
    events: [{
      id: 'evt-41001',
      type: 'scheduling.message',
      subject: 'scheduling:076ea445-demo',
      detail: JSON.stringify({ project: f.projectA, text: '巡检' }),
    }],
  }));

  const card = {
    id: 322,
    state: 'open',
    key: 'run:41001:failing',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '请处理',
    options: ['已处理'],
    project: f.consoleGitInstallDir, // 即使卡片被污染成安装目录，也必须优先用源 run 事件 project
  };

  assert.equal(resolveProjectFromRunCwd(f.root, card), f.projectA);

  const posted = [];
  const resolved = [];
  const res = await delegateOpenCard({
    card,
    store: createCardDelegateStore(),
    resolveProject: item => resolveProjectFromRunCwd(f.root, item),
    postEvent: async ev => { posted.push(ev); return { event: 9001 }; },
    resolveCard: async (id, reason) => { resolved.push([id, reason]); return { ok: true }; },
  });
  assert.equal(res.ok, true);
  assert.equal(posted.length, 1);
  assert.equal(resolved.length, 1);
  const detail = JSON.parse(posted[0].detail);
  assert.equal(detail.project, f.projectA);
  assert.equal(detail.projectSource, 'run-event');
});

test('无 worker/runs context.json 时，从 hub.db 源 run 触发事件 detail.project 解析项目', t => {
  const f = makeFixture(t);
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    `insert into projections values ('cards', '${JSON.stringify({ id: 323, run_id: null, key: 'run:41002:stopped' })}');`,
    `insert into projections values ('runs', '${JSON.stringify({ id: 41002, rule: '调度会话执行', events: [{ id: 'evt-41002', detail: JSON.stringify({ project: f.projectA }) }] })}');`,
    "insert into runs values (41002, '调度会话执行');",
  ]);
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 323 }), f.projectA);
});

test('项目解析按序回退：卡片 project → 包含 cwd 的已登记项目根（含子目录/worktree/已登记调度项目）', t => {
  const f = makeFixture(t);
  // 1. 无触发事件 project，卡片带合法已登记项目
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 401, project: f.projectA }), f.projectA);

  // 2. 卡片无 project，源 run cwd 是已登记项目的子目录 → 收拢到包含该 cwd 的已登记项目根
  const subDir = path.join(f.projectA, 'packages', 'api');
  mkdirSync(subDir, { recursive: true });
  const runSub = path.join(f.root, 'worker', 'runs', '41003-1');
  mkdirSync(runSub, { recursive: true });
  writeFileSync(path.join(runSub, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${subDir}"}'\n`);
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 402, run_id: 41003 }), f.projectA);

  // 3. 源 run cwd 为已登记项目下的 .worktrees 槽位 → 收拢到项目根
  const wtDir = path.join(f.projectA, '.worktrees', 'dag-run-9-slot-1');
  mkdirSync(wtDir, { recursive: true });
  const runWt = path.join(f.root, 'worker', 'runs', '41004-1');
  mkdirSync(runWt, { recursive: true });
  writeFileSync(path.join(runWt, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${wtDir}"}'\n`);
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 403, run_id: 41004 }), f.projectA);

  // 4. 在 projectRoots 外但已登记在非控制面业务规则中的调度项目 → 放行
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 404, project: f.registeredSchedProject }), f.registeredSchedProject);
});

test('拒绝控制台安装目录、发布目录、运行内部目录、控制面规则 cwd 与任何未登记目录', t => {
  const f = makeFixture(t);
  for (const bad of [
    f.consoleGitInstallDir,
    f.consoleReleaseDir,
    f.root,
    f.mirrorWorktree,
    f.unregisteredGitDir,
    path.join(f.base, 'not-even-exists'),
  ]) {
    assert.equal(resolveProjectFromRunCwd(f.root, { id: 500, project: bad }), null, `必须拒绝 ${bad}`);
  }

  // 源 run 是「调度会话执行」（控制面规则）且无触发事件 project，即使 hub.db runs.rule 指向它也绝不取其 cwd
  const runCtrl = path.join(f.root, 'worker', 'runs', '41010-1');
  mkdirSync(runCtrl, { recursive: true });
  writeFileSync(path.join(runCtrl, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${f.consoleGitInstallDir}"}'\n`);
  writeFileSync(path.join(runCtrl, 'context.json'), JSON.stringify({ events: [{ id: 'e', type: 'scheduling.message', detail: '{}' }] }));
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    "insert into projections values ('cards', '{\"id\":501,\"run_id\":41010}');",
    "insert into runs values (41010, '调度会话执行');",
  ]);
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 501 }), null);
});

test('无合法项目时 delegateOpenCard fail closed：不派发、不结案、不生成新卡，只写审计', async t => {
  const f = makeFixture(t);
  const store = createCardDelegateStore({ file: path.join(f.root, 'card-delegates.json') });
  const posted = [];
  const resolved = [];
  const audits = [];

  await assert.rejects(
    () => delegateOpenCard({
      card: { id: 601, state: 'open', title: '未知项目卡', text: '报错', project: f.consoleGitInstallDir },
      store,
      resolveProject: item => resolveProjectFromRunCwd(f.root, item),
      postEvent: async ev => { posted.push(ev); return { event: 1 }; },
      resolveCard: async (id, reason) => { resolved.push([id, reason]); return { ok: true }; },
      onAudit: entry => audits.push(entry),
    }),
    error => error instanceof CardDelegateError && error.code === 'PROJECT_UNRESOLVED',
  );

  assert.equal(posted.length, 0, '无项目时不得派发调度事件');
  assert.equal(resolved.length, 0, '无项目时不得静默结案原卡');
  assert.equal(store.listPending().length, 0);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].code, 'PROJECT_UNRESOLVED');
  assert.equal(store.listAudits().length, 1);
  const auditLog = path.join(f.root, 'logs', 'card-delegate-audit.jsonl');
  assert.ok(existsSync(auditLog), '必须落盘审计记录');
  assert.match(readFileSync(auditLog, 'utf8'), /PROJECT_UNRESOLVED/);
});

test('存量待重派记录在取消重派时重算项目：可纠正旧安装目录，无法解析则清空并拒绝重派', async t => {
  const f = makeFixture(t);

  // 场景 A：存量记录里被错误写成了控制台安装目录，但源 run 触发事件带有真实项目 → 重派时纠正为 projectA
  const runOk = path.join(f.root, 'worker', 'runs', '42001-1');
  mkdirSync(runOk, { recursive: true });
  writeFileSync(path.join(runOk, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${f.consoleGitInstallDir}"}'\n`);
  writeFileSync(path.join(runOk, 'context.json'), JSON.stringify({
    events: [{ id: 'evt-42001', type: 'scheduling.message', detail: JSON.stringify({ project: f.projectA }) }],
  }));
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    "insert into projections values ('cards', '{\"id\":701,\"run_id\":42001}');",
    "insert into projections values ('cards', '{\"id\":702,\"run_id\":42002}');",
  ]);

  const staleFixable = {
    cardId: 701,
    originId: 701,
    revision: 1,
    at: '2026-12-11T01:00:00Z',
    status: 'delegated',
    result: { event: 50001 },
    event: {
      id: 'console:card:701:delegate:r1',
      subject: delegateSubject(701),
      type: 'scheduling.message',
      summary: '卡片退回调度：卡 701',
      detail: JSON.stringify({ kind: 'card.delegate', cardId: 701, project: f.consoleGitInstallDir, title: '通知', text: '连续失败' }),
    },
  };
  const retriedOk = buildDelegateRetryEvent(staleFixable, { run: 60001, summary: 'worker cwd rejected' }, {
    resolveProject: card => resolveProjectFromRunCwd(f.root, card),
  });
  const okDetail = JSON.parse(retriedOk.detail);
  assert.equal(okDetail.project, f.projectA, '存量待重派记录必须重算并纠正控制台安装目录');
  assert.equal(okDetail.projectSource, 'run-event');

  // 场景 B：存量记录里是未登记/安装目录，且源 run 无法确定合法项目 → 重算为 null，GET /api/delegated-cards 不重派
  const staleUnfixable = {
    cardId: 702,
    originId: 702,
    revision: 1,
    at: '2026-12-11T01:00:00Z',
    status: 'delegated',
    result: { event: 50002 },
    event: {
      id: 'console:card:702:delegate:r1',
      subject: delegateSubject(702),
      type: 'scheduling.message',
      summary: '卡片退回调度：卡 702',
      detail: JSON.stringify({ kind: 'card.delegate', cardId: 702, project: f.unregisteredGitDir, title: '通知', text: '连续失败' }),
    },
  };
  const retriedBad = buildDelegateRetryEvent(staleUnfixable, { run: 60002, summary: 'worker cwd rejected' }, {
    resolveProject: card => resolveProjectFromRunCwd(f.root, card),
  });
  assert.equal(JSON.parse(retriedBad.detail).project, null, '非法存量项目重算后必须置空');

  // 端到端通过 GET /api/delegated-cards 核实：701 纠正重派，702 拒绝重派并标 failed
  const store = createCardDelegateStore();
  store.set(staleFixable.event.id, staleFixable);
  store.set(staleUnfixable.event.id, staleUnfixable);
  const posted = [];
  const hub = await fakeHub((req, res, body) => {
    if (req.url === '/v1/events/50001') return json(res, { event: 50001, runs: [{ run: 60001, state: 'cancelled', finishedAt: '2026-12-11T01:05:00Z', summary: 'worker cwd rejected' }] });
    if (req.url === '/v1/events/50002') return json(res, { event: 50002, runs: [{ run: 60002, state: 'cancelled', finishedAt: '2026-12-11T01:05:00Z', summary: 'worker cwd rejected' }] });
    if (req.url === '/v1/events' && req.method === 'POST') { posted.push(JSON.parse(body)); return json(res, { event: 59999 }); }
    if (req.url === '/v1/state') return json(res, { runs: [] });
    return json(res, {}, 404);
  });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-key',
    sourceKey: 'source-key',
    root: f.root,
    projectRoots: [f.projectsRoot],
    cardDelegateStore: store,
  });
  const url = await listen(server);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(posted.length, 1, '只有纠正出合法项目的 701 可重派，702 绝不空转重派');
    assert.equal(JSON.parse(posted[0].detail).project, f.projectA);
    assert.equal(body.cards.length, 1);
    assert.equal(body.cards[0].cardId, 701);
    assert.equal(body.failed.length, 1);
    assert.equal(body.failed[0].cardId, 702);
  } finally {
    await close(server);
    await close(hub.server);
  }
});

test('控制面规则 cwd 落在已登记 projectRoots 内时，缺 detail.project 的源 run 仍 fail closed，不把控制面规则 cwd 当业务项目', t => {
  const f = makeFixture(t);
  // 自举场景：控制台源码仓库本身位于 projectRoots 内，且「调度会话执行」规则 cwd 指向该仓库
  const selfRepo = initGitRepo(path.join(f.projectsRoot, 'multiagent-autoloop'));
  mkdirSync(path.join(selfRepo, 'src'), { recursive: true });
  writeFileSync(path.join(selfRepo, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.1.0' }));
  writeFileSync(path.join(selfRepo, 'src', 'server.mjs'), '// console\n');
  writeFileSync(path.join(f.root, 'rules.json'), JSON.stringify({
    sources: { local: {} },
    agents: {},
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord', cwd: selfRepo },
    ],
  }, null, 2));
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    "insert into projections values ('cards', '{\"id\":801,\"run_id\":43001}');",
    "insert into projections values ('cards', '{\"id\":802,\"run_id\":43002}');",
    "insert into runs values (43001, '调度会话执行');",
    "insert into runs values (43002, '调度会话执行');",
  ]);
  const runNoEventProject = path.join(f.root, 'worker', 'runs', '43001-1');
  mkdirSync(runNoEventProject, { recursive: true });
  writeFileSync(path.join(runNoEventProject, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${selfRepo}"}'\n`);
  writeFileSync(path.join(runNoEventProject, 'context.json'), JSON.stringify({ events: [{ id: 'e-801', type: 'scheduling.message', detail: '{}' }] }));

  assert.equal(resolveProjectFromRunCwd(f.root, { id: 801 }), null, '控制面规则源 run 缺 detail.project 时绝不取其 command cwd');

  // 若事件 detail.project 明确指向该自举业务项目，则优先从事件解析并放行
  const runExplicitSelf = path.join(f.root, 'worker', 'runs', '43002-1');
  mkdirSync(runExplicitSelf, { recursive: true });
  writeFileSync(path.join(runExplicitSelf, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${selfRepo}"}'\n`);
  writeFileSync(path.join(runExplicitSelf, 'context.json'), JSON.stringify({
    events: [{ id: 'e-802', type: 'scheduling.message', detail: JSON.stringify({ project: selfRepo }) }],
  }));
  assert.equal(resolveProjectFromRunCwd(f.root, { id: 802 }), selfRepo);
});
