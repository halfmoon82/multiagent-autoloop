import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService, createDagFromPassphrase, parseDispatchPassphrase } from '../src/dag-service.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { resumeArchivedSession } from '../src/session-archive.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { loadNativePlan } from '../src/dag-plan.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { dagEventType } from '../src/dag-runtime.mjs';
import { listen, close } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HEADERS = { 'content-type': 'application/json', 'x-console-request': '1' };

function makeGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function writeConfirmedPlan(project, planId = '2026-12-11-demo-plan', overrides = {}) {
  const dir = path.join(project, 'docs', 'dag-plans');
  mkdirSync(dir, { recursive: true });
  const plan = {
    plan_id: planId,
    title: '口令免卡自动建链夹具计划',
    status: 'confirmed',
    confirmed_on: '2026-12-11',
    decisionRef: 'conversation:fixture-confirmed',
    optionalHighRiskActions: [],
    github: { epic: 877 },
    nodes: [
      {
        id: 'backend-node',
        title: '后端业务节点',
        depends_on: [],
        complexity: 'standard',
        issue: 878,
        contract: {
          input: '已确认规格',
          output: '最小实现',
          error_behavior: '可读拒绝',
          acceptance_example: 'node --test 全绿',
          files: ['src/feature.mjs', 'test/feature.test.mjs'],
        },
      },
    ],
    ...overrides,
  };
  writeFileSync(path.join(dir, `${planId}.json`), `${JSON.stringify(plan, null, 2)}\n`);
  return plan;
}

function writeDagRules(root, projects, { source = 'local', consoleDir = root } = {}) {
  const rulesFile = path.join(root, 'rules.json');
  const rules = [
    {
      name: '调度会话执行',
      when: { source, types: ['scheduling.message'] },
      to: 'coord-acp',
      cwd: consoleDir,
      resume: true,
      emits: { source, types: ['sched.command'] },
    },
  ];
  for (const project of projects) {
    for (const role of ['dev', 'review']) {
      const type = dagEventType(project, role);
      rules.push({
        name: `DAG·${path.basename(project)}·${role}`,
        when: { source, types: [type] },
        to: role === 'dev' ? 'dev-acp' : 'review-acp',
        cwd: project,
        emits: { source, types: ['dag.node.advance'] },
      });
    }
  }
  const raw = {
    sources: { [source]: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local', model: 'claude-sonnet' },
      codex: { use: 'codex', access: 'edit', worker: 'local', model: 'gpt-5' },
    },
    rules,
  };
  writeFileSync(rulesFile, `${JSON.stringify(raw, null, 2)}\n`);
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: source, key: 'src-secret' }, worker: { name: 'local', capacity: 4 } }));
  return rulesFile;
}

function setupEnv(t, extraDag = {}) {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'passphrase-precheck-')));
  const root = path.join(temp, 'runtime-home');
  const consoleDir = path.join(temp, 'console-install');
  const projectsRoot = path.join(temp, 'projects');
  mkdirSync(root, { recursive: true });
  mkdirSync(consoleDir, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  t.after(() => rmSync(temp, { recursive: true, force: true }));

  const projectA = makeGitRepo(path.join(projectsRoot, 'alpha-app'));
  const projectB = makeGitRepo(path.join(projectsRoot, 'beta-app'));
  writeConfirmedPlan(projectA, '2026-12-11-demo-plan');
  const rulesFile = writeDagRules(root, [projectA, projectB], { consoleDir });
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store, ...extraDag });

  const hubPosts = [];
  const cards = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [projectsRoot], consoleDir, dagService },
    async postTurn(turn) {
      hubPosts.push(turn);
      return { event: 100 + hubPosts.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 500 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards, lines: [] };
    },
    async cancelRun() {},
  };

  const manager = new SchedulingSessionManager({
    cwd: consoleDir,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    spawnFn: () => { throw new Error('scheduling session must not spawn private ACP'); },
  });
  t.after(() => manager.dispose());

  return { temp, root, consoleDir, projectsRoot, projectA, projectB, rulesFile, store, dagService, manager, hubPosts, cards };
}

test('有效口令在绑定项目的调度会话自动预检并幂等创建唯一根 run，重复口令 0 重复授权卡', async t => {
  const env = setupEnv(t);
  const passphrase = '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json（Epic #877）建链派发';

  const session = await env.manager.start({
    kind: 'scheduling',
    project: env.projectA,
    prompt: passphrase,
  });

  const rootsAfterStart = env.store.listRuns().filter(r => r.nodeId === ROOT_NODE);
  assert.equal(rootsAfterStart.length, 1, '首轮有效口令必须直接创建唯一根 run');
  const createdRoot = rootsAfterStart[0];
  assert.equal(createdRoot.project, env.projectA);
  assert.equal(createdRoot.planId, '2026-12-11-demo-plan');
  assert.deepEqual(createdRoot.authorizationSnapshot.allowedActions, [...ALLOWED_ACTIONS].sort());
  assert.deepEqual(createdRoot.authorizationSnapshot.optionalGrants, []);
  assert.equal(createdRoot.publish?.authorizationBasis?.mode, 'passphrase');
  assert.equal(createdRoot.publish?.authorizationBasis?.sessionId, session.id);
  assert.equal(session.passphraseDag?.ok, true);
  assert.equal(session.passphraseDag?.runId, createdRoot.runId);
  assert.equal(session.passphraseDag?.reused, false);
  assert.equal(env.cards.length, 0, '同范围口令零执行授权卡');

  // 传给 Hub 调度轮的资料必须写明服务端已完成建链，禁止调度轮再弹同范围授权卡或重复 dag.create
  const contextDir = path.join(env.root, 'scheduling-context');
  const turn1File = readdirSync(contextDir).find(name => name.startsWith(`${session.id}-turn1-`));
  assert.ok(turn1File, '首轮必须落盘调度上下文资料');
  const contextFiles = readFileSync(path.join(contextDir, turn1File), 'utf8');
  assert.match(contextFiles, new RegExp(createdRoot.runId));
  assert.match(contextFiles, /零重复授权卡|不要.*授权卡|严禁.*授权卡/);

  // 同一会话内重复发送相同口令：幂等复用同一根 run，不新建第二个 run，也不产生授权卡
  const afterReplay = await env.manager.send(session.id, passphrase);
  assert.equal(afterReplay.passphraseDag?.ok, true);
  assert.equal(afterReplay.passphraseDag?.reused, true);
  assert.equal(afterReplay.passphraseDag?.runId, createdRoot.runId);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1, '重复口令仍只有 1 个根 run');
  assert.equal(env.cards.length, 0);

  // 直接重放服务端 createDagFromPassphrase（含终态 done 后重放同摘要口令）：同样幂等复用
  const directReplay = await createDagFromPassphrase(env.hubPosts.length ? env.manager.hubScheduling.hubConfig : {}, {
    sessionId: session.id,
    sessionKind: 'scheduling',
    sessionProject: env.projectA,
    text: passphrase,
  });
  assert.equal(directReplay.reused, true);
  assert.equal(directReplay.body.runId, createdRoot.runId);

  env.store.finishRoot(createdRoot.runId, 'done');
  const doneReplay = await createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
    sessionId: session.id,
    sessionKind: 'scheduling',
    sessionProject: env.projectA,
    text: passphrase,
  });
  assert.equal(doneReplay.reused, true);
  assert.equal(doneReplay.body.runId, createdRoot.runId);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);

  // 并发口令重放（另一项目 beta-app 上 Promise.all 双发同口令）：只建 1 个根 run
  writeConfirmedPlan(env.projectB, '2026-12-11-beta-plan');
  const betaPassphrase = '「请按已确认计划 docs/dag-plans/2026-12-11-beta-plan.json 建链派发」';
  const [c1, c2] = await Promise.all([
    createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
      sessionKind: 'scheduling',
      sessionProject: env.projectB,
      text: betaPassphrase,
    }),
    createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
      sessionKind: 'scheduling',
      sessionProject: env.projectB,
      text: betaPassphrase,
    }),
  ]);
  assert.equal(c1.body.runId, c2.body.runId);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE && r.project === env.projectB).length, 1);
});

test('UI 计划设计预检超过等待阈值时返回 202 进度，且在途重复口令复用同一创建任务', async t => {
  let releaseSmoke;
  let smokeCalls = 0;
  const smokeGate = new Promise(resolve => { releaseSmoke = resolve; });
  const env = setupEnv(t, {
    resolveDesignCommit: async () => 'a'.repeat(40),
    smokeApprovedDesign: async () => {
      smokeCalls += 1;
      await smokeGate;
      return { ok: true, status: 'pass' };
    },
    verifyDesign: async () => ({ ok: true, evidence: { collector: 'fallback' } }),
  });
  env.manager.hubScheduling.hubConfig.dagCreateWaitMs = 40;

  // 拷入仓库真实已批准 UI 设计基线夹具以通过 loadNativePlan + assertDesignCoverage + freezeDesignBaseline
  const designRel = 'docs/design/2026-12-11-scheduling-reliability';
  cpSync(path.join(REPO_ROOT, designRel), path.join(env.projectA, designRel), { recursive: true });
  for (const rel of [
    'docs/2026-12-11-nomoto-reliability-ui-design.html',
  ]) {
    if (readFileSync(path.join(REPO_ROOT, designRel, 'design-manifest.json'), 'utf8').includes(rel)) {
      cpSync(path.join(REPO_ROOT, rel), path.join(env.projectA, rel));
    }
  }
  const realPlan = JSON.parse(readFileSync(path.join(REPO_ROOT, 'docs/dag-plans/2026-12-11-nomoto-scheduling-reliability.json'), 'utf8'));
  writeFileSync(path.join(env.projectA, 'docs/dag-plans/2026-12-11-ui-slow.json'), JSON.stringify({
    ...realPlan,
    plan_id: '2026-12-11-ui-slow',
    status: 'confirmed',
  }, null, 2));

  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'k',
    sourceKey: 'src-secret',
    sourceName: 'local',
    host: '127.0.0.1',
    root: env.root,
    rulesFile: env.rulesFile,
    projectRoots: [env.projectsRoot],
    consoleDir: env.consoleDir,
    dagCreateWaitMs: 40,
    dagService: env.dagService,
  }, env.manager);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const passphrase = '按已确认计划 docs/dag-plans/2026-12-11-ui-slow.json 启动 DAG';
  const createRes = await fetch(`${baseUrl}/api/scheduling-sessions`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ kind: 'scheduling', project: env.projectA, prompt: passphrase }),
  });
  assert.equal(createRes.status, 201);
  const createdSession = await createRes.json();
  assert.equal(createdSession.passphraseDag?.status, 202);
  assert.equal(createdSession.passphraseDag?.creating, true);
  assert.equal(createdSession.passphraseDag?.creation?.planId, '2026-12-11-ui-slow');

  // GET /api/dag-runs 能实时看到同一份在途 202 创建进度
  const listWhileCreating = await (await fetch(`${baseUrl}/api/dag-runs`)).json();
  assert.equal(listWhileCreating.creations.length, 1);
  assert.equal(listWhileCreating.creations[0].planId, '2026-12-11-ui-slow');

  // 在途重放同一口令：复用同一任务，不触发第二次设计预检
  const replay = await createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
    sessionId: createdSession.id,
    sessionKind: 'scheduling',
    sessionProject: env.projectA,
    text: passphrase,
  });
  assert.equal(replay.status, 202);
  assert.equal(replay.reused, true);
  assert.equal(smokeCalls, 1, '在途重复口令不得并发启动第二次设计预检');

  releaseSmoke();
  for (let i = 0; i < 40 && env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
});

test('越界拦截：错项目、planDigest 变更、未确认计划、请求高风险动作、缺消费者规则、非调度会话与非明确口令一律不建链并保留会话消息可达', async t => {
  const env = setupEnv(t);
  const loaded = loadNativePlan({ projectRoot: env.projectA, planId: '2026-12-11-demo-plan' });
  const actualDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  const cfg = env.manager.hubScheduling.hubConfig;

  // 0. 伪项目根（控制台安装目录/运行目录）作为会话绑定项目本身：入队前直接拦截，0 Hub 事件投递
  await assert.rejects(
    env.manager.start({
      kind: 'scheduling',
      project: env.consoleDir,
      prompt: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
    }),
    /控制台|业务项目/,
  );
  assert.equal(env.hubPosts.length, 0, '伪项目根入队前拦截，零 Hub 事件投递');

  // 1. 错项目：服务端 createDagFromPassphrase 明确抛错；会话发送消息时不建链、不 409 拒发消息，并回传可读原因供调度解释/处理
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectB,
      text: `项目：${env.projectA} 请按 docs/dag-plans/2026-12-11-demo-plan.json 建链派发`,
    }),
    /错项目|项目不匹配|不一致/,
  );
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectB,
      text: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
    }),
    /未找到|项目/,
  );
  const wrongProjSession = await env.manager.start({
    kind: 'scheduling',
    project: env.projectB,
    prompt: `项目：${env.projectA} 请按 docs/dag-plans/2026-12-11-demo-plan.json 建链派发`,
  });
  assert.equal(wrongProjSession.passphraseDag?.ok, false);
  assert.equal(wrongProjSession.passphraseDag?.created, false);
  assert.equal(wrongProjSession.passphraseDag?.code, 'WRONG_PROJECT');
  assert.match(wrongProjSession.passphraseDag?.reason || '', /错项目|不一致/);

  // 2. planDigest 不符 / 变更
  assert.notEqual(actualDigest, 'f'.repeat(64));
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectA,
      text: `请按 docs/dag-plans/2026-12-11-demo-plan.json（planDigest: ${'f'.repeat(64)}）建链派发`,
    }),
    /planDigest|摘要/,
  );

  // 3. 未确认计划（status !== 'confirmed'）：服务端拒绝建链；HTTP 会话发消息不报 409 拒发（P2-1）
  writeConfirmedPlan(env.projectA, '2026-12-11-draft-plan', { status: 'draft' });
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectA,
      text: '请按计划 docs/dag-plans/2026-12-11-draft-plan.json 建链派发',
    }),
    /confirmed|未确认|已确认/,
  );
  const server = createConsoleServer({
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'k',
    sourceKey: 'src-secret',
    sourceName: 'local',
    host: '127.0.0.1',
    root: env.root,
    rulesFile: env.rulesFile,
    projectRoots: [env.projectsRoot],
    consoleDir: env.consoleDir,
    dagService: env.dagService,
  }, env.manager);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const draftStartRes = await fetch(`${baseUrl}/api/scheduling-sessions`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({
      kind: 'scheduling',
      project: env.projectA,
      prompt: '请按计划 docs/dag-plans/2026-12-11-draft-plan.json 建链派发',
    }),
  });
  assert.equal(draftStartRes.status, 201, '预检失败不得以 409 拒发整条会话消息');
  const draftSession = await draftStartRes.json();
  assert.equal(draftSession.passphraseDag?.ok, false);
  assert.equal(draftSession.passphraseDag?.code, 'PLAN_NOT_CONFIRMED');
  assert.match(draftSession.passphraseDag?.reason || '', /confirmed|已确认/);

  // 询问 draft 计划为何建链失败：属于诊断提问而非口令，正常发送且不触发口令建链（P2-1）
  const askWhyRes = await fetch(`${baseUrl}/api/scheduling-sessions/${draftSession.id}/messages`, {
    method: 'POST',
    headers: HEADERS,
    body: JSON.stringify({ text: '为什么按计划 docs/dag-plans/2026-12-11-draft-plan.json 建链失败了？' }),
  });
  assert.equal(askWhyRes.status, 200);

  // 4. 请求未批准高风险动作（代码参数或口令文本夹带 deploy/release 等高风险动作）
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectA,
      text: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
      selectedOptionalActions: ['deploy'],
    }),
    /高风险动作|deploy/,
  );
  const highRiskSend = await env.manager.send(
    draftSession.id,
    '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发，并开启高风险动作 deploy 与 release',
  );
  assert.equal(highRiskSend.passphraseDag?.ok, false);
  assert.equal(highRiskSend.passphraseDag?.code, 'HIGH_RISK_ACTION_DENIED');
  assert.match(highRiskSend.passphraseDag?.reason || '', /高风险动作|deploy|release/);

  // 5. 非调度会话（normal / design）一律拒绝口令建链
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'normal',
      sessionProject: env.projectA,
      text: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
    }),
    /非调度会话|普通会话/,
  );

  // 6. 非明确口令文本（否定句、暂缓指令、进度提问、失败诊断提问）一律不判为口令、不建链（P1）
  const nonPassphraseCases = [
    '帮我看看 DAG 计划为什么停了',
    '不要按 docs/dag-plans/2026-12-11-demo-plan.json 派发',
    '先别推进 docs/dag-plans/2026-12-11-demo-plan.json',
    '先别按计划 2026-12-11-demo-plan 推进',
    'docs/dag-plans/2026-12-11-demo-plan.json 推进到哪了？',
    '计划 2026-12-11-demo-plan 推进到哪了',
    '为什么按计划 docs/dag-plans/2026-12-11-draft-plan.json 建链失败？',
    '询问 docs/dag-plans/2026-12-11-draft-plan.json 为何建链失败',
    '能不能按 docs/dag-plans/2026-12-11-demo-plan.json 派发？',
    // 第二轮审阅 P1 反例：延后、条件、名词性提及与首句之后撤回，都不在白名单指令语法内
    'docs/dag-plans/2026-12-11-demo-plan.json 先别动，等我确认再执行计划',
    'docs/dag-plans/2026-12-11-demo-plan.json 明天再建链',
    '等第一条完成后再派发 docs/dag-plans/2026-12-11-demo-plan.json',
    '如果 docs/dag-plans/2026-12-11-demo-plan.json 通过审阅就建链，现在先审阅',
    '总结一下 docs/dag-plans/2026-12-11-demo-plan.json，按计划里的节点列个表',
    'docs/dag-plans/2026-12-11-demo-plan.json 的派发顺序给我讲讲',
    '派发 docs/dag-plans/2026-12-11-demo-plan.json 的审阅',
    '按 docs/dag-plans/2026-12-11-demo-plan.json',
    '按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发的话会怎样',
    '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发，明天再开始',
    '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发。先别动，等我确认。',
    '帮我检查按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发是否安全',
    '你好。请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
  ];
  // 白名单内的明确指令形态（含带引号粘贴、动词起首、完整路径）仍识别为有效口令
  for (const sample of [
    '「请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发」',
    '执行已确认计划 2026-12-11-demo-plan。',
    `派发计划 ${env.projectA}/docs/dag-plans/2026-12-11-demo-plan.json`,
    '作为本项目调度方，实施已确认计划 2026-12-11-demo-plan（合同修订3）。\n禁止重复创建 DAG，不要执行 npm ci。',
  ]) {
    assert.equal(parseDispatchPassphrase(sample).ok, true, `应判为有效口令：${sample}`);
  }
  for (const sample of nonPassphraseCases) {
    const res = parseDispatchPassphrase(sample);
    assert.equal(res.ok, false, `不应判为有效口令：${sample}`);
    assert.equal(res.isPassphraseCandidate, false, `不应判为候选口令：${sample}`);
    await env.manager.send(draftSession.id, sample);
  }
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: env.projectA,
      text: '只是随口提一句计划与 DAG 关键词，不要建链',
    }),
    /口令|授权/,
  );

  // 7. 缺 DAG 消费者规则（assertDagConsumers 预检拦截建链，同时保留调度会话接收消息以自愈接线）
  const unroutedProject = makeGitRepo(path.join(env.projectsRoot, 'gamma-app'));
  writeConfirmedPlan(unroutedProject, '2026-12-11-demo-plan');
  await assert.rejects(
    createDagFromPassphrase(cfg, {
      sessionKind: 'scheduling',
      sessionProject: unroutedProject,
      text: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
    }),
    /接收者|接线/,
  );
  const unroutedSession = await env.manager.start({
    kind: 'scheduling',
    project: unroutedProject,
    prompt: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
  });
  assert.equal(unroutedSession.passphraseDag?.ok, false);
  assert.equal(unroutedSession.passphraseDag?.code, 'DAG_WIRING_REQUIRED');
  const contextDir = path.join(env.root, 'scheduling-context');
  const unroutedCtx = readdirSync(contextDir).find(name => name.startsWith(`${unroutedSession.id}-turn1-`));
  assert.ok(unroutedCtx, '预检未通过时仍应落盘调度资料供调度会话自愈');
  assert.match(readFileSync(path.join(contextDir, unroutedCtx), 'utf8'), /未自动建链|DAG_WIRING_REQUIRED/);

  assert.equal(env.store.listRuns().length, 0, '所有越界、否定、问句与预检未通过场景零根 run 落盘');
});

test('无 .json 路径的日期型已确认计划口令、打断带口令及普通会话 start/send 口令处理', async t => {
  const env = setupEnv(t);
  const spawned = [];
  const acpManager = new SchedulingSessionManager({
    cwd: env.consoleDir,
    archiveRoot: env.root,
    projectRoots: [env.projectsRoot],
    rulesFile: env.rulesFile,
    hubScheduling: false,
    sessionLaunch: () => ({ use: 'acp', command: ['fixture-acp'], label: 'Fixture' }),
    spawnFn: () => {
      spawned.push(true);
      const { PassThrough } = process.getBuiltinModule('node:stream');
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const child = { stdin, stdout, stderr: new PassThrough(), kill() { stdout.end(); } };
      let buf = '';
      stdin.on('data', chunk => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const req = JSON.parse(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          if (!req.method || req.id === undefined) continue;
          const result = req.method === 'initialize'
            ? { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: 'f', version: '1' } }
            : req.method === 'session/new' ? { sessionId: 's1' }
              : req.method === 'session/set_config_option' ? { configOptions: [{ id: req.params.configId, currentValue: req.params.value }] }
                : req.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
          stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, result })}\n`);
        }
      });
      return child;
    },
  });
  t.after(() => acpManager.dispose());

  // 1. 普通会话 start 与 send 输入口令：一律不建链，且返回可读 NON_SCHEDULING_SESSION 原因
  const passphrase = '请按已确认计划 2026-12-11-demo-plan 建链派发';
  const normalSession = await acpManager.start({
    kind: 'normal',
    project: env.projectA,
    prompt: '先开一个普通会话',
  });
  for (let i = 0; i < 40 && acpManager.list().find(s => s.id === normalSession.id)?.status !== 'idle'; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  const afterNormalSend = await acpManager.send(normalSession.id, passphrase);
  assert.equal(afterNormalSend.passphraseDag?.ok, false);
  assert.equal(afterNormalSend.passphraseDag?.code, 'NON_SCHEDULING_SESSION');
  assert.match(afterNormalSend.passphraseDag?.reason || '', /非调度会话|普通会话/);
  assert.equal(env.store.listRuns().length, 0, '普通会话发送口令不得创建根 run');

  // 2. 调度会话发送无 .json 后缀的日期型已确认计划口令，以及运行中 interrupt steer 发送幂等重放口令
  const sched = await env.manager.start({
    kind: 'scheduling',
    project: env.projectA,
    prompt: '巡检当前项目待办',
  });
  assert.equal(env.store.listRuns().length, 0);
  const steered = await env.manager.send(sched.id, passphrase, { interrupt: true });
  assert.equal(steered.passphraseDag?.ok, true);
  assert.equal(steered.passphraseDag?.reused, false);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
});

test('多段真实交接口令（含不要执行 npm ci、高风险边界否定声明）、软链别名 202 去重与答卡标题防误建链', async t => {
  let releaseSmoke;
  let smokeCalls = 0;
  const smokeGate = new Promise(resolve => { releaseSmoke = resolve; });
  const env = setupEnv(t, {
    resolveDesignCommit: async () => 'b'.repeat(40),
    smokeApprovedDesign: async () => {
      smokeCalls += 1;
      await smokeGate;
      return { ok: true, status: 'pass' };
    },
    verifyDesign: async () => ({ ok: true, evidence: { collector: 'fallback' } }),
  });

  // 1. 卡片标题带计划路径但用户答复「不同意」时，notifyCardAnswered 绝不能把卡面标题误当用户口令建链
  const idleSched = await env.manager.start({
    kind: 'scheduling',
    project: env.projectA,
    prompt: '先查看当前待办卡片',
  });
  await env.manager.notifyCardAnswered({
    card: {
      id: 88,
      title: '是否按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发？',
      lane: `scheduling:${idleSched.id}`,
      project: env.projectA,
    },
    answerText: '不同意，先等通知',
  });
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 0, '答卡标题含计划路径但用户未给口令时不得自动建链');

  // 2. 真实多段交接口令：含「实施已确认计划」「不要执行 npm ci」「遇到报错先定位」及高风险动作不授权边界说明，必须正常通过而不误判为否定或高风险请求
  const realHandoffPassphrase = [
    '作为本项目调度方，实施已确认计划 2026-12-11-demo-plan。',
    '先读 AGENTS.md 与 docs/dag-plans/2026-12-11-demo-plan.json；按 DAG 引用的 PRD、Spec 和节点契约执行。',
    '槽位已就绪，不要执行 npm ci，禁止启动私有进程，禁止重复创建 DAG；遇到报错先定位原因。',
    '不开启高风险动作 deploy；本次先完成实现、测试、独立审阅和按授权合并；release 发布、本机部署/重启及真实配置变更沿用各自授权边界，deploy、release、credentials 不在授权内。',
  ].join('\n');
  const parsed = parseDispatchPassphrase(realHandoffPassphrase);
  assert.equal(parsed.ok, true, `多段交接口令应识别为有效口令，实际：${parsed.reason}`);
  assert.deepEqual(parsed.requestedHighRiskActions, [], '高风险否定/授权边界声明不得误判为请求高风险动作');

  const afterHandoff = await env.manager.send(idleSched.id, realHandoffPassphrase);
  assert.equal(afterHandoff.passphraseDag?.ok, true);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE && r.project === env.projectA).length, 1);

  // 3. 同一项目通过真实路径启动 202 后台预检后，经软链别名路径重放口令必须复用同一在途创建任务（smokeCalls 仍为 1）
  const { symlinkSync } = await import('node:fs');
  const designRel = 'docs/design/2026-12-11-scheduling-reliability';
  mkdirSync(path.join(env.projectB, 'docs/dag-plans'), { recursive: true });
  cpSync(path.join(REPO_ROOT, designRel), path.join(env.projectB, designRel), { recursive: true });
  cpSync(path.join(REPO_ROOT, 'docs/2026-12-11-nomoto-reliability-ui-design.html'), path.join(env.projectB, 'docs/2026-12-11-nomoto-reliability-ui-design.html'));
  const realPlan = JSON.parse(readFileSync(path.join(REPO_ROOT, 'docs/dag-plans/2026-12-11-nomoto-scheduling-reliability.json'), 'utf8'));
  writeFileSync(path.join(env.projectB, 'docs/dag-plans/2026-12-11-alias-slow.json'), JSON.stringify({
    ...realPlan,
    plan_id: '2026-12-11-alias-slow',
    status: 'confirmed',
  }, null, 2));
  const aliasHolder = path.join(env.projectsRoot, 'alias-holder');
  mkdirSync(aliasHolder, { recursive: true });
  const aliasB = path.join(aliasHolder, 'beta-app');
  symlinkSync(env.projectB, aliasB);

  const slowPassphrase = '请按已确认计划 docs/dag-plans/2026-12-11-alias-slow.json 建链派发';
  env.manager.hubScheduling.hubConfig.dagCreateWaitMs = 40;
  const first202 = await createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
    sessionKind: 'scheduling',
    sessionProject: env.projectB,
    text: slowPassphrase,
  });
  assert.equal(first202.status, 202);
  const aliasReplay202 = await createDagFromPassphrase(env.manager.hubScheduling.hubConfig, {
    sessionKind: 'scheduling',
    sessionProject: aliasB,
    text: slowPassphrase,
  });
  assert.equal(aliasReplay202.status, 202);
  assert.equal(aliasReplay202.reused, true);
  assert.equal(smokeCalls, 1, '软链别名重放口令必须复用同一在途 202 创建任务');
  releaseSmoke();
  for (let i = 0; i < 40 && env.store.listRuns().filter(r => r.nodeId === ROOT_NODE && r.planId === '2026-12-11-alias-slow').length === 0; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 25));
  }
});

test('会话续跑（continueSession / resumeArchivedSession）不把历史转录当新口令解析：含多计划不拒续跑，原 run 已取消不重新建链', async t => {
  const env = setupEnv(t);
  writeConfirmedPlan(env.projectA, '2026-12-11-second-plan');

  // 1. 首轮口令建链后原根 run 被取消、会话归档关闭；续跑该会话时不得根据历史首轮口令重新建链（P2-2）
  const origin = await env.manager.start({
    kind: 'scheduling',
    project: env.projectA,
    prompt: '请按已确认计划 docs/dag-plans/2026-12-11-demo-plan.json 建链派发',
  });
  const roots1 = env.store.listRuns().filter(r => r.nodeId === ROOT_NODE);
  assert.equal(roots1.length, 1);
  env.store.finishRoot(roots1[0].runId, 'cancelled');
  await env.manager.close(origin.id);

  const continued1 = await env.manager.continueSession(origin.id);
  assert.equal(continued1.continuedFrom, origin.id);
  assert.equal(continued1.passphraseDag, undefined, '续跑转录不是新提交口令，不应附带 passphraseDag');
  assert.equal(
    env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length,
    1,
    '原 run 已终结（cancelled）时续跑归档会话不得自动重新建链',
  );

  // 2. 转录中讨论过两个不同计划路径，归档后通过 resumeArchivedSession 续跑：不得因 AMBIGUOUS_PASSPHRASE 拒绝续跑（P2-2）
  await env.manager.send(continued1.id, '请记录后续待排期的 docs/dag-plans/2026-12-11-second-plan.json，暂不建链');
  await env.manager.close(continued1.id);

  const continued2 = await resumeArchivedSession(env.manager, continued1.id);
  assert.equal(continued2.continuedFrom, continued1.id);
  assert.equal(continued2.passphraseDag, undefined);
  assert.equal(env.store.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
});
