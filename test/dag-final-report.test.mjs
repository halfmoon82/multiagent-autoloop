// DAG 终态完整报告生成、显式会话产物登记与幂等收口交付（R5 · #864）
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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
import { nodeDoneEventsFromRoot, terminalReportEventFromRoot } from '../src/node-events.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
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

  // 不支持类型
  writeFileSync(path.join(project, 'docs', 'plain.txt'), 'text');

  // 合法登记与去重
  const reg1 = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/report.md', source: 'dag-final-report', runId: 'r1' });
  const reg2 = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/sub/ok.md', source: 'dag-final-report', runId: 'r1' });
  const regDup = registerSessionArtifact({ root: runtimeRoot, sessionId, cwd: project, path: 'docs/report.md', source: 'dag-final-report', runId: 'r1' });
  assert.equal(reg1.path, 'docs/report.md');
  assert.equal(reg2.path, 'docs/sub/ok.md');
  assert.equal(regDup.path, 'docs/report.md');
  const listed = listExplicitSessionArtifacts({ root: runtimeRoot, sessionId, cwd: project });
  assert.deepEqual(listed.map(item => item.path).sort(), ['docs/report.md', 'docs/sub/ok.md']);

  // 拒绝越界/深度超限/符号链接逃逸/排除目录/不支持扩展名/非法 sessionId
  assert.throws(() => validateArtifactPath(project, '../outside/escape.md'), /越界/);
  assert.throws(() => validateArtifactPath(project, '/etc/passwd'), /越界/);
  assert.throws(() => validateArtifactPath(project, 'd1/d2/d3/too-deep.md'), /深度/);
  assert.throws(() => validateArtifactPath(project, 'node_modules/pkg/a.md'), /排除|允许/);
  assert.throws(() => validateArtifactPath(project, '.secret.md'), /隐藏|允许/);
  assert.throws(() => validateArtifactPath(project, 'docs/evil-link.md'), /越界|符号链接/);
  assert.throws(() => validateArtifactPath(project, 'docs/escape-dir/escape.md'), /越界|符号链接/);
  assert.throws(() => validateArtifactPath(project, 'docs/deep-link.md'), /越界|符号链接|深度/);
  assert.throws(() => validateArtifactPath(project, 'docs/plain.txt'), /不支持/);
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
  const rootRun = seedRootRun(store, project, { sessionId, status: 'done' });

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
