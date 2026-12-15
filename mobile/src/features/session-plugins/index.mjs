import { attachTabSwipe } from '../tab-swipe/index.mjs';

const PATH = '/api/mobile/session-plugins';
const FRAME_PATH = /^\/api\/session-plugins\/[a-z0-9][a-z0-9._-]{0,63}\/panel-frame\?token=[a-f0-9]{48}$/;
const PAGES = ['chat', 'plugin'];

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
  const close = node('button', { text: '关闭插件管理', attrs: { type: 'button' } });
  close.addEventListener('click', () => dialog.close());
  dialog.append(node('h2', { text: '会话插件' }), status, list, close);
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

  async function request(bound, action = '', pluginId, body) {
    const token = await bound?.tokenStore.get();
    if (!token) throw new Error('设备授权已失效');
    const url = new URL(pluginId ? `${PATH}/${encodeURIComponent(pluginId)}/${action}` : PATH, bound.origin);
    const headers = { 'accept': 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetchJson(url.href, {
      method: body === undefined ? 'GET' : 'POST', headers, redirect: 'error',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!res.ok) throw new Error('插件操作失败，请重试');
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
    } catch {
      if (version === listVersion) listError = '暂时无法读取插件列表';
    }
    if (version === listVersion && dialog.open) renderList();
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
    renderList();
    try {
      const data = await request(bound, action, plugin.id, body);
      if (version !== listVersion) return;
      plugins = plugins.map(item => item.id === plugin.id ? data.plugin : item);
      syncCatalog();
    } catch {
      if (version === listVersion) listError = '插件操作失败，请重试';
    } finally {
      if (version === listVersion) {
        busy = false;
        renderList();
      }
    }
  }

  function renderList() {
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
    renderList();
    dialog.showModal();
    if (!busy) void refresh();
  });
  return {
    enter,
    back() {
      if (dialog.open) { dialog.close(); return true; }
      return page === 'plugin' && selectPage('chat');
    },
  };
}
