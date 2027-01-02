// 调度会话产物：会话工作目录（目标项目仓库）下由会话生成的全类型文件只读发现、读取与下载。
// 硬边界：只读、禁止越界（realpath 前缀校验 + 逐段符号链接逃逸拒绝）、3 层深度与 50 项封顶（下载不限大小）。
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

// 可直接按富文档渲染（Markdown/HTML）的扩展名；不再作为产物资格白名单。
export const ARTIFACT_EXTENSIONS = new Set(['.md', '.markdown', '.html', '.htm']);
// 历史导出的常见交付物扩展名集合（保留导出以兼容旧调用方，不再作为产物资格白名单）。
export const DOWNLOAD_EXTENSIONS = new Set(['.apk', '.hap', '.app', '.sha256', '.ipa', '.zip', '.tgz', '.dmg', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.mov', '.m4v', '.xlsx', '.docx', '.pptx']);
// 主人 2026-12-31 定：产物下载不再设大小上限（流式 + Range，不入内存）；保留常量与 overDownloadLimit 字段以兼容旧调用方，恒为 false。
export const MAX_DOWNLOAD_BYTES = Number.POSITIVE_INFINITY;
export const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.worktrees', 'dist', 'build', 'coverage', '.next', '.cache']);
export const MAX_DEPTH = 3;
export const MAX_FILES = 50;
export const MAX_BYTES = 500 * 1024;
export const MAX_HTML_PREVIEW_BYTES = 20 * 1024 * 1024;
export const MAX_ARTIFACT_LABEL_LENGTH = 32;
export const SESSION_ARTIFACTS_DIR = 'session-artifacts';
export const EXPLICIT_SESSION_ARTIFACT_SOURCES = new Set(['explicit', 'session-explicit', 'assistant', 'user']);
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const HTML_BRACKET_RE = /[<>]/;
const normalizeRelPath = value => String(value ?? '').replace(/\\/g, '/');

const LABEL_BY_EXT = new Map([
  ['.html', '网页预览'], ['.htm', '网页预览'],
  ['.pdf', 'PDF 文档'],
  ['.md', '文档'], ['.markdown', '文档'], ['.txt', '文档'], ['.rst', '文档'], ['.adoc', '文档'], ['.rtf', '文档'],
  ['.png', '图片'], ['.jpg', '图片'], ['.jpeg', '图片'], ['.gif', '图片'], ['.webp', '图片'],
  ['.svg', '图片'], ['.bmp', '图片'], ['.avif', '图片'], ['.ico', '图片'], ['.heic', '图片'], ['.heif', '图片'],
  ['.mp4', '视频'], ['.webm', '视频'], ['.mov', '视频'], ['.m4v', '视频'], ['.ogv', '视频'], ['.mkv', '视频'], ['.avi', '视频'],
  ['.mp3', '音频'], ['.wav', '音频'], ['.m4a', '音频'], ['.aac', '音频'], ['.ogg', '音频'],
  ['.oga', '音频'], ['.opus', '音频'], ['.flac', '音频'], ['.weba', '音频'],
  ['.apk', '安装包'], ['.hap', '安装包'], ['.app', '安装包'], ['.ipa', '安装包'], ['.dmg', '安装包'],
  ['.pkg', '安装包'], ['.msi', '安装包'], ['.exe', '安装包'], ['.deb', '安装包'], ['.rpm', '安装包'], ['.appimage', '安装包'],
  ['.zip', '压缩包'], ['.tar', '压缩包'], ['.gz', '压缩包'], ['.tgz', '压缩包'],
  ['.bz2', '压缩包'], ['.xz', '压缩包'], ['.7z', '压缩包'], ['.rar', '压缩包'],
  ['.doc', '办公文档'], ['.docx', '办公文档'], ['.xls', '办公文档'], ['.xlsx', '办公文档'],
  ['.ppt', '办公文档'], ['.pptx', '办公文档'], ['.csv', '办公文档'], ['.ods', '办公文档'], ['.odt', '办公文档'], ['.odp', '办公文档'],
]);

// shortcut: inferDefaultArtifactLabel 基于扩展名与来源无模型确定性推导默认中文类型标签, 精细业务用途由显式登记 label 承载
export function inferDefaultArtifactLabel(entry) {
  if (entry && typeof entry === 'object' && entry.source === 'dag-final-report') {
    return 'DAG 终态交付报告';
  }
  const target = typeof entry === 'string'
    ? entry
    : String(entry?.path || entry?.name || '');
  const ext = path.extname(target).toLowerCase();
  if (ext && LABEL_BY_EXT.has(ext)) return LABEL_BY_EXT.get(ext);
  if (entry && typeof entry === 'object' && entry.kind === 'doc') return '文档';
  return '文件';
}

export function validateArtifactLabel(raw, { maxLength = MAX_ARTIFACT_LABEL_LENGTH } = {}) {
  if (typeof raw !== 'string') throw new Error('产物说明必须是单行纯文本字符串');
  if (CONTROL_CHAR_RE.test(raw) || HTML_BRACKET_RE.test(raw)) {
    throw new Error('产物说明必须是单行纯文本，不能包含换行、控制字符或 HTML 标签');
  }
  const clean = raw.trim();
  if (!clean) throw new Error('产物说明不能为空');
  if ([...clean].length > maxLength) throw new Error(`产物说明不能超过 ${maxLength} 字`);
  return clean;
}

function cleanStoredLabel(raw) {
  if (typeof raw !== 'string') return '';
  if (CONTROL_CHAR_RE.test(raw)) return '';
  return raw.trim();
}

function insideRoot(root, target) {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
}

export function compareArtifacts(a, b) {
  const expA = a?.explicit ? 1 : 0;
  const expB = b?.explicit ? 1 : 0;
  if (expA !== expB) return expB - expA; // 显式交付优先
  const atCmp = String(b?.at || '').localeCompare(String(a?.at || ''));
  if (atCmp !== 0) return atCmp;
  const pathCmp = String(a?.path || '').localeCompare(String(b?.path || ''));
  if (pathCmp !== 0) return pathCmp;
  return String(a?.sessionId || '').localeCompare(String(b?.sessionId || ''));
}

// 五处共用唯一资格判断（回退扫描、轮次快照、显式登记、读取、下载）：
// 去掉扩展名白名单；统一强制工作目录内相对路径、3 层深度上限、跳过隐藏与排除目录、跳过 macOS .app 目录包、拒绝符号链接逃逸与非普通文件。
export function validateArtifactPath(cwd, relPath, { maxDepth = MAX_DEPTH, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!cwd) throw new Error('会话没有工作目录');
  const raw = String(relPath ?? '');
  if (!raw || raw.includes('\0') || path.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('/') || raw.startsWith('\\')) {
    throw new Error('路径越界：只允许会话工作目录内的相对路径');
  }
  const normalized = normalizeRelPath(raw);
  const segments = normalized.split('/');
  if (!segments.length || segments.some(seg => !seg || seg === '.' || seg === '..')) {
    throw new Error('路径越界：只允许会话工作目录内的相对路径');
  }
  if (segments.length > maxDepth) {
    throw new Error(`路径超过 ${maxDepth} 层深度上限：${normalized}`);
  }
  if (segments.some(seg => seg.startsWith('.'))) {
    throw new Error(`不允许访问隐藏路径：${normalized}`);
  }
  if (segments.some(seg => EXCLUDED_DIRS.has(seg)) || segments.slice(0, -1).some(seg => path.extname(seg).toLowerCase() === '.app')) {
    throw new Error(`路径位于排除目录内，不允许访问：${normalized}`);
  }
  const rootReal = realpathSync(cwd);
  let cursor = rootReal;
  let stat;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    try { stat = lstatSync(cursor); } catch { throw new Error(`产物文件不存在：${normalized}`); }
    if (stat.isSymbolicLink()) {
      throw new Error('路径越界：产物路径不允许符号链接逃逸');
    }
  }
  if (!stat.isFile()) throw new Error(`产物文件不存在：${normalized}`);
  let real;
  try { real = realpathSync(cursor); } catch { throw new Error(`产物文件不存在：${normalized}`); }
  if (!insideRoot(rootReal, real)) throw new Error('路径越界：符号链接不能指向工作目录之外');
  const ext = path.extname(normalized).toLowerCase();
  const kind = ARTIFACT_EXTENSIONS.has(ext) ? 'doc' : 'file';
  return {
    path: normalized,
    real,
    name: path.basename(normalized),
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    at: stat.mtime.toISOString(),
    kind,
    overDownloadLimit: stat.size > maxDownloadBytes,
  };
}

function walkEligibleArtifacts(cwd, { maxDepth = MAX_DEPTH, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!cwd) return [];
  const root = realpathSync(cwd);
  const items = [];
  const walk = (dir, depth) => {
    if (depth >= maxDepth) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name) || entry.name.includes('\\')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Dirent 是 lstat 语义：符号链接目录不进入；macOS 目录型 .app 包跳过（单文件 HarmonyOS .app 放行）
        if (path.extname(entry.name).toLowerCase() === '.app') continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const rel = normalizeRelPath(path.relative(root, full));
        try {
          items.push(validateArtifactPath(root, rel, { maxDepth, maxDownloadBytes }));
        } catch { /* 竞态删除或不符合资格规则的条目跳过 */ }
      }
    }
  };
  walk(root, 0);
  return items;
}

// 回退扫描：先按 since 归属过滤，再排序，最后截断 50 项（不在遍历中途截断）。
export function listArtifacts(cwd, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES, since = null, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!cwd) return [];
  const sinceMs = since ? Date.parse(since) : NaN;
  const files = [];
  for (const info of walkEligibleArtifacts(cwd, { maxDepth, maxDownloadBytes })) {
    if (Number.isFinite(sinceMs) && info.mtimeMs < sinceMs) continue;
    files.push({
      path: info.path,
      name: info.name,
      size: info.size,
      at: info.at,
      kind: info.kind,
      overDownloadLimit: info.overDownloadLimit,
    });
  }
  return files.sort(compareArtifacts).slice(0, maxFiles);
}

// 读取预览：共用统一资格校验；支持任意 UTF-8 纯文本预览回退（上限 500KB），二进制文件明确拒绝。
export function readArtifact(cwd, relPath, { maxBytes = MAX_BYTES, maxDepth = MAX_DEPTH, session, root } = {}) {
  const info = validateArtifactPath(cwd, relPath, { maxDepth });
  if (session) assertSessionOwnership(session, info, root);
  if (info.size > maxBytes) throw new Error(`产物文件过大（${Math.round(info.size / 1024)}KB，上限 ${Math.round(maxBytes / 1024)}KB）`);
  // 注意：stat 与读取之间存在文件增长窗口；本机单人控制台、产物来源为本机 worker，风险可接受
  const bytes = readFileSync(info.real);
  if (bytes.includes(0)) throw new Error(`不支持纯文本预览：二进制文件请下载查看（${info.path}）`);
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`不支持纯文本预览：非 UTF-8 文件请下载查看（${info.path}）`);
  }
  return { path: info.path, name: info.name, content };
}

// 下载：共用统一资格校验；放开全部文件类型，不限大小。
export function resolveDownload(cwd, relPath, { maxBytes = MAX_DOWNLOAD_BYTES, maxDepth = MAX_DEPTH, session, root } = {}) {
  const info = validateArtifactPath(cwd, relPath, { maxDepth, maxDownloadBytes: maxBytes });
  if (session) assertSessionOwnership(session, info, root);
  if (info.overDownloadLimit) throw new Error(`产物文件过大（${Math.ceil(info.size / 1024 / 1024)}MB，上限 ${Math.round(maxBytes / 1024 / 1024)}MB）`);
  return { real: info.real, name: info.name, size: info.size };
}

function previewTooLargeError(maxBytes = MAX_HTML_PREVIEW_BYTES) {
  const limitMb = Math.max(1, Math.round(maxBytes / 1024 / 1024));
  const err = new Error(`该 HTML 文件超过 ${limitMb}MB 在线预览上限，请下载后查看`);
  err.status = 413;
  err.code = 'PREVIEW_TOO_LARGE';
  return err;
}

// 从已通过统一安全校验的下载解析结果读取 HTML 预览正文（默认 20MB 独立上限，先按 stat.size 拦截再核验实读字节）。
export function readResolvedHtmlPreview(resolved, { relPath = '', maxBytes = MAX_HTML_PREVIEW_BYTES } = {}) {
  if (!resolved?.real) {
    const err = new Error('产物不存在或已移出会话目录');
    err.status = 404;
    throw err;
  }
  if (Number(resolved.size) > maxBytes) throw previewTooLargeError(maxBytes);
  const bytes = readFileSync(resolved.real);
  if (bytes.length > maxBytes) throw previewTooLargeError(maxBytes);
  if (bytes.includes(0)) {
    const err = new Error(`不支持纯文本预览：二进制文件请下载查看（${relPath || resolved.name || ''}）`);
    err.status = 400;
    throw err;
  }
  let content;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    const err = new Error(`不支持纯文本预览：非 UTF-8 文件请下载查看（${relPath || resolved.name || ''}）`);
    err.status = 400;
    throw err;
  }
  const normalized = normalizeRelPath(relPath || resolved.name || '');
  return { path: normalized, name: resolved.name || path.basename(normalized), content };
}

// 会话 HTML 预览读取：优先复用 readSessionArtifact（保持全部既有会话校验与单测桩兼容），
// 命中纯文本 500KB 上限时走同一会话归属与路径校验的 resolveSessionDownload 按 20MB 独立上限读取。
export async function readSessionHtmlPreview(schedulingSessions, id, relPath, { maxBytes = MAX_HTML_PREVIEW_BYTES } = {}) {
  try {
    return await schedulingSessions.readSessionArtifact(id, relPath, { maxBytes });
  } catch (error) {
    const msg = String(error?.message || error || '');
    if (!/过大|too large/i.test(msg) || typeof schedulingSessions?.resolveSessionDownload !== 'function') {
      throw error;
    }
    const resolved = await schedulingSessions.resolveSessionDownload(id, relPath);
    return readResolvedHtmlPreview(resolved, { relPath, maxBytes });
  }
}

function escapePreviewHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// 无脚本自包含可读错误提示页：防止任何预览路由异常输出裸 JSON 在 iframe 中触发 Chromium/ArkWeb「美观输出」。
export function buildPreviewErrorHtml({ title = '无法在线预览', message = '预览内容不可用，请下载后查看' } = {}) {
  const safeTitle = escapePreviewHtml(title);
  const safeMsg = escapePreviewHtml(message);
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safeTitle}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;background:#f5f6f8;color:#1d2129;font:15px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif}.card{max-width:440px;width:100%;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:24px;box-shadow:0 4px 16px rgba(15,23,42,.06);text-align:center}h1{margin:0 0 10px;font-size:18px;font-weight:600;color:#111827}p{margin:0;font-size:14px;color:#4b5563;word-break:break-word}.hint{margin-top:14px;font-size:12.5px;color:#6b7280}</style></head><body><main class="card" role="alert"><h1>${safeTitle}</h1><p>${safeMsg}</p><p class="hint">可使用顶部「下载」按钮保存到本地查看</p></main></body></html>`;
}

// ---- 全局产物页：跨会话只读汇总（DAG 节点 artifacts）----
// sessions 来自控制台自身状态（受信任）：[{ id, task, cwd, startedAt }]。
// 先按各会话归属收集，再按显式交付优先排序，最后统一截断 50 项。

export function listSessionArtifacts(sessions, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES, root = null, registryDir = null, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!Array.isArray(sessions)) return [];
  const files = [];
  for (const session of sessions) {
    if (!session || typeof session !== 'object' || !session.cwd) continue;
    let found;
    try {
      found = resolveSessionArtifacts({ session, root, directory: registryDir, maxDepth, maxFiles, maxDownloadBytes });
    } catch { continue; }
    for (const artifact of found) {
      files.push({
        ...artifact,
        sessionId: String(session.id ?? ''),
        task: String(session.task ?? ''),
      });
    }
  }
  return files.sort(compareArtifacts).slice(0, maxFiles);
}

// 按会话定位并读取产物；拿不到会话或越界都给可读错误，不把外部路径回给移动端。
export function readSessionArtifact(sessions, sessionId, relPath, options = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const session = list.find(item => item && String(item.id ?? '') === String(sessionId));
  if (!session) throw new Error('产物所属会话不存在');
  if (!session.cwd) throw new Error('产物所属会话没有工作目录');
  const artifact = readArtifact(session.cwd, relPath, options);
  return { ...artifact, sessionId: String(session.id ?? ''), task: String(session.task ?? '') };
}

// 把服务端错误映射成固定可读文案：绝不回显可能含绝对路径的原始消息。
export function readableArtifactError(error) {
  const message = String(error?.message || error || '').trim();
  if (!message) return '读取产物失败，请稍后重试';
  if (/会话不存在/.test(message)) return '产物所属会话不存在';
  if (/越界|符号链接|outside/i.test(message)) return '产物路径越界，不能访问会话目录外的文件';
  if (/不存在|no such file|ENOENT/i.test(message)) return '产物不存在或已移出会话目录';
  if (/不支持纯文本预览/.test(message)) return '此文件无法在线预览，请下载后查看';
  if (/不支持|扩展名/.test(message)) return '不支持的产物类型，仅可阅读 Markdown 与 HTML';
  if (/过大|too large/i.test(message)) return '产物文件过大，无法在手机上预览';
  return '读取产物失败，请稍后重试';
}

// ---- 会话产物归属：按轮次快照差异记录「本会话亲手建/改的文件」----
// 旧口径只按 mtime >= 会话创建时间扫共享目录，同项目会话会互相看到对方的文件（主人 2026-12-09 反馈）。
// 现在每轮开始拍快照、轮末对比：新增或 size/mtime 变化的文件才算本轮产物，空闲期间别人写的文件不进来。
// 与 listArtifacts 共用深度与排除规则；快照需要完整索引，不在这里截断。

export function snapshotArtifacts(cwd, { maxDepth = MAX_DEPTH, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const snapshot = new Map();
  if (!cwd) return snapshot;
  for (const info of walkEligibleArtifacts(cwd, { maxDepth, maxDownloadBytes })) {
    snapshot.set(info.path, {
      size: info.size,
      mtimeMs: info.mtimeMs,
      at: info.at,
      kind: info.kind,
      overDownloadLimit: info.overDownloadLimit,
    });
  }
  return snapshot;
}

// 差异 = 快照后新增或内容指纹（size+mtime）变化的文件；删除的文件不在 after 里，天然不返回。
export function diffArtifactSnapshots(before, after) {
  if (!(after instanceof Map)) return [];
  const changed = [];
  for (const [relPath, info] of after) {
    const prev = before instanceof Map ? before.get(relPath) : null;
    if (!prev || prev.mtimeMs !== info.mtimeMs || prev.size !== info.size) changed.push({ path: relPath, ...info });
  }
  return changed.sort((a, b) => a.path.localeCompare(b.path));
}

// ---- 显式会话产物登记通道（R5 · #864）----
// 后台终态报告与约定交付物不依赖交互轮次快照差：按 sessionId 显式登记到 <root>/session-artifacts/<sessionId>.json，
// 与轮次快照差并集去重，使闲置或已关闭的绑定调度会话打开「产物」页即可直接预览，且不污染其他会话。

function validateSessionId(sessionId) {
  const sid = String(sessionId ?? '').trim();
  if (!sid || sid.includes('..') || !SAFE_SESSION_ID.test(sid)) {
    throw new Error(`会话 ID 非法：${sid || '空'}`);
  }
  return sid;
}

function registryDirectory(root, directory) {
  if (directory) return String(directory);
  if (root) return path.join(String(root), SESSION_ARTIFACTS_DIR);
  return null;
}

function readRegistryRaw(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object' && typeof item.path === 'string') : [];
  } catch {
    return [];
  }
}

function matchesArtifactVersion(entry, info) {
  return !Number.isFinite(entry.mtimeMs) || (entry.mtimeMs === info.mtimeMs && entry.size === info.size);
}

function assertSessionOwnership(session, info, root) {
  const matches = entry => normalizeRelPath(entry?.path) === info.path && matchesArtifactVersion(entry, info);
  const tracked = session.artifacts;
  if (Array.isArray(tracked)) {
    if (tracked.some(matches)) return;
  } else {
    const since = Date.parse(session.startedAt || session.createdAt || '');
    if (!Number.isFinite(since) || info.mtimeMs >= since) return;
  }
  if (Array.isArray(session.explicitArtifacts) && session.explicitArtifacts.some(matches)) return;
  if (listExplicitSessionArtifacts({ root, sessionId: session.id, maxFiles: Infinity }).some(matches)) return;
  throw new Error('产物在此会话中不存在');
}

export function registerSessionArtifact({
  root = null,
  directory = null,
  sessionId,
  cwd,
  path: relPath,
  source = 'explicit',
  runId = null,
  planId = null,
  label = null,
  sha256 = null,
  at = null,
  maxDepth = MAX_DEPTH,
  maxFiles = MAX_FILES,
  maxDownloadBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  const sid = validateSessionId(sessionId);
  const dir = registryDirectory(root, directory);
  if (!dir) throw new Error('缺少显式产物登记目录');
  const info = validateArtifactPath(cwd, relPath, { maxDepth, maxDownloadBytes });
  const file = path.join(dir, `${sid}.json`);
  const existing = readRegistryRaw(file);
  const entry = {
    path: info.path,
    name: info.name,
    size: info.size,
    mtimeMs: info.mtimeMs,
    at: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : info.at,
    kind: info.kind,
    overDownloadLimit: info.overDownloadLimit,
    explicit: true,
    source: String(source || 'explicit'),
    ...(runId ? { runId: String(runId) } : {}),
    ...(planId ? { planId: String(planId) } : {}),
    ...(cleanStoredLabel(label) ? { label: cleanStoredLabel(label) } : {}),
    ...(sha256 ? { sha256: String(sha256) } : {}),
  };
  const merged = mergeSessionArtifacts(existing, [entry], { maxFiles, maxDownloadBytes });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
  return entry;
}

export function listExplicitSessionArtifacts({
  root = null,
  directory = null,
  sessionId,
  cwd = null,
  maxDepth = MAX_DEPTH,
  maxFiles = MAX_FILES,
  maxDownloadBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  let sid;
  try { sid = validateSessionId(sessionId); } catch { return []; }
  const dir = registryDirectory(root, directory);
  if (!dir) return [];
  const entries = readRegistryRaw(path.join(dir, `${sid}.json`));
  const valid = [];
  for (const entry of entries) {
    if (cwd) {
      try {
        const info = validateArtifactPath(cwd, entry.path, { maxDepth, maxDownloadBytes });
        if (!matchesArtifactVersion(entry, info)) continue;
        valid.push({
          ...entry,
          path: info.path,
          name: info.name,
          size: info.size,
          at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : info.at,
          kind: info.kind,
          overDownloadLimit: info.overDownloadLimit,
          explicit: true,
        });
      } catch { /* 已删除或不再满足安全边界的登记项自动跳过 */ }
    } else {
      valid.push({
        ...entry,
        overDownloadLimit: Number(entry.size) > maxDownloadBytes,
        explicit: true,
      });
    }
  }
  return valid.sort(compareArtifacts).slice(0, maxFiles);
}

export function mergeSessionArtifacts(tracked = [], explicit = [], { maxFiles = MAX_FILES, maxDownloadBytes = MAX_DOWNLOAD_BYTES } = {}) {
  const byPath = new Map();
  const put = (item, preferMeta) => {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path) return;
    const key = normalizeRelPath(item.path);
    const prev = byPath.get(key);
    if (!prev) {
      const overDownloadLimit = Number(item.size) > maxDownloadBytes;
      byPath.set(key, { ...item, path: key, name: item.name || path.basename(key), overDownloadLimit });
      return;
    }
    const newestAt = String(item.at || '') >= String(prev.at || '') ? (item.at || prev.at) : prev.at;
    const combined = preferMeta
      ? { ...prev, ...item, path: key, name: item.name || prev.name || path.basename(key), at: newestAt }
      : { ...item, ...prev, path: key, name: prev.name || item.name || path.basename(key), at: newestAt };
    if (prev.explicit || item.explicit) combined.explicit = true;
    combined.overDownloadLimit = Number(combined.size) > maxDownloadBytes;
    byPath.set(key, combined);
  };
  for (const item of Array.isArray(tracked) ? tracked : []) put(item, false);
  for (const item of Array.isArray(explicit) ? explicit : []) put({ ...item, explicit: true }, true);
  return [...byPath.values()].sort(compareArtifacts).slice(0, maxFiles);
}

// 单会话产物完整解析：先按会话归属收集，再显式交付优先排序，最后截断 50 项。
// 适用于活跃、闲置及已关闭/归档调度会话；仅归属本 sessionId，不污染同项目其他会话。
export function resolveSessionArtifacts({
  session,
  root = null,
  directory = null,
  maxDepth = MAX_DEPTH,
  maxFiles = MAX_FILES,
  maxDownloadBytes = MAX_DOWNLOAD_BYTES,
} = {}) {
  if (!session || typeof session !== 'object' || !session.cwd) return [];
  let tracked = [];
  if (Array.isArray(session.artifacts)) {
    for (const entry of session.artifacts) {
      if (!entry || typeof entry !== 'object' || !entry.path) continue;
      try {
        const info = validateArtifactPath(session.cwd, entry.path, { maxDepth, maxDownloadBytes });
        if (!matchesArtifactVersion(entry, info)) continue;
        tracked.push({
          ...entry,
          path: info.path,
          name: info.name,
          size: info.size,
          at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : info.at,
          kind: info.kind,
          overDownloadLimit: info.overDownloadLimit,
        });
      } catch { /* 已删除或越界项跳过 */ }
    }
  } else {
    try {
      tracked = listArtifacts(session.cwd, {
        maxDepth,
        maxFiles: Number.POSITIVE_INFINITY,
        since: session.startedAt || session.createdAt || null,
        maxDownloadBytes,
      });
    } catch { tracked = []; }
  }
  const explicitFromDisk = session.id
    ? listExplicitSessionArtifacts({ root, directory, sessionId: session.id, cwd: session.cwd, maxDepth, maxFiles: Number.POSITIVE_INFINITY, maxDownloadBytes })
    : [];
  const inlineExplicit = [];
  for (const entry of Array.isArray(session.explicitArtifacts) ? session.explicitArtifacts : []) {
    if (!entry || typeof entry !== 'object' || !entry.path) continue;
    try {
      const info = validateArtifactPath(session.cwd, entry.path, { maxDepth, maxDownloadBytes });
      if (!matchesArtifactVersion(entry, info)) continue;
      inlineExplicit.push({
        ...entry,
        path: info.path,
        name: info.name,
        size: info.size,
        at: entry.at || info.at,
        kind: info.kind,
        overDownloadLimit: info.overDownloadLimit,
        explicit: true,
      });
    } catch { /* 无效项跳过 */ }
  }
  return mergeSessionArtifacts(tracked, [...explicitFromDisk, ...inlineExplicit], { maxFiles, maxDownloadBytes })
    .map(item => ({
      ...item,
      label: cleanStoredLabel(item.label) || inferDefaultArtifactLabel(item),
      labelSource: cleanStoredLabel(item.label) ? 'explicit' : 'inferred',
    }));
}
