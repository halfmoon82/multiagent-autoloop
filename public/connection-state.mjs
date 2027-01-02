// 连接状态与离线/延迟提示（网页与各客户端共用入口；后续离线超时计时只改此模块）
import { t } from './i18n.mjs';

const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

export const OFFLINE_GRACE_MS = 15000;

// 判定“无响应”类错误：无数字 status（网络失败/超时）或 502/503/504 才进入宽限计时
export function isNoResponseError(error) {
  const status = error && typeof error.status === 'number' ? error.status : null;
  if (status === null) return true;
  return status === 502 || status === 503 || status === 504;
}

// 网页壳只把 error.message 传进来（public/app.mjs 不可改），按 api() 超时文案与各浏览器 fetch 网络失败文案判定无响应。
// shortcut: 依赖固定文案，app.mjs 允许改动后改为直接传 error 走 isNoResponseError。
const NO_RESPONSE_MESSAGE = /请求超时|request timed out|Failed to fetch|NetworkError|Load failed|network error|请求失败（50[234]）|request failed \(50[234]\)/i;
export function isNoResponseMessage(message) {
  return NO_RESPONSE_MESSAGE.test(String(message || ''));
}

export function setConnection(online, text) {
  const node = $('connection');
  if (!node) return;
  node.className = `connection ${online ? 'online' : 'offline'}`;
  node.replaceChildren(el('span', 'dot'), document.createTextNode(t(text)));
}

export function createConnectionState({ replace, showErrorNotice, graceMs = OFFLINE_GRACE_MS }) {
  let lastRefreshErrorKey = '';
  let failingSince = null;
  let pendingTimer = null;
  let latestFailure = null;
  let lastConnection = null;
  function updateConnection(online, text) {
    lastConnection = { online, text };
    setConnection(online, text);
  }

  // 用 CSSOM 注入置灰样式，避免内联 style 触发 CSP style-src 'self' 拦截
  function ensureStaleStyle() {
    try {
      if (typeof CSSStyleSheet !== 'function' || typeof document === 'undefined') return;
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('main[data-connection-stale] { opacity: .55; transition: opacity .2s; }');
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    } catch (_) {
      // 环境不支持 Constructable Stylesheets 时静默降级，不影响提示逻辑
    }
  }

  function applyExpired() {
    pendingTimer = null;
    if (!latestFailure) return;
    const { message, connected, hasData } = latestFailure;
    if (!hasData) {
      replace('summary', [el('div', 'empty', t('暂时无法读取控制台数据，请检查自有域名是否指向控制台服务，或点击右上角「刷新」重试。'))]);
    }
    const key = `${connected ? 'delayed' : hasData ? 'stale' : 'offline'}:${message}`;
    if (key === lastRefreshErrorKey) return;
    lastRefreshErrorKey = key;
    if (hasData) {
      ensureStaleStyle();
      document.querySelector('main')?.setAttribute('data-connection-stale', '');
    }
    if (connected) {
      updateConnection(true, '数据更新延迟'); // i18n-key: setConnection translates state keys
      showErrorNotice(t('无法更新：{0}（已保留上次内容）', message));
    } else {
      updateConnection(false, '正在重连'); // i18n-key: setConnection translates state keys
      const seconds = Math.round(graceMs / 1000);
      showErrorNotice(t('控制台没有回应：{0} 已 {1} 秒无响应，可能休眠、断电或断网{2}', location.hostname || t('本机'), seconds, hasData ? t('（已保留上次内容）') : ''));
    }
  }

  return {
    setConnection: updateConnection,
    refreshLanguage() { if (lastConnection) setConnection(lastConnection.online, lastConnection.text); },
    isFailing() { return Boolean(failingSince); },
    resetErrorKey() { lastRefreshErrorKey = ''; },
    markConnected({ delayed = false } = {}) {
      if (pendingTimer !== null) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      failingSince = null;
      latestFailure = null;
      document.querySelector('main')?.removeAttribute('data-connection-stale');
      lastRefreshErrorKey = '';
      updateConnection(true, delayed ? '数据更新延迟' : '已连接'); // i18n-key: setConnection translates state keys
    },
    reportRefreshFailure(message, { connected = false, hasData = false, noResponse = isNoResponseMessage(message) } = {}) {
      if (!noResponse) {
        if (!hasData) {
          replace('summary', [el('div', 'empty', t('暂时无法读取控制台数据，请检查自有域名是否指向控制台服务，或点击右上角「刷新」重试。'))]);
        }
        const key = `${connected ? 'delayed' : hasData ? 'stale' : 'offline'}:${message}`;
        if (key === lastRefreshErrorKey) return;
        lastRefreshErrorKey = key;
        updateConnection(connected, connected ? '数据更新延迟' : (hasData ? '数据更新延迟' : '连接失败')); // i18n-key: setConnection translates state keys
        showErrorNotice(t('无法更新：{0}{1}', message, hasData ? t('（已保留上次内容）') : ''));
        return;
      }
      // 无响应类错误先进入宽限期：未满 graceMs 不做任何可见提示，恢复即清零
      if (failingSince === null) failingSince = Date.now();
      latestFailure = { message, connected, hasData };
      const remaining = graceMs - (Date.now() - failingSince);
      if (remaining > 0) {
        if (pendingTimer === null) pendingTimer = setTimeout(applyExpired, remaining);
        return;
      }
      applyExpired();
    },
  };
}
