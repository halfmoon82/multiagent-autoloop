// 中台状态共享缓存：控制台各处读 /v1/state 合并为短时共享的一份，减轻中台单线程同步读库的压力。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { hubRequest, resetHubStateCache } from '../src/hub.mjs';

async function fakeHub({ delayMs = 0 } = {}) {
  const hits = { state: 0, statePaged: 0, writes: 0 };
  let version = 1;
  let failNext = false;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/v1/state') {
      if (url.search) hits.statePaged++; else hits.state++;
      if (failNext) { failNext = false; res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); return; }
      setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version, runs: [{ id: 1 }] })); }, delayMs);
      return;
    }
    hits.writes++; version++;
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const config = { hubUrl: `http://127.0.0.1:${server.address().port}`, ownerKey: 'owner-k', sourceKey: 'source-k' };
  return { config, hits, close: () => new Promise(resolve => server.close(resolve)), bump: () => { version++; }, failOnce: () => { failNext = true; } };
}

test('并发读 /v1/state 合并成一次中台请求，短时间内重复读命中缓存', async t => {
  resetHubStateCache();
  const hub = await fakeHub({ delayMs: 50 }); t.after(hub.close);
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => hubRequest(hub.config, '/v1/state')));
  assert.equal(hub.hits.state, 1);
  assert.ok(results.every(item => item.version === 1));
  await hubRequest(hub.config, '/v1/state');
  assert.equal(hub.hits.state, 1, '缓存有效期内不再打中台');
});

test('a pending Hub state read is shared past the TTL and freshness starts on completion', async t => {
  resetHubStateCache();
  const hub = await fakeHub({ delayMs: 85 }); t.after(hub.close);
  const first = hubRequest(hub.config, '/v1/state', { cacheMs: 20 });
  await new Promise(resolve => setTimeout(resolve, 35));
  const second = hubRequest(hub.config, '/v1/state', { cacheMs: 20 });
  await Promise.all([first, second]);
  assert.equal(hub.hits.state, 1);
  await hubRequest(hub.config, '/v1/state', { cacheMs: 20 });
  assert.equal(hub.hits.state, 1);
});

test('每个调用方拿到独立副本，改动不会污染其他调用方', async t => {
  resetHubStateCache();
  const hub = await fakeHub(); t.after(hub.close);
  const first = await hubRequest(hub.config, '/v1/state');
  first.runs.push({ id: 999 }); first.version = 'tampered';
  const second = await hubRequest(hub.config, '/v1/state');
  assert.equal(second.version, 1);
  assert.deepEqual(second.runs, [{ id: 1 }]);
});

test('过期后重新读中台；HUB_STATE_CACHE_MS=0 关闭缓存', async t => {
  resetHubStateCache();
  const hub = await fakeHub(); t.after(hub.close);
  await hubRequest(hub.config, '/v1/state', { cacheMs: 30 });
  hub.bump();
  await new Promise(resolve => setTimeout(resolve, 60));
  const fresh = await hubRequest(hub.config, '/v1/state', { cacheMs: 30 });
  assert.equal(fresh.version, 2);
  assert.equal(hub.hits.state, 2);
  await hubRequest(hub.config, '/v1/state', { cacheMs: 0 });
  await hubRequest(hub.config, '/v1/state', { cacheMs: 0 });
  assert.equal(hub.hits.state, 4, 'cacheMs=0 每次都直读');
});

test('控制台写中台后缓存立即失效，写之前发起的在途读不会在写之后被复用', async t => {
  resetHubStateCache();
  const hub = await fakeHub({ delayMs: 80 }); t.after(hub.close);
  const before = hubRequest(hub.config, '/v1/state');                       // 在途读（写之前发起）
  await hubRequest(hub.config, '/v1/cards/7/answer', { method: 'POST', body: { answer: 'x' } });
  const after = await hubRequest(hub.config, '/v1/state');
  assert.equal(after.version, 2, '写之后读到新状态');
  assert.equal((await before).version >= 1, true);
  assert.equal(hub.hits.state, 2);
});

test('失败不缓存：下一次调用重新请求中台', async t => {
  resetHubStateCache();
  const hub = await fakeHub(); t.after(hub.close);
  hub.failOnce();
  await assert.rejects(hubRequest(hub.config, '/v1/state'), /boom/);
  const ok = await hubRequest(hub.config, '/v1/state');
  assert.equal(ok.version, 1);
  assert.equal(hub.hits.state, 2);
});

test('翻页读取（?before=）短 TTL 缓存：同页并发只发一次，写请求后代际失效', async t => {
  resetHubStateCache();
  const hub = await fakeHub({ delayMs: 50 }); t.after(hub.close);
  const [a, b] = await Promise.all([hubRequest(hub.config, '/v1/state?before=10'), hubRequest(hub.config, '/v1/state?before=10')]);
  assert.equal(hub.hits.statePaged, 1, '同页并发 single-flight');
  assert.deepEqual(a, b);
  await hubRequest(hub.config, '/v1/state?before=10');
  assert.equal(hub.hits.statePaged, 1, '有效期内顺序读命中缓存');
  await hubRequest(hub.config, '/v1/cards/7/answer', { method: 'POST', body: { answer: 'x' } });
  await hubRequest(hub.config, '/v1/state?before=10');
  assert.equal(hub.hits.statePaged, 2, '写之后翻页缓存失效');
  await hubRequest(hub.config, '/v1/state?before=11');
  assert.equal(hub.hits.statePaged, 3, '不同页互不串缓存');
  await hubRequest(hub.config, '/v1/state?before=11', { cacheMs: 0 });
  assert.equal(hub.hits.statePaged, 4, 'cacheMs=0 直读');
});

test('source 身份与其他路径不走缓存', async t => {
  resetHubStateCache();
  const hub = await fakeHub(); t.after(hub.close);
  await hubRequest(hub.config, '/v1/state', { auth: 'source' });
  await hubRequest(hub.config, '/v1/state', { auth: 'source' });
  assert.equal(hub.hits.state, 2, 'source 身份不与 owner 共享缓存');
  await hubRequest(hub.config, '/v1/cards');
  await hubRequest(hub.config, '/v1/cards');
  assert.equal(hub.hits.state, 2);
});

test('不同中台地址互不共享缓存', async t => {
  resetHubStateCache();
  const a = await fakeHub(); const b = await fakeHub(); t.after(a.close); t.after(b.close);
  b.bump();
  assert.equal((await hubRequest(a.config, '/v1/state')).version, 1);
  assert.equal((await hubRequest(b.config, '/v1/state')).version, 2);
});

test('显式短 timeout 不污染 /v1/state 共享 single-flight，也不被默认长请求拖住', async t => {
  resetHubStateCache();
  const hub = await fakeHub({ delayMs: 150 }); t.after(hub.close);

  // 短超时先发起：不得让同批默认 30s 并发请求跟着提前超时
  const shortFirst = hubRequest(hub.config, '/v1/state', { timeout: 40 });
  const [, defaultA, defaultB] = await Promise.all([
    assert.rejects(shortFirst, /连不上 Autoloop 中台/),
    hubRequest(hub.config, '/v1/state'),
    hubRequest(hub.config, '/v1/state', { timeout: undefined }),
  ]);
  assert.equal(defaultA.version, 1);
  assert.equal(defaultB.version, 1);
  assert.equal(hub.hits.state, 2, '短超时独立执行，默认读取仍合并为 1 次 single-flight');

  // 默认请求先发起：后续显式短超时仍按自身超时返回，不被长在途请求拖住
  resetHubStateCache();
  const defaultFirst = hubRequest(hub.config, '/v1/state');
  await new Promise(resolve => setTimeout(resolve, 10));
  await assert.rejects(() => hubRequest(hub.config, '/v1/state', { timeout: 40 }), /连不上 Autoloop 中台/);
  assert.equal((await defaultFirst).version, 1);
});

test('#909 预序列化投影缓存：并发 miss 合并、有界淘汰、无条件头回 200+jsonBuffer、条件头命中 304、源失败不拿旧缓存掩盖', async () => {
  const {
    createProjectionCache,
    createIncrementalDirCache,
    matchesIfNoneMatch,
    sendCachedJson,
  } = await import('../src/hub-state-cache.mjs');
  const { mkdtempSync, rmSync, writeFileSync, unlinkSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;

  const cache = createProjectionCache({ maxEntries: 2 });
  let builds = 0;
  let broken = false;
  const load = sig => cache.getOrCompute('k1', async ({ previous }) => {
    if (broken) throw new Error('corrupt-source');
    if (previous && previous.signature === sig) return { hit: previous.payload, signature: sig };
    builds += 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    return { value: { sig, items: [1, 2, 3] }, signature: sig };
  });

  const [p1, p2, p3] = await Promise.all([load('v1'), load('v1'), load('v1')]);
  assert.equal(builds, 1, '并发 miss 只构建与序列化一次');
  assert.equal(p1.etag, p2.etag);
  assert.equal(p1.jsonBuffer, p3.jsonBuffer);

  const hit = await load('v1');
  assert.equal(builds, 1, '签名未变直接复用预序列化缓存');
  assert.equal(hit.jsonBuffer, p1.jsonBuffer);

  assert.equal(matchesIfNoneMatch(undefined, hit.etag), false);
  assert.equal(matchesIfNoneMatch(hit.etag, hit.etag), true);
  assert.equal(matchesIfNoneMatch(`W/${hit.etag}`, hit.etag), true);
  assert.equal(matchesIfNoneMatch(`"other", ${hit.etag}`, hit.etag), true);
  assert.equal(matchesIfNoneMatch('*', hit.etag), true);

  const mockRes = () => {
    const out = { status: 0, headers: {}, body: null };
    return {
      out,
      writeHead(status, headers) { out.status = status; out.headers = headers; },
      end(chunk) { out.body = chunk ?? null; },
    };
  };
  const r200 = mockRes();
  sendCachedJson({ method: 'GET', headers: {} }, r200, hit, { 'cache-control': 'no-store' });
  assert.equal(r200.out.status, 200);
  assert.equal(Buffer.isBuffer(r200.out.body), true);
  assert.deepEqual(JSON.parse(r200.out.body.toString('utf8')), { sig: 'v1', items: [1, 2, 3] });

  const r304 = mockRes();
  sendCachedJson({ method: 'GET', headers: { 'if-none-match': hit.etag } }, r304, hit, { 'cache-control': 'no-store' });
  assert.equal(r304.out.status, 304);
  assert.equal(r304.out.body, null);

  // 有界容量：超出 maxEntries=2 淘汰最久未访问项
  await cache.getOrCompute('k2', async () => ({ value: { n: 2 }, signature: 's2' }));
  await cache.getOrCompute('k3', async () => ({ value: { n: 3 }, signature: 's3' }));
  assert.equal(cache.size, 2);
  assert.equal(cache.get('k1'), undefined, '超出上限后最旧条目被淘汰');

  // 显式传入不同 signature 的并发 getOrCompute 不得误合并到旧签名的在途 Promise
  const [sigA, sigB] = await Promise.all([
    cache.getOrCompute('ksig', { signature: 'sig-a' }, async () => {
      await new Promise(resolve => setTimeout(resolve, 15));
      return { v: 'A' };
    }),
    cache.getOrCompute('ksig', { signature: 'sig-b' }, async () => ({ v: 'B' })),
  ]);
  assert.deepEqual(sigA.value, { v: 'A' });
  assert.deepEqual(sigB.value, { v: 'B' }, '显式不同 signature 不得复用旧 signature 的在途计算');

  // 源损坏：清除旧缓存并如实抛错，绝不返回旧值
  await load('v2');
  assert.equal(builds, 2);
  broken = true;
  await assert.rejects(() => load('v3'), /corrupt-source/);
  assert.equal(cache.get('k1'), undefined, '源损坏后不得残留旧缓存');

  // 增量目录缓存：只重读变化文件，删除与损坏立即可见
  const dir = mkdtempSync(path.join(tmpdir(), 'inc-dir-cache-'));
  try {
    writeFileSync(path.join(dir, 'a.json'), '{"id":"a","v":1}');
    writeFileSync(path.join(dir, 'b.json'), '{"id":"b","v":1}');
    let fileParses = 0;
    const dirCache = createIncrementalDirCache({
      directory: dir,
      isEntryFile: name => name.endsWith('.json'),
      parseFile: raw => { fileParses += 1; return JSON.parse(raw); },
      failClosed: true,
      maxFiles: 2,
    });
    const s1 = await dirCache.read();
    assert.equal(fileParses, 2);
    assert.equal(s1.values.length, 2);

    const s2 = await dirCache.read();
    assert.equal(fileParses, 2, '源文件未变化时零重复解析');
    assert.equal(s2.revision, s1.revision);

    await new Promise(resolve => setTimeout(resolve, 5));
    writeFileSync(path.join(dir, 'b.json'), '{"id":"b","v":22}');
    const s3 = await dirCache.read();
    assert.equal(fileParses, 3, '仅增量重解析变化的 1 个文件');
    assert.ok(s3.revision > s2.revision);
    assert.equal(s3.values.find(x => x.id === 'b').v, 22);

    unlinkSync(path.join(dir, 'a.json'));
    const s4 = await dirCache.read();
    assert.equal(s4.values.length, 1);

    writeFileSync(path.join(dir, 'b.json'), '{corrupt');
    await assert.rejects(() => dirCache.read(), SyntaxError);

    // 在途 read() 期间触发 invalidate()，后续 read() 不得复用失效前的旧 inflight 扫描
    writeFileSync(path.join(dir, 'b.json'), '{"id":"b","v":100}');
    const staleInflight = dirCache.read();
    dirCache.invalidate('b.json');
    writeFileSync(path.join(dir, 'b.json'), '{"id":"b","v":200}');
    const freshAfterInvalidate = await dirCache.read();
    await staleInflight;
    assert.equal(freshAfterInvalidate.values[0].v, 200, 'invalidate 之后的读取必须看到最新写入而非旧在途扫描');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('#909 扫描中途被写入失效：失效扫描的修订号不得被后续扫描复用（按修订号缓存的消费者不会卡在旧内容）', async () => {
  const { createIncrementalDirCache } = await import('../src/hub-state-cache.mjs');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const dir = mkdtempSync(path.join(tmpdir(), 'inc-dir-rev-'));
  try {
    const file = path.join(dir, 'a.json');
    writeFileSync(file, '{"title":"old"}');
    let dirCache;
    let injected = false;
    dirCache = createIncrementalDirCache({
      directory: dir,
      parseFile: raw => {
        const value = JSON.parse(raw);
        if (!injected) {
          // 模拟扫描读到旧内容之后、返回之前发生一次存档写入
          injected = true;
          writeFileSync(file, '{"title":"new"}');
          dirCache.invalidate('a.json');
        }
        return value;
      },
    });
    const stale = await dirCache.read();
    assert.equal(stale.values[0].title, 'old');
    // 消费者按修订号缓存（同 SessionArchive.loadAllDetailed）
    const consumerCache = { revision: stale.revision, values: stale.values };
    const fresh = await dirCache.read();
    assert.notEqual(fresh.revision, consumerCache.revision, '失效扫描与下一次扫描修订号相同会让消费者继续返回旧内容');
    assert.equal(fresh.values[0].title, 'new');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
