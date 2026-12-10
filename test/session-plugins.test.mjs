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
      if (msg.id === undefined || msg.id === null) continue;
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
    const fake = fakeAcpAdapter();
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
