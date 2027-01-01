// 会话管理 · 行业标准插件（MCP / MCP Apps）前端交互模块：
// - 插件入口按钮、跨宿主插件列表（清晰标明「带面板」/「无面板 · 仅对话调用」与启停开关）
// - 一键只读扫描导入本机 Codex / Claude Code / Antigravity MCP 配置弹窗（重复自动跳过、非法拦截、绝不回显明文凭据）
// - 严格隔离沙箱面板（<iframe sandbox="allow-scripts">，禁止 allow-same-origin 访问控制台 Cookie/DOM/密钥）
// - 白名单 postMessage 桥（ui/initialize、tools/call、ui/message、ui/notifications/size-changed）
// - 插件崩溃/超时在面板区报错并提供重试，完全不影响左侧会话流与输入框草稿。

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
}

const HOST_LABELS = Object.freeze({
  codex: 'Codex',
  claude: 'Claude Code',
  antigravity: 'Antigravity',
});

import { t, getLang, i18nTable, onLangChange } from './i18n.mjs';

const ALLOWED_BRIDGE_METHODS = new Set([
  'ui/initialize',
  'ui/notifications/initialized',
  'ui/notifications/size-changed',
  'tools/call',
  'ui/message',
]);

const AUTH_EXPIRED_MESSAGE = '设备授权已失效，请重新绑定或解锁控制台后再试'; // i18n-key: translated at use

export function initSessionPlugins({
  api,
  deviceMode = false,
  toast = () => {},
  notify = () => {},
  getSelectedSession = () => null,
  onPluginMessage = () => {},
  onMarketplaceChange = () => {},
} = {}) {
  const state = {
    plugins: [],
    loaded: false,
    listError: '',
    open: false,
    mode: 'list', // 'list' | 'panel' | 'error'
    tab: 'installed', // 'installed' | 'marketplace'
    marketplace: [],
    marketplaceLoaded: false,
    marketplaceLoading: false,
    marketplaceError: '',
    consentAccepted: false,
    settingsBusy: false,
    settingsError: '',
    proxyRestarting: false,
    activePluginId: null,
    panelData: null,
    panelError: null,
    busyId: null,
    scanCandidates: [],
    scanLoading: false,
    scanImporting: false,
    scanAuthExpired: false,
    scanError: '',
  };

  let paneEl = null;
  let iframeEl = null;
  let frameRevoked = false;
  let headerEntryBtn = null;
  let importDialog = null;
  let addDialog = null;
  let panelOpSeq = 0;
  let busyOpSeq = 0;
  let listOpSeq = 0;
  let marketplaceOpSeq = 0;
  let settingsDialog = null;

  document.addEventListener('session-plugin-marketplace', event => {
    if (event.detail?.source !== 'harmony' || !Array.isArray(event.detail.plugins)) return;
    marketplaceOpSeq++;
    state.marketplaceLoading = false;
    state.marketplace = event.detail.plugins;
    state.marketplaceLoaded = true;
    state.marketplaceError = '';
    if (state.open && state.mode === 'list') renderPane();
    syncOpenSettingsDialog();
  });

  function beginBusy(id) {
    const token = ++busyOpSeq;
    state.busyId = id;
    return token;
  }

  function endBusy(token) {
    if (token === busyOpSeq) state.busyId = null;
  }

  function clearAllBusy() {
    busyOpSeq++;
    state.busyId = null;
  }

  const enabledCount = () => state.plugins.filter(plugin => plugin.enabled).length;
  const triggerLabel = () => {
    const count = enabledCount();
    return count > 0 ? t('🔌 插件（{0}）', count) : t('🔌 插件');
  };

  function ensureHeaderEntry() {
    if (headerEntryBtn && headerEntryBtn.isConnected) {
      headerEntryBtn.textContent = triggerLabel();
      headerEntryBtn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
      return;
    }
    const heading = document.querySelector('#view-sessions .session-page-heading');
    if (!heading) return;
    let actions = heading.querySelector('.session-heading-actions');
    const newBtn = heading.querySelector('#session-new');
    if (!actions) {
      actions = el('div', 'session-heading-actions');
      if (newBtn) {
        newBtn.before(actions);
        actions.append(newBtn);
      } else {
        heading.append(actions);
      }
    }
    headerEntryBtn = el('button', 'button secondary session-plugins-entry', triggerLabel());
    headerEntryBtn.id = 'session-plugins-entry';
    headerEntryBtn.type = 'button';
    headerEntryBtn.setAttribute('aria-controls', 'session-plugin-pane');
    headerEntryBtn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    headerEntryBtn.addEventListener('click', () => {
      if (state.open && state.mode === 'list') closePane();
      else openList();
    });
    actions.prepend(headerEntryBtn);
  }

  function ensurePaneHost() {
    const workspace = document.getElementById('session-workspace');
    if (!workspace) return null;
    if (!paneEl || !paneEl.isConnected) {
      paneEl = document.getElementById('session-plugin-pane');
      if (!paneEl) {
        paneEl = el('aside', 'session-plugin-pane');
        paneEl.id = 'session-plugin-pane';
        paneEl.setAttribute('aria-label', t('会话插件与隔离沙箱面板'));
        paneEl.hidden = true;
        workspace.append(paneEl);
      }
    }
    workspace.classList.toggle('has-plugin-pane', state.open);
    paneEl.setAttribute('aria-label', t('会话插件与隔离沙箱面板'));
    paneEl.hidden = !state.open;
    return paneEl;
  }

  function syncTriggerButtons() {
    ensureHeaderEntry();
    const label = triggerLabel();
    document.querySelectorAll('#session-workspace-body .session-plugin-trigger').forEach(btn => {
      if (btn.textContent !== label) btn.textContent = label;
      btn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
      btn.setAttribute('aria-label', t('会话插件与隔离面板'));
      btn.title = deviceMode ? t('查看控制台插件、一键导入或打开面板') : t('查看已配置标准插件、一键导入或打开隔离沙箱面板');
      btn.classList.toggle('active', state.open);
    });
  }

  function attachComposerButton(card, session) {
    if (!card || !session) return;
    const tools = card.querySelector('.session-composer-tools');
    if (!tools || tools.querySelector('.session-plugin-trigger')) return;
    const btn = el('button', `button secondary session-plugin-trigger${state.open ? ' active' : ''}`, triggerLabel());
    btn.type = 'button';
    btn.dataset.pluginTrigger = session.id;
    btn.setAttribute('aria-controls', 'session-plugin-pane');
    btn.setAttribute('aria-label', t('会话插件与隔离面板'));
    btn.setAttribute('aria-expanded', state.open ? 'true' : 'false');
    btn.title = deviceMode ? t('查看控制台插件、一键导入或打开面板') : t('查看已配置标准插件、一键导入或打开隔离沙箱面板');
    btn.addEventListener('click', () => {
      if (state.open) closePane();
      else openList();
    });
    tools.prepend(btn);
  }

  function closePane() {
    panelOpSeq++;
    clearAllBusy();
    state.open = false;
    iframeEl = null;
    frameRevoked = false;
    const host = ensurePaneHost();
    if (host) host.replaceChildren();
    syncTriggerButtons();
  }

  async function loadPlugins({ silent = true } = {}) {
    const seq = ++listOpSeq;
    try {
      const data = await api('/api/session-plugins');
      if (seq !== listOpSeq) return state.plugins;
      state.plugins = Array.isArray(data?.plugins) ? data.plugins : [];
      state.loaded = true;
      state.listError = '';
    } catch (error) {
      if (seq !== listOpSeq) return state.plugins;
      state.listError = deviceMode && error?.status === 401 ? t(AUTH_EXPIRED_MESSAGE) : error.message;
      if (!silent && !deviceMode) notify(t('读取插件列表失败：{0}', error.message));
    }
    syncTriggerButtons();
    if (state.open && state.mode === 'list') renderPane();
    return state.plugins;
  }

  async function openList() {
    panelOpSeq++;
    clearAllBusy();
    state.open = true;
    state.mode = 'list';
    state.panelError = null;
    iframeEl = null;
    frameRevoked = false;
    renderPane();
    syncTriggerButtons();
    await loadPlugins({ silent: false });
    void loadMarketplace({ silent: true });
    if (state.open && state.mode === 'list') renderPane();
  }

  function buildTabBar() {
    const tabs = el('div', 'session-plugin-tabs');
    tabs.setAttribute('role', 'tablist');
    tabs.setAttribute('aria-label', t('插件页签'));
    const items = [
      { key: 'installed', label: '已安装' }, // i18n-key
      { key: 'marketplace', label: '插件市场' }, // i18n-key
    ];
    for (const item of items) {
      const btn = el('button', 'session-plugin-tab', t(item.label));
      btn.type = 'button';
      btn.dataset.pluginTab = item.key;
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', state.tab === item.key ? 'true' : 'false');
      if (state.tab === item.key) btn.classList.add('active');
      btn.addEventListener('click', () => selectTab(item.key));
      tabs.append(btn);
    }
    return tabs;
  }

  function selectTab(key) {
    if (state.tab === key) return;
    state.tab = key;
    if (key === 'marketplace' && !state.marketplaceLoaded && !state.marketplaceLoading) {
      void loadMarketplace({ silent: false });
    }
    renderPane();
  }

  const BILLION_CONTEXT_DISCLOSURES = i18nTable([
    '本机明文缓存：完整对话仅在主机本机明文缓存，不上传至 NoMoTo 云端或第三方；配置以 0600 权限原子写入。',
    '隔离安装与更新控制：原样装入 NoMoTo 专用隔离目录，不修改全局 PATH、不覆盖本机已有 bili 等命令，并强制关闭上游自动更新。',
    '缓存复用说明：触发压缩会打断一次上游缓存复用，短会话未必省额度（主要面向长会话自动减压）。',
    '故障兜底：本机压缩代理异常或不可达时自动回退直连，不阻塞会话与后台任务。',
  ]);

  function consentCheckbox() {
    const wrap = el('div', 'plugin-consent-box');
    const list = el('ul', 'plugin-consent-list');
    for (const itemText of BILLION_CONTEXT_DISCLOSURES) {
      const li = el('li', '', itemText);
      li.dataset.pluginConsentItem = '1';
      list.append(li);
    }
    const label = el('label', 'plugin-consent');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.pluginConsent = '1';
    box.checked = state.consentAccepted;
    box.addEventListener('change', () => {
      state.consentAccepted = box.checked;
      renderPane();
    });
    label.append(
      box,
      el('span', '', t('我已阅读并知晓以上四项隐私与风险告知，同意在专用隔离目录安装并启用 billion-context。')),
    );
    wrap.append(list, label);
    return wrap;
  }

  function toggleSwitchRow(settingKey, labelText, hintText, checked, onToggle) {
    const row = el('label', 'plugin-switch-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.dataset.pluginSetting = settingKey;
    box.checked = Boolean(checked);
    box.disabled = state.settingsBusy;
    box.addEventListener('change', () => onToggle(box.checked));
    const text = el('div', 'plugin-switch-text');
    text.append(el('strong', '', labelText));
    if (hintText) text.append(el('span', 'plugin-row-meta', hintText));
    row.append(box, text);
    return row;
  }

  function buildMarketplaceList() {
    const list = el('div', 'plugin-list plugin-marketplace-list');
    if (state.marketplaceLoading && !state.marketplace.length) {
      list.append(el('p', 'plugin-empty', t('正在读取官方插件市场…')));
      return list;
    }
    if (state.marketplaceError && !state.marketplace.length) {
      const box = el('div', 'plugin-empty');
      box.append(el('p', 'subtle', t('无法读取插件市场：{0}', state.marketplaceError)));
      const retry = el('button', 'button secondary plugin-btn-sm', t('重试'));
      retry.type = 'button';
      retry.addEventListener('click', () => loadMarketplace({ silent: false }));
      box.append(retry);
      list.append(box);
      return list;
    }
    for (const entry of state.marketplace) {
      if (entry?.id === BILLION_CONTEXT_ID) list.append(buildBillionContextMarketCard(entry));
      else list.append(buildGenericMarketRow(entry));
    }
    if (!state.marketplace.length) {
      list.append(el('p', 'plugin-empty', t('官方插件市场暂无可安装条目。')));
    }
    return list;
  }

  function buildGenericMarketRow(entry) {
    const row = el('div', 'plugin-row');
    if (entry?.id) row.dataset.pluginMarketplaceId = entry.id;
    const isNotebooklm = entry?.id === 'notebooklm';
    const installed = isNotebooklm && state.loaded
      ? state.plugins.some(p => p.id === 'notebooklm')
      : Boolean(entry?.installed);
    const info = el('div', 'plugin-row-info');
    const title = el('div', 'plugin-row-title');
    title.append(el('strong', '', entry?.name || entry?.id || t('未命名插件')));
    title.append(el('span', 'status', installed ? t('已安装') : entry?.kind === 'runtime-proxy' ? t('运行时代理') : t('官方内置')));
    info.append(title);
    if (entry?.description) info.append(el('p', 'plugin-row-desc', entry.description));
    if (isNotebooklm && deviceMode) {
      info.append(el('p', 'plugin-row-meta', t('首次登录需在电脑端完成')));
    }
    row.append(info);
    const controls = el('div', 'plugin-row-controls');
    if (isNotebooklm) {
      if (installed) {
        const openBtn = el('button', 'button secondary plugin-btn-sm', t('打开面板'));
        openBtn.type = 'button';
        openBtn.addEventListener('click', () => openSandboxPanel('notebooklm'));
        controls.append(openBtn);
      } else {
        const addBtn = el('button', 'button primary plugin-btn-sm', state.busyId === 'notebooklm-builtin' ? t('添加中…') : t('添加并配置'));
        addBtn.type = 'button';
        addBtn.dataset.pluginBuiltinAdd = 'notebooklm';
        addBtn.disabled = Boolean(state.busyId) || deviceMode;
        if (deviceMode) addBtn.title = t('首次登录需在电脑端完成');
        addBtn.addEventListener('click', () => addBuiltinNotebooklm());
        controls.append(addBtn);
      }
    } else {
      const btn = el('button', 'button secondary plugin-btn-sm', installed ? t('已安装') : t('安装'));
      btn.type = 'button';
      btn.disabled = true;
      controls.append(btn);
    }
    row.append(controls);
    return row;
  }

  function buildBillionContextMarketCard(entry) {
    const installed = Boolean(entry?.installed);
    const enabled = Boolean(entry?.enabled);
    const row = el('div', 'plugin-row plugin-market-card');
    row.dataset.pluginBillionContext = '1';
    row.dataset.installed = installed ? '1' : '0';
    if (installed) row.dataset.state = enabled ? 'installed-enabled' : 'installed-disabled';

    const info = el('div', 'plugin-row-info');
    const title = el('div', 'plugin-row-title');
    title.append(el('strong', '', entry?.name || 'billion-context'));
    title.append(el('span', 'status', installed ? (enabled ? t('已安装 · 已启用') : t('已安装 · 已停用')) : t('官方推荐')));
    info.append(title);
    info.append(el('p', 'plugin-row-desc', entry?.description || t('billion-context 上下文压缩：在本机隔离目录运行压缩代理，长会话自动折叠历史，降低 token 消耗。')));
    const hosts = Array.isArray(entry?.supportedHosts) && entry.supportedHosts.length
      ? entry.supportedHosts.map(host => HOST_LABELS[host] || host).join(' / ')
      : MARKETPLACE_PROXY_HOSTS.map(host => HOST_LABELS[host]).join(' / ');
    info.append(el('p', 'plugin-row-meta', t('支持宿主：{0}', hosts)));
    if (!installed) info.append(consentCheckbox());
    row.append(info);

    const controls = el('div', 'plugin-row-controls');
    if (!installed) {
      const installBtn = el('button', 'button primary plugin-btn-sm', t('安装并启动代理'));
      installBtn.type = 'button';
      installBtn.dataset.pluginMarketplaceInstall = '1';
      installBtn.disabled = !state.consentAccepted || state.settingsBusy;
      installBtn.addEventListener('click', () => installBillionContext());
      controls.append(installBtn);
    } else {
      const settingsBtn = el('button', 'button secondary plugin-btn-sm', t('设置'));
      settingsBtn.type = 'button';
      settingsBtn.dataset.pluginBillionContextSettings = '1';
      settingsBtn.addEventListener('click', () => openBillionContextSettings());
      controls.append(settingsBtn);
      const toggleBtn = el('button', 'button secondary plugin-btn-sm', enabled ? t('停用') : t('启用'));
      toggleBtn.type = 'button';
      toggleBtn.dataset.pluginBillionContextToggle = '1';
      toggleBtn.disabled = state.settingsBusy;
      toggleBtn.addEventListener('click', () => patchBillionContextSettings({ enabled: !enabled }));
      controls.append(toggleBtn);
    }
    row.append(controls);
    return row;
  }

  function isProxyHealthy(health) {
    return Boolean(health && (health.status === 'healthy' || health.ok === true));
  }

  function isProxyDegraded(health, enabled) {
    if (!health) return false;
    if (health.status === 'degraded' || health.ok === false) return true;
    return Boolean(enabled && health.status === 'stopped');
  }

  function proxyHealthText(entry) {
    const health = entry?.proxyHealth;
    if (!health) return t('未探测');
    const reason = health.reason || health.message || '';
    if (isProxyHealthy(health)) {
      return typeof health.latencyMs === 'number' ? t('健康（延迟 {0}ms）', health.latencyMs) : t('健康（运行中）');
    }
    if (health.status === 'degraded' || health.ok === false) {
      return reason ? t('代理异常·已自动跳过直连（{0}）', reason) : t('代理异常·已自动跳过直连');
    }
    if (health.status === 'stopped') {
      return reason ? t('已停止（{0}）', reason) : t('已停止');
    }
    return reason || String(health.status || t('未知'));
  }

  function syncOpenSettingsDialog() {
    if (!settingsDialog || !settingsDialog.open) return;
    const entry = billionContextEntry();
    if (!entry?.installed) {
      settingsDialog.close();
      return;
    }
    renderSettingsDialog(entry);
  }

  function openBillionContextSettings() {
    const entry = billionContextEntry();
    if (!entry?.installed) {
      notify(t('billion-context 尚未安装'));
      return;
    }
    ensureSettingsDialog();
    renderSettingsDialog(entry);
  }

  function renderSettingsDialog(entry) {
    const dialog = ensureSettingsDialog();
    const enabled = Boolean(entry.enabled);
    const degraded = isProxyDegraded(entry?.proxyHealth, enabled);
    const heading = el('div', 'dialog-heading');
    const headingText = el('div');
    const title = el('h2', '', t('billion-context 设置'));
    title.id = 'billion-context-settings-title';
    headingText.append(el('p', 'eyebrow', 'BILLION-CONTEXT RUNTIME PROXY'), title);
    heading.append(headingText, el('span', 'status', enabled ? t('压缩代理已启用') : t('压缩代理已停用')));
    const closeX = el('button', 'icon-button', '×');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', getLang() === 'en' ? 'Close' : t('关闭'));
    closeX.addEventListener('click', () => dialog.close());
    heading.append(closeX);

    const body = el('div', 'plugin-settings-body');
    body.dataset.pluginSettingsPanel = '1';

    const hostsLine = el('p', 'plugin-row-meta', t('接线宿主状态：{0}；未支持宿主自动直连原生 /compact。', (Array.isArray(entry.supportedHosts) && entry.supportedHosts.length ? entry.supportedHosts : MARKETPLACE_PROXY_HOSTS).map(host => HOST_LABELS[host] || host).join(' / ')));
    body.append(hostsLine);
    body.append(el('p', 'plugin-row-meta', t('压缩代理：{0}', proxyHealthText(entry))));

    if (degraded) {
      const warn = el('div', 'dialog-conflict');
      warn.setAttribute('role', 'alert');
      const reason = entry.proxyHealth?.reason || entry.proxyHealth?.message || '';
      warn.append(el('p', '', t('代理异常·已自动跳过直连，长会话将暂时走原生 /compact。{0}', reason)));
      const actions = el('div', 'dialog-conflict-actions');
      const restartBtn = el('button', 'button primary plugin-btn-sm', state.proxyRestarting ? t('正在重启…') : t('重启本地代理'));
      restartBtn.type = 'button';
      restartBtn.dataset.pluginRestartProxy = '1';
      restartBtn.disabled = state.proxyRestarting || state.settingsBusy;
      restartBtn.addEventListener('click', () => restartBillionContextProxy());
      actions.append(restartBtn);
      warn.append(actions);
      body.append(warn);
    }

    body.append(toggleSwitchRow('enabled', t('总开关'), t('关闭后立即停止代理或切为直连'), enabled, next => patchBillionContextSettings({ enabled: next })));
    body.append(toggleSwitchRow('applyToUserSessions', t('手动对话生效'), t('在当前普通/设计会话的手动压缩中生效'), entry?.applyToUserSessions, next => patchBillionContextSettings({ applyToUserSessions: next })));
    body.append(toggleSwitchRow('applyToBackgroundTasks', t('后台任务生效'), t('对后台/调度任务同样应用压缩'), entry?.applyToBackgroundTasks, next => patchBillionContextSettings({ applyToBackgroundTasks: next })));

    if (state.settingsError) {
      const err = el('div', 'dialog-error', state.settingsError);
      err.setAttribute('role', 'alert');
      body.append(err);
    }

    const stats = entry?.stats;
    if (stats) {
      body.append(el('p', 'plugin-row-meta', t('本机统计：已压缩 {0} 个会话，节省约 {1} tokens', stats.compactedSessions ?? 0, stats.savedTokens ?? 0)));
    }

    const footer = el('div', 'plugin-settings-actions');
    if (!degraded) {
      const restartBtn = el('button', 'button secondary plugin-btn-sm', state.proxyRestarting ? t('正在重启…') : t('重启本地代理'));
      restartBtn.type = 'button';
      restartBtn.dataset.pluginRestartProxy = '1';
      restartBtn.disabled = state.proxyRestarting || state.settingsBusy;
      restartBtn.addEventListener('click', () => restartBillionContextProxy());
      footer.append(restartBtn);
    }
    const uninstallBtn = el('button', 'button secondary plugin-btn-sm', t('卸载'));
    uninstallBtn.type = 'button';
    uninstallBtn.dataset.pluginUninstall = '1';
    uninstallBtn.disabled = state.settingsBusy;
    uninstallBtn.addEventListener('click', () => {
      dialog.close();
      void uninstallBillionContext();
    });
    footer.append(uninstallBtn);
    body.append(footer);

    dialog.replaceChildren(heading, body);
    if (!dialog.open) dialog.showModal();
  }

  function ensureSettingsDialog() {
    if (settingsDialog && settingsDialog.isConnected) return settingsDialog;
    settingsDialog = el('dialog', 'new-session-dialog billion-context-settings-dialog');
    settingsDialog.id = 'billion-context-settings';
    settingsDialog.dataset.pluginState = 'billion-context-settings';
    settingsDialog.setAttribute('aria-labelledby', 'billion-context-settings-title');
    document.body.append(settingsDialog);
    return settingsDialog;
  }

  // ---------- 插件市场（marketplace）与 billion-context 运行时代理 ----------
  const BILLION_CONTEXT_ID = 'billion-context';
  const MARKETPLACE_PROXY_HOSTS = ['codex', 'claude', 'antigravity'];

  const billionContextEntry = () => state.marketplace.find(item => item?.id === BILLION_CONTEXT_ID) || null;

  function notifyMarketplaceChange() {
    try {
      onMarketplaceChange(billionContextEntry());
    } catch { /* 调用方回调异常不影响抽屉渲染 */ }
  }

  async function loadMarketplace({ silent = true } = {}) {
    state.marketplaceLoading = true;
    const seq = ++marketplaceOpSeq;
    try {
      const data = await api('/api/session-plugins/marketplace');
      if (seq !== marketplaceOpSeq) return state.marketplace;
      state.marketplace = Array.isArray(data?.plugins)
        ? data.plugins
        : (Array.isArray(data?.marketplace) ? data.marketplace : []);
      state.marketplaceLoaded = true;
      state.marketplaceError = '';
      document.dispatchEvent(new CustomEvent('session-plugin-marketplace', {
        detail: { source: 'installed', plugins: state.marketplace },
      }));
    } catch (error) {
      if (seq !== marketplaceOpSeq) return state.marketplace;
      state.marketplaceError = error?.message || t('读取插件市场失败');
      if (!silent) notify(t('读取插件市场失败：{0}', state.marketplaceError));
    } finally {
      if (seq === marketplaceOpSeq) state.marketplaceLoading = false;
    }
    if (state.open && state.mode === 'list') renderPane();
    syncOpenSettingsDialog();
    return state.marketplace;
  }

  async function installBillionContext() {
    if (!state.consentAccepted) {
      notify(t('首次安装 billion-context 前必须先勾选隐私确认'));
      return;
    }
    state.settingsBusy = true;
    state.settingsError = '';
    renderPane();
    try {
      await api('/api/session-plugins/billion-context/install', {
        method: 'POST',
        body: JSON.stringify({ consentAccepted: true }),
      });
      toast(t('已安装 billion-context 上下文压缩（默认开启，代理已启动）'));
      notifyMarketplaceChange();
      await Promise.all([loadMarketplace({ silent: false }), loadPlugins({ silent: false })]);
    } catch (error) {
      state.settingsError = error?.message || t('安装失败');
      notify(t('安装 billion-context 失败：{0}', state.settingsError));
    } finally {
      state.settingsBusy = false;
      renderPane();
    }
  }

  async function patchBillionContextSettings(patch) {
    const entry = billionContextEntry();
    if (!entry?.installed) {
      notify(t('billion-context 尚未安装，无法修改设置'));
      return;
    }
    state.settingsBusy = true;
    state.settingsError = '';
    renderPane();
    try {
      const res = await api('/api/session-plugins/billion-context/settings', {
        method: 'PUT',
        body: JSON.stringify(patch),
      });
      const updated = res?.plugin || (res?.id === BILLION_CONTEXT_ID ? res : null);
      if (updated) {
        state.marketplace = state.marketplace.map(item => (item?.id === BILLION_CONTEXT_ID ? { ...item, ...updated } : item));
      }
      await loadMarketplace({ silent: true });
      await loadPlugins({ silent: true });
      notifyMarketplaceChange();
    } catch (error) {
      state.settingsError = error?.message || t('更新设置失败');
      notify(t('更新 billion-context 设置失败：{0}', state.settingsError));
    } finally {
      state.settingsBusy = false;
      renderPane();
      syncOpenSettingsDialog();
    }
  }

  async function restartBillionContextProxy() {
    state.proxyRestarting = true;
    state.settingsError = '';
    renderPane();
    syncOpenSettingsDialog();
    try {
      const res = await api('/api/session-plugins/billion-context/restart', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      const health = res?.proxyHealth || res?.plugin?.proxyHealth || null;
      if (isProxyHealthy(health)) toast(t('压缩代理已重启并通过健康检查'));
      else toast(t('压缩代理已重启，但健康检查仍未通过，请查看设置面板'));
      if (res?.plugin || health) {
        state.marketplace = state.marketplace.map(item => (item?.id === BILLION_CONTEXT_ID
          ? { ...item, ...(res?.plugin || {}), ...(health ? { proxyHealth: health } : {}) }
          : item));
      }
      notifyMarketplaceChange();
      await loadMarketplace({ silent: true });
      await loadPlugins({ silent: true });
    } catch (error) {
      state.settingsError = error?.message || t('重启代理失败');
      notify(t('重启压缩代理失败：{0}', state.settingsError));
    } finally {
      state.proxyRestarting = false;
      renderPane();
      syncOpenSettingsDialog();
    }
  }

  async function uninstallBillionContext() {
    if (!confirm(t('确定卸载 billion-context？将停止本机压缩代理并清理接线配置，会话历史不受影响。'))) return;
    state.settingsBusy = true;
    state.settingsError = '';
    renderPane();
    try {
      await api('/api/session-plugins/billion-context', { method: 'DELETE', body: JSON.stringify({}) });
      toast(t('已卸载 billion-context，相关会话回退为原生 /compact 直连'));
      state.consentAccepted = false;
      notifyMarketplaceChange();
      await Promise.all([loadMarketplace({ silent: false }), loadPlugins({ silent: false })]);
    } catch (error) {
      state.settingsError = error?.message || t('卸载失败');
      notify(t('卸载 billion-context 失败：{0}', state.settingsError));
    } finally {
      state.settingsBusy = false;
      renderPane();
      syncOpenSettingsDialog();
    }
  }

  async function togglePlugin(id, enabled) {
    const busyToken = beginBusy(id);
    renderPane();
    try {
      const res = await api(`/api/session-plugins/${encodeURIComponent(id)}`, {
        method: 'PUT',
        body: JSON.stringify({ enabled: Boolean(enabled) }),
      });
      const updated = res.plugin;
      state.plugins = state.plugins.map(item => (item.id === id ? updated : item));
      toast(updated.enabled ? t('已启用插件「{0}」（新建会话自动注入）', updated.name) : t('已停用插件「{0}」', updated.name));
      if (!updated.enabled && state.activePluginId === id && state.mode === 'panel') {
        panelOpSeq++;
        state.mode = 'list';
        state.panelData = null;
        iframeEl = null;
        frameRevoked = false;
      }
    } catch (error) {
      notify(t('切换插件状态失败：{0}', error.message));
    } finally {
      endBusy(busyToken);
      syncTriggerButtons();
      renderPane();
    }
  }

  async function discoverPlugin(id) {
    const busyToken = beginBusy(id);
    renderPane();
    try {
      const res = await api(`/api/session-plugins/${encodeURIComponent(id)}/discover`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (res.plugin) {
        state.plugins = state.plugins.map(item => (item.id === id ? res.plugin : item));
      }
      toast(res.plugin?.hasPanel
        ? t('已发现 {0} 个工具（带 MCP Apps 面板）', res.tools?.length || 0)
        : t('已发现 {0} 个工具（无面板 · 仅对话调用）', res.tools?.length || 0));
    } catch (error) {
      notify(t('探测插件失败：{0}', error.message));
    } finally {
      endBusy(busyToken);
      syncTriggerButtons();
      renderPane();
    }
  }

  async function removePlugin(id) {
    const plugin = state.plugins.find(item => item.id === id);
    if (!plugin) return;
    if (!confirm(t('确定删除插件「{0}」？不会修改原宿主配置文件。', plugin.name))) return;
    const busyToken = beginBusy(id);
    renderPane();
    try {
      await api(`/api/session-plugins/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        body: JSON.stringify({}),
      });
      state.plugins = state.plugins.filter(item => item.id !== id);
      if (state.activePluginId === id) {
        panelOpSeq++;
        state.activePluginId = null;
        state.panelData = null;
        state.panelError = null;
        state.mode = 'list';
        iframeEl = null;
        frameRevoked = false;
      }
      toast(t('已删除插件「{0}」', plugin.name));
    } catch (error) {
      notify(t('删除插件失败：{0}', error.message));
    } finally {
      endBusy(busyToken);
      syncTriggerButtons();
      renderPane();
    }
  }

  async function openSandboxPanel(id) {
    const seq = ++panelOpSeq;
    const busyToken = beginBusy(id);
    const plugin = state.plugins.find(item => item.id === id);
    state.open = true;
    state.activePluginId = id;
    state.panelError = null;
    syncTriggerButtons();
    renderPane();
    try {
      const data = await api(`/api/session-plugins/${encodeURIComponent(id)}/panel`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (seq !== panelOpSeq || !state.open || state.activePluginId !== id) return false;
      if (data.plugin) {
        state.plugins = state.plugins.map(item => (item.id === id ? data.plugin : item));
      }
      state.panelData = data;
      state.mode = 'panel';
      frameRevoked = false;
      return true;
    } catch (error) {
      if (seq !== panelOpSeq || !state.open || state.activePluginId !== id) return false;
      state.panelData = null;
      iframeEl = null;
      frameRevoked = false;
      state.mode = 'error';
      state.panelError = {
        pluginId: id,
        pluginName: plugin?.name || id,
        message: error.message || t('插件面板加载失败'),
        code: error.code || 'PLUGIN_ERROR',
      };
      return false;
    } finally {
      endBusy(busyToken);
      if (seq === panelOpSeq) {
        syncTriggerButtons();
        renderPane();
      }
    }
  }

  async function retryPlugin(id) {
    if (deviceMode) return openSandboxPanel(id);
    const seq = ++panelOpSeq;
    const busyToken = beginBusy(id);
    const plugin = state.plugins.find(item => item.id === id);
    renderPane();
    try {
      const reconnected = await api(`/api/session-plugins/${encodeURIComponent(id)}/reconnect`, {
        method: 'POST',
        body: JSON.stringify({}),
      });
      if (seq !== panelOpSeq || !state.open) {
        endBusy(busyToken);
        return;
      }
      if (reconnected.plugin) {
        state.plugins = state.plugins.map(item => (item.id === id ? reconnected.plugin : item));
      }
      const opened = await openSandboxPanel(id);
      if (opened) toast(t('插件「{0}」已重新连接', plugin?.name || id));
    } catch (error) {
      endBusy(busyToken);
      if (seq !== panelOpSeq || !state.open) return;
      state.mode = 'error';
      state.panelError = {
        pluginId: id,
        pluginName: plugin?.name || id,
        message: error.message || t('重新连接插件失败'),
        code: error.code || 'PLUGIN_RECONNECT_FAILED',
      };
      renderPane();
    }
  }

  // ---------- 严格白名单 postMessage 沙箱桥 ----------
  function postToFrame(payload) {
    if (!iframeEl || !iframeEl.contentWindow) return;
    // 沙箱 iframe 无 allow-same-origin，origin 为 opaque "null"，只能使用 "*" 定向发送到已验证的 contentWindow。
    iframeEl.contentWindow.postMessage(payload, '*');
  }

  async function handleSandboxMessage(event) {
    if (frameRevoked || !iframeEl || !iframeEl.contentWindow || event.source !== iframeEl.contentWindow) return;
    // 强制确认消息来自不透明沙箱源（禁止同源 iframe 混用）
    if (event.origin !== 'null') return;
    const msg = event.data;
    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return;
    const { id, method, params } = msg;
    const validId = typeof id === 'string' || typeof id === 'number' ? id : undefined;

    if (!ALLOWED_BRIDGE_METHODS.has(method)) {
      if (validId !== undefined) {
        postToFrame({ jsonrpc: '2.0', id: validId, error: { code: -32601, message: '沙箱桥不允许的方法' } }); // i18n-ignore: protocol error response
      }
      return;
    }

    if (method === 'ui/initialize') {
      const selected = getSelectedSession();
      if (validId !== undefined) {
        postToFrame({
          jsonrpc: '2.0',
          id: validId,
          result: {
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'NoMoTo', version: '2.0.0' },
            hostCapabilities: { tools: { call: true }, message: { send: true } },
            hostContext: {
              theme: 'light',
              displayMode: 'inline',
              pluginId: state.activePluginId,
              sessionId: selected?.id || null,
            },
          },
        });
      }
      return;
    }

    if (method === 'ui/notifications/initialized') return;

    if (method === 'ui/notifications/size-changed') {
      const nextHeight = Number(params?.height);
      if (Number.isFinite(nextHeight) && iframeEl) {
        const clamped = Math.max(240, Math.min(960, Math.round(nextHeight)));
        iframeEl.style.height = `${clamped}px`;
      }
      return;
    }

    if (method === 'ui/message') {
      const rawText = typeof params?.text === 'string'
        ? params.text
        : Array.isArray(params?.content)
          ? params.content.filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n')
          : '';
      const text = rawText.trim().slice(0, 4000);
      let accepted = false;
      if (text) {
        accepted = onPluginMessage(text) !== false;
        toast(accepted ? t('已将插件选中结果填入当前会话输入框') : t('当前没有可写入的活动会话，请先选择一个会话'));
      }
      if (validId !== undefined) postToFrame({ jsonrpc: '2.0', id: validId, result: { accepted } });
      return;
    }

    if (method === 'tools/call') {
      const pluginId = state.activePluginId;
      const sourceFrame = iframeEl;
      if (!pluginId || !sourceFrame) return;
      try {
        const safeArgs = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
          ? params.arguments : {};
        const res = await api(`/api/session-plugins/${encodeURIComponent(pluginId)}/call`, {
          method: 'POST',
          body: JSON.stringify({
            name: String(params?.name || ''),
            arguments: safeArgs,
          }),
        });
        // 若异步调用期间面板已关闭或已切换插件，丢弃过期回执，绝不跨插件投递。
        if (iframeEl !== sourceFrame || !state.open || state.activePluginId !== pluginId) return;
        if (validId !== undefined) postToFrame({ jsonrpc: '2.0', id: validId, result: res.result });
      } catch (error) {
        if (iframeEl !== sourceFrame || !state.open || state.activePluginId !== pluginId) return;
        if (validId !== undefined) {
          postToFrame({ jsonrpc: '2.0', id: validId, error: { code: -32000, message: error.message || '工具调用失败' } }); // i18n-ignore: protocol error response
        }
        if ((error.status || 0) >= 500) {
          const plugin = state.plugins.find(item => item.id === pluginId);
          iframeEl = null;
          state.panelData = null;
          state.mode = 'error';
          state.panelError = {
            pluginId,
            pluginName: plugin?.name || pluginId,
            message: error.message || t('插件连接中断'),
            code: error.code || 'PLUGIN_CRASHED',
          };
          renderPane();
        }
      }
    }
  }

  window.addEventListener('message', handleSandboxMessage);

  // ---------- 渲染右侧面板（列表 / 隔离沙箱面板 / 故障重试） ----------
  async function addBuiltinNotebooklm() {
    if (state.busyId) return;
    const busyToken = beginBusy('notebooklm-builtin');
    renderPane();
    try {
      await api('/api/session-plugins', {
        method: 'POST',
        body: JSON.stringify({ builtin: 'notebooklm' }),
      });
      state.tab = 'installed';
      await loadPlugins({ silent: true });
      void loadMarketplace({ silent: true });
      toast(t('已添加内置插件「NotebookLM 研究助手」，请先完成风险同意与本机登录'));
      endBusy(busyToken);
      await openSandboxPanel('notebooklm');
      return;
    } catch (error) {
      notify(t('添加内置插件失败：{0}', error.message));
    } finally {
      endBusy(busyToken);
      renderPane();
    }
  }

  function renderPluginRow(plugin) {
    const row = el('div', 'plugin-row');
    row.dataset.pluginId = plugin.id;

    const info = el('div', 'plugin-row-info');
    const nameLine = el('div', 'plugin-row-title');
    nameLine.append(
      el('strong', '', plugin.name),
      el('span', plugin.hasPanel ? 'status good' : 'status', plugin.hasPanel ? t('带面板') : t('无面板 · 仅对话调用')),
    );
    const sourceText = plugin.id === 'notebooklm'
      ? t('内置插件')
      : plugin.source?.kind === 'imported' && plugin.source?.host
        ? t('导入自 {0}', HOST_LABELS[plugin.source.host] || plugin.source.host)
        : t('手动配置');
    const metaParts = deviceMode ? [] : [plugin.transport.toUpperCase(), sourceText];
    if (plugin.toolsCount !== null && plugin.toolsCount !== undefined) metaParts.push(t('{0} 个工具', plugin.toolsCount));
    const refNames = [
      ...(plugin.envRefs || []),
      ...Object.values(plugin.headerRefs || {}),
    ];
    if (refNames.length) metaParts.push(t('凭据引用：{0}（不回显明文）', refNames.join(', ')));
    const desc = plugin.description || (plugin.hasPanel ? t('可在会话右侧打开隔离沙箱交互面板') : t('会话里的 AI 可直接调用工具，无可视化界面'));
    info.append(nameLine, el('div', 'plugin-row-desc', desc));
    if (metaParts.length) info.append(el('div', 'plugin-row-meta', metaParts.join(' · ')));

    const controls = el('div', 'plugin-row-controls');
    if (!deviceMode) {
      const toggleBtn = el('button', `button secondary plugin-btn-sm plugin-toggle${plugin.enabled ? ' on' : ''}`, plugin.enabled ? t('已启用') : t('已停用'));
      toggleBtn.type = 'button';
      toggleBtn.setAttribute('role', 'switch');
      toggleBtn.setAttribute('aria-checked', plugin.enabled ? 'true' : 'false');
      toggleBtn.setAttribute('aria-label', t('{0} 启用开关', plugin.name));
      toggleBtn.dataset.pluginToggle = plugin.id;
      toggleBtn.disabled = state.busyId === plugin.id;
      toggleBtn.addEventListener('click', () => togglePlugin(plugin.id, !plugin.enabled));
      controls.append(toggleBtn);
    }

    if (plugin.hasPanel) {
      const openBtn = el('button', 'button primary plugin-btn-sm', state.busyId === plugin.id ? t('加载中…') : t('打开面板'));
      openBtn.type = 'button';
      openBtn.dataset.pluginOpen = plugin.id;
      openBtn.disabled = !plugin.enabled || state.busyId === plugin.id;
      openBtn.addEventListener('click', () => openSandboxPanel(plugin.id));
      controls.append(openBtn);
    }

    if (!deviceMode) {
      const discoverBtn = el('button', 'button secondary plugin-btn-sm', t('检测'));
      discoverBtn.type = 'button';
      discoverBtn.dataset.pluginDiscover = plugin.id;
      discoverBtn.disabled = state.busyId === plugin.id;
      discoverBtn.addEventListener('click', () => discoverPlugin(plugin.id));

      const delBtn = el('button', 'button danger plugin-btn-sm', t('删除'));
      delBtn.type = 'button';
      delBtn.dataset.pluginRemove = plugin.id;
      delBtn.disabled = state.busyId === plugin.id;
      delBtn.addEventListener('click', () => removePlugin(plugin.id));
      controls.append(discoverBtn, delBtn);
    }

    row.append(info, controls);
    return row;
  }

  function renderPane() {
    const host = ensurePaneHost();
    if (!host || !state.open) return;

    if (state.mode === 'panel' && state.panelData) {
      const plugin = state.panelData.plugin || state.plugins.find(item => item.id === state.activePluginId) || { id: state.activePluginId, name: state.activePluginId };
      // 同一一次性票据对应的活动沙箱 iframe 不重建（避免点击刷新时在等待新票据期间把旧过期 URL 重新加载成 404）。
      if (host.dataset.pluginState === 'panel-open' && iframeEl && iframeEl.isConnected && iframeEl.dataset.frameUrl === state.panelData.frameUrl) {
        const title = host.querySelector('.plugin-pane-title strong');
        if (title) title.textContent = t('面板 · {0}（MCP Apps）', plugin.name);
        const list = host.querySelector('[data-plugin-list]');
        if (list) list.textContent = t('列表');
        const close = host.querySelector('[data-plugin-close]');
        if (close) close.textContent = t('收起');
        const labels = host.querySelectorAll('.plugin-sandbox-bar span');
        if (labels[0]) labels[0].textContent = t('🔒 隔离沙箱面板 · 无法读取控制台密钥');
        if (labels[1]) labels[1].textContent = t('行业标准 MCP Apps');
        iframeEl.title = t('插件隔离沙箱面板 · {0}', plugin.name);
        const existingReload = host.querySelector('[data-plugin-reload]');
        if (existingReload) {
          existingReload.disabled = state.busyId === plugin.id;
          existingReload.textContent = state.busyId === plugin.id ? t('刷新中…') : t('刷新');
        }
        return;
      }
      host.dataset.pluginState = 'panel-open';
      const head = el('div', 'plugin-pane-head');
      const titleBox = el('div', 'plugin-pane-title');
      titleBox.append(el('strong', '', t('面板 · {0}（MCP Apps）', plugin.name)));
      const headActions = el('div', 'plugin-pane-actions');
      const listBtn = el('button', 'button secondary plugin-btn-sm', t('列表'));
      listBtn.dataset.pluginList = '1';
      listBtn.type = 'button';
      listBtn.addEventListener('click', () => openList());
      const reloadBtn = el('button', 'button secondary plugin-btn-sm', state.busyId === plugin.id ? t('刷新中…') : t('刷新'));
      reloadBtn.type = 'button';
      reloadBtn.dataset.pluginReload = plugin.id;
      reloadBtn.disabled = state.busyId === plugin.id;
      reloadBtn.addEventListener('click', () => openSandboxPanel(plugin.id));
      const closeBtn = el('button', 'button secondary plugin-btn-sm', t('收起'));
      closeBtn.dataset.pluginClose = '1';
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => closePane());
      headActions.append(listBtn, reloadBtn, closeBtn);
      head.append(titleBox, headActions);

      const sandboxBar = el('div', 'plugin-sandbox-bar');
      sandboxBar.append(
        el('span', '', t('🔒 隔离沙箱面板 · 无法读取控制台密钥')),
        el('span', '', t('行业标准 MCP Apps')),
      );

      const body = el('div', 'plugin-pane-body plugin-frame-wrap');
      const frame = el('iframe', 'plugin-sandbox-frame');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('referrerpolicy', 'no-referrer');
      frame.title = t('插件隔离沙箱面板 · {0}', plugin.name);
      frame.dataset.frameUrl = state.panelData.frameUrl;
      let loadCount = 0;
      frame.addEventListener('load', () => {
        loadCount++;
        // 沙箱 iframe 若尝试二次导航离开初始面板文档，立即切断桥接以防外部页面冒充插件发 tools/call。
        if (loadCount > 1 && iframeEl === frame) {
          frameRevoked = true;
          iframeEl = null;
          state.panelData = null;
          state.mode = 'error';
          state.panelError = {
            pluginId: plugin.id,
            pluginName: plugin.name,
            message: t('插件面板尝试离开初始沙箱文档，已出于安全原因断开连接'),
            code: 'PLUGIN_SANDBOX_NAVIGATION_BLOCKED',
          };
          renderPane();
        }
      });
      frame.src = state.panelData.frameUrl;
      iframeEl = frame;
      frameRevoked = false;
      body.append(frame);

      host.replaceChildren(head, sandboxBar, body);
      return;
    }

    if (state.mode === 'error' && state.panelError) {
      host.dataset.pluginState = 'plugin-error';
      iframeEl = null;
      const err = state.panelError;
      const head = el('div', 'plugin-pane-head');
      head.append(
        el('strong', '', t('面板 · {0}', err.pluginName)),
        el('span', 'status bad', t('连接中断')),
      );

      const body = el('div', 'plugin-pane-body plugin-error-body');
      const banner = el('div', 'plugin-error-banner');
      banner.setAttribute('role', 'alert');
      banner.append(
        el('strong', '', err.code === 'PLUGIN_SANDBOX_NAVIGATION_BLOCKED' ? t('插件面板尝试离开初始沙箱文档，已出于安全原因断开连接') : err.message || t('插件连接中断')),
        el('p', 'plugin-error-note', t('左侧会话对话、历史记录和输入框草稿均完整保留，不受插件故障影响。')),
      );

      const actions = el('div', 'plugin-error-actions');
      const retryBtn = el('button', 'button primary plugin-btn-sm', state.busyId === err.pluginId ? t('正在重连…') : t('重新连接插件'));
      retryBtn.type = 'button';
      retryBtn.dataset.pluginRetry = err.pluginId;
      retryBtn.disabled = state.busyId === err.pluginId;
      retryBtn.addEventListener('click', () => retryPlugin(err.pluginId));

      const closeBtn = el('button', 'button secondary plugin-btn-sm', t('关闭面板，仅继续文字会话'));
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', () => closePane());

      const listBtn = el('button', 'button secondary plugin-btn-sm', t('返回列表'));
      listBtn.type = 'button';
      listBtn.addEventListener('click', () => openList());

      actions.append(retryBtn, closeBtn, listBtn);
      body.append(banner, actions);
      host.replaceChildren(head, body);
      return;
    }

    // 默认态：plugin-list
    host.dataset.pluginState = 'plugin-list';
    iframeEl = null;
    const head = el('div', 'plugin-pane-head');
    head.append(el('strong', '', deviceMode ? t('当前控制台的插件') : t('已配置插件（跨全部宿主通用）')));
    const headActions = el('div', 'plugin-pane-actions');
    if (deviceMode) {
      const importBtn = el('button', 'button primary plugin-btn-sm', t('一键导入'));
      importBtn.type = 'button';
      importBtn.dataset.pluginImportOpen = '1';
      importBtn.addEventListener('click', () => openImportDialog());

      const refreshBtn = el('button', 'button secondary plugin-btn-sm', t('刷新列表'));
      refreshBtn.type = 'button';
      refreshBtn.addEventListener('click', () => openList());
      headActions.append(importBtn, refreshBtn);
    } else {
      const importBtn = el('button', 'button primary plugin-btn-sm', t('一键导入'));
      importBtn.type = 'button';
      importBtn.dataset.pluginImportOpen = '1';
      importBtn.addEventListener('click', () => openImportDialog());

      const addBtn = el('button', 'button secondary plugin-btn-sm', t('＋ 手动添加'));
      addBtn.type = 'button';
      addBtn.dataset.pluginAddOpen = '1';
      addBtn.addEventListener('click', () => openAddDialog());
      headActions.append(importBtn, addBtn);
    }

    const closeBtn = el('button', 'button secondary plugin-btn-sm', t('收起'));
    closeBtn.type = 'button';
    closeBtn.addEventListener('click', () => closePane());

    headActions.append(closeBtn);
    head.append(headActions);

    const body = el('div', 'plugin-pane-body');
    body.append(buildTabBar());
    if (state.tab === 'marketplace') {
      body.append(buildMarketplaceList());
      host.replaceChildren(head, body);
      host.dispatchEvent(new CustomEvent('session-plugin-render', { bubbles: true }));
      return;
    }
    const bcInstalled = billionContextEntry();
    if (deviceMode && state.listError) {
      const error = el('p', 'plugin-empty', t('无法读取插件列表，{0}', state.listError));
      error.setAttribute('role', 'alert');
      body.append(error);
    } else if (deviceMode && !state.plugins.length && !bcInstalled?.installed) {
      if (!state.loaded) {
        body.append(el('p', 'plugin-empty', t('正在读取插件列表…')));
      } else {
        const emptyBox = el('div', 'plugin-empty');
        emptyBox.append(el('p', 'subtle', t('当前控制台没有已启用的插件。可前往「插件市场」安装官方插件，或一键只读导入控制台主机已有的标准 MCP 配置。')));
        const cta = el('button', 'button primary plugin-btn-sm', t('一键导入本机配置'));
        cta.type = 'button';
        cta.dataset.pluginImportOpen = '1';
        cta.addEventListener('click', () => openImportDialog());
        emptyBox.append(cta);
        body.append(emptyBox);
      }
    } else {
      const list = el('div', 'plugin-list');
      if (bcInstalled?.installed) list.append(buildBillionContextMarketCard(bcInstalled));
      for (const plugin of state.plugins) list.append(renderPluginRow(plugin));
      if (list.childNodes.length) body.append(list);
      if (!state.plugins.length) {
        const emptyBox = el('div', 'plugin-empty');
        emptyBox.append(
          el('p', 'subtle', bcInstalled?.installed
            ? t('其他标准插件（暂未配置）。支持一键只读导入本机 Codex / Claude Code / Antigravity 的标准 MCP 配置，跨宿主通用。')
            : t('暂未安装插件。可切到「插件市场」安装官方插件，或一键只读导入本机 Codex / Claude Code / Antigravity 的标准 MCP 配置，跨宿主通用。')),
        );
        const cta = el('button', 'button secondary plugin-btn-sm', t('一键导入本机配置'));
        cta.type = 'button';
        cta.dataset.pluginImportOpen = '1';
        cta.addEventListener('click', () => openImportDialog());
        emptyBox.append(cta);
        body.append(emptyBox);
      }
    }

    host.replaceChildren(head, body);
    host.dispatchEvent(new CustomEvent('session-plugin-render', { bubbles: true }));
  }

  // ---------- 一键只读导入本机配置弹窗（local-import） ----------
  function ensureImportDialog() {
    if (importDialog && importDialog.isConnected) return importDialog;
    importDialog = el('dialog', 'new-session-dialog plugin-import-dialog');
    importDialog.id = 'session-plugin-import-dialog';
    importDialog.dataset.pluginState = 'local-import';
    importDialog.setAttribute('aria-labelledby', 'plugin-import-title');
    document.body.append(importDialog);
    return importDialog;
  }

  function renderImportDialog() {
    const dialog = ensureImportDialog();
    const heading = el('div', 'dialog-heading');
    const headingText = el('div');
    const title = el('h2', '', deviceMode ? t('一键导入控制台主机已有标准插件') : t('一键导入本机已有行业标准插件'));
    title.id = 'plugin-import-title';
    headingText.append(
      el('p', 'eyebrow', 'MCP LOCAL IMPORT'),
      title,
      el('p', 'subtle', deviceMode
        ? t('只读扫描控制台主机上已有的 Codex / Claude Code / Antigravity 标准 MCP 配置，绝不改写原宿主文件；凭据按环境变量引用，不回显明文。')
        : t('只读扫描本机 Codex / Claude Code / Antigravity 标准 MCP 配置，绝不改写原宿主文件；凭据按环境变量引用，不回显明文。')),
    );
    const closeX = el('button', 'icon-button', '×');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', getLang() === 'en' ? 'Close' : t('关闭'));
    closeX.addEventListener('click', () => dialog.close());
    heading.append(headingText, el('span', 'status good', deviceMode ? t('主机只读扫描 · 不改原配置') : t('只读扫描 · 不改原配置')), closeX);

    const body = el('div', 'plugin-import-body');
    if (state.scanLoading) {
      body.append(el('p', 'subtle', deviceMode
        ? t('正在只读扫描控制台主机 Codex / Claude Code / Antigravity 配置…')
        : t('正在只读扫描本机 Codex / Claude Code / Antigravity 配置…')));
    } else {
      if (state.scanError) {
        const errEl = el('div', 'dialog-error', state.scanError);
        errEl.setAttribute('role', 'alert');
        body.append(errEl);
      }
      if (!state.scanCandidates.length) {
        if (!state.scanError) {
          body.append(el('p', 'subtle', deviceMode
            ? t('未在控制台主机的 Codex / Claude Code / Antigravity 配置文件中发现可导入的标准 MCP 服务。')
            : t('未在本机 Codex / Claude Code / Antigravity 配置文件中发现可导入的标准 MCP 服务。')));
        }
      } else {
        const list = el('div', 'plugin-import-list');
        for (const candidate of state.scanCandidates) {
          const selectable = !candidate.duplicate && !candidate.invalid;
          const label = el('label', `plugin-import-row${selectable ? '' : ' disabled'}`);
          label.dataset.candidateKey = candidate.candidateKey;
          const left = el('div', 'plugin-import-left');
          const checkbox = el('input');
          checkbox.type = 'checkbox';
          checkbox.value = candidate.candidateKey;
          checkbox.checked = selectable;
          checkbox.disabled = !selectable || state.scanAuthExpired || state.scanImporting;
          checkbox.addEventListener('change', () => updateImportSubmitLabel());
          const detail = el('div', 'plugin-import-detail');
          const nameText = t('{0}（来自 {1} · {2}）', candidate.name, candidate.hostLabel, candidate.hasPanel ? t('带标准面板') : t('仅工具'));
          detail.append(el('strong', '', nameText));
          const notes = [candidate.transport.toUpperCase()];
          const refNames = [
            ...(candidate.envRefs || []),
            ...Object.values(candidate.headerRefs || {}),
          ];
          if (refNames.length) notes.push(t('凭据按环境变量引用：{0}', refNames.join(', ')));
          if (candidate.invalidReason) notes.push(t('原因：{0}', candidate.invalidReason));
          detail.append(el('div', 'plugin-row-meta', notes.join(' · ')));
          left.append(checkbox, detail);

          const badge = candidate.invalid
            ? el('span', 'status bad', t('配置非法，已拒绝'))
            : candidate.duplicate
              ? el('span', 'status', t('已存在，自动跳过'))
              : el('span', 'status good', t('可导入'));
          label.append(left, badge);
          list.append(label);
        }
        body.append(list);
      }
    }

    const actions = el('div', 'dialog-actions');
    const rescanBtn = el('button', 'button secondary', t('重新扫描'));
    rescanBtn.type = 'button';
    rescanBtn.disabled = state.scanLoading || state.scanImporting;
    rescanBtn.addEventListener('click', () => scanLocalCandidates());

    const cancelBtn = el('button', 'button secondary', t('取消'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => dialog.close());

    const submitBtn = el('button', 'button primary', t('导入选中的 {0} 个插件', 0));
    submitBtn.type = 'button';
    submitBtn.id = 'plugin-import-submit';
    submitBtn.addEventListener('click', () => importSelectedPlugins());

    actions.append(rescanBtn, cancelBtn, submitBtn);
    dialog.replaceChildren(heading, body, actions);
    updateImportSubmitLabel();
  }

  function selectedImportKeys() {
    if (!importDialog) return [];
    return [...importDialog.querySelectorAll('input[type="checkbox"]:checked:not(:disabled)')].map(input => input.value);
  }

  function updateImportSubmitLabel() {
    const submitBtn = importDialog?.querySelector('#plugin-import-submit');
    if (!submitBtn) return;
    const count = selectedImportKeys().length;
    submitBtn.textContent = state.scanImporting ? t('正在导入…') : t('导入选中的 {0} 个插件', count);
    submitBtn.disabled = state.scanLoading || state.scanImporting || state.scanAuthExpired || count === 0;
  }

  async function scanLocalCandidates() {
    state.scanLoading = true;
    state.scanError = '';
    state.scanAuthExpired = false;
    state.scanCandidates = [];
    renderImportDialog();
    try {
      const data = await api('/api/session-plugins/scan-local');
      state.scanCandidates = Array.isArray(data?.candidates) ? data.candidates : [];
    } catch (error) {
      if (error?.status === 401) {
        state.scanAuthExpired = true;
        state.scanError = t(AUTH_EXPIRED_MESSAGE);
      } else {
        state.scanError = t('扫描失败：{0}', error.message);
      }
    } finally {
      state.scanLoading = false;
      renderImportDialog();
    }
  }

  async function openImportDialog() {
    const dialog = ensureImportDialog();
    if (!dialog.open) dialog.showModal();
    await scanLocalCandidates();
  }

  async function importSelectedPlugins() {
    const candidateKeys = selectedImportKeys();
    if (!candidateKeys.length || state.scanImporting || state.scanAuthExpired) return;
    state.scanImporting = true;
    state.scanError = '';
    updateImportSubmitLabel();
    try {
      const res = await api('/api/session-plugins/import-local', {
        method: 'POST',
        body: JSON.stringify({ candidateKeys }),
      });
      const parts = [t('已导入 {0} 个标准插件', res.imported?.length || 0)];
      if (res.skipped?.length) parts.push(t('跳过重复 {0} 个', res.skipped.length));
      if (res.rejected?.length) parts.push(t('拒绝非法 {0} 个', res.rejected.length));
      toast(parts.join(' · '));
      importDialog?.close();
      state.scanImporting = false;
      if (deviceMode) {
        await openList();
      } else {
        if (Array.isArray(res.plugins)) state.plugins = res.plugins;
        state.open = true;
        state.mode = 'list';
        syncTriggerButtons();
        renderPane();
      }
    } catch (error) {
      state.scanImporting = false;
      if (error?.status === 401) {
        state.scanAuthExpired = true;
        state.scanError = t(AUTH_EXPIRED_MESSAGE);
      } else {
        state.scanError = t('导入失败：{0}', error.message);
      }
      renderImportDialog();
    }
  }

  // ---------- 手动添加插件弹窗 ----------
  function ensureAddDialog() {
    if (addDialog && addDialog.isConnected) return addDialog;
    addDialog = el('dialog', 'new-session-dialog plugin-add-dialog');
    addDialog.id = 'session-plugin-add-dialog';
    addDialog.setAttribute('aria-labelledby', 'plugin-add-title');
    document.body.append(addDialog);
    return addDialog;
  }

  function openAddDialog() {
    if (deviceMode) return;
    const dialog = ensureAddDialog();
    const heading = el('div', 'dialog-heading');
    const title = el('h2', '', t('添加标准 MCP 插件'));
    title.id = 'plugin-add-title';
    const headingText = el('div');
    headingText.append(
      el('p', 'eyebrow', 'ADD MCP PLUGIN'),
      title,
      el('p', 'subtle', t('支持 stdio 本地进程与 Streamable HTTP；敏感凭据仅填环境变量名（引用），不保存明文。')),
    );
    const closeX = el('button', 'icon-button', '×');
    closeX.type = 'button';
    closeX.setAttribute('aria-label', getLang() === 'en' ? 'Close' : t('关闭'));
    closeX.addEventListener('click', () => dialog.close());
    heading.append(headingText, closeX);

    const form = el('form', 'plugin-add-form');
    const makeField = (labelText, inputEl) => {
      const wrap = el('label', 'form-field', labelText);
      wrap.append(inputEl);
      return wrap;
    };
    const nameInput = el('input'); nameInput.name = 'name'; nameInput.placeholder = t('例如 设计画布'); nameInput.required = true;
    const idInput = el('input'); idInput.name = 'id'; idInput.placeholder = t('例如 design-canvas（可选）');
    const transportSelect = el('select'); transportSelect.name = 'transport';
    transportSelect.append(new Option(t('stdio（本机命令）'), 'stdio'), new Option(t('http（Streamable HTTP）'), 'http'));
    const commandInput = el('input'); commandInput.name = 'command'; commandInput.placeholder = t('例如 npx 或 /usr/local/bin/node');
    const argsInput = el('input'); argsInput.name = 'args'; argsInput.placeholder = t('参数，空格分隔（可选）');
    const urlInput = el('input'); urlInput.name = 'url'; urlInput.placeholder = 'https://mcp.example.com/rpc';
    const panelUriInput = el('input'); panelUriInput.name = 'panelUri'; panelUriInput.placeholder = t('ui://plugin-name/panel（可选，带 MCP Apps 面板时填写）');
    const envRefsInput = el('input'); envRefsInput.name = 'envRefs'; envRefsInput.placeholder = t('环境变量引用名，逗号分隔，如 FIGMA_TOKEN（可选）');

    const cmdField = makeField(t('启动命令（stdio）'), commandInput);
    const argsField = makeField(t('启动参数（stdio）'), argsInput);
    const urlField = makeField(t('服务地址（http/https）'), urlInput);
    urlField.hidden = true;

    transportSelect.addEventListener('change', () => {
      const isHttp = transportSelect.value === 'http';
      cmdField.hidden = isHttp;
      argsField.hidden = isHttp;
      urlField.hidden = !isHttp;
      envRefsInput.placeholder = isHttp
        ? t('请求头凭据引用，如 GITHUB_TOKEN 或 X-Api-Key=API_KEY（可选）')
        : t('环境变量引用名，逗号分隔，如 FIGMA_TOKEN（可选）');
    });

    const errBox = el('div', 'dialog-error');
    errBox.hidden = true;

    const actions = el('div', 'dialog-actions');
    const cancelBtn = el('button', 'button secondary', t('取消'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => dialog.close());
    const saveBtn = el('button', 'button primary', t('保存插件'));
    saveBtn.type = 'submit';
    actions.append(cancelBtn, saveBtn);

    form.append(
      makeField(t('插件名称'), nameInput),
      makeField(t('插件 ID'), idInput),
      makeField(t('传输方式'), transportSelect),
      cmdField,
      argsField,
      urlField,
      makeField(t('MCP Apps 面板 URI（可选）'), panelUriInput),
      makeField(t('凭据环境变量引用（不保存明文）'), envRefsInput),
      errBox,
      actions,
    );

    form.addEventListener('submit', async event => {
      event.preventDefault();
      errBox.hidden = true;
      saveBtn.disabled = true;
      try {
        const transport = transportSelect.value;
        const refItems = envRefsInput.value.split(',').map(s => s.trim()).filter(Boolean);
        let httpAuth = {};
        if (transport === 'http' && refItems.length) {
          const headerRefs = {};
          const headerPrefixes = {};
          for (const item of refItems) {
            const eq = item.indexOf('=');
            if (eq > 0) {
              headerRefs[item.slice(0, eq).trim()] = item.slice(eq + 1).trim();
            } else {
              headerRefs.Authorization = item;
              headerPrefixes.Authorization = 'Bearer ';
            }
          }
          httpAuth = { headerRefs, ...(Object.keys(headerPrefixes).length ? { headerPrefixes } : {}) };
        }
        const payload = {
          name: nameInput.value.trim(),
          ...(idInput.value.trim() ? { id: idInput.value.trim() } : {}),
          transport,
          ...(transport === 'stdio'
            ? { command: commandInput.value.trim(), args: argsInput.value.trim() ? argsInput.value.trim().split(/\s+/) : [], envRefs: refItems }
            : { url: urlInput.value.trim(), ...httpAuth }),
          ...(panelUriInput.value.trim() ? { panelUri: panelUriInput.value.trim(), hasPanel: true } : {}),
        };
        const res = await api('/api/session-plugins', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        state.plugins = [...state.plugins, res.plugin];
        toast(t('已添加插件「{0}」', res.plugin.name));
        dialog.close();
        state.open = true;
        state.mode = 'list';
        syncTriggerButtons();
        renderPane();
      } catch (error) {
        errBox.textContent = error.message;
        errBox.hidden = false;
      } finally {
        saveBtn.disabled = false;
      }
    });

    dialog.replaceChildren(heading, form);
    if (!dialog.open) dialog.showModal();
    nameInput.focus();
  }

  onLangChange(() => { ensureHeaderEntry(); syncTriggerButtons(); if (state.open) renderPane(); syncOpenSettingsDialog(); });
  return {
    load: loadPlugins,
    attachComposerButton,
    syncWorkspace() {
      ensureHeaderEntry();
      ensurePaneHost();
      syncTriggerButtons();
    },
    openList,
    openImportDialog,
    openSandboxPanel,
    togglePlugin,
    retryPlugin,
    closePane,
    // Batch 3 可选对接接口：插件市场拉取 / 页签切换 / billion-context 设置面板
    loadMarketplace,
    selectTab,
    openBillionContextSettings,
    restartBillionContextProxy,
    uninstallBillionContext,
    getMarketplaceEntry: billionContextEntry,
  };
}
