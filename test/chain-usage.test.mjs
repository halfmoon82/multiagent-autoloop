// 真·整条链累计（RED→GREEN）：链/项目累计必须来自 Hub runs 全量翻页累加，
// 不能复用 lines 的今日窗口。只统计已开始且完成的轮次，费用缺失如实标注，
// 幂等不重复计费，翻页预算截断必须有持久化断点续翻（不得静默封顶）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { readLedger, refreshUsage, ledgerPath } from '../src/chain-usage.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

// 测试要逐轮验证增量入账，跳过热路径 TTL；断言也绝不依赖固定日历日期。
process.env.CHAIN_USAGE_TTL_MS = '0';
const DAY = 24 * 60 * 60 * 1000;
const isoToday = () => new Date().toISOString();
const isoDaysAgo = days => new Date(Date.now() - days * DAY).toISOString();

// 假 Hub：?before=<id> 返回 id 更小的最近 PAGE 条，newest first，协议同 /v1/state。
// 另按上游语义把未终态轮次并入第一页（host/state.ts 的 active 合并）。
let PAGE = 3;
function makeHub() {
  const store = { runs: [] };
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://hub');
    const before = url.searchParams.get('before');
    const byId = new Map();
    if (before) {
      for (const run of store.runs) if (run.id < Number(before)) byId.set(run.id, run);
      const pool = [...byId.values()].sort((a, b) => b.id - a.id);
      const page = pool.slice(0, PAGE);
      json(res, { runs: page, hasMore: pool.length > PAGE, nextBefore: pool.length > PAGE ? page[PAGE - 1].id : null });
      return;
    }
    // 上游 host/state.ts：第一页 = 最新 PAGE 条，另外把 queued/claimed/unknown 全量并入。
    const pool = [...store.runs].sort((a, b) => b.id - a.id);
    const page = new Map(pool.slice(0, PAGE).map(run => [run.id, run]));
    for (const run of pool) if (!run.finishedAt) page.set(run.id, run);
    const merged = [...page.values()].sort((a, b) => b.id - a.id);
    json(res, { runs: merged, hasMore: pool.length > PAGE, nextBefore: pool.length > PAGE ? pool[PAGE - 1].id : null });
  };
  return { store, handler };
}

function writeRuntime(root, chains) {
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    agents: {}, sources: {},
    rules: [
      { name: 'V6串行推进', when: { cron: '*/15 * * * *' }, to: 'claude', cwd: '/p/v6app', prompt: 'x' },
      { name: 'V6开发', when: { cron: '*/15 * * * *' }, to: 'claude', cwd: '/p/v6app', prompt: 'x' },
      { name: 'Other推进', when: { cron: '*/15 * * * *' }, to: 'claude', cwd: '/p/other', prompt: 'x' },
      { name: 'MT开发', when: { cron: '*/15 * * * *' }, to: 'claude', cwd: '/p/mt', prompt: 'x' },
    ],
  }));
  for (const [file, project] of chains) {
    writeFileSync(path.join(root, file), JSON.stringify({
      project, lastNode: 'n1', lastEventAt: isoToday(), nodes: { n1: { status: 'done', title: '节点一' } },
    }));
  }
}

async function setup(chains = [['v6-serial.json', '/p/v6app'], ['mtexec-serial.json', '/p/mt']]) {
  // 每个用例显式复位热路径节流，避免用例之间通过环境变量互相污染。
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-'));
  writeRuntime(root, chains);
  const { store, handler } = makeHub();
  const hub = await fakeHub(handler);
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret-key', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json') });
  const url = await listen(server);
  const progress = async () => (await fetch(`${url}/api/serial-progress`)).json();
  const chainUsageOf = async () => (await progress()).chains.find(item => item.sourceFile === 'v6-serial.json')?.cumulativeUsage;
  return { root, store, hub, server, url, progress, chainUsageOf };
}

const finished = (id, rule, usage) => ({
  id, rule, agent: 'claude', state: 'done', attempts: 1,
  createdAt: isoDaysAgo(1), claimedAt: isoDaysAgo(1), finishedAt: isoDaysAgo(1),
  notBefore: null, summary: '', error: '', link: '', session: null, usage,
  stopping: false, manual: false, events: [],
});
const open = (id, rule) => ({ ...finished(id, rule, null), state: 'claimed', finishedAt: null, usage: null });
const beforeCalls = hub => hub.requests.filter(item => item.url.includes('before=')).length;
const readLedgerFile = root => JSON.parse(readFileSync(path.join(root, 'chain-usage.json'), 'utf8'));

test('v2 费用台账迁移为可重建状态，以便历史轮次补算官价且不沿用旧累计', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-v2-'));
  try {
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({ version: 2, seen: [9], complete: true, rules: { 'V6开发': { counted: [9], cost: 1, input: 10, output: 2, rounds: 1, missingCostRounds: 0 } } }));
    const ledger = readLedger(root);
    assert.equal(ledger.version, 4);
    assert.deepEqual(ledger.seen, []);
    assert.deepEqual(ledger.rules, {});
    assert.equal(ledger.complete, false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('轮次、今日、项目与串行台账使用相同快照；重新扫描替换状态不重计', async t => {
  const { root, store, hub, server, url, progress } = await setup();
  t.after(async () => { await close(server); await close(hub.server); });
  const dir = path.join(root, 'worker', 'runs', '1-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'subscription' }));
  store.runs = [{ ...withSubject(finished(1, 'V6开发', null), 'n1'), finishedAt: isoToday() }];
  const state = await (await fetch(url + '/api/state')).json();
  assert.deepEqual(state.runs[0].usage.billing, { subscription: 1 });
  assert.deepEqual(state.spending.today.billing, { subscription: 1 });
  const projects = await (await fetch(url + '/api/project-usage')).json();
  const project = projects.projects.find(p => p.key === 'v6app');
  for (const usage of [project.today, project.cumulative]) assert.deepEqual(usage.billing, { subscription: 1 });
  const chain = async () => (await progress()).chains.find(item => item.sourceFile === 'v6-serial.json');
  assert.equal((await chain()).cumulativeUsage.missingCostRounds, 0);
  writeFileSync(path.join(dir, 'billing-snapshot-invalid'), '');
  for (let i = 0; i < 2; i++) {
    const { cumulativeUsage, nodeRounds } = await chain();
    assert.deepEqual(cumulativeUsage.billing, { unknown: 1 });
    assert.deepEqual(nodeRounds.n1.usage.billing, { unknown: 1 });
    assert.equal(cumulativeUsage.rounds, 1);
    assert.equal(cumulativeUsage.missingCostRounds, 1);
  }
});

test('v3 迁移重新验证深页快照；被撤回的深页估算不能永远留在累计里', async t => {
  const { root, store, hub, server, chainUsageOf } = await setup();
  t.after(async () => { await close(server); await close(hub.server); });
  const name = 'V6开发';
  store.runs = [5, 4, 3, 2, 1].map(id => finished(id, name, { cost: 1 }));
  const dir = path.join(root, 'worker', 'runs', '1-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify({ type: 'result', billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100000, cached_input_tokens: 25000, cache_write_input_tokens: 0, output_tokens: 10000 } }] } }));
  writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({ version: 3, seen: [1, 2, 3, 4, 5], complete: true, nodesTracked: true,
    rules: { [name]: { counted: [4, 5], rounds: 5, costReported: true, cost: 5, officialCostByRun: { 1: 0.25 }, officialCost: 0.25, officialCostReported: true } } }));
  const first = await chainUsageOf();
  assert.deepEqual(first.billing, { unknown: 4, priced: 1 });
  assert.equal(first.officialCost, 0.2525);
  writeFileSync(path.join(dir, 'billing-snapshot-invalid'), '');
  const updated = await chainUsageOf();
  assert.deepEqual(updated.billing, { unknown: 5 });
  assert.equal(updated.officialCost, null);
  assert.equal(updated.rounds, 5);
  assert.equal(updated.cost, 5);
});

test('链累计翻遍 Hub 全部历史轮次，只算链规则已开始且完成的轮次', async () => {
  const { store, hub, server, chainUsageOf } = await setup();
  try {
    store.runs = [
      finished(6, 'V6串行推进', { input: 100, output: 50, cost: 1.5 }),
      finished(5, 'Other推进', { input: 999, output: 999, cost: 9 }),   // 别的项目：不计
      finished(4, 'V6开发', { input: 10, output: 0 }),                  // 费用未上报
      { ...finished(3, 'V6串行推进', null), usage: null },              // 无上报
      { ...finished(2, 'V6串行推进', null), claimedAt: null, usage: null }, // 从未开跑就取消：与中台 spending 口径一样不计轮次
      open(1, 'V6串行推进'),                                            // 未完成：不计
      finished(0, 'V6串行推进', { input: 1000, output: 500, cost: 3 }),  // 更早一页
    ];
    const usage = await chainUsageOf();
    assert.ok(usage, '链必须带服务端累计');
    assert.equal(usage.tokens, 1660);
    assert.equal(usage.cost, 4.5, '未完成与从未开跑轮次的费用不得入账');
    assert.equal(usage.rounds, 4, '只数已开始且完成的轮次');
    assert.equal(usage.missingCostRounds, 2, '费用未上报与 usage 为空都如实标注');
  } finally { await close(server); await close(hub.server); }
});

test('响应不回显密钥', async () => {
  const { store, hub, server, progress } = await setup();
  try {
    store.runs = [finished(1, 'V6串行推进', { input: 1, output: 1, cost: 1 })];
    const body = await progress();
    assert.equal(JSON.stringify(body).includes('server-secret-key'), false);
  } finally { await close(server); await close(hub.server); }
});

test('重复读取幂等：已计轮次不重复累计，热路径只翻前沿页', async () => {
  const { store, hub, server, chainUsageOf } = await setup();
  try {
    store.runs = [finished(2, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(1, 'V6开发', { input: 1, output: 1, cost: 1 })];
    assert.equal((await chainUsageOf()).cost, 2);
    const callsAfterFirst = hub.requests.length;
    assert.equal((await chainUsageOf()).cost, 2, '第二次读数不得重复计费');
    assert.ok(hub.requests.length - callsAfterFirst <= 2, '稳态只翻前几页');
    store.runs.push(finished(3, 'V6开发', { input: 2, output: 2, cost: 2.5 }));
    const third = await chainUsageOf();
    assert.equal(third.cost, 4.5, '新完成轮次增量入账');
    assert.equal(third.tokens, 8);
  } finally { await close(server); await close(hub.server); }
});

test('先未完成、后完成的轮次在完成后入账', async () => {
  const { store, hub, server, chainUsageOf } = await setup();
  try {
    store.runs = [open(1, 'V6串行推进')];
    assert.equal((await chainUsageOf()).rounds, 0);
    store.runs[0] = finished(1, 'V6串行推进', { input: 3, output: 3, cost: 1 });
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 1);
    assert.equal(usage.cost, 1);
  } finally { await close(server); await close(hub.server); }
});

test('链词干零命中回退到项目归属规则', async () => {
  const { store, hub, server, progress } = await setup();
  try {
    store.runs = [finished(2, 'MT开发', { input: 7, output: 7, cost: 4 }), finished(1, 'V6串行推进', { input: 1, output: 1, cost: 1 })];
    const body = await progress();
    const chain = body.chains.find(item => item.sourceFile === 'mtexec-serial.json');
    assert.equal(chain.cumulativeUsage.tokens, 14);
    assert.equal(chain.cumulativeUsage.cost, 4, 'mtexec 链只认领 MT 规则，不碰 V6 项目规则');
  } finally { await close(server); await close(hub.server); }
});

test('项目累计走全量翻页台账，今日只算当天完成轮次', async () => {
  const { store, hub, server, url } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    store.runs = [
      { ...finished(2, 'V6开发', { input: 5, output: 5, cost: 8 }), finishedAt: isoToday() },
      finished(1, 'V6串行推进', { input: 5, output: 5, cost: 8 }),   // 昨天
    ];
    const usage = await (await fetch(`${url}/api/project-usage`)).json();
    const v6 = usage.projects.find(item => item.key === 'v6app');
    assert.equal(v6.cumulative.cost, 16, '累计=全部历史轮次之和');
    assert.equal(v6.cumulative.tokens, 20);
    assert.equal(v6.today.cost, 8, '今日窗口只算当天完成的轮次');
  } finally { await close(server); await close(hub.server); }
});

test('翻页预算截断：断点持久化，下一轮续翻补全更早历史，未补全时如实标注', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    for (let id = 0; id < 10; id += 1) store.runs.push(finished(id, 'V6串行推进', { input: 1, output: 1, cost: 1 }));
    process.env.CHAIN_USAGE_MAX_PAGES = '2';
    const partial = await chainUsageOf();
    assert.equal(partial.rounds, 6, '预算截断只入账已翻到的 2 页');
    assert.equal(partial.backfillPending, true, '未翻到底必须透出补全中，不得冒充全量');
    assert.equal(readLedgerFile(root).backfillCursor > 0, true, '截断点必须落盘');
    assert.equal(readLedgerFile(root).complete, false);
    delete process.env.CHAIN_USAGE_MAX_PAGES;
    const done = await chainUsageOf();
    assert.equal(done.rounds, 10, '下一轮从断点续翻，更早历史补全');
    assert.equal(done.cost, 10);
    assert.equal(done.backfillPending, undefined);
    assert.equal(readLedgerFile(root).complete, true);
    assert.equal(readLedgerFile(root).backfillCursor, null);
  } finally { delete process.env.CHAIN_USAGE_MAX_PAGES; await close(server); await close(hub.server); }
});

test('陈旧 pending 转入不阻塞记账：不再全量深翻，完成后靠定向探针补计一分不丢', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    // 预置台账（旧形态：pending 是纯 id 数组 + 陈旧 updatedAt）：10/9/8 已计，run 7 三天前就看到还没完成。
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 4, complete: true, updatedAt: isoDaysAgo(3), nodesTracked: true,   // 本例只测陈旧 pending，历史迁移另有专项
      seen: [8, 9, 10],
      rules: {
        'V6串行推进': { counted: [10, 9, 8], pending: [7], input: 3, output: 3, cost: 3, costReported: true, officialCost: 0, officialCostReported: false, officialCostByRun: {}, rounds: 3, missingCostRounds: 0 },
      },
    }));
    store.runs = [
      finished(10, 'V6串行推进', { input: 1, output: 1, cost: 1 }),
      finished(9, 'V6串行推进', { input: 1, output: 1, cost: 1 }),
      finished(8, 'V6串行推进', { input: 1, output: 1, cost: 1 }),
      open(7, 'V6串行推进'),
    ];
    const first = await chainUsageOf();
    assert.equal(first.cost, 3, '已计轮次不得被重算');
    const ledger = readLedgerFile(root);
    assert.deepEqual(ledger.rules['V6串行推进'].unsettled, [7], '陈旧轮次转入不阻塞的记账册');
    assert.deepEqual(ledger.rules['V6串行推进'].pending, []);
    assert.ok(ledger.complete, '不阻塞前沿：台账不必保持未到底状态');
    const callsAfterFirst = beforeCalls(hub);
    assert.ok(callsAfterFirst <= 1, `陈旧轮次只允许定向核实，实测 ${callsAfterFirst} 次历史翻页`);
    // 它三天后才完成：此时 run 7 既不在首页最新 3 条里，也不再是 active 轮次。
    store.runs[3] = finished(7, 'V6串行推进', { input: 1, output: 1, cost: 7 });
    const after = await chainUsageOf();
    assert.equal(after.cost, 10, '长期未完成轮次完成后照样入账，一分不丢');
    assert.equal(after.rounds, 4);
    assert.deepEqual(readLedgerFile(root).rules['V6串行推进'].unsettled, []);
    assert.ok(beforeCalls(hub) - callsAfterFirst <= 2, '补计只花定向探针的少量请求');
  } finally { await close(server); await close(hub.server); }
});

test('unsettled 册满时溢出只计数不静默丢账', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    process.env.CHAIN_USAGE_UNSETTLED_MAX = '2';
    const staleIds = [70, 71, 72, 73, 74];
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 3, complete: true, updatedAt: isoDaysAgo(3), seen: [...staleIds, 80],
      rules: { 'V6串行推进': { counted: [80], pending: staleIds, input: 1, output: 1, cost: 1, costReported: true, officialCost: 0, officialCostReported: false, officialCostByRun: {}, rounds: 1, missingCostRounds: 0 } },
    }));
    store.runs = [finished(80, 'V6串行推进', { input: 1, output: 1, cost: 1 }), ...staleIds.map(id => open(id, 'V6串行推进'))];
    const usage = await chainUsageOf();
    const ledger = readLedgerFile(root);
    assert.equal(ledger.rules['V6串行推进'].unsettled.length, 2, '在册上限内保留');
    assert.equal(ledger.rules['V6串行推进'].unresolved, 3, '溢出的 3 个转成如实计数');
    assert.equal(usage.unresolvedRounds, 3);
    assert.equal(usage.cost, 1, '溢出轮次未完成前不计费，也不冒充已计');
  } finally { delete process.env.CHAIN_USAGE_UNSETTLED_MAX; await close(server); await close(hub.server); }
});

test('翻页中途失败：已扫页进度与断点落盘，退避期内零中台请求且按台账重建结果', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-'));
  writeRuntime(root, [['v6-serial.json', '/p/v6app']]);
  let failBefore = true;
  const hub = await fakeHub((req, res) => {
    if (req.url.includes('before=')) {
      if (failBefore) { json(res, { error: 'hub 抖动' }, 502); return; }
      return json(res, { runs: [finished(1, 'V6串行推进', { input: 1, output: 1, cost: 1 })], hasMore: false, nextBefore: null });
    }
    return json(res, {
      runs: [finished(3, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(2, 'V6串行推进', { input: 1, output: 1, cost: 1 })],
      hasMore: true, nextBefore: 2,
    });
  });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret-key', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json') });
  const url = await listen(server);
  const ofChain = async () => (await (await fetch(`${url}/api/serial-progress`)).json()).chains[0].cumulativeUsage;
  try {
    // 台账已到底（complete=true），本次只需回填断点之外的旧区：中途 502 → 断点在盘上。
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: false, backfillCursor: null, updatedAt: isoToday(), seen: [], rules: {},
    }));
    const firstResponse = await fetch(`${url}/api/serial-progress`);
    assert.equal(firstResponse.status, 200, '中台抖动不能把项目进度面板打成 502');
    const firstBody = await firstResponse.json();
    assert.ok(firstBody.chains.length > 0, '链进度照常返回');
    const ledger = readLedgerFile(root);
    assert.equal(ledger.rules['V6串行推进'].cost, 2, '翻页失败前已扫页的进度必须落盘');
    assert.equal(ledger.backfillCursor, 2, '续翻断点必须落盘');
    const calls = hub.requests.length;
    failBefore = false;
    const second = await ofChain();
    assert.equal(hub.requests.length, calls, '退避期内不再发起任何中台请求');
    assert.equal(second.cost, 2, '退避期按已落盘台账重建，不丢弃断点进度');
    assert.equal(second.backfillPending, true, '尚未补全到底时保持如实标注');
    const third = await ofChain();
    assert.equal(third.cost, second.cost, '故障后的读数走台账，不回到今日窗口冒充');
  } finally { await close(server); await close(hub.server); }
});

test('跨路由共享在途扫描：链累计不被 project-usage 的空链结果吃掉', async () => {
  const { store, hub, server, url, progress } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    store.runs = [finished(1, 'V6串行推进', { input: 2, output: 2, cost: 5 })];
    const [usageBody, serialBody] = await Promise.all([
      fetch(`${url}/api/project-usage`).then(r => r.json()),      // project-usage 先起翻（chains=[]）
      progress(),                                                  // serial-progress 共享同一次扫描
    ]);
    assert.equal(usageBody.projects.find(item => item.key === 'v6app').cumulative.cost, 5);
    assert.equal(serialBody.chains[0].cumulativeUsage.cost, 5, '链累计必须按本次链集合重建');
  } finally { await close(server); await close(hub.server); }
});

test('台账条目损坏时其 run id 一并出 seen，不做“已覆盖”假象', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: true, seen: [9, 8, 7],
      rules: { 'V6串行推进': { counted: '坏掉', pending: [], input: 1, output: 1, cost: 9, costReported: true, rounds: 1, missingCostRounds: 0 } },
    }));
    store.runs = [finished(9, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(8, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(7, 'V6串行推进', { input: 1, output: 1, cost: 1 })];
    const usage = await chainUsageOf();
    assert.equal(usage.cost, 3, '损坏条目丢弃后这些轮次必须重新入账，不能被 seen 假装已计');
    assert.equal(usage.rounds, 3);
  } finally { await close(server); await close(hub.server); }
});

test('双路由持续轮询不会把台账冻结在首扫那一刻（扫描调度与结果缓存分离）', async () => {
  const { store, hub, server, url } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    // 用真实热路径参数：TTL 200ms、前端两路由签名不同、按 app.mjs 的顺序持续轮询。
    // 生产比例：轮询间隔远小于 TTL（前端 2s / 默认 30s），才能暴露"本地重建续期扫描调度"
    // 造成的永久冻结。
    process.env.CHAIN_USAGE_TTL_MS = '250';
    store.runs = [finished(1, 'V6串行推进', { input: 1, output: 1, cost: 3 })];
    const poll = async () => {
      const [serial, usageBody] = await Promise.all([
        fetch(`${url}/api/serial-progress`).then(r => r.json()),
        fetch(`${url}/api/project-usage`).then(r => r.json()),
      ]);
      return { chain: serial.chains[0].cumulativeUsage?.cost, project: usageBody.projects.find(item => item.key === 'v6app')?.cumulative.cost };
    };
    assert.equal((await poll()).chain, 3);
    store.runs.push(finished(2, 'V6开发', { input: 1, output: 1, cost: 100 }));
    let seen = { chain: 3, project: 3 };
    for (let round = 0; round < 30; round += 1) {
      await new Promise(resolve => setTimeout(resolve, 40));   // 间隔 40ms < TTL 250ms
      const value = await poll();
      seen = value;
      if (value.chain === 103) break;
    }
    assert.equal(seen.chain, 103, '新增轮次必须进入链累计（台账不得冻结）');
    assert.equal(seen.project, 103, '项目累计同步推进');
  } finally { delete process.env.CHAIN_USAGE_TTL_MS; await close(server); await close(hub.server); }
});

test('已到底的稳态轮询不闪现“历史补全中”，也不反复深翻', async () => {
  const { store, hub, server, chainUsageOf } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    store.runs = [finished(3, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(2, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(1, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(0, 'V6串行推进', { input: 1, output: 1, cost: 1 })];
    const first = await chainUsageOf();
    assert.equal(first.backfillPending, undefined, '首轮翻到底就不该标注补全中');
    const before = hub.requests.length;
    const second = await chainUsageOf();
    assert.equal(second.backfillPending, undefined, '稳态不得闪现已补全标记');
    assert.equal(second.cost, 4);
    assert.ok(hub.requests.length - before <= 2, `稳态每轮只打前沿一两页，实测 ${hub.requests.length - before}`);
  } finally { await close(server); await close(hub.server); }
});

test('真机规模截断：每一轮都必须比上一轮覆盖更多历史，直至补全到底（活锁回归）', async () => {
  PAGE = 2;                                  // 12 轮 = 6 页，预算只有 3 页：前沿已覆盖区远大于预算
  const maxPagesEnv = '3';
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    for (let id = 11; id >= 0; id -= 1) store.runs.push(finished(id, 'V6串行推进', { input: 1, output: 1, cost: 1 }));
    process.env.CHAIN_USAGE_MAX_PAGES = maxPagesEnv;
    let previousRounds = -1;
    let complete = false;
    const ledgerOf = () => readLedgerFile(root);
    for (let round = 0; round < 6 && !complete; round += 1) {
      const usage = await chainUsageOf();
      assert.ok(usage.rounds > previousRounds || usage.backfillPending === undefined, `第 ${round + 1} 轮没有推进覆盖：${previousRounds} → ${usage.rounds}`);
      assert.ok(usage.rounds > previousRounds, `第 ${round + 1} 轮必须比上一轮多覆盖（实测 ${previousRounds} → ${usage.rounds}）`);
      previousRounds = usage.rounds;
      complete = ledgerOf().complete === true;
      if (!complete) assert.equal(usage.backfillPending, true, '未补全期间必须一直如实标注');
    }
    assert.equal(complete, true, '多轮之后必须补全到底');
    assert.equal(previousRounds, 12);
    const final = await chainUsageOf();
    assert.equal(final.backfillPending, undefined);
    assert.equal(final.cost, 12);
  } finally {
    delete process.env.CHAIN_USAGE_MAX_PAGES;
    PAGE = 3;
    await close(server); await close(hub.server);
  }
});

test('坏数据 + 文件里写着已到底：必须降级并重扫补回缺口，不得静默漏计（P2-2 回归）', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    PAGE = 20;   // 200 轮 = 10 页，一次预算内能全扫
    const all = [];
    for (let id = 199; id >= 0; id -= 1) all.push(finished(id, 'V6串行推进', { input: 1, output: 1, cost: 1 }));
    store.runs = all;
    // 台账声称已到底，但 counted 是坏数据（无法解析），seen 覆盖全部 200 个 id。
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: true, updatedAt: isoToday(),
      seen: all.map(run => run.id),
      rules: { 'V6串行推进': { counted: '坏数据', pending: [], input: 0, output: 0, cost: 0, costReported: false, rounds: 0, missingCostRounds: 0 } },
    }));
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 200, '坏 entry 触发回填后必须把 200 轮全部补回');
    assert.equal(usage.cost, 200);
    assert.equal(usage.backfillPending, undefined, '补回到底后不再标注补全中');
    assert.equal(readLedgerFile(root).complete, true);
  } finally { PAGE = 3; await close(server); await close(hub.server); }
});

test('稳态零写入：本轮没有新入账就不重抄台账（写放大回归）', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    store.runs = [finished(2, 'V6串行推进', { input: 1, output: 1, cost: 1 }), finished(1, 'V6串行推进', { input: 1, output: 1, cost: 1 })];
    assert.equal((await chainUsageOf()).cost, 2);
    const mtimeBefore = statSync(path.join(root, 'chain-usage.json')).mtimeMs;
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal((await chainUsageOf()).cost, 2, '读数仍然正确');
    const mtimeAfter = statSync(path.join(root, 'chain-usage.json')).mtimeMs;
    assert.equal(mtimeAfter, mtimeBefore, '无变化的稳态扫描不得重写台账文件');
    store.runs.push(finished(3, 'V6开发', { input: 1, output: 1, cost: 5 }));
    assert.equal((await chainUsageOf()).cost, 7, '有新入账时必须落盘');
    assert.ok(statSync(path.join(root, 'chain-usage.json')).mtimeMs > mtimeAfter);
  } finally { await close(server); await close(hub.server); }
});

test('如实标注在任何用量分支都要带上，包括既无费用又无 Token 的分支（P3-1 回归）', async () => {
  const { projectUsageText } = await import('../public/status-sections.mjs');
  const bare = { cost: null, input: 0, output: 0, tokens: 0, reported: false, missingCostRounds: 3, unresolvedRounds: 1, backfillPending: true };
  const text = projectUsageText('项目累计', bare);
  assert.match(text, /暂无用量/);
  assert.match(text, /历史补全中/, '未上报分支也要交代补全状态');
  assert.match(text, /3 轮未上报费用/);
  assert.match(text, /1 轮长期未完成未计入/);
  const reported = { cost: 1.5, input: 10, output: 5, tokens: 15, reported: true, missingCostRounds: 2, unresolvedRounds: 0, backfillPending: false };
  assert.match(projectUsageText('项目累计', reported), /2 轮未上报费用/);
  assert.equal(projectUsageText('项目今日', { cost: 0.5, input: 1, output: 1, tokens: 2, reported: true, missingCostRounds: 0, unresolvedRounds: 0 }), '项目今日 · 费用 $0.50 · Token 2（入 1 / 出 1）', '没有备注时不得拖尾巴');
});

test('从未开跑的取消轮次清账必须落盘，不得每轮重复 settle 后被挤进在册名额（reviewer P3 回归）', async () => {
  const { store, hub, server, chainUsageOf, root } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    // 台账在册一个最近看到的未完成轮次 id 4；中台随后把它判为"从未开跑就取消"。
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: true, backfillCursor: null, updatedAt: isoToday(),
      seen: [4, 5],
      rules: {
        'V6串行推进': { counted: [5], pending: [{ id: 4, since: isoToday() }], input: 1, output: 1, cost: 1, costReported: true, rounds: 1, missingCostRounds: 0 },
      },
    }));
    store.runs = [
      finished(5, 'V6串行推进', { input: 1, output: 1, cost: 1 }),
      { ...finished(4, 'V6串行推进', null), claimedAt: null, usage: null },
    ];
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 1, '从未开跑的轮次不计入轮数');
    const ledger = readLedgerFile(root);
    assert.deepEqual(ledger.rules['V6串行推进'].pending, [], '清账必须落盘，不能每轮重复 settle');
    assert.deepEqual(ledger.rules['V6串行推进'].unsettled, [], '也不得被 sweep 挤进在册名额');
  } finally { await close(server); await close(hub.server); }
});

const withSubject = (run, subject) => ({ ...run, events: [{ source: 'local', type: 'v6.dev', subject, summary: '' }] });

test('节点最近一轮：只认触发事件 subject=节点 id 的轮次，取最大轮次号；正在跑的轮次跑完后刷新自报用量', async () => {
  const { store, server, hub, progress } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    store.runs = [
      finished(5, 'V6串行推进', { input: 1, output: 1, cost: 1 }),                     // 巡检：无节点编号
      withSubject(finished(4, 'Other推进', { input: 9, output: 9, cost: 9 }), 'n1'),  // 别的项目规则：不算
      withSubject({ ...finished(3, 'V6开发', { input: 5, output: 7, cost: 0.02 }), agent: 'workbuddy' }, 'n1'),
      withSubject(finished(2, 'V6开发', { input: 1, output: 1, cost: 1 }), 'n1'),
    ];
    const ofNode = async () => (await progress()).chains.find(item => item.sourceFile === 'v6-serial.json').nodeRounds;
    assert.deepEqual(await ofNode(), { n1: { id: 3, agent: 'workbuddy', state: 'done', usage: { input: 5, output: 7, cost: 0.02, billing: { unknown: 1 } } } });
    store.runs.unshift(withSubject(open(6, 'V6开发'), 'n1'));
    assert.deepEqual((await ofNode()).n1, { id: 6, agent: 'claude', state: 'claimed', usage: null }, '新派发的轮次立即成为该节点最近一轮');
    store.runs[0] = withSubject(finished(6, 'V6开发', { input: 2, output: 3, cost: 0.5 }), 'n1');
    assert.deepEqual((await ofNode()).n1, { id: 6, agent: 'claude', state: 'done', usage: { input: 2, output: 3, cost: 0.5, billing: { unknown: 1 } } }, '跑完后补上自报用量');
    assert.equal((await progress()).chains[0].cumulativeUsage.cost, 2.52, '节点记录不影响费用累计（5+3+2+6 四轮，Other 规则不计）');
    assert.ok(hub.requests.length > 0);
  } finally { await close(server); await close(hub.server); }
});

test('老台账（建账时未记节点）只补翻一次历史补齐节点记录，费用不重复入账，之后回到稳态', async () => {
  const { store, hub, server, root, progress } = await setup([['v6-serial.json', '/p/v6app']]);
  try {
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: true, backfillCursor: null, updatedAt: isoToday(), seen: [1, 2, 3],
      rules: { 'V6开发': { counted: [3, 2, 1], pending: [], input: 3, output: 3, cost: 3, costReported: true, rounds: 3, missingCostRounds: 0 } },
    }));
    store.runs = [
      finished(3, 'V6开发', { input: 1, output: 1, cost: 1 }),
      finished(2, 'V6开发', { input: 1, output: 1, cost: 1 }),
      withSubject(finished(1, 'V6开发', { input: 1, output: 1, cost: 1 }), 'n1'),
    ];
    const first = (await progress()).chains[0];
    assert.equal(first.nodeRounds.n1.id, 1, '深处的历史轮次被补记');
    assert.equal(first.cumulativeUsage.cost, 3, '补翻不重复计费');
    assert.equal(readLedgerFile(root).nodesTracked, true, '补翻到底后转为持续记录');
    const before = hub.requests.length;
    await progress();
    assert.ok(hub.requests.length - before <= 2, `补翻完成后回到稳态，实测 ${hub.requests.length - before} 页`);
  } finally { await close(server); await close(hub.server); }
});

// 不跑模型的通道（command 等）本来就没有费用可报：不得计入「N 轮未上报费用」。
// 只有跑模型（acp 等）却没读到费用的轮次才算缺费用。
function writeAgents(root) {
  const file = path.join(root, 'rules.json');
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.agents = { claude: { use: 'acp' }, patrol: { use: 'command' }, notify: { use: 'feishu' } };
  writeFileSync(file, JSON.stringify(raw));
}

test('不需要模型的通道轮次不计未上报费用，跑模型读不到费用的照旧计', async () => {
  const { root, store, hub, server, chainUsageOf } = await setup();
  try {
    writeAgents(root);
    store.runs = [
      { ...finished(4, 'V6串行推进', null), agent: 'patrol' },   // command：不需要模型
      { ...finished(3, 'V6串行推进', null), agent: 'notify' },   // feishu：不需要模型
      { ...finished(2, 'V6串行推进', null), agent: 'claude' },   // acp：跑模型却没读到
      finished(1, 'V6串行推进', { input: 10, output: 5, cost: 1 }),
    ];
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 4, '不需要模型的轮次照样数轮次');
    assert.equal(usage.missingCostRounds, 1, '只有 acp 那一轮算缺费用');
  } finally { await close(server); await close(hub.server); }
});

test('旧台账里已把不需要模型的轮次记成缺费用时，自动重算而不是永久背着旧数', async () => {
  const { root, store, hub, server, chainUsageOf } = await setup();
  try {
    writeAgents(root);
    writeFileSync(path.join(root, 'chain-usage.json'), JSON.stringify({
      version: 2, complete: true, updatedAt: isoToday(), seen: [2, 1], nodesTracked: true,
      rules: { 'V6串行推进': { counted: [2, 1], pending: [], unsettled: [], unresolved: 0, input: 0, output: 0, cost: 0, costReported: false, rounds: 2, missingCostRounds: 2 } },
    }));
    store.runs = [
      { ...finished(2, 'V6串行推进', null), agent: 'patrol' },
      { ...finished(1, 'V6串行推进', null), agent: 'patrol' },
    ];
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 2);
    assert.equal(usage.missingCostRounds, 0, '旧台账的 2 轮缺费用应被重算掉');
  } finally { await close(server); await close(hub.server); }
});

test('规则改名后旧台账归属不丢：仍计入原项目而不是「未识别」（#88）', async () => {
  const { root, store, hub, server, url, chainUsageOf } = await setup();
  try {
    store.runs = [finished(2, 'V6串行推进', { input: 100, output: 20, cost: 2 })];
    await chainUsageOf(); // 触发扫描，台账记下 V6串行推进 → /p/v6app
    const ledger = readLedgerFile(root);
    assert.equal(ledger.projects['V6串行推进'], '/p/v6app');

    // 规则改名：现役规则不再有旧名字，只剩台账里的历史映射
    const current = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
    current.rules = current.rules.map(rule => rule.name === 'V6串行推进' ? { ...rule, name: 'V6推进（改名）' } : rule);
    writeFileSync(path.join(root, 'rules.json'), JSON.stringify(current));

    const usage = await (await fetch(`${url}/api/project-usage`)).json();
    const byProject = Object.fromEntries(usage.projects.map(item => [item.key, item]));
    const v6 = Object.values(byProject).find(item => String(item.project || '').endsWith('v6app'));
    assert.ok(v6, '旧规则累计必须仍归 v6app 项目');
    assert.ok(v6.cumulative.tokens >= 120, `旧规则累计不得丢：${JSON.stringify(v6.cumulative)}`);
    assert.ok(!Object.values(byProject).some(item => item.project === '未识别' && item.cumulative.tokens > 0), '不得落「未识别」');
  } finally { await close(server); await close(hub.server); }
});

test('台账体积有界：计费 id 与 seen 按上限保留最近一段（#88）', async () => {
  process.env.CHAIN_USAGE_COUNTED_MAX = '2';
  process.env.CHAIN_USAGE_SEEN_MAX = '3';
  const { root, store, hub, server, chainUsageOf } = await setup();
  try {
    store.runs = [finished(5, 'V6串行推进', { input: 1, output: 0 }), finished(4, 'V6串行推进', { input: 1, output: 0 }),
      finished(3, 'V6串行推进', { input: 1, output: 0 }), finished(2, 'V6串行推进', { input: 1, output: 0 })];
    const usage = await chainUsageOf();
    assert.equal(usage.rounds, 4, '轮次仍完整计数');
    const ledger = readLedgerFile(root);
    assert.ok(ledger.rules['V6串行推进'].counted.length <= 2, `counted 必须封顶：${ledger.rules['V6串行推进'].counted.length}`);
    assert.ok(ledger.seen.length <= 3, `seen 必须封顶：${ledger.seen.length}`);
  } finally {
    delete process.env.CHAIN_USAGE_COUNTED_MAX;
    delete process.env.CHAIN_USAGE_SEEN_MAX;
    await close(server); await close(hub.server);
  }
});

test('多路由按输入缓存用量投影：交替刷新零台账重读，同文件不同节点集合不互相污染', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-proj-cache-'));
  const file = ledgerPath(root);
  const { store, handler } = makeHub();
  const hub = await fakeHub(handler);
  t.after(async () => {
    try { chmodSync(file, 0o600); } catch {}
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  writeRuntime(root, [['v6-serial.json', '/p/v6app'], ['mtexec-serial.json', '/p/mt']]);
  writeAgents(root);
  const rules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8')).rules;
  const config = { hubUrl: hub.url, ownerKey: 'server-secret-key', root, rulesFile: path.join(root, 'rules.json') };
  store.runs = [
    withSubject(finished(3, 'V6开发', { input: 100, output: 50, cost: 2.5 }), 'n1'),
    { ...finished(2, 'V6串行推进', null), agent: 'claude' },
    finished(1, 'MT开发', { input: 20, output: 10, cost: 1.5 }),
  ];

  const serialChains = [
    { sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n1'], nodes: [{ id: 'n1' }] },
    { sourceFile: 'mtexec-serial.json', project: '/p/mt', order: ['n1'], nodes: [{ id: 'n1' }] },
  ];
  const archivePseudoChains = [
    { sourceFile: 'v6-serial.json', project: '/p/v6app' },
  ];
  const noModelAgents = new Set(['patrol', 'notify']);

  // 首次扫描建立台账并缓存 serial 投影
  const serial1 = await refreshUsage({ config, rules, chains: serialChains, noModelAgents, ttlMs: 30000 });
  const callsAfterScan = hub.requests.length;
  assert.equal(serial1.byChain.get('v6-serial.json').cost, 2.5);
  assert.equal(serial1.nodesByChain.get('v6-serial.json').n1.id, 3);
  assert.equal(serial1.byChain.get('v6-serial.json').missingCostRounds, 1);

  // 锁住台账读权限：TTL 内多路由交替刷新与新增路由投影均不得重读 chain-usage.json
  if (process.getuid?.() !== 0) chmodSync(file, 0o000);

  const project1 = await refreshUsage({ config, rules, chains: [], noModelAgents, ttlMs: 30000 });
  const archive1 = await refreshUsage({ config, rules, chains: archivePseudoChains, noModelAgents, ttlMs: 30000 });
  assert.equal(project1.byRule.get('V6开发').cost, 2.5);
  assert.equal(archive1.byChain.get('v6-serial.json').cost, 2.5);
  assert.deepEqual(archive1.nodesByChain.get('v6-serial.json'), {}, '归档伪链不带节点定义时不应误带节点轮次');

  // 交替刷新三类路由：必须直接复用各输入对应的缓存投影（零重读、零重建）
  const serial2 = await refreshUsage({ config, rules, chains: serialChains, noModelAgents, ttlMs: 30000 });
  const project2 = await refreshUsage({ config, rules, chains: [], noModelAgents, ttlMs: 30000 });
  const archive2 = await refreshUsage({ config, rules, chains: archivePseudoChains, noModelAgents, ttlMs: 30000 });
  assert.strictEqual(serial2, serial1, '交替刷新后 serial 投影必须命中自身缓存');
  assert.strictEqual(project2, project1, '交替刷新后 project 投影必须命中自身缓存');
  assert.strictEqual(archive2, archive1, '交替刷新后 archive 投影必须命中自身缓存');
  assert.equal(serial2.nodesByChain.get('v6-serial.json').n1.id, 3, 'archive 投影不得覆盖 serial 的 nodesByChain');
  assert.equal(hub.requests.length, callsAfterScan, 'TTL 内零中台请求');

  // 输入变化（noModelAgents / chain.nodes）立即产出独立投影，不复用旧缓存
  const noModelUpdated = await refreshUsage({ config, rules, chains: serialChains, noModelAgents: new Set(['patrol', 'notify', 'claude']), ttlMs: 30000 });
  assert.notStrictEqual(noModelUpdated, serial1);
  assert.equal(noModelUpdated.byChain.get('v6-serial.json').missingCostRounds, 0, 'noModelAgents 变化后缺费用统计立即生效');
  const serialExpanded = [
    { sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n1', 'n2'], nodes: [{ id: 'n1' }, { id: 'n2' }] },
  ];
  const expanded = await refreshUsage({ config, rules, chains: serialExpanded, noModelAgents, ttlMs: 30000 });
  assert.notStrictEqual(expanded, serial1);
});

test('扫描与退避生命周期：新扫描与退避进入/退出均使旧投影失效并保持去重回填与计费语义', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-proj-invalidate-'));
  const file = ledgerPath(root);
  let failBefore = false;
  let extraRun = false;
  const hub = await fakeHub((req, res) => {
    if (req.url.includes('before=')) {
      if (failBefore) return json(res, { error: 'hub 502' }, 502);
      return json(res, {
        runs: [finished(1, 'V6串行推进', { input: 10, output: 10, cost: 4 })],
        hasMore: false,
        nextBefore: null,
      });
    }
    const runs = [
      ...(extraRun ? [finished(3, 'V6开发', { input: 5, output: 5, cost: 6 })] : []),
      finished(2, 'V6串行推进', { input: 10, output: 10, cost: 2 }),
    ];
    return json(res, { runs, hasMore: true, nextBefore: 2 });
  });
  t.after(async () => {
    try { chmodSync(file, 0o600); } catch {}
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  writeRuntime(root, [['v6-serial.json', '/p/v6app']]);
  const rules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8')).rules;
  const config = { hubUrl: hub.url, ownerKey: 'server-secret-key', root, rulesFile: path.join(root, 'rules.json') };
  const serialChains = [{ sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n1'], nodes: [{ id: 'n1' }] }];

  // 1) 首扫中途 502 进入退避：首扫已落盘页生效，退避期内多路由交替刷新复用退避期投影且零中台请求
  failBefore = true;
  const backoffSerial1 = await refreshUsage({ config, rules, chains: serialChains, ttlMs: 250, backoffMs: 500 });
  assert.equal(backoffSerial1.byChain.get('v6-serial.json').cost, 2);
  assert.equal(backoffSerial1.byChain.get('v6-serial.json').backfillPending, true);
  const callsAtBackoff = hub.requests.length;

  if (process.getuid?.() !== 0) chmodSync(file, 0o000);
  const backoffProj1 = await refreshUsage({ config, rules, chains: [], ttlMs: 250, backoffMs: 500 });
  const backoffSerial2 = await refreshUsage({ config, rules, chains: serialChains, ttlMs: 250, backoffMs: 500 });
  const backoffProj2 = await refreshUsage({ config, rules, chains: [], ttlMs: 250, backoffMs: 500 });
  assert.strictEqual(backoffSerial2, backoffSerial1, '退避期内交替刷新应命中缓存');
  assert.strictEqual(backoffProj2, backoffProj1, '退避期内 project 路由应命中缓存');
  assert.equal(backoffProj1.byRule.get('V6串行推进').backfillPending, true);
  assert.equal(hub.requests.length, callsAtBackoff, '退避期内零中台请求');

  // 2) 退避到期后恢复权限并续翻到底：旧退避投影必须全部失效，不重复计费
  if (process.getuid?.() !== 0) chmodSync(file, 0o600);
  failBefore = false;
  await new Promise(resolve => setTimeout(resolve, 550));
  const afterBackoffSerial = await refreshUsage({ config, rules, chains: serialChains, ttlMs: 250, backoffMs: 500 });
  assert.notStrictEqual(afterBackoffSerial, backoffSerial1, '退避后新扫描必须使旧投影失效');
  assert.equal(afterBackoffSerial.byChain.get('v6-serial.json').cost, 6, '回填补齐旧页且不重复计费');
  assert.equal(afterBackoffSerial.byChain.get('v6-serial.json').backfillPending, undefined);
  const afterBackoffProj = await refreshUsage({ config, rules, chains: [], ttlMs: 250, backoffMs: 500 });
  assert.notStrictEqual(afterBackoffProj, backoffProj1, '非发起方路由在扫描后也必须失效重建');
  assert.equal(afterBackoffProj.byRule.get('V6串行推进').cost, 6);
  assert.equal(afterBackoffProj.byRule.get('V6串行推进').backfillPending, undefined);

  // 3) TTL 到期后新轮次入账：新扫描再次使所有路由投影失效
  extraRun = true;
  await new Promise(resolve => setTimeout(resolve, 300));
  const freshProj = await refreshUsage({ config, rules, chains: [], ttlMs: 250, backoffMs: 500 });
  const freshSerial = await refreshUsage({ config, rules, chains: serialChains, ttlMs: 250, backoffMs: 500 });
  assert.notStrictEqual(freshProj, afterBackoffProj);
  assert.notStrictEqual(freshSerial, afterBackoffSerial);
  assert.equal(freshSerial.byChain.get('v6-serial.json').cost, 12);
  assert.equal(freshSerial.byChain.get('v6-serial.json').rounds, 3);
});

test('HTTP 三路由（serial-progress / project-usage / archive）交替刷新基准：零台账重读且耗时有界', async t => {
  const { root, store, hub, server, url } = await setup([['v6-serial.json', '/p/v6app']]);
  const file = ledgerPath(root);
  t.after(async () => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    try { chmodSync(file, 0o600); } catch {}
    await close(server);
    await close(hub.server);
  });
  process.env.CHAIN_USAGE_TTL_MS = '30000';
  // 写一条已归档串行链让 /api/archive 也走 refreshUsage
  writeFileSync(path.join(root, 'mt-serial.json.done-20261201'), JSON.stringify({
    project: '/p/mt', lastNode: 'n1', lastEventAt: isoDaysAgo(2), nodes: { n1: { status: 'done', title: '归档节点' } },
  }));
  PAGE = 50;
  t.after(() => { PAGE = 3; });
  for (let id = 1; id <= 120; id += 1) {
    const rule = id % 3 === 0 ? 'MT开发' : (id % 2 === 0 ? 'V6开发' : 'V6串行推进');
    store.runs.push(withSubject(finished(id, rule, { input: 100, output: 50, cost: 0.5 }), 'n1'));
  }

  // 首轮触发扫描并生成台账
  const firstSerial = await (await fetch(`${url}/api/serial-progress`)).json();
  assert.equal(firstSerial.chains[0].cumulativeUsage.rounds, 80);
  assert.equal(firstSerial.chains[0].cumulativeUsage.cost, 40);
  // 锁住台账读权限：三路由连续交替刷新 20 轮（含首次 project-usage 与 archive）均不得触发台账重读
  if (process.getuid?.() !== 0) chmodSync(file, 0o000);
  const t0 = performance.now();
  let beforeAfterFirstCycle = 0;
  for (let i = 0; i < 20; i += 1) {
    const [serial, project, archive] = await Promise.all([
      fetch(`${url}/api/serial-progress`).then(r => r.json()),
      fetch(`${url}/api/project-usage`).then(r => r.json()),
      fetch(`${url}/api/archive`).then(r => r.json()),
    ]);
    assert.equal(serial.chains[0].cumulativeUsage.cost, 40);
    assert.equal(serial.chains[0].nodeRounds.n1.id, 119);
    assert.equal(project.projects.find(item => item.key === 'v6app').cumulative.cost, 40);
    assert.equal(archive.archived.find(item => item.kind === 'serial' && item.source === 'mt').usage.cost, 20);
    if (i === 0) beforeAfterFirstCycle = beforeCalls(hub);
  }
  const elapsedMs = performance.now() - t0;
  assert.equal(beforeCalls(hub), beforeAfterFirstCycle, '后续 19 轮交替刷新零额外历史翻页');
  assert.ok(elapsedMs < 2000, `三路由交替刷新 20 轮耗时过长（实测 ${elapsedMs.toFixed(1)}ms）`);
});

test('台账外部变更立即使缓存投影失效，且多签名投影缓存有界淘汰与规则无模型通道变更即时生效', async t => {
  const { root, store, hub, server, url } = await setup([['v6-serial.json', '/p/v6app']]);
  t.after(async () => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    await close(server);
    await close(hub.server);
  });
  process.env.CHAIN_USAGE_TTL_MS = '30000';
  writeAgents(root);
  store.runs = [{ ...finished(1, 'V6串行推进', null), agent: 'claude' }];

  // 1) 首扫后命中缓存；修改 rules.json 把 claude 改为无模型通道 command，TTL 内应即时重新投影
  const before = (await (await fetch(`${url}/api/serial-progress`)).json()).chains[0].cumulativeUsage;
  assert.equal(before.missingCostRounds, 1);
  const rulesRaw = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
  rulesRaw.agents.claude = { use: 'command' };
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(rulesRaw));
  const afterAgentChange = (await (await fetch(`${url}/api/serial-progress`)).json()).chains[0].cumulativeUsage;
  assert.equal(afterAgentChange.missingCostRounds, 0, 'rules.json 无模型通道变更后投影应立即更新');

  // 2) TTL 内外部直接改写 chain-usage.json：stamp 变化必须使旧投影失效并读取新台账
  const ledger = readLedgerFile(root);
  ledger.rules['V6串行推进'].cost = 99;
  ledger.rules['V6串行推进'].costReported = true;
  writeFileSync(ledgerPath(root), JSON.stringify(ledger));
  const afterDiskChange = (await (await fetch(`${url}/api/serial-progress`)).json()).chains[0].cumulativeUsage;
  assert.equal(afterDiskChange.cost, 99, '外部台账文件变更后必须按新台账重建投影');

  // 3) 超过 16 组不同输入签名时有界淘汰（最早的签名被挤出重建，最新的仍命中缓存）
  const rules = rulesRaw.rules;
  const cfg = { hubUrl: hub.url, ownerKey: 'server-secret-key', root, rulesFile: path.join(root, 'rules.json') };
  const first = await refreshUsage({ config: cfg, rules, chains: [{ sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n0'] }], ttlMs: 30000 });
  let latest;
  for (let i = 1; i <= 18; i += 1) {
    latest = await refreshUsage({ config: cfg, rules, chains: [{ sourceFile: 'v6-serial.json', project: '/p/v6app', order: [`n${i}`] }], ttlMs: 30000 });
  }
  const latestAgain = await refreshUsage({ config: cfg, rules, chains: [{ sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n18'] }], ttlMs: 30000 });
  assert.strictEqual(latestAgain, latest, '最近使用的输入签名应留在缓存中');
  const firstAgain = await refreshUsage({ config: cfg, rules, chains: [{ sourceFile: 'v6-serial.json', project: '/p/v6app', order: ['n0'] }], ttlMs: 30000 });
  assert.notStrictEqual(firstAgain, first, '超出缓存上限后最旧签名应被淘汰');
  assert.equal(firstAgain.byChain.get('v6-serial.json').cost, 99, '淘汰后重建结果仍准确');
});

test('R6 · #862：chain-usage 单轮部分 attempt 缺证据时累计已证官价估算并计入 missingCostRounds，配置模型回退同样入账', async t => {
  const { root, store, hub, server, chainUsageOf } = await setup([['v6-serial.json', '/p/v6app']]);
  t.after(async () => { await close(server); await close(hub.server); });

  const rulesRaw = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
  rulesRaw.agents = {
    claude: { use: 'claude', model: 'claude-opus-5-5' },
    'agy-std': { use: 'hub-acp', command: ['/usr/local/bin/agy', 'acp', '--model', 'gemini-4-neon'], model: 'gemini-4-neon' },
    patrol: { use: 'command', command: ['node', 'scan.mjs'] },
  };
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify(rulesRaw));

  // Run 10: 2 attempts，attempt 1 有完整官价证据 ($0.2525)，attempt 2 缺失 → 部分估算入账且该轮仍计 missingCostRounds=1
  const dir10 = path.join(root, 'worker', 'runs', '10-1');
  mkdirSync(dir10, { recursive: true });
  writeFileSync(path.join(dir10, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir10, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-10-1',
    billingUsage: {
      version: 1,
      provider: 'openai',
      rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }],
    },
  }));

  // Run 11: Antigravity 无实采模型但有 Token，按 rules.json 配置模型 gemini-4-neon 完整估算 ($0.37875) → missingCostRounds 不增
  const dir11 = path.join(root, 'worker', 'runs', '11-1');
  mkdirSync(dir11, { recursive: true });
  writeFileSync(path.join(dir11, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
  writeFileSync(path.join(dir11, 'stdout-1.log'), JSON.stringify({
    type: 'result',
    session: 'req-11-1',
    finished: true,
    billingUsage: { version: 1, provider: 'acp', sessionId: 's-11', rows: [], hubUsage: { input: 100_000, cached: 25_000, output: 10_000 } },
  }));

  store.runs = [
    { ...finished(12, 'V6串行推进', null), agent: 'patrol' }, // 无模型轮不计 missingCostRounds
    { ...finished(11, 'V6开发', null), agent: 'agy-std', attempts: 1 },
    { ...finished(10, 'V6开发', null), agent: 'claude', attempts: 2 },
  ];

  const usage = await chainUsageOf();
  assert.equal(usage.rounds, 3);
  assert.ok(Math.abs(usage.officialCost - (0.2525 + 0.37875)) < 1e-9, `应累计部分估算与配置模型回退估算：${JSON.stringify(usage)}`);
  assert.equal(usage.missingCostRounds, 1, '仅部分 attempt 缺证据的 run 10 计 1 轮未完整上报，无模型轮与完整估算轮不计');
});

test('翻页受墙钟预算约束：中台慢时只翻几页就收手，断点落盘，下一轮再续', async () => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'chain-usage-budget-'));
  writeRuntime(root, [['v6-serial.json', '/p/v6app']]);
  const store = { runs: [] };
  for (let id = 1; id <= 30; id += 1) store.runs.push(finished(id, 'V6串行推进', { input: 1, output: 1, cost: 1 }));
  let beforeCalls = 0;
  const hub = await fakeHub((req, res) => {
    const url = new URL(req.url, 'http://hub');
    const before = url.searchParams.get('before');
    if (before) beforeCalls += 1;
    const pool = (before ? store.runs.filter(run => run.id < Number(before)) : store.runs).sort((a, b) => b.id - a.id);
    const page = pool.slice(0, 3);
    setTimeout(() => json(res, { runs: page, hasMore: pool.length > 3, nextBefore: pool.length > 3 ? page[2].id : null }), 40);
  });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret-key', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json') });
  const url = await listen(server);
  process.env.CHAIN_USAGE_MAX_PAGES = '100';
  process.env.CHAIN_USAGE_TIME_BUDGET_MS = '150';
  try {
    const started = Date.now();
    const body = await (await fetch(`${url}/api/serial-progress`)).json();
    const elapsed = Date.now() - started;
    const chain = body.chains.find(item => item.sourceFile === 'v6-serial.json');
    assert.ok(elapsed < 1500, `一次刷新不应拖到数秒：${elapsed}ms`);
    assert.ok(beforeCalls <= 6, `预算内只翻少数几页，实际 ${beforeCalls} 页`);
    assert.equal(chain?.cumulativeUsage?.backfillPending, true, '没翻到底要如实标补全中');
    const partial = readLedgerFile(root);
    assert.equal(partial.complete, false);
    assert.ok(partial.backfillCursor > 0, '断点必须落盘');
  } finally {
    delete process.env.CHAIN_USAGE_MAX_PAGES;
    delete process.env.CHAIN_USAGE_TIME_BUDGET_MS;
    await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true });
  }
});
