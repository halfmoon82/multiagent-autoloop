// DAG 生产 UI 浏览器验收：授权范围确认 → 创建 → 总览分组/详情，桌面 1440×900 与移动 390×844。
// 使用真实 dagService + 临时 Git 仓库 + 假 Hub，不调用任何真实模型。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { buildDagProgressView } from '../src/overview-progress.mjs';
import { createRunStore } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
// capacity-ui P2-1/P2-2 总览面回归套件：本文件是 npm run test:browser 的主链入口，复用总览用例保证 CI 必跑（不改 package.json）。
import { runBrowserOverviewTests } from './browser-overview.spec.mjs';
import { runBrowserSessionCreateTests } from './browser-session-create.spec.mjs';
import './browser-scheduling-rework.spec.mjs';
import { runBrowserArtifactsTests } from './browser-artifacts.spec.mjs';

// 预检需要的能力记录：vibe 5.2.7 `vibe attest` 真实写出的形态（测试夹具，非控制台代写）。
function attestRecord() {
  return {
    adapter_id: 'codex',
    facts: {
      'codex.agent': true, 'codex.shell': true, 'codex.subprocess': true, 'codex.worktree': true,
      'codex.visible_task.create': false, 'codex.visible_task.enter': false,
      'codex.visible_task.resume': false, 'codex.visible_task.wait': false,
      'codex.in_session_sdd': true,
    },
    observed_at: new Date().toISOString(),
    provenance: 'browser spec fixture',
    schema_version: 1,
    session_id: 'browser-spec',
  };
}

const root = mkdtempSync(path.join(tmpdir(), 'dag-ui-data-'));
const profile = mkdtempSync(path.join(tmpdir(), 'dag-ui-profile-'));
const project = path.join(root, 'demo-repo'); mkdirSync(path.join(project, '.git'), { recursive: true });
const XSS = '<img src=x onerror="window.__xss=1">恶意标题';
const nodes = [
  { id: 'a', title: '账户模型', depends_on: [], contract: { input: 'i', output: '租户账户表', error_behavior: 'e', acceptance_example: 'x', files: ['src/a.mjs'] } },
  { id: 'b', title: XSS, depends_on: ['a'], contract: { input: 'i', output: '计费规则', error_behavior: 'e', acceptance_example: 'x', files: ['src/b.mjs'] } },
  { id: 'c', title: '审计日志', depends_on: ['a'], contract: { input: 'i', output: '审计', error_behavior: 'e', acceptance_example: 'x', files: ['src/c.mjs'] } },
  { id: 'integration-review', title: '整合审查', depends_on: ['b', 'c'], contract: { input: 'i', output: '只读审查', error_behavior: 'e', acceptance_example: 'x', files: [] } },
];
const dir = path.join(project, '.vibe', 'plans', 'plan-one'); mkdirSync(dir, { recursive: true });
writeFileSync(path.join(dir, 'plan.json'), JSON.stringify({ plan_id: 'plan-one', complexity_band: 'complex', decisions: [] }));
writeFileSync(path.join(dir, 'nodes.json'), JSON.stringify(nodes));
writeFileSync(path.join(dir, 'product-spec.input.json'), JSON.stringify({ decisions: [] }));
const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: 'plan-one', complexity_band: 'complex', decisions: [] }, nodes });
// 预检需要的 vibe 状态：初始化 + 真实 attest 形态的能力记录（测试夹具，非控制台代写）。
mkdirSync(path.join(project, '.vibe'), { recursive: true });
writeFileSync(path.join(project, '.vibe', 'state.json'), JSON.stringify({ workflow_version: 4, execution_mode: 'sdd_first', session_gate: 's0_required', capability_contract_required: true }));
mkdirSync(path.join(project, '.vibe', 'provider-actions'), { recursive: true });
writeFileSync(path.join(project, '.vibe', 'provider-actions', 'capabilities-codex.json'), JSON.stringify(attestRecord()));
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));

const store = createRunStore({ directory: path.join(root, 'dag-runs') });
const dagService = createDagService({ root, store });
const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
const sessionsFake = {
  record: null,
  async list() { return this.record ? [this.record] : []; },
  async listArchived() { return []; },
  async start({ prompt, project, kind } = {}) {
    const now = new Date().toISOString();
    this.record = { id: 'design-session', sessionId: 'acp-design', agent: 'Codex ACP', cwd: project, project, kind: kind || 'design', status: 'idle', statusText: '待命', prompt: prompt || '', messages: [{ role: 'user', text: prompt || '', at: now }], liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: now, updatedAt: now };
    return this.record;
  },
  dispose() {},
};
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root], dagService }, sessionsFake);
const url = await listen(server);
let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage(); const errors = [];
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  const noOverflow = async label => assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, `${label}: 页面主体不得横向溢出`);
  await page.goto(url); await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  // IA 基线：主导航恰好 6 项（2026-11-19 主人确认 v3 设计稿新增「管理后台」）；「DAG 运行」「执行授权」不得作为顶级导航项，只能是情境屏幕
  assert.deepEqual((await page.locator('.navigation .nav-item').allInnerTexts()).map(text => text.replace(/\s+/g, ' ').trim()),
    ['总览', '调度规则', '会话管理', '执行轮次', '待我处理', '管理后台'], '主导航必须是基线六项');
  assert.equal(await page.locator('.navigation .nav-item', { hasText: 'DAG 运行' }).count(), 0, '「DAG 运行」不得出现在主导航');
  assert.equal(await page.locator('.navigation .nav-item', { hasText: '执行授权' }).count(), 0, '「执行授权」不得出现在主导航');
  assert.equal(await page.locator('#view-dag').isHidden(), true, 'DAG 是情境屏幕，默认隐藏');
  assert.equal(await page.locator('#view-authorize').isHidden(), true, '授权是情境屏幕，默认隐藏');

  // 总览：没有 DAG 时旧四组与串行进度仍在，DAG 分组不凭空出现
  assert.equal(await page.locator('#dag-overview-list .dag-project').count(), 0);
  await page.getByRole('heading', { name: '正在运行' }).waitFor();

  // 会话管理屏：左侧类型 tab + 列表，右侧工作区（新建会话流与语义分类保留）
  await page.getByRole('button', { name: '会话管理', exact: false }).click();
  await page.locator('.session-kind-tabs [data-kind="scheduling"]').waitFor();
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'design-desktop.png'), fullPage: true });
  await noOverflow('sessions-desktop');

  // 授权范围确认页（情境屏幕）：设计会话 →「确认执行范围」进入，逐项展示，确认前不可创建
  await page.locator('#session-new').click();
  await page.locator('#new-session-dialog').waitFor({ state: 'visible' });
  await page.locator('#new-session-project').selectOption(project);
  await page.locator('#new-session-request').fill('设计一个多租户计费方案并进入 PRD、DAG 与授权确认');
  await page.locator('[data-type-override="design"]').click();
  await page.waitForFunction(() => document.querySelector('#classification-title')?.textContent?.includes('设计会话'), null, { timeout: 5000 });
  await page.locator('#create-session').click();
  await page.locator('#session-workspace [data-action="design-authorize"]').waitFor({ timeout: 5000 });
  // 设计会话交付契约（AGENTS.md §10）：未放行时有「确认计划 · 放行落盘」，放行后按钮消失
  await page.locator('#session-workspace [data-action="approve-plan"]').waitFor({ timeout: 5000 });
  sessionsFake.record.planApproved = true;
  await page.waitForFunction(() => !document.querySelector('#session-workspace [data-action="approve-plan"]'), null, { timeout: 10000 });
  await page.locator('#session-workspace [data-action="design-authorize"]').click();
  assert.equal(await page.locator('#view-authorize').isVisible(), true);
  assert.equal(await page.locator('#view-sessions').isHidden(), true, '授权确认接管主区域，不再与导航页并列');
  await page.locator('#authorize-project').selectOption(project);
  await page.locator('#authorize-plan').fill('plan-one');
  await page.getByRole('button', { name: '读取计划与预检' }).click();
  await page.locator('[data-auth-repo]').waitFor();
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  assert.equal(await page.locator('#authorize-project option').first().textContent(), 'Select target repository');
  assert.equal(await page.locator('#authorize-project').inputValue(), project);
  assert.match(await page.locator('#authorize-body').textContent(), /nodes|authorization/i);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  assert.equal(await page.locator('[data-auth-repo]').innerText(), project);
  assert.equal(await page.locator('[data-auth-node]').count(), 4);
  assert.match(await page.locator('[data-auth-node="a"]').innerText(), /src\/a\.mjs/);
  assert.match(await page.locator('[data-auth-node="integration-review"]').innerText(), /只读审查，无写入/);
  assert.equal(await page.locator('input[data-action-id]').count(), 8);
  const excluded = await page.locator('.excluded-tags').innerText();
  for (const word of ['部署', '发布', '生产数据写入', '其他凭据', '对外通信']) assert.ok(excluded.includes(word), word);
  assert.match(await page.locator('.confirmation-summary').innerText(), /5 路/);
  assert.equal(await page.locator('#authorize-button').isDisabled(), true, '未勾选阅读前不能创建');
  assert.equal(await page.locator('[data-plan-digest]').innerText(), planDigest);
  assert.equal(await page.evaluate(() => window.__xss), undefined, '上游节点标题不得作为 HTML 执行');
  await noOverflow('authorize-desktop');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'authorize-desktop.png'), fullPage: true });

  await page.locator('#authorize-check').check();
  assert.equal(await page.locator('#authorize-button').isEnabled(), true);
  await page.locator('#authorize-button').click();
  await page.locator('#dag-detail .dag-detail').waitFor();
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('#dag-detail').textContent(), /Node|Wave|Status/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  assert.equal(await page.locator('.navigation .nav-item.active').count(), 0, '情境屏幕不点亮任何主导航项');
  assert.equal(hub.requests.some(r => r.url.includes('/v1/runs')), false, '创建 DAG 不触碰 Hub 旧通道');
  const runs = store.listRuns(); assert.equal(runs.length, 1);
  // 节点 PR：按发布器真实写法登记在根 run.prs（registerPr 新的、再把旧的标为被取代关闭），各轮 nodeRuns[].prs 保持为空。
  // 页面必须链到仍开着的 #7，不显示被取代的 #6；没有 PR 的节点如实显示「暂无 PR」（#142 回归）。
  const PR_OLD = 'https://github.com/example/demo/pull/6', PR_NEW = 'https://github.com/example/demo/pull/7';
  store.registerPr(runs[0].runId, 'a', PR_OLD);
  store.registerPr(runs[0].runId, 'a', PR_NEW);
  store.publishClosePr(runs[0].runId, 'a', PR_OLD, { supersededBy: PR_NEW });
  const prLinksIn = selector => page.evaluate(sel => [...document.querySelectorAll(`${sel} a`)].map(a => a.getAttribute('href')).filter(href => /\/pull\//.test(href || '')), selector);
  const textIn = selector => page.evaluate(sel => document.querySelector(sel)?.innerText || '', selector);
  assert.deepEqual(runs[0].authorizationSnapshot.allowedActions.includes('deploy'), false);

  // 总览分组：新 DAG 出现，旧区域保留
  await page.getByRole('button', { name: '总览', exact: true }).click();
  await page.locator('#dag-overview-list .dag-project').waitFor();
  assert.equal(await page.locator('#dag-overview-list .overview-ring').getAttribute('data-segments'), '4');
  assert.equal(await page.locator('#dag-overview-list .ring-seg').count(), 4);
  assert.match(await page.locator('#dag-overview-list .overview-ring-center').innerText(), /%/, 'DAG ring keeps the total percent center');
  // 环上颜色语义：同波次同色相，不同波次不同色相（a=第1波，b/c=第2波，整合=第3波）
  const ringStrokes = await page.locator('#dag-overview-list .ring-seg').evaluateAll(list => list.map(node => node.getAttribute('stroke')));
  const hueOf = stroke => Number(/hsl\((\d+)/.exec(stroke)?.[1]);
  assert.equal(hueOf(ringStrokes[1]), hueOf(ringStrokes[2]), 'same wave shares one hue');
  assert.notEqual(hueOf(ringStrokes[0]), hueOf(ringStrokes[1]), 'different waves use different hues');
  const dagRingLabels = await page.locator('#dag-overview-list .ring-label').evaluateAll(list => list.map(node => node.textContent));
  assert.equal(dagRingLabels.length, 4, 'each sector carries its node name');
  assert.equal(dagRingLabels[0], '账户模型');
  assert.equal(dagRingLabels[3], '整合审查');
  assert.equal(await page.locator('#dag-overview-list .ring-label img').count(), 0, 'ring labels stay plain text');
  assert.equal(await page.locator('#dag-overview-list .ring-divider.wave').count(), 2, 'wave boundaries use solid dividers');
  assert.equal(await page.locator('#dag-overview-list .ring-divider.node').count(), 1, 'nodes inside a wave use dashed dividers');
  // DAG 内圈进度弧：每节点一段轨道 + 状态完成度档填充（此时全 pending，无指针）
  assert.equal(await page.locator('#dag-overview-list .ring-inner-seg').count(), 4, 'DAG 每节点一段内圈轨道');
  assert.equal(await page.locator('#dag-overview-list .ring-pointer').count(), 0, '无活跃节点时不画指针');
  assert.match(await page.locator('#dag-overview-list .dag-project').innerText(), /待派发/);
  assert.match(await page.locator('#dag-overview-list .dag-project').innerText(), /费用未上报 · Token 未上报/);
  // 与串行链同一套项目级计数与用量行：等待重试 / 今日完成 / 待您处理 / 今日费用 + 项目今日 / 项目累计
  const dagCardText = await textIn('#dag-overview-list .dag-project');
  for (const label of ['等待重试 0', '今日完成 0', '待您处理 0 张', '今日费用', '项目今日', '项目累计']) assert.ok(dagCardText.includes(label), `DAG 卡片缺少「${label}」`);
  // DAG 总览与串行总览同构：环形扇区切换右侧单个节点详情，不离开总览
  const dagDetailTitle = page.locator('#dag-overview-list .overview-node-head strong');
  assert.equal(await dagDetailTitle.innerText(), '账户模型', 'default DAG detail shows the current pending node');
  await page.waitForFunction(url => [...document.querySelectorAll('#dag-overview-list .overview-node a')].some(a => a.getAttribute('href') === url), PR_NEW, { timeout: 6000 });
  const overviewLinksA = await prLinksIn('#dag-overview-list .overview-node');
  assert.ok(overviewLinksA.length >= 1 && overviewLinksA.every(href => href === PR_NEW), `overview node detail links only the live PR #7 (got ${overviewLinksA.join(', ')})`);
  assert.match(await textIn('#dag-overview-list .overview-node'), /查看 PR/, 'overview node detail labels the evidence as 查看 PR');
  // 定位、滚入视口、算坐标在页面内一次同步完成（总览每 2 秒整块重建，原先靠 6 次重试兜底撞上重建的情况）。
  // 随后按坐标点击：即使其间重建，新扇区位置相同照样命中。
  const dagPoint = await page.evaluate(radians => {
    const el = document.querySelector('#dag-overview-list .ring-seg[data-ring-node="b"]');
    if (!el) return null;
    el.scrollIntoView({ block: 'center' });
    const box = el.getBoundingClientRect();
    const r = parseFloat(el.getAttribute('r'));
    const stroke = parseFloat(el.getAttribute('stroke-width')) || 0;
    const scale = box.width / (2 * r + stroke);
    return { x: box.x + box.width / 2 + r * scale * Math.cos(radians), y: box.y + box.height / 2 + r * scale * Math.sin(radians) };
  }, (-90 + 1.5 * 90) * Math.PI / 180); // 4 个扇区里第 2 个（b）的中角
  assert.ok(dagPoint, 'DAG ring sector b must exist');
  await page.mouse.click(dagPoint.x, dagPoint.y);
  assert.equal(await dagDetailTitle.innerText(), XSS, 'clicking a DAG sector switches the detail');
  assert.deepEqual(await prLinksIn('#dag-overview-list .overview-node'), [], 'a node without a registered PR has no PR link');
  // 总览节点详情只在有 PR 时出现「查看 PR」链接（无 PR 不出文案）；「暂无 PR」文案在 DAG 详情的「证据」行断言
  assert.equal(await page.locator('#dag-overview-list .overview-node img').count(), 0, 'node title renders as text in the overview detail');
  assert.equal(await page.locator('#view-overview').isVisible(), true, 'DAG ring click stays on the overview');
  assert.equal(await page.locator('#view-dag').isVisible(), false, 'DAG ring click must not open the detail view');
  assert.equal(await page.evaluate(() => window.__xss), undefined);
  await page.getByRole('heading', { name: '项目任务进度' }).waitFor();
  // 同一活跃 DAG run 在总览只渲染一张卡（2026-11-30 主人定）：唯一入口是 #dag-overview-list 的信息全卡
  // （真实执行 Agent/模型 + 右上角「查看运行详情 →」）；#progress-list 只放串行链，不再重复渲染 DAG 行。
  assert.equal(await page.locator('#dag-overview-list .dag-project').count(), 1, '活跃 DAG 在总览只有一张卡');
  assert.equal(await page.locator('#progress-list [data-dag-run]').count(), 0, '项目进度列表不重复渲染 DAG 行');
  // serial-progress 的 dagRuns 只用于空态判断：无串行链但有在途 DAG 时，不显示「还没有节点计划」空态（下方 DAG 卡已表达进度）。
  assert.equal(await page.locator('#progress-list .empty').count(), 0, '有在途 DAG 时不显示串行链空态');
  assert.equal(await page.locator('#progress-state').isHidden(), true, '正常时进度区无横幅');
  // fake 一份带并行 run 的 serial-progress：不再产生第二份 DAG 渲染（指针/扇区交互由 #dag-overview-list 卡与单元测试覆盖）。
  const PARALLEL = { chains: [], dagRunsMeta: { skipped: 0, degraded: false, reason: null }, dagRuns: [{
    key: 'dag:par-run', kind: 'dag', id: 'par-run', runId: 'par-run', project, title: 'par-demo', subtitle: 'par-plan · 3 个节点', percent: 40,
    status: { kind: 'active', label: '进行中' }, groups: [], extra: { current: { id: 'p2', title: '并行乙' } },
    nodes: [
      { id: 'p1', title: '并行甲', state: 'accepted', status: { kind: 'done', label: '已合并', icon: '✓' }, wave: 1, groupOrder: 1, color: 'hsl(168, 52%, 27%)', summary: '' },
      { id: 'p2', title: '并行乙', state: 'dev', status: { kind: 'active', label: '开发中', icon: '●' }, wave: 2, groupOrder: 2, color: 'hsl(305, 52%, 50%)', summary: '' },
      { id: 'p3', title: '并行丙', state: 'review', status: { kind: 'review', label: '审阅中', icon: '◐' }, wave: 2, groupOrder: 2, color: 'hsl(305, 52%, 38%)', summary: '' },
    ] }] };
  await page.route('**/api/serial-progress', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(PARALLEL) }));
  await page.locator('#refresh').click();
  await page.waitForTimeout(800);
  assert.equal(await page.locator('#progress-list [data-dag-run]').count(), 0, 'fake 的 DAG run 也不再渲染进项目进度列表');
  assert.equal(await page.locator('#progress-list .empty').count(), 0, 'fake 在途 DAG 同样抑制串行链空态');
  assert.equal(await page.locator('#dag-overview-list .dag-project').count(), 1, 'DAG 卡仍只有一张（来自 /api/dag-runs）');
  // 降级：serial-progress 的 DAG 数据不可用不再影响总览（DAG 卡有自己的 #dag-state 横幅），进度区不出「仅显示串行链」提示。
  await page.unroute('**/api/serial-progress');
  await page.route('**/api/serial-progress', route => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ chains: [], dagRuns: [], dagRunsMeta: { skipped: 0, degraded: true, reason: 'DAG 运行目录缺失或不可读' } }) }));
  await page.locator('#refresh').click();
  await page.waitForFunction(() => document.querySelector('#progress-list .empty'), null, { timeout: 8000 });
  assert.equal(await page.locator('#progress-list [data-dag-run]').count(), 0, '降级时同样无 DAG 行');
  assert.ok(!/仅显示串行链/.test(await page.locator('#progress-state').innerText().catch(() => '')), '不再出现「仅显示串行链」提示');
  await page.unroute('**/api/serial-progress');
  await page.locator('#refresh').click();
  await page.waitForFunction(() => !document.querySelector('#progress-list .empty'), null, { timeout: 8000 });
  await noOverflow('overview-desktop');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'overview-desktop.png'), fullPage: true });

  // 详情页：节点卡片、摘要、Agent/模型如实标注；点节点出详情；XSS 标题以文本呈现
  await page.locator('#dag-overview-list [data-dag-open]').first().click();
  await page.locator('#dag-detail .dag-node').first().waitFor();
  assert.equal(await page.locator('#dag-detail .dag-node').count(), 4);
  await page.locator('#dag-detail [data-dag-node="b"]').click();
  assert.equal(await page.locator('#dag-node-detail h3').innerText(), XSS);
  assert.equal(await page.locator('#dag-node-detail img').count(), 0);
  assert.match(await page.locator('#dag-node-detail').innerText(), /模型待选择/);
  assert.match(await page.locator('#dag-node-detail').innerText(), /产出契约：计费规则|计费规则/);
  assert.match(await textIn('#dag-node-detail'), /暂无 PR/, 'DAG detail: node without PR says 暂无 PR');
  assert.deepEqual(await prLinksIn('#dag-node-detail'), [], 'DAG detail: node without PR has no PR link');
  await page.locator('#dag-detail [data-dag-node="a"]').click();
  await page.waitForFunction(() => document.querySelector('#dag-node-detail h3')?.textContent === '账户模型', null, { timeout: 6000 });
  assert.deepEqual(await prLinksIn('#dag-node-detail'), [PR_NEW], 'DAG detail: node links the live PR #7, never the superseded #6');
  await page.locator('#dag-detail [data-dag-node="b"]').click();
  assert.match(await page.locator('.run-metrics').innerText(), /1 \/ 3|1 \/ 4|0 \/ 4/);
  await noOverflow('dag-desktop');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'dag-desktop.png'), fullPage: true });

  // 取消运行：写操作带标记头，服务端记录取消请求
  await page.getByRole('button', { name: '取消运行', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.dag-detail .title-with-badge')?.textContent.includes('取消中'));
  assert.equal(store.listRuns()[0].publish.cancelRequested, true);
  // 历史区默认折叠
  assert.equal(await page.locator('#dag-history-list').isHidden(), true);
  await page.locator('[data-dag-history-toggle]').click();
  assert.equal(await page.locator('#dag-history-list').isVisible(), true);

  // 移动端 390×844：导航只有 5 项，DAG/授权经情境触达
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '总览', exact: true }).click();
  await page.waitForTimeout(250);
  await noOverflow('overview-mobile');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'overview-mobile.png'), fullPage: true });
  await page.locator('#dag-overview-list [data-dag-open]').first().click();
  await page.waitForTimeout(250);
  await noOverflow('dag-mobile');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'dag-mobile.png'), fullPage: true });
  await page.getByRole('button', { name: '会话管理', exact: false }).click();
  await page.waitForTimeout(250);
  await noOverflow('sessions-mobile');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'design-mobile.png'), fullPage: true });
  await page.locator('#session-workspace [data-action="design-authorize"]').click();
  await page.waitForTimeout(250);
  await noOverflow('authorize-mobile');
  await page.screenshot({ path: path.join(process.env.DAG_SHOTS || root, 'authorize-mobile.png'), fullPage: true });
  assert.deepEqual(errors, []);
  const fallbackRun = { runId: 'dagrun-fallback-i18n', project: '/work/example', planId: 'example', status: 'running', createdAt: '2026-12-01T00:00:00Z', nodes: [{ id: 'node', title: '用户节点', contract: { output: 'User deliverable' } }], publish: { nodes: { node: { state: 'dev' } } } };
  const fallbackPage = await context.newPage();
  await fallbackPage.addInitScript(() => localStorage.setItem('autoloop.console.lang', 'en'));
  await fallbackPage.route('**/api/serial-progress', route => route.fulfill({ json: { chains: [], dagRuns: [buildDagProgressView(fallbackRun)] } }));
  await fallbackPage.route('**/api/dag-runs/dagrun-fallback-i18n', route => route.fulfill({ status: 404, json: { error: 'not found' } }));
  await fallbackPage.route(/\/api\/dag-runs(?:\?.*)?$/, route => route.fulfill({ json: { runs: [fallbackRun] } }));
  await fallbackPage.goto(url);
  await fallbackPage.waitForFunction(() => document.querySelector('#dag-overview-list')?.textContent.includes('Output contract: User deliverable'), null, { timeout: 15000 });
  const fallbackOverview = await fallbackPage.locator('#dag-overview-list').textContent();
  assert.match(fallbackOverview, /In development/);
  assert.doesNotMatch(fallbackOverview, /开发中|产出契约：|个节点/);
  await fallbackPage.locator('[data-dag-open="dagrun-fallback-i18n"]').click();
  await fallbackPage.waitForFunction(() => document.querySelector('#dag-detail')?.textContent.includes('Output contract: User deliverable'));
  const fallbackDetail = await fallbackPage.locator('#dag-detail').textContent();
  assert.match(fallbackDetail, /Wave 1/);
  assert.doesNotMatch(fallbackDetail, /开发中|第 1 波|产出契约：/);
  await fallbackPage.close();
  console.log('PASS browser-dag: authorize → create → overview group → detail → cancel, desktop+mobile, no console errors');
} finally {
  if (context) await context.close(); await close(server); await close(hub.server);
  rmSync(root, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
}

// ---- #67 execution-grants：轻量授权记录在 UI 呈现（独立用例，避免污染主流程）----
test('授权确认页呈现可选高风险动作收益/代价，DAG 详情显示轻量授权记录', async () => {
  const broot = mkdtempSync(path.join(tmpdir(), 'dag-grant-ui-'));
  const bprofile = mkdtempSync(path.join(tmpdir(), 'dag-grant-profile-'));
  const bproject = path.join(broot, 'demo-repo'); mkdirSync(path.join(bproject, '.git'), { recursive: true });
  const bnodes = [
    { id: 'a', title: '节点 A', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'x', files: ['src/a.mjs'] } },
  ];
  const bdir = path.join(bproject, '.vibe', 'plans', 'plan-one'); mkdirSync(bdir, { recursive: true });
  writeFileSync(path.join(bdir, 'plan.json'), JSON.stringify({ plan_id: 'plan-one', decisions: [], optionalHighRiskActions: ['deploy'] }));
  writeFileSync(path.join(bdir, 'nodes.json'), JSON.stringify(bnodes));
  writeFileSync(path.join(bdir, 'product-spec.input.json'), JSON.stringify({ decisions: [] }));
  writeFileSync(path.join(bproject, '.vibe', 'state.json'), JSON.stringify({ workflow_version: 4, execution_mode: 'sdd_first', session_gate: 's0_required', capability_contract_required: true }));
  mkdirSync(path.join(bproject, '.vibe', 'provider-actions'), { recursive: true });
  writeFileSync(path.join(bproject, '.vibe', 'provider-actions', 'capabilities-codex.json'), JSON.stringify(attestRecord()));
  writeFileSync(path.join(broot, 'rules.json'), JSON.stringify({ rules: [] }));
  const bstore = createRunStore({ directory: path.join(broot, 'dag-runs') });
  const bdagService = createDagService({ root: broot, store: bstore });
  const bhub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const bsessions = {
    record: null,
    async list() { return this.record ? [this.record] : []; },
    async listArchived() { return []; },
    async start({ prompt, project, kind } = {}) {
      const now = new Date().toISOString();
      this.record = { id: 'design-session', sessionId: 'acp-design', agent: 'Codex ACP', cwd: project, project, kind: kind || 'design', status: 'idle', statusText: '待命', prompt: prompt || '', messages: [{ role: 'user', text: prompt || '', at: now }], liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: now, updatedAt: now };
      return this.record;
    },
    dispose() {},
  };
  const bserver = createConsoleServer({ hubUrl: bhub.url, ownerKey: 'k', rulesFile: path.join(broot, 'rules.json'), root: broot, projectRoots: [broot], dagService: bdagService }, bsessions);
  const burl = await listen(bserver);
  let bctx;
  try {
    bctx = await chromium.launchPersistentContext(bprofile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
    const page = await bctx.newPage();
    page.on('dialog', dialog => dialog.accept());
    await page.goto(burl); await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
    await page.getByRole('button', { name: '会话管理', exact: false }).click();
    await page.locator('#session-new').click();
    await page.locator('#new-session-dialog').waitFor({ state: 'visible' });
    await page.locator('#new-session-project').selectOption(bproject);
    await page.locator('#new-session-request').fill('设计一个多租户计费方案并进入 PRD、DAG 与授权确认');
    await page.locator('[data-type-override="design"]').click();
    await page.waitForFunction(() => document.querySelector('#classification-title')?.textContent?.includes('设计会话'), null, { timeout: 5000 });
    await page.locator('#create-session').click();
    await page.locator('#session-workspace [data-action="design-authorize"]').waitFor({ timeout: 5000 });
    await page.locator('#session-workspace [data-action="design-authorize"]').click();
    await page.locator('#authorize-project').selectOption(bproject);
    await page.locator('#authorize-plan').fill('plan-one');
    await page.getByRole('button', { name: '读取计划与预检' }).click();
    await page.locator('[data-optional-grant="deploy"]').waitFor();
    // 默认关闭、收益与代价在页面呈现
    assert.equal(await page.locator('[data-optional-grant="deploy"]').isChecked(), false, '高风险动作默认关闭');
    const optText = await page.locator('[data-optional-grant="deploy"]').locator('..').innerText();
    const preview = await (await fetch(`${burl}/api/dag-plan?project=${encodeURIComponent(bproject)}&planId=plan-one`)).json();
    const deploy = preview.optionalActions.find(a => a.id === 'deploy');
    assert.ok(optText.includes(deploy.benefit), '收益文案呈现');
    assert.ok(optText.includes(deploy.cost), '代价文案呈现');
    // 勾选后创建 → 授权记录含 deploy
    await page.locator('[data-optional-grant="deploy"]').check();
    await page.locator('#authorize-check').check();
    await page.locator('#authorize-button').click();
    await page.locator('#dag-detail .dag-detail').waitFor();
    const runs = bstore.listRuns();
    assert.deepEqual(runs[0].authorizationSnapshot.optionalGrants, ['deploy']);
    // DAG 详情显示轻量授权记录
    assert.ok((await page.locator('#dag-detail').innerText()).includes('执行授权记录'), '详情须显示轻量授权记录');
    assert.ok((await page.locator('#dag-detail').innerText()).includes('部署'), '详情须列出已选高风险动作');
  } finally {
    if (bctx) await bctx.close(); await close(bserver); await close(bhub.server);
    rmSync(broot, { recursive: true, force: true }); rmSync(bprofile, { recursive: true, force: true });
  }
});

test('30 个终态 + 1 个在途时单次刷新只发 1 个详情请求；点开归档才按需拉详情；在途详情失败保留上次数据（#1003）', async () => {
  const hroot = mkdtempSync(path.join(tmpdir(), 'dag-hist-ui-'));
  const hprofile = mkdtempSync(path.join(tmpdir(), 'dag-hist-profile-'));
  const hproject = path.join(hroot, 'demo-repo'); mkdirSync(path.join(hproject, '.git'), { recursive: true });
  const hnodes = [
    { id: 'a', title: '节点甲', depends_on: [], contract: { input: 'i1', output: '产物甲', error_behavior: 'e1', acceptance_example: 'x1', files: ['src/a.mjs'] } },
    { id: 'b', title: '节点乙', depends_on: ['a'], contract: { input: 'i2', output: '产物乙', error_behavior: 'e2', acceptance_example: 'x2', files: ['src/b.mjs'] } },
  ];
  writeFileSync(path.join(hroot, 'rules.json'), JSON.stringify({ rules: [] }));
  const hstore = createRunStore({ directory: path.join(hroot, 'dag-runs') });
  const { ALLOWED_ACTIONS, ROOT_NODE } = await import('../src/dag-run.mjs');

  const histIds = [];
  for (let i = 1; i <= 30; i += 1) {
    const run = hstore.createRun({
      project: hproject, planId: `hist-plan-${i}`, planDigest: String(i).padStart(64, 'a'),
      nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: hnodes,
    });
    hstore.cancel(run.runId);
    histIds.push(run.runId);
  }
  const activeRun = hstore.createRun({
    project: hproject, planId: 'active-plan', planDigest: 'f'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: hnodes,
  });
  hstore.updateRun(activeRun.runId, {
    publish: {
      nodes: {
        a: { state: 'gated', gateReason: 'verify-failed' },
        b: { state: 'pending' },
      },
    },
  });

  const hdagService = createDagService({ root: hroot, store: hstore });
  const hhub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const hsessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const hserver = createConsoleServer({ hubUrl: hhub.url, ownerKey: 'k', rulesFile: path.join(hroot, 'rules.json'), root: hroot, projectRoots: [hroot], dagService: hdagService }, hsessions);
  const hurl = await listen(hserver);
  let hctx;
  try {
    hctx = await chromium.launchPersistentContext(hprofile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
    const page = await hctx.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    const detailRequests = [];
    page.on('request', req => {
      const m = new URL(req.url()).pathname.match(/^\/api\/dag-runs\/([^/]+)$/);
      if (m) detailRequests.push(decodeURIComponent(m[1]));
    });

    await page.goto(hurl);
    await page.locator('#dag-overview-list .dag-project').waitFor();

    // 1) 总览实时渲染活跃 DAG，但不得对任何历史 DAG 预拉详情；单次手动刷新只发 1 个在途详情请求
    assert.ok(detailRequests.includes(activeRun.runId), '活跃 DAG 必须拉取详情保持总览实时');
    assert.deepEqual(detailRequests.filter(id => histIds.includes(id)), [], '30 个历史 DAG 不得在轮询中预拉详情');
    const overviewText = await page.evaluate(() => document.getElementById('dag-overview-list')?.innerText || '');
    assert.match(overviewText, /调度处理中：本地验证连续未通过已暂停（待项目调度会话排查并换打法续跑）/, '工程闸门在总览卡片显示白话中文暂停说明');
    assert.doesNotMatch(overviewText, /verify-failed/, '总览卡片不得裸露内部状态码 verify-failed');
    assert.doesNotMatch(overviewText, /等待人工决策/, '工程闸门不得误标「等待人工决策」');

    detailRequests.length = 0;
    const singleRefreshDetail = page.waitForResponse(res => new URL(res.url()).pathname === `/api/dag-runs/${activeRun.runId}`);
    await page.locator('#refresh').click();
    await singleRefreshDetail;
    await page.waitForTimeout(200);
    assert.deepEqual(detailRequests, [activeRun.runId], '列表含 30 个终态 + 1 个在途时，单次刷新必须只发 1 个在途详情请求');

    // 2) 在途详情请求失败时保留上次成功数据，不得把在途卡清空
    await page.route(`**/api/dag-runs/${activeRun.runId}`, route => route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: '模拟远程中继超时' }) }));
    const failedActiveResp = page.waitForResponse(res => new URL(res.url()).pathname === `/api/dag-runs/${activeRun.runId}` && res.status() === 502);
    await page.locator('#refresh').click();
    await failedActiveResp;
    await page.waitForTimeout(200);
    const preservedOverview = await page.evaluate(() => ({
      cards: document.querySelectorAll('#dag-overview-list .dag-project').length,
      text: document.getElementById('dag-overview-list')?.innerText || '',
    }));
    assert.equal(preservedOverview.cards, 1, '在途详情请求失败时必须保留上次成功渲染的活跃 DAG 卡片');
    assert.match(preservedOverview.text, /active-plan/, '在途详情失败时上次数据不得清空');
    await page.unroute(`**/api/dag-runs/${activeRun.runId}`);

    // 3) 历史区默认折叠，且折叠态不预渲染历史行 DOM
    const collapsedState = await page.evaluate(() => ({
      hidden: document.getElementById('dag-history-list')?.hidden === true,
      rows: document.querySelectorAll('#dag-history-list .history-row').length,
      toggleText: document.querySelector('[data-dag-history-toggle]')?.textContent || '',
    }));
    assert.equal(collapsedState.hidden, true, '历史区默认折叠');
    assert.equal(collapsedState.rows, 0, '折叠态不得预渲染历史行 DOM');
    assert.match(collapsedState.toggleText, /已结束 30 个/);

    // 4) 进入 DAG 视图并展开历史区：按列表摘要渲染 30 行（含节点数），仍不拉历史详情
    await page.locator('#dag-overview-list [data-dag-open]').first().click();
    await page.locator('#dag-detail .dag-node').first().waitFor();
    const activeDetailText = await page.evaluate(() => document.getElementById('dag-detail')?.innerText || '');
    assert.match(activeDetailText, /调度处理中/, 'DAG 详情页工程闸门同样显示「调度处理中」');
    await page.locator('[data-dag-history-toggle]').click();
    await page.waitForFunction(() => document.querySelectorAll('#dag-history-list .history-row').length === 30);
    const expandedText = await page.evaluate(() => document.getElementById('dag-history-list')?.innerText || '');
    assert.match(expandedText, /hist-plan-1/);
    assert.match(expandedText, /2 节点/);
    assert.deepEqual(detailRequests.filter(id => histIds.includes(id)), [], '仅展开历史列表不应拉取历史详情');

    // 5) 点开一个历史运行：按需补齐该运行的完整详情（含节点与授权记录）
    const targetHist = histIds[0];
    await page.locator(`#dag-history-list [data-dag-open="${targetHist}"]`).click();
    await page.waitForFunction(plan => {
      const box = document.getElementById('dag-detail');
      return Boolean(box && box.textContent.includes(plan) && box.querySelectorAll('.dag-node').length === 2);
    }, 'hist-plan-1');
    const firstHistCount = detailRequests.filter(id => id === targetHist).length;
    assert.equal(firstHistCount, 1, '点开历史运行应按需拉取 1 次详情');
    assert.ok((await page.evaluate(() => document.getElementById('dag-detail')?.innerText || '')).includes('执行授权记录'));
    assert.deepEqual(detailRequests.filter(id => histIds.slice(1).includes(id)), [], '未点开的其余 29 个历史运行仍零请求');

    // 6) 历史详情加载失败时安全回退并提供重试入口，重试后可补齐
    const failHist = histIds[1];
    await page.route(`**/api/dag-runs/${failHist}`, route => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟历史详情失败' }) }));
    await page.locator(`#dag-history-list [data-dag-open="${failHist}"]`).click();
    await page.locator('[data-dag-detail-retry]').waitFor({ timeout: 5000 });
    const errText = await page.evaluate(() => document.getElementById('dag-detail')?.innerText || '');
    assert.match(errText, /模拟历史详情失败/);
    await page.unroute(`**/api/dag-runs/${failHist}`);
    await page.locator('[data-dag-detail-retry]').click();
    await page.waitForFunction(plan => {
      const box = document.getElementById('dag-detail');
      return Boolean(box && box.textContent.includes(plan) && box.querySelectorAll('.dag-node').length === 2);
    }, 'hist-plan-2');

    assert.deepEqual(pageErrors, [], `不得产生页面错误：${pageErrors.join('; ')}`);
  } finally {
    if (hctx) await hctx.close(); await close(hserver); await close(hhub.server);
    rmSync(hroot, { recursive: true, force: true }); rmSync(hprofile, { recursive: true, force: true });
  }
});

test('DAG 暂停文案人话化且节点复活/合并后不残留旧 gateReason（#766）', async () => {
  const groot = mkdtempSync(path.join(tmpdir(), 'dag-gate-wording-ui-'));
  const gprofile = mkdtempSync(path.join(tmpdir(), 'dag-gate-wording-profile-'));
  const gproject = path.join(groot, 'demo-repo'); mkdirSync(path.join(gproject, '.git'), { recursive: true });
  const gnodes = [
    { id: 'rework-node', title: '返工暂停节点', depends_on: [], contract: { input: 'i1', output: '返工节点产物', error_behavior: 'e1', acceptance_example: 'x1', files: ['src/a.mjs'] } },
    { id: 'sens-node', title: '敏感路径节点', depends_on: [], contract: { input: 'i2', output: '敏感节点产物', error_behavior: 'e2', acceptance_example: 'x2', files: ['src/b.mjs'] } },
    { id: 'revived-node', title: '复活已合并节点', depends_on: [], contract: { input: 'i3', output: '已合并正常产物', error_behavior: 'e3', acceptance_example: 'x3', files: ['src/c.mjs'] } },
  ];
  writeFileSync(path.join(groot, 'rules.json'), JSON.stringify({ rules: [] }));
  const gstore = createRunStore({ directory: path.join(groot, 'dag-runs') });
  const { ALLOWED_ACTIONS, ROOT_NODE } = await import('../src/dag-run.mjs');
  const activeRun = gstore.createRun({
    project: gproject, planId: 'gate-wording-plan', planDigest: 'd'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: gnodes,
  });
  gstore.updateRun(activeRun.runId, {
    publish: {
      nodes: {
        'rework-node': { state: 'gated', gateReason: 'outcome:rework' },
        'sens-node': { state: 'gated', gateReason: 'sensitive-path' },
        'revived-node': { state: 'accepted', gateReason: 'outcome:rework' },
      },
    },
  });
  const gdagService = createDagService({ root: groot, store: gstore });
  const ghub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const gsessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const gserver = createConsoleServer({ hubUrl: ghub.url, ownerKey: 'k', rulesFile: path.join(groot, 'rules.json'), root: groot, projectRoots: [groot], dagService: gdagService }, gsessions);
  const gurl = await listen(gserver);
  let gctx;
  try {
    gctx = await chromium.launchPersistentContext(gprofile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
    const page = await gctx.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.goto(gurl);
    await page.locator('#dag-overview-list .dag-project').waitFor();
    const overviewText = await page.evaluate(() => document.getElementById('dag-overview-list')?.innerText || '');
    assert.match(overviewText, /调度处理中：连续返工达上限已暂停（待项目调度会话整理审阅意见并换打法续跑）/);
    assert.doesNotMatch(overviewText, /outcome:rework/);

    await page.locator('#dag-overview-list [data-dag-open]').first().click();
    await page.locator('#dag-detail .dag-node').first().waitFor();

    await page.locator('#dag-detail [data-dag-node="rework-node"]').click();
    const reworkDetail = await page.evaluate(() => document.getElementById('dag-node-detail')?.innerText || '');
    assert.match(reworkDetail, /调度处理中：连续返工达上限已暂停（待项目调度会话整理审阅意见并换打法续跑）/);
    assert.doesNotMatch(reworkDetail, /outcome:rework/);

    await page.locator('#dag-detail [data-dag-node="sens-node"]').click();
    const sensDetail = await page.evaluate(() => document.getElementById('dag-node-detail')?.innerText || '');
    assert.match(sensDetail, /等待人工决策：触及敏感路径，需本人确认授权后继续/);
    assert.doesNotMatch(sensDetail, /sensitive-path/);

    await page.locator('#dag-detail [data-dag-node="revived-node"]').click();
    const revivedDetail = await page.evaluate(() => document.getElementById('dag-node-detail')?.innerText || '');
    assert.match(revivedDetail, /产出契约：已合并正常产物/);
    assert.doesNotMatch(revivedDetail, /调度处理中|等待人工决策|outcome:rework|连续返工/);

    // 复活进入 dev/review 同样不得残留历史 gateReason
    gstore.updateRun(activeRun.runId, {
      publish: {
        nodes: {
          'rework-node': { state: 'dev', gateReason: 'outcome:rework' },
          'sens-node': { state: 'review', gateReason: 'sensitive-path' },
          'revived-node': { state: 'accepted', gateReason: 'outcome:rework' },
        },
      },
    });
    const refreshed = page.waitForResponse(res => new URL(res.url()).pathname === `/api/dag-runs/${activeRun.runId}`);
    await page.locator('#refresh').click();
    await refreshed;
    await page.waitForFunction(() => document.getElementById('dag-detail')?.textContent?.includes('产出契约：返工节点产物'), null, { timeout: 6000 });
    await page.locator('#dag-detail [data-dag-node="rework-node"]').click();
    const devDetail = await page.evaluate(() => document.getElementById('dag-node-detail')?.innerText || '');
    assert.match(devDetail, /产出契约：返工节点产物/);
    assert.doesNotMatch(devDetail, /调度处理中|等待人工决策|outcome:rework|连续返工/);

    await page.locator('#dag-detail [data-dag-node="sens-node"]').click();
    const reviewDetail = await page.evaluate(() => document.getElementById('dag-node-detail')?.innerText || '');
    assert.match(reviewDetail, /产出契约：敏感节点产物/);
    assert.doesNotMatch(reviewDetail, /调度处理中|等待人工决策|sensitive-path/);

    assert.deepEqual(pageErrors, [], `不得产生页面错误：${pageErrors.join('; ')}`);
  } finally {
    if (gctx) await gctx.close(); await close(gserver); await close(ghub.server);
    rmSync(groot, { recursive: true, force: true }); rmSync(gprofile, { recursive: true, force: true });
  }
});

// capacity-ui（DAG 页）：DAG 视图必须按服务端可核验事实归因等待原因，
// 串行/依赖等待与失败阻塞不得被说成「容量不足」，无法核验时一律显示「待核验」。
test('browser: DAG 页调度状态区分空闲/活跃/串行等待/达上限/失败阻塞/未知', async () => {
  const croot = mkdtempSync(path.join(tmpdir(), 'dag-capacity-ui-'));
  const cprofile = mkdtempSync(path.join(tmpdir(), 'dag-capacity-profile-'));
  writeFileSync(path.join(croot, 'rules.json'), JSON.stringify({ rules: [] }));
  const cstore = createRunStore({ directory: path.join(croot, 'dag-runs') });
  const cdagService = createDagService({ root: croot, store: cstore });
  const chub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const csessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const cserver = createConsoleServer({ hubUrl: chub.url, ownerKey: 'k', rulesFile: path.join(croot, 'rules.json'), root: croot, projectRoots: [croot], dagService: cdagService }, csessions);
  const curl = await listen(cserver);

  // 当前场景注入点：只改 capacityStatus，其余快照字段保持服务端真实形态。
  let scenario = null;
  let cctx;
  try {
    cctx = await chromium.launchPersistentContext(cprofile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
    const page = await cctx.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.route(url => url.pathname.endsWith('/api/state'), async route => {
      try {
        const upstream = await route.fetch();
        const body = await upstream.json();
        body.capacityStatus = scenario;
        await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) });
      } catch {
        try { await route.abort(); } catch { /* context closing */ }
      }
    });

    await page.goto(curl);
    await page.locator('#dag-overview-list').waitFor();
    // DAG 视图默认隐藏：只等挂载，可见性由后续切到 DAG 视图的既有回归覆盖。
    await page.waitForFunction(() => Boolean(document.querySelector('#dag-capacity-status [data-capacity-status]')), null, { timeout: 10000 });

    const readCapacity = () => page.evaluate(() => {
      const box = document.getElementById('dag-capacity-status');
      const panel = box?.querySelector('[data-capacity-status]');
      const hint = box?.querySelector('[data-capacity-hint]');
      const metric = name => box?.querySelector(`.capacity-status-item[data-metric="${name}"] .capacity-status-value`)?.textContent || '';
      return {
        inDagView: Boolean(box?.closest('#view-dag')),
        reason: panel?.dataset.capacityStatus || '',
        state: panel?.dataset.capacityState || '',
        hint: hint?.textContent || '',
        text: box?.textContent || '',
        running: metric('running'),
        dispatchable: metric('dispatchable'),
        capacity: metric('capacity'),
        waiting: metric('waiting'),
      };
    });
    const applyScenario = async (next, expectedReason, expectedState) => {
      scenario = next;
      await page.locator('#refresh').click();
      await page.waitForFunction(
        ({ reason, state }) => {
          const panel = document.querySelector('#dag-capacity-status [data-capacity-status]');
          return panel?.dataset.capacityStatus === reason && panel?.dataset.capacityState === state;
        },
        { reason: expectedReason, state: expectedState },
        { timeout: 10000 },
      );
      return readCapacity();
    };

    // 四格文案与总览同源，不得因 DAG 页复用而丢格。
    const idle = await applyScenario({ running: 0, queued: 0, configuredCapacity: 8, dispatchable: null, waitingReason: 'none' }, 'none', 'idle');
    assert.equal(idle.inDagView, true, 'DAG 调度状态必须落在 DAG 视图内');
    assert.equal(idle.reason, 'none');
    for (const label of ['调度状态', '正在执行', '可立即派发', '已配置容量', '等待条件']) {
      assert.ok(idle.text.includes(label), `缺少指标格：${label}`);
    }
    assert.equal(idle.running, '0');
    assert.equal(idle.capacity, '8');
    assert.equal(idle.dispatchable, '待核验', '缺少可执行性证明时必须显示待核验');
    assert.equal(idle.waiting, '暂无排队任务');
    assert.match(idle.hint, /不代表容量不足/, '空闲不得被读成容量不足');

    const active = await applyScenario({ running: 2, queued: 0, configuredCapacity: 8, dispatchable: null, waitingReason: 'none' }, 'none', 'active');
    assert.equal(active.running, '2');
    assert.equal(active.waiting, '暂无排队任务');

    const serial = await applyScenario({ running: 1, queued: 3, configuredCapacity: 8, dispatchable: null, waitingReason: 'serial-wait' }, 'serial-wait', 'serial-wait');
    assert.equal(serial.reason, 'serial-wait');
    assert.equal(serial.waiting, '串行/依赖等待');
    assert.match(serial.hint, /串行等待/);
    assert.match(serial.hint, /不代表容量不足/, '串行等待必须显式声明不是容量不足');
    assert.doesNotMatch(serial.waiting, /容量/);

    const dependency = await applyScenario({ running: 1, queued: 1, configuredCapacity: 8, dispatchable: null, waitingReason: 'dependency-wait' }, 'dependency-wait', 'serial-wait');
    assert.equal(dependency.waiting, '串行/依赖等待');

    const reached = await applyScenario({ running: 8, queued: 2, configuredCapacity: 8, dispatchable: null, waitingReason: 'configured-capacity-reached' }, 'configured-capacity-reached', 'capacity-reached');
    assert.equal(reached.waiting, '已达配置上限');
    assert.match(reached.hint, /配置上限/);

    const blocked = await applyScenario({ running: 1, queued: 1, configuredCapacity: 8, dispatchable: null, waitingReason: 'failure-blocked' }, 'failure-blocked', 'failure-blocked');
    assert.equal(blocked.waiting, '失败任务阻塞');
    assert.match(blocked.hint, /并非容量不足/, '失败阻塞必须显式声明不是容量不足');

    const unverified = await applyScenario({ running: 1, queued: 2, configuredCapacity: 8, dispatchable: null, waitingReason: 'unverified' }, 'unverified', 'unverified');
    assert.equal(unverified.waiting, '有 2 个排队任务，原因待核验');
    assert.match(unverified.hint, /不误判为容量已满/);

    // 无法核验（服务端未给出 capacityStatus）：数值一律「待核验」，绝不显示 0 或凭空推断容量。
    const unknown = await applyScenario(null, 'unknown', 'unknown');
    assert.equal(unknown.reason, 'unknown');
    assert.equal(unknown.running, '待核验');
    assert.equal(unknown.capacity, '待核验');
    assert.equal(unknown.dispatchable, '待核验');
    assert.doesNotMatch(unknown.text, /正在执行\s*0/);
    assert.match(unknown.hint, /待核验/);

    assert.deepEqual(pageErrors, [], `不得产生页面错误：${pageErrors.join('; ')}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  } finally {
    if (cctx) await cctx.close(); await close(cserver); await close(chub.server);
    rmSync(croot, { recursive: true, force: true }); rmSync(cprofile, { recursive: true, force: true });
  }
});

// ---- capacity-ui P2-1/P2-2：总览面容量状态与主线 PR 核验回归（复用 browser-overview 全套用例，纳入 test:browser 主链）----
test('总览容量状态与会话主线抽屉 PR 核验回归：待核验不裸露 UNKNOWN、不误报为容量不足', async () => {
  await runBrowserOverviewTests();
});

// ---- #1626 新建/替换会话准确核对与错误边界分离回归（复用 browser-session-create，纳入 test:browser 主链）----
test('新建/替换会话冲突文案、错误边界分离与不确定态自动刷新核对回归', async () => {
  await runBrowserSessionCreateTests();
});

// ---- #1614 产物页中文小标签双来源（显式登记 + 默认推导）回归：复用 browser-artifacts 全端用例，纳入 test:browser 主链 ----
test('产物页中文小标签全端回归：桌面/窄屏/鸿蒙外屏/手机端显式与默认标签一致', async () => {
  await runBrowserArtifactsTests();
});

// ---- 鸿蒙版 DAG 页去除重复「调度状态」面板回归：隐藏鸿蒙 DAG 页 #dag-capacity-status，保留鸿蒙总览与网页版行为 ----
test('鸿蒙版 DAG 页隐藏重复调度状态卡片，保留总览页与普通网页版行为', async () => {
  const hroot = mkdtempSync(path.join(tmpdir(), 'harmony-dag-capacity-'));
  const hproject = path.join(hroot, 'demo-repo');
  mkdirSync(path.join(hproject, '.git'), { recursive: true });
  writeFileSync(path.join(hroot, 'rules.json'), JSON.stringify({ rules: [] }));
  const hhub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const hstore = createRunStore({ directory: path.join(hroot, 'dag-runs') });
  const hdagService = createDagService({ root: hroot, store: hstore });
  const hsessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const hserver = createConsoleServer({
    hubUrl: hhub.url,
    ownerKey: 'k',
    rulesFile: path.join(hroot, 'rules.json'),
    root: hroot,
    projectRoots: [hroot],
    dagService: hdagService,
  }, hsessions);
  let browser;
  try {
    const hurl = await listen(hserver);
    try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
    catch { browser = await chromium.launch({ headless: true }); }

    const scenario = { running: 2, queued: 0, configuredCapacity: 5, dispatchable: null, waitingReason: 'none' };
    const attachCapacityRoute = async page => {
      await page.route(u => u.pathname.endsWith('/api/state'), async route => {
        try {
          const upstream = await route.fetch();
          const body = await upstream.json();
          body.capacityStatus = scenario;
          await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) });
        } catch {
          try { await route.abort(); } catch { /* closing */ }
        }
      });
    };

    // 1) 鸿蒙壳 390×844：总览页保留 #capacity-status，DAG 页隐藏重复的 #dag-capacity-status 且无溢出
    {
      const hctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await hctx.newPage();
      const hErrors = [];
      const hServerErrors = [];
      page.on('pageerror', err => hErrors.push(err.message));
      page.on('response', res => { if (res.status() >= 500) hServerErrors.push(`${res.status()} ${res.url()}`); });
      await attachCapacityRoute(page);
      await page.goto(`${hurl}/?shell=harmony`, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(document.querySelector('#capacity-status [data-capacity-status]')), null, { timeout: 10000 });

      const overviewMetrics = await page.evaluate(() => {
        const el = document.querySelector('#capacity-status [data-capacity-status]');
        const rect = el?.getBoundingClientRect();
        const notice = document.getElementById('notice');
        return {
          shell: document.documentElement.dataset.shell || '',
          visible: Boolean(el && getComputedStyle(el).display !== 'none' && rect && rect.height > 0),
          text: el?.textContent || '',
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      assert.equal(overviewMetrics.shell, 'harmony');
      assert.equal(overviewMetrics.visible, true, '鸿蒙总览页必须保留调度状态面板');
      assert.ok(overviewMetrics.text.includes('调度状态') && overviewMetrics.text.includes('已配置容量'), '鸿蒙总览页调度状态四格完整');
      assert.equal(overviewMetrics.noticeHidden, true, `鸿蒙总览页顶部不得渲染报错横幅：${overviewMetrics.noticeText}`);
      assert.equal(overviewMetrics.overflow, false, '鸿蒙总览页不得横向溢出');

      await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
      await page.waitForFunction(() => document.getElementById('view-dag')?.hidden === false, null, { timeout: 10000 });
      await page.waitForFunction(() => Boolean(document.getElementById('dag-capacity-status')), null, { timeout: 10000 });
      const harmonyDagMetrics = await page.evaluate(() => {
        const cap = document.getElementById('dag-capacity-status');
        const style = cap ? getComputedStyle(cap) : null;
        const rect = cap?.getBoundingClientRect();
        const newDag = document.getElementById('dag-new');
        const auditBtn = document.getElementById('harmony-dag-source-audit');
        const stage = document.getElementById('harmony-dag-stage');
        const notice = document.getElementById('notice');
        return {
          capDisplay: style?.display || '',
          capHeight: rect?.height ?? -1,
          newDagVisible: Boolean(newDag && getComputedStyle(newDag).display !== 'none' && newDag.getBoundingClientRect().height > 0),
          auditVisible: Boolean(auditBtn && !auditBtn.hidden && getComputedStyle(auditBtn).display !== 'none' && auditBtn.getBoundingClientRect().height > 0),
          stageMounted: Boolean(stage),
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        };
      });
      assert.equal(harmonyDagMetrics.capDisplay, 'none', '鸿蒙 DAG 页必须隐藏重复的 #dag-capacity-status');
      assert.equal(harmonyDagMetrics.capHeight, 0, '鸿蒙 DAG 页隐藏后不留占位高度');
      assert.equal(harmonyDagMetrics.newDagVisible, true, '鸿蒙 DAG 页工具栏「新建 DAG」必须保留');
      assert.equal(harmonyDagMetrics.auditVisible, true, '鸿蒙 DAG 页工具栏「源码优化体检」必须保留');
      assert.equal(harmonyDagMetrics.stageMounted, true, '鸿蒙 DAG 舞台容器必须保留');
      assert.equal(harmonyDagMetrics.noticeHidden, true, `鸿蒙 DAG 页顶部不得渲染报错横幅：${harmonyDagMetrics.noticeText}`);
      assert.equal(harmonyDagMetrics.overflow, false, '鸿蒙 DAG 页不得横向溢出');
      assert.deepEqual(hServerErrors, [], `鸿蒙壳不得出现 5xx 响应：${hServerErrors.join('; ')}`);
      assert.deepEqual(hErrors, [], `鸿蒙壳不得产生页面错误：${hErrors.join('; ')}`);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await hctx.close();
    }

    // 2) 普通网页版（无 data-shell="harmony"）：DAG 页 #dag-capacity-status 保持可见
    {
      const wctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      const page = await wctx.newPage();
      const wErrors = [];
      page.on('pageerror', err => wErrors.push(err.message));
      await attachCapacityRoute(page);
      await page.goto(hurl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(document.querySelector('#dag-capacity-status [data-capacity-status]')), null, { timeout: 10000 });
      await page.evaluate(() => {
        const viewDag = document.getElementById('view-dag');
        if (viewDag) viewDag.hidden = false;
      });
      const webDagMetrics = await page.evaluate(() => {
        const cap = document.getElementById('dag-capacity-status');
        const rect = cap?.getBoundingClientRect();
        return {
          shell: document.documentElement.dataset.shell || '',
          display: cap ? getComputedStyle(cap).display : '',
          height: rect?.height ?? 0,
        };
      });
      assert.equal(webDagMetrics.shell, '');
      assert.notEqual(webDagMetrics.display, 'none', '普通网页版 DAG 页调度状态必须保留可见');
      assert.ok(webDagMetrics.height > 0, '普通网页版 DAG 页调度状态必须正常占位渲染');
      assert.deepEqual(wErrors, [], `普通网页版不得产生页面错误：${wErrors.join('; ')}`);
      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await wctx.close();
    }
  } finally {
    await browser?.close();
    await close(hserver);
    await close(hhub.server);
    rmSync(hroot, { recursive: true, force: true });
  }
});
