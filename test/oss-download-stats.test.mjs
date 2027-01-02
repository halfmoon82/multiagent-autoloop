import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  computeGlobalIpId,
  evaluateDownloadBudget,
  loadOrCreateHmacSecret,
  normalizeClientIp,
  openDownloadStatsDb,
  parseAccessLogLine,
  renderLandingPageStats,
  updateLandingPageStats,
} from '../scripts/lib/oss-download-stats.mjs';
import { createOssClient } from '../scripts/lib/oss-logs.mjs';
import { publishSiteFiles, runSitePublish } from '../scripts/site-publish.mjs';
import { runSiteStatsSync } from '../scripts/site-stats-sync.mjs';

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
    '2001:db8::88 - - [13/Dec/2026:09:05:12 +0800] "GET https://dl.nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg HTTP/2.0" 200 94371840 "-" "Electron"',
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
    // 主域名（经 Cloudflare 缓存，日志不全）不进网页下载统计
    '198.51.100.7 - - [11/Dec/2026:10:15:40 +0800] "GET https://nomoto.socialmore.net/releases/v2.0.0/multiagent-autoloop-2.0.0.tar.gz HTTP/1.1" 200 100 "-" "curl"',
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
    for (const plain of [ipA, ipB, '203.0.113', '198.51.100', ipC, ipCShort, '2001:0db8', '2001:db8']) {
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
    '<!-- STATS:BEGIN -->',
    '<div class="stats-bar" role="status"><strong>OSS 独立下载统计：</strong>占位</div>',
    '<!-- STATS:END -->',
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

// ---- 仅网页下载统计（dl. 主机、会话、幂等、切日、预算、成对标记、同步与发布） ----

const GIB = 1024 ** 3;
// 阿里云 OSS 访问日志字段序列（官方文档格式：CLF 前缀 + SentBytes RequestTime "Referer" "User-Agent" "HostName" …），IP 为文档保留段
function aliyunLine({ ip, time, method = 'GET', path, status = 200, bytes = 1024, host = 'dl.nomoto.socialmore.net', ua = 'Mozilla/5.0' }) {
  return `${ip} - - [${time}] "${method} ${path} HTTP/1.1" ${status} ${bytes} 812 "-" "${ua}" "${host}" "675BE5A2C1F0A93231D5E0A1" "true" "-" "GetObject" "nomoto-dl-hk" "${path.slice(1)}" ${bytes} 640 "-" 291 "-" - "-" "standard" "-" "-" "-"`;
}
const TAR = '/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz';
const APK = '/releases/app-v2.1.0/nomoto-2026-12-13-v2.1.0.apk';

test('阿里云 OSS 日志格式：按 HostName 只认 dl.，主域名/bucket 默认域名排除；无域名行仅在独立前缀时接纳；带转义引号的 UA 也能解析', () => {
  const dl = parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: APK, bytes: 5333705, ua: 'okhttp \\"x\\" 4.12' }));
  assert.equal(dl?.host, 'dl.nomoto.socialmore.net');
  assert.equal(dl?.bytes, 5333705);
  assert.equal(dl?.tag, 'app-v2.1.0');
  assert.equal(dl?.timestamp, '2026-12-13T07:59:30.000Z');
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: APK, host: 'nomoto.socialmore.net' })), null);
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: APK, host: 'nomoto-dl-hk.oss-cn-hongkong.aliyuncs.com' })), null);
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: APK, method: 'HEAD' })), null);
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: APK, status: 304, bytes: 0 })), null);
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: `${APK}.sha256` })), null);
  assert.equal(parseAccessLogLine(aliyunLine({ ip: '198.51.100.20', time: '13/Dec/2026:15:59:30 +0800', path: '/index.html' })), null);
  const hostless = `198.51.100.21 - - [13/Dec/2026:15:59:30 +0800] "GET ${TAR} HTTP/1.1" 200 1024 "-" "curl"`;
  assert.equal(parseAccessLogLine(hostless, { allowHostless: false }), null);
  assert.equal(parseAccessLogLine(hostless, { allowHostless: true })?.host, null);
  assert.equal(parseAccessLogLine(`198.51.100.21 - - [13/Dec/2026:15:59:30 +0800] "GET https://dl.nomoto.socialmore.net${TAR} HTTP/1.1" 200 1024 "-" "curl"`, { allowHostless: false })?.host, 'dl.nomoto.socialmore.net');
});

test('会话合并（0/29/31 分钟）、按日志对象幂等（同 ETag 跳过、新 ETag 照常处理）、北京时间零点切日、本月流量累计、DB 零明文 IP', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'web-stats-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = openDownloadStatsDb({ dbPath: join(dir, 'stats.sqlite'), secretPath: join(dir, 'hmac.key'), createSecretIfMissing: true });
  const ipA = '203.0.113.61';
  const ipB = '198.51.100.62';
  const ipC = '2001:db8::63';
  const objA = [
    // ipA tar：0 分钟两条（200 + 206）、29 分钟一条 → 同一会话；再过 31 分钟 → 新会话
    aliyunLine({ ip: ipA, time: '13/Dec/2026:10:00:00 +0800', path: TAR, bytes: 2 * GIB }),
    aliyunLine({ ip: ipA, time: '13/Dec/2026:10:00:00 +0800', path: TAR, status: 206, bytes: GIB }),
    aliyunLine({ ip: ipA, time: '13/Dec/2026:10:29:00 +0800', path: TAR, status: 206, bytes: GIB }),
    aliyunLine({ ip: ipA, time: '13/Dec/2026:11:00:00 +0800', path: TAR, bytes: GIB }),
    // 同 IP 换平台：人数不加，次数 +1
    aliyunLine({ ip: ipA, time: '13/Dec/2026:11:00:00 +0800', path: APK, bytes: GIB }),
    // ipB 北京时间 12-13 23:59:59 首次出现（UTC 15:59:59）→ 算 12-13
    aliyunLine({ ip: ipB, time: '13/Dec/2026:23:59:59 +0800', path: APK, bytes: 0 }),
    // 主域名、HEAD 不计
    aliyunLine({ ip: '198.51.100.99', time: '13/Dec/2026:12:00:00 +0800', path: TAR, host: 'nomoto.socialmore.net' }),
    aliyunLine({ ip: '198.51.100.98', time: '13/Dec/2026:12:00:00 +0800', path: TAR, method: 'HEAD' }),
  ].join('\n');
  const first = await store.ingestLogText(objA, { objectKey: 'logs/nomoto-dl-hk2026-12-13-15-00-00-0001', etag: 'E1', now: '2026-12-13T16:10:00.000Z' });
  assert.deepEqual({ ...first }, { skipped: false, lines: 8, accepted: 6, unparsable: 0 });

  const budgetOpts = { budgetCny: 100, unitPricePerGb: 1 };
  let s = store.getWebSummary({ now: '2026-12-13T15:59:59.000Z', ...budgetOpts });
  assert.equal(s.people, 2);
  assert.equal(s.downloads, 4, 'tar 两个会话 + ipA apk + ipB apk');
  assert.equal(s.today, 2, '北京时间 12-13 当天新增 2 人');
  assert.equal(s.budget.monthBytes, 6 * GIB);
  assert.equal(s.updatedAt, '2026-12-13T16:10:00.000Z');

  // 同对象同 ETag 重放：跳过，不重复计数
  const again = await store.ingestLogText(objA, { objectKey: 'logs/nomoto-dl-hk2026-12-13-15-00-00-0001', etag: 'E1' });
  assert.equal(again.skipped, true);
  assert.equal(store.isProcessed('logs/nomoto-dl-hk2026-12-13-15-00-00-0001', 'E1'), true);
  assert.equal(store.getWebSummary({ now: '2026-12-13T15:59:59.000Z', ...budgetOpts }).downloads, 4);

  // 北京时间 12-14 00:00:00（UTC 16:00:00）新 IP → 算 12-14；老 IP 再来不算新增
  const objB = [
    aliyunLine({ ip: ipC, time: '14/Dec/2026:00:00:00 +0800', path: TAR, bytes: 0 }),
    aliyunLine({ ip: ipA, time: '14/Dec/2026:00:10:00 +0800', path: TAR, bytes: 0 }),
  ].join('\n');
  await store.ingestLogText(objB, { objectKey: 'logs/obj-b', etag: 'E1', now: '2026-12-13T16:20:00.000Z' });
  s = store.getWebSummary({ now: '2026-12-13T16:30:00.000Z', ...budgetOpts });
  assert.equal(s.people, 3);
  assert.equal(s.today, 1, '跨过北京时间零点后今日只算 ipC');
  assert.equal(s.downloads, 6);

  // 同 key 换 ETag（对象被重写）照常处理
  const changed = await store.ingestLogText(aliyunLine({ ip: ipC, time: '14/Dec/2026:05:00:00 +0800', path: APK, bytes: 0 }), { objectKey: 'logs/obj-b', etag: 'E2' });
  assert.equal(changed.skipped, false);
  assert.equal(store.getWebSummary({ now: '2026-12-13T16:30:00.000Z', ...budgetOpts }).downloads, 7);

  // 整份对象无法解析：报错且不登记为已处理
  await assert.rejects(() => store.ingestLogText('garbage line\nanother', { objectKey: 'logs/bad', etag: 'X' }), /无法解析/);
  assert.equal(store.isProcessed('logs/bad', 'X'), false);
  store.close();

  for (const name of readdirSync(dir)) {
    if (!name.includes('sqlite')) continue;
    const raw = readFileSync(join(dir, name));
    for (const plain of [ipA, ipB, ipC, '203.0.113', '198.51.100', '2001:db8']) {
      assert.equal(raw.includes(Buffer.from(plain, 'utf8')), false, `${name} 严禁落盘明文 IP 片段: ${plain}`);
    }
  }
});

const NESTED_PAGE = (lang = 'zh-CN') => [
  `<!doctype html><html lang="${lang}"><body><section id="download">`,
  '<a class="pkg" href="https://dl.nomoto.socialmore.net/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz">tar</a>',
  '<!-- STATS:BEGIN -->',
  '<div class="stats-bar" role="status"><div class="inner"><div>旧</div></div><small>示例数据</small></div>',
  '<!-- STATS:END -->',
  '<div class="after"><p>下载卡保留</p></div>',
  '<code>https://dl.nomoto.socialmore.net/</code>',
  '</section></body></html>',
].join('\n');

test('成对标记替换：嵌套统计栏整体替换不截断页面；标记缺失或重复报错；中英文按页面语言渲染', () => {
  const summary = { web: true, people: 1284, downloads: 3916, today: 27, updatedAt: '2026-12-13T03:40:00.000Z', budget: { exhausted: false } };
  const out = renderLandingPageStats(NESTED_PAGE(), summary);
  const inner = out.match(/<!-- STATS:BEGIN -->([\s\S]*?)<!-- STATS:END -->/)[1];
  assert.match(inner, /data-stat="people">1,284</);
  assert.match(inner, /data-stat="downloads">3,916</);
  assert.match(inner, /data-stat="today">27</);
  assert.match(inner, /data-stat="updated">2026-12-13 11:40（UTC\+8）</);
  assert.doesNotMatch(out, /旧|示例数据/);
  assert.ok(out.includes('<div class="after"><p>下载卡保留</p></div>\n<code>'), '标记之后的内容必须完整保留');
  assert.ok(out.endsWith('</section></body></html>'));
  assert.equal((inner.match(/<div\b/g) || []).length, (inner.match(/<\/div>/g) || []).length);

  const en = renderLandingPageStats(NESTED_PAGE('en'), summary);
  assert.match(en, /1,284<\/b> people/);
  assert.match(en, /2026-12-13 11:40 \(UTC\+8\)/);

  assert.throws(() => renderLandingPageStats('<html><div class="stats-bar">x</div></html>', summary), /成对标记/);
  assert.throws(() => renderLandingPageStats(`${NESTED_PAGE()}<!-- STATS:BEGIN --><!-- STATS:END -->`, summary), /成对标记/);
  assert.throws(() => renderLandingPageStats('<!-- STATS:END -->x<!-- STATS:BEGIN -->', summary), /成对标记/);
});

test('预算 49%/50%/80%/100%：前三档正常渲染保留 dl. 链接，100% 显示额度用完并把下载链接切回主域名', () => {
  const levels = [[49, 'ok'], [50, '50'], [80, '80'], [100, 'exhausted']];
  for (const [pct, level] of levels) {
    const budget = evaluateDownloadBudget({ monthBytes: pct * GIB, budgetCny: 100, unitPricePerGb: 1 });
    assert.equal(budget.level, level, `${pct}%`);
    const out = renderLandingPageStats(NESTED_PAGE(), { web: true, people: 1, downloads: 1, today: 0, updatedAt: null, budget });
    if (level === 'exhausted') {
      assert.match(out, /本月统计下载额度已用完，下载照常，统计暂停/);
      assert.doesNotMatch(out, /href="https:\/\/dl\./);
      assert.ok(out.includes('href="https://nomoto.socialmore.net/releases/v2.1.0/multiagent-autoloop-2.1.0.tar.gz"'));
    } else {
      assert.doesNotMatch(out, /额度已用完/);
      assert.ok(out.includes('href="https://dl.nomoto.socialmore.net/releases/'));
    }
  }
  const en = renderLandingPageStats(NESTED_PAGE('en'), { web: true, people: 0, downloads: 0, today: 0, budget: evaluateDownloadBudget({ monthBytes: 101 * GIB, budgetCny: 100, unitPricePerGb: 1 }) });
  assert.match(en, /budget is used up; downloads still work, stats are paused/);
  assert.throws(() => evaluateDownloadBudget({ monthBytes: 1, budgetCny: 0, unitPricePerGb: 1 }), /预算/);
});

// 内存版 OSS：按 <bucket>.<endpoint> 路由，支持列表（分页）、GET、PUT
function fakeOss(buckets, { pageSize = 1000, failWith = null, corruptReadOf = null } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const bucket = u.hostname.split('.')[0];
    const method = init.method || 'GET';
    calls.push({ method, url: String(url), headers: init.headers || {} });
    if (failWith) return new Response('err', { status: failWith });
    const store = buckets[bucket];
    if (!store) return new Response('NoSuchBucket', { status: 404 });
    const key = decodeURIComponent(u.pathname.slice(1));
    if (method === 'GET' && !key) {
      const prefix = u.searchParams.get('prefix') || '';
      const marker = u.searchParams.get('marker') || '';
      const keys = [...store.keys()].sort().filter(k => k.startsWith(prefix) && k > marker);
      const page = keys.slice(0, pageSize);
      const xml = `<?xml version="1.0"?><ListBucketResult><IsTruncated>${keys.length > pageSize}</IsTruncated>${keys.length > pageSize ? `<NextMarker>${page.at(-1)}</NextMarker>` : ''}${page.map(k => `<Contents><Key>${k.replace(/&/g, '&amp;')}</Key><LastModified>${store.get(k).lastModified || '2026-12-13T08:00:00.000Z'}</LastModified><ETag>"${store.get(k).etag || 'E'}"</ETag><Size>${store.get(k).body.length}</Size></Contents>`).join('')}</ListBucketResult>`;
      return new Response(xml, { status: 200 });
    }
    if (method === 'GET') {
      const obj = store.get(key);
      if (!obj) return new Response('NoSuchKey', { status: 404 });
      const body = corruptReadOf === key && obj.writes > 0 && obj.body.toString().includes('NEW') ? Buffer.from('corrupted') : obj.body;
      return new Response(body, { status: 200 });
    }
    if (method === 'PUT') {
      const prev = store.get(key);
      store.set(key, { body: Buffer.from(init.body), headers: init.headers, etag: 'P', writes: (prev?.writes || 0) + 1 });
      return new Response('', { status: 200 });
    }
    return new Response('bad', { status: 400 });
  };
  return { fetchImpl, calls };
}

test('OSS 客户端：V1 签名头可复算、对象名编码、列表分页与 --since 过滤；报错不带凭据', async () => {
  const logs = new Map([
    ['logs/a&1', { body: Buffer.from('x'), etag: 'E1', lastModified: '2026-12-12T00:00:00.000Z' }],
    ['logs/b', { body: Buffer.from('y'), etag: 'E2', lastModified: '2026-12-13T00:00:00.000Z' }],
    ['logs/c', { body: Buffer.from('z'), etag: 'E3', lastModified: '2026-12-13T01:00:00.000Z' }],
  ]);
  const { fetchImpl, calls } = fakeOss({ 'nomoto-dl-logs-hk': logs }, { pageSize: 2 });
  const fixedNow = new Date('2026-12-13T08:00:00.000Z');
  const client = createOssClient({ accessKeyId: 'AKIDTEST', accessKeySecret: 'secret-test', endpoint: 'https://oss-cn-hongkong.aliyuncs.com/', bucket: 'nomoto-dl-logs-hk', fetchImpl, now: () => fixedNow });
  const all = await client.listAllObjects({ prefix: 'logs/' });
  assert.deepEqual(all.map(o => [o.key, o.etag]), [['logs/a&1', 'E1'], ['logs/b', 'E2'], ['logs/c', 'E3']]);
  assert.equal(calls.filter(c => c.method === 'GET').length, 2, '分页取两次');
  assert.deepEqual((await client.listAllObjects({ prefix: 'logs/', since: '2026-12-13T00:00:00Z' })).map(o => o.key), ['logs/b', 'logs/c']);

  assert.equal(await client.getObjectText('logs/a&1'), 'x');
  const getCall = calls.at(-1);
  assert.equal(getCall.url, 'https://nomoto-dl-logs-hk.oss-cn-hongkong.aliyuncs.com/logs/a%261');
  const expectedSig = createHmac('sha1', 'secret-test').update(`GET\n\n\n${fixedNow.toUTCString()}\n/nomoto-dl-logs-hk/logs/a&1`).digest('base64');
  assert.equal(getCall.headers.authorization, `OSS AKIDTEST:${expectedSig}`);

  const failing = createOssClient({ accessKeyId: 'AKIDTEST', accessKeySecret: 'secret-test', endpoint: 'oss-cn-hongkong.aliyuncs.com', bucket: 'nomoto-dl-logs-hk', fetchImpl: fakeOss({}, { failWith: 403 }).fetchImpl });
  await assert.rejects(() => failing.getObjectText('logs/b'), err => err.status === 403 && !/AKIDTEST|secret-test/.test(err.message));
  assert.throws(() => createOssClient({ accessKeyId: 'a', accessKeySecret: 'b', endpoint: 'evil.com/path?x', bucket: 'nomoto-dl-logs-hk' }), /endpoint/);
  assert.throws(() => createOssClient({ accessKeyId: 'a', accessKeySecret: 'b', endpoint: 'oss-cn-hongkong.aliyuncs.com', bucket: '../x' }), /bucket/);
});

test('统计同步端到端：拉取日志 → 两页同步上传（no-cache）→ 重复运行不重复计数 → 预算耗尽切回主域名 → 连续 3 次失败告警', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'web-stats-sync-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const zh = join(dir, 'index.html');
  const en = join(dir, 'en.html');
  writeFileSync(zh, NESTED_PAGE());
  writeFileSync(en, NESTED_PAGE('en'));
  const logs = new Map([
    ['access/nomoto-dl-hk2026-12-13-09-00-00-0001', { etag: 'L1', body: Buffer.from([
      aliyunLine({ ip: '203.0.113.71', time: '13/Dec/2026:17:00:00 +0800', path: TAR, bytes: 30 * GIB }),
      aliyunLine({ ip: '203.0.113.71', time: '13/Dec/2026:17:10:00 +0800', path: TAR, status: 206, bytes: 10 * GIB }),
    ].join('\n')) }],
    ['access/nomoto-dl-hk2026-12-13-10-00-00-0002', { etag: 'L2', body: Buffer.from(aliyunLine({ ip: '198.51.100.72', time: '13/Dec/2026:18:00:00 +0800', path: APK, bytes: 15 * GIB })) }],
    ['other/ignored', { etag: 'L3', body: Buffer.from('not a log') }],
  ]);
  const site = new Map();
  const oss = fakeOss({ 'nomoto-dl-logs-hk': logs, 'nomoto-site': site });
  const env = {
    OSS_ACCESS_KEY_ID: 'AKIDTEST', OSS_ACCESS_KEY_SECRET: 'secret-test', OSS_ENDPOINT: 'oss-cn-hongkong.aliyuncs.com',
    OSS_LOG_BUCKET: 'nomoto-dl-logs-hk', OSS_LOG_PREFIX: 'access/', OSS_SITE_BUCKET: 'nomoto-site',
    STATS_DB_PATH: join(dir, 'stats.sqlite'), STATS_SECRET_PATH: join(dir, 'hmac.key'),
    SITE_HTML_PATHS: `${zh},${en}`, DL_MONTHLY_BUDGET_CNY: '100', DL_EGRESS_UNIT_PRICE_CNY_PER_GB: '1',
  };
  const logFile = join(dir, 'sync.log');
  const now = () => new Date('2026-12-13T10:30:00.000Z');
  const run = (extraEnv = {}, fetchImpl = oss.fetchImpl) => runSiteStatsSync({ argv: ['--publish', '--log-file', logFile], env: { ...env, ...extraEnv }, fetchImpl, now });

  const first = await run();
  assert.equal(first.ingested, 2);
  assert.deepEqual([first.summary.people, first.summary.downloads, first.summary.today], [2, 2, 2]);
  assert.equal(first.summary.budget.level, '50', '55 GiB × 1 元 / 100 元 = 55%');
  assert.deepEqual(first.published.map(p => p.key), ['index.html', 'en.html']);
  for (const key of ['index.html', 'en.html']) {
    assert.equal(site.get(key).headers['cache-control'], 'no-cache');
    assert.match(site.get(key).body.toString(), /data-stat="people">2</);
  }
  assert.match(site.get('en.html').body.toString(), /people/);
  assert.match(readFileSync(logFile, 'utf8'), /ALERT .*55%.*50% 预算线/);

  const second = await run();
  assert.equal(second.ingested, 0);
  assert.equal(second.skipped, 2);
  assert.deepEqual([second.summary.people, second.summary.downloads], [2, 2], '重复运行不重复计数');
  assert.equal((readFileSync(logFile, 'utf8').match(/ALERT/g) || []).length, 1, '同月同档预算告警只记一次');

  logs.set('access/nomoto-dl-hk2026-12-13-11-00-00-0003', { etag: 'L4', body: Buffer.from(aliyunLine({ ip: '198.51.100.73', time: '13/Dec/2026:18:20:00 +0800', path: TAR, bytes: 50 * GIB })) });
  const third = await run();
  assert.equal(third.summary.budget.exhausted, true);
  const zhOut = site.get('index.html').body.toString();
  assert.match(zhOut, /本月统计下载额度已用完/);
  assert.doesNotMatch(zhOut, /href="https:\/\/dl\./);
  assert.match(readFileSync(logFile, 'utf8'), /预算耗尽：下载链接切回主域名/);
  assert.equal(readFileSync(zh, 'utf8'), NESTED_PAGE(), '模板文件本身不被改写');

  const broken = fakeOss({}, { failWith: 500 }).fetchImpl;
  for (let i = 0; i < 3; i += 1) await assert.rejects(() => run({}, broken), /HTTP 500/);
  const logText = readFileSync(logFile, 'utf8');
  assert.match(logText, /ERROR 统计同步失败（连续 1 次）/);
  assert.match(logText, /ALERT 统计同步失败（连续 3 次）/);
  assert.doesNotMatch(logText, /secret-test/);
  await run();
  assert.match(readFileSync(logFile, 'utf8').trim().split('\n').at(-1), /^\S+ OK /);

  await assert.rejects(() => runSiteStatsSync({ argv: [], env: { ...env, OSS_LOG_BUCKET: '' }, fetchImpl: oss.fetchImpl, now }), /OSS_LOG_BUCKET/);
});

test('页面发布：需 --confirm-publish；上传六个文件；回读校验失败时回传上一版并报错', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'site-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const siteDir = join(dir, 'site');
  const outDir = join(dir, 'out');
  mkdirSync(siteDir);
  writeFileSync(join(siteDir, 'index.html'), NESTED_PAGE());
  writeFileSync(join(siteDir, 'en.html'), NESTED_PAGE('en'));
  writeFileSync(join(siteDir, 'harness.html'), '<!doctype html><title>长文</title><p>无统计栏的页面原样发布</p>');
  for (const f of ['robots.txt', 'sitemap.xml', 'llms.txt']) writeFileSync(join(siteDir, f), `${f}\n`);
  const site = new Map();
  const { fetchImpl } = fakeOss({ 'nomoto-site': site });
  const env = {
    OSS_ACCESS_KEY_ID: 'AKIDTEST', OSS_ACCESS_KEY_SECRET: 'secret-test', OSS_ENDPOINT: 'oss-cn-hongkong.aliyuncs.com', OSS_SITE_BUCKET: 'nomoto-site',
    STATS_DB_PATH: join(dir, 'stats.sqlite'), STATS_SECRET_PATH: join(dir, 'hmac.key'), DL_MONTHLY_BUDGET_CNY: '100', DL_EGRESS_UNIT_PRICE_CNY_PER_GB: '1',
  };
  openDownloadStatsDb({ dbPath: env.STATS_DB_PATH, secretPath: env.STATS_SECRET_PATH, createSecretIfMissing: true }).close();

  await assert.rejects(() => runSitePublish({ argv: ['--site-dir', siteDir], env, fetchImpl }), /--confirm-publish/);
  assert.equal(site.size, 0);
  const dry = await runSitePublish({ argv: ['--site-dir', siteDir, '--dry-run', '--out-dir', outDir], env, fetchImpl });
  assert.equal(dry.files.length, 6);
  assert.equal(readFileSync(join(outDir, 'harness.html'), 'utf8'), '<!doctype html><title>长文</title><p>无统计栏的页面原样发布</p>');
  assert.match(readFileSync(join(outDir, 'index.html'), 'utf8'), /data-stat="people">0</);
  assert.equal(site.size, 0);

  const pub = await runSitePublish({ argv: ['--site-dir', siteDir, '--confirm-publish'], env, fetchImpl });
  assert.deepEqual(pub.published.map(p => p.key), ['index.html', 'en.html', 'harness.html', 'robots.txt', 'sitemap.xml', 'llms.txt']);
  assert.equal(site.get('sitemap.xml').headers['content-type'], 'application/xml; charset=utf-8');
  assert.equal(site.get('index.html').headers['cache-control'], 'no-cache');
  assert.equal(site.get('index.html').headers['x-oss-object-acl'], 'public-read');
  assert.equal(site.get('en.html').headers['x-oss-object-acl'], 'public-read');
  assert.equal(site.get('harness.html').headers['x-oss-object-acl'], undefined);

  // 回读被篡改：回传上一版
  const before = site.get('index.html').body.toString();
  const corrupting = fakeOss({ 'nomoto-site': site }, { corruptReadOf: 'index.html' });
  const client = createOssClient({ accessKeyId: 'AKIDTEST', accessKeySecret: 'secret-test', endpoint: 'oss-cn-hongkong.aliyuncs.com', bucket: 'nomoto-site', fetchImpl: corrupting.fetchImpl });
  await assert.rejects(() => publishSiteFiles({ client, files: [{ key: 'index.html', body: 'NEW page' }] }), /回读校验失败.*已回传上一版/);
  assert.equal(site.get('index.html').body.toString(), before);
});

test('--publish 以 OSS 当前线上页为底只换统计栏：本地旧模板不覆盖新版布局，线上页读取异常中止不静默覆盖', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'web-stats-live-tpl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const zh = join(dir, 'index.html');
  const en = join(dir, 'en.html');
  writeFileSync(zh, NESTED_PAGE().replace('</body>', '<div id="tpl-ver">STALE-LOCAL-2.4.3</div></body>'));
  writeFileSync(en, NESTED_PAGE('en').replace('</body>', '<div id="tpl-ver">STALE-LOCAL-EN-2.4.3</div></body>'));

  const liveZh = NESTED_PAGE().replace('</body>', '<div id="tpl-ver">LIVE-2.5.0-LAYOUT</div></body>');
  const liveEn = NESTED_PAGE('en').replace('</body>', '<div id="tpl-ver">LIVE-EN-2.5.0-LAYOUT</div></body>');
  const site = new Map([
    ['index.html', { body: Buffer.from(liveZh), etag: 'S0', writes: 0 }],
    ['en.html', { body: Buffer.from(liveEn), etag: 'S0', writes: 0 }],
  ]);
  const oss = fakeOss({ 'nomoto-dl-logs-hk': new Map(), 'nomoto-site': site });
  const env = {
    OSS_ACCESS_KEY_ID: 'AKIDTEST', OSS_ACCESS_KEY_SECRET: 'secret-test', OSS_ENDPOINT: 'oss-cn-hongkong.aliyuncs.com',
    OSS_LOG_BUCKET: 'nomoto-dl-logs-hk', OSS_LOG_PREFIX: 'access/', OSS_SITE_BUCKET: 'nomoto-site',
    STATS_DB_PATH: join(dir, 'stats.sqlite'), STATS_SECRET_PATH: join(dir, 'hmac.key'),
    SITE_HTML_PATHS: `${zh},${en}`, DL_MONTHLY_BUDGET_CNY: '100', DL_EGRESS_UNIT_PRICE_CNY_PER_GB: '1',
  };
  const now = () => new Date('2026-12-13T10:30:00.000Z');
  const run = (fetchImpl = oss.fetchImpl) => runSiteStatsSync({ argv: ['--publish'], env, fetchImpl, now });

  await run();
  assert.match(site.get('index.html').body.toString(), /LIVE-2\.5\.0-LAYOUT/, '本地旧模板不得覆盖 OSS 线上新版布局');
  assert.doesNotMatch(site.get('index.html').body.toString(), /STALE-LOCAL/);
  assert.match(site.get('en.html').body.toString(), /LIVE-EN-2\.5\.0-LAYOUT/);
  assert.match(site.get('index.html').body.toString(), /data-stat="people">0</);

  // 模拟新版本网站上线：OSS 页面换成 2.6.0 布局，下一轮统计同步不得把它退回旧版
  const liveNewLayout = site.get('index.html').body.toString().replace('LIVE-2.5.0-LAYOUT', 'LIVE-2.6.0-NEW-LAYOUT');
  site.set('index.html', { body: Buffer.from(liveNewLayout), etag: 'S1', writes: 1 });
  await run();
  assert.match(site.get('index.html').body.toString(), /LIVE-2\.6\.0-NEW-LAYOUT/);
  assert.doesNotMatch(site.get('index.html').body.toString(), /STALE-LOCAL/);

  // 线上页 GET 返回 503（非 404）：必须拒绝并中止，不得拿本地模板覆盖，页面字节保持不变
  const beforeBody = site.get('index.html').body.toString();
  const siteDownFetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname.startsWith('nomoto-site.') && (init.method || 'GET') === 'GET' && u.pathname.endsWith('index.html')) {
      return new Response('site read error', { status: 503 });
    }
    return oss.fetchImpl(url, init);
  };
  await assert.rejects(() => run(siteDownFetch), /HTTP 503/);
  assert.equal(site.get('index.html').body.toString(), beforeBody, '读取线上页失败时 OSS 页面不被本地模板覆盖');

  // 只有 OSS 尚无页面（404 首次初始化）才回落本地模板
  site.delete('en.html');
  await run();
  assert.ok(site.get('en.html'), 'OSS 首次无页面时用本地模板初始化');
});
