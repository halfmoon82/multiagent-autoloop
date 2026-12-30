// 总览 capacity-ui 浏览器回归（surface capacity-and-mission · 总览面）：
// ① #capacity-status 全部关键归因态（idle/active/serial-wait/dependency-wait/configured-capacity-reached/
//    failure-blocked/blocked-by-failures/unverified/unknown）：串行等待、失败阻塞、待核验/未知一律不得误报为「容量不足」；
// ② 既有四组总览（正在运行/等待重试/今日完成/待调度处理）与快照同源同值，不被容量面板破坏；
// ③ 普通/设计会话的主线进度（data-mission-progress）与手工项抽屉完整，调度会话不展示主线进度、无抽屉入口；
// ④ 桌面 1440×900 与窄屏 390×844 下 #capacity-status 可见、无横向溢出，全程无 console/pageerror；
// ⑤ capacity-ui P2-1：主线抽屉展开后挂载 .mission-recon 核验状态块——展示最后核验时间与来源，
//    无法读取的 PR 一律「状态待核验」并提示「暂时无法读取 PR 状态·保留上次结果」，已核验 PR 保留上次可信状态，
//    不裸露 UNKNOWN 原始值（含 mission-goal-line）、不误报为容量问题；抽屉收起后核验块不残留。
// 场景注入与 browser-dag 的 DAG 页容量回归同法：page.route 拦截 /api/state，只改 capacityStatus，其余快照保持服务端真实形态。
// 原子纪律：轮询 2s 整块重建的区域，DOM 读取一律在单个 page.evaluate 内完成（test/browser-atomic-lint 守门）。
// 本文件导出 runBrowserOverviewTests()，由 browser-dag 主链复用；直接 `node test/browser-overview.spec.mjs` 也可独立执行。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { mergeMission } from '../src/session-mission.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

export async function runBrowserOverviewTests() {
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

  const makeMission = prs => ({
    goal: '完成总览容量面板与主线回归',
    items: [
      { id: 'm1', text: '补齐容量状态面板', done: true },
      { id: 'm2', text: '跑通浏览器回归', done: true },
      { id: 'm3', text: '提交合并单', done: false },
      { id: 'm4', text: '登记独立审阅', done: false },
    ],
    ...(Array.isArray(prs) && prs.length ? { prs } : {}),
    authorizedScope: '改代码跑测试、提交合并单',
    ownerBoundary: '发布正式版、调整线上配置',
    updatedAt: nowIso,
  });
  // capacity-ui P2-1 核验证据：固定时刻便于断言格式化后的核验时间（本地时区无关，按同一 Intl 口径反算）。
  const reconCheckedAt = '2026-12-30T06:45:00.000Z';
  const expectedReconTime = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(reconCheckedAt));
  // 后端契约（src/scheduling-session.mjs reconcileMissionPrFacts → toPublicSession）：无法核验时 state='UNKNOWN' 且 verified=false，
  // 已核验 PR 保留上次可信结果；source 为可选字段（真实 reconcileMissionPrFacts 可缺省 source，界面应按批准设计回落「关联任务与 PR 状态」）。
  const missionReconciliation = {
    lastCheckedAt: reconCheckedAt,
    prs: {
      'no-moto/console#1573': { number: 1573, repo: 'no-moto/console', state: 'MERGED', verified: true, checkedAt: reconCheckedAt, source: 'gh pr view' },
      'no-moto/console#1574': { number: 1574, repo: 'no-moto/console', state: 'UNKNOWN', verified: false, checkedAt: reconCheckedAt, source: 'gh pr view' },
    },
    manualChecks: [],
  };
  // 真实 reconcileMissionPrFacts 形态：无显式 source，且 mission.prs 保留了上次可信状态 OPEN，本轮查询失败记为 UNKNOWN/verified:false。
  const backendDefaultRecon = {
    lastCheckedAt: reconCheckedAt,
    prs: {
      'no-moto/console#1575': { number: 1575, repo: 'no-moto/console', state: 'UNKNOWN', verified: false, checkedAt: reconCheckedAt },
    },
    manualChecks: {},
  };
  const sessions = [
    { id: 'sess-overview-main', title: '容量面板主会话', kind: 'normal', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '做容量面板', messages: [{ role: 'user', text: '把容量面板做完。', at: nowIso }], mission: makeMission([{ number: 1573, repo: 'no-moto/console', state: 'MERGED' }, { number: 1574, repo: 'no-moto/console', state: 'UNKNOWN' }]), missionReconciliation, queue: [], createdAt: nowIso, updatedAt: nowIso },
    { id: 'sess-overview-preserved', title: '保留上次可信状态会话', kind: 'normal', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '复核主线 PR', messages: [{ role: 'user', text: '复核 PR 状态。', at: nowIso }], mission: makeMission([{ number: 1575, repo: 'no-moto/console', state: 'OPEN' }]), missionReconciliation: backendDefaultRecon, queue: [], createdAt: nowIso, updatedAt: nowIso },
    // 设计会话只有跟踪 PR、没有任何核验记录：核验时间必须兜底「暂无核验记录」，不得编造时间或来源。
    { id: 'sess-overview-design', title: '设计会话', kind: 'design', project: root, agent: 'Codex ACP', status: 'idle', busy: false, prompt: '设计巡检方案', messages: [{ role: 'user', text: '先出设计稿', at: nowIso }], mission: makeMission([{ number: 1572, repo: 'no-moto/console', state: 'UNKNOWN' }]), queue: [], createdAt: nowIso, updatedAt: nowIso },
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
      try {
        const upstream = await route.fetch();
        const body = await upstream.json();
        body.capacityStatus = scenario;
        await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) });
      } catch {
        try { await route.abort(); } catch { /* context closing */ }
      }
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
    assert.doesNotMatch(drawer.goal, /UNKNOWN/i, `主线目标行不得裸露 UNKNOWN：${drawer.goal}`);
    assert.ok(drawer.goal.includes('#1574 状态待核验'), `主线目标行中的 UNKNOWN PR 应展示状态待核验：${drawer.goal}`);
    assert.ok(drawer.auth.includes('改代码跑测试'));
    assert.ok(drawer.owner.includes('发布正式版'));

    // ---------- ③-b capacity-ui P2-1：主线核验状态（PR 待核验不得裸露、不得误报为容量问题）----------
    // 抽屉展开（mount 内已有 .mission-drawer）时核验块必须挂进同一 mount；卡片 2s 重建也不得丢。
    const readRecon = sessionId => page.evaluate(id => {
      const card = document.querySelector(`.session-card[data-session="${id}"]`);
      const block = card?.querySelector('.mission-recon');
      return {
        mounted: Boolean(block),
        inMountWithDrawer: Boolean(block?.closest('.mission-drawer-mount')?.querySelector('.mission-drawer')),
        sessionId: block?.dataset.missionRecon || '',
        visible: Boolean(block && block.getClientRects().length > 0 && block.getBoundingClientRect().height > 0),
        headText: block?.querySelector('.mission-recon-head')?.textContent || '',
        timeText: block?.querySelector('.mission-recon-time')?.textContent || '',
        sourceText: block?.querySelector('.mission-recon-source')?.textContent || '',
        warnText: block?.querySelector('[data-mission-recon-warn="unknown"]')?.textContent || '',
        text: block?.textContent || '',
        rows: [...(block?.querySelectorAll('[data-mission-recon-pr]') || [])].map(row => ({
          key: row.dataset.missionReconPr || '',
          state: row.dataset.prState || '',
          text: row.textContent || '',
        })),
        checkItems: card?.querySelectorAll('.mission-check-item').length || 0,
      };
    }, sessionId);

    const recon = await readRecon('sess-overview-main');
    assert.equal(recon.mounted, true, '主线抽屉展开后必须挂载 PR 核验状态块 .mission-recon');
    assert.equal(recon.inMountWithDrawer, true, '核验状态块必须挂在含 .mission-drawer 的主线抽屉 mount 内');
    assert.equal(recon.sessionId, 'sess-overview-main', '核验状态块必须标注所属会话');
    assert.equal(recon.visible, true, '核验状态块必须真实可见');
    assert.ok(recon.headText.includes('PR 状态核验'), `核验块应有标题：${recon.headText}`);
    assert.ok(recon.warnText.includes('状态待核验'), `待核验提示必须显式说明状态待核验：${recon.warnText}`);
    assert.ok(recon.warnText.includes('暂时无法读取 PR 状态·保留上次结果'), `待核验提示必须说明保留上次结果：${recon.warnText}`);
    assert.ok(recon.warnText.includes('1 个 PR 待核验'), `待核验提示必须给出待核验 PR 数：${recon.warnText}`);
    assert.ok(recon.timeText.startsWith('最后核验 '), `有核验记录时必须展示核验时间：${recon.timeText}`);
    assert.ok(recon.timeText.includes(expectedReconTime), `核验时间必须按本地时区格式化 lastCheckedAt：${recon.timeText}（期望含 ${expectedReconTime}）`);
    assert.ok(recon.sourceText.includes('gh pr view'), `存在来源时必须展示核验来源：${recon.sourceText}`);
    assert.equal(recon.rows.length, 2, '跟踪到的 PR 必须逐条列出');
    const unknownRow = recon.rows.find(row => row.state === 'UNKNOWN');
    assert.ok(unknownRow, '无法读取的 PR 必须归入 UNKNOWN 展示态');
    assert.equal(unknownRow.key, 'no-moto/console#1574');
    assert.ok(unknownRow.text.includes('状态待核验'), `UNKNOWN 行必须以友好文案呈现：${unknownRow.text}`);
    const mergedRow = recon.rows.find(row => row.key === 'no-moto/console#1573');
    assert.equal(mergedRow?.state, 'MERGED', '已核验 PR 必须保留上次可信状态，不被本轮核验失败覆盖');
    assert.ok(mergedRow?.text.includes('已合并'), `已合并行必须用中文状态：${mergedRow?.text}`);
    assert.doesNotMatch(recon.text, /UNKNOWN/i, '核验状态块不得裸露 UNKNOWN 原始状态值');
    assert.doesNotMatch(recon.text, /容量不足|容量已满|配置上限/, 'PR 待核验不得被读成调度容量问题');
    assert.equal(recon.checkItems, 4, '核验状态块不得破坏主线手工项');

    // 抽屉收起：核验块随面板一起摘除，不留残影。
    await page.evaluate(() => document.querySelector('.session-card[data-session="sess-overview-main"] .mission-drawer-trigger').click());
    await page.waitForFunction(() => !document.querySelector('#mission-panel-sess-overview-main'), null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('.session-card[data-session="sess-overview-main"] .mission-recon'))), false, '抽屉收起后不得残留核验状态块');
    // 重新展开，后续手工项勾选用例继续使用同一抽屉。
    await page.evaluate(() => document.querySelector('.session-card[data-session="sess-overview-main"] .mission-drawer-trigger').click());
    await page.waitForFunction(() => Boolean(document.querySelector('#mission-panel-sess-overview-main .mission-check-item')), null, { timeout: 10000 });

    // 手工项可勾选保存（PUT 走真实服务端接口，本地假 sessions 落盘）。
    await Promise.all([
      page.waitForResponse(res => res.url().includes('/api/scheduling-sessions/sess-overview-main/mission') && res.request().method() === 'PUT' && res.status() === 200, { timeout: 10000 }),
      page.evaluate(() => document.querySelector('#mission-panel-sess-overview-main input[data-mission-check="m3"]').click()),
    ]);
    await page.waitForFunction(() => document.querySelector('#mission-panel-sess-overview-main input[data-mission-check="m3"]')?.checked === true, null, { timeout: 10000 });
    assert.ok(missionPuts.some(put => put.id === 'sess-overview-main' && Array.isArray(put.patch?.items)), '手工项勾选必须通过真实 mission 接口保存');

    // 真实 reconcileMissionPrFacts 缺省 source 形态：展示默认核验来源「关联任务与 PR 状态」，并保留上次可信状态（OPEN → 上次：进行中）。
    await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-overview-preserved"] [data-action="select-session"]').click());
    await page.waitForFunction(() => Boolean(document.querySelector('.session-card[data-session="sess-overview-preserved"] .mission-drawer-trigger')));
    await page.evaluate(() => document.querySelector('.session-card[data-session="sess-overview-preserved"] .mission-drawer-trigger').click());
    await page.waitForFunction(() => Boolean(document.querySelector('#mission-panel-sess-overview-preserved .mission-recon')));
    const preservedRecon = await readRecon('sess-overview-preserved');
    assert.equal(preservedRecon.mounted, true, '无显式 source 的真实后端核验记录必须同样挂载 .mission-recon');
    assert.ok(preservedRecon.timeText.includes(expectedReconTime), `应展示格式化核验时间：${preservedRecon.timeText}`);
    assert.ok(preservedRecon.sourceText.includes('关联任务与 PR 状态'), `缺省 source 时应按批准设计回落来源说明：${preservedRecon.sourceText}`);
    assert.ok(preservedRecon.warnText.includes('暂时无法读取 PR 状态·保留上次结果'));
    assert.ok(preservedRecon.rows[0]?.text.includes('状态待核验') && preservedRecon.rows[0]?.text.includes('上次：进行中'), `本轮查询失败但曾有可信状态时应保留提示上次状态：${preservedRecon.rows[0]?.text}`);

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

    // 没有任何核验记录时：时间兜底「暂无核验记录」，不编造时间，也不渲染来源格。
    await page.evaluate(() => document.querySelector('.session-card[data-session="sess-overview-design"] .mission-drawer-trigger').click());
    await page.waitForFunction(() => Boolean(document.querySelector('#mission-panel-sess-overview-design .mission-check-item')), null, { timeout: 10000 });
    const designRecon = await readRecon('sess-overview-design');
    assert.equal(designRecon.mounted, true, '设计会话展开抽屉后同样挂载核验状态块');
    assert.equal(designRecon.timeText, '暂无核验记录', `没有核验记录时必须兜底，而不是编造时间：${designRecon.timeText}`);
    assert.equal(designRecon.sourceText, '', '没有核验记录时不得编造核验来源');
    assert.match(designRecon.warnText, /状态待核验/, '跟踪到无法核验的 PR 时同样提示待核验');
    assert.equal(designRecon.rows.find(row => row.state === 'UNKNOWN')?.key, 'no-moto/console#1572');
    assert.doesNotMatch(designRecon.text, /UNKNOWN/i, '核验状态块不得裸露 UNKNOWN 原始状态值');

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
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    console.log('PASS browser-overview: 调度状态七态归因 + 四组总览同源 + 会话主线/手工项不破坏 + 主线 PR 核验状态（待核验不裸露不误报）, 桌面+窄屏无溢出无报错');
  } finally {
    if (context) await context.close();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

// 直接执行时才自动跑；被 browser-dag 主链 import 时只取用导出的 runBrowserOverviewTests()。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBrowserOverviewTests();
}
