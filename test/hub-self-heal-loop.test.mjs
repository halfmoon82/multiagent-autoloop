import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import {
  buildMinimalSelfHealEvent,
  createDagStallSweeper,
  findDagWaitingNeedsReview,
  inspectNodeDelivery,
  readSelfHealState,
  sweepDagSelfHeal,
} from '../src/dag-stall.mjs';
import { fakeAcp } from './fake-acp.mjs';
import { mkNode, setup } from './dag-fakes.mjs';

test('self-heal sweep reads run history asynchronously', async t => {
  const { store } = setup([mkNode('a')]);
  const read = t.mock.method(store, 'readRuns');
  t.mock.method(store, 'listRuns', () => { throw new Error('synchronous history scan'); });
  await sweepDagSelfHeal({ store });
  assert.ok(read.mock.callCount() > 0);
});

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# fixture\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function serverRequest(server, body, { url = '/api/worker-sessions', method = 'POST' } = {}) {
  const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  Object.assign(req, {
    url,
    method,
    headers: { host: '127.0.0.1', 'content-type': 'application/json', 'x-console-request': '1' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  return new Promise(resolve => {
    let status;
    server.emit('request', req, {
      writeHead(code) { status = code; },
      end(text) { resolve({ status, body: text ? JSON.parse(text) : {} }); },
    });
  });
}

function createRootAndChild(store, { project, mirrorPath = project, baseCommit, nodeId = 'node-a', role = 'dev', nodeState = 'claimed' }) {
  const nodes = [
    { id: 'upstream-ok', title: '已验收前置节点', depends_on: [], contract: { files: ['src/up.mjs'] } },
    { id: nodeId, title: '目标节点', depends_on: ['upstream-ok'], contract: { files: ['src/a.mjs'] } },
  ];
  const root = store.createRun({
    confirm: true,
    project,
    repo: 'halfmoon82/multiagent-autoloop',
    planId: 'plan-r2-self-heal',
    planDigest: 'digest-r2',
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes,
    confirmedActionIds: [...ALLOWED_ACTIONS],
    remoteUrl: 'https://github.com/halfmoon82/multiagent-autoloop.git',
    mirrorPath,
    baseBranch: 'main',
    baseCommit,
  });
  store.registerPr(root.runId, 'upstream-ok', 'https://github.com/halfmoon82/multiagent-autoloop/pull/101');
  store.markPrMerged(root.runId, 'https://github.com/halfmoon82/multiagent-autoloop/pull/101', { mergeCommit: '1111111' });
  const child = store.createNodeRun(root.runId, { nodeId, role });
  const claimed = store.claim(child.runId, { slot: 1 });
  store.updateRun(claimed.runId, { hub: { hubRunId: 501, hubRun: 901 } });
  store.updateRun(root.runId, {
    publish: {
      nodes: {
        'upstream-ok': { state: 'accepted', slot: null, prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/101', mergeCommit: '1111111' },
        [nodeId]: nodeState === 'blocked'
          ? { state: 'blocked', blockedRole: role, slot: 1, lastError: '首轮超时未留完成档案' }
          : nodeState === 'gated'
            ? { state: 'gated', gatedRole: role, slot: null, gateReason: '连续 3 次同打法超时', gateAt: Date.now() - 20 * 60_000 }
            : { state: role, slot: 1 },
      },
      approachChanges: [],
    },
  });
  return { root: store.getRun(root.runId), child: store.getRun(claimed.runId) };
}

test('关闭用户调度会话后：后台调度轮自动解绑已关闭同项目父会话继续执行，失效续接 ID 不预发 started、不死循环且保留双轨错误', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-self-heal-worker-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const project = initGitRepo(path.join(base, 'projects', 'app-a'));
  const otherProject = initGitRepo(path.join(base, 'projects', 'app-b'));
  const command = ['hub-session', 'buddy'];
  const rulesFile = path.join(runtimeRoot, 'rules.json');
  mkdirSync(runtimeRoot, { recursive: true });
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      buddy: { use: 'acp', access: 'edit', worker: 'local', command: [process.execPath, '--acp'] },
      coord: { use: 'hub-acp', access: 'edit', worker: 'local', command },
    },
    rules: [{ name: '项目调度', cwd: project }],
  }));

  const fakes = [];
  const hub = {
    postTurn: async () => ({ event: 1 }),
    readStatus: async () => ({ runs: [{ run: 1, state: 'done' }] }),
    readState: async () => ({}),
  };
  const manager = new SchedulingSessionManager({
    cwd: project,
    archiveRoot: runtimeRoot,
    projectRoots: [path.join(base, 'projects')],
    hubScheduling: hub,
    reviewDispatch: false,
    optChain: false,
    spawnFn: () => {
      const fake = fakeAcp({
        loadSession: true,
        updates: [{ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '后台自愈短轮完成' } }],
      });
      fakes.push(fake);
      return fake.child;
    },
  });
  t.after(() => manager.dispose());
  const server = createConsoleServer({
    root: runtimeRoot,
    rulesFile,
    projectRoots: [path.join(base, 'projects')],
    hubUrl: 'http://127.0.0.1:1',
  }, manager);
  const fetchFn = async (url, init = {}) => {
    const res = await serverRequest(server, init.body ? JSON.parse(init.body) : undefined, {
      url: new URL(url).pathname,
      method: init.method || 'GET',
    });
    return { ok: res.status < 400, status: res.status, json: async () => res.body };
  };

  // 1. 用户创建调度会话后立即关闭窗口离开电脑
  const parent = await manager.start({ kind: 'scheduling', project, prompt: '启动夜间任务' });
  await manager.close(parent.id);

  // 2. 首轮超时留下的失效续接 ID + 已被回收的槽位 cwd：严禁预发 started，且记录 initialFailure + recoveryFailure
  const deadResumeId = randomUUID();
  const recycledSlot = path.join(runtimeRoot, 'dag-mirrors', 'gone-slot-1');
  const failRecordDir = path.join(runtimeRoot, 'console-worker-continuations');
  mkdirSync(failRecordDir, { recursive: true });
  writeFileSync(path.join(failRecordDir, `${deadResumeId}.failure.json`), JSON.stringify({
    requestId: deadResumeId,
    initialFailure: { reason: 'worker console session timed out', at: '2026-12-11T15:00:00.000Z' },
  }));

  const contextFile = path.join(runtimeRoot, 'worker', 'runs', '801-1', 'context.json');
  mkdirSync(path.dirname(contextFile), { recursive: true });
  writeFileSync(contextFile, JSON.stringify({
    events: [{
      id: 'evt-closed-1',
      type: 'scheduling.message',
      subject: `scheduling:${parent.id}`,
      detail: JSON.stringify({ project, text: '后台跟进' }),
    }],
  }));

  const badEmits = [];
  await assert.rejects(
    runConsoleWorker(
      { access: 'edit', command, cwd: recycledSlot, prompt: '继续上一轮', resume: deadResumeId, contextFile },
      { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 5, emit: item => badEmits.push(item) },
    ),
    /requires a completed matching worker request/,
  );
  assert.equal(badEmits.some(item => item.started === true), false, '失效续接 ID 严禁预发 started 造成死循环');

  const dualTrack = JSON.parse(readFileSync(path.join(failRecordDir, `${deadResumeId}.failure.json`), 'utf8'));
  assert.equal(dualTrack.initialFailure?.reason, 'worker console session timed out');
  assert.match(String(dualTrack.recoveryFailure?.reason || ''), /requires a completed matching worker request/);

  // 3. 跨项目伪造已关闭 parentSession 依然必须拒绝
  const wrongProjectRequests = new ConsoleWorkerRequests(manager);
  await assert.rejects(
    () => wrongProjectRequests.start(
      { root: runtimeRoot, rulesFile, projectRoots: [path.join(base, 'projects')] },
      { requestId: randomUUID(), command, cwd: otherProject, prompt: '越项目冒用', scheduling: true, parentSession: parent.id },
    ),
    /项目绑定不一致|worker cwd/,
  );

  // 4. 去掉失效 resume 后，即使原用户调度会话已关闭，Hub 后台仍能开新会话独立闭环完成
  const okEmits = [];
  const reply = await runConsoleWorker(
    { access: 'edit', command, cwd: project, prompt: '按最小资料开新轮恢复', contextFile },
    { consoleUrl: 'http://127.0.0.1:50761', fetchFn, pollMs: 5, emit: item => okEmits.push(item) },
  );
  assert.equal(reply, '后台自愈短轮完成');
  assert.equal(okEmits.at(-1)?.finished, true);
});

test('零模型后台自愈：已交付仅缺回执时核对 worktree/PR 直接补回执推进；确认未开始时改开新轮；状态不明时仅发最小资料短轮', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-self-heal-evidence-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  // 场景 A：worktree 已有领先 baseCommit 的干净提交，仅缺回执 -> 零模型补 dag.node.advance 回执
  const dirA = path.join(base, 'runs-a');
  const storeA = createRunStore({ directory: dirA });
  const projectA = initGitRepo(path.join(base, 'proj-a'));
  const baseCommitA = execFileSync('git', ['-C', projectA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { root: rootA, child: childA } = createRootAndChild(storeA, { project: projectA, baseCommit: baseCommitA, nodeId: 'feat-a' });
  const slotA = path.join(projectA, '.worktrees', `dag-${rootA.runId}-slot-1`);
  execFileSync('git', ['-C', projectA, 'worktree', 'add', '-q', '-b', 'feat/a', slotA, baseCommitA]);
  mkdirSync(path.join(slotA, 'src'), { recursive: true });
  writeFileSync(path.join(slotA, 'src', 'a.mjs'), 'export const a = 1;\n');
  execFileSync('git', ['-C', slotA, 'add', 'src/a.mjs']);
  execFileSync('git', ['-C', slotA, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'deliver feat-a']);
  const deliveredSha = execFileSync('git', ['-C', slotA, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const postedA = [];
  const resA = await sweepDagSelfHeal({
    store: storeA,
    directory: dirA,
    home: base,
    post: async event => { postedA.push(event); return { event: postedA.length }; },
    readHubEvent: async () => ({
      runs: [{ run: 901, state: 'failed', error: 'resume or receipt repair requires a completed matching worker request', events: [] }],
    }),
  });
  assert.equal(resA.receiptsSynthesized.length, 1);
  assert.equal(postedA.filter(e => e.type === 'scheduling.message').length, 0, '确定性补回执必须零模型调用');
  assert.equal(postedA[0].type, 'dag.node.advance');
  assert.equal(JSON.parse(postedA[0].detail).detail.commit, deliveredSha);
  assert.equal(storeA.getRun(childA.runId).status, 'done');
  assert.equal(storeA.getRun(childA.runId).outcome, 'done');

  // 场景 A2：独立审阅（role='review'）失败时，即便 open PR 与 dev 提交都在，严禁把未审 PR 假补成 accepted 绕过审阅
  const dirRev = path.join(base, 'runs-rev');
  const storeRev = createRunStore({ directory: dirRev });
  const { root: rootRev, child: childRev } = createRootAndChild(storeRev, {
    project: projectA,
    baseCommit: baseCommitA,
    nodeId: 'feat-a',
    role: 'review',
  });
  storeRev.registerPr(rootRev.runId, 'feat-a', 'https://github.com/halfmoon82/multiagent-autoloop/pull/199');
  storeRev.updateRun(rootRev.runId, {
    publish: {
      nodes: {
        ...storeRev.getRun(rootRev.runId).publish.nodes,
        'feat-a': { state: 'review', slot: 1, commit: deliveredSha, prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/199' },
      },
    },
  });
  const postedRev = [];
  const resRev = await sweepDagSelfHeal({
    store: storeRev,
    directory: dirRev,
    home: base,
    post: async event => { postedRev.push(event); return { event: postedRev.length }; },
    readHubEvent: async () => ({
      runs: [{ run: 901, state: 'failed', error: 'reviewer quota exhausted before verdict', events: [] }],
    }),
  });
  assert.equal(resRev.receiptsSynthesized.length, 0, '独立审阅未完成时绝不能把 open PR 误判为已审通过');
  assert.equal(postedRev.some(e => e.type === 'dag.node.advance'), false);
  assert.equal(resRev.freshRevives.length, 1, '独立审阅首轮崩溃应零模型重排新审阅轮次');

  // 场景 B：槽位已被回收 / worktree 未开始且续接被拒 -> 零模型取消死 run 并排队新轮，不沿坏 resume 重试
  const dirB = path.join(base, 'runs-b');
  const storeB = createRunStore({ directory: dirB });
  const projectB = initGitRepo(path.join(base, 'proj-b'));
  const baseCommitB = execFileSync('git', ['-C', projectB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { root: rootB, child: childB } = createRootAndChild(storeB, {
    project: projectB,
    baseCommit: baseCommitB,
    nodeId: 'feat-b',
    nodeState: 'blocked',
  });
  const postedB = [];
  const resB = await sweepDagSelfHeal({
    store: storeB,
    directory: dirB,
    home: base,
    post: async event => { postedB.push(event); return { event: postedB.length }; },
    readHubEvent: async () => ({
      runs: [{ run: 901, state: 'failed', resume: 'dead-resume-1', error: 'resume or receipt repair requires a completed matching worker request', events: [] }],
    }),
  });
  assert.equal(resB.freshRevives.length, 1);
  assert.equal(postedB.filter(e => e.type === 'scheduling.message').length, 0, '确认未开始时零模型开新轮');
  const updatedRootB = storeB.getRun(rootB.runId);
  assert.equal(updatedRootB.publish.nodes['feat-b'].todo?.kind, 'revive');
  const updatedChildB = storeB.getRun(childB.runId);
  assert.ok(updatedChildB.hub?.initialFailure, '必须保留首轮错误 initialFailure');
  assert.ok(updatedChildB.hub?.recoveryFailure, '必须保留恢复错误 recoveryFailure');
  assert.ok(readSelfHealState(dirB).deadResumeIds.includes('dead-resume-1'));

  // 场景 C：worktree 存在未提交半截改动（状态不明） -> 启动最小资料短轮，不注入交互长聊天全文
  const dirC = path.join(base, 'runs-c');
  const storeC = createRunStore({ directory: dirC });
  const projectC = initGitRepo(path.join(base, 'proj-c'));
  const baseCommitC = execFileSync('git', ['-C', projectC, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { root: rootC, child: childC } = createRootAndChild(storeC, {
    project: projectC,
    baseCommit: baseCommitC,
    nodeId: 'feat-c',
    nodeState: 'blocked',
  });
  const slotC = path.join(projectC, '.worktrees', `dag-${rootC.runId}-slot-1`);
  execFileSync('git', ['-C', projectC, 'worktree', 'add', '-q', '-b', 'feat/c', slotC, baseCommitC]);
  mkdirSync(path.join(slotC, 'src'), { recursive: true });
  writeFileSync(path.join(slotC, 'src', 'a.mjs'), '// partial dirty edit\n');

  const secretChatText = '这段交互聊天长历史绝对不能被注入后台短轮 SECRET_CHAT_HISTORY_991';
  const postedC = [];
  const resC = await sweepDagSelfHeal({
    store: storeC,
    directory: dirC,
    home: base,
    chatTranscript: secretChatText,
    post: async event => { postedC.push(event); return { event: postedC.length }; },
    readHubEvent: async () => ({
      runs: [{ run: 901, state: 'failed', error: 'worker terminated mid-edit', events: [] }],
    }),
  });
  assert.equal(resC.shortTurns.length, 1);
  assert.equal(postedC.length, 1);
  assert.equal(postedC[0].type, 'scheduling.message');
  const shortDetail = JSON.parse(postedC[0].detail);
  assert.equal(shortDetail.project, projectC);
  assert.equal(shortDetail.rootRunId, rootC.runId);
  assert.equal(shortDetail.nodeId, 'feat-c');
  assert.equal(shortDetail.runId, childC.runId);
  assert.equal(shortDetail.attempt, 1);
  assert.ok(shortDetail.initialFailure);
  assert.ok(shortDetail.evidenceRefs?.worktree);
  assert.doesNotMatch(postedC[0].detail, /SECRET_CHAT_HISTORY_991/);
  const directEvent = buildMinimalSelfHealEvent({
    rootRun: rootC,
    nodeRun: childC,
    initialFailure: { reason: 'first timeout' },
    recoveryFailure: { reason: 'resume rejected' },
    evidenceRefs: { worktree: slotC },
  });
  assert.ok(JSON.parse(directEvent.detail).recoveryFailure);
});

test('关闭会话下动作轮 done 后强制核查 ok:false：自动换打法（change-approach）恢复，仍冲突则写入可核验 waiting 并保留已验收节点', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-self-heal-action-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const runsDir = path.join(runtimeRoot, 'dag-runs');
  mkdirSync(runsDir, { recursive: true });
  const store = createRunStore({ directory: runsDir });
  const project = initGitRepo(path.join(base, 'proj-action'));
  const baseCommit = execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  // 节点处于 gated（首轮连续 3 次超时），用户会话已关闭；前序调度动作轮发了 dag.revive(blocked-resolved)，
  // Hub 标记动作轮 state='done'，但动作真实返回 ok:false（REVIVE_REASON_REQUIRED / conflict）！
  const { root } = createRootAndChild(store, {
    project,
    baseCommit,
    nodeId: 'e2e-verify',
    nodeState: 'gated',
  });

  const schedActionsDir = path.join(runtimeRoot, 'sched-actions');
  mkdirSync(schedActionsDir, { recursive: true });
  writeFileSync(
    path.join(schedActionsDir, '2026-12-11.jsonl'),
    `${JSON.stringify({
      at: '2026-12-11T16:00:00.000Z',
      action: 'dag.revive',
      key: 'act-revive-1',
      ok: false,
      permanent: true,
      params: { runId: root.runId, nodeId: 'e2e-verify', reason: 'blocked-resolved' },
      result: { ok: false, error: `节点 e2e-verify 当前状态 gated，revive reason 只能是：gated-resolved、change-approach` },
    })}\n`,
  );

  const hubCalls = [];
  const sweeper = createDagStallSweeper({
    config: { root: runtimeRoot, hubUrl: 'http://hub.local', ownerKey: 'owner', sourceKey: 'source' },
    directory: runsDir,
    log: () => {},
    hub: async (_cfg, url, opts = {}) => {
      hubCalls.push({ url, opts });
      if (url === '/v1/state') {
        return {
          runs: [{
            id: 701,
            rule: '调度动作执行',
            state: 'done',
            summary: '调度动作被拒 1 个：dag.revive：节点 e2e-verify 当前状态 gated',
          }],
        };
      }
      if (url.startsWith('/v1/events/')) return { runs: [] };
      return { event: hubCalls.length };
    },
  });

  await sweeper.tick();

  const healedRoot = store.getRun(root.runId);
  // 1. 原已验收节点与 PR 完整保留
  assert.equal(healedRoot.publish.nodes['upstream-ok'].state, 'accepted');
  assert.equal(healedRoot.prs.find(p => p.nodeId === 'upstream-ok')?.state, 'merged');
  // 2. 读到动作轮 done 但 ok:false 后未停在“命令已发出”，自动升级为 change-approach 恢复！
  assert.equal(healedRoot.publish.nodes['e2e-verify'].todo?.kind, 'revive');
  assert.equal(healedRoot.publish.nodes['e2e-verify'].todo?.reason, 'change-approach');
  // 3. 双轨记录首轮错误与恢复错误，且写入 root.publish.selfHeals 供终态报告核查
  const healEntry = healedRoot.publish.selfHeals?.at(-1);
  assert.ok(healEntry, '必须在 root.publish.selfHeals 记录自愈触发原因、动作与真实结果');
  assert.match(String(healEntry.initialFailure?.reason || ''), /连续 3 次同打法超时/);
  assert.match(String(healEntry.recoveryFailure?.reason || ''), /gated|ok:false|被拒/);
  assert.equal(healEntry.action, 'change-approach');
  assert.equal(healEntry.ok, true);

  // 4. 重复 tick 幂等：同一条已处置的 ok:false 动作记录绝不死循环重做
  await sweeper.tick();
  assert.equal(store.getRun(root.runId).publish.selfHeals.length, healedRoot.publish.selfHeals.length);

  // 5. 真实 sched-action 审计不落 params 字段：连续第 2 条无 params 的 ok:false 同样不死循环换打法，自动转入 waiting；
  //    且对已在 dev 运行中的节点绝不因历史失败审计误改回 blocked
  writeFileSync(
    path.join(schedActionsDir, '2026-12-11.jsonl'),
    `${readFileSync(path.join(schedActionsDir, '2026-12-11.jsonl'), 'utf8')}${JSON.stringify({
      at: new Date(Date.now() + 1000).toISOString(),
      action: 'dag.revive',
      key: 'act-revive-2-no-params',
      ok: false,
      permanent: true,
      result: { error: '节点 e2e-verify 当前状态 gated，upstream quota window locked' },
    })}\n${JSON.stringify({
      at: new Date(Date.now() + 2000).toISOString(),
      action: 'dag.revive',
      key: 'act-revive-running-dev',
      ok: false,
      permanent: true,
      result: { error: '节点 upstream-ok 当前状态 accepted，revive reason 只能是：（此状态不可复活）' },
    })}\n`,
  );
  store.updateRun(root.runId, {
    publish: {
      nodes: {
        ...store.getRun(root.runId).publish.nodes,
        'running-dev': { state: 'dev', slot: 2 },
      },
    },
  });
  writeFileSync(
    path.join(schedActionsDir, '2026-12-11.jsonl'),
    `${readFileSync(path.join(schedActionsDir, '2026-12-11.jsonl'), 'utf8')}${JSON.stringify({
      at: new Date(Date.now() + 3000).toISOString(),
      action: 'dag.revive',
      key: 'act-revive-active-dev-node',
      ok: false,
      permanent: true,
      result: { error: '节点 running-dev 当前状态 dev，revive reason 只能是：（此状态不可复活）' },
    })}\n`,
  );
  await sweepDagSelfHeal({
    store,
    directory: runsDir,
    home: runtimeRoot,
    post: async () => ({ event: 99 }),
  });
  const parkedRoot = store.getRun(root.runId);
  assert.equal(parkedRoot.publish.nodes['running-dev'].state, 'dev', '正在运行的 dev 节点严禁被旧失败审计回退为 blocked');
  assert.equal(parkedRoot.publish.nodes['running-dev'].todo ?? null, null);
  const parkedNode = parkedRoot.publish.nodes['e2e-verify'];
  assert.equal(parkedNode.state, 'waiting');
  assert.ok(parkedNode.waiting?.anchor, '未恢复时必须写入合法 waiting.anchor');
  assert.ok(parkedNode.waiting?.dueAt && Number.isFinite(parkedNode.waiting?.dueAtMs), '必须写入明确时间边界 dueAt');
  assert.match(String(parkedNode.waiting?.reason || ''), /quota/);
});

test('审阅 P2 回归：无 runId 的失败动作审计在多条在途链同名节点时不猜归属，早于链创建的历史审计不回放', async t => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-self-heal-xproj-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const runtimeRoot = path.join(base, 'runtime');
  const runsDir = path.join(runtimeRoot, 'dag-runs');
  mkdirSync(runsDir, { recursive: true });
  const store = createRunStore({ directory: runsDir });
  const projA = initGitRepo(path.join(base, 'proj-a'));
  const projB = initGitRepo(path.join(base, 'proj-b'));
  const commitOf = dir => execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const { root: rootA } = createRootAndChild(store, { project: projA, baseCommit: commitOf(projA), nodeId: 'integration-review', nodeState: 'gated' });
  const { root: rootB } = createRootAndChild(store, { project: projB, baseCommit: commitOf(projB), nodeId: 'integration-review', nodeState: 'gated' });
  const schedActionsDir = path.join(runtimeRoot, 'sched-actions');
  mkdirSync(schedActionsDir, { recursive: true });
  const line = (key, at) => `${JSON.stringify({ at, action: 'dag.revive', key, ok: false, result: { error: '节点 integration-review 当前状态 gated，revive reason 只能是：gated-resolved、change-approach' } })}\n`;
  writeFileSync(path.join(schedActionsDir, '2026-12-11.jsonl'), line('ambiguous', new Date(Date.now() + 1000).toISOString()));
  await sweepDagSelfHeal({ store, directory: runsDir, home: runtimeRoot });
  for (const r of [rootA, rootB]) {
    const n = store.getRun(r.runId).publish.nodes['integration-review'];
    assert.equal(n.state, 'gated', '同名节点跨链时不得按 nodeId 猜归属');
    assert.equal(n.todo ?? null, null);
  }
  // B 结束后，A 唯一；但早于 A 创建的历史审计不得回放，已判为歧义的条目也不再复活处理
  store.updateRun(rootB.runId, { publish: { cancelRequested: true } });
  writeFileSync(path.join(schedActionsDir, '2026-12-11.jsonl'), line('ambiguous', new Date(Date.now() + 1000).toISOString()) + line('stale-history', '2020-01-01T00:00:00.000Z'));
  await sweepDagSelfHeal({ store, directory: runsDir, home: runtimeRoot });
  const nA = store.getRun(rootA.runId).publish.nodes['integration-review'];
  assert.equal(nA.state, 'gated');
  assert.equal(nA.todo ?? null, null);
  // 唯一且晚于链创建的新审计照常自愈
  writeFileSync(path.join(schedActionsDir, '2026-12-12.jsonl'), line('fresh-unique', new Date(Date.now() + 2000).toISOString()));
  await sweepDagSelfHeal({ store, directory: runsDir, home: runtimeRoot });
  assert.equal(store.getRun(rootA.runId).publish.nodes['integration-review'].todo?.reason, 'change-approach');
});

test('审阅 P3 回归：dev 新槽位重派以 prepareBase 为基线，上一代 node.commit 不被误判为已交付', () => {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hub-self-heal-prepbase-')));
  try {
    const project = initGitRepo(path.join(base, 'proj'));
    const prevCommit = execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const rootRun = { runId: 'dagrun-x-1', project, mirrorPath: project, prs: [] };
    const slot = path.join(project, '.worktrees', 'dag-dagrun-x-1-slot-2');
    writeFileSync(path.join(project, 'next.txt'), 'n\n');
    execFileSync('git', ['-C', project, 'add', 'next.txt']);
    execFileSync('git', ['-C', project, '-c', 'user.name=F', '-c', 'user.email=f@example.com', 'commit', '-q', '-m', 'main moved']);
    const freshBase = execFileSync('git', ['-C', project, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '--detach', slot, freshBase]);
    const out = inspectNodeDelivery({ rootRun, nodeRun: { nodeId: 'n', role: 'dev', slot: 2 }, node: { commit: prevCommit, prepareBase: freshBase, slot: 2 } });
    assert.equal(out.delivered, false, '新槽位未有新提交时不得零模型补 done 回执');
    assert.equal(out.status, 'unstarted');
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('Pass 2 守卫：跳过 gated 与 attempts-exhausted 节点（3 轮 0 次误触发 change-approach），blocked 节点复用控制器 blockedEvidence 校验', async t => {
  // 1. 复现审阅 P1：节点连续失败满预算进入 gated 后，Pass 2 在连续 3 轮巡检中均不得将其设为 change-approach
  const s = setup([mkNode('a')]);
  t.after(() => rmSync(s.directory, { recursive: true, force: true }));
  for (let i = 0; i < 6; i++) {
    await s.ctl.tick();
    s.claimAll();
    const cur = s.runOf('a');
    s.hub.set(cur.hub.hubRunId, { status: 'failed' });
    await s.ctl.tick();
  }
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  assert.equal(s.runOf('a').generation, 2);
  assert.equal(s.runOf('a').attempt, 3);

  let changeApproachCycles = 0;
  for (let cycle = 0; cycle < 3; cycle++) {
    const res = await sweepDagSelfHeal({
      store: s.store,
      directory: s.directory,
      readHubEvent: async eventNo => ({
        runs: [{ run: 900 + Number(eventNo), state: 'failed', error: 'worker failed without advance', events: [] }],
      }),
    });
    const snapNode = s.store.getRun(s.root.runId).publish?.nodes?.a;
    if (snapNode?.todo?.reason === 'change-approach' || res.freshRevives.some(item => item.reason === 'change-approach')) {
      changeApproachCycles++;
    }
    // 即使控制器接着 tick，也不得因 Pass 2 误写待办而派生第 3/4/5 代
    await s.ctl.tick();
    const latest = s.runOf('a');
    if (latest.status !== 'cancelled') {
      for (let k = 0; k < 3 && s.ctl.snapshot().nodes.a.state !== 'gated'; k++) {
        s.claimAll();
        s.hub.set(s.runOf('a').hub.hubRunId, { status: 'failed' });
        await s.ctl.tick();
      }
    }
  }
  assert.equal(changeApproachCycles, 0, 'gated 节点在 3 轮 Pass 2 巡检中 change-approach 触发次数必须为 0');
  assert.equal(s.ctl.snapshot().nodes.a.state, 'gated');
  assert.equal(s.runOf('a').generation, 2);

  // 2. attempts-exhausted（attempt 满 3 次）节点：Pass 2 跳过，交由控制器既有换打法/升级 gate 阶梯处理
  const sExhausted = setup([mkNode('ex')]);
  t.after(() => rmSync(sExhausted.directory, { recursive: true, force: true }));
  for (let i = 0; i < 2; i++) {
    await sExhausted.ctl.tick();
    sExhausted.claimAll();
    sExhausted.receipt('ex', 'dev', 'failed');
    await sExhausted.ctl.tick();
  }
  sExhausted.claimAll();
  await sExhausted.blockNow('ex', 'dev');
  await sExhausted.ctl.tick();
  assert.equal(sExhausted.ctl.snapshot().nodes.ex.state, 'blocked');
  assert.equal(sExhausted.runOf('ex').attempt, 3);

  const resExhausted = await sweepDagSelfHeal({
    store: sExhausted.store,
    directory: sExhausted.directory,
    blockedEvidence: async () => ({ blocked: false, detail: '证据已消失但尝试次数已满' }),
    readHubEvent: async () => ({ runs: [{ run: 999, state: 'failed', events: [] }] }),
  });
  assert.equal(resExhausted.freshRevives.length, 0, '尝试满 3 次的节点在 Pass 2 必须跳过');
  assert.equal(sExhausted.store.getRun(sExhausted.root.runId).publish.nodes.ex.todo ?? null, null);

  // 3. blocked 节点复用控制器 blockedEvidence 校验，且恢复使用 blocked-resolved（不误升档 change-approach，后续 tick 不触发 RUN_CANCELLED）
  let evidence = { blocked: true, detail: 'Hub 阻塞证据仍在' };
  const sBlocked = setup([mkNode('b')], { blockedEvidence: async () => evidence });
  t.after(() => rmSync(sBlocked.directory, { recursive: true, force: true }));
  await sBlocked.ctl.tick();
  sBlocked.claimAll();
  await sBlocked.blockNow('b', 'dev');
  await sBlocked.ctl.tick();
  assert.equal(sBlocked.ctl.snapshot().nodes.b.state, 'blocked');

  const stillBlocked = await sweepDagSelfHeal({
    store: sBlocked.store,
    directory: sBlocked.directory,
    blockedEvidence: async () => evidence,
    readHubEvent: async () => ({ runs: [{ run: 910, state: 'failed', error: 'worker failed', events: [] }] }),
  });
  assert.equal(stillBlocked.freshRevives.length, 0, 'blockedEvidence 判定仍阻塞时不得在 Pass 2 偷跑复活');
  assert.equal(sBlocked.store.getRun(sBlocked.root.runId).publish.nodes.b.todo ?? null, null);

  // 产物缺失等控制器后置阻塞（latestChild 已 done）也不得被 Pass 2 误复活
  const sArtifact = setup([mkNode('art')]);
  t.after(() => rmSync(sArtifact.directory, { recursive: true, force: true }));
  await sArtifact.ctl.tick();
  sArtifact.claimAll();
  sArtifact.receipt('art', 'dev', 'done');
  sArtifact.store.updateRun(sArtifact.root.runId, {
    publish: {
      nodes: {
        art: { state: 'blocked', blockedRole: 'dev', blockedReason: 'artifact-missing', slot: null, todo: null },
      },
    },
  });
  const resArtifact = await sweepDagSelfHeal({
    store: sArtifact.store,
    directory: sArtifact.directory,
    readHubEvent: async () => ({ runs: [{ run: 911, state: 'failed', events: [] }] }),
  });
  assert.equal(resArtifact.freshRevives.length, 0, '后置产物缺失阻塞节点不得被 Pass 2 自动复活');

  // 阻塞证据消失后：Pass 2 以 blocked-resolved 恢复（而非因槽位已释放误用 change-approach），且控制器 tick 正常派生 attempt 2
  evidence = { blocked: false, detail: 'Hub run 910 已终态，自动复活' };
  const resolvedRes = await sweepDagSelfHeal({
    store: sBlocked.store,
    directory: sBlocked.directory,
    blockedEvidence: async () => evidence,
    readHubEvent: async () => ({ runs: [{ run: 910, state: 'failed', error: 'worker failed', events: [] }] }),
  });
  assert.equal(resolvedRes.freshRevives.length, 1);
  assert.equal(resolvedRes.freshRevives[0].reason, 'blocked-resolved');
  assert.equal(sBlocked.store.getRun(sBlocked.root.runId).publish.nodes.b.todo?.reason, 'blocked-resolved');
  await sBlocked.ctl.tick();
  assert.equal(sBlocked.runOf('b').generation, 1);
  assert.equal(sBlocked.runOf('b').attempt, 2);
  assert.equal(sBlocked.runOf('b').attemptReason, 'blocked-resolved');

  // claimed 态死续接取消后，控制器 tick 同样能顺畅派生 attempt 2（不抛 RUN_CANCELLED）
  const sClaimed = setup([mkNode('c')]);
  t.after(() => rmSync(sClaimed.directory, { recursive: true, force: true }));
  await sClaimed.ctl.tick();
  sClaimed.claimAll();
  const resClaimed = await sweepDagSelfHeal({
    store: sClaimed.store,
    directory: sClaimed.directory,
    readHubEvent: async () => ({
      runs: [{ run: 912, state: 'failed', resume: 'dead-resume-c', error: 'resume or receipt repair requires a completed matching worker request', events: [] }],
    }),
  });
  assert.equal(resClaimed.freshRevives.length, 1);
  assert.equal(resClaimed.freshRevives[0].reason, 'blocked-resolved');
  await sClaimed.ctl.tick();
  assert.equal(sClaimed.ctl.snapshot().nodes.c.lastError, null);
  assert.equal(sClaimed.runOf('c').generation, 1);
  assert.equal(sClaimed.runOf('c').attempt, 2);

  // 默认未显式传入 blockedEvidence 时，自动复用 createBlockedEvidence（Hub run 仍在 claimed 维持阻塞，终态才复活）
  const sDefaultBlocked = setup([mkNode('d')]);
  t.after(() => rmSync(sDefaultBlocked.directory, { recursive: true, force: true }));
  await sDefaultBlocked.ctl.tick();
  sDefaultBlocked.claimAll();
  await sDefaultBlocked.blockNow('d', 'dev');
  await sDefaultBlocked.ctl.tick();
  let hubRunState = 'claimed';
  const resStillClaimed = await sweepDagSelfHeal({
    store: sDefaultBlocked.store,
    directory: sDefaultBlocked.directory,
    readHubEvent: async () => ({ runs: [{ run: 913, state: hubRunState, events: [] }] }),
  });
  assert.equal(resStillClaimed.freshRevives.length, 0, '默认 createBlockedEvidence 在 Hub run 仍 claimed 时必须维持阻塞');
  hubRunState = 'done';
  const resHubDone = await sweepDagSelfHeal({
    store: sDefaultBlocked.store,
    directory: sDefaultBlocked.directory,
    readHubEvent: async () => ({ runs: [{ run: 913, state: hubRunState, events: [] }] }),
  });
  assert.equal(resHubDone.freshRevives.length, 1, '默认 createBlockedEvidence 在 Hub run 终态后以 blocked-resolved 复活');
  assert.equal(resHubDone.freshRevives[0].reason, 'blocked-resolved');

  // 4. blocked（blocked_unknown）节点因冲突动作转入 waiting 后到期：不得让控制器 reviewWaiting 触发 REVIVE_REASON_REQUIRED 空转，到期由自愈巡检以合规原因复活
  const sBlkWait = setup([mkNode('bw')]);
  t.after(() => rmSync(sBlkWait.directory, { recursive: true, force: true }));
  // 控制器与自愈巡检共用同一时钟，否则控制器永远到不了 dueAt，测不出 waiting-due 空转。
  const blkClock = () => sBlkWait.clock.t;
  await sBlkWait.ctl.tick();
  sBlkWait.claimAll();
  await sBlkWait.blockNow('bw', 'dev');
  await sBlkWait.ctl.tick();
  assert.equal(sBlkWait.ctl.snapshot().nodes.bw.state, 'blocked');
  assert.equal(sBlkWait.runOf('bw').status, 'blocked_unknown');

  const resBlkParked = await sweepDagSelfHeal({
    store: sBlkWait.store,
    directory: sBlkWait.directory,
    now: blkClock(),
    actionOutcomes: [{
      key: 'act-blk-conflict-1',
      action: 'dag.revive',
      ok: false,
      params: { runId: sBlkWait.root.runId, nodeId: 'bw', reason: 'change-approach' },
      result: { ok: false, conflict: true, error: 'upstream quota window conflict' },
    }],
  });
  assert.equal(resBlkParked.waitingParked.length, 1);
  assert.equal(sBlkWait.ctl.snapshot().nodes.bw.state, 'waiting');
  assert.equal(sBlkWait.store.getRun(sBlkWait.root.runId).publish.nodes.bw.blockedRole ?? null, null);
  const parkedWaiting = sBlkWait.store.getRun(sBlkWait.root.runId).publish.nodes.bw.waiting;
  assert.equal(parkedWaiting.dueAtMs, null, '控制器不得按 waiting-due 自行复活 blocked_unknown');
  assert.equal(parkedWaiting.selfHealDueAtMs, blkClock() + 30 * 60 * 1000);
  // 自愈巡检 30 分钟会自己复活，15 分钟的 needsReview 唤醒既多花一轮调度又误报「到期时间已过」。
  assert.deepEqual(findDagWaitingNeedsReview(sBlkWait.store.listRuns(), { now: blkClock() + 16 * 60 * 1000 }), []);

  sBlkWait.clock.t += 31 * 60 * 1000;
  await sBlkWait.ctl.tick();
  assert.equal(sBlkWait.ctl.snapshot().nodes.bw.lastError, null, 'blocked_unknown 转 waiting 到期后控制器 tick 不得抛 REVIVE_REASON_REQUIRED');
  const resBlkDue = await sweepDagSelfHeal({
    store: sBlkWait.store,
    directory: sBlkWait.directory,
    now: blkClock(),
  });
  assert.equal(resBlkDue.freshRevives.length, 1);
  await sBlkWait.ctl.tick();
  assert.equal(sBlkWait.ctl.snapshot().nodes.bw.lastError, null);
  assert.equal(sBlkWait.runOf('bw').attempt, 2);

  // 5. 同代 dev 已 done、review 为 blocked_unknown：是否延后到自愈巡检必须按等待角色的子轮判断，不能被同代 dev 轮误导
  const sRole = setup([mkNode('rv')]);
  t.after(() => rmSync(sRole.directory, { recursive: true, force: true }));
  await sRole.ctl.tick();
  sRole.claimAll();
  sRole.receipt('rv', 'dev', 'done');
  for (let i = 0; i < 6 && sRole.ctl.snapshot().nodes.rv.state !== 'review'; i++) await sRole.ctl.tick();
  assert.equal(sRole.ctl.snapshot().nodes.rv.state, 'review');
  await sRole.ctl.tick();
  sRole.claimAll();
  await sRole.blockNow('rv', 'review');
  await sRole.ctl.tick();
  assert.equal(sRole.ctl.snapshot().nodes.rv.state, 'blocked');
  // 让同代 dev 轮排在列表最前，复现读取顺序决定 latestChild 的情形。
  const readRuns = sRole.store.readRuns;
  sRole.store.readRuns = async () => (await readRuns()).sort((a, b) => (a.role === 'dev' ? -1 : 0) - (b.role === 'dev' ? -1 : 0));
  await sweepDagSelfHeal({
    store: sRole.store,
    directory: sRole.directory,
    now: sRole.clock.t,
    actionOutcomes: [{
      key: 'act-role-conflict-1',
      action: 'dag.revive',
      ok: false,
      params: { runId: sRole.root.runId, nodeId: 'rv', reason: 'change-approach' },
      result: { ok: false, conflict: true, error: 'upstream quota window conflict' },
    }],
  });
  const roleWaiting = sRole.store.getRun(sRole.root.runId).publish.nodes.rv.waiting;
  assert.equal(roleWaiting.role, 'review');
  assert.equal(roleWaiting.dueAtMs, null, 'review 子轮为 blocked_unknown 时同样交自愈巡检复活');
  sRole.clock.t += 31 * 60 * 1000;
  await sRole.ctl.tick();
  assert.equal(sRole.ctl.snapshot().nodes.rv.lastError, null);
});
