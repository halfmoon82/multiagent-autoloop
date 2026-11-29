// 总览项目进度接入 DAG run（N2）：指针=进度位置（对齐内圈弧填充末端）、并行活跃节点各自弧+指针、
// DAG 来源行（来源标签/降级标注/渲染安全）。用最小 fake DOM 驱动真实 public/ 代码，不依赖浏览器。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, textOf, walk } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const pv = await import('../public/progress-view.mjs');
const { buildDagProgressView } = await import('../src/overview-progress.mjs');

const CENTER = 140;
const norm = deg => ((deg % 360) + 360) % 360;
const pointerAngle = el => {
  const [, x, y] = /^M ([\d.-]+) ([\d.-]+)/.exec(el.attrs.d);
  return norm(Math.atan2(Number(y) - CENTER, Number(x) - CENTER) * 180 / Math.PI);
};

function node(id, kind, extra = {}) {
  return { id, title: id, status: { kind, label: kind, icon: '●' }, color: '#2f8d76', groupOrder: 1, summary: '', agent: '未上报', model: '未上报', usageText: '未上报', ...extra };
}
const view = nodes => ({ key: 'k', kind: 'serial', title: 'demo', percent: 0, segmentNote: '', nodes, extra: {} });

test('指针落在内圈弧填充末端，而不是扇区中线（串行：自报 percent）', () => {
  const nodes = [node('a', 'done', { percent: 100 }), node('b', 'active', { percent: 25 }), node('c', 'pending')];
  const pointers = byClass(pv.progressRing(view(nodes)), 'ring-pointer');
  assert.equal(pointers.length, 1);
  const step = 360 / 3;
  const expected = norm(-90 + (1 + 0.25) * step);
  assert.ok(Math.abs(pointerAngle(pointers[0]) - expected) < 0.5, `指针角度 ${pointerAngle(pointers[0])} 应对齐填充末端 ${expected}`);
  assert.ok(Math.abs(pointerAngle(pointers[0]) - norm(-90 + 1.5 * step)) > 5, '不再停在扇区中线');
});

test('无自报 percent 时指针对齐状态完成度档的填充末端（DAG 推导值）', () => {
  const nodes = [node('a', 'active'), node('b', 'pending')];
  const [pointer] = byClass(pv.progressRing(view(nodes)), 'ring-pointer');
  const { value } = pv.nodeInnerProgress(nodes[0]);
  assert.ok(value > 0 && value < 1);
  assert.ok(Math.abs(pointerAngle(pointer) - norm(-90 + value * 180)) < 0.5);
});

test('并行活跃节点：各自内圈弧填充 + 各自一枚指针，且指向各自填充末端', () => {
  const nodes = [node('a', 'done'), node('b', 'active', { percent: 40 }), node('c', 'review', { percent: 80 }), node('d', 'pending')];
  const ring = pv.progressRing(view(nodes));
  const pointers = byClass(ring, 'ring-pointer');
  assert.equal(pointers.length, 2, '两个并行在途节点两枚指针');
  const angles = pointers.map(pointerAngle);
  assert.ok(Math.abs(angles[0] - norm(-90 + (1 + 0.4) * 90)) < 0.5);
  assert.ok(Math.abs(angles[1] - norm(-90 + (2 + 0.8) * 90)) < 0.5);
  assert.equal(byClass(ring, 'ring-inner-fill').length, 4, '每节点一段内圈弧');
});

test('无活跃节点不画指针', () => {
  assert.equal(byClass(pv.progressRing(view([node('a', 'done'), node('b', 'pending')])), 'ring-pointer').length, 0);
});

const RUN = {
  runId: 'dagrun-1', planId: 'plan-x', project: '/work/demo', status: 'claimed', createdAt: '2026-11-29T00:00:00Z',
  nodes: [
    { id: 'n1', title: '甲', depends_on: [], contract: { output: '产出甲' } },
    { id: 'n2', title: '乙', depends_on: ['n1'], contract: { output: '产出乙' } },
    { id: 'n3', title: '丙', depends_on: ['n1'], contract: { output: '产出丙' } },
  ],
  publish: { nodes: { n1: { state: 'accepted' }, n2: { state: 'dev', slot: 1 }, n3: { state: 'review', slot: 2 } } },
};

test('dagRunOverviewView：服务端白名单 view → 总览 view；缺失字段如实标注，不编造节点内进度', () => {
  const v = pv.dagRunOverviewView(buildDagProgressView(RUN));
  assert.equal(v.kind, 'dag');
  assert.equal(v.nodes.length, 3);
  for (const n of v.nodes) {
    assert.equal(n.agent, '未上报');
    assert.match(n.usageText, /未上报/);
    assert.ok(!Number.isFinite(n.percent), 'DAG 节点没有实测节点内进度');
    assert.equal(pv.nodeInnerProgress(n).reported, false);
  }
  const ring = pv.progressRing(v);
  assert.equal(byClass(ring, 'ring-pointer').length, 2, '并行双指针');
  assert.match(byClass(ring, 'ring-seg')[1].attrs['aria-label'], /完成度档/);
});

test('renderDagProgressRow：来源标签 DAG，复用总览环；上游文本只走 textContent', () => {
  const server = buildDagProgressView({ ...RUN, nodes: RUN.nodes.map((n, i) => (i === 1 ? { ...n, title: '<img src=x onerror=alert(1)>' } : n)) });
  const row = pv.renderDagProgressRow(server);
  assert.equal(row.dataset.dagRun, 'dagrun-1');
  assert.equal(byClass(row, 'overview-ring').length, 1, '复用 progressRing');
  assert.ok(textOf(row).includes('DAG'), '来源标签');
  assert.ok(!walk(row).some(n => n.tag === 'img'), '不生成 img 元素');
});

test('dagProgressNotice：DAG 数据缺失/降级/损坏如实说明，正常无提示', () => {
  assert.equal(pv.dagProgressNotice({ degraded: false, skipped: 0 }), '');
  assert.equal(pv.dagProgressNotice(undefined), '');
  assert.match(pv.dagProgressNotice({ degraded: true, reason: 'DAG 运行目录缺失或不可读' }), /仅显示串行链.*DAG 运行目录缺失或不可读/);
  assert.match(pv.dagProgressNotice({ degraded: false, skipped: 2 }), /2 个 DAG 运行文件无法读取/);
});
