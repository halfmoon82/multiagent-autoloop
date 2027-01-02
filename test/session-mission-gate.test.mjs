import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager, mobileSessionSummaries } from '../src/scheduling-session.mjs';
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

test('主线 PR 对账只采用已核验的 GitHub 状态，查询失败显示未知并保留手工子项', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-pr-reconcile-'));
  const inputs = [];
  const manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    reviewDispatch: false,
    summarizeMission: async input => { inputs.push(input); return { goal: '核对发布主线', items: [{ text: '手工验收项', done: false }] }; },
    lookupMissionPr: async ({ number }) => {
      if (number === 11) return { number, state: 'MERGED', url: 'https://github.com/o/r/pull/11', reviewDecision: 'APPROVED', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] };
      if (number === 12) return { number, state: 'CLOSED', url: 'https://github.com/o/r/pull/12', reviewDecision: '', statusCheckRollup: [] };
      throw new Error('GitHub unavailable');
    },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process,
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-pr-reconcile'), prompt: '核对关联 PR' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { items: [{ id: 'manual', text: '手工验收项', done: false }] });
  writeFileSync(path.join(root, 'pr-review-chain-state.json'), JSON.stringify({ prs: {
    merged: { number: 11, repo: 'o/r', session: id, at: '2026-12-30T00:03:00.000Z', done: true },
    closed: { number: 12, repo: 'o/r', session: id, at: '2026-12-30T00:02:00.000Z', done: true },
    unavailable: { number: 13, repo: 'o/r', session: id, at: '2026-12-30T00:01:00.000Z', done: true },
  } }));

  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  const mission = manager.list({ id })[0].mission;
  assert.deepEqual(mission.prs.map(pr => pr.state), ['MERGED', 'CLOSED', 'UNKNOWN']);
  assert.deepEqual(mission.items, [{ id: 'manual', text: '手工验收项', done: false }]);
  assert.ok(inputs.at(-1).includes('PR #11（o/r）：MERGED'));
  assert.ok(inputs.at(-1).includes('PR #12（o/r）：CLOSED'));
  assert.ok(inputs.at(-1).includes('PR #13（o/r）：UNKNOWN'));
});

test('手动 autoSummary 走独立归纳器，不向主会话塞归纳轮，保留 items 与授权边界', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-isolated-manual-'));
  const sentPrompts = []; const seen = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: async input => { seen.push(input); return '修复库存导出'; },
    spawnFn: () => createScriptedProcess({ sentPrompts, getReply: () => '已收到。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-isolated-manual'), prompt: '先修支付导出' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.send(id, '更正为库存导出');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { items: [{ text: '保留清单甲', done: true }], authorizedScope: '仅检查', ownerBoundary: '不得发布' });
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  const s = manager.list({ id })[0];
  assert.equal(s.mission.goal, '修复库存导出');
  assert.equal(s.mission.items.length, 1);
  assert.equal(s.mission.items[0].text, '保留清单甲');
  assert.equal(s.mission.authorizedScope, '仅检查');
  assert.equal(s.mission.ownerBoundary, '不得发布');
  assert.match(seen.join('\n'), /更正为库存导出/);
  assert.equal(sentPrompts.some(text => text.includes('【主线归纳】')), false, '主会话不得收到归纳隐藏轮');
  assert.ok(sentPrompts.every(text => text.length > 0 && !text.includes('上次主线：')));
});

test('自动归纳只由人类来源消息轮收尾触发，默认/调度来源不触发', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-owner-only-'));
  const inputs = []; const sentPrompts = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    missionSummaryQuietMs: 60, missionSummaryMaxDeferMs: 250,
    summarizeMission: async input => { inputs.push(input); return `主线-${inputs.length}`; },
    spawnFn: () => createScriptedProcess({ sentPrompts, getReply: text => `答复:${text.slice(0, 12)}` }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-owner-only'), prompt: '人类初始需求', ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await waitFor(() => inputs.length === 1);
  assert.match(inputs[0], /人类初始需求/);

  await manager.send(id, '【调度台】PR 审阅结论：CHANGES');
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await new Promise(r => setTimeout(r, 180));
  assert.equal(inputs.length, 1, '非 ownerMessage 的调度/worker 消息不得触发归纳');

  await manager.send(id, '人类纠偏：改做库存导出', { ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await waitFor(() => inputs.length === 2);
  assert.match(inputs[1], /上次主线：主线-1/);
  assert.match(inputs[1], /人类纠偏：改做库存导出/);
});

test('安静窗口内连续多个人类轮合并成一次归纳，只增量喂料', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-debounce-merge-'));
  const inputs = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    missionSummaryQuietMs: 200, missionSummaryMaxDeferMs: 1500,
    summarizeMission: async input => { inputs.push(input); return `合并目标${inputs.length}`; },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], replyDelay: 15, getReply: () => '收到' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-debounce-merge'), prompt: '非人类轮' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.send(id, '主人第一句需求', { ownerMessage: true });
  await new Promise(r => setTimeout(r, 50));
  await manager.send(id, '主人第二句补充', { ownerMessage: true });
  await new Promise(r => setTimeout(r, 50));
  await manager.send(id, '主人第三句更正', { ownerMessage: true });
  await waitFor(() => inputs.length === 1);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(inputs.length, 1, '5 分钟安静窗口内多轮应合并为一次');
  assert.match(inputs[0], /主人第一句需求/);
  assert.match(inputs[0], /主人第三句更正/);
});

test('人类轮密集收尾超过最长顺延上限时仍触发归纳', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-max-defer-'));
  const inputs = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    missionSummaryQuietMs: 180, missionSummaryMaxDeferMs: 260,
    summarizeMission: async input => { inputs.push(input); return `封顶主线${inputs.length}`; },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], replyDelay: 10, getReply: () => 'ok' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-max-defer'), prompt: 'init' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  for (let i = 0; i < 4; i += 1) {
    await manager.send(id, `人类第${i + 1}条消息`, { ownerMessage: true });
    await new Promise(r => setTimeout(r, 90));
  }
  await waitFor(() => inputs.length >= 1, 2000);
  assert.match(inputs[0], /人类第1条消息/);
});

test('归纳运行期间来新人类消息不丢弃已完成结果，剩余增量随后续轮再归纳', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-no-waste-race-'));
  const inputs = []; let resolveFirst = null;
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    missionSummaryQuietMs: 50, missionSummaryMaxDeferMs: 200,
    summarizeMission: input => new Promise(resolve => {
      inputs.push(input);
      if (inputs.length === 1) resolveFirst = resolve; else resolve(`后续主线-${inputs.length}`);
    }),
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => '已处理新指示。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-no-waste-race'), prompt: '初始需求', ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => Boolean(resolveFirst));
  await manager.send(id, '归纳期间补充的新指示', { ownerMessage: true });
  resolveFirst('第一批已完成主线');
  await waitFor(() => manager.list({ id })[0]?.mission?.goal === '第一批已完成主线');
  await waitFor(() => inputs.length >= 2);
  assert.match(inputs[1], /第一批已完成主线/);
  assert.match(inputs[1], /归纳期间补充的新指示/);
  await waitFor(() => manager.list({ id })[0]?.mission?.goal?.includes('后续主线'));
});

test('归纳期间主人手动修改 goal 不被旧结果覆盖', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-manual-goal-race-'));
  let resolveSummary;
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: () => new Promise(resolve => { resolveSummary = resolve; }),
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => '已收到。' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('gate-ledger'), prompt: '初始需求' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => Boolean(resolveSummary));
  await manager.updateMission(id, { goal: '手动修正' });
  resolveSummary('旧结果');
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.equal(manager.list({ id })[0].mission.goal, '手动修正');
});

test('归纳失败写出真实原因并保留原主线，下一条人类消息可再次触发', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-error-retry-'));
  let calls = 0;
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    missionSummaryQuietMs: 40, missionSummaryMaxDeferMs: 150,
    summarizeMission: async () => { calls += 1; if (calls === 1) throw new Error('light runner timeout'); return '恢复后的主线'; },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-error-retry'), prompt: '需求一' });
  await manager.updateMission(id, { goal: '已有主线' });
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'error');
  assert.match(manager.list({ id })[0].missionSummary.error, /light runner timeout/);
  assert.equal(manager.list({ id })[0].mission.goal, '已有主线');
  await manager.send(id, '主人补充新需求', { ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  assert.equal(manager.list({ id })[0].mission.goal, '恢复后的主线');
});

test('会话忙碌时手动触发 autoSummary 排队到空闲再执行，不抛忙态 503', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-busy-manual-'));
  const seen = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: async input => { seen.push(input); return '忙后归纳完成'; },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], replyDelay: 60, getReply: () => '原任务完成' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const started = await manager.start({ kind: 'normal', project: fixtureProject('mission-busy-manual'), prompt: '原任务' });
  await manager.send(started.id, '排队消息');
  await manager.updateMission(started.id, { autoSummary: true });
  await waitFor(() => manager.list({ id: started.id })[0]?.missionSummary?.status === 'ready', 4000);
  assert.equal(manager.list({ id: started.id })[0].mission.goal, '忙后归纳完成');
  assert.equal(seen.length, 1);
});

test('同一段内容手动重复请求在缓存窗口内不重复调归纳模型', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-cache-'));
  let nowMs = Date.now();
  const seen = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    now: () => new Date(nowMs),
    summarizeMission: async input => { seen.push(input); return `目标${seen.length}`; },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-cache'), prompt: '任务内容' });
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.outdated === true);
  assert.equal(seen.length, 1);
  nowMs += 31000;
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => seen.length === 2);
});

test('mergeMission 与主线置顶块支持可选 prs 字段（不带 prs 时形状不变）', () => {
  const base = mergeMission(null, { goal: '交付功能', items: [{ text: '开发', done: false }] });
  assert.equal(Object.hasOwn(base, 'prs'), false);
  const withPr = mergeMission(base, { prs: [{ number: 1421, repo: 'owner/repo', state: 'OPEN', ci: 'CI通过', extra: 'drop' }] });
  assert.equal(withPr.prs.length, 1);
  assert.equal(withPr.prs[0].number, 1421);
  assert.equal(withPr.prs[0].extra, undefined);
  assert.equal(withPr.goal, '交付功能');
  const block = buildMissionPromptBlock(withPr, 's1');
  assert.match(block, /对应PR：#1421\(owner\/repo\) OPEN CI通过/);
  assert.ok(block.endsWith('PUT /api/scheduling-sessions/s1/mission。'));
});

test('归纳时写入本会话关联 PR 与实时状态，查询失败显示未知且不影响归纳', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-pr-snapshot-'));
  writeFileSync(path.join(root, 'pr-review-chain-state.json'), JSON.stringify({
    prs: {
      a: { number: 11, repo: 'owner/repo', session: 'PENDING_ID', branch: 'feat/a', done: false, at: '2026-12-25T10:00:00Z' },
      b: { number: 12, repo: 'owner/repo', session: 'PENDING_ID', branch: 'feat/b', done: true, at: '2026-12-25T09:00:00Z' },
      other: { number: 99, repo: 'owner/repo', session: 'someone-else', branch: 'feat/other', done: false, at: '2026-12-25T11:00:00Z' },
    },
  }));
  const seen = [];
  const lookedUp = [];
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    summarizeMission: async input => { seen.push(input); return '推进 PR 收尾与合并'; },
    lookupMissionPr: async ({ number }) => {
      lookedUp.push(number);
      if (number === 12) throw new Error('gh unavailable');
      return { number, state: 'OPEN', reviewDecision: 'REVIEW_REQUIRED', url: 'https://github.com/owner/repo/pull/11', statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] };
    },
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-pr-snapshot'), prompt: '交付 PR' });
  const statePath = path.join(root, 'pr-review-chain-state.json');
  const stateJson = JSON.parse(readFileSync(statePath, 'utf8'));
  stateJson.prs.a.session = id; stateJson.prs.b.session = id;
  writeFileSync(statePath, JSON.stringify(stateJson));
  await waitFor(() => manager.list({ id })[0]?.status === 'idle');
  await manager.updateMission(id, { autoSummary: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  const m = manager.list({ id })[0].mission;
  assert.equal(m.prs.length, 2);
  const p11 = m.prs.find(p => p.number === 11);
  const p12 = m.prs.find(p => p.number === 12);
  assert.equal(p11.state, 'OPEN');
  assert.equal(p11.ci, 'CI通过');
  assert.equal(p12.state, 'UNKNOWN', 'gh 失败时不得把本地跟踪状态冒充为已核验事实');
  assert.equal(m.prs.some(p => p.number === 99), false, '不得串入其他会话的 PR');
  assert.deepEqual(lookedUp.sort(), [11, 12]);
  assert.match(seen[0], /PR #11/);
  assert.match(seen[0], /OPEN/);
  assert.match(seen[0], /CI通过/);
  assert.match(seen[0], /PR #12/);
  assert.match(seen[0], /UNKNOWN/);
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

test('#1620 陈述式收尾（非措辞正则）在已授权未完主线且无硬卡点时默认续推；结构化端点状态可停', () => {
  // 陈述式收尾：不命中 WAIT_REPLY_RE / POLITE_CONTINUE_RE
  const declarative = '下一步：改控制台 wiring——Claude 用会话级 settings 覆盖。\n这一步还没动手。';
  const r1 = evaluateTurnGate(baseGateInput({ reply: declarative }));
  assert.equal(r1.action, 'continue');
  assert.equal(r1.reason, 'default-continue');
  assert.equal(r1.consecutiveCount, 1);
  assert.ok(r1.prompt.startsWith(MISSION_GATE_PREFIX));
  assert.ok(r1.prompt.includes('1/3'));

  // 结构化端点状态：显式声明阻塞待外部/等主人 → 不默认续推
  const endpoint = '本轮到此。\n{"endpointStatus":"blocked-external","reason":"等待 CI 回传"}';
  assert.equal(evaluateTurnGate(baseGateInput({ reply: endpoint })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ reply: '{"endpointStatus":"wait-owner"}' })).action, 'skip');
  // 做完声明走已完成主线 skip（结构化声明 done）
  assert.equal(
    evaluateTurnGate(baseGateInput({ reply: '{"endpointStatus":"done"}', mission: sampleMission({ items: [{ id: 'a', text: '活', done: false }] }) })).reason,
    'endpoint-done',
  );

  // 连续 3 轮后第 4 次停靠（与既有上限一致）
  const r4 = evaluateTurnGate(baseGateInput({ reply: declarative, consecutiveCount: 3 }));
  assert.equal(r4.action, 'stop');
  assert.equal(r4.reason, 'consecutive-limit');

  // 无授权边界 / 主线全完成仍 skip（不因默认续推而越过）
  assert.equal(evaluateTurnGate(baseGateInput({ reply: declarative, mission: sampleMission({ authorizedScope: '' }) })).action, 'skip');
  assert.equal(evaluateTurnGate(baseGateInput({ reply: declarative, mission: sampleMission({ items: [{ id: 'a', text: '完成', done: true }] }) })).action, 'skip');
});

test('#1620 复审 P2：已登记外部等待（审阅追踪/外部回传/定时器）时陈述式收尾不默认续推', () => {
  const declarative = '测试已绿，本轮到此。';
  for (const [flag, label] of [['hasOpenReviewTracking', '审阅追踪'], ['hasExternalWake', '外部回传'], ['hasScheduledTimer', '定时器']]) {
    const result = evaluateTurnGate(baseGateInput({ reply: declarative, [flag]: true }));
    assert.equal(result.action, 'skip', `${label}已登记时应跳过默认续推`);
    assert.equal(result.reason, 'external-wait-registered');
  }
  // 三项都未登记时仍默认续推（既有行为不回退）
  assert.equal(evaluateTurnGate(baseGateInput({ reply: declarative })).reason, 'default-continue');
});

test('evaluateTurnGate：B 客气反问在已授权未完项下续推，连续 3 轮后第 4 次只停靠', () => {  const r1 = evaluateTurnGate(baseGateInput());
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
  const { manager, perSpawnPrompts } = makeManager(root, () => '本轮正常完成。\n{"endpointStatus":"done"}');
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
    '主人已发话，正常收尾。',           // 4 主人新轮回复（此时主线未建，无触发；计数重置 0）
    '测试已绿，要不要继续下一步？',     // 5 主人发话后 → B 续推一次（count=1）
    '这一步已继续推进完毕。',           // 6 B 自动续推 1 的回复（默认续推 → count=2）
    '外部回传已消化完毕。',             // 7 默认续推 2 的回复（默认续推 → count=3）
    '好的。',                           // 8 默认续推 3 的回复（count 已 3）→ 只写停靠
    '外部回传已消化完毕。\n{"endpointStatus":"done"}', // 9 外部回传轮显式声明做完 → 停在 0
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

  // 补上已授权未完主线，B 客气反问触发 1 次（count=1），随后默认续推继续推到上限停住（reply 6/7/8 各 +1，count=3 停）。
  await manager.updateMission(id, { goal: '收尾主线', items: [{ text: '剩余提交' }], authorizedScope: '允许提交' });
  await manager.send(id, '请检查提交状态');
  await waitFor(() => replyIndex === 9 && manager.list({ id })[0]?.status === 'idle');
  assert.equal(manager.sessions.get(id).missionAutoContinue.consecutiveCount, 3, 'B 续推 + 默认续推合计到上限 3');

  // 外部异步回传消息将计数重置为 0；回复显式声明端点做完 → 不再默认续推，停在 0。
  await manager.send(id, '【PR 审阅结论】外部回传到达');
  await waitFor(() => replyIndex === 10 && manager.list({ id })[0]?.status === 'idle');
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

test('自动归纳提取 items 并在增量轮保留进度，手工编辑后不再被覆盖（含侧车重载）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mission-auto-items-'));
  const seen = [];
  let mode = 'first';
  const summarizeMission = async input => {
    seen.push(input);
    if (mode === 'first') {
      return {
        goal: '修复主线展示与子项统计',
        items: [
          { text: '补齐子项归纳', done: true },
          { text: '网页侧栏显示', done: false },
        ],
      };
    }
    if (mode === 'second') {
      return {
        goal: '修复主线展示并完成回归',
        items: [
          { text: '补齐子项归纳', done: true },
          { text: '网页侧栏显示', done: true },
        ],
      };
    }
    return {
      goal: '自动归纳更新后的总目标',
      items: [{ text: '自动生成的覆盖项', done: false }],
    };
  };
  let manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    reviewDispatch: false,
    missionSummaryQuietMs: 40,
    missionSummaryMaxDeferMs: 120,
    summarizeMission,
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process,
  });
  t.after(() => { manager.dispose(); rmSync(root, { recursive: true, force: true }); });

  const { id } = await manager.start({ kind: 'normal', project: fixtureProject('mission-auto-items'), prompt: '把主线展示和子项统计修好', ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.missionSummary?.status === 'ready');
  let session = manager.list({ id })[0];
  assert.equal(session.mission.goal, '修复主线展示与子项统计');
  assert.deepEqual(session.mission.items.map(i => ({ text: i.text, done: i.done })), [
    { text: '补齐子项归纳', done: true },
    { text: '网页侧栏显示', done: false },
  ]);

  mode = 'second';
  await manager.send(id, '网页侧栏显示也做完了', { ownerMessage: true });
  await waitFor(() => manager.list({ id })[0]?.mission?.goal === '修复主线展示并完成回归');
  assert.match(seen[1], /\[x\] 补齐子项归纳/);
  assert.match(seen[1], /\[ \] 网页侧栏显示/);
  assert.equal(manager.list({ id })[0].mission.items.every(i => i.done === true), true);

  // 主人手工勾选/改写 items 后，关闭再重启 manager 读侧车继续，不得覆盖手工清单。
  await manager.updateMission(id, { items: [{ id: 'keep-1', text: '手工确认项', done: false }] });
  await manager.close(id);
  manager.dispose();

  mode = 'third';
  manager = new SchedulingSessionManager({
    archiveRoot: root,
    hubScheduling: false,
    reviewDispatch: false,
    summarizeMission,
    spawnFn: () => createScriptedProcess({ sentPrompts: [], getReply: () => 'ok' }).process,
  });
  const resumed = await manager.continueSession(id);
  await waitFor(() => manager.list({ id: resumed.id })[0]?.status === 'idle');
  // 直接对原存档会话触发 autoSummary 也要兼容 { goal, items } 对象并保留手工 items。
  const archivedRes = await manager.updateMission(id, { autoSummary: true });
  assert.equal(archivedRes.mission.goal, '自动归纳更新后的总目标');
  assert.deepEqual(archivedRes.mission.items.map(i => ({ text: i.text, done: i.done })), [
    { text: '手工确认项', done: false },
  ]);

  // mobileSessionSummaries 透传 mission 与 missionSummary
  const activeProjected = mobileSessionSummaries(manager.list({ id: resumed.id }));
  assert.ok(Object.hasOwn(activeProjected[0], 'mission'));
});
