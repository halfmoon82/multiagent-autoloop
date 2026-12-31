// 套餐余量块：网页「平台与模型」与手机 App 共用同一份视图与刷新节奏，保证两端显示一致。
// 数据只来自控制台 /api/plan-quota 快照；所有文本走 textContent，不拼 HTML。
// 视图函数是纯函数；DOM 只在 renderPlanQuota / createPlanQuotaPanel 被调用时才碰。

export const PLAN_QUOTA_POLL_MS = 60_000;
export const PLAN_QUOTA_STATUS = Object.freeze({
  'needs-login': '需要登录', 'needs-install': '需要安装', unsupported: '暂不支持', 'no-credential': '找不到密钥', error: '查询失败',
});
const TOOL_NAMES = Object.freeze({ codex: 'Codex CLI', claude: 'Claude Code', antigravity: 'Antigravity', agy: 'Antigravity', workbuddy: 'WorkBuddy', codebuddy: 'WorkBuddy', gemini: 'Gemini CLI' });
// 命令行类服务商：账号以命令行登录为准，页面必须写明。
const CLI_LOGIN = Object.freeze({ openai: 'ChatGPT 账号', google: 'Antigravity（agy）', aliyun: '百炼命令行（bl）', volcengine: '方舟命令行（arkcli）' });
const CLI_INSTALL = Object.freeze({ ...CLI_LOGIN, openai: 'Codex 命令行（codex）' });
const spaced = value => (/^[\x21-\x7e]/.test(value) ? ` ${value}` : value); // 中文与西文之间留空格
const CLI_NOTE = '按命令行登录的账号查询';

function parts(date, timeZone) {
  const values = Object.fromEntries(new Intl.DateTimeFormat('zh-CN', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', weekday: 'short',
  }).formatToParts(date).map(part => [part.type, part.value]));
  return { ...values, clock: `${values.hour}:${values.minute}`, dayKey: `${values.year}-${values.month}-${values.day}` };
}
const validDate = iso => { const date = iso ? new Date(iso) : null; return date && Number.isFinite(date.getTime()) ? date : null; };

/** 客户端时区时间：当天「今天 HH:mm」，7 天内「周X HH:mm」，更远「M月D日 HH:mm」；无效值返回 ''。 */
export function formatQuotaTime(iso, now = new Date(), timeZone = undefined) {
  const date = validDate(iso);
  if (!date) return '';
  const at = parts(date, timeZone);
  if (at.dayKey === parts(now, timeZone).dayKey) return `今天 ${at.clock}`;
  const ahead = date.getTime() - now.getTime();
  return ahead > 0 && ahead < 7 * 86_400_000 ? `${at.weekday} ${at.clock}` : `${Number(at.month)}月${Number(at.day)}日 ${at.clock}`;
}

/** 一个账号的左侧标题与说明。toolNames 是当前页面已知的平台显示名（id → 名称）。 */
export function describePlanAccount(account, { toolNames = {}, now = new Date(), timeZone = undefined } = {}) {
  const tools = Array.isArray(account.tools) ? account.tools : [];
  const names = [...new Set(tools.map(id => TOOL_NAMES[id] || toolNames[id] || id))];
  const provider = account.providerName || '';
  const title = names.join('、') || provider || account.serviceHost || '未知服务';
  const cli = CLI_LOGIN[account.providerId];
  const notes = [];
  if (account.status === 'unsupported') {
    if (account.officialUrl) notes.push('没有查询命令，请到官网『套餐与用量』查看');
    else if (provider) notes.push(`${provider}，还不能自动查询余量`);
    else notes.push(account.serviceHost ? `接的是 ${account.serviceHost}，还不能查询它的余量` : '认不出它接的是哪家服务，不能查询余量');
    if (provider && account.serviceHost) notes.push(`服务地址：${account.serviceHost}`);
  } else {
    const shared = account.sharedAccount ? (tools.length === 2 ? '两个工具共用' : `${tools.length} 个工具共用`) : '';
    notes.push([names.length ? provider || '套餐' : '套餐', shared].filter(Boolean).join(' · '));
    if (account.status === 'needs-login') notes.push(`请在控制台所在电脑上登录${spaced(cli || '查询命令行')}`);
    else if (account.status === 'needs-install') notes.push(`请在控制台所在电脑上安装${spaced(CLI_INSTALL[account.providerId] || '查询命令行')}`);
    else if (account.status === 'no-credential') notes.push('控制台读不到这个工具使用的密钥');
    else if (account.status === 'error') notes.push(`${account.error?.message || '查询失败'}，还没有成功查到过`);
    else if (account.stale) notes.push(`刷新失败（${account.error?.message || '查询失败'}），显示的是${spaced(formatQuotaTime(account.lastSuccessAt, now, timeZone) || '上次')} 的结果`);
    if (cli) notes.push(CLI_NOTE);
  }
  return { title, notes, badge: PLAN_QUOTA_STATUS[account.status] || '', officialUrl: account.status === 'unsupported' && /^https:\/\//.test(account.officialUrl || '') ? account.officialUrl : '' };
}

/** 快照 → <section id="plan-quota">；没有可显示的套餐账号返回 null（整块不出现）。 */
export function renderPlanQuota(snapshot, { document: doc = globalThis.document, className = 'panel', headingTag = 'h2', toolNames = {}, refreshing = false, failed = false, onRefresh = () => {}, now = new Date() } = {}) {
  const accounts = Array.isArray(snapshot?.accounts) ? snapshot.accounts : [];
  if (!accounts.length) return null;
  const make = (tag, cls, value) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (value !== undefined) node.textContent = String(value);
    return node;
  };
  const mark = (node, name, value = '') => { node.setAttribute(name, value); return node; };

  const section = mark(make('section', `${className} plan-quota`), 'data-plan-quota');
  section.id = 'plan-quota';
  const head = make('div', 'plan-quota-head');
  const intro = make('div');
  const generated = validDate(snapshot.generatedAt);
  const meta = make('div', 'plan-quota-meta');
  meta.append(mark(make('span', '', `${generated ? parts(generated).clock : '--:--'} 更新，每分钟刷新`), 'data-plan-quota-updated'));
  if (failed) meta.append(make('span', 'plan-quota-failed', '；连接控制台失败，显示的是上次结果'));
  intro.append(make(headingTag, 'plan-quota-title', '套餐余量'), meta);
  const refresh = mark(make('button', 'plan-quota-button', '刷新'), 'data-plan-quota-refresh');
  refresh.type = 'button'; refresh.disabled = refreshing;
  refresh.addEventListener('click', onRefresh);
  head.append(intro, refresh);
  section.append(head);

  for (const account of accounts) {
    const view = describePlanAccount(account, { toolNames, now });
    const row = mark(mark(make('div', 'plan-quota-row'), 'data-plan-quota-account'), 'data-provider-id', account.providerId || 'unknown');
    const info = make('div', 'plan-quota-info');
    info.append(make('div', 'plan-quota-name', view.title), ...view.notes.map(note => make('div', 'plan-quota-meta', note)));
    row.append(info);
    if (view.badge) {
      const side = make('div', 'plan-quota-side');
      side.append(mark(make('span', 'plan-quota-status', view.badge), 'data-plan-quota-status', account.status));
      if (view.officialUrl) {
        const link = mark(make('a', 'plan-quota-button', '打开官网'), 'data-plan-quota-official');
        link.href = view.officialUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
        side.append(link);
      }
      row.append(side);
    }
    if (account.periods?.length) {
      const periods = make('div', 'plan-quota-periods');
      for (const period of account.periods) {
        const box = make('div', 'plan-quota-period');
        const line = make('div', 'plan-quota-line');
        line.append(make('span', '', period.label), mark(make('b', '', `${period.remaining}%`), 'data-plan-quota-remaining'));
        const bar = make('div', 'plan-quota-bar'); const fill = make('i');
        bar.setAttribute('aria-hidden', 'true'); fill.style.width = `${period.remaining}%`; bar.append(fill);
        const reset = make('div', 'plan-quota-meta');
        const time = formatQuotaTime(period.resetAt, now);
        reset.append(mark(make('span', '', time || '没有提供重置时间'), 'data-plan-quota-reset'));
        if (time) reset.append(make('span', '', ' 重置'));
        box.append(line, bar, reset); periods.append(box);
      }
      row.append(periods);
    }
    section.append(row);
  }
  return section;
}

/**
 * 余量块控制器：打开页面即查询，可见期间每 60 秒刷新，手动刷新带 refresh=1。
 * fetchQuota(refresh) 取快照；isVisible() 判断页面是否正在看；place(section) 把首次出现的块插入页面。
 * 余量失败只影响本块，不向外抛错。
 */
export function createPlanQuotaPanel({ fetchQuota, isVisible, place, renderOptions = () => ({}), sourceKey = () => '' }) {
  let snapshot = null; let section = null; let source = null;
  let failed = false; let refreshing = false; let seq = 0; let lastAt = 0; let timer = null;

  function paint() {
    const next = renderPlanQuota(snapshot, { ...renderOptions(), refreshing, failed, onRefresh: () => { void load(true); } });
    const focused = section?.contains(document.activeElement);
    if (section?.isConnected) { if (next) section.replaceWith(next); else section.remove(); }
    else if (next) place(next);
    section = next;
    if (focused) section?.querySelector('[data-plan-quota-refresh]')?.focus({ preventScroll: true });
  }

  async function load(refresh = false) {
    const run = ++seq; const from = sourceKey();
    // 换了一台控制台：先清掉上一台的数值，不能张冠李戴。
    if (source !== null && source !== from) { snapshot = null; failed = false; paint(); }
    source = from; lastAt = Date.now();
    if (refresh) { refreshing = true; paint(); }
    let next = null;
    try { next = await fetchQuota(refresh); } catch { next = null; }
    if (run !== seq) return; // 只认最后一次请求，旧响应不得覆盖新状态
    refreshing = false; failed = !next;
    if (next) snapshot = next;
    paint();
  }

  const onVisibility = () => { if (timer && isVisible() && Date.now() - lastAt >= PLAN_QUOTA_POLL_MS) void load(); };
  return {
    /** 进入页面（或保存配置后）调用：立即查询并开始定时刷新。 */
    open() {
      if (!timer) {
        timer = setInterval(() => { if (isVisible()) void load(); }, PLAN_QUOTA_POLL_MS);
        document.addEventListener('visibilitychange', onVisibility);
      }
      return load();
    },
    /** 当前块元素，供页面整体重绘时放回原位；没有可显示的账号时为 null。 */
    element: () => section,
    dispose() {
      seq += 1; clearInterval(timer); timer = null;
      document.removeEventListener('visibilitychange', onVisibility);
    },
  };
}
