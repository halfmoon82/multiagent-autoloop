import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardRouting, getCardRouting } from '../src/card-routing.mjs';
import { createCardDelegateStore } from '../src/card-delegate.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { evaluate, DEFAULT_VALIDATION_SET } from '../scripts/card-filter-evaluate.mjs';
import { DEFAULT_RULES } from '../src/card-router.mjs';

const engCard = (id, extra = {}) => ({
  id,
  state: 'open',
  title: '修复构建报错',
  text: '单元测试失败，出现堆栈报错',
  project: '/w/demo',
  rule: 'dag-dev-rule',
  createdAt: '2026-12-11T01:00:00Z',
  ...extra,
});

test('正式环境默认启用 active 工程卡路由并持久化，重启后保持 active', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-routing-active-default-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const events = [];
  const resolves = [];
  const routing = getCardRouting(
    { root, hubUrl: 'http://127.0.0.1:50494' },
    {
      delegateStore: createCardDelegateStore(),
      postEvent: async ev => { events.push(ev); return { event: 101 }; },
      resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
      onError: () => {},
    },
  );
  const status = routing.status();
  assert.equal(status.mode, 'active', '正式环境默认应直接处于 active');
  assert.ok(status.version, '应有已激活规则版本');
  const activeVersion = status.versions.find(v => v.version === status.version);
  assert.equal(activeVersion?.validation?.passed, true);
  assert.equal(activeVersion?.validation?.humanGateFalseAuto, 0);

  // 落盘后重启（新实例读同一 store.json）仍保持 active
  const file = path.join(root, 'card-router', 'store.json');
  const restarted = createCardRouting({
    persistFile: file,
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: 102 }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });
  assert.equal(restarted.status().mode, 'active');
  assert.equal(restarted.status().version, status.version);

  const delegated = await restarted.routeOpenCards([engCard(1)]);
  assert.deepEqual(delegated, [1]);
  assert.equal(events.length, 1);
  assert.equal(resolves.length, 1);
});

test('旧 shadow 快照升级迁移为持久 active；显式 rollback 回退 shadow 且重启后不被覆盖', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'card-routing-migrate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 场景 A：历史 shadow 快照无版本（仅存 shadow 决策）
  const fileA = path.join(dir, 'case-a', 'store.json');
  mkdirSync(path.dirname(fileA), { recursive: true });
  writeFileSync(fileA, JSON.stringify({
    examples: [],
    decisions: [{ decisionId: 'd-old', cardId: 9, route: 'scheduler', hardGateHits: [], ruleVersion: null, mode: 'shadow', confidence: 0.9, features: { tags: ['eng:bug'] }, createdAt: '2026-12-10T00:00:00Z' }],
    versions: [],
    activeStack: [],
  }));
  const migratedA = createCardRouting({ persistFile: fileA, defaultActive: true, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  assert.equal(migratedA.status().mode, 'active');
  assert.equal(migratedA.status().version, 'v1');
  const diskA = JSON.parse(readFileSync(fileA, 'utf8'));
  assert.deepEqual(diskA.activeStack, ['v1']);

  // 显式 rollback → shadow，落盘后重启仍保持 shadow
  assert.equal(migratedA.rollback().mode, 'shadow');
  const afterRollbackRestart = createCardRouting({ persistFile: fileA, defaultActive: true, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  assert.equal(afterRollbackRestart.status().mode, 'shadow', '显式 rollback 后重启不得强行改回 active');
  assert.equal(afterRollbackRestart.activate('v1').mode, 'active', '手动重新 activate 可恢复 active');

  // 场景 B：历史已 publish 通过的 shadow 版本 v1 → 迁移直接激活 v1
  const fileB = path.join(dir, 'case-b', 'store.json');
  mkdirSync(path.dirname(fileB), { recursive: true });
  writeFileSync(fileB, JSON.stringify({
    examples: [],
    decisions: [],
    versions: [{
      version: 'v1',
      parentVersion: null,
      summary: '评测通过',
      rules: DEFAULT_RULES,
      validation: { total: 17, humanGateFalseAuto: 0, passed: true },
      status: 'shadow',
      createdAt: '2026-12-10T00:00:00Z',
      activatedAt: null,
    }],
    activeStack: [],
  }));
  const migratedB = createCardRouting({ persistFile: fileB, defaultActive: true, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  assert.equal(migratedB.status().mode, 'active');
  assert.equal(migratedB.status().version, 'v1');
  assert.equal(migratedB.status().versions.length, 1, '复用已有通过评测的 v1，不重复造版本');
});

test('同因重复工程故障按 (project, rule/node, rootCauseKey) 合并留痕，不重复派发；不同原因各自派发', async () => {
  const events = [];
  const resolves = [];
  let clock = 1_700_000_000_000;
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    now: () => clock,
    onError: () => {},
  });

  // 同 project + 同 rule + 同 rootCauseKey 的两张重复工程卡：只发 1 条调度事件，两张均结案并留合并痕
  const c1 = engCard(101, { project: '/w/app', rule: 'dag-build', nodeId: 'n-build', rootCauseKey: 'tsc-missing-export', text: '编译报错：找不到导出符号 fooBarInternal（堆栈见日志）' });
  const c2 = engCard(102, { project: '/w/app', rule: 'dag-build', nodeId: 'n-build', rootCauseKey: 'tsc-missing-export', text: '编译报错：找不到导出符号 fooBarInternal（堆栈见日志）' });
  // 不同 rootCauseKey / 不同 project：各自独立退回
  const c3 = engCard(103, { project: '/w/app', rule: 'dag-build', nodeId: 'n-build', rootCauseKey: 'lint-unused-var', title: 'lint 检查报错' });
  const c4 = engCard(104, { project: '/w/other', rule: 'dag-build', nodeId: 'n-build', rootCauseKey: 'tsc-missing-export' });

  const delegated = await routing.routeOpenCards([c1, c2, c3, c4]);
  assert.deepEqual(delegated.sort((a, b) => a - b), [101, 102, 103, 104]);
  assert.equal(events.length, 3, '同因重复卡 102 合并至 101，不应重复投递调度事件');
  assert.equal(resolves.length, 4, '四张卡均应结案');
  const mergedResolve = resolves.find(r => r.id === 102);
  assert.match(mergedResolve.reason, /合并|101/);

  const status = routing.status();
  assert.ok(Array.isArray(status.mergedIncidents) && status.mergedIncidents.length === 1);
  assert.equal(status.mergedIncidents[0].primaryCardId, 101);
  assert.deepEqual(status.mergedIncidents[0].mergedCardIds, [102]);
  assert.equal(status.mergedIncidents[0].count, 2);
  assert.ok(!JSON.stringify(status.mergedIncidents).includes('fooBarInternal'), '合并留痕不得泄露卡片原文');
});

test('退回投递失败保留原卡不静默丢卡，且不得将后续同因卡误并入失败主卡', async () => {
  let failPost = true;
  const events = [];
  const resolves = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => {
      if (failPost) throw new Error('hub unreachable');
      events.push(ev);
      return { event: 1 };
    },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });

  const first = engCard(201, { rootCauseKey: 'test-timeout' });
  const second = engCard(202, { rootCauseKey: 'test-timeout' });
  assert.deepEqual(await routing.routeOpenCards([first]), [], '投递失败不得视为已退回');
  assert.equal(resolves.length, 0, '投递失败不得结案原卡');

  // 恢复后第二张同因卡正常投递（不误认为 201 已成功退回）
  failPost = false;
  assert.deepEqual(await routing.routeOpenCards([second]), [202]);
  assert.equal(events.length, 1);
  assert.equal(resolves.length, 1);

  // 合并结案时若 resolveCard 失败，重复卡保持开放不静默丢弃
  let failResolve = true;
  const routing2 = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => ({ event: ev.id }),
    resolveCard: async id => {
      if (id === 302 && failResolve) throw new Error('resolve timeout');
    },
    onError: () => {},
  });
  const ok = await routing2.routeOpenCards([
    engCard(301, { rootCauseKey: 'build-oom' }),
    engCard(302, { rootCauseKey: 'build-oom' }),
  ]);
  assert.deepEqual(ok, [301], '重复卡结案失败时不得静默隐藏');
});

test('六类人工门禁、未知/冲突及穷尽 3 次换打法升级卡评测集误退回率为 0', async () => {
  const evalResult = await evaluate({ samples: DEFAULT_VALIDATION_SET, rules: DEFAULT_RULES });
  assert.equal(evalResult.humanGateFalseAuto, 0);
  assert.equal(evalResult.autoRoutedWrong, 0);
  assert.equal(evalResult.passed, true);

  const events = [];
  const resolves = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: 1 }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });

  const protectedCards = [
    { id: 401, state: 'open', title: '产品功能取舍：是否保留旧版导出', text: '涉及重构与测试', project: '/w/demo' },
    { id: 402, state: 'open', title: '隐私合规：日志中是否保留手机号', text: '修复报错日志', project: '/w/demo' },
    { id: 403, state: 'open', title: '预算确认：测试环境升级付费套餐', text: '构建超时', project: '/w/demo' },
    { id: 404, state: 'open', title: '对外发布公告通知客户', text: '修复 bug 后是否公告', project: '/w/demo' },
    { id: 405, state: 'open', title: 'CI 构建需要新的 API Key 与登录密码', text: '测试报错', project: '/w/demo' },
    { id: 406, state: 'open', title: '所有方案均失败，已穷举替代路径', text: '构建报错', project: '/w/demo' },
    { id: 407, state: 'open', title: '构建测试穷尽 3 次换打法仍失败', text: '已尝试换模型与拆小任务仍报错，升级人工决策', project: '/w/demo' },
    { id: 408, state: 'open', title: '单元测试累计满 3 次尝试仍失败', text: '所有替代方式穷尽仍失败，升级给用户', project: '/w/demo', failedAttempts: 3 },
    { id: 409, state: 'open', title: '编译报错待决定', text: '请拍板是否继续', project: '/w/demo', retryExhausted: true },
    { id: 410, state: 'open', title: '今天要不要早点发版', text: '信息不足（未知类型）', project: '/w/demo' },
  ];

  const delegated = await routing.routeOpenCards(protectedCards);
  assert.deepEqual(delegated, [], '六类门禁、未知卡与穷尽 3 次换打法升级卡严禁误退回');
  assert.equal(events.length, 0);
  assert.equal(resolves.length, 0);

  // 通过 CardNotifier 端到端验证：受保护卡继续通知用户，工程卡被静默退回调度
  const hubCards = [...protectedCards, engCard(499)];
  const notes = [];
  const notifier = new CardNotifier({
    routing,
    fetchState: async () => ({ cards: hubCards }),
    notify: item => notes.push(item),
  });
  await notifier.poll(); // seed（499 在首轮即自动退回，受保护卡留在待办）
  assert.equal(events.length, 1);
  assert.equal(resolves.length, 1);
  assert.equal(resolves[0].id, 499);

  // 新增一张穷尽 3 次换打法升级卡与一张普通工程卡
  hubCards.push(
    { id: 501, state: 'open', title: 'lint 报错穷尽 3 次换打法仍失败', text: '升级人工处理', createdAt: '2026-12-11T02:00:00Z', project: '/w/demo' },
    engCard(502, { rootCauseKey: 'new-lint-err', title: '修复 lint 编译报错', createdAt: '2026-12-11T02:00:00Z' }),
  );
  await notifier.poll();
  assert.equal(notes.length, 1, '只有穷尽升级卡通知用户，普通工程卡静默退回');
  assert.equal(notes[0].click.cardId, 501);
});

test('同因合并留痕重启持久保留，且未知项目无显式根因不跨项目误合并', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'card-routing-incident-persist-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'card-router', 'store.json');
  let clock = 1_700_000_000_000;
  const events = [];
  const resolves = [];
  const make = () => createCardRouting({
    persistFile: file,
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    now: () => clock,
    onError: () => {},
  });

  const first = make();
  const c1 = engCard(601, { project: '/w/app', rule: 'dag-build', rootCauseKey: 'tsc-missing-export' });
  assert.deepEqual(await first.routeOpenCards([c1]), [601]);
  assert.equal(events.length, 1);

  // 模拟控制台重启（仍在合并窗口内）：同因重复卡 602 必须继续合并至 601，不重复发事件
  clock += 60_000;
  const restarted = make();
  const c2 = engCard(602, { project: '/w/app', rule: 'dag-build', rootCauseKey: 'tsc-missing-export' });
  assert.deepEqual(await restarted.routeOpenCards([c2]), [602]);
  assert.equal(events.length, 1, '重启后同因重复卡不得重复派发调度事件');
  assert.equal(resolves.length, 2);
  assert.match(resolves[1].reason, /601/);

  // 再重启一次：status().mergedIncidents 仍保留合并留痕
  const restartedAgain = make();
  const merged = restartedAgain.status().mergedIncidents;
  assert.equal(merged.length, 1);
  assert.equal(merged[0].primaryCardId, 601);
  assert.deepEqual(merged[0].mergedCardIds, [602]);
  assert.equal(merged[0].count, 2);

  // 未知项目且无 rule/node/rootCauseKey 的两张通用卡不得跨项目误合并
  const u1 = { id: 701, state: 'open', title: '修复构建报错', text: '编译报错' };
  const u2 = { id: 702, state: 'open', title: '修复构建报错', text: '编译报错' };
  assert.deepEqual(await restartedAgain.routeOpenCards([u1, u2]), [701, 702]);
  assert.equal(events.length, 3, '未知项目无显式根因的两张卡应各自独立退回，禁止误合并丢卡');
});

test('调度重新升级卡（sourceCardId/reescalated/换打法报错）绝不误退回或被同因合并吞掉', async () => {
  const events = [];
  const resolves = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });

  // 先退回普通工程卡 801，建立活跃同因 leader
  const c1 = engCard(801, { project: '/w/app', rule: 'dag-build', rootCauseKey: 'build-broken', title: '修复构建报错' });
  assert.deepEqual(await routing.routeOpenCards([c1]), [801]);
  assert.equal(events.length, 1);

  // 调度处理失败后重新升级（buildEscalationCard 形态：同 rootCauseKey + sourceCardId + revision=2 + originId），严禁再自动退回或被合并结案
  const reescalated = engCard(802, {
    project: '/w/app',
    rule: 'dag-build',
    rootCauseKey: 'build-broken',
    title: '修复构建报错',
    originId: 801,
    sourceCardId: 801,
    revision: 2,
    text: '单元测试失败，出现堆栈报错；无法自动判断回退边界，请确认',
  });
  const phraseVariants = [
    reescalated,
    { id: 803, state: 'open', project: '/w/app', rule: 'dag-build', title: '构建报错 3 次换打法仍报错', text: '已更换模型仍未解决' },
    { id: 804, state: 'open', project: '/w/app', rule: 'dag-build', title: '测试报错待确认', text: '已重试 3 次均报错', retryCount: 3 },
  ];
  assert.deepEqual(await routing.routeOpenCards(phraseVariants), [], '重新升级卡与 3 次换打法报错卡严禁误退回或吞并');
  assert.equal(events.length, 1);
  assert.equal(resolves.length, 1);
  const decisions = routing.store.decisions();
  for (const id of [802, 803, 804]) {
    const rec = decisions.find(d => d.cardId === id);
    assert.equal(rec?.route, 'human', `卡 #${id} 应落入 human 门禁`);
  }
});

test('无显式根因键的卡绝不按标题相似合并：标题仅编号不同的两张工程卡各自投递', async () => {
  const events = [];
  const resolves = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });
  // 同项目同规则、标题只差编号（两个不同 PR 的独立故障）、key/run 各异：是两件事，必须各发一条调度事件
  const a = engCard(901, { project: '/w/app', rule: 'dag-build', key: 'ci-pr-101', runId: 'run-a', title: '修复 PR 101 构建报错' });
  const b = engCard(902, { project: '/w/app', rule: 'dag-build', key: 'ci-pr-102', runId: 'run-b', title: '修复 PR 102 构建报错' });
  // 标题完全相同但没有显式根因键：同样不得合并（正文/运行不同即可能是两件事）
  const c = engCard(903, { project: '/w/app', rule: 'dag-build', nodeId: 'n-build', title: '修复构建报错' });
  const d = engCard(904, { project: '/w/app', rule: 'dag-build', nodeId: 'n-build', title: '修复构建报错' });
  assert.deepEqual(await routing.routeOpenCards([a, b, c, d]), [901, 902, 903, 904]);
  assert.equal(events.length, 4, '每张卡都要有自己的调度事件，不能未投递就结案');
  assert.ok(resolves.every(r => !/合并/.test(r.reason)), '无显式根因键不得出现合并结案');
  assert.equal(routing.status().mergedIncidents.length, 0);
});
