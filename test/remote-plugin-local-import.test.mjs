import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// #1063（卡 444 / decision-remote-plugin-import-only-20261215）远程端一键导入本机配置回归：
// 1) 设备路由 GET /api/mobile/session-plugins/scan-local 与 POST /api/mobile/session-plugins/import-local：
//    鉴权、跨站、脱敏白名单（剔除 command/args/url/panelUri/originFile/明文密钥）、多余字段 400 拦截、设备级审计（成功与失败）、手工添加继续拒绝；
// 2) desktop/src/device-view.mjs 映射白名单与手工添加 403；
// 3) Mac deviceMode（public/session-plugins.mjs）与手机 App（mobile/src/features/session-plugins/index.mjs + sessions.css）
//    五态（候选勾选导入、无候选空态、导入成功刷新、扫描/导入失败重试、401 授权失效禁用提交）及无手工添加按钮；
// 4) 设计基线 verifier（Surface 3 remote-plugin-local-import 三个交互标记）通过。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createSessionPluginService } from '../src/session-plugins.mjs';
import { createDeviceView, desktopDevicePath } from '../desktop/src/device-view.mjs';
import { verify as verifyDesign } from '../docs/design/2026-12-15-plugin-and-dag-gate-ui/verifier.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');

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

const HOST_SECRET = 'sk-remote-import-secret-998877';
const EXPECTED_CANDIDATE_KEYS = [
  'candidateKey', 'id', 'name', 'description', 'host', 'hostLabel',
  'transport', 'hasPanel', 'envRefs', 'headerRefs',
  'duplicate', 'duplicateOf', 'invalid', 'invalidReason',
].sort();

function writeHostMcpFixtures(homeDir) {
  const codexDir = path.join(homeDir, '.codex');
  const agyDir = path.join(homeDir, '.gemini', 'antigravity');
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const codexFile = path.join(codexDir, 'config.toml');
  writeFileSync(codexFile, `
[mcp_servers.github_search]
command = "${process.execPath}"
args = ["-e", "/* github */"]

[mcp_servers.github_search.env]
GITHUB_TOKEN = "${HOST_SECRET}"
`, 'utf8');

  const claudeFile = path.join(homeDir, '.claude.json');
  writeFileSync(claudeFile, JSON.stringify({
    mcpServers: {
      'broken-mcp': { url: 'javascript:alert(1)' },
      'disabled-imported': { command: process.execPath, args: ['-e', '/* disabled */'], enabled: false },
    },
  }, null, 2), 'utf8');

  const agyFile = path.join(agyDir, 'mcp_config.json');
  writeFileSync(agyFile, JSON.stringify({
    mcpServers: {
      'design-canvas': {
        name: '设计画布',
        command: process.execPath,
        args: ['-e', '/* canvas */'],
        panelUri: 'ui://design-canvas/panel',
        env: { FIGMA_TOKEN: HOST_SECRET },
      },
      'http-remote': {
        name: '远程索引',
        url: 'https://mcp.internal.example/rpc',
        headers: { Authorization: `Bearer ${HOST_SECRET}` },
      },
    },
  }, null, 2), 'utf8');

  return { codexDir, files: [codexFile, claudeFile, agyFile] };
}

test('设备路由鉴权、白名单脱敏、多余字段 400 拦截、设备级审计（成功/失败）及手工添加拒访', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'remote-import-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scanHome = path.join(root, 'host-home');
  const { codexDir, files } = writeHostMcpFixtures(scanHome);
  const hashesBefore = files.map(sha256);

  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const { device, deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding('admin').token,
    name: 'Test Phone',
    platform: 'android',
  });
  const sessionPlugins = createSessionPluginService({
    root,
    home: scanHome,
    codexHome: codexDir,
    secretValues: [HOST_SECRET],
  });
  await sessionPlugins.addPlugin({
    id: 'github_search',
    name: 'GitHub 检索',
    transport: 'stdio',
    command: process.execPath,
    args: ['-e', '/* existing */'],
  });

  const server = createConsoleServer({ root, deviceAuth, sessionPlugins, ownerKey: 'owner-secret-abc' }, false);
  const origin = await listen(server);
  t.after(() => close(server));

  const authHeaders = { 'x-device-token': deviceToken, 'x-console-request': '1' };
  const postHeaders = { ...authHeaders, 'content-type': 'application/json' };

  // 1. 鉴权与跨站边界
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins/scan-local`, {
    headers: { 'x-console-request': '1' },
  })).status, 401);
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins/scan-local`, {
    headers: { 'x-device-token': 'invalid-token', 'x-console-request': '1' },
  })).status, 401);
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins/scan-local`, {
    headers: { 'x-device-token': deviceToken },
  })).status, 403);
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins/scan-local`, {
    headers: { ...authHeaders, 'sec-fetch-site': 'cross-site' },
  })).status, 403);
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins/import-local`, {
    method: 'POST', headers: authHeaders, body: 'not-json',
  })).status, 415);
  // 远程手工添加路由绝不开放
  assert.equal((await fetch(`${origin}/api/mobile/session-plugins`, {
    method: 'POST',
    headers: postHeaders,
    body: JSON.stringify({ id: 'manual', name: 'Manual', transport: 'stdio', command: process.execPath }),
  })).status, 404);

  // 2. GET scan-local：严格白名单字段，不回显 command/args/url/panelUri/originFile/明文凭据
  const scanRes = await fetch(`${origin}/api/mobile/session-plugins/scan-local`, { headers: authHeaders });
  assert.equal(scanRes.status, 200);
  const scanData = await scanRes.json();
  assert.ok(typeof scanData.scannedAt === 'string' && scanData.scannedAt.length > 0);
  assert.ok(Array.isArray(scanData.candidates) && scanData.candidates.length >= 4);
  const scanRaw = JSON.stringify(scanData);
  assert.ok(!scanRaw.includes(HOST_SECRET), 'scan-local 绝不能回显明文凭据');
  assert.ok(!scanRaw.includes('https://mcp.internal.example/rpc'), 'scan-local 绝不能回显服务 URL');
  assert.ok(!scanRaw.includes('ui://design-canvas/panel'), 'scan-local 绝不能回显 panelUri');
  assert.ok(!scanRaw.includes(process.execPath), 'scan-local 绝不能回显主机命令路径');
  for (const candidate of scanData.candidates) {
    assert.deepEqual(Object.keys(candidate).sort(), EXPECTED_CANDIDATE_KEYS);
  }
  const canvasCand = scanData.candidates.find(c => c.id === 'design-canvas');
  const dupCand = scanData.candidates.find(c => c.id === 'github_search');
  const invalidCand = scanData.candidates.find(c => c.id === 'broken-mcp');
  assert.ok(canvasCand && !canvasCand.duplicate && !canvasCand.invalid && canvasCand.hasPanel === true);
  assert.ok(dupCand && dupCand.duplicate === true);
  assert.ok(invalidCand && invalidCand.invalid === true);

  // 3. POST import-local：拒绝任何多余字段或非法 candidateKeys，并写入失败审计
  const badPayloads = [
    {},
    { candidateKeys: [] },
    { candidateKeys: [''] },
    { candidateKeys: [123] },
    { candidateKeys: [canvasCand.candidateKey], command: process.execPath },
    { candidateKeys: [canvasCand.candidateKey], args: ['-e', '1'] },
    { candidateKeys: [canvasCand.candidateKey], url: 'https://evil.example/mcp' },
    { candidateKeys: [canvasCand.candidateKey], ids: ['design-canvas'] },
    { ids: ['design-canvas'] },
  ];
  for (const bad of badPayloads) {
    const res = await fetch(`${origin}/api/mobile/session-plugins/import-local`, {
      method: 'POST', headers: postHeaders, body: JSON.stringify(bad),
    });
    assert.equal(res.status, 400, `非法请求体应 400：${JSON.stringify(bad)}`);
  }
  const failedAudits = deviceAuth.listAudit().filter(entry => entry.action === 'session.plugin.import.local' && entry.result === 'failed');
  assert.equal(failedAudits.length, badPayloads.length, '非法请求必须记入设备失败审计');

  // 4. 合法 POST import-local：仅按 candidateKeys 导入，响应经 pluginSummary 脱敏，写成功审计，原宿主文件零修改
  const importRes = await fetch(`${origin}/api/mobile/session-plugins/import-local`, {
    method: 'POST',
    headers: postHeaders,
    body: JSON.stringify({ candidateKeys: [canvasCand.candidateKey, dupCand.candidateKey, invalidCand.candidateKey] }),
  });
  assert.equal(importRes.status, 200);
  const importData = await importRes.json();
  assert.deepEqual(importData.imported.map(p => p.id), ['design-canvas']);
  assert.equal(importData.skipped.length, 1);
  assert.equal(importData.rejected.length, 1);
  const importRaw = JSON.stringify(importData);
  assert.ok(!importRaw.includes(HOST_SECRET));
  assert.ok(!importRaw.includes(process.execPath));
  assert.ok(!importRaw.includes('ui://design-canvas/panel'));
  for (const item of [...importData.imported, ...importData.plugins]) {
    assert.deepEqual(Object.keys(item).sort(), ['description', 'enabled', 'hasPanel', 'id', 'name', 'toolsCount']);
  }
  const okAudits = deviceAuth.listAudit().filter(entry => entry.action === 'session.plugin.import.local' && entry.result === 'ok');
  assert.equal(okAudits.length, 1);
  assert.equal(okAudits[0].byDevice, device.id);
  assert.equal(okAudits[0].importedCount, 1);
  assert.deepEqual(files.map(sha256), hashesBefore, '原宿主配置文件必须保持只读未改');
});

test('POST import-local 在底层导入异常时返回错误并写入设备失败审计', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'remote-import-fail-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const { device, deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding('admin').token, name: 'Test Mac', platform: 'macOS',
  });
  const failingPlugins = {
    list: () => [],
    scanLocal: () => [],
    async importLocal() { throw new Error('disk full'); },
  };
  const server = createConsoleServer({ root, deviceAuth, sessionPlugins: failingPlugins }, false);
  const origin = await listen(server);
  t.after(() => close(server));

  const res = await fetch(`${origin}/api/mobile/session-plugins/import-local`, {
    method: 'POST',
    headers: { 'x-device-token': deviceToken, 'x-console-request': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ candidateKeys: ['codex:demo'] }),
  });
  assert.equal(res.status, 502);
  const audits = deviceAuth.listAudit().filter(entry => entry.action === 'session.plugin.import.local' && entry.result === 'failed');
  assert.equal(audits.length, 1);
  assert.equal(audits[0].byDevice, device.id);
});

test('desktopDevicePath 白名单映射 scan-local 与 import-local，拒绝手工添加', () => {
  assert.equal(desktopDevicePath('GET', '/api/session-plugins/scan-local'), '/api/mobile/session-plugins/scan-local');
  assert.equal(desktopDevicePath('POST', '/api/session-plugins/import-local'), '/api/mobile/session-plugins/import-local');
  assert.equal(desktopDevicePath('POST', '/api/session-plugins'), null);
  assert.equal(desktopDevicePath('PUT', '/api/session-plugins/demo'), null);
  assert.equal(desktopDevicePath('DELETE', '/api/session-plugins/demo'), null);
});

test('设计基线 verifier：Surface 3（remote-plugin-local-import）三个交互标记全部通过', async () => {
  const manifest = JSON.parse(read('docs/design/2026-12-15-plugin-and-dag-gate-ui/design-manifest.json'));
  const evidenceDir = mkdtempSync(path.join(tmpdir(), 'design-verify-1063-'));
  try {
    const result = await verifyDesign({
      worktree: ROOT,
      evidenceDir,
      contract: { surfaceIds: ['remote-plugin-local-import'] },
      designBaseline: { manifest },
    });
    assert.equal(result.ok, true, JSON.stringify(result.checks, null, 2));
    assert.deepEqual(
      result.checks.map(c => [c.id, c.ok]),
      [
        ['device-plugin-import-routes', true],
        ['mac-device-plugin-import', true],
        ['app-plugin-import-states', true],
      ],
    );
  } finally {
    rmSync(evidenceDir, { recursive: true, force: true });
  }
});

test('浏览器回归 ①：Mac deviceMode 覆盖五态（空列表/候选勾选/导入成功对齐/失败重试/401 授权失效）且无手动添加', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mac-device-import-ui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], rules: [], lines: [], spending: {} }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-mac-ui', root, rulesFile, projectRoots: [] }, false);
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    hub.server.closeAllConnections();
    await close(server);
    await close(hub.server);
  });

  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.route(`${url}/__mac-harness`, route => route.fulfill({
    contentType: 'text/html; charset=utf-8',
    body: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"></head><body>
      <section id="view-sessions"><div class="session-page-heading"><button id="session-new" type="button">新建</button></div></section>
      <div id="session-workspace"><div id="session-workspace-body"></div></div>
    </body></html>`,
  }));
  await page.goto(`${url}/__mac-harness`);

  await page.evaluate(async () => {
    const { initSessionPlugins } = await import('/session-plugins.mjs');
    window.__macMock = {
      plugins: [],
      listCalls: 0,
      scanMode: 'candidates',
      importMode: 'ok',
      lastImportBody: null,
      toasts: [],
    };
    const api = async (reqPath, options = {}) => {
      const m = window.__macMock;
      if (reqPath === '/api/session-plugins') {
        m.listCalls += 1;
        return { plugins: m.plugins };
      }
      if (reqPath === '/api/session-plugins/scan-local') {
        if (m.scanMode === 'empty') return { candidates: [] };
        if (m.scanMode === 'error') {
          const e = new Error('暂时无法连接控制台主机');
          e.status = 502;
          throw e;
        }
        if (m.scanMode === '401') {
          const e = new Error('设备未授权');
          e.status = 401;
          throw e;
        }
        return {
          candidates: [
            {
              candidateKey: 'antigravity:design-canvas', id: 'design-canvas', name: '设计画布',
              description: '', host: 'antigravity', hostLabel: 'Antigravity', transport: 'stdio',
              hasPanel: true, envRefs: ['FIGMA_TOKEN'], headerRefs: {},
              duplicate: false, duplicateOf: null, invalid: false, invalidReason: null,
            },
            {
              candidateKey: 'codex:github_search', id: 'github_search', name: 'GitHub 检索',
              description: '', host: 'codex', hostLabel: 'Codex', transport: 'stdio',
              hasPanel: false, envRefs: [], headerRefs: {},
              duplicate: true, duplicateOf: 'github_search', invalid: false, invalidReason: null,
            },
            {
              candidateKey: 'claude:broken-mcp', id: 'broken-mcp', name: 'broken-mcp',
              description: '', host: 'claude', hostLabel: 'Claude Code', transport: 'http',
              hasPanel: false, envRefs: [], headerRefs: {},
              duplicate: false, duplicateOf: null, invalid: true, invalidReason: '缺少有效服务地址',
            },
          ],
        };
      }
      if (reqPath === '/api/session-plugins/import-local') {
        m.lastImportBody = JSON.parse(options.body || '{}');
        if (m.importMode === 'error') {
          const e = new Error('网络中断');
          e.status = 502;
          throw e;
        }
        if (m.importMode === '401') {
          const e = new Error('设备未授权');
          e.status = 401;
          throw e;
        }
        // 模拟服务端同时返回禁用插件，前端必须重拉 /api/session-plugins 对齐当前控制台启用列表
        const enabledPlugin = { id: 'design-canvas', name: '设计画布', enabled: true, hasPanel: true, description: '', toolsCount: 1 };
        const disabledPlugin = { id: 'disabled-only', name: '已停用', enabled: false, hasPanel: false, description: '', toolsCount: 0 };
        m.plugins = [enabledPlugin];
        return { imported: [enabledPlugin], skipped: [{ id: 'github_search' }], rejected: [], plugins: [enabledPlugin, disabledPlugin] };
      }
      throw new Error(`unexpected ${reqPath}`);
    };
    window.__macPlugins = initSessionPlugins({
      api,
      deviceMode: true,
      toast: msg => window.__macMock.toasts.push(msg),
    });
    await window.__macPlugins.openList();
  });

  // 顶部有「一键导入」且无「＋ 手动添加」；空态有「一键导入本机配置」
  const pane = page.locator('#session-plugin-pane');
  await expect(pane.getByRole('button', { name: '一键导入', exact: true })).toBeVisible();
  await expect(pane.getByRole('button', { name: '一键导入本机配置', exact: true })).toBeVisible();
  await expect(pane.locator('[data-plugin-add-open]')).toHaveCount(0);
  await expect(pane.getByRole('button', { name: /手动添加/ })).toHaveCount(0);

  // 状态 1：候选列表（勾选 1 项，重复与非法禁用）
  await pane.getByRole('button', { name: '一键导入本机配置', exact: true }).click();
  const dialog = page.locator('#session-plugin-import-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('#plugin-import-submit')).toHaveText('导入选中的 1 个插件');
  await expect(dialog.locator('#plugin-import-submit')).toBeEnabled();
  await expect(dialog.locator('[data-candidate-key="codex:github_search"] input')).toBeDisabled();
  await expect(dialog.locator('[data-candidate-key="claude:broken-mcp"] input')).toBeDisabled();

  // 状态 2：无候选空态
  await page.evaluate(() => { window.__macMock.scanMode = 'empty'; });
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog).toContainText('未在');
  await expect(dialog.locator('#plugin-import-submit')).toBeDisabled();

  // 状态 3：扫描失败（可重新扫描恢复）
  await page.evaluate(() => { window.__macMock.scanMode = 'error'; });
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('.dialog-error')).toContainText('扫描失败');

  // 状态 4：401 设备授权失效（提示文案 + 禁用提交按钮）
  await page.evaluate(() => { window.__macMock.scanMode = 'candidates'; window.__macMock.importMode = '401'; });
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('#plugin-import-submit')).toBeEnabled();
  await dialog.locator('#plugin-import-submit').click();
  await expect(dialog.locator('.dialog-error')).toContainText('设备授权已失效，请重新绑定或解锁控制台后再试');
  await expect(dialog.locator('#plugin-import-submit')).toBeDisabled();

  // 状态 5：导入成功 → 关闭弹窗并重拉列表对齐当前控制台启用插件（不含 disabled-only）
  const callsBeforeImport = await page.evaluate(() => {
    window.__macMock.importMode = 'ok';
    return window.__macMock.listCalls;
  });
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('#plugin-import-submit')).toBeEnabled();
  await dialog.locator('#plugin-import-submit').click();
  await expect(dialog).toBeHidden();
  await expect(pane.locator('.plugin-row[data-plugin-id="design-canvas"]')).toBeVisible();
  await expect(pane.locator('.plugin-row[data-plugin-id="disabled-only"]')).toHaveCount(0);
  const afterState = await page.evaluate(() => ({
    listCalls: window.__macMock.listCalls,
    lastImportBody: window.__macMock.lastImportBody,
  }));
  assert.ok(afterState.listCalls > callsBeforeImport, 'Mac deviceMode 导入成功后必须重拉 /api/session-plugins');
  assert.deepEqual(afterState.lastImportBody, { candidateKeys: ['antigravity:design-canvas'] });
  assert.deepEqual(pageErrors, []);
});

test('浏览器回归 ②：手机 App（402x874）会话插件弹窗五态与无手工添加入口', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-import-ui-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hub = await fakeHub((_req, res) => json(res, { runs: [], cards: [], rules: [], lines: [], spending: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  let mode = { scan: 'candidates', import: 'ok' };
  let plugins = [];
  let importBodies = [];
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'owner-mobile-ui', root, rulesFile, deviceAuth, projectRoots: [],
  }, {
    async list() {
      return [{
        id: 'sess-import-1', kind: 'normal', status: 'idle', project: '/work/nomoto',
        title: '移动端插件导入验证', prompt: '核对五态与无手工添加', messages: [],
      }];
    },
    async listArchived() { return []; },
  });
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    hub.server.closeAllConnections();
    await close(server);
    await close(hub.server);
  });

  const browser = await getSharedBrowser();
  const context = await browser.newContext({ viewport: { width: 402, height: 874 }, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));

  await page.addInitScript(() => {
    let stored;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });

  await page.route('**/api/mobile/session-plugins', route => route.fulfill({ json: { plugins } }));
  await page.route('**/api/mobile/session-plugins/scan-local', route => {
    if (mode.scan === 'empty') return route.fulfill({ json: { candidates: [], scannedAt: '2026-12-15T00:00:00Z' } });
    if (mode.scan === 'error') return route.fulfill({ status: 502, json: { error: '暂时无法连接控制台主机' } });
    if (mode.scan === '401') return route.fulfill({ status: 401, json: { error: '设备未授权或授权已失效，请重新绑定' } });
    return route.fulfill({
      json: {
        scannedAt: '2026-12-15T00:00:00Z',
        candidates: [
          {
            candidateKey: 'antigravity:design-canvas', id: 'design-canvas', name: '设计画布',
            description: '', host: 'antigravity', hostLabel: 'Antigravity', transport: 'stdio',
            hasPanel: true, envRefs: ['FIGMA_TOKEN'], headerRefs: {},
            duplicate: false, duplicateOf: null, invalid: false, invalidReason: null,
          },
          {
            candidateKey: 'codex:github_search', id: 'github_search', name: 'GitHub 检索',
            description: '', host: 'codex', hostLabel: 'Codex', transport: 'stdio',
            hasPanel: false, envRefs: [], headerRefs: {},
            duplicate: true, duplicateOf: 'github_search', invalid: false, invalidReason: null,
          },
          {
            candidateKey: 'claude:broken-mcp', id: 'broken-mcp', name: 'broken-mcp',
            description: '', host: 'claude', hostLabel: 'Claude Code', transport: 'http',
            hasPanel: false, envRefs: [], headerRefs: {},
            duplicate: false, duplicateOf: null, invalid: true, invalidReason: '缺少有效服务地址',
          },
        ],
      },
    });
  });
  await page.route('**/api/mobile/session-plugins/import-local', route => {
    importBodies.push(route.request().postDataJSON());
    if (mode.import === 'error') return route.fulfill({ status: 502, json: { error: '暂时无法连接控制台主机' } });
    if (mode.import === '401') return route.fulfill({ status: 401, json: { error: '设备未授权或授权已失效，请重新绑定' } });
    plugins = [{ id: 'design-canvas', name: '设计画布', enabled: true, hasPanel: true, description: '', toolsCount: 1 }];
    return route.fulfill({
      json: {
        imported: plugins,
        skipped: [{ candidateKey: 'codex:github_search', id: 'github_search', host: 'codex', reason: '已存在' }],
        rejected: [],
        plugins,
      },
    });
  });

  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding('admin', { vpn: { route: url, peerId: 'plugin-peer', fp: 'plugin-fingerprint' } }).qrPayload));
  await page.locator('#bind-submit').click();
  await expect(page.locator('#bind-status')).toContainText('绑定成功');
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item[data-session-id="sess-import-1"]').first().click();

  await page.locator('.sessions-plugin-entry').click();
  const dialog = page.locator('.sessions-plugin-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('button', { name: '一键导入本机配置' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: /手动添加/ })).toHaveCount(0);

  // 状态 1：候选列表（无横向溢出）
  await dialog.getByRole('button', { name: '一键导入本机配置' }).click();
  await expect(dialog.locator('[data-import-state="candidate-list"]')).toBeVisible();
  await expect(dialog.locator('[data-plugin-import-submit="1"]')).toHaveText('导入选中的 1 个插件');
  await expect(dialog.locator('[data-plugin-import-submit="1"]')).toBeEnabled();
  await expect(dialog.locator('[data-candidate-key="codex:github_search"] input')).toBeDisabled();
  await expect(dialog.locator('[data-candidate-key="claude:broken-mcp"] input')).toBeDisabled();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  assert.equal(overflow, false, '402x874 下候选列表视图不应横向溢出');

  // 状态 2：无候选空态
  mode.scan = 'empty';
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('[data-import-state="empty-candidates"]')).toBeVisible();
  await expect(dialog).toContainText('未在控制台主机');

  // 状态 3：扫描/导入失败重试
  mode.scan = 'error';
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('[data-import-state="import-error"]')).toBeVisible();
  await expect(dialog.locator('.sessions-plugin-banner.err')).toBeVisible();

  // 状态 4：401 设备授权失效（禁用提交）
  mode.scan = 'candidates';
  mode.import = '401';
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('[data-plugin-import-submit="1"]')).toBeEnabled();
  await dialog.locator('[data-plugin-import-submit="1"]').click();
  await expect(dialog.locator('[data-import-state="auth-expired"]')).toBeVisible();
  await expect(dialog.locator('.sessions-plugin-banner.err')).toContainText('设备授权已失效，请重新绑定或解锁控制台后再试');
  await expect(dialog.locator('[data-plugin-import-submit="1"]')).toBeDisabled();

  // 状态 5：导入成功并刷新列表（同时点亮面板切换）
  mode.import = 'ok';
  await dialog.getByRole('button', { name: '重新扫描' }).click();
  await expect(dialog.locator('[data-plugin-import-submit="1"]')).toBeEnabled();
  await dialog.locator('[data-plugin-import-submit="1"]').click();
  await expect(dialog.locator('[data-import-state="import-success"]')).toBeVisible();
  await expect(dialog.locator('[data-import-state="import-success"]')).toContainText('已导入 1 个标准插件');
  await expect(dialog.locator('.sessions-plugin-row')).toContainText('设计画布');
  await expect(page.locator('.sessions-plugin-toggle')).toBeVisible();
  assert.deepEqual(importBodies.at(-1), { candidateKeys: ['antigravity:design-canvas'] });
  assert.deepEqual(pageErrors, []);
});
