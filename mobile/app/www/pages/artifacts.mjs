// 产物页挂载点（DAG 节点 ui-artifacts / preview-fullscreen）：全局产物页 + 覆盖会话入口钩子。
// 只改本文件；业务逻辑在 ../src/features/artifacts（纯逻辑），跨页互调一律走 ctx.hooks。
// 预览打开即全屏，顶栏「‹ 返回 / 文件名 / 下载 / 分享」；音视频原生控件 + 倍速，离开/折叠自动停播；
// 图片可缩放（SVG 仅按 <img> 显示）；HTML 全屏沙箱；其余类型卡片仅给下载/用系统打开/分享，不运行可执行文件。
// 下载经 ctx.hooks.download(url, name) 走原生桥，不用普通链接跳转；返回会话保留返回态。
import { t, onLangChange } from '../i18n.mjs';

// 视图模型按环境解析：浏览器里 /mobile/pages/ 用 ../src/ 命中 /mobile/src/；Node 测试从文件路径回退。
const loadViewModel = typeof window === 'undefined'
  ? () => import('../../../src/features/artifacts/index.mjs')
  : () => import('../src/features/artifacts/index.mjs');

// 三态字面量标记（设计 verifier 与样式钩子依赖）：开始 download-start / 成功 download-success / 失败 download-failed。
const FEEDBACK_MARK = { downloading: 'download-start', success: 'download-success', failure: 'download-failed' };
const ARTIFACT_HTML_MAX_BYTES = 20 * 1024 * 1024;

function friendlyHtmlPreviewError(err) {
  const msg = String(err?.message || '').trim();
  if (err?.status === 413 || /20MB|过大|too large/i.test(msg)) {
    return t('该 HTML 文件超过 20MB 在线预览上限，请下载后查看');
  }
  if (/SVG/i.test(msg)) return t('SVG 仅支持按图片预览，不能作为 HTML 执行');
  if (/不存在|移出|404/i.test(msg)) return t('产物不存在或已移出会话目录，请稍后重试');
  if (msg && /[\u4e00-\u9fa5]/.test(msg) && msg.length <= 80 && !msg.startsWith('{')) return msg;
  return t('预览加载失败，请重试或下载查看');
}

export { loadViewModel };

const str = value => String(value ?? '');
const FOLD_MIN_WIDTH = 900;
const MAX_DOWNLOAD_BYTES = Number.POSITIVE_INFINITY; // 下载不限大小
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'weba']);
const EXTRA_IMAGE_EXTS = new Set(['svg', 'bmp', 'avif', 'ico']);
const EXEC_EXTS = new Set([
  'exe', 'hap', 'apk', 'dmg', 'pkg', 'msi', 'bat', 'cmd', 'ps1', 'sh', 'com', 'scr',
  'app', 'deb', 'rpm', 'jar', 'so', 'dll', 'dylib', 'bin',
]);
const PLAYBACK_RATES = [0.75, 1, 1.25, 1.5, 2];

function extOf(nameOrPath) {
  const base = str(nameOrPath).split(/[\\/]/).pop() || '';
  const m = /\.([a-z0-9]+)$/i.exec(base);
  return m ? m[1].toLowerCase() : '';
}

const MOBILE_LABEL_BY_EXT = {
  html: '网页预览', htm: '网页预览',
  pdf: 'PDF 文档',
  md: '文档', markdown: '文档', txt: '文档', rst: '文档', adoc: '文档', rtf: '文档',
  png: '图片', jpg: '图片', jpeg: '图片', gif: '图片', webp: '图片', svg: '图片', bmp: '图片', avif: '图片', ico: '图片', heic: '图片', heif: '图片',
  mp4: '视频', webm: '视频', mov: '视频', m4v: '视频', ogv: '视频', mkv: '视频', avi: '视频',
  mp3: '音频', wav: '音频', m4a: '音频', aac: '音频', ogg: '音频', oga: '音频', opus: '音频', flac: '音频', weba: '音频',
  apk: '安装包', hap: '安装包', app: '安装包', ipa: '安装包', dmg: '安装包', pkg: '安装包', msi: '安装包', exe: '安装包', deb: '安装包', rpm: '安装包', appimage: '安装包',
  zip: '压缩包', tar: '压缩包', gz: '压缩包', tgz: '压缩包', bz2: '压缩包', xz: '压缩包', '7z': '压缩包', rar: '压缩包',
  doc: '办公文档', docx: '办公文档', xls: '办公文档', xlsx: '办公文档', ppt: '办公文档', pptx: '办公文档', csv: '办公文档', ods: '办公文档', odt: '办公文档', odp: '办公文档',
};

function inferMobileArtifactLabel(entry) {
  if (entry?.source === 'dag-final-report') return 'DAG 终态交付报告';
  const ext = extOf(entry?.path || entry?.name || '');
  if (ext && MOBILE_LABEL_BY_EXT[ext]) return MOBILE_LABEL_BY_EXT[ext];
  return entry?.kind === 'doc' ? '文档' : '文件';
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.max(1, Math.round(n / 1024))} KB`;
  return `${Math.round(n)} B`;
}

function normalizeOrigin(raw) {
  const text = str(raw).trim();
  if (!text) return '';
  try {
    const u = new URL(text);
    if (u.protocol === 'https:' || u.protocol === 'http:' || u.protocol === 'nomoto:') return u.origin;
  } catch { /* 非法来源忽略 */ }
  return '';
}

export function mergeMediaSrcCsp(existingPolicy, origins = []) {
  const allowed = ["'self'"];
  for (const item of origins) {
    const norm = normalizeOrigin(item);
    if (norm && !allowed.includes(norm)) allowed.push(norm);
  }
  for (const extra of ['data:', 'blob:']) {
    if (!allowed.includes(extra)) allowed.push(extra);
  }
  const policy = str(existingPolicy).trim();
  if (!policy) return `media-src ${allowed.join(' ')}`;
  const directives = policy.split(';').map(part => part.trim()).filter(Boolean);
  let replaced = false;
  const next = directives.map(dir => {
    if (!/^media-src(?:\s|$)/i.test(dir)) return dir;
    replaced = true;
    const tokens = dir.split(/\s+/).slice(1).filter(Boolean);
    for (const token of allowed) {
      if (!tokens.includes(token)) tokens.push(token);
    }
    return `media-src ${tokens.join(' ')}`;
  });
  if (!replaced) next.push(`media-src ${allowed.join(' ')}`);
  return next.join('; ');
}

export function ensureMediaCsp(doc, consoleOrigin, pageOrigin = '') {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const existing = doc.querySelector('meta[http-equiv="Content-Security-Policy"]');
  const origins = [consoleOrigin, pageOrigin];
  if (existing) {
    const merged = mergeMediaSrcCsp(existing.getAttribute('content') || '', origins);
    existing.setAttribute('content', merged);
    return merged;
  }
  if (!doc.head || typeof doc.createElement !== 'function') return null;
  const meta = doc.createElement('meta');
  meta.setAttribute('http-equiv', 'Content-Security-Policy');
  meta.setAttribute('data-nomoto-media-csp', '1');
  const merged = mergeMediaSrcCsp('', origins);
  meta.setAttribute('content', merged);
  doc.head.appendChild(meta);
  return merged;
}

function detectLayout(win) {
  return win && typeof win.innerWidth === 'number' && win.innerWidth >= FOLD_MIN_WIDTH ? 'fold' : 'phone';
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.setAttribute('class', className);
  if (text !== undefined) node.textContent = str(text);
  return node;
}

function button(doc, className, text, onClick) {
  const node = el(doc, 'button', className, text);
  node.setAttribute('type', 'button');
  node.addEventListener('click', onClick);
  return node;
}

// 递归查找后代节点，同时兼容真实 DOM（children 是 HTMLCollection、tagName 大写）与测试假 DOM（tag 小写）。
function findDescendant(node, tag) {
  const kids = node && node.children;
  if (!kids) return null;
  const upper = tag.toUpperCase();
  for (const child of Array.from(kids)) {
    if (child.tag === tag || child.tagName === upper) return child;
    const nested = findDescendant(child, tag);
    if (nested) return nested;
  }
  return null;
}

function pauseMediaTree(node) {
  if (!node) return;
  const tag = str(node.tagName || node.tag).toLowerCase();
  if ((tag === 'video' || tag === 'audio') && typeof node.pause === 'function') {
    try { node.pause(); } catch { /* 忽略已摘除媒体节点 */ }
  }
  for (const child of Array.from(node.children || [])) pauseMediaTree(child);
}

function buildInlineMediaUrl(base, sessionId, filePath) {
  const origin = normalizeOrigin(base);
  const pathPart = `/api/mobile/sessions/${encodeURIComponent(str(sessionId))}/download?path=${encodeURIComponent(str(filePath))}&inline=1`;
  return origin ? `${origin}${pathPart}` : pathPart;
}

/** 挂载点。ctx 含 client / state / hooks。其余参数仅供测试注入，浏览器走默认。 */
export function mount(ctx, { doc = globalThis.document, win = globalThis.window, feature } = {}) {
  if (!ctx || !doc) return () => {};
  const root = doc.getElementById('page-artifacts');
  if (!root) return () => {};

  if (feature) return setup(ctx, doc, win, root, feature);

  let disposed = false;
  let detach = () => {};
  const loaded = loadViewModel();
  if (loaded && typeof loaded.then === 'function') {
    loaded.then(mod => {
      if (!disposed && mod) detach = setup(ctx, doc, win, root, mod);
    }).catch(() => {});
  } else if (loaded) {
    detach = setup(ctx, doc, win, root, loaded);
  }
  return () => { disposed = true; detach(); };
}

function setup(ctx, doc, win, root, F) {
  const hooks = ctx.hooks || {};
  const {
    createArtifactBrowser, clearError, setError, artifactPagePlan,
    openSessionArtifacts: wireOpenSessionArtifacts,
    openArtifactReader, backArtifactReader, downloadArtifact, downloadFeedback, ARTIFACT_READ_VIEW,
  } = F;
  const baseUrl = () => str(win?.AutoloopConsoleBase || ctx.client?.origin || win?.location?.origin || '');
  ensureMediaCsp(doc, baseUrl(), win?.location?.origin || '');

  let browser = createArtifactBrowser({ id: 'artifacts', entry: 'global', layout: detectLayout(win) });
  const activeObjectUrls = new Set();
  function revokeObjectUrls() {
    if (typeof URL?.revokeObjectURL !== 'function') { activeObjectUrls.clear(); return; }
    for (const u of activeObjectUrls) {
      try { URL.revokeObjectURL(u); } catch { /* 忽略 */ }
    }
    activeObjectUrls.clear();
  }

  const normalize = value => (Array.isArray(value) ? value : []);
  let overLimitIds = new Set();
  let artifactLabels = new Map();
  function rememberOverLimit(list, fallbackSessionId = '') {
    const next = new Set();
    const nextLabels = new Map();
    for (const item of normalize(list)) {
      if (!item || typeof item !== 'object') continue;
      const id = str(item.id || `${str(item.sessionId ?? fallbackSessionId)}:${str(item.path)}`);
      if (Number(item.size) > MAX_DOWNLOAD_BYTES) next.add(id);
      const rawLabel = typeof item.label === 'string' ? item.label.trim() : '';
      nextLabels.set(id, { label: rawLabel, source: item.labelSource });
    }
    overLimitIds = next;
    artifactLabels = nextLabels;
  }
  function labelForRow(row) {
    const saved = artifactLabels.get(str(row?.id));
    if (saved?.source === 'inferred') return t(saved.label || inferMobileArtifactLabel(row));
    if (row?.labelSource === 'inferred') return t(row.label || inferMobileArtifactLabel(row));
    const fromRow = typeof row?.label === 'string' ? row.label.trim() : '';
    if (fromRow) return fromRow;
    if (saved?.label) return saved.label;
    return t(inferMobileArtifactLabel(row));
  }
  function isOverDownloadLimit(rowId) {
    const id = str(rowId);
    if (overLimitIds.has(id)) return true;
    const raw = (browser.artifacts || []).find(item => str(item.id) === id);
    return Number(raw?.size) > MAX_DOWNLOAD_BYTES;
  }
  function rawArtifactById(rowId) {
    return (browser.artifacts || []).find(item => str(item.id) === str(rowId)) || null;
  }

  let initialStarted = false;
  function startInitialLoad() {
    if (initialStarted || browser.entry !== 'global') return false;
    initialStarted = true;
    const initial = typeof hooks.artifacts === 'function' ? hooks.artifacts() : [];
    const initialList = normalize(initial);
    rememberOverLimit(initialList);
    browser = createArtifactBrowser({ ...browser, artifacts: initialList });
    if (initial && typeof initial.then === 'function') {
      initial
        .then(list => { if (browser.entry !== 'global') return; const items = normalize(list); rememberOverLimit(items); browser = createArtifactBrowser({ ...browser, artifacts: items }); render(); })
        .catch(() => { if (browser.entry !== 'global') return; browser = setError(browser, '产物列表加载失败，可重试'); render(); });
    }
    return true;
  }
  if (!root.hidden) startInitialLoad();
  else if (typeof MutationObserver === 'function') {
    const visibilityObserver = new MutationObserver(() => { if (!root.hidden && startInitialLoad()) visibilityObserver.disconnect(); });
    visibilityObserver.observe(root, { attributes: true, attributeFilter: ['hidden'] });
  }

  let previewBox = null;
  let previewLoading = false;
  let actionNotice = '';

  function setActionNotice(text) {
    actionNotice = str(text);
    const slot = findDescendant(root, 'p');
    if (slot && str(slot.getAttribute('class')).includes('artifacts-action-notice')) {
      slot.textContent = actionNotice;
      slot.hidden = !actionNotice;
      return;
    }
    render();
  }

  async function shareSelected(selected) {
    const payload = {
      sessionId: str(selected.sessionId),
      path: str(selected.path),
      name: str(selected.name),
      url: buildInlineMediaUrl(baseUrl(), selected.sessionId, selected.path),
    };
    try {
      if (typeof hooks.share === 'function') {
        await hooks.share(payload);
        return;
      }
      if (win?.AutoloopShare && typeof win.AutoloopShare.share === 'function') {
        await win.AutoloopShare.share(payload);
        return;
      }
      if (typeof win?.navigator?.share === 'function') {
        await win.navigator.share({ title: payload.name, text: payload.name, url: payload.url });
        return;
      }
      setActionNotice(t('当前环境不支持直接分享，可下载 {0}', payload.name));
    } catch (err) {
      if (err?.name === 'AbortError') return;
      setActionNotice(t('分享未完成：{0}', str(err?.message || t('请改用下载'))));
    }
  }

  async function openWithSystem(selected) {
    const payload = {
      sessionId: str(selected.sessionId),
      path: str(selected.path),
      name: str(selected.name),
      url: buildInlineMediaUrl(baseUrl(), selected.sessionId, selected.path),
    };
    try {
      if (typeof hooks.openExternal === 'function') {
        await hooks.openExternal(payload);
        return;
      }
      if (win?.AutoloopOpen && typeof win.AutoloopOpen.open === 'function') {
        await win.AutoloopOpen.open(payload);
        return;
      }
      // 无系统打开桥时安全回落为下载，不在预览中执行可执行文件。
      apply(downloadArtifact(browser, selected.id, baseUrl(), ctx.peerMeta));
    } catch (err) {
      setActionNotice(t('无法调用系统打开：{0}', str(err?.message || t('请先下载查看'))));
    }
  }

  function attachAuthBlobFallback(mediaEl, inlineUrl) {
    let attempted = false;
    mediaEl.addEventListener('error', () => {
      if (attempted) return;
      attempted = true;
      const tokenGetter = ctx.client?.tokenStore?.get;
      if (typeof tokenGetter !== 'function' || typeof fetch !== 'function' || typeof URL?.createObjectURL !== 'function') return;
      Promise.resolve(tokenGetter()).then(async token => {
        if (!token) return;
        const resp = await fetch(inlineUrl, { headers: { 'x-device-token': token, 'x-console-request': '1' } });
        if (!resp.ok) return;
        const blob = await resp.blob();
        const objUrl = URL.createObjectURL(blob);
        activeObjectUrls.add(objUrl);
        mediaEl.setAttribute('src', objUrl);
      }).catch(() => {});
    });
  }

  function buildRateControls(mediaEl) {
    const bar = el(doc, 'div', 'artifacts-media-controls');
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', t('播放倍速'));
    const btns = [];
    for (const rate of PLAYBACK_RATES) {
      const btn = button(doc, rate === 1 ? 'artifacts-rate-btn active' : 'artifacts-rate-btn', `${rate}x`, () => {
        mediaEl.playbackRate = rate;
        for (const item of btns) {
          const on = item === btn;
          item.setAttribute('class', on ? 'artifacts-rate-btn active' : 'artifacts-rate-btn');
          item.setAttribute('aria-pressed', on ? 'true' : 'false');
        }
      });
      btn.setAttribute('data-rate', String(rate));
      btn.setAttribute('aria-pressed', rate === 1 ? 'true' : 'false');
      btns.push(btn);
      bar.appendChild(btn);
    }
    return bar;
  }

  function buildZoomableImageBox(imgEl) {
    const stage = el(doc, 'div', 'artifacts-image-stage');
    const bar = el(doc, 'div', 'artifacts-zoom-bar');
    const canvas = el(doc, 'div', 'artifacts-image-canvas');
    let scale = 1;
    const resetBtn = button(doc, 'artifacts-zoom-btn artifacts-zoom-reset', '100%', () => applyScale(1));
    function applyScale(next) {
      scale = Math.max(0.5, Math.min(4, Math.round(next * 100) / 100));
      imgEl.setAttribute('data-zoom', String(scale));
      imgEl.setAttribute('style', `transform: scale(${scale}); transform-origin: center center;`);
      resetBtn.textContent = `${Math.round(scale * 100)}%`;
    }
    applyScale(1);
    const outBtn = button(doc, 'artifacts-zoom-btn artifacts-zoom-out', '−', () => applyScale(scale - 0.25));
    const inBtn = button(doc, 'artifacts-zoom-btn artifacts-zoom-in', '+', () => applyScale(scale + 0.25));
    const fitBtn = button(doc, 'artifacts-zoom-btn artifacts-zoom-fit', t('适应'), () => applyScale(1));
    imgEl.addEventListener('dblclick', () => applyScale(scale > 1 ? 1 : 2));
    bar.appendChild(outBtn);
    bar.appendChild(resetBtn);
    bar.appendChild(inBtn);
    bar.appendChild(fitBtn);
    canvas.appendChild(imgEl);
    stage.appendChild(bar);
    stage.appendChild(canvas);
    return stage;
  }

  const HTML_PREVIEW_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; media-src data: blob:; base-uri 'none'; form-action 'none'";
  const HTML_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${HTML_PREVIEW_CSP}">`;
  function withPreviewCspMeta(rawHtml) {
    const raw = String(rawHtml ?? '');
    if (/<head(?=[\s>])[^>]*>/i.test(raw)) return raw.replace(/<head(?=[\s>])[^>]*>/i, match => `${match}${HTML_CSP_META}`);
    if (/^\s*<!doctype[^>]*>/i.test(raw)) return raw.replace(/^\s*<!doctype[^>]*>/i, match => `${match}<head>${HTML_CSP_META}</head>`);
    return `<head>${HTML_CSP_META}</head>${raw}`;
  }

  async function togglePreview(selected) {
    if (!previewBox) return;
    if (!previewBox.hidden && previewFailure === null) { previewBox.hidden = true; return; }
    const frame = findDescendant(previewBox, 'iframe');
    if (!frame) return;
    if (frame.dataset.loadedFor === selected.id && (frame.getAttribute('src') || frame.getAttribute('srcdoc'))) { previewBox.hidden = false; return; }
    if (previewLoading) return;
    previewLoading = true;
    try {
      const client = typeof ctx.client === 'object' && ctx.client ? ctx.client : null;
      if (!client || typeof client.sessionArtifactHtml !== 'function') throw new Error('no client');
      const html = await client.sessionArtifactHtml(selected.sessionId, selected.path);
      if (typeof frame.removeAttribute === 'function') frame.removeAttribute('src');
      else frame.src = '';
      const wrapped = withPreviewCspMeta(html);
      previewFailure = null;
      frame.setAttribute('srcdoc', wrapped);
      frame.dataset.loadedFor = selected.id;
      previewBox.hidden = false;
    } catch (err) {
      previewBox.hidden = true;
      if (typeof frame.removeAttribute === 'function') {
        frame.removeAttribute('src');
        frame.removeAttribute('srcdoc');
      } else {
        frame.src = '';
        frame.srcdoc = '';
      }
      delete frame.dataset.loadedFor;
      previewFailure = { id: str(selected.id), selected, kind: 'html', message: friendlyHtmlPreviewError(err) };
      render();
    } finally {
      previewLoading = false;
    }
  }

  let previewFailure = null; // { id, selected, kind }
  async function openImagePreview(selected) {
    if (!previewBox) return;
    if (!previewBox.hidden && previewFailure === null) { previewBox.hidden = true; return; }
    if (previewLoading) return;
    previewLoading = true;
    try {
      const client = typeof ctx.client === 'object' && ctx.client ? ctx.client : null;
      if (!client || typeof client.sessionArtifactFile !== 'function') throw new Error('no client');
      const data = await client.sessionArtifactFile(selected.sessionId, selected.path);
      const content = str(data?.content).trim();
      if (!content) throw new Error('empty image');
      const mime = str(data?.mimeType) || str(selected.imageMime) || 'image/png';
      previewFailure = null;
      render();
      const image = findDescendant(previewBox, 'img');
      if (!image) throw new Error('no image slot');
      image.setAttribute('src', `data:${mime};base64,${content}`);
      previewBox.hidden = false;
    } catch {
      previewBox.hidden = true;
      previewFailure = { id: str(selected.id), selected, kind: 'image' };
      render();
    } finally {
      previewLoading = false;
    }
  }

  async function openTextPreview(selected) {
    if (!previewBox) return;
    if (!previewBox.hidden && previewFailure === null) { previewBox.hidden = true; return; }
    if (previewLoading) return;
    previewLoading = true;
    try {
      const client = typeof ctx.client === 'object' && ctx.client ? ctx.client : null;
      if (!client || typeof client.sessionArtifactFile !== 'function') throw new Error('no client');
      const data = await client.sessionArtifactFile(selected.sessionId, selected.path);
      const content = str(data?.content);
      if (!content) throw new Error('empty document');
      previewFailure = null;
      render();
      const textNode = findDescendant(previewBox, 'pre');
      if (!textNode) throw new Error('no text slot');
      textNode.textContent = content;
      previewBox.hidden = false;
    } catch {
      previewBox.hidden = true;
      previewFailure = { id: str(selected.id), selected, kind: 'text' };
      render();
    } finally {
      previewLoading = false;
    }
  }

  let feedback = null;
  let pending = null; // { id, effect }
  function showFeedback(next) { feedback = next; render(); }

  function leavePreview() {
    pauseMediaTree(root);
    revokeObjectUrls();
    actionNotice = '';
    apply(backArtifactReader(browser));
  }

  function classifyMobilePreview(selected) {
    const ext = extOf(selected.path || selected.name);
    if (VIDEO_EXTS.has(ext)) return { kind: 'video', ext, executable: false };
    if (AUDIO_EXTS.has(ext)) return { kind: 'audio', ext, executable: false };
    if (/\.html?$/i.test(selected.name || selected.path)) return { kind: 'html', ext, executable: false };
    if (selected.previewKind === 'image') return { kind: 'image', ext, executable: false };
    if (EXTRA_IMAGE_EXTS.has(ext)) return { kind: 'extra-image', ext, executable: false };
    if (selected.previewKind === 'text') return { kind: 'text', ext, executable: false };
    return { kind: 'other', ext, executable: EXEC_EXTS.has(ext) };
  }

  function render() {
    ensureMediaCsp(doc, baseUrl(), win?.location?.origin || '');
    const plan = artifactPagePlan(browser);
    const nodes = [];
    previewBox = null;
    if (previewFailure && (!plan.selected || str(plan.selected.id) !== previewFailure.id)) previewFailure = null;

    const head = el(doc, 'div', 'artifacts-head');
    head.appendChild(el(doc, 'strong', 'artifacts-entry', t(plan.entryLabel)));
    head.appendChild(el(doc, 'span', 'artifacts-count', t('{0} 项', plan.count)));
    if (plan.layout === 'fold') head.appendChild(el(doc, 'span', 'artifacts-layout', t(plan.layoutLabel)));
    nodes.push(head);

    const banners = [];
    if (plan.error) {
      const errorBox = el(doc, 'div', 'artifacts-error');
      errorBox.appendChild(el(doc, 'span', 'artifacts-error-text', plan.error));
      errorBox.appendChild(button(doc, 'artifacts-retry', t('重试'), () => {
        browser = clearError(browser);
        render();
      }));
      banners.push(errorBox);
    }

    if (previewFailure) {
      const box = el(doc, 'div', 'artifacts-preview-error');
      box.setAttribute('role', 'status');
      box.appendChild(el(doc, 'span', 'artifacts-preview-error-text', previewFailure.message || t('预览加载失败，可重试')));
      box.appendChild(button(doc, 'artifacts-preview-retry', t('重试'), () => {
        const target = previewFailure;
        previewFailure = null;
        if (target.kind === 'html') void togglePreview(target.selected);
        else if (target.kind === 'text') void openTextPreview(target.selected);
        else void openImagePreview(target.selected);
      }));
      if (previewFailure.selected && !isOverDownloadLimit(previewFailure.selected.id)) {
        box.appendChild(button(doc, 'artifacts-preview-download', t('下载'), () => {
          apply(downloadArtifact(browser, previewFailure.selected.id, baseUrl(), ctx.peerMeta));
        }));
      }
      banners.push(box);
    }

    if (feedback) {
      const box = el(doc, 'div', `artifacts-download-feedback artifacts-download-${feedback.phase} ${FEEDBACK_MARK[feedback.phase] || ''}`.trim());
      box.setAttribute('role', 'status');
      box.setAttribute('data-phase', feedback.phase);
      box.appendChild(el(doc, 'span', 'artifacts-download-text', feedback.text));
      if (feedback.retry && feedback.effect) {
        box.appendChild(button(doc, 'artifacts-download-retry', t('重试'), () => runDownload(feedback.effect)));
      }
      if (feedback.rebind) {
        box.appendChild(button(doc, 'artifacts-download-rebind', t('去重新绑定'), () => {
          if (typeof hooks.openSettings === 'function') hooks.openSettings();
        }));
      }
      banners.push(box);
    }

    if (!plan.readerVisible) {
      for (const banner of banners) nodes.push(banner);
    }

    const list = el(doc, 'div', 'artifacts-list');
    list.hidden = !plan.listVisible;
    for (const row of plan.artifacts) {
      const overLimit = isOverDownloadLimit(row.id);
      const rowLabel = labelForRow(row);
      const label = `${row.name} · ${row.taskLabel} · ${row.sizeText}${overLimit ? ` · ${t('超过上限')}` : ''} `;
      const item = button(doc, overLimit ? 'artifacts-row artifacts-row-over-limit' : 'artifacts-row', label, () => {
        pauseMediaTree(root);
        revokeObjectUrls();
        actionNotice = '';
        apply(openArtifactReader(browser, row.id));
      });
      if (rowLabel) {
        item.setAttribute('data-artifact-label', rowLabel);
        const tag = el(doc, 'span', 'chip artifact-tag artifacts-row-tag', rowLabel);
        tag.setAttribute('style', 'margin-left:6px;display:inline-block;padding:1px 6px;border-radius:5px;background:#eef3f1;color:#4a5a53;font-size:11px;line-height:1.4;vertical-align:middle;max-width:100%;overflow-wrap:anywhere');
        item.appendChild(tag);
      }
      if (row.selected) item.setAttribute('data-selected', '1');
      if (overLimit) item.setAttribute('data-over-limit', '1');
      list.appendChild(item);
    }
    nodes.push(list);

    const reader = el(doc, 'div', plan.readerVisible ? 'artifacts-reader artifacts-reader-fullscreen' : 'artifacts-reader');
    reader.hidden = !plan.readerVisible;
    if (plan.readerVisible && plan.selected) {
      const selectedOverLimit = isOverDownloadLimit(plan.selected.id);
      const kindInfo = classifyMobilePreview(plan.selected);
      const raw = rawArtifactById(plan.selected.id);
      const sizeText = str(plan.selected.sizeText || formatBytes(raw?.size) || t('未知大小'));
      reader.setAttribute('data-fullscreen', '1');
      reader.setAttribute('data-preview-kind', kindInfo.kind);

      // 顶栏：‹ 返回 / 文件名 / 下载 / 分享
      const topbar = el(doc, 'div', 'artifacts-reader-topbar');
      topbar.appendChild(button(doc, 'artifacts-topbar-back', t('‹ 返回'), () => leavePreview()));
      topbar.appendChild(el(doc, 'h3', 'artifacts-reader-title', plan.selected.name));
      if (selectedOverLimit) {
        const dlBtn = button(doc, 'artifacts-download artifacts-download-disabled', t('超过上限，无法下载'), () => {});
        dlBtn.disabled = true;
        dlBtn.setAttribute('disabled', 'disabled');
        dlBtn.setAttribute('aria-disabled', 'true');
        topbar.appendChild(dlBtn);
      } else {
        topbar.appendChild(button(doc, 'artifacts-download', t('下载 {0}', plan.selected.name), () => {
          apply(downloadArtifact(browser, plan.selected.id, baseUrl(), ctx.peerMeta));
        }));
      }
      topbar.appendChild(button(doc, 'artifacts-topbar-share', t('分享'), () => { void shareSelected(plan.selected); }));
      reader.appendChild(topbar);

      const contentWrap = el(doc, 'div', 'artifacts-reader-content');
      for (const banner of banners) contentWrap.appendChild(banner);
      const selectedLabel = labelForRow(plan.selected);
      contentWrap.appendChild(el(doc, 'p', 'artifacts-reader-meta',
        `${plan.selected.path} · ${selectedLabel || plan.selected.kindLabel} · ${sizeText} · ${t('只读')}`));

      if (actionNotice) {
        const noticeEl = el(doc, 'p', 'artifacts-action-notice', actionNotice);
        noticeEl.setAttribute('role', 'status');
        contentWrap.appendChild(noticeEl);
      }

      if (selectedOverLimit) {
        contentWrap.appendChild(el(doc, 'div', 'artifacts-unsupported-preview', t('文件超过 300MB 下载上限，无法在线预览或下载')));
      } else if (kindInfo.kind === 'video') {
        const inlineUrl = buildInlineMediaUrl(baseUrl(), plan.selected.sessionId, plan.selected.path);
        previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-video');
        previewBox.hidden = false;
        const video = el(doc, 'video', 'artifacts-preview-video-el');
        video.controls = true;
        video.playsInline = true;
        video.preload = 'metadata';
        video.setAttribute('controls', 'controls');
        video.setAttribute('playsinline', 'playsinline');
        video.setAttribute('preload', 'metadata');
        video.setAttribute('src', inlineUrl);
        attachAuthBlobFallback(video, inlineUrl);
        previewBox.appendChild(video);
        previewBox.appendChild(buildRateControls(video));
        contentWrap.appendChild(previewBox);
      } else if (kindInfo.kind === 'audio') {
        const inlineUrl = buildInlineMediaUrl(baseUrl(), plan.selected.sessionId, plan.selected.path);
        previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-audio');
        previewBox.hidden = false;
        const card = el(doc, 'div', 'artifacts-audio-card');
        const headRow = el(doc, 'div', 'artifacts-audio-head');
        headRow.appendChild(el(doc, 'span', 'artifacts-audio-badge', t('音频')));
        const metaWrap = el(doc, 'div', 'artifacts-audio-meta-wrap');
        metaWrap.appendChild(el(doc, 'strong', 'artifacts-audio-name', plan.selected.name));
        metaWrap.appendChild(el(doc, 'span', 'artifacts-audio-size', sizeText));
        headRow.appendChild(metaWrap);
        const audio = el(doc, 'audio', 'artifacts-preview-audio-el');
        audio.controls = true;
        audio.preload = 'metadata';
        audio.setAttribute('controls', 'controls');
        audio.setAttribute('preload', 'metadata');
        audio.setAttribute('src', inlineUrl);
        attachAuthBlobFallback(audio, inlineUrl);
        card.appendChild(headRow);
        card.appendChild(audio);
        card.appendChild(buildRateControls(audio));
        previewBox.appendChild(card);
        contentWrap.appendChild(previewBox);
      } else if (kindInfo.kind === 'html') {
        const htmlSize = Number(raw?.size);
        if (Number.isFinite(htmlSize) && htmlSize > ARTIFACT_HTML_MAX_BYTES) {
          const capBox = el(doc, 'div', 'artifacts-preview-error artifacts-html-cap');
          capBox.setAttribute('role', 'status');
          capBox.appendChild(el(doc, 'span', 'artifacts-preview-error-text', t('该 HTML 文件超过 20MB 在线预览上限，请下载后查看')));
          capBox.appendChild(button(doc, 'artifacts-preview-download', t('下载'), () => {
            apply(downloadArtifact(browser, plan.selected.id, baseUrl(), ctx.peerMeta));
          }));
          contentWrap.appendChild(capBox);
        } else {
          contentWrap.appendChild(button(doc, 'artifacts-preview-toggle', t('预览'), () => {
            void togglePreview(plan.selected);
          }));
          previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-html');
          previewBox.hidden = true;
          const frame = el(doc, 'iframe', 'artifacts-preview-frame');
          // A+ 沙箱：脚本可运行、预览内跳转可用；不放开同源，产物脚本读不到控制台 cookie/存储/父页面。
          frame.setAttribute('sandbox', 'allow-scripts');
          previewBox.appendChild(frame);
          contentWrap.appendChild(previewBox);
        }
      } else if (kindInfo.kind === 'image') {
        if (plan.selected.imageOverCap) {
          contentWrap.appendChild(el(doc, 'div', 'artifacts-image-cap',
            t('图片超过 5MB，无法在线预览，请下载查看')));
        } else {
          contentWrap.appendChild(button(doc, 'artifacts-preview-toggle artifacts-image-preview', t('在线查看'), () => {
            void openImagePreview(plan.selected);
          }));
          previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-image-box');
          previewBox.hidden = true;
          const img = el(doc, 'img', 'artifacts-preview-image');
          img.setAttribute('alt', t('{0} 预览', plan.selected.name));
          previewBox.appendChild(buildZoomableImageBox(img));
          contentWrap.appendChild(previewBox);
        }
      } else if (kindInfo.kind === 'extra-image') {
        // SVG 等扩展图片类型严格按 <img> 显示，绝不走 HTML iframe 执行。
        const inlineUrl = buildInlineMediaUrl(baseUrl(), plan.selected.sessionId, plan.selected.path);
        previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-image-box');
        previewBox.hidden = false;
        const img = el(doc, 'img', 'artifacts-preview-image');
        img.setAttribute('alt', t('{0} 预览', plan.selected.name));
        img.setAttribute('src', inlineUrl);
        previewBox.appendChild(buildZoomableImageBox(img));
        contentWrap.appendChild(previewBox);
      } else if (kindInfo.kind === 'text') {
        if (plan.selected.textOverCap) {
          contentWrap.appendChild(el(doc, 'div', 'artifacts-text-cap',
            t('文本超过 500KB，无法在线预览，请下载查看')));
        } else {
          contentWrap.appendChild(button(doc, 'artifacts-preview-toggle artifacts-text-preview', t('在线预览'), () => {
            void openTextPreview(plan.selected);
          }));
          previewBox = el(doc, 'div', 'artifacts-preview artifacts-preview-doc');
          previewBox.hidden = true;
          const textNode = el(doc, 'pre', 'artifacts-preview-text');
          textNode.setAttribute('style', 'white-space: pre-wrap; overflow-wrap: anywhere; max-height: 62vh; overflow-y: auto;');
          previewBox.appendChild(textNode);
          contentWrap.appendChild(previewBox);
        }
      } else {
        // 其他类型与可执行文件：显示图标、名称、大小与「下载 / 用系统打开 / 分享」，不运行可执行文件。
        const card = el(doc, 'div', 'artifacts-other-card');
        card.appendChild(el(doc, 'div', 'artifacts-other-icon', kindInfo.ext ? `.${kindInfo.ext.toUpperCase()}` : 'FILE'));
        card.appendChild(el(doc, 'strong', 'artifacts-other-name', plan.selected.name));
        card.appendChild(el(doc, 'span', 'artifacts-other-size', sizeText));
        const hint = kindInfo.executable
          ? t('可执行或安装包文件不在预览中运行，请下载或用系统打开')
          : t('该格式暂不支持在线预览，请下载后查看');
        card.appendChild(el(doc, 'div', 'artifacts-unsupported-preview', hint));
        const actions = el(doc, 'div', 'artifacts-other-actions');
        actions.appendChild(button(doc, 'artifacts-card-download', t('下载'), () => {
          apply(downloadArtifact(browser, plan.selected.id, baseUrl(), ctx.peerMeta));
        }));
        actions.appendChild(button(doc, 'artifacts-card-open', t('用系统打开'), () => {
          void openWithSystem(plan.selected);
        }));
        actions.appendChild(button(doc, 'artifacts-card-share', t('分享'), () => {
          void shareSelected(plan.selected);
        }));
        card.appendChild(actions);
        contentWrap.appendChild(card);
      }

      reader.appendChild(contentWrap);
    }
    nodes.push(reader);

    const backBar = el(doc, 'div', 'artifacts-back');
    if (plan.canReturn) {
      backBar.appendChild(button(doc, 'artifacts-back-session', t('返回会话'), () => leavePreview()));
    } else if (plan.readerVisible) {
      backBar.appendChild(button(doc, 'artifacts-back-list', t('返回列表'), () => leavePreview()));
    }
    if (backBar.children.length) nodes.push(backBar);

    root.replaceChildren(...nodes);
  }

  function apply(effectSet) {
    if (!effectSet) return;
    browser = effectSet.browser;
    render();
    for (const effect of effectSet.effects || []) {
      if (effect.type === 'selectTab') {
        if (typeof hooks.selectTab === 'function') hooks.selectTab(effect.page);
        else if (typeof win?.AutoloopNav?.selectTab === 'function') win.AutoloopNav.selectTab(effect.page);
      } else if (effect.type === 'pushView' && typeof hooks.pushView === 'function') {
        hooks.pushView(effect.view);
      } else if (effect.type === 'popView' && typeof hooks.popView === 'function') {
        hooks.popView();
      } else if (effect.type === 'restoreSession' && typeof hooks.restoreSession === 'function') {
        hooks.restoreSession(effect.payload);
      } else if (effect.type === 'download') {
        runDownload(effect);
      }
    }
  }

  function runDownload(effect) {
    pending = null;
    const bridge = effect.vpn ? hooks.downloadVpn : hooks.download;
    if (typeof bridge !== 'function') {
      showFeedback({ ...downloadFeedback('failure', { name: effect.name, reason: 'NO_BRIDGE' }), effect });
      return;
    }
    showFeedback(downloadFeedback('downloading', { name: effect.name }));
    let result;
    try { result = effect.vpn ? bridge(effect) : bridge(effect.url, effect.name); }
    catch (error) { result = Promise.reject(error); }
    const fail = reason => showFeedback({ ...downloadFeedback('failure', { name: effect.name, reason }), effect });
    Promise.resolve(result).then(r => {
      const started = r === true || (r && typeof r === 'object' && r.started === true);
      if (!started) { fail(r && typeof r === 'object' ? r.reason : ''); return; }
      if (r && typeof r === 'object' && r.id !== undefined && r.id !== null) pending = { id: r.id, effect };
      else showFeedback({ ...downloadFeedback('success', { name: effect.name }) });
    }).catch(error => fail(String(error?.message || '')));
  }

  const onDownloadComplete = event => {
    if (!pending || String(event?.detail?.id) !== String(pending.id)) return;
    const { effect } = pending;
    pending = null;
    showFeedback(event.detail.ok
      ? downloadFeedback('success', { name: effect.name })
      : { ...downloadFeedback('failure', { name: effect.name }), effect });
  };

  hooks.openSessionArtifacts = (sessionId, opts = {}) => {
    const supplied = opts && typeof opts === 'object' ? opts : {};
    const value = supplied.artifacts !== undefined
      ? supplied.artifacts
      : (typeof hooks.artifactsForSession === 'function' ? hooks.artifactsForSession(sessionId) : []);
    const open = artifacts => {
      const items = Array.isArray(artifacts) ? artifacts : [];
      rememberOverLimit(items, sessionId);
      apply(wireOpenSessionArtifacts(browser, {
        artifacts: items,
        sessionId, returnState: supplied.returnState, layout: detectLayout(win),
      }));
    };
    if (value && typeof value.then === 'function') {
      value.then(open).catch(() => { browser = setError(browser, '产物列表加载失败，可重试'); render(); });
      return;
    }
    open(value);
  };

  const onViewPopped = event => {
    if (event?.detail?.id !== ARTIFACT_READ_VIEW || !browser.opened) return;
    pauseMediaTree(root);
    revokeObjectUrls();
    browser = backArtifactReader(browser).browser;
    render();
  };
  const onResize = () => {
    const layout = detectLayout(win);
    if (browser.layout !== layout) {
      pauseMediaTree(root);
      browser = createArtifactBrowser({ ...browser, layout });
      render();
    }
  };
  const onVisibilityChange = () => {
    if (doc?.hidden) pauseMediaTree(root);
  };
  const onPageHide = () => {
    pauseMediaTree(root);
  };
  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('autoloop:view-popped', onViewPopped);
    win.addEventListener('resize', onResize);
    win.addEventListener('autoloop:download-complete', onDownloadComplete);
    win.addEventListener('pagehide', onPageHide);
  }
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  const unsubscribeLanguage = onLangChange(() => {
    const plan = artifactPagePlan(browser);
    const update = (selector, value) => { const element = root.querySelector(selector); if (element) element.textContent = value; };
    update('.artifacts-entry', t(plan.entryLabel));
    update('.artifacts-count', t('{0} 项', plan.count));
    if (plan.layout === 'fold') update('.artifacts-layout', t(plan.layoutLabel));
    for (const [selector, key] of [['.artifacts-retry', '重试'], ['.artifacts-preview-retry', '重试'], ['.artifacts-download-retry', '重试'], ['.artifacts-download-rebind', '去重新绑定'], ['.artifacts-topbar-back', '‹ 返回'], ['.artifacts-topbar-share', '分享'], ['.artifacts-audio-badge', '音频'], ['.artifacts-preview-download', '下载'], ['.artifacts-card-download', '下载'], ['.artifacts-card-open', '用系统打开'], ['.artifacts-card-share', '分享'], ['.artifacts-back-session', '返回会话'], ['.artifacts-back-list', '返回列表'], ['.artifacts-image-cap', '图片超过 5MB，无法在线预览，请下载查看'], ['.artifacts-text-cap', '文本超过 500KB，无法在线预览，请下载查看']]) {
      for (const element of root.querySelectorAll(selector)) element.textContent = t(key);
    }
    if (plan.selected) {
      update('.artifacts-download', isOverDownloadLimit(plan.selected.id) ? t('超过上限，无法下载') : t('下载 {0}', plan.selected.name));
      const kind = classifyMobilePreview(plan.selected);
      update('.artifacts-preview-toggle', t(kind.kind === 'image' ? '在线查看' : kind.kind === 'text' ? '在线预览' : '预览'));
      const image = root.querySelector('.artifacts-preview-image');
      if (image) image.setAttribute('alt', t('{0} 预览', plan.selected.name));
      const raw = rawArtifactById(plan.selected.id);
      const size = str(plan.selected.sizeText || formatBytes(raw?.size) || t('未知大小'));
      update('.artifacts-reader-meta', `${plan.selected.path} · ${labelForRow(plan.selected) || plan.selected.kindLabel} · ${size} · ${t('只读')}`);
      update('.artifacts-unsupported-preview', isOverDownloadLimit(plan.selected.id) ? t('文件超过 300MB 下载上限，无法在线预览或下载') : t(kind.executable ? '可执行或安装包文件不在预览中运行，请下载或用系统打开' : '该格式暂不支持在线预览，请下载后查看'));
    }
    const rows = root.querySelectorAll('.artifacts-row');
    plan.artifacts.forEach((row, index) => {
      if (!rows[index]) return;
      const label = `${row.name} · ${row.taskLabel} · ${row.sizeText}${isOverDownloadLimit(row.id) ? ` · ${t('超过上限')}` : ''} `;
      if (rows[index].firstChild?.nodeType === 3) rows[index].firstChild.nodeValue = label;
      const tag = rows[index].querySelector('.artifacts-row-tag');
      if (tag) tag.textContent = labelForRow(row);
    });
  });
  render();
  return () => {
    unsubscribeLanguage();
    pauseMediaTree(root);
    revokeObjectUrls();
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('autoloop:view-popped', onViewPopped);
      win.removeEventListener('resize', onResize);
      win.removeEventListener('autoloop:download-complete', onDownloadComplete);
      win.removeEventListener('pagehide', onPageHide);
    }
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };
}
