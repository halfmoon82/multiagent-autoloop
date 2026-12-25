// #713：已回答（decided）决策卡的收口——DAG 生命周期联动结案 + 孤儿 decided 卡巡检 + 网页端渲染修复。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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

// 2026-12-22 卡死复盘回归：快照超期/缺失只回旧快照或报错等待，绝不直打 /v1/state，也无同进程免冷却豁免。
test('readHubSnapshotState：超期磁盘快照直接沿用并写日志，即使残留 :1 戳记也不直读中台', async t => {
  const { readHubSnapshotState } = await import('../src/card-closeout.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'hub-snap-reader-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'state'), { recursive: true });
  const snapFile = path.join(root, 'state', 'hub-snapshot.json');
  const now = Date.now();
  writeFileSync(snapFile, JSON.stringify({ state: { seq: 7, cards: [{ id: 1 }] }, fetchedAt: now, generation: 1 }), { mode: 0o600 });

  let hits = 0;
  const logs = [];
  const hub = async () => { hits += 1; return { seq: 99 }; };
  const config = { root, hubUrl: 'http://127.0.0.1:9', ownerKey: 'k' };
  assert.equal((await readHubSnapshotState(config, { hub, log: line => logs.push(line) })).seq, 7);
  assert.equal(hits, 0);

  writeFileSync(snapFile, JSON.stringify({ state: { seq: 7 }, fetchedAt: now - 400_000, generation: 1 }), { mode: 0o600 });
  // 复刻线上 17:33 事故现场的残留戳记：同 PID + :1 曾让 60 秒冷却失效
  writeFileSync(path.join(root, 'state', 'hub-snapshot-fallback.stamp'), `${process.pid}:1`, { mode: 0o600 });
  for (let i = 0; i < 8; i += 1) {
    const out = await readHubSnapshotState(config, { hub, log: line => logs.push(line) });
    assert.equal(out.seq, 7, '超期快照必须继续提供旧数据');
  }
  assert.equal(hits, 0, '超期与同进程戳记都绝不能触发 /v1/state 直读');
  assert.ok(logs.some(line => /不直读中台/.test(line)), `超期须写明沿用旧快照：${logs.join(' | ')}`);
});

test('readHubSnapshotState：冷启动完全无快照时跨进程 60 秒限频仍生效（不被 :1 豁免逻辑误伤）', async t => {
  const { readHubSnapshotState } = await import('../src/card-closeout.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'hub-snap-missing-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { execFileSync } = await import('node:child_process');
  const childScript = `
    import { readHubSnapshotState } from './src/card-closeout.mjs';
    import { writeFileSync } from 'node:fs';
    const marker = process.argv[1];
    const hub = async () => { writeFileSync(marker, (process.env.ADD || '')); return { seq: 99 }; };
    try {
      const out = await readHubSnapshotState({ root: process.argv[2] }, { hub, log: () => {} });
      console.log('read:' + out.seq);
    } catch (e) { console.log('blocked:' + e.message); }
  `;
  const marker = path.join(root, 'hit-marker');
  const runChild = () => execFileSync(process.execPath, ['--input-type=module', '-e', childScript, marker, root], { cwd: process.cwd(), encoding: 'utf8' }).trim();
  assert.equal(runChild(), 'read:99');
  const second = runChild();
  assert.ok(second.startsWith('blocked:中台磁盘快照尚未生成'), `第二个独立进程须被限频拦住：${second}`);
  assert.equal(readFileSync(marker, 'utf8'), '', '第二个独立进程没有真正调用 Hub');
});

test('readHubSnapshotState：进程内优先读注入的内存快照；HUB_SNAPSHOT_ENABLED=0 回退直读', async t => {
  const { readHubSnapshotState } = await import('../src/card-closeout.mjs');
  let direct = 0;
  const hub = async () => { direct += 1; return { seq: 'direct' }; };
  const config = {
    hubUrl: 'http://127.0.0.1:9',
    ownerKey: 'k',
    hubSnapshot: { readSnapshot: async () => ({ state: { seq: 'memory' } }) },
  };
  assert.equal((await readHubSnapshotState(config, { hub })).seq, 'memory');
  assert.equal(direct, 0);

  const prev = process.env.HUB_SNAPSHOT_ENABLED;
  process.env.HUB_SNAPSHOT_ENABLED = '0';
  t.after(() => { if (prev === undefined) delete process.env.HUB_SNAPSHOT_ENABLED; else process.env.HUB_SNAPSHOT_ENABLED = prev; });
  assert.equal((await readHubSnapshotState(config, { hub })).seq, 'direct');
  assert.equal(direct, 1, 'HUB_SNAPSHOT_ENABLED=0 时不读快照，保持回退路径');
});

test('createCardCloseoutSweeper：读快照发现孤儿 decided 卡并经 Hub 写接口结案', async () => {
  const { createCardCloseoutSweeper } = await import('../src/card-closeout.mjs');
  const now = Date.now();
  const state = {
    cards: [{ id: 9, state: 'decided', decided_at: new Date(now - 3600_000).toISOString(), answer_event: 500 }],
    runs: [{ id: 88, state: 'done', events: [{ id: 500 }] }],
  };
  const writes = [];
  const sweeper = createCardCloseoutSweeper({
    config: { root: '/nonexistent-snapshot-root' },
    hub: async (_cfg, url, opts = {}) => {
      if (opts.method === 'POST') { writes.push([url, opts.body]); return { ok: true }; }
      return state;
    },
    fetchState: async () => state,
    log: () => {},
  });
  await sweeper.tick();
  assert.equal(writes.length, 1);
  assert.match(writes[0][0], /^\/v1\/cards\/9\/resolve$/);
});
