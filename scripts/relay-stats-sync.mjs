#!/usr/bin/env node
// 官方中转在线/累计注册汇总同步（launchd 每 60 秒调用；注册数每 5 分钟读一次 swasctl，可用 --force-registered 立即读）。
// 自包含 CLI：仅依赖 lib/relay-public-stats.mjs，便于复制到本机固定运行目录由 launchd 执行。
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { acquireRelaySyncLock, defaultRelayStatePath, syncRelayStats } from './lib/relay-public-stats.mjs';

const LOG_RETENTION_MS = 7 * 24 * 3600_000;

function appendLog(logPath, message) {
  const abs = resolve(logPath);
  mkdirSync(dirname(abs), { recursive: true });
  const now = Date.now();
  if (existsSync(abs)) {
    const kept = readFileSync(abs, 'utf8').split('\n').filter(l => l && !(Date.parse(l.slice(0, 24)) < now - LOG_RETENTION_MS));
    writeFileSync(abs, kept.length ? `${kept.join('\n')}\n` : '');
  }
  appendFileSync(abs, `${new Date(now).toISOString()} ${message}\n`);
}

const logFile = process.env.RELAY_STATS_LOG_FILE || join(homedir(), 'Library/Logs/nomoto-site-stats.log');

const lockDir = `${defaultRelayStatePath(process.env) || resolve(logFile)}.lock`;
const releaseLock = acquireRelaySyncLock(lockDir);
if (!releaseLock) {
  appendLog(logFile, 'SKIP relay-stats 上一次同步仍在运行，本轮跳过');
} else {
  process.on('exit', () => { try { releaseLock(); } catch { /* 忽略 */ } });
  syncRelayStats({ forceRegistered: process.argv.includes('--force-registered') }).then(({ payload, warnings }) => {
    releaseLock();
    for (const w of warnings) appendLog(logFile, `WARN relay-stats ${w}`);
    appendLog(logFile, `OK relay-stats 在线 ${payload.online ?? '—'} 累计注册 ${payload.registered ?? '—'} 已上传 relay-stats.json`);
  }).catch(error => {
    releaseLock();
    appendLog(logFile, `ERROR relay-stats 同步失败：${error.message || error}`);
    process.exit(1);
  });
}
