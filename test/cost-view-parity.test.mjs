import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { attachOfficialCostToRuns, attachOfficialCostToNodeRuns } from '../src/official-cost.mjs';
import { sumRunUsage } from '../src/archive-usage.mjs';
import { aggregateProjectUsage } from '../src/project-usage.mjs';
import { buildOverview } from '../mobile/src/core/pages.mjs';
import * as web from '../public/status-sections.mjs';
import * as dag from '../public/dag-model.mjs';
import * as mobile from '../mobile/src/features/dag-ring/usage.mjs';
import { billingText, archiveUsageLabel } from '../mobile/src/core/contract.mjs';
import { formatCost } from '../public/format.mjs';

const counts = { subscription: 1, priced: 1, unavailable: 1, unknown: 1 };
function attempt(root, name, mode) {
  const dir = path.join(root, 'worker', 'runs', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode }));
  return dir;
}
test('immutable attempt evidence determines four states, raw cost and retry coverage', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'cost-view-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  attempt(root, '1-1', 'subscription');
  const paid = attempt(root, '2-1', 'pay-as-you-go');
  writeFileSync(path.join(paid, 'stdout-1.log'), JSON.stringify({ type: 'result', billingUsage: { version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100000, cached_input_tokens: 25000, cache_write_input_tokens: 0, output_tokens: 10000 } }] } }));
  attempt(root, '3-1', 'pay-as-you-go');
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ billingByPlatform: { codex: 'subscription' } }));
  const runs = [1, 2, 3, 4].map(id => ({ id, rule: 'r', state: 'done', finishedAt: new Date().toISOString(), usage: { cost: 2 } }));
  const project = () => attachOfficialCostToRuns({ root, runs });
  const projected = project();
  assert.deepEqual(projected.map(r => r.usage.billing), Object.keys(counts).map(key => ({ [key]: 1 })));
  assert.equal(projected[1].usage.officialCost.amount, 0.2525);
  for (const format of [web.billingText, billingText]) {
    const labels = projected.map(r => format(r));
    assert.match(labels[0], /套餐用量/);
    assert.match(labels[1], /openai-standard-api.*2026-12-09/);
    assert.match(labels[2], /1 轮无法估算（缺用量记录），实际更高/);
    assert.match(labels[3], /计费方式未确定/);
    for (const i of [0, 2, 3]) assert.doesNotMatch(labels[i], /官价估算/);
  }
  assert.deepEqual(projected.map(r => r.usage.cost), [2, 2, 2, 2]);
  const nodes = attachOfficialCostToNodeRuns({ root, nodeRuns: runs.map(r => ({ hub: { hubRun: r.id }, usage: r.usage, status: 'done' })) });
  assert.deepEqual(nodes.map(r => r.usage), projected.map(r => r.usage));
  assert.deepEqual(sumRunUsage(nodes).billing, counts);
  assert.equal(sumRunUsage(nodes).cost, 8);
  assert.deepEqual(aggregateProjectUsage({ state: { runs: projected }, rules: [{ name: 'r', cwd: '/p' }] }).projects[0].today.billing, counts);
  attempt(root, '2-2', 'subscription');
  assert.deepEqual(project()[1].usage.billing, { priced: 1, subscription: 1 });
  writeFileSync(path.join(paid, 'billing-snapshot-invalid'), '');
  const withdrawn = project()[1].usage;
  assert.equal(withdrawn.officialCost, undefined);
  assert.deepEqual(withdrawn.billing, { unknown: 1, subscription: 1 });
  // Hub creates an attempt directory even for command-only scans.
  mkdirSync(path.join(root, 'worker', 'runs', '5-1'), { recursive: true });
  const [scan] = attachOfficialCostToRuns({ root, runs: [{ id: 5, state: 'done', agent: 'scan', usage: { input: 0, cost: 0 } }], noModelAgents: new Set(['scan']) });
  assert.equal(scan.usageNoModel, true);
  assert.equal(scan.usage.billing, undefined);
  assert.equal(scan.usage.cost, 0);
  assert.equal(attachOfficialCostToNodeRuns({ root, nodeRuns: [{ hub: { hubRun: 5 }, usageNoModel: true }] })[0].usage, undefined);
});

test('Web and App distinguish all four states in existing run, project, overview, DAG and archive labels', () => {
  const usage = { cost: 8, officialCost: { amount: 0.25 }, billing: counts };
  const totals = { ...usage, officialCost: 0.25, rounds: 4, reported: true };
  const overview = buildOverview({ available: { state: true }, state: { spending: { today: totals } } });
  for (const label of [overview.usage, web.billingText({ usage }), billingText({ usage }), formatCost(totals),
    web.projectUsageText('项目今日', totals), mobile.projectUsageText('项目累计', totals),
    dag.formatUsage(dag.sumUsage([{ usage }])), mobile.formatUsage(mobile.sumUsage([{ usage }])),
    mobile.chainUsageText(totals), mobile.archiveUsageText(totals), archiveUsageLabel(totals)]) {
    for (const phrase of ['套餐用量', '官价估算 $0.25', '1 轮无法估算（缺用量记录），实际更高', '计费方式未确定', '$8.00']) assert.ok(label.includes(phrase), label);
  }
  const pricedWithAlias = { officialCost: { amount: 0.25 }, billing: { priced: 1, unavailable: 1 }, unpricedReason: 'alias-unpriced', unpricedModel: 'X' };
  assert.equal(web.billingText({ usage: pricedWithAlias }), '官价估算 $0.25 · 1 轮无法估算（模型别名 X 无官价），实际更高');
  assert.equal(billingText({ usage: pricedWithAlias }), '官价估算 $0.25 · 1 轮无法估算（模型别名 X 无官价），实际更高');
  const twoNoReason = { billing: { unavailable: 2 } };
  assert.equal(web.billingText({ usage: twoNoReason }), '2 轮无法估算（缺用量记录）');
  assert.equal(billingText({ usage: twoNoReason }), '2 轮无法估算（缺用量记录）');
});
