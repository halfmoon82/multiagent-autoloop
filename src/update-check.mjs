// 检查更新：读 GitHub Releases 列表，按 tag 前缀过滤后与本地版本做 semver 比较。
// 不使用 releases/latest：控制台（v1.5.0）与 App（app-v1.5.0）共用一个仓库，「latest」只会标记其中一个。
//   控制台：tag = v<semver>，本地版本取根 package.json
//   App：   tag = app-v<semver>，附件 nomoto-*.apk 与同名 .sha256
// 网络经注入的 fetch 走，便于测试；只读 GitHub 公开 API，不带任何令牌，不传本机信息。
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const RELEASE_REPO = 'halfmoon82/multiagent-autoloop';
export const RELEASES_API = `https://api.github.com/repos/${RELEASE_REPO}/releases?per_page=50`;
export const TAG_PREFIX = Object.freeze({ console: 'v', app: 'app-v' });
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;
const MAX_NOTES = 600;
const TIMEOUT_MS = 10000;

/** 取 tag 里的 semver；前缀不符或不是严格 x.y.z（含预发布后缀）返回 null。 */
export function parseTag(tag, kind) {
  const prefix = TAG_PREFIX[kind];
  if (!prefix || typeof tag !== 'string' || !tag.startsWith(prefix)) return null;
  const version = tag.slice(prefix.length);
  // 控制台的 v 前缀是 app-v 的前缀之一：app-v1.5.0 不能被当成控制台 tag（它以 app- 开头，天然不以 v 开头），这里再显式挡一次。
  return SEMVER.test(version) ? version : null;
}

export function compareVersions(a, b) {
  const left = SEMVER.exec(a); const right = SEMVER.exec(b);
  if (!left || !right) throw new TypeError(`版本号不是 x.y.z：${a} / ${b}`);
  for (let i = 1; i <= 3; i++) {
    const diff = Number(left[i]) - Number(right[i]);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

const trimNotes = body => String(body || '').trim().split('\n').slice(0, 6).join('\n').slice(0, MAX_NOTES);

function pickApk(release, version) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const apk = assets.find(item => /^nomoto-.*\.apk$/.test(String(item?.name || '')) && /^https:\/\//.test(String(item?.browser_download_url || '')));
  if (!apk) return null;
  const sha = assets.find(item => item?.name === `${apk.name}.sha256` && /^https:\/\//.test(String(item?.browser_download_url || '')));
  return { name: apk.name, url: apk.browser_download_url, size: Number(apk.size) || null, sha256Url: sha?.browser_download_url || null, version };
}

/**
 * 纯函数：从 releases 列表里挑出该类型的最新正式版并与当前版本比较。
 * 跳过草稿与预发布；同类型取 semver 最大者（不按发布时间，避免补发旧版本号时误判）。
 */
export function evaluateReleases({ releases, kind, current }) {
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
  const result = {
    status: behind ? 'update-available' : 'up-to-date',
    kind, current, latest: best.version, tag: best.release.tag_name,
    releaseUrl: /^https:\/\/github\.com\//.test(String(best.release.html_url || '')) ? best.release.html_url : `https://github.com/${RELEASE_REPO}/releases/tag/${best.release.tag_name}`,
    notes: trimNotes(best.release.body),
  };
  if (behind && kind === 'app') result.apk = pickApk(best.release, best.version);
  return result;
}

export async function checkForUpdate({ kind, current, fetchImpl = globalThis.fetch, signal } = {}) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  let response;
  try {
    response = await fetchImpl(RELEASES_API, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'nomoto-update-check' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch (error) {
    return { status: 'error', kind, current, error: 'network', message: '无法连接 GitHub，请检查网络后重试。本地版本不受影响。' };
  }
  if (!response.ok) {
    const limited = response.status === 403 || response.status === 429;
    return { status: 'error', kind, current, error: limited ? 'rate-limited' : 'http', message: limited ? 'GitHub 请求过于频繁，请稍后再试。' : `GitHub 返回 ${response.status}，请稍后重试。` };
  }
  let releases;
  try { releases = await response.json(); }
  catch { return { status: 'error', kind, current, error: 'bad-response', message: 'GitHub 返回内容无法解析，请稍后重试。' }; }
  return evaluateReleases({ releases, kind, current });
}

const here = path.dirname(fileURLToPath(import.meta.url));
/** 控制台当前版本：仓库根 package.json。读不到时返回 null，由调用方如实报「版本未知」。 */
export function readConsoleVersion(file = path.join(here, '..', 'package.json')) {
  try {
    const version = JSON.parse(readFileSync(file, 'utf8')).version;
    return SEMVER.test(String(version)) ? String(version) : null;
  } catch { return null; }
}
