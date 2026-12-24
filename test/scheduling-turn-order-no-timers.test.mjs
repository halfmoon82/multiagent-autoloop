// #935 / #941（scheduling-turn-and-timer-stream）回归测试：
// 1. 同一 Hub 调度会话 10 秒内连发消息：按序排队接棒，pendingEventIds / reconciledRunIds 对账双回复按时间顺序完整留存；对账异常幂等重试不丢在队消息；
// 2. 第一套无模型巡检投向 subject=scheduling:<sessionId> 的被动唤醒处理回复自动按序写入 messages 且去重；
// 3. SessionArchive 原子写入临时文件名携带 randomUUID()，同进程并发保存不撞文件名；
// 4. buildSchedulingPrompt 明令禁止自设轮询 timers，console-acp-worker 调度轮回执出口自动剥离 timers 且保留 events/cards，非调度轮原样保持；
// 5. dag-service 后台 202 异步 createNow 失败（stage==='failed'）自动向该项目活跃调度会话投递一次幂等 scheduling.message 唤醒自愈，并与被动回复入档形成完整闭环。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager, buildSchedulingPrompt } from '../src/scheduling-session.mjs';
import { HubSchedulingSessionAdapter } from '../src/hub-scheduling-session.mjs';
import { SessionArchive } from '../src/session-archive.mjs';
import { ConsoleWorkerRequests, runConsoleWorker } from '../src/console-acp-worker.mjs';
import { createDagService, createDagBounded } from '../src/dag-service.mjs';
import { createRunStore, ALLOWED_ACTIONS } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { loadNativePlan } from '../src/dag-plan.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-key', sourceKey: 'source-key' };

const codexOut = text => [
  JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
  JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
  JSON.stringify({ type: 'turn.completed', usage: {} }),
].join('\n');

function createLaneHub({ home = null } = {}) {
  let nextEventNum = 8000;
  let nextRunNum = 9000;
  const eventsByNum = new Map();
  const runsByNum = new Map();
  const posted = [];
  let failReadOnce = false;

  const writeStdout = (runId, text) => {
    if (!home || !text) return;
    const dir = path.join(home, 'worker', 'runs', `${runId}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'stdout-1.log'), codexOut(text));
  };

  const claimHeadIfIdle = subject => {
    const laneRuns = [...runsByNum.values()]
      .filter(r => r.subject === subject)
      .sort((a, b) => a.id - b.id);
    if (laneRuns.some(r => r.state === 'claimed')) return;
    const nextQueued = laneRuns.find(r => r.state === 'queued');
    if (nextQueued) nextQueued.state = 'claimed';
  };

  return {
    posted,
    eventsByNum,
    runsByNum,
    failNextRead() { failReadOnce = true; },
    finishRun(runId, replyText, { state = 'done', agent = 'coord-acp' } = {}) {
      const r = runsByNum.get(runId);
      assert.ok(r, `unknown run ${runId}`);
      writeStdout(runId, replyText);
      r.state = state;
      r.agent = agent;
      r.summary = String(replyText || '').split('\n')[0];
      r.finishedAt = new Date().toISOString();
      claimHeadIfIdle(r.subject);
    },
    // 模拟真实中台：同一 lane 若已有未认领 queued run 则合并事件，只有已 claimed 时才另起新 queued run。
    async postEvent(_config, event) {
      const dup = posted.find(item => item.event.id === event.id);
      if (dup) return { event: dup.eventNum, duplicate: true, routed: ['调度会话执行'], paused: [] };
      const eventNum = ++nextEventNum;
      posted.push({ eventNum, event });
      const activeLaneRuns = [...runsByNum.values()]
        .filter(r => r.subject === event.subject && (r.state === 'claimed' || r.state === 'queued'))
        .sort((a, b) => a.id - b.id);
      const queuedRun = activeLaneRuns.find(r => r.state === 'queued');
      let runRecord;
      if (queuedRun) {
        queuedRun.events.push({ ...event, event: eventNum });
        runRecord = queuedRun;
      } else {
        const hasClaimed = activeLaneRuns.some(r => r.state === 'claimed');
        const runId = ++nextRunNum;
        runRecord = {
          id: runId,
          run: runId,
          rule: '调度会话执行',
          agent: 'coord-acp',
          subject: event.subject,
          state: hasClaimed ? 'queued' : 'claimed',
          attempts: 1,
          error: null,
          summary: '',
          finishedAt: null,
          events: [{ ...event, event: eventNum }],
        };
        runsByNum.set(runId, runRecord);
      }
      eventsByNum.set(eventNum, { event: eventNum, payload: event, runId: runRecord.id });
      return { event: eventNum, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readEvent(_config, eventId) {
      if (failReadOnce) {
        failReadOnce = false;
        throw new Error('Hub 对账网络抖动');
      }
      const entry = eventsByNum.get(Number(eventId));
      if (!entry) {
        const err = new Error('event not found');
        err.status = 404;
        throw err;
      }
      const r = runsByNum.get(entry.runId);
      return {
        event: Number(eventId),
        routed: ['调度会话执行'],
        paused: [],
        runs: r ? [{
          run: r.id,
          rule: r.rule,
          state: r.state,
          attempts: r.attempts,
          error: r.error,
          summary: r.summary,
          finishedAt: r.finishedAt,
        }] : [],
      };
    },
    async readState() {
      return {
        runs: [...runsByNum.values()].sort((a, b) => b.id - a.id).map(r => ({
          id: r.id,
          rule: r.rule,
          agent: r.agent,
          state: r.state,
          summary: r.summary,
          finishedAt: r.finishedAt,
          events: r.events.map(e => ({ id: e.id, type: e.type, subject: e.subject, summary: e.summary })),
        })),
        cards: [],
        lines: [],
      };
    },
    async cancelRun(_config, runId) {
      const r = runsByNum.get(Number(runId));
      if (r) r.state = 'cancelled';
      return { ok: true };
    },
  };
}

function makeGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, stdio: 'pipe' });
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'pipe' });
  return realpathSync.native(dir);
}

test('10 秒内连发多条消息：双回复及排队第 3 条回复按时间顺序完整留存，对账异常与重启均幂等不丢消息', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'turn-order-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/turn-order-demo');
  const hub = createLaneHub({ home });
  let tick = Date.parse('2026-12-12T10:00:00.000Z');
  const now = () => { tick += 2000; return new Date(tick); };

  const makeManager = () => new SchedulingSessionManager({
    cwd: '/workspace/control',
    adapterPath: '/unused.js',
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: hub }),
    archiveRoot: home,
    hubReconcileMs: 0,
    now,
  });

  const manager = makeManager();
  // t=2s：发送第 1 条消息（run 9001 claimed）
  const started = await manager.start({ project, prompt: '第一条：查规则状态' });
  assert.equal(started.status, 'running');

  // t=4s（<10 秒）：第 1 条尚未完成，连发第 2 条消息（run 9002 queued）
  await manager.send(started.id, '第二条：顺便核对待处理卡片');
  // t=6s（<10 秒）：再连发第 3 条消息（进入会话级有序队列 FIFO 接棒，绝不被中台合并进未认领的 run 9002）
  await manager.send(started.id, '第三条：再看最近失败轮次');

  assert.equal(hub.runsByNum.size, 2, '第 2 条排队期间第 3 条留在会话队列，防止中台合并吞回复');

  // 模拟一次对账异常：状态标待复核，但不丢 pendingEventIds 和 pendingMessages
  hub.failNextRead();
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(manager.list()[0].status, 'unknown');

  // 第 1 条在 Hub 跑完，run 9002 自动升为 claimed；下一轮对账应落盘第 1 条回复并把第 3 条按 FIFO 接棒投出
  const [run1, run2] = [...hub.runsByNum.keys()];
  hub.finishRun(run1, '第一条完整回复：规则全部正常\n详情第 2 行');
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 30));

  assert.equal(hub.runsByNum.size, 3, 'run 9002 接单后第 3 条按 FIFO 接棒投出独立 run');
  const [, , run3] = [...hub.runsByNum.keys()];

  // 模拟此时控制台重启：未完成的第 2、3 条从 .hub.json 恢复后继续对账，已对账的 run1 不重复追加
  const revived = makeManager();
  await revived.restoreFromHub();

  hub.finishRun(run2, '第二条完整回复：共有 0 张阻塞卡片');
  hub.finishRun(run3, '第三条完整回复：最近无失败轮次');
  revived.list();
  await new Promise(resolve => setTimeout(resolve, 30));

  const finalView = revived.list()[0];
  assert.equal(finalView.status, 'idle');
  const agentReplies = finalView.messages.filter(m => m.role === 'agent').map(m => m.text);
  assert.deepEqual(agentReplies, [
    '第一条完整回复：规则全部正常\n详情第 2 行',
    '第二条完整回复：共有 0 张阻塞卡片',
    '第三条完整回复：最近无失败轮次',
  ]);
  const userTexts = finalView.messages.filter(m => m.role === 'user').map(m => m.text);
  assert.deepEqual(userTexts, [
    '第一条：查规则状态',
    '第二条：顺便核对待处理卡片',
    '第三条：再看最近失败轮次',
  ]);
  // 时间戳严格单调不减，且落盘存档与内存一致
  for (let i = 1; i < finalView.messages.length; i += 1) {
    assert.ok(Date.parse(finalView.messages[i - 1].at) <= Date.parse(finalView.messages[i].at));
  }
  const sidecar = JSON.parse(readFileSync(path.join(home, 'console-sessions', `${started.id}.hub.json`), 'utf8'));
  assert.deepEqual(sidecar.pendingEventIds, []);
  assert.ok(Array.isArray(sidecar.reconciledRunIds) && sidecar.reconciledRunIds.includes(run1) && sidecar.reconciledRunIds.includes(run2) && sidecar.reconciledRunIds.includes(run3));

  const archived = await new SessionArchive(home).read(started.id);
  assert.deepEqual(archived.messages.filter(m => m.role === 'agent').map(m => m.text), agentReplies);
});

test('Hub 调度会话不启用主线归纳，也不产生额外调度轮次', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'hub-mission-history-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/hub-mission-history');
  const hub = createLaneHub({ home });
  const manager = new SchedulingSessionManager({
    cwd: '/workspace/control', adapterPath: '/unused.js',
    spawnFn: () => { throw new Error('Hub session must use its registered rule'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: hub }),
    archiveRoot: home, hubReconcileMs: 0,
  });

  const started = await manager.start({ project, prompt: '先修复支付导出' });
  const [firstRun] = [...hub.runsByNum.keys()];
  hub.finishRun(firstRun, '先检查支付导出。');
  manager.list();
  for (let i = 0; i < 20 && manager.list().find(item => item.id === started.id)?.status !== 'idle'; i += 1) await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(manager.updateMission(started.id, { autoSummary: true }), /调度会话不使用会话主线/);
  assert.equal(hub.posted.length, 1);
});

test('第一套无模型巡检投向 subject=scheduling:<id> 的被动唤醒处理回复按序可见且幂等不重复', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'passive-wake-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/passive-wake-demo');
  const hub = createLaneHub({ home });

  const manager = new SchedulingSessionManager({
    cwd: '/workspace/control',
    adapterPath: '/unused.js',
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: hub }),
    archiveRoot: home,
    hubReconcileMs: 0,
  });

  const started = await manager.start({ project, prompt: '启动项目值守' });
  const [firstRunId] = [...hub.runsByNum.keys()];
  hub.finishRun(firstRunId, '已启动值守，等待第一套无模型巡检事件驱动唤醒');
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(manager.list()[0].status, 'idle');

  // 第一套无模型巡检直接向 Hub 投递一条 subject=scheduling:<sessionId> 的唤醒事件（不经过 manager.send）
  const posted = await hub.postEvent(HUB_CONFIG, {
    id: `console:dag-stall:dagrun-1:node-a:1700000000`,
    type: 'scheduling.message',
    subject: `scheduling:${started.id}`,
    summary: 'DAG 节点卡住：node-a',
    detail: JSON.stringify({ project, text: 'DAG 节点 node-a 卡住，请定位并自愈' }),
  });
  const passiveRunId = hub.eventsByNum.get(posted.event).runId;
  hub.finishRun(passiveRunId, '巡检唤醒自愈结论：已定位 node-a 环境缺口并执行 revive，恢复推进。\n```agent-autoloop\n{"events":[]}\n```');

  // 连续多次轮询 list()：被动唤醒回复只写入一次，且回执代码块被清理干净
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 25));
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 25));

  const messages = manager.list()[0].messages;
  const agentTexts = messages.filter(m => m.role === 'agent').map(m => m.text);
  assert.deepEqual(agentTexts, [
    '已启动值守，等待第一套无模型巡检事件驱动唤醒',
    '巡检唤醒自愈结论：已定位 node-a 环境缺口并执行 revive，恢复推进。',
  ]);
});

test('SessionArchive 原子写临时文件名携带 randomUUID()，同进程并发保存不撞文件名且无残留 .tmp', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'archive-uuid-tmp-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const id = '12345678-1234-4234-8234-1234567890ab';
  const seenTmp = [];
  const archive = new SessionArchive(home, {
    onTempFile: tmpPath => seenTmp.push(path.basename(tmpPath)),
  });

  await Promise.all(Array.from({ length: 8 }, (_, idx) => archive.save({
    id,
    kind: 'scheduling',
    project: '/workspace/demo',
    messages: [{ role: 'user', text: `消息-${idx}`, at: '2026-12-12T01:00:00.000Z' }],
    createdAt: '2026-12-12T01:00:00.000Z',
    updatedAt: `2026-12-12T01:00:0${idx}.000Z`,
    endStatus: 'active',
  })));

  assert.equal(seenTmp.length, 8);
  assert.equal(new Set(seenTmp).size, 8, '每次保存必须生成唯一 UUID 临时文件名');
  const tmpPattern = new RegExp(`^${id}\\.json\\.${process.pid}\\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`);
  for (const name of seenTmp) assert.match(name, tmpPattern);

  const leftovers = readdirSync(path.join(home, 'console-sessions')).filter(name => name.includes('.tmp'));
  assert.deepEqual(leftovers, [], '原子重命名后不留任何 .tmp 残留文件');
});

test('buildSchedulingPrompt 明令禁止自设 timers，且 console-acp-worker 仅在调度轮剥离 timers 并保留合法 events/cards', async t => {
  const prompt = buildSchedulingPrompt({ project: '/workspace/demo', hub: true });
  assert.match(prompt, /0\s*Token.*巡检|巡检.*事件驱动/);
  assert.match(prompt, /禁止.*timers|严禁.*timers/i);

  const root = mkdtempSync(path.join(tmpdir(), 'strip-timers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const command = [process.execPath, '--acp'];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { fixture: { use: 'console-acp', access: 'edit', command } } }));

  const receiptObj = {
    timers: [{ key: 'poll-dag', at: '2026-12-12T12:00:00+08:00', about: '30 分钟后空跑看一眼' }],
    events: [{ id: 'ev-1', type: 'sched.command', subject: 'dag-revive', summary: '复活节点', detail: '{"action":"dag.revive"}' }],
    cards: [{ title: '产品范围确认', text: '是否纳入导出功能' }],
    ask: [{ title: '需要 API Key', text: '请提供测试网密钥', options: ['已配置', '暂缓'], recommend: 0, about: '续接', key: 'api-key' }],
    resolve: [{ card: 42, reason: '原处已核实恢复' }],
  };
  const replyWithTimers = `已完成本轮调度自愈，转入被动值守。\n\`\`\`agent-autoloop\n${JSON.stringify(receiptObj)}\n\`\`\``;

  const runFinish = async scheduling => {
    const reqId = randomUUID();
    const requests = new ConsoleWorkerRequests({
      start: async () => ({ id: 'sess-1', sessionId: 'acp-1' }),
      list: () => [{ id: 'sess-1', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: replyWithTimers }] }],
    });
    await requests.start({ root, rulesFile, projectRoots: [project] }, {
      requestId: reqId,
      command,
      cwd: project,
      scheduling,
      prompt: '执行本轮',
    });
    return requests.finish(reqId).text;
  };

  // 1) 调度轮（scheduling === true）：剥离 timers，保留 events / cards / ask / resolve
  const strippedText = await runFinish(true);
  const strippedJson = JSON.parse(strippedText.split('```agent-autoloop\n')[1].split('\n```')[0]);
  assert.equal(strippedJson.timers, undefined, '调度轮 timers 必须被剥离');
  assert.deepEqual(strippedJson.events, receiptObj.events, '同块合法 events 必须完整保留');
  assert.deepEqual(strippedJson.cards, receiptObj.cards, '同块合法 cards 必须完整保留');
  assert.deepEqual(strippedJson.ask, receiptObj.ask, '同块合法 ask 必须完整保留');
  assert.deepEqual(strippedJson.resolve, receiptObj.resolve, '同块合法 resolve 必须完整保留');

  // 2) 非调度轮（scheduling === false）：原样保持，不剥离
  const untouchedText = await runFinish(false);
  assert.equal(untouchedText, replyWithTimers);
  const untouchedJson = JSON.parse(untouchedText.split('```agent-autoloop\n')[1].split('\n```')[0]);
  assert.deepEqual(untouchedJson.timers, receiptObj.timers);

  // 3) runConsoleWorker 完整链路下调度轮同样剥离 timers，且非法 JSON 原样交回上层修复不崩溃
  const ctxDir = path.join(root, 'worker', 'runs', '100-1');
  mkdirSync(ctxDir, { recursive: true });
  const ctxFile = path.join(ctxDir, 'context.json');
  writeFileSync(ctxFile, JSON.stringify({
    events: [{ id: 'e1', type: 'scheduling.message', subject: 'scheduling:11111111-1111-4111-8111-111111111111', detail: JSON.stringify({ project, text: '跟进' }) }],
  }));
  const workerReqs = new ConsoleWorkerRequests({
    start: async () => ({ id: 'sess-w', sessionId: 'acp-w' }),
    list: () => [{ id: 'sess-w', status: 'idle', stopReason: 'end_turn', messages: [{ role: 'agent', text: replyWithTimers }] }],
  });
  const emitted = [];
  const workerOut = await runConsoleWorker(
    { command, cwd: root, access: 'edit', prompt: '跟进', contextFile: ctxFile },
    {
      pollMs: 5,
      emit: item => emitted.push(item),
      requestFn: async (endpoint, body) => {
        if (endpoint === '/api/worker-sessions') return workerReqs.start({ root, rulesFile, projectRoots: [project] }, body);
        if (endpoint === '/api/scheduling-sessions') return workerReqs.manager.list();
        if (endpoint.endsWith('/finish')) return workerReqs.finish(endpoint.split('/')[3]);
        if (endpoint.endsWith('/cancel')) return workerReqs.cancel(endpoint.split('/')[3]);
        throw new Error(`unexpected ${endpoint}`);
      },
    },
  );
  const finalPayload = JSON.parse(workerOut.split('```agent-autoloop\n')[1].split('\n```')[0]);
  assert.equal(finalPayload.timers, undefined);
  assert.deepEqual(finalPayload.events, receiptObj.events);
  assert.equal(emitted.find(e => e.type === 'result')?.text, workerOut);

  // 4) 轮询 later 条目剥离而 cancel:true 条目保留；损坏 JSON 原样保留供 Hub 修复轮处理
  const { stripSchedulingTimersFromReceipt } = await import('../src/console-acp-worker.mjs');
  const mixedLater = '结论\n```agent-autoloop\n{"later":[{"key":"poll","at":"2026-12-12T12:00:00+08:00","about":"轮询"},{"key":"old-timer","cancel":true}],"events":[{"id":"e2","type":"sched.command","subject":"s","detail":"{}"}]}\n```';
  const strippedLater = JSON.parse(stripSchedulingTimersFromReceipt(mixedLater, { log: () => {} }).split('```agent-autoloop\n')[1].split('\n```')[0]);
  assert.deepEqual(strippedLater.later, [{ key: 'old-timer', cancel: true }]);
  assert.equal(strippedLater.events.length, 1);
  const brokenFence = '结论\n```agent-autoloop\n{"timers":[,]}\n```';
  assert.equal(stripSchedulingTimersFromReceipt(brokenFence, { log: () => {} }), brokenFence);
});

test('后台 202 异步 createNow 失败（stage==="failed"）自动向项目活跃调度会话投递一次幂等 scheduling.message 并闭环写入回复', async t => {
  const temp = mkdtempSync(path.join(tmpdir(), 'dag-202-wake-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, 'home');
  const projectsRoot = path.join(temp, 'projects');
  mkdirSync(home, { recursive: true });
  const project = makeGitRepo(path.join(projectsRoot, 'demo-app'));

  const planId = '2026-12-12-async-fail-plan';
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'dag-plans', `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title: '异步建链失败唤醒验证',
    status: 'confirmed',
    nodes: [{
      id: 'backend-node',
      title: '后端节点',
      depends_on: [],
      contract: {
        input: 'in',
        output: 'out',
        error_behavior: 'err',
        acceptance_example: 'npm test',
        files: ['src/app.mjs'],
      },
    }],
  }, null, 2));
  execFileSync('git', ['add', '.'], { cwd: project, stdio: 'pipe' });
  execFileSync('git', ['commit', '-m', 'add plan'], { cwd: project, stdio: 'pipe' });

  const rulesFile = path.join(home, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local', model: 'claude-sonnet' },
      codex: { use: 'codex', access: 'edit', worker: 'local', model: 'gpt-5' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord-acp', cwd: home, resume: true, emits: { source: 'local', types: ['sched.command'] } },
      { name: 'dev', when: { source: 'local', types: ['dag.demo-app.dev'] }, to: 'dev-acp', cwd: project, emits: { source: 'local', types: ['dag.node.advance'] } },
      { name: 'rev', when: { source: 'local', types: ['dag.demo-app.review'] }, to: 'review-acp', cwd: project, emits: { source: 'local', types: ['dag.node.advance'] } },
    ],
  }, null, 2));
  writeFileSync(path.join(home, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'src-secret' }, worker: { name: 'local', capacity: 4 } }));

  const hub = createLaneHub({ home });
  const schedulingSessions = new SchedulingSessionManager({
    cwd: home,
    archiveRoot: home,
    projectRoots: [projectsRoot],
    rulesFile,
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home, rulesFile, projectRoots: [projectsRoot] }, hubClient: hub }),
    hubReconcileMs: 0,
  });

  // 先开启并收尾首轮调度会话（进入 idle 值守态，零 timers）
  const session = await schedulingSessions.start({ project, prompt: '准备提交后台建链' });
  const [initRunId] = [...hub.runsByNum.keys()];
  hub.finishRun(initRunId, '已提交后台建链请求，等待事件驱动唤醒。');
  schedulingSessions.list();
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(schedulingSessions.list()[0].status, 'idle');

  let allowFail = false;
  // 建链失败必须确定地发生在「已经返回 202」之后：若在等待窗口内就抛错，
  // Promise.race 会先拿到拒绝、直接回错误码（快速失败本身是合理行为），
  // 本用例就会随机器速度在 CI 上时红时绿（2026-12-13 主干与多个 PR 必红）。
  // 用闸门把失败推迟到两次 202 断言之后再触发。
  let releaseCreationFailure = () => {};
  const creationFailureGate = new Promise(resolve => { releaseCreationFailure = resolve; });
  const baseStore = createRunStore({ directory: path.join(home, 'dag-runs') });
  const store = {
    ...baseStore,
    directory: baseStore.directory,
    listRuns: () => baseStore.listRuns(),
    createRun: () => {
      if (!allowFail) throw new Error('unexpected sync createRun');
      return creationFailureGate.then(() => {
        throw new Error('设计预检或镜像构建失败 https://user:ghp_1234567890abcdef@github.com/org/repo.git');
      });
    },
  };
  const dagService = createDagService({
    root: home,
    consoleDir: home,
    rulesFile,
    projectRoots: [projectsRoot],
    store,
  });

  const loaded = loadNativePlan({ projectRoot: project, planId });
  const planDigest = createPlanDigest({ ...loaded, authorizationSnapshot: null });
  const config = {
    root: home,
    consoleDir: home,
    rulesFile,
    projectRoots: [projectsRoot],
    sourceName: 'local',
    sourceKey: 'src-secret',
    hubUrl: HUB_CONFIG.hubUrl,
    dagCreateWaitMs: 0,
    dagService,
    schedulingSessions,
  };
  const createBody = {
    planId,
    planDigest,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
  };

  // 连续两次请求同一在途建链，均拿到 HTTP 202 creating:true（复用同一后台 job）
  const postsBeforeFail = hub.posted.length;
  allowFail = true;
  const first202 = await createDagBounded(config, createBody, project);
  const second202 = await createDagBounded(config, createBody, project);
  assert.equal(first202.status, 202);
  assert.equal(first202.body.creating, true);
  assert.equal(second202.status, 202);
  releaseCreationFailure();

  const waitUntil = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() > deadline) throw new Error('timed out waiting for async 202 failure wakeup');
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await waitUntil(() => dagService.creationOf(project)?.stage === 'failed' && hub.posted.length > postsBeforeFail);

  const creation = dagService.creationOf(project);
  assert.equal(creation.stage, 'failed');

  // 必须且仅投递 1 条幂等 scheduling.message 到该项目活跃调度会话 subject=scheduling:<sessionId>
  const newWakePosts = hub.posted.slice(postsBeforeFail);
  assert.equal(newWakePosts.length, 1, '复用同一 202 后台任务的失败只能触发一次幂等唤醒事件');
  const wakeEvent = newWakePosts[0].event;
  assert.equal(wakeEvent.type, 'scheduling.message');
  assert.equal(wakeEvent.subject, `scheduling:${session.id}`);
  assert.doesNotMatch(wakeEvent.detail, /ghp_1234567890abcdef/, '唤醒事件不得泄露凭据');
  const wakeDetail = JSON.parse(wakeEvent.detail);
  assert.equal(wakeDetail.project, project);
  assert.equal(wakeDetail.planId, planId);
  assert.equal(wakeDetail.stage, 'failed');

  // 唤醒的调度轮在 Hub 完成后，自愈结论自动进入会话 messages 聊天流
  const wakeRunId = hub.eventsByNum.get(newWakePosts[0].eventNum).runId;
  hub.finishRun(wakeRunId, '收到后台建链失败唤醒：已补齐预检环境并准备重提建链。');
  schedulingSessions.list();
  await new Promise(resolve => setTimeout(resolve, 25));

  const replies = schedulingSessions.list()[0].messages.filter(m => m.role === 'agent').map(m => m.text);
  assert.deepEqual(replies, [
    '已提交后台建链请求，等待事件驱动唤醒。',
    '收到后台建链失败唤醒：已补齐预检环境并准备重提建链。',
  ]);
});

test('旧版旁车（无 reconciledRunIds）重启升级后不重放历史已归档轮次，只追加重启后的新被动唤醒回复', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'legacy-sidecar-upgrade-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/legacy-upgrade-demo');
  const sessionId = '22222222-3333-4444-8555-666666666666';
  const subject = `scheduling:${sessionId}`;

  mkdirSync(path.join(home, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(home, 'console-sessions', `${sessionId}.json`), JSON.stringify({
    id: sessionId,
    kind: 'scheduling',
    project,
    agent: 'Hub 事项',
    prompt: '第一问',
    messages: [
      { role: 'user', text: '第一问', at: '2026-12-12T01:00:00.000Z' },
      { role: 'agent', text: '历史回复一', at: '2026-12-12T01:00:05.000Z' },
      { role: 'user', text: '第二问', at: '2026-12-12T01:01:00.000Z' },
      { role: 'agent', text: '历史回复二', at: '2026-12-12T01:01:05.000Z' },
      { role: 'user', text: '第三问', at: '2026-12-12T01:02:00.000Z' },
      { role: 'agent', text: '历史回复三', at: '2026-12-12T01:02:05.000Z' },
    ],
    createdAt: '2026-12-12T01:00:00.000Z',
    updatedAt: '2026-12-12T01:02:05.000Z',
    closedAt: null,
    endStatus: 'active',
  }));
  // 模拟升级前旧版 .hub.json：只有最新单槽 runId=9003 / lastEventId=8003 / summaryEventId=8003，无 reconciledRunIds
  writeFileSync(path.join(home, 'console-sessions', `${sessionId}.hub.json`), JSON.stringify({
    sessionId,
    subject,
    turn: 3,
    lastEventId: 8003,
    runId: 9003,
    summaryEventId: 8003,
    lastAgent: 'coord-acp',
  }));

  const stateRuns = [
    { id: 9001, rule: '调度会话执行', agent: 'coord-acp', state: 'done', summary: '历史回复一', events: [{ id: `console:${sessionId}:turn:1`, subject }] },
    { id: 9002, rule: '调度会话执行', agent: 'coord-acp', state: 'done', summary: '历史回复二', events: [{ id: `console:${sessionId}:turn:2`, subject }] },
    { id: 9003, rule: '调度会话执行', agent: 'coord-acp', state: 'done', summary: '历史回复三', events: [{ id: `console:${sessionId}:turn:3`, subject }] },
    { id: 9004, rule: '调度会话执行', agent: 'coord-acp', state: 'done', summary: '升级后新巡检唤醒回复', events: [{ id: 'console:dag-stall:r1:n1:1', subject }] },
  ];
  const client = {
    async postEvent() { throw new Error('unexpected postEvent'); },
    async readEvent(_cfg, eventId) {
      assert.equal(eventId, 8003);
      return { event: 8003, routed: ['调度会话执行'], paused: [], runs: [{ run: 9003, rule: '调度会话执行', state: 'done', summary: '历史回复三' }] };
    },
    async readState() {
      return { runs: stateRuns, cards: [], lines: [] };
    },
    async cancelRun() { return { ok: true }; },
  };

  const manager = new SchedulingSessionManager({
    cwd: '/workspace/control',
    adapterPath: '/unused.js',
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: client }),
    archiveRoot: home,
    hubReconcileMs: 0,
  });

  await manager.restoreFromHub();
  manager.list();
  await new Promise(resolve => setTimeout(resolve, 30));

  const agentTexts = manager.list()[0].messages.filter(m => m.role === 'agent').map(m => m.text);
  assert.deepEqual(agentTexts, [
    '历史回复一',
    '历史回复二',
    '历史回复三',
    '升级后新巡检唤醒回复',
  ], '升级前已归档的 9001/9002 绝不能被被动扫描重复追加到聊天末尾');
});

test('首条事件处于 queued 未认领（worker 满载）时连发后续消息进入 FIFO 队列防合并；在途 + 排队双轮支持流式回显、steerQueued 与全量打断', async t => {
  const home = mkdtempSync(path.join(tmpdir(), 'unclaimed-head-and-interrupt-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const project = fixtureProject('owner/unclaimed-head-demo');

  const hub = createLaneHub({ home });
  const origPostEvent = hub.postEvent.bind(hub);
  let startFirstAsQueued = true;
  hub.postEvent = async (cfg, ev) => {
    const res = await origPostEvent(cfg, ev);
    if (startFirstAsQueued) {
      startFirstAsQueued = false;
      const [firstRun] = [...hub.runsByNum.values()];
      firstRun.state = 'queued'; // 模拟本机 worker 满载，首条事件入库即为 queued 未认领
    }
    return res;
  };

  const manager = new SchedulingSessionManager({
    cwd: '/workspace/control',
    adapterPath: '/unused.js',
    spawnFn: () => { throw new Error('must not spawn private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { ...HUB_CONFIG, root: home }, hubClient: hub }),
    archiveRoot: home,
    hubReconcileMs: 0,
  });

  const started = await manager.start({ project, prompt: '首条：排队待认领' });
  assert.equal(started.status, 'running');

  // 首条仍处于 queued 未认领时立刻发第 2、3 条：必须留在会话 FIFO 队列，不能直投中台与未认领首条合并
  await manager.send(started.id, '第二条：等待认领后接棒');
  const afterThird = await manager.send(started.id, '第三条：测试插队到队首');
  assert.equal(hub.posted.length, 1, '首条 queued 未认领前不得把后续消息提前投进中台合并');
  assert.equal(afterThird.queuedCount, 2);

  // 对会话排队项执行 steerQueued：第三条移到队首（首条仍 queued 时保持 queued）
  const thirdItemId = afterThird.queued[1].id;
  const steered = await manager.steerQueued(started.id, thirdItemId);
  assert.equal(steered.steered, 'queued');
  assert.equal(steered.queued[0].text, '第三条：测试插队到队首');

  // 首条被 worker 认领（run 9001 claimed）并产生流式部分输出；对账后队首「第三条」接棒投出为独立 queued run 9002
  const [run1Record] = [...hub.runsByNum.values()];
  run1Record.state = 'claimed';
  const run1 = run1Record.id;
  mkdirSync(path.join(home, 'worker', 'runs', `${run1}-1`), { recursive: true });
  writeFileSync(path.join(home, 'worker', 'runs', `${run1}-1`, 'stdout-1.log'), JSON.stringify({
    type: 'assistant', message: { content: [{ type: 'text', text: '首条正在流式输出中...' }] },
  }));

  manager.list();
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(hub.runsByNum.size, 2, '首条认领后队首消息按序投出为独立排队 run');
  const [, run2] = [...hub.runsByNum.keys()];
  assert.ok(manager.list()[0].turnStartedAt, '在途轮次必须保持有效 turnStartedAt');
  assert.equal(manager.list()[0].liveText, '首条正在流式输出中...', '第 2 个事件处于 queued 时仍持续流式回显在跑的 run1');

  // 用户此时点击打断（interrupt:true）：必须同时取消排队中的 run2 与运行中的 run1，不留后台孤儿 run
  const cancelled = [];
  const origCancel = hub.cancelRun.bind(hub);
  hub.cancelRun = async (cfg, runId) => {
    cancelled.push(Number(runId));
    return origCancel(cfg, runId);
  };
  await manager.send(started.id, '', { interrupt: true });
  assert.deepEqual(cancelled, [run2, run1], '打断必须先取消排队 run2 再取消在跑 run1');
});
