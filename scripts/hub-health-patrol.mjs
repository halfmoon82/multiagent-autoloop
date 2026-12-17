#!/usr/bin/env node
// 中台健康巡检（无模型、低负担）：只看文件体量和 /healthz 这类内存内应答，
// 不读 /v1/state、不写中台、不开 SQLite——巡检本身不能再给中台或控制台加负担。
// 判定阈值来自 2026-12-17 事故：库 757MB、WAL 57MB 时派发 5s 超时误判成失败。
import { statSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const WAL_WARN_BYTES = 256 * 1024 * 1024;
const WAL_CRITICAL_BYTES = 512 * 1024 * 1024;
const DB_WARN_BYTES = 1536 * 1024 * 1024;
const DB_CRITICAL_BYTES = 2 * 1024 * 1024 * 1024;
const HEALTHZ_SLOW_MS = 1500;
const HEALTHZ_TIMEOUT_MS = 2000;

export function evaluateHubHealth({ healthzMs = null, healthzOk = false, dbBytes = null, walBytes = null } = {}) {
  const reasons = [];
  let level = 'normal';
  const raise = next => { if (level === 'normal') level = next; };
  if (!healthzOk) { level = 'critical'; reasons.push('中台没有应答健康检查'); }
  else if (Number(healthzMs) > HEALTHZ_SLOW_MS) { raise('warn'); reasons.push(`健康检查耗时 ${Math.round(healthzMs)}ms`); }
  if (Number(walBytes) >= WAL_CRITICAL_BYTES) { level = 'critical'; reasons.push(`日志文件 ${gb(walBytes)}GB，需要压缩`); }
  else if (Number(walBytes) >= WAL_WARN_BYTES) { raise('warn'); reasons.push(`日志文件 ${gb(walBytes)}GB 偏大`); }
  if (Number(dbBytes) >= DB_CRITICAL_BYTES) { level = 'critical'; reasons.push(`数据库 ${gb(dbBytes)}GB，需要压缩`); }
  else if (Number(dbBytes) >= DB_WARN_BYTES) { raise('warn'); reasons.push(`数据库 ${gb(dbBytes)}GB 偏大`); }
  if (level === 'normal' && Number(walBytes) >= WAL_WARN_BYTES / 2) reasons.push(`日志文件 ${gb(walBytes)}GB 仍在增长`);
  return { level, reasons };
}

const gb = bytes => (Number(bytes) / 1024 / 1024 / 1024).toFixed(2);
const mb = bytes => Math.round(Number(bytes) / 1024 / 1024);

function statSize(file) {
  try { return statSync(file).size; } catch { return null; }
}

function writeFileAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } finally { try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ } }
}

export async function patrol({ root, healthzUrl, fetchImpl = fetch, now = () => new Date() } = {}) {
  const started = Date.now();
  let healthzOk = false;
  try {
    const response = await fetchImpl(healthzUrl, { signal: AbortSignal.timeout(HEALTHZ_TIMEOUT_MS) });
    healthzOk = response.ok;
    await response.body?.cancel?.();
  } catch { healthzOk = false; }
  const healthzMs = Date.now() - started;
  const dbBytes = statSize(path.join(root, 'hub.db'));
  const walBytes = statSize(path.join(root, 'hub.db-wal'));
  const verdict = evaluateHubHealth({ healthzOk, healthzMs, dbBytes, walBytes });
  const stateFile = path.join(root, 'hub-health.json');
  let previous = null;
  try { previous = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { /* 首次巡检 */ }
  const record = {
    at: now().toISOString(), level: verdict.level, reasons: verdict.reasons,
    healthzMs, dbBytes, walBytes, previousLevel: previous?.level ?? null,
  };
  writeFileAtomic(stateFile, record);
  if (previous?.level !== verdict.level) {
    try { appendFileSync(path.join(root, 'logs', 'hub-health.log'), `${record.at} ${verdict.level} ${verdict.reasons.join('；') || 'ok'}\n`); } catch { /* 日志失败不影响巡检 */ }
  }
  return record;
}

async function main(argv = process.argv.slice(2)) {
  const root = argv.includes('--root') ? argv[argv.indexOf('--root') + 1] : process.env.AGENT_AUTOLOOP_HOME;
  if (!root) { console.log('没跑成：没有运行目录，巡检未执行'); process.exit(0); }
  const healthzUrl = argv.includes('--healthz') ? argv[argv.indexOf('--healthz') + 1] : 'http://127.0.0.1:50494/healthz';
  const record = await patrol({ root, healthzUrl });
  if (argv.includes('--json')) { console.log(JSON.stringify(record)); return; }
  const size = `库 ${mb(record.dbBytes)}MB、日志文件 ${mb(record.walBytes)}MB`;
  if (record.level === 'normal') console.log(`没事可做：中台健康（${size}）`);
  else console.log(`${record.level === 'critical' ? '发现' : '注意'}：中台${record.level === 'critical' ? '需要处理' : '开始变慢'}——${record.reasons.join('；')}（${size}）`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.log(`没跑成：巡检异常：${error.message}`); process.exit(0); });
