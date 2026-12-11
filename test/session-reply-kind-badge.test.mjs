import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSessionReplyNotification,
  buildTodoNotification,
  formatNotificationSubtitle,
  SESSION_KIND_BADGES,
  sessionKindBadge,
} from '../mobile/src/features/notifications/contract.mjs';
import { createPushDispatcher } from '../src/push-dispatch.mjs';
import { CardNotifier, macosNotify, toNotificationEvent } from '../src/notifier.mjs';
import {
  formatWebNotificationSubtitle,
  renderNotificationBanner,
  routeFromNotificationClick,
} from '../public/notify-banner.mjs';

const HUAWEI = {
  clientId: 'cid-badge',
  clientSecret: 'hw-secret-badge-0123456789',
  appId: 'app-badge',
  tokenUrl: 'https://oauth.fake/token',
  apiBase: 'https://push.fake',
};

function fakeHuawei() {
  const sends = [];
  const fetchImpl = async (url, init) => {
    if (url === HUAWEI.tokenUrl) {
      return { status: 200, json: async () => ({ access_token: 'tok-1', expires_in: 3600 }) };
    }
    sends.push(JSON.parse(init.body));
    return { status: 200, json: async () => ({ code: '80000000', msg: 'Success' }) };
  };
  return { fetchImpl, sends };
}

const device = {
  id: 'dev-1',
  pushToken: 'push-token-badge-xxxxxxxx',
  platform: 'hms',
  origin: 'https://study.example.com',
  prefs: { master: true, console: true },
};

test('contract：三类会话新回复映射【普通】【设计】【调度】，缺省按 normal 兜底，副标题统一三段式', () => {
  assert.deepEqual(SESSION_KIND_BADGES, { normal: '【普通】', design: '【设计】', scheduling: '【调度】' });
  assert.equal(sessionKindBadge('normal'), '【普通】');
  assert.equal(sessionKindBadge('design'), '【设计】');
  assert.equal(sessionKindBadge('scheduling'), '【调度】');
  assert.equal(sessionKindBadge(undefined), '【普通】');
  assert.equal(sessionKindBadge('unknown-kind'), '【普通】');

  const cases = [
    { kind: 'normal', expectedType: 'normal', expectedBadge: '【普通】' },
    { kind: 'design', expectedType: 'design', expectedBadge: '【设计】' },
    { kind: 'scheduling', expectedType: 'scheduling', expectedBadge: '【调度】' },
    { kind: undefined, expectedType: 'normal', expectedBadge: '【普通】' },
  ];
  for (const c of cases) {
    const d = buildSessionReplyNotification({
      id: `sess-${c.kind || 'default'}`,
      kind: c.kind,
      consoleName: '书房控制台',
      title: '排查跨页费用漏算',
      project: '/workspace/nomoto',
      messages: [{ role: 'agent', text: '已复现并定位根因，token=sk-leakTest999', at: '2026-12-11T08:00:00Z' }],
    });
    assert.equal(d.sessionType, c.expectedType);
    assert.equal(d.sessionKindBadge, c.expectedBadge);
    assert.equal(d.subtitle, `书房控制台 · nomoto · ${c.expectedBadge}`);
    assert.equal(formatNotificationSubtitle(d), `书房控制台 · nomoto · ${c.expectedBadge}`);
    assert.ok(!JSON.stringify(d).includes('sk-leakTest999'), '凭据必须脱敏');
  }
});

test('push-dispatch：session-reply 手机推送折叠与展开前缀升级为【控制台】【项目】【普通｜设计｜调度】', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({
    huawei: HUAWEI,
    consoleName: '书房控制台',
    listTargets: () => [device],
    fetchImpl: fake.fetchImpl,
  });

  const kinds = [
    { kind: 'normal', badge: '【普通】' },
    { kind: 'design', badge: '【设计】' },
    { kind: 'scheduling', badge: '【调度】' },
    { kind: undefined, badge: '【普通】' },
  ];

  for (const item of kinds) {
    const d = buildSessionReplyNotification({
      id: `push-${item.kind || 'fallback'}`,
      kind: item.kind,
      title: '调度可靠性迭代',
      project: '/workspace/nomoto',
      messages: [{ role: 'agent', text: '第一段进展说明。\n\n第二段详情 password=superSecret123', at: '2026-12-11T08:10:00Z' }],
    });
    await dispatcher.dispatch(d);
    const sent = fake.sends.at(-1);
    const expectedPrefix = `【书房控制台】【nomoto】${item.badge}`;
    assert.equal(sent.message.notification.title, '你有新会话回复');
    assert.ok(sent.message.notification.body.startsWith(`${expectedPrefix}调度可靠性迭代`), `折叠正文缺少类型前缀：${sent.message.notification.body}`);
    assert.equal(sent.message.android.notification.style, 1);
    assert.ok(sent.message.android.notification.big_body.startsWith(`${expectedPrefix}调度可靠性迭代`), `展开正文缺少类型前缀：${sent.message.android.notification.big_body}`);
    assert.ok(!JSON.stringify(sent).includes('superSecret123'), '推送载荷不得泄露凭据');
  }

  // 非 session-reply（如 todo）保持【控制台】【项目】不附加会话类型小标题
  await dispatcher.dispatch(buildTodoNotification({ id: 90, title: '是否发布', project: '/workspace/nomoto', createdAt: 't1' }));
  const todoSent = fake.sends.at(-1);
  assert.ok(todoSent.message.notification.body.startsWith('【书房控制台】【nomoto】是否发布'));
  assert.ok(!todoSent.message.notification.body.includes('【普通】'));
});

test('push-dispatch：带会话类型小标题的超长中文、Emoji 簇与孤立代理项严守 4096B 华为预算且不拆代理对', async () => {
  const fake = fakeHuawei();
  const dispatcher = createPushDispatcher({
    huawei: HUAWEI,
    consoleName: '公司主力控制台',
    listTargets: () => [device],
    fetchImpl: fake.fetchImpl,
  });

  const payloads = [
    { kind: 'normal', text: '中'.repeat(4500) },
    { kind: 'design', text: '设计稿🚀👨‍👩‍👧‍👦🇨🇳✨'.repeat(700) },
    { kind: 'scheduling', text: `起始\uD83D孤立\uDE80token=sk-longSecret999${'调度回执'.repeat(1200)}` },
  ];
  const expectedBadge = { normal: '【普通】', design: '【设计】', scheduling: '【调度】' };

  for (const item of payloads) {
    const d = buildSessionReplyNotification({
      id: `limit-${item.kind}`,
      kind: item.kind,
      title: '长文本字节预算边界测试',
      project: '/workspace/nomoto',
      messages: [{ role: 'agent', text: item.text, at: '2026-12-11T08:20:00Z' }],
    });
    await dispatcher.dispatch(d);
    const sent = fake.sends.at(-1);
    const json = JSON.stringify(sent);
    const bytes = Buffer.byteLength(json, 'utf8');
    assert.ok(bytes < 4096, `${item.kind} 消息体 ${bytes}B 超过华为 4096B 上限`);
    assert.equal(json.isWellFormed(), true, `${item.kind} JSON 不得包含拆裂代理对`);
    assert.equal(sent.message.notification.body.isWellFormed(), true);
    assert.equal(sent.message.android.notification.big_body.isWellFormed(), true);
    assert.ok(sent.message.notification.body.startsWith(`【公司主力控制台】【nomoto】${expectedBadge[item.kind]}`));
    assert.ok(sent.message.android.notification.big_body.startsWith(`【公司主力控制台】【nomoto】${expectedBadge[item.kind]}`));
    assert.ok(!json.includes('sk-longSecret999'));
  }
});

test('notifier 与 macosNotify：Mac 原生副标题与事件流同步输出【普通】【设计】【调度】且路由带 sessionType', async () => {
  const spawned = [];
  const fakeSpawn = (cmd, args) => { spawned.push({ cmd, args }); return { on() {} }; };
  const events = [];
  let round = 0;
  const sessions = () => (round === 0
    ? []
    : [
      { id: 's-norm', kind: 'normal', title: '普通排查', project: '/w/nomoto', messages: [{ role: 'agent', text: '完成', at: '2026-12-11T09:01:00Z' }] },
      { id: 's-des', kind: 'design', title: '设计方案', project: '/w/nomoto', messages: [{ role: 'agent', text: '稿件就绪', at: '2026-12-11T09:02:00Z' }] },
      { id: 's-sch', kind: 'scheduling', title: '调度推进', project: '/w/nomoto', messages: [{ role: 'agent', text: '节点接单', at: '2026-12-11T09:03:00Z' }] },
    ]);
  const notifier = new CardNotifier({
    config: { consoleName: '书房控制台', publicHost: 'study.example.com' },
    routing: null,
    fetchState: async () => ({ cards: [] }),
    fetchSessions: async () => sessions(),
    notify: d => macosNotify(d, { platform: 'darwin', spawnImpl: fakeSpawn }),
    now: () => Date.parse('2026-12-11T09:00:00Z'),
  });
  notifier.subscribe(ev => events.push(ev));

  await notifier.poll(); // seed
  round = 1;
  await notifier.poll();

  assert.equal(events.length, 3);
  const byId = Object.fromEntries(events.map(ev => [ev.route.sessionId, ev]));
  assert.equal(byId['s-norm'].subtitle, '书房控制台 · nomoto · 【普通】');
  assert.equal(byId['s-des'].subtitle, '书房控制台 · nomoto · 【设计】');
  assert.equal(byId['s-sch'].subtitle, '书房控制台 · nomoto · 【调度】');
  assert.equal(byId['s-norm'].route.sessionType, 'normal');
  assert.equal(byId['s-des'].route.sessionType, 'design');
  assert.equal(byId['s-sch'].route.sessionType, 'scheduling');

  assert.equal(spawned.length, 3);
  const macSubtitles = spawned.map(call => call.args.slice(call.args.indexOf('--') + 1)[2]).sort();
  assert.deepEqual(macSubtitles, [
    '书房控制台 · nomoto · 【普通】',
    '书房控制台 · nomoto · 【设计】',
    '书房控制台 · nomoto · 【调度】',
  ].sort());

  // 独立调用 toNotificationEvent 与 macosNotify 时同样输出带类型小标题的副标题
  const ev = toNotificationEvent(
    buildSessionReplyNotification({ id: 's-solo', kind: 'design', title: '单测', project: '/w/nomoto', messages: [{ role: 'agent', text: 'ok', at: '2026-12-11T09:05:00Z' }] }),
    { consoleName: '书房控制台' },
  );
  assert.equal(ev.subtitle, '书房控制台 · nomoto · 【设计】');
  assert.equal(ev.sessionKindBadge, '【设计】');
});

test('notify-banner：网页实时通知横幅副标题同步输出会话类型小标题，textContent 安全渲染且点击直达对应类型标签', () => {
  assert.equal(
    formatWebNotificationSubtitle({ kind: 'session-reply', consoleName: '书房控制台', project: 'nomoto', sessionType: 'design' }),
    '书房控制台 · nomoto · 【设计】',
  );
  assert.equal(
    formatWebNotificationSubtitle({ kind: 'session-reply', consoleName: '书房控制台', project: 'nomoto', sessionType: 'scheduling' }),
    '书房控制台 · nomoto · 【调度】',
  );
  assert.equal(
    formatWebNotificationSubtitle({ kind: 'session-reply', consoleName: '书房控制台', project: 'nomoto' }),
    '书房控制台 · nomoto · 【普通】',
  );
  assert.ok(
    !formatWebNotificationSubtitle({ kind: 'session-reply', consoleName: 'token=sk-webSecret123', project: 'nomoto', sessionType: 'normal' }).includes('sk-webSecret123'),
    '网页副标题必须脱敏',
  );

  const makeEl = tag => ({
    tag,
    className: '',
    textContent: '',
    attrs: {},
    children: [],
    listeners: {},
    setAttribute(k, v) { this.attrs[k] = String(v); },
    appendChild(child) { this.children.push(child); return child; },
    addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
    click() { for (const fn of this.listeners.click || []) fn(); },
  });
  const actions = [];
  const doc = {
    createElement: tag => makeEl(tag),
    querySelector: sel => {
      if (sel === '[data-view="sessions"]') return { click: () => actions.push('view:sessions') };
      if (sel === '.session-kind-tabs [data-kind="design"]') return { click: () => actions.push('kind:design') };
      if (sel === '[data-action="select-session"][data-id="sess-d1"]') return { click: () => actions.push('select:sess-d1') };
      return null;
    },
  };
  const win = {
    document: doc,
    location: { hash: '#overview' },
    dispatchEvent: () => {},
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init?.detail; } },
  };
  const event = {
    kind: 'session-reply',
    title: 'Autoloop 设计会话有新回复',
    consoleName: '书房控制台',
    project: 'nomoto',
    sessionType: 'design',
    shortBody: '设计稿已就绪',
    route: { page: 'session', view: 'sessions', sessionId: 'sess-d1', sessionType: 'design' },
    targetUrl: '#sessions',
  };
  const banner = renderNotificationBanner(doc, event, { win });
  assert.ok(banner, '应产出横幅 DOM 节点');
  const subtitleEl = banner.children.find(el => el.className.includes('notify-banner-subtitle'));
  assert.equal(subtitleEl?.textContent, '书房控制台 · nomoto · 【设计】');
  assert.equal(subtitleEl?.attrs['data-session-kind-badge'], '【设计】');
  banner.click();
  assert.deepEqual(actions, ['view:sessions', 'kind:design', 'select:sess-d1']);
  assert.equal(routeFromNotificationClick(win, event), true);
});

test('设计基线 verifier（session-reply-kind-badge）实现核对全部通过', async t => {
  const { loadDesignManifest } = await import('../src/design-baseline.mjs');
  const { verify } = await import('../docs/design/2026-12-11-scheduling-reliability/verifiers/scheduling-reliability.verify.mjs');
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'reply-badge-verify-'));
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const { manifest } = loadDesignManifest({
    projectRoot: repoRoot,
    manifestPath: 'docs/design/2026-12-11-scheduling-reliability/design-manifest.json',
  });
  const result = await verify({
    contract: { surfaceIds: ['session-reply-kind-badge'] },
    designBaseline: { manifest },
    evidenceDir,
    worktree: repoRoot,
    mode: 'implementation',
    commit: 'test',
    approvedSamples: [],
  });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok)));
});
