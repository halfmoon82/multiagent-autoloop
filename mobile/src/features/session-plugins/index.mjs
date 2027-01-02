import { attachTabSwipe } from '../tab-swipe/index.mjs';

const PATH = '/api/mobile/session-plugins';
const FRAME_PATH = /^\/api\/session-plugins\/[a-z0-9][a-z0-9._-]{0,63}\/panel-frame\?token=[a-f0-9]{48}$/;
const PAGES = ['chat', 'plugin'];
const AUTH_EXPIRED_MESSAGE = '设备授权已失效，请重新绑定或解锁控制台后再试。';

// ---- 插件市场（marketplace）双页签：已安装 / 插件市场 ----
export const BILLION_CONTEXT_ID = 'billion-context';
export const NOTEBOOKLM_ID = 'notebooklm';
export const MARKETPLACE_PLUGIN_IDS = Object.freeze([NOTEBOOKLM_ID, BILLION_CONTEXT_ID]);
// NotebookLM 的手机端约束：登录在桌面端完成，手机端只能安装/查看，绝不假装能登录或报「安装成功」。
export const NOTEBOOKLM_DESKTOP_LOGIN_HINT = '首次登录需在电脑端完成：手机端只能安装与查看，无法登录 NotebookLM。请在电脑端控制台完成一次登录后，再回到手机端使用。';
// 三级开关：总开关 enabled、普通/设计会话 applyToUserSessions、后台/调度任务 applyToBackgroundTasks。
export const BILLION_SETTING_KEYS = Object.freeze(['enabled', 'applyToUserSessions', 'applyToBackgroundTasks']);
const BILLION_SETTING_LABELS = Object.freeze({
  enabled: '总开关',
  applyToUserSessions: '普通 / 设计会话',
  applyToBackgroundTasks: '后台 / 调度任务',
});
// 隐私告知四条：逐字对齐 public/session-plugins.mjs 的 BILLION_CONTEXT_DISCLOSURES（分包不可 import）。
const BILLION_CONTEXT_DISCLOSURES = Object.freeze([
  '本机明文缓存：完整对话仅在主机本机明文缓存，不上传至 NoMoTo 云端或第三方；配置以 0600 权限原子写入。',
  '隔离安装与更新控制：原样装入 NoMoTo 专用隔离目录，不修改全局 PATH、不覆盖本机已有 bili 等命令，并强制关闭上游自动更新。',
  '缓存复用说明：触发压缩会打断一次上游缓存复用，短会话未必省额度（主要面向长会话自动减压）。',
  '故障兜底：本机压缩代理异常或不可达时自动回退直连，不阻塞会话与后台任务。',
]);
const HEALTH_LABELS = Object.freeze({
  healthy: '运行正常', degraded: '部分可用', unhealthy: '不可用', starting: '启动中', unknown: '未知',
});
const STAT_LABELS = Object.freeze({
  requests: '请求数', calls: '调用次数', hits: '命中', misses: '未命中',
  savedTokens: '节省 tokens', folded: '已折叠轮次', errors: '错误数',
});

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
  // 插件市场页签状态：默认停在「已安装」，切到「插件市场」才拉 /marketplace。
  let dialogTab = 'installed';
  let marketplace = null;         // 最近一次市场返回的插件数组；null = 从未取到
  let marketplaceBusy = false;
  let marketplaceError = '';
  let consentAccepted = false;    // billion-context 隐私知情同意勾选
  let pendingUninstall = false;   // 卸载二次确认（两步内联确认，不用 window.confirm）
  let actionNote = '';
  let actionError = '';

  function resetMarketplace() {
    dialogTab = 'installed';
    marketplace = null;
    marketplaceBusy = false;
    marketplaceError = '';
    consentAccepted = false;
    pendingUninstall = false;
    actionNote = '';
    actionError = '';
  }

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

  // verb 缺省沿用旧语义：无 body 即 GET、有 body 即 POST；市场写路由显式传 PATCH/DELETE。
  async function request(bound, action = '', pluginId = null, body, verb) {
    const token = await bound?.tokenStore.get();
    if (!token) throw Object.assign(new Error(AUTH_EXPIRED_MESSAGE), { status: 401 });
    // action 为空（如 billion-context 卸载 DELETE）时不得拼出尾斜杠：服务端白名单是 ^…/billion-context$，带斜杠会 404。
    const suffix = pluginId ? (action ? `/${encodeURIComponent(pluginId)}/${action}` : `/${encodeURIComponent(pluginId)}`) : action ? `/${action}` : '';
    const url = new URL(`${PATH}${suffix}`, bound.origin);
    const method = verb || (body === undefined ? 'GET' : 'POST');
    const headers = { 'accept': 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (method !== 'GET') headers['content-type'] = 'application/json';
    const res = await fetchJson(url.href, {
      method, headers, redirect: 'error',
      ...(method === 'GET' ? {} : { body: JSON.stringify(body ?? {}) }),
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

  // ---- 插件市场数据与写操作 ----

  async function loadMarketplace() {
    if (marketplaceBusy) return;
    const bound = client;
    marketplaceBusy = true;
    marketplaceError = '';
    if (dialog.open) renderDialog();
    try {
      const data = await request(bound, 'marketplace');
      if (bound !== client) return;
      marketplace = Array.isArray(data?.plugins) ? data.plugins : [];
    } catch (error) {
      // 读取失败保留上一次已渲染的卡片（可能只是暂时抖动），只补错误横幅，不编造市场内容。
      if (bound === client) marketplaceError = error?.status === 401 ? AUTH_EXPIRED_MESSAGE : '插件市场暂时无法读取，请重试';
    } finally {
      if (bound === client) {
        marketplaceBusy = false;
        if (dialog.open) renderDialog();
      }
    }
  }

  // 市场写操作统一入口：不臆测各端点的返回结构，动作后一律回读市场与已安装清单，
  // 让卡片只反映服务端真实状态（安装失败绝不误报成功）。
  async function runMarketplaceAction(run, note) {
    if (marketplaceBusy) return;
    const bound = client;
    marketplaceBusy = true;
    actionNote = '';
    actionError = '';
    if (dialog.open) renderDialog();
    try {
      await run(bound);
      if (bound === client) actionNote = note;
    } catch (error) {
      if (bound === client) {
        actionError = error?.status === 401 ? AUTH_EXPIRED_MESSAGE : String(error?.message || '操作失败，请重试');
      }
    } finally {
      if (bound === client) {
        marketplaceBusy = false;
        pendingUninstall = false;
        if (dialog.open) renderDialog();
        void loadMarketplace();
        void refresh();
      }
    }
  }

  function selectDialogTab(next) {
    if (dialogTab === next || marketplaceBusy) return;
    dialogTab = next;
    actionNote = '';
    actionError = '';
    renderDialog();
    if (next === 'marketplace') void loadMarketplace();
  }

  // 市场条目优先（含 installed 真实态），否则退回已安装清单里的同名插件。
  function findBillion() {
    return (marketplace || []).find(item => item?.id === BILLION_CONTEXT_ID)
      || (plugins || []).find(item => item?.id === BILLION_CONTEXT_ID)
      || null;
  }

  // proxyHealth / stats 字段形状由服务端决定，这里只做安全兜底读取，缺失一律显示「未上报」。
  function healthText(health) {
    const raw = health && typeof health === 'object' && !Array.isArray(health) ? health : {};
    // proxyHealth 也可能是纯字符串（如 'healthy'）：同样映射到健康标签，不误报「未上报」。
    const state = String(raw.status ?? raw.state ?? '').trim() || (typeof health === 'string' ? health.trim() : '');
    const label = HEALTH_LABELS[state] || (state || '未上报');
    const detail = typeof raw.message === 'string' ? raw.message.trim() : '';
    const checkedAt = typeof raw.checkedAt === 'string' ? raw.checkedAt.trim() : '';
    return [label, detail, checkedAt ? `探测于 ${checkedAt}` : ''].filter(Boolean).join(' · ');
  }

  function statsText(stats) {
    if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return '';
    return Object.entries(STAT_LABELS)
      .filter(([key]) => Number.isFinite(Number(stats[key])))
      .map(([key, label]) => `${label} ${Number(stats[key])}`)
      .join(' · ');
  }

  function hostsText(hosts) {
    return Array.isArray(hosts)
      ? hosts.map(item => String(item ?? '').trim()).filter(Boolean).join('、')
      : '';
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
    resetMarketplace();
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

  function renderTabBar() {
    const bar = node('div', {
      className: 'sessions-plugin-tabs',
      attrs: { role: 'tablist', 'data-plugin-tabs': '1' },
    });
    for (const [key, label] of [['installed', '已安装'], ['marketplace', '插件市场']]) {
      const button = node('button', {
        className: `sessions-plugin-tab${dialogTab === key ? ' on' : ''}`,
        text: label,
        attrs: { type: 'button', role: 'tab', 'data-tab': key, 'aria-selected': String(dialogTab === key) },
      });
      button.disabled = marketplaceBusy;
      button.addEventListener('click', () => selectDialogTab(key));
      bar.append(button);
    }
    return bar;
  }

  // billion-context 卡片：未安装=隐私知情同意 + 安装；已安装=健康 + 三级开关 + 重启 + 卸载。
  // 「已安装」页签与市场页签共用同一张卡，两处展示口径一致。
  function renderBillionCard(entry) {
    const installed = entry?.installed === true;
    const wrap = node('div', {
      className: 'sessions-plugin-card',
      attrs: {
        'data-plugin-card': BILLION_CONTEXT_ID,
        'data-plugin-kind': String(entry?.kind || 'runtime-proxy'),
        'data-installed': String(installed),
      },
    });
    wrap.append(node('strong', { text: String(entry?.name || BILLION_CONTEXT_ID) }));
    wrap.append(node('span', { className: 'sessions-plugin-pill', text: BILLION_CONTEXT_ID }));
    const description = typeof entry?.description === 'string' ? entry.description.trim() : '';
    if (description) wrap.append(node('p', { className: 'hint', text: description }));

    if (!installed) {
      const box = node('input', { attrs: { type: 'checkbox', 'data-plugin-consent': '1' } });
      box.checked = consentAccepted;
      box.disabled = marketplaceBusy;
      const sync = () => {
        install.disabled = marketplaceBusy || !consentAccepted;
        tip.textContent = consentAccepted
          ? '已同意隐私说明，可提交安装。'
          : '安装前请先勾选上方隐私知情同意；未勾选时安装按钮保持禁用。';
      };
      box.addEventListener('change', () => { consentAccepted = box.checked; sync(); });
      wrap.append(node('label', { className: 'sessions-plugin-consent' }, [
        box,
        node('span', { text: '我已阅读并同意 billion-context 的隐私说明：' }),
      ]));
      wrap.append(node('ul', {
        className: 'hint sessions-plugin-disclosure-list',
      }, BILLION_CONTEXT_DISCLOSURES.map(item => node('li', {
        text: item,
        attrs: { 'data-plugin-disclosure': '1' },
      }))));
      const tip = node('p', { className: 'hint', attrs: { role: 'status', 'data-consent-tip': '1' } });
      const install = node('button', {
        text: '安装', attrs: { type: 'button', 'data-plugin-install': BILLION_CONTEXT_ID },
      });
      install.addEventListener('click', () => {
        if (!consentAccepted) return;
        void runMarketplaceAction(
          bound => request(bound, 'install', BILLION_CONTEXT_ID, { consentAccepted: true }),
          'billion-context 安装请求已提交，正在回读运行状态',
        );
      });
      wrap.append(tip, install);
      sync();
      return wrap;
    }

    // 运行态口径与鸿蒙端一致：服务端可能只回 proxyHealth（字符串 'healthy' 或 {status:'healthy'}），
    // 没有 entry.running / entry.status 时也须正确显示「运行中」。
    const proxyHealthRaw = entry?.proxyHealth;
    const healthState = proxyHealthRaw && typeof proxyHealthRaw === 'object' && !Array.isArray(proxyHealthRaw)
      ? String(proxyHealthRaw.status ?? proxyHealthRaw.state ?? '').trim()
      : '';
    const running = entry?.running === true
      || healthState === 'healthy'
      || String(proxyHealthRaw || '').trim() === 'healthy'
      || ['running', 'healthy'].includes(String(entry?.status || '').trim());
    wrap.append(node('p', {
      className: 'hint',
      text: `运行状态：${running ? '运行中' : '未运行'}`,
      attrs: { 'data-billion-running': String(running) },
    }));
    const degraded = healthState === 'degraded' || proxyHealthRaw === 'degraded' || proxyHealthRaw?.ok === false;
    const reason = proxyHealthRaw?.reason || proxyHealthRaw?.message || '';
    const healthLabel = degraded
      ? `代理异常·已自动跳过直连${reason ? `（${reason}）` : ''}`
      : healthText(entry.proxyHealth);
    const health = node('p', { className: 'hint', text: `运行健康：${healthLabel}` });
    wrap.append(health);
    const stats = statsText(entry.stats);
    if (stats) wrap.append(node('p', { className: 'hint', text: `统计：${stats}` }));
    const hosts = hostsText(entry.supportedHosts);
    if (hosts) wrap.append(node('p', { className: 'hint', text: `支持的宿主：${hosts}` }));

    const controls = node('div', { className: 'sessions-plugin-settings' });
    for (const key of BILLION_SETTING_KEYS) {
      const on = entry[key] === true;
      const toggle = node('input', { attrs: { type: 'checkbox', 'data-plugin-setting': key } });
      toggle.checked = on;
      toggle.disabled = marketplaceBusy;
      toggle.addEventListener('change', () => {
        void runMarketplaceAction(
          bound => request(bound, 'settings', BILLION_CONTEXT_ID, { [key]: toggle.checked }, 'PUT'),
          `${BILLION_SETTING_LABELS[key]}已${toggle.checked ? '开启' : '关闭'}`,
        );
      });
      controls.append(node('label', { className: 'sessions-plugin-setting' }, [
        toggle, node('span', { text: BILLION_SETTING_LABELS[key] }),
      ]));
    }
    wrap.append(controls);

    const restart = node('button', { text: '重启代理', attrs: { type: 'button', 'data-plugin-restart': BILLION_CONTEXT_ID } });
    restart.disabled = marketplaceBusy;
    restart.addEventListener('click', () => {
      void runMarketplaceAction(
        bound => request(bound, 'restart', BILLION_CONTEXT_ID, {}),
        '已请求重启 billion-context 代理',
      );
    });

    const uninstall = node('button', {
      className: 'sessions-plugin-uninstall',
      text: pendingUninstall ? '确认卸载' : '卸载',
      attrs: { type: 'button', 'data-plugin-uninstall': BILLION_CONTEXT_ID },
    });
    uninstall.disabled = marketplaceBusy;
    uninstall.addEventListener('click', () => {
      if (!pendingUninstall) { pendingUninstall = true; renderDialog(); return; }
      void runMarketplaceAction(
        bound => request(bound, '', BILLION_CONTEXT_ID, { purgeCache: true }, 'DELETE'),
        '已卸载 billion-context',
      );
    });
    wrap.append(node('div', { className: 'sessions-plugin-card-actions' }, [restart, uninstall]));
    return wrap;
  }

  function renderNotebookCard(entry) {
    const installed = entry?.installed === true;
    const wrap = node('div', {
      className: 'sessions-plugin-card',
      attrs: { 'data-plugin-card': NOTEBOOKLM_ID, 'data-installed': String(installed) },
    });
    wrap.append(node('strong', { text: String(entry?.name || 'NotebookLM') }));
    if (installed) wrap.append(node('span', { className: 'sessions-plugin-pill good', text: '已安装' }));
    const description = typeof entry?.description === 'string' ? entry.description.trim() : '';
    if (description) wrap.append(node('p', { className: 'hint', text: description }));
    if (entry.desktopLoginRequired === true) {
      wrap.append(node('p', {
        className: 'sessions-plugin-banner warn',
        text: NOTEBOOKLM_DESKTOP_LOGIN_HINT,
        attrs: { role: 'status', 'data-desktop-login-hint': '1' },
      }));
    }
    if (!installed) {
      const install = node('button', { text: '安装', attrs: { type: 'button', 'data-plugin-install': NOTEBOOKLM_ID } });
      install.disabled = marketplaceBusy;
      // 手机端没有 NotebookLM 登录端点：点击只展示电脑端引导，不发请求、不谎报安装成功。
      install.addEventListener('click', () => {
        actionNote = NOTEBOOKLM_DESKTOP_LOGIN_HINT;
        actionError = '';
        renderDialog();
      });
      wrap.append(install);
    }
    return wrap;
  }

  function renderMarketplaceView() {
    const wrap = node('div', { className: 'sessions-plugin-market', attrs: { 'data-plugin-tab': 'marketplace' } });
    if (marketplaceBusy && !marketplace) {
      wrap.append(node('p', { className: 'hint', text: '正在读取插件市场…', attrs: { role: 'status' } }));
      return wrap;
    }
    if (marketplaceError) {
      wrap.append(node('div', { className: 'sessions-plugin-banner err', text: marketplaceError, attrs: { role: 'alert' } }));
    }
    const entries = marketplace || [];
    if (!entries.length && !marketplaceError) {
      wrap.append(node('p', { className: 'hint', text: '插件市场暂无可安装的插件' }));
    }
    const notebook = entries.find(item => item?.id === NOTEBOOKLM_ID);
    const billion = entries.find(item => item?.id === BILLION_CONTEXT_ID);
    if (notebook) wrap.append(renderNotebookCard(notebook));
    if (billion) wrap.append(renderBillionCard(billion));
    const reload = node('button', { text: '刷新插件市场', attrs: { type: 'button' } });
    reload.disabled = marketplaceBusy;
    reload.addEventListener('click', () => { void loadMarketplace(); });
    wrap.append(reload);
    return wrap;
  }

  function renderInstalledView() {
    // billion-context 交给专用卡片（含三级开关），不再走通用开关行，避免同一开关出现两处。
    list.replaceChildren(...plugins.filter(plugin => plugin.id !== BILLION_CONTEXT_ID).map(plugin => {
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
    const billion = findBillion();
    if (!plugins.length && !listError && billion?.installed !== true) list.append(node('p', { className: 'hint', text: '没有已配置的插件' }));
    if (billion?.installed === true) list.append(renderBillionCard(billion));
    return list;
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
    const children = [head, renderTabBar()];
    if (importSuccess) {
      children.push(node('div', {
        className: 'sessions-plugin-banner ok',
        text: importSuccess,
        attrs: { role: 'status', 'data-import-state': 'import-success' },
      }));
    }
    if (actionNote) {
      children.push(node('div', { className: 'sessions-plugin-banner ok', text: actionNote, attrs: { role: 'status' } }));
    }
    if (actionError) {
      children.push(node('div', { className: 'sessions-plugin-banner err', text: actionError, attrs: { role: 'alert' } }));
    }
    children.push(status, dialogTab === 'marketplace' ? renderMarketplaceView() : renderInstalledView(), close);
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
    // 每次打开都回到「已安装」页签；市场数据留待用户切页签时再拉。
    dialogTab = 'installed';
    actionNote = '';
    actionError = '';
    pendingUninstall = false;
    renderDialog();
    dialog.showModal();
    if (!busy) {
      void refresh();
      // 「已安装」页签默认也要渲染 billion-context 卡：service.list 不返回该插件，
      // 打开/重开弹窗时并行拉取市场条目供 findBillion() 取用；拉取失败仅不显示卡片，
      // 不阻塞已安装列表渲染（错误横幅只出现在市场页签）。
      void loadMarketplace();
    }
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
