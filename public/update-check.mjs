// 管理后台「软件更新」：网页端双源视图模型与安全渲染（保持 connect-src 'self'，由服务端完成 <=1.5s 双源探活）。
// 视图模型是纯函数（便于脱离 DOM 测试）；渲染只用 textContent，不拼不可信 HTML（release 说明来自外部）。
// 完整保留「交给会话处理」主入口（控制台更新 + Hub 中台更新），预填无串链分步命令并保持主工作区常驻 main。

import { t, onLangChange } from './i18n.mjs';

export const UPDATE_REPO = 'halfmoon82/nomoto';
export const LEGACY_UPDATE_REPO = 'halfmoon82/multiagent-autoloop';
export const OSS_ORIGIN = 'https://nomoto.socialmore.net';
const TAG_RE = /^v\d+\.\d+\.\d+$/;
const ALLOWED_WEB_HOSTS = new Set(['nomoto.socialmore.net', 'github.com']);

function sanitizeAllowedUrl(rawUrl, fallback = '') {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length >= 600 || /[\r\n\s\\]/.test(rawUrl)) return fallback;
  const rawPathPart = rawUrl.split(/[?#]/, 1)[0];
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPathPart); } catch { return fallback; }
  if (rawPathPart.includes('..') || decodedPath.includes('..') || decodedPath.includes('\\')) return fallback;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return fallback;
    if (!parsed.pathname || !parsed.pathname.startsWith('/') || parsed.pathname.includes('//') || parsed.pathname.includes('..')) return fallback;
    if (!ALLOWED_WEB_HOSTS.has(parsed.hostname.toLowerCase())) return fallback;
    return rawUrl;
  } catch {
    return fallback;
  }
}

/** 更新命令只由校验过的 tag 拼出：按行分步单条执行、不含串链符，保持主工作区常驻 main（不切游离 HEAD）；使用更名前后均可解析/重定向的旧仓库地址。 */
export function updateCommand(tag) {
  if (!TAG_RE.test(String(tag))) throw new TypeError(t('不是合法的控制台 tag：{0}', tag));
  return [
    `git fetch https://github.com/${LEGACY_UPDATE_REPO}.git main --tags`,
    'git checkout main',
    `git merge --ff-only ${tag}`,
    'npm install',
  ].join('\n');
}

/** 「交给会话处理」预填的首轮提示词：无串链分步命令、保持 main 常驻、兼容归档包部署、重启前先向用户确认。 */
export function handoffPrompt({ tag, releaseUrl, notes, source, tarballUrl, sha256Url } = {}) {
  const command = updateCommand(tag);
  const activeSource = source === 'oss' ? `自有 OSS（${OSS_ORIGIN}/）` : `GitHub（${LEGACY_UPDATE_REPO}）`;
  const safeRelease = sanitizeAllowedUrl(releaseUrl, `https://github.com/${LEGACY_UPDATE_REPO}/releases/tag/${tag}`);
  const archiveTarball = sanitizeAllowedUrl(tarballUrl, '');
  const archiveSha = sanitizeAllowedUrl(sha256Url, '');
  const lines = [
    `把控制台更新到 ${tag} 并重启（实际检查源：${activeSource}）。`,
    `发布说明：${safeRelease}`,
    '请按以下分步命令逐条单独执行（禁止串链执行，保持主工作区常驻 main 分支，不得切游离 HEAD）：',
    '【Git 部署目录】逐条单独执行（兼容地址更名前可直接拉取，更名为 halfmoon82/nomoto 后由 GitHub 自动重定向）：',
    command,
    ...(archiveTarball
      ? [
          '【归档包部署目录】若当前运行目录非 Git 仓库，单独下载发行归档包并核对 SHA-256 通过后再覆盖文件：',
          `归档包地址：${archiveTarball}`,
          ...(archiveSha ? [`SHA-256 校验文件：${archiveSha}`] : []),
        ]
      : ['【归档包部署目录】若当前运行目录非 Git 仓库，请从上方发布说明页下载对应版本发行归档包并核对 SHA-256 通过后再覆盖文件。']),
    '更新后单独运行 npm test 核验；重启前先向我确认，征得同意后再执行安全重启并汇报版本与结果。',
  ];
  if (notes) lines.push('', t('更新说明（摘自 release）：'), String(notes).slice(0, 600));
  return lines.join('\n');
}

/** 「交给会话处理」预选的项目：只在服务端给出的仓库路径确实在项目列表里时返回，否则空串（不预选、不猜）。 */
export function pickConsoleProject(projects, repoPath) {
  if (!repoPath) return '';
  const found = (Array.isArray(projects) ? projects : []).find(item => item?.path === repoPath);
  return found ? found.path : '';
}

function formatSourceLabel(result) {
  const source = result?.source === 'oss' ? 'oss' : 'github';
  const ghOrigin = sanitizeAllowedUrl(result?.sourceUrl, `https://github.com/${LEGACY_UPDATE_REPO}`);
  if (source === 'oss') {
    return t('{0}/（国内默认 OSS，备用 {1}）', OSS_ORIGIN, LEGACY_UPDATE_REPO);
  }
  if (result?.fallbackUsed) {
    return t('{0}（首选源不可达，已自动回退 GitHub 备用源）', ghOrigin);
  }
  return t('{0}（GitHub Releases，备用 nomoto.socialmore.net）', ghOrigin);
}

/** 把接口返回转成界面状态：{ tone: 'ok'|'new'|'err'|'idle', badge, title, ... } */
export function updateView(result) {
  if (!result || typeof result !== 'object') return { tone: 'err', badge: t('检查失败'), title: t('检查更新失败，请重试。') };
  const source = result.source === 'oss' ? 'oss' : 'github';
  const sourceLabel = formatSourceLabel(result);
  const switchSource = source === 'oss' ? 'github' : 'oss';
  const switchLabel = source === 'oss' ? t('切至 GitHub 源') : t('重试 OSS 源');
  if (result.status === 'up-to-date') {
    return { tone: 'ok', badge: t('已是最新'), title: t('当前 v{0} 已是最新版本。', result.current), source, sourceLabel, switchSource, switchLabel };
  }
  if (result.status === 'no-release') {
    return { tone: 'ok', badge: t('无发布'), title: t('当前还没有控制台的正式 release（当前 v{0}）。', result.current), source, sourceLabel, switchSource, switchLabel };
  }
  if (result.status === 'update-available') {
    return {
      tone: 'new',
      badge: t('有新版本'),
      title: t('发现新版本 {0}（当前 v{1}）。', result.tag, result.current),
      notes: result.notes || '',
      tag: result.tag,
      releaseUrl: sanitizeAllowedUrl(result.releaseUrl, `https://github.com/${LEGACY_UPDATE_REPO}/releases/tag/${result.tag}`),
      repoPath: result.repoPath || '',
      source,
      sourceLabel,
      fallbackUsed: Boolean(result.fallbackUsed),
      switchSource,
      switchLabel,
      tarballUrl: sanitizeAllowedUrl(result.tarballUrl, ''),
      sha256Url: sanitizeAllowedUrl(result.sha256Url, ''),
      command: updateCommand(result.tag),
    };
  }
  return { tone: 'err', badge: t('检查失败'), title: result.message || (result.connectionError ? t('无法连接控制台，请重试。') : t('检查更新失败，请重试。')), retry: true, switchSource, switchLabel };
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
    if (view.sourceLabel) {
      nodes.push(make('p', 'subtle update-source', t('实际检查源：{0}', view.sourceLabel)));
    }
    if (view.tone === 'new') {
      if (view.notes) nodes.push(make('pre', 'update-notes', view.notes));
      nodes.push(make('pre', 'update-command', `${view.command}\n${t('然后经确认后重启控制台服务')}`));
      const actions = make('div', 'update-actions');
      const handoff = make('button', 'button primary', t('交给会话处理'));
      handoff.type = 'button';
      handoff.addEventListener('click', () => onHandoff?.({
        tag: view.tag,
        releaseUrl: view.releaseUrl,
        notes: view.notes,
        repoPath: view.repoPath,
        source: view.source,
        tarballUrl: view.tarballUrl,
        sha256Url: view.sha256Url,
      }));
      const copyButton = make('button', 'button secondary', t('复制更新命令'));
      copyButton.type = 'button';
      copyButton.addEventListener('click', async () => {
        try { await copy(view.command); copyButton.textContent = t('已复制'); }
        catch { copyButton.textContent = t('复制失败，请手动选择命令'); }
      });
      const link = make('a', 'button secondary', t('查看 release'));
      link.href = view.releaseUrl; link.target = '_blank'; link.rel = 'noopener noreferrer';
      const switchBtn = make('button', 'button secondary', view.switchLabel || t('切至 GitHub 源'));
      switchBtn.type = 'button';
      switchBtn.addEventListener('click', () => { void run(view.switchSource); });
      actions.append(handoff, copyButton, link, switchBtn);
      nodes.push(actions);
      nodes.push(make('p', 'subtle', t('控制台不能替换自己：可点「交给会话处理」打开新建会话对话框，预选本项目与普通会话并预填无串链分步命令（保持主工作区常驻 main），由你点「创建会话」才真正开始；重启服务前会话仍会先征得你的同意。')));
    } else if (view.retry) {
      const actions = make('div', 'update-actions');
      const retry = make('button', 'button secondary', t('重试'));
      retry.type = 'button';
      retry.addEventListener('click', () => { void run(); });
      actions.append(retry);
      if (view.switchSource) {
        const switchBtn = make('button', 'button secondary', view.switchLabel);
        switchBtn.type = 'button';
        switchBtn.addEventListener('click', () => { void run(view.switchSource); });
        actions.append(switchBtn);
      }
      nodes.push(actions);
    }
    host.replaceChildren(...nodes);
  };
  async function run(preferredSource) {
    if (busy) return;
    busy = true; button.disabled = true; button.textContent = t('检查中…');
    const pathUrl = preferredSource === 'oss' || preferredSource === 'github'
      ? `/api/update-check?source=${encodeURIComponent(preferredSource)}`
      : '/api/update-check';
    try { last = await api(pathUrl); paint(updateView(last)); }
    catch { last = { status: 'error', connectionError: true }; paint(updateView(last)); }
    finally { busy = false; button.disabled = false; button.textContent = t('检查更新'); }
  }
  let last = null;
  onLangChange(() => { if (last) paint(updateView(last)); button.textContent = busy ? t('检查中…') : t('检查更新'); });
  button.addEventListener('click', () => { void run(); });
  return { run };
}

export function hubHandoffPrompt({ current, tag } = {}) {
  const version = /^\d+\.\d+\.\d+$/.test(String(current || '')) ? `v${current}` : t('未确定');
  const target = TAG_RE.test(String(tag || '')) ? tag : t('待核实');
  return [
    `请检查并处理 Hub 中台更新。本机版本：${version}；上游目标：${target}。`,
    '先核对安装来源、本地修改和上游变更，检查控制台插件、规则与所有现有接线的兼容性（每步命令单独执行，不串链）。',
    '更新前核实无活跃任务，建立并验证备份与回退点；无法确认时停止。',
    '遵守既有维护流程，真实服务更新和重启须有独立授权。更新后验证中台、规则与接线；失败按回退方案处理并汇报。',
  ].join('\n');
}

export function mountHubUpdateCheck({ api, host, button, badge, onHandoff } = {}) {
  let busy = false;
  async function run() {
    if (busy) return; busy = true; button.disabled = true; button.textContent = t('检查中…');
    let result;
    try { result = await api('/api/hub-update-check'); }
    catch { result = { status: 'error', connectionError: true }; }
    lastHub = result; draw(result);
  }
  let lastHub = null;
  onLangChange(() => { if (lastHub) draw(lastHub); else if (!busy) button.textContent = t('检查更新'); });
  function draw(result) {
    const isNew = result.status === 'update-available';
    const isLatest = result.status === 'up-to-date';
    const unknown = result.status === 'unknown';
    const tone = isNew ? 'new' : isLatest ? 'ok' : 'err';
    badge.className = `status ${tone}`; badge.textContent = isNew ? t('有新版本') : isLatest ? t('已是最新') : unknown ? t('无法确定') : t('检查失败');
    host.className = `update-result show ${tone}`;
    const patchNote = Number(result.localCommits) > 0 ? t('（含 {0} 个本地补丁提交{1}）', result.localCommits, result.headShort ? ' ' + result.headShort : '') : '';
    const current = `${result.current}${patchNote}`;
    const title = isNew ? t('发现 Hub 新版本 {0}（当前 v{1}）。', result.tag, current) : isLatest ? t('当前 v{0} 已是最新。', current) : result.connectionError ? t('无法连接控制台，请稍后重试。') : result.message || t('检查失败，请重试。');
    const nodes = [make('p', 'update-title', title)];
    if (isNew || unknown) {
      if (isNew && result.notes) nodes.push(make('pre', 'update-notes', result.notes));
      const actions = make('div', 'update-actions');
      const handoff = make('button', 'button primary', isNew ? t('交给会话处理') : t('交给会话检查'));
      handoff.type = 'button'; handoff.addEventListener('click', () => onHandoff?.(result)); actions.append(handoff);
      if (isNew && /^v\d+\.\d+\.\d+$/.test(String(result.tag))) {
        const link = make('a', 'button secondary', t('查看上游发布'));
        link.href = `https://github.com/KKKKhazix/agent-autoloop/releases/tag/${result.tag}`; link.target = '_blank'; link.rel = 'noopener noreferrer'; actions.append(link);
      }
      nodes.push(actions, make('p', 'subtle', t('打开新建会话并预填说明；创建会话后才开始处理。')));
    } else if (!isLatest) {
      const retry = make('button', 'button secondary', t('重试')); retry.type = 'button'; retry.addEventListener('click', () => { void run(); }); nodes.push(retry);
    }
    host.replaceChildren(...nodes); busy = false; button.disabled = false; button.textContent = t('检查更新');
  }
  button.addEventListener('click', () => { void run(); }); return { run };
}
