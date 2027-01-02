import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// #1010：设计会话放行后同位「派发调度会话」网页（1440x900）与手机 App（/mobile/ 402x874）五态交互回归：
// 覆盖两按钮同位不并存、放行前后切换、灰（未确认+原因）/绿（已确认）/派发中（防重）/失败（红提示+恢复绿）/已派发（置灰+打开调度会话跳转）。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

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

function writePlan(repo, planId, { status = 'draft', extra = '' } = {}) {
  const dir = path.join(repo, 'docs', 'dag-plans');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title: `演示计划 ${planId}`,
    status,
    nodes: [
      {
        id: 'node-a',
        title: '核心改动',
        depends_on: [],
        contract: {
          input: '输入',
          output: `输出${extra}`,
          error_behavior: '报错',
          acceptance_example: 'npm test',
          files: ['src/demo.mjs'],
        },
      },
    ],
  }, null, 2));
}

const root = mkdtempSync(path.resolve('.browser-design-dispatch-data-'));
const profile = mkdtempSync(path.resolve('.browser-design-dispatch-profile-'));
const repo = path.join(root, 'demo-project');
initGitRepo(repo);

const webPlanId = '2026-12-15-web-dispatch';
const mobilePlanId = '2026-12-15-mobile-dispatch';
writePlan(repo, webPlanId, { status: 'draft' });
writePlan(repo, mobilePlanId, { status: 'draft' });

const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({
  sources: { local: { name: '本机' } },
  agents: { codex: { name: 'Codex', use: 'codex' } },
  rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
}));

const hub = await fakeHub((_req, res) => json(res, {
  seq: 1,
  totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
  spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
  cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
}));

const liveSessions = [
  {
    id: 'sess-design-web',
    kind: 'design',
    sessionId: 'acp-design-web',
    agent: 'Codex ACP',
    model: 'gpt-large',
    project: repo,
    cwd: repo,
    title: '网页端一键派发设计',
    status: 'idle',
    statusText: '待命',
    planApproved: false,
    prompt: '设计一键派发',
    messages: [{ role: 'agent', text: `计划路径 docs/dag-plans/${webPlanId}.json`, at: '2026-12-15T05:00:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-15T05:00:00Z',
    updatedAt: '2026-12-15T05:01:00Z',
  },
  {
    id: 'sess-design-mobile',
    kind: 'design',
    sessionId: 'acp-design-mobile',
    agent: 'Codex ACP',
    model: 'gpt-large',
    project: repo,
    cwd: repo,
    title: '移动端一键派发设计',
    status: 'idle',
    statusText: '待命',
    planApproved: false,
    prompt: '移动端设计',
    messages: [{ role: 'agent', text: `计划路径 docs/dag-plans/${mobilePlanId}.json`, at: '2026-12-15T05:00:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-15T05:00:00Z',
    updatedAt: '2026-12-15T05:02:00Z',
  },
  {
    id: 'sess-sched-main',
    kind: 'scheduling',
    sessionId: 'acp-sched-main',
    agent: 'Codex ACP',
    model: 'gpt-large',
    project: repo,
    cwd: repo,
    title: 'demo-project 调度',
    status: 'idle',
    statusText: '待命',
    planApproved: false,
    prompt: '调度会话',
    messages: [],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-15T04:50:00Z',
    updatedAt: '2026-12-15T05:00:00Z',
  },
];

let sendCalls = 0;
let nextSendBehavior = null;

const sessions = {
  async list() { return liveSessions; },
  async listArchived() { return []; },
  async approvePlan(id) {
    const target = liveSessions.find(item => item.id === id);
    if (!target) throw new SchedulingSessionError('会话不存在', { status: 404 });
    target.planApproved = true;
    return target;
  },
  async send(id, text) {
    sendCalls += 1;
    if (typeof nextSendBehavior === 'function') {
      const fn = nextSendBehavior;
      nextSendBehavior = null;
      return await fn({ id, text });
    }
    const target = liveSessions.find(item => item.id === id);
    if (!target) throw new SchedulingSessionError('会话不存在', { status: 404 });
    target.messages.push({ role: 'user', text, at: new Date().toISOString() });
    return target;
  },
  async start({ kind, project, prompt }) {
    const view = {
      id: `sess-created-${liveSessions.length + 1}`,
      kind,
      sessionId: `acp-created-${liveSessions.length + 1}`,
      agent: 'Codex ACP',
      model: 'gpt-large',
      project,
      cwd: project,
      title: '新建调度会话',
      status: 'idle',
      statusText: '待命',
      planApproved: false,
      prompt,
      messages: [{ role: 'user', text: prompt, at: new Date().toISOString() }],
      liveText: '',
      busy: false,
      queued: [],
      queuedCount: 0,
      pendingPermissions: [],
      decisions: [],
      decisionRejects: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    liveSessions.unshift(view);
    return view;
  },
  async restoreFromHub() {},
  dispose() {},
};

const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const qr = deviceAuth.createBinding();

const server = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: 'owner-secret-test',
  root,
  rulesFile,
  projectRoots: [root],
  deviceAuth,
  optEnvironment: () => ({ platforms: [], settings: {}, detours: [] }),
}, sessions);

const baseUrl = await listen(server);
let context;

try {
  context = await chromium.launchPersistentContext(profile, {
    channel: 'chrome',
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  const pageErrors = [];

  // ============ 1. Web Console (1440x900) ============
  const page = await context.newPage();
  page.on('pageerror', err => pageErrors.push(err.message));
  page.on('dialog', dialog => dialog.accept());

  await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.locator('.session-kind-tabs [data-kind="design"]').click();
  await page.locator('#session-items [data-action="select-session"][data-id="sess-design-web"]').click();
  await page.locator('.session-card[data-session="sess-design-web"]').waitFor();

  // State 1: approve-plan only, no dispatch-plan
  const beforeApprove = await page.evaluate(() => {
    const bar = document.querySelector('.session-card[data-session="sess-design-web"] .session-action-bar-buttons');
    return {
      actions: [...(bar?.querySelectorAll('button') || [])].map(b => b.dataset.action),
      approveText: bar?.querySelector('[data-action="approve-plan"]')?.textContent?.trim(),
    };
  });
  assert.ok(beforeApprove.actions.includes('approve-plan'));
  assert.ok(!beforeApprove.actions.includes('dispatch-plan'), '未放行时不应出现派发按钮');
  assert.equal(beforeApprove.approveText, '确认计划 · 放行落盘');

  // Approve while plan is still draft -> same slot switches to grey dispatch-plan
  await page.locator('.session-card[data-session="sess-design-web"] [data-action="approve-plan"]').click();
  await page.waitForFunction(() => Boolean(document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]')));

  const grayState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-web"]');
    const bar = card?.querySelector('.session-action-bar-buttons');
    const btn = bar?.querySelector('[data-action="dispatch-plan"]');
    return {
      actions: [...(bar?.querySelectorAll('button') || [])].map(b => b.dataset.action),
      text: btn?.textContent?.trim(),
      disabled: btn?.disabled,
      state: btn?.dataset.dispatchState,
      color: btn?.dataset.dispatchColor,
      banner: card?.querySelector('[data-dispatch-banner="sess-design-web"]')?.textContent?.trim() || '',
    };
  });
  assert.ok(!grayState.actions.includes('approve-plan'), '放行后确认计划按钮必须消失');
  assert.ok(grayState.actions.includes('dispatch-plan'));
  assert.equal(grayState.text, '派发调度会话');
  assert.equal(grayState.disabled, true);
  assert.equal(grayState.state, 'dispatch-gray');
  assert.equal(grayState.color, 'grey');
  assert.match(grayState.banner, /^还不能派发：/);

  // Confirm plan -> turns green
  writePlan(repo, webPlanId, { status: 'confirmed' });
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatch-green');

  const greenState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-web"]');
    const btn = card?.querySelector('[data-action="dispatch-plan"]');
    return {
      disabled: btn?.disabled,
      color: btn?.dataset.dispatchColor,
      text: btn?.textContent?.trim(),
      banner: card?.querySelector('[data-dispatch-banner="sess-design-web"]')?.textContent?.trim() || '',
    };
  });
  assert.equal(greenState.disabled, false);
  assert.equal(greenState.color, 'green');
  assert.equal(greenState.text, '派发调度会话');
  assert.match(greenState.banner, /调度会话/);

  // Failure -> red banner + button recovers green
  nextSendBehavior = async () => { throw new SchedulingSessionError('临时投递故障，请重试', { status: 502 }); };
  await page.locator('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]').click();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatch-failed');

  const failedState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-web"]');
    const btn = card?.querySelector('[data-action="dispatch-plan"]');
    return {
      disabled: btn?.disabled,
      color: btn?.dataset.dispatchColor,
      banner: card?.querySelector('[data-dispatch-banner="sess-design-web"]')?.textContent?.trim() || '',
    };
  });
  assert.equal(failedState.disabled, false, '失败后必须恢复绿色可重试');
  assert.equal(failedState.color, 'green');
  assert.match(failedState.banner, /没派出去：.*临时投递故障/);

  // Dispatching (in-flight) prevents duplicate clicks, then transitions to dispatched
  let releaseSend;
  const sendCallsBefore = sendCalls;
  nextSendBehavior = ({ id, text }) => new Promise(resolve => {
    releaseSend = () => {
      const target = liveSessions.find(item => item.id === id);
      target.messages.push({ role: 'user', text, at: new Date().toISOString() });
      resolve(target);
    };
  });

  await page.locator('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]').click();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatching');

  const dispatchingState = await page.evaluate(() => {
    const btn = document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]');
    return { text: btn?.textContent?.trim(), disabled: btn?.disabled };
  });
  assert.equal(dispatchingState.text, '正在派发…');
  assert.equal(dispatchingState.disabled, true);
  assert.equal(sendCalls, sendCallsBefore + 1);

  releaseSend();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-web"] [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatched');

  const dispatchedState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-web"]');
    const btn = card?.querySelector('[data-action="dispatch-plan"]');
    const link = card?.querySelector('[data-action="open-dispatched-session"]');
    return {
      text: btn?.textContent?.trim(),
      disabled: btn?.disabled,
      color: btn?.dataset.dispatchColor,
      banner: card?.querySelector('[data-dispatch-banner="sess-design-web"]')?.textContent?.trim() || '',
      hasLink: Boolean(link),
      linkTarget: link?.dataset.id || '',
    };
  });
  assert.equal(dispatchedState.text, '已派发');
  assert.equal(dispatchedState.disabled, true);
  assert.equal(dispatchedState.color, 'grey');
  assert.match(dispatchedState.banner, /demo-project 调度/);
  assert.equal(dispatchedState.hasLink, true);
  assert.equal(dispatchedState.linkTarget, 'sess-sched-main');

  // Click jump link -> opens target scheduling session
  await page.locator('.session-card[data-session="sess-design-web"] [data-action="open-dispatched-session"]').click();
  await page.locator('.session-card[data-session="sess-sched-main"]').waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '网页 1440x900 不应横向溢出');
  await page.close();

  // ============ 2. Mobile App (/mobile/ 402x874) ============
  const mobilePage = await context.newPage();
  await mobilePage.setViewportSize({ width: 402, height: 874 });
  mobilePage.on('pageerror', err => pageErrors.push(`mobile: ${err.message}`));
  await mobilePage.addInitScript(() => {
    let stored = null;
    window.AutoloopNotify = {
      notify() {},
      setBadge() {},
      takeLaunchRoute() { return ''; },
      clearNotifications() {},
      pruneNotifications() {},
    };
    window.AutoloopSecureStorage = {
      async get() { return stored; },
      async set(value) { stored = value; },
      async remove() { stored = null; },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
  });

  await mobilePage.goto(`${baseUrl}/mobile/`, { waitUntil: 'domcontentloaded' });
  await mobilePage.locator('#bind-payload').fill(await officialMobilePayload(mobilePage, qr.qrPayload));
  await mobilePage.locator('#bind-submit').click();
  await mobilePage.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await mobilePage.locator('#unlock').click();
  await mobilePage.locator('#app-main').waitFor({ state: 'visible' });
  await mobilePage.waitForFunction(() => document.querySelector('#connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));
  await mobilePage.locator('[data-tab="sessions"]').click();
  await mobilePage.locator('.sessions-item[data-session-id="sess-design-mobile"]').click();
  await mobilePage.locator('.sessions-detail-actions [data-action="approve-plan"]').waitFor({ timeout: 8000 });

  // Unapproved -> approve-plan only
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileBefore = await mobilePage.evaluate(() => {
    const actions = [...document.querySelectorAll('.sessions-detail-actions [data-design-actions="sess-design-mobile"] button')];
    return actions.map(b => b.dataset.action);
  });
  assert.ok(mobileBefore.includes('approve-plan'));
  assert.ok(!mobileBefore.includes('dispatch-plan'));

  // Approve while draft -> switches to grey dispatch-plan with reason
  await mobilePage.locator('.sessions-detail-actions [data-action="approve-plan"]').click();
  await mobilePage.waitForFunction(() => document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatch-gray');

  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileGray = await mobilePage.evaluate(() => {
    const btn = document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]');
    const approve = document.querySelector('.sessions-detail-actions [data-action="approve-plan"]');
    const banner = document.querySelector('.sessions-detail-actions [data-dispatch-banner="sess-design-mobile"]');
    return {
      hasApprove: Boolean(approve),
      disabled: btn?.disabled,
      color: btn?.dataset.dispatchColor,
      text: btn?.textContent?.trim(),
      banner: banner?.textContent?.trim() || '',
    };
  });
  assert.equal(mobileGray.hasApprove, false);
  assert.equal(mobileGray.disabled, true);
  assert.equal(mobileGray.color, 'grey');
  assert.equal(mobileGray.text, '派发调度会话');
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en')); // atomic-ok: mobilePage is a Page
  assert.equal(await mobilePage.locator('.sessions-detail-actions [data-action="dispatch-plan"]').textContent(), 'Dispatch to scheduling session');
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh')); // atomic-ok: mobilePage is a Page
  assert.match(mobileGray.banner, /^还不能派发：/);

  // Confirm mobile plan -> turns green on poll
  writePlan(repo, mobilePlanId, { status: 'confirmed' });
  await mobilePage.waitForFunction(
    () => document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatch-green',
    null,
    { timeout: 12000 },
  );

  // Mobile failure -> red banner + green retry
  nextSendBehavior = async () => { throw new SchedulingSessionError('手机端投递失败测试', { status: 502 }); };
  await mobilePage.locator('.sessions-detail-actions [data-action="dispatch-plan"]').click();
  await mobilePage.waitForFunction(() => document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatch-failed');
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileFail = await mobilePage.evaluate(() => ({
    disabled: document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.disabled,
    color: document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.dataset.dispatchColor,
    banner: document.querySelector('.sessions-detail-actions [data-dispatch-banner="sess-design-mobile"]')?.textContent?.trim() || '',
  }));
  assert.equal(mobileFail.disabled, false);
  assert.equal(mobileFail.color, 'green');
  assert.match(mobileFail.banner, /没派出去：.*手机端投递失败测试/);
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en')); // atomic-ok: mobilePage is a Page
  assert.match(await mobilePage.locator('.sessions-detail-actions [data-dispatch-banner="sess-design-mobile"]').textContent(), /Dispatch failed:.*手机端投递失败测试/);
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh')); // atomic-ok: mobilePage is a Page

  // Mobile retry succeeds -> dispatched + jump link works
  await mobilePage.locator('.sessions-detail-actions [data-action="dispatch-plan"]').click();
  await mobilePage.waitForFunction(() => document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.dataset.dispatchState === 'dispatched');
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileDispatched = await mobilePage.evaluate(() => ({
    text: document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.textContent?.trim(),
    disabled: document.querySelector('.sessions-detail-actions [data-action="dispatch-plan"]')?.disabled,
    hasJump: Boolean(document.querySelector('.sessions-detail-actions [data-action="open-dispatched-session"]')),
  }));
  assert.equal(mobileDispatched.text, '已派发');
  assert.equal(mobileDispatched.disabled, true);
  assert.equal(mobileDispatched.hasJump, true);
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en')); // atomic-ok: mobilePage is a Page
  assert.match(await mobilePage.locator('.sessions-detail-actions [data-dispatch-banner="sess-design-mobile"]').textContent(), /sent to scheduling session.*demo-project 调度.*Open scheduling session/);
  await mobilePage.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh')); // atomic-ok: mobilePage is a Page

  await mobilePage.locator('.sessions-detail-actions [data-action="open-dispatched-session"]').click();
  await mobilePage.waitForFunction(() => document.querySelector('.sessions-detail-title')?.textContent?.includes('demo-project 调度'));
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  assert.equal(await mobilePage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, '移动端 402x874 不应横向溢出');
  await mobilePage.close();

  assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join('; ')}`);
  console.log('browser-design-dispatch.spec.mjs: ALL PASSED');
} finally {
  if (context) await context.close();
  await close(server);
  await close(hub.server);
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
