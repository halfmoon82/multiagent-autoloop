// GitHub Releases 下载与全仓 14 天浏览汇总（独立于 OSS 去重下载统计展示）：
// - 只存汇总数字、主安装包下载数与时间戳，绝不记录 token 或用户身份信息。
// - GitHub download_count 不区分独立 IP，且含自动校验/镜像拉取；traffic/views 仅仓库维度近 14 天。
import { randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { repoAliasesFor } from '../../src/pr-review-chain.mjs';
import { createOssClient, sha256Hex } from './oss-logs.mjs';

export const DEFAULT_GITHUB_REPO = 'halfmoon82/nomoto';
export const GITHUB_STATS_OBJECT_KEY = 'github-stats.json';
const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const INSTALLER_ASSET_RE = /\.(?:tar\.gz|apk|dmg)$/i;
const MAX_RELEASE_PAGES = 10;

const validCount = v => Number.isInteger(v) && v >= 0 && v <= 1_000_000_000;
const validStamp = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null;
const safeCount = v => (validCount(v) ? v : null);

export function defaultGithubStatsStatePath(env = {}) {
  if (String(env.GITHUB_STATS_STATE_PATH ?? '').trim()) return resolve(env.GITHUB_STATS_STATE_PATH.trim());
  if (String(env.STATS_DB_PATH ?? '').trim()) return join(dirname(resolve(env.STATS_DB_PATH.trim())), 'github-stats-cache.json');
  return null;
}

export function classifyReleaseKind(tag) {
  const raw = String(tag ?? '');
  if (raw.startsWith('app-v')) return 'app';
  if (raw.startsWith('desktop-v')) return 'desktop';
  if (raw.startsWith('v')) return 'console';
  return null;
}

export function sanitizeGithubStats(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const byKindRaw = raw.byKind && typeof raw.byKind === 'object' ? raw.byKind : {};
  const installerDownloads = safeCount(raw.installerDownloads);
  if (installerDownloads === null) return null;
  return {
    repo: REPO_RE.test(String(raw.repo ?? '')) ? String(raw.repo) : DEFAULT_GITHUB_REPO,
    releasesCount: safeCount(raw.releasesCount) ?? 0,
    installerDownloads,
    totalAssetDownloads: safeCount(raw.totalAssetDownloads) ?? installerDownloads,
    byKind: {
      console: safeCount(byKindRaw.console) ?? 0,
      app: safeCount(byKindRaw.app) ?? 0,
      desktop: safeCount(byKindRaw.desktop) ?? 0,
    },
    views14d: safeCount(raw.views14d),
    uniqueVisitors14d: safeCount(raw.uniqueVisitors14d),
    updatedAt: validStamp(raw.updatedAt),
  };
}

export function readGithubStatsState(statePath) {
  if (!statePath) return null;
  try {
    return sanitizeGithubStats(JSON.parse(readFileSync(resolve(statePath), 'utf8')));
  } catch {
    return null;
  }
}

export function writeGithubStatsState(statePath, state) {
  const clean = sanitizeGithubStats(state);
  if (!clean) throw new Error('无效的 GitHub 统计数据，拒绝写入缓存');
  const abs = resolve(statePath);
  mkdirSync(dirname(abs), { recursive: true });
  const stage = `${abs}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(stage, `${JSON.stringify(clean)}\n`, { encoding: 'utf8', mode: 0o644 });
    renameSync(stage, abs);
  } catch (err) {
    try { unlinkSync(stage); } catch { /* 临时文件已不存在 */ }
    throw err;
  }
  return clean;
}

export function appendGithubStatsHistory(historyPath, state) {
  const clean = sanitizeGithubStats(state);
  if (!clean) throw new Error('无效的 GitHub 统计数据，拒绝写入历史');
  const abs = resolve(historyPath);
  mkdirSync(dirname(abs), { recursive: true });
  appendFileSync(abs, `${JSON.stringify(clean)}\n`, 'utf8');
}

export function summarizeGithubReleases(releases = [], { repo = DEFAULT_GITHUB_REPO, views14d = null, uniqueVisitors14d = null, updatedAt = null } = {}) {
  let installerDownloads = 0;
  let totalAssetDownloads = 0;
  const byKind = { console: 0, app: 0, desktop: 0 };
  for (const rel of Array.isArray(releases) ? releases : []) {
    if (!rel || rel.draft) continue;
    const kind = classifyReleaseKind(rel.tag_name);
    for (const asset of Array.isArray(rel.assets) ? rel.assets : []) {
      const count = Number(asset?.download_count);
      if (!validCount(count)) continue;
      totalAssetDownloads += count;
      if (INSTALLER_ASSET_RE.test(String(asset?.name ?? ''))) {
        installerDownloads += count;
        if (kind) byKind[kind] += count;
      }
    }
  }
  return sanitizeGithubStats({
    repo,
    releasesCount: (Array.isArray(releases) ? releases : []).filter(r => r && !r.draft).length,
    installerDownloads,
    totalAssetDownloads,
    byKind,
    views14d: safeCount(views14d),
    uniqueVisitors14d: safeCount(uniqueVisitors14d),
    updatedAt: validStamp(updatedAt) || new Date().toISOString(),
  });
}

export async function fetchGithubReleaseStats({
  repo = DEFAULT_GITHUB_REPO,
  token = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  now = () => new Date(),
} = {}) {
  if (!REPO_RE.test(String(repo))) throw new Error(`无效的 GitHub 仓库名：${String(repo)}`);
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'nomoto-github-stats-sync',
    'x-github-api-version': '2022-11-28',
  };
  if (token) headers.authorization = `Bearer ${token}`;

  const aliases = repoAliasesFor(repo);
  const candidates = aliases.length ? aliases : [String(repo)];
  let activeRepo = candidates[0];

  const releases = [];
  for (let page = 1; page <= MAX_RELEASE_PAGES; page += 1) {
    let res = await fetchImpl(`https://api.github.com/repos/${activeRepo}/releases?per_page=100&page=${page}`, { headers });
    if (page === 1 && res.status === 404 && candidates.length > 1) {
      for (const fallbackRepo of candidates.slice(1)) {
        const retryRes = await fetchImpl(`https://api.github.com/repos/${fallbackRepo}/releases?per_page=100&page=${page}`, { headers });
        if (retryRes.ok) {
          activeRepo = fallbackRepo;
          res = retryRes;
          break;
        }
        res = retryRes;
        if (retryRes.status !== 404) break;
      }
    }
    if (!res.ok) throw new Error(`拉取 GitHub Releases 失败（HTTP ${res.status}）`);
    const batch = await res.json();
    if (!Array.isArray(batch)) throw new Error('GitHub Releases 响应格式异常');
    releases.push(...batch);
    if (batch.length < 100) break;
  }

  let views14d = null;
  let uniqueVisitors14d = null;
  if (token) {
    const viewRes = await fetchImpl(`https://api.github.com/repos/${activeRepo}/traffic/views`, { headers });
    if (viewRes.ok) {
      const data = await viewRes.json().catch(() => null);
      views14d = safeCount(data?.count);
      uniqueVisitors14d = safeCount(data?.uniques);
    } else if (viewRes.status !== 403 && viewRes.status !== 404) {
      throw new Error(`拉取 GitHub traffic/views 失败（HTTP ${viewRes.status}）`);
    }
  }

  return summarizeGithubReleases(releases, {
    repo: activeRepo,
    views14d,
    uniqueVisitors14d,
    updatedAt: now().toISOString(),
  });
}

export async function publishGithubStatsJson({ stats, client, objectKey = GITHUB_STATS_OBJECT_KEY } = {}) {
  const clean = sanitizeGithubStats(stats);
  if (!clean) throw new Error('无效的 GitHub 统计数据，拒绝上传');
  const body = Buffer.from(`${JSON.stringify(clean)}\n`, 'utf8');
  await client.putObject(objectKey, body, {
    contentType: 'application/json; charset=utf-8',
    cacheControl: 'no-cache, max-age=0',
    acl: 'public-read',
  });
  const readback = await client.getObjectBuffer(objectKey);
  if (sha256Hex(readback) !== sha256Hex(body)) {
    throw new Error(`OSS 回读校验失败：${objectKey}`);
  }
  return { key: objectKey, size: body.byteLength, sha256: sha256Hex(body) };
}

export function createGithubStatsOssClient(env = {}, { fetchImpl } = {}) {
  return createOssClient({
    accessKeyId: env.OSS_ACCESS_KEY_ID,
    accessKeySecret: env.OSS_ACCESS_KEY_SECRET,
    endpoint: env.OSS_ENDPOINT,
    bucket: env.OSS_SITE_BUCKET,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}
