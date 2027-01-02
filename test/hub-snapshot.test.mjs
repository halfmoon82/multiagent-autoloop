import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHubSnapshot, readSnapshotFile, HUB_SNAPSHOT_STATE_READ_TIMEOUT_MS } from '../src/hub-snapshot.mjs';
import { hubRequest, resetHubStateCache } from '../src/hub.mjs';
import { createUsageRunsReader, createHubCardReaders } from '../src/hub-usage-db.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function makeRoot(t, prefix = 'hub-snap-') {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function makeHubDb(root, cards = []) {
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE IF NOT EXISTS projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  const put = db.prepare('INSERT OR REPLACE INTO projections(collection,key,data) VALUES(?,?,?)');
  for (const card of cards) put.run('cards', String(card.id), JSON.stringify(card));
  db.close();
}

function manualScheduler() {
  let clock = Date.now();
  let pending = null;
  return {
    now: () => clock,
    setTimer: (fn, ms) => { pending = { fn, ms, at: clock + ms }; return { unref() {} }; },
    clearTimer: () => { pending = null; },
    async advance(ms) {
      const target = clock + ms;
      while (pending && pending.at <= target) {
        const next = pending;
        pending = null;
        clock = next.at;
        await next.fn();
        await new Promise(resolve => setImmediate(resolve));
      }
      clock = target;
    },
  };
}

test('10 个并发前端 × 60 秒固定周期：中台只收到 2 次 /v1/state，热读不随前端数放大', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const scheduler = manualScheduler();
  const hub = await fakeHub((req, res) => json(res, { seq: 1, runs: [], cards: [], lines: [], spending: {} }));
  t.after(() => close(hub.server));
  const snapshot = createHubSnapshot({
    config: { hubUrl: hub.url, ownerKey: 'owner-k', root },
    intervalMs: 30_000,
    readState: cfg => hubRequest(cfg, '/v1/state', { cacheMs: 0 }),
    ...scheduler,
  });
  t.after(() => snapshot.stop());

  await snapshot.start();
  assert.equal(hub.requests.length, 1);
  await Promise.all(Array.from({ length: 10 }, async () => {
    for (let i = 0; i < 30; i += 1) {
      const view = await snapshot.readSnapshot();
      assert.equal(view.state.seq, 1);
      assert.equal(view.stale, false);
    }
  }));
  await scheduler.advance(29_000);
  assert.equal(hub.requests.length, 1, '30 秒周期未到不重复读中台');
  await scheduler.advance(30_999);
  await snapshot.readSnapshot();
  assert.equal(hub.requests.length, 2, '60 秒内第 2 次周期读取完成');
  assert.equal(snapshot.meta().stateReads10m, 2);
});

test('慢读在途不叠加，写请求推进写代际后立即调度刷新', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  let release;
  let seq = 1;
  const hub = await fakeHub(async (req, res) => {
    if (req.method === 'POST') { seq += 1; return json(res, { ok: true }); }
    if (!release) return json(res, { seq, runs: [], cards: [] });
    const gate = release; release = null;
    await gate.promise;
    return json(res, { seq, runs: [], cards: [] });
  });
  t.after(() => close(hub.server));
  const snapshot = createHubSnapshot({ config: { hubUrl: hub.url, ownerKey: 'owner-k', root }, intervalMs: 10 });
  t.after(() => snapshot.stop());
  await snapshot.start();
  assert.equal(hub.requests.filter(r => r.url === '/v1/state').length, 1);

  let active = 0;
  let maxActive = 0;
  snapshot.stop();
  const slow = createHubSnapshot({
    config: { hubUrl: hub.url, ownerKey: 'owner-k', root },
    intervalMs: 15,
    readState: async cfg => {
      active += 1; maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 45));
      active -= 1;
      return hubRequest(cfg, '/v1/state', { source: 'hub-snapshot' });
    },
  });
  t.after(() => slow.stop());
  slow.start();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(maxActive, 1, '单请求在途不叠加');
  slow.stop();

  const config = { hubUrl: hub.url, ownerKey: 'owner-k', root };
  await snapshot.start();
  const before = (await snapshot.readSnapshot()).state.seq;
  await hubRequest(config, '/v1/cards/1/resolve', { method: 'POST', body: '{}' });
  const after = await snapshot.readSnapshot();
  assert.equal(after.state.seq, before + 1, '写后读取命中失效并拿到新状态');
});

test('失败指数退避，保留上一份成功快照并按 120s/300s 阈值标 stale', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const scheduler = manualScheduler();
  let broken = false;
  const hub = await fakeHub((req, res) => {
    if (broken) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"hub-down"}'); }
    return json(res, { seq: 7, runs: [{ id: 1 }], cards: [] });
  });
  t.after(() => close(hub.server));
  const snapshot = createHubSnapshot({
    config: { hubUrl: hub.url, ownerKey: 'owner-k', root },
    intervalMs: 30_000,
    readState: cfg => hubRequest(cfg, '/v1/state', { cacheMs: 0 }),
    ...scheduler,
  });
  t.after(() => snapshot.stop());
  await snapshot.start();
  broken = true;
  await scheduler.advance(30_000);
  await snapshot.readSnapshot();
  let view = await snapshot.readSnapshot();
  assert.equal(view.state.seq, 7);
  assert.equal(view.error, 'hub-down');
  assert.equal(view.stale, false, '120 秒内的短暂失败不把旧数据误判为 stale');
  assert.equal(snapshot.meta().lastError, 'hub-down');

  // 退避 60s 后再次失败（累计 90s），再退避 120s 后（累计 210s > 120s）仍返回旧快照但 stale=true。
  await scheduler.advance(59_000);
  assert.equal(hub.requests.length, 2, '首次失败后 60 秒内不立即重试');
  await scheduler.advance(2_000);
  await snapshot.readSnapshot();
  assert.equal(hub.requests.length, 3);
  await scheduler.advance(121_000);
  await snapshot.readSnapshot();
  assert.equal(hub.requests.length, 4, '退避间隔按指数增长');
  view = await snapshot.readSnapshot();
  assert.equal(view.state.seq, 7);
  assert.equal(view.stale, true, '失败且快照年龄超过 120 秒标记 stale');

  broken = false;
  await scheduler.advance(240_000);
  await snapshot.readSnapshot();
  assert.equal((await snapshot.readSnapshot()).stale, false, '恢复成功后清除 stale 与错误');
});

test('中台故障时前端请求反复 start() 不越过退避：有旧快照与无快照两种情况都不连打 /v1/state', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const scheduler = manualScheduler();
  let broken = false;
  const hub = await fakeHub((req, res) => {
    if (broken) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"hub-down"}'); }
    return json(res, { seq: 3, runs: [], cards: [] });
  });
  t.after(() => close(hub.server));
  const config = { hubUrl: hub.url, ownerKey: 'owner-k', root };
  const readState = cfg => hubRequest(cfg, '/v1/state', { cacheMs: 0 });
  const snapshot = createHubSnapshot({ config, intervalMs: 30_000, readState, ...scheduler });
  t.after(() => snapshot.stop());
  await snapshot.start();
  broken = true;
  await scheduler.advance(30_000);
  assert.equal(hub.requests.length, 2);
  for (let i = 0; i < 10; i += 1) await snapshot.start();
  assert.equal(hub.requests.length, 2, '退避窗口内前端请求不触发额外中台读取');
  assert.equal((await snapshot.readSnapshot()).state.seq, 3, '仍返回上一份成功快照');

  const coldRoot = makeRoot(t, 'hub-snap-cold-');
  const cold = createHubSnapshot({ config: { ...config, root: coldRoot }, intervalMs: 30_000, readState, ...manualScheduler() });
  t.after(() => cold.stop());
  const before = hub.requests.length;
  await cold.start();
  for (let i = 0; i < 10; i += 1) await cold.start();
  assert.equal(hub.requests.length, before + 1, '无快照且中台故障时也按退避，不随前端轮询连打');
  await assert.rejects(Promise.resolve().then(() => cold.readSnapshot()), /hub-down/);
});

test('磁盘快照原子写入 0600，重启先载磁盘快照；readSnapshotFile 遵守 maxAgeMs 与副本隔离', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const hub = await fakeHub((req, res) => json(res, { seq: 3, nested: { items: [1] }, runs: [], cards: [] }));
  t.after(() => close(hub.server));
  const config = { hubUrl: hub.url, ownerKey: 'owner-k', root };
  const first = createHubSnapshot({ config, intervalMs: 30_000 });
  await first.start();
  first.stop();
  const file = path.join(root, 'state', 'hub-snapshot.json');
  assert.equal(statSync(file).mode & 0o777, 0o600, '磁盘快照权限必须是 0600');

  const view = await first.readSnapshot();
  view.state.nested.items.push(999);
  const fromFile = readSnapshotFile(root);
  assert.deepEqual(fromFile.state.nested.items, [1], '篡改内存副本不影响磁盘快照');

  const offline = createHubSnapshot({ config: { hubUrl: 'http://127.0.0.1:1', ownerKey: 'owner-k', root }, intervalMs: 30_000 });
  t.after(() => offline.stop());
  await offline.start();
  const restored = await offline.readSnapshot();
  assert.equal(restored.state.seq, 3, '中台不可达时重启仍从磁盘快照恢复总览');
  restored.state.nested.items.push(42);
  assert.deepEqual((await offline.readSnapshot()).state.nested.items, [1], 'readSnapshot 每次返回独立 structuredClone');
  assert.deepEqual(readSnapshotFile(root, { maxAgeMs: 1, now: Date.now() + 10_000 }), null);
  assert.deepEqual(readSnapshotFile(root, { maxAgeMs: 1, fallback: { state: { seq: 0 } }, now: Date.now() + 10_000 }), { state: { seq: 0 } });
});

test('本地库 readCards / readRecentCards(20) / readRunsByIds 与 rules.json tags 契约一致，库不可读显式抛错', async t => {
  const root = makeRoot(t);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    rules: [
      { name: 'V6开发', tags: ['v6', 'app'] },
      { name: '无标签规则' },
    ],
    agents: {},
  }));
  const cards = Array.from({ length: 25 }, (_, i) => ({
    id: i + 1,
    state: i < 2 ? 'open' : 'done',
    title: `卡片 ${i + 1}`,
    rule: i % 2 === 0 ? 'V6开发' : '已删除规则',
  }));
  makeHubDb(root, cards);
  const readers = createHubCardReaders(root, { rulesFile: path.join(root, 'rules.json') });
  const open = await readers.readCards();
  assert.deepEqual(open.map(c => c.id), [2, 1]);
  assert.deepEqual(open.find(c => c.id === 1).tags, ['v6', 'app']);
  const recent = await readers.readRecentCards();
  assert.equal(recent.length, 20);
  assert.deepEqual(recent.map(c => c.id), [25, 24, 23, 22, 21, 20, 19, 18, 17, 16, 15, 14, 13, 12, 11, 10, 9, 8, 7, 6]);
  assert.deepEqual(recent.find(c => c.id === 24).tags, [], '规则已删除或没写标签时为空数组');
  recent[0].tags.push('mutated');
  assert.deepEqual((await readers.readRecentCards(1))[0].tags, ['v6', 'app'], '卡片副本防篡改');

  const runReader = createUsageRunsReader(root);
  assert.deepEqual(await runReader.byIds([1, 2]), [], 'byIds 在主干不可达问题修复后可用');
  assert.deepEqual(await runReader.readRunsByIds([2, 1]), []);

  const brokenRoot = makeRoot(t, 'hub-snap-bad-');
  await assert.rejects(createHubCardReaders(brokenRoot).readCards(), error => error.code === 'USAGE_DB_UNREADABLE');
});

test('/api/state 返回预计算结果 + 本地卡片覆盖，库故障退回快照并标 stale；/api/hub-snapshot/meta 与 HUB_SNAPSHOT_ENABLED=0 回退', async t => {
  resetHubStateCache();
  const root = makeRoot(t);
  const nowIso = new Date().toISOString();
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [{ name: 'V6开发', tags: ['v6'] }], agents: {} }));
  makeHubDb(root, [
    { id: 11, state: 'open', title: '本地最新待办', rule: 'V6开发' },
    { id: 10, state: 'done', title: '本地已办', rule: 'V6开发', answer: 'ok' },
  ]);
  const run = { id: 1, rule: 'V6开发', agent: 'codex', state: 'done', createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 100, output: 20, cost: 0.5 } };
  const claimedRun = { id: 2, rule: 'V6开发', agent: 'codex', state: 'claimed', createdAt: nowIso, claimedAt: nowIso };
  const queuedRun = { id: 3, rule: 'V6开发', agent: 'codex', state: 'queued', createdAt: nowIso };
  const lines = [{ name: 'V6开发', paused: null, totals: { running: 0, queued: 0, retrying: 0 } }];
  const hub = await fakeHub((req, res) => {
    if (req.url.endsWith('/pause')) { lines[0].paused = { reason: '写后立即可见' }; return json(res, { changed: true }); }
    return json(res, { seq: 5, runs: [run, claimedRun, queuedRun], cards: [{ id: 11, state: 'open', title: '快照旧待办', rule: 'V6开发' }], recentCards: [], lines, spending: {} });
  });
  t.after(() => close(hub.server));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), workerCapacity: 2, sessionPlugins: false }, false);
  t.after(() => close(server));
  const url = await listen(server);

  const res = await fetch(`${url}/api/state`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.seq, 5);
  assert.equal(body.cards[0].title, '本地最新待办', '开放卡片用本地库实时结果覆盖快照');
  assert.equal(body.cards[0].tags[0], 'v6');
  assert.equal(body.recentCards.length, 1);
  assert.equal(body.recentCards[0].id, 10);
  assert.equal(body.spending.today.rounds, 1, '今日结算在快照每轮计算中预计算');
  assert.deepEqual(body.capacityStatus, {
    running: 1,
    queued: 1,
    configuredCapacity: 2,
    dispatchable: null,
    waitingReason: 'unverified',
    emptySlotReason: 'lane-busy',
    reasonCounts: { 'lane-busy': 1 },
  }, '预计算快照也必须携带容量事实，不能在快照路径遗漏');
  assert.equal(res.headers.get('x-nomoto-state-stale'), null);

  const cached = await fetch(`${url}/api/state`, { headers: { 'if-none-match': res.headers.get('etag') } });
  assert.equal(cached.status, 304);

  const meta = await fetch(`${url}/api/hub-snapshot/meta`).then(r => r.json());
  assert.equal(meta.enabled, true);
  assert.equal(meta.stateReads10m, 1);
  assert.equal(meta.source, 'memory');

  // 本地库不可读时退回快照卡片并标 stale，不把空列表冒充无卡片。
  const badRoot = makeRoot(t, 'hub-snap-unreadable-');
  writeFileSync(path.join(badRoot, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  mkdirSync(path.join(badRoot, 'hub.db'));
  const badServer = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: badRoot, sessionPlugins: false }, false);
  t.after(() => close(badServer));
  const badUrl = await listen(badServer);
  const degraded = await fetch(`${badUrl}/api/state`);
  // 本地卡片降级只标 cardsStale，不占用全局 x-nomoto-state-stale（否则前端会冻结整份快照，写后 UI 不更新）。
  assert.equal(degraded.headers.get('x-nomoto-state-stale'), null);
  const degradedBody = await degraded.json();
  assert.equal(degradedBody.cards[0].title, '快照旧待办');
  assert.equal(degradedBody.cardsStale, true);
  const pauseRes = await fetch(`${badUrl}/api/rules/V6开发/pause`, { method: 'POST', headers: { origin: badUrl, 'x-console-request': '1', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(pauseRes.status, 200);
  const afterWrite = await fetch(`${badUrl}/api/state`).then(r => r.json());
  assert.equal(afterWrite.cardsStale, true);
  assert.equal(afterWrite.lines[0].paused.reason, '写后立即可见', '本地卡片降级不阻断中台写后状态刷新');
  const prev = process.env.HUB_SNAPSHOT_ENABLED;
  process.env.HUB_SNAPSHOT_ENABLED = '0';
  t.after(() => { if (prev === undefined) delete process.env.HUB_SNAPSHOT_ENABLED; else process.env.HUB_SNAPSHOT_ENABLED = prev; });
  const legacyRoot = makeRoot(t, 'hub-snap-legacy-');
  const legacyServer = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: legacyRoot, sessionPlugins: false }, false);
  t.after(() => close(legacyServer));
  const legacyUrl = await listen(legacyServer);
  const legacy = await legacyUrl && await fetch(`${legacyUrl}/api/state`).then(r => r.json());
  assert.equal(legacy.seq, 5);
  assert.equal(existsSync(path.join(legacyRoot, 'state', 'hub-snapshot.json')), false, '回退开关关闭快照落盘');
  const legacyMeta = await fetch(`${legacyUrl}/api/hub-snapshot/meta`).then(r => r.json());
  assert.equal(legacyMeta.enabled, false);
});

test('写后刷新预计算在途时 /api/state 等待本轮预计算完成，不短暂退回未投影 runs 与 incomplete 费用', async t => {
  resetHubStateCache();
  const root = makeRoot(t, 'hub-snap-precompute-');
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  makeHubDb(root, []);
  const nowIso = new Date().toISOString();
  const run = { id: 1, rule: 'V6开发', agent: 'codex', state: 'done', createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 10, output: 5 } };
  const hub = await fakeHub((req, res) => {
    if (req.method === 'POST') return json(res, { ok: true });
    return json(res, { seq: 1, runs: [run], cards: [], lines: [], spending: {} });
  });
  t.after(() => close(hub.server));
  const gate = Promise.withResolvers();
  const secondStarted = Promise.withResolvers();
  let calls = 0;
  const usageProjector = {
    async project(input) {
      calls += 1;
      if (calls === 2) { secondStarted.resolve(); await gate.promise; }
      return { frontRuns: input.front.map(item => ({ ...item, projected: true })), todayRuns: input.front };
    },
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), usageProjector, sessionPlugins: false }, false);
  t.after(() => close(server));
  const url = await listen(server);

  const first = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(first.runs[0].projected, true);
  assert.equal(first.spending.today.rounds, 1);
  assert.notEqual(first.spending.today.incomplete, true);

  await hubRequest({ hubUrl: hub.url, ownerKey: 'owner-k' }, '/v1/cards/1/resolve', { method: 'POST', body: '{}' });
  const refreshing = fetch(`${url}/api/state`).then(r => r.json());
  await secondStarted.promise;
  const concurrentPromise = fetch(`${url}/api/state`).then(r => r.json());
  await new Promise(resolve => setTimeout(resolve, 50));
  gate.resolve();
  const [after, concurrent] = await Promise.all([refreshing, concurrentPromise]);
  assert.equal(after.runs[0].projected, true);
  assert.equal(concurrent.runs[0].projected, true, '预计算在途时不得把未投影的原始 runs 当成新快照返回');
  assert.equal(concurrent.spending.today.rounds, 1, '预计算在途时不得返回空 todayRuns 凑出的 0 轮');
  assert.notEqual(concurrent.spending.today.incomplete, true, '预计算在途时不得短暂误报今日费用未对账');
});

test('控制台启动时 hub.db 尚未生成，后续生成后自动恢复本地实时卡片，无需重启控制台', async t => {
  resetHubStateCache();
  const root = makeRoot(t, 'hub-snap-late-db-');
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  const hub = await fakeHub((req, res) => json(res, {
    seq: 1, runs: [], cards: [{ id: 1, state: 'open', title: '快照卡片' }], recentCards: [], lines: [], spending: {},
  }));
  t.after(() => close(hub.server));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), sessionPlugins: false }, false);
  t.after(() => close(server));
  const url = await listen(server);

  const before = await fetch(`${url}/api/state`);
  assert.equal((await before.json()).cardsStale, true);

  makeHubDb(root, [{ id: 1, state: 'open', title: '本地新卡片' }]);
  const after = await fetch(`${url}/api/state`);
  const body = await after.json();
  assert.equal(body.cardsStale, undefined, 'hub.db 生成后不再停留在卡片降级状态');
  assert.equal(body.cards[0].title, '本地新卡片');
});

test('onPersisted 在磁盘快照落盘后非阻塞触发：即使回调永不 resolve 也不阻塞 precomputing 与后续周期（F2）', async t => {
  resetHubStateCache();
  const root = makeRoot(t, 'hub-snap-persisted-');
  const scheduler = manualScheduler();
  let seq = 1;
  const hub = await fakeHub((_req, res) => json(res, { seq, runs: [{ id: seq, state: 'done' }], cards: [] }));
  t.after(() => close(hub.server));
  const snapshot = createHubSnapshot({
    config: { hubUrl: hub.url, ownerKey: 'owner-k', root },
    intervalMs: 30_000,
    readState: cfg => hubRequest(cfg, '/v1/state', { cacheMs: 0 }),
    ...scheduler,
  });
  t.after(() => snapshot.stop());

  const observed = [];
  let neverResolvingCount = 0;
  // 故意注册一个永不 resolve 的异步监听和一个抛错监听，验证快照刷新、readSnapshot 与下一周期全都不受阻塞。
  const unsubHang = snapshot.onPersisted(view => {
    neverResolvingCount += 1;
    const disk = readSnapshotFile(root, { now: scheduler.now });
    observed.push({ viewSeq: view.state.seq, diskSeq: disk?.state?.seq });
    return new Promise(() => {});
  });
  snapshot.onPersisted(() => { throw new Error('boom-sync'); });

  await snapshot.start();
  const firstView = await snapshot.readSnapshot();
  assert.equal(firstView.state.seq, 1);
  assert.deepEqual(observed, [{ viewSeq: 1, diskSeq: 1 }], 'onPersisted 触发时磁盘快照已落盘且内容一致');
  assert.equal(neverResolvingCount, 1);

  seq = 2;
  await scheduler.advance(30_000);
  const secondView = await snapshot.readSnapshot();
  assert.equal(secondView.state.seq, 2, '挂起的 onPersisted 不阻塞下一轮周期刷新与 readSnapshot');
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[1], { viewSeq: 2, diskSeq: 2 });

  unsubHang();
  seq = 3;
  await scheduler.advance(30_000);
  assert.equal(observed.length, 2, '取消订阅后不再收到通知');
});

test('快照默认 /v1/state 读取超时放宽到 180s，慢中台不误判失败触发退避', async t => {
  assert.ok(HUB_SNAPSHOT_STATE_READ_TIMEOUT_MS > 90_000, '快照读取超时需高于 /v1/state 默认 90s');
  resetHubStateCache();
  const root = makeRoot(t, 'hub-snap-timeout-');
  const scheduler = manualScheduler();
  const hub = await fakeHub(async (_req, res) => {
    await new Promise(resolve => setTimeout(resolve, 5200));
    json(res, { seq: 1, runs: [{ id: 1, state: 'done' }], cards: [] });
  });
  t.after(() => close(hub.server));
  // 不注入 readState，走生产默认 readFullState，验证 5s 以上的慢读也能完成快照。
  const snapshot = createHubSnapshot({
    config: { hubUrl: hub.url, ownerKey: 'owner-k', root },
    intervalMs: 30_000,
    ...scheduler,
  });
  t.after(() => snapshot.stop());

  await snapshot.start();
  const view = await snapshot.readSnapshot();
  assert.equal(view.state.seq, 1);
  assert.equal(view.error, null);
  assert.equal(view.stale, false);
});
