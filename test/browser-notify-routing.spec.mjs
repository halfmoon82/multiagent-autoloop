// 通知点击直达路由浏览器回归（P1-2）：
// 1. 非激活会话类型（normal / design vs 初始 scheduling）点击通知自动切换类型标签并定位会话与权限卡；
// 2. 关闭标签后冷开重连（预注入 __nomotoPendingNotificationRoute 以及首轮快照尚未返回前收到点击事件）在加载完成后准确定位；
// 3. 目标会话或卡片已不存在时安全落回总览并展示可读降级提示，不白屏、不静默无反应。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'browser-notify-routing-data-'));
const profile = mkdtempSync(path.join(tmpdir(), 'browser-notify-routing-profile-'));
const repo = path.join(root, 'demo-project');
mkdirSync(path.join(repo, '.git'), { recursive: true });
const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({
  sources: { local: { name: '本机' } },
  agents: { codex: { name: 'Codex', use: 'codex' } },
  rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
}));

const snapshot = {
  seq: 1,
  totals: { running: 1, queued: 0, retrying: 0, unknown: 0, doneToday: 2 },
  spending: { today: { rounds: 2, tokens: 600, cost: 0.05, missingCost: 0 } },
  cards: [
    {
      id: 312,
      state: 'open',
      title: '确认是否发布灰度版本',
      text: '所有前置回归已通过，请拍板是否发布。',
      options: ['立即发布', '推迟到明早'],
      rule: 'demo-rule',
      createdAt: '2026-12-11T01:00:00Z',
    },
  ],
  agents: [{ id: 'codex', name: 'Codex', worker: 'local', online: true }],
  channels: [{ id: 'desktop', name: '桌面通知', online: true }],
  lines: [],
  runs: [],
  timers: [],
  hasMore: false,
};

let hubDelayMs = 0;
const hub = await fakeHub((_req, res) => {
  if (hubDelayMs > 0) {
    setTimeout(() => json(res, snapshot), hubDelayMs);
    return;
  }
  json(res, snapshot);
});

const liveSessions = [
  {
    id: 'sess-sched-1',
    kind: 'scheduling',
    sessionId: 'acp-sched-1',
    agent: 'Codex',
    model: 'gpt-5',
    project: repo,
    cwd: repo,
    title: '日常巡检调度会话',
    status: 'idle',
    statusText: '待命',
    prompt: '巡检状态',
    messages: [{ role: 'agent', text: '巡检正常。', at: '2026-12-11T01:01:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    createdAt: '2026-12-11T01:00:00Z',
    updatedAt: '2026-12-11T01:01:00Z',
  },
  {
    id: 'sess-normal-2',
    kind: 'normal',
    sessionId: 'acp-normal-2',
    agent: 'Codex',
    model: 'gpt-5',
    project: repo,
    cwd: repo,
    title: '账单接口排查普通会话',
    status: 'idle',
    statusText: '待命',
    prompt: '排查账单接口耗时',
    messages: [{ role: 'agent', text: '已定位慢查询索引缺失。', at: '2026-12-11T01:02:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    createdAt: '2026-12-11T01:00:00Z',
    updatedAt: '2026-12-11T01:02:00Z',
  },
  {
    id: 'sess-design-3',
    kind: 'design',
    sessionId: 'acp-design-3',
    agent: 'Codex',
    model: 'gpt-5',
    project: repo,
    cwd: repo,
    title: '多端通知体验设计会话',
    status: 'idle',
    statusText: '待命',
    planApproved: false,
    prompt: '设计多端长文通知',
    messages: [{ role: 'agent', text: '设计稿草案已就绪。', at: '2026-12-11T01:03:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [
      { id: 'perm-77', toolKind: 'edit', title: '写入设计清单', reason: '落盘 design-manifest.json', canAlways: false },
    ],
    createdAt: '2026-12-11T01:00:00Z',
    updatedAt: '2026-12-11T01:03:00Z',
  },
];

const sessions = {
  async list() { return liveSessions; },
  async listArchived() { return []; },
  async send(_id, text) { return { ok: true, text }; },
  async restoreFromHub() {},
  dispose() {},
};

const dagRunDetail = {
  run: {
    runId: 'dagrun-done-1',
    planId: 'notify-fix-plan',
    project: repo,
    status: 'done',
    createdAt: '2026-12-11T01:00:00Z',
    nodes: [{ id: 'fix-notify-click-routing', title: '修复通知点击路由', depends_on: [] }],
    publish: { nodes: { 'fix-notify-click-routing': { state: 'accepted' } } },
  },
  nodeRuns: [],
};

const dagService = {
  list() { return [dagRunDetail.run]; },
  creations() { return []; },
  get(runId) {
    if (runId === dagRunDetail.run.runId) return dagRunDetail;
    const err = new Error('not found');
    err.status = 404;
    throw err;
  },
};

const server = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: 'owner-secret-notify-test',
  root,
  rulesFile,
  projectRoots: [root],
  dagService,
}, sessions);

const baseUrl = await listen(server);
let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
  });

  // --- 场景 1：初始在总览且默认会话 tab 为 scheduling 时，点击非激活类型（normal / design）通知均能切 tab 并定位 ---
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto(baseUrl);
  await page.waitForFunction(() => document.getElementById('connection')?.textContent?.includes('已连接'));

  // 1a) 点击 normal 会话通知（带 sessionType: 'normal'）
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'session', view: 'sessions', sessionId: 'sess-normal-2', sessionType: 'normal' },
        targetUrl: '#sessions',
      },
    }));
  });
  await page.waitForFunction(() => {
    const viewVisible = document.getElementById('view-sessions')?.hidden === false;
    const tabActive = document.querySelector('.session-kind-tabs [data-kind="normal"]')?.classList.contains('active');
    const card = document.querySelector('#session-workspace-body .session-card[data-session="sess-normal-2"]');
    return Boolean(viewVisible && tabActive && card);
  });

  // 1b) 回到总览后，点击 design 权限通知（即使旧载荷省略 sessionType，也应按会话真实类型切到 design 并定位权限卡）
  await page.evaluate(() => {
    document.querySelector('[data-view="overview"]')?.click();
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'session', view: 'sessions', sessionId: 'sess-design-3', permissionId: 'perm-77' },
        targetUrl: '#sessions',
      },
    }));
  });
  await page.waitForFunction(() => {
    const viewVisible = document.getElementById('view-sessions')?.hidden === false;
    const tabActive = document.querySelector('.session-kind-tabs [data-kind="design"]')?.classList.contains('active');
    const perm = document.querySelector('#session-workspace-body .session-card[data-session="sess-design-3"] .permission-card[data-permission="perm-77"]');
    return Boolean(viewVisible && tabActive && perm);
  });

  // --- 场景 2：后台新产生的会话尚未进入当前页轮询缓存时点击通知，自动刷新一次并定位而非误报缺失 ---
  liveSessions.push({
    id: 'sess-normal-late',
    kind: 'normal',
    sessionId: 'acp-normal-late',
    agent: 'Codex',
    model: 'gpt-5',
    project: repo,
    cwd: repo,
    title: '关窗期间新产生的普通会话',
    status: 'idle',
    statusText: '待命',
    prompt: '补充验证',
    messages: [{ role: 'agent', text: '新回复已送达。', at: '2026-12-11T01:05:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    createdAt: '2026-12-11T01:05:00Z',
    updatedAt: '2026-12-11T01:05:00Z',
  });
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'session', view: 'sessions', sessionId: 'sess-normal-late', sessionType: 'normal' },
        targetUrl: '#sessions',
      },
    }));
  });
  await page.waitForFunction(() => Boolean(
    document.querySelector('#session-workspace-body .session-card[data-session="sess-normal-late"]'),
  ));

  // 2b) 已存在会话在关窗常驻期间新产生待允许权限卡（页面缓存尚未包含 perm-late-88）时点击通知：必须刷新并定位新权限卡，不得误报「已处理」
  liveSessions[2].pendingPermissions.push({
    id: 'perm-late-88',
    toolKind: 'shell',
    title: '执行验证脚本',
    reason: '关窗期间新增的待允许请求',
    canAlways: false,
  });
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'session', view: 'sessions', sessionId: 'sess-design-3', sessionType: 'design', permissionId: 'perm-late-88' },
        targetUrl: '#sessions',
      },
    }));
  });
  const latePermState = await page.waitForFunction(() => {
    const perm = document.querySelector('#session-workspace-body .session-card[data-session="sess-design-3"] .permission-card[data-permission="perm-late-88"]');
    if (!perm) return null;
    return { notice: document.getElementById('notice')?.textContent || '' };
  }, { timeout: 1500 }).then(h => h.jsonValue());
  assert.ok(!latePermState.notice.includes('已处理'), `新权限卡尚未处理，不得误报已处理：${latePermState.notice}`);

  // --- 场景 3：目标已不存在时落回总览并展示可读提示，不白屏、不静默无反应 ---
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'session', view: 'sessions', sessionId: 'sess-gone-999', sessionType: 'design' },
        targetUrl: '#sessions',
      },
    }));
  });
  const missingSessionState = await page.waitForFunction(() => {
    const overviewVisible = document.getElementById('view-overview')?.hidden === false;
    const notice = document.getElementById('notice');
    const summaryReady = Boolean(document.getElementById('summary')?.children.length);
    if (!overviewVisible || !notice || notice.hidden || !notice.textContent.includes('总览') || !summaryReady) return null;
    return { hash: window.location.hash, notice: notice.textContent };
  }).then(h => h.jsonValue());
  assert.equal(missingSessionState.hash, '#overview');
  assert.match(missingSessionState.notice, /不存在|已结束/);

  // 切到会话页后再点一张已不存在的卡片通知 → 同样落回总览并提示
  await page.evaluate(() => {
    document.querySelector('[data-view="sessions"]')?.click();
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'todos', view: 'cards', cardId: 9999 },
        targetUrl: '#cards',
      },
    }));
  });
  const missingCardState = await page.waitForFunction(() => {
    const overviewVisible = document.getElementById('view-overview')?.hidden === false;
    const notice = document.getElementById('notice');
    if (!overviewVisible || !notice || notice.hidden || !notice.textContent.includes('待处理')) return null;
    return { hash: window.location.hash, notice: notice.textContent };
  }).then(h => h.jsonValue());
  assert.equal(missingCardState.hash, '#overview');
  assert.match(missingCardState.notice, /总览/);

  await page.evaluate(async () => {
    (await import('/i18n.mjs')).setLang('en');
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: { route: { page: 'todos', view: 'cards', cardId: 9998 }, targetUrl: '#cards' },
    }));
  });
  await page.waitForFunction(() => document.getElementById('notice')?.textContent.toLowerCase().includes('returned to overview'), null, { timeout: 5000 });
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // --- 场景 4：关闭标签后冷开重连（A: 模块执行前已注入 __nomotoPendingNotificationRoute；B: 首轮快照延迟返回前收到点击事件）---
  // 4A) 模拟冷开标签 did-finish-load 注入 __nomotoPendingNotificationRoute
  const coldSessionPage = await context.newPage();
  coldSessionPage.on('pageerror', error => pageErrors.push(error.message));
  await coldSessionPage.addInitScript(() => {
    window.__nomotoPendingNotificationRoute = {
      route: { page: 'session', view: 'sessions', sessionId: 'sess-design-3', sessionType: 'design', permissionId: 'perm-77' },
      targetUrl: '#sessions',
    };
  });
  await coldSessionPage.goto(baseUrl);
  await coldSessionPage.waitForFunction(() => {
    const viewVisible = document.getElementById('view-sessions')?.hidden === false;
    const tabActive = document.querySelector('.session-kind-tabs [data-kind="design"]')?.classList.contains('active');
    const card = document.querySelector('#session-workspace-body .session-card[data-session="sess-design-3"]');
    return Boolean(viewVisible && tabActive && card);
  });
  await coldSessionPage.close();

  // 4B) 模拟冷开标签首轮 /api/state 尚未返回（state.snapshot 仍为 null）时立即收到卡片点击事件
  hubDelayMs = 160;
  const coldCardPage = await context.newPage();
  coldCardPage.on('pageerror', error => pageErrors.push(error.message));
  await coldCardPage.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  // atomic-ok: coldCardPage 是新建冷开标签的 Playwright Page 整页对象，非两步式元素句柄
  await coldCardPage.evaluate(() => {
    window.dispatchEvent(new CustomEvent('nomoto:notification-click', {
      detail: {
        route: { page: 'todos', view: 'cards', cardId: 312 },
        targetUrl: '#cards',
      },
    }));
  });
  await coldCardPage.waitForFunction(() => {
    const viewVisible = document.getElementById('view-cards')?.hidden === false;
    const card = document.querySelector('#cards-list .decision-card[data-card="312"]');
    return Boolean(viewVisible && card);
  });
  hubDelayMs = 0;
  await coldCardPage.close();

  // 4C) 冷开标签点击整链完成通知（/api/dag-runs 晚于 /api/state 返回，且目标 DAG 已完结进入历史区）→ 等待 DAG 数据加载后定位详情，不得误判不存在
  const coldDagPage = await context.newPage();
  coldDagPage.on('pageerror', error => pageErrors.push(error.message));
  await coldDagPage.route('**/api/dag-runs**', async route => {
    await new Promise(r => setTimeout(r, 140));
    await route.continue();
  });
  await coldDagPage.addInitScript(() => {
    window.__nomotoPendingNotificationRoute = {
      route: { page: 'node-delivery', view: 'overview', runId: 'dagrun-done-1' },
      targetUrl: '#overview',
    };
  });
  await coldDagPage.goto(baseUrl);
  const coldDagState = await coldDagPage.waitForFunction(() => {
    const dagVisible = document.getElementById('view-dag')?.hidden === false;
    const detailText = document.getElementById('dag-detail')?.textContent || '';
    if (!dagVisible || !detailText.includes('notify-fix-plan')) return null;
    return { notice: document.getElementById('notice')?.textContent || '' };
  }, { timeout: 3000 }).then(h => h.jsonValue());
  assert.ok(!coldDagState.notice.includes('不存在'), `冷开整链完成通知不得误报不存在：${coldDagState.notice}`);
  await coldDagPage.close();

  assert.deepEqual(pageErrors, [], `页面运行期不得出现未捕获异常：${pageErrors.join('; ')}`);
  await page.close();
} finally {
  if (context) await context.close().catch(() => {});
  await close(server).catch(() => {});
  await close(hub.server).catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
