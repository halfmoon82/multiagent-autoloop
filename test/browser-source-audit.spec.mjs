import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// #1009：源码体检批准撞设计门禁时网页（1440x900 / 402x874）与手机 App（/mobile/ 402x874）交互回归：
// 覆盖其他错误不出按钮、DESIGN_BASELINE_MISSING 渲染提示块与双按钮、创建失败如实提示可重试、
// 创建中防重复点击、创建成功以 kind=design 与体检项目/预填提示词新建并跳转、以及「暂不改动」归档。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore } from '../src/dag-run.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { optKey } from '../src/opt-chain.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  const git = (...args) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'init');
}

const root = mkdtempSync(path.resolve('.browser-source-audit-data-'));
const profile = mkdtempSync(path.resolve('.browser-source-audit-profile-'));
const repo = path.join(root, 'demo-ui-project');
initGitRepo(repo);

const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({
  sources: { local: { name: '本机' } },
  agents: { codex: { name: 'Codex', use: 'codex' } },
  rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
}));

const snapshot = {
  seq: 1,
  totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
  spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
  cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
};
const hub = await fakeHub((_req, res) => json(res, snapshot));

const createdSessions = [];
const liveSessions = [];
let nextStartBehavior = null;

const sessions = {
  async list() { return liveSessions; },
  async listArchived() { return []; },
  async start({ kind, prompt, project, platform }) {
    createdSessions.push({ kind, prompt, project, platform });
    if (typeof nextStartBehavior === 'function') {
      const fn = nextStartBehavior;
      nextStartBehavior = null;
      return await fn({ kind, prompt, project, platform });
    }
    const id = `sess-design-${createdSessions.length}`;
    const view = {
      id,
      kind,
      sessionId: `acp-${id}`,
      agent: 'Codex',
      model: 'gpt-large',
      project,
      cwd: project,
      title: `设计会话 ${createdSessions.length}`,
      status: 'idle',
      statusText: '待命',
      planApproved: false,
      prompt,
      messages: [{ role: 'user', text: prompt, at: '2026-12-15T05:00:00Z' }],
      liveText: '',
      busy: false,
      queued: [],
      queuedCount: 0,
      pendingPermissions: [],
      decisions: [],
      decisionRejects: [],
      createdAt: '2026-12-15T05:00:00Z',
      updatedAt: '2026-12-15T05:00:00Z',
    };
    liveSessions.unshift(view);
    return view;
  },
  async send(_id, text) { return { ok: true, text }; },
  async restoreFromHub() {},
  dispose() {},
};

const events = [];
const runs = new Map();
const sweeper = createOptChainSweeper({
  root,
  readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  snapshot: async () => 'clean-hash',
  postEvent: async event => { events.push(event); return { event: events.length }; },
  readEvent: async id => ({ runs: runs.get(id) || [] }),
  wake: async () => {},
});

const dagService = createDagService({ root, store: createRunStore({ directory: path.join(root, 'dag-runs') }), log() {} });
const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const qr = deviceAuth.createBinding();

const server = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: 'owner-secret-test',
  root,
  rulesFile,
  projectRoots: [root],
  dagService,
  deviceAuth,
  optChainSweeper: sweeper,
  optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
}, sessions);

const baseUrl = await listen(server);

async function createUiAuditCard(findings) {
  const startRes = await fetch(`${baseUrl}/api/source-audits`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ project: repo, directions: ['perf'], note: '界面优化体检' }),
  });
  assert.equal(startRes.status, 201);
  const started = await startRes.json();
  const summaries = [
    '发现界面高价值优化项',
    'OPT-VERDICT: CONVERGED\n存活',
    `OPT-AUDIT-STATUS: FINDINGS\n\`\`\`opt-audit-findings\n${JSON.stringify({ rejectedCount: 0, findings })}\n\`\`\``,
  ];
  for (const summary of summaries) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }
  return started.audit.id;
}

let context;
try {
  const webAuditId = await createUiAuditCard([
    {
      title: '拆分会话归档摘要和按需转录 /Users/alice/secret Bearer tok_secret_123',
      benefit: '减少首屏拉取',
      risk: '低',
      files: ['public/app.mjs', 'public/views.mjs'],
    },
  ]);

  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto(baseUrl);
  await page.waitForFunction(() => Number(document.getElementById('card-count')?.textContent || '0') >= 1);
  await page.locator('.nav-item[data-view="cards"]').click();
  await page.locator(`.source-audit-approval-card[data-source-audit-card="${webAuditId}"]`).waitFor();

  // 1. Other error (500) must NOT render design gate block or "创建设计会话" button
  await page.route(`**/api/source-audits/${webAuditId}/decision`, async route => {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '后端暂不可用' }) });
  }, { times: 1 });
  await page.locator(`[data-source-audit-card="${webAuditId}"] [data-action="source-audit-approve"]`).click();
  await page.waitForFunction(() => (document.getElementById('notice')?.textContent || '').includes('后端暂不可用'));
  const afterOtherErr = await page.evaluate(id => {
    const card = document.querySelector(`[data-source-audit-card="${id}"]`);
    return {
      hasGate: Boolean(card?.querySelector('[data-design-gate]')),
      text: card?.textContent || '',
    };
  }, webAuditId);
  assert.equal(afterOtherErr.hasGate, false, '非 DESIGN_BASELINE_MISSING 错误不得渲染设计门禁按钮块');
  assert.doesNotMatch(afterOtherErr.text, /创建设计会话/);

  // 2. Real DESIGN_BASELINE_MISSING renders gate block with files + 「创建设计会话」+「暂不改动」
  await page.locator(`[data-source-audit-card="${webAuditId}"] [data-action="source-audit-approve"]`).click();
  await page.locator(`[data-source-audit-card="${webAuditId}"] [data-design-gate="${webAuditId}"]`).waitFor();
  const gateBlocked = await page.evaluate(id => {
    const gate = document.querySelector(`[data-design-gate="${id}"]`);
    const createBtn = gate?.querySelector('[data-action="source-audit-design-session"]');
    const dismissBtn = gate?.querySelector('[data-action="source-audit-dismiss"]');
    return {
      state: gate?.dataset.designGateState,
      text: gate?.textContent || '',
      createText: createBtn?.textContent?.trim() || '',
      dismissText: dismissBtn?.textContent?.trim() || '',
      createDisabled: createBtn?.disabled,
    };
  }, webAuditId);
  assert.equal(gateBlocked.state, 'gate-blocked');
  assert.match(gateBlocked.text, /这次优化要改界面，需要先确认设计样稿/);
  assert.match(gateBlocked.text, /public\/app\.mjs/);
  assert.match(gateBlocked.text, /public\/views\.mjs/);
  assert.equal(gateBlocked.createText, '创建设计会话');
  assert.equal(gateBlocked.dismissText, '暂不改动');
  assert.equal(gateBlocked.createDisabled, false);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.waitForFunction(id => document.querySelector(`[data-design-gate="${id}"]`)?.textContent.includes('Confirm the design first'), webAuditId);
  assert.match(await page.locator(`[data-design-gate="${webAuditId}"]`).textContent(), /public\/app\.mjs/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 3. Create failure -> shows truthful error and stays retryable
  nextStartBehavior = async () => {
    throw new SchedulingSessionError('已达同时会话上限，请先收起一个会话再试。', 409);
  };
  await page.locator(`[data-design-gate="${webAuditId}"] [data-action="source-audit-design-session"]`).click();
  await page.waitForFunction(id => document.querySelector(`[data-design-gate="${id}"]`)?.dataset.designGateState === 'create-failed', webAuditId);
  const failedState = await page.evaluate(id => {
    const gate = document.querySelector(`[data-design-gate="${id}"]`);
    const createBtn = gate?.querySelector('[data-action="source-audit-design-session"]');
    return {
      errText: gate?.querySelector('[data-design-gate-error]')?.textContent || '',
      disabled: createBtn?.disabled,
      createText: createBtn?.textContent?.trim() || '',
    };
  }, webAuditId);
  assert.match(failedState.errText, /设计会话没建成/);
  assert.match(failedState.errText, /已达同时会话上限/);
  assert.equal(failedState.disabled, false);
  assert.equal(failedState.createText, '创建设计会话');

  // 4. Creating busy state (防重复点击) -> created jump to new design session with prefilled prompt
  let releaseCreate;
  const createHold = new Promise(resolve => { releaseCreate = resolve; });
  const callsBeforeCreate = createdSessions.length;
  nextStartBehavior = async ({ kind, prompt, project }) => {
    await createHold;
    const id = 'sess-design-web-ok';
    const view = {
      id, kind, sessionId: `acp-${id}`, agent: 'Codex', model: 'gpt-large',
      project, cwd: project, title: '源码体检界面改动样稿确认',
      status: 'idle', statusText: '待命', planApproved: false, prompt,
      messages: [{ role: 'user', text: prompt, at: '2026-12-15T05:01:00Z' }],
      liveText: '', busy: false, queued: [], queuedCount: 0,
      pendingPermissions: [], decisions: [], decisionRejects: [],
      createdAt: '2026-12-15T05:01:00Z', updatedAt: '2026-12-15T05:01:00Z',
    };
    liveSessions.unshift(view);
    return view;
  };
  await page.locator(`[data-design-gate="${webAuditId}"] [data-action="source-audit-design-session"]`).click();
  await page.waitForFunction(id => document.querySelector(`[data-design-gate="${id}"]`)?.dataset.designGateState === 'creating', webAuditId);
  const creatingState = await page.evaluate(id => {
    const gate = document.querySelector(`[data-design-gate="${id}"]`);
    const btn = gate?.querySelector('[data-action="source-audit-design-session"]');
    btn?.click();
    return { text: btn?.textContent?.trim() || '', disabled: btn?.disabled };
  }, webAuditId);
  assert.equal(creatingState.text, '正在创建设计会话…');
  assert.equal(creatingState.disabled, true);
  assert.equal(createdSessions.length, callsBeforeCreate + 1, '创建中点击不得重复发请求');

  releaseCreate();
  await page.locator('.session-card[data-session="sess-design-web-ok"]').waitFor();
  const webCreatedReq = createdSessions.at(-1);
  assert.equal(webCreatedReq.kind, 'design');
  assert.equal(webCreatedReq.project, repo);
  assert.match(webCreatedReq.prompt, new RegExp(webAuditId));
  assert.match(webCreatedReq.prompt, /public\/app\.mjs/);
  assert.doesNotMatch(webCreatedReq.prompt, /\/Users\/alice|tok_secret_123/);

  const jumpedWeb = await page.evaluate(() => ({
    sessionsVisible: !document.getElementById('view-sessions')?.hidden,
    chatText: document.querySelector('.session-card[data-session="sess-design-web-ok"]')?.textContent || '',
  }));
  assert.equal(jumpedWeb.sessionsVisible, true, '创建成功后应直接跳转到设计会话页');
  assert.match(jumpedWeb.chatText, /public\/app\.mjs/);

  // 5. 「暂不改动」button in gate block dismisses the card
  const dismissAuditId = await createUiAuditCard([
    { title: '调整按钮间距', benefit: '视觉对齐', risk: '低', files: ['public/styles.css'] },
  ]);
  await page.locator('.nav-item[data-view="cards"]').click();
  await page.locator('#refresh').click();
  await page.locator(`[data-source-audit-card="${dismissAuditId}"]`).waitFor();
  await page.locator(`[data-source-audit-card="${dismissAuditId}"] [data-action="source-audit-approve"]`).click();
  await page.locator(`[data-design-gate="${dismissAuditId}"]`).waitFor();
  // Check 1440x900 & 402x874 no horizontal overflow with gate visible
  for (const [width, height] of [[1440, 900], [402, 874]]) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(overflow, false, `网页 ${width}x${height} 显示设计门禁提示块时不应横向溢出`);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.locator(`[data-design-gate="${dismissAuditId}"] [data-action="source-audit-dismiss"]`).click();
  await page.waitForFunction(id => !document.querySelector(`[data-source-audit-card="${id}"]`), dismissAuditId);

  // 6. Mobile App (/mobile/, 402x874)
  const mobileAuditId = await createUiAuditCard([
    {
      title: '移动端卡片摘要精简 /Users/bob/private sk-mobile1234567890abcd',
      benefit: '减少滚动',
      risk: '低',
      files: ['mobile/app/www/pages/core.mjs'],
    },
  ]);

  const mobilePage = await context.newPage();
  mobilePage.on('pageerror', error => pageErrors.push(`mobile: ${error.message}`));
  await mobilePage.setViewportSize({ width: 402, height: 874 });
  await mobilePage.addInitScript(() => {
    let stored = null;
    window.AutoloopNotify = {
      notify() {}, setBadge() {}, takeLaunchRoute() { return ''; },
      clearNotifications() {}, pruneNotifications() {},
    };
    window.AutoloopSecureStorage = {
      async get() { return stored; },
      async set(value) { stored = value; },
      async remove() { stored = null; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await mobilePage.goto(`${baseUrl}/mobile/`);
  await mobilePage.locator('#bind-payload').fill(await officialMobilePayload(mobilePage, qr.qrPayload));
  await mobilePage.locator('#bind-submit').click();
  await mobilePage.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await mobilePage.locator('#unlock').click();
  await mobilePage.locator('#app-main').waitFor({ state: 'visible' });
  await mobilePage.waitForFunction(() => document.querySelector('#connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  await mobilePage.locator('[data-tab="todos"]').click();
  await mobilePage.locator(`[data-source-audit-card="${mobileAuditId}"]`).waitFor();

  // 6a. Non-DESIGN_BASELINE_MISSING error on mobile must NOT show gate buttons
  await mobilePage.route(`**/api/mobile/source-audits/${mobileAuditId}/decision`, async route => {
    await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '网络波动请重试' }) });
  }, { times: 1 });
  await mobilePage.locator(`[data-source-audit-card="${mobileAuditId}"] [data-source-audit-action="approve"]`).click();
  await mobilePage.waitForFunction(id => (document.querySelector(`[data-source-audit-card="${id}"]`)?.textContent || '').includes('网络波动请重试'), mobileAuditId);
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileOtherErr = await mobilePage.evaluate(id => {
    const card = document.querySelector(`[data-source-audit-card="${id}"]`);
    return { hasGate: Boolean(card?.querySelector('[data-design-gate]')), text: card?.textContent || '' };
  }, mobileAuditId);
  assert.equal(mobileOtherErr.hasGate, false, '移动端其他错误不得渲染设计门禁按钮块');
  assert.doesNotMatch(mobileOtherErr.text, /创建设计会话/);

  // 6b. Real DESIGN_BASELINE_MISSING on mobile renders gate block + buttons
  await mobilePage.locator(`[data-source-audit-card="${mobileAuditId}"] [data-source-audit-action="approve"]`).click();
  await mobilePage.locator(`[data-source-audit-card="${mobileAuditId}"] [data-design-gate="${mobileAuditId}"]`).waitFor();
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileOverflow = await mobilePage.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
  assert.equal(mobileOverflow, false, '移动端 402x874 显示设计门禁提示块时不应横向溢出');

  // 6c. Mobile create failure -> truthful error, retryable
  nextStartBehavior = async () => {
    throw new SchedulingSessionError('已达同时会话上限', 409);
  };
  await mobilePage.locator(`[data-design-gate="${mobileAuditId}"] [data-design-gate-action="create"]`).click();
  await mobilePage.waitForFunction(id => document.querySelector(`[data-design-gate="${id}"]`)?.dataset.designGateState === 'create-failed', mobileAuditId);
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileFailed = await mobilePage.evaluate(id => ({
    errText: document.querySelector(`[data-design-gate="${id}"] [data-design-gate-error]`)?.textContent || '',
    disabled: document.querySelector(`[data-design-gate="${id}"] [data-design-gate-action="create"]`)?.disabled,
  }), mobileAuditId);
  assert.match(mobileFailed.errText, /设计会话没建成/);
  assert.match(mobileFailed.errText, /已达同时会话上限/);
  assert.equal(mobileFailed.disabled, false);

  // 6d. Mobile create busy + success jump to new design session
  let releaseMobileCreate;
  const mobileCreateHold = new Promise(resolve => { releaseMobileCreate = resolve; });
  const mobileCallsBefore = createdSessions.length;
  nextStartBehavior = async ({ kind, prompt, project }) => {
    await mobileCreateHold;
    const id = 'sess-design-mobile-ok';
    const view = {
      id, kind, sessionId: `acp-${id}`, agent: 'Codex', model: 'gpt-large',
      project, cwd: project, title: '移动端界面样稿确认',
      status: 'idle', statusText: '待命', planApproved: false, prompt,
      messages: [{ role: 'user', text: prompt, at: '2026-12-15T05:02:00Z' }],
      liveText: '', busy: false, queued: [], queuedCount: 0,
      pendingPermissions: [], decisions: [], decisionRejects: [],
      createdAt: '2026-12-15T05:02:00Z', updatedAt: '2026-12-15T05:02:00Z',
    };
    liveSessions.unshift(view);
    return view;
  };
  await mobilePage.locator(`[data-design-gate="${mobileAuditId}"] [data-design-gate-action="create"]`).click();
  await mobilePage.waitForFunction(id => document.querySelector(`[data-design-gate="${id}"]`)?.dataset.designGateState === 'creating', mobileAuditId);
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileCreating = await mobilePage.evaluate(id => {
    const btn = document.querySelector(`[data-design-gate="${id}"] [data-design-gate-action="create"]`);
    btn?.click();
    return { text: btn?.textContent?.trim() || '', disabled: btn?.disabled };
  }, mobileAuditId);
  assert.equal(mobileCreating.text, '正在创建设计会话…');
  assert.equal(mobileCreating.disabled, true);
  assert.equal(createdSessions.length, mobileCallsBefore + 1, '移动端创建中点击不得重复发请求');

  releaseMobileCreate();
  await mobilePage.waitForFunction(() => document.getElementById('app-main')?.dataset.activeTab === 'sessions');
  await mobilePage.waitForFunction(() => (document.getElementById('page-sessions')?.textContent || '').includes('mobile/app/www/pages/core.mjs'));
  const mobileCreatedReq = createdSessions.at(-1);
  assert.equal(mobileCreatedReq.kind, 'design');
  assert.equal(mobileCreatedReq.project, repo);
  assert.match(mobileCreatedReq.prompt, new RegExp(mobileAuditId));
  assert.match(mobileCreatedReq.prompt, /mobile\/app\/www\/pages\/core\.mjs/);
  assert.doesNotMatch(mobileCreatedReq.prompt, /\/Users\/bob|sk-mobile1234567890abcd/);

  await mobilePage.close();
  assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join('; ')}`);
  console.log('browser-source-audit.spec.mjs: ALL PASSED');
} finally {
  if (context) await context.close();
  await close(server);
  await close(hub.server);
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
