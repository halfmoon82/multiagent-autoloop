// 插件市场 + 上下文圆环 390x844 浏览器回归（批次 4c/4）：
// ① 手机端（mobile/app/www 真 DOM）：插件双页签切换、NotebookLM 电脑登录引导（不发安装请求）、
//    billion-context 隐私同意门控/远程安装/三级开关/重启/两步卸载；
// ② 手机端：普通/设计会话工具行不折行、圆环四态（green/orange/red/unknown）、上方弹层不遮输入草稿、
//    plugin-fold 与 native 双路径手动压缩均发 compact 请求、unsupported/busy 禁用、调度会话隐藏圆环、输入框发送零回归；
// ③ 鸿蒙壳（html[data-shell="harmony"] + public/harmony-session.mjs）：双页签切到市场后页签栏仍可见可切回、
//    NotebookLM 提示、billion-context 安装与开关、普通会话圆环与弹层压缩、调度会话隐藏圆环。
// 守门：test/browser-atomic-lint.test.mjs —— 不用 locator 两步式 API，DOM/几何测量全部单个 page.evaluate。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

// 与 browser-session-plugins / browser-harmony-pura 同口径：用系统 Chrome（channel: 'chrome'）跑浏览器回归。
// executablePath 会忽略 channel 参数，探测改为直接试启动一次；起不来就显式跳过。
async function chromeLaunchSkip() {
  try {
    const probe = await chromium.launch({ channel: 'chrome', headless: true });
    await probe.close();
    return false;
  } catch {
    return '无法启动系统 Chrome（channel: chrome），跳过浏览器回归';
  }
}

// ---- 通用小工具：全部走 page.evaluate / page.waitForFunction，避开 2 秒整块重建的两步式读写 ----
async function clickIn(page, selector) {
  await page.evaluate(sel => {
    const el = document.querySelector(sel);
    if (!el) throw new Error(`missing element: ${sel}`);
    el.click();
  }, selector);
}
// 市场操作期间按钮会整卡重建并禁用：等到控件可用（及文案匹配）的同一瞬间在页面内点击，避免点击落在 disabled 上丢失。
async function clickEnabled(page, selector, text = '') {
  await page.waitForFunction(([sel, expected]) => {
    const el = document.querySelector(sel);
    if (!el || el.disabled || !el.textContent.includes(expected)) return false;
    el.click();
    return true;
  }, [selector, text], { timeout: 10_000 });
}
// 隐私告知四条须与网页端 BILLION_CONTEXT_DISCLOSURES 逐字一致、可见且不横向溢出。
async function assertDisclosures(page, cardSelector, itemSelector, label) {
  const source = readFileSync(new URL('../public/session-plugins.mjs', import.meta.url), 'utf8');
  const block = source.match(/BILLION_CONTEXT_DISCLOSURES = i18nTable\(\[([\s\S]*?)\]\);/)?.[1] || '';
  const expected = [...block.matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.equal(expected.length, 4, '网页端告知口径应为四条');
  const actual = await page.evaluate(([cardSel, itemSel]) => {
    const card = document.querySelector(cardSel);
    const items = [...card.querySelectorAll(itemSel)];
    return {
      texts: items.map(item => item.textContent),
      visible: items.every(item => item.getClientRects().length > 0),
      fits: items.every(item => item.scrollWidth <= item.clientWidth && item.getBoundingClientRect().right <= innerWidth),
      cardText: card.textContent,
    };
  }, [cardSelector, itemSelector]);
  assert.deepEqual(actual.texts, expected, `${label}四条隐私告知与网页端一致`);
  assert.equal(actual.visible, true, `${label}隐私告知可见`);
  assert.equal(actual.fits, true, `${label}隐私告知 390 宽不溢出`);
  assert.doesNotMatch(actual.cardText, /远程代理/, `${label}不得误称内容发往远程代理`);
}
async function waitForIn(page, selector, label) {
  await page.waitForFunction(sel => Boolean(document.querySelector(sel)), selector, { timeout: 10_000 });
  assert.ok(true, label);
}
async function waitNode(predicate, label, timeoutMs = 10_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`);
    await new Promise(resolve => setTimeout(resolve, 40));
  }
}

const NOW = '2026-12-28T04:00:00Z';
const usageOf = (level, ratio, compactMode, compactSupported = true) => ({
  applicable: true, level, ratio,
  usedTokens: Math.round(ratio * 100_000), windowTokens: 100_000,
  compactMode, compactSupported, source: 'browser-spec', updatedAt: NOW,
});

// ============================================================================
// ①② 手机端：真 App DOM（绑定 → 解锁 → 会话页）+ 插件市场/压缩端点浏览器侧桩
// ============================================================================
async function runMobileMarketplacePart() {
  const root = mkdtempSync(path.join(tmpdir(), 'plugin-market-mobile-'));
  const profile = mkdtempSync(path.join(tmpdir(), 'plugin-market-mobile-profile-'));
  const repo = mkdtempSync(path.join(tmpdir(), 'plugin-market-mobile-repo-'));
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const records = [
    { id: 'sess-m-normal', kind: 'normal', queuedCount: 2, contextUsage: usageOf('green', 0.2, 'plugin-fold'), upgrade: { status: 'pending', score: 17, reason: '用户理由' }, pendingPermissions: [{ id: 'permission-i18n', reason: '用户授权原因', command: '用户命令', canAlways: true }] },
    { id: 'sess-m-design', kind: 'design', planApproved: true, designDispatch: { status: 'delivery_pending', deliveryPending: true, planId: '用户计划', runId: '用户运行' }, contextUsage: usageOf('orange', 0.7, 'native') },
    { id: 'sess-m-red', kind: 'normal', contextUsage: usageOf('red', 0.9, 'unsupported') },
    { id: 'sess-m-busy', kind: 'normal', contextUsage: usageOf('green', 0.3, 'plugin-fold'), busy: true, queue: [{ id: 'queued-i18n', text: '用户排队内容' }] },
    { id: 'sess-m-unknown', kind: 'normal', contextUsage: { applicable: true, source: 'browser-spec', updatedAt: NOW } },
    { id: 'sess-m-sched', kind: 'scheduling' },
  ].map(session => ({
    sessionId: `acp-${session.id}`, agent: 'Codex ACP', model: 'gpt-5.4',
    project: repo, cwd: repo, title: `测试会话 ${session.id}`, status: 'idle', statusText: '待命',
    prompt: '插件市场回归', messages: [{ role: 'agent', text: '你好，这是测试会话。「用户口令」', at: NOW }],
    liveText: '', busy: false, queued: [], queuedCount: 0, pendingPermissions: [],
    decisions: [], decisionRejects: [], createdAt: NOW, updatedAt: NOW,
    ...session,
  }));
  const compactCalls = [];
  const sessionsFake = {
    records, archived: [],
    async list() { return this.records; },
    async listArchived() { return this.archived; },
    async send(id, text) {
      const session = this.records.find(item => item.id === id);
      session.messages.push({ role: 'user', text, at: NOW }, { role: 'agent', text: `收到：${text}`, at: NOW });
      return session;
    },
    async compactSession(id) {
      compactCalls.push(id);
      const session = this.records.find(item => item.id === id);
      return { ok: true, mode: session?.contextUsage?.compactMode ?? null, sessionId: id };
    },
    async listSessionArtifacts() { return []; },
    dispose() {},
  };

  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { cards: [], runs: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-key', sourceKey: 'source-key', host: '127.0.0.1',
    root, deviceAuth, projectRoots: [repo], rulesFile,
  }, sessionsFake);
  const url = await listen(server);

  // 插件市场桩：完全由浏览器侧状态驱动，验证 UI 契约（同意门控/请求体/回读刷新），不启动真实运行时。
  const market = { installed: false, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: false };
  const pluginRequests = [];
  const marketplaceEntries = () => ([
    { id: 'notebooklm', name: 'NotebookLM', description: ' notebooks 问答', desktopLoginRequired: true, installed: false },
    {
      id: 'billion-context', name: 'billion-context 上下文压缩', kind: 'runtime-proxy',
      description: '本地运行时代理折叠早期历史', installed: market.installed,
      enabled: market.enabled, applyToUserSessions: market.applyToUserSessions, applyToBackgroundTasks: market.applyToBackgroundTasks,
      proxyHealth: { status: 'healthy' }, stats: null, supportedHosts: ['codex'],
    },
  ]);

  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.route('**/api/mobile/api/sessions?id=sess-m-normal', async route => {
      const response = await route.fetch();
      const body = await response.json();
      const list = Array.isArray(body) ? body : body.sessions;
      const session = list?.find(item => item.id === 'sess-m-normal');
      if (session) session.mission = { goal: '用户目标', items: [{ id: 'm1', text: '用户事项', done: false }], authorizedScope: '用户授权范围', ownerBoundary: '用户边界' };
      await route.fulfill({ response, json: body });
    });
    await page.route(/\/api\/mobile\/session-plugins(\/(marketplace|billion-context(\/(install|settings|restart))?)?)?\/?$/, async route => {
      const request = route.request();
      const target = new URL(request.url());
      const method = request.method();
      let body = {};
      try { body = request.postDataJSON() || {}; } catch { /* 交给被测代码 */ }
      pluginRequests.push({ method, path: target.pathname, body });
      const fulfill = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
      if (target.pathname.endsWith('/marketplace')) return fulfill({ plugins: marketplaceEntries() });
      if (target.pathname.endsWith('/install')) { market.installed = true; return fulfill({ ok: true }); }
      if (target.pathname.endsWith('/settings')) { Object.assign(market, body); return fulfill({ ok: true, plugin: marketplaceEntries()[1] }); }
      if (target.pathname.endsWith('/restart')) return fulfill({ ok: true });
      if (method === 'DELETE') { market.installed = false; return fulfill({ ok: true }); }
      return fulfill({ plugins: [] });
    });
    await page.addInitScript(() => {
      let stored = null;
      window.AutoloopSecureStorage = {
        async get() { return stored; },
        async set(value) { stored = value; },
        async remove() { stored = null; },
      };
      window.AutoloopBiometric = { async verify() { return true; } };
    });

    // ---- 绑定 + 解锁进入 App ----
    const qr = deviceAuth.createBinding();
    await page.goto(`${url}/mobile/`);
    await page.waitForFunction(() => Boolean(window.AutoloopHooks));
    await page.locator('#bind-payload').fill(await officialMobilePayload(page, qr.qrPayload));
    await page.locator('#bind-submit').click();
    await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
    await page.locator('#unlock').click();
    await page.locator('#app-main').waitFor({ state: 'visible' });

    await clickIn(page, '[data-tab="sessions"]');
    await waitForIn(page, '.sessions-item[data-session-id="sess-m-normal"]', '会话列表出现测试会话');

    await page.locator('.sessions-chip[data-kind="design"]').click();
    await page.waitForSelector('.sessions-current-card');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    assert.equal(await page.locator('.sessions-current-card .sessions-eyebrow').textContent(), 'Current session');
    assert.equal(await page.locator('.sessions-current-open').textContent(), 'Open session ›');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
    assert.equal(await page.locator('.sessions-current-card .sessions-eyebrow').textContent(), '当前会话');
    await page.locator('.sessions-chip[data-kind="all"]').click();
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    assert.match(await page.locator('.sessions-item[data-session-id="sess-m-normal"] .item-description').textContent(), /2 queued messages/);
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

    // ---- 打开普通会话详情 → 插件弹窗双页签 ----
    await clickIn(page, '.sessions-item[data-session-id="sess-m-normal"]');
    await waitForIn(page, '.sessions-upgrade-card', '升级卡出现');
    await page.locator('.sessions-attachment-input').setInputFiles({ name: '用户图片.png', mimeType: 'image/png', buffer: Buffer.from('image') });
    await page.waitForSelector('.sessions-attachment-chip');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    assert.equal(await page.locator('.sessions-plugin-toggle').getAttribute('aria-label'), 'Session pages');
    assert.deepEqual(await page.locator('.sessions-plugin-toggle button').allTextContents(), ['Chat', 'Plugins']);
    assert.equal(await page.locator('.sessions-plugin-panel').getAttribute('aria-label'), 'Plugin panel');
    assert.equal(await page.locator('.sessions-plugin-context .sessions-context-text').textContent(), 'Plugins');
    const micState = await page.evaluate(() => {
      const mic = document.querySelector('.sessions-composer-tools .sessions-mic');
      return { hidden: mic.hidden, title: mic.title };
    });
    assert.equal(micState.title, micState.hidden ? 'Voice input is unavailable' : 'Voice input');
    assert.match(await page.locator('.sessions-context-bar > .sessions-context-text').first().textContent(), /Project .* · Session context/);
    assert.match(await page.locator('.sessions-detail-prompt').textContent(), /First-run prompt: 插件市场回归/);
    assert.equal(await page.locator('.sessions-message .sessions-role').first().textContent(), 'Session');
    assert.match(await page.locator('.sessions-message').first().textContent(), /你好，这是测试会话/);
    assert.equal(await page.locator('.copy-phrase').first().textContent(), 'Copy');
    assert.equal(await page.locator('.copy-phrase').first().getAttribute('title'), 'Copy this phrase (without quotes)');
    assert.match(await page.locator('.sessions-message').first().textContent(), /用户口令/);
    await page.locator('.sessions-detail-title').click();
    assert.equal(await page.locator('.sessions-title-dialog').getAttribute('aria-label'), 'Full session title');
    assert.equal(await page.locator('.sessions-title-dialog button').textContent(), 'Close dialog');
    await page.locator('.sessions-title-dialog button').click();
    assert.match(await page.locator('.sessions-mission-toggle').textContent(), /Mission/);
    await page.locator('.sessions-mission-toggle').click();
    await page.waitForFunction(() => document.querySelector('.sessions-mission-goal-line')?.textContent.includes('用户目标'));
    assert.match(await page.locator('.sessions-mission-goal-line').textContent(), /Mission: 用户目标/);
    assert.match(await page.locator('.sessions-mission-bounds').textContent(), /用户授权范围.*用户边界/s);
    await page.locator('.sessions-mission-toggle').click();
    assert.equal(await page.locator('.sessions-attachment-image').getAttribute('alt'), 'Preview 用户图片.png');
    assert.equal(await page.locator('.sessions-attachment-chip button').getAttribute('aria-label'), 'Remove attachment 用户图片.png');
    await page.locator('.sessions-attachment-chip button').click();
    await page.waitForFunction(() => document.querySelector('.sessions-upgrade-card')?.textContent.includes('Suggest opening a design session'), null, { timeout: 5000 });
    assert.match(await page.locator('.sessions-upgrade-card').textContent(), /Reason: 用户理由/);
    await page.route('**/api/mobile/sessions/sess-m-normal/upgrade', route => route.fulfill({ status: 409, json: { error: '用户原始错误' } }));
    await clickIn(page, '[data-action="upgrade-stay"]');
    await page.waitForFunction(() => document.querySelector('.sessions-banner-text')?.textContent.includes('用户原始错误'));
    assert.equal(await page.locator('.sessions-banner-text').textContent(), 'Could not complete: 用户原始错误');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
    assert.equal(await page.locator('.sessions-banner-text').textContent(), '没能完成：用户原始错误');
    await page.unroute('**/api/mobile/sessions/sess-m-normal/upgrade');
    await page.waitForFunction(() => document.querySelector('.sessions-upgrade-card')?.textContent.includes('建议改开设计会话'), null, { timeout: 5000 });
    await waitForIn(page, '.sessions-composer-input', '进入会话详情');
    await page.locator('.sessions-composer-input').fill('用户草稿');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    await page.waitForFunction(() => document.querySelector('[data-permission="permission-i18n"]')?.textContent.includes('Allow once'));
    const permissionText = await page.locator('[data-permission="permission-i18n"]').textContent();
    assert.match(permissionText, /Allow once.*Deny/i);
    assert.match(permissionText, /用户授权原因.*用户命令/);
    await page.route('**/api/mobile/sessions/sess-m-normal/permissions/permission-i18n', route => route.fulfill({ status: 403, json: { error: '权限原始错误' } }));
    await clickIn(page, '[data-permission="permission-i18n"] [data-action="permission-allow"]');
    await page.waitForFunction(() => document.querySelector('.sessions-banner-text')?.textContent.includes('权限原始错误'));
    assert.equal(await page.locator('.sessions-banner-text').textContent(), 'Response failed: 权限原始错误');
    assert.equal(await page.locator('.sessions-info-toggle').textContent(), 'Session details');
    assert.match(await page.locator('.sessions-detail-hero .sessions-artifacts-btn').textContent(), /Artifacts/);
    assert.equal(await page.locator('.sessions-plugin-entry').getAttribute('aria-label'), 'Session plugins');
    assert.equal(await page.locator('.sessions-detail-hero .sessions-back').getAttribute('aria-label'), 'Back to sessions');
    assert.equal(await page.locator('.sessions-composer-input').getAttribute('aria-label'), 'Enter an answer or message');
    assert.equal(await page.locator('.sessions-composer-input').inputValue(), '用户草稿');
    assert.equal(await page.locator('.sessions-send').getAttribute('aria-label'), 'Send');
    assert.equal(await page.locator('.sessions-attach-btn').getAttribute('aria-label'), 'Add attachment');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
    assert.equal(await page.locator('.sessions-banner-text').textContent(), '答复失败：权限原始错误');
    await page.unroute('**/api/mobile/sessions/sess-m-normal/permissions/permission-i18n');
    await page.locator('.sessions-composer-input').fill('');
    await clickIn(page, '.sessions-plugin-entry');
    await waitForIn(page, '.sessions-plugin-dialog', '插件弹窗打开');
    await waitForIn(page, '.sessions-plugin-dialog [data-plugin-tabs]', '双页签栏渲染');
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-tab="installed"]')?.getAttribute('aria-selected')),
      'true', '默认停在已安装页签',
    );

    // 切到插件市场
    await clickEnabled(page, '.sessions-plugin-dialog [data-tab="marketplace"]');
    await waitForIn(page, '.sessions-plugin-dialog [data-plugin-card="notebooklm"]', '市场页签渲染 NotebookLM 卡');
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-tab="marketplace"]')?.getAttribute('aria-selected')),
      'true', '市场页签选中',
    );

    // NotebookLM：点击安装只出电脑端登录引导，绝不发安装请求
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-install="notebooklm"]');
    await waitForIn(page, '.sessions-plugin-dialog [data-desktop-login-hint]', 'NotebookLM 电脑登录引导可见');
    assert.match(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-desktop-login-hint]')?.textContent || ''),
      /首次登录需在电脑端完成/, '引导文案口径正确',
    );
    assert.equal(pluginRequests.filter(item => item.path.includes('notebooklm')).length, 0, 'NotebookLM 不发任何安装请求');

    // billion-context 未安装态：同意勾选前安装按钮禁用；勾选后发 POST install {consentAccepted:true}
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-plugin-install="billion-context"]')?.disabled),
      true, '未勾选隐私同意时安装按钮禁用',
    );
    await assertDisclosures(page, '.sessions-plugin-dialog [data-plugin-card="billion-context"]', '[data-plugin-disclosure]', '手机端');
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-consent]');
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-plugin-install="billion-context"]')?.disabled),
      false, '勾选同意后安装按钮可用',
    );
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-install="billion-context"]');
    await waitNode(() => pluginRequests.some(item => item.method === 'POST' && item.path.endsWith('/billion-context/install')), 'billion-context 安装请求发出');
    assert.deepEqual(pluginRequests.find(item => item.path.endsWith('/install')).body, { consentAccepted: true }, '安装请求带隐私同意标记');
    await waitForIn(page, '.sessions-plugin-dialog [data-plugin-card="billion-context"][data-installed="true"]', '安装后回读为已安装态');
    assert.match(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-plugin-card="billion-context"] [data-billion-running]')?.textContent || ''),
      /运行中/, '仅返回 proxyHealth.status=healthy 时手机端显示运行中',
    );

    // 关闭弹窗后重开：不切到插件市场，默认「已安装」页签即可见并操作已安装 billion 卡
    await clickIn(page, '.sessions-plugin-dialog-close');
    await page.waitForFunction(() => !document.querySelector('.sessions-plugin-dialog')?.open, null, { timeout: 10_000 });
    await clickIn(page, '.sessions-plugin-entry');
    await waitForIn(page, '.sessions-plugin-dialog[open]', '重开插件弹窗');
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-tab="installed"]')?.getAttribute('aria-selected')),
      'true', '重开弹窗默认停在已安装页签',
    );
    await waitForIn(page, '.sessions-plugin-dialog [data-plugin-card="billion-context"][data-installed="true"]', '重开弹窗默认已安装页签直接渲染已安装 billion 卡');
    assert.match(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-plugin-card="billion-context"] [data-billion-running]')?.textContent || ''),
      /运行中/, '重开弹窗已安装页签 billion 卡显示运行中',
    );

    // 原生网络通道使用 PUT，保留未提交的其他开关。
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-setting="enabled"]');
    await waitNode(() => pluginRequests.some(item => item.method === 'PUT' && item.path.endsWith('/settings') && item.body.enabled === false), '三级开关 PUT 发出');
    // 重启代理 → POST restart
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-restart="billion-context"]');
    await waitNode(() => pluginRequests.some(item => item.method === 'POST' && item.path.endsWith('/billion-context/restart')), '重启请求发出');
    // 卸载两步内联确认：卸载 → 确认卸载 → DELETE
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-uninstall="billion-context"]');
    await page.waitForFunction(() => document.querySelector('.sessions-plugin-dialog [data-plugin-uninstall="billion-context"]')?.textContent?.includes('确认卸载'), null, { timeout: 10_000 });
    await clickEnabled(page, '.sessions-plugin-dialog [data-plugin-uninstall="billion-context"]', '确认卸载');
    await waitNode(() => pluginRequests.some(item => item.method === 'DELETE' && item.path.endsWith('/billion-context')), '卸载 DELETE 发出');
    await clickEnabled(page, '.sessions-plugin-dialog [data-tab="marketplace"]');
    await waitForIn(page, '.sessions-plugin-dialog [data-plugin-card="billion-context"][data-installed="false"]', '卸载后市场回读为未安装态');

    // 切回已安装页签
    await clickEnabled(page, '.sessions-plugin-dialog [data-tab="installed"]');
    assert.equal(
      await page.evaluate(() => document.querySelector('.sessions-plugin-dialog [data-tab="installed"]')?.getAttribute('aria-selected')),
      'true', '可切回已安装页签',
    );
    await clickIn(page, '.sessions-plugin-dialog-close');
    await page.waitForFunction(() => !document.querySelector('.sessions-plugin-dialog')?.open, null, { timeout: 10_000 });

    // ---- 上下文圆环：工具行不折行 + 四态 + 弹层不遮草稿 ----
    const openSession = async id => {
      await clickIn(page, `[data-tab="sessions"]`).catch(() => {});
      await clickIn(page, `.sessions-item[data-session-id="${id}"]`);
    };
    await openSession('sess-m-normal');
    await page.waitForFunction(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return ring && !ring.hidden && ring.getAttribute('data-level') === 'green';
    }, null, { timeout: 10_000 });
    const toolsLayout = await page.evaluate(() => {
      const tools = document.querySelector('.sessions-composer-tools');
      const kids = [...tools.children].filter(el => !el.hidden && getComputedStyle(el).display !== 'none');
      const centers = kids.map(el => {
        const r = el.getBoundingClientRect();
        return Math.round(r.top + r.height / 2);
      });
      const tr = tools.getBoundingClientRect();
      const ring = tools.querySelector('.sessions-context-ring-btn');
      const send = tools.querySelector('.sessions-send');
      const ringRect = ring?.getBoundingClientRect();
      const sendRect = send?.getBoundingClientRect();
      const ringIndex = kids.indexOf(ring);
      const sendIndex = kids.indexOf(send);
      return {
        count: kids.length,
        sameRow: centers.every(c => Math.abs(c - centers[0]) <= 3),
        fitsWidth: tools.scrollWidth <= tools.clientWidth + 1 && tr.right <= window.innerWidth + 1,
        height: Math.round(tr.height),
        ringBeforeSend: ringIndex >= 0 && sendIndex === ringIndex + 1,
        ringGap: ringRect && sendRect ? Math.round(sendRect.left - ringRect.right) : -1,
        ringInViewport: Boolean(ringRect && ringRect.left >= 0 && ringRect.right <= window.innerWidth + 1 && ringRect.width > 0),
        sendInViewport: Boolean(sendRect && sendRect.left >= 0 && sendRect.right <= window.innerWidth + 1),
      };
    });
    assert.equal(toolsLayout.count >= 3, true, '工具行含圆环/附件/发送等常驻按钮');
    assert.equal(toolsLayout.sameRow, true, `390x844 工具行不折行（中心线一致），实际高度 ${toolsLayout.height}`);
    assert.equal(toolsLayout.fitsWidth, true, '390x844 工具行不横向溢出');
    assert.ok(toolsLayout.height <= 56, `工具行高度恒定单行，实际 ${toolsLayout.height}px`);
    assert.equal(toolsLayout.ringBeforeSend, true, '手机端上下文圆环 DOM 顺序紧邻发送键左侧');
    assert.equal(toolsLayout.ringInViewport && toolsLayout.sendInViewport, true, '手机端圆环与发送键均在 390 视口内');
    assert.ok(toolsLayout.ringGap >= 0 && toolsLayout.ringGap <= 16, `手机端圆环紧邻发送键左侧（间距 <=16px），实际 ${toolsLayout.ringGap}px`);

    // 弹层悬在 composer 上方、不遮输入草稿；草稿在开合之间保留
    const popoverGeometry = await page.evaluate(() => {
      const input = document.querySelector('.sessions-composer-input');
      input.value = '草稿不应被弹层遮挡';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('.sessions-context-ring-btn').click();
      const popover = document.querySelector('.sessions-context-popover');
      const popoverRect = popover.getBoundingClientRect();
      const inputRect = input.getBoundingClientRect();
      return {
        visible: !popover.hidden,
        aboveInput: popoverRect.bottom <= inputRect.top + 1,
        draftKept: input.value === '草稿不应被弹层遮挡',
        usageText: popover.querySelector('[data-context-usage]')?.textContent || '',
      };
    });
    assert.equal(popoverGeometry.visible, true, '点圆环展开上方弹层');
    assert.equal(popoverGeometry.aboveInput, true, '弹层悬在输入框上方，不遮草稿');
    assert.equal(popoverGeometry.draftKept, true, '开合弹层不清空草稿');
    assert.match(popoverGeometry.usageText, /已用.*tokens/, '弹层展示用量文案');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    const englishContext = await page.locator('.sessions-context-popover').textContent();
    assert.match(englishContext, /Used .*tokens/i);
    assert.match(englishContext, /Compression mode.*Manual compression/i);
    assert.equal(await page.locator('.sessions-composer-input').inputValue(), '草稿不应被弹层遮挡');
    // plugin-fold 路径：弹层内手动压缩 → POST /api/mobile/sessions/:id/compact
    await clickIn(page, '.sessions-context-popover [data-context-compact]');
    await waitNode(() => compactCalls.includes('sess-m-normal'), 'plugin-fold 会话发出 compact 请求');
    await page.waitForFunction(() => document.querySelector('.sessions-context-popover [data-context-status]')?.textContent.includes('Compression submitted'));
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

    // native 路径：设计会话 orange 圆环 + compact
    await page.route('**/api/mobile/api/sessions', async route => {
      if (route.request().method() !== 'GET') return route.continue();
      await route.fulfill({ json: { sessions: records } });
    });
    await openSession('sess-m-design');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    await page.waitForFunction(() => document.querySelector('[data-dispatch-plan-id]')?.textContent.includes('Target plan'));
    assert.equal(await page.locator('[data-dispatch-plan-id]').textContent(), 'Target plan: 用户计划 · Chain created 用户运行');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
    assert.equal(await page.locator('[data-dispatch-plan-id]').textContent(), '目标计划：用户计划 · 已建链 用户运行');
    await page.waitForFunction(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return ring && !ring.hidden && ring.getAttribute('data-level') === 'orange';
    }, null, { timeout: 10_000 });
    await clickIn(page, '.sessions-context-ring-btn');
    await waitForIn(page, '.sessions-context-popover:not([hidden])', '设计会话弹层展开');
    await clickIn(page, '.sessions-context-popover [data-context-compact]');
    await waitNode(() => compactCalls.includes('sess-m-design'), 'native 会话发出 compact 请求');

    // unsupported（red）与 busy：compact 按钮禁用并给出原因
    await openSession('sess-m-red');
    await page.waitForFunction(() => document.querySelector('.sessions-context-ring-btn')?.getAttribute('data-level') === 'red', null, { timeout: 10_000 });
    await clickIn(page, '.sessions-context-ring-btn');
    const unsupportedState = await page.evaluate(() => {
      const button = document.querySelector('.sessions-context-popover [data-context-compact]');
      return { disabled: button?.disabled === true, hint: document.querySelector('.sessions-context-popover [data-context-hint]')?.textContent || '' };
    });
    assert.equal(unsupportedState.disabled, true, 'unsupported 模式 compact 禁用');
    assert.match(unsupportedState.hint, /不支持|无法|暂不/, 'unsupported 给出禁用原因');

    await openSession('sess-m-busy');
    await page.waitForFunction(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return ring && !ring.hidden && ring.getAttribute('data-level') === 'green';
    }, null, { timeout: 10_000 });
    await clickIn(page, '.sessions-context-ring-btn');
    const busyState = await page.evaluate(() => {
      const button = document.querySelector('.sessions-context-popover [data-context-compact]');
      return { disabled: button?.disabled === true, hint: document.querySelector('.sessions-context-popover [data-context-hint]')?.textContent || '' };
    });
    assert.equal(busyState.disabled, true, 'busy 会话 compact 禁用');
    assert.match(busyState.hint, /忙碌|空闲/, 'busy 给出禁用原因');
    await clickIn(page, '.sessions-queue-toggle');
    await page.locator('.sessions-queue-input').fill('正在编辑的用户内容');
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
    assert.equal(await page.locator('.sessions-run-pill').textContent(), 'Running');
    assert.equal(await page.locator('.sessions-run-activity').textContent(), 'Working…');
    assert.equal(await page.locator('.sessions-queue-input').inputValue(), '正在编辑的用户内容');
    assert.equal(await page.locator('.sessions-queue-clear').textContent(), 'Clear queue');
    assert.match(await page.locator('.sessions-queue-input').getAttribute('aria-label'), /Edit queued message/);
    await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));

    // unknown：无用量上报 → 灰态圆环，绝不编造数字
    await openSession('sess-m-unknown');
    await page.waitForFunction(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return ring && !ring.hidden && ring.getAttribute('data-level') === 'unknown';
    }, null, { timeout: 10_000 });
    await clickIn(page, '.sessions-context-ring-btn');
    await waitForIn(page, '.sessions-context-popover:not([hidden])', '无上报态弹层展开');
    const unknownText = await page.evaluate(() => document.querySelector('.sessions-context-popover [data-context-usage]')?.textContent || '');
    assert.match(unknownText, /暂无上下文用量上报|暂未上报/, 'unknown 态如实标注无上报');

    // 调度会话：严格不渲染圆环
    await openSession('sess-m-sched');
    await page.waitForFunction(() => Boolean(document.querySelector('.sessions-composer-input')), null, { timeout: 10_000 });
    const schedulingRing = await page.evaluate(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return !ring || ring.hidden || getComputedStyle(ring).display === 'none';
    });
    assert.equal(schedulingRing, true, '调度会话（kind=scheduling）不渲染上下文圆环');

    // 输入框发送零回归：普通会话发一条消息，转录可见
    await openSession('sess-m-normal');
    await page.waitForFunction(() => {
      const ring = document.querySelector('.sessions-context-ring-btn');
      return ring && !ring.hidden && ring.getAttribute('data-level') === 'green';
    }, null, { timeout: 10_000 });
    const compactBefore = compactCalls.length;
    await page.evaluate(() => {
      const input = document.querySelector('.sessions-composer-input');
      input.value = '压缩零回归消息';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickIn(page, '.sessions-send');
    await page.waitForFunction(() => [...document.querySelectorAll('.sessions-message')].some(el => el.textContent.includes('压缩零回归消息')), null, { timeout: 10_000 });
    assert.equal(compactCalls.length, compactBefore, '发送消息不触发 compact');

    assert.deepEqual(pageErrors, [], `手机端运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
    await context.close();
  } finally {
    if (browser) await browser.close().catch(() => {});
    await close(server).catch(() => {});
    await close(hub.server).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  }
}

// ============================================================================
// ③ 鸿蒙壳 390x844：复用 Pura X Max 夹具（withHarmonyPuraEnv），插件面板 + 圆环
// ============================================================================
async function runHarmonyMarketplacePart() {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(async ({ page, url, designSession, schedulingSession, sessionsFake, assertNoOverflow, pageErrors }) => {
    // 在首次快照前准备夹具，避免相同 updatedAt 的轮询继续复用旧视图。
    designSession.contextUsage = usageOf('green', 0.35, 'plugin-fold');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${url}/?shell=harmony`);
    await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

    // 压缩通道打桩到夹具：记录会话 id，验证弹层压缩真正发请求
    const harmonyCompact = [];
    let harmonyCompactError = '压缩通道暂不可用';
    sessionsFake.compactSession = async id => {
      harmonyCompact.push(id);
      if (harmonyCompactError) throw Object.assign(new Error(harmonyCompactError), { status: 409 });
      return { ok: true, mode: 'plugin-fold', sessionId: id };
    };
    // 插件市场桩：控制台 API 同源，浏览器侧驱动 billion-context 安装态
    const harmonyMarket = { installed: false, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: false };
    const harmonyRequests = [];
    const fulfill = (route, value) => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
    const entries = () => ([
      { id: 'notebooklm', name: 'NotebookLM', description: 'notebooks 问答', desktopLoginRequired: true, installed: false },
      { id: 'billion-context', name: 'billion-context 上下文压缩', kind: 'runtime-proxy', installed: harmonyMarket.installed, enabled: harmonyMarket.enabled, applyToUserSessions: harmonyMarket.applyToUserSessions, applyToBackgroundTasks: harmonyMarket.applyToBackgroundTasks, proxyHealth: { status: 'healthy' }, supportedHosts: ['codex'] },
    ]);
    await page.route('**/api/session-plugins/billion-context/install', async route => {
      const body = route.request().postDataJSON() || {};
      harmonyRequests.push({ method: 'POST', action: 'install', body });
      harmonyMarket.installed = true;
      return fulfill(route, { ok: true });
    });
    await page.route('**/api/session-plugins/billion-context/settings', async route => {
      const body = route.request().postDataJSON() || {};
      harmonyRequests.push({ method: route.request().method(), action: 'settings', body });
      Object.assign(harmonyMarket, body);
      return fulfill(route, { ok: true });
    });
    await page.route('**/api/session-plugins/billion-context/restart', async route => {
      harmonyRequests.push({ method: 'POST', action: 'restart' });
      return fulfill(route, { ok: true });
    });
    await page.route('**/api/session-plugins/billion-context', async route => {
      const request = route.request();
      assert.equal(request.method(), 'DELETE');
      assert.match(request.headers()['content-type'] || '', /^application\/json/);
      assert.deepEqual(request.postDataJSON(), {});
      harmonyRequests.push({ method: request.method(), action: 'uninstall' });
      harmonyMarket.installed = false;
      return fulfill(route, { ok: true });
    });
    await page.route('**/api/session-plugins/marketplace', route => fulfill(route, { plugins: entries() }));

    // ---- 插件面板：外屏 L1 🔌 进入，双页签切到市场后页签栏仍可见并可切回 ----
    await clickIn(page, '.navigation [data-view="sessions"]');
    await page.waitForFunction(() => !document.getElementById('view-sessions')?.hidden);
    await clickIn(page, '#session-plugins-entry');
    await waitForIn(page, '#session-plugin-pane:not([hidden])', '鸿蒙插件面板打开');
    await waitForIn(page, '[data-harmony-plugin-tabs]', '鸿蒙双页签栏挂载');
    await page.waitForFunction(() => document.querySelector('[data-harmony-plugin-tabs]')?.getBoundingClientRect().height > 0, null, { timeout: 10_000 });
    // 鸿蒙插件面板只显示 1 套可见页签栏：Web 层 [role=tablist] 页签栏在鸿蒙壳下被隐藏，不出现两排页签栏
    const harmonySingleTabBar = await page.evaluate(() => {
      const visibleBars = [...document.querySelectorAll('#session-plugin-pane [data-harmony-plugin-tabs], #session-plugin-pane .session-plugin-tabs')]
        .filter(node => !node.hidden && node.getBoundingClientRect().height > 0);
      return visibleBars.length;
    });
    assert.equal(harmonySingleTabBar, 1, `鸿蒙插件面板只显示 1 套可见页签栏，实际 ${harmonySingleTabBar} 套（Web 重复页签栏须隐藏）`);
    // 无需等待 1-2s 轮询：同步点击页签并立即校验 aria-pressed 与市场区 hidden 翻转
    const syncSwitchToMarket = await page.evaluate(() => {
      const marketBtn = document.querySelector('button[data-harmony-plugin-tab="marketplace"]');
      const installedBtn = document.querySelector('button[data-harmony-plugin-tab="installed"]');
      const marketPane = document.querySelector('#session-plugin-pane [data-harmony-plugin-market]');
      marketBtn.click();
      return {
        marketPressed: marketBtn.getAttribute('aria-pressed'),
        installedPressed: installedBtn.getAttribute('aria-pressed'),
        marketHidden: marketPane?.hidden,
      };
    });
    assert.equal(syncSwitchToMarket.marketPressed, 'true', '点击插件市场后 aria-pressed 即时为 true（不依赖轮询）');
    assert.equal(syncSwitchToMarket.installedPressed, 'false', '点击插件市场后已安装按钮 aria-pressed 即时为 false');
    assert.equal(syncSwitchToMarket.marketHidden, false, '点击插件市场后市场区 hidden 即时为 false');
    await waitForIn(page, '[data-harmony-plugin-card="notebooklm"]', '市场渲染 NotebookLM 卡');
    const tabBarVisibleInMarket = await page.evaluate(() => {
      const bar = document.querySelector('[data-harmony-plugin-tabs]');
      return Boolean(bar && !bar.hidden && bar.getBoundingClientRect().height > 0);
    });
    assert.equal(tabBarVisibleInMarket, true, '切到市场后页签栏仍可见');
    const syncSwitchToInstalled = await page.evaluate(() => {
      const marketBtn = document.querySelector('button[data-harmony-plugin-tab="marketplace"]');
      const installedBtn = document.querySelector('button[data-harmony-plugin-tab="installed"]');
      const marketPane = document.querySelector('#session-plugin-pane [data-harmony-plugin-market]');
      installedBtn.click();
      return {
        marketPressed: marketBtn.getAttribute('aria-pressed'),
        installedPressed: installedBtn.getAttribute('aria-pressed'),
        marketHidden: marketPane?.hidden,
      };
    });
    assert.equal(syncSwitchToInstalled.installedPressed, 'true', '切回已安装后 aria-pressed 即时为 true（不依赖轮询）');
    assert.equal(syncSwitchToInstalled.marketPressed, 'false', '切回已安装后市场按钮 aria-pressed 即时为 false');
    assert.equal(syncSwitchToInstalled.marketHidden, true, '切回已安装后市场区 hidden 即时为 true');
    await assertNoOverflow('鸿蒙插件面板 390x844');

    // ---- 市场内容：NotebookLM 提示 + billion-context 同意/安装/开关/重启/卸载 ----
    await clickEnabled(page, 'button[data-harmony-plugin-tab="marketplace"]');
    await waitForIn(page, '[data-harmony-plugin-card="notebooklm"]', '回到市场页签');
    await clickEnabled(page, '[data-harmony-market-action="notebooklm-hint"]');
    await waitForIn(page, '[data-harmony-notebooklm-hint]', 'NotebookLM 电脑登录提示可见');

    await assertDisclosures(page, '[data-harmony-plugin-card="billion-context"]', '[data-harmony-billion-disclosure]', '鸿蒙端');
    await clickEnabled(page, 'input[data-harmony-market-setting="consent"]');
    await clickEnabled(page, '[data-harmony-market-action="billion-install"]');
    await waitNode(() => harmonyRequests.some(item => item.action === 'install'), '鸿蒙 billion-context 安装请求发出');
    assert.deepEqual(harmonyRequests.find(item => item.action === 'install').body, { consentAccepted: true }, '鸿蒙安装请求带隐私同意标记');
    await waitForIn(page, 'input[data-harmony-market-setting="enabled"]', '安装后出现三级开关');
    assert.match(
      await page.evaluate(() => document.querySelector('[data-harmony-plugin-card="billion-context"] .harmony-plugin-stat-line')?.textContent || ''),
      /运行中/, '仅返回 proxyHealth.status=healthy 时鸿蒙已安装 billion 卡显示运行中',
    );

    await clickEnabled(page, 'input[data-harmony-market-setting="enabled"]');
    await waitNode(() => harmonyRequests.some(item => item.method === 'PUT' && item.action === 'settings' && item.body.enabled === false), '鸿蒙三级开关 PUT 发出');
    await clickEnabled(page, '[data-harmony-market-action="billion-restart"]');
    await waitNode(() => harmonyRequests.some(item => item.action === 'restart'), '鸿蒙重启请求发出');
    await clickEnabled(page, '[data-harmony-market-action="billion-uninstall"]');
    await waitNode(() => harmonyRequests.some(item => item.action === 'uninstall'), '鸿蒙卸载 DELETE 发出');
    await waitForIn(page, 'input[data-harmony-market-setting="consent"]', '卸载后回到未安装同意态');

    // ---- 普通（设计）会话：圆环 + 弹层手动压缩 ----
    await clickIn(page, '#session-workspace [data-action="harmony-back-sessions"]');
    await page.waitForFunction(() => document.getElementById('session-plugin-pane')?.hidden === true, null, { timeout: 10_000 });
    await clickIn(page, '#session-items .session-item[data-session="sess-pura-design"] .session-select');
    await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
    await page.waitForFunction(() => {
      const ring = document.querySelector('[data-harmony-context-ring]') || document.querySelector('[data-context-ring]');
      return Boolean(ring && !ring.hidden && ring.getBoundingClientRect().height > 0);
    }, null, { timeout: 10_000 });
    const harmonyRingGeom = await page.evaluate(() => {
      const ring = document.querySelector('[data-harmony-context-ring]') || document.querySelector('[data-context-ring]');
      const rect = ring.getBoundingClientRect();
      return {
        left: Math.round(rect.left),
        right: Math.round(rect.right),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
        viewportWidth: window.innerWidth,
      };
    });
    assert.ok(
      harmonyRingGeom.left >= 0 && harmonyRingGeom.right <= harmonyRingGeom.viewportWidth && harmonyRingGeom.width > 0,
      `鸿蒙 390 视口下上下文圆环须完整落于视口内，实际 left=${harmonyRingGeom.left}, right=${harmonyRingGeom.right}, vw=${harmonyRingGeom.viewportWidth}`,
    );
    // 仅存在 1 个可见上下文圆环，且无残留 .context-ring-wrap（Web 层 [data-context-ring] 已被撤下）
    const harmonyRingUniqueness = await page.evaluate(() => {
      const rings = [...document.querySelectorAll('.session-card [data-harmony-context-ring], .session-card [data-context-ring]')]
        .filter(node => !node.hidden && node.getBoundingClientRect().height > 0);
      return {
        visibleCount: rings.length,
        wrapLeft: document.querySelectorAll('.session-card .context-ring-wrap').length,
      };
    });
    assert.equal(harmonyRingUniqueness.visibleCount, 1, `鸿蒙工具行只保留 1 个可见上下文圆环，实际 ${harmonyRingUniqueness.visibleCount} 个`);
    assert.equal(harmonyRingUniqueness.wrapLeft, 0, `鸿蒙工具行不得残留 .context-ring-wrap 空壳，实际 ${harmonyRingUniqueness.wrapLeft} 个`);
    // spacer 保持 flex-grow:1 推动右侧按钮靠右 + 圆环紧邻发送键左侧（同一行、间隔小、都在 0..390 视口内）
    const harmonySpacerAdjacency = await page.evaluate(() => {
      const tools = document.querySelector('.session-card form.session-message .session-composer-tools');
      const spacer = tools?.querySelector('.session-composer-spacer');
      const ring = tools?.querySelector('[data-harmony-context-ring]');
      const send = tools?.querySelector('button[type="submit"]');
      const sRect = spacer?.getBoundingClientRect();
      const rRect = ring?.getBoundingClientRect();
      const dRect = send?.getBoundingClientRect();
      const tRect = tools?.getBoundingClientRect();
      const spacerStyle = spacer ? getComputedStyle(spacer) : null;
      return {
        spacerWidth: sRect ? Math.round(sRect.width) : -1,
        spacerFlexGrow: spacerStyle ? spacerStyle.flexGrow : '',
        toolsRight: tRect ? Math.round(tRect.right) : -1,
        ringLeft: rRect ? Math.round(rRect.left) : -1,
        ringRight: rRect ? Math.round(rRect.right) : -1,
        sendLeft: dRect ? Math.round(dRect.left) : -1,
        sendRight: dRect ? Math.round(dRect.right) : -1,
        sameRow: Boolean(rRect && dRect && Math.abs(((rRect.top + rRect.bottom) / 2) - ((dRect.top + dRect.bottom) / 2)) <= 4),
        gap: (rRect && dRect) ? Math.round(dRect.left - rRect.right) : -999,
        vw: window.innerWidth,
        inViewport: Boolean(rRect && dRect && rRect.left >= 0 && dRect.right <= window.innerWidth),
      };
    });
    assert.ok(
      harmonySpacerAdjacency.spacerFlexGrow === '1' && harmonySpacerAdjacency.spacerWidth > 0 && harmonySpacerAdjacency.sendRight >= harmonySpacerAdjacency.toolsRight - 4,
      `鸿蒙 390 视口下 .session-composer-spacer 须保持 flex-grow=1 且发送键靠右对齐，实际 flexGrow=${harmonySpacerAdjacency.spacerFlexGrow}, spacer=${harmonySpacerAdjacency.spacerWidth}, sendRight=${harmonySpacerAdjacency.sendRight}/${harmonySpacerAdjacency.toolsRight}`,
    );
    assert.ok(
      harmonySpacerAdjacency.sameRow && harmonySpacerAdjacency.gap >= 0 && harmonySpacerAdjacency.gap <= 24 && harmonySpacerAdjacency.inViewport,
      `鸿蒙上下文圆环须紧邻发送键左侧（同一行、ring.right<=send.left、间隔<=24、都在 390 视口内），实际 gap=${harmonySpacerAdjacency.gap}, sameRow=${harmonySpacerAdjacency.sameRow}, inViewport=${harmonySpacerAdjacency.inViewport}, ring=${harmonySpacerAdjacency.ringLeft}..${harmonySpacerAdjacency.ringRight}, send=${harmonySpacerAdjacency.sendLeft}..${harmonySpacerAdjacency.sendRight}`,
    );
    await page.evaluate(() => {
      (document.querySelector('[data-harmony-context-ring]') || document.querySelector('[data-context-ring]')).click();
    });
    await page.waitForFunction(() => {
      const popover = document.querySelector('#harmony-context-popover') || document.querySelector('.sessions-context-popover');
      return Boolean(popover && !popover.hidden);
    }, null, { timeout: 10_000 });
    const harmonyPopoverGeom = await page.evaluate(() => {
      const popover = document.querySelector('#harmony-context-popover');
      const form = document.querySelector('#session-workspace-body .session-card form.session-message');
      const textarea = form?.querySelector('textarea') || document.querySelector('#session-workspace-body .session-card textarea');
      const pRect = popover.getBoundingClientRect();
      const fRect = form.getBoundingClientRect();
      const tRect = textarea.getBoundingClientRect();
      return {
        pLeft: Math.round(pRect.left),
        pRight: Math.round(pRect.right),
        pTop: Math.round(pRect.top),
        pBottom: Math.round(pRect.bottom),
        fTop: Math.round(fRect.top),
        tTop: Math.round(tRect.top),
        vw: window.innerWidth,
      };
    });
    assert.ok(
      harmonyPopoverGeom.pLeft >= 0 && harmonyPopoverGeom.pRight <= harmonyPopoverGeom.vw,
      `鸿蒙上下文弹层横向须在 390 视口内，实际 left=${harmonyPopoverGeom.pLeft}, right=${harmonyPopoverGeom.pRight}`,
    );
    assert.ok(
      harmonyPopoverGeom.pBottom <= harmonyPopoverGeom.tTop + 2 && harmonyPopoverGeom.tTop - harmonyPopoverGeom.pBottom <= 48,
      `鸿蒙上下文弹层须紧贴输入框正上方（而非卡片顶部），实际 popover.bottom=${harmonyPopoverGeom.pBottom}, form.top=${harmonyPopoverGeom.fTop}, textarea.top=${harmonyPopoverGeom.tTop}`,
    );
    await page.evaluate(() => {
      const button = document.querySelector('[data-harmony-context-compact]') || document.querySelector('[data-context-compact]');
      if (!button || button.disabled) throw new Error('鸿蒙弹层压缩按钮不可用');
      button.click();
    });
    await waitNode(() => harmonyCompact.includes('sess-pura-design'), '鸿蒙普通会话发出 compact 请求');
    // 压缩失败：原因须留在弹层里，不被收尾重绘清掉；重试成功后消失
    const harmonyFailNote = () => document.querySelector('#harmony-context-popover .harmony-context-note')?.textContent || '';
    await page.waitForFunction(() => document.querySelector('[data-harmony-context-compact]')?.disabled === false, null, { timeout: 10_000 });
    assert.match(await page.evaluate(harmonyFailNote), /压缩失败/, '鸿蒙压缩失败须在弹层显示原因');
    harmonyCompactError = '';
    await page.evaluate(() => document.querySelector('[data-harmony-context-compact]').click());
    await waitNode(() => harmonyCompact.length === 2, '鸿蒙压缩失败后可重试');
    await page.waitForFunction(() => document.querySelector('[data-harmony-context-compact]')?.disabled === false, null, { timeout: 10_000 });
    assert.doesNotMatch(await page.evaluate(harmonyFailNote), /压缩失败/, '重试成功后清除失败提示');
    await assertNoOverflow('鸿蒙会话详情 390x844');

    // ---- 调度会话：严格不渲染圆环 ----
    await clickIn(page, '#session-workspace [data-action="harmony-back-sessions"]');
    await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'list');
    await clickIn(page, '#session-items .session-item[data-session="sess-pura-sched"] .session-select');
    await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
    await page.waitForFunction(() => Boolean(document.querySelector('.chat-log')), null, { timeout: 10_000 });
    const schedulingRing = await page.evaluate(() => {
      const ring = document.querySelector('[data-harmony-context-ring]') || document.querySelector('[data-context-ring]');
      if (!ring) return true;
      const popover = document.querySelector('#harmony-context-popover');
      return (ring.hidden || ring.getBoundingClientRect().height === 0) && (!popover || popover.hidden);
    });
    assert.equal(schedulingRing, true, `鸿蒙调度会话（${schedulingSession.id}）不渲染上下文圆环`);

    assert.deepEqual(pageErrors, [], `鸿蒙壳运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
  });
}

export async function runHarmonyMarketplaceReworkPart() {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  const failures = [];
  await withHarmonyPuraEnv(async ({ page, url }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scenario of ['late-list', 'notebook-installed', 'native-settings', 'json-uninstall']) {
      let releaseList;
      let sentRequest;
      const listReady = new Promise(resolve => { releaseList = resolve; });
      await page.route('**/api/session-plugins', async route => {
        if (scenario === 'late-list') await listReady;
        await route.fulfill({ json: { plugins: [{ id: 'rework-render', name: 'REWORK_RENDER_DONE', enabled: true, transport: 'stdio' }] } });
      });
      await page.route('**/api/session-plugins/marketplace', route => route.fulfill({ json: { plugins: [
        { id: 'notebooklm', name: 'NotebookLM', installed: true, desktopLoginRequired: true },
        { id: 'billion-context', installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true },
      ] } }));
      await page.route('**/api/session-plugins/billion-context/**', async route => {
        sentRequest = { method: route.request().method(), headers: route.request().headers(), body: route.request().postData() };
        await route.fulfill({ json: { ok: true } });
      });
      await page.route('**/api/session-plugins/billion-context', async route => {
        const request = route.request();
        sentRequest = { method: request.method(), headers: request.headers(), body: request.postData() };
        const valid = /^application\/json/.test(request.headers()['content-type'] || '') && request.postData() === '{}';
        await route.fulfill({ status: valid ? 200 : 415, json: valid ? { ok: true } : { error: 'JSON required' } });
      });
      try {
        await page.goto(`${url}/?shell=harmony`);
        await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
        await clickIn(page, '.navigation [data-view="sessions"]');
        await clickIn(page, '#session-plugins-entry');
        await clickEnabled(page, '[data-harmony-plugin-tab="marketplace"]');
        await waitForIn(page, '[data-harmony-plugin-card="notebooklm"]', scenario);
        if (scenario === 'late-list') {
          await page.evaluate(() => {
            window.__reworkTabs = null;
            const observer = new MutationObserver(() => {
              const pane = document.getElementById('session-plugin-pane');
              if (!pane?.textContent.includes('REWORK_RENDER_DONE')) return;
              window.__reworkTabs = Boolean(pane.querySelector('[data-harmony-plugin-tabs]') && pane.querySelector('[data-harmony-plugin-market]:not([hidden])'));
              observer.disconnect();
            });
            observer.observe(document.getElementById('session-plugin-pane'), { childList: true, subtree: true });
          });
          releaseList();
          await page.waitForFunction(() => window.__reworkTabs !== null);
          assert.equal(await page.evaluate(() => window.__reworkTabs), true, 'late list render preserves Harmony tabs and selected marketplace');
        } else if (scenario === 'notebook-installed') {
          const label = await page.evaluate(() => document.querySelector('[data-harmony-plugin-card="notebooklm"]')?.textContent || '');
          assert.match(label, /已安装/);
          assert.equal(await page.evaluate(() => Boolean(document.querySelector('[data-harmony-plugin-card="notebooklm"] [data-harmony-market-action="notebooklm-hint"]'))), false);
        } else {
          await clickEnabled(page, scenario === 'native-settings' ? '[data-harmony-market-setting="enabled"]' : '[data-harmony-market-action="billion-uninstall"]');
          await waitNode(() => sentRequest, scenario);
          const request = sentRequest;
          assert.equal(request.method, scenario === 'native-settings' ? 'PUT' : 'DELETE');
          assert.match(request.headers['content-type'] || '', /^application\/json/);
          assert.deepEqual(JSON.parse(request.body), scenario === 'native-settings' ? { enabled: false } : {});
        }
      } catch (error) {
        failures.push(new Error(`${scenario}: ${error.message}`));
      } finally {
        releaseList();
        await page.unrouteAll({ behavior: 'wait' });
      }
    }
  });
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
}

async function runHarmonyMarketplaceSyncPart() {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  const failures = [];
  const scenarios = [
    'installed-toggle', 'settings-switches', 'market-install', 'market-settings',
    'market-restart', 'market-uninstall', 'installed-restart', 'installed-uninstall', 'reopen',
  ];
  await withHarmonyPuraEnv(async ({ page, url }) => {
    page.setDefaultTimeout(5000);
    await page.setViewportSize({ width: 390, height: 844 });
    for (const scenario of scenarios) {
      const market = {
        id: 'billion-context', installed: scenario !== 'market-install', enabled: true,
        applyToUserSessions: true, applyToBackgroundTasks: false, proxyHealth: { status: 'stopped' },
      };
      const requests = [];
      await page.route('**/api/session-plugins', route => route.fulfill({ json: { plugins: [] } }));
      await page.route('**/api/session-plugins/marketplace', route => route.fulfill({ json: { plugins: [market] } }));
      const mutate = async route => {
        const request = route.request();
        const body = request.postDataJSON() || {};
        const action = new URL(request.url()).pathname.split('/').at(-1);
        requests.push({ method: request.method(), action, body });
        // NetworkKit cannot send PATCH: its fallback GET must not change settings.
        if (action === 'settings' && request.method() === 'PUT') Object.assign(market, body);
        if (action === 'install') market.installed = true;
        if (action === 'restart') market.proxyHealth = { status: 'healthy' };
        if (request.method() === 'DELETE') market.installed = false;
        await route.fulfill({ json: { ok: true, plugin: market } });
      };
      await page.route('**/api/session-plugins/billion-context/**', mutate);
      await page.route('**/api/session-plugins/billion-context', mutate);
      const switchTab = tab => clickEnabled(page, `[data-harmony-plugin-tab="${tab}"]`);
      const installedCard = '[data-plugin-billion-context][data-installed="1"]';
      try {
        await page.goto(`${url}/?shell=harmony`);
        await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
        await clickIn(page, '.navigation [data-view="sessions"]');
        await clickIn(page, '#session-plugins-entry');
        await switchTab('marketplace');
        await waitForIn(page, '[data-harmony-plugin-card="billion-context"]', scenario);
        await switchTab('installed');
        if (market.installed) await waitForIn(page, installedCard, scenario);

        if (scenario === 'installed-toggle' || scenario === 'settings-switches') {
          if (scenario === 'installed-toggle') {
            await clickEnabled(page, '[data-plugin-billion-context-toggle]');
            await waitNode(() => requests.length, scenario);
            assert.equal(requests.at(-1).method, 'PUT', 'installed toggle uses native-supported PUT');
          } else {
            await clickEnabled(page, '[data-plugin-billion-context-settings]');
            for (const field of ['enabled', 'applyToUserSessions', 'applyToBackgroundTasks']) {
              const before = requests.length;
              await clickEnabled(page, `#billion-context-settings [data-plugin-setting="${field}"]`);
              await waitNode(() => requests.length > before, field);
              assert.equal(requests.at(-1).method, 'PUT', `${field} uses native-supported PUT`);
              await page.waitForFunction(key => {
                const box = document.querySelector(`#billion-context-settings [data-plugin-setting="${key}"]`);
                return box && !box.disabled;
              }, field);
            }
            await clickIn(page, '#billion-context-settings [aria-label="关闭"]');
          }
          await switchTab('marketplace');
          await page.waitForFunction(() => document.querySelector('[data-harmony-market-setting="enabled"]')?.checked === false);
          if (scenario === 'settings-switches') {
            assert.equal(await page.evaluate(() => document.querySelector('[data-harmony-market-setting="applyToUserSessions"]')?.checked), false);
            assert.equal(await page.evaluate(() => document.querySelector('[data-harmony-market-setting="applyToBackgroundTasks"]')?.checked), true);
          }
        } else if (scenario.startsWith('market-')) {
          await switchTab('marketplace');
          if (scenario === 'market-install') await clickEnabled(page, '[data-harmony-market-setting="consent"]');
          const action = scenario.slice('market-'.length);
          await clickEnabled(page, action === 'settings' ? '[data-harmony-market-setting="enabled"]' : `[data-harmony-market-action="billion-${action}"]`);
          await waitNode(() => requests.length, scenario);
          await switchTab('installed');
          if (action === 'uninstall') {
            await page.waitForFunction(() => !document.querySelector('[data-plugin-billion-context][data-installed="1"]'));
          } else {
            await waitForIn(page, installedCard, 'market installation is visible in installed tab');
            if (action === 'settings') await page.waitForFunction(() => document.querySelector('[data-plugin-billion-context]')?.dataset.state === 'installed-disabled');
            if (action === 'restart') {
              await clickEnabled(page, '[data-plugin-billion-context-settings]');
              await page.waitForFunction(() => document.querySelector('#billion-context-settings')?.textContent.includes('健康'));
            }
          }
        } else if (scenario.startsWith('installed-')) {
          await clickEnabled(page, '[data-plugin-billion-context-settings]');
          const action = scenario.slice('installed-'.length);
          await clickEnabled(page, action === 'restart' ? '[data-plugin-restart-proxy]' : '[data-plugin-uninstall]');
          await waitNode(() => requests.length, scenario);
          if (action === 'restart') await clickIn(page, '#billion-context-settings [aria-label="关闭"]');
          await switchTab('marketplace');
          if (action === 'uninstall') await waitForIn(page, '[data-harmony-market-setting="consent"]', 'installed uninstall clears marketplace');
          else await page.waitForFunction(() => document.querySelector('[data-harmony-plugin-card="billion-context"]')?.textContent.includes('运行中'));
        } else {
          await switchTab('marketplace');
          await clickIn(page, '#session-workspace [data-action="harmony-back-sessions"]');
          market.enabled = false;
          await clickIn(page, '#session-plugins-entry');
          await waitForIn(page, '#session-plugin-pane:not([hidden])', 'reopened drawer');
          await page.waitForFunction(() => document.querySelector('[data-harmony-market-setting="enabled"]')?.checked === false);
          await switchTab('installed');
          await page.waitForFunction(() => document.querySelector('[data-plugin-billion-context]')?.dataset.state === 'installed-disabled');
        }
      } catch (error) {
        failures.push(new Error(`${scenario}: ${error.message}`));
      } finally {
        await page.unrouteAll({ behavior: 'wait' });
      }
    }
  });
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const browserSkip = await chromeLaunchSkip();
  if (browserSkip) {
    console.log(`SKIP: ${browserSkip}`);
    process.exit(0);
  }
  await runMobileMarketplacePart();
  console.log('OK: 手机端插件市场 + 上下文圆环 390x844 回归通过');
  await runHarmonyMarketplacePart();
  console.log('OK: 鸿蒙壳插件市场 + 上下文圆环 390x844 回归通过');
  await runHarmonyMarketplaceReworkPart();
  console.log('OK: 鸿蒙插件市场整合返工回归通过（4 场景）');
  await runHarmonyMarketplaceSyncPart();
  console.log('OK: 鸿蒙已安装开关与双页签同步回归通过（9 场景）');
}

export { runMobileMarketplacePart, runHarmonyMarketplacePart, runHarmonyMarketplaceSyncPart };
