// 全局一级项目筛选：挂在 scaffold 预留的头部挂载点 #project-filter-root。
// 视图模型经相对路径 ../src/features/project-filter/browser.mjs 动态加载（受限静态服务 /mobile/src/）；
// Node 边界测试不装配 DOM，所以不在模块顶层静态导入 ../src/...。
// 切换后覆盖 ctx.hooks.projectFilter，并经 ctx.state + autoloop:project-filter 事件广播，
// 所有订阅页面据此重渲染并用同一选中值过滤；筛选不改写会话自身上下文。
const loadViewModel = typeof window === 'undefined'
  ? () => Promise.resolve(null)
  : () => import('../src/features/project-filter/browser.mjs');

export { loadViewModel };

export const MOBILE_PROJECTS_CREATE_PATH = '/api/mobile/projects';
export const MOBILE_PROJECTS_CANDIDATES_PATH = '/api/mobile/projects/candidates';
export const MOBILE_PROJECTS_IMPORT_PATH = '/api/mobile/projects/import-candidates';
export const MOBILE_PROJECTS_REMOVE_PATH = '/api/mobile/projects/remove';
export const AUTH_EXPIRED_PROJECT_MESSAGE = '设备授权已失效，请重新绑定或解锁控制台后再试。';
const MAX_MOBILE_IMPORT_BATCH = 200;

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

export function fetchMobileProjectCandidates(client, { scan = true, ...opts } = {}) {
  const pathname = scan ? MOBILE_PROJECTS_CANDIDATES_PATH : `${MOBILE_PROJECTS_CANDIDATES_PATH}?scan=0`;
  return callMobileProjectsApi(client, pathname, { method: 'GET', ...opts });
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

export function retryMobileProjectWiring(client, { project, name } = {}, opts) {
  return callMobileProjectsApi(client, MOBILE_PROJECTS_CREATE_PATH, {
    method: 'POST',
    body: { project, name: name || '', retryWiring: true },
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
      text: '点「扫描本地项目」从主机未纳入的 Git 工作区多选后「一键导入 NoMoTo」，或将已有项目移出列表；禁传任意路径，移出绝不删主机文件与仓库。',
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
    truncated: false,
    scanStats: null,
    registered: [],
    candidates: [],
    selectedKeys: new Set(),
    wiringFailedMap: new Map(),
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
      const unregistered = pmState.candidates.filter(c => !c.alreadyRegistered);
      children.push(node('div', { className: 'mpm-section-head' }, [
        node('strong', {
          text: pmState.loading
            ? '扫描本地项目'
            : (unregistered.length ? `扫描本地项目（发现 ${unregistered.length} 个未纳入仓库）` : '扫描本地项目（0 个未纳入仓库）'),
        }),
        node('button', {
          className: 'mpm-btn secondary',
          text: '返回列表',
          attrs: { type: 'button', 'data-action': 'mpm-back-list', ...(pmState.busy ? { disabled: '' } : {}) },
        }),
      ]));

      if (pmState.truncated) {
        children.push(node('div', {
          className: 'mpm-banner err',
          text: '已达快速扫描上限（单次最多访问 400 个目录 / 800ms），当前仅展示前段已发现的未纳入仓库。',
          attrs: { role: 'status' },
        }));
      }

      if (pmState.loading) {
        children.push(node('p', { className: 'mpm-empty', text: '正在有界只读扫描控制台主机未纳入的本地 Git 仓库…' }));
        sheetBody.replaceChildren(...children);
        return;
      }

      if (!unregistered.length) {
        children.push(node('div', { className: 'mpm-empty-card', attrs: { 'data-state': 'add-existing-empty' } }, [
          node('strong', { text: '未发现尚未纳入的本地 Git 项目' }),
          node('p', { className: 'mpm-subtle', text: '已扫描主机配置目录与常用代码工作区，有效本地 Git 仓库均已在 NoMoTo 项目列表中。如需从零建仓，请在会话页点「＋」新建项目。' }),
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

      const selectedCount = [...pmState.selectedKeys].filter(k => unregistered.some(c => c.candidateKey === k)).length;
      children.push(node('div', { className: 'mpm-section-head' }, [
        node('span', { className: 'mpm-subtle', text: '仅列未纳入仓库（单批最多 200 个）' }),
        node('div', { className: 'mpm-actions' }, [
          node('button', {
            className: 'mpm-btn secondary',
            text: '全选',
            attrs: { type: 'button', 'data-action': 'mpm-select-all', ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}) },
          }),
          node('button', {
            className: 'mpm-btn secondary',
            text: '清空',
            attrs: {
              type: 'button',
              'data-action': 'mpm-clear-all',
              ...(pmState.busy || pmState.authExpired || selectedCount === 0 ? { disabled: '' } : {}),
            },
          }),
        ]),
      ]));

      const listEl = node('div', { className: 'mpm-list', attrs: { 'data-state': 'add-existing-candidates' } });
      for (const item of unregistered) {
        const checked = pmState.selectedKeys.has(item.candidateKey);
        const checkbox = node('input', {
          attrs: {
            type: 'checkbox',
            'data-candidate-key': item.candidateKey,
            ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
          },
        });
        checkbox.checked = Boolean(checked);
        const row = node('label', { className: 'mpm-row' }, [
          node('div', { className: 'mpm-row-left' }, [
            checkbox,
            node('div', { className: 'mpm-row-info' }, [
              node('strong', { text: item.name || '未命名仓库' }),
              node('div', {
                className: 'mpm-row-meta',
                text: item.locationHint || '主机已有 Git 仓库 · 勾选后导入',
              }),
            ]),
          ]),
          node('span', {
            className: `mpm-pill${checked ? ' good' : ''}`,
            text: checked ? '已选中' : '待勾选',
          }),
        ]);
        listEl.appendChild(row);
      }
      children.push(listEl);

      const submitDisabled = pmState.busy || pmState.authExpired || selectedCount === 0;
      children.push(node('div', { className: 'mpm-actions' }, [
        node('button', {
          className: 'mpm-btn secondary',
          text: '重新扫描主机',
          attrs: { type: 'button', 'data-action': 'mpm-rescan', ...(pmState.busy ? { disabled: '' } : {}) },
        }),
        node('button', {
          className: 'mpm-btn primary',
          text: selectedCount > 0 ? `一键导入 NoMoTo（已选 ${selectedCount} 个）` : '请勾选要导入的项目',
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
        text: '扫描本地项目',
        attrs: { type: 'button', 'data-action': 'mpm-open-candidates', ...(pmState.busy || pmState.loading ? { disabled: '' } : {}) },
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
        text: '此操作只取消列表登记：不会删除主机本地文件、Git 仓库或 GitHub 远端；随时可在「扫描本地项目」中重新导入。',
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
      children.push(node('p', { className: 'mpm-empty', text: '当前暂无已登记项目，可点「扫描本地项目」从主机未纳入仓库多选一键导入 NoMoTo。' }));
    } else {
      const listEl = node('div', { className: 'mpm-list' });
      for (const item of pmState.registered) {
        const projectId = item.id || item.path;
        const wiringReason = pmState.wiringFailedMap.get(projectId) || item.wiringFailedReason || '';
        const activeText = formatActiveSummary(item);
        const pills = [node('span', { className: 'mpm-pill', text: SOURCE_LABELS[item.source] || '已登记' })];
        if (activeText) pills.push(node('span', { className: 'mpm-pill warn', text: activeText }));
        if (wiringReason) pills.push(node('span', { className: 'mpm-pill warn', text: '待补接线' }));
        const rowActions = [];
        if (wiringReason) {
          rowActions.push(node('button', {
            className: 'mpm-btn primary amber',
            text: '补齐规则接线',
            attrs: {
              type: 'button',
              'data-action': 'mpm-retry-wiring',
              'data-project': projectId,
              'data-project-name': item.name || '',
              ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
            },
          }));
        }
        rowActions.push(node('button', {
          className: 'mpm-btn secondary',
          text: '移出列表',
          attrs: {
            type: 'button',
            'data-action': 'mpm-ask-remove',
            'data-project': projectId,
            ...(pmState.busy || pmState.authExpired ? { disabled: '' } : {}),
          },
        }));
        listEl.appendChild(node('div', { className: 'mpm-row' }, [
          node('div', { className: 'mpm-row-info' }, [
            node('div', { className: 'mpm-title-line' }, [node('strong', { text: item.name || projectId }), ...pills]),
            node('div', {
              className: 'mpm-row-meta',
              text: wiringReason ? `后台规则待补接线（${wiringReason}）` : '移出仅取消列表展示，不删主机文件与仓库',
            }),
          ]),
          node('div', { className: 'mpm-actions' }, rowActions),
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
    const res = await fetchMobileProjectCandidates(ctx.client, { scan: pmState.mode === 'candidates' });
    pmState.loading = false;
    if (!res.ok) {
      pmState.authExpired = res.authExpired;
      pmState.error = res.message;
      paintSheet();
      return;
    }
    pmState.authExpired = false;
    pmState.truncated = Boolean(res.data?.truncated);
    pmState.scanStats = res.data?.scanStats || null;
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
    const keys = [...pmState.selectedKeys].slice(0, MAX_MOBILE_IMPORT_BATCH);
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
    const addedList = Array.isArray(res.data?.added) ? res.data.added : [];
    const addedCount = addedList.length || keys.length;
    const wiringFailed = Array.isArray(res.data?.wiringFailed) ? res.data.wiringFailed : [];
    for (const item of addedList) {
      pmState.wiringFailedMap.delete(item.id || item.path);
    }
    for (const wf of wiringFailed) {
      if (wf?.id) pmState.wiringFailedMap.set(wf.id, wf.reason || '后台规则待补接线');
    }
    pmState.selectedKeys = new Set();
    pmState.mode = 'list';
    await reloadFilter();
    notifyProjectsChanged();
    await scanSheetData();
    if (wiringFailed.length) {
      const failedNames = wiringFailed.map(w => `「${w.name || w.id}」`).join('、');
      pmState.error = `已导入 ${addedCount} 个项目（均已保留）；其中 ${failedNames} 规则接线未完成（${wiringFailed[0].reason}），可点「补齐规则接线」重试。`;
      pmState.notice = '';
    } else {
      pmState.notice = `✓ 已将 ${addedCount} 个本地项目一键导入 NoMoTo，并配齐后台规则。`;
    }
    paintSheet();
  }

  async function handleRetryWiring(projectId, projectName) {
    if (!projectId || pmState.busy || pmState.authExpired) return;
    pmState.busy = true;
    pmState.error = '';
    pmState.notice = '';
    paintSheet();
    const res = await retryMobileProjectWiring(ctx.client, { project: projectId, name: projectName });
    pmState.busy = false;
    if (!res.ok) {
      pmState.authExpired = res.authExpired;
      pmState.wiringFailedMap.set(projectId, res.message);
      pmState.error = res.message;
      paintSheet();
      return;
    }
    pmState.wiringFailedMap.delete(projectId);
    await reloadFilter();
    notifyProjectsChanged();
    await scanSheetData();
    pmState.notice = `✓ 「${projectName || projectId}」后台规则接线已补齐！`;
    paintSheet();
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
    pmState.wiringFailedMap.delete(projectId);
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
      if (input.checked) {
        if (pmState.selectedKeys.size >= MAX_MOBILE_IMPORT_BATCH) {
          input.checked = false;
          pmState.notice = `单批最多导入 ${MAX_MOBILE_IMPORT_BATCH} 个项目。`;
        } else {
          pmState.selectedKeys.add(key);
        }
      } else {
        pmState.selectedKeys.delete(key);
      }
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
    if (action === 'mpm-select-all') {
      const unregistered = pmState.candidates.filter(c => !c.alreadyRegistered);
      pmState.selectedKeys = new Set(unregistered.slice(0, MAX_MOBILE_IMPORT_BATCH).map(c => c.candidateKey));
      pmState.notice = unregistered.length > MAX_MOBILE_IMPORT_BATCH
        ? `单批最多导入 ${MAX_MOBILE_IMPORT_BATCH} 个项目，已自动勾选前 ${MAX_MOBILE_IMPORT_BATCH} 个。`
        : '';
      paintSheet();
      return;
    }
    if (action === 'mpm-clear-all') {
      pmState.selectedKeys = new Set();
      pmState.notice = '';
      paintSheet();
      return;
    }
    if (action === 'mpm-retry-wiring') {
      void handleRetryWiring(btn.getAttribute('data-project'), btn.getAttribute('data-project-name'));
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
