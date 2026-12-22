// 鸿蒙壳 DAG 页舞台与多 DAG 状态（体检启动提示文字由此模块提供）
import { projectName } from './format.mjs';
import { matchesProject } from './status-sections.mjs';
import { buildDagView, renderHarmonyDagStage } from './progress-view.mjs';
import { stableReplace } from './dom-stable.mjs';

const $ = id => document.getElementById(id);

export const HARMONY_DAG_TERMINAL = new Set(['done', 'cancelled', 'abandoned', 'blocked_unknown']);

export function sourceAuditStartedToast() {
  return '已启动后台源码优化体检，进度将直接显示在「项目任务进度」。';
}

export function createHarmonyDag({ state, isHarmonyShell, onSessionSubpaneSync }) {
  const dagState = { runs: [], detailsById: new Map() };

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
    if (!activeViews.some(v => v.id === state.harmonySelectedDagRun)) {
      state.harmonySelectedDagRun = activeViews[0]?.id || '';
    }
    return { activeViews, archivedItems };
  }

  function syncSurfaces({ force = false } = {}) {
    const stage = $('harmony-dag-stage');
    const navCount = $('dag-nav-count');
    if (!isHarmonyShell()) {
      if (stage) { stage.hidden = true; stage.replaceChildren(); }
      if (navCount) navCount.hidden = true;
      return;
    }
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