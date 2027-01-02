import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createUsageRunsReader,
  createHubCardReaders,
  getSharedHubDb,
  closeSharedHubDb,
  closeAllSharedHubDbs,
  sharedHubDbStats,
} from '../src/hub-usage-db.mjs';

function makeDb(dir) {
  const db = new DatabaseSync(path.join(dir, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  const put = (collection, key, data) => db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run(collection, key, JSON.stringify(data));
  put('runs', '1', { id: 1, rule: 'V6开发', agent: 'claude', state: 'done', attempts: 1, created_at: '2026-12-17T00:00:00Z', claimed_at: '2026-12-17T00:00:01Z', finished_at: '2026-12-17T00:01:00Z', usage: '{"input":10,"output":2,"cost":0.5}' });
  put('runs', '2', { id: 2, rule: 'V6开发', agent: 'claude', state: 'claimed', attempts: 0, created_at: '2026-12-17T00:02:00Z', claimed_at: '2026-12-17T00:02:01Z', finished_at: null, usage: null });
  put('runs', '3', { id: 3, rule: '巡检', agent: 'none', state: 'done', attempts: 1, created_at: '2026-12-17T00:03:00Z', claimed_at: null, finished_at: '2026-12-17T00:03:10Z', usage: null });
  put('events', '7', { id: 7, subject: 'n1', type: 'schedule.tick' });
  put('run_events', '1:7', { run_id: 1, event_id: 7 });
  db.close();
}

test('本地中台库读取：按轮次编号增量取数，带用量与事件节点', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-usage-db-'));
  try {
    makeDb(dir);
    const read = createUsageRunsReader(dir);
    const first = await read(-1, 10);
    assert.deepEqual(first.map(run => run.id), [1, 2, 3], '按 id 升序，含在跑轮次');
    assert.deepEqual(first[0].usage, { input: 10, output: 2, cost: 0.5 }, 'usage 字符串解析成对象');
    assert.equal(first[0].finishedAt, '2026-12-17T00:01:00Z');
    assert.equal(first[1].finishedAt, null, '在跑轮次如实给 null');
    assert.deepEqual(first[0].events, [{ subject: 'n1' }], 'run_events → events 归集节点 subject');
    const second = await read(1, 10);
    assert.deepEqual(second.map(run => run.id), [2, 3], '水位之后的增量');
    assert.deepEqual(await read(3, 10), [], '到底后返回空');
  } finally {
    closeSharedHubDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('库文件缺失或不可读时抛可识别错误，不静默当成「没有新轮次」', async () => {
  // 静默返回空数组会被上层当成「已追平」，把冻结的累计显示成已对账（PR #1179 审阅 P2-1）。
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-usage-none-'));
  try {
    const read = createUsageRunsReader(dir);
    await assert.rejects(read(0, 10), error => error.code === 'USAGE_DB_UNREADABLE');
  } finally {
    closeSharedHubDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('byIds 按编号回读（含在跑轮次），idBefore 给出首次补账起点', async () => {
  // byIds 曾因写在 return 之后是不可达代码，从未挂到读取器上；结算用它核实在途轮次是否已结束。
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-usage-ids-'));
  try {
    makeDb(dir);
    const read = createUsageRunsReader(dir);
    assert.deepEqual((await read.byIds([3, 2, 99])).map(run => run.id).sort(), [2, 3]);
    assert.deepEqual(await read.byIds([]), []);
    assert.equal(await read.idBefore('2026-12-17T00:02:00Z'), 1, '第一条不早于该时刻的是 #2，起点是它减一');
    assert.equal(await read.idBefore('2027-01-01T00:00:00Z'), 3, '没有更新的轮次时取当前最大编号，不重放历史');
  } finally {
    closeSharedHubDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('本地卡片读取：options 为 JSON 字符串时安全解析为数组，异常值兜底空数组', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-card-options-'));
  try {
    const db = new DatabaseSync(path.join(dir, 'hub.db'));
    db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
    const put = (collection, key, data) => db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run(collection, key, JSON.stringify(data));
    put('cards', '562', { id: 562, state: 'open', title: '字符串数组选项', options: '[{"label":"继续"},{"label":"暂停"}]' });
    put('cards', '561', { id: 561, state: 'done', title: '非法 JSON 字符串', options: '[{"label":' });
    put('cards', '560', { id: 560, state: 'done', title: '非数组 JSON 字符串', options: '{"label":"不是数组"}' });
    put('cards', '559', { id: 559, state: 'open', title: '原生数组选项', options: ['A', 'B'] });
    put('cards', '558', { id: 558, state: 'open', title: '无选项' });
    db.close();

    const readers = createHubCardReaders(dir);
    const open = await readers.readCards();
    assert.deepEqual(open.map(card => card.id), [562, 559, 558]);
    assert.deepEqual(open.find(card => card.id === 562).options, [{ label: '继续' }, { label: '暂停' }]);
    assert.deepEqual(open.find(card => card.id === 559).options, ['A', 'B']);
    assert.equal('options' in open.find(card => card.id === 558), false);

    const recent = await readers.readRecentCards();
    assert.deepEqual(recent.map(card => card.id), [561, 560]);
    assert.deepEqual(recent.find(card => card.id === 561).options, [], '非法 JSON 字符串兜底空数组，不抛错');
    assert.deepEqual(recent.find(card => card.id === 560).options, [], '非数组 JSON 字符串兜底空数组');
  } finally {
    closeSharedHubDb(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('共享只读池：库缺失或损坏不残留空池条目，就绪后自动重试恢复，且空路径 close 不抛错', async t => {
  closeAllSharedHubDbs();
  const dir = mkdtempSync(path.join(tmpdir(), 'hub-usage-retry-'));
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal(closeSharedHubDb(undefined), false, '缺省 root 安全返回 false');
  assert.equal(closeSharedHubDb(''), false, '空字符串 root 安全返回 false');

  const runs = createUsageRunsReader(dir);
  await assert.rejects(() => runs(0, 10), error => error?.code === 'USAGE_DB_UNREADABLE');
  assert.equal(sharedHubDbStats().count, 0, '库不存在失败后不得在共享池残留空条目');

  writeFileSync(path.join(dir, 'hub.db'), 'not a valid sqlite file');
  const cards = createHubCardReaders(dir);
  await assert.rejects(() => cards.readCards(), error => error?.code === 'USAGE_DB_UNREADABLE');
  assert.equal(sharedHubDbStats().count, 0, '库损坏打开失败后不得在共享池残留空条目');

  rmSync(path.join(dir, 'hub.db'));
  makeDb(dir);
  const loaded = await runs(0, 10);
  assert.deepEqual(loaded.map(run => run.id), [1, 2, 3], '库就绪后自动重试成功');
  assert.equal(sharedHubDbStats().count, 1);

  // 库被删除后再次读取应释放旧句柄并清空池条目、抛 USAGE_DB_UNREADABLE
  rmSync(path.join(dir, 'hub.db'));
  await assert.rejects(() => runs(0, 10), error => error?.code === 'USAGE_DB_UNREADABLE');
  assert.equal(sharedHubDbStats().count, 0, '库被删除后旧句柄释放且池条目清零');
});

test('共享只读池：目录软链、文件软链、先建 reader 后建目录以及原子 rename 替换均共享 1 条连接且可安全关闭', async t => {
  closeAllSharedHubDbs();
  const base = mkdtempSync(path.join(tmpdir(), 'hub-usage-sym-'));
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(base, { recursive: true, force: true });
  });
  const realDir = path.join(base, 'real-root');
  const dirLink = path.join(base, 'link-root');
  const fileLinkDir = path.join(base, 'file-link-root');

  // 先在目录尚未创建前就构造 reader（验证不会固化未归一化的旧路径键）
  const preReader = createUsageRunsReader(dirLink);
  mkdirSync(realDir, { recursive: true });
  mkdirSync(fileLinkDir, { recursive: true });
  symlinkSync(realDir, dirLink);
  makeDb(realDir);
  symlinkSync(path.join(realDir, 'hub.db'), path.join(fileLinkDir, 'hub.db'));

  const realReader = createUsageRunsReader(realDir);
  const linkCards = createHubCardReaders(fileLinkDir);
  const direct = getSharedHubDb(dirLink);

  assert.deepEqual((await preReader(0, 10)).map(r => r.id), [1, 2, 3]);
  assert.deepEqual((await realReader(0, 10)).map(r => r.id), [1, 2, 3]);
  assert.deepEqual(await linkCards.readCards(), []);
  assert.equal(direct.prepare("SELECT count(*) AS n FROM projections WHERE collection = 'runs'").get().n, 3);
  assert.equal(sharedHubDbStats().count, 1, '真实目录、目录软链、文件软链指向同一 hub.db 时必须共享 1 条只读连接');

  // 原子 rename 替换 hub.db（模拟中台重建/恢复）
  const staged = path.join(realDir, 'hub.db.new');
  const db2 = new DatabaseSync(staged);
  db2.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db2.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)')
    .run('runs', '99', JSON.stringify({ id: 99, rule: 'r', agent: 'a', state: 'done', created_at: '2027-01-02T00:00:00Z' }));
  db2.close();
  renameSync(staged, path.join(realDir, 'hub.db'));

  assert.deepEqual((await preReader(0, 10)).map(r => r.id), [99], 'rename 替换后自动重开并读到新库');
  assert.equal(sharedHubDbStats().count, 1);

  // 先删文件软链再通过软链目录关闭，仍能精准释放共享句柄
  rmSync(path.join(fileLinkDir, 'hub.db'));
  assert.equal(closeSharedHubDb(fileLinkDir), true, '文件软链移除后仍能通过原别名释放共享连接');
  assert.equal(sharedHubDbStats().count, 0);
});
