// 第三方能力评分：Epoch AI 能力指数（ECI，CC BY 4.0，免 key）。
// 每台控制台每天最多下载一次并缓存；下载失败用缓存，没有缓存用版本内置快照（eci-snapshot.json）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export const ECI_URL = 'https://epoch.ai/data/benchmark_data.zip';
export const ECI_ENTRY = 'epoch_capabilities_index/eci_scores.csv';
export const ECI_ATTRIBUTION = { text: '能力评分：Epoch AI（CC BY 4.0）', url: 'https://epoch.ai/benchmarks' };
export const ECI_CACHE_FILE = 'eci-scores.json';
const DAY_MS = 24 * 60 * 60_000;
const MAX_ZIP_BYTES = 32 * 1024 * 1024;
const snapshotFile = new URL('./eci-snapshot.json', import.meta.url);

// 只读 zip 的中央目录取一个条目：stored(0) 或 deflate(8)，足够解 Epoch 的数据包，不为此加依赖。
export function zipEntry(buffer, name) {
  let end = buffer.length - 22;
  while (end >= 0 && buffer.readUInt32LE(end) !== 0x06054b50) end -= 1;
  if (end < 0) throw new Error('不是有效的 zip 文件');
  let offset = buffer.readUInt32LE(end + 16);
  const count = buffer.readUInt16LE(end + 10);
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('zip 中央目录损坏');
    const method = buffer.readUInt16LE(offset + 10);
    const size = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extra = buffer.readUInt16LE(offset + 30);
    const comment = buffer.readUInt16LE(offset + 32);
    const local = buffer.readUInt32LE(offset + 42);
    if (buffer.toString('utf8', offset + 46, offset + 46 + nameLength) === name) {
      const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
      const data = buffer.subarray(start, start + size);
      if (method === 0) return data;
      if (method === 8) return inflateRawSync(data);
      throw new Error(`zip 压缩方式 ${method} 不支持`);
    }
    offset += 46 + nameLength + extra + comment;
  }
  throw new Error(`zip 里没有 ${name}`);
}

export function parseCsv(text) {
  const rows = []; let row = []; let field = ''; let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (quoted) {
      if (char === '"' && text[i + 1] === '"') { field += '"'; i += 1; }
      else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n' || char === '\r') {
      if (char === '\r' && text[i + 1] === '\n') i += 1;
      row.push(field); field = ''; if (row.some(Boolean)) rows.push(row); row = [];
    } else field += char;
  }
  row.push(field); if (row.some(Boolean)) rows.push(row);
  const [header = [], ...body] = rows;
  return body.map(cells => Object.fromEntries(header.map((key, index) => [key, cells[index] ?? ''])));
}

export function scoresFromCsv(text) {
  return parseCsv(text).map(row => ({ name: row['Display name'] || row.Model, eci: Number(row.eci), date: row.date || '', org: row.Organization || '' }))
    .filter(item => item.name && Number.isFinite(item.eci));
}

const normalize = value => String(value).toLowerCase().replace(/-(minimal|low|medium|high|xhigh|max)$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// 本机模型 id ↔ 榜单名：先精确（忽略大小写/标点/思考档位），再「榜单名 = 本机 id + 纯数字日期后缀」（如 V4.1 Flash 1017），
// 最后「榜单名以本机 id 结尾」（如 Codex 自定义 provider 的 k3.1-pro ↔ Kimi K3.1 Pro，要求 id 带数字）。多个命中取最新。
export function matchScore(scores, modelId) {
  const id = normalize(modelId);
  if (!id) return null;
  const named = scores.map(item => ({ ...item, key: normalize(item.name) }));
  const pick = list => list.sort((a, b) => b.date.localeCompare(a.date))[0] || null;
  return pick(named.filter(item => item.key === id))
    || pick(named.filter(item => item.key.startsWith(`${id}-`) && /^\d+$/.test(item.key.slice(id.length + 1))))
    || (/\d/.test(id) ? pick(named.filter(item => item.key.endsWith(`-${id}`))) : null);
}

export function readSnapshot() {
  return JSON.parse(readFileSync(snapshotFile, 'utf8'));
}

const atomicWrite = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}.tmp`;
  writeFileSync(draft, JSON.stringify(value));
  renameSync(draft, file);
};

// 返回 { scores, fetchedAt, source: 'live'|'cache'|'snapshot', error? }。fetchFn 便于测试注入。
export async function loadScores(config, { fetchFn = globalThis.fetch, now = Date.now, timeoutMs = 20_000 } = {}) {
  const file = path.join(config.root, ECI_CACHE_FILE);
  let cache = null;
  try { cache = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null; } catch { cache = null; }
  const cacheValid = cache && Array.isArray(cache.scores) && cache.scores.length;
  if (cacheValid && now() - Date.parse(cache.fetchedAt) < DAY_MS) return { scores: cache.scores, fetchedAt: cache.fetchedAt, source: 'cache' };
  try {
    const response = await fetchFn(ECI_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.length > MAX_ZIP_BYTES) throw new Error('评分数据包过大');
    const scores = scoresFromCsv(zipEntry(buffer, ECI_ENTRY).toString('utf8'));
    if (!scores.length) throw new Error('评分表为空');
    const fetchedAt = new Date(now()).toISOString();
    atomicWrite(file, { fetchedAt, scores });
    return { scores, fetchedAt, source: 'live' };
  } catch (error) {
    if (cacheValid) return { scores: cache.scores, fetchedAt: cache.fetchedAt, source: 'cache', error: error.message };
    const snapshot = readSnapshot();
    return { scores: snapshot.scores, fetchedAt: snapshot.fetchedAt, source: 'snapshot', error: error.message };
  }
}
