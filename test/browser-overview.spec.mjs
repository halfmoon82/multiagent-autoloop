// 总览 capacity-ui 浏览器回归（surface capacity-and-mission · 总览面）：
// ① #capacity-status 全部关键归因态（idle/active/serial-wait/dependency-wait/configured-capacity-reached/
//    failure-blocked/blocked-by-failures/unverified/unknown）：串行等待、失败阻塞、待核验/未知一律不得误报为「容量不足」；
// ② 既有四组总览（正在运行/等待重试/今日完成/待调度处理）与快照同源同值，不被容量面板破坏；
// ③ 普通/设计会话的主线进度（data-mission-progress）与手工项抽屉完整，调度会话不展示主线进度、无抽屉入口；
// ④ 桌面 1440×900 与窄屏 390×844 下 #capacity-status 可见、无横向溢出，全程无 console/pageerror。
// 场景注入与 browser-dag 的 DAG 页容量回归同法：page.route 拦截 /api/state，只改 capacityStatus，其余快照保持服务端真实形态。
// 原子纪律：轮询 2s 整块重建的区域，DOM 读取一律在单个 page.evaluate 内完成（test/browser-atomic-lint 守门）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { mergeMission } from '../src/session-mission.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'overview-capacity-ui-'));
const profile = mkdtempSync(path.join(tmpdir(), 'overview-capacity-profile-'));
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));

const nowIso = new Date().toISOString();
// 四组总览数据源：running=2（2 个 claimed）；等待重试=totals.queued+totals.retrying=3+1；
// 今日完成=totals.doneToday=9（hasMore 且 9 > 最大 run id 8，结算不得凭空改写该合计）；
// 待调度处理=runs 中 unknown+cancelled=1+1。
const hubState = {
  seq: 1,
  totals: { running: 2, queued: 3, retrying: 1, unknown: 5, doneToday: 9 },
  spending: { today: { rounds: 3, tokens: 500, cost: 0.25, missingCost: 0 } },
  cards: [],
  agents: [{ id: 'fake', name: '无模型 Agent', worker: 'test', online: true }],
  channels: [], lines: [],
  runs: [
    { id: 1, rule: '巡检', agent: 'fake', state: 'claimed', createdAt: nowIso, summary: '在途轮次一' },
    { id: 2, rule: '巡检', agent: 'fake', state: 'claimed', createdAt: nowIso, summary: '在途轮次二' },
    { id: 3, rule: '巡检', agent: 'fake', state: 'queued', createdAt: nowIso, summary: '排队一' },
    { id: 4, rule: '巡检', agent: 'fake', state: 'queued', createdAt: nowIso, summary: '排队二' },
    { id: 5, rule: '巡检', agent: 'fake', state: 'unknown', createdAt: nowIso, summary: '失联待核实' },
    { id: 6, rule: '巡检', agent: 'fake', state: 'cancelled', createdAt: nowIso, summary: '已停止' },
    { id: 7, rule: '巡检', agent: 'fake', state: 'done', finishedAt: nowIso, usage: { input: 30, output: 20, cost: 0.05 } },
    { id: 8, rule: '巡检', agent: 'fake', state: 'done', finishedAt: nowIso, usage: { input: 30, output: 20, cost: 0.05 } },
  ],
  timers: [],
  hasMore: true, nextBefore: 1,
};
const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? hubState : { ok: true }));

const makeMission = () => ({
  goal: '完成总览容量面板与主线回归',
  items: [
    { id: 'm1', text: '补齐容量状态面板', done: true },
    { id: 'm2', text: '跑通浏览器回归', done: true },
    { id: 'm3', text: '提交合并单', done: false },
    { id: 'm4', text: '登记独立审阅', done: false },
  ],
  authorizedScope: '改代码跑测试、提交合并单',
  ownerBoundary: '发布正式版、调整线上配置',
  updatedAt: nowIso,
});
const sessions = [
  { id: 'sess-overview-main', title: '容量面板主会话', kind: 'normal', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '做容量面板', messages: [{ role: 'user', text: '把容量面板做完。', at: nowIso }], mission: makeMission(), queue: [], createdAt: nowIso, updatedAt: nowIso },
  { id: 'sess-overview-design', title: '设计会话', kind: 'design', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '设计巡检方案', messages: [{ role: 'user', text: '先出设计稿', at: nowIso }], mission: makeMission(), queue: [], createdAt: nowIso, updatedAt: nowIso },
  { id: 'sess-overview-sched', title: '调度会话', kind: 'scheduling', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '调度 DAG', messages: [], mission: makeMission(), queue: [], createdAt: nowIso, updatedAt: nowIso },
];
const missionPuts = [];
const sessionsFake = {
  async list() { return sessions; },
  async listArchived() { return []; },
  async updateMission(id, patch) {
    missionPuts.push({ id, patch });
    const target = sessions.find(item => item.id === id);
    if (!target) throw Object.assign(new Error('会话不存在'), { status: 404 });
    target.mission = mergeMission(target.mission, patch);
    return { mission: target.mission, missionSummary: target.missionSummary };
  },
  dispose() {},
};
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'overview-test-owner-secret', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessionsFake);
const url = await listen(server);

let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('dialog', dialog => dialog.accept());
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });

  // 当前场景注入点：只改 capacityStatus，其余快照字段保持服务端真实形态。
  let scenario = { running: 0, queued: 0, configuredCapacity: 8, dispatchable: null, waitingReason: 'none' };
  await page.route(stateUrl => stateUrl.pathname.endsWith('/api/state'), async route => {
    const upstream = await route.fetch();
    const body = await upstream.json();
    body.capacityStatus = scenario;
    await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) });
  });

  await page.goto(url);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  await page.waitForFunction(() => Boolean(document.querySelector('#capacity-status [data-capacity-state]')), null, { timeout: 10000 });

  // ---------- ① #capacity-status 全部关键归因态 ----------
  const readCapacity = () => page.evaluate(() => {
    const box = document.getElementById('capacity-status');
    const panel = box?.querySelector('[data-capacity-status]');
    const hint = box?.querySelector('[data-capacity-hint]');
    const metric = name => box?.querySelector(`.capacity-status-item[data-metric="${name}"] .capacity-status-value`)?.textContent || '';
    return {
      inOverview: Boolean(box?.closest('#view-overview')),
      reason: panel?.dataset.capacityStatus || '',
      state: panel?.dataset.capacityState || '',
      hintText: hint?.textContent || '',
      text: box?.textContent || '',
      running: metric('running'),
      dispatchable: metric('dispatchable'),
      capacity: metric('capacity'),
      waiting: metric('waiting'),
    };
  });
  // 等待条件 = reason + state + waiting 格三者同时命中才算场景落地（相邻场景可能共享 state，只等 state 会穿过去的旧节点）。
  const applyScenario = async (next, expected) => {
    scenario = next;
    await page.locator('#refresh').click();
    await page.waitForFunction(wanted => {
      const panel = document.querySelector('#capacity-status [data-capacity-status]');
      if (!panel || panel.dataset.capacityStatus !== wanted.reason || panel.dataset.capacityState !== wanted.state) return false;
      const waiting = panel.querySelector('.capacity-status-item[data-metric="waiting"] .capacity-status-value')?.textContent || '';
      return waiting === wanted.waiting;
    }, expected, { timeout: 10000 });
    return readCapacity();
  };

  const idle = await applyScenario(
    { running: 0, queued: 0, configuredCapacity: 8, dispatchable: null, waitingReason: 'none' },
    { reason: 'none', state: 'idle', waiting: '暂无排队任务' },
  );
  assert.equal(idle.inOverview, true, '调度状态面板必须落在总览视图内');
  assert.equal(idle.state, 'idle');
  for (const label of ['调度状态', '正在执行', '可立即派发', '已配置容量', '等待条件']) {
    assert.ok(idle.text.includes(label), `缺少指标格：${label}`);
  }
  assert.equal(idle.running, '0');
  assert.equal(idle.capacity, '8');
  assert.equal(idle.dispatchable, '待核验', '缺少跨规则可执行性证明时必须显示待核验');
  assert.match(idle.hintText, /空闲/);
  assert.match(idle.hintText, /不代表容量不足/, '空闲不得被读成容量不足');

  const active = await applyScenario(
    { running: 2, queued: 0, configuredCapacity: 8, dispatchable: null, waitingReason: 'none' },
    { reason: 'none', state: 'active', waiting: '暂无排队任务' },
  );
  assert.equal(active.running, '2');
  assert.match(active.hintText, /正常推进/);

  const serial = await applyScenario(
    { running: 1, queued: 3, configuredCapacity: 8, dispatchable: null, waitingReason: 'serial-wait' },
    { reason: 'serial-wait', state: 'serial-wait', waiting: '串行/依赖等待' },
  );
  assert.equal(serial.waiting, '串行/依赖等待');
  assert.match(serial.hintText, /串行等待/);
  assert.match(serial.hintText, /不代表容量不足/, '串行等待必须显式声明不是容量不足');
  assert.doesNotMatch(serial.waiting, /容量/, '等待条件格不得出现容量字样');

  const dependency = await applyScenario(
    { running: 1, queued: 1, configuredCapacity: 8, dispatchable: null, waitingReason: 'dependency-wait' },
    { reason: 'dependency-wait', state: 'serial-wait', waiting: '串行/依赖等待' },
  );
  assert.equal(dependency.state, 'serial-wait', 'dependency-wait 归入串行等待展示态');
  assert.equal(dependency.waiting, '串行/依赖等待');

  const reached = await applyScenario(
    { running: 8, queued: 2, configuredCapacity: 8, dispatchable: null, waitingReason: 'configured-capacity-reached' },
    { reason: 'configured-capacity-reached', state: 'capacity-reached', waiting: '已达配置上限' },
  );
  assert.equal(reached.waiting, '已达配置上限');
  assert.match(reached.hintText, /配置上限/);

  const blocked = await applyScenario(
    { running: 1, queued: 1, configuredCapacity: 8, dispatchable: null, waitingReason: 'failure-blocked' },
    { reason: 'failure-blocked', state: 'failure-blocked', waiting: '失败任务阻塞' },
  );
  assert.equal(blocked.waiting, '失败任务阻塞');
  assert.match(blocked.hintText, /并非容量不足/, '失败阻塞必须显式声明不是容量不足');

  const blockedAlias = await applyScenario(
    { running: 1, queued: 1, configuredCapacity: 8, dispatchable: null, waitingReason: 'blocked-by-failures' },
    { reason: 'blocked-by-failures', state: 'failure-blocked', waiting: '失败任务阻塞' },
  );
  assert.equal(blockedAlias.state, 'failure-blocked', 'blocked-by-failures 归入失败阻塞展示态');
  assert.equal(blockedAlias.waiting, '失败任务阻塞');

  const unverified = await applyScenario(
    { running: 1, queued: 2, configuredCapacity: 8, dispatchable: null, waitingReason: 'unverified' },
    { reason: 'unverified', state: 'unverified', waiting: '有 2 个排队任务，原因待核验' },
  );
  assert.match(unverified.hintText, /不误判为容量已满/);
  assert.doesNotMatch(unverified.waiting, /容量/);

  const unverifiedNoQueued = await applyScenario(
    { running: 1, queued: null, configuredCapacity: null, dispatchable: null, waitingReason: 'unverified' },
    { reason: 'unverified', state: 'unverified', waiting: '调度状态待核验' },
  );
  assert.equal(unverifiedNoQueued.capacity, '待核验', '不可核验的配置容量必须显示待核验');
  assert.equal(unverifiedNoQueued.running, '1');

  // 无法核验（服务端未给出 capacityStatus）：数值一律「待核验」，绝不显示 0 或凭空推断容量。
  const unknown = await applyScenario(null, { reason: 'unknown', state: 'unknown', waiting: '调度状态待核验' });
  assert.equal(unknown.running, '待核验');
  assert.equal(unknown.capacity, '待核验');
  assert.equal(unknown.dispatchable, '待核验');
  assert.doesNotMatch(unknown.text, /正在执行\s*0/, '未知状态不得编造 0 执行数');
  assert.match(unknown.hintText, /待核验/);
  assert.match(unknown.hintText, /不误判为容量已满/, '未知状态不得误报为容量不足');

  // ---------- ② 既有四组总览：标签、数值与同源口径 ----------
  const summary = await page.evaluate(() => [...document.querySelectorAll('#summary .metric')].map(card => ({
    label: card.querySelector('.metric-label')?.textContent || '',
    value: card.querySelector('.metric-value')?.textContent || '',
    note: card.querySelector('.metric-note')?.textContent || '',
    attention: card.classList.contains('attention'),
  })));
  assert.deepEqual(summary.map(card => card.label), ['正在运行', '等待重试', '今日完成', '待调度处理'], '总览四组标签不得被容量面板改动');
  assert.deepEqual(summary.map(card => card.value), ['2', '4', '9', '2'], '四组数值必须与快照同源（2 claimed / 3 queued+1 retrying / doneToday 9 / unknown+cancelled 2）');
  assert.equal(summary[3].attention, true, '「待调度处理」格保留 attention 强调样式');
  assert.ok(summary[2].note.includes('Token'), '今日完成格保留 Token 合计说明');
  assert.ok(!(await page.evaluate(() => document.getElementById('summary').textContent)).includes('需要您处理'), '总览四格不得回退到「需要您处理」旧口径');

  // ---------- ③ 会话主线进度与手工项抽屉不被破坏 ----------
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]').click());
  await page.waitForFunction(() => Boolean(document.querySelector('.session-kind-tabs [data-kind="scheduling"]')));
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-overview-sched"]')));

  // 调度会话：有主线数据也不展示主线进度、无抽屉入口。
  const sched = await page.evaluate(() => {
    const item = document.querySelector('#session-items .session-item[data-session="sess-overview-sched"]');
    const preview = item?.querySelector('[data-session-preview]');
    return {
      progress: preview?.dataset.missionProgress ?? null,
      text: preview?.textContent || '',
      cardTrigger: Boolean(document.querySelector('.session-card[data-session="sess-overview-sched"] .mission-drawer-trigger')),
    };
  });
  assert.equal(sched.progress, null, '调度会话不得展示主线进度 data-mission-progress');
  assert.ok(!sched.text.startsWith('主线 '), `调度会话列表预览应保持原样：${sched.text}`);
  assert.equal(sched.cardTrigger, false, '调度会话不得有主线抽屉入口');

  // 普通会话：侧栏主线进度 + 抽屉手工项（勾选状态、边界、触发器计数）完整。
  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="normal"]').click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-overview-main"] [data-session-preview][data-mission-progress]')));
  const normalPreview = await page.evaluate(() => {
    const preview = document.querySelector('#session-items .session-item[data-session="sess-overview-main"] [data-session-preview]');
    return { progress: preview?.dataset.missionProgress || '', text: preview?.textContent || '', hit: preview?.classList.contains('mission-hit') === true };
  });
  assert.equal(normalPreview.progress, '2/4');
  assert.ok(normalPreview.text.includes('主线 2/4 · 完成总览容量面板与主线回归'), `侧栏应展示主线摘要与进度：${normalPreview.text}`);
  assert.equal(normalPreview.hit, true, '有主线目标的普通会话应标出 mission-hit');

  await page.evaluate(() => document.querySelector('.session-card[data-session="sess-overview-main"] .mission-drawer-trigger').click());
  await page.waitForFunction(() => Boolean(document.querySelector('#mission-panel-sess-overview-main .mission-check-item')));
  const drawer = await page.evaluate(() => {
    const panel = document.querySelector('#mission-panel-sess-overview-main');
    return {
      rows: [...panel.querySelectorAll('.mission-check-item')].map(row => ({
        id: row.dataset.missionItem || '',
        text: row.querySelector('.mission-check-text')?.textContent || '',
        checked: row.querySelector('input[type="checkbox"][data-mission-check]')?.checked === true,
      })),
      goal: panel.querySelector('.mission-goal-line')?.textContent || '',
      auth: panel.querySelector('.mission-bound-auth .mission-bound-text')?.textContent || '',
      owner: panel.querySelector('.mission-bound-owner .mission-bound-text')?.textContent || '',
      triggerLabel: document.querySelector('.session-card[data-session="sess-overview-main"] .mission-drawer-trigger')?.textContent || '',
    };
  });
  assert.equal(drawer.rows.length, 4, '手工项抽屉必须完整渲染 4 个手工项');
  assert.deepEqual(drawer.rows.map(row => row.checked), [true, true, false, false], '手工项勾选状态必须与主线数据一致');
  assert.equal(drawer.rows[2].id, 'm3');
  assert.ok(drawer.triggerLabel.includes('主线 (2/4)'), `抽屉触发器应带主线计数：${drawer.triggerLabel}`);
  assert.ok(drawer.goal.includes('完成总览容量面板与主线回归'));
  assert.ok(drawer.auth.includes('改代码跑测试'));
  assert.ok(drawer.owner.includes('发布正式版'));

  // 手工项可勾选保存（PUT 走真实服务端接口，本地假 sessions 落盘）。
  await page.evaluate(() => document.querySelector('#mission-panel-sess-overview-main input[data-mission-check="m3"]').click());
  await page.waitForFunction(() => document.querySelector('#mission-panel-sess-overview-main input[data-mission-check="m3"]')?.checked === true, null, { timeout: 10000 });
  assert.ok(missionPuts.some(put => put.id === 'sess-overview-main' && Array.isArray(put.patch?.items)), '手工项勾选必须通过真实 mission 接口保存');

  // 设计会话：同样展示主线进度与抽屉入口。
  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="design"]').click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-overview-design"] [data-session-preview][data-mission-progress]')));
  const designPreview = await page.evaluate(() => {
    const preview = document.querySelector('#session-items .session-item[data-session="sess-overview-design"] [data-session-preview]');
    return { progress: preview?.dataset.missionProgress || '', text: preview?.textContent || '' };
  });
  assert.equal(designPreview.progress, '2/4', '设计会话同样展示主线进度');
  assert.ok(designPreview.text.includes('主线 2/4 ·'));
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('.session-card[data-session="sess-overview-design"] .mission-drawer-trigger'))), true, '设计会话保留主线抽屉入口');

  // ---------- ④ 双视口可见性与横向溢出 ----------
  await page.evaluate(() => document.querySelector('.navigation [data-view="overview"]').click());
  await page.waitForFunction(() => Boolean(document.querySelector('#capacity-status [data-capacity-state]')));
  assert.equal(await page.locator('#capacity-status [data-capacity-state]').isVisible(), true, '桌面 1440×900 下 #capacity-status 必须可见');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '桌面 1440×900 页面主体不得横向溢出');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(300);
  assert.equal(await page.locator('#capacity-status [data-capacity-state]').isVisible(), true, '窄屏 390×844 下 #capacity-status 仍必须可见');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '窄屏 390×844 页面主体不得横向溢出');

  assert.deepEqual(errors, [], `不得产生页面错误：${errors.join('; ')}`);
  console.log('PASS browser-overview: 调度状态七态归因 + 四组总览同源 + 会话主线/手工项不破坏, 桌面+窄屏无溢出无报错');
} finally {
  if (context) await context.close();
  await close(server);
  await close(hub.server);
  rmSync(root, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}