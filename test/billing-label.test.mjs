import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  addBilling,
  billingLabel,
  formatUnpricedReason,
  collectUnpricedReasons,
} from '../mobile/src/core/billing.mjs';
import { attachOfficialCostToRuns, attachOfficialCostToNodeRuns, runBilling } from '../src/official-cost.mjs';
import { collectFinalReportData } from '../src/dag-runtime.mjs';
import { aggregateProjectUsage } from '../src/project-usage.mjs';
import { sumRunUsage } from '../src/archive-usage.mjs';
import { summarizeTodaySpending } from '../src/usage-settlement.mjs';
import { refreshUsage } from '../src/chain-usage.mjs';
import { fakeHub, json, close } from './helpers.mjs';
import { buildOverview } from '../mobile/src/core/pages.mjs';
import { billingText as mobileBillingText, archiveUsageLabel } from '../mobile/src/core/contract.mjs';

test('mobile billing labels can translate fixed text while retaining model names', () => {
  const translations = {
    '实报 ${0}': 'Reported ${0}',
    '套餐用量 · 费用不按量上报': 'Subscription usage · Cost not reported by usage',
    '模型别名 {0} 无官价': 'No list price for model alias {0}',
    '{0} 轮无法估算（{1}）{2}': '{0} runs could not be estimated ({1}){2}',
    '，实际更高': ', actual cost is higher',
  };
  const translate = (key, ...args) => (translations[key] || key).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
  const usage = { billing: { subscription: 1, unavailable: 1, unpricedReasons: ['模型别名 用户模型 无官价'] } };
  assert.equal(billingLabel(usage, 1.25, translate), 'Reported $1.25 · Subscription usage · Cost not reported by usage · 1 runs could not be estimated (No list price for model alias 用户模型), actual cost is higher');
});

test('billing estimate joins provider evidence using the selected language', () => {
  const usage = { billing: { priced: 1 }, officialCost: { amount: 0.12, sources: [{ source: 'Provider A', priceDate: '2026-01-01' }, { source: 'Provider B' }] } };
  const translate = (key, ...args) => (key === '、' ? ', ' : key).replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]));
  assert.match(billingLabel(usage, undefined, translate), /Provider A 2026-01-01, Provider B/);
  assert.match(billingLabel(usage), /Provider A 2026-01-01、Provider B/);
});
import * as webSections from '../public/status-sections.mjs';
import * as webDag from '../public/dag-model.mjs';
import * as mobileDag from '../mobile/src/features/dag-ring/usage.mjs';
import { formatCost } from '../public/format.mjs';
import { createDeviceView, DEVICE_VIEW } from '../desktop/src/device-view.mjs';

test('formatUnpricedReason maps known codes, empty and unknown inputs consistently', () => {
  assert.equal(formatUnpricedReason('model-missing'), '缺少模型证据');
  assert.equal(formatUnpricedReason('alias-unpriced', 'gemini-4-neon-unknown'), '模型别名 gemini-4-neon-unknown 无官价');
  assert.equal(formatUnpricedReason('alias-unpriced', 'X'), '模型别名 X 无官价');
  assert.equal(formatUnpricedReason('alias-unpriced', ''), '模型别名无官价');
  assert.equal(formatUnpricedReason('alias-unpriced'), '模型别名无官价');
  assert.equal(formatUnpricedReason('unexpected-code'), '原因未知');
  assert.equal(formatUnpricedReason(null), '');
  assert.equal(formatUnpricedReason(undefined), '');
  assert.equal(formatUnpricedReason(''), '');
});

test('billingLabel formats unavailable rounds with reasons and conditional actual-higher suffix', () => {
  // 1 轮 alias-unpriced 且有官价估算
  assert.equal(
    billingLabel({
      officialCost: { amount: 0.25 },
      billing: { priced: 1, unavailable: 1 },
      unpricedReason: 'alias-unpriced',
      unpricedModel: 'X',
    }),
    '官价估算 $0.25 · 1 轮无法估算（模型别名 X 无官价），实际更高',
  );

  // 2 轮无 reason 且无金额（旧服务端或无 Token 证据）
  assert.equal(
    billingLabel({ billing: { unavailable: 2 } }),
    '2 轮无法估算（缺用量记录）',
  );

  // 有实报金额时同样带「，实际更高」
  assert.equal(
    billingLabel({
      cost: 1.5,
      billing: { unavailable: 1 },
      unpricedReason: 'model-missing',
    }),
    '实报 $1.50 · 1 轮无法估算（缺少模型证据），实际更高',
  );

  // 仅有套餐或未知计费方式、无金额时，不带「，实际更高」
  assert.equal(
    billingLabel({
      billing: { subscription: 1, unavailable: 1, unknown: 1 },
      unpricedReason: 'model-missing',
    }),
    '套餐用量 · 费用不按量上报 · 1 轮无法估算（缺少模型证据） · 计费方式未确定',
  );

  // 未知 reason 显示「原因未知」而非空括号
  assert.equal(
    billingLabel({
      billing: { unavailable: 1 },
      unpricedReason: 'future-weird-code',
    }),
    '1 轮无法估算（原因未知）',
  );

  // 其余状态文案与顺序保持不变
  assert.equal(billingLabel({ billing: { subscription: 2 } }), '套餐用量 · 费用不按量上报');
  assert.equal(billingLabel({ billing: { unknown: 1 } }), '计费方式未确定');
  assert.equal(billingLabel({ cost: 3, officialCost: { amount: 0.5 }, billing: { priced: 1 } }), '实报 $3.00 · 官价估算 $0.50');
});

test('addBilling accumulates and deduplicates unpricedReasons across nodes and preserves fallback', () => {
  const agg = {};
  addBilling(agg, { unavailable: 1, unpricedReasons: ['模型别名 X 无官价'] });
  addBilling(agg, { unavailable: 1, unpricedReasons: ['模型别名 X 无官价'] });
  addBilling(agg, { unavailable: 1, unpricedReasons: ['缺少模型证据'] });
  assert.equal(agg.billing.unavailable, 3);
  assert.deepEqual(agg.billing.unpricedReasons, ['模型别名 X 无官价', '缺少模型证据']);
  assert.equal(billingLabel(agg), '3 轮无法估算（模型别名 X 无官价、缺少模型证据）');

  // 混入无 reason 的 unavailable 轮次时补齐「缺用量记录」
  addBilling(agg, { unavailable: 1 });
  assert.equal(agg.billing.unavailable, 4);
  assert.equal(billingLabel(agg), '4 轮无法估算（模型别名 X 无官价、缺少模型证据、缺用量记录）');

  // 先有无 reason 轮次，后有显式 reason 轮次
  const reversed = {};
  addBilling(reversed, { unavailable: 1 });
  addBilling(reversed, { unavailable: 1, unpricedReasons: ['缺少模型证据'] });
  assert.equal(billingLabel(reversed), '2 轮无法估算（缺用量记录、缺少模型证据）');

  // 全部无 reason 时不污染 billing 键，展示退回「缺用量记录」
  const legacy = {};
  addBilling(legacy, { unavailable: 1 });
  addBilling(legacy, { unavailable: 1 });
  assert.deepEqual(legacy.billing, { unavailable: 2 });
  assert.equal(billingLabel(legacy), '2 轮无法估算（缺用量记录）');

  // unavailable 归零后，清理残留 unpricedReasons（兼容 chain-usage 撤回/重算路径）
  const cleared = { billing: { unavailable: 0, unpricedReasons: ['模型别名 X 无官价'] } };
  addBilling(cleared, { priced: 1 });
  assert.equal(cleared.billing.unpricedReasons, undefined);
  assert.equal(billingLabel({ ...cleared, officialCost: { amount: 0.25 } }), '官价估算 $0.25');
});

test('official-cost propagates unpricedReasons through runBilling, JSON serialization, and all aggregation paths', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'billing-label-e2e-'));
  const emptyHome = mkdtempSync(path.join(tmpdir(), 'billing-label-home-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(emptyHome, { recursive: true, force: true });
  });

  const makeAttempt = (name, mode, stdoutObj = null) => {
    const dir = path.join(root, 'worker', 'runs', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode }));
    if (stdoutObj) writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify(stdoutObj));
  };

  // Run 1: priced attempt + alias-unpriced attempt (partial officialCost + unpricedReason preserved!)
  makeAttempt('1-1', 'pay-as-you-go', {
    type: 'result', session: 's-1-1', finished: true,
    billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }] },
  });
  makeAttempt('1-2', 'pay-as-you-go', {
    type: 'result', session: 's-1-2', finished: true,
    billingUsage: { version: 1, provider: 'google', rows: [{ model: 'gemini-4-neon-unknown', usage: { promptTokenCount: 10_000, cachedContentTokenCount: 0, candidatesTokenCount: 1_000, thoughtsTokenCount: 0, totalTokenCount: 11_000 } }] },
  });

  // Run 2: model-missing
  makeAttempt('2-1', 'pay-as-you-go', {
    type: 'result', session: 's-2-1', finished: true,
    billingUsage: { version: 1, provider: 'acp', rows: [], hubUsage: { input: 5_000, output: 500 } },
  });

  // Run 3: duplicate alias-unpriced (same alias as Run 1)
  makeAttempt('3-1', 'pay-as-you-go', {
    type: 'result', session: 's-3-1', finished: true,
    billingUsage: { version: 1, provider: 'google', rows: [{ model: 'gemini-4-neon-unknown', usage: { promptTokenCount: 8_000, cachedContentTokenCount: 0, candidatesTokenCount: 800, thoughtsTokenCount: 0, totalTokenCount: 8_800 } }] },
  });

  const single = runBilling({ root, homeDir: emptyHome, runId: 1, attempts: 2 });
  assert.deepEqual(single.billing, { priced: 1, unavailable: 1 }, 'runBilling keeps enumerable billing keys backwards compatible');
  assert.equal(single.unpricedReason, 'alias-unpriced');
  assert.equal(single.unpricedModel, 'gemini-4-neon-unknown');
  assert.deepEqual(JSON.parse(JSON.stringify(single.billing)), {
    priced: 1,
    unavailable: 1,
    unpricedReasons: ['模型别名 gemini-4-neon-unknown 无官价'],
  });
  assert.match(billingLabel(single), /官价估算 \$0\.25.*1 轮无法估算（模型别名 gemini-4-neon-unknown 无官价），实际更高/);

  const now = new Date().toISOString();
  const runs = [1, 2, 3].map(id => ({ id, rule: 'r', state: 'done', finishedAt: now, claimedAt: now, usage: null }));
  const projected = attachOfficialCostToRuns({ root, homeDir: emptyHome, runs });

  // 总览今日（经 HTTP JSON 序列化与反序列化）
  const spending = JSON.parse(JSON.stringify(summarizeTodaySpending({ runs: projected }, projected)));
  const overview = buildOverview({ available: { state: true }, state: { spending } });
  const webOverview = formatCost(spending.today);
  assert.equal(webOverview, '官价估算 $0.25 · 3 轮无法估算（模型别名 gemini-4-neon-unknown 无官价、缺少模型证据），实际更高');
  assert.ok(overview.usage.includes(webOverview), overview.usage);

  // 项目今日
  const proj = JSON.parse(JSON.stringify(aggregateProjectUsage({ state: { runs: projected }, rules: [{ name: 'r', cwd: '/proj' }] })));
  const expectedPhrase = '官价估算 $0.25 · 3 轮无法估算（模型别名 gemini-4-neon-unknown 无官价、缺少模型证据），实际更高';
  assert.ok(webSections.projectUsageText('项目今日', proj.projects[0].today).includes(expectedPhrase));
  assert.ok(mobileDag.projectUsageText('项目今日', proj.projects[0].today).includes(expectedPhrase));

  // DAG 节点与已归档
  const nodeRuns = attachOfficialCostToNodeRuns({
    root,
    homeDir: emptyHome,
    nodeRuns: projected.map((r, i) => ({ runId: `nr-${i + 1}`, nodeId: `n${i + 1}`, role: 'dev', status: 'done', hub: { hubRun: r.id }, usage: null })),
  });
  const serializedNodeRuns = JSON.parse(JSON.stringify(nodeRuns));
  assert.ok(webDag.formatUsage(webDag.sumUsage(serializedNodeRuns)).includes(expectedPhrase));
  assert.ok(mobileDag.formatUsage(mobileDag.sumUsage(serializedNodeRuns)).includes(expectedPhrase));
  const archiveUsage = JSON.parse(JSON.stringify(sumRunUsage(nodeRuns)));
  assert.ok(archiveUsageLabel(archiveUsage).includes(expectedPhrase));
  assert.ok(mobileDag.archiveUsageText(archiveUsage).includes(expectedPhrase));

  // 单轮展示（网页 vs App）
  const serializedRun1 = JSON.parse(JSON.stringify(projected[0]));
  assert.equal(webSections.billingText(serializedRun1), mobileBillingText(serializedRun1));
  assert.match(webSections.billingText(serializedRun1), /1 轮无法估算（模型别名 gemini-4-neon-unknown 无官价），实际更高/);
});

test('Web, App, Mac and dag-runtime final report share identical unpriced reason phrasing', async () => {
  // 1) Mac desktop serves the exact same mobile/src/core/billing.mjs asset over nomoto://console/
  const deviceView = createDeviceView({
    bindingStore: { getConsole: () => ({ id: 'c1', url: 'http://127.0.0.1:50761' }), getDeviceToken: () => 'tok' },
    consoleId: 'c1',
    canAccess: () => true,
  });
  const macBillingRes = await deviceView(new Request(`${DEVICE_VIEW}mobile/src/core/billing.mjs`));
  assert.equal(macBillingRes.status, 200);
  const macBillingSrc = await macBillingRes.text();
  assert.match(macBillingSrc, /轮无法估算/);
  assert.match(macBillingSrc, /formatUnpricedReason/);

  // 2) Web, App, Mac same input -> same label
  const input = {
    officialCost: { amount: 0.25 },
    billing: { priced: 1, unavailable: 2, unpricedReasons: ['模型别名 X 无官价', '缺少模型证据'] },
  };
  const webText = webSections.billingText({ usage: input });
  const appText = mobileBillingText({ usage: input });
  const sharedText = billingLabel(input);
  assert.equal(webText, appText);
  assert.equal(webText, sharedText);
  assert.equal(sharedText, '官价估算 $0.25 · 2 轮无法估算（模型别名 X 无官价、缺少模型证据），实际更高');

  // 3) dag-runtime final report uses the same reason phrasing (including unknown reason)
  const report = collectFinalReportData({
    rootRun: { runId: 'root-1', planId: 'p', nodes: [{ id: 'n1' }, { id: 'n2' }, { id: 'n3' }], publish: { nodes: {} } },
    nodeRuns: [
      { runId: 'r1', nodeId: 'n1', role: 'dev', status: 'done', hub: { hubRun: 1 }, usage: { input: 1000, output: 100, officialCost: { amount: 0.25 }, billing: { priced: 1 } } },
      { runId: 'r2', nodeId: 'n2', role: 'dev', status: 'done', hub: { hubRun: 2 }, usage: { input: 500, output: 50, billing: { unavailable: 1 }, unpricedReason: 'alias-unpriced', unpricedModel: 'X' } },
      { runId: 'r3', nodeId: 'n3', role: 'dev', status: 'done', hub: { hubRun: 3 }, usage: { input: 500, output: 50, billing: { unavailable: 1 }, unpricedReason: 'model-missing' } },
      { runId: 'r4', nodeId: 'n3', role: 'review', status: 'done', hub: { hubRun: 4 }, usage: { input: 500, output: 50, billing: { unavailable: 1 }, unpricedReason: 'weird-unknown' } },
    ],
  });
  const expectedReasons = collectUnpricedReasons({
    billing: {
      unpricedReasons: [
        formatUnpricedReason('alias-unpriced', 'X'),
        formatUnpricedReason('model-missing'),
        formatUnpricedReason('weird-unknown'),
      ],
    },
  }).join('、');
  assert.equal(expectedReasons, '模型别名 X 无官价、缺少模型证据、原因未知');
  assert.ok(report.usageText.includes(expectedReasons), report.usageText);
});

test('chain-usage ledger reload preserves other runs unpricedReasons on recalculation and reclaims resolved reasons', async t => {
  const prevTtl = process.env.CHAIN_USAGE_TTL_MS;
  process.env.CHAIN_USAGE_TTL_MS = '0';
  const root = mkdtempSync(path.join(tmpdir(), 'billing-label-ledger-'));
  const now = new Date().toISOString();
  const runs = [
    { id: 1, rule: 'r', agent: 'a1', state: 'done', attempts: 1, claimedAt: now, finishedAt: now, usage: null, events: [] },
    { id: 2, rule: 'r', agent: 'a1', state: 'done', attempts: 1, claimedAt: now, finishedAt: now, usage: null, events: [] },
  ];
  const hub = await fakeHub((req, res) => {
    json(res, { runs, hasMore: false, nextBefore: null });
  });
  t.after(async () => {
    if (prevTtl === undefined) delete process.env.CHAIN_USAGE_TTL_MS;
    else process.env.CHAIN_USAGE_TTL_MS = prevTtl;
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const writeAttempt = (name, stdoutObj) => {
    const dir = path.join(root, 'worker', 'runs', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'antigravity', mode: 'pay-as-you-go' }));
    writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify(stdoutObj));
  };

  // Run 1: alias-unpriced (X); Run 2: model-missing
  writeAttempt('1-1', {
    type: 'result', session: 's-1-1', finished: true,
    billingUsage: { version: 1, provider: 'google', rows: [{ model: 'X', usage: { promptTokenCount: 10_000, cachedContentTokenCount: 0, candidatesTokenCount: 1_000, thoughtsTokenCount: 0, totalTokenCount: 11_000 } }] },
  });
  writeAttempt('2-1', {
    type: 'result', session: 's-2-1', finished: true,
    billingUsage: { version: 1, provider: 'acp', rows: [], hubUsage: { input: 5_000, output: 500 } },
  });

  const rules = [{ name: 'r', cwd: '/proj' }];
  const scanFresh = () => refreshUsage({
    config: { hubUrl: hub.url, ownerKey: 'k', root, usageRuns: async (after, limit) => runs.filter(run => run.id > after).sort((a, b) => a.id - b.id).slice(0, limit) },
    rules,
    chains: [],
    ttlMs: 0,
  });

  // 1) 首次扫描写入 chain-usage.json 台账
  const first = await scanFresh();
  assert.equal(billingLabel(first.byRule.get('r')), '2 轮无法估算（模型别名 X 无官价、缺少模型证据）');

  // 2) 从台账 JSON 读回后重算 Run 2（模拟 metadata 变化触发 recordBilling 减扣重加）
  runs[1] = { ...runs[1], agent: 'a2' };
  const afterRecalc = await scanFresh();
  assert.equal(
    billingLabel(afterRecalc.byRule.get('r')),
    '2 轮无法估算（模型别名 X 无官价、缺少模型证据）',
    '重算 Run 2 后不得破坏 Run 1 的原因（不得退化成「缺用量记录」）',
  );

  // 3) 台账读回后 Run 2 补全为可估价：必须收回 Run 2 的旧原因「缺少模型证据」
  writeAttempt('2-1', {
    type: 'result', session: 's-2-1', finished: true,
    billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }] },
  });
  const afterRun2Priced = await scanFresh();
  assert.equal(
    billingLabel(afterRun2Priced.byRule.get('r')),
    '官价估算 $0.25 · 1 轮无法估算（模型别名 X 无官价），实际更高',
    'Run 2 转为可估价后须收回其旧原因「缺少模型证据」',
  );

  // 4) Run 1 也转为可估价：unavailable 归零且不残留 unpricedReasons
  writeAttempt('1-1', {
    type: 'result', session: 's-1-1', finished: true,
    billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100_000, cached_input_tokens: 25_000, cache_write_input_tokens: 0, output_tokens: 10_000 } }] },
  });
  const afterAllPriced = await scanFresh();
  assert.deepEqual(afterAllPriced.byRule.get('r').billing, { priced: 2 });
  assert.equal(billingLabel(afterAllPriced.byRule.get('r')), '官价估算 $0.51');
});
