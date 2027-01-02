import { t, onLangChange } from './i18n.mjs';
// DAG 页面控制器：拉取 /api/dag-runs、渲染总览分组/详情/历史，授权确认与取消/释放槽位。
import { renderDagOverview, renderDagDetail, renderDagHistory, isDagActive, renderOptionalGrants, renderDagCapacityStatus } from './dag-views.mjs';
import { renderSerialDetail } from './progress-view.mjs';
import { renderAuthorize, renderPreflight } from './dag-authorize.mjs';
import { stableReplace } from './dom-stable.mjs';

const elapsedSince = iso => {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return '';
  const minutes = Math.floor(seconds / 60);
  return minutes ? t('{0} 分 {1} 秒', minutes, seconds % 60) : t('{0} 秒', seconds);
};

export function initDag({ api, notify, showView, getProjects, getOverviewContext = () => null, getDagProgress = () => [] }) {
  const $ = id => document.getElementById(id);
  const s = { details: [], loaded: false, failed: '', loading: false, selectedRun: '', selectedNode: '', slotNote: {}, historyOpen: false, plan: null, planError: '', preflight: null, preflightError: '', checked: false, submitting: false, created: null, authProject: '', optionalGrants: [], serialDetail: null, detailCache: new Map(), detailInflight: new Map(), detailLoading: new Set(), detailErrors: new Map() };
  const post = (path, body = {}) => api(path, { method: 'POST', body: JSON.stringify(body) });
  const cacheKeyMatches = (cached, run) => Boolean(cached && cached.updatedAt === String(run?.updatedAt || '') && cached.status === String(run?.status || ''));

  function banner() {
    const box = $('dag-state');
    // 创建中/刚失败的 DAG 优先展示：创建可能跑几十分钟，用户必须看得到「在跑、跑到哪、失败原因」。
    const creating = (s.creations || []).filter(item => !item.finishedAt || item.stage === 'failed');
    const creatingText = creating.map(item => t('{0}（{1}）：{2}{3}', item.stage === 'failed' ? t('创建失败') : t('正在创建 DAG'), item.planId, item.text, item.finishedAt ? '' : t('，已用 {0}', elapsedSince(item.startedAt)))).join('\n');
    const text = creatingText || (s.failed ? t('加载失败：{0}。保留最后成功数据，可点击顶部“刷新”重试；不会把未知当成完成。', s.failed)
      : !s.loaded ? t('加载中：正在读取 DAG 运行…')
      : !s.details.length ? t('空状态：当前没有 DAG 运行。从“新建 DAG（执行授权）”开始。') : '');
    const tone = creating.some(item => item.stage === 'failed') || (!creatingText && s.failed) ? 'error' : creatingText ? 'loading' : s.loaded ? 'empty' : 'loading';
    box.textContent = text; box.hidden = !text; box.className = `state-banner ${tone}`;
  }
  // capacity-ui（DAG 页）：index.html 不预置容器，这里按需插入一次；后续每轮只走 stableReplace。
  function capacitySlot() {
    let slot = $('dag-capacity-status');
    if (!slot) {
      slot = document.createElement('div');
      slot.id = 'dag-capacity-status';
      slot.className = 'dag-capacity-status';
      slot.setAttribute('aria-live', 'polite');
      const anchor = $('dag-state') || $('view-dag');
      if (anchor?.parentNode) anchor.parentNode.insertBefore(slot, anchor); else anchor?.append(slot);
    }
    return slot;
  }
  function renderAll() {
    const active = s.details.filter(d => isDagActive(d.run));
    // 调度事实与总览同源：快照缺失时按「待核验」呈现，不臆造容量。
    stableReplace(capacitySlot().id, renderDagCapacityStatus(getOverviewContext()?.snapshot?.capacityStatus || null));
    // 全部走稳定替换：详情里有大量可复制的契约/摘要文本，轮询重建同样会打散选区
    stableReplace('dag-overview-list', [...renderDagOverview(s.details, getOverviewContext())]);
    if (s.serialDetail) {
      // 串行链节点点击 → 与 DAG 同构的运行详情视图（不再是只有浮层）
      stableReplace('dag-detail', [renderSerialDetail(s.serialDetail.chain, { selectedNode: s.selectedNode, usageText: s.serialDetail.usageText || '', executors: s.serialDetail.executors || {} })]);
    } else {
      const current = s.details.find(d => d.run.runId === s.selectedRun) || active[0] || s.details[0];
      if (current) s.selectedRun = current.run.runId;
      stableReplace('dag-detail', current ? [renderDagDetail(current, {
        selectedNode: s.selectedNode,
        slotNote: s.slotNote,
        detailLoading: s.detailLoading.has(current.run.runId),
        detailError: s.detailErrors.get(current.run.runId) || '',
      })] : []);
    }
    const history = renderDagHistory(s.details, { open: s.historyOpen });
    stableReplace('dag-history', [history]);
    banner();
  }
  // 总览的串行节点点击目标：由控制台传入已按真实 Hub 计费口径算好的 usageText。
  function openSerialDetail(chain, nodeId = '', usageText = '', executors = {}) {
    s.serialDetail = { chain, usageText, executors };
    s.selectedNode = nodeId;
    renderAll();
    showView('dag');
  }
  function renderAuth() {
    // 提交中/新错误是授权路径的关键反馈：即使正在拖选契约文本也要强制落盘，不能冻住；
    // 反馈键变化时 force 一次，之后恢复普通冻结语义（错误常驻期间不再每轮强拆选区）
    const feedbackKey = s.submitting ? 'submitting' : s.planError ? `plan:${s.planError}` : s.preflightError ? `pre:${s.preflightError}` : '';
    const force = s.submitting === true || (feedbackKey !== '' && feedbackKey !== s.lastAuthFeedback);
    s.lastAuthFeedback = feedbackKey;
    const bodyNodes = [renderAuthorize(s.plan, { checked: s.checked, submitting: s.submitting, error: s.planError, created: s.created })];
    if (s.plan) bodyNodes.push(renderOptionalGrants(s.plan, { selected: s.optionalGrants }));
    stableReplace('authorize-preflight', [renderPreflight(s.preflight, { error: s.preflightError })], { force });
    stableReplace('authorize-body', bodyNodes, { force });
  }
  function syncProjects() {
    const select = $('authorize-project'); const projects = getProjects();
    const key = projects.map(p => p.path).join('|'); if (select.dataset.key === key) return;
    select.dataset.key = key; const prev = select.value;
    select.replaceChildren(...[['', projects.length ? t('选择目标仓库') : t('未发现 Git 项目')], ...projects.map(p => [p.path, p.label || p.name])].map(([value, label]) => { const o = document.createElement('option'); o.value = value; o.textContent = label; return o; }));
    if (projects.some(p => p.path === prev)) select.value = prev;
  }
  async function fetchDetailFor(run, progressById, prevDetail = null) {
    try {
      const detail = await api(`/api/dag-runs/${encodeURIComponent(run.runId)}`);
      if (!isDagActive(detail?.run || run)) {
        s.detailCache.set(run.runId, {
          updatedAt: String((detail?.run || run).updatedAt || run.updatedAt || ''),
          status: String((detail?.run || run).status || run.status || ''),
          detail,
        });
      }
      s.detailErrors.delete(run.runId);
      return detail;
    } catch (error) {
      const progress = progressById.get(run.runId);
      if (error.status === 404 && isDagActive(run) && progress?.nodes?.length) return { run, progress };
      if (isDagActive(run)) {
        if (prevDetail && !prevDetail.summaryOnly) return prevDetail;
        if (progress?.nodes?.length) return { run, progress };
        return null;
      }
      s.detailErrors.set(run.runId, error?.message || { fallback: true });
      return prevDetail && !prevDetail.summaryOnly ? prevDetail : { run, summaryOnly: true };
    }
  }
  async function loadRunDetail(runId, { force = false } = {}) {
    const id = String(runId || '');
    if (!id) return null;
    const entry = s.details.find(d => d.run.runId === id);
    if (!entry) return null;
    if (!force && !entry.summaryOnly && !entry.progress) return entry;
    const cached = s.detailCache.get(id);
    if (!force && cacheKeyMatches(cached, entry.run)) {
      s.details = s.details.map(item => (item.run.runId === id ? cached.detail : item));
      s.detailErrors.delete(id);
      renderAll();
      return cached.detail;
    }
    if (s.detailInflight.has(id)) return s.detailInflight.get(id);
    s.detailLoading.add(id);
    s.detailErrors.delete(id);
    renderAll();
    const promise = (async () => {
      try {
        const detail = await api(`/api/dag-runs/${encodeURIComponent(id)}`);
        if (!isDagActive(detail?.run || entry.run)) {
          s.detailCache.set(id, {
            updatedAt: String((detail?.run || entry.run).updatedAt || entry.run.updatedAt || ''),
            status: String((detail?.run || entry.run).status || entry.run.status || ''),
            detail,
          });
        }
        s.details = s.details.map(item => (item.run.runId === id ? detail : item));
        s.detailErrors.delete(id);
        return detail;
      } catch (error) {
        s.detailErrors.set(id, error?.message || { fallback: true });
        return null;
      } finally {
        s.detailLoading.delete(id);
        s.detailInflight.delete(id);
        renderAll();
      }
    })();
    s.detailInflight.set(id, promise);
    return promise;
  }
  function ensureSelectedDetail() {
    if (s.serialDetail) return;
    const active = s.details.filter(d => isDagActive(d.run));
    const current = s.details.find(d => d.run.runId === s.selectedRun) || active[0] || s.details[0];
    if (current?.summaryOnly && !s.detailLoading.has(current.run.runId) && !s.detailErrors.has(current.run.runId)) {
      void loadRunDetail(current.run.runId);
    }
  }
  function openRun(runId, nodeId = '') {
    const id = String(runId || '');
    const found = s.details.find(d => d.run.runId === id);
    if (!found) return false;
    s.serialDetail = null;
    s.selectedRun = id;
    s.selectedNode = nodeId ? String(nodeId) : '';
    renderAll();
    showView('dag');
    if (found.summaryOnly) void loadRunDetail(id);
    return true;
  }
  // #1003：单次刷新只对在途 run 拉详情，终态 run 用列表字段渲染已归档，点开才经 loadRunDetail 按需拉取。
  async function fetchActiveDetails(runs, { progressById, prevById, dagVisible, forceDetail }) {
    const activeRunIds = new Set(runs.filter(run => isDagActive(run)).map(run => run.runId));
    return Promise.all(runs.map(async run => {
      const prev = prevById.get(run.runId) || null;
      if (activeRunIds.has(run.runId)) return await fetchDetailFor(run, progressById, prev);
      const cached = s.detailCache.get(run.runId);
      const isSelectedVisible = dagVisible && !s.serialDetail && run.runId === s.selectedRun;
      if ((!forceDetail || !isSelectedVisible) && cacheKeyMatches(cached, run)) return cached.detail;
      if (isSelectedVisible && (forceDetail || !s.detailErrors.has(run.runId))) {
        return await fetchDetailFor(run, progressById, prev);
      }
      return { run, summaryOnly: true };
    }));
  }
  async function refreshDag({ forceDetail = false } = {}) {
    syncProjects();
    if (s.loading) return; s.loading = true;
    try {
      const list = await api('/api/dag-runs');
      const runs = Array.isArray(list.runs) ? list.runs : [];
      const progressById = new Map(getDagProgress().map(progress => [progress.runId, progress]));
      const prevById = new Map(s.details.map(item => [item.run.runId, item]));
      const liveIds = new Set(runs.map(run => run.runId));
      for (const id of [...s.detailCache.keys()]) if (!liveIds.has(id)) s.detailCache.delete(id);
      for (const id of [...s.detailErrors.keys()]) if (!liveIds.has(id)) s.detailErrors.delete(id);
      const dagVisible = $('view-dag')?.hidden === false;
      const details = await fetchActiveDetails(runs, { progressById, prevById, dagVisible, forceDetail });
      s.details = details.filter(Boolean).sort((a, b) => String(b.run.createdAt).localeCompare(String(a.run.createdAt))); s.failed = ''; s.loaded = true;
      s.creations = Array.isArray(list.creations) ? list.creations : [];
    } catch (error) { s.failed = error.message; }
    finally { s.loading = false; }
    renderAll();
  }
  async function loadPlan() {
    const project = $('authorize-project').value; const planId = $('authorize-plan').value.trim();
    s.checked = false; s.created = null; s.planError = ''; s.preflightError = ''; s.optionalGrants = [];
    if (!project || !planId) { s.plan = null; s.planError = t('请选择项目并填写计划编号'); renderAuth(); return; }
    s.authProject = project;
    const [plan, pre] = await Promise.allSettled([api(`/api/dag-plan?project=${encodeURIComponent(project)}&planId=${encodeURIComponent(planId)}`), api(`/api/dag-preflight?project=${encodeURIComponent(project)}&planId=${encodeURIComponent(planId)}`)]);
    if (plan.status === 'fulfilled') s.plan = plan.value; else { s.plan = null; s.planError = plan.reason.message; }
    if (pre.status === 'fulfilled') s.preflight = pre.value; else { s.preflight = null; s.preflightError = pre.reason.message; }
    renderAuth();
  }
  async function authorize() {
    if (!s.plan || !s.checked || s.submitting) return;
    s.submitting = true; s.planError = ''; renderAuth();
    try {
      const result = await post('/api/dag-runs', { project: s.plan.project, planId: s.plan.planId, planDigest: s.plan.planDigest, remoteUrl: s.plan.remoteUrl, confirm: true, confirmedActionIds: s.plan.allowedActions, selectedOptionalActions: s.optionalGrants });
      // 202：后台创建中（设计预检可能几十分钟）。告诉用户在跑什么，回 DAG 页看进度横幅，不要重复提交。
      if (result?.creating) { notify(result.message || t('DAG 正在后台创建，刷新可看进度。')); await refreshDag(); showView('dag'); return; }
      s.created = result;
      notify(t('已创建 DAG，授权快照由服务端生成。')); s.selectedRun = s.created.runId; await refreshDag(); showView('dag');
    } catch (error) { s.planError = error.message; }
    finally { s.submitting = false; renderAuth(); }
  }
  document.addEventListener('click', async event => {
    const target = event.target; const find = sel => target.closest?.(sel);
    try {
      let hit;
      if ((hit = find('[data-serial-node]'))) {
        if (!hit.closest('#view-dag')) return; // 总览里的串行节点由控制台打开详情，这里只处理详情内的选中切换
        s.selectedNode = hit.dataset.serialNode; renderAll(); return;
      }
      if ((hit = find('[data-dag-node]'))) { s.serialDetail = null; s.selectedRun = hit.dataset.dagRun || s.selectedRun; s.selectedNode = hit.dataset.dagNode; renderAll(); if (hit.closest('#view-overview')) showView('dag'); return; }
      if ((hit = find('[data-dag-open]'))) {
        const id = hit.dataset.dagOpen;
        if (!openRun(id)) { s.serialDetail = null; s.selectedRun = id; s.selectedNode = ''; renderAll(); showView('dag'); }
        return;
      }
      if ((hit = find('[data-dag-detail-retry]'))) { await loadRunDetail(hit.dataset.dagDetailRetry, { force: true }); return; }
      if (find('[data-dag-history-toggle]')) { s.historyOpen = !s.historyOpen; renderAll(); return; }
      if ((hit = find('[data-dag-cancel]'))) {
        if (!confirm(t('取消 DAG 运行？将先等待节点 run 终态，再由控制器按证据释放槽位。'))) return;
        hit.disabled = true; await post(`/api/dag-runs/${encodeURIComponent(hit.dataset.dagCancel)}/cancel`); notify(t('已请求取消，等待节点 run 终态。')); await refreshDag(); return;
      }
      if ((hit = find('[data-slot-release]'))) {
        const slot = hit.dataset.slotRelease; const verified = document.querySelector(`[data-slot-verify="${CSS.escape(slot)}"]`)?.checked === true;
        try { await post(`/api/dag-runs/${encodeURIComponent(hit.dataset.dagRun)}/slots/${encodeURIComponent(slot)}/slot-release`, { processGroupVerified: verified }); s.slotNote[slot] = t('槽位已释放。'); }
        catch (error) { s.slotNote[slot] = t('释放被拒绝：{0}', error.message); }
        await refreshDag(); return;
      }
      if (find('#dag-new')) { showView('authorize'); return; }
      if (find('#authorize-load')) { await loadPlan(); return; }
      if (find('[data-dag-authorize]')) { await authorize(); }
    } catch (error) { notify(error.message); }
  });
  document.addEventListener('change', event => {
    if (event.target.id === 'authorize-check') { s.checked = event.target.checked; renderAuth(); return; }
    const grant = event.target.dataset?.optionalGrant;
    if (grant) {
      s.optionalGrants = event.target.checked ? [...new Set([...s.optionalGrants, grant])] : s.optionalGrants.filter(id => id !== grant);
      renderAuth();
    }
  });
  onLangChange(() => {
    const select = $('authorize-project');
    if (select) delete select.dataset.key;
    syncProjects();
    renderAuth();
    renderAll();
  });
  renderAuth(); renderAll();
  return { refreshDag, openSerialDetail, openRun, ensureSelectedDetail };
}
