import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTag, compareVersions, evaluateReleases, checkForUpdate, readConsoleVersion, RELEASES_API } from '../src/update-check.mjs';

const release = (tag, extra = {}) => ({ tag_name: tag, html_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/${tag}`, body: `notes ${tag}`, draft: false, prerelease: false, assets: [], ...extra });
const apkAssets = version => [
  { name: `nomoto-v${version}.apk`, browser_download_url: `https://github.com/x/y/releases/download/app-v${version}/nomoto-v${version}.apk`, size: 5243120 },
  { name: `nomoto-v${version}.apk.sha256`, browser_download_url: `https://github.com/x/y/releases/download/app-v${version}/nomoto-v${version}.apk.sha256` },
];

test('tag 前缀：控制台只认 v<semver>，App 只认 app-v<semver>，互不串', () => {
  assert.equal(parseTag('v1.5.0', 'console'), '1.5.0');
  assert.equal(parseTag('app-v1.5.0', 'app'), '1.5.0');
  assert.equal(parseTag('app-v1.5.0', 'console'), null);
  assert.equal(parseTag('v1.5.0', 'app'), null);
  for (const bad of ['v1.5', 'v1.5.0-rc1', 'v01.5.0x', 'latest', '', null, undefined]) assert.equal(parseTag(bad, 'console'), null);
});

test('版本比较按数值而非字典序：1.10.0 > 1.9.0', () => {
  assert.equal(compareVersions('1.10.0', '1.9.0'), 1);
  assert.equal(compareVersions('1.5.0', '1.5.0'), 0);
  assert.equal(compareVersions('1.4.9', '1.5.0'), -1);
  assert.throws(() => compareVersions('1.5', '1.5.0'), TypeError);
});

test('控制台：忽略 app-v tag，取 v* 里 semver 最大者，落后则提示', () => {
  const releases = [release('app-v9.0.0'), release('v1.5.0'), release('v1.6.0'), release('v1.10.0'), release('v1.9.0')];
  const result = evaluateReleases({ releases, kind: 'console', current: '1.5.0' });
  assert.equal(result.status, 'update-available');
  assert.equal(result.latest, '1.10.0');
  assert.equal(result.tag, 'v1.10.0');
  assert.equal(result.apk, undefined);
});

test('已是最新 / 本地比远端新（本地开发版）都不提示更新', () => {
  assert.equal(evaluateReleases({ releases: [release('v1.5.0')], kind: 'console', current: '1.5.0' }).status, 'up-to-date');
  assert.equal(evaluateReleases({ releases: [release('v1.5.0')], kind: 'console', current: '1.6.0' }).status, 'up-to-date');
});

test('草稿与预发布被跳过；没有同类型 release 时如实报 no-release', () => {
  const releases = [release('v2.0.0', { draft: true }), release('v1.9.0', { prerelease: true }), release('app-v1.5.0')];
  assert.equal(evaluateReleases({ releases, kind: 'console', current: '1.5.0' }).status, 'no-release');
});

test('App：返回 APK 与 sha256 下载地址；只认 https 的 nomoto-*.apk 附件', () => {
  const releases = [release('v1.5.0'), release('app-v1.6.0', { assets: apkAssets('1.6.0') })];
  const result = evaluateReleases({ releases, kind: 'app', current: '1.5.0' });
  assert.equal(result.status, 'update-available');
  assert.equal(result.latest, '1.6.0');
  assert.equal(result.apk.name, 'nomoto-v1.6.0.apk');
  assert.match(result.apk.url, /^https:\/\//);
  assert.match(result.apk.sha256Url, /\.apk\.sha256$/);
  const noSha = evaluateReleases({ releases: [release('app-v1.6.0', { assets: [apkAssets('1.6.0')[0]] })], kind: 'app', current: '1.5.0' });
  assert.equal(noSha.apk.sha256Url, null);
  const http = evaluateReleases({ releases: [release('app-v1.6.0', { assets: [{ name: 'nomoto-x.apk', browser_download_url: 'http://evil/x.apk' }] })], kind: 'app', current: '1.5.0' });
  assert.equal(http.apk, null);
});

test('release 说明截断，不把长正文原样带给前端', () => {
  const body = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
  const result = evaluateReleases({ releases: [release('v1.6.0', { body })], kind: 'console', current: '1.5.0' });
  assert.equal(result.notes.split('\n').length, 6);
});

test('checkForUpdate：网络失败、限流、非 JSON 都给明确状态而不是抛错', async () => {
  const net = await checkForUpdate({ kind: 'console', current: '1.5.0', fetchImpl: async () => { throw new Error('ENOTFOUND'); } });
  assert.deepEqual([net.status, net.error], ['error', 'network']);
  const limited = await checkForUpdate({ kind: 'console', current: '1.5.0', fetchImpl: async () => ({ ok: false, status: 403 }) });
  assert.equal(limited.error, 'rate-limited');
  const server = await checkForUpdate({ kind: 'console', current: '1.5.0', fetchImpl: async () => ({ ok: false, status: 500 }) });
  assert.equal(server.error, 'http');
  const bad = await checkForUpdate({ kind: 'console', current: '1.5.0', fetchImpl: async () => ({ ok: true, json: async () => { throw new Error('x'); } }) });
  assert.equal(bad.error, 'bad-response');
});

test('checkForUpdate：只请求 GitHub releases 公开 API，不带授权头', async () => {
  let seen;
  const result = await checkForUpdate({ kind: 'console', current: '1.5.0', fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, json: async () => [release('v1.6.0')] }; } });
  assert.equal(seen.url, RELEASES_API);
  assert.equal(Object.keys(seen.init.headers).some(key => /authorization|cookie|token/i.test(key)), false);
  assert.equal(result.status, 'update-available');
});

test('控制台当前版本取自根 package.json', () => {
  assert.match(readConsoleVersion(), /^\d+\.\d+\.\d+$/);
  assert.equal(readConsoleVersion('/nonexistent/package.json'), null);
});

test('Mac 设备只读镜像：控制台/Hub 检查更新与浏览器接口结果一致（含 source），令牌无效 401，App 检查语义不变', async t => {
  const { mkdtempSync, rmSync, writeFileSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { close, fakeHub, json, listen } = await import('./helpers.mjs');
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mac-update-relay-')));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {}, totals: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const sessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const updateFetch = async url => (url === RELEASES_API
    ? { ok: true, status: 200, json: async () => [release('v99.0.0'), release('app-v99.0.0', { assets: apkAssets('99.0.0') })] }
    : { ok: false, status: 503, json: async () => ({}) });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, updateFetch }, sessions);
  const baseUrl = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac', platform: 'macOS' });
  const device = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': bound.deviceToken };
  const get = async (p, headers = { accept: 'application/json' }) => {
    const res = await fetch(`${baseUrl}${p}`, { headers });
    return { status: res.status, body: await res.json() };
  };

  for (const query of ['', '?source=oss', '?source=github']) {
    const browser = await get(`/api/update-check${query}`);
    const mac = await get(`/api/mobile/console-update-check${query}`, device);
    assert.equal(mac.status, 200);
    assert.deepEqual(mac.body, browser.body);
    assert.equal(mac.body.status, 'update-available');
    if (query) assert.equal(mac.body.preferredSource, query.slice(8));
  }
  const hubBrowser = await get('/api/hub-update-check');
  const hubMac = await get('/api/mobile/hub-update-check', device);
  assert.equal(hubMac.status, 200);
  assert.deepEqual(hubMac.body, hubBrowser.body);

  for (const p of ['/api/mobile/console-update-check', '/api/mobile/hub-update-check']) {
    assert.equal((await get(p, { ...device, 'x-device-token': 'invalid' })).status, 401);
    assert.equal((await fetch(`${baseUrl}${p}`, { method: 'POST', headers: { ...device, 'content-type': 'application/json', origin: baseUrl }, body: '{}' })).status === 200, false);
  }
  const app = await get('/api/mobile/update-check', device);
  assert.equal(app.status, 400, 'App 检查仍要求 current=x.y.z');
  const appOk = await get('/api/mobile/update-check?current=1.0.0', device);
  assert.equal(appOk.status, 200);
  assert.equal(appOk.body.kind, 'app');
});

test('HarmonyOS NEXT：harmony-v tag 隔离、pickHarmonyAsset 匹配 .hap/.app 与同名 .sha256', async () => {
  const { TAG_PREFIX, pickHarmonyAsset, normalizeCatalogReleases } = await import('../src/update-check.mjs');
  assert.equal(TAG_PREFIX.harmony, 'harmony-v');
  assert.equal(parseTag('harmony-v2.3.2', 'harmony'), '2.3.2');
  assert.equal(parseTag('app-v2.3.2', 'harmony'), null);
  assert.equal(parseTag('harmony-v2.3.2', 'app'), null);
  assert.equal(parseTag('harmony-v2.3.2', 'console'), null);

  const hapRelease = release('harmony-v2.4.0', {
    assets: [
      { name: 'nomoto-v2.4.0.apk', browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/harmony-v2.4.0/nomoto-v2.4.0.apk' },
      { name: 'nomoto-harmony-2.4.0-arm64.hap', browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/harmony-v2.4.0/nomoto-harmony-2.4.0-arm64.hap', size: 8123456 },
      { name: 'nomoto-harmony-2.4.0-arm64.hap.sha256', browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/harmony-v2.4.0/nomoto-harmony-2.4.0-arm64.hap.sha256' },
    ],
  });
  const pickedHap = pickHarmonyAsset(hapRelease, '2.4.0');
  assert.equal(pickedHap.name, 'nomoto-harmony-2.4.0-arm64.hap');
  assert.match(pickedHap.sha256Url, /nomoto-harmony-2\.4\.0-arm64\.hap\.sha256$/);

  const appPackRelease = release('harmony-v2.5.0', {
    assets: [
      { name: 'NoMoTo-Harmony-2.5.0.app', browser_download_url: 'https://nomoto.socialmore.net/releases/harmony-v2.5.0/NoMoTo-Harmony-2.5.0.app', size: 9000000 },
      { name: 'NoMoTo-Harmony-2.5.0.app.sha256', browser_download_url: 'https://nomoto.socialmore.net/releases/harmony-v2.5.0/NoMoTo-Harmony-2.5.0.app.sha256' },
    ],
  });
  const evaluated = evaluateReleases({ releases: [release('app-v9.9.9', { assets: apkAssets('9.9.9') }), hapRelease, appPackRelease], kind: 'harmony', current: '2.3.1' });
  assert.equal(evaluated.status, 'update-available');
  assert.equal(evaluated.latest, '2.5.0');
  assert.equal(evaluated.apk, undefined, '绝不误返回安卓 APK');
  assert.equal(evaluated.hap.name, 'NoMoTo-Harmony-2.5.0.app');

  const catalogNormalized = normalizeCatalogReleases({
    releases: [{ tag: 'harmony-v2.4.0', assets: [{ name: 'nomoto-harmony-2.4.0-arm64.hap', sha256: 'c'.repeat(64) }] }],
  });
  assert.equal(catalogNormalized.length, 1);
  assert.equal(catalogNormalized[0].tag_name, 'harmony-v2.4.0');
});

test('/api/mobile/update-check?kind=harmony 在双源尚无公开 harmony-v* Release 时优雅返回 HTTP 200 内部分发 no-release，且不破坏默认 APK 检查', async t => {
  const { mkdtempSync, rmSync, writeFileSync, realpathSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = (await import('node:path')).default;
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { OSS_CATALOG_URL } = await import('../src/update-check.mjs');
  const { close, fakeHub, json, listen } = await import('./helpers.mjs');

  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'harmony-update-')));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {}, totals: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const sessions = { async list() { return []; }, async listArchived() { return []; }, dispose() {} };
  const updateFetch = async url => {
    if (url === OSS_CATALOG_URL) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          releases: [
            { tag: 'v2.3.1', assets: [] },
            { tag: 'app-v2.3.1', assets: [{ name: 'nomoto-v2.3.1.apk', sha256: 'd'.repeat(64) }] },
          ],
        }),
      };
    }
    if (url === RELEASES_API) {
      return { ok: true, status: 200, json: async () => [release('v2.3.1'), release('app-v2.3.1', { assets: apkAssets('2.3.1') })] };
    }
    return { ok: false, status: 404, text: async () => '', json: async () => ({}) };
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, updateFetch }, sessions);
  const baseUrl = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });

  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Pura X Max', platform: 'HarmonyOS NEXT' });
  const headers = { accept: 'application/json', 'x-console-request': '1', 'x-device-token': bound.deviceToken };

  const hmRes = await fetch(`${baseUrl}/api/mobile/update-check?kind=harmony&current=2.3.1`, { headers });
  assert.equal(hmRes.status, 200);
  assert.deepEqual(await hmRes.json(), {
    ok: true,
    kind: 'harmony',
    status: 'no-release',
    channel: 'internal',
    currentVersion: '2.3.1',
    hasUpdate: false,
    message: '当前为个人内部分发构建',
  });

  // 未传 current 时亦回退控制台当前版本并返回同一结构
  const hmNoVer = await fetch(`${baseUrl}/api/mobile/update-check?kind=harmony`, { headers });
  assert.equal(hmNoVer.status, 200);
  const hmNoVerBody = await hmNoVer.json();
  assert.equal(hmNoVerBody.status, 'no-release');
  assert.equal(hmNoVerBody.channel, 'internal');
  assert.equal(hmNoVerBody.currentVersion, readConsoleVersion());

  // 默认不带 kind 仍走安卓 APK 更新检查
  const apkRes = await fetch(`${baseUrl}/api/mobile/update-check?current=2.0.0`, { headers });
  assert.equal(apkRes.status, 200);
  const apkBody = await apkRes.json();
  assert.equal(apkBody.kind, 'app');
  assert.equal(apkBody.status, 'update-available');
});
