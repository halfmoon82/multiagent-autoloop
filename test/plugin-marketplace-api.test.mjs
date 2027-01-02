// 官方插件市场 billion-context 端到端 HTTP 测试（Spec §2.2 / §2.3 / §3 / §4）：
// 真实 createSessionPluginService（注入假 installer / 假 proxyManager）+ 真实 SchedulingSessionManager
// （假 ACP 子进程）+ 真实 createConsoleServer HTTP，覆盖网页 6 条市场路由、compact 双路径分流
// 与手机端 /api/mobile/* 6 条穿透路由的设备鉴权门禁。全离线：临时目录 + 假安装器，绝不触碰真实家目录。
import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { createSessionPluginService } from '../src/session-plugins.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { close, listen } from './helpers.mjs';
import { fixtureProject } from './session-project-fixture.mjs';
import { createPluginMarketplaceApi } from '../mobile/src/features/sessions/browser.mjs';
import { prepareSessionCodexHome } from '../src/session-codex-home.mjs';

function codexEnv() {
  const root = mkdtempSync(path.join(tmpdir(), 'marketplace-codex-'));
  const user = path.join(root, 'user');
  mkdirSync(user, { recursive: true });
  writeFileSync(path.join(user, 'config.toml'), 'model_provider = "relay"\n[model_providers.relay]\nname = "Relay"\nbase_url = "https://api.openai.com/v1"\nwire_api = "responses"\n');
  return { CODEX_HOME: prepareSessionCodexHome({ targetDir: path.join(root, 'session'), userCodexHome: user }) };
}

const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
const MARKETPLACE_BASE = '/api/session-plugins/billion-context';

test('mobile marketplace API settings use a native-supported PUT with JSON', async () => {
  let sent;
  const client = createPluginMarketplaceApi({
    origin: 'https://fixture.invalid', getToken: () => 'fixture-token',
    fetchImpl: async (_url, init) => {
      sent = init;
      return new Response('{}');
    },
  });
  await client.updateBillionContextSettings({ applyToBackgroundTasks: false });
  assert.equal(sent.method, 'PUT');
  assert.equal(sent.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(sent.body), { applyToBackgroundTasks: false });
});

const jsonLine = value => `${JSON.stringify(value)}\n`;

// 假 ACP 子进程：initialize / session/new / prompt 全链路可回包，replyDelay 控制忙碌窗口。
function createFakeAcp({ replyDelay = 5, getReply = () => '收到。' } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const sentPrompts = [];
  const proc = { stdin, stdout, stderr, pid: 4242, kill() { stdout.end(); } };
  let buffer = '';
  const respond = (request, result) => stdout.write(jsonLine({ jsonrpc: '2.0', id: request.id, result }));
  stdin.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      const request = JSON.parse(line);
      if (request.method === 'initialize') {
        respond(request, { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { prompt: true } }, agentInfo: { name: 'fake-codex', version: '0' } });
      } else if (request.method === 'session/new') {
        respond(request, { sessionId: 'fake-session' });
      } else if (request.method === 'session/set_mode' || request.method === 'session/close' || request.method === 'session/cancel') {
        respond(request, {});
      } else if (request.method === 'session/set_config_option') {
        respond(request, { configOptions: [{ id: request.params.configId, currentValue: request.params.value }] });
      } else if (request.method === 'session/prompt') {
        const text = request.params.prompt.map(block => block.text || '').join('');
        sentPrompts.push(text);
        const reply = String(getReply(text) ?? '');
        setTimeout(() => {
          if (stdout.writableEnded) return;
          if (reply) {
            stdout.write(jsonLine({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'fake-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } } }));
          }
          respond(request, { stopReason: 'end_turn' });
        }, replyDelay);
      } else if (request.method === '_session/steering') {
        respond(request, {});
      }
    }
  });
  return { proc, sentPrompts };
}

// 假安装器：在隔离目录写 fake package.json + 可执行 bin，绝不联网、绝不动 npm。
function makeFakeInstaller(installCalls) {
  return async ({ pluginDir, binDir, version }) => {
    installCalls.push({ pluginDir, version });
    writeFileSync(path.join(pluginDir, 'package.json'), JSON.stringify({ name: 'billion-context', version: String(version) }, null, 2));
    mkdirSync(binDir, { recursive: true });
    const bin = path.join(binDir, 'billion-context');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n');
    chmodSync(bin, 0o755);
  };
}

// 假代理管理器：记录每次调用，健康状态随 start/stop/restart 翻转。
// liveStatus 非空时强制健康探测返回该状态（模拟活体探活发现代理 unhealthy/healthy），
// 且 start() 不再把状态翻转成 running——用于验证「活体探测而非陈旧缓存」的降级/恢复。
function makeFakeProxyManager() {
  const state = { running: false, start: 0, restart: 0, stop: 0, healthReads: 0, healthChecks: 0, liveStatus: null, unhealthyReason: null };
  const health = () => {
    if (state.liveStatus) {
      return {
        status: state.liveStatus,
        reason: state.liveStatus === 'healthy' ? null : (state.unhealthyReason || '健康检查失败'),
        checkedAt: new Date().toISOString(),
        port: 39217,
      };
    }
    return {
      status: state.running ? 'healthy' : 'stopped',
      reason: null,
      checkedAt: new Date().toISOString(),
      pid: state.running ? 4242 : null,
      port: 39217,
    };
  };
  return {
    state,
    async start() { state.start += 1; if (!state.liveStatus) state.running = true; return { ok: !state.liveStatus || state.liveStatus === 'healthy', health: health() }; },
    async restart() { state.restart += 1; if (!state.liveStatus) state.running = true; return { ok: true, health: health() }; },
    async stop() { state.stop += 1; state.running = false; return { ok: true }; },
    async checkHealth() { state.healthChecks += 1; return health(); },
    getHealth() { state.healthReads += 1; return health(); },
    getPid() { return state.running ? 4242 : null; },
    getPort() { return 39217; },
    getProxyUrl() { return 'http://127.0.0.1:39217'; },
    getGeminiUpstreamUrl() { return state.running ? 'https://generativelanguage.googleapis.com' : null; },
    isRunning() { return state.running; },
  };
}

// 「控制台重启前已安装+启用」的落盘配置：代理进程未随新实例启动。
function writePreInstalledConfig(pluginDir) {
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(path.join(pluginDir, 'config.json'), JSON.stringify({
    schema: 1,
    installed: true,
    version: '0.1.219',
    consent: { accepted: true, acceptedAt: '2026-01-01T00:00:00.000Z', version: 'v1' },
    enabled: true,
    applyToUserSessions: true,
    applyToBackgroundTasks: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
  }));
}

async function waitFor(predicate, timeout = 4000) {
  const startedAt = Date.now();
  while (!predicate()) {
    if (Date.now() - startedAt > timeout) throw new Error('等待条件超时');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

// 完整测试台：临时 AGENT_AUTOLOOP_HOME + 注入 DI 的插件服务 + 真实会话管理器 + 真实 HTTP 服务。
function makeHarness(t, { managerOptions = {}, replyDelay = 5 } = {}) {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'marketplace-api-'));
  const pluginDir = path.join(tmpRoot, 'plugins', 'billion-context');
  const userCodexHome = path.join(tmpRoot, 'user-codex');
  mkdirSync(userCodexHome, { recursive: true });
  writeFileSync(path.join(userCodexHome, 'config.toml'), 'model_provider = "relay"\n[model_providers.relay]\nname = "Relay"\nbase_url = "https://api.openai.com/v1"\nwire_api = "responses"\n');
  const installCalls = [];
  const proxy = makeFakeProxyManager();
  const sessionPlugins = createSessionPluginService({
    root: tmpRoot,
    env: { AGENT_AUTOLOOP_HOME: tmpRoot },
    billionContextInstaller: makeFakeInstaller(installCalls),
    billionContextProxyManager: proxy,
    billionContextPluginDir: pluginDir,
  });
  const fakes = [];
  const manager = new SchedulingSessionManager({
    archiveRoot: tmpRoot,
    userCodexHome,
    hubScheduling: false,
    reviewDispatch: false,
    sessionPlugins,
    spawnFn: () => { const fake = createFakeAcp({ replyDelay }); fakes.push(fake); return fake.proc; },
    ...managerOptions,
  });
  const deviceAuth = createDeviceStore({ file: path.join(tmpRoot, 'device-auth.json') });
  const { deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding('admin').token,
    name: '测试手机',
    platform: 'harmony',
  });
  const rulesFile = path.join(tmpRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const server = createConsoleServer({
    host: '127.0.0.1',
    ownerKey: 'server-secret',
    root: tmpRoot,
    rulesFile,
    projectRoots: [tmpRoot],
    sessionPlugins,
    deviceAuth,
  }, manager);
  t.after(async () => {
    try { await close(server); } catch { /* 忽略回收异常 */ }
    try { manager.dispose(); } catch { /* 忽略回收异常 */ }
    try { await sessionPlugins.close(); } catch { /* 忽略回收异常 */ }
    rmSync(tmpRoot, { recursive: true, force: true });
  });
  return {
    tmpRoot,
    pluginDir,
    installCalls,
    proxy,
    sessionPlugins,
    manager,
    fakes,
    deviceToken,
    server,
    base: await0(listen(server)),
    mobileHeaders(token = deviceToken) {
      return { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': token };
    },
    async startSession(kind = 'normal', prompt = '开工', { waitIdle = true } = {}) {
      const project = fixtureProject(`mp-${kind}-${Math.random().toString(36).slice(2, 8)}`);
      const { id } = await manager.start({ kind, project, prompt });
      await waitFor(() => waitIdle
        ? manager.list({ id })[0]?.status === 'idle'
        : ['idle', 'running'].includes(manager.list({ id })[0]?.status));
      return id;
    },
  };
}

// listen() 是异步的：用一个占位 promise 让 harness 构造保持同步（调用方 await base）。
function await0(promise) { return promise; }

const webCall = async (base, method, url, body) => {
  const response = await fetch(`${base}${url}`, {
    method,
    headers: webHeaders,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

const mobileCall = async (base, method, url, body, token) => {
  const headers = { 'x-console-request': '1' };
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token !== undefined) headers['x-device-token'] = token;
  const response = await fetch(`${base}${url}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};

for (const device of [false, true]) {
  test(`${device ? 'device' : 'web'} settings PUT and PATCH share validation and partial-update behavior`, async t => {
    const h = makeHarness(t);
    const base = await h.base;
    const route = `${device ? '/api/mobile' : '/api'}/session-plugins/billion-context/settings`;
    const headers = device ? h.mobileHeaders() : webHeaders;
    for (const method of ['PUT', 'PATCH']) {
      const before = await fetch(`${base}${route}`, { method, headers, body: '{}' });
      assert.equal(before.status, 409, method);
      assert.equal((await before.json()).code, 'NOT_INSTALLED');
      const missing = await fetch(`${base}${route}`, { method, headers: device ? webHeaders : { 'content-type': 'application/json' }, body: '{}' });
      assert.ok([401, 403].includes(missing.status), `${method} requires request authorization`);
      const nonJson = await fetch(`${base}${route}`, { method, headers: { ...headers, 'content-type': 'text/plain' }, body: '{}' });
      assert.equal(nonJson.status, 415, method);
    }
    await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, { consentAccepted: true });
    for (const method of ['PUT', 'PATCH']) {
      const response = await fetch(`${base}${route}`, { method, headers, body: JSON.stringify({ applyToUserSessions: false }) });
      assert.equal(response.status, 200, method);
      const entry = await response.json();
      assert.equal(entry.applyToUserSessions, false);
      assert.equal(entry.enabled, true);
      assert.equal(entry.applyToBackgroundTasks, true);
    }
  });
}

test('explicit root isolates billion-context state from the environment directory', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'marketplace-root-'));
  const other = path.join(root, 'environment');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writePreInstalledConfig(path.join(root, 'plugins', 'billion-context'));
  const installs = [];
  const service = createSessionPluginService({ root, env: { AGENT_AUTOLOOP_HOME: other }, billionContextProxyManager: makeFakeProxyManager(), billionContextInstaller: makeFakeInstaller(installs) });
  t.after(() => service.close());
  assert.equal(service.listMarketplace().find(item => item.id === 'billion-context').installed, true);
  await service.updateMarketplacePluginSettings('billion-context', { applyToBackgroundTasks: false });
  assert.equal(JSON.parse(readFileSync(path.join(root, 'plugins', 'billion-context', 'config.json'))).applyToBackgroundTasks, false);
  assert.equal(existsSync(other), false);
  await service.installMarketplacePlugin('billion-context', { consentAccepted: true });
  assert.equal(installs[0].pluginDir, path.join(root, 'plugins', 'billion-context'));
  assert.equal(existsSync(other), false);
});

test('GET /api/session-plugins/marketplace 返回 notebooklm + billion-context，NotebookLM 既有端点零回归', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  const marketplace = await webCall(base, 'GET', '/api/session-plugins/marketplace');
  assert.equal(marketplace.status, 200);
  const ids = (marketplace.body.plugins || []).map(item => item.id);
  assert.deepEqual(ids.slice().sort(), ['billion-context', 'notebooklm']);
  const bc = marketplace.body.plugins.find(item => item.id === 'billion-context');
  assert.equal(bc.installed, false);
  assert.deepEqual(bc.supportedHosts, ['codex', 'claude', 'antigravity', 'workbuddy']);

  // NotebookLM 既有端点：列表 + 本机扫描保持原契约，未装市场插件不影响。
  const list = await webCall(base, 'GET', '/api/session-plugins');
  assert.equal(list.status, 200);
  assert.ok(Array.isArray(list.body.plugins));
  const scan = await webCall(base, 'GET', '/api/session-plugins/scan-local');
  assert.equal(scan.status, 200);
  assert.ok(scan.body);
});

test('未勾选同意 400 CONSENT_REQUIRED；未安装改设置 409 NOT_INSTALLED', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  const refused = await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, {});
  assert.equal(refused.status, 400);
  assert.equal(refused.body.code, 'CONSENT_REQUIRED');
  assert.equal(h.installCalls.length, 0, '未同意绝不落盘安装');

  const settings = await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { enabled: true });
  assert.equal(settings.status, 409);
  assert.equal(settings.body.code, 'NOT_INSTALLED');

  const restart = await webCall(base, 'POST', `${MARKETPLACE_BASE}/restart`);
  assert.equal(restart.status, 409);
  assert.equal(restart.body.code, 'NOT_INSTALLED');
});

test('勾选同意后安装：三层开关默认全开 + 代理启动；改设置停/启代理；restart 回健康；卸载幂等停代理', async t => {
  const h = makeHarness(t);
  const base = await h.base;

  const installed = await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, { consentAccepted: true });
  assert.equal(installed.status, 200);
  assert.equal(installed.body.installed, true);
  assert.equal(installed.body.plugin.installed, true);
  assert.deepEqual(h.installCalls.map(call => call.pluginDir), [h.pluginDir]);
  assert.equal(h.proxy.state.start, 1, '安装成功后立即启动代理');
  assert.equal(installed.body.proxyHealth.status, 'healthy');
  assert.ok(existsSync(path.join(h.pluginDir, 'config.json')), '安装配置必须落隔离目录');

  const background = await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { applyToBackgroundTasks: false });
  assert.equal(background.status, 200);

  const stopped = await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { enabled: false });
  assert.equal(stopped.status, 200);
  assert.equal(h.proxy.state.stop, 1, '关总开关立即停代理');

  const started = await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { enabled: true });
  assert.equal(started.status, 200);
  assert.ok(h.proxy.state.start >= 2, '开总开关重新启代理');

  const restarted = await webCall(base, 'POST', `${MARKETPLACE_BASE}/restart`);
  assert.equal(restarted.status, 200);
  assert.equal(restarted.body.proxyHealth.status, 'healthy');
  assert.equal(h.proxy.state.restart, 1);

  const removed = await webCall(base, 'DELETE', MARKETPLACE_BASE, {});
  assert.equal(removed.status, 200);
  assert.equal(removed.body.installed, false);
  assert.ok(h.proxy.state.stop >= 2, '卸载必须停代理');
  assert.ok(!existsSync(path.join(h.pluginDir, 'config.json')), '卸载删除接线配置');

  // 幂等：重复卸载仍 200 且 installed=false
  const again = await webCall(base, 'DELETE', MARKETPLACE_BASE, {});
  assert.equal(again.status, 200);
  assert.equal(again.body.installed, false);
});

test('POST /api/scheduling-sessions/:id/compact：调度 400 / 忙碌 409 / 不支持 400 / 未装走 native', async t => {
  const h = makeHarness(t);
  const base = await h.base;

  // 调度会话：手动压缩不适用
  const schedulingId = await h.startSession('scheduling', '按规则推进调度');
  const notApplicable = await webCall(base, 'POST', `/api/scheduling-sessions/${encodeURIComponent(schedulingId)}/compact`, {});
  assert.equal(notApplicable.status, 400);
  assert.equal(notApplicable.body.code, 'COMPACT_NOT_APPLICABLE');

  // 忙碌会话：409 SESSION_BUSY
  const busyHarness = makeHarness(t, { replyDelay: 400 });
  const busyBase = await busyHarness.base;
  const busyId = await busyHarness.startSession('normal', '开工', { waitIdle: false });
  await waitFor(() => busyHarness.manager.list({ id: busyId })[0]?.status === 'running');
  const busy = await webCall(busyBase, 'POST', `/api/scheduling-sessions/${encodeURIComponent(busyId)}/compact`, {});
  assert.equal(busy.status, 409);
  assert.equal(busy.body.code, 'SESSION_BUSY');

  // 非原生宿主且未装插件：400 COMPACT_UNSUPPORTED
  const unsupportedHarness = makeHarness(t, {
    managerOptions: {
      sessionLaunch: () => ({ use: 'acp', label: 'WorkBuddy', platform: 'workbuddy', command: [process.execPath, '-e', ''] }),
    },
  });
  const unsupportedBase = await unsupportedHarness.base;
  const unsupportedId = await unsupportedHarness.startSession('normal', '开工');
  const unsupported = await webCall(unsupportedBase, 'POST', `/api/scheduling-sessions/${encodeURIComponent(unsupportedId)}/compact`, {});
  assert.equal(unsupported.status, 400);
  assert.equal(unsupported.body.code, 'COMPACT_UNSUPPORTED');

  // 未装插件、宿主支持原生：走 native /compact
  const native = await webCall(base, 'POST', `/api/scheduling-sessions/${encodeURIComponent(await h.startSession('normal', '开工'))}/compact`, {});
  assert.equal(native.status, 200);
  assert.equal(native.body.mode, 'native');
  assert.equal(native.body.prompt, '/compact');
});

test('安装并启用插件后新开会话走 plugin-fold（发送含 compress 的折叠指令）', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  const installed = await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, { consentAccepted: true });
  assert.equal(installed.status, 200);

  const id = await h.startSession('normal', '开工');
  const folded = await webCall(base, 'POST', `/api/scheduling-sessions/${encodeURIComponent(id)}/compact`, {});
  assert.equal(folded.status, 200);
  assert.equal(folded.body.mode, 'plugin-fold');
  assert.match(folded.body.prompt, /compress/);
  await waitFor(() => h.fakes.some(fake => fake.sentPrompts.some(text => text.includes('compress'))));
});

test('手机端 6 条市场/压缩路由：无设备令牌被拒，合法令牌全链路放行', async t => {
  const h = makeHarness(t);
  const base = await h.base;

  // 无 x-device-token：全部 401/403，绝不放行
  for (const [method, url] of [
    ['GET', '/api/mobile/session-plugins/marketplace'],
    ['POST', '/api/mobile/session-plugins/billion-context/install'],
    ['PATCH', '/api/mobile/session-plugins/billion-context/settings'],
    ['POST', '/api/mobile/session-plugins/billion-context/restart'],
    ['DELETE', '/api/mobile/session-plugins/billion-context'],
  ]) {
    const refused = await mobileCall(base, method, url, method === 'GET' ? undefined : {}, undefined);
    assert.ok([401, 403].includes(refused.status), `${method} ${url} 必须被设备门禁拒绝，实际 ${refused.status}`);
  }

  // 合法设备令牌：市场列表
  const marketplace = await mobileCall(base, 'GET', '/api/mobile/session-plugins/marketplace', undefined, h.deviceToken);
  assert.equal(marketplace.status, 200);
  assert.deepEqual(marketplace.body.plugins.map(item => item.id).sort(), ['billion-context', 'notebooklm']);

  // 安装：未同意 400，同意后 200
  const refusedInstall = await mobileCall(base, 'POST', '/api/mobile/session-plugins/billion-context/install', {}, h.deviceToken);
  assert.equal(refusedInstall.status, 400);
  assert.equal(refusedInstall.body.code, 'CONSENT_REQUIRED');
  const installed = await mobileCall(base, 'POST', '/api/mobile/session-plugins/billion-context/install', { consentAccepted: true }, h.deviceToken);
  assert.equal(installed.status, 200);
  assert.equal(installed.body.installed, true);
  assert.equal(h.proxy.state.start >= 1, true);

  // 设置：改后台开关 + 停/启代理
  const background = await mobileCall(base, 'PATCH', '/api/mobile/session-plugins/billion-context/settings', { applyToBackgroundTasks: false }, h.deviceToken);
  assert.equal(background.status, 200);
  const off = await mobileCall(base, 'PATCH', '/api/mobile/session-plugins/billion-context/settings', { enabled: false }, h.deviceToken);
  assert.equal(off.status, 200);
  assert.ok(h.proxy.state.stop >= 1);
  const on = await mobileCall(base, 'PATCH', '/api/mobile/session-plugins/billion-context/settings', { enabled: true }, h.deviceToken);
  assert.equal(on.status, 200);

  // 重启：回最新健康
  const restart = await mobileCall(base, 'POST', '/api/mobile/session-plugins/billion-context/restart', {}, h.deviceToken);
  assert.equal(restart.status, 200);
  assert.equal(restart.body.proxyHealth.status, 'healthy');
  assert.equal(h.proxy.state.restart, 1);

  // 压缩：调度会话 400 COMPACT_NOT_APPLICABLE；普通会话 200 plugin-fold（安装后新会话）
  const schedulingId = await h.startSession('scheduling', '按规则推进调度');
  const notApplicable = await mobileCall(base, 'POST', `/api/mobile/sessions/${encodeURIComponent(schedulingId)}/compact`, {}, h.deviceToken);
  assert.equal(notApplicable.status, 400);
  assert.equal(notApplicable.body.code, 'COMPACT_NOT_APPLICABLE');
  const normalId = await h.startSession('normal', '开工');
  const compact = await mobileCall(base, 'POST', `/api/mobile/sessions/${encodeURIComponent(normalId)}/compact`, {}, h.deviceToken);
  assert.equal(compact.status, 200);
  assert.equal(compact.body.ok, true);
  assert.equal(compact.body.mode, 'plugin-fold');

  // 卸载：停代理、幂等
  const removed = await mobileCall(base, 'DELETE', '/api/mobile/session-plugins/billion-context', {}, h.deviceToken);
  assert.equal(removed.status, 200);
  assert.equal(removed.body.installed, false);
  const again = await mobileCall(base, 'DELETE', '/api/mobile/session-plugins/billion-context', {}, h.deviceToken);
  assert.equal(again.status, 200);
  assert.equal(again.body.installed, false);
});

test('未安装插件的会话在手机端走 native /compact 路径', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  const id = await h.startSession('normal', '开工');
  const compact = await mobileCall(base, 'POST', `/api/mobile/sessions/${encodeURIComponent(id)}/compact`, {}, h.deviceToken);
  assert.equal(compact.status, 200);
  assert.equal(compact.body.mode, 'native');
  assert.equal(compact.body.prompt, '/compact');
});
// ─── P1-1 / P1-2 返工回归（Rework Job 1A）─────────────────────────────────────

test('P1-1 回归：resolver 为兼容宿主接线，Antigravity 仅在异步过滤入口就绪后接线', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  const installed = await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, { consentAccepted: true });
  assert.equal(installed.status, 200);

  // 默认不对 antigravity 生效；本测试显式开启以覆盖 SSE 过滤接线契约
  assert.equal((await h.sessionPlugins.resolveBillionContextWiring({ host: 'antigravity', sessionKind: 'userSession', sessionId: 'default-off' })).wired, false);
  await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { applyToAntigravity: true });
  const expectations = {
    codex: [['OPENAI_BASE_URL', 'OPENAI_API_BASE'], 'https://api.openai.com/v1'],
    claude: [['ANTHROPIC_BASE_URL'], 'https://api.anthropic.com'],
    antigravity: [['CLOUD_CODE_URL'], 'https://daily-cloudcode-pa.googleapis.com'],
  };
  for (const [host, [keys, upstream]] of Object.entries(expectations)) {
    const expected = `http://127.0.0.1:39217/bili/${upstream}`;
    // 同步快照（scheduling-session 遗留同步调用方契约）
    const wiring = h.sessionPlugins.resolveBillionContextWiring({ host, sessionKind: 'userSession', sessionId: `s-${host}`,
      ...(host === 'codex' ? { env: codexEnv() } : {}) });
    if (host === 'antigravity') {
      assert.equal(wiring.wired, false);
      assert.match(wiring.degradedReason, /SSE/);
      const live = await wiring;
      assert.equal(live.wired, true);
      assert.match(live.env.GOOGLE_GEMINI_BASE_URL, /^http:\/\/127\.0\.0\.1:\d+$/);
      assert.ok(live.env.CLOUD_CODE_URL.startsWith(`${live.env.GOOGLE_GEMINI_BASE_URL}/bili/`));
      const relayUrl = live.env.GOOGLE_GEMINI_BASE_URL;
      await live.close();
      await assert.rejects(fetch(relayUrl, { signal: AbortSignal.timeout(500) }));
      const custom = await h.sessionPlugins.resolveBillionContextWiring({
        host, sessionKind: 'userSession',
        env: { GOOGLE_GEMINI_BASE_URL: 'https://other-relay.example' },
      });
      assert.equal(custom.wired, false);
      assert.equal(custom.degraded, true);
      assert.equal(custom.env.GOOGLE_GEMINI_BASE_URL, 'https://other-relay.example');
      continue;
    }
    assert.equal(wiring.wired, true, `${host} 应接线代理`);
    for (const key of keys) {
      assert.equal(wiring.env[key], expected, `${host} ${key} 必须使用真实代理地址而非 http://${host}:<port>`);
    }
    assert.equal(wiring.proxyConfig.host, '127.0.0.1');
    assert.equal(wiring.proxyConfig.port, 39217);
    // 活体接线核心（await 返回值）：同一正确契约，且健康探测受 800ms 硬上限约束
    const live = await wiring;
    assert.equal(live.wired, true, `${host} 活体探测后仍应接线`);
    for (const key of keys) assert.equal(live.env[key], expected);
    assert.ok(live.healthTimeoutMs <= 800, 'healthTimeoutMs 必须 <=800ms');
  }
});

test('plugin service close reclaims live Antigravity SSE relays', async t => {
  const h = makeHarness(t);
  const base = await h.base;
  await webCall(base, 'POST', `${MARKETPLACE_BASE}/install`, { consentAccepted: true });
  await webCall(base, 'PATCH', `${MARKETPLACE_BASE}/settings`, { applyToAntigravity: true });
  const wiring = await h.sessionPlugins.resolveBillionContextWiring({ host: 'antigravity', sessionId: 'close-filter', env: {} });
  assert.equal(wiring.wired, true);
  await h.sessionPlugins.close();
  await assert.rejects(fetch(wiring.env.GOOGLE_GEMINI_BASE_URL, { signal: AbortSignal.timeout(500) }));
});

test('P1-2 回归：新实例发现盘上已 installed+enabled 自动启代理并可接线会话，close 回收零进程泄漏', async t => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'marketplace-restart-'));
  const pluginDir = path.join(tmpRoot, 'plugins', 'billion-context');
  // 模拟「控制台重启前已安装+启用」：config.json 已落盘，但新实例的代理进程未启动
  writePreInstalledConfig(pluginDir);
  const proxy = makeFakeProxyManager();
  const sessionPlugins = createSessionPluginService({
    root: tmpRoot,
    env: { AGENT_AUTOLOOP_HOME: tmpRoot },
    billionContextProxyManager: proxy,
    billionContextPluginDir: pluginDir,
  });
  t.after(async () => {
    try { await sessionPlugins.close(); } catch { /* 忽略回收异常 */ }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 异步调用方（后台 worker / Job 1B）await 活体接线核心：懒启动（或收养健康子进程）后接线成功
  const wired = await sessionPlugins.resolveBillionContextWiring({ host: 'claude', sessionKind: 'userSession', sessionId: 'fresh-1' });
  assert.equal(wired.wired, true, '新实例必须在代理未启动时也能接线到代理，绝不静默回退直连');
  assert.equal(wired.degraded, false);
  assert.equal(wired.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:39217/bili/https://api.anthropic.com');
  assert.ok(proxy.state.start >= 1, '发现 installed+enabled 必须懒启动代理');

  // 同步调用方（scheduling-session 遗留路径）：代理已启动，同步快照即可接线
  const syncResult = sessionPlugins.resolveBillionContextWiring({ host: 'codex', sessionKind: 'userSession', sessionId: 'sync-codex', env: codexEnv() });
  assert.equal(syncResult.wired, true);
  assert.equal(syncResult.env.OPENAI_BASE_URL, 'http://127.0.0.1:39217/bili/https://api.openai.com/v1');

  // close()：停掉本实例启动的代理，零进程泄漏；关闭后绝不复活再启
  await sessionPlugins.close();
  assert.ok(proxy.state.stop >= 1, 'close 必须停掉本实例启动的代理');
  const stopAfterClose = proxy.state.stop;
  const afterClose = await sessionPlugins.resolveBillionContextWiring({ host: 'claude', sessionKind: 'userSession' });
  assert.equal(afterClose.wired, false, '服务关闭后接线必须干净降级');
  assert.equal(afterClose.degraded, true);
  assert.equal(proxy.state.stop, stopAfterClose, '关闭后不得再次启动/停止代理');
  assert.equal(proxy.state.running, false, '关闭后代理必须保持停止，零孤儿进程');
});

test('P1-2 回归：活体健康探测（<=800ms）发现 unhealthy 即降级直连，恢复 healthy 即重新接线', async t => {
  const tmpRoot = mkdtempSync(path.join(tmpdir(), 'marketplace-health-'));
  const pluginDir = path.join(tmpRoot, 'plugins', 'billion-context');
  writePreInstalledConfig(pluginDir);
  const proxy = makeFakeProxyManager();
  await proxy.start();
  const sessionPlugins = createSessionPluginService({
    root: tmpRoot,
    env: { AGENT_AUTOLOOP_HOME: tmpRoot },
    billionContextProxyManager: proxy,
    billionContextPluginDir: pluginDir,
  });
  t.after(async () => {
    try { await sessionPlugins.close(); } catch { /* 忽略回收异常 */ }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  // 代理健康：接线成功，且接线必经活体探测（healthChecks 递增，而非只读陈旧缓存）
  const healthy = await sessionPlugins.resolveBillionContextWiring({ host: 'claude', sessionKind: 'userSession' });
  assert.equal(healthy.wired, true);
  const checksBefore = proxy.state.healthChecks;
  assert.ok(checksBefore >= 1, '接线必须经过活体健康探测');

  // 代理变 unhealthy：活体探测捕获 → 干净降级直连，绝不把会话接到死代理
  proxy.state.liveStatus = 'degraded';
  proxy.state.unhealthyReason = '健康检查返回 503';
  const degraded = await sessionPlugins.resolveBillionContextWiring({ host: 'claude', sessionKind: 'userSession' });
  assert.equal(degraded.wired, false, 'unhealthy 代理绝不接线');
  assert.equal(degraded.degraded, true);
  assert.ok(String(degraded.degradedReason || '').includes('503'), `降级原因必须携带真实探测结果：${degraded.degradedReason}`);
  assert.ok(!degraded.env || !degraded.env.ANTHROPIC_BASE_URL?.startsWith('http://127.0.0.1:39217'), '降级时绝不注入代理地址');
  assert.ok(proxy.state.healthChecks > checksBefore, '必须重新活体探测而非信任缓存');
  assert.ok(degraded.healthTimeoutMs <= 800, '健康探测必须受 <=800ms 硬上限约束');

  // 代理恢复 healthy：下一次接线立即成功
  proxy.state.liveStatus = 'healthy';
  const recovered = await sessionPlugins.resolveBillionContextWiring({ host: 'claude', sessionKind: 'userSession' });
  assert.equal(recovered.wired, true, '恢复健康后必须重新接线');
  assert.equal(recovered.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:39217/bili/https://api.anthropic.com');

  await sessionPlugins.close();
  assert.ok(proxy.state.stop >= 1, 'close 回收代理，零泄漏');
});

test('P2-1 回归：scripts/start.mjs 主进程启用 billion-context 时收到 SIGTERM 不抢断 server.close，请求排空并零孤儿退出', { skip: process.platform === 'win32' }, async t => {
  mkdirSync(path.resolve('test-results'), { recursive: true });
  const root = mkdtempSync(path.resolve('test-results/console-start-bc-sigterm-'));
  const project = path.join(root, 'project');
  mkdirSync(project, { recursive: true });
  execFileSync('git', ['init', project], { cwd: root, stdio: 'ignore' });
  const pluginDir = path.join(root, 'plugins', 'billion-context');
  writePreInstalledConfig(pluginDir);
  const binDir = path.join(pluginDir, 'node_modules', '.bin');
  mkdirSync(binDir, { recursive: true });
  const biliPath = path.join(binDir, 'bili');
  writeFileSync(biliPath, `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const port = Number(args[args.indexOf('--port') + 1]);
const home = process.env.AGENT_AUTOLOOP_HOME;
try { fs.appendFileSync(path.join(home, 'bili-pids.log'), process.pid + '\\n'); } catch {}
http.createServer((req, res) => {
  if (req.url === '/__bili/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"ok":true}');
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
}).listen(port, '127.0.0.1');
`, { mode: 0o755 });
  chmodSync(biliPath, 0o755);

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({
    url: 'http://127.0.0.1:1',
    owner: 'fixture',
    host: '127.0.0.1',
    port: 0,
    projectRoots: [project],
  }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ agents: {}, rules: [] }));

  const pidFile = path.join(root, 'bili-pids.log');
  const readBiliPids = () => (existsSync(pidFile) ? readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number) : []);
  const pidAlive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };

  const proc = spawn(process.execPath, ['scripts/start.mjs'], {
    cwd: path.resolve('.'),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      AGENT_AUTOLOOP_HOME: root,
      AUTOLOOP_CONSOLE_HOST: '127.0.0.1',
      AUTOLOOP_CONSOLE_PORT: '0',
      AUTOLOOP_NOTIFY: '0',
      AUTOLOOP_CLOSEOUT: '0',
      AUTOLOOP_DAG: '0',
      AUTOLOOP_DAG_STALL: '0',
      AUTOLOOP_CARD_CLOSEOUT: '0',
      AUTOLOOP_PROJECT_ROOTS: '',
    },
  });
  let stdout = '';
  let stderr = '';
  proc.stdout.on('data', chunk => { stdout += String(chunk); });
  proc.stderr.on('data', chunk => { stderr += String(chunk); });
  let exited = false;
  const procExit = new Promise(resolve => proc.once('exit', (code, signal) => { exited = true; resolve({ code, signal }); }));
  let socket = null;

  t.after(() => {
    try { socket?.destroy(); } catch {}
    try { proc.kill('SIGKILL'); } catch {}
    for (const pid of readBiliPids()) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    rmSync(root, { recursive: true, force: true });
  });

  // 等待 scripts/start.mjs 监听就绪并解析随机端口
  const port = await new Promise((resolve, reject) => {
    const deadline = setTimeout(() => reject(new Error(`scripts/start.mjs 未就绪\nstdout=${stdout}\nstderr=${stderr}`)), 10000);
    const check = () => {
      const match = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)/);
      if (match) { clearTimeout(deadline); resolve(Number(match[1])); }
    };
    proc.stdout.on('data', check);
    proc.once('exit', (code, signal) => { clearTimeout(deadline); reject(new Error(`scripts/start.mjs 提前退出 code=${code} signal=${signal}\nstderr=${stderr}`)); });
    check();
  });

  // 实例创建预热（P1-2）会在主进程启动后自动拉起代理；先等它落地，避免与 restart 赛跑导致子进程计数不确定
  await waitFor(() => readBiliPids().length >= 1, 8000);
  const prewarmPids = readBiliPids();
  assert.equal(prewarmPids.length, 1, '控制台启动预热应只启动 1 个代理子进程');
  assert.ok(pidAlive(prewarmPids[0]), '启动预热拉起的代理子进程必须存活');

  // 触发控制台主进程重启 billion-context 代理：旧子进程回收、新子进程接管
  const restartRes = await fetch(`http://127.0.0.1:${port}/api/session-plugins/billion-context/restart`, {
    method: 'POST',
    headers: webHeaders,
    body: '{}',
  });
  assert.equal(restartRes.status, 200, 'restart 应成功启动代理');
  const biliPids = readBiliPids();
  assert.equal(biliPids.length, 2, 'restart 应只追加 1 个代理子进程');
  const livePids = biliPids.filter(pidAlive);
  assert.equal(livePids.length, 1, 'restart 后应只保留 1 个存活的代理子进程（旧子进程已回收）');
  const biliPid = livePids[0];
  assert.notEqual(biliPid, prewarmPids[0], 'restart 后应换成新的代理子进程');
  assert.ok(pidAlive(biliPid), '发送 SIGTERM 前代理子进程必须存活');

  // 发起一个故意停在请求体半途的在途 HTTP 请求，验证 SIGTERM 期间 server.close 排空不被抢断
  let rawResponse = '';
  socket = net.connect(port, '127.0.0.1');
  await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
  const responseDone = new Promise(resolve => {
    socket.on('data', chunk => { rawResponse += String(chunk); });
    socket.once('end', resolve);
    socket.once('close', resolve);
    socket.once('error', resolve);
  });
  socket.write(
    `POST /api/session-plugins/billion-context/restart HTTP/1.1\r\n` +
    `Host: 127.0.0.1:${port}\r\n` +
    `Content-Type: application/json\r\n` +
    `X-Console-Request: 1\r\n` +
    `Content-Length: 2\r\n` +
    `Connection: close\r\n\r\n{`
  );
  await new Promise(resolve => setTimeout(resolve, 100));

  // 向控制台主进程发送 SIGTERM：若代理钩子抢发 SIGTERM，~50ms 内进程会被强杀并掐断在途请求
  proc.kill('SIGTERM');
  await new Promise(resolve => setTimeout(resolve, 350));
  assert.equal(exited, false, `SIGTERM 后在途请求尚未排空，控制台主进程不得被代理钩子提前杀死（stderr=${stderr}）`);

  // 放行在途请求的最后 1 字节（不提前半关闭 TCP），server.close 完成排空、回收代理并以退出码 0 退出
  socket.write('}');
  await Promise.race([
    responseDone,
    new Promise((_, reject) => setTimeout(() => reject(new Error('在途 HTTP 请求未在排空期间返回完整响应')), 5000).unref()),
  ]);
  assert.match(rawResponse, /^HTTP\/1\.1 200 /, `在途请求必须在 server.close 排空期间完整返回 200，实际：${rawResponse.slice(0, 120)}`);

  const exit = await Promise.race([
    procExit,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`scripts/start.mjs 排空后未退出\nstdout=${stdout}\nstderr=${stderr}`)), 10000).unref()),
  ]);
  assert.equal(exit.signal, null, `控制台主进程应经 server.close 正常退出而非被信号抢杀（stderr=${stderr}）`);
  assert.equal(exit.code, 0, `控制台主进程应以退出码 0 正常退出（stderr=${stderr}）`);

  // 代理子进程必须全部回收（零孤儿）
  const deadline = Date.now() + 5000;
  for (const pid of readBiliPids()) {
    while (pidAlive(pid)) {
      if (Date.now() > deadline) assert.fail(`控制台退出后代理子进程 ${pid} 未被回收（孤儿泄漏）`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
});
