// 调度会话上限展示：只读 /api/session-limit，如实显示当前生效上限与回退告警。
// 上游文本一律走 textContent，不拼不可信 HTML。
// design:maxsessions-same-prompts 网页与移动端（mobile/app/www/pages/admin.mjs）提示文案逐字一致；
// 范围与默认值只取自 /api/session-limit 下发的 min/max/default（同源 src/config.mjs），前端不写死。
export const LIMIT_PROMPTS = Object.freeze({
  saved: value => `已保存，立即生效（${value}）`,
  outOfRange: limit => `超出范围，允许 ${limit.min}–${limit.max}，未保存`,
  unreachable: '无法连接控制台，未保存，输入值已保留',
  retry: '重试',
  defaults: limit => `默认 ${limit.default} 个 · 允许 ${limit.min}–${limit.max}`,
});

const container = typeof document === 'undefined' ? null : document.getElementById('session-limit-list');
if (container) {
  const row = (title, meta, className = 'list-row') => {
    const node = document.createElement('div');
    node.className = className;
    const text = document.createElement('div');
    const titleNode = document.createElement('div');
    titleNode.className = 'row-title';
    titleNode.textContent = title;
    const metaNode = document.createElement('div');
    metaNode.className = 'row-meta';
    metaNode.textContent = meta;
    text.append(titleNode, metaNode);
    node.append(text);
    return node;
  };

  const render = data => {
    container.replaceChildren();
    const limit = Number(data?.maxSessions);
    if (!Number.isInteger(limit)) {
      container.append(row('当前上限暂不可用', '未能读取 config.json 的调度会话上限，未做猜测。'));
      // design:maxsessions-retry 读取失败可点重试，不需要刷新整页。
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'button';
      retry.id = 'session-limit-retry';
      retry.textContent = LIMIT_PROMPTS.retry;
      retry.addEventListener('click', () => { void load(); });
      container.append(retry);
      return;
    }
    const source = `来源：config.json · ${LIMIT_PROMPTS.defaults(data)}`;
    container.append(row(`当前上限：${limit} 个会话`, source));
    if (data.warning) container.append(row('配置已回退', `maxSessions ${data.warning}，当前按 ${data.default} 执行；请改为允许范围内的整数。`, 'list-row bad'));
    const note = document.createElement('div');
    note.className = 'subtle';
    note.textContent = '调度会话计入全局计数；超额开启会被拒绝并提示当前上限。';
    container.append(note);
  };

  const load = async () => {
    try {
      const response = await fetch('/api/session-limit');
      render(response.ok ? await response.json() : null);
    } catch {
      render(null);
    }
  };
  await load();
}
