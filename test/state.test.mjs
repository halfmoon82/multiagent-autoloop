import test from 'node:test';

import assert from 'node:assert/strict';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { setup, mkNode } from './dag-fakes.mjs';
import { createDagService } from '../src/dag-service.mjs';

process.env.HUB_SNAPSHOT_ENABLED = '0'; // 本文件验证 30s 快照上线前的实时读取路径；快照路径见 test/hub-snapshot.test.mjs

const configFor = url => ({ hubUrl: url, ownerKey: 'server-secret', host: '127.0.0.1' });

test('GET /api/state returns the hub snapshot without sending the key back', async () => {
  const hub = await fakeHub((req, res) => json(res, { seq: 7, secret: req.headers.authorization }));
  const server = createConsoleServer(configFor(hub.url));
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/state`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.seq, 7);
    assert.equal(body.secret, 'Bearer [已隐藏]');
    assert.equal(JSON.stringify(body).includes('server-secret'), false);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.match(response.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(hub.requests[0].url, '/v1/state');
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/state returns observed capacity facts without inferring dispatchable slots', async () => {
  const hub = await fakeHub((_req, res) => json(res, {
    seq: 9,
    runs: [
      { id: 1, state: 'claimed' },
      { id: 2, state: 'claimed' },
      { id: 3, state: 'queued' },
    ],
    cards: [],
  }));
  const server = createConsoleServer({ ...configFor(hub.url), workerCapacity: 2 }, false);
  const url = await listen(server);
  try {
    const response = await fetch(url + '/api/state');
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).capacityStatus, {
      running: 2,
      queued: 1,
      configuredCapacity: 2,
      dispatchable: null,
      waitingReason: 'configured-capacity-reached',
      emptySlotReason: 'capacity-reached',
    });
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/state 没有规则来源时空槽归因给 unverified，不去读别处的 rules.json', async () => {
  const hub = await fakeHub((_req, res) => json(res, {
    seq: 11,
    now: '2027-01-01T00:00:00.000Z',
    runs: [{ id: 1, state: 'claimed', rule: 'r', agent: 'a' }, { id: 2, state: 'queued', rule: 'r' }],
    cards: [],
  }));
  const server = createConsoleServer({ ...configFor(hub.url), workerCapacity: 5 }, false);
  const url = await listen(server);
  try {
    const status = (await (await fetch(url + '/api/state')).json()).capacityStatus;
    assert.deepEqual({ running: status.running, queued: status.queued, emptySlotReason: status.emptySlotReason },
      { running: 1, queued: 1, emptySlotReason: 'unverified' }, '闸门算不出来就如实待核验，不得凭猜测归因');
  } finally { await close(server); await close(hub.server); }
});

test('GET /api/state connects persisted controller dependency and failure reasons to capacity UI facts', async () => {
  for (const blocked of [false, true]) {
    const s = setup([mkNode('a'), mkNode('b', ['a'])]);
    await s.ctl.tick();
    if (blocked) await s.blockNow('a'); else s.claimAll();
    await s.ctl.tick();
    const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: blocked ? [] : [{ id: 1, state: 'claimed' }], cards: [] }));
    const dagService = createDagService({ root: s.directory, store: s.store });
    const server = createConsoleServer({ ...configFor(hub.url), workerCapacity: 8, dagService }, false);
    const url = await listen(server);
    try {
      const status = (await (await fetch(url + '/api/state')).json()).capacityStatus;
      assert.equal(status.waitingReason, blocked ? 'failure-blocked' : 'dependency-wait');
      assert.equal(status.dispatchable, null, 'DAG facts cannot establish global dispatchable slots');
      assert.equal(status.dags[0].runId, s.root.runId);
      assert.equal(status.dags[0].dispatchStatus.nodes.b.reason, blocked ? 'upstream_blocked' : 'dependency_waiting');
      if (!blocked) {
        await s.blockNow('a');
        await s.ctl.tick();
        const changed = (await (await fetch(url + '/api/state')).json()).capacityStatus;
        assert.equal(changed.waitingReason, 'failure-blocked', 'DAG changes must refresh even when the Hub projection is cached');
      }
    } finally { await close(server); await close(hub.server); }
  }
});

test('hub network failures and malformed responses become readable 502 errors', async () => {
  const hub = await fakeHub((req, res) => { res.end('not-json'); });
  const server = createConsoleServer(configFor(hub.url));
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/state`);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /中台/);
  } finally { await close(server); await close(hub.server); }
  const offline = createConsoleServer(configFor('http://127.0.0.1:1'));
  const offlineUrl = await listen(offline);
  try {
    const response = await fetch(`${offlineUrl}/api/state`);
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /中台/);
  } finally { await close(offline); }
});

test('device session stays reachable while historical usage is being projected', { timeout: 6000 }, async () => {
  const hub = await fakeHub((_req, res) => json(res, { seq: 12, runs: [], cards: [] }));
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const deviceAuth = createDeviceStore();
  const { deviceToken } = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'usage regression', platform: 'macOS' });
  const server = createConsoleServer({
    ...configFor(hub.url),
    deviceAuth,
    usageProjector: { project: async () => { started.resolve(); return finish.promise; } },
  }, false);
  const url = await listen(server);
  const state = fetch(`${url}/api/state`, { signal: AbortSignal.timeout(4500) });
  try {
    const first = await Promise.race([started.promise.then(() => 'projection'), state.then(() => 'response')]);
    assert.equal(first, 'projection');
    const device = await fetch(`${url}/api/mobile/session`, {
      headers: { 'x-device-token': deviceToken },
      signal: AbortSignal.timeout(2000),
    });
    assert.equal(device.status, 200);
    await device.arrayBuffer();
    finish.resolve({ frontRuns: [], todayRuns: [] });
    assert.equal((await (await state).json()).seq, 12);
  } finally {
    finish.resolve({ frontRuns: [], todayRuns: [] });
    await state.catch(() => {});
    await close(server);
    await close(hub.server);
  }
});

test('cold console and device state can read current Hub tasks while usage is still pending', { timeout: 8000 }, async t => {
  const run = { id: 12, state: 'claimed', rule: 'live' };
  const card = { id: 8, lane: 'scheduling:local-s', state: 'open' };
  const project = '/workspace/acme-project';
  const hub = await fakeHub((_req, res) => json(res, { seq: 12, runs: [run], cards: [card] }));
  const finish = Promise.withResolvers();
  const deviceAuth = createDeviceStore();
  const { deviceToken } = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'slow usage', platform: 'macOS' });
  const server = createConsoleServer({
    ...configFor(hub.url),
    deviceAuth,
    usageProjector: { project: async () => finish.promise },
  }, { list: () => [{ id: 'local-s', project }] });
  const url = await listen(server);
  t.after(async () => { finish.resolve({ frontRuns: [run], todayRuns: [] }); await close(server); await close(hub.server); });
  const responses = await Promise.all([
    fetch(`${url}/api/state`, { signal: AbortSignal.timeout(4200) }),
    fetch(`${url}/api/mobile/api/state`, { headers: { 'x-device-token': deviceToken }, signal: AbortSignal.timeout(4200) }),
  ]);
  for (const response of responses) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-nomoto-state-stale'), null);
    const state = await response.json();
    assert.deepEqual(state.runs, [run]);
    assert.deepEqual(state.cards, [{ ...card, project }]);
    assert.equal(state.spending.today.incomplete, true);
    assert.equal(state.spending.today.cost, null);
  }
  assert.equal(hub.requests.length, 2, 'the full read and the bounded live read each run once');
});

test('bound clients keep the previous status while a slow refresh is in flight', async t => {
  let release;
  let started;
  const refreshStarted = new Promise(resolve => { started = resolve; });
  const snapshot = seq => ({ seq, runs: [], cards: [], lines: [] });
  let current = 1;
  let slow = false;
  const hub = await fakeHub((req, res) => {
    if (!slow) return json(res, snapshot(current));
    release = () => json(res, snapshot(current));
    started();
  });
  const deviceAuth = createDeviceStore();
  const devices = ['macOS', 'Android'].map(platform => deviceAuth.bindDevice({
    token: deviceAuth.createBinding().token, name: platform, platform,
  }));
  const server = createConsoleServer({ ...configFor(hub.url), deviceAuth });
  const url = await listen(server);
  const read = (device, endpoint = 'api/state') => fetch(`${url}/api/mobile/${endpoint}`, {
    headers: { 'x-device-token': device.deviceToken },
    signal: AbortSignal.timeout(3500),
  });
  const prevCacheMs = process.env.HUB_STATE_CACHE_MS;
  process.env.HUB_STATE_CACHE_MS = '0';
  t.after(async () => {
    release?.();
    if (prevCacheMs === undefined) delete process.env.HUB_STATE_CACHE_MS;
    else process.env.HUB_STATE_CACHE_MS = prevCacheMs;
    await close(server);
    await close(hub.server);
  });
  assert.equal((await (await read(devices[0])).json()).seq, 1);
  slow = true;
  const refreshes = Promise.all(devices.map(device => read(device)));
  await refreshStarted;
  const sessions = await Promise.all(devices.map(device => read(device, 'session')));
  assert.deepEqual(sessions.map(response => response.status), [200, 200]);
  for (const response of await refreshes) {
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-nomoto-state-stale'), '1');
    assert.equal((await response.json()).seq, 1);
  }
  assert.equal(hub.requests.length, 2, 'one initial read and one shared refresh');
  current = 2;
  slow = false;
  const fresh = read(devices[0]);
  release();
  release = null;
  const response = await fresh;
  assert.equal(response.headers.get('x-nomoto-state-stale'), null);
  assert.equal((await response.json()).seq, 2);
});

test('an intervening console write invalidates the device fallback', async t => {
  const release = [];
  let started;
  const refreshStarted = new Promise(resolve => { started = resolve; });
  const snapshot = seq => ({ seq, runs: [], cards: [], lines: [] });
  let slow = false;
  const hub = await fakeHub((req, res) => {
    if (req.method === 'POST') return json(res, { ok: true });
    if (!slow) return json(res, snapshot(1));
    release.push(() => json(res, snapshot(2)));
    started();
  });
  const deviceAuth = createDeviceStore();
  const device = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac', platform: 'macOS' });
  const server = createConsoleServer({ ...configFor(hub.url), deviceAuth });
  const url = await listen(server);
  const read = (signal) => fetch(`${url}/api/mobile/api/state`, {
    headers: { 'x-device-token': device.deviceToken }, signal,
  });
  const prevCacheMs = process.env.HUB_STATE_CACHE_MS;
  process.env.HUB_STATE_CACHE_MS = '0';
  t.after(async () => {
    for (const finish of release) finish();
    if (prevCacheMs === undefined) delete process.env.HUB_STATE_CACHE_MS;
    else process.env.HUB_STATE_CACHE_MS = prevCacheMs;
    await close(server);
    await close(hub.server);
  });
  assert.equal((await (await read()).json()).seq, 1);
  slow = true;
  const pending = assert.rejects(read(AbortSignal.timeout(2800)), { name: 'TimeoutError' });
  await refreshStarted;
  const write = await fetch(`${url}/api/runs/12/cancel`, {
    method: 'POST',
    headers: { 'x-console-request': '1', 'content-type': 'application/json', origin: url },
    body: '{}',
  });
  assert.equal(write.status, 200);
  await pending;
});

test('#909 GET /api/state 支持 ETag：无条件头返回 200+完整 JSON，带匹配 If-None-Match 返回 304，源变化与故障立即生效', async () => {
  const { resetHubStateCache } = await import('../src/hub.mjs');
  resetHubStateCache();
  let seq = 1;
  let broken = false;
  const hub = await fakeHub((req, res) => {
    if (broken) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"hub-down"}'); return; }
    json(res, { seq, runs: [], cards: [], lines: [] });
  });
  const server = createConsoleServer({ ...configFor(hub.url), dagHubPageCacheMs: 0 }, false);
  const url = await listen(server);
  const prevCacheMs = process.env.HUB_STATE_CACHE_MS;
  process.env.HUB_STATE_CACHE_MS = '0';
  try {
    const first = await fetch(`${url}/api/state`);
    assert.equal(first.status, 200);
    const etag1 = first.headers.get('etag');
    assert.ok(etag1, '响应带 ETag');
    assert.equal((await first.json()).seq, 1);

    // 无 If-None-Match 的既有客户端必须始终拿到 200 与完整 JSON 体
    const plain = await fetch(`${url}/api/state`);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers.get('etag'), etag1);
    assert.equal((await plain.json()).seq, 1);

    // 带匹配 If-None-Match 的客户端拿到 304 空体
    const notModified = await fetch(`${url}/api/state`, { headers: { 'if-none-match': etag1 } });
    assert.equal(notModified.status, 304);
    assert.equal(await notModified.text(), '');

    // 源状态变化后立即失效并返回新 ETag 与 200
    seq = 2;
    const updated = await fetch(`${url}/api/state`, { headers: { 'if-none-match': etag1 } });
    assert.equal(updated.status, 200);
    const etag2 = updated.headers.get('etag');
    assert.notEqual(etag2, etag1);
    assert.equal((await updated.json()).seq, 2);

    // 源故障/损坏时如实返回 502，绝不用旧缓存掩盖（即便客户端带旧 ETag）
    broken = true;
    const failed = await fetch(`${url}/api/state`, { headers: { 'if-none-match': etag2 } });
    assert.equal(failed.status, 502);
    assert.match((await failed.json()).error, /hub-down|中台/);

    // 关闭会话管理器（NULL_SESSIONS）时 /api/session-archives 仍返回 200 + ETag，且匹配条件头回 304
    const arch1 = await fetch(`${url}/api/session-archives`);
    assert.equal(arch1.status, 200);
    assert.deepEqual(await arch1.json(), { sessions: [] });
    const archEtag = arch1.headers.get('etag');
    assert.ok(archEtag);
    const arch304 = await fetch(`${url}/api/session-archives`, { headers: { 'if-none-match': archEtag } });
    assert.equal(arch304.status, 304);
  } finally {
    if (prevCacheMs === undefined) delete process.env.HUB_STATE_CACHE_MS;
    else process.env.HUB_STATE_CACHE_MS = prevCacheMs;
    resetHubStateCache();
    await close(server);
    await close(hub.server);
  }
});
