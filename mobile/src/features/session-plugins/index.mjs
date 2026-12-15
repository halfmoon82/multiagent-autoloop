import { attachTabSwipe } from '../tab-swipe/index.mjs';

const PATH = '/api/mobile/session-plugins';
const FRAME_PATH = /^\/api\/session-plugins\/[a-z0-9][a-z0-9._-]{0,63}\/panel-frame\?token=[a-f0-9]{48}$/;
const PAGES = ['chat', 'plugin'];
const AUTH_EXPIRED_MESSAGE = '设备授权已失效，请重新绑定或解锁控制台后再试。';

// 仅当无原生壳与全局桥（普通浏览器）或顶层限定消息桥已明确标记 isolated:true 时，才允许挂载沙箱插件 iframe。
export function isPluginBridgeIsolated(win = globalThis.window) {
  const marker = win?.__autoloopBridgeIsolation;
  if (marker !== undefined) return marker?.isolated === true;
  return !win?.Capacitor && !win?.AutoloopPush && !win?.AutoloopNotify;
}

export function mountSessionPlugins({ node, view, chat, pager, tabs, panel, entry, getClient, isActive, onPage, fetchJson }) {
  const dialog = node('dialog', { className: 'sessions-plugin-dialog', attrs: { 'aria-label': '会话插件管理' } });
  const list = node('div');
  const status = node('p', { className: 'hint', attrs: { role: 'status', hidden: '' } });
  const close = node('button', { className: 'sessions-plugin-dialog-close', text: '关闭插件管理', attrs: { type: 'button' } });
  close.addEventListener('click', () => dialog.close());
  view.after(dialog);

  let plugins = [];
  let selected = null;
  let page = 'chat';
  let scope = null;
  let client = null;
  let frame = null;
  let panelVersion = 0;
  let listVersion = 0;
  let busy = false;
  let listError = '';
  let dialogMode = 'list';
  let importOpVersion = 0;
  let importBusy = false;
  let importAction = '';
  let importCandidates = [];
  let importSelected = new Set();
  let importError = '';
  let importAuthExpired = false;
  let importSuccess = '';

  function resetImportState() {
    importOpVersion++;
    dialogMode = 'list';
    importBusy = false;
    importAction = '';
    importCandidates = [];
    importSelected = new Set();
    importError = '';
    importAuthExpired = false;
    importSuccess = '';
  }

  async function request(bound, action = '', pluginId = null, body) {
    const token = await bound?.tokenStore.get();
    if (!token) throw Object.assign(new Error(AUTH_EXPIRED_MESSAGE), { status: 401 });
    const suffix = pluginId ? `/${encodeURIComponent(pluginId)}/${action}` : action ? `/${action}` : '';
    const url = new URL(`${PATH}${suffix}`, bound.origin);
    const headers = { 'accept': 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetchJson(url.href, {
      method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) {
      let message = res.status === 401 ? AUTH_EXPIRED_MESSAGE : '插件操作失败，请重试';
      try {
        const payload = await res.json();
        if (res.status !== 401 && typeof payload?.error === 'string' && payload.error.trim()) {
          message = payload.error.trim();
        }
      } catch { /* 保留默认文案 */ }
      throw Object.assign(new Error(message), { status: res.status });
    }
    return res.json();
  }

  function resetPanel() {
    panelVersion++;
    frame = null;
    panel.replaceChildren();
  }

  function selectPage(next) {
    if (next === 'plugin' && !selected) return false;
    const changed = page !== next;
    page = next;
    view.dataset.pluginPage = page;
    chat.inert = page !== 'chat';
    panel.inert = page !== 'plugin';
    for (const [key, tab] of Object.entries(tabs)) tab.setAttribute('aria-pressed', String(page === key));
    if (page === 'plugin' && (!panel.firstChild || panel.querySelector('.sessions-plugin-guard'))) void openPanel();
    if (changed) onPage(page);
    return changed;
  }

  function syncCatalog(preferred = selected?.id) {
    const available = plugins.filter(plugin => plugin.enabled === true && plugin.hasPanel === true);
    const next = available.find(plugin => plugin.id === preferred) || available[0] || null;
    const changed = next?.id !== selected?.id;
    if (changed) resetPanel();
    selected = next;
    pager.hidden = !selected;
    panel.hidden = !selected;
    view.classList.toggle('has-session-plugin', Boolean(selected));
    if (!selectPage(selected ? page : 'chat') && changed) onPage(page);
  }

  async function refresh() {
    const version = ++listVersion;
    const bound = client;
    try {
      const data = await request(bound);
      if (version !== listVersion || bound !== client) return;
      plugins = Array.isArray(data.plugins) ? data.plugins : [];
      listError = '';
      syncCatalog();
    } catch (error) {
      if (version === listVersion) {
        listError = error?.status === 401 ? AUTH_EXPIRED_MESSAGE : '暂时无法读取插件列表';
      }
    }
    if (version === listVersion && dialog.open && dialogMode === 'list') renderDialog();
  }

  function enter(id) {
    const bound = id ? getClient() : null;
    if (scope === id && client === bound) return;
    scope = id;
    client = bound;
    listVersion++;
    busy = false;
    listError = '';
    plugins = [];
    resetImportState();
    resetPanel();
    syncCatalog();
    if (dialog.open) dialog.close();
    if (bound) void refresh();
  }

  async function update(plugin, action, body) {
    if (busy) return;
    const bound = client;
    const version = ++listVersion;
    busy = true;
    listError = '';
    renderDialog();
    try {
      const data = await request(bound, action, plugin.id, body);
      if (version !== listVersion) return;
      plugins = plugins.map(item => item.id === plugin.id ? data.plugin : item);
      syncCatalog();
    } catch (error) {
      if (version === listVersion) {
        listError = error?.status === 401 ? AUTH_EXPIRED_MESSAGE : '插件操作失败，请重试';
      }
    } finally {
      if (version === listVersion) {
        busy = false;
        renderDialog();
      }
    }
  }

  async function scanLocalCandidates() {
    const bound = client;
    const version = ++importOpVersion;
    importBusy = true;
    importAction = 'scan';
    importError = '';
    importAuthExpired = false;
    importCandidates = [];
    importSelected = new Set();
    renderDialog();
    try {
      const data = await request(bound, 'scan-local');
      if (version !== importOpVersion || bound !== client) return;
      importCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
      importSelected = new Set(
        importCandidates.filter(c => !c.duplicate && !c.invalid).map(c => c.candidateKey),
      );
    } catch (error) {
      if (version !== importOpVersion || bound !== client) return;
      if (error?.status === 401) {
        importAuthExpired = true;
        importError = AUTH_EXPIRED_MESSAGE;
      } else {
        importError = `扫描失败：${error?.message || '暂时无法连接控制台主机，请检查网络后点「重新扫描」或重试。'}`;
      }
    } finally {
      if (version === importOpVersion) {
        importBusy = false;
        importAction = '';
        if (dialog.open) renderDialog();
      }
    }
  }

  async function importSelectedCandidates() {
    const candidateKeys = [...importSelected];
    if (!candidateKeys.length || importBusy || importAuthExpired) return;
    const bound = client;
    const version = ++importOpVersion;
    importBusy = true;
    importAction = 'import';
    importError = '';
    renderDialog();
    try {
      const data = await request(bound, 'import-local', null, { candidateKeys });
      if (version !== importOpVersion || bound !== client) return;
      if (Array.isArray(data?.plugins)) {
        plugins = data.plugins;
        syncCatalog();
      }
      const parts = [`已导入 ${data?.imported?.length || 0} 个标准插件`];
      if (data?.skipped?.length) parts.push(`跳过重复 ${data.skipped.length} 个`);
      if (data?.rejected?.length) parts.push(`拒绝非法 ${data.rejected.length} 个`);
      importSuccess = parts.join(' · ');
      dialogMode = 'list';
      importCandidates = [];
      importSelected = new Set();
      importBusy = false;
      importAction = '';
      if (dialog.open) renderDialog();
      void refresh();
    } catch (error) {
      if (version !== importOpVersion || bound !== client) return;
      importBusy = false;
      importAction = '';
      if (error?.status === 401) {
        importAuthExpired = true;
        importError = AUTH_EXPIRED_MESSAGE;
      } else {
        importError = `导入失败：${error?.message || '暂时无法连接控制台主机，请检查网络后点「重新扫描」或重试。'}`;
      }
      if (dialog.open) renderDialog();
    }
  }

  function openImportView() {
    importSuccess = '';
    dialogMode = 'import';
    void scanLocalCandidates();
  }

  function renderImportView() {
    const importState = importAuthExpired
      ? 'auth-expired'
      : importError
        ? 'import-error'
        : !importBusy && !importCandidates.length
          ? 'empty-candidates'
          : 'candidate-list';
    const wrap = node('div', {
      className: 'sessions-plugin-import-view',
      attrs: { 'data-plugin-import-view': '1', 'data-import-state': importState },
    });
    const head = node('div', { className: 'sessions-plugin-dialog-head' }, [
      node('h2', { text: '一键导入本机配置' }),
      node('span', { className: 'sessions-plugin-pill good', text: '主机只读扫描' }),
    ]);
    wrap.append(
      head,
      node('p', { className: 'hint', text: '由控制台主机只读扫描 Codex / Claude Code / Antigravity 标准 MCP 配置，不改原文件，不回显明文凭据。' }),
    );
    if (importAuthExpired || importError) {
      wrap.append(node('div', {
        className: 'sessions-plugin-banner err',
        text: importAuthExpired ? AUTH_EXPIRED_MESSAGE : importError,
        attrs: { role: 'alert' },
      }));
    }

    const submit = node('button', {
      className: 'sessions-plugin-import-submit',
      attrs: { type: 'button', 'data-plugin-import-submit': '1' },
    });
    const syncSubmit = () => {
      const count = importSelected.size;
      submit.textContent = importBusy && importAction === 'import'
        ? '正在导入…'
        : `导入选中的 ${count} 个插件`;
      submit.disabled = importBusy || importAuthExpired || count === 0;
    };
    submit.addEventListener('click', () => { void importSelectedCandidates(); });

    if (importBusy && importAction === 'scan') {
      wrap.append(node('p', { className: 'hint', text: '正在只读扫描控制台主机配置…', attrs: { role: 'status' } }));
    } else if (importCandidates.length) {
      const candidateList = node('div', { className: 'sessions-plugin-import-list' });
      for (const candidate of importCandidates) {
        const selectable = !candidate.duplicate && !candidate.invalid;
        const checkbox = node('input', { attrs: { type: 'checkbox' } });
        checkbox.checked = selectable && importSelected.has(candidate.candidateKey);
        checkbox.disabled = !selectable || importBusy || importAuthExpired;
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) importSelected.add(candidate.candidateKey);
          else importSelected.delete(candidate.candidateKey);
          syncSubmit();
        });
        const notes = [String(candidate.transport || '').toUpperCase()].filter(Boolean);
        const refNames = [
          ...(Array.isArray(candidate.envRefs) ? candidate.envRefs : []),
          ...Object.values(candidate.headerRefs || {}),
        ];
        if (refNames.length) notes.push(`凭据按环境变量引用：${refNames.join(', ')}`);
        if (candidate.invalidReason) notes.push(`原因：${candidate.invalidReason}`);
        const detail = node('div', { className: 'sessions-plugin-import-detail' }, [
          node('strong', { text: `${candidate.name}（来自 ${candidate.hostLabel || candidate.host} · ${candidate.hasPanel ? '带标准面板' : '仅工具'}）` }),
          node('div', { className: 'sessions-plugin-import-meta', text: notes.join(' · ') }),
        ]);
        const pill = candidate.invalid
          ? node('span', { className: 'sessions-plugin-pill bad', text: '配置非法，已拒绝' })
          : candidate.duplicate
            ? node('span', { className: 'sessions-plugin-pill', text: '已存在，自动跳过' })
            : node('span', { className: 'sessions-plugin-pill good', text: '可导入' });
        const row = node('label', {
          className: `sessions-plugin-import-row${selectable ? '' : ' disabled'}`,
          attrs: { 'data-candidate-key': candidate.candidateKey },
        }, [
          node('div', { className: 'sessions-plugin-import-check' }, [checkbox, detail]),
          pill,
        ]);
        candidateList.append(row);
      }
      wrap.append(candidateList);
    } else if (!importError && !importAuthExpired) {
      wrap.append(node('p', {
        className: 'hint',
        text: '未在控制台主机的 Codex / Claude Code / Antigravity 配置中发现可导入的标准 MCP 服务。',
      }));
    }

    const rescan = node('button', { text: '重新扫描', attrs: { type: 'button' } });
    rescan.disabled = importBusy;
    rescan.addEventListener('click', () => { void scanLocalCandidates(); });

    const backToList = node('button', { text: '返回插件列表', attrs: { type: 'button' } });
    backToList.disabled = importBusy;
    backToList.addEventListener('click', () => {
      dialogMode = 'list';
      renderDialog();
    });

    syncSubmit();
    wrap.append(node('div', { className: 'sessions-plugin-import-actions' }, [rescan, backToList, submit]));
    dialog.replaceChildren(wrap);
  }

  function renderDialog() {
    if (dialogMode === 'import') {
      renderImportView();
      return;
    }
    const importOpen = node('button', {
      className: 'sessions-plugin-import-open',
      text: '一键导入本机配置',
      attrs: { type: 'button', 'data-plugin-import-open': '1' },
    });
    importOpen.disabled = busy;
    importOpen.addEventListener('click', () => openImportView());

    const head = node('div', { className: 'sessions-plugin-dialog-head' }, [
      node('h2', { text: '会话插件' }),
      importOpen,
    ]);
    status.textContent = listError || (busy ? '正在操作…' : '');
    status.hidden = !status.textContent;
    list.replaceChildren(...plugins.map(plugin => {
      const toggle = node('input', { attrs: { type: 'checkbox', 'aria-label': `${plugin.enabled ? '停用' : '启用'}${plugin.name}` } });
      toggle.checked = plugin.enabled;
      toggle.disabled = busy;
      toggle.addEventListener('change', () => { void update(plugin, 'enabled', { enabled: toggle.checked }); });
      const row = node('div', { className: 'sessions-plugin-row' }, [node('label', {}, [toggle, node('span', { text: plugin.name })])]);
      if (plugin.enabled) {
        const action = node('button', { text: plugin.hasPanel ? '打开面板' : '探测面板', attrs: { type: 'button' } });
        action.disabled = busy;
        action.addEventListener('click', () => {
          if (!plugin.hasPanel) { void update(plugin, 'discover', {}); return; }
          syncCatalog(plugin.id);
          dialog.close();
          selectPage('plugin');
        });
        row.append(action);
      }
      return row;
    }));
    if (!plugins.length && !listError) list.append(node('p', { className: 'hint', text: '没有已配置的插件' }));
    const children = [head];
    if (importSuccess) {
      children.push(node('div', {
        className: 'sessions-plugin-banner ok',
        text: importSuccess,
        attrs: { role: 'status', 'data-import-state': 'import-success' },
      }));
    }
    children.push(status, list, close);
    dialog.replaceChildren(...children);
  }

  function panelGuard() {
    resetPanel();
    const back = node('button', {
      className: 'sessions-plugin-guard-btn',
      text: '返回对话（草稿已保留）',
      attrs: { type: 'button' },
    });
    back.addEventListener('click', () => { selectPage('chat'); });
    const card = node('div', {
      className: 'sessions-plugin-guard',
      attrs: { role: 'status', 'data-plugin-guard': 'bridge-isolation' },
    }, [
      node('strong', { text: '当前 App 版本无法安全隔离插件面板' }),
      node('p', { text: '为防止第三方插件调用手机推送与系统通知权限，已暂停显示此插件界面。会话正常聊天与 AI 工具调用不受影响；请升级新版 NoMoTo App（或更新系统 Android System WebView）后再打开面板。' }),
      node('div', { className: 'sessions-plugin-guard-actions' }, [back]),
    ]);
    panel.append(card);
    const ctxText = panel.previousElementSibling?.querySelector?.('.sessions-context-text');
    if (ctxText) {
      queueMicrotask(() => {
        if (panel.contains(card)) ctxText.textContent = '插件 · 安全保护已生效';
      });
    }
  }

  function panelError() {
    resetPanel();
    const retry = node('button', { text: '重新连接插件', attrs: { type: 'button' } });
    retry.addEventListener('click', () => { void openPanel(true); });
    panel.append(node('p', { className: 'hint', text: '插件面板暂时不可用' }), retry);
  }

  async function openPanel(reconnect = false) {
    if (!isPluginBridgeIsolated(window)) {
      panelGuard();
      return;
    }
    resetPanel();
    const version = panelVersion;
    const plugin = selected;
    const bound = client;
    panel.append(node('p', { className: 'hint', text: '正在加载插件面板…', attrs: { role: 'status' } }));
    try {
      if (reconnect) await request(bound, 'reconnect', plugin.id, {});
      if (version !== panelVersion) return;
      const useFrame = location.origin === new URL(bound.origin).origin;
      const data = await request(bound, 'panel', plugin.id, useFrame ? { format: 'frame' } : {});
      if (version !== panelVersion) return;
      const next = node('iframe', { attrs: {
        title: plugin.name, sandbox: 'allow-scripts', referrerpolicy: 'no-referrer',
      } });
      if (useFrame) {
        if (!FRAME_PATH.test(data.frameUrl)) throw new Error('面板地址无效');
        next.src = data.frameUrl;
      } else {
        if (typeof data.html !== 'string' || !data.html) throw new Error('面板内容无效');
        next.srcdoc = data.html;
      }
      let loaded = false;
      next.addEventListener('load', () => {
        if (loaded && frame === next) panelError();
        loaded = true;
      });
      frame = next;
      panel.replaceChildren(next);
    } catch {
      if (version === panelVersion) panelError();
    }
  }

  window.addEventListener('message', async event => {
    const source = frame?.contentWindow;
    if (!source || event.source !== source || event.origin !== 'null') return;
    const msg = event.data;
    // 离开原始文档时销毁桥接，iframe 的 WindowProxy 在导航后仍可能复用。
    if (msg?.method === 'ui/panel-unloaded') { panelError(); return; }
    if (!isActive() || client !== getClient()) return;
    if (msg?.jsonrpc !== '2.0' || (typeof msg.id !== 'string' && typeof msg.id !== 'number')) return;
    const reply = payload => {
      if (frame?.contentWindow === source) source.postMessage({ jsonrpc: '2.0', id: msg.id, ...payload }, '*');
    };
    if (msg.method === 'ui/initialize') {
      reply({ result: {
        protocolVersion: '2026-01-26',
        hostInfo: { name: 'NoMoTo', version: '2.0.0' },
        hostCapabilities: { tools: { call: true } },
        hostContext: { theme: 'light', displayMode: 'inline', pluginId: selected.id },
      } });
    } else if (msg.method === 'tools/call') {
      try {
        const { result } = await request(client, 'call', selected.id, {
          name: msg.params?.name, arguments: msg.params?.arguments ?? {},
        });
        reply({ result });
      } catch {
        reply({ error: { code: -32000, message: '插件工具调用失败' } });
      }
    } else {
      reply({ error: { code: -32601, message: '沙箱桥不允许的方法' } });
    }
  });

  for (const [key, tab] of Object.entries(tabs)) tab.addEventListener('click', () => selectPage(key));
  for (const surface of [chat, pager]) {
    // 子元素的隐式触摸捕获交给当前页时，不应被识别为当前页丢失捕获。
    surface.addEventListener('lostpointercapture', event => {
      if (event.target !== surface) event.stopImmediatePropagation();
    });
    attachTabSwipe({
      surface, tabOrder: () => PAGES, getActive: () => page,
      isEnabled: () => Boolean(selected) && isActive() && !dialog.open, select: selectPage,
    });
  }
  entry.hidden = false;
  entry.addEventListener('click', () => {
    if (client !== getClient()) enter(scope);
    dialogMode = 'list';
    importSuccess = '';
    renderDialog();
    dialog.showModal();
    if (!busy) void refresh();
  });
  return {
    enter,
    back() {
      if (dialog.open) {
        if (dialogMode === 'import') {
          dialogMode = 'list';
          renderDialog();
          return true;
        }
        dialog.close();
        return true;
      }
      return page === 'plugin' && selectPage('chat');
    },
  };
}
