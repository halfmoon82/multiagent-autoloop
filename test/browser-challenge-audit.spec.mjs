// 双模式挑战编排（design-challenge-button + project-source-audit）网页与移动端浏览器回归：
// 覆盖设计会话灰/绿/运行中/已完成四态与并列按钮、总览右上角「源码优化体检」入口与弹窗、
// 后台运行进度、高价值存活待办确认卡一键建 DAG、无发现静默归档，以及 1440x900 & 390x844 视口无溢出。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { optKey } from '../src/opt-chain.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];

const root = mkdtempSync(path.resolve('.browser-challenge-audit-data-'));
const profile = mkdtempSync(path.resolve('.browser-challenge-audit-profile-'));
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
  totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
  spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
  cards: [],
  agents: [],
  channels: [],
  lines: [],
  runs: [],
  timers: [],
  hasMore: false,
};
const hub = await fakeHub((_req, res) => json(res, snapshot));

const designReady = {
  id: 'sess-design-ready',
  kind: 'design',
  sessionId: 'acp-design-ready',
  agent: 'Codex',
  model: 'gpt-large',
  project: repo,
  cwd: repo,
  title: '双模式挑战编排设计',
  status: 'idle',
  statusText: '待命',
  planApproved: false,
  prompt: '设计方案挑战与后台体检',
  messages: [
    { role: 'user', text: '设计双模式挑战编排', at: '2026-12-10T10:00:00Z' },
    {
      role: 'agent',
      text: '# PRD 方案草案\n\n## 目标\n拆分设计挑战按钮与后台源码体检。\n\n## 成功标准\n1. 灰/绿判定准确。\n\n```json\n{"product-spec":{"goal":"split","acceptance":"npm test"}}\n```',
      at: '2026-12-10T10:01:00Z',
    },
  ],
  liveText: '',
  busy: false,
  queued: [],
  queuedCount: 0,
  pendingPermissions: [],
  decisions: [{ id: 'd1', question: '运行方式', status: 'chosen', chosen: { option: '后台体检' } }],
  decisionRejects: [],
  createdAt: '2026-12-10T10:00:00Z',
  updatedAt: '2026-12-10T10:01:00Z',
};

const designGrey = {
  ...designReady,
  id: 'sess-design-grey',
  sessionId: 'acp-design-grey',
  title: '仍有未决决策卡的设计会话',
  decisions: [{ id: 'd2', question: '待拍板的产品决策？', status: 'pending', options: [{ label: '方案 A' }, { label: '方案 B' }] }],
};

const designMobileReady = {
  ...designReady,
  id: 'sess-design-mobile',
  sessionId: 'acp-design-mobile',
  title: '移动端就绪设计会话',
};

const sessions = {
  async list() { return [designReady, designGrey, designMobileReady]; },
  async listArchived() { return []; },
  async send(_id, text) { return { ok: true, text }; },
  async restoreFromHub() {},
  dispose() {},
};

const events = [];
const runs = new Map();
const createdDags = [];
const sweeper = createOptChainSweeper({
  root,
  readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  snapshot: async () => 'clean-workspace-hash',
  postEvent: async event => { events.push(event); return { event: events.length }; },
  readEvent: async id => ({ runs: runs.get(id) || [] }),
  wake: async () => {},
});

async function completeLatestChain(stageSummaries) {
  for (const summary of stageSummaries) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }
}

const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const qr = deviceAuth.createBinding();

const server = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: 'owner-secret-test',
  root,
  rulesFile,
  projectRoots: [root],
  deviceAuth,
  optChainSweeper: sweeper,
  optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  sourceAuditCreateDag: async (chain, plan) => {
    createdDags.push({ chainId: chain.id, planId: plan.plan_id });
    return { runId: `dagrun-audit-${createdDags.length}`, planId: plan.plan_id };
  },
}, sessions);

const baseUrl = await listen(server);
let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const interval = window.setInterval.bind(window);
    window.setInterval = (callback, ms, ...args) => interval(() => {
      if (!window.__pauseAuditPolling) callback(...args);
    }, ms);
  });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto(baseUrl);
  await page.locator('#overview-source-audit').waitFor();

  // 1. 总览 › 项目任务进度右上角：「源码优化体检」紧挨「新建 DAG（执行授权）」
  const entryCheck = await page.evaluate(() => {
    const auditBtn = document.getElementById('overview-source-audit');
    const dagBtn = document.getElementById('overview-dag-new');
    const panel = auditBtn?.closest('section[aria-labelledby="progress-title"]');
    return {
      inProgressPanel: Boolean(panel && panel.contains(dagBtn)),
      auditText: auditBtn?.textContent?.trim() || '',
      dagText: dagBtn?.textContent?.trim() || '',
    };
  });
  assert.equal(entryCheck.inProgressPanel, true, '源码优化体检与新建 DAG 必须并列在项目任务进度面板头部');
  assert.match(entryCheck.auditText, /源码优化体检/);
  assert.match(entryCheck.dagText, /新建 DAG/);

  // 2. 点开弹窗并免开会话启动后台源码体检
  await page.locator('#overview-source-audit').click();
  await page.locator('#source-audit-dialog[open]').waitFor();
  await page.locator('#source-audit-note').fill('排查轮询与测试重复耗时');
  await page.evaluate(() => { window.__pauseAuditPolling = true; });
  await page.route('**/api/source-audits', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fetch();
    await route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({
      error: '控制台响应超时，体检可能已在后台开始，请在列表里查看', code: 'SOURCE_AUDIT_START_UNCERTAIN',
    }) });
  }, { times: 1 });
  const refreshedAfterTimeout = page.waitForResponse(response => response.url().endsWith('/api/source-audits') && response.request().method() === 'GET', { timeout: 2000 });
  await page.locator('#source-audit-submit').click();
  await refreshedAfterTimeout;
  await page.evaluate(() => { window.__pauseAuditPolling = false; });
  assert.match(await page.locator('#source-audit-error').innerText(), /体检可能已在后台开始/);
  await page.locator('.js-close-source-audit').first().click();
  await page.waitForFunction(() => !document.getElementById('source-audit-dialog')?.open);

  // 在途体检进度直显于「项目任务进度」
  await page.locator('#source-audit-progress .source-audit-card[data-audit-status="active"]').waitFor();
  const runningAuditText = await page.evaluate(() => document.getElementById('source-audit-progress')?.textContent || '');
  assert.match(runningAuditText, /后台只读体检中/);
  assert.match(runningAuditText, /破框扫描/);
  assert.match(runningAuditText, /异构源码挑刺/);
  assert.match(runningAuditText, /工程边界复核/);

  // 3. 后台体检筛出高价值存活项 -> 未批准前绝不建 DAG -> 落「待我处理」确认卡 -> 点批准自动建 DAG
  await completeLatestChain([
    '定位 2 处重复 I/O 与测试耗时瓶颈',
    'OPT-VERDICT: CONVERGED\n存活 1 项，证伪 1 项',
    'OPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n{"rejectedCount":1,"findings":[{"title":"按干净提交缓存测试结果","benefit":"重复验测耗时下降 70%","risk":"低","files":["src/cache.mjs"]}]}\n```',
  ]);
  assert.equal(createdDags.length, 0, '未经主人点批准前绝不能自动建 DAG');

  await page.locator('#refresh').click();
  await page.waitForFunction(() => Number(document.getElementById('card-count')?.textContent || '0') >= 1);
  await page.locator('.nav-item[data-view="cards"]').click();
  await page.locator('.source-audit-approval-card').waitFor();

  const cardText = await page.evaluate(() => document.querySelector('.source-audit-approval-card')?.textContent || '');
  assert.match(cardText, /按干净提交缓存测试结果/);
  assert.match(cardText, /存活/);

  await page.locator('[data-action="source-audit-approve"]').click();
  await page.waitForFunction(() => !document.querySelector('.source-audit-approval-card'));
  assert.equal(createdDags.length, 1, '主人点击批准后应自动创建优化 DAG');

  // 4. 第二次后台体检无高价值发现 -> 静默归档到体检历史，不进「待我处理」
  await page.locator('.nav-item[data-view="overview"]').click();
  await page.locator('#overview-source-audit').click();
  await page.locator('#source-audit-dialog[open]').waitFor();
  await page.locator('#source-audit-submit').click();
  await page.waitForFunction(() => !document.getElementById('source-audit-dialog')?.open);
  await page.locator('#source-audit-progress .source-audit-card[data-audit-status="active"]').waitFor();

  await completeLatestChain([
    '扫描 3 处疑似冗余',
    'OPT-VERDICT: CONVERGED\n全部为安全护栏，均证伪',
    'OPT-AUDIT-STATUS: NONE\n无高价值存活项。',
  ]);
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelectorAll('#source-audit-progress [data-audit-state="archived-silent"]').length === 1);
  const cardBadgeAfterSilent = await page.evaluate(() => document.getElementById('card-count')?.hidden === true);
  assert.equal(cardBadgeAfterSilent, true, '无高价值发现必须静默归档，不进待我处理');

  // 5. 设计会话顶栏：「启动设计挑战」与「确认计划 · 放行落盘」并列，覆盖灰/绿/运行中/已完成四态
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.locator('.session-kind-tabs [data-kind="design"]').click();
  await page.locator('.session-card[data-session="sess-design-ready"]').waitFor();

  // 状态 A：绿色就绪
  const readyState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-ready"]');
    const btn = card?.querySelector('[data-action="design-challenge"]');
    const approve = card?.querySelector('[data-action="approve-plan"]');
    const reason = card?.querySelector('[data-challenge-reason]')?.textContent || '';
    return {
      color: btn?.dataset.challengeColor,
      status: btn?.dataset.challengeStatus,
      disabled: btn?.disabled,
      sameBar: Boolean(btn && approve && btn.closest('.session-action-bar') === approve.closest('.session-action-bar')),
      reason,
    };
  });
  assert.equal(readyState.color, 'green');
  assert.equal(readyState.status, 'ready');
  assert.equal(readyState.disabled, false);
  assert.equal(readyState.sameBar, true, '启动设计挑战必须与确认计划并列在同一操作栏');
  assert.match(readyState.reason, /适合|就绪/);

  // 状态 B：灰色阻塞（未决决策卡）
  await page.locator('#session-items [data-action="select-session"][data-id="sess-design-grey"]').click();
  await page.locator('.session-card[data-session="sess-design-grey"]').waitFor();
  const greyState = await page.evaluate(() => {
    const card = document.querySelector('.session-card[data-session="sess-design-grey"]');
    const btn = card?.querySelector('[data-action="design-challenge"]');
    const reason = card?.querySelector('[data-challenge-reason]')?.textContent || '';
    return { color: btn?.dataset.challengeColor, disabled: btn?.disabled, reason };
  });
  assert.equal(greyState.color, 'grey');
  assert.equal(greyState.disabled, true);
  assert.match(greyState.reason, /未决.*决策卡/);

  // 状态 C：切回就绪会话 -> 点绿按钮触发设计挑战 -> 进入运行中（灰 + 三棒进度条）且不放行
  await page.locator('#session-items [data-action="select-session"][data-id="sess-design-ready"]').click();
  await page.locator('.session-card[data-session="sess-design-ready"] [data-action="design-challenge"][data-challenge-color="green"]').click();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-ready"] [data-action="design-challenge"]')?.dataset.challengeStatus === 'running');
  assert.equal(designReady.planApproved, false, '设计挑战绝不能自动放行计划');

  const runningSteps = await page.evaluate(() => [...document.querySelectorAll('.session-card[data-session="sess-design-ready"] .pstep')].map(el => el.dataset.stepState));
  assert.equal(runningSteps.length, 3);
  assert.equal(runningSteps[0], 'now');

  // 状态 D：三棒完成后变灰（本版已挑战），三棒全部 done
  await completeLatestChain([
    '发现 2 处边界漏项',
    'OPT-VERDICT: CONVERGED\n反证核实完成',
    '拆解复核完成，已列出补漏清单',
  ]);
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-design-ready"] [data-action="design-challenge"]')?.dataset.challengeStatus === 'done');
  const doneSteps = await page.evaluate(() => [...document.querySelectorAll('.session-card[data-session="sess-design-ready"] .pstep')].map(el => el.dataset.stepState));
  assert.deepEqual(doneSteps, ['done', 'done', 'done']);

  // 6. 视口布局验证（1440x900 与 390x844 无横向溢出）
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(overflow, false, `网页 ${width}x${height} 不应出现横向溢出`);
  }

  // 7. 移动端（/mobile/，390x844）：验证总览「源码优化体检」入口、发起弹窗与设计会话并列按钮
  const mobilePage = await context.newPage();
  mobilePage.on('pageerror', error => pageErrors.push(`mobile: ${error.message}`));
  await mobilePage.setViewportSize({ width: 390, height: 844 });
  await mobilePage.addInitScript(() => {
    let stored = null;
    window.__nativeBadges = [];
    window.AutoloopNotify = {
      notify() {},
      setBadge(count) { window.__nativeBadges.push(Number(count)); },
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
  await mobilePage.goto(`${baseUrl}/mobile/`);
  await mobilePage.locator('#bind-payload').fill(qr.qrPayload);
  await mobilePage.locator('#bind-submit').click();
  await mobilePage.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await mobilePage.locator('#unlock').click();
  await mobilePage.locator('#app-main').waitFor({ state: 'visible' });
  await mobilePage.waitForFunction(() => document.querySelector('#connection-status')?.getAttribute('aria-label')?.includes('已安全连接'));

  // 移动端总览「项目任务进度」右上角源码优化体检入口与弹窗
  await mobilePage.locator('[data-core-section="projects"] [data-action="open-source-audit"]').waitFor();
  await mobilePage.locator('[data-core-section="projects"] [data-action="open-source-audit"]').click();
  await mobilePage.locator('[data-audit-sheet]').waitFor();
  await mobilePage.waitForFunction(() => !document.querySelector('[data-action="start-source-audit"]')?.disabled);
  await mobilePage.locator('[data-action="start-source-audit"]').click();
  await mobilePage.locator('[data-core-section="projects"] .source-audit-card[data-audit-status="active"]').waitFor();

  // 完成移动端发起的后台源码体检（产出高价值确认卡），验证 core.mjs 设置角标后不被 notify.mjs refresh 覆写回 0
  await completeLatestChain([
    '定位移动端列表重复渲染',
    'OPT-VERDICT: CONVERGED\n存活 1 项',
    'OPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n{"rejectedCount":0,"findings":[{"title":"差量更新列表节点","benefit":"减少重排","risk":"低","files":["src/list.mjs"]}]}\n```',
  ]);
  await mobilePage.locator('[data-tab="todos"]').click();
  await mobilePage.locator('[data-source-audit-card]').waitFor();
  // atomic-ok: 页面级触发 notify.refresh 并读取最终原生角标记录，不涉及会被重建的 locator 句柄
  const finalMobileBadge = await mobilePage.evaluate(async () => {
    await window.AutoloopHooks?.notify?.refresh?.({ force: true });
    return window.__nativeBadges.at(-1);
  });
  assert.equal(finalMobileBadge, 1, `移动端待处理源码体检确认卡角标不应被 notify.mjs 覆写为 0，实得 ${finalMobileBadge}`);

  // 移动端设计会话并列按钮（绿就绪 + 确认计划 · 放行落盘）
  await mobilePage.locator('[data-tab="sessions"]').click();
  await mobilePage.locator('.sessions-item[data-session-id="sess-design-mobile"]').click();
  await mobilePage.locator('.sessions-detail-actions [data-design-actions="sess-design-mobile"] [data-action="design-challenge"]').waitFor();
  // atomic-ok: 移动端独立页面的 page-level evaluate，不涉及 locator 两步读写
  const mobileBtns = await mobilePage.evaluate(() => {
    const wrap = document.querySelector('.sessions-detail-actions [data-design-wrap="sess-design-mobile"]');
    const challenge = wrap?.querySelector('[data-action="design-challenge"]');
    const approve = wrap?.querySelector('[data-action="approve-plan"]');
    return {
      hasBoth: Boolean(challenge && approve),
      color: challenge?.dataset.challengeColor,
      disabled: challenge?.disabled,
      reason: wrap?.querySelector('[data-challenge-reason]')?.textContent || '',
    };
  });
  assert.equal(mobileBtns.hasBoth, true, '移动端设计会话必须并列显示启动设计挑战与确认计划按钮');
  assert.equal(mobileBtns.color, 'green');
  assert.equal(mobileBtns.disabled, false);
  assert.match(mobileBtns.reason, /适合|就绪/);

  await mobilePage.locator('.sessions-detail-actions [data-design-actions="sess-design-mobile"] [data-action="design-challenge"]').click();
  await mobilePage.waitForFunction(() => document.querySelector('.sessions-detail-actions [data-design-actions="sess-design-mobile"] [data-action="design-challenge"]')?.dataset.challengeStatus === 'running');
  await mobilePage.close();

  assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join('; ')}`);
  console.log('browser-challenge-audit.spec.mjs: ALL PASSED');
} finally {
  if (context) await context.close();
  await close(server);
  await close(hub.server);
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
