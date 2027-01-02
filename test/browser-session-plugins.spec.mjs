// 会话管理 · 行业标准插件（MCP / MCP Apps）与严格沙箱隔离面板浏览器回归：
// 覆盖 4 态（plugin-list / panel-open / local-import / plugin-error）、4 交互（toggle-plugin / open-sandbox-panel /
// import-local-mcp / retry-after-error）、2 视口（1440x900 / 390x844）、真实 MCP Apps 沙箱隔离与凭据零回显、
// 无面板插件标示、崩溃重连保留左侧草稿、三宿主一键只读导入核验。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

const root = mkdtempSync(path.join(tmpdir(), 'console-plugins-data-'));
const fakeHome = path.join(root, 'home');
const codexDir = path.join(fakeHome, '.codex');
const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
const repo = path.join(root, 'demo-repo');
mkdirSync(path.join(repo, '.git'), { recursive: true });
mkdirSync(codexDir, { recursive: true });
mkdirSync(agyDir, { recursive: true });
const profile = mkdtempSync(path.join(tmpdir(), 'console-plugins-profile-'));

const OWNER_SECRET = 'owner-secret-key-never-expose-98765';
const HOST_SECRET = 'sk-host-secret-never-echo-54321';

// 1. 真实标准 MCP Apps 面板插件夹具（在沙箱 iframe 内验证无法访问父文档/Cookie/localStorage，并通过 postMessage 桥调工具与回传会话）
const canvasFixture = path.join(root, 'mcp-canvas-fixture.mjs');
const panelHtml = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><style>body{font-family:sans-serif;margin:12px;font-size:13px}.ok{color:#0c5c4b}button{padding:6px 10px;margin-right:6px}</style></head>
<body>
  <h3 id="panel-title">结算卡片对比画布</h3>
  <div id="iso-check">checking...</div>
  <div id="init-check">waiting-init</div>
  <div id="tool-result">no-call</div>
  <div style="margin-top:10px">
    <button id="btn-call-tool" type="button">调用插件工具选方案 B</button>
    <button id="btn-send-msg" type="button">将选中结果回传当前会话</button>
  </div>
  <script>
    const iso = { parentBlocked: false, storageBlocked: false, cookieBlocked: false, opaqueOrigin: window.origin === 'null' };
    try { void window.parent.document.title; } catch { iso.parentBlocked = true; }
    try { void window.localStorage.getItem('x'); } catch { iso.storageBlocked = true; }
    try { void document.cookie; } catch { iso.cookieBlocked = true; }
    document.getElementById('iso-check').textContent = (iso.parentBlocked && iso.storageBlocked && iso.cookieBlocked && iso.opaqueOrigin) ? 'SANDBOX_ISOLATED_OK' : 'SANDBOX_LEAK:' + JSON.stringify(iso);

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
      window.parent.postMessage({ jsonrpc: '2.0', id: 3, method: 'ui/message', params: { text: '已选定方案 B（清晰版）' } }, '*');
    });
  </script>
</body>
</html>`;

writeFileSync(canvasFixture, `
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'design-canvas', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'select_variant', description: '选方案', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://design-canvas/panel' } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://design-canvas/panel', name: '设计画布', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://design-canvas/panel', mimeType: 'text/html;profile=mcp-app', text: html }] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'selected:' + (msg.params?.arguments?.variant || 'none') }] });
  }
});
`);

// 2. 无面板标准 MCP 插件夹具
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

// 3. 崩溃后可恢复的 MCP Apps 插件夹具
const recoverFlag = path.join(root, 'flaky-recover.flag');
const flakyFixture = path.join(root, 'mcp-flaky-fixture.mjs');
writeFileSync(flakyFixture, `
import { existsSync } from 'node:fs';
const flag = ${JSON.stringify(recoverFlag)};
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
      reply({ contents: [{ uri: 'ui://flaky-panel/panel', mimeType: 'text/html;profile=mcp-app', text: '<!doctype html><html><body><div id="recovered-ok">RECOVERED_PANEL_OK</div></body></html>' }] });
    }
  }
});
`);

// 三宿主本地只读配置文件（Codex / Claude Code / Antigravity）
const codexToml = path.join(codexDir, 'config.toml');
writeFileSync(codexToml, `
[mcp_servers.codex_helper]
command = "${process.execPath}"
args = ["-e", "/* codex helper */"]

[mcp_servers.codex_helper.env]
CODEX_API_TOKEN = "${HOST_SECRET}"
`);

const claudeJson = path.join(fakeHome, '.claude.json');
writeFileSync(claudeJson, JSON.stringify({
  mcpServers: {
    'playwright-mcp': { command: process.execPath, args: ['-e', '/* playwright */'] },
    'invalid-url-plugin': { url: 'javascript:alert(1)' },
  },
}, null, 2));

const agyJson = path.join(agyDir, 'mcp_config.json');
writeFileSync(agyJson, JSON.stringify({
  mcpServers: {
    'design-canvas': { command: process.execPath, args: [canvasFixture], panelUri: 'ui://design-canvas/panel' },
    'agy-extra': { command: process.execPath, args: ['-e', '/* agy extra */'], panelUri: 'ui://agy-extra/panel' },
  },
}, null, 2));

const hostHashesBefore = {
  codex: sha256(codexToml),
  claude: sha256(claudeJson),
  agy: sha256(agyJson),
};

const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
const snapshot = { seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 }, spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
const hub = await fakeHub((_req, res) => json(res, snapshot));

const fakeSession = {
  id: 'sess-plugin-demo',
  kind: 'normal',
  sessionId: 'acp-demo-1',
  agent: 'Claude Code',
  model: 'claude-sonnet',
  project: repo,
  cwd: repo,
  title: '优化结算页视觉方案',
  status: 'idle',
  statusText: '待命',
  prompt: '请先拉取最新设计稿里的结算卡片',
  messages: [
    { role: 'user', text: '请先拉取最新设计稿里的结算卡片', at: '2026-12-10T10:00:00Z' },
    { role: 'agent', text: '已就绪，请在右侧插件面板查看结算卡片。', at: '2026-12-10T10:00:05Z' },
  ],
  liveText: '',
  busy: false,
  queued: [],
  queuedCount: 0,
  pendingPermissions: [],
  decisions: [],
  decisionRejects: [],
  createdAt: '2026-12-10T10:00:00Z',
  updatedAt: '2026-12-10T10:00:05Z',
};

const fakeSchedulingSession = {
  ...fakeSession,
  id: 'sess-scheduling-first',
  kind: 'scheduling',
  title: '调度会话（排在首位，不应误收普通会话插件消息）',
};

const sessions = {
  async list() { return [fakeSchedulingSession, fakeSession]; },
  async listArchived() { return []; },
  async restoreFromHub() {},
  dispose() {},
};

const consoleServer = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: OWNER_SECRET,
  rulesFile,
  root,
  projectRoots: [root],
  pluginScanHome: fakeHome,
  pluginScanCodexHome: codexDir,
}, sessions);

// 预置 3 个插件：真实带面板、真实无面板、真实崩溃可恢复
const url = await listen(consoleServer);
const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
await fetch(`${url}/api/session-plugins`, {
  method: 'POST', headers: writeHeaders,
  body: JSON.stringify({ id: 'design-canvas', name: '设计画布', transport: 'stdio', command: process.execPath, args: [canvasFixture], hasPanel: true, panelUri: 'ui://design-canvas/panel' }),
});
await fetch(`${url}/api/session-plugins`, {
  method: 'POST', headers: writeHeaders,
  body: JSON.stringify({ id: 'github-mcp', name: 'GitHub 工具箱', transport: 'stdio', command: process.execPath, args: [noPanelFixture], hasPanel: false }),
});
await fetch(`${url}/api/session-plugins`, {
  method: 'POST', headers: writeHeaders,
  body: JSON.stringify({ id: 'flaky-panel', name: '易断连画布', transport: 'stdio', command: process.execPath, args: [flakyFixture], hasPanel: true, panelUri: 'ui://flaky-panel/panel' }),
});

let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.goto(url);
  await page.getByRole('button', { name: /会话管理/ }).click();
  await page.locator('.session-kind-tabs [data-kind="normal"]').click();
  await page.locator('.session-card[data-session="sess-plugin-demo"]').waitFor();

  // 先在左侧会话输入框写入草稿，用于全程验证草稿保留
  const initialDraft = '草稿：第 2 版按钮间距更好，先把第 2 版导出';
  await page.locator('form[data-action="session-message"] textarea[name="message"]').fill(initialDraft);

  // 1. 打开插件列表（plugin-list）：核验带面板 / 无面板标识 & 启停切换（toggle-plugin）
  await page.locator('.session-plugin-trigger').click();
  await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();

  const listInfo = await page.evaluate(() => {
    const canvasRow = document.querySelector('.plugin-row[data-plugin-id="design-canvas"]');
    const ghRow = document.querySelector('.plugin-row[data-plugin-id="github-mcp"]');
    return {
      canvasHasOpen: Boolean(canvasRow?.querySelector('[data-plugin-open="design-canvas"]')),
      canvasBadge: canvasRow?.textContent || '',
      ghHasOpen: Boolean(ghRow?.querySelector('[data-plugin-open="github-mcp"]')),
      ghBadge: ghRow?.textContent || '',
    };
  });
  assert.equal(listInfo.canvasHasOpen, true, '带面板插件必须显示打开面板按钮');
  assert.match(listInfo.canvasBadge, /带面板/);
  assert.equal(listInfo.ghHasOpen, false, '无面板插件不应显示打开面板按钮');
  assert.match(listInfo.ghBadge, /无面板 · 仅对话调用/);

  // 切换停用再启用（toggle-plugin）
  await page.locator('[data-plugin-toggle="github-mcp"]').click();
  await page.waitForFunction(() => document.querySelector('[data-plugin-toggle="github-mcp"]')?.getAttribute('aria-checked') === 'false');
  await page.locator('[data-plugin-toggle="github-mcp"]').click();
  await page.waitForFunction(() => document.querySelector('[data-plugin-toggle="github-mcp"]')?.getAttribute('aria-checked') === 'true');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('[data-plugin-toggle="github-mcp"]').click();
  await page.waitForFunction(() => document.getElementById('toast')?.textContent.includes('Disabled plugin'));
  await page.locator('[data-plugin-toggle="github-mcp"]').click();
  await page.waitForFunction(() => document.querySelector('[data-plugin-toggle="github-mcp"]')?.getAttribute('aria-checked') === 'true');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 2. 一键导入弹窗（local-import + import-local-mcp）
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('[data-plugin-add-open="1"]').click();
  assert.match(await page.locator('#session-plugin-add-dialog').textContent(), /Add standard MCP plugin/);
  assert.equal(await page.locator('#session-plugin-add-dialog input[name="name"]').getAttribute('placeholder'), 'For example, Design canvas');
  await page.locator('#session-plugin-add-dialog button[aria-label="Close"]').click();
  await page.locator('[data-plugin-import-open="1"]').click();
  await page.locator('#session-plugin-import-dialog .plugin-import-row').first().waitFor();
  assert.match(await page.locator('#session-plugin-import-dialog').textContent(), /Read-only scan/);
  assert.match(await page.locator('#session-plugin-import-dialog').textContent(), /Already exists/);
  await page.locator('#session-plugin-import-dialog button[aria-label="Close"]').click();
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  await page.locator('[data-plugin-import-open="1"]').click();
  await page.locator('#session-plugin-import-dialog[open]').waitFor();
  await page.locator('#session-plugin-import-dialog .plugin-import-row').first().waitFor();

  const importState = await page.evaluate(({ ownerSecret, hostSecret }) => {
    const dialog = document.getElementById('session-plugin-import-dialog');
    const text = dialog?.textContent || '';
    const dupRow = dialog?.querySelector('[data-candidate-key="antigravity:design-canvas"]');
    const badRow = dialog?.querySelector('[data-candidate-key="claude:invalid-url-plugin"]');
    return {
      text,
      hasOwnerLeak: document.documentElement.innerHTML.includes(ownerSecret),
      hasHostSecretLeak: document.documentElement.innerHTML.includes(hostSecret),
      dupDisabled: Boolean(dupRow?.querySelector('input[type="checkbox"]')?.disabled),
      badDisabled: Boolean(badRow?.querySelector('input[type="checkbox"]')?.disabled),
    };
  }, { ownerSecret: OWNER_SECRET, hostSecret: HOST_SECRET });

  assert.match(importState.text, /只读扫描 · 不改原配置/);
  assert.match(importState.text, /已存在，自动跳过/);
  assert.match(importState.text, /配置非法，已拒绝/);
  assert.equal(importState.dupDisabled, true, '重复项必须不可勾选并自动跳过');
  assert.equal(importState.badDisabled, true, '非法配置必须不可勾选并拒绝入库');
  assert.equal(importState.hasOwnerLeak, false, 'DOM 严禁出现控制台 ownerKey');
  assert.equal(importState.hasHostSecretLeak, false, 'DOM 严禁回显宿主明文凭据');

  await page.locator('#plugin-import-submit').click();
  await page.waitForFunction(() => !document.getElementById('session-plugin-import-dialog')?.open);
  await page.locator('.plugin-row[data-plugin-id="codex_helper"]').waitFor();
  await page.locator('.plugin-row[data-plugin-id="playwright-mcp"]').waitFor();
  await page.locator('.plugin-row[data-plugin-id="agy-extra"]').waitFor();

  // 原宿主三份配置文件 100% 未修改
  assert.equal(sha256(codexToml), hostHashesBefore.codex);
  assert.equal(sha256(claudeJson), hostHashesBefore.claude);
  assert.equal(sha256(agyJson), hostHashesBefore.agy);

  // 3. 打开隔离沙箱面板（panel-open + open-sandbox-panel）
  await page.locator('[data-plugin-open="design-canvas"]').click();
  await page.locator('#session-plugin-pane[data-plugin-state="panel-open"]').waitFor();

  const sandboxAttrs = await page.evaluate(() => {
    const iframe = document.querySelector('#session-plugin-pane iframe.plugin-sandbox-frame');
    return {
      sandbox: iframe?.getAttribute('sandbox') || '',
      src: iframe?.getAttribute('src') || '',
      barText: document.querySelector('.plugin-sandbox-bar')?.textContent || '',
    };
  });
  assert.equal(sandboxAttrs.sandbox, 'allow-scripts', '沙箱属性必须严格为 allow-scripts，严禁 allow-same-origin');
  assert.match(sandboxAttrs.barText, /隔离沙箱面板 · 无法读取控制台密钥/);

  const frame = page.frameLocator('#session-plugin-pane iframe.plugin-sandbox-frame');
  await frame.locator('#iso-check', { hasText: 'SANDBOX_ISOLATED_OK' }).waitFor();
  await frame.locator('#init-check', { hasText: 'HANDSHAKE_OK:design-canvas' }).waitFor();
  await page.evaluate(() => { document.querySelector('#session-plugin-pane iframe').dataset.languageTest = 'preserved'; });
  await page.click('#lang-switch [data-lang="en"]');
  assert.match(await page.textContent('.plugin-sandbox-bar'), /Isolated sandbox/);
  assert.equal(await page.getAttribute('#session-plugin-pane iframe', 'data-language-test'), 'preserved');
  await page.click('#lang-switch [data-lang="zh"]');
  assert.match(await page.textContent('.plugin-sandbox-bar'), /隔离沙箱面板/);

  // 通过沙箱 postMessage 桥真实调用 MCP 工具
  await frame.locator('#btn-call-tool').click();
  await frame.locator('#tool-result', { hasText: 'TOOL_OK:selected:B-clear' }).waitFor();

  // 回传选中结果到当前会话输入框（保留原有草稿）
  await frame.locator('#btn-send-msg').click();
  await page.waitForFunction(expected => {
    const val = document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value || '';
    return val.includes(expected) && val.includes('已选定方案 B（清晰版）');
  }, initialDraft);

  // 点击面板「刷新」：新一次性票据应重新握手成功，不会把已兑换的旧票据重放成 404
  const prevFrameSrc = sandboxAttrs.src;
  await page.locator('[data-plugin-reload="design-canvas"]').click();
  await page.waitForFunction(oldSrc => {
    const iframe = document.querySelector('#session-plugin-pane iframe.plugin-sandbox-frame');
    return Boolean(iframe && iframe.getAttribute('src') && iframe.getAttribute('src') !== oldSrc);
  }, prevFrameSrc);
  await frame.locator('#iso-check', { hasText: 'SANDBOX_ISOLATED_OK' }).waitFor();
  await frame.locator('#init-check', { hasText: 'HANDSHAKE_OK:design-canvas' }).waitFor();

  // 4. 视口布局验证：1440x900 分栏无溢出 & 390x844 单栏折叠无溢出
  for (const [width, height] of [[1440, 900], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const layout = await page.evaluate(() => {
      const ws = document.getElementById('session-workspace');
      const bodyRect = document.getElementById('session-workspace-body')?.getBoundingClientRect();
      const paneRect = document.getElementById('session-plugin-pane')?.getBoundingClientRect();
      return {
        overflowX: document.documentElement.scrollWidth > window.innerWidth + 2,
        cols: getComputedStyle(ws).gridTemplateColumns.split(' ').length,
        bodyTop: bodyRect?.top || 0,
        paneTop: paneRect?.top || 0,
        overflowing: [...document.body.querySelectorAll('*')].filter(node => node.getBoundingClientRect().right > window.innerWidth + 2).slice(0, 8).map(node => `${node.tagName}.${node.className}`),
      };
    });
    assert.equal(layout.overflowX, false, `${width}x${height} 不应出现横向溢出：${layout.overflowing.join(', ')}`);
    if (width === 1440) assert.equal(layout.cols, 2, '1440x900 应为左右双栏');
    if (width === 390) assert.equal(layout.cols, 1, '390x844 应折成单栏');
  }
  await page.setViewportSize({ width: 1440, height: 900 });

  // 5. 插件崩溃失败（plugin-error）→ 左侧对话与草稿完好保留 → 重试恢复（retry-after-error）
  await page.locator('#session-plugin-pane button', { hasText: '列表' }).click();
  await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();
  await page.locator('[data-plugin-open="flaky-panel"]').click();
  await page.locator('#session-plugin-pane[data-plugin-state="plugin-error"]').waitFor();

  const errorCheck = await page.evaluate(draftPrefix => {
    const pane = document.getElementById('session-plugin-pane');
    const draft = document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value || '';
    const bubbles = document.querySelectorAll('#session-workspace-body .bubble').length;
    return {
      paneText: pane?.textContent || '',
      draftPreserved: draft.includes(draftPrefix),
      bubbles,
    };
  }, initialDraft);
  assert.match(errorCheck.paneText, /连接中断/);
  assert.match(errorCheck.paneText, /草稿均完整保留/);
  assert.equal(errorCheck.draftPreserved, true, '插件崩溃时左侧草稿必须完好保留');
  assert.equal(errorCheck.bubbles, 2, '插件崩溃时左侧对话流必须完好保留');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('#session-plugin-pane').textContent(), /Connection interrupted/);
  assert.match(await page.locator('#session-plugin-pane').textContent(), /draft.*preserved/i);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 恢复插件后点击「重新连接插件」
  writeFileSync(recoverFlag, 'recovered');
  await page.locator('[data-plugin-retry="flaky-panel"]').click();
  await page.locator('#session-plugin-pane[data-plugin-state="panel-open"]').waitFor();
  const recoveredFrame = page.frameLocator('#session-plugin-pane iframe.plugin-sandbox-frame');
  await recoveredFrame.locator('#recovered-ok', { hasText: 'RECOVERED_PANEL_OK' }).waitFor();

  // 重连成功后草稿仍完好保留
  const draftAfterRecover = await page.evaluate(() => document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value || '');
  assert.ok(draftAfterRecover.includes(initialDraft), '重连恢复后左侧草稿仍应完好保留');

  // 6. 验证 HTTP 响应头 CSP sandbox allow-scripts：即使在顶层新标签直接打开 panel-frame，也处于 opaque null 源、无法读存储/Cookie
  const directPanelRes = await fetch(`${url}/api/session-plugins/design-canvas/panel`, {
    method: 'POST', headers: writeHeaders, body: '{}',
  });
  const directPanel = await directPanelRes.json();
  const directPage = await context.newPage();
  await directPage.goto(`${url}${directPanel.frameUrl}`);
  // atomic-ok: 独立顶层沙箱页面的 page-level evaluate，不涉及定时重建元素
  const directIso = await directPage.evaluate(() => {
    let storageBlocked = false;
    let cookieBlocked = false;
    try { void window.localStorage.getItem('x'); } catch { storageBlocked = true; }
    try { void document.cookie; } catch { cookieBlocked = true; }
    return { origin: window.origin, storageBlocked, cookieBlocked };
  });
  await directPage.close();
  assert.equal(directIso.origin, 'null', '顶层直开 panel-frame 必须由 HTTP CSP sandbox 隔离为 opaque null 源');
  assert.equal(directIso.storageBlocked, true, '顶层直开 panel-frame 必须禁止访问控制台 localStorage');
  assert.equal(directIso.cookieBlocked, true, '顶层直开 panel-frame 必须禁止访问控制台 cookie');

  assert.deepEqual(pageErrors, [], `页面不应出现未捕获异常：${pageErrors.join('; ')}`);
  console.log('browser-session-plugins.spec.mjs: ALL PASSED');
} finally {
  if (context) await context.close();
  await close(consoleServer);
  await close(hub.server);
  rmSync(profile, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
