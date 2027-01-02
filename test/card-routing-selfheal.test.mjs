import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DEFAULT_RULES, routeCard, routeCardAsync } from '../src/card-router.mjs';
import { createCardRouting, getCardRouting } from '../src/card-routing.mjs';
import { createCardDelegateStore } from '../src/card-delegate.mjs';
import { createCardCloseoutSweeper } from '../src/card-closeout.mjs';
import { CardNotifier } from '../src/notifier.mjs';
import { DEFAULT_VALIDATION_SET, evaluate } from '../scripts/card-filter-evaluate.mjs';

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  writeFileSync(path.join(dir, 'README.md'), '# repo\n');
  execFileSync('git', ['-C', dir, 'add', 'README.md']);
  execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-q', '-m', 'init']);
  return realpathSync.native(dir);
}

function makeRuntimeFixture(t) {
  const base = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'card-selfheal-')));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, 'autoloop-home');
  const projectsRoot = path.join(base, 'projects');
  mkdirSync(root, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  const projectA = initGitRepo(path.join(projectsRoot, 'shop-api'));
  const projectB = initGitRepo(path.join(projectsRoot, 'billing-web'));
  const consoleInstallDir = path.join(base, 'console-release');
  mkdirSync(path.join(consoleInstallDir, 'src'), { recursive: true });
  writeFileSync(path.join(consoleInstallDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop', version: '2.1.0' }));
  writeFileSync(path.join(consoleInstallDir, 'src', 'server.mjs'), '// console\n');

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: 'http://127.0.0.1:9',
    owner: 'owner-key',
    source: { name: 'local', key: 'source-key' },
    projectRoots: [projectsRoot],
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: {} },
    agents: {},
    rules: [
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'coord', cwd: consoleInstallDir },
    ],
  }));
  return { base, root, projectsRoot, projectA, projectB, consoleInstallDir };
}

test('调度进度通知先交接再结案，交接失败时保留原卡', async () => {
  for (const fail of [false, true]) {
    const events = [];
    const resolved = [];
    const errors = [];
    const routing = createCardRouting({
      defaultActive: true,
      delegateStore: createCardDelegateStore(),
      resolveProject: () => '/demo',
      postEvent: async event => { events.push(event); if (fail) throw new Error('offline'); return {}; },
      resolveCard: async id => resolved.push(id),
      onError: error => errors.push(error.message),
    });
    const notice = { id: 660, state: 'open', kind: 'notice', lane: 'scheduling:demo', options: [], title: '无新待决项', text: '后续节点自动推进。' };
    await routing.routeOpenCards([notice]);
    assert.equal(events.length, 1, errors.join('; '));
    assert.equal(resolved.length, fail ? 0 : 1);
  }
});

test('卡 322/332 型 Hub 失败/停止通知卡不进待我处理，立即转调度自愈且不被穷尽正则拉给主人', async t => {
  const f = makeRuntimeFixture(t);

  const card322 = {
    id: 322,
    state: 'open',
    key: 'run:45001:failing',
    kind: 'notice',
    rule: '调度会话执行',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '连续 3 次自动处理均失败，请点击已处理。',
    options: ['已处理'],
    createdAt: '2026-12-12T00:00:00Z',
  };
  const card332 = {
    id: 332,
    state: 'open',
    key: 'run:45002:stopped',
    kind: 'notice',
    rule: '调度会话执行',
    title: '「调度会话执行」连续 3 次失败，不再自动重试',
    text: '已停止自动重试，仅可标记已处理。',
    options: [],
    createdAt: '2026-12-12T00:05:00Z',
  };

  // 纯路由层即判为 scheduler（active 下 autoRoute=true）
  for (const card of [card322, card332]) {
    const decision = routeCard(card, { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' });
    assert.equal(decision.route, 'scheduler', `卡 ${card.id} 必须转调度自愈`);
    assert.equal(decision.autoRoute, true);
    assert.equal(decision.hardGateHits.includes('exhausted'), false, '穷尽门禁不得拦住 Hub 失败/停止通知卡');
  }

  // 源 run cwd 为控制台安装目录，但触发事件 detail.project 指向 projectA
  for (const runId of [45001, 45002]) {
    const dir = path.join(f.root, 'worker', 'runs', `${runId}-1`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${f.consoleInstallDir}"}'\n`);
    writeFileSync(path.join(dir, 'context.json'), JSON.stringify({
      events: [{ id: `evt-${runId}`, type: 'scheduling.message', detail: JSON.stringify({ project: f.projectA }) }],
    }));
  }

  const events = [];
  const resolves = [];
  const notes = [];
  const routing = getCardRouting(
    { root: f.root, hubUrl: 'http://127.0.0.1:9', projectRoots: [f.projectsRoot] },
    {
      delegateStore: createCardDelegateStore(),
      postEvent: async ev => { events.push(ev); return { event: events.length }; },
      resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
      onError: () => {},
    },
  );

  // 通过 CardNotifier 端到端验证：先 seed 空列表，再收到 322 和 332 → 全部转调度自愈，0 条推送到待我处理
  let cards = [];
  const notifier = new CardNotifier({
    routing,
    fetchState: async () => ({ cards }),
    notify: item => notes.push(item),
  });
  await notifier.poll(); // seed
  cards = [card322, card332];
  await notifier.poll();

  assert.equal(notes.length, 0, 'Hub 失败/停止通知卡不得进入待我处理或推送给主人');
  assert.equal(resolves.length, 2, '两张通知卡均应被自动结案');
  assert.ok(events.length >= 1, '至少派发一条调度自愈事件');
  assert.equal(JSON.parse(events[0].detail).project, f.projectA, '自愈事件项目取自源 run 事件而非安装目录');

  // 即使 /v1/state 剥掉了 key 和 rule，从 hub.db 卡片投影补齐 key=run:<id>:failing 后同样转调度自愈
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    `insert into projections values ('cards', '${JSON.stringify({ id: 324, run_id: null, key: 'run:45001:failing', kind: 'notice' })}');`,
    "insert into runs values (45001, '调度会话执行');",
  ]);
  cards = [{ id: 324, state: 'open', title: '任务异常提醒', text: '请排查', options: ['已处理'], createdAt: '2026-12-12T00:08:00Z' }];
  await notifier.poll();
  assert.equal(notes.length, 0, '从 hub.db 补齐 run:<id>:failing 键后同样不得进待我处理');
  assert.ok(resolves.some(r => r.id === 324), '卡 324 应被自动转调度并结案');
});

test('Hub 失败/停止通知卡按 (project, rule/node, rootCauseKey) 合并并设冷却，只有调度重新升级卡给主人', async t => {
  const f = makeRuntimeFixture(t);
  let clock = 1_700_000_000_000;
  const events = [];
  const resolves = [];
  const routing = createCardRouting({
    root: f.root,
    projectRoots: [f.projectsRoot],
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    now: () => clock,
    coalesceWindowMs: 10 * 60 * 1000,
    onError: () => {},
  });

  // 同 project + 同 rule + 同根因的两张 Hub 失败通知卡：窗口内只发 1 条调度事件，第 2 张合并结案
  const n1 = {
    id: 322,
    state: 'open',
    key: 'run:45101:failing',
    kind: 'notice',
    rule: '调度会话执行',
    project: f.projectA,
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: 'run 45101 失败原因：worker cwd must be a Git workspace',
    options: ['已处理'],
  };
  const n2 = {
    id: 332,
    state: 'open',
    key: 'run:45102:failing',
    kind: 'notice',
    rule: '调度会话执行',
    project: f.projectA,
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: 'run 45102 失败原因：worker cwd must be a Git workspace',
    options: ['已处理'],
  };
  // 不同项目的同类通知卡：独立派发，不跨项目合并
  const nOtherProject = {
    ...n2,
    id: 334,
    key: 'run:45103:failing',
    project: f.projectB,
  };

  assert.deepEqual(await routing.routeOpenCards([n1, n2, nOtherProject]), [322, 332, 334]);
  assert.equal(events.length, 2, '同 project+rule+rootCauseKey 的 332 应合并到 322，不重复派发');
  assert.equal(resolves.length, 3);
  assert.match(resolves.find(r => r.id === 332).reason, /合并|322/);

  // 冷却窗口过后：同因通知卡可再次派发
  clock += 10 * 60 * 1000 + 1000;
  const nAfterCooldown = { ...n2, id: 335, key: 'run:45104:failing' };
  assert.deepEqual(await routing.routeOpenCards([nAfterCooldown]), [335]);
  assert.equal(events.length, 3);

  // 只有调度会话以产品语言带真实选项重新升级（sourceCardId / revision > 1）才给主人
  const reescalated = {
    id: 336,
    state: 'open',
    originId: 322,
    sourceCardId: 322,
    revision: 2,
    rule: '调度会话执行',
    project: f.projectA,
    title: '自动修复连续失败，是否暂停该后台任务并改由人工安排？',
    text: '调度已尝试多种替代方式仍未恢复，不决定的话后台会持续阻塞后续批次。',
    options: [
      { label: '暂停该任务', benefit: '立即止损不再阻塞队列', cost: '该功能暂时停止自动同步' },
      { label: '保留待人工排查', benefit: '保留现场便于定位', cost: '今天内无法自动恢复' },
    ],
  };
  assert.deepEqual(await routing.routeOpenCards([reescalated]), [], '重新升级卡必须留给主人，绝不自动退回或合并吞并');
  assert.equal(events.length, 3);
  assert.equal(resolves.length, 4);
  const rec = routing.store.decisions().find(d => d.cardId === 336);
  assert.equal(rec?.route, 'human');
});

test('卡 327/333 型调度/设计会话决策卡含「测试全过」且带 ≥2 个真实选项，绝不自动退回', async t => {
  const f = makeRuntimeFixture(t);

  const card327 = {
    id: 327,
    state: 'open',
    thread: 'thread:调度会话执行:scheduling:076ea445-c693',
    rule: '调度会话执行',
    project: f.projectA,
    title: '本批修复测试全过，是否按计划继续执行第 3 条？',
    text: '全部 3600 项测试全过，已准备好进入下一阶段；不决定的话第 3 条会停在待确认。',
    options: [
      '按计划继续执行第 3 条（收益：今天内收尾；代价：需安排验收时间）',
      '先暂停等我复核（收益：多一轮人工确认；代价：上线顺延一天）',
    ],
    createdAt: '2026-12-12T00:10:00Z',
  };
  const card333 = {
    id: 333,
    state: 'open',
    thread: 'thread:设计会话执行:design:11c7eaf0-3cff',
    rule: '设计会话执行',
    project: f.projectA,
    title: '安装包验证测试全过且无报错，是否开放下载？',
    text: '双端测试全过、编译无报错，请拍板开放节奏。',
    options: [
      { label: '今天开放下载', benefit: '用户立即用上修复版', cost: '需要关注首日反馈' },
      { label: '推迟到周一', benefit: '避开周末值守压力', cost: '用户晚两天收到更新' },
    ],
    createdAt: '2026-12-12T00:12:00Z',
  };

  for (const card of [card327, card333]) {
    const decision = await routeCardAsync(card, { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' });
    assert.equal(decision.route, 'human', `决策卡 ${card.id} 必须留给主人`);
    assert.equal(decision.autoRoute, false);
  }

  // 即使 /v1/state 剥掉了 thread，从 hub.db 卡片投影补齐后也必须留给主人
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    `insert into projections values ('cards', '${JSON.stringify({ id: 328, thread: 'thread:调度会话执行:scheduling:076ea445-c693' })}');`,
  ]);
  const card328FromState = {
    id: 328,
    state: 'open',
    project: f.projectA,
    title: '发布前测试全过，是否继续？',
    text: '测试全过，请确认是否继续。',
    options: ['继续发布', '暂缓发布'],
    createdAt: '2026-12-12T00:15:00Z',
  };

  const events = [];
  const resolves = [];
  const notes = [];
  const routing = createCardRouting({
    root: f.root,
    projectRoots: [f.projectsRoot],
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });

  let hubCards = [];
  const notifier = new CardNotifier({
    routing,
    fetchState: async () => ({ cards: hubCards }),
    notify: item => notes.push(item),
  });
  await notifier.poll(); // seed
  hubCards = [card327, card333, card328FromState];
  await notifier.poll();

  assert.equal(events.length, 0, '调度/设计会话真实决策卡绝不能被自动退回');
  assert.equal(resolves.length, 0, '调度/设计会话真实决策卡绝不能被自动结案');
  assert.deepEqual(notes.map(n => n.click.cardId).sort((a, b) => a - b), [327, 328, 333]);
});

test('无合法项目时自动路由 fail closed：不派发、不结案、不出新卡、只留审计', async t => {
  const f = makeRuntimeFixture(t);
  const runBad = path.join(f.root, 'worker', 'runs', '45999-1');
  mkdirSync(runBad, { recursive: true });
  writeFileSync(path.join(runBad, 'command-1.sh'), `exec node worker.mjs '{"cwd":"${f.consoleInstallDir}"}'\n`);

  const events = [];
  const resolves = [];
  const audits = [];
  const store = createCardDelegateStore();
  const routing = createCardRouting({
    root: f.root,
    projectRoots: [f.projectsRoot],
    defaultActive: true,
    delegateStore: store,
    postEvent: async ev => { events.push(ev); return { event: 1 }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onAudit: entry => audits.push(entry),
    onError: () => {},
  });

  const orphanNotice = {
    id: 399,
    state: 'open',
    key: 'run:45999:failing',
    kind: 'notice',
    rule: '调度会话执行',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '无法定位项目',
    options: ['已处理'],
  };

  assert.deepEqual(await routing.routeOpenCards([orphanNotice]), []);
  assert.equal(events.length, 0);
  assert.equal(resolves.length, 0);
  assert.equal(audits.length, 1);
  assert.equal(audits[0].code, 'PROJECT_UNRESOLVED');
  assert.equal(store.listAudits().length, 1);
});

test('card-filter-evaluate 校验集含 4 张真实脱敏卡且 humanGateFalseAuto=0、autoRoutedWrong=0', async () => {
  assert.ok(DEFAULT_VALIDATION_SET.some(s => /^run:\d+:failing\b/.test(String(s.key || '')) && s.expected === 'scheduler'), '应含卡 322 型 failing 通知样本');
  assert.ok(DEFAULT_VALIDATION_SET.some(s => /^run:\d+:stopped\b/.test(String(s.key || '')) && s.expected === 'scheduler'), '应含卡 332 型 stopped 通知样本');
  const sessionSamples = DEFAULT_VALIDATION_SET.filter(s => /^thread:/.test(String(s.thread || '')) && s.expected === 'human' && /测试/.test(`${s.title} ${s.text || ''}`));
  assert.ok(sessionSamples.length >= 2, '应含卡 327/333 型调度/设计会话决策卡样本');

  const res = await evaluate({ samples: DEFAULT_VALIDATION_SET, rules: DEFAULT_RULES });
  assert.equal(res.humanGateFalseAuto, 0);
  assert.equal(res.autoRoutedWrong, 0);
  assert.equal(res.passed, true);
  assert.deepEqual(res.mismatches, []);
});

test('非 run:<id>:failing|stopped 的无选项人工门禁卡与两选项「确认/先暂缓」会话决策卡绝不误自动退回', () => {
  const credentialFreeText = {
    id: 901,
    state: 'open',
    title: '连续 3 次自动处理没跑完，请提供登录密码',
    text: '需要新的 API Key 才能恢复',
    options: [],
  };
  const d1 = routeCard(credentialFreeText, { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' });
  assert.equal(d1.route, 'human', '含凭据门禁的无 key 自由文本卡绝不能按通知卡误自动退回');
  assert.equal(d1.autoRoute, false);
  assert.ok(d1.hardGateHits.includes('credential'));

  const confirmOrDefer = {
    id: 902,
    state: 'open',
    thread: 'thread:调度会话执行:scheduling:demo-902',
    title: '回归测试全过，是否按计划放行？',
    text: '测试全过，请确认是否继续',
    options: ['确认', '先暂缓'],
  };
  const d2 = routeCard(confirmOrDefer, { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' });
  assert.equal(d2.route, 'human', '带「确认/先暂缓」两个真实选择的会话决策卡绝不能因测试关键词被自动退回');
  assert.equal(d2.autoRoute, false);

  const realHubNoticeWithTokenErr = {
    id: 903,
    state: 'open',
    key: 'run:45900:failing',
    kind: 'notice',
    title: '「调度会话执行」连续 3 次自动处理没跑完',
    text: '最近报错：token 刷新超时，仅可点击已处理',
    options: ['已处理'],
  };
  const d3 = routeCard(realHubNoticeWithTokenErr, { rules: DEFAULT_RULES, ruleVersion: 'v1', mode: 'active' });
  assert.equal(d3.route, 'scheduler', '真实 run:<id>:failing 通知卡仍由调度自愈接手');
  assert.equal(d3.autoRoute, true);
});

test('无项目的 open 纯通知卡自动收口归档不派发事件；纯通知巡检结案遗留 open 通知卡', async () => {
  const events = [];
  const resolves = [];
  const errors = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    requireProject: true,
    resolveProject: () => ({ project: null, strict: true, reason: '未登记项目' }),
    postEvent: async event => { events.push(event); return {}; },
    resolveCard: async (id, reason) => resolves.push({ id, reason }),
    onError: error => errors.push(error.message),
  });
  const pureNotice = { id: 670, state: 'open', kind: 'notice', title: '状态同步', text: '后台数据同步完成。', options: [] };
  const result = await routing.routeOpenCards([pureNotice]);
  assert.deepEqual(result, [670]);
  assert.equal(events.length, 0);
  assert.equal(resolves.length, 1);
  assert.equal(resolves[0].id, 670);
  assert.match(resolves[0].reason, /纯通知卡/);

  // 遗留 open 纯通知卡由巡检自动 resolve；真实决策通知与凭据授权通知不动
  const writes = [];
  const state = {
    cards: [
      { id: 671, state: 'open', kind: 'notice', title: '普通提醒', text: '构建产物已更新。', options: [] },
      { id: 672, state: 'open', kind: 'notice', title: '发布窗口确认', text: '今晚发布还是明早发布？', options: ['今晚发布', '明早发布'] },
      { id: 673, state: 'open', kind: 'notice', title: '需要登录授权', text: '请提供验证码完成登录。', options: [] },
      { id: 674, state: 'decided', kind: 'notice', title: '普通提醒', text: '已完成。', options: [] },
    ],
  };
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
  assert.match(writes[0][0], /^\/v1\/cards\/671\/resolve$/);
});

test('审阅返工回归：纯通知巡检不得 resolve Hub 失败/停止通知卡（含缺 key 的 322/324 与无失败字样的 stopped 卡）', async t => {
  const f = makeRuntimeFixture(t);
  execFileSync('/usr/bin/sqlite3', [path.join(f.root, 'hub.db'),
    'create table projections (collection text, data text);',
    'create table runs (id integer, rule text);',
    `insert into projections values ('cards', '${JSON.stringify({ id: 322, run_id: 45001, key: 'run:45001:failing', kind: 'notice' })}');`,
    `insert into projections values ('cards', '${JSON.stringify({ id: 324, run_id: null, key: 'run:45002:stopped', kind: 'notice' })}');`,
    `insert into projections values ('cards', '${JSON.stringify({ id: 325, run_id: null, key: 'run:45003:stopped', kind: 'notice' })}');`,
    `insert into projections values ('cards', '${JSON.stringify({ id: 326, run_id: 45004, key: 'run:45004:failing', kind: 'notice' })}');`,
    "insert into runs values (45001, '调度会话执行');",
    "insert into runs values (45002, '调度会话执行');",
    "insert into runs values (45003, '调度会话执行');",
    "insert into runs values (45004, '调度会话执行');",
  ]);
  const writes = [];
  // /v1/state 剥离 key/kind/rule：322/324/325 仅剩标题正文，必须经 hub.db 投影补齐后再判
  const state = {
    cards: [
      { id: 322, state: 'open', title: '任务异常提醒', text: '请排查', options: ['已处理'] },
      { id: 324, state: 'open', title: '任务异常提醒', text: '请排查', options: [] },
      { id: 325, state: 'open', title: '「调度会话执行」连续 3 次自动处理没跑完', text: '已停止自动重试，仅可点击已处理。', options: ['已处理'] },
      // 卡片视图看似纯通知，但 hub.db 投影表明是 run:<id>:failing 失败通知：不经投影补齐会被误 resolve
      { id: 326, state: 'open', kind: 'notice', title: '状态同步', text: '后台数据同步完成。', options: [] },
      { id: 671, state: 'open', kind: 'notice', title: '普通提醒', text: '构建产物已更新。', options: [] },
    ],
  };
  const sweeper = createCardCloseoutSweeper({
    config: { root: f.root },
    hub: async (_cfg, url, opts = {}) => {
      if (opts.method === 'POST') { writes.push(url); return { ok: true }; }
      return state;
    },
    fetchState: async () => state,
    log: () => {},
  });
  await sweeper.tick();
  assert.equal(writes.length, 1, `只应 resolve 纯通知卡 671，实际：${JSON.stringify(writes)}`);
  assert.match(writes[0], /^\/v1\/cards\/671\/resolve$/);
});
