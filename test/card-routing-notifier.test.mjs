import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CardNotifier, createConsoleNotifier } from '../src/notifier.mjs';
import { createCardRouting, getCardRouting } from '../src/card-routing.mjs';
import { createCardDelegateStore, delegateSubject } from '../src/card-delegate.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { resetHubStateCache } from '../src/hub.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const card = (id, title, text = '') => ({ id, state: 'open', title, text, createdAt: '2026-11-18T01:00:00Z', project: '/w/demo' });

function build({ active }) {
  const hub = { events: [], resolved: [], cards: [card(1, '旧卡')] };
  const routing = createCardRouting({
    delegateStore: createCardDelegateStore(),
    postEvent: async event => { hub.events.push(event); return {}; },
    resolveCard: async id => { hub.resolved.push(id); hub.cards = hub.cards.filter(c => c.id !== id); },
    onError: () => {},
  });
  if (active) {
    const v = routing.store.createVersion({ rules: [{ id: 'eng-bug', route: 'scheduler', tags: ['eng:bug'], confidence: 0.9 }] });
    routing.store.recordValidation(v.version, { total: 17, humanGateFalseAuto: 0, passed: true });
    routing.activate(v.version);
  }
  const notes = [];
  const notifier = new CardNotifier({ routing, fetchState: async () => ({ cards: hub.cards }), notify: n => notes.push(n) });
  return { hub, notifier, notes, routing };
}

test('轮询发现工程类 open 卡且 active：自动退回，不再打扰人', async () => {
  const { hub, notifier, notes } = build({ active: true });
  await notifier.poll();
  hub.cards.push(card(2, '修复构建 bug', '测试报错'));
  await notifier.poll();
  assert.deepEqual(hub.resolved, [2]);
  assert.equal(hub.events.length, 1);
  assert.deepEqual(notes, []);
});

test('shadow：卡片不动，仍正常通知', async () => {
  const { hub, notifier, notes } = build({ active: false });
  await notifier.poll();
  hub.cards.push(card(2, '修复构建 bug', '测试报错'));
  await notifier.poll();
  assert.equal(hub.events.length, 0);
  assert.equal(notes.length, 1);
});

test('人工门禁词：不自动路由，仍通知人', async () => {
  const { hub, notifier, notes } = build({ active: true });
  await notifier.poll();
  hub.cards.push(card(3, '修复 bug 前需要登录密码'));
  await notifier.poll();
  assert.equal(hub.events.length, 0);
  assert.equal(notes.length, 1);
});

test('路由装配抛错不影响通知', async () => {
  const { hub, notifier, notes } = build({ active: true });
  notifier.routing = { routeOpenCards: async () => { throw new Error('boom'); } };
  await notifier.poll();
  hub.cards.push(card(2, '新事项'));
  await notifier.poll();
  assert.equal(notes.length, 1);
});

test('生产装配：自动退回与控制台共用 card-delegates.json，恢复待代理列表、先投递后结案与跨重启冷却', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-routing-shared-ledger-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const order = [];
  const postedEvents = [];
  let nextEventSeq = 30001;
  const hubCards = [];
  const hub = await fakeHub((req, res, body) => {
    if (req.method === 'GET' && req.url === '/v1/state') return json(res, { cards: hubCards, runs: [] });
    if (req.method === 'POST' && req.url === '/v1/events') {
      const ev = JSON.parse(body);
      order.push(`event:${ev.id}`);
      postedEvents.push(ev);
      return json(res, { event: nextEventSeq++ });
    }
    const resolveMatch = /^\/v1\/cards\/(\d+)\/resolve$/.exec(req.url);
    if (req.method === 'POST' && resolveMatch) {
      const id = Number(resolveMatch[1]);
      order.push(`resolve:${id}`);
      const idx = hubCards.findIndex(item => item.id === id);
      if (idx >= 0) hubCards.splice(idx, 1);
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && req.url.startsWith('/v1/events/')) {
      return json(res, { event: Number(req.url.split('/').pop()), runs: [] });
    }
    return json(res, {}, 404);
  });
  t.after(async () => { await close(hub.server); });

  // 原始 config 不带 cardDelegateStore / cardRouting（与 scripts/start.mjs 生产装配一致）
  const rawConfig = {
    hubUrl: hub.url,
    ownerKey: 'owner-k',
    sourceKey: 'source-k',
    root,
    rulesFile: path.join(root, 'rules.json'),
  };
  const server1 = createConsoleServer(rawConfig, false);
  const url1 = await listen(server1);
  try {
    assert.equal(rawConfig.cardDelegateStore, undefined, '前提：原始 config 不含 cardDelegateStore');

    const notes1 = [];
    const notifier1 = createConsoleNotifier({
      config: rawConfig,
      server: server1,
      notify: item => notes1.push(item),
      setTimer: () => 0,
      clearTimer: () => {},
    });
    assert.equal(notifier1.routing, server1.cardRouting, 'notifier 必须复用 server 的 cardRouting');
    assert.equal(notifier1.routing.delegateStore, server1.cardDelegateStore, '自动退回与 server 必须共用同一台账实例');

    await notifier1.poll(); // seed
    hubCards.push({ ...card(101, '修复构建 bug', '单元测试报错'), originId: 'orig-101' });
    resetHubStateCache();
    await notifier1.poll();

    assert.equal(postedEvents.length, 1);
    assert.equal(postedEvents[0].id, 'console:card:101:delegate:r1');
    assert.deepEqual(order, ['event:console:card:101:delegate:r1', 'resolve:101'], '保持先投递事件再结案原卡');
    assert.deepEqual(notes1, [], '自动退回的工程卡不再通知用户');

    // 待代理决策列表立即可见
    const delegated1 = await (await fetch(`${url1}/api/delegated-cards`)).json();
    assert.deepEqual(delegated1.cards.map(c => c.cardId), [101]);

    // 已落盘到 card-delegates.json
    const ledgerFile = path.join(root, 'card-delegates.json');
    assert.ok(existsSync(ledgerFile), '自动退回记录必须持久化到 card-delegates.json');
    const disk = JSON.parse(readFileSync(ledgerFile, 'utf8'));
    assert.ok(disk.records.some(r => r.key === 'console:card:101:delegate:r1' && r.status === 'delegated'));
  } finally {
    await close(server1);
  }

  // 模拟重启：同 root 重新装配 server + notifier
  const server2 = createConsoleServer(rawConfig, false);
  const url2 = await listen(server2);
  try {
    const notes2 = [];
    const notifier2 = createConsoleNotifier({
      config: rawConfig,
      server: server2,
      notify: item => notes2.push(item),
      setTimer: () => 0,
      clearTimer: () => {},
    });
    assert.equal(notifier2.routing, server2.cardRouting);
    assert.equal(notifier2.routing.delegateStore, server2.cardDelegateStore);

    // 重启后待代理列表仍在
    const delegated2 = await (await fetch(`${url2}/api/delegated-cards`)).json();
    assert.deepEqual(delegated2.cards.map(c => c.cardId), [101]);

    // 跨重启冷却：同 originId 新卡在冷却期内不得重复派发
    resetHubStateCache();
    await notifier2.poll(); // seed
    hubCards.push({ ...card(102, '修复构建 bug', '测试再次报错'), originId: 'orig-101' });
    resetHubStateCache();
    await notifier2.poll();
    assert.equal(postedEvents.length, 1, '跨重启冷却期内同 originId 不得重复派发');
    assert.ok(hubCards.some(c => c.id === 102), '被冷却拦截的卡片保持开放');

    // 人工硬门禁仍生效
    hubCards.push(card(103, '修复 bug 前需要登录密码', '请提供密码'));
    resetHubStateCache();
    await notifier2.poll();
    assert.equal(postedEvents.length, 1, '人工门禁卡绝不自动退回');
    assert.ok(notes2.some(n => n.click?.cardId === 103), '人工门禁卡仍通知用户');
  } finally {
    await close(server2);
  }
});

test('生产装配：共用台账使 GET /api/delegated-cards 能接管自动退回卡的取消收口与重派', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-routing-cancel-retry-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const posted = [];
  const hubCards = [];
  let eventRuns = [];
  const hub = await fakeHub((req, res, body) => {
    if (req.method === 'GET' && req.url === '/v1/state') return json(res, { cards: hubCards, runs: [] });
    if (req.method === 'POST' && req.url === '/v1/events') {
      const ev = JSON.parse(body);
      posted.push(ev);
      return json(res, { event: posted.length === 1 ? 30001 : 30099 });
    }
    if (req.method === 'POST' && /^\/v1\/cards\/\d+\/resolve$/.test(req.url)) {
      const id = Number(req.url.split('/')[3]);
      const idx = hubCards.findIndex(item => item.id === id);
      if (idx >= 0) hubCards.splice(idx, 1);
      return json(res, { ok: true });
    }
    if (req.method === 'GET' && req.url === '/v1/events/30001') {
      return json(res, { event: 30001, runs: eventRuns });
    }
    return json(res, {}, 404);
  });
  t.after(async () => { await close(hub.server); });

  const rawConfig = {
    hubUrl: hub.url,
    ownerKey: 'owner-k',
    sourceKey: 'source-k',
    root,
    rulesFile: path.join(root, 'rules.json'),
  };
  const server = createConsoleServer(rawConfig, false);
  const url = await listen(server);
  try {
    const notifier = createConsoleNotifier({
      config: rawConfig,
      server,
      notify: () => {},
      setTimer: () => 0,
      clearTimer: () => {},
    });

    resetHubStateCache();
    await notifier.poll(); // seed
    hubCards.push(card(201, '修复构建 bug', '单元测试失败'));
    resetHubStateCache();
    await notifier.poll();
    assert.equal(posted.length, 1);

    // 补充原事件快照以验证完整取消后重派链路（台账由 server 与 notifier 共用）
    const existing = server.cardDelegateStore.get('console:card:201:delegate:r1');
    assert.ok(existing, '自动退回记录已写入 server 共用台账');
    server.cardDelegateStore.set('console:card:201:delegate:r1', {
      ...existing,
      event: {
        id: 'console:card:201:delegate:r1',
        subject: delegateSubject('201'),
        type: 'scheduling.message',
        summary: '卡片退回调度：201',
        detail: JSON.stringify({ kind: 'card.delegate', cardId: 201, originId: '201', revision: 1, project: '/w/demo', title: '修复构建 bug', text: '单元测试失败', options: [] }),
      },
    });

    // Hub 返回该退回事件对应轮次已 cancelled → GET /api/delegated-cards 触发自动重派
    eventRuns = [{ run: 40001, state: 'cancelled', finishedAt: new Date(Date.now() + 60_000).toISOString(), summary: '调度会话启动前取消' }];
    const body = await (await fetch(`${url}/api/delegated-cards`)).json();
    assert.equal(posted.length, 2, '取消轮次后通过共用台账自动重派');
    assert.equal(posted[1].id, 'console:card:201:delegate:r1:retry1');
    assert.deepEqual(body.cards.map(c => c.cardId), [201], '重派后继续保留在待代理列表');
    assert.equal(server.cardDelegateStore.get('console:card:201:delegate:r1').result.event, 30099);
  } finally {
    await close(server);
  }
});

test('先调 getCardRouting 再建 server 仍保持同一台账，且显式 routing:null 不被覆盖', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'card-routing-order-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  // 先独立调用 getCardRouting（无 cardDelegateStore）应落盘到默认 card-delegates.json 而非内存全局 defaultStore
  const standalone = getCardRouting({ root });
  assert.ok(standalone.delegateStore, 'getCardRouting 缺省应装配按数据目录持久化的 delegateStore');

  // 随后创建 server：应切换为 server 自己的持久化 cardDelegateStore，避免双实例失步
  const rawConfig = { hubUrl: 'http://127.0.0.1:9', ownerKey: 'owner-k', root, rulesFile: path.join(root, 'rules.json') };
  const server = createConsoleServer(rawConfig, false);
  t.after(() => server.close());
  assert.equal(server.cardRouting.delegateStore, server.cardDelegateStore);

  // 直接 new CardNotifier({ config: rawConfig }) 也拿到同一 routing
  const directNotifier = new CardNotifier({ config: rawConfig, fetchState: async () => ({ cards: [] }), notify: () => {} });
  assert.equal(directNotifier.routing, server.cardRouting);

  // 显式传 routing: null 保持禁用路由
  const disabledNotifier = createConsoleNotifier({ config: rawConfig, server, routing: null, fetchState: async () => ({ cards: [] }), notify: () => {} });
  assert.equal(disabledNotifier.routing, null);
});
