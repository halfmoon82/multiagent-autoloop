// 调度会话产物：会话工作目录（目标项目仓库）下由会话生成的 md/html 文件只读发现与读取。
// 硬边界：只读、禁止越界（realpath 前缀校验 + 符号链接逃逸拒绝）、容量与深度封顶。
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const ARTIFACT_EXTENSIONS = new Set(['.md', '.markdown', '.html', '.htm']);
// 可下载的交付物（二进制）：作为可下载文件列出，不预览；手机端另对图片（png/jpg/jpeg/gif/webp，限大小）提供在线查看。
// 刻意不含 txt/json/csv：它们在仓库里到处都是，会把整个项目当成产物。
export const DOWNLOAD_EXTENSIONS = new Set(['.apk', '.hap', '.app', '.sha256', '.ipa', '.zip', '.tgz', '.dmg', '.pdf', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.mov', '.m4v', '.xlsx', '.docx', '.pptx']);
export const MAX_DOWNLOAD_BYTES = 300 * 1024 * 1024;
export const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.worktrees', 'dist', 'build', 'coverage', '.next', '.cache']);
export const MAX_DEPTH = 3;
export const MAX_FILES = 50;
export const MAX_BYTES = 500 * 1024;
export const SESSION_ARTIFACTS_DIR = 'session-artifacts';
const SAFE_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function insideRoot(root, target) {
  return target === root || target.startsWith(root + path.sep);
}

function assertInside(root, relPath) {
  const relative = String(relPath || '');
  if (!relative || path.isAbsolute(relative)) throw new Error('路径越界：只允许会话工作目录内的相对路径');
  const rootReal = realpathSync(root);
  const target = path.resolve(rootReal, relative);
  if (!insideRoot(rootReal, target)) throw new Error('路径越界：只允许会话工作目录内的相对路径');
  let real;
  try { real = realpathSync(target); } catch { throw new Error(`产物文件不存在：${relative}`); }
  if (!insideRoot(rootReal, real)) throw new Error('路径越界：符号链接不能指向工作目录之外');
  return real;
}

// since：只收会话开始后新建/修改的文件（按 mtime），否则同项目所有会话看到的都是整个仓库的旧文档。
// 结果按修改时间倒序；注意 maxFiles 在遍历中途截断、排序在截断之后，文件多时保留的是先遍历到的，不一定是最新的。
// includeFiles：桌面控制台额外列出可下载的二进制交付物（kind='file'）；缺省只列文档；手机端 artifactsRoute 也传 includeFiles，同样会列出这些可下载文件。
export function listArtifacts(cwd, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES, since = null, includeFiles = false } = {}) {
  if (!cwd) return [];
  const sinceMs = since ? Date.parse(since) : NaN;
  const root = realpathSync(cwd);
  const files = [];
  const walk = (dir, depth) => {
    if (depth >= maxDepth || files.length >= maxFiles) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith('.')) continue; // 隐藏文件/目录一律跳过（.git/.claude/.github 等）
      if (EXCLUDED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        // Dirent 是 lstat 语义：符号链接目录 isDirectory() 为 false，天然不进这里；macOS 目录型 .app 包一律跳过（仅放行单文件 HarmonyOS .app 包）
        if (path.extname(entry.name).toLowerCase() === '.app') continue;
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        const kind = ARTIFACT_EXTENSIONS.has(ext) ? 'doc' : includeFiles && DOWNLOAD_EXTENSIONS.has(ext) ? 'file' : null;
        if (!kind) continue;
        try {
          const stat = statSync(full);
          if (Number.isFinite(sinceMs) && stat.mtimeMs < sinceMs) continue;
          files.push({ path: path.relative(root, full), name: entry.name, size: stat.size, at: stat.mtime.toISOString(), ...(includeFiles ? { kind } : {}) });
        } catch { /* 读取失败跳过 */ }
      }
    }
  };
  walk(root, 0);
  return files.sort((a, b) => b.at.localeCompare(a.at) || a.path.localeCompare(b.path));
}

export function readArtifact(cwd, relPath, { maxBytes = MAX_BYTES } = {}) {
  if (!cwd) throw new Error('会话没有工作目录');
  const relative = String(relPath || '');
  const real = assertInside(cwd, relative); // 越界/逃逸先于类型校验，绝对路径不外泄任何信息
  if (!ARTIFACT_EXTENSIONS.has(path.extname(relative).toLowerCase())) throw new Error(`不支持的产物类型：${path.extname(relative) || '(无扩展名)'}`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`产物文件不存在：${relative}`);
  if (stat.size > maxBytes) throw new Error(`产物文件过大（${Math.round(stat.size / 1024)}KB，上限 ${Math.round(maxBytes / 1024)}KB）`);
  // 注意：stat 与读取之间存在文件增长窗口；本机单人控制台、产物来源为本机 worker，风险可接受
  return { path: relative, name: path.basename(real), content: readFileSync(real, 'utf8') };
}

// 下载：只返回已校验的真实路径与元信息，由调用方流式输出（不整文件读入内存）。
// 越界/符号链接逃逸先于类型校验；上限 300MB。
export function resolveDownload(cwd, relPath, { maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  if (!cwd) throw new Error('会话没有工作目录');
  const relative = String(relPath || '');
  const real = assertInside(cwd, relative);
  const ext = path.extname(relative).toLowerCase();
  if (!DOWNLOAD_EXTENSIONS.has(ext) && !ARTIFACT_EXTENSIONS.has(ext)) throw new Error(`不支持的产物类型：${ext || '(无扩展名)'}`);
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`产物文件不存在：${relative}`);
  if (stat.size > maxBytes) throw new Error(`产物文件过大（${Math.round(stat.size / 1024 / 1024)}MB，上限 ${Math.round(maxBytes / 1024 / 1024)}MB）`);
  return { real, name: path.basename(real), size: stat.size };
}

// ---- 全局产物页：跨会话只读汇总（DAG 节点 artifacts）----
// sessions 来自控制台自身状态（受信任）：[{ id, task, cwd, startedAt }]。
// 每个会话仍按自己的 cwd 走 listArtifacts 的越界/排除边界；这里只做汇总、标记与封顶。

export function listSessionArtifacts(sessions, { maxDepth = MAX_DEPTH, maxFiles = MAX_FILES, root = null, registryDir = null, includeFiles = false } = {}) {
  if (!Array.isArray(sessions)) return [];
  const files = [];
  for (const session of sessions) {
    if (!session || typeof session !== 'object' || !session.cwd) continue;
    let found;
    try {
      const useResolved = Boolean(root || registryDir || Array.isArray(session.artifacts) || Array.isArray(session.explicitArtifacts));
      found = useResolved
        ? resolveSessionArtifacts({ session, root, directory: registryDir, maxDepth, maxFiles, includeFiles })
        : listArtifacts(session.cwd, { maxDepth, maxFiles, since: session.startedAt || null, includeFiles });
    } catch { continue; }
    for (const artifact of found) {
      files.push({
        ...artifact,
        sessionId: String(session.id ?? ''),
        task: String(session.task ?? ''),
      });
    }
  }
  return files
    .sort((a, b) => b.at.localeCompare(a.at) || a.path.localeCompare(b.path) || a.sessionId.localeCompare(b.sessionId))
    .slice(0, maxFiles);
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
  if (/不支持|扩展名/.test(message)) return '不支持的产物类型，仅可阅读 Markdown 与 HTML';
  if (/过大|too large/i.test(message)) return '产物文件过大，无法在手机上预览';
  return '读取产物失败，请稍后重试';
}

// ---- 会话产物归属：按轮次快照差异记录「本会话亲手建/改的文件」----
// 旧口径只按 mtime >= 会话创建时间扫共享目录，同项目会话会互相看到对方的文件（主人 2026-12-09 反馈）。
// 现在每轮开始拍快照、轮末对比：新增或 size/mtime 变化的文件才算本轮产物，空闲期间别人写的文件不进来。
// 与 listArtifacts 同一套扩展名、深度与排除规则；这里不做数量封顶，快照需要完整索引。

export function snapshotArtifacts(cwd, { maxDepth = MAX_DEPTH } = {}) {
  const snapshot = new Map();
  if (!cwd) return snapshot;
  const root = realpathSync(cwd);
  const walk = (dir, depth) => {
    if (depth >= maxDepth) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || EXCLUDED_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (path.extname(entry.name).toLowerCase() === '.app') continue;
        walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = path.extname(entry.name).toLowerCase();
      const kind = ARTIFACT_EXTENSIONS.has(ext) ? 'doc' : DOWNLOAD_EXTENSIONS.has(ext) ? 'file' : null;
      if (!kind) continue;
      try {
        const stat = statSync(full);
        snapshot.set(path.relative(root, full), { size: stat.size, mtimeMs: stat.mtimeMs, at: stat.mtime.toISOString(), kind });
      } catch { /* 读取失败跳过 */ }
    }
  };
  walk(root, 0);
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

const normalizeRelPath = value => String(value ?? '').replace(/\\/g, '/');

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

// 严格校验显式产物路径：项目内相对路径、3 层深度上限、排除目录与隐藏段拒绝、逐段拒绝符号链接逃逸、白名单扩展名。
export function validateArtifactPath(cwd, relPath, { maxDepth = MAX_DEPTH, includeFiles = true } = {}) {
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
    throw new Error(`不允许登记隐藏路径：${normalized}`);
  }
  if (segments.some(seg => EXCLUDED_DIRS.has(seg))) {
    throw new Error(`路径位于排除目录内，不允许登记：${normalized}`);
  }
  const rootReal = realpathSync(cwd);
  let cursor = rootReal;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    let lst;
    try { lst = lstatSync(cursor); } catch { throw new Error(`产物文件不存在：${normalized}`); }
    if (lst.isSymbolicLink()) {
      throw new Error('路径越界：显式产物路径不允许符号链接逃逸');
    }
  }
  const target = path.resolve(rootReal, normalized);
  if (!insideRoot(rootReal, target)) throw new Error('路径越界：只允许会话工作目录内的相对路径');
  let real;
  try { real = realpathSync(target); } catch { throw new Error(`产物文件不存在：${normalized}`); }
  if (!insideRoot(rootReal, real)) throw new Error('路径越界：符号链接不能指向工作目录之外');
  const stat = statSync(real);
  if (!stat.isFile()) throw new Error(`产物文件不存在：${normalized}`);
  const ext = path.extname(normalized).toLowerCase();
  const kind = ARTIFACT_EXTENSIONS.has(ext) ? 'doc' : includeFiles && DOWNLOAD_EXTENSIONS.has(ext) ? 'file' : null;
  if (!kind) throw new Error(`不支持的产物类型：${ext || '(无扩展名)'}`);
  return { path: normalized, real, name: path.basename(normalized), size: stat.size, at: stat.mtime.toISOString(), kind };
}

function readRegistryRaw(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item === 'object' && typeof item.path === 'string') : [];
  } catch {
    return [];
  }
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
} = {}) {
  const sid = validateSessionId(sessionId);
  const dir = registryDirectory(root, directory);
  if (!dir) throw new Error('缺少显式产物登记目录');
  const info = validateArtifactPath(cwd, relPath, { maxDepth, includeFiles: true });
  const file = path.join(dir, `${sid}.json`);
  const existing = readRegistryRaw(file);
  const entry = {
    path: info.path,
    name: info.name,
    size: info.size,
    at: typeof at === 'string' && !Number.isNaN(Date.parse(at)) ? at : info.at,
    kind: info.kind,
    explicit: true,
    source: String(source || 'explicit'),
    ...(runId ? { runId: String(runId) } : {}),
    ...(planId ? { planId: String(planId) } : {}),
    ...(label ? { label: String(label) } : {}),
    ...(sha256 ? { sha256: String(sha256) } : {}),
  };
  const merged = mergeSessionArtifacts(existing, [entry], { maxFiles });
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
  includeFiles = true,
  maxDepth = MAX_DEPTH,
  maxFiles = MAX_FILES,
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
        const info = validateArtifactPath(cwd, entry.path, { maxDepth, includeFiles });
        valid.push({
          ...entry,
          path: info.path,
          name: info.name,
          size: info.size,
          at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : info.at,
          kind: info.kind,
          explicit: true,
        });
      } catch { /* 已删除或不再满足安全边界的登记项自动跳过 */ }
    } else if (includeFiles || entry.kind === 'doc') {
      valid.push({ ...entry, explicit: true });
    }
  }
  return valid
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || String(a.path || '').localeCompare(String(b.path || '')))
    .slice(0, maxFiles);
}

export function mergeSessionArtifacts(tracked = [], explicit = [], { maxFiles = MAX_FILES } = {}) {
  const byPath = new Map();
  const put = (item, preferMeta) => {
    if (!item || typeof item !== 'object' || typeof item.path !== 'string' || !item.path.trim()) return;
    const key = normalizeRelPath(item.path.trim());
    const prev = byPath.get(key);
    if (!prev) {
      byPath.set(key, { ...item, path: key, name: item.name || path.basename(key) });
      return;
    }
    const newestAt = String(item.at || '') >= String(prev.at || '') ? (item.at || prev.at) : prev.at;
    byPath.set(key, preferMeta
      ? { ...prev, ...item, path: key, name: item.name || prev.name || path.basename(key), at: newestAt }
      : { ...item, ...prev, path: key, name: prev.name || item.name || path.basename(key), at: newestAt });
  };
  for (const item of Array.isArray(tracked) ? tracked : []) put(item, false);
  for (const item of Array.isArray(explicit) ? explicit : []) put({ ...item, explicit: true }, true);
  return [...byPath.values()]
    .sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')) || String(a.path || '').localeCompare(String(b.path || '')))
    .slice(0, maxFiles);
}

// 单会话产物完整解析：合并轮次快照差（或旧会话时间界扫描）与按会话 ID 显式登记的产物清单。
// 适用于活跃、闲置及已关闭/归档调度会话；仅归属本 sessionId，不污染同项目其他会话。
export function resolveSessionArtifacts({
  session,
  root = null,
  directory = null,
  includeFiles = true,
  maxDepth = MAX_DEPTH,
  maxFiles = MAX_FILES,
} = {}) {
  if (!session || typeof session !== 'object' || !session.cwd) return [];
  let tracked = [];
  if (Array.isArray(session.artifacts)) {
    for (const entry of session.artifacts) {
      if (!entry || typeof entry !== 'object' || !entry.path) continue;
      try {
        const info = validateArtifactPath(session.cwd, entry.path, { maxDepth, includeFiles });
        tracked.push({
          ...entry,
          path: info.path,
          name: info.name,
          size: info.size,
          at: typeof entry.at === 'string' && !Number.isNaN(Date.parse(entry.at)) ? entry.at : info.at,
          kind: info.kind,
        });
      } catch { /* 已删除或越界项跳过 */ }
    }
  } else {
    try {
      tracked = listArtifacts(session.cwd, { maxDepth, maxFiles, since: session.startedAt || session.createdAt || null, includeFiles });
    } catch { tracked = []; }
  }
  const explicitFromDisk = session.id
    ? listExplicitSessionArtifacts({ root, directory, sessionId: session.id, cwd: session.cwd, includeFiles, maxDepth, maxFiles })
    : [];
  const inlineExplicit = [];
  for (const entry of Array.isArray(session.explicitArtifacts) ? session.explicitArtifacts : []) {
    if (!entry || typeof entry !== 'object' || !entry.path) continue;
    try {
      const info = validateArtifactPath(session.cwd, entry.path, { maxDepth, includeFiles });
      inlineExplicit.push({ ...entry, path: info.path, name: info.name, size: info.size, at: entry.at || info.at, kind: info.kind, explicit: true });
    } catch { /* 无效项跳过 */ }
  }
  return mergeSessionArtifacts(tracked, [...explicitFromDisk, ...inlineExplicit], { maxFiles });
}
