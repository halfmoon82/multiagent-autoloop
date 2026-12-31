#!/usr/bin/env node
// 落地页发布（Spec 2026-12-13 §4.5）：先按统计库渲染两页统计栏，再上传 index.html/en.html/robots.txt/sitemap.xml/llms.txt。
// - 真实上传必须显式 --confirm-publish；--dry-run 只渲染到 --out-dir；
// - 全部 no-cache，上传后回读比对字节与 SHA-256；不一致时回传上一版并报错（统计 DB 不回滚）。
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDownloadStatsDb, renderLandingPageStats } from './lib/oss-download-stats.mjs';
import { createOssClient, sha256Hex } from './lib/oss-logs.mjs';
import { defaultRelayStatePath, readRelayStatsState } from './lib/relay-public-stats.mjs';
import { defaultGithubStatsStatePath, readGithubStatsState } from './lib/github-public-stats.mjs';

export const SITE_DIR = fileURLToPath(new URL('./lib/nomoto-site/', import.meta.url));
export const SITE_FILES = ['index.html', 'en.html', 'harness.html', 'robots.txt', 'sitemap.xml', 'llms.txt'];

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

export function contentTypeFor(name) {
  const ext = name.slice(name.lastIndexOf('.'));
  return CONTENT_TYPES[ext] || 'application/octet-stream';
}

export function requireEnv(env, names) {
  const missing = names.filter(name => !String(env[name] ?? '').trim());
  if (missing.length) throw new Error(`缺少环境变量：${missing.join(', ')}`);
  return Object.fromEntries(names.map(name => [name, String(env[name]).trim()]));
}

// 打开统计库并按预算配置算出网页统计摘要；缺任一配置直接报错，不渲染示例数字。
export function loadWebSummary(env, { now } = {}) {
  const cfg = requireEnv(env, ['STATS_DB_PATH', 'STATS_SECRET_PATH', 'DL_MONTHLY_BUDGET_CNY', 'DL_EGRESS_UNIT_PRICE_CNY_PER_GB']);
  const store = openDownloadStatsDb({ dbPath: cfg.STATS_DB_PATH, secretPath: cfg.STATS_SECRET_PATH });
  try {
    const summary = store.getWebSummary({
      now,
      budgetCny: Number(cfg.DL_MONTHLY_BUDGET_CNY),
      unitPricePerGb: Number(cfg.DL_EGRESS_UNIT_PRICE_CNY_PER_GB),
    });
    summary.relay = readRelayStatsState(defaultRelayStatePath(env));
    summary.github = readGithubStatsState(defaultGithubStatsStatePath(env));
    return summary;
  } finally {
    store.close();
  }
}

export function renderSiteFile(path, summary) {
  const content = readFileSync(path, 'utf8');
  // 只有带统计栏标记的页面才渲染统计数字；长文页没有下载统计，原样发布。
  return path.endsWith('.html') && content.includes('<!-- STATS:BEGIN -->')
    ? renderLandingPageStats(content, summary)
    : content;
}

// 逐个上传并回读校验；回读不一致时把上一版传回去再报错，页面不会停在坏版本。
export async function publishSiteFiles({ client, files }) {
  const published = [];
  for (const file of files) {
    const body = Buffer.from(file.body, 'utf8');
    let previous = null;
    try {
      previous = await client.getObjectBuffer(file.key);
    } catch (error) {
      if (error.status !== 404) throw error;
    }
    const opts = {
      contentType: contentTypeFor(file.key),
      cacheControl: 'no-cache',
      ...(['index.html', 'en.html'].includes(file.key) ? { acl: 'public-read' } : {}),
    };
    const put = await client.putObject(file.key, body, opts);
    const readBack = await client.getObjectBuffer(file.key);
    if (readBack.length !== body.length || sha256Hex(readBack) !== put.sha256) {
      if (previous) await client.putObject(file.key, previous, opts);
      throw new Error(`发布回读校验失败：${file.key}${previous ? '（已回传上一版）' : ''}`);
    }
    published.push({ key: file.key, bytes: put.bytes, sha256: put.sha256, previousSha256: previous ? sha256Hex(previous) : null });
  }
  return published;
}

export function siteClientFromEnv(env, { fetchImpl } = {}) {
  const cfg = requireEnv(env, ['OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_ENDPOINT', 'OSS_SITE_BUCKET']);
  return createOssClient({
    accessKeyId: cfg.OSS_ACCESS_KEY_ID,
    accessKeySecret: cfg.OSS_ACCESS_KEY_SECRET,
    endpoint: cfg.OSS_ENDPOINT,
    bucket: cfg.OSS_SITE_BUCKET,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

export async function runSitePublish({ argv = process.argv.slice(2), env = process.env, fetchImpl, now } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'site-dir': { type: 'string', default: SITE_DIR },
      'confirm-publish': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'out-dir': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const summary = loadWebSummary(env, { now });
  const files = SITE_FILES.map(name => ({ key: name, body: renderSiteFile(join(resolve(values['site-dir']), name), summary) }));

  if (values['dry-run']) {
    if (values['out-dir']) {
      mkdirSync(resolve(values['out-dir']), { recursive: true });
      for (const file of files) writeFileSync(join(resolve(values['out-dir']), basename(file.key)), file.body);
    }
    return { ok: true, mode: 'dry-run', files: files.map(f => ({ key: f.key, sha256: sha256Hex(f.body) })), budget: summary.budget };
  }
  if (!values['confirm-publish']) {
    throw new Error('真实上传页面需要显式 --confirm-publish（先用 --dry-run --out-dir 核对渲染结果）');
  }
  const published = await publishSiteFiles({ client: siteClientFromEnv(env, { fetchImpl }), files });
  return { ok: true, mode: 'publish', published, budget: summary.budget };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSitePublish().then(out => {
    console.log(process.argv.includes('--json') ? JSON.stringify(out, null, 2) : `已完成（${out.mode}）：${(out.published || out.files).length} 个文件`);
  }).catch(error => {
    console.error(`页面发布失败：${error.message || error}`);
    process.exit(1);
  });
}
