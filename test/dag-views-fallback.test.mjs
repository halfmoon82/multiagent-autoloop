// #907 / 设计面 dag-node-fallback：旧控制台 /api/dag-runs/:id 返回 404 时，
// public/dag-views.mjs 兜底优先读 run.mobileSummary.ring.nodes / progress.nodes 已上报的
// agent、model、usageText，缺失字段独立显示「未上报」，不得整块写死为「未上报」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, textOf, walk } from './mobile-dag-ring-fake-dom.test.mjs';
import { buildDagProgressView } from '../src/overview-progress.mjs';
import { buildDagRing } from '../src/dag-model.mjs';
import { slimDagRing } from '../src/dag-service.mjs';

installFakeDom();
const { renderDagOverview, renderDagDetail, renderDagCapacityStatus, renderDagHistory } = await import('../public/dag-views.mjs');
const { progressOverview } = await import('../public/progress-view.mjs');
const { localizedGateSummary } = await import('../public/dag-model.mjs');
const { setLang } = await import('../public/i18n.mjs');

test('404 fallback preserves official estimates from production aggregated and raw usage', () => {
  const run = { runId: 'estimate-run', project: '/work/example', planId: 'estimate', status: 'running', nodes: [{ id: 'n1', title: '用户节点' }], publish: { nodes: { n1: { state: 'dev' } } } };
  const nodeRun = { nodeId: 'n1', status: 'claimed', usage: { input: 1000, output: 100, officialCost: { amount: 0.25 }, billing: { priced: 1 } } };
  const ring = slimDagRing(buildDagRing(run, [nodeRun]));
  const listRun = { ...run, mobileSummary: { ring } };
  const progress = JSON.parse(JSON.stringify(buildDagProgressView(run)));
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    for (const lang of ['zh', 'en']) {
      setLang(lang);
      for (const view of [renderDagOverview([{ run: listRun, progress }])[0], renderDagDetail({ run: listRun, progress }, { selectedNode: 'n1' })]) {
        const rendered = textOf(view);
        assert.match(rendered, /\$0\.25/);
        assert.doesNotMatch(rendered, /费用未上报|Cost not reported/);
      }
    }
    const rawProgress = JSON.parse(JSON.stringify(progress));
    rawProgress.nodes[0].usage = nodeRun.usage;
    assert.match(textOf(renderDagDetail({ run, progress: rawProgress }, { selectedNode: 'n1' })), /\$0\.25/);
  } finally { setLang('zh'); delete globalThis.localStorage; }
});
test('404 fallback localizes structured DAG labels while preserving user text', () => {
  const run = { runId: 'fallback-i18n', project: '/work/example', planId: 'example', status: 'running', nodes: [{ id: 'n1', title: '用户节点', contract: { output: 'User deliverable' } }], publish: { nodes: { n1: { state: 'dev' } } } };
  const progress = JSON.parse(JSON.stringify(buildDagProgressView(run)));
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    setLang('en');
    assert.match(localizedGateSummary('开发中'), /开发中$/);
    for (const element of [renderDagOverview([{ run, progress }])[0], renderDagDetail({ run, progress }, { selectedNode: 'n1' })]) {
      const rendered = textOf(element);
      assert.match(rendered, /Development|Developing|In development/i);
      assert.match(rendered, /Wave 1/i);
      assert.match(rendered, /User deliverable/);
      assert.doesNotMatch(rendered, /开发中|第 1 波|产出契约：|个节点/);
    }
    setLang('zh');
    assert.match(textOf(renderDagOverview([{ run, progress }])[0]), /开发中.*产出契约：User deliverable/s);
    const longRun = { ...run, nodes: [{ id: 'n1', title: '节点', contract: { output: '长'.repeat(400) } }] };
    const longProgress = JSON.parse(JSON.stringify(buildDagProgressView(longRun)));
    assert.equal(`产出契约：${longProgress.nodes[0].summaryInfo.value}`, longProgress.nodes[0].summary);
    const legacy = makeProgress([{ id: 'n1', title: '用户节点', state: 'dev', wave: 1, status: { kind: 'active', label: '开发中' }, summary: '产出契约：用户原文' }]);
    setLang('en');
    assert.match(textOf(renderDagOverview([{ run, progress: legacy }])[0]), /Output contract: 用户原文/);
  } finally { setLang('zh'); delete globalThis.localStorage; }
});

test('DAG capacity note uses the selected language', () => {
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  const createElement = document.createElement;
  document.createElement = tag => {
    const node = createElement(tag);
    node.classList = { add: name => { node.className += ` ${name}`; } };
    return node;
  };
  try {
    setLang('en');
    assert.match(textOf(renderDagCapacityStatus()[0]), /verified execution/);
  } finally {
    setLang('zh');
    document.createElement = createElement;
    delete globalThis.localStorage;
  }
});

test('empty progress node panel uses the selected language', () => {
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    setLang('en');
    assert.match(textOf(progressOverview(makeProgress([]))), /No nodes yet/);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});

function makeProgress(nodes, extra = {}) {
  return {
    key: 'dag:dagrun-legacy',
    kind: 'dag',
    id: 'dagrun-legacy',
    runId: 'dagrun-legacy',
    project: '/work/console',
    planId: 'plan-legacy',
    title: 'console',
    subtitle: 'plan-legacy · 2 个节点 · 第 1/1 波',
    percent: 50,
    status: { kind: 'active', label: '进行中' },
    nodes,
    groups: [{ label: '第 1 波', sublabel: '1 路在途', nodes: nodes.map(node => node.id) }],
    extra: { currentWave: 1, totalWaves: 1, nodeCount: nodes.length, doneCount: 1, ...extra },
  };
}

const baseNode = (id, title, overrides = {}) => ({
  id,
  title,
  state: 'dev',
  status: { kind: 'active', label: '开发中', icon: '●' },
  wave: 1,
  groupOrder: 1,
  group: '第 1 波',
  slot: 1,
  branch: `feat/${id}`,
  prUrl: 'https://github.com/halfmoon82/multiagent-autoloop/pull/907',
  summary: '节点进度摘要',
  percent: 50,
  color: 'hsl(168, 52%, 50%)',
  ...overrides,
});

const overviewFacts = card => Object.fromEntries(
  byClass(byClass(card, 'overview-node')[0], 'node-field')
    .map(row => [textOf(byClass(row, 'node-field-label')[0]), textOf(byClass(row, 'node-field-value')[0])]),
);

const detailFacts = root => {
  const panel = walk(root).find(node => node.id === 'dag-node-detail');
  const dl = byClass(panel, 'fact-list')[0];
  return Object.fromEntries(dl.children.map(row => [textOf(row.children[0]), textOf(row.children[1])]));
};

const cardFields = (root, nodeId) => {
  const button = byClass(root, 'dag-node').find(item => item.dataset?.dagNode === nodeId);
  return Object.fromEntries(
    byClass(button, 'node-field')
      .map(row => [textOf(byClass(row, 'node-field-label')[0]), textOf(byClass(row, 'node-field-value')[0])]),
  );
};

test('DAG fallback detail translates labels while preserving reported names', () => {
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    setLang('en');
    const progress = makeProgress([baseNode('n1', '用户节点', { agent: '自定义执行者', model: '模型原名' })]);
    const run = { runId: 'dagrun-legacy', project: '/work/console', planId: 'plan-legacy', status: 'running' };
    const detail = renderDagDetail({ run, progress }, { selectedNode: 'n1' });
    const facts = detailFacts(detail);
    assert.equal(facts['Executing agent'], '自定义执行者');
    assert.equal(facts['Model'], '模型原名');
    assert.match(textOf(detail), /Current task summary/);
    assert.match(textOf(detail), /节点进度摘要/);
    progress.extra.sum = { slotsUsed: 2, quarantined: [1] };
    assert.match(textOf(renderDagOverview([{ run, progress }])[0]), /2\/5 slots occupied.*1 quarantined slot.*only after PR merge/i);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});

test('DAG history translates loading and retry labels while retaining errors', () => {
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    setLang('en');
    const run = { runId: 'old-run', planId: '用户计划', project: '/work/console', status: 'done' };
    const detail = { run, summaryOnly: true };
    assert.match(textOf(renderDagHistory([detail], { open: true })), /Past DAG runs/);
    const errorText = textOf(renderDagDetail(detail, { detailError: '上游自定义错误' }));
    assert.match(errorText, /Failed to load history details: 上游自定义错误/);
    assert.match(errorText, /Retry/);
    assert.match(errorText, /用户计划/);
    assert.doesNotMatch(textOf(renderDagDetail(detail, { detailError: { fallback: true } })), /\[object Object\]/);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});

test('404 兜底（reported）：优先读取 run.mobileSummary.ring.nodes 的执行 Agent、模型与用量', () => {
  const progress = makeProgress([
    baseNode('n1', '通知与角标', { state: 'accepted', status: { kind: 'done', label: '已合并', icon: '✓' } }),
    baseNode('n2', '下载栏目'),
  ]);
  const run = {
    runId: 'dagrun-legacy',
    project: '/work/console',
    planId: 'plan-legacy',
    status: 'running',
    mobileSummary: {
      usageText: '费用 $0.18 · Token 12,480',
      ring: {
        summary: { usageText: '12,480 Token · $0.18' },
        nodes: [
          { id: 'n1', agent: 'coord-acp-claude-tier-heavy', model: 'Fable', usageText: '12,480 Token · $0.18' },
          { id: 'n2', agent: 'coord-acp-codex-tier-standard', model: 'gpt-5.4', usageText: '6,200 Token · 费用未上报' },
        ],
      },
    },
  };

  const [card] = renderDagOverview([{ run, progress }]);
  const ovFacts = overviewFacts(card);
  assert.equal(ovFacts['执行 Agent'], 'coord-acp-codex-tier-standard');
  assert.equal(ovFacts['模型'], 'gpt-5.4');
  assert.equal(ovFacts['费用 Token'], '6,200 Token · 费用未上报');
  assert.equal(textOf(byClass(card, 'dag-usage')[0]), '本次运行 · 12,480 Token · $0.18');

  const detail = renderDagDetail({ run, progress }, { selectedNode: 'n1' });
  const n1Card = cardFields(detail, 'n1');
  assert.equal(n1Card['执行 Agent'], 'coord-acp-claude-tier-heavy');
  assert.equal(n1Card['模型'], 'Fable');
  assert.equal(n1Card['费用 Token'], '12,480 Token · $0.18');

  const dlFacts = detailFacts(detail);
  assert.equal(dlFacts['执行 Agent'], 'coord-acp-claude-tier-heavy');
  assert.equal(dlFacts['模型'], 'Fable');
  assert.equal(dlFacts['费用 / Token'], '12,480 Token · $0.18');
});

test('404 兜底（partial）：部分字段缺失时逐项独立兜底为「未上报」，不覆盖已上报字段', () => {
  const progress = makeProgress([
    baseNode('n1', '缺模型节点'),
    baseNode('n2', '缺执行者节点'),
  ]);
  const run = {
    runId: 'dagrun-legacy',
    project: '/work/console',
    planId: 'plan-legacy',
    status: 'running',
    mobileSummary: {
      ring: {
        nodes: [
          { id: 'n1', agent: 'coord-acp-claude-tier-heavy', model: '', usageText: '6,200 Token · 费用未上报' },
          { id: 'n2', agent: null, model: 'Fable', usageText: '   ' },
        ],
      },
    },
  };

  const detail = renderDagDetail({ run, progress }, { selectedNode: 'n1' });
  assert.deepEqual(
    { agent: cardFields(detail, 'n1')['执行 Agent'], model: cardFields(detail, 'n1')['模型'], usage: cardFields(detail, 'n1')['费用 Token'] },
    { agent: 'coord-acp-claude-tier-heavy', model: '未上报', usage: '6,200 Token · 费用未上报' },
  );
  assert.deepEqual(
    { agent: cardFields(detail, 'n2')['执行 Agent'], model: cardFields(detail, 'n2')['模型'], usage: cardFields(detail, 'n2')['费用 Token'] },
    { agent: '未上报', model: 'Fable', usage: '未上报' },
  );
  const dlFacts = detailFacts(detail);
  assert.equal(dlFacts['执行 Agent'], 'coord-acp-claude-tier-heavy');
  assert.equal(dlFacts['模型'], '未上报');
  assert.equal(dlFacts['费用 / Token'], '6,200 Token · 费用未上报');
});

test('404 兜底：无 mobileSummary.ring 时回退读取 progress.nodes 已上报字段，ring 占位「未上报」不遮盖 progress 真实值', () => {
  const progress = makeProgress([
    baseNode('n1', '进度带值', { agent: 'Codex ACP', model: 'gpt-5.4', usageText: '费用 $0.05 · Token 1,000' }),
    baseNode('n2', 'ring 占位', { agent: 'Claude ACP', model: 'claude-opus', usage: { cost: 0.12, input: 800, output: 200 } }),
  ]);
  const run = {
    runId: 'dagrun-legacy',
    project: '/work/console',
    planId: 'plan-legacy',
    status: 'running',
    mobileSummary: {
      ring: {
        nodes: [
          { id: 'n2', agent: '未上报', model: 'Fable', usageText: '' },
        ],
      },
    },
  };

  const detail = renderDagDetail({ run, progress }, { selectedNode: 'n1' });
  assert.equal(cardFields(detail, 'n1')['执行 Agent'], 'Codex ACP');
  assert.equal(cardFields(detail, 'n1')['模型'], 'gpt-5.4');
  assert.equal(cardFields(detail, 'n1')['费用 Token'], '费用 $0.05 · Token 1,000');

  assert.equal(cardFields(detail, 'n2')['执行 Agent'], 'Claude ACP');
  assert.equal(cardFields(detail, 'n2')['模型'], 'Fable');
  assert.match(cardFields(detail, 'n2')['费用 Token'], /\$0\.12/);
});

test('404 兜底（missing）：两处均无执行者数据或仅含空 usage 对象时独立显示「未上报」', () => {
  const progress = makeProgress([baseNode('n1', '空节点', { usage: {} })]);
  const run = { runId: 'dagrun-legacy', project: '/work/console', planId: 'plan-legacy', status: 'running' };

  const [card] = renderDagOverview([{ run, progress }]);
  const ovFacts = overviewFacts(card);
  assert.equal(ovFacts['执行 Agent'], '未上报');
  assert.equal(ovFacts['模型'], '未上报');
  assert.equal(ovFacts['费用 Token'], '未上报');
  assert.equal(textOf(byClass(card, 'dag-usage')[0]), '本次运行 · 费用与 Token 未上报');

  const detail = renderDagDetail({ run, progress }, { selectedNode: 'n1' });
  const dlFacts = detailFacts(detail);
  assert.equal(dlFacts['执行 Agent'], '未上报');
  assert.equal(dlFacts['模型'], '未上报');
  assert.equal(dlFacts['费用 / Token'], '未上报');
});

test('英文降级视图：buildDagProgressView 经 JSON 往返后，总览与详情按客户端语言渲染固定文案并保留用户交付文本', () => {
  globalThis.localStorage = { setItem() {} };
  document.documentElement = {};
  try {
    setLang('zh');
    const serverRun = {
      runId: 'dagrun-example',
      nodeId: '__root__',
      role: 'root',
      project: '/work/example',
      planId: 'example',
      status: 'running',
      nodes: [
        { id: 'n1', title: 'Build API', depends_on: [], contract: { output: 'User deliverable' } },
      ],
      publish: {
        nodes: {
          n1: { state: 'dev', slot: 1, branch: 'feat/n1' },
        },
      },
    };
    const progress = JSON.parse(JSON.stringify(buildDagProgressView(serverRun)));
    const listRun = { runId: 'dagrun-example', project: '/work/example', planId: 'example', status: 'running' };

    setLang('en');
    const [card] = renderDagOverview([{ run: listRun, progress }]);
    const overviewText = textOf(card);
    assert.match(overviewText, /example · 1 nodes · Wave 1\/1/);
    assert.match(overviewText, /In development/);
    assert.match(overviewText, /Output contract: User deliverable/);
    assert.doesNotMatch(overviewText, /[\u3400-\u9fff]/);

    const detail = renderDagDetail({ run: listRun, progress }, { selectedNode: 'n1' });
    const detailText = textOf(detail);
    assert.match(detailText, /example · 1 nodes · Wave 1\/1/);
    assert.match(detailText, /Wave 1/);
    assert.match(detailText, /1 lanes in flight/);
    assert.match(detailText, /In development/);
    assert.match(detailText, /Output contract: User deliverable/);
    assert.doesNotMatch(detailText, /[\u3400-\u9fff]/);

    // 中文用户交付文本必须原样保留，仅固定框架文案切为英文
    setLang('zh');
    const zhContentRun = {
      ...serverRun,
      runId: 'dagrun-zh-user',
      nodes: [
        { id: 'n1', title: '用户节点', depends_on: [], contract: { output: '用户交付文本' } },
        { id: 'n2', title: '阻塞节点', depends_on: ['n1'], contract: { output: '另一交付' } },
        { id: 'n3', title: '等待节点', depends_on: ['n1'] },
        { id: 'n4', title: '暂停节点', depends_on: ['n1'] },
      ],
      publish: {
        nodes: {
          n1: { state: 'dev', warnings: { outOfScope: ['extra.mjs'] } },
          n2: { state: 'blocked', blockedReason: '上游缺少凭据' },
          n3: { state: 'waiting', waiting: { dueAt: '2027-01-10', reason: '等待窗口开启' } },
          n4: { state: 'gated', gateReason: 'verify-failed' },
        },
      },
    };
    const multiProgress = JSON.parse(JSON.stringify(buildDagProgressView(zhContentRun)));
    const multiListRun = { runId: 'dagrun-zh-user', project: '/work/example', planId: 'example', status: 'running' };
    setLang('en');
    const multiDetail = renderDagDetail({ run: multiListRun, progress: multiProgress }, { selectedNode: 'n1' });
    const multiText = textOf(multiDetail);
    assert.match(multiText, /example · 4 nodes · Wave 1\/2/);
    assert.match(multiText, /Wave 1/);
    assert.match(multiText, /Wave 2/);
    assert.match(multiText, /Output contract: 用户交付文本 \| Warning: Out of scope: extra\.mjs/);
    assert.match(multiText, /Blocked: 上游缺少凭据/);
    assert.match(multiText, /Waiting until due \(auto-revive scheduled 2027-01-10\)\s*: 等待窗口开启/);
    assert.match(multiText, /Scheduling in progress:/);
    assert.doesNotMatch(multiText, /产出契约|第 \d+ 波|第 \d+\/\d+ 波|个节点|开发中|等待到期|阻塞：|调度处理中：/);

    // 旧服务端仅传字符串模板、不含结构化摘要字段时同样本地化固定前缀并保留用户交付文本
    const legacyProgress = {
      ...progress,
      nodes: progress.nodes.map(({ summaryInfo: _si, contractOutput: _co, blockedReason: _br, waiting: _w, warnings: _wa, ...rest }) => rest),
    };
    const [legacyCard] = renderDagOverview([{ run: listRun, progress: legacyProgress }]);
    assert.match(textOf(legacyCard), /Output contract: User deliverable/);
    assert.doesNotMatch(textOf(legacyCard), /[\u3400-\u9fff]/);

    // 404 降级且 listRun 带 mobileSummary.ring 结构化用量与待派发哨兵时，英文视图不残留中文
    const ringListRun = {
      ...listRun,
      mobileSummary: {
        ring: {
          summary: {
            usageText: '套餐用量 · 费用不按量上报 · Token 40（入 30 / 出 10）',
            usage: { billing: { subscription: 1 }, input: 30, output: 10, tokens: 40 },
          },
          nodes: [
            {
              id: 'n1',
              agent: '待派发',
              model: '模型待选择',
              usageText: '费用未上报 · Token 未上报',
              usage: { billing: { subscription: 1 }, input: 30, output: 10, tokens: 40 },
            },
          ],
        },
      },
    };
    const [ringCard] = renderDagOverview([{ run: ringListRun, progress }]);
    assert.match(textOf(ringCard), /Pending dispatch/);
    assert.match(textOf(ringCard), /Model pending/);
    assert.match(textOf(ringCard), /Subscription usage · Cost not reported by usage/);
    assert.doesNotMatch(textOf(ringCard), /[\u3400-\u9fff]/);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});
