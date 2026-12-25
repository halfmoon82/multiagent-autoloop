import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { isChainComplete, sweepChainCloseouts, sweepPausedQueuedRuns, archiveTarget, readCloseouts } from '../src/chain-closeout.mjs';
import { loadChains, chainRuleNames } from '../src/serial-progress.mjs';
import { fakeHub, json, close } from './helpers.mjs';

const doneChain = { project: '/p/demo', lastNode: 'n2', lastEventAt: '2026-11-15T17:06:00.850Z', nodes: { n1: { status: 'done', title: '一' }, n2: { status: 'done', title: '二' } } };
const RULES = [
  { name: 'V6串行推进', when: { cron: '*/15 * * * *' }, cwd: '/p/demo', to: 'v6-controller' },
  { name: 'V6开发', when: { source: 'local', types: ['v6.dev'] }, cwd: '/p/demo', to: 'workbuddy' },
];

function rootWith(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-'));
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(root, name), typeof content === 'string' ? content : JSON.stringify(content));
  return root;
}
const age = (root, name, hoursAgo) => { const t = new Date(Date.now() - hoursAgo * 3600 * 1000); utimesSync(path.join(root, name), t, t); };
const HUB_CONFIG = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' };

test('isChainComplete requires at least one node and all done', () => {
  assert.equal(isChainComplete({ nodes: [{ status: 'done' }, { status: 'done' }] }), true);
  assert.equal(isChainComplete({ nodes: [{ status: 'done' }, { status: 'pending' }] }), false);
  assert.equal(isChainComplete({ nodes: [] }), false);
});

test('chainRuleNames claims by stem at a word boundary, same rule as the project mapping', () => {
  const rules = [{ name: 'V6串行推进' }, { name: 'V6x串行推进' }, { name: '其他' }];
  assert.deepEqual(chainRuleNames('v6-serial.json', rules), ['V6串行推进']);
  assert.deepEqual(chainRuleNames('phase1-serial.json', rules), []);
});

test('archiveTarget appends .done-<date> and dedupes collisions', () => {
  const root = rootWith({ 'x-serial.json': doneChain });
  const first = archiveTarget(root, 'x-serial.json', Date.parse('2026-11-17T05:00:00Z'));
  assert.equal(path.basename(first), 'x-serial.json.done-20261117');
  writeFileSync(first, '{}');
  const second = archiveTarget(root, 'x-serial.json', Date.parse('2026-11-17T05:00:00Z'));
  assert.equal(path.basename(second), 'x-serial.json.done-20261117-2');
  rmSync(root, { recursive: true, force: true });
});

test('a completed stale chain pauses its exclusive cron rule and archives the file', async () => {
  const root = rootWith({ 'v6-serial.json': doneChain });
  age(root, 'v6-serial.json', 2);
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const config = { ...HUB_CONFIG, hubUrl: hub.url };
  const result = await sweepChainCloseouts({ root, rules: RULES, config });
  await close(hub.server);
  assert.equal(result.closed.length, 1);
  assert.equal(result.closed[0].pausedRules.join(','), 'V6串行推进');
  assert.match(result.closed[0].archived, /v6-serial\.json\.done-\d{8}$/);
  const pauses = hub.requests.filter(r => r.method === 'POST' && r.url === '/v1/rules/' + encodeURIComponent('V6串行推进') + '/pause');
  assert.equal(pauses.length, 1, '只暂停专属 cron 规则一次');
  assert.equal(JSON.parse(pauses[0].body).until, null, '无限期暂停');
  assert.ok(JSON.parse(pauses[0].body).reason.includes('全部节点完成'));
  assert.equal(existsSync(path.join(root, 'v6-serial.json')), false, '原文件已归档');
  const lines = readCloseouts(root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].chain, 'v6-serial.json');
  assert.deepEqual(lines[0].pausedRules, ['V6串行推进']);
  const { chains } = await loadChains({ root, rules: RULES });
  assert.equal(chains.length, 0, '归档后不再出现在进度面板');
  rmSync(root, { recursive: true, force: true });
});

test('event rules of the closed chain are never paused', async () => {
  const root = rootWith({ 'v6-serial.json': doneChain });
  age(root, 'v6-serial.json', 2);
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  await sweepChainCloseouts({ root, rules: RULES, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(hub.requests.some(r => r.url.includes(encodeURIComponent('V6开发'))), false);
  rmSync(root, { recursive: true, force: true });
});

test('a chain fresh within the grace window is left untouched', async () => {
  const root = rootWith({ 'v6-serial.json': doneChain });
  age(root, 'v6-serial.json', 0.001);
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const result = await sweepChainCloseouts({ root, rules: RULES, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 0);
  assert.equal(hub.requests.length, 0, '宽限期内不打中台');
  assert.ok(existsSync(path.join(root, 'v6-serial.json')));
  rmSync(root, { recursive: true, force: true });
});

test('an incomplete chain is skipped', async () => {
  const root = rootWith({ 'v6-serial.json': { ...doneChain, nodes: { ...doneChain.nodes, n3: { status: 'pending', title: '三' } } } });
  age(root, 'v6-serial.json', 2);
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const result = await sweepChainCloseouts({ root, rules: RULES, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 0);
  assert.equal(hub.requests.length, 0);
  assert.ok(existsSync(path.join(root, 'v6-serial.json')));
  rmSync(root, { recursive: true, force: true });
});

test('a cron rule also claimed by another live chain is not paused, the completed file still archives', async () => {
  const root = rootWith({
    'a-serial.json': doneChain,
    'a-b-serial.json': { project: '/p/other', nodes: { x: { status: 'pending', title: '活' } } },
  });
  age(root, 'a-serial.json', 2);
  age(root, 'a-b-serial.json', 2);
  const rules = [{ name: 'a-b控制器', when: { cron: '*/5 * * * *' }, cwd: '/p/demo' }];
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const result = await sweepChainCloseouts({ root, rules, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 1, '完成链照常归档');
  assert.deepEqual(result.closed[0].pausedRules, [], '共享 cron 规则不暂停');
  assert.equal(hub.requests.length, 0);
  assert.equal(existsSync(path.join(root, 'a-serial.json')), false, '完成的链文件归档与规则共享无关');
  assert.ok(existsSync(path.join(root, 'a-b-serial.json')), '在途链文件不动');
  rmSync(root, { recursive: true, force: true });
});

test('two completed chains sharing one cron rule: rule is paused once, both files archived', async () => {
  const root = rootWith({
    'a-serial.json': doneChain,
    'a-b-serial.json': { project: '/p/other', nodes: { y: { status: 'done', title: '完' } } },
  });
  age(root, 'a-serial.json', 2);
  age(root, 'a-b-serial.json', 2);
  const rules = [{ name: 'a-b控制器', when: { cron: '*/5 * * * *' }, cwd: '/p/demo' }];
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const result = await sweepChainCloseouts({ root, rules, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 2);
  const pauses = hub.requests.filter(r => r.method === 'POST');
  assert.equal(pauses.length, 2, '每条收口链各暂停一次，中台幂等，规则不会漏停');
  assert.ok(pauses.every(r => r.url === pauses[0].url), '都只指向同一条共享规则');
  assert.equal(existsSync(path.join(root, 'a-serial.json')), false);
  assert.equal(existsSync(path.join(root, 'a-b-serial.json')), false);
  rmSync(root, { recursive: true, force: true });
});

test('a broken in-flight chain file still protects the shared cron rule', async () => {
  const root = rootWith({ 'a-serial.json': doneChain, 'a-b-serial.json': '{broken json' });
  age(root, 'a-serial.json', 2);
  age(root, 'a-b-serial.json', 2);
  const rules = [{ name: 'a-b控制器', when: { cron: '*/5 * * * *' }, cwd: '/p/demo' }];
  const hub = await fakeHub((req, res) => json(res, { changed: true }));
  const result = await sweepChainCloseouts({ root, rules, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(hub.requests.length, 0, '解析失败的破损链也算共享方，规则不暂停');
  assert.deepEqual(result.closed[0].pausedRules, []);
  rmSync(root, { recursive: true, force: true });
});

test('a write during the pause round aborts the archive and leaves an audit trace', async () => {
  const root = rootWith({ 'v6-serial.json': doneChain });
  age(root, 'v6-serial.json', 2);
  const hub = await fakeHub((req, res) => {
    const t = new Date();
    utimesSync(path.join(root, 'v6-serial.json'), t, t); // 模拟编排器恰在暂停期间写入
    json(res, { changed: true });
  });
  const result = await sweepChainCloseouts({ root, rules: RULES, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 0);
  assert.equal(result.errors.length, 1);
  assert.ok(existsSync(path.join(root, 'v6-serial.json')), '活跃数据不被归档');
  const lines = readCloseouts(root);
  assert.equal(lines.length, 1);
  assert.ok(lines[0].error.includes('被写入'));
  rmSync(root, { recursive: true, force: true });
});

test('a hub failure records an error and keeps the file for the next sweep', async () => {
  const root = rootWith({ 'v6-serial.json': doneChain });
  age(root, 'v6-serial.json', 2);
  const hub = await fakeHub((req, res) => json(res, { error: '中台返回 500' }, 500));
  const result = await sweepChainCloseouts({ root, rules: RULES, config: { ...HUB_CONFIG, hubUrl: hub.url } });
  await close(hub.server);
  assert.equal(result.closed.length, 0);
  assert.equal(result.errors.length, 1);
  assert.ok(existsSync(path.join(root, 'v6-serial.json')), '暂停失败不归档，下次巡检重试');
  rmSync(root, { recursive: true, force: true });
});

test('a nonexistent root directory is also a quiet no-op', async () => {
  const root = path.join(mkdtempSync(path.join(tmpdir(), 'closeout-')), 'gone');
  const result = await sweepChainCloseouts({ root, rules: RULES, config: HUB_CONFIG });
  assert.deepEqual(result, { closed: [], skipped: [], errors: [] });
});

test('missing root is a quiet no-op', async () => {
  const result = await sweepChainCloseouts({ root: null, rules: RULES, config: HUB_CONFIG });
  assert.deepEqual(result, { closed: [], skipped: [], errors: [] });
});

test('readCloseouts tolerates a missing or malformed audit file', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-'));
  assert.deepEqual(readCloseouts(root), []);
  writeFileSync(path.join(root, 'closeouts.jsonl'), '{"chain":"a"}\nnot-json\n');
  assert.equal(readCloseouts(root).length, 1, '坏行跳过，好行保留');
  rmSync(root, { recursive: true, force: true });
});

test('GET /api/closeouts serves the audit tail', async () => {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-'));
  const server = createConsoleServer({ root, hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' });
  const url = await listen(server);
  try {
    const empty = await fetch(`${url}/api/closeouts`).then(r => r.json());
    assert.deepEqual(empty.closeouts, []);
    writeFileSync(path.join(root, 'closeouts.jsonl'), '{"chain":"a-serial.json"}\n{"chain":"b-serial.json"}\n');
    const two = await fetch(`${url}/api/closeouts`).then(r => r.json());
    assert.equal(two.closeouts.length, 2);
    assert.equal(two.closeouts[1].chain, 'b-serial.json');
  } finally {
    await close(server);
    rmSync(root, { recursive: true, force: true });
  }
});

// 幽灵排队轮次：规则被无限期暂停后，已排队（或暂停后由 timer/卡片事件补排）的 run 永远不会被领走，
// 却一直计入「等待重试」。收口巡检把它们取消并留痕。
const NOW = Date.parse('2026-11-20T08:00:00Z');
const ago = minutes => new Date(NOW - minutes * 60 * 1000).toISOString();
function stateHub(state) {
  const calls = [];
  const hub = async (config, url, opts = {}) => {
    calls.push({ url, method: opts.method || 'GET' });
    if (url === '/v1/state') return state;
    if (/^\/v1\/runs\/\d+\/cancel$/.test(url)) return { ok: true };
    throw new Error(`unexpected ${url}`);
  };
  return { hub, calls };
}
const queued = (id, rule, createdMinutesAgo, extra = {}) => ({ id, rule, state: 'queued', attempts: 0, createdAt: ago(createdMinutesAgo), claimedAt: null, stopping: false, ...extra });

test('queued runs of an indefinitely paused rule are cancelled and audited', async () => {
  const root = rootWith({});
  const { hub, calls } = stateHub({
    pauses: [{ name: '并行DAG收尾推进', reason: '归档', since: ago(240), until: null }],
    runs: [queued(7762, '并行DAG收尾推进', 200), queued(5222, '并行DAG收尾推进', 300), { id: 7000, rule: '并行DAG收尾推进', state: 'done' }],
  });
  const result = await sweepPausedQueuedRuns({ root, config: HUB_CONFIG, now: NOW, hub });
  // 暂停后补排的（7762）与暂停前就已排队的（5222）同样永远不会被领走
  assert.deepEqual(result.cancelled, [{ run: 7762, rule: '并行DAG收尾推进' }, { run: 5222, rule: '并行DAG收尾推进' }]);
  assert.deepEqual(calls.filter(c => c.method === 'POST').map(c => c.url), ['/v1/runs/7762/cancel', '/v1/runs/5222/cancel']);
  const lines = readCloseouts(root);
  assert.equal(lines.length, 2);
  assert.equal(lines[0].run, 7762);
  assert.equal(lines[0].rule, '并行DAG收尾推进');
  rmSync(root, { recursive: true, force: true });
});

test('queued runs that may still legitimately run are left alone', async () => {
  const root = rootWith({});
  const { hub, calls } = stateHub({
    pauses: [
      { name: '暂停到明天', since: ago(240), until: '2026-11-21T00:00:00Z' },
      { name: '刚暂停', since: ago(5), until: null }, // 留出手滑暂停后恢复的窗口
      { name: '已归档', since: ago(240), until: null },
      { name: '重新暂停', since: ago(240), until: null },
      { name: '重新暂停', since: ago(5), until: null },
    ],
    runs: [
      queued(1, '没暂停', 200),
      queued(2, '暂停到明天', 200),
      queued(3, '刚暂停', 200),
      queued(4, '已归档', 5),
      queued(5, '已归档', 200, { claimedAt: ago(1) }),
      queued(6, '已归档', 200, { stopping: true }),
      queued(7, '重新暂停', 200),
    ],
  });
  const result = await sweepPausedQueuedRuns({ root, config: HUB_CONFIG, now: NOW, hub });
  assert.deepEqual(result.cancelled, []);
  assert.equal(calls.some(c => c.method === 'POST'), false, '不取消任何一条');
  assert.equal(readCloseouts(root).length, 0);
  rmSync(root, { recursive: true, force: true });
});

test('hub failures surface as errors without throwing', async () => {
  const root = rootWith({});
  const down = await sweepPausedQueuedRuns({ root, config: HUB_CONFIG, now: NOW, hub: async () => { throw new Error('ECONNREFUSED'); } });
  assert.deepEqual(down.cancelled, []);
  assert.match(down.errors[0], /ECONNREFUSED/);
  const flaky = async (config, url) => {
    if (url === '/v1/state') return { pauses: [{ name: 'R', since: ago(240), until: null }], runs: [queued(9, 'R', 200)] };
    throw new Error('cancel 500');
  };
  const root2 = rootWith({});
  const failed = await sweepPausedQueuedRuns({ root: root2, config: HUB_CONFIG, now: NOW, hub: flaky });
  assert.deepEqual(failed.cancelled, []);
  assert.match(failed.errors[0], /9.*cancel 500/);
  rmSync(root, { recursive: true, force: true });
  rmSync(root2, { recursive: true, force: true });
});

test('sweepPausedQueuedRuns：新鲜磁盘快照存在时读快照，不直读 /v1/state', async () => {
  const root = rootWith({});
  mkdirSync(path.join(root, 'state'), { recursive: true });
  writeFileSync(path.join(root, 'state', 'hub-snapshot.json'), JSON.stringify({
    state: {
      pauses: [{ name: 'R', since: ago(240), until: null }],
      runs: [queued(9, 'R', 200)],
    },
    fetchedAt: Date.now(),
    generation: 1,
  }), { mode: 0o600 });
  const writes = [];
  const hub = async (_cfg, url, opts = {}) => {
    if (opts.method === 'POST') { writes.push(url); return { ok: true }; }
    throw new Error(`不应直读 ${url}`);
  };
  const result = await sweepPausedQueuedRuns({ root, config: { root, hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' }, now: NOW, hub });
  assert.deepEqual(result.cancelled, [{ run: 9, rule: 'R' }]);
  assert.deepEqual(writes, ['/v1/runs/9/cancel']);
  rmSync(root, { recursive: true, force: true });
});
