// 连接状态与离线/延迟提示（网页与各客户端共用入口；后续离线超时计时只改此模块）
const $ = id => document.getElementById(id);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
};

export function setConnection(online, text) {
  const node = $('connection');
  if (!node) return;
  node.className = `connection ${online ? 'online' : 'offline'}`;
  node.replaceChildren(el('span', 'dot'), document.createTextNode(text));
}

export function createConnectionState({ replace, showErrorNotice }) {
  let lastRefreshErrorKey = '';
  return {
    setConnection,
    resetErrorKey() { lastRefreshErrorKey = ''; },
    markConnected({ delayed = false } = {}) {
      lastRefreshErrorKey = '';
      setConnection(true, delayed ? '数据更新延迟' : '已连接');
    },
    reportRefreshFailure(message, { connected = false, hasData = false } = {}) {
      if (!hasData) {
        replace('summary', [el('div', 'empty', '暂时无法读取控制台数据，请检查自有域名是否指向控制台服务，或点击右上角「刷新」重试。')]);
      }
      const key = `${connected ? 'delayed' : hasData ? 'stale' : 'offline'}:${message}`;
      if (key === lastRefreshErrorKey) return;
      lastRefreshErrorKey = key;
      setConnection(connected, connected ? '数据更新延迟' : (hasData ? '数据更新延迟' : '连接失败'));
      showErrorNotice(`无法更新：${message}${hasData ? '（已保留上次内容）' : ''}`);
    },
  };
}