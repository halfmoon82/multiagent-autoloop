// 已归档任务的产物：只读列出并读取该任务真实存在的交付文件。
// 来源两处：① 登记过的 DAG 终态交付报告（session-artifacts/<会话>.json，带 runId）；
// ② 计划里节点声明、且项目里真实存在的文件（contract.files / files）。
// 串行链目前没有产物登记，返回空数组，由界面如实提示。
import { closeSync, createReadStream, existsSync, fstatSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { MAX_DOWNLOAD_BYTES, readArtifact, resolveDownload } from './artifacts.mjs';

// 服务端与 Mac 桌面端共用的内联预览 MIME 表（补齐音频；SVG 仅按图片渲染，不作为 HTML 执行）。
export const INLINE_MIME = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.ogv': 'video/ogg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.flac': 'audio/flac',
  '.weba': 'audio/webm',
});

// SVG 仅允许按 <img> 显示；若被直接顶层打开或嵌入，通过无 allow-scripts 的 sandbox + script-src 'none' 阻断脚本执行。
export const SVG_INLINE_CSP = "sandbox; default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.avif', '.ico', '.svg']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv']);
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.ogg', '.oga', '.opus', '.flac', '.weba']);

// 服务端与 Mac 共用的「预览类型 / 回退」判定：
// - 图片（含 SVG）、音视频、PDF 支持 inline=1 内联；其中 SVG 标记 imageOnly 且禁止作为 HTML 执行；
// - HTML 仅允许走沙箱 /preview，不走 /download?inline=1（下载路由回退为 attachment）；
// - 其余类型统一回退为下载或纯文本读取。
export function classifyArtifactPreview(filePathOrName) {
  const ext = path.extname(String(filePathOrName || '')).toLowerCase();
  const inlineMime = INLINE_MIME[ext] || null;
  if (IMAGE_EXTS.has(ext)) {
    return Object.freeze({
      ext, kind: 'image', inlineMime, inlineable: true, imageOnly: true,
      allowSameOriginFrame: false, htmlExecutable: false, fallback: 'download',
    });
  }
  if (VIDEO_EXTS.has(ext)) {
    return Object.freeze({
      ext, kind: 'video', inlineMime, inlineable: true, imageOnly: false,
      allowSameOriginFrame: false, htmlExecutable: false, fallback: 'download',
    });
  }
  if (AUDIO_EXTS.has(ext)) {
    return Object.freeze({
      ext, kind: 'audio', inlineMime, inlineable: true, imageOnly: false,
      allowSameOriginFrame: false, htmlExecutable: false, fallback: 'download',
    });
  }
  if (ext === '.pdf') {
    return Object.freeze({
      ext, kind: 'pdf', inlineMime, inlineable: true, imageOnly: false,
      allowSameOriginFrame: true, htmlExecutable: false, fallback: 'download',
    });
  }
  if (ext === '.html' || ext === '.htm') {
    return Object.freeze({
      ext, kind: 'html', inlineMime: null, inlineable: false, imageOnly: false,
      allowSameOriginFrame: false, htmlExecutable: true, fallback: 'download',
    });
  }
  if (ext === '.md' || ext === '.markdown') {
    return Object.freeze({
      ext, kind: 'markdown', inlineMime: null, inlineable: false, imageOnly: false,
      allowSameOriginFrame: false, htmlExecutable: false, fallback: 'text',
    });
  }
  return Object.freeze({
    ext, kind: 'other', inlineMime: null, inlineable: false, imageOnly: false,
    allowSameOriginFrame: false, htmlExecutable: false, fallback: 'download',
  });
}

export function resolveInlineDownload(filePathOrName, { inline = false } = {}) {
  const preview = classifyArtifactPreview(filePathOrName);
  if (inline && preview.inlineable && preview.inlineMime) {
    return {
      inline: true,
      kind: preview.kind,
      contentType: preview.inlineMime,
      disposition: 'inline',
      allowSameOriginFrame: preview.allowSameOriginFrame,
      cspOverride: preview.inlineMime === 'image/svg+xml' ? SVG_INLINE_CSP : null,
    };
  }
  return {
    inline: false,
    kind: preview.kind,
    contentType: 'application/octet-stream',
    disposition: 'attachment',
    allowSameOriginFrame: false,
    cspOverride: null,
  };
}

export function isSvgPreviewBlocked(filePathOrName) {
  return classifyArtifactPreview(filePathOrName).inlineMime === 'image/svg+xml';
}

// 单段字节 Range 解析（支持 bytes=start-end、bytes=start-、bytes=-suffix 与 If-Range 版本校验）。
// 多段或非 bytes 单位按 RFC 9110 回退 200 全量；单段越界/倒置/空文件返回 invalid（调用方回 416）。
export function parseSingleByteRange(rangeHeader, size, { ifRange, etag } = {}) {
  if (typeof rangeHeader !== 'string' || !rangeHeader.trim()) return { kind: 'full' };
  if (ifRange && etag && ifRange !== etag) return { kind: 'full' };
  const trimmed = rangeHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: 'full' };
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(',')) return { kind: 'full' };
  const match = /^(\d*)-(\d*)$/.exec(spec);
  if (!match || (!match[1] && !match[2])) return { kind: 'invalid' };
  if (size <= 0) return { kind: 'invalid' };
  if (!match[1]) {
    const suffix = Number(match[2]);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: 'invalid' };
    return { kind: 'partial', start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const rawEnd = match[2] ? Number(match[2]) : size - 1;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(rawEnd) || start >= size || rawEnd < start) {
    return { kind: 'invalid' };
  }
  return { kind: 'partial', start, end: Math.min(rawEnd, size - 1) };
}

// 四条下载路由（网页会话、网页归档、设备归档、设备会话）共用流式下载与单段 Range（206/416）响应器。
export async function streamFileDownload(req, res, file, { inline = false, baseHeaders = {}, maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const fd = openSync(file.real, 'r');
  let transferred = false;
  try {
    const stat = fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    if (size > maxBytes) {
      throw Object.assign(new Error('文件超过 300MB 下载上限'), { status: 400 });
    }
    const etag = `"${stat.dev.toString(16)}-${stat.ino.toString(16)}-${stat.size.toString(16)}-${stat.mtimeNs.toString(16)}-${stat.ctimeNs.toString(16)}"`;
    const rangeResult = parseSingleByteRange(req.headers.range, size, { ifRange: req.headers['if-range'], etag });
    if (rangeResult.kind === 'invalid') {
      res.writeHead(416, { ...baseHeaders, 'accept-ranges': 'bytes', 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    const preview = resolveInlineDownload(file.name, { inline });
    const asciiName = file.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
    const partial = rangeResult.kind === 'partial';
    const headers = {
      ...baseHeaders,
      'content-type': preview.contentType,
      'content-length': String(partial ? rangeResult.end - rangeResult.start + 1 : size),
      'accept-ranges': 'bytes',
      etag,
      ...(partial ? { 'content-range': `bytes ${rangeResult.start}-${rangeResult.end}/${size}` } : {}),
      'content-disposition': `${preview.disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.name)}`,
    };
    if (preview.allowSameOriginFrame) {
      headers['x-frame-options'] = 'SAMEORIGIN';
      if (typeof headers['content-security-policy'] === 'string') {
        headers['content-security-policy'] = headers['content-security-policy'].replace("frame-ancestors 'none'", "frame-ancestors 'self'");
      }
    }
    if (preview.cspOverride) {
      headers['content-security-policy'] = preview.cspOverride;
      headers['x-frame-options'] = 'DENY';
    }
    res.writeHead(partial ? 206 : 200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    transferred = true;
    await new Promise(resolve => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const stream = createReadStream(file.real, { fd, autoClose: true, ...(partial ? { start: rangeResult.start, end: rangeResult.end } : {}) });
      stream.once('error', () => { res.destroy(); done(); });
      res.once('finish', done);
      res.once('close', () => { stream.destroy(); done(); });
      stream.pipe(res);
    });
  } finally {
    if (!transferred) {
      try { closeSync(fd); } catch { /* 已关闭 */ }
    }
  }
}

const MAX_FILES = 30;
const MAX_JSON_BYTES = 256 * 1024;

const readJson = file => {
  try {
    if (statSync(file).size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch { return null; }
};

const cleanRelative = value => {
  const rel = String(value || '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return null;
  return rel;
};

// 计划里节点声明的交付物：contract.artifacts 显式清单全收；否则只收 files 里的文档/页面/图片/安装包等，
// 代码、测试、配置这类实现细节不算「产物」，避免列表被 .js/.json 淹没。整合审阅节点不写文件，跳过。
const DELIVERABLE_EXT = /\.(md|markdown|html?|pdf|png|jpe?g|gif|webp|bmp|avif|ico|svg|mp4|webm|mov|m4v|ogv|mp3|wav|m4a|aac|ogg|oga|opus|flac|weba|zip|tgz|tar\.gz|apk|aab|ipa|dmg|pkg|exe|msi|whl|jar|srt|vtt|csv|xlsx|docx|pptx)$/i;

export function planFiles(project, planId) {
  const plan = readJson(path.join(String(project || ''), 'docs', 'dag-plans', `${String(planId || '')}.json`));
  if (!plan || !Array.isArray(plan.nodes)) return [];
  const out = new Set();
  for (const node of plan.nodes) {
    if (!node || node.id === 'integration-review' || node.integration_review) continue;
    if (Array.isArray(node.contract?.artifacts) && node.contract.artifacts.length) {
      for (const file of node.contract.artifacts) { const rel = cleanRelative(file); if (rel) out.add(rel); }
      continue;
    }
    const files = [...(Array.isArray(node.contract?.files) ? node.contract.files : []), ...(Array.isArray(node.files) ? node.files : [])];
    for (const file of files) {
      const rel = cleanRelative(file);
      if (rel && DELIVERABLE_EXT.test(rel)) out.add(rel);
    }
  }
  return [...out];
}

// 该运行登记过的终态交付报告：session-artifacts 目录下每个会话一份数组，按 runId 归属。
export function registeredReports(root, runId) {
  const dir = path.join(String(root || ''), 'session-artifacts');
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const list = readJson(path.join(dir, name));
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || entry.runId !== runId) continue;
      const rel = cleanRelative(entry.path);
      if (!rel) continue;
      out.push({ path: rel, name: String(entry.name || path.basename(rel)), size: Number(entry.size) || 0, at: entry.at || null,
        label: String(entry.label || 'DAG 终态交付报告'), source: 'dag-final-report' });
    }
  }
  return out;
}

const fileInfo = (project, rel) => {
  try {
    const abs = path.resolve(project, rel);
    const base = path.resolve(project) + path.sep;
    if (!abs.startsWith(base)) return null;
    const stat = statSync(abs);
    return stat.isFile() ? { size: stat.size } : null;
  } catch { return null; }
};

export function listArchiveArtifacts({ root, item, maxFiles = MAX_FILES } = {}) {
  if (!item || item.kind !== 'dag') return [];
  const project = String(item.project || '');
  if (!project) return [];
  const files = new Map();
  for (const entry of registeredReports(root, item.runId)) files.set(entry.path, entry);
  for (const rel of planFiles(project, item.source)) {
    if (files.has(rel)) continue;
    const info = fileInfo(project, rel);
    if (!info) continue;
    files.set(rel, { path: rel, name: path.basename(rel), size: info.size, at: null, label: '节点产物', source: 'plan-file' });
  }
  return [...files.values()].slice(0, maxFiles);
}

const assertItem = item => {
  if (!item || item.kind !== 'dag' || !item.project) throw new Error('该任务没有登记产物');
  return String(item.project);
};

export function readArchiveArtifact({ item, filePath }) {
  return readArtifact(assertItem(item), String(filePath || ''));
}

export function resolveArchiveDownload({ item, filePath }) {
  return resolveDownload(assertItem(item), String(filePath || ''));
}
