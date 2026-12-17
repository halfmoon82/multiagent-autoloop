import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DELEGATE_REASON, CardDelegateError, createCardDelegateStore, delegateEventId, settleDelegations,
  settleDelegationsByEvents, delegateOpenCard, delegateSubject, buildEscalationCard, buildDelegateRetryEvent, resolveProjectFromRunCwd,
} from '../src/card-delegate.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const openCard = (id, extra = {}) => ({ id, state: 'open', title: '是否继续', text: '业务背景', options: ['继续', '暂停'], project: '/demo', ...extra });

function deps(overrides = {}) {
  const calls = [];
  return {
    calls,
    store: createCardDelegateStore(),
    postEvent: async event => { calls.push(['event', event]); return { runId: 42 }; },
    resolveCard: async (id, reason) => { calls.push(['resolve', id, reason]); return { ok: true }; },
    now: () => new Date('2026-11-17T12:00:00Z'),
    ...overrides,
  };
}

test('退回事务先落调度事件，Hub 接受后才结案原卡，reason 为已退回调度', async () => {
  const d = deps();
  const result = await delegateOpenCard({ card: openCard(7), ...d });
  assert.deepEqual(d.calls.map(call => call[0]), ['event', 'resolve']);
  const event = d.calls[0][1];
  assert.equal(typeof event.detail, 'string', 'hub requires detail as JSON string (#89)');
  assert.equal(event.id, 'console:card:7:delegate:r1');
  assert.equal(event.subject, delegateSubject(7));
  assert.match(event.subject, /^scheduling:card-delegate:7$/);
  assert.equal(event.type, 'scheduling.message');
  const detail = JSON.parse(event.detail);
  assert.equal(detail.cardId, 7);
  assert.equal(detail.project, '/demo');
  assert.deepEqual(detail.options, ['继续', '暂停']);
  assert.equal(detail.reason, DELEGATE_REASON);
  assert.equal(detail.quality.ok, false, 'delegate event must carry the quality gate result for the scheduler to rewrite');
  assert.deepEqual(d.calls[1].slice(1), [7, DELEGATE_REASON]);
  assert.equal(result.runId, 42);
  assert.equal(result.idempotent, false);
});

test('事件失败时原卡保持开放且不结案，失败键可复用重试', async () => {
  const d = deps({ postEvent: async () => { throw new Error('hub down'); } });
  await assert.rejects(() => delegateOpenCard({ card: openCard(8), ...d }), /hub down/);
  assert.equal(d.calls.some(call => call[0] === 'resolve'), false);
  const record = d.store.get(delegateEventId(8, 1));
  assert.equal(record.status, 'failed');
});

test('重复退回不重复产生 Hub run，结案也只做一次', async () => {
  const d = deps();
  const options = { card: openCard(9), ...d };
  const first = await delegateOpenCard(options);
  const second = await delegateOpenCard(options);
  assert.equal(d.calls.filter(call => call[0] === 'event').length, 1);
  assert.equal(d.calls.filter(call => call[0] === 'resolve').length, 1);
  assert.equal(second.idempotent, true);
  assert.equal(second.eventId, first.eventId);
});

test('事件已接受但结案失败时，重试复用同一幂等键且不再派发', async () => {
  let resolveAttempts = 0;
  const d = deps({
    resolveCard: async (id, reason) => {
      d.calls.push(['resolve', id, reason]);
      if (++resolveAttempts === 1) throw new Error('结案接口暂时不可用');
      return { ok: true };
    },
  });
  await assert.rejects(() => delegateOpenCard({ card: openCard(10), ...d }), /调度事件已创建/);
  const retry = await delegateOpenCard({ card: openCard(10), ...d });
  assert.equal(retry.ok, true);
  assert.equal(d.calls.filter(call => call[0] === 'event').length, 1);
  assert.equal(d.calls.filter(call => call[0] === 'resolve').length, 2);
  assert.equal(retry.eventId, delegateEventId(10, 1));
});

test('同一链往返超过上限触发循环检测，不再产生新事件', async () => {
  const d = deps({ cooldownMs: 0, maxDelegations: 3 });
  for (const id of [11, 12, 13]) await delegateOpenCard({ card: openCard(id, { originId: 100, revision: id - 10 }), ...d });
  assert.equal(d.calls.filter(call => call[0] === 'event').length, 3);
  await assert.rejects(
    () => delegateOpenCard({ card: openCard(14, { originId: 100, revision: 4 }), ...d }),
    error => error instanceof CardDelegateError && error.code === 'DELEGATE_LOOP',
  );
  assert.equal(d.calls.filter(call => call[0] === 'event').length, 3);
});

test('冷却期内新 revision 的再次退回被拦截', async () => {
  const d = deps({ maxDelegations: 5 });
  await delegateOpenCard({ card: openCard(15, { originId: 200, revision: 1 }), ...d });
  await assert.rejects(
    () => delegateOpenCard({ card: openCard(16, { originId: 200, revision: 2 }), ...d }),
    error => error instanceof CardDelegateError && error.code === 'DELEGATE_COOLDOWN',
  );
  assert.equal(d.calls.filter(call => call[0] === 'event').length, 1);
});

test('调度重新升级形成 revision+1 新卡并链接原卡', () => {
  const source = { id: 41, originId: 40, revision: 2, title: '是否继续', project: '/demo', options: ['继续'] };
  const next = buildEscalationCard({
    source,
    background: '调度已处理但仍有产品决策需要本人确认。',
    reason: '涉及定价，属于人工门禁。',
    options: [{ label: '继续', benefit: '本周上线', cost: '需确认预算' }],
    evidence: ['Hub run #99 已完成'],
  });
  assert.equal(next.revision, 3);
  assert.equal(next.originId, 40);
  assert.equal(next.sourceCardId, 41);
  assert.equal(next.state, 'open');
  assert.equal(next.title, source.title);
  assert.deepEqual(next.evidence, ['Hub run #99 已完成']);
});

test('非开放卡不能退回', async () => {
  await assert.rejects(
    () => delegateOpenCard({ card: openCard(17, { state: 'decided' }), ...deps() }),
    error => error instanceof CardDelegateError && error.status === 409,
  );
});

async function apiFixture(handler, store = createCardDelegateStore()) {
  const hub = await fakeHub(handler);
  const root = mkdtempSync(path.join(tmpdir(), 'card-delegate-api-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', sourceKey: 'source-key', root, cardDelegateStore: store });
  const url = await listen(server);
  return { hub, server, url, root };
}

const writeHeaders = { 'x-console-request': '1', 'content-type': 'application/json' };

test('POST /api/cards/:id/delegate 走同源校验并对开放卡完成退回', async () => {
  const events = []; const resolves = [];
  const { hub, server, url } = await apiFixture((req, res, body) => {
    if (req.url === '/v1/state') return json(res, { cards: [openCard(21)] });
    if (req.url === '/v1/events') { events.push(JSON.parse(body)); return json(res, { runId: 77 }); }
    if (req.url === '/v1/cards/21/resolve') { resolves.push(JSON.parse(body)); return json(res, { ok: true }); }
    return json(res, { ok: true });
  });
  try {
    const response = await fetch(`${url}/api/cards/21/delegate`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(response.status, 200);
    const result = await response.json();
    assert.equal(result.runId, 77);
    assert.equal(events.length, 1);
    assert.equal(resolves.length, 1);
    assert.equal(resolves[0].reason, DELEGATE_REASON);
  } finally { await close(server); await close(hub.server); }
});

test('退回 API 拒绝缺少控制台标记或非 JSON 的写请求', async () => {
  const events = []; const resolves = [];
  const { hub, server, url } = await apiFixture((req, res, body) => {
    if (req.url === '/v1/state') return json(res, { cards: [openCard(22)] });
    if (req.url === '/v1/events') { events.push(body); return json(res, { runId: 78 }); }
    if (req.url === '/v1/cards/22/resolve') { resolves.push(body); return json(res, { ok: true }); }
    return json(res, { ok: true });
  });
  try {
    const noHeader = await fetch(`${url}/api/cards/22/delegate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(noHeader.status, 403);
    const wrongType = await fetch(`${url}/api/cards/22/delegate`, { method: 'POST', headers: { 'x-console-request': '1', 'content-type': 'text/plain' }, body: 'x' });
    assert.equal(wrongType.status, 415);
    assert.equal(events.length, 0);
    assert.equal(resolves.length, 0);
  } finally { await close(server); await close(hub.server); }
});

test('退回事件被 Hub 拒绝时 API 返回错误，原卡仍开放不结案', async () => {
  const resolves = [];
  const { hub, server, url } = await apiFixture((req, res) => {
    if (req.url === '/v1/state') return json(res, { cards: [openCard(23)] });
    if (req.url === '/v1/events') return json(res, { error: '中台暂不可用' }, 500);
    if (req.url === '/v1/cards/23/resolve') { resolves.push('called'); return json(res, { ok: true }); }
    return json(res, { ok: true });
  });
  try {
    const response = await fetch(`${url}/api/cards/23/delegate`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(response.status, 502);
    assert.deepEqual(resolves, []);
  } finally { await close(server); await close(hub.server); }
});

test('persistent store reloads delegated records across instances (待代理决策列表重启不丢)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'delegate-store-'));
  const file = path.join(dir, 'card-delegates.json');
  const first = createCardDelegateStore({ file });
  first.set('console:card:7:delegate:r1', { cardId: 7, originId: 7, revision: 1, at: '2026-11-18T10:00:00Z', status: 'delegated' });
  const second = createCardDelegateStore({ file });
  assert.equal(second.listPending().length, 1);
  assert.equal(second.listPending()[0].cardId, 7);
});

test('GET /api/delegated-cards lists pending delegations', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:9:delegate:r1', { cardId: 9, originId: 9, revision: 1, at: '2026-11-18T10:00:00Z', status: 'delegated' });
  store.set('x', { cardId: 8, originId: 8, revision: 1, at: 'x', status: 'failed' });
  const root = mkdtempSync(path.join(tmpdir(), 'delegated-api-'));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:9', ownerKey: 'o', root, cardDelegateStore: store });
  const url = await listen(server);
  try {
    const res = await fetch(`${url}/api/delegated-cards`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.cards.length, 1);
    assert.equal(body.cards[0].cardId, 9);
  } finally { server.close(); }
});

test('settleDelegations moves a delegation out of the pending list once its scheduling run finishes (P2)', () => {
  const store = createCardDelegateStore();
  store.set('console:card:21:delegate:r1', { cardId: 21, originId: 21, revision: 1, at: '2026-11-19T01:00:00Z', status: 'delegated' });
  store.set('console:card:22:delegate:r1', { cardId: 22, originId: 22, revision: 1, at: '2026-11-19T01:00:00Z', status: 'delegated' });
  const state = { runs: [
    { id: 50, state: 'done', finishedAt: '2026-11-19T01:05:00Z', events: [{ subject: delegateSubject(21) }] },
    { id: 51, state: 'claimed', finishedAt: null, events: [{ subject: delegateSubject(22) }] },
    { id: 40, state: 'done', finishedAt: '2026-11-18T23:00:00Z', events: [{ subject: delegateSubject(22) }] },
  ] };
  const settled = settleDelegations(store, state);
  assert.deepEqual(settled.map(record => record.cardId), [21]);
  assert.deepEqual(store.listPending().map(record => record.cardId), [22], '仍在跑的、以及退回之前就结束的旧轮次都不算收口');
  assert.equal(store.listByOrigin(21).length, 1, '记录保留给冷却与循环检测');
});

test('settleDelegationsByEvents settles historical delegations via event lookup and records the outcome', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:41:delegate:r1', { cardId: 41, originId: 41, revision: 1, at: '2026-11-26T10:19:33Z', status: 'delegated', result: { event: 18143 } });
  store.set('console:card:42:delegate:r1', { cardId: 42, originId: 42, revision: 1, at: '2026-11-29T06:16:55Z', status: 'delegated', result: { event: 21992 } });
  store.set('console:card:43:delegate:r1', { cardId: 43, originId: 43, revision: 1, at: '2026-11-29T06:37:34Z', status: 'delegated', result: { event: 22011 } });
  store.set('console:card:44:delegate:r1', { cardId: 44, originId: 44, revision: 1, at: '2026-11-29T06:40:00Z', status: 'delegated' });
  const readEvent = async eventId => ({
    18143: { event: 18143, runs: [{ run: 16503, state: 'nothing', finishedAt: '2026-11-26T10:20:52Z', summary: '无遗留' }] },
    21992: { event: 21992, runs: [{ run: 20202, state: 'done', finishedAt: '2026-11-29T06:17:46Z', summary: '已重发卡片' }] },
    22011: { event: 22011, runs: [{ run: 20222, state: 'claimed', finishedAt: null, summary: '' }] },
  }[eventId] || { event: eventId, runs: [] });
  const settled = await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-01T07:00:00Z'));
  assert.deepEqual(settled.map(record => record.cardId), [41, 42]);
  assert.deepEqual(store.listPending().map(record => record.cardId), [43, 44], '未完成轮次与没有事件 ID 的旧记录不因事件回查收口');
  const noAction = store.get('console:card:41:delegate:r1');
  assert.equal(noAction.status, 'settled');
  assert.equal(noAction.settledByRun, 16503);
  assert.equal(noAction.settledByRunState, 'nothing');
  assert.equal(noAction.settlementOutcome, 'no-action', '本轮无事必须与已完成区分');
  assert.equal(noAction.settlementSummary, '无遗留');
  const done = store.get('console:card:42:delegate:r1');
  assert.equal(done.settledByRunState, 'done');
  assert.equal(done.settlementOutcome, 'completed');
  assert.equal(done.settlementSummary, '已重发卡片');
});

test('settleDelegationsByEvents keeps the record pending when the Hub event read fails', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:45:delegate:r1', { cardId: 45, originId: 45, revision: 1, at: '2026-11-29T06:40:00Z', status: 'delegated', result: { event: 23001 } });
  const settled = await settleDelegationsByEvents(store, async () => { throw new Error('hub down'); });
  assert.deepEqual(settled, []);
  assert.equal(store.listPending().length, 1);
  assert.equal(store.get('console:card:45:delegate:r1').status, 'delegated');
});

test('GET /api/delegated-cards settles finished delegations through Hub state', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:31:delegate:r1', { cardId: 31, originId: 31, revision: 1, at: '2026-11-19T01:00:00Z', status: 'delegated' });
  const { hub, server, url } = await apiFixture((req, res) => {
    if (req.url === '/v1/state') return json(res, { cards: [], runs: [{ id: 60, state: 'nothing', finishedAt: '2026-11-19T02:00:00Z', events: [{ subject: delegateSubject(31) }] }] });
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(body.cards.length, 0);
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/delegated-cards settles historical delegations via the recorded event id', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:32:delegate:r1', { cardId: 32, originId: 32, revision: 1, at: '2026-11-29T06:16:55Z', status: 'delegated', result: { event: 21992 } });
  const { hub, server, url } = await apiFixture((req, res) => {
    if (req.url === '/v1/events/21992') return json(res, { event: 21992, runs: [{ run: 20202, state: 'done', finishedAt: '2026-11-29T06:17:46Z', summary: '已重发卡片' }] });
    if (req.url === '/v1/state') return json(res, {}, 500); // 证明不依赖最近 60 条状态页
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(body.cards.length, 0);
    const record = store.get('console:card:32:delegate:r1');
    assert.equal(record.status, 'settled');
    assert.equal(record.settledByRun, 20202);
    assert.equal(record.settlementOutcome, 'completed');
  } finally { await close(server); await close(hub.server); }
});

test('卡上缺 project 时从源 run 的 cwd 兜底，DAG worktree 收拢到项目根', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'delegate-project-'));
  const runDir = path.join(root, 'worker', 'runs', '30135-2');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'command-1.sh'),
    `exec node worker.mjs '{"prompt":"x","cwd":"${project}/.worktrees/dag-run-1-slot-1","model":"m"}'\n`);
  const d = deps({ resolveProject: card => resolveProjectFromRunCwd(root, card) });
  const card = openCard(31, { project: null, run_id: 30135 });
  await delegateOpenCard({ card, ...d });
  const detail = JSON.parse(d.calls[0][1].detail);
  assert.equal(detail.project, project);
  assert.equal(detail.projectSource, 'run-cwd');
});

test('兜底解析失败时 project 仍为 null 且来源为空，不猜路径', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const d = deps({ resolveProject: card => resolveProjectFromRunCwd(root, card) });
  const card = openCard(32, { project: null, run_id: 99999 });
  await delegateOpenCard({ card, ...d });
  const detail = JSON.parse(d.calls[0][1].detail);
  assert.equal(detail.project, null);
  assert.equal(detail.projectSource, null);
});

test('卡上已带 project 时不走兜底', async () => {
  const d = deps({ resolveProject: () => { throw new Error('不应被调用'); } });
  await delegateOpenCard({ card: openCard(33), ...d });
  const detail = JSON.parse(d.calls[0][1].detail);
  assert.equal(detail.project, '/demo');
  assert.equal(detail.projectSource, 'card');
});

test('resolveProjectFromRunCwd 取最高 attempt 且拒绝相对路径与不存在目录', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'delegate-project-'));
  const runsDir = path.join(root, 'worker', 'runs');
  for (const [attempt, cwd] of [[1, 'relative/path'], [2, path.join(root, 'gone')], [3, project]]) {
    const dir = path.join(runsDir, `777-${attempt}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${cwd}"}'\n`);
  }
  assert.equal(resolveProjectFromRunCwd(root, { run_id: 777 }), project);
  assert.equal(resolveProjectFromRunCwd(root, { run_id: 778 }), null);
  assert.equal(resolveProjectFromRunCwd(root, {}), null);
  assert.equal(resolveProjectFromRunCwd(null, { run_id: 777 }), null);
  // 内核代建的失败提醒卡（key=run:<id>:failing）不带 run_id，从 key 兜底（2026-12-07 卡 279 空转事故）
  assert.equal(resolveProjectFromRunCwd(root, { key: 'run:777:failing' }), project);
  assert.equal(resolveProjectFromRunCwd(root, { key: 'run:0:failing' }), null);
  assert.equal(resolveProjectFromRunCwd(root, { key: 'run:abc:failing' }), null);
  assert.equal(resolveProjectFromRunCwd(root, { key: 'run:777:failing', run_id: 778 }), null);
});

test('resolveProjectFromRunCwd 从 hub.db 投影按卡号补 run_id（/v1/state 卡片不带 run_id/key 的生产路径）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'delegate-project-'));
  const runDir = path.join(root, 'worker', 'runs', '32853-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${project}"}'\n`);
  // 模拟 hub 投影：卡 299 只有 id + run_id（控制台 /v1/state 的 cardView 产物不含这两个字段之外的线索）。
  execFileSync('/usr/bin/sqlite3', [path.join(root, 'hub.db'),
    "create table projections (collection text, data text);",
    "insert into projections values ('cards', '{\"id\":299,\"run_id\":32853}');",
    "insert into projections values ('cards', '{\"id\":300,\"run_id\":null}');",
    "insert into projections values ('cards', '{\"id\":304,\"run_id\":null,\"key\":\"run:32853:failing\"}');",
    "insert into projections values ('cards', '{\"id\":305,\"run_id\":null,\"key\":\"run:0:failing\"}');"]);
  // 生产路径：卡片只有 id（cardView 输出），run_id/key 均缺 → hub.db 兜底命中。
  assert.equal(resolveProjectFromRunCwd(root, { id: 299 }), project);
  // run_id 为 null 的卡：兜底拿不到编号，维持 null。
  assert.equal(resolveProjectFromRunCwd(root, { id: 300 }), null);
  // run_id 为 null 但投影 key 带 run:<id>: 前缀（内核代建提醒卡的生产形态，2026-12-09 卡 311/run-34667）：从 key 补。
  assert.equal(resolveProjectFromRunCwd(root, { id: 304 }), project);
  // key 前缀编号非法（run:0:）：维持 null。
  assert.equal(resolveProjectFromRunCwd(root, { id: 305 }), null);
  // 库里没这张卡：维持 null。
  assert.equal(resolveProjectFromRunCwd(root, { id: 301 }), null);
  // run_id 在卡上时仍优先直取，不查库。
  assert.equal(resolveProjectFromRunCwd(root, { id: 300, run_id: 32853 }), project);
});

test('resolveProjectFromRunCwd 源 run 为 claude CLI（command 无 cwd JSON）时经 hub.db runs.rule + rules.json 兜底（卡 302 生产路径）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'delegate-project-'));
  const runDir = path.join(root, 'worker', 'runs', '33100-1');
  mkdirSync(runDir, { recursive: true });
  // claude CLI 派发：command 文件里没有 "cwd" JSON（#735 之前的兜底在此处断）。
  writeFileSync(path.join(runDir, 'command-1.sh'), `unset AGENT_AUTOLOOP_COMMAND\nexec '/bin/claude' '-p' 'prompt text'\n`);
  execFileSync('/usr/bin/sqlite3', [path.join(root, 'hub.db'),
    "create table projections (collection text, data text);",
    "create table runs (id integer, rule text);",
    "insert into projections values ('cards', '{\"id\":302,\"run_id\":33100}');",
    "insert into runs values (33100, 'PR返工');"]);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify([{ name: 'PR返工', cwd: project }]));
  assert.equal(resolveProjectFromRunCwd(root, { id: 302 }), project);
  // rules.json 里规则缺失 / cwd 不是绝对路径 / 目录不存在：维持 null，不猜路径。
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify([{ name: 'PR返工', cwd: 'relative/path' }]));
  assert.equal(resolveProjectFromRunCwd(root, { id: 302 }), null);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify([{ name: '别的规则', cwd: project }]));
  assert.equal(resolveProjectFromRunCwd(root, { id: 302 }), null);
});

test('resolveProjectFromRunCwd 没有 worker/runs 目录时仍走 hub.db rule 兜底', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'delegate-root-'));
  const project = mkdtempSync(path.join(tmpdir(), 'delegate-project-'));
  execFileSync('/usr/bin/sqlite3', [path.join(root, 'hub.db'),
    "create table projections (collection text, data text);",
    "create table runs (id integer, rule text);",
    "insert into projections values ('cards', '{\"id\":303,\"run_id\":33101}');",
    "insert into runs values (33101, 'PR返工');"]);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [{ name: 'PR返工', cwd: project }] }));
  assert.equal(resolveProjectFromRunCwd(root, { id: 303 }), project);
});

const delegatedRecord = (cardId, extra = {}) => ({
  cardId, originId: cardId, revision: 1, at: '2026-12-08T01:00:00Z', status: 'delegated',
  result: { event: 30001 },
  event: {
    id: `console:card:${cardId}:delegate:r1`, subject: delegateSubject(cardId), type: 'scheduling.message',
    summary: `卡片退回调度：卡 ${cardId}`,
    detail: JSON.stringify({ kind: 'card.delegate', cardId, originId: cardId, revision: 1, project: '/demo', title: '标题', text: '正文', options: ['继续'] }),
  },
  ...extra,
});

test('settleDelegationsByEvents 取消的轮次经 onCancelled 重派后保持待办并改盯新事件', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:51:delegate:r1', delegatedRecord(51));
  const readEvent = async () => ({ event: 30001, runs: [{ run: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
  const seen = [];
  const onCancelled = async (record, run) => {
    seen.push([record.cardId, run.run]);
    return { retry: { result: { event: 30099 } } };
  };
  const settled = await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-08T02:00:00Z'), { onCancelled });
  assert.deepEqual(settled, [], '重派不是收口');
  assert.deepEqual(seen, [[51, 40001]]);
  const record = store.get('console:card:51:delegate:r1');
  assert.equal(record.status, 'delegated', '重派后仍是待代理决策，不静默消失');
  assert.equal(record.retries, 1);
  assert.equal(record.result.event, 30099, '后续收口改盯重派事件的轮次');
  assert.equal(record.retryOf, 30001);
  assert.match(record.lastCancelReason, /资料缺失/);
  assert.deepEqual(store.listPending().map(r => r.cardId), [51]);
});

test('settleDelegationsByEvents 取消且 onCancelled 判失败时标 failed 浮出，不进 settled', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:52:delegate:r1', delegatedRecord(52, { retries: 2 }));
  const readEvent = async () => ({ event: 30001, runs: [{ run: 40002, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
  const settled = await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-08T02:00:00Z'),
    { onCancelled: async () => ({ fail: '调度项目资料缺失或不一致（已自动重派 2 次仍被取消）' }) });
  assert.deepEqual(settled, []);
  const record = store.get('console:card:52:delegate:r1');
  assert.equal(record.status, 'failed');
  assert.match(record.error, /重派 2 次仍被取消/);
  assert.equal(record.failedByRun, 40002);
  assert.deepEqual(store.listPending(), [], 'failed 不再挂在待办');
  assert.deepEqual(store.listFailed().map(r => r.cardId), [52], 'failed 单独可查，供界面浮出');
});

test('settleDelegationsByEvents 不传 onCancelled 时取消轮次维持原收口行为', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:53:delegate:r1', delegatedRecord(53));
  const readEvent = async () => ({ event: 30001, runs: [{ run: 40003, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: 'x' }] });
  const settled = await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-08T02:00:00Z'));
  assert.deepEqual(settled.map(r => r.cardId), [53]);
  assert.equal(store.get('console:card:53:delegate:r1').settlementOutcome, 'cancelled');
});

test('settleDelegationsByEvents onCancelled 抛错时保持待办，下轮再试', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:54:delegate:r1', delegatedRecord(54));
  const readEvent = async () => ({ event: 30001, runs: [{ run: 40004, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: 'x' }] });
  const settled = await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-08T02:00:00Z'),
    { onCancelled: async () => { throw new Error('hub down'); } });
  assert.deepEqual(settled, []);
  assert.equal(store.get('console:card:54:delegate:r1').status, 'delegated');
});

test('buildDelegateRetryEvent 复用原事件内容、换幂等键并写入重派原因', () => {
  const record = delegatedRecord(55);
  const event = buildDelegateRetryEvent(record, { run: 40005, summary: '调度项目资料缺失或不一致' },
    { now: () => new Date('2026-12-08T02:00:00Z') });
  assert.equal(event.id, 'console:card:55:delegate:r1:retry1');
  assert.equal(event.subject, delegateSubject(55));
  assert.equal(event.type, 'scheduling.message');
  const detail = JSON.parse(event.detail);
  assert.equal(detail.project, '/demo', '原事件已带项目时保留');
  assert.equal(detail.retry.attempt, 1);
  assert.equal(detail.retry.previousEvent, 30001);
  assert.equal(detail.retry.previousRun, 40005);
  assert.match(detail.retry.previousError, /资料缺失/);
  // 第二次重派键位再换，不与第一次冲突
  const second = buildDelegateRetryEvent({ ...record, retries: 1 }, { run: 40006, summary: 'x' }, { now: () => new Date('2026-12-08T03:00:00Z') });
  assert.equal(second.id, 'console:card:55:delegate:r1:retry2');
});

test('buildDelegateRetryEvent 缺项目时走兜底解析，仍无项目则原样保留 null', () => {
  const record = delegatedRecord(56, {
    event: {
      id: 'console:card:56:delegate:r1', subject: delegateSubject(56), type: 'scheduling.message', summary: 's',
      detail: JSON.stringify({ kind: 'card.delegate', cardId: 56, project: null, title: 't', text: 'x', options: [] }),
    },
  });
  const resolved = buildDelegateRetryEvent(record, { run: 1, summary: 'x' }, { resolveProject: card => (card.id === 56 ? '/resolved' : null) });
  assert.equal(JSON.parse(resolved.detail).project, '/resolved');
  assert.equal(JSON.parse(resolved.detail).projectSource, 'run-cwd');
  const unresolved = buildDelegateRetryEvent(record, { run: 1, summary: 'x' }, { resolveProject: () => null });
  assert.equal(JSON.parse(unresolved.detail).project, null, '解析不出不猜路径，由调用方决定不重派');
});

test('buildDelegateRetryEvent 没有原事件内容时返回 null', () => {
  assert.equal(buildDelegateRetryEvent({ cardId: 57, result: { event: 1 } }, { run: 1 }, {}), null);
  assert.equal(buildDelegateRetryEvent(delegatedRecord(58, { event: { id: 'x', detail: '不是JSON' } }), { run: 1 }, {}), null);
});

test('GET /api/delegated-cards 取消的轮次自动重派并继续挂在待代理决策', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:61:delegate:r1', delegatedRecord(61));
  const posted = [];
  const { hub, server, url } = await apiFixture((req, res, body) => {
    if (req.url === '/v1/events/30001') return json(res, { event: 30001, runs: [{ run: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
    if (req.url === '/v1/events' && req.method === 'POST') { posted.push(JSON.parse(body)); return json(res, { event: 30099 }); }
    if (req.url === '/v1/state') return json(res, { runs: [] });
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(posted.length, 1, '取消后轮次自动重派一次');
    assert.equal(posted[0].id, 'console:card:61:delegate:r1:retry1');
    assert.equal(JSON.parse(posted[0].detail).project, '/demo');
    assert.equal(body.cards.length, 1, '重派后仍挂在待代理决策');
    assert.equal(body.failed?.length || 0, 0);
    const record = store.get('console:card:61:delegate:r1');
    assert.equal(record.status, 'delegated');
    assert.equal(record.result.event, 30099);
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/delegated-cards 重派次数用尽后标 failed 并在响应里浮出原因', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:62:delegate:r1', delegatedRecord(62, { retries: 2 }));
  const { hub, server, url } = await apiFixture((req, res) => {
    if (req.url === '/v1/events/30001') return json(res, { event: 30001, runs: [{ run: 40002, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
    if (req.url === '/v1/state') return json(res, { runs: [] });
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(body.cards.length, 0);
    assert.equal(body.failed.length, 1);
    assert.equal(body.failed[0].cardId, 62);
    assert.equal(body.failed[0].failed, true);
    assert.match(body.failed[0].error, /重派 2 次仍被取消/);
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/delegated-cards 项目仍解析不出时不重派，直接 failed 浮出', async () => {
  const store = createCardDelegateStore();
  const record = delegatedRecord(63, {
    event: {
      id: 'console:card:63:delegate:r1', subject: delegateSubject(63), type: 'scheduling.message', summary: 's',
      detail: JSON.stringify({ kind: 'card.delegate', cardId: 63, project: null, title: 't', text: 'x', options: [] }),
    },
  });
  store.set('console:card:63:delegate:r1', record);
  const posted = [];
  const { hub, server, url } = await apiFixture((req, res, body) => {
    if (req.url === '/v1/events/30001') return json(res, { event: 30001, runs: [{ run: 40003, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
    if (req.url === '/v1/events' && req.method === 'POST') { posted.push(JSON.parse(body)); return json(res, { event: 30099 }); }
    if (req.url === '/v1/state') return json(res, { runs: [] });
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(posted.length, 0, '没有项目资料的重派必然同样失败，不空转');
    assert.equal(body.failed.length, 1);
    assert.match(body.failed[0].error, /项目资料仍无法确定/);
  } finally { await close(server); await close(hub.server); }
});

test('renderAttention 把 failed 退回条目渲染成「退回未跑成」并带原因', async () => {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  const { renderAttention } = await import('../public/views.mjs');
  const text = renderAttention({ runs: [], cards: [] }, [], {}, [], [
    { cardId: 62, revision: 1, at: '2026-12-08T01:00:00Z', failed: true, error: '调度项目资料缺失或不一致（已自动重派 2 次仍被取消）' },
    { cardId: 61, revision: 1, at: '2026-12-08T02:00:00Z' },
  ]).map(node => dom.textOf(node)).join('\n');
  assert.match(text, /退回未跑成，需要处理/);
  assert.match(text, /已自动重派 2 次仍被取消/);
  assert.match(text, /已退回调度，等待代理结论/, '正常待办条目不受影响');
});

test('重派后旧式 settleDelegations 不被同 subject 的旧取消轮次收口（审阅 F1 回归）', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:71:delegate:r1', delegatedRecord(71));
  const readEvent = async () => ({ event: 30001, runs: [{ run: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
  await settleDelegationsByEvents(store, readEvent, () => new Date('2026-12-08T02:00:00Z'),
    { onCancelled: async () => ({ retry: { result: { event: 30099 } } }) });
  const record = store.get('console:card:71:delegate:r1');
  assert.equal(record.status, 'delegated');
  assert.equal(record.at, '2026-12-08T02:00:00.000Z', '重派后 at 更新为重派时间，旧轮次不再满足 finishedAt >= at');
  assert.equal(record.firstAt, '2026-12-08T01:00:00Z', '首次退回时间保留');
  // 旧式收口路径：/v1/state 里同 subject 的旧 cancelled 轮次不得收口重派中的记录
  const state = { runs: [{ id: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', events: [{ subject: delegateSubject(71) }] }] };
  const settled = settleDelegations(store, state);
  assert.deepEqual(settled, [], '重派中的记录不被旧取消轮次收口');
  assert.equal(store.get('console:card:71:delegate:r1').status, 'delegated');
  // 新轮次结束后（finishedAt 晚于重派时间）两条收口路径都能正常收口
  const doneState = { runs: [{ id: 40099, state: 'done', finishedAt: '2026-12-08T02:30:00Z', events: [{ subject: delegateSubject(71) }] }] };
  assert.deepEqual(settleDelegations(store, doneState).map(r => r.cardId), [71]);
});

test('GET /api/delegated-cards 重派后 /v1/state 含同 subject 旧取消轮次也不收口（审阅 F1 回归）', async () => {
  const store = createCardDelegateStore();
  store.set('console:card:72:delegate:r1', delegatedRecord(72));
  const posted = [];
  const { hub, server, url } = await apiFixture((req, res, body) => {
    if (req.url === '/v1/events/30001') return json(res, { event: 30001, runs: [{ run: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', summary: '调度项目资料缺失或不一致' }] });
    if (req.url === '/v1/events' && req.method === 'POST') { posted.push(JSON.parse(body)); return json(res, { event: 30099 }); }
    if (req.url === '/v1/state') return json(res, { runs: [{ id: 40001, state: 'cancelled', finishedAt: '2026-12-08T01:05:00Z', events: [{ subject: delegateSubject(72) }] }] });
    return json(res, {}, 404);
  }, store);
  try {
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(posted.length, 1);
    assert.equal(body.cards.length, 1, '重派后记录仍挂在待代理决策，不被旧式收口覆盖');
    assert.equal(body.failed?.length || 0, 0);
    assert.equal(store.get('console:card:72:delegate:r1').status, 'delegated');
  } finally { await close(server); await close(hub.server); }
});

test('源会话存档回溯：按 scheduling:<UUID> 只读回查 console-sessions/<uuid>.workspace.json 与 <uuid>.json 还原合法已登记项目', async t => {
  const { resolveDelegateProject } = await import('../src/card-delegate.mjs');
  const { runSchedActions } = await import('../src/sched-action.mjs');
  const base = mkdtempSync(path.join(tmpdir(), 'card-delegate-sess-'));
  t.after(() => { try { execFileSync('rm', ['-rf', base]); } catch { /* ignore */ } });

  const root = path.join(base, 'home');
  const projectsRoot = path.join(base, 'projects');
  const projectA = path.join(projectsRoot, 'alpha-repo');
  const projectB = path.join(projectsRoot, 'beta-repo');
  const consoleDir = path.join(base, 'console-install');
  for (const repo of [projectA, projectB, consoleDir]) {
    mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  }
  mkdirSync(path.join(consoleDir, 'src'), { recursive: true });
  writeFileSync(path.join(consoleDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.3.1' }));
  writeFileSync(path.join(consoleDir, 'src', 'server.mjs'), '// console\n');

  mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: 'http://127.0.0.1:9',
    owner: 'owner-k',
    source: { name: 'local', key: 'source-k' },
    projectRoots: [projectsRoot],
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: {} },
    agents: { 'sched-action': { use: 'command', worker: 'local', command: [process.execPath, path.join(consoleDir, 'scripts', 'sched-action.mjs')] } },
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord', cwd: consoleDir },
      { name: '调度动作执行', when: { source: 'local', types: ['sched.command'] }, to: 'sched-action', cwd: consoleDir },
    ],
  }));

  const uuidWs = '076ea445-c693-4f19-bccd-634331753e2e';
  const uuidMain = 'e48d8a21-6b47-46f6-b36e-bdb623ca1469';
  writeFileSync(path.join(root, 'console-sessions', `${uuidWs}.workspace.json`), JSON.stringify({ project: projectA, cwd: projectA }));
  writeFileSync(path.join(root, 'console-sessions', `${uuidMain}.json`), JSON.stringify({ id: uuidMain, project: projectB }));

  // 1) 从 card.lane = scheduling:<UUID> 回溯 .workspace.json
  const r1 = resolveDelegateProject(root, {
    id: 811,
    state: 'open',
    rule: '调度会话执行',
    lane: `scheduling:${uuidWs}`,
    title: '是否继续？',
  });
  assert.equal(r1.projectSource, 'session-archive');
  assert.equal(path.basename(r1.project), 'alpha-repo');

  // 2) 从 hub.db 投影 thread / 源 run 事件 subject = scheduling:<UUID> 回溯 <uuid>.json
  const runDir = path.join(root, 'worker', 'runs', '51001-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'context.json'), JSON.stringify({
    events: [{ id: 'ev-51001', type: 'scheduling.message', subject: `scheduling:${uuidMain}`, detail: '{}' }],
  }));
  execFileSync('/usr/bin/sqlite3', [path.join(root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    `insert into projections values ('cards', '${JSON.stringify({ id: 812, run_id: 51001, rule: '调度会话执行' })}');`,
    "insert into runs values (51001, '调度会话执行');",
  ]);
  const r2 = resolveDelegateProject(root, { id: 812, state: 'open', title: '是否继续？' });
  assert.equal(r2.projectSource, 'session-archive');
  assert.equal(path.basename(r2.project), 'beta-repo');

  // 3) 确属无关联业务项目的控制面维护卡片：返回 control-plane-maintenance，delegateOpenCard 投递 sched.command 并结案，sched-action 只读核查
  const maintCard = {
    id: 813,
    state: 'open',
    rule: '调度会话执行',
    project: '未识别',
    title: '明天公司有人后，能否把远端算力主机的隧道服务恢复？',
    text: '远端算力主机未连上中转服务器。',
    options: ['已恢复继续部署', '暂时停止本次部署'],
  };
  const r3 = resolveDelegateProject(root, maintCard);
  assert.equal(r3.project, null);
  assert.equal(r3.projectSource, 'control-plane-maintenance');
  assert.equal(r3.controlPlaneMaintenance, true);
  assert.equal(r3.projectLabel, '控制台本机维护');
  assert.equal(r3.reason, null);

  // Hub 投递失败时保持原卡 open fail-closed（不调用 resolveCard）
  const ledgerFile = path.join(root, 'card-delegates.json');
  const store = createCardDelegateStore({ file: ledgerFile });
  let resolveCount = 0;
  await assert.rejects(
    () => delegateOpenCard({
      card: maintCard,
      root,
      store,
      postEvent: async () => { throw new Error('hub unavailable'); },
      resolveCard: async () => { resolveCount += 1; },
    }),
    /hub unavailable/,
  );
  assert.equal(resolveCount, 0, 'Hub 拒收退回事件时原卡必须保持 open，绝不结案');

  // Hub 接收成功后：投递 type=sched.command（detail.kind=card.delegate.control-plane），绝不发 scheduling.message，随后结案并交由 sched-action 只读核查
  const posted = [];
  const resolved = [];
  const delegated = await delegateOpenCard({
    card: maintCard,
    root,
    store,
    postEvent: async ev => { posted.push(ev); return { event: 70001 }; },
    resolveCard: async (id, reason) => { resolved.push([id, reason]); return { ok: true }; },
  });
  assert.equal(delegated.ok, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'sched.command', '无项目控制面维护卡绝不投递 scheduling.message 触发 console-acp-worker');
  assert.equal(posted[0].subject, delegateSubject(813));
  const detail = JSON.parse(posted[0].detail);
  assert.equal(detail.kind, 'card.delegate.control-plane');
  assert.equal(detail.cardId, 813);
  assert.equal(detail.originId, '813');
  assert.equal(detail.readOnlyMaintenance, true);
  assert.deepEqual(resolved, [[813, DELEGATE_REASON]]);

  // src/sched-action.mjs 无模型接收该 sched.command，只读核查运行状态并收口 card-delegates.json
  const hubReads = [];
  const actionOut = await runSchedActions({
    context: { events: [posted[0]] },
    root,
    rules: [],
    hub: async (pathname, opts) => {
      hubReads.push([pathname, opts?.method || 'GET']);
      return { agents: [{ id: 'coord', online: true }], cards: [], runs: [] };
    },
  });
  assert.equal(actionOut.processed, 1);
  assert.equal(actionOut.failed.length, 0);
  assert.equal(actionOut.results[0].ok, true);
  assert.equal(actionOut.results[0].result.readOnlyMaintenance, true);
  assert.equal(actionOut.results[0].result.projectLabel, '控制台本机维护');
  assert.ok(hubReads.every(([, method]) => method === 'GET'), '控制面接收器只能只读查询 Hub 状态');
  assert.equal(store.get(delegateEventId(813, 1))?.status, 'settled', '跨进程 sched-action 落盘后原内存 store 读取应感知最新 settled 状态');
  store.set(delegateEventId(814, 1), { cardId: 814, originId: '814', revision: 1, at: '2026-12-17T05:00:00Z', status: 'delegated' });
  assert.equal(createCardDelegateStore({ file: ledgerFile }).get(delegateEventId(813, 1))?.status, 'settled', '原内存 store 后续写盘不得覆盖 sched-action 已收口记录');
});
