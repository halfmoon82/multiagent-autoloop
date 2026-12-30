// DAG 终态完整报告生成、显式会话产物登记与幂等收口交付（R5 · #864）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  validateArtifactPath,
  registerSessionArtifact,
  listExplicitSessionArtifacts,
  mergeSessionArtifacts,
  resolveSessionArtifacts,
  listSessionArtifacts,
  readSessionArtifact,
  readArtifact,
} from '../src/artifacts.mjs';
import {
  deliverDagFinalReport,
  renderFinalReportMarkdown,
  collectFinalReportData,
  startDagControllers,
} from '../src/dag-runtime.mjs';
import { attachOfficialCostToNodeRuns } from '../src/official-cost.mjs';
import { nodeDoneEventsFromRoot, terminalReportEventFromRoot } from '../src/node-events.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { reviveNode } from '../src/dag-controller.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { formatCompletionReport } from '../mobile/src/features/notifications/index.mjs';

const sha256Of = value => createHash('sha256').update(value).digest('hex');

function makeWorkspace(t) {
  const base = mkdtempSync(path.join(tmpdir(), 'dag-final-report-'));
  const runtimeRoot = path.join(base, 'runtime');
  const project = path.join(base, 'project');
  const outside = path.join(base, 'outside');
  mkdirSync(path.join(runtimeRoot, 'dag-runs'), { recursive: true });
  mkdirSync(path.join(project, 'docs'), { recursive: true });
  mkdirSync(path.join(project, 'apk'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, runtimeRoot, project, outside };
}

function seedRootRun(store, project, {
  planId = '2026-12-11-nomoto-scheduling-reliability',
  sessionId = '11111111-1111-4111-8111-111111111111',
  status = 'done',
  nodes = [
    { id: 'passphrase-guard', title: '口令预检与派发校验', contract: { files: ['src/dag-service.mjs'] } },
    { id: 'final-report-delivery', title: '终态报告与产物交付', contract: { files: ['src/artifacts.mjs'], artifacts: [{ path: 'apk/nomoto-v2.1.0.apk', purpose: 'Android 正式安装包' }] } },
  ],
  prs = [
    { nodeId: 'passphrase-guard', prUrl: 'https://github.com/halfmoon82/nomoto/pull/895', state: 'merged', mergeCommit: '932a10e', mergedAt: '2026-12-11T05:30:00.000Z' },
    { nodeId: 'final-report-delivery', prUrl: 'https://github.com/halfmoon82/nomoto/pull/908', state: 'merged', mergeCommit: 'abcdef1', mergedAt: '2026-12-11T05:52:00.000Z' },
  ],
  publish = {},
  cancelReason = null,
} = {}) {
  const root = store.createRun({
    project,
    planId,
    planDigest: 'digest-abc',
    confirmedActionIds: [...ALLOWED_ACTIONS],
    confirm: true,
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes,
  });
  const basePublish = {
    authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', sessionId, project, planId },
    nodes: {
      'passphrase-guard': { state: 'accepted', codeReviewStatus: 'accepted', verifyResult: { exitCode: 0, summary: 'npm test 42/42 通过' } },
      'final-report-delivery': { state: 'accepted', codeReviewStatus: 'accepted', verifyResult: { exitCode: 0, summary: 'test/dag-final-report.test.mjs 全绿' } },
    },
    approachChanges: [
      {
        nodeId: 'passphrase-guard',
        role: 'dev',
        reason: '槽位回收后续接被拒（ok:false）',
        action: '后台零模型核对无未交改动后改开新会话接续',
        result: 'attempt 2 执行成功并合入 PR #895',
        at: '2026-12-11T05:22:00.000Z',
      },
    ],
    ...publish,
  };
  store.updateRun(root.runId, { publish: basePublish });
  // 写入 PR 列表与终态
  const runFile = path.join(store.directory, `${root.runId}.json`);
  const raw = JSON.parse(readFileSync(runFile, 'utf8'));
  raw.prs = prs;
  raw.status = status;
  raw.createdAt = '2026-12-11T05:10:00.000Z';
  raw.updatedAt = '2026-12-11T05:52:00.000Z';
  raw.finishedAt = '2026-12-11T05:52:00.000Z';
  if (cancelReason) raw.cancelReason = cancelReason;
  writeFileSync(runFile, JSON.stringify(raw, null, 2));
  return store.getRun(root.runId);
}

test('显式产物登记：严格校验项目内相对路径、3 层深度上限、排除目录与拒绝符号链接逃逸', t => {
  const { runtimeRoot, project, outside } = makeWorkspace(t);
  const sessionId = '11111111-1111-4111-8111-111111111111';

  // 合法路径：1/2/3 层
  writeFileSync(path.join(project, 'README.md'), '# 根文档\n');
  writeFileSync(path.join(project, 'docs', 'report.md'), '# 报告\n');
  mkdirSync(path.join(project, 'docs', 'sub'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'sub', 'ok.md'), '# 三层内\n');

  // 非法深度（4 层）
  mkdirSync(path.join(project, 'd1', 'd2', 'd3'), { recursive: true });
  writeFileSync(path.join(project, 'd1', 'd2', 'd3', 'too-deep.md'), '# 超深\n');

  // 排除目录与隐藏文件
  mkdirSync(path.join(project, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(path.join(project, 'node_modules', 'pkg', 'a.md'), '# 依赖\n');
  writeFileSync(path.join(project, '.secret.md'), '# 隐藏\n');

  // 符号链接逃逸（文件级 + 目录级）
  writeFileSync(path.join(outside, 'escape.md'), '# 外部机密\n');
  symlinkSync(path.join(outside, 'escape.md'), path.join(project, 'docs', 'evil-link.md'));
  symlinkSync(outside, path.join(project, 'docs', 'escape-dir'));

  // 符号链接指向项目内超深文件
  symlinkSync(path.join(project, 'd1', 'd2', 'd3', 'too-deep.md'), path.join(project, 'docs', 'deep-link.md'));

  // 合法登记与去重
  const reg1 = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/report.md', source: 'dag-final-report', runId: 'r1' });
  const reg2 = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/sub/ok.md', source: 'dag-final-report', runId: 'r1' });
  const regDup = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/report.md', source: 'dag-final-report', runId: 'r1' });
  assert.equal(reg1.path, 'docs/report.md');
  assert.equal(reg2.path, 'docs/sub/ok.md');
  assert.equal(regDup.path, 'docs/report.md');
  const listed = listExplicitSessionArtifacts({ root: runtimeRoot, sessionId, cwd: project });
  assert.deepEqual(listed.map(item => item.path).sort(), ['docs/report.md', 'docs/sub/ok.md']);

  // 拒绝越界/深度超限/符号链接逃逸/排除目录/非法 sessionId
  assert.throws(() => validateArtifactPath(project, '../outside/escape.md'), /越界/);
  assert.throws(() => validateArtifactPath(project, '/etc/passwd'), /越界/);
  assert.throws(() => validateArtifactPath(project, 'd1/d2/d3/too-deep.md'), /深度/);
  assert.throws(() => validateArtifactPath(project, 'node_modules/pkg/a.md'), /排除|允许/);
  assert.throws(() => validateArtifactPath(project, '.secret.md'), /隐藏|允许/);
  assert.throws(() => validateArtifactPath(project, 'docs/evil-link.md'), /越界|符号链接/);
  assert.throws(() => validateArtifactPath(project, 'docs/escape-dir/escape.md'), /越界|符号链接/);
  assert.throws(() => validateArtifactPath(project, 'docs/deep-link.md'), /越界|符号链接|深度/);
  assert.throws(() => registerSessionArtifact({ root: runtimeRoot, sessionId: '../bad', cwd: project, path: 'docs/report.md' }), /会话/);
});

test('闲置与已关闭调度会话：DAG 终态后幂等生成完整报告，经显式登记进入产物页并可预览，不污染其他会话', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const archive = new SessionArchive(runtimeRoot);
  const boundSessionId = '22222222-2222-4222-8222-222222222222';
  const otherSessionId = '33333333-3333-4333-8333-333333333333';

  // 模拟一个已关闭的绑定调度会话（存档 endStatus=closed）
  await archive.save({
    id: boundSessionId,
    kind: 'scheduling',
    project,
    prompt: '按已确认计划 2026-12-11-nomoto-scheduling-reliability 建链派发',
    messages: [{ role: 'user', text: '按计划建链', at: '2026-12-11T05:05:00.000Z' }],
    createdAt: '2026-12-11T05:05:00.000Z',
    updatedAt: '2026-12-11T05:06:00.000Z',
    closedAt: '2026-12-11T05:07:00.000Z',
    endStatus: 'closed',
  });

  // 写入主工作区约定交付物及其 .sha256 校验文件
  const apkBytes = Buffer.from('fake-apk-binary-content-v2.1.0');
  const apkSha = sha256Of(apkBytes);
  writeFileSync(path.join(project, 'apk', 'nomoto-v2.1.0.apk'), apkBytes);
  writeFileSync(path.join(project, 'apk', 'nomoto-v2.1.0.apk.sha256'), `${apkSha}  nomoto-v2.1.0.apk\n`);

  const rootRun = seedRootRun(store, project, {
    sessionId: boundSessionId,
    status: 'queued',
    publish: {
      usage: { input: 320000, output: 162000, officialCost: 0.94 },
    },
  });

  // 添加子节点 run（含审阅 head SHA、测试摘要与重复 hubRun 去重测试）
  const devRun = store.createNodeRun(rootRun.runId, { nodeId: 'passphrase-guard', role: 'dev' });
  store.claim(devRun.runId, { slot: 1 });
  store.advance(devRun.runId, {
    advanceId: `${devRun.runId}:passphrase-guard:dev:1:1`,
    runId: devRun.runId, nodeId: 'passphrase-guard', role: 'dev', generation: 1, attempt: 1,
    outcome: 'done', detail: { prUrl: 'https://github.com/halfmoon82/nomoto/pull/895', commit: '932a10e', tests: 'npm test 42/42 通过' },
  });
  const revRun = store.createNodeRun(rootRun.runId, { nodeId: 'passphrase-guard', role: 'review' });
  store.claim(revRun.runId, { slot: 2 });
  store.advance(revRun.runId, {
    advanceId: `${revRun.runId}:passphrase-guard:review:1:1`,
    runId: revRun.runId, nodeId: 'passphrase-guard', role: 'review', generation: 1, attempt: 1,
    outcome: 'accepted', detail: { pr: 895, head: '932a10e', p0: 0, p1: 0, p2: 0, p3: 0, tests: '独立复审通过' },
  });

  // 根 run 正式进入终态 done
  store.finishRoot(rootRun.runId, 'done');

  const result = await deliverDagFinalReport({
    rootRun: store.getRun(rootRun.runId),
    store,
    config: { root: runtimeRoot },
  });

  assert.equal(result.ok, true);
  assert.equal(result.reportWritten, true);
  assert.equal(result.artifactsRegistered, true);
  assert.equal(result.messageDelivered, true);
  assert.match(result.reportPath, /^docs\/\d{4}-\d{2}-\d{2}-dagrun-.*-report\.md$/);
  assert.match(result.reportSha256, /^[0-9a-f]{64}$/);
  assert.equal(existsSync(path.join(project, result.reportPath)), true);

  // 验证完整报告要素齐全
  const content = readFileSync(path.join(project, result.reportPath), 'utf8');
  for (const needle of [
    '# DAG 终态交付报告',
    rootRun.runId,
    '2026-12-11-nomoto-scheduling-reliability',
    '已完成',
    'passphrase-guard',
    'https://github.com/halfmoon82/nomoto/pull/895',
    '932a10e',
    'npm test 42/42 通过',
    '调度自动动作留痕',
    '槽位回收后续接被拒',
    '后台零模型核对无未交改动后改开新会话接续',
    'attempt 2 执行成功并合入 PR #895',
    '未完成项',
    '官价估算 $0.94',
    'apk/nomoto-v2.1.0.apk',
    apkSha,
    '.sha256',
  ]) {
    assert.ok(content.includes(needle), `报告缺少关键要素：${needle}`);
  }

  // 闲置会话（artifacts=[]，轮次快照差为空）与已关闭会话，打开产物页均能直接看到并预览完整报告与交付物
  const idleSession = { id: boundSessionId, cwd: project, status: 'idle', artifacts: [], startedAt: '2026-12-11T05:05:00.000Z' };
  const idleArtifacts = resolveSessionArtifacts({ session: idleSession, root: runtimeRoot, includeFiles: true });
  assert.ok(idleArtifacts.some(f => f.path === result.reportPath && f.kind === 'doc' && f.explicit === true));
  assert.ok(idleArtifacts.some(f => f.path === 'apk/nomoto-v2.1.0.apk' && f.kind === 'file' && f.sha256 === apkSha));

  // 可直接经 readArtifact / readSessionArtifact 预览报告全文
  const preview = readSessionArtifact([idleSession], boundSessionId, result.reportPath);
  assert.equal(preview.content, content);
  assert.equal(readArtifact(project, result.reportPath).content, content);

  // 全局列表含该会话的显式产物，且绝不污染同项目其他会话
  const otherSession = { id: otherSessionId, cwd: project, status: 'idle', artifacts: [], startedAt: '2026-12-11T05:05:00.000Z' };
  assert.deepEqual(resolveSessionArtifacts({ session: otherSession, root: runtimeRoot, includeFiles: true }), []);
  const globalFiles = listSessionArtifacts([idleSession, otherSession], { root: runtimeRoot, includeFiles: true });
  assert.ok(globalFiles.some(f => f.sessionId === boundSessionId && f.path === result.reportPath));
  assert.equal(globalFiles.some(f => f.sessionId === otherSessionId && f.path === result.reportPath), false);

  // 已关闭会话的存档已收到收口消息（含报告直达路径），重复触发幂等不产生重复消息
  const savedBefore = await archive.read(boundSessionId);
  assert.equal(savedBefore.messages.length, 2);
  assert.match(savedBefore.messages[1].text, /任务链已收口/);
  assert.ok(savedBefore.messages[1].text.includes(result.reportPath));

  const second = await deliverDagFinalReport({
    rootRun: store.getRun(rootRun.runId),
    store,
    config: { root: runtimeRoot },
  });
  assert.equal(second.ok, true);
  assert.equal(second.idempotent, true);
  const savedAfter = await archive.read(boundSessionId);
  assert.equal(savedAfter.messages.length, 2, '重复触发不得产生重复收口消息');
});

test('中断补投幂等：首轮消息投递中断后重试只补投消息，不重复生成或重发', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const sessionId = '44444444-4444-4444-8444-444444444444';
  const rootRun = seedRootRun(store, project, { sessionId, status: 'done' });

  let attempts = 0;
  const delivered = [];
  const flakyDeliver = async payload => {
    attempts += 1;
    if (attempts === 1) throw new Error('simulated hub/archive interruption');
    delivered.push(payload);
  };

  // 第 1 次：落盘与产物登记成功，消息投递中断
  const first = await deliverDagFinalReport({
    rootRun,
    store,
    config: { root: runtimeRoot },
    deliverMessage: flakyDeliver,
  });
  assert.equal(first.ok, false);
  assert.equal(first.reportWritten, true);
  assert.equal(first.artifactsRegistered, true);
  assert.equal(first.messageDelivered, false);
  assert.equal(delivered.length, 0);

  // 第 2 次（补投）：仅补投消息并标记完成
  const retry = await deliverDagFinalReport({
    rootRun: store.getRun(rootRun.runId),
    store,
    config: { root: runtimeRoot },
    deliverMessage: flakyDeliver,
  });
  assert.equal(retry.ok, true);
  assert.equal(retry.messageDelivered, true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].reportPath, first.reportPath);

  // 第 3 次：完全幂等，不再调用 deliverMessage
  const third = await deliverDagFinalReport({
    rootRun: store.getRun(rootRun.runId),
    store,
    config: { root: runtimeRoot },
    deliverMessage: flakyDeliver,
  });
  assert.equal(third.ok, true);
  assert.equal(third.idempotent, true);
  assert.equal(delivered.length, 1);
  assert.equal(attempts, 2);
});

test('非 done 真实终态（cancelled / blocked_unknown / abandoned）同样生成含原因与未完成项的报告，非终态跳过', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const sessionId = '55555555-5555-4555-8555-555555555555';

  // 非终态不生成报告
  const activeRun = store.createRun({
    project, planId: 'active-plan', planDigest: 'd1',
    confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true, nodeId: ROOT_NODE, role: 'dev',
    nodes: [{ id: 'a', title: '节点 A' }],
  });
  const skipped = await deliverDagFinalReport({ rootRun: activeRun, store, config: { root: runtimeRoot } });
  assert.equal(skipped.skipped, true);

  // 取消终态生成报告并写明取消原因与未完成项
  store.finishRoot(activeRun.runId, 'cancelled');
  const file = path.join(store.directory, `${activeRun.runId}.json`);
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.cancelReason = '主人手动终止试点';
  raw.publish = {
    authorizationBasis: { sessionId },
    nodes: { a: { state: 'cancelled', lastError: '尚未完成开发' } },
  };
  writeFileSync(file, JSON.stringify(raw, null, 2));

  const res = await deliverDagFinalReport({ rootRun: store.getRun(activeRun.runId), store, config: { root: runtimeRoot }, deliverMessage: async () => {} });
  assert.equal(res.ok, true);
  const md = readFileSync(path.join(project, res.reportPath), 'utf8');
  assert.match(md, /已取消/);
  assert.match(md, /主人手动终止试点/);
  assert.match(md, /节点 A|a/);
  assert.match(md, /费用未上报|未知/);

  // terminalReportEventFromRoot 覆盖非 done 终态
  const termEvent = terminalReportEventFromRoot(store.getRun(activeRun.runId));
  assert.equal(termEvent.type, 'dag.final.report');
  assert.equal(termEvent.status, 'cancelled');
  assert.equal(termEvent.reportPath, res.reportPath);
});

test('nodeDoneEventsFromRoot 产出携带完整报告要素的 dag.chain.complete，且 completedAt 稳定不触发重复通知', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const rootRun = seedRootRun(store, project, { status: 'done' });
  const delivered = await deliverDagFinalReport({ rootRun, store, config: { root: runtimeRoot }, deliverMessage: async () => {} });
  assert.equal(delivered.ok, true);

  const updatedRoot = store.getRun(rootRun.runId);
  const events = nodeDoneEventsFromRoot(updatedRoot);
  const chain = events.find(e => e.type === 'dag.chain.complete');
  assert.ok(chain);
  assert.equal(chain.reportPath, delivered.reportPath);
  assert.equal(chain.reportSha256, delivered.reportSha256);
  assert.ok(Array.isArray(chain.nodes) && chain.nodes.length === 2);
  assert.ok(Array.isArray(chain.artifacts) && chain.artifacts.some(a => a.path === delivered.reportPath && a.sha256 === delivered.reportSha256));
  assert.ok(Array.isArray(chain.rework) && chain.rework.length >= 1);

  const formatted = formatCompletionReport(chain);
  assert.ok(formatted.includes(delivered.reportPath));
  assert.ok(formatted.includes(delivered.reportSha256));
  assert.ok(formatted.includes('passphrase-guard'));
});

test('startDagControllers 在根 run 进入终态后自动生成报告、登记产物并支持中断补投', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const sessionId = '66666666-6666-4666-8666-666666666666';
  const rootRun = seedRootRun(store, project, { sessionId, status: 'queued' });

  let calls = 0;
  const msgs = [];
  let resolveFirst;
  const firstAttemptDone = new Promise(resolve => { resolveFirst = resolve; });
  const mgr = startDagControllers({
    config: { root: runtimeRoot },
    store,
    request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    build: async ({ rootRun: activeRoot }) => ({
      async tick() {
        const file = path.join(store.directory, `${activeRoot.runId}.json`);
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        raw.status = 'done';
        raw.finishedAt = new Date().toISOString();
        raw.updatedAt = raw.finishedAt;
        writeFileSync(file, JSON.stringify(raw, null, 2));
        return { progress: [{ nodeId: ROOT_NODE, from: 'queued', to: 'done' }] };
      },
    }),
    deliverMessage: async payload => {
      calls += 1;
      if (calls === 1) {
        resolveFirst();
        throw new Error('temporary failure');
      }
      msgs.push(payload);
    },
  });
  t.after(() => mgr.stop());

  // 等待启动首轮完成（报告落盘 + 登记产物，消息投递中断）
  await firstAttemptDone;
  await new Promise(resolve => setTimeout(resolve, 20));
  const afterFirst = listExplicitSessionArtifacts({ root: runtimeRoot, sessionId, cwd: project });
  assert.equal(afterFirst.length, 1);
  assert.equal(msgs.length, 0);

  await mgr.tickOnce(); // 第二轮：补投消息成功
  assert.equal(msgs.length, 1);

  await mgr.tickOnce(); // 第三轮：完全幂等，不再重发
  assert.equal(msgs.length, 1);
  assert.equal(calls, 2);
});

test('mergeSessionArtifacts 并集去重保留显式元信息，视图层支持收口卡片与关闭会话产物直达预览', async () => {
  const merged = mergeSessionArtifacts(
    [
      { path: 'docs/report.md', name: 'report.md', size: 100, at: '2026-12-11T05:50:00.000Z', kind: 'doc' },
      { path: 'docs/note.md', name: 'note.md', size: 50, at: '2026-12-11T05:10:00.000Z', kind: 'doc' },
    ],
    [
      { path: 'docs/report.md', name: 'report.md', size: 120, at: '2026-12-11T05:52:00.000Z', kind: 'doc', source: 'dag-final-report', runId: 'r1', explicit: true },
    ],
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].path, 'docs/report.md');
  assert.equal(merged[0].explicit, true);
  assert.equal(merged[0].runId, 'r1');

  // 最小 DOM 桩验证 public/views.mjs 渲染收口卡片按钮与已关闭会话产物面板
  const fakeNode = tag => {
    const attrs = {};
    const node = {
      tagName: tag.toUpperCase(),
      className: '',
      textContent: '',
      dataset: {},
      children: [],
      style: {},
      classList: { add() {}, toggle() {} },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; },
      append(...items) {
        for (const item of items) this.children.push(typeof item === 'string' ? { textContent: item, children: [] } : item);
      },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      addEventListener() {},
    };
    return node;
  };
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const child of node.children || []) walk(child, pred, out);
    return out;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: fakeNode, createTextNode: text => ({ textContent: String(text), children: [] }) };
  try {
    const { renderSessionCard, renderArchivedSessions } = await import('../public/views.mjs');
    const reportPath = 'docs/2026-12-11-dagrun-abc-report.md';
    // 模拟经 SessionArchive 往返后仅剩纯文本（含 reportPath 后紧跟全角括号「（.sha256: ...）」）
    const archivedMsg = {
      role: 'agent',
      at: '2026-12-11T05:52:00.000Z',
      text: `任务链已收口：2026-12-11-nomoto-scheduling-reliability（已完成）\n根 Run：dagrun-abc · 2/2 节点验收通过\n完整终态报告与约定交付包已落入主工作区并同步至本会话「产物」页：\n- 可预览报告：${reportPath}（.sha256: 0123456789abcdef…）\n在「产物」页打开完整报告`,
    };
    const card = renderSessionCard({
      id: 'sess-closed-1',
      kind: 'scheduling',
      project: '/work/nomoto',
      status: 'closed',
      busy: false,
      createdAt: '2026-12-11T05:00:00.000Z',
      updatedAt: '2026-12-11T05:52:00.000Z',
      prompt: '调度会话',
      messages: [archivedMsg],
    }, {
      artifactsPanel: {
        sessionId: 'sess-closed-1',
        files: [{ path: reportPath, name: '2026-12-11-dagrun-abc-report.md', size: 1024, at: '2026-12-11T05:52:00.000Z', kind: 'doc', source: 'dag-final-report', label: 'DAG 终态交付报告' }],
      },
    });
    const openBtn = walk(card, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-view' && n.dataset?.path === reportPath);
    assert.ok(openBtn.length >= 2, '收口消息直达按钮与产物面板预览按钮均应渲染（即便会话已关闭）');
    assert.ok(openBtn.some(btn => btn.textContent.includes('在「产物」页打开完整报告')));
    const artifactBtn = walk(card, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-list');
    assert.equal(artifactBtn.length, 1, '已关闭会话仍保留「产物」入口按钮');

    // 已归档会话视图同样渲染直达完整报告按钮
    globalThis.Option = function Option(text, value) { return { tagName: 'OPTION', textContent: text, value }; };
    const [archivedCard] = renderArchivedSessions([{
      id: '11111111-1111-4111-8111-111111111111',
      kind: 'scheduling',
      project: '/work/nomoto',
      createdAt: '2026-12-11T05:00:00.000Z',
      updatedAt: '2026-12-11T05:52:00.000Z',
      endStatus: 'closed',
      messages: [archivedMsg],
    }], [{ path: '/work/nomoto' }]);
    const archivedOpenBtn = walk(archivedCard, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-view' && n.dataset?.path === reportPath);
    assert.equal(archivedOpenBtn.length, 1, '已归档会话收口消息应提供直达完整报告预览按钮');
  } finally {
    delete globalThis.Option;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('安全边界：按项目自动回退绑定调度会话、拒绝越界交付物登记、拒绝符号链接 docs 目录逃逸写入', async t => {
  const { runtimeRoot, project, outside } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const archive = new SessionArchive(runtimeRoot);
  const fallbackSessionId = '77777777-7777-4777-8777-777777777777';

  // 未在 authorizationBasis 写 sessionId 时，自动绑定同项目最近的调度会话
  await archive.save({
    id: fallbackSessionId,
    kind: 'scheduling',
    project,
    prompt: '项目调度会话',
    messages: [{ role: 'user', text: '启动', at: '2026-12-11T05:00:00.000Z' }],
    createdAt: '2026-12-11T05:00:00.000Z',
    updatedAt: '2026-12-11T05:01:00.000Z',
    endStatus: 'closed',
  });

  writeFileSync(path.join(outside, 'secret.apk'), 'evil');
  symlinkSync(path.join(outside, 'secret.apk'), path.join(project, 'apk', 'evil.apk'));

  const rootRun = seedRootRun(store, project, {
    sessionId: null,
    status: 'done',
    nodes: [
      {
        id: 'n1', title: '测试节点',
        contract: { files: ['src/a.mjs'], artifacts: [{ path: 'apk/evil.apk', purpose: '恶意符号链接交付物' }] },
      },
    ],
    prs: [],
    publish: { authorizationBasis: { mode: 'passphrase', sessionKind: 'scheduling', project } },
  });

  const res = await deliverDagFinalReport({ rootRun, store, config: { root: runtimeRoot } });
  assert.equal(res.ok, true);
  assert.equal(res.sessionId, fallbackSessionId);
  const explicit = listExplicitSessionArtifacts({ root: runtimeRoot, sessionId: fallbackSessionId, cwd: project });
  assert.deepEqual(explicit.map(item => item.path), [res.reportPath], '越界符号链接交付物绝不进入显式产物清单');

  // 符号链接 docs 目录逃逸写入必须拒绝
  const evilProject = path.join(outside, 'evil-proj');
  mkdirSync(evilProject, { recursive: true });
  symlinkSync(outside, path.join(evilProject, 'docs'));
  const evilRun = seedRootRun(store, evilProject, { sessionId: fallbackSessionId, status: 'done' });
  await assert.rejects(
    () => deliverDagFinalReport({ rootRun: evilRun, store, config: { root: runtimeRoot } }),
    /符号链接|越界/,
  );
});

test('P1 回归：SchedulingSessionManager 读取显式产物清单（含闲置与已关闭会话）且实时收口不被后续 persist 覆盖', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const archive = new SessionArchive(runtimeRoot);
  const manager = new SchedulingSessionManager({
    cwd: project,
    archiveRoot: runtimeRoot,
    hubScheduling: false,
    reviewDispatch: false,
    optChain: false,
  });
  const liveSessionId = '88888888-8888-4888-8888-888888888888';
  const closedSessionId = '99999999-9999-4999-8999-999999999999';

  writeFileSync(path.join(project, 'docs', 'turn-1.md'), '# 首轮产物\n');
  // 模拟一个已在内存运行过一轮（record.artifacts 已为数组）的闲置调度会话
  const liveRecord = {
    id: liveSessionId,
    kind: 'scheduling',
    sessionId: liveSessionId,
    agent: 'Hub 调度会话',
    cwd: project,
    status: 'idle',
    project,
    writableDir: null,
    continuedFrom: null,
    prompt: '执行本轮调度',
    taskTitle: '执行本轮调度',
    taskTitleLocked: true,
    queue: [],
    interruptRequested: false,
    stopReason: null,
    error: null,
    messages: [{ role: 'user', text: '启动', at: '2026-12-11T05:00:00.000Z' }],
    liveText: '',
    createdAt: '2026-12-11T05:00:00.000Z',
    updatedAt: '2026-12-11T05:05:00.000Z',
    artifacts: [{ path: 'docs/turn-1.md', size: 14, at: '2026-12-11T05:04:00.000Z', kind: 'doc' }],
    closed: false,
  };
  manager.sessions.set(liveSessionId, liveRecord);
  await archive.save({
    id: liveSessionId,
    kind: 'scheduling',
    project,
    prompt: liveRecord.prompt,
    messages: liveRecord.messages,
    createdAt: liveRecord.createdAt,
    updatedAt: liveRecord.updatedAt,
    endStatus: 'active',
  });

  // 模拟一个已关闭归档（不在 manager.sessions 中）的调度会话
  await archive.save({
    id: closedSessionId,
    kind: 'scheduling',
    project,
    prompt: '已关闭调度会话',
    messages: [{ role: 'user', text: '旧任务', at: '2026-12-11T04:00:00.000Z' }],
    createdAt: '2026-12-11T04:00:00.000Z',
    updatedAt: '2026-12-11T04:05:00.000Z',
    closedAt: '2026-12-11T04:05:00.000Z',
    endStatus: 'closed',
  });

  const liveRun = seedRootRun(store, project, { sessionId: liveSessionId, status: 'done' });
  const liveDelivered = await deliverDagFinalReport({
    rootRun: liveRun,
    store,
    config: { root: runtimeRoot },
    schedulingSessions: manager,
  });
  assert.equal(liveDelivered.ok, true);

  // 1) 闲置会话 listSessionArtifacts 必须合并显式登记的终态报告与原有轮次产物
  const liveArtifacts = await manager.listSessionArtifacts(liveSessionId);
  assert.ok(liveArtifacts.some(f => f.path === liveDelivered.reportPath && f.explicit === true), '闲置会话产物页必须列出显式登记的终态报告');
  assert.ok(liveArtifacts.some(f => f.path === 'docs/turn-1.md'), '原有轮次产物必须保留');

  // 2) 实时会话内存消息立即收到收口卡片，且后续关闭/持久化不得覆盖丢失
  const liveView = manager.list().find(item => item.id === liveSessionId);
  assert.ok(liveView.messages.some(m => m.text.includes(liveRun.runId) && m.text.includes(liveDelivered.reportPath)), '实时会话视图必须包含收口消息');
  await manager.close(liveSessionId);
  const archivedAfterClose = await archive.read(liveSessionId);
  assert.ok(archivedAfterClose.messages.some(m => m.text.includes(liveRun.runId) && m.text.includes(liveDelivered.reportPath)), '会话关闭再次 persist 后收口消息不得被覆盖丢失');

  // 3) 已关闭归档会话仍可通过 listSessionArtifacts / readSessionArtifact / resolveSessionDownload 查看和下载终态报告
  const closedRun = seedRootRun(store, project, { sessionId: closedSessionId, status: 'done' });
  const closedDelivered = await deliverDagFinalReport({
    rootRun: closedRun,
    store,
    config: { root: runtimeRoot },
    schedulingSessions: manager,
  });
  assert.equal(closedDelivered.ok, true);
  const closedArtifacts = await manager.listSessionArtifacts(closedSessionId);
  assert.deepEqual(closedArtifacts.map(f => f.path), [closedDelivered.reportPath], '已关闭会话只列本会话显式登记产物，不混入共享目录文件');
  const closedRead = await manager.readSessionArtifact(closedSessionId, closedDelivered.reportPath);
  assert.ok(closedRead.content.includes(closedRun.runId));
  const closedDl = await manager.resolveSessionDownload(closedSessionId, closedDelivered.reportPath);
  assert.equal(closedDl.name, path.basename(closedDelivered.reportPath));

  // 4) createConsoleServer 暴露 schedulingSessions；控制器与卡住巡检都必须拿到同一个管理器。
  const server = createConsoleServer({ root: runtimeRoot, host: '127.0.0.1', port: 0, hubUrl: 'http://127.0.0.1:1', ownerKey: 'k' }, manager);
  t.after(() => server.close());
  assert.equal(server.schedulingSessions, manager, 'server 必须暴露 schedulingSessions 供启动脚本传给 startDagControllers');
  const startSrc = readFileSync(new URL('../scripts/start.mjs', import.meta.url), 'utf8');
  assert.match(startSrc, /startDagControllers\(\{[^}]*schedulingSessions:\s*server\.schedulingSessions/, 'scripts/start.mjs 必须将 server.schedulingSessions 传入 startDagControllers');
  assert.match(startSrc, /createDagStallSweeper\(\{[^}]*schedulingSessions:\s*server\.schedulingSessions/, 'scripts/start.mjs 必须将 server.schedulingSessions 传入 DAG 卡住巡检');
});

test('P2a 回归：首次启动截断不回填历史已终结根 run，但实时转终态与中断补投正常交付', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const historicalSession = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const liveSession = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const interruptedSession = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

  // 历史已终结根 run（部署前早已结束、从未生成过终态报告）
  const historical = seedRootRun(store, project, { sessionId: historicalSession, status: 'done' });

  // 已中断半途交付的根 run（已有 sidecar 状态 reportWritten=true, messageDelivered=false）
  const interrupted = seedRootRun(store, project, { sessionId: interruptedSession, status: 'done' });
  const partialRes = await deliverDagFinalReport({
    rootRun: interrupted,
    store,
    config: { root: runtimeRoot },
    deliverMessage: async () => { throw new Error('interrupted before restart'); },
  });
  assert.equal(partialRes.partial, true);

  // 在途非终态根 run（将在本次 tick 内转为终态）
  const live = seedRootRun(store, project, { sessionId: liveSession, status: 'queued' });

  const deliveredRunIds = [];
  const mgr = startDagControllers({
    config: { root: runtimeRoot },
    store,
    request: async () => ({}),
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn() {},
    build: async ({ rootRun }) => ({
      async tick() {
        const file = path.join(store.directory, `${rootRun.runId}.json`);
        const raw = JSON.parse(readFileSync(file, 'utf8'));
        raw.status = 'done';
        raw.finishedAt = new Date().toISOString();
        raw.updatedAt = raw.finishedAt;
        writeFileSync(file, JSON.stringify(raw, null, 2));
        return { progress: [{ nodeId: ROOT_NODE, from: 'queued', to: 'done' }] };
      },
    }),
    deliverMessage: async payload => {
      deliveredRunIds.push(payload.rootRun.runId);
    },
  });
  t.after(() => mgr.stop());

  await mgr.tickOnce();
  // 历史已终结根 run 绝不回填
  assert.ok(!deliveredRunIds.includes(historical.runId), '历史已终结根 run 不得在部署首轮被回填');
  assert.equal(listExplicitSessionArtifacts({ root: runtimeRoot, sessionId: historicalSession, cwd: project }).length, 0, '历史根 run 不得登记产物');
  // 中断半途交付与实时转终态都必须完成交付
  assert.ok(deliveredRunIds.includes(interrupted.runId), '中断半途的终态报告必须补投完成');
  assert.ok(deliveredRunIds.includes(live.runId), '部署后实时转终态的根 run 必须立即生成并投递报告');
});

test('P2b 回归：无显式 sessionId 时优先按 runId/planId 精确归属，多无关历史会话不误投错会话', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const archive = new SessionArchive(runtimeRoot);
  const ownerSession = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const newerUnrelatedSession = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
  const planId = '2026-12-11-exact-owner-plan';

  const rootWithPlan = seedRootRun(store, project, {
    planId,
    sessionId: null,
    status: 'done',
    publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', project } },
  });

  // 真正的发起会话较早更新，但转录包含 planId
  await archive.save({
    id: ownerSession,
    kind: 'scheduling',
    project,
    prompt: `按计划 ${planId} 启动调度`,
    messages: [{ role: 'user', text: `请执行 ${planId}`, at: '2026-12-11T05:05:00.000Z' }],
    createdAt: '2026-12-11T05:05:00.000Z',
    updatedAt: '2026-12-11T05:12:00.000Z',
    closedAt: '2026-12-11T05:20:00.000Z',
    endStatus: 'closed',
  });
  // 另一个更晚更新的无关调度会话（同项目，但不含本计划或本 runId）
  await archive.save({
    id: newerUnrelatedSession,
    kind: 'scheduling',
    project,
    prompt: '处理别的线上告警',
    messages: [{ role: 'user', text: '看下别的问题', at: '2026-12-11T06:30:00.000Z' }],
    createdAt: '2026-12-11T06:30:00.000Z',
    updatedAt: '2026-12-11T06:40:00.000Z',
    closedAt: '2026-12-11T06:45:00.000Z',
    endStatus: 'closed',
  });

  const matched = await deliverDagFinalReport({ rootRun: rootWithPlan, store, config: { root: runtimeRoot } });
  assert.equal(matched.ok, true);
  assert.equal(matched.sessionId, ownerSession, '必须优先投递给含 planId/runId 证据的会话，而非更晚更新的无关会话');

  // 当存在多个同项目已关闭无关会话且无任何 runId/planId/时间重叠证据时，不盲投错会话
  const ambiguousRoot = seedRootRun(store, project, {
    planId: '2026-12-11-unmatched-plan',
    sessionId: null,
    status: 'done',
    publish: { authorizationBasis: { mode: 'console-api', sessionKind: 'scheduling', project } },
  });
  // 将两条会话都放到更晚时间，均不重叠也不提及该计划
  await archive.save({
    id: ownerSession,
    kind: 'scheduling',
    project,
    prompt: '无关会话一',
    messages: [],
    createdAt: '2026-12-11T07:00:00.000Z',
    updatedAt: '2026-12-11T07:05:00.000Z',
    closedAt: '2026-12-11T07:05:00.000Z',
    endStatus: 'closed',
  });
  const ambiguousRes = await deliverDagFinalReport({ rootRun: ambiguousRoot, store, config: { root: runtimeRoot } });
  assert.equal(ambiguousRes.ok, true);
  assert.equal(ambiguousRes.sessionId, null, '无法唯一归属时不误投给无关会话，报告照常落盘');
  assert.ok(existsSync(path.join(project, ambiguousRes.reportPath)));

  // POST /api/dag-runs 在存在唯一活跃调度会话时自动在 authorizationBasis 记录 sessionId
  execFileSync('git', ['init', '-q'], { cwd: project });
  const rulesFile = path.join(runtimeRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [] }));
  let capturedBody = null;
  const activeSid = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  const stubSessions = {
    list: async () => [{ id: activeSid, kind: 'scheduling', status: 'idle', project }],
    dispose() {},
  };
  const stubDagService = {
    create: async body => { capturedBody = body; return { runId: 'dagrun-api-bound', status: 'queued' }; },
    creations: () => [],
  };
  const server = createConsoleServer({
    root: runtimeRoot,
    rulesFile,
    host: '127.0.0.1',
    port: 0,
    hubUrl: 'http://127.0.0.1:1',
    ownerKey: 'k',
    projectRoots: [path.dirname(project)],
    dagService: stubDagService,
  }, stubSessions);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const resp = await fetch(`http://127.0.0.1:${port}/api/dag-runs`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      origin: `http://127.0.0.1:${port}`,
    },
    body: JSON.stringify({ project, planId: 'p1', confirm: true }),
  });
  assert.equal(resp.status, 201);
  assert.equal(capturedBody?.authorizationBasis?.sessionId, activeSid, 'POST /api/dag-runs 应记录活跃调度会话 ID');
});

test('补丁等待手工换打法后取消：终态报告只记复活请求，不虚报合入或复审执行', t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const root = seedRootRun(store, project, {
    status: 'running',
    nodes: [{ id: 'integration-review', title: '整合审阅', integration_review: true }],
    prs: [],
    publish: {
      nodes: {
        'integration-review': {
          state: 'waiting',
          waiting: { patchWait: true, role: 'review', runId: 'ir-1', patches: [], reason: 'P1 findings' },
        },
      },
      approachChanges: [],
    },
  });
  reviveNode(store, root, 'integration-review', 'change-approach');
  const cancelled = { ...store.getRun(root.runId), status: 'cancelled' };
  assert.equal(cancelled.publish.nodes['integration-review'].todo.kind, 'revive');
  assert.deepEqual(cancelled.prs, []);
  const data = collectFinalReportData({ rootRun: cancelled });
  const action = data.selfHealActions.find(a => a.nodeId === 'integration-review');
  assert.equal(action.action, '请求手工复活补丁等待节点并复审');
  assert.equal(action.result, '已记录复活请求，未记录补丁合入或复审执行结果');
  const md = renderFinalReportMarkdown(data);
  assert.doesNotMatch(md, /修复 PR 已合入|节点复活复审|派发返工补丁并手工复审/);
});

test('整合审阅 P1 回归：终态报告补采 publish.selfHeals 后台自愈、rework-patch 返工补丁 PR 与 patchWait 复审留痕', () => {
  const rootRun = {
    runId: 'dagrun-rework-1',
    planId: 'plan-rework',
    status: 'done',
    createdAt: '2026-12-11T05:00:00.000Z',
    finishedAt: '2026-12-11T06:00:00.000Z',
    nodes: [
      { id: 'node-a', title: '业务节点 A' },
      { id: 'integration-review', title: '整合审阅', integration_review: true },
    ],
    prs: [
      { nodeId: 'node-a', prUrl: 'https://github.com/o/r/pull/10', state: 'merged', mergeCommit: 'aaa111' },
      { nodeId: 'node-a', prUrl: 'https://github.com/o/r/pull/12', prNumber: 12, kind: 'rework-patch', state: 'merged', mergeCommit: 'bbb222', reviewedHeadSha: 'ccc333', targetNodeId: 'node-a', waitRunId: 'ir-run-1' },
    ],
    publish: {
      nodes: {
        'node-a': { state: 'accepted', codeReviewStatus: 'accepted' },
        'integration-review': {
          state: 'accepted',
          codeReviewStatus: 'accepted',
          waitHistory: [
            { patchWait: true, runId: 'ir-run-1', p1: 2, revivedAt: 1765432800000, auto: true, evidence: '全部活跃修复 PR（#12@ccc333）已按受审 SHA 合入主干（bbb222）', reason: '整合审阅发现 P1×2' },
            { dueAt: '2026-12-11T05:30:00.000Z', revivedAt: 1765431000000, auto: true, reason: '等待额度恢复' },
          ],
        },
      },
      selfHeals: [
        { at: '2026-12-11T05:20:00.000Z', nodeId: 'node-a', trigger: 'continue:ok=false', action: 'change-approach', ok: true, result: '动作轮返回 ok:false 后自动升级为 change-approach 恢复' },
      ],
    },
  };
  const data = collectFinalReportData({ rootRun, nodeRuns: [] });

  // 后台自愈记录（#912 写在 publish.selfHeals）必须进入留痕
  assert.ok(data.selfHealActions.some(a => a.nodeId === 'node-a' && a.action === 'change-approach' && a.result.includes('change-approach 恢复')), '必须采集 publish.selfHeals');

  // 节点 PR 汇总包含全部已合并 PR（含返工补丁）及其 kind，主字段保持向后兼容
  const nodeA = data.nodes.find(n => n.nodeId === 'node-a');
  assert.equal(nodeA.prUrl, 'https://github.com/o/r/pull/10');
  assert.equal(nodeA.prState, 'merged');
  assert.deepEqual(nodeA.prs.map(p => [p.prUrl, p.kind, p.state]), [
    ['https://github.com/o/r/pull/10', 'dev', 'merged'],
    ['https://github.com/o/r/pull/12', 'rework-patch', 'merged'],
  ]);

  // 返工补丁 PR 与 patchWait 复审证据进入动作留痕
  assert.ok(data.selfHealActions.some(a => a.nodeId === 'node-a' && a.action === '返工补丁 PR https://github.com/o/r/pull/12（受审 SHA ccc333）'), '返工补丁 PR 必须进入动作留痕');
  assert.ok(data.selfHealActions.some(a => a.nodeId === 'integration-review' && a.result.includes('#12@ccc333')), 'patchWait 复审证据必须进入动作留痕');
  assert.ok(!data.selfHealActions.some(a => a.trigger === '等待额度恢复'), '非 patchWait 的普通等待不计入返工留痕');

  const md = renderFinalReportMarkdown(data);
  assert.doesNotMatch(md, /本次运行无自动自愈或换打法记录/);
  assert.match(md, /pull\/12（rework-patch · merged）/);
  assert.match(md, /change-approach 恢复/);
});

test('整合审阅 P1 回归：网页已归档会话卡提供「产物」入口与产物面板（终态报告可预览/下载）', async () => {
  const fakeNode = tag => {
    const attrs = {};
    return {
      tagName: tag.toUpperCase(), className: '', textContent: '', dataset: {}, children: [], style: {},
      classList: { add() {}, toggle() {} },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k]; },
      append(...items) { for (const item of items) this.children.push(typeof item === 'string' ? { textContent: item, children: [] } : item); },
      prepend(...items) { this.children.unshift(...items); },
      replaceChildren(...items) { this.children = [...items]; },
      addEventListener() {},
    };
  };
  const walk = (node, pred, out = []) => {
    if (!node || typeof node !== 'object') return out;
    if (pred(node)) out.push(node);
    for (const child of node.children || []) walk(child, pred, out);
    return out;
  };
  const prevDoc = globalThis.document;
  globalThis.document = { createElement: fakeNode, createTextNode: text => ({ textContent: String(text), children: [] }) };
  globalThis.Option = function Option(text, value) { return { tagName: 'OPTION', textContent: text, value }; };
  try {
    const { renderArchivedSessions } = await import('../public/views.mjs');
    const id = '11111111-1111-4111-8111-111111111111';
    const record = {
      id, kind: 'scheduling', project: '/work/nomoto', endStatus: 'closed',
      createdAt: '2026-12-11T05:00:00.000Z', updatedAt: '2026-12-11T05:52:00.000Z',
      messages: [{ role: 'user', text: '旧任务', at: '2026-12-11T05:00:00.000Z' }],
    };
    const [closedCard] = renderArchivedSessions([record], [{ path: '/work/nomoto' }]);
    const entry = walk(closedCard, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-list' && n.dataset?.id === id);
    assert.equal(entry.length, 1, '已归档会话卡必须有「产物」入口');
    assert.equal(entry[0].textContent, '产物');
    assert.equal(walk(closedCard, n => n.className === 'artifact-panel').length, 0, '未展开时不渲染产物面板');

    const reportPath = 'docs/2026-12-11-dagrun-abc-report.md';
    const evil = '<img src=x onerror=alert(1)>.md';
    const [opened] = renderArchivedSessions([record], [{ path: '/work/nomoto' }], [], {}, {
      sessionId: id,
      files: [
        { path: reportPath, name: 'report.md', size: 2048, kind: 'doc', source: 'dag-final-report', label: 'DAG 终态交付报告' },
        { path: `docs/${evil}`, name: evil, size: 10, kind: 'doc' },
      ],
    });
    assert.equal(walk(opened, n => n.className === 'artifact-panel').length, 1, '展开后渲染产物面板');
    const view = walk(opened, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-view' && n.dataset?.path === reportPath && n.dataset?.id === id);
    assert.equal(view.length, 1, '终态报告可预览');
    assert.ok(walk(opened, n => n.tagName === 'BUTTON' && n.dataset?.action === 'artifact-download' && n.dataset?.path === reportPath).length, '终态报告可下载');
    const evilName = walk(opened, n => n.className === 'artifact-name' && n.textContent === `docs/${evil}`);
    assert.equal(evilName.length, 1, '不可信文件名以纯文本渲染');

    const [otherOpen] = renderArchivedSessions([record], [{ path: '/work/nomoto' }], [], {}, { sessionId: 'other', files: [] });
    assert.equal(walk(otherOpen, n => n.className === 'artifact-panel').length, 0, '其他会话的面板不串到本卡');
  } finally {
    delete globalThis.Option;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test('终态报告只读汇总节点回执诊断 receiptDiag（去敏有界），诊断损坏时 fail-open 不阻断报告生成', () => {
  const rootRun = {
    runId: 'dagrun-receipt-diag-1',
    planId: 'plan-receipt-diag',
    status: 'cancelled',
    cancelReason: 'user-cancel',
    createdAt: '2026-12-13T01:00:00.000Z',
    finishedAt: '2026-12-13T01:20:00.000Z',
    nodes: [
      { id: 'node-diag', title: '回执诊断节点' },
      { id: 'node-broken', title: '损坏诊断节点' },
    ],
    prs: [],
    publish: {
      nodes: {
        'node-diag': {
          state: 'gated',
          blockedReason: 'no-valid-advance',
          lastReceiptDiag: {
            at: 1765588200000,
            hubRunId: 501,
            hubRun: 9001,
            hubState: 'done',
            receiptCount: 1,
            category: 'advance-id-mismatch',
            reason: 'advance-id-mismatch Authorization: Bearer leak-in-report-123',
            sample: `{"advanceId":"wrong"} ghp_reportLeakToken999 ${'x'.repeat(260)}`,
          },
        },
        'node-broken': {
          state: 'cancelled',
          get lastReceiptDiag() { throw new Error('corrupt-diag-getter'); },
        },
      },
    },
  };
  const data = collectFinalReportData({ rootRun, nodeRuns: [] });
  const diagNode = data.nodes.find(n => n.nodeId === 'node-diag');
  assert.equal(diagNode.receiptDiag.category, 'advance-id-mismatch');
  assert.ok(diagNode.receiptDiag.reason.length <= 200);
  assert.ok(diagNode.receiptDiag.sample.length <= 200);
  assert.ok(!JSON.stringify(data).includes('leak-in-report-123'));
  assert.ok(!JSON.stringify(data).includes('ghp_reportLeakToken999'));
  assert.ok(data.selfHealActions.some(a => a.nodeId === 'node-diag' && a.trigger.includes('advance-id-mismatch')));

  const brokenNode = data.nodes.find(n => n.nodeId === 'node-broken');
  assert.equal(brokenNode.receiptDiag.category, 'unknown', '损坏诊断静默降级为 unknown');

  const md = renderFinalReportMarkdown(data);
  assert.match(md, /advance-id-mismatch/);
  assert.ok(!md.includes('leak-in-report-123'));
});

test('R6 · #862：终态报告部分轮次缺证据时分别写已上报、官价估算与未上报轮数，无模型轮不计未上报，全缺写未知并给轮数', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });

  // 1) 三轮模型轮（一实报 $1.25、一仅 Token + 实采官价估算 $0.38、一全无）+ 一轮无模型轮
  const partialRoot = seedRootRun(store, project, {
    planId: 'plan-partial-cost',
    status: 'done',
    nodes: [
      { id: 'n1', title: '实报节点' },
      { id: 'n2', title: '估算节点' },
      { id: 'n3', title: '缺证节点' },
    ],
    prs: [],
    publish: {
      nodes: {
        n1: { state: 'accepted' },
        n2: { state: 'accepted' },
        n3: { state: 'accepted' },
      },
    },
  });
  const partialData = collectFinalReportData({
    rootRun: partialRoot,
    nodeRuns: [
      { runId: 'nr-1', nodeId: 'n1', role: 'dev', status: 'done', hub: { hubRun: 901 }, usage: { input: 1000, output: 500, cost: 1.25 } },
      { runId: 'nr-1-dup', nodeId: 'n1', role: 'review', status: 'done', hub: { hubRun: 901 }, usage: { input: 1000, output: 500, cost: 1.25 } },
      { runId: 'nr-2', nodeId: 'n2', role: 'dev', status: 'done', hub: { hubRun: 902 }, usage: { input: 100_000, output: 10_000, officialCost: { amount: 0.37875, modelBasis: 'actual' }, billing: { priced: 1 } } },
      { runId: 'nr-3', nodeId: 'n3', role: 'dev', status: 'done', hub: { hubRun: 903 }, usage: null },
      { runId: 'nr-4', nodeId: 'n3', role: 'review', status: 'done', hub: { hubRun: 904 }, usageNoModel: true, usage: null },
    ],
  });
  assert.equal(partialData.usage.cost, 1.25);
  assert.ok(Math.abs(partialData.usage.officialCost - 0.37875) < 1e-9);
  assert.equal(partialData.usage.missingCostRounds, 1, '重复 hubRun 去重且无模型轮不计入未上报');
  assert.equal(partialData.usage.tokens, 111_500);
  assert.equal(
    partialData.usageText,
    '已上报 $1.25 · 官价估算 $0.38 · 1 轮未上报（实际更高） · 111,500 Token',
  );

  // 2) 按配置模型回退估算时，usageText 标注「按配置模型」；别名无价目时写明原因并计入未上报
  const fallbackData = collectFinalReportData({
    rootRun: partialRoot,
    nodeRuns: [
      {
        runId: 'nr-cfg', nodeId: 'n1', role: 'dev', status: 'done', hub: { hubRun: 911 },
        usage: { input: 10_000, output: 1_000, officialCost: { amount: 0.505, modelBasis: 'configured' }, billing: { priced: 1 } },
      },
      {
        runId: 'nr-alias', nodeId: 'n2', role: 'dev', status: 'done', hub: { hubRun: 912 },
        usage: { input: 5_000, output: 500, billing: { unavailable: 1 }, unpricedReason: 'alias-unpriced', unpricedModel: 'gemini-4-neon-high' },
      },
    ],
  });
  assert.match(fallbackData.usageText, /官价估算 \$0\.51（按配置模型）/);
  assert.match(fallbackData.usageText, /1 轮未上报（实际更高/);
  assert.match(fallbackData.usageText, /无官价/);

  // 3) 全部模型轮均缺证据时才写「未知」并给出轮数
  const allMissingData = collectFinalReportData({
    rootRun: partialRoot,
    nodeRuns: [
      { runId: 'nr-m1', nodeId: 'n1', role: 'dev', status: 'done', hub: { hubRun: 921 }, usage: null },
      { runId: 'nr-m2', nodeId: 'n2', role: 'dev', status: 'done', hub: { hubRun: 922 }, usage: null },
    ],
  });
  assert.equal(allMissingData.usage.missingCostRounds, 2);
  assert.equal(allMissingData.usageText, '未知（2 轮费用未上报）');

  // 4) deliverDagFinalReport 在节点自身未预填 usage 时从运行目录与 Hub 证据拉取实报、实采官价估算与未上报轮数
  const rulesFile = path.join(runtimeRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    agents: {
      claude: { name: 'Claude', use: 'claude', model: 'claude-opus-5-5' },
      'coord-acp-antigravity-tier-heavy': { name: 'AGY', use: 'hub-acp', command: ['/usr/local/bin/agy', 'acp', '--model', 'gemini-4-carbon'], model: 'gemini-4-carbon' },
      patrol: { name: 'Patrol', use: 'command', command: ['node', 'scan.mjs'] },
    },
    rules: [],
  }));
  // Hub run 932: Antigravity ACP 仅有标准 Token 用量、无实采模型名 → 回退执行者配置模型 gemini-4-carbon 估算并标注
  const dir932 = path.join(runtimeRoot, 'worker', 'runs', '932-1');
  mkdirSync(dir932, { recursive: true });
  writeFileSync(path.join(dir932, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir932, 'stdout-1.log'), JSON.stringify({
    type: 'result', session: 'req-932', finished: true, text: 'ok',
    billingUsage: { version: 1, provider: 'acp', sessionId: 's-932', rows: [], hubUsage: { input: 100_000, cached: 25_000, output: 10_000 } },
  }));

  const liveRoot = seedRootRun(store, project, { planId: 'plan-live-hub-report', status: 'queued' });
  const r1 = store.createNodeRun(liveRoot.runId, { nodeId: 'passphrase-guard', role: 'dev' });
  store.claim(r1.runId, { slot: 1 });
  store.updateRun(r1.runId, { hub: { hubRunId: 1, hubRun: 931 } });
  store.advance(r1.runId, {
    advanceId: `${r1.runId}:passphrase-guard:dev:1:1`,
    runId: r1.runId, nodeId: 'passphrase-guard', role: 'dev', generation: 1, attempt: 1,
    outcome: 'done', detail: { prUrl: 'https://github.com/halfmoon82/nomoto/pull/895', commit: '932a10e', tests: 'ok' },
  });
  const r2 = store.createNodeRun(liveRoot.runId, { nodeId: 'final-report-delivery', role: 'dev' });
  store.claim(r2.runId, { slot: 2 });
  store.updateRun(r2.runId, { hub: { hubRunId: 2, hubRun: 932 } });
  store.advance(r2.runId, {
    advanceId: `${r2.runId}:final-report-delivery:dev:1:1`,
    runId: r2.runId, nodeId: 'final-report-delivery', role: 'dev', generation: 1, attempt: 1,
    outcome: 'done', detail: { prUrl: 'https://github.com/halfmoon82/nomoto/pull/908', commit: 'abcdef1', tests: 'ok' },
  });
  const r3 = store.createNodeRun(liveRoot.runId, { nodeId: 'final-report-delivery', role: 'review' });
  store.claim(r3.runId, { slot: 1 });
  store.updateRun(r3.runId, { hub: { hubRunId: 3, hubRun: 933 } });
  store.advance(r3.runId, {
    advanceId: `${r3.runId}:final-report-delivery:review:1:1`,
    runId: r3.runId, nodeId: 'final-report-delivery', role: 'review', generation: 1, attempt: 1,
    outcome: 'accepted', detail: { pr: 908, head: 'abcdef1', p0: 0, p1: 0, p2: 0, p3: 0, tests: 'ok' },
  });
  store.finishRoot(liveRoot.runId, 'done');

  const fakeRequest = async (_cfg, endpoint) => {
    if (String(endpoint).startsWith('/v1/state')) {
      return {
        runs: [
          { id: 931, agent: 'claude', state: 'done', attempts: 1, finishedAt: '2026-12-11T05:30:00Z', usage: { input: 2000, output: 500, cost: 0.80 } },
          { id: 932, agent: 'coord-acp-antigravity-tier-heavy', state: 'done', attempts: 1, finishedAt: '2026-12-11T05:40:00Z', usage: null },
          { id: 933, agent: 'claude', state: 'done', attempts: 1, finishedAt: '2026-12-11T05:50:00Z', usage: null },
        ],
      };
    }
    return {};
  };

  const delivered = await deliverDagFinalReport({
    rootRun: store.getRun(liveRoot.runId),
    store,
    config: { root: runtimeRoot, rulesFile },
    request: fakeRequest,
    deliverMessage: async () => {},
  });
  assert.equal(delivered.ok, true);
  const reportMd = readFileSync(path.join(project, delivered.reportPath), 'utf8');
  assert.match(reportMd, /已上报 \$0\.80/);
  assert.match(reportMd, /官价估算 \$0\.51（按配置模型）/);
  assert.match(reportMd, /1 轮未上报（实际更高）/);

  // 5) 在表模型（如 gpt-6.2-sol）因长上下文缺会话明细无法计价时，报告仅记未上报，绝不误写「模型别名 gpt-6.2-sol 无官价」
  const dir934 = path.join(runtimeRoot, 'worker', 'runs', '934-1');
  mkdirSync(dir934, { recursive: true });
  writeFileSync(path.join(dir934, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir934, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-934',
    billingUsage: {
      version: 1,
      provider: 'openai',
      sessionId: '99991111-2222-3333-4444-555566667777',
      rows: [{ model: 'gpt-6.2-sol', usage: { input_tokens: 300_000, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 10_000 } }],
    },
  }));
  const longCtxNodeRuns = attachOfficialCostToNodeRuns({
    root: runtimeRoot,
    homeDir: runtimeRoot,
    nodeRuns: [
      { runId: 'nr-long', nodeId: 'n1', role: 'dev', status: 'done', hub: { hubRun: 934 }, hubAttempts: 1, agent: 'codex' },
    ],
  });
  const longCtxReport = collectFinalReportData({ rootRun: partialRoot, nodeRuns: longCtxNodeRuns });
  assert.equal(longCtxReport.usage.missingCostRounds, 1);
  assert.doesNotMatch(longCtxReport.usageText, /模型别名 gpt-6\.2-sol 无官价/);
});

test('#1491 / #864 终态报告续跑路由、已关闭延迟补投、跨项目拒投与未交付约定产物显式列出', async t => {
  const { runtimeRoot, project } = makeWorkspace(t);
  const store = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const archive = new SessionArchive(runtimeRoot);
  const manager = new SchedulingSessionManager({
    cwd: project,
    archiveRoot: runtimeRoot,
    hubScheduling: false,
    reviewDispatch: false,
    optChain: false,
  });
  t.after(() => manager.dispose());

  const makeLiveRecord = (id, proj, extra = {}) => ({
    id, kind: 'scheduling', sessionId: id, agent: 'Hub 调度会话', cwd: proj, status: 'idle', project: proj,
    writableDir: null, continuedFrom: null, continuedTo: null, prompt: '调度', taskTitle: '调度',
    taskTitleLocked: true, queue: [], interruptRequested: false, stopReason: null, error: null,
    messages: [], liveText: '', createdAt: '2026-12-30T01:00:00.000Z', updatedAt: '2026-12-30T01:00:00.000Z',
    artifacts: [], closed: false, ...extra,
  });

  // 1) 原会话已关闭且无后继 → 不得假报 messageDelivered=true；随后续跑产生 B → 补投落到 B 且 B 产物页有报告
  const oldSid = '11111111-aaaa-4aaa-8aaa-111111111111';
  const newSid = '22222222-bbbb-4bbb-8bbb-222222222222';
  await archive.save({
    id: oldSid, kind: 'scheduling', project, prompt: '旧调度', messages: [],
    createdAt: '2026-12-30T01:00:00.000Z', updatedAt: '2026-12-30T01:10:00.000Z',
    closedAt: '2026-12-30T01:10:00.000Z', endStatus: 'closed',
  });
  // 含一个缺失约定交付物（apk/missing.apk 不落盘），验证 #864 未交付项显式列出
  const root1 = seedRootRun(store, project, {
    planId: 'plan-1491-retry',
    sessionId: oldSid,
    status: 'done',
    nodes: [
      { id: 'n1', title: '交付节点', contract: { files: ['src/a.mjs'], artifacts: [{ path: 'apk/missing.apk', purpose: '缺失包' }] } },
    ],
    prs: [],
  });
  const first = await deliverDagFinalReport({ rootRun: root1, store, config: { root: runtimeRoot }, schedulingSessions: manager });
  assert.equal(first.messageDelivered, false, '目标会话已关闭且无后继时绝不得假报 messageDelivered=true');
  assert.match(first.lastDeliveryError || '', /session_closed/);

  // 续跑产生 B（continuedFrom=oldSid, oldSid.continuedTo=newSid）
  await archive.save({
    id: oldSid, kind: 'scheduling', project, prompt: '旧调度', messages: [],
    createdAt: '2026-12-30T01:00:00.000Z', updatedAt: '2026-12-30T01:20:00.000Z',
    closedAt: '2026-12-30T01:10:00.000Z', endStatus: 'closed', continuedTo: newSid,
  });
  const liveB = makeLiveRecord(newSid, project, { continuedFrom: oldSid });
  manager.sessions.set(newSid, liveB);
  await archive.save({ ...liveB, endStatus: 'active' });

  const retried = await deliverDagFinalReport({ rootRun: store.getRun(root1.runId), store, config: { root: runtimeRoot }, schedulingSessions: manager });
  assert.equal(retried.messageDelivered, true, '续跑产生存活后继后补投必须成功');
  assert.equal(retried.deliveredSessionId, newSid);
  assert.equal(retried.continuedFrom, oldSid);
  const deliveredMsg = manager.sessions.get(newSid).messages.at(-1);
  assert.ok(deliveredMsg.text.includes(root1.runId));
  assert.match(deliveredMsg.text, /未交付：apk\/missing\.apk/, '#864 缺失约定交付物必须显式列出');
  assert.equal(deliveredMsg.finalReport.deliveryIncomplete, true);
  const bArtifacts = await manager.listSessionArtifacts(newSid);
  assert.ok(bArtifacts.some(f => f.path === retried.reportPath), '续跑后继 B 的产物页也必须挂入终态报告');

  // 2) #1491 真实缺档场景：旧会话档案完全不存在，但新会话带 continuedFrom → 仍投递给新会话
  const ghostOld = '33333333-cccc-4ccc-8ccc-333333333333';
  const liveRescue = '44444444-dddd-4ddd-8ddd-444444444444';
  const rescueRec = makeLiveRecord(liveRescue, project, { continuedFrom: ghostOld });
  manager.sessions.set(liveRescue, rescueRec);
  await archive.save({ ...rescueRec, endStatus: 'active' });
  const root2 = seedRootRun(store, project, { planId: 'plan-1491-missing-old', sessionId: ghostOld, status: 'done', nodes: [{ id: 'a', title: 'A' }], prs: [] });
  const rescued = await deliverDagFinalReport({ rootRun: root2, store, config: { root: runtimeRoot }, schedulingSessions: manager });
  assert.equal(rescued.messageDelivered, true);
  assert.equal(rescued.deliveredSessionId, liveRescue, '旧会话 404 缺档时仍须路由到 continuedFrom 后继');
  assert.equal(rescued.continuedFrom, ghostOld);

  // 3) 跨项目冻结会话：严禁投递与登记产物，保留错误待重试
  const foreignSid = '55555555-eeee-4eee-8eee-555555555555';
  const foreignRec = makeLiveRecord(foreignSid, '/other/unrelated-project');
  manager.sessions.set(foreignSid, foreignRec);
  await archive.save({ ...foreignRec, endStatus: 'active' });
  const root3 = seedRootRun(store, project, { planId: 'plan-1491-cross', sessionId: foreignSid, status: 'done', nodes: [{ id: 'a', title: 'A' }], prs: [] });
  const cross = await deliverDagFinalReport({ rootRun: root3, store, config: { root: runtimeRoot }, schedulingSessions: manager });
  assert.equal(cross.artifactsRegistered, false, '跨项目绝不登记产物');
  assert.equal(cross.messageDelivered, false, '跨项目绝不投递消息');
  assert.match(cross.lastDeliveryError || '', /cross_project/);
  assert.equal(manager.sessions.get(foreignSid).messages.length, 0);
});
