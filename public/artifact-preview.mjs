// 网页产物预览与下载共享模块（会话产物 + 归档任务环产物共走同一套对话框与流式预览）
import { renderMarkdown } from './markdown-view.mjs';

const $ = id => document.getElementById(id);
const el = (tag, cls) => {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
};

export async function openArtifactPreview({ mode = 'session', id = '', taskId = '', filePath = '', fetchJson }) {
  const dialog = $('artifact-dialog');
  const body = $('artifact-body');
  if (!dialog || !body) return;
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
  const ext = (/\.([a-z0-9]+)$/i.exec(filePath) || [])[1]?.toLowerCase() || '';
  const fileUrl = isArchive
    ? `/api/archive/file?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/file?path=${encodeURIComponent(filePath)}`;
  const previewUrl = isArchive
    ? `/api/archive/preview?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/preview?path=${encodeURIComponent(filePath)}`;
  const inlineUrl = isArchive
    ? `/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}&inline=1`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}&inline=1`;

  if (/\.html?$/i.test(filePath)) {
    const file = await fetchJson(fileUrl);
    $('artifact-title').textContent = file.name;
    const frame = el('iframe', 'artifact-frame');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = previewUrl;
    body.append(frame);
  } else if (['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
    $('artifact-title').textContent = filePath.split('/').pop();
    const img = el('img', 'artifact-image');
    img.src = inlineUrl;
    img.alt = '产物图片预览';
    body.append(img);
  } else if (['mp4', 'webm', 'mov', 'm4v'].includes(ext)) {
    $('artifact-title').textContent = filePath.split('/').pop();
    const video = el('video', 'artifact-video');
    video.controls = true; video.autoplay = true; video.loop = true; video.playsInline = true;
    video.src = inlineUrl;
    body.append(video);
  } else if (ext === 'pdf') {
    $('artifact-title').textContent = filePath.split('/').pop();
    const frame = el('iframe', 'artifact-frame');
    frame.src = inlineUrl;
    body.append(frame);
  } else {
    const file = await fetchJson(fileUrl);
    $('artifact-title').textContent = file.name;
    body.append(renderMarkdown(file.content));
  }
  dialog.showModal();
}

export async function downloadArtifactFile({ id = '', taskId = '', filePath = '' }) {
  const url = taskId
    ? `/api/archive/download?taskId=${encodeURIComponent(taskId)}&path=${encodeURIComponent(filePath)}`
    : `/api/scheduling-sessions/${encodeURIComponent(id)}/download?path=${encodeURIComponent(filePath)}`;
  const check = await fetch(url, { method: 'HEAD' });
  if (!check.ok) throw new Error('产物不存在、无法读取或超过下载上限');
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
  $('artifact-dialog')?.close();
}