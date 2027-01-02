// 网页控制台中英双语浏览器回归：临时目录 + 假 Hub + 临时 profile。
// 覆盖：默认中文逐字原样；顶栏切换即时生效（无需刷新）；英文模式各视图无残留中文界面文案；刷新后保持；切回中文还原。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { buildDagProgressView } from '../src/overview-progress.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const tempRoot = path.resolve('.tmp');
mkdirSync(tempRoot, { recursive: true });
const root = mkdtempSync(path.join(tempRoot, 'console-i18n-data-'));
const profile = mkdtempSync(path.join(tempRoot, 'console-i18n-profile-'));
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] };
const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
const sessions = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [], serviceRestart: null }, sessions);
const url = await listen(server);

// 页面内一次性收集可见文本与可见属性里的中文（语言切换控件本身双语书写，跳过）。
const leftovers = (page, skip = '') => page.evaluate(skipSelector => {
  const han = /[㐀-鿿]/;
  const found = new Set();
  const excluded = node => (skipSelector && node.closest(skipSelector));
  const visible = node => !excluded(node) && !node.closest('[hidden], [data-i18n-skip], template, dialog:not([open])') && (node.offsetParent !== null || node.tagName === 'OPTION');
  for (const node of document.body.querySelectorAll('*')) {
    if (['SCRIPT', 'STYLE'].includes(node.tagName) || !visible(node)) continue;
    for (const child of node.childNodes) if (child.nodeType === 3 && han.test(child.data)) found.add(child.data.trim());
    for (const name of ['placeholder', 'title', 'aria-label']) { const value = node.getAttribute(name); if (value && han.test(value)) found.add(`@${name}=${value}`); }
  }
  return [...found];
}, skip);

let context;
let pluginFixtures = [{ id: 'demo', name: '用户插件', description: '用户说明', enabled: true, hasPanel: true, transport: 'http', toolsCount: 2, source: { kind: 'imported', host: 'codex' }, envRefs: ['MY_KEY'] }];
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => { errors.push(error.message); console.error(error.message); });
  await page.route('**/api/admin/platform-models', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch();
    const data = await response.json();
    data.routing = [{ name: '用户项目', routes: [{ role: 'review', tier: 'light', to: '用户执行者', detoured: true }] }];
    await route.fulfill({ response, json: data });
  });
  await page.route('**/api/session-plugins', async route => {
    await route.fulfill({ json: { plugins: pluginFixtures } });
  });
  await page.goto(url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('已连接'));

  // 默认中文：与原版一致。
  assert.equal(await page.getAttribute('#lang-switch [data-lang="zh"]', 'aria-pressed'), 'true');
  assert.equal(await page.getAttribute('html', 'lang'), 'zh-CN');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');
  assert.equal(await page.textContent('#progress-title'), '项目任务进度');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), '搜索会话');

  // 即时切换到英文：静态与动态文案都更新，不刷新页面。
  await page.evaluate(() => { window.__noReload = true; });
  await page.click('#lang-switch [data-lang="en"]');
  for (const width of [768, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    const content = await page.evaluate(() => ({
      device: getComputedStyle(document.querySelector('.device-entry-text'), '::before').content,
      manage: getComputedStyle(document.querySelector('.project-manage-label'), '::before').content,
    }));
    assert.equal(content.device, '"Devices"');
    assert.equal(content.manage, '"Manage"');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 2), true, `${width}px 英文页面不应横向溢出`);
  }
  await page.setViewportSize({ width: 1280, height: 900 });
  assert.equal(await page.evaluate(() => window.__noReload), true, '切换语言不应刷新页面');
  assert.equal(await page.getAttribute('html', 'lang'), 'en');
  assert.equal(await page.textContent('[data-view="overview"]'), 'Overview');
  assert.equal(await page.textContent('#progress-title'), 'Project task progress');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), 'Search sessions');
  assert.match(await page.textContent('#connection'), /Connected/);
  const subscriptionText = await page.evaluate(async () => {
    const { renderRuns } = await import('/views.mjs');
    return renderRuns({ runs: [{ id: 'billing-fixture', state: 'done', rule: '用户规则', usage: { billing: { subscription: 1 }, input: 30, output: 10 } }] })[0].textContent;
  });
  assert.match(subscriptionText, /Subscription usage.*Cost not reported by usage.*40 Token/);
  assert.match(subscriptionText, /用户规则/);
  const billingAcrossViews = await page.evaluate(async () => {
    const usage = { billing: { subscription: 1 }, input: 30, output: 10, tokens: 40 };
    const [{ formatCost }, { billingText, projectUsageText }, { formatUsage }, { archiveUsageText }, { chainUsageText }] = await Promise.all([
      import('/format.mjs'), import('/status-sections.mjs'), import('/dag-model.mjs'), import('/archive-view.mjs'), import('/views.mjs'),
    ]);
    return [formatCost(usage), billingText({ usage }), projectUsageText('用户项目', usage), formatUsage(usage), archiveUsageText(usage), chainUsageText(usage)];
  });
  for (const text of billingAcrossViews) assert.match(text, /Subscription usage.*Cost not reported by usage/);
  const chineseSubscription = await page.evaluate(async () => {
    const { setLang } = await import('/i18n.mjs');
    const { billingText } = await import('/status-sections.mjs');
    setLang('zh');
    const text = billingText({ usage: { billing: { subscription: 1 }, input: 30, output: 10 } });
    setLang('en');
    return text;
  });
  assert.equal(chineseSubscription, '套餐用量 · 费用不按量上报 · 40 Token');
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.getElementById('refresh')?.textContent === 'Refresh' && document.body.textContent?.includes('Refreshed '));
  const capacityText = await page.evaluate(async () => {
    const { renderCapacityStatus } = await import('/views.mjs');
    return renderCapacityStatus({ dags: [{ planId: '用户计划', dispatchStatus: { counts: { runnableUndispatched: 2, dependencyWaiting: 1 }, limits: { effective: 3 } } }] })[0].textContent;
  });
  assert.match(capacityText, /用户计划.*Ready to dispatch 2.*Waiting for dependencies 1.*Effective concurrency limit 3/);
  const projectCounts = await page.evaluate(async () => {
    const { projectStatusChips } = await import('/views.mjs');
    return projectStatusChips('/work/用户项目')[0].textContent;
  });
  assert.match(projectCounts, /Waiting to retry 0.*Done today 0.*0 cards need you.*Cost today/);
  const removal = await page.evaluate(async () => {
    const { renderProjectManageBody } = await import('/views.mjs');
    return renderProjectManageBody({ confirmRemove: { name: '用户项目', activeDagRuns: 2, activeSessions: 1 } }).textContent;
  });
  assert.match(removal, /Remove “用户项目”.*2 active DAG.*1 active session/s);
  assert.match(removal, /does not delete.*local.*GitHub/i);
  const registeredProjects = await page.evaluate(async () => {
    const { renderProjectManageBody } = await import('/views.mjs');
    return renderProjectManageBody({ registered: [{ name: '用户项目', path: '/项目', source: 'imported', wiringFailedReason: '原始原因' }] }).textContent;
  });
  assert.match(registeredProjects, /Registered projects.*用户项目.*Manually added/s);
  assert.match(registeredProjects, /Rules need wiring.*原始原因.*Remove/s);
  const candidates = await page.evaluate(async () => {
    const { renderProjectManageBody } = await import('/views.mjs');
    return renderProjectManageBody({ mode: 'candidates', candidates: [{ candidateKey: 'one', name: '用户仓库', path: '/项目' }], selectedKeys: new Set(['one']) }).textContent;
  });
  assert.match(candidates, /Scan local projects.*用户仓库.*Selected.*Import/s);
  const projectPreview = await page.evaluate(async () => {
    const { renderProjectCreatePreview } = await import('/views.mjs');
    return renderProjectCreatePreview('demo', '/用户', 'demo', 'private').textContent;
  });
  assert.match(projectPreview, /Will create:.*\/用户\/demo.*GitHub private repository demo/is);
  const recon = await page.evaluate(async () => {
    const { renderMissionReconStatus } = await import('/views.mjs');
    return renderMissionReconStatus({ mission: { prs: [{ repo: '用户/repo', number: 42, state: 'MERGED' }] }, missionReconciliation: { prs: { x: { repo: '用户/repo', number: 42, state: 'UNKNOWN', verified: false } } } }).textContent;
  });
  assert.match(recon, /PR status verification.*Unable to read.*#42 用户\/repo.*previously: Merged/is);
  const designCard = await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    return renderSessionCard({ id: 'design-test', kind: 'design', status: 'idle', project: '/用户项目', planApproved: false }).textContent;
  });
  assert.match(designCard, /Project · 用户项目.*Design review.*Confirm plan/is);
  assert.match(designCard, /Send.*Artifacts.*Confirm execution scope.*Close session/is);
  const dualTrack = await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    return renderSessionCard({ id: 'dual', kind: 'design', status: 'idle', dualTrackChallenge: { engineeringFixes: ['a'], boldProposals: ['b', 'c'] } }).textContent;
  });
  assert.match(dualTrack, /Dual-track summary.*Track A.*1.*Track B.*2/is);
  const projectLabels = await page.evaluate(async () => {
    const { safeProjectForCard } = await import('/views.mjs');
    return [safeProjectForCard({ rule: '调度会话执行' }), safeProjectForCard({ projectLabel: '未识别' })];
  });
  assert.deepEqual(projectLabels, ['Unrecognized', '未识别']);
  const auditCard = await page.evaluate(async () => {
    const { renderSourceAuditCards } = await import('/views.mjs');
    return renderSourceAuditCards([{ id: 'audit', projectLabel: '用户项目', findings: [{ id: 'one', title: '原始发现', benefit: '用户收益', risk: '用户风险', evidenceRef: '证据路径' }] }])[0].textContent;
  });
  assert.match(auditCard, /用户项目.*Awaiting confirmation.*原始发现.*Expected benefit: 用户收益.*Risk: 用户风险.*Evidence: 证据路径.*Approve selected/is);
  const auditProgress = await page.evaluate(async () => {
    const { renderSourceAuditProgress } = await import('/views.mjs');
    return renderSourceAuditProgress({ active: [{ id: 'a', projectLabel: '用户项目', round: 1, maxRounds: 2 }], history: [{ id: 'b', projectLabel: '用户项目', error: '用户错误' }] }).map(node => node.textContent).join(' ');
  });
  assert.match(auditProgress, /Background source audit · 用户项目.*round 1\/2.*Recent source audit history.*Audit incomplete: 用户错误/is);
  const decision = await page.evaluate(async () => {
    const { renderCards } = await import('/views.mjs');
    const node = renderCards({ cards: [{ id: 'c', state: 'open', title: '用户问题', text: '用户说明', rule: '用户规则', options: ['用户选项'] }] })[0];
    return { text: node.textContent, placeholder: node.querySelector('textarea')?.placeholder };
  });
  assert.match(decision.text, /用户问题.*用户规则.*用户说明.*用户选项.*Send back to the scheduler.*Close.*Send answer/is);
  assert.match(decision.placeholder, /Type another answer/i);
  const attention = await page.evaluate(async () => {
    const { renderAttention } = await import('/views.mjs');
    return renderAttention({ runs: [], models: {} }, [], {}, [], [{ cardId: '42', revision: 2, at: '2026-01-01T00:00:00Z' }]).map(node => node.textContent).join(' ');
  });
  assert.match(attention, /Awaiting agent decision.*Sent back to scheduling.*Card #42.*sent back 2/is);
  const runText = await page.evaluate(async () => {
    const { renderRuns } = await import('/views.mjs');
    return renderRuns({ runs: [{ id: 5, rule: '用户规则', state: 'claimed', link: 'https://example.com', summary: '用户原文' }] })[0].textContent;
  });
  assert.match(runText, /用户规则.*用户原文.*Open original session.*Stop this run/);
  const promptText = await page.evaluate(async () => {
    const { openInlinePrompt } = await import('/views.mjs');
    const host = document.createElement('div');
    document.body.append(host);
    const result = openInlinePrompt(host, { allowEmpty: false });
    host.querySelector('[data-inline-action="confirm"]').click();
    const text = host.textContent;
    host.querySelector('[data-inline-action="cancel"]').click();
    await result;
    host.remove();
    return text;
  });
  assert.match(promptText, /Enter a description.*Enter a value.*Cancel.*Confirm/);
  const fallbackDagRun = {
    runId: 'dagrun-fallback-en',
    nodeId: '__root__',
    role: 'root',
    project: '/work/example',
    planId: 'example',
    status: 'running',
    nodes: [{ id: 'n1', title: 'Build API', depends_on: [], contract: { output: 'User deliverable' } }],
    publish: { nodes: { n1: { state: 'dev', slot: 1, branch: 'feat/n1' } } },
  };
  const fallbackProgress = JSON.parse(JSON.stringify(buildDagProgressView(fallbackDagRun)));
  const dagListRoute = route => route.fulfill({ json: { runs: [{ runId: 'dagrun-fallback-en', project: '/work/example', planId: 'example', status: 'running' }], creations: [] } });
  const dagDetail404Route = route => route.fulfill({ status: 404, json: { error: 'Not found' } });
  const serialProgressRoute = route => route.fulfill({ json: { chains: [], dagRuns: [fallbackProgress], dagRunsMeta: { skipped: 0, degraded: false, reason: null } } });
  await page.route('**/api/dag-runs', dagListRoute);
  await page.route('**/api/dag-runs/dagrun-fallback-en', dagDetail404Route);
  await page.route('**/api/serial-progress', serialProgressRoute);
  await page.locator('#refresh').click();
  await page.waitForSelector('#dag-overview-list [data-dag-run="dagrun-fallback-en"]');
  const fallbackOverview = await page.locator('#dag-overview-list [data-dag-run="dagrun-fallback-en"]').textContent();
  assert.match(fallbackOverview, /example · 1 nodes · Wave 1\/1/);
  assert.match(fallbackOverview, /In development/);
  assert.match(fallbackOverview, /Output contract: User deliverable/);
  assert.doesNotMatch(fallbackOverview, /[\u3400-\u9fff]/);
  await page.locator('#dag-overview-list [data-dag-open="dagrun-fallback-en"]').click();
  await page.waitForSelector('#dag-detail [data-dag-node="n1"]');
  await page.locator('#dag-detail [data-dag-node="n1"]').click();
  const fallbackDetail = await page.locator('#dag-detail').textContent();
  assert.match(fallbackDetail, /example · 1 nodes · Wave 1\/1/);
  assert.match(fallbackDetail, /Wave 1/);
  assert.match(fallbackDetail, /In development/);
  assert.match(fallbackDetail, /Output contract: User deliverable/);
  assert.doesNotMatch(fallbackDetail, /[\u3400-\u9fff]/);
  await page.unroute('**/api/dag-runs', dagListRoute);
  await page.unroute('**/api/dag-runs/dagrun-fallback-en', dagDetail404Route);
  await page.unroute('**/api/serial-progress', serialProgressRoute);
  await page.click('[data-view="overview"]');
  await page.locator('#refresh').click();
  await page.waitForFunction(() => !document.querySelector('#dag-overview-list [data-dag-run="dagrun-fallback-en"]'));

  for (const view of ['overview', 'rules', 'sessions', 'runs', 'cards', 'admin']) {
    await page.click(`[data-view="${view}"]`);
    await page.waitForTimeout(300);
    // 管理后台平台卡片含服务端下发的探测证据原文（数据，非界面文案），只核对界面骨架。
    assert.deepEqual(await leftovers(page, view === 'admin' ? '#admin-platform-models' : ''), [], `英文模式「${view}」视图仍有中文界面文案`);
  }
  await page.getByRole('heading', { name: 'Actual dispatch' }).waitFor();
  const routing = page.locator('tr[data-project="用户项目"]');
  assert.match(await routing.textContent(), /用户项目.*Review.*Light tier.*用户执行者.*Detour active/);
  const adminText = await page.locator('#admin-platform-models').textContent();
  assert.ok(adminText.includes('New session default tiers'));
  assert.equal(adminText.includes('新建会话默认档位'), false);

  // 弹窗：新建会话、新建规则。
  await page.click('[data-view="sessions"]');
  await page.click('#session-new');
  await page.waitForSelector('#new-session-dialog[open]');
  assert.deepEqual(await leftovers(page), [], '英文模式新建会话弹窗仍有中文');
  await page.keyboard.press('Escape');
  await page.click('#session-plugins-entry');
  await page.waitForSelector('.plugin-row[data-plugin-id="demo"]');
  assert.match(await page.textContent('.plugin-row[data-plugin-id="demo"]'), /用户插件.*Panel available.*用户说明.*2 tools/);
  await page.click('#lang-switch [data-lang="zh"]');
  assert.match(await page.textContent('.plugin-row[data-plugin-id="demo"]'), /用户插件.*带面板.*用户说明.*2 个工具/);
  await page.click('#lang-switch [data-lang="en"]');
  await page.click('#session-plugins-entry');
  pluginFixtures = [];
  await page.click('#session-plugins-entry');
  await page.waitForFunction(() => document.querySelector('#session-plugin-pane .plugin-empty')?.textContent.includes('No plugins installed'));
  await page.click('#session-plugins-entry');

  // 刷新后保持英文。
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent.includes('Connected'));
  assert.equal(await page.getAttribute('#lang-switch [data-lang="en"]', 'aria-pressed'), 'true');
  assert.equal(await page.textContent('[data-view="rules"]'), 'Scheduling rules');

  // 切回中文：逐字还原。
  await page.click('#lang-switch [data-lang="zh"]');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');
  assert.equal(await page.textContent('#progress-title'), '项目任务进度');
  assert.equal(await page.getAttribute('#session-search', 'placeholder'), '搜索会话');
  assert.match(await page.textContent('#connection'), /已连接/);
  await page.reload();
  assert.equal(await page.getAttribute('#lang-switch [data-lang="zh"]', 'aria-pressed'), 'true');
  assert.equal(await page.textContent('[data-view="overview"]'), '总览');

  const desktopPage = await context.newPage();
  await desktopPage.addInitScript(() => {
    window.nomotoDesktop = { isDesktop: true, onLanguageChange(listener) { window.__desktopLanguage = listener; } };
  });
  await desktopPage.goto(url);
  await desktopPage.waitForFunction(() => typeof window.__desktopLanguage === 'function');
  assert.equal(await desktopPage.isHidden('#lang-switch'), true);
  // atomic-ok: desktopPage is a Playwright Page, not an element locator.
  await desktopPage.evaluate(() => window.__desktopLanguage('en'));
  assert.equal(await desktopPage.getAttribute('html', 'lang'), 'en');
  assert.equal(await desktopPage.textContent('[data-view="overview"]'), 'Overview');
  // atomic-ok: desktopPage is a Playwright Page, not an element locator.
  await desktopPage.evaluate(() => window.__desktopLanguage('zh'));
  assert.equal(await desktopPage.textContent('[data-view="overview"]'), '总览');
  await desktopPage.close();
  assert.deepEqual(errors, []);
  console.log('browser-i18n: ok');
} finally {
  await context?.close();
  await close(server); await close(hub.server);
  rmSync(root, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
}
