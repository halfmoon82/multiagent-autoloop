// issue #452（主人 2026-12-01 真机反馈）：DAG 进度环「等待人工决策」（gated）节点也要有位置指针，
// 用与进行中可区分的眼神（空心 waiting 样式类），title 如实写「等待人工决策：<节点名>」；
// 无任何在途/等待位置时才不显示。移动端（pages/core.mjs）与网页版（public/progress-view.mjs）同口径。
// 纯 Node + 最小 DOM，不调用真实模型、不操作真实规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, walk } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const core = await import('../mobile/app/www/pages/core.mjs');
const ringFeature = await import('../mobile/src/features/dag-ring/index.mjs');
const webProgress = await import('../public/progress-view.mjs');
const { mobileDagSummaries } = await import('../src/dag-service.mjs');

// 三个节点：a 已合并、b 等待人工决策（gated）、c 开发中。
const RUN = {
  runId: 'dagrun-gated', nodeId: '__root__', project: '/work/console', planId: 'gated-plan', status: 'running',
  createdAt: '2026-12-01T09:00:00+08:00',
  authorizationSnapshot: { schema: 2, planDigest: 'b'.repeat(64), allowedActions: ['worktree'] },
  nodes: [
    { id: 'a', title: '设计稿', depends_on: [], contract: {} },
    { id: 'b', title: '核心实现', depends_on: ['a'], contract: {} },
    { id: 'c', title: '联调收尾', depends_on: ['a'], contract: {} },
  ],
  publish: { nodes: {
    a: { state: 'accepted', slot: 1, branch: 'feat/a', mergeCommit: 'abc' },
    b: { state: 'gated', gateReason: '尝试满 3 次仍失败', gatedRole: 'dev' },
    c: { state: 'dev', slot: 2, branch: 'feat/c' },
  } },
};
const withSummary = run => ({ ...run, mobileSummary: mobileDagSummaries([run], [])[0] });
const mobileView = () => ringFeature.buildDagRunRingView(withSummary(RUN));

const pointers = el => byClass(el, 'ring-pointer');
const tipOf = pointer => (walk(pointer).find(n => n.tag === 'title')?.textContent || '');

test('视图模型：DAG 环节点带出原始 state（gated 不丢），供指针判定', () => {
  const view = mobileView();
  const states = Object.fromEntries(view.nodes.map(node => [node.id, node.state]));
  assert.equal(states.b, 'gated', 'gated 节点原始状态必须透传到环节点');
  assert.equal(states.c, 'dev');
  // kind 仍与「阻塞」共用 blocked（配色/完成度口径不变），等待态靠 state 区分。
  assert.equal(view.nodes.find(node => node.id === 'b').status.kind, 'blocked');
});

test('聚合 DAG view（/api/serial-progress.dagRuns）同样带出 state', () => {
  const view = ringFeature.buildAggregatedDagRingView({
    runId: 'dagrun-agg', project: '/work/console', planId: 'p', percent: 40,
    nodes: [
      { id: 'x', title: '节点X', wave: 1, state: 'gated', status: { kind: 'blocked', label: '等待人工决策' } },
      { id: 'y', title: '节点Y', wave: 1, state: 'pending', status: { kind: 'pending', label: '未开始' } },
    ],
  });
  assert.equal(view.nodes.find(node => node.id === 'x').state, 'gated');
  assert.equal(ringFeature.ringPointerMode(view.nodes.find(node => node.id === 'x')), 'waiting');
  assert.equal(ringFeature.ringPointerMode(view.nodes.find(node => node.id === 'y')), null);
});

test('ringPointerMode：active/review/rework → active；gated → waiting；其余（含普通阻塞）无指针', () => {
  const mode = ringFeature.ringPointerMode;
  for (const kind of ['active', 'review', 'rework']) {
    assert.equal(mode({ status: { kind }, state: 'dev' }), 'active', kind);
  }
  assert.equal(mode({ status: { kind: 'blocked', label: '等待人工决策' }, state: 'gated' }), 'waiting');
  assert.equal(mode({ status: { kind: 'blocked', label: '阻塞' }, state: 'blocked' }), null, '普通阻塞不冒充等待决策');
  assert.equal(mode({ status: { kind: 'pending' }, state: 'pending' }), null);
  assert.equal(mode({ status: { kind: 'done' }, state: 'accepted' }), null);
  assert.equal(mode(null), null);
  // 指针措辞同源：等待态如实写「等待人工决策：<节点名>」，进行中带状态标签。
  const title = ringFeature.ringPointerTitle;
  assert.equal(title({ title: '核心实现', state: 'gated', status: { kind: 'blocked', label: '等待人工决策' } }), '等待人工决策：核心实现');
  assert.equal(title({ title: '联调收尾', state: 'dev', status: { kind: 'active', label: '开发中' } }), '进行中：联调收尾（开发中）');
});

test('移动端环渲染：gated 节点画 waiting 指针（空心样式类），title 如实写「等待人工决策：<节点名>」', () => {
  const el = core.buildProgressRing(mobileView());
  const all = pointers(el);
  assert.equal(all.length, 2, '进行中 + 等待人工决策各一枚指针');
  const waiting = all.filter(p => String(p.attrs.class).split(/\s+/).includes('waiting'));
  assert.equal(waiting.length, 1, '等待态指针带 waiting 样式类与进行中区分');
  assert.equal(waiting[0].attrs['data-ring-pointer'], 'b');
  assert.equal(waiting[0].attrs['data-ring-pointer-mode'], 'waiting');
  assert.equal(tipOf(waiting[0]), '等待人工决策：核心实现');
  const active = all.filter(p => !String(p.attrs.class).split(/\s+/).includes('waiting'));
  assert.equal(active.length, 1);
  assert.equal(active[0].attrs['data-ring-pointer'], 'c');
  assert.equal(active[0].attrs['data-ring-pointer-mode'], 'active');
  assert.match(tipOf(active[0]), /^进行中：联调收尾/);
});

test('网页版环渲染同口径：gated 节点同样画 waiting 指针，位置比例与移动端一致', () => {
  const view = webProgress.buildDagView({ run: RUN, nodeRuns: [] });
  const el = webProgress.progressRing(view);
  const all = pointers(el);
  assert.equal(all.length, 2, '网页版等待态指针同样渲染');
  const waiting = all.filter(p => String(p.attrs.class ?? p.className).split(/\s+/).includes('waiting'));
  assert.equal(waiting.length, 1);
  assert.equal(waiting[0].dataset?.ringPointer ?? waiting[0].attrs['data-ring-pointer'], 'b');
  assert.equal(tipOf(waiting[0]), '等待人工决策：核心实现');
  // 位置同源：两端 waiting 指针都落在同一 fraction。
  const mobileWaiting = pointers(core.buildProgressRing(mobileView())).find(p => p.attrs['data-ring-pointer-mode'] === 'waiting');
  const webAt = waiting[0].dataset?.ringPointerAt ?? waiting[0].attrs['data-ring-pointer-at'];
  assert.equal(mobileWaiting.attrs['data-ring-pointer-at'], webAt, '两端指针位置 fraction 一致');
});

test('无任何在途/等待位置时才不显示指针：全 pending/done/普通阻塞无指针', () => {
  const quiet = {
    ...RUN, runId: 'dagrun-quiet',
    publish: { nodes: { a: { state: 'accepted' }, b: { state: 'blocked' }, c: { state: 'pending' } } },
  };
  const el = core.buildProgressRing(ringFeature.buildDagRunRingView(withSummary(quiet)));
  assert.equal(pointers(el).length, 0, '无 active/gated 位置不画指针');
});
