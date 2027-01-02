// 中台状态读取守卫：静态剥离注释扫描 /v1/state 字面量 + hub.mjs 运行时调用来源计数。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { closeAllSharedHubDbs, sharedHubDbStats } from '../src/hub-usage-db.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 现有白名单（2026-12-22 复盘后从 25 个文件收紧到 14 个）：只允许这些文件保留 /v1/state 字面量，新增文件一律拒绝。
const ALLOWED_STATE_READERS = new Set([
  'scripts/pr-review-sweep.mjs',
  'src/card-closeout.mjs',
  'src/card-delegate.mjs',
  'src/dag-controller.mjs',
  'src/dag-runtime.mjs',
  'src/dag-service.mjs',
  'src/dag-stall.mjs',
  'src/hub-scheduling-session.mjs',
  'src/hub-snapshot.mjs',
  'src/hub.mjs',
  'src/mobile-write.mjs',
  'src/server.mjs',
  'src/service-restart.mjs',
  'src/usage-settlement.mjs',
]);

// 逐字符扫描剥离 // 与 /* */ 注释，保留字符串与模板字面量内的 http:// 或路径文本。
export function stripJsComments(source) {
  let out = '';
  let mode = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (mode === 'line') {
      if (ch === '\n') { mode = 'code'; out += ch; } else out += ' ';
    } else if (mode === 'block') {
      if (ch === '*' && next === '/') { mode = 'code'; out += '  '; i += 1; }
      else out += ch === '\n' ? '\n' : ' ';
    } else if (mode === 'single' || mode === 'double') {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 1; }
      else if ((mode === 'single' && ch === "'") || (mode === 'double' && ch === '"')) mode = 'code';
    } else if (mode === 'template') {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 1; }
      else if (ch === '`') mode = 'code';
    } else if (ch === '/' && next === '/') { mode = 'line'; out += '  '; i += 1; }
    else if (ch === '/' && next === '*') { mode = 'block'; out += '  '; i += 1; }
    else if (ch === "'") { mode = 'single'; out += ch; }
    else if (ch === '"') { mode = 'double'; out += ch; }
    else if (ch === '`') { mode = 'template'; out += ch; }
    else out += ch;
  }
  return out;
}

function listMjsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listMjsFiles(full));
    else if (entry.endsWith('.mjs')) out.push(full);
  }
  return out;
}

test('注释剥离器：注释里的 /v1/state 不计入，字符串里的地址保留', () => {
  const sample = "// const a = '/v1/state?before=1';\n/* hubRequest(c, '/v1/state') */\nconst u = 'http://127.0.0.1/v1/state';\nconst s = `/v1/state?before=${1}`;";
  const stripped = stripJsComments(sample);
  assert.equal(stripped.includes('?before=1'), false);
  assert.ok(stripped.includes("const u = 'http://127.0.0.1/v1/state';"));
  assert.ok(stripped.includes('const s = `/v1/state?before=${1}`;'));
});

test('静态守卫：src/ 与 scripts/ 代码中的 /v1/state 字面量不超出收紧后的白名单', () => {
  const found = [];
  for (const dir of ['src', 'scripts']) {
    for (const file of listMjsFiles(path.join(ROOT, dir))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (stripJsComments(readFileSync(file, 'utf8')).includes('/v1/state')) found.push(rel);
    }
  }
  assert.ok(found.includes('src/hub-snapshot.mjs'), '快照模块必须是唯一新增的全量状态读取者');
  const unexpected = found.filter(file => !ALLOWED_STATE_READERS.has(file));
  assert.deepEqual(unexpected, [], `新增未经守卫登记的直接 /v1/state 读取：${unexpected.join(', ')}`);
  assert.ok(!ALLOWED_STATE_READERS.has('src/notifier.mjs'), '桌面通知必须走快照，不得出现在直读白名单');

  // 启动脚本必须把 server 的内存快照挂回共享 config（防 PR #1232 式接线漏挂回归）
  const startCode = readFileSync(path.join(ROOT, 'scripts/start.mjs'), 'utf8');
  assert.ok(startCode.includes('config.hubSnapshot = server.hubSnapshot || null;'), 'start.mjs 必须把 server.hubSnapshot 挂回共享 config');

  // readHubSnapshotState 的 /v1/state 只出现在 directRead 定义一处，且 disk.state 返回在其之前
  const closeoutCode = stripJsComments(readFileSync(path.join(ROOT, 'src/card-closeout.mjs'), 'utf8'));
  const fnStart = closeoutCode.indexOf('export async function readHubSnapshotState');
  const fnEnd = closeoutCode.indexOf('export function createCardCloseoutSweeper', fnStart);
  const fnCode = closeoutCode.slice(fnStart, fnEnd);
  assert.equal(fnCode.split('/v1/state').length - 1, 1, 'readHubSnapshotState 内 /v1/state 只能出现在 directRead 定义一处');
  assert.ok(fnCode.indexOf('return disk.state') < fnCode.lastIndexOf('return directRead();'), '磁盘已有快照必须先返回，不得落入直读');
});

test('运行时守卫：并发总览读取与写后刷新只由 hub-snapshot.mjs 发起 /v1/state', async t => {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { getHubStateReadProbe, resetHubStateReadProbe, resetHubStateCache } = await import('../src/hub.mjs');
  const { fakeHub, json, listen, close } = await import('./helpers.mjs');

  resetHubStateCache();
  resetHubStateReadProbe();
  const base = mkdtempSync(path.join(tmpdir(), 'hub-guard-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const db = new DatabaseSync(path.join(base, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '1', JSON.stringify({ id: 1, state: 'open', title: '待确认', rule: 'V6开发' }));
  db.close();
  writeFileSync(path.join(base, 'rules.json'), JSON.stringify({ rules: [{ name: 'V6开发', tags: ['v6'] }], agents: {} }));

  let seq = 1;
  const hub = await fakeHub((req, res) => {
    if (req.method === 'POST') { seq += 1; return json(res, { ok: true }); }
    return json(res, { seq, runs: [], cards: [{ id: 1, state: 'open', title: '待确认', rule: 'V6开发' }], lines: [], spending: {} });
  });
  t.after(() => close(hub.server));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-k', host: '127.0.0.1', root: base, rulesFile: path.join(base, 'rules.json'), sessionPlugins: false }, false);
  assert.ok(server.hubSnapshot, 'createConsoleServer 必须暴露 hubSnapshot 供启动脚本接线');
  t.after(() => close(server));
  const url = await listen(server);

  resetHubStateReadProbe();
  await Promise.all(Array.from({ length: 20 }, () => fetch(`${url}/api/state`).then(r => r.json())));
  await fetch(`${url}/api/cards/1/resolve`, {
    method: 'POST',
    headers: { origin: url, 'x-console-request': '1', 'content-type': 'application/json' },
    body: '{}',
  });
  await fetch(`${url}/api/state`).then(r => r.json());

  const probe = getHubStateReadProbe();
  assert.ok(probe.length >= 1, '运行时应记录到快照读取');
  const callers = [...new Set(probe.map(entry => entry.caller))];
  assert.deepEqual(callers, ['src/hub-snapshot.mjs'], `快照路径只允许 hub-snapshot.mjs 读取 /v1/state，实际：${callers.join(', ')}`);
  assert.equal(existsSync(path.join(base, 'state', 'hub-snapshot.json')), true);
});

test('静态守卫：src/ 与 scripts/ 禁止绕过 hub-usage-db.mjs 独立用 DatabaseSync 打开 hub.db，且 sweep 在 finally 关闭连接', () => {
  const srcDbOpeners = [];
  for (const file of listMjsFiles(path.join(ROOT, 'src'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const code = stripJsComments(readFileSync(file, 'utf8'));
    if (/\bDatabaseSync\b/.test(code)) srcDbOpeners.push(rel);
  }
  assert.deepEqual(srcDbOpeners, ['src/hub-usage-db.mjs'], `src/ 仅允许 hub-usage-db.mjs 持有 DatabaseSync，实际：${srcDbOpeners.join(', ')}`);

  const scriptHubDbOpeners = [];
  for (const file of listMjsFiles(path.join(ROOT, 'scripts'))) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    const code = stripJsComments(readFileSync(file, 'utf8'));
    if (/\bDatabaseSync\b/.test(code) && /hub\.db/.test(code)) scriptHubDbOpeners.push(rel);
  }
  assert.deepEqual(scriptHubDbOpeners, [], `scripts/ 禁止直接用 DatabaseSync 打开 hub.db：${scriptHubDbOpeners.join(', ')}`);

  const sweepCode = stripJsComments(readFileSync(path.join(ROOT, 'scripts/pr-review-sweep.mjs'), 'utf8'));
  assert.match(sweepCode, /finally\s*\{[\s\S]*closeAllSharedHubDbs\s*\(/, 'scripts/pr-review-sweep.mjs 必须在 finally 显式关闭共享只读连接');
});

test('运行时守卫：多控制台实例按 root 隔离清理共享只读句柄，关闭 serverA 不误关 serverB', async t => {
  closeAllSharedHubDbs();
  const { createConsoleServer } = await import('../src/server.mjs');
  const { fakeHub, json, listen, close } = await import('./helpers.mjs');
  const mkRoot = prefix => {
    const dir = mkdtempSync(path.join(tmpdir(), prefix));
    const db = new DatabaseSync(path.join(dir, 'hub.db'));
    db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
    db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run('cards', '1', JSON.stringify({ id: 1, state: 'open', title: prefix }));
    db.close();
    writeFileSync(path.join(dir, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
    return dir;
  };
  const rootA = mkRoot('hub-guard-a-');
  const rootB = mkRoot('hub-guard-b-');
  t.after(() => {
    closeAllSharedHubDbs();
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  });
  const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: [], cards: [], lines: [], spending: {} }));
  t.after(() => close(hub.server));

  const serverA = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: rootA, rulesFile: path.join(rootA, 'rules.json'), sessionPlugins: false }, false);
  const serverB = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root: rootB, rulesFile: path.join(rootB, 'rules.json'), sessionPlugins: false }, false);
  t.after(() => close(serverB));
  const [urlA, urlB] = await Promise.all([listen(serverA), listen(serverB)]);

  await Promise.all([
    fetch(`${urlA}/api/state`).then(r => r.json()),
    fetch(`${urlB}/api/state`).then(r => r.json()),
  ]);
  assert.equal(sharedHubDbStats().count, 2);

  await close(serverA);
  assert.equal(sharedHubDbStats().count, 1, '关闭 serverA 仅清理 rootA 句柄，保留 rootB 共享连接');
  const resB = await fetch(`${urlB}/api/state`).then(r => r.json());
  assert.equal(resB.cards[0].title, 'hub-guard-b-');
});
