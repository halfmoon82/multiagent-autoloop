import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createCardRouting } from '../src/card-routing.mjs';
import { createCardDelegateStore } from '../src/card-delegate.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const eng = (id, extra = {}) => ({ id, state: 'open', title: '修复构建报错', text: '测试失败，需要修复 bug', project: '/w/demo', ...extra });
const gate = id => ({ id, state: 'open', title: '修复 bug 需要提供登录密码', text: '请给出密码', project: '/w/demo' });

function setup({ activate = true, fail = false } = {}) {
  const events = []; const resolves = [];
  const routing = createCardRouting({
    delegateStore: createCardDelegateStore(),
    postEvent: async event => { if (fail) throw new Error('hub down'); events.push(event); return { runId: 1 }; },
    resolveCard: async (id, reason) => { resolves.push({ id, reason }); },
    onError: () => {},
  });
  if (activate) {
    const v = routing.store.createVersion({ rules: [{ id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.9 }] });
    routing.store.recordValidation(v.version, { total: 17, humanGateFalseAuto: 0, passed: true });
    routing.activate(v.version);
  }
  return { routing, events, resolves };
}

test('active 版本下工程类开放卡自动退回调度并留脱敏决策记录', async () => {
  const { routing, events, resolves } = setup();
  const delegated = await routing.routeOpenCards([eng(1)]);
  assert.deepEqual(delegated, [1]);
  assert.equal(events.length, 1);
  assert.equal(resolves.length, 1);
  const [record] = routing.store.decisions();
  assert.equal(record.route, 'scheduler');
  assert.equal(record.mode, 'active');
  assert.equal(record.ruleVersion, 'v1');
  assert.doesNotMatch(JSON.stringify(record), /密码|测试失败|修复构建/);
});

test('无生效版本即 shadow：卡片不动，但记录影子决策', async () => {
  const { routing, events, resolves } = setup({ activate: false });
  assert.deepEqual(await routing.routeOpenCards([eng(1)]), []);
  assert.equal(events.length + resolves.length, 0);
  assert.equal(routing.store.decisions()[0].mode, 'shadow');
});

test('命中人工门禁词绝不自动交调度', async () => {
  const { routing, events, resolves } = setup();
  assert.deepEqual(await routing.routeOpenCards([gate(2)]), []);
  assert.equal(events.length + resolves.length, 0);
  assert.equal(routing.store.decisions()[0].route, 'human');
});

test('同一卡重复轮询只记一条决策，且不重复派发', async () => {
  const { routing, events } = setup();
  await routing.routeOpenCards([eng(1)]);
  await routing.routeOpenCards([eng(1)]);
  assert.equal(routing.store.decisions().length, 1);
  assert.equal(events.length, 1);
});

test('退回失败不抛出、卡片保持开放，退避期内不重试', async () => {
  const { routing, events } = setup({ fail: true });
  let calls = 0;
  const r = createCardRouting({ store: routing.store, postEvent: async () => { calls += 1; throw new Error('x'); }, resolveCard: async () => {}, delegateStore: createCardDelegateStore(), onError: () => {} });
  assert.deepEqual(await r.routeOpenCards([eng(1)]), []);
  await r.routeOpenCards([eng(1)]);
  assert.equal(calls, 1);
  assert.equal(events.length, 0);
});

test('重启后从持久化文件恢复版本与模式', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-routing-')), 'sub', 'store.json');
  const make = () => createCardRouting({ persistFile: file, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  const a = make();
  const v = a.store.createVersion({ rules: [{ id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.9 }] });
  a.store.recordValidation(v.version, { total: 17, humanGateFalseAuto: 0, passed: true });
  a.activate(v.version);
  const b = make();
  assert.equal(b.status().mode, 'active');
  assert.equal(b.status().version, 'v1');
});

test('activate 不再要求评测通过；rollback 回到 shadow', async () => {
  const { routing } = setup({ activate: false });
  const v1 = routing.store.createVersion({ rules: [] });
  assert.equal(routing.activate(v1.version).mode, 'active');
  assert.equal(routing.rollback().mode, 'shadow');
});

test('API：GET 状态、activate/rollback；写入需控制台标记', async () => {
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const root = mkdtempSync(path.join(tmpdir(), 'card-routing-api-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const routing = createCardRouting({ postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  const bad = routing.store.createVersion({ rules: [] });
  const good = routing.store.createVersion({ rules: [] });
  routing.store.recordValidation(good.version, { total: 17, humanGateFalseAuto: 0, passed: true });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', root, cardRouting: routing });
  const url = await listen(server);
  const headers = { 'x-console-request': '1', 'content-type': 'application/json' };
  const post = (p, body) => fetch(`${url}${p}`, { method: 'POST', headers, body: JSON.stringify(body) });
  try {
    const status = await (await fetch(`${url}/api/card-router`)).json();
    assert.equal(status.mode, 'shadow');
    assert.equal((await fetch(`${url}/api/card-router/activate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"version":"v2"}' })).status, 403);
    assert.equal((await post('/api/card-router/activate', { version: bad.version })).status, 200, '未评测的版本也能激活（评测只记录）');
    assert.equal((await post('/api/card-router/activate', { version: 'v99' })).status, 404);
    assert.equal((await post('/api/card-router/activate', {})).status, 400);
    const ok = await post('/api/card-router/activate', { version: good.version });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).mode, 'active');
    const back = await (await post('/api/card-router/rollback', {})).json();
    assert.equal(back.mode, 'active'); assert.equal(back.version, bad.version, '回滚到上一生效版本');
    assert.equal((await (await post('/api/card-router/rollback', {})).json()).mode, 'shadow');
  } finally { await close(server); await close(hub.server); }
});

// ---- 发布入口（issue #93）：评测通过才注册版本、原子落盘、不默认 activate、幂等 ----
const PUB_RULES = () => [{ id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.9 }];
const pubRouting = file => createCardRouting({
  persistFile: file, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {},
});

test('publish：评测通过才注册 v1（parentVersion=null），不默认 activate，原子落盘', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-pub-')), 'card-router', 'store.json');
  const routing = pubRouting(file);
  const r = await routing.publish({ rules: PUB_RULES() });
  assert.equal(r.published, true);
  assert.equal(r.created, true);
  assert.equal(r.version, 'v1');
  assert.equal(r.mode, 'shadow', '发布不得自动 activate');
  const v1 = routing.store.getVersion('v1');
  assert.equal(v1.parentVersion, null);
  assert.equal(v1.validation.passed, true);
  assert.equal(v1.validation.humanGateFalseAuto, 0);
  assert.equal(routing.status().mode, 'shadow');
  assert.ok(existsSync(file));
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(disk.versions.length, 1);
  assert.equal(disk.versions[0].version, 'v1');
  assert.equal(disk.versions[0].validation.passed, true);
});

test('publish 幂等：同规则重复发布不产生 v2；规则变化才生成 v2 并带 parentVersion', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-pub-')), 'card-router', 'store.json');
  const routing = pubRouting(file);
  const rulesA = PUB_RULES();
  const first = await routing.publish({ rules: rulesA });
  const again = await routing.publish({ rules: rulesA });
  assert.equal(again.published, true);
  assert.equal(again.created, false);
  assert.equal(again.version, first.version);
  assert.equal(routing.store.versions().length, 1);
  const rulesB = [{ id: 'eng-test', route: 'scheduler', tags: ['eng:test'], confidence: 0.9 }];
  const second = await routing.publish({ rules: rulesB });
  assert.equal(second.created, true);
  assert.equal(second.version, 'v2');
  assert.equal(routing.store.getVersion('v2').parentVersion, 'v1');
});

test('publish：评测未通过不注册版本，activate 仍拒绝不存在的版本', async () => {
  const routing = pubRouting(null);
  const r = await routing.publish({ samples: [{ title: '修复测试', expected: 'human' }] });
  assert.equal(r.published, false);
  assert.equal(r.version, null);
  assert.equal(r.created, false);
  assert.equal(routing.store.versions().length, 0);
  assert.throws(() => routing.activate('v1'), { code: 'VERSION_MISSING' });
});

test('publish：快照写入失败抛可读错误，不静默吞掉', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'card-pub-err-'));
  const blocker = path.join(dir, 'file');
  writeFileSync(blocker, 'x');
  const file = path.join(blocker, 'card-router', 'store.json'); // 父路径是文件 → 写入必失败
  const routing = pubRouting(file);
  await assert.rejects(
    () => routing.publish({ rules: PUB_RULES() }),
    error => error.code === 'SNAPSHOT_WRITE_FAILED' && /快照写入失败/.test(error.message),
  );
});

test('publish 落盘后重启可见：GET 状态含 validation 摘要，activate 不再被评测阻断', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-pub-')), 'card-router', 'store.json');
  await pubRouting(file).publish({ rules: PUB_RULES() });
  const b = pubRouting(file);
  const status = b.status();
  assert.equal(status.mode, 'shadow', '发布后未激活');
  assert.equal(status.version, null);
  assert.equal(status.versions.length, 1);
  assert.equal(status.versions[0].version, 'v1');
  assert.equal(status.versions[0].validation.passed, true);
  assert.equal(status.versions[0].validation.humanGateFalseAuto, 0);
  assert.equal(b.activate('v1').mode, 'active');
  assert.equal(b.status().version, 'v1');
  assert.equal(b.status().mode, 'active');
  // 评测只记录，不阻断激活
  const v2 = b.store.createVersion({ rules: [] });
  assert.equal(b.activate(v2.version).mode, 'active');
});

test('API：publish 后 GET 显示 v1 与 validation 摘要，POST activate 返回 mode=active', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-pub-api-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const file = path.join(root, 'card-router', 'store.json');
  const routing = pubRouting(file);
  await routing.publish({ rules: PUB_RULES() });
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', root, cardRouting: routing });
  const url = await listen(server);
  const headers = { 'x-console-request': '1', 'content-type': 'application/json' };
  try {
    const status = await (await fetch(`${url}/api/card-router`)).json();
    assert.equal(status.mode, 'shadow');
    assert.equal(status.versions.length, 1);
    assert.equal(status.versions[0].version, 'v1');
    assert.equal(status.versions[0].validation.passed, true);
    const ok = await fetch(`${url}/api/card-router/activate`, { method: 'POST', headers, body: JSON.stringify({ version: 'v1' }) });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).mode, 'active');
    assert.equal((await (await fetch(`${url}/api/card-router`)).json()).version, 'v1');
  } finally { await close(server); await close(hub.server); }
});

// ---- 服务端 publish 路由与单一写者（issue #97）----
test('API：POST publish → POST activate v1 → GET mode=active 全程无需重启；写入需控制台标记', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-pub-api97-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const file = path.join(root, 'card-router', 'store.json');
  const routing = pubRouting(file);
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', root, cardRouting: routing });
  const url = await listen(server);
  const headers = { 'x-console-request': '1', 'content-type': 'application/json' };
  const post = (p, body, h = headers) => fetch(`${url}${p}`, { method: 'POST', headers: h, body: JSON.stringify(body) });
  try {
    // 缺控制台标记 → 403（沿用既有写操作校验门）
    assert.equal((await post('/api/card-router/publish', { rules: PUB_RULES() }, { 'content-type': 'application/json' })).status, 403);
    // 服务端 publish：评测通过注册 v1，不默认 activate
    const pub = await post('/api/card-router/publish', { rules: PUB_RULES() });
    assert.equal(pub.status, 200);
    const pubBody = await pub.json();
    assert.equal(pubBody.version, 'v1');
    assert.equal(pubBody.mode, 'shadow');
    // 同进程 activate v1（无需重启）
    const act = await post('/api/card-router/activate', { version: 'v1' });
    assert.equal(act.status, 200);
    assert.equal((await act.json()).mode, 'active');
    // GET 显示 active
    const status = await (await fetch(`${url}/api/card-router`)).json();
    assert.equal(status.mode, 'active');
    assert.equal(status.version, 'v1');
  } finally { await close(server); await close(hub.server); }
});

test('API：publish 评测未通过不注册版本，仍返回 published=false', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-pub-api97b-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const routing = pubRouting(null);
  const hub = await fakeHub((req, res) => json(res, { ok: true }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', root, cardRouting: routing });
  const url = await listen(server);
  const headers = { 'x-console-request': '1', 'content-type': 'application/json' };
  try {
    const pub = await fetch(`${url}/api/card-router/publish`, { method: 'POST', headers, body: JSON.stringify({ samples: [{ title: '修复测试', expected: 'human' }] }) });
    assert.equal(pub.status, 200);
    const body = await pub.json();
    assert.equal(body.published, false);
    assert.equal(body.version, null);
    assert.equal(routing.store.versions().length, 0);
  } finally { await close(server); await close(hub.server); }
});

test('跨进程双写：CLI 发布 v1 落盘后，server 记录决策重读快照不丢 v1 且可直接 activate', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-dual97-')), 'card-router', 'store.json');
  const make = () => createCardRouting({ persistFile: file, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  // 运行中 server：启动时文件不存在，内存无版本
  const server = make();
  assert.equal(server.status().versions.length, 0);
  // CLI 进程：独立实例发布 v1 写盘
  const cli = make();
  const pub = await cli.publish({ rules: PUB_RULES() });
  assert.equal(pub.version, 'v1');
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).versions.length, 1);
  // server 记录一条决策并持久化（模拟 notifier 轮询）
  await server.routeOpenCards([eng(1)]);
  // 任一侧 persist 不得抹去另一侧已落盘的通过版本
  const disk = JSON.parse(readFileSync(file, 'utf8'));
  assert.ok(disk.versions.some(v => v.version === 'v1' && v.validation?.passed));
  assert.equal(server.status().versions.length, 1);
  assert.equal(server.status().versions[0].version, 'v1');
  // 修复「activate 报版本不存在」：重读后同进程直接激活
  assert.equal(server.activate('v1').mode, 'active');
});

test('CLI --publish 输出注明运行中 server 需重读/重启方生效的影响边界', () => {
  const script = path.resolve('scripts/card-filter-evaluate.mjs');
  const home = mkdtempSync(path.join(tmpdir(), 'cfe-notice97-'));
  const res = spawnSync('node', [script, '--publish', '--home', home], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /重启|重读|生效/);
});

// ---- 人工处理结果 → 学习样本（自我改进）----
async function feedbackFixture({ cards, file = null } = {}) {
  const calls = [];
  const hub = await fakeHub((req, res) => {
    calls.push(`${req.method} ${req.url}`);
    if (req.url === '/v1/state') return json(res, { cards });
    return json(res, { ok: true });
  });
  const root = mkdtempSync(path.join(tmpdir(), 'card-feedback-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const routing = createCardRouting({ persistFile: file, postEvent: async () => ({}), resolveCard: async () => {}, onError: () => {} });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', sourceKey: 's', root, cardRouting: routing, cardDelegateStore: createCardDelegateStore() }, false);
  const url = await listen(server);
  const post = (p, body = {}) => fetch(`${url}${p}`, { method: 'POST', headers: { 'x-console-request': '1', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { routing, post, calls, stop: async () => { await close(server); await close(hub.server); } };
}

test('反馈：手动退回后记 scheduler 强样本（manual-return），重复退回不重复记，且只存标签', async () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'card-fb-')), 'card-router', 'store.json');
  const card = eng(41);
  const f = await feedbackFixture({ cards: [card], file });
  try {
    await f.routing.routeOpenCards([card]); // shadow 记一条决策，不退回
    const res = await f.post('/api/cards/41/delegate');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).routingFeedback, 'recorded');
    const ex = f.routing.store.examples();
    assert.equal(ex.length, 1);
    assert.equal(ex[0].label, 'scheduler'); assert.equal(ex[0].strength, 'strong'); assert.equal(ex[0].source, 'manual-return');
    assert.ok(!JSON.stringify(ex).includes('修复构建报错'), '样本不含卡片原文');
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).examples.length, 1, '经 persist 落盘');
    // 幂等：同卡同种反馈不重复
    assert.equal((await (await f.post('/api/cards/41/delegate')).json()).routingFeedback, 'duplicate');
    assert.equal(f.routing.store.examples().length, 1);
  } finally { await f.stop(); }
});

test('反馈：直接回答（选项/文字）后记 human 弱样本（direct-answer），幂等', async () => {
  const f = await feedbackFixture({ cards: [eng(42), eng(43)] });
  try {
    await f.routing.routeOpenCards([eng(42), eng(43)]);
    assert.equal((await (await f.post('/api/cards/42/answer', { choice: 0 })).json()).routingFeedback, 'recorded');
    assert.equal((await (await f.post('/api/cards/43/answer', { text: '用方案B' })).json()).routingFeedback, 'recorded');
    await f.post('/api/cards/42/answer', { choice: 0 });
    const ex = f.routing.store.examples();
    assert.equal(ex.length, 2);
    assert.ok(ex.every(item => item.label === 'human' && item.strength === 'weak' && item.source === 'direct-answer'));
  } finally { await f.stop(); }
});

test('反馈：卡片从未被路由过 → 跳过；反馈失败不拖垮主路径', async () => {
  const f = await feedbackFixture({ cards: [eng(44)] });
  try {
    const res = await f.post('/api/cards/44/delegate');
    assert.equal(res.status, 200);
    assert.equal((await res.json()).routingFeedback, 'skipped');
    assert.equal(f.routing.store.examples().length, 0);
    // 注入失败：recordFeedback 抛错，回答仍成功
    await f.routing.routeOpenCards([eng(45)]);
    f.routing.recordFeedback = () => { throw new Error('boom'); };
    const ans = await f.post('/api/cards/45/answer', { choice: 1 });
    assert.equal(ans.status, 200);
    assert.equal((await ans.json()).routingFeedback, 'failed');
  } finally { await f.stop(); }
});

test('反馈：routing.recordFeedback 取最新决策、支持 reescalated 映射 human 强样本', async () => {
  const f = await feedbackFixture({ cards: [] });
  try {
    f.routing.store.recordDecision({ cardId: 50, route: 'unknown', features: { tags: ['eng:bug'] } });
    f.routing.store.recordDecision({ cardId: 50, route: 'scheduler', features: { tags: ['eng:test'] } });
    assert.equal(f.routing.recordFeedback(50, 'reescalated'), 'recorded');
    const [ex] = f.routing.store.examples();
    assert.equal(ex.label, 'human'); assert.equal(ex.strength, 'strong');
    assert.deepEqual(ex.features.tags, ['eng:test'], '用最新一条决策');
    assert.equal(f.routing.recordFeedback(50, 'reescalated'), 'duplicate');
    assert.equal(f.routing.recordFeedback(999, 'manual-return'), 'skipped');
  } finally { await f.stop(); }
});

test('入站硬门槛端到端：单选/缺收益代价非门禁卡 100% 拦截且 notifier 零误推（含退回失败退避期）；门禁卡改写满 2 次后带 [系统兜底呈报] 通知主人', async () => {
  const { CardNotifier } = await import('../src/notifier.mjs');
  const events = [];
  const resolves = [];
  let failPost = false;
  let clock = 1_700_000_000_000;
  const hubCards = [];

  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    now: () => clock,
    postEvent: async ev => {
      if (failPost) throw new Error('hub transient error');
      events.push(ev);
      return { event: events.length };
    },
    resolveCard: async (id, reason) => {
      resolves.push({ id, reason });
      const idx = hubCards.findIndex(c => c.id === id);
      if (idx >= 0) hubCards.splice(idx, 1);
    },
    onError: () => {},
  });

  const notes = [];
  const notifier = new CardNotifier({
    routing,
    fetchState: async () => ({ cards: hubCards }),
    notify: item => notes.push(item),
  });
  await notifier.poll(); // seed

  // 1) 单选非门禁卡 + 缺收益代价双选非门禁卡（含一次投递失败处于退避期）：100% 拦截，notifier 零误推
  hubCards.push(
    {
      id: 9101,
      state: 'open',
      title: '是否继续整理周报草稿？',
      text: '如果不决定将停在草稿态。',
      options: ['继续整理'],
      project: '/w/demo',
      createdAt: '2026-12-17T02:00:00Z',
    },
    {
      id: 9102,
      state: 'open',
      title: '选择哪种排版顺序？',
      text: '如果不决定将按默认顺序。',
      options: [
        { label: '顺序甲', benefit: '更紧凑', cost: '' },
        { label: '顺序乙', benefit: '', cost: '' },
      ],
      project: '/w/demo',
      createdAt: '2026-12-17T02:01:00Z',
    },
  );
  failPost = true; // 模拟 Hub 瞬时失败进入退避期，卡片仍留在 hubCards open
  await notifier.poll();
  assert.equal(notes.length, 0, '即使退回投递失败处于退避期，非门禁劣质卡也绝不能推通知打扰主人');

  failPost = false;
  clock += 11 * 60 * 1000;
  await notifier.poll();
  assert.equal(notes.length, 0);
  assert.equal(resolves.length, 2, '退避结束后两张非门禁劣质卡均自动退回结案');

  // 2) 必经人工门禁卡（财务/凭据）未过质量门：前 2 次自动退回重写（附【人工门禁卡质量退回重写】且零推送），第 3 次仍不合格强制放行并带 [系统兜底呈报] 推送主人
  for (const [idx, rev] of [[1, 1], [2, 2], [3, 3]]) {
    hubCards.push({
      id: 9200 + idx,
      originId: 'gate-fin-9200',
      revision: rev,
      state: 'open',
      title: '是否支付云服务器续费账单？',
      text: '需要确认费用预算',
      options: ['确认支付'], // 单选无收益代价
      project: '/w/demo',
      createdAt: `2026-12-17T03:0${idx}:00Z`,
    });
    await notifier.poll();
    if (idx <= 2) {
      assert.equal(notes.length, 0, `门禁卡第 ${idx} 次质量退回重写期间不得向主人推送半成品卡`);
      const lastEv = events.at(-1);
      assert.match(lastEv.detail, /人工门禁卡质量退回重写/);
    } else {
      assert.equal(notes.length, 1, '门禁卡满 2 次改写仍不合格后必须兜底呈交主人，绝不吞卡');
      assert.match(`${notes[0].title}\n${notes[0].body}\n${notes[0].longBody}`, /系统兜底呈报/);
    }
  }
});

test('真实 Hub 历史 ask 卡回放零误拦：字符串 options + recommend + about 形态不误退、不隐藏、不吞卡，单选劣质卡照常拦截', async () => {
  const { CardNotifier } = await import('../src/notifier.mjs');
  const events = [];
  const resolves = [];
  const hubCards = [];
  const routing = createCardRouting({
    defaultActive: true,
    delegateStore: createCardDelegateStore(),
    postEvent: async ev => { events.push(ev); return { event: events.length }; },
    resolveCard: async (id, reason) => {
      resolves.push({ id, reason });
      const idx = hubCards.findIndex(c => c.id === id);
      if (idx >= 0) hubCards.splice(idx, 1);
    },
    onError: () => {},
  });
  const notes = [];
  const notifier = new CardNotifier({
    routing,
    fetchState: async () => ({ cards: hubCards }),
    notify: item => notes.push(item),
  });
  await notifier.poll(); // seed

  const realHubHistoricalBatch = [
    {
      id: 9301,
      kind: 'ask',
      key: 'menu-bar-resident',
      state: 'open',
      rule: '调度会话执行',
      thread: 'thread:调度会话执行:scheduling:9301',
      title: '是否启用菜单栏常驻？',
      text: '关闭窗口后继续收通知。\n选项利弊说明。',
      options: ['常驻菜单栏', '彻底退出'],
      recommend: 0,
      about: '留给接着干的自己：按所选更新桌面设置',
      project: '/w/demo',
      createdAt: '2026-12-17T04:01:00Z',
    },
    {
      id: 9302,
      kind: 'ask',
      key: 'api-key-needed',
      state: 'open',
      title: '需要 API Key',
      text: '请提供测试网密钥',
      options: ['已配置', '暂缓'],
      recommend: 0,
      about: '续接推送校验',
      project: '/w/demo',
      createdAt: '2026-12-17T04:02:00Z',
    },
    {
      id: 9303,
      kind: 'ask',
      key: 'canary-confirm',
      state: 'open',
      rule: 'demo-rule',
      title: '确认是否发布灰度版本',
      text: '所有前置回归已通过，请拍板是否发布。',
      options: ['立即发布', '推迟到明早'],
      recommend: 0,
      about: '灰度发布确认',
      project: '/w/demo',
      createdAt: '2026-12-17T04:03:00Z',
    },
    {
      id: 9304,
      kind: 'ask',
      state: 'open',
      title: '请提供登录密码',
      text: '需要验证码以恢复通道',
      options: [],
      project: '/w/demo',
      createdAt: '2026-12-17T04:04:00Z',
    },
  ];
  const singleOptionBadCard = {
    id: 9399,
    kind: 'ask',
    state: 'open',
    title: '是否继续执行清理？',
    text: '请确认',
    options: ['继续'],
    recommend: 0,
    about: '单选劣质卡',
    project: '/w/demo',
    createdAt: '2026-12-17T04:05:00Z',
  };

  hubCards.push(...realHubHistoricalBatch, singleOptionBadCard);
  await notifier.poll();

  assert.deepEqual(resolves.map(r => r.id), [9399], '仅单选劣质卡被自动退回结案，4 张真实 Hub 合规卡 0 误拦');
  assert.equal(routing.status().suppressedCardIds.includes('9301'), false);
  assert.equal(routing.status().suppressedCardIds.includes('9302'), false);
  assert.equal(routing.status().suppressedCardIds.includes('9303'), false);
  assert.equal(routing.status().suppressedCardIds.includes('9304'), false);
  for (const c of realHubHistoricalBatch) {
    assert.equal(routing.shouldHideCard(c), false, `真实 Hub 卡 #${c.id} 不得被隐藏`);
  }
  assert.deepEqual(notes.map(n => n.click.cardId).sort((a, b) => a - b), [9301, 9302, 9303, 9304]);
});
