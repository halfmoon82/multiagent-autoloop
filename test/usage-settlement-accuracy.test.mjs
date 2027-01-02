import test from 'node:test';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { aggregateProjectUsage } from '../src/project-usage.mjs';
import { resolveChainRules } from '../src/chain-usage.mjs';
import { attachArchiveUsage, sumRunUsage } from '../src/archive-usage.mjs';
import { settlementDayKey, settleTodayHubRuns } from '../src/usage-settlement.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createMobileClient, createTokenStore } from '../mobile/app/www/shell.mjs';
import { filterSnapshotByProject } from '../mobile/app/www/pages/core.mjs';
import { createUsageProjector } from '../src/usage-projection-worker.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { formatState } from '../public/format.mjs';
import { projectUsageText } from '../public/status-sections.mjs';
import { buildDagNodes, dagRunSummary, formatUsage, sumUsage } from '../public/dag-model.mjs';
import { archiveUsageText } from '../public/archive-view.mjs';
import { buildOverview } from '../mobile/src/core/pages.mjs';
import { archiveUsageLabel } from '../mobile/src/core/contract.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { chromium } from '@playwright/test';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = () => { try { return existsSync(chromium.executablePath()); } catch { return false; } };
const browserSkip = hasBundledChromium() || existsSync(CHROME_PATH) ? false : '未安装 Playwright Chromium，跳过浏览器双时区回归';

process.env.HUB_SNAPSHOT_ENABLED = '0'; // 本文件验证 30s 快照上线前的实时读取路径；快照路径见 test/hub-snapshot.test.mjs
// 本地中台库读取器的测试替身：与 createUsageRunsReader 同形（按编号水位 + byIds 回读），可按需模拟库不可读。
function localUsageRuns(hubStore, isDown = () => false) {
  const guard = () => { if (isDown()) throw Object.assign(new Error('本地中台库不可读'), { code: 'USAGE_DB_UNREADABLE' }); };
  const read = async (after, limit) => {
    guard();
    return hubStore.runs.filter(run => Number(run.id) > after).sort((a, b) => a.id - b.id).slice(0, limit);
  };
  read.byIds = async ids => { guard(); return hubStore.runs.filter(run => ids.includes(Number(run.id))); };
  return read;
}

test('时区隔离：同一天不同设备的结算与落盘账本互不串账', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-tz-isolation-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date('2026-12-12T12:00:00Z');
  const store = {
    runs: [
      { id: 1, state: 'done', project: '/repo/demo', createdAt: '2026-12-12T01:00:00Z', finishedAt: '2026-12-12T01:00:00Z', usage: { input: 10, output: 0, cost: 1 } },
      { id: 2, state: 'done', project: '/repo/demo', createdAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:00:00Z', usage: { input: 20, output: 0, cost: 2 } },
    ],
  };
  const config = { root, usageRuns: localUsageRuns(store) };
  const la = await settleTodayHubRuns({ config, frontState: { runs: [] }, now, timeZone: 'America/Los_Angeles' });
  const utc = await settleTodayHubRuns({ config, frontState: { runs: [] }, now, timeZone: 'UTC' });
  const shanghai = await settleTodayHubRuns({ config, frontState: { runs: [] }, now, timeZone: 'Asia/Shanghai' });

  // 洛杉矶 12-12T12:00Z 仍是 12-12 凌晨（UTC-8），只有 09:00Z（01:00 本地）那条落在“今天”。
  assert.deepEqual(la.todayRuns.map(run => run.id), [2]);
  assert.equal(la.doneToday, 1);
  // UTC 下两条都算今天。
  assert.deepEqual(utc.todayRuns.map(run => run.id).sort(), [1, 2]);
  assert.equal(utc.doneToday, 2);
  // 上海已是 12-12 晚间，两条也都在今天。
  assert.equal(shanghai.doneToday, 2);

  // 落盘账本按 IANA 时区分文件，互不覆盖。
  assert.equal(existsSync(path.join(root, 'usage-settlement.json')), true);
  assert.equal(existsSync(path.join(root, 'usage-settlement-UTC.json')), true);
  assert.equal(existsSync(path.join(root, 'usage-settlement-America%2FLos_Angeles.json')), true);
});

test('夏令时切换时按本地日期归属（入夏跳时与出夏回拨）', () => {
  const ny = 'America/New_York';
  // 入夏：03-08 02:00 本地跳时到 03:00。
  assert.equal(settlementDayKey(new Date('2026-03-08T04:59:59Z'), ny), '2026-03-07');
  assert.equal(settlementDayKey(new Date('2026-03-08T05:00:00Z'), ny), '2026-03-08');
  assert.equal(settlementDayKey(new Date('2026-03-09T03:59:59Z'), ny), '2026-03-08');
  assert.equal(settlementDayKey(new Date('2026-03-09T04:00:00Z'), ny), '2026-03-09');
  // 出夏：11-01 02:00 本地回拨到 01:00。
  assert.equal(settlementDayKey(new Date('2026-11-01T03:59:59Z'), ny), '2026-10-31');
  assert.equal(settlementDayKey(new Date('2026-11-01T04:00:00Z'), ny), '2026-11-01');
  assert.equal(settlementDayKey(new Date('2026-11-02T04:59:59Z'), ny), '2026-11-01');
  assert.equal(settlementDayKey(new Date('2026-11-02T05:00:00Z'), ny), '2026-11-02');
});

test('状态、项目用量与设备中继 API 按客户端时区（查询参数与请求头）隔离计算并校验非法时区', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-api-zones-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const { store, handler } = makePagedHub();
  store.runs = [
    { id: 1, project: '/repo/demo', state: 'done', createdAt: '2026-12-12T01:00:00Z', finishedAt: '2026-12-12T01:00:00Z', usage: { input: 10, output: 0, cost: 1 } },
    { id: 2, project: '/repo/demo', state: 'done', createdAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:00:00Z', usage: { input: 20, output: 0, cost: 2 } },
    { id: 3, project: '/repo/demo', state: 'done', createdAt: '2026-12-12T09:30:00Z', finishedAt: '2026-12-12T09:30:00Z' },
  ];
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const hub = await fakeHub(handler);
  const server = createConsoleServer({
    root, rulesFile, hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1',
    hubSnapshot: false, deviceAuth, usageRuns: localUsageRuns(store),
    usageNow: () => new Date('2026-12-12T12:00:00Z'),
  }, false);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const bindRes = await fetch(`${url}/api/mobile/bind`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token: deviceAuth.createBinding().token, name: 'Pixel', platform: 'Android' }),
  });
  assert.equal(bindRes.status, 201);
  const { deviceToken } = await bindRes.json();

  const utc = await fetch(`${url}/api/state?timeZone=UTC`).then(r => r.json());
  const la = await fetch(`${url}/api/state`, { headers: { 'x-nomoto-timezone': 'America/Los_Angeles' } }).then(r => r.json());
  assert.equal(utc.spending.today.cost, 3);
  assert.equal(utc.totals.doneToday, 3);
  assert.equal(la.spending.today.cost, 2);
  assert.equal(la.totals.doneToday, 2);

  const projectLa = await fetch(`${url}/api/project-usage`, { headers: { 'x-nomoto-timezone': 'America/Los_Angeles' } }).then(r => r.json());
  assert.equal(projectLa.projects.find(item => item.name === 'demo').today.cost, 2);
  assert.equal(projectLa.projects.find(item => item.name === 'demo').doneToday, 2);
  const projectUtc = await fetch(`${url}/api/project-usage?timeZone=UTC`).then(r => r.json());
  assert.equal(projectUtc.projects.find(item => item.name === 'demo').today.cost, 3);
  assert.equal(projectUtc.projects.find(item => item.name === 'demo').doneToday, 3);

  const mobileLa = await fetch(`${url}/api/mobile/api/state?timeZone=America%2FLos_Angeles`, {
    headers: { 'x-device-token': deviceToken },
  }).then(r => r.json());
  assert.equal(mobileLa.spending.today.cost, 2);
  assert.equal(mobileLa.totals.doneToday, 2);

  assert.equal((await fetch(`${url}/api/state?timeZone=invalid-zone`)).status, 400);
  assert.equal((await fetch(`${url}/api/state`, { headers: { 'x-nomoto-timezone': 'invalid-zone' } })).status, 400);
  assert.equal((await fetch(`${url}/api/mobile/api/state?timeZone=not-a-zone`, { headers: { 'x-device-token': deviceToken } })).status, 400);
});

test('快照慢投影在等待预算内降级且不串主机时区，完成后按各时区结算并跨午夜失效', { timeout: 12_000 }, async t => {
  const previous = process.env.HUB_SNAPSHOT_ENABLED;
  process.env.HUB_SNAPSHOT_ENABLED = '1';
  t.after(() => { if (previous === undefined) delete process.env.HUB_SNAPSHOT_ENABLED; else process.env.HUB_SNAPSHOT_ENABLED = previous; });
  const root = mkdtempSync(path.join(tmpdir(), 'usage-snapshot-slow-zone-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const store = {
    runs: [
      { id: 1, state: 'done', createdAt: '2026-12-12T01:00:00Z', finishedAt: '2026-12-12T01:00:00Z', usage: { input: 1, output: 0, cost: 1 } },
      { id: 2, state: 'done', createdAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:00:00Z', usage: { input: 2, output: 0, cost: 2 } },
    ],
  };
  const card = { id: 8, state: 'open', title: 'pending decision' };
  const view = { state: { seq: 1, totals: { doneToday: 2 }, runs: store.runs, cards: [card] }, fetchedAt: '2026-12-12T12:00:00Z', stale: false };
  const snapshot = { onTick() {}, async start() {}, async readSnapshot() { return view; }, stop() {} };
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const projector = createUsageProjector(root);
  let now = new Date('2026-12-12T12:00:00Z');
  const server = createConsoleServer({
    root, host: '127.0.0.1', hubSnapshot: snapshot,
    hubCardReaders: { async readCards() { return [card]; }, async readRecentCards() { return []; } },
    usageRuns: localUsageRuns(store), usageNow: () => now,
    usageProjector: {
      async project(input, options) { started.resolve(); await finish.promise; return projector.project(input, options); },
      dispose() { projector.dispose(); },
    },
  }, false);
  const url = await listen(server);
  t.after(() => close(server));
  const read = zone => fetch(`${url}/api/state?timeZone=${encodeURIComponent(zone)}`, { signal: AbortSignal.timeout(8000) }).then(async response => {
    assert.equal(response.status, 200);
    return response.json();
  });
  const pending = read('UTC');
  let timer;
  try {
    await started.promise;
    const state = await Promise.race([pending, new Promise(resolve => { timer = setTimeout(resolve, 3500, null); })]);
    assert.ok(state, 'ready snapshot must return within the projection wait budget while usage is blocked');
    assert.equal(state.seq, 1);
    assert.deepEqual(state.cards, [card]);
    assert.deepEqual(state.runs.map(run => run.id), [1, 2]);
    assert.equal(state.spending.today.incomplete, true);
    assert.equal(state.spending.today.cost, null);
  } finally {
    clearTimeout(timer);
    finish.resolve();
    await pending.catch(() => {});
  }
  const utc = await read('UTC');
  const la = await read('America/Los_Angeles');
  assert.equal(utc.spending.today.cost, 3);
  assert.equal(utc.totals.doneToday, 2);
  assert.equal(la.spending.today.cost, 2);
  assert.equal(la.totals.doneToday, 1);

  // 推进时间至 2026-12-13T01:00:00Z：UTC 已跨午夜清零，而洛杉矶仍是 2026-12-12 17:00。
  now = new Date('2026-12-13T01:00:00Z');
  const utcNext = await read('UTC');
  const laSame = await read('America/Los_Angeles');
  assert.equal(utcNext.spending.today.rounds, 0);
  assert.equal(utcNext.totals.doneToday, 0);
  assert.equal(laSame.spending.today.cost, 2);
  assert.equal(laSame.totals.doneToday, 1);
});

test('移动端客户端时区参数与项目筛选今日完成数口径一致', async () => {
  const calls = [];
  const tokenStore = createTokenStore();
  await tokenStore.set('tok');
  const client = createMobileClient({
    base: 'https://console.example.com',
    tokenStore,
    fetchImpl: async url => {
      calls.push(url);
      return { ok: true, status: 200, async json() { return { ok: true }; }, async text() { return '{"ok":true}'; } };
    },
  });
  await client.api('state');
  await client.api('state', { timeZone: 'America/Los_Angeles' });
  await client.api('project-usage', { timeZone: 'America/Los_Angeles' });
  assert.deepEqual(calls, [
    'https://console.example.com/api/mobile/api/state',
    'https://console.example.com/api/mobile/api/state?timeZone=America%2FLos_Angeles',
    'https://console.example.com/api/mobile/api/project-usage?timeZone=America%2FLos_Angeles',
  ]);

  const filtered = filterSnapshotByProject({
    rules: { rules: [{ name: 'demo-rule', cwd: '/repo/demo' }], mobileRules: [] },
    state: {
      lines: [{ name: 'demo-rule', totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 5 } }],
      runs: [], cards: [], timers: [],
    },
    projectUsage: {
      projects: [{ project: '/repo/demo', doneToday: 2, today: { cost: 2, billing: { priced: 1 } } }],
    },
    projects: [{ path: '/repo/demo' }],
    dagRuns: [],
  }, '/repo/demo', {
    filterByProject(list, filter, getPath = item => item?.project) {
      return (list || []).filter(item => !filter || getPath(item) === filter);
    },
  });
  assert.equal(filtered.state.totals.doneToday, 2);
});

test('浏览器双时区端到端：同一控制台下不同设备时区分别展示本地时间与今日统计且项目筛选不串账', { skip: browserSkip, timeout: 30_000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'usage-browser-zones-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const demoDir = path.join(root, 'demo');
  mkdirSync(demoDir, { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex', model: 'gpt-5' } },
    rules: [{ name: 'demo-rule', cwd: demoDir, to: 'codex', when: { cron: '*/30 * * * *' }, prompt: 'check' }],
  }));
  const { store, handler } = makePagedHub({ pageSize: 5 });
  store.lines = [{ name: 'demo-rule', paused: null, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, done: 9, nothing: 0, doneToday: 9 }, usage: { input: 30, output: 0, cost: 3 } }];
  store.runs = [
    { id: 1, rule: 'demo-rule', project: demoDir, agent: 'codex', state: 'done', createdAt: '2026-12-12T01:00:00Z', finishedAt: '2026-12-12T01:00:00Z', usage: { input: 10, output: 0, cost: 1 }, summary: 'UTC 凌晨完成' },
    { id: 2, rule: 'demo-rule', project: demoDir, agent: 'codex', state: 'done', createdAt: '2026-12-12T09:00:00Z', finishedAt: '2026-12-12T09:00:00Z', usage: { input: 20, output: 0, cost: 2 }, summary: '双时区今日完成' },
  ];
  const hub = await fakeHub(handler);
  const cardDelegateStore = {
    listPending: () => [{ cardId: 12, revision: 1, at: '2026-12-12T01:30:00Z', project: demoDir }],
    listFailed: () => [],
  };
  const server = createConsoleServer({
    root, rulesFile, projectRoots: [demoDir], hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1',
    hubSnapshot: false, sessionPlugins: false, cardDelegateStore, usageRuns: localUsageRuns(store),
    usageNow: () => new Date('2026-12-12T12:00:00Z'),
  }, { async list() { return []; }, async listArchived() { return []; } });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true, ...(hasBundledChromium() ? {} : { executablePath: CHROME_PATH }) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });

  const ctxUtc = await browser.newContext({ timezoneId: 'UTC', viewport: { width: 1100, height: 1865 } });
  const ctxLa = await browser.newContext({ timezoneId: 'America/Los_Angeles', viewport: { width: 1100, height: 1865 } });
  t.after(async () => { await ctxUtc.close().catch(() => {}); await ctxLa.close().catch(() => {}); });

  const pageUtc = await ctxUtc.newPage();
  const pageLa = await ctxLa.newPage();
  await Promise.all([pageUtc.goto(url), pageLa.goto(url)]);
  await Promise.all([
    pageUtc.waitForFunction(() => document.querySelectorAll('#summary .metric')[2]?.innerText?.includes('$3.00')),
    pageLa.waitForFunction(() => document.querySelectorAll('#summary .metric')[2]?.innerText?.includes('$2.00')),
  ]);

  const snapshotOf = page => page.evaluate(targetProject => {
    const metric2 = document.querySelectorAll('#summary .metric')[2]?.innerText || '';
    const attention = document.getElementById('attention-list')?.innerText || '';
    const select = document.getElementById('project-filter');
    if (select) {
      select.value = targetProject;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    }
    const scopedMetric2 = document.querySelectorAll('#summary .metric')[2]?.innerText || '';
    return { metric2, scopedMetric2, attention };
  }, demoDir);

  const [utcView, laView] = await Promise.all([snapshotOf(pageUtc), snapshotOf(pageLa)]);
  assert.match(utcView.metric2, /今日完成[\s\S]*2[\s\S]*\$3\.00/);
  assert.match(utcView.scopedMetric2, /今日完成[\s\S]*2[\s\S]*\$3\.00/);
  assert.match(utcView.attention, /2026\/12\/12 01:30/);
  assert.match(laView.metric2, /今日完成[\s\S]*1[\s\S]*\$2\.00/);
  assert.match(laView.scopedMetric2, /今日完成[\s\S]*1[\s\S]*\$2\.00/);
  assert.match(laView.attention, /2026\/12\/11 17:30/);
});

function makePagedHub({ pageSize = 2 } = {}) {
  const store = { runs: [], failBefore: false, lines: [] };
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://hub');
    if (url.pathname !== '/v1/state') return json(res, { ok: true });
    const before = url.searchParams.get('before');
    if (before !== null) {
      if (store.failBefore) return json(res, { error: 'hub pagination unreachable' }, 502);
      const pool = store.runs
        .filter(run => Number(run.id) < Number(before))
        .sort((a, b) => b.id - a.id);
      const page = pool.slice(0, pageSize);
      return json(res, {
        runs: page,
        lines: store.lines,
        hasMore: pool.length > pageSize,
        nextBefore: pool.length > pageSize ? page.at(-1).id : null,
      });
    }
    const sorted = [...store.runs].sort((a, b) => b.id - a.id);
    const frontSlice = sorted.slice(0, pageSize);
    const frontMap = new Map(frontSlice.map(run => [run.id, run]));
    for (const run of sorted) {
      if (!run.finishedAt && ['queued', 'claimed', 'running', 'unknown'].includes(String(run.state || ''))) {
        frontMap.set(run.id, run);
      }
    }
    const frontRuns = [...frontMap.values()].sort((a, b) => b.id - a.id);
    // Simulate Hub front-page-only naive spending so server must replace it with full-page settled usage.
    const naiveCost = frontSlice
      .filter(run => ['done', 'nothing'].includes(run.state))
      .reduce((sum, run) => sum + (Number(run?.usage?.cost) || 0), 0);
    const naiveTokens = frontSlice
      .filter(run => ['done', 'nothing'].includes(run.state))
      .reduce((sum, run) => sum + (Number(run?.usage?.input) || 0) + (Number(run?.usage?.output) || 0), 0);
    return json(res, {
      seq: 1,
      totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: sorted.length },
      spending: {
        today: {
          rounds: frontSlice.filter(run => ['done', 'nothing'].includes(run.state)).length,
          tokens: naiveTokens,
          cost: naiveCost,
          missingCost: 0,
        },
      },
      cards: [],
      agents: [],
      channels: [],
      lines: store.lines,
      runs: frontRuns,
      timers: [],
      hasMore: sorted.length > pageSize,
      nextBefore: sorted.length > pageSize ? frontSlice.at(-1).id : null,
    });
  };
  return { store, handler };
}

function initVibeProject(projectDir, planId = 'plan-acc') {
  const nodes = [
    { id: 'node-a', title: '节点 A', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/a.mjs'] } },
    { id: 'node-b', title: '节点 B', depends_on: ['node-a'], contract: { input: 'i2', output: 'o2', error_behavior: 'e2', acceptance_example: 'b', files: ['src/b.mjs'] } },
  ];
  const dir = path.join(projectDir, '.vibe', 'plans', planId);
  mkdirSync(dir, { recursive: true });
  mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ plan_id: planId, decisions: [] }));
  writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(nodes));
  writeFileSync(path.join(dir, 'product-spec.input.json'), JSON.stringify({ decisions: [] }));
  const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: planId, decisions: [] }, nodes });
  return { nodes, planDigest };
}

function createRootAndNodes(dagStore, { project, planId, planDigest, nodes, nodeHubMap }) {
  const rootRun = dagStore.createRun({
    project,
    planId,
    planDigest,
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  for (const [index, [nodeId, hubRun]] of nodeHubMap.entries()) {
    let nr = dagStore.createNodeRun(rootRun.runId, { nodeId, role: 'dev' });
    nr = dagStore.claim(nr.runId, { slot: (index % 5) + 1 });
    dagStore.advance(nr.runId, {
      advanceId: nr.expectedAdvanceId,
      runId: nr.runId,
      nodeId,
      role: 'dev',
      generation: 1,
      attempt: 1,
      outcome: 'done',
    });
    dagStore.updateRun(nr.runId, { hub: { hubRunId: index + 1, hubRun } });
  }
  return rootRun;
}

test('跨页同日归集与取消/失败已生用量入账：消除总览与项目今日 $0.02 低于第 2 页单节点 $0.20，并支持 Asia/Shanghai 跨 UTC 零点归属', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-acc-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'workspace', 'nomoto-core');
  const { nodes, planDigest } = initVibeProject(project, 'plan-page2');
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude', model: 'claude-opus-4-6' } },
    rules: [{ name: 'core-dev', cwd: project, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'dev' }],
  }));

  // Fixed reference clock: 2026-12-12 14:00:00 Asia/Shanghai (06:00:00Z).
  // 2026-12-11T17:30:00Z is 2026-12-12 01:30:00 Asia/Shanghai (same day in Shanghai, previous day in UTC!).
  const now = new Date('2026-12-12T06:00:00Z');
  const earlySameDayShanghai = '2026-12-11T17:30:00Z';
  const midSameDay = '2026-12-12T03:00:00Z';
  const yesterdayShanghai = '2026-12-11T10:00:00Z'; // 2026-12-11 18:00 Asia/Shanghai

  const { store: hubStore, handler } = makePagedHub({ pageSize: 2 });
  hubStore.runs = [
    // Front page (page 1): two $0.01 runs ($0.02 total)
    { id: 104, rule: 'core-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: midSameDay, claimedAt: midSameDay, finishedAt: midSameDay, usage: { input: 100, output: 20, cost: 0.01 } },
    { id: 103, rule: 'core-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: midSameDay, claimedAt: midSameDay, finishedAt: midSameDay, usage: { input: 100, output: 20, cost: 0.01 } },
    // Page 2: single high-cost node $0.20 settled at 01:30 Asia/Shanghai (17:30Z prev UTC day!) + cancelled run with $0.05 usage
    { id: 102, rule: 'core-dev', agent: 'claude', state: 'cancelled', attempts: 1, createdAt: midSameDay, claimedAt: midSameDay, finishedAt: midSameDay, usage: { input: 400, output: 100, cost: 0.05 } },
    { id: 101, rule: 'core-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: earlySameDayShanghai, claimedAt: earlySameDayShanghai, finishedAt: earlySameDayShanghai, usage: { input: 2000, output: 500, cost: 0.20 } },
    // Page 3: failed run with $0.03 usage today + cancelled run WITHOUT usage (must NOT count) + yesterday run ($1.00, cumulative only)
    { id: 100, rule: 'core-dev', agent: 'claude', state: 'failed', attempts: 1, createdAt: midSameDay, claimedAt: midSameDay, finishedAt: midSameDay, usage: { input: 300, output: 60, cost: 0.03 } },
    { id: 99, rule: 'core-dev', agent: 'claude', state: 'cancelled', attempts: 0, createdAt: midSameDay, claimedAt: null, finishedAt: midSameDay, usage: null },
    { id: 98, rule: 'core-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: yesterdayShanghai, claimedAt: yesterdayShanghai, finishedAt: yesterdayShanghai, usage: { input: 5000, output: 1000, cost: 1.00 } },
  ];

  // Put billing snapshots on all executed runs so billingLabel is deterministic too.
  for (const id of [98, 100, 101, 102, 103, 104]) {
    const dir = path.join(root, 'worker', 'runs', `${id}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));
  }

  const dagStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: dagStore });
  const hub = await fakeHub(handler);
  const sessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: async (after, limit) => hubStore.runs.filter(run => Number(run.id) > after).sort((a, b) => a.id - b.id).slice(0, limit),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [path.dirname(project)],
    dagService,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  // Register a DAG run referencing page-2 run #101 ($0.20) on node-a and page-1 run #103 ($0.01) on node-b.
  const rootRun = createRootAndNodes(dagStore, {
    project,
    planId: 'plan-page2',
    planDigest,
    nodes,
    nodeHubMap: [['node-a', 101], ['node-b', 103]],
  });

  const [stateBody, projBody, dagDetail] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
    fetch(`${url}/api/dag-runs/${rootRun.runId}`).then(r => r.json()),
  ]);

  // Expected today: #104 ($0.01, 120) + #103 ($0.01, 120) + #102 cancelled ($0.05, 500) + #101 page-2 ($0.20, 2500) + #100 failed ($0.03, 360)
  // Total today = $0.30, input = 2900, output = 700, tokens = 3600 (5 settled rounds; #99 0-usage cancelled & #98 yesterday excluded).
  assert.ok(Math.abs(stateBody.spending.today.cost - 0.30) < 1e-9, `总览今日必须含第 2 页 $0.20 与取消/失败已生用量：${JSON.stringify(stateBody.spending.today)}`);
  assert.equal(stateBody.spending.today.tokens, 3600);
  assert.equal(stateBody.spending.today.rounds, 5);

  const coreProj = projBody.projects.find(item => item.name === 'nomoto-core');
  assert.ok(coreProj, `应找到项目 nomoto-core：${JSON.stringify(projBody.projects)}`);
  assert.ok(Math.abs(coreProj.today.cost - 0.30) < 1e-9, `项目今日必须精准等于 $0.30：${JSON.stringify(coreProj.today)}`);
  assert.equal(coreProj.today.tokens, 3600);
  // Cumulative includes yesterday's #98 ($1.00, 6000 tokens) -> $1.30, 9600 tokens.
  assert.ok(Math.abs(coreProj.cumulative.cost - 1.30) < 1e-9, `项目累计必须含昨日 + 今日全部已生用量：${JSON.stringify(coreProj.cumulative)}`);
  assert.equal(coreProj.cumulative.tokens, 9600);

  // Verify existing untouched Web & Mobile UI text formatters align!
  const webOverview = formatState(stateBody);
  assert.match(webOverview.cost, /\$0\.30/);
  assert.equal(webOverview.tokens, '3,600');
  const mobileOverview = buildOverview({ available: { state: true }, state: stateBody }, { now });
  assert.match(mobileOverview.usage, /\$0\.30/);
  assert.match(mobileOverview.usage, /3,600/);
  assert.match(projectUsageText('项目今日', coreProj.today), /\$0\.30[\s\S]*3,600/);
  const nodeAView = buildDagNodes(dagDetail).find(n => n.id === 'node-a');
  assert.ok(Math.abs(nodeAView.usage.cost - 0.20) < 1e-9, '第 2 页单节点费用为 $0.20，总览/项目今日 $0.30 >= 单节点 $0.20');
});

test('共用 hubRunId 全局去重：多节点/重试引用同一 Hub 轮次在节点→DAG run→移动端环→归档→项目→总览均只计 1 次', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-shared-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'shared-proj');
  const { nodes, planDigest } = initVibeProject(project, 'plan-shared');
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'dag-plans', 'plan-shared.json'), JSON.stringify({ plan_id: 'plan-shared', title: '共用轮次计划' }));

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-4-6' } },
    rules: [{ name: 'shared-dev', cwd: project, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'dev' }],
  }));

  const nowIso = '2026-12-12T04:00:00Z';
  const now = new Date('2026-12-12T06:00:00Z');
  const { store: hubStore, handler } = makePagedHub({ pageSize: 5 });
  // Only ONE Hub run #42 ($0.20, 1200 tokens), shared by both node-a and node-b!
  hubStore.runs = [
    { id: 42, rule: 'shared-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 1000, output: 200, cost: 0.20 } },
  ];

  const archiveStarted = Promise.withResolvers();
  const releaseArchive = Promise.withResolvers();
  const archiveProjector = createUsageProjector(root);
  let archiveProjections = 0;
  const dagStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: dagStore });
  const hub = await fakeHub(handler);
  const sessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: async (after, limit) => hubStore.runs.filter(run => Number(run.id) > after).sort((a, b) => a.id - b.id).slice(0, limit),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [root],
    dagService,
    archiveUsageProjector: {
      async project(input, options) {
        archiveProjections++;
        archiveStarted.resolve();
        await releaseArchive.promise;
        return archiveProjector.project(input, options);
      },
      dispose: () => archiveProjector.dispose(),
    },
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const rootRun = createRootAndNodes(dagStore, {
    project,
    planId: 'plan-shared',
    planDigest,
    nodes,
    nodeHubMap: [['node-a', 42], ['node-b', 42]],
  });

  // 1. Active DAG list (Mobile ring summary) & DAG detail (Web nodes + run summary)
  const listBeforeFinish = await fetch(`${url}/api/dag-runs`).then(r => r.json());
  const activeRing = listBeforeFinish.runs.find(r => r.runId === rootRun.runId)?.mobileSummary?.ring;
  assert.ok(activeRing, '在途 DAG 应带 ring 摘要');
  assert.match(activeRing.summary.usageText, /\$0\.20[\s\S]*1,200/, `移动端环摘要不得双倍计费：${activeRing.summary.usageText}`);

  const detail = await fetch(`${url}/api/dag-runs/${rootRun.runId}`).then(r => r.json());
  const secondary = detail.nodeRuns.filter(r => r.sharedHubRunOf);
  assert.equal(secondary.length, 1, '第 2 条引用同一 hubRun 的 nodeRun 必须标 sharedHubRunOf');
  const dagNodes = buildDagNodes(detail);
  const nodeCostSum = dagNodes.reduce((sum, n) => sum + (n.usage.cost || 0), 0);
  const nodeTokenSum = dagNodes.reduce((sum, n) => sum + (n.usage.tokens || 0), 0);
  const runSum = dagRunSummary(detail, dagNodes).usage;
  const rawSumUsage = sumUsage(detail.nodeRuns);
  assert.ok(Math.abs(nodeCostSum - 0.20) < 1e-9);
  assert.ok(Math.abs(runSum.cost - 0.20) < 1e-9, `DAG 本次运行不得双倍累加为 $0.40：${JSON.stringify(runSum)}`);
  assert.ok(Math.abs(rawSumUsage.cost - 0.20) < 1e-9);
  assert.equal(nodeTokenSum, 1200);
  assert.equal(runSum.tokens, 1200);

  // 2. Finish rootRun so it moves into /api/archive, and check archive + project + overview alignment!
  dagStore.updateRun(rootRun.runId, {
    publish: { nodes: { 'node-a': { state: 'accepted' }, 'node-b': { state: 'accepted' } } },
  });
  dagStore.finishRoot(rootRun.runId, 'done');

  const readArchive = () => fetch(`${url}/api/archive`, { signal: AbortSignal.timeout(4000) }).then(r => r.json());
  const archiveReads = Promise.all([readArchive(), readArchive()]);
  const first = await Promise.race([archiveStarted.promise.then(() => 'projection'), archiveReads.then(() => 'response')]);
  try {
    assert.equal(first, 'projection');
    const health = await fetch(`${url}/api/session-limit`, { signal: AbortSignal.timeout(1000) });
    assert.equal(health.status, 200);
    await health.arrayBuffer();
  } finally {
    releaseArchive.resolve();
    await archiveReads;
  }
  const [archiveBody, archivedAgain] = await archiveReads;
  assert.deepEqual(archivedAgain, archiveBody);
  assert.equal(archiveProjections, 1);
  const [projBody, stateBody] = await Promise.all([
    fetch(`${url}/api/project-usage`).then(r => r.json()),
    fetch(`${url}/api/state`).then(r => r.json()),
  ]);
  const archivedDag = archiveBody.archived.find(item => item.runId === rootRun.runId);
  assert.ok(archivedDag?.usage, `已归档 DAG 应带结算用量：${JSON.stringify(archivedDag)}`);
  assert.ok(Math.abs(archivedDag.usage.cost - 0.20) < 1e-9, `归档 DAG 不得双倍计费：${JSON.stringify(archivedDag.usage)}`);
  assert.equal(archivedDag.usage.tokens, 1200);
  assert.equal(archivedDag.usage.rounds, 1);
  assert.equal(archivedDag.usage.missingCostRounds, 0);

  // Direct sumRunUsage call with duplicate hubRun references also deduplicates cleanly
  const directArchiveSum = sumRunUsage([
    { runId: 'r1', hub: { hubRun: 42 }, usage: { input: 1000, output: 200, cost: 0.20 } },
    { runId: 'r2', hub: { hubRun: 42 }, usage: { input: 1000, output: 200, cost: 0.20 } },
  ]);
  assert.ok(Math.abs(directArchiveSum.cost - 0.20) < 1e-9);
  assert.equal(directArchiveSum.tokens, 1200);
  assert.equal(directArchiveSum.rounds, 1);

  const proj = projBody.projects.find(p => p.name === 'shared-proj');
  assert.ok(Math.abs(proj.today.cost - 0.20) < 1e-9);
  assert.ok(Math.abs(proj.cumulative.cost - 0.20) < 1e-9);
  assert.ok(Math.abs(stateBody.spending.today.cost - 0.20) < 1e-9);
  assert.equal(stateBody.spending.today.tokens, 1200);

  // Exact formatted text numerical alignment across Web & Mobile slots
  for (const text of [
    formatUsage(runSum),
    archiveUsageText(archivedDag.usage),
    archiveUsageLabel(archivedDag.usage),
    projectUsageText('项目今日', proj.today),
    projectUsageText('项目累计', proj.cumulative),
  ]) {
    assert.match(text, /\$0\.20/, text);
    assert.match(text, /1,200/, text);
  }
});

test('规范化项目根建账：同名尾目录双项目独立建账并附父目录区分展示名，软链归并同一真实项目根', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-roots-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const repoAlpha = path.join(root, 'team-alpha', 'app');
  const repoBeta = path.join(root, 'team-beta', 'app');
  const repoSolo = path.join(root, 'team-solo', 'unique-svc');
  const aliasDir = path.join(root, 'links');
  mkdirSync(path.join(repoAlpha, '.git'), { recursive: true });
  mkdirSync(path.join(repoBeta, '.git'), { recursive: true });
  mkdirSync(path.join(repoSolo, '.git'), { recursive: true });
  mkdirSync(aliasDir, { recursive: true });
  const symlinkAlpha = path.join(aliasDir, 'app');
  symlinkSync(repoAlpha, symlinkAlpha);

  const nowIso = '2026-12-12T03:00:00Z';
  const now = new Date('2026-12-12T06:00:00Z');
  const rules = [
    { name: 'alpha-dev', cwd: repoAlpha, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'a' },
    { name: 'beta-dev', cwd: repoBeta, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'b' },
    { name: 'solo-dev', cwd: repoSolo, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 's' },
  ];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude' } },
    rules,
  }));

  const { store: hubStore, handler } = makePagedHub({ pageSize: 10 });
  hubStore.runs = [
    { id: 3, rule: 'alpha-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 1000, output: 200, cost: 0.30 } },
    // Symlink cwd pointing to repoAlpha must merge into team-alpha/app, NOT create a 3rd bucket or mix into team-beta/app!
    { id: 2, rule: 'alpha-dev', cwd: symlinkAlpha, agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 500, output: 100, cost: 0.10 } },
    { id: 1, rule: 'beta-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 200, output: 50, cost: 0.07 } },
  ];

  const hub = await fakeHub(handler);
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: async (after, limit) => hubStore.runs.filter(run => Number(run.id) > after).sort((a, b) => a.id - b.id).slice(0, limit),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [root],
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const body = await fetch(`${url}/api/project-usage`).then(r => r.json());
  assert.equal(body.projects.length, 3, `同名尾目录双项目必须独立建账且软链归并：${JSON.stringify(body.projects)}`);

  const alpha = body.projects.find(p => p.name === 'team-alpha/app');
  const beta = body.projects.find(p => p.name === 'team-beta/app');
  const solo = body.projects.find(p => p.name === 'unique-svc');
  assert.ok(alpha, `同名尾目录必须格式化为 team-alpha/app：${JSON.stringify(body.projects)}`);
  assert.ok(beta, `同名尾目录必须格式化为 team-beta/app：${JSON.stringify(body.projects)}`);
  assert.ok(solo, '唯一尾目录保持原名 unique-svc');

  assert.ok(Math.abs(alpha.today.cost - 0.40) < 1e-9, 'alpha 合并主路径与软链用量 = $0.40');
  assert.equal(alpha.today.tokens, 1800);
  assert.ok(Math.abs(alpha.cumulative.cost - 0.40) < 1e-9);

  assert.ok(Math.abs(beta.today.cost - 0.07) < 1e-9, 'beta 独立建账 = $0.07，绝不与 alpha 混账');
  assert.equal(beta.today.tokens, 250);
  assert.ok(Math.abs(beta.cumulative.cost - 0.07) < 1e-9);

  assert.equal(solo.today.reported, false);
  assert.equal(solo.key, 'unique-svc');
});

test('本地中台库不可读时保持保守如实展示未上报，绝不写入偏低的残缺最终缓存值；恢复后立即可读完整账单', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  process.env.CHAIN_USAGE_BACKOFF_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-fail-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    delete process.env.CHAIN_USAGE_BACKOFF_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'resilient-proj');
  const { nodes, planDigest } = initVibeProject(project, 'plan-resilient');
  mkdirSync(path.join(project, 'docs', 'dag-plans'), { recursive: true });
  writeFileSync(path.join(project, 'docs', 'dag-plans', 'plan-resilient.json'), JSON.stringify({ plan_id: 'plan-resilient', title: '翻页容错计划' }));

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude' } },
    rules: [{ name: 'res-dev', cwd: project, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'r' }],
  }));

  const nowIso = '2026-12-12T04:00:00Z';
  const now = new Date('2026-12-12T06:00:00Z');
  const { store: hubStore, handler } = makePagedHub({ pageSize: 1 });
  // Hub 首页只有 #2 ($0.02)，#1 ($0.20) 只在本地中台库里 —— 而本地库起初读不出来！
  let localDown = true;
  hubStore.failBefore = true; // 归档页与 DAG 详情仍按需翻中台页，一并模拟不可达
  hubStore.runs = [
    { id: 2, rule: 'res-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 100, output: 20, cost: 0.02 } },
    { id: 1, rule: 'res-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 1000, output: 200, cost: 0.20 } },
  ];

  const dagStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: dagStore });
  const hub = await fakeHub(handler);
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore, () => localDown),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [root],
    dagService,
    dagHubPageCacheMs: 0,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const rootRun = createRootAndNodes(dagStore, {
    project,
    planId: 'plan-resilient',
    planDigest,
    nodes,
    nodeHubMap: [['node-a', 1], ['node-b', 2]],
  });
  dagStore.updateRun(rootRun.runId, {
    publish: { nodes: { 'node-a': { state: 'accepted' }, 'node-b': { state: 'accepted' } } },
  });
  dagStore.finishRoot(rootRun.runId, 'done');

  // While the local hub db is unreadable: NEVER report or cache partial $0.02 as today/archive/DAG final usage!
  const [stateBroken, projBroken, archiveBroken, dagBroken] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
    fetch(`${url}/api/archive`).then(r => r.json()),
    fetch(`${url}/api/dag-runs/${rootRun.runId}`).then(r => r.json()),
  ]);

  assert.equal(formatState(stateBroken).cost, '未上报', `本地库不可读时总览不得展示偏低的 $0.02：${JSON.stringify(stateBroken.spending)}`);
  const projItemBroken = projBroken.projects.find(p => p.name === 'resilient-proj');
  assert.equal(projItemBroken.today.cost, null, `本地库不可读时项目今日不得展示偏低的 $0.02：${JSON.stringify(projItemBroken.today)}`);
  assert.equal(projItemBroken.today.reported, false);
  const archItemBroken = archiveBroken.archived.find(item => item.runId === rootRun.runId);
  assert.equal(archItemBroken.usage, null, '归档本地库读不到必须返回 null（用量未上报）且不进最终缓存');
  assert.equal(sumUsage(dagBroken.nodeRuns).cost, null, 'DAG 详情本地库读失败缺轮次时不得把残缺 $0.02 冒充整链用量');

  // Now the local db recovers: next requests must immediately compute full $0.22 (proving no partial final value was cached!)
  localDown = false;
  hubStore.failBefore = false;
  const [stateFixed, projFixed, archiveFixed, dagFixed] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
    fetch(`${url}/api/archive`).then(r => r.json()),
    fetch(`${url}/api/dag-runs/${rootRun.runId}`).then(r => r.json()),
  ]);
  assert.ok(Math.abs(stateFixed.spending.today.cost - 0.22) < 1e-9);
  const projItemFixed = projFixed.projects.find(p => p.name === 'resilient-proj');
  assert.ok(Math.abs(projItemFixed.today.cost - 0.22) < 1e-9);
  const archItemFixed = archiveFixed.archived.find(item => item.runId === rootRun.runId);
  assert.ok(Math.abs(archItemFixed.usage.cost - 0.22) < 1e-9);
  assert.ok(Math.abs(sumUsage(dagFixed.nodeRuns).cost - 0.22) < 1e-9);
});

test('数据目录无本地 hub.db 时回退首页结算，而 hub.db 损坏仍保持未对账', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-no-db-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const now = new Date('2026-12-12T06:00:00Z');
  const nowIso = now.toISOString();
  const { store: hubStore, handler } = makePagedHub({ pageSize: 1 });
  hubStore.runs = [
    { id: 2, rule: 'demo', agent: 'claude', state: 'done', attempts: 1, createdAt: nowIso, claimedAt: nowIso, finishedAt: nowIso, usage: { input: 100, output: 20, cost: 0.02 } },
  ];
  const hub = await fakeHub(handler);
  t.after(() => close(hub.server));
  const config = { hubUrl: hub.url, root, timeZone: 'Asia/Shanghai', usageNow: () => now };

  // hub.db 尚未生成（如临时目录或中台未启动）：不算读取失败，按首页结算
  const missing = await settleTodayHubRuns({ config });
  assert.equal(missing.incomplete, false);
  assert.equal(missing.backfillPending, false);
  assert.equal(missing.todayRuns.length, 1);
  assert.equal(missing.todayRuns[0].usage.cost, 0.02);

  // hub.db 存在但损坏：真实读取错误仍保持未对账
  writeFileSync(path.join(root, 'hub.db'), 'not a sqlite database');
  const corrupt = await settleTodayHubRuns({ config });
  assert.equal(corrupt.incomplete, true);
  assert.equal(corrupt.backfillPending, true);
});

test('回归：首页并入旧在途轮次不掩盖首页之外的中间轮次、深处轮次完结回读故障后不丢账、共用轮次优先保留已水合终态记录且缓存 Token 不二次累加、mirror 槽位 cwd 归回真实项目', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  process.env.HUB_STATE_CACHE_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-edges-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    delete process.env.HUB_STATE_CACHE_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'repos', 'nomoto');
  const { nodes, planDigest } = initVibeProject(project, 'plan-edges');
  const mirrorWorktree = path.join(root, 'dag-mirrors', '411cfe3dbb70b0efe1c88b8a', '.worktrees', 'dag-run-slot-1');
  mkdirSync(mirrorWorktree, { recursive: true });

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { agy: { name: 'Antigravity', use: 'acp', model: 'gemini-3-pro' } },
    rules: [{ name: 'nomoto-dev', cwd: project, to: 'agy', when: { cron: '*/15 * * * *' }, prompt: 'dev' }],
  }));

  let localDown = false;
  const now = new Date('2026-12-12T06:00:00Z');
  const sameDay = '2026-12-12T04:00:00Z';
  const yesterday = '2026-12-11T10:00:00Z';
  const { store: hubStore, handler } = makePagedHub({ pageSize: 2 });

  // Step 0: Only yesterday's run + 0-usage cancelled run exist, while Hub naive spending.today has stale UTC $9.99.
  hubStore.runs = [
    { id: 52, rule: 'nomoto-dev', agent: 'agy', state: 'cancelled', attempts: 0, createdAt: sameDay, claimedAt: null, finishedAt: sameDay, usage: null },
    { id: 51, rule: 'nomoto-dev', agent: 'agy', state: 'done', attempts: 1, createdAt: yesterday, claimedAt: yesterday, finishedAt: yesterday, usage: { input: 500, output: 100, cost: 9.99 } },
  ];

  const dagStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: dagStore });
  const hub = await fakeHub(handler);
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore, () => localDown),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [path.dirname(project)],
    dagService,
    dagHubPageCacheMs: 0,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const emptyTodayState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(emptyTodayState.spending.today.tokens, 0, '今日零有效结算轮次时不得透传中台昨日/未开跑残留 spending.today');
  assert.equal(formatState(emptyTodayState).cost, '未上报');

  // Step 1: Long-running #50 is pinned as active, #100 finishes ($0.10). Initial ledger marks coveredUpToId=100, activeIds=[50].
  hubStore.runs.push(
    { id: 50, rule: 'nomoto-dev', agent: 'agy', state: 'claimed', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: null, usage: null },
    { id: 100, rule: 'nomoto-dev', agent: 'agy', state: 'done', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: sameDay, usage: { input: 1000, cached: 600, output: 200, cost: 0.10 } },
  );
  const s1 = await fetch(`${url}/api/state`).then(r => r.json());
  assert.ok(Math.abs(s1.spending.today.cost - 0.10) < 1e-9);
  assert.equal(s1.spending.today.tokens, 1200, 'cached 已含在归一化 input 内，不得二次累加为 1800');

  // Step 2: #101 ($0.20, on page 2!) + #102 ($0.01, front page) + #103 ($0.02, front page, cwd=mirrorWorktree) finish while #50 is STILL pinned active on front page!
  // Front page has [103, 102, 50] -> pageMin is 50 (<= 100), yet nextBefore is 102 (> 100 + 1), so #101 MUST NOT be skipped!
  hubStore.runs.push(
    { id: 101, rule: 'nomoto-dev', agent: 'agy', state: 'done', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: sameDay, usage: { input: 2000, cached: 1500, output: 500, cost: 0.20 } },
    { id: 102, rule: 'nomoto-dev', agent: 'agy', state: 'done', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: sameDay, usage: { input: 100, output: 20, cost: 0.01 } },
    { id: 103, rule: 'nomoto-dev', cwd: mirrorWorktree, agent: 'agy', state: 'done', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: sameDay, usage: { input: 200, output: 40, cost: 0.02 } },
  );
  const [s2, p2] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);
  // #100 ($0.10) + #101 ($0.20) + #102 ($0.01) + #103 ($0.02) = $0.33, tokens = 1200 + 2500 + 120 + 240 = 4060
  assert.ok(Math.abs(s2.spending.today.cost - 0.33) < 1e-9, `首页挂着旧在途 #50 时仍必须读本地库拿回首页之外的 #101 #101 ($0.20)：${JSON.stringify(s2.spending.today)}`);
  assert.equal(s2.spending.today.tokens, 4060);
  assert.equal(p2.projects.length, 1, `mirror 槽位 cwd 不得另建假项目桶：${JSON.stringify(p2.projects)}`);
  assert.equal(p2.projects[0].name, 'nomoto');
  assert.ok(Math.abs(p2.projects[0].today.cost - 0.33) < 1e-9);

  // Step 3: Deep active run #50 finally finishes ($0.50, 3000 tokens), dropping off front page — first poll hits a transient local-db failure, second poll recovers and MUST NOT lose #50!
  const run50 = hubStore.runs.find(r => r.id === 50);
  Object.assign(run50, { state: 'done', finishedAt: sameDay, usage: { input: 2500, output: 500, cost: 0.50 } });
  localDown = true;
  const s3Broken = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(formatState(s3Broken).cost, '未上报');
  localDown = false;
  const s3Recovered = await fetch(`${url}/api/state`).then(r => r.json());
  assert.ok(Math.abs(s3Recovered.spending.today.cost - 0.83) < 1e-9, `深处在途 #50 回读失败恢复后不得丢账：${JSON.stringify(s3Recovered.spending.today)}`);
  assert.equal(s3Recovered.spending.today.tokens, 7060);

  // Step 4: Shared hubRun #200 (ACP run whose usage comes ONLY from Wave 1 worker stdout log!) shared by claimed node-a and done node-b.
  hubStore.runs.push({ id: 200, rule: 'nomoto-dev', agent: 'agy', state: 'done', attempts: 1, createdAt: sameDay, claimedAt: sameDay, finishedAt: sameDay, usage: null });
  const attempt200 = path.join(root, 'worker', 'runs', '200-1');
  mkdirSync(attempt200, { recursive: true });
  writeFileSync(path.join(attempt200, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'subscription' }));
  writeFileSync(path.join(attempt200, 'stdout-1.log'), `${JSON.stringify({
    type: 'result',
    stats: { models: { 'gemini-3-pro': { tokens: { prompt: 800, cached: 300, candidates: 200, thoughts: 0, total: 1000 } } } },
  })}\n`);

  const rootRun = dagStore.createRun({
    project,
    planId: 'plan-edges',
    planDigest,
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  // node-a is still 'claimed' (first in list!), node-b is 'done' (hydrated by attachOfficialCostToNodeRuns).
  const nrA = dagStore.claim(dagStore.createNodeRun(rootRun.runId, { nodeId: 'node-a', role: 'dev' }).runId, { slot: 1 });
  dagStore.updateRun(nrA.runId, { hub: { hubRunId: 200, hubRun: 200 } });
  let nrB = dagStore.createNodeRun(rootRun.runId, { nodeId: 'node-b', role: 'dev' });
  nrB = dagStore.claim(nrB.runId, { slot: 2 });
  dagStore.advance(nrB.runId, { advanceId: nrB.expectedAdvanceId, runId: nrB.runId, nodeId: 'node-b', role: 'dev', generation: 1, attempt: 1, outcome: 'done' });
  dagStore.updateRun(nrB.runId, { hub: { hubRunId: 201, hubRun: 200 } });

  const dagDetail = await fetch(`${url}/api/dag-runs/${rootRun.runId}`).then(r => r.json());
  const dagSum = sumUsage(dagDetail.nodeRuns);
  assert.equal(dagSum.tokens, 1000, `共用 hubRun 在 claimed+done 并存时必须保留终态已水合的 1000 Token（且不二次累加 cached 300）：${JSON.stringify(dagSum)}`);
  assert.deepEqual(dagSum.billing, { subscription: 1 });
});

test('真机规模 P1 回归：12 天 6300 轮首次扫描只读本地库、零 before= 历史翻页，稳态零翻页；单日 6300 轮一次补齐；跨零点在途轮次不丢账', async t => {
  process.env.CHAIN_USAGE_TTL_MS = '0';
  process.env.HUB_STATE_CACHE_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-scale-'));
  t.after(() => {
    delete process.env.CHAIN_USAGE_TTL_MS;
    delete process.env.HUB_STATE_CACHE_MS;
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'workspace', 'nomoto-live');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-4-6' } },
    rules: [{ name: 'live-dev', cwd: project, to: 'claude', when: { cron: '*/5 * * * *' }, prompt: 'dev' }],
  }));

  // 12 days × 525 runs/day = 6,300 runs (105 pages at pageSize=60 > DEFAULT_MAX_PAGES=100).
  // Day 0 (today: 2026-12-12 Asia/Shanghai) has 525 runs (9 pages) × $0.01 = $5.25, 52,500 tokens.
  let currentNow = new Date('2026-12-12T10:00:00Z'); // 18:00 Asia/Shanghai
  const baseTodayMs = Date.parse('2026-12-12T08:00:00Z'); // 16:00 Asia/Shanghai
  const { store: hubStore, handler } = makePagedHub({ pageSize: 60 });
  let beforeRequests = 0;
  const countedHandler = (req, res) => {
    if (req.url.includes('before=')) beforeRequests += 1;
    return handler(req, res);
  };

  let nextId = 1;
  for (let dayOffset = 11; dayOffset >= 0; dayOffset -= 1) {
    const dayBaseMs = baseTodayMs - dayOffset * 24 * 60 * 60 * 1000;
    for (let i = 0; i < 525; i += 1) {
      const ts = new Date(dayBaseMs + i * 1000).toISOString();
      hubStore.runs.push({
        id: nextId++,
        rule: 'live-dev',
        agent: 'claude',
        state: 'done',
        attempts: 1,
        createdAt: ts,
        claimedAt: ts,
        finishedAt: ts,
        usage: { input: 80, output: 20, cost: 0.01 },
      });
    }
  }

  // #5700 从一开始就在途（昨日创建）：首次补账从本地库读到它，登记为在途，跨零点完结后按编号回读入账。
  Object.assign(hubStore.runs.find(r => r.id === 5700), { state: 'running', finishedAt: null, usage: null });

  const hub = await fakeHub(countedHandler);
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [path.dirname(project)],
    usageNow: () => currentNow,
    timeZone: 'Asia/Shanghai',
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  // Part A: Cold start on a 6,300-run Hub settles today's 525 runs from the local db with ZERO ?before= requests.
  const firstState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(firstState.spending.today.rounds, 525, `首次扫描必须精准结清今日 525 轮而非卡在 0/未上报：${JSON.stringify(firstState.spending.today)}`);
  assert.ok(Math.abs(firstState.spending.today.cost - 5.25) < 1e-6);
  assert.equal(firstState.spending.today.tokens, 52500);
  assert.equal(firstState.spending.today.incomplete, undefined);
  assert.equal(firstState.spending.today.backfillPending, undefined);
  assert.equal(beforeRequests, 0, `首次补账只读本地库，不得再翻中台历史页，实测 before= 请求数：${beforeRequests}`);

  // Second poll: steady state must do ZERO ?before= requests!
  beforeRequests = 0;
  const [secondState, secondProj] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);
  // Note: /api/project-usage also triggers chain-usage historical scan, so check /api/state solo for 0 before= requests too.
  assert.equal(secondState.spending.today.rounds, 525);
  const liveProj = secondProj.projects.find(p => p.name === 'nomoto-live');
  assert.ok(Math.abs(liveProj.today.cost - 5.25) < 1e-6);
  beforeRequests = 0;
  const thirdState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(beforeRequests, 0, '已到底的今日稳态轮询 /api/state 必须零 before= 翻页请求');
  assert.equal(thirdState.spending.today.rounds, 525);

  // Part B: Cross-midnight deep active run rollover: #5700 (running since yesterday) finishes at 00:05 on 2026-12-13 ($1.00)
  // AND 300 new runs ($0.01 each = $3.00) finish on 2026-12-13 — all read from the local db, zero ?before= requests.
  const deepCarryRun = hubStore.runs.find(r => r.id === 5700);
  await fetch(`${url}/api/state`).then(r => r.json());

  currentNow = new Date('2026-12-13T04:00:00Z'); // 12:00 Asia/Shanghai on 2026-12-13
  const afterMidnightEarly = '2026-12-12T16:05:00Z'; // 00:05 Asia/Shanghai on 2026-12-13
  Object.assign(deepCarryRun, { state: 'done', finishedAt: afterMidnightEarly, usage: { input: 800, output: 200, cost: 1.00 } });
  const nextDayBaseMs = Date.parse('2026-12-13T01:00:00Z');
  for (let i = 0; i < 300; i += 1) {
    const ts = new Date(nextDayBaseMs + i * 1000).toISOString();
    hubStore.runs.push({
      id: nextId++,
      rule: 'live-dev',
      agent: 'claude',
      state: 'done',
      attempts: 1,
      createdAt: ts,
      claimedAt: ts,
      finishedAt: ts,
      usage: { input: 80, output: 20, cost: 0.01 },
    });
  }

  beforeRequests = 0;
  const [dayTwoState, dayTwoProj] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);
  assert.equal(dayTwoState.spending.today.rounds, 301, `新一天必须一次读全 300 轮新任务 + 跨零点深处在途完结 #5700：${JSON.stringify(dayTwoState.spending.today)}`);
  assert.ok(Math.abs(dayTwoState.spending.today.cost - 4.00) < 1e-6);
  assert.equal(dayTwoState.spending.today.backfillPending, undefined);
  const dayTwoLive = dayTwoProj.projects.find(p => p.name === 'nomoto-live');
  assert.ok(Math.abs(dayTwoLive.today.cost - 4.00) < 1e-6);
  assert.equal(dayTwoLive.today.backfillPending, undefined);
  assert.equal(beforeRequests, 0, '跨零点补账不得翻中台历史页');

  // Part C: Direct settleTodayHubRuns on 6,300 SAME-DAY runs: one catch-up from the local db, the hub only serves the front page.
  const sameDayRoot = mkdtempSync(path.join(tmpdir(), 'settlement-6300-today-'));
  t.after(() => rmSync(sameDayRoot, { recursive: true, force: true }));
  const sameDayHub = makePagedHub({ pageSize: 60 });
  const sameDayIso = '2026-12-12T04:00:00Z';
  const sameDayNow = new Date('2026-12-12T10:00:00Z');
  for (let id = 1; id <= 6300; id += 1) {
    sameDayHub.store.runs.push({
      id,
      rule: 'live-dev',
      agent: 'claude',
      state: 'done',
      attempts: 1,
      createdAt: sameDayIso,
      claimedAt: sameDayIso,
      finishedAt: sameDayIso,
      usage: { input: 10, output: 5, cost: 0.01 },
    });
  }
  let hubReqs = 0;
  const hub6300 = await fakeHub((req, res) => { hubReqs += 1; return sameDayHub.handler(req, res); });
  t.after(async () => { await close(hub6300.server); });
  const cfg6300 = {
    hubUrl: hub6300.url,
    root: sameDayRoot,
    timeZone: 'Asia/Shanghai',
    usageRuns: localUsageRuns(sameDayHub.store),
  };

  const c1 = await settleTodayHubRuns({ config: cfg6300, now: sameDayNow });
  assert.equal(c1.incomplete, false);
  assert.equal(c1.backfillPending, false, '单日 6300 轮在本地库里一次补齐，不再分 100 页续翻');
  assert.equal(c1.todayRuns.length, 6300);
  assert.equal(hubReqs, 1, '补账只请求 1 次中台首页，其余读本地库');

  hubReqs = 0;
  const c2 = await settleTodayHubRuns({ config: cfg6300, now: sameDayNow });
  assert.equal(c2.todayRuns.length, 6300);
  assert.equal(hubReqs, 1, '稳态仅请求 1 次首页');
});

test('真机大轮次 P2 回归：1500 轮带运行目录快照与日志时稳态刷新及单轮增量均不逐个重读重算，日志或快照变更仍即时失效更新', async t => {
  process.env.HUB_STATE_CACHE_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-p2-1500-'));
  const lockedFiles = [];
  t.after(() => {
    delete process.env.HUB_STATE_CACHE_MS;
    for (const file of lockedFiles) {
      try { chmodSync(file, 0o644); } catch { /* 清理前恢复读权限 */ }
    }
    rmSync(root, { recursive: true, force: true });
  });

  const project = path.join(root, 'workspace', 'nomoto-busy');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex', model: 'gpt-6.1-sol' } },
    rules: [{ name: 'busy-dev', cwd: project, to: 'codex', when: { cron: '*/5 * * * *' }, prompt: 'dev' }],
  }));

  const now = new Date('2026-12-12T10:00:00Z');
  const baseMs = Date.parse('2026-12-12T02:00:00Z');
  const { store: hubStore, handler } = makePagedHub({ pageSize: 60 });
  const snapshotJson = JSON.stringify({ platform: 'codex', mode: 'pay-as-you-go' });
  const stdoutPayload = `${JSON.stringify({
    type: 'result',
    billingUsage: {
      version: 1,
      provider: 'openai',
      rows: [{
        model: 'gpt-6.1-sol',
        usage: { input_tokens: 100000, cached_input_tokens: 25000, cache_write_input_tokens: 0, output_tokens: 10000 },
      }],
    },
  })}\n`;

  const writeWorkerRun = id => {
    const dir = path.join(root, 'worker', 'runs', `${id}-1`);
    mkdirSync(dir, { recursive: true });
    const snap = path.join(dir, 'billing-snapshot.json');
    const log = path.join(dir, 'stdout-1.log');
    writeFileSync(snap, snapshotJson);
    writeFileSync(log, stdoutPayload);
    return { dir, snap, log };
  };

  // 1500 same-day finished runs (> 1024 underlying priceCache/logUsageCache limit), each requiring file hydration for tokens & officialCost.
  for (let id = 1; id <= 1500; id += 1) {
    const ts = new Date(baseMs + id * 1000).toISOString();
    hubStore.runs.push({
      id,
      rule: 'busy-dev',
      agent: 'codex',
      state: 'done',
      attempts: 1,
      createdAt: ts,
      claimedAt: ts,
      finishedAt: ts,
      usage: null,
    });
    const { snap, log } = writeWorkerRun(id);
    lockedFiles.push(snap, log);
  }

  const hub = await fakeHub(handler);
  const cfg = {
    hubUrl: hub.url,
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [path.dirname(project)],
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
    usageProjector: createUsageProjector(root),
    usageRuns: async (after, limit) => hubStore.runs.filter(run => Number(run.id) > after).sort((a, b) => a.id - b.id).slice(0, limit),
  };
  const server = createConsoleServer(cfg, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  // 1. Cold start settles all 1,500 runs ($0.2525 * 1500 = $378.75, 110,000 * 1500 = 165,000,000 tokens).
  // Await hydration explicitly so the HTTP assertion does not race the production fallback budget.
  await settleTodayHubRuns({ config: cfg, now });
  const initialState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(initialState.spending.today.rounds, 1500);
  assert.deepEqual(initialState.spending.today.billing, { priced: 1500 });
  assert.ok(Math.abs(initialState.spending.today.officialCost - 378.75) < 1e-6);
  assert.equal(initialState.spending.today.tokens, 165_000_000);

  // Lock all 1,500 historical snapshot & log files to 0o000 (preserving mtime/size):
  // any re-read of historical files will hit EACCES and lose priced billing / tokens!
  if (process.getuid?.() !== 0) {
    for (const file of lockedFiles) chmodSync(file, 0o000);
  }

  // 2. Locked historical files + exact totals guard zero re-reads; wall-clock limits only catch gross regressions under load.
  // Check steady-state refresh across /api/state, /api/project-usage, and direct settleTodayHubRuns.
  const t0 = performance.now();
  const steadySettled = await settleTodayHubRuns({ config: cfg, now });
  const steadyMs = performance.now() - t0;
  assert.equal(steadySettled.todayRuns.length, 1500);
  assert.ok(steadyMs < 1000, `1500 轮稳态结算超过 1s 退化上限（实测 ${steadyMs.toFixed(2)}ms）`);

  const [steadyState, steadyProj] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);
  assert.deepEqual(steadyState.spending.today.billing, { priced: 1500 }, '稳态刷新不得逐个重读 1500 轮历史快照与日志');
  assert.ok(Math.abs(steadyState.spending.today.officialCost - 378.75) < 1e-6);
  assert.equal(steadyState.spending.today.tokens, 165_000_000);
  const busyProj = steadyProj.projects.find(p => p.name === 'nomoto-busy');
  assert.deepEqual(busyProj.today.billing, { priced: 1500 });
  assert.ok(Math.abs(busyProj.today.officialCost - 378.75) < 1e-6);

  // 3. Incremental new run #1501 finishes (ledger mutates!): historical #1..#1500 still hit cache without re-reading, only #1501 is projected.
  const ts1501 = new Date(baseMs + 1501 * 1000).toISOString();
  hubStore.runs.push({
    id: 1501,
    rule: 'busy-dev',
    agent: 'codex',
    state: 'done',
    attempts: 1,
    createdAt: ts1501,
    claimedAt: ts1501,
    finishedAt: ts1501,
    usage: null,
  });
  const run1501Files = writeWorkerRun(1501);
  const t1 = performance.now();
  const incState = await fetch(`${url}/api/state`).then(r => r.json());
  const incMs = performance.now() - t1;
  assert.equal(incState.spending.today.rounds, 1501);
  assert.deepEqual(incState.spending.today.billing, { priced: 1501 }, '新增第 1501 轮导致台账变更时，前 1500 轮仍须命中单轮缓存而非全量重算');
  assert.ok(Math.abs(incState.spending.today.officialCost - 379.0025) < 1e-6);
  assert.equal(incState.spending.today.tokens, 165_110_000);
  assert.ok(incMs < 1000, `1501 轮增量 HTTP 刷新超过 1s 退化上限（实测 ${incMs.toFixed(2)}ms）`);

  // 4. Log modification (size/mtime) on #1501, retry directory addition (500-2) on deep historical #500, and snapshot invalidation all update immediately while other 1499 runs stay locked at 0o000.
  const doubledStdout = `${JSON.stringify({
    type: 'result',
    billingUsage: {
      version: 1,
      provider: 'openai',
      rows: [{
        model: 'gpt-6.1-sol',
        usage: { input_tokens: 200000, cached_input_tokens: 50000, cache_write_input_tokens: 0, output_tokens: 20000 },
      }],
    },
  })}\n`;
  writeFileSync(run1501Files.log, doubledStdout);
  const logUpdatedState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.ok(Math.abs(logUpdatedState.spending.today.officialCost - (378.75 + 0.505)) < 1e-6, '日志文件签名变化后须即时重算该轮次');
  assert.equal(logUpdatedState.spending.today.tokens, 165_220_000);

  const dir500 = path.join(root, 'worker', 'runs', '500-1');
  chmodSync(path.join(dir500, 'billing-snapshot.json'), 0o644);
  chmodSync(path.join(dir500, 'stdout-1.log'), 0o644);
  const dir500Retry = path.join(root, 'worker', 'runs', '500-2');
  mkdirSync(dir500Retry, { recursive: true });
  writeFileSync(path.join(dir500Retry, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode: 'subscription' }));
  const retryUpdatedState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.deepEqual(retryUpdatedState.spending.today.billing, { priced: 1501, subscription: 1 }, '深处轮次新增重试目录后须按目录索引变化即时重算该轮');

  writeFileSync(path.join(run1501Files.dir, 'billing-snapshot-invalid'), '');
  const invalidatedState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.deepEqual(invalidatedState.spending.today.billing, { priced: 1500, subscription: 1, unknown: 1 });
  assert.ok(Math.abs(invalidatedState.spending.today.officialCost - 378.75) < 1e-6);
});

test('前端界面改动范围守卫：public/ 与 mobile/ 仅允许已确认合同声明的文件变动', () => {
  const allowed = new Set([
    'public/app.mjs',
    'public/index.html',
    'public/styles.css',
    'public/views.mjs',
    'mobile/app/www/pages/core.mjs',
    'mobile/app/www/shell.mjs',
    'public/admin-platform-models.mjs',
    'mobile/app/www/pages/admin.mjs',
    'mobile/app/www/pages/admin.css',
    'mobile/src/core/index.mjs',
    'mobile/src/core/plan-quota.mjs',
  ]);
  const out = execFileSync('git', ['status', '--porcelain', '--', 'public', 'mobile'], { encoding: 'utf8' });
  const unexpected = out
    .split('\n')
    .filter(Boolean)
    .map(line => line.slice(3).trim())
    .filter(file => !allowed.has(file));
  assert.deepEqual(unexpected, [], `严禁触碰时区合同外的 public/ 或 mobile/ 文件，实测越界：\n${unexpected.join('\n')}`);
});

test('#1641 无模型脚本零误报：usage-settlement 消费 noModelAgentsOf 自动标 usageNoModel=true，且不误杀 opt-chain-stage-*', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-nomodel-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'workspace', 'nomodel-proj');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {
      'custom-script': { name: '自定义脚本', use: 'command' },
      'opt-chain-stage-1': { name: '优化编排阶段', use: 'command' },
      claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-5-5' },
    },
    rules: [
      { name: 'script-rule', cwd: project, to: 'custom-script', when: { cron: '*/5 * * * *' }, prompt: 'run' },
      { name: 'opt-rule', cwd: project, to: 'opt-chain-stage-1', when: { cron: '*/5 * * * *' }, prompt: 'opt' },
      { name: 'model-rule', cwd: project, to: 'claude', when: { cron: '*/5 * * * *' }, prompt: 'dev' },
    ],
  }));

  const now = new Date('2026-12-12T06:00:00Z');
  const ts = '2026-12-12T04:00:00Z';
  const { store: hubStore, handler } = makePagedHub({ pageSize: 10 });
  hubStore.runs = [
    { id: 1, rule: 'script-rule', agent: 'dag-stall-scan', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 2, rule: 'script-rule', agent: 'pr-dispatch-router-abcdef12', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 3, rule: 'script-rule', agent: 'custom-script', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 4, rule: 'opt-rule', agent: 'opt-chain-stage-1', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 5, rule: 'model-rule', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: { input: 1000, output: 200, cost: 0.12 } },
  ];
  const dir5 = path.join(root, 'worker', 'runs', '5-1');
  mkdirSync(dir5, { recursive: true });
  writeFileSync(path.join(dir5, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));

  const hub = await fakeHub(handler);
  t.after(() => close(hub.server));

  // 1) 直接调用 settleTodayHubRuns 且不手传 noModelAgents，应自动消费 noModelAgentsOf 与内置模式。
  const settled = await settleTodayHubRuns({
    config: { hubUrl: hub.url, root, rulesFile, usageRuns: localUsageRuns(hubStore), usageNow: () => now, timeZone: 'Asia/Shanghai' },
    now,
  });
  const byId = new Map(settled.todayRuns.map(r => [r.id, r]));
  assert.equal(byId.get(1).usageNoModel, true, '内置无模型脚本 dag-stall-scan 自动标 usageNoModel=true');
  assert.equal(byId.get(2).usageNoModel, true, '模式匹配无模型脚本 pr-dispatch-router-* 自动标 usageNoModel=true');
  assert.equal(byId.get(3).usageNoModel, true, 'rules.json use=command 执行者自动标 usageNoModel=true');
  assert.notEqual(byId.get(4).usageNoModel, true, '真实调模型的 opt-chain-stage-* 绝不误杀为 usageNoModel=true');

  // 2) 通过 /api/state 与 /api/project-usage 验证零误报。
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    hubSnapshot: false,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, false);
  const url = await listen(server);
  t.after(() => close(server));

  const [stateBody, projBody] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);
  assert.equal(stateBody.spending.today.missingCost, 1, '仅 opt-chain-stage-1 缺费用计 1 轮，3 个无模型脚本零误报');
  assert.equal(stateBody.spending.today.billing.unknown, 1, '仅 opt-chain-stage-1 记 1 轮 unknown，无模型脚本不污染 billing');
  const proj = projBody.projects.find(p => p.name === 'nomodel-proj');
  assert.equal(proj.today.billing.unknown, 1, '项目今日同样不受无模型脚本污染');
});

test('#1641 双文件旁车按 runId 反补缺失 Hub Token（兼容 .1 备份与防 worker+session 双算，包月标套餐内不做官价折算）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-backfill-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'workspace', 'backfill-proj');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {
      workbuddy: { name: 'WorkBuddy', use: 'acp' },
      claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-5-5' },
    },
    rules: [
      { name: 'wb-dev', cwd: project, to: 'workbuddy', when: { cron: '*/15 * * * *' }, prompt: 'dev' },
      { name: 'cl-dev', cwd: project, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'dev' },
    ],
  }));

  const now = new Date('2026-12-12T06:00:00Z');
  const ts = '2026-12-12T04:00:00Z';

  // .1 轮转备份含 run #501（WorkBuddy 缺 Hub usage）与 #505（包月套餐 Claude 缺 Hub usage）
  writeFileSync(path.join(root, 'usage-requests.jsonl.1'), [
    JSON.stringify({ ts, runId: '501', attempt: 1, platform: 'workbuddy', provider: 'workbuddy', inputTokens: 1200, cacheReadTokens: 300, outputTokens: 200, costUsd: null }),
    JSON.stringify({ ts, runId: '505', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', inputTokens: 400, cacheReadTokens: 1000, cacheWriteTokens: 100, outputTokens: 150, totalTokens: 1650, costUsd: null }),
  ].join('\n') + '\n');

  // 活跃文件含 run #502（同时存在 worker 汇总行 !role 与 role=worker 明细行，不得双算）、#503（failed 烧了 Token）、#504（Hub 已有 Token 不覆盖）
  writeFileSync(path.join(root, 'usage-requests.jsonl'), [
    JSON.stringify({ ts, runId: '502', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', inputTokens: 100, cacheReadTokens: 2000, cacheWriteTokens: 400, outputTokens: 25, totalTokens: 2525, costUsd: null }),
    JSON.stringify({ ts, runId: '502', attempt: 1, inputTokens: 2500, cacheReadTokens: 2000, cacheWriteTokens: 400, outputTokens: 25, costUsd: null }),
    JSON.stringify({ ts, runId: '503', attempt: 1, role: 'worker', platform: 'workbuddy', provider: 'workbuddy', outcome: 'failed', inputTokens: 600, outputTokens: 50, costUsd: null }),
    JSON.stringify({ ts, runId: '504', attempt: 1, inputTokens: 9999, outputTokens: 999, costUsd: null }),
  ].join('\n') + '\n');

  // #505 为包月套餐（有 billing-snapshot.json mode=subscription）
  const dir505 = path.join(root, 'worker', 'runs', '505-1');
  mkdirSync(dir505, { recursive: true });
  writeFileSync(path.join(dir505, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'subscription' }));

  const { store: hubStore, handler } = makePagedHub({ pageSize: 10 });
  hubStore.runs = [
    { id: 501, rule: 'wb-dev', agent: 'workbuddy', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 502, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 503, rule: 'wb-dev', agent: 'workbuddy', state: 'failed', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 504, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: { input: 300, output: 50, cost: 0.05 } },
    { id: 505, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
  ];

  const hub = await fakeHub(handler);
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    hubSnapshot: false,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, false);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  const [stateBody, projBody] = await Promise.all([
    fetch(`${url}/api/state`).then(r => r.json()),
    fetch(`${url}/api/project-usage`).then(r => r.json()),
  ]);

  // 期望 Token：#501 (1200+200=1400) + #502 (2500+25=2525，不双算) + #503 (600+50=650) + #504 (300+50=350，保持 Hub 原值) + #505 (1500+150=1650) = 6575
  assert.equal(stateBody.spending.today.tokens, 6575, `双文件按 runId 反补 Token 必须精准为 6575：${JSON.stringify(stateBody.spending.today)}`);
  assert.equal(stateBody.spending.today.rounds, 5);
  assert.ok(Math.abs(stateBody.spending.today.cost - 0.05) < 1e-9, '反补绝不编造费用或假 $0，只保留 #504 实报 $0.05');
  assert.equal(stateBody.spending.today.officialCost, undefined, '包月套餐 #505 绝不做官价折算');
  assert.equal(stateBody.spending.today.billing.subscription, 1);

  const run505 = stateBody.runs.find(r => r.id === 505);
  assert.equal(run505.usage.input, 1500);
  assert.equal(run505.usage.output, 150);
  assert.deepEqual(run505.usage.billing, { subscription: 1 });
  assert.equal(run505.usage.officialCost, undefined);

  const proj = projBody.projects.find(p => p.name === 'backfill-proj');
  assert.equal(proj.today.tokens, 6575);
  assert.ok(Math.abs(proj.today.cost - 0.05) < 1e-9);
  assert.equal(proj.today.officialCost, null);
  assert.equal(proj.today.billing.subscription, 1);
  assert.equal(proj.doneToday, 4, 'failed 轮次 #503 计入 Token/spending 但不计入 doneToday');
});

test('#1641 回归：旁车反补优先采用 role=worker 明细行避免无元数据汇总行漏计 Claude 排他缓存，明细为空时回落汇总行', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-backfill-detail-priority-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'workspace', 'claude-backfill-proj');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {
      claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-5-5' },
    },
    rules: [
      { name: 'cl-dev', cwd: project, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'dev' },
    ],
  }));

  const now = new Date('2026-12-12T06:00:00Z');
  const ts = '2026-12-12T04:00:00Z';

  // #601：复现审阅 P1——Claude 缺失 Hub usage 且 cacheRead+cacheWrite (2000) <= inputTokens (5000)，
  //       同时存在 scheduling-session 的 role=worker 明细行与 console-acp-worker 无 role/provider/totalTokens 汇总行；
  //       必须优先取明细行算出 input=5000+1500+500=7000、output=200（总计 7200，而非漏计缓存的 5200）。
  // #602：同轮多条 role=worker 明细行 + 无 role 汇总行，明细逐条按 Anthropic 排他缓存求和且不与汇总行双算。
  // #603：role=worker 仅有无 token 结局行、无 role 汇总行含实测 token 时，bucket.detail 为空应回落 bucket.summary。
  writeFileSync(path.join(root, 'usage-requests.jsonl'), [
    JSON.stringify({ ts, runId: '601', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', inputTokens: 5000, cacheReadTokens: 1500, cacheWriteTokens: 500, outputTokens: 200, totalTokens: 7200, costUsd: null }),
    JSON.stringify({ ts, runId: '601', attempt: 1, inputTokens: 5000, cacheReadTokens: 1500, cacheWriteTokens: 500, outputTokens: 200, costUsd: null }),
    JSON.stringify({ ts, runId: '602', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', inputTokens: 3000, cacheReadTokens: 800, cacheWriteTokens: 200, outputTokens: 100, totalTokens: 4100, costUsd: null }),
    JSON.stringify({ ts, runId: '602', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', inputTokens: 2000, cacheReadTokens: 600, cacheWriteTokens: 400, outputTokens: 50, totalTokens: 3050, costUsd: null }),
    JSON.stringify({ ts, runId: '602', attempt: 1, inputTokens: 5000, cacheReadTokens: 1400, cacheWriteTokens: 600, outputTokens: 150, costUsd: null }),
    JSON.stringify({ ts, runId: '603', attempt: 1, role: 'worker', platform: 'claude', provider: 'anthropic', outcome: 'ok', costUsd: null }),
    JSON.stringify({ ts, runId: '603', attempt: 1, inputTokens: 900, outputTokens: 100, costUsd: null }),
  ].join('\n') + '\n');

  const { store: hubStore, handler } = makePagedHub({ pageSize: 10 });
  hubStore.runs = [
    { id: 601, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 602, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
    { id: 603, rule: 'cl-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: ts, claimedAt: ts, finishedAt: ts, usage: null },
  ];

  const hub = await fakeHub(handler);
  t.after(() => close(hub.server));

  const settled = await settleTodayHubRuns({
    config: { hubUrl: hub.url, root, rulesFile, usageRuns: localUsageRuns(hubStore), usageNow: () => now, timeZone: 'Asia/Shanghai' },
    now,
  });
  const byId = new Map(settled.todayRuns.map(r => [r.id, r]));

  assert.equal(byId.get(601).usage.input, 7000, '优先取 role=worker 明细行，不得漏计 cacheRead+cacheWrite=2000');
  assert.equal(byId.get(601).usage.output, 200);
  assert.equal(byId.get(601).usage.cached, 1500);
  assert.equal(byId.get(601).usage.cacheWrite, 500);

  assert.equal(byId.get(602).usage.input, 7000, '多条 role=worker 明细行累加 (3000+1000)+(2000+1000)=7000 且不与汇总行双算');
  assert.equal(byId.get(602).usage.output, 150);
  assert.equal(byId.get(602).usage.cached, 1400);
  assert.equal(byId.get(602).usage.cacheWrite, 600);

  assert.equal(byId.get(603).usage.input, 900, '明细无 token 时必须回落无 role 汇总行');
  assert.equal(byId.get(603).usage.output, 100);
});

test('#1641 直连普通/设计会话并入今日总账与默认主机时区 doneToday，同轮多请求合并去重、排除 hub/worker/含 runId/scheduling、跨日隔离', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'settlement-direct-sessions-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const projectMain = path.join(root, 'workspace', 'direct-app');
  const projectLink = path.join(root, 'links', 'direct-app-link');
  mkdirSync(path.join(projectMain, '.git'), { recursive: true });
  mkdirSync(path.dirname(projectLink), { recursive: true });
  symlinkSync(projectMain, projectLink);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { claude: { name: 'Claude', use: 'claude', model: 'claude-sonnet-5-5' } },
    rules: [{ name: 'app-dev', cwd: projectMain, to: 'claude', when: { cron: '*/15 * * * *' }, prompt: 'dev' }],
  }));

  const normalId = '11111111-1111-4111-8111-111111111111';
  const designId = '22222222-2222-4222-8222-222222222222';
  const schedId = '33333333-3333-4333-8333-333333333333';
  const turnNormal = 'turn-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const turnDesign = 'turn-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const turnYesterday = 'turn-cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const turnEarlyTz = 'turn-dddddddd-dddd-4ddd-8ddd-dddddddddddd';

  // 存档设计会话（使用软链路径验证 normalizeProjectRoot 归并到同一项目）与调度会话（应被排除）
  mkdirSync(path.join(root, 'console-sessions'), { recursive: true });
  writeFileSync(path.join(root, 'console-sessions', `${designId}.json`), JSON.stringify({
    version: 1, id: designId, kind: 'design', project: projectLink, messages: [], createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T04:00:00Z',
  }));
  writeFileSync(path.join(root, 'console-sessions', `${schedId}.json`), JSON.stringify({
    version: 1, id: schedId, kind: 'scheduling', project: projectMain, messages: [], createdAt: '2026-12-12T01:00:00Z', updatedAt: '2026-12-12T04:00:00Z',
  }));

  // 计费快照：normal 为包月套餐（不做官价折算），design 为按量付费
  mkdirSync(path.join(root, 'console-billing', normalId), { recursive: true });
  writeFileSync(path.join(root, 'console-billing', normalId, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'subscription' }));
  mkdirSync(path.join(root, 'console-billing', designId), { recursive: true });
  writeFileSync(path.join(root, 'console-billing', designId, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));

  // 参考时刻：2026-12-12T12:00:00Z（UTC 与 Asia/Shanghai 均为 12-12；America/Los_Angeles 为 12-12 04:00，01:00Z 是 LA 昨日 12-11 17:00）
  const now = new Date('2026-12-12T12:00:00Z');
  const todayBothTz = '2026-12-12T09:00:00Z';
  const todayUtcYesterdayLa = '2026-12-12T01:00:00Z';
  const yesterdayAll = '2026-12-10T10:00:00Z';

  // .1 轮转备份放入 normal 同轮第 1 条 SDK 请求 + 昨日记录 + 被排除的 hub/worker/含 runId 记录
  writeFileSync(path.join(root, 'usage-requests.jsonl.1'), [
    JSON.stringify({ ts: todayBothTz, role: 'session', sessionKind: 'normal', sessionId: normalId, turnId: turnNormal, provider: 'anthropic', platform: 'claude', outcome: 'completed', inputTokens: 1000, cacheReadTokens: 200, cacheWriteTokens: 0, outputTokens: 100, totalTokens: 1300, costUsd: null }),
    JSON.stringify({ ts: yesterdayAll, role: 'session', sessionKind: 'normal', sessionId: normalId, turnId: turnYesterday, provider: 'anthropic', platform: 'claude', outcome: 'completed', inputTokens: 9000, outputTokens: 900, costUsd: null }),
    JSON.stringify({ ts: todayBothTz, role: 'hub', sessionId: normalId, turnId: 'turn-eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', inputTokens: 5000, outputTokens: 500, costUsd: 1.5 }),
    JSON.stringify({ ts: todayBothTz, role: 'worker', sessionId: normalId, turnId: 'turn-ffffffff-ffff-4fff-8fff-ffffffffffff', inputTokens: 5000, outputTokens: 500, costUsd: 1.5 }),
    JSON.stringify({ ts: todayBothTz, role: 'session', sessionKind: 'normal', sessionId: normalId, turnId: 'turn-99999999-9999-4999-8999-999999999999', runId: '10', inputTokens: 5000, outputTokens: 500, costUsd: 1.5 }),
  ].join('\n') + '\n');

  // 活跃文件放入 normal 同轮第 2 条 SDK 请求（跨文件合并为 1 轮！）+ design 1 轮 + 早间 UTC/上海同日(LA 昨日) 1 轮 + scheduling（应排除）
  writeFileSync(path.join(root, 'usage-requests.jsonl'), [
    JSON.stringify({ ts: todayBothTz, role: 'session', sessionKind: 'normal', sessionId: normalId, turnId: turnNormal, provider: 'anthropic', platform: 'claude', outcome: 'completed', inputTokens: 500, cacheReadTokens: 100, cacheWriteTokens: 0, outputTokens: 50, totalTokens: 650, costUsd: null }),
    JSON.stringify({ ts: todayBothTz, role: 'session', sessionKind: 'design', sessionId: designId, turnId: turnDesign, platform: 'antigravity', outcome: 'completed', inputTokens: 2000, cacheReadTokens: 400, outputTokens: 250, costUsd: 0.18, costSource: 'reported' }),
    JSON.stringify({ ts: todayUtcYesterdayLa, role: 'session', sessionKind: 'design', sessionId: designId, turnId: turnEarlyTz, platform: 'antigravity', outcome: 'completed', inputTokens: 400, outputTokens: 100, costUsd: 0.04, costSource: 'reported' }),
    JSON.stringify({ ts: todayBothTz, role: 'session', sessionId: schedId, platform: 'antigravity', outcome: 'completed', inputTokens: 7000, outputTokens: 700, costUsd: 2.0 }),
  ].join('\n') + '\n');

  const { store: hubStore, handler } = makePagedHub({ pageSize: 10 });
  hubStore.runs = [
    { id: 10, rule: 'app-dev', agent: 'claude', state: 'done', attempts: 1, createdAt: todayBothTz, claimedAt: todayBothTz, finishedAt: todayBothTz, usage: { input: 100, output: 20, cost: 0.10 } },
  ];
  const dir10 = path.join(root, 'worker', 'runs', '10-1');
  mkdirSync(dir10, { recursive: true });
  writeFileSync(path.join(dir10, 'billing-snapshot.json'), JSON.stringify({ platform: 'claude', mode: 'pay-as-you-go' }));

  const hub = await fakeHub(handler);
  // normalId 只存在于内存会话列表（未落存档），验证内存会话项目归属路径
  const memorySessions = {
    async list() { return [{ id: normalId, kind: 'normal', project: projectMain }]; },
    async listArchived() { return []; },
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url,
    usageRuns: localUsageRuns(hubStore),
    ownerKey: 'secret-owner',
    host: '127.0.0.1',
    root,
    rulesFile,
    hubSnapshot: false,
    usageNow: () => now,
    timeZone: 'Asia/Shanghai',
  }, memorySessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); });

  // 1) 默认主机时区路径（不传 timeZone 参数）：Hub 1 轮 + normal 1 轮 + design 2 轮 = 4 轮
  // Tokens: Hub(120) + normal(1300+650=1950) + design(2250) + designEarly(500) = 4820
  // Cost: Hub(0.10) + design(0.18) + designEarly(0.04) = 0.32（normal 套餐内不折算）
  const hostState = await fetch(`${url}/api/state`).then(r => r.json());
  assert.equal(hostState.totals.doneToday, 4, `默认主机时区路径 totals.doneToday 必须叠加直连普通/设计会话轮次：${JSON.stringify(hostState.totals)}`);
  assert.equal(hostState.spending.today.rounds, 4);
  assert.equal(hostState.spending.today.tokens, 4820);
  assert.ok(Math.abs(hostState.spending.today.cost - 0.32) < 1e-9);
  assert.equal(hostState.spending.today.officialCost, undefined, '包月套餐直连会话绝不做官价折算');
  assert.equal(hostState.spending.today.billing.subscription, 1);

  const hostProj = (await fetch(`${url}/api/project-usage`).then(r => r.json())).projects.find(p => p.name === 'direct-app');
  assert.ok(hostProj, '软链设计会话与内存普通会话应归一化归属同一项目 direct-app');
  assert.equal(hostProj.doneToday, 4);
  assert.equal(hostProj.today.tokens, 4820);
  assert.ok(Math.abs(hostProj.today.cost - 0.32) < 1e-9);
  assert.equal(hostProj.today.officialCost, null);
  assert.equal(hostProj.today.billing.subscription, 1);

  // 2) 显式洛杉矶时区（America/Los_Angeles）：01:00Z 的 turnEarlyTz 落在昨日，排除后为 3 轮、4320 Token、$0.28
  const laState = await fetch(`${url}/api/state?timeZone=America%2FLos_Angeles`).then(r => r.json());
  assert.equal(laState.totals.doneToday, 3);
  assert.equal(laState.spending.today.rounds, 3);
  assert.equal(laState.spending.today.tokens, 4320);
  assert.ok(Math.abs(laState.spending.today.cost - 0.28) < 1e-9);

  const laProj = (await fetch(`${url}/api/project-usage?timeZone=America%2FLos_Angeles`).then(r => r.json())).projects.find(p => p.name === 'direct-app');
  assert.equal(laProj.doneToday, 3);
  assert.equal(laProj.today.tokens, 4320);
  assert.ok(Math.abs(laProj.today.cost - 0.28) < 1e-9);
});
