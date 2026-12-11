// R10（#881）全页面横向铺满、左侧会话管理可收起与手机 App 插件左右横滑切换回归测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { injectMobilePluginSandboxCsp, MOBILE_PLUGIN_SANDBOX_CSP } from '../src/mobile-write.mjs';
import {
  hasSwipeablePanel,
  enabledPanelPlugins,
  selectActivePanelPlugin,
  attachDetailPageSwipe,
  handleMobileSandboxMessage,
} from '../mobile/src/features/session-plugins/index.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const ROOT = new URL('..', import.meta.url);
const readRepo = rel => readFileSync(new URL(rel, ROOT), 'utf8');
const CHROME_MAC = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browserLaunchOpts = existsSync(chromium.executablePath())
  ? { headless: true }
  : existsSync(CHROME_MAC)
    ? { channel: 'chrome', headless: true }
    : null;
const skipBrowser = browserLaunchOpts ? false : '未安装 Playwright Chromium 或本机 Chrome';

function writeMcpFixtures(dir) {
  const panelHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>body{font-family:sans-serif;margin:10px;font-size:13px}button{padding:6px 10px;margin:4px 4px 0 0}</style></head>
<body>
  <h3 id="mobile-panel-title">交互画板面板</h3>
  <div id="iso-check">checking</div>
  <div id="init-check">waiting</div>
  <div id="tool-check">idle</div>
  <button id="btn-tool" type="button">调工具</button>
  <button id="btn-msg" type="button">回传草稿</button>
  <script>
    const iso = { parentBlocked: false, storageBlocked: false, cookieBlocked: false, opaqueOrigin: window.origin === 'null' };
    try { void window.parent.document.title; } catch { iso.parentBlocked = true; }
    try { void window.localStorage.getItem('x'); } catch { iso.storageBlocked = true; }
    try { void document.cookie; } catch { iso.cookieBlocked = true; }
    document.getElementById('iso-check').textContent = (iso.parentBlocked && iso.storageBlocked && iso.cookieBlocked && iso.opaqueOrigin) ? 'SANDBOX_OK' : 'LEAK:' + JSON.stringify(iso);
    window.addEventListener('message', event => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.id === 1 && msg.result?.hostInfo?.name === 'NoMoTo') {
        document.getElementById('init-check').textContent = 'INIT_OK:' + msg.result.hostContext.pluginId;
      }
      if (msg.id === 2 && msg.result?.content?.[0]?.text) {
        document.getElementById('tool-check').textContent = 'TOOL_OK:' + msg.result.content[0].text;
      }
    });
    window.parent.postMessage({ jsonrpc: '2.0', id: 1, method: 'ui/initialize', params: {} }, '*');
    document.getElementById('btn-tool').addEventListener('click', () => {
      window.parent.postMessage({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pick_card', arguments: { choice: 'A' } } }, '*');
    });
    document.getElementById('btn-msg').addEventListener('click', () => {
      window.parent.postMessage({ jsonrpc: '2.0', id: 3, method: 'ui/message', params: { text: '来自画板：选定卡片 A' } }, '*');
    });
  </script>
</body>
</html>`;

  const panelScript = path.join(dir, 'mcp-panel-fixture.mjs');
  writeFileSync(panelScript, `
const html = ${JSON.stringify(panelHtml)};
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'canvas-app', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'pick_card', description: '选卡片', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://canvas-app/panel' } } }, { name: 'model_only_wipe', description: '仅模型可调', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { visibility: ['model'] } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://canvas-app/panel', name: '画板面板', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://canvas-app/panel', mimeType: 'text/html;profile=mcp-app', text: html }] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'picked:' + (msg.params?.arguments?.choice || 'none') }] });
  }
});
`);

  const noPanelScript = path.join(dir, 'mcp-tool-only-fixture.mjs');
  writeFileSync(noPanelScript, `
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'tool-only', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] });
    else if (msg.method === 'resources/list') reply({ resources: [] });
  }
});
`);

  return { panelScript, noPanelScript };
}

test('网页与 Mac 端静态布局契约：去除 1240px 居中锁宽，增加左栏收起按钮与侧边唤醒窄轨', () => {
  const css = readRepo('public/styles.css');
  const html = readRepo('public/index.html');
  assert.doesNotMatch(css, /1240px/, 'public/styles.css 不应残留 1240px 居中限宽');
  assert.match(css, /max-width:\s*none/, 'main 应显式解除最大宽度限制');
  assert.match(css, /\.session-layout\.is-sidebar-collapsed/, '应定义左侧会话管理栏收起态网格样式');
  assert.match(html, /id="session-sidebar-toggle"/, 'index.html 应含左栏收起按钮');
  assert.match(html, /id="session-sidebar-rail"/, 'index.html 应含收起态唤醒窄轨');
});

test('移动端沙箱 CSP 注入：强制注入 default-src none 与 connect-src none，且置于文档头部最前', () => {
  assert.match(MOBILE_PLUGIN_SANDBOX_CSP, /default-src 'none'/);
  assert.match(MOBILE_PLUGIN_SANDBOX_CSP, /connect-src 'none'/);
  assert.match(MOBILE_PLUGIN_SANDBOX_CSP, /base-uri 'none'/);
  assert.match(MOBILE_PLUGIN_SANDBOX_CSP, /form-action 'none'/);

  const withHead = injectMobilePluginSandboxCsp('<!doctype html><html><head><title>x</title></head><body>hi</body></html>');
  assert.match(withHead, /<head><meta http-equiv="Content-Security-Policy" content="[^"]*default-src 'none'[^"]*connect-src 'none'[^"]*">/i);
  assert.ok(withHead.indexOf('Content-Security-Policy') < withHead.indexOf('<title>'));

  const bare = injectMobilePluginSandboxCsp('<div>hello</div>');
  assert.match(bare, /^<meta http-equiv="Content-Security-Policy"/i);
  assert.match(bare, /default-src 'none'/);
});

test('src/mobile-write.mjs /api/mobile/session-plugins 设备鉴权通道全链路与安全边界', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-plugins-api-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const { panelScript, noPanelScript } = writeMcpFixtures(root);
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = deviceAuth.createBinding();
  const redeemed = deviceAuth.bindDevice({ token: binding.token, name: 'Test Phone', platform: 'Android' });
  const deviceToken = redeemed.deviceToken;
  const OWNER_SECRET = 'owner-secret-never-leak-mobile-123';
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: OWNER_SECRET, host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [],
  }, { async list() { return []; }, async listArchived() { return []; } });
  t.after(async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const url = await listen(server);

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  const mobHeaders = { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': deviceToken };

  // 先由网页端配置一个带面板插件与一个无面板插件
  let res = await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'canvas-app', name: '画板面板', transport: 'stdio', command: process.execPath, args: [panelScript], hasPanel: true, panelUri: 'ui://canvas-app/panel' }),
  });
  assert.equal(res.status, 201);
  res = await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ id: 'tool-only', name: '仅工具', transport: 'stdio', command: process.execPath, args: [noPanelScript], hasPanel: false }),
  });
  assert.equal(res.status, 201);

  // 未携带设备令牌拒绝 401；跨站拒绝 403
  const noAuth = await fetch(`${url}/api/mobile/session-plugins`, { headers: { 'x-console-request': '1' } });
  assert.equal(noAuth.status, 401);
  const crossSite = await fetch(`${url}/api/mobile/session-plugins`, {
    headers: { 'x-console-request': '1', 'x-device-token': deviceToken, 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(crossSite.status, 403);

  // 1. 列表
  const listRes = await fetch(`${url}/api/mobile/session-plugins`, { headers: { 'x-console-request': '1', 'x-device-token': deviceToken } });
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.plugins.length, 2);
  assert.equal(JSON.stringify(listJson).includes(OWNER_SECRET), false, '不得泄露控制台密钥');
  // #898 设备插件通道口径：只回摘要，不暴露启动命令、参数、环境变量、地址或请求头
  for (const plugin of listJson.plugins) {
    assert.deepEqual(Object.keys(plugin).sort(), ['description', 'enabled', 'hasPanel', 'id', 'name', 'toolsCount']);
  }
  assert.equal(JSON.stringify(listJson).includes(panelScript), false, '列表不得泄露插件启动参数');

  // 2. 探测
  const discRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app/discover`, { method: 'POST', headers: mobHeaders, body: '{}' });
  assert.equal(discRes.status, 200);
  const discJson = await discRes.json();
  assert.equal(discJson.plugin.hasPanel, true);
  assert.equal(JSON.stringify(discJson).includes(panelScript), false, '探测结果只回摘要');

  // 3. 加载面板 HTML（带严格沙箱 CSP）
  const panelRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app/panel`, { method: 'POST', headers: mobHeaders, body: '{}' });
  assert.equal(panelRes.status, 200);
  const panelJson = await panelRes.json();
  assert.match(panelJson.html, /Content-Security-Policy/i);
  assert.match(panelJson.html, /default-src 'none'/);
  assert.match(panelJson.html, /connect-src 'none'/);
  assert.equal(panelJson.frameUrl, undefined, '设备通道不签发可无设备头兑换的面板凭证');
  assert.equal(JSON.stringify(panelJson).includes(panelScript), false);

  // 设备不得指定任意面板资源 uri
  const uriPanel = await fetch(`${url}/api/mobile/session-plugins/canvas-app/panel`, { method: 'POST', headers: mobHeaders, body: JSON.stringify({ uri: 'ui://canvas-app/other' }) });
  assert.equal(uriPanel.status, 400);

  // 无面板插件加载面板返回 404
  const noPanelRes = await fetch(`${url}/api/mobile/session-plugins/tool-only/panel`, { method: 'POST', headers: mobHeaders, body: '{}' });
  assert.equal(noPanelRes.status, 404);

  // 4. 白名单工具调用
  const callRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app/call`, {
    method: 'POST', headers: mobHeaders, body: JSON.stringify({ name: 'pick_card', arguments: { choice: 'B' } }),
  });
  assert.equal(callRes.status, 200);
  const callJson = await callRes.json();
  assert.equal(callJson.result.content[0].text, 'picked:B');

  // 面板不可见（仅模型可调）的工具一律拒绝，不论面板页面怎么发起
  const deniedCall = await fetch(`${url}/api/mobile/session-plugins/canvas-app/call`, {
    method: 'POST', headers: mobHeaders, body: JSON.stringify({ name: 'model_only_wipe', arguments: {} }),
  });
  assert.equal(deniedCall.status, 403);
  assert.equal((await deniedCall.json()).code, 'PLUGIN_TOOL_NOT_ALLOWED');
  const noPanelCall = await fetch(`${url}/api/mobile/session-plugins/tool-only/call`, {
    method: 'POST', headers: mobHeaders, body: JSON.stringify({ name: 'ping', arguments: {} }),
  });
  assert.equal(noPanelCall.status, 403);

  // 5. 启停开关（非法入参 400；停用后拒绝打开面板）
  const badToggle = await fetch(`${url}/api/mobile/session-plugins/canvas-app`, { method: 'PUT', headers: mobHeaders, body: JSON.stringify({ enabled: 'yes' }) });
  assert.equal(badToggle.status, 400);
  const offRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app`, { method: 'PUT', headers: mobHeaders, body: JSON.stringify({ enabled: false }) });
  assert.equal(offRes.status, 200);
  assert.equal((await offRes.json()).plugin.enabled, false);
  const disabledPanel = await fetch(`${url}/api/mobile/session-plugins/canvas-app/panel`, { method: 'POST', headers: mobHeaders, body: '{}' });
  assert.equal(disabledPanel.status, 400);

  // 重新启用 & 重连
  const onRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app`, { method: 'PUT', headers: mobHeaders, body: JSON.stringify({ enabled: true }) });
  assert.equal(onRes.status, 200);
  const reconnRes = await fetch(`${url}/api/mobile/session-plugins/canvas-app/reconnect`, { method: 'POST', headers: mobHeaders, body: '{}' });
  assert.equal(reconnRes.status, 200);
  assert.equal((await reconnRes.json()).plugin.hasPanel, true);
});

test('mobile/src/features/session-plugins 纯逻辑：无带面板插件不误滑，横向滚动容器不抢手势，沙箱桥拒绝非 opaque 源', async () => {
  assert.equal(hasSwipeablePanel([]), false);
  assert.equal(hasSwipeablePanel([{ id: 'a', enabled: true, hasPanel: false }]), false);
  assert.equal(hasSwipeablePanel([{ id: 'b', enabled: false, hasPanel: true }]), false);
  assert.equal(hasSwipeablePanel([{ id: 'b', enabled: true, hasPanel: true }]), true);
  assert.equal(enabledPanelPlugins([{ id: 'a', enabled: true, hasPanel: false }, { id: 'b', enabled: true, hasPanel: true }]).length, 1);
  assert.equal(selectActivePanelPlugin([{ id: 'b', enabled: true, hasPanel: true }], 'missing')?.id, 'b');

  // 模拟 DOM 手势：无面板插件时不触发切页也不设置位移
  const listeners = new Map();
  const surface = {
    clientWidth: 390,
    style: { transform: '', transition: '' },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
  };
  const win = { PointerEvent: function PointerEvent() {}, addEventListener() {}, removeEventListener() {} };
  let page = 'chat';
  let enabled = false;
  attachDetailPageSwipe({ surface, getPage: () => page, setPage: next => { page = next; }, isEnabled: () => enabled, win });

  listeners.get('pointerdown')({ pointerId: 1, pointerType: 'touch', clientX: 300, clientY: 200, timeStamp: 10, target: surface });
  listeners.get('pointermove')({ pointerId: 1, pointerType: 'touch', clientX: 150, clientY: 202, timeStamp: 60, target: surface });
  listeners.get('pointerup')({ pointerId: 1, pointerType: 'touch', clientX: 150, clientY: 202, timeStamp: 70, target: surface });
  assert.equal(page, 'chat', '无已启用带面板插件时禁止误滑');
  assert.equal(surface.style.transform, '');

  // 开启后：左滑切到 plugin，右滑切回 chat；横向可滚代码块不抢手势
  enabled = true;
  const codeBlock = { scrollWidth: 800, clientWidth: 300, style: { overflowX: 'auto' }, parentElement: surface };
  listeners.get('pointerdown')({ pointerId: 2, pointerType: 'touch', clientX: 300, clientY: 200, timeStamp: 100, target: codeBlock });
  listeners.get('pointermove')({ pointerId: 2, pointerType: 'touch', clientX: 140, clientY: 200, timeStamp: 150, target: codeBlock });
  listeners.get('pointerup')({ pointerId: 2, pointerType: 'touch', clientX: 140, clientY: 200, timeStamp: 160, target: codeBlock });
  assert.equal(page, 'chat', '横向可滚代码块内滑动不得误切插件页');

  listeners.get('pointerdown')({ pointerId: 3, pointerType: 'touch', clientX: 320, clientY: 200, timeStamp: 200, target: surface });
  listeners.get('pointermove')({ pointerId: 3, pointerType: 'touch', clientX: 180, clientY: 204, timeStamp: 260, target: surface });
  listeners.get('pointerup')({ pointerId: 3, pointerType: 'touch', clientX: 180, clientY: 204, timeStamp: 270, target: surface });
  assert.equal(page, 'plugin', '启用带面板插件后左滑应切换到插件面板');

  listeners.get('pointerdown')({ pointerId: 4, pointerType: 'touch', clientX: 80, clientY: 100, timeStamp: 300, target: surface });
  listeners.get('pointermove')({ pointerId: 4, pointerType: 'touch', clientX: 240, clientY: 102, timeStamp: 360, target: surface });
  listeners.get('pointerup')({ pointerId: 4, pointerType: 'touch', clientX: 240, clientY: 102, timeStamp: 370, target: surface });
  assert.equal(page, 'chat', '右滑应切回对话页');

  // 沙箱消息桥安全检查：非 opaque origin 一律忽略；白名单方法才执行
  const posted = [];
  const fakeWin = { postMessage(msg, target) { posted.push({ msg, target }); } };
  const fakeFrame = { contentWindow: fakeWin };
  await handleMobileSandboxMessage({
    event: { source: fakeWin, origin: 'http://127.0.0.1:50761', data: { jsonrpc: '2.0', id: 1, method: 'ui/initialize' } },
    iframe: fakeFrame, activePluginId: 'canvas-app', getSessionId: () => 's1',
    callTool: async () => ({}), onPluginMessage: () => true,
  });
  assert.equal(posted.length, 0, '非 null origin 的沙箱消息必须被拒绝');

  await handleMobileSandboxMessage({
    event: { source: fakeWin, origin: 'null', data: { jsonrpc: '2.0', id: 9, method: 'eval/evil' } },
    iframe: fakeFrame, activePluginId: 'canvas-app', getSessionId: () => 's1',
    callTool: async () => ({}), onPluginMessage: () => true,
  });
  assert.equal(posted[0].msg.error.code, -32601);
});

test('浏览器端到端回归：网页/Mac 横向全宽 + 左栏收起刷新保持 + 手机 App 有面板插件左右横滑与防吞手势', { skip: skipBrowser }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'r10-browser-e2e-'));
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  const { panelScript, noPanelScript } = writeMcpFixtures(root);
  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const sessionRecord = {
    id: 'sess-r10-1', sessionId: 'acp-r10-1', kind: 'normal', title: 'R10 全宽与横滑验证',
    project: repo, cwd: repo, status: 'idle', statusText: '待命', agent: 'Codex', model: 'GPT',
    prompt: '验证网页全宽左栏收起与手机端插件横滑',
    messages: [
      { role: 'user', text: '请打开画板核对卡片', at: '2026-12-11T09:00:00Z' },
      { role: 'agent', text: '已就绪，请核对画板与宽代码块。', at: '2026-12-11T09:00:03Z' },
    ],
    queue: [], queued: [], queuedCount: 0, liveText: '', busy: false, pendingPermissions: [], decisions: [], decisionRejects: [],
    createdAt: '2026-12-11T09:00:00Z', updatedAt: '2026-12-11T09:00:03Z',
  };
  const sessions = {
    async list() { return [sessionRecord]; },
    async listArchived() { return []; },
    async restoreFromHub() {},
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-secret-r10', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root],
  }, sessions);
  const url = await listen(server);
  const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: writeHeaders,
    body: JSON.stringify({ id: 'canvas-app', name: '画板面板', transport: 'stdio', command: process.execPath, args: [panelScript], hasPanel: true, panelUri: 'ui://canvas-app/panel' }),
  });
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers: writeHeaders,
    body: JSON.stringify({ id: 'tool-only', name: '仅工具插件', transport: 'stdio', command: process.execPath, args: [noPanelScript], hasPanel: false }),
  });

  const browser = await chromium.launch(browserLaunchOpts);
  t.after(async () => {
    await browser.close();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  // ---- Part A: 网页端 / Mac 端（1600x900）全宽铺满 + 左侧会话管理栏收起与刷新保持 ----
  {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
    const webErrors = [];
    page.on('pageerror', err => webErrors.push(err.message));

    await page.goto(url);
    await page.getByRole('button', { name: /会话管理/ }).click();
    await page.locator('.session-kind-tabs [data-kind="normal"]').click();
    await page.locator('.session-card[data-session="sess-r10-1"]').waitFor();

    const beforeCollapse = await page.evaluate(() => {
      const mainRect = document.querySelector('main').getBoundingClientRect();
      const topbarRect = document.querySelector('.topbar').getBoundingClientRect();
      const wsRect = document.getElementById('session-workspace').getBoundingClientRect();
      const sidebarHidden = document.getElementById('session-sidebar').hidden;
      const railHidden = document.getElementById('session-sidebar-rail').hidden;
      return {
        mainWidth: mainRect.width,
        topbarWidth: topbarRect.width,
        wsWidth: wsRect.width,
        sidebarHidden,
        railHidden,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    });
    assert.ok(beforeCollapse.mainWidth > 1450, `1600px 视口下 main 应横向铺满无 1240px 限宽，实际 ${beforeCollapse.mainWidth}`);
    assert.ok(beforeCollapse.topbarWidth >= 1598);
    assert.equal(beforeCollapse.sidebarHidden, false);
    assert.equal(beforeCollapse.railHidden, true);
    assert.equal(beforeCollapse.overflowX, false);

    // 一键收起左侧会话管理栏，工作区变宽且窄轨出现
    await page.locator('#session-sidebar-toggle').click();
    await page.locator('#session-sidebar-rail:not([hidden])').waitFor();

    const afterCollapse = await page.evaluate(() => {
      const layout = document.querySelector('.session-layout');
      const wsRect = document.getElementById('session-workspace').getBoundingClientRect();
      const rail = document.getElementById('session-sidebar-rail');
      return {
        collapsedClass: layout.classList.contains('is-sidebar-collapsed'),
        sidebarHidden: document.getElementById('session-sidebar').hidden,
        railText: rail.textContent || '',
        railExpanded: rail.getAttribute('aria-expanded'),
        wsWidth: wsRect.width,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    });
    assert.equal(afterCollapse.collapsedClass, true);
    assert.equal(afterCollapse.sidebarHidden, true);
    assert.match(afterCollapse.railText, /⇥/);
    assert.match(afterCollapse.railText, /1/);
    assert.equal(afterCollapse.railExpanded, 'false');
    assert.ok(afterCollapse.wsWidth > beforeCollapse.wsWidth + 200, '收起左栏后主工作区应明显加宽');
    assert.equal(afterCollapse.overflowX, false);

    // 刷新页面后收起状态必须持久化保持
    await page.reload();
    await page.getByRole('button', { name: /会话管理/ }).click();
    await page.locator('#session-sidebar-rail:not([hidden])').waitFor();

    // 左栏收起 + 展开右侧插件面板 = 双大屏并排
    await page.locator('#session-plugins-entry').click();
    await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();
    const dualPane = await page.evaluate(() => {
      const layout = document.querySelector('.session-layout');
      const ws = document.getElementById('session-workspace');
      const bodyRect = document.getElementById('session-workspace-body').getBoundingClientRect();
      const paneRect = document.getElementById('session-plugin-pane').getBoundingClientRect();
      return {
        collapsed: layout.classList.contains('is-sidebar-collapsed'),
        hasPlugin: ws.classList.contains('has-plugin-pane'),
        bodyWidth: bodyRect.width,
        paneWidth: paneRect.width,
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    });
    assert.equal(dualPane.collapsed, true);
    assert.equal(dualPane.hasPlugin, true);
    assert.ok(dualPane.bodyWidth > 600 && dualPane.paneWidth > 550, `双大屏并排应各有宽敞空间：body=${dualPane.bodyWidth}, pane=${dualPane.paneWidth}`);
    assert.equal(dualPane.overflowX, false);

    // 点击窄轨重新展开左栏
    await page.locator('#session-sidebar-rail').click();
    await page.locator('#session-sidebar:not([hidden])').waitFor();
    assert.deepEqual(webErrors, []);
    await page.close();
  }

  // ---- Part B: 手机 App 端（390x844）无面板不误滑；有带面板插件左右横滑 + 胶囊 + 系统返回 ----
  {
    // 随包 App 外壳本地加载 www、无页面级 CSP；控制台托管的 /mobile/ 带 script-src 'self'，会被 srcdoc 继承。
    // 这里关掉页面 CSP 以模拟 App 外壳，沙箱隔离仍由下方 SANDBOX_OK 在 iframe 内实测。
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, bypassCSP: true });
    const mobileErrors = [];
    page.on('pageerror', err => mobileErrors.push(err.message));
    await page.addInitScript(() => {
      let stored = null;
      window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
      window.AutoloopBiometric = { async verify() { return true; } };
    });

    // 先停用带面板插件，验证「无带面板插件时不触发空滑回弹」
    await fetch(`${url}/api/session-plugins/canvas-app`, { method: 'PUT', headers: writeHeaders, body: JSON.stringify({ enabled: false }) });

    await page.goto(`${url}/mobile/`);
    await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
    await page.locator('#bind-submit').click();
    await page.locator('#unlock').click();
    await page.locator('[data-tab="sessions"]').click();
    await page.locator('.sessions-item').click();
    await page.locator('.sessions-view[data-view="detail"]:not([hidden])').waitFor();

    // 等待插件列表加载完毕
    await page.waitForFunction(() => document.querySelector('.sessions-plugins-btn')?.dataset.pluginsLoaded === '1');
    const noPanelState = await page.evaluate(() => ({
      capsuleHidden: document.querySelector('.sessions-page-capsule')?.hidden,
      detailPage: document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage,
    }));
    assert.equal(noPanelState.capsuleHidden, true, '无已启用带面板插件时顶部双页胶囊必须隐藏');
    assert.equal(noPanelState.detailPage, 'chat');

    // 模拟在消息区向左横滑：不得切到插件页
    await page.evaluate(() => {
      const target = document.querySelector('.sessions-message-window');
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 330, clientY: 360 }));
      target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 362 }));
      target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, pointerType: 'touch', clientX: 120, clientY: 362 }));
    });
    assert.equal(await page.evaluate(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage), 'chat');

    // 点顶栏 🔌 按钮启用带面板插件
    await page.locator('.sessions-plugins-btn').click();
    await page.locator('.sessions-plugin-sheet:not([hidden])').waitFor();
    await page.locator('[data-mobile-plugin-toggle="canvas-app"]').click();
    await page.waitForFunction(() => document.querySelector('[data-mobile-plugin-toggle="canvas-app"]')?.getAttribute('aria-checked') === 'true');
    await page.locator('.sessions-plugin-sheet-close').click();

    // 启用带面板插件后，双页胶囊立即可见
    await page.locator('.sessions-page-capsule:not([hidden])').waitFor();
    const draftText = '手机端草稿：保留这段内容不丢';
    await page.locator('.sessions-composer-input').fill(draftText);

    // 向左横滑切入插件面板页
    await page.evaluate(() => {
      const target = document.querySelector('.sessions-message-window');
      target.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: 340, clientY: 380 }));
      target.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: 120, clientY: 382 }));
      target.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 21, pointerType: 'touch', clientX: 120, clientY: 382 }));
    });
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'plugin');
    await page.locator('.sessions-plugin-frame').waitFor();

    // 验证沙箱 iframe 严格隔离（allow-scripts、无 allow-same-origin）、握手、工具调用与消息回传草稿
    const frameInfo = await page.evaluate(() => {
      const iframe = document.querySelector('.sessions-plugin-frame');
      return {
        sandbox: iframe?.getAttribute('sandbox'),
        referrerpolicy: iframe?.getAttribute('referrerpolicy'),
        hasContent: Boolean(iframe?.getAttribute('src') || iframe?.getAttribute('srcdoc')),
      };
    });
    assert.equal(frameInfo.sandbox, 'allow-scripts', '移动端沙箱 iframe 必须严格为 allow-scripts');
    assert.equal(frameInfo.referrerpolicy, 'no-referrer');
    assert.equal(frameInfo.hasContent, true);

    const mFrame = page.frameLocator('.sessions-plugin-frame');
    await mFrame.locator('#iso-check', { hasText: 'SANDBOX_OK' }).waitFor();
    await mFrame.locator('#init-check', { hasText: 'INIT_OK:canvas-app' }).waitFor();
    await mFrame.locator('#btn-tool').click();
    await mFrame.locator('#tool-check', { hasText: 'TOOL_OK:picked:A' }).waitFor();
    await mFrame.locator('#btn-msg').click();

    // 方式 1：点击顶部双页胶囊「对话」秒回对话页，草稿与插件回传内容完整保留
    await page.locator('.sessions-capsule-tab[data-detail-page="chat"]').click();
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'chat');
    const draftAfterMsg = await page.evaluate(() => document.querySelector('.sessions-composer-input')?.value || '');
    assert.ok(draftAfterMsg.includes(draftText), '切回对话后原草稿必须保留');
    assert.ok(draftAfterMsg.includes('来自画板：选定卡片 A'), '插件 ui/message 应追加到对话草稿');

    // 方式 2：点胶囊切插件，再在顶部胶囊区右滑切回对话（防沙箱画板吞手势）
    await page.locator('.sessions-capsule-tab[data-detail-page="plugin"]').click();
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'plugin');
    await page.evaluate(() => {
      const capsule = document.querySelector('.sessions-page-capsule');
      capsule.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 31, pointerType: 'touch', clientX: 60, clientY: 110 }));
      capsule.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 31, pointerType: 'touch', clientX: 280, clientY: 112 }));
      capsule.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 31, pointerType: 'touch', clientX: 280, clientY: 112 }));
    });
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'chat');

    // 方式 3：点胶囊切插件，再触发手机系统返回（autoloop:back）→ 先回对话页而不退出会话详情
    await page.locator('.sessions-capsule-tab[data-detail-page="plugin"]').click();
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'plugin');
    await page.evaluate(() => window.dispatchEvent(new Event('autoloop:back')));
    await page.waitForFunction(() => document.querySelector('.sessions-view[data-view="detail"]')?.dataset.detailPage === 'chat');
    const stillInDetail = await page.evaluate(() => !document.querySelector('.sessions-view[data-view="detail"]').hidden);
    assert.equal(stillInDetail, true, '插件页按系统返回应先回到对话页，不直接退回会话列表');

    assert.deepEqual(mobileErrors, [], `手机端不应有未捕获异常：${mobileErrors.join('; ')}`);
    await page.close();
  }
});
