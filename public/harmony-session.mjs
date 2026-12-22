// 鸿蒙壳会话层级：外屏列表↔详情切换、插件分段条、内屏右侧副栏与顶栏按钮同步
import { el, renderArtifactPanel } from './views.mjs';
import { renderHarmonyDagStage } from './progress-view.mjs';
import { stableReplace } from './dom-stable.mjs';

const $ = id => document.getElementById(id);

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
  function setOuterPane(pane) {
    state.harmonyOuterPane = pane === 'detail' ? 'detail' : 'list';
    const viewEl = $('view-sessions');
    if (viewEl) viewEl.dataset.outerSessionPane = state.harmonyOuterPane;
  }

  function getSessionUi(sessionId) {
    if (!isHarmonyShell()) return null;
    const pluginPaneEl = $('session-plugin-pane');
    return {
      subpaneMode: state.harmonySubpaneMode,
      metaOpen: Boolean(state.harmonySessionMetaOpen[sessionId]),
      pluginOpen: Boolean(pluginPaneEl && !pluginPaneEl.hidden),
      artifactsCount: state.artifactsPanel?.sessionId === sessionId ? state.artifactsPanel.files.length : null,
    };
  }

  function getInlineArtifacts() {
    return isHarmonyShell() && document.documentElement.dataset.foldMode === 'inner' ? null : state.artifactsPanel;
  }

  function ensureSubpaneHost() {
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

  function syncTopbarButtons() {
    const selected = activeWorkspaceSession();
    const card = selected ? document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(selected.id)}"]`) : null;
    if (!card) return;
    const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
    const subMode = pluginOpen ? 'none' : state.harmonySubpaneMode;
    const metaOpen = Boolean(state.harmonySessionMetaOpen[selected.id]);
    const infoBtn = card.querySelector('[data-action="harmony-session-info"]');
    if (infoBtn) { infoBtn.classList.toggle('active', metaOpen); infoBtn.setAttribute('aria-expanded', metaOpen ? 'true' : 'false'); }
    const artOpen = (document.documentElement.dataset.foldMode === 'inner' ? subMode === 'artifacts' : state.artifactsPanel?.sessionId === selected.id);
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
  }

  function syncSubpane({ force = false } = {}) {
    const workspace = $('session-workspace');
    const sub = ensureSubpaneHost();
    if (!workspace || !sub) return;
    const pluginOpen = Boolean($('session-plugin-pane') && !$('session-plugin-pane').hidden);
    if (pluginOpen && state.harmonySubpaneMode !== 'none') state.harmonySubpaneMode = 'none';
    const isOuter = isHarmonyShell() && document.documentElement.dataset.foldMode === 'outer';
    const seg = $('harmony-outer-segbar');
    if (seg) {
      seg.hidden = !(isOuter && pluginOpen);
      workspace.dataset.outerPview = pluginOpen ? (state.harmonyOuterPview || 'plugin') : 'chat';
      seg.querySelectorAll('[data-action="harmony-outer-pview"]').forEach(btn => {
        const active = btn.dataset.id === workspace.dataset.outerPview;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    } else {
      delete workspace.dataset.outerPview;
    }
    const showInnerSub = isHarmonyShell()
      && document.documentElement.dataset.foldMode === 'inner'
      && !pluginOpen
      && (state.harmonySubpaneMode === 'progress' || state.harmonySubpaneMode === 'artifacts');
    workspace.classList.toggle('has-harmony-subpane', showInnerSub);
    sub.hidden = !showInnerSub;
    syncTopbarButtons();
    if (!showInnerSub) { sub.replaceChildren(); return; }
    const head = el('div', 'harmony-subpane-head');
    const titleText = state.harmonySubpaneMode === 'progress' ? '项目任务进度' : '产物';
    const closeBtn = el('button', 'harmony-ws-btn', '×');
    closeBtn.type = 'button';
    closeBtn.dataset.action = 'harmony-close-subpane';
    closeBtn.setAttribute('aria-label', '收起');
    head.append(el('strong', 'harmony-subpane-title', titleText), closeBtn);
    const body = el('div', 'harmony-subpane-body');
    if (state.harmonySubpaneMode === 'progress') {
      const { activeViews } = buildHarmonyDagModel();
      body.append(renderHarmonyDagStage(activeViews, [], {
        selectedRunId: state.harmonySelectedDagRun,
        compact: true,
        onSelectRun: runId => {
          state.harmonySelectedDagRun = runId;
          syncSubpane({ force: true });
          syncHarmonyDagSurfaces({ force: true });
        },
      }));
      const grid = el('div', 'harmony-work-mini-grid');
      const totals = state.snapshot?.totals || {};
      const spend = state.snapshot?.spending?.today;
      const spendText = typeof spend?.cost === 'number' && spend.cost > 0 ? `今日费用 $${spend.cost.toFixed(2)}` : `共 ${totals.doneToday || 0} 轮`;
      const groups = [
        ['正在运行', totals.running || 0, (state.snapshot?.runs || []).find(r => r.state === 'claimed')?.rule || '暂无进行中项'],
        ['等待重试', totals.retrying || 0, (state.snapshot?.runs || []).find(r => r.state === 'queued' && r.attempts > 0)?.summary || '暂无'],
        ['今日完成', totals.doneToday || 0, spendText],
        ['待调度处理', totals.unknown || 0, (state.detours || []).length ? `绕行 ${state.detours.length} 条` : '暂无'],
      ];
      for (const [label, cnt, note] of groups) {
        const box = el('div', 'harmony-work-mini-card');
        box.append(el('strong', '', `${label} (${cnt})`), el('span', '', note));
        grid.append(box);
      }
      body.append(grid);
    } else if (state.harmonySubpaneMode === 'artifacts') {
      const selected = activeWorkspaceSession();
      if (selected && state.artifactsPanel?.sessionId === selected.id) {
        body.append(renderArtifactPanel(selected.id, state.artifactsPanel));
      } else {
        body.append(el('p', 'row-meta', '正在读取会话产物…'));
      }
    }
    stableReplace(sub, [head, body], { force });
  }

  function syncShellState({ harmony, fold }) {
    if (harmony) {
      const sessionsView = $('view-sessions');
      if (sessionsView && !sessionsView.dataset.outerSessionPane) {
        sessionsView.dataset.outerSessionPane = state.harmonyOuterPane;
      }
      if (fold === 'inner' && document.querySelector('#session-workspace-body .session-card')) {
        setOuterPane('detail');
      }
    }
    syncSubpane();
  }

  async function handleAction(action, id) {
    if (action === 'harmony-back-sessions') { setOuterPane('list'); return true; }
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
      state.harmonySubpaneMode = 'none';
      state.harmonyOuterPview = 'plugin';
      syncSubpane({ force: true });
      const trigger = document.querySelector('#session-workspace-body .session-plugin-trigger') || $('session-plugins-entry');
      trigger?.click();
      syncSubpane();
      return true;
    }
    if (action === 'harmony-toggle-artifacts') {
      const innerMode = isHarmonyShell() && document.documentElement.dataset.foldMode === 'inner';
      if (innerMode) {
        if (state.harmonySubpaneMode === 'artifacts') {
          state.harmonySubpaneMode = 'none';
          syncSubpane({ force: true });
          return true;
        }
        const pluginPane = $('session-plugin-pane');
        if (pluginPane && !pluginPane.hidden) document.querySelector('#session-workspace-body .session-plugin-trigger')?.click();
        const data = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/artifacts`);
        state.artifactsPanel = { sessionId: id, files: data.files || [] };
        state.harmonySubpaneMode = 'artifacts';
        syncSubpane({ force: true });
        return true;
      }
      const card = document.querySelector(`#session-workspace-body .session-card[data-session="${CSS.escape(String(id))}"]`);
      const existing = card?.querySelector('.artifact-panel');
      if (existing) {
        existing.remove();
        if (state.artifactsPanel?.sessionId === id) state.artifactsPanel = null;
        syncTopbarButtons();
        return true;
      }
      const data = await api(`/api/scheduling-sessions/${encodeURIComponent(id)}/artifacts`);
      state.artifactsPanel = { sessionId: id, files: data.files || [] };
      if (card) {
        const panel = renderArtifactPanel(id, state.artifactsPanel);
        const anchor = card.querySelector('.actions');
        if (anchor) anchor.before(panel); else card.append(panel);
      } else {
        render();
      }
      syncTopbarButtons();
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
