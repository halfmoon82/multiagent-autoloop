import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  appendGithubStatsHistory,
  classifyReleaseKind,
  fetchGithubReleaseStats,
  publishGithubStatsJson,
  readGithubStatsState,
  summarizeGithubReleases,
  writeGithubStatsState,
} from '../scripts/lib/github-public-stats.mjs';
import { renderLandingPageStats } from '../scripts/lib/oss-download-stats.mjs';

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
