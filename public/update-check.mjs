// 管理后台「软件更新」：网页端视图模型与渲染。
// 视图模型是纯函数（便于脱离 DOM 测试）；渲染只用 textContent，不拼不可信 HTML（release 说明来自外部）。
// design:update-check-agents-init 设计稿 ①：已是最新 / 有新版本 / 检查失败 三态；
// 有新版本给「复制更新命令」「交给会话处理」「查看 release」，控制台不替换自己。

export const UPDATE_REPO = 'halfmoon82/multiagent-autoloop';
const TAG_RE = /^v\d+\.\d+\.\d+$/;

/** 更新命令只由校验过的 tag 拼出，不含任何来自外部的自由文本。 */
export function updateCommand(tag) {
  if (!TAG_RE.test(String(tag))) throw new TypeError(`不是合法的控制台 tag：${tag}`);
  return `git fetch https://github.com/${UPDATE_REPO}.git --tags && git checkout ${tag} && npm install`;
}

/** 「交给会话处理」预填的首轮提示词：含目标版本、release 地址、更新命令与重启要求。 */
export function handoffPrompt({ tag, releaseUrl, notes } = {}) {
  const command = updateCommand(tag);
  const lines = [
    `把控制台更新到 ${tag} 并重启。`,
    `GitHub release：${releaseUrl || `https://github.com/${UPDATE_REPO}/releases/tag/${tag}`}`,
    `更新命令：${command}`,
    '重启前先向我确认；更新后跑测试并汇报版本与结果。',
  ];
  if (notes) lines.push('', '更新说明（摘自 release）：', String(notes).slice(0, 600));
  return lines.join('\n');
}

/** 「交给会话处理」预选的项目：只在服务端给出的仓库路径确实在项目列表里时返回，否则空串（不预选、不猜）。 */
export function pickConsoleProject(projects, repoPath) {
  if (!repoPath) return '';
  const found = (Array.isArray(projects) ? projects : []).find(item => item?.path === repoPath);
  return found ? found.path : '';
}

/** 把接口返回转成界面状态：{ tone: 'ok'|'new'|'err'|'idle', badge, title, ... } */
export function updateView(result) {
  if (!result || typeof result !== 'object') return { tone: 'err', badge: '检查失败', title: '检查更新失败，请重试。' };
  if (result.status === 'up-to-date') return { tone: 'ok', badge: '已是最新', title: `当前 v${result.current} 已是最新版本。` };
  if (result.status === 'no-release') return { tone: 'ok', badge: '无发布', title: `GitHub 上还没有控制台的正式 release（当前 v${result.current}）。` };
  if (result.status === 'update-available') {
    return {
      tone: 'new', badge: '有新版本',
      title: `发现新版本 ${result.tag}（当前 v${result.current}）。`,
      notes: result.notes || '', tag: result.tag, releaseUrl: result.releaseUrl, repoPath: result.repoPath || '',
      command: updateCommand(result.tag),
    };
  }
  return { tone: 'err', badge: '检查失败', title: result.message || '检查更新失败，请重试。', retry: true };
}

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

/** 挂载：host 内渲染结果卡；onHandoff 由 app.mjs 提供（打开新建会话并预填）。 */
export function mountUpdateCheck({ api, host, button, badge, onHandoff, copy = text => navigator.clipboard.writeText(text) } = {}) {
  if (!host || !button || !badge) return null;
  let busy = false;
  const paint = view => {
    badge.className = `status ${view.tone}`;
    badge.textContent = view.badge;
    host.className = `update-result show ${view.tone}`;
    const nodes = [make('p', 'update-title', view.title)];
    if (view.tone === 'new') {
      if (view.notes) nodes.push(make('pre', 'update-notes', view.notes));
      nodes.push(make('pre', 'update-command', `${view.command}\n然后重启控制台服务`));
      const actions = make('div', 'update-actions');
      const copyButton = make('button', 'button primary', '复制更新命令');
      copyButton.type = 'button';
      copyButton.addEventListener('click', async () => {
        try { await copy(view.command); copyButton.textContent = '已复制'; }
        catch { copyButton.textContent = '复制失败，请手动选择命令'; }
      });
      const handoff = make('button', 'button secondary', '交给会话处理');
      handoff.type = 'button';
      handoff.addEventListener('click', () => onHandoff?.({ tag: view.tag, releaseUrl: view.releaseUrl, notes: view.notes, repoPath: view.repoPath }));
      const link = make('a', 'button secondary', '查看 release');
      link.href = view.releaseUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
      actions.append(copyButton, handoff, link);
      nodes.push(actions);
      nodes.push(make('p', 'subtle', '控制台不能替换自己：可在终端执行上面的命令，或点「交给会话处理」，会打开新建会话对话框，预选本项目与普通会话并预填更新说明，由你点「创建会话」才真正开始。重启服务前会话仍会先征得你的同意。'));
    } else if (view.retry) {
      const retry = make('button', 'button secondary', '重试');
      retry.type = 'button';
      retry.addEventListener('click', () => { void run(); });
      nodes.push(retry);
    }
    host.replaceChildren(...nodes);
  };
  async function run() {
    if (busy) return;
    busy = true; button.disabled = true; button.textContent = '检查中…';
    try { paint(updateView(await api('/api/update-check'))); }
    catch { paint(updateView({ status: 'error', message: '无法连接控制台，请重试。' })); }
    finally { busy = false; button.disabled = false; button.textContent = '检查更新'; }
  }
  button.addEventListener('click', () => { void run(); });
  return { run };
}

export function hubHandoffPrompt({ current, tag } = {}) {
  const version = /^\d+\.\d+\.\d+$/.test(String(current || '')) ? `v${current}` : '未确定';
  const target = TAG_RE.test(String(tag || '')) ? tag : '待核实';
  return [
    `请检查并处理 Hub 中台更新。本机版本：${version}；上游目标：${target}。`,
    '先核对安装来源、本地修改和上游变更，检查控制台插件、规则与所有现有接线的兼容性。',
    '更新前核实无活跃任务，建立并验证备份与回退点；无法确认时停止。',
    '遵守既有维护流程，真实服务更新和重启须有独立授权。更新后验证中台、规则与接线；失败按回退方案处理并汇报。',
  ].join('\n');
}

export function mountHubUpdateCheck({ api, host, button, badge, onHandoff } = {}) {
  let busy = false;
  async function run() {
    if (busy) return; busy = true; button.disabled = true; button.textContent = '检查中…';
    let result;
    try { result = await api('/api/hub-update-check'); }
    catch { result = { status: 'error', message: '无法连接控制台，请稍后重试。' }; }
    const isNew = result.status === 'update-available';
    const isLatest = result.status === 'up-to-date';
    const unknown = result.status === 'unknown';
    const tone = isNew ? 'new' : isLatest ? 'ok' : 'err';
    badge.className = `status ${tone}`; badge.textContent = isNew ? '有新版本' : isLatest ? '已是最新' : unknown ? '无法确定' : '检查失败';
    host.className = `update-result show ${tone}`;
    const title = isNew ? `发现 Hub 新版本 ${result.tag}（当前 v${result.current}）。` : isLatest ? `当前 v${result.current} 已是最新。` : result.message || '检查失败，请重试。';
    const nodes = [make('p', 'update-title', title)];
    if (isNew || unknown) {
      if (isNew && result.notes) nodes.push(make('pre', 'update-notes', result.notes));
      const actions = make('div', 'update-actions');
      const handoff = make('button', 'button primary', isNew ? '交给会话处理' : '交给会话检查');
      handoff.type = 'button'; handoff.addEventListener('click', () => onHandoff?.(result)); actions.append(handoff);
      if (isNew && /^v\d+\.\d+\.\d+$/.test(String(result.tag))) {
        const link = make('a', 'button secondary', '查看上游发布');
        link.href = `https://github.com/KKKKhazix/agent-autoloop/releases/tag/${result.tag}`; link.target = '_blank'; link.rel = 'noopener noreferrer'; actions.append(link);
      }
      nodes.push(actions, make('p', 'subtle', '打开新建会话并预填说明；创建会话后才开始处理。'));
    } else if (!isLatest) {
      const retry = make('button', 'button secondary', '重试'); retry.type = 'button'; retry.addEventListener('click', () => { void run(); }); nodes.push(retry);
    }
    host.replaceChildren(...nodes); busy = false; button.disabled = false; button.textContent = '检查更新';
  }
  button.addEventListener('click', () => { void run(); }); return { run };
}
