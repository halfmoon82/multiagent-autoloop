#!/usr/bin/env node
// 中台历史保留：按天丢弃旧的事实日志与明细（默认 14 天）。
// 依据 2026-12-17 实测（库副本）：事实日志占 2/3 磁盘但请求不读；明细决定状态汇总耗时。
// 在线执行，按小批删除并在批间让出写锁，避免把单线程中台堵住；card_hash 按上游同款算法注册，
// 删除前后可核对 integrity_check，绝不动卡片行的索引键。
import { DatabaseSync } from 'node:sqlite';
import { createHash, createHmac } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_DAYS = 14;
const DAY_MS = 86400e3;

export function cardHashFor(masterKey) {
  return (id, at) => createHash('sha256')
    .update(createHmac('sha256', masterKey).update(JSON.stringify(['card', id, at])).digest('base64url'))
    .digest('hex');
}

function writeFileAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 }); renameSync(tmp, file); }
  finally { try { unlinkSync(tmp); } catch { /* 已重命名或未写出 */ } }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// 分批删除：每批一个短事务，批间让出 10ms，避免长时间占住中台唯一的写锁。
async function deleteInBatches(db, sql, values, { batch = 400, pauseMs = 10 } = {}) {
  let removed = 0;
  for (let i = 0; i < values.length; i += batch) {
    const slice = values.slice(i, i + batch);
    const stmt = db.prepare(sql(slice.length));
    removed += Number(stmt.run(...slice).changes);
    if (i + batch < values.length) await sleep(pauseMs);
  }
  return removed;
}

export async function pruneHubHistory({ root, days = DEFAULT_DAYS, dryRun = false, batch = 400, pauseMs = 10, now = Date.now() } = {}) {
  const dbPath = path.join(root, 'hub.db');
  if (!existsSync(dbPath)) throw new Error(`没有找到中台数据库：${dbPath}`);
  const masterKey = readFileSync(path.join(root, 'master.key'), 'utf8').trim();
  const db = new DatabaseSync(dbPath);
  db.function('card_hash', { deterministic: true }, cardHashFor(masterKey));
  db.exec('PRAGMA busy_timeout=5000;');
  const cutoff = new Date(now - days * DAY_MS).toISOString();
  const cutoffMs = now - days * DAY_MS;

  const factSeqs = db.prepare('SELECT seq FROM facts WHERE CAST(json_extract(fact, \'$.at\') AS INTEGER) < ?')
    .all(cutoffMs).map(row => Number(row.seq));
  const runKeys = db.prepare("SELECT key FROM projections WHERE collection='runs' AND json_extract(data,'$.created_at') < ?")
    .all(cutoff).map(row => String(row.key));
  const eventKeys = db.prepare("SELECT key FROM projections WHERE collection='events' AND json_extract(data,'$.received_at') < ?")
    .all(cutoff).map(row => String(row.key));

  const summary = { at: new Date(now).toISOString(), cutoff, dryRun, days,
    planned: { facts: factSeqs.length, runs: runKeys.length, events: eventKeys.length }, removed: null };
  if (dryRun) { db.close(); return summary; }

  const started = Date.now();
  const removed = {};
  removed.facts = await deleteInBatches(db, n => `DELETE FROM facts WHERE seq IN (${Array(n).fill('?').join(',')})`, factSeqs, { batch, pauseMs });
  removed.runs = await deleteInBatches(db, n => `DELETE FROM projections WHERE collection='runs' AND key IN (${Array(n).fill('?').join(',')})`, runKeys, { batch, pauseMs });
  removed.events = await deleteInBatches(db, n => `DELETE FROM projections WHERE collection='events' AND key IN (${Array(n).fill('?').join(',')})`, eventKeys, { batch, pauseMs });
  // 指向已删轮次的事件链接、指向已删事实的重放索引：一并清掉，避免 why/重放指到空处。
  removed.runEvents = Number(db.prepare(`DELETE FROM projections WHERE collection='run_events'
    AND CAST(json_extract(data,'$.run_id') AS INTEGER) NOT IN (SELECT CAST(json_extract(data,'$.id') AS INTEGER) FROM projections WHERE collection='runs')`).run().changes);
  removed.projectionRefs = Number(db.prepare('DELETE FROM projection_refs WHERE seq NOT IN (SELECT seq FROM facts)').run().changes);
  const integrity = db.prepare('PRAGMA integrity_check(1)').all().map(row => row.integrity_check ?? row['integrity_check(1)'])[0];
  db.close();

  const record = { ...summary, removed, integrity, elapsedMs: Date.now() - started };
  writeFileAtomic(path.join(root, 'hub-retention.json'), record);
  return record;
}

async function main(argv = process.argv.slice(2)) {
  const arg = name => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
  const root = arg('--root') || process.env.AGENT_AUTOLOOP_HOME;
  if (!root) { console.log('没跑成：没有运行目录，未执行清理'); return; }
  const days = Number(arg('--days') || DEFAULT_DAYS);
  const record = await pruneHubHistory({ root, days, dryRun: argv.includes('--dry-run') });
  const planned = record.planned;
  if (record.dryRun) {
    console.log(`只做检查（未删除）：${days} 天前有事实 ${planned.facts} 条、轮次 ${planned.runs} 条、事件 ${planned.events} 条。`);
    return;
  }
  const removed = record.removed;
  console.log(`已按 ${days} 天保留清理：事实 ${removed.facts}、轮次 ${removed.runs}、事件 ${removed.events}、链接 ${removed.runEvents}，用时 ${record.elapsedMs}ms，完整性 ${record.integrity}。`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.log(`没跑成：清理异常：${error.message}`); process.exit(0); });
}
