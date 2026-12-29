// 零明文 IP 全站独立下载去重统计与公开落地页静态回写（R8 / Spec §4.1）：
// - 强制 0600 权限 32 字节密钥，以 HMAC-SHA256(secret, "global\0" + normalizedIp) 计算持久去重标识；
// - SQLite 表 global_sources(id PRIMARY KEY, first_seen TEXT) 绝不落盘明文 IP，且不随单版 seal(tag) 删除；
// - 仅统计 HTTP 200/206 GET 正式包路径，解析日志时间窗并原子静态回写 index.html（未接入如实显示「暂未接入」）。
// 仅网页下载统计（Spec 2026-12-13 §4）：只认 dl. 主机；人数/次数/今日新增；30 分钟会话合并；
// processed_logs 按日志对象幂等；按 <!-- STATS:BEGIN/END --> 成对标记替换；预算 50/80/100%（100% 切回主域名）。
import { createHmac, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip } from 'node:zlib';

export const DL_HOST = 'dl.nomoto.socialmore.net';
export const MAIN_HOST = 'nomoto.socialmore.net';
const SESSION_GAP_MS = 30 * 60_000;
const UTC8_MS = 8 * 3600_000;
const GIB = 1024 ** 3;
const RELEASE_ASSET_PATH_RE = /^\/releases\/((?:app-|desktop-)?v\d+\.\d+\.\d+)\/([^/?#]+\.(?:apk|dmg|tar\.gz|tgz|zip))$/;
// CLF 前缀 + 可选字节数 + 可选阿里云 OSS 访问日志尾段（RequestTime "Referer" "User-Agent" "HostName" …）
const CLF_LINE_RE = /^\s*(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"([A-Z]+)\s+(\S+)(?:\s+HTTP\/[0-9.]+)?"\s+(\d{3})\b(?:\s+(\d+|-)(?:\s+(?:\d+|-)\s+"(?:[^"\\]|\\.)*"\s+"(?:[^"\\]|\\.)*"\s+"([^"]*)")?)?/;
const CLF_TIME_RE = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4}|Z)$/;
const STATS_BEGIN = '<!-- STATS:BEGIN -->';
const STATS_END = '<!-- STATS:END -->';
const DL_HREF = `href="https://${DL_HOST}/`;
const MAIN_HREF = `href="https://${MAIN_HOST}/`;

const MONTHS = Object.freeze({
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
});

const STATS_FOOTNOTE = '统计口径：仅统计成功下载正式发行包（控制台归档、Android APK、macOS DMG）的独立出口 IP，排除 HTML 访问、校验文件、探测与失败请求；同一出口 IP 跨版本、跨平台或断点重试全站只计 1 次（共享网络出口合并计数）。当前不采集任何客户端运行使用遥测。';

function resolveStamp(now) {
  if (typeof now === 'function') return String(now());
  if (typeof now === 'string' && now.trim()) return new Date(now).toISOString();
  return new Date().toISOString();
}

function writeAtomicText(targetPath, content, mode = 0o644) {
  const abs = resolve(targetPath);
  mkdirSync(dirname(abs), { recursive: true });
  const stage = `${abs}.stage-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(stage, content, { encoding: 'utf8', mode });
    chmodSync(stage, mode);
    renameSync(stage, abs);
  } catch (error) {
    rmSync(stage, { force: true });
    throw error;
  }
}

export function loadOrCreateHmacSecret(secretPath, { createIfMissing = false } = {}) {
  if (typeof secretPath !== 'string' || !secretPath.trim()) {
    throw new Error('必须提供 HMAC 密钥文件路径');
  }
  const abs = resolve(secretPath);
  if (!existsSync(abs)) {
    if (!createIfMissing) {
      throw new Error(`HMAC 密钥文件不存在：${abs}`);
    }
    mkdirSync(dirname(abs), { recursive: true });
    const generated = randomBytes(32);
    try {
      writeFileSync(abs, generated, { mode: 0o600, flag: 'wx' });
      chmodSync(abs, 0o600);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
  }

  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error('HMAC 密钥文件必须是普通文件（禁止符号链接）');
  }
  if (process.platform !== 'win32' && (st.mode & 0o077) !== 0) {
    throw new Error(`HMAC 密钥文件权限过宽，必须为 0600（当前 0${(st.mode & 0o777).toString(8)}）`);
  }

  const raw = readFileSync(abs);
  if (raw.length === 32) return raw;
  const trimmed = raw.toString('utf8').trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  throw new Error(`HMAC 密钥长度必须为 32 字节（当前 ${raw.length} 字节）`);
}

function parseIpv6Groups(addr) {
  let working = addr.toLowerCase();
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const v4 = working.slice(lastColon + 1);
    if (isIP(v4) !== 4) return null;
    const octets = v4.split('.').map(Number);
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const parts = working.split('::');
  if (parts.length > 2) return null;
  const left = parts[0] ? parts[0].split(':') : [];
  const right = parts.length === 2 && parts[1] ? parts[1].split(':') : [];
  const zeros = parts.length === 2 ? 8 - left.length - right.length : 0;
  if ((parts.length === 1 && left.length !== 8) || (parts.length === 2 && zeros < 1)) return null;

  const groups = [
    ...left.map(h => Number.parseInt(h, 16)),
    ...Array(zeros).fill(0),
    ...right.map(h => Number.parseInt(h, 16)),
  ];
  if (groups.length !== 8 || groups.some(n => !Number.isInteger(n) || n < 0 || n > 0xffff)) return null;
  return groups;
}

function formatCanonicalIpv6(groups) {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen >= 2 && curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestStart === -1) return groups.map(g => g.toString(16)).join(':');
  const left = groups.slice(0, bestStart).map(g => g.toString(16)).join(':');
  const right = groups.slice(bestStart + bestLen).map(g => g.toString(16)).join(':');
  return `${left}::${right}`;
}

export function normalizeClientIp(rawIp) {
  if (typeof rawIp !== 'string') return null;
  let candidate = rawIp.trim();
  if (!candidate) return null;
  if (candidate.startsWith('[') && candidate.endsWith(']')) {
    candidate = candidate.slice(1, -1).trim();
  }
  const version = isIP(candidate);
  if (version === 4) {
    if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(candidate)) return null;
    return candidate.split('.').map(part => String(Number(part))).join('.');
  }
  if (version === 6) {
    const groups = parseIpv6Groups(candidate);
    if (!groups) return null;
    if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
      return `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    }
    return formatCanonicalIpv6(groups);
  }
  return null;
}

export function computeGlobalIpId(secret, rawIp) {
  if (!Buffer.isBuffer(secret) || secret.length !== 32) {
    throw new Error('HMAC 密钥必须为 32 字节 Buffer');
  }
  const ip = normalizeClientIp(rawIp);
  if (!ip) {
    throw new Error('非法客户端 IP 地址');
  }
  return createHmac('sha256', secret).update('global\0', 'utf8').update(ip, 'utf8').digest('hex');
}

function parseLogTimestamp(rawTime) {
  const m = CLF_TIME_RE.exec(String(rawTime ?? '').trim());
  if (m) {
    const [, day, monRaw, year, hh, mm, ss, tzRaw] = m;
    const mon = MONTHS[monRaw.toLowerCase()];
    if (!mon) return null;
    const tz = tzRaw === 'Z' ? 'Z' : `${tzRaw.slice(0, 3)}:${tzRaw.slice(3)}`;
    const iso = `${year}-${mon}-${day.padStart(2, '0')}T${hh}:${mm}:${ss}${tz}`;
    const ms = Date.parse(iso);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T/.test(rawTime)) {
    const ms = Date.parse(rawTime);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  return null;
}

// allowHostless：日志行既无 HostName 字段也非完整 URL 时是否接纳（仅当 dl. 使用独立日志前缀/桶时可开）。
// 有主机信息时一律只认 dl.，主域名（经 Cloudflare 缓存）与 bucket 默认域名都不进统计。
export function parseAccessLogLine(line, { allowHostless = true } = {}) {
  const match = CLF_LINE_RE.exec(String(line ?? ''));
  if (!match) return null;
  const [, rawIp, rawTime, method, rawTarget, rawStatus, rawBytes, rawHost] = match;
  if (method !== 'GET') return null;
  const status = Number(rawStatus);
  if (status !== 200 && status !== 206) return null;
  const ip = normalizeClientIp(rawIp);
  if (!ip) return null;
  const timestamp = parseLogTimestamp(rawTime);
  if (!timestamp) return null;

  let host = rawHost && rawHost !== '-' ? rawHost.trim().toLowerCase().replace(/:\d+$/, '') : null;
  let pathname = null;
  if (rawTarget.startsWith('/') && !rawTarget.startsWith('//')) {
    pathname = rawTarget.split(/[?#]/)[0];
  } else if (/^https?:\/\//i.test(rawTarget)) {
    try {
      const parsedUrl = new URL(rawTarget);
      const urlHost = parsedUrl.hostname.toLowerCase();
      if (host && host !== urlHost) return null;
      host = urlHost;
      pathname = parsedUrl.pathname;
    } catch {
      return null;
    }
  }
  if (host ? host !== DL_HOST : !allowHostless) return null;
  if (!pathname || pathname.includes('..') || /%2e/i.test(pathname)) return null;

  const assetMatch = RELEASE_ASSET_PATH_RE.exec(pathname);
  if (!assetMatch) return null;
  const bytes = Number(rawBytes);
  return {
    ip,
    timestamp,
    method: 'GET',
    path: pathname,
    tag: assetMatch[1],
    asset: assetMatch[2],
    status,
    host,
    bytes: Number.isSafeInteger(bytes) && bytes > 0 ? bytes : 0,
  };
}

function utc8Iso(iso) {
  return new Date(Date.parse(iso) + UTC8_MS).toISOString();
}

function shiftIso(iso, ms) {
  return new Date(Date.parse(iso) + ms).toISOString();
}

// 预算：estimatedCost = monthBytes / 1GiB * 单价；≥50%/≥80% 告警，≥100% 耗尽（页面下载链接切回主域名）。
export function evaluateDownloadBudget({ monthBytes = 0, budgetCny, unitPricePerGb } = {}) {
  const budget = Number(budgetCny);
  const price = Number(unitPricePerGb);
  if (!(budget > 0) || !(price >= 0) || !Number.isFinite(price)) {
    throw new Error('预算配置无效：月预算（元）必须 > 0，流量单价（元/GB）必须 >= 0');
  }
  const bytes = Math.max(0, Number(monthBytes) || 0);
  const estimatedCost = (bytes / GIB) * price;
  const ratio = estimatedCost / budget;
  const level = ratio >= 1 ? 'exhausted' : ratio >= 0.8 ? '80' : ratio >= 0.5 ? '50' : 'ok';
  return { monthBytes: bytes, estimatedCost, budgetCny: budget, ratio, level, exhausted: level === 'exhausted' };
}

export function openDownloadStatsDb({ dbPath, secretPath, createSecretIfMissing = false } = {}) {
  if (!dbPath) throw new Error('必须提供 SQLite 数据库路径 dbPath');
  const secret = loadOrCreateHmacSecret(secretPath, { createIfMissing: createSecretIfMissing });
  const absDb = resolve(dbPath);
  mkdirSync(dirname(absDb), { recursive: true });
  const db = new DatabaseSync(absDb);
  try { chmodSync(absDb, 0o600); } catch { /* Windows 等不支持 POSIX 权限时忽略 */ }

  db.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE IF NOT EXISTS global_sources (
      id TEXT PRIMARY KEY,
      first_seen TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS release_sources (
      tag TEXT NOT NULL,
      source_id TEXT NOT NULL,
      first_seen TEXT NOT NULL,
      PRIMARY KEY (tag, source_id)
    );
    CREATE TABLE IF NOT EXISTS sealed_releases (
      tag TEXT PRIMARY KEY,
      unique_ips INTEGER NOT NULL,
      sealed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS stats_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS download_sessions (
      id INTEGER PRIMARY KEY,
      ip_hash TEXT NOT NULL,
      asset_key TEXT NOT NULL,
      started_at TEXT NOT NULL,
      last_at TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS download_sessions_lookup ON download_sessions (ip_hash, asset_key, last_at);
    CREATE TABLE IF NOT EXISTS daily_ips (
      day TEXT NOT NULL,
      ip_hash TEXT NOT NULL,
      PRIMARY KEY (day, ip_hash)
    );
    CREATE TABLE IF NOT EXISTS processed_logs (
      object_key TEXT PRIMARY KEY,
      etag TEXT,
      processed_at TEXT NOT NULL,
      lines INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS monthly_bytes (
      month TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL
    );
  `);

  const upsertGlobalStmt = db.prepare(`
    INSERT INTO global_sources (id, first_seen)
    VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET
      first_seen = CASE WHEN excluded.first_seen < global_sources.first_seen THEN excluded.first_seen ELSE global_sources.first_seen END
  `);
  const upsertReleaseStmt = db.prepare(`
    INSERT INTO release_sources (tag, source_id, first_seen)
    VALUES (?, ?, ?)
    ON CONFLICT(tag, source_id) DO UPDATE SET
      first_seen = CASE WHEN excluded.first_seen < release_sources.first_seen THEN excluded.first_seen ELSE release_sources.first_seen END
  `);
  const existsGlobalStmt = db.prepare('SELECT 1 FROM global_sources WHERE id = ?');
  const insertDailyStmt = db.prepare('INSERT OR IGNORE INTO daily_ips (day, ip_hash) VALUES (?, ?)');
  // 同一 (ip_hash, asset_key) 前后 30 分钟内的请求并入同一会话（200 与 206 同等参与）
  const findSessionStmt = db.prepare(`
    SELECT id FROM download_sessions
    WHERE ip_hash = ? AND asset_key = ? AND last_at >= ? AND started_at <= ?
    ORDER BY last_at DESC LIMIT 1
  `);
  const extendSessionStmt = db.prepare(`
    UPDATE download_sessions
    SET started_at = min(started_at, ?), last_at = max(last_at, ?), requests = requests + 1
    WHERE id = ?
  `);
  const insertSessionStmt = db.prepare('INSERT INTO download_sessions (ip_hash, asset_key, started_at, last_at) VALUES (?, ?, ?, ?)');
  const addMonthBytesStmt = db.prepare(`
    INSERT INTO monthly_bytes (month, bytes) VALUES (?, ?)
    ON CONFLICT(month) DO UPDATE SET bytes = monthly_bytes.bytes + excluded.bytes
  `);
  const getProcessedStmt = db.prepare('SELECT etag FROM processed_logs WHERE object_key = ?');
  const upsertProcessedStmt = db.prepare(`
    INSERT INTO processed_logs (object_key, etag, processed_at, lines) VALUES (?, ?, ?, ?)
    ON CONFLICT(object_key) DO UPDATE SET etag = excluded.etag, processed_at = excluded.processed_at, lines = excluded.lines
  `);
  const isSealedStmt = db.prepare('SELECT 1 FROM sealed_releases WHERE tag = ?');
  const countReleaseStmt = db.prepare('SELECT COUNT(*) AS cnt FROM release_sources WHERE tag = ?');
  const sealInsertStmt = db.prepare('INSERT OR IGNORE INTO sealed_releases (tag, unique_ips, sealed_at) VALUES (?, ?, ?)');
  const deleteReleaseSourcesStmt = db.prepare('DELETE FROM release_sources WHERE tag = ?');
  const getMetaAllStmt = db.prepare('SELECT key, value FROM stats_meta');
  const setMetaStmt = db.prepare('INSERT INTO stats_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const countGlobalStmt = db.prepare('SELECT COUNT(*) AS cnt FROM global_sources');
  const countSessionsStmt = db.prepare('SELECT COUNT(*) AS cnt FROM download_sessions');
  const countDailyStmt = db.prepare('SELECT COUNT(*) AS cnt FROM daily_ips WHERE day = ?');
  const getMonthBytesStmt = db.prepare('SELECT bytes FROM monthly_bytes WHERE month = ?');

  function readMetaMap() {
    const map = new Map();
    for (const row of getMetaAllStmt.all()) {
      map.set(String(row.key), String(row.value));
    }
    return map;
  }

  function isProcessed(objectKey, etag = null) {
    if (!objectKey) return false;
    const row = getProcessedStmt.get(String(objectKey));
    return Boolean(row) && (row.etag ?? null) === (etag ?? null);
  }

  // 整个日志对象在一个事务内写入并同时登记 processed_logs：要么全进要么全不进，重复读取不重复计数。
  async function ingestLines(lines, { now, objectKey = null, etag = null, allowHostless = true } = {}) {
    if (isProcessed(objectKey, etag)) return { skipped: true, lines: 0, accepted: 0, unparsable: 0 };
    const meta = readMetaMap();
    let minTs = meta.get('coverage_start') || null;
    let maxTs = meta.get('coverage_end') || null;
    const sealedCache = new Map();
    const checkSealed = tag => {
      if (!sealedCache.has(tag)) sealedCache.set(tag, Boolean(isSealedStmt.get(tag)));
      return sealedCache.get(tag);
    };

    let total = 0;
    let accepted = 0;
    let unparsable = 0;
    db.exec('BEGIN IMMEDIATE');
    try {
      for await (const line of lines) {
        if (!String(line).trim()) continue;
        total += 1;
        if (!CLF_LINE_RE.test(line)) { unparsable += 1; continue; }
        const rec = parseAccessLogLine(line, { allowHostless });
        if (!rec) continue;
        accepted += 1;
        // 仅向 SQLite 传入 HMAC-SHA256 摘要，明文 rec.ip 绝不进入任何 SQL 语句或磁盘页
        const globalId = computeGlobalIpId(secret, rec.ip);
        // shortcut: 「今日新增」按首次入库的日志时间归日，跨对象乱序到达时可能记到较晚一天；日志按小时投递，偏差可忽略
        if (!existsGlobalStmt.get(globalId)) insertDailyStmt.run(utc8Iso(rec.timestamp).slice(0, 10), globalId);
        upsertGlobalStmt.run(globalId, rec.timestamp);
        if (!checkSealed(rec.tag)) {
          upsertReleaseStmt.run(rec.tag, globalId, rec.timestamp);
        }
        const assetKey = `${rec.tag}/${rec.asset}`;
        const session = findSessionStmt.get(globalId, assetKey, shiftIso(rec.timestamp, -SESSION_GAP_MS), shiftIso(rec.timestamp, SESSION_GAP_MS));
        if (session) extendSessionStmt.run(rec.timestamp, rec.timestamp, session.id);
        else insertSessionStmt.run(globalId, assetKey, rec.timestamp, rec.timestamp);
        if (rec.bytes > 0) addMonthBytesStmt.run(utc8Iso(rec.timestamp).slice(0, 7), rec.bytes);
        if (!minTs || rec.timestamp < minTs) minTs = rec.timestamp;
        if (!maxTs || rec.timestamp > maxTs) maxTs = rec.timestamp;
      }
      // 整份对象没有一行符合访问日志格式：格式变了，拒绝登记为已处理，留给下次修复后重放
      if (total > 0 && unparsable === total) {
        throw new Error(`访问日志无法解析（${total} 行均不符合 CLF/阿里云 OSS 日志格式）${objectKey ? `：${objectKey}` : ''}`);
      }
      const stamp = resolveStamp(now);
      if (objectKey) upsertProcessedStmt.run(String(objectKey), etag ?? null, stamp, total);
      setMetaStmt.run('connected', '1');
      setMetaStmt.run('updated_at', stamp);
      setMetaStmt.run('last_ingest_at', stamp);
      if (minTs) setMetaStmt.run('coverage_start', minTs);
      if (maxTs) setMetaStmt.run('coverage_end', maxTs);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw error;
    }
    return { skipped: false, lines: total, accepted, unparsable };
  }

  return {
    isProcessed,

    async ingestLogFile(logPath, options = {}) {
      const absLog = resolve(logPath);
      if (!existsSync(absLog)) throw new Error(`访问日志文件不存在：${absLog}`);
      const rawStream = createReadStream(absLog);
      let input = rawStream;
      if (absLog.endsWith('.gz')) {
        const gunzip = createGunzip();
        rawStream.on('error', err => gunzip.destroy(err));
        input = rawStream.pipe(gunzip);
      }
      const rl = createInterface({ input, crlfDelay: Infinity });
      try {
        return await ingestLines(rl, options);
      } finally {
        rl.close();
        rawStream.destroy();
      }
    },

    ingestLogText(text, options = {}) {
      return ingestLines(String(text ?? '').split(/\r?\n/), options);
    },

    seal(tag, { now } = {}) {
      const cleanTag = String(tag ?? '').trim();
      if (!cleanTag) throw new Error('seal(tag) 需要非空 tag');
      const stamp = resolveStamp(now);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (!isSealedStmt.get(cleanTag)) {
          const cnt = Number(countReleaseStmt.get(cleanTag)?.cnt || 0);
          sealInsertStmt.run(cleanTag, cnt, stamp);
        }
        // 仅清理单版明细表；全站去重表 global_sources 永久保留，防止跨版本重复计数
        deleteReleaseSourcesStmt.run(cleanTag);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore */ }
        throw error;
      }
    },

    getSummary() {
      const meta = readMetaMap();
      const uniqueIps = Number(countGlobalStmt.get()?.cnt || 0);
      const connected = meta.get('connected') === '1' || uniqueIps > 0;
      return {
        connected,
        uniqueIps,
        coverageStart: meta.get('coverage_start') || null,
        coverageEnd: meta.get('coverage_end') || null,
        updatedAt: meta.get('updated_at') || null,
      };
    },

    // 网页下载统计口径：人数 = 全站去重 IP；次数 = 30 分钟会话数；今日新增 = 北京时间今天首次出现的 IP。
    getWebSummary({ now, budgetCny, unitPricePerGb } = {}) {
      const meta = readMetaMap();
      const nowUtc8 = utc8Iso(resolveStamp(now));
      const monthBytes = Number(getMonthBytesStmt.get(nowUtc8.slice(0, 7))?.bytes || 0);
      return {
        web: true,
        people: Number(countGlobalStmt.get()?.cnt || 0),
        downloads: Number(countSessionsStmt.get()?.cnt || 0),
        today: Number(countDailyStmt.get(nowUtc8.slice(0, 10))?.cnt || 0),
        updatedAt: meta.get('last_ingest_at') || null,
        month: nowUtc8.slice(0, 7),
        budget: evaluateDownloadBudget({ monthBytes, budgetCny, unitPricePerGb }),
      };
    },

    getMeta(key) {
      return readMetaMap().get(String(key)) ?? null;
    },

    setMeta(key, value) {
      setMetaStmt.run(String(key), String(value));
    },

    close() {
      db.close();
    },
  };
}

function formatUtc8Date(iso) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '未知';
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

function formatUtc8Minute(iso) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '未知';
  const shifted = new Date(ms + 8 * 3600_000).toISOString();
  return `${shifted.slice(0, 10)} ${shifted.slice(11, 16)}（UTC+8）`;
}

function formatCount(value) {
  const n = Number(value);
  return (Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0).toLocaleString('en-US');
}

const WEB_STATS_TEXT = Object.freeze({
  zh: {
    title: `网页下载统计（仅统计 ${DL_HOST} 的正式包下载）：`,
    people: '人',
    downloads: '次',
    today: '今日新增',
    updated: iso => (iso ? formatUtc8Minute(iso) : '尚无成功统计'),
    asOf: '统计截至',
    footnote: '最多约 1 小时延迟 · 按出口 IP 哈希去重，不存明文 IP；同一 IP 跨版本/跨平台只算 1 人；次数按 30 分钟会话合并；今日按北京时间零点切日；不含客户端自动更新。',
    refresh: '刷新',
    exhausted: '本月统计下载额度已用完，下载照常，统计暂停。',
  },
  en: {
    title: `Web download statistics (release packages downloaded from ${DL_HOST} only):`,
    people: 'people',
    downloads: 'downloads',
    today: 'new today',
    updated: iso => (iso ? formatUtc8Minute(iso).replace('（UTC+8）', ' (UTC+8)') : 'no successful run yet'),
    asOf: 'Stats as of',
    footnote: 'up to about 1 hour delay · deduplicated by hashed egress IP, no plaintext IP stored; one IP counts as 1 person across versions/platforms; downloads merged by 30-minute session; “today” starts at midnight Beijing time; client auto-updates excluded. ',
    refresh: 'Refresh',
    exhausted: 'This month\'s stats download budget is used up; downloads still work, stats are paused.',
  },
});

const RELAY_STATS_POLL_SCRIPT = String.raw`<script>
(function(){
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') return;
  function fmtInt(n){ return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
  function fmtStamp(iso){
    var ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    var s = new Date(ms + 28800000).toISOString();
    return s.slice(0, 10) + ' ' + s.slice(11, 16) + '（UTC+8）';
  }
  function setStat(key, val){ var el = document.querySelector('[data-stat="' + key + '"]'); if (el) el.textContent = val; }
  function refresh(){
    return fetch('/relay-stats.json?t=' + Date.now(), { cache: 'no-store', credentials: 'omit' }).then(function(r){
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function(d){
      if (!d || typeof d !== 'object') return;
      var on = Number(d.online), reg = Number(d.registered);
      if (Number.isInteger(on) && on >= 0 && on <= 1000000000) setStat('relay-online', fmtInt(on));
      if (Number.isInteger(reg) && reg >= 0 && reg <= 1000000000) setStat('relay-registered', fmtInt(reg));
      var stamp = fmtStamp(d.onlineUpdatedAt);
      if (stamp) setStat('relay-updated', stamp);
    }).catch(function(){});
  }
  refresh();
  window.setInterval(refresh, 30000);
})();
</script>`;

function relayCountHtml(value) {
  return Number.isInteger(value) && value >= 0 ? formatCount(value) : '—';
}

function renderWebStatsBarHtml(summary, lang) {
  const isEn = lang === 'en';
  const t = WEB_STATS_TEXT[isEn ? 'en' : 'zh'];
  const relay = summary.relay && typeof summary.relay === 'object' ? summary.relay : null;
  const onlineHtml = relayCountHtml(relay?.online);
  const registeredHtml = relayCountHtml(relay?.registered);
  const relayOnlineSpan = isEn
    ? `<span style="padding:2px 10px;border-radius:999px;background:#e6f4ee"><b data-stat="relay-online">${onlineHtml}</b> online via official relay</span>`
    : `<span style="padding:2px 10px;border-radius:999px;background:#e6f4ee"><b data-stat="relay-online">${onlineHtml}</b> 台官方中转在线</span>`;
  const relayRegisteredSpan = isEn
    ? `<span><b data-stat="relay-registered">${registeredHtml}</b> registered in total</span>`
    : `<span>累计注册 <b data-stat="relay-registered">${registeredHtml}</b> 台</span>`;
  const relayStampLabel = isEn ? 'Relay data as of' : '中转数据更新于';
  const lines = [
    '<div class="stats-bar" role="status">',
    `          <strong>${t.title}</strong>`,
    `          <span class="stats-numbers"><span><b data-stat="people">${formatCount(summary.people)}</b> ${t.people}</span><span><b data-stat="downloads">${formatCount(summary.downloads)}</b> ${t.downloads}</span><span><b data-stat="today">${formatCount(summary.today)}</b> ${t.today}</span>${relayOnlineSpan}${relayRegisteredSpan}</span>`,
    `          <small>${t.asOf} <span data-stat="updated">${t.updated(summary.updatedAt)}</span> · ${relayStampLabel} <span data-stat="relay-updated">${t.updated(relay?.onlineUpdatedAt || null)}</span> · ${t.footnote}<a href="#download">${t.refresh}</a></small>`,
  ];
  if (summary.budget?.exhausted) lines.push(`          <small data-stat="budget">${t.exhausted}</small>`);
  lines.push('        </div>');
  const gh = summary.github && typeof summary.github === 'object' ? summary.github : null;
  if (gh && Number.isInteger(gh.installerDownloads) && gh.installerDownloads >= 0) {
    const c = relayCountHtml(gh.byKind?.console);
    const a = relayCountHtml(gh.byKind?.app);
    const d = relayCountHtml(gh.byKind?.desktop);
    const v = relayCountHtml(gh.views14d);
    const u = relayCountHtml(gh.uniqueVisitors14d);
    const ghTitle = isEn
      ? 'GitHub Releases stats (shown separately from OSS deduplicated stats above):'
      : 'GitHub Releases 统计（独立展示，不并入上方 OSS 去重统计）：';
    const ghCounts = isEn
      ? `<span><b data-stat="gh-downloads">${formatCount(gh.installerDownloads)}</b> installer asset downloads (Console ${c} · Android ${a} · Mac ${d})</span><span><b data-stat="gh-views">${v}</b> repo 14-day views</span><span><b data-stat="gh-uniques">${u}</b> unique visitors</span>`
      : `<span>安装主包累计下载 <b data-stat="gh-downloads">${formatCount(gh.installerDownloads)}</b> 次（控制台 ${c} · Android ${a} · Mac ${d}）</span><span>近 14 天全仓浏览 <b data-stat="gh-views">${v}</b> 次</span><span>独立访客 <b data-stat="gh-uniques">${u}</b> 人</span>`;
    const ghFootnote = isEn
      ? `GitHub counts include automated verification/mirror fetches and are not deduplicated by IP; GitHub only exposes 14-day repository-level views, not per-release views. Updated ${t.updated(gh.updatedAt || null)}.`
      : `GitHub 计数含自动校验/镜像拉取，不区分独立 IP；全仓浏览仅近 14 天（GitHub 不提供单条 Release 浏览量）。更新于 ${t.updated(gh.updatedAt || null)}。`;
    lines.push(
      '        <div class="stats-bar" role="status" data-stat="github-stats" style="margin-top:.65rem">',
      `          <strong>${ghTitle}</strong>`,
      `          <span class="stats-numbers">${ghCounts}</span>`,
      `          <small>${ghFootnote}</small>`,
      '        </div>',
    );
  }
  lines.push(RELAY_STATS_POLL_SCRIPT);
  return lines.join('\n');
}

export function renderStatsBarHtml(summary = {}, { lang = 'zh' } = {}) {
  if (summary?.web) return renderWebStatsBarHtml(summary, lang);
  if (!summary || !summary.connected) {
    return [
      '<div class="stats-bar" role="status">',
      '          <strong>OSS 独立下载统计（按出口 IP 全站跨版本/跨平台去重）：</strong>暂未接入（正式域名与 OSS/CDN 下载日志管线启用后，在此如实展示累计独立下载 IP 数、统计覆盖起始日期与最近更新时间）。',
      `          <small>${STATS_FOOTNOTE}</small>`,
      '        </div>',
    ].join('\n');
  }
  const count = formatCount(summary.uniqueIps);
  const range = summary.coverageStart && summary.coverageEnd
    ? `${formatUtc8Date(summary.coverageStart)} 至 ${formatUtc8Date(summary.coverageEnd)}`
    : '暂无正式包下载记录';
  const updated = summary.updatedAt ? formatUtc8Minute(summary.updatedAt) : '未知';
  return [
    '<div class="stats-bar" role="status">',
    `          <strong>OSS 独立下载统计（按出口 IP 全站跨版本/跨平台去重）：</strong>累计已有 <strong>${count}</strong> 个独立 IP 下载正式发行包（覆盖期：${range} · 最近更新：${updated}）。`,
    `          <small>${STATS_FOOTNOTE}</small>`,
    '        </div>',
  ].join('\n');
}

function detectPageLang(html) {
  return /<html\b[^>]*\blang=["']en\b/i.test(html) ? 'en' : 'zh';
}

// 只替换成对标记之间的内容（内部可任意嵌套）；标记缺失、重复或顺序颠倒一律报错，绝不截断页面。
// 预算耗尽时把页面上所有 dl. 下载链接切回主域名。
export function renderLandingPageStats(html, summary = {}, { lang = detectPageLang(String(html)) } = {}) {
  const page = String(html ?? '');
  const begin = page.indexOf(STATS_BEGIN);
  const end = page.indexOf(STATS_END);
  if (begin === -1 || end === -1 || end < begin
    || page.indexOf(STATS_BEGIN, begin + 1) !== -1 || page.indexOf(STATS_END, end + 1) !== -1) {
    throw new Error('落地页统计栏成对标记缺失或不唯一：需要恰好一组 <!-- STATS:BEGIN --> … <!-- STATS:END -->');
  }
  let out = `${page.slice(0, begin + STATS_BEGIN.length)}\n        ${renderStatsBarHtml(summary, { lang })}\n        ${page.slice(end)}`;
  if (summary?.web && summary.budget?.exhausted) {
    out = out.split(DL_HREF).join(MAIN_HREF);
  }
  return out;
}

export function updateLandingPageStats({ htmlPath, outPath = htmlPath, summary = {}, lang } = {}) {
  if (!htmlPath) throw new Error('必须提供落地页路径 htmlPath');
  const srcAbs = resolve(htmlPath);
  const outAbs = resolve(outPath || htmlPath);
  const html = readFileSync(srcAbs, 'utf8');
  let updated;
  try {
    updated = renderLandingPageStats(html, summary, lang ? { lang } : undefined);
  } catch (error) {
    throw new Error(`${error.message}：${srcAbs}`);
  }
  writeAtomicText(outAbs, updated, 0o644);
  return { outPath: outAbs, connected: Boolean(summary?.connected || summary?.web) };
}
