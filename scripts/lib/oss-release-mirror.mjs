// 单版本流式校验增量双端发布核心（R7 / Spec §4.1）：
// 按单个批准 tag（v<semver> / app-v<semver> / desktop-v<semver>，单资产上限 300MB）流式计算/核对 SHA-256 与「新增 / 修复」说明，
// 同步至 GitHub Releases 与自有 OSS（https://nomoto.socialmore.net/），两端回读核验完全一致后才原子切换 catalog.json 与稳定入口。
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { scanSensitiveText } from '../release.mjs';

export const MAX_ASSET_BYTES = 300 * 1024 * 1024;
export const DEFAULT_OSS_BASE_URL = 'https://nomoto.socialmore.net';
export const DEFAULT_GITHUB_REPO = 'halfmoon82/nomoto';
const DEFAULT_CHUNK_BYTES = 64 * 1024;
const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const SAFE_ASSET_NAME_RE = /^[A-Za-z0-9._-]+$/;
const GITHUB_REPO_RE = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;

function isTrustedGithubDownloadUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl ?? ''));
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'github.com' || host === 'api.github.com' || host.endsWith('.githubusercontent.com');
  } catch {
    return false;
  }
}

const TAG_SPECS = Object.freeze([
  { prefix: 'desktop-v', kind: 'desktop', primaryRe: /\.dmg$/i },
  { prefix: 'app-v', kind: 'app', primaryRe: /\.apk$/i },
  { prefix: 'v', kind: 'console', primaryRe: /\.(?:tar\.gz|tgz|zip)$/i },
]);

const KIND_ORDER = Object.freeze({ console: 0, app: 1, desktop: 2 });

export class MirrorError extends Error {
  constructor(code, message, detail = {}) {
    super(message);
    this.name = 'MirrorError';
    this.code = code;
    this.detail = detail;
  }
}

function sha256String(text) {
  return createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function normalizeNotesText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n').trim();
}

export function compareSemver(a, b) {
  const left = SEMVER_RE.exec(String(a ?? ''));
  const right = SEMVER_RE.exec(String(b ?? ''));
  if (!left || !right) throw new MirrorError('INVALID_VERSION', `非法版本号：${a} / ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function parseReleaseTag(tag) {
  if (typeof tag !== 'string' || !tag.trim()) {
    throw new MirrorError('INVALID_TAG', 'tag 不能为空');
  }
  for (const spec of TAG_SPECS) {
    if (!tag.startsWith(spec.prefix)) continue;
    const version = tag.slice(spec.prefix.length);
    if (!SEMVER_RE.test(version)) {
      throw new MirrorError('INVALID_TAG', `tag 必须为严格 x.y.z 正式版本号（不含预发布后缀）：${tag}`);
    }
    return { tag, kind: spec.kind, prefix: spec.prefix, version };
  }
  throw new MirrorError('INVALID_TAG', `不支持的 tag 前缀（仅允许 v / app-v / desktop-v）：${tag}`);
}

function stripBulletAndSpace(text) {
  return text
    .split('\n')
    .map(line => line.replace(/^\s*(?:[-*•]|\d+\.)\s*/, '').trim())
    .filter(Boolean);
}

function looksLikeRawCommitList(lines) {
  return lines.length > 0 && lines.every(line => /^[0-9a-f]{7,40}\s+\S+/i.test(line));
}

export function validateReleaseNotes(notes, { tag = null, previousTag = null } = {}) {
  const normalized = normalizeNotesText(notes);
  if (!normalized || /^v?\d+\.\d+\.\d+$/i.test(normalized)) {
    throw new MirrorError('MISSING_NOTES_SECTIONS', '发布说明不得为空或只写版本号，必须写清「新增」与「修复」两部分');
  }

  if (tag && previousTag) {
    const cur = parseReleaseTag(tag);
    const prev = parseReleaseTag(previousTag);
    if (cur.kind !== prev.kind || compareSemver(cur.version, prev.version) <= 0) {
      throw new MirrorError('INVALID_PREVIOUS_TAG', `上一正式版 tag（${previousTag}）必须与 ${tag} 同前缀且版本号更早`);
    }
  }

  const sensitiveHits = scanSensitiveText(normalized, '发布说明');
  if (sensitiveHits.length > 0) {
    throw new MirrorError('SENSITIVE_NOTES', `发布说明命中敏感内容：${sensitiveHits.join('、')}`, { hits: sensitiveHits });
  }

  const buckets = { added: [], fixed: [] };
  let active = null;
  for (const rawLine of normalized.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const headingAdded = /^#{1,6}\s*(?:[一二三四五六\d]+[、.)]\s*)?\*{0,2}新增(?:功能|特性|能力|说明)?\*{0,2}\s*$/.test(line);
    const headingFixed = /^#{1,6}\s*(?:[一二三四五六\d]+[、.)]\s*)?\*{0,2}修复(?:问题|缺陷|说明)?\*{0,2}\s*$/.test(line);
    if (headingAdded) { active = 'added'; continue; }
    if (headingFixed) { active = 'fixed'; continue; }
    if (/^#{1,6}\s+/.test(line)) { active = null; continue; }

    const inlineAdded = /^(?:[-*•]\s*)?\*{0,2}新增\*{0,2}\s*[：:]\s*(.+)$/.exec(line);
    if (inlineAdded) {
      buckets.added.push(inlineAdded[1].trim());
      active = 'added';
      continue;
    }
    const inlineFixed = /^(?:[-*•]\s*)?\*{0,2}修复\*{0,2}\s*[：:]\s*(.+)$/.exec(line);
    if (inlineFixed) {
      buckets.fixed.push(inlineFixed[1].trim());
      active = 'fixed';
      continue;
    }
    if (active) buckets[active].push(line);
  }

  const addedLines = stripBulletAndSpace(buckets.added.join('\n'));
  const fixedLines = stripBulletAndSpace(buckets.fixed.join('\n'));
  if (addedLines.length === 0 || fixedLines.length === 0) {
    throw new MirrorError('MISSING_NOTES_SECTIONS', '发布说明必须同时包含非空的「新增」与「修复」两部分');
  }
  if (looksLikeRawCommitList(addedLines) || looksLikeRawCommitList(fixedLines)) {
    throw new MirrorError('INVALID_NOTES_COMMIT_LIST', '发布说明不得用原始 Git 提交列表代替人话变更说明');
  }

  return {
    normalized,
    sha256: sha256String(normalized),
    added: addedLines.join('\n'),
    fixed: fixedLines.join('\n'),
  };
}

export async function streamSha256(readable, { maxBytes = MAX_ASSET_BYTES, label = 'asset' } = {}) {
  const hash = createHash('sha256');
  let size = 0;
  try {
    for await (const chunk of readable) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > maxBytes) {
        if (typeof readable.destroy === 'function') readable.destroy();
        throw new MirrorError('ASSET_TOO_LARGE', `资产超过单包 300MB 上限：${label}（${size} > ${maxBytes}）`, {
          label,
          size,
          maxBytes,
        });
      }
      hash.update(buf);
    }
  } catch (error) {
    if (error instanceof MirrorError) throw error;
    throw new MirrorError('STREAM_READ_FAILED', `流式读取失败（${label}）：${error.message || error}`);
  }
  return { sha256: hash.digest('hex'), size };
}

export async function streamFileSha256(filePath, { maxBytes = MAX_ASSET_BYTES, highWaterMark = DEFAULT_CHUNK_BYTES } = {}) {
  const abs = resolve(filePath);
  if (!existsSync(abs)) throw new MirrorError('ASSET_MISSING', `待发布资产不存在：${abs}`);
  const st = lstatSync(abs);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new MirrorError('ASSET_INVALID_FILE', `待发布资产必须是普通文件（禁止符号链接或目录）：${basename(abs)}`);
  }
  if (st.size <= 0) {
    throw new MirrorError('ASSET_EMPTY', `待发布资产不能为空文件：${basename(abs)}`);
  }
  if (st.size > maxBytes) {
    throw new MirrorError('ASSET_TOO_LARGE', `资产超过单包 300MB 上限：${basename(abs)}（${st.size} > ${maxBytes}）`, {
      label: basename(abs),
      size: st.size,
      maxBytes,
    });
  }
  return streamSha256(createReadStream(abs, { highWaterMark }), { maxBytes, label: basename(abs) });
}

function isChecksumAssetName(name) {
  return /\.sha256$/i.test(name) || /^SHA256SUMS(?:-|$)/.test(name);
}

function parseChecksumText(text, checksumFileName) {
  const entries = new Map();
  const lines = String(text ?? '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) {
    throw new MirrorError('LOCAL_CHECKSUM_EMPTY', `校验文件为空：${checksumFileName}`);
  }
  for (const line of lines) {
    const pair = /^([0-9a-fA-F]{64})\s+\*?([^\s]+)$/.exec(line);
    if (pair) {
      entries.set(basename(pair[2]), pair[1].toLowerCase());
      continue;
    }
    const bare = /^([0-9a-fA-F]{64})$/.exec(line);
    if (bare && /\.sha256$/i.test(checksumFileName)) {
      entries.set(checksumFileName.replace(/\.sha256$/i, ''), bare[1].toLowerCase());
      continue;
    }
    throw new MirrorError('LOCAL_CHECKSUM_FORMAT', `校验文件格式非法（${checksumFileName}）：${line}`);
  }
  return entries;
}

export async function inspectAndVerifyLocalAssets(kind, rawAssets, { maxBytes = MAX_ASSET_BYTES, chunkBytes = DEFAULT_CHUNK_BYTES } = {}) {
  if (!Array.isArray(rawAssets) || rawAssets.length === 0) {
    throw new MirrorError('ASSETS_EMPTY', '发布资产列表不能为空');
  }
  const spec = TAG_SPECS.find(item => item.kind === kind);
  const seen = new Set();
  const list = [];

  for (const item of rawAssets) {
    const filePath = typeof item === 'string' ? item : item?.path;
    const name = typeof item === 'object' && item?.name ? String(item.name) : basename(String(filePath || ''));
    if (!filePath || !SAFE_ASSET_NAME_RE.test(name) || name === '.' || name === '..') {
      throw new MirrorError('ASSET_BAD_NAME', `非法资产文件名：${name}`);
    }
    if (seen.has(name)) {
      throw new MirrorError('ASSET_DUPLICATE', `存在同名重复资产：${name}`);
    }
    seen.add(name);
    const { sha256, size } = await streamFileSha256(filePath, { maxBytes, highWaterMark: chunkBytes });
    list.push({ name, path: resolve(filePath), sha256, size });
  }

  const primaries = list.filter(a => !isChecksumAssetName(a.name) && spec.primaryRe.test(a.name));
  if (primaries.length === 0) {
    throw new MirrorError('PRIMARY_ASSET_MISSING', `${kind} 发布缺少对应主安装包资产`);
  }
  const checksumFiles = list.filter(a => isChecksumAssetName(a.name));
  if (checksumFiles.length === 0) {
    throw new MirrorError('CHECKSUM_ASSET_MISSING', `${kind} 发布必须随附 .sha256 或 SHA256SUMS 校验文件`);
  }

  const declared = new Map();
  for (const cf of checksumFiles) {
    const parsed = parseChecksumText(readFileSync(cf.path, 'utf8'), cf.name);
    for (const [targetName, digest] of parsed.entries()) {
      if (declared.has(targetName) && declared.get(targetName) !== digest) {
        throw new MirrorError('LOCAL_CHECKSUM_MISMATCH', `多个校验文件对同一资产声明不一致：${targetName}`);
      }
      declared.set(targetName, digest);
    }
  }

  for (const primary of primaries) {
    const expected = declared.get(primary.name);
    if (!expected) {
      throw new MirrorError('CHECKSUM_TARGET_MISSING', `校验文件未覆盖主安装包：${primary.name}`);
    }
    if (expected !== primary.sha256) {
      throw new MirrorError('LOCAL_CHECKSUM_MISMATCH', `本地校验文件与实际流式 SHA-256 不符：${primary.name}`);
    }
  }
  for (const [targetName, digest] of declared.entries()) {
    const found = list.find(a => a.name === targetName);
    if (found && found.sha256 !== digest) {
      throw new MirrorError('LOCAL_CHECKSUM_MISMATCH', `本地校验文件与资产字节不符：${targetName}`);
    }
  }

  return list;
}

function resolveContained(rootDir, relPath) {
  const root = resolve(rootDir);
  const cleanRel = String(relPath ?? '').replace(/^\/+/, '');
  const full = resolve(root, cleanRel);
  if (full === root || !full.startsWith(root + sep)) {
    throw new MirrorError('OSS_PATH_ESCAPE', `拒绝越界路径：${relPath}`);
  }
  return full;
}

function writeAtomicFile(targetPath, content, { mode = 0o644 } = {}) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const stage = `${targetPath}.stage-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(stage, content, { mode });
    chmodSync(stage, mode);
    renameSync(stage, targetPath);
  } catch (error) {
    rmSync(stage, { force: true });
    throw error;
  }
}

export function createLocalOssStore(rootDir, { baseUrl = DEFAULT_OSS_BASE_URL, highWaterMark = DEFAULT_CHUNK_BYTES } = {}) {
  const root = resolve(rootDir);
  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    async readText(relPath) {
      const target = resolveContained(root, relPath);
      if (!existsSync(target)) return null;
      return readFileSync(target, 'utf8');
    },
    async readJson(relPath) {
      const raw = await this.readText(relPath);
      return raw == null ? null : JSON.parse(raw);
    },
    async openStream(relPath) {
      const target = resolveContained(root, relPath);
      if (!existsSync(target)) return null;
      return createReadStream(target, { highWaterMark });
    },
    async putStream({ relPath, openStream, maxBytes = MAX_ASSET_BYTES }) {
      const target = resolveContained(root, relPath);
      mkdirSync(dirname(target), { recursive: true });
      const stage = `${target}.stage-${process.pid}-${randomBytes(6).toString('hex')}`;
      const hash = createHash('sha256');
      let size = 0;
      const src = openStream();
      const out = createWriteStream(stage);
      try {
        for await (const chunk of src) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buf.length;
          if (size > maxBytes) {
            if (typeof src.destroy === 'function') src.destroy();
            throw new MirrorError('ASSET_TOO_LARGE', `OSS 流式写入超过 300MB 上限：${relPath}`);
          }
          hash.update(buf);
          if (!out.write(buf)) {
            await new Promise((res, rej) => {
              out.once('drain', res);
              out.once('error', rej);
            });
          }
        }
        await new Promise((res, rej) => {
          out.end(() => res());
          out.once('error', rej);
        });
        renameSync(stage, target);
        return { sha256: hash.digest('hex'), size };
      } catch (error) {
        out.destroy();
        rmSync(stage, { force: true });
        throw error;
      }
    },
    async putAtomic(relPath, content) {
      const target = resolveContained(root, relPath);
      writeAtomicFile(target, content, { mode: 0o644 });
    },
  };
}

export function createHttpOssStore({
  endpoint,
  baseUrl = DEFAULT_OSS_BASE_URL,
  token = process.env.NOMOTO_OSS_TOKEN || '',
  headers = {},
  fetchImpl = globalThis.fetch,
} = {}) {
  const cleanEndpoint = String(endpoint || baseUrl).replace(/\/+$/, '');
  const authHeaders = token ? { authorization: `Bearer ${token}`, ...headers } : { ...headers };
  const urlFor = relPath => `${cleanEndpoint}/${String(relPath).replace(/^\/+/, '')}`;

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    async readText(relPath) {
      const res = await fetchImpl(urlFor(relPath), { method: 'GET', headers: authHeaders });
      if (res.status === 404) return null;
      if (!res.ok) throw new MirrorError('OSS_HTTP_READ_FAILED', `OSS 读取失败 ${relPath}：HTTP ${res.status}`);
      return res.text();
    },
    async readJson(relPath) {
      const text = await this.readText(relPath);
      return text == null ? null : JSON.parse(text);
    },
    async openStream(relPath) {
      const res = await fetchImpl(urlFor(relPath), { method: 'GET', headers: authHeaders });
      if (res.status === 404) return null;
      if (!res.ok || !res.body) throw new MirrorError('OSS_HTTP_STREAM_FAILED', `OSS 流式回读失败 ${relPath}：HTTP ${res.status}`);
      return Readable.fromWeb(res.body);
    },
    async putStream({ relPath, size, openStream, contentType = 'application/octet-stream' }) {
      const res = await fetchImpl(urlFor(relPath), {
        method: 'PUT',
        duplex: 'half',
        headers: {
          ...authHeaders,
          'content-type': contentType,
          ...(Number.isFinite(size) ? { 'content-length': String(size) } : {}),
        },
        body: Readable.toWeb(openStream()),
      });
      if (!res.ok) throw new MirrorError('OSS_HTTP_PUT_FAILED', `OSS 流式上传失败 ${relPath}：HTTP ${res.status}`);
      return { size };
    },
    async putAtomic(relPath, content, contentType = 'application/json; charset=utf-8') {
      const body = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
      const res = await fetchImpl(urlFor(relPath), {
        method: 'PUT',
        headers: { ...authHeaders, 'content-type': contentType, 'content-length': String(body.length) },
        body,
      });
      if (!res.ok) throw new MirrorError('OSS_HTTP_PUT_FAILED', `OSS 写入失败 ${relPath}：HTTP ${res.status}`);
    },
  };
}

export function createGithubReleaseStore({
  repo = DEFAULT_GITHUB_REPO,
  token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '',
  apiBase = 'https://api.github.com',
  uploadBase = 'https://uploads.github.com',
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof repo !== 'string' || !GITHUB_REPO_RE.test(repo)) {
    throw new MirrorError('INVALID_REPO', `非法 GitHub 仓库标识：${repo}`);
  }
  const cleanApi = apiBase.replace(/\/+$/, '');
  const cleanUpload = uploadBase.replace(/\/+$/, '');
  const baseHeaders = () => ({
    accept: 'application/vnd.github+json',
    'user-agent': 'nomoto-oss-release-mirror',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  });

  async function fetchTagRelease(tag) {
    const res = await fetchImpl(`${cleanApi}/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`, {
      method: 'GET',
      headers: baseHeaders(),
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new MirrorError('GITHUB_API_ERROR', `查询 GitHub Release 失败（${tag}）：HTTP ${res.status}`);
    return res.json();
  }

  return {
    async getRelease(tag) {
      const data = await fetchTagRelease(tag);
      if (!data) return null;
      return {
        id: data.id,
        tag: data.tag_name,
        draft: Boolean(data.draft),
        prerelease: Boolean(data.prerelease),
        body: String(data.body ?? ''),
        htmlUrl: data.html_url || `https://github.com/${repo}/releases/tag/${tag}`,
        assets: (Array.isArray(data.assets) ? data.assets : []).map(a => ({
          id: a.id,
          name: a.name,
          size: Number(a.size) || 0,
          downloadUrl: a.browser_download_url,
        })),
      };
    },
    async upsertRelease({ tag, name, body }) {
      const existing = await fetchTagRelease(tag);
      const url = existing
        ? `${cleanApi}/repos/${repo}/releases/${existing.id}`
        : `${cleanApi}/repos/${repo}/releases`;
      const method = existing ? 'PATCH' : 'POST';
      const res = await fetchImpl(url, {
        method,
        headers: { ...baseHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ tag_name: tag, name: name || `NoMoTo ${tag}`, body, draft: false, prerelease: false }),
      });
      if (!res.ok) throw new MirrorError('GITHUB_UPSERT_FAILED', `更新 GitHub Release 失败（${tag}）：HTTP ${res.status}`);
      const out = await res.json();
      return { id: out.id, tag: out.tag_name, htmlUrl: out.html_url };
    },
    async uploadAsset({ tag, name, size, openStream }) {
      const rel = await fetchTagRelease(tag);
      if (!rel) throw new MirrorError('GITHUB_RELEASE_MISSING', `上传前未找到 GitHub Release：${tag}`);
      const oldAsset = (Array.isArray(rel.assets) ? rel.assets : []).find(a => a.name === name);
      if (oldAsset) {
        const delRes = await fetchImpl(`${cleanApi}/repos/${repo}/releases/assets/${oldAsset.id}`, {
          method: 'DELETE',
          headers: baseHeaders(),
        });
        if (!delRes.ok && delRes.status !== 404) {
          throw new MirrorError('GITHUB_ASSET_DELETE_FAILED', `清理旧 GitHub 资产失败（${name}）：HTTP ${delRes.status}`);
        }
      }
      const uploadUrl = `${cleanUpload}/repos/${repo}/releases/${rel.id}/assets?name=${encodeURIComponent(name)}`;
      const res = await fetchImpl(uploadUrl, {
        method: 'POST',
        duplex: 'half',
        headers: {
          ...baseHeaders(),
          'content-type': 'application/octet-stream',
          'content-length': String(size),
        },
        body: Readable.toWeb(openStream()),
      });
      if (!res.ok) throw new MirrorError('GITHUB_UPLOAD_FAILED', `上传 GitHub 资产失败（${name}）：HTTP ${res.status}`);
      return { name, size };
    },
    async openAssetStream({ id, downloadUrl }) {
      let targetUrl;
      let headers;
      if (token && id !== undefined && id !== null && String(id) !== '') {
        targetUrl = `${cleanApi}/repos/${repo}/releases/assets/${encodeURIComponent(String(id))}`;
        headers = { ...baseHeaders(), accept: 'application/octet-stream' };
      } else {
        if (!isTrustedGithubDownloadUrl(downloadUrl)) {
          throw new MirrorError('GITHUB_UNTRUSTED_DOWNLOAD_URL', `拒绝从非 GitHub 官方 HTTPS 地址回读资产：${downloadUrl}`);
        }
        targetUrl = downloadUrl;
        headers = { 'user-agent': 'nomoto-oss-release-mirror' };
      }
      const res = await fetchImpl(targetUrl, { method: 'GET', headers });
      if (!res.ok || !res.body) {
        throw new MirrorError('GITHUB_DOWNLOAD_FAILED', `回读 GitHub 资产失败（${targetUrl}）：HTTP ${res.status}`);
      }
      return Readable.fromWeb(res.body);
    },
  };
}

function loadSyncState(stateFile) {
  if (!stateFile || !existsSync(stateFile)) return { schema: 1, tags: {} };
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.tags ? parsed : { schema: 1, tags: {} };
  } catch {
    return { schema: 1, tags: {} };
  }
}

function saveSyncState(stateFile, state) {
  if (!stateFile) return;
  writeAtomicFile(resolve(stateFile), `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

async function remoteMatchesSha256(openFn, expectedSha256, expectedSize, maxBytes) {
  try {
    const stream = await openFn();
    if (!stream) return false;
    const { sha256, size } = await streamSha256(stream, { maxBytes });
    return size === expectedSize && sha256 === expectedSha256;
  } catch {
    return false;
  }
}

export async function syncSingleRelease({
  tag,
  previousTag = null,
  notes,
  assets,
  githubStore,
  ossStore,
  stateFile = null,
  baseUrl = DEFAULT_OSS_BASE_URL,
  repo = DEFAULT_GITHUB_REPO,
  maxBytes = MAX_ASSET_BYTES,
  chunkBytes = DEFAULT_CHUNK_BYTES,
  now = () => new Date().toISOString(),
} = {}) {
  if (!githubStore || !ossStore) {
    throw new MirrorError('STORES_REQUIRED', '必须同时提供 githubStore 与 ossStore 以执行双端校验同步');
  }
  const { kind, version } = parseReleaseTag(tag);
  const validatedNotes = validateReleaseNotes(notes, { tag, previousTag });
  const localAssets = await inspectAndVerifyLocalAssets(kind, assets, { maxBytes, chunkBytes });
  const cleanBase = String(ossStore.baseUrl || baseUrl).replace(/\/+$/, '');

  const state = loadSyncState(stateFile);
  const tagState = state.tags[tag] || {
    tag,
    kind,
    version,
    status: 'in_progress',
    notesSha256: validatedNotes.sha256,
    github: { uploaded: {}, verified: false },
    oss: { uploaded: {}, verified: false },
    switchedAt: null,
    lastError: null,
  };
  tagState.status = 'in_progress';
  tagState.notesSha256 = validatedNotes.sha256;
  state.tags[tag] = tagState;

  const skippedUploads = { github: [], oss: [] };

  // 阶段 1：增量幂等上传（任一端已存在同字节同 SHA-256 资产则跳过重传；单端失败记录 partial_failed，不切稳定入口）
  try {
    const ghExisting = await githubStore.getRelease(tag);
    if (!ghExisting || ghExisting.draft || ghExisting.prerelease || normalizeNotesText(ghExisting.body) !== validatedNotes.normalized) {
      await githubStore.upsertRelease({ tag, name: `NoMoTo ${tag}`, body: validatedNotes.normalized });
    }
    const ghCurrent = await githubStore.getRelease(tag);
    for (const asset of localAssets) {
      const ghAsset = ghCurrent?.assets?.find(a => a.name === asset.name);
      const alreadyOk = ghAsset && ghAsset.size === asset.size && await remoteMatchesSha256(
        () => githubStore.openAssetStream({ tag, name: asset.name, id: ghAsset.id, downloadUrl: ghAsset.downloadUrl }),
        asset.sha256,
        asset.size,
        maxBytes
      );
      if (alreadyOk) {
        skippedUploads.github.push(asset.name);
      } else {
        await githubStore.uploadAsset({
          tag,
          name: asset.name,
          size: asset.size,
          sha256: asset.sha256,
          openStream: () => createReadStream(asset.path, { highWaterMark: chunkBytes }),
        });
      }
      tagState.github.uploaded[asset.name] = asset.sha256;
    }

    for (const asset of localAssets) {
      const relPath = `releases/${tag}/${asset.name}`;
      const alreadyOk = await remoteMatchesSha256(() => ossStore.openStream(relPath), asset.sha256, asset.size, maxBytes);
      if (alreadyOk) {
        skippedUploads.oss.push(asset.name);
      } else {
        await ossStore.putStream({
          relPath,
          size: asset.size,
          sha256: asset.sha256,
          maxBytes,
          openStream: () => createReadStream(asset.path, { highWaterMark: chunkBytes }),
        });
      }
      tagState.oss.uploaded[asset.name] = asset.sha256;
    }
    const existingOssNotes = await ossStore.readText(`releases/${tag}/release-notes.md`);
    if (existingOssNotes == null || normalizeNotesText(existingOssNotes) !== validatedNotes.normalized) {
      await ossStore.putAtomic(`releases/${tag}/release-notes.md`, `${validatedNotes.normalized}\n`);
    }
  } catch (error) {
    tagState.status = 'partial_failed';
    tagState.lastError = String(error.message || error);
    tagState.updatedAt = now();
    saveSyncState(stateFile, state);
    throw error;
  }

  // 阶段 2：双端流式回读核验（SHA-256、字节长度与发布说明三项均一致才放行，否则拒绝切稳定入口）
  let ghVerifiedRelease;
  const verifiedAssets = [];
  try {
    ghVerifiedRelease = await githubStore.getRelease(tag);
    if (!ghVerifiedRelease || ghVerifiedRelease.draft || ghVerifiedRelease.prerelease) {
      throw new MirrorError('VERIFICATION_MISMATCH', `GitHub Release 状态不可用或为草稿/预发布：${tag}`);
    }
    if (normalizeNotesText(ghVerifiedRelease.body) !== validatedNotes.normalized) {
      throw new MirrorError('VERIFICATION_MISMATCH', `GitHub Release 发布说明回读不一致：${tag}`);
    }
    const ossNotesBack = await ossStore.readText(`releases/${tag}/release-notes.md`);
    if (ossNotesBack == null || normalizeNotesText(ossNotesBack) !== validatedNotes.normalized) {
      throw new MirrorError('VERIFICATION_MISMATCH', `OSS 发布说明回读不一致：${tag}`);
    }

    for (const asset of localAssets) {
      const ghMeta = ghVerifiedRelease.assets.find(a => a.name === asset.name);
      if (!ghMeta) {
        throw new MirrorError('VERIFICATION_MISMATCH', `GitHub Release 缺少资产：${tag}/${asset.name}`);
      }
      const ghStream = await githubStore.openAssetStream({ tag, name: asset.name, id: ghMeta.id, downloadUrl: ghMeta.downloadUrl });
      if (!ghStream) throw new MirrorError('VERIFICATION_MISMATCH', `GitHub 资产流不可读：${tag}/${asset.name}`);
      const ghBack = await streamSha256(ghStream, { maxBytes, label: `github:${tag}/${asset.name}` });

      const ossStream = await ossStore.openStream(`releases/${tag}/${asset.name}`);
      if (!ossStream) throw new MirrorError('VERIFICATION_MISMATCH', `OSS 资产流不可读：${tag}/${asset.name}`);
      const ossBack = await streamSha256(ossStream, { maxBytes, label: `oss:${tag}/${asset.name}` });

      if (
        ghBack.size !== asset.size ||
        ghBack.sha256 !== asset.sha256 ||
        ossBack.size !== asset.size ||
        ossBack.sha256 !== asset.sha256
      ) {
        throw new MirrorError(
          'VERIFICATION_MISMATCH',
          `双端回读校验不一致（${tag}/${asset.name}）：local=${asset.sha256} github=${ghBack.sha256} oss=${ossBack.sha256}`
        );
      }
      verifiedAssets.push({
        name: asset.name,
        size: asset.size,
        sha256: asset.sha256,
        githubUrl: ghMeta.downloadUrl || `https://github.com/${repo}/releases/download/${tag}/${asset.name}`,
      });
    }
    tagState.github.verified = true;
    tagState.oss.verified = true;
  } catch (error) {
    tagState.status = 'verification_failed';
    tagState.lastError = String(error.message || error);
    tagState.updatedAt = now();
    saveSyncState(stateFile, state);
    if (error instanceof MirrorError) throw error;
    throw new MirrorError('VERIFICATION_MISMATCH', `双端回读核验失败：${error.message || error}`);
  }

  // 阶段 3：原子切换稳定下载入口（catalog.json 与 releases/latest/<kind>.json）
  const stamp = now();
  let currentEntry;
  let switchedLatest;
  let catalog;
  try {
    const prevCatalog = (await ossStore.readJson('catalog.json')) || {};
    const priorReleases = (Array.isArray(prevCatalog.releases) ? prevCatalog.releases : [])
      .filter(item => item && (item.tag || item.tag_name) && (item.tag || item.tag_name) !== tag)
      .map(item => {
        if (item.kind && item.version && SEMVER_RE.test(String(item.version))) return item;
        const parsed = parseReleaseTag(String(item.tag || item.tag_name));
        return { ...item, tag: parsed.tag, tag_name: parsed.tag, kind: parsed.kind, version: parsed.version };
      });
    const htmlUrl = ghVerifiedRelease.htmlUrl || `https://github.com/${repo}/releases/tag/${tag}`;

    currentEntry = {
      tag,
      tag_name: tag,
      kind,
      version,
      draft: false,
      prerelease: false,
      publishedAt: stamp,
      published_at: stamp,
      notes: validatedNotes.normalized,
      body: validatedNotes.normalized,
      notesSha256: validatedNotes.sha256,
      releaseUrl: `${cleanBase}/releases/${tag}/`,
      githubReleaseUrl: htmlUrl,
      html_url: htmlUrl,
      assets: verifiedAssets.map(item => ({
        name: item.name,
        size: item.size,
        sha256: item.sha256,
        ossPath: `releases/${tag}/${item.name}`,
        ossUrl: `${cleanBase}/releases/${tag}/${item.name}`,
        githubUrl: item.githubUrl,
        browser_download_url: `${cleanBase}/releases/${tag}/${item.name}`,
      })),
    };

    const releases = [...priorReleases, currentEntry].sort((a, b) => {
      const kindDiff = (KIND_ORDER[a.kind] ?? 99) - (KIND_ORDER[b.kind] ?? 99);
      if (kindDiff !== 0) return kindDiff;
      return compareSemver(b.version, a.version);
    });

    const latest = {};
    for (const k of ['console', 'app', 'desktop']) {
      const candidates = releases.filter(r => r.kind === k);
      if (candidates.length > 0) {
        latest[k] = candidates.reduce((best, cur) => (compareSemver(cur.version, best.version) > 0 ? cur : best));
      }
    }

    switchedLatest = latest[kind]?.tag === tag;
    if (switchedLatest) {
      await ossStore.putAtomic(`releases/latest/${kind}.json`, `${JSON.stringify(latest[kind], null, 2)}\n`);
    }

    catalog = {
      schema: 1,
      baseUrl: cleanBase,
      repo,
      updatedAt: stamp,
      latest,
      releases,
    };
    await ossStore.putAtomic('catalog.json', `${JSON.stringify(catalog, null, 2)}\n`);
  } catch (error) {
    tagState.status = 'partial_failed';
    tagState.lastError = String(error.message || error);
    tagState.updatedAt = now();
    saveSyncState(stateFile, state);
    throw error;
  }

  tagState.status = 'published';
  tagState.lastError = null;
  tagState.switchedAt = switchedLatest ? stamp : tagState.switchedAt;
  tagState.updatedAt = stamp;
  saveSyncState(stateFile, state);

  return {
    ok: true,
    tag,
    kind,
    version,
    switchedLatest,
    skippedUploads,
    assets: currentEntry.assets,
    catalog,
  };
}
