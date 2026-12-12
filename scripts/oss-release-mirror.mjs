#!/usr/bin/env node
// 双端单版本流式发布与全站独立 IP 下载统计 CLI（R7, R8 / Spec §4.1）：
// - 合并不自动触发线上发布或 DNS 切换；远端网络同步必须显式带 --confirm-publish。
// - 支持 --dry-run 本地预检 tag、发布说明（「新增 / 修复」与脱敏）及 <=300MB 资产流式 SHA-256。
// - 支持 --refresh-stats 解析 OSS/CDN 访问日志，更新零明文 IP 的 SQLite global_sources 并静态回写 index.html。
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { openDownloadStatsDb, updateLandingPageStats } from './lib/oss-download-stats.mjs';
import {
  DEFAULT_GITHUB_REPO,
  DEFAULT_OSS_BASE_URL,
  MirrorError,
  createGithubReleaseStore,
  createHttpOssStore,
  createLocalOssStore,
  inspectAndVerifyLocalAssets,
  parseReleaseTag,
  syncSingleRelease,
  validateReleaseNotes,
} from './lib/oss-release-mirror.mjs';

export async function runMirrorCli(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      tag: { type: 'string' },
      'previous-tag': { type: 'string' },
      notes: { type: 'string' },
      'notes-file': { type: 'string' },
      asset: { type: 'string', multiple: true },
      'oss-dir': { type: 'string' },
      'oss-endpoint': { type: 'string' },
      'base-url': { type: 'string', default: DEFAULT_OSS_BASE_URL },
      repo: { type: 'string', default: DEFAULT_GITHUB_REPO },
      'state-file': { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
      'confirm-publish': { type: 'boolean', default: false },
      'refresh-stats': { type: 'boolean', default: false },
      db: { type: 'string' },
      'secret-file': { type: 'string' },
      'log-file': { type: 'string', multiple: true },
      'site-html': { type: 'string' },
      'seal-tag': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  if (values['refresh-stats']) {
    if (!values.db || !values['secret-file']) {
      throw new MirrorError('CLI_ARGS_MISSING', '--refresh-stats 需要提供 --db <sqlite路径> 与 --secret-file <0600密钥路径>');
    }
    const store = openDownloadStatsDb({
      dbPath: values.db,
      secretPath: values['secret-file'],
      createSecretIfMissing: true,
    });
    try {
      for (const logFile of values['log-file'] || []) {
        await store.ingestLogFile(logFile);
      }
      if (values['seal-tag']) store.seal(values['seal-tag']);
      const summary = store.getSummary();
      if (values['site-html']) {
        updateLandingPageStats({ htmlPath: values['site-html'], summary });
      }
      return { ok: true, mode: 'refresh-stats', summary };
    } finally {
      store.close();
    }
  }

  if (!values.tag) {
    throw new MirrorError('CLI_ARGS_MISSING', '缺少 --tag <v|app-v|desktop-v><x.y.z>');
  }
  const notesText = values['notes-file'] ? readFileSync(resolve(values['notes-file']), 'utf8') : (values.notes || '');
  const parsedTag = parseReleaseTag(values.tag);
  const validatedNotes = validateReleaseNotes(notesText, {
    tag: values.tag,
    previousTag: values['previous-tag'] || null,
  });
  const assetList = values.asset || [];

  if (values['dry-run']) {
    const checked = await inspectAndVerifyLocalAssets(parsedTag.kind, assetList);
    return {
      ok: true,
      mode: 'dry-run',
      tag: parsedTag.tag,
      kind: parsedTag.kind,
      version: parsedTag.version,
      notesSha256: validatedNotes.sha256,
      assets: checked,
    };
  }

  if (!values['confirm-publish']) {
    throw new MirrorError(
      'PUBLISH_CONFIRMATION_REQUIRED',
      '真实双端发布需要独立人工授权：请先用 --dry-run 核验，获准后显式传入 --confirm-publish'
    );
  }

  const ossStore = values['oss-dir']
    ? createLocalOssStore(values['oss-dir'], { baseUrl: values['base-url'] })
    : createHttpOssStore({ endpoint: values['oss-endpoint'] || values['base-url'], baseUrl: values['base-url'] });
  const githubStore = createGithubReleaseStore({ repo: values.repo });

  return syncSingleRelease({
    tag: values.tag,
    previousTag: values['previous-tag'] || null,
    notes: notesText,
    assets: assetList,
    githubStore,
    ossStore,
    stateFile: values['state-file'] || null,
    baseUrl: values['base-url'],
    repo: values.repo,
  });
}

async function main() {
  try {
    const out = await runMirrorCli(process.argv.slice(2));
    if (process.argv.includes('--json')) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`已完成 (${out.mode || 'sync'})：${out.tag ?? out.summary?.uniqueIps ?? 'ok'}`);
    }
  } catch (error) {
    console.error(`双端镜像执行失败：${error.message || error}`);
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
