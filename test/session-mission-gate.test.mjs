import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import {
  MISSION_GATE_PREFIX,
  MissionValidationError,
  buildMissionPromptBlock,
  evaluateTurnGate,
  hasSessionOpenReviewTracking,
  mergeMission,
} from '../src/session-mission.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const jsonLine = value => `${JSON.stringify(value)}\n`;

function createScriptedProcess({ sentPrompts, getReply, replyDelay = 5, configCalls = [], steerCalls = [] }) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const process = { stdin, stdout, stderr, pid: 4321, kill() { stdout.end(); } };
  let buffer = '';
  const respond = (request, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      if (request.method === 'initialize') {
        respond(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-codex', version: '0' } });
      } else if (request.method === 'session/new') {
        respond(request, { sessionId: 'fake-session' });
      } else if (request.method === 'session/set_mode') {
        respond(request, {});
      } else if (request.method === 'session/set_config_option') {
        configCalls.push(request.params);
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        const text = request.params.prompt.map(block => block.text || '').join('');
        sentPrompts.push(text);
        const reply = String(getReply(text, sentPrompts.length - 1) ?? '');
        setTimeout(() => {
          if (stdout.writableEnded) return;
          if (reply) {
            stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }));
          }
          respond(request, { stopReason: 'end_turn' });
        }, replyDelay);
      } else if (request.method === '_session/steering') {
        steerCalls.push(request.params);
        respond(request, {});
      } else if (request.method === 'session/close' || request.method === 'session/cancel') {
        respond(request, {});
      }
    }
  });
  return { process, sentPrompts };
}

function makeManager(root, getReply) {
  const perSpawnPrompts = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => {
      const item = createScriptedProcess({ sentPrompts: [], getReply });
      perSpawnPrompts.push(item.sentPrompts);
      return item.process;
    } });
  return { manager, perSpawnPrompts };
}

async function waitFor(predicate, timeout = 2500) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

function sampleMission(over = {}) {
  return mergeMission(null, {
    goal: '完成控制台主线功能',
    items: [{ id: 'm1', text: '写好单元测试', done: false }, { id: 'm2', text: '整理交付说明', done: true }],
    authorizedScope: '允许本地修改、提交与推送 PR',
    ownerBoundary: '不部署、不改产品方向',
    ...over,
  });
}

test('主线归纳使用当前 ACP 会话，不另起模型且保留授权边界', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-current-session-'));
  const { manager, perSpawnPrompts } = makeManager(root, text => text.includes('【主线归纳】')
    ? '{"goal":"修复库存导出"}' : '已收到。');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '先修复支付导出' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.send(id, '更正为库存导出');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { authorizedScope: '仅检查', ownerBoundary: '不得发布' });
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.equal(perSpawnPrompts.length, 1);
  assert.equal(manager.list({ id })[0].mission.goal, '修复库存导出');
  assert.equal(manager.list({ id })[0].mission.authorizedScope, '仅检查');
  assert.equal(manager.list({ id })[0].mission.ownerBoundary, '不得发布');
});

test('忙碌会话先完成原任务和排队消息，再用同一会话归纳', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-busy-'));
  const sentPrompts = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => createScriptedProcess({ sentPrompts, replyDelay: 60, getReply: text => text.includes('【主线归纳】') ? '{"goal":"修复库存"}' : '已处理' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const started = await manager.start({ kind: 'normal', project: fixtureProject('mission-busy'), prompt: '原任务' });
  await manager.send(started.id, '排队消息');
  await manager.updateMission(started.id, { autoSummary: true });
  await waitFor(() => manager.list({ id: started.id })[0]?.missionSummary?.status === 'ready');
  assert.equal(sentPrompts.length, 3);
  assert.match(sentPrompts[1], /排队消息/);
  assert.match(sentPrompts[2], /【主线归纳】/);
});

test('归纳前重新核验 ACP 所选模型', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-model-'));
  const configCalls = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => createScriptedProcess({ sentPrompts: [], configCalls, getReply: text => text.includes('【主线归纳】') ? '{"goal":"任务"}' : '已收到' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-model'), prompt: '任务' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  const record = manager.sessions.get(id);
  record.use = 'acp'; record.model = 'selected-model'; record.modelOptionId = 'model';
  const before = configCalls.length;
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.ok(configCalls.slice(before).some(call => call.configId === 'model' && call.value === 'selected-model'));
});

test('模型以 JSON 代码块返回主线时正常接收', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-fenced-json-'));
  const { manager } = makeManager(root, text => text.includes('【主线归纳】') ? '```json\n{"goal":"当前任务"}\n```' : '已收到');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-fenced-json'), prompt: '任务' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.equal(manager.list({ id })[0].mission.goal, '当前任务');
});

test('归纳中立即引导将消息作为正常轮次处理，不吞掉用户答复', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-steer-'));
  const sentPrompts = []; const steerCalls = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, settleMs: 10,
    spawnFn: () => createScriptedProcess({ sentPrompts, steerCalls, replyDelay: 70,
      getReply: text => text.includes('【主线归纳】') ? '{"goal":"原任务"}' : text.includes('请处理新消息') ? '新消息已处理' : '已收到' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-steer'), prompt: '原任务' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.sessions.get(id).missionSummaryRunning);
  await manager.send(id, '请处理新消息');
  const queued = manager.sessions.get(id).queue[0];
  await manager.steerQueued(id, queued.id);
  await waitFor(() => manager.list({ id })[0]?.messages.some(item => item.role === 'agent' && item.text === '新消息已处理'));
  assert.equal(steerCalls.length, 0);
  assert.equal(manager.sessions.get(id).queue.length, 0);
});

test('同一会话多次归纳不重复注入已有的完整历史', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-repeat-'));
  let nowMs = Date.now();
  const sentPrompts = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, now: () => new Date(nowMs),
    spawnFn: () => createScriptedProcess({ sentPrompts, getReply: text => text.includes('【主线归纳】') ? '{"goal":"当前任务"}' : '已收到' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-repeat'), prompt: `原任务 ${'甲'.repeat(1000)}` });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  for (let i = 0; i < 3; i += 1) {
    await manager.send(id, `第 ${i} 次补充 ${'乙'.repeat(1000)}`);
    await waitFor(() => manager.list({ id })[0]?.status === 'idle');
    await manager.updateMission(id, { autoSummary: true });
    await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  }
  assert.equal(manager.list({ id })[0].missionSummary.outdated, true);
  nowMs += 31000;
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready' && !manager.list({ id })[0]?.missionSummary?.outdated);
  const summaries = sentPrompts.filter(text => text.includes('【主线归纳】'));
  assert.equal(summaries.length, 2, '冷却期内合并请求，到期后可更新');
  assert.ok(summaries.every(text => text.length < 1000 && !text.includes('甲'.repeat(100)) && !text.includes('乙'.repeat(100))));
});

test('打断主线归纳后排队消息仍被执行', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-interrupt-'));
  const { manager } = makeManager(root, text => text.includes('【主线归纳】')
    ? '{"goal":"旧目标"}' : '已经处理新消息');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '初始任务' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await manager.send(id, '新的指示', { interrupt: true });
  await waitFor(() => manager.list({ id })[0]?.messages.some(item => item.role === 'user' && item.text === '新的指示'));
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.list({ id })[0].messages.filter(item => item.role === 'agent' && item.text === '已经处理新消息').length, 2);
  assert.notEqual(manager.list({ id })[0].mission?.goal, '旧目标');
});

test('自动归纳使用会话历史，不修改已记录的授权边界', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-history-'));
  const sentPrompts = [];
  const seen = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: async text => { seen.push(text); return '修复库存导出'; },
    spawnFn: () => createScriptedProcess({ sentPrompts, getReply: () => '正在检查库存导出。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '先修复支付导出' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.send(id, '更正：改修库存导出');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { authorizedScope: '允许检查', ownerBoundary: '不得发布' });
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  const mission = manager.list({ id })[0].mission;
  assert.equal(mission.goal, '修复库存导出');
  assert.equal(mission.authorizedScope, '允许检查');
  assert.equal(mission.ownerBoundary, '不得发布');
  assert.match(seen.join('\n'), /先修复支付导出/);
  assert.match(seen.join('\n'), /更正：改修库存导出/);
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.equal(seen.length, 1, '同一份历史不重复调用模型');
});

test('归纳运行时出现新消息不能覆盖最新主线', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-history-race-'));
  let resolveSummary;
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: () => new Promise(resolve => { resolveSummary = resolve; }),
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => '已收到。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '初始需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => resolveSummary);
  await manager.send(id, '更正需求');
  resolveSummary('旧主线');
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'stale');
  assert.notEqual(manager.list({ id })[0]?.mission?.goal, '旧主线');
});

test('无可用归纳模型时返回错误状态并保留原主线', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-history-unavailable-'));
  const { manager } = makeManager(root, () => '已收到。');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '已有需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { goal: '已有主线' });
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'error');
  assert.equal(manager.list({ id })[0].mission.goal, '已有主线');
});

test('归纳期间手动修改主线不被旧结果覆盖', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-history-edit-'));
  let resolveSummary;
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: () => new Promise(resolve => { resolveSummary = resolve; }),
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => '已收到。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '初始需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => resolveSummary);
  await manager.updateMission(id, { goal: '手动修正' });
  resolveSummary('旧结果');
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'stale');
  assert.equal(manager.list({ id })[0].mission.goal, '手动修正');
});

function baseGateInput(over = {}) {
  return {
    kind: 'normal',
    status: 'idle',
    closed: false,
    pendingPermissions: new Map(),
    pendingDecisions: [],
    reply: '测试已绿，要不要继续提交？',
    mission: sampleMission(),
    consecutiveCount: 0,
    hasOpenReviewTracking: false,
    hasExternalWake: false,
    hasScheduledTimer: false,
    queueLength: 0,
    ...over,
  };
}

test('mergeMission：部分字段更新保留省略项、忽略额外字段、规范化 items 且不修改原对象', () => {
  const current = sampleMission();
  const frozenSnapshot = structuredClone(current);
  const merged = mergeMission(current, {
    items: [{ text: '新子项' }, { id: 'keep', text: '保留项', done: true, extra: '丢弃' }],
    missionAutoContinue: { consecutiveCount: 99 },
    unknownField: 'x',
  }, { now: () => new Date('2026-12-22T10:00:00.000Z') });
  assert.equal(merged.goal, current.goal);
  assert.equal(merged.authorizedScope, current.authorizedScope);
  assert.equal(merged.ownerBoundary, current.ownerBoundary);
  assert.equal(merged.items.length, 2);
  assert.equal(merged.items[0].text, '新子项');
  assert.equal(merged.items[0].done, false);
  assert.ok(merged.items[0].id);
  assert.deepEqual(merged.items[1], { id: 'keep', text: '保留项', done: true });
  assert.equal(merged.updatedAt, '2026-12-22T10:00:00.000Z');
  assert.equal(Object.hasOwn(merged, 'missionAutoContinue'), false);
  assert.deepEqual(current, frozenSnapshot);
});

test('mergeMission：非法类型与超限字段抛 400 MissionValidationError', () => {
  const cases = [
    null, [], 'text',
    { goal: 123 }, { goal: 'x'.repeat(501) },
    { items: 'no' }, { items: Array.from({ length: 51 }, (_, i) => ({ text: `项${i}` })) },
    { items: [{ text: '' }] }, { items: [{ text: 'x'.repeat(301) }] }, { items: [{ done: true }] },
    { items: [{ text: 'ok', done: 'yes' }] }, { items: [{ text: 'ok', id: 7 }] },
    { authorizedScope: 1 }, { authorizedScope: 'x'.repeat(2001) }, { ownerBoundary: 'x'.repeat(2001) },
  ];
  for (const body of cases) {
    assert.throws(() => mergeMission(sampleMission(), body), error => {
      assert.ok(error instanceof MissionValidationError, `应抛 MissionValidationError，实际：${error}`);
      assert.equal(error.status, 400);
      return true;
    });
  }
});

test('buildMissionPromptBlock：包含紧凑主线卡全部约定段与接口地址', () => {
  const mission = sampleMission();
  const block = buildMissionPromptBlock(mission, 'sess-abc');
  assert.ok(block.startsWith('【本会话主线目标卡 · 每轮固定置顶】'));
  assert.match(block, /主线：完成控制台主线功能/);
  assert.match(block, /进度：1\/2/);
  assert.ok(block.includes('[ ] 写好单元测试') && block.includes('[x] 整理交付说明'));
  assert.match(block, /已授权直推：允许本地修改、提交与推送 PR/);
  assert.match(block, /需主人拍板边界：不部署、不改产品方向（勿越界，遇边界即停靠）。/);
  assert.ok(block.endsWith('PUT /api/scheduling-sessions/sess-abc/mission。'));
});

test('evaluateTurnGate：B 客气反问在已授权未完项下续推，连续 3 轮后第 4 次只停靠', () => {
  const r1 = evaluateTurnGate(baseGateInput());
  assert.equal(r1.action, 'continue');
  assert.equal(r1.consecutiveCount, 1);
  assert.ok(r1.prompt.startsWith(MISSION_GATE_PREFIX));
  assert.ok(r1.prompt.includes('1/3'));

  const r3 = evaluateTurnGate(baseGateInput({ consecutiveCount: 2 }));
  assert.equal(r3.action, 'continue');
  assert.equal(r3.consecutiveCount, 3);

  const r4 = evaluateTurnGate(baseGateInput({ consecutiveCount: 3 }));
  assert.equal(r4.action, 'stop');
  assert.ok(r4.prompt.startsWith(MISSION_GATE_PREFIX));
  assert.match(r4.prompt, /3/);
});

test('evaluateTurnGate：设计会话、关闭/异常、未决权限与决策卡、硬卡点、已完成主线一律跳过', () => {
  assert.equal(evaluateTurnGate(baseGateInput({ kind: 'design' })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ kind: 'scheduling' })).action, 'skip');
  for (const status of ['closing', 'closed', 'error']) {
    assert.equal(evaluateTurnGate(baseGateInput({ status })).action, 'skip');
  }
  assert.equal(evaluateTurnGate(baseGateInput({ pendingPermissions: new Map([['p1', {}]]) })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ pendingDecisions: [{ id: 'd1', status: 'pending' }] })).action, 'skip');
  const hardStops = [
    '缺少 API key（缺凭据），无法继续。要不要继续下一步？',
    '这一步需要真机人工操作确认。要我继续吗？',
    '【隐藏区互动】\n接下来需要我怎么做？',
    '建议方案：\n```json\n{"decisions":[{"id":"d1","question":"选哪个"}]}\n```\n要不要继续？',
    '这一步需要密钥才能推进，是否继续下一步？',
    '接下来要删除线上旧数据，要不要继续推进？',
    '对外发消息并公开发布新版本前需要拍板，是否继续下一步？',
    '涉及用户隐私与付费财务取舍，需要主人决定，要我继续吗？',
  ];
  for (const reply of hardStops) {
    assert.equal(evaluateTurnGate(baseGateInput({ reply })).action, 'skip', `硬卡点不应续推：${reply}`);
  }
  assert.equal(evaluateTurnGate(baseGateInput({ mission: sampleMission({ items: [{ id: 'a', text: '已完成', done: true }] }) })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ mission: sampleMission({ authorizedScope: '' }) })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ queueLength: 1 })).action, 'skip');
});

test('evaluateTurnGate：A 空口等通知仅在无审阅追踪、无外部唤醒、无定时复查时驳回，且 A 抑制时不误走 B', () => {
  const waitReply = 'PR 已提交，等后台审阅完通知我。';
  const rA = evaluateTurnGate(baseGateInput({ reply: waitReply, mission: null }));
  assert.equal(rA.action, 'continue');
  assert.equal(rA.consecutiveCount, 1);
  assert.ok(rA.prompt.startsWith(MISSION_GATE_PREFIX));
  assert.ok(rA.prompt.includes('未查到已登记异步回传'));

  assert.equal(evaluateTurnGate(baseGateInput({ reply: waitReply, hasOpenReviewTracking: true })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ reply: waitReply, hasExternalWake: true })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ reply: waitReply, hasScheduledTimer: true })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ reply: `${waitReply}要不要继续？`, hasOpenReviewTracking: true })).action, 'skip');
});

test('hasSessionOpenReviewTracking：只认本会话未结案审阅追踪项', () => {
  const state = { prs: {
    'o/r#b1': { session: 's1', done: false },
    'o/r#b2': { session: 's1', done: true },
    'o/r#b3': { session: 's2', done: false },
  } };
  assert.equal(hasSessionOpenReviewTracking(state, 's1'), true);
  assert.equal(hasSessionOpenReviewTracking(state, 's3'), false);
  assert.equal(hasSessionOpenReviewTracking({ prs: { 'o/r#b1': { session: 's1', done: true } } }, 's1'), false);
});

test('会话主线：普通和设计会话持久化旁车、重启续跑不丢、每轮置顶注入主线卡', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-mission-persist-'));
  const { manager, perSpawnPrompts } = makeManager(root, () => '本轮正常完成。');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const expected = [];
  for (const [index, kind] of ['normal', 'design'].entries()) {
    const started = await manager.start({ kind, project: fixtureProject(`mission-inject-${kind}`), prompt: `启动${kind}会话` });
    const missionInput = { goal: `${kind}主线目标`, items: [{ id: 'a', text: '子项A' }, { id: 'b', text: '子项B', done: true }], authorizedScope: '允许提交', ownerBoundary: '不发布' };
    const updated = await manager.updateMission(started.id, missionInput);
    assert.equal(updated.mission.goal, `${kind}主线目标`);
    expected.push({ kind, id: started.id, goal: missionInput.goal });
    await waitFor(() => manager.list({ id: started.id })[0]?.status === 'idle');
    const view = manager.list({ id: started.id })[0];
    assert.equal(view.mission.goal, `${kind}主线目标`);
    const before = perSpawnPrompts[index].length;
    await manager.send(started.id, '继续第二轮');
    await waitFor(() => manager.list({ id: started.id })[0]?.status === 'idle');
    assert.equal(perSpawnPrompts[index].length, before + 1);
    const lastPrompt = perSpawnPrompts[index].at(-1);
    assert.ok(lastPrompt.startsWith('【本会话主线目标卡 · 每轮固定置顶】'), `${kind} 每轮正文前应置顶主线卡`);
    assert.ok(lastPrompt.includes(`主线：${kind}主线目标`));
    assert.ok(lastPrompt.includes(`PUT /api/scheduling-sessions/${started.id}/mission。`));
    const userTexts = manager.list({ id: started.id })[0].messages.filter(m => m.role === 'user').map(m => m.text);
    assert.ok(userTexts.includes('继续第二轮'));
    assert.ok(!userTexts.some(text => text.includes('【本会话主线目标卡')), '主线卡不污染主人转录');
  }

  const sidecarPath = path.join(root, 'console-sessions', `${expected[0].id}.mission.json`);
  assert.ok(existsSync(sidecarPath), 'mission 旁车落盘');
  const onDisk = JSON.parse(readFileSync(sidecarPath, 'utf8'));
  assert.equal(onDisk.mission.goal, 'normal主线目标');

  // 模拟重启：新管理器读同一运行目录，对不在内存的原会话做部分更新仍保留旧字段；继续会话也继承 mission。
  const manager2 = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => '续跑首轮完成。' }).process });
  t.after(() => manager2.dispose());
  const patchedAfterRestart = await manager2.updateMission(expected[0].id, { ownerBoundary: '新边界：禁止合并' });
  assert.equal(patchedAfterRestart.mission.goal, 'normal主线目标');
  assert.equal(patchedAfterRestart.mission.items.length, 2);
  assert.equal(patchedAfterRestart.mission.ownerBoundary, '新边界：禁止合并');

  const continued = await manager2.continueSession(expected[1].id);
  assert.equal(continued.mission.goal, 'design主线目标');
  await waitFor(() => manager2.list({ id: continued.id })[0]?.status === 'idle');
  assert.equal(manager2.list({ id: continued.id })[0].mission.items.length, 2);
});

test('普通会话回合末门检：A 空口等待触发 gateAuto 续推到 3 轮停住，主人新发言与外部回传重置计数', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-gate-flow-a-'));
  const replies = [
    '已提交 PR，等后台审阅完通知我。', // 0 首轮 → 触发 A 续推 1
    '还在等后台结果，等后台通知即可。', // 1 续推 1 回复 → 续推 2
    '仍需等审阅完成，等审阅结果。',     // 2 续推 2 回复 → 续推 3
    '继续等远端流水线，等远端通知。',   // 3 续推 3 回复（count 已 3）→ 只写停靠
    '主人已发话，正常收尾。',           // 4 主人新轮回复（计数应已重置 0）
    '测试已绿，要不要继续下一步？',     // 5 主人发话后 → B 续推一次（count=1）
    '这一步已继续推进完毕。',           // 6 B 自动续推 1 的回复（不反问不等待 → 保持 idle、count=1）
    '外部回传已消化完毕。',             // 7 外部回传轮（count 重置 0）
  ];
  let replyIndex = 0;
  const { manager, perSpawnPrompts } = makeManager(root, () => replies[replyIndex++] ?? '好的。');
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-flow-a'), prompt: '第一轮任务' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle' && replyIndex === 4
    && manager.list({ id })[0].messages.filter(m => m.text?.startsWith(MISSION_GATE_PREFIX)).length === 4);
  assert.equal(perSpawnPrompts[0].length, 4, '首轮 + 3 次自动续推，之后严格停住');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 3);
  assert.ok(perSpawnPrompts[0].slice(1).every(text => text.startsWith(MISSION_GATE_PREFIX)), '自动续推轮以门检提示作为内部输入');

  // 主人新发言重置 consecutiveCount 为 0（本轮回复不再触发门检，故停在 0）。
  await manager.send(id, '我回来了，继续推进');
  await waitFor(() => replyIndex === 5 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 0);

  // 补上已授权未完主线，B 客气反问触发 1 次（count=1）后停在非反问回复。
  await manager.updateMission(id, { goal: '收尾主线', items: [{ text: '剩余提交' }], authorizedScope: '允许提交' });
  await manager.send(id, '请检查提交状态');
  await waitFor(() => replyIndex === 7 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 1, '门检自身消息不重置计数，B 续推后停在 1');

  // 外部异步回传消息将计数重置为 0。
  await manager.send(id, '【PR 审阅结论】外部回传到达');
  await waitFor(() => replyIndex === 8 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 0);
});

test('普通会话门检 A：只被本会话未结案审阅追踪抑制；定时复查也抑制空口驳回', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-gate-ledger-'));
  let reply = '初始准备完毕。';
  const { manager, perSpawnPrompts } = makeManager(root, text => text.includes(MISSION_GATE_PREFIX) ? '门检续推后已直接推进工作。' : reply);
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '开始' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  assert.equal(perSpawnPrompts[0].length, 1);

  writeFileSync(path.join(root, 'pr-review-chain-state.json'), JSON.stringify({
    prs: {
      'o/r#1': { number: 1, repo: 'o/r', branch: 'other', session: 'another-session', done: false },
      'o/r#2': { number: 2, repo: 'o/r', branch: 'mine', session: id, done: true },
    },
  }));
  reply = 'PR 已提交，等后台审阅完通知我。';
  await manager.send(id, '推送完成');
  await waitFor(() => perSpawnPrompts[0].length === 3 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 1, '他人追踪与本会话已结案追踪不抑制 A');

  // 用外部回传把计数归零，再登记本会话未结案追踪：A 不触发。
  reply = '收到回传，本轮收尾。';
  await manager.send(id, '【PR 审阅结论】上一单已出结果');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle' && manager.sessions.get(id).missionAutoContinue.consecutiveCount === 0);
  writeFileSync(path.join(root, 'pr-review-chain-state.json'), JSON.stringify({
    prs: { 'o/r#3': { number: 3, repo: 'o/r', branch: 'mine2', session: id, done: false } },
  }));
  reply = '继续等后台审阅完通知我。';
  const beforeSuppressed = perSpawnPrompts[0].length;
  await manager.send(id, '再查一次');
  await waitFor(() => perSpawnPrompts[0].length === beforeSuppressed + 1 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 0);

  // 去掉审阅追踪，改为已安排本会话定时复查：同样不触发 A。
  rmSync(path.join(root, 'pr-review-chain-state.json'));
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: { timers: [{ lane: `scheduling:${id}`, key: 'recheck', at: new Date(Date.now() + 60000).toISOString() }], runs: [] },
  }));
  await manager.send(id, '已安排定时复查');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  const beforeTimerCheck = perSpawnPrompts[0].length;
  await manager.send(id, '再等一次');
  await waitFor(() => perSpawnPrompts[0].length === beforeTimerCheck + 1 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 0);
});

test('门检硬边界：设计会话 0 自动轮、未决权限/决策卡 0 自动轮、硬卡点 0 自动轮、B 连续 3 轮后第 4 次只停靠', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-gate-stop-'));
  let replyOverride = '测试已绿，要不要继续提交？';
  const { manager, perSpawnPrompts } = makeManager(root, text => text === '普通会话任务' ? '已启动，准备就绪。' : replyOverride);
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const design = await manager.start({ kind: 'design', project: fixtureProject('gate-stop-design'), prompt: '设计会话任务' });
  await manager.updateMission(design.id, { goal: '设计主线', items: [{ text: '未完项' }], authorizedScope: '允许写文档' });
  await manager.send(design.id, '请继续设计');
  await waitFor(() => manager.list({ id: design.id })[0]?.status === 'idle');
  assert.equal(perSpawnPrompts[0].length, 2, '设计会话首轮 + 主人一轮共 2 轮，0 自动轮');

  const normal = await manager.start({ kind: 'normal', project: fixtureProject('gate-stop-normal'), prompt: '普通会话任务' });
  await manager.updateMission(normal.id, { goal: '开发主线', items: [{ text: '提交代码' }], authorizedScope: '允许提交' });
  await manager.send(normal.id, '请推进');
  await waitFor(() => {
    const view = manager.list({ id: normal.id })[0];
    return manager.sessions.get(normal.id).missionAutoContinue?.consecutiveCount === 3
      && view?.status === 'idle'
      && Boolean(view.messages?.some(m => m.text?.startsWith(MISSION_GATE_PREFIX) && /已连续/.test(m.text)));
  });
  assert.equal(perSpawnPrompts[1].length, 5, '普通会话首轮 + 主人一轮 + 3 次 B 自动续推后第 4 次只停靠');
  assert.equal(manager.sessions.get(normal.id).missionAutoContinue.consecutiveCount, 3);

  // 主人新发言重置计数，但未决权限卡存在时 B 不续推。
  const record = manager.sessions.get(normal.id);
  record.pendingPermissions ||= new Map();
  record.pendingPermissions.set('perm-1', { id: 'perm-1', title: '允许执行？' });
  await manager.send(normal.id, '主人回复了，但有权限卡未决');
  await waitFor(() => perSpawnPrompts[1].length === 6 && manager.list({ id: normal.id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(normal.id).missionAutoContinue.consecutiveCount, 0);
  record.pendingPermissions.clear();

  // 未决决策卡存在时 B 不续推。
  record.decisions = { order: ['d1'], decisions: { d1: { id: 'd1', question: '取舍？', impact: '', options: [], status: 'pending' } }, rejected: {} };
  await manager.send(normal.id, '还有决策卡');
  await waitFor(() => perSpawnPrompts[1].length === 7 && manager.list({ id: normal.id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(normal.id).missionAutoContinue.consecutiveCount, 0);
  record.decisions = null;

  // 硬卡点（缺 token/key）即使带客气反问也不续推。
  replyOverride = '缺少访问 token，请提供密钥。测试已绿，要不要继续提交？';
  await manager.send(normal.id, '缺凭据场景');
  await waitFor(() => perSpawnPrompts[1].length === 8 && manager.list({ id: normal.id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(normal.id).missionAutoContinue.consecutiveCount, 0);
  assert.equal(manager.sessions.get(normal.id).queue.length, 0);
});
