// 鸿蒙壳 DAG 页舞台与多 DAG 状态（工具栏、环顶圆点滑动切换、串行链/体检/已归档迁入、运行详情与返回）
import { projectName } from './format.mjs';
import { matchesProject } from './status-sections.mjs';
import { buildDagView, renderHarmonyDagStage } from './progress-view.mjs';
import { renderProjectProgress, renderSourceAuditProgress } from './views.mjs';
import { stableReplace } from './dom-stable.mjs';
import { t } from './i18n.mjs';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

export const HARMONY_DAG_TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);

export function sourceAuditStartedToast(
  harmony = (typeof document !== 'undefined' && document.documentElement?.dataset?.shell === 'harmony'),
) {
  return harmony
    ? '已启动后台源码优化体检，进度在 DAG 页。'
    : t('已启动后台源码优化体检，进度将直接显示在「项目任务进度」。');
}

export function createHarmonyDag({ state, isHarmonyShell, onSessionSubpaneSync }) {
  const dagState = { runs: [], detailsById: new Map(), archiveSerials: [], archiveFetchedAt: 0 };
  let detailReturnRunId = '';
  let detailReturnOrigin = '';
  let listenersBound = false;
  let auditHistoryOpen = false;

  function ensureToolbarControls(harmony) {
    const viewDag = $('view-dag');
    const toolbar = viewDag?.querySelector('.dag-toolbar');
    const existingAudit = $('harmony-dag-source-audit');
    const existingBack = $('harmony-dag-detail-back');
    if (!harmony) {
      if (existingAudit) existingAudit.remove();
      if (existingBack) existingBack.remove();
      if (viewDag?.dataset.harmonyRunDetail) delete viewDag.dataset.harmonyRunDetail;
      detailReturnOrigin = '';
      return;
    }
    if (!toolbar) return;
    let backBtn = existingBack;
    if (!backBtn) {
      backBtn = el('button', 'button secondary harmony-dag-detail-back', '‹ 返回 DAG');
      backBtn.id = 'harmony-dag-detail-back';
      backBtn.type = 'button';
      backBtn.dataset.harmonyDagBack = '1';
      toolbar.prepend(backBtn);
    }
    backBtn.hidden = !(viewDag.dataset.harmonyRunDetail === '1' && detailReturnOrigin === 'dag');

    let auditBtn = existingAudit;
    if (!auditBtn) {
      auditBtn = el('button', 'button challenge-btn green harmony-dag-source-audit-btn', '🔍 源码优化体检');
      auditBtn.id = 'harmony-dag-source-audit';
      auditBtn.type = 'button';
      toolbar.append(auditBtn);
    }
    auditBtn.hidden = false;
  }

  function openRunDetail(runId) {
    const viewDag = $('view-dag');
    if (!viewDag) return;
    const isActive = (dagState.runs || []).some(r => r.runId === runId && !HARMONY_DAG_TERMINAL.has(r?.status));
    detailReturnRunId = isActive ? runId : (state.harmonySelectedDagRun || runId || '');
    detailReturnOrigin = 'dag';
    if (isActive && runId) state.harmonySelectedDagRun = runId;
    const sessionBackBar = $('harmony-run-detail-backbar');
    if (sessionBackBar) sessionBackBar.hidden = true;
    viewDag.dataset.harmonyRunDetail = '1';
    ensureToolbarControls(true);
  }

  function closeRunDetail({ restoreRun = true } = {}) {
    const viewDag = $('view-dag');
    if (viewDag) delete viewDag.dataset.harmonyRunDetail;
    const backBtn = $('harmony-dag-detail-back');
    if (backBtn) backBtn.hidden = true;
    if (restoreRun && detailReturnRunId) state.harmonySelectedDagRun = detailReturnRunId;
    detailReturnOrigin = '';
    syncSurfaces({ force: true });
  }

  function bindListeners() {
    if (listenersBound || typeof document === 'undefined') return;
    listenersBound = true;
    document.addEventListener('click', event => {
      if (!isHarmonyShell()) return;
      const target = event.target;
      if (!target?.closest) return;
      if (target.closest('#harmony-dag-source-audit')) {
        $('overview-source-audit')?.click();
        return;
      }
      if (target.closest('[data-harmony-dag-back="1"]')) {
        closeRunDetail({ restoreRun: true });
        return;
      }
      if (target.closest('[data-harmony-open-run-detail]')) {
        detailReturnOrigin = 'session';
        const backBtn = $('harmony-dag-detail-back');
        if (backBtn) backBtn.hidden = true;
        return;
      }
      if (target.closest('.navigation [data-view="dag"]')) {
        if ($('view-dag')?.dataset.harmonyRunDetail === '1') closeRunDetail({ restoreRun: false });
        return;
      }
      const serialBtn = target.closest('#harmony-dag-stage [data-serial-node]');
      if (serialBtn) {
        const serialRun = serialBtn.dataset.serialRun || '';
        const serialNode = serialBtn.dataset.serialNode || '';
        const overviewBtn = (
          document.querySelector(`#view-overview #progress-list [data-serial-run="${CSS.escape(serialRun)}"][data-serial-node="${CSS.escape(serialNode)}"]`)
          || document.querySelector(`#view-overview #progress-list [data-serial-run="${CSS.escape(serialRun)}"]`)
        );
        if (overviewBtn) {
          event.stopPropagation();
          overviewBtn.click();
          openRunDetail(state.harmonySelectedDagRun);
        }
      }
    }, true);

    document.addEventListener('toggle', event => {
      if (event.target?.matches?.('#harmony-dag-stage .source-audit-history')) {
        auditHistoryOpen = Boolean(event.target.open);
      }
    }, true);
  }

  function maybeFetchArchiveSerials() {
    if (!isHarmonyShell() || typeof fetch !== 'function') return;
    const now = Date.now();
    if (now - dagState.archiveFetchedAt < 10000) return;
    dagState.archiveFetchedAt = now;
    fetch('/api/archive')
      .then(res => (res.ok ? res.json() : null))
      .then(data => {
        if (!Array.isArray(data?.archived)) return;
        const serials = data.archived.filter(item => item?.kind === 'serial');
        const prevKey = dagState.archiveSerials.map(i => `${i.taskId}:${i.archivedAt}`).join('|');
        const nextKey = serials.map(i => `${i.taskId}:${i.archivedAt}`).join('|');
        dagState.archiveSerials = serials;
        if (prevKey !== nextKey) syncSurfaces();
      })
      .catch(() => { /* 归档接口读取失败保持静默，不阻断主舞台 */ });
  }

  function buildModel() {
    const filter = state.projectFilter;
    const runs = (dagState.runs || []).filter(run => matchesProject(run.project, filter, state.projects));
    const activeViews = [];
    const archivedItems = [];
    for (const run of runs) {
      if (!HARMONY_DAG_TERMINAL.has(run?.status)) {
        const detail = dagState.detailsById.get(run.runId) || { run };
        activeViews.push(buildDagView(detail));
      } else {
        archivedItems.push({
          runId: run.runId,
          projectTitle: projectName(run.project || ''),
          planTitle: run.planId || run.runId,
          statusLabel: run.status === 'done' ? '已完成' : '已归档',
          statusKind: run.status === 'done' ? 'good' : '',
        });
      }
    }
    for (const item of dagState.archiveSerials || []) {
      if (!matchesProject(item.project, filter, state.projects)) continue;
      archivedItems.push({
        runId: '',
        projectTitle: projectName(item.project || ''),
        planTitle: item.title || item.source || item.taskId || '串行链',
        statusLabel: item.reason === 'completed' ? '全部完成' : '已归档',
        statusKind: item.reason === 'completed' ? 'good' : '',
      });
    }
    if (!activeViews.some(v => v.id === state.harmonySelectedDagRun)) {
      state.harmonySelectedDagRun = activeViews[0]?.id || '';
    }
    return { activeViews, archivedItems };
  }

  function buildExtraSections() {
    const sections = [];
    const filter = state.projectFilter;

    const scopedChains = (state.serial?.chains || []).filter(chain => matchesProject(chain.project, filter));
    if (scopedChains.length > 0 || state.serialFailed) {
      const agentNames = Object.fromEntries((state.agents || []).map(a => [a.id, a.name]).filter(([, n]) => n));
      const agentAdapters = Object.fromEntries((state.agents || []).map(a => [a.id, a.adapter]).filter(([, a]) => a));
      const sessions = filter
        ? (state.sessions || []).filter(s => matchesProject(s.project, filter, state.projects))
        : (state.sessions || []);
      const rules = filter
        ? (state.rules || []).filter(r => matchesProject(r.cwd || r.project, filter, state.projects))
        : (state.rules || []);
      const rows = renderProjectProgress({
        chains: scopedChains,
        sessions,
        rules,
        snapshot: state.snapshot || {},
        loadError: !!state.serialFailed,
        projectUsage: state.projectUsage || [],
        usageLoadError: !!state.projectUsageFailed,
        agentNames,
        agentAdapters,
      });
      const serialPanel = el('section', 'panel harmony-dag-serial-section');
      serialPanel.dataset.harmonySerialSection = '1';
      const head = el('div', 'harmony-dag-section-head');
      head.append(el('strong', '', '串行任务链'), el('span', 'status', `${scopedChains.length} 条`));
      const list = el('div', 'list harmony-dag-serial-list');
      for (const row of rows) list.append(row);
      serialPanel.append(head, list);
      sections.push(serialPanel);
    }

    const scopedAudits = {
      active: (state.sourceAudits?.active || []).filter(item => matchesProject(item.project, filter, state.projects)),
      pendingCards: (state.sourceAudits?.pendingCards || []).filter(item => matchesProject(item.project, filter, state.projects)),
      history: (state.sourceAudits?.history || []).filter(item => matchesProject(item.project, filter, state.projects)),
    };
    const auditNodes = renderSourceAuditProgress(scopedAudits);
    if (auditNodes.length > 0) {
      const auditPanel = el('section', 'panel harmony-dag-audit-section');
      auditPanel.dataset.harmonyAuditSection = '1';
      const head = el('div', 'harmony-dag-section-head');
      head.append(el('strong', '', '源码优化体检'));
      const body = el('div', 'source-audit-section');
      for (const item of auditNodes) {
        if (item?.matches?.('.source-audit-history')) item.open = auditHistoryOpen;
        body.append(item);
      }
      auditPanel.append(head, body);
      sections.push(auditPanel);
    }

    return sections;
  }

  function syncSurfaces({ force = false } = {}) {
    bindListeners();
    const harmony = isHarmonyShell();
    ensureToolbarControls(harmony);
    const stage = $('harmony-dag-stage');
    const navCount = $('dag-nav-count');
    if (!harmony) {
      if (stage) { stage.hidden = true; stage.replaceChildren(); }
      if (navCount) navCount.hidden = true;
      return;
    }
    maybeFetchArchiveSerials();
    const existingHist = stage?.querySelector('.source-audit-history');
    if (existingHist) auditHistoryOpen = Boolean(existingHist.open);
    const { activeViews, archivedItems } = buildModel();
    if (navCount) {
      navCount.textContent = String(activeViews.length);
      navCount.hidden = !activeViews.length;
    }
    if (stage) {
      stage.hidden = false;
      const node = renderHarmonyDagStage(activeViews, archivedItems, {
        selectedRunId: state.harmonySelectedDagRun,
        archiveOpen: state.harmonyDagArchiveOpen,
        onSelectRun: runId => {
          state.harmonySelectedDagRun = runId;
          syncSurfaces({ force: true });
          if (state.harmonySubpaneMode === 'progress') onSessionSubpaneSync?.({ force: true });
        },
        onToggleArchive: () => {
          state.harmonyDagArchiveOpen = !state.harmonyDagArchiveOpen;
          syncSurfaces({ force: true });
        },
        onOpenDetail: runId => openRunDetail(runId),
        extraSections: buildExtraSections(),
      });
      stableReplace(stage, [node], { force });
    }
  }

  function observeApiResponse(path, isGet, res) {
    if (path === '/api/dag-runs') {
      if (isGet && Array.isArray(res?.runs)) {
        dagState.runs = res.runs;
        const live = new Set(res.runs.map(r => r.runId));
        for (const k of [...dagState.detailsById.keys()]) if (!live.has(k)) dagState.detailsById.delete(k);
        queueMicrotask(() => syncSurfaces());
      }
    } else if (isGet && /^\/api\/dag-runs\/[^/]+$/.test(path) && res?.run?.runId) {
      dagState.detailsById.set(res.run.runId, res);
      queueMicrotask(() => syncSurfaces());
    }
  }

  return {
    hasRuns: () => dagState.runs.length > 0,
    buildModel,
    syncSurfaces,
    observeApiResponse,
  };
}
