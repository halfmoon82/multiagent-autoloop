// #713：已回答（decided）决策卡的收口——DAG 生命周期联动结案 + 孤儿 decided 卡巡检 + 网页端渲染修复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkNode, setup } from './dag-fakes.mjs';
import { findOrphanDecidedCards } from '../src/card-closeout.mjs';

const fakeCards = list => {
  const resolved = [];
  return {
    resolved,
    async list() { return list; },
    async resolve(id, reason) { resolved.push([id, reason]); const card = list.find(c => c.id === id); if (card) card.state = 'done'; return {}; },
  };
};

async function accept(s, id) {
  s.claimAll(); s.receipt(id, 'dev', 'done'); await s.ctl.tick();
  s.claimAll(); s.receipt(id, 'review', 'accepted'); await s.ctl.tick();
}

test('节点验收合并后，同 lane 的 open/decided 残留卡自动结案；别的项目同名节点不受影响（#713）', async () => {
  const cards = fakeCards([
    { id: 254, state: 'decided', lane: 'dag-n1', rule: 'DAG·proj·dev·light', title: '范围太大要不要改开设计会话' },
    { id: 255, state: 'open', lane: 'dag-n1', rule: 'DAG·proj·dev·light' },
    { id: 256, state: 'open', lane: 'dag-n1', rule: 'DAG·other-proj·dev·light', project: '/other/proj' },
    { id: 257, state: 'done', lane: 'dag-n1', rule: 'DAG·proj·dev·light' },
  ]);
  const s = setup([mkNode('n1')], { cards });
  await s.ctl.tick();
  await accept(s, 'n1');
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'accepted');
  const ids = cards.resolved.map(([id]) => id);
  assert.ok(ids.includes(254), 'decided 残留卡必须结案');
  assert.ok(ids.includes(255), 'open 残留卡必须结案');
  assert.ok(!ids.includes(256), '其他项目的同名 lane 不得误关');
  assert.ok(!ids.includes(257), '已结案的不重复结案');
  assert.match(cards.resolved.find(([id]) => id === 254)[1], /验收|合并/);
  // 结案失败不阻断 DAG：下一轮 tick 重试（laneCardsClosed 未置位）。
});

test('dag.revive 接手节点时结案旧 attempt 的同 lane 卡片（#713）', async () => {
  const cards = fakeCards([{ id: 300, state: 'decided', lane: 'dag-n1', rule: 'DAG·proj·dev·light' }]);
  const s = setup([mkNode('n1')], { cards });
  await s.ctl.tick(); s.claimAll();
  s.receipt('n1', 'dev', 'waiting', { detail: { anchor: 'external-event', dueAt: new Date(s.clock.t + 3600_000).toISOString(), reason: '等外部窗口' } });
  await s.ctl.tick();
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'waiting');
  s.ctl.revive('n1', 'blocked-resolved', { evidence: '场外已交接' });
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cards.resolved.some(([id]) => id === 300), 'revive 必须结案旧卡');
});

test('卡片结案通道故障不阻断节点验收与复活（#713 fail-open）', async () => {
  const cards = { async list() { throw new Error('hub down'); }, async resolve() { throw new Error('hub down'); } };
  const s = setup([mkNode('n1')], { cards });
  await s.ctl.tick();
  await accept(s, 'n1');
  assert.equal(s.ctl.snapshot().nodes.n1.state, 'accepted', 'Hub 卡片通道故障不影响验收');
});

test('孤儿 decided 卡巡检：投递 run 全终态（取消/失败）且过宽限期 → 收口；在途投递与新生卡不动（#713）', () => {
  const now = Date.parse('2026-12-07T10:00:00Z');
  const state = {
    cards: [
      { id: 1, state: 'decided', decided_at: '2026-12-07T08:00:00Z', answer_event: 33891 },
      { id: 2, state: 'decided', decided_at: '2026-12-07T08:00:00Z', answer_event: 33892 },
      { id: 3, state: 'decided', decided_at: '2026-12-07T09:55:00Z', answer_event: 33893 },
      { id: 4, state: 'open', decided_at: null, answer_event: null },
      { id: 5, state: 'decided', decided_at: '2026-12-07T08:00:00Z', answer_event: 33894 },
    ],
    runs: [
      { id: 30759, state: 'cancelled', events: [{ id: 33891, subject: 'card.answered:1' }] },
      { id: 30760, state: 'claimed', events: [{ id: 33892, subject: 'card.answered:2' }] },
      { id: 30762, state: 'failed', events: [{ id: 33893, subject: 'card.answered:3' }] },
    ],
  };
  const orphans = findOrphanDecidedCards(state, { now });
  const ids = orphans.map(card => card.id);
  assert.deepEqual(ids, [1, 5], '取消投递（1）与投递 run 已翻出首页（5）的孤儿要收口；在途（2）、宽限期内（3）、open（4）不动');
});

test('网页端 decided 卡：选项下标映射文案、提供结案按钮（#713）', async () => {
  const makeNode = tag => ({
    tag, className: '', textContent: '', dataset: {}, children: [], attrs: {},
    append(...items) { this.children.push(...items); },
    appendChild(item) { this.children.push(item); return item; },
    setAttribute(name, value) { this.attrs[name] = value; }, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} },
  });
  const saved = globalThis.document;
  globalThis.document = { createElement: makeNode, createTextNode: text => ({ textContent: String(text) }) };
  try {
    const { renderCards } = await import('../public/views.mjs');
    const nodes = renderCards({ cards: [{ id: 254, state: 'decided', title: '要不要改开设计会话', options: ['方案A', '方案B'], choice: 0, rule: 'r', createdAt: '2026-12-07T00:31:00Z' }] });
    const flat = [];
    const walk = node => { flat.push(node); (node.children || []).forEach(walk); };
    nodes.forEach(walk);
    const texts = flat.map(node => String(node.textContent || ''));
    assert.ok(texts.some(text => text.includes('方案A')), `必须渲染选项文案而不是下标 0：${texts.join(' | ')}`);
    assert.ok(!texts.some(text => /已选择：0/.test(text)), '不得裸露数组下标');
    assert.ok(flat.some(node => node.dataset?.action === 'resolve'), 'decided 卡必须有人工结案逃生口');
  } finally { globalThis.document = saved; }
});
