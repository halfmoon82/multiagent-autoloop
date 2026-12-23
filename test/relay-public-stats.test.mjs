import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import {
  acquireRelaySyncLock,
  parseRegisteredCountFromSwasOutput,
  readRelayStatsState,
  syncRelayStats,
} from '../scripts/lib/relay-public-stats.mjs';
import { renderStatsBarHtml } from '../scripts/lib/oss-download-stats.mjs';
import { contentTypeFor } from '../scripts/site-publish.mjs';

function makeOssMock() {
  const objects = new Map();
  return {
    objects,
    async putObject(key, body, opts) {
      const buf = Buffer.from(String(body));
      objects.set(key, { buf, opts });
      return { key, bytes: buf.length };
    },
    async getObjectBuffer(key) {
      if (!objects.has(key)) { const e = new Error('not found'); e.status = 404; throw e; }
      return objects.get(key).buf;
    },
  };
}

test('contentTypeFor 支持 .json 为 application/json', () => {
  assert.match(contentTypeFor('relay-stats.json'), /^application\/json/);
});

test('renderStatsBarHtml 渲染在线与累计注册静态兜底值及 30 秒轮询脚本，缺数据时用 — 而非伪造 0', () => {
  const html = renderStatsBarHtml({
    web: true, people: 98, downloads: 182, today: 9, updatedAt: '2026-12-23T07:00:00.000Z',
    budget: { exhausted: false },
    relay: { online: 1, registered: 2, onlineUpdatedAt: '2026-12-23T07:10:00.000Z', registeredUpdatedAt: '2026-12-23T07:05:00.000Z' },
  }, { lang: 'zh' });
  assert.match(html, /data-stat="relay-online">1</);
  assert.match(html, /data-stat="relay-registered">2</);
  assert.match(html, /官方中转在线/);
  assert.match(html, /累计注册/);
  assert.match(html, /relay-stats\.json/);

  const en = renderStatsBarHtml({ web: true, people: 1, downloads: 1, today: 0, updatedAt: null, relay: null }, { lang: 'en' });
  assert.match(en, /data-stat="relay-online">—</);
  assert.match(en, /data-stat="relay-registered">—</);
  assert.doesNotMatch(en, /data-stat="relay-online">0</);
});

test('统计栏内脚本只按数值白名单更新 textContent，非法或负数响应不覆盖页面数字', async () => {
  const html = renderStatsBarHtml({ web: true, people: 1, downloads: 1, today: 0, updatedAt: null, relay: { online: 1, registered: 2, onlineUpdatedAt: '2026-12-23T07:10:00.000Z' } }, { lang: 'zh' });
  const openTag = '<script>';
  const start = html.indexOf(openTag);
  const end = start >= 0 ? html.indexOf('</' + 'script>', start + openTag.length) : -1;
  const script = end > start ? html.slice(start + openTag.length, end) : null;
  assert.ok(script, '应内嵌轮询脚本');
  const nodes = {};
  for (const k of ['relay-online', 'relay-registered', 'relay-updated']) nodes[k] = { textContent: 'init' };
  let queue = [
    { ok: true, json: async () => ({ online: 3, registered: 12, onlineUpdatedAt: '2026-12-23T07:20:00.000Z' }) },
    { ok: true, json: async () => ({ online: -1, registered: 'bad', onlineUpdatedAt: 'not-a-date' }) },
  ];
  let intervalMs = null;
  let second = null;
  const sandbox = {
    document: { querySelector: sel => nodes[sel.match(/data-stat="([^"]+)"/)?.[1]] || null },
    fetch: () => Promise.resolve(queue.shift()),
    Date,
    Number,
    String,
    setInterval: (fn, ms) => { second = fn; intervalMs = ms; return 1; },
  };
  sandbox.window = sandbox;
  vm.runInNewContext(script, sandbox);
  await new Promise(r => setImmediate(r));
  assert.equal(nodes['relay-online'].textContent, '3');
  assert.equal(nodes['relay-registered'].textContent, '12');
  assert.match(nodes['relay-updated'].textContent, /15:20/);
  assert.equal(intervalMs, 30000);

  second();
  await new Promise(r => setImmediate(r));
  assert.equal(nodes['relay-online'].textContent, '3', '负数不得覆盖已有在线数');
  assert.equal(nodes['relay-registered'].textContent, '12', '非整数注册数不得覆盖');
});

test('parseRegisteredCountFromSwasOutput 只接受 REGISTERED_COUNT=非负整数', () => {
  assert.equal(parseRegisteredCountFromSwasOutput('[Success exit=0]\nREGISTERED_COUNT=2\n'), 2);
  assert.throws(() => parseRegisteredCountFromSwasOutput('REGISTERED_COUNT=abc'), /无法解析/);
  assert.throws(() => parseRegisteredCountFromSwasOutput(''), /无法解析/);
});

test('syncRelayStats 正常抓取在线与注册并上传 relay-stats.json；部分接口失败时保留旧值和旧时间戳不清零', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-stats-'));
  const statePath = join(dir, 'cache.json');
  const env = { STATS_DB_PATH: join(dir, 'stats.sqlite'), OSS_SITE_BUCKET: 'test-bucket', OSS_ENDPOINT: 'oss-test.aliyuncs.com', OSS_ACCESS_KEY_ID: 'id', OSS_ACCESS_KEY_SECRET: 'sec' };
  const ossClient = makeOssMock();
  const t0 = new Date('2026-12-23T07:00:00.000Z');

  const r1 = await syncRelayStats({
    env, statePath, ossClient, now: () => t0,
    fetchImpl: async url => ({ ok: url.endsWith('/healthz'), json: async () => ({ connectedHosts: 3 }) }),
    execFileImpl: (file, args, opts, cb) => cb(null, 'REGISTERED_COUNT=5\n', ''),
  });
  assert.equal(r1.payload.online, 3);
  assert.equal(r1.payload.registered, 5);
  assert.ok(ossClient.objects.has('relay-stats.json'));
  assert.equal(ossClient.objects.get('relay-stats.json').opts.cacheControl, 'no-cache');
  assert.deepEqual(readRelayStatsState(statePath), r1.payload);

  // 1 分钟后：healthz 失败（保留 online=3 与旧 onlineUpdatedAt），registered 未到期不重查（保留 5）
  const r2 = await syncRelayStats({
    env, statePath, ossClient, now: () => new Date(t0.getTime() + 60_000),
    fetchImpl: async () => { throw new Error('network down'); },
    execFileImpl: () => { throw new Error('不应在 5 分钟内重复调用 swasctl'); },
  });
  assert.equal(r2.payload.online, 3);
  assert.equal(r2.payload.onlineUpdatedAt, r1.payload.onlineUpdatedAt);
  assert.equal(r2.payload.registered, 5);
  assert.deepEqual(r2.warnings.length, 1);
});

test('syncRelayStats 首次全失败且无缓存时拒绝上传', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-stats-empty-'));
  const ossClient = makeOssMock();
  await assert.rejects(() => syncRelayStats({
    env: { STATS_DB_PATH: join(dir, 's.sqlite') },
    ossClient,
    fetchImpl: async () => { throw new Error('down'); },
    execFileImpl: (f, a, o, cb) => cb(new Error('swas fail')),
  }), /未获取到/);
  assert.equal(ossClient.objects.size, 0);
});

test('acquireRelaySyncLock 阻止并发重叠，释放后可重入，遗留过期锁可回收', () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-lock-'));
  const lockDir = join(dir, 'run.lock');
  const t0 = Date.now();
  const release = acquireRelaySyncLock(lockDir, { now: () => t0 });
  assert.ok(release);
  assert.equal(acquireRelaySyncLock(lockDir, { now: () => t0 + 1000 }), null, '持锁期间不得并发进入');
  release();
  const release2 = acquireRelaySyncLock(lockDir, { now: () => t0 + 2000 });
  assert.ok(release2, '释放后可重新获取');
  release2();
  // 模拟超时遗留锁：目录仍在且 mtime 拨到 10 分钟前
  mkdirSync(lockDir);
  utimesSync(lockDir, new Date(t0 - 600_000), new Date(t0 - 600_000));
  const release3 = acquireRelaySyncLock(lockDir, { now: () => t0 });
  assert.ok(release3, '过期遗留锁可被回收');
  release3();
});
