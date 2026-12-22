// 华为 Pura X Max 鸿蒙壳：会话层级（外屏列表↔详情/插件/产物/焦点稳定 + 内屏 212px/38px/276px 副栏 + 折叠连续性）
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function runHarmonySessionSpec({ page, url, repoA, designSession, sessionsFake, assertNoOverflow, pageErrors, dialogs = [] }) {
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  // 外屏会话列表 ↔ 会话详情切换，且保留三类筛选、归档、会话插件（一键导入与无源沙箱）与本会话产物
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());
  await page.waitForFunction(() => !document.getElementById('view-sessions')?.hidden);
  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="design"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-pura-design"]')));

  // 点击会话进入外屏详情页，再点返回回到会话列表，再点回详情页
  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-pura-design"] .session-select')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
  const outerSessionCheck = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    return {
      sidebarHiddenInDetail: !isVisible(document.getElementById('session-sidebar')),
      workspaceVisibleInDetail: isVisible(document.getElementById('session-workspace')),
      visibleMicInComposer: [...document.querySelectorAll('#session-workspace .voice-mic')].filter(isVisible).length,
      hasChallengeBtn: Boolean(document.querySelector('#session-workspace [data-action="design-challenge"]')),
      hasApproveBtn: Boolean(document.querySelector('#session-workspace [data-action="approve-plan"]')),
    };
  });
  assert.equal(outerSessionCheck.sidebarHiddenInDetail, true, '外屏进入会话详情后应隐藏列表栏');
  assert.equal(outerSessionCheck.workspaceVisibleInDetail, true, '外屏进入会话详情后应展示会话工作区');
  assert.equal(outerSessionCheck.visibleMicInComposer, 0, '外屏会话输入栏必须零可见语音按钮');
  assert.equal(outerSessionCheck.hasChallengeBtn, true, '外屏会话详情应保留 100 倍挑战入口');
  assert.equal(outerSessionCheck.hasApproveBtn, true, '外屏设计会话应保留放行落盘入口');

  for (const viewport of [{ width: 1264, height: 1848 }, { width: 2584, height: 1828 }]) {
    await page.setViewportSize(viewport);
    const focusResult = await page.evaluate(async () => {
      const { refreshSessions } = await import('/app.mjs');
      const input = document.querySelector('#session-workspace textarea[name="message"]');
      input.focus();
      input.value = '';
      const originalFocus = HTMLElement.prototype.focus;
      let focusCalls = 0;
      HTMLElement.prototype.focus = function (...args) {
        if (this.matches('textarea[name="message"]')) focusCalls++;
        return originalFocus.apply(this, args);
      };
      try {
        await refreshSessions({ force: true });
        const sameInput = input === document.querySelector('#session-workspace textarea[name="message"]');
        const stillFocused = document.activeElement === input;
        document.activeElement.blur();
        await refreshSessions({ force: true });
        return { sameInput, stillFocused, focusCalls, blurred: document.activeElement.tagName !== 'TEXTAREA' };
      } finally { HTMLElement.prototype.focus = originalFocus; }
    });
    assert.equal(focusResult.sameInput, true, 'polling retains the focused empty composer node');
    assert.equal(focusResult.stillFocused, true, 'polling retains existing focus without requesting the keyboard');
    assert.equal(focusResult.focusCalls, 0, 'polling never calls focus on a mobile composer, including after blur');
    assert.equal(focusResult.blurred, true, 'keyboard dismissal is not undone by polling');
  }
  await page.setViewportSize({ width: 1264, height: 1848 });

  // 返回列表验证新建会话、三类筛选与已归档入口仍在，再重新点进会话详情
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'list');
  const outerListCheck = await page.evaluate(() => ({
    hasNewBtn: Boolean(document.getElementById('session-new')),
    kindCount: document.querySelectorAll('.session-kind-tabs [data-kind]').length,
    hasArchiveToggle: Boolean(document.getElementById('archived-toggle')),
  }));
  assert.equal(outerListCheck.hasNewBtn, true);
  assert.equal(outerListCheck.kindCount, 3);
  assert.equal(outerListCheck.hasArchiveToggle, true);

  // Native click completion can arrive after pointer capture was lost to the shell.
  await page.evaluate(() => {
    const button = document.querySelector('#session-items [data-session="sess-pura-design"] .session-select');
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 7 }));
    button.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerType: 'touch', pointerId: 7 }));
    button.click();
  });
  designSession.title = '外屏轮询更新后的会话';
  const newOuterSession = { ...designSession, id: 'sess-outer-new', title: '外屏新增会话' };
  sessionsFake.records.push(newOuterSession);
  await page.evaluate(async () => { await (await import('/app.mjs')).refreshSessions({ force: true }); });
  const outerPoll = await page.evaluate(() => ({
    title: document.querySelector('#session-items [data-session="sess-pura-design"] strong')?.textContent,
    added: Boolean(document.querySelector('#session-items [data-session="sess-outer-new"]')),
  }));
  assert.equal(outerPoll.title, designSession.title, 'outer list updates after native click completion even while hidden');
  assert.equal(outerPoll.added, true, 'outer polling mounts newly discovered sessions');
  designSession.title = '外屏手动刷新后的会话';
  await page.evaluate(async () => {
    document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click();
    await (await import('/app.mjs')).manualRefresh();
  });
  assert.equal(await page.locator('#session-items [data-session="sess-pura-design"] strong').textContent(), designSession.title, 'manual refresh updates the visible outer list');
  sessionsFake.records.splice(sessionsFake.records.indexOf(newOuterSession), 1);

  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-pura-design"] .session-select')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');

  // 外屏本会话产物展开核验
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-artifacts"]')?.click());
  await page.waitForFunction(() => (document.getElementById('session-workspace')?.textContent || '').includes('2026-12-18-harmony-pura-x-max-design.html'));

  // 外屏会话插件管理、一键只读扫描本机导入（禁手工命令输入）与 [对话 | 插件] 无源沙箱面板切换核验
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-plugins"]')?.click());
  await page.waitForFunction(() => {
    const pane = document.getElementById('session-plugin-pane');
    return Boolean(pane && !pane.hidden && pane.textContent.includes('双屏画布插件'));
  });
  const pluginDeviceBoundary = await page.evaluate(() => ({
    hasLocalImportBtn: Boolean(document.querySelector('#session-plugin-pane [data-plugin-import-open="1"]')),
    hasManualCommandAddBtn: Boolean(document.querySelector('#session-plugin-pane [data-plugin-add-open]')),
    hasOuterSegbar: !document.getElementById('harmony-outer-segbar')?.hidden,
  }));
  assert.equal(pluginDeviceBoundary.hasLocalImportBtn, true, '外屏插件面板应提供一键只读扫描导入入口');
  assert.equal(pluginDeviceBoundary.hasManualCommandAddBtn, false, '鸿蒙端不得开放手工输入命令添加插件');
  assert.equal(pluginDeviceBoundary.hasOuterSegbar, true, '外屏开启插件面板后应显示 [对话 | 插件] 分段切换');

  // 点击一键导入本机配置 → 扫描到 pura_local_helper 并执行导入
  await page.evaluate(() => document.querySelector('#session-plugin-pane [data-plugin-import-open="1"]')?.click());
  await page.waitForFunction(() => {
    const btn = document.getElementById('plugin-import-submit');
    return Boolean(btn && !btn.disabled);
  });
  await page.evaluate(() => document.getElementById('plugin-import-submit')?.click());
  await page.waitForFunction(() => (document.getElementById('session-plugin-pane')?.textContent || '').includes('pura'));

  // 打开无源沙箱面板并测试外屏 [对话 | 插件] 无缝切换
  await page.evaluate(() => {
    const openPanelBtn = [...document.querySelectorAll('#session-plugin-pane button')].find(b => b.textContent.includes('打开面板'));
    openPanelBtn?.click();
  });
  await page.waitForFunction(() => {
    const frame = document.querySelector('#session-plugin-pane iframe.plugin-sandbox-frame');
    return Boolean(frame && frame.getAttribute('sandbox') === 'allow-scripts');
  });
  await page.evaluate(() => document.querySelector('#harmony-outer-segbar [data-action="harmony-outer-pview"][data-id="chat"]')?.click());
  assert.equal(await page.evaluate(() => document.getElementById('session-workspace')?.dataset.outerPview), 'chat');
  await page.evaluate(() => document.querySelector('#harmony-outer-segbar [data-action="harmony-outer-pview"][data-id="plugin"]')?.click());
  assert.equal(await page.evaluate(() => document.getElementById('session-workspace')?.dataset.outerPview), 'plugin');

  // 关闭插件面板恢复干净态进入内屏测试
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-plugins"]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('session-plugin-pane')?.hidden));

  // ② 7.7 英寸 √2:1 展开阔内屏会话布局（2584×1828 横阔与 1828×2584 竖阔）
  for (const vp of [{ width: 2584, height: 1828, label: 'inner-2584x1828' }, { width: 1828, height: 2584, label: 'inner-1828x2584' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'inner');
    const innerLayout = await page.evaluate(() => {
      const isVisible = el => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const sidebar = document.getElementById('session-sidebar');
      const sidebarRect = sidebar?.getBoundingClientRect();
      const topbar = document.querySelector('#session-workspace .harmony-session-topbar');
      const topRect = topbar?.getBoundingClientRect();
      const topWrap = topbar ? getComputedStyle(topbar).flexWrap : '';
      const actionBtns = [...document.querySelectorAll('#session-workspace .harmony-session-topbar .harmony-ws-actions button')].filter(isVisible);
      const btnRects = actionBtns.map(b => b.getBoundingClientRect());
      const firstTop = btnRects[0]?.top ?? 0;
      const singleLineBtns = btnRects.length >= 5 && btnRects.every(r => Math.abs(r.top - firstTop) <= 4 && r.bottom <= (topRect?.bottom ?? 0) + 1 && r.right <= (topRect?.right ?? 0) + 1);
      const subpane = document.getElementById('harmony-session-subpane');
      const pluginPane = document.getElementById('session-plugin-pane');
      return {
        foldMode: document.documentElement.dataset.foldMode,
        sidebarWidth: Math.round(sidebarRect?.width || 0),
        topbarHeight: Math.round(topRect?.height || 0),
        topWrap,
        hasProgressToggle: Boolean(document.querySelector('#session-workspace .harmony-session-topbar [data-harmony-progress-toggle]')),
        singleLineBtns,
        defaultSubpaneCollapsed: Boolean((!subpane || subpane.hidden) && (!pluginPane || pluginPane.hidden)),
      };
    });
    assert.equal(innerLayout.foldMode, 'inner', `${vp.label}: data-fold-mode 应为 inner`);
    assert.equal(innerLayout.sidebarWidth, 212, `${vp.label}: 内屏会话列表左栏定宽应为 212px`);
    assert.equal(innerLayout.topbarHeight, 38, `${vp.label}: 内屏会话顶栏高度必须硬锁 38px`);
    assert.equal(innerLayout.topWrap, 'nowrap', `${vp.label}: 内屏会话顶栏 flex-wrap 必须为 nowrap`);
    assert.equal(innerLayout.hasProgressToggle, true, `${vp.label}: 会话顶栏必须提供波次环按钮 [data-harmony-progress-toggle]`);
    assert.equal(innerLayout.singleLineBtns, true, `${vp.label}: 会话顶栏右侧按钮必须单行紧凑并列绝不掉行`);
    assert.equal(innerLayout.defaultSubpaneCollapsed, true, `${vp.label}: 内屏会话右侧 276px 副栏默认必须收起`);
    await assertNoOverflow(vp.label);
  }

  // 内屏左栏 212px ↔ 28px 窄条收折恢复 + 波次环按钮展开/收起 276px『项目任务进度』
  await page.setViewportSize({ width: 2584, height: 1828 });
  const sidebarCollapseCheck = await page.evaluate(() => {
    document.getElementById('session-sidebar-toggle')?.click();
    const railWidth = Math.round(document.getElementById('session-sidebar-rail')?.getBoundingClientRect().width || 0);
    document.getElementById('session-sidebar-rail')?.click();
    const restoredWidth = Math.round(document.getElementById('session-sidebar')?.getBoundingClientRect().width || 0);
    return { railWidth, restoredWidth };
  });
  assert.equal(sidebarCollapseCheck.railWidth, 28, '内屏会话左栏收起后窄条定宽应为 28px');
  assert.equal(sidebarCollapseCheck.restoredWidth, 212, '点击窄条展开后会话左栏应恢复 212px');

  // 点击 [data-harmony-progress-toggle] 展开右侧 276px『项目任务进度』，核对标题、膨出环与四组动态，再点即收起
  await page.evaluate(() => document.querySelector('#session-workspace [data-harmony-progress-toggle]')?.click());
  await page.waitForFunction(() => {
    const sub = document.getElementById('harmony-session-subpane');
    return Boolean(sub && !sub.hidden);
  });
  const progressDrawerOpen = await page.evaluate(() => {
    const sub = document.getElementById('harmony-session-subpane');
    const rect = sub?.getBoundingClientRect();
    const title = sub?.querySelector('.harmony-subpane-title')?.textContent?.trim() || '';
    const hasRing = Boolean(sub?.querySelector('.overview-ring-svg .ring-seg'));
    const text = sub?.textContent || '';
    return {
      width: Math.round(rect?.width || 0),
      title,
      hasRing,
      hasFourGroups: ['正在运行', '等待重试', '今日完成', '待调度处理'].every(label => text.includes(label)),
    };
  });
  assert.equal(progressDrawerOpen.width, 276, '右侧副栏展开定宽应为 276px');
  assert.equal(progressDrawerOpen.title, '项目任务进度', '右侧进度面板标题必须严格为『项目任务进度』');
  assert.equal(progressDrawerOpen.hasRing, true, '『项目任务进度』副栏内应渲染实时 RING_BULGE 任务环');
  assert.equal(progressDrawerOpen.hasFourGroups, true, '『项目任务进度』副栏内应展示四组动态面板');

  await page.evaluate(() => document.querySelector('#session-workspace [data-harmony-progress-toggle]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('harmony-session-subpane')?.hidden));

  // ③ 双屏开合连续性（2584×1828 → 1264×1848 → 440×640 零销毁重建 DOM，保留草稿、滚动与卡片输入/选项）
  const seededState = await page.evaluate(() => {
    const composer = document.querySelector('#session-workspace form[data-action="session-message"] textarea[name="message"]');
    const decisionInput = document.querySelector('#session-workspace form[data-action="decision-other"] textarea[name="answer"]');
    const chatLog = document.querySelector('#session-workspace .chat-log');
    if (!composer || !decisionInput || !chatLog) return { ok: false };
    window.__puraComposerRef = composer;
    window.__puraDecisionInputRef = decisionInput;
    composer.focus();
    composer.value = 'Pura X Max 双屏开合未发草稿 100% 保活';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    decisionInput.value = '保留 600vp 折叠窗口阈值并默认收起副栏';
    decisionInput.dispatchEvent(new Event('input', { bubbles: true }));
    chatLog.scrollTop = 96;
    return { ok: true, initialScroll: chatLog.scrollTop };
  });
  assert.equal(seededState.ok, true, '应定位到会话输入框、问题卡输入框与聊天滚动容器');

  await page.evaluate(() => document.querySelector('.navigation [data-view="cards"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]')));
  await page.evaluate(() => {
    const secondOpt = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]');
    if (secondOpt && secondOpt.checked) secondOpt.click();
    const cardInput = document.querySelector('#cards-list form[data-action="answer-text"][data-id="42"] textarea[name="answer"]');
    if (cardInput) {
      cardInput.value = '真机 UDID 登记后立即触发首次签名构建';
      cardInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());

  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer');
  await page.waitForTimeout(2150);
  await page.setViewportSize({ width: 440, height: 640 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer' && window.innerWidth === 440);

  const continuityAfterFold = await page.evaluate(() => {
    const composer = document.querySelector('#session-workspace form[data-action="session-message"] textarea[name="message"]');
    const decisionInput = document.querySelector('#session-workspace form[data-action="decision-other"] textarea[name="answer"]');
    const chatLog = document.querySelector('#session-workspace .chat-log');
    const cardInput = document.querySelector('#cards-list form[data-action="answer-text"][data-id="42"] textarea[name="answer"]');
    const opt1 = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-fold-cache"]');
    const opt2 = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]');
    return {
      sameComposerNode: composer === window.__puraComposerRef,
      sameDecisionNode: decisionInput === window.__puraDecisionInputRef,
      composerValue: composer?.value || '',
      decisionValue: decisionInput?.value || '',
      cardAnswerValue: cardInput?.value || '',
      opt1Checked: Boolean(opt1?.checked),
      opt2Checked: Boolean(opt2?.checked),
      scrollPreserved: (chatLog?.scrollTop || 0) > 0,
      selectedSessionStillActive: Boolean(document.querySelector('#session-workspace .session-card[data-session="sess-pura-design"]')),
    };
  });
  assert.equal(continuityAfterFold.sameComposerNode, true, '2584→1264→440 动态折叠切换与后台轮询不得销毁重建会话输入框 DOM 节点');
  assert.equal(continuityAfterFold.sameDecisionNode, true, '动态折叠切换与后台轮询不得销毁重建会话内决策卡 DOM 节点');
  assert.equal(continuityAfterFold.composerValue, 'Pura X Max 双屏开合未发草稿 100% 保活');
  assert.equal(continuityAfterFold.decisionValue, '保留 600vp 折叠窗口阈值并默认收起副栏');
  assert.equal(continuityAfterFold.cardAnswerValue, '真机 UDID 登记后立即触发首次签名构建');
  assert.equal(continuityAfterFold.opt1Checked, true, '卡片已勾选选项在跨折叠态后应保持勾选');
  assert.equal(continuityAfterFold.opt2Checked, false, '卡片已取消勾选选项在跨折叠态与轮询后不得被重置');
  assert.equal(continuityAfterFold.scrollPreserved, true, '动态折叠切换期间会话滚动位置应保留');
  assert.equal(continuityAfterFold.selectedSessionStillActive, true);

  // ④ v7-close-archive-no-confirm：关闭/归档会话零二次确认 + 运行中区分中台/本机轻提示 + 其它确认弹窗不误伤
  await page.setViewportSize({ width: 2584, height: 1848 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'inner');
  sessionsFake.records.push(
    {
      id: 'sess-close-idle',
      kind: 'scheduling',
      project: repoA,
      status: 'idle',
      busy: false,
      prompt: '空闲会话直接归档验证',
      messages: [{ role: 'user', text: '空闲会话转录内容' }],
      createdAt: '2026-12-22T01:00:00Z',
      updatedAt: '2026-12-22T01:05:00Z',
    },
    {
      id: 'sess-close-running-acp',
      kind: 'scheduling',
      project: repoA,
      status: 'running',
      busy: true,
      prompt: '本机运行中 ACP 会话关闭验证',
      messages: [{ role: 'user', text: '本机 ACP 转录内容' }],
      createdAt: '2026-12-22T01:00:00Z',
      updatedAt: '2026-12-22T01:06:00Z',
    },
    {
      id: 'sess-close-running-hub',
      kind: 'scheduling',
      project: repoA,
      status: 'running',
      busy: true,
      hubSubject: 'scheduling:sess-close-running-hub',
      prompt: '中台运行中会话关闭验证',
      messages: [{ role: 'user', text: '中台会话转录内容' }],
      createdAt: '2026-12-22T01:00:00Z',
      updatedAt: '2026-12-22T01:07:00Z',
    },
  );
  dialogs.length = 0;
  await page.evaluate(async () => {
    document.querySelector('.navigation [data-view="sessions"]')?.click();
    await (await import('/app.mjs')).refreshSessions({ force: true });
    document.querySelector('.session-kind-tabs [data-kind="scheduling"]')?.click();
  });
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-idle"]')));

  // 空闲会话点击归档：不弹 confirm，直接归档保留转录
  await page.evaluate(() => document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-idle"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-idle"]'));
  assert.equal(dialogs.length, 0, '归档空闲会话不得触发 confirm 二次确认弹窗');
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-close-idle' && s.messages?.length === 1), true, '归档后会话转录必须保留在归档列表');
  const idleToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.equal(idleToast.includes('会话已归档'), true, `空闲会话归档后应显示轻提示，实际：${idleToast}`);

  // 本机运行中 ACP 会话点击「关闭会话」：不弹 confirm，轻提示告知已停止
  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-close-running-acp"] .session-select')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-workspace [data-action="close-session"][data-id="sess-close-running-acp"]')));
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="close-session"][data-id="sess-close-running-acp"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items .session-item[data-session="sess-close-running-acp"]'));
  assert.equal(dialogs.length, 0, '关闭本机运行中 ACP 会话不得触发 confirm 二次确认弹窗');
  const acpToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.equal(acpToast, '已归档，进行中的一轮已停止', `关闭本机运行中 ACP 会话轻提示不符，实际：${acpToast}`);
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-close-running-acp'), true);

  // 中台运行中会话点击归档：不弹 confirm，轻提示告知会继续
  await page.evaluate(() => document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-running-hub"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-running-hub"]'));
  assert.equal(dialogs.length, 0, '归档中台运行中会话不得触发 confirm 二次确认弹窗');
  const hubToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.equal(hubToast, '已归档，进行中的一轮会继续', `关闭中台运行中会话轻提示不符，实际：${hubToast}`);
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-close-running-hub'), true);

  // 其它破坏性操作确认（如立即运行规则）保持不变
  await page.evaluate(() => document.querySelector('.navigation [data-view="rules"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#rules-list [data-action="run"]')));
  await page.evaluate(() => document.querySelector('#rules-list [data-action="run"]')?.click());
  await page.waitForFunction(() => document.querySelector('#notice')?.textContent?.includes('操作已完成'));
  assert.equal(dialogs.length, 1, '非关闭会话操作（立即运行规则）的 confirm 弹窗必须原样保留');
  assert.equal(dialogs[0].includes('立即运行'), true, `确认弹窗文案应为立即运行，实际：${dialogs[0]}`);
  dialogs.length = 0;

  await page.goto(`${url}/?shell=harmony`);
  await page.locator('.navigation [data-view="sessions"]').click();
  await page.locator('.session-kind-tabs [data-kind="scheduling"]').click();
  for (const { width, height } of [{ width: 1264, height: 1848 }, { width: 440, height: 640 }]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => document.documentElement.dataset.foldMode === 'outer');
    for (const [kind, message] of [
      ['acp', '已归档，进行中的一轮已停止'],
      ['hub', '已归档，进行中的一轮会继续'],
    ]) {
      const id = `sess-close-outer-${kind}-${width}`;
      sessionsFake.records.push({
        id,
        kind: 'scheduling',
        project: repoA,
        status: 'running',
        busy: true,
        ...(kind === 'hub' ? { hubSubject: `scheduling:${id}` } : {}),
        prompt: '外屏运行中会话归档验证',
        createdAt: '2026-12-22T01:00:00Z',
        updatedAt: '2026-12-22T01:08:00Z',
      });
      await page.evaluate(async () => (await import('/app.mjs')).refreshSessions({ force: true }));
      const archiveButton = page.locator(`#session-items [data-action="archive-session"][data-id="${id}"]`);
      await archiveButton.click();
      await archiveButton.waitFor({ state: 'detached' });
      const toast = await page.evaluate(() => {
        const box = document.querySelector('#toast');
        const rect = box.getBoundingClientRect();
        const nav = document.querySelector('.navigation').getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return { message: box.textContent, bottom: rect.bottom, navTop: nav.top, centerHitsToast: hit === box };
      });
      const label = `${width}×${height} ${kind}`;
      assert.equal(dialogs.length, 0, `${label} 归档不得弹出确认`);
      assert.equal(toast.message, message, `${label} 归档轻提示文案`);
      assert.ok(toast.bottom <= toast.navTop, `${label} 轻提示底边 ${toast.bottom} 不得低于导航顶边 ${toast.navTop}`);
      assert.equal(toast.centerHitsToast, true, `${label} 轻提示中心必须命中 #toast`);
    }
  }

  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(runHarmonySessionSpec);
}
