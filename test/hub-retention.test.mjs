// 中台历史保留：只丢弃阈值前的事实/轮次/事件，卡片索引键一份不动（integrity_check 必须 ok）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pruneHubHistory, cardHashFor } from '../scripts/hub-retention.mjs';

const DAY = 86400e3;

function fixtureHub() {
  const root = mkdtempSync(path.join(tmpdir(), 'hub-retention-'));
  const masterKey = 'k'.repeat(43);
  writeFileSync(path.join(root, 'master.key'), masterKey);
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.function('card_hash', { deterministic: true }, cardHashFor(masterKey));
  db.exec(`CREATE TABLE facts(seq INTEGER PRIMARY KEY, fact TEXT NOT NULL);
    CREATE TABLE projections(collection TEXT,key TEXT,data TEXT NOT NULL,PRIMARY KEY(collection,key));
    CREATE TABLE projection_refs(collection TEXT,key TEXT,seq INTEGER,PRIMARY KEY(collection,key,seq));
    CREATE INDEX projection_card_hash ON projections(card_hash(json_extract(data,'$.id'),json_extract(data,'$.created_at'))) WHERE collection='cards';`);
  const now = Date.now();
  const insertFact = db.prepare('INSERT INTO facts(seq,fact) VALUES(?,?)');
  const insertRow = db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)');
  const insertRef = db.prepare('INSERT INTO projection_refs(collection,key,seq) VALUES(?,?,?)');
  for (let i = 1; i <= 10; i++) {
    const at = now - (i <= 5 ? 20 : 1) * DAY;
    insertFact.run(i, JSON.stringify({ seq: i, at, changes: [] }));
    insertRef.run('runs', String(i), i);
    insertRow.run('runs', String(i), JSON.stringify({ id: i, created_at: new Date(at).toISOString(), state: 'done' }));
    insertRow.run('events', String(i), JSON.stringify({ id: i, key: `e${i}`, received_at: new Date(at).toISOString() }));
    insertRow.run('run_events', `${i}:${i}`, JSON.stringify({ run_id: i, event_id: i }));
  }
  insertRow.run('cards', '1', JSON.stringify({ id: 1, created_at: new Date(now - 30 * DAY).toISOString(), state: 'open' }));
  db.close();
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('按 14 天保留：旧事实/轮次/事件删除，新数据与卡片保留，完整性通过', async t => {
  const { root, cleanup } = fixtureHub();
  t.after(cleanup);
  const dry = await pruneHubHistory({ root, days: 14, dryRun: true });
  assert.deepEqual(dry.planned, { facts: 5, runs: 5, events: 5 });
  const db0 = new DatabaseSync(path.join(root, 'hub.db'));
  assert.equal(db0.prepare('SELECT COUNT(*) n FROM facts').get().n, 10, 'dry-run 不删除');
  db0.close();

  const record = await pruneHubHistory({ root, days: 14, batch: 2, pauseMs: 0 });
  assert.equal(record.removed.facts, 5);
  assert.equal(record.removed.runs, 5);
  assert.equal(record.removed.events, 5);
  assert.equal(record.integrity, 'ok');

  const db = new DatabaseSync(path.join(root, 'hub.db'));
  assert.equal(db.prepare('SELECT COUNT(*) n FROM facts').get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM projections WHERE collection='runs'").get().n, 5);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM projections WHERE collection='cards'").get().n, 1, '卡片不受影响');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM projection_refs').get().n, 5);
  db.close();
});

test('数据量不足保留期时什么都不删', async t => {
  const { root, cleanup } = fixtureHub();
  t.after(cleanup);
  const record = await pruneHubHistory({ root, days: 365 });
  assert.deepEqual(record.removed.facts, 0);
  assert.equal(record.integrity, 'ok');
});
