// 零明文 IP 全站独立下载去重统计与公开落地页静态回写（R8 / Spec §4.1）：
// - 强制 0600 权限 32 字节密钥，以 HMAC-SHA256(secret, "global\0" + normalizedIp) 计算持久去重标识；
// - SQLite 表 global_sources(id PRIMARY KEY, first_seen TEXT) 绝不落盘明文 IP，且不随单版 seal(tag) 删除；
// - 仅统计 HTTP 200/206 GET 正式包路径，解析日志时间窗并原子静态回写 index.html（未接入如实显示「暂未接入」）。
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

const ALLOWED_LOG_HOST = 'nomoto.socialmore.net';
const RELEASE_ASSET_PATH_RE = /^\/releases\/((?:app-|desktop-)?v\d+\.\d+\.\d+)\/([^/?#]+\.(?:apk|dmg|tar\.gz|tgz|zip))$/;
const CLF_LINE_RE = /^\s*(\S+)\s+\S+\s+\S+\s+\[([^\]]+)\]\s+"([A-Z]+)\s+(\S+)(?:\s+HTTP\/[0-9.]+)?"\s+(\d{3})\b/;
const CLF_TIME_RE = /^(\d{1,2})\/([A-Za-z]{3})\/(\d{4}):(\d{2}):(\d{2}):(\d{2})\s*([+-]\d{4}|Z)$/;
const STATS_BAR_RE = /<div\b[^>]*\bclass=["'][^"']*\bstats-bar\b[^"']*["'][^>]*>[\s\S]*?<\/div>/i;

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

export function parseAccessLogLine(line) {
  const match = CLF_LINE_RE.exec(String(line ?? ''));
  if (!match) return null;
  const [, rawIp, rawTime, method, rawTarget, rawStatus] = match;
  if (method !== 'GET') return null;
  const status = Number(rawStatus);
  if (status !== 200 && status !== 206) return null;
  const ip = normalizeClientIp(rawIp);
  if (!ip) return null;
  const timestamp = parseLogTimestamp(rawTime);
  if (!timestamp) return null;

  let pathname = null;
  if (rawTarget.startsWith('/') && !rawTarget.startsWith('//')) {
    pathname = rawTarget.split(/[?#]/)[0];
  } else if (/^https?:\/\//i.test(rawTarget)) {
    try {
      const parsedUrl = new URL(rawTarget);
      if (parsedUrl.hostname.toLowerCase() !== ALLOWED_LOG_HOST) return null;
      pathname = parsedUrl.pathname;
    } catch {
      return null;
    }
  }
  if (!pathname || pathname.includes('..') || /%2e/i.test(pathname)) return null;

  const assetMatch = RELEASE_ASSET_PATH_RE.exec(pathname);
  if (!assetMatch) return null;
  return {
    ip,
    timestamp,
    method: 'GET',
    path: pathname,
    tag: assetMatch[1],
    asset: assetMatch[2],
    status,
  };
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
  const isSealedStmt = db.prepare('SELECT 1 FROM sealed_releases WHERE tag = ?');
  const countReleaseStmt = db.prepare('SELECT COUNT(*) AS cnt FROM release_sources WHERE tag = ?');
  const sealInsertStmt = db.prepare('INSERT OR IGNORE INTO sealed_releases (tag, unique_ips, sealed_at) VALUES (?, ?, ?)');
  const deleteReleaseSourcesStmt = db.prepare('DELETE FROM release_sources WHERE tag = ?');
  const getMetaAllStmt = db.prepare('SELECT key, value FROM stats_meta');
  const setMetaStmt = db.prepare('INSERT INTO stats_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const countGlobalStmt = db.prepare('SELECT COUNT(*) AS cnt FROM global_sources');

  function readMetaMap() {
    const map = new Map();
    for (const row of getMetaAllStmt.all()) {
      map.set(String(row.key), String(row.value));
    }
    return map;
  }

  return {
    async ingestLogFile(logPath, { now } = {}) {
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

      const meta = readMetaMap();
      let minTs = meta.get('coverage_start') || null;
      let maxTs = meta.get('coverage_end') || null;
      const sealedCache = new Map();

      const checkSealed = tag => {
        if (!sealedCache.has(tag)) sealedCache.set(tag, Boolean(isSealedStmt.get(tag)));
        return sealedCache.get(tag);
      };

      let batchCount = 0;
      db.exec('BEGIN IMMEDIATE');
      try {
        for await (const line of rl) {
          const rec = parseAccessLogLine(line);
          if (!rec) continue;
          // 仅向 SQLite 传入 HMAC-SHA256 摘要，明文 rec.ip 绝不进入任何 SQL 语句或磁盘页
          const globalId = computeGlobalIpId(secret, rec.ip);
          upsertGlobalStmt.run(globalId, rec.timestamp);
          if (!checkSealed(rec.tag)) {
            upsertReleaseStmt.run(rec.tag, globalId, rec.timestamp);
          }
          if (!minTs || rec.timestamp < minTs) minTs = rec.timestamp;
          if (!maxTs || rec.timestamp > maxTs) maxTs = rec.timestamp;
          batchCount += 1;
          if (batchCount >= 2000) {
            db.exec('COMMIT');
            db.exec('BEGIN IMMEDIATE');
            batchCount = 0;
          }
        }
        setMetaStmt.run('connected', '1');
        setMetaStmt.run('updated_at', resolveStamp(now));
        if (minTs) setMetaStmt.run('coverage_start', minTs);
        if (maxTs) setMetaStmt.run('coverage_end', maxTs);
        db.exec('COMMIT');
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
        throw error;
      } finally {
        rl.close();
        rawStream.destroy();
      }
      return this.getSummary();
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

export function renderStatsBarHtml(summary = {}) {
  if (!summary || !summary.connected) {
    return [
      '<div class="stats-bar" role="status">',
      '          <strong>OSS 独立下载统计（按出口 IP 全站跨版本/跨平台去重）：</strong>暂未接入（正式域名与 OSS/CDN 下载日志管线启用后，在此如实展示累计独立下载 IP 数、统计覆盖起始日期与最近更新时间）。',
      `          <small>${STATS_FOOTNOTE}</small>`,
      '        </div>',
    ].join('\n');
  }
  const numericIps = Number(summary.uniqueIps);
  const count = (Number.isFinite(numericIps) ? Math.max(0, Math.trunc(numericIps)) : 0).toLocaleString('en-US');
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

export function updateLandingPageStats({ htmlPath, outPath = htmlPath, summary = {} } = {}) {
  if (!htmlPath) throw new Error('必须提供落地页路径 htmlPath');
  const srcAbs = resolve(htmlPath);
  const outAbs = resolve(outPath || htmlPath);
  const html = readFileSync(srcAbs, 'utf8');
  if (!STATS_BAR_RE.test(html)) {
    throw new Error(`未在落地页中找到 .stats-bar 统计容器：${srcAbs}`);
  }
  const updated = html.replace(STATS_BAR_RE, renderStatsBarHtml(summary));
  writeAtomicText(outAbs, updated, 0o644);
  return { outPath: outAbs, connected: Boolean(summary?.connected) };
}
