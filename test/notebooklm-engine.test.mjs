import assert from 'node:assert/strict';
import { realpathSync, chmodSync, existsSync, ftruncateSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeFileSync, closeSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import {
  CAPABILITIES,
  PolicyError,
  assertNotebookUrl,
  assertSafeSourceInput,
  loadSettings,
  requireCapability,
  requireConsent,
  saveSettings,
} from '../src/plugins/notebooklm/policy.mjs';
import { JobStore } from '../src/plugins/notebooklm/jobs.mjs';
import { createNotebooklmService, hasPaidPlanBadge } from '../src/plugins/notebooklm/server.mjs';
import { openNotebook, ensurePanelTab, selectResearchModeInPanel } from '../src/plugins/notebooklm/notebook-page.mjs';
import crypto from 'node:crypto';

function tempDir(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'nb-engine-'));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch {} });
  return dir;
}

async function waitFor(fn, { timeoutMs = 3000, intervalMs = 30, label = 'condition' } = {}) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const val = await fn();
    if (val) return val;
    await new Promise(r => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}`);
}

const fakeBrowser = () => ({
  openLoginWindow: async () => ({ pid: 12345, port: 45678 }),
  clearLocalLogin: async () => true,
  openPage: async () => { throw new Error('unit test should not open real page'); },
  stop: async () => {},
  killSync() {},
});

test('policy: consent and five independent capabilities enforce server-side', () => {
  const settings = loadSettings('/nonexistent-nb-settings-dir-xyz');
  assert.equal(settings.consentGiven, false);
  for (const cap of CAPABILITIES) assert.throws(() => requireCapability(settings, cap), e => e.code === 'CONSENT_REQUIRED');
  settings.consentGiven = true;
  requireConsent(settings);
  for (const cap of CAPABILITIES) requireCapability(settings, cap);
  for (const cap of CAPABILITIES) {
    const modified = { ...settings, capabilities: { ...settings.capabilities, [cap]: false } };
    assert.throws(() => requireCapability(modified, cap), e => e.code === 'CAPABILITY_DISABLED');
    for (const other of CAPABILITIES.filter(k => k !== cap)) requireCapability(modified, other);
  }
});

test('policy: safe source input rejects dangerous protocols, secrets and oversize files', t => {
  assert.throws(() => assertSafeSourceInput({ type: 'url', value: 'file:///etc/passwd' }), e => e.code === 'UNSAFE_SOURCE');
  assert.throws(() => assertSafeSourceInput({ type: 'url', value: 'javascript:alert(1)' }), e => e.code === 'UNSAFE_SOURCE');
  assert.throws(() => assertSafeSourceInput({ type: 'youtube', value: 'https://evil.example.com/watch?v=1' }), e => e.code === 'INVALID_SOURCE_URL');
  assert.equal(assertSafeSourceInput({ type: 'youtube', value: 'https://www.youtube.com/watch?v=abc' }).type, 'youtube');
  assert.equal(assertSafeSourceInput({ type: 'text', value: '公开资料整理' }).type, 'text');
  const pemText = `-----BEGIN ${'RSA'} PRIVATE KEY-----\nabc\n`;
  assert.throws(() => assertSafeSourceInput({ type: 'text', value: pemText }), e => e.code === 'UNSAFE_SOURCE');

  const dir = tempDir(t);
  const keyFile = path.join(dir, 'server.pem');
  writeFileSync(keyFile, 'not-a-real-key');
  assert.throws(() => assertSafeSourceInput({ type: 'file', value: keyFile }), e => e.code === 'UNSAFE_SOURCE');
  const envFile = path.join(dir, '.env');
  writeFileSync(envFile, 'A=1');
  assert.throws(() => assertSafeSourceInput({ type: 'file', value: envFile }), e => e.code === 'UNSAFE_SOURCE');
  const okFile = path.join(dir, 'notes.txt');
  writeFileSync(okFile, 'hello');
  assert.equal(assertSafeSourceInput({ type: 'file', value: okFile }).value, realpathSync(okFile));

  const bigFile = path.join(dir, 'big.pdf');
  const fd = openSync(bigFile, 'w');
  ftruncateSync(fd, 101 * 1024 * 1024);
  closeSync(fd);
  assert.throws(() => assertSafeSourceInput({ type: 'file', value: bigFile }), /100MB/);
  assert.throws(() => assertNotebookUrl('https://evil.example.com/notebook/abc'), e => e.code === 'INVALID_NOTEBOOK_URL');
  assert.ok(assertNotebookUrl('https://notebook.google.com/notebook/1234abcd'));
});

test('settings persist atomically with 0600 mode in 0700 private dir', t => {
  const dir = path.join(tempDir(t), 'private-data');
  const s = loadSettings(dir);
  s.consentGiven = true;
  s.consentAt = new Date().toISOString();
  s.capabilities.deepResearch = false;
  saveSettings(dir, s);
  const mode = statSync(path.join(dir, 'settings.json')).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(loadSettings(dir).capabilities.deepResearch, false);
});

import http from 'node:http';
import { NotebookBrowserManager } from '../src/plugins/notebooklm/browser-manager.mjs';

test('attach mode: reuses existing debug endpoint, never pops login tab, kills nothing and forbids wiping profile', async t => {
  const dir = tempDir(t);
  const profileDir = path.join(dir, 'profile');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(path.join(profileDir, 'SENTINEL_KEEP'), 'keep');
  const httpHits = [];
  const srv = http.createServer((req, res) => {
    httpHits.push(`${req.method} ${req.url}`);
    if (req.url === '/json/version') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ Browser: 'Chrome/fake', webSocketDebuggerUrl: `ws://127.0.0.1:${srv.address().port}/devtools/browser/fake` }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => srv.close(r)));

  const prevEnv = process.env.NOTEBOOKLM_ATTACH_URL;
  process.env.NOTEBOOKLM_ATTACH_URL = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => { if (prevEnv === undefined) delete process.env.NOTEBOOKLM_ATTACH_URL; else process.env.NOTEBOOKLM_ATTACH_URL = prevEnv; });
  const manager = new NotebookBrowserManager(dir);
  const loginInfo = await manager.openLoginWindow();
  assert.equal(loginInfo.attached, true);
  assert.deepEqual(httpHits, ['GET /json/version'], 'must not open new tabs or /json/new endpoints');

  manager.killSync();
  await manager.stop();
  assert.equal(existsSync(path.join(profileDir, 'SENTINEL_KEEP')), true);
  await assert.rejects(manager.clearLocalLogin(), e => e.code === 'ATTACH_MODE_CLEAR_FORBIDDEN');
  assert.equal(existsSync(path.join(profileDir, 'SENTINEL_KEEP')), true);
  assert.ok(!httpHits.some(line => !line.startsWith('GET /json/version')), 'never calls CDP HTTP close/new endpoints');
});

test('service: all model tools reject before consent, ack required, switch interception is exact and private', async t => {
  const dir = tempDir(t);
  const svc = createNotebooklmService({ dataDir: path.join(dir, 'data'), browserManager: fakeBrowser(), runner: async () => ({ summaryText: 'ok', markdown: 'ok' }) });
  t.after(() => svc.dispose());

  for (const [name, args] of [
    ['notebooklm_source_qa', { question: '总结', originSessionId: 's1' }],
    ['notebooklm_fast_research', { topic: '课题', originSessionId: 's1' }],
    ['notebooklm_deep_research', { topic: '课题', originSessionId: 's1' }],
    ['notebooklm_studio_artifact', { kind: 'studioMindmap', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 's1' }],
    ['notebooklm_studio_artifact', { kind: 'studioReport', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 's1' }],
  ]) {
    const r = await svc.callTool(name, args);
    assert.equal(r.isError, true, name);
    assert.equal(r.structuredContent.errorCode, 'CONSENT_REQUIRED');
  }

  const noAck = await svc.callTool('notebooklm_set_consent', { agree: true });
  assert.equal(noAck.structuredContent.errorCode, 'ACKNOWLEDGEMENT_REQUIRED');
  const consent = await svc.callTool('notebooklm_set_consent', { agree: true, acknowledged: true });
  assert.equal(consent.structuredContent.consentGiven, true);

  await svc.callTool('notebooklm_set_capability', { capability: 'deepResearch', enabled: false });
  const blockedDeep = await svc.callTool('notebooklm_deep_research', { topic: 'AI 眼镜', originSessionId: 'sess-A' });
  assert.equal(blockedDeep.structuredContent.errorCode, 'CAPABILITY_DISABLED');
  const okMindmap = await svc.callTool('notebooklm_studio_artifact', { kind: 'studioMindmap', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 'sess-A' });
  assert.equal(okMindmap.isError, undefined, JSON.stringify(okMindmap.structuredContent));
  const okReport = await svc.callTool('notebooklm_studio_artifact', { kind: 'studioReport', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 'sess-A' });
  assert.equal(okReport.structuredContent.ok, true, JSON.stringify(okReport.structuredContent));
  await svc.callTool('notebooklm_set_capability', { capability: 'studioReport', enabled: false });
  const offReport = await svc.callTool('notebooklm_studio_artifact', { kind: 'studioReport', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 'sess-A' });
  assert.equal(offReport.structuredContent.errorCode, 'CAPABILITY_DISABLED');
  await svc.callTool('notebooklm_set_capability', { capability: 'studioReport', enabled: true });
  await svc.callTool('notebooklm_set_capability', { capability: 'studioMindmap', enabled: false });
  const blockedMindmap = await svc.callTool('notebooklm_studio_artifact', { kind: 'studioMindmap', notebookUrl: 'https://notebook.google.com/notebook/abc123', originSessionId: 'sess-A' });
  assert.equal(blockedMindmap.structuredContent.errorCode, 'CAPABILITY_DISABLED');

  await svc.callTool('notebooklm_set_capability', { capability: 'sourceQa', enabled: true });
  const noOrigin = await svc.callTool('notebooklm_source_qa', { question: '缺会话归属' });
  assert.equal(noOrigin.structuredContent.errorCode, 'ORIGIN_SESSION_REQUIRED');
});

test('jobs and service: serial 1-concurrency, queue full, long report truncation, and <3s tool return', async t => {
  const dir = tempDir(t);
  let active = 0;
  let maxActive = 0;
  const gates = [];
  const svc = createNotebooklmService({
    dataDir: dir,
    maxQueue: 3,
    browserManager: fakeBrowser(),
    runner: async job => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => {
        gates.push(resolve);
        setTimeout(resolve, 500);
      });
      active--;
      return { summaryText: '总结', markdown: `正文 ${'长报告内容'.repeat(6000)}` };
    },
  });
  t.after(() => svc.dispose());
  await svc.callTool('notebooklm_set_consent', { agree: true, acknowledged: true });

  const t0 = performance.now();
  const ids = [];
  for (let i = 0; i < 3; i++) {
    const r = await svc.callTool('notebooklm_fast_research', { topic: `课题 ${i}`, originSessionId: 'sess-1' });
    assert.equal(r.structuredContent.status, 'queued');
    ids.push(r.structuredContent.jobId);
  }
  assert.ok(performance.now() - t0 < 3000, 'enqueue must be instant');
  const full = await svc.callTool('notebooklm_fast_research', { topic: '第四条', originSessionId: 'sess-1' });
  assert.equal(full.structuredContent.errorCode, 'QUEUE_FULL');

  await waitFor(() => gates.length >= 1, { label: 'first job started' });
  for (const resolve of gates.splice(0)) resolve();
  const done = await waitFor(async () => {
    const states = await Promise.all(ids.map(id => svc.store.get(id)));
    return states.every(j => j.status === 'succeeded') ? states : null;
  }, { timeoutMs: 5000, label: 'serial jobs complete' });
  assert.equal(maxActive, 1, 'must execute strictly one job at a time');
  for (const job of done) {
    assert.ok(job.summaryText.length <= 3500);
    const fullMd = readFileSync(job.reportPath, 'utf8');
    assert.ok(fullMd.length > 15000);
    assert.equal(statSync(job.reportPath).mode & 0o777, 0o600);
    const status = await svc.callTool('notebooklm_job_status', { jobId: job.jobId });
    assert.equal(status.structuredContent.status, 'succeeded');
    assert.equal(status.structuredContent.delivered, false);
  }

  // 模拟极慢 5 分钟后台任务：所有工具仍须 <3 秒返回
  await svc.callTool('notebooklm_set_capability', { capability: 'fastResearch', enabled: false });
  const tools = (await svc.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools;
  const sampleArgs = {
    notebooklm_set_consent: { agree: false },
    notebooklm_set_capability: { capability: 'sourceQa', enabled: true },
    notebooklm_source_qa: { question: 'q', originSessionId: 's' },
    notebooklm_studio_artifact: { kind: 'studioMindmap', notebookUrl: 'https://notebook.google.com/notebook/abc', originSessionId: 's' },
    notebooklm_job_status: { jobId: ids[0] },
    notebooklm_clear_local_login: { confirm: true },
  };
  for (const tool of tools) {
    const start = performance.now();
    const res = await svc.handleRpc({ jsonrpc: '2.0', id: Math.floor(Math.random() * 1e9) + 2, method: 'tools/call', params: { name: tool.name, arguments: sampleArgs[tool.name] || {} } });
    const ms = performance.now() - start;
    assert.ok(ms < 3000, `${tool.name} took ${ms}ms`);
    assert.ok(Buffer.byteLength(res.result.content[0].text) <= 12000, `${tool.name} text payload too large`);
  }
});

test('jobs: policy cancel on switch-off cancels queued and aborts running without touching completed history', async t => {
  const dir = tempDir(t);
  const svc = createNotebooklmService({
    dataDir: dir,
    browserManager: fakeBrowser(),
    runner: async (job, { signal }) => {
      if (job.title === '历史完成') return { summaryText: '历史摘要', markdown: '# 历史' };
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 5000);
        signal.addEventListener('abort', () => {
          clearTimeout(timer);
          const e = new Error('aborted'); e.code = 'CANCELLED'; reject(e);
        }, { once: true });
      });
      return { summaryText: 'should not finish' };
    },
  });
  t.after(() => svc.dispose());
  await svc.callTool('notebooklm_set_consent', { agree: true, acknowledged: true });
  const hist = await svc.callTool('notebooklm_source_qa', { question: '历史完成', originSessionId: 's' });
  await waitFor(async () => (await svc.store.get(hist.structuredContent.jobId))?.status === 'succeeded');

  const running = await svc.callTool('notebooklm_source_qa', { question: '正在跑', originSessionId: 's' });
  await waitFor(async () => (await svc.store.get(running.structuredContent.jobId))?.status === 'running');
  const queued = await svc.callTool('notebooklm_source_qa', { question: '在排队', originSessionId: 's' });
  await svc.callTool('notebooklm_set_capability', { capability: 'sourceQa', enabled: false });

  await waitFor(async () => {
    const a = await svc.store.get(running.structuredContent.jobId);
    const b = await svc.store.get(queued.structuredContent.jobId);
    return a.status === 'cancelled' && b.status === 'cancelled';
  }, { label: 'policy cancellation propagated cross-process via job file' });
  assert.equal((await svc.store.get(running.structuredContent.jobId)).errorCode, 'cancelled_by_policy');
  assert.equal((await svc.store.get(queued.structuredContent.jobId)).errorMessage, '因开关关闭已取消');
  assert.equal((await svc.store.get(hist.structuredContent.jobId)).status, 'succeeded');
});

test('jobs: cross-process worker lock is released on policy-cancel and stale-claim branches (regression)', async t => {
  const dir = tempDir(t);
  const store = new JobStore(dir);
  // 预置一条一取到就被并发标记取消的任务（走 claimed.status !== 'running' 分支）
  const cancelledBeforeClaim = store.enqueue({ capability: 'sourceQa', originSessionId: 's', title: '预取消', params: {} });
  store.update(cancelledBeforeClaim.jobId, { status: 'cancelled', cancelRequested: true });
  const svc = createNotebooklmService({
    dataDir: dir,
    browserManager: fakeBrowser(),
    runner: async job => ({ summaryText: 'ran ' + job.title, markdown: 'ok' }),
  });
  t.after(() => svc.dispose());
  await svc.callTool('notebooklm_set_consent', { agree: true, acknowledged: true });
  const nextJob = await svc.callTool('notebooklm_fast_research', { topic: '锁释放后必须继续跑', originSessionId: 's' });
  await waitFor(async () => (await svc.store.get(nextJob.structuredContent.jobId))?.status === 'succeeded', { label: 'next job runs after lock continue branch' });
  assert.equal(existsSync(path.join(dir, '.job-worker.lock')), false, 'worker lock dir must not remain behind');
});

test('login: hasPaidPlanBadge recognizes PRO and ULTRA tier badges', () => {
  // 2026-12-31 升级 Google AI Ultra 5x 后，Notebook 页面只显示 ULTRA，不再出现 PRO。
  assert.equal(hasPaidPlanBadge('Google AI\nULTRA\n设置'), true);
  assert.equal(hasPaidPlanBadge('Google AI\nPRO\n设置'), true);
  assert.equal(hasPaidPlanBadge('google ai ultra'), true);
  assert.equal(hasPaidPlanBadge('Google AI\n免费版\n设置'), false);
  assert.equal(hasPaidPlanBadge(''), false);
  assert.equal(hasPaidPlanBadge(null), false);
});

test('jobs: LOGIN_REQUIRED sets waiting_login and pauses queue until check_login returns ok', async t => {
  const dir = tempDir(t);
  let calls = 0;
  const svc = createNotebooklmService({
    dataDir: dir,
    browserManager: fakeBrowser(),
    checkLoginRunner: async () => ({ loginStatus: 'ok', pro: true, message: '已连接' }),
    runner: async job => {
      calls++;
      if (calls === 1) { const e = new Error('login wall'); e.code = 'LOGIN_REQUIRED'; throw e; }
      return { summaryText: `done-${job.jobId}`, markdown: 'done' };
    },
  });
  t.after(() => svc.dispose());
  await svc.callTool('notebooklm_set_consent', { agree: true, acknowledged: true });
  const first = await svc.callTool('notebooklm_source_qa', { question: 'q1', originSessionId: 's' });
  await waitFor(async () => (await svc.store.get(first.structuredContent.jobId))?.status === 'waiting_login');
  const second = await svc.callTool('notebooklm_source_qa', { question: 'q2', originSessionId: 's' });
  await new Promise(r => setTimeout(r, 300));
  assert.equal((await svc.store.get(second.structuredContent.jobId)).status, 'queued', 'queue must pause after login wall');
  const panel1 = await svc.callTool('notebooklm_panel_state');
  assert.equal(panel1.structuredContent.queueStats.paused, true);

  const checked = await svc.callTool('notebooklm_check_login');
  assert.equal(checked.structuredContent.loginStatus, 'ok');
  assert.equal(checked.structuredContent.pro, true);
  await waitFor(async () => (await svc.store.get(second.structuredContent.jobId))?.status === 'succeeded', { label: 'queue resumes after login ok' });
});

test('jobs: restart recovery, delivery claim dedupe, deliveredAt exactly-once and session_unavailable retention', t => {
  const dir = tempDir(t);
  const store = new JobStore(dir);
  const job = store.enqueue({ capability: 'deepResearch', originSessionId: 'sess-origin', title: '深研', params: { topic: 't' } });
  store.update(job.jobId, { status: 'running', ownerPid: 99999991, startedAt: new Date().toISOString() });
  const store2 = new JobStore(dir);
  assert.equal(store2.recoverInterrupted(), 1);
  assert.equal(store2.get(job.jobId).errorCode, 'INTERRUPTED_BY_RESTART');
  const recoveredClaim = store2.claimDeliverables({ limit: 5 });
  assert.equal(recoveredClaim.length, 1, 'restart-interrupted failed job is delivered once so session is not left waiting');
  store2.confirmDelivery({ jobId: job.jobId, claimId: recoveredClaim[0].deliveryClaimId, outcome: 'delivered' });

  const finished = store2.enqueue({ capability: 'fastResearch', originSessionId: 'sess-origin', title: '快研', params: {} });
  store2.completeSuccess(finished.jobId, { markdown: 'full body', summaryText: 'short summary' });
  const claimed1 = store2.claimDeliverables({ limit: 5 });
  assert.equal(claimed1.length, 1);
  assert.equal(store2.claimDeliverables({ limit: 5 }).length, 0, 'already-claimed job cannot be claimed twice concurrently');
  store2.confirmDelivery({ jobId: finished.jobId, claimId: claimed1[0].deliveryClaimId, outcome: 'delivered' });
  assert.equal(store2.claimDeliverables({ limit: 5 }).length, 0, 'delivered job must never be delivered again even after restart');
  assert.ok(store2.get(finished.jobId).deliveredAt);

  const closedJob = store2.enqueue({ capability: 'fastResearch', originSessionId: 'sess-closed', title: '已关闭会话的任务', params: {} });
  store2.completeSuccess(closedJob.jobId, { markdown: 'body', summaryText: 'summary' });
  const c2 = store2.claimDeliverables({ limit: 5 });
  store2.confirmDelivery({ jobId: closedJob.jobId, claimId: c2[0].deliveryClaimId, outcome: 'session_unavailable' });
  assert.equal(store2.claimDeliverables({ limit: 5 }).length, 0, 'session_unavailable must not keep retrying closed session');
  assert.ok(store2.get(closedJob.jobId).summaryText, 'result remains inspectable in panel store');

  const retryJob = store2.enqueue({ capability: 'fastResearch', originSessionId: 'sess-origin', title: '重试', params: {} });
  store2.completeSuccess(retryJob.jobId, { markdown: 'body', summaryText: 'summary' });
  const r1 = store2.claimDeliverables({ limit: 5 });
  store2.confirmDelivery({ jobId: retryJob.jobId, claimId: r1[0].deliveryClaimId, outcome: 'retry' });
  assert.equal(store2.claimDeliverables({ limit: 5 }).length, 1, 'retry releases claim for a later attempt');
});

test('MCP RPC: handshake, tools visibility, resource read and bound text payload', async t => {
  const dir = tempDir(t);
  const svc = createNotebooklmService({ dataDir: dir, browserManager: fakeBrowser(), runner: async () => ({ summaryText: 'ok' }) });
  t.after(() => svc.dispose());
  const init = await svc.handleRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  const list = await svc.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const byName = new Map(list.result.tools.map(tool => [tool.name, tool]));
  for (const name of ['notebooklm_source_qa', 'notebooklm_fast_research', 'notebooklm_deep_research', 'notebooklm_studio_artifact', 'notebooklm_job_status']) {
    assert.deepEqual(byName.get(name)._meta.ui.visibility, ['model'], name);
  }
  for (const name of ['notebooklm_panel_state', 'notebooklm_set_consent', 'notebooklm_set_capability', 'notebooklm_clear_local_login']) {
    assert.deepEqual(byName.get(name)._meta.ui.visibility, ['app'], name);
  }
  const read = await svc.handleRpc({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://notebooklm/panel' } });
  assert.equal(read.result.contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.ok(read.result.contents[0].text.includes('填入当前会话输入框'));
  assert.ok(Buffer.byteLength(read.result.contents[0].text) < 100 * 1024);
});


function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function spawnFakeChrome(profileDir, t) {
  const child = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);', '--', `--user-data-dir=${profileDir}`], { stdio: 'ignore' });
  t.after(() => { try { if (child.exitCode === null) child.kill('SIGKILL'); } catch {} });
  return new Promise(resolve => child.once('spawn', () => resolve(child)));
}

test('browser ownership: non-owner killSync/stop never kill shared Chrome or delete port file; clearLocalLogin closes it first', async t => {
  const dir = tempDir(t);
  const profileDir = path.join(dir, 'profile');
  mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  writeFileSync(path.join(profileDir, 'Cookies'), 'session-cookie-bytes');
  const portFile = path.join(dir, 'browser.port.json');

  const chrome = await spawnFakeChrome(profileDir, t);
  let chromeExitInfo = null;
  chrome.on('exit', (code, sig) => { chromeExitInfo = { code, sig }; });
  writeFileSync(portFile, JSON.stringify({ port: 45678, pid: chrome.pid, visible: false }), { mode: 0o600 });

  // 会话 B / 常驻面板进程：本进程未拉起 Chrome（this.proc === null），只是复用了端口。
  const nonOwner = new NotebookBrowserManager(dir, { attachUrl: null });
  nonOwner.port = 45678;
  await nonOwner.stop();
  assert.equal(alive(chrome.pid), true, 'non-owner stop must not kill shared Chrome');
  assert.equal(existsSync(portFile), true, 'non-owner stop must not unlink shared port file');
  nonOwner.killSync();
  assert.equal(alive(chrome.pid), true, 'non-owner killSync must not kill other session Chrome');
  assert.equal(existsSync(portFile), true, 'non-owner killSync must not unlink shared port file');

  // 本进程持有自己 Chrome 时，killSync 只杀自己的子进程，绝不动 portFile 里别人 Chrome 的记录。
  const otherOwnerPid = chrome.pid;
  const ownChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);', '--', `--user-data-dir=${profileDir}`], { stdio: 'ignore' });
  t.after(() => { try { if (ownChild.exitCode === null) ownChild.kill('SIGKILL'); } catch {} });
  await new Promise(r => ownChild.once('spawn', r));
  nonOwner.proc = ownChild;
  nonOwner.killSync();
  if (ownChild.exitCode === null && ownChild.signalCode === null) await new Promise(r => { const t = setTimeout(r, 2000); ownChild.once('exit', () => { clearTimeout(t); r(); }); });
  assert.equal(alive(otherOwnerPid), true, JSON.stringify({ otherOwnerPid, ownChildPid: ownChild.pid, chromeExitInfo, chromeExitCode: chrome.exitCode, chromeSig: chrome.signalCode }));
  assert.equal(existsSync(portFile), true, 'port file owned by another pid is preserved');

  // 显式确认清除本机登录：即便 Chrome 属于其他进程，也要先关掉它、确认退出后再删 profile。
  const closer = new NotebookBrowserManager(dir, {
    attachUrl: null,
    closeExternalBrowser: async saved => {
      assert.equal(saved.pid, chrome.pid);
      try { process.kill(saved.pid, 'SIGTERM'); } catch {}
    },
  });
  assert.equal(await closer.clearLocalLogin(), true);
  await new Promise(r => chrome.exitCode !== null || chrome.signalCode !== null ? r() : chrome.once('exit', r));
  assert.equal(alive(chrome.pid), false, 'clearLocalLogin must ensure external Chrome process exited');
  assert.equal(existsSync(path.join(profileDir, 'Cookies')), false, 'login Cookie file must be wiped after exit');
  assert.equal(existsSync(portFile), false, 'cleared Chrome port file removed');
});

test('jobs interrupted recovery: resident panel/status calls converge dead running jobs and release queue quota', async t => {
  const dir = tempDir(t);
  const seed = new JobStore(dir, { maxQueue: 20 });
  const first = seed.enqueue({ capability: 'deepResearch', originSessionId: 'sess-a', title: '长任务1', params: { topic: 'a' } });
  seed.update(first.jobId, { status: 'running', ownerPid: 99999991, startedAt: new Date().toISOString() });

  const svc = createNotebooklmService({ dataDir: dir, maxQueue: 1, browserManager: fakeBrowser(), runner: async () => ({ summaryText: 'unexpected' }) });
  t.after(() => svc.dispose());
  assert.equal(svc.store.get(first.jobId).status, 'failed');

  // 服务启动后再有子进程死掉：maxQueue=1 满配额下 enqueue 必须先收敛死任务，不应误报 QUEUE_FULL。
  const stuck = svc.store.enqueue({ capability: 'deepResearch', originSessionId: 'sess-a', title: '长任务2', params: { topic: 'b' } });
  svc.store.update(stuck.jobId, { status: 'running', ownerPid: 99999992, startedAt: new Date().toISOString() });
  const third = svc.store.enqueue({ capability: 'fastResearch', originSessionId: 'sess-a', title: '新任务', params: { topic: 'c' } });
  assert.ok(third.jobId);
  assert.equal(svc.store.get(stuck.jobId).status, 'failed');

  // 再写入一个死 running（直接底层写入模拟启动后崩溃），由 panel_state / job_status 收敛。
  const deadStore = new JobStore(dir);
  const deadAgain = deadStore.enqueue({ capability: 'deepResearch', originSessionId: 'sess-a', title: '长任务3', params: { topic: 'd' } });
  deadStore.update(deadAgain.jobId, { status: 'running', ownerPid: 99999993, startedAt: new Date().toISOString() });
  const panel = await svc.callTool('notebooklm_panel_state', {});
  assert.equal(panel.structuredContent.queueStats.running, 0);
  const panelStatuses = Object.fromEntries(panel.structuredContent.jobs.map(j => [j.jobId, j.status]));
  assert.equal(panelStatuses[deadAgain.jobId], 'failed');
  const st = await svc.callTool('notebooklm_job_status', { jobId: deadAgain.jobId });
  assert.equal(st.structuredContent.errorCode, 'INTERRUPTED_BY_RESTART');
});

test('worker stopSync: synchronous shutdown converges current running job before process.exit', async t => {
  const dir = tempDir(t);
  const settings = loadSettings(dir);
  settings.consentGiven = true;
  saveSettings(dir, settings);
  const svc = createNotebooklmService({
    dataDir: dir,
    browserManager: fakeBrowser(),
    pageTimeouts: { workerPollMs: 50 },
    runner: async (_job, { signal }) => new Promise(resolve => {
      signal.addEventListener('abort', () => resolve({ summaryText: 'late aborted result' }), { once: true });
    }),
  });
  t.after(() => svc.dispose());
  const job = svc.store.enqueue({ capability: 'deepResearch', originSessionId: 'sess-a', title: '深研', params: { topic: 't' } });
  svc.worker.wake();
  await waitFor(() => svc.worker.currentJobId === job.jobId, { label: 'job claimed running' });
  svc.worker.stopSync();
  const rec = svc.store.get(job.jobId);
  assert.equal(rec.status, 'failed');
  assert.equal(rec.errorCode, 'INTERRUPTED_BY_RESTART');
  svc.worker.currentAbort?.abort();
  await new Promise(r => setTimeout(r, 80));
  assert.equal(svc.store.get(job.jobId).status, 'failed', 'late runner resolution must not overwrite interruption status');
});


test('login: persistent landingSignIn fails openNotebook with LOGIN_REQUIRED (new and existing notebook)', async () => {
  const landingState = {
    url: 'https://notebook.google.com/',
    onAccountsHost: false, hasPassword: false, hasCaptcha: false,
    hasNewNotebook: false, landingSignIn: true, bodyHead: '您的研究与思考好帮手 登录',
  };
  let navigations = 0;
  const cdp = {
    navigate: async () => { navigations += 1; },
    evaluate: async () => landingState,
  };
  await assert.rejects(
    openNotebook(cdp, { baseUrl: 'https://notebook.google.com', signal: AbortSignal.timeout(6000) }),
    e => e.code === 'LOGIN_REQUIRED',
  );
  assert.ok(navigations >= 2 && navigations <= 3, `landing page should retry a bounded reload, got ${navigations}`);

  await assert.rejects(
    openNotebook(cdp, { notebookUrl: 'https://notebook.google.com/notebook/abc12345', signal: AbortSignal.timeout(5000) }),
    e => e.code === 'LOGIN_REQUIRED',
  );
});

test('login: check_login maps landingSignIn to login_required and keeps queue paused', async t => {
  const dir = tempDir(t);
  const s = loadSettings(dir);
  s.loginStatus = 'login_required';
  saveSettings(dir, s);
  const landingState = {
    url: 'https://notebook.google.com/', onAccountsHost: false,
    hasPassword: false, hasCaptcha: false, hasNewNotebook: false,
    landingSignIn: true, bodyHead: '您的研究与思考好帮手 登录',
  };
  const browserManager = {
    attachUrl: null,
    openPage: async () => ({ cdp: { evaluate: async () => landingState }, close: async () => {} }),
    stop: async () => {},
  };
  const svc = createNotebooklmService({ dataDir: dir, env: {}, browserManager, runner: async () => ({ summaryText: 'unused' }) });
  t.after(() => svc.dispose());
  const res = await svc.callTool('notebooklm_check_login');
  assert.equal(res.structuredContent.loginStatus, 'login_required');
  assert.equal(loadSettings(dir).loginStatus, 'login_required');
  const panel = await svc.callTool('notebooklm_panel_state');
  assert.equal(panel.structuredContent.queueStats.paused, true);
});

function createMinimalWsCdpServer(t) {
  const received = [];
  const srv = http.createServer((req, res) => {
    const port = srv.address().port;
    if (req.url === '/json/version') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ Browser: 'Chrome/fake', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/browser/fake` }));
      return;
    }
    if (req.url === '/json/list') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify([{ id: 'tab-1', type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/tab-1` }]));
      return;
    }
    if (req.url?.startsWith('/json/close/')) {
      res.end('Target is closing');
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  srv.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    let buf = Buffer.alloc(0);
    const sendJson = obj => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
      socket.write(Buffer.concat([header, payload]));
    };
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        if (opcode === 0x08) { socket.end(); return; }
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4; }
        const masked = Boolean(buf[1] & 0x80);
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        const raw = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len));
        if (mask) for (let i = 0; i < raw.length; i++) raw[i] ^= mask[i % 4];
        buf = buf.subarray(offset + maskLen + len);
        if (opcode !== 0x01) continue;
        const msg = JSON.parse(raw.toString('utf8'));
        received.push({ path: req.url, method: msg.method, params: msg.params });
        const result = msg.method === 'Target.createTarget' ? { targetId: 'tab-1' } : {};
        sendJson({ id: msg.id, result });
      }
    });
  });
  t.after(() => new Promise(r => srv.close(r)));
  return new Promise(resolve => srv.listen(0, '127.0.0.1', () => resolve({ srv, received })));
}

test('viewport: openPage sets desktop device metrics override on task tab without touching host window', async t => {
  const dir = tempDir(t);
  const { srv, received } = await createMinimalWsCdpServer(t);
  const prevEnv = process.env.NOTEBOOKLM_ATTACH_URL;
  process.env.NOTEBOOKLM_ATTACH_URL = `http://127.0.0.1:${srv.address().port}`;
  t.after(() => { if (prevEnv === undefined) delete process.env.NOTEBOOKLM_ATTACH_URL; else process.env.NOTEBOOKLM_ATTACH_URL = prevEnv; });
  const manager = new NotebookBrowserManager(dir);
  const page = await manager.openPage('about:blank', { background: true });
  await page.close();
  const override = received.find(m => m.path === '/devtools/page/tab-1' && m.method === 'Emulation.setDeviceMetricsOverride');
  assert.ok(override, 'openPage must send Emulation.setDeviceMetricsOverride on the task tab');
  assert.ok(override.params.width >= 1280, `viewport width must trigger desktop 3-column layout, got ${override.params.width}`);
  assert.ok(override.params.height >= 720, `viewport height must fit desktop layout, got ${override.params.height}`);
  assert.equal(override.params.mobile, false);
  assert.ok(!received.some(m => m.method === 'Browser.setWindowBounds'), 'must not resize shared visible Chrome window');
});

test('narrow tabs: ensurePanelTab and selectResearchModeInPanel switch from 对话 to Sources tab before locating Research toggle', async () => {
  let activeTab = '对话';
  let clickedTabs = [];
  let menuOpen = false;
  let mode = 'Fast Research';
  const makeEl = ({ tag = 'BUTTON', role = null, text = '', ariaSelected = null, onClick = () => {}, visible = true }) => ({
    tagName: tag,
    offsetParent: visible ? {} : null,
    innerText: text,
    getClientRects: () => (visible ? [{}] : []),
    getAttribute: name => (name === 'role' ? role : name === 'aria-selected' ? ariaSelected : null),
    cloneNode() { return { innerText: text, querySelectorAll: () => [] }; },
    click: onClick,
  });
  const doc = {
    querySelector(sel) {
      if (sel === '.source-panel') {
        return {
          querySelectorAll(sub) {
            if (sub !== 'button' || activeTab !== 'Sources') return [];
            return [makeEl({ text: mode, onClick: () => { menuOpen = true; } })];
          },
        };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('role="tab"')) {
        return ['Sources', '对话', 'Studio'].map(name => makeEl({
          role: 'tab',
          text: name,
          ariaSelected: activeTab === name ? 'true' : 'false',
          onClick: () => { clickedTabs.push(name); activeTab = name; },
        }));
      }
      if (sel.includes('menuitem') && menuOpen) {
        return [makeEl({ role: 'menuitem', text: 'Deep Research', onClick: () => { mode = 'Deep Research'; menuOpen = false; } })];
      }
      return [];
    },
  };
  const cdp = { evaluate: async expr => new Function('document', `return ${expr}`)(doc) };

  // 已在目标 tab 时不重复点击
  assert.equal(await ensurePanelTab(cdp, ['对话', 'Chat']), false);
  // 从「对话」切到「Sources」后才找得到 Research 下拉按钮
  assert.equal(await selectResearchModeInPanel(cdp, 'Deep Research'), true);
  assert.deepEqual(clickedTabs, ['Sources']);
  assert.equal(activeTab, 'Sources');

  // 桌面三栏（无 role="tab"）时直接无副作用返回 false
  const desktopDoc = { querySelector: () => null, querySelectorAll: () => [] };
  const desktopCdp = { evaluate: async expr => new Function('document', `return ${expr}`)(desktopDoc) };
  assert.equal(await ensurePanelTab(desktopCdp, ['Sources', '来源']), false);
});

test('selectResearchModeInPanel waits for delayed Research toggle mount on desktop 3-column layout and delayed menu items', async () => {
  const makeEl = ({ text = '', role = null, onClick = () => {} }) => ({
    offsetParent: {},
    innerText: text,
    getClientRects: () => [{}],
    getAttribute: name => (name === 'role' ? role : null),
    cloneNode() { return { innerText: text, querySelectorAll: () => [] }; },
    click: onClick,
  });

  // 1) 桌面三栏（无 role="tab"，ensurePanelTab 返回 false），按钮在第 3 次轮询才挂载
  let spPolls = 0;
  let menuPolls = 0;
  let toggleClicks = 0;
  let menuOpen = false;
  let mode = 'Fast Research';
  const delayedDoc = {
    querySelector(sel) {
      if (sel !== '.source-panel') return null;
      return {
        querySelectorAll(sub) {
          if (sub !== 'button') return [];
          spPolls += 1;
          if (spPolls < 3) return [];
          return [makeEl({ text: mode, onClick: () => { toggleClicks += 1; menuOpen = true; } })];
        },
      };
    },
    querySelectorAll(sel) {
      if (sel.includes('menuitem') && menuOpen) {
        menuPolls += 1;
        if (menuPolls < 3) return [];
        return [makeEl({ role: 'menuitem', text: 'Deep Research', onClick: () => { mode = 'Deep Research'; menuOpen = false; } })];
      }
      return [];
    },
  };
  const delayedCdp = { evaluate: async expr => new Function('document', `return ${expr}`)(delayedDoc) };
  assert.equal(await selectResearchModeInPanel(delayedCdp, 'Deep Research', { timeoutMs: 500, intervalMs: 10, menuTimeoutMs: 200 }), true);
  assert.equal(mode, 'Deep Research');
  assert.equal(toggleClicks, 1, 'delayed menu mount must not click toggle again and close it');

  // 2) 按钮始终未挂载时超时抛 MODE_SELECTOR_NOT_FOUND
  const emptyDoc = { querySelector: () => ({ querySelectorAll: () => [] }), querySelectorAll: () => [] };
  const emptyCdp = { evaluate: async expr => new Function('document', `return ${expr}`)(emptyDoc) };
  await assert.rejects(
    () => selectResearchModeInPanel(emptyCdp, 'Deep Research', { timeoutMs: 40, intervalMs: 10, menuTimeoutMs: 50 }),
    err => err?.code === 'MODE_SELECTOR_NOT_FOUND',
  );

  // 3) 按钮存在但菜单项缺失时最多点 3 次即抛 MODE_OPTION_NOT_FOUND
  let brokenClicks = 0;
  const brokenMenuDoc = {
    querySelector: sel => (sel === '.source-panel'
      ? { querySelectorAll: sub => (sub === 'button' ? [makeEl({ text: 'Fast Research', onClick: () => { brokenClicks += 1; } })] : []) }
      : null),
    querySelectorAll: () => [],
  };
  const brokenMenuCdp = { evaluate: async expr => new Function('document', `return ${expr}`)(brokenMenuDoc) };
  await assert.rejects(
    () => selectResearchModeInPanel(brokenMenuCdp, 'Deep Research', { timeoutMs: 500, intervalMs: 10, menuTimeoutMs: 25 }),
    err => err?.code === 'MODE_OPTION_NOT_FOUND',
  );
  assert.equal(brokenClicks, 3);

  // 4) 等待挂载期间取消信号应立刻中止
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(
    () => selectResearchModeInPanel(emptyCdp, 'Deep Research', { timeoutMs: 500, intervalMs: 10, signal: ac.signal }),
    err => err?.code === 'CANCELLED',
  );
});
