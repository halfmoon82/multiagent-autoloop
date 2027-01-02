import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCardQuality, assertCardQuality, CardQualityError, hasExplicitAuthOrDeviceRequest } from '../src/card-quality.mjs';

const goodCard = () => ({
  title: '责任闭环是继续补齐剩余四项，还是拆到后续节点？',
  background: '项目已完成主要开发，剩下四项收尾工作由谁承担会影响本周能否对外发布。',
  reason: '如果不决定，审阅无人接手，发布要延期一周。',
  options: [
    { label: '继续补齐', benefit: '本周可以发布', cost: '今晚需要加班' },
    { label: '拆到后续', benefit: '今晚可以休息', cost: '发布延期一周，客户要等' },
  ],
  recommendation: { label: '继续补齐', reason: '客户已在等这一版，延期会损害信任。' },
});

test('合格卡片通过质量门，路由到人工门禁', () => {
  const result = validateCardQuality(goodCard());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.route, 'human');
});

test('缺背景、缺收益、缺代价的退化卡被拦截（契约验收样例）', () => {
  const card = { title: '是否继续？', options: ['继续', '暂停'] };
  const result = validateCardQuality(card);
  assert.equal(result.ok, false);
  const codes = result.errors.map(error => error.code);
  assert.ok(codes.includes('BACKGROUND_MISSING'), codes.join(','));
  assert.ok(codes.includes('OPTION_BENEFIT_MISSING'), codes.join(','));
  assert.ok(codes.includes('OPTION_COST_MISSING'), codes.join(','));
});

test('产品语言写法的收益与代价标记可以通过校验', () => {
  const card = {
    ...goodCard(),
    options: ['继续补齐（收益：本周发布；代价：今晚加班）', '拆到后续（收益：今晚休息；代价：发布延期一周）'],
  };
  assert.equal(validateCardQuality(card).ok, true);
});

test('技术黑话和内部路径被识别为不合格卡，纯工程卡路由调度', () => {
  const card = {
    title: '是否重跑流水线',
    background: 'state.nodes 写失败，rules.json 需要 commit 并 push 到 worktree，堆栈报 TypeError。',
    reason: '不决定就没法 merge。',
    options: [
      { label: '改脚本', benefit: '可继续', cost: '要改代码' },
      { label: '换分支', benefit: '可继续', cost: '要重建环境' },
    ],
  };
  const result = validateCardQuality(card);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'TECH_JARGON'), JSON.stringify(result.errors));
  assert.equal(result.route, 'scheduler');
});

test('标题不是决策问题时被拦截', () => {
  const card = { ...goodCard(), title: '修复登录 bug' };
  const result = validateCardQuality(card);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'TITLE_NOT_QUESTION'));
});

test('缺待决原因和不决定后果被拦截', () => {
  const card = { ...goodCard(), reason: '', background: '最近收到一些反馈。' };
  const result = validateCardQuality(card);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some(error => error.code === 'REASON_MISSING'));
});

test('裸选项、空选项与推荐项缺理由分别产生可测试错误', () => {
  const bare = validateCardQuality({ ...goodCard(), options: ['继续', '暂停'], recommendation: undefined });
  assert.ok(bare.errors.some(error => error.code === 'OPTION_BENEFIT_MISSING'));
  assert.ok(bare.errors.some(error => error.code === 'OPTION_COST_MISSING'));
  const empty = validateCardQuality({ ...goodCard(), options: [] });
  assert.ok(empty.errors.some(error => error.code === 'OPTIONS_EMPTY'));
  const noReason = validateCardQuality({ ...goodCard(), recommendation: { label: '继续补齐' } });
  assert.ok(noReason.errors.some(error => error.code === 'RECOMMENDATION_REASON_MISSING'));
});

test('质量门只读不改写卡片，也不自动作答', () => {
  const card = goodCard();
  const snapshot = JSON.parse(JSON.stringify(card));
  const result = validateCardQuality(card);
  assert.equal(result.ok, true);
  assert.deepEqual(card, snapshot);
  assert.equal(card.choice, undefined);
  assert.equal(card.answer, undefined);
});

import { readFileSync } from 'node:fs';

const read = rel => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('初始化模板独立携带四项发卡纪律，规则示例不用「同上」省略', () => {
  const docs = [
    read('../docs/scheduling-contract.md'),
    read('../docs/2026-11-13-project-initialization-design.md'),
  ];
  const rules = JSON.parse(read('../examples/rules.example.json'));
  const prompts = rules.rules.map(rule => rule.prompt).filter(prompt => prompt.includes('【发卡纪律'));
  assert.ok(prompts.length >= 2, '规则模板必须至少两处独立携带发卡纪律');
  for (const text of [...docs, ...prompts]) {
    const normalized = text.replace(/\s+/g, '');
    for (const piece of ['产品功能', '个人隐私', '财务', '对外影响', '凭据', '换打法', '工程问题', 'open卡', '重发', '契约错配', '改派']) {
      assert.ok(normalized.includes(piece), `初始化模板缺少发卡纪律要点：${piece}`);
    }
  }
  for (const prompt of prompts) assert.ok(!prompt.includes('同上'), '规则模板不得用「同上」省略发卡纪律');
});

test('初始化模板独立携带审阅分级口径（三条件拦截、四类例外、P3 不拦）', () => {
  for (const rel of ['../docs/scheduling-contract.md', '../docs/2026-11-13-project-initialization-design.md']) {
    const normalized = read(rel).replace(/\s+/g, '');
    assert.ok(!normalized.includes('按P0–P3审阅'), `${rel} 仍是旧口径「按 P0–P3 审阅」`);
    for (const piece of ['会真实发生', '本PR', '后果够级', '合作方', '外部不可信输入', '多租户', '真实资金', '个人隐私', '外部一方', 'P3不拦合并', '已知后续', '必然变红', '回归测试', '不论哪一轮', '占位']) {
      assert.ok(normalized.includes(piece), `${rel} 缺少审阅分级要点：${piece}`);
    }
  }
});

test('assertCardQuality 对不合格卡抛出带错误清单的异常', () => {
  assert.doesNotThrow(() => assertCardQuality(goodCard()));
  assert.throws(() => assertCardQuality({ title: '是否继续？' }), error => {
    assert.ok(error instanceof CardQualityError);
    assert.ok(error.errors.length > 0);
    return true;
  });
});

test('F1/F2 质量硬门槛：单选项与纯知晓占位报 OPTIONS_TOO_FEW，兼容字段别名/字符串 recommendation，正交豁免凭据词', () => {
  // 1) 单选项或「1 个真实选项 + 已处理占位」一律报 OPTIONS_TOO_FEW
  const single = validateCardQuality({
    ...goodCard(),
    options: [{ label: '继续推进', benefit: '本周上线', cost: '需值守两小时' }],
  });
  assert.equal(single.ok, false);
  assert.ok(single.errors.some(e => e.code === 'OPTIONS_TOO_FEW'), JSON.stringify(single.errors));

  const singlePlusAck = validateCardQuality({
    ...goodCard(),
    options: [
      { label: '继续推进', benefit: '本周上线', cost: '需值守两小时' },
      { label: '知道了', benefit: '', cost: '' },
    ],
  });
  assert.equal(singlePlusAck.ok, false);
  assert.ok(singlePlusAck.errors.some(e => e.code === 'OPTIONS_TOO_FEW'));

  // 2) 兼容 gain/pros、price/cons、impact、字符串 recommendation + recommendationReason，且正交豁免不含代码路径/堆栈的 API Key / Token / HTTPS
  const aliased = validateCardQuality({
    title: '是否现在更换华为推送 API Key 与访问 Token 以恢复 HTTPS 远程提醒？',
    text: '旧的 API 密钥和 Token 已到期，HTTPS 通知通道暂停推送。',
    impact: '如果不决定，手机端持续收不到待办通知。',
    options: [
      { label: '立即填入新凭据恢复推送', gain: '手机立即恢复实时提醒', price: '需要花 3 分钟到开放平台生成新密钥' },
      { label: '暂缓到明天上午处理', pros: '今晚无需登录后台操作', cons: '夜间新待办只能在电脑控制台查看' },
    ],
    recommendation: '立即填入新凭据恢复推送',
    recommendationReason: '夜间有批处理任务，及时收到待办提醒更稳妥。',
  });
  assert.equal(aliased.ok, true, `合规字段别名与凭据门禁词不应误拦：${JSON.stringify(aliased.errors)}`);

  // 3) 字符串 recommendation 不属于选项标签时报错
  const mismatch = validateCardQuality({
    ...goodCard(),
    recommendation: '不存在的第三项',
    recommendationReason: '测试推荐项越界',
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some(e => e.code === 'RECOMMENDATION_OPTION_MISMATCH' || e.field === 'recommendation'));

  // 4) 含源码路径或堆栈时，即使出现 API Key 仍必须报 TECH_JARGON
  const leakedCode = validateCardQuality({
    ...goodCard(),
    background: 'src/server.mjs 调用 foo.bar() 校验 API Key 时抛 TypeError 堆栈。',
  });
  assert.equal(leakedCode.ok, false);
  assert.ok(leakedCode.errors.some(e => e.code === 'TECH_JARGON'));
});

test('hasExplicitAuthOrDeviceRequest 识别凭据/真机授权请求，Hub 自动失败通知的报错文本不算', () => {
  assert.equal(hasExplicitAuthOrDeviceRequest({ kind: 'notice', title: '请提供登录密码', text: '需要新的 API Key 才能恢复', options: [] }), true);
  assert.equal(hasExplicitAuthOrDeviceRequest({ kind: 'notice', title: '真机扫码授权', text: '请本人用手机扫码完成设备授权', options: [] }), true);
  assert.equal(hasExplicitAuthOrDeviceRequest({ kind: 'notice', title: '等待人工授权', text: '需要本人确认设备授权', options: ['已授权'] }), true);
  assert.equal(hasExplicitAuthOrDeviceRequest({ kind: 'notice', title: '纯进度提醒', text: '节点已合并，继续推进。', options: [] }), false);
  assert.equal(hasExplicitAuthOrDeviceRequest({ kind: 'notice', key: 'run:45900:failing', title: '「调度会话执行」连续 3 次自动处理没跑完', text: '最近报错：token 刷新超时，仅可点击已处理', options: ['已处理'] }), false);
  assert.equal(hasExplicitAuthOrDeviceRequest('需要验证码才能登录'), true);
  assert.equal(hasExplicitAuthOrDeviceRequest('普通进度通知'), false);
});
