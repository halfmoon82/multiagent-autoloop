import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// app-session-search 节点（计划 2026-11-29-app-project-create-search N3）边界测试：
// App 会话搜索与网页版同口径——匹配标题/首轮提示词/项目名/归档摘要，分「进行中」「已归档」两组，
// 带条数、命中来源、关键词高亮；归档摘要缺失降级并如实标注；空结果如实提示覆盖范围。
// 纯逻辑 + 源码安全口径 + 设计合同标记 + 真浏览器链路（假设备桥）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import {
  SEARCH_SCOPE_TEXT, archiveSearchSummary, highlightParts, searchSessionList,
} from '../mobile/app/www/pages/sessions.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { mobileArchiveSummaries } from '../mobile/src/features/sessions/projections.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(REPO, rel), 'utf8');
const browserSkip = (() => {
  try { return process.env.TEST_BROWSER_CHANNEL || existsSync(chromium.executablePath()) ? false : 'npm test 阶段未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const ID = n => `0000000${n}-0000-4000-8000-000000000000`;
const active = [
  { id: 's1', kind: 'scheduling', title: '防回退机制派发跟进', prompt: '给 auto 调度项目加防回退机制', projectLabel: 'auto调度', project: '/p/auto调度', kindLabel: '调度会话', updatedLabel: '11-29 10:12' },
  { id: 's2', kind: 'design', title: 'App 端功能补齐设计', prompt: 'App 新建项目与会话搜索设计确认', projectLabel: 'auto调度', project: '/p/auto调度', kindLabel: '设计会话', updatedLabel: '11-29 11:20' },
  { id: 's3', kind: 'normal', title: '本地周检', prompt: '检查本周任务运行状态', projectLabel: '本地脱敏', project: '/p/本地脱敏', kindLabel: '普通会话', updatedLabel: '11-29 09:40' },
];
const archives = [
  { id: ID(1), title: 'fix11 移除确认执行范围入口', kind: 'design', kindLabel: '设计会话', projectLabel: 'auto调度', endStatusLabel: '已关闭', transcriptCount: 4 },
  { id: ID(2), title: 'fix9 落盘去掉确认按钮', kind: 'scheduling', kindLabel: '调度会话', projectLabel: 'auto调度', endStatusLabel: '已关闭', transcriptCount: 0 },
];
const rawArchives = [
  { id: ID(1), kind: 'design', project: '/p/auto调度', prompt: 'fix11 移除确认执行范围入口', messages: [{ role: 'user', text: 'fix11 移除确认执行范围入口' }, { role: 'agent', text: '主人决定移除该入口，防止范围回退与误授权' }] },
  { id: ID(2), kind: 'scheduling', project: '/p/auto调度', prompt: 'fix9 落盘去掉确认按钮', messages: [] },
];
const search = (query, extra = {}) => searchSessionList({ query, sessions: active, archives, rawArchives, kind: 'all', ...extra });

test('空关键词：不进搜索态（返回 null，沿用既有列表）', () => {
  assert.equal(search(''), null);
  assert.equal(search('   '), null);
});

test('「回退」同时命中进行中（首轮提示词）与已归档（摘要），分两组带命中来源', () => {
  const result = search('回退');
  assert.deepEqual(result.active.map(hit => hit.item.id), ['s1']);
  assert.deepEqual(result.active[0].sources, ['标题', '首轮提示词']);
  assert.deepEqual(result.archived.map(hit => hit.item.id), [ID(1)]);
  assert.deepEqual(result.archived[0].sources, ['归档摘要']);
  assert.equal(result.archived[0].degraded, false);
  assert.equal(result.total, 2);
  assert.match(result.archived[0].excerpt, /防止范围回退/);
});

test('项目名命中进行中与已归档；大小写不敏感；首轮提示词来自原始存档', () => {
  const result = search('AUTO调度');
  assert.deepEqual(result.active.map(hit => hit.item.id), ['s1', 's2']);
  assert.ok(result.active.every(hit => hit.sources.includes('项目名')));
  assert.deepEqual(result.archived.map(hit => hit.item.id), [ID(1), ID(2)]);
  const byPrompt = search('落盘去掉');
  assert.deepEqual(byPrompt.archived[0].sources, ['标题', '首轮提示词']);
});

test('归档摘要缺失（无智能体回复）：降级为标题/提示词/项目名匹配并标注 degraded', () => {
  const result = search('fix9');
  assert.equal(result.archived[0].item.id, ID(2));
  assert.equal(result.archived[0].degraded, true);
  assert.equal(result.archived[0].excerpt, '');
  // 摘要里才有的词，降级条目命中不了，也不会编造命中
  assert.equal(search('防止范围回退').archived.some(hit => hit.item.id === ID(2)), false);
});

test('原始存档缺失：仅按列表上的标题/项目名匹配，且标注降级', () => {
  const result = search('fix9', { rawArchives: [] });
  assert.equal(result.archived[0].degraded, true);
  assert.deepEqual(result.archived[0].sources, ['标题']);
});

test('类型筛选与搜索取交集（两组都受类型限制）；项目筛选由上游快照过滤', () => {
  const design = search('auto调度', { kind: 'design' });
  assert.deepEqual(design.active.map(hit => hit.item.id), ['s2']);
  assert.deepEqual(design.archived.map(hit => hit.item.id), [ID(1)]);
  const normal = search('auto调度', { kind: 'normal' });
  assert.equal(normal.total, 0);
});

test('无结果：total 为 0，覆盖范围文案如实', () => {
  const result = search('zzz-不存在');
  assert.equal(result.total, 0);
  assert.match(SEARCH_SCOPE_TEXT, /标题、首轮提示词、项目名、归档摘要.*不含完整转录/);
});

test('归档摘要口径与服务端 archiveSearchSummary 一致', async () => {
  const { archiveSearchSummary: server, toArchiveSummary } = await import('../src/session-archive.mjs');
  const slimFromFirst = toArchiveSummary(rawArchives[0]);
  assert.equal(slimFromFirst.messages, undefined);
  assert.equal(slimFromFirst.transcriptCount, 2);
  const samples = [
    rawArchives[0], rawArchives[1], slimFromFirst, null, {}, { prompt: 'p  a\nb' },
    { taskTitle: '回退语义标题', prompt: '首轮原文', searchSummary: { title: '   ', summary: '摘要正文' } },
    { messages: [{ role: 'user', text: 'u1' }, { role: 'agent', text: 'a1' }, { role: 'agent', text: `x${'y'.repeat(400)}` }] },
  ];
  for (const sample of samples) assert.deepEqual(archiveSearchSummary(sample), server(sample));
});

test('audit-opt-5: 移动端读取器列表阶段只取精简摘要并保留 transcriptCount，点击时按需拉取单条转录且异常安全回退', async () => {
  const { createSessionsReader } = await import('../mobile/src/features/sessions/browser.mjs');
  const slimArchive = {
    id: ID(1),
    kind: 'design',
    project: '/p/auto调度',
    prompt: 'fix11 移除确认执行范围入口',
    taskTitle: '清理确认入口',
    transcriptCount: 18,
    endStatus: 'closed',
    closedAt: '2026-12-13T01:00:00Z',
    searchSummary: { title: '清理确认入口', summary: '主人决定移除该入口，防止范围回退与误授权' },
  };
  const errArchive = {
    id: ID(2),
    kind: 'scheduling',
    project: '/p/auto调度',
    prompt: 'fix9 落盘去掉确认按钮',
    transcriptCount: 3,
    endStatus: 'closed',
    summaryError: true,
  };
  const calls = [];
  let failDetail = false;
  const reader = createSessionsReader({
    origin: 'https://console.example',
    getToken: async () => 'device-secret',
    fetchImpl: async (url, init) => {
      const pathname = new URL(url).pathname;
      calls.push([pathname, init?.headers?.['x-device-token'], init?.headers?.['x-archive-summary'] || null]);
      if (pathname === '/api/mobile/api/sessions') return { ok: true, status: 200, json: async () => ({ sessions: active }) };
      if (pathname === '/api/mobile/api/session-archives') return { ok: true, status: 200, json: async () => ({ sessions: [slimArchive, errArchive] }) };
      if (pathname === `/api/mobile/api/session-archives/${ID(1)}`) {
        if (failDetail) return { ok: false, status: 502, json: async () => ({ error: '隧道暂时中断' }) };
        return {
          ok: true,
          status: 200,
          json: async () => ({ session: { ...slimArchive, messages: rawArchives[0].messages } }),
        };
      }
      return { ok: false, status: 404, json: async () => ({ error: '会话存档不存在' }) };
    },
  });

  const loaded = await reader.load();
  assert.deepEqual(
    calls,
    [
      ['/api/mobile/api/sessions', 'device-secret', null],
      ['/api/mobile/api/session-archives', 'device-secret', '1'],
    ],
    '列表加载仅在归档列表请求头显式声明 x-archive-summary: 1，不改固定路径且不预取单条转录',
  );
  assert.equal(loaded.snapshot.archives[0].transcriptCount, 18, '无 messages 时从精简摘要保留真实 transcriptCount');
  const hit = searchSessionList({
    query: '防止范围回退',
    sessions: loaded.list.sessions.items,
    archives: loaded.list.archived.items,
    rawArchives: loaded.rawArchives,
  });
  assert.equal(hit.archived.length, 1);
  assert.deepEqual(hit.archived[0].sources, ['归档摘要']);
  assert.equal(hit.archived[0].degraded, false);

  const summaryErrHit = searchSessionList({
    query: 'fix9',
    sessions: loaded.list.sessions.items,
    archives: loaded.list.archived.items,
    rawArchives: loaded.rawArchives,
  });
  assert.equal(summaryErrHit.archived[0].degraded, true, 'summaryError 条目安全降级为标题/提示词匹配');

  // 非 UUID 本地直接拦截，不发越界请求
  const beforeInvalid = calls.length;
  const invalidRes = await reader.readArchive('../rules.json');
  assert.equal(invalidRes.session, null);
  assert.equal(invalidRes.notFound, true);
  assert.equal(calls.length, beforeInvalid);

  // 正常按需读取单条转录（携带 x-device-token）
  const detailOk = await reader.readArchive(ID(1));
  assert.equal(detailOk.error, null);
  assert.equal(detailOk.session.messages.length, 2);
  assert.deepEqual(calls.at(-1), [`/api/mobile/api/session-archives/${ID(1)}`, 'device-secret', null]);

  // 异常回退：网络/服务端错误不抛未捕获异常，返回可读错误信息
  failDetail = true;
  const detailErr = await reader.readArchive(ID(1));
  assert.equal(detailErr.session, null);
  assert.equal(detailErr.notFound, false);
  assert.match(detailErr.error, /隧道暂时中断/);

  // 真实控制台服务端联调：新版 reader 经 x-archive-summary: 1 拿到无 messages 摘要，旧 APK 不带该头仍拿到完整 messages
  const { SessionArchive } = await import('../src/session-archive.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-archive-optin-'));
  try {
    const archive = new SessionArchive(root);
    await archive.save({
      id: ID(1), kind: 'design', project: '/p/auto调度', prompt: '首轮提示', taskTitle: '清理确认入口',
      messages: [{ role: 'user', text: '首轮提示' }, { role: 'agent', text: '主人决定移除该入口' }],
      endStatus: 'closed', closedAt: '2026-12-13T01:00:00Z',
    });
    const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
    const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Phone', platform: 'Android' });
    const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
    const url = await listen(server);
    try {
      const liveReader = createSessionsReader({
        origin: url,
        getToken: async () => bound.deviceToken,
        fetchImpl: (target, init = {}) => fetch(target, { ...init, headers: { ...(init.headers || {}), 'x-forwarded-proto': 'https' } }),
      });
      const liveLoaded = await liveReader.load();
      assert.equal(liveLoaded.rawArchives[0].messages, undefined, '新版 App 读取器收到精简摘要');
      assert.equal(liveLoaded.snapshot.archives[0].transcriptCount, 2);
      const liveDetail = await liveReader.readArchive(ID(1));
      assert.equal(liveDetail.session.messages.length, 2, '按需拉取单条拿到完整转录');

      const legacyApkRes = await fetch(`${url}/api/mobile/api/session-archives`, {
        headers: { 'x-device-token': bound.deviceToken, 'x-forwarded-proto': 'https' },
      });
      const legacyApkJson = await legacyApkRes.json();
      assert.equal(legacyApkJson.sessions[0].messages.length, 2, '未更新旧 APK 仍收到完整转录，不显示 0 条或空白');
    } finally {
      await close(server);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('App 归档列表显示语义标题，搜索该标题和首轮原文都能命中', async () => {
  const { archiveSearchSummary: server } = await import('../src/session-archive.mjs');
  const taskTitle = '修复切换标签页后登录失效';
  const prompt = '升级后切换页面时用户会被踢掉';
  const raw = { id: ID(3), kind: 'normal', prompt, taskTitle, taskTitleLocked: true,
    messages: [{ role: 'user', text: prompt }, { role: 'agent', text: '收到，开始排查。' }] };
  const projected = mobileArchiveSummaries([raw]);
  assert.deepEqual(archiveSearchSummary(raw), server(raw));
  assert.equal(projected[0].title, taskTitle);
  const options = { archives: projected, rawArchives: [raw] };
  assert.deepEqual(searchSessionList({ ...options, query: taskTitle }).archived[0]?.sources, ['标题']);
  assert.deepEqual(searchSessionList({ ...options, query: '被踢掉' }).archived[0]?.sources, ['首轮提示词']);
});

test('高亮切片：命中段与普通段，大小写不敏感，无关键词整段普通', () => {
  assert.deepEqual(highlightParts('防回退机制与回退', '回退'), [
    { text: '防', hit: false }, { text: '回退', hit: true }, { text: '机制与', hit: false }, { text: '回退', hit: true },
  ]);
  assert.deepEqual(highlightParts('Fix11', 'fix'), [{ text: 'Fix', hit: true }, { text: '11', hit: false }]);
  assert.deepEqual(highlightParts('abc', ''), [{ text: 'abc', hit: false }]);
  assert.deepEqual(highlightParts('', 'a'), []);
});

test('源码安全口径与设计合同标记', () => {
  const source = read('mobile/app/www/pages/sessions.mjs');
  assert.ok(!/innerHTML|insertAdjacentHTML|outerHTML/.test(source), '渲染不拼 HTML');
  for (const marker of ['app-session-search', 'keyword-search', 'grouped-active-archived', 'open-archived-result', 'empty-result']) {
    assert.ok(source.includes(marker), `缺设计合同标记 ${marker}`);
  }
  assert.match(read('mobile/app/www/pages/sessions.css'), /\.sessions-search-hit/);
});

// ---------------------------------------------------------------------------
// 真浏览器链路
// ---------------------------------------------------------------------------
async function open(t, { sessions, archivesPayload, transcriptsById = null }) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-session-search-ui-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true, ...(process.env.TEST_BROWSER_CHANNEL ? { channel: process.env.TEST_BROWSER_CHANNEL } : {}) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true })).newPage();
  const pageErrors = [];
  const detailRequests = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: archivesPayload } }));
  if (transcriptsById) {
    await page.route('**/api/mobile/api/session-archives/*', route => {
      const id = decodeURIComponent(new URL(route.request().url()).pathname.split('/').pop());
      detailRequests.push(id);
      const hit = transcriptsById[id];
      if (hit?.status) return route.fulfill({ status: hit.status, json: hit.body || { error: '读取失败' } });
      if (!hit) return route.fulfill({ status: 404, json: { error: '会话存档不存在' } });
      return route.fulfill({ json: { session: hit } });
    });
  }
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('[data-session-id].sessions-item').first().waitFor({ state: 'visible' });
  return { page, pageErrors, detailRequests };
}

const type = (page, text) => page.evaluate(value => {
  const input = document.querySelector('.sessions-search');
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}, text);
const snapshotResults = page => page.evaluate(() => ({
  groups: [...document.querySelectorAll('[data-search-group]')].map(head => ({ kind: head.dataset.searchGroup, text: head.textContent })),
  hits: [...document.querySelectorAll('.sessions-search-hit')].map(hit => ({
    kind: hit.dataset.hitKind, id: hit.dataset.hitId,
    source: hit.querySelector('.sessions-search-source')?.textContent || '',
    marks: [...hit.querySelectorAll('mark')].map(mark => mark.textContent),
  })),
  empty: document.querySelector('.sessions-search-empty')?.textContent || '',
}));

test('浏览器：分组/条数/命中来源/高亮 → 空结果 → 点归档开只读视图 → 点进行中进会话；摘要缺失降级', { skip: browserSkip }, async t => {
  const sessions = [
    { id: 'sess-a', kind: 'scheduling', status: 'idle', project: '/work/auto调度', prompt: '给 auto 调度项目加防回退机制', messages: [], updatedAt: '2026-11-29T02:00:00Z' },
    { id: 'sess-b', kind: 'normal', status: 'idle', project: '/work/other', prompt: '无关会话', messages: [], updatedAt: '2026-11-29T01:00:00Z' },
  ];
  const archivesPayload = [
    { id: ID(1), kind: 'design', project: '/work/auto调度', prompt: 'fix11 移除入口', taskTitle: '清理过时的确认操作', endStatus: 'closed', closedAt: '2026-11-27T01:00:00Z', messages: [{ role: 'user', text: 'fix11 移除入口' }, { role: 'agent', text: '主人决定移除，防止范围回退与误授权' }] },
    { id: ID(2), kind: 'scheduling', project: '/work/auto调度', prompt: 'fix9 落盘去掉按钮', endStatus: 'closed', closedAt: '2026-11-26T01:00:00Z', messages: [] },
  ];
  const { page, pageErrors } = await open(t, { sessions, archivesPayload });

  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('.sessions-chip[data-kind="all"]').textContent(), /All/);
  assert.match(await page.locator('.sessions-chip[data-kind="scheduling"]').textContent(), /Scheduling/);
  assert.match(await page.locator('.sessions-archived-toggle').textContent(), /Archived and history/);
  await page.locator('.sessions-archived-toggle').click();
  assert.match(await page.locator('.sessions-archived-list').textContent(), /View/);
  await page.locator('.sessions-archived-toggle').click();
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

  await type(page, '回退');
  await page.waitForSelector('[data-search-group]');
  let result = await snapshotResults(page);
  assert.deepEqual(result.groups.map(group => group.kind), ['active', 'archived']);
  assert.match(result.groups[0].text, /进行中 1 条/);
  assert.match(result.groups[1].text, /已归档 1 条/);
  const activeHit = result.hits.find(hit => hit.kind === 'active');
  const archivedHit = result.hits.find(hit => hit.kind === 'archived');
  assert.equal(activeHit.id, 'sess-a');
  assert.match(activeHit.source, /命中：.*首轮提示词/);
  assert.deepEqual(activeHit.marks.every(text => text === '回退'), true);
  assert.ok(activeHit.marks.length >= 1);
  assert.match(archivedHit.source, /命中：归档摘要/);
  assert.ok(archivedHit.marks.includes('回退'), '归档摘要片段里的关键词高亮');

  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  result = await snapshotResults(page);
  assert.match(result.groups[0].text, /In progress.*1/);
  assert.match(result.groups[1].text, /Archived.*1/);
  assert.match(result.hits.find(hit => hit.kind === 'active').source, /Matched:.*First-run prompt/);
  assert.ok(result.hits.find(hit => hit.kind === 'archived').marks.includes('回退'));
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

  await type(page, '清理过时的确认操作');
  result = await snapshotResults(page);
  assert.deepEqual(result.hits.map(hit => hit.id), [ID(1)]);
  assert.match(result.hits[0].source, /命中：标题/);
  assert.ok(result.hits[0].marks.includes('清理过时的确认操作'));

  // 摘要缺失的归档：按标题命中并标注降级
  await type(page, 'fix9');
  await page.waitForFunction(() => document.querySelector('[data-hit-id]'));
  result = await snapshotResults(page);
  assert.equal(result.hits.length, 1);
  assert.match(result.hits[0].source, /摘要不可用/);

  // 空结果
  await type(page, 'zzz-没有');
  await page.waitForSelector('.sessions-search-empty');
  result = await snapshotResults(page);
  assert.match(result.empty, /没有找到匹配/);
  assert.match(result.empty, /标题、首轮提示词、项目名、归档摘要/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  result = await snapshotResults(page);
  assert.match(result.empty, /No sessions match "zzz-没有"/);
  assert.match(result.empty, /Search scope/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

  // 点归档 → 只读归档视图
  await type(page, '回退');
  await page.waitForSelector('[data-hit-kind="archived"]');
  await page.evaluate(() => document.querySelector('[data-hit-kind="archived"]').click());
  await page.waitForFunction(() => !document.querySelector('[data-view="archive"]').hidden);
  assert.match(await page.evaluate(() => document.querySelector('.sessions-archive-body').textContent), /只读/);
  assert.match(await page.evaluate(() => document.querySelector('.sessions-archive-body').textContent), /防止范围回退/);

  // 返回后搜索态保留；点进行中 → 会话详情
  await page.evaluate(() => document.querySelector('[data-view="archive"] .sessions-back').click());
  await page.waitForSelector('[data-hit-kind="active"]');
  await page.evaluate(() => document.querySelector('[data-hit-kind="active"]').click());
  await page.waitForFunction(() => !document.querySelector('[data-view="detail"]').hidden);

  // 清空关键词恢复既有列表
  await page.evaluate(() => document.querySelector('[data-view="detail"] .sessions-back').click());
  await type(page, '');
  await page.waitForFunction(() => !document.querySelector('[data-search-group]') && document.querySelectorAll('[data-session-id].sessions-item').length === 2);
  assert.deepEqual(pageErrors, []);
});

test('浏览器：无已归档会话时空结果如实提示覆盖范围（不编造）', { skip: browserSkip }, async t => {
  const sessions = [{ id: 'sess-a', kind: 'scheduling', status: 'idle', project: '/work/p', prompt: '防回退', messages: [], updatedAt: '2026-11-29T02:00:00Z' }];
  const { page, pageErrors } = await open(t, { sessions, archivesPayload: [] });
  await type(page, '没有的词');
  await page.waitForSelector('.sessions-search-empty');
  assert.match(await page.evaluate(() => document.querySelector('.sessions-search-empty').textContent), /不含完整转录/);
  assert.deepEqual(pageErrors, []);
});

test('浏览器：已归档会话只读页提供「产物」入口，点开以归档会话 ID 走同一产物浏览器（终态报告可达）', { skip: browserSkip }, async t => {
  const sessions = [{ id: 'sess-a', kind: 'scheduling', status: 'idle', project: '/work/p', prompt: '进行中', messages: [], updatedAt: '2026-11-29T02:00:00Z' }];
  const archivesPayload = [
    { id: ID(3), kind: 'scheduling', project: '/work/p', prompt: '已关闭调度 收口报告', endStatus: 'closed', closedAt: '2026-11-27T01:00:00Z', messages: [{ role: 'agent', text: '任务链已收口' }] },
  ];
  const { page, pageErrors } = await open(t, { sessions, archivesPayload });
  await type(page, '收口报告');
  await page.waitForSelector('[data-hit-kind="archived"]');
  await page.evaluate(() => document.querySelector('[data-hit-kind="archived"]').click());
  await page.waitForFunction(() => !document.querySelector('[data-view="archive"]').hidden);
  const calls = await page.evaluate(() => {
    const seen = [];
    const original = window.AutoloopHooks.openSessionArtifacts;
    window.AutoloopHooks.openSessionArtifacts = (id, opts) => { seen.push(id); return original?.(id, { ...(opts || {}), artifacts: [] }); };
    const btn = document.querySelector('[data-view="archive"] .sessions-archive-artifacts');
    if (!btn || btn.hidden) return { found: false, seen };
    btn.click();
    return { found: true, text: btn.textContent, seen };
  });
  assert.equal(calls.found, true, '归档只读页必须有「产物」入口');
  assert.match(calls.text, /产物/);
  assert.deepEqual(calls.seen, [ID(3)], '以归档会话 ID 打开产物浏览器');
  assert.deepEqual(pageErrors, []);
});

test('浏览器（audit-opt-5）：列表仅收精简摘要（无 messages），搜索正常命中，点开归档才按需拉取转录；拉取失败安全提示', { skip: browserSkip }, async t => {
  const sessions = [{ id: 'sess-a', kind: 'scheduling', status: 'idle', project: '/work/auto调度', prompt: '进行中任务', messages: [], updatedAt: '2026-12-13T02:00:00Z' }];
  const full1 = {
    id: ID(1), kind: 'design', project: '/work/auto调度', prompt: 'fix11 移除入口', taskTitle: '拆分归档摘要',
    endStatus: 'closed', closedAt: '2026-12-13T01:00:00Z',
    messages: [{ role: 'user', text: 'fix11 移除入口' }, { role: 'agent', text: '按需拉取完整转录正文成功' }],
  };
  const archivesPayload = [
    {
      id: ID(1), kind: 'design', project: '/work/auto调度', prompt: 'fix11 移除入口', taskTitle: '拆分归档摘要',
      transcriptCount: 2, endStatus: 'closed', closedAt: '2026-12-13T01:00:00Z',
      searchSummary: { title: '拆分归档摘要', summary: '按需拉取完整转录正文成功' },
    },
    {
      id: ID(2), kind: 'scheduling', project: '/work/auto调度', prompt: '损坏或断网归档',
      transcriptCount: 5, endStatus: 'closed', closedAt: '2026-12-12T01:00:00Z',
      searchSummary: { title: '损坏或断网归档', summary: '用于测试转录读取失败回退' },
    },
  ];
  const { page, pageErrors, detailRequests } = await open(t, {
    sessions,
    archivesPayload,
    transcriptsById: {
      [ID(1)]: full1,
      [ID(2)]: { status: 502, body: { error: '转录服务暂时不可用' } },
    },
  });
  assert.deepEqual(detailRequests, [], '首屏与列表加载不请求单条转录');

  await type(page, '按需拉取');
  await page.waitForSelector('[data-hit-kind="archived"]');
  assert.deepEqual(detailRequests, [], '关键词搜索只消费摘要，不请求单条转录');

  await page.evaluate(() => document.querySelector('[data-hit-kind="archived"]').click());
  await page.waitForFunction(() => !document.querySelector('[data-view="archive"]').hidden);
  assert.deepEqual(detailRequests, [ID(1)], '点击归档后才按需请求该条转录');
  const okText = await page.evaluate(() => document.querySelector('.sessions-archive-body').textContent);
  assert.match(okText, /2 条转录/);
  assert.match(okText, /按需拉取完整转录正文成功/);

  await page.evaluate(() => document.querySelector('[data-view="archive"] .sessions-back').click());
  await type(page, '用于测试转录读取失败回退');
  await page.waitForSelector('[data-hit-kind="archived"]');
  await page.evaluate(() => document.querySelector('[data-hit-kind="archived"]').click());
  await page.waitForFunction(() => !document.querySelector('[data-view="archive"]').hidden);
  const errText = await page.evaluate(() => document.querySelector('.sessions-archive-body').textContent);
  assert.match(errText, /5 条转录/);
  assert.match(errText, /转录服务暂时不可用/);
  assert.doesNotMatch(errText, /暂无转录记录/, '读取失败不得伪装成空转录');
  assert.deepEqual(pageErrors, []);
});
