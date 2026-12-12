// #907 / 设计面 dag-node-fallback：旧控制台 /api/dag-runs/:id 返回 404 时，
// public/dag-views.mjs 兜底优先读 run.mobileSummary.ring.nodes / progress.nodes 已上报的
// agent、model、usageText，缺失字段独立显示「未上报」，不得整块写死为「未上报」。
import test from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom, byClass, textOf, walk } from './mobile-dag-ring-fake-dom.test.mjs';

installFakeDom();
const { renderDagOverview, renderDagDetail } = await import('../public/dag-views.mjs');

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
