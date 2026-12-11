// 项目 DAG 页面：把 mobile/src/features/dag-ring 的只读视图模型渲染到 App 壳的 #page-dag。
// 环形分段表示节点、中心显示总进度、下方列出波次与节点；点环切换选中、点节点看契约与证据。
// 视图模型经相对路径 ../src/... 动态加载（受限静态服务）；Node 边界测试不装配 DOM。
// 所有上游文本用 textContent 等安全方式渲染，不拼接 HTML；项目筛选通过全局广播同步重渲染。
const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/dag-ring/index.mjs');
const loadFilterModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/project-filter/index.mjs');

export { loadViewModel };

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
  const retry = node('button', { className: 'dag-retry', type: 'button', text: '重试' });
  banner.append(bannerText, retry);
  const ringsEl = node('div', { className: 'dag-rings' });
  const detailEl = node('div', { className: 'dag-detail' });
  page.replaceChildren(banner, ringsEl, detailEl);

  let reload = () => {};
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
          ? `项目「${activeFilter.selectedLabel}」下暂无 DAG 任务环`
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
        ringsEl.appendChild(node('p', { className: 'hint', text: activeView.rings.reason || '暂无可显示的项目 DAG 任务环' }));
      }
      for (const ring of activeView.rings.items) {
        const center = node('span', { className: 'dag-ring-center' }, [
          node('strong', { text: `${ring.ring.percent ?? 0}%` }),
          node('small', { text: `${ring.summary.doneCount ?? 0}/${ring.summary.nodeCount ?? 0} 节点` }),
        ]);
        const grad = node('span', { className: 'dag-ring-grad', attrs: { 'aria-hidden': 'true' } });
        if (ring.ring.gradient) grad.style.backgroundImage = String(ring.ring.gradient);
        const waves = node('div', { className: 'dag-ring-waves' }, ring.waves.map(wave => node('div', {
          className: 'dag-wave',
          text: `波次 ${wave.wave} · ${wave.nodes.map(n => n.title || n.id).join('、')}`,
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
            node('span', { className: 'dag-ring-status', text: ring.statusLabel || '状态未知' }),
            node('span', { className: 'dag-ring-meta', text: `${ring.summary.slotsUsed ?? 0} 槽位 · ${ring.summary.usageText || '费用未上报'}` }),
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
            node('span', { className: 'dag-archived-meta', text: `${ring.statusLabel || '状态未知'} · ${ring.ring.percent ?? 0}%` }),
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
          node('span', { text: `已归档的任务环 ${archivedItems.length}` }),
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
        }, [node('strong', { text: item.title || item.id }), node('span', { text: ` · ${item.statusLabel || '状态未知'}` })]);
        button.addEventListener('click', () => { selectedNodeId = item.id; renderDetail(); });
        return button;
      }));
      // 运行详情头卡：与网页版"项目任务进度"详卡对齐（2026-11-24 用户定）——项目/并行 DAG 徽标、
      // plan·节点·创建时间、本次运行费用 Token（服务端 run 级汇总）、查看 PR 列表；缺失如实标注。
      const prLinks = (chosen.prs || []).map(pr => {
        const link = node('a', { className: 'dag-pr-link', text: `查看 PR（${pr.nodeId}）`, attrs: { href: pr.prUrl, target: '_blank', rel: 'noopener noreferrer' } });
        return link;
      });
      detailEl.appendChild(node('section', { className: 'card dag-detail-card' }, [
        node('h3', { text: chosen.projectLabel }),
        node('p', { className: 'dag-detail-badge', text: '并行 DAG' }),
        node('p', { className: 'hint', text: `${chosen.planId || '未命名计划'} · ${chosen.summary?.nodeCount ?? chosen.nodes.length} 个节点 · ${chosen.createdAt ? `创建于 ${chosen.createdAt}` : '创建时间未上报'}` }),
        node('p', { className: 'dag-detail-usage', text: `本次运行 · ${chosen.usageText || '费用未上报'}` }),
        node('p', { className: 'hint', text: `状态 ${chosen.statusLabel || '未知'} · 运行 ${chosen.runId || '未知'}` }),
        ...(prLinks.length ? prLinks : []),
        nodeList,
      ]));

      const picked = chosen.nodes.find(item => item.id === selectedNodeId);
      if (!picked) return;
      const detail = model.buildNodeDetailView(picked);
      const contractRows = detail.contract.map(row => node('div', {
        className: 'dag-contract-row', attrs: { 'data-contract-key': row.key },
      }, [node('strong', { text: row.label }), node('span', { text: row.value })]));
      const evidenceRows = detail.evidence.map(row => node('div', { className: 'dag-evidence-row' }, [
        node('strong', { text: `${row.label}：` }), node('span', { text: row.value }),
      ]));
      detailEl.appendChild(node('section', { className: 'card dag-node-detail' }, [
        node('h3', { text: detail.title || detail.id }),
        node('p', { className: 'dag-node-meta', text: [
          detail.statusLabel, detail.wave != null ? `波次 ${detail.wave}` : null,
          detail.slot != null ? `槽位 ${detail.slot}` : null, detail.branch,
          detail.agent, detail.model, detail.usageText, detail.summary,
        ].filter(Boolean).join(' · ') }),
        ...(contractRows.length ? [node('h4', { text: '节点契约' }), ...contractRows] : []),
        ...(evidenceRows.length ? [node('h4', { text: '证据' }), ...evidenceRows] : []),
      ]));
    };

    // 每次渲染后重放未落地的跨页跳入：数据未到时 applyPick 会保留 pendingPick，加载完成即生效。
    const render = () => { renderRings(); renderDetail(); applyPick(); };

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
      } catch (error) {
        bannerText.textContent = `DAG 数据读取失败：${error?.message || error || '未读取到项目 DAG 进度'}`;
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
    bannerText.textContent = `DAG 页面不可用：${error?.message || error || '加载失败'}`;
    banner.hidden = false;
  });
}
