import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import {
  createUsageRunsReader,
  createHubCardReaders,
  getSharedHubDb,
  closeSharedHubDb,
  closeAllSharedHubDbs,
  sharedHubDbStats,
} from '../src/hub-usage-db.mjs';

function makeRoot(t, prefix = 'hub-db-pool-') {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

function writeHubDb(root, { runs = [], cards = [] } = {}) {
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec('CREATE TABLE projections (collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))');
  const put = db.prepare('INSERT OR REPLACE INTO projections (collection, key, data) VALUES (?, ?, ?)');
  for (const run of runs) put.run('runs', String(run.id), JSON.stringify(run));
  for (const card of cards) put.run('cards', String(card.id), JSON.stringify(card));
  db.close();
}

test('多处 reader 共用同一条 hub.db 只读连接（按规范化路径共享）', async t => {
  const root = makeRoot(t);
  writeHubDb(root, {
    runs: [{ id: 7, state: 'done', rule: 'r', agent: 'a', created_at: '2027-01-02T00:00:00Z', finished_at: '2027-01-02T00:01:00Z', usage: { input: 1, output: 2 } }],
    cards: [{ id: 3, state: 'open', title: '待处理卡', options: [] }],
  });

  const runsReader = createUsageRunsReader(root);
  const cardReader = createHubCardReaders(root);
  const direct = getSharedHubDb(root);

  const runs = await runsReader(0, 100);
  const cards = await cardReader.readCards();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, 7);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, '待处理卡');
  assert.equal(direct.prepare("SELECT count(*) AS n FROM projections WHERE collection = 'runs'").get().n, 1);

  const stats = sharedHubDbStats();
  assert.equal(stats.count, 1, '同一 hub.db 只应建立 1 条共享只读连接');
  assert.equal(stats.keys.length, 1);
});

test('hub.db 被替换（inode 变化）后自动安全重开，不报 stale / 不读旧数据', async t => {
  const root = makeRoot(t);
  writeHubDb(root, { runs: [{ id: 1, state: 'done', created_at: '2027-01-02T00:00:00Z' }] });
  const reader = createUsageRunsReader(root);
  assert.equal((await reader(0, 10)).length, 1);
  assert.equal(sharedHubDbStats().count, 1);

  rmSync(path.join(root, 'hub.db'));
  writeHubDb(root, { runs: [{ id: 2, state: 'done', created_at: '2027-01-02T00:00:00Z' }] });

  const runs = await reader(0, 10);
  assert.deepEqual(runs.map(run => run.id), [2], '库替换后应读到新库内容');
  assert.equal(sharedHubDbStats().count, 1, '替换后仍只有 1 条共享连接');
});

test('reader.close() 与 closeAllSharedHubDbs() 释放句柄后可重建', async t => {
  const root = makeRoot(t);
  writeHubDb(root, { cards: [{ id: 1, state: 'open', title: '第一张' }] });
  const cards = createHubCardReaders(root);
  assert.equal((await cards.readCards()).length, 1);
  assert.equal(sharedHubDbStats().count, 1);

  cards.close();
  assert.equal(sharedHubDbStats().count, 0, 'close 后共享池不再持有连接');
  assert.equal((await cards.readCards()).length, 1, '释放后再读自动重开');

  const runs = createUsageRunsReader(root);
  assert.equal(sharedHubDbStats().count, 1);
  closeAllSharedHubDbs();
  assert.equal(sharedHubDbStats().count, 0);
  assert.equal((await runs(0, 10)).length, 0);
  assert.equal(sharedHubDbStats().count, 1);
});

test('hub.db 缺失或损坏时保持 USAGE_DB_UNREADABLE 显式失败，不静默返回空数组', async t => {
  const root = makeRoot(t);
  closeSharedHubDb(root);
  const missing = createUsageRunsReader(root);
  await assert.rejects(() => missing(0, 10), error => error?.code === 'USAGE_DB_UNREADABLE');
  assert.equal(existsSync(path.join(root, 'hub.db')), false);

  writeFileSync(path.join(root, 'hub.db'), 'not a sqlite database');
  const broken = createHubCardReaders(root);
  await assert.rejects(() => broken.readCards(), error => error?.code === 'USAGE_DB_UNREADABLE');
});

test('控制台 server 关闭后共享只读句柄释放，新建 reader 可重建', async t => {
  const root = makeRoot(t);
  writeHubDb(root, { cards: [{ id: 1, state: 'open', title: '共享池卡片' }] });
  const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: [], cards: [], lines: [], spending: {} }));
  t.after(() => close(hub.server));
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root,
    rulesFile: path.join(root, 'rules.json'), sessionPlugins: false,
  }, false);
  const url = await listen(server);

  const res = await fetch(`${url}/api/state`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.cards[0].title, '共享池卡片');
  assert.equal(sharedHubDbStats().count, 1);

  await close(server);
  assert.equal(sharedHubDbStats().count, 0, 'server 关闭后不再持有只读句柄');
  assert.equal((await createHubCardReaders(root).readCards()).length, 1, '释放后新建 reader 自动重开');
  assert.equal(sharedHubDbStats().count, 1);
});
