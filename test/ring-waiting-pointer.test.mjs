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

// ---- #456 后续（2026-12-02 主人真机反馈）：真 waiting 状态（等待到期）的环显示 ----
// 背景：n4-sampling-14d 按 waiting 语义停靠后，服务端各投影如实输出「等待到期」（kind=external），
// 但环渲染三端（移动端 core.mjs / mobile feature / 网页 progress-view）只认 gated：
// ① waiting 节点无位置指针（链上看似「没有停点」）；② 默认选中跳过 external 落到第一个 pending，
// 主人看到「未开始」误以为状态错误。同口径修复：waiting → 空心指针、措辞「等待到期」、默认选中 external 优先于 pending。
const RUN_WAITING = {
  runId: 'dagrun-waiting', nodeId: '__root__', project: '/work/console', planId: 'waiting-plan', status: 'running',
  createdAt: '2026-12-02T09:00:00+08:00',
  authorizationSnapshot: { schema: 2, planDigest: 'c'.repeat(64), allowedActions: ['worktree'] },
  nodes: [
    { id: 'a', title: '实机切换', depends_on: [], contract: {} },
    { id: 'b', title: '采样等待', depends_on: ['a'], contract: {} },
    { id: 'c', title: '到期判定', depends_on: ['b'], contract: {} },
  ],
  publish: { nodes: {
    a: { state: 'accepted', slot: 1, branch: 'feat/a', mergeCommit: 'abc' },
    b: { state: 'waiting', waiting: { role: 'dev', dueAt: '2026-12-15', dueAtMs: 1797299220000, reason: '14 天采样窗口未满' } },
    c: { state: 'pending' },
  } },
};
const waitingMobileView = () => ringFeature.buildDagRunRingView(withSummary(RUN_WAITING));

test('waiting 视图模型：kind=external、原始 state 透传、服务端措辞「等待到期」', () => {
  const view = waitingMobileView();
  const b = view.nodes.find(node => node.id === 'b');
  assert.equal(b.state, 'waiting', 'waiting 原始状态必须透传到环节点');
  assert.equal(b.status.kind, 'external');
  assert.equal(b.status.label, '等待到期');
});

test('ringPointerMode/Title：waiting → 空心指针，措辞「等待到期」不冒用「等待人工决策」', () => {
  const sector = { title: '采样等待', state: 'waiting', status: { kind: 'external', label: '等待到期' } };
  assert.equal(ringFeature.ringPointerMode(sector), 'waiting');
  assert.equal(ringFeature.ringPointerTitle(sector), '等待到期：采样等待');
  // gated 旧口径不变
  assert.equal(ringFeature.ringPointerTitle({ title: '核心实现', state: 'gated', status: { kind: 'blocked', label: '等待人工决策' } }), '等待人工决策：核心实现');
});

test('移动端环渲染：waiting 节点画空心指针，tip 写「等待到期：<节点名>」', () => {
  const el = core.buildProgressRing(waitingMobileView());
  const all = pointers(el);
  assert.equal(all.length, 1, '仅 waiting 节点一枚指针');
  assert.equal(all[0].attrs['data-ring-pointer'], 'b');
  assert.equal(all[0].attrs['data-ring-pointer-mode'], 'waiting');
  assert.ok(String(all[0].attrs.class).split(/\s+/).includes('waiting'), '空心 waiting 样式类');
  assert.equal(tipOf(all[0]), '等待到期：采样等待');
});

test('网页版环渲染同口径：waiting 节点画 waiting 指针且措辞一致', () => {
  const view = webProgress.buildDagView({ run: RUN_WAITING, nodeRuns: [] });
  const el = webProgress.progressRing(view);
  const all = pointers(el);
  assert.equal(all.length, 1);
  assert.equal(all[0].dataset?.ringPointer ?? all[0].attrs['data-ring-pointer'], 'b');
  assert.equal(tipOf(all[0]), '等待到期：采样等待');
});

test('默认选中：external（等待到期）优先于 pending——不再落到「未开始」节点', () => {
  const view = waitingMobileView();
  assert.equal(ringFeature.defaultNodeId(view), 'b', '链停在等待节点，默认选中必须是它');
  // 网页版同口径（overviewDefaultNode 导出供守门）
  const webView = webProgress.buildDagView({ run: RUN_WAITING, nodeRuns: [] });
  webView.extra = { current: null };
  assert.equal(webProgress.overviewDefaultNode(webView)?.id, 'b');
});

// ---- n7 parity-ring：dual-ring-parity 三态（waiting/gated/active）双端锁口 ----
// 设计基准 §五：等待态指针两端一致（#471 回归）；状态文案/配色/默认选中取值同源，public/dag-model.mjs 为权威源。
// 本组不重写指针判定，只把既有口径锁死：任何一端单方面改文案、改默认优先级、改指针位置都会红。
const { nodeStatus, segmentColor } = await import('../public/dag-model.mjs');
const { buildDagProgressView } = await import('../src/overview-progress.mjs');

// 一条 run 同一份数据分别喂给两端：网页 buildDagView → progressRing，App 服务端投影 → buildProgressRing。
const parityRun = (id, nodes, publish) => ({
  runId: id, nodeId: '__root__', project: '/work/console', planId: 'parity-plan', status: 'running',
  createdAt: '2026-12-02T09:00:00+08:00',
  authorizationSnapshot: { schema: 2, planDigest: 'd'.repeat(64), allowedActions: ['worktree'] },
  nodes, publish: { nodes: publish },
});
const MIXED_RUN = parityRun('dagrun-mixed', [
  { id: 'a', title: '已合并', depends_on: [], contract: {} },
  { id: 'w', title: '等待到期', depends_on: ['a'], contract: {} },
  { id: 'g', title: '人工决策', depends_on: ['a'], contract: {} },
  { id: 'b', title: '普通阻塞', depends_on: ['a'], contract: {} },
  { id: 'd', title: '开发中', depends_on: ['a'], contract: {} },
  { id: 'p', title: '未开始', depends_on: ['a'], contract: {} },
], {
  a: { state: 'accepted', mergeCommit: 'abc' },
  w: { state: 'waiting', waiting: { role: 'dev', dueAt: '2026-12-15', reason: '窗口未满' } },
  g: { state: 'gated', gateReason: '满次' },
  b: { state: 'blocked', blockedReason: '外部依赖' },
  d: { state: 'dev', slot: 2, branch: 'feat/d' },
  p: { state: 'pending' },
});
const withSummaryOf = run => ({ ...run, mobileSummary: mobileDagSummaries([run], [])[0] });
// 两端指针读法：网页写 dataset，App 渲染器写 data-* 属性，统一成同形便于逐项对比。
const pointerRows = el => walk(el)
  .map(item => ({
    id: item.dataset?.ringPointer ?? item.attrs?.['data-ring-pointer'],
    at: item.dataset?.ringPointerAt ?? item.attrs?.['data-ring-pointer-at'],
    mode: item.dataset?.ringPointerMode ?? item.attrs?.['data-ring-pointer-mode'],
    hollow: String(item.className || item.attrs?.class || '').split(/\s+/).includes('waiting'),
    tip: walk(item).find(child => child.tag === 'title')?.textContent || '',
  }))
  .filter(row => row.id !== undefined && row.id !== null)
  .sort((a, b) => String(a.id).localeCompare(String(b.id)));

test('混合 DAG 双端指针完全一致：waiting/gated 空心、active 实心，位置与措辞逐项相同', () => {
  const webRows = pointerRows(webProgress.progressRing(webProgress.buildDagView({ run: MIXED_RUN, nodeRuns: [] })));
  const appRows = pointerRows(core.buildProgressRing(ringFeature.buildDagRunRingView(withSummaryOf(MIXED_RUN))));
  assert.deepEqual(appRows, webRows, '双端指针集合（节点/模式/空心/位置/措辞）必须逐项相同');
  assert.deepEqual(appRows.map(row => [row.id, row.mode]), [['d', 'active'], ['g', 'waiting'], ['w', 'waiting']],
    'active 实心、gated 与 waiting 都算等待态；普通阻塞/未开始/已完成无指针');
  assert.deepEqual(appRows.map(row => row.hollow), [false, true, true], '等待态用空心样式与进行中区分');
  assert.deepEqual(appRows.map(row => row.tip), ['进行中：开发中（开发中）', '等待人工决策：人工决策', '等待到期：等待到期'],
    '措辞取节点状态标签：进行中带状态、gated/waiting 各用自各的措辞，不互相冒用');
});

test('状态文案/配色同源：三态在网页、App 摘要视图、App 聚合视图都等于 public/dag-model.mjs 权威值', () => {
  const webView = webProgress.buildDagView({ run: MIXED_RUN, nodeRuns: [] });
  const appSummary = ringFeature.buildDagRunRingView(withSummaryOf(MIXED_RUN));
  const appAggregated = ringFeature.buildAggregatedDagRingView(buildDagProgressView(MIXED_RUN));
  for (const id of ['w', 'g', 'd']) {
    const state = MIXED_RUN.publish.nodes[id].state;
    const expected = nodeStatus(state);
    const pick = nodes => {
      const node = nodes.find(item => item.id === id);
      return { label: node.status.label, kind: node.status.kind, color: node.color };
    };
    const want = { label: expected.label, kind: expected.kind, color: segmentColor({ status: expected, wave: webView.nodes.find(n => n.id === id).wave }) };
    assert.deepEqual(pick(webView.nodes), want, `${id} 网页取权威源`);
    assert.deepEqual(pick(appSummary.nodes), want, `${id} App 摘要视图取权威源`);
    assert.deepEqual(pick(appAggregated.nodes), want, `${id} App 聚合视图取权威源`);
  }
});

test('默认选中双端同口径：等待/决策节点优先于未开始，三种读取路径同一答案', () => {
  const cases = [
    ['waiting + pending', parityRun('dagrun-dp-waiting',
      [{ id: 'p', title: '未开始', depends_on: [], contract: {} }, { id: 'w', title: '等待到期', depends_on: [], contract: {} }],
      { p: { state: 'pending' }, w: { state: 'waiting', waiting: { dueAt: '2026-12-15' } } }), 'w'],
    ['gated + pending', parityRun('dagrun-dp-gated',
      [{ id: 'p', title: '未开始', depends_on: [], contract: {} }, { id: 'g', title: '人工决策', depends_on: [], contract: {} }],
      { p: { state: 'pending' }, g: { state: 'gated', gateReason: '满次' } }), 'g'],
    ['active + waiting', parityRun('dagrun-dp-active',
      [{ id: 'w', title: '等待到期', depends_on: [], contract: {} }, { id: 'd', title: '开发中', depends_on: [], contract: {} }],
      { w: { state: 'waiting', waiting: { dueAt: '2026-12-15' } }, d: { state: 'dev', slot: 1 } }), 'd'],
    ['gated + waiting（都被挡住时按环上顺序取第一个）', parityRun('dagrun-dp-both',
      [{ id: 'g', title: '人工决策', depends_on: [], contract: {} }, { id: 'w', title: '等待到期', depends_on: [], contract: {} }],
      { g: { state: 'gated', gateReason: '满次' }, w: { state: 'waiting', waiting: { dueAt: '2026-12-15' } } }), 'g'],
  ];
  for (const [name, run, expected] of cases) {
    const webView = webProgress.buildDagView({ run, nodeRuns: [] });
    assert.equal(webProgress.overviewDefaultNode(webView)?.id, expected, `${name}：网页默认选中`);
    assert.equal(ringFeature.defaultNodeId(ringFeature.buildDagRunRingView(withSummaryOf(run))), expected, `${name}：App 摘要视图默认选中`);
    assert.equal(ringFeature.defaultNodeId(ringFeature.buildAggregatedDagRingView(buildDagProgressView(run))), expected,
      `${name}：App 聚合视图默认选中（服务端 projection 的 current 不得把未开始节点冒充当前节点）`);
  }
});

test('聚合视图不采信服务端 extra.current：未开始节点不得冒充当前节点（#471 回归）', () => {
  // 服务端 /api/serial-progress 的 extra.current = 「active/review → 首个非完成节点」，
  // 「未开始」排在等待态前面时会把 pending 当当前节点。聚合视图必须忽略它，默认选中走共用优先级。
  const projection = {
    runId: 'dagrun-agg-current', project: '/work/console', planId: 'parity-plan', percent: 20,
    nodes: [
      { id: 'p', title: '未开始', wave: 1, state: 'pending', status: { kind: 'pending', label: '未开始' } },
      { id: 'w', title: '等待到期', wave: 1, state: 'waiting', status: { kind: 'external', label: '等待到期' } },
    ],
    extra: { current: { id: 'p' }, currentWave: 1, totalWaves: 1 },
  };
  const view = ringFeature.buildAggregatedDagRingView(projection);
  assert.equal(view.currentId, '', '聚合视图不把服务端 current 当默认选中依据');
  assert.equal(ringFeature.defaultNodeId(view), 'w', '默认选中落在等待态，而不是排在前面的未开始');
});

test('聚合 DAG view 的指针与网页逐项一致（第三读取路径也锁 parity）', () => {
  const webRows = pointerRows(webProgress.progressRing(webProgress.buildDagView({ run: MIXED_RUN, nodeRuns: [] })));
  const aggRows = pointerRows(core.buildProgressRing(ringFeature.buildAggregatedDagRingView(buildDagProgressView(MIXED_RUN))));
  assert.deepEqual(aggRows, webRows, '聚合视图（服务端投影）指针集合必须与网页一致：节点/模式/空心/位置/措辞');
});
