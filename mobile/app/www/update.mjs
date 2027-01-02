// App 管理后台「软件更新」：纯逻辑 + 双源视图状态，便于脱离 DOM 测试。
// 版本来源：构建期写进包内的 app-version.json（与 APK 文件名里的 vX.Y.Z 同值）；读不到就如实说「版本未知」，不猜。
// 检查更新走控制台设备鉴权路由 GET /api/mobile/update-check?current=x.y.z&sources=oss,github（保持 WebView connect-src 'self' 不放宽）；
// 下载安装交由原生 AutoloopUpdate 插件对自有双源（nomoto.socialmore.net / github.com）做 <=1.5s 探活、互备下载与 SHA-256 + 同证书签名校验。

export const APP_VERSION_PATH = './app-version.json';
export const UPDATE_CHECK_PATH = '/api/mobile/update-check';
export const APP_OSS_HOST = 'nomoto.socialmore.net';
const ALLOWED_APP_HOSTS = new Set([APP_OSS_HOST, 'github.com']);
const SEMVER = /^\d+\.\d+\.\d+$/;

/** 读本地版本；失败返回 null（调用方显示「版本未知」，不发请求）。 */
export async function readAppVersion(fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(APP_VERSION_PATH, { cache: 'no-store' });
    if (!response.ok) return null;
    const version = (await response.json())?.version;
    return SEMVER.test(String(version)) ? String(version) : null;
  } catch { return null; }
}

/** 设备鉴权 GET（声明支持 oss,github 双源）；失败不抛，返回统一的 error 结果。 */
export async function requestUpdateCheck(client, current, { fetchImpl, source, sources = 'oss,github' } = {}) {
  if (!SEMVER.test(String(current))) return { status: 'error', error: 'unknown-version', message: '无法读取本机 App 版本，不能比较。请重新安装最新安装包。' };
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) return { status: 'error', error: 'unbound', message: '尚未绑定设备，请重新绑定后再检查更新' };
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init));
  let response;
  try {
    const url = new URL(UPDATE_CHECK_PATH, client.origin);
    url.searchParams.set('current', current);
    if (sources) url.searchParams.set('sources', sources);
    if (source === 'oss' || source === 'github') url.searchParams.set('source', source);
    response = await doFetch(url.toString(), { method: 'GET', headers: { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token } });
  } catch { return { status: 'error', error: 'unreachable', message: '无法连接控制台，请检查网络后重试' }; }
  let payload = null;
  try { payload = await response.json(); } catch { /* 非 JSON 走通用文案 */ }
  if (!response.ok) return payload?.error
    ? { status: 'error', error: 'http', message: String(payload.error) }
    : { status: 'error', error: 'local-http', httpStatus: response.status };
  return payload && typeof payload === 'object' ? payload : { status: 'error', error: 'local-bad-response', message: '控制台返回内容无法解析，请重试' };
}

function isAllowedAppUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl || rawUrl.length >= 600 || /[\r\n\s\\]/.test(rawUrl)) return false;
  const rawPathPart = rawUrl.split(/[?#]/, 1)[0];
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPathPart); } catch { return false; }
  if (rawPathPart.includes('..') || decodedPath.includes('..') || decodedPath.includes('\\')) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return false;
    if (!parsed.pathname || !parsed.pathname.startsWith('/') || parsed.pathname.includes('//') || parsed.pathname.includes('..')) return false;
    return ALLOWED_APP_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function isOssHostUrl(rawUrl) {
  return isAllowedAppUrl(rawUrl) && new URL(rawUrl).hostname.toLowerCase() === APP_OSS_HOST;
}

/** 在已下发的双源 APK 信息中切换首选下载源（不触碰 WebView 外域请求；目标源缺失时保留原源不虚标）。 */
export function selectApkSource(apk, targetSource) {
  if (!apk || typeof apk !== 'object') return null;
  if (targetSource !== 'oss' && targetSource !== 'github') return apk;
  const hasTarget = targetSource === 'oss'
    ? Boolean(apk.ossUrl && apk.ossSha256Url)
    : Boolean(apk.githubUrl && apk.githubSha256Url);
  if (!hasTarget) return apk;
  const url = targetSource === 'oss' ? apk.ossUrl : apk.githubUrl;
  const sha256Url = targetSource === 'oss' ? apk.ossSha256Url : apk.githubSha256Url;
  const candidates = Array.isArray(apk.sources)
    ? [...apk.sources].sort((a, b) => (a?.source === targetSource ? -1 : b?.source === targetSource ? 1 : 0))
    : undefined;
  return {
    ...apk,
    source: targetSource,
    url,
    sha256Url,
    ...(candidates ? { sources: candidates } : {}),
  };
}

/** 接口结果 → 界面状态。App 的「下载并安装」只在有 https APK 地址和 sha256 地址时给出。 */
export function updateView(result, current, translate = (key, ...args) => key.replace(/\{(\d+)\}/g, (_, i) => String(args[Number(i)]))) {
  if (!result || typeof result !== 'object') return { tone: 'err', badge: translate('检查失败'), title: translate('检查更新失败，请重试。'), retry: true };
  const hasExplicitSource = result.source === 'oss' || result.source === 'github';
  if (result.status === 'up-to-date') {
    const srcNote = hasExplicitSource ? translate('（检查源：{0}）', result.source === 'oss' ? APP_OSS_HOST : 'github.com/halfmoon82/multiagent-autoloop') : '';
    return { tone: 'ok', badge: translate('已是最新'), title: translate('当前 v{0} 已是最新版本{1}。', current, srcNote) };
  }
  if (result.status === 'no-release') return { tone: 'ok', badge: translate('无发布'), title: translate('当前还没有 App 的正式 release（当前 v{0}）。', current) };
  if (result.status === 'update-available') {
    const apk = result.apk && isAllowedAppUrl(result.apk.url) ? result.apk : null;
    const installable = Boolean(apk && isAllowedAppUrl(apk.sha256Url));
    const apkIsOss = isOssHostUrl(apk?.url);
    const source = apk
      ? (apk.source === 'oss' || apk.source === 'github' ? apk.source : (apkIsOss ? 'oss' : 'github'))
      : (result.source === 'oss' ? 'oss' : 'github');
    const sourceHost = source === 'oss' ? APP_OSS_HOST : 'github.com/halfmoon82/multiagent-autoloop';
    const showFallbackNote = Boolean(result.fallbackUsed && (!result.source || source === result.source));
    const sourceText = hasExplicitSource || Boolean(apk)
      ? translate(' · 实际下载源：{0}{1}', sourceHost, showFallbackNote ? translate('（已自动回退备用源）') : '')
      : '';
    const safeReleaseUrl = isAllowedAppUrl(result.releaseUrl) ? result.releaseUrl : '';
    return {
      tone: 'new',
      badge: translate('有新版本'),
      title: translate('发现新版本 {0}（当前 v{1}{2}）。', result.tag, current, sourceText),
      notes: result.notes || '',
      releaseUrl: safeReleaseUrl,
      apk,
      installable,
      source,
      sourceHost,
      fallbackUsed: Boolean(result.fallbackUsed),
      primaryActionLabel: source === 'oss' ? '从 OSS 下载并校验安装' : '从 GitHub 下载并校验安装',
      switchSource: source === 'oss' ? 'github' : 'oss',
      switchActionLabel: source === 'oss' ? '改用 GitHub 源' : '重试 OSS 源',
      blocked: installable ? '' : (apk ? translate('这个 release 缺少 sha256 校验文件，无法安全安装，请到 release 页手动下载。') : translate('这个 release 还没有上传安装包，请稍后再试。')),
    };
  }
  const localErrors = {
    'unknown-version': '无法读取本机 App 版本，不能比较。请重新安装最新安装包。',
    unbound: '尚未绑定设备，请重新绑定后再检查更新',
    unreachable: '无法连接控制台，请检查网络后重试',
    'local-bad-response': '控制台返回内容无法解析，请重试',
  };
  if (result.error === 'local-http') return { tone: 'err', badge: translate('检查失败'), title: translate('检查失败（{0}），请重试', result.httpStatus), retry: true };
  return { tone: 'err', badge: translate('检查失败'), title: localErrors[result.error] ? translate(localErrors[result.error]) : (result.message || translate('检查更新失败，请重试。')), retry: true };
}

/** 原生插件桥：缺失（浏览器预览/旧壳）时返回 null，界面据此降级为只给 release 链接。 */
export function updateBridge(win = globalThis.window) {
  return win?.Capacitor?.Plugins?.AutoloopUpdate || null;
}

const MESSAGES = Object.freeze({
  UPDATE_BAD_URL: '下载地址不在受信任白名单内，已取消。',
  UPDATE_NO_SHA: '无法取得校验文件，已取消安装。',
  UPDATE_SHA_MISMATCH: '安装包校验失败（sha256 不一致），已删除下载文件，请重试。',
  UPDATE_DOWNLOAD_FAILED: '下载失败，请检查网络后重试。',
  UPDATE_NEED_PERMISSION: '需要允许「安装未知应用」。已为你打开系统设置，允许后回到这里再点一次。',
  UPDATE_NO_INSTALLER: '无法调起系统安装界面。',
});
export const updateMessage = code => MESSAGES[code] || '安装失败，请重试。';

/**
 * 下载并安装：传递首选源及可选双源候选给原生层做 <=1.5s 探活、互备下载、核对 sha256 并调起系统安装。
 * 结局：started（已调起系统安装界面，由用户点「安装」）/ need-permission / failed。
 */
export async function installUpdate(bridge, apk) {
  if (!bridge || typeof bridge.downloadAndInstall !== 'function') return { status: 'failed', message: '当前安装包不支持应用内安装，请到 release 页手动下载。' };
  if (!apk || !isAllowedAppUrl(apk.url) || !isAllowedAppUrl(apk.sha256Url)) return { status: 'failed', message: updateMessage('UPDATE_BAD_URL') };
  if (Array.isArray(apk.sources) && apk.sources.some(item => !isAllowedAppUrl(item?.url) || !isAllowedAppUrl(item?.sha256Url))) {
    return { status: 'failed', message: updateMessage('UPDATE_BAD_URL') };
  }
  try {
    const payload = {
      url: apk.url,
      sha256Url: apk.sha256Url,
      name: apk.name,
      ...(Array.isArray(apk.sources) && apk.sources.length > 1 ? { sources: apk.sources } : {}),
    };
    const result = await bridge.downloadAndInstall(payload);
    return result?.started ? { status: 'started' } : { status: 'failed', message: updateMessage('') };
  } catch (error) {
    const code = String(error?.code || error?.message || '');
    if (code === 'UPDATE_NEED_PERMISSION') return { status: 'need-permission', message: updateMessage(code) };
    return { status: 'failed', message: updateMessage(code) };
  }
}
