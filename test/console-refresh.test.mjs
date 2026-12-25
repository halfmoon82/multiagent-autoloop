// 控制台右上角刷新兜底（#962）回归测试：
// 覆盖：立即刷新中反馈与防重复点击、后台轮询进行中强制发新请求、当前视图专属数据重拉（DAG/管理后台/软件更新）、
// 失败与超时（~10s）触发一次整页 reload 且加载后自动刷新失败不再循环、Mac 设备视图一致行为与设计 verifier 核验。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

process.env.HUB_SNAPSHOT_ENABLED = '0'; // 本文件验证前端刷新按钮交互（手动刷新立即直读中台）；快照路径见 test/hub-snapshot.test.mjs

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const makeTmp = prefix => mkdtempSync(path.join(tmpdir(), prefix));
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = () => { try { return existsSync(chromium.executablePath()); } catch { return false; } };
const browserSkip = hasBundledChromium() || existsSync(CHROME_PATH) ? false : '未安装 Playwright Chromium，跳过浏览器回归';

let sharedBrowserPromise = null;
const getBrowser = () => {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium.launch({ headless: true, ...(hasBundledChromium() ? {} : { executablePath: CHROME_PATH }) });
  }
  return sharedBrowserPromise;
};
after(async () => {
  if (sharedBrowserPromise) await (await sharedBrowserPromise).close().catch(() => {});
});

async function startFixture({ dagRuns = [], updateFetch = null } = {}) {
  const root = makeTmp('console-refresh-');
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex', access: 'full' } },
    rules: [{ name: '巡检', when: { source: 'local', types: ['demo.*'] }, to: 'codex', cwd: repo, prompt: 'test', resume: false }],
    elsewhere: [],
  }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ maxSessions: 6 }));

  let hubSeq = 1;
  let hubSummary = '初始状态摘要';
  const hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, {
        seq: hubSeq,
        totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: hubSeq },
        spending: { today: { rounds: 1, tokens: 100, cost: 0.01, missingCost: 0 } },
        cards: [],
        agents: [{ id: 'codex', name: 'Codex', worker: 'w', online: true }],
        channels: [],
        lines: [],
        runs: [{ id: 1, rule: '巡检', agent: 'codex', state: 'done', finishedAt: new Date().toISOString(), summary: hubSummary }],
        timers: [],
        hasMore: false,
      });
    }
    return json(res, {});
  });

  const sessionsStub = {
    async list() { return []; },
    async listArchived() { return []; },
  };
  let dagListCalls = 0;
  let dagDetailCalls = 0;
  const dagStub = {
    list() {
      dagListCalls += 1;
      return dagRuns.map(item => item.run);
    },
    get(id) {
      dagDetailCalls += 1;
      return dagRuns.find(item => item.run.runId === id) || null;
    },
    creations() { return []; },
  };
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac Client', platform: 'macOS' });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [root],
    deviceAuth,
    dagService: dagStub,
    sessionPlugins: false,
    platformCatalog: { acp: () => [], codex: () => ['gpt-5'], claude: () => [] },
    platformCheck: async () => {},
    ...(updateFetch ? { updateFetch } : {}),
  }, sessionsStub);
  const url = await listen(server);
  return {
    root,
    repo,
    url,
    bound,
    setHubState(seq, summary) { hubSeq = seq; hubSummary = summary; },
    getDagCalls: () => ({ list: dagListCalls, detail: dagDetailCalls }),
    async closeAll() {
      server.closeAllConnections?.();
      hub.server.closeAllConnections?.();
      await close(server);
      await close(hub.server);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('设计 verifier 四个交互标记全部命中（header-refresh）', async t => {
  const baselineDir = path.join(repoRoot, 'docs/design/2026-12-13-console-refresh-fallback-baseline');
  const manifest = JSON.parse(readFileSync(path.join(baselineDir, 'design-manifest.json'), 'utf8'));
  const verifier = await import(path.join(baselineDir, 'verifiers/refresh-design.verify.mjs'));
  const evidenceDir = makeTmp('refresh-design-evidence-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const result = await verifier.verify({
    worktree: repoRoot,
    evidenceDir,
    designBaseline: { manifest },
    contract: { surfaceIds: ['header-refresh'] },
  });
  assert.equal(result.ok, true, `设计 verifier 必须全绿：${JSON.stringify(result.checks)}`);
  assert.equal(result.checks.length, 4);
  for (const check of result.checks) assert.equal(check.ok, true, `${check.id}: ${check.detail}`);
});

test('点击刷新立即显示「刷新中…」且禁用防重复，假 Hub 返回后恢复并 toast「已刷新 HH:MM:SS」；后台轮询进行中点击仍发新请求', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const releases = [];
  t.after(async () => {
    while (releases.length) releases.pop()();
    await context.close().catch(() => {});
    await fixture.closeAll();
  });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));

  // 1) 延迟下一次 /api/state，点击 #refresh 后立刻检查「刷新中…」+ disabled + aria-busy，并验证重复点击不发多余请求
  let holdState = true;
  let manualStateRequests = 0;
  await page.route('**/api/state', async route => {
    if (!holdState) return route.continue();
    manualStateRequests += 1;
    await new Promise(resolve => { releases.push(resolve); });
    return route.continue();
  });

  fixture.setHubState(2, '手动刷新后的最新摘要');
  const immediateState = await page.evaluate(() => {
    const btn = document.getElementById('refresh');
    btn.click();
    const afterFirst = { text: btn.textContent, disabled: btn.disabled, busy: btn.getAttribute('aria-busy') };
    // 期间重复点击必须无效
    btn.click();
    btn.click();
    return afterFirst;
  });
  assert.equal(immediateState.text, '刷新中…');
  assert.equal(immediateState.disabled, true);
  assert.equal(immediateState.busy, 'true');
  await page.waitForTimeout(150);
  assert.equal(manualStateRequests, 1, '刷新中重复点击不得发起额外请求');

  holdState = false;
  while (releases.length) releases.pop()();
  await page.waitForFunction(() => {
    const btn = document.getElementById('refresh');
    const toast = document.getElementById('toast');
    return btn && !btn.disabled && btn.textContent === '刷新' && toast && !toast.hidden && /^已刷新 \d{2}:\d{2}:\d{2}$/.test(toast.textContent || '');
  }, null, { timeout: 5000 });
  const afterDone = await page.evaluate(() => ({
    text: document.getElementById('refresh')?.textContent,
    disabled: document.getElementById('refresh')?.disabled,
    busy: document.getElementById('refresh')?.getAttribute('aria-busy'),
    toast: document.getElementById('toast')?.textContent,
  }));
  assert.equal(afterDone.text, '刷新');
  assert.equal(afterDone.disabled, false);
  assert.equal(afterDone.busy, null);
  assert.match(afterDone.toast, /^已刷新 \d{2}:\d{2}:\d{2}$/);
  await page.unroute('**/api/state');

  // 2) 后台 2s 轮询进行中卡住时点击 #refresh：必须不被后台轮询闸门吞掉，立即发出新请求并采用最新结果
  let trappedBg = false;
  let releaseBg = null;
  let stateHits = 0;
  await page.route('**/api/state', async route => {
    stateHits += 1;
    if (!trappedBg) {
      trappedBg = true;
      const response = await route.fetch();
      const body = await response.text();
      await new Promise(resolve => { releaseBg = resolve; releases.push(resolve); });
      return route.fulfill({ status: response.status(), contentType: 'application/json', body }).catch(() => {});
    }
    return route.continue();
  });

  // 等一轮后台 2 秒轮询进入在途状态
  await page.waitForFunction(() => true);
  for (let i = 0; i < 40 && !trappedBg; i += 1) await page.waitForTimeout(100);
  assert.equal(trappedBg, true, '应已捕获到一轮在途后台轮询');

  fixture.setHubState(3, '穿透后台闸门的新摘要');
  const hitsBeforeClick = stateHits;
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('done-list')?.innerText?.includes('穿透后台闸门的新摘要'), null, { timeout: 5000 });
  assert.ok(stateHits > hitsBeforeClick, '后台轮询在途时点击刷新必须发出新的 /api/state 请求');

  // 放行迟到的旧后台轮询，不得倒退覆盖最新结果
  releaseBg?.();
  await page.waitForTimeout(300);
  assert.ok((await page.evaluate(() => document.getElementById('done-list')?.innerText || '')).includes('穿透后台闸门的新摘要'));
  await page.unroute('**/api/state');
  assert.deepEqual(errors, []);
});

test('当前在 DAG、管理后台（平台与模型 / 软件更新）视图时点击刷新会重拉该视图专属数据', { skip: browserSkip }, async t => {
  const dagRun = {
    run: {
      runId: 'dag-demo-1',
      planId: 'plan-demo',
      project: '/tmp/demo',
      status: 'running',
      createdAt: '2026-12-13T10:00:00Z',
      updatedAt: '2026-12-13T10:01:00Z',
    },
    plan: { plan_id: 'plan-demo' },
    nodes: [{ id: 'n1', title: '节点一', depends_on: [] }],
    nodeRuns: [{ nodeId: 'n1', status: 'running', generation: 1, attempt: 1 }],
  };
  const fixture = await startFixture({ dagRuns: [dagRun] });
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });

  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  let adminPlatformHits = 0;
  let cachedAdminBody = null;
  let updateCheckHits = 0;
  let hubUpdateCheckHits = 0;
  await page.route('**/api/admin/platform-models', async route => {
    if (route.request().method() === 'GET') {
      adminPlatformHits += 1;
      if (cachedAdminBody) {
        return route.fulfill({ status: 200, contentType: 'application/json', body: cachedAdminBody });
      }
      const res = await route.fetch();
      cachedAdminBody = await res.text();
      return route.fulfill({ status: res.status(), contentType: 'application/json', body: cachedAdminBody });
    }
    return route.continue();
  });
  await page.route('**/api/update-check*', route => {
    updateCheckHits += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'up-to-date', current: '2.1.0', latest: '2.1.0', source: 'github' }) });
  });
  await page.route('**/api/hub-update-check', route => {
    hubUpdateCheckHits += 1;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ status: 'up-to-date', current: '1.8.1' }) });
  });

  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));

  // 1) DAG 视图：点击 #refresh 必须重拉 /api/dag-runs 与详情
  await page.locator('#dag-overview-list [data-dag-open="dag-demo-1"]').waitFor({ timeout: 5000 });
  await page.locator('#dag-overview-list [data-dag-open="dag-demo-1"]').click();
  await page.waitForFunction(() => !document.getElementById('view-dag')?.hidden);
  const dagBefore = fixture.getDagCalls();
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('refresh')?.textContent === '刷新' && !document.getElementById('refresh')?.disabled, null, { timeout: 5000 });
  const dagAfter = fixture.getDagCalls();
  assert.ok(dagAfter.list > dagBefore.list, 'DAG 视图点击刷新必须重拉 /api/dag-runs');
  assert.ok(dagAfter.detail > dagBefore.detail, 'DAG 视图点击刷新必须重拉当前 DAG 详情');

  // 2) 管理后台 -> 平台与模型：点击 #refresh 必须重拉 /api/admin/platform-models
  await page.locator('.nav-item[data-view="admin"]').click();
  await page.waitForFunction(() => !document.getElementById('view-admin')?.hidden);
  await page.waitForFunction(() => {
    const host = document.querySelector('#admin-platform-models');
    return host && !host.textContent?.includes('正在读取') && host.children.length > 0;
  }, null, { timeout: 15000 });
  const adminBefore = adminPlatformHits;
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('refresh')?.textContent === '刷新' && !document.getElementById('refresh')?.disabled, null, { timeout: 10000 });
  assert.ok(adminPlatformHits > adminBefore, '管理后台平台与模型页点击刷新必须重拉 /api/admin/platform-models');

  // 3) 管理后台 -> 软件更新：点击 #refresh 必须重拉控制台与 Hub 更新检查
  await page.locator('.admin-subnav a[data-admin-pane="admin-updates"]').click();
  await page.waitForFunction(() => !document.getElementById('admin-updates')?.hidden);
  const updateBefore = updateCheckHits;
  const hubUpdateBefore = hubUpdateCheckHits;
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('refresh')?.textContent === '刷新' && !document.getElementById('refresh')?.disabled, null, { timeout: 10000 });
  assert.ok(updateCheckHits > updateBefore, '软件更新页点击刷新必须重拉 /api/update-check');
  assert.ok(hubUpdateCheckHits > hubUpdateBefore, '软件更新页点击刷新必须重拉 /api/hub-update-check');
  assert.deepEqual(errors, []);
});

test('接口失败时提示原因并触发一次整页重新加载，重载后持续失败不会循环 reload', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });

  const page = await context.newPage();
  let navigations = 0;
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations += 1;
  });

  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));
  const navBefore = navigations;

  // 拦截 /api/state 返回 500，持续生效（包括 reload 之后）
  await page.route('**/api/state', route => route.fulfill({
    status: 500,
    contentType: 'application/json',
    body: JSON.stringify({ error: '中台暂时不可用' }),
  }));

  await page.evaluate(() => {
    window.__seenFailNotice = '';
    const box = document.getElementById('notice');
    if (!box) return;
    new MutationObserver(() => {
      const text = box.textContent || '';
      if (text.includes('刷新失败')) sessionStorage.setItem('__test_seen_fail_notice', text);
    }).observe(box, { childList: true, subtree: true, characterData: true, attributes: true });
  });

  const reloaded = page.waitForEvent('load', { timeout: 5000 });
  await page.locator('#refresh').click();
  await reloaded;
  assert.equal(navigations, navBefore + 1, '手动刷新失败必须触发恰好一次整页重新加载');
  const seenFailNotice = await page.evaluate(() => sessionStorage.getItem('__test_seen_fail_notice') || '');
  assert.match(seenFailNotice, /刷新失败：.*中台暂时不可用.*正在重新加载页面/, '重载前必须提示失败原因与正在重新加载页面');

  // 等待 3.2 秒（覆盖加载后首次自动刷新 + 至少一次 2 秒后台自动刷新），确认绝不会再次自动 reload
  await page.waitForTimeout(3200);
  assert.equal(navigations, navBefore + 1, '重载后自动刷新持续失败不得再次自动 reload（防止无限循环）');
  const afterReloadNotice = await page.evaluate(() => document.getElementById('notice')?.textContent || '');
  assert.match(afterReloadNotice, /无法更新|中台暂时不可用/);
});

test('接口超过约 10 秒无结果时超时兜底触发一次整页重新加载且不循环', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const releases = [];
  t.after(async () => {
    while (releases.length) releases.pop()();
    await context.close().catch(() => {});
    await fixture.closeAll();
  });

  const page = await context.newPage();
  let navigations = 0;
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) navigations += 1;
  });

  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));
  const navBefore = navigations;

  await page.route('**/api/state', async route => {
    if (navigations > navBefore) {
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: '仍断网' }) });
    }
    await new Promise(resolve => {
      const timer = setTimeout(resolve, 20000);
      timer.unref?.();
      releases.push(() => { clearTimeout(timer); resolve(); });
    });
    return route.abort().catch(() => {});
  });

  await page.evaluate(() => {
    const box = document.getElementById('notice');
    if (!box) return;
    new MutationObserver(() => {
      const text = (box.textContent || '').trim();
      if (text) sessionStorage.setItem('__test_last_timeout_notice', text);
    }).observe(box, { childList: true, subtree: true, characterData: true, attributes: true });
  });

  const t0 = Date.now();
  const reloaded = page.waitForEvent('load', { timeout: 18000 });
  reloaded.catch(() => {});
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('refresh')?.textContent === '刷新中…' && document.getElementById('refresh')?.disabled === true, null, { timeout: 5000 });
  await reloaded;
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 9000 && elapsed <= 16500, `超时兜底应在约 10 秒触发，实测 ${elapsed}ms`);
  assert.equal(navigations, navBefore + 1, '超时兜底必须触发恰好一次整页重新加载');
  const lastTimeoutNotice = await page.evaluate(() => sessionStorage.getItem('__test_last_timeout_notice') || '');
  assert.match(lastTimeoutNotice, /刷新失败：.*超时.*正在重新加载页面/, '超时兜底提示不得被迟到失败覆盖');

  await page.waitForTimeout(2600);
  assert.equal(navigations, navBefore + 1, '超时重载后持续失败不得再次自动 reload');
});

test('Mac 业务数据刷新失败时保留上次页面并提示更新延迟', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext();
  t.after(async () => { await context.close(); await fixture.closeAll(); });
  const page = await context.newPage();
  await page.route('**/app.mjs', async route => {
    const response = await route.fetch();
    const source = (await response.text()).replace("const isMacDevice = location.protocol === 'nomoto:' && location.hostname === 'console';", 'const isMacDevice = true;');
    await route.fulfill({ response, body: source });
  });
  let failState = true;
  let failSessions = false;
  await page.route('**/api/state', route => failState
    ? route.fulfill({ status: 503, json: { error: '状态暂不可用' } })
    : route.continue());
  await page.route('**/api/scheduling-sessions', route => failSessions
    ? route.fulfill({ status: 503, json: { error: '会话暂不可用' } })
    : route.continue());
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '数据更新延迟', null, { timeout: 7000 });
  assert.equal(await page.locator('#connection').getAttribute('class'), 'connection online');
  failState = false;
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));
  failState = true;
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '数据更新延迟', null, { timeout: 7000 });
  assert.equal(await page.locator('#connection').getAttribute('class'), 'connection online');
  failSessions = true;
  await page.waitForResponse(response => response.url().endsWith('/api/scheduling-sessions') && response.status() === 503);
  assert.equal(await page.locator('#connection').getAttribute('class'), 'connection online');
  failState = false;
  failSessions = false;
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '已连接', null, { timeout: 7000 });

  await page.getByRole('button', { name: '会话管理', exact: false }).click();
  await page.route('**/api/projects', route => route.fulfill({
    json: { projects: [{ name: '新登记项目', path: '/workspace/new-approved-project' }] },
  }));
  await page.waitForFunction(() => Boolean(document.querySelector('#new-session-project option[value="/workspace/new-approved-project"]')), null, { timeout: 7000 });
});

test('Mac 客户端设备视图（createDeviceView）下手动刷新在总览/管理后台一致可用，不因未映射接口误报失败', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const macView = createDeviceView({
    consoleId: 'mac-refresh-test',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ origin: fixture.url }),
      getDeviceToken: () => fixture.bound.deviceToken,
    },
  });
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });

  const page = await context.newPage();
  const errors = [];
  const forbiddenPaths = [];
  page.on('pageerror', err => errors.push(err.message));

  // 用真实 Mac createDeviceView 承接所有静态资源与 /api/* 路由
  await page.route('http://device.test/**', async route => {
    const reqUrl = new URL(route.request().url());
    const req = route.request();
    const method = req.method();
    const rawBody = ['GET', 'HEAD'].includes(method) ? undefined : req.postDataBuffer();
    const response = await macView(new Request(`nomoto://console${reqUrl.pathname}${reqUrl.search}`, {
      method,
      headers: req.headers(),
      ...(rawBody ? { body: rawBody } : {}),
    }));
    if (response.status === 403 && reqUrl.pathname.startsWith('/api/')) {
      forbiddenPaths.push(reqUrl.pathname);
    }
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: Buffer.from(await response.arrayBuffer()),
    }).catch(() => {});
  });

  await page.goto('http://device.test/');
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));

  // 总览点击刷新成功且提示已刷新时间
  await page.locator('#refresh').click();
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    const btn = document.getElementById('refresh');
    return btn && !btn.disabled && toast && !toast.hidden && /^已刷新 \d{2}:\d{2}:\d{2}$/.test(toast.textContent || '');
  }, null, { timeout: 5000 });

  // 管理后台平台与模型页点击刷新同样成功（经 /api/mobile/admin/platform-models + /api/mobile/session-limit）
  await page.locator('.nav-item[data-view="admin"]').click();
  await page.waitForFunction(() => {
    const host = document.querySelector('#admin-platform-models');
    return host && !host.textContent?.includes('正在读取') && host.children.length > 0;
  }, null, { timeout: 15000 });
  await page.locator('#refresh').click();
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    const btn = document.getElementById('refresh');
    return btn && !btn.disabled && toast && !toast.hidden && /^已刷新 \d{2}:\d{2}:\d{2}$/.test(toast.textContent || '');
  }, null, { timeout: 15000 });

  // 管理后台软件更新页点击刷新同样经设备镜像路由成功（/api/mobile/console-update-check + /api/mobile/hub-update-check）
  await page.route('http://device.test/api/update-check*', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'up-to-date', current: '2.1.0', latest: '2.1.0', source: 'github' }),
  }));
  await page.route('http://device.test/api/hub-update-check', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({ status: 'up-to-date', current: '1.8.1' }),
  }));
  await page.locator('.admin-subnav a[data-admin-pane="admin-updates"]').click();
  await page.waitForFunction(() => !document.getElementById('admin-updates')?.hidden);
  await page.locator('#refresh').click();
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast');
    const btn = document.getElementById('refresh');
    return btn && !btn.disabled && toast && !toast.hidden && /^已刷新 \d{2}:\d{2}:\d{2}$/.test(toast.textContent || '');
  }, null, { timeout: 5000 });

  assert.deepEqual(errors, []);
  // Mac 端经 device-view 请求时，不应因缺少映射导致刷新报错
  assert.ok(!forbiddenPaths.includes('/api/admin/platform-models'), `管理后台映射不得 403：${forbiddenPaths}`);
  assert.ok(!forbiddenPaths.includes('/api/dag-runs'), `DAG 映射不得 403：${forbiddenPaths}`);
});

test('网页自动刷新：控制台无响应不足 15 秒不提示，满约 15 秒才提示正在重连与控制台没有回应，恢复后自动回到已连接', { skip: browserSkip, timeout: 60000 }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });
  const page = await context.newPage();
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));

  // 不点刷新按钮：只靠约 2 秒一次的后台自动刷新撞上无响应。
  let down = true;
  await page.route('**/api/state', route => down ? route.abort('connectionrefused') : route.continue());
  const t0 = Date.now();
  await page.waitForTimeout(8000);
  assert.ok((await page.locator('#connection').textContent()).includes('已连接'), '不足 15 秒连接状态保持已连接');
  assert.doesNotMatch(await page.evaluate(() => document.getElementById('notice')?.textContent || ''), /控制台没有回应|正在重连/, '不足 15 秒不得出任何离线提示');

  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '正在重连', null, { timeout: 15000 });
  const elapsed = Date.now() - t0;
  assert.ok(elapsed >= 14000, `约 15 秒后才提示，实测 ${elapsed}ms`);
  assert.match(await page.evaluate(() => document.getElementById('notice')?.textContent || ''), /控制台没有回应：.+已 15 秒无响应/);
  assert.equal(await page.evaluate(() => document.querySelector('main')?.hasAttribute('data-connection-stale')), true, '超时后内容保留并变浅');
  assert.ok((await page.locator('main').innerText()).trim().length > 0, '超时后不清空页面');

  down = false;
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent === '已连接', null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => document.querySelector('main')?.hasAttribute('data-connection-stale')), false, '任何一次成功立即恢复');
});
