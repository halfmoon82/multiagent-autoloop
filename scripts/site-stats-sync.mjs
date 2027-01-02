#!/usr/bin/env node
// 仅网页下载统计同步（Spec 2026-12-13 §4.4），由 launchd 每 10 分钟调用：
// 列出日志桶未处理对象 → 逐个按对象幂等 ingest（只认 dl. 主机）→ 预算 50/80/100% 告警 →
// 渲染中英两页统计栏 → 带 --publish 时以 OSS 线上页为底只换统计栏后上传两页（no-cache + 回读校验，仅 404 首启用本地模板）。失败写日志，连续 3 次失败告警。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDownloadStatsDb, renderLandingPageStats } from './lib/oss-download-stats.mjs';
import { defaultRelayStatePath, readRelayStatsState } from './lib/relay-public-stats.mjs';
import { defaultGithubStatsStatePath, readGithubStatsState } from './lib/github-public-stats.mjs';
import { createOssClient, sha256Hex } from './lib/oss-logs.mjs';
import { SITE_DIR, publishSiteFiles, renderSiteFile, requireEnv, siteClientFromEnv } from './site-publish.mjs';

const LOG_RETENTION_MS = 7 * 24 * 3600_000;
const BUDGET_RANK = { ok: 0, 50: 1, 80: 2, exhausted: 3 };
const FAILURE_ALERT_THRESHOLD = 3;

// 追加一行运行日志并丢弃 7 天前的行（行首是 ISO 时间）。
export function appendRunLog(logPath, message, now = new Date()) {
  const line = `${now.toISOString()} ${message}\n`;
  if (!logPath) {
    process.stderr.write(line);
    return;
  }
  const abs = resolve(logPath);
  mkdirSync(dirname(abs), { recursive: true });
  if (existsSync(abs)) {
    const cutoff = now.getTime() - LOG_RETENTION_MS;
    const kept = readFileSync(abs, 'utf8').split('\n').filter(l => l && !(Date.parse(l.slice(0, 24)) < cutoff));
    writeFileSync(abs, kept.length ? `${kept.join('\n')}\n` : '');
  }
  appendFileSync(abs, line);
}

function defaultHtmlPaths() {
  return ['index.html', 'en.html'].map(name => join(SITE_DIR, name));
}

export async function runSiteStatsSync({ argv = process.argv.slice(2), env = process.env, fetchImpl, now = () => new Date() } = {}) {
  const { values } = parseArgs({
    args: argv,
    options: {
      since: { type: 'string' },
      publish: { type: 'boolean', default: false },
      'out-dir': { type: 'string' },
      'log-file': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });
  const log = msg => appendRunLog(values['log-file'], msg, now());
  const cfg = requireEnv(env, [
    'OSS_ACCESS_KEY_ID', 'OSS_ACCESS_KEY_SECRET', 'OSS_ENDPOINT', 'OSS_LOG_BUCKET',
    'STATS_DB_PATH', 'STATS_SECRET_PATH', 'DL_MONTHLY_BUDGET_CNY', 'DL_EGRESS_UNIT_PRICE_CNY_PER_GB',
  ]);
  const htmlPaths = String(env.SITE_HTML_PATHS ?? '').trim()
    ? env.SITE_HTML_PATHS.split(',').map(p => resolve(p.trim())).filter(Boolean)
    : defaultHtmlPaths();
  // 仅当 dl. 使用独立日志前缀/桶时才接纳无访问域名字段的日志行
  const allowHostless = env.OSS_LOG_DEDICATED_PREFIX === '1';

  const store = openDownloadStatsDb({ dbPath: cfg.STATS_DB_PATH, secretPath: cfg.STATS_SECRET_PATH, createSecretIfMissing: true });
  try {
    try {
      const logClient = createOssClient({
        accessKeyId: cfg.OSS_ACCESS_KEY_ID,
        accessKeySecret: cfg.OSS_ACCESS_KEY_SECRET,
        endpoint: cfg.OSS_ENDPOINT,
        bucket: cfg.OSS_LOG_BUCKET,
        ...(fetchImpl ? { fetchImpl } : {}),
      });
      const objects = await logClient.listAllObjects({ prefix: env.OSS_LOG_PREFIX || '', since: values.since || null });
      let ingested = 0;
      let skipped = 0;
      for (const obj of objects) {
        if (store.isProcessed(obj.key, obj.etag)) { skipped += 1; continue; }
        const text = await logClient.getObjectText(obj.key);
        const res = await store.ingestLogText(text, { objectKey: obj.key, etag: obj.etag, allowHostless, now: now().toISOString() });
        if (res.unparsable > 0) log(`WARN 日志对象 ${obj.key} 有 ${res.unparsable}/${res.lines} 行无法解析`);
        ingested += 1;
      }

      const summary = store.getWebSummary({
        now: now().toISOString(),
        budgetCny: Number(cfg.DL_MONTHLY_BUDGET_CNY),
        unitPricePerGb: Number(cfg.DL_EGRESS_UNIT_PRICE_CNY_PER_GB),
      });
      summary.relay = readRelayStatsState(defaultRelayStatePath(env));
      summary.github = readGithubStatsState(defaultGithubStatsStatePath(env));
      const { budget } = summary;
      const [alertMonth, alertLevel] = String(store.getMeta('budget_alert') || ':ok').split(':');
      const prevRank = alertMonth === summary.month ? BUDGET_RANK[alertLevel] ?? 0 : 0;
      if (BUDGET_RANK[budget.level] > prevRank) {
        const pct = Math.round(budget.ratio * 100);
        log(budget.exhausted
          ? `ALERT 本月 dl. 估算流量费 ${budget.estimatedCost.toFixed(2)}/${budget.budgetCny} 元（${pct}%），预算耗尽：下载链接切回主域名，统计暂停`
          : `ALERT 本月 dl. 估算流量费 ${budget.estimatedCost.toFixed(2)}/${budget.budgetCny} 元（${pct}%），已过 ${budget.level}% 预算线`);
      }
      store.setMeta('budget_alert', `${summary.month}:${budget.level}`);
      store.setMeta('budget_exhausted', budget.exhausted ? '1' : '0');

      const localPages = htmlPaths.map(path => ({ key: basename(path), body: renderSiteFile(path, summary) }));
      if (values['out-dir']) {
        mkdirSync(resolve(values['out-dir']), { recursive: true });
        for (const page of localPages) writeFileSync(join(resolve(values['out-dir']), page.key), page.body);
      }
      let published = [];
      if (values.publish) {
        // 以 OSS 当前线上页为底只换统计栏，避免本地模板版本滞后把已发布的新版整页回退；读取失败（非 404）直接中止不覆盖。
        const client = siteClientFromEnv(env, { fetchImpl });
        const livePages = [];
        for (const path of htmlPaths) {
          const key = basename(path);
          let html;
          try {
            html = (await client.getObjectBuffer(key)).toString('utf8');
          } catch (error) {
            if (error?.status !== 404) throw error;
            html = readFileSync(path, 'utf8');
          }
          livePages.push({ key, body: renderLandingPageStats(html, summary) });
        }
        published = await publishSiteFiles({ client, files: livePages });
      }

      store.setMeta('consecutive_failures', '0');
      log(`OK 处理 ${ingested} 个日志对象（跳过已处理 ${skipped}）；人数 ${summary.people} 次数 ${summary.downloads} 今日 ${summary.today}；预算 ${budget.level}${values.publish ? `；已上传 ${published.length} 页` : ''}`);
      return {
        ok: true,
        ingested,
        skipped,
        summary,
        pages: localPages.map(p => ({ key: p.key, sha256: sha256Hex(p.body) })),
        published,
      };
    } catch (error) {
      const failures = Number(store.getMeta('consecutive_failures') || 0) + 1;
      store.setMeta('consecutive_failures', String(failures));
      log(`${failures >= FAILURE_ALERT_THRESHOLD ? 'ALERT' : 'ERROR'} 统计同步失败（连续 ${failures} 次）：${error.message || error}`);
      throw error;
    }
  } finally {
    store.close();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runSiteStatsSync().then(out => {
    if (process.argv.includes('--json')) console.log(JSON.stringify(out, null, 2));
  }).catch(error => {
    console.error(`${new Date().toISOString()} 统计同步失败：${error.message || error}`);
    process.exit(1);
  });
}
