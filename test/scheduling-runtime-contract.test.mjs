// 调度运行基线与接线契约测试（issue #1508，DAG 2026-12-30-scheduling-reliability / runtime-evidence）。
// 导出可复用的假 Hub 容量与事件接线夹具：有界并发/槽位上限与拒绝语义模拟、emits 白名单拦截、
// 事件幂等去重、请求/拒收/事件记录与断言。测试全部经仓内真实模块入口（src/hub.mjs、
// src/dag-runtime.mjs createHubAdapter、src/dag-run.mjs run store）派发与回执，
// 只用临时目录与 127.0.0.1:0 随机端口假 Hub，不触真实服务、规则、数据或密钥。
// 下游节点（review-reliability #1509、session-delivery #1510、capacity-dispatch #1511）
// 复用 createSchedulingRuntimeFakeHub / createSchedulingRuntimeHarness，
// 契约约定见 docs/2026-12-30-scheduling-runtime-contract.md 第 7 节。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { close, json, listen } from './helpers.mjs';
import { mkNode } from './dag-fakes.mjs';
import { HubError, postSchedulingEvent } from '../src/hub.mjs';
import { createHubAdapter } from '../src/dag-runtime.mjs';
import { consumes, dagEventType } from '../src/dag-routing.mjs';
import {
  ALLOWED_ACTIONS, MAX_ATTEMPTS, MAX_GENERATION, MAX_SLOTS, ROOT_NODE,
  DagRunError, createRunStore, evaluateSlotRelease,
} from '../src/dag-run.mjs';

const SOURCE_TOKEN = 'source-key';
const OWNER_TOKEN = 'owner-key';

// ---------------------------------------------------------------------------
// 假 Hub（HTTP，127.0.0.1:0）：模拟中台的事件受理契约——
//   POST /v1/events        事件写入（source 密钥；when.types 白名单受理为派发；
//                          重复 id 幂等去重返回 duplicate；非白名单类型 403 拒收并记录）
//   GET  /v1/events/:id    事件结果读取（runs[].state + runs[].events，供 createHubAdapter.getRun 推导）
//   POST /v1/runs/:id/cancel 取消（owner 密钥；queued/claimed → cancelled）
// 容量语义：模拟上游 worker「按持有任务数对容量作接单判断」（调查 B07）——
//   受理即入队，active < capacity 才 claimed；超额入队并记录 capacity-busy 拒收，
//   setCapacity/completeRun/cancel 后自动回填排队 run。
// 注意：这是本仓可见契约的夹具建模，不是对中台上游实现（kernel/decide.ts 等，不在本仓）的实证。
// ---------------------------------------------------------------------------
export async function createSchedulingRuntimeFakeHub(options = {}) {
  const {
    rules = [],
    workerCapacity = 2,
    sourceName = 'console',
    autoClaim = true,
  } = options;
  const requests = [];
  const events = new Map();      // event id → { id, type, source, eventNo, run }
  const runs = new Map();        // run 号 → { run, state, source, events: [] }
  const rejections = [];         // 白名单/鉴权拦截记录
  const capacityRejections = []; // 容量超额排队记录
  let eventN = 50_000;
  let runN = 60_000;
  let capacity = workerCapacity;

  const rulesFor = source => rules.filter(rule => !rule.when?.source || rule.when.source === source);
  const emitTypesOf = source => rules
    .filter(rule => rule.emits?.source === source)
    .flatMap(rule => rule.emits?.types || []);
  const activeCount = () => [...runs.values()].filter(run => run.state === 'claimed').length;

  // 容量回填：把排队 run 按当前容量逐个接单；接不动的记录 capacity-busy。
  function pump() {
    for (const run of runs.values()) {
      if (run.state !== 'queued') continue;
      if (activeCount() >= capacity) {
        capacityRejections.push({ run: run.run, reason: 'capacity-busy' });
        return;
      }
      run.state = 'claimed';
    }
  }

  // HTTP POST /v1/events 与 deliverReceipt 共用的受理路径：白名单、去重、容量接单。
  function acceptDispatch({ id, type, source }) {
    const existing = events.get(id);
    if (existing) return { duplicate: true, eventNo: existing.eventNo };
    if (!rulesFor(source).some(rule => consumes(rule, source, type))) {
      rejections.push({ id, type, source, reason: 'emits-whitelist', status: 403 });
      return { rejected: true, reason: 'emits-whitelist', status: 403 };
    }
    const eventNo = ++eventN;
    const run = { run: ++runN, state: 'queued', source, events: [] };
    events.set(id, { id, type, source, eventNo, run: run.run });
    runs.set(run.run, run);
    if (autoClaim) {
      if (activeCount() < capacity) run.state = 'claimed';
      else capacityRejections.push({ run: run.run, reason: 'capacity-busy' });
    }
    return { eventNo, routed: [{ run: run.run, state: run.state }] };
  }

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const source = token === SOURCE_TOKEN ? sourceName : token === OWNER_TOKEN ? 'owner' : null;
      if (req.method === 'POST' && req.url === '/v1/events') {
        if (!source || source === 'owner') {
          rejections.push({ reason: 'auth', status: 401, detail: '事件写入必须带来源自己的密钥' });
          return json(res, { error: '要来源自己的密钥' }, 401);
        }
        let event;
        try { event = JSON.parse(body); } catch { return json(res, { error: '无法读取的请求体' }, 400); }
        if (!event?.id || !event?.type) return json(res, { error: 'event 需要 id 与 type' }, 400);
        const out = acceptDispatch({ id: String(event.id), type: String(event.type), source });
        if (out.rejected) return json(res, { error: `事件类型 ${event.type} 不在规则白名单（when/emits），拒绝` }, out.status);
        if (out.duplicate) return json(res, { event: out.eventNo, duplicate: true, routed: [] });
        return json(res, { event: out.eventNo, routed: out.routed });
      }
      const eventMatch = req.url.match(/^\/v1\/events\/([^/?]+)/);
      if (req.method === 'GET' && eventMatch) {
        if (!source) return json(res, { error: '需要凭据' }, 401);
        const wanted = decodeURIComponent(eventMatch[1]);
        const entry = [...events.values()].find(item => String(item.eventNo) === wanted || item.id === wanted);
        if (!entry) return json(res, { error: 'event not found' }, 404);
        const run = runs.get(entry.run);
        return json(res, { event: entry.eventNo, runs: run ? [{ run: run.run, state: run.state, events: run.events }] : [] });
      }
      const cancelMatch = req.url.match(/^\/v1\/runs\/(\d+)\/cancel$/);
      if (req.method === 'POST' && cancelMatch) {
        if (source !== 'owner') {
          rejections.push({ reason: 'auth', status: 401, detail: 'cancel 必须用 owner 密钥' });
          return json(res, { error: 'cancel 要本人自己的密钥' }, 401);
        }
        const run = runs.get(Number(cancelMatch[1]));
        if (!run) return json(res, { error: 'run not found' }, 404);
        if (['queued', 'claimed'].includes(run.state)) run.state = 'cancelled';
        pump();
        return json(res, { ok: true });
      }
      return json(res, { error: 'unexpected route' }, 404);
    });
  });
  const url = await listen(server);

  return {
    url, server, requests, rejections, capacityRejections,
    // worker 回执投递：与真实 Hub 相同的 emits 白名单口径——类型不在来源规则
    // emits.types 内则拒收（403）并记录，不入回执流（B06 的 dag.chain.complete 拒绝建模）。
    deliverReceipt(eventNo, receipt = {}) {
      const entry = [...events.values()].find(item => item.eventNo === Number(eventNo));
      if (!entry) return { status: 404, rejected: true, reason: 'unknown-event' };
      const run = runs.get(entry.run);
      const type = receipt.type || 'dag.node.advance';
      if (!emitTypesOf(run.source).includes(type)) {
        rejections.push({ eventNo: Number(eventNo), type, source: run.source, reason: 'emits-whitelist', status: 403 });
        return { status: 403, rejected: true, reason: 'emits-whitelist' };
      }
      run.events.push({ type, detail: typeof receipt.detail === 'string' ? receipt.detail : JSON.stringify(receipt.detail ?? {}) });
      return { status: 200, event: ++eventN };
    },
    completeRun(eventNo, state = 'done') {
      const entry = [...events.values()].find(item => item.eventNo === Number(eventNo));
      if (!entry) return null;
      const run = runs.get(entry.run);
      run.state = state;
      pump();
      return run;
    },
    setCapacity(next) { capacity = next; pump(); },
    runs: () => [...runs.values()].map(run => ({ ...run, events: [...run.events] })),
    events: () => [...events.values()],
    snapshot() {
      return { requests: requests.map(r => ({ method: r.method, url: r.url })), rejections: [...rejections], capacityRejections: [...capacityRejections] };
    },
    close: () => close(server),
  };
}

// ---------------------------------------------------------------------------
// 可复用夹具：临时目录 + 真实规则文件（含调度会话规则与 DAG dev/review 规则，
// 与 src/configure-scheduling.mjs 写入口径一致：调度规则 parallel:4；调度会话规则的
// sched.command 回执出口同样受 emitTypes 门控——默认不启用，避免「默默放宽」白名单）
// + 真实 createHubAdapter（src/dag-runtime.mjs）+ 真实 run store（src/dag-run.mjs）。
// emitTypes 默认只含 dag.node.advance——与 B06 现场「dag.chain.complete 未被调度会话规则
// 允许」一致；需要放行的下游节点自行在夹具参数中声明，不得默默放宽。
// ---------------------------------------------------------------------------
export async function createSchedulingRuntimeHarness({ projects, emitTypes = ['dag.node.advance'], workerCapacity = 2 } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'sched-runtime-'));
  const list = projects?.length ? [...projects] : [path.join(root, 'proj')];
  const rules = [
    { name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'scheduling-worker', cwd: list[0], prompt: '', resume: true, parallel: 4, emits: { source: 'console', types: emitTypes.includes('sched.command') ? ['sched.command'] : [] } },
    ...list.flatMap(project => [
      { name: `DAG·${path.basename(project)}·dev`, when: { source: 'console', types: [dagEventType(project, 'dev')] }, to: 'dag-dev', cwd: project, prompt: '', emits: { source: 'console', types: [...emitTypes] } },
      { name: `DAG·${path.basename(project)}·review`, when: { source: 'console', types: [dagEventType(project, 'review')] }, to: 'dag-review', cwd: project, prompt: '', emits: { source: 'console', types: [...emitTypes] } },
    ]),
  ];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules }, null, 2));
  const hub = await createSchedulingRuntimeFakeHub({ rules, workerCapacity });
  const config = { hubUrl: hub.url, ownerKey: OWNER_TOKEN, sourceKey: SOURCE_TOKEN, sourceName: 'console', root, rulesFile };
  const adapter = createHubAdapter({ config });
  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  return {
    root, projects: list, rulesFile, rules, hub, config, adapter, store,
    eventType: (project, role) => dagEventType(project, role),
    createRootRun(projectIndex = 0, over = {}) {
      return store.createRun({
        project: list[projectIndex], planId: 'plan-one', planDigest: 'digest',
        confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
        nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')], ...over,
      });
    },
    async close() {
      await hub.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

const dispatchArgs = (h, run, index) => ({
  run, slot: 1, worktree: path.join(h.root, `wt-${index}`), branch: `dag/${run.runId}`,
  expectedAdvanceId: `adv-${index}`, tier: null, prompt: '按契约回执 dag.node.advance',
});

// --- 基线常量（仓内可实证；来源见 docs/2026-12-30-scheduling-runtime-contract.md 第 3 节）---
test('基线：DAG 槽位上限 5、重试与世代上限、每项目一个活跃 DAG（409 CONFLICT）', () => {
  assert.equal(MAX_SLOTS, 5);
  assert.equal(MAX_ATTEMPTS, 3);
  assert.equal(MAX_GENERATION, 12);
  const directory = mkdtempSync(path.join(tmpdir(), 'sched-baseline-'));
  const store = createRunStore({ directory });
  const create = project => store.createRun({
    project, planId: 'p', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role: 'dev', nodes: [mkNode('a')],
  });
  const run = create('/base/proj');
  assert.throws(() => create('/base/proj'), error => error instanceof DagRunError && error.code === 'CONFLICT');
  assert.throws(() => store.claim(run.runId, { slot: 0 }), error => error instanceof DagRunError && error.code === 'BAD_SLOT');
  assert.throws(() => store.claim(run.runId, { slot: MAX_SLOTS + 1 }), error => error instanceof DagRunError && error.code === 'BAD_SLOT');
  const claimed = store.claim(run.runId, { slot: 1 });
  assert.equal(claimed.status, 'claimed');
  assert.equal(claimed.expectedAdvanceId, `${run.runId}:${ROOT_NODE}:dev:1:1`);
  // 重复 claim 幂等（同 run 同槽位原样返回）。
  assert.equal(store.claim(run.runId, { slot: 1 }).runId, run.runId);
});

// --- R6/B06：真实派发入口（createHubAdapter → HTTP 假 Hub）的白名单、去重与回执接线 ---
test('R6/B06：真实派发入口回执白名单——dag.node.advance 受理，dag.chain.complete 拒收并留痕', async () => {
  const h = await createSchedulingRuntimeHarness();
  try {
    const run = h.createRootRun(0);
    const res = await h.adapter.dispatch(dispatchArgs(h, run, 0));
    assert.ok(Number.isInteger(res.hubRunId), '派发必须拿到 Hub 事件号');
    const posted = h.hub.requests.find(r => r.method === 'POST' && r.url === '/v1/events');
    assert.equal(posted.headers.authorization, `Bearer ${SOURCE_TOKEN}`, '派发事件必须用来源密钥');
    const body = JSON.parse(posted.body);
    assert.equal(body.type, h.eventType(run.project, 'dev'));
    assert.equal(body.id, `dag:${run.runId}`, '事件 id 由 runId 决定，重复派发由 Hub 幂等去重');
    const detail = JSON.parse(body.detail);
    assert.equal(detail.nodeId, run.nodeId);
    assert.equal(detail.slot, 1);
    assert.equal(detail.expectedAdvanceId, 'adv-0');

    // 幂等去重：同一 run 再派发不产生第二个 run。
    const again = await h.adapter.dispatch(dispatchArgs(h, run, 0));
    assert.equal(again.hubRunId, res.hubRunId);
    assert.equal(h.hub.events().length, 1);

    // 白名单内回执：入回执流，getRun 可推导出结构化回执。
    const ok = h.hub.deliverReceipt(res.hubRunId, {
      type: 'dag.node.advance',
      detail: { advanceId: 'adv-0', runId: run.runId, nodeId: run.nodeId, role: 'dev', generation: 1, attempt: 1, outcome: 'done' },
    });
    assert.equal(ok.status, 200);
    const state = await h.adapter.getRun(res.hubRunId);
    assert.equal(state.status, 'claimed');
    assert.equal(state.receipts.length, 1);
    assert.equal(state.receipts[0].advanceId, 'adv-0');

    // B06 建模：dag.chain.complete 不在调度会话规则 emits.types → 回执被拒、不入回执流。
    const denied = h.hub.deliverReceipt(res.hubRunId, { type: 'dag.chain.complete', detail: '{}' });
    assert.equal(denied.status, 403);
    assert.ok(h.hub.rejections.some(r => r.type === 'dag.chain.complete' && r.reason === 'emits-whitelist'));
    const after = await h.adapter.getRun(res.hubRunId);
    assert.equal(after.receipts.length, 1, '被拒事件不得进入回执流');

    // worker 直接 POST dag.chain.complete 事件 → 同样被白名单拒绝（403，留痕可查）。
    await assert.rejects(
      postSchedulingEvent(h.config, { id: 'dag.chain.complete:x', type: 'dag.chain.complete', subject: 'dag-x', summary: 's', detail: '{}' }),
      error => error instanceof HubError && error.status === 403,
    );
    // 白名单内来源的调度事件正常受理（scheduling.message 有消费规则）。
    const scheduled = await postSchedulingEvent(h.config, { id: 'sched-1', type: 'scheduling.message', subject: 's', summary: 's', detail: '{}' });
    assert.ok(Number.isInteger(scheduled.event));
  } finally { await h.close(); }
});

// --- R6 未知边界：404→unknown、Hub 不可达 502、缺来源密钥 503、非来源密钥 401 ---
test('R6 未知边界：getRun 未知→unknown；不可达 502；缺来源密钥 503；owner 密钥发事件 401', async () => {
  const h = await createSchedulingRuntimeHarness();
  try {
    assert.deepEqual(await h.adapter.getRun(999_999), { status: 'unknown' }, 'Hub 404 必须映射为 unknown，不得虚报状态');
    const dead = createHubAdapter({ config: { ...h.config, hubUrl: 'http://127.0.0.1:1' } });
    const run = h.createRootRun(0);
    await assert.rejects(dead.dispatch(dispatchArgs(h, run, 0)), error => error instanceof HubError && error.status === 502);
    await assert.rejects(
      postSchedulingEvent({ hubUrl: h.hub.url, ownerKey: OWNER_TOKEN }, { id: 'x', type: 'scheduling.message' }),
      error => error instanceof HubError && error.status === 503,
      '缺来源密钥必须在发请求前拒绝（503），不得静默丢事件',
    );
    const response = await fetch(`${h.hub.url}/v1/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'evil', type: h.eventType(run.project, 'dev') }),
    });
    assert.equal(response.status, 401);
    assert.ok(h.hub.rejections.some(r => r.reason === 'auth' && r.status === 401));
    // 取消必须走 owner 密钥（src/dag-runtime.mjs 授权分治注释：cancel 用 source 会被拒）。
    const dispatched = await h.adapter.dispatch(dispatchArgs(h, run, 0));
    const asSource = await fetch(`${h.hub.url}/v1/runs/${h.hub.runs()[0].run}/cancel`, {
      method: 'POST', headers: { authorization: `Bearer ${SOURCE_TOKEN}` }, body: '{}',
    });
    assert.equal(asSource.status, 401, 'cancel 不接受来源密钥');
    const asOwner = await fetch(`${h.hub.url}/v1/runs/${h.hub.runs()[0].run}/cancel`, {
      method: 'POST', headers: { authorization: `Bearer ${OWNER_TOKEN}` }, body: '{}',
    });
    assert.equal(asOwner.status, 200);
    assert.equal(h.hub.runs()[0].state, 'cancelled');
    assert.ok(Number.isInteger(dispatched.hubRunId));
  } finally { await h.close(); }
});

// --- R1/B07：有界并发与容量拒绝（假 Hub 容量模拟 + 真实适配器派发）---
test('R1/B07：有界并发——容量 2 时第 3 派发排队（capacity-busy），释放后自动接单', async () => {
  const h = await createSchedulingRuntimeHarness({ workerCapacity: 2, projects: ['/cap/a', '/cap/b', '/cap/c', '/cap/d'] });
  try {
    const dispatchRun = async index => {
      const run = h.createRootRun(index);
      return h.adapter.dispatch(dispatchArgs(h, run, index));
    };
    const a = await dispatchRun(0);
    const b = await dispatchRun(1);
    const c = await dispatchRun(2);
    assert.ok(a.hubRunId !== b.hubRunId && b.hubRunId !== c.hubRunId);
    // 派发顺序即 run 创建顺序（Map 保序）：第 3 派发只能排队。
    const [ra, , rc] = h.hub.runs();
    assert.equal(ra.state, 'claimed');
    assert.equal(rc.state, 'queued', '容量 2 时第 3 派发不得被接单');
    assert.equal(h.hub.runs().filter(run => run.state === 'claimed').length, 2, '并发不得越过容量上限');
    assert.ok(h.hub.capacityRejections.some(r => r.reason === 'capacity-busy'), '超额派发必须留下可查的排队原因');
    // 释放一个槽位后，排队 run 自动接单（对应「释放槽位后继续派发」）。
    h.hub.completeRun(a.hubRunId);
    assert.equal(h.hub.runs().find(run => run.run === rc.run).state, 'claimed');
    assert.equal(h.hub.runs().filter(run => run.state === 'claimed').length, 2);
    assert.equal(h.hub.runs().filter(run => run.state === 'queued').length, 0);
    // 容量收紧到 1：只停新接单、不强杀在途 2 路；释放 1 路后仍在途 1 路，新派发继续排队直到空闲。
    h.hub.setCapacity(1);
    assert.equal(h.hub.runs().filter(run => run.state === 'claimed').length, 2, '收紧容量不得强杀在途 run');
    const d = await dispatchRun(3);
    const rd = h.hub.runs().find(run => run.state === 'queued');
    assert.ok(rd, '收紧至 1 时第 4 派发必须排队');
    h.hub.completeRun(b.hubRunId);
    assert.equal(h.hub.runs().find(run => run.run === rd.run).state, 'queued', '在途仍满容量 1 时不得提前接单');
    h.hub.completeRun(c.hubRunId);
    assert.equal(h.hub.runs().find(run => run.run === rd.run).state, 'claimed', '空出容量后第 4 派发自动接单');
    assert.ok(Number.isInteger(d.hubRunId));
  } finally { await h.close(); }
});

// --- R2/R5：真实 run store 回执语义（apply/duplicate/stale/invalid）与槽位释放 fail-closed ---
test('R2/R5：真实 run store 回执判定与 slot-release fail-closed', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'sched-store-'));
  const store = createRunStore({ directory });
  const create = (project, role = 'dev') => store.createRun({
    project, planId: 'p', planDigest: 'd', confirmedActionIds: [...ALLOWED_ACTIONS], confirm: true,
    nodeId: ROOT_NODE, role, nodes: [mkNode('a')],
  });
  const receiptOf = (run, over = {}) => ({
    advanceId: run.expectedAdvanceId, runId: run.runId, nodeId: run.nodeId, role: run.role,
    generation: run.generation, attempt: run.attempt, outcome: 'done', ...over,
  });

  // apply + duplicate 幂等重放。
  const runA = store.claim(create('/store/a').runId, { slot: 1 });
  const applied = store.advance(runA.runId, receiptOf(runA));
  assert.equal(applied.verdict, 'apply');
  assert.equal(applied.result.outcome, 'done');
  assert.equal(store.advance(runA.runId, receiptOf(runA)).verdict, 'duplicate');

  // attempt/generation 不符 → stale，不计失败；修正后仍可 apply。
  const runB = store.claim(create('/store/b').runId, { slot: 1 });
  const stale = store.advance(runB.runId, receiptOf(runB, { attempt: 2 }));
  assert.equal(stale.verdict, 'stale');
  assert.equal(stale.reason, 'attempt-mismatch');
  assert.equal(stale.failureCounted, false);
  assert.equal(store.advance(runB.runId, receiptOf(runB)).verdict, 'apply');

  // 非结构化回执（malformed）→ stale 不计失败（2026-11-19 事故口径）。
  const runC = store.claim(create('/store/c').runId, { slot: 1 });
  const malformed = store.advance(runC.runId, { malformed: true });
  assert.equal(malformed.verdict, 'stale');
  assert.equal(malformed.reason, 'malformed-receipt');
  assert.equal(malformed.failureCounted, false);

  // 身份不符 / 伪造 advanceId → invalid 且计一次失败。
  const runD = store.claim(create('/store/d').runId, { slot: 1 });
  const wrongId = store.advance(runD.runId, receiptOf(runD, { nodeId: 'zz' }));
  assert.equal(wrongId.verdict, 'invalid');
  assert.equal(wrongId.reason, 'id-mismatch');
  assert.equal(wrongId.failures, 1);
  const runE = store.claim(create('/store/e').runId, { slot: 1 });
  const forged = store.advance(runE.runId, receiptOf(runE, { advanceId: 'forged' }));
  assert.equal(forged.verdict, 'invalid');
  assert.equal(forged.reason, 'advance-id-mismatch');
  assert.equal(forged.failures, 1);

  // slot-release fail closed：worker 在线拒绝；unknown 满 24h 且进程组核实才放行。
  const runF = create('/store/f');
  store.claim(runF.runId, { slot: 1 });
  assert.equal(evaluateSlotRelease(store.getRun(runF.runId), {}).allowed, false);
  assert.throws(() => store.releaseSlot(runF.runId, {}), error => error instanceof DagRunError && error.code === 'RELEASE_DENIED');
  store.markUnknown(runF.runId);
  // 观察期（24h）内拒绝释放。
  assert.throws(() => store.releaseSlot(runF.runId, { now: Date.now() + 60_000, processGroupVerified: true }),
    error => error instanceof DagRunError && error.code === 'RELEASE_DENIED');
  const released = store.releaseSlot(runF.runId, { now: Date.now() + 25 * 3600 * 1000, processGroupVerified: true });
  assert.equal(released.status, 'abandoned');
});

// --- 下游节点复用契约：夹具可独立实例化、互不串扰（#1509/#1510/#1511 复用入口）---
test('复用契约：导出的假 Hub 夹具可实例化两次且记录互不串扰', async () => {
  assert.equal(typeof createSchedulingRuntimeFakeHub, 'function');
  assert.equal(typeof createSchedulingRuntimeHarness, 'function');
  const h1 = await createSchedulingRuntimeHarness({ projects: ['/reuse/one'] });
  const h2 = await createSchedulingRuntimeHarness({ projects: ['/reuse/two'], emitTypes: ['dag.node.advance', 'sched.command'] });
  try {
    const run1 = h1.createRootRun(0);
    const res1 = await h1.adapter.dispatch(dispatchArgs(h1, run1, 0));
    const run2 = h2.createRootRun(0);
    const res2 = await h2.adapter.dispatch(dispatchArgs(h2, run2, 0));
    // 实例各自独立编号（事件号可相同），隔离以事件 id 与请求记录为准。
    assert.notEqual(run1.runId, run2.runId);
    assert.equal(h1.hub.events()[0].id, `dag:${run1.runId}`);
    assert.equal(h2.hub.events()[0].id, `dag:${run2.runId}`);
    assert.equal(h1.hub.requests.length, 1);
    assert.equal(h2.hub.requests.length, 1);
    assert.ok(h1.hub.requests[0].body.includes(run1.runId));
    assert.ok(!h1.hub.requests[0].body.includes(run2.runId), 'h1 的记录不得混入 h2 的事件');
    assert.equal(h1.hub.rejections.length, 0);
    // h2 声明了 sched.command 回执出口，h1 未声明——白名单差异必须可查。
    const out1 = h1.hub.deliverReceipt(res1.hubRunId, { type: 'sched.command', detail: '{}' });
    const out2 = h2.hub.deliverReceipt(res2.hubRunId, { type: 'sched.command', detail: '{}' });
    assert.equal(out1.status, 403);
    assert.equal(out2.status, 200);
  } finally { await h1.close(); await h2.close(); }
});