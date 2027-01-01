// 主线抽屉四端接入与【回合末本地门检】高亮回归（mission-drawer-ui-four-surfaces）：
// 临时目录 + 假 Hub + 真实 console server（PUT /api/scheduling-sessions/:id/mission 走真实 updateMission），不调真实模型。
// 原子纪律：DOM 定位/点击/读取一律在单个 page.evaluate 内完成，不用两步式 locator 读写，不拼 innerHTML。
import assert from 'node:assert/strict';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { mergeMission } from '../src/session-mission.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'mission-drawer-browser-'));
const now = '2026-12-23T02:00:00.000Z';

const makeMission = () => ({
  goal: '完成日报接口、回归测试与合并单闭环',
  items: [
    { id: 'm1', text: '补齐日报汇总计算与空数据保护', done: true },
    { id: 'm2', text: '跑通本地自动化回归测试', done: true },
    { id: 'm3', text: '提交合并单并登记独立审阅', done: false },
    { id: 'm4', text: '审阅通过后完成合并清理', done: false },
  ],
  authorizedScope: '建分支、改代码跑测试、提交合并单并按审阅意见返工',
  ownerBoundary: '调整日报口径、修改线上配置、发布正式版',
  updatedAt: now,
});

const GATE_CONTINUE = '【回合末本地门检】主线仍有已授权未完成项且未遇硬卡点，默认推进已授权未完主线（连续 1/3）。';
const GATE_STOP = '【回合末本地门检】已连续自动推进 3 轮仍停在未完成状态（达到连续上限 3/3），已停止自动续推并保持待命。';

const sessions = [
  {
    id: 'sess-mission-main',
    title: '主线抽屉四要素会话',
    kind: 'normal',
    project: '/work/health',
    status: 'idle',
    busy: false,
    prompt: '做日报模块',
    messages: [
      { role: 'user', text: '把日报做完。', at: now },
      { role: 'agent', text: '已开始处理。', at: now },
    ],
    mission: makeMission(),
    queue: [],
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'sess-mission-empty',
    title: '无主线轻量入口会话',
    kind: 'normal',
    project: '/work/health',
    status: 'idle',
    busy: false,
    prompt: '新建任务',
    messages: [{ role: 'user', text: '先聊一下', at: now }],
    mission: null,
    queue: [],
    createdAt: now,
    updatedAt: now,
  },
  {
    id: 'sess-scheduling', title: 'DAG 调度', kind: 'scheduling', project: '/work/health',
    status: 'idle', busy: false, prompt: '调度 DAG', messages: [], mission: makeMission(), queue: [], createdAt: now, updatedAt: now,
  },
];

// 无 mission 卡片模拟“后端已按人类消息自动归纳出主线”后的状态（抽屉不再靠打开时额外请求模型生成）
sessions[1].mission = mergeMission(sessions[1].mission || null, { goal: '<b>自动归纳的新主线</b>' });

const puts = [];
const hub = await fakeHub((req, res) => json(res, {
  runs: [], cards: [], lines: [], agents: [], channels: [], timers: [], spending: {}, pauses: {},
}));
const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const server = createConsoleServer(
  { hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] },
  {
    list: async () => sessions,
    listArchived: async () => [],
    updateMission: async (id, patch) => {
      puts.push({ id, patch });
      const target = sessions.find(item => item.id === id);
      if (!target) throw Object.assign(new Error('会话不存在'), { status: 404 });
      if (patch.autoSummary) {
        target.missionSummary = { status: 'pending' };
        setTimeout(() => {
          target.mission = mergeMission(target.mission, { goal: id === 'sess-mission-empty' ? '<b>自动归纳的新主线</b>' : '完成日报接口、回归测试与合并单闭环' });
          target.missionSummary = { status: 'ready' };
          target.updatedAt = target.mission.updatedAt;
        }, 60);
      } else target.mission = mergeMission(target.mission, patch);
      return { mission: target.mission, missionSummary: target.missionSummary };
    },
    dispose() {},
  },
);
const url = await listen(server);

const launchBrowser = async () => {
  try { return await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { return chromium.launch({ headless: true }); }
};

let browser;
const allErrors = [];
try {
  browser = await launchBrowser();

  // ---------- 1. 网页 1440x900：4 态、勾选同步、编辑主线、空主线建立、XSS 安全 ----------
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    page.on('pageerror', err => allErrors.push(`web: ${err.message}`));
    await page.goto(url);
    await page.waitForFunction(() => Boolean(document.querySelector('.navigation [data-view="sessions"]')));
    await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]').click());
    await page.waitForFunction(() => Boolean(document.querySelector('.session-card[data-session="sess-scheduling"]')));
    assert.equal(await page.evaluate(() => Boolean(document.querySelector('.session-card[data-session="sess-scheduling"] .mission-drawer-trigger'))), false);
    const schedSidebar = await page.evaluate(() => {
      const node = document.querySelector('#session-items .session-item[data-session="sess-scheduling"] [data-session-preview]');
      return { text: node?.textContent || '', hasMissionHit: Boolean(node?.classList.contains('mission-hit')) };
    });
    assert.equal(schedSidebar.hasMissionHit, false, '调度会话左侧列表不展示普通主线高亮');
    assert.ok(!schedSidebar.text.startsWith('主线 '), `调度会话列表预览应保持原样：${schedSidebar.text}`);
    await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="normal"]').click());
    await page.waitForFunction(() => Boolean(document.querySelector('.session-card[data-session="sess-mission-main"]')));

    // 态 0：网页左侧活动会话列表直显简短主线，XSS 安全，且收起态工具栏外无额外文字
    const webSidebar = await page.evaluate(() => {
      const mainPreview = document.querySelector('#session-items .session-item[data-session="sess-mission-main"] [data-session-preview]');
      const emptyPreview = document.querySelector('#session-items .session-item[data-session="sess-mission-empty"] [data-session-preview]');
      return {
        mainText: mainPreview?.textContent || '',
        mainHit: Boolean(mainPreview?.classList.contains('mission-hit')),
        emptyText: emptyPreview?.textContent || '',
        emptyHit: Boolean(emptyPreview?.classList.contains('mission-hit')),
        emptyHasBoldTag: Boolean(emptyPreview?.querySelector('b')),
      };
    });
    assert.equal(webSidebar.mainHit, true, '网页左侧有主线目标的正常会话应标出 mission-hit');
    assert.ok(webSidebar.mainText.includes('主线 2/4 · 完成日报接口'), `网页左侧应展示主线摘要与进度：${webSidebar.mainText}`);
    assert.equal(webSidebar.emptyHit, true);
    assert.ok(webSidebar.emptyText.includes('主线 · <b>自动归纳的新主线</b>'), `无子项时也应展示目标并纯文本转义：${webSidebar.emptyText}`);
    assert.equal(webSidebar.emptyHasBoldTag, false, '左侧主线摘要禁止 HTML 注入');

    // 态 1：collapsed（默认收起，入口可见）
    const collapsed = await page.evaluate(() => {
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const btn = card.querySelector('.mission-drawer-trigger');
      return {
        label: btn?.textContent || '',
        expanded: btn?.getAttribute('aria-expanded'),
        drawerVisible: Boolean(card.querySelector('.mission-drawer')?.offsetHeight),
        micVisible: [...card.querySelectorAll('.voice-mic')].filter(n => n.getBoundingClientRect().height > 0).length,
      };
    });
    assert.ok(collapsed.label.includes('主线 (2/4)'), `默认收起态入口文案应带进度：${collapsed.label}`);
    assert.equal(collapsed.expanded, 'false');
    assert.equal(collapsed.drawerVisible, false, '抽屉平时默认收起');
    assert.equal(collapsed.micVisible, 1, '网页原有语音按钮保持不变');

    // 展开态：四要素齐全、done 划线类、勾选第 3 项调 PUT 写服务端
    await page.evaluate(() => document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer-trigger').click());
    await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-mission-main"] .mission-goal-line')?.textContent.includes('完成日报接口'), null, { timeout: 10000 });
    const opened = await page.evaluate(async () => {
      const panel = document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer');
      return {
        exists: Boolean(panel),
        goalText: panel?.querySelector('.mission-goal-line')?.textContent || '',
        editLabel: panel?.querySelector('[data-mission-action="edit-goal"]')?.textContent || '',
        checkCount: panel?.querySelectorAll('input[type="checkbox"]').length || 0,
        doneCount: panel?.querySelectorAll('.mission-check-item.done').length || 0,
        boundAuth: panel?.querySelector('.mission-bound-auth')?.textContent || '',
        boundOwner: panel?.querySelector('.mission-bound-owner')?.textContent || '',
        text: panel?.textContent || '',
      };
    });
    assert.equal(opened.exists, true, '点击入口应展开抽屉');
    assert.ok(opened.goalText.includes('完成日报接口、回归测试与合并单闭环'));
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    await page.waitForFunction(() => document.querySelector('.session-card[data-session="sess-mission-main"] .mission-bound-auth')?.textContent.includes('Authorized scope'), null, { timeout: 5000 });
    const englishMission = await page.evaluate(() => document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer')?.textContent || '');
    assert.match(englishMission, /完成日报接口、回归测试与合并单闭环/);
    assert.match(englishMission, /调整日报口径/);
    assert.match(await page.locator('#session-items .session-item[data-session="sess-mission-main"] [data-session-preview]').textContent(), /Mission 2\/4 · 完成日报接口/);
    assert.match(await page.locator('#session-sidebar-rail').getAttribute('aria-label'), /Expand sessions sidebar/);
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
    assert.equal(opened.editLabel, '');
    assert.equal(puts.filter(item => item.id === 'sess-mission-main' && item.patch.autoSummary === true).length, 0, '展开抽屉不再自动发起模型归纳请求');
    assert.equal(opened.checkCount, 4);
    assert.equal(opened.doneCount, 2);
    assert.ok(opened.boundAuth.includes('✓') && opened.boundAuth.includes('已获授权可直接推进的范围') && opened.boundAuth.includes('建分支'));
    assert.ok(opened.boundOwner.includes('⚑') && opened.boundOwner.includes('需主人拍板的边界') && opened.boundOwner.includes('调整日报口径'));
    assert.ok(!opened.text.includes('持续推进'), '抽屉不得出现持续推进开关文字');

    const beforeToggleCount = puts.length;
    const toggled = await page.evaluate(async () => {
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const box = card.querySelector('.mission-drawer input[type="checkbox"][data-mission-check="m3"]');
      box.click();
      for (let i = 0; i < 150; i++) {
        await new Promise(r => setTimeout(r, 40));
        if (document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer-trigger')?.textContent.includes('(3/4)')) break;
      }
      const liveCard = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const m3 = liveCard.querySelector('input[type="checkbox"][data-mission-check="m3"]');
      const res = await fetch('/api/scheduling-sessions?id=sess-mission-main');
      const list = await res.json();
      const remote = (Array.isArray(list) ? list : list.sessions).find(s => s.id === 'sess-mission-main');
      return { checkedNow: m3?.checked, trigger: liveCard.querySelector('.mission-drawer-trigger')?.textContent, serverDone: remote?.mission?.items?.find(i => i.id === 'm3')?.done };
    });
    assert.equal(puts.length, beforeToggleCount + 1, '勾选第 3 项应立即调用一次 PUT');
    assert.equal(puts.at(-1).patch.items.length, 4, 'PUT 提交完整 items 列表');
    assert.equal(puts.at(-1).patch.items[2].id, 'm3');
    assert.equal(puts.at(-1).patch.items[2].done, true);
    assert.equal(toggled.serverDone, true, '重新读取会话 mission 第 3 项 done=true');
    assert.equal(toggled.checkedNow, true);
    assert.ok(toggled.trigger.includes('主线 (3/4)'));

    // 态 2/3：auto-continue 绿色门检条 + 无 mission 轻量入口建立
    sessions[0].messages.push({ role: 'system', text: GATE_CONTINUE, at: now });
    await page.evaluate(async () => {
      const { refreshSessions } = await import('/app.mjs');
      await refreshSessions({ force: true });
    });
    await page.waitForFunction(() => Boolean(document.querySelector('.session-card[data-session="sess-mission-main"] .mission-gate-notice')));
    const autoContinue = await page.evaluate(() => {
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const bar = card.querySelector('.mission-gate-notice');
      const cs = getComputedStyle(bar);
      return { cls: bar.className, warn: bar.classList.contains('warn'), bg: cs.backgroundColor, text: bar.textContent };
    });
    assert.equal(autoContinue.warn, false, '安全续推门检提示应为浅绿态而非停靠琥珀态');
    assert.ok(autoContinue.text.includes('【回合末本地门检】'));
    assert.notEqual(autoContinue.bg, 'rgba(0, 0, 0, 0)', '门检提示条应有高亮底色');

    // 空 mission 会话：入口 (0/0) 与一句话建立
    const emptyFlow = await page.evaluate(async () => {
      sessionsSwitch: {
        const listItem = document.querySelector('#session-items .session-item[data-session="sess-mission-empty"] .session-select')
          || document.querySelector('#session-items [data-session="sess-mission-empty"]');
        if (listItem) listItem.click();
      }
      await new Promise(r => setTimeout(r, 100));
      let card = document.querySelector('.session-card[data-session="sess-mission-empty"]');
      if (!card) return { foundCard: false };
      const btn = card.querySelector('.mission-drawer-trigger');
      const label = btn?.textContent || '';
      btn.click();
      await new Promise(r => setTimeout(r, 50));
      card = document.querySelector('.session-card[data-session="sess-mission-empty"]');
      for (let i = 0; i < 150; i++) {
        await new Promise(r => setTimeout(r, 40));
        if (sessionsGlobalFindGoal()) break;
      }
      function sessionsGlobalFindGoal() {
        const c = document.querySelector('.session-card[data-session="sess-mission-empty"]');
        return c && c.textContent.includes('<b>自动归纳的新主线</b>');
      }
      const finalCard = document.querySelector('.session-card[data-session="sess-mission-empty"]');
      return {
        foundCard: true,
        label,
        hasInput: Boolean(finalCard?.querySelector('.mission-goal-input')),
        text: finalCard?.textContent || '',
        hasBoldTag: Boolean(finalCard?.querySelector('.mission-drawer b')),
      };
    });
    assert.equal(emptyFlow.foundCard, true, '无 mission 会话应可进入');
    assert.ok(emptyFlow.label.includes('主线 (0/0)'), `无 mission 入口应显示轻量 0/0：${emptyFlow.label}`);
    assert.equal(emptyFlow.hasInput, false, '空抽屉不得要求用户填写主线');
    assert.ok(emptyFlow.text.includes('<b>自动归纳的新主线</b>'), '上游文本必须纯文本展示');
    assert.equal(emptyFlow.hasBoldTag, false, '禁止 innerHTML 注入');
    assert.equal(sessions[1].mission.goal, '<b>自动归纳的新主线</b>');

    // 态 4：hard-stop 琥珀停靠门检条 + 抽屉硬卡点样式 + 收起
    sessions[0].messages.push({ role: 'system', text: GATE_STOP, at: now });
    await page.evaluate(async () => {
      const { refreshSessions } = await import('/app.mjs');
      await refreshSessions({ force: true });
    });
    await page.evaluate(() => {
      const item = document.querySelector('#session-items .session-item[data-session="sess-mission-main"] .session-select')
        || document.querySelector('#session-items [data-session="sess-mission-main"]');
      item?.click();
    });
    await page.waitForFunction(() => {
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      return Boolean(card?.querySelector('.mission-gate-notice.warn'));
    });
    const hardStop = await page.evaluate(() => {
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const openNow = card.querySelector('.mission-drawer-trigger')?.getAttribute('aria-expanded');
      if (openNow !== 'true') card.querySelector('.mission-drawer-trigger').click();
      const live = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const panel = live.querySelector('.mission-drawer');
      const warnBar = live.querySelector('.mission-gate-notice.warn');
      const panelCls = panel?.className || '';
      // 关闭再展开切换验证 toggle
      live.querySelector('.mission-drawer-trigger').click();
      const closedExpanded = document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer-trigger')?.getAttribute('aria-expanded');
      return {
        warnBg: warnBar ? getComputedStyle(warnBar).backgroundColor : '',
        warnText: warnBar?.textContent || '',
        panelCls,
        closedExpanded,
      };
    });
    assert.notEqual(hardStop.warnBg, autoContinue.bg, '停靠门检条应为浅琥珀色以区分安全续推浅绿');
    assert.ok(hardStop.panelCls.includes('paused-hard'), '硬卡点停靠态抽屉应用 paused-hard 样式');
    assert.equal(hardStop.closedExpanded, 'false', '再次点击入口应收起抽屉');
    await context.close();
  }

  // ---------- 2. 安卓 App：会话工具行入口 + 同一 mission 勾选/编辑同步 + 门检高亮 ----------
  {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    page.on('pageerror', err => allErrors.push(`app: ${err.message}`));
    await page.addInitScript(() => {
      let stored = null;
      window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
      window.AutoloopBiometric = { async verify() { return true; } };
    });
    await page.goto(`${url}/mobile/`);
    await page.waitForFunction(() => Boolean(window.AutoloopHooks));
    const officialPayload = await officialMobilePayload(page, deviceAuth.createBinding().qrPayload);
    await page.evaluate(({ payload }) => {
      document.getElementById('bind-payload').value = payload;
      document.getElementById('bind-submit').click();
    }, { payload: officialPayload });
    await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
    await page.evaluate(() => document.getElementById('unlock').click());
    await page.waitForFunction(() => document.getElementById('app-main')?.offsetParent !== null);
    await page.evaluate(() => {
      document.querySelector('[data-tab="sessions"]')?.click();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('.sessions-item')));
    const appListInfo = await page.evaluate(() => {
      const row = [...document.querySelectorAll('.sessions-item')].find(el => el.textContent.includes('主线抽屉四要素会话'));
      return { text: row?.textContent || '' };
    });
    assert.ok(!appListInfo.text.includes('完成日报接口'), '手机端会话列表卡片不得塞入主线文字');
    assert.ok(!appListInfo.text.includes('主线 '), '手机端会话列表卡片不得新增主线行');
    await page.evaluate(() => {
      const item = [...document.querySelectorAll('.sessions-item')].find(el => el.textContent.includes('主线抽屉四要素会话'));
      (item?.querySelector('button') || item)?.click();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('.sessions-mission-toggle')));
    const immediateAppToggle = await page.evaluate(() => ({
      text: document.querySelector('.sessions-mission-toggle')?.textContent || '',
      panelHidden: document.querySelector('.sessions-mission-panel')?.hidden,
    }));
    assert.ok(immediateAppToggle.text.includes('(3/4)'), `手机端进入会话即从摘要投影拿到真实主线进度：${immediateAppToggle.text}`);
    assert.equal(immediateAppToggle.panelHidden, true, '手机端默认收起时不额外展开文字');

    const beforeAppSummaryCount = puts.filter(item => item.patch.autoSummary).length;
    const appFlow = await page.evaluate(async () => {
      const btn = document.querySelector('.sessions-mission-toggle');
      const inTools = Boolean(btn.closest('.sessions-tools'));
      const beforeLabel = btn.textContent;
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const panel = document.querySelector('.sessions-mission-panel');
      const open = panel && !panel.hidden;
      const text = panel?.textContent || '';
      const box = panel?.querySelector('input[type="checkbox"][data-mission-check="m1"]');
      const wasChecked = box?.checked;
      box?.click();
      for (let i = 0; i < 50; i++) {
        await new Promise(r => setTimeout(r, 40));
        const fresh = document.querySelector('.sessions-mission-panel input[type="checkbox"][data-mission-check="m1"]');
        if (fresh && fresh.checked !== wasChecked && document.querySelector('.sessions-mission-toggle')?.textContent.includes('(2/4)')) break;
      }
      const gate = document.querySelector('.sessions-gate-notice');
      const res = await fetch('/api/scheduling-sessions?id=sess-mission-main');
      const list = await res.json();
      const remote = (Array.isArray(list) ? list : list.sessions).find(s => s.id === 'sess-mission-main');
      return {
        inTools,
        beforeLabel,
        open,
        text,
        afterLabel: document.querySelector('.sessions-mission-toggle')?.textContent,
        serverM1Done: remote?.mission?.items?.find(i => i.id === 'm1')?.done,
        gateWarn: gate?.classList.contains('warn'),
        hasContinueSwitchBtn: [...document.querySelectorAll('button')].some(b => b.textContent.includes('持续推进')),
      };
    });
    assert.equal(appFlow.inTools, true, '安卓主线入口应与现有工具行同排');
    assert.ok(appFlow.beforeLabel.includes('主线 (3/4)'));
    assert.equal(appFlow.open, true);
    assert.ok(appFlow.text.includes('主线目标') || appFlow.text.includes('正在根据会话记录归纳'));
    assert.ok(appFlow.text.includes('✓') && appFlow.text.includes('⚑'), '安卓抽屉同样包含两块边界卡');
    assert.ok(appFlow.afterLabel.includes('(2/4)'), `安卓勾选后入口进度应同步：${appFlow.afterLabel}`);
    assert.equal(appFlow.serverM1Done, false, '安卓勾选第 1 项后服务端 mission done=false');
    assert.equal(appFlow.gateWarn, false, '安卓消息流门检消息应有高亮提示');
    assert.equal(appFlow.hasContinueSwitchBtn, false, '安卓不得出现持续推进开关按钮');
    assert.equal(puts.filter(item => item.patch.autoSummary).length, beforeAppSummaryCount, '展开主线抽屉不额外触发模型归纳，只同步服务端主线');
    await page.waitForFunction(() => document.querySelector('.sessions-mission-panel .sessions-mission-goal-line')?.textContent.includes('完成日报接口'), null, { timeout: 10000 });

    assert.equal(await page.evaluate(() => Boolean(document.querySelector('.sessions-mission-panel input[type="text"]'))), false);
    await context.close();
  }

  // ---------- 3. 鸿蒙外屏 440x640 与内屏 850x601：顶栏零改动、零语音、抽屉开关勾选 ----------
  sessions[0].busy = true;
  for (const viewport of [{ width: 440, height: 640, label: 'harmony-outer' }, { width: 850, height: 601, label: 'harmony-inner' }]) {
    const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
    const page = await context.newPage();
    page.on('pageerror', err => allErrors.push(`${viewport.label}: ${err.message}`));
    await page.goto(`${url}/?shell=harmony`);
    await page.waitForFunction(() => document.documentElement.dataset.shell === 'harmony');
    await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());
    await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="normal"]').click());
    await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-mission-main"]')));
    await page.evaluate(() => {
      const item = document.querySelector('#session-items .session-item[data-session="sess-mission-main"]');
      (item.querySelector('.session-select') || item).click();
    });
    await page.waitForFunction(() => {
      const t = document.querySelector('.session-card[data-session="sess-mission-main"] .harmony-session-topbar');
      const b = document.querySelector('.session-card[data-session="sess-mission-main"] .mission-drawer-trigger');
      return Boolean(t && t.getBoundingClientRect().height > 0 && b && b.getBoundingClientRect().height > 0);
    });

    const harmony = await page.evaluate(async () => {
      const sidebarPreview = document.querySelector('#session-items .session-item[data-session="sess-mission-main"] [data-session-preview]');
      const card = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const topbar = card.querySelector('.harmony-session-topbar');
      const topHeightBefore = topbar.getBoundingClientRect().height;
      const topActionsBefore = [...topbar.querySelectorAll('.harmony-ws-actions button')].map(b => b.textContent);
      const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
      const btn = card.querySelector('.mission-drawer-trigger');
      const tools = card.querySelector('.session-composer-tools');
      const controls = [...tools.children].filter(item => item.tagName === 'BUTTON');
      const order = controls.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left).map(item => item === btn ? 'mission' : item.dataset.action === 'interrupt-session' ? 'interrupt' : item.type === 'submit' ? 'send' : 'other');
      const labelBefore = btn.textContent;
      btn.click();
      await new Promise(r => setTimeout(r, 80));
      const liveCard = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const panel = liveCard.querySelector('.mission-drawer');
      const openVisible = Boolean(panel && panel.getBoundingClientRect().height > 0);
      const topHeightOpen = document.querySelector('.session-card[data-session="sess-mission-main"] .harmony-session-topbar')?.getBoundingClientRect().height;
      const box = liveCard.querySelector('.mission-drawer input[type="checkbox"][data-mission-check="m4"]');
      const prevChecked = box?.checked;
      box?.click();
      for (let i = 0; i < 50; i++) {
        await new Promise(r => setTimeout(r, 40));
        const c = document.querySelector('.session-card[data-session="sess-mission-main"]');
        if (c?.querySelector('.mission-drawer-trigger')?.textContent.includes('(3/4)')) break;
      }
      const afterToggleCard = document.querySelector('.session-card[data-session="sess-mission-main"]');
      afterToggleCard.querySelector('.mission-drawer-trigger').click();
      await new Promise(r => setTimeout(r, 80));
      const closedCard = document.querySelector('.session-card[data-session="sess-mission-main"]');
      const closedVisible = Boolean(closedCard.querySelector('.mission-drawer')?.getBoundingClientRect().height > 0);
      const liveTopbar = document.querySelector('.session-card[data-session="sess-mission-main"] .harmony-session-topbar');
      const topHeightAfter = liveTopbar?.getBoundingClientRect().height;
      const topActionsAfter = [...(liveTopbar?.querySelectorAll('.harmony-ws-actions button') || [])].map(b => b.textContent);
      return {
        fold: document.documentElement.dataset.foldMode,
        sidebarPreviewText: sidebarPreview?.textContent || '',
        sidebarPreviewMissionHit: Boolean(sidebarPreview?.classList.contains('mission-hit')),
        collapsedHasDrawerText: Boolean(card.querySelector('.mission-drawer')?.getBoundingClientRect().height > 0),
        order,
        labelBefore,
        openVisible,
        closedVisible,
        topHeightBefore,
        topHeightOpen,
        topHeightAfter,
        topActionsSame: JSON.stringify(topActionsBefore) === JSON.stringify(topActionsAfter),
        micCount: [...document.querySelectorAll('.voice-mic')].filter(isVisible).length,
        hasContinueBtn: [...document.querySelectorAll('button')].some(b => b.textContent.includes('持续推进')),
        m4Done: !prevChecked,
      };
    });
    assert.equal(harmony.fold, viewport.label === 'harmony-outer' ? 'outer' : 'inner');
    assert.equal(harmony.sidebarPreviewMissionHit, false, `${viewport.label}: 鸿蒙侧栏不得加主线文字高亮`);
    assert.ok(!harmony.sidebarPreviewText.startsWith('主线 '), `${viewport.label}: 鸿蒙侧栏不新增主线摘要：${harmony.sidebarPreviewText}`);
    assert.equal(harmony.collapsedHasDrawerText, false, `${viewport.label}: 鸿蒙收起态下不显示主线文字`);
    if (viewport.label === 'harmony-inner') assert.ok(harmony.order.indexOf('mission') < harmony.order.indexOf('interrupt') && harmony.order.indexOf('interrupt') < harmony.order.indexOf('send'), `${viewport.label}: 主线应在打断之前且不挨发送`);
    assert.ok(harmony.labelBefore.includes('主线 ('), `鸿蒙入口文案：${harmony.labelBefore}`);
    assert.equal(harmony.openVisible, true, `${viewport.label} 抽屉应可展开`);
    assert.equal(harmony.closedVisible, false, `${viewport.label} 抽屉应可收起`);
    assert.equal(harmony.topHeightBefore, harmony.topHeightOpen, '展开抽屉不得改变顶栏高度');
    assert.equal(harmony.topHeightBefore, harmony.topHeightAfter, '收起抽屉后顶栏高度应与原状一致');
    assert.equal(harmony.topActionsSame, true, '顶栏原有按钮集合与顺序不变');
    assert.equal(harmony.micCount, 0, '鸿蒙必须零可见 .voice-mic');
    assert.equal(harmony.hasContinueBtn, false, '鸿蒙不得有持续推进开关按钮');
    await context.close();
  }

  assert.deepEqual(allErrors, [], `页面运行期不应有异常：${allErrors.join('; ')}`);
  console.log('PASS browser-mission-drawer: web 4 states, PUT sync, empty-mission create, XSS safety, Android drawer, Harmony outer/inner isolation & gate highlights');
} finally {
  await browser?.close();
  await close(server);
  await close(hub.server);
  rmSync(root, { recursive: true, force: true });
}
