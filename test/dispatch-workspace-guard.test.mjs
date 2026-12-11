import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { assertDagConsumers, assertDispatchWorkspace, validateDispatchWorkspace } from '../src/dag-wiring.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { dagEventType } from '../src/dag-runtime.mjs';

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function fakeAcpProcess() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const child = { stdin, stdout, stderr: new PassThrough(), kill() { stdout.end(); } };
  let buffer = '';
  stdin.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const req = JSON.parse(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!req.method || req.id === undefined) continue;
      const result = req.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: 'fixture', version: '1' } }
        : req.method === 'session/new' ? { sessionId: 'acp-session-1' }
          : req.method === 'session/load' ? { sessionId: req.params.sessionId }
            : req.method === 'session/set_config_option' ? { configOptions: [{ id: req.params.configId, currentValue: req.params.value }] }
              : req.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
      stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
    }
  });
  return child;
}

function buildWorkspaceFixture(t) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'dispatch-guard-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const runtimeRoot = path.join(base, 'autoloop-home');
  const upstreamApp = initGitRepo(path.join(runtimeRoot, 'app'));
  const consoleTarballDir = path.join(base, 'console-tarball');
  const consoleGitInstallDir = initGitRepo(path.join(base, 'console-git-install'));
  const projectsRoot = path.join(base, 'business-projects');
  mkdirSync(projectsRoot, { recursive: true });

  // 打包态控制台安装目录（无 .git，含控制台特征文件）与 Git 检出态控制台安装目录（仅用于调度会话执行 cwd，未登记为业务项目）
  for (const dir of [consoleTarballDir, consoleGitInstallDir]) {
    mkdirSync(path.join(dir, 'src'), { recursive: true });
    mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.0.0' }));
    writeFileSync(path.join(dir, 'src', 'server.mjs'), '// console server\n');
    writeFileSync(path.join(dir, 'scripts', 'sched-action.mjs'), '// sched action\n');
  }

  const projectA = initGitRepo(path.join(projectsRoot, 'shop-api'));
  const projectB = initGitRepo(path.join(projectsRoot, 'billing-web'));
  const plainDir = path.join(projectsRoot, 'plain-no-git');
  mkdirSync(plainDir, { recursive: true });
  const brokenGitDir = path.join(projectsRoot, 'broken-git');
  mkdirSync(brokenGitDir, { recursive: true });
  writeFileSync(path.join(brokenGitDir, '.git'), 'gitdir: ./missing-worktree-meta\n');

  const rulesFile = path.join(runtimeRoot, 'rules.json');
  const rawRules = {
    sources: { local: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local', model: 'claude-sonnet' },
      'sched-action': { use: 'command', worker: 'local', command: [process.execPath, path.join(consoleGitInstallDir, 'scripts', 'sched-action.mjs')] },
      codex: { use: 'codex', access: 'edit', worker: 'local', model: 'gpt-5' },
    },
    rules: [
      {
        name: '调度会话执行',
        when: { source: 'local', types: ['scheduling.message'] },
        to: 'coord-acp',
        cwd: consoleGitInstallDir,
        resume: true,
        emits: { source: 'local', types: ['sched.command'] },
      },
      {
        name: '调度动作执行',
        when: { source: 'local', types: ['sched.command'] },
        to: 'sched-action',
        cwd: consoleGitInstallDir,
      },
      ...[projectA, projectB].flatMap(proj => ['dev', 'review'].map(role => ({
        name: `DAG·${path.basename(proj)}·${role}`,
        when: { source: 'local', types: [dagEventType(proj, role)] },
        to: role === 'dev' ? 'dev-acp' : 'review-acp',
        cwd: proj,
        emits: { source: 'local', types: ['dag.node.advance'] },
      }))),
    ],
  };
  writeFileSync(rulesFile, `${JSON.stringify(rawRules, null, 2)}\n`);
  writeFileSync(path.join(runtimeRoot, 'config.json'), JSON.stringify({
    source: { name: 'local', key: 'secret' },
    projectRoots: [projectsRoot],
    worker: { name: 'local', capacity: 4 },
  }));

  return {
    base, runtimeRoot, upstreamApp, consoleTarballDir, consoleGitInstallDir,
    projectsRoot, projectA, projectB, plainDir, brokenGitDir, rulesFile,
  };
}

test('入队前与启动时均拒绝将控制台安装目录、运行目录或伪项目根误作业务项目（覆盖首派/答卡/退卡/重派/续接）', t => {
  const f = buildWorkspaceFixture(t);
  const flows = ['dispatch', 'card-answer', 'card-delegate', 'redispatch', 'continue'];
  const stages = ['pre-enqueue', 'worker-start'];
  const forbiddenCandidates = [
    [f.consoleTarballDir, /控制台安装|运行目录/],
    [f.consoleGitInstallDir, /控制台安装|运行目录/],
    [f.runtimeRoot, /控制台安装|运行目录/],
    [f.upstreamApp, /控制台安装|运行目录/],
    [f.plainDir, /不可用|Git/],
    [f.brokenGitDir, /不可用|Git/],
  ];

  for (const stage of stages) {
    for (const kind of flows) {
      for (const [badProject, pattern] of forbiddenCandidates) {
        assert.throws(
          () => assertDispatchWorkspace({
            stage,
            kind,
            project: badProject,
            runtimeRoot: f.runtimeRoot,
            rulesFile: f.rulesFile,
            projectRoots: [f.projectsRoot],
          }),
          pattern,
          `${stage}/${kind} 必须拦截 ${badProject}`,
        );
      }
    }
  }

  // DAG 消费者规则若误把 rule.cwd 指到控制台安装目录或别的项目，assertDagConsumers 直接拦截
  const badRulesFile = path.join(f.base, 'bad-rules.json');
  writeFileSync(badRulesFile, JSON.stringify({
    sources: { local: {} },
    agents: {
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'dev-acp', cwd: f.consoleGitInstallDir },
      { name: 'bad-dev', when: { source: 'local', types: [dagEventType(f.projectA, 'dev')] }, to: 'dev-acp', cwd: f.consoleGitInstallDir, emits: { source: 'local', types: ['dag.node.advance'] } },
      { name: 'ok-review', when: { source: 'local', types: [dagEventType(f.projectA, 'review')] }, to: 'review-acp', cwd: f.projectA, emits: { source: 'local', types: ['dag.node.advance'] } },
    ],
  }));
  assert.throws(
    () => assertDagConsumers({ rulesFile: badRulesFile, source: 'local', project: f.projectA, controlRoot: f.runtimeRoot }),
    /控制台|不一致|业务项目/,
  );

  // 合法调度事件（规则启动 cwd 为控制台安装目录，但目标业务项目为真实已登记 Git 根）：五类动作均通过
  for (const kind of flows) {
    const ok = assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind,
      project: f.projectA,
      ruleCwd: f.consoleGitInstallDir,
      ruleType: 'scheduling',
      runtimeRoot: f.runtimeRoot,
      rulesFile: f.rulesFile,
      projectRoots: [f.projectsRoot],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.projectRoot, f.projectA);
    assert.equal(ok.ruleCwd, f.consoleGitInstallDir);
  }
});

test('SchedulingSessionManager 与 DagService 入队前拦截错项目、控制台目录与伪项目根（首派/答卡/重派/续接）', async t => {
  const f = buildWorkspaceFixture(t);
  const hubPosts = [];
  const spawned = [];
  const manager = new SchedulingSessionManager({
    cwd: f.consoleGitInstallDir,
    archiveRoot: f.runtimeRoot,
    sessionLaunch: () => ({ use: 'acp', command: ['fixture-acp'], label: 'Fixture' }),
    spawnFn: (_cmd, _args, opts) => {
      spawned.push(opts.cwd);
      return fakeAcpProcess();
    },
    hubScheduling: {
      hubConfig: { root: f.runtimeRoot, rulesFile: f.rulesFile, projectRoots: [f.projectsRoot], consoleDir: f.consoleGitInstallDir },
      async postTurn(turn) { hubPosts.push(turn); return { event: hubPosts.length, routed: ['调度会话执行'], paused: [] }; },
      async readStatus({ eventId }) { return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [] }; },
      async readState() { return { runs: [], cards: [] }; },
    },
  });
  t.after(() => manager.dispose());

  // 首派：将控制台 Git 安装目录、打包安装目录、运行目录或损坏 Git 根当成 project 启动会话 → 入队前拦截，0 postTurn
  for (const bad of [f.consoleGitInstallDir, f.consoleTarballDir, f.runtimeRoot, f.upstreamApp, f.plainDir, f.brokenGitDir]) {
    await assert.rejects(manager.start({ kind: 'scheduling', project: bad, prompt: '巡检待处理事项' }), /控制台|不可用|业务项目/);
  }
  assert.equal(hubPosts.length, 0);
  assert.equal(spawned.length, 0);

  // 正常业务项目首派通过
  const session = await manager.start({ kind: 'scheduling', project: f.projectA, prompt: '巡检 shop-api 状态' });
  assert.equal(hubPosts.length, 1);

  // 答卡（notifyCardAnswered）：卡片携带错项目（projectB 或控制台安装目录）时在入队前拒绝，不向 projectA 会话乱投事件
  await assert.rejects(
    manager.notifyCardAnswered({
      card: { id: 19, title: '跨项目错绑卡', lane: `scheduling:${session.id}`, project: f.projectB },
      answerText: '继续执行',
    }),
    /错项目|不一致|不匹配/,
  );
  await assert.rejects(
    manager.notifyCardAnswered({
      card: { id: 20, title: '控制台伪项目卡', lane: `scheduling:${session.id}`, project: f.consoleGitInstallDir },
      answerText: '继续执行',
    }),
    /控制台|错项目|不一致/,
  );
  assert.equal(hubPosts.length, 1, '错项目答卡不得入队');

  // 同项目答卡正常放行
  await manager.notifyCardAnswered({
    card: { id: 21, title: '同项目合法卡', lane: `scheduling:${session.id}`, project: f.projectA },
    answerText: '同意方案一',
  });
  assert.equal(hubPosts.length, 2);

  // 续接（continueSession）：存档项目软链被改指到控制台安装目录后，入队前直接拦截续接
  const continueAlias = path.join(f.projectsRoot, 'continue-proj');
  const continueReal = initGitRepo(path.join(f.base, 'continue-real'));
  symlinkSync(continueReal, continueAlias);
  const archivedSession = await manager.start({ kind: 'scheduling', project: continueAlias, prompt: '初始化巡检' });
  await manager.close(archivedSession.id);
  unlinkSync(continueAlias);
  symlinkSync(f.consoleGitInstallDir, continueAlias);
  await assert.rejects(
    manager.continueSession(archivedSession.id),
    /控制台|业务项目|绑定/,
  );

  // DAG 重派（dagService.revive）：若根 run 绑定的项目根在复活前损坏或被替换成伪项目根，入队前直接拦截
  const aliasProject = path.join(f.projectsRoot, 'movable-proj');
  const realTarget = initGitRepo(path.join(f.base, 'real-movable'));
  symlinkSync(realTarget, aliasProject);
  const store = createRunStore({ directory: path.join(f.runtimeRoot, 'dag-runs') });
  const dagService = createDagService({ root: f.runtimeRoot, store });
  const rootRun = store.createRun({
    project: aliasProject,
    planId: 'plan-guard',
    planDigest: 'd'.repeat(64),
    nodeId: ROOT_NODE,
    role: 'dev',
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'n1', depends_on: [], contract: { files: ['a.mjs'] } }],
  });
  store.updateRun(rootRun.runId, {
    publish: { nodeStates: { n1: { state: 'blocked', blockedRole: 'dev', blockedReason: 'hub-error' } } },
  });
  unlinkSync(aliasProject);
  symlinkSync(f.consoleGitInstallDir, aliasProject);
  assert.throws(
    () => dagService.revive(rootRun.runId, 'n1', { reason: 'retry-after-fix', evidence: 'check' }),
    /控制台|业务项目|不可用/,
  );
});

test('双阶段隔离 worktree 核验与排队期间状态变化兜底；合法容量满载正常排队不报错', async t => {
  const f = buildWorkspaceFixture(t);

  // 构造控制器 bare mirror 与真实隔离槽位 .worktrees/dag-<runId>-slot-1
  const mirrorPath = path.join(f.runtimeRoot, 'dag-mirrors', 'mirror-shop-api');
  mkdirSync(mirrorPath, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', mirrorPath]);
  execFileSync('git', ['-C', mirrorPath, 'fetch', '--quiet', f.projectA, '+refs/heads/main:refs/heads/main']);

  const store = createRunStore({ directory: path.join(f.runtimeRoot, 'dag-runs') });
  const aliasProject = path.join(f.projectsRoot, 'queued-shop');
  symlinkSync(f.projectA, aliasProject);

  const rootRun = store.createRun({
    project: aliasProject,
    mirrorPath,
    baseBranch: 'main',
    baseCommit: execFileSync('git', ['-C', mirrorPath, 'rev-parse', 'HEAD']).toString().trim(),
    planId: '2026-12-11-slot-guard',
    planDigest: 'e'.repeat(64),
    nodeId: ROOT_NODE,
    role: 'dev',
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'node-a', depends_on: [], contract: { files: ['src/a.mjs'] } }],
  });
  const slotWorktree = path.join(mirrorPath, '.worktrees', `dag-${rootRun.runId}-slot-1`);
  mkdirSync(path.dirname(slotWorktree), { recursive: true });
  execFileSync('git', ['-C', mirrorPath, 'worktree', 'add', '-q', '-b', 'feat/node-a', slotWorktree, 'main']);

  const nodeRun = store.createNodeRun(rootRun.runId, { nodeId: 'node-a', role: 'dev' });
  const claimed = store.claim(nodeRun.runId, { slot: 1 });
  const dagContext = {
    project: aliasProject,
    rootRunId: rootRun.runId,
    runId: claimed.runId,
    nodeId: 'node-a',
    role: 'dev',
    generation: claimed.generation,
    attempt: claimed.attempt,
    slot: 1,
    worktree: slotWorktree,
    expectedAdvanceId: claimed.expectedAdvanceId,
  };

  // 1. 合法容量满载（4/4 worker 全部 claimed 正在跑）：入队前核验正常返回 queued: true，绝不报错
  const fullHubState = {
    runs: [1, 2, 3, 4].map(id => ({ id, state: 'claimed', rule: 'DAG·shop-api·dev' })),
  };
  const preCheck = validateDispatchWorkspace({
    stage: 'pre-enqueue',
    kind: 'dispatch',
    project: aliasProject,
    ruleCwd: aliasProject,
    ruleType: 'dag',
    worktree: slotWorktree,
    mirrorPath,
    dagContext,
    runtimeRoot: f.runtimeRoot,
    rulesFile: f.rulesFile,
    projectRoots: [f.projectsRoot],
    capacity: 4,
    hubState: fullHubState,
  });
  assert.equal(preCheck.ok, true);
  assert.equal(preCheck.queued, true);
  assert.equal(preCheck.queueReason, 'capacity-full');

  // 2. 拒绝把共享主工作区（非 .worktrees/ 隔离目录）或隔离槽位本身反向混用
  assert.throws(
    () => assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind: 'dispatch',
      project: aliasProject,
      worktree: aliasProject,
      mirrorPath,
      runtimeRoot: f.runtimeRoot,
      projectRoots: [f.projectsRoot],
    }),
    /隔离|\.worktrees/,
  );
  assert.throws(
    () => assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind: 'dispatch',
      project: slotWorktree,
      runtimeRoot: f.runtimeRoot,
      projectRoots: [f.projectsRoot],
    }),
    /worktree|业务项目|控制台/,
  );

  // 3. 排队期间状态变化前：worker 启动时（SchedulingSessionManager.start + workerLaunch）合法槽位可通过
  const spawned = [];
  const launch = { use: 'acp', command: ['fixture-acp'], label: 'Fixture' };
  const manager = new SchedulingSessionManager({
    cwd: f.consoleGitInstallDir,
    archiveRoot: f.runtimeRoot,
    hubScheduling: false,
    spawnFn: (_cmd, _args, opts) => {
      spawned.push(opts.cwd);
      return fakeAcpProcess();
    },
  });
  t.after(() => manager.dispose());

  const okWorker = await manager.start({
    kind: 'normal',
    project: slotWorktree,
    prompt: 'execute node-a',
    workerLaunch: launch,
  });
  assert.equal(okWorker.cwd, realpathSync.native(slotWorktree));
  assert.equal(spawned.length, 1);
  await manager.close(okWorker.id);

  // 4. 排队期间项目软链被改指到控制台安装目录（或根 run 已取消）：worker 实际启动时二次复核兜底拦截，0 新进程派生
  unlinkSync(aliasProject);
  symlinkSync(f.consoleGitInstallDir, aliasProject);
  await assert.rejects(
    manager.start({
      kind: 'normal',
      project: slotWorktree,
      prompt: 'late queued start after project retargeted to consoleDir',
      workerLaunch: launch,
    }),
    /控制台|业务项目|绑定|取消/,
  );
  assert.equal(spawned.length, 1, '排队期间项目失效后 worker 启动前必须拦截，不得 spawn');

  // 恢复项目软链但取消根 run：worker 启动同样拦截过期槽位，续接已回收槽位同样拒绝
  unlinkSync(aliasProject);
  symlinkSync(f.projectA, aliasProject);
  store.finishRoot(rootRun.runId, 'cancelled');
  await assert.rejects(
    manager.start({
      kind: 'normal',
      project: slotWorktree,
      prompt: 'late queued start after root cancelled',
      workerLaunch: launch,
    }),
    /取消|终结|terminal|过期/,
  );
  assert.equal(spawned.length, 1);

      rmSync(slotWorktree, { recursive: true, force: true });
  assert.throws(
    () => assertDispatchWorkspace({
      stage: 'worker-start',
      kind: 'continue',
      project: aliasProject,
      priorWorkspace: slotWorktree,
      mirrorPath,
      runtimeRoot: f.runtimeRoot,
      projectRoots: [f.projectsRoot],
    }),
    /回收|不存在|不可用|过期/,
  );
});

test('自举控制面仓库显式登记为业务项目、显式配置 depth-0 worktree 根与退卡无父会话 worker 启动校验', async t => {
  const f = buildWorkspaceFixture(t);

  // 1. 自举场景：控制面仓库位于 projectRoots 内并配有自身 DAG 规则，用户主动选择该仓库时放行（不误判为错误回退）
  const selfHostedRepo = initGitRepo(path.join(f.projectsRoot, 'multiagent-autoloop'));
  mkdirSync(path.join(selfHostedRepo, 'src'), { recursive: true });
  writeFileSync(path.join(selfHostedRepo, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.0.0' }));
  writeFileSync(path.join(selfHostedRepo, 'src', 'server.mjs'), '// self-hosted\n');
  const selfRules = {
    sources: { local: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord-acp', cwd: selfHostedRepo },
      // 兼容省略 rule.cwd 的消费者规则形态，同时核验自举项目不被 consoleDir 误杀
      { name: 'self-dev', when: { source: 'local', types: [dagEventType(selfHostedRepo, 'dev')] }, to: 'dev-acp', emits: { source: 'local', types: ['dag.node.advance'] } },
      { name: 'self-review', when: { source: 'local', types: [dagEventType(selfHostedRepo, 'review')] }, to: 'review-acp', emits: { source: 'local', types: ['dag.node.advance'] } },
    ],
  };
  const selfRulesFile = path.join(f.base, 'self-rules.json');
  writeFileSync(selfRulesFile, JSON.stringify(selfRules, null, 2));

  assert.doesNotThrow(() => assertDagConsumers({
    rulesFile: selfRulesFile,
    source: 'local',
    project: selfHostedRepo,
    controlRoot: f.runtimeRoot,
    consoleDir: selfHostedRepo,
    projectRoots: [f.projectsRoot],
    verifyWorkspace: true,
  }));

  // 2. 显式配置在 projectRoots 顶层（depth 0）的长期分支 worktree（与 src/projects.mjs 口径一致）放行，未显式登记的子 worktree 仍拒绝
  const explicitWt = path.join(f.base, 'holder', '.worktrees', 'long-lived-branch');
  mkdirSync(path.dirname(explicitWt), { recursive: true });
  execFileSync('git', ['-C', f.projectA, 'worktree', 'add', '-q', '-b', 'feat/long-lived', explicitWt, 'main']);
  const explicitOk = assertDispatchWorkspace({
    stage: 'pre-enqueue',
    kind: 'dispatch',
    project: explicitWt,
    runtimeRoot: f.runtimeRoot,
    projectRoots: [explicitWt],
  });
  assert.equal(explicitOk.ok, true);
  assert.throws(
    () => assertDispatchWorkspace({
      stage: 'pre-enqueue',
      kind: 'dispatch',
      project: explicitWt,
      runtimeRoot: f.runtimeRoot,
      projectRoots: [f.projectsRoot],
    }),
    /worktree/,
  );

  // 3. 退卡（scheduling:card-delegate:<id>）触发无 workerParent 的 workerScheduling 启动：若目标被误解析成未登记项目，启动时拦截
  const rogueRepo = initGitRepo(path.join(f.base, 'unregistered-rogue-repo'));
  const manager = new SchedulingSessionManager({
    cwd: f.consoleGitInstallDir,
    archiveRoot: f.runtimeRoot,
    projectRoots: [f.projectsRoot],
    rulesFile: f.rulesFile,
    hubScheduling: false,
    spawnFn: () => fakeAcpProcess(),
  });
  t.after(() => manager.dispose());
  await assert.rejects(
    manager.start({
      kind: 'normal',
      project: rogueRepo,
      prompt: 'card.delegate turn without workerParent',
      workerLaunch: { use: 'acp', command: ['fixture-acp'], label: 'Fixture' },
      workerScheduling: true,
    }),
    /不在已登记|业务/,
  );

  // 4. 自举控制面位于 projectRoots 之外（如默认 NomotoProjects 之外），但已在 rules.json 登记自身业务 DAG 规则：
  // 入队前、worker 启动时与消费者校验均放行，同时未登记业务 DAG 规则的纯控制台安装目录仍被拦截
  const outsideSelfRepo = initGitRepo(path.join(f.base, 'codex-workspace', 'multiagent-autoloop'));
  mkdirSync(path.join(outsideSelfRepo, 'src'), { recursive: true });
  writeFileSync(path.join(outsideSelfRepo, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.0.0' }));
  writeFileSync(path.join(outsideSelfRepo, 'src', 'server.mjs'), '// self-hosted outside projectRoots\n');
  const outsideRulesFile = path.join(f.base, 'outside-self-rules.json');
  writeFileSync(outsideRulesFile, JSON.stringify({
    sources: { local: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord-acp', cwd: outsideSelfRepo },
      { name: 'self-dev', when: { source: 'local', types: [dagEventType(outsideSelfRepo, 'dev')] }, to: 'dev-acp', cwd: outsideSelfRepo, emits: { source: 'local', types: ['dag.node.advance'] } },
      { name: 'self-review', when: { source: 'local', types: [dagEventType(outsideSelfRepo, 'review')] }, to: 'review-acp', cwd: outsideSelfRepo, emits: { source: 'local', types: ['dag.node.advance'] } },
    ],
  }, null, 2));

  const selfPre = assertDispatchWorkspace({
    stage: 'pre-enqueue',
    kind: 'dispatch',
    project: outsideSelfRepo,
    runtimeRoot: f.runtimeRoot,
    consoleDir: outsideSelfRepo,
    rulesFile: outsideRulesFile,
    projectRoots: [f.projectsRoot],
  });
  assert.equal(selfPre.ok, true);
  assert.equal(selfPre.projectRoot, outsideSelfRepo);
  assert.doesNotThrow(() => assertDagConsumers({
    rulesFile: outsideRulesFile,
    source: 'local',
    project: outsideSelfRepo,
    controlRoot: f.runtimeRoot,
    consoleDir: outsideSelfRepo,
    projectRoots: [f.projectsRoot],
    verifyWorkspace: true,
  }));
});
