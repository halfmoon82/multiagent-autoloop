// 全局一级项目筛选：挂在 scaffold 预留的头部挂载点 #project-filter-root。
// 视图模型经相对路径 ../src/features/project-filter/browser.mjs 动态加载（受限静态服务 /mobile/src/）；
// Node 边界测试不装配 DOM，所以不在模块顶层静态导入 ../src/...。
// 切换后覆盖 ctx.hooks.projectFilter，并经 ctx.state + autoloop:project-filter 事件广播，
// 所有订阅页面据此重渲染并用同一选中值过滤；筛选不改写会话自身上下文。
const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/project-filter/browser.mjs');

export { loadViewModel };

export const MOBILE_PROJECTS_CANDIDATES_PATH = '/api/mobile/projects/candidates';
export const MOBILE_PROJECTS_IMPORT_PATH = '/api/mobile/projects/import-candidates';
export const MOBILE_PROJECTS_REMOVE_PATH = '/api/mobile/projects/remove';
export const AUTH_EXPIRED_PROJECT_MESSAGE = '设备授权已失效，请重新绑定或解锁控制台后再试。';

const SOURCE_LABELS = Object.freeze({
  migrated: '初始登记',
  created: 'NoMoTo 新建',
  imported: '手动加入',
});

const node = (tag, { className, text, attrs = {} } = {}, children = []) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, String(value));
  for (const child of children) if (child) element.appendChild(child);
  return element;
};

async function callMobileProjectsApi(client, pathname, { method = 'GET', body, fetchImpl } = {}) {
  let token = null;
  try { token = await client?.tokenStore?.get?.(); } catch { token = null; }
  if (typeof token !== 'string' || !token) {
    return { ok: false, status: 401, authExpired: true, message: AUTH_EXPIRED_PROJECT_MESSAGE, data: null };
  }
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init));
  let response;
  try {
    response = await doFetch(new URL(pathname, client.origin).toString(), {
      method,
      headers: {
        'x-console-request': '1',
        'x-device-token': token,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
  } catch {
    return { ok: false, status: 0, authExpired: false, message: '无法连接控制台，请检查网络后重试', data: null };
  }
  let data = {};
  try { data = await response.json(); } catch { data = {}; }
  if (response.status === 401) {
    return { ok: false, status: 401, authExpired: true, message: AUTH_EXPIRED_PROJECT_MESSAGE, data };
  }
  if (!response.ok) {
    return {
      ok: false,
      status: response.status,
      authExpired: false,
      message: String(data?.error || `操作失败（${response.status}），请重试`),
      data,
    };
  }
  return { ok: true, status: response.status, authExpired: false, message: '', data };
}

export function fetchMobileProjectCandidates(client, opts) {
  return callMobileProjectsApi(client, MOBILE_PROJECTS_CANDIDATES_PATH, { method: 'GET', ...opts });
}

export function importMobileProjectCandidates(client, candidateKeys, opts) {
  return callMobileProjectsApi(client, MOBILE_PROJECTS_IMPORT_PATH, {
    method: 'POST',
    body: { candidateKeys: Array.isArray(candidateKeys) ? candidateKeys : [] },
    ...opts,
  });
}

export function removeMobileProject(client, project, { confirmActive = false, ...opts } = {}) {
  return callMobileProjectsApi(client, MOBILE_PROJECTS_REMOVE_PATH, {
    method: 'POST',
    body: confirmActive ? { project, confirmActive: true } : { project },
    ...opts,
  });
}

function formatActiveSummary(item) {
  const parts = [];
  if (Number(item?.activeDagRuns) > 0) parts.push(`${item.activeDagRuns} 条在途 DAG`);
  if (Number(item?.activeSessions) > 0) parts.push(`${item.activeSessions} 个活跃会话`);
  return parts.join(' · ');
}

/** 页面挂载点。ctx 含 client / state / hooks；跨页互调一律走 ctx.hooks。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const modelPromise = loadViewModel();
  if (!modelPromise) return;
  const root = document.getElementById('project-filter-root');
  if (!root) return;

  const label = node('label', { className: 'pf-label', text: '项目', attrs: { for: 'project-filter' } });
  const select = node('select', { className: 'pf-select', attrs: { id: 'project-filter', 'aria-label': '全局项目筛选' } });
  const clear = node('button', {
    className: 'pf-clear', text: '全部', attrs: { id: 'clear-project-filter', type: 'button', hidden: '' },
  });
  const manageBtn = node('button', {
    className: 'pf-manage-btn',
    text: '管理项目',
    attrs: { type: 'button', 'data-action': 'open-project-manage', 'aria-label': '管理项目' },
  });
  const status = node('span', { className: 'pf-status', attrs: { 'aria-live': 'polite', hidden: '' } });
  const bar = node('div', { className: 'project-filter-bar' }, [label, select, clear]);
  root.replaceChildren(bar, status);
  // 全局唯一入口：管理项目挂在头部 grid 第二行，宽度与「选项目 + 设置」两列合计一致。
  const headerMeta = root.closest('.header-meta');
  manageBtn.classList.add('project-manage-global');
  if (headerMeta) headerMeta.append(manageBtn); else bar.append(manageBtn);

  // 远程项目管理 bottom sheet（挂在 body，不改变 #project-filter-root 的 bar + status 结构）
  document.querySelectorAll('.project-manage-mask, .project-manage-sheet').forEach(el => el.remove());
  const mask = node('div', { className: 'project-manage-mask', attrs: { hidden: '' } });
  const sheetBody = node('div', { className: 'project-manage-sheet-body' });
  const closeBtn = node('button', {
    className: 'mpm-close-btn',
    text: '关闭',
    attrs: { type: 'button', 'data-action': 'mpm-close' },
  });
  const sheet = node('div', {
    className: 'project-manage-sheet',
    attrs: { role: 'dialog', 'aria-modal': 'true', 'aria-label': '管理控制台项目', hidden: '' },
  }, [
    node('div', { className: 'mpm-top' }, [
      node('strong', { className: 'mpm-title', text: '管理控制台项目' }),
      node('span', { className: 'mpm-badge', text: '主机候选勾选' }),
      closeBtn,
    ]),
    node('p', {
      className: 'mpm-subtle',
      text: '仅从控制台主机扫描出的候选仓库中勾选加入，或将已有项目移出列表；不提供任意路径输入，移出绝不删主机文件与仓库。',
    }),
    sheetBody,
  ]);
  document.body.append(mask, sheet);

  // 保留同一 hooks 对象和早期订阅：核心/DAG/会话先于本页 mount，不能因覆盖对象而丢监听器。
  let controller = null;
  let reloadFilter = async () => {};
  const hook = ctx.hooks.projectFilter || {};
  const pending = new Set(hook._listeners || []);
  hook.current = () => (controller ? controller.filter : null);
  hook.onChange = listener => {
    if (typeof listener !== 'function') return () => {};
    if (controller) return controller.subscribe(listener);
    pending.add(listener);
    return () => pending.delete(listener);
  };
  ctx.hooks.projectFilter = hook;

  const pmState = {
    open: false,
    mode: 'list',
    loading: false,
    busy: false,
    authExpired: false,
    error: '',
    notice: '',
    registered: [],
    candidates: [],
    selectedKeys: new Set(),
    confirmRemove: null,
  };

  function paintSheet() {
    const children = [];
    if (pmState.error) {
      children.push(node('div', { className: 'mpm-banner err', text: pmState.error, attrs: { role: 'alert' } }));
    }
    if (pmState.notice) {
      children.push(node('div', { className: 'mpm-banner ok', text: pmState.notice, attrs: { role: 'status' } }));
    }

    if (pmState.mode === 'candidates') {
      children.push(node('div', { className: 'mpm-section-head' }, [
        node('strong', { text: '添加已有项目（主机候选）' }),
        node('button', {
          className: 'mpm-btn secondary',
          text: '返回列表',
          attrs: { type: 'button', 'data-action': 'mpm-back-list', ...(pmState.busy ? { disabled: '' } : {}) },
        }),
      ]));

      if (pmState.loading) {
        children.push(node('p', { className: 'mpm-empty', text: '正在只读扫描控制台主机候选仓库…' }));
        sheetBody.replaceChildren(...children);
        return;
      }

      const unregistered = pmState.candidates.filter(c => !c.alreadyRegistered);
      const already = pmState.candidates.filter(c => c.alreadyRegistered);

      if (!unregistered.length) {
        children.push(node('div', { className: 'mpm-empty-card', attrs: { 'data-state': 'add-existing-empty' } }, [
          node('strong', { text: '未发现尚未加入的已有 Git 仓库' }),
          node('p', { className: 'mpm-subtle', text: '主机配置根目录下的有效仓库均已在项目列表中。如需从零建仓，请在会话页点「＋」新建项目。' }),
          node('div', { className: 'mpm-actions' }, [
            node('button', {
              className: 'mpm-btn secondary',
              text: '重新扫描主机',
              attrs: { type: 'button', 'data-action': 'mpm-rescan', ...(pmState.busy ? { disabled: '' } : {}) },
            }),
            node('button', {
              className: 'mpm-btn secondary',
              text: '返回已登记列表',
              attrs: { type: 'button', 'data-action': 'mpm-back-list', ...(pmState.busy ? { disabled: '' } : {}) },
            }),
          ]),
        ]));
        sheetBody.replaceChildren(...children);
        return;
      }

      const listEl = node('div', { className: 'mpm-list', attrs: { 'data-state': 'add-existing-candidates' } });
      for (const item of [...unregistered, ...already]) {
        const checked = !item.alreadyRegistered && pmState.selectedKeys.has(item.candidateKey);
        const checkbox = node('input', {
          attrs: {
            type: 'checkbox',
            'data-candidate-key': item.candidateKey,
            ...(item.alreadyRegistered || pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
          },
        });
        checkbox.checked = Boolean(item.alreadyRegistered || checked);
        const row = node('label', { className: `mpm-row${item.alreadyRegistered ? ' muted' : ''}` }, [
          node('div', { className: 'mpm-row-left' }, [
            checkbox,
            node('div', { className: 'mpm-row-info' }, [
              node('strong', { text: item.name || '未命名仓库' }),
              node('div', {
                className: 'mpm-row-meta',
                text: item.alreadyRegistered ? '已在项目列表中' : (item.locationHint || '主机已有 Git 仓库 · 勾选后加入列表'),
              }),
            ]),
          ]),
          node('span', {
            className: `mpm-pill${item.alreadyRegistered ? '' : (checked ? ' good' : '')}`,
            text: item.alreadyRegistered ? '已在列表中' : (checked ? '可加入' : '待勾选'),
          }),
        ]);
        listEl.appendChild(row);
      }
      children.push(listEl);

      const selectedCount = [...pmState.selectedKeys].filter(k => unregistered.some(c => c.candidateKey === k)).length;
      const submitDisabled = pmState.busy || pmState.authExpired || selectedCount === 0;
      children.push(node('div', { className: 'mpm-actions' }, [
        node('button', {
          className: 'mpm-btn secondary',
          text: '重新扫描主机',
          attrs: { type: 'button', 'data-action': 'mpm-rescan', ...(pmState.busy ? { disabled: '' } : {}) },
        }),
        node('button', {
          className: 'mpm-btn primary',
          text: selectedCount > 0 ? `加入选中项目（${selectedCount}）` : '勾选后加入列表',
          attrs: { type: 'button', 'data-action': 'mpm-import-selected', ...(submitDisabled ? { disabled: '' } : {}) },
        }),
      ]));
      sheetBody.replaceChildren(...children);
      return;
    }

    children.push(node('div', { className: 'mpm-section-head' }, [
      node('strong', { text: `已登记项目（${pmState.registered.length} 个）` }),
      node('button', {
        className: 'mpm-btn primary',
        text: '＋ 添加已有',
        attrs: { type: 'button', 'data-action': 'mpm-open-candidates', ...(pmState.busy ? { disabled: '' } : {}) },
      }),
    ]));

    if (pmState.confirmRemove) {
      const target = pmState.confirmRemove;
      const hasActive = Number(target.activeDagRuns) > 0 || Number(target.activeSessions) > 0;
      const guardChildren = [
        node('strong', { text: `确认将「${target.name}」移出列表？` }),
      ];
      if (hasActive) {
        guardChildren.push(node('p', {
          className: 'mpm-guard-warn',
          text: `在途提醒：该项目仍有 ${formatActiveSummary(target)}。移出不会中断在途任务，但会立即从可选项目中隐藏。`,
        }));
      }
      guardChildren.push(node('p', {
        className: 'mpm-guard-safe',
        text: '此操作只取消列表登记：不会删除主机本地文件、Git 仓库或 GitHub 远端；随时可在「＋ 添加已有」中重新加回。',
      }));
      guardChildren.push(node('div', { className: 'mpm-actions' }, [
        node('button', {
          className: 'mpm-btn secondary',
          text: '暂不移出',
          attrs: { type: 'button', 'data-action': 'mpm-cancel-remove', ...(pmState.busy ? { disabled: '' } : {}) },
        }),
        node('button', {
          className: `mpm-btn primary${hasActive ? ' amber' : ''}`,
          text: hasActive ? '知晓在途影响，确认移出列表' : '确认移出列表',
          attrs: {
            type: 'button',
            'data-action': 'mpm-confirm-remove',
            ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
          },
        }),
      ]));
      children.push(node('div', { className: 'mpm-guard', attrs: { role: 'alert' } }, guardChildren));
    }

    if (pmState.loading && !pmState.registered.length) {
      children.push(node('p', { className: 'mpm-empty', text: '正在读取已登记项目…' }));
    } else if (!pmState.registered.length) {
      children.push(node('p', { className: 'mpm-empty', text: '当前暂无已登记项目，可点「＋ 添加已有」从主机候选仓库勾选加入。' }));
    } else {
      const listEl = node('div', { className: 'mpm-list' });
      for (const item of pmState.registered) {
        const projectId = item.id || item.path;
        const activeText = formatActiveSummary(item);
        const pills = [node('span', { className: 'mpm-pill', text: SOURCE_LABELS[item.source] || '已登记' })];
        if (activeText) pills.push(node('span', { className: 'mpm-pill warn', text: activeText }));
        listEl.appendChild(node('div', { className: 'mpm-row' }, [
          node('div', { className: 'mpm-row-info' }, [
            node('div', { className: 'mpm-title-line' }, [node('strong', { text: item.name || projectId }), ...pills]),
            node('div', { className: 'mpm-row-meta', text: '移出仅取消列表展示，不删主机文件与仓库' }),
          ]),
          node('button', {
            className: 'mpm-btn secondary',
            text: '移出列表',
            attrs: {
              type: 'button',
              'data-action': 'mpm-ask-remove',
              'data-project': projectId,
              ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
            },
          }),
        ]));
      }
      children.push(listEl);
    }

    sheetBody.replaceChildren(...children);
  }

  async function scanSheetData({ keepSelection = false } = {}) {
    pmState.loading = true;
    pmState.error = '';
    paintSheet();
    const res = await fetchMobileProjectCandidates(ctx.client);
    pmState.loading = false;
    if (!res.ok) {
      pmState.authExpired = res.authExpired;
      pmState.error = res.message;
      paintSheet();
      return;
    }
    pmState.authExpired = false;
    pmState.candidates = Array.isArray(res.data?.candidates) ? res.data.candidates : [];
    pmState.registered = Array.isArray(res.data?.registered) ? res.data.registered : [];
    if (!keepSelection) {
      pmState.selectedKeys = new Set();
    } else {
      const allowed = new Set(pmState.candidates.filter(c => !c.alreadyRegistered).map(c => c.candidateKey));
      pmState.selectedKeys = new Set([...pmState.selectedKeys].filter(k => allowed.has(k)));
    }
    paintSheet();
  }

  function openManageSheet(initialMode = 'list') {
    pmState.open = true;
    pmState.mode = initialMode;
    pmState.error = '';
    pmState.notice = '';
    pmState.confirmRemove = null;
    pmState.selectedKeys = new Set();
    mask.hidden = false;
    sheet.hidden = false;
    paintSheet();
    void scanSheetData();
  }

  function closeManageSheet() {
    if (pmState.busy) return;
    pmState.open = false;
    mask.hidden = true;
    sheet.hidden = true;
  }

  function notifyProjectsChanged() {
    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
      window.dispatchEvent(new CustomEvent('autoloop:projects-changed'));
    }
  }

  async function handleImportSelected() {
    const keys = [...pmState.selectedKeys];
    if (!keys.length || pmState.busy || pmState.authExpired) return;
    pmState.busy = true;
    pmState.error = '';
    pmState.notice = '';
    paintSheet();
    const res = await importMobileProjectCandidates(ctx.client, keys);
    pmState.busy = false;
    if (!res.ok) {
      pmState.authExpired = res.authExpired;
      pmState.error = res.message;
      paintSheet();
      return;
    }
    const addedCount = Array.isArray(res.data?.added) ? res.data.added.length : keys.length;
    pmState.selectedKeys = new Set();
    pmState.mode = 'list';
    pmState.notice = `✓ 已加入 ${addedCount} 个项目。`;
    await reloadFilter();
    notifyProjectsChanged();
    await scanSheetData();
  }

  async function handleConfirmRemove() {
    const target = pmState.confirmRemove;
    if (!target || pmState.busy || pmState.authExpired) return;
    const projectId = target.id || target.path;
    const hasActive = Number(target.activeDagRuns) > 0 || Number(target.activeSessions) > 0;
    pmState.busy = true;
    pmState.error = '';
    pmState.notice = '';
    paintSheet();
    const res = await removeMobileProject(ctx.client, projectId, { confirmActive: hasActive });
    pmState.busy = false;
    if (!res.ok) {
      if (res.status === 409 && res.data?.active) {
        pmState.confirmRemove = {
          ...target,
          activeDagRuns: Number(res.data.active.activeDagRuns) || 0,
          activeSessions: Number(res.data.active.activeSessions) || 0,
        };
      } else {
        pmState.authExpired = res.authExpired;
        pmState.error = res.message;
      }
      paintSheet();
      return;
    }
    pmState.confirmRemove = null;
    pmState.notice = `✓ 已将「${target.name}」移出列表（主机本地文件与仓库未受影响）。`;
    await reloadFilter();
    notifyProjectsChanged();
    await scanSheetData();
  }

  manageBtn.addEventListener('click', () => openManageSheet('list'));
  mask.addEventListener('click', closeManageSheet);
  closeBtn.addEventListener('click', closeManageSheet);
  sheetBody.addEventListener('change', event => {
    const input = event.target;
    if (input?.tagName === 'INPUT' && input.type === 'checkbox' && input.getAttribute('data-candidate-key')) {
      const key = input.getAttribute('data-candidate-key');
      if (input.checked) pmState.selectedKeys.add(key);
      else pmState.selectedKeys.delete(key);
      paintSheet();
    }
  });
  sheetBody.addEventListener('click', event => {
    const btn = event.target.closest('button[data-action]');
    if (!btn) return;
    const action = btn.getAttribute('data-action');
    if (action === 'mpm-open-candidates') {
      pmState.mode = 'candidates';
      pmState.confirmRemove = null;
      pmState.notice = '';
      pmState.error = '';
      void scanSheetData({ keepSelection: true });
      return;
    }
    if (action === 'mpm-rescan') {
      pmState.notice = '';
      pmState.error = '';
      void scanSheetData({ keepSelection: true });
      return;
    }
    if (action === 'mpm-back-list') {
      pmState.mode = 'list';
      pmState.error = '';
      paintSheet();
      return;
    }
    if (action === 'mpm-import-selected') {
      void handleImportSelected();
      return;
    }
    if (action === 'mpm-ask-remove') {
      const projectId = btn.getAttribute('data-project');
      const found = pmState.registered.find(item => (item.id || item.path) === projectId);
      if (found) {
        pmState.notice = '';
        pmState.error = '';
        pmState.confirmRemove = {
          id: projectId,
          name: found.name || projectId,
          activeDagRuns: Number(found.activeDagRuns) || 0,
          activeSessions: Number(found.activeSessions) || 0,
        };
        paintSheet();
      }
      return;
    }
    if (action === 'mpm-cancel-remove') {
      pmState.confirmRemove = null;
      paintSheet();
      return;
    }
    if (action === 'mpm-confirm-remove') {
      void handleConfirmRemove();
    }
  });

  hook.openManage = openManageSheet;

  const render = (model, snapshot) => {
    const { filter, error, loading } = snapshot;
    select.replaceChildren(...filter.options.map(option => {
      const optionEl = node('option', { text: option.label, attrs: { value: option.id } });
      if (option.selected) optionEl.setAttribute('selected', '');
      return optionEl;
    }));
    select.value = filter.selectedId;
    clear.hidden = true;
    status.textContent = loading
      ? '加载项目…'
      : (error || (filter.empty ? (filter.emptyReason || model.ALL_PROJECTS_LABEL) : ''));
    status.hidden = !error;
  };

  modelPromise.then(model => {
    controller = model.createProjectFilterController({ load: () => ctx.client.api('projects') });
    hook.selectAll = () => controller.select(model.ALL_PROJECTS_ID);
    // 把建模前先订阅的页面接到真实控制器上，保证任何 mount 顺序都不丢广播。
    for (const listener of pending) controller.subscribe(listener);
    pending.clear();

    controller.subscribe(filter => {
      // 经共享状态与窗口事件两条通道广播；页面按同一选中值重渲染过滤。
      if (ctx.state) ctx.state.projectFilter = filter;
      if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
        window.dispatchEvent(new CustomEvent('autoloop:project-filter', { detail: filter }));
      }
      render(model, controller.snapshot());
    });

    select.addEventListener('change', () => { controller.select(select.value); });
    clear.addEventListener('click', () => { controller.select(model.ALL_PROJECTS_ID); });

    render(model, controller.snapshot());

    // 锁屏期间不拉数据（客户端尚未绑定设备）；主界面一显示就加载，重连后再刷新。
    const load = async () => {
      status.textContent = '加载项目…';
      status.hidden = true;
      await controller.reload();
    };
    reloadFilter = load;
    hook.reload = load;
    const main = document.getElementById('app-main');
    if (main && !main.hidden) {
      void load();
    } else if (main && typeof MutationObserver !== 'undefined') {
      const observer = new MutationObserver(() => {
        if (!main.hidden) { observer.disconnect(); void load(); }
      });
      observer.observe(main, { attributes: true, attributeFilter: ['hidden'] });
    }
    window.addEventListener('online', () => { void load(); });
    // 下拉刷新（pull）也重取项目列表：网页端新建项目后筛选器能跟上；定时自动刷新不动它，避免打断正在选择。
    window.addEventListener('autoloop:tab-refresh', event => {
      const detail = event?.detail || {};
      if (detail.source !== 'pull') return;
      const running = load();
      if (typeof detail.track === 'function') detail.track(running);
    });
  }).catch(error => {
    status.textContent = `项目筛选不可用：${error?.message || error || '加载失败'}`;
    status.hidden = false;
  });
}
