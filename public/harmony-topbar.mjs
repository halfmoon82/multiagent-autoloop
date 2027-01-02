// 鸿蒙壳顶栏、导航显隐与双面 √2:1 折叠态（html[data-shell="harmony"] 严格隔离）
export const isHarmonyShell = () => document.documentElement.dataset.shell === 'harmony';

export function initHarmonyShellFlag() {
  if (new URLSearchParams(location.search).get('shell') === 'harmony') {
    document.documentElement.dataset.shell = 'harmony';
  }
}

// Pura X Max 窗口折叠态（600vp 阈值）：兼容真机 vp 视口与 1264×1848 外屏 / 2584×1828 & 1828×2584 内屏物理像素仿真
export function computeHarmonyFoldMode() {
  const w = window.innerWidth || document.documentElement.clientWidth || 0;
  const h = window.innerHeight || document.documentElement.clientHeight || 0;
  const dpr = window.devicePixelRatio || 1;
  const vpWidth = (dpr < 2 && Math.max(w, h) >= 1800 && Math.min(w, h) >= 1200) ? (w / 3.04) : w;
  return vpWidth < 600 ? 'outer' : 'inner';
}

const isHarmonyTextField = node => !!node && node.matches?.('textarea, input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]), [contenteditable=""], [contenteditable="true"]');

export function createHarmonyTopbar({ onSync } = {}) {
  let nativeState;
  let consoleSelect;
  let lastRouteState;
  let renderedConnectionText;
  let webConnectionText;
  let spendingNote;
  let polling = false;

  function syncConnection() {
    if (!isHarmonyShell()) return;
    const connection = document.getElementById('connection');
    if (!connection) return;
    if (connection.textContent !== renderedConnectionText) webConnectionText = connection.textContent;
    const online = connection.classList.contains('online');
    const offline = connection.classList.contains('offline');
    if (nativeState && nativeState.routeState !== 'offline') lastRouteState = nativeState.routeState;
    const route = { 'custom-domain': '自有域名', p2p: '点对点', relay: '官方中转' }[lastRouteState] || '在线';
    const status = nativeState?.offline || (offline && !/重连/.test(webConnectionText)) ? 'offline' : online ? 'online' : 'reconnecting';
    const text = status === 'offline' ? '已断开' : status === 'online' ? route : '重连中';
    connection.dataset.harmonyStatus = status;
    renderedConnectionText = text;
    if (connection.textContent !== text) {
      const dot = connection.querySelector('.dot') || document.createElement('span');
      dot.className = 'dot';
      connection.replaceChildren(dot, document.createTextNode(text));
    }
  }

  function syncOverview() {
    if (!isHarmonyShell()) return;
    const summary = document.getElementById('summary');
    if (!summary) return;
    const done = [...summary.querySelectorAll('.metric')].find(card => card.querySelector('.metric-label')?.textContent === '今日完成');
    const note = done?.querySelector('.metric-note');
    const usage = note?.textContent.match(/^输入与输出合计 (.+) Token · 今日费用 (.+)$/);
    let row = document.getElementById('harmony-overview-spending');
    if (usage) {
      if (!row) {
        row = document.createElement('div');
        row.id = 'harmony-overview-spending';
        summary.before(row);
      }
      spendingNote = usage[0];
      row.textContent = `今日费用 ${usage[2]} · Token ${usage[1]}`;
      note.textContent = '今天已完成的轮次';
    }
    if (row) row.hidden = !note;
  }

  async function performAction(action, consoleId) {
    try {
      const result = await window.nomotoHarmonyNative?.topbarAction(action, consoleId);
      if (!result?.ok) throw new Error('操作未完成');
    } catch {
      window.alert('本机操作未完成，请重试');
    }
    await refreshNativeState();
  }

  async function refreshNativeState() {
    if (polling || document.visibilityState === 'hidden' || !isHarmonyShell() || !window.nomotoHarmonyNative?.topbarState) return;
    polling = true;
    try {
      const state = await window.nomotoHarmonyNative.topbarState();
      if (!Array.isArray(state?.tabs) || !isHarmonyShell()) return;
      nativeState = state;
      if (document.activeElement !== consoleSelect) {
        const options = [...state.tabs.map(tab => new Option(tab.title, tab.consoleId)), new Option('＋ 添加控制台', '+')];
        if (consoleSelect.options.length !== options.length || options.some((option, i) => {
          const current = consoleSelect.options[i];
          return current?.value !== option.value || current?.text !== option.text;
        })) consoleSelect.replaceChildren(...options);
        consoleSelect.value = state.activeConsoleId;
      }
      consoleSelect.disabled = false;
      for (const button of document.querySelectorAll('[data-harmony-topbar-action]')) button.disabled = false;
      document.querySelector('.topbar').dataset.fontScale = state.fontScale > 1 ? 'large' : state.fontScale < 1 ? 'compact' : 'standard';
      syncConnection();
    } catch { /* 原生桥暂不可用时保留上次状态 */ }
    finally { polling = false; }
  }

  function mountTopbar() {
    if (consoleSelect) return;
    const actions = document.querySelector('.header-actions');
    if (!actions) return;
    consoleSelect = document.createElement('select');
    consoleSelect.id = 'harmony-console-select';
    consoleSelect.setAttribute('aria-label', '切换控制台');
    consoleSelect.append(new Option('控制台', ''), new Option('＋ 添加控制台', '+'));
    consoleSelect.disabled = true;
    consoleSelect.addEventListener('change', () => {
      const target = consoleSelect.value;
      consoleSelect.value = nativeState?.activeConsoleId || '';
      if (target === '+') void performAction('add-console');
      else if (target) void performAction('switch-console', target);
    });
    actions.prepend(consoleSelect);
    for (const [action, label] of [['downloads', '下载'], ['settings', '设置']]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'button secondary';
      button.textContent = label;
      button.dataset.harmonyTopbarAction = action;
      button.disabled = true;
      button.addEventListener('click', () => void performAction(action));
      actions.append(button);
    }
    const connection = document.getElementById('connection');
    const connHelp = document.createElement('div');
    connHelp.id = 'harmony-conn-help';
    connHelp.className = 'harmony-conn-help';
    connHelp.hidden = true;
    connHelp.setAttribute('role', 'tooltip');
    const helpTitle = document.createElement('div');
    helpTitle.className = 'harmony-conn-help-title';
    helpTitle.textContent = '连接状态只看颜色，文字写连接方式';
    connHelp.append(helpTitle);
    for (const [tone, text] of [['green', '自有域名：已连接 · 点对点 · 自有域名'], ['green', '点对点：已连接 · 点对点直连'], ['green', '官方中转：已连接 · 经官方中转']]) {
      const row = document.createElement('div');
      row.className = 'harmony-conn-help-row';
      const dot = document.createElement('span');
      dot.className = 'harmony-conn-help-dot';
      dot.dataset.tone = tone;
      row.append(dot, document.createTextNode(text));
      connHelp.append(row);
    }
    const foot = document.createElement('div');
    foot.className = 'harmony-conn-help-foot';
    for (const [tone, text] of [['yellow', '超时后正在重连'], ['red', '超时后已断开']]) {
      const span = document.createElement('span');
      const dot = document.createElement('span');
      dot.className = 'harmony-conn-help-dot';
      dot.dataset.tone = tone;
      span.append(dot, document.createTextNode(text));
      foot.append(span);
    }
    connHelp.append(foot);
    document.body.append(connHelp);
    connection.tabIndex = 0;
    connection.title = '点击查看连接状态说明';
    const toggleHelp = open => {
      const next = open ?? connHelp.hidden;
      connHelp.hidden = !next;
      connection.setAttribute('aria-expanded', String(next));
    };
    connection.addEventListener('click', event => { event.stopPropagation(); toggleHelp(); });
    connection.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); toggleHelp(); } });
    document.addEventListener('click', event => { if (!connHelp.hidden && !connHelp.contains(event.target)) toggleHelp(false); });
    document.addEventListener('keydown', event => { if (event.key === 'Escape') toggleHelp(false); });
    new MutationObserver(syncConnection).observe(connection, { childList: true, attributes: true, attributeFilter: ['class'] });
    new MutationObserver(syncOverview).observe(document.getElementById('summary'), { childList: true });
    void refreshNativeState();
    window.setInterval(refreshNativeState, 2000);
  }

  function syncShell() {
    const harmony = isHarmonyShell();
    const dagNav = document.querySelector('.navigation [data-view="dag"]');
    if (dagNav) {
      dagNav.hidden = !harmony;
      dagNav.classList.toggle('nav-item', harmony);
      if (!harmony) { dagNav.classList.remove('active'); dagNav.removeAttribute('aria-current'); }
    }
    let fold = '';
    if (harmony) {
      mountTopbar();
      syncConnection();
      syncOverview();
      // 鸿蒙端全界面隐藏并禁用自建 .voice-mic，统一由系统输入法提供语音
      document.querySelectorAll('.voice-mic').forEach(btn => { btn.hidden = true; btn.disabled = true; });
      fold = computeHarmonyFoldMode();
      if (document.documentElement.getAttribute('data-fold-mode') !== fold) {
        document.documentElement.setAttribute('data-fold-mode', fold);
      }
      const consoleHost = document.querySelector(fold === 'inner' ? '.navigation' : '.header-actions');
      if (consoleSelect && consoleHost && consoleSelect.parentElement !== consoleHost) consoleHost.prepend(consoleSelect);
    } else {
      document.documentElement.removeAttribute('data-fold-mode');
      if (consoleSelect) {
        const note = [...document.querySelectorAll('#summary .metric-note')].find(node => node.textContent === '今天已完成的轮次');
        if (note && spendingNote) note.textContent = spendingNote;
        const connection = document.getElementById('connection');
        if (connection && connection.textContent === renderedConnectionText && webConnectionText !== undefined) {
          connection.replaceChildren(connection.querySelector('.dot'), document.createTextNode(webConnectionText));
        }
      }
    }
    onSync?.({ harmony, fold });
  }

  function bindLifecycle() {
    syncShell();
    window.addEventListener('resize', () => syncShell());
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshNativeState(); });
    // 鸿蒙外屏：底部导航是 fixed。键盘压矮视口后它会盖住输入框，所以文本框聚焦时收起它，失焦后恢复。
    document.addEventListener('focusin', event => {
      if (!isHarmonyShell() || !isHarmonyTextField(event.target)) return;
      document.documentElement.setAttribute('data-keyboard-open', '1');
      // 键盘动画结束后视口才稳定，再把输入框滚进可视区。
      setTimeout(() => { if (document.activeElement === event.target) event.target.scrollIntoView?.({ block: 'center' }); }, 300);
    });
    document.addEventListener('focusout', () => {
      setTimeout(() => {
        if (!isHarmonyTextField(document.activeElement)) document.documentElement.removeAttribute('data-keyboard-open');
      }, 50);
    });
    new MutationObserver(() => syncShell()).observe(document.documentElement, { attributes: true, attributeFilter: ['data-shell'] });
  }

  return { syncShell, bindLifecycle };
}
