// 网页与 Mac 桌面插件市场抽屉、billion-context 隐私门禁/设置面板与会话输入框上下文圆环浏览器回归：
// 覆盖 1440x900 与 390x844 两视口、已安装/插件市场双页签、隐私勾选门禁、三级开关、代理降级提示与一键重启、
// 卸载、普通/设计会话上下文圆环四态（绿/橙/红/灰）、调度会话不渲染圆环、双路径手动压缩（native/plugin-fold）、
// 忙碌置灰、未支持宿主诚实提示，以及原有导入/手动添加/NotebookLM/输入框按钮零回归。
import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createSessionPluginService } from '../src/session-plugins.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'console-marketplace-web-'));
const profile = mkdtempSync(path.join(tmpdir(), 'console-marketplace-profile-'));
const repo = path.join(root, 'demo-repo');
const pluginDir = path.join(root, 'plugins', 'billion-context');
mkdirSync(path.join(repo, '.git'), { recursive: true });

const OWNER_SECRET = 'owner-secret-marketplace-never-leak-24680';

function makeFakeInstaller(installCalls) {
  return async ({ pluginDir: dir, binDir, version }) => {
    installCalls.push({ dir, version });
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'billion-context', version: String(version || '0.1.0') }, null, 2));
    mkdirSync(binDir, { recursive: true });
    const bin = path.join(binDir, 'billion-context');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
  };
}

function makeFakeProxyManager() {
  const state = { running: false, start: 0, restart: 0, stop: 0, liveStatus: null, unhealthyReason: null };
  const health = () => {
    if (state.liveStatus) {
      return {
        status: state.liveStatus,
        reason: state.liveStatus === 'healthy' ? null : (state.unhealthyReason || '本机探测超时'),
        checkedAt: new Date().toISOString(),
        port: 39321,
      };
    }
    return {
      status: state.running ? 'healthy' : 'stopped',
      reason: null,
      checkedAt: new Date().toISOString(),
      pid: state.running ? 5252 : null,
      port: 39321,
    };
  };
  return {
    state,
    async start() { state.start += 1; if (!state.liveStatus) state.running = true; return { ok: !state.liveStatus || state.liveStatus === 'healthy', health: health() }; },
    async restart() { state.restart += 1; if (!state.liveStatus) state.running = true; return { ok: !state.liveStatus || state.liveStatus === 'healthy', health: health() }; },
    async stop() { state.stop += 1; state.running = false; return { ok: true }; },
    async checkHealth() { return health(); },
    getHealth() { return health(); },
    getPid() { return state.running ? 5252 : null; },
    getPort() { return 39321; },
    getProxyUrl() { return 'http://127.0.0.1:39321'; },
    isRunning() { return state.running; },
  };
}

const installCalls = [];
const proxyManager = makeFakeProxyManager();
const sessionPlugins = createSessionPluginService({
  root,
  env: { AGENT_AUTOLOOP_HOME: root },
  billionContextInstaller: makeFakeInstaller(installCalls),
  billionContextProxyManager: proxyManager,
  billionContextPluginDir: pluginDir,
});

const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
const snapshot = {
  seq: 1,
  totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
  spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
  cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
};
const hub = await fakeHub((_req, res) => json(res, snapshot));

function makeSession(overrides) {
  return {
    id: 'sess-default',
    kind: 'normal',
    sessionId: 'acp-sess',
    agent: 'Claude Code',
    model: 'claude-sonnet-4-5',
    project: repo,
    cwd: repo,
    title: '普通会话',
    status: 'idle',
    statusText: '待命',
    prompt: '你好',
    messages: [
      { role: 'user', text: '请帮我梳理上下文压缩方案', at: '2026-12-27T10:00:00Z' },
      { role: 'agent', text: '已就绪，可以查看输入框右侧圆环。', at: '2026-12-27T10:00:05Z' },
    ],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-27T10:00:00Z',
    updatedAt: '2026-12-27T10:00:05Z',
    ...overrides,
  };
}

const sessionList = [
  makeSession({
    id: 'sess-sched',
    kind: 'scheduling',
    title: '调度会话（不应渲染上下文圆环）',
    contextUsage: { applicable: false },
  }),
  makeSession({
    id: 'sess-green',
    kind: 'normal',
    title: '绿色占用 · 原生 /compact',
    contextUsage: {
      applicable: true,
      usedTokens: 70000,
      windowTokens: 200000,
      ratio: 0.35,
      percent: 35,
      level: 'green',
      compactMode: 'native',
      compactSupported: true,
    },
  }),
  makeSession({
    id: 'sess-orange',
    kind: 'normal',
    title: '橙色占用 · billion-context 插件折叠',
    contextUsage: {
      applicable: true,
      usedTokens: 136000,
      windowTokens: 200000,
      ratio: 0.68,
      percent: 68,
      level: 'orange',
      compactMode: 'plugin-fold',
      compactSupported: true,
    },
  }),
  makeSession({
    id: 'sess-red-busy',
    kind: 'normal',
    title: '红色占用 · 忙碌中',
    busy: true,
    status: 'running',
    statusText: '运行中',
    contextUsage: {
      applicable: true,
      usedTokens: 176000,
      windowTokens: 200000,
      ratio: 0.88,
      percent: 88,
      level: 'red',
      compactMode: 'plugin-fold',
      compactSupported: true,
    },
  }),
  makeSession({
    id: 'sess-unknown',
    kind: 'normal',
    title: '灰环未知窗口 · 未支持宿主',
    agent: 'WorkBuddy',
    model: 'unknown-custom-model',
    contextUsage: {
      applicable: true,
      usedTokens: 12000,
      windowTokens: null,
      ratio: null,
      percent: null,
      level: 'unknown',
      compactMode: 'unsupported',
      compactSupported: false,
    },
  }),
  makeSession({
    id: 'sess-design',
    kind: 'design',
    title: '设计会话（应渲染上下文圆环）',
    contextUsage: {
      applicable: true,
      usedTokens: 48000,
      windowTokens: 200000,
      ratio: 0.24,
      percent: 24,
      level: 'green',
      compactMode: 'native',
      compactSupported: true,
    },
  }),
];

const compactCalls = [];
const sessions = {
  async list() { return sessionList; },
  async listArchived() { return []; },
  async restoreFromHub() {},
  async compactSession(id) {
    const target = sessionList.find(s => s.id === id);
    if (!target) {
      const err = new Error('会话不存在');
      err.status = 404;
      throw err;
    }
    if (target.kind === 'scheduling') {
      const err = new Error('调度会话不支持手动压缩');
      err.status = 400;
      err.code = 'COMPACT_NOT_APPLICABLE';
      throw err;
    }
    if (target.busy) {
      const err = new Error('会话忙碌');
      err.status = 409;
      err.code = 'SESSION_BUSY';
      throw err;
    }
    const mode = target.contextUsage?.compactMode || 'unsupported';
    if (!target.contextUsage?.compactSupported || mode === 'unsupported') {
      const err = new Error('当前宿主不支持压缩');
      err.status = 400;
      err.code = 'COMPACT_UNSUPPORTED';
      throw err;
    }
    compactCalls.push({ id, mode });
    return { ok: true, id, mode, session: target };
  },
  dispose() {},
};

const consoleServer = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: OWNER_SECRET,
  rulesFile,
  root,
  projectRoots: [root],
  sessionPlugins,
}, sessions);

const url = await listen(consoleServer);

async function selectSession(page, kind, id) {
  await page.locator(`.session-kind-tabs [data-kind="${kind}"]`).click();
  await page.locator(`.session-select[data-id="${id}"]`).click();
  await page.locator(`.session-card[data-session="${id}"]`).waitFor();
}

let context;
try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const pageErrors = [];
  const dialogs = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', dialog => { dialogs.push(dialog.message()); void dialog.accept(); });

  await page.goto(url);
  await page.getByRole('button', { name: /会话管理/ }).click();

  // 1. 调度会话严禁渲染上下文圆环
  await selectSession(page, 'scheduling', 'sess-sched');
  const schedCheck = await page.evaluate(() => ({
    ringCount: document.querySelectorAll('#session-workspace-body [data-context-ring]').length,
    hasSubmit: Boolean(document.querySelector('form[data-action="session-message"] button[type="submit"]')),
  }));
  assert.equal(schedCheck.ringCount, 0, '调度会话绝不能渲染上下文圆环');
  assert.equal(schedCheck.hasSubmit, true, '调度会话发送按钮应保持完整');

  // 2. 设计会话必须渲染上下文圆环
  await selectSession(page, 'design', 'sess-design');
  const designCheck = await page.evaluate(() => {
    const ring = document.querySelector('#session-workspace-body [data-context-ring="sess-design"]');
    return {
      exists: Boolean(ring),
      isGreen: ring?.classList.contains('is-green') || false,
      pct: ring?.querySelector('.context-ring-pct')?.textContent || '',
    };
  });
  assert.equal(designCheck.exists, true, '设计会话必须渲染上下文圆环');
  assert.equal(designCheck.isGreen, true);
  assert.equal(designCheck.pct, '24%');

  // 3. 普通会话四态（绿/橙/红/灰）与双路径手动压缩 + 忙碌置灰 + 未支持宿主诚实提示
  // 3a. 绿环（35%）+ 原生 /compact 路径
  await selectSession(page, 'normal', 'sess-green');
  const composerDraft = '草稿：上下文圆环与双页签回归测试保留草稿';
  await page.locator('form[data-action="session-message"] textarea[name="message"]').fill(composerDraft);

  await page.locator('[data-context-ring="sess-green"] button[data-action="context-ring-toggle"]').click();
  const greenState = await page.evaluate(() => {
    const wrap = document.querySelector('[data-context-ring="sess-green"]');
    const pop = wrap?.querySelector('[data-context-popover="sess-green"]');
    const btn = pop?.querySelector('button[data-action="session-compact"]');
    const form = document.querySelector('form[data-action="session-message"]');
    return {
      isGreen: wrap?.classList.contains('is-green') || false,
      isOpen: wrap?.classList.contains('is-open') || false,
      pct: wrap?.querySelector('.context-ring-pct')?.textContent || '',
      popText: pop?.textContent || '',
      btnDisabled: Boolean(btn?.disabled),
      hasSubmit: Boolean(form?.querySelector('button[type="submit"]')),
      hasPluginTrigger: Boolean(document.querySelector('.session-plugin-trigger')),
    };
  });
  assert.equal(greenState.isGreen, true, '<60% 必须为绿环');
  assert.equal(greenState.isOpen, true);
  assert.equal(greenState.pct, '35%');
  assert.match(greenState.popText, /70,000\s*\/\s*200,000/);
  assert.match(greenState.popText, /原生 \/compact/);
  assert.equal(greenState.btnDisabled, false);
  assert.equal(greenState.hasSubmit, true);
  assert.equal(greenState.hasPluginTrigger, true);

  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.waitForFunction(() => document.querySelector('[data-context-popover="sess-green"]')?.textContent.includes('Context usage'));
  assert.match(await page.locator('[data-context-popover="sess-green"]').textContent(), /Manual compression/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('[data-context-ring="sess-green"] button[data-action="session-compact"]').click();
  await page.waitForFunction(() => document.querySelector('#notice')?.textContent.includes('Manual compression started'));
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  await page.waitForFunction(() => document.body.textContent?.includes('原生 /compact'));
  assert.equal(compactCalls.length, 1);
  assert.deepEqual(compactCalls[0], { id: 'sess-green', mode: 'native' });

  // 验证草稿保留
  const draftPreserved = await page.evaluate(() => document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value || '');
  assert.equal(draftPreserved, composerDraft, '触发手动压缩不应清空输入框草稿');

  // 3b. 橙环（68%）+ billion-context 插件折叠路径
  await selectSession(page, 'normal', 'sess-orange');
  await page.locator('[data-context-ring="sess-orange"] button[data-action="context-ring-toggle"]').click();
  const orangeState = await page.evaluate(() => {
    const wrap = document.querySelector('[data-context-ring="sess-orange"]');
    const pop = wrap?.querySelector('[data-context-popover="sess-orange"]');
    const btn = pop?.querySelector('button[data-action="session-compact"]');
    return {
      isOrange: wrap?.classList.contains('is-orange') || false,
      pct: wrap?.querySelector('.context-ring-pct')?.textContent || '',
      popText: pop?.textContent || '',
      btnDisabled: Boolean(btn?.disabled),
    };
  });
  assert.equal(orangeState.isOrange, true, '60-80% 必须为橙环');
  assert.equal(orangeState.pct, '68%');
  assert.match(orangeState.popText, /billion-context/);
  assert.equal(orangeState.btnDisabled, false);

  await page.locator('[data-context-ring="sess-orange"] button[data-action="session-compact"]').click();
  await page.waitForFunction(() => document.body.textContent?.includes('billion-context 插件折叠'));
  assert.equal(compactCalls.length, 2);
  assert.deepEqual(compactCalls[1], { id: 'sess-orange', mode: 'plugin-fold' });

  // 3c. 红环（88%）+ 忙碌态置灰禁用
  await selectSession(page, 'normal', 'sess-red-busy');
  await page.locator('[data-context-ring="sess-red-busy"] button[data-action="context-ring-toggle"]').click();
  const redState = await page.evaluate(() => {
    const wrap = document.querySelector('[data-context-ring="sess-red-busy"]');
    const btn = wrap?.querySelector('button[data-action="session-compact"]');
    return {
      isRed: wrap?.classList.contains('is-red') || false,
      pct: wrap?.querySelector('.context-ring-pct')?.textContent || '',
      btnDisabled: Boolean(btn?.disabled),
      btnTitle: btn?.title || '',
    };
  });
  assert.equal(redState.isRed, true, '>=80% 必须为红环');
  assert.equal(redState.pct, '88%');
  assert.equal(redState.btnDisabled, true, '会话忙碌时手动压缩按钮必须置灰禁用');
  assert.match(redState.btnTitle, /忙碌/);

  // 3d. 灰环（未知窗口）+ 未支持宿主诚实提示与禁用
  await selectSession(page, 'normal', 'sess-unknown');
  await page.locator('[data-context-ring="sess-unknown"] button[data-action="context-ring-toggle"]').click();
  const unknownState = await page.evaluate(() => {
    const wrap = document.querySelector('[data-context-ring="sess-unknown"]');
    const pop = wrap?.querySelector('[data-context-popover="sess-unknown"]');
    const btn = pop?.querySelector('button[data-action="session-compact"]');
    return {
      isUnknown: wrap?.classList.contains('is-unknown') || false,
      hasPctText: Boolean(wrap?.querySelector('.context-ring-pct')),
      popText: pop?.textContent || '',
      btnDisabled: Boolean(btn?.disabled),
    };
  });
  assert.equal(unknownState.isUnknown, true, '未知模型窗口必须渲染灰环');
  assert.equal(unknownState.hasPctText, false, '未知态不得编造百分比');
  assert.match(unknownState.popText, /尚未映射/);
  assert.match(unknownState.popText, /不支持上下文压缩/);
  assert.equal(unknownState.btnDisabled, true, '未支持宿主必须禁用手动压缩按钮');

  // Esc 关闭弹层
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('[data-context-ring].is-open').length === 0);

  // 4. 插件抽屉「已安装 / 插件市场」双页签 + 原有导入/手动添加/NotebookLM 零回归
  await selectSession(page, 'normal', 'sess-green');
  await page.locator('.session-plugin-trigger').click();
  await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();

  const installedTabCheck = await page.evaluate(() => ({
    installedTabActive: document.querySelector('[data-plugin-tab="installed"]')?.getAttribute('aria-selected'),
    marketplaceTabExists: Boolean(document.querySelector('[data-plugin-tab="marketplace"]')),
    hasImportBtn: Boolean(document.querySelector('[data-plugin-import-open="1"]')),
    hasAddBtn: Boolean(document.querySelector('[data-plugin-add-open="1"]')),
    hasNotebooklmBuiltinRow: Boolean(document.querySelector('[data-builtin-row="notebooklm"]')),
    hasNotebooklmInstalledRow: Boolean(document.querySelector('#session-plugin-pane [data-plugin-id="notebooklm"]')),
  }));
  assert.equal(installedTabCheck.installedTabActive, 'true');
  assert.equal(installedTabCheck.marketplaceTabExists, true);
  assert.equal(installedTabCheck.hasImportBtn, true, '原有「一键导入」入口零回归');
  assert.equal(installedTabCheck.hasAddBtn, true, '原有「手动添加」入口零回归');
  assert.equal(installedTabCheck.hasNotebooklmBuiltinRow, false, '未安装时「已安装」页签不得再渲染 NotebookLM 内置推荐卡');
  assert.equal(installedTabCheck.hasNotebooklmInstalledRow, false, '未安装时「已安装」页签不应出现 NotebookLM 条目');

  // 切到「插件市场」页签
  await page.locator('[data-plugin-tab="marketplace"]').click();
  await page.locator('[data-plugin-billion-context="1"]').waitFor();

  // 5. 隐私确认门禁：勾选前完整展示四项风险告知且安装按钮禁用，勾选后才可安装
  const consentGateBefore = await page.evaluate(() => {
    const bcCard = document.querySelector('[data-plugin-billion-context="1"]');
    const consentItems = Array.from(bcCard?.querySelectorAll('[data-plugin-consent-item]') || []).map(el => el.textContent || '');
    return {
      hasNotebooklmMarket: Boolean(document.querySelector('[data-plugin-marketplace-id="notebooklm"]')),
      hasNotebooklmMarketAddBtn: Boolean(document.querySelector('[data-plugin-marketplace-id="notebooklm"] [data-plugin-builtin-add="notebooklm"]')),
      installedAttr: bcCard?.dataset.installed,
      consentItemsCount: consentItems.length,
      consentText: bcCard?.textContent || '',
      consentChecked: Boolean(document.querySelector('[data-plugin-consent="1"]')?.checked),
      installDisabled: Boolean(document.querySelector('[data-plugin-marketplace-install="1"]')?.disabled),
    };
  });
  assert.equal(consentGateBefore.hasNotebooklmMarket, true, '插件市场应包含 NotebookLM 官方条目');
  assert.equal(consentGateBefore.hasNotebooklmMarketAddBtn, true, '插件市场 NotebookLM 条目应提供添加并配置入口');
  assert.equal(consentGateBefore.installedAttr, '0');
  assert.equal(consentGateBefore.consentItemsCount, 4, '勾选前应完整展示四项风险告知');
  assert.match(consentGateBefore.consentText, /明文缓存/, '同意文案必须告知本机明文缓存');
  assert.match(consentGateBefore.consentText, /强制关闭上游自动更新/, '同意文案必须告知强制关闭上游自动更新');
  assert.match(consentGateBefore.consentText, /不覆盖本机已有/, '同意文案必须告知专用隔离目录不覆盖本机已有命令');
  assert.match(consentGateBefore.consentText, /缓存复用/, '同意文案必须告知压缩会打断缓存复用');
  assert.match(consentGateBefore.consentText, /短会话未必省额度/, '同意文案必须告知短会话未必省额度');
  assert.match(consentGateBefore.consentText, /回退.*直连|自动回退直连/, '同意文案必须告知代理异常自动回退直连');
  assert.equal(consentGateBefore.consentChecked, false);
  assert.equal(consentGateBefore.installDisabled, true, '未勾选隐私同意必须禁用安装按钮');

  await page.click('#lang-switch [data-lang="en"]');
  const englishDisclosure = await page.locator('[data-plugin-billion-context="1"]').textContent();
  assert.match(englishDisclosure, /Plaintext cache/);
  assert.match(englishDisclosure, /automatic updates/);
  assert.match(englishDisclosure, /cache reuse/);
  assert.match(englishDisclosure, /direct connection/);
  assert.match(englishDisclosure, /Recommended/);
  assert.match(englishDisclosure, /Install and start proxy/);
  assert.equal(await page.locator('[data-plugin-marketplace-install="1"]').isDisabled(), true);
  await page.click('#lang-switch [data-lang="zh"]');

  await page.locator('[data-plugin-consent="1"]').check();
  const consentGateAfter = await page.evaluate(() => ({
    consentChecked: Boolean(document.querySelector('[data-plugin-consent="1"]')?.checked),
    installDisabled: Boolean(document.querySelector('[data-plugin-marketplace-install="1"]')?.disabled),
  }));
  assert.equal(consentGateAfter.consentChecked, true);
  assert.equal(consentGateAfter.installDisabled, false, '勾选隐私同意后安装按钮应启用');

  // 安装 billion-context
  await page.locator('[data-plugin-marketplace-install="1"]').click();
  await page.locator('[data-plugin-billion-context="1"][data-installed="1"]').waitFor();
  assert.equal(installCalls.length, 1, '应通过真实接口完成隔离目录安装');
  assert.equal(proxyManager.state.start >= 1, true, '安装后应默认启动本机代理');

  // 6. 设置面板 + 三级开关（enabled / applyToUserSessions / applyToBackgroundTasks）
  await page.locator('[data-plugin-billion-context-settings="1"]').click();
  await page.locator('#billion-context-settings[open]').waitFor();

  const initialSettings = await page.evaluate(() => {
    const dialog = document.getElementById('billion-context-settings');
    return {
      text: dialog?.textContent || '',
      enabled: Boolean(dialog?.querySelector('[data-plugin-setting="enabled"]')?.checked),
      userSessions: Boolean(dialog?.querySelector('[data-plugin-setting="applyToUserSessions"]')?.checked),
      backgroundTasks: Boolean(dialog?.querySelector('[data-plugin-setting="applyToBackgroundTasks"]')?.checked),
      hasDegradedAlert: Boolean(dialog?.querySelector('.dialog-conflict[role="alert"]')),
    };
  });
  assert.equal(initialSettings.enabled, true);
  assert.equal(initialSettings.userSessions, true);
  assert.equal(initialSettings.backgroundTasks, true);
  assert.equal(initialSettings.hasDegradedAlert, false, '健康态不应误报降级提示');
  assert.match(initialSettings.text, /健康（运行中）/);
  assert.match(initialSettings.text, /未支持宿主自动直连/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('#billion-context-settings').textContent(), /Manual conversations/);
  assert.match(await page.locator('#billion-context-settings').textContent(), /Healthy/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 逐级切换三级开关并验证弹窗实时同步
  await page.locator('#billion-context-settings [data-plugin-setting="applyToBackgroundTasks"]').uncheck();
  await page.waitForFunction(() => document.querySelector('#billion-context-settings [data-plugin-setting="applyToBackgroundTasks"]')?.checked === false);

  await page.locator('#billion-context-settings [data-plugin-setting="applyToUserSessions"]').uncheck();
  await page.waitForFunction(() => document.querySelector('#billion-context-settings [data-plugin-setting="applyToUserSessions"]')?.checked === false);

  await page.locator('#billion-context-settings [data-plugin-setting="enabled"]').uncheck();
  await page.waitForFunction(() => {
    const d = document.getElementById('billion-context-settings');
    return d?.querySelector('[data-plugin-setting="enabled"]')?.checked === false && d?.textContent?.includes('压缩代理已停用');
  });

  // 重新开启总开关
  await page.locator('#billion-context-settings [data-plugin-setting="enabled"]').check();
  await page.waitForFunction(() => {
    const d = document.getElementById('billion-context-settings');
    return d?.querySelector('[data-plugin-setting="enabled"]')?.checked === true && d?.textContent?.includes('压缩代理已启用');
  });

  // 7. 代理异常降级提示 + 一键重启恢复
  await page.locator('#billion-context-settings button[aria-label="关闭"]').click();
  proxyManager.state.liveStatus = 'degraded';
  proxyManager.state.unhealthyReason = '127.0.0.1 探测超时';
  await page.locator('[data-plugin-tab="installed"]').click();
  await page.locator('[data-plugin-billion-context="1"][data-installed="1"]').waitFor();
  await page.locator('[data-plugin-billion-context-settings="1"]').click();
  await page.locator('#billion-context-settings[open]').waitFor();
  await page.locator('#billion-context-settings [data-plugin-setting="applyToUserSessions"]').check();
  await page.waitForFunction(() => Boolean(document.querySelector('#billion-context-settings .dialog-conflict[role="alert"]')));

  const degradedCheck = await page.evaluate(() => {
    const alert = document.querySelector('#billion-context-settings .dialog-conflict[role="alert"]');
    return {
      text: alert?.textContent || '',
      hasRestartBtn: Boolean(alert?.querySelector('[data-plugin-restart-proxy="1"]')),
    };
  });
  assert.match(degradedCheck.text, /代理异常·已自动跳过直连/);
  assert.equal(degradedCheck.hasRestartBtn, true, '降级态必须提供一键重启按钮');

  // 恢复代理健康后点击一键重启
  proxyManager.state.liveStatus = null;
  await page.locator('#billion-context-settings [data-plugin-restart-proxy="1"]').click();
  await page.waitForFunction(() => {
    const d = document.getElementById('billion-context-settings');
    return !d?.querySelector('.dialog-conflict[role="alert"]') && d?.textContent?.includes('健康（运行中）');
  });
  assert.equal(proxyManager.state.restart >= 1, true, '一键重启应调用代理管理器 restart');

  // 8. 1440x900 与 390x844 两视口布局无横向溢出且无密钥泄漏
  await page.locator('#billion-context-settings button[aria-label="关闭"]').click();
  await page.locator('[data-plugin-tab="marketplace"]').click();
  await page.locator('[data-context-ring="sess-green"] button[data-action="context-ring-toggle"]').click();

  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(secret => {
      const pop = document.querySelector('[data-context-ring="sess-green"] [data-context-popover="sess-green"]');
      const popRect = pop?.getBoundingClientRect();
      const tabRect = document.querySelector('[data-plugin-tab="marketplace"]')?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
        popVisible: Boolean(popRect && popRect.width > 120 && popRect.right <= window.innerWidth + 4),
        tabVisible: Boolean(tabRect && tabRect.width > 40 && tabRect.height >= 24),
        secretLeaked: document.documentElement.innerHTML.includes(secret),
      };
    }, OWNER_SECRET);
    assert.equal(layout.overflowX, false, `${width}x${height} 不应出现横向溢出`);
    assert.equal(layout.popVisible, true, `${width}x${height} 上下文弹层应可见且不超出视口`);
    assert.equal(layout.tabVisible, true, `${width}x${height} 双页签应正常显示`);
    assert.equal(layout.secretLeaked, false, 'DOM 严禁泄漏 ownerKey');
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.keyboard.press('Escape');

  // 9. 卸载 billion-context：恢复未安装态且隐私确认复位
  await page.locator('[data-plugin-billion-context-settings="1"]').click();
  await page.locator('#billion-context-settings[open]').waitFor();
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('#billion-context-settings [data-plugin-uninstall="1"]').click();
  assert.match(dialogs.at(-1), /Uninstall billion-context/);
  await page.locator('[data-plugin-billion-context="1"][data-installed="0"]').waitFor();
  const afterUninstall = await page.evaluate(() => ({
    installDisabled: Boolean(document.querySelector('[data-plugin-marketplace-install="1"]')?.disabled),
    consentChecked: Boolean(document.querySelector('[data-plugin-consent="1"]')?.checked),
  }));
  assert.equal(afterUninstall.consentChecked, false, '卸载后隐私确认应复位');
  assert.equal(afterUninstall.installDisabled, true, '卸载后未重勾隐私确认时安装按钮必须再次禁用');

  assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join('; ')}`);
  console.log('browser-plugin-marketplace-web.spec.mjs: ALL PASSED');
} finally {
  if (context) await context.close();
  await close(consoleServer);
  await close(hub.server);
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
