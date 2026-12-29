// mobile-write-api 节点契约测试：移动端写路由与网页控制台复用同一服务函数。
// 覆盖卡片回答/授权、会话恢复/下载、规则 run/pause/resume 的绑定设备成功路径，
// 以及未绑定全拒、非法 id 404、幂等、已失效 409、不暴露内部错误、不放宽网页侧校验。
// 全部走本机假 Hub 与注入会话管理器，不调用真实模型或真实规则。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createCardDelegateStore } from '../src/card-delegate.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const WORKTREE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeHub(state) {
  return (req, res, body) => {
    let payload = {};
    try { payload = body ? JSON.parse(body) : {}; } catch { /* 交由被测代码处理畸形输入 */ }
    if (req.url.startsWith('/v1/state')) {
      state.stateReads = (state.stateReads || 0) + 1;
      return json(res, { error: 'realtime-local 不应再走 /v1/state' }, 500);
    }
    let match;
    if ((match = /^\/v1\/cards\/(\d+)\/answer$/.exec(req.url))) {
      const card = state.cards.find(item => item.id === Number(match[1]));
      if (!card) return json(res, { error: '卡片不存在或已结案' }, 404);
      if (state.boomCards.has(card.id)) return json(res, { error: 'internal detail owner-key=secret', stack: 'db password' }, 500);
      if (card.state !== 'open') return json(res, { id: card.id, state: card.state, answer: card.answer, idempotent: true });
      if (state.conflictCards.has(card.id)) return json(res, { error: '事项已失效' }, 409);
      card.state = 'decided';
      card.answer = payload;
      return json(res, { changed: true, id: card.id, state: card.state });
    }
    if ((match = /^\/v1\/rules\/([^/]+)\/(run|pause|resume)$/.exec(req.url))) {
      return json(res, { ok: true, rule: decodeURIComponent(match[1]), action: match[2], body: payload });
    }
    if (req.url === '/v1/boom') return json(res, { error: 'internal detail owner-key=secret', stack: 'db password' }, 500);
    return json(res, { ok: true, body: payload });
  };
}

function makeSessions(artifact) {
  const workspace = mkdtempSync(path.join(tmpdir(), 'artifact-ws-'));
  writeFileSync(path.join(workspace, '旧文档.md'), '会话之前就存在的仓库文档');
  // mtime 明确早于时间界，避免与同毫秒写入的时间界判定 flaky。
  utimesSync(path.join(workspace, '旧文档.md'), new Date(Date.now() - 3600 * 1000), new Date(Date.now() - 3600 * 1000));
  const since = new Date().toISOString();
  // 新产物 mtime 显式拨到 since 之后 5 秒：CI 上同毫秒写入会让 mtime<=since 被时间界排除（秒/毫秒精度差异 flaky）。
  const fresh = path.join(workspace, '新产物.md');
  writeFileSync(fresh, '本会话产出');
  const future = new Date(Date.parse(since) + 5000);
  utimesSync(fresh, future, future);
  return {
    workspace,
    workspaceSince: since,
    calls: [],
    async listArchived() { return [{ id: 'sess-1', project: WORKTREE }, { id: 'sess-2', project: WORKTREE }]; },
    async continueSession(id) { this.calls.push(['continue', id]); return { id, continued: true }; },
    async start(payload) { this.calls.push(['start', payload]); return { id: 'sess-new', ...payload }; },
    async list() {
      this.calls.push(['list']);
      return [{ id: 'sess-live', kind: 'scheduling', project: WORKTREE, status: 'running',
        cwd: this.workspace, createdAt: this.workspaceSince, prompt: '首行任务摘要\n更多细节' }];
    },
    async listSessionArtifacts(id) {
      this.calls.push(['listSessionArtifacts', id]);
      if (id !== 'sess-live') { const e = new Error('调度会话不存在'); e.status = 404; throw e; }
      return [{ path: 'docs/看板.html', name: '看板.html', size: 120, at: '2026-11-24T00:00:00Z', kind: 'doc', sessionId: 'sess-live', taskLabel: '核心任务' }];
    },
    async readSessionArtifact(id, p) {
      this.calls.push(['readSessionArtifact', id, p]);
      if (id !== 'sess-live') { const e = new Error('调度会话不存在'); e.status = 404; throw e; }
      // volatile：第二次读取抛 404，模拟签发后被 worker 删除（P2：兑换分支不得击落进程）。
      if (p === 'docs/volatile.html') {
        this.volatileReads = (this.volatileReads || 0) + 1;
        if (this.volatileReads > 1) { const e = new Error('调度会话不存在'); e.status = 404; throw e; }
        return { path: p, name: 'volatile.html', content: '<p>即将删除</p>' };
      }
      return { path: p, name: String(p).split('/').pop(), content: '<h1>数据看板</h1><script>document.body.dataset.ran=1</script>' };
    },
    async updateQueued(id, itemId, text) { this.calls.push(['updateQueued', id, itemId, text]); return { id }; },
    async moveQueued(id, itemId, direction) { this.calls.push(['moveQueued', id, itemId, direction]); return { id }; },
    async steerQueued(id, itemId) { this.calls.push(['steerQueued', id, itemId]); return { id }; },
    async removeQueued(id, itemId) { this.calls.push(['removeQueued', id, itemId]); return { id }; },
    async clearQueued(id) { this.calls.push(['clearQueued', id]); return { id }; },
    async send(id, text, opts) {
      this.calls.push(['send', id, text, opts]);
      if (id === 'sess-closed') throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 });
      if (id !== 'sess-live') { const error = new Error('调度会话不存在'); error.status = 404; throw error; }
      return { id, status: 'running' };
    },
    async resolveSessionDownload(id, requested) {
      this.calls.push(['download', id, requested]);
      if (id === 'sess-live' && requested === 'docs/看板.html') {
        const htmlPath = path.join(this.workspace, 'docs', '看板.html');
        if (!existsSync(htmlPath)) {
          mkdirSync(path.dirname(htmlPath), { recursive: true });
          writeFileSync(htmlPath, '<h1>数据看板</h1><script>document.body.dataset.ran=1</script>');
        }
        return { name: '看板.html', size: readFileSync(htmlPath).byteLength, real: htmlPath };
      }
      if (id !== 'sess-1') { const error = new Error('会话不存在'); error.status = 404; throw error; }
      return { name: artifact.name, size: artifact.size, real: artifact.real };
    },
    async notifyCardAnswered(info) { this.calls.push(['notify', info]); return true; },
    async upgradeSession(id, choice, opts) {
      this.calls.push(['upgrade', id, choice, opts]);
      if (choice === 'design' && id === 'sess-busy') { const error = new SchedulingSessionError('项目 x 已有进行中的设计会话（a1b2c3d4），请先关闭再开启', { status: 409 }); throw error; }
      return { origin: { id, upgrade: { status: choice } }, session: choice === 'design' ? { id: 'sess-design', kind: 'design' } : null, originClosed: choice === 'design', closePending: false, closeError: null };
    },
  };
}

function writeHubDb(root, { cards = [], runs = [], events = [] } = {}) {
  const db = new DatabaseSync(path.join(root, 'hub.db'));
  db.exec("CREATE TABLE projections(collection TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(collection, key))");
  const put = (collection, key, data) => db.prepare('INSERT INTO projections(collection,key,data) VALUES(?,?,?)').run(collection, String(key), JSON.stringify(data));
  for (const card of cards) put('cards', card.id, card);
  for (const run of runs) put('runs', run.id, run);
  for (const ev of events) put('events', ev.id, ev);
  for (const run of runs) {
    for (const ev of evsFor(run, events)) put('run_events', `${run.id}:${ev.id}`, { run_id: run.id, event_id: ev.id });
  }
  db.close();
}
function evsFor(run, events) {
  return events.filter(ev => ev.runIds?.includes(run.id));
}

async function setup(t, { cards = [], runs = [], events = [], conflictCards = new Set(), boomCards = new Set(), delegations = [], withDag = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-write-api-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const artifactPath = path.join(root, '交付物.apk');
  const artifactBytes = Buffer.from('APK-BYTES-123456');
  writeFileSync(artifactPath, artifactBytes);
  const artifact = { name: '交付物.apk', size: artifactBytes.length, real: artifactPath };
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));

  writeHubDb(root, { cards, runs, events });
  const state = { cards, conflictCards, boomCards, stateReads: 0 };
  const hub = await fakeHub(makeHub(state));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = store.createBinding();
  const bound = store.bindDevice({ token: qr.token, name: '测试手机', platform: 'Android' });
  const sessions = makeSessions(artifact);
  const projectDir = path.join(root, 'demo-project');
  mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  const dagStore = withDag ? createRunStore({ directory: path.join(root, 'dag-runs') }) : null;
  const dagService = withDag ? createDagService({ root, store: dagStore }) : undefined;
  const cardDelegateStore = createCardDelegateStore();
  for (const record of delegations) cardDelegateStore.set(record.key, record);
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-key',
    sourceKey: 'source-key',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [WORKTREE, projectDir],
    deviceAuth: store,
    cardDelegateStore,
    ...(dagService ? { dagService } : {}),
    // 平台模型保存的 CLI 校验换成桩：本测试只验网关与审计链路，不跑真实 cli check。
    platformCheck: async () => {},
    modelProbeOptions: { run: async () => ({ stdout: 'OK' }), acp: async () => ({ stdout: 'OK' }) },
    scoreOptions: { fetchFn: async () => { throw new Error('offline'); } },
  }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); await close(hub.server); rmSync(sessions.workspace, { recursive: true, force: true }); });
  return { url, hub, store, sessions, deviceToken: bound.deviceToken, deviceId: bound.device.id, artifactBytes, root, state, dagStore, projectDir };
}

function mobileFetch(base, pathname, { method = 'GET', token, body, headers = {} } = {}) {
  const target = new URL(base);
  const finalHeaders = {
    'x-console-request': '1',
    'x-forwarded-proto': 'https',
    origin: target.origin,
    ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
    ...(token ? { 'x-device-token': token } : {}),
    ...headers,
  };
  return fetch(base + pathname, {
    method,
    headers: finalHeaders,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(6000),
  });
}

const webFetch = (base, pathname, body) => fetch(base + pathname, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: new URL(base).origin },
  body: JSON.stringify(body),
  signal: AbortSignal.timeout(6000),
});

// ---------- 卡片回答 / 授权 ----------
test('绑定设备可回答卡片，复用网页 /v1/cards/:id/answer 并记录来源设备 id', async t => {
  const ctx = await setup(t, { cards: [{ id: 8, state: 'open', title: '是否重试' }] });
  const response = await mobileFetch(ctx.url, '/api/mobile/cards/8/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 1 } });
  assert.equal(response.status, 200);
  const answerCall = ctx.hub.requests.find(request => request.url === '/v1/cards/8/answer');
  assert.ok(answerCall, '必须复用网页回答端点');
  assert.equal(answerCall.method, 'POST');
  assert.deepEqual(JSON.parse(answerCall.body), { choice: 1, sourceDeviceId: ctx.deviceId });
  assert.ok(ctx.sessions.calls.some(call => call[0] === 'notify'), '回答后唤醒调度会话与网页一致');
});

test('卡片授权走同一回答服务函数，未绑定设备全拒且 hub 零请求', async t => {
  const ctx = await setup(t, { cards: [{ id: 9, state: 'open', title: '授权发布' }] });
  const unbound = await mobileFetch(ctx.url, '/api/mobile/cards/9/authorize', { method: 'POST', body: { approved: true } });
  assert.equal(unbound.status, 401);
  assert.equal(ctx.hub.requests.length, 0);

  const bound = await mobileFetch(ctx.url, '/api/mobile/cards/9/authorize', { method: 'POST', token: ctx.deviceToken, body: { approved: true } });
  assert.equal(bound.status, 200);
  const answerCall = ctx.hub.requests.find(request => request.url === '/v1/cards/9/answer');
  assert.ok(answerCall, '授权必须复用同一回答服务函数，不另造状态');
  assert.equal(JSON.parse(answerCall.body).sourceDeviceId, ctx.deviceId);
});

test('非法卡片 id 404；重复提交幂等返回当前状态；已失效事项 409', async t => {
  const ctx = await setup(t, {
    cards: [{ id: 10, state: 'open' }, { id: 11, state: 'decided', answer: { choice: 0 } }, { id: 12, state: 'open' }],
    conflictCards: new Set([12]),
  });
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/cards/not-a-number/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } })).status, 404);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/cards/9999/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } })).status, 404);

  const repeat = await mobileFetch(ctx.url, '/api/mobile/cards/11/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 1 } });
  assert.equal(repeat.status, 200);
  const body = await repeat.json();
  assert.equal(body.idempotent, true);
  assert.equal(body.state, 'decided');

  const stale = await mobileFetch(ctx.url, '/api/mobile/cards/12/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } });
  assert.equal(stale.status, 409);
});

// ---------- 会话恢复 / 下载 ----------
test('绑定设备可恢复会话，复用同一 continueSession 服务函数', async t => {
  const ctx = await setup(t);
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-1/continue', { method: 'POST', token: ctx.deviceToken, body: {} });
  assert.equal(response.status, 201);
  assert.equal((await response.json()).continued, true);
  assert.deepEqual(ctx.sessions.calls.find(call => call[0] === 'continue'), ['continue', 'sess-1']);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/sessions/missing/continue', { method: 'POST', token: ctx.deviceToken, body: {} })).status, 404);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/sessions/sess-2/continue', { method: 'POST', body: {} })).status, 401);
});

test('绑定设备可下载产物，未绑定全拒；下载走 x-device-token 不当页面跳转', async t => {
  const ctx = await setup(t);
  const denied = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-1/download?path=交付物.apk');
  assert.equal(denied.status, 401);
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-1/download?path=%E4%BA%A4%E4%BB%98%E7%89%A9.apk', { token: ctx.deviceToken });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /octet-stream/);
  assert.match(response.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), ctx.artifactBytes);
  assert.ok(ctx.sessions.calls.some(call => call[0] === 'download' && call[1] === 'sess-1'));
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/sessions/missing/download', { token: ctx.deviceToken })).status, 404);
});

test('设备下载支持带文件版本校验的字节续传', async t => {
  const ctx = await setup(t);
  const target = '/api/mobile/sessions/sess-1/download?path=artifact.apk';
  const full = await mobileFetch(ctx.url, target, { token: ctx.deviceToken });
  const etag = full.headers.get('etag');
  assert.ok(etag, '完整下载应提供版本标识');
  const partial = await mobileFetch(ctx.url, target, { token: ctx.deviceToken, headers: { range: 'bytes=2-', 'if-range': etag } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 2-${ctx.artifactBytes.length - 1}/${ctx.artifactBytes.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), ctx.artifactBytes.subarray(2));
  const changed = await mobileFetch(ctx.url, target, { token: ctx.deviceToken, headers: { range: 'bytes=2-', 'if-range': '"outdated"' } });
  assert.equal(changed.status, 200);
  assert.deepEqual(Buffer.from(await changed.arrayBuffer()), ctx.artifactBytes);
  const invalid = await mobileFetch(ctx.url, target, { token: ctx.deviceToken, headers: { range: `bytes=${ctx.artifactBytes.length}-`, 'if-range': etag } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), `bytes */${ctx.artifactBytes.length}`);
});

// ---------- 规则 run / pause / resume ----------
test('规则 run/pause/resume 复用网页同一规则操作并记录来源设备 id；未绑定全拒', async t => {
  const ctx = await setup(t);
  for (const action of ['run', 'pause', 'resume']) {
    const denied = await mobileFetch(ctx.url, `/api/mobile/rules/%E5%B7%A1%E6%A3%80/${action}`, { method: 'POST', body: {} });
    assert.equal(denied.status, 401, `${action} 未绑定必须 401`);
  }
  const response = await mobileFetch(ctx.url, '/api/mobile/rules/%E5%B7%A1%E6%A3%80/run', { method: 'POST', token: ctx.deviceToken, body: { subject: '#1' } });
  assert.equal(response.status, 200);
  const ruleCall = ctx.hub.requests.find(request => request.url === '/v1/rules/%E5%B7%A1%E6%A3%80/run');
  assert.ok(ruleCall);
  assert.deepEqual(JSON.parse(ruleCall.body), { subject: '#1' });
  assert.doesNotMatch(ruleCall.body, /sourceDeviceId/, '规则 Hub 白名单字段外不得额外注入 sourceDeviceId');
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/rules/x/delete', { method: 'POST', token: ctx.deviceToken, body: {} })).status, 404);
});

// ---------- 网页与移动端结果一致 / 错误脱敏 ----------
test('同一卡片网页与移动端先后提交结果一致', async t => {
  const ctx = await setup(t, { cards: [{ id: 20, state: 'open', title: '同一张卡' }] });
  const web = await webFetch(ctx.url, '/api/cards/20/answer', { choice: 0 });
  assert.equal(web.status, 200);
  const webBody = await web.json();
  const mobile = await mobileFetch(ctx.url, '/api/mobile/cards/20/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } });
  assert.equal(mobile.status, 200);
  const mobileBody = await mobile.json();
  assert.equal(mobileBody.state, webBody.state);
  assert.equal(mobileBody.idempotent, true, '网页已结案，移动端重复提交返回当前状态');
});

test('中台内部错误不暴露内部详情，且不因移动端放宽网页侧校验', async t => {
  const ctx = await setup(t, { cards: [{ id: 30, state: 'open' }], boomCards: new Set([30]) });
  const response = await mobileFetch(ctx.url, '/api/mobile/cards/30/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } });
  assert.ok(response.status >= 400 && response.status < 600);
  const text = await response.text();
  assert.doesNotMatch(text, /owner-key|password|stack|internal detail/i);

  // 隧道形态下 Origin 不再等值 Host（见 validate 注释），但跨站 sec-fetch-site 仍拦；
  // 直连形态伪造 Origin 的 403 由「无转发头的直连请求仍按 Host 严格校验 Origin」守门。
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/cards/30/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 }, headers: { 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/cards/30/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 }, headers: { 'x-console-request': '' } })).status, 403);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/cards/30/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 }, headers: { 'content-type': 'text/plain' } })).status, 415);
});

// ---------- 会话创建 / 语义分类（经移动端网关，修复隧道只转发 /api/mobile/* 导致 404） ----------
test('绑定设备可经移动端网关创建会话，复用同一会话管理器并记录来源设备', async t => {
  const ctx = await setup(t);
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '请调度失败任务', kind: 'scheduling' },
  });
  assert.equal(response.status, 201);
  const payload = await response.json();
  assert.equal(payload.id, 'sess-new');
  assert.equal(payload.sourceDeviceId, ctx.deviceId);
  const startCall = ctx.sessions.calls.find(call => call[0] === 'start');
  assert.ok(startCall, '必须复用网页 /api/scheduling-sessions 的同一 sessions.start');
  assert.deepEqual(startCall[1], { kind: 'scheduling', prompt: '请调度失败任务', project: WORKTREE, platform: null });
});

test('移动端创建会话：kind 缺省恒为普通会话，非法 kind / 缺提示词 / 未知项目 400', async t => {
  const ctx = await setup(t);
  const auto = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken, body: { project: WORKTREE, prompt: '请调度失败任务' },
  });
  assert.equal(auto.status, 201);
  assert.equal(ctx.sessions.calls.at(-1)[1].kind, 'normal', '缺省不再按首句分类');

  const badKind = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken, body: { project: WORKTREE, prompt: 'x', kind: 'evil' },
  });
  assert.equal(badKind.status, 400);

  const noPrompt = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken, body: { project: WORKTREE, prompt: '   ' },
  });
  assert.equal(noPrompt.status, 400);

  const unknownProject = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken, body: { project: '/nowhere/x', prompt: '请调度失败任务' },
  });
  assert.equal(unknownProject.status, 400);

  const unbound = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', body: { project: WORKTREE, prompt: '请调度失败任务' },
  });
  assert.equal(unbound.status, 401);
  assert.equal(ctx.sessions.calls.filter(call => call[0] === 'start').length, 1, '失败路径不得创建会话');
});

test('移动端 session-classify 接口保留：绑定设备恒得 normal，未绑定 401', async t => {
  const ctx = await setup(t);
  const bound = await mobileFetch(ctx.url, '/api/mobile/session-classify', {
    method: 'POST', token: ctx.deviceToken, body: { text: '请调度失败任务' },
  });
  assert.equal(bound.status, 200);
  assert.equal((await bound.json()).kind, 'normal');

  const unbound = await mobileFetch(ctx.url, '/api/mobile/session-classify', {
    method: 'POST', body: { text: '请调度失败任务' },
  });
  assert.equal(unbound.status, 401);
});

test('移动端「建议改开设计会话」卡：来源记 app；新建失败 409 如实透传原因；未绑定 401', async t => {
  const ctx = await setup(t);
  const ok = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/upgrade', { method: 'POST', token: ctx.deviceToken, body: { choice: 'design' } });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.session.kind, 'design');
  assert.equal(body.originClosed, true);
  assert.deepEqual(ctx.sessions.calls.at(-1), ['upgrade', 'sess-live', 'design', { by: '主人', source: 'app' }]);
  const busy = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-busy/upgrade', { method: 'POST', token: ctx.deviceToken, body: { choice: 'design' } });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /已有进行中的设计会话/);
  const unbound = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/upgrade', { method: 'POST', body: { choice: 'stay' } });
  assert.equal(unbound.status, 401);
});

// ---------- 隧道形态 Origin（cloudflared 改写 Host 后 Origin 与 Host 必然不一致） ----------
test('隧道形态请求（x-forwarded-proto + 公网 Origin）不被误判跨站，创建会话成功', async t => {
  const ctx = await setup(t);
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '请调度失败任务', kind: 'scheduling' },
    headers: { origin: 'https://auto.socialmore.net' },
  });
  assert.equal(response.status, 201);
});

test('无转发头的直连请求仍按 Host 严格校验 Origin，伪造公网 Origin 拒绝', async t => {
  const ctx = await setup(t);
  const target = new URL(ctx.url);
  const response = await fetch(ctx.url + '/api/mobile/sessions', {
    method: 'POST',
    headers: {
      'x-console-request': '1',
      'content-type': 'application/json',
      'x-device-token': ctx.deviceToken,
      origin: 'https://evil.example.com',
      host: target.host,
    },
    body: JSON.stringify({ project: WORKTREE, prompt: '请调度失败任务' }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(response.status, 403);
  assert.equal(ctx.sessions.calls.filter(call => call[0] === 'start').length, 0, '被拒绝请求不得创建会话');
});

// ---------- 只读中继：会话列表与存档（经隧道可达，修复手机端列表 404） ----------
test('绑定设备可经 /api/mobile/api/<key> 中继读取会话列表与存档', async t => {
  const ctx = await setup(t);
  const auth = { token: ctx.deviceToken };
  const sessions = await mobileFetch(ctx.url, '/api/mobile/api/sessions', auth);
  assert.equal(sessions.status, 200);
  assert.equal((await sessions.json())[0].id, 'sess-live');
  const archives = await mobileFetch(ctx.url, '/api/mobile/api/session-archives', auth);
  assert.equal(archives.status, 200);
  assert.equal((await archives.json()).sessions.length, 2);

  const unbound = await mobileFetch(ctx.url, '/api/mobile/api/sessions');
  assert.equal(unbound.status, 401);
});

// ---------- 会话消息（composer 此前是纯本地回显，从未发送到服务器） ----------
test('绑定设备可经移动端网关向会话发消息，复用同一 sessions.send', async t => {
  const ctx = await setup(t);
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/messages', {
    method: 'POST', token: ctx.deviceToken, body: { text: '请继续完善 PRD 的边界章节' },
  });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.sourceDeviceId, ctx.deviceId);
  const sendCall = ctx.sessions.calls.find(call => call[0] === 'send');
  assert.deepEqual(sendCall, ['send', 'sess-live', '请继续完善 PRD 的边界章节', { interrupt: false, ownerMessage: true }]);

  const missing = await mobileFetch(ctx.url, '/api/mobile/sessions/nope/messages', {
    method: 'POST', token: ctx.deviceToken, body: { text: 'x' },
  });
  assert.equal(missing.status, 404);
  const empty = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/messages', {
    method: 'POST', token: ctx.deviceToken, body: { text: '   ' },
  });
  assert.equal(empty.status, 400, '空消息不得发送');
  const unbound = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/messages', {
    method: 'POST', body: { text: 'x' },
  });
  assert.equal(unbound.status, 401);

  const closed = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-closed/messages', {
    method: 'POST', token: ctx.deviceToken, body: { text: '还在吗' },
  });
  assert.equal(closed.status, 409);
  assert.equal((await closed.json()).error, '会话已关闭，请开启新会话', '本地会话态错误透传用户可读文案，与网页端同口径');
});

test('绑定设备可编辑、排序、删除、清空并 steer 排队消息，复用同一会话管理器', async t => {
  const ctx = await setup(t);
  const base = '/api/mobile/sessions/sess-live/queue';
  const cases = [
    ['PUT', `${base}/q1`, { text: '改后' }, 'updateQueued'],
    ['POST', `${base}/q1/move`, { direction: 'up' }, 'moveQueued'],
    ['POST', `${base}/q1/steer`, {}, 'steerQueued'],
    ['DELETE', `${base}/q1`, {}, 'removeQueued'],
    ['POST', `${base}/clear`, {}, 'clearQueued'],
  ];
  for (const [method, route, body, name] of cases) {
    const response = await mobileFetch(ctx.url, route, { method, token: ctx.deviceToken, body });
    assert.equal(response.status, 200, `${method} ${route}`);
    assert.ok(ctx.sessions.calls.some(call => call[0] === name && call[1] === 'sess-live'), `缺少 ${name} 调用`);
  }
  const unbound = await mobileFetch(ctx.url, `${base}/clear`, { method: 'POST', body: {} });
  assert.equal(unbound.status, 401);
});

test('平台与模型走设备鉴权移动网关：未绑定 401，绑定可读且保存仍校验', async t => {
  const ctx = await setup(t);
  const route = '/api/mobile/admin/platform-models';
  assert.equal((await mobileFetch(ctx.url, route)).status, 401);
  const response = await mobileFetch(ctx.url, route, { token: ctx.deviceToken });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(typeof body.enabled, 'boolean');
  assert.ok(Array.isArray(body.platforms));
  const save = await mobileFetch(ctx.url, route, { method: 'PUT', token: ctx.deviceToken, body: { enabled: true, platforms: [] } });
  assert.notEqual(save.status, 404, '保存必须到达既有平台模型处理逻辑');
});

// 回归：保存成功路径的审计动作名必须过 device-auth 的 /^[a-z][a-z.]{1,40}$/ 校验。
// 曾用带连字符的 'admin.platform-models'，保存实际写盘成功后审计抛 400，
// 手机端收到「请求无效」误以为保存失败（2026-11-23 真机事故）。
test('平台与模型一键探测经移动网关：未绑定 401，绑定开工后轮询取建议并留审计', async t => {
  const ctx = await setup(t);
  const route = '/api/mobile/admin/platform-models/probe';
  assert.equal((await mobileFetch(ctx.url, route, { method: 'POST', body: {} })).status, 401);
  const res = await mobileFetch(ctx.url, route, { method: 'POST', token: ctx.deviceToken, body: {} });
  if (res.status !== 202) assert.fail(await res.text());
  assert.equal((await res.json()).status, 'running');
  let body = null;
  for (let i = 0; i < 100; i += 1) {
    const poll = await mobileFetch(ctx.url, route, { token: ctx.deviceToken });
    if (poll.status !== 200) assert.fail(await poll.text());
    const doc = await poll.json();
    if (doc.status === 'done') { body = doc.result; break; }
    assert.equal(doc.status, 'running');
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(body, '轮询应拿到探测结果');
  assert.ok(Array.isArray(body.probes) && body.suggestion?.settings);
  assert.equal(body.scores.source, 'snapshot');
  const audit = JSON.parse(readFileSync(path.join(ctx.root, 'device-auth.json'), 'utf8')).audit || [];
  assert.ok(audit.some(entry => entry.action === 'admin.platform.models.probe' && entry.result === 'ok'));
});

test('平台与模型一键探测失败经移动网关：GET 返回 failed 原因而非 409 或旧结果，进程存活', async t => {
  const ctx = await setup(t);
  const rulesPath = path.join(ctx.root, 'rules.json');
  const goodRules = readFileSync(rulesPath, 'utf8');
  writeFileSync(rulesPath, '{ bad json');
  const route = '/api/mobile/admin/platform-models/probe';
  const post = await mobileFetch(ctx.url, route, { method: 'POST', token: ctx.deviceToken, body: {} });
  assert.equal(post.status, 202);
  let failed = null;
  for (let i = 0; i < 100; i += 1) {
    const poll = await mobileFetch(ctx.url, route, { token: ctx.deviceToken });
    assert.equal(poll.status, 200);
    const doc = await poll.json();
    if (doc.status === 'failed') { failed = doc; break; }
    assert.equal(doc.status, 'running');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.ok(failed && failed.error, '移动端应拿到 failed 状态与错误原因');
  writeFileSync(rulesPath, goodRules);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/admin/platform-models', { token: ctx.deviceToken })).status, 200, '失败后移动网关其他接口照常服务');
});

test('平台与模型经移动网关保存成功：200、落盘且审计留痕', async t => {
  const ctx = await setup(t);
  writeFileSync(path.join(ctx.root, 'rules.json'), JSON.stringify({
    sources: { local: { name: 'local' } },
    agents: {
      workbuddy: { name: 'WorkBuddy AI', worker: 'w', use: 'acp', command: ['/bin/wb.sh', '--acp'], access: 'full' },
      claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
      'codex-full': { name: 'Codex 可写调度', worker: 'w', use: 'codex', access: 'full' },
    },
    rules: [
      { name: 'DAG自动开发', when: { source: 'local', types: ['dag.auto.dev'] }, to: 'workbuddy', cwd: WORKTREE, prompt: 'dev', parallel: 5, resume: false },
      { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: WORKTREE, prompt: 's', resume: true },
    ],
  }));
  const payload = {
    enabled: true,
    platforms: {
      workbuddy: { light: 'hy4flash-free', standard: 'hy4std', heavy: 'deepseek-v4-pro' },
      claude: { light: 'haiku', standard: 'claude-sonnet-5-5', heavy: 'opus' },
      'codex-full': { light: 'deepseek-v4.1-flash', standard: 'kimi-for-coding', heavy: 'k3.1-pro' },
    },
    roles: { dev: { primary: 'workbuddy', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } },
    sessions: { coord: { tier: 'light' }, design: { platform: 'codex-full', tier: 'standard' }, normal: { platform: 'codex-full', tier: 'light' } },
  };
  const save = await mobileFetch(ctx.url, '/api/mobile/admin/platform-models', { method: 'PUT', token: ctx.deviceToken, body: payload });
  if (save.status !== 200) assert.fail(`保存应成功：${await save.text()}`);
  const body = await save.json();
  assert.equal(body.saved, true);
  assert.ok(body.backup, '应返回备份名');
  const audit = JSON.parse(readFileSync(path.join(ctx.root, 'device-auth.json'), 'utf8')).audit || [];
  const hits = audit.filter(entry => String(entry.action || '').includes('platform'));
  assert.equal(hits.length, 1, '成功保存必须留一条审计');
  assert.equal(hits[0].result, 'ok');
});

test('会话消息附件经移动网关原样传给会话管理器', async t => {
  const ctx = await setup(t);
  const attachment = { name: '说明.md', type: 'text/markdown', size: 4, dataBase64: Buffer.from('正文').toString('base64') };
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/messages', { method: 'POST', token: ctx.deviceToken, body: { text: '看附件', attachments: [attachment] } });
  assert.equal(response.status, 200);
  assert.deepEqual(ctx.sessions.calls.find(call => call[0] === 'send'), ['send', 'sess-live', '看附件', { interrupt: false, attachments: [attachment], ownerMessage: true }]);
});

test('会话附件请求不再被旧 64KB 上限误拦截', async t => {
  const ctx = await setup(t);
  const dataBase64 = Buffer.alloc(100 * 1024, 7).toString('base64');
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/messages', { method: 'POST', token: ctx.deviceToken, body: { text: '大附件', attachments: [{ name: '大文件.bin', type: 'application/octet-stream', dataBase64 }] } });
  assert.equal(response.status, 200);
  assert.equal(ctx.sessions.calls.find(call => call[0] === 'send')[3].attachments[0].dataBase64.length, dataBase64.length);
});

// ---------- 会话产物（artifacts-sync）：全局汇总 / 会话列表 / 文件内容，全部设备鉴权 ----------
test('产物读取走设备鉴权移动网关：未绑定 401，绑定可读全局汇总、会话列表与文件内容', async t => {
  const ctx = await setup(t);
  const auth = { token: ctx.deviceToken };

  for (const p of ['/api/mobile/artifacts', '/api/mobile/sessions/sess-live/artifacts', '/api/mobile/sessions/sess-live/file?path=docs%2F看板.html']) {
    const unbound = await mobileFetch(ctx.url, p);
    assert.equal(unbound.status, 401, p);
  }

  const global = await mobileFetch(ctx.url, '/api/mobile/artifacts', auth);
  assert.equal(global.status, 200);
  const globalBody = await global.json();
  // 归属口径（2026-12-09）：全局汇总只取各会话自己的产物清单，不再扫共享目录；
  // 工作区里后写入但不属于本会话的文件（新产物.md）不得混入，任务标签取 prompt 首行。
  assert.deepEqual(globalBody.files.map(f => f.name), ['看板.html']);
  assert.equal(globalBody.files[0].sessionId, 'sess-live');
  assert.equal(globalBody.files[0].task, '首行任务摘要');

  const list = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/artifacts', auth);
  assert.equal(list.status, 200);
  const listBody = await list.json();
  assert.equal(listBody.files.length, 1);
  assert.equal(listBody.files[0].name, '看板.html');
  assert.equal(listBody.files[0].sessionId, 'sess-live');

  const file = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/file?path=docs%2F看板.html', auth);
  assert.equal(file.status, 200);
  const fileBody = await file.json();
  assert.match(fileBody.content, /数据看板/);

  const missing = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-gone/artifacts', auth);
  assert.equal(missing.status, 404);
});

// ---------- A+ 预览票据：签发/兑换/一次性/兑换期文件消失不坠毁 ----------
test('预览票据：设备鉴权签发，兑换一次性，HTML 流仅预览放宽 CSP，文件消失返回 404 不击落进程', async t => {
  const ctx = await setup(t);
  const auth = { token: ctx.deviceToken };

  const unbound = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/preview-ticket?path=docs%2F看板.html', { method: 'POST', body: {} });
  assert.equal(unbound.status, 401);

  const issued = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/preview-ticket?path=docs%2F看板.html', { method: 'POST', body: {}, ...auth });
  assert.equal(issued.status, 200);
  const { url } = await issued.json();
  assert.match(url, /^\/mobile\/preview\?ticket=[0-9a-f]{48}$/);

  // 兑换：无需任何头（iframe 场景），HTML 流 + 宽松 CSP；第二次兑换必须 404（一次性）。
  const first = await fetch(ctx.url + url);
  assert.equal(first.status, 200);
  assert.match(first.headers.get('content-type'), /text\/html/);
  assert.match(first.headers.get('content-security-policy'), /default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'/);
  // 试听类产物把音频内联成 data:URI，预览 CSP 必须放行本地内联媒体，否则主人只看到播放器不出声。
  assert.match(first.headers.get('content-security-policy'), /media-src data: blob:/);
  assert.doesNotMatch(first.headers.get('content-security-policy'), /media-src[^;]*(https?:|\*)/, '媒体源不得放开外连');
  // 沙箱 iframe sandbox="allow-scripts" 没有 allow-same-origin，帧内文档是不透明源；
  // XFO: SAMEORIGIN 的源比对必然失败，浏览器直接拒绝渲染。预览响应不得再带该响应头。
  assert.equal(first.headers.get('x-frame-options'), null, '预览 HTML 不得带拦截沙箱帧的 X-Frame-Options');
  assert.match(await first.text(), /数据看板/);
  // 网页控制台同源预览走同一发送函数，同样不能带 XFO（设计稿门 artifacts-preview）。
  const sameOrigin = await fetch(ctx.url + '/api/scheduling-sessions/sess-live/preview?path=' + encodeURIComponent('docs/看板.html'));
  assert.equal(sameOrigin.status, 200);
  assert.equal(sameOrigin.headers.get('x-frame-options'), null, '同源预览也不得带拦截沙箱帧的 X-Frame-Options');
  assert.match(sameOrigin.headers.get('content-security-policy'), /default-src 'none'; script-src 'unsafe-inline'/);
  const replay = await fetch(ctx.url + url);
  assert.equal(replay.status, 404, '票据一次性，重放必须失效');
  const bad = await fetch(ctx.url + '/mobile/preview?ticket=' + '0'.repeat(48));
  assert.equal(bad.status, 404);

  // P2 回归：签发后文件被删除（第二次读取抛 404）→ 兑换返回 404 JSON，进程继续服务。
  const volatile = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-live/preview-ticket?path=docs%2Fvolatile.html', { method: 'POST', body: {}, ...auth });
  const volatileBody = await volatile.json();
  const gone = await fetch(ctx.url + volatileBody.url);
  assert.equal(gone.status, 404);
  assert.match((await gone.json()).error, /不可用/);
  const after = await mobileFetch(ctx.url, '/api/mobile/api/sessions', auth);
  assert.equal(after.status, 200, '兑换异常不得击落控制台进程');
});

test('Mac 网页适配器通过真实设备网关打开 HTML 产物并保留沙箱隔离', async t => {
  const ctx = await setup(t);
  const view = createDeviceView({
    consoleId: 'company',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ origin: ctx.url }),
      getDeviceToken: () => ctx.deviceToken,
    },
  });

  const response = await view(new Request('nomoto://console/api/scheduling-sessions/sess-live/preview?path=docs%2F%E7%9C%8B%E6%9D%BF.html'));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /数据看板/);
  assert.match(response.headers.get('content-security-policy'), /^sandbox allow-scripts;/);
  assert.doesNotMatch(response.headers.get('content-security-policy'), /allow-same-origin/);
});

// App 管理后台「最大会话数」：隧道只放行 /api/mobile/*，故走设备鉴权的专用路径，与网页同一份数据与校验。
test('App 会话收口自检开关需设备认证，读写同一配置', async t => {
  const ctx = await setup(t);
  const auth = { token: ctx.deviceToken };
  writeFileSync(path.join(ctx.root, 'config.json'), JSON.stringify({ keep: 'me' }));
  assert.ok([401, 403].includes((await mobileFetch(ctx.url, '/api/mobile/session-closeout-setting')).status));
  assert.equal((await (await mobileFetch(ctx.url, '/api/mobile/session-closeout-setting', auth)).json()).enabled, true);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/session-closeout-setting', { method: 'PUT', body: { enabled: false }, ...auth })).status, 200);
  assert.equal(JSON.parse(readFileSync(path.join(ctx.root, 'config.json'))).sessionCloseoutEnabled, false);
  assert.equal((await mobileFetch(ctx.url, '/api/mobile/session-closeout-setting', { method: 'PUT', body: { enabled: 'false' }, ...auth })).status, 400);
});

test('App 最大会话数：未绑定设备拒绝；绑定设备可读、可写，非法值 400 且原值不变', async t => {
  const ctx = await setup(t);
  const auth = { token: ctx.deviceToken };
  writeFileSync(path.join(ctx.root, 'config.json'), JSON.stringify({ keep: 'me' }));

  const anon = await mobileFetch(ctx.url, '/api/mobile/session-limit');
  assert.ok([401, 403].includes(anon.status), `未绑定应被拒，实际 ${anon.status}`);

  const read = await mobileFetch(ctx.url, '/api/mobile/session-limit', auth);
  assert.equal(read.status, 200);
  const current = await read.json();
  assert.deepEqual([current.default, current.min, current.max], [6, 1, 12]);

  const bad = await mobileFetch(ctx.url, '/api/mobile/session-limit', { method: 'PUT', body: { maxSessions: 13 }, ...auth });
  assert.equal(bad.status, 400);

  const saved = await mobileFetch(ctx.url, '/api/mobile/session-limit', { method: 'PUT', body: { maxSessions: 8 }, ...auth });
  assert.equal(saved.status, 200);
  assert.equal((await saved.json()).maxSessions, 8);
  const file = JSON.parse(readFileSync(path.join(ctx.root, 'config.json'), 'utf8'));
  assert.deepEqual(file, { keep: 'me', maxSessions: 8 }, '只改 maxSessions，其余字段保留');
  const again = await mobileFetch(ctx.url, '/api/mobile/session-limit', auth);
  assert.equal((await again.json()).maxSessions, 8);
});

// 设计门回归：artifacts-preview 的 open-preview 检查扫描整个 src/mobile-write.mjs，
// 要求保留 sendPreviewHtml 标记，且整文件不得再出现旧式帧隔离响应头字面量
// （通用安全头定义与说明注释都算，见 fix3-design.verify.mjs 的 notAny）。
test('预览实现文件满足设计门 open-preview 标记：保留 sendPreviewHtml，整文件无 x-frame-options 字面量', () => {
  const source = readFileSync(path.join(WORKTREE, 'src/mobile-write.mjs'), 'utf8');
  assert.match(source, /sendPreviewHtml/, '预览发送函数标记必须仍在写范围内');
  assert.equal(
    source.includes('x-frame-options'),
    false,
    'src/mobile-write.mjs 整文件不得出现 x-frame-options：通用安全头已由 CSP frame-ancestors none 覆盖，注释也不得重引该字面量'
  );
});

// ---------- 新建会话附件（design:newsession-attach，与网页 /api/scheduling-sessions 同一契约） ----------
test('移动端创建会话透传附件：同一 sessions.start 收到 attachments，审计记数量', async t => {
  const ctx = await setup(t);
  const attachments = [{ name: 'log.txt', type: 'text/plain', size: 12, dataBase64: Buffer.from('hello-attachment').toString('base64') }];
  const response = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '带着日志分析', attachments },
  });
  assert.equal(response.status, 201);
  const startCall = ctx.sessions.calls.find(call => call[0] === 'start');
  assert.deepEqual(startCall[1].attachments, attachments, '附件原样交给网页同一条 sessions.start（服务端统一校验大小/类型）');
});

// ---------- 服务重启（App 管理后台）：与网页同一管理器，设备鉴权 + force 透传 ----------
function fakeRestartManager(over = {}) {
  const calls = [];
  return {
    calls,
    async start(input) { calls.push(['start', input]); return over.start?.(input) || { operationId: 'op-1', target: input.target, phase: 'handoff', createdAt: 't', ...(input.force ? { force: true, interrupted: ['会话「x」（running）'] } : {}) }; },
    async byRequest(requestId) { calls.push(['byRequest', requestId]); return { operationId: 'op-1', target: 'console', phase: 'verifying' }; },
    async status(operationId) { calls.push(['status', operationId]); return { operationId, target: 'hub', phase: 'succeeded' }; },
    async active() { calls.push(['active']); return null; },
  };
}

test('移动端服务重启：GET 状态/进度、POST 受理与 force 透传、阻断 409 带忙碌清单', async t => {
  const ctx = await setup(t);
  const manager = fakeRestartManager({
    start: input => input.target === 'blocked-target'
      ? { operationId: null, target: input.target, phase: 'blocked', reason: '本机有 1 个会话正在执行或有待处理消息', blockers: ['会话「修 bug」（running）'] }
      : { operationId: 'op-1', target: input.target, phase: 'handoff', createdAt: 't', ...(input.force ? { force: true, interrupted: ['会话「修 bug」（running）'] } : {}) },
  });
  // 注入假管理器：走 config.serviceRestart 注入点，绝不触碰真实 launchd/systemd。
  const config = { hubUrl: ctx.hub.url, ownerKey: 'owner-key', sourceKey: 'source-key', host: '127.0.0.1', root: ctx.root, rulesFile: path.join(ctx.root, 'rules.json'), projectRoots: [WORKTREE], deviceAuth: ctx.store, platformCheck: async () => {}, serviceRestart: manager };
  const server = createConsoleServer(config, ctx.sessions);
  const url = await listen(server);
  t.after(() => close(server));

  const unbound = await mobileFetch(url, '/api/mobile/service-restart', { method: 'GET' });
  assert.equal(unbound.status, 401, '未绑定设备全拒');

  const statusResponse = await mobileFetch(url, '/api/mobile/service-restart', { token: ctx.deviceToken });
  assert.equal(statusResponse.status, 200);
  assert.deepEqual(await statusResponse.json(), { supported: true, active: null });

  const progress = await mobileFetch(url, '/api/mobile/service-restart?requestId=req-1', { token: ctx.deviceToken });
  assert.equal((await progress.json()).phase, 'verifying');

  const blocked = await mobileFetch(url, '/api/mobile/service-restart', { method: 'POST', token: ctx.deviceToken, body: { target: 'blocked-target', requestId: crypto.randomUUID() } });
  assert.equal(blocked.status, 409);
  assert.deepEqual((await blocked.json()).blockers, ['会话「修 bug」（running）'], '阻断带出具体忙碌项供强制确认');

  const forced = await mobileFetch(url, '/api/mobile/service-restart', { method: 'POST', token: ctx.deviceToken, body: { target: 'console', requestId: crypto.randomUUID(), force: true } });
  assert.equal(forced.status, 202);
  const forcedPayload = await forced.json();
  assert.equal(forcedPayload.force, true);
  assert.deepEqual(forcedPayload.interrupted, ['会话「修 bug」（running）']);
  const startCall = manager.calls.filter(call => call[0] === 'start').at(-1);
  assert.equal(startCall[1].force, true, 'force 原样传给重启管理器');
});

test('移动端服务重启：平台不支持时 GET supported:false、POST 501', async t => {
  const ctx = await setup(t);
  const config = { hubUrl: ctx.hub.url, ownerKey: 'owner-key', sourceKey: 'source-key', host: '127.0.0.1', root: ctx.root, rulesFile: path.join(ctx.root, 'rules.json'), projectRoots: [WORKTREE], deviceAuth: ctx.store, platformCheck: async () => {}, serviceRestart: null };
  const server = createConsoleServer(config, ctx.sessions);
  const url = await listen(server);
  t.after(() => close(server));
  const statusResponse = await mobileFetch(url, '/api/mobile/service-restart', { token: ctx.deviceToken });
  assert.deepEqual(await statusResponse.json(), { supported: false, active: null });
  const post = await mobileFetch(url, '/api/mobile/service-restart', { method: 'POST', token: ctx.deviceToken, body: { target: 'console', requestId: crypto.randomUUID() } });
  assert.equal(post.status, 501);
});

// ---------- #1090 / #1103：手机新建项目与三端导入统一自动接线 + 503 kind:'wiring' 保留项目 + 零远端 Git 独立补接线 ----------
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { assertDagConsumers } from '../src/dag-wiring.mjs';
import { prChainEventType, resolvePrRoute } from '../src/pr-review-chain.mjs';

test('手机新建项目（#1090）与三端批量导入自动生成 DAG/PR 规则；接线失败返回 503 kind:wiring 保留项目，retryWiring 零远端 Git 调用补齐', async t => {
  const ctx = await setup(t);
  const rawProjectsDir = path.join(ctx.root, 'projects');
  const remotesDir = path.join(ctx.root, 'remotes');
  mkdirSync(rawProjectsDir, { recursive: true });
  mkdirSync(remotesDir, { recursive: true });
  const projectsRoot = realpathSync(rawProjectsDir);

  const rulesFile = path.join(ctx.root, 'rules.json');
  const pair = { primary: 'codex', fallback: 'claude' };
  writeFileSync(path.join(ctx.root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: {
      codex: { light: 'c-light', standard: 'c-standard', heavy: 'c-heavy' },
      claude: { light: 'a-light', standard: 'a-standard', heavy: 'a-heavy' },
    },
    roles: { coord: pair, dev: pair, review: { primary: 'claude', fallback: 'codex' } },
    sessions: { coord: { tier: 'standard' } },
  }));
  writeFileSync(rulesFile, JSON.stringify({
    sources: { console: {} },
    agents: {
      codex: { use: 'codex', worker: 'local', model: 'c-exact' },
      claude: { use: 'claude', worker: 'local', model: 'a-exact' },
    },
    rules: [
      { name: '调度会话执行', when: { source: 'console', types: ['scheduling.message'] }, to: 'codex', cwd: WORKTREE },
      { name: 'PR独立审阅', when: { source: 'console', types: ['chain.pr.review'] }, to: 'claude', cwd: WORKTREE, resume: false },
    ],
  }));

  let ghCalls = 0;
  let failCheckReason = null;
  const fakeGh = async (args, { cwd } = {}) => {
    ghCalls += 1;
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    const name = args[2];
    const bare = path.join(remotesDir, `${name}.git`);
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
    const targetCwd = cwd || args[args.indexOf('--source') + 1];
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: targetCwd });
    return `https://github.com/tester/${name}\n`;
  };
  const platformCheck = async () => {
    if (failCheckReason) throw new Error(failCheckReason);
  };

  const server = createConsoleServer({
    hubUrl: ctx.hub.url,
    ownerKey: 'owner-key',
    sourceKey: 'source-key',
    host: '127.0.0.1',
    root: ctx.root,
    rulesFile,
    projectsRoot,
    projectRoots: [projectsRoot],
    userHome: null,
    deviceAuth: ctx.store,
    projectCreateGh: fakeGh,
    platformCheck,
  }, ctx.sessions);
  const url = await listen(server);
  t.after(() => close(server));
  const auth = { token: ctx.deviceToken };

  // 1) 手机端正常新建项目（#1090）：自动写入 approved-projects.json 并生成 DAG + PR 审阅/返工规则
  const okCreate = await mobileFetch(url, '/api/mobile/projects', { method: 'POST', body: { name: 'mobile-wired-ok' }, ...auth });
  assert.equal(okCreate.status, 201);
  const okCreatePath = path.join(projectsRoot, 'mobile-wired-ok');
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: okCreatePath, tiers: true }));
  const okRules = JSON.parse(readFileSync(rulesFile, 'utf8')).rules;
  assert.equal(resolvePrRoute(okRules, okCreatePath).reviewType, prChainEventType(okCreatePath, 'review'));
  assert.equal(resolvePrRoute(okRules, okCreatePath).reworkType, prChainEventType(okCreatePath, 'rework'));

  // 2) 手机端新建项目遇到接线失败：返回 503 kind:'wiring'，保留项目，点「补齐规则接线」（retryWiring:true）gh 调用严格 0 增量
  failCheckReason = '中台规则草稿暂时无法校验';
  const failCreate = await mobileFetch(url, '/api/mobile/projects', { method: 'POST', body: { name: 'mobile-wire-retry' }, ...auth });
  assert.equal(failCreate.status, 503);
  const failCreateBody = await failCreate.json();
  assert.equal(failCreateBody.kind, 'wiring');
  assert.equal(failCreateBody.code, 'wiring-failed');
  assert.equal(failCreateBody.retryable, true);
  assert.equal(failCreateBody.project?.name, 'mobile-wire-retry');
  assert.equal(failCreateBody.remote?.url, 'https://github.com/tester/mobile-wire-retry');

  const projectsAfterFail = await (await fetch(`${url}/api/projects`)).json();
  assert.equal(projectsAfterFail.projects.some(p => p.name === 'mobile-wire-retry'), true, '接线失败的项目必须保留在已登记列表中');

  const ghBeforeRetry = ghCalls;
  const forgedRetry = await mobileFetch(url, '/api/mobile/projects', {
    method: 'POST',
    body: { project: path.join(projectsRoot, 'unknown'), name: 'mobile-wire-retry', retryWiring: true },
    ...auth,
  });
  assert.equal(forgedRetry.status, 404);
  assert.equal(ghCalls, ghBeforeRetry);
  failCheckReason = null;
  const retryRes = await mobileFetch(url, '/api/mobile/projects', {
    method: 'POST',
    body: { name: 'mobile-wire-retry', retryWiring: true },
    ...auth,
  });
  assert.equal(retryRes.status, 200);
  assert.equal(ghCalls, ghBeforeRetry, 'retryWiring 期间远端 gh/git 调用次数必须严格为 0');
  const retryProjectPath = path.join(projectsRoot, 'mobile-wire-retry');
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: retryProjectPath, tiers: true }));
  assert.equal(resolvePrRoute(JSON.parse(readFileSync(rulesFile, 'utf8')).rules, retryProjectPath).reviewType, prChainEventType(retryProjectPath, 'review'));

  // 3) 批量导入候选（Mac deviceView / 手机 / 网页同源）：部分失败返回 wiringFailed 且保留在 added 与登记表中，随后用 retryWiring 单独补齐
  const candA = path.join(projectsRoot, 'import-good');
  const candB = path.join(projectsRoot, 'import-partial-fail');
  for (const dir of [candA, candB]) {
    mkdirSync(dir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
    writeFileSync(path.join(dir, 'README.md'), '# demo\n');
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'add', '.'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@e.com', 'commit', '-q', '-m', 'init'], { cwd: dir });
  }

  const macView = createDeviceView({
    consoleId: 'mac-c1',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ origin: url }),
      getDeviceToken: () => ctx.deviceToken,
    },
  });
  const scanRes = await macView(new Request('nomoto://console/api/projects/candidates'));
  const scanBody = await scanRes.json();
  const keyA = scanBody.candidates.find(c => c.name === 'import-good')?.candidateKey;
  const keyB = scanBody.candidates.find(c => c.name === 'import-partial-fail')?.candidateKey;
  assert.ok(keyA && keyB);

  let checkCounter = 0;
  failCheckReason = null;
  const origCheck = platformCheck;
  // 第 1 个候选通过，第 2 个候选校验抛错模拟部分接线失败
  server.closeAllConnections?.();
  let failOnSecond = true;
  const checkWithSecondFail = async (_cfg, draft) => {
    checkCounter += 1;
    if (failOnSecond && draft && readFileSync(draft, 'utf8').includes('import-partial-fail')) {
      throw new Error('模拟第二个候选接线失败');
    }
    return origCheck();
  };
  // 通过更新共享 failCheckReason 钩子模拟第 2 项失败
  let callIdx = 0;
  failCheckReason = null;
  const server2 = createConsoleServer({
    hubUrl: ctx.hub.url,
    ownerKey: 'owner-key',
    sourceKey: 'source-key',
    host: '127.0.0.1',
    root: ctx.root,
    rulesFile,
    projectsRoot,
    projectRoots: [projectsRoot],
    userHome: null,
    deviceAuth: ctx.store,
    projectCreateGh: fakeGh,
    platformCheck: async (_cfg, draft) => {
      callIdx += 1;
      return checkWithSecondFail(_cfg, draft);
    },
  }, ctx.sessions);
  const url2 = await listen(server2);
  t.after(() => close(server2));

  const macView2 = createDeviceView({
    consoleId: 'mac-c2',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ origin: url2 }),
      getDeviceToken: () => ctx.deviceToken,
    },
  });
  const importRes = await macView2(new Request('nomoto://console/api/projects/import-candidates', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ candidateKeys: [keyA, keyB] }),
  }));
  assert.equal(importRes.status, 200);
  const importBody = await importRes.json();
  assert.equal(importBody.added.length, 2, '部分接线失败时两个项目均须保留在 added 中');
  assert.equal(importBody.wiringFailed.length, 1);
  assert.equal(importBody.wiringFailed[0].name, 'import-partial-fail');
  assert.equal(importBody.wiringFailed[0].retryable, true);
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: candA, tiers: true }));

  // 通过既有放行的 POST nomoto://console/api/projects 发送 retryWiring:true（零 desktop/ 改动）补齐规则接线，ghCalls 严格不变
  failOnSecond = false;
  const ghBeforeMacRetry = ghCalls;
  const macRetryRes = await macView2(new Request('nomoto://console/api/projects', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: importBody.wiringFailed[0].id, name: 'import-partial-fail', retryWiring: true }),
  }));
  assert.equal(macRetryRes.status, 200);
  assert.equal(ghCalls, ghBeforeMacRetry, 'Mac/手机导入项补接线远端 gh 调用严格为 0');
  assert.doesNotThrow(() => assertDagConsumers({ rulesFile, source: 'console', project: candB, tiers: true }));
  assert.equal(resolvePrRoute(JSON.parse(readFileSync(rulesFile, 'utf8')).rules, candB).reviewType, prChainEventType(candB, 'review'));
  assert.ok(callIdx >= 2);
});

// ---------- realtime-local：写前核对、DAG 详情、退回收口只读本地 hub.db ----------
test('realtime-local：移动端/网页卡片写前核对、DAG 详情与退回收口零 /v1/state 与 ?before= 请求', async t => {
  const now = '2026-12-20T01:00:00.000Z';
  const ctx = await setup(t, {
    cards: [
      { id: 40, state: 'open', title: '是否重试', options: '["重试","跳过"]', lane: 'scheduling:s-1' },
      { id: 41, state: 'open', title: '退回处理' },
    ],
    runs: [
      { id: 900, rule: 'nomoto-dev', agent: 'codex', state: 'done', attempts: 1, created_at: now, claimed_at: now, finished_at: now, usage: '{"input":100,"output":20,"cost":0.2}', lane: 'n1' },
      { id: 901, rule: '调度动作执行', agent: 'sched-action', state: 'done', attempts: 1, created_at: now, claimed_at: now, finished_at: now, lane: 'scheduling:card-delegate:41' },
    ],
    events: [{ id: 7001, subject: 'scheduling:card-delegate:41', type: 'scheduling.message', runIds: [901] }],
    delegations: [{ key: 'console:card:41:delegate:r1', cardId: 41, originId: 41, revision: 1, at: '2026-12-20T00:59:00.000Z', status: 'delegated' }],
    withDag: true,
  });
  const nodes = [{ id: 'n1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/a.mjs'] } }];
  const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: 'p1', decisions: [] }, nodes });
  const rootRun = ctx.dagStore.createRun({
    project: ctx.projectDir, planId: 'p1', planDigest, nodeId: ROOT_NODE, role: 'dev', nodes, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  const node = ctx.dagStore.createNodeRun(rootRun.runId, { nodeId: 'n1', role: 'dev' });
  ctx.dagStore.updateRun(node.runId, { hub: { hubRun: 900 } });

  const answer = await mobileFetch(ctx.url, '/api/mobile/cards/40/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } });
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).schedulingWake, 'sent', '本地卡片的 options JSON 字符串应解析出真实选项文本用于唤醒');
  const wakeCall = ctx.sessions.calls.find(call => call[0] === 'notify');
  assert.equal(wakeCall?.[1]?.answerText, '重试');

  const resolve = await webFetch(ctx.url, '/api/cards/41/resolve', { reason: '无需处理' });
  assert.equal(resolve.status, 200);

  const delegated = await fetch(`${ctx.url}/api/delegated-cards`).then(r => r.json());
  assert.equal(delegated.cards.length, 0, '旧式退回记录应从本地库按 subject 收口');

  const detail = await fetch(`${ctx.url}/api/dag-runs/${rootRun.runId}`).then(r => r.json());
  const enriched = detail.nodeRuns.find(item => item.nodeId === 'n1');
  assert.equal(enriched.agent, 'codex');
  assert.equal(enriched.usage?.cost ?? enriched.sharedUsage?.cost, 0.2);
  assert.equal(ctx.state.stateReads, 0, '卡片写前核对、DAG 详情与退回收口不得调用 /v1/state 或 ?before=');
});

test('realtime-local：本地库损坏时卡片写前核对显式报错（502），不冒充卡片不存在（404）', async t => {
  const ctx = await setup(t, { cards: [{ id: 50, state: 'open' }] });
  const dbFile = path.join(ctx.root, 'hub.db');
  const db = new DatabaseSync(dbFile);
  db.exec('DROP TABLE projections; CREATE TABLE projections(wrong_column TEXT);');
  db.close();
  const res = await mobileFetch(ctx.url, '/api/mobile/cards/50/answer', { method: 'POST', token: ctx.deviceToken, body: { choice: 0 } });
  assert.equal(res.status, 502);
  assert.equal((await res.json()).error, '操作暂时不可用，请稍后重试');
});

// ---------- harmony-native-write-auth：移动端取消 DAG 运行与产物 HEAD 探测 ----------
test('POST /api/mobile/dag-runs/:id/cancel：设备鉴权、路由白名单与 dag.cancel 审计', async t => {
  const ctx = await setup(t, { withDag: true });
  const nodes = [{ id: 'n1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/a.mjs'] } }];
  const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: 'p-cancel', decisions: [] }, nodes });
  const rootRun = ctx.dagStore.createRun({
    project: ctx.projectDir, planId: 'p-cancel', planDigest, nodeId: ROOT_NODE, role: 'dev', nodes, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
  });

  // 未登记/伪造令牌一律 401，运行状态不得变化
  const unauth = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, { method: 'POST', body: {} });
  assert.equal(unauth.status, 401);
  const forged = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, { method: 'POST', token: 'forged-token', body: {} });
  assert.equal(forged.status, 401);
  const deniedAudit = ctx.store.listAudit().filter(item => item.action === 'dag.cancel.denied');
  assert.equal(deniedAudit.length, 1, '同一来源的未授权取消请求按分钟限流为一条审计');
  assert.equal(deniedAudit[0].result, 'denied');
  assert.equal(JSON.stringify(deniedAudit).includes('forged-token'), false);
  assert.equal(ctx.dagStore.getRun(rootRun.runId).publish?.cancelRequested, undefined);

  // 缺控制台头 403、非 JSON 415
  const noConsoleHeader = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, {
    method: 'POST', token: ctx.deviceToken, body: {}, headers: { 'x-console-request': '' },
  });
  assert.equal(noConsoleHeader.status, 403);
  const nonJson = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, {
    method: 'POST', token: ctx.deviceToken, headers: { 'content-type': 'text/plain' },
  });
  assert.equal(nonJson.status, 415);

  // slot-release / revive 不在移动端写白名单，仍返回 404
  const slotRelease = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/slot-release`, {
    method: 'POST', token: ctx.deviceToken, body: { slotId: 'slot-1', verify: true },
  });
  assert.equal(slotRelease.status, 404);
  const revive = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/revive`, {
    method: 'POST', token: ctx.deviceToken, body: { nodeId: 'n1' },
  });
  assert.equal(revive.status, 404);

  // 不存在的运行返回 404 并写入失败审计
  const missing = await mobileFetch(ctx.url, '/api/mobile/dag-runs/dagrun-missing/cancel', {
    method: 'POST', token: ctx.deviceToken, body: {},
  });
  assert.equal(missing.status, 404);

  // 合法绑定设备成功取消并写入 dag.cancel ok 审计
  const ok = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, {
    method: 'POST', token: ctx.deviceToken, body: {},
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.runId, rootRun.runId);
  assert.equal(body.publish?.cancelRequested, true);
  assert.equal(body.sourceDeviceId, ctx.deviceId);
  assert.equal(ctx.dagStore.getRun(rootRun.runId).publish?.cancelRequested, true);

  const audit = JSON.parse(readFileSync(path.join(ctx.root, 'device-auth.json'), 'utf8')).audit || [];
  assert.ok(audit.some(entry => entry.action === 'dag.cancel' && entry.result === 'failed' && entry.runId === 'dagrun-missing'));
  assert.ok(audit.some(entry => entry.action === 'dag.cancel' && entry.result === 'ok' && entry.runId === rootRun.runId && entry.sourceDeviceId === ctx.deviceId));

  // 已吊销设备再次调用返回 401
  ctx.store.revokeDevice(ctx.deviceId, { type: 'device', deviceId: ctx.deviceId, token: ctx.deviceToken });
  const revoked = await mobileFetch(ctx.url, `/api/mobile/dag-runs/${rootRun.runId}/cancel`, {
    method: 'POST', token: ctx.deviceToken, body: {},
  });
  assert.equal(revoked.status, 401);
});

test('HEAD /api/mobile/sessions/:id/download：未绑定 401，已绑定仅返回体积头且零响应体', async t => {
  const ctx = await setup(t);
  const unauth = await mobileFetch(ctx.url, '/api/mobile/sessions/sess-1/download?path=deliverable.apk&inline=1', {
    method: 'HEAD',
    headers: { 'content-type': '' },
  });
  assert.equal(unauth.status, 401);

  const headRes = await fetch(`${ctx.url}/api/mobile/sessions/sess-1/download?path=deliverable.apk&inline=1`, {
    method: 'HEAD',
    headers: {
      'x-console-request': '1',
      'x-forwarded-proto': 'https',
      origin: new URL(ctx.url).origin,
      'x-device-token': ctx.deviceToken,
    },
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(headRes.status, 200);
  assert.equal(Number(headRes.headers.get('content-length')), ctx.artifactBytes.length);
  const buf = await headRes.arrayBuffer();
  assert.equal(buf.byteLength, 0);
});

test('POST /api/scheduling-sessions 与 POST /api/mobile/sessions 透传显式 tier，拒绝 scheduling+tier 与未知档位（400）', async t => {
  const ctx = await setup(t);
  const webOk = await fetch(`${ctx.url}/api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ project: WORKTREE, prompt: '专家档排查', kind: 'normal', tier: 'xhigh' }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(webOk.status, 201);
  assert.equal(ctx.sessions.calls.at(-1)[1].tier, 'xhigh');

  const mobOk = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '移动端专家档', kind: 'design', tier: 'xhigh' },
  });
  assert.equal(mobOk.status, 201);
  assert.equal(ctx.sessions.calls.at(-1)[1].tier, 'xhigh');

  // scheduling 会话传 tier 或未知档位：网页与移动端均明确返回 400 且不调用 sessions.start
  const beforeCalls = ctx.sessions.calls.length;
  const webSchedTier = await fetch(`${ctx.url}/api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ project: WORKTREE, prompt: '调度', kind: 'scheduling', tier: 'standard' }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(webSchedTier.status, 400);

  const mobSchedTier = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '调度', kind: 'scheduling', tier: 'xhigh' },
  });
  assert.equal(mobSchedTier.status, 400);

  const webBadTier = await fetch(`${ctx.url}/api/scheduling-sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ project: WORKTREE, prompt: '未知档', kind: 'normal', tier: 'mega' }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(webBadTier.status, 400);

  const mobBadTier = await mobileFetch(ctx.url, '/api/mobile/sessions', {
    method: 'POST', token: ctx.deviceToken,
    body: { project: WORKTREE, prompt: '未知档', kind: 'normal', tier: 'mega' },
  });
  assert.equal(mobBadTier.status, 400);
  assert.equal(ctx.sessions.calls.length, beforeCalls, '400 拒绝路径不得创建会话');
});

test('网页与移动端真实会话链路：显式 xhigh 创建/续接/切平台准确持久化，目标平台未配 xhigh 明确 400 不降档', async t => {
  const { SchedulingSessionManager } = await import('../src/scheduling-session.mjs');
  const { sessionLaunch } = await import('../src/platform-models.mjs');
  const { fakeAcp } = await import('./fake-acp.mjs');

  const root = mkdtempSync(path.join(tmpdir(), 'tier-e2e-api-'));
  const codexHomeDir = mkdtempSync(path.join(tmpdir(), 'tier-e2e-codex-'));
  const demoProject = path.join(root, 'demo-project');
  mkdirSync(path.join(demoProject, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: 'local' } },
    agents: {
      'codex-full': { name: 'Codex', worker: 'w', use: 'codex', access: 'full' },
      claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
    },
    rules: [{ name: '调度会话', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: '/control-plane', prompt: 's', resume: true }],
  }, null, 2));
  writeFileSync(path.join(root, 'platform-models.json'), JSON.stringify({
    enabled: true,
    platforms: {
      'codex-full': { light: 'gpt-5-mini', standard: 'gpt-5.3', heavy: 'gpt-5.4', xhigh: 'gpt-5.4-xhigh' },
      claude: { light: 'haiku', standard: 'sonnet', heavy: 'opus' },
    },
    roles: { dev: { primary: 'codex-full', fallback: 'claude' }, review: { primary: 'claude', fallback: 'codex-full' }, coord: { primary: 'codex-full', fallback: 'claude' } },
    sessions: { coord: { tier: 'light' }, design: { platform: 'codex-full', tier: 'xhigh' }, normal: { platform: 'codex-full', tier: 'standard' } },
  }, null, 2));

  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = store.createBinding();
  const { deviceToken } = store.bindDevice({ token: qr.token, name: '测试机', platform: 'ios' });
  const config = { root, rulesFile, hubUrl: 'http://127.0.0.1:1', ownerKey: 'owner-key', sourceKey: 'source-key', host: '127.0.0.1', consoleName: '本机', projectRoots: [demoProject], deviceAuth: store };
  const manager = new SchedulingSessionManager({
    hubScheduling: false,
    cwd: '/control-plane',
    adapterPath: '/fixed/codex-acp.js',
    claudeAdapterPath: '/fixed/claude-acp.js',
    codexHomeDir,
    archiveRoot: root,
    projectRoots: [demoProject],
    settleMs: 10,
    reviewDispatch: false,
    optChain: false,
    sessionLaunch: (kind, platform, options) => sessionLaunch(config, kind, platform, { ...(options || {}), probe: async () => ({}), fullAccessCapability: () => null }),
    spawnFn: () => fakeAcp({ newModel: 'gpt-5.4-xhigh' }).child,
  });
  const server = createConsoleServer(config, manager);
  const url = await listen(server);
  t.after(async () => {
    manager.dispose();
    await close(server);
    rmSync(root, { recursive: true, force: true });
    rmSync(codexHomeDir, { recursive: true, force: true });
  });

  // 1. 选未配 xhigh 的 claude + 显式 tier: 'xhigh' → 明确 400（严禁静默降档为 opus）
  const badRes = await mobileFetch(url, '/api/mobile/sessions', {
    method: 'POST', token: deviceToken,
    body: { project: demoProject, prompt: '测 400', kind: 'normal', platform: 'claude', tier: 'xhigh' },
  });
  assert.equal(badRes.status, 400);
  const badBody = await badRes.json();
  assert.match(badBody.error || '', /xhigh/);

  // 2. 选已配 xhigh 的 codex-full + 显式 tier: 'xhigh' → 201 且返回 tier=xhigh / model=gpt-5.4-xhigh
  const okRes = await mobileFetch(url, '/api/mobile/sessions', {
    method: 'POST', token: deviceToken,
    body: { project: demoProject, prompt: '测显式 xhigh', kind: 'normal', platform: 'codex-full', tier: 'xhigh' },
  });
  assert.equal(okRes.status, 201);
  const created = await okRes.json();
  assert.equal(created.tier, 'xhigh');
  assert.equal(created.model, 'gpt-5.4-xhigh');

  // 等待会话空闲后测切平台：切到无 xhigh 的 claude 必须 400 且原会话保留
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && manager.list({ id: created.id })[0]?.status !== 'idle') await new Promise(r => setTimeout(r, 20));
  assert.equal(manager.list({ id: created.id })[0]?.status, 'idle', `unexpected status: ${JSON.stringify(manager.list({ id: created.id })[0])}`);
  const swBad = await mobileFetch(url, `/api/mobile/sessions/${created.id}/switch-platform`, {
    method: 'POST', token: deviceToken,
    body: { platform: 'claude' },
  });
  assert.equal(swBad.status, 400);
  assert.equal(manager.list({ id: created.id })[0]?.status, 'idle');

  // 3. 关闭后经续接 API：选未配 xhigh 的 claude → 继承持久化 xhigh 并明确 400；选 codex-full → 201 保持 xhigh
  await manager.close(created.id);
  const contBad = await mobileFetch(url, `/api/mobile/sessions/${created.id}/continue`, {
    method: 'POST', token: deviceToken,
    body: { platform: 'claude' },
  });
  assert.equal(contBad.status, 400);

  const contOk = await fetch(`${url}/api/scheduling-sessions/${created.id}/continue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({ platform: 'codex-full' }),
    signal: AbortSignal.timeout(6000),
  });
  assert.equal(contOk.status, 201);
  const continued = await contOk.json();
  assert.equal(continued.tier, 'xhigh');
  assert.equal(continued.model, 'gpt-5.4-xhigh');
});
