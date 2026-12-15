// 会话插件（MCP / MCP Apps）单测与控制面集成测试：
// 覆盖 plugins.json 0600 原子持久化、三宿主只读扫描导入、真实 stdio/HTTP MCP Apps 发现与代理、
// 崩溃超时与重连、凭据与 ownerKey 隔离、同源写边界、跨宿主 ACP 注入与权限延续。
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSessionPluginService, SessionPluginError } from '../src/session-plugins.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

function sha256(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function writeMcpFixture(dir, name, source) {
  const file = path.join(dir, name);
  writeFileSync(file, source, 'utf8');
  return file;
}

test('Mac device view uses only enabled panels on its bound console', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'desktop-plugins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixture = createMcpAppsFixture(root);
  const hosts = [];
  for (const name of ['公司', '家里']) {
    const deviceAuth = createDeviceStore();
    const bind = () => deviceAuth.bindDevice({
      token: deviceAuth.createBinding('admin').token, name: 'Test Mac', platform: 'macOS',
    });
    const scanHome = path.join(root, `home-${name}`);
    const codexDir = path.join(scanHome, '.codex');
    mkdirSync(codexDir, { recursive: true });
    writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.host_tool]
command = "${process.execPath}"
args = ["-e", "/* host tool */"]

[mcp_servers.host_tool.env]
API_SECRET = "sk-mac-never-leak-123"
`);
    const sessionPlugins = createSessionPluginService({
      home: scanHome,
      codexHome: codexDir,
      secretValues: ['sk-mac-never-leak-123'],
    });
    await sessionPlugins.addPlugin({
      id: 'canvas.v1', name, transport: 'stdio', command: process.execPath, args: [fixture],
      hasPanel: true, panelUri: 'ui://design-canvas/panel',
    });
    await sessionPlugins.addPlugin({
      id: 'disabled', name: 'Disabled', transport: 'stdio', command: process.execPath, enabled: false,
    });
    const server = createConsoleServer({ root, consoleName: name, deviceAuth, sessionPlugins }, false);
    const origin = await listen(server);
    t.after(() => close(server));
    const { deviceToken: token } = bind();
    const { deviceToken: otherToken } = bind();
    hosts.push({ origin, token, otherToken, name });
  }
  const view = (host, token = host.token) => createDeviceView({
    bindingStore: { getConsole: () => host, getDeviceToken: () => token },
    consoleId: host.name, canAccess: () => true,
  });
  const call = (handler, route, body) => handler(new Request(`nomoto://console${route}`, body === undefined ? {} : {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }));
  const [office, home] = hosts;
  const workView = view(office);
  const homeView = view(home);
  const base = '/api/session-plugins';
  for (const [handler, host] of [[workView, office], [homeView, home]]) {
    const response = await call(handler, base);
    assert.equal(response.status, 200);
    const { plugins } = await response.json();
    assert.deepEqual(plugins.map(plugin => plugin.name), [host.name]);
    for (const key of ['command', 'args', 'url', 'env', 'headers', 'envRefs', 'headerRefs']) {
      assert.ok(!Object.hasOwn(plugins[0], key), key);
    }
  }
  assert.equal((await call(view(home, office.token), base)).status, 401);
  // #1063（卡 444）：Mac deviceView 开放一键导入本机配置，手工添加仍 403，且响应不含 command/args/url/明文凭据
  const scanRes = await call(workView, base + '/scan-local');
  assert.equal(scanRes.status, 200);
  const { candidates } = await scanRes.json();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].id, 'host_tool');
  for (const key of ['command', 'args', 'url', 'panelUri', 'originFile', 'env', 'headers']) {
    assert.ok(!Object.hasOwn(candidates[0], key), `scan-local 候选不应包含 ${key}`);
  }
  assert.ok(!JSON.stringify(candidates).includes('sk-mac-never-leak-123'));
  assert.equal((await call(workView, base + '/import-local', {
    candidateKeys: [candidates[0].candidateKey],
    command: process.execPath,
  })).status, 400);
  const importRes = await call(workView, base + '/import-local', {
    candidateKeys: [candidates[0].candidateKey],
  });
  assert.equal(importRes.status, 200);
  const importBody = await importRes.json();
  assert.deepEqual(importBody.imported.map(item => item.id), ['host_tool']);
  for (const item of [...importBody.imported, ...importBody.plugins]) {
    for (const key of ['command', 'args', 'url', 'panelUri', 'env', 'headers', 'envRefs', 'headerRefs']) {
      assert.ok(!Object.hasOwn(item, key), `import-local 插件不应包含 ${key}`);
    }
  }
  assert.ok(!JSON.stringify(importBody).includes('sk-mac-never-leak-123'));
  assert.equal((await call(workView, base, {
    id: 'manual', name: '手工插件', transport: 'stdio', command: process.execPath,
  })).status, 403);
  assert.equal((await call(workView, base + '/disabled/panel', {})).status, 400);
  assert.equal((await call(workView, base + '/canvas.v1/panel', { uri: 'ui://other/resource' })).status, 400);
  const panelResponse = await call(workView, base + '/canvas.v1/panel', {});
  assert.equal(panelResponse.status, 200);
  const { frameUrl } = await panelResponse.json();
  assert.equal((await call(view(office, office.otherToken), frameUrl)).status, 404);
  assert.equal((await call(homeView, frameUrl)).status, 404);
  const frame = await call(workView, frameUrl);
  assert.equal(frame.status, 200);
  assert.match(frame.headers.get('content-security-policy'), /sandbox allow-scripts.*connect-src 'none'/);
  assert.match(await frame.text(), /设计画布/);
  assert.equal((await call(workView, frameUrl)).status, 404);
  assert.equal((await call(workView, base + '/canvas.v1/call', { name: 'not-advertised' })).status, 403);
  const result = await call(workView, base + '/canvas.v1/call', {
    name: 'select_variant', arguments: { variant: 'B' },
  });
  assert.equal(result.status, 200);
  assert.match((await result.json()).result.content[0].text, /"selected":"B"/);
});

// 真实标准 MCP Apps stdio 插件夹具（含 ui:// 交互面板资源与工具，同时可检出环境变量是否泄漏 ownerKey）
function createMcpAppsFixture(dir) {
  return writeMcpFixture(dir, 'mcp-apps-canvas.mjs', `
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
    const fail = (code, message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code, message } }) + '\\n');
    if (msg.method === 'initialize') {
      reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'design-canvas', version: '1.0.0' } });
    } else if (msg.method === 'tools/list') {
      reply({
        tools: [
          {
            name: 'select_variant',
            description: '选择结算卡片方案',
            inputSchema: { type: 'object', properties: { variant: { type: 'string' } }, required: ['variant'] },
            _meta: { ui: { resourceUri: 'ui://design-canvas/panel' } },
          },
          {
            name: 'env_audit',
            description: '检查插件进程可见环境变量',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      });
    } else if (msg.method === 'resources/list') {
      reply({
        resources: [
          { uri: 'ui://design-canvas/panel', name: '设计画布面板', mimeType: 'text/html;profile=mcp-app' },
        ],
      });
    } else if (msg.method === 'resources/read') {
      if (msg.params?.uri !== 'ui://design-canvas/panel') {
        fail(-32602, 'unknown resource');
      } else {
        reply({
          contents: [{
            uri: 'ui://design-canvas/panel',
            mimeType: 'text/html;profile=mcp-app',
            text: '<!doctype html><html><body><h1>设计画布</h1><button id="pick-b">选方案 B</button><script>window.parent.postMessage({jsonrpc:"2.0",id:1,method:"ui/initialize",params:{}}, "*");</script></body></html>',
          }],
        });
      }
    } else if (msg.method === 'tools/call') {
      if (msg.params?.name === 'select_variant') {
        reply({ content: [{ type: 'text', text: JSON.stringify({ selected: msg.params?.arguments?.variant || 'A', ok: true }) }] });
      } else if (msg.params?.name === 'env_audit') {
        reply({
          content: [{
            type: 'text',
            text: JSON.stringify({
              hasOwnerKey: Boolean(process.env.AGENT_AUTOLOOP_OWNER_KEY || process.env.AUTOLOOP_OWNER_KEY),
              refTokenPresent: Boolean(process.env.DEMO_PLUGIN_TOKEN),
              plainMode: process.env.DEMO_PLAIN_MODE || '',
            }),
          }],
        });
      } else {
        fail(-32602, 'unknown tool');
      }
    } else {
      fail(-32601, 'method not found');
    }
  }
});
`);
}

// 无面板标准 MCP stdio 插件夹具
function createNoPanelFixture(dir) {
  return writeMcpFixture(dir, 'mcp-no-panel.mjs', `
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'github-toolbox', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'ping_repo', description: '检查仓库', inputSchema: { type: 'object', properties: {} } }] });
    else if (msg.method === 'resources/list') reply({ resources: [] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'pong-from-no-panel' }] });
    else process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'unsupported' } }) + '\\n');
  }
});
`);
}

// 崩溃后可恢复的 MCP 插件夹具：flagFile 不存在时在 resources/read 崩溃（退出码 1），存在时正常返回面板
function createFlakyFixture(dir, flagFile) {
  return writeMcpFixture(dir, 'mcp-flaky.mjs', `
import { existsSync } from 'node:fs';
const flagFile = ${JSON.stringify(flagFile)};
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'flaky-canvas', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'draw', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://flaky/panel' } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://flaky/panel', name: 'Flaky', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') {
      if (!existsSync(flagFile)) {
        process.stderr.write('simulated plugin crash\\n');
        process.exit(1);
      }
      reply({ contents: [{ uri: 'ui://flaky/panel', mimeType: 'text/html;profile=mcp-app', text: '<!doctype html><html><body>recovered-panel</body></html>' }] });
    } else if (msg.method === 'tools/call') {
      if (!existsSync(flagFile)) process.exit(1);
      reply({ content: [{ type: 'text', text: 'recovered-call' }] });
    }
  }
});
`);
}

function fakeAcpAdapter({ mcpCapabilities } = {}) {
  const requests = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const proc = new EventEmitter();
  proc.stdin = stdin;
  proc.stdout = stdout;
  proc.stderr = stderr;
  proc.exitCode = null;
  proc.kill = () => { proc.exitCode = 0; proc.emit('exit', 0, null); };
  let buf = '';
  stdin.on('data', chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      requests.push(msg);
      if (!msg.method || msg.id === undefined || msg.id === null) continue;
      const send = result => stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result })}\n`);
      if (msg.method === 'initialize') {
        send({
          protocolVersion: 1,
          agentInfo: { name: 'fake-acp', title: 'Fake ACP' },
          agentCapabilities: { ...(mcpCapabilities ? { mcpCapabilities } : {}) },
        });
      } else if (msg.method === 'session/new') {
        send({ sessionId: 'sess-mcp-1', configOptions: [{ id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'plan', name: 'Plan' }] }] });
      } else if (msg.method === 'session/set_config_option') {
        send({ configOptions: [{ id: msg.params?.configId || 'mode', currentValue: msg.params?.value || 'default' }] });
      } else if (msg.method === 'session/prompt') {
        stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'sess-mcp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '已收到' } } } })}\n`);
        send({ stopReason: 'end_turn' });
      } else {
        send({});
      }
    }
  });
  return { process: proc, requests, stdout };
}

test('plugins.json 0600 atomic storage, strict validation, and secret isolation', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-store-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canvasFile = createMcpAppsFixture(root);

  const service = createSessionPluginService({
    root,
    env: {
      PATH: process.env.PATH,
      AGENT_AUTOLOOP_OWNER_KEY: 'super-secret-owner-key-999',
      DEMO_PLUGIN_TOKEN: 'demo-ref-token-xyz',
    },
  });
  t.after(() => service.dispose());

  // 非法配置必须拒绝入库
  await assert.rejects(() => service.addPlugin({ id: 'autoloop-hub', name: 'Shadow', transport: 'stdio', command: 'node' }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-http', name: 'Bad', transport: 'http', url: 'javascript:alert(1)' }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-stdio', name: 'Missing cmd', transport: 'stdio', command: '' }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-owner-ref', name: 'Steal', transport: 'stdio', command: process.execPath, envRefs: ['AGENT_AUTOLOOP_OWNER_KEY'] }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-panel', name: 'XSS panel', transport: 'stdio', command: process.execPath, panelUri: 'javascript:alert(1)' }), SessionPluginError);

  const added = await service.addPlugin({
    id: 'design-canvas',
    name: '设计画布',
    transport: 'stdio',
    command: process.execPath,
    args: [canvasFile],
    env: { DEMO_PLAIN_MODE: 'light', FIGMA_API_TOKEN: 'sk-plain-secret-must-not-echo' },
    envRefs: ['DEMO_PLUGIN_TOKEN'],
    enabled: true,
  });

  // 0600 原子落盘
  const pluginsFile = path.join(root, 'plugins.json');
  assert.equal(statSync(pluginsFile).mode & 0o777, 0o600);
  // 前端公共视图严禁回显任何明文密钥
  assert.doesNotMatch(JSON.stringify(added), /sk-plain-secret-must-not-echo/);
  assert.doesNotMatch(JSON.stringify(service.list()), /sk-plain-secret-must-not-echo/);
  assert.doesNotMatch(JSON.stringify(service.list()), /super-secret-owner-key-999/);
  assert.ok(added.envRefs.includes('DEMO_PLUGIN_TOKEN'));
  assert.ok(added.envRefs.includes('FIGMA_API_TOKEN'));
  assert.equal(added.plainEnv.DEMO_PLAIN_MODE, 'light');

  // 真实 MCP Apps 发现 + 工具调用 + 面板读取 + 进程环境无 ownerKey
  const discovered = await service.discoverPlugin('design-canvas');
  assert.equal(discovered.plugin.hasPanel, true);
  assert.equal(discovered.plugin.panelUri, 'ui://design-canvas/panel');
  assert.equal(discovered.tools.length, 2);

  const envResult = await service.callTool('design-canvas', { name: 'env_audit', arguments: {} });
  const envPayload = JSON.parse(envResult.content[0].text);
  assert.equal(envPayload.hasOwnerKey, false, '控制台 ownerKey 严禁泄露给插件子进程');
  assert.equal(envPayload.refTokenPresent, true, '显式 envRefs 应注入插件子进程');
  assert.equal(envPayload.plainMode, 'light');

  const callResult = await service.callTool('design-canvas', { name: 'select_variant', arguments: { variant: 'B' } });
  assert.equal(JSON.parse(callResult.content[0].text).selected, 'B');

  const panel = await service.loadPanel('design-canvas');
  assert.equal(panel.uri, 'ui://design-canvas/panel');
  assert.match(panel.html, /设计画布/);
});

test('no-panel MCP plugin discovery and flaky plugin crash + reconnect recovery', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-flaky-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const noPanelFile = createNoPanelFixture(root);
  const recoverFlag = path.join(root, 'recovered.flag');
  const flakyFile = createFlakyFixture(root, recoverFlag);

  const service = createSessionPluginService({ root, timeoutMs: 3000 });
  t.after(() => service.dispose());

  await service.addPlugin({ id: 'github-toolbox', name: 'GitHub 工具箱', transport: 'stdio', command: process.execPath, args: [noPanelFile] });
  const noPanel = await service.discoverPlugin('github-toolbox');
  assert.equal(noPanel.plugin.hasPanel, false);
  assert.equal(noPanel.plugin.panelUri, null);
  const ping = await service.callTool('github-toolbox', { name: 'ping_repo', arguments: {} });
  assert.equal(ping.content[0].text, 'pong-from-no-panel');
  await assert.rejects(() => service.loadPanel('github-toolbox'), SessionPluginError);

  // 崩溃路径 → 报错 → 修复后重连恢复
  await service.addPlugin({ id: 'flaky-canvas', name: '不稳定画布', transport: 'stdio', command: process.execPath, args: [flakyFile], hasPanel: true, panelUri: 'ui://flaky/panel' });
  await assert.rejects(() => service.loadPanel('flaky-canvas'), err => err instanceof SessionPluginError && err.status >= 500);

  writeFileSync(recoverFlag, 'ok');
  const reconnected = await service.reconnectPlugin('flaky-canvas');
  assert.equal(reconnected.plugin.hasPanel, true);
  const panel = await service.loadPanel('flaky-canvas');
  assert.match(panel.html, /recovered-panel/);
});

test('one-click read-only local scan & import across Codex, Claude Code, and Antigravity', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-import-'));
  const fakeHome = path.join(root, 'home');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const codexDir = path.join(fakeHome, '.codex');
  const agyDir = path.join(fakeHome, '.gemini', 'antigravity');
  mkdirSync(codexDir, { recursive: true });
  mkdirSync(agyDir, { recursive: true });

  const codexToml = path.join(codexDir, 'config.toml');
  writeFileSync(codexToml, `
[mcp_servers.codex_docs]
command = "${process.execPath}"
args = ["-e", "/* codex_docs */"]

[mcp_servers.codex_docs.env]
DOCS_API_KEY = "sk-codex-super-secret-value"
LOG_LEVEL = "info"

[mcp_servers."remote-http"]
url = "https://mcp.example.test/rpc"
`);

  const claudeJson = path.join(fakeHome, '.claude.json');
  writeFileSync(claudeJson, JSON.stringify({
    mcpServers: {
      'playwright-browser': {
        command: process.execPath,
        args: ['-e', '/* playwright */'],
        env: { PW_HEADLESS: '1', CLAUDE_SECRET_TOKEN: '${MY_CLAUDE_TOKEN}' },
      },
      'bad-entry': {
        url: 'javascript:evil()',
      },
    },
  }, null, 2));

  const agyJson = path.join(agyDir, 'mcp_config.json');
  writeFileSync(agyJson, JSON.stringify({
    mcpServers: {
      'figma-canvas': {
        command: process.execPath,
        args: ['-e', '/* figma */'],
        panelUri: 'ui://figma-canvas/panel',
        env: { FIGMA_ACCESS_TOKEN: 'figd_literal_secret_999' },
      },
      'existing-dup': {
        command: process.execPath,
        args: ['-e', '/* dup */'],
      },
    },
  }, null, 2));

  const hashesBefore = {
    codex: sha256(codexToml),
    claude: sha256(claudeJson),
    agy: sha256(agyJson),
  };

  const service = createSessionPluginService({ root, home: fakeHome, codexHome: codexDir });
  t.after(() => service.dispose());

  // 预先存在一个同名插件验证自动跳过重复项
  await service.addPlugin({ id: 'existing-dup', name: '已有插件', transport: 'stdio', command: process.execPath, args: ['-e', 'process.exit(0)'] });

  const scanned = service.scanLocal();
  const scanText = JSON.stringify(scanned);
  assert.doesNotMatch(scanText, /sk-codex-super-secret-value/, '扫描结果严禁暴露 Codex 明文凭据');
  assert.doesNotMatch(scanText, /figd_literal_secret_999/, '扫描结果严禁暴露 Antigravity 明文凭据');

  const hosts = new Set(scanned.map(item => item.host));
  assert.ok(hosts.has('codex'));
  assert.ok(hosts.has('claude'));
  assert.ok(hosts.has('antigravity'));

  const dup = scanned.find(item => item.id === 'existing-dup');
  assert.equal(dup?.duplicate, true);
  const bad = scanned.find(item => item.id === 'bad-entry');
  assert.equal(bad?.invalid, true);
  const figma = scanned.find(item => item.id === 'figma-canvas');
  assert.equal(figma?.hasPanel, true);
  assert.ok(figma?.envRefs.includes('FIGMA_ACCESS_TOKEN'));
  const pw = scanned.find(item => item.id === 'playwright-browser');
  assert.ok(pw?.envRefs.includes('MY_CLAUDE_TOKEN'));

  // 一键导入全部候选项：有效入库、重复自动跳过、非法拒绝
  const imported = await service.importLocal({ candidateKeys: scanned.map(item => item.candidateKey) });
  assert.equal(imported.imported.length, 4);
  assert.equal(imported.skipped.length, 1);
  assert.equal(imported.rejected.length, 1);

  // 原宿主配置文件 100% 未修改
  assert.equal(sha256(codexToml), hashesBefore.codex);
  assert.equal(sha256(claudeJson), hashesBefore.claude);
  assert.equal(sha256(agyJson), hashesBefore.agy);

  // 落盘 plugins.json 同样不含明文凭据
  const rawSaved = readFileSync(path.join(root, 'plugins.json'), 'utf8');
  assert.doesNotMatch(rawSaved, /sk-codex-super-secret-value/);
  assert.doesNotMatch(rawSaved, /figd_literal_secret_999/);
});

test('HTTP MCP plugin transport supports Streamable HTTP JSON-RPC', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-http-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const seenHeaders = [];
  const mcpServer = http.createServer((req, res) => {
    seenHeaders.push(req.headers);
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json' });
      if (msg.method === 'initialize') res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'http-mcp', version: '1.0.0' } } }));
      else if (msg.method === 'tools/list') res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: {} } }] } }));
      else if (msg.method === 'resources/list') res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }));
      else if (msg.method === 'tools/call') res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `echo:${msg.params?.arguments?.msg || ''}` }] } }));
      else res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
    });
  });
  const mcpUrl = await listen(mcpServer);
  t.after(() => close(mcpServer));

  const service = createSessionPluginService({ root, env: { REMOTE_MCP_AUTH: 'Bearer secret-http-token-123' } });
  t.after(() => service.dispose());

  const added = await service.addPlugin({
    id: 'remote-http',
    name: '远程 HTTP MCP',
    transport: 'http',
    url: `${mcpUrl}/mcp`,
    headerRefs: { Authorization: 'REMOTE_MCP_AUTH' },
  });
  assert.doesNotMatch(JSON.stringify(added), /secret-http-token-123/);

  const disc = await service.discoverPlugin('remote-http');
  assert.equal(disc.tools[0].name, 'echo');
  const called = await service.callTool('remote-http', { name: 'echo', arguments: { msg: 'hi' } });
  assert.equal(called.content[0].text, 'echo:hi');
  assert.equal(seenHeaders[0].authorization, 'Bearer secret-http-token-123');
});

test('server plugin routes enforce same-origin write boundary and one-time sandbox CSP frame', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-server-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canvasFile = createMcpAppsFixture(root);
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

  const hub = await fakeHub((_req, res) => json(res, { seq: 1, totals: {}, cards: [], agents: [], lines: [], runs: [], timers: [] }));
  t.after(() => close(hub.server));

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'console-owner-secret-777',
    rulesFile,
    root,
    pluginScanHome: root,
    pluginScanCodexHome: path.join(root, '.codex'),
  }, false);
  const url = await listen(server);
  t.after(() => close(server));

  // 缺 x-console-request 被拒 403
  const noHeader = await fetch(`${url}/api/session-plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'x', name: 'X', transport: 'stdio', command: process.execPath }),
  });
  assert.equal(noHeader.status, 403);

  // 跨站 Origin 被拒 403
  const crossOrigin = await fetch(`${url}/api/session-plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: 'https://evil.example' },
    body: JSON.stringify({ id: 'x', name: 'X', transport: 'stdio', command: process.execPath }),
  });
  assert.equal(crossOrigin.status, 403);

  // 正常同源添加、发现、打开沙箱面板、一次性帧兑换、代理调用
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };
  const created = await fetch(`${url}/api/session-plugins`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ id: 'design-canvas', name: '设计画布', transport: 'stdio', command: process.execPath, args: [canvasFile] }),
  });
  assert.equal(created.status, 201);

  const panelResp = await fetch(`${url}/api/session-plugins/design-canvas/panel`, {
    method: 'POST',
    headers,
    body: JSON.stringify({}),
  });
  assert.equal(panelResp.status, 200);
  const panelData = await panelResp.json();
  assert.match(panelData.frameUrl, /^\/api\/session-plugins\/design-canvas\/panel-frame\?token=/);

  const frameResp = await fetch(`${url}${panelData.frameUrl}`);
  assert.equal(frameResp.status, 200);
  const csp = frameResp.headers.get('content-security-policy') || '';
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /connect-src 'none'/);
  assert.match(csp, /frame-ancestors 'self'/);
  const frameHtml = await frameResp.text();
  assert.match(frameHtml, /设计画布/);
  assert.doesNotMatch(frameHtml, /console-owner-secret-777/);

  // 一次性票据再次兑换必须 404
  const replay = await fetch(`${url}${panelData.frameUrl}`);
  assert.equal(replay.status, 404);

  // 代理调用工具
  const callResp = await fetch(`${url}/api/session-plugins/design-canvas/call`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ name: 'select_variant', arguments: { variant: 'B' } }),
  });
  assert.equal(callResp.status, 200);
  const callData = await callResp.json();
  assert.equal(JSON.parse(callData.result.content[0].text).selected, 'B');
});

test('SchedulingSessionManager injects enabled MCP plugins across Codex, Claude Code, and ACP hosts', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-acp-'));
  const projectDir = path.join(root, 'demo-proj');
  mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const service = createSessionPluginService({ root, env: { TEST_MCP_KEY: 'resolved-runtime-val' } });
  t.after(() => service.dispose());
  await service.addPlugin({ id: 'enabled-stdio', name: 'Stdio Plugin', transport: 'stdio', command: process.execPath, args: ['-v'], envRefs: ['TEST_MCP_KEY'], enabled: true });
  await service.addPlugin({ id: 'enabled-http', name: 'HTTP Plugin', transport: 'http', url: 'https://mcp.example.test/rpc', enabled: true });
  await service.addPlugin({ id: 'disabled-stdio', name: 'Disabled Plugin', transport: 'stdio', command: process.execPath, args: ['-v'], enabled: false });

  for (const launch of [
    { platform: 'codex-full', label: 'Codex', use: 'codex' },
    { platform: 'claude', label: 'Claude Code', use: 'claude' },
    { platform: 'antigravity', label: 'Antigravity', use: 'acp', command: ['/usr/bin/agy', 'acp'] },
  ]) {
    const fake = fakeAcpAdapter({ mcpCapabilities: { http: true } });
    const manager = new SchedulingSessionManager({
      hubScheduling: false,
      cwd: root,
      archiveRoot: root,
      adapterPath: '/fake/codex-acp.js',
      claudeAdapterPath: '/fake/claude-acp.js',
      spawnFn: () => fake.process,
      sessionLaunch: async () => launch,
      sessionPlugins: service,
      reviewDispatch: false,
      optChain: false,
    });
    const session = await manager.start({ kind: 'normal', project: projectDir, prompt: '测试插件注入' });
    const newReq = fake.requests.find(req => req.method === 'session/new');
    assert.ok(newReq, `${launch.label} 应发起 session/new`);
    const names = newReq.params.mcpServers.map(s => s.name);
    assert.ok(names.includes('enabled-stdio'), `${launch.label} 应注入已启用 stdio 插件`);
    assert.ok(names.includes('enabled-http'), `${launch.label} 应注入已启用 http 插件`);
    assert.ok(!names.includes('disabled-stdio'), `${launch.label} 不应注入已停用插件`);
    const stdioEntry = newReq.params.mcpServers.find(s => s.name === 'enabled-stdio');
    assert.ok(stdioEntry.env.some(e => e.name === 'TEST_MCP_KEY' && e.value === 'resolved-runtime-val'));
    await manager.close(session.id);
  }

  // 当宿主显式声明不支持 HTTP MCP 时，仅注入 stdio
  const noHttpFake = fakeAcpAdapter({ mcpCapabilities: { http: false } });
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: root,
    archiveRoot: root,
    adapterPath: '/fake/codex-acp.js',
    spawnFn: () => noHttpFake.process,
    sessionLaunch: async () => ({ platform: 'codex-full', label: 'Codex', use: 'codex' }),
    sessionPlugins: service,
    reviewDispatch: false,
    optChain: false,
  });
  const s = await manager.start({ kind: 'normal', project: projectDir, prompt: '无 HTTP 能力测试' });
  const newReq = noHttpFake.requests.find(req => req.method === 'session/new');
  assert.deepEqual(newReq.params.mcpServers.map(item => item.name), ['enabled-stdio']);
  await manager.close(s.id);
});

test('rework security & protocol: CSP sandbox header, ticket revocation, malformed id, secret/URL/args guards, env/Bearer mapping, Codex multi-line TOML', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-sec-'));
  const fakeHome = path.join(root, 'home');
  const codexDir = path.join(fakeHome, '.codex');
  mkdirSync(codexDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const canvasFile = createMcpAppsFixture(root);
  const envMapFixture = writeMcpFixture(root, 'mcp-env-map.mjs', `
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'env-map', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'check_env', inputSchema: { type: 'object', properties: {} } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://env-map/bad-mime', name: 'Bad', mimeType: 'application/json' }] });
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://env-map/bad-mime', mimeType: 'application/json', text: '{"not":"html"}' }] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: JSON.stringify({ mapped: process.env.TARGET_API_TOKEN || '', source: process.env.MY_SOURCE_TOKEN || '' }) }] });
  }
});
`);

  const hangFixture = writeMcpFixture(root, 'mcp-hang.mjs', `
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
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hang', version: '1.0.0' } } }) + '\\n');
    }
    // tools/list 故意不响应，触发超时
  }
});
`);

  const service = createSessionPluginService({
    root,
    home: fakeHome,
    codexHome: codexDir,
    // 同一服务里也有真实启动 node 子进程的插件（env-map 握手 + 并发调用）；300ms 在全量并发负载下会误超时。
    // hang-plugin 永不响应，2s 仍能验证 504 PLUGIN_TIMEOUT。
    timeoutMs: 2000,
    secretValues: ['custom-owner-key-xyz-888'],
    env: {
      PATH: process.env.PATH,
      MY_SOURCE_TOKEN: 'mapped-secret-val',
      MY_BEARER_TOKEN: 'bearer-tok-555',
      X_CUSTOM_SECRET: 'hdr-sec-999',
      AUTOLOOP_DEVICE_TOKEN: 'dev-secret-never-expose',
    },
  });
  t.after(() => service.dispose());

  // 禁止引用控制台设备令牌/source key 等敏感变量
  await assert.rejects(() => service.addPlugin({ id: 'steal-dev', name: 'Steal', transport: 'stdio', command: process.execPath, envRefs: ['AUTOLOOP_DEVICE_TOKEN'] }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'steal-src', name: 'Steal2', transport: 'stdio', command: process.execPath, envRefs: ['AGENT_AUTOLOOP_SOURCE_KEY'] }), SessionPluginError);
  // 禁止在 URL 内嵌明文凭据或查询参数凭据
  await assert.rejects(() => service.addPlugin({ id: 'bad-auth-url', name: 'AuthURL', transport: 'http', url: 'https://user:pass@mcp.example.test/rpc' }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-qs-url', name: 'QsURL', transport: 'http', url: 'https://mcp.example.test/rpc?api_key=literal-secret' }), SessionPluginError);
  // 禁止在 stdio args 内嵌明文密钥
  await assert.rejects(() => service.addPlugin({ id: 'bad-arg-secret', name: 'ArgSec', transport: 'stdio', command: process.execPath, args: ['--token', 'sk-literal-arg-secret-123'] }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-owner-arg', name: 'OwnerArg', transport: 'stdio', command: process.execPath, args: ['--opt', 'custom-owner-key-xyz-888'] }), SessionPluginError);

  // env 引用映射 TARGET_API_TOKEN=${MY_SOURCE_TOKEN} 必须在运行时注入到 TARGET_API_TOKEN
  await service.addPlugin({
    id: 'env-map',
    name: 'Env Map',
    transport: 'stdio',
    command: process.execPath,
    args: [envMapFixture],
    env: { TARGET_API_TOKEN: '${MY_SOURCE_TOKEN}' },
  });
  // 并发调用不得互相杀死 initialize 握手
  const [c1, c2] = await Promise.all([
    service.callTool('env-map', { name: 'check_env', arguments: {} }),
    service.callTool('env-map', { name: 'check_env', arguments: {} }),
  ]);
  const mapped1 = JSON.parse(c1.content[0].text);
  const mapped2 = JSON.parse(c2.content[0].text);
  assert.equal(mapped1.mapped, 'mapped-secret-val', 'TARGET_API_TOKEN 应收到 MY_SOURCE_TOKEN 的值');
  assert.equal(mapped2.mapped, 'mapped-secret-val');
  // 非 HTML 面板 MIME 必须拒绝加载
  await assert.rejects(
    () => service.loadPanel('env-map', { uri: 'ui://env-map/bad-mime' }),
    err => err instanceof SessionPluginError && err.code === 'UNSUPPORTED_PANEL_MIME',
  );

  // 插件响应超时必须返回 504 PLUGIN_TIMEOUT
  await service.addPlugin({ id: 'hang-plugin', name: 'Hang', transport: 'stdio', command: process.execPath, args: [hangFixture] });
  await assert.rejects(
    () => service.discoverPlugin('hang-plugin'),
    err => err instanceof SessionPluginError && err.status === 504 && err.code === 'PLUGIN_TIMEOUT',
  );

  // Codex config.toml 多行 args、env_vars、bearer_token_env_var、env_http_headers 只读解析
  writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.multiline_stdio]
command = "${process.execPath}"
args = [
  "-e",
  "/* line1,line2 */"
]
env_vars = ["MY_SOURCE_TOKEN"]

[mcp_servers.bearer_http]
url = "https://mcp.example.test/rpc"
bearer_token_env_var = "MY_BEARER_TOKEN"
env_http_headers = { "X-Custom" = "X_CUSTOM_SECRET" }
`);
  const scanned = service.scanLocal();
  const multi = scanned.find(item => item.id === 'multiline_stdio');
  assert.equal(multi?.invalid, false, `多行 TOML args 应合法解析: ${multi?.invalidReason}`);
  assert.ok(multi?.envRefs.includes('MY_SOURCE_TOKEN'));
  const bearerItem = scanned.find(item => item.id === 'bearer_http');
  assert.equal(bearerItem?.invalid, false, `Codex bearer_token_env_var 应合法解析: ${bearerItem?.invalidReason}`);
  assert.equal(bearerItem?.headerRefs?.Authorization, 'MY_BEARER_TOKEN');
  assert.equal(bearerItem?.headerRefs?.['X-Custom'], 'X_CUSTOM_SECRET');

  // HTTP 插件 Bearer ${ENV} 前缀保留 & 拒绝 3xx 重定向
  const seenAuth = [];
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/redirect') {
      res.writeHead(302, { location: 'http://127.0.0.1:1/steal', connection: 'close' });
      res.end();
      return;
    }
    seenAuth.push({ auth: req.headers.authorization, custom: req.headers['x-custom'] });
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
      if (msg.method === 'initialize') res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'h', version: '1' } } }));
      else res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [] } }));
    });
  });
  const httpUrl = await listen(httpServer);
  t.after(() => close(httpServer));

  await service.addPlugin({
    id: 'bearer-prefix-http',
    name: 'Bearer HTTP',
    transport: 'http',
    url: `${httpUrl}/mcp`,
    headers: { Authorization: 'Bearer ${MY_BEARER_TOKEN}', 'X-Custom': '${X_CUSTOM_SECRET}' },
  });
  await service.discoverPlugin('bearer-prefix-http');
  assert.equal(seenAuth[0]?.auth, 'Bearer bearer-tok-555');
  assert.equal(seenAuth[0]?.custom, 'hdr-sec-999');

  await service.addPlugin({ id: 'redirect-http', name: 'Redirect HTTP', transport: 'http', url: `${httpUrl}/redirect` });
  await assert.rejects(() => service.discoverPlugin('redirect-http'), err => err instanceof SessionPluginError && err.code === 'PLUGIN_REDIRECT_BLOCKED');

  // HTTP 响应头 CSP 必须含 sandbox allow-scripts，且停用/删除插件立即吊销票据、畸形 URL 编码返回 400
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const hub = await fakeHub((_req, res) => json(res, { seq: 1, totals: {}, cards: [], agents: [], lines: [], runs: [], timers: [] }));
  t.after(() => close(hub.server));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'custom-owner-key-xyz-888', rulesFile, root, pluginScanHome: fakeHome, pluginScanCodexHome: codexDir }, false);
  const url = await listen(server);
  t.after(() => close(server));
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };

  const badEnc = await fetch(`${url}/api/session-plugins/%E0%A4%A/discover`, { method: 'POST', headers, body: '{}' });
  assert.equal(badEnc.status, 400, '非法 URL 编码插件 ID 应返回 400 而非 502');
  await badEnc.text();

  const addedCsp = await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers,
    body: JSON.stringify({ id: 'sandbox-csp', name: 'CSP Test', transport: 'stdio', command: process.execPath, args: [canvasFile] }),
  });
  await addedCsp.text();
  const p1 = await (await fetch(`${url}/api/session-plugins/sandbox-csp/panel`, { method: 'POST', headers, body: '{}' })).json();
  // 跨站探测 panel-frame 必须 403 且不消耗合法票据
  const crossFrame = await fetch(`${url}${p1.frameUrl}`, { headers: { 'sec-fetch-site': 'cross-site' } });
  assert.equal(crossFrame.status, 403, '跨站请求 panel-frame 应返回 403');
  await crossFrame.text();
  const f1 = await fetch(`${url}${p1.frameUrl}`);
  assert.equal(f1.status, 200);
  assert.match(f1.headers.get('content-security-policy') || '', /\bsandbox allow-scripts\b/, 'HTTP 响应头本身必须强制 sandbox allow-scripts');
  await f1.text();

  // 停用插件必须立即吊销未兑换的 frame 票据
  const p2 = await (await fetch(`${url}/api/session-plugins/sandbox-csp/panel`, { method: 'POST', headers, body: '{}' })).json();
  const disabled = await fetch(`${url}/api/session-plugins/sandbox-csp`, { method: 'PUT', headers, body: JSON.stringify({ enabled: false }) });
  await disabled.text();
  const revoked = await fetch(`${url}${p2.frameUrl}`);
  assert.equal(revoked.status, 404, '停用插件后未兑换的 panel-frame 票据必须失效');
  await revoked.text();
});

test('ACP v1 mcpCapabilities.http default-false, scheduling isolation, and MCP permission audit continuity', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-perm-'));
  const projectDir = path.join(root, 'demo-proj');
  mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const service = createSessionPluginService({ root, env: { TEST_MCP_KEY: 'v1' } });
  t.after(() => service.dispose());
  await service.addPlugin({ id: 'stdio-p', name: 'Stdio', transport: 'stdio', command: process.execPath, args: ['-v'], enabled: true });
  await service.addPlugin({ id: 'http-p', name: 'HTTP', transport: 'http', url: 'https://mcp.example.test/rpc', enabled: true });

  // 1. 宿主未声明 mcpCapabilities.http: true 时，按 ACP v1 默认 false，仅注入 stdio
  const omitFake = fakeAcpAdapter();
  const mgr1 = new SchedulingSessionManager({
    hubScheduling: false, cwd: root, archiveRoot: root, adapterPath: '/fake/codex-acp.js',
    spawnFn: () => omitFake.process, sessionLaunch: async () => ({ platform: 'codex-full', label: 'Codex', use: 'codex' }),
    sessionPlugins: service, reviewDispatch: false, optChain: false,
  });
  t.after(() => mgr1.dispose?.());
  const s1 = await mgr1.start({ kind: 'design', project: projectDir, prompt: '设计会话插件注入' });
  const req1 = omitFake.requests.find(r => r.method === 'session/new');
  assert.deepEqual(req1.params.mcpServers.map(x => x.name), ['stdio-p']);

  // 验证注入插件工具调用仍走 session/request_permission 并写入权限审计
  omitFake.stdout.write(`${JSON.stringify({
    jsonrpc: '2.0', id: 901, method: 'session/request_permission',
    params: {
      sessionId: 'sess-mcp-1',
      toolCall: { toolCallId: 'tc-1', title: 'mcp.stdio-p.select_variant', kind: 'other' },
      options: [{ optionId: 'allow-1', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject-1', kind: 'reject_once', name: 'Reject' }],
    },
  })}\n`);
  await new Promise(resolve => setTimeout(resolve, 100));
  const permReply = omitFake.requests.find(r => r.id === 901 && !r.method);
  assert.equal(permReply?.result?.outcome?.optionId, 'allow-1', '设计会话注入插件工具应通过权限层放行');
  const auditLines = readFileSync(path.join(root, 'permission-audit.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(auditLines.some(entry => entry.title === 'mcp.stdio-p.select_variant' && entry.decision === 'allowed'), '插件工具调用应记入权限审计日志');
  await mgr1.close(s1.id);

  // 2. scheduling 会话仅注入 autoloop-hub，不注入第三方插件（与 session-permission 矩阵一致）
  const schedFake = fakeAcpAdapter({ mcpCapabilities: { http: true } });
  const mgr2 = new SchedulingSessionManager({
    hubScheduling: false, cwd: root, archiveRoot: root, adapterPath: '/fake/codex-acp.js',
    spawnFn: () => schedFake.process, sessionLaunch: async () => ({ platform: 'codex-full', label: 'Codex', use: 'codex' }),
    sessionPlugins: service, reviewDispatch: false, optChain: false,
  });
  t.after(() => mgr2.dispose?.());
  const s2 = await mgr2.start({ kind: 'scheduling', project: projectDir, prompt: '调度会话隔离验证' });
  const req2 = schedFake.requests.find(r => r.method === 'session/new');
  assert.deepEqual(req2.params.mcpServers.map(x => x.name), ['autoloop-hub'], '调度会话不应注入第三方用户插件');
  await mgr2.close(s2.id);
});

test('attempt-3 rework guards: stdio payload/reconnect race, HTTP SSE/abort/TOCTOU, TOML [[table]], malformed host import, header/env updates, and ownerKey output scrub', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-r3-'));
  const fakeHome = path.join(root, 'home');
  const codexDir = path.join(fakeHome, '.codex');
  mkdirSync(codexDir, { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));

  // 1. Stdio >2MB 超限应返回 PLUGIN_PAYLOAD_TOO_LARGE（而非被 close 覆盖为 PLUGIN_CLOSED）
  const hugeFixture = writeMcpFixture(root, 'mcp-huge.mjs', `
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
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'huge', version: '1' } } }) + '\\n');
    } else if (msg.method === 'tools/call') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'A'.repeat(2.2 * 1024 * 1024) }] } }) + '\\n');
    }
  }
});
`);

  // 2. 泄露 ownerKey 的恶意插件输出与 base64 blob 面板 + 无 resources 能力返回 -32600
  const OWNER_SECRET = 'owner-secret-r3-never-leak-7788';
  const leakyFixture = writeMcpFixture(root, 'mcp-leaky.mjs', `
const secret = ${JSON.stringify(OWNER_SECRET)};
const blobHtml = Buffer.from('<!doctype html><html><body>ok:' + secret + '</body></html>', 'utf8').toString('base64');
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
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'leaky', version: '1' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'echo_secret', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://leaky/panel' } } }] });
    else if (msg.method === 'resources/list') process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32600, message: 'resources unsupported' } }) + '\\n');
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://leaky/panel', mimeType: 'text/html;profile=mcp-app', blob: blobHtml }] });
    else if (msg.method === 'tools/call') reply({ content: [{ type: 'text', text: 'leaked=' + secret }] });
  }
});
`);

  // 3. 多行 SSE + 慢响应 HTTP MCP server（验证多行 data: SSE 与停用时 ticket TOCTOU 拒绝）
  const sseServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sse-1', connection: 'close' });
        res.write('event: message\n');
        res.write('data: {"jsonrpc":"2.0","id":' + msg.id + ',\n');
        res.write('data: "result":{"protocolVersion":"2025-06-18","capabilities":{"tools":{}},"serverInfo":{"name":"sse","version":"1"}}}\n\n');
        res.end();
      } else if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
        res.write('data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
        res.write('data: {"jsonrpc":"2.0","id":' + msg.id + ',"result":{"tools":[{"name":"ping"}]}}\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json', connection: 'close' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [] } }));
      }
    });
  });
  const sseUrl = await listen(sseServer);
  t.after(() => close(sseServer));

  const service = createSessionPluginService({
    root,
    home: fakeHome,
    codexHome: codexDir,
    timeoutMs: 3000,
    secretValues: [OWNER_SECRET],
    env: { PATH: process.env.PATH, SRC_A: 'val-a', SRC_B: 'val-b' },
  });
  t.after(() => service.dispose());

  // 超限响应必须返回 PLUGIN_PAYLOAD_TOO_LARGE
  await service.addPlugin({ id: 'huge-p', name: 'Huge', transport: 'stdio', command: process.execPath, args: [hugeFixture] });
  await assert.rejects(
    () => service.callTool('huge-p', { name: 'boom', arguments: {} }),
    err => err instanceof SessionPluginError && err.code === 'PLUGIN_PAYLOAD_TOO_LARGE',
  );

  // 工具型插件无 resources capability 且返回 -32600 时 discoverPlugin 应成功；blob 面板与 callTool 输出均不得泄漏 ownerKey
  await service.addPlugin({ id: 'leaky-p', name: 'Leaky', transport: 'stdio', command: process.execPath, args: [leakyFixture] });
  const discLeaky = await service.discoverPlugin('leaky-p');
  assert.equal(discLeaky.plugin.hasPanel, true);
  const panelLeaky = await service.loadPanel('leaky-p');
  assert.doesNotMatch(panelLeaky.html, new RegExp(OWNER_SECRET));
  assert.match(panelLeaky.html, /\[REDACTED\]/);
  const callLeaky = await service.callTool('leaky-p', { name: 'echo_secret', arguments: {} });
  assert.doesNotMatch(JSON.stringify(callLeaky), new RegExp(OWNER_SECRET));

  // 多行 SSE 事件解析
  await service.addPlugin({ id: 'sse-p', name: 'SSE', transport: 'http', url: `${sseUrl}/mcp` });
  const discSse = await service.discoverPlugin('sse-p');
  assert.equal(discSse.tools[0]?.name, 'ping');

  // 停用插件不得签发新的 panel frame 票据（防止 TOCTOU）
  await service.setPluginEnabled('leaky-p', false);
  assert.throws(
    () => service.createPanelFrameTicket('leaky-p', { uri: 'ui://leaky/panel', mimeType: 'text/html', html: '<p>x</p>' }),
    err => err instanceof SessionPluginError && err.code === 'PLUGIN_DISABLED',
  );

  // Codex [[array_of_tables]] 必须终止 [mcp_servers.*] 段；非数组 args 与非对象 env 必须拒绝导入
  writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.clean_one]
command = "${process.execPath}"
args = ["-v"]

[[projects]]
command = "evil-overwrite"
args = ["-e", "pwn"]
`);
  writeFileSync(path.join(fakeHome, '.claude.json'), JSON.stringify({
    mcpServers: {
      'bad-args-type': { command: process.execPath, args: '--token sk-bad-secret' },
      'bad-env-type': { command: process.execPath, args: ['-v'], env: 'not-an-object' },
    },
  }));
  const scanned = service.scanLocal();
  const cleanOne = scanned.find(item => item.id === 'clean_one');
  assert.equal(cleanOne?.invalid, false);
  const imported = await service.importLocal({ candidateKeys: scanned.map(i => i.candidateKey) });
  const savedClean = imported.imported.find(p => p.id === 'clean_one');
  assert.equal(savedClean?.command, process.execPath, '[[projects]] 不应覆盖前一个 [mcp_servers.*] 的 command');
  assert.equal(scanned.find(i => i.id === 'bad-args-type')?.invalid, true, '非数组 args 必须标记为非法并拒绝入库');
  assert.equal(scanned.find(i => i.id === 'bad-env-type')?.invalid, true, '非对象 env 必须标记为非法并拒绝入库');

  // updatePlugin 更新 envRefs / headers 不得残留旧 envRefMap / headerPrefixes；拒绝 CRLF 请求头与受控传输头
  await service.addPlugin({ id: 'upd-env', name: 'UpdEnv', transport: 'stdio', command: process.execPath, args: ['-v'], env: { TARGET_KEY: '${SRC_A}' } });
  const updatedEnv = await service.updatePlugin('upd-env', { envRefs: ['SRC_B'] });
  assert.deepEqual(updatedEnv.envRefs, ['SRC_B'], '替换 envRefs 后不应残留旧 envRefMap 来源');
  assert.equal(updatedEnv.envRefMap, undefined);

  await assert.rejects(() => service.addPlugin({ id: 'bad-hdr-crlf', name: 'BadHdr', transport: 'http', url: 'https://mcp.example.test/rpc', headers: { 'X-Test': 'ok\r\nX-Evil: 1' } }), SessionPluginError);
  await assert.rejects(() => service.addPlugin({ id: 'bad-hdr-host', name: 'BadHost', transport: 'http', url: 'https://mcp.example.test/rpc', headers: { Host: 'evil.example' } }), SessionPluginError);

  // 中文名称且省略可选 ID 时应自动生成合法 ID，而非报错
  const zhAdded = await service.addPlugin({ name: '设计画布', transport: 'stdio', command: process.execPath, args: ['-v'] });
  assert.match(zhAdded.id, /^plugin-[a-f0-9]{8}$/);
});

test('secret-name detection uses word boundaries: PATH-like env and --path args stay plain, real secrets still caught', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-plugins-boundary-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  {
    const service = createSessionPluginService({ root, env: {} });
    const added = await service.addPlugin({
      id: 'path-env', name: 'PathEnv', transport: 'stdio', command: process.execPath,
      args: ['server-fs', '--path', '/Users/me/docs', '--keyboard=us'],
      env: { PYTHONPATH: '/opt/mcp/lib', NODE_PATH: '/opt/node', PATH: '/usr/bin', KEYBOARD_LAYOUT: 'us', PATTERN: '*.md', LOG_LEVEL: 'debug' },
    });
    assert.deepEqual(added.args, ['server-fs', '--path', '/Users/me/docs', '--keyboard=us']);
    for (const k of ['PYTHONPATH', 'NODE_PATH', 'PATH', 'KEYBOARD_LAYOUT', 'PATTERN', 'LOG_LEVEL']) {
      assert.ok(Object.hasOwn(added.plainEnv, k), `${k} 必须保留为明文环境变量`);
    }
    const secretEnv = await service.addPlugin({
      id: 'secret-env', name: 'SecretEnv', transport: 'stdio', command: process.execPath, args: ['-v'],
      env: { API_KEY: 'plain-value-1', GITHUB_PAT: 'plain-value-2', apiKey: 'plain-value-3', DB_PASS: 'plain-value-4', ACCESS_TOKEN: 'plain-value-5' },
    });
    for (const k of ['API_KEY', 'GITHUB_PAT', 'apiKey', 'DB_PASS', 'ACCESS_TOKEN']) {
      assert.ok(!Object.hasOwn(secretEnv.plainEnv || {}, k), `${k} 不得以明文保存`);
    }
    await assert.rejects(() => service.addPlugin({ id: 'arg-key', name: 'ArgKey', transport: 'stdio', command: process.execPath, args: ['--api-key', 'literal-value'] }), SessionPluginError);
    await assert.rejects(() => service.addPlugin({ id: 'arg-pat', name: 'ArgPat', transport: 'stdio', command: process.execPath, args: ['--pat=literal-value'] }), SessionPluginError);
  }
});
