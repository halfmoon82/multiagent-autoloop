import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import promises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close, fakeHub, json } from './helpers.mjs';

async function verifyIsolatedRead(t, { filename, route, rules = false, timeout = false }) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'console-stall-'));
  const target = rules ? path.join(root, 'rules.json') : filename;
  if (rules) fs.writeFileSync(target, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const server = createConsoleServer({
    host: '127.0.0.1', port: 0, rulesFile: rules ? target : undefined,
    projectRoots: [], hubSnapshot: false,
  }, false);
  const url = await listen(server);
  const originalSync = fs.readFileSync;
  const originalAsync = promises.readFile;
  let syncReads = 0;
  let asyncReads = 0;
  let entered;
  let release;
  const reading = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  fs.readFileSync = function (file, ...args) {
    if (String(file) === target) {
      syncReads++;
      entered('sync');
    }
    return originalSync.call(this, file, ...args);
  };
  promises.readFile = async function (file, ...args) {
    if (String(file) === target) {
      asyncReads++;
      entered('async');
      await gate;
    }
    return originalAsync.call(this, file, ...args);
  };
  syncBuiltinESMExports();
  t.after(async () => {
    release();
    fs.readFileSync = originalSync;
    promises.readFile = originalAsync;
    syncBuiltinESMExports();
    await close(server);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const request = fetch(url + route);
  assert.equal(await Promise.race([reading, request.then(() => 'response')]), 'async', 'requested file must be read outside the HTTP event loop');
  const health = await fetch(url + '/api/session-limit', { signal: AbortSignal.timeout(2000) });
  assert.equal(health.status, 200);
  assert.ok((await health.json()).maxSessions > 0);
  if (rules) {
    const home = await fetch(url, { signal: AbortSignal.timeout(2000) });
    assert.equal(home.status, 200);
    await home.arrayBuffer();
  }
  assert.equal(syncReads, 0);
  if (timeout) {
    const retry = fetch(url + route);
    for (const result of await Promise.all([request, retry])) {
      assert.equal(result.status, 503);
      assert.match((await result.json()).error, /读取暂时超时/);
    }
    assert.equal(asyncReads, 1, 'timed-out requests share one in-flight read');
  }
  release();
  let response = await (timeout ? fetch(url + route) : request);
  if (timeout) {
    const deadline = Date.now() + 2000;
    while (response.status === 503 && Date.now() < deadline) {
      await response.arrayBuffer();
      await sleep(20);
      response = await fetch(url + route);
    }
  }
  assert.equal(response.status, 200);
  await response.arrayBuffer();
}

test('规则文件读取停滞时健康接口仍响应', async t => {
  await verifyIsolatedRead(t, { route: '/api/rules', rules: true });
});

test('网页入口文件读取停滞时健康接口仍响应', async t => {
  await verifyIsolatedRead(t, { route: '/', filename: path.resolve('public/index.html') });
});

test('规则读取超时后返回 503，重复请求不追加磁盘操作，解除阻塞后恢复', { timeout: 10_000 }, async t => {
  await verifyIsolatedRead(t, { route: '/api/rules', rules: true, timeout: true });
});

test('移动端动态模块读取停滞时健康接口仍响应', async t => {
  await verifyIsolatedRead(t, { route: '/mobile/src/core/pages.mjs', filename: path.resolve('mobile/src/core/pages.mjs') });
});

test('保存规则后的刷新不会复用写入前还未完成的读取', { timeout: 10_000 }, async t => {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'console-rule-write-'));
  const rulesFile = path.join(root, 'rules.json');
  fs.writeFileSync(rulesFile, JSON.stringify({
    rules: [], agents: { fake: { use: 'command', access: 'edit' } }, sources: {},
  }));
  const server = createConsoleServer({ root, rulesFile, cliPath: '/usr/bin/true', projectRoots: [], hubSnapshot: false }, false);
  const url = await listen(server);
  const captured = Promise.withResolvers();
  const release = Promise.withResolvers();
  const readFile = promises.readFile;
  let paused = false;
  promises.readFile = async function (file, ...args) {
    const value = await readFile.call(this, file, ...args);
    if (file === rulesFile && !paused) {
      paused = true;
      captured.resolve();
      await release.promise;
    }
    return value;
  };
  syncBuiltinESMExports();
  t.after(async () => {
    release.resolve();
    promises.readFile = readFile;
    syncBuiltinESMExports();
    await close(server);
    fs.rmSync(root, { recursive: true, force: true });
  });

  const oldRequest = fetch(url + '/api/rules');
  try {
    await Promise.race([captured.promise, sleep(2000, null, { ref: false }).then(() => assert.fail('initial rule read did not start'))]);
    const written = await fetch(url + '/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-console-request': '1' },
      body: JSON.stringify({ name: 'updated-rule', cwd: root, to: 'fake', prompt: 'Run it', trigger: 'cron', cron: '0 9 * * *' }),
    });
    const writeBody = await written.json();
    assert.equal(written.status, 201, JSON.stringify(writeBody));

    const current = await fetch(url + '/api/rules', { signal: AbortSignal.timeout(2000) });
    assert.equal(current.status, 200);
    assert.deepEqual((await current.json()).rules.map(rule => rule.name), ['updated-rule']);
  } finally {
    release.resolve();
    await (await oldRequest).arrayBuffer();
  }
});

test('处理卡片后的状态查询不会复用写入前的卡片列表', { timeout: 10_000 }, async t => {
  let cards = [{ id: 1, state: 'open', title: 'test' }];
  const hub = await fakeHub((req, res) => {
    assert.equal(req.url, '/v1/cards/1/resolve');
    cards = [];
    json(res, { changed: true });
  });
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let paused = false;
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'test', cardRouting: false,
    hubSnapshot: {
      start() {}, stop() {}, onTick() {},
      readSnapshot: () => ({ state: { runs: [], cards: [], lines: [], spending: {} } }),
    },
    hubCardReaders: {
      async readCards() {
        const current = cards;
        if (!paused) {
          paused = true;
          started.resolve();
          await release.promise;
        }
        return current;
      },
      readRecentCards: async () => [],
    },
  }, false);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });
  const oldRequest = fetch(url + '/api/state');
  try {
    await Promise.race([started.promise, sleep(2000, null, { ref: false }).then(() => assert.fail('initial card read did not start'))]);
    const written = await fetch(url + '/api/cards/1/resolve', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-console-request': '1' },
      body: JSON.stringify({ reason: 'test' }),
    });
    assert.equal(written.status, 200);
    await written.arrayBuffer();
    const current = await fetch(url + '/api/state', { signal: AbortSignal.timeout(2000) });
    assert.equal(current.status, 200);
    assert.deepEqual((await current.json()).cards, []);
  } finally {
    release.resolve();
    await (await oldRequest).arrayBuffer();
  }
});
