import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDeviceStore } from '../src/device-auth.mjs';
import { HUB_RELEASES_API } from '../src/hub-update-check.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { parseTag, compareVersions, evaluateReleases, checkForUpdate, readConsoleVersion, RELEASES_API, OSS_CATALOG_URL } from '../src/update-check.mjs';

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

test('设备令牌只读路由：/api/mobile/console-update-check 与 /api/mobile/hub-update-check 与浏览器接口一致（含 source 透传、无令牌外发与 401/只读守卫）', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-mobile-upd-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const appDir = path.join(root, 'app');
  mkdirSync(appDir, { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: appDir, stdio: 'ignore' });
  git('init');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.test');
  writeFileSync(path.join(appDir, 'file'), 'a');
  git('add', 'file');
  git('commit', '-m', 'init');
  git('tag', 'v1.2.0');
  git('remote', 'add', 'origin', 'https://github.com/KKKKhazix/agent-autoloop.git');

  const fakeHub = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ runs: [], cards: [], lines: [], spending: {}, totals: {} }));
  });
  await new Promise(resolve => fakeHub.listen(0, '127.0.0.1', resolve));
  const hubUrl = `http://127.0.0.1:${fakeHub.address().port}`;

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = deviceAuth.createBinding();
  const bound = deviceAuth.bindDevice({ token: binding.token, name: 'MacBook', platform: 'macOS' });

  const outboundCalls = [];
  const updateFetch = async (url, init = {}) => {
    outboundCalls.push({ url, headers: { ...(init.headers || {}) } });
    if (url === OSS_CATALOG_URL) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          schema: 1,
          releases: [
            { tag: 'v9.9.0', version: '9.9.0', notes: '新增：OSS 控制台更新', assets: [] },
            { tag: 'app-v9.9.1', version: '9.9.1', notes: 'App 更新', assets: [] },
          ],
        }),
      };
    }
    if (url === RELEASES_API) {
      return {
        ok: true,
        status: 200,
        json: async () => [release('v9.9.0', { body: '新增：GitHub 控制台更新' })],
      };
    }
    if (url === HUB_RELEASES_API) {
      return {
        ok: true,
        status: 200,
        json: async () => [{ tag_name: 'v1.3.0', draft: false, prerelease: false, body: '新增：Hub 上游更新' }],
      };
    }
    throw new Error(`unexpected updateFetch ${url}`);
  };

  const server = createConsoleServer({
    hubUrl,
    ownerKey: 'secret-owner-key',
    host: '127.0.0.1',
    root,
    rulesFile,
    deviceAuth,
    updateFetch,
  }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await new Promise(resolve => fakeHub.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });

  const mobileHeaders = {
    accept: 'application/json',
    'x-console-request': '1',
    'x-device-token': bound.deviceToken,
    'cf-ipcountry': 'CN',
  };

  // 1) 控制台检查更新（默认 OSS / 显式 github / 显式 oss）：与浏览器 /api/update-check 完全一致
  for (const query of ['', '?source=github', '?source=oss']) {
    const webRes = await fetch(`${baseUrl}/api/update-check${query}`, { headers: { 'cf-ipcountry': 'CN' } });
    const mobRes = await fetch(`${baseUrl}/api/mobile/console-update-check${query}`, { headers: mobileHeaders });
    assert.equal(webRes.status, 200);
    assert.equal(mobRes.status, 200, `GET /api/mobile/console-update-check${query} 应返回 200`);
    const webBody = await webRes.json();
    const mobBody = await mobRes.json();
    assert.deepEqual(mobBody, webBody);
    assert.equal(mobBody.status, 'update-available');
    assert.equal(mobBody.tag, 'v9.9.0');
    assert.equal(mobBody.source, query === '?source=github' ? 'github' : 'oss');
  }

  // 2) Hub 检查更新：与浏览器 /api/hub-update-check 完全一致
  const webHubRes = await fetch(`${baseUrl}/api/hub-update-check`);
  const mobHubRes = await fetch(`${baseUrl}/api/mobile/hub-update-check`, { headers: mobileHeaders });
  assert.equal(webHubRes.status, 200);
  assert.equal(mobHubRes.status, 200, 'GET /api/mobile/hub-update-check 应返回 200');
  const webHubBody = await webHubRes.json();
  const mobHubBody = await mobHubRes.json();
  assert.deepEqual(mobHubBody, webHubBody);
  assert.equal(mobHubBody.status, 'update-available');
  assert.equal(mobHubBody.current, '1.2.0');
  assert.equal(mobHubBody.tag, 'v1.3.0');

  // 3) 任何外发请求不得携带设备令牌或授权头
  assert.ok(outboundCalls.length >= 4);
  for (const call of outboundCalls) {
    const headerKeys = Object.keys(call.headers).map(k => k.toLowerCase());
    assert.equal(headerKeys.some(k => /authorization|cookie|token/.test(k)), false, `外发请求不得带令牌头: ${call.url}`);
    assert.equal(JSON.stringify(call.headers).includes(bound.deviceToken), false);
    assert.equal(JSON.stringify(call.headers).includes('secret-owner-key'), false);
  }

  // 4) 缺少或无效设备令牌返回 401；非 GET 返回 404（只读，不扩大写权限）
  for (const route of ['/api/mobile/console-update-check', '/api/mobile/hub-update-check']) {
    assert.equal((await fetch(`${baseUrl}${route}`)).status, 401);
    assert.equal((await fetch(`${baseUrl}${route}`, { headers: { 'x-device-token': 'invalid-token' } })).status, 401);
    const postRes = await fetch(`${baseUrl}${route}`, {
      method: 'POST',
      headers: { ...mobileHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(postRes.status, 404, `POST ${route} 必须保持只读拒绝`);
  }
});
