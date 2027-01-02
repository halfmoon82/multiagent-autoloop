import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionManager, SchedulingSessionError } from '../src/scheduling-session.mjs';
import { HubSchedulingSessionAdapter } from '../src/hub-scheduling-session.mjs';
import { sessionLaunch } from '../src/platform-models.mjs';
import { listen, close } from './helpers.mjs';
import { fixtureProject } from './session-project-fixture.mjs';

const config = { hubUrl: 'http://127.0.0.1:1', ownerKey: 'server-secret', host: '127.0.0.1' };

test('createConsoleServer derives and creates the writable scripts dir from config.root', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'console-root-'));
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') });
  const url = await listen(server);
  try {
    assert.ok(existsSync(path.join(root, 'scripts')), 'AGENT_AUTOLOOP_HOME/scripts must be created for scheduling sessions');
  } finally { await close(server); }
});

test('createConsoleServer falls back to read-only when the scripts dir cannot be created', async () => {
  const fileRoot = path.join(mkdtempSync(path.join(tmpdir(), 'console-root-')), 'a-file');
  writeFileSync(fileRoot, 'x');
  const server = createConsoleServer({ ...config, root: fileRoot, rulesFile: path.join(path.dirname(fileRoot), 'rules.json') });
  const url = await listen(server);
  try {
    assert.ok(!existsSync(path.join(fileRoot, 'scripts')), 'uncreatable scripts dir must stay absent');
  } finally { await close(server); }
});
const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

test('disabled tier settings report the inactive session platform without starting Codex', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'inactive-session-api-'));
  const repo = path.join(root, 'project');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ agents: { workbuddy: { use: 'acp', command: ['workbuddy'], access: 'edit' } }, rules: [] }));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({ enabled: false, sessions: { normal: { platform: 'workbuddy' } } }));
  let spawned = false;
  const manager = new SchedulingSessionManager({ cwd: root, hubScheduling: false, spawnFn: () => { spawned = true; throw new Error('unexpected spawn'); }, sessionLaunch: (kind, platform, options) => sessionLaunch({ root, rulesFile }, kind, platform, options) });
  const server = createConsoleServer({ ...config, root, rulesFile, projectRoots: [root] }, manager);
  const url = await listen(server);
  t.after(async () => { await close(server); manager.dispose(); rmSync(root, { recursive: true, force: true }); });
  const response = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ kind: 'normal', project: repo, prompt: '检查项目' }) });
  assert.equal(response.status, 400);
  assert.match((await response.json()).error, /分档.*未开启.*workbuddy.*阻止回退 Codex/);
  assert.equal(spawned, false);
});

test('scheduling session API lists, starts and closes local ACP sessions', async () => {
  const calls = [];
  const manager = {
    async listArchived() { calls.push(['listArchived']); return []; },
    async list() { calls.push(['list']); return [{ id: 'one', sessionId: 'acp-1', agent: 'Codex ACP', cwd: '/workspace/control-plane', project: 'owner/demo', status: 'idle', statusText: '待命', prompt: '检查调度', createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z' }]; },
    async start({ prompt, project } = {}) {
      calls.push(['start', prompt, project]);
      if (!project) throw new SchedulingSessionError('请填写项目标识');
      return { id: 'two', sessionId: 'acp-2', agent: 'Codex ACP', cwd: '/workspace/control-plane', project, status: 'running', statusText: '运行中', prompt, createdAt: '2026-11-14T00:01:00Z', updatedAt: '2026-11-14T00:01:00Z' };
    },
    async send(id, text) {
      calls.push(['send', id, text]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      return { id: 'two', sessionId: 'acp-2', project: 'owner/demo', status: 'running', statusText: '运行中', messages: [{ role: 'user', text, at: '2026-11-14T00:02:00Z' }], liveText: '', busy: true };
    },
    async removeQueued(id, itemId) {
      calls.push(['removeQueued', id, itemId]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      if (itemId !== 'q1') throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
      return { id: 'two', status: 'running', statusText: '运行中', queued: [], queuedCount: 0 };
    },
    async steerQueued(id, itemId) {
      calls.push(['steerQueued', id, itemId]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      if (itemId !== 'q1') throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
      return { id: 'two', status: 'running', statusText: '运行中', queued: [], queuedCount: 0 };
    },
    async updateQueued(id, itemId, text) {
      calls.push(['updateQueued', id, itemId, text]);
      if (id !== 'two' || itemId !== 'q1') throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
      return { id: 'two', status: 'running', queued: [{ id: 'q1', text, at: 't' }], queuedCount: 1 };
    },
    async moveQueued(id, itemId, direction) {
      calls.push(['moveQueued', id, itemId, direction]);
      if (id !== 'two' || itemId !== 'q1') throw new SchedulingSessionError('队列消息不存在或已送达', { status: 404 });
      return { id: 'two', status: 'running', queued: [], queuedCount: 0 };
    },
    async clearQueued(id) {
      calls.push(['clearQueued', id]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      return { id: 'two', status: 'running', queued: [], queuedCount: 0 };
    },
    async listSessionArtifacts(id) {
      calls.push(['listSessionArtifacts', id]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      return [{ path: 'docs/report.md', name: 'report.md', size: 12, at: '2026-11-16T00:00:00Z' }];
    },
    async readSessionArtifact(id, relPath) {
      calls.push(['readSessionArtifact', id, relPath]);
      if (id !== 'two') throw new SchedulingSessionError('调度会话不存在', { status: 404 });
      if (relPath === '../../etc/passwd') throw new SchedulingSessionError('路径越界：只允许会话工作目录内的相对路径', { status: 400 });
      if (relPath !== 'docs/report.md') throw new SchedulingSessionError('产物文件不存在：' + relPath, { status: 404 });
      return { path: relPath, name: 'report.md', content: '# 报告\n内容' };
    },
    async close(id) { calls.push(['close', id]); return { id, status: 'closed', statusText: '已关闭' }; },
  };
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'api-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ ...config, projectRoots: [projectRoot], rulesFile }, manager);
  const url = await listen(server);
  try {
    const listResponse = await fetch(`${url}/api/scheduling-sessions`);
    assert.equal(listResponse.status, 200);
    assert.equal((await listResponse.json())[0].project, 'owner/demo');

    const missingMarker = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(missingMarker.status, 403);

    const noProject = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ prompt: '检查当前调度' }) });
    assert.equal(noProject.status, 400);

    const unknownProject = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ project: '/etc' }) });
    assert.equal(unknownProject.status, 400, 'projects outside the discovered repo list must be rejected');

    const started = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ prompt: '检查当前调度', project: repo }) });
    assert.equal(started.status, 201);
    const startedBody = await started.json();
    assert.equal(startedBody.sessionId, 'acp-2');
    assert.equal(startedBody.project, repo);
    assert.equal(calls[1].length, 3, 'server must no longer inject project/console docs into the session start');
    assert.doesNotMatch(calls[1][1], /事件链不变量/, 'console contract must not be inlined into the prompt');

    const messageMissingMarker = await fetch(`${url}/api/scheduling-sessions/two/messages`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '你好' }) });
    assert.equal(messageMissingMarker.status, 403);

    const missingSession = await fetch(`${url}/api/scheduling-sessions/none/messages`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '你好' }) });
    assert.equal(missingSession.status, 404);

    const sent = await fetch(`${url}/api/scheduling-sessions/two/messages`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '重点看卡片' }) });
    assert.equal(sent.status, 200);
    const sentBody = await sent.json();
    assert.equal(sentBody.busy, true);
    assert.equal(sentBody.messages.at(-1).text, '重点看卡片');

    const queueMissingMarker = await fetch(`${url}/api/scheduling-sessions/two/queue/q1`, { method: 'DELETE', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(queueMissingMarker.status, 403, 'queue removal must require the console request marker');

    const queueMissingItem = await fetch(`${url}/api/scheduling-sessions/two/queue/none`, { method: 'DELETE', headers: writeHeaders, body: '{}' });
    assert.equal(queueMissingItem.status, 404, 'unknown queue item must be 404');

    const removed = await fetch(`${url}/api/scheduling-sessions/two/queue/q1`, { method: 'DELETE', headers: writeHeaders, body: '{}' });
    assert.equal(removed.status, 200);
    assert.equal((await removed.json()).queuedCount, 0);

    const steerMissingMarker = await fetch(`${url}/api/scheduling-sessions/two/queue/q1/steer`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(steerMissingMarker.status, 403, 'steer in must require the console request marker');

    const steerMissingItem = await fetch(`${url}/api/scheduling-sessions/two/queue/none/steer`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(steerMissingItem.status, 404, 'steering an unknown queue item must be 404');

    const steered = await fetch(`${url}/api/scheduling-sessions/two/queue/q1/steer`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(steered.status, 200);
    assert.equal((await steered.json()).queuedCount, 0);

    const editMissingMarker = await fetch(`${url}/api/scheduling-sessions/two/queue/q1`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text: '改' }) });
    assert.equal(editMissingMarker.status, 403, 'queue edit must require the console request marker');
    const edited = await fetch(`${url}/api/scheduling-sessions/two/queue/q1`, { method: 'PUT', headers: writeHeaders, body: JSON.stringify({ text: '改后文本' }) });
    assert.equal(edited.status, 200);
    assert.equal((await edited.json()).queued[0].text, '改后文本');
    const editMissing = await fetch(`${url}/api/scheduling-sessions/two/queue/none`, { method: 'PUT', headers: writeHeaders, body: JSON.stringify({ text: 'x' }) });
    assert.equal(editMissing.status, 404, 'editing an unknown queue item must be 404');
    const moved = await fetch(`${url}/api/scheduling-sessions/two/queue/q1/move`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ direction: 'up' }) });
    assert.equal(moved.status, 200);
    const cleared = await fetch(`${url}/api/scheduling-sessions/two/queue/clear`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).queuedCount, 0);

    const artifactsMissing = await fetch(`${url}/api/scheduling-sessions/none/artifacts`);
    assert.equal(artifactsMissing.status, 404);
    const artifacts = await fetch(`${url}/api/scheduling-sessions/two/artifacts`);
    assert.equal(artifacts.status, 200);
    assert.equal((await artifacts.json()).files[0].path, 'docs/report.md');
    const fileTraversal = await fetch(`${url}/api/scheduling-sessions/two/file?path=..%2F..%2Fetc%2Fpasswd`);
    assert.equal(fileTraversal.status, 400, 'artifact file reads must reject traversal');
    const fileMissing = await fetch(`${url}/api/scheduling-sessions/two/file?path=missing.md`);
    assert.equal(fileMissing.status, 404);
    const fileOk = await fetch(`${url}/api/scheduling-sessions/two/file?path=${encodeURIComponent('docs/report.md')}`);
    assert.equal(fileOk.status, 200);
    assert.match((await fileOk.json()).content, /# 报告/);

    const deleteRuleRun = await fetch(`${url}/api/rules/%E6%81%A2%E5%A4%8D%E6%B5%8B%E8%AF%95/run`, { method: 'DELETE', headers: writeHeaders, body: '{}' });
    assert.equal(deleteRuleRun.status, 404, 'DELETE must not reach action routes that only accept POST');
    const deleteCardAnswer = await fetch(`${url}/api/cards/9/answer`, { method: 'DELETE', headers: writeHeaders, body: '{}' });
    assert.equal(deleteCardAnswer.status, 404, 'DELETE must not reach card routes that only accept POST');

    const putClose = await fetch(`${url}/api/scheduling-sessions/two/close`, { method: 'PUT', headers: writeHeaders, body: '{}' });
    assert.equal(putClose.status, 404, 'session routes must only accept POST');

    const closed = await fetch(`${url}/api/scheduling-sessions/two/close`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(closed.status, 200);
    assert.equal((await closed.json()).status, 'closed');
    assert.deepEqual(calls.map(call => call[0]), ['list', 'start', 'send', 'send', 'removeQueued', 'removeQueued', 'steerQueued', 'steerQueued', 'updateQueued', 'updateQueued', 'moveQueued', 'clearQueued', 'listSessionArtifacts', 'listSessionArtifacts', 'readSessionArtifact', 'readSessionArtifact', 'readSessionArtifact', 'close']);
    assert.deepEqual(calls[14], ['readSessionArtifact', 'two', '../../etc/passwd']);
    assert.deepEqual(calls[15], ['readSessionArtifact', 'two', 'missing.md']);
    assert.deepEqual(calls[8], ['updateQueued', 'two', 'q1', '改后文本']);
    assert.deepEqual(calls[9], ['updateQueued', 'two', 'none', 'x']);
    assert.deepEqual(calls[10], ['moveQueued', 'two', 'q1', 'up']);
    assert.deepEqual(calls[11], ['clearQueued', 'two']);
    assert.equal(calls[1][1], '检查当前调度');
    assert.equal(calls[1][2], repo);
    assert.equal(calls[2][1], 'none');
    assert.equal(calls[3][1], 'two');
    assert.equal(calls[3][2], '重点看卡片');
    assert.equal(calls[4][1], 'two');
  } finally { await close(server); }
});

test('session archives list and continue route through the manager with validation', async () => {
  const calls = [];
  const repo = path.join(mkdtempSync(path.join(tmpdir(), 'archive-repo-')), 'demo'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(path.dirname(repo), 'rules.json'), JSON.stringify({ agents: {}, sources: {}, rules: [] }));
  const archiveId = 'deadbeef-0000-0000-0000-000000000001';
  const manager = {
    async listArchived() { calls.push(['listArchived']); return [{ id: archiveId, project: repo, agent: 'Codex ACP', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:05:00Z', closedAt: null, endStatus: 'interrupted', continuedFrom: null, prompt: '旧会话' }]; },
    async continueSession(id) { calls.push(['continue', id]); return { id: 'new-session', project: repo, status: 'running' }; },
    async list() { return []; },
  };
  const server = createConsoleServer({ ...config, projectRoots: [repo], rulesFile: path.join(repo, '..', 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const listResponse = await fetch(`${url}/api/session-archives`);
    assert.equal(listResponse.status, 200);
    assert.equal((await listResponse.json()).sessions.length, 1);

    const missing = await fetch(`${url}/api/scheduling-sessions/99999999-9999-9999-9999-999999999999/continue`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(missing.status, 404);

    const resumed = await fetch(`${url}/api/scheduling-sessions/${archiveId}/continue`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(resumed.status, 201);
    assert.equal((await resumed.json()).id, 'new-session');
    assert.deepEqual(calls.at(-1), ['continue', archiveId]);
  } finally { await close(server); }
});

// #89：真实 HTTP 路径创建 scheduling 会话时，事件只含中台白名单字段；假 Hub 像真实中台一样拒绝未知字段。
test('#89 creating a scheduling session posts a whitelist-only event to a strict Hub and returns 201', async () => {
  const { createServer } = await import('node:http');
  const EVENT_FIELDS = ['id', 'type', 'subject', 'summary', 'detail', 'link'];
  const seen = [];
  const strictHub = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      if (req.method === 'POST' && req.url === '/v1/events') {
        const event = JSON.parse(raw || '{}');
        seen.push(event);
        const unknown = Object.keys(event).filter(key => !EVENT_FIELDS.includes(key));
        if (unknown.length) { res.statusCode = 400; return res.end(JSON.stringify({ error: `不认识的字段：${unknown.join(', ')}` })); }
        return res.end(JSON.stringify({ id: event.id, runId: 'run-strict', state: 'running' }));
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(resolve => strictHub.listen(0, '127.0.0.1', resolve));
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'strict-hub-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({
    hubUrl: `http://127.0.0.1:${strictHub.address().port}`, sourceKey: 'source-key', ownerKey: 'owner-key',
    host: '127.0.0.1', root: projectRoot, rulesFile, projectRoots: [projectRoot],
  });
  const url = await listen(server);
  try {
    const response = await fetch(`${url}/api/scheduling-sessions`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '按规则推进调度' }),
    });
    assert.equal(response.status, 201, 'strict Hub accepts a whitelist-only scheduling event');
    const body = await response.json();
    assert.equal(seen.length, 1);
    assert.deepEqual(Object.keys(seen[0]).sort(), ['detail', 'id', 'subject', 'summary', 'type']);
    assert.equal(seen[0].subject, `scheduling:${body.sessionId}`, 'subject 规则不变');
    assert.equal(seen[0].id, `console:${body.sessionId}:turn:1`, 'event.id 幂等键不变');
    assert.equal(seen[0].type, 'scheduling.message');
    const detail = JSON.parse(seen[0].detail);
    assert.equal(detail.project, repo, 'project 进入 worker 可解析的 detail');
    // 首轮文本 = 调度提示词（含资料文件提示，可能被截断）；用户原句在提示词尾部或在被截掉的附加说明里——
    // 不逐字断言用户输入，断言 detail 形态 + 3950 预算 + 提示存在。
    assert.ok(Buffer.byteLength(detail.text, 'utf8') <= 3950, 'detail.text 必须在 Hub 4000 预算内');
    assert.match(detail.text, /本轮完整资料|按规则推进调度/, '首轮文本要么含资料提示，要么原文完整');
  } finally { await close(server); await new Promise(resolve => strictHub.close(resolve)); }
});

// #100：真实 HTTP 轮询路径上，活跃 Hub 会话状态随中台 run.state 自动刷新。
test('#100 GET /api/scheduling-sessions auto-refreshes an active Hub session through polling', async () => {
  const states = ['claimed', 'done'];
  let index = 0;
  const hubClient = {
    async postEvent() { return { event: 7267, duplicate: false, routed: true, paused: false }; },
    async readEvent(hubConfig, eventId) {
      const state = states[Math.min(index, states.length - 1)];
      index += 1;
      return { event: eventId, routed: true, paused: false, runs: [{ run: 6663, state }] };
    },
    async cancelRun() { return { ok: true }; },
  };
  const manager = new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js',
    spawnFn: () => { throw new Error('Hub scheduling sessions must not spawn a private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({
      hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', sourceKey: 's' },
      hubClient,
    }),
    hubReconcileMs: 20,
  });
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'refresh-api-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ ...config, root: projectRoot, rulesFile, projectRoots: [projectRoot] }, manager);
  const base = await listen(server);
  try {
    const created = await fetch(`${base}/api/scheduling-sessions`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '按规则推进调度' }),
    });
    assert.equal(created.status, 201);
    assert.equal((await created.json()).status, 'running', 'claimed 映射为运行中，而不是待复核');

    // 中台转 done 后，仅靠前端周期性 GET 轮询，视图自动跟上 idle。
    const deadline = Date.now() + 1000;
    let listed;
    do {
      listed = (await (await fetch(`${base}/api/scheduling-sessions`)).json())[0];
      if (listed.status === 'idle') break;
      await new Promise(resolve => setTimeout(resolve, 10));
    } while (Date.now() < deadline);
    assert.equal(listed.status, 'idle', 'polling must pick up the terminal state automatically');
    assert.equal(listed.hubRunId, 6663);
  } finally { await close(server); manager.dispose(); }
});

// #102：真实 HTTP 路径上，close 后重启不再复活、不堵新建，且历史折叠区可见。
test('#102 after close and restart the console does not resurrect a Hub session or block a new one for the same project', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'close-persist-api-'));
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'close-api-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const hubClient = {
    async postEvent() { return { event: 7300, duplicate: false, routed: true, paused: false }; },
    async readEvent(hubConfig, eventId) { return { event: eventId, routed: true, paused: false, runs: [{ run: 6700, state: 'claimed' }] }; },
    async cancelRun() { return { ok: true }; },
  };
  const makeManager = () => new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js',
    spawnFn: () => { throw new Error('Hub scheduling sessions must not spawn a private ACP'); },
    hubScheduling: new HubSchedulingSessionAdapter({
      hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', sourceKey: 's' },
      hubClient,
    }),
    archiveRoot: home,
  });
  const serverOptions = { ...config, root: home, rulesFile, projectRoots: [projectRoot] };
  let closedId;

  const firstManager = makeManager();
  const firstServer = createConsoleServer(serverOptions, firstManager);
  const firstUrl = await listen(firstServer);
  try {
    const created = await fetch(`${firstUrl}/api/scheduling-sessions`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '将被关闭' }),
    });
    assert.equal(created.status, 201);
    closedId = (await created.json()).id;
    const closed = await fetch(`${firstUrl}/api/scheduling-sessions/${closedId}/close`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(closed.status, 200, 'close via HTTP must succeed');
  } finally { await close(firstServer); }

  // 重启：新 manager + 新 server，先 restore。
  const secondManager = makeManager();
  await secondManager.restoreFromHub();
  const secondServer = createConsoleServer(serverOptions, secondManager);
  const secondUrl = await listen(secondServer);
  try {
    const active = await (await fetch(`${secondUrl}/api/scheduling-sessions`)).json();
    assert.equal(active.length, 0, 'a closed session must not reappear in the active list after restart');
    const archive = await (await fetch(`${secondUrl}/api/session-archives`)).json();
    assert.ok(archive.sessions.some(item => item.id === closedId), 'the closed session must be visible in the history area');
    const recreated = await fetch(`${secondUrl}/api/scheduling-sessions`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '重启后新建' }),
    });
    assert.equal(recreated.status, 201, 'a closed session must not block a new one for the same project');
  } finally { await close(secondServer); secondManager.dispose(); }
});

// 新建会话被拒时界面要能给出「继续旧会话 / 关闭旧会话并新建」：重复创建返回 409 + 已有会话标识。
test('creating a duplicate session for the same project and kind returns 409 with the existing session id', async () => {
  const hubClient = {
    async postEvent() { return { event: 7400, duplicate: false, routed: true, paused: false }; },
    async readEvent(hubConfig, eventId) { return { event: eventId, runs: [{ run: 6700, rule: '调度会话执行', state: 'claimed', summary: '' }] }; },
    async cancelRun() { return { ok: true }; },
  };
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'dup-projects-'));
  const repo = path.join(projectRoot, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, 'AGENTS.md'), '# demo');
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const manager = new SchedulingSessionManager({
    cwd: '/x', adapterPath: '/a.js', spawnFn: () => { throw new Error('no spawn'); }, archiveRoot: projectRoot,
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'o', sourceKey: 's' }, hubClient }),
  });
  const server = createConsoleServer({ ...config, root: projectRoot, rulesFile, projectRoots: [projectRoot] }, manager);
  const url = await listen(server);
  try {
    const first = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '第一个' }) });
    assert.equal(first.status, 201);
    const created = await first.json();
    const second = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '第二个' }) });
    assert.equal(second.status, 409);
    const body = await second.json();
    assert.match(body.error, /已有进行中的调度会话/);
    assert.deepEqual(body.conflict, { sessionId: created.id, kind: 'scheduling', project: repo });
    // 其它原因的拒绝（这里是项目不在发现列表）不带 conflict 字段，界面按普通错误显示。
    const other = await fetch(`${url}/api/scheduling-sessions`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ kind: 'scheduling', project: '/not/discovered', prompt: 'x' }) });
    assert.equal((await other.json()).conflict, undefined, '非冲突错误不带 conflict 字段');
  } finally { await close(server); manager.dispose?.(); }
});

test('approve-plan API releases a design session for plan persistence', async () => {
  const calls = [];
  const manager = {
    async approvePlan(id) {
      calls.push(['approvePlan', id]);
      if (id !== 'design-1') throw new SchedulingSessionError('只有设计会话需要放行落盘', { status: 400 });
      return { id, kind: 'design', planApproved: true, status: 'idle', statusText: '待命' };
    },
  };
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'api-approve-'));
  const server = createConsoleServer({ ...config, projectRoots: [projectRoot], rulesFile: path.join(projectRoot, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const ok = await fetch(`${url}/api/scheduling-sessions/design-1/approve-plan`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).planApproved, true);
    assert.deepEqual(calls, [['approvePlan', 'design-1']]);

    const rejected = await fetch(`${url}/api/scheduling-sessions/other/approve-plan`, { method: 'POST', headers: writeHeaders, body: '{}' });
    assert.equal(rejected.status, 400);

    const missingMarker = await fetch(`${url}/api/scheduling-sessions/design-1/approve-plan`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(missingMarker.status, 403);
  } finally { await close(server); }
});

test('audit-opt-5: /api/session-archives returns slim summaries (>=85% smaller) and loads single transcript on demand with device auth, UUID check and archive scope', async () => {
  const { createHook } = await import('node:async_hooks');
  const { SessionArchive, CONTINUATION_TURNS, mobileRestoreContext } = await import('../src/session-archive.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { createDeviceView, DEVICE_VIEW } = await import('../desktop/src/device-view.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'archive-split-'));
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(repo, 'AGENTS.md'), '# demo');
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));

  const archive = new SessionArchive(root);
  const archivedIds = [];
  for (let i = 0; i < 12; i += 1) {
    const id = `${String(i + 1).padStart(8, '0')}-1111-4111-8111-000000000000`;
    archivedIds.push(id);
    await archive.save({
      id,
      kind: i % 2 === 0 ? 'design' : 'scheduling',
      project: repo,
      prompt: `第 ${i + 1} 个归档任务首轮说明`,
      taskTitle: `归档标题 ${i + 1}`,
      taskTitleLocked: true,
      messages: Array.from({ length: 30 }, (_, turn) => ({
        role: turn % 2 === 0 ? 'user' : 'agent',
        text: `第 ${i + 1} 会话第 ${turn + 1} 轮详细输出 `.padEnd(600, '甲'),
        at: '2026-12-13T01:00:00.000Z',
      })),
      createdAt: '2026-12-13T00:00:00.000Z',
      updatedAt: `2026-12-13T02:${String(i).padStart(2, '0')}:00.000Z`,
      closedAt: '2026-12-13T03:00:00.000Z',
      endStatus: 'closed',
    });
  }

  const hubClient = {
    async postEvent() { return { event: 9100, duplicate: false, routed: true, paused: false }; },
    async readEvent(hubConfig, eventId) { return { event: eventId, runs: [{ run: 9200, rule: '调度', state: 'claimed', summary: '' }] }; },
    async cancelRun() { return { ok: true }; },
  };
  const manager = new SchedulingSessionManager({
    cwd: '/x',
    adapterPath: '/a.js',
    spawnFn: () => { throw new Error('no spawn'); },
    archiveRoot: root,
    hubScheduling: new HubSchedulingSessionAdapter({ hubConfig: { hubUrl: 'http://127.0.0.1:9', ownerKey: 'o', sourceKey: 's' }, hubClient }),
  });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Phone', platform: 'Android' });
  const server = createConsoleServer({ ...config, root, rulesFile, projectRoots: [root], deviceAuth }, manager);
  const url = await listen(server);
  try {
    // 创建一个仍在内存活跃的会话（会写穿 console-sessions/<activeId>.json，但不属于已归档范围）
    const createdRes = await fetch(`${url}/api/scheduling-sessions`, {
      method: 'POST',
      headers: writeHeaders,
      body: JSON.stringify({ kind: 'scheduling', project: repo, prompt: '在途活跃会话' }),
    });
    assert.equal(createdRes.status, 201);
    const activeSession = await createdRes.json();
    assert.ok(existsSync(path.join(root, 'console-sessions', `${activeSession.id}.json`)), 'active session writes through to disk');

    // 旧客户端兼容（已安装旧 Mac 桌面端与旧 APK 不传 summary=1 / x-archive-summary）：默认仍返回完整 messages
    const legacyWebRes = await fetch(`${url}/api/session-archives`);
    assert.equal(legacyWebRes.status, 200);
    const fullRaw = Buffer.from(await legacyWebRes.arrayBuffer());
    const legacyWebJson = JSON.parse(fullRaw.toString('utf8'));
    assert.equal(legacyWebJson.sessions.length, 12);
    for (const item of legacyWebJson.sessions) {
      assert.equal(Array.isArray(item.messages), true, 'legacy default archive list must keep messages array');
      assert.equal(item.messages.length, 30);
    }

    const slimRes = await fetch(`${url}/api/session-archives?summary=1`);
    assert.equal(slimRes.status, 200);
    assert.notEqual(slimRes.headers.get('etag'), legacyWebRes.headers.get('etag'), 'slim and full archive lists must not share ETag');
    const slimRaw = Buffer.from(await slimRes.arrayBuffer());
    const slimJson = JSON.parse(slimRaw.toString('utf8'));
    assert.equal(slimJson.sessions.length, 12);
    assert.equal(slimJson.sessions.some(item => item.id === activeSession.id), false, 'active session excluded from archive list');
    for (const item of slimJson.sessions) {
      assert.equal(item.messages, undefined, 'opt-in summary list must omit full messages');
      assert.equal(item.transcriptCount, 30);
      assert.ok(item.searchSummary?.title && item.searchSummary?.summary, 'summary list keeps searchSummary');
      assert.equal(mobileRestoreContext(item).injectedTurns, CONTINUATION_TURNS, 'slim summary preserves restore injectedTurns');
    }

    const reduction = 1 - slimRaw.byteLength / fullRaw.byteLength;
    assert.ok(reduction >= 0.85, `expected >=85% payload reduction, got ${(reduction * 100).toFixed(1)}% (${fullRaw.byteLength} -> ${slimRaw.byteLength})`);

    // 移动端与 Mac 桌面端：旧客户端不带标记保底拿到完整 messages；新版显式带 x-archive-summary: 1 或 ?summary=1 拿到精简摘要
    const mobileHeaders = { 'x-device-token': bound.deviceToken, 'x-forwarded-proto': 'https' };
    const legacyMobileRes = await fetch(`${url}/api/mobile/api/session-archives`, { headers: mobileHeaders });
    assert.equal(legacyMobileRes.status, 200);
    const legacyMobileList = await legacyMobileRes.json();
    assert.equal(legacyMobileList.sessions.length, 12);
    assert.equal(legacyMobileList.sessions[0].messages?.length, 30, 'older APK without opt-in header keeps full messages');

    const mobileSlimHeaderRes = await fetch(`${url}/api/mobile/api/session-archives`, {
      headers: { ...mobileHeaders, 'x-archive-summary': '1' },
    });
    assert.equal(mobileSlimHeaderRes.status, 200);
    const mobileList = await mobileSlimHeaderRes.json();
    assert.equal(mobileList.sessions.length, 12);
    assert.equal(mobileList.sessions[0].messages, undefined);
    assert.equal(mobileList.sessions[0].transcriptCount, 30);

    const mobileSlimQueryRes = await fetch(`${url}/api/mobile/api/session-archives?summary=1`, { headers: mobileHeaders });
    assert.equal(mobileSlimQueryRes.status, 200);
    assert.equal((await mobileSlimQueryRes.json()).sessions[0].messages, undefined);

    // 按需读取单条完整转录：异步读盘不阻塞事件循环，网页 REST、网页查询参数、Mac Desktop 桥接、移动端 REST 全部可达且带 ETag
    const targetId = archivedIds[0];
    let asyncReads = 0;
    const hook = createHook({ init(_id, type) { if (type === 'FSREQPROMISE') asyncReads += 1; } }).enable();
    let webDetailRes;
    try { webDetailRes = await fetch(`${url}/api/session-archives/${targetId}`); }
    finally { hook.disable(); }
    assert.ok(asyncReads > 0, 'on-demand archive transcript read must use async fs');
    assert.equal(webDetailRes.status, 200);
    const detailEtag = webDetailRes.headers.get('etag');
    assert.ok(detailEtag);
    const webDetail = await webDetailRes.json();
    assert.equal(webDetail.session.id, targetId);
    assert.equal(webDetail.session.messages.length, 30);
    assert.equal(webDetail.session.transcriptCount, 30);

    const webDetail304 = await fetch(`${url}/api/session-archives/${targetId}`, { headers: { 'if-none-match': detailEtag } });
    assert.equal(webDetail304.status, 304);

    const queryDetailRes = await fetch(`${url}/api/session-archives?id=${encodeURIComponent(targetId)}`);
    assert.equal(queryDetailRes.status, 200);
    assert.equal((await queryDetailRes.json()).session.messages.length, 30);

    // Mac Desktop device-view 兼容：/api/session-archives?id=<uuid> 经 /api/mobile/api/session-archives?id=<uuid> 透传
    const desktopHandler = createDeviceView({
      bindingStore: {
        getConsole: () => ({ id: 'c1', origin: url }),
        getDeviceToken: () => bound.deviceToken,
      },
      consoleId: 'c1',
      canAccess: () => true,
      fetchImpl: (target, init = {}) => fetch(target, { ...init, headers: { ...(init.headers || {}), 'x-forwarded-proto': 'https' } }),
    });
    const legacyDesktopListRes = await desktopHandler(new Request(`${DEVICE_VIEW}api/session-archives`));
    assert.equal(legacyDesktopListRes.status, 200);
    assert.equal((await legacyDesktopListRes.json()).sessions[0].messages?.length, 30, 'older bundled Mac desktop app without ?summary=1 keeps messages');

    const slimDesktopListRes = await desktopHandler(new Request(`${DEVICE_VIEW}api/session-archives?summary=1`));
    assert.equal(slimDesktopListRes.status, 200);
    const slimDesktopItem = (await slimDesktopListRes.json()).sessions[0];
    assert.equal(slimDesktopItem.messages, undefined, 'new Mac desktop app with ?summary=1 receives slim summaries');
    assert.equal(slimDesktopItem.transcriptCount, 30);

    const desktopDetailRes = await desktopHandler(new Request(`${DEVICE_VIEW}api/session-archives?id=${encodeURIComponent(targetId)}`));
    assert.equal(desktopDetailRes.status, 200);
    assert.equal((await desktopDetailRes.json()).session.messages.length, 30);

    const mobileDetailRes = await fetch(`${url}/api/mobile/api/session-archives/${targetId}`, { headers: mobileHeaders });
    assert.equal(mobileDetailRes.status, 200);
    assert.equal((await mobileDetailRes.json()).session.messages.length, 30);

    // 设备鉴权：未带或伪造设备令牌一律 401
    const unauthDetail = await fetch(`${url}/api/mobile/api/session-archives/${targetId}`, { headers: { 'x-forwarded-proto': 'https' } });
    assert.equal(unauthDetail.status, 401);
    const badTokenDetail = await fetch(`${url}/api/mobile/api/session-archives/${targetId}`, { headers: { 'x-device-token': 'bad', 'x-forwarded-proto': 'https' } });
    assert.equal(badTokenDetail.status, 401);

    // UUID 校验：非 UUID / 路径穿越一律 404
    for (const invalid of ['not-a-uuid', '..%2Frules.json', 'sess-1']) {
      assert.equal((await fetch(`${url}/api/session-archives/${invalid}`)).status, 404);
      assert.equal((await fetch(`${url}/api/session-archives?id=${invalid}`)).status, 404);
      assert.equal((await fetch(`${url}/api/mobile/api/session-archives/${invalid}`, { headers: mobileHeaders })).status, 404);
    }
    assert.equal((await fetch(`${url}/api/session-archives?id=`)).status, 404);

    // 归档范围：仍在内存活跃的会话虽已写穿磁盘，按归档详情读取必须返回 404
    assert.equal((await fetch(`${url}/api/session-archives/${activeSession.id}`)).status, 404);
    assert.equal((await fetch(`${url}/api/mobile/api/session-archives/${activeSession.id}`, { headers: mobileHeaders })).status, 404);

    // 不存在的合法 UUID 返回 404；单文件损坏时按需详情返回 400 且不影响其余归档
    assert.equal((await fetch(`${url}/api/session-archives/99999999-9999-4999-8999-999999999999`)).status, 404);
    const corruptId = '88888888-8888-4888-8888-888888888888';
    writeFileSync(path.join(root, 'console-sessions', `${corruptId}.json`), '{broken-json');
    assert.equal((await fetch(`${url}/api/session-archives/${corruptId}`)).status, 400);
    assert.equal((await fetch(`${url}/api/session-archives/${targetId}`)).status, 200);

    // 网页轮询入口显式携带 ?summary=1，避免退化回全量转录轮询
    const appSource = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
    assert.match(appSource, /\/api\/session-archives\?summary=1/);
  } finally {
    await close(server);
    manager.dispose?.();
  }
});

test('audit-opt-5: web archived views render transcriptCount from summaries and safe fallback before/failed transcript load', async t => {
  const saved = { document: globalThis.document, Option: globalThis.Option };
  t.after(() => { globalThis.document = saved.document; globalThis.Option = saved.Option; });
  const makeNode = tag => ({
    tag, className: '', textContent: '', dataset: {}, children: [], attrs: {},
    append(...items) { this.children.push(...items); }, prepend(...items) { this.children.unshift(...items); },
    appendChild(item) { this.children.push(item); return item; },
    setAttribute(key, value) { this.attrs[key] = value; }, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} },
  });
  globalThis.document = { createElement: makeNode, createTextNode: text => ({ textContent: String(text) }) };
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  const { renderArchivedEntries, renderArchivedSessions } = await import('../public/views.mjs');
  const textOf = node => (node.textContent || '') + (node.children || []).map(textOf).join('');

  const summaryOnly = {
    id: '00000001-1111-4111-8111-000000000000',
    kind: 'design',
    project: '/p/demo',
    agent: 'Codex ACP',
    transcriptCount: 14,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T01:00:00.000Z',
    endStatus: 'closed',
  };
  const [entryNode] = renderArchivedEntries([summaryOnly], [{ path: '/p/demo' }]);
  assert.match(textOf(entryNode), /14 条转录/);

  const [failedCard] = renderArchivedSessions([{ ...summaryOnly, transcriptError: '该存档文件已损坏' }], [{ path: '/p/demo' }]);
  assert.match(textOf(failedCard), /转录 14 条/);
  assert.match(textOf(failedCard), /该存档文件已损坏/);
});

test('Web 与移动端/Mac 并发创建同一设计会话时仅单次派生，重复请求返回 409 conflict 不重复创建', async () => {
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { fakeAcp } = await import('./fake-acp.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'api-concurrent-design-'));
  const repo = path.join(root, 'demo-design-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));

  const launchGate = Promise.withResolvers();
  let spawnCount = 0;
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: root,
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot: root,
    sessionLaunch: async () => {
      await launchGate.promise;
      return { use: 'acp', platform: 'antigravity', label: 'Antigravity', command: ['/fixed/agy', 'acp'] };
    },
    spawnFn: () => {
      spawnCount += 1;
      return fakeAcp().child;
    },
  });
  const origStart = manager.start.bind(manager);
  let startEntered = 0;
  manager.start = (...args) => {
    startEntered += 1;
    if (startEntered >= 2) queueMicrotask(() => launchGate.resolve());
    return origStart(...args);
  };
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac', platform: 'macOS' });
  const server = createConsoleServer({ ...config, root, rulesFile, projectRoots: [root], deviceAuth }, manager);
  const url = await listen(server);
  try {
    const payload = JSON.stringify({ kind: 'design', project: repo, prompt: '跨端并发防重验证' });
    const webReq = fetch(`${url}/api/scheduling-sessions`, {
      method: 'POST',
      headers: { ...writeHeaders, origin: url },
      body: payload,
    });
    const mobileReq = fetch(`${url}/api/mobile/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-request': '1',
        'x-device-token': bound.deviceToken,
        'x-forwarded-proto': 'https',
        'x-app-vpn-forward': '1',
      },
      body: payload,
    });
    const [webRes, mobileRes] = await Promise.all([webReq, mobileReq]);
    assert.deepEqual([webRes.status, mobileRes.status].sort((a, b) => a - b), [201, 409]);
    const winnerRes = webRes.status === 201 ? webRes : mobileRes;
    const loserRes = webRes.status === 201 ? mobileRes : webRes;
    const [winnerBody, loserBody] = await Promise.all([winnerRes.json(), loserRes.json()]);
    assert.match(loserBody.error || '', /已有进行中的设计会话/);
    assert.ok((loserBody.error || '').includes(winnerBody.id.slice(0, 8)), '409 冲突响应必须指明已创建的会话标识');
    if (loserRes === webRes) assert.equal(loserBody.conflict?.sessionId, winnerBody.id);
    assert.equal(spawnCount, 1, '不得重复派生第二个 ACP 进程');
    assert.equal(manager.list().length, 1);
  } finally {
    launchGate.resolve();
    await close(server);
    manager.dispose();
  }
});

test('服务等价认证环境下网页、Android、鸿蒙创建普通与设计会话：注入白名单凭据、核验模式护栏且拒绝重复创建', async () => {
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { fakeAcp } = await import('./fake-acp.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'api-multi-client-auth-'));
  const userHome = path.join(root, 'service-user-home');
  mkdirSync(path.join(userHome, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(path.join(userHome, '.gemini', 'antigravity-cli', '.env'), [
    'GEMINI_API_KEY="svc-gemini-key"',
    'AGY_LLM_GATEWAY_URL="https://gw-svc.example"',
    'AGY_LLM_GATEWAY_API_KEY="svc-gw-key"',
    'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS="1"',
    'EXTRA_SECRET_TOKEN="must-not-leak"',
  ].join('\n'), { mode: 0o600 });

  const envKeys = [
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_LLM_GATEWAY_URL', 'AGY_LLM_GATEWAY_API_KEY',
    'LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS', 'ANTIGRAVITY_AGENT', 'EXTRA_SECRET_TOKEN',
  ];
  const savedEnv = Object.fromEntries(envKeys.map(k => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];
  process.env.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS = '1';
  process.env.ANTIGRAVITY_AGENT = '1';

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const projectsRoot = path.join(root, 'projects');
  const makeRepo = name => {
    const dir = path.join(projectsRoot, name);
    mkdirSync(path.join(dir, '.git'), { recursive: true });
    return dir;
  };
  const repos = {
    web: makeRepo('web-repo'),
    android: makeRepo('android-repo'),
    harmony: makeRepo('harmony-repo'),
  };

  const spawns = [];
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: root,
    adapterPath: '/fixed/codex-acp.js',
    archiveRoot: root,
    userHome,
    sessionLaunch: async () => ({
      use: 'acp',
      platform: 'antigravity',
      label: 'Antigravity',
      command: ['/fixed/agy', 'acp'],
    }),
    spawnFn: (_cmd, _args, opts) => {
      if (!opts.env?.GEMINI_API_KEY || !opts.env?.AGY_LLM_GATEWAY_API_KEY) {
        const failing = fakeAcp({ promptError: 'Authentication required' });
        spawns.push({ env: { ...opts.env }, requests: failing.requests });
        return failing.child;
      }
      const fake = fakeAcp({ sessionId: `agy-${spawns.length + 1}` });
      spawns.push({ env: { ...opts.env }, requests: fake.requests });
      return fake.child;
    },
  });

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const androidBound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Pixel', platform: 'Android' });
  const harmonyBound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Pura X Max', platform: 'HarmonyOS' });
  const server = createConsoleServer({ ...config, root, rulesFile, projectRoots: [projectsRoot], deviceAuth }, manager);
  const url = await listen(server);

  const postSession = (clientKey, body) => {
    if (clientKey === 'web') {
      return fetch(`${url}/api/scheduling-sessions`, {
        method: 'POST',
        headers: { ...writeHeaders, origin: url },
        body: JSON.stringify(body),
      });
    }
    const token = clientKey === 'android' ? androidBound.deviceToken : harmonyBound.deviceToken;
    return fetch(`${url}/api/mobile/sessions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-request': '1',
        'x-device-token': token,
        'x-forwarded-proto': 'https',
        'x-app-vpn-forward': '1',
      },
      body: JSON.stringify(body),
    });
  };

  try {
    for (const clientKey of ['web', 'android', 'harmony']) {
      for (const [kind, expectedMode] of [['normal', 'default'], ['design', 'plan']]) {
        const beforeSpawns = spawns.length;
        const res = await postSession(clientKey, {
          kind,
          project: repos[clientKey],
          prompt: `${clientKey}-${kind} 会话创建验证`,
        });
        assert.equal(res.status, 201, `${clientKey} 创建 ${kind} 会话应返回 201`);
        const created = await res.json();
        assert.equal(created.kind, kind);
        if (kind === 'design') assert.equal(created.planApproved, false);
        assert.equal(spawns.length, beforeSpawns + 1);

        const lastSpawn = spawns[spawns.length - 1];
        assert.equal(lastSpawn.env.GEMINI_API_KEY, 'svc-gemini-key');
        assert.equal(lastSpawn.env.AGY_LLM_GATEWAY_API_KEY, 'svc-gw-key');
        assert.equal(lastSpawn.env.LOVBROWSER_ANTIGRAVITY_FULL_PERMISSIONS, undefined);
        assert.equal(lastSpawn.env.ANTIGRAVITY_AGENT, undefined);
        assert.equal(lastSpawn.env.EXTRA_SECRET_TOKEN, undefined);

        const steps = lastSpawn.requests.map(r => r.method === 'session/set_config_option' ? `config:${r.params.configId}=${r.params.value}` : r.method);
        const modeIdx = steps.indexOf(`config:mode=${expectedMode}`);
        const promptIdx = steps.indexOf('session/prompt');
        assert.ok(modeIdx > 0 && (promptIdx === -1 || modeIdx < promptIdx), `${clientKey} ${kind} 首轮提示前必须核实 mode=${expectedMode}: ${steps.join(' -> ')}`);

        // 同端同项目同类型重复点击/重试：必须 409 返回既有会话 conflict，不得重复派生进程
        const dupRes = await postSession(clientKey, {
          kind,
          project: repos[clientKey],
          prompt: `${clientKey}-${kind} 重复创建`,
        });
        assert.equal(dupRes.status, 409, `${clientKey} 重复创建 ${kind} 必须返回 409`);
        const dupBody = await dupRes.json();
        assert.match(dupBody.error || '', /已有进行中/);
        assert.ok((dupBody.error || '').includes(created.id.slice(0, 8)));
        if (clientKey === 'web') assert.equal(dupBody.conflict?.sessionId, created.id);
        assert.equal(spawns.length, beforeSpawns + 1, `${clientKey} 重复创建 ${kind} 不得新增 ACP 进程`);
      }
    }
    assert.equal(spawns.length, 6);
    assert.equal(manager.list().length, 6);
  } finally {
    await close(server);
    manager.dispose();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('PUT /api/scheduling-sessions/:id/mission：checkWrite 校验、部分更新勾选、GET 同步、400/404 与旁车持久化', async () => {
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { fixtureProject } = await import('./session-project-fixture.mjs');
  const { mkdtempSync: mkdtemp, rmSync } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-mission-'));
  const manager = new SchedulingSessionManager({
    archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => fakeAcp().child,
  });
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const started = await manager.start({ kind: 'normal', project: fixtureProject('api-mission-put'), prompt: '建立主线' });
    await new Promise(resolve => setTimeout(resolve, 50));
    const endpoint = `${url}/api/scheduling-sessions/${started.id}/mission`;

    const forbidden = await fetch(endpoint, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal(forbidden.status, 403, '无 x-console-request 头按 checkWrite 拒绝');

    const firstRes = await fetch(endpoint, { method: 'PUT', headers: writeHeaders, body: JSON.stringify({
      goal: '主线目标：修好登录', items: [{ id: 'a', text: '修后端' }, { id: 'b', text: '修前端', done: false }],
      authorizedScope: '允许提交 PR', ownerBoundary: '不部署', missionAutoContinue: { consecutiveCount: 99 }, extra: 1,
    }) });
    assert.equal(firstRes.status, 200);
    const firstBody = await firstRes.json();
    assert.equal(firstBody.mission.goal, '主线目标：修好登录');
    assert.equal(firstBody.mission.items.length, 2);
    assert.equal(Object.hasOwn(firstBody.mission, 'missionAutoContinue'), false);

    // 勾选语义：UI 发完整 items 更新 done，省略的 goal/范围/边界保留原值。
    const toggleRes = await fetch(endpoint, { method: 'PUT', headers: writeHeaders, body: JSON.stringify({
      items: [{ id: 'a', text: '修后端', done: true }, { id: 'b', text: '修前端', done: false }],
    }) });
    assert.equal(toggleRes.status, 200);
    const toggled = (await toggleRes.json()).mission;
    assert.equal(toggled.goal, '主线目标：修好登录');
    assert.equal(toggled.authorizedScope, '允许提交 PR');
    assert.equal(toggled.items[0].done, true);

    const getRes = await fetch(`${url}/api/scheduling-sessions?id=${encodeURIComponent(started.id)}`);
    assert.equal(getRes.status, 200);
    const listBody = await getRes.json();
    const listItems = Array.isArray(listBody) ? listBody : (listBody.sessions || []);
    const found = listItems.find(item => item.id === started.id);
    assert.ok(found, 'GET 公开会话包含刚创建的会话');
    assert.deepEqual(found.mission, toggled);

    const sidecar = JSON.parse(readFileSync(path.join(root, 'console-sessions', `${started.id}.mission.json`), 'utf8'));
    assert.equal(sidecar.mission.goal, '主线目标：修好登录');

    for (const bad of [{ goal: 'x'.repeat(501) }, { items: [{ text: '' }] }, { items: [{ text: 'ok', done: '1' }] }, { ownerBoundary: 7 }]) {
      const badRes = await fetch(endpoint, { method: 'PUT', headers: writeHeaders, body: JSON.stringify(bad) });
      assert.equal(badRes.status, 400, `非法 body 返回 400：${JSON.stringify(bad)}`);
    }
    const missing = await fetch(`${url}/api/scheduling-sessions/00000000-0000-4000-8000-000000000000/mission`, {
      method: 'PUT', headers: writeHeaders, body: JSON.stringify({ goal: 'x' }),
    });
    assert.equal(missing.status, 404, '未知会话返回 404');
  } finally {
    await close(server);
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

// ---- #1501：POST /api/scheduling-sessions/:id/mission/reconcile 服务端自动对账入口 ----

async function startReconcileSession(manager, name, prompt = '建立主线') {
  const { id } = await manager.start({ kind: 'normal', project: fixtureProject(name), prompt });
  for (let i = 0; i < 100; i += 1) {
    if (manager.list({ id })[0]?.status === 'idle') break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return id;
}

test('POST /api/scheduling-sessions/:id/mission/reconcile：MERGED 推进进度并回传 missionReconciliation', async () => {
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { mkdtempSync: mkdtemp, rmSync } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-mission-reconcile-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, spawnFn: () => fakeAcp().child });
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const id = await startReconcileSession(manager, 'api-mission-reconcile');
    await manager.updateMission(id, {
      goal: '发布主线',
      items: [{ id: 'a', text: '合并 #801' }, { id: 'b', text: '合并 #802' }, { id: 'c', text: '合并 #803' }, { id: 'd', text: '合并 #804', done: false }],
      prs: [
        { number: 801, repo: 'halfmoon82/app', state: 'OPEN' },
        { number: 802, repo: 'halfmoon82/app', state: 'MERGED' },
        { number: 803, repo: 'halfmoon82/app', state: 'OPEN' },
        { number: 804, repo: 'halfmoon82/app', state: 'OPEN' },
      ],
    });
    const res = await fetch(`${url}/api/scheduling-sessions/${id}/mission/reconcile`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ at: '2026-12-30T09:00:00.000Z', facts: [
        { number: 801, repo: 'halfmoon82/app', state: 'MERGED' },
        { number: 802, repo: 'halfmoon82/app', state: null, verified: false },
        { number: 803, repo: 'halfmoon82/app', state: 'CLOSED' },
        { number: 804, repo: 'halfmoon82/app', state: 'MERGED' },
      ] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.targetSessionId, id);
    assert.equal(body.applied, 3, 'MERGED×2 + CLOSED 均为可核验事实');
    assert.equal(body.unknown, 1, 'state:null + verified:false 记 unknown');
    assert.equal(body.skipped, 0);
    assert.equal(body.crossProject, false);

    // MERGED 推进匹配的自动子项；CLOSED 绝不当完成；unknown 不覆盖可信态；手工勾选保留。
    assert.deepEqual(body.mission.items.map(item => item.done), [true, false, false, false],
      '801 MERGED→完成；802 unknown 不动；803 CLOSED 不完成；804 手工勾选不被覆盖');
    assert.deepEqual(body.mission.prs.map(pr => pr.state), ['MERGED', 'MERGED', 'CLOSED', 'MERGED'],
      'unknown 必须保留 802 已有可信状态 MERGED');
    assert.equal(body.missionReconciliation.lastCheckedAt, '2026-12-30T09:00:00.000Z');
    assert.deepEqual(body.missionReconciliation.prs['halfmoon82/app#801'], { number: 801, repo: 'halfmoon82/app', state: 'MERGED', verified: true, checkedAt: '2026-12-30T09:00:00.000Z' });
    assert.equal(body.missionReconciliation.prs['halfmoon82/app#802'].state, 'UNKNOWN');
    assert.equal(body.missionReconciliation.prs['halfmoon82/app#802'].verified, false);
    assert.equal(body.missionReconciliation.prs['halfmoon82/app#803'].state, 'CLOSED');
    assert.equal(body.mission.items[3].done, false, '主人手工勾选的子项不得被自动对账改回完成');
  } finally {
    await close(server);
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/scheduling-sessions/:id/mission/reconcile：CLOSED 不得当作 MERGED 完成主线', async () => {
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { mkdtempSync: mkdtemp, rmSync } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-mission-closed-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, spawnFn: () => fakeAcp().child });
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const id = await startReconcileSession(manager, 'api-mission-closed');
    await manager.updateMission(id, { goal: '发布主线', items: [{ id: 'a', text: '合并 #810' }], prs: [{ number: 810, repo: 'halfmoon82/app', state: 'OPEN' }] });
    const res = await fetch(`${url}/api/scheduling-sessions/${id}/mission/reconcile`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ facts: [{ number: 810, repo: 'halfmoon82/app', state: 'CLOSED' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.mission.items[0].done, false, 'CLOSED 未合并绝不能标记完成');
    assert.equal(body.mission.prs[0].state, 'CLOSED');
    assert.equal(body.missionReconciliation.prs['halfmoon82/app#810'].state, 'CLOSED');
  } finally {
    await close(server);
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/scheduling-sessions/:id/mission/reconcile：跨项目 403、非法 facts 400、未知会话 404、缺头/坏 Origin 403', async () => {
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { mkdtempSync: mkdtemp, rmSync } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-mission-recon-guard-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, spawnFn: () => fakeAcp().child });
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const id = await startReconcileSession(manager, 'api-mission-recon-guard');
    await manager.updateMission(id, { goal: '发布主线', items: [{ id: 'a', text: '合并 #820' }], prs: [{ number: 820, repo: 'halfmoon82/app', state: 'OPEN' }] });
    const endpoint = `${url}/api/scheduling-sessions/${id}/mission/reconcile`;
    const facts = [{ number: 820, repo: 'halfmoon82/app', state: 'MERGED' }];
    const before = JSON.parse(JSON.stringify(manager.list({ id })[0].mission));

    const cross = await fetch(endpoint, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ facts, project: fixtureProject('api-mission-other-project') }) });
    assert.equal(cross.status, 403, '事实归属项目与会话不一致必须拒绝');
    assert.match((await cross.json()).error || '', /跨项目/);

    for (const bad of [{}, { facts: 'nope' }, { facts: {} }]) {
      const badRes = await fetch(endpoint, { method: 'POST', headers: writeHeaders, body: JSON.stringify(bad) });
      assert.equal(badRes.status, 400, `非法 facts 返回 400：${JSON.stringify(bad)}`);
    }

    const missing = await fetch(`${url}/api/scheduling-sessions/00000000-0000-4000-8000-000000000009/mission/reconcile`, {
      method: 'POST', headers: writeHeaders, body: JSON.stringify({ facts }),
    });
    assert.equal(missing.status, 404, '没有可承接对账的会话返回 404');

    const noMarker = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ facts }) });
    assert.equal(noMarker.status, 403, '缺 x-console-request 头按 checkWrite 拒绝');
    const badOrigin = await fetch(endpoint, { method: 'POST', headers: { ...writeHeaders, origin: 'http://evil.example' }, body: JSON.stringify({ facts }) });
    assert.equal(badOrigin.status, 403, '坏 Origin 按 checkWrite 拒绝');

    assert.deepEqual(manager.list({ id })[0].mission, before, '被拒绝的对账不得写入主线');
  } finally {
    await close(server);
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('POST /api/scheduling-sessions/:id/mission/reconcile：续跑后对账落到接手会话，旧会话旁车不被改写', async () => {
  const { fakeAcp } = await import('./fake-acp.mjs');
  const { mkdtempSync: mkdtemp, rmSync, readFileSync: read } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-mission-continue-'));
  const manager = new SchedulingSessionManager({ archiveRoot: root, hubScheduling: false, reviewDispatch: false, spawnFn: () => fakeAcp().child });
  const server = createConsoleServer({ ...config, root, rulesFile: path.join(root, 'rules.json') }, manager);
  const url = await listen(server);
  try {
    const id = await startReconcileSession(manager, 'api-mission-continue');
    await manager.updateMission(id, { goal: '发布主线', items: [{ id: 'a', text: '合并 #830' }], prs: [{ number: 830, repo: 'halfmoon82/app', state: 'OPEN' }] });
    await manager.close(id);
    const oldSidecarPath = path.join(root, 'console-sessions', `${id}.mission.json`);
    const sidecarBefore = JSON.parse(read(oldSidecarPath, 'utf8'));
    const continued = await manager.continueSession(id);
    const res = await fetch(`${url}/api/scheduling-sessions/${id}/mission/reconcile`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ facts: [{ number: 830, repo: 'halfmoon82/app', state: 'MERGED' }] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.targetSessionId, continued.id, '对账必须落到当前接手会话');
    assert.equal(body.mission.items[0].done, true);
    assert.equal(body.missionReconciliation.prs['halfmoon82/app#830'].state, 'MERGED');
    const sidecarAfter = JSON.parse(read(oldSidecarPath, 'utf8'));
    assert.equal(sidecarBefore.mission.items[0].done, false);
    assert.equal(sidecarAfter.mission.items[0].done, false, '旧会话旁车不得被续跑对账改写');
  } finally {
    await close(server);
    manager.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test('#1501 接线：reconcilePrFacts 按 session / 仅同项目自动对账，绝不跨项目覆盖', async () => {
  const { createPrFactsReconciler } = await import('../src/server.mjs');
  const projectA = path.join(tmpdir(), 'recon-wiring-a-never-exists');
  const projectB = path.join(tmpdir(), 'recon-wiring-b-never-exists');
  const calls = [];
  const sessions = {
    reconcileMissionPrFacts(id, facts, options) { calls.push({ id, facts, options }); return { targetSessionId: id }; },
    list() { return [{ id: 's1', project: projectA }, { id: 's2', project: projectB }]; },
  };
  let resolved = null;
  const reconcile = createPrFactsReconciler(() => resolved);

  // 管理器稍后才装配：闭包必须延迟取用，构造前调用不得抛错。
  reconcile({ number: 1, repo: 'o/r', state: 'MERGED', project: projectA });
  assert.deepEqual(calls, [], '管理器未就绪时对账静默跳过');
  resolved = sessions;

  reconcile({ session: 's9', project: projectA, number: 7, repo: 'o/r', state: 'MERGED' });
  assert.deepEqual(calls.at(-1), { id: 's9', facts: [{ session: 's9', project: projectA, number: 7, repo: 'o/r', state: 'MERGED' }], options: { project: projectA } },
    '带 session 的事实只落那一条会话');

  // 虚拟/已删目录：realpathSync 抛 ENOENT 时退回字面比对，仍须完成对账（否则整轮被 catch 吞掉即漏对账）。
  calls.length = 0;
  reconcile({ number: 8, repo: 'o/r', state: 'MERGED', project: projectA });
  assert.deepEqual(calls.map(call => call.id), ['s1'], '仅同项目会话被对账，且不存在的目录不得导致漏对账');
  assert.equal(calls[0].options.project, projectA);

  calls.length = 0;
  reconcile({ number: 9, repo: 'o/r', state: 'MERGED', project: projectB });
  assert.deepEqual(calls.map(call => call.id), ['s2'], '跨项目事实只落另一项目会话，绝不越界覆盖');

  calls.length = 0;
  reconcile({ number: 10, repo: 'o/r', state: 'MERGED' });
  reconcile(null);
  reconcile('not-an-object');
  reconcile({ number: 11, repo: 'o/r', state: 'MERGED', project: path.join(tmpdir(), 'recon-wiring-c-never-exists') });
  assert.deepEqual(calls, [], '无 session/project 或归属项目无会话时不写任何主线');
});

test('会话宿主进程 spawn 失败（error 事件）不击落控制台，按建会话失败收尾', async () => {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  const { mkdtempSync: mkdtemp, rmSync } = await import('node:fs');
  const root = mkdtemp(path.join(tmpdir(), 'api-spawn-error-'));
  let spawned = null;
  let listenerAtEmit = 0;
  const manager = new SchedulingSessionManager({
    archiveRoot: root, hubScheduling: false, reviewDispatch: false,
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
      child.pid = 4242; child.exitCode = null; child.kill = () => {};
      spawned = child;
      // 模拟真实 spawn 失败（ENOENT/EACCES）：子进程异步发 'error' 并销毁输入流。
      queueMicrotask(() => {
        listenerAtEmit = child.listenerCount('error');
        child.emit('error', Object.assign(new Error('spawn /no/such ENOENT'), { code: 'ENOENT' }));
        child.stdin.destroy(); child.stdout.end(); child.stderr.end();
      });
      return child;
    },
  });
  try {
    await assert.rejects(
      () => manager.start({ kind: 'normal', project: fixtureProject('api-spawn-error'), prompt: '能建起来吗' }),
      error => error instanceof SchedulingSessionError && error.status === 502,
    );
    assert.ok(spawned, '确实走到 spawn');
    assert.ok(listenerAtEmit >= 1, 'child 必须有 error 监听，否则未捕获 error 事件会击落整个控制台进程');
  } finally { manager.dispose(); rmSync(root, { recursive: true, force: true }); }
});
