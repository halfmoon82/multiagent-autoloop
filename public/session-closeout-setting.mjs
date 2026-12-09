const host = document.getElementById('admin-environment');
if (host) {
  const section = document.createElement('section');
  section.className = 'panel';
  const heading = document.createElement('h2');
  heading.textContent = '会话收口自检';
  const description = document.createElement('p');
  description.className = 'subtle';
  description.textContent = '自动检查会话的收尾事项';
  const status = document.createElement('div');
  status.setAttribute('aria-live', 'polite');
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'toggle';
  toggle.setAttribute('role', 'switch');
  toggle.setAttribute('aria-label', '会话收口自检');
  const retry = document.createElement('button');
  retry.type = 'button';
  retry.className = 'button';
  retry.textContent = '重试';
  let enabled = null;
  const render = (message = '') => {
    toggle.disabled = enabled === null;
    toggle.classList.toggle('on', enabled === true);
    toggle.setAttribute('aria-checked', String(enabled === true));
    status.textContent = message || (enabled === null ? '无法读取设置' : enabled ? '已开启' : '已关闭');
    retry.hidden = enabled !== null;
  };
  const load = async () => {
    try {
      const response = await fetch('/api/session-closeout-setting');
      const data = await response.json();
      if (!response.ok || typeof data.enabled !== 'boolean') throw new Error();
      enabled = data.enabled;
      render();
    } catch { enabled = null; render('无法读取设置，请重试'); }
  };
  retry.addEventListener('click', () => { void load(); });
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    try {
      const response = await fetch('/api/session-closeout-setting', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-console-request': '1' }, body: JSON.stringify({ enabled: !enabled }) });
      const data = await response.json();
      if (!response.ok || typeof data.enabled !== 'boolean') throw new Error();
      enabled = data.enabled;
      render();
    } catch { enabled = null; render('无法确认保存结果，请重试读取'); }
  });
  section.append(heading, description, toggle, status, retry);
  host.append(section);
  render('正在读取设置');
  new MutationObserver(() => { if (!host.hidden) void load(); }).observe(host, { attributes: true, attributeFilter: ['hidden'] });
  if (!host.hidden) await load();
}
