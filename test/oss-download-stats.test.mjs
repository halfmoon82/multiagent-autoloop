import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeGlobalIpId,
  loadOrCreateHmacSecret,
  normalizeClientIp,
  openDownloadStatsDb,
  parseAccessLogLine,
  updateLandingPageStats,
} from '../scripts/lib/oss-download-stats.mjs';

test('HMAC 密钥加载守门：强制 32 字节与 0600 权限，拒绝过宽权限或过短密钥', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-stats-key-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const keyFile = join(dir, 'stats-hmac.key');
  const created = loadOrCreateHmacSecret(keyFile, { createIfMissing: true });
  assert.equal(created.length, 32);
  assert.equal(statSync(keyFile).mode & 0o077, 0);

  // 权限过宽（0644）必须拒绝
  chmodSync(keyFile, 0o644);
  assert.throws(() => loadOrCreateHmacSecret(keyFile), /0600|权限/);
  chmodSync(keyFile, 0o600);
  assert.deepEqual(loadOrCreateHmacSecret(keyFile), created);

  // 长度不足 32 字节必须拒绝
  const shortKey = join(dir, 'short.key');
  writeFileSync(shortKey, 'too-short', { mode: 0o600 });
  chmodSync(shortKey, 0o600);
  assert.throws(() => loadOrCreateHmacSecret(shortKey), /32/);
});

test('IP 归一化与 HMAC-SHA256(secret, "global\\0" + ip) 口径精确一致', () => {
  assert.equal(normalizeClientIp(' 203.0.113.9 '), '203.0.113.9');
  assert.equal(normalizeClientIp('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(normalizeClientIp('2001:0DB8:0000:0000:0000:0000:0000:0001'), '2001:db8::1');
  assert.equal(normalizeClientIp('[2001:db8::1]'), '2001:db8::1');
  assert.equal(normalizeClientIp('not-an-ip'), null);

  const secret = randomBytes(32);
  const expected = createHmac('sha256', secret).update('global\0').update('203.0.113.9', 'utf8').digest('hex');
  assert.equal(computeGlobalIpId(secret, '203.0.113.9'), expected);
  assert.equal(computeGlobalIpId(secret, '::ffff:203.0.113.9'), expected);
});

test('访问日志解析：仅接纳 200/206 GET 正式包路径，排除 HTML、校验文件、HEAD 探活、失败请求与 GitHub 外链', () => {
  const validLines = [
    '198.51.100.7 - - [11/Dec/2026:10:15:30 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 200 1161258 "-" "curl/8.7.1"',
    '198.51.100.8 - - [12/Dec/2026:18:40:00 +0800] "GET /releases/app-v2.0.0/nomoto-2026-12-09-v2.0.0.apk?OSSAccessKeyId=demo HTTP/2.0" 206 524288 "-" "okhttp/4.12"',
    '2001:db8::88 - - [13/Dec/2026:09:05:12 +0800] "GET https://nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg HTTP/2.0" 200 94371840 "-" "Electron"',
  ];
  const parsed = validLines.map(line => parseAccessLogLine(line));
  assert.equal(parsed[0]?.tag, 'v2.0.0');
  assert.equal(parsed[0]?.asset, 'multiagent-autoloop-2.0.0.tar.gz');
  assert.equal(parsed[0]?.timestamp, '2026-12-11T02:15:30.000Z');
  assert.equal(parsed[1]?.tag, 'app-v2.0.0');
  assert.equal(parsed[1]?.status, 206);
  assert.equal(parsed[2]?.tag, 'desktop-v2.1.0');
  assert.equal(parsed[2]?.ip, '2001:db8::88');

  const rejectedLines = [
    // HTML 与清单访问
    '198.51.100.7 - - [11/Dec/2026:10:15:30 +0800] "GET / HTTP/1.1" 200 18420 "-" "Mozilla/5.0"',
    '198.51.100.7 - - [11/Dec/2026:10:15:31 +0800] "GET /index.html HTTP/1.1" 200 18420 "-" "Mozilla/5.0"',
    '198.51.100.7 - - [11/Dec/2026:10:15:32 +0800] "GET /catalog.json HTTP/1.1" 200 2048 "-" "nomoto-update-check"',
    // SHA-256 校验文件与 manifest
    '198.51.100.7 - - [11/Dec/2026:10:15:33 +0800] "GET /releases/v2.0.0/SHA256SUMS-2.0.0 HTTP/1.1" 200 190 "-" "curl"',
    '198.51.100.7 - - [11/Dec/2026:10:15:34 +0800] "GET /releases/app-v2.0.0/nomoto-2026-12-09-v2.0.0.apk.sha256 HTTP/1.1" 200 98 "-" "okhttp"',
    // HEAD 探测请求
    '198.51.100.7 - - [11/Dec/2026:10:15:35 +0800] "HEAD /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 200 0 "-" "probe"',
    // 失败/重定向状态码
    '198.51.100.7 - - [11/Dec/2026:10:15:36 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 404 128 "-" "curl"',
    '198.51.100.7 - - [11/Dec/2026:10:15:37 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 304 0 "-" "curl"',
    // 非正式 semver tag 或 GitHub 下载域名
    '198.51.100.7 - - [11/Dec/2026:10:15:38 +0800] "GET /releases/v2.0.0-beta.1/multiagent-autoloop.tar.gz HTTP/1.1" 200 100 "-" "curl"',
    '198.51.100.7 - - [11/Dec/2026:10:15:39 +0800] "GET https://github.com/halfmoon82/nomoto/releases/download/v2.0.0/a.tar.gz HTTP/1.1" 200 100 "-" "curl"',
  ];
  for (const line of rejectedLines) {
    assert.equal(parseAccessLogLine(line), null, `应排除非正式包下载记录: ${line}`);
  }
});

test('SQLite global_sources 全站持久去重：跨版本/跨平台/跨分段重试同出口 IP 仅计 1 次、seal(tag) 不删全站去重、数据库二进制零明文 IP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-stats-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const dbPath = join(dir, 'download-stats.sqlite');
  const secretPath = join(dir, 'hmac.key');
  const logFile1 = join(dir, 'access-1.log');
  const logFile2 = join(dir, 'access-2.log');

  const ipA = '203.0.113.55';
  const ipAMapped = '::ffff:203.0.113.55';
  const ipB = '198.51.100.123';
  const ipC = '2001:0db8:0000:0000:0000:0000:0000:7788';
  const ipCShort = '2001:db8::7788';

  // 第一批日志：ipA 先后下载 v2.0.0 tar.gz + 206 分段重试 + app-v2.0.0 apk；ipB 下载 app-v2.0.0 apk + 校验文件
  writeFileSync(logFile1, [
    `${ipA} - - [11/Dec/2026:09:30:00 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 206 524288 "-" "curl"`,
    `${ipA} - - [11/Dec/2026:09:30:02 +0800] "GET /releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 206 636970 "-" "curl"`,
    `${ipAMapped} - - [11/Dec/2026:10:00:00 +0800] "GET /releases/app-v2.0.0/nomoto-2026-12-09-v2.0.0.apk HTTP/1.1" 200 5333705 "-" "okhttp"`,
    `${ipB} - - [12/Dec/2026:15:20:00 +0800] "GET /releases/app-v2.0.0/nomoto-2026-12-09-v2.0.0.apk HTTP/1.1" 200 5333705 "-" "okhttp"`,
    `${ipB} - - [12/Dec/2026:15:20:01 +0800] "GET /releases/app-v2.0.0/nomoto-2026-12-09-v2.0.0.apk.sha256 HTTP/1.1" 200 98 "-" "okhttp"`,
  ].join('\n') + '\n');

  const store = openDownloadStatsDb({ dbPath, secretPath, createSecretIfMissing: true });
  await store.ingestLogFile(logFile1, { now: '2026-12-12T08:00:00.000Z' });
  assert.equal(store.getSummary().uniqueIps, 2);

  // 封存单版 v2.0.0 与 app-v2.0.0：global_sources 绝不随单版封存删除！
  store.seal('v2.0.0', { now: '2026-12-13T00:00:00.000Z' });
  store.seal('app-v2.0.0', { now: '2026-12-13T00:00:00.000Z' });

  // 第二批日志：已封存过的 ipA 又来下载新版 v2.1.0 与 desktop-v2.1.0（不应重复计入）；新 IPv6 ipC 两种写法各下载一次（只计 +1）
  writeFileSync(logFile2, [
    `${ipA} - - [20/Dec/2026:11:00:00 +0800] "GET /releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz HTTP/1.1" 200 1200000 "-" "curl"`,
    `${ipA} - - [20/Dec/2026:11:05:00 +0800] "GET /releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg HTTP/1.1" 200 88000000 "-" "Electron"`,
    `${ipC} - - [25/Dec/2026:11:55:00 +0800] "GET /releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg HTTP/1.1" 206 10000000 "-" "Safari"`,
    `${ipCShort} - - [25/Dec/2026:11:56:00 +0800] "GET /releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz HTTP/1.1" 200 1200000 "-" "curl"`,
  ].join('\n') + '\n');

  await store.ingestLogFile(logFile2, { now: '2026-12-25T04:00:00.000Z' });
  const summary = store.getSummary();
  assert.equal(summary.connected, true);
  assert.equal(summary.uniqueIps, 3, 'ipA 跨 4 个版本/平台/封存后全站仍只计 1 次，总独立 IP 应为 3');
  assert.equal(summary.coverageStart, '2026-12-11T01:30:00.000Z');
  assert.equal(summary.coverageEnd, '2026-12-25T03:56:00.000Z');
  store.close();

  // 扫描 SQLite 数据库及同目录所有附属文件（含可能存在的 -wal/-shm）原始字节：严禁出现任何明文 IP！
  for (const name of readdirSync(dir)) {
    if (!name.includes('sqlite')) continue;
    const raw = readFileSync(join(dir, name));
    for (const plain of [ipA, ipB, '203.0.113', '198.51.100', '2001:0db8', '2001:db8', '7788']) {
      assert.equal(raw.includes(Buffer.from(plain, 'utf8')), false, `${name} 严禁落盘明文 IP 片段: ${plain}`);
    }
  }
});

test('静态回写 index.html：未接入日志时如实渲染「暂未接入」，接入后原子注入累计独立 IP 与起止时间窗', t => {
  const dir = mkdtempSync(join(tmpdir(), 'oss-stats-html-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const htmlFile = join(dir, 'index.html');
  writeFileSync(htmlFile, [
    '<!doctype html><html><body>',
    '<section id="download"><div class="wrap">',
    '<div class="stats-bar" role="status"><strong>OSS 独立下载统计：</strong>占位</div>',
    '</div></section></body></html>',
  ].join('\n'));

  // 1) 未接入态
  updateLandingPageStats({ htmlPath: htmlFile, summary: { connected: false } });
  const pendingHtml = readFileSync(htmlFile, 'utf8');
  assert.match(pendingHtml, /OSS 独立下载统计/);
  assert.match(pendingHtml, /暂未接入/);
  assert.doesNotMatch(pendingHtml, /累计已有/);

  // 2) 已接入态（支持幂等覆盖回写，且不留临时文件）
  updateLandingPageStats({
    htmlPath: htmlFile,
    summary: {
      connected: true,
      uniqueIps: 1284,
      coverageStart: '2026-12-11T01:30:00.000Z',
      coverageEnd: '2026-12-25T03:56:00.000Z',
      updatedAt: '2026-12-25T04:00:00.000Z',
    },
  });
  const activeHtml = readFileSync(htmlFile, 'utf8');
  assert.match(activeHtml, /OSS 独立下载统计/);
  assert.match(activeHtml, /1,284/);
  assert.match(activeHtml, /2026-12-11 至 2026-12-25/);
  assert.match(activeHtml, /2026-12-25 12:00（UTC\+8）/);
  assert.doesNotMatch(activeHtml, /暂未接入/);
  assert.deepEqual(readdirSync(dir), ['index.html'], '原子替换后不残留临时文件');
  assert.equal(existsSync(htmlFile), true);

  // 3) 异常非数值 uniqueIps 回退为 0，绝不渲染出 NaN
  updateLandingPageStats({ htmlPath: htmlFile, summary: { connected: true, uniqueIps: 'invalid-number' } });
  const safeHtml = readFileSync(htmlFile, 'utf8');
  assert.doesNotMatch(safeHtml, /NaN/);
  assert.match(safeHtml, /累计已有 <strong>0<\/strong> 个独立 IP/);
});
