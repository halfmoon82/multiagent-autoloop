// 项目 DAG 页面：把 mobile/src/features/dag-ring 的只读视图模型渲染到 App 壳的 #page-dag。
// 环形分段表示节点、中心显示总进度、下方列出波次与节点；点环切换选中、点节点看契约与证据。
// 视图模型经相对路径 ../src/... 动态加载（受限静态服务）；Node 边界测试不装配 DOM。
// 所有上游文本用 textContent 等安全方式渲染，不拼接 HTML；项目筛选通过全局广播同步重渲染。
import { t, onLangChange } from '../i18n.mjs';
const { formatDagUsage } = await import(typeof window === 'undefined' ? '../../../src/core/billing.mjs' : '../src/core/billing.mjs');

const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/dag-ring/index.mjs');
const loadFilterModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/project-filter/index.mjs');

export { loadViewModel };

export const DAG_FIXED_STATUS_LABELS = Object.freeze(['运行中', '排队中', '失联待核实', '已完成', '无需处理', '已停止', '待处理', '已回答', '已结案', '已取消', '已放弃', '等待人工决策', '调度处理中', '开发中', '进行中', '审阅中', '独立审阅', '已合并', '阻塞', '等待到期', '返工中', '外部验证中', '卡住', '未开始', '状态未知', '未知状态', '未知']);
const STATUS_LABELS = new Set(DAG_FIXED_STATUS_LABELS);
const statusText = value => STATUS_LABELS.has(value) ? t(value) : value;
const usageText = (value, usage) => usage && typeof usage === 'object' ? formatDagUsage(usage, t) : (!value || value === '费用未上报' ? t('费用未上报') : value);
const reportedText = value => value === '未上报' ? t('未上报') : value;
const EVIDENCE_LABELS = Object.freeze({ merge: '合并提交', branch: '分支', slot: '槽位' });

const node = (tag, { className, text, attrs = {} } = {}, children = []) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  for (const child of children) if (child) element.appendChild(child);
  return element;
};

/** 页面挂载点。ctx 含 client / state / hooks；跨页互调一律走 ctx.hooks。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const modelPromise = loadViewModel();
  const filterPromise = loadFilterModel();
  if (!modelPromise || !filterPromise) return;
  const page = document.getElementById('page-dag');
  if (!page) return;

  const banner = node('div', { className: 'dag-banner', attrs: { hidden: '' } });
  const bannerText = node('span', { className: 'dag-banner-text' });
  const retry = node('button', { className: 'dag-retry', type: 'button', text: t('重试') });
  banner.append(bannerText, retry);
  const ringsEl = node('div', { className: 'dag-rings' });
  const detailEl = node('div', { className: 'dag-detail' });
  page.replaceChildren(banner, ringsEl, detailEl);

  let reload = () => {};
  let renderLanguage = () => {};
  let bannerMessage = null;
  onLangChange(() => {
    retry.textContent = t('重试');
    if (bannerMessage) bannerText.textContent = bannerMessage();
    renderLanguage();
  });
  retry.addEventListener('click', () => { void reload(); });

  // 总览活跃环「查看详情」跨页跳入：按 taskId 选中环与节点（2026-11-25）。
  // 模型未加载时先记账，加载后由 applyPick 真正应用。
  let pendingPick = null;
  let applyPick = () => {};
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('autoloop:dag-pick', event => {
      const detail = event?.detail || {};
      if (!detail.taskId) return;
      pendingPick = { taskId: String(detail.taskId), nodeId: String(detail.nodeId || '') };
      applyPick();
    });
    window.addEventListener('autoloop:push-open', event => {
      if (event?.detail?.page !== 'node-delivery') return;
      window.AutoloopPendingNode = null;
      ctx.hooks?.projectFilter?.selectAll?.();
      pendingPick = { runId: String(event.detail.runId || ''), nodeId: String(event.detail.nodeId || '') };
      void reload();
    });
    if (window.AutoloopPendingNode) { pendingPick = { ...window.AutoloopPendingNode }; window.AutoloopPendingNode = null; }
  }

  Promise.all([modelPromise, filterPromise]).then(([model, filterModel]) => {
    let fullView = model.buildDagRingView({ available: {}, errors: {}, dagRuns: [] });
    applyPick = () => {
      if (!pendingPick) return;
      const items = [...(activeView?.rings?.items || []), ...(activeView?.rings?.archived || [])];
      const target = items.find(item => pendingPick.runId ? item.runId === pendingPick.runId : item.taskId === pendingPick.taskId);
      if (!target) return;
      selectedId = target.taskId;
      selectedNodeId = pendingPick.nodeId || null;
      if ((activeView?.rings?.archived || []).includes(target)) archivedOpen = true;
      pendingPick = null;
      render();
    };
    let activeView = fullView;
    let activeFilter = null;
    let selectedId = null;
    let selectedNodeId = null;

    // 用当前全局项目筛选同一选中值过滤环；筛选只影响列表范围，不改 run 自身上下文。
    const applyFilter = () => {
      const items = activeFilter && !activeFilter.isAll
        ? filterModel.filterByProject(fullView.rings.items, activeFilter, ring => ring.project)
        : fullView.rings.items;
      const archived = activeFilter && !activeFilter.isAll
        ? filterModel.filterByProject(fullView.rings.archived || [], activeFilter, ring => ring.project)
        : (fullView.rings.archived || []);
      const emptyReason = items.length
        ? null
        : (activeFilter && !activeFilter.isAll
          ? t('项目「{0}」下暂无 DAG 任务环', activeFilter.selectedLabel)
          : fullView.rings.reason);
      activeView = {
        ...fullView,
        rings: { ...fullView.rings, items, archived, empty: items.length === 0, reason: emptyReason },
      };
      if (selectedId && !items.some(item => item.taskId === selectedId)) {
        selectedId = null;
        selectedNodeId = null;
      }
    };

    let archivedOpen = false;
    const renderRings = () => {
      ringsEl.replaceChildren();
      if (activeView.rings.empty) {
        const reason = activeView.rings.reason || '暂无可显示的项目 DAG 任务环';
        ringsEl.appendChild(node('p', { className: 'hint', text: reason === '暂无可显示的项目 DAG 任务环' || reason === 'DAG 数据缺失，未读取到项目 DAG 进度（不用串行链条替代）' ? t(reason) : reason }));
      }
      for (const ring of activeView.rings.items) {
        const center = node('span', { className: 'dag-ring-center' }, [
          node('strong', { text: `${ring.ring.percent ?? 0}%` }),
          node('small', { text: t('{0}/{1} 节点', ring.summary.doneCount ?? 0, ring.summary.nodeCount ?? 0) }),
        ]);
        const grad = node('span', { className: 'dag-ring-grad', attrs: { 'aria-hidden': 'true' } });
        if (ring.ring.gradient) grad.style.backgroundImage = String(ring.ring.gradient);
        const waves = node('div', { className: 'dag-ring-waves' }, ring.waves.map(wave => node('div', {
          className: 'dag-wave',
          text: t('波次 {0} · {1}', wave.wave, wave.nodes.map(n => n.title || n.id).join(t('、'))),
        })));
        const card = node('button', {
          className: 'dag-ring-card',
          attrs: {
            type: 'button',
            'data-ring-task-id': ring.taskId,
            'data-project': ring.project,
            'aria-pressed': String(ring.taskId === selectedId),
          },
        }, [
          node('span', { className: 'dag-ring-visual' }, [grad, center]),
          node('span', { className: 'dag-ring-info' }, [
            node('strong', { className: 'dag-ring-title', text: `${ring.projectLabel} · ${ring.planId}` }),
            node('span', { className: 'dag-ring-status', text: statusText(ring.statusLabel || '状态未知') }),
            node('span', { className: 'dag-ring-meta', text: t('{0} 槽位 · {1}', ring.summary.slotsUsed ?? 0, usageText(ring.summary.usageText, ring.summary.usage)) }),
            waves,
          ]),
        ]);
        card.addEventListener('click', () => {
          selectedId = selectedId === ring.taskId ? null : ring.taskId;
          selectedNodeId = null;
          render();
        });
        ringsEl.appendChild(card);
      }
      // 已完结 run 收进「已归档」折叠（2026-11-30 主人定，与网页端同口径）：默认收起，
      // 展开后点归档环可在下方看只读详情，不回活跃列表。
      const archivedItems = activeView.rings.archived || [];
      if (archivedItems.length) {
        const body = node('div', { className: 'dag-archived-body', attrs: archivedOpen ? {} : { hidden: '' } });
        for (const ring of archivedItems) {
          const row = node('button', {
            className: 'dag-archived-row',
            attrs: { type: 'button', 'data-dag-archived-ring': ring.taskId, 'aria-pressed': String(ring.taskId === selectedId) },
          }, [
            node('strong', { text: `${ring.projectLabel} · ${ring.planId}` }),
            node('span', { className: 'dag-archived-meta', text: `${statusText(ring.statusLabel || '状态未知')} · ${ring.ring.percent ?? 0}%` }),
          ]);
          row.addEventListener('click', () => {
            selectedId = selectedId === ring.taskId ? null : ring.taskId;
            selectedNodeId = null;
            render();
          });
          body.appendChild(row);
        }
        const toggle = node('button', {
          className: 'dag-archived-toggle',
          attrs: { type: 'button', 'aria-expanded': String(archivedOpen), 'data-dag-archived-toggle': '' },
        }, [
          node('span', { text: t('已归档的任务环 {0}', archivedItems.length) }),
          node('span', { text: archivedOpen ? '▾' : '▸' }),
        ]);
        toggle.addEventListener('click', () => { archivedOpen = !archivedOpen; render(); });
        ringsEl.appendChild(node('section', { className: 'dag-archived', attrs: { 'data-dag-archived': '' } }, [toggle, body]));
      }
    };

    const renderDetail = () => {
      detailEl.replaceChildren();
      if (!selectedId) return;
      const active = model.selectRing(activeView, selectedId);
      const chosen = active.selected;
      if (!chosen) return;
      const nodeList = node('div', { className: 'dag-node-list' }, chosen.nodes.map(item => {
        const button = node('button', {
          className: 'dag-node',
          attrs: { type: 'button', 'data-node-id': item.id, 'aria-pressed': String(item.id === selectedNodeId) },
        }, [node('strong', { text: item.title || item.id }), node('span', { text: ` · ${statusText(item.statusLabel || '状态未知')}` })]);
        button.addEventListener('click', () => { selectedNodeId = item.id; renderDetail(); });
        return button;
      }));
      // 运行详情头卡：与网页版"项目任务进度"详卡对齐（2026-11-24 用户定）——项目/并行 DAG 徽标、
      // plan·节点·创建时间、本次运行费用 Token（服务端 run 级汇总）、查看 PR 列表；缺失如实标注。
      const prLinks = (chosen.prs || []).map(pr => {
        const link = node('a', { className: 'dag-pr-link', text: t('查看 PR（{0}）', pr.nodeId), attrs: { href: pr.prUrl, target: '_blank', rel: 'noopener noreferrer' } });
        return link;
      });
      detailEl.appendChild(node('section', { className: 'card dag-detail-card' }, [
        node('h3', { text: chosen.projectLabel }),
        node('p', { className: 'dag-detail-badge', text: t('并行 DAG') }),
        node('p', { className: 'hint', text: t('{0} · {1} 个节点 · {2}', chosen.planId || t('未命名计划'), chosen.summary?.nodeCount ?? chosen.nodes.length, chosen.createdAt ? t('创建于 {0}', chosen.createdAt) : t('创建时间未上报')) }),
        node('p', { className: 'dag-detail-usage', text: t('本次运行 · {0}', usageText(chosen.usageText, chosen.summary?.usage)) }),
        node('p', { className: 'hint', text: t('状态 {0} · 运行 {1}', statusText(chosen.statusLabel || '未知'), chosen.runId || t('未知')) }),
        ...(prLinks.length ? prLinks : []),
        nodeList,
      ]));

      const picked = chosen.nodes.find(item => item.id === selectedNodeId);
      if (!picked) return;
      const detail = model.buildNodeDetailView(picked);
      const contractRows = detail.contract.map(row => node('div', {
        className: 'dag-contract-row', attrs: { 'data-contract-key': row.key },
      }, [node('strong', { text: t(row.label) }), node('span', { text: row.value })]));
      const evidenceRows = detail.evidence.map(row => node('div', { className: 'dag-evidence-row' }, [
        node('strong', { text: `${EVIDENCE_LABELS[row.kind] === row.label ? t(row.label) : row.label}：` }), node('span', { text: row.value }),
      ]));
      detailEl.appendChild(node('section', { className: 'card dag-node-detail' }, [
        node('h3', { text: detail.title || detail.id }),
        node('p', { className: 'dag-node-meta', text: [
          statusText(detail.statusLabel), detail.wave != null ? t('波次 {0}', detail.wave) : null,
          detail.slot != null ? t('槽位 {0}', detail.slot) : null, detail.branch,
          reportedText(detail.agent), reportedText(detail.model), detail.usage ? formatDagUsage(detail.usage, t) : detail.usageText, detail.summary,
        ].filter(Boolean).join(' · ') }),
        ...(contractRows.length ? [node('h4', { text: t('节点契约') }), ...contractRows] : []),
        ...(evidenceRows.length ? [node('h4', { text: t('证据') }), ...evidenceRows] : []),
      ]));
    };

    // 每次渲染后重放未落地的跨页跳入：数据未到时 applyPick 会保留 pendingPick，加载完成即生效。
    const render = () => { renderRings(); renderDetail(); applyPick(); };
    renderLanguage = () => {
      if (activeFilter && !activeFilter.isAll && activeView.rings.empty) activeView.rings.reason = t('项目「{0}」下暂无 DAG 任务环', activeFilter.selectedLabel);
      render();
    };

    reload = async ({ quiet = false } = {}) => {
      if (!quiet) banner.hidden = true; // 自动刷新不先隐藏：持续失败时横幅不每 10 秒闪一次
      try {
        const response = await ctx.client.api('dag-runs');
        const runs = Array.isArray(response?.runs) ? response.runs : [];
        fullView = model.buildDagRingView({
          available: { 'dag-runs': Array.isArray(response?.runs) }, errors: {}, dagRuns: runs,
        });
        applyFilter();
        render();
        banner.hidden = true;
        bannerMessage = null;
      } catch (error) {
        const reason = error?.message || error;
        bannerMessage = () => t('DAG 数据读取失败：{0}', reason || t('未读取到项目 DAG 进度'));
        bannerText.textContent = bannerMessage();
        banner.hidden = false;
      }
    };

    // 全局项目筛选变化时重渲染：主通道走 ctx.hooks.projectFilter，窗口事件作兜底；
    // 两条通道都带同一选中值，去重避免重复渲染。不直接依赖其他页面模块。
    let lastFilterId = null;
    const onFilter = filter => {
      if (!filter) return;
      if (lastFilterId === filter.selectedId) return;
      lastFilterId = filter.selectedId;
      activeFilter = filter;
      applyFilter();
      render();
    };
    ctx.hooks?.projectFilter?.onChange?.(onFilter);
    window.addEventListener('autoloop:project-filter', event => onFilter(event.detail));
    const current = ctx.hooks?.projectFilter?.current?.();
    if (current && !current.isAll) onFilter(current);

    const main = document.getElementById('app-main');
    if (main && !main.hidden) {
      void reload();
    } else if (main && typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(() => {
        if (!main.hidden) { observer.disconnect(); void reload(); }
      });
      observer.observe(main, { attributes: true, attributeFilter: ['hidden'] });
    }
    window.addEventListener('online', () => { void reload(); });
    // 定时自动刷新与下拉刷新：只在当前 Tab 是 DAG 时响应。
    window.addEventListener('autoloop:tab-refresh', event => {
      const detail = event?.detail || {};
      if (detail.tab !== 'dag') return;
      const running = reload({ quiet: detail.source === 'auto' });
      if (typeof detail.track === 'function') detail.track(running);
    });
  }).catch(error => {
    const reason = error?.message || error;
    bannerMessage = () => t('DAG 页面不可用：{0}', reason || t('加载失败'));
    bannerText.textContent = bannerMessage();
    banner.hidden = false;
  });
}
