// 移动端总览 DAG 进度（app-overview-dag-progress）：指针 = 内圈弧填充末端、并行节点各自指针、
// 聚合 API（serial-progress.dagRuns）接入为 DAG 环、点扇区切换详情、缺失降级。先写测试（RED）后实现。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, byAttr, textOf, walk } from './mobile-dag-ring-fake-dom.test.mjs';
import * as ring from '../mobile/src/features/dag-ring/index.mjs';

installFakeDom();
const core = await import('../mobile/app/www/pages/core.mjs');

const PROJECT = '/work/demo';
const aggNode = (id, wave, kind, label, extra = {}) => ({
  id, title: `节点${id}`, state: kind, status: { kind, label }, wave, groupOrder: wave, group: `第 ${wave} 波`,
  dependsOn: [], slot: null, branch: '', prUrl: '', summary: `摘要${id}`, percent: 0, color: 'hsl(168, 52%, 50%)', ...extra,
});
const aggView = (nodes, over = {}) => ({
  key: 'dag:run-agg', kind: 'dag', id: 'run-agg', runId: 'run-agg', project: PROJECT, planId: 'plan-agg', title: 'demo',
  subtitle: 'plan-agg · 4 个节点 · 第 2/2 波', percent: 40, status: { kind: 'active', label: '进行中' }, nodes,
  groups: [], createdAt: '2026-11-29T06:00:00.000Z', updatedAt: null,
  extra: { current: null, currentWave: 2, totalWaves: 2, nodeCount: nodes.length, doneCount: 1 }, ...over,
});
const NODES = [
  aggNode('a', 1, 'done', '已完成', { percent: 100 }),
  aggNode('b', 2, 'active', '进行中'),
  aggNode('c', 2, 'active', '进行中'),
  aggNode('d', 2, 'pending', '未开始'),
];
const snapshot = (dagRuns, over = {}) => ({
  available: { 'serial-progress': true, 'dag-runs': true, archive: true },
  errors: {}, state: { lines: [], cards: [], runs: [] }, rules: { rules: [], models: {}, agents: [] },
  dagRuns: [], serial: { chains: [], dagRuns, dagRunsMeta: { skipped: 0, degraded: false, reason: null } },
  archive: [], ...over,
});

test('聚合 DAG view（serial-progress.dagRuns）接入为 DAG 环卡片：扇区=节点、波次色、并行节点各自指针', () => {
  const view = ring.buildProjectProgress(snapshot([aggView(NODES)]));
  const card = view.cards.find(item => item.kind === 'dag');
  assert.ok(card, '聚合 DAG run 出现在总览环卡片里');
  assert.equal(card.runId, 'run-agg');
  assert.equal(card.badge, '并行 DAG');
  assert.deepEqual(card.nodes.map(node => node.id), ['a', 'b', 'c', 'd']);
  const el = core.buildProjectRingCard(card, { defaultId: card.defaultId });
  assert.equal(byClass(el, 'ring-seg').length, 4);
  assert.equal(byClass(el, 'ring-pointer').length, 2, '两个并行活跃节点各自一个指针');
  assert.equal(byClass(el, 'ring-inner-fill').length, 4, '每个节点各自内圈弧');
});

test('dag-runs 与聚合重复的 run 只出一张卡（以既有 mobileSummary 为准）', () => {
  const snap = snapshot([aggView(NODES)], {
    dagRuns: [{ runId: 'run-agg', status: 'running', project: PROJECT, planId: 'plan-agg', mobileSummary: {
      runId: 'run-agg', status: 'running', project: PROJECT, planId: 'plan-agg',
      ring: { ring: { percent: 10 }, summary: { totalWaves: 1, currentWave: 1 }, nodes: [{ id: 'x', title: 'X', statusKind: 'active', statusLabel: '进行中', wave: 1 }] },
    } }],
  });
  const cards = ring.buildProjectProgress(snap).cards.filter(item => item.kind === 'dag');
  assert.equal(cards.length, 1);
  assert.deepEqual(cards[0].nodes.map(node => node.id), ['x']);
});

test('已完成/已取消的聚合 run 不进活跃环；缺失或降级时只剩串行链、不报错', () => {
  const done = aggView(NODES, { status: { kind: 'done', label: '已完成' } });
  assert.equal(ring.buildProjectProgress(snapshot([done])).cards.filter(c => c.kind === 'dag').length, 0);
  const cancelled = aggView(NODES, { status: { kind: 'pending', label: '已取消' } });
  assert.equal(ring.buildProjectProgress(snapshot([cancelled])).cards.filter(c => c.kind === 'dag').length, 0);
  const missing = snapshot(undefined);
  delete missing.serial.dagRuns;
  assert.doesNotThrow(() => ring.buildProjectProgress(missing));
  assert.equal(ring.buildProjectProgress(missing).cards.filter(c => c.kind === 'dag').length, 0);
  assert.doesNotThrow(() => ring.buildProjectProgress(snapshot([null, 'x', { nodes: 'bad' }, aggView([])])));
});

test('指针 = 内圈弧填充末端：位置随节点内进度移动，不再固定在扇区中线', () => {
  const nodes = [
    { id: 'a', title: 'A', status: { kind: 'active', label: '进行中' }, color: 'hsl(168, 52%, 50%)', completion: 0.5, percent: 25 },
    { id: 'b', title: 'B', status: { kind: 'active', label: '进行中' }, color: 'hsl(168, 52%, 50%)', completion: 0.5, percent: 75 },
    { id: 'c', title: 'C', status: { kind: 'done', label: '已完成' }, color: 'hsl(168, 52%, 30%)', completion: 1, percent: 100 },
    { id: 'd', title: 'D', status: { kind: 'pending', label: '未开始' }, color: 'hsl(168, 52%, 70%)', completion: 0, percent: null },
  ];
  const el = core.buildProgressRing({ title: 't', percent: 50, nodes });
  const pointers = byClass(el, 'ring-pointer');
  assert.equal(pointers.length, 2);
  assert.deepEqual(pointers.map(p => p.attrs['data-ring-pointer']), ['a', 'b']);
  const frac = pointers.map(p => Number(p.attrs['data-ring-pointer-at']));
  // 总环 4 节点：节点 a 扇区 [0,0.25)，填充 25% → 末端 0.0625；节点 b 扇区 [0.25,0.5)，75% → 0.4375
  assert.ok(Math.abs(frac[0] - 0.0625) < 1e-6, `a 指针位置 ${frac[0]}`);
  assert.ok(Math.abs(frac[1] - 0.4375) < 1e-6, `b 指针位置 ${frac[1]}`);
  assert.equal(core.ringPointerFraction(1, 4, { value: 0.75 }), 0.4375);
  assert.equal(core.ringPointerFraction(0, 4, { value: 5 }), 0.25, '超界进度夹到扇区末端');
});

test('点扇区切换节点详情；详情用 textContent 渲染（不拼 HTML）', () => {
  const view = ring.buildProjectProgress(snapshot([aggView(NODES.map((n, i) => (i === 3 ? { ...n, title: '<img src=x onerror=1>' } : n)))]));
  const card = view.cards.find(item => item.kind === 'dag');
  let picked = '';
  const el = core.buildProjectRingCard(card, { defaultId: card.defaultId, onPick: id => { picked = id; } });
  const seg = byClass(el, 'ring-seg').find(s => s.attrs['data-ring-node'] === 'd');
  seg.click();
  assert.equal(picked, 'd');
  const el2 = core.buildProjectRingCard(card, { selectedId: 'd', defaultId: card.defaultId });
  const head = textOf(byClass(el2, 'pring-node-head')[0]);
  assert.ok(head.includes('<img src=x onerror=1>'), '原样当文本显示');
  assert.ok(!walk(el2).some(n => n.tag === 'img'), '没有生成 img 元素');
  assert.equal(byAttr(el2, 'data-ring-detail')[0].attrs['data-ring-detail'], 'd');
});
