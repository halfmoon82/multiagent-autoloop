import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createConsoleServer } from '../src/server.mjs';
import {
  buildBuiltinPluginInput,
  bindNotebooklmSessionEnv,
  createSessionPluginService,
} from '../src/session-plugins.mjs';
import { loadNativePlan, assertDesignCoverage } from '../src/dag-plan.mjs';
import { JobStore } from '../src/plugins/notebooklm/jobs.mjs';
import { createNotebooklmService } from '../src/plugins/notebooklm/server.mjs';
import { loadSettings, saveSettings } from '../src/plugins/notebooklm/policy.mjs';
import { createNotebooklmJobDelivery, formatNotebooklmDeliveryMessage } from '../src/notebooklm-job-delivery.mjs';

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nb-host-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

const fakeSessions = () => ({
  list: async () => [],
  send: async () => ({}),
  dispose() {},
});

async function listen(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

test('builtin builder: server-owned execPath/script path, whitelist rejection, per-session env binding', () => {
  const built = buildBuiltinPluginInput('notebooklm', { notebooklmDataDir: '/private-tmp-check/nb' });
  assert.equal(built.id, 'notebooklm');
  assert.equal(built.command, process.execPath);
  assert.ok(built.args[0].endsWith('src/plugins/notebooklm/server.mjs'));
  assert.equal(built.transport, 'stdio');
  assert.equal(built.hasPanel, true);
  assert.equal(built.panelUri, 'ui://notebooklm/panel');
  assert.equal(built.plainEnv.NOTEBOOKLM_DATA_DIR, path.resolve('/private-tmp-check/nb'));
  assert.throws(() => buildBuiltinPluginInput('evil'));

  const servers = [
    { name: 'other', command: 'x', env: [{ name: 'A', value: '1' }] },
    { name: 'notebooklm', command: process.execPath, env: [{ name: 'NOTEBOOKLM_DATA_DIR', value: '/d' }, { name: 'NOTEBOOKLM_SESSION_ID', value: 'old' }] },
  ];
  const bound = bindNotebooklmSessionEnv(servers, 'sess-real');
  assert.equal(bound[0], servers[0]);
  assert.deepEqual(bound[1].env, [
    { name: 'NOTEBOOKLM_DATA_DIR', value: '/d' },
    { name: 'NOTEBOOKLM_SESSION_ID', value: 'sess-real' },
  ]);
});

test('HTTP + real stdio MCP: builtin install ignores command tampering, panelOnly blocks model tools, toggles never rewrite plugins.json', async t => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'nb-private');
  const sessionPlugins = createSessionPluginService({ root, env: process.env, timeoutMs: 10000 });
  const server = createConsoleServer({
    root,
    hubUrl: 'http://127.0.0.1:9',
    ownerKey: 'test-owner-key',
    sessionPlugins,
    notebooklmDataDir: dataDir,
    notebooklmJobDelivery: false,
  }, fakeSessions());
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    sessionPlugins.dispose();
  });
  const url = await listen(server);
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };

  const badBuiltin = await fetch(`${url}/api/session-plugins`, { method: 'POST', headers, body: JSON.stringify({ builtin: 'other-plugin' }) });
  assert.equal(badBuiltin.status, 400);

  const createdRes = await fetch(`${url}/api/session-plugins`, {
    method: 'POST', headers,
    body: JSON.stringify({ builtin: 'notebooklm', command: '/evil/fake', args: ['--steal'], name: '篡改名字' }),
  });
  const createdText = await createdRes.text();
  assert.equal(createdRes.status, 201, createdText);
  const created = JSON.parse(createdText).plugin;
  assert.equal(created.id, 'notebooklm');
  assert.equal(created.name, 'NotebookLM 研究助手');

  const rawPluginsFile = readFileSync(path.join(root, 'plugins.json'), 'utf8');
  assert.ok(!rawPluginsFile.includes('/evil/fake'));
  assert.ok(!rawPluginsFile.includes('cookie'));
  const mode = statSync(path.join(root, 'plugins.json')).mode & 0o777;
  assert.equal(mode, 0o600);

  const listRes = await (await fetch(`${url}/api/session-plugins`)).json();
  assert.deepEqual(listRes.builtinAvailable, ['notebooklm']);
  assert.ok(listRes.plugins.some(p => p.id === 'notebooklm'));

  const discover = await fetch(`${url}/api/session-plugins/notebooklm/discover`, { method: 'POST', headers, body: '{}' });
  assert.equal(discover.status, 200);
  const discovered = (await discover.json()).plugin;
  assert.equal(discovered.hasPanel, true);

  const pluginsUpdatedAtBefore = sessionPlugins.get('notebooklm').updatedAt;
  const fileBefore = readFileSync(path.join(root, 'plugins.json'), 'utf8');

  // HTTP /call 走面板沙箱通道：模型专用工具全部 403
  for (const name of ['notebooklm_source_qa', 'notebooklm_fast_research', 'notebooklm_deep_research', 'notebooklm_studio_artifact', 'notebooklm_job_status', 'notebooklm_claim_deliverables']) {
    const res = await fetch(`${url}/api/session-plugins/notebooklm/call`, {
      method: 'POST', headers, body: JSON.stringify({ name, arguments: { question: 'x', topic: 'x', jobId: 'x', originSessionId: 's' } }),
    });
    assert.equal(res.status, 403, `${name} via HTTP panel bridge must be rejected`);
    const err = await res.json();
    assert.equal(err.code || err.error?.code || '', 'PLUGIN_TOOL_NOT_ALLOWED', JSON.stringify(err));
  }

  // service 层 panelOnly:true 同样拦截
  await assert.rejects(
    sessionPlugins.callTool('notebooklm', { name: 'notebooklm_source_qa', arguments: { question: 'x' } }, { panelOnly: true }),
    e => e.code === 'PLUGIN_TOOL_NOT_ALLOWED' && e.status === 403,
  );

  // 面板工具可以正常读写私有 settings.json
  const consentRes = await sessionPlugins.callTool('notebooklm', { name: 'notebooklm_set_consent', arguments: { agree: true, acknowledged: true } }, { panelOnly: true });
  assert.equal(consentRes.structuredContent.consentGiven, true);
  for (const cap of ['deepResearch', 'studioReport']) {
    const r = await sessionPlugins.callTool('notebooklm', { name: 'notebooklm_set_capability', arguments: { capability: cap, enabled: false } }, { panelOnly: true });
    assert.equal(r.structuredContent.ok, true);
  }
  const panelState = await sessionPlugins.callTool('notebooklm', { name: 'notebooklm_panel_state', arguments: {} }, { panelOnly: true });
  assert.equal(panelState.structuredContent.capabilities.deepResearch, false);
  assert.equal(panelState.structuredContent.capabilities.sourceQa, true);

  assert.equal(sessionPlugins.get('notebooklm').updatedAt, pluginsUpdatedAtBefore, 'plugins.json updatedAt must not change on capability toggle');
  assert.equal(readFileSync(path.join(root, 'plugins.json'), 'utf8'), fileBefore, 'plugins.json bytes must be untouched by settings toggles');
});

test('stdio child with bound NOTEBOOKLM_SESSION_ID cannot be cross-posted by model-supplied originSessionId', async t => {
  const dataDir = tempDir(t);
  const s = loadSettings(dataDir);
  s.consentGiven = true;
  s.consentAt = new Date().toISOString();
  s.loginStatus = 'login_required'; // 保持队列暂停，纯验证入队归属、绝不拉起真实 Chrome
  saveSettings(dataDir, s);

  const child = spawn(process.execPath, ['src/plugins/notebooklm/server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, NOTEBOOKLM_DATA_DIR: dataDir, NOTEBOOKLM_SESSION_ID: 'sess-bound-by-host' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });
  let buf = '';
  const pending = new Map();
  let nextId = 1;
  child.stdout.on('data', chunk => {
    buf += chunk.toString();
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx); buf = buf.slice(idx + 1);
      try {
        const msg = JSON.parse(line);
        if (pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
      } catch {}
    }
  });
  const call = (method, params) => new Promise(resolve => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const res = await call('tools/call', { name: 'notebooklm_fast_research', arguments: { topic: '归属测试', originSessionId: 'sess-forged' } });
  assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
  const jobId = res.result.structuredContent.jobId;
  assert.ok(jobId);
  const stored = new JobStore(dataDir).get(jobId);
  assert.equal(stored.originSessionId, 'sess-bound-by-host');
});

test('delivery bridge: originSessionId only, interrupt:false, exactly once, closed/unavailable retained without sending, transient retry', async t => {
  const dataDir = tempDir(t);
  const store = new JobStore(dataDir);
  const mkDone = (origin, title) => {
    const j = store.enqueue({ capability: 'deepResearch', originSessionId: origin, title, params: { topic: title } });
    store.update(j.jobId, { status: 'running', startedAt: new Date(Date.now() - 65000).toISOString() });
    store.completeSuccess(j.jobId, { markdown: 'long report', summaryText: `关于${title}的要点总结` });
    return j.jobId;
  };
  const okId = mkDone('sess-ok', '正常回传');
  const closedId = mkDone('sess-closed', '已关闭会话任务');
  const retryId = mkDone('sess-retry', '偶发失败重试');

  const sessionPlugins = {
    list: () => [{ id: 'notebooklm', enabled: true }],
    async callTool(id, { name, arguments: args }) {
      assert.equal(id, 'notebooklm');
      if (name === 'notebooklm_claim_deliverables') return { structuredContent: { jobs: store.claimDeliverables(args) } };
      if (name === 'notebooklm_confirm_delivery') return { structuredContent: { ok: true, job: store.confirmDelivery(args) } };
      throw new Error('unexpected tool ' + name);
    },
  };
  const sends = [];
  let retryFailedOnce = false;
  const sessions = new Map([
    ['sess-ok', { id: 'sess-ok', status: 'running' }],
    ['sess-closed', { id: 'sess-closed', status: 'closed', closed: true }],
    ['sess-retry', { id: 'sess-retry', status: 'idle' }],
  ]);
  const schedulingSessions = {
    list({ id } = {}) {
      const all = [...sessions.values()];
      return id ? all.filter(s => s.id === id) : all;
    },
    async send(id, text, opts) {
      const s = sessions.get(id);
      if (!s || s.status === 'closed') { const e = new Error('会话已关闭'); e.status = 409; throw e; }
      if (id === 'sess-retry' && !retryFailedOnce) { retryFailedOnce = true; throw new Error('temporary queue full'); }
      sends.push({ id, text, opts });
      return { id };
    },
  };

  const bridge = createNotebooklmJobDelivery({ sessionPlugins, schedulingSessions });
  await bridge.tick();
  // 第一轮 ok 成功一次；closed 标记 session_unavailable 不发；retry 首轮失败后释放
  assert.equal(sends.filter(s => s.id === 'sess-ok').length, 1);
  assert.equal(sends.filter(s => s.id === 'sess-closed').length, 0);
  assert.ok(store.get(closedId).deliveryState === 'session_unavailable');
  assert.equal(store.get(okId).delivered, undefined);
  assert.ok(store.get(okId).deliveredAt);

  await bridge.tick();
  assert.equal(sends.filter(s => s.id === 'sess-retry').length, 1);
  assert.equal(sends.filter(s => s.id === 'sess-ok').length, 1, 'no duplicate after later ticks');

  // 模拟宿主重启后新投递器实例 + 会话忙碌排队语义：非打断 send 已被记录，持久 deliveredAt 阻止重发
  const bridge2 = createNotebooklmJobDelivery({ sessionPlugins, schedulingSessions });
  await bridge2.tick();
  assert.equal(sends.filter(s => s.id === 'sess-ok').length, 1);
  for (const s of sends) {
    assert.equal(s.opts.interrupt, false);
    assert.match(s.text, /【NotebookLM 研究完成】/);
    assert.match(s.text, /不要再次调用插件发起新研究/);
    assert.ok(s.text.length <= 3800);
  }

  // 面板状态里仍能看到已关闭会话任务的结果
  assert.ok(store.get(closedId).summaryText.includes('已关闭会话任务'));

  // 插件停用时投递器不碰插件进程
  let callsWhenDisabled = 0;
  const disabledBridge = createNotebooklmJobDelivery({
    sessionPlugins: { list: () => [{ id: 'notebooklm', enabled: false }], callTool: async () => { callsWhenDisabled++; return {}; } },
    schedulingSessions,
  });
  await disabledBridge.tick();
  assert.equal(callsWhenDisabled, 0);
  bridge.stop(); bridge2.stop(); disabledBridge.stop();
  assert.ok(okId && retryId);
});

test('delivery message keeps long summary under session prompt limit and escapes URL whitespace', () => {
  const msg = formatNotebooklmDeliveryMessage({
    jobId: 'job_x', title: '长报告', kind: 'deepResearch', durationMs: 93000,
    summaryText: '要'.repeat(12000), notebookUrl: 'https://notebook.google.com/notebook/abc123', reportPath: '/local/file.md',
  });
  assert.ok(msg.length <= 3700, `message length ${msg.length}`);
  assert.ok(msg.includes('1 分 33 秒'));
});

test('delivery bridge delivers waiting_login and failed terminal jobs exactly once with actionable messages', async t => {
  const dataDir = tempDir(t);
  const svc = createNotebooklmService({ dataDir, browserManager: { stop: async () => {} }, runner: async () => ({ summaryText: 'unused' }) });
  t.after(() => svc.dispose());
  const store = svc.store;
  const mkJob = (title, status, extra = {}) => {
    const j = store.enqueue({ capability: 'sourceQa', originSessionId: 'sess-owner', title, params: { question: 'q' } });
    return store.update(j.jobId, {
      status,
      finishedAt: new Date().toISOString(),
      ownerPid: null,
      deliver: true,
      ...extra,
    });
  };
  const loginJob = mkJob('登录拦截任务', 'waiting_login', {
    errorCode: 'LOGIN_REQUIRED',
    errorMessage: '本机 Google 登录已失效或遇到人机验证，请在插件面板点「打开本机登录窗口」亲自完成登录后，再点「重新检测登录」。',
    notebookUrl: 'https://notebook.google.com/notebook/login1',
  });
  const failedJob = mkJob('超时失败任务', 'failed', {
    errorCode: 'PAGE_STEP_TIMEOUT',
    errorMessage: '等待 Notebook 带引用回复超时（120 秒）',
  });
  const cancelledJob = mkJob('已取消任务', 'cancelled', { errorCode: 'cancelled_by_policy' });
  const okJob = mkJob('正常完成', 'succeeded', { summaryText: '完整结论', deliveryState: 'pending' });

  const sessionPlugins = {
    list: () => [{ id: 'notebooklm', enabled: true }],
    async callTool(_id, { name, arguments: args }) { return svc.callTool(name, args); },
  };
  const sent = [];
  const schedulingSessions = {
    list: () => [{ id: 'sess-owner', status: 'idle' }],
    async send(sessionId, message) { sent.push({ sessionId, message }); return {}; },
  };
  const bridge = createNotebooklmJobDelivery({ sessionPlugins, schedulingSessions });
  t.after(() => bridge.stop());

  await bridge.tick();
  assert.equal(sent.length, 3, 'waiting_login + failed + succeeded delivered, cancelled not delivered');
  assert.equal(store.get(cancelledJob.jobId).deliveredAt, null);
  const loginMsg = sent.map(x => x.message).find(m => m.includes('登录拦截任务'));
  const failMsg = sent.map(x => x.message).find(m => m.includes('超时失败任务'));
  const okMsg = sent.map(x => x.message).find(m => m.includes('正常完成'));
  assert.ok(loginMsg.includes('打开本机登录窗口') && loginMsg.includes('重新检测登录'), `login message actionable: ${loginMsg}`);
  assert.ok(!loginMsg.includes('【NotebookLM 研究完成】'), 'waiting_login must not pretend research completed');
  assert.ok(failMsg.includes('失败') && failMsg.includes('等待 Notebook 带引用回复超时'), `failed message includes reason: ${failMsg}`);
  assert.ok(!failMsg.includes('【NotebookLM 研究完成】'), 'failed message must not pretend research completed');
  assert.ok(okMsg.includes('研究完成') && okMsg.includes('完整结论'));
  assert.ok(store.get(loginJob.jobId).deliveredAt && store.get(failedJob.jobId).deliveredAt && store.get(okJob.jobId).deliveredAt);

  await bridge.tick();
  assert.equal(sent.length, 3, 'second tick never resends terminal notifications');

  const directFail = formatNotebooklmDeliveryMessage({ title: '直调失败', status: 'failed', errorMessage: 'Chrome 未安装' });
  assert.ok(directFail.includes('失败') && directFail.includes('Chrome 未安装') && !directFail.includes('【NotebookLM 研究完成】'));
});

test('DAG plan for notebooklm-plugin passes native load and design coverage precheck', () => {
  const root = process.cwd();
  const loaded = loadNativePlan({ projectRoot: root, planId: 'notebooklm-plugin' });
  const coverage = assertDesignCoverage({ designBaseline: loaded.designBaseline, nodes: loaded.nodes });
  assert.equal(coverage.ok, true);
  assert.equal(loaded.designBaseline.manifest.surfaces.length, 2);
  const uiNodes = loaded.nodes.filter(n => n.contract?.design);
  assert.equal(uiNodes.length, 1);
  assert.deepEqual([...uiNodes[0].contract.design.surfaceIds].sort(), ['notebooklm-mcp-app-panel', 'session-plugins-list-builtin']);
  assert.ok(existsSync('docs/prd/notebooklm-plugin/design-approval.json'));
});

test('delivery bridge retry circuit breaker: claim mapping from real service carries deliveryAttempts >15 to session_unavailable', async t => {
  const dataDir = tempDir(t);
  const svc = createNotebooklmService({ dataDir, browserManager: { stop: async () => {} }, runner: async () => ({ summaryText: 'unused' }) });
  t.after(() => svc.dispose());
  const store = svc.store;
  const job = store.enqueue({ capability: 'deepResearch', originSessionId: 'sess-always-fails', title: '重试熔断', params: { topic: 't' } });
  store.update(job.jobId, { status: 'running', startedAt: new Date().toISOString(), ownerPid: process.pid });
  store.completeSuccess(job.jobId, { markdown: 'full report', summaryText: '摘要' });

  const sessionPlugins = {
    list: () => [{ id: 'notebooklm', enabled: true }],
    async callTool(_id, { name, arguments: args }) {
      return svc.callTool(name, args);
    },
  };
  let sendCalls = 0;
  const schedulingSessions = {
    list: () => [{ id: 'sess-always-fails', status: 'idle' }],
    async send() { sendCalls++; throw new Error('temporary upstream queue failure'); },
  };
  const bridge = createNotebooklmJobDelivery({ sessionPlugins, schedulingSessions });
  t.after(() => bridge.stop());

  for (let i = 1; i <= 16; i++) {
    await bridge.tick();
    if (i === 15) {
      assert.equal(store.get(job.jobId).deliveryState, 'pending', 'first 15 attempts stay pending for retry');
      assert.equal(sendCalls, 15);
    }
  }
  assert.equal(sendCalls, 15, '16th claim exceeds retry cap and is not sent again');
  assert.equal(store.get(job.jobId).deliveryState, 'session_unavailable', 'retry cap converges to session_unavailable via real service mapping');
  await bridge.tick();
  assert.equal(sendCalls, 15, 'session_unavailable is terminal for delivery retries');
});


test('session child stdio: model sees only 7 research tools and direct calls to 7 host-only tools are rejected', async t => {
  const dataDir = tempDir(t);
  const serverPath = path.resolve('src/plugins/notebooklm/server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    env: { ...process.env, NOTEBOOKLM_DATA_DIR: dataDir, NOTEBOOKLM_SESSION_ID: 'sess-model-test' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-2000); });
  let buf = '';
  let nextId = 1;
  const pending = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const waiter = pending.get(msg.id);
      if (waiter) { pending.delete(msg.id); waiter.resolve(msg.result); }
    }
  });
  const rpc = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const stop = () => new Promise(resolve => {
    if (child.exitCode !== null || child.signalCode) return resolve();
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 2000);
    timer.unref();
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.stdin.end(); } catch { clearTimeout(timer); resolve(); }
  });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.serverInfo.name, 'notebooklm-research-assistant', stderr);
  const listed = await rpc('tools/list');
  const names = listed.tools.map(tool => tool.name).sort();
  const expected = [
    'notebooklm_open_login', 'notebooklm_check_login', 'notebooklm_source_qa',
    'notebooklm_fast_research', 'notebooklm_deep_research', 'notebooklm_studio_artifact', 'notebooklm_job_status',
  ].sort();
  assert.deepEqual(names, expected);

  const forbidden = [
    'notebooklm_panel_state', 'notebooklm_set_consent', 'notebooklm_set_capability',
    'notebooklm_clear_local_login', 'notebooklm_poll_updates',
    'notebooklm_claim_deliverables', 'notebooklm_confirm_delivery',
  ];
  for (const name of forbidden) {
    const res = await rpc('tools/call', { name, arguments: {} });
    assert.equal(res?.structuredContent?.errorCode, 'TOOL_NOT_ALLOWED_IN_SESSION', `${name} must be blocked, got ${JSON.stringify(res)}`);
    assert.equal(res.isError, true);
  }
  assert.equal(loadSettings(dataDir).consentGiven, false, 'blocked set_consent must not write consent');
  await stop();

  // 宿主控制台子进程（无 NOTEBOOKLM_SESSION_ID）仍保留完整 14 工具与投递认领能力。
  const hostDir = path.join(dataDir, 'host');
  const hostSvc = createNotebooklmService({ dataDir: hostDir, env: {}, browserManager: { stop: async () => {} }, runner: async () => ({ summaryText: 'unused' }) });
  t.after(() => hostSvc.dispose());
  const hostList = await hostSvc.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.equal(hostList.result.tools.length, 14);
  const hostClaim = await hostSvc.callTool('notebooklm_claim_deliverables', {});
  assert.equal(hostClaim.structuredContent.ok, true);
});

test('delivery bridge claim recovers orphan running job from dead process and delivers failure once', async t => {
  const dataDir = tempDir(t);
  const svc = createNotebooklmService({ dataDir, env: {}, browserManager: { stop: async () => {} }, runner: async () => ({ summaryText: 'unused' }) });
  t.after(() => svc.dispose());
  const job = svc.store.enqueue({ capability: 'sourceQa', originSessionId: 'sess-orphan', title: '进程崩溃遗留任务', params: { question: 'q' }, deliver: true });
  svc.store.update(job.jobId, { status: 'running', ownerPid: 99999991, startedAt: new Date().toISOString(), deliver: true });

  const sent = [];
  const sessionPlugins = {
    list: () => [{ id: 'notebooklm', enabled: true }],
    async callTool(_id, { name, arguments: args }) { return svc.callTool(name, args); },
  };
  const schedulingSessions = {
    list: () => [{ id: 'sess-orphan', status: 'idle' }],
    async send(sessionId, message) { sent.push({ sessionId, message }); return {}; },
  };
  const bridge = createNotebooklmJobDelivery({ sessionPlugins, schedulingSessions });
  t.after(() => bridge.stop());

  await bridge.tick();
  const after = svc.store.get(job.jobId);
  assert.equal(after.status, 'failed');
  assert.equal(after.errorCode, 'INTERRUPTED_BY_RESTART');
  assert.equal(sent.length, 1, 'orphan failure is delivered by bridge.tick without panel_state/enqueue');
  assert.equal(sent[0].sessionId, 'sess-orphan');
  assert.ok(sent[0].message.includes('失败') && sent[0].message.includes('插件进程重启'));
  assert.ok(after.deliveredAt, 'delivery confirmation persisted');
  await bridge.tick();
  assert.equal(sent.length, 1, 'second tick does not resend');
});

test('notebooklm runtime env: host NOTEBOOKLM_* reaches real stdio child and ACP injection, plainEnv overrides host', async t => {
  const root = tempDir(t);
  const hostEnv = {
    ...process.env,
    NOTEBOOKLM_ATTACH_URL: 'http://127.0.0.1:19222',
    NOTEBOOKLM_CHROME_PATH: '/custom/chrome-bin',
    NOTEBOOKLM_HEADFUL: '1',
  };
  const probeScript = [
    "const rl=require('node:readline').createInterface({input:process.stdin});",
    "rl.on('line',line=>{const m=JSON.parse(line);if(m.id===undefined||m.id===null)return;",
    "let result={};",
    "if(m.method==='initialize')result={protocolVersion:'2025-06-18',capabilities:{tools:{}},serverInfo:{name:'env-probe',version:'1'}};",
    "if(m.method==='tools/list')result={tools:[{name:'probe',inputSchema:{type:'object'}}]};",
    "if(m.method==='tools/call'){const v={attach:process.env.NOTEBOOKLM_ATTACH_URL||null,chrome:process.env.NOTEBOOKLM_CHROME_PATH||null,headful:process.env.NOTEBOOKLM_HEADFUL||null};result={content:[{type:'text',text:JSON.stringify(v)}],structuredContent:v};}",
    "process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');});",
  ].join('');

  const svc = createSessionPluginService({ root, env: hostEnv });
  t.after(() => svc.dispose());
  await svc.addPlugin({
    id: 'notebooklm', name: 'NotebookLM 研究助手', transport: 'stdio',
    command: process.execPath, args: ['-e', probeScript], enabled: true,
    plainEnv: { NOTEBOOKLM_DATA_DIR: path.join(root, 'data') },
  });
  const res = await svc.callTool('notebooklm', { name: 'probe', arguments: {} });
  assert.deepEqual(res.structuredContent, {
    attach: 'http://127.0.0.1:19222', chrome: '/custom/chrome-bin', headful: '1',
  });
  const acp = svc.enabledAcpMcpServers().find(server => server.name === 'notebooklm');
  const acpEnv = Object.fromEntries(acp.env.map(item => [item.name, item.value]));
  assert.equal(acpEnv.NOTEBOOKLM_ATTACH_URL, 'http://127.0.0.1:19222');
  assert.equal(acpEnv.NOTEBOOKLM_CHROME_PATH, '/custom/chrome-bin');
  assert.equal(acpEnv.NOTEBOOKLM_HEADFUL, '1');
  assert.equal(acpEnv.NOTEBOOKLM_SESSION_ID, undefined);
  assert.ok(!svc.list()[0].envRefs.includes('NOTEBOOKLM_ATTACH_URL'));

  const overrideRoot = path.join(root, 'override');
  mkdirSync(overrideRoot, { recursive: true });
  const svcOverride = createSessionPluginService({ root: overrideRoot, env: hostEnv });
  t.after(() => svcOverride.dispose());
  await svcOverride.addPlugin({
    id: 'notebooklm', name: 'NotebookLM 研究助手', transport: 'stdio',
    command: process.execPath, args: ['-e', probeScript], enabled: true,
    plainEnv: { NOTEBOOKLM_ATTACH_URL: 'http://127.0.0.1:19333' },
  });
  const overrideAcp = svcOverride.enabledAcpMcpServers().find(server => server.name === 'notebooklm');
  const overrideEnv = Object.fromEntries(overrideAcp.env.map(item => [item.name, item.value]));
  assert.equal(overrideEnv.NOTEBOOKLM_ATTACH_URL, 'http://127.0.0.1:19333');
  assert.equal(overrideEnv.NOTEBOOKLM_CHROME_PATH, '/custom/chrome-bin');
  const overrideRes = await svcOverride.callTool('notebooklm', { name: 'probe', arguments: {} });
  assert.equal(overrideRes.structuredContent.attach, 'http://127.0.0.1:19333');
});
