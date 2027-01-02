import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { readAppVersion, requestUpdateCheck, updateView, updateBridge, installUpdate, updateMessage, UPDATE_CHECK_PATH } from '../mobile/app/www/update.mjs';
import { AGENTS_OPTION_TEXT, requestProjectCreate } from '../mobile/app/www/pages/sessions.mjs';

const client = { origin: 'https://console.example', tokenStore: { get: async () => 'tok' } };
const okJson = body => ({ ok: true, status: 200, json: async () => body });

test('update view translates local states and retains server messages', () => {
  const translate = (key, ...args) => `translated:${key}:${args.join('|')}`;
  assert.match(updateView({ status: 'up-to-date', source: 'github' }, '1.2.3', translate).title, /^translated:/);
  assert.match(updateView({ status: 'up-to-date', source: 'github' }, '1.2.3', translate).title, /github\.com\/halfmoon82\/nomoto/);
  assert.match(updateView({ status: 'error', error: 'unreachable', message: '无法连接控制台，请检查网络后重试' }, '1.2.3', translate).title, /^translated:/);
  assert.equal(updateView({ status: 'error', error: 'http', message: '用户原始错误' }, '1.2.3', translate).title, '用户原始错误');
});

test('server bad-response is not mistaken for a local parse error', async () => {
  const message = 'GitHub 返回内容无法解析，请稍后重试。';
  const result = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => okJson({ status: 'error', error: 'bad-response', message }) });
  assert.equal(updateView(result, '1.5.0', key => `translated:${key}`).title, message);
  const invalid = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => okJson(null) });
  assert.equal(updateView(invalid, '1.5.0', key => `translated:${key}`).title, 'translated:控制台返回内容无法解析，请重试');
});

test('HTTP fallback is translated while server error text is preserved', async () => {
  const html = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => ({ ok: false, status: 502, json: async () => { throw new Error('invalid JSON'); } }) });
  const translate = (key, ...args) => key === '检查失败（{0}），请重试' ? `Check failed (${args[0]}), please retry` : key;
  assert.equal(updateView(html, '1.5.0', translate).title, 'Check failed (502), please retry');
  const server = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => ({ ok: false, status: 502, json: async () => ({ error: '上游原文' }) }) });
  assert.equal(updateView(server, '1.5.0', translate).title, '上游原文');
});

test('版本读取：只接受严格 x.y.z，读不到返回 null 而不是猜', async () => {
  assert.equal(await readAppVersion(async () => okJson({ version: '1.5.0' })), '1.5.0');
  for (const body of [{ version: '1.5' }, { version: 'abc' }, {}, null]) assert.equal(await readAppVersion(async () => okJson(body)), null);
  assert.equal(await readAppVersion(async () => ({ ok: false, status: 404 })), null);
  assert.equal(await readAppVersion(async () => { throw new Error('x'); }), null);
});

test('检查更新：走设备鉴权 GET，带版本参数与设备令牌，不泄露其他信息', async () => {
  let seen;
  const result = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async (url, init) => { seen = { url, init }; return okJson({ status: 'up-to-date', current: '1.5.0' }); } });
  assert.equal(result.status, 'up-to-date');
  const url = new URL(seen.url);
  assert.equal(url.origin + url.pathname, `https://console.example${UPDATE_CHECK_PATH}`);
  assert.equal(url.searchParams.get('current'), '1.5.0');
  assert.equal(seen.init.method, 'GET');
  assert.equal(seen.init.headers['x-device-token'], 'tok');
  assert.equal(seen.init.headers['x-console-request'], '1');
});

test('检查更新：版本未知/未绑定/不可达/服务端错误都如实报错，不发多余请求', async () => {
  const never = async () => { throw new Error('不应发请求'); };
  assert.equal((await requestUpdateCheck(client, null, { fetchImpl: never })).error, 'unknown-version');
  assert.equal((await requestUpdateCheck({ ...client, tokenStore: { get: async () => '' } }, '1.5.0', { fetchImpl: never })).error, 'unbound');
  assert.equal((await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => { throw new Error('offline'); } })).error, 'unreachable');
  const http = await requestUpdateCheck(client, '1.5.0', { fetchImpl: async () => ({ ok: false, status: 400, json: async () => ({ error: '版本不合法' }) }) });
  assert.deepEqual([http.status, http.message], ['error', '版本不合法']);
});

test('视图状态：有 APK 与 sha256 才可安装；缺 sha256 或缺附件如实说明原因', () => {
  const apk = { name: 'nomoto-v1.6.0.apk', url: 'https://github.com/x/y/a.apk', sha256Url: 'https://github.com/x/y/a.apk.sha256' };
  const base = { status: 'update-available', tag: 'app-v1.6.0', releaseUrl: 'https://github.com/x/y/releases/tag/app-v1.6.0', notes: 'n' };
  const ok = updateView({ ...base, apk }, '1.5.0');
  assert.deepEqual([ok.tone, ok.installable, ok.blocked], ['new', true, '']);
  const noSha = updateView({ ...base, apk: { ...apk, sha256Url: null } }, '1.5.0');
  assert.equal(noSha.installable, false);
  assert.match(noSha.blocked, /缺少 sha256/);
  const noApk = updateView({ ...base, apk: null }, '1.5.0');
  assert.equal(noApk.installable, false);
  assert.match(noApk.blocked, /还没有上传安装包/);
  const http = updateView({ ...base, apk: { ...apk, url: 'http://github.com/a.apk' } }, '1.5.0');
  assert.equal(http.installable, false, 'http 地址不可安装');
  assert.equal(updateView({ status: 'up-to-date' }, '1.5.0').tone, 'ok');
  assert.equal(updateView({ status: 'error', message: 'm' }, '1.5.0').retry, true);
});

test('安装：成功只表示已调起系统安装界面；权限与失败原因对应具体文案', async () => {
  const apk = { name: 'nomoto-v1.6.0.apk', url: 'https://github.com/a', sha256Url: 'https://github.com/b' };
  assert.deepEqual(await installUpdate({ downloadAndInstall: async () => ({ started: true }) }, apk), { status: 'started' });
  const perm = await installUpdate({ downloadAndInstall: async () => { throw Object.assign(new Error('x'), { code: 'UPDATE_NEED_PERMISSION' }); } }, apk);
  assert.equal(perm.status, 'need-permission');
  assert.match(perm.message, /安装未知应用/);
  const bad = await installUpdate({ downloadAndInstall: async () => { throw Object.assign(new Error('x'), { code: 'UPDATE_SHA_MISMATCH' }); } }, apk);
  assert.match(bad.message, /sha256 不一致.*已删除/);
  assert.match((await installUpdate(null, apk)).message, /不支持应用内安装/);
  assert.match(updateMessage('UNKNOWN'), /安装失败/);
});

test('原生桥缺失（浏览器/旧壳）返回 null，界面降级为只给 release 链接', () => {
  assert.equal(updateBridge({}), null);
  assert.equal(updateBridge({ Capacitor: { Plugins: {} } }), null);
  const bridge = { downloadAndInstall() {} };
  assert.equal(updateBridge({ Capacitor: { Plugins: { AutoloopUpdate: bridge } } }), bridge);
});

test('新建项目请求：不勾选时与旧请求逐字一致；勾选才带 agentsMd，子选项依赖父选项', async () => {
  const bodies = [];
  const fetchImpl = async (url, init) => { bodies.push(JSON.parse(init.body)); return okJson({ project: { name: 'a', path: '/p/a' } }); };
  await requestProjectCreate(client, { name: 'my-app' }, { fetchImpl });
  await requestProjectCreate(client, { name: 'my-app', directDeploy: true }, { fetchImpl });
  await requestProjectCreate(client, { name: 'my-app', agentsMd: true }, { fetchImpl });
  await requestProjectCreate(client, { name: 'my-app', agentsMd: true, directDeploy: true }, { fetchImpl });
  await requestProjectCreate(client, { name: 'my-app', retryRemote: true, agentsMd: true }, { fetchImpl });
  assert.deepEqual(bodies, [
    { name: 'my-app' },
    { name: 'my-app' },
    { name: 'my-app', agentsMd: true, directDeploy: false },
    { name: 'my-app', agentsMd: true, directDeploy: true },
    { name: 'my-app', retryRemote: true },
  ]);
});

test('AGENTS.md 选项文案：App 与网页 public/index.html 逐字一致', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(html.includes(AGENTS_OPTION_TEXT.label));
  assert.ok(html.includes(AGENTS_OPTION_TEXT.hint));
  assert.ok(html.includes(AGENTS_OPTION_TEXT.deployLabel));
  const web = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  assert.ok(web.includes(AGENTS_OPTION_TEXT.deployOff));
  assert.ok(web.includes(AGENTS_OPTION_TEXT.deployOn));
});

test('原生更新：清单声明安装权限与受限 FileProvider，插件已注册，包内版本文件写入受校验', () => {
  const manifest = readFileSync(new URL('../mobile/app/native/manifest-additions.xml', import.meta.url), 'utf8');
  assert.match(manifest, /REQUEST_INSTALL_PACKAGES/);
  assert.match(manifest, /\$\{applicationId\}\.updatefiles/);
  assert.match(manifest, /android:exported="false"/);
  assert.match(manifest, /android:grantUriPermissions="true"/);
  assert.match(readFileSync(new URL('../mobile/app/native/res/xml/update_file_paths.xml', import.meta.url), 'utf8'), /<cache-path name="updates" path="updates\/" \/>/);
  assert.match(readFileSync(new URL('../mobile/app/native/java/cool/autoloop/console/MainActivity.java', import.meta.url), 'utf8'), /registerPlugin\(AutoloopUpdate\.class\)/);
  const build = readFileSync(new URL('../mobile/app/build-apk.mjs', import.meta.url), 'utf8');
  assert.match(build, /app-version\.json/);
  // App 独立发布，版本声明与官网下载入口相互核验。
  const appVersion = JSON.parse(readFileSync(new URL('../mobile/app/package.json', import.meta.url), 'utf8')).version;
  assert.match(appVersion, /^\d+\.\d+\.\d+$/);
  const landing = readFileSync(new URL('../scripts/lib/nomoto-site/index.html', import.meta.url), 'utf8');
  const appTag = landing.match(/releases\/tag\/app-v(\d+\.\d+\.\d+)"/)?.[1];
  assert.equal(appTag, appVersion);
});
