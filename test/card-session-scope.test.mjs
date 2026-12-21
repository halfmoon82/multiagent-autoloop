import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as decisionCard from '../src/decision-card.mjs';
import * as cardRouter from '../src/card-router.mjs';
import { createCardRouting } from '../src/card-routing.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDesignConfirmService } from '../src/design-confirm.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const AT = new Date('2026-12-21T10:00:00.000Z');
const now = () => AT;

const SAMPLE_DECISION = {
  id: 'export-scope',
  question: '账单导出默认包含哪些字段？',
  impact: '不决定的话本月财务核对表先不生成。',
  options: [
    { label: '仅汇总金额与日期', benefit: '不涉及客户明细，导出最快。', cost: '对账异常时需二次查单。' },
    { label: '含脱敏客户编号与明细', benefit: '一次导出即可逐笔核对。', cost: '文件体积更大，需按月归档。' },
  ],
  recommendation: '仅汇总金额与日期',
  recommendationReason: '日常月度汇总无需暴露明细，最小数据面更稳妥。',
};

const decisionBlock = list => `请先确认方案取舍：\n\n\`\`\`json\n${JSON.stringify({ decisions: list })}\n\`\`\`\n`;
const acpReply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const acpPrompts = fake => fake.requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join('\n'));

const closeServer = async srv => {
  if (!srv) return;
  srv.closeAllConnections?.();
  await close(srv);
};

function createTestEnv() {
  const root = mkdtempSync(path.join(tmpdir(), 'card-session-scope-'));
  const home = path.join(root, 'home');
  const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project');
  const userCodex = path.join(root, 'user-codex');
  const rulesFile = path.join(home, 'rules.json');
  mkdirSync(scripts, { recursive: true });
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(userCodex, { recursive: true });
  writeFileSync(rulesFile, JSON.stringify({
    rules: [{ name: 'demo-project-rule', cwd: project }],
    agents: {},
    sources: {},
  }));
  return { root, home, scripts, project, userCodex, rulesFile };
}

test('跨端来源与会话内去重纯函数：区分 web/app/mac/harmony/word，同会话同问题去重且保留收益代价约束', () => {
  assert.equal(typeof decisionCard.resolveDecisionSource, 'function');
  assert.equal(typeof decisionCard.isInSessionDecisionKind, 'function');
  assert.equal(decisionCard.isInSessionDecisionKind('normal'), true);
  assert.equal(decisionCard.isInSessionDecisionKind('design'), true);
  assert.equal(decisionCard.isInSessionDecisionKind('scheduling'), false);

  assert.equal(decisionCard.resolveDecisionSource('web'), 'web');
  assert.equal(decisionCard.resolveDecisionSource('word'), 'word');
  assert.equal(decisionCard.resolveDecisionSource('app', { platform: 'Android' }), 'app');
  assert.equal(decisionCard.resolveDecisionSource('app', { platform: 'macOS' }), 'mac');
  assert.equal(decisionCard.resolveDecisionSource('app', { platform: 'harmony' }), 'harmony');
  assert.equal(decisionCard.SOURCE_LABELS.mac, 'Mac 卡片');
  assert.equal(decisionCard.SOURCE_LABELS.harmony, '鸿蒙卡片');

  const state = decisionCard.createDecisionState();
  const first = decisionCard.ingestReply(state, decisionBlock([SAMPLE_DECISION]), { now });
  assert.equal(first.added.length, 1);

  // 同问题以不同 id 再次输出时原地更新待决卡，不产生第二张重复待决卡
  const dupPending = decisionCard.ingestReply(state, decisionBlock([{
    ...SAMPLE_DECISION,
    id: 'export-scope-v2',
    question: '账单导出默认包含哪些字段?',
  }]), { now });
  assert.equal(dupPending.added.length, 0);
  assert.equal(decisionCard.publicDecisions(state).decisions.length, 1);
  assert.equal(decisionCard.publicDecisions(state).decisions[0].id, 'export-scope');

  // 选定记录 mac 来源；选定后同问题同选项被模型重复携带时不再冒出新待决卡
  const picked = decisionCard.pickOption(state, 'export-scope', '仅汇总金额与日期', {
    by: '主人',
    source: 'mac',
    now,
  });
  assert.equal(picked.chosen.source, 'mac');
  assert.match(decisionCard.writebackText(picked), /Mac 卡片/);

  decisionCard.ingestReply(state, decisionBlock([{ ...SAMPLE_DECISION, id: 'export-scope-repeat' }]), { now });
  assert.equal(decisionCard.publicDecisions(state).decisions.length, 1);
  assert.equal(decisionCard.pendingDecisions(state).length, 0);
});

test('卡片归属分类：活跃普通/设计会话选项卡归会话内，孤儿/凭据输入/兜底卡与调度实施卡进待我处理', () => {
  assert.equal(typeof cardRouter.classifyCardSessionScope, 'function');
  const sessions = [
    { id: 'norm-1', kind: 'normal', status: 'idle', project: '/work/demo' },
    { id: 'des-1', kind: 'design', status: 'running', project: '/work/demo' },
    { id: 'closed-des', kind: 'design', status: 'closed', project: '/work/demo' },
    { id: 'sched-1', kind: 'scheduling', status: 'idle', project: '/work/demo', hubSubject: 'scheduling:sched-1' },
  ];

  const normalOptionCard = {
    id: 101,
    state: 'open',
    lane: 'normal:norm-1',
    title: '采用哪种导出格式？',
    options: ['CSV', 'Excel'],
  };
  assert.equal(cardRouter.classifyCardSessionScope(normalOptionCard, { sessions }).scope, 'session');
  assert.equal(cardRouter.classifyCardSessionScope(normalOptionCard, { sessions }).sessionKind, 'normal');

  const designOptionCard = {
    id: 102,
    state: 'open',
    thread: 'thread:设计会话执行:design:des-1',
    rule: '设计会话执行',
    title: '草稿缓存保留多久？',
    options: ['仅当前会话', '跨重启保留'],
  };
  assert.equal(cardRouter.classifyCardSessionScope(designOptionCard, { sessions }).scope, 'session');
  assert.equal(cardRouter.classifyCardSessionScope(designOptionCard, { sessions }).sessionKind, 'design');

  // 已关闭会话或不存在会话的孤儿卡：fail-safe 留待我处理，绝不丢待办
  const closedDesignCard = { ...designOptionCard, id: 103, thread: 'thread:设计会话执行:design:closed-des' };
  const orphanDesignCard = { ...designOptionCard, id: 104, thread: 'thread:设计会话执行:design:missing-id' };
  assert.equal(cardRouter.classifyCardSessionScope(closedDesignCard, { sessions }).scope, 'todo');
  assert.equal(cardRouter.classifyCardSessionScope(orphanDesignCard, { sessions }).scope, 'todo');

  // 无选项自由输入凭据卡与系统兜底呈报卡：保留在待我处理
  const credentialFreeInput = { id: 105, state: 'open', lane: 'normal:norm-1', title: '请输入测试网登录验证码', options: [] };
  const fallbackGateCard = { ...designOptionCard, id: 106, fallbackPresented: true };
  assert.equal(cardRouter.classifyCardSessionScope(credentialFreeInput, { sessions }).scope, 'todo');
  assert.equal(cardRouter.classifyCardSessionScope(fallbackGateCard, { sessions }).scope, 'todo');

  // 调度会话与 DAG 实施决策：进入待我处理
  const schedCard = { id: 107, state: 'open', lane: 'scheduling:sched-1', rule: '调度会话执行', title: '灰度放量是否继续？', options: ['继续', '暂停'] };
  const dagCard = { id: 108, state: 'open', rule: 'dag.demo.dev', project: '/work/demo', title: '外部接口超时阈值确认', options: ['5 秒', '15 秒'] };
  assert.equal(cardRouter.classifyCardSessionScope(schedCard, { sessions }).scope, 'todo');
  assert.equal(cardRouter.classifyCardSessionScope(dagCard, { sessions }).scope, 'todo');
});

test('普通会话与设计会话选项卡只在会话内：支持跨端来源、其他想法、口头回答与不合格退回，不进待我处理且保留权限与设计确认', async t => {
  const env = createTestEnv();
  const hubState = { runs: [], cards: [], lines: [], spending: {} };
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, hubState);
    return json(res, { ok: true });
  });

  const badCard = { ...SAMPLE_DECISION, id: 'bad-one', options: [SAMPLE_DECISION.options[0]] };
  const secondDecision = {
    ...SAMPLE_DECISION,
    id: 'archive-policy',
    question: '导出完成后旧账单文件怎么处理？',
    options: [
      { label: '保留 90 天自动归档', benefit: '兼顾复查与空间。', cost: '占用少量本地磁盘。' },
      { label: '导出后立即清理临时包', benefit: '磁盘零残留。', cost: '复查需重新生成。' },
    ],
    recommendation: '保留 90 天自动归档',
  };
  const thirdDecision = {
    ...SAMPLE_DECISION,
    id: 'notify-target',
    question: '对账表生成后提醒谁？',
    options: [
      { label: '只提醒本人', benefit: '不打扰团队。', cost: '休假时需人工转发。' },
      { label: '同步发财务群', benefit: '团队即时跟进。', cost: '群消息增多。' },
    ],
    recommendation: '只提醒本人',
  };

  let spawnCount = 0;
  const fakes = [
    // 1) 普通会话：先输出不合格卡触发退回重写，再输出 3 张合格卡，同时带一个未决权限请求
    fakeAcp({
      updates: [acpReply(decisionBlock([badCard]))],
    }),
    // 2) 设计会话：输出合格卡 + 产出一份设计稿以触发设计稿确认卡
    fakeAcp({
      updates: [acpReply(decisionBlock([SAMPLE_DECISION]))],
    }),
  ];
  const manager = new SchedulingSessionManager({
    cwd: env.project,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakes[spawnCount++].child,
    writableDir: env.scripts,
    archiveRoot: env.home,
    userCodexHome: env.userCodex,
    hubScheduling: false,
    now,
    settleMs: 5,
  });

  const deviceAuth = createDeviceStore({ file: path.join(env.home, 'device-auth.json') });
  const androidToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '安卓机', platform: 'Android' }).deviceToken;
  const macToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac 桌面', platform: 'macOS' }).deviceToken;
  const harmonyToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Pura X', platform: 'harmony' }).deviceToken;

  const designConfirm = createDesignConfirmService({
    root: env.home,
    readDesign: () => ({
      planId: 'export-plan',
      digest: 'digest-export-v1',
      title: '账单导出设计稿',
      surfaceCount: 1,
      summary: '账单导出设计稿 · 1 个设计面',
      previewPath: 'docs/2026-12-21-export-design.html',
    }),
  });

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    deviceAuth,
    designConfirm,
    hubSnapshot: false,
  }, manager);
  const url = await listen(server);
  t.after(async () => {
    await closeServer(server);
    manager.dispose();
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  const notifications = [];
  const notifier = new CardNotifier({
    config: { root: env.home, rulesFile: env.rulesFile, projectRoots: [env.root], hubSnapshot: false },
    routing: server.cardRouting,
    fetchState: async () => hubState,
    fetchSessions: () => server.listSessions(),
    notify: item => notifications.push(item),
    now: () => AT.getTime(),
  });

  // 启动普通会话：首轮不合格卡应被退回重写且不进主人转录
  const normalStarted = await manager.start({ kind: 'normal', project: env.project, prompt: '帮我做账单导出' });
  await waitFor(() => manager.list().find(s => s.id === normalStarted.id)?.status === 'idle');

  // 触发 GET /api/scheduling-sessions 使普通会话决策对账与退回重写运行
  let sessionsRes = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  let normalView = sessionsRes.find(s => s.id === normalStarted.id);
  assert.equal(normalView.decisions.length, 0);
  assert.equal(normalView.decisionRejects.length, 1);
  await waitFor(() => acpPrompts(fakes[0]).some(text => text.startsWith('【决策卡退回重写】')));

  // 模拟普通会话收到退回后在下一轮给出 3 张合格卡
  fakes[0] = Object.assign(fakes[0], {});
  // 直接在下一轮用户消息前由 agent 回复合格卡（通过向普通会话发一句补充）
  // 这里先替换 fake[0] 的后续 updates：向 stdin 再发一轮补充前更新 fake 行为更简单——直接再发一条用户跟进或检查已完成退回轮的回复
  // 注意退回轮本身已发了一次 session/prompt，给普通会话补挂一个待确认权限请求以验证权限卡不受影响
  const rawNormalRecord = manager.sessions.get(normalStarted.id);
  rawNormalRecord.messages.push({ role: 'agent', text: decisionBlock([SAMPLE_DECISION, secondDecision, thirdDecision]), at: AT.toISOString() });
  rawNormalRecord.pendingPermissions = new Map([['perm-1', {
    id: 'perm-1',
    toolKind: 'execute',
    title: '执行导出脚本',
    command: 'node export.mjs',
    paths: [],
    reason: '需要您确认执行',
    allowAlwaysOptionId: null,
    at: AT.toISOString(),
    resolve: () => {},
  }]]);

  // 启动设计会话并在项目 docs/design 放一份设计稿（验证设计稿确认不受影响）
  mkdirSync(path.join(env.project, 'docs'), { recursive: true });
  writeFileSync(path.join(env.project, 'docs', '2026-12-21-export-design.html'), '<!doctype html><title>设计稿</title><p>账单导出设计预览</p>');
  const designStarted = await manager.start({ kind: 'design', project: env.project, prompt: '设计账单导出' });
  await waitFor(() => manager.list().find(s => s.id === designStarted.id)?.status === 'idle');

  sessionsRes = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  normalView = sessionsRes.find(s => s.id === normalStarted.id);
  const designView = sessionsRes.find(s => s.id === designStarted.id);

  assert.equal(normalView.decisions.length, 3, '普通会话内出现 3 张合格选项卡');
  assert.equal(normalView.pendingPermissions.length, 1, '普通会话原有权限确认卡保留');
  assert.ok(!normalView.messages.some(m => m.text.startsWith('【决策卡退回重写】')), '退回重写系统轮不污染主人转录');
  assert.equal(designView.decisions.length, 1, '设计会话内出现选项卡');
  assert.ok(designView.designConfirm, '设计会话原有设计稿确认状态保留');

  // 待我处理列表与通知轮询中均不得出现普通/设计会话的选项卡
  const stateJson = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(stateJson.cards, [], '普通与设计会话选项卡不进待我处理');

  await notifier.poll(); // seed
  await notifier.poll();
  assert.equal(notifications.filter(n => n.kind === 'todo').length, 0, '普通与设计会话选项卡不发待办推送');

  // 跨端作答验证：1) Mac 客户端点选普通会话卡 1；2) 鸿蒙客户端在普通会话卡 2 提交「其他想法」；3) 普通会话内口头回答卡 3；4) Android App 点选设计会话卡
  const deviceHeaders = token => ({
    'content-type': 'application/json',
    'x-console-request': '1',
    'x-forwarded-proto': 'https',
    origin: new URL(url).origin,
    'x-device-token': token,
  });
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

  const macPick = await fetch(`${url}/api/mobile/sessions/${normalStarted.id}/decisions/export-scope`, {
    method: 'POST',
    headers: deviceHeaders(macToken),
    body: JSON.stringify({ option: '仅汇总金额与日期' }),
  });
  assert.equal(macPick.status, 200);
  const macPickJson = await macPick.json();
  assert.equal(macPickJson.decisions.find(d => d.id === 'export-scope').chosen.source, 'mac');

  const harmonyOther = await fetch(`${url}/api/mobile/sessions/${normalStarted.id}/decisions/archive-policy`, {
    method: 'POST',
    headers: deviceHeaders(harmonyToken),
    body: JSON.stringify({ option: '按季度打包归档到冷存储', other: true }),
  });
  assert.equal(harmonyOther.status, 200);
  const harmonyJson = await harmonyOther.json();
  const archiveChosen = harmonyJson.decisions.find(d => d.id === 'archive-policy').chosen;
  assert.equal(archiveChosen.source, 'harmony');
  assert.equal(archiveChosen.option, '按季度打包归档到冷存储');

  const wordSend = await fetch(`${url}/api/scheduling-sessions/${normalStarted.id}/messages`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ text: '就只提醒本人吧' }),
  });
  assert.equal(wordSend.status, 200);
  const afterWord = (await (await fetch(`${url}/api/scheduling-sessions`)).json()).find(s => s.id === normalStarted.id);
  assert.equal(afterWord.decisions.find(d => d.id === 'notify-target').chosen.source, 'word');

  const appPick = await fetch(`${url}/api/mobile/sessions/${designStarted.id}/decisions/export-scope`, {
    method: 'POST',
    headers: deviceHeaders(androidToken),
    body: JSON.stringify({ option: '含脱敏客户编号与明细' }),
  });
  assert.equal(appPick.status, 200);
  const appJson = await appPick.json();
  assert.equal(appJson.decisions.find(d => d.id === 'export-scope').chosen.source, 'app');
});

test('会话内与中台同源选项卡去重与双向答复同步，孤儿卡不丢待办', async t => {
  const env = createTestEnv();
  const hubAnswers = [];
  const hubCards = [
    // 与活跃设计会话内 SAMPLE_DECISION 同问题的重复中台卡
    {
      id: 501,
      kind: 'ask',
      state: 'open',
      thread: 'thread:设计会话执行:design:__DESIGN_ID__',
      rule: '设计会话执行',
      title: '账单导出默认包含哪些字段？',
      text: '不决定的话本月财务核对表先不生成。',
      options: ['仅汇总金额与日期', '含脱敏客户编号与明细'],
      recommend: 0,
      project: env.project,
    },
    // 仅由中台发出的活跃普通会话选项卡：应投射到普通会话内并从待我处理隐藏
    {
      id: 502,
      kind: 'ask',
      state: 'open',
      lane: 'normal:__NORMAL_ID__',
      title: '是否同时生成 PDF 签章版？',
      text: '影响签章归档流程。',
      options: [
        '暂不生成 PDF（收益：零额外耗时；代价：需手工盖章）',
        '同步生成 PDF（收益：直接归档；代价：单次多 3 秒）',
      ],
      recommend: 0,
      project: env.project,
    },
    // 孤儿设计会话卡（对应会话不存在）：必须保留在待我处理，绝不丢待办
    {
      id: 503,
      kind: 'ask',
      state: 'open',
      thread: 'thread:设计会话执行:design:orphan-session-999',
      rule: '设计会话执行',
      title: '孤儿设计会话遗留确认？',
      text: '原会话已关闭，待办不能丢。',
      options: ['继续保留', '延后处理'],
      recommend: 0,
      project: env.project,
    },
  ];

  const hub = await fakeHub((req, res, rawBody) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: hubCards, lines: [], spending: {} });
    const ansMatch = /^\/v1\/cards\/(\d+)\/(answer|resolve)$/.exec(req.url);
    if (ansMatch && req.method === 'POST') {
      const cid = Number(ansMatch[1]);
      const action = ansMatch[2];
      const payload = rawBody ? JSON.parse(rawBody) : {};
      hubAnswers.push({ cid, action, payload });
      const target = hubCards.find(c => c.id === cid);
      if (target) {
        target.state = action === 'answer' ? 'decided' : 'closed';
        if (payload.choice !== undefined) target.choice = payload.choice;
        if (payload.text !== undefined) target.answer = payload.text;
      }
      return json(res, { ok: true, id: cid, state: target?.state || 'decided' });
    }
    return json(res, { ok: true });
  });

  let idx = 0;
  const fakes = [
    fakeAcp({ updates: [acpReply(decisionBlock([SAMPLE_DECISION]))] }),
    fakeAcp({ updates: [acpReply('普通会话准备就绪。')] }),
  ];
  const manager = new SchedulingSessionManager({
    cwd: env.project,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakes[idx++].child,
    writableDir: env.scripts,
    archiveRoot: env.home,
    userCodexHome: env.userCodex,
    hubScheduling: false,
    now,
    settleMs: 5,
  });

  const designSess = await manager.start({ kind: 'design', project: env.project, prompt: '设计导出' });
  const normalSess = await manager.start({ kind: 'normal', project: env.project, prompt: '处理 PDF' });
  await waitFor(() => manager.list().every(s => s.status === 'idle'));

  hubCards[0].thread = `thread:设计会话执行:design:${designSess.id}`;
  hubCards[0].lane = `design:${designSess.id}`;
  hubCards[1].lane = `normal:${normalSess.id}`;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    hubSnapshot: false,
  }, manager);
  const url = await listen(server);
  t.after(async () => {
    await closeServer(server);
    manager.dispose();
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  const stateBefore = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(stateBefore.cards.map(c => c.id), [503], '活跃普通/设计会话选项卡从待我处理隐藏，孤儿卡 #503 保留不丢');

  const sessionsView = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  const dView = sessionsView.find(s => s.id === designSess.id);
  const nView = sessionsView.find(s => s.id === normalSess.id);
  assert.equal(dView.decisions.length, 1, '设计会话内与中台同问题卡合并去重后仅 1 张');
  assert.equal(nView.decisions.length, 1, '中台活跃普通会话选项卡投射进普通会话内展示');

  // 在设计会话内点选后，自动同步结案中台重复卡 #501
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  const pickRes = await fetch(`${url}/api/scheduling-sessions/${designSess.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '仅汇总金额与日期' }),
  });
  assert.equal(pickRes.status, 200);
  await waitFor(() => hubAnswers.some(item => item.cid === 501));
  assert.equal(hubCards[0].state, 'decided');

  // 在普通会话内点选投射卡后，自动同步结案中台卡 #502
  const projDecisionId = nView.decisions[0].id;
  const pickNormalRes = await fetch(`${url}/api/scheduling-sessions/${normalSess.id}/decisions/${encodeURIComponent(projDecisionId)}`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: nView.decisions[0].options[1].label }),
  });
  assert.equal(pickNormalRes.status, 200);
  await waitFor(() => hubAnswers.some(item => item.cid === 502));
  assert.equal(hubCards[1].state, 'decided');
});

test('实施决策进入待我处理：重复实施卡去重，回答、退回调度与结案同步收口并唤醒调度会话', async t => {
  const env = createTestEnv();
  const hubEvents = [];
  const hubCardOps = [];
  const hubCards = [
    // 同项目同 lane 下的两张重复实施决策卡（601 与 602）：待我处理与通知只展示/推送 1 张
    {
      id: 601,
      kind: 'ask',
      state: 'open',
      lane: 'scheduling:sched-main',
      rule: '调度会话执行',
      project: env.project,
      title: '灰度流量是否从 10% 提升到 50%？',
      text: '前置健康检查通过，请确认放量节奏。',
      options: ['立即提升到 50%', '维持 10% 再观察一天'],
      recommend: 0,
    },
    {
      id: 602,
      kind: 'ask',
      state: 'open',
      lane: 'scheduling:sched-main',
      rule: '调度会话执行',
      project: env.project,
      title: '灰度流量是否从 10% 提升到 50%?',
      text: '前置健康检查通过，请确认放量节奏。',
      options: ['立即提升到 50%', '维持 10% 再观察一天'],
      recommend: 0,
    },
    // 另一张可退回调度的实施决策卡（603 + 重复卡 604）
    {
      id: 603,
      kind: 'ask',
      state: 'open',
      lane: 'scheduling:sched-main',
      rule: '调度会话执行',
      project: env.project,
      title: '对账批处理并发度取舍？',
      text: '影响夜间窗口耗时。',
      options: ['4 并发', '8 并发'],
      recommend: 0,
    },
    {
      id: 604,
      kind: 'ask',
      state: 'open',
      lane: 'scheduling:sched-main',
      rule: '调度会话执行',
      project: env.project,
      title: '对账批处理并发度取舍？',
      text: '影响夜间窗口耗时。',
      options: ['4 并发', '8 并发'],
      recommend: 0,
    },
    // 第三张待结案实施决策卡（605 + 重复卡 606）
    {
      id: 605,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '历史迁移回执是否人工归档？',
      text: '已核对线上数据无差异。',
      options: ['立即归档', '保留一周'],
      recommend: 0,
    },
    {
      id: 606,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '历史迁移回执是否人工归档？',
      text: '已核对线上数据无差异。',
      options: ['立即归档', '保留一周'],
      recommend: 0,
    },
  ];

  const hub = await fakeHub((req, res, rawBody) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: hubCards, lines: [], spending: {} });
    if (req.url === '/v1/events' && req.method === 'POST') {
      const ev = rawBody ? JSON.parse(rawBody) : {};
      hubEvents.push(ev);
      return json(res, { event: hubEvents.length, duplicate: false, routed: ['调度会话执行'], paused: [] });
    }
    const opMatch = /^\/v1\/cards\/(\d+)\/(answer|resolve)$/.exec(req.url);
    if (opMatch && req.method === 'POST') {
      const cid = Number(opMatch[1]);
      const action = opMatch[2];
      const payload = rawBody ? JSON.parse(rawBody) : {};
      hubCardOps.push({ cid, action, payload });
      const card = hubCards.find(c => c.id === cid);
      if (card) {
        card.state = action === 'answer' ? 'decided' : 'closed';
        if (payload.choice !== undefined) card.choice = payload.choice;
        if (payload.text !== undefined) card.answer = payload.text;
      }
      return json(res, { ok: true, id: cid, state: card?.state || 'closed' });
    }
    return json(res, { ok: true });
  });

  const woken = [];
  const sessions = {
    async list() {
      return [{
        id: 'sched-main',
        kind: 'scheduling',
        status: 'idle',
        project: env.project,
        hubSubject: 'scheduling:sched-main',
        // 即使调度会话消息里输出了 decisions[] 块，也不得留在 session.decisions，而应进入待我处理
        messages: [{ role: 'agent', text: decisionBlock([SAMPLE_DECISION]), at: AT.toISOString() }],
        decisions: [],
        decisionRejects: [],
      }];
    },
    async listArchived() { return { sessions: [] }; },
    async send(id, text) { woken.push({ kind: 'send', id, text }); return { id }; },
    async notifyCardAnswered({ card, answerText }) {
      woken.push({ kind: 'wake', cardId: card.id, answerText });
      return true;
    },
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    hubSnapshot: false,
  }, sessions);
  const url = await listen(server);
  t.after(async () => {
    await closeServer(server);
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  // 1) 调度会话的 session.decisions 必须为空（实施决策不在会话内自留）
  const listedSessions = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  assert.deepEqual(listedSessions[0].decisions, []);

  // 2) 待我处理中：601/602 只留 1 张，603/604 只留 1 张，605/606 只留 1 张，外加调度会话输出的 SAMPLE_DECISION 转入待我处理 = 共 4 张
  const state1 = await (await fetch(`${url}/api/state`)).json();
  const openTitles = state1.cards.filter(c => c.state === 'open').map(c => c.title);
  assert.equal(openTitles.filter(title => title.startsWith('灰度流量是否从 10% 提升到 50%')).length, 1);
  assert.equal(openTitles.filter(title => title === '对账批处理并发度取舍？').length, 1);
  assert.equal(openTitles.filter(title => title === '历史迁移回执是否人工归档？').length, 1);
  assert.equal(openTitles.filter(title => title === SAMPLE_DECISION.question).length, 1);

  // 通知器同样去重：不重复发双份 todo 推送
  const pushed = [];
  const notifier = new CardNotifier({
    config: { root: env.home, rulesFile: env.rulesFile, projectRoots: [env.root], hubSnapshot: false, sessionDecisions: server.sessionDecisions },
    routing: server.cardRouting,
    fetchState: async () => ({ runs: [], cards: hubCards }),
    fetchSessions: () => server.listSessions(),
    notify: d => pushed.push(d),
    now: () => AT.getTime(),
  });
  notifier.seeded = true;
  await notifier.poll();
  const todoPushes = pushed.filter(d => d.kind === 'todo');
  assert.equal(todoPushes.length, 4, '重复实施卡只推 1 条待办通知，调度会话实施决策同样进入待办通知');

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

  // 3) 回答 601 -> 同步结案重复卡 602 并唤醒调度会话
  const ansRes = await fetch(`${url}/api/cards/601/answer`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ choice: 0 }),
  });
  assert.equal(ansRes.status, 200);
  assert.equal(hubCards.find(c => c.id === 601).state, 'decided');
  assert.notEqual(hubCards.find(c => c.id === 602).state, 'open', '重复卡 602 必须同步收口，不得残留为 open');
  assert.ok(woken.some(item => item.kind === 'wake' && item.cardId === 601));

  // 4) 退回调度处理 603 -> 投递退回事件并同步收口 603 与重复卡 604
  const delRes = await fetch(`${url}/api/cards/603/delegate`, {
    method: 'POST',
    headers: webHeaders,
    body: '{}',
  });
  assert.equal(delRes.status, 200);
  assert.equal(hubCards.find(c => c.id === 603).state, 'closed');
  assert.notEqual(hubCards.find(c => c.id === 604).state, 'open', '退回调度后重复卡 604 同步结案');
  assert.ok(hubEvents.length >= 1, '已向中台投递退回调度事件');

  // 5) 结案 605 -> 同步结案重复卡 606
  const res605 = await fetch(`${url}/api/cards/605/resolve`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ reason: '线上已人工核验完成' }),
  });
  assert.equal(res605.status, 200);
  assert.equal(hubCards.find(c => c.id === 605).state, 'closed');
  assert.equal(hubCards.find(c => c.id === 606).state, 'closed');

  // 6) 回答由调度会话 decisions[] 转入待我处理的合成实施决策卡 -> 写回调度会话并从 open 待办收口
  const synthCard = state1.cards.find(c => c.title === SAMPLE_DECISION.question);
  assert.ok(synthCard, '调度会话实施决策卡出现在待我处理');
  const synthAns = await fetch(`${url}/api/cards/${synthCard.id}/answer`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ text: '补充加上币种列再导出' }),
  });
  assert.equal(synthAns.status, 200);
  assert.ok(woken.some(item => item.kind === 'send' && item.text.includes('补充加上币种列再导出')));

  const stateAfter = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(stateAfter.cards.filter(c => c.state === 'open'), [], '所有实施待办及重复卡均已干净收口');
});

test('移动端 /api/mobile/cards 回答同步重复卡，且普通会话关闭后未决中台卡回落待办、续跑继承已选定状态', async t => {
  const env = createTestEnv();
  const hubCards = [
    {
      id: 701,
      kind: 'ask',
      state: 'open',
      lane: 'normal:__NORM_ID__',
      project: env.project,
      title: '会话关闭前未答的中台卡怎么兜底？',
      text: '验证会话关闭后不丢待办。',
      options: ['回落待我处理', '稍后重问'],
      recommend: 0,
    },
    {
      id: 702,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '移动端答复是否同步重复实施卡？',
      text: '同源重复实施卡。',
      options: ['同步收口', '各自保留'],
      recommend: 0,
    },
    {
      id: 703,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '移动端答复是否同步重复实施卡？',
      text: '同源重复实施卡。',
      options: ['同步收口', '各自保留'],
      recommend: 0,
    },
  ];

  const hub = await fakeHub((req, res, rawBody) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: hubCards, lines: [], spending: {} });
    const ansMatch = /^\/v1\/cards\/(\d+)\/(answer|resolve)$/.exec(req.url);
    if (ansMatch && req.method === 'POST') {
      const cid = Number(ansMatch[1]);
      const action = ansMatch[2];
      const payload = rawBody ? JSON.parse(rawBody) : {};
      const target = hubCards.find(c => c.id === cid);
      if (target) {
        target.state = action === 'answer' ? 'decided' : 'closed';
        if (payload.choice !== undefined) target.choice = payload.choice;
        if (payload.text !== undefined) target.answer = payload.text;
      }
      return json(res, { ok: true, id: cid, state: target?.state || 'decided' });
    }
    return json(res, { ok: true });
  });

  let idx = 0;
  const fakes = [
    fakeAcp({ updates: [acpReply(decisionBlock([SAMPLE_DECISION]))] }),
    fakeAcp({ updates: [acpReply('续跑普通会话。')] }),
  ];
  const manager = new SchedulingSessionManager({
    cwd: env.project,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakes[idx++].child,
    writableDir: env.scripts,
    archiveRoot: env.home,
    userCodexHome: env.userCodex,
    hubScheduling: false,
    now,
    settleMs: 5,
  });

  const deviceAuth = createDeviceStore({ file: path.join(env.home, 'device-auth.json') });
  const appToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '手机', platform: 'Android' }).deviceToken;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    deviceAuth,
    hubSnapshot: false,
  }, manager);
  const url = await listen(server);
  t.after(async () => {
    await closeServer(server);
    manager.dispose();
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  const norm1 = await manager.start({ kind: 'normal', project: env.project, prompt: '处理普通会话' });
  await waitFor(() => manager.list().find(s => s.id === norm1.id)?.status === 'idle');
  hubCards[0].lane = `normal:${norm1.id}`;

  // 活跃期间 #701 隐藏于待我处理，702/703 去重只留 702
  const stateActive = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(stateActive.cards.filter(c => c.state === 'open').map(c => c.id), [702]);

  // 选定普通会话内 SAMPLE_DECISION，随后关闭普通会话（#701 仍未答）
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  const pickRes = await fetch(`${url}/api/scheduling-sessions/${norm1.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '仅汇总金额与日期' }),
  });
  assert.equal(pickRes.status, 200);
  await waitFor(() => manager.list().find(s => s.id === norm1.id)?.status === 'idle');
  await manager.close(norm1.id);

  // 普通会话关闭后，未答中台卡 #701 自动回落到待我处理，绝不丢待办
  const stateClosed = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(stateClosed.cards.filter(c => c.state === 'open').map(c => c.id), [701, 702]);

  // 续跑该普通会话：之前在会话内已选定的 SAMPLE_DECISION 记录完整继承
  const norm2 = await manager.continueSession(norm1.id);
  await waitFor(() => manager.list().find(s => s.id === norm2.id)?.status === 'idle');
  const sessionsAfterContinue = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  const norm2View = sessionsAfterContinue.find(s => s.id === norm2.id);
  const inherited = norm2View.decisions.find(d => d.id === 'export-scope');
  assert.ok(inherited, '续跑普通会话继承原决策卡状态');
  assert.equal(inherited.status, 'chosen');
  assert.equal(inherited.chosen.option, '仅汇总金额与日期');

  // 移动端回答 #702（choice: 1）-> 重复卡 #703 同步携带相同选项收口
  const mobileAns = await fetch(`${url}/api/mobile/cards/702/answer`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-forwarded-proto': 'https',
      origin: new URL(url).origin,
      'x-device-token': appToken,
    },
    body: JSON.stringify({ choice: 1 }),
  });
  assert.equal(mobileAns.status, 200);
  assert.equal(hubCards.find(c => c.id === 702).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 703).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 703).choice, 1);
});

test('回归：普通消息不触发额外 list、普通会话点卡错误码 400/404/409、authorize 同步与关会话后实施卡答复不丢', async t => {
  const env = createTestEnv();
  const hubEvents = [];
  const hubCards = [
    {
      id: 801,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '是否批准线上导出任务执行？',
      text: '相同授权待办去重验证。',
      options: ['允许', '拒绝'],
      recommend: 0,
    },
    {
      id: 802,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '是否批准线上导出任务执行？',
      text: '相同授权待办去重验证。',
      options: ['允许', '拒绝'],
      recommend: 0,
    },
  ];
  const hub = await fakeHub((req, res, rawBody) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: hubCards, lines: [], spending: {} });
    if (req.url === '/v1/events' && req.method === 'POST') {
      const ev = rawBody ? JSON.parse(rawBody) : {};
      hubEvents.push(ev);
      return json(res, { event: hubEvents.length, duplicate: false, routed: ['调度会话执行'], paused: [] });
    }
    const ansMatch = /^\/v1\/cards\/(\d+)\/(answer|resolve)$/.exec(req.url);
    if (ansMatch && req.method === 'POST') {
      const cid = Number(ansMatch[1]);
      const action = ansMatch[2];
      const payload = rawBody ? JSON.parse(rawBody) : {};
      const target = hubCards.find(c => c.id === cid);
      if (target) {
        target.state = action === 'answer' ? 'decided' : 'closed';
        if (payload.choice !== undefined) target.choice = payload.choice;
        if (payload.text !== undefined) target.answer = payload.text;
      }
      return json(res, { ok: true, id: cid, state: target?.state || 'decided' });
    }
    return json(res, { ok: true });
  });

  // 1) 替身会话管理器发送普通消息不得产生额外 list() 调用
  const stubCalls = [];
  const stubManager = {
    async listArchived() { stubCalls.push('listArchived'); return []; },
    async list() {
      stubCalls.push('list');
      return [{
        id: 'sched-closed',
        kind: 'scheduling',
        status: 'idle',
        project: env.project,
        hubSubject: 'scheduling:sched-closed',
        messages: [{ role: 'agent', text: decisionBlock([SAMPLE_DECISION]), at: AT.toISOString() }],
      }];
    },
    async start({ prompt, project } = {}) {
      stubCalls.push('start');
      return { id: 'two', project, prompt, status: 'running', statusText: '运行中' };
    },
    async send(id, text) {
      stubCalls.push('send');
      if (id === 'sched-closed') throw new Error('会话已关闭');
      return { id, status: 'running', messages: [{ role: 'user', text, at: AT.toISOString() }], busy: true };
    },
  };
  const deviceAuth = createDeviceStore({ file: path.join(env.home, 'device-auth.json') });
  const appToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '手机', platform: 'Android' }).deviceToken;

  const stubServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    deviceAuth,
    hubSnapshot: false,
  }, stubManager);
  const stubUrl = await listen(stubServer);

  const fake = fakeAcp({ updates: [acpReply(decisionBlock([SAMPLE_DECISION]))] });
  const realHome = mkdtempSync(path.join(env.root, 'real-home-'));
  const realRules = path.join(realHome, 'rules.json');
  writeFileSync(realRules, JSON.stringify({ rules: [{ name: 'demo', cwd: env.project }], agents: {}, sources: {} }));
  const realManager = new SchedulingSessionManager({
    cwd: env.project,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fake.child,
    writableDir: env.scripts,
    archiveRoot: realHome,
    userCodexHome: env.userCodex,
    hubScheduling: false,
    now,
    settleMs: 5,
  });
  const realServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: realHome,
    rulesFile: realRules,
    projectRoots: [env.root],
    hubSnapshot: false,
  }, realManager);
  const realUrl = await listen(realServer);

  t.after(async () => {
    await closeServer(stubServer);
    await closeServer(realServer);
    realManager.dispose();
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  await fetch(`${stubUrl}/api/scheduling-sessions`);
  await fetch(`${stubUrl}/api/scheduling-sessions`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ prompt: '检查调度', project: env.project }),
  });
  const msgRes = await fetch(`${stubUrl}/api/scheduling-sessions/two/messages`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ text: '重点看卡片' }),
  });
  assert.equal(msgRes.status, 200);
  assert.deepEqual(stubCalls, ['list', 'start', 'send']);

  // 2) 移动端 authorize { approved: false } 同步 choice=1 到同源重复卡 802；关会话后回答实施待办回退 postEvent 不丢答复
  const stateStub = await (await fetch(`${stubUrl}/api/state`)).json();
  const synthTodo = stateStub.cards.find(c => c.title === SAMPLE_DECISION.question);
  assert.ok(synthTodo);
  const authRes = await fetch(`${stubUrl}/api/mobile/cards/801/authorize`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-forwarded-proto': 'https',
      origin: new URL(stubUrl).origin,
      'x-device-token': appToken,
    },
    body: JSON.stringify({ approved: false }),
  });
  assert.equal(authRes.status, 200);
  assert.equal(hubCards.find(c => c.id === 802).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 802).choice, 1);

  const synthAns = await fetch(`${stubUrl}/api/cards/${synthTodo.id}/answer`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ choice: 0 }),
  });
  assert.equal(synthAns.status, 200);
  const synthAnsBody = await synthAns.json();
  assert.equal(synthAnsBody.answer, '仅汇总金额与日期');
  assert.equal(synthAnsBody.schedulingWake, 'sent');
  assert.ok(hubEvents.some(ev => ev.type === 'scheduling.message' && String(ev.detail || '').includes('仅汇总金额与日期')));

  // 3) 普通会话点选错误码：404 / 400 / 409（不得抛 500）
  const norm = await realManager.start({ kind: 'normal', project: env.project, prompt: '导出配置' });
  await waitFor(() => realManager.list().find(s => s.id === norm.id)?.status === 'idle');
  await fetch(`${realUrl}/api/scheduling-sessions`);

  const miss404 = await fetch(`${realUrl}/api/scheduling-sessions/${norm.id}/decisions/missing-id`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '仅汇总金额与日期' }),
  });
  assert.equal(miss404.status, 404);

  const badOpt400 = await fetch(`${realUrl}/api/scheduling-sessions/${norm.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '不存在的选项' }),
  });
  assert.equal(badOpt400.status, 400);

  const emptyOther400 = await fetch(`${realUrl}/api/scheduling-sessions/${norm.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '   ', other: true }),
  });
  assert.equal(emptyOther400.status, 400);

  const ok200 = await fetch(`${realUrl}/api/scheduling-sessions/${norm.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '仅汇总金额与日期' }),
  });
  assert.equal(ok200.status, 200);

  const dup409 = await fetch(`${realUrl}/api/scheduling-sessions/${norm.id}/decisions/export-scope`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '含脱敏客户编号与明细' }),
  });
  assert.equal(dup409.status, 409);
});

test('审阅 P1 回归：不同 key 或不同正文的同标题同选项决策卡/权限卡不合并、不隐藏、不连带回答', async t => {
  const baseCard = {
    project: '/work/demo',
    rule: '调度会话执行',
    title: '要不要继续推进',
    text: '待人工确认。',
    options: ['继续', '停止'],
  };

  // 1) 纯函数去重键边界：仅在 key 相同（或均无 key）且正文规范化后相同时合并
  const kPr10 = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'pr-10-ci' });
  const kDbDrop = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'db-migrate-drop' });
  const kNoKey = cardRouter.buildDecisionCardDedupKey({ ...baseCard });
  const kEmptyKey = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: '   ' });
  assert.ok(kPr10 && kDbDrop && kNoKey);
  assert.notEqual(kPr10, kDbDrop, '不同 key 不得生成相同去重键');
  assert.notEqual(kPr10, kNoKey, '有 key 与无 key 不得生成相同去重键');
  assert.equal(kNoKey, kEmptyKey, '均无有效 key 且正文一致时生成相同去重键');

  const kTextA = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'pr-10-ci', text: 'PR #10 CI 构建失败' });
  const kTextB = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'pr-10-ci', text: '生产库迁移将删除旧表' });
  const kNoKeyTextA = cardRouter.buildDecisionCardDedupKey({ ...baseCard, text: '授权读取构建日志' });
  const kNoKeyTextB = cardRouter.buildDecisionCardDedupKey({ ...baseCard, text: '授权删除生产备份表' });
  assert.notEqual(kTextA, kTextB, '同 key 不同正文不得合并');
  assert.notEqual(kNoKeyTextA, kNoKeyTextB, '均无 key 但不同正文不得合并');

  const kNorm1 = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'pr-10-ci', text: '待人工确认。' });
  const kNorm2 = cardRouter.buildDecisionCardDedupKey({ ...baseCard, key: 'pr-10-ci', text: '  待人工确认 \n ' });
  assert.equal(kNorm1, kNorm2, '同 key 且正文规范化后一致时应合并');

  // 2) 端到端：列表展示、通知推送、网页 answer、移动端 answer/authorize 与会话内投射均不误合并/连带回答
  const env = createTestEnv();
  const hubCards = [
    {
      id: 901,
      kind: 'ask',
      state: 'open',
      key: 'pr-10-ci',
      rule: '调度会话执行',
      project: env.project,
      title: '要不要继续推进',
      text: '待人工确认。',
      options: ['继续', '停止'],
      recommend: 0,
    },
    {
      id: 902,
      kind: 'ask',
      state: 'open',
      key: 'db-migrate-drop',
      rule: '调度会话执行',
      project: env.project,
      title: '要不要继续推进',
      text: '待人工确认。',
      options: ['继续', '停止'],
      recommend: 0,
    },
    {
      id: 903,
      kind: 'ask',
      state: 'open',
      key: 'deploy-check',
      rule: '调度会话执行',
      project: env.project,
      title: '要不要继续推进',
      text: '待人工确认。',
      options: ['继续', '停止'],
      recommend: 0,
    },
    {
      id: 904,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '要不要继续推进',
      text: '待人工确认。',
      options: ['继续', '停止'],
      recommend: 0,
    },
    {
      id: 905,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '是否允许执行操作？',
      text: '授权读取构建日志',
      options: ['允许', '拒绝'],
      recommend: 0,
    },
    {
      id: 906,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      project: env.project,
      title: '是否允许执行操作？',
      text: '授权删除生产备份表',
      options: ['允许', '拒绝'],
      recommend: 0,
    },
    {
      id: 907,
      kind: 'ask',
      state: 'open',
      key: 'same-gate',
      rule: '调度会话执行',
      project: env.project,
      title: '是否放行灰度批次？',
      text: '批次 A 健康检查已绿。',
      options: ['放行', '暂停'],
      recommend: 0,
    },
    {
      id: 908,
      kind: 'ask',
      state: 'open',
      key: 'same-gate',
      rule: '调度会话执行',
      project: env.project,
      title: '是否放行灰度批次?',
      text: '  批次 A 健康检查已绿  ',
      options: ['放行', '暂停'],
      recommend: 0,
    },
    {
      id: 909,
      kind: 'ask',
      state: 'open',
      key: 'pr-10-ci',
      lane: 'normal:__NORM_ID__',
      project: env.project,
      title: '要不要继续推进',
      text: 'PR #10 构建修复',
      options: ['继续', '停止'],
      recommend: 0,
    },
    {
      id: 910,
      kind: 'ask',
      state: 'open',
      key: 'db-migrate-drop',
      lane: 'normal:__NORM_ID__',
      project: env.project,
      title: '要不要继续推进',
      text: '删表迁移确认',
      options: ['继续', '停止'],
      recommend: 0,
    },
  ];

  const hub = await fakeHub((req, res, rawBody) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: hubCards, lines: [], spending: {} });
    const ansMatch = /^\/v1\/cards\/(\d+)\/(answer|resolve)$/.exec(req.url);
    if (ansMatch && req.method === 'POST') {
      const cid = Number(ansMatch[1]);
      const action = ansMatch[2];
      const payload = rawBody ? JSON.parse(rawBody) : {};
      const target = hubCards.find(c => c.id === cid);
      if (target) {
        target.state = action === 'answer' ? 'decided' : 'closed';
        if (payload.choice !== undefined) target.choice = payload.choice;
        if (payload.text !== undefined) target.answer = payload.text;
      }
      return json(res, { ok: true, id: cid, state: target?.state || 'decided' });
    }
    return json(res, { ok: true });
  });

  const fake = fakeAcp({ updates: [acpReply('普通会话已就绪。')] });
  const manager = new SchedulingSessionManager({
    cwd: env.project,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fake.child,
    writableDir: env.scripts,
    archiveRoot: env.home,
    userCodexHome: env.userCodex,
    hubScheduling: false,
    now,
    settleMs: 5,
  });

  const deviceAuth = createDeviceStore({ file: path.join(env.home, 'device-auth.json') });
  const appToken = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: '手机', platform: 'Android' }).deviceToken;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret',
    sourceKey: 'source-secret',
    host: '127.0.0.1',
    root: env.home,
    rulesFile: env.rulesFile,
    projectRoots: [env.root],
    deviceAuth,
    hubSnapshot: false,
  }, manager);
  const url = await listen(server);
  t.after(async () => {
    await closeServer(server);
    manager.dispose();
    await closeServer(hub.server);
    rmSync(env.root, { recursive: true, force: true });
  });

  const norm = await manager.start({ kind: 'normal', project: env.project, prompt: '并行检查两项待确认' });
  await waitFor(() => manager.list().find(s => s.id === norm.id)?.status === 'idle');
  hubCards.find(c => c.id === 909).lane = `normal:${norm.id}`;
  hubCards.find(c => c.id === 910).lane = `normal:${norm.id}`;

  const stateBefore = await (await fetch(`${url}/api/state`)).json();
  assert.deepEqual(
    stateBefore.cards.filter(c => c.state === 'open').map(c => c.id),
    [901, 902, 903, 904, 905, 906, 907],
    '不同 key 或不同正文均不隐藏，仅同 key 同规范化正文的 908 被合并隐藏',
  );

  const sessionsView = await (await fetch(`${url}/api/scheduling-sessions`)).json();
  const normView = sessionsView.find(s => s.id === norm.id);
  assert.equal(normView.decisions.length, 2, '活跃普通会话内不同 key/正文的两张中台卡不误合并');

  const pushed = [];
  const notifier = new CardNotifier({
    config: { root: env.home, rulesFile: env.rulesFile, projectRoots: [env.root], hubSnapshot: false, sessionDecisions: server.sessionDecisions },
    routing: server.cardRouting,
    fetchState: async () => ({ runs: [], cards: hubCards }),
    fetchSessions: () => server.listSessions(),
    notify: d => pushed.push(d),
    now: () => AT.getTime(),
  });
  notifier.seeded = true;
  await notifier.poll();
  assert.deepEqual(
    pushed.filter(d => d.kind === 'todo').map(d => d.click?.cardId),
    [901, 902, 903, 904, 905, 906, 907],
  );

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  const mobileHeaders = {
    'content-type': 'application/json',
    'x-console-request': '1',
    'x-forwarded-proto': 'https',
    origin: new URL(url).origin,
    'x-device-token': appToken,
  };

  // 网页回答 901（key=pr-10-ci）不得连带回答 902（key=db-migrate-drop）、903 或 904
  const webAns901 = await fetch(`${url}/api/cards/901/answer`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ choice: 0 }),
  });
  assert.equal(webAns901.status, 200);
  assert.equal(hubCards.find(c => c.id === 901).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 902).state, 'open');
  assert.equal(hubCards.find(c => c.id === 903).state, 'open');
  assert.equal(hubCards.find(c => c.id === 904).state, 'open');

  // 移动端回答 903（key=deploy-check）不得连带回答无 key 的 904
  const mobAns903 = await fetch(`${url}/api/mobile/cards/903/answer`, {
    method: 'POST',
    headers: mobileHeaders,
    body: JSON.stringify({ choice: 1 }),
  });
  assert.equal(mobAns903.status, 200);
  assert.equal(hubCards.find(c => c.id === 903).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 904).state, 'open');

  // 移动端 authorize 905（读取日志权限）不得连带批准不同正文的 906（删除生产表权限）
  const mobAuth905 = await fetch(`${url}/api/mobile/cards/905/authorize`, {
    method: 'POST',
    headers: mobileHeaders,
    body: JSON.stringify({ approved: true }),
  });
  assert.equal(mobAuth905.status, 200);
  assert.equal(hubCards.find(c => c.id === 905).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 905).choice, 0);
  assert.equal(hubCards.find(c => c.id === 906).state, 'open');
  assert.equal(hubCards.find(c => c.id === 906).choice, undefined);

  // 同 key 且正文规范化后一致的 907/908 仍连带回答收口
  const webAns907 = await fetch(`${url}/api/cards/907/answer`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ choice: 0 }),
  });
  assert.equal(webAns907.status, 200);
  assert.equal(hubCards.find(c => c.id === 907).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 908).state, 'decided');
  assert.equal(hubCards.find(c => c.id === 908).choice, 0);

  // 普通会话内点选 pr-10-ci 只回答 909，不得连带回答 db-migrate-drop 对应的 910
  const pick909 = await fetch(`${url}/api/scheduling-sessions/${norm.id}/decisions/pr-10-ci`, {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ option: '继续' }),
  });
  assert.equal(pick909.status, 200);
  await waitFor(() => hubCards.find(c => c.id === 909).state === 'decided');
  assert.equal(hubCards.find(c => c.id === 910).state, 'open');
});
