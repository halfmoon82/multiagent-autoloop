import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HUMAN_GATES, DEFAULT_RULES, extractFeatures, routeCard, routeCardAsync, applyRoute,
} from '../src/card-router.mjs';

const card = (title, text = '', extra = {}) => ({ id: 1, state: 'open', title, text, project: '/demo', ...extra });
const ctx = (extra = {}) => ({ rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active', ...extra });

test('六类人工门禁各自命中即 human，且永不自动路由', () => {
  const samples = {
    product: card('是否调整产品功能取舍', '要不要砍掉导出功能'),
    privacy: card('是否读取个人隐私数据', '需要用户手机号'),
    finance: card('是否购买付费套餐', '预算超出'),
    external: card('是否对外发布公告', '发邮件给客户'),
    credential: card('请提供登录密码', '需要验证码'),
    exhausted: card('所有方案均失败', '已尝试全部穷举'),
  };
  assert.deepEqual(Object.keys(samples).sort(), Object.keys(HUMAN_GATES).sort());
  for (const [gate, c] of Object.entries(samples)) {
    const d = routeCard(c, ctx());
    assert.equal(d.route, 'human', gate);
    assert.ok(d.hardGateHits.includes(gate), gate);
    assert.equal(d.autoRoute, false);
  }
});

test('门禁优先于工程关键词与模型建议', async () => {
  const c = card('修复测试并发布公告给客户', '重构代码，同时对外发邮件');
  const d = await routeCardAsync(c, ctx({ model: async () => ({ route: 'scheduler', confidence: 1 }) }));
  assert.equal(d.route, 'human');
  assert.equal(d.autoRoute, false);
});

test('明确工程事项为 scheduler 候选；active 才自动路由，shadow 不', () => {
  const c = card('是否先修复失败的单元测试', '测试因为重构而失败');
  const active = routeCard(c, ctx());
  assert.equal(active.route, 'scheduler');
  assert.equal(active.autoRoute, true);
  assert.equal(active.ruleVersion, 'v1');
  const shadow = routeCard(c, ctx({ mode: 'shadow' }));
  assert.equal(shadow.route, 'scheduler');
  assert.equal(shadow.autoRoute, false);
  assert.equal(shadow.mode, 'shadow');
});

test('无依据、低置信、规则冲突一律 unknown', () => {
  assert.equal(routeCard(card('今天天气如何'), ctx()).route, 'unknown');
  const low = routeCard(card('修复测试'), ctx({ rules: [{ id: 'low', route: 'scheduler', tags: ['eng:test'], confidence: 0.4 }] }));
  assert.equal(low.route, 'unknown');
  assert.equal(low.autoRoute, false);
  const conflict = routeCard(card('修复测试'), ctx({ rules: [
    { id: 'a', route: 'scheduler', tags: ['eng:test'], confidence: 0.95 },
    { id: 'b', route: 'human', tags: ['eng:test'], confidence: 0.95 },
  ] }));
  assert.equal(conflict.route, 'unknown');
  assert.equal(conflict.autoRoute, false);
});

test('产品决策卡只含“修复”一词不自动路由（2026-11-24 事故回归）', () => {
  const c = card('NoMoTo 修复批：先补界面验收材料，还是暂停这批修复？', '这批修复共 13 个任务，计划已备好，不决定的话影响整体交付进度', {
    id: 153,
    options: [
      '先补界面验收材料（收益：一次验收闭环；代价：需投入半天整理）',
      '暂停这批修复（收益：先释放人力；代价：交付顺延两天）',
    ],
  });
  const d = routeCard(c, ctx());
  assert.notEqual(d.route, 'scheduler');
  assert.equal(d.autoRoute, false);
  const stillEng = routeCard(card('是否修复保存报错', '堆栈见日志'), ctx());
  assert.equal(stillEng.route, 'scheduler');
  assert.equal(stillEng.autoRoute, true);
});

test('模型故障或与规则冲突进入 unknown，不改卡', async () => {
  const c = card('修复失败的测试');
  const original = JSON.stringify(c);
  const failed = await routeCardAsync(c, ctx({ model: async () => { throw new Error('ollama down'); } }));
  assert.equal(failed.route, 'unknown');
  assert.equal(failed.autoRoute, false);
  assert.match(failed.reasons.join(' '), /模型/);
  const conflict = await routeCardAsync(c, ctx({ model: async () => ({ route: 'human', confidence: 0.99 }) }));
  assert.equal(conflict.route, 'unknown');
  assert.equal(JSON.stringify(c), original);
});

test('特征脱敏：不含原文与秘密', () => {
  const f = extractFeatures(card('修复测试', '密钥 sk-ABCDEFGHIJKLMNOP12345 与手机号 13800138000'));
  const dump = JSON.stringify(f);
  assert.ok(!dump.includes('sk-ABCDEF'));
  assert.ok(!dump.includes('13800138000'));
  assert.ok(Array.isArray(f.tags));
});

test('applyRoute：shadow 与非 scheduler 零副作用，active scheduler 才调用退回', async () => {
  const calls = [];
  const delegate = async c => { calls.push(c.id); return { ok: true }; };
  const c = card('修复失败的测试');
  assert.deepEqual(await applyRoute(routeCard(c, ctx({ mode: 'shadow' })), c, { delegate }), { applied: false });
  assert.deepEqual(await applyRoute(routeCard(card('是否购买套餐'), ctx()), card('是否购买套餐'), { delegate }), { applied: false });
  assert.equal(calls.length, 0);
  const r = await applyRoute(routeCard(c, ctx()), c, { delegate });
  assert.equal(r.applied, true);
  assert.deepEqual(calls, [1]);
});

test('严格优先级与防吞卡：非门禁单选/裸卡一律 qualityRejected->scheduler，门禁卡改写 <2 退回、>=2 强制放行 human 附系统兜底标识', async () => {
  const router = await import('../src/card-router.mjs');
  assert.equal(typeof router.shouldHideCardFromHumanTodo, 'function', 'card-router 必须导出 shouldHideCardFromHumanTodo');

  // 1) 非门禁单选项卡与缺收益代价裸卡 → scheduler + autoRoute + qualityRejected
  const singleNonGate = {
    id: 701,
    state: 'open',
    title: '接下来是否继续处理导出任务？',
    text: '如果不决定将停留在当前阶段。',
    options: ['继续处理（收益：今天收尾；代价：占 1 小时）'],
    project: '/demo',
  };
  const dSingle = routeCard(singleNonGate, ctx());
  assert.equal(dSingle.route, 'scheduler');
  assert.equal(dSingle.autoRoute, true);
  assert.equal(dSingle.qualityRejected, true);
  assert.equal(router.shouldHideCardFromHumanTodo(singleNonGate, { mode: 'active' }), true);

  const bareTwoOpts = {
    id: 702,
    state: 'open',
    title: '接下来采用哪种排期节奏？',
    text: '如果不决定将顺延一天。',
    options: ['方案甲', '方案乙'],
    project: '/demo',
  };
  const dBare = routeCard(bareTwoOpts, ctx());
  assert.equal(dBare.route, 'scheduler');
  assert.equal(dBare.autoRoute, true);
  assert.equal(dBare.qualityRejected, true);

  // 2) 必经人工门禁卡未过质量门：改写次数 < 2 时退回重写；满 2 次或 forceHumanFallback 时强制放行 human 并附 [系统兜底呈报]
  const badFinanceGate = {
    id: 703,
    originId: 'gate-703',
    state: 'open',
    title: '是否购买付费云套餐？',
    text: '预算即将超支',
    options: ['立即购买'],
    project: '/demo',
  };
  const attempt1 = routeCard(badFinanceGate, ctx({ qualityRewriteCount: 0 }));
  assert.equal(attempt1.route, 'scheduler');
  assert.equal(attempt1.autoRoute, true);
  assert.equal(attempt1.gateQualityRewrite, true);

  const attempt3Fallback = routeCard(badFinanceGate, ctx({ qualityRewriteCount: 2 }));
  assert.equal(attempt3Fallback.route, 'human');
  assert.equal(attempt3Fallback.autoRoute, false);
  assert.equal(attempt3Fallback.fallbackPresented, true);
  assert.match(attempt3Fallback.fallbackTag, /\[系统兜底呈报/);
  assert.equal(router.shouldHideCardFromHumanTodo(
    { ...badFinanceGate, fallbackPresented: true },
    { mode: 'active' },
  ), false, '兜底呈报的人工门禁卡绝不能被隐藏吞掉');
});
