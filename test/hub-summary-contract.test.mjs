import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHubSnapshot, mapHubSummaryToState } from '../src/hub-snapshot.mjs';
import { resetHubStateCache } from '../src/hub.mjs';
import { fakeHub, json, close } from './helpers.mjs';

function makeRoot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-summary-contract-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeSummary(overrides = {}) {
  return {
    version: 1,
    seq: 42,
    now: '2026-12-19T16:00:00.000Z',
    timezone: 'Asia/Shanghai',
    totals: { running: 1, queued: 1, retrying: 1, unknown: 0, done: 2, doneToday: 1, nothing: 0, attention: 1, usage: { input: 100, output: 20, cost: 0.3 } },
    spending: { today: { rounds: 1, tokens: 120, cached: 0, cost: 0.3, missingTokens: 0, missingCost: 0 }, week: { rounds: 2, tokens: 240, cached: 0, cost: 0.6, missingTokens: 0, missingCost: 0 } },
    rules: [{ id: '开发', name: '开发', group: 'dev', tags: ['v6'], agent: 'a1', source: 'app', types: ['task.*'], every: null, next: null, totals: { running: 1, queued: 1, retrying: 1, unknown: 0, done: 2, doneToday: 1, nothing: 0, usage: { input: 100, output: 20, cost: 0.3 } }, paused: null, skippedAt: null }],
    agents: [{ id: 'a1', name: '助手', use: 'command', worker: 'w1', seenAt: null, online: false, totals: { running: 1, queued: 1, retrying: 1, unknown: 0, done: 2, doneToday: 1, nothing: 0, usage: { input: 100, output: 20, cost: 0.3 } }, limited: null }],
    channels: [],
    sources: [{ id: 'app', name: '应用', events: 9 }],
    activeRuns: [
      { id: 12, rule: '开发', agent: 'a1', state: 'claimed', attempts: 0, tags: ['v6'], summary: '', error: '', events: [], eventCount: 1 },
      { id: 11, rule: '开发', agent: 'a1', state: 'queued', attempts: 1, tags: ['v6'], summary: '', error: 'retry', events: [], eventCount: 1 },
    ],
    recentRuns: [
      { id: 10, rule: '开发', agent: 'a1', state: 'done', attempts: 0, tags: ['v6'], summary: 'done', error: '', events: [], eventCount: 1 },
    ],
    cards: [{ id: 5, kind: 'ask', title: '确认', state: 'open', rule: '开发', tags: ['v6'], lane: '', about: '' }],
    recentCards: [{ id: 4, kind: 'notice', title: '已处理', state: 'closed', rule: '开发', tags: ['v6'], lane: '', about: '' }],
    timers: [{ rule: '开发', lane: '#1', key: 'check', about: '复查', at: '2026-12-20T01:00:00.000Z' }],
    pauses: [],
    skipped: [],
    elsewhere: [],
    blocked: [],
    unrouted: [],
    hasMore: false,
    nextBefore: null,
    ...overrides,
  };
}

test('摘要接口字段映射与 /v1/state 一致：rules→lines、activeRuns+recentRuns 合并去重按 id 倒序', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const summary = makeSummary();
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/plugins/summary') return json(res, summary);
    return json(res, { error: 'unexpected /v1/state call' }, 500);
  });
  t.after(() => close(hub.server));

  const snapshot = createHubSnapshot({ config: { hubUrl: hub.url, ownerKey: 'owner-k', root }, intervalMs: 30_000 });
  t.after(() => snapshot.stop());
  await snapshot.start();

  assert.deepEqual(hub.requests.map(r => r.url), ['/v1/plugins/summary']);
  const view = await snapshot.readSnapshot();
  assert.equal(view.stale, false);
  assert.equal(view.state.seq, 42);
  assert.deepEqual(view.state.lines, summary.rules);
  assert.deepEqual(view.state.runs.map(r => r.id), [12, 11, 10]);
  assert.equal(view.state.totals.done, 2);
  assert.equal(view.state.sources[0].events, 9);
  assert.equal(view.state.cards[0].id, 5);
  assert.equal(snapshot.meta().transport, 'summary');

  const direct = mapHubSummaryToState(summary);
  assert.deepEqual(Object.keys(direct).sort(), [
    'agents', 'blocked', 'cards', 'channels', 'elsewhere', 'hasMore', 'lines', 'nextBefore', 'now',
    'pauses', 'recentCards', 'runs', 'seq', 'skipped', 'sources', 'spending', 'timers', 'timezone', 'totals', 'unrouted',
  ].sort());
});

test('插件未安装（404）或返回异常（500 / 字段缺失 / 版本不符）时自动回退 /v1/state，不影响快照可用性', async t => {
  for (const [label, pluginResponse] of [
    ['404 未安装', (res) => json(res, { error: '没有这个地址' }, 404)],
    ['500 插件异常', (res) => json(res, { error: 'plugin boom' }, 500)],
    ['空对象缺字段', (res) => json(res, {})],
    ['版本不兼容', (res) => json(res, makeSummary({ version: 99 }))],
    ['轮次字段损坏', (res) => json(res, makeSummary({ activeRuns: [{ id: 'bad' }] }))],
  ]) {
    resetHubStateCache();
    const root = makeRoot(t);
    const statePayload = { seq: 7, now: '2026-12-19T16:00:00.000Z', timezone: 'Asia/Shanghai', totals: { running: 0 }, runs: [], cards: [], lines: [], sources: [], spending: {} };
    const hub = await fakeHub((req, res) => {
      if (req.url === '/v1/plugins/summary') return pluginResponse(res);
      if (req.url === '/v1/state') return json(res, statePayload);
      return json(res, { error: 'not found' }, 404);
    });
    try {
      const snapshot = createHubSnapshot({ config: { hubUrl: hub.url, ownerKey: 'owner-k', root }, intervalMs: 30_000 });
      t.after(() => snapshot.stop());
      await snapshot.start();
      const view = await snapshot.readSnapshot();
      assert.equal(view.state.seq, 7, label);
      assert.equal(view.error, null, label);
      assert.equal(snapshot.meta().transport, 'state', label);
      assert.deepEqual(hub.requests.map(r => r.url), ['/v1/plugins/summary', '/v1/state'], label);
    } finally {
      await close(hub.server);
    }
  }
});

test('热插拔生效：先前 404 回退全量，插件装上后下一轮自动切到摘要，无需重启', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  let installed = false;
  const statePayload = { seq: 1, now: '2026-12-19T16:00:00.000Z', timezone: 'Asia/Shanghai', totals: { running: 0 }, runs: [], cards: [], lines: [], sources: [], spending: {} };
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/plugins/summary') return installed ? json(res, makeSummary({ seq: 8 })) : json(res, { error: '没有这个地址' }, 404);
    return json(res, statePayload);
  });
  t.after(() => close(hub.server));

  const snapshot = createHubSnapshot({ config: { hubUrl: hub.url, ownerKey: 'owner-k', root }, intervalMs: 30_000 });
  t.after(() => snapshot.stop());
  await snapshot.start();
  assert.equal((await snapshot.readSnapshot()).state.seq, 1);
  assert.equal(snapshot.meta().transport, 'state');

  installed = true;
  await hubRequestWrite(hub.url);
  await snapshot.start();
  assert.equal((await snapshot.readSnapshot()).state.seq, 8);
  assert.equal(snapshot.meta().transport, 'summary');
});

async function hubRequestWrite(url) {
  const { hubRequest } = await import('../src/hub.mjs');
  await hubRequest({ hubUrl: url, ownerKey: 'owner-k' }, '/v1/cards/1/resolve', { method: 'POST', body: '{}' });
}
