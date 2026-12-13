// macOS 桌面客户端（desktop-v*）双源 <=1.5s 探活、流式 DMG 下载与 SHA-256 校验、严格 CSP 与菜单/IPC 隔离测试
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBindingStore } from '../src/binding-store.mjs';
import {
  DESKTOP_OSS_CATALOG_URL,
  DESKTOP_RELEASES_API,
  checkDesktopUpdate,
  createDesktopApp,
  downloadAndVerifyDesktopDmg,
  isAllowedDesktopUpdateUrl,
  isSafeDmgName,
  readDesktopVersion,
} from '../src/main.mjs';
import { createPreloadApi } from '../src/preload.mjs';
import { createShellController } from '../src/shell.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = path.resolve(__dirname, '..');
const sha256Hex = buf => createHash('sha256').update(buf).digest('hex');

function makeTempDir(prefix = 'nomoto-desktop-upd-') {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function createFakeSafeStorage() {
  return {
    isEncryptionAvailable: () => true,
    encryptString: text => Buffer.from(`enc:${Buffer.from(String(text), 'utf8').toString('base64')}`, 'utf8'),
    decryptString: buf => Buffer.from(String(buf).slice(4), 'base64').toString('utf8'),
  };
}

const DMG_CONTENT = Buffer.from('fake-apple-silicon-dmg-payload-v2.1.0');
const DMG_SHA = sha256Hex(DMG_CONTENT);

function sampleDesktopCatalog(version = '2.1.0') {
  return {
    schema: 1,
    releases: [
      { tag: 'v9.9.9', version: '9.9.9', notes: 'console tag should be ignored', assets: [] },
      { tag: 'app-v9.9.9', version: '9.9.9', notes: 'app tag should be ignored', assets: [] },
      {
        tag: `desktop-v${version}`,
        version,
        notes: '新增：多控制台管理页与菜单检查桌面端更新\n修复：OSS 超时回退 GitHub',
        releaseUrl: `https://github.com/halfmoon82/nomoto/releases/tag/desktop-v${version}`,
        assets: [
          {
            name: `NoMoTo-${version}-arm64.dmg`,
            ossUrl: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-${version}-arm64.dmg`,
            ossSha256Url: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-${version}-arm64.dmg.sha256`,
            githubUrl: `https://github.com/halfmoon82/nomoto/releases/download/desktop-v${version}/NoMoTo-${version}-arm64.dmg`,
            githubSha256Url: `https://github.com/halfmoon82/nomoto/releases/download/desktop-v${version}/NoMoTo-${version}-arm64.dmg.sha256`,
            sha256: DMG_SHA,
            size: DMG_CONTENT.length,
          },
        ],
      },
    ],
  };
}

function sampleDesktopGithubReleases() {
  return [
    { tag_name: 'v9.9.9', draft: false, prerelease: false, body: 'console', assets: [] },
    {
      tag_name: 'desktop-v2.1.0',
      html_url: 'https://github.com/halfmoon82/nomoto/releases/tag/desktop-v2.1.0',
      body: '新增：多控制台管理页与菜单检查桌面端更新\n修复：OSS 超时回退 GitHub',
      draft: false,
      prerelease: false,
      assets: [
        {
          name: 'NoMoTo-2.1.0-arm64.dmg',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
          size: DMG_CONTENT.length,
        },
        {
          name: 'NoMoTo-2.1.0-arm64.dmg.sha256',
          browser_download_url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256',
          size: 96,
        },
      ],
    },
  ];
}

test('桌面端版本与安全白名单：严格匹配 desktop-v*、保持 shell.html connect-src \'none\'、拒绝伪造后缀域名', () => {
  assert.match(readDesktopVersion(), /^\d+\.\d+\.\d+$/);
  assert.equal(isSafeDmgName('NoMoTo-2.1.0-arm64.dmg'), true);
  assert.equal(isSafeDmgName('NoMoTo-macOS-arm64.dmg'), true);
  for (const badName of ['', '../NoMoTo-2.1.0.dmg', 'NoMoTo-2.1.0.dmg.pkg', 'a/NoMoTo.dmg', 'evil.dmg']) {
    assert.equal(isSafeDmgName(badName), false, badName);
  }

  assert.equal(isAllowedDesktopUpdateUrl('https://nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg'), true);
  assert.equal(isAllowedDesktopUpdateUrl('https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg'), true);
  for (const badUrl of [
    'http://nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
    'https://nomoto.socialmore.net.evil.com/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
    'https://evil-nomoto.socialmore.net/releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
    'https://github.com.evil.com/x.dmg',
    'https://nomoto.socialmore.net@evil.com/x.dmg',
    'https://nomoto.socialmore.net/../NoMoTo-2.1.0-arm64.dmg',
    'https://nomoto.socialmore.net/releases/%2e%2e/NoMoTo-2.1.0-arm64.dmg',
  ]) {
    assert.equal(isAllowedDesktopUpdateUrl(badUrl), false, badUrl);
  }

  const shellHtml = readFileSync(path.join(DESKTOP_ROOT, 'src/shell.html'), 'utf8');
  assert.match(shellHtml, /connect-src 'none'/);
  assert.match(shellHtml, /id="view-bind-multi"/);
  assert.match(shellHtml, /id="desktop-update-panel"/);
  assert.match(shellHtml, /检查桌面端更新/);
});

test('桌面主进程 <=1.5s 双源探活：国内命中 OSS、超时自动回退 GitHub、支持手动切源', async () => {
  const ossRes = await checkDesktopUpdate({
    current: '2.0.0',
    fetchImpl: async url => {
      if (url === DESKTOP_OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleDesktopCatalog() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(ossRes.status, 'update-available');
  assert.equal(ossRes.tag, 'desktop-v2.1.0');
  assert.equal(ossRes.source, 'oss');
  assert.equal(ossRes.fallbackUsed, false);
  assert.equal(ossRes.dmg.name, 'NoMoTo-2.1.0-arm64.dmg');

  // OSS 超时 -> 自动回退 GitHub
  const fallbackRes = await checkDesktopUpdate({
    current: '2.0.0',
    probeTimeoutMs: 50,
    fetchImpl: async (url, init) => {
      if (url === DESKTOP_OSS_CATALOG_URL) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        });
      }
      if (url === DESKTOP_RELEASES_API) return { ok: true, status: 200, json: async () => sampleDesktopGithubReleases() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.equal(fallbackRes.status, 'update-available');
  assert.equal(fallbackRes.source, 'github');
  assert.equal(fallbackRes.fallbackUsed, true);

  // GitHub 作为首选源挂起超时 -> 同样在 probeTimeoutMs 预算内中断并自动回退 OSS
  const ghHangStarted = Date.now();
  const ghHangFallback = await checkDesktopUpdate({
    current: '2.0.0',
    country: 'US',
    probeTimeoutMs: 50,
    fetchImpl: async (url, init) => {
      if (url.startsWith('https://api.github.com/')) {
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('timeout')), { once: true });
        });
      }
      if (url === DESKTOP_OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleDesktopCatalog() };
      throw new Error(`unexpected ${url}`);
    },
  });
  assert.ok(Date.now() - ghHangStarted < 1200);
  assert.equal(ghHangFallback.source, 'oss');
  assert.equal(ghHangFallback.fallbackUsed, true);

  // 手动指定 GitHub 源：sourceUrl 使用当前可解析的旧名（更名后 GitHub 自动重定向）
  const manualGh = await checkDesktopUpdate({
    current: '2.0.0',
    source: 'github',
    fetchImpl: async url => {
      assert.equal(url, DESKTOP_RELEASES_API);
      return { ok: true, status: 200, json: async () => sampleDesktopGithubReleases() };
    },
  });
  assert.equal(manualGh.source, 'github');
  assert.equal(manualGh.sourceUrl, 'https://github.com/halfmoon82/multiagent-autoloop');
  assert.equal(manualGh.fallbackUsed, false);

  // 清单未显式提供 githubUrl/releaseUrl 时，桌面端合成的回退地址使用可解析旧名防更名前 404
  const minimalOss = await checkDesktopUpdate({
    current: '2.0.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        schema: 1,
        releases: [{
          tag: 'desktop-v2.1.0',
          notes: 'minimal',
          assets: [{ name: 'NoMoTo-2.1.0-arm64.dmg', path: 'releases/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg', sha256: DMG_SHA }],
        }],
      }),
    }),
  });
  assert.equal(minimalOss.releaseUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/desktop-v2.1.0');
  assert.equal(minimalOss.dmg.githubUrl, 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg');
  assert.equal(minimalOss.dmg.githubSha256Url, 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256');
});

test('流式 DMG 下载与 .dmg.sha256 校验：首选失败回退备用源、SHA-256 不符或超 300MB 或非白名单域名一律阻断并清零半成品', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const checkRes = await checkDesktopUpdate({
    current: '2.0.0',
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => sampleDesktopCatalog() }),
  });

  // 1) 首选 OSS 下载连接失败 -> 自动回退 GitHub 下载并通过 SHA-256 校验落盘
  const okDir = path.join(dir, 'ok');
  const verified = await downloadAndVerifyDesktopDmg({
    dmg: checkRes.dmg,
    destDir: okDir,
    fetchImpl: async url => {
      if (url.startsWith('https://nomoto.socialmore.net/')) throw new Error('ECONNRESET');
      if (url.endsWith('.sha256')) {
        return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-2.1.0-arm64.dmg\n` };
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/github-production-release-asset/NoMoTo-2.1.0-arm64.dmg',
        body: (async function* () {
          yield DMG_CONTENT.subarray(0, 12);
          yield DMG_CONTENT.subarray(12);
        })(),
      };
    },
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.source, 'github');
  assert.equal(verified.sha256, DMG_SHA);
  assert.equal(existsSync(verified.dmgPath), true);
  assert.deepEqual(readFileSync(verified.dmgPath), DMG_CONTENT);

  // 2) SHA-256 不符 -> 立即阻断并删除临时文件，绝不落盘坏 DMG
  const badShaDir = path.join(dir, 'bad-sha');
  await assert.rejects(
    () => downloadAndVerifyDesktopDmg({
      dmg: checkRes.dmg,
      destDir: badShaDir,
      fetchImpl: async url => {
        if (url.endsWith('.sha256')) return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-2.1.0-arm64.dmg\n` };
        return { ok: true, status: 200, url, body: (async function* () { yield Buffer.from('tampered-bytes'); })() };
      },
    }),
    error => error.code === 'DMG_SHA_MISMATCH',
  );
  assert.equal(existsSync(path.join(badShaDir, 'NoMoTo-2.1.0-arm64.dmg')), false);

  // 3) 超过体积上限 -> 流式中断并清理
  const bigDir = path.join(dir, 'oversize');
  await assert.rejects(
    () => downloadAndVerifyDesktopDmg({
      dmg: checkRes.dmg,
      destDir: bigDir,
      maxBytes: 10,
      fetchImpl: async url => {
        if (url.endsWith('.sha256')) return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-2.1.0-arm64.dmg\n` };
        return { ok: true, status: 200, url, body: (async function* () { yield DMG_CONTENT; })() };
      },
    }),
    error => error.code === 'DMG_TOO_LARGE',
  );
  assert.equal(existsSync(path.join(bigDir, 'NoMoTo-2.1.0-arm64.dmg')), false);

  // 4) 非白名单伪造后缀域名 -> 直接拒绝（DMG_BAD_URL）
  await assert.rejects(
    () => downloadAndVerifyDesktopDmg({
      dmg: {
        name: 'NoMoTo-2.1.0-arm64.dmg',
        url: 'https://nomoto.socialmore.net.evil.com/NoMoTo-2.1.0-arm64.dmg',
        sha256Url: 'https://nomoto.socialmore.net.evil.com/NoMoTo-2.1.0-arm64.dmg.sha256',
      },
      destDir: path.join(dir, 'bad-url'),
      fetchImpl: async () => { throw new Error('不应发起网络请求'); },
    }),
    error => error.code === 'DMG_BAD_URL',
  );

  // 5) 302 重定向到非白名单域名 -> 跟随前即拒绝（绝不向恶意重定向主机发请求）
  const redirectSeen = [];
  await assert.rejects(
    () => downloadAndVerifyDesktopDmg({
      dmg: {
        name: 'NoMoTo-2.1.0-arm64.dmg',
        url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg',
        sha256Url: 'https://github.com/halfmoon82/nomoto/releases/download/desktop-v2.1.0/NoMoTo-2.1.0-arm64.dmg.sha256',
      },
      destDir: path.join(dir, 'bad-redirect'),
      fetchImpl: async url => {
        redirectSeen.push(url);
        if (url.endsWith('.sha256')) return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-2.1.0-arm64.dmg\n` };
        return {
          ok: false,
          status: 302,
          url,
          headers: new Map([['location', 'https://objects.githubusercontent.com.evil.com/NoMoTo-2.1.0-arm64.dmg']]),
        };
      },
    }),
    error => error.code === 'DMG_BAD_URL',
  );
  assert.deepEqual(redirectSeen.map(u => new URL(u).hostname), ['github.com', 'github.com']);

  // 6) 路径中含 nomoto.socialmore.net 子串的 GitHub 下载地址在未显式传 source 时按 URL hostname 精确归属 github，且兼容 >700 字节 GitHub JWT 重定向与多行 SHA256SUMS
  const hostCheckDir = path.join(dir, 'host-exact');
  const longRedirectUrl = `https://objects.githubusercontent.com/github-production-release-asset-2e65be/998877/NoMoTo-2.1.0-arm64.dmg?jwt=${'eyJhbGciOiJFUzI1NiJ9.'.repeat(42)}sig..token`;
  assert.equal(isAllowedDesktopUpdateUrl(longRedirectUrl, { allowRedirectHosts: true }), true);
  const ghSubstr = await downloadAndVerifyDesktopDmg({
    dmg: {
      name: 'NoMoTo-2.1.0-arm64.dmg',
      sources: [{
        url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v2.1.0/nomoto.socialmore.net-NoMoTo-2.1.0-arm64.dmg',
        sha256Url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v2.1.0/nomoto.socialmore.net-NoMoTo-2.1.0-arm64.dmg.sha256',
      }],
    },
    destDir: hostCheckDir,
    fetchImpl: async url => {
      if (url.endsWith('.sha256')) {
        return {
          ok: true,
          status: 200,
          url,
          text: async () => `${'0'.repeat(64)}  other-file.zip\n${DMG_SHA}  NoMoTo-2.1.0-arm64.dmg\n`,
        };
      }
      if (url.startsWith('https://github.com/')) {
        return { ok: false, status: 302, url, headers: new Map([['location', longRedirectUrl]]) };
      }
      return { ok: true, status: 200, url, body: (async function* () { yield DMG_CONTENT; })() };
    },
  });
  assert.equal(ghSubstr.source, 'github');
});

test('现网尚无 desktop-v* 发布时桌面端如实显示「暂无发布」、实际更新源与切源提示，不退回「未检查」', async () => {
  const noRel = await checkDesktopUpdate({
    current: '2.0.0',
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        schema: 1,
        releases: [
          {
            tag: 'v2.0.0',
            releaseUrl: 'https://nomoto.socialmore.net/releases/v2.0.0/',
            html_url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v2.0.0',
            assets: [],
          },
        ],
      }),
    }),
  });
  assert.equal(noRel.status, 'no-release');
  assert.equal(noRel.source, 'oss');
  assert.match(noRel.message, /暂无.*desktop-v/);
  const shellJs = readFileSync(path.join(DESKTOP_ROOT, 'src/shell.mjs'), 'utf8');
  assert.match(shellJs, /no-release/);
  assert.match(shellJs, /暂无发布/);
});

test('桌面应用菜单、菜单栏与 Preload/Shell IPC 闭环：支持「检查桌面端更新…」且拒绝控制台视图越权调用', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const currentVersion = JSON.parse(readFileSync(path.join(DESKTOP_ROOT, 'package.json'), 'utf8')).version;
  const updateVersion = `${Number(currentVersion.split('.')[0]) + 1}.0.0`;

  const ipcHandlers = new Map();
  let appMenuTemplate = null;
  let trayMenuTemplate = null;
  const shellSender = { id: 'shell-wc', send() {} };
  const tabSender = { id: 'tab-wc', send() {} };

  const electron = {
    app: {
      on() {},
      quit() {},
      getPath: () => dir,
      dock: { setIcon() {} },
    },
    ipcMain: {
      handle(channel, fn) { ipcHandlers.set(channel, fn); },
    },
    Menu: {
      buildFromTemplate: tpl => tpl,
      setApplicationMenu: tpl => { appMenuTemplate = tpl; },
    },
    BrowserWindow: class {
      constructor() {
        this.webContents = { ...shellSender, setWindowOpenHandler() {}, on() {} };
        shellSender.ref = this.webContents;
      }
      on() {}
      loadFile() {}
      show() {}
      focus() {}
      isDestroyed() { return false; }
      isVisible() { return true; }
      isFocused() { return true; }
      isMinimized() { return false; }
      getContentBounds() { return { width: 1360, height: 860 }; }
      contentView = { addChildView() {}, removeChildView() {} };
    },
    Tray: class {
      on() {}
      setTitle() {}
      setToolTip() {}
      setContextMenu(tpl) { trayMenuTemplate = tpl; }
    },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    shell: { showItemInFolder() {}, openExternal() {} },
  };

  const bindingStore = createBindingStore({
    dir,
    safeStorage: createFakeSafeStorage(),
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }),
  });

  const app = createDesktopApp({
    bindingStore,
    electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    fetchImpl: async url => {
      if (url === DESKTOP_OSS_CATALOG_URL) return { ok: true, status: 200, json: async () => sampleDesktopCatalog(updateVersion) };
      if (url.endsWith('.sha256')) return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-${updateVersion}-arm64.dmg\n` };
      return { ok: true, status: 200, url, body: (async function* () { yield DMG_CONTENT; })() };
    },
  });
  await app.start();
  await app.unlock();

  // 顶部应用菜单与菜单栏托盘菜单均包含「检查桌面端更新…」，并保留 macOS 标准隐藏/最小化窗口角色
  const flatAppLabels = (appMenuTemplate || []).flatMap(item => [item.label, ...(item.submenu || []).map(sub => sub.label)]);
  const flatAppRoles = (appMenuTemplate || []).flatMap(item => (item.submenu || []).map(sub => sub.role).filter(Boolean));
  assert.ok(flatAppLabels.includes('检查桌面端更新…'), '顶部应用菜单必须包含「检查桌面端更新…」');
  assert.ok(flatAppRoles.includes('hide') && flatAppRoles.includes('minimize'), '顶部应用菜单须保留 macOS 标准隐藏与最小化角色');
  assert.ok((trayMenuTemplate || []).some(item => item.label === '检查桌面端更新…'), '菜单栏托盘菜单必须包含「检查桌面端更新…」');

  // Preload + Shell 控制器仅对 shell 暴露桌面更新接口，控制台视图不可越权调用
  assert.equal(createPreloadApi({ ipcRenderer: { invoke() {} }, isShell: false }).nomotoShell, undefined);
  const shellPreload = createPreloadApi({
    ipcRenderer: {
      invoke: (ch, payload) => ipcHandlers.get(ch)({ sender: app.mainWindow.webContents }, payload),
      on() {},
    },
    isShell: true,
  });
  const shellCtrl = createShellController({ api: shellPreload.nomotoShell });
  const checked = await shellCtrl.checkDesktopUpdate();
  assert.equal(checked.status, 'update-available');
  assert.equal(checked.current, currentVersion);
  assert.equal(checked.tag, `desktop-v${updateVersion}`);
  assert.equal(app.getStateSnapshot().desktopUpdate.tag, `desktop-v${updateVersion}`);

  const downloaded = await shellCtrl.downloadDesktopUpdate();
  assert.equal(downloaded.ok, true);
  assert.equal(existsSync(downloaded.dmgPath), true);
  assert.equal(path.basename(downloaded.dmgPath), `NoMoTo-${updateVersion}-arm64.dmg`);
  assert.equal(sha256Hex(readFileSync(downloaded.dmgPath)), DMG_SHA);

  // 非 shell sender 越权调用必须被拒绝
  assert.throws(
    () => ipcHandlers.get('desktop:check-update')({ sender: tabSender }),
    /仅桌面壳主窗口允许调用/,
  );
});

test('桌面端自更新闭环回归：对齐 oss-release-mirror catalog.json 产物名、访达显示与二次检查清理旧状态', async t => {
  const dir = makeTempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const currentVersion = readDesktopVersion();
  const nextVersion = `${Number(currentVersion.split('.')[0]) + 1}.0.0`;
  const ipcHandlers = new Map();
  const revealedPaths = [];
  let mode = 'available';

  const electron = {
    app: { on() {}, quit() {}, getPath: () => dir, dock: { setIcon() {} } },
    ipcMain: { handle(ch, fn) { ipcHandlers.set(ch, fn); } },
    Menu: { buildFromTemplate: tpl => tpl, setApplicationMenu() {} },
    BrowserWindow: class {
      constructor() { this.webContents = { id: 'shell-wc', send() {}, setWindowOpenHandler() {}, on() {} }; }
      on() {} loadFile() {} show() {} focus() {}
      isDestroyed() { return false; } isVisible() { return true; } isFocused() { return true; } isMinimized() { return false; }
      getContentBounds() { return { width: 1360, height: 860 }; }
      contentView = { addChildView() {}, removeChildView() {} };
    },
    Tray: class { on() {} setTitle() {} setToolTip() {} setContextMenu() {} },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, resize() { return this; }, setTemplateImage() {} }) },
    shell: { showItemInFolder: p => { revealedPaths.push(p); }, openExternal() {} },
  };

  const mirrorCatalog = version => ({
    schema: 1,
    baseUrl: 'https://nomoto.socialmore.net',
    repo: 'halfmoon82/multiagent-autoloop',
    releases: [{
      tag: `desktop-v${version}`,
      tag_name: `desktop-v${version}`,
      kind: 'desktop',
      version,
      notes: '新增：桌面端中继修复',
      body: '新增：桌面端中继修复',
      releaseUrl: `https://nomoto.socialmore.net/releases/desktop-v${version}/`,
      githubReleaseUrl: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/desktop-v${version}`,
      html_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/desktop-v${version}`,
      assets: [
        {
          name: 'NoMoTo-macOS-arm64.dmg',
          size: DMG_CONTENT.length,
          sha256: DMG_SHA,
          ossPath: `releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg`,
          ossUrl: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg`,
          githubUrl: `https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v${version}/NoMoTo-macOS-arm64.dmg`,
          browser_download_url: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg`,
        },
        {
          name: 'NoMoTo-macOS-arm64.dmg.sha256',
          size: 96,
          sha256: DMG_SHA,
          ossPath: `releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg.sha256`,
          ossUrl: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg.sha256`,
          githubUrl: `https://github.com/halfmoon82/multiagent-autoloop/releases/download/desktop-v${version}/NoMoTo-macOS-arm64.dmg.sha256`,
          browser_download_url: `https://nomoto.socialmore.net/releases/desktop-v${version}/NoMoTo-macOS-arm64.dmg.sha256`,
        },
      ],
    }],
  });

  const bindingStore = createBindingStore({ dir, safeStorage: createFakeSafeStorage() });
  const app = createDesktopApp({
    bindingStore,
    electron,
    pollIntervalMs: 0,
    authenticate: async () => true,
    fetchImpl: async url => {
      if (url === DESKTOP_OSS_CATALOG_URL) {
        if (mode === 'up-to-date') return { ok: true, status: 200, json: async () => mirrorCatalog(currentVersion) };
        if (mode === 'error') throw new Error('offline');
        return { ok: true, status: 200, json: async () => mirrorCatalog(nextVersion) };
      }
      if (url.startsWith('https://api.github.com/')) throw new Error('offline');
      if (url.endsWith('.sha256')) return { ok: true, status: 200, url, text: async () => `${DMG_SHA}  NoMoTo-macOS-arm64.dmg\n` };
      return { ok: true, status: 200, url, body: (async function* () { yield DMG_CONTENT; })() };
    },
  });
  await app.start();
  await app.unlock();

  const shellPreload = createPreloadApi({
    ipcRenderer: {
      invoke: (ch, payload) => ipcHandlers.get(ch)({ sender: app.mainWindow.webContents }, payload),
      on() {},
    },
    isShell: true,
  });
  const shellCtrl = createShellController({ api: shellPreload.nomotoShell });

  // 1) 命中 mirror catalog.json 的 NoMoTo-macOS-arm64.dmg -> 下载校验 -> 访达显示
  const checked = await shellCtrl.checkDesktopUpdate();
  assert.equal(checked.status, 'update-available');
  assert.equal(checked.dmg.name, 'NoMoTo-macOS-arm64.dmg');
  assert.equal(checked.releaseUrl, `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/desktop-v${nextVersion}`);
  const downloaded = await shellCtrl.downloadDesktopUpdate();
  assert.equal(downloaded.ok, true);
  const revealed = await shellCtrl.revealDesktopUpdate();
  assert.equal(revealed.ok, true);
  assert.deepEqual(revealedPaths, [downloaded.dmgPath]);

  // 2) 二次检查返回 up-to-date 时，必须清理旧 dmg 与 verifiedDmgPath，不得残留过时可下载状态
  mode = 'up-to-date';
  const latest = await shellCtrl.checkDesktopUpdate();
  assert.equal(latest.status, 'up-to-date');
  assert.equal(latest.dmg, null);
  assert.equal(latest.verifiedDmgPath, null);
  await assert.rejects(() => shellCtrl.downloadDesktopUpdate(), /尚未发现可下载/);
});
