// App 管理后台「软件更新」：纯逻辑 + 视图状态，便于脱离 DOM 测试。
// 版本来源：构建期写进包内的 app-version.json（与 APK 文件名里的 vX.Y.Z 同值）；读不到就如实说「版本未知」，不猜。
// 检查更新走控制台设备鉴权路由 GET /api/mobile/update-check?current=x.y.z，服务端读 GitHub Releases（tag app-v*）。
// 下载安装：原生 AutoloopUpdate 插件下载 → 校验 sha256 → 调起系统安装界面；失败删除文件并提示。

export const APP_VERSION_PATH = './app-version.json';
export const UPDATE_CHECK_PATH = '/api/mobile/update-check';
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

/** 设备鉴权 GET；失败不抛，返回统一的 error 结果。 */
export async function requestUpdateCheck(client, current, { fetchImpl } = {}) {
  if (!SEMVER.test(String(current))) return { status: 'error', error: 'unknown-version', message: '无法读取本机 App 版本，不能比较。请重新安装最新安装包。' };
  let token;
  try { token = await client.tokenStore.get(); } catch { token = null; }
  if (typeof token !== 'string' || !token) return { status: 'error', error: 'unbound', message: '尚未绑定设备，请重新绑定后再检查更新' };
  const doFetch = fetchImpl || ((url, init) => globalThis.fetch(url, init));
  let response;
  try {
    const url = new URL(UPDATE_CHECK_PATH, client.origin); url.searchParams.set('current', current);
    response = await doFetch(url.toString(), { method: 'GET', headers: { accept: 'application/json', 'x-console-request': '1', 'x-device-token': token } });
  } catch { return { status: 'error', error: 'unreachable', message: '无法连接控制台，请检查网络后重试' }; }
  let payload = {};
  try { payload = await response.json(); } catch { /* 非 JSON 走通用文案 */ }
  if (!response.ok) return { status: 'error', error: 'http', message: String(payload?.error || `检查失败（${response.status}），请重试`) };
  return payload && typeof payload === 'object' ? payload : { status: 'error', error: 'bad-response', message: '控制台返回内容无法解析，请重试' };
}

/** 接口结果 → 界面状态。App 的「下载并安装」只在有 https APK 地址和 sha256 地址时给出。 */
export function updateView(result, current) {
  if (!result || typeof result !== 'object') return { tone: 'err', badge: '检查失败', title: '检查更新失败，请重试。', retry: true };
  if (result.status === 'up-to-date') return { tone: 'ok', badge: '已是最新', title: `当前 v${current} 已是最新版本。` };
  if (result.status === 'no-release') return { tone: 'ok', badge: '无发布', title: `GitHub 上还没有 App 的正式 release（当前 v${current}）。` };
  if (result.status === 'update-available') {
    const apk = result.apk && /^https:\/\//.test(String(result.apk.url || '')) ? result.apk : null;
    const installable = Boolean(apk && /^https:\/\//.test(String(apk.sha256Url || '')));
    return {
      tone: 'new', badge: '有新版本',
      title: `发现新版本 ${result.tag}（当前 v${current}）。`,
      notes: result.notes || '', releaseUrl: result.releaseUrl, apk, installable,
      // 没有附件或缺 sha256：不给安装按钮，只给 release 页，原因如实写出。
      blocked: installable ? '' : (apk ? '这个 release 缺少 sha256 校验文件，无法安全安装，请到 release 页手动下载。' : '这个 release 还没有上传安装包，请稍后再试。'),
    };
  }
  return { tone: 'err', badge: '检查失败', title: result.message || '检查更新失败，请重试。', retry: true };
}

/** 原生插件桥：缺失（浏览器预览/旧壳）时返回 null，界面据此降级为只给 release 链接。 */
export function updateBridge(win = globalThis.window) {
  return win?.Capacitor?.Plugins?.AutoloopUpdate || null;
}

const MESSAGES = Object.freeze({
  UPDATE_BAD_URL: '下载地址不安全，已取消。',
  UPDATE_NO_SHA: '无法取得校验文件，已取消安装。',
  UPDATE_SHA_MISMATCH: '安装包校验失败（sha256 不一致），已删除下载文件，请重试。',
  UPDATE_DOWNLOAD_FAILED: '下载失败，请检查网络后重试。',
  UPDATE_NEED_PERMISSION: '需要允许「安装未知应用」。已为你打开系统设置，允许后回到这里再点一次。',
  UPDATE_NO_INSTALLER: '无法调起系统安装界面。',
});
export const updateMessage = code => MESSAGES[code] || '安装失败，请重试。';

/**
 * 下载并安装：校验、下载、核对 sha256、调起系统安装。
 * 结局：started（已调起系统安装界面，由用户点「安装」）/ need-permission / failed。
 */
export async function installUpdate(bridge, apk) {
  if (!bridge || typeof bridge.downloadAndInstall !== 'function') return { status: 'failed', message: '当前安装包不支持应用内安装，请到 release 页手动下载。' };
  try {
    const result = await bridge.downloadAndInstall({ url: apk.url, sha256Url: apk.sha256Url, name: apk.name });
    return result?.started ? { status: 'started' } : { status: 'failed', message: updateMessage('') };
  } catch (error) {
    const code = String(error?.code || error?.message || '');
    if (code === 'UPDATE_NEED_PERMISSION') return { status: 'need-permission', message: updateMessage(code) };
    return { status: 'failed', message: updateMessage(code) };
  }
}
