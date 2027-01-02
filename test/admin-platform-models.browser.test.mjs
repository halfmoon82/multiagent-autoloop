// 四端模型分档与单次选档浏览器回归（Web / Mac / 鸿蒙内屏 850x601 / 鸿蒙外屏 416x608 + 7 组设计表面静态校验）。
// 仅用临时目录、假 Hub 与隔离 HOME/PATH，不调用真实模型、不触碰真实配置。
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browserSkip = (() => {
  if (process.env.TEST_BROWSER_CHANNEL === 'chrome') return false;
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

async function launchBrowser() {
  return chromium.launch({ headless: true, ...(process.env.TEST_BROWSER_CHANNEL === 'chrome' ? { channel: 'chrome' } : {}) });
}

// 打开新建会话弹窗前先等 /api/projects 填充项目下拉（否则 openNewSession 提前 return 导致弹窗不出现）；
// 点击前挂接平台与管理后台分类型默认平台响应，确保 updateNewSessionTier 落定再断言。
async function openNewSessionDialog(page) {
  await page.waitForFunction(() => document.querySelectorAll('#new-session-project option').length >= 1);
  const platformsReady = page.waitForResponse(res => res.url().includes('/api/session-platforms'));
  const adminReady = page.waitForResponse(res => res.url().includes('/api/admin/platform-models'));
  await page.locator('#overview-new-session').click();
  await page.locator('#new-session-dialog[open]').waitFor();
  await Promise.all([platformsReady.then(r => r.finished()), adminReady.then(r => r.finished())]);
  await page.waitForFunction(() => document.querySelectorAll('#new-session-platform option').length >= 3);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))));
}

test('设计基线 7 组表面主核对器与备用完整性采集全部通过', async t => {
  const manifestPath = path.join(REPO_ROOT, 'docs/design/2026-12-27-model-tier-strategy/design-manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const surfaceIds = [
    'web-admin-platform-models',
    'web-new-session-dialog',
    'mobile-admin-platform-models',
    'mobile-new-session-form',
    'harmony-admin-inner',
    'harmony-admin-outer',
    'harmony-new-session-outer',
  ];
  const verifier = await import(path.join(REPO_ROOT, manifest.verifierPath));
  const fallback = await import(path.join(REPO_ROOT, manifest.fallbackVerifierPath));
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'tier-design-evidence-'));
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const approvedSamples = surfaceIds.map(surfaceId => {
    const surface = manifest.surfaces.find(s => s.id === surfaceId);
    return { surfaceId, path: path.join(REPO_ROOT, surface.referencePaths[0]) };
  });
  const payload = {
    worktree: REPO_ROOT,
    evidenceDir,
    contract: { surfaceIds },
    designBaseline: { manifest },
    approvedSamples,
  };
  const mainResult = await verifier.verify(payload);
  assert.equal(mainResult.ok, true, `主核对器失败：${JSON.stringify(mainResult.checks.filter(c => !c.ok))}`);
  const fallbackResult = await fallback.verify(payload);
  assert.equal(fallbackResult.ok, true, `备用完整性采集失败：${JSON.stringify(fallbackResult.checks.filter(c => !c.ok))}`);
});

function createAdminFixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'console-tier-ui-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ keep: true }));
  const repo = path.join(root, 'demo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const cliBin = path.join(root, 'bin');
  mkdirSync(cliBin);
  for (const name of ['codex', 'claude']) {
    const file = path.join(cliBin, name);
    writeFileSync(file, '#!/bin/sh\nexit 0\n');
    chmodSync(file, 0o755);
  }
  const previousPath = process.env.PATH;
  const previousHome = process.env.HOME;
  const savedEnv = Object.fromEntries(['CODEX_HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'].map(k => [k, process.env[k]]));
  process.env.PATH = `${cliBin}${path.delimiter}/usr/bin:/bin`;
  process.env.HOME = root;
  for (const key of Object.keys(savedEnv)) delete process.env[key];
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {
      claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
      'codex-full': { name: 'Codex 可写调度', worker: 'w', use: 'codex', access: 'full' },
      gemini: { name: 'Gemini CLI', worker: 'w', use: 'gemini', access: 'full' },
    },
    rules: [
      { name: 'DAG自动开发', when: { source: 'local', types: ['dag.auto.dev'] }, to: 'codex-full', cwd: repo, prompt: 'dev', parallel: 4, resume: false },
      { name: 'DAG自动审阅', when: { source: 'local', types: ['dag.auto.review'] }, to: 'claude', cwd: repo, prompt: 'review', resume: false },
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: repo, prompt: 's', resume: true },
    ],
    elsewhere: [],
  }, null, 2));
  const catalog = {
    codex: () => ['deepseek-v4.1-flash', 'k3.2-flash', 'k3.1-pro'],
    claude: () => [
      { id: 'haiku', label: 'Haiku' },
      { id: 'sonnet', label: 'Sonnet' },
      { id: 'opus', label: 'Opus' },
      { id: 'opus-xhigh', label: 'Opus XHigh' },
    ],
  };
  const starts = [];
  const sessions = {
    async list() { return []; },
    async listArchived() { return []; },
    async start(input) { starts.push(input); return { id: `s-${starts.length}`, kind: input.kind, project: input.project, status: 'idle' }; },
    async restoreFromHub() {},
    dispose() {},
  };
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome;
    for (const [k, v] of Object.entries(savedEnv)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(root, { recursive: true, force: true });
  });
  return { root, repo, rulesFile, catalog, sessions, starts };
}

test('Web 与鸿蒙内外屏管理后台：专家档第 4 列、宽屏分栏 nowrap、外屏 data-label 堆叠与回退口径', { skip: browserSkip }, async t => {
  const { root, rulesFile, catalog, sessions } = createAdminFixture(t);
  const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
  const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile, cliPath: '/nonexistent', root, projectRoots: [root], platformCatalog: catalog, platformCheck: async () => {} }, sessions);
  const url = await listen(server);
  const browser = await launchBrowser();
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });

  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto(url, { waitUntil: 'load' });
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.getByRole('heading', { name: '平台分档模型' }).waitFor();

  // 1. 6 列表头含选填第 4 档「专家档（选填）」；工作分配与调度三档约束
  const headers = await page.evaluate(() => [...document.querySelectorAll('#admin-platform-models .tier-matrix thead th')].map(th => th.textContent.trim()));
  assert.deepEqual(headers, ['平台', '便宜档', '中档', '高档', '专家档（选填）', '完全访问']);
  const roleChecks = await page.evaluate(() => ({
    devAuto: document.querySelector('tr[data-role="dev"] .pill.auto')?.textContent?.trim(),
    reviewAuto: document.querySelector('tr[data-role="review"] .pill.auto')?.textContent?.trim(),
    coordOpts: [...document.querySelectorAll('[aria-label="调度会话档位"] option')].map(o => o.value),
    designOpts: [...document.querySelectorAll('[aria-label="设计会话档位"] option')].map(o => o.value),
    normalOpts: [...document.querySelectorAll('[aria-label="普通会话档位"] option')].map(o => o.value),
  }));
  assert.equal(roleChecks.devAuto, '按节点自动 · 默认低档');
  assert.equal(roleChecks.reviewAuto, '按节点自动 · 默认低档');
  assert.deepEqual(roleChecks.coordOpts, ['light', 'standard', 'heavy']);
  assert.deepEqual(roleChecks.designOpts, ['light', 'standard', 'heavy', 'xhigh']);
  assert.deepEqual(roleChecks.normalOpts, ['light', 'standard', 'heavy', 'xhigh']);

  // 2. 打开分档开关：配齐三档并选定角色平台；设计默认 xhigh 且平台未配专家档时，明确提示回退高档
  await page.getByRole('switch', { name: '按档位选模型' }).click();
  await page.getByLabel('Codex 便宜档').selectOption('deepseek-v4.1-flash');
  await page.getByLabel('Codex 中档').selectOption('k3.2-flash');
  await page.getByLabel('Codex 高档').selectOption('k3.1-pro');
  await page.getByLabel('Claude Code 便宜档').selectOption('haiku');
  await page.getByLabel('Claude Code 中档').selectOption('sonnet');
  await page.getByLabel('Claude Code 高档').selectOption('opus');
  await page.getByLabel('开发主平台', { exact: true }).selectOption('codex-full');
  await page.getByLabel('开发备用平台', { exact: true }).selectOption('claude');
  await page.getByLabel('审阅主平台', { exact: true }).selectOption('claude');
  await page.getByLabel('审阅备用平台', { exact: true }).selectOption('codex-full');
  await page.getByLabel('调度会话主平台', { exact: true }).selectOption('codex-full');
  await page.getByLabel('调度会话备用平台', { exact: true }).selectOption('claude');
  await page.getByLabel('设计会话平台').selectOption('claude');
  await page.getByLabel('设计会话档位').selectOption('xhigh');
  const fallbackBefore = await page.evaluate(() => ({
    hint: document.querySelector('tr[data-role="design"] .tier-fallback-hint')?.textContent || '',
    preview: document.querySelector('#admin-preview')?.textContent || '',
  }));
  assert.match(fallbackBefore.hint, /未配置专家档.*回退高档/);
  assert.match(fallbackBefore.preview, /普通首轮审阅/);
  assert.match(fallbackBefore.preview, /未配专家档，回退高档/);

  await page.getByLabel('Claude Code 专家档（选填）').selectOption('opus-xhigh');
  const afterXhigh = await page.evaluate(() => ({
    hintCount: document.querySelectorAll('tr[data-role="design"] .tier-fallback-hint').length,
    preview: document.querySelector('#admin-preview')?.textContent || '',
  }));
  assert.equal(afterXhigh.hintCount, 0);
  assert.match(afterXhigh.preview, /Opus XHigh|opus-xhigh/i);

  // 仅填 Gemini 专家档而未配三档 → 服务端明确拒绝 400
  await page.getByLabel('Gemini CLI 专家档（选填）').fill('gemini-xhigh');
  await page.getByLabel('Gemini CLI 专家档（选填）').press('Tab');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('#admin-error', { hasText: /需先配齐三档/ }).waitFor();
  await page.getByLabel('Gemini CLI 专家档（选填）').fill('');
  await page.getByLabel('Gemini CLI 专家档（选填）').press('Tab');

  // 正常保存：Claude xhigh 写入 platform-models.json，绝不写入 rules.json 的 xhigh 执行者或规则
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText(/^最近保存：/).waitFor();
  const savedSettings = JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8'));
  assert.equal(savedSettings.platforms.claude.xhigh, 'opus-xhigh');
  assert.equal(savedSettings.platforms['codex-full'].xhigh, undefined);
  const savedRules = JSON.parse(readFileSync(rulesFile, 'utf8'));
  assert.equal(Object.keys(savedRules.agents).some(id => id.includes('xhigh')), false, '绝不生成 xhigh 执行者');
  assert.equal(savedRules.rules.some(r => JSON.stringify(r).includes('xhigh')), false, '绝不生成 xhigh 规则');

  // 3. 鸿蒙内屏（?shell=harmony 850x601）：6 列宽屏分栏 + nowrap + 零横向溢出
  await page.setViewportSize({ width: 850, height: 601 });
  await page.goto(`${url}/?shell=harmony`, { waitUntil: 'load' });
  await page.locator('[data-view="admin"]').click();
  await page.getByRole('heading', { name: '平台分档模型' }).waitFor();
  const innerLayout = await page.evaluate(() => {
    const ths = [...document.querySelectorAll('#admin-platform-models .tier-matrix thead th')];
    const switches = [...document.querySelectorAll('#admin-platform-models .tier-matrix .tier-switch > span')];
    return {
      colCount: ths.length,
      thNowrap: ths.every(th => getComputedStyle(th).whiteSpace === 'nowrap'),
      switchNowrap: switches.every(s => getComputedStyle(s).whiteSpace === 'nowrap'),
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert.equal(innerLayout.colCount, 6);
  assert.equal(innerLayout.thNowrap, true, '850x601 内屏表头应为 nowrap');
  assert.equal(innerLayout.switchNowrap, true, '850x601 内屏完全访问文案应为 nowrap');
  assert.equal(innerLayout.overflowX, false, '850x601 内屏管理后台不得横向溢出');

  // 4. 鸿蒙外屏（?shell=harmony 416x608）：data-label="专家档（选填）" 堆叠卡 + 零横向溢出
  await page.setViewportSize({ width: 416, height: 608 });
  const outerLayout = await page.evaluate(() => {
    const theadHidden = getComputedStyle(document.querySelector('#admin-platform-models .tier-matrix thead')).display === 'none';
    const xhighCells = [...document.querySelectorAll('#admin-platform-models .tier-matrix td.tier-optional')];
    const allLabeled = xhighCells.length > 0 && xhighCells.every(td => td.dataset.label === '专家档（选填）' && getComputedStyle(td, '::before').content.includes('专家档'));
    return {
      theadHidden,
      allLabeled,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
    };
  });
  assert.equal(outerLayout.theadHidden, true, '416x608 外屏表头隐藏走卡片堆叠');
  assert.equal(outerLayout.allLabeled, true, '416x608 外屏专家档单元格应展示 data-label');
  assert.equal(outerLayout.overflowX, false, '416x608 外屏管理后台不得横向溢出');
  assert.deepEqual(pageErrors, []);
});

test('Web 与鸿蒙外屏新建会话弹窗：单次选档、未配专家档禁选 xhigh、调度会话置灰防呆', { skip: browserSkip }, async t => {
  const { root, rulesFile, catalog, sessions, starts } = createAdminFixture(t);
  // 预置已保存设置：codex-full 未配 xhigh（默认），claude 已配 xhigh
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: {
      'codex-full': { light: 'deepseek-v4.1-flash', standard: 'k3.2-flash', heavy: 'k3.1-pro' },
      claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus', xhigh: 'opus-xhigh' },
    },
    sessions: {
      coord: { tier: 'light' },
      design: { platform: 'codex-full', tier: 'xhigh' },
      normal: { platform: 'codex-full', tier: 'standard' },
    },
    fullAccessByPlatform: { 'codex-full': true, claude: true },
  }, null, 2));
  const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
  const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile, cliPath: '/nonexistent', root, projectRoots: [root], platformCatalog: catalog, platformCheck: async () => {} }, sessions);
  const url = await listen(server);
  const browser = await launchBrowser();
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });

  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', dialog => dialog.accept());

  await page.goto(url, { waitUntil: 'load' });
  await openNewSessionDialog(page);

  // 1. 默认平台（codex-full，未配 xhigh）：禁用 xhigh 项并提示原因
  const defaultState = await page.evaluate(() => ({
    disabled: document.querySelector('#new-session-tier').disabled,
    xhighDisabled: document.querySelector('#new-session-tier option[value="xhigh"]').disabled,
    hintHidden: document.querySelector('#new-session-tier-hint').hidden,
    hintText: document.querySelector('#new-session-tier-hint').textContent,
  }));
  assert.equal(defaultState.disabled, false);
  assert.equal(defaultState.xhighDisabled, true);
  assert.equal(defaultState.hintHidden, false);
  assert.match(defaultState.hintText, /未配置专家档/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.waitForFunction(() => document.querySelector('#new-session-tier-hint')?.textContent.includes('expert tier'), null, { timeout: 5000 });
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 2. 切到已配 xhigh 的 claude：解锁 xhigh，选 xhigh 并创建普通会话
  await page.locator('#new-session-platform').selectOption('claude');
  const claudeState = await page.evaluate(() => ({
    xhighDisabled: document.querySelector('#new-session-tier option[value="xhigh"]').disabled,
  }));
  assert.equal(claudeState.xhighDisabled, false);
  await page.locator('#new-session-tier').selectOption('xhigh');
  // 切回未配 xhigh 的 codex-full：自动重置选中值并禁用 xhigh
  await page.locator('#new-session-platform').selectOption('codex-full');
  const resetState = await page.evaluate(() => ({
    value: document.querySelector('#new-session-tier').value,
    xhighDisabled: document.querySelector('#new-session-tier option[value="xhigh"]').disabled,
  }));
  assert.equal(resetState.value, '');
  assert.equal(resetState.xhighDisabled, true);

  // 切回 claude 选 xhigh 提交，验证 POST /api/scheduling-sessions 透传 tier: 'xhigh'
  await page.locator('#new-session-project').selectOption({ index: 1 });
  await page.locator('#new-session-platform').selectOption('claude');
  await page.locator('#new-session-tier').selectOption('xhigh');
  await page.locator('#new-session-request').fill('做一次专家档代码分析');
  await page.locator('#create-session').click();
  await page.waitForFunction(() => !document.querySelector('#new-session-dialog').open);
  assert.equal(starts.length, 1);
  assert.equal(starts[0].platform, 'claude');
  assert.equal(starts[0].tier, 'xhigh');

  // 3. 调度会话置灰档位选择器并提交时绝不带 tier
  await page.locator('#session-new').click();
  await page.locator('#new-session-dialog[open]').waitFor();
  await page.locator('#new-session-project').selectOption({ index: 1 });
  await page.locator('#new-session-platform').selectOption('claude');
  await page.locator('#new-session-tier').selectOption('heavy');
  await page.locator('[data-type-override="scheduling"]').click();
  const schedState = await page.evaluate(() => ({
    disabled: document.querySelector('#new-session-tier').disabled,
    value: document.querySelector('#new-session-tier').value,
    hint: document.querySelector('#new-session-tier-hint').textContent,
  }));
  assert.equal(schedState.disabled, true);
  assert.equal(schedState.value, '');
  assert.match(schedState.hint, /中台规则/);
  await page.locator('#new-session-request').fill('巡检当前 DAG');
  await page.locator('#create-session').click();
  await page.waitForFunction(() => !document.querySelector('#new-session-dialog').open);
  assert.equal(starts.length, 2);
  assert.equal(starts[1].kind, 'scheduling');
  assert.equal(starts[1].tier, undefined);

  // 4. 鸿蒙外屏 416x608 新建会话弹窗（harmony-new-session-outer）：控件完整可见且不横向溢出
  await page.setViewportSize({ width: 416, height: 608 });
  await page.goto(`${url}/?shell=harmony`, { waitUntil: 'load' });
  await openNewSessionDialog(page);
  const outerDialog = await page.evaluate(() => {
    const dlg = document.querySelector('#new-session-dialog');
    const tier = document.querySelector('#new-session-tier');
    const dlgRect = dlg.getBoundingClientRect();
    const tierRect = tier.getBoundingClientRect();
    return {
      tierVisible: tierRect.width > 0 && tierRect.height > 0,
      fitsDialog: tierRect.left >= dlgRect.left - 1 && tierRect.right <= dlgRect.right + 1,
      fitsViewport: dlgRect.right <= window.innerWidth + 1,
    };
  });
  assert.equal(outerDialog.tierVisible, true);
  assert.equal(outerDialog.fitsDialog, true);
  assert.equal(outerDialog.fitsViewport, true);
  assert.deepEqual(pageErrors, []);
});

// P2-1：新建会话「平台留默认」时必须按会话类型解析默认平台。
// 服务端对 design / normal 各记 saved.sessions.<kind>.platform，而 /api/session-platforms 的 isDefault
// 是两类默认平台的并集——用 find(isDefault) 会拿到「排在前面」的另一类默认平台，误判专家档可用性。
function writeTierSettings(root, { design, normal }) {
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: {
      'codex-full': { light: 'deepseek-v4.1-flash', standard: 'k3.2-flash', heavy: 'k3.1-pro' },
      claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus', xhigh: 'opus-xhigh' },
    },
    sessions: {
      coord: { tier: 'light' },
      design: { platform: design, tier: 'xhigh' },
      normal: { platform: normal, tier: 'standard' },
    },
    fullAccessByPlatform: { 'codex-full': true, claude: true },
  }, null, 2));
}

// 平台清单顺序取自 rules.json 的 agents 顺序：用来覆盖「另一类默认平台排在前面」的误判。
function reorderRuleAgents(rulesFile, agentOrder) {
  const doc = JSON.parse(readFileSync(rulesFile, 'utf8'));
  const ordered = agentOrder.filter(id => doc.agents[id]).map(id => [id, doc.agents[id]]);
  const rest = Object.entries(doc.agents).filter(([id]) => !ordered.some(([key]) => key === id));
  writeFileSync(rulesFile, JSON.stringify({ ...doc, agents: Object.fromEntries([...ordered, ...rest]) }, null, 2));
}

async function openTierNewSession(t, { agentOrder, design, normal }) {
  const { root, rulesFile, catalog, sessions } = createAdminFixture(t);
  reorderRuleAgents(rulesFile, agentOrder);
  writeTierSettings(root, { design, normal });
  const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
  const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile, cliPath: '/nonexistent', root, projectRoots: [root], platformCatalog: catalog, platformCheck: async () => {} }, sessions);
  const url = await listen(server);
  const browser = await launchBrowser();
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); });
  const page = await (await browser.newContext({ viewport: { width: 1440, height: 900 } })).newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', dialog => dialog.accept());
  await page.goto(url, { waitUntil: 'load' });
  await openNewSessionDialog(page);
  return { page, pageErrors };
}

const tierState = page => page.evaluate(() => ({
  platform: document.querySelector('#new-session-platform').value,
  value: document.querySelector('#new-session-tier').value,
  disabled: document.querySelector('#new-session-tier').disabled,
  xhighDisabled: document.querySelector('#new-session-tier option[value="xhigh"]').disabled,
  hintHidden: document.querySelector('#new-session-tier-hint').hidden,
  hintText: document.querySelector('#new-session-tier-hint').textContent,
  optionOrder: [...document.querySelectorAll('#new-session-platform option')].map(option => option.value).filter(Boolean),
}));

test('Web 新建会话留默认平台按会话类型判定专家档：设计有档/普通无档与普通有档/设计无档正反双向', { skip: browserSkip }, async t => {
  // 场景 a：设计默认 claude（已配 xhigh），普通默认 codex-full（未配 xhigh）；claude 在平台清单里排在前面。
  {
    const { page, pageErrors } = await openTierNewSession(t, {
      agentOrder: ['claude', 'codex-full', 'gemini'],
      design: 'claude',
      normal: 'codex-full',
    });
    assert.deepEqual((await tierState(page)).optionOrder[0], 'claude', '前置条件：claude 应排在平台清单最前');

    // 普通会话留默认 → 默认平台 codex-full 无 xhigh：必须禁用专家档并点名该平台（不能沿用排在前面的 claude）。
    const normalDefault = await tierState(page);
    assert.equal(normalDefault.platform, '', '前置条件：平台应留默认');
    assert.equal(normalDefault.xhighDisabled, true, '普通会话默认平台未配专家档，xhigh 必须禁用');
    assert.equal(normalDefault.hintHidden, false);
    assert.match(normalDefault.hintText, /未配置专家档/);
    assert.match(normalDefault.hintText, /Codex/, `提示应点名普通会话的实际默认平台，实际：${normalDefault.hintText}`);
    assert.doesNotMatch(normalDefault.hintText, /Claude/, `提示不得点名另一类型的默认平台，实际：${normalDefault.hintText}`);

    // 切到设计会话（默认 claude 有 xhigh）：恢复可选、无禁用提示；选 xhigh 后切回普通会话必须回退档位。
    await page.locator('[data-type-override="design"]').click();
    const designDefault = await tierState(page);
    assert.equal(designDefault.xhighDisabled, false, '设计会话默认平台已配专家档，xhigh 应可选');
    assert.doesNotMatch(designDefault.hintText, /未配置专家档/, `设计会话不应出现未配置提示：${designDefault.hintText}`);
    await page.locator('#new-session-tier').selectOption('xhigh');
    await page.locator('[data-type-override="normal"]').click();
    const backToNormal = await tierState(page);
    assert.equal(backToNormal.xhighDisabled, true, '切回普通会话后 xhigh 必须重新禁用');
    assert.equal(backToNormal.value, '', '已选 xhigh 在切到无专家档的会话类型后必须回退，不得停留在被禁用档位');
    assert.match(backToNormal.hintText, /Codex/);

    // 再切回设计会话：xhigh 恢复可选且提示不再是禁用文案。
    await page.locator('[data-type-override="design"]').click();
    const backToDesign = await tierState(page);
    assert.equal(backToDesign.xhighDisabled, false);
    assert.doesNotMatch(backToDesign.hintText, /未配置专家档/);

    // 调度会话仍整体置灰。
    await page.locator('[data-type-override="scheduling"]').click();
    const scheduling = await tierState(page);
    assert.equal(scheduling.disabled, true);
    assert.equal(scheduling.value, '');
    assert.match(scheduling.hintText, /中台规则/);
    assert.deepEqual(pageErrors, []);
  }

  // 场景 b：对调默认平台（设计默认 codex-full 无 xhigh、普通默认 claude 有 xhigh），
  // 并让 codex-full 排在平台清单最前——覆盖「排在前面的默认平台被误用而误禁 + 报错平台名」。
  {
    const { page, pageErrors } = await openTierNewSession(t, {
      agentOrder: ['codex-full', 'claude', 'gemini'],
      design: 'codex-full',
      normal: 'claude',
    });
    assert.deepEqual((await tierState(page)).optionOrder[0], 'codex-full', '前置条件：codex-full 应排在平台清单最前');

    // 普通会话留默认 → 默认平台 claude 有 xhigh：必须可选，且不得点名 codex-full。
    const normalDefault = await tierState(page);
    assert.equal(normalDefault.platform, '', '前置条件：平台应留默认');
    assert.equal(normalDefault.xhighDisabled, false, '普通会话默认平台已配专家档，xhigh 必须可选');
    assert.doesNotMatch(normalDefault.hintText, /未配置专家档/, `普通会话不应出现未配置提示：${normalDefault.hintText}`);

    // 选 xhigh 后切到设计会话（默认 codex-full 无 xhigh）：禁用 + 点名 codex-full + 档位回退。
    await page.locator('#new-session-tier').selectOption('xhigh');
    await page.locator('[data-type-override="design"]').click();
    const designDefault = await tierState(page);
    assert.equal(designDefault.xhighDisabled, true, '设计会话默认平台未配专家档，xhigh 必须禁用');
    assert.equal(designDefault.value, '', '已选 xhigh 必须回退，不得停留在被禁用档位');
    assert.match(designDefault.hintText, /未配置专家档/);
    assert.match(designDefault.hintText, /Codex/, `提示应点名设计会话的实际默认平台，实际：${designDefault.hintText}`);
    assert.doesNotMatch(designDefault.hintText, /Claude/, `提示不得点名另一类型的默认平台，实际：${designDefault.hintText}`);

    // 切回普通会话：xhigh 恢复可选。
    await page.locator('[data-type-override="normal"]').click();
    const backToNormal = await tierState(page);
    assert.equal(backToNormal.xhighDisabled, false);
    assert.doesNotMatch(backToNormal.hintText, /未配置专家档/);
    assert.deepEqual(pageErrors, []);
  }
});
