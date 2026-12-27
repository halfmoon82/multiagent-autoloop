// 安卓移动端管理后台（专家档第 4 项、口径更新）与新建会话单次选档 UI 测试（纯逻辑 + 390x844 浏览器回归）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import {
  ADMIN_TIERS,
  ADMIN_OPTIONAL_TIER,
  ADMIN_ALL_TIERS,
  ADMIN_SESSION_TIERS,
  ADMIN_ROLE_ROWS,
  effectiveAdminSessionTier,
  adminPreviewLines,
  buildAdminSavePayload,
  buildAdminPlatformPage,
  initialAdminDraft,
} from '../mobile/src/core/admin.mjs';
import { resolveSessionTierControl, requestCreateSessionWithTier } from '../mobile/app/www/pages/sessions.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';

const browserSkip = (() => {
  if (process.env.TEST_BROWSER_CHANNEL === 'chrome') return false;
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const SAMPLE_PLATFORM_DATA = () => ({
  enabled: true,
  lastSaved: null,
  platforms: [
    {
      id: 'codex-full',
      name: 'Codex',
      defaultModel: 'gpt-5.2',
      models: ['gpt-5.1-mini', 'gpt-5.2', 'gpt-5.4'],
      sessionCapable: true,
      sessionSelectable: true,
      availability: 'available',
      access: 'edit',
      tiers: { light: 'gpt-5.1-mini', standard: 'gpt-5.2', heavy: 'gpt-5.4' },
    },
    {
      id: 'claude',
      name: 'Claude Code',
      defaultModel: 'sonnet',
      models: ['haiku', 'sonnet', 'opus', 'opus-xhigh'],
      sessionCapable: true,
      sessionSelectable: true,
      availability: 'available',
      access: 'edit',
      tiers: { light: 'haiku', standard: 'sonnet', heavy: 'opus', xhigh: 'opus-xhigh' },
    },
  ],
  roles: {
    dev: { primary: 'codex-full', fallback: 'claude' },
    review: { primary: 'claude', fallback: 'codex-full' },
    coord: { primary: 'codex-full', fallback: 'claude' },
  },
  sessions: {
    coord: { tier: 'light' },
    design: { platform: 'codex-full', tier: 'xhigh' },
    normal: { platform: 'codex-full', tier: 'standard' },
  },
  suggested: {
    platforms: {
      'codex-full': { light: 'gpt-5.1-mini', standard: 'gpt-5.2', heavy: 'gpt-5.4' },
      claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus' },
    },
    sessions: {
      coord: { tier: 'light' },
      design: { platform: 'claude', tier: 'xhigh' },
      normal: { platform: 'codex-full', tier: 'standard' },
    },
  },
});

test('mobile/src/core/admin：三档隔离、选填专家档、默认低档审阅与回退口径', () => {
  assert.deepEqual(ADMIN_TIERS.map(([id]) => id), ['light', 'standard', 'heavy']);
  assert.deepEqual(ADMIN_OPTIONAL_TIER, ['xhigh', '专家档（选填）']);
  assert.deepEqual(ADMIN_ALL_TIERS.map(([id]) => id), ['light', 'standard', 'heavy', 'xhigh']);
  assert.deepEqual(ADMIN_SESSION_TIERS.map(([id]) => id), ['light', 'standard', 'heavy', 'xhigh']);
  assert.equal(ADMIN_ROLE_ROWS.find(r => r.key === 'dev')?.auto, '按节点自动 · 默认低档');
  assert.equal(ADMIN_ROLE_ROWS.find(r => r.key === 'review')?.auto, '按节点自动 · 默认低档');

  const data = SAMPLE_PLATFORM_DATA();
  const page = buildAdminPlatformPage(data);
  assert.ok(page.floors.some(line => /普通改动开发与审阅默认低档/.test(line)));
  assert.ok(page.floors.some(line => /绝不自动进入专家档/.test(line)));

  // design 默认选 codex-full + xhigh，codex-full 未配 xhigh → 回退 heavy
  assert.deepEqual(effectiveAdminSessionTier(page.draft, 'design'), { tier: 'heavy', fellBack: true });
  const lines = adminPreviewLines(data, page.draft);
  assert.match(lines[1], /普通首轮审阅 → Claude Code · haiku/);
  assert.match(lines[2], /新建设计会话 → Codex · gpt-5\.4（未配专家档，回退高档）/);

  // 切到已配 xhigh 的 claude → 不回退
  const next = initialAdminDraft(data);
  next.sessions.design.platform = 'claude';
  assert.deepEqual(effectiveAdminSessionTier(next, 'design'), { tier: 'xhigh', fellBack: false });
  assert.match(adminPreviewLines(data, next)[2], /新建设计会话 → Claude Code · opus-xhigh/);

  // 仅填 xhigh 时也带入保存体（交给服务端报「需先配齐三档」），全空平台仍过滤
  const partial = initialAdminDraft(data);
  partial.platforms['codex-full'] = { light: '', standard: '', heavy: '', xhigh: 'gpt-xhigh' };
  partial.platforms.claude = { light: '', standard: '', heavy: '', xhigh: '' };
  assert.deepEqual(Object.keys(buildAdminSavePayload(partial).platforms), ['codex-full']);
});

test('mobile/app/www/pages/sessions：单次选档防呆逻辑与带 tier 提交', async () => {
  const platforms = [
    { id: 'codex-full', name: 'Codex', isDefault: true, tiers: { light: 'm1', standard: 'm2', heavy: 'm3' } },
    { id: 'claude', name: 'Claude Code', isDefault: false, tiers: { light: 'h', standard: 's', heavy: 'o', xhigh: 'ox' } },
  ];

  // 调度会话置灰禁选
  const sched = resolveSessionTierControl({ kind: 'scheduling', platforms, selectedPlatform: 'claude', selectedTier: 'xhigh' });
  assert.equal(sched.disabled, true);
  assert.equal(sched.selectedTier, '');
  assert.match(sched.hint, /中台规则/);

  // 未配 xhigh 平台禁用 xhigh 并重置选中值
  const noXhigh = resolveSessionTierControl({ kind: 'normal', platforms, selectedPlatform: '', selectedTier: 'xhigh' });
  assert.equal(noXhigh.disabled, false);
  assert.equal(noXhigh.xhighDisabled, true);
  assert.equal(noXhigh.selectedTier, '');
  assert.match(noXhigh.hint, /Codex 未配置专家档/);
  assert.equal(noXhigh.options.find(o => o.id === 'xhigh')?.disabled, true);

  // 已配 xhigh 平台放开并保留选中值
  const withXhigh = resolveSessionTierControl({ kind: 'design', platforms, selectedPlatform: 'claude', selectedTier: 'xhigh' });
  assert.equal(withXhigh.disabled, false);
  assert.equal(withXhigh.xhighDisabled, false);
  assert.equal(withXhigh.selectedTier, 'xhigh');
  assert.equal(withXhigh.options.find(o => o.id === 'xhigh')?.disabled, false);

  // 带 tier 请求走 /api/mobile/sessions 并透传错误原文
  const calls = [];
  const client = { origin: 'https://console.local', tokenStore: { get: async () => 'dev-tok' } };
  await requestCreateSessionWithTier(client, { project: '/p', prompt: 'hi', kind: 'design', platform: 'claude', tier: 'xhigh' }, {
    fetchImpl: async (url, init) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return { ok: true, status: 201, json: async () => ({ id: 's1' }) };
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(new URL(calls[0].url).pathname, '/api/mobile/sessions');
  assert.equal(calls[0].headers['x-device-token'], 'dev-tok');
  assert.equal(calls[0].body.tier, 'xhigh');

  await assert.rejects(
    () => requestCreateSessionWithTier(client, { project: '/p', prompt: 'hi', kind: 'normal', platform: 'codex-full', tier: 'xhigh' }, {
      fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: '平台未配置 xhigh 档模型' }) }),
    }),
    /未配置 xhigh/,
  );
});

test('浏览器 390x844：安卓管理后台专家档卡片 + 新建会话单次选档与防呆', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-tier-ui-'));
  const repo = path.join(root, 'demo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ keep: true }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], agents: [], channels: [], timers: [] } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true, ...(process.env.TEST_BROWSER_CHANNEL === 'chrome' ? { channel: 'chrome' } : {}) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });

  const qr = deviceAuth.createBinding();
  const page = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  const adminPuts = [];
  const createdPayloads = [];
  await page.route('**/api/mobile/admin/platform-models', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(SAMPLE_PLATFORM_DATA()) });
    adminPuts.push(JSON.parse(route.request().postData()));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ backup: 'rules.json.bak-xhigh' }) });
  });
  await page.route('**/api/mobile/session-platforms', route => route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      platforms: [
        { id: 'codex-full', name: 'Codex', defaultModel: 'gpt-5.2', isDefault: true, tiers: { light: 'gpt-5.1-mini', standard: 'gpt-5.2', heavy: 'gpt-5.4' } },
        { id: 'claude', name: 'Claude Code', defaultModel: 'sonnet', isDefault: false, tiers: { light: 'haiku', standard: 'sonnet', heavy: 'opus', xhigh: 'opus-xhigh' } },
      ],
    }),
  }));
  await page.route('**/api/mobile/sessions', async route => {
    if (route.request().method() === 'POST') {
      createdPayloads.push(JSON.parse(route.request().postData()));
      return route.fulfill({ status: 201, contentType: 'application/json', body: JSON.stringify({ id: `m-${createdPayloads.length}`, kind: createdPayloads.at(-1).kind }) });
    }
    return route.continue();
  });

  // 通过官方移动端绑定夹具完成设备鉴权并解锁进入主壳
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(`${url}/mobile/`, { waitUntil: 'load' });
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, qr.qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.waitForFunction(() => document.querySelector('#connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  // 1. 安卓管理后台：平台卡片含第 4 项「专家档（选填）」，角色档位与保存体携带 xhigh
  await page.locator('[data-tab="admin"]').click();
  await page.locator('#admin-pane-platform [data-platform="claude"] [data-tier="xhigh"]').waitFor();
  const adminCheck = await page.evaluate(() => ({
    codexXhighLabel: document.querySelector('#admin-pane-platform [data-platform="codex-full"] [data-tier="xhigh"] .core-meta')?.textContent,
    coordOpts: [...document.querySelectorAll('#admin-pane-platform [aria-label="调度会话档位"] option')].map(o => o.value),
    designOpts: [...document.querySelectorAll('#admin-pane-platform [aria-label="设计会话档位"] option')].map(o => o.value),
    fallbackHint: document.querySelector('#admin-pane-platform [data-tier-fallback-hint="design"]')?.textContent || '',
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  assert.equal(adminCheck.codexXhighLabel, '专家档（选填）');
  assert.deepEqual(adminCheck.coordOpts, ['light', 'standard', 'heavy']);
  assert.deepEqual(adminCheck.designOpts, ['light', 'standard', 'heavy', 'xhigh']);
  assert.match(adminCheck.fallbackHint, /未配置专家档.*回退高档/);
  assert.equal(adminCheck.overflowX, false, '390x844 管理后台不得横向溢出');

  await page.locator('#admin-pane-platform [data-admin-save]').click();
  await page.locator('#admin-pane-platform [data-admin-confirm-save]').click();
  await page.locator('#admin-pane-platform [data-admin-notice]', { hasText: /rules\.json\.bak-xhigh/ }).waitFor();
  assert.equal(adminPuts.length, 1);
  assert.equal(adminPuts[0].platforms.claude.xhigh, 'opus-xhigh');

  // 2. 安卓新建会话表单：单次模型档位选择器、未配 xhigh 禁选、调度置灰、选 xhigh 提交
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('#page-sessions .sessions-new-btn').click();
  await page.locator('#page-sessions [data-new-session-tier]').waitFor();
  await page.waitForFunction(() => document.querySelectorAll('#page-sessions .sessions-platform-select option').length >= 3);

  const mobileDefaultTier = await page.evaluate(() => ({
    disabled: document.querySelector('#page-sessions [data-new-session-tier]').disabled,
    xhighDisabled: document.querySelector('#page-sessions [data-new-session-tier] option[value="xhigh"]').disabled,
    hint: document.querySelector('#page-sessions [data-new-session-tier-hint]').textContent,
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
  }));
  assert.equal(mobileDefaultTier.disabled, false);
  assert.equal(mobileDefaultTier.xhighDisabled, true);
  assert.match(mobileDefaultTier.hint, /未配置专家档/);
  assert.equal(mobileDefaultTier.overflowX, false, '390x844 新建会话页不得横向溢出');

  // 切到调度会话 → 档位选择器置灰
  await page.locator('#page-sessions .sessions-new-kinds button', { hasText: '调度会话' }).click();
  const mobileSchedTier = await page.evaluate(() => ({
    disabled: document.querySelector('#page-sessions [data-new-session-tier]').disabled,
    hint: document.querySelector('#page-sessions [data-new-session-tier-hint]').textContent,
  }));
  assert.equal(mobileSchedTier.disabled, true);
  assert.match(mobileSchedTier.hint, /中台规则/);

  // 切回设计会话 + claude 平台 → 选 xhigh 提交
  await page.locator('#page-sessions .sessions-new-kinds button', { hasText: '设计会话' }).click();
  await page.locator('#page-sessions .sessions-platform-select').selectOption('claude');
  await page.locator('#page-sessions [data-new-session-tier]').selectOption('xhigh');
  await page.locator('#page-sessions .sessions-new-prompt').fill('用专家档做一次设计评审');
  await page.locator('#page-sessions .sessions-new-submit').click();
  await page.waitForFunction(() => !document.querySelector('#page-sessions [data-view="list"]').hidden);
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].kind, 'design');
  assert.equal(createdPayloads[0].platform, 'claude');
  assert.equal(createdPayloads[0].tier, 'xhigh');
  assert.deepEqual(pageErrors, []);
});
