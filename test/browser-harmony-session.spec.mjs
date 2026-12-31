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

  const backBottom = await page.evaluate(async () => {
    const log = document.querySelector('#session-workspace .chat-log');
    const filler = document.createElement('div');
    filler.style.height = '1800px';
    filler.style.flex = 'none';
    log.prepend(filler);
    log.scrollTop = 0;
    log.dispatchEvent(new Event('scroll'));
    const button = document.querySelector('[data-harmony-back-bottom]');
    const visible = Boolean(button && !button.hidden && button.getBoundingClientRect().height);
    button?.click();
    await new Promise(resolve => setTimeout(resolve, 80));
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 4;
    const hidden = Boolean(button?.hidden);
    filler.remove();
    return { visible, atBottom, hidden };
  });
  assert.deepEqual(backBottom, { visible: true, atBottom: true, hidden: true }, '上翻显示回到底部，点击回到底部后隐藏');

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

  // 点击 [data-harmony-progress-toggle] 展开右侧 276px 副栏：只留本会话 DAG 环、环顶圆点与「查看运行详情 →」（无四格、无切换胶囊）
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
    const hasCapsules = Boolean(sub?.querySelector('.harmony-dag-capsules'));
    const hasFourGroups = Boolean(sub?.querySelector('.harmony-work-mini-grid'));
    const dots = sub?.querySelectorAll('[data-harmony-ring-dot]') || [];
    const counter = sub?.querySelector('.harmony-ring-counter')?.textContent?.trim() || '';
    const detailBtn = sub?.querySelector('[data-harmony-open-run-detail]');
    const activeRun = sub?.querySelector('[data-harmony-active-run]')?.dataset.harmonyActiveRun || '';
    const text = sub?.textContent || '';
    return {
      width: Math.round(rect?.width || 0),
      title,
      hasRing,
      hasCapsules,
      hasFourGroups,
      dotCount: dots.length,
      counter,
      detailBtnText: detailBtn?.textContent?.trim() || '',
      activeRun,
      mentionsNoLoop: text.includes('不循环'),
    };
  });
  assert.equal(progressDrawerOpen.width, 276, '右侧副栏展开定宽应为 276px');
  assert.equal(progressDrawerOpen.title, '项目任务进度', '右侧进度面板标题应保持「项目任务进度」');
  assert.equal(progressDrawerOpen.hasRing, true, '右侧副栏应渲染本会话 DAG 环');
  assert.equal(progressDrawerOpen.hasCapsules, false, '右侧副栏不得再渲染多 DAG 切换胶囊');
  assert.equal(progressDrawerOpen.hasFourGroups, false, '右侧副栏只留 DAG 环与运行详情入口，不得保留四格摘要');
  assert.equal(progressDrawerOpen.dotCount, 2, '右侧副栏环顶应显示 2 个 DAG 指示圆点');
  assert.equal(progressDrawerOpen.counter, '1 / 2', '右侧副栏环顶应显示当前位置 1 / 2');
  assert.equal(progressDrawerOpen.detailBtnText, '查看运行详情 →', '右侧副栏应提供「查看运行详情 →」入口');
  assert.equal(progressDrawerOpen.mentionsNoLoop, false, '页面不得出现「不循环」字样');

  // 右侧栏环区左右滑切换 DAG，不循环（到头回弹不绕回）
  const swipeRingResult = await page.evaluate(() => {
    const swipe = deltaX => {
      const target = document.querySelector('#harmony-session-subpane [data-harmony-ring-swipe]');
      if (!target) return null;
      const r = target.getBoundingClientRect();
      const x0 = r.left + r.width / 2;
      const y0 = r.top + r.height / 2;
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x0, clientY: y0, pointerId: 11, pointerType: 'touch' }));
      target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x0 + deltaX, clientY: y0, pointerId: 11, pointerType: 'touch' }));
      target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x0 + deltaX, clientY: y0, pointerId: 11, pointerType: 'touch' }));
      return {
        counter: document.querySelector('#harmony-session-subpane .harmony-ring-counter')?.textContent?.trim() || '',
        runId: document.querySelector('#harmony-session-subpane [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
      };
    };
    return { atStartRight: swipe(90), next: swipe(-90), atEndLeft: swipe(-90), back: swipe(90) };
  });
  assert.equal(swipeRingResult.atStartRight?.counter, '1 / 2', '第一条继续右滑不循环');
  assert.equal(swipeRingResult.next?.counter, '2 / 2', '左滑切换到下一条 DAG');
  assert.notEqual(swipeRingResult.next?.runId, progressDrawerOpen.activeRun, '切换后应展示另一条 DAG');
  assert.equal(swipeRingResult.atEndLeft?.counter, '2 / 2', '最后一条继续左滑不循环');
  assert.equal(swipeRingResult.back?.counter, '1 / 2', '右滑返回第一条 DAG');

  // 点击「查看运行详情 →」进入完整运行详情页，再点返回回到原会话与原 DAG
  await page.evaluate(() => document.querySelector('#harmony-session-subpane [data-harmony-open-run-detail]')?.click());
  await page.waitForFunction(() => !document.getElementById('view-dag')?.hidden && document.getElementById('view-dag')?.dataset.harmonyRunDetail === '1');
  const runDetailOpened = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    return {
      dagViewVisible: isVisible(document.getElementById('view-dag')),
      stageHidden: !isVisible(document.getElementById('harmony-dag-stage')),
      detailVisible: isVisible(document.getElementById('dag-detail')),
      hasBackBtn: isVisible(document.querySelector('[data-harmony-back-from-detail="1"]')),
    };
  });
  assert.equal(runDetailOpened.dagViewVisible, true, '点击「查看运行详情 →」应切到 DAG 视图');
  assert.equal(runDetailOpened.stageHidden, true, '进入运行详情时应隐藏 DAG 舞台');
  assert.equal(runDetailOpened.detailVisible, true, '运行详情页 #dag-detail 必须可见');
  assert.equal(runDetailOpened.hasBackBtn, true, '运行详情页应提供返回按钮');

  await page.evaluate(() => document.querySelector('[data-harmony-back-from-detail="1"]')?.click());
  await page.waitForFunction(() => !document.getElementById('view-sessions')?.hidden && !document.getElementById('harmony-session-subpane')?.hidden);
  const returnedRun = await page.evaluate(() => document.querySelector('#harmony-session-subpane [data-harmony-active-run]')?.dataset.harmonyActiveRun || '');
  assert.equal(returnedRun, progressDrawerOpen.activeRun, '从运行详情返回后应回到原来那条 DAG');

  await page.evaluate(() => document.querySelector('#session-workspace [data-harmony-progress-toggle]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('harmony-session-subpane')?.hidden));

  // 内屏产物区移到对话与输入框下方，最长文件名完整换行不截断，无左滑归档
  const origListArtifacts = sessionsFake.listSessionArtifacts.bind(sessionsFake);
  const longArtifactPath = 'docs/very-long-harmony-v7-session-artifact-filename-that-must-wrap-completely-without-ellipsis-truncation-2026-12-22.md';
  sessionsFake.listSessionArtifacts = async id => [
    ...(await origListArtifacts(id)),
    { path: longArtifactPath, name: path.basename(longArtifactPath), size: 8192, at: '2026-12-22T04:00:00Z', kind: 'doc' },
  ];
  try {
    await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-artifacts"]')?.click());
    await page.waitForFunction(targetPath => (document.querySelector('#session-workspace-body .artifact-panel')?.textContent || '').includes(targetPath), longArtifactPath);
    const innerArtifactsCheck = await page.evaluate(targetPath => {
      const sub = document.getElementById('harmony-session-subpane');
      const form = document.querySelector('#session-workspace-body .session-card > form.session-message');
      const panel = document.querySelector('#session-workspace-body .session-card > .artifact-panel');
      const nameEl = [...(panel?.querySelectorAll('.artifact-name') || [])].find(n => n.textContent === targetPath);
      const cs = nameEl ? getComputedStyle(nameEl) : null;
      return {
        subpaneHidden: !sub || sub.hidden,
        panelBelowComposer: Boolean(form && panel && panel.getBoundingClientRect().top >= form.getBoundingClientRect().bottom - 1),
        fullTextMatched: Boolean(nameEl && nameEl.textContent === targetPath),
        whiteSpace: cs?.whiteSpace || '',
        textOverflow: cs?.textOverflow || '',
        noHorizontalClip: Boolean(nameEl && nameEl.scrollWidth <= nameEl.clientWidth + 2),
        swipeArchiveCount: panel?.querySelectorAll('[data-harmony-swipe-archive]').length || 0,
      };
    }, longArtifactPath);
    assert.equal(innerArtifactsCheck.subpaneHidden, true, '内屏打开产物不应占用右侧副栏');
    assert.equal(innerArtifactsCheck.panelBelowComposer, true, '内屏产物区必须位于对话与输入框下方');
    assert.equal(innerArtifactsCheck.fullTextMatched, true, '内屏应完整展示最长产物文件名');
    assert.notEqual(innerArtifactsCheck.whiteSpace, 'nowrap', '内屏产物文件名必须允许换行');
    assert.notEqual(innerArtifactsCheck.textOverflow, 'ellipsis', '内屏产物文件名不得省略截断');
    assert.equal(innerArtifactsCheck.noHorizontalClip, true, '内屏最长产物文件名不得被横向裁切');
    assert.equal(innerArtifactsCheck.swipeArchiveCount, 0, '产物列表不得出现左滑归档控件');
    await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-artifacts"]')?.click());
    await page.waitForFunction(() => !document.querySelector('#session-workspace-body .artifact-panel'));
  } finally {
    sessionsFake.listSessionArtifacts = origListArtifacts;
  }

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
  assert.equal(dialogs.length, 1, '归档会话必须弹 confirm 二次确认');
  assert.match(dialogs[0], /关闭这个会话？.*已归档与历史/);
  dialogs.length = 0;
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-close-idle' && s.messages?.length === 1), true, '归档后会话转录必须保留在归档列表');
  const idleToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.equal(idleToast.includes('会话已归档'), true, `空闲会话归档后应显示轻提示，实际：${idleToast}`);

  // 本机运行中 ACP 会话点击「关闭会话」：不弹 confirm，轻提示告知已停止
  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-close-running-acp"] .session-select')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-workspace [data-action="close-session"][data-id="sess-close-running-acp"]')));
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="close-session"][data-id="sess-close-running-acp"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items .session-item[data-session="sess-close-running-acp"]'));
  assert.equal(dialogs.length, 1, '关闭本机运行中 ACP 会话必须二次确认');
  assert.match(dialogs[0], /正在运行的一轮会被立即停止/);
  dialogs.length = 0;
  const acpToast = await page.evaluate(() => document.querySelector('#toast')?.textContent || '');
  assert.equal(acpToast, '已归档，进行中的一轮已停止', `关闭本机运行中 ACP 会话轻提示不符，实际：${acpToast}`);
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-close-running-acp'), true);

  // 中台运行中会话点击归档：不弹 confirm，轻提示告知会继续
  await page.evaluate(() => document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-running-hub"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items [data-action="archive-session"][data-id="sess-close-running-hub"]'));
  assert.equal(dialogs.length, 1, '归档中台运行中会话必须二次确认');
  assert.match(dialogs[0], /中台正在跑的这一轮会继续/);
  dialogs.length = 0;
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
      dialogs.length = 0;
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
      assert.equal(dialogs.length, 1, `${label} 归档必须弹二次确认`);
      dialogs.length = 0;
      assert.equal(toast.message, message, `${label} 归档轻提示文案`);
      assert.ok(toast.bottom <= toast.navTop, `${label} 轻提示底边 ${toast.bottom} 不得低于导航顶边 ${toast.navTop}`);
      assert.equal(toast.centerHitsToast, true, `${label} 轻提示中心必须命中 #toast`);
    }
  }

  // ⑤ v7-harmony-outer-session-layers：外屏逐层验收（L1 列表/全部筛选/搜索/插件/收起/折叠摘要/归档勾选/下拉刷新/左滑归档 + L2/L3 分段/更多菜单/产物下拉刷新/逐层返回）
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.waitForFunction(() => document.documentElement.dataset.foldMode === 'outer');
  await page.evaluate(() => {
    document.querySelector('.navigation [data-view="sessions"]')?.click();
    document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click();
  });
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'list');

  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-harmony-kind="all"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-pura-design"]')) && Boolean(document.querySelector('#session-items .session-item[data-session="sess-pura-sched"]')));
  const outerL1Check = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    const navItems = [...document.querySelectorAll('.navigation > button')].filter(isVisible);
    const card = document.querySelector('#session-items .session-item[data-session="sess-pura-design"]');
    return {
      allTabActive: Boolean(document.querySelector('.session-kind-tabs [data-harmony-kind="all"]')?.classList.contains('active')),
      hasSearch: isVisible(document.getElementById('session-search')),
      hasPluginsEntry: isVisible(document.getElementById('session-plugins-entry')),
      pluginsText: document.getElementById('session-plugins-entry')?.textContent?.trim() || '',
      hasCollapseSidebar: isVisible(document.getElementById('session-sidebar-toggle')),
      hasCardCollapse: isVisible(card?.querySelector('[data-action="collapse-session"]')),
      hasCardArchiveCheck: isVisible(card?.querySelector('[data-action="archive-session"]')),
      bottomNavCount: navItems.length,
    };
  });
  assert.equal(outerL1Check.allTabActive, true, '外屏 L1 应支持「全部」筛选胶囊并展示全部活跃会话');
  assert.equal(outerL1Check.hasSearch, true, '外屏 L1 应保留搜索会话输入框');
  assert.equal(outerL1Check.hasPluginsEntry, true, '外屏 L1 应保留 🔌 插件 (n) 入口');
  assert.equal(outerL1Check.pluginsText.includes('插件'), true, `插件入口文案应含「插件」，实际：${outerL1Check.pluginsText}`);
  assert.equal(outerL1Check.hasCollapseSidebar, true, '外屏 L1 应保留「⇤ 收起」入口');
  assert.equal(outerL1Check.hasCardCollapse, true, '外屏会话卡片应保留折叠摘要按钮');
  assert.equal(outerL1Check.hasCardArchiveCheck, true, '外屏会话卡片应保留归档勾选按钮');
  assert.equal(outerL1Check.bottomNavCount, 5, '外屏底部导航必须保持鸿蒙 5 标签');

  const outerRetainedOps = await page.evaluate(async () => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    document.getElementById('session-sidebar-toggle')?.click();
    const sidebarHidden = !isVisible(document.getElementById('session-sidebar'));
    const railVisible = isVisible(document.getElementById('session-sidebar-rail'));
    document.getElementById('session-sidebar-rail')?.click();
    const sidebarRestored = isVisible(document.getElementById('session-sidebar'));

    const card = document.querySelector('#session-items .session-item[data-session="sess-pura-design"]');
    const beforeCollapsed = card?.classList.contains('collapsed');
    card?.querySelector('[data-action="collapse-session"]')?.click();
    await new Promise(r => setTimeout(r, 30));
    const afterCollapsed = document.querySelector('#session-items .session-item[data-session="sess-pura-design"]')?.classList.contains('collapsed');
    document.querySelector('#session-items .session-item[data-session="sess-pura-design"] [data-action="collapse-session"]')?.click();
    await new Promise(r => setTimeout(r, 30));

    const search = document.getElementById('session-search');
    search.value = '监工';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    const filteredText = document.getElementById('session-items')?.textContent || '';
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    return { sidebarHidden, railVisible, sidebarRestored, beforeCollapsed, afterCollapsed, filteredHasSched: filteredText.includes('监工') };
  });
  assert.equal(outerRetainedOps.sidebarHidden, true, '点击「⇤ 收起」应收起外屏会话列表');
  assert.equal(outerRetainedOps.railVisible, true, '外屏收起后必须展示可点击展开条 #session-sidebar-rail');
  assert.equal(outerRetainedOps.sidebarRestored, true, '点击展开条应恢复外屏会话列表');
  assert.equal(outerRetainedOps.afterCollapsed, !outerRetainedOps.beforeCollapsed, '卡片折叠摘要按钮应切换折叠态');
  assert.equal(outerRetainedOps.filteredHasSched, true, '搜索会话应按关键词筛选出匹配会话');

  // 外屏会话列表下拉刷新（真实触摸 CDP Input.dispatchTouchEvent，验证下拉进入 ready 态并调用刷新接口）
  const touchCdp = await page.context().newCDPSession(page);
  await touchCdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  const dispatchTouchPullDown = async (selector, indicatorSelector, deltaY = 150) => {
    const pt = await page.evaluate(sel => {
      const target = document.querySelector(sel);
      if (!target) return null;
      const scroller = target.closest('.artifact-panel, #session-items') || target;
      scroller.scrollTop = 0;
      window.scrollTo(0, 0);
      const r = target.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + Math.min(24, Math.max(8, r.height / 2))) };
    }, selector);
    assert.ok(pt, `下拉刷新触摸目标不存在：${selector}`);
    await touchCdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x: pt.x, y: pt.y, id: 1 }],
    });
    const steps = 10;
    for (let i = 1; i <= steps; i++) {
      const y = Math.round(pt.y + (deltaY * i) / steps);
      await touchCdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x: pt.x, y, id: 1 }],
      });
    }
    const stateBeforeRelease = await page.evaluate(sel => document.querySelector(sel)?.dataset.ptrState || '', indicatorSelector);
    await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    return { stateBeforeRelease };
  };

  try {
    await page.evaluate(() => document.querySelector('.session-kind-tabs [data-harmony-kind="all"]')?.click());
    const ptrTitle = '下拉刷新后的会话标题';
    designSession.title = ptrTitle;
    let sessionRefreshCalls = 0;
    let archiveRefreshCalls = 0;
    const onSessionReq = req => {
      if (req.method() !== 'GET') return;
      const pathname = new URL(req.url()).pathname;
      if (pathname === '/api/scheduling-sessions') sessionRefreshCalls++;
      if (pathname === '/api/session-archives') archiveRefreshCalls++;
    };
    page.on('request', onSessionReq);
    try {
      const ptrRes = await dispatchTouchPullDown(
        '#session-items .session-item[data-session="sess-pura-design"] .harmony-swipe-fg',
        '.harmony-ptr[data-harmony-ptr="sessions"]',
        150,
      );
      assert.equal(ptrRes.stateBeforeRelease, 'ready', `外屏会话列表真实触摸下拉松手前应进入 ready 态（不得被浏览器 pointercancel 重置），实际：${ptrRes.stateBeforeRelease}`);
      await page.waitForFunction(expected => (document.querySelector('#session-items [data-session="sess-pura-design"] strong')?.textContent || '').includes(expected), ptrTitle, { timeout: 5000 });
    } finally {
      page.off('request', onSessionReq);
    }
    assert.equal(sessionRefreshCalls >= 1, true, `外屏会话列表真实触摸下拉刷新应调用 /api/scheduling-sessions，实际：${sessionRefreshCalls}`);
    assert.equal(archiveRefreshCalls >= 1, true, `外屏会话列表真实触摸下拉刷新应调用 /api/session-archives，实际：${archiveRefreshCalls}`);

  // 外屏会话卡片左滑归档：1) 左滑露出红色「归档」按钮点击直接归档 2) 左滑超过 60% 松手直接归档
  sessionsFake.records.push(
    { id: 'sess-swipe-btn', kind: 'scheduling', project: repoA, status: 'idle', busy: false, title: '左滑点按钮归档会话', prompt: '左滑露出按钮归档测试', messages: [{ role: 'user', text: '按钮归档转录' }], createdAt: '2026-12-22T02:00:00Z', updatedAt: '2026-12-22T02:01:00Z' },
    { id: 'sess-swipe-60', kind: 'scheduling', project: repoA, status: 'idle', busy: false, title: '左滑超六成直接归档会话', prompt: '左滑超过 60% 直接归档测试', messages: [{ role: 'user', text: '滑过60%转录' }], createdAt: '2026-12-22T02:00:00Z', updatedAt: '2026-12-22T02:02:00Z' },
  );
  dialogs.length = 0;
  await page.evaluate(async () => (await import('/app.mjs')).refreshSessions({ force: true }));
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-swipe-btn"] .harmony-swipe-fg')));

  const swipeRevealPt = await page.evaluate(() => {
    const fg = document.querySelector('#session-items .session-item[data-session="sess-swipe-btn"] .harmony-swipe-fg');
    if (!fg) return null;
    const r = fg.getBoundingClientRect();
    return { x0: Math.round(r.left + r.width * 0.55), y0: Math.round(r.top + r.height / 2) };
  });
  assert.ok(swipeRevealPt, '左滑目标会话卡片前景层应存在');
  await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: swipeRevealPt.x0, y: swipeRevealPt.y0, id: 2 }] });
  for (let i = 1; i <= 6; i++) {
    await touchCdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: Math.round(swipeRevealPt.x0 - (80 * i) / 6), y: swipeRevealPt.y0, id: 2 }],
    });
  }
  await touchCdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  const swipeReveal = await page.evaluate(() => {
    const item = document.querySelector('#session-items .session-item[data-session="sess-swipe-btn"]');
    return {
      isOpen: Boolean(item?.classList.contains('is-swipe-open')),
      btnText: item?.querySelector('[data-harmony-swipe-archive="sess-swipe-btn"]')?.textContent?.trim() || '',
      ptrState: document.querySelector('.harmony-ptr[data-harmony-ptr="sessions"]')?.dataset.ptrState || '',
    };
  });
  assert.equal(swipeReveal.isOpen, true, '真实触摸左滑会话卡片应停在展开态并露出「归档」按钮');
  assert.equal(swipeReveal.btnText, '归档', '左滑露出的红色按钮文案应为「归档」');
  assert.equal(swipeReveal.ptrState, 'idle', '横向左滑不得误触发下拉刷新');
  await page.evaluate(() => document.querySelector('#session-items [data-harmony-swipe-archive="sess-swipe-btn"]')?.click());
  await page.waitForFunction(() => !document.querySelector('#session-items .session-item[data-session="sess-swipe-btn"]'));
  assert.equal(dialogs.length, 1, '点击左滑「归档」按钮必须弹二次确认');
  dialogs.length = 0;
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-swipe-btn'), true);

  await page.evaluate(() => {
    const item = document.querySelector('#session-items .session-item[data-session="sess-swipe-60"]');
    const fg = item?.querySelector('.harmony-swipe-fg');
    const r = fg.getBoundingClientRect();
    const x0 = r.right - 12, y0 = r.top + r.height / 2, drag = Math.ceil(r.width * 0.68);
    fg.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x0, clientY: y0, pointerId: 32, pointerType: 'touch' }));
    fg.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: x0 - drag, clientY: y0, pointerId: 32, pointerType: 'touch' }));
    fg.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x0 - drag, clientY: y0, pointerId: 32, pointerType: 'touch' }));
  });
  await page.waitForFunction(() => !document.querySelector('#session-items .session-item[data-session="sess-swipe-60"]'));
  assert.equal(dialogs.length, 1, '左滑超过 60% 归档也必须弹二次确认');
  dialogs.length = 0;
  assert.equal(sessionsFake.archived.some(s => s.id === 'sess-swipe-60'), true);

  // 外屏 L2 详情（对话 / 产物分段）、更多菜单、L3 产物下拉刷新（无左滑）与逐层返回路径
  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-pura-design"] .session-select')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
  const outerL2Check = await page.evaluate(() => {
    const seg = document.getElementById('harmony-outer-detail-segbar');
    const segTexts = [...(seg?.querySelectorAll('button') || [])].map(b => b.textContent.trim());
    return {
      segVisible: Boolean(seg && !seg.hidden && getComputedStyle(seg).display !== 'none'),
      segTexts,
      hasMeta: Boolean(document.querySelector('#session-workspace .harmony-outer-hero-meta')?.textContent?.trim()),
      hasMoreBtn: Boolean(document.querySelector('#session-workspace [data-action="harmony-outer-more"]')),
      detailTab: document.getElementById('session-workspace')?.dataset.outerDetailTab || '',
    };
  });
  assert.equal(outerL2Check.segVisible, true, '外屏 L2 详情应显示对话 / 产物分段条');
  assert.equal(outerL2Check.segTexts[0], '对话');
  assert.equal(outerL2Check.segTexts[1]?.startsWith('产物'), true);
  assert.equal(outerL2Check.hasMeta, true, '外屏 L2 详情顶栏应展示会话元信息副标题');
  assert.equal(outerL2Check.hasMoreBtn, true, '外屏 L2 详情顶栏应提供更多菜单入口');
  assert.equal(outerL2Check.detailTab, 'chat');

  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-outer-more"]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('harmony-outer-more-menu') && !document.getElementById('harmony-outer-more-menu').hidden));
  const moreItems = await page.evaluate(() => [...document.querySelectorAll('#harmony-outer-more-menu [data-harmony-menu-item]')].map(b => b.textContent.trim()));
  for (const required of ['插件', '继续调度 · 新建会话', '放行计划', '关闭会话']) {
    assert.equal(moreItems.some(t => t.includes(required)), true, `更多菜单应包含「${required}」，实际：${moreItems.join(', ')}`);
  }
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-outer-more"]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('harmony-outer-more-menu')?.hidden));

  let artVersion = 1;
  let artRefreshCalls = 0;
  const origListArtOuter = sessionsFake.listSessionArtifacts.bind(sessionsFake);
  sessionsFake.listSessionArtifacts = async id => {
    artRefreshCalls++;
    const base = await origListArtOuter(id);
    return artVersion === 1 ? base : [...base, { path: 'outputs/refreshed-outer-artifact.md', name: 'refreshed-outer-artifact.md', size: 1024, at: '2026-12-22T05:00:00Z', kind: 'doc' }];
  };
  try {
    await page.evaluate(() => document.querySelector('#harmony-outer-detail-segbar [data-action="harmony-outer-detail-tab"][data-id="artifacts"]')?.click());
    await page.waitForFunction(() => document.getElementById('session-workspace')?.dataset.outerDetailTab === 'artifacts' && Boolean(document.querySelector('#session-workspace-body .artifact-panel')));
    const outerArtCheck = await page.evaluate(() => {
      const vis = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
      const panel = document.querySelector('#session-workspace-body .artifact-panel');
      return {
        chatHidden: !vis(document.querySelector('#session-workspace-body .chat-log')),
        composerHidden: !vis(document.querySelector('#session-workspace-body form.session-message')),
        panelVisible: vis(panel),
        swipeArchiveCount: panel?.querySelectorAll('[data-harmony-swipe-archive]').length || 0,
      };
    });
    assert.equal(outerArtCheck.chatHidden, true, '外屏切到「产物」分段时应隐藏对话消息流');
    assert.equal(outerArtCheck.composerHidden, true, '外屏切到「产物」分段时应隐藏输入框');
    assert.equal(outerArtCheck.panelVisible, true, '外屏切到「产物」分段时应展示产物列表');
    assert.equal(outerArtCheck.swipeArchiveCount, 0, '外屏产物列表不得有左滑归档控件');

    artVersion = 2;
    artRefreshCalls = 0;
    const artPtrRes = await dispatchTouchPullDown(
      '#session-workspace-body .artifact-panel',
      '#session-workspace-body .harmony-ptr[data-harmony-ptr="artifacts"]',
      150,
    );
    assert.equal(artPtrRes.stateBeforeRelease, 'ready', `外屏产物列表真实触摸下拉松手前应进入 ready 态，实际：${artPtrRes.stateBeforeRelease}`);
    await page.waitForFunction(() => (document.querySelector('#session-workspace-body .artifact-panel')?.textContent || '').includes('outputs/refreshed-outer-artifact.md'), null, { timeout: 5000 });
    assert.equal(artRefreshCalls >= 1, true, `外屏产物列表真实触摸下拉刷新应调用产物刷新接口，实际：${artRefreshCalls}`);

    await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click());
    await page.waitForFunction(() => document.getElementById('session-workspace')?.dataset.outerDetailTab === 'chat' && document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
    await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click());
    await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'list');
  } finally {
    sessionsFake.listSessionArtifacts = origListArtOuter;
  }
  } finally {
    await touchCdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    await touchCdp.detach().catch(() => {});
  }

  // ⑥ 常规网页零变化（非 ?shell=harmony）
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(`${url}/`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());
  await page.waitForFunction(() => !document.getElementById('view-sessions')?.hidden);
  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="design"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-workspace-body [data-action="artifact-list"]')));
  await page.evaluate(() => document.querySelector('#session-workspace-body [data-action="artifact-list"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-workspace-body .artifact-panel .artifact-name')));
  const webZeroChange = await page.evaluate(() => {
    const vis = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    const artName = document.querySelector('#session-workspace-body .artifact-panel .artifact-name');
    const cs = artName ? getComputedStyle(artName) : null;
    return {
      isHarmonyAttr: document.documentElement.dataset.shell || '',
      hasVisibleAllTab: vis(document.querySelector('[data-harmony-kind="all"]')),
      swipeArchiveCount: document.querySelectorAll('[data-harmony-swipe-archive]').length,
      hasOuterSegbar: vis(document.getElementById('harmony-outer-detail-segbar')),
      hasSubpane: vis(document.getElementById('harmony-session-subpane')),
      webArtifactWhiteSpace: cs?.whiteSpace || '',
      webArtifactEllipsis: cs?.textOverflow || '',
    };
  });
  assert.equal(webZeroChange.isHarmonyAttr, '');
  assert.equal(webZeroChange.hasVisibleAllTab, false);
  assert.equal(webZeroChange.swipeArchiveCount, 0);
  assert.equal(webZeroChange.hasOuterSegbar, false);
  assert.equal(webZeroChange.hasSubpane, false);
  assert.equal(webZeroChange.webArtifactWhiteSpace, 'nowrap');
  assert.equal(webZeroChange.webArtifactEllipsis, 'ellipsis');

  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { withHarmonyPuraEnv } = await import('./browser-harmony-pura.spec.mjs');
  await withHarmonyPuraEnv(runHarmonySessionSpec);
}
