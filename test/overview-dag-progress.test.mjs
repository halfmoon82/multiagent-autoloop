// 总览进度环：指针=进度位置（对齐内圈弧填充末端）、并行活跃节点各自弧+指针。
// 用最小 fake DOM 驱动真实 public/ 代码，不依赖浏览器。
// （2026-11-30 主人定：总览 DAG 唯一渲染入口是 #dag-overview-list 的 renderDagOverview 卡，
//  serial-progress dagRuns 的 DAG 来源行已移除，对应视图函数与用例一并删除。）
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, textOf, walk } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const pv = await import('../public/progress-view.mjs');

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
