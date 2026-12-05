// 内存严重级 worker 并发降级与分步恢复（PRD 8.2/8.3，D5/D6）：纯状态机、文件装配、控制器接入、告警通道。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  initialThrottle, nextThrottle, resolveThrottleConfig, readMonitorState, createMemThrottle, createMemAlertSource, memThrottleFor,
} from '../src/mem-throttle.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { mkNode, setup } from './dag-fakes.mjs';
import { createController } from '../src/dag-controller.mjs';
import { isTerminal, ROOT_NODE } from '../src/dag-run.mjs';

const MIN = 60 * 1000;
const cfg = (over = {}) => resolveThrottleConfig({ enabled: true, ...over }).config;
const mon = (t, level, over = {}) => ({ ok: true, level, pressure: level === 'critical' ? 'critical' : level === 'warn' ? 'warn' : 'normal', swapUsedGB: 3, updatedAt: t, reason: `${level} 样本`, ...over });

// 依次喂样本，返回每一步的上限与事件类型。
function drive(samples, config = cfg(), start = initialThrottle()) {
  let state = start; const limits = []; const events = [];
  for (const [i, m] of samples.entries()) {
    const out = nextThrottle(state, m, config, 1_000_000 + i * 10 * MIN);
    state = out.state; limits.push(state.limit); events.push(...out.events.map(e => e.type));
  }
  return { state, limits, events };
}

test('严重级：并发从 5 降到 3，并记降级事件', () => {
  const { limits, events, state } = drive([mon(1, 'normal'), mon(2, 'critical')]);
  assert.deepEqual(limits, [5, 3]);
  assert.deepEqual(events, ['degrade']);
  assert.equal(state.phase, 'degraded');
  assert.equal(state.degradeCount, 1);
});

test('压力缓解但 swap 仍高于 4 GB：按 3→4→5 分步恢复，每步间隔至少 1 次采样', () => {
  const highSwap = { swapUsedGB: 5.2 };
  const { limits, events, state } = drive([
    mon(1, 'critical', highSwap), mon(2, 'critical', highSwap),
    mon(3, 'normal', highSwap), mon(4, 'normal', highSwap), mon(5, 'normal', highSwap),
  ]);
  assert.deepEqual(limits, [3, 3, 4, 5, 5], '累计 swap 不压住恢复');
  assert.deepEqual(events, ['degrade', 'step-up', 'recovered']);
  assert.equal(state.phase, 'normal');
  assert.ok(state.degradedTotalMs > 0, '降级持续时长计入');
});

test('恢复中再触发严重级：立即回到 3', () => {
  const { limits, events } = drive([mon(1, 'critical'), mon(2, 'normal'), mon(3, 'critical'), mon(4, 'normal'), mon(5, 'normal')]);
  assert.deepEqual(limits, [3, 4, 3, 4, 5]);
  assert.deepEqual(events, ['degrade', 'step-up', 're-degrade', 'step-up', 'recovered']);
});

test('恢复只看当前压力：压力不是 normal 时不加回，也不重新降级', () => {
  const { limits } = drive([mon(1, 'critical'), mon(2, 'normal'), mon(3, 'warn'), mon(4, 'normal')]);
  assert.deepEqual(limits, [3, 4, 4, 5]);
});

test('同一份样本重复读取不推进（每步至少间隔 1 次新采样）', () => {
  const { limits } = drive([mon(1, 'critical'), mon(2, 'normal'), mon(2, 'normal'), mon(2, 'normal')]);
  assert.deepEqual(limits, [3, 4, 4, 4]);
});

test('stepSamples 可配置：每步间隔 2 次采样', () => {
  const { limits } = drive([mon(1, 'critical'), mon(2, 'normal'), mon(3, 'normal'), mon(4, 'normal'), mon(5, 'normal'), mon(6, 'normal')], cfg({ stepSamples: 2 }));
  assert.deepEqual(limits, [3, 3, 4, 4, 5, 5]);
});

test('状态文件缺失或过期：不降级，按正常处理并记录；已降级的回到 5', () => {
  const unavailable = { ok: false, problem: '状态文件不存在' };
  const fresh = drive([unavailable, unavailable]);
  assert.deepEqual(fresh.limits, [5, 5]);
  assert.deepEqual(fresh.events, ['monitor-unavailable'], '只在转入不可用时记一次');
  const degraded = drive([mon(1, 'critical'), unavailable]);
  assert.deepEqual(degraded.limits, [3, 5]);
  assert.deepEqual(degraded.events, ['degrade', 'monitor-unavailable', 'recovered']);
});

test('配置：降级数越界被钳到 1–5，任何时刻上限不超过 5；非法值回退默认并报告', () => {
  assert.equal(cfg({ degradedLimit: 9 }).degradedLimit, 5);
  assert.equal(cfg({ degradedLimit: 0 }).degradedLimit, 1);
  const bad = resolveThrottleConfig({ enabled: true, degradedLimit: 'x', stepSamples: -1 });
  assert.equal(bad.config.degradedLimit, 3);
  assert.equal(bad.config.stepSamples, 1);
  assert.ok(bad.issues.length >= 2);
  const { limits } = drive([mon(1, 'critical'), mon(2, 'normal'), mon(3, 'normal')], cfg({ degradedLimit: 9 }));
  assert.ok(limits.every(n => n <= 5));
});

test('readMonitorState：缺失、损坏、未知级别、过期都判不可用', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mem-mon-'));
  const file = path.join(dir, 'state.json');
  const now = 10_000_000;
  assert.equal(readMonitorState(file, { now, staleMs: 25 * MIN }).ok, false);
  writeFileSync(file, '{');
  assert.equal(readMonitorState(file, { now, staleMs: 25 * MIN }).ok, false);
  writeFileSync(file, JSON.stringify({ level: 'boom', updatedAt: now }));
  assert.equal(readMonitorState(file, { now, staleMs: 25 * MIN }).ok, false);
  writeFileSync(file, JSON.stringify({ level: 'critical', updatedAt: now - 30 * MIN, pressure: 'critical', swapUsedGB: 6.5 }));
  assert.match(readMonitorState(file, { now, staleMs: 25 * MIN }).problem, /过期/);
  writeFileSync(file, JSON.stringify({ level: 'critical', updatedAt: now - MIN, pressure: 'critical', swapUsedGB: 6.5, reason: 'critical 连续 3 次' }));
  const ok = readMonitorState(file, { now, staleMs: 25 * MIN });
  assert.equal(ok.ok, true); assert.equal(ok.level, 'critical');
});

// ── 文件装配 ──
function fixture({ config, monitor } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'mem-throttle-'));
  const monDir = path.join(root, 'mon'); mkdirSync(monDir);
  const stateFile = path.join(monDir, 'state.json');
  if (config !== undefined) writeFileSync(path.join(root, 'mem-throttle.json'), JSON.stringify({ stateFile, ...config }));
  const writeMonitor = m => writeFileSync(stateFile, JSON.stringify(m));
  if (monitor) writeMonitor(monitor);
  return { root, stateFile, monDir, writeMonitor };
}

test('无配置文件：关闭，上限 5，不读监控、不写任何文件', () => {
  const f = fixture({ monitor: { level: 'critical', updatedAt: 1000, pressure: 'critical', swapUsedGB: 7 } });
  const t = createMemThrottle({ root: f.root, log: () => {} });
  const st = t.refresh(1000 + MIN);
  assert.equal(st.enabled, false); assert.equal(st.limit, 5);
  assert.equal(existsSync(path.join(f.root, 'mem-throttle-state.json')), false);
  assert.equal(existsSync(path.join(f.root, 'mem-throttle-events.jsonl')), false);
});

test('启用后读监控状态降级，事件写日志、状态落盘；一键关闭立即回到 5', () => {
  const now = 50_000_000;
  const f = fixture({ config: { enabled: true }, monitor: { level: 'critical', updatedAt: now - MIN, pressure: 'critical', swapUsedGB: 6.4, reason: 'critical 连续 3 次' } });
  const logs = [];
  const t = createMemThrottle({ root: f.root, log: line => logs.push(line) });
  const st = t.refresh(now);
  assert.equal(st.enabled, true); assert.equal(st.limit, 3); assert.equal(st.phase, 'degraded');
  assert.match(st.reason, /严重/); assert.match(st.recoverCondition, /normal/);
  const events = readFileSync(path.join(f.root, 'mem-throttle-events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(events.map(e => e.type), ['degrade']);
  assert.equal(events[0].from, 5); assert.equal(events[0].to, 3);
  assert.ok(logs.some(line => /降级/.test(line)));
  // 重启后沿用落盘状态
  const again = createMemThrottle({ root: f.root, log: () => {} });
  f.writeMonitor({ level: 'normal', updatedAt: now + 9 * MIN, pressure: 'normal', swapUsedGB: 5 });
  assert.equal(again.refresh(now + 10 * MIN).limit, 4, '重启不丢恢复进度');
  writeFileSync(path.join(f.root, 'mem-throttle.json'), JSON.stringify({ enabled: false }));
  const off = again.refresh(now + 11 * MIN);
  assert.equal(off.enabled, false); assert.equal(off.limit, 5);
});

test('memThrottleFor：同一数据目录复用同一实例', () => {
  const f = fixture();
  assert.equal(memThrottleFor(f.root), memThrottleFor(f.root));
});

// ── 控制器接入 ──
const stub = limit => {
  let current = { enabled: true, limit, phase: limit < 5 ? 'degraded' : 'normal', reason: 'test', recoverCondition: 'test' };
  return { set(next) { current = { ...current, ...next }; }, refresh: () => current, status: () => current };
};
const inflight = s => s.store.listRuns().filter(r => r.nodeId !== ROOT_NODE && r.slot != null && !isTerminal(r.status) && !r.quarantine).length;
const nodes = n => Array.from({ length: n }, (_, i) => mkNode(`n${i + 1}`));
const withThrottle = (s, throttle) => {
  s.ctl = createController({ store: s.store, rootRunId: s.root.runId, hub: s.hub, rt: s.rt, wip: s.wip, publisher: s.publisher, now: () => s.clock.t, throttle });
  return s;
};

test('严重级下同一时刻最多 3 路在跑，新单不拒、有空位即派', async () => {
  const s = withThrottle(setup(nodes(5)), stub(3));
  await s.ctl.tick();
  assert.equal(s.hub.dispatched.length, 3);
  assert.equal(inflight(s), 3);
  const snap = s.ctl.snapshot();
  assert.equal(snap.capacity, 3);
  assert.equal(snap.memThrottle.limit, 3);
  assert.ok(['n4', 'n5'].every(id => snap.nodes[id].state === 'pending' && !snap.nodes[id].lastError), '排队节点保持 pending，不拒单、不报错');
  // n1 开发完成：审阅在原槽位进场（2 + 1 = 3），n4 仍等
  s.claimAll(); s.receipt('n1', 'dev', 'done'); await s.ctl.tick();
  assert.ok(s.hub.last('n1', 'review'));
  assert.ok(!s.hub.last('n4'));
  assert.ok(inflight(s) <= 3);
  // n1 验收合并后空出一路，n4 派出
  s.claimAll(); s.receipt('n1', 'review', 'accepted'); await s.ctl.tick();
  assert.ok(s.hub.last('n4'));
  assert.ok(inflight(s) <= 3);
});

test('严重级到来时已在跑的任务不打断，降到 3 以下才补新单', async () => {
  const throttle = stub(5);
  const s = withThrottle(setup(nodes(7)), throttle);
  await s.ctl.tick(); s.claimAll();
  assert.equal(s.hub.dispatched.length, 5);
  throttle.set({ limit: 3, phase: 'degraded' });
  await s.ctl.tick();
  assert.deepEqual(s.hub.cancelled, [], '不取消在跑任务');
  assert.equal(inflight(s), 5);
  for (const id of ['n1', 'n2']) { s.receipt(id, 'dev', 'done'); }
  await s.ctl.tick(); // 审阅待办：在跑 3，再进 n1 审阅到 4 不允许
  assert.ok(inflight(s) <= 5);
  const reviews = ['n1', 'n2'].filter(id => s.hub.last(id, 'review'));
  assert.equal(reviews.length, 0, '在跑 3 路已达上限，审阅待办保留不派');
  assert.ok(['n1', 'n2'].every(id => s.ctl.snapshot().nodes[id].todo), '待办没有丢');
});

test('关闭（enabled:false）与不注入时行为一致：5 路、capacity 5、无 memThrottle 字段', async () => {
  const off = withThrottle(setup(nodes(6)), { refresh: () => ({ enabled: false, limit: 5 }), status: () => ({ enabled: false, limit: 5 }) });
  const plain = setup(nodes(6));
  await off.ctl.tick(); await plain.ctl.tick();
  assert.equal(off.hub.dispatched.length, 5);
  assert.equal(plain.hub.dispatched.length, 5);
  for (const s of [off, plain]) {
    const snap = s.ctl.snapshot();
    assert.equal(snap.capacity, 5);
    assert.equal('memThrottle' in snap, false);
    assert.equal(s.store.getRun(s.root.runId).publish?.memThrottle, undefined);
  }
});

test('降级状态写进根 run（控制台 API 可见上限与原因），恢复后同步更新', async () => {
  const throttle = stub(3);
  const s = withThrottle(setup(nodes(2)), throttle);
  await s.ctl.tick();
  const saved = s.store.getRun(s.root.runId).publish.memThrottle;
  assert.equal(saved.limit, 3); assert.equal(saved.reason, 'test');
  throttle.set({ limit: 5, phase: 'normal', reason: '正常' });
  await s.ctl.tick();
  assert.equal(s.store.getRun(s.root.runId).publish.memThrottle.limit, 5);
});

// ── 告警 ──
test('告警：提醒、严重文案按 PRD 8.2；同级别 30 分钟内只发一次；恢复发一条恢复通知', () => {
  let t = 100_000_000;
  const f = fixture({ config: { enabled: true, warnAlerts: true } });
  writeFileSync(path.join(f.monDir, 'samples-2026-12-03.jsonl'), JSON.stringify({ ts: t, topProcs: [
    { pid: 1, rssMB: 900, comm: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' }, { pid: 2, rssMB: 800, comm: 'node' }, { pid: 3, rssMB: 700, comm: 'java' }, { pid: 4, rssMB: 1, comm: 'x' },
  ] }) + '\n');
  const throttle = createMemThrottle({ root: f.root, log: () => {} });
  const source = createMemAlertSource({ root: f.root, throttle, now: () => t });
  f.writeMonitor({ level: 'warn', updatedAt: t, pressure: 'warn', swapUsedGB: 4.3 });
  const warn = source();
  assert.equal(warn.length, 1);
  assert.equal(warn[0].body, '本机内存紧张：swap 已用 4.3 GB，前三位占用：Google Chrome、node、java。建议先回收按需服务。');
  t += 10 * MIN; f.writeMonitor({ level: 'warn', updatedAt: t, pressure: 'warn', swapUsedGB: 4.4 });
  assert.equal(source().length, 0, '30 分钟内同级别不重复');
  t += 10 * MIN; f.writeMonitor({ level: 'critical', updatedAt: t, pressure: 'critical', swapUsedGB: 6.2 });
  const crit = source();
  assert.equal(crit.length, 1);
  assert.equal(crit[0].body, '本机内存严重不足：swap 已用 6.2 GB，worker 并发已临时从 5 降到 3，任务照常派发。请回收按需服务后观察。');
  t += 10 * MIN; f.writeMonitor({ level: 'critical', updatedAt: t, pressure: 'critical', swapUsedGB: 6.3 });
  assert.equal(source().length, 0);
  t += 25 * MIN; f.writeMonitor({ level: 'critical', updatedAt: t, pressure: 'critical', swapUsedGB: 6.3 });
  assert.equal(source().length, 1, '超过 30 分钟再提醒一次');
  t += 10 * MIN; f.writeMonitor({ level: 'normal', updatedAt: t, pressure: 'normal', swapUsedGB: 5 });
  const rec = source();
  assert.equal(rec.length, 1);
  assert.match(rec[0].body, /恢复/);
  assert.match(rec[0].body, /4/);
  t += 10 * MIN; f.writeMonitor({ level: 'normal', updatedAt: t, pressure: 'normal', swapUsedGB: 5 });
  assert.equal(source().length, 0, '恢复通知只发一条');
  assert.equal(new Set([...warn, ...crit, ...rec].map(d => d.key)).size, 3, '每条通知去重键唯一');
});

test('告警：默认不推提醒级，只推严重级；只经历提醒级的回落不发恢复通知', () => {
  let t = 100_000_000;
  const f = fixture({ config: { enabled: true } });
  const source = createMemAlertSource({ root: f.root, throttle: createMemThrottle({ root: f.root, log: () => {} }), now: () => t });
  f.writeMonitor({ level: 'warn', updatedAt: t, pressure: 'warn', swapUsedGB: 4.3 });
  assert.deepEqual(source(), [], '提醒级默认静默');
  t += 10 * MIN; f.writeMonitor({ level: 'normal', updatedAt: t, pressure: 'normal', swapUsedGB: 4 });
  assert.deepEqual(source(), [], '没推过告警就不发恢复');
  t += 10 * MIN; f.writeMonitor({ level: 'warn', updatedAt: t, pressure: 'warn', swapUsedGB: 4.5 });
  assert.deepEqual(source(), []);
  t += 10 * MIN; f.writeMonitor({ level: 'critical', updatedAt: t, pressure: 'critical', swapUsedGB: 6.2 });
  assert.deepEqual(source().map(d => d.level), ['critical']);
  t += 10 * MIN; f.writeMonitor({ level: 'warn', updatedAt: t, pressure: 'warn', swapUsedGB: 5 });
  assert.deepEqual(source(), [], '严重回落到提醒级也不推提醒');
  t += 10 * MIN; f.writeMonitor({ level: 'normal', updatedAt: t, pressure: 'normal', swapUsedGB: 4 });
  assert.deepEqual(source().map(d => d.level), ['recovered'], '推过严重级后回落发一条恢复');
});

test('告警：关闭或无配置时不产生任何通知', () => {
  const f = fixture({ monitor: { level: 'critical', updatedAt: 1000, pressure: 'critical', swapUsedGB: 7 } });
  const source = createMemAlertSource({ root: f.root, throttle: createMemThrottle({ root: f.root, log: () => {} }), now: () => 1000 + MIN });
  assert.deepEqual(source(), []);
  writeFileSync(path.join(f.root, 'mem-throttle.json'), JSON.stringify({ enabled: true, alerts: false, stateFile: f.stateFile }));
  assert.deepEqual(source(), []);
});

test('CardNotifier：内存告警走现有通知通道，首轮与中台断线时也照发', async () => {
  const calls = [];
  const alerts = [[{ kind: 'mem-alert', key: 'mem:critical:1', title: 't', body: 'b1' }], [{ kind: 'mem-alert', key: 'mem:critical:2', title: 't', body: 'b2' }]];
  const notifier = new CardNotifier({
    intervalMs: 60000, routing: null, fetchSessions: async () => [],
    fetchState: async () => { throw new Error('中台断线'); },
    fetchAlerts: () => alerts.shift() || [],
    notify: d => calls.push(d.key),
  });
  await notifier.poll();
  await notifier.poll();
  await notifier.poll();
  assert.deepEqual(calls, ['mem:critical:1', 'mem:critical:2']);
});

test('CardNotifier：告警来源抛错不影响待办通知', async () => {
  const calls = [];
  const states = [{ cards: [] }, { cards: [{ id: 1, state: 'open', title: '新卡', createdAt: 'x', project: '/w/a' }] }];
  const notifier = new CardNotifier({
    intervalMs: 60000, routing: null, fetchSessions: async () => [],
    fetchState: async () => states.shift() ?? { cards: [] },
    fetchAlerts: () => { throw new Error('读不到'); },
    notify: d => calls.push(d.kind),
  });
  await notifier.poll(); await notifier.poll();
  assert.deepEqual(calls, ['todo']);
});
