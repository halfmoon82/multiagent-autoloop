// R10 节点 session-fullwidth-and-mobile-swipe 回归：
// 1) 网页/Mac 解除 1240px 居中锁宽，全页面横向 100% 铺满；左侧会话管理栏可一键收起/展开并持久记忆，与右侧插件四态正交组合；
// 2) src/mobile-write.mjs 设备鉴权 /api/mobile/session-plugins 通道 + 严格沙箱 CSP 注入；
// 3) 手机 App 无带面板插件时不误滑；启用带面板插件后开启「对话 ↔ 插件面板」左右滑动切换（避开横向代码块、顶部双页胶囊防沙箱吞手势、系统返回回对话、保留草稿与定高）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { MOBILE_WRITE_ROUTES, injectMobileSandboxCsp, MOBILE_PLUGIN_SANDBOX_CSP } from '../src/mobile-write.mjs';
import {
  MOBILE_PLUGIN_PAGES,
  enabledPanelPlugins,
  hasEnabledPanelPlugin,
  resolveActivePanelPlugin,
  sanitizePluginSrcdoc,
  resolveMobileFrameMode,
  attachSessionPluginSwipe,
} from '../mobile/src/features/session-plugins/index.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');

async function launchTestBrowser() {
  const candidates = [];
  try {
    if (existsSync(chromium.executablePath())) candidates.push({ headless: true });
  } catch { /* fallback to system chrome */ }
  candidates.push({ headless: true, channel: 'chrome' });
  let lastError = null;
  for (const options of candidates) {
    try { return await chromium.launch(options); }
    catch (error) { lastError = error; }
  }
  return { skipped: lastError?.message || '未安装 Playwright Chromium 或 Chrome，跳过浏览器回归' };
}

function makeCanvasPanelHtml() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-inline' 'unsafe-eval'">
  <style>body{font-family:sans-serif;margin:10px;font-size:13px}button{padding:6px 10px;margin-right:6px}</style>
</head>
<body>
  <h3 id="panel-title">移动端画板面板</h3>
  <div id="iso-check">checking...</div>
  <div id="init-check">waiting-init</div>
  <div id="tool-result">no-call</div>
  <button id="btn-call-tool" type="button">调工具</button>
  <button id="btn-send-msg" type="button">回传草稿</button>
  <script>
    const iso = { parentBlocked: false, storageBlocked: false, cookieBlocked: false, opaqueOrigin: window.origin === 'null' };
    try { void window.parent.document.title; } catch { iso.parentBlocked = true; }
    try { void window.localStorage.getItem('x'); } catch { iso.storageBlocked = true; }
    try { void document.cookie; } catch { iso.cookieBlocked = true; }
    document.getElementById('iso-check').textContent = (iso.parentBlocked && iso.storageBlocked && iso.cookieBlocked && iso.opaqueOrigin)
      ? 'SANDBOX_ISOLATED_OK'
      : 'SANDBOX_LEAK:' + JSON.stringify(iso);

    let reqId = 1;
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.id === 1 && msg.result?.hostInfo?.name === 'NoMoTo') {
        document.getElementById('init-check').textContent = 'HANDSHAKE_OK:' + msg.result.hostContext.pluginId;
      }
      if (msg.id === 2 && msg.result?.content?.[0]?.text) {
        document.getElementById('tool-result').textContent = 'TOOL_OK:' + msg.result.content[0].text;
      }
    });
    window.parent.postMessage({ jsonrpc: '2.0', id: reqId++, method: 'ui/initialize', params: {} }, '*');
    document.getElementById('btn-call-tool').addEventListener('click', () => {
      window.parent.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'select_variant', arguments: { variant: 'B-clear' } } }, '*');
    });
    document.getElementById('btn-send-msg').addEventListener('click', () => {
      window.parent.postMessage({ jsonrpc: '2.0', id: 3, method: 'ui/message', params: { text: '已选画板方案 B' } }, '*');
    });
  </script>
</body>
</html>`;
}

function writeFixtures(root) {
  const canvasFixture = path.join(root, 'mcp-canvas-fixture.mjs');
  writeFileSync(canvasFixture, `
const html = ${JSON.stringify(makeCanvasPanelHtml())};
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'design-canvas', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'select_variant', description: '选方案', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://design-canvas/panel' } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://design-canvas/panel', name: '设计画布', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://design-canvas/panel', mimeType: 'text/html;profile=mcp-app', text: html }] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'selected:' + (msg.params?.arguments?.variant || 'none') }] });
  }
});
`);

  const noPanelFixture = path.join(root, 'mcp-no-panel-fixture.mjs');
  writeFileSync(noPanelFixture, `
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'github-mcp', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'list_prs', description: '列出 PR', inputSchema: { type: 'object', properties: {} } }] });
    else if (msg.method === 'resources/list') reply({ resources: [] });
  }
});
`);

  const flakyFlag = path.join(root, 'flaky-recover.flag');
  const flakyFixture = path.join(root, 'mcp-flaky-fixture.mjs');
  writeFileSync(flakyFixture, `
import { existsSync } from 'node:fs';
const flag = ${JSON.stringify(flakyFlag)};
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id === undefined || msg.id === null) continue;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'flaky-panel', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'draw', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://flaky-panel/panel' } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://flaky-panel/panel', name: 'Flaky Panel', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') {
      if (!existsSync(flag)) process.exit(1);
      reply({ contents: [{ uri: 'ui://flaky-panel/panel', mimeType: 'text/html;profile=mcp-app', text: '<!doctype html><html><body><div id="recovered-ok">MOBILE_RECOVERED_OK</div></body></html>' }] });
    }
  }
});
`);

  return { canvasFixture, noPanelFixture, flakyFixture, flakyFlag };
}

test('静态契约：网页端移除 1240px 限宽并具备左侧会话栏收起与窄轨标记', () => {
  const css = read('public/styles.css');
  const html = read('public/index.html');
  assert.doesNotMatch(css, /1240px/, 'public/styles.css 不应再存在 1240px 锁宽');
  assert.match(css, /\.session-layout\.is-sidebar-collapsed/);
  assert.match(css, /\.session-sidebar-rail/);
  assert.match(html, /id="session-sidebar-toggle"/);
  assert.match(html, /id="session-sidebar-rail"/);
});

test('纯逻辑：移动端插件过滤、CSP 沙箱清洗与手势开关边界', () => {
  const plugins = [
    { id: 'gh', name: 'GitHub', enabled: true, hasPanel: false },
    { id: 'off-canvas', name: '停用画布', enabled: false, hasPanel: true },
    { id: 'canvas', name: '设计画布', enabled: true, hasPanel: true },
  ];
  assert.deepEqual(enabledPanelPlugins(plugins).map(p => p.id), ['canvas']);
  assert.equal(hasEnabledPanelPlugin(plugins), true);
  assert.equal(hasEnabledPanelPlugin([plugins[0], plugins[1]]), false);
  assert.equal(resolveActivePanelPlugin(plugins, 'off-canvas')?.id, 'canvas');
  assert.equal(resolveActivePanelPlugin(plugins, 'canvas')?.id, 'canvas');
  assert.equal(resolveActivePanelPlugin([plugins[0]], 'canvas'), null);

  const hardened = sanitizePluginSrcdoc('<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head><body>ok</body></html>');
  assert.doesNotMatch(hardened, /default-src \*/);
  assert.match(hardened, /default-src 'none'/);
  assert.match(hardened, /connect-src 'none'/);

  // 同源移动网页优先走一次性沙箱票据 src；随包 Capacitor WebView（跨域）走注入严格 CSP 的 srcdoc
  const sameOriginMode = resolveMobileFrameMode({
    pageOrigin: 'http://127.0.0.1:50761',
    apiOrigin: 'http://127.0.0.1:50761',
    frameUrl: '/api/session-plugins/canvas/panel-frame?token=abc',
    html: '<html><body>hi</body></html>',
  });
  assert.equal(sameOriginMode.mode, 'src');
  assert.match(sameOriginMode.value, /\/api\/session-plugins\/canvas\/panel-frame\?token=abc$/);

  const webviewMode = resolveMobileFrameMode({
    pageOrigin: 'https://localhost',
    apiOrigin: 'https://console.example.com',
    frameUrl: '/api/session-plugins/canvas/panel-frame?token=abc',
    html: '<html><body>hi</body></html>',
  });
  assert.equal(webviewMode.mode, 'srcdoc');
  assert.match(webviewMode.value, /default-src 'none'/);
  assert.match(webviewMode.value, /connect-src 'none'/);

  // attachSessionPluginSwipe：无带面板插件时不触发拖拽，避开横向滚动容器
  const listeners = new Map();
  const fakeSurface = {
    clientWidth: 390,
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    setPointerCapture() {},
    releasePointerCapture() {},
  };
  const fakeTrack = { style: { transition: '', transform: '' } };
  let enabled = false;
  let currentPage = MOBILE_PLUGIN_PAGES.CHAT;
  const switched = [];
  const fakeWin = { PointerEvent: function PointerEvent() {}, addEventListener() {}, removeEventListener() {} };
  const ctl = attachSessionPluginSwipe({
    surface: fakeSurface,
    track: fakeTrack,
    getPage: () => currentPage,
    isEnabled: () => enabled,
    onPageChange: next => { currentPage = next; switched.push(next); },
    win: fakeWin,
  });

  // 未启用（无带面板插件）：左滑不切页、无偏移
  listeners.get('pointerdown')({ pointerId: 1, pointerType: 'touch', clientX: 300, clientY: 200, timeStamp: 0, target: {} });
  listeners.get('pointermove')({ pointerId: 1, clientX: 120, clientY: 202, timeStamp: 40 });
  listeners.get('pointerup')({ pointerId: 1, clientX: 120, clientY: 202, timeStamp: 50 });
  assert.deepEqual(switched, []);
  assert.equal(fakeTrack.style.transform, '');

  // 启用后：起点在横向可滚动代码块内不拦截
  enabled = true;
  const scrollableCode = { scrollWidth: 800, clientWidth: 300, style: { overflowX: 'auto' }, parentElement: fakeSurface };
  listeners.get('pointerdown')({ pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 200, timeStamp: 100, target: scrollableCode });
  listeners.get('pointermove')({ pointerId: 2, clientX: 120, clientY: 202, timeStamp: 140 });
  listeners.get('pointerup')({ pointerId: 2, clientX: 120, clientY: 202, timeStamp: 150 });
  assert.deepEqual(switched, []);

  // 启用后：普通聊天区域左滑切到 panel，右滑切回 chat
  const chatNode = { scrollWidth: 390, clientWidth: 390, style: { overflowX: 'visible' }, parentElement: fakeSurface };
  listeners.get('pointerdown')({ pointerId: 3, pointerType: 'touch', clientX: 300, clientY: 200, timeStamp: 200, target: chatNode });
  listeners.get('pointermove')({ pointerId: 3, clientX: 140, clientY: 205, timeStamp: 250 });
  listeners.get('pointerup')({ pointerId: 3, clientX: 140, clientY: 205, timeStamp: 260 });
  assert.deepEqual(switched, [MOBILE_PLUGIN_PAGES.PANEL]);

  listeners.get('pointerdown')({ pointerId: 4, pointerType: 'touch', clientX: 80, clientY: 50, timeStamp: 300, target: chatNode });
  listeners.get('pointermove')({ pointerId: 4, clientX: 250, clientY: 52, timeStamp: 350 });
  listeners.get('pointerup')({ pointerId: 4, clientX: 250, clientY: 52, timeStamp: 360 });
  assert.deepEqual(switched, [MOBILE_PLUGIN_PAGES.PANEL, MOBILE_PLUGIN_PAGES.CHAT]);
  ctl.detach();
});

test('服务端设备鉴权通道：/api/mobile/session-plugins 列表、启停、探测、沙箱 CSP 注入、工具调用与重连', async t => {
  const keys = MOBILE_WRITE_ROUTES.map(r => r.key);
  for (const key of ['session-plugins-list', 'session-plugin-update', 'session-plugin-discover', 'session-plugin-panel', 'session-plugin-call', 'session-plugin-reconnect']) {
    assert.ok(keys.includes(key), `MOBILE_WRITE_ROUTES 缺少 ${key}`);
  }
  const injected = injectMobileSandboxCsp('<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="connect-src *"></head><body>hi</body></html>');
  assert.ok(injected.includes(MOBILE_PLUGIN_SANDBOX_CSP));
  assert.doesNotMatch(injected, /connect-src \*/);

  const root = mkdtempSync(path.join(tmpdir(), 'mobile-plugins-api-'));
  const { canvasFixture, noPanelFixture } = writeFixtures(root);
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const OWNER_SECRET = 'owner-secret-mobile-plugin-test-999';
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: OWNER_SECRET,
    host: '127.0.0.1',
    root,
    rulesFile,
    deviceAuth,
    projectRoots: [root],
  }, {
    async list() { return []; },
    async listArchived() { return []; },
    dispose() {},
  });
  const url = await listen(server);
  t.after(async () => {
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  // 预置插件（经桌面控制台 API）
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'design-canvas', name: '设计画布', transport: 'stdio', command: process.execPath, args: [canvasFixture], hasPanel: true, panelUri: 'ui://design-canvas/panel' }),
  });
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'github-mcp', name: 'GitHub 工具箱', transport: 'stdio', command: process.execPath, args: [noPanelFixture], hasPanel: false }),
  });

  // 绑定一台移动设备
  const { deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding().token,
    name: '测试手机',
    platform: 'Android',
  });
  assert.ok(deviceToken);

  // 未带设备令牌拒绝 401
  const unauth = await fetch(`${url}/api/mobile/session-plugins`, { headers: { 'x-console-request': '1' } });
  assert.equal(unauth.status, 401);

  const mobileGet = { 'x-device-token': deviceToken, 'x-console-request': '1' };
  const mobilePost = { ...mobileGet, 'content-type': 'application/json' };

  // 列表
  const listRes = await fetch(`${url}/api/mobile/session-plugins`, { headers: mobileGet });
  assert.equal(listRes.status, 200);
  const listData = await listRes.json();
  assert.equal(listData.plugins.length, 2);
  assert.equal(JSON.stringify(listData).includes(OWNER_SECRET), false);

  // 探测
  const discRes = await fetch(`${url}/api/mobile/session-plugins/design-canvas/discover`, {
    method: 'POST', headers: mobilePost, body: '{}',
  });
  assert.equal(discRes.status, 200);
  const discData = await discRes.json();
  assert.equal(discData.plugin.hasPanel, true);

  // 加载面板（注入严格沙箱 CSP）
  const panelRes = await fetch(`${url}/api/mobile/session-plugins/design-canvas/panel`, {
    method: 'POST', headers: mobilePost, body: '{}',
  });
  assert.equal(panelRes.status, 200);
  const panelData = await panelRes.json();
  assert.match(panelData.html, /default-src 'none'/);
  assert.match(panelData.html, /connect-src 'none'/);
  assert.doesNotMatch(panelData.html, /default-src \*/);
  assert.equal(panelData.html.includes(OWNER_SECRET), false);

  // tools/call
  const callRes = await fetch(`${url}/api/mobile/session-plugins/design-canvas/call`, {
    method: 'POST', headers: mobilePost, body: JSON.stringify({ name: 'select_variant', arguments: { variant: 'mobile-A' } }),
  });
  assert.equal(callRes.status, 200);
  const callData = await callRes.json();
  assert.equal(callData.result?.content?.[0]?.text, 'selected:mobile-A');

  // 停用后禁止加载面板
  const offRes = await fetch(`${url}/api/mobile/session-plugins/design-canvas`, {
    method: 'PUT', headers: mobilePost, body: JSON.stringify({ enabled: false }),
  });
  assert.equal(offRes.status, 200);
  assert.equal((await offRes.json()).plugin.enabled, false);

  const deniedPanel = await fetch(`${url}/api/mobile/session-plugins/design-canvas/panel`, {
    method: 'POST', headers: mobilePost, body: '{}',
  });
  assert.equal(deniedPanel.status, 400);

  // 移动端禁止通过 PUT 修改 stdio command
  const badPut = await fetch(`${url}/api/mobile/session-plugins/design-canvas`, {
    method: 'PUT', headers: mobilePost, body: JSON.stringify({ command: '/bin/sh' }),
  });
  assert.equal(badPut.status, 400);

  // 重新启用 + 重连
  await fetch(`${url}/api/mobile/session-plugins/design-canvas`, {
    method: 'PUT', headers: mobilePost, body: JSON.stringify({ enabled: true }),
  });
  const reconnectRes = await fetch(`${url}/api/mobile/session-plugins/design-canvas/reconnect`, {
    method: 'POST', headers: mobilePost, body: '{}',
  });
  assert.equal(reconnectRes.status, 200);
  assert.equal((await reconnectRes.json()).plugin.hasPanel, true);
});

test('浏览器（网页/Mac）：全页面横向铺满无 1240px 锁宽、左栏收起刷新保持与四态组合', async t => {
  const launched = await launchTestBrowser();
  if (launched.skipped) { t.skip(launched.skipped); return; }
  const browser = launched;
  const root = mkdtempSync(path.join(tmpdir(), 'web-fullwidth-'));
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { canvasFixture } = writeFixtures(root);
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1,
    totals: { running: 1, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  const fakeSession = {
    id: 'sess-web-fullwidth', kind: 'scheduling', sessionId: 'acp-fw-1', agent: 'Claude Code', model: 'claude-sonnet',
    project: repo, cwd: repo, title: '全宽与左栏收起验证会话', status: 'running', statusText: '运行中', busy: true,
    prompt: '验证宽屏全铺与左栏收起',
    messages: [{ role: 'user', text: '验证宽屏全铺与左栏收起', at: '2026-12-11T10:00:00Z' }],
    liveText: '', queued: [], queuedCount: 0, pendingPermissions: [], decisions: [], decisionRejects: [],
    createdAt: '2026-12-11T10:00:00Z', updatedAt: '2026-12-11T10:00:05Z',
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'web-secret', host: '127.0.0.1', root, rulesFile, projectRoots: [root],
  }, {
    async list() { return [fakeSession]; },
    async listArchived() { return []; },
    async restoreFromHub() {},
    dispose() {},
  });
  const url = await listen(server);
  t.after(async () => {
    await browser.close();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  await fetch(`${url}/api/session-plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ id: 'design-canvas', name: '设计画布', transport: 'stdio', command: process.execPath, args: [canvasFixture], hasPanel: true, panelUri: 'ui://design-canvas/panel' }),
  });

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));

  await page.goto(url);
  await page.getByRole('button', { name: /会话管理/ }).click();
  await page.locator('.session-card[data-session="sess-web-fullwidth"]').waitFor();

  // 1) 全宽铺满检查（1440 视口下 main 宽度远超 1240px，且无横向溢出）
  const expandedMetrics = await page.evaluate(() => {
    const main = document.querySelector('main');
    const ws = document.getElementById('session-workspace');
    const sidebar = document.getElementById('session-sidebar');
    const rail = document.getElementById('session-sidebar-rail');
    return {
      mainWidth: Math.round(main.getBoundingClientRect().width),
      wsWidth: Math.round(ws.getBoundingClientRect().width),
      sidebarHidden: sidebar.hidden,
      railHidden: rail.hidden,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  assert.ok(expandedMetrics.mainWidth >= 1400, `main 应横向铺满视口（实际 ${expandedMetrics.mainWidth}px）`);
  assert.equal(expandedMetrics.sidebarHidden, false);
  assert.equal(expandedMetrics.railHidden, true);
  assert.equal(expandedMetrics.overflowX, false);

  // 2) 收起左侧会话栏 -> 露出窄轨 + 活跃计数，工作区宽度显著增加
  await page.locator('#session-sidebar-toggle').click();
  const collapsedMetrics = await page.evaluate(() => {
    const layout = document.querySelector('.session-layout');
    const ws = document.getElementById('session-workspace');
    const rail = document.getElementById('session-sidebar-rail');
    const toggle = document.getElementById('session-sidebar-toggle');
    return {
      hasCollapsedClass: layout.classList.contains('is-sidebar-collapsed'),
      wsWidth: Math.round(ws.getBoundingClientRect().width),
      railHidden: rail.hidden,
      railExpanded: rail.getAttribute('aria-expanded'),
      toggleExpanded: toggle.getAttribute('aria-expanded'),
      railText: rail.textContent || '',
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
    };
  });
  assert.equal(collapsedMetrics.hasCollapsedClass, true);
  assert.equal(collapsedMetrics.railHidden, false);
  assert.equal(collapsedMetrics.railExpanded, 'false');
  assert.equal(collapsedMetrics.toggleExpanded, 'false');
  assert.ok(collapsedMetrics.wsWidth > expandedMetrics.wsWidth + 200, `收起左栏后对话工作区应大幅加宽（${expandedMetrics.wsWidth} -> ${collapsedMetrics.wsWidth}）`);
  assert.match(collapsedMetrics.railText, /1/);
  assert.equal(collapsedMetrics.overflowX, false);

  // 3) 刷新页面后收起状态持久保持（左栏仍收起，默认调度会话直接在宽阔工作区可见）
  await page.reload();
  await page.getByRole('button', { name: /会话管理/ }).click();
  await page.locator('.session-card[data-session="sess-web-fullwidth"]').waitFor();
  const persisted = await page.evaluate(() => ({
    hasCollapsedClass: document.querySelector('.session-layout').classList.contains('is-sidebar-collapsed'),
    railHidden: document.getElementById('session-sidebar-rail').hidden,
  }));
  assert.equal(persisted.hasCollapsedClass, true, '刷新后左侧会话栏收起状态必须保持');
  assert.equal(persisted.railHidden, false);

  // 4) 左收起 + 展开右侧插件 = 对话与插件双大屏并排
  await page.locator('.session-plugin-trigger').click();
  await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();
  await page.locator('[data-plugin-open="design-canvas"]').click();
  await page.locator('#session-plugin-pane[data-plugin-state="panel-open"]').waitFor();
  const dualWide = await page.evaluate(() => {
    const bodyW = Math.round(document.getElementById('session-workspace-body').getBoundingClientRect().width);
    const paneW = Math.round(document.getElementById('session-plugin-pane').getBoundingClientRect().width);
    return { bodyW, paneW, overflowX: document.documentElement.scrollWidth > window.innerWidth + 2 };
  });
  assert.ok(dualWide.bodyW >= 600, `双大屏对话区应宽敞（实际 ${dualWide.bodyW}px）`);
  assert.ok(dualWide.paneW >= 540, `双大屏插件区应宽敞（实际 ${dualWide.paneW}px）`);
  assert.equal(dualWide.overflowX, false);

  // 5) 点击窄轨展开左侧会话栏 -> 超宽三栏同开无溢出
  await page.locator('#session-sidebar-rail').click();
  const threePane = await page.evaluate(() => ({
    hasCollapsedClass: document.querySelector('.session-layout').classList.contains('is-sidebar-collapsed'),
    sidebarHidden: document.getElementById('session-sidebar').hidden,
    paneVisible: !document.getElementById('session-plugin-pane').hidden,
    overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
  }));
  assert.equal(threePane.hasCollapsedClass, false);
  assert.equal(threePane.sidebarHidden, false);
  assert.equal(threePane.paneVisible, true);
  assert.equal(threePane.overflowX, false);

  assert.deepEqual(pageErrors, [], `网页端不应出现未捕获异常：${pageErrors.join('; ')}`);
});

test('浏览器（手机 App）：无面板不误滑、启用带面板插件后左右横滑与胶囊/系统返回防沙箱吞手势', async t => {
  const launched = await launchTestBrowser();
  if (launched.skipped) { t.skip(launched.skipped); return; }
  const browser = launched;
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-swipe-plugin-'));
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const { canvasFixture, noPanelFixture, flakyFixture, flakyFlag } = writeFixtures(root);
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const OWNER_SECRET = 'mobile-owner-secret-never-leak-777';
  const sessionRecord = {
    id: 'sess-mobile-swipe',
    kind: 'normal',
    project: repo,
    cwd: repo,
    title: '手机端插件横滑测试',
    status: 'idle',
    busy: false,
    prompt: '验证手机端对话与插件横滑',
    messages: [
      { role: 'user', text: '看一下画板面板', at: '2026-12-11T10:00:00Z' },
      { role: 'agent', text: '已准备好面板与横向代码块：\nconst veryLongLine = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";', at: '2026-12-11T10:00:02Z' },
    ],
    queue: [],
    createdAt: '2026-12-11T10:00:00Z',
    updatedAt: '2026-12-11T10:00:02Z',
  };
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: OWNER_SECRET,
    host: '127.0.0.1',
    root,
    rulesFile,
    deviceAuth,
    projectRoots: [root],
  }, {
    async list() { return [sessionRecord]; },
    async listArchived() { return []; },
    dispose() {},
  });
  const url = await listen(server);
  t.after(async () => {
    await browser.close();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  // 初始仅预置无面板插件 + 停用态带面板插件 -> 手机端此时无已启用带面板插件！
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'github-mcp', name: 'GitHub 工具箱', transport: 'stdio', command: process.execPath, args: [noPanelFixture], hasPanel: false, enabled: true }),
  });
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'design-canvas', name: '设计画布', transport: 'stdio', command: process.execPath, args: [canvasFixture], hasPanel: true, panelUri: 'ui://design-canvas/panel', enabled: false }),
  });
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'flaky-panel', name: '故障画布', transport: 'stdio', command: process.execPath, args: [flakyFixture], hasPanel: true, panelUri: 'ui://flaky-panel/panel', enabled: false }),
  });

  const qr = deviceAuth.createBinding();
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });

  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(qr.qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });

  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().waitFor({ state: 'visible' });
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-composer-input').waitFor({ state: 'visible' });

  // 等插件列表加载完毕
  await page.waitForFunction(() => document.querySelector('.sessions-plugins-btn')?.dataset.loaded === 'true', null, { timeout: 5000 });

  // 1) 无已启用带面板插件：顶部胶囊隐藏、横滑未武装，左滑不切页也不残留位移
  const noPanelBefore = await page.evaluate(() => ({
    capsuleHidden: document.querySelector('.sessions-plugin-capsule')?.hidden,
    swipeEnabled: document.querySelector('.sessions-detail-pager')?.dataset.swipeEnabled,
    activePage: document.querySelector('.sessions-detail-pager')?.dataset.activePage,
  }));
  assert.equal(noPanelBefore.capsuleHidden, true, '无已启用带面板插件时顶部双页胶囊应隐藏');
  assert.equal(noPanelBefore.swipeEnabled, 'false');
  assert.equal(noPanelBefore.activePage, 'chat');

  // 模拟左滑手势：不应切换也不应触发位移
  await page.evaluate(() => {
    const target = document.querySelector('.sessions-message-window');
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 10, pointerType: 'touch', clientX: 320, clientY: 360 }));
    target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 10, pointerType: 'touch', clientX: 100, clientY: 362 }));
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 10, pointerType: 'touch', clientX: 100, clientY: 362 }));
  });
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage), 'chat');

  // 2) 点击顶栏 🔌 启用「设计画布」带面板插件 -> 胶囊出现、横滑激活
  await page.locator('.sessions-plugins-btn').click();
  await page.locator('.sessions-plugin-sheet').waitFor({ state: 'visible' });
  await page.locator('.sessions-plugin-sheet [data-mobile-plugin-toggle="design-canvas"]').click();
  await page.waitForFunction(() => document.querySelector('.sessions-plugin-capsule')?.hidden === false, null, { timeout: 5000 });
  await page.locator('.sessions-plugin-sheet .sessions-plugin-sheet-close').click();

  // 先写草稿，用于验证来回切页草稿与定高完整保留
  const draftText = '手机草稿：继续细化第 2 屏';
  await page.locator('.sessions-composer-input').fill(draftText);

  // 3) 向左滑切到插件面板页
  await page.evaluate(() => {
    const target = document.querySelector('.sessions-message-window');
    target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 330, clientY: 380 }));
    target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 382 }));
    target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 382 }));
  });
  await page.waitForFunction(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage === 'panel', null, { timeout: 5000 });
  await page.locator('.sessions-plugin-frame').waitFor({ state: 'attached', timeout: 5000 });

  // 验证隔离沙箱 iframe 属性、安全隔离、握手、工具调用与消息回传草稿
  const frameAttrs = await page.evaluate(() => {
    const iframe = document.querySelector('.sessions-plugin-frame');
    return {
      sandbox: iframe?.getAttribute('sandbox') || '',
      referrerPolicy: iframe?.getAttribute('referrerpolicy') || '',
      hasContentSource: Boolean(iframe?.getAttribute('src') || iframe?.getAttribute('srcdoc')),
      hasOwnerLeak: document.documentElement.innerHTML.includes('mobile-owner-secret-never-leak-777'),
    };
  });
  assert.equal(frameAttrs.sandbox, 'allow-scripts', '手机端沙箱 iframe 严禁 allow-same-origin');
  assert.equal(frameAttrs.referrerPolicy, 'no-referrer');
  assert.equal(frameAttrs.hasContentSource, true);
  assert.equal(frameAttrs.hasOwnerLeak, false);

  const frame = page.frameLocator('.sessions-plugin-frame');
  await frame.locator('#iso-check', { hasText: 'SANDBOX_ISOLATED_OK' }).waitFor({ timeout: 5000 });
  await frame.locator('#init-check', { hasText: 'HANDSHAKE_OK:design-canvas' }).waitFor({ timeout: 5000 });
  await frame.locator('#btn-call-tool').click();
  await frame.locator('#tool-result', { hasText: 'TOOL_OK:selected:B-clear' }).waitFor({ timeout: 5000 });
  await frame.locator('#btn-send-msg').click();
  await page.waitForFunction(expected => {
    const val = document.querySelector('.sessions-composer-input')?.value || '';
    return val.includes(expected) && val.includes('已选画板方案 B');
  }, draftText, { timeout: 5000 });

  // 4) 防画板沙箱吞手势：在顶部胶囊栏向右滑秒回对话页（保留草稿与定高）
  await page.evaluate(() => {
    const capsule = document.querySelector('.sessions-plugin-capsule');
    capsule.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 60, clientY: 80 }));
    capsule.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 280, clientY: 82 }));
    capsule.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12, pointerType: 'touch', clientX: 280, clientY: 82 }));
  });
  await page.waitForFunction(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage === 'chat', null, { timeout: 3000 });

  // 点击顶部胶囊再次切到插件页，并验证系统返回键（autoloop:back）优先回到对话页而不退回列表
  await page.locator('.sessions-plugin-capsule [data-detail-page="panel"]').click();
  await page.waitForFunction(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage === 'panel');
  await page.evaluate(() => { window.dispatchEvent(new Event('autoloop:back')); });
  await page.waitForFunction(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage === 'chat');
  const stillInDetail = await page.evaluate(() => ({
    detailVisible: !document.querySelector('.sessions-view[data-view="detail"]').hidden,
    draft: document.querySelector('.sessions-composer-input')?.value || '',
  }));
  assert.equal(stillInDetail.detailVisible, true, '在插件页按系统返回应先回对话页，不直接退回会话列表');
  assert.ok(stillInDetail.draft.includes(draftText), '来回切换对话与插件后草稿必须保留');

  // 5) 崩溃插件容错 + 重连恢复：不影响文字会话与草稿
  await page.locator('.sessions-plugins-btn').click();
  await page.locator('.sessions-plugin-sheet [data-mobile-plugin-toggle="flaky-panel"]').click();
  await page.waitForFunction(() => document.querySelector('[data-mobile-plugin-open="flaky-panel"]')?.disabled === false, null, { timeout: 5000 });
  await page.locator('[data-mobile-plugin-open="flaky-panel"]').click();
  await page.waitForFunction(() => document.querySelector('.sessions-plugin-pane')?.dataset.pluginState === 'error', null, { timeout: 5000 });
  assert.ok((await page.evaluate(() => document.querySelector('.sessions-composer-input')?.value || '')).includes(draftText));
  writeFileSync(flakyFlag, 'ok');
  await page.locator('[data-mobile-plugin-retry="flaky-panel"]').click();
  await frame.locator('#recovered-ok', { hasText: 'MOBILE_RECOVERED_OK' }).waitFor({ timeout: 5000 });

  // 6) 停用全部带面板插件 -> 自动回单页纯对话，胶囊隐藏，横滑关闭
  await page.locator('.sessions-plugins-btn').click();
  await page.locator('.sessions-plugin-sheet [data-mobile-plugin-toggle="design-canvas"]').click();
  await page.locator('.sessions-plugin-sheet [data-mobile-plugin-toggle="flaky-panel"]').click();
  await page.waitForFunction(() => document.querySelector('.sessions-plugin-capsule')?.hidden === true, null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-detail-pager')?.dataset.activePage), 'chat');
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-detail-pager')?.dataset.swipeEnabled), 'false');

  assert.deepEqual(pageErrors, [], `手机端不应出现未捕获异常：${pageErrors.join('; ')}`);
});
