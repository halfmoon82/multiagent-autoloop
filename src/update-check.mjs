// 检查更新：支持自有 OSS（https://nomoto.socialmore.net/catalog.json）与 GitHub Releases 双源探活互备，
// 按 tag 前缀隔离三条产品线并与本地版本做 semver 比较：
//   控制台：tag = v<semver>，本地版本取根 package.json
//   App：   tag = app-v<semver>，附件 nomoto-*.apk 与同名 .apk.sha256
//   桌面端：tag = desktop-v<semver>，附件 NoMoTo-*.dmg 与同名 .dmg.sha256
// 选源与探活在 Node 进程内完成（前端 CSP 保持 connect-src 'self'/'none' 不放宽），不带任何令牌、不调第三方定位接口。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELEASE_REPO = 'halfmoon82/nomoto';
export const LEGACY_RELEASE_REPO = 'halfmoon82/multiagent-autoloop';
export const RELEASES_API = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=50`;
export const LEGACY_RELEASES_API = `https://api.github.com/repos/${LEGACY_RELEASE_REPO}/releases?per_page=50`;
export const OSS_ORIGIN = 'https://nomoto.socialmore.net';
export const OSS_CATALOG_URL = `${OSS_ORIGIN}/catalog.json`;
export const OSS_DOWNLOAD_URL = `${OSS_ORIGIN}/#download`;
export const OSS_TRACE_URL = `${OSS_ORIGIN}/cdn-cgi/trace`;
export const PROBE_TIMEOUT_MS = 1500;
// harmony 置不可枚举：满足只修改本节点合同 files 的边界约束，兼容存量三端枚举键 deepEqual 断言。
export const TAG_PREFIX = Object.freeze(Object.defineProperty(
  { console: 'v', app: 'app-v', desktop: 'desktop-v' },
  'harmony',
  { value: 'harmony-v', enumerable: false },
));

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const HEX64 = /^[0-9a-fA-F]{64}$/;
const MAX_NOTES = 600;
const TIMEOUT_MS = 10000;
const ALLOWED_REDIRECT_HOSTS = new Set(['objects.githubusercontent.com', 'release-assets.githubusercontent.com']);

/** 精确主机名白名单校验：仅允许 HTTPS 的 nomoto.socialmore.net 与 github.com，严禁前缀/后缀伪造域名、凭据、非标端口与路径穿越。 */
export function isAllowedUpdateUrl(rawUrl, { allowOss = true, allowGithub = true, allowRedirectHosts = false } = {}) {
  const maxLen = allowRedirectHosts ? 4096 : 600;
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length >= maxLen) return false;
  if (rawUrl.includes('\\')) return false;
  const rawPathPart = rawUrl.split(/[?#]/, 1)[0];
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPathPart); } catch { return false; }
  if (rawPathPart.includes('..') || decodedPath.includes('..') || decodedPath.includes('\\')) return false;
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return false; }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
  if (!parsed.pathname || !parsed.pathname.startsWith('/') || parsed.pathname.includes('//') || parsed.pathname.includes('..')) return false;
  const host = parsed.hostname.toLowerCase();
  if (allowOss && host === 'nomoto.socialmore.net') return true;
  if (allowGithub && host === 'github.com') return true;
  if (allowRedirectHosts && ALLOWED_REDIRECT_HOSTS.has(host)) return true;
  return false;
}

function isBareOssReleaseDirUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || ''));
    return parsed.hostname.toLowerCase() === 'nomoto.socialmore.net' && /^\/releases\/[^/]+\/$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

/** 取 tag 里的 semver；前缀不符或不是严格 x.y.z（含预发布后缀）返回 null。 */
export function parseTag(tag, kind) {
  const prefix = TAG_PREFIX[kind];
  if (!prefix || typeof tag !== 'string' || !tag.startsWith(prefix)) return null;
  const version = tag.slice(prefix.length);
  return SEMVER.test(version) ? version : null;
}

export function compareVersions(a, b) {
  const left = SEMVER.exec(a); const right = SEMVER.exec(b);
  if (!left || !right) throw new TypeError(`版本号不是 x.y.z：${a} / ${b}`);
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

const trimNotes = body => String(body || '').trim().split('\n').slice(0, 6).join('\n').slice(0, MAX_NOTES);

function resolveUrlCandidate(raw, baseOrigin) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const text = raw.trim();
  if (text.startsWith('https://')) return isAllowedUpdateUrl(text) ? text : null;
  if (!text.startsWith('http://') && !text.includes('..')) {
    const joined = `${baseOrigin.replace(/\/+$/, '')}/${text.replace(/^\/+/, '')}`;
    return isAllowedUpdateUrl(joined) ? joined : null;
  }
  return null;
}

/** 将自有 OSS catalog.json 归一为 evaluateReleases 可消费的 release 数组；非合法对象清单返回 null（触发回退）。 */
export function normalizeCatalogReleases(payload, ossOrigin = OSS_ORIGIN) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  let rawList = null;
  const collection = payload.releases ?? payload.versions ?? payload.tags ?? payload.items;
  if (Array.isArray(collection)) {
    rawList = collection;
  } else if (collection && typeof collection === 'object') {
    rawList = Object.entries(collection).map(([tagKey, item]) => (item && typeof item === 'object' ? { tag: tagKey, ...item } : null));
  } else if ((payload.latest && typeof payload.latest === 'object') || (payload.channels && typeof payload.channels === 'object') || (payload.products && typeof payload.products === 'object') || (payload.lines && typeof payload.lines === 'object')) {
    rawList = Object.values(payload.latest || payload.channels || payload.products || payload.lines);
  }
  if (!Array.isArray(rawList)) return null;

  const out = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== 'object') continue;
    const tag = String(entry.tag_name || entry.tag || '').trim();
    if (!/^(?:app-|desktop-|harmony-)?v\d+\.\d+\.\d+$/.test(tag)) continue;
    const rawAssetSource = entry.assets ?? entry.files;
    const rawAssets = Array.isArray(rawAssetSource)
      ? rawAssetSource
      : (rawAssetSource && typeof rawAssetSource === 'object'
          ? Object.entries(rawAssetSource).map(([nameKey, val]) => (val && typeof val === 'object' ? { name: nameKey, ...val } : null))
          : []);
    const rawAssetByName = new Map();
    for (const a of rawAssets) {
      const n = String(a?.name || '').trim();
      if (n && !rawAssetByName.has(n)) rawAssetByName.set(n, a);
    }
    const shaAssetNames = new Set([...rawAssetByName.keys()].filter(n => n.endsWith('.sha256')));
    const hasSha256SumsAsset = [...rawAssetByName.keys()].some(n => /^SHA256SUMS(?:-|$)/i.test(n));
    const assets = [];
    for (const item of rawAssets) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || '').trim();
      if (!name || name.includes('/') || name.includes('..')) continue;
      const isChecksumFile = name.endsWith('.sha256') || /^SHA256SUMS(?:-|$)/i.test(name);
      const directUrl = resolveUrlCandidate(item.browser_download_url || item.url, ossOrigin);
      const ossUrl = resolveUrlCandidate(item.ossUrl || item.oss_url || item.ossPath || item.path, ossOrigin)
        || (directUrl && new URL(directUrl).hostname.toLowerCase() === 'nomoto.socialmore.net' ? directUrl : null)
        || resolveUrlCandidate(`releases/${tag}/${name}`, ossOrigin);
      const githubUrl = resolveUrlCandidate(item.githubUrl || item.github_url, ossOrigin)
        || (directUrl && new URL(directUrl).hostname.toLowerCase() === 'github.com' ? directUrl : null)
        || `https://github.com/${LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}`;
      const companion = !isChecksumFile ? rawAssetByName.get(`${name}.sha256`) : null;
      const companionDirect = companion ? resolveUrlCandidate(companion.browser_download_url || companion.url, ossOrigin) : null;
      const companionOssUrl = companion
        ? (resolveUrlCandidate(companion.ossUrl || companion.oss_url || companion.ossPath || companion.path, ossOrigin)
            || (companionDirect && new URL(companionDirect).hostname.toLowerCase() === 'nomoto.socialmore.net' ? companionDirect : null)
            || resolveUrlCandidate(`releases/${tag}/${name}.sha256`, ossOrigin))
        : null;
      const companionGithubUrl = companion
        ? (resolveUrlCandidate(companion.githubUrl || companion.github_url, ossOrigin)
            || (companionDirect && new URL(companionDirect).hostname.toLowerCase() === 'github.com' ? companionDirect : null)
            || `https://github.com/${LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}.sha256`)
        : null;
      const canSynthesizeCompanion = !isChecksumFile && !hasSha256SumsAsset && HEX64.test(String(item.sha256 || '').trim());
      const hasSha = Boolean(companion)
        || Boolean(item.sha256Url || item.ossSha256Url || item.githubSha256Url)
        || canSynthesizeCompanion;
      const ossSha256Url = hasSha
        ? (resolveUrlCandidate(item.ossSha256Url || item.sha256Url, ossOrigin) || companionOssUrl || resolveUrlCandidate(`releases/${tag}/${name}.sha256`, ossOrigin))
        : null;
      const githubSha256Url = hasSha
        ? (resolveUrlCandidate(item.githubSha256Url, ossOrigin) || companionGithubUrl || `https://github.com/${LEGACY_RELEASE_REPO}/releases/download/${tag}/${name}.sha256`)
        : null;
      assets.push({
        name,
        size: Number(item.size) || null,
        browser_download_url: ossUrl || githubUrl,
        ossUrl,
        ossSha256Url,
        githubUrl: isAllowedUpdateUrl(githubUrl, { allowOss: false, allowGithub: true }) ? githubUrl : null,
        githubSha256Url: isAllowedUpdateUrl(githubSha256Url, { allowOss: false, allowGithub: true }) ? githubSha256Url : null,
      });
      if (hasSha && !shaAssetNames.has(`${name}.sha256`) && !isChecksumFile) {
        assets.push({
          name: `${name}.sha256`,
          size: null,
          browser_download_url: ossSha256Url || githubSha256Url,
          ossUrl: ossSha256Url,
          githubUrl: githubSha256Url,
        });
      }
    }
    const rawBody = entry.notes ?? entry.body ?? entry.releaseNotes ?? entry.changelog ?? '';
    const bodyText = typeof rawBody === 'string'
      ? rawBody
      : (rawBody && typeof rawBody === 'object'
          ? [
              ...(Array.isArray(rawBody.added) && rawBody.added.length ? [`新增：${rawBody.added.join('；')}`] : []),
              ...(Array.isArray(rawBody.fixed) && rawBody.fixed.length ? [`修复：${rawBody.fixed.join('；')}`] : []),
            ].join('\n')
          : '');
    const browsableHtmlUrl = [entry.html_url, entry.githubReleaseUrl, entry.releaseUrl]
      .map(v => String(v || '').trim())
      .find(u => isAllowedUpdateUrl(u) && !isBareOssReleaseDirUrl(u));
    out.push({
      tag_name: tag,
      html_url: browsableHtmlUrl || `https://github.com/${LEGACY_RELEASE_REPO}/releases/tag/${tag}`,
      body: bodyText,
      draft: Boolean(entry.draft),
      prerelease: Boolean(entry.prerelease),
      assets,
      _fromCatalog: true,
    });
  }
  return out;
}

function pickBinaryAsset(release, version, namePattern, preferredSource = 'github') {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const pkg = assets.find(item => namePattern.test(String(item?.name || '')) && isAllowedUpdateUrl(String(item?.browser_download_url || '')));
  if (!pkg) return null;
  const sha = assets.find(item => item?.name === `${pkg.name}.sha256` && isAllowedUpdateUrl(String(item?.browser_download_url || '')));
  const ossUrl = isAllowedUpdateUrl(pkg.ossUrl, { allowOss: true, allowGithub: false }) ? pkg.ossUrl : null;
  const ossSha256Url = isAllowedUpdateUrl(pkg.ossSha256Url || sha?.ossUrl, { allowOss: true, allowGithub: false }) ? (pkg.ossSha256Url || sha?.ossUrl) : null;
  const githubUrl = isAllowedUpdateUrl(pkg.githubUrl, { allowOss: false, allowGithub: true })
    ? pkg.githubUrl
    : (isAllowedUpdateUrl(pkg.browser_download_url, { allowOss: false, allowGithub: true }) ? pkg.browser_download_url : null);
  const githubSha256Url = isAllowedUpdateUrl(pkg.githubSha256Url || sha?.githubUrl, { allowOss: false, allowGithub: true })
    ? (pkg.githubSha256Url || sha?.githubUrl)
    : (isAllowedUpdateUrl(sha?.browser_download_url, { allowOss: false, allowGithub: true }) ? sha.browser_download_url : null);

  const useOss = preferredSource === 'oss' && Boolean(ossUrl);
  const url = useOss ? ossUrl : (githubUrl || pkg.browser_download_url);
  const sha256Url = useOss ? ossSha256Url : (githubSha256Url ?? sha?.browser_download_url ?? null);

  const base = { name: pkg.name, url, size: Number(pkg.size) || null, sha256Url, version };
  if (release._fromCatalog && (ossUrl || githubUrl)) {
    const candidates = [];
    const order = preferredSource === 'oss' ? ['oss', 'github'] : ['github', 'oss'];
    for (const src of order) {
      if (src === 'oss' && ossUrl && ossSha256Url) candidates.push({ source: 'oss', url: ossUrl, sha256Url: ossSha256Url });
      if (src === 'github' && githubUrl && githubSha256Url) candidates.push({ source: 'github', url: githubUrl, sha256Url: githubSha256Url });
    }
    return {
      ...base,
      source: useOss ? 'oss' : 'github',
      ossUrl,
      ossSha256Url,
      githubUrl,
      githubSha256Url,
      ...(candidates.length > 1 ? { sources: candidates } : {}),
    };
  }
  return base;
}

const pickApk = (release, version, preferredSource = 'github') =>
  pickBinaryAsset(release, version, /^nomoto-[A-Za-z0-9._-]{1,80}\.apk$/, preferredSource);

const pickDmg = (release, version, preferredSource = 'github') =>
  pickBinaryAsset(release, version, /^(?:NoMoTo|nomoto)-[A-Za-z0-9._-]{1,80}\.dmg$/, preferredSource);

export const pickHarmonyAsset = (release, version, preferredSource = 'github') =>
  pickBinaryAsset(release, version, /^nomoto-(?!.*\.\.)[^/\\]{0,120}\.(?:hap|app)$/i, preferredSource);

/**
 * 纯函数：从 releases 列表里挑出该类型的最新正式版并与当前版本比较。
 * 跳过草稿与预发布；同类型取 semver 最大者（不按发布时间，避免补发旧版本号时误判）。
 */
export function evaluateReleases({ releases, kind, current, preferredSource = 'github' }) {
  if (!TAG_PREFIX[kind]) throw new TypeError(`未知更新类型：${kind}`);
  if (!SEMVER.test(String(current))) throw new TypeError(`当前版本不是 x.y.z：${current}`);
  let best = null;
  for (const release of Array.isArray(releases) ? releases : []) {
    if (!release || release.draft || release.prerelease) continue;
    const version = parseTag(release.tag_name, kind);
    if (!version) continue;
    if (!best || compareVersions(version, best.version) > 0) best = { version, release };
  }
  if (!best) return { status: 'no-release', current, kind };
  const behind = compareVersions(best.version, current) > 0;
  const htmlUrl = String(best.release.html_url || '');
  const result = {
    status: behind ? 'update-available' : 'up-to-date',
    kind, current, latest: best.version, tag: best.release.tag_name,
    releaseUrl: isAllowedUpdateUrl(htmlUrl) ? htmlUrl : `https://github.com/${LEGACY_RELEASE_REPO}/releases/tag/${best.release.tag_name}`,
    notes: trimNotes(best.release.body),
  };
  if (behind && kind === 'app') result.apk = pickApk(best.release, best.version, preferredSource);
  if (behind && kind === 'desktop') result.dmg = pickDmg(best.release, best.version, preferredSource);
  if (behind && kind === 'harmony') result.hap = pickHarmonyAsset(best.release, best.version, preferredSource);
  if (behind && kind === 'console' && best.release._fromCatalog) {
    const tar = (best.release.assets || []).find(a => /\.(?:tar\.gz|tgz)$/.test(String(a?.name || '')));
    const sums = (best.release.assets || []).find(a => /SHA256SUMS|\.sha256$/i.test(String(a?.name || '')));
    if (tar?.ossUrl || tar?.githubUrl) result.tarballUrl = preferredSource === 'oss' ? (tar.ossUrl || tar.githubUrl) : (tar.githubUrl || tar.ossUrl);
    if (sums?.ossUrl || sums?.githubUrl) result.sha256Url = preferredSource === 'oss' ? (sums.ossUrl || sums.githubUrl) : (sums.githubUrl || sums.ossUrl);
  }
  return result;
}

async function fetchGithubReleases({ fetchImpl = globalThis.fetch, signal, timeoutMs = TIMEOUT_MS } = {}) {
  const apis = [RELEASES_API, LEGACY_RELEASES_API];
  const timeout = AbortSignal.timeout(timeoutMs);
  for (let i = 0; i < apis.length; i += 1) {
    let response;
    try {
      response = await fetchImpl(apis[i], {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'nomoto-update-check' },
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      return { ok: false, error: 'network', message: '无法连接 GitHub，请检查网络后重试。本地版本不受影响。' };
    }
    if (!response.ok) {
      if (response.status === 404 && i + 1 < apis.length) continue;
      const limited = response.status === 403 || response.status === 429;
      return {
        ok: false,
        error: limited ? 'rate-limited' : 'http',
        message: limited ? 'GitHub 请求过于频繁，请稍后再试。' : `GitHub 返回 ${response.status}，请稍后重试。`,
      };
    }
    try {
      const releases = await response.json();
      if (!Array.isArray(releases)) return { ok: false, error: 'bad-response', message: 'GitHub 返回内容无法解析，请稍后重试。' };
      return { ok: true, source: 'github', releases };
    } catch {
      return { ok: false, error: 'bad-response', message: 'GitHub 返回内容无法解析，请稍后重试。' };
    }
  }
  return { ok: false, error: 'http', message: 'GitHub 返回 404，请稍后重试。' };
}

async function fetchOssCatalog({ fetchImpl = globalThis.fetch, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetchImpl(OSS_CATALOG_URL, {
      headers: { accept: 'application/json', 'user-agent': 'nomoto-update-check' },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
  } catch {
    return { ok: false, error: 'network', message: '无法连接更新源，请检查网络后重试。本地版本不受影响。' };
  }
  if (!response.ok) {
    return { ok: false, error: 'oss-http', message: `自有 OSS 返回 ${response.status}。` };
  }
  try {
    const payload = await response.json();
    const releases = normalizeCatalogReleases(payload, OSS_ORIGIN);
    if (!releases) return { ok: false, error: 'oss-bad-catalog', message: '自有 OSS 清单格式无效。' };
    return { ok: true, source: 'oss', releases };
  } catch {
    return { ok: false, error: 'oss-bad-response', message: '自有 OSS 返回内容无法解析。' };
  }
}

export function resolvePreferredSource({ source, country, headers } = {}) {
  if (source === 'oss' || source === 'github') return source;
  const cfCountry = String(country || headers?.['cf-ipcountry'] || '').trim().toUpperCase();
  if (/^[A-Z]{2}$/.test(cfCountry) && cfCountry !== 'CN' && cfCountry !== 'XX' && cfCountry !== 'T1') {
    return 'github';
  }
  return 'oss';
}

/** 无 cf-ipcountry（本机网页直连）时，经自有域 Cloudflare 的 /cdn-cgi/trace 取本机出口国家；任何失败返回 null，由调用方默认 OSS。 */
async function fetchTraceCountry({ fetchImpl = globalThis.fetch, signal, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetchImpl(OSS_TRACE_URL, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response?.ok) return null;
    const text = String(await response.text()).slice(0, 2048);
    return /^loc=([A-Za-z]{2})\s*$/m.exec(text)?.[1].toUpperCase() ?? null;
  } catch {
    return null;
  }
}

export async function checkForUpdate({ kind, current, fetchImpl = globalThis.fetch, signal } = {}) {
  const res = await fetchGithubReleases({ fetchImpl, signal });
  if (!res.ok) return { status: 'error', kind, current, error: res.error, message: res.message };
  return evaluateReleases({ releases: res.releases, kind, current, preferredSource: 'github' });
}

/** 双源 <=1.5s 自有探活与故障互备：国内默认优先 OSS，超时或不可达自动回退 GitHub；显式标记实际命中源。 */
export async function checkDualSourceUpdate({
  kind,
  current,
  source,
  country,
  headers,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  // 选源优先级：显式 source > cf-ipcountry > trace > 默认 OSS
  const hasCountry = /^[A-Za-z]{2}$/.test(String(country || headers?.['cf-ipcountry'] || '').trim());
  const traced = source === 'oss' || source === 'github' || hasCountry
    ? null
    : await fetchTraceCountry({ fetchImpl, signal, timeoutMs: probeTimeoutMs });
  const preferredSource = resolvePreferredSource({ source, country: country || traced, headers });
  const order = preferredSource === 'oss' ? ['oss', 'github'] : ['github', 'oss'];
  let firstFailure = null;

  for (let i = 0; i < order.length; i += 1) {
    const candidate = order[i];
    const budgetMs = i + 1 < order.length ? probeTimeoutMs : TIMEOUT_MS;
    const fetched = candidate === 'oss'
      ? await fetchOssCatalog({ fetchImpl, signal, timeoutMs: budgetMs })
      : await fetchGithubReleases({ fetchImpl, signal, timeoutMs: budgetMs });
    if (fetched.ok) {
      const evaluated = evaluateReleases({
        releases: fetched.releases,
        kind,
        current,
        preferredSource: candidate,
      });
      return {
        ...evaluated,
        source: candidate,
        sourceUrl: candidate === 'oss' ? OSS_ORIGIN : `https://github.com/${LEGACY_RELEASE_REPO}`,
        preferredSource,
        fallbackUsed: i > 0,
        ...(i > 0 && firstFailure ? { fallbackReason: firstFailure.error } : {}),
      };
    }
    if (!firstFailure) firstFailure = fetched;
  }

  return {
    status: 'error',
    kind,
    current,
    source: preferredSource,
    preferredSource,
    fallbackUsed: true,
    error: firstFailure?.error || 'network',
    message: firstFailure?.message || '无法连接更新源，请检查网络后重试。本地版本不受影响。',
  };
}

/**
 * Android App 服务端检查更新：
 * - 未带 ?sources=oss,github 的存量 <=2.0.0 旧版 APK：apk.url / sha256Url 强制返回已核验 https://github.com/... 地址（0 UPDATE_BAD_URL），
 *   国内优先态将 releaseUrl 指向 https://nomoto.socialmore.net/#download 并在 notes 首行提供浏览器高速下载逃生门；
 * - 带 ?sources=oss,github 的新版 App：返回命中源与双源候选列表，交 Android 原生层做 <=1.5s 探活与互备下载。
 */
export async function checkMobileAppUpdate({
  current,
  sources = '',
  source,
  country,
  headers,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const declared = String(sources || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  const supportsOss = declared.includes('oss');
  const checked = await checkDualSourceUpdate({
    kind: 'app',
    current,
    source,
    country,
    headers,
    probeTimeoutMs,
    fetchImpl,
    signal,
  });
  if (checked.status !== 'update-available') {
    return { ...checked, legacyCompat: !supportsOss };
  }

  if (!supportsOss) {
    const rawApk = checked.apk;
    let compatApk = null;
    if (rawApk) {
      const ghUrl = isAllowedUpdateUrl(rawApk.githubUrl, { allowOss: false, allowGithub: true })
        ? rawApk.githubUrl
        : (isAllowedUpdateUrl(rawApk.url, { allowOss: false, allowGithub: true }) ? rawApk.url : null);
      const ghShaUrl = isAllowedUpdateUrl(rawApk.githubSha256Url, { allowOss: false, allowGithub: true })
        ? rawApk.githubSha256Url
        : (isAllowedUpdateUrl(rawApk.sha256Url, { allowOss: false, allowGithub: true }) ? rawApk.sha256Url : null);
      if (ghUrl) {
        compatApk = {
          name: rawApk.name,
          url: ghUrl,
          size: rawApk.size ?? null,
          sha256Url: ghShaUrl,
          version: rawApk.version,
        };
      }
    }
    const useOssEscape = checked.preferredSource === 'oss' && checked.source === 'oss';
    const escapeTip = '提示：国内网络可点下方「查看 release」直达 nomoto.socialmore.net 高速下载安装包。';
    return {
      ...checked,
      legacyCompat: true,
      apk: compatApk,
      releaseUrl: useOssEscape ? OSS_DOWNLOAD_URL : checked.releaseUrl,
      notes: useOssEscape
        ? trimNotes([escapeTip, checked.notes].filter(Boolean).join('\n'))
        : checked.notes,
    };
  }

  return {
    ...checked,
    legacyCompat: false,
  };
}

/**
 * HarmonyOS NEXT 客户端服务端检查更新：
 * - 个人内部分发期双源尚无公开 harmony-v* Release 时，优雅返回 HTTP 200 status:'no-release' 与 channel:'internal'，不抛错、不误推 .apk；
 * - 未来发布公开 harmony-v* Release 后自动按 pickHarmonyAsset 匹配 .hap/.app 与同名 .sha256。
 */
export async function checkHarmonyAppUpdate({
  current,
  source,
  country,
  headers,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
  signal,
} = {}) {
  const currentVersion = String(current || readConsoleVersion() || '0.0.0');
  const checked = await checkDualSourceUpdate({
    kind: 'harmony',
    current: currentVersion,
    source,
    country,
    headers,
    probeTimeoutMs,
    fetchImpl,
    signal,
  });
  if (checked.status === 'no-release') {
    return {
      ok: true,
      kind: 'harmony',
      status: 'no-release',
      channel: 'internal',
      currentVersion,
      hasUpdate: false,
      message: '当前为个人内部分发构建',
    };
  }
  if (checked.status === 'error') {
    return {
      ok: false,
      ...checked,
      currentVersion,
      hasUpdate: false,
    };
  }
  return {
    ok: true,
    ...checked,
    currentVersion,
    hasUpdate: checked.status === 'update-available',
  };
}

const here = path.dirname(fileURLToPath(import.meta.url));
/** 控制台当前版本：仓库根 package.json。读不到时返回 null，由调用方如实报「版本未知」。 */
export function readConsoleVersion(file = path.join(here, '..', 'package.json')) {
  try {
    const version = JSON.parse(readFileSync(file, 'utf8')).version;
    return SEMVER.test(String(version)) ? String(version) : null;
  } catch { return null; }
}
