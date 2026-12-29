#!/usr/bin/env node
// GitHub Releases 下载与全仓 14 天浏览统计同步 CLI（独立展示在 OSS 下载官网统计栏下方）。
// 用法：
//   node scripts/github-stats-sync.mjs [--repo owner/name] [--state-file path] [--history-file path] [--publish] [--json]
// 凭证：优先 GITHUB_TOKEN / GH_TOKEN；缺失时尝试只读 `gh auth token`（绝不打印或落盘凭证）。
// 带 --publish 时把汇总 JSON（github-stats.json）以 public-read + no-cache 上传 OSS 并回读校验。
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  DEFAULT_GITHUB_REPO,
  appendGithubStatsHistory,
  createGithubStatsOssClient,
  defaultGithubStatsStatePath,
  fetchGithubReleaseStats,
  publishGithubStatsJson,
  writeGithubStatsState,
} from './lib/github-public-stats.mjs';

function resolveGithubToken(env = process.env) {
  const direct = String(env.GITHUB_TOKEN || env.GH_TOKEN || '').trim();
  if (direct) return direct;
  try {
    return execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

export async function runGithubStatsSync({
  argv = process.argv.slice(2),
  env = process.env,
  fetchImpl,
  now = () => new Date(),
} = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string', default: env.GITHUB_STATS_REPO || DEFAULT_GITHUB_REPO },
      'state-file': { type: 'string' },
      'history-file': { type: 'string' },
      publish: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const token = resolveGithubToken(env);
  const stats = await fetchGithubReleaseStats({
    repo: values.repo,
    token,
    ...(fetchImpl ? { fetchImpl } : {}),
    now,
  });
  const statePath = values['state-file'] ? resolve(values['state-file']) : defaultGithubStatsStatePath(env);
  if (statePath) writeGithubStatsState(statePath, stats);
  const historyPath = values['history-file'] ? resolve(values['history-file']) : String(env.GITHUB_STATS_HISTORY_PATH || '').trim() || null;
  if (historyPath) appendGithubStatsHistory(historyPath, stats);

  let published = null;
  if (values.publish) {
    for (const key of ['OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_ENDPOINT', 'OSS_SITE_BUCKET']) {
      if (!String(env[key] || '').trim()) throw new Error(`缺少 OSS 环境变量：${key}`);
    }
    const client = createGithubStatsOssClient(env, { fetchImpl });
    published = await publishGithubStatsJson({ stats, client });
  }
  return { ok: true, stats, statePath, historyPath, published };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runGithubStatsSync().then(result => {
    if (process.argv.includes('--json')) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    } else {
      const s = result.stats;
      process.stdout.write(`OK GitHub 统计：主包下载 ${s.installerDownloads}（控制台 ${s.byKind.console} / Android ${s.byKind.app} / Mac ${s.byKind.desktop}）· 14天浏览 ${s.views14d ?? '—'}（独立 ${s.uniqueVisitors14d ?? '—'}）${result.published ? ` · 已上传 ${result.published.key}` : ''}\n`);
    }
  }).catch(err => {
    process.stderr.write(`ERR ${err.message || err}\n`);
    process.exitCode = 1;
  });
}
