// 管理后台页：分区导航（平台与模型 / 运行环境）+ 加载态/重试 + 内容。
// 数据契约对齐网页版 public/admin-platform-models.mjs 与 public/app.mjs 的「首次进入才加载 + 分区显隐切换」模式。
// 平台与模型：只读字段 + 可编辑表单，保存前确认、保存即自动备份（服务端既有语义）；失败回显错误并保留表单内容。
// 运行环境：只读在线状态与待复查。所有文本用 textContent 渲染，不拼接 HTML，也不直接访问 Hub。
// 视图模型经相对路径 ../src/... 动态加载（同 core.mjs），Node 边界测试不装配 DOM。
import { t, onLangChange } from '../i18n.mjs';
export const ADMIN_PANES = Object.freeze(['admin-pane-platform', 'admin-pane-runtime', 'admin-pane-updates', 'admin-pane-mobile']);

const el = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = String(text);
  return element;
};
// design:maxsessions-same-prompts 与网页 public/session-limit.mjs 的 LIMIT_PROMPTS 逐字一致（移动端静态服务下无法互引，
// test/max-sessions-prompts.test.mjs 守一致）。范围/默认值只取自 /api/session-limit 下发值。
export const LIMIT_PROMPTS = Object.freeze({
  saved: value => `已保存，立即生效（${value}）`,
  outOfRange: limit => `超出范围，允许 ${limit.min}–${limit.max}，未保存`,
  unreachable: '无法连接控制台，未保存，输入值已保留',
  retry: '重试',
  defaults: limit => `默认 ${limit.default} 个 · 允许 ${limit.min}–${limit.max}`,
});
const loadModel = () => import('../src/core/index.mjs');

/** 页面挂载点。ctx.hooks.admin 可由后续节点补 loader(paneId, host)：返回 Promise，resolve 即视为已加载。 */
export function mount(ctx) {
  if (typeof document === 'undefined') return;
  const root = document.getElementById('page-admin');
  if (!root) return;
  const hooks = ctx.hooks;
  const loaded = new Set();
  const loading = new Set();

  const make = (tag, className, text) => {
    const element = document.createElement(tag);
    if (className) element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const renderState = (pane, kind, message, localized = false) => {
    const box = make('div', 'admin-state', localized ? t(message) : message);
    box.dataset.state = kind;
    if (localized) box.dataset.i18nKey = message;
    const nodes = [box];
    if (kind !== 'loading') {
      const retry = make('button', 'admin-retry', t('重试'));
      retry.type = 'button';
      retry.addEventListener('click', () => { void load(pane); });
      nodes.push(retry);
    }
    document.getElementById(pane).replaceChildren(...nodes);
  };
  async function load(pane) {
    if (loading.has(pane)) return;
    const host = document.getElementById(pane);
    if (!host) return;
    if (pane === 'admin-pane-mobile') { loaded.add(pane); return; }
    const loader = typeof hooks.admin?.loader === 'function' ? hooks.admin.loader : (id, node) => defaultLoader(ctx, id, node);
    loading.add(pane);
    renderState(pane, 'loading', '加载中…', true);
    try {
      await loader(pane, host);
      loaded.add(pane);
    } catch (error) {
      renderState(pane, 'error', error?.message || '加载失败', !error?.message);
    } finally {
      loading.delete(pane);
    }
  }

  const showPane = pane => {
    for (const id of ADMIN_PANES) document.getElementById(id).hidden = id !== pane;
    for (const link of root.querySelectorAll('[data-admin-pane]')) {
      const active = link.dataset.adminPane === pane;
      link.classList.toggle('active', active);
      if (active) link.setAttribute('aria-current', 'page'); else link.removeAttribute('aria-current');
    }
    if (!loaded.has(pane)) void load(pane);
  };
  for (const link of root.querySelectorAll('[data-admin-pane]')) {
    link.addEventListener('click', event => { event.preventDefault(); showPane(link.dataset.adminPane); });
  }
  onLangChange(() => {
    for (const item of root.querySelectorAll('.admin-state[data-i18n-key]')) item.textContent = t(item.dataset.i18nKey);
    for (const item of root.querySelectorAll('.admin-retry')) item.textContent = t('重试');
  });

  const current = () => (ADMIN_PANES.find(id => !document.getElementById(id).hidden) || ADMIN_PANES[0]);
  hooks.admin = {
    ...(hooks.admin || {}),
    loaded: pane => loaded.has(pane || current()),
    showPane,
    onShow: () => { const pane = current(); if (!loaded.has(pane)) void load(pane); },
  };
}

async function defaultLoader(ctx, pane, host) {
  const model = await loadModel();
  if (pane === 'admin-pane-runtime') return loadRuntime(ctx, model, host);
  if (pane === 'admin-pane-updates') return loadUpdates(ctx, host);
  return loadPlatform(ctx, model, host);
}

// 软件更新：版本来自包内 app-version.json，检查走设备鉴权的 /api/mobile/update-check（tag app-v*）。
// 下载安装由原生 AutoloopUpdate 插件完成（下载 → sha256 校验 → 系统安装界面），点「安装」的永远是用户。
async function loadUpdates(ctx, host) {
  const { readAppVersion, requestUpdateCheck, updateView, updateBridge, installUpdate } = await import('../update.mjs');
  const current = await readAppVersion();
  let lastResult = null;
  let checking = false;
  const row = el('div', 'admin-update-row');
  const info = el('div', 'admin-update-info');
  const name = el('div', 'admin-update-name');
  const sub = el('div', 'admin-update-sub');
  info.append(name, sub);
  const badge = el('span', 'admin-update-badge');
  const check = el('button', 'admin-update-check primary');
  check.type = 'button';
  const result = el('div', 'admin-update-result');
  result.setAttribute('aria-live', 'polite');
  result.hidden = true;
  row.append(info, badge);
  host.replaceChildren(row, check, result);

  const paint = view => {
    badge.textContent = view.badge;
    badge.dataset.tone = view.tone;
    result.dataset.tone = view.tone;
    result.hidden = false;
    const nodes = [el('p', 'admin-update-title', view.title)];
    if (view.tone === 'new') {
      if (view.notes) nodes.push(el('pre', 'admin-update-notes', view.notes));
      const actions = el('div', 'admin-update-actions');
      const bridge = updateBridge();
      if (view.installable && bridge) {
        const install = el('button', 'primary admin-update-install', t('下载并安装'));
        install.type = 'button';
        const state = el('p', 'admin-update-state');
        state.setAttribute('role', 'status');
        install.addEventListener('click', async () => {
          install.disabled = true; state.dataset.messageKey = '正在下载并校验…'; state.textContent = t(state.dataset.messageKey);
          const outcome = await installUpdate(bridge, view.apk);
          install.disabled = false;
          state.dataset.messageKey = outcome.status === 'started' ? '安装包已校验，请在系统安装界面点「安装」。' : outcome.message;
          state.textContent = t(state.dataset.messageKey);
        });
        actions.append(install);
        nodes.push(actions, state, el('p', 'admin-update-hint', t('下载后校验 sha256，通过才调起系统安装界面；覆盖安装会保留数据（须与当前包同一签名）。')));
      } else {
        if (view.blocked) nodes.push(el('p', 'admin-update-hint', view.blocked));
        else if (!bridge) nodes.push(el('p', 'admin-update-hint', t('当前环境不支持应用内安装，请到 release 页手动下载。')));
      }
      if (view.releaseUrl) {
        const link = el('a', 'admin-update-link', t('查看 release'));
        link.href = view.releaseUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
        nodes.push(link);
      }
    }
    result.replaceChildren(...nodes);
  };

  const refreshLanguage = () => {
    name.textContent = t('软件更新');
    sub.textContent = current ? t('nomoto 当前版本 v{0} · 来源 GitHub Releases（tag app-v*）', current) : t('无法读取本机 App 版本');
    check.textContent = t(checking ? '检查中…' : '检查更新');
    if (lastResult) {
      const view = updateView(lastResult, current, t);
      badge.textContent = view.badge;
      const title = result.querySelector('.admin-update-title');
      if (title) title.textContent = view.title;
      const install = result.querySelector('.admin-update-install');
      if (install) install.textContent = t('下载并安装');
      const installState = result.querySelector('.admin-update-state');
      if (installState?.dataset.messageKey) installState.textContent = t(installState.dataset.messageKey);
      const link = result.querySelector('.admin-update-link');
      if (link) link.textContent = t('查看 release');
      const hint = result.querySelector('.admin-update-hint');
      if (hint) hint.textContent = view.blocked || (install ? t('下载后校验 sha256，通过才调起系统安装界面；覆盖安装会保留数据（须与当前包同一签名）。') : t('当前环境不支持应用内安装，请到 release 页手动下载。'));
    } else badge.textContent = t('未检查');
  };
  refreshLanguage();
  onLangChange(refreshLanguage);
  const run = async () => {
    checking = true; check.disabled = true; refreshLanguage();
    try {
      lastResult = !current ? { status: 'error', error: 'unknown-version' } : await requestUpdateCheck(ctx.client, current);
      paint(updateView(lastResult, current, t));
    } finally { checking = false; check.disabled = false; refreshLanguage(); }
  };
  check.addEventListener('click', () => { void run(); });
}

// design:admin-restart —— 与网页 public/service-restart.mjs 逐字一致的文案与阶段（移动端静态服务下无法互引）。
export const RESTART_COPY = Object.freeze({
  console: { title: '确认重启控制台？', body: '网页和本机会话将短暂断连。Hub 和 worker 不会因此重启。有进行中的工作或安全状态无法确认时，将阻止重启。', confirm: '确认重启控制台', name: '控制台' },
  hub: { title: '确认重启 Hub 中台？', body: '中台连接将短暂中断，控制台不会重启；与 Hub 同进程的 worker 会一起重启。有进行中的工作，或 Hub 下还有无法确认的进程时，将阻止重启。', confirm: '确认重启 Hub', name: 'Hub 中台' },
});
const RESTART_PHASES = Object.freeze({ handoff: '正在交接给独立执行者', accepted: '已受理，正在复查空闲', restarting: '正在重启', verifying: '正在验证新进程与健康状态' });
const RESTART_ROWS = Object.freeze([
  ['console', '控制台', '网页和本机会话将短暂断连；不会重启 Hub 或 worker。'],
  ['hub', 'Hub 中台', '中台连接将短暂中断；不会重启控制台，与 Hub 同进程的 worker 会一起重启。有进行中的工作时会阻止操作。'],
]);
const RESTART_TIMEOUT_MS = 3 * 60 * 1000;

// 设备鉴权直连 /api/mobile/service-restart（与 session-limit 同一通道形态）；重启断连期间由轮询退避兜底。
async function restartCall(ctx, method, body, query = '') {
  let token;
  try { token = await ctx.client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) throw new Error('尚未绑定设备，请重新绑定后再操作');
  const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await globalThis.fetch(new URL(`/api/mobile/service-restart${query}`, ctx.client.origin).toString(), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  let payload = {};
  try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
  return { status: response.status, payload };
}

function renderRestartPanel(ctx, host) {
  const panel = el('section', 'card');
  panel.dataset.restartPanel = '';
  panel.append(el('h3', '', '服务重启'), el('p', 'hint', '分别操作；不会升级或切换版本'));
  const status = el('p', 'hint admin-restart-status');
  status.setAttribute('aria-live', 'polite');
  const buttons = new Map();
  let busy = false;
  const lock = value => { busy = value; for (const button of buttons.values()) button.disabled = value; };
  const show = lines => { status.textContent = lines.filter(Boolean).join('　'); };

  const dialog = el('dialog', 'admin-restart-dialog');
  const dlgTitle = el('h4'); const dlgBody = el('p', 'hint'); const dlgConfirm = el('button', 'core-action primary');
  const dlgCancel = el('button', 'core-action', '取消');
  dlgCancel.type = 'button';
  const dlgActs = el('div', 'admin-restart-acts'); dlgActs.append(dlgCancel, dlgConfirm);
  dialog.append(dlgTitle, dlgBody, dlgActs);
  let onConfirm = null;
  dlgCancel.addEventListener('click', () => dialog.close());
  dlgConfirm.addEventListener('click', () => { dialog.close(); onConfirm?.(); });
  const ask = (title, body, confirm, action) => { dlgTitle.textContent = title; dlgBody.textContent = body; dlgConfirm.textContent = confirm; onConfirm = action; dialog.showModal(); };

  async function follow({ requestId, operationId, target }) {
    const query = operationId ? `?operationId=${encodeURIComponent(operationId)}` : `?requestId=${encodeURIComponent(requestId)}`;
    const deadline = Date.now() + RESTART_TIMEOUT_MS;
    let delay = 1000;
    while (Date.now() < deadline) {
      let record = null;
      try { record = (await restartCall(ctx, 'GET', undefined, query)).payload; } catch { /* 控制台重启期间断连属预期，继续退避重连 */ }
      if (record && ['succeeded', 'failed'].includes(record.phase)) {
        lock(false);
        const name = RESTART_COPY[record.target || target]?.name || '服务';
        if (record.phase === 'succeeded') return show([`${name}重启完成：已确认新进程与健康状态。`]);
        return show([record.blocked ? `暂不能重启：${record.reason}，服务未停止。` : `未能确认重启成功：${record.reason || '请查看控制台日志。'}`]);
      }
      show([`${RESTART_COPY[record?.target || target]?.name || '服务'}重启进行中：${record ? RESTART_PHASES[record.phase] || record.phase : '连接中断，正在自动重连…'}`]);
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = record ? 1000 : Math.min(delay * 1.5, 5000);
    }
    lock(false);
    show(['等待超时：未能在 3 分钟内确认结果，请在控制台查看 service-restart 日志。']);
  }

  async function submit(target, force = false) {
    const requestId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`;
    lock(true);
    show([`${RESTART_COPY[target].name}重启进行中：正在提交…`]);
    let result;
    try { result = await restartCall(ctx, 'POST', { target, requestId, ...(force ? { force: true } : {}) }); }
    catch { return follow({ requestId, target }); } // 控制台可能在返回前就已重启：按请求编号读回
    const { status: code, payload } = result;
    if (code === 202) return follow({ requestId, operationId: payload.operationId, target });
    if (code === 409 && payload.operationId && payload.phase !== 'blocked') return follow({ operationId: payload.operationId, target });
    if (code === 409 && !force) {
      lock(false);
      // 空闲门禁阻止 → 强制重启逃生口（2026-12-07 主人授权）：列出将被中断的工作，确认后带 force 重发。
      const items = Array.isArray(payload.blockers) && payload.blockers.length ? payload.blockers : [payload.reason || '安全状态无法确认'];
      ask(`强制重启${RESTART_COPY[target].name}？`, `将跳过空闲检查立即重启，以下工作会被中断且不会自动恢复：${items.join('；')}。`, '强制重启', () => { void submit(target, true); });
      show([`暂不能重启：${payload.reason || payload.error || '有进行中的工作'}，服务未停止。`]);
      return;
    }
    lock(false);
    show([`未能重启：${payload.error || payload.reason || `请求失败（${code}）`}`]);
  }

  for (const [target, title, meta] of RESTART_ROWS) {
    const row = el('div', 'core-item admin-restart-row');
    const text = el('div'); text.append(el('strong', '', title), el('div', 'core-meta', meta));
    const button = el('button', 'core-action', `重启${target === 'hub' ? ' Hub 中台' : '控制台'}`);
    button.type = 'button';
    button.dataset.restartTarget = target;
    button.addEventListener('click', () => {
      const copy = RESTART_COPY[target];
      ask(copy.title, copy.body, copy.confirm, () => { void submit(target); });
    });
    buttons.set(target, button);
    row.append(text, button);
    panel.append(row);
  }
  panel.append(status, dialog);
  host.append(panel);
  // 首屏：不支持则整面板改房态；有进行中操作则接管轮询。
  void (async () => {
    try {
      const { payload } = await restartCall(ctx, 'GET');
      if (payload.supported === false) { for (const button of buttons.values()) button.remove(); show(['当前运行环境不支持安全重启（仅 macOS launchd 与 Linux 用户 systemd 的受管安装）。']); return; }
      if (payload.active) { lock(true); void follow({ operationId: payload.active.operationId, target: payload.active.target }); }
    } catch { /* 读不到时保持可操作，提交时由服务端判定 */ }
  })();
}

async function loadRuntime(ctx, model, host) {
  let snapshot;
  try {
    const state = await ctx.client.api('state');
    const ok = state && typeof state === 'object' && !Array.isArray(state);
    snapshot = { available: { state: ok }, errors: ok ? {} : { state: '状态数据格式不正确' }, state: ok ? state : null };
  } catch (error) {
    snapshot = { available: { state: false }, errors: { state: String(error?.message || error || '读取失败') }, state: null };
  }
  const view = model.buildAdminRuntime(snapshot);
  const env = el('section', 'card');
  env.append(el('h3', '', '运行环境'));
  if (!view.environment.length) env.append(el('p', 'hint', view.environmentReason));
  for (const item of view.environment) {
    const row = el('div', 'core-item');
    row.dataset.env = item.name;
    row.append(el('strong', '', item.name), el('span', 'core-meta', `${item.kind} · ${item.statusLabel}`));
    env.append(row);
  }
  host.replaceChildren();
  renderRestartPanel(ctx, host);
  host.append(env);
  const section = el('section', 'card');
  section.append(el('h3', '', '会话收口自检'), el('p', 'hint', '自动检查会话的收尾事项'));
  const status = el('p', 'hint');
  status.setAttribute('aria-live', 'polite');
  const toggle = el('button', 'session-closeout-toggle');
  toggle.type = 'button';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', '会话收口自检');
  const retry = el('button', 'core-action', '重试');
  retry.type = 'button';
  let enabled = null;
  const render = (message = '') => {
    toggle.disabled = enabled === null;
    toggle.setAttribute('aria-checked', String(enabled === true));
    status.textContent = message || (enabled === null ? '状态未知' : enabled ? '已开启' : '已关闭');
    retry.hidden = enabled !== null;
  };
  const call = async (method, body) => {
    const token = await ctx.client.tokenStore.get();
    if (!token) throw new Error('尚未绑定设备');
    const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (body) headers['content-type'] = 'application/json';
    const response = await fetch(new URL('/api/mobile/session-closeout-setting', ctx.client.origin), { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    const data = await response.json();
    if (!response.ok || typeof data.enabled !== 'boolean') throw new Error(data?.error || '读取失败');
    return data.enabled;
  };
  const load = async () => {
    try { enabled = await call('GET'); render(); }
    catch { enabled = null; render('无法读取设置，请重试'); }
  };
  retry.addEventListener('click', () => { void load(); });
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    try { enabled = await call('PUT', { enabled: !enabled }); render(); }
    catch { enabled = null; render('无法确认保存结果，请重试读取'); }
  });
  section.append(toggle, status, retry);
  host.append(section);
  render('正在读取设置');
  await load();
}

let activeQuota = null;
async function loadPlatform(ctx, model, host) {
  activeQuota?.stop();
  const write = model.createCoreWrite(ctx.client);
  // 最大会话数：与网页版同一个 /api/session-limit（当前值/默认值/上下限同源）；设备鉴权后直接读写控制台。
  const limitCall = async (method, body) => {
    let token;
    try { token = await ctx.client.tokenStore.get(); } catch { token = null; }
    if (typeof token !== 'string' || !token) throw new Error('尚未绑定设备，请重新绑定后再操作');
    const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token };
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await globalThis.fetch(new URL('/api/mobile/session-limit', ctx.client.origin).toString(), { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    } catch { throw new Error(LIMIT_PROMPTS.unreachable); }
    let payload = {};
    try { payload = await response.json(); } catch { /* 非 JSON 响应用通用文案 */ }
    if (response.status === 400 && method === 'PUT' && limit) throw new Error(LIMIT_PROMPTS.outOfRange(limit));
    if (!response.ok) throw new Error(String(payload?.error || `${method === 'GET' ? '读取' : '保存'}失败（${response.status}），请重试`));
    return payload;
  };
  let raw = await write.getPlatformModels();
  let page = model.buildAdminPlatformPage(raw);
  let draft = page.draft;
  let limit = null;
  let error = '';
  let notice = '';
  let confirming = false;
  let saving = false;
  let limitError = '';
  let limitDraft = '';
  let limitSaving = false;
  const loadLimit = async () => {
    try { limit = await limitCall('GET'); limitDraft = String(limit.maxSessions); limitError = ''; }
    catch (failure) { limitError = String(failure?.message || LIMIT_PROMPTS.unreachable); }
  };
  await loadLimit();

  // 套餐余量：看当前连接的那台机器；独立请求与局部替换，失败不影响平台配置。
  const quota = model.createPlanQuotaController({
    fetchQuota: async force => {
      const token = await ctx.client.tokenStore.get();
      const response = await globalThis.fetch(new URL(`/api/mobile/api/plan-quota${force ? '?refresh=1' : ''}`, ctx.client.origin).toString(), { headers: { accept: 'application/json', 'x-device-token': String(token || '') } });
      if (!response.ok) throw Object.assign(new Error('套餐余量读取失败'), { status: response.status });
      return response.json();
    },
    onChange: () => model.placePlanQuota(host, quotaCard()),
    isActive: () => host.getClientRects().length > 0 && document.visibilityState !== 'hidden',
  });
  activeQuota = quota;
  const quotaCard = () => model.renderPlanQuota(quota.payload(), {
    toolNames: Object.fromEntries(page.platforms.map(platform => [platform.id, platform.name])), busy: quota.busy(), onRefresh: () => { void quota.refresh(true); },
    sectionClass: 'card', buttonClass: 'core-action',
  });
  const rerender = () => host.replaceChildren(...render());
  const change = mutate => { mutate(draft); error = ''; notice = ''; confirming = false; rerender(); };
  const select = (options, value, label, onChange, disabled = new Set()) => {
    const node = el('select');
    node.setAttribute('aria-label', label);
    for (const [optionValue, text] of options) {
      const option = el('option', '', text);
      option.value = optionValue;
      option.disabled = disabled.has(optionValue);
      option.selected = optionValue === value;
      node.append(option);
    }
    if (!options.some(([optionValue]) => optionValue === value)) {
      const missing = el('option', '', value ? `${value}（不可用）` : '请选择');
      missing.value = value || '';
      missing.selected = true;
      missing.disabled = true;
      node.prepend(missing);
    }
    node.addEventListener('change', () => onChange(node.value));
    return node;
  };
  const field = (label, control) => { const wrap = el('label', 'admin-field'); wrap.append(el('span', 'core-meta', label), control); return wrap; };

  function render() {
    const nodes = [quotaCard()].filter(Boolean);
    const sw = el('section', 'card');
    const toggle = el('button', `core-action${draft.enabled ? ' primary' : ''}`, draft.enabled ? '按档位选模型：已开启' : '按档位选模型：已关闭');
    toggle.type = 'button';
    toggle.dataset.adminToggle = '';
    toggle.setAttribute('role', 'switch');
    toggle.setAttribute('aria-checked', String(draft.enabled));
    toggle.addEventListener('click', () => change(d => { d.enabled = !d.enabled; }));
    sw.append(el('h3', '', '平台与模型'), toggle, el('p', 'hint', '关闭后立即恢复：每个平台用自己的默认模型，无需重启。'));
    nodes.push(sw);

    const limitCard = el('section', 'card');
    limitCard.append(el('h3', '', '最大会话数'));
    if (!limit) limitCard.append(el('p', 'hint', '未读取到当前上限，请重试或检查控制台连接'));
    else {
      limitCard.append(el('p', 'hint', `当前上限 ${limit.maxSessions} 个 · ${LIMIT_PROMPTS.defaults(limit)}`));
      const input = el('input');
      input.type = 'number';
      input.min = String(limit.min);
      input.max = String(limit.max);
      input.step = '1';
      input.value = limitDraft;
      input.setAttribute('aria-label', '最大会话数');
      input.dataset.adminMaxSessions = '';
      input.addEventListener('input', () => { limitDraft = input.value; limitError = ''; });
      const save = el('button', 'core-action primary', limitSaving ? '正在保存…' : '保存上限');
      save.type = 'button';
      save.dataset.adminMaxSessionsSave = '';
      save.disabled = limitSaving;
      save.addEventListener('click', () => { void submitLimit(); });
      limitCard.append(field('最大会话数', input), save);
      if (limit.warning) limitCard.append(el('p', 'hint', `配置回退原因：${limit.warning}`));
    }
    if (limitError) {
      const box = el('p', 'status error', limitError); box.setAttribute('role', 'alert'); box.dataset.adminLimitError = ''; limitCard.append(box);
      // design:maxsessions-retry 读取或保存失败都可点重试；输入值（limitDraft）保留不清空。
      const retry = el('button', 'core-action admin-limit-retry', LIMIT_PROMPTS.retry);
      retry.type = 'button'; retry.dataset.adminLimitRetry = '';
      retry.addEventListener('click', () => { void (limit ? submitLimit() : loadLimit().then(rerender)); });
      limitCard.append(retry);
    }
    limitCard.append(el('p', 'hint', '只影响之后新建的会话，已打开的会话不受影响。'));
    nodes.push(limitCard);

    const plat = el('section', 'card');
    plat.append(el('h3', '', '平台分档模型'));
    if (page.empty) plat.append(el('p', 'hint', page.emptyReason));
    for (const platform of page.platforms) {
      const box = el('div', 'core-card');
      box.dataset.platform = platform.id;
      const title = el('strong', '', platform.name);
      box.append(title);
      if (platform.isNew) title.append(document.createTextNode(' '), el('span', 'core-status good', '新发现'));
      box.append(el('p', 'core-meta', `默认：${platform.defaultModel}${platform.models ? ` · ${platform.modelCount} 个可选模型` : ' · 读不到模型清单，请手填'}`));
      if (platform.runtimeValidation) {
        box.append(el('p', 'core-meta', `登录：${platform.authStatus === 'unknown' ? '无法核实' : platform.authStatus} · 默认模型：${model.runtimeValidationSummary(platform.runtimeValidation.models[platform.defaultModel])}`));
        if (platform.unavailableReason) box.append(el('p', 'core-meta', platform.unavailableReason));
      }
      for (const [tier, label] of model.ADMIN_ALL_TIERS) {
        const optional = tier === 'xhigh';
        const value = draft.platforms[platform.id]?.[tier] || '';
        const setValue = next => change(d => { d.platforms[platform.id] = { ...(d.platforms[platform.id] || {}), [tier]: next }; });
        let control;
        if (platform.models && platform.modelStatus !== 'catalog-unavailable') control = select([['', optional ? '未配置（选填）' : '未配置'], ...model.modelChoiceOptions(platform)], value, `${platform.name} ${label}`, setValue);
        else {
          control = el('input');
          control.value = value;
          control.placeholder = optional ? '未配置 = 不启用专家档' : '未配置 = 平台默认';
          control.setAttribute('aria-label', `${platform.name} ${label}`);
          control.addEventListener('change', () => setValue(control.value.trim()));
        }
        const wrap = field(label, control);
        wrap.dataset.tier = tier;
        box.append(wrap);
        if (platform.runtimeValidation) box.append(el('p', 'core-meta', model.runtimeValidationSummary(platform.runtimeValidation.models[value] || { requestedModel: value })));
      }
      plat.append(box);
    }
    plat.append(el('p', 'hint', '专家档（选填）独立于三档：留空不影响保存，也绝不生成专家档的自动开发/审阅规则；填了须先配齐三档（保存时校验），仅供设计/普通会话手动选用。'));
    nodes.push(plat);

    const billing = el('section', 'card');
    billing.append(el('h3', '', '平台计费方式'), el('p', 'hint', '按当前机器使用的账号选择'));
    for (const platform of page.platforms) {
      billing.append(field(platform.name, select([['unknown', '尚未设置'], ['subscription', '套餐'], ['pay-as-you-go', '按量计费']],
        draft.billingByPlatform[platform.id], `${platform.name} 计费方式`, value => change(d => { d.billingByPlatform[platform.id] = value; }))));
    }
    nodes.push(billing);

    const roles = el('section', 'card');
    roles.append(el('h3', '', '工作分配'), el('p', 'hint', '主平台被频限拦住时自动切备用平台，档位不变'));
    for (const row of model.ADMIN_ROLE_ROWS) {
      const box = el('div', 'core-card');
      box.dataset.role = row.key;
      box.append(el('strong', '', row.title), el('p', 'core-meta', row.hint));
      if (row.session) {
        const options = page.platforms.map(p => { const reason = model.assignmentReason(p, row.key, draft); return [p.id, reason ? `${p.name}（${reason}）` : p.name]; });
        const disabled = new Set(page.platforms.filter(p => model.assignmentReason(p, row.key, draft)).map(p => p.id));
        box.append(field('平台', select(options, draft.sessions[row.key]?.platform, `${row.title}平台`, v => change(d => { d.sessions[row.key].platform = v; }), disabled)));
        box.append(el('p', 'hint', '不适用：会话中途不换平台'));
      } else {
        for (const side of ['primary', 'fallback']) {
          const options = page.platforms.map(p => { const reason = model.assignmentReason(p, row.key, draft); return [p.id, reason ? `${p.name}（${reason}）` : p.name]; });
          const disabled = new Set(page.platforms.filter(p => model.assignmentReason(p, row.key, draft)).map(p => p.id));
          box.append(field(side === 'primary' ? '主平台' : '备用平台', select(options, draft.roles[row.key]?.[side], `${row.title}${side === 'primary' ? '主平台' : '备用平台'}`, v => change(d => { d.roles[row.key][side] = v; }), disabled)));
        }
      }
      if (row.auto) box.append(el('span', 'core-status', row.auto));
      else {
        const target = draft.sessions[row.key];
        // 调度会话只认三档（默认低档 light）；设计/普通会话可选专家档 xhigh。
        const tierOptions = row.key === 'coord' ? model.ADMIN_TIERS : model.ADMIN_SESSION_TIERS;
        box.append(field('档位', select(tierOptions, target?.tier, `${row.title}档位`, v => change(d => { d.sessions[row.key].tier = v; }))));
        if ((row.key === 'design' || row.key === 'normal') && model.effectiveAdminSessionTier(draft, row.key).fellBack) {
          const fallbackHint = el('p', 'hint', `所选平台未配置专家档：新建${row.title}将回退高档（heavy）。`);
          fallbackHint.dataset.tierFallbackHint = row.key;
          box.append(fallbackHint);
        }
      }
      roles.append(box);
    }
    roles.append(el('p', 'hint', '新建会话默认档位：设计会话默认专家档 xhigh（所选平台未配时回退高档）、普通会话默认中档、调度会话默认低档且只认三档；新建会话时也可单次改选模型档位。'));
    nodes.push(roles);

    const floors = el('section', 'card');
    floors.append(el('h3', '', '不会降档的情况'));
    for (const text of page.floors) floors.append(el('p', 'hint', text));
    nodes.push(floors);

    const preview = el('section', 'card');
    preview.append(el('h3', '', '派发预览'));
    for (const line of model.adminPreviewLines(raw, draft)) preview.append(el('p', 'core-meta', line));
    nodes.push(preview);

    if (error) { const box = el('p', 'status error', error); box.setAttribute('role', 'alert'); box.dataset.adminError = ''; nodes.push(box); }
    if (notice) { const box = el('p', 'status', notice); box.dataset.adminNotice = ''; nodes.push(box); }
    nodes.push(el('p', 'hint', page.lastSaved ? `最近保存：${page.lastSaved.at || '未知'} · 备份 ${page.lastSaved.backup}` : '尚未保存过：表中为建议值'));

    const actions = el('div', 'core-actions');
    if (!confirming) {
      const save = el('button', 'core-action primary', '保存');
      save.type = 'button';
      save.dataset.adminSave = '';
      save.addEventListener('click', () => { confirming = true; error = ''; notice = ''; rerender(); });
      actions.append(save);
    } else {
      const sure = el('div', 'card');
      sure.dataset.adminConfirm = '';
      sure.append(el('strong', '', '确认保存？'), el('p', 'hint', page.confirm));
      for (const line of model.adminPreviewLines(raw, draft)) sure.append(el('p', 'core-meta', line));
      const ok = el('button', 'core-action primary', saving ? '正在保存…' : '确认保存（自动备份）');
      ok.type = 'button';
      ok.dataset.adminConfirmSave = '';
      ok.disabled = saving;
      ok.addEventListener('click', () => { void submit(); });
      const cancel = el('button', 'core-action', '取消');
      cancel.type = 'button';
      cancel.dataset.adminCancel = '';
      cancel.disabled = saving;
      cancel.addEventListener('click', () => { confirming = false; rerender(); });
      sure.append(ok, cancel);
      nodes.push(sure);
    }
    nodes.push(actions);
    return nodes;
  }

  async function submitLimit() {
    const raw = String(limitDraft ?? '').trim();
    const value = Number(raw);
    if (!limit || !/^\d+$/.test(raw) || !Number.isInteger(value) || value < limit.min || value > limit.max) {
      limitError = limit ? LIMIT_PROMPTS.outOfRange(limit) : LIMIT_PROMPTS.unreachable; rerender(); return;
    }
    limitSaving = true; limitError = ''; rerender();
    try {
      const result = await limitCall('PUT', { maxSessions: value });
      limit = result; limitDraft = String(result.maxSessions); notice = LIMIT_PROMPTS.saved(result.maxSessions);
    } catch (failure) { limitError = String(failure?.message || '保存失败，请重试'); }
    finally { limitSaving = false; rerender(); }
  }

  async function submit() {
    saving = true;
    rerender();
    try {
      const result = await write.savePlatformModels(model.buildAdminSavePayload(draft));
      saving = false;
      confirming = false;
      notice = `已保存，备份 ${result?.backup || '无'}`;
      try { raw = await write.getPlatformModels(); page = model.buildAdminPlatformPage(raw); draft = page.draft; } catch { /* 已保存成功；刷新失败不丢提示 */ }
      rerender();
      void quota.refresh(false);
    } catch (failure) {
      saving = false;
      confirming = false;
      error = String(failure?.message || '保存失败，请重试'); // 失败保留 draft，表单内容不丢
      rerender();
    }
  }

  rerender();
  void quota.start();
}
