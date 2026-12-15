// #906 Android 推送/通知原生桥顶层隔离与 App 插件面板解封回归：
// 1) 原生 Java 源码零 addJavascriptInterface，仅走 WebMessageListener + 严格顶层 HTTPS origin + isMainFrame 校验，不可用时不回退全局桥；
// 2) H5 隔离能力判定（普通浏览器 / 新版隔离壳放行；旧版未隔离全局桥 / isolated:false / 异常标记全部 fail-closed 拒载 iframe）；
// 3) 真实浏览器沙箱回归（402x874 触屏）：① 顶层隔离桥就绪时横滑打开沙箱面板可用，iframe 内 AutoloopPush / AutoloopNotify / AutoloopTopBridge 均为 undefined 且无法越界读 parent/top，切回对话保留草稿；
//    ② 旧版未隔离桥与 isolated:false 两类环境均不创建 iframe、不请求面板内容，显示「当前 App 版本无法安全隔离插件面板」与「返回对话」按钮，点按切回对话保留草稿；
// 4) 设计基线 verifier（Surface 1 mobile-plugin-panel-bridge 三个交互标记）通过。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { takeLaunchRoute } from '../mobile/src/features/notifications/bridge.mjs';
import * as sessionPluginsMod from '../mobile/src/features/session-plugins/index.mjs';
import { verify as verifyDesign } from '../docs/design/2026-12-15-plugin-and-dag-gate-ui/verifier.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const stripComments = text => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

function listJavaFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJavaFiles(full));
    else if (entry.isFile() && entry.name.endsWith('.java')) out.push(full);
  }
  return out;
}

test('原生安全边界：全部 Android Java 源码零 addJavascriptInterface，顶层通道禁通配符 * 且强制 isMainFrame', () => {
  const javaRoot = path.join(ROOT, 'mobile/app/native/java');
  const files = listJavaFiles(javaRoot);
  assert.ok(files.length >= 10, '应扫描到全部 Android 原生 Java 源文件');
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const code = stripComments(readFileSync(file, 'utf8'));
    assert.doesNotMatch(code, /\baddJavascriptInterface\s*\(/, `${rel} 严禁调用 addJavascriptInterface`);
  }

  const topBridge = stripComments(read('mobile/app/native/java/cool/autoloop/console/auth/AutoLoopBridge.java'));
  assert.match(topBridge, /WebViewFeature\.isFeatureSupported\(\s*WebViewFeature\.WEB_MESSAGE_LISTENER\s*\)/);
  assert.match(topBridge, /WebViewCompat\.addWebMessageListener\s*\(/);
  assert.match(topBridge, /if\s*\(\s*!isMainFrame\s*\)\s*return\s*;/);
  assert.match(topBridge, /"https:\/\/localhost"/);
  assert.match(topBridge, /host\.contains\("\*"\)/, 'allowedOrigins 解析必须显式拦截 * 通配符');
  assert.doesNotMatch(topBridge, /allowedOrigins\.add\(\s*"\*"\s*\)|Set\.of\(\s*"\*"\s*\)|singleton\(\s*"\*"\s*\)/);
});

test('H5 隔离能力判定与异步冷启动路由：仅普通浏览器与 isolated===true 放行，其余一律 fail-closed', async () => {
  const { isPluginBridgeIsolated } = sessionPluginsMod;
  assert.equal(typeof isPluginBridgeIsolated, 'function', '应导出 isPluginBridgeIsolated 供隔离判定');
  assert.equal(isPluginBridgeIsolated({}), true, '普通浏览器无原生桥时允许挂载沙箱面板');
  assert.equal(isPluginBridgeIsolated({
    __autoloopBridgeIsolation: { isolated: true },
    AutoloopPush: { start() {} },
    AutoloopNotify: { notify() {} },
  }), true, '新版顶层隔离通道就绪时允许挂载沙箱面板');
  assert.equal(isPluginBridgeIsolated({ AutoloopPush: { start() {} } }), false, '旧版未带隔离标记的 AutoloopPush 必须拦截');
  assert.equal(isPluginBridgeIsolated({ AutoloopNotify: { notify() {} } }), false, '旧版未带隔离标记的 AutoloopNotify 必须拦截');
  assert.equal(isPluginBridgeIsolated({
    __autoloopBridgeIsolation: { isolated: false, reason: 'WEB_MESSAGE_LISTENER_UNSUPPORTED' },
  }), false, '系统 WebView 不支持 WEB_MESSAGE_LISTENER 时必须拦截');
  assert.equal(isPluginBridgeIsolated({ __autoloopBridgeIsolation: {} }), false, '隔离标记残缺时 fail-closed');
  assert.equal(isPluginBridgeIsolated({ __autoloopBridgeIsolation: null }), false, '隔离标记为空值时 fail-closed');

  const asyncRoute = await takeLaunchRoute({
    AutoloopNotify: { takeLaunchRoute: async () => '{"page":"session","sessionId":"s-async"}' },
  });
  assert.deepEqual(asyncRoute, { page: 'session', sessionId: 's-async' });
});

test('设计基线 verifier：Surface 1（mobile-plugin-panel-bridge）三个交互标记全部通过', async () => {
  const manifest = JSON.parse(read('docs/design/2026-12-15-plugin-and-dag-gate-ui/design-manifest.json'));
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'design-verify-906-'));
  try {
    const result = await verifyDesign({
      worktree: ROOT,
      evidenceDir,
      contract: { surfaceIds: ['mobile-plugin-panel-bridge'] },
      designBaseline: { manifest },
    });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.deepEqual(
      result.checks.map(c => [c.id, c.ok]),
      [
        ['top-level-message-bridge', true],
        ['panel-fail-closed-guard', true],
        ['panel-return-chat-draft', true],
      ],
    );
  } finally {
    rmSync(evidenceDir, { recursive: true, force: true });
  }
});

const hasBundledChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();
const hasSystemChrome = process.platform === 'darwin'
  && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const channel = process.env.AUTOLOOP_TEST_BROWSER_CHANNEL || (!hasBundledChromium && hasSystemChrome ? 'chrome' : undefined);
const browserSkip = !channel && !hasBundledChromium && 'Playwright Chromium 未安装';

let sharedBrowserPromise = null;
function getSharedBrowser() {
  if (!sharedBrowserPromise) sharedBrowserPromise = chromium.launch({ channel, headless: true });
  return sharedBrowserPromise;
}
after(async () => {
  if (sharedBrowserPromise) await (await sharedBrowserPromise).close().catch(() => {});
});

const probePanelHtml = `<!doctype html>
<html lang="zh-CN"><body>
  <output id="bridge-probe">probing</output>
  <script>
    let parentAccessBlocked = false;
    let topAccessBlocked = false;
    try { void Boolean(window.parent.AutoloopPush || window.parent.document.body); } catch { parentAccessBlocked = true; }
    try { void Boolean(window.top.AutoloopTopBridge || window.top.document.body); } catch { topAccessBlocked = true; }
    const report = {
      origin: window.origin,
      autoloopPush: typeof window.AutoloopPush,
      autoloopNotify: typeof window.AutoloopNotify,
      autoloopTopBridge: typeof window.AutoloopTopBridge,
      isolationMarker: typeof window.__autoloopBridgeIsolation,
      parentAccessBlocked,
      topAccessBlocked,
      handshake: false,
      toolOk: false,
    };
    const render = () => { document.getElementById('bridge-probe').textContent = JSON.stringify(report); };
    render();
    window.addEventListener('message', ({ data }) => {
      if (!data || data.jsonrpc !== '2.0') return;
      if (data.id === 1 && data.result?.hostInfo?.name === 'NoMoTo') {
        report.handshake = true;
        render();
        window.parent.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'inspect_board', arguments: {} } }, '*');
      }
      if (data.id === 2 && data.result?.ok === true) {
        report.toolOk = true;
        render();
      }
    });
    window.parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} }, '*');
  </script>
</body></html>`;

async function createMobilePluginServer(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-plugin-iso-'));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], rules: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const plugin = { id: 'canvas', name: '设计画布', enabled: true, hasPanel: true, toolsCount: 1 };
  const tickets = new Map();
  let panelLoads = 0;
  let toolCalls = 0;
  const sessionPlugins = {
    list: () => [plugin],
    async setPluginEnabled(_id, enabled) { plugin.enabled = enabled; return plugin; },
    async discoverPlugin() { return { plugin, resources: [] }; },
    async reconnectPlugin() { return { plugin }; },
    async loadPanel() {
      panelLoads += 1;
      return { plugin, html: probePanelHtml };
    },
    async callTool() {
      toolCalls += 1;
      return { ok: true };
    },
    createPanelFrameTicket(id, loaded) {
      const token = String(panelLoads).padStart(48, 'a');
      tickets.set(token, loaded);
      return { frameUrl: `/api/session-plugins/${id}/panel-frame?token=${token}` };
    },
    redeemPanelFrameTicket(id, token) {
      const entry = tickets.get(token);
      tickets.delete(token);
      return id === plugin.id ? entry : null;
    },
  };
  const sessions = {
    async list() {
      return [{
        id: 'sess-iso-1',
        kind: 'normal',
        status: 'idle',
        project: '/work/nomoto',
        title: '架构评审与画板推演',
        prompt: '验证插件沙箱与原生桥顶层隔离',
        messages: [{ role: 'agent', text: '面板已启用', at: '2026-12-15T10:00:00Z' }],
      }];
    },
    async listArchived() { return []; },
  };
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-iso-test',
    host: '127.0.0.1',
    root,
    rulesFile,
    deviceAuth,
    projectRoots: [],
    sessionPlugins,
  }, sessions);
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    hub.server.closeAllConnections();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });
  return { url, deviceAuth, counts: () => ({ panelLoads, toolCalls }) };
}

async function swipeOn(page, cdp, selector, dx) {
  const { x, y, hit } = await page.evaluate(sel => {
    const target = document.querySelector(sel);
    if (!target) return { x: 0, y: 0, hit: false };
    const rect = target.getBoundingClientRect();
    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const el = document.elementFromPoint(cx, cy);
    return { x: cx, y: cy, hit: el?.closest(sel) === target };
  }, selector);
  assert.equal(hit, true, `触控目标未命中：${selector}`);
  for (const [type, offset] of [['touchStart', 0], ['touchMove', dx / 2], ['touchMove', dx], ['touchEnd', 0]]) {
    await cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: type === 'touchEnd' ? [] : [{ id: 1, x: x + offset, y }],
    });
  }
}

async function bindAndOpenSession(page, url, deviceAuth) {
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await expect(page.locator('#bind-status')).toContainText('绑定成功');
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item[data-session-id="sess-iso-1"]').first().click();
  await expect(page.locator('.sessions-plugin-toggle')).toBeVisible();
}

test('浏览器回归 ①：顶层隔离桥启用时横滑打开沙箱面板可用，iframe 内原生桥全为 undefined，切回对话保留草稿', { skip: browserSkip }, async t => {
  const { url, deviceAuth, counts } = await createMobilePluginServer(t);
  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.addInitScript(() => {
    let stored;
    // 模拟顶层限定 WebMessageListener + evaluateJavascript：仅在主帧注入，子帧不注入。
    if (window === window.top) {
      window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
      window.AutoloopBiometric = { async verify() { return true; } };
      window.AutoloopTopBridge = { postMessage() {} };
      window.__autoloopBridgeIsolation = { isolated: true, channel: 'WebMessageListener' };
      window.AutoloopPush = { start() {}, takeLaunchRoute() { return ''; }, currentToken() { return 'hms-top-token-01'; } };
      window.AutoloopNotify = {
        setReplyContext() {}, notify() {}, cancel() {}, clearNotifications() {}, pruneNotifications() {},
        onReply() {}, setActiveSession() {}, takeLaunchRoute() { return ''; }, setBadge() {},
      };
    }
  });

  await bindAndOpenSession(page, url, deviceAuth);
  const composer = page.locator('.sessions-composer-input');
  const draft = '草稿：先核对方案 B 的沙箱边界，等我回来再发';
  await composer.fill(draft);

  // 向左横滑打开插件面板
  await swipeOn(page, cdp, '.sessions-message-window', -110);
  const toggle = page.locator('.sessions-plugin-toggle');
  await expect(toggle.getByRole('button', { name: '插件', exact: true })).toHaveAttribute('aria-pressed', 'true');

  const frame = page.locator('.sessions-plugin-panel iframe');
  await expect(frame).toHaveAttribute('sandbox', 'allow-scripts');
  await expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');

  const probeLocator = page.frameLocator('.sessions-plugin-panel iframe').locator('#bridge-probe');
  await expect(probeLocator).toContainText('"toolOk":true');
  const probe = JSON.parse(await probeLocator.innerText());
  assert.deepEqual(probe, {
    origin: 'null',
    autoloopPush: 'undefined',
    autoloopNotify: 'undefined',
    autoloopTopBridge: 'undefined',
    isolationMarker: 'undefined',
    parentAccessBlocked: true,
    topAccessBlocked: true,
    handshake: true,
    toolOk: true,
  });
  assert.equal(counts().toolCalls, 1);

  // 向右横滑切回对话页，输入框草稿完整保留
  await page.waitForFunction(() => {
    const rect = document.querySelector('.sessions-plugin-toggle')?.getBoundingClientRect();
    return Boolean(rect && rect.left >= 0 && rect.right <= window.innerWidth);
  });
  await swipeOn(page, cdp, '.sessions-plugin-toggle', 70);
  await expect(toggle.getByRole('button', { name: '对话', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expect(composer).toHaveValue(draft);
  assert.deepEqual(pageErrors, []);
});

test('浏览器回归 ②：旧版未隔离全局桥与 isolated:false 均 fail-closed 不创建 iframe，显示安全提示卡并支持点按返回对话保留草稿', { skip: browserSkip }, async t => {
  const browser = await getSharedBrowser();
  const { url, deviceAuth, counts } = await createMobilePluginServer(t);

  for (const mode of ['legacy-global-bridge', 'channel-unsupported']) {
    const context = await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    await page.addInitScript(currentMode => {
      let stored;
      window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
      window.AutoloopBiometric = { async verify() { return true; } };
      if (currentMode === 'legacy-global-bridge') {
        // 旧版 APK：addJavascriptInterface 暴露了 AutoloopPush / AutoloopNotify，无 __autoloopBridgeIsolation
        window.AutoloopPush = { start() {}, takeLaunchRoute() { return ''; }, currentToken() { return ''; } };
        window.AutoloopNotify = { notify() {}, setBadge() {}, takeLaunchRoute() { return ''; } };
      } else {
        // 低版本系统 WebView：不支持 WEB_MESSAGE_LISTENER，未注册全局桥，标记 isolated: false
        window.__autoloopBridgeIsolation = { isolated: false, reason: 'WEB_MESSAGE_LISTENER_UNSUPPORTED' };
      }
    }, mode);

    await bindAndOpenSession(page, url, deviceAuth);
    const composer = page.locator('.sessions-composer-input');
    const draft = `草稿保留验证（${mode}）`;
    await composer.fill(draft);

    const toggle = page.locator('.sessions-plugin-toggle');
    await toggle.getByRole('button', { name: '插件', exact: true }).click();
    await expect(toggle.getByRole('button', { name: '插件', exact: true })).toHaveAttribute('aria-pressed', 'true');

    const guard = page.locator('.sessions-plugin-panel .sessions-plugin-guard');
    await expect(guard).toBeVisible();
    await expect(guard).toContainText('当前 App 版本无法安全隔离插件面板');
    await expect(page.locator('.sessions-plugin-context .sessions-context-text')).toHaveText('插件 · 安全保护已生效');
    await expect(page.locator('.sessions-plugin-panel iframe')).toHaveCount(0);
    assert.equal(counts().panelLoads, 0, `${mode} 下不得向服务端请求加载面板 HTML`);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `${mode} 安全提示卡在 402x874 下不得横向溢出`);

    const backBtn = guard.getByRole('button', { name: /返回对话/ });
    await expect(backBtn).toBeVisible();
    await backBtn.click();

    await expect(toggle.getByRole('button', { name: '对话', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect(composer).toHaveValue(draft);
    assert.deepEqual(pageErrors, []);
    await context.close();
  }
});
