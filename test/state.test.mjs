import test from 'node:test';
import assert from 'node:assert/strict';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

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
