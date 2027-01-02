import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { buildDagRing } from '../src/dag-model.mjs';
import { slimDagRing } from '../src/dag-service.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const tempRoot = path.resolve('.tmp');
mkdirSync(tempRoot, { recursive: true });
const root = mkdtempSync(path.join(tempRoot, 'mobile-i18n-'));
const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { cards: [], runs: [], lines: [], spending: {} } : { ok: true }));
const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
const url = await listen(server);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: 'en-US' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.AutoloopSecureStorage = {
      async get() { return sessionStorage.getItem('test-device-token'); },
      async set(value) { sessionStorage.setItem('test-device-token', value); },
      async remove() { sessionStorage.removeItem('test-device-token'); },
    };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#entry-lang-switch [data-lang="en"]').click({ timeout: 5000 });
  assert.equal(await page.locator('#bind-card h2').textContent(), 'Device pairing');
  assert.equal(await page.locator('#entry-lang-switch [data-lang="en"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#lang-switch [data-lang="en"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  assert.equal(await page.locator('#bind-card h2').textContent(), 'Device pairing');
  await page.locator('#entry-lang-switch [data-lang="zh"]').click();
  assert.equal(await page.locator('#bind-card h2').textContent(), '设备绑定');
  await page.fill('#bind-payload', await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.click('#bind-submit');
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.route('**/api/mobile/api/source-audits', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ active: [{ id: 'audit-i18n', projectLabel: '用户项目', round: 1, maxRounds: 2, steps: [{ state: 'now', label: '用户阶段', detail: '用户详情' }] }], pendingCards: [], history: [{ id: 'audit-history-i18n', projectLabel: '历史项目', approvalState: 'dismissed' }, { id: 'audit-approved', projectLabel: '审批项目', approvalState: 'approved' }, { id: 'audit-error', projectLabel: '异常项目', error: '原始错误' }] }) }));
  await page.route(/\/api\/mobile\/api\/state(?:\?.*)?$/, route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ cards: [{ id: 'i18n-todo', state: 'open', title: '用户待办', text: '用户说明', options: ['用户选项'] }], runs: [], lines: [{ name: '用户规则' }], spending: { today: { cost: 1.25, tokens: 100, billing: { subscription: 1, unavailable: 1, unpricedReasons: ['模型别名 用户模型 无官价'] } } } }) }));
  await page.route('**/api/mobile/api/rules', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ rules: [{ name: '用户规则', cwd: '/用户项目', to: '用户执行者' }] }) }));
  const dagUsage = { cost: null, input: 30, output: 10, tokens: 40, billing: { subscription: 1 } };
  const activeRun = {
    runId: 'run-i18n',
    project: '/用户项目',
    planId: 'plan-i18n',
    status: 'running',
    nodes: [
      { id: 'node-i18n', title: '用户节点', contract: { output: '用户交付' } },
      { id: 'node-pending', title: 'Pending node', contract: { output: 'Example output' } },
    ],
    publish: {
      nodes: {
        'node-i18n': { state: 'review', slot: 2, mergeCommit: '用户提交' },
        'node-pending': { state: 'pending' },
      },
    },
  };
  const activeNodeRuns = [
    { nodeId: 'node-i18n', status: 'claimed', agent: 'codex', actualModel: 'gpt-5-codex', usage: dagUsage },
  ];
  const dagFixture = {
    ...activeRun,
    mobileSummary: {
      runId: activeRun.runId,
      project: activeRun.project,
      planId: activeRun.planId,
      status: activeRun.status,
      ring: JSON.parse(JSON.stringify(slimDagRing(buildDagRing(activeRun, activeNodeRuns)))),
    },
  };
  const archivedRun = {
    runId: 'run-archived-i18n',
    project: '/用户项目',
    planId: 'plan-archived-i18n',
    status: 'done',
    nodes: [{ id: 'node-done', title: 'Archived node', contract: { output: 'Archived deliverable' } }],
    publish: { nodes: { 'node-done': { state: 'accepted' } } },
  };
  const archivedFixture = {
    ...archivedRun,
    mobileSummary: {
      runId: archivedRun.runId,
      project: archivedRun.project,
      planId: archivedRun.planId,
      status: archivedRun.status,
      ring: JSON.parse(JSON.stringify(slimDagRing(buildDagRing(archivedRun, [])))),
    },
  };
  let dagRunsPayload = [dagFixture];
  await page.route('**/api/mobile/api/dag-runs', route => route.fulfill({ json: { runs: dagRunsPayload } }));
  await page.route('**/api/mobile/api/serial-progress', route => route.fulfill({ json: { chains: [{ sourceFile: 'i18n-serial.json', project: '/Serial Project', percent: 50, current: { id: 'serial-current' }, nodes: [{ id: 'serial-done', title: 'Finished node', status: 'done' }, { id: 'serial-current', title: 'Current node', status: 'in_progress' }] }], dagRuns: [] } }));
  await page.click('#unlock');
  await page.waitForSelector('#app-main:not([hidden])');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.waitForSelector('[data-ring-card="serial:i18n-serial.json"]');
  await page.evaluate(() => document.querySelector('[data-ring-card="serial:i18n-serial.json"] [data-ring-detail] button').click());
  const serialText = () => page.evaluate(() => document.querySelector('[data-ring-card="serial:i18n-serial.json"]').textContent);
  assert.match(await serialText(), /Serial chain/);
  assert.match(await serialText(), /2 nodes · In execution order · Current Current node/);
  assert.match(await serialText(), /Done · 1 nodes/);
  assert.match(await serialText(), /Current · 1 nodes/);
  assert.match(await serialText(), /Finished node · Done · 0% · Not reported · Not reported · Cost not reported · Tokens not reported/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.match(await serialText(), /串行链/);
  assert.match(await serialText(), /已完成 · 1 个节点/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await serialText(), /Done · 1 nodes/);
  await page.route('**/api/mobile/sync', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: { revision: 3, decisions: {} }, device: { name: '用户设备', platform: 'Android', status: 'authorized' } }) }));
  await page.click('#open-settings');
  await page.waitForSelector('#page-settings:not([hidden])');
  await page.click('#lang-switch [data-lang="en"]');
  assert.equal(await page.getAttribute('#entry-lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  await page.evaluate(() => {
    window.__originalSetStartupLock = window.AutoloopBiometric.setStartupLock;
    window.AutoloopBiometric.setStartupLock = async () => { throw {}; };
    document.querySelector('#startup-guide-skip').click();
  });
  await page.waitForFunction(() => document.querySelector('#startup-guide-status')?.textContent);
  assert.equal(await page.textContent('#startup-guide-status'), 'Could not save. Please retry.');
  await page.evaluate(() => {
    window.AutoloopBiometric.setStartupLock = async () => ({ ok: false });
    document.querySelector('#startup-guide-skip').click();
  });
  await page.waitForFunction(() => document.querySelector('#startup-guide-status')?.textContent !== 'Could not save. Please retry.');
  assert.equal(await page.textContent('#startup-guide-status'), 'Could not save the startup lock preference.');
  await page.evaluate(() => {
    window.AutoloopBiometric.setStartupLock = async () => { throw new Error('用户提供的错误'); };
    document.querySelector('#startup-guide-skip').click();
  });
  await page.waitForFunction(() => document.querySelector('#startup-guide-status')?.textContent === '用户提供的错误');
  await page.evaluate(() => {
    window.AutoloopBiometric.setStartupLock = window.__originalSetStartupLock;
    delete window.__originalSetStartupLock;
    document.querySelector('#wifi-pair-code').value = '';
    document.querySelector('#wifi-pair-submit').click();
  });
  await page.waitForFunction(() => document.querySelector('#bind-status')?.textContent.includes('6'));
  assert.match(await page.textContent('#bind-status'), /Enter a 6-digit pairing code/);
  await page.evaluate(() => {
    const button = document.createElement('button');
    button.dataset.dismissBanner = '';
    button.title = '关闭报错';
    button.setAttribute('aria-label', '关闭报错');
    document.querySelector('#app-main').append(button);
  });
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.equal(await page.getAttribute('#app-main [data-dismiss-banner]', 'aria-label'), 'Dismiss error');
  await page.evaluate(() => document.querySelector('#app-main [data-dismiss-banner]').remove());
  await page.evaluate(() => {
    window.AutoloopScanCamera = {
      async open() { throw new DOMException('denied', 'NotAllowedError'); },
      abort() {},
    };
    document.querySelector('#scan-bind').click();
  });
  await page.waitForFunction(() => /权限|camera permission/i.test(document.querySelector('#scan-status')?.textContent || ''));
  assert.match(await page.textContent('#scan-status'), /camera permission/i);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.match(await page.textContent('#scan-status'), /相机权限/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await page.textContent('#scan-status'), /camera permission/i);
  await page.evaluate(() => { delete window.AutoloopScanCamera; });
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.textContent('#bind-status'), '请输入 6 位对位码');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await page.textContent('#bind-status'), /Enter a 6-digit pairing code/);
  assert.equal(await page.textContent('#page-core [data-core-section="metrics"] h3'), 'Task overview');
  assert.equal(await page.textContent('#page-core [data-core-section="review"] h3'), 'Upcoming reviews');
  await page.waitForSelector('#page-core [data-overview-boxes]', { state: 'attached' });
  assert.deepEqual(await page.locator('#page-core [data-overview-boxes] .core-box-label').allTextContents(), ['Running', 'Waiting to retry', 'Done today', 'For the scheduler']);
  assert.equal(await page.textContent('#page-core [data-overview-cost]'), 'Today: Reported $1.25 · Subscription usage · Cost not reported by usage · 1 runs could not be estimated (No list price for model alias 用户模型), actual cost is higher · Token 100');
  await page.waitForSelector('[data-source-audit="audit-i18n"]', { state: 'attached' });
  assert.match(await page.textContent('[data-source-audit="audit-i18n"]'), /Background source audit · 用户项目/);
  assert.match(await page.textContent('[data-source-audit="audit-i18n"]'), /用户阶段 · 用户详情/);
  assert.match(await page.textContent('[data-source-audit-history] summary'), /Recent source audit history/);
  assert.equal(await page.textContent('[data-audit-history-id="audit-history-i18n"]'), '历史项目 · Archived (no changes for now)');
  assert.equal(await page.textContent('[data-audit-history-id="audit-approved"]'), '审批项目 · DAG creation approved (started)');
  assert.equal(await page.textContent('[data-audit-history-id="audit-error"]'), '异常项目 · Error: 原始错误');
  await page.evaluate(async () => {
    const { buildProgressRing, buildRingNodePanel, buildArchivedRingSection } = await import('/mobile/pages/core.mjs');
    const ring = buildProgressRing({ title: '用户任务', percent: 0, nodes: [{ id: 'node', title: '用户节点', status: { label: '用户状态', kind: 'active' }, completion: 0.5 }] });
    ring.id = 'i18n-fixture-ring';
    ring.append(buildRingNodePanel({ id: 'node', title: '用户节点', status: { label: '用户状态', kind: 'active' }, wave: 2, completion: 0.5, summary: '用户摘要', agent: '', model: '', usageText: '' }, { segmentNote: '用户说明', runId: 'test' }, { onRunDetail() {} }));
    ring.append(buildArchivedRingSection({ title: '已归档的任务环', count: 0, summary: '', empty: '还没有已归档的任务环。', groups: [] }, { isOpen: true }));
    document.querySelector('#page-core [data-core-section="projects"] .core-section-body').append(ring);
  });
  assert.equal(await page.getAttribute('#i18n-fixture-ring', 'aria-label'), '用户任务 node ring, 1 nodes in total, click a segment to switch details');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-sub'), 'Overall progress · 1 nodes');
  assert.match(await page.getAttribute('#i18n-fixture-ring [data-ring-node="node"]', 'aria-label'), /Completion tier 50%/);
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="summary"] .pring-fact-label'), 'Task summary');
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="summary"] .pring-fact-value'), '用户摘要');
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="wave"] .pring-fact-value'), 'Wave 2');
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="inner"] .pring-fact-value'), 'Completion tier 50% (not reported, inferred from status)');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-node-note'), '用户说明 · Tap a segment to switch nodes');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-archived-title'), 'Archived task loops');
  await page.waitForSelector('#page-todos [data-card-id="i18n-todo"]', { state: 'attached' });
  assert.equal(await page.getAttribute('#page-todos [data-card-id="i18n-todo"] [data-card-text]', 'placeholder'), 'Or type an answer');
  assert.equal(await page.textContent('#page-todos [data-card-id="i18n-todo"] [data-card-submit]'), 'Submit answer');
  assert.equal(await page.textContent('#page-todos [data-card-id="i18n-todo"] [data-card-quick="mark-handled"]'), 'Mark handled');
  assert.equal(await page.textContent('#page-rules [data-rule-name="用户规则"] strong'), '用户规则');
  assert.equal(await page.textContent('#page-rules [data-rule-name="用户规则"] [data-rule-action="run"]'), 'Run');
  assert.equal(await page.textContent('#page-rules [data-rule-name="用户规则"] .core-status'), 'Standby');
  await page.evaluate(() => { document.querySelector('#page-todos [data-card-id="i18n-todo"] [data-card-text]').value = '用户草稿'; });
  await page.evaluate(() => document.querySelector('#page-todos [data-card-id="i18n-todo"] [data-card-quick="resolve"]').click());
  assert.equal(await page.textContent('#page-todos [data-inline-prompt="resolve"] strong'), 'Closure note (optional)');
  await page.evaluate(() => { document.querySelector('#page-todos [data-inline-prompt-input]').value = '结案草稿'; });
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  assert.equal(await page.textContent('#page-settings h1'), 'Devices and preferences');
  await page.waitForFunction(() => document.querySelector('#notify-root')?.textContent.includes('System notifications:'));
  await page.waitForSelector('#page-devices .devices-refresh');
  assert.equal(await page.textContent('#page-devices .devices-title'), 'Device and sync');
  assert.equal(await page.textContent('#page-devices .devices-refresh'), 'Refresh sync status');
  await page.locator('#page-devices .devices-refresh').click();
  await page.waitForSelector('#page-devices .devices-row');
  const deviceLabels = await page.locator('#page-devices .devices-label').allTextContents();
  assert.deepEqual(deviceLabels, ['Device name', 'System', 'Status', 'Bound at', 'Last active', 'Sync version', 'Last synced']);
  await page.waitForFunction(() => document.querySelector('#page-devices .devices-value')?.textContent === '用户设备');
  assert.match(await page.textContent('#page-devices .devices-banner'), /Sync is up to date/);
  await page.unroute('**/api/mobile/sync');
  await page.route('**/api/mobile/sync', route => route.abort());
  await page.locator('#page-devices .devices-refresh').click();
  await page.waitForFunction(() => document.querySelector('#page-devices .devices-banner')?.dataset.kind === 'stale');
  assert.match(await page.textContent('#page-devices .devices-banner'), /last consistent state \(version 3\)/i);
  await page.evaluate(() => document.querySelector('#lang-switch [data-lang="zh"]').click());
  assert.equal(await page.textContent('#page-core [data-core-section="metrics"] h3'), '任务概览');
  assert.match(await page.textContent('#page-core [data-overview-cost]'), /实报 \$1\.25.*模型别名 用户模型 无官价/);
  assert.deepEqual(await page.locator('#page-core [data-overview-boxes] .core-box-label').allTextContents(), ['正在运行', '等待重试', '今日完成', '待调度处理']);
  assert.match(await page.textContent('[data-source-audit="audit-i18n"]'), /后台源码优化体检 · 用户项目/);
  assert.equal(await page.textContent('[data-audit-history-id="audit-history-i18n"]'), '历史项目 · 已归档（暂不改动）');
  assert.equal(await page.textContent('[data-audit-history-id="audit-approved"]'), '审批项目 · 已批准建 DAG（已启动）');
  assert.equal(await page.textContent('[data-audit-history-id="audit-error"]'), '异常项目 · 异常：原始错误');
  assert.equal(await page.getAttribute('#i18n-fixture-ring', 'aria-label'), '用户任务 节点环，共 1 个节点，点击扇区切换详情');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-sub'), '总进度 · 1 个节点');
  assert.match(await page.getAttribute('#i18n-fixture-ring [data-ring-node="node"]', 'aria-label'), /完成度档 50%/);
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="summary"] .pring-fact-label'), '任务摘要');
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="wave"] .pring-fact-value'), '第 2 波');
  assert.equal(await page.textContent('#i18n-fixture-ring [data-fact="inner"] .pring-fact-value'), '完成度档 50%（未上报实测，按状态推导）');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-node-note'), '用户说明 · 点扇区切换节点');
  assert.equal(await page.textContent('#i18n-fixture-ring .pring-archived-title'), '已归档的任务环');
  assert.equal(await page.getAttribute('#page-todos [data-card-id="i18n-todo"] [data-card-text]', 'placeholder'), '或直接输入文字回答');
  assert.equal(await page.textContent('#page-todos [data-card-id="i18n-todo"] [data-card-quick="mark-handled"]'), '已处理');
  assert.equal(await page.textContent('#page-rules [data-rule-name="用户规则"] [data-rule-action="run"]'), '运行');
  assert.equal(await page.textContent('#page-rules [data-rule-name="用户规则"] .core-status'), '待命');
  assert.equal(await page.inputValue('#page-todos [data-card-id="i18n-todo"] [data-card-text]'), '用户草稿');
  assert.equal(await page.textContent('#page-todos [data-inline-prompt="resolve"] strong'), '结案说明（可留空）');
  assert.equal(await page.inputValue('#page-todos [data-inline-prompt-input]'), '结案草稿');
  assert.match(await page.textContent('#page-devices .devices-banner'), /版本 3/);
  assert.equal(await page.locator('#page-devices .devices-value').first().textContent(), '用户设备');
  await page.evaluate(() => document.querySelector('#lang-switch [data-lang="en"]').click());
  await page.unroute('**/api/mobile/sync');
  await page.waitForSelector('#settings-console h3');
  assert.equal(await page.textContent('#settings-console h3'), 'Current console');
  assert.match(await page.textContent('#settings-route-status'), /^Connection: /);
  assert.doesNotMatch(await page.textContent('#settings-route-status'), /[\u3400-\u9fff]/);
  assert.equal(await page.textContent('#console-picker h2'), 'Choose a console');
  assert.equal(await page.textContent('#console-add'), '＋ Add console');
  assert.equal(await page.textContent('#reconnect-now'), 'Retry now');
  assert.equal(await page.textContent('#keepalive-switch'), 'Switch console');
  assert.equal(await page.getAttribute('#lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  await page.locator('#chk-startup-lock').click();
  assert.match(await page.textContent('#startup-lock-status'), /Set a device screen lock first/);
  await page.evaluate(() => document.getElementById('rebind').click());
  assert.equal(await page.textContent('#rebind'), 'Confirm unbind?');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ sessions: [{ id: 'design-fixture', kind: 'design', designConfirm: { status: 'pending', summary: '用户设计摘要', digest: 'fixture' } }] }) }));
  await page.evaluate(() => window.AutoloopHooks.notify.refresh({ force: true }));
  await page.waitForSelector('[data-design-confirm="pending"]', { state: 'attached' });
  const designCard = page.locator('[data-design-confirm="pending"]');
  assert.match(await designCard.textContent(), /Design.*confirmation/i);
  assert.match(await designCard.textContent(), /用户设计摘要/);
  await page.locator('[data-tab="todos"]').click();
  await designCard.getByRole('button', { name: 'Needs changes' }).click();
  await designCard.locator('.design-confirm-revise input').fill('用户修改意见');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.match(await designCard.textContent(), /设计稿待确认/);
  assert.equal(await designCard.locator('.design-confirm-revise input').inputValue(), '用户修改意见');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await designCard.textContent(), /Design.*confirmation/i);
  await page.unroute('**/api/mobile/api/sessions');
  await page.locator('[data-tab="admin"]').click();
  await page.waitForFunction(() => typeof window.AutoloopHooks.admin?.showPane === 'function');
  await page.evaluate(() => { window.AutoloopHooks.admin.loader = () => new Promise((resolve, reject) => { window.__rejectAdmin = reject; }); });
  await page.evaluate(() => document.querySelector('[data-admin-pane="admin-pane-updates"]').click());
  assert.equal(await page.textContent('#admin-pane-updates .admin-state'), 'Loading…');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.textContent('#admin-pane-updates .admin-state'), '加载中…');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => window.__rejectAdmin({}));
  await page.waitForSelector('#admin-pane-updates .admin-retry');
  assert.equal(await page.textContent('#admin-pane-updates .admin-state'), 'Failed to load');
  assert.equal(await page.textContent('#admin-pane-updates .admin-retry'), 'Retry');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.textContent('#admin-pane-updates .admin-state'), '加载失败');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => document.querySelector('#admin-pane-updates .admin-retry').click());
  await page.evaluate(() => window.__rejectAdmin(new Error('用户原始错误')));
  await page.waitForFunction(() => document.querySelector('#admin-pane-updates .admin-state')?.textContent === '用户原始错误');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.textContent('#admin-pane-updates .admin-state'), '用户原始错误');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => { delete window.AutoloopHooks.admin.loader; document.querySelector('#admin-pane-updates .admin-retry').click(); });
  await page.waitForSelector('.admin-update-check');
  assert.equal(await page.textContent('.admin-update-check'), 'Check for updates');
  assert.equal(await page.textContent('.admin-update-badge'), 'Not checked');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.textContent('.admin-update-check'), '检查更新');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => window.AutoloopHooks.openSessionArtifacts('test-session', { artifacts: [{ id: 'test-session:报告.apk', name: '报告.apk', path: '报告.apk', sessionId: 'test-session', taskLabel: '用户任务', sizeText: '1KB', kindLabel: 'APK', label: '用户标签' }] }));
  assert.equal(await page.textContent('.artifacts-entry'), 'Session artifacts');
  await page.locator('.artifacts-row').click();
  await page.evaluate(() => { window.__artifactReader = document.querySelector('.artifacts-reader'); window.AutoloopHooks.openSettings(); });
  await page.locator('#lang-switch [data-lang="zh"]').click();
  await page.evaluate(() => window.AutoloopHooks.popView());
  assert.equal(await page.textContent('.artifacts-entry'), '本会话产物');
  assert.equal(await page.textContent('.artifacts-count'), '1 项');
  assert.equal(await page.textContent('.artifacts-reader-title'), '报告.apk');
  assert.equal(await page.textContent('.artifacts-row-tag'), '用户标签');
  assert.equal(await page.evaluate(() => window.__artifactReader === document.querySelector('.artifacts-reader')), true);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('.artifacts-card-download').textContent(), /Download/);
  assert.match(await page.locator('.artifacts-reader').textContent(), /报告\.apk/);
  await page.evaluate(() => window.AutoloopHooks.openSessionArtifacts('test-session', { artifacts: [
    { id: 'test-session:auto.pdf', name: 'auto.pdf', path: 'auto.pdf', sessionId: 'test-session', label: 'PDF 文档', labelSource: 'inferred' },
    { id: 'test-session:custom.pdf', name: 'custom.pdf', path: 'custom.pdf', sessionId: 'test-session', label: 'PDF 文档', labelSource: 'explicit' },
  ] }));
  assert.deepEqual(await page.locator('.artifacts-row-tag').allTextContents(), ['PDF document', 'PDF 文档']);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.deepEqual(await page.locator('.artifacts-row-tag').allTextContents(), ['PDF 文档', 'PDF 文档']);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => window.AutoloopNav.selectTab('core'));
  await page.waitForSelector('#page-core [data-ring-node="node-i18n"]');
  await page.evaluate(() => document.querySelector('#page-core [data-ring-node="node-pending"]').dispatchEvent(new MouseEvent('click', { bubbles: true })));
  const pendingOverview = page.locator('#page-core [data-ring-detail="node-pending"]');
  const overviewCard = page.locator('#page-core [data-ring-run-id="run-i18n"]');
  assert.match(await overviewCard.textContent(), /Parallel DAG/);
  assert.match(await overviewCard.textContent(), /plan-i18n · 2 nodes · Wave 1\/1/);
  assert.match(await overviewCard.textContent(), /This run · Subscription usage/);
  assert.match(await overviewCard.textContent(), /0\/5 slots occupied/);
  assert.match(await overviewCard.textContent(), /Waiting to retry 0/);
  assert.match(await overviewCard.textContent(), /Done today 0/);
  assert.match(await overviewCard.textContent(), /Failed to load project usage/);
  assert.match(await pendingOverview.textContent(), /Not started/);
  assert.match(await pendingOverview.textContent(), /Pending dispatch/);
  assert.match(await pendingOverview.textContent(), /Model pending/);
  assert.match(await pendingOverview.textContent(), /Output contract: Example output/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.match(await pendingOverview.textContent(), /产出契约：Example output/);
  assert.match(await overviewCard.textContent(), /并行 DAG/);
  assert.match(await overviewCard.textContent(), /plan-i18n · 2 个节点 · 第 1\/1 波/);
  assert.match(await overviewCard.textContent(), /本次运行 · 套餐用量/);
  assert.match(await overviewCard.textContent(), /0\/5 路占用/);
  assert.match(await overviewCard.textContent(), /等待重试 0/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  await page.evaluate(() => document.querySelector('#page-core [data-ring-node="node-i18n"]').dispatchEvent(new MouseEvent('click', { bubbles: true })));
  await overviewCard.getByRole('button', { name: 'View run details →' }).click();
  await page.waitForSelector('#page-dag .dag-node-detail');
  assert.match(await page.locator('#page-dag').textContent(), /Wave 1/);
  assert.match(await page.locator('#page-dag').textContent(), /Slot 2/);
  assert.match(await page.locator('#page-dag').textContent(), /用户节点.*Output contract: 用户交付/s);
  assert.match(await page.locator('#page-dag').textContent(), /GPT 5 Codex \(observed\)/);
  assert.match(await page.locator('#page-dag').textContent(), /Node contract.*Output.*用户交付/s);
  assert.match(await page.locator('#page-dag').textContent(), /Independent review/);
  assert.match(await page.locator('#page-dag').textContent(), /Merge commit.*用户提交/);
  assert.match(await page.locator('#page-dag').textContent(), /Subscription usage.*Cost not reported by usage/);
  assert.doesNotMatch(await page.locator('#page-dag').textContent(), /节点契约|波次|槽位|状态未知|产出契约|实采/);
  await page.evaluate(() => document.querySelector('#page-dag [data-node-id="node-pending"]').click());
  const pendingMeta = await page.locator('#page-dag .dag-node-meta').textContent();
  assert.equal(pendingMeta, 'Not started · Wave 1 · Pending dispatch · Model pending · Cost not reported · Tokens not reported · Output contract: Example output');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.locator('#page-dag .dag-node-meta').textContent(), '未开始 · 波次 1 · 待派发 · 模型待选择 · 费用未上报 · Token 未上报 · 产出契约：Example output');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  dagRunsPayload = [archivedFixture];
  // atomic-ok: dispatches a window refresh event without locating a replaceable element.
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'dag' } })));
  await page.waitForSelector('#page-dag [data-dag-archived-toggle]');
  assert.equal(await page.locator('#page-dag .dag-rings .hint').textContent(), 'No active DAG task loops (finished runs are in Archived below)');
  assert.match(await page.locator('#page-dag [data-dag-archived-toggle]').textContent(), /Archived task loops 1/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await page.locator('#page-dag .dag-rings .hint').textContent(), '暂无进行中的 DAG 任务环（已完结的收在下方「已归档」）');
  assert.match(await page.locator('#page-dag [data-dag-archived-toggle]').textContent(), /已归档的任务环 1/);
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.equal(await page.locator('#page-dag .dag-rings .hint').textContent(), 'No active DAG task loops (finished runs are in Archived below)');
  await page.reload();
  await page.waitForFunction(() => document.documentElement.lang === 'en');
  assert.equal(await page.getAttribute('#lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  const englishPage = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await englishPage.addInitScript(() => {
    localStorage.setItem('autoloop.console.lang', 'en');
    window.AutoloopSecureStorage = { async get() { return null; }, async set() {}, async remove() {} };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await englishPage.goto(`${url}/mobile/`);
  await englishPage.waitForFunction(() => Boolean(window.AutoloopHooks));
  // atomic-ok: dispatches a window event without locating a replaceable element.
  await englishPage.evaluate(() => window.dispatchEvent(new CustomEvent('autoloop:secure-storage-error')));
  assert.equal(await englishPage.textContent('#bind-status'), 'Secure storage is unavailable. Scan the QR code to bind again.');
  // atomic-ok: dispatches a window event without locating a replaceable element.
  await englishPage.evaluate(() => window.dispatchEvent(new CustomEvent('autoloop:secure-storage-error', { detail: { message: '用户原始错误' } })));
  assert.equal(await englishPage.textContent('#bind-status'), '用户原始错误');
  await englishPage.fill('#bind-payload', await officialMobilePayload(englishPage, deviceAuth.createBinding().qrPayload));
  await englishPage.click('#bind-submit');
  await englishPage.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('Binding successful'), null, { timeout: 5000 });
  await englishPage.locator('#entry-lang-switch [data-lang="zh"]').click();
  assert.match(await englishPage.textContent('#bind-status'), /绑定成功/);
  await englishPage.locator('#entry-lang-switch [data-lang="en"]').click();
  assert.match(await englishPage.textContent('#bind-status'), /Binding successful/);
  await englishPage.close();
  assert.deepEqual(errors, []);
  console.log('browser-mobile-i18n: ok');
} finally {
  await browser?.close();
  await close(server);
  await close(hub.server);
  rmSync(root, { recursive: true, force: true });
}
