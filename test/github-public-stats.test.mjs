import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  DEFAULT_GITHUB_REPO,
  appendGithubStatsHistory,
  classifyReleaseKind,
  createGithubStatsOssClient,
  fetchGithubReleaseStats,
  publishGithubStatsJson,
  readGithubStatsState,
  summarizeGithubReleases,
  writeGithubStatsState,
} from '../scripts/lib/github-public-stats.mjs';
import { openDownloadStatsDb, renderLandingPageStats } from '../scripts/lib/oss-download-stats.mjs';
import { loadWebSummary } from '../scripts/site-publish.mjs';
import { chmodSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const PAGE = (lang = 'zh') => `<!doctype html><html lang="${lang}"><body><section id="download"><!-- STATS:BEGIN --><!-- STATS:END --></section></body></html>`;

test('classifyReleaseKind and summarizeGithubReleases separate main installers from checksums/metadata', () => {
  assert.equal(classifyReleaseKind('v2.6.0'), 'console');
  assert.equal(classifyReleaseKind('app-v2.6.0'), 'app');
  assert.equal(classifyReleaseKind('desktop-v2.6.0'), 'desktop');
  assert.equal(classifyReleaseKind('harmony-v2.6.0'), null);

  const summary = summarizeGithubReleases([
    {
      tag_name: 'v2.6.0',
      draft: false,
      assets: [
        { name: 'multiagent-autoloop-2.6.0.tar.gz', download_count: 4 },
        { name: 'manifest.json', download_count: 9 },
        { name: 'SHA256SUMS-2.6.0', download_count: 5 },
      ],
    },
    {
      tag_name: 'app-v2.6.0',
      draft: false,
      assets: [
        { name: 'nomoto-2026-12-28-v2.6.0.apk', download_count: 7 },
        { name: 'nomoto-2026-12-28-v2.6.0.apk.sha256', download_count: 6 },
      ],
    },
    {
      tag_name: 'desktop-v2.6.0',
      draft: false,
      assets: [{ name: 'NoMoTo-2.6.0-macOS-arm64.dmg', download_count: 3 }],
    },
    {
      tag_name: 'v9.9.9-draft',
      draft: true,
      assets: [{ name: 'ignored.tar.gz', download_count: 100 }],
    },
  ], { views14d: 226, uniqueVisitors14d: 69, updatedAt: '2026-12-29T10:00:00.000Z' });

  assert.equal(summary.releasesCount, 3);
  assert.equal(summary.installerDownloads, 14);
  assert.equal(summary.totalAssetDownloads, 34);
  assert.deepEqual(summary.byKind, { console: 4, app: 7, desktop: 3 });
  assert.equal(summary.views14d, 226);
  assert.equal(summary.uniqueVisitors14d, 69);
});

test('fetchGithubReleaseStats paginates releases and degrades gracefully when traffic/views returns 403', async () => {
  const seen = [];
  const fetchImpl = async url => {
    seen.push(String(url));
    if (String(url).endsWith('page=1')) {
      return Response.json(Array.from({ length: 100 }, (_, i) => ({
        tag_name: `v1.0.${i}`,
        draft: false,
        assets: [{ name: `pkg-${i}.tar.gz`, download_count: 1 }],
      })));
    }
    if (String(url).endsWith('page=2')) {
      return Response.json([{ tag_name: 'app-v2.0.0', draft: false, assets: [{ name: 'a.apk', download_count: 5 }] }]);
    }
    if (String(url).includes('/traffic/views')) {
      return new Response('forbidden', { status: 403 });
    }
    return new Response('not found', { status: 404 });
  };
  const stats = await fetchGithubReleaseStats({ token: 'tok-test', fetchImpl, now: () => new Date('2026-12-29T10:00:00Z') });
  assert.equal(seen.length, 3);
  assert.equal(stats.installerDownloads, 105);
  assert.deepEqual(stats.byKind, { console: 100, app: 5, desktop: 0 });
  assert.equal(stats.views14d, null);
  assert.equal(stats.uniqueVisitors14d, null);
});

test('fetchGithubReleaseStats falls back to alias repo on page-1 HTTP 404 and keeps using activeRepo', async () => {
  const seen = [];
  const fetchImpl = async url => {
    const target = String(url);
    seen.push(target);
    if (target.includes('/repos/halfmoon82/nomoto/')) {
      return new Response('not found', { status: 404 });
    }
    if (target.includes('/repos/halfmoon82/multiagent-autoloop/releases') && target.endsWith('page=1')) {
      return Response.json(Array.from({ length: 100 }, (_, i) => ({
        tag_name: `v1.0.${i}`,
        draft: false,
        assets: [{ name: `pkg-${i}.tar.gz`, download_count: 1 }],
      })));
    }
    if (target.includes('/repos/halfmoon82/multiagent-autoloop/releases') && target.endsWith('page=2')) {
      return Response.json([{ tag_name: 'app-v2.0.0', draft: false, assets: [{ name: 'a.apk', download_count: 7 }] }]);
    }
    if (target.includes('/repos/halfmoon82/multiagent-autoloop/traffic/views')) {
      return Response.json({ count: 321, uniques: 88 });
    }
    return new Response('unexpected', { status: 500 });
  };
  const stats = await fetchGithubReleaseStats({
    token: 'tok-test',
    fetchImpl,
    now: () => new Date('2027-01-02T06:00:00Z'),
  });
  assert.deepEqual(seen, [
    'https://api.github.com/repos/halfmoon82/nomoto/releases?per_page=100&page=1',
    'https://api.github.com/repos/halfmoon82/multiagent-autoloop/releases?per_page=100&page=1',
    'https://api.github.com/repos/halfmoon82/multiagent-autoloop/releases?per_page=100&page=2',
    'https://api.github.com/repos/halfmoon82/multiagent-autoloop/traffic/views',
  ]);
  assert.equal(stats.repo, 'halfmoon82/multiagent-autoloop');
  assert.equal(stats.installerDownloads, 107);
  assert.deepEqual(stats.byKind, { console: 100, app: 7, desktop: 0 });
  assert.equal(stats.views14d, 321);
  assert.equal(stats.uniqueVisitors14d, 88);
});

test('fetchGithubReleaseStats does not swallow non-404 errors or retry alias on page > 1', async () => {
  const seen403 = [];
  await assert.rejects(
    () => fetchGithubReleaseStats({
      fetchImpl: async url => {
        seen403.push(String(url));
        return new Response('rate limited', { status: 403 });
      },
    }),
    /HTTP 403/,
  );
  assert.equal(seen403.length, 1);

  const seen500 = [];
  await assert.rejects(
    () => fetchGithubReleaseStats({
      fetchImpl: async url => {
        seen500.push(String(url));
        return new Response('server error', { status: 500 });
      },
    }),
    /HTTP 500/,
  );
  assert.equal(seen500.length, 1);

  const seenFallback500 = [];
  await assert.rejects(
    () => fetchGithubReleaseStats({
      fetchImpl: async url => {
        const target = String(url);
        seenFallback500.push(target);
        if (target.includes('/repos/halfmoon82/nomoto/')) return new Response('not found', { status: 404 });
        return new Response('server error', { status: 500 });
      },
    }),
    /HTTP 500/,
  );
  assert.equal(seenFallback500.length, 2);

  const seenPage2 = [];
  await assert.rejects(
    () => fetchGithubReleaseStats({
      fetchImpl: async url => {
        const target = String(url);
        seenPage2.push(target);
        if (target.endsWith('page=1')) {
          return Response.json(Array.from({ length: 100 }, (_, i) => ({
            tag_name: `v1.0.${i}`,
            draft: false,
            assets: [],
          })));
        }
        return new Response('not found', { status: 404 });
      },
    }),
    /HTTP 404/,
  );
  assert.deepEqual(seenPage2, [
    'https://api.github.com/repos/halfmoon82/nomoto/releases?per_page=100&page=1',
    'https://api.github.com/repos/halfmoon82/nomoto/releases?per_page=100&page=2',
  ]);
});

test('atomic state cache, history append, and OSS readback verification work cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'gh-stats-'));
  try {
    const statePath = path.join(dir, 'github-stats-cache.json');
    const historyPath = path.join(dir, 'github-stats-history.jsonl');
    const stats = summarizeGithubReleases([
      { tag_name: 'v2.6.0', draft: false, assets: [{ name: 'a.tar.gz', download_count: 4 }] },
    ], { views14d: 100, uniqueVisitors14d: 40, updatedAt: '2026-12-29T10:00:00Z' });
    writeGithubStatsState(statePath, stats);
    appendGithubStatsHistory(historyPath, stats);
    assert.deepEqual(readGithubStatsState(statePath), stats);
    assert.equal(readFileSync(historyPath, 'utf8').trim().split('\n').length, 1);

    const store = new Map();
    const published = await publishGithubStatsJson({
      stats,
      client: {
        putObject: async (key, body) => { store.set(key, Buffer.from(body)); },
        getObjectBuffer: async key => store.get(key),
      },
    });
    assert.equal(published.key, 'github-stats.json');
    assert.equal(JSON.parse(store.get('github-stats.json').toString('utf8')).installerDownloads, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('renderLandingPageStats renders GitHub stats in a separate block for zh and en without merging into OSS counts', () => {
  const summary = {
    web: true,
    people: 120,
    downloads: 340,
    today: 5,
    updatedAt: '2026-12-29T10:00:00.000Z',
    budget: { exhausted: false },
    github: {
      repo: 'halfmoon82/multiagent-autoloop',
      releasesCount: 10,
      installerDownloads: 42,
      totalAssetDownloads: 99,
      byKind: { console: 20, app: 12, desktop: 10 },
      views14d: 226,
      uniqueVisitors14d: 69,
      updatedAt: '2026-12-29T10:05:00.000Z',
    },
  };
  const zh = renderLandingPageStats(PAGE('zh'), summary);
  assert.match(zh, /data-stat="people">120</);
  assert.match(zh, /data-stat="github-stats"/);
  assert.match(zh, /GitHub Releases 统计（独立展示，不并入上方 OSS 去重统计）/);
  assert.match(zh, /data-stat="gh-downloads">42</);
  assert.match(zh, /控制台 20 · Android 12 · Mac 10/);
  assert.match(zh, /data-stat="gh-views">226</);
  assert.match(zh, /data-stat="gh-uniques">69</);

  const en = renderLandingPageStats(PAGE('en'), summary);
  assert.match(en, /GitHub Releases stats \(shown separately from OSS deduplicated stats above\)/);
  assert.match(en, /data-stat="gh-downloads">42</);
  assert.match(en, /Console 20 · Android 12 · Mac 10/);
  assert.match(en, /data-stat="gh-views">226</);
  assert.match(en, /data-stat="gh-uniques">69</);

  // summary.github 缺失时不渲染空 GitHub 块
  const withoutGh = renderLandingPageStats(PAGE('zh'), { ...summary, github: null });
  assert.doesNotMatch(withoutGh, /data-stat="github-stats"/);
});

test('publishGithubStatsJson sends x-oss-object-acl: public-read signed in OSS V1 signature', async () => {
  const stats = summarizeGithubReleases([
    { tag_name: 'v2.6.0', draft: false, assets: [{ name: 'a.tar.gz', download_count: 4 }] },
  ], { views14d: 10, uniqueVisitors14d: 5, updatedAt: '2026-12-29T10:00:00Z' });
  const requests = [];
  let stored = Buffer.alloc(0);
  const client = createGithubStatsOssClient({
    OSS_ACCESS_KEY_ID: 'ak-test',
    OSS_ACCESS_KEY_SECRET: 'sk-test',
    OSS_ENDPOINT: 'oss-cn-hongkong.aliyuncs.com',
    OSS_SITE_BUCKET: 'nomoto-dl-hk',
  }, {
    fetchImpl: async (url, init = {}) => {
      requests.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {} });
      if ((init.method || 'GET') === 'PUT') {
        stored = Buffer.from(init.body);
        return new Response('', { status: 200 });
      }
      return new Response(stored, { status: 200 });
    },
  });
  await publishGithubStatsJson({ stats, client });
  const putReq = requests.find(r => r.method === 'PUT');
  assert.ok(putReq);
  assert.equal(putReq.headers['x-oss-object-acl'], 'public-read');
  // V1 signature includes canonicalized x-oss-object-acl header.
  const { createHmac } = await import('node:crypto');
  const expectedSig = createHmac('sha1', 'sk-test')
    .update(`PUT\n${putReq.headers['content-md5']}\n${putReq.headers['content-type']}\n${putReq.headers.date}\nx-oss-object-acl:public-read\n/nomoto-dl-hk/github-stats.json`)
    .digest('base64');
  assert.equal(putReq.headers.authorization, `OSS ak-test:${expectedSig}`);
});

test('site-publish loadWebSummary preserves summary.github cache so release publish keeps the GitHub card', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'site-pub-gh-'));
  try {
    const dbPath = path.join(dir, 'stats.db');
    const secretPath = path.join(dir, 'secret.bin');
    writeFileSync(secretPath, randomBytes(32));
    chmodSync(secretPath, 0o600);
    openDownloadStatsDb({ dbPath, secretPath }).close();
    const stats = summarizeGithubReleases([
      { tag_name: 'v2.6.0', draft: false, assets: [{ name: 'a.tar.gz', download_count: 9 }] },
    ], { views14d: 55, uniqueVisitors14d: 12, updatedAt: '2026-12-29T10:00:00Z' });
    writeGithubStatsState(path.join(dir, 'github-stats-cache.json'), stats);
    const summary = loadWebSummary({
      STATS_DB_PATH: dbPath,
      STATS_SECRET_PATH: secretPath,
      DL_MONTHLY_BUDGET_CNY: '100',
      DL_EGRESS_UNIT_PRICE_CNY_PER_GB: '1',
    });
    assert.deepEqual(summary.github, stats);
    assert.equal(DEFAULT_GITHUB_REPO, 'halfmoon82/nomoto');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
