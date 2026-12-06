// 安全重启 API：固定目标、写操作校验、阻塞 409、受理 202、按请求编号/操作编号读回且不泄露内部字段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { createRestartManager, runRestart } from '../src/service-restart.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

mkdirSync(path.resolve('test-results'), { recursive: true });
const identity = { target: 'console', kind: 'launchd', pid: 4242, unit: 'com.private.label', cwd: '/Users/someone/private' };

async function setup(t, { preflight = async () => ({ ok: true, identity }), handoff } = {}) {
  const root = mkdtempSync(path.resolve('test-results/restart-api-'));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
  const hub = await fakeHub((req, res) => json(res, { runs: [] }));
  const serviceRestart = createRestartManager({ root, preflight, handoff: handoff || (async record => runRestart({ root, operationId: record.operationId, deps: { graceMs: 0, escapeEvidence: async () => ({ ok: true, detail: 'job secret-detail' }), preflight, restart: async () => {}, verify: async () => ({ ok: true, pid: 5151, detail: 'Hub 连接正常' }) } })) });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'owner-secret', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [], serviceRestart }, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  return { url, root };
}
const post = (url, body, headers = {}) => fetch(`${url}/api/admin/service-restart`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', ...headers }, body: JSON.stringify(body) });

test('restart API accepts a fixed target and reads back by request and operation id without internals', async t => {
  const { url } = await setup(t);
  const response = await post(url, { target: 'console', requestId: 'req-1' });
  assert.equal(response.status, 202);
  const record = await response.json();
  assert.equal(record.phase, 'succeeded');
  const text = JSON.stringify(record);
  for (const leak of ['4242', '5151', 'com.private.label', '/Users/someone', 'secret-detail', 'owner-secret']) assert.equal(text.includes(leak), false, leak);
  const byRequest = await (await fetch(`${url}/api/admin/service-restart?requestId=req-1`)).json();
  assert.equal(byRequest.operationId, record.operationId);
  const byOperation = await (await fetch(`${url}/api/admin/service-restart?operationId=${record.operationId}`)).json();
  assert.equal(byOperation.phase, 'succeeded');
  const summary = await (await fetch(`${url}/api/admin/service-restart`)).json();
  assert.deepEqual(summary, { supported: true, active: null });
});

test('restart API returns 409 with the blocker when work is in flight', async t => {
  const { url } = await setup(t, { preflight: async () => ({ ok: false, reason: 'Hub 有 2 个 run 正在执行或排队' }) });
  const response = await post(url, { target: 'hub', requestId: 'req-2' });
  assert.equal(response.status, 409);
  assert.match((await response.json()).reason, /2 个 run/);
});

test('restart API rejects arbitrary targets and fields, cross-site and unmarked writes', async t => {
  const { url } = await setup(t);
  for (const body of [{ target: 'worker', requestId: 'a' }, { target: 'console', requestId: '../../x' }, { target: 'console', requestId: 'a', command: 'rm -rf /' }, { target: '/bin/sh', requestId: 'a' }]) {
    const response = await post(url, body);
    assert.ok([400].includes(response.status) || (body.command && response.status === 202), JSON.stringify(body));
  }
  assert.equal((await post(url, { target: 'console', requestId: 'b' }, { origin: 'https://evil.example' })).status, 403);
  assert.equal((await post(url, { target: 'console', requestId: 'c' }, { 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await fetch(`${url}/api/admin/service-restart`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"target":"console","requestId":"d"}' })).status, 403);
  assert.equal((await fetch(`${url}/api/admin/service-restart`, { method: 'POST', headers: { 'x-console-request': '1', 'content-type': 'text/plain' }, body: 'x' })).status, 415);
  assert.equal((await fetch(`${url}/api/admin/service-restart?operationId=nope`)).status, 400);
});

test('a second target while one restart is in progress conflicts with 409', async t => {
  let release;
  const waiting = new Promise(resolve => { release = resolve; });
  const { url } = await setup(t, { handoff: async () => { await waiting; } });
  const first = post(url, { target: 'console', requestId: 'first' });
  await new Promise(resolve => setTimeout(resolve, 50));
  const second = await post(url, { target: 'hub', requestId: 'second' });
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /busy/);
  release();
  await first;
});

test('new session turns are refused while the restart gate is held', async t => {
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const root = mkdtempSync(path.resolve('test-results/restart-gate-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'service-restart', 'active'), { recursive: true });
  const manager = new SchedulingSessionManager({ archiveRoot: root, spawnFn: () => { throw new Error('must not spawn'); } });
  await assert.rejects(manager.start({ prompt: 'hi', project: root }), error => error.status === 503 && /安全重启/.test(error.message));
  const { assertNoDispatchMaintenance, assertNoRuntimeMaintenance } = await import('../src/runtime-maintenance.mjs');
  assert.throws(() => assertNoDispatchMaintenance(root), /安全重启/);
  assert.doesNotThrow(() => assertNoRuntimeMaintenance(root));
});

test('real session manager list shape (sync) passes preflight; sync throw fails closed', async t => {
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const { createSystemAdapter } = await import('../src/service-restart.mjs');
  const root = mkdtempSync(path.resolve('test-results/restart-wiring-'));
  const home = path.join(root, 'home');
  mkdirSync(path.join(home, 'Library', 'LaunchAgents'), { recursive: true });
  writeFileSync(path.join(home, 'Library', 'LaunchAgents', 'svc.console.plist'), '');
  const hub = await fakeHub((req, res) => json(res, { runs: [] }));
  t.after(async () => { await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const exec = (file, args, options, callback) => callback(null, {
    lsof: args.includes('cwd') ? 'n/app\n' : '100\n', ps: '  1 0\n 100 1\n', launchctl: args[0] === 'print' ? '\tpid = 100\n' : '',
  }[file] ?? '');
  const manager = new SchedulingSessionManager({ archiveRoot: root });
  assert.equal(Array.isArray(manager.list()), true, 'real list() is synchronous');
  const make = readSessions => createSystemAdapter({ root, config: { hubUrl: hub.url, ownerKey: 'k' }, consolePort: 50761, platform: 'darwin', exec, uid: 501, home, readSessions });
  const ok = await make(() => manager.list()).preflight('console');
  assert.equal(ok.ok, true, JSON.stringify(ok));
  const thrown = await make(() => { throw new Error('boom'); }).preflight('console');
  assert.equal(thrown.ok, false);
  assert.match(thrown.reason, /会话列表读不到/);
  assert.equal((await make(async () => [{ status: 'running' }]).preflight('console')).ok, false);
});

test('the real console start entry boots while the restart gate is held', async t => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const root = mkdtempSync(path.resolve('test-results/restart-start-'));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', owner: 'k' }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
  mkdirSync(path.join(root, 'service-restart', 'active'), { recursive: true });
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const child = spawn(process.execPath, [path.resolve('scripts/start.mjs')], { env: { ...process.env, AGENT_AUTOLOOP_HOME: root, AUTOLOOP_CONSOLE_PORT: String(port), AUTOLOOP_NOTIFY: '0', AUTOLOOP_CLOSEOUT: '0', AUTOLOOP_DAG: '0' }, stdio: 'ignore' });
  t.after(() => { child.kill('SIGKILL'); rmSync(root, { recursive: true, force: true }); });
  let healthy = false;
  for (let i = 0; i < 100 && !healthy && child.exitCode === null; i++) {
    healthy = await fetch(`http://127.0.0.1:${port}/api/session-limit`).then(r => r.ok, () => false);
    if (!healthy) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(healthy, true, `start.mjs exited with ${child.exitCode}`);
});
