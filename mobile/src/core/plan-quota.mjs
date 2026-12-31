// 套餐余量：网页端与手机端共用的文案、DOM 渲染与刷新控制器（两端必须显示一致，所以只此一份）。
// 数据只来自 GET /api/plan-quota；上游返回结构为合成模拟约定，未用官方套餐账号实测。
// 所有文本走 textContent，不拼 HTML；进度条宽度走 CSSOM（页面 CSP 禁止内联 style 属性）。

export const PLAN_QUOTA_STATUS_LABEL = Object.freeze({
  'needs-login': '需要登录', 'needs-install': '需要安装', unsupported: '暂不支持', 'no-credential': '找不到密钥', error: '查询失败',
});
const TOOL_NAMES = { codex: 'Codex CLI', claude: 'Claude Code', antigravity: 'Antigravity', codebuddy: 'WorkBuddy', workbuddy: 'WorkBuddy' };
const CLI_NAMES = { openai: 'Codex', google: 'Antigravity', aliyun: '百炼', volcengine: '方舟' };
const LOGIN_NAMES = { openai: ' ChatGPT 账号', google: ' Google 账号', aliyun: '百炼命令行', volcengine: '方舟命令行' };
const CLI_NOTE = '按命令行登录的账号查询';
const DAY_MS = 24 * 60 * 60 * 1000;

function dateParts(value, timeZone) {
  const date = value == null || value === '' ? null : new Date(value);
  if (!date || Number.isNaN(date.getTime())) return null;
  const parts = new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone,
  }).formatToParts(date);
  const part = type => parts.find(item => item.type === type)?.value ?? '';
  return { time: date.getTime(), day: `${part('year')}-${part('month')}-${part('day')}`, month: part('month'), date: part('day'), weekday: part('weekday'), clock: `${part('hour').padStart(2, '0')}:${part('minute').padStart(2, '0')}` };
}

export const formatClock = (iso, { timeZone } = {}) => dateParts(iso, timeZone)?.clock || '';

/** 当天「今天 HH:mm」，未来 7 天内「周X HH:mm」，其余「M月D日 HH:mm」。 */
export function formatQuotaTime(iso, { now = new Date(), timeZone } = {}) {
  const target = dateParts(iso, timeZone);
  const current = dateParts(now, timeZone);
  if (!target) return '';
  if (target.day === current.day) return `今天 ${target.clock}`;
  const ahead = target.time - current.time;
  if (ahead > 0 && ahead < 7 * DAY_MS) return `${target.weekday} ${target.clock}`;
  return `${target.month.replace('月', '')}月${target.date.replace('日', '')}日 ${target.clock}`;
}

export function quotaAccountText(account, { toolNames = {}, now, timeZone } = {}) {
  const { providerId, providerName, serviceHost, status } = account;
  const tools = account.tools || [];
  const title = tools.map(id => TOOL_NAMES[id] || toolNames[id] || id).join('、') || providerName || serviceHost || '未知服务';
  const notes = [];
  if (status === 'ok') {
    notes.push(['openai', 'google'].includes(providerId) ? '套餐' : providerName);
  } else if (status === 'needs-login') {
    notes.push(`请在控制台所在电脑上登录${LOGIN_NAMES[providerId] || '对应命令行'}`);
  } else if (status === 'needs-install') {
    notes.push(`请在控制台所在电脑上安装${CLI_NAMES[providerId] || '对应'}命令行`);
  } else if (status === 'unsupported') {
    if (account.officialUrl) notes.push('没有查询命令，请到官网“套餐与用量”查看');
    else if (serviceHost) notes.push(`接的是 ${serviceHost}，还不能查询它的余量`);
    else notes.push(providerName, '还不能查询它的余量');
  } else {
    notes.push(providerName, status === 'no-credential' ? '没有找到这个工具的密钥' : account.error?.message || '查询失败');
  }
  if (tools.length > 1) notes.push(tools.length === 2 ? '两个工具共用' : `${tools.length} 个工具共用`);
  if (CLI_NAMES[providerId]) notes.push(CLI_NOTE);
  if (account.stale) {
    const time = formatQuotaTime(account.lastSuccessAt, { now, timeZone }).replace(/^今天 /, '');
    notes.push(`刷新失败（${account.error?.message || '查询失败'}），显示的是 ${time} 的结果`);
  }
  return { title, note: notes.filter(Boolean).join(' · ') };
}

/** 没有可显示的账号时返回 null：整块不出现，不留空壳。 */
export function renderPlanQuota(payload, { document = globalThis.document, toolNames, onRefresh, busy = false, now, timeZone, sectionClass = 'panel', buttonClass = 'button secondary' } = {}) {
  if (!payload?.accounts?.length) return null;
  const el = (tag, className, text, attributes = {}) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = String(text);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
    return node;
  };
  const section = el('section', `${sectionClass} plan-quota`, undefined, { id: 'plan-quota', 'data-plan-quota': '' });
  const head = el('div', 'plan-quota-head');
  const heading = el('div');
  heading.append(el('h2', '', '套餐余量'), el('span', 'plan-quota-meta', `${formatClock(payload.generatedAt, { timeZone })} 更新，每分钟刷新`, { 'data-plan-quota-updated': '' }));
  const refresh = el('button', buttonClass, '刷新', { type: 'button', 'data-plan-quota-refresh': '' });
  if (busy) refresh.setAttribute('aria-busy', 'true'); // 不用 disabled，避免刷新时丢失键盘焦点；重复点击由控制器合并
  refresh.addEventListener('click', () => onRefresh?.());
  head.append(heading, refresh);
  section.append(head);
  for (const account of payload.accounts) {
    const row = el('div', 'plan-quota-row', undefined, { 'data-plan-quota-account': '', 'data-provider-id': account.providerId || 'unknown' });
    const { title, note } = quotaAccountText(account, { toolNames, now, timeZone });
    const info = el('div', 'plan-quota-info');
    info.append(el('div', 'plan-quota-name', title), el('div', 'plan-quota-meta', note));
    row.append(info);
    if (account.status === 'ok') {
      const periods = el('div', 'plan-quota-periods');
      for (const period of account.periods) {
        const box = el('div', 'plan-quota-period');
        const line = el('div', 'plan-quota-line');
        line.append(el('span', '', period.label), el('b', '', `${period.remaining}%`, { 'data-plan-quota-remaining': '' }));
        const bar = el('div', 'plan-quota-bar', undefined, { role: 'progressbar', 'aria-label': period.label, 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': period.remaining });
        const fill = el('i');
        fill.style.width = `${period.remaining}%`;
        bar.append(fill);
        const reset = el('div', 'plan-quota-meta');
        const time = formatQuotaTime(period.resetAt, { now, timeZone });
        reset.append(el('span', '', time || '重置时间未提供', { 'data-plan-quota-reset': '' }));
        if (time) reset.append(document.createTextNode(' 重置'));
        box.append(line, bar, reset);
        periods.append(box);
      }
      row.append(periods);
    } else {
      const side = el('div', 'plan-quota-side');
      side.append(el('span', 'plan-quota-status', PLAN_QUOTA_STATUS_LABEL[account.status] || PLAN_QUOTA_STATUS_LABEL.error, { 'data-plan-quota-status': account.status }));
      if (account.status === 'unsupported' && /^https:\/\//.test(account.officialUrl || '')) {
        side.append(el('a', buttonClass, '打开官网', { 'data-plan-quota-official': '', href: account.officialUrl, target: '_blank', rel: 'noopener noreferrer' }));
      }
      row.append(side);
    }
    section.append(row);
  }
  return section;
}

/** 页面内局部替换余量块，不重绘旁边正在编辑的表单；始终放在最上方。 */
export function placePlanQuota(root, next) {
  const current = root.querySelector('#plan-quota');
  if (current && next) {
    const focused = current.contains(root.ownerDocument.activeElement);
    current.replaceWith(next);
    if (focused) next.querySelector('[data-plan-quota-refresh]')?.focus({ preventScroll: true });
  } else if (next) root.prepend(next);
  else current?.remove();
}

/**
 * 打开即查，停留期间每 60 秒查一次；离开页面不查，回来时若已超过 60 秒则在下个检查点补查。
 * 间隔从上次完成时起算，保证晚于服务端 60 秒缓存到期。请求失败保留上次内容，不影响页面其他功能。
 */
export function createPlanQuotaController({ fetchQuota, onChange, isActive = () => true, now = () => Date.now(), intervalMs = 60_000, tickMs = 5_000, setTimer = setInterval, clearTimer = clearInterval }) {
  let payload = null; let inflight = null; let queued = null; let timer = null; let finishedAt = 0; let stopped = false;
  const changed = () => { if (!stopped) onChange(); };
  function run(force) {
    const current = { force };
    inflight = current;
    current.promise = (async () => {
      try { payload = await fetchQuota(force); }
      catch (error) { if (error?.status === 401) payload = null; }
      finally { finishedAt = now(); inflight = null; }
      changed();
    })();
    changed();
    return current.promise;
  }
  function refresh(force = true) {
    if (!inflight) return run(force);
    if (!force || inflight.force) return inflight.promise;
    // 自动查询可能只拿到缓存；手动刷新排在它后面补发一次。
    queued ??= inflight.promise.then(() => { queued = null; return refresh(true); });
    return queued;
  }
  return {
    refresh,
    start() {
      stopped = false;
      if (timer === null) {
        timer = setTimer(() => { if (!inflight && now() - finishedAt >= intervalMs && isActive()) void refresh(false); }, tickMs);
        timer?.unref?.();
      }
      return refresh(false);
    },
    stop() { stopped = true; if (timer !== null) clearTimer(timer); timer = null; },
    payload: () => payload,
    busy: () => Boolean(inflight),
  };
}
