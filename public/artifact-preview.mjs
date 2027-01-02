// 网页 / Mac / 鸿蒙壳共享全屏产物预览与下载模块（会话产物 + 归档任务环产物共用）
import { renderMarkdown } from './markdown-view.mjs';
import { t } from './i18n.mjs';

const $ = id => (typeof document !== 'undefined' ? document.getElementById(id) : null);
const el = (tag, cls, text) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = String(text);
  return node;
};

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'ico', 'svg']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'weba']);
const HTML_EXTS = new Set(['html', 'htm']);
const MD_EXTS = new Set(['md', 'markdown']);
const TEXT_EXTS = new Set([
  'txt', 'json', 'jsonl', 'yml', 'yaml', 'toml', 'csv', 'tsv', 'log', 'xml', 'ini', 'conf',
  'js', 'mjs', 'cjs', 'ts', 'mts', 'tsx', 'jsx', 'css', 'scss', 'py', 'java', 'kt', 'ets',
  'go', 'rs', 'c', 'h', 'cpp', 'sql',
]);
const EXEC_EXTS = new Set([
  'exe', 'hap', 'apk', 'dmg', 'pkg', 'msi', 'bat', 'cmd', 'ps1', 'sh', 'com', 'scr',
  'app', 'deb', 'rpm', 'jar', 'so', 'dll', 'dylib', 'bin',
]);
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];

export function classifyPreviewKind(filePath) {
  const name = String(filePath || '').split(/[\\/]/).pop() || '';
  const match = /\.([a-z0-9]+)$/i.exec(name);
  const ext = match ? match[1].toLowerCase() : '';
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', ext, executable: false };
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', ext, executable: false };
  if (IMAGE_EXTS.has(ext)) return { kind: 'image', ext, executable: false };
  if (HTML_EXTS.has(ext)) return { kind: 'html', ext, executable: false };
  if (ext === 'pdf') return { kind: 'pdf', ext, executable: false };
  if (MD_EXTS.has(ext)) return { kind: 'markdown', ext, executable: false };
  if (TEXT_EXTS.has(ext)) return { kind: 'text', ext, executable: false };
  return { kind: 'other', ext, executable: EXEC_EXTS.has(ext) };
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${Math.round(n)} B`;
}

function isWideViewport() {
  if (typeof window === 'undefined') return true;
  return window.innerWidth >= 600 && window.innerWidth > window.innerHeight;
}

let activeTarget = null;
let lifecycleBound = false;
let lastWideState = isWideViewport();

function pauseActiveMedia(dialog = $('artifact-dialog')) {
  if (!dialog) return;
  for (const media of dialog.querySelectorAll('video, audio')) {
    try { media.pause(); } catch { /* 忽略已摘除节点 */ }
  }
}

function stopActiveMedia(dialog = $('artifact-dialog')) {
  if (!dialog) return;
  pauseActiveMedia(dialog);
  for (const media of dialog.querySelectorAll('video, audio')) {
    try {
      media.removeAttribute('src');
      if (typeof media.load === 'function') media.load();
    } catch { /* 忽略 */ }
  }
}

function showPreviewToast(message) {
  const toast = $('toast');
  if (toast) {
    toast.textContent = String(message || '');
    toast.hidden = false;
    setTimeout(() => { if (toast.textContent === String(message || '')) toast.hidden = true; }, 2600);
  }
  const status = $('artifact-preview-feedback');
  if (status) {
    status.textContent = String(message || '');
    status.hidden = !message;
  }
}

async function shareCurrentArtifact() {
  const target = activeTarget;
  if (!target) return;
  const harmonyBridge = typeof window !== 'undefined' ? (window.nomotoHarmonyShell || window.nomotoHarmony || null) : null;
  try {
    if (harmonyBridge && typeof harmonyBridge.shareArtifact === 'function') {
      const consoleId = typeof harmonyBridge.getActiveConsoleId === 'function' ? harmonyBridge.getActiveConsoleId() : '';
      await harmonyBridge.shareArtifact(consoleId, {
        sessionId: target.id,
        taskId: target.taskId,
        path: target.filePath,
        name: target.name,
        url: target.downloadUrl,
      });
      showPreviewToast(t('已调起系统分享：{0}', target.name));
      return;
    }
    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      const shareUrl = typeof window !== 'undefined' && window.location?.origin
        ? new URL(target.downloadUrl, window.location.origin).toString()
        : target.downloadUrl;
      await navigator.share({ title: target.name, text: target.name, url: shareUrl });
      return;
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      const fullUrl = typeof window !== 'undefined' && window.location?.origin
        ? new URL(target.downloadUrl, window.location.origin).toString()
        : target.downloadUrl;
      await navigator.clipboard.writeText(fullUrl);
      showPreviewToast(t('已复制下载链接：{0}', target.name));
      return;
    }
    showPreviewToast(t('当前环境不支持直接分享，请先下载 {0}', target.name));
  } catch (err) {
    if (err?.name === 'AbortError') return;
    showPreviewToast(t('分享未完成：{0}', err?.message || t('请改用下载')));
  }
}

async function openArtifactWithSystem() {
  const target = activeTarget;
  if (!target) return;
  const harmonyBridge = typeof window !== 'undefined' ? (window.nomotoHarmonyShell || window.nomotoHarmony || null) : null;
  try {
    if (harmonyBridge && typeof harmonyBridge.openArtifactExternal === 'function') {
      const consoleId = typeof harmonyBridge.getActiveConsoleId === 'function' ? harmonyBridge.getActiveConsoleId() : '';
      await harmonyBridge.openArtifactExternal(consoleId, {
        sessionId: target.id,
        taskId: target.taskId,
        path: target.filePath,
        name: target.name,
      });
      return;
    }
    // 浏览器与 Mac 端不直接执行可执行文件，先走标准下载落盘，由系统决定打开方式。
    await downloadArtifactFile({ id: target.id, taskId: target.taskId, filePath: target.filePath });
    showPreviewToast(t('已开始下载 {0}，完成后可用系统应用打开', target.name));
  } catch (err) {
    showPreviewToast(t('无法打开：{0}', err?.message || t('请稍后重试')));
  }
}

function bindLifecycle(dialog) {
  if (lifecycleBound || !dialog) return;
  lifecycleBound = true;
  lastWideState = isWideViewport();
  dialog.addEventListener('close', () => stopActiveMedia(dialog));
  dialog.addEventListener('cancel', () => stopActiveMedia(dialog));
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && dialog.open) pauseActiveMedia(dialog);
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('pagehide', () => { if (dialog.open) pauseActiveMedia(dialog); });
    window.addEventListener('resize', () => {
      const nextWide = isWideViewport();
      if (nextWide !== lastWideState) {
        lastWideState = nextWide;
        if (dialog.open) pauseActiveMedia(dialog);
      }
    });
  }
}

function ensureTopbar(dialog) {
  const top = dialog.querySelector('.artifact-viewer-top');
  if (!top) return;
  const title = $('artifact-title');
  if (!$('artifact-dialog-back')) {
    const backBtn = el('button', 'queue-op artifact-preview-back', t('‹ 返回'));
    backBtn.type = 'button';
    backBtn.id = 'artifact-dialog-back';
    backBtn.setAttribute('aria-label', t('返回'));
    backBtn.addEventListener('click', () => closeArtifactPreview());
    if (title) top.insertBefore(backBtn, title);
    else top.prepend(backBtn);
  }
  const dlBtn = $('artifact-dialog-download');
  if (!$('artifact-dialog-share')) {
    const shareBtn = el('button', 'queue-op artifact-preview-share', t('分享'));
    shareBtn.type = 'button';
    shareBtn.id = 'artifact-dialog-share';
    shareBtn.addEventListener('click', () => { void shareCurrentArtifact(); });
    if (dlBtn && dlBtn.nextSibling) top.insertBefore(shareBtn, dlBtn.nextSibling);
    else top.append(shareBtn);
  }
  $('artifact-dialog-back').textContent = t('‹ 返回');
  $('artifact-dialog-back').setAttribute('aria-label', t('返回'));
  $('artifact-dialog-share').textContent = t('分享');
}

function buildRateBar(media) {
  const bar = el('div', 'artifact-media-controls');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', t('播放倍速'));
  const buttons = [];
  for (const rate of PLAYBACK_RATES) {
    const btn = el('button', rate === 1 ? 'artifact-rate-btn active' : 'artifact-rate-btn', `${rate}x`);
    btn.type = 'button';
    btn.dataset.rate = String(rate);
    btn.setAttribute('aria-pressed', rate === 1 ? 'true' : 'false');
    btn.addEventListener('click', () => {
      media.playbackRate = rate;
      for (const item of buttons) {
        const active = item === btn;
        item.classList.toggle('active', active);
        item.setAttribute('aria-pressed', active ? 'true' : 'false');
      }
    });
    buttons.push(btn);
    bar.append(btn);
  }
  return bar;
}

function buildImageStage(inlineUrl, name) {
  const stage = el('div', 'artifact-image-stage');
  const bar = el('div', 'artifact-zoom-bar');
  const canvas = el('div', 'artifact-image-canvas');
  const img = el('img', 'artifact-image');
  img.src = inlineUrl;
  img.alt = name ? t('{0} 预览', name) : t('产物图片预览');

  let scale = 1;
  const resetBtn = el('button', 'artifact-zoom-btn artifact-zoom-reset', '100%');
  resetBtn.type = 'button';
  const applyScale = next => {
    scale = Math.max(0.5, Math.min(4, Math.round(next * 100) / 100));
    img.dataset.zoom = String(scale);
    img.style.transform = `scale(${scale})`;
    resetBtn.textContent = `${Math.round(scale * 100)}%`;
  };
  applyScale(1);

  const outBtn = el('button', 'artifact-zoom-btn artifact-zoom-out', '−');
  outBtn.type = 'button';
  outBtn.setAttribute('aria-label', t('缩小'));
  outBtn.addEventListener('click', () => applyScale(scale - 0.25));

  resetBtn.setAttribute('aria-label', t('重置缩放'));
  resetBtn.addEventListener('click', () => applyScale(1));

  const inBtn = el('button', 'artifact-zoom-btn artifact-zoom-in', '+');
  inBtn.type = 'button';
  inBtn.setAttribute('aria-label', t('放大'));
  inBtn.addEventListener('click', () => applyScale(scale + 0.25));

  const fitBtn = el('button', 'artifact-zoom-btn artifact-zoom-fit', t('适应'));
  fitBtn.type = 'button';
  fitBtn.addEventListener('click', () => applyScale(1));

  img.addEventListener('dblclick', () => applyScale(scale > 1 ? 1 : 2));
  canvas.addEventListener('wheel', event => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    applyScale(scale + (event.deltaY < 0 ? 0.25 : -0.25));
  }, { passive: false });

  let pinchStartDist = 0;
  let pinchStartScale = 1;
  canvas.addEventListener('touchstart', event => {
    if (event.touches?.length === 2) {
      const [a, b] = event.touches;
      pinchStartDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      pinchStartScale = scale;
    }
  }, { passive: true });
  canvas.addEventListener('touchmove', event => {
    if (event.touches?.length === 2 && pinchStartDist > 0) {
      const [a, b] = event.touches;
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      applyScale(pinchStartScale * (dist / pinchStartDist));
    }
  }, { passive: true });

  bar.append(outBtn, resetBtn, inBtn, fitBtn);
  canvas.append(img);
  stage.append(bar, canvas);
  return stage;
}

function buildOtherCard({ name, ext, executable, sizeText, downloadUrl }) {
  const card = el('div', 'artifact-other-card');
  const icon = el('div', 'artifact-other-icon', ext ? `.${ext.toUpperCase()}` : 'FILE');
  const title = el('h3', 'artifact-other-name', name);
  const hint = executable
    ? t('可执行或安装包文件不在预览中运行')
    : t('该类型不支持在预览中直接查看');
  const meta = el('p', 'artifact-other-meta', sizeText ? `${sizeText} · ${hint}` : hint);
  const feedback = el('p', 'artifact-preview-feedback');
  feedback.id = 'artifact-preview-feedback';
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;

  const actions = el('div', 'artifact-other-actions');
  const dlBtn = el('button', 'button primary artifact-other-download', t('下载'));
  dlBtn.type = 'button';
  dlBtn.addEventListener('click', () => {
    if (!activeTarget) return;
    downloadArtifactFile({ id: activeTarget.id, taskId: activeTarget.taskId, filePath: activeTarget.filePath })
      .catch(err => showPreviewToast(t('下载失败：{0}', err?.message || t('请稍后重试'))));
  });
  const openBtn = el('button', 'button secondary artifact-other-open', t('用系统打开'));
  openBtn.type = 'button';
  openBtn.addEventListener('click', () => { void openArtifactWithSystem(); });
  const shareBtn = el('button', 'button secondary artifact-other-share', t('分享'));
  shareBtn.type = 'button';
  shareBtn.addEventListener('click', () => { void shareCurrentArtifact(); });

  actions.append(dlBtn, openBtn, shareBtn);
  card.append(icon, title, meta, actions, feedback);

  if (!sizeText && downloadUrl && typeof fetch === 'function') {
    fetch(downloadUrl, { method: 'HEAD' }).then(resp => {
      const len = resp.ok ? formatBytes(resp.headers.get('content-length')) : '';
      if (len) meta.textContent = `${len} · ${hint}`;
    }).catch(() => {});
  }
  return card;
}

function defaultHtmlPreviewError(status) {
  if (status === 413) return t('该 HTML 文件超过 20MB 在线预览上限，请下载后查看');
  if (status === 404) return t('产物不存在或已移出会话目录，请稍后重试');
  if (status === 400) return t('该文件无法作为 HTML 在线预览，请下载后查看');
  return t('预览内容不可用，请下载后查看');
}

async function probeHtmlPreview(previewUrl) {
  if (typeof fetch !== 'function') return { ok: true };
  try {
    let resp = await fetch(previewUrl, { method: 'HEAD', headers: { accept: 'application/json, text/html' } });
    if (resp.status === 405 || resp.status === 501) {
      resp = await fetch(previewUrl, { headers: { accept: 'application/json, text/html' } });
    }
    const contentType = resp.headers?.get('content-type') || '';
    if (resp.ok && /^text\/html(?:;|$)/i.test(contentType)) {
      return { ok: true };
    }
    let reason = defaultHtmlPreviewError(resp.status);
    try {
      const errResp = resp.status === 405 || resp.status === 501
        ? resp
        : await fetch(previewUrl, { headers: { accept: 'application/json' } });
      const errType = errResp.headers?.get('content-type') || '';
      if (/^application\/json(?:;|$)/i.test(errType)) {
        const data = await errResp.json();
        if (typeof data?.error === 'string' && data.error.trim()) reason = data.error.trim();
      }
    } catch { /* 回退状态码默认可读提示 */ }
    return { ok: false, reason };
  } catch {
    return { ok: false, reason: t('无法连接控制台读取预览，请稍后重试或下载查看') };
  }
}

function buildPreviewErrorCard({ name, ext, sizeText, reason }) {
  const card = el('div', 'artifact-other-card artifact-preview-error-card');
  card.setAttribute('role', 'alert');
  const icon = el('div', 'artifact-other-icon', ext ? `.${ext.toUpperCase()}` : 'HTML');
  const title = el('h3', 'artifact-other-name', name);
  const meta = el('p', 'artifact-other-meta', sizeText ? `${sizeText} · ${reason}` : reason);
  const feedback = el('p', 'artifact-preview-feedback');
  feedback.id = 'artifact-preview-feedback';
  feedback.setAttribute('role', 'status');
  feedback.hidden = true;

  const actions = el('div', 'artifact-other-actions');
  const dlBtn = el('button', 'button primary artifact-other-download', t('下载'));
  dlBtn.type = 'button';
  dlBtn.addEventListener('click', () => {
    if (!activeTarget) return;
    downloadArtifactFile({ id: activeTarget.id, taskId: activeTarget.taskId, filePath: activeTarget.filePath })
      .catch(err => showPreviewToast(t('下载失败：{0}', err?.message || t('请稍后重试'))));
  });
  const shareBtn = el('button', 'button secondary artifact-other-share', t('分享'));
  shareBtn.type = 'button';
  shareBtn.addEventListener('click', () => { void shareCurrentArtifact(); });

  actions.append(dlBtn, shareBtn);
  card.append(icon, title, meta, actions, feedback);
  return card;
}

function resolveSizeHintFromDom(filePath, explicitSize) {
  if (explicitSize !== null && explicitSize !== undefined) return formatBytes(explicitSize);
  if (typeof document === 'undefined') return '';
  for (const row of document.querySelectorAll('.artifact-row')) {
    const btn = row.querySelector('[data-path]');
    if (btn?.dataset?.path !== filePath) continue;
    const title = row.querySelector('.artifact-name')?.title || '';
    const m = /·\s*([0-9.]+\s*(?:B|KB|MB|GB))/i.exec(title);
    if (m) return m[1];
  }
  return '';
}

export async function openArtifactPreview({ mode = 'session', id = '', taskId = '', filePath = '', fetchJson, size = null }) {
  const dialog = $('artifact-dialog');
  const body = $('artifact-body');
  if (!dialog || !body) return;
  bindLifecycle(dialog);
  ensureTopbar(dialog);
  stopActiveMedia(dialog);

  const download = $('artifact-dialog-download');
  const isArchive = mode === 'archive';
  if (download) {
    download.dataset.path = filePath;
    if (isArchive) {
      download.dataset.task = taskId;
      delete download.dataset.id;
    } else {
      download.dataset.id = id;
      delete download.dataset.task;
    }
  }
  body.replaceChildren();

  const name = String(filePath || '').split(/[\\/]/).pop() || filePath || t('产物预览');
  const info = classifyPreviewKind(filePath);
  const fileUrl = isArchive
    ? `/api/archive/file?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`;
  const previewUrl = isArchive
    ? `/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/preview?path=${encodeURIComponent(filePath)}`;
  const downloadUrl = isArchive
    ? `/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}`;
  const inlineUrl = `${downloadUrl}&inline=1`;

  activeTarget = { mode, id, taskId, filePath, name, downloadUrl, inlineUrl };
  dialog.dataset.fullscreen = '1';
  dialog.dataset.previewKind = info.kind;
  dialog.classList.add('artifact-dialog-fullscreen');

  const sizeText = resolveSizeHintFromDom(filePath, size);

  if (info.kind === 'html') {
    $('artifact-title').textContent = name;
    const probe = await probeHtmlPreview(previewUrl);
    if (!activeTarget || activeTarget.filePath !== filePath || activeTarget.id !== id || activeTarget.taskId !== taskId) return;
    if (!probe.ok) {
      dialog.dataset.previewKind = 'other';
      body.append(buildPreviewErrorCard({ name, ext: info.ext, sizeText, reason: probe.reason }));
    } else {
      const frame = el('iframe', 'artifact-frame');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.src = previewUrl;
      body.append(frame);
    }
  } else if (info.kind === 'image') {
    $('artifact-title').textContent = name;
    body.append(buildImageStage(inlineUrl, name));
  } else if (info.kind === 'video') {
    $('artifact-title').textContent = name;
    const stage = el('div', 'artifact-media-stage artifact-video-stage');
    const video = el('video', 'artifact-video');
    video.controls = true;
    video.playsInline = true;
    video.preload = 'metadata';
    video.src = inlineUrl;
    stage.append(video, buildRateBar(video));
    body.append(stage);
  } else if (info.kind === 'audio') {
    $('artifact-title').textContent = name;
    const card = el('div', 'artifact-audio-card');
    const head = el('div', 'artifact-audio-head');
    head.append(el('span', 'artifact-audio-badge', t('音频')));
    const titleWrap = el('div', 'artifact-audio-title-wrap');
    titleWrap.append(el('strong', 'artifact-audio-name', name));
    if (sizeText) titleWrap.append(el('span', 'artifact-audio-meta', sizeText));
    head.append(titleWrap);
    const audio = el('audio', 'artifact-audio');
    audio.controls = true;
    audio.preload = 'metadata';
    audio.src = inlineUrl;
    card.append(head, audio, buildRateBar(audio));
    body.append(card);
  } else if (info.kind === 'pdf') {
    $('artifact-title').textContent = name;
    const frame = el('iframe', 'artifact-frame');
    frame.src = inlineUrl;
    body.append(frame);
  } else if (info.kind === 'markdown') {
    const file = await fetchJson(fileUrl);
    $('artifact-title').textContent = file.name;
    const wrap = el('div', 'artifact-doc-wrap');
    wrap.append(renderMarkdown(file.content));
    body.append(wrap);
  } else if (info.kind === 'text') {
    try {
      const file = await fetchJson(fileUrl);
      $('artifact-title').textContent = file?.name || name;
      const pre = el('pre', 'artifact-text-preview', String(file?.content ?? ''));
      body.append(pre);
    } catch {
      $('artifact-title').textContent = name;
      dialog.dataset.previewKind = 'other';
      body.append(buildOtherCard({ name, ext: info.ext, executable: info.executable, sizeText, downloadUrl }));
    }
  } else {
    $('artifact-title').textContent = name;
    body.append(buildOtherCard({ name, ext: info.ext, executable: info.executable, sizeText, downloadUrl }));
  }
  if (!dialog.open) dialog.showModal();
}

export async function downloadArtifactFile({ id = '', taskId = '', filePath = '' }) {
  const url = taskId
    ? `/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}`;
  const check = await fetch(url, { method: 'HEAD' });
  if (!check.ok) throw new Error(t('产物不存在、无法读取或超过下载上限'));
  const link = el('a');
  link.href = url;
  // 鸿蒙 ArkWeb 会吞掉 nomoto:// 下带 download 属性的点击；改用普通导航，由外层 onLoadIntercept 转原生保存。
  if (typeof document === 'undefined' || document.documentElement?.dataset?.shell !== 'harmony') {
    link.download = '';
  }
  document.body.append(link);
  link.click();
  link.remove();
}

export function closeArtifactPreview() {
  const dialog = $('artifact-dialog');
  if (!dialog) return;
  stopActiveMedia(dialog);
  if (dialog.open) dialog.close();
}

// 为会话产物面板中未带「预览」按钮的全类型产物补齐预览入口（跳过缺失与超上限条目），
// 不修改 public/views.mjs 写范围，也不改变点击「下载」按钮的直接下载语义。
function enhanceArtifactPanelRows(root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelector !== 'function') return;
  if (!root.querySelector('.artifact-panel')) return;
  for (const row of root.querySelectorAll('.artifact-panel .artifact-row')) {
    if (row.classList.contains('artifact-row-missing') || row.classList.contains('artifact-row-over-limit')) continue;
    if (row.querySelector('button[data-action="artifact-view"]')) continue;
    const dl = row.querySelector('button[data-action="artifact-download"]');
    if (!dl || dl.disabled || !dl.dataset.path) continue;
    const viewBtn = el('button', 'button secondary', t('预览'));
    viewBtn.type = 'button';
    viewBtn.dataset.action = 'artifact-view';
    viewBtn.dataset.id = dl.dataset.id || '';
    viewBtn.dataset.path = dl.dataset.path;
    viewBtn.setAttribute('aria-label', t('预览 {0}', dl.dataset.path));
    row.insertBefore(viewBtn, dl);
  }
}

if (typeof document !== 'undefined' && typeof MutationObserver === 'function') {
  const startEnhance = () => {
    enhanceArtifactPanelRows(document);
    const target = document.body || document.documentElement;
    if (!target) return;
    const observer = new MutationObserver(() => enhanceArtifactPanelRows(document));
    observer.observe(target, { childList: true, subtree: true });
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startEnhance, { once: true });
  } else {
    startEnhance();
  }
}
