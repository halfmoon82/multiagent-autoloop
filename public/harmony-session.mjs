// 鸿蒙壳会话层级：内屏产物下置与右侧本会话 DAG 环、外屏安卓式 L1–L3 层级（全部筛选、下拉刷新、左滑归档、对话/产物分段、更多菜单、逐层返回）
import { el, renderArtifactPanel, renderSessionItems, sessionItemStatus } from './views.mjs';
import { renderHarmonyDagStage } from './progress-view.mjs';
import { matchesProject } from './status-sections.mjs';
import { stableReplace } from './dom-stable.mjs';

const $ = id => document.getElementById(id);
const KIND_LABELS = { normal: '普通会话', scheduling: '调度会话', design: '设计会话' };
const SWIPE_OPEN_WIDTH = 76;
const SWIPE_DIRECT_RATIO = 0.6;
const PTR_THRESHOLD = 48;

export function createHarmonySession({
  state,
  isHarmonyShell,
  api,
  activeWorkspaceSession,
  buildHarmonyDagModel,
  syncHarmonyDagSurfaces,
  hasDagRuns,
  refreshDagTracked,
  render,
}) {
  let outerKindAll = true;
  let outerDetailTab = 'chat';
  let lastSessionId = '';
  let moreMenuOpen = false;
  let openedPluginFromList = false;
  let openSwipeCollapse = null;
  let swipeGestureActive = false;
  let runDetailReturn = null;
  let lastFold = '';
  let sessionPtrBound = false;
  let listenersBound = false;

  const foldMode = () => document.documentElement.dataset.foldMode || '';
  const isOuterMode = () => isHarmonyShell() && foldMode() === 'outer';
  const isInnerMode = () => isHarmonyShell() && foldMode() === 'inner';

  function closeMoreMenu() {
    moreMenuOpen = false;
    const menu = $('harmony-outer-more-menu');
    if (menu) menu.hidden = true;
    const btn = document.querySelector('#session-workspace [data-action="harmony-outer-more"]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function closeOpenSwipe() {
    if (openSwipeCollapse) {
      const fn = openSwipeCollapse;
      openSwipeCollapse = null;
      fn();
    }
  }

  function setOuterPane(pane) {
    state.harmonyOuterPane = pane === 'detail' ? 'detail' : 'list';
    if (state.harmonyOuterPane === 'list') {
      outerDetailTab = 'chat';
      openedPluginFromList = false;
      closeMoreMenu();
    }
    const viewEl = $('view-sessions');
    if (viewEl) viewEl.dataset.outerSessionPane = state.harmonyOuterPane;
  }

  function getSessionUi(sessionId) {
    if (!isHarmonyShell()) return null;
    const pluginPaneEl = $('session-plugin-pane');
    return {
      subpaneMode: state.harmonySubpaneMode === 'progress' ? 'progress' : 'none',
      metaOpen: Boolean(state.harmonySessionMetaOpen[sessionId]),
      pluginOpen: Boolean(pluginPaneEl && !pluginPaneEl.hidden),
      artifactsCount: state.artifactsPanel?.sessionId === sessionId ? state.artifactsPanel.files.length : null,
    };
  }

  // 内屏与外屏均在卡片内联位置（对话与输入框下方）挂载产物面板；不再把产物放进内屏右侧副栏。
  function getInlineArtifacts() {
    return state.artifactsPanel;
  }

  function ensureHosts() {
    const workspace = $('session-workspace');
    if (!workspace) return null;
    let seg = $('harmony-outer-segbar');
    if (!seg) {
      seg = el('div', 'harmony-outer-segbar');
      seg.id = 'harmony-outer-segbar';
      seg.setAttribute('role', 'group');
      seg.setAttribute('aria-label', '会话页面切换');
      seg.hidden = true;
      for (const [mode, label] of [['chat', '对话'], ['plugin', '插件']]) {
        const btn = el('button', 'harmony-seg-btn', label);
        btn.type = 'button';
        btn.dataset.action = 'harmony-outer-pview';
        btn.dataset.id = mode;
        seg.append(btn);
      }
      workspace.prepend(seg);
    }
    let detailSeg = $('harmony-outer-detail-segbar');
    if (!detailSeg) {
      detailSeg = el('div', 'harmony-outer-detail-segbar');
      detailSeg.id = 'harmony-outer-detail-segbar';
      detailSeg.setAttribute('role', 'tablist');
      detailSeg.setAttribute('aria-label', '会话详情分段');
      detailSeg.hidden = true;
      for (const [mode, label] of [['chat', '对话'], ['artifacts', '产物']]) {
        const btn = el('button', 'harmony-seg-btn', label);
        btn.type = 'button';
        btn.setAttribute('role', 'tab');
        btn.dataset.action = 'harmony-outer-detail-tab';
        btn.dataset.id = mode;
        detailSeg.append(btn);
      }
      seg.after(detailSeg);
    }
    let moreMenu = $('harmony-outer-more-menu');
    if (!moreMenu) {
      moreMenu = el('div', 'harmony-outer-more-menu');
      moreMenu.id = 'harmony-outer-more-menu';
      moreMenu.setAttribute('role', 'menu');
      moreMenu.setAttribute('aria-label', '更多操作');
      moreMenu.hidden = true;
      workspace.append(moreMenu);
    }
    let sub = $('harmony-session-subpane');
    if (!sub) {
      sub = el('aside', 'harmony-session-subpane');
      sub.id = 'harmony-session-subpane';
      sub.setAttribute('aria-label', '会话右侧副栏');
      sub.hidden = true;
      workspace.append(sub);
    }
    return sub;
  }

  function bindGlobalListeners() {
    if (listenersBound || typeof document === 'undefined') return;
    listenersBound = true;

    const backBottom = el('button', 'harmony-back-bottom', '↓');
    backBottom.type = 'button';
    backBottom.dataset.harmonyBackBottom = '1';
    backBottom.setAttribute('aria-label', '回到底部');
    backBottom.title = '回到底部';
    backBottom.hidden = true;
    document.body.append(backBottom);
    let activeLog = null;
    const syncBackBottom = () => {
      const log = activeLog;
      const rect = log?.getBoundingClientRect();
      if (!isHarmonyShell() || !log?.isConnected || !rect?.height || rect.bottom <= 0 || rect.top >= window.innerHeight
        || log.scrollHeight - log.scrollTop - log.clientHeight < 40) {
        backBottom.hidden = true;
        return;
      }
      backBottom.style.left = `${Math.max(0, rect.right - 50)}px`;
      backBottom.style.top = `${Math.min(window.innerHeight, rect.bottom) - 50}px`;
      backBottom.hidden = false;
    };
    document.addEventListener('scroll', event => {
      if (event.target?.matches?.('#session-workspace .chat-log')) activeLog = event.target;
      syncBackBottom();
    }, true);
    new MutationObserver(syncBackBottom).observe(document.getElementById('session-workspace'), { childList: true, subtree: true });
    document.addEventListener('click', event => {
      if (event.target?.closest?.('.navigation [data-view], #session-items [data-session]')) backBottom.hidden = true;
    });
    window.addEventListener('resize', syncBackBottom);
    backBottom.addEventListener('click', () => {
      if (!activeLog?.isConnected) return;
      activeLog.scrollTop = activeLog.scrollHeight;
      syncBackBottom();
    });

    // 捕获阶段先切出「全部」态，避免 app.mjs 按钮监听先 render() 时仍落回全部
    document.addEventListener('click', event => {
      if (!isHarmonyShell()) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.session-kind-tabs [data-kind]')) {
        outerKindAll = false;
        closeOpenSwipe();
      }
    }, true);

    document.addEventListener('click', event => {
      if (!isHarmonyShell()) return;
      const target = event.target;
      if (!(target instanceof Element)) return;

      // 切到全部筛选
      const kindAllBtn = target.closest('[data-harmony-kind="all"]');
      if (kindAllBtn) {
        outerKindAll = true;
        closeOpenSwipe();
        syncOuterList({ force: true });
        return;
      }

      // 外屏 L1 点击 🔌 插件 (n) 进入 L3 插件面板
      if (target.closest('#session-plugins-entry') && isOuterMode() && state.harmonyOuterPane === 'list') {
        openedPluginFromList = true;
        state.harmonyOuterPview = 'plugin';
        setOuterPane('detail');
        queueMicrotask(() => syncSubpane());
        return;
      }

      // 内屏右侧栏「查看运行详情 →」：切到 #view-dag 并展示完整 #dag-detail 与返回条
      const detailBtn = target.closest('[data-harmony-open-run-detail]');
      if (detailBtn) {
        const runId = detailBtn.dataset.harmonyOpenRunDetail || '';
        runDetailReturn = { runId, fromSession: true };
        const viewDag = $('view-dag');
        if (viewDag) {
          viewDag.dataset.harmonyRunDetail = '1';
          let backBar = $('harmony-run-detail-backbar');
          if (!backBar) {
            backBar = el('div', 'harmony-run-detail-backbar');
            backBar.id = 'harmony-run-detail-backbar';
            const backBtn = el('button', 'button secondary harmony-run-detail-back', '‹ 返回会话');
            backBtn.type = 'button';
            backBtn.dataset.harmonyBackFromDetail = '1';
            backBar.append(backBtn);
            const anchor = $('dag-detail');
            if (anchor) anchor.before(backBar); else viewDag.prepend(backBar);
          }
          backBar.hidden = false;
        }
        return;
      }

      // 运行详情页返回原会话与原 DAG
      if (target.closest('[data-harmony-back-from-detail="1"]')) {
        const viewDag = $('view-dag');
        if (viewDag) delete viewDag.dataset.harmonyRunDetail;
        const backBar = $('harmony-run-detail-backbar');
        if (backBar) backBar.hidden = true;
        if (runDetailReturn?.runId) state.harmonySelectedDagRun = runDetailReturn.runId;
        state.harmonySubpaneMode = 'progress';
        runDetailReturn = null;
        document.querySelector('.navigation [data-view="sessions"]')?.click();
        syncSubpane({ force: true });
        return;
      }

      // 主动点击导航「DAG」回到 DAG 舞台时清理运行详情覆盖态
      if (target.closest('.navigation [data-view="dag"]')) {
        const viewDag = $('view-dag');
        if (viewDag) delete viewDag.dataset.harmonyRunDetail;
        const backBar = $('harmony-run-detail-backbar');
        if (backBar) backBar.hidden = true;
        runDetailReturn = null;
        return;
      }

      // 点击更多菜单项
      const menuBtn = target.closest('#harmony-outer-more-menu [data-harmony-menu-item]');
      if (menuBtn) {
        const op = menuBtn.dataset.harmonyMenuItem;
        const selected = activeWorkspaceSession();
        closeMoreMenu();
        if (op === 'plugins') {
          void handleAction('harmony-toggle-plugins', selected?.id || '');
        } else if (op === 'info' && selected) {
          void handleAction('harmony-session-info', selected.id);
        } else if (op === 'resume-or-new') {
          const resumeBtn = document.querySelector('#session-workspace-body [data-action="resume-session"]');
          if (resumeBtn) resumeBtn.click();
          else $('session-new')?.click();
        } else if (op === 'approve-plan') {
          document.querySelector('#session-workspace-body [data-action="approve-plan"]')?.click();
        } else if (op === 'close-session') {
          document.querySelector('#session-workspace-body [data-action="close-session"]')?.click();
        }
        return;
      }

      // 点空白处关闭更多菜单
      if (moreMenuOpen && !target.closest('#harmony-outer-more-menu') && !target.closest('[data-action="harmony-outer-more"]')) {
        closeMoreMenu();
      }
    });

    document.addEventListener('keydown', event => {
      if (event.key === 'Escape' && moreMenuOpen) closeMoreMenu();
    });
  }

  function attachPullToRefresh(scroller, indicator, { idleText, onRefresh, checkPageTop = false }) {
    if (!scroller || !indicator || scroller.dataset.harmonyPtrBound === '1') return;
    scroller.dataset.harmonyPtrBound = '1';
    let startY = null;
    let startX = null;
    let activeTouchId = null;
    let activePointerId = null;
    let pulling = false;
    let ready = false;
    let refreshing = false;

    const isAtTop = () => {
      if (scroller.scrollTop > 0) return false;
      if (checkPageTop) {
        if ((scroller.parentElement?.scrollTop || 0) > 0) return false;
        if ((document.scrollingElement?.scrollTop || window.scrollY || 0) > 0) return false;
      }
      return true;
    };

    const reset = () => {
      pulling = false;
      ready = false;
      startY = null;
      startX = null;
      activeTouchId = null;
      activePointerId = null;
      indicator.dataset.ptrState = 'idle';
      indicator.style.removeProperty('--ptr-pull');
      indicator.textContent = idleText;
    };

    const updatePull = dy => {
      const pull = Math.min(80, Math.max(0, dy * 0.55));
      ready = pull >= PTR_THRESHOLD;
      indicator.dataset.ptrState = ready ? 'ready' : 'pulling';
      indicator.style.setProperty('--ptr-pull', `${Math.round(pull)}px`);
      indicator.textContent = ready ? '松开立即刷新' : idleText;
    };

    const end = async () => {
      if (startY === null) return;
      const shouldRefresh = pulling && ready && !refreshing;
      startY = null;
      startX = null;
      activeTouchId = null;
      activePointerId = null;
      pulling = false;
      if (!shouldRefresh) { reset(); return; }
      refreshing = true;
      indicator.dataset.ptrState = 'refreshing';
      indicator.textContent = '正在刷新…';
      try {
        await onRefresh();
      } finally {
        refreshing = false;
        reset();
      }
    };

    // 真实触摸路径：顶部向下拉时在 non-passive touchmove 内 preventDefault，防止浏览器接管纵向拖动并发 pointercancel
    scroller.addEventListener('touchstart', event => {
      if (!isHarmonyShell() || refreshing || swipeGestureActive) return;
      if (event.touches.length !== 1 || !isAtTop()) return;
      const touch = event.touches[0];
      activeTouchId = touch.identifier;
      activePointerId = null;
      startY = touch.clientY;
      startX = touch.clientX;
      pulling = false;
      ready = false;
    }, { passive: true });

    scroller.addEventListener('touchmove', event => {
      if (activeTouchId === null || startY === null || refreshing || swipeGestureActive) return;
      if (event.touches.length !== 1) { reset(); return; }
      const touch = [...event.touches].find(t => t.identifier === activeTouchId);
      if (!touch) return;
      const dy = touch.clientY - startY;
      const dx = touch.clientX - startX;
      if (!pulling) {
        if (!isAtTop()) { reset(); return; }
        if (dy <= 0) {
          if (dy < -6) reset();
          return;
        }
        if (Math.abs(dx) > 6 && Math.abs(dx) >= Math.abs(dy)) { reset(); return; }
        if (Math.abs(dy) <= Math.abs(dx) * 1.15) return;
        if (event.cancelable) event.preventDefault();
        if (dy < 6) return;
        pulling = true;
      } else if (event.cancelable) {
        event.preventDefault();
      }
      updatePull(dy);
    }, { passive: false });

    scroller.addEventListener('touchend', event => {
      if (activeTouchId === null) return;
      if (![...event.changedTouches].some(t => t.identifier === activeTouchId)) return;
      void end();
    }, { passive: true });

    scroller.addEventListener('touchcancel', event => {
      if (activeTouchId === null) return;
      if (![...event.changedTouches].some(t => t.identifier === activeTouchId)) return;
      reset();
    }, { passive: true });

    // 非触摸指针（鼠标/触控笔）回退；忽略 touch pointerType 避免浏览器 pointercancel 打断触摸下拉
    scroller.addEventListener('pointerdown', event => {
      if (event.pointerType === 'touch') return;
      if (!isHarmonyShell() || refreshing || swipeGestureActive) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (!isAtTop()) return;
      activePointerId = event.pointerId;
      startY = event.clientY;
      startX = event.clientX;
      pulling = false;
      ready = false;
    });

    scroller.addEventListener('pointermove', event => {
      if (event.pointerType === 'touch' || event.pointerId !== activePointerId) return;
      if (startY === null || refreshing || swipeGestureActive) return;
      const dy = event.clientY - startY;
      const dx = event.clientX - startX;
      if (!pulling) {
        if (dy < 10) return;
        if (Math.abs(dy) <= Math.abs(dx) * 1.15) { reset(); return; }
        pulling = true;
      }
      updatePull(dy);
    });

    scroller.addEventListener('pointerup', event => {
      if (event.pointerType === 'touch' || event.pointerId !== activePointerId) return;
      void end();
    });
    scroller.addEventListener('pointercancel', event => {
      if (event.pointerType === 'touch' || event.pointerId !== activePointerId) return;
      reset();
    });
  }

  async function refreshSessionArtifacts(sessionId) {
    const data = await api(`/api/scheduling-sessions/${encodeURIComponent(sessionId)}/artifacts`);
    state.artifactsPanel = { sessionId, files: data.files || [] };
    const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(sessionId))}"]`);
    if (card) {
      const fresh = renderArtifactPanel(sessionId, state.artifactsPanel);
      const existing = card.querySelector(':scope > .artifact-panel');
      if (existing) existing.replaceWith(fresh);
      else {
        const anchor = card.querySelector(':scope > .actions');
        if (anchor) anchor.before(fresh); else card.append(fresh);
      }
      enhanceArtifactPanel(card, sessionId);
    }
    syncTopbarButtons();
    syncOuterDetailSegbar();
  }

  function enhanceArtifactPanel(card, sessionId) {
    if (!isHarmonyShell() || !card) return;
    const panel = card.querySelector(':scope > .artifact-panel');
    if (!panel) return;
    const count = state.artifactsPanel?.sessionId === sessionId ? state.artifactsPanel.files.length : panel.querySelectorAll('.artifact-row').length;
    let head = panel.querySelector(':scope > .harmony-artifact-head');
    if (!head) {
      head = el('div', 'harmony-artifact-head');
      head.append(el('strong', '', '本会话产物'), el('span', 'harmony-artifact-count', `${count} 项`));
      panel.prepend(head);
    } else {
      const cnt = head.querySelector('.harmony-artifact-count');
      if (cnt) cnt.textContent = `${count} 项`;
    }
    let ptr = panel.querySelector(':scope > .harmony-ptr[data-harmony-ptr="artifacts"]');
    if (!ptr) {
      ptr = el('div', 'harmony-ptr harmony-ptr-artifacts', '↓ 下拉刷新 · 产物不单独归档，随会话归档');
      ptr.dataset.harmonyPtr = 'artifacts';
      ptr.dataset.ptrState = 'idle';
      head.after(ptr);
    }
    attachPullToRefresh(panel, ptr, {
      idleText: '↓ 下拉刷新 · 产物不单独归档，随会话归档',
      onRefresh: () => refreshSessionArtifacts(sessionId),
    });
  }

  function bindSessionSwipe(item) {
    const sid = item.dataset.session;
    const selectBtn = item.querySelector('.session-select');
    if (selectBtn && item.dataset.kind) selectBtn.dataset.kind = item.dataset.kind;
    if (!sid || item.querySelector(':scope > .harmony-swipe-fg')) return;
    const fg = el('div', 'harmony-swipe-fg');
    while (item.firstChild) fg.append(item.firstChild);
    const archBtn = el('button', 'harmony-swipe-archive', '归档');
    archBtn.type = 'button';
    archBtn.dataset.harmonySwipeArchive = sid;
    archBtn.setAttribute('aria-label', '归档会话');
    item.append(archBtn, fg);

    const triggerArchive = () => {
      delete item.dataset.justSwiped;
      collapse();
      item.querySelector('[data-action="archive-session"]')?.click();
    };

    const setOffset = (px, animate) => {
      fg.style.transition = animate ? 'transform 160ms ease-out' : 'none';
      fg.style.transform = px ? `translateX(${px}px)` : '';
    };

    const collapse = () => {
      setOffset(0, true);
      item.classList.remove('is-swipe-open', 'is-swiping');
      if (openSwipeCollapse === collapse) openSwipeCollapse = null;
    };

    let startX = null;
    let startY = null;
    let baseOffset = 0;
    let offset = 0;
    let locked = null;
    let dragged = false;

    fg.addEventListener('pointerdown', event => {
      if (!isOuterMode()) return;
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      if (event.target instanceof Element && event.target.closest('.session-item-actions')) return;
      if (openSwipeCollapse && openSwipeCollapse !== collapse) closeOpenSwipe();
      startX = event.clientX;
      startY = event.clientY;
      baseOffset = item.classList.contains('is-swipe-open') ? -SWIPE_OPEN_WIDTH : 0;
      offset = baseOffset;
      locked = null;
      dragged = false;
    });

    fg.addEventListener('pointermove', event => {
      if (startX === null || !isOuterMode()) return;
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!locked) {
        if (Math.hypot(dx, dy) < 8) return;
        locked = Math.abs(dx) > Math.abs(dy) * 1.15 ? 'h' : 'v';
        if (locked === 'v') { startX = null; return; }
        swipeGestureActive = true;
        item.classList.add('is-swiping');
      }
      dragged = true;
      const width = Math.max(item.getBoundingClientRect().width || fg.getBoundingClientRect().width || 320, 120);
      offset = Math.min(0, Math.max(-width, baseOffset + dx));
      setOffset(offset, false);
    });

    const finish = cancelled => {
      if (startX === null) return;
      startX = null;
      startY = null;
      item.classList.remove('is-swiping');
      if (locked !== 'h') { locked = null; return; }
      locked = null;
      swipeGestureActive = false;
      if (dragged) {
        item.dataset.justSwiped = '1';
        setTimeout(() => { delete item.dataset.justSwiped; }, 320);
      }
      if (cancelled) { collapse(); return; }
      const width = Math.max(item.getBoundingClientRect().width || fg.getBoundingClientRect().width || 320, 120);
      const ratio = Math.abs(offset) / width;
      if (ratio >= SWIPE_DIRECT_RATIO) {
        triggerArchive();
        return;
      }
      if (Math.abs(offset) >= 36) {
        setOffset(-SWIPE_OPEN_WIDTH, true);
        item.classList.add('is-swipe-open');
        openSwipeCollapse = collapse;
      } else {
        collapse();
      }
    };

    fg.addEventListener('pointerup', () => finish(false));
    fg.addEventListener('pointercancel', () => finish(true));

    fg.addEventListener('click', event => {
      if (!isOuterMode()) return;
      if (event.target instanceof Element && event.target.closest('.session-item-actions')) return;
      if (item.dataset.justSwiped === '1') {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (item.classList.contains('is-swipe-open')) {
        event.preventDefault();
        event.stopPropagation();
        collapse();
      }
    }, true);

    archBtn.addEventListener('click', event => {
      event.preventDefault();
      event.stopPropagation();
      triggerArchive();
    });
  }

  function syncOuterList({ force = false } = {}) {
    if (!isHarmonyShell()) return;
    const tabs = document.querySelector('#session-sidebar .session-kind-tabs');
    const scoped = (state.sessions || []).filter(s => matchesProject(s.project, state.projectFilter, state.projects));
    if (tabs) {
      let allBtn = tabs.querySelector('[data-harmony-kind="all"]');
      if (!allBtn) {
        allBtn = el('button', 'harmony-outer-kind-all');
        allBtn.type = 'button';
        allBtn.setAttribute('role', 'tab');
        allBtn.dataset.harmonyKind = 'all';
        const cnt = el('span', 'kind-count', String(scoped.length));
        cnt.dataset.harmonyKindCount = 'all';
        allBtn.append('全部 ', cnt);
        tabs.prepend(allBtn);
      } else {
        const cnt = allBtn.querySelector('[data-harmony-kind-count="all"]');
        if (cnt) cnt.textContent = String(scoped.length);
      }
      const useAll = isOuterMode() && outerKindAll && !String(state.sessionQuery || '').trim();
      allBtn.classList.toggle('active', useAll);
      allBtn.setAttribute('aria-selected', useAll ? 'true' : 'false');
      if (useAll) {
        tabs.querySelectorAll('[data-kind]').forEach(btn => {
          btn.classList.remove('active');
          btn.setAttribute('aria-selected', 'false');
        });
      }
    }

    const listEl = $('session-items');
    if (!listEl) return;

    // 外屏下拉刷新指示条
    if (!sessionPtrBound && listEl.parentElement) {
      sessionPtrBound = true;
      let ptr = listEl.parentElement.querySelector('.harmony-ptr[data-harmony-ptr="sessions"]');
      if (!ptr) {
        ptr = el('div', 'harmony-ptr harmony-ptr-sessions', '↓ 下拉刷新 · 松开刷新');
        ptr.dataset.harmonyPtr = 'sessions';
        ptr.dataset.ptrState = 'idle';
        listEl.before(ptr);
      }
      attachPullToRefresh(listEl, ptr, {
        idleText: '↓ 下拉刷新 · 松开刷新',
        checkPageTop: true,
        onRefresh: async () => {
          const [liveRes, archRes] = await Promise.allSettled([
            api('/api/scheduling-sessions'),
            api('/api/session-archives'),
          ]);
          if (liveRes.status === 'fulfilled') {
            state.sessions = Array.isArray(liveRes.value) ? liveRes.value : (liveRes.value?.sessions || []);
          }
          if (archRes.status === 'fulfilled') {
            state.archived = Array.isArray(archRes.value) ? archRes.value : (archRes.value?.archives || archRes.value?.sessions || []);
          }
          render();
        },
      });
    }

    if (!isOuterMode()) return;

    // 外屏「全部」模式下渲染全部项目内活跃会话（未在滑动交互且未展开左滑时）
    const useAll = outerKindAll && !String(state.sessionQuery || '').trim();
    if (useAll && !swipeGestureActive && !openSwipeCollapse) {
      const nodes = renderSessionItems(scoped, { collapsed: state.collapsedSessions || {} });
      stableReplace(listEl, nodes, { force });
      const activeId = state.selectedSession || scoped[0]?.id || '';
      const byId = new Map(scoped.map(s => [String(s.id), s]));
      for (const item of listEl.querySelectorAll('.session-item[data-session]')) {
        item.classList.toggle('active', item.dataset.session === activeId);
        const live = byId.get(item.dataset.session);
        if (live) {
          const st = sessionItemStatus(live);
          item.dataset.status = live.status || '';
          item.classList.toggle('is-busy', st.busy);
        }
      }
    }

    // 给外屏所有活跃会话卡片挂载左滑归档
    for (const item of listEl.querySelectorAll('.session-item[data-session]')) {
      bindSessionSwipe(item);
    }
  }

  function syncOuterDetailSegbar() {
    const workspace = $('session-workspace');
    const detailSeg = $('harmony-outer-detail-segbar');
    if (!workspace || !detailSeg) return;
    const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
    const selected = activeWorkspaceSession();
    const showDetailSeg = isOuterMode() && !pluginOpen && Boolean(selected);
    detailSeg.hidden = !showDetailSeg;
    workspace.dataset.outerDetailTab = showDetailSeg ? outerDetailTab : 'chat';
    const artCount = selected && state.artifactsPanel?.sessionId === selected.id ? state.artifactsPanel.files.length : null;
    detailSeg.querySelectorAll('[data-action="harmony-outer-detail-tab"]').forEach(btn => {
      const mode = btn.dataset.id;
      const active = mode === outerDetailTab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
      if (mode === 'artifacts') {
        btn.textContent = Number.isFinite(artCount) && artCount > 0 ? `产物 (${artCount})` : '产物';
      }
    });
  }

  function renderMoreMenu() {
    const menu = $('harmony-outer-more-menu');
    if (!menu) return;
    const selected = activeWorkspaceSession();
    const closed = selected ? ['closing', 'closed'].includes(selected.status) : true;
    const items = [
      { id: 'plugins', label: '🔌 插件' },
      { id: 'info', label: '会话详情' },
      { id: 'resume-or-new', label: '继续调度 · 新建会话' },
    ];
    if (selected && (selected.kind || 'scheduling') === 'design' && !selected.planApproved && !closed) {
      items.push({ id: 'approve-plan', label: '放行计划' });
    }
    if (selected && !closed) {
      items.push({ id: 'close-session', label: '关闭会话', danger: true });
    }
    const nodes = items.map(item => {
      const btn = el('button', `harmony-more-item${item.danger ? ' danger' : ''}`, item.label);
      btn.type = 'button';
      btn.setAttribute('role', 'menuitem');
      btn.dataset.harmonyMenuItem = item.id;
      return btn;
    });
    menu.replaceChildren(...nodes);
    menu.hidden = !moreMenuOpen || !isOuterMode();
  }

  function syncOuterCardDecorations() {
    if (!isHarmonyShell()) return;
    const selected = activeWorkspaceSession();
    if (selected) {
      if (lastSessionId && lastSessionId !== selected.id) {
        outerDetailTab = 'chat';
        closeMoreMenu();
      }
      lastSessionId = selected.id;
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(selected.id)}"]`);
      if (card) {
        const titleBox = card.querySelector('.harmony-session-topbar .harmony-ws-title');
        if (titleBox) {
          const st = sessionItemStatus(selected);
          const metaText = [KIND_LABELS[selected.kind] || '调度会话', selected.agent, selected.model, st.label].filter(Boolean).join(' · ');
          let metaEl = titleBox.querySelector('.harmony-outer-hero-meta');
          if (!metaEl) {
            metaEl = el('span', 'harmony-outer-hero-meta', metaText);
            titleBox.append(metaEl);
          } else if (metaEl.textContent !== metaText) {
            metaEl.textContent = metaText;
          }
        }
        const actions = card.querySelector('.harmony-session-topbar .harmony-ws-actions');
        if (actions && !actions.querySelector('[data-action="harmony-outer-more"]')) {
          const moreBtn = el('button', 'harmony-ws-btn harmony-more-btn', '⋯');
          moreBtn.type = 'button';
          moreBtn.dataset.action = 'harmony-outer-more';
          moreBtn.dataset.id = selected.id;
          moreBtn.title = '更多';
          moreBtn.setAttribute('aria-label', '更多');
          moreBtn.setAttribute('aria-haspopup', 'menu');
          moreBtn.setAttribute('aria-expanded', moreMenuOpen ? 'true' : 'false');
          actions.append(moreBtn);
        }
        enhanceArtifactPanel(card, selected.id);
      }
    } else if (state.archivedView && isOuterMode()) {
      const archCard = document.querySelector('#session-workspace-body > article');
      if (archCard && !archCard.querySelector('.harmony-archive-topbar')) {
        const bar = el('div', 'harmony-session-topbar harmony-archive-topbar');
        const back = el('button', 'harmony-ws-btn harmony-back-btn', '‹ 会话列表');
        back.type = 'button';
        back.dataset.action = 'harmony-back-sessions';
        back.setAttribute('aria-label', '返回会话列表');
        bar.append(back, el('strong', 'harmony-subpane-title', '已归档会话'));
        archCard.prepend(bar);
      }
    }
  }

  function syncTopbarButtons() {
    const selected = activeWorkspaceSession();
    const card = selected ? document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(selected.id)}"]`) : null;
    if (!card) return;
    const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
    const subMode = pluginOpen ? 'none' : (state.harmonySubpaneMode === 'progress' ? 'progress' : 'none');
    const metaOpen = Boolean(state.harmonySessionMetaOpen[selected.id]);
    const infoBtn = card.querySelector('[data-action="harmony-session-info"]');
    if (infoBtn) { infoBtn.classList.toggle('active', metaOpen); infoBtn.setAttribute('aria-expanded', metaOpen ? 'true' : 'false'); }
    const artOpen = isOuterMode()
      ? outerDetailTab === 'artifacts'
      : Boolean(card.querySelector(':scope > .artifact-panel'));
    const artBtn = card.querySelector('[data-action="harmony-toggle-artifacts"]');
    if (artBtn) {
      artBtn.classList.toggle('active', artOpen);
      artBtn.setAttribute('aria-expanded', artOpen ? 'true' : 'false');
      if (state.artifactsPanel?.sessionId === selected.id && state.artifactsPanel.files.length > 0) {
        artBtn.textContent = `📄 ${state.artifactsPanel.files.length}`;
      }
    }
    const plugBtn = card.querySelector('[data-action="harmony-toggle-plugins"]');
    if (plugBtn) { plugBtn.classList.toggle('active', pluginOpen); plugBtn.setAttribute('aria-expanded', pluginOpen ? 'true' : 'false'); }
    const progBtn = card.querySelector('[data-harmony-progress-toggle]');
    if (progBtn) { progBtn.classList.toggle('active', subMode === 'progress'); progBtn.setAttribute('aria-expanded', subMode === 'progress' ? 'true' : 'false'); }
    const moreBtn = card.querySelector('[data-action="harmony-outer-more"]');
    if (moreBtn) { moreBtn.classList.toggle('active', moreMenuOpen); moreBtn.setAttribute('aria-expanded', moreMenuOpen ? 'true' : 'false'); }
  }

  function attachRingSwipe(target, activeViews, currentIdx) {
    if (!target || activeViews.length === 0) return;
    target.dataset.harmonyRingSwipe = '1';
    let x0 = null;
    let y0 = null;
    let dx = 0;

    const resetTransform = () => {
      target.style.transition = 'transform 180ms ease-out';
      target.style.transform = '';
    };

    target.addEventListener('pointerdown', event => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      x0 = event.clientX;
      y0 = event.clientY;
      dx = 0;
      target.style.transition = 'none';
    });

    target.addEventListener('pointermove', event => {
      if (x0 === null) return;
      const curDx = event.clientX - x0;
      const curDy = event.clientY - y0;
      if (Math.abs(curDx) <= Math.abs(curDy)) return;
      dx = curDx;
      const atEdge = (dx > 0 && currentIdx === 0) || (dx < 0 && currentIdx === activeViews.length - 1);
      const shift = atEdge ? Math.max(-24, Math.min(24, dx * 0.25)) : Math.max(-64, Math.min(64, dx * 0.5));
      target.style.transform = `translateX(${Math.round(shift)}px)`;
    });

    const finish = cancelled => {
      if (x0 === null) return;
      x0 = null;
      y0 = null;
      resetTransform();
      if (cancelled) return;
      if (dx <= -40 && currentIdx < activeViews.length - 1) {
        state.harmonySelectedDagRun = activeViews[currentIdx + 1].id;
        syncSubpane({ force: true });
        syncHarmonyDagSurfaces({ force: true });
      } else if (dx >= 40 && currentIdx > 0) {
        state.harmonySelectedDagRun = activeViews[currentIdx - 1].id;
        syncSubpane({ force: true });
        syncHarmonyDagSurfaces({ force: true });
      }
    };

    target.addEventListener('pointerup', () => finish(false));
    target.addEventListener('pointercancel', () => finish(true));
  }

  function renderInnerDagSubpaneBody() {
    const body = el('div', 'harmony-subpane-body');
    const { activeViews } = buildHarmonyDagModel();
    if (!activeViews.length) {
      body.append(el('div', 'empty', '当前没有在途项目任务。'));
      return body;
    }
    const selectedSession = activeWorkspaceSession();
    if (!activeViews.some(v => v.id === state.harmonySelectedDagRun)) {
      const matched = selectedSession?.project
        ? activeViews.find(v => matchesProject(v.extra?.run?.project || v.project || '', selectedSession.project, state.projects))
        : null;
      state.harmonySelectedDagRun = (matched || activeViews[0]).id;
    }
    const currentIdx = Math.max(0, activeViews.findIndex(v => v.id === state.harmonySelectedDagRun));
    const current = activeViews[currentIdx];

    const stageWrap = renderHarmonyDagStage(activeViews, [], {
      selectedRunId: current.id,
      compact: true,
      onSelectRun: runId => {
        state.harmonySelectedDagRun = runId;
        syncSubpane({ force: true });
        syncHarmonyDagSurfaces({ force: true });
      },
    });
    // 移除旧版多 DAG 切换胶囊，改为环顶圆点与 n / N 指示
    stageWrap.querySelector('.harmony-dag-capsules')?.remove();

    const dotsBar = el('div', 'harmony-ring-dots');
    dotsBar.dataset.harmonyRingDots = '1';
    for (let i = 0; i < activeViews.length; i += 1) {
      const view = activeViews[i];
      const dot = el('button', `harmony-ring-dot${i === currentIdx ? ' active' : ''}`);
      dot.type = 'button';
      dot.dataset.harmonyRingDot = view.id;
      dot.setAttribute('aria-label', `切换到第 ${i + 1} 条 DAG`);
      dot.setAttribute('aria-pressed', i === currentIdx ? 'true' : 'false');
      dot.addEventListener('click', () => {
        state.harmonySelectedDagRun = view.id;
        syncSubpane({ force: true });
        syncHarmonyDagSurfaces({ force: true });
      });
      dotsBar.append(dot);
    }
    dotsBar.append(el('span', 'harmony-ring-counter', `${currentIdx + 1} / ${activeViews.length}`));

    const stageHead = stageWrap.querySelector('.harmony-dag-stage-head');
    if (stageHead) stageHead.after(dotsBar); else stageWrap.prepend(dotsBar);

    const swipeHost = stageWrap.querySelector('.overview-ring-frame') || stageWrap.querySelector('.overview-progress') || stageWrap;
    attachRingSwipe(swipeHost, activeViews, currentIdx);

    const detailBtn = el('button', 'button primary harmony-run-detail-btn', '查看运行详情 →');
    detailBtn.type = 'button';
    detailBtn.dataset.dagOpen = current.id;
    detailBtn.dataset.harmonyOpenRunDetail = current.id;
    const nodeBox = stageWrap.querySelector('.overview-node');
    if (nodeBox) nodeBox.prepend(detailBtn); else stageWrap.append(detailBtn);

    body.append(stageWrap);
    return body;
  }

  function syncSubpane({ force = false } = {}) {
    bindGlobalListeners();
    const workspace = $('session-workspace');
    const sub = ensureHosts();
    if (!workspace || !sub) return;
    if (!isHarmonyShell()) {
      workspace.classList.remove('has-harmony-subpane');
      sub.hidden = true;
      sub.replaceChildren();
      delete workspace.dataset.outerPview;
      delete workspace.dataset.outerDetailTab;
      const seg = $('harmony-outer-segbar');
      if (seg) seg.hidden = true;
      const detailSeg = $('harmony-outer-detail-segbar');
      if (detailSeg) detailSeg.hidden = true;
      closeMoreMenu();
      return;
    }

    syncOuterList({ force });
    syncOuterCardDecorations();

    const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
    if (pluginOpen && state.harmonySubpaneMode !== 'none') state.harmonySubpaneMode = 'none';
    if (state.harmonySubpaneMode === 'artifacts') state.harmonySubpaneMode = 'none';

    const seg = $('harmony-outer-segbar');
    if (seg) {
      seg.hidden = !(isOuterMode() && pluginOpen);
      workspace.dataset.outerPview = pluginOpen ? (state.harmonyOuterPview || 'plugin') : 'chat';
      seg.querySelectorAll('[data-action="harmony-outer-pview"]').forEach(btn => {
        const active = btn.dataset.id === workspace.dataset.outerPview;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    } else {
      delete workspace.dataset.outerPview;
    }

    syncOuterDetailSegbar();
    renderMoreMenu();

    const showInnerSub = isInnerMode() && !pluginOpen && state.harmonySubpaneMode === 'progress';
    workspace.classList.toggle('has-harmony-subpane', showInnerSub);
    sub.hidden = !showInnerSub;
    syncTopbarButtons();
    if (!showInnerSub) { sub.replaceChildren(); return; }

    const head = el('div', 'harmony-subpane-head');
    const closeBtn = el('button', 'harmony-ws-btn', '×');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'harmony-close-subpane';
    closeBtn.setAttribute('aria-label', '收起');
    head.append(el('strong', 'harmony-subpane-title', '项目任务进度'), closeBtn);
    const body = renderInnerDagSubpaneBody();
    stableReplace(sub, [head, body], { force });
  }

  function syncShellState({ harmony, fold }) {
    const prevFold = lastFold;
    lastFold = fold || '';
    if (harmony) {
      const sessionsView = $('view-sessions');
      if (sessionsView && !sessionsView.dataset.outerSessionPane) {
        sessionsView.dataset.outerSessionPane = state.harmonyOuterPane;
      }
      if (fold === 'inner' && document.querySelector('#session-workspace-body .session-card')) {
        setOuterPane('detail');
      }
      if (fold !== 'outer') {
        closeOpenSwipe();
        closeMoreMenu();
      }
      if (prevFold === 'outer' && fold === 'inner' && outerKindAll) {
        render();
        return;
      }
    }
    syncSubpane();
  }

  async function handleAction(action, id) {
    if (action === 'harmony-back-sessions') {
      closeMoreMenu();
      const pluginPane = $('session-plugin-pane');
      if (isOuterMode() && pluginPane && !pluginPane.hidden) {
        const trigger = document.querySelector('#session-workspace-body .session-plugin-trigger') || $('session-plugins-entry');
        trigger?.click();
        if (openedPluginFromList) setOuterPane('list');
        syncSubpane();
        return true;
      }
      if (isOuterMode() && outerDetailTab === 'artifacts') {
        outerDetailTab = 'chat';
        syncSubpane();
        return true;
      }
      setOuterPane('list');
      return true;
    }
    if (action === 'harmony-outer-more') {
      moreMenuOpen = !moreMenuOpen;
      renderMoreMenu();
      syncTopbarButtons();
      return true;
    }
    if (action === 'harmony-outer-detail-tab') {
      closeMoreMenu();
      const next = id === 'artifacts' ? 'artifacts' : 'chat';
      outerDetailTab = next;
      const selected = activeWorkspaceSession();
      if (next === 'artifacts' && selected) {
        await refreshSessionArtifacts(selected.id);
      }
      syncSubpane();
      return true;
    }
    if (action === 'harmony-session-info') {
      state.harmonySessionMetaOpen[id] = !state.harmonySessionMetaOpen[id];
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(id))}"]`);
      card?.querySelectorAll('.run-top, .rule-meta').forEach(node => node.classList.toggle('harmony-meta-hidden', !state.harmonySessionMetaOpen[id]));
      syncTopbarButtons();
      return true;
    }
    if (action === 'harmony-close-subpane') {
      state.harmonySubpaneMode = 'none';
      syncSubpane({ force: true });
      return true;
    }
    if (action === 'harmony-toggle-progress') {
      if (state.harmonySubpaneMode === 'progress') {
        state.harmonySubpaneMode = 'none';
      } else {
        const pluginPane = $('session-plugin-pane');
        if (pluginPane && !pluginPane.hidden) document.querySelector('#session-workspace-body .session-plugin-trigger')?.click();
        state.harmonySubpaneMode = 'progress';
        if (!hasDagRuns()) void refreshDagTracked();
      }
      syncSubpane({ force: true });
      return true;
    }
    if (action === 'harmony-outer-pview') {
      state.harmonyOuterPview = id === 'chat' ? 'chat' : 'plugin';
      syncSubpane();
      return true;
    }
    if (action === 'harmony-toggle-plugins') {
      closeMoreMenu();
      outerDetailTab = 'chat';
      state.artifactsPanel = null;
      document.querySelectorAll('#session-workspace-body .session-card > .artifact-panel').forEach(node => node.remove());
      state.harmonySubpaneMode = 'none';
      state.harmonyOuterPview = 'plugin';
      syncSubpane({ force: true });
      const trigger = document.querySelector('#session-workspace-body .session-plugin-trigger') || $('session-plugins-entry');
      trigger?.click();
      syncSubpane();
      return true;
    }
    if (action === 'harmony-toggle-artifacts') {
      closeMoreMenu();
      if (isOuterMode()) {
        const pluginPane = $('session-plugin-pane');
        if (pluginPane && !pluginPane.hidden) document.querySelector('#session-workspace-body .session-plugin-trigger')?.click();
        if (outerDetailTab === 'artifacts' && state.artifactsPanel?.sessionId === id) {
          outerDetailTab = 'chat';
          syncSubpane();
          return true;
        }
        outerDetailTab = 'artifacts';
        await refreshSessionArtifacts(id);
        syncSubpane();
        return true;
      }
      // 内屏：产物区在对话与输入框下方内联展开/收起，不占右侧副栏
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(id))}"]`);
      const existing = card?.querySelector(':scope > .artifact-panel');
      if (existing && state.artifactsPanel?.sessionId === id) {
        existing.remove();
        state.artifactsPanel = null;
        syncTopbarButtons();
        return true;
      }
      await refreshSessionArtifacts(id);
      if (!card) render();
      return true;
    }
    return false;
  }

  return {
    setOuterPane,
    getSessionUi,
    getInlineArtifacts,
    syncTopbarButtons,
    syncSubpane,
    syncShellState,
    handleAction,
  };
}
