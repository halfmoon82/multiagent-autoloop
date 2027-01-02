import test from 'node:test';
import assert from 'node:assert/strict';
import {
  HUMAN_GATES, DEFAULT_RULES, extractFeatures, routeCard, routeCardAsync, applyRoute,
  shouldHideCardFromHumanTodo, isPureNoticeCard,
} from '../src/card-router.mjs';
import { createCardRouting } from '../src/card-routing.mjs';
import { createCardDelegateStore } from '../src/card-delegate.mjs';

const card = (title, text = '', extra = {}) => ({ id: 1, state: 'open', title, text, options: ['是', '否'], project: '/demo', ...extra });
const ctx = (extra = {}) => ({ rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active', ...extra });

test('调度会话的无待决进度通知交回调度，真正需要人工决策的通知保留', () => {
  const base = { kind: 'notice', lane: 'scheduling:fixture', rule: '调度会话执行', options: [] };
  for (const [title, text] of [
    ['无新待决项', '本轮无需主人裁定的新决策卡；后续节点由控制器自动推进。'],
    ['主工作区已复原', '临时计划文件曾覆盖本地修改，已从 git 恢复，状态与前一轮一致。'],
    ['第七批 DAG 链已建并派单', '保留 8.82 美元付费测试；首节点已进入 dev 派发。'],
    ['PR #250 已合并', '独立审阅未发现 P0–P2，已合并进 main。'],
  ]) {
    const d = routeCard(card(title, text, base), ctx());
    assert.equal(d.route, 'scheduler', title);
    assert.equal(d.autoRoute, true, title);
  }
  for (const [title, text] of [
    ['预算已用完', '需要主人批准增加预算才能继续。'],
    ['主工作区已复原', '仍有未恢复的本地修改，请主人确认是否丢失。'],
    ['需要登录', '请提供验证码。'],
    ['主工作区已复原', '个人隐私内容意外进入公开日志。'],
    ['PR #250 已合并', '凭据泄露到公开仓库。'],
  ]) {
    assert.notEqual(routeCard(card(title, text, base), ctx()).route, 'scheduler', title);
  }
  assert.notEqual(routeCard(card('无新待决项', '后续节点自动推进。', { ...base, fallbackPresented: true }), ctx()).route, 'scheduler');
  assert.notEqual(routeCard(card('无新待决项', '后续节点自动推进。', { ...base, sourceCardId: 1 }), ctx()).route, 'scheduler');
});

for (const options of [[], ['先构建', '先测试']]) {
  test(`合格工程卡未退回时仍可见（${options.length} 个选项）`, () => {
    const c = card('构建与测试顺序确认', '当前构建报错，需要安排测试。', { options });
    const decision = routeCard(c, ctx());
    assert.equal(decision.autoRoute, true);
    assert.equal(Boolean(decision.qualityRejected), false);
    const routing = createCardRouting({ defaultActive: true });
    assert.equal(shouldHideCardFromHumanTodo(c, { mode: 'active' }), false);
    assert.equal(shouldHideCardFromHumanTodo(c, routing), false);
  });

  for (const failure of ['PROJECT_UNRESOLVED', 'DELEGATE_LOOP']) {
    test(`合格工程卡退回失败后仅在有效退避期隐藏（${failure}，${options.length} 个选项）`, async () => {
      let clock = 1000;
      const failures = [];
      const delegateStore = createCardDelegateStore();
      if (failure === 'DELEGATE_LOOP') {
        for (let revision = 1; revision <= 3; revision += 1) {
          delegateStore.set(`prior-${revision}`, { originId: '1', revision, status: 'delegated' });
        }
      }
      const routing = createCardRouting({
        defaultActive: true, delegateStore,
        now: () => clock, retryAfterMs: 100,
        requireProject: true,
        resolveProject: () => failure === 'PROJECT_UNRESOLVED' ? null : '/demo',
        postEvent: async () => { throw new Error('失败卡不得产生新事件'); },
        resolveCard: async () => { throw new Error('失败卡不得结案'); },
        onAudit: entry => failures.push(entry.code),
        onError: error => failures.push(error.code),
      });
      const c = card('构建与测试顺序确认', '当前构建报错，需要安排测试。', { options, revision: 4, originId: 1 });
      assert.deepEqual(await routing.routeOpenCards([c]), []);
      assert.ok(failures.includes(failure), JSON.stringify(failures));
      const decisions = routing.store.decisions();
      assert.equal(decisions.at(-1).route, 'scheduler');
      assert.equal(c.state, 'open');
      assert.equal(shouldHideCardFromHumanTodo(c, routing), true, '有效退避期仍隐藏');
      assert.equal(shouldHideCardFromHumanTodo(c, routing.status()), true);
      clock += 100;
      assert.equal(shouldHideCardFromHumanTodo(c, routing), false, '退避到期后不得永久隐藏');
      assert.equal(shouldHideCardFromHumanTodo(c, routing.status()), false);
    });
  }
}

test('待办过滤保留质量退回、Hub 失败通知及显式抑制，但人工门禁与兜底卡可见', () => {
  const active = { mode: 'active' };
  const single = card('接下来是否继续处理', '等待下一步安排。', { options: ['继续'] });
  assert.equal(shouldHideCardFromHumanTodo(single, active), true);
  const notice = card('自动处理没跑完', '不再自动重试', { key: 'run:42:failing', kind: 'notice', options: ['已处理'] });
  assert.equal(shouldHideCardFromHumanTodo(notice, active), true);
  const normal = card('构建与测试顺序确认');
  for (const key of ['suppressedCardIds', 'delegatedIds', 'backoffIds', 'qualityRejectedIds']) {
    assert.equal(shouldHideCardFromHumanTodo(normal, { ...active, [key]: ['1'] }), true, key);
  }
  const human = card('是否购买付费套餐', '预算需要确认');
  const routing = createCardRouting({ defaultActive: true });
  for (const c of [single, notice, human, { ...single, fallbackPresented: true }]) {
    const want = c === single || c === notice;
    assert.equal(shouldHideCardFromHumanTodo(c, active), want);
    assert.equal(shouldHideCardFromHumanTodo(c, routing), want);
  }
});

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
  const c = card('NoMoTo 修复批：先补界面验收材料，还是暂停这批修复？', '这批修复共 13 个任务，计划已备好，不决定的话影响整体交付进度', { id: 153 });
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

  const bareStructuredObjOpts = {
    id: 702,
    state: 'open',
    title: '接下来采用哪种排期节奏？',
    text: '如果不决定将顺延一天。',
    options: [{ label: '方案甲' }, { label: '方案乙' }],
    project: '/demo',
  };
  const dBare = routeCard(bareStructuredObjOpts, ctx());
  assert.equal(dBare.route, 'scheduler');
  assert.equal(dBare.autoRoute, true);
  assert.equal(dBare.qualityRejected, true);

  const bareStructuredBg = {
    id: 7021,
    state: 'open',
    title: '接下来采用哪种排期节奏？',
    background: '如果不决定将顺延一天。',
    options: ['方案甲', '方案乙'],
    project: '/demo',
  };
  const dBareBg = routeCard(bareStructuredBg, ctx());
  assert.equal(dBareBg.route, 'scheduler');
  assert.equal(dBareBg.autoRoute, true);
  assert.equal(dBareBg.qualityRejected, true);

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

test('真实 Hub ask 卡形态（title/text/字符串 options/recommend/about，无收益代价字段）零误拦回归', async () => {
  const { shouldHideCardFromHumanTodo } = await import('../src/card-router.mjs');
  const activeCtx = ctx({ qualityRewriteCount: 0 });

  // 1) 真实 Hub 门禁 ask 卡（含非问号标题、无“不决定”正文、域名/发布词汇、已结案历史卡 reason 字段、自由文本空选项）
  const realHubGateCards = [
    {
      id: 801,
      kind: 'ask',
      key: 'api-key',
      state: 'open',
      title: '需要 API Key',
      text: '请提供测试网密钥',
      options: ['已配置', '暂缓'],
      recommend: 0,
      about: '留给接着干的自己：拿到密钥后继续验证推送通道',
    },
    {
      id: 802,
      kind: 'ask',
      key: 'oss-release-sync',
      state: 'open',
      title: '对外公开发布：GitHub Release 与 nomoto.socialmore.net 下载站同步确认',
      text: '正式版安装包已就绪，影响线上用户下载升级。',
      options: ['双端同步对外发布', '本次暂不更新下载站'],
      recommend: 0,
      about: '发布窗口核验',
      reason: '历史结案记录字段不得误触发结构化收益代价门',
    },
    {
      id: 803,
      kind: 'ask',
      state: 'open',
      title: '请提供登录密码',
      text: '需要验证码恢复连接',
      options: [],
    },
  ];
  for (const c of realHubGateCards) {
    const d = routeCard(c, activeCtx);
    assert.equal(d.route, 'human', `真实 Hub 门禁卡 #${c.id} 不得被延迟改写或误拦：${JSON.stringify(d)}`);
    assert.equal(d.autoRoute, false);
    assert.equal(shouldHideCardFromHumanTodo(c, { mode: 'active' }), false);
  }

  // 2) 真实 Hub 调度/设计会话非门禁双选/多选 ask 卡（无收益代价字段、正文含“影响：”或技术模块背景）
  const realHubSessionCards = [
    {
      id: 312,
      kind: 'ask',
      state: 'open',
      rule: '调度会话执行',
      thread: 'thread:调度会话执行:scheduling:demo-312',
      title: 'Mac 桌面版关闭窗口或彻底退出后，系统通知应怎样送达？',
      text: '影响：决定常驻菜单栏与系统提醒行为。',
      options: ['关窗口常驻菜单栏持续收通知', '彻底退出后不再收通知'],
      recommend: 0,
      about: '根据主人选择落盘桌面端配置',
    },
    {
      id: 328,
      kind: 'ask',
      state: 'open',
      rule: '设计会话执行',
      thread: 'thread:设计会话执行:design:demo-328',
      title: '离线草稿保留范围确认',
      text: '弱网刷新期间保留未提交文字，选定后进入拆解。',
      options: ['仅当前会话暂存', '跨重启本地保留'],
      recommend: 0,
      about: 'Surface 2 草稿策略',
    },
  ];
  for (const c of realHubSessionCards) {
    const d = routeCard(c, activeCtx);
    assert.equal(d.route, 'human', `真实 Hub 会话决策卡 #${c.id} 必须直通 human：${JSON.stringify(d)}`);
    assert.equal(d.autoRoute, false);
    assert.equal(Boolean(d.qualityRejected), false);
    assert.equal(shouldHideCardFromHumanTodo(c, { mode: 'active' }), false);
  }

  // 3) 非门禁、非调度会话规则的普通双选真实 Hub ask 卡：保持 unknown（autoRoute=false），绝不判 qualityRejected 隐藏吞卡
  const plainProjectAsk = {
    id: 350,
    kind: 'ask',
    state: 'open',
    rule: 'demo-rule',
    title: '确认是否切换夜间巡检窗口',
    text: '所有前置回归已通过，等待窗口确认。',
    options: ['切到凌晨两点', '维持凌晨四点'],
    recommend: 1,
    about: '巡检时间调整',
  };
  const dPlain = routeCard(plainProjectAsk, activeCtx);
  assert.equal(dPlain.route, 'unknown');
  assert.equal(dPlain.autoRoute, false);
  assert.equal(Boolean(dPlain.qualityRejected), false);
  assert.equal(shouldHideCardFromHumanTodo(plainProjectAsk, { mode: 'active' }), false);
});

test('纯通知卡泛化拦截：任意 kind=notice 无 ≥2 真实选项且非凭据/真机授权一律转调度并隐藏待办', () => {
  const activeCtx = { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' };
  const pureNotices = [
    { id: 401, state: 'open', kind: 'notice', title: '进度更新', text: '节点已完成一半，正在继续。', options: [], project: '/demo' },
    { id: 402, state: 'open', kind: 'notice', title: '任务完成', text: '本轮所有步骤已执行完毕。', options: ['知道了'], project: '/demo' },
    { id: 403, state: 'open', kind: 'notice', title: '状态同步', text: '服务健康检查正常。', options: [], project: '/demo' },
    { id: 404, state: 'open', kind: 'notice', title: '普通提醒', text: '记得查看最新构建产物。', options: ['已处理'], project: '/demo' },
    { id: 405, state: 'open', kind: 'notice', title: '后台已同步', text: '数据同步完成。', options: [], lane: 'scheduling:demo', project: '/demo' },
  ];
  for (const c of pureNotices) {
    assert.equal(isPureNoticeCard(c), true, `#${c.id} 应为纯通知卡`);
    const d = routeCard(c, activeCtx);
    assert.equal(d.route, 'scheduler', `#${c.id} 必须转调度：${JSON.stringify(d)}`);
    assert.equal(d.autoRoute, true);
    assert.equal(d.pureNotice, true);
    assert.equal(shouldHideCardFromHumanTodo(c, { mode: 'active' }), true, `#${c.id} 不得进入待我处理`);
  }

  // 真正 ≥2 选项的 notice 决策卡保留给主人
  const decisionNotice = { id: 411, state: 'open', kind: 'notice', title: '发布窗口确认', text: '今晚发布还是明早发布？', options: ['今晚发布', '明早发布'], project: '/demo' };
  assert.equal(isPureNoticeCard(decisionNotice), false);
  const dDecision = routeCard(decisionNotice, activeCtx);
  assert.notEqual(dDecision.route, 'scheduler');
  assert.equal(shouldHideCardFromHumanTodo(decisionNotice, { mode: 'active' }), false);

  // 凭据/密钥/真机授权请求不能被吞
  const authNotice = { id: 412, state: 'open', kind: 'notice', title: '需要登录授权', text: '请提供验证码或扫码完成真机授权。', options: [], project: '/demo' };
  assert.equal(isPureNoticeCard(authNotice), false);
  const dAuth = routeCard(authNotice, activeCtx);
  assert.equal(dAuth.route, 'human');
  assert.equal(shouldHideCardFromHumanTodo(authNotice, { mode: 'active' }), false);

  // fallbackPresented 与重新升级卡不得当纯通知
  const fallbackNotice = { id: 413, state: 'open', kind: 'notice', title: '进度更新', text: '节点已完成一半，正在继续。', options: [], fallbackPresented: true, project: '/demo' };
  assert.equal(isPureNoticeCard(fallbackNotice), false);
  assert.notEqual(routeCard(fallbackNotice, activeCtx).route, 'scheduler');
  const reescalatedNotice = { id: 414, state: 'open', kind: 'notice', title: '进度更新', text: '节点已完成一半，正在继续。', options: [], sourceCardId: 401, revision: 2, project: '/demo' };
  assert.equal(isPureNoticeCard(reescalatedNotice), false);
  assert.notEqual(routeCard(reescalatedNotice, activeCtx).route, 'scheduler');
});

test('审阅返工回归：Hub 失败/停止通知卡与财务/待确认 notice 不得判为纯通知', () => {
  const activeCtx = { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' };
  // 无 key 缺省时按标题/正文识别 Hub 停止通知（未出现「失败/报错」字样）仍不得当纯通知
  const stoppedNoKeyword = {
    id: 420, state: 'open', kind: 'notice',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '已停止自动重试，仅可点击已处理。', options: ['已处理'], project: '/demo',
  };
  assert.equal(isPureNoticeCard(stoppedNoKeyword), false, 'Hub 停止通知不得当纯通知');
  const dStopped = routeCard(stoppedNoKeyword, activeCtx);
  assert.equal(dStopped.route, 'scheduler');
  assert.equal(dStopped.autoRoute, true);
  assert.notEqual(dStopped.pureNotice, true, '应走 Hub 失败通知自愈而非纯通知收口');

  const hubKeyNotice = {
    id: 421, state: 'open', kind: 'notice', key: 'run:45001:stopped',
    title: '任务异常提醒', text: '请排查', options: [], project: '/demo',
  };
  assert.equal(isPureNoticeCard(hubKeyNotice), false);
  assert.equal(routeCard(hubKeyNotice, activeCtx).pureNotice, undefined);

  // 正文风险词补充：没跑完 / 已停止自动重试 / 异常 / 请排查
  for (const text of ['本轮任务没跑完，等待后续处理。', '已停止自动重试。', '后台出现异常。', '请排查本次结果。']) {
    const c = { id: 422, state: 'open', kind: 'notice', title: '进度更新', text, options: [], project: '/demo' };
    assert.equal(isPureNoticeCard(c), false, `含风险词「${text}」不得当纯通知`);
  }

  // 财务确认 notice 不得当纯通知（不再豁免 finance 门禁，并补齐 付费/套餐/费用/报销/请确认/待确认）
  for (const [title, text] of [
    ['请确认付费套餐升级', '升级后按月计费。'],
    ['待确认费用报销', '本月差旅报销待处理。'],
    ['套餐升级提醒', '新的付费套餐已就绪。'],
    ['费用提醒', '本月费用已出。'],
    ['待确认', '请确认是否继续。'],
  ]) {
    const c = { id: 423, state: 'open', kind: 'notice', title, text, options: [], project: '/demo' };
    assert.equal(isPureNoticeCard(c), false, `财务/待确认 notice 不得当纯通知：${title}`);
    const d = routeCard(c, activeCtx);
    assert.notEqual(d.pureNotice, true, `不得走纯通知收口：${title}`);
    assert.notEqual(d.route, 'scheduler', `财务/待确认 notice 必须留给主人：${title}`);
  }

  // 财务词不得误伤 PR #1603 调度进度正例与既有纯通知样本
  const progress = { kind: 'notice', lane: 'scheduling:fixture', rule: '调度会话执行', options: [], title: '第七批 DAG 链已建并派单', text: '保留 8.82 美元付费测试；首节点已进入 dev 派发。' };
  assert.equal(isPureNoticeCard(progress), false, '调度进度通知含「付费测试」应走既有调度进度豁免而非纯通知');
  assert.equal(routeCard(progress, activeCtx).route, 'scheduler');
  assert.equal(routeCard(progress, activeCtx).autoRoute, true);
  const plain = { id: 424, state: 'open', kind: 'notice', title: '进度更新', text: '节点已完成一半，正在继续。', options: [], project: '/demo' };
  assert.equal(isPureNoticeCard(plain), true);
});

test('审阅返工回归(P2-1)：纯通知里的否定措辞「无异常/不需要人工处理」不误命中风险词', () => {
  const activeCtx = { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' };
  const pure = [
    { id: 431, state: 'open', kind: 'notice', title: '定时巡检完成', text: '本次检查无异常，不需要人工处理。', options: [], project: '/demo' },
    { id: 432, state: 'open', kind: 'notice', title: '巡检完成', text: '本轮没有失败项，无需人工介入。', options: [], project: '/demo' },
    { id: 433, state: 'open', kind: 'notice', title: '巡检完成', text: '未发现报错，无待处理事项。', options: [], project: '/demo' },
  ];
  for (const c of pure) {
    assert.equal(isPureNoticeCard(c), true, `#${c.id} 否定措辞不应误命中风险词`);
    const d = routeCard(c, activeCtx);
    assert.equal(d.route, 'scheduler');
    assert.equal(d.pureNotice, true);
    assert.equal(shouldHideCardFromHumanTodo(c, { mode: 'active' }), true);
  }
  // 否定措辞之后仍有真实风险/决策诉求时不得当纯通知
  const stillRisk = [
    { id: 434, state: 'open', kind: 'notice', title: '巡检完成', text: '本次检查无异常，但仍有 2 项失败待排查。', options: [], project: '/demo' },
    { id: 435, state: 'open', kind: 'notice', title: '巡检完成', text: '无需人工处理，但请确认是否升级付费套餐。', options: [], project: '/demo' },
    { id: 436, state: 'open', kind: 'notice', title: '巡检完成', text: '没有失败，需要主人决定是否发布公告。', options: [], project: '/demo' },
  ];
  for (const c of stillRisk) assert.equal(isPureNoticeCard(c), false, `#${c.id} 真实风险不得当纯通知`);
});
