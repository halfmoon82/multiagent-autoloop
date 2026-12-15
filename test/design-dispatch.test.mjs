// #1010：设计会话放行后同位「派发调度会话」服务端动作、幂等、新建回退、移动端视图模型与 Mac 白名单回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { parseDispatchPassphrase } from '../src/dag-service.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { designSessionActions } from '../mobile/src/features/sessions/views.mjs';
import { createSessionsWrite } from '../mobile/src/features/sessions/browser.mjs';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const WEB_HEADERS = {
  'content-type': 'application/json',
  'x-console-request': '1',
};

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  const git = (...args) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'init');
}

function writePlan(repo, planId, { status = 'confirmed', title = '测试计划', extraOutput = '' } = {}) {
  const dir = path.join(repo, 'docs', 'dag-plans');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title,
    status,
    nodes: [
      {
        id: 'backend-node',
        title: '后端改动',
        depends_on: [],
        contract: {
          input: '需求输入',
          output: `完成实现${extraOutput}`,
          error_behavior: '失败报错',
          acceptance_example: 'npm test 通过',
          files: ['src/demo.mjs'],
        },
      },
    ],
  }, null, 2));
}

function makeSession(overrides = {}) {
  return {
    id: 'sess-design-1',
    kind: 'design',
    sessionId: 'acp-design-1',
    agent: 'Codex ACP',
    model: 'gpt-large',
    project: overrides.project || '/tmp/demo',
    cwd: overrides.project || '/tmp/demo',
    title: '设计会话',
    status: 'idle',
    statusText: '待命',
    planApproved: false,
    prompt: '设计新功能',
    messages: [],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-15T05:00:00Z',
    updatedAt: '2026-12-15T05:00:00Z',
    ...overrides,
  };
}

test('design dispatch server API: guards unapproved/draft, delivers to active scheduling session, idempotent by planId+digest, creates when missing or closed', async t => {
  const root = mkdtempSync(path.resolve('.design-dispatch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  const otherRepo = path.join(root, 'other-project');
  initGitRepo(repo);
  initGitRepo(otherRepo);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1,
    totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = deviceAuth.createBinding();
  const mobileToken = deviceAuth.bindDevice({ token: qr.token, name: 'Test Phone', platform: 'android' }).deviceToken;

  const liveSessions = [];
  const sentCalls = [];
  const startCalls = [];
  let sendHook = null;
  let startHook = null;

  const sessions = {
    async list() { return liveSessions; },
    async listArchived() { return []; },
    async approvePlan(id) {
      const target = liveSessions.find(item => item.id === id);
      if (!target) throw new SchedulingSessionError('会话不存在', { status: 404 });
      target.planApproved = true;
      return target;
    },
    async send(id, text) {
      sentCalls.push({ id, text });
      if (sendHook) {
        const fn = sendHook;
        sendHook = null;
        return await fn({ id, text });
      }
      const target = liveSessions.find(item => item.id === id);
      if (!target) throw new SchedulingSessionError('会话不存在', { status: 404 });
      target.messages.push({ role: 'user', text, at: new Date().toISOString() });
      return target;
    },
    async start({ kind, project, prompt }) {
      startCalls.push({ kind, project, prompt });
      if (startHook) {
        const fn = startHook;
        startHook = null;
        return await fn({ kind, project, prompt });
      }
      const created = makeSession({
        id: `sess-sched-created-${startCalls.length}`,
        kind,
        project,
        cwd: project,
        title: `${path.basename(project)} 调度 #${startCalls.length}`,
        prompt,
        messages: [{ role: 'user', text: prompt, at: new Date().toISOString() }],
      });
      liveSessions.unshift(created);
      return created;
    },
    async restoreFromHub() {},
    dispose() {},
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret-test',
    root,
    rulesFile,
    projectRoots: [root],
    deviceAuth,
    optEnvironment: () => ({ platforms: [], settings: {}, detours: [] }),
  }, sessions);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  const planId = '2026-12-15-demo-dispatch';
  const designSess = makeSession({
    id: 'sess-design-1',
    project: repo,
    planApproved: false,
    messages: [{ role: 'agent', text: `已落盘计划 docs/dag-plans/${planId}.json`, at: '2026-12-15T05:01:00Z' }],
  });
  const schedExisting = makeSession({
    id: 'sess-sched-existing',
    kind: 'scheduling',
    project: repo,
    title: 'demo-project 调度',
    status: 'idle',
  });
  const schedOther = makeSession({
    id: 'sess-sched-other',
    kind: 'scheduling',
    project: otherRepo,
    title: 'other-project 调度',
    status: 'idle',
  });
  liveSessions.push(designSess, schedExisting, schedOther);

  // 1. Unapproved design session is rejected (409) even if plan file is confirmed
  writePlan(repo, planId, { status: 'confirmed' });
  const unapprovedRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(unapprovedRes.status, 409);
  assert.equal(sentCalls.length, 0);
  assert.equal(startCalls.length, 0);

  // 2. Approved design session with draft plan -> grey readiness & 409 rejected
  designSess.planApproved = true;
  writePlan(repo, planId, { status: 'draft' });
  const draftList = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const draftItem = draftList.find(s => s.id === 'sess-design-1');
  assert.equal(draftItem.designDispatch.ready, false);
  assert.equal(draftItem.designDispatch.color, 'grey');
  assert.match(draftItem.designDispatch.reason, /^还不能派发：/);

  const draftRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(draftRes.status, 409);
  const draftErr = await draftRes.json();
  assert.match(draftErr.error, /还不能派发/);
  assert.equal(sentCalls.length, 0);
  assert.equal(startCalls.length, 0);

  // 3. Confirmed plan -> green readiness & delivers passphrase to existing same-project scheduling session
  writePlan(repo, planId, { status: 'confirmed' });
  const readyList = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const readyItem = readyList.find(s => s.id === 'sess-design-1');
  assert.equal(readyItem.designDispatch.ready, true);
  assert.equal(readyItem.designDispatch.color, 'green');
  assert.equal(readyItem.designDispatch.planId, planId);
  assert.ok(readyItem.designDispatch.planDigest);

  const okRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.dispatched, true);
  assert.equal(okBody.idempotent, false);
  assert.equal(okBody.created, false);
  assert.equal(okBody.targetSessionId, 'sess-sched-existing');
  assert.equal(okBody.targetSessionTitle, 'demo-project 调度');
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].id, 'sess-sched-existing');
  assert.equal(startCalls.length, 0);

  // Delivered passphrase must pass #858 parser with matching planId and planDigest
  const parsed = parseDispatchPassphrase(sentCalls[0].text);
  assert.equal(parsed.ok, true, JSON.stringify(parsed));
  assert.equal(parsed.planId, planId);
  assert.equal(parsed.planDigest, okBody.planDigest);

  // 4. Duplicate dispatch for same planId + planDigest is idempotent (no duplicate send or start)
  const dupRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(dupRes.status, 200);
  const dupBody = await dupRes.json();
  assert.equal(dupBody.dispatched, true);
  assert.equal(dupBody.idempotent, true);
  assert.equal(dupBody.targetSessionId, 'sess-sched-existing');
  assert.equal(sentCalls.length, 1, 'duplicate click must not send a second time');
  assert.equal(startCalls.length, 0);

  // GET /api/scheduling-sessions reflects dispatched state
  const afterList = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const afterItem = afterList.find(s => s.id === 'sess-design-1');
  assert.equal(afterItem.designDispatch.status, 'dispatched');
  assert.equal(afterItem.designDispatch.dispatched, true);
  assert.equal(afterItem.designDispatch.targetSessionId, 'sess-sched-existing');

  // 5. Plan updated (digest changes) + existing scheduling session closes mid-flight -> falls back to creating a new scheduling session
  writePlan(repo, planId, { status: 'confirmed', extraOutput: ' v2' });
  sendHook = async () => { throw new SchedulingSessionError('会话已关闭，请开启新会话', { status: 409 }); };
  const fallbackRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(fallbackRes.status, 200);
  const fallbackBody = await fallbackRes.json();
  assert.equal(fallbackBody.created, true);
  assert.equal(fallbackBody.idempotent, false);
  assert.equal(fallbackBody.targetSessionId, 'sess-sched-created-1');
  assert.equal(startCalls.length, 1);
  assert.equal(startCalls[0].kind, 'scheduling');
  assert.equal(startCalls[0].project, repo);
  assert.equal(parseDispatchPassphrase(startCalls[0].prompt).ok, true);

  // 6. No active same-project scheduling session at all -> mobile endpoint creates one directly
  writePlan(repo, planId, { status: 'confirmed', extraOutput: ' v3' });
  for (const s of liveSessions) {
    if (s.kind === 'scheduling' && s.project === repo) s.status = 'closed';
  }
  const mobileRes = await fetch(`${baseUrl}/api/mobile/sessions/sess-design-1/dispatch-plan`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, 'x-device-token': mobileToken },
    body: '{}',
  });
  assert.equal(mobileRes.status, 200);
  const mobileBody = await mobileRes.json();
  assert.equal(mobileBody.created, true);
  assert.equal(mobileBody.targetSessionId, 'sess-sched-created-2');
  assert.equal(startCalls.length, 2);

  // 7. Creation failure reports error and does NOT mark dispatched (remains retryable)
  writePlan(repo, planId, { status: 'confirmed', extraOutput: ' v4' });
  for (const s of liveSessions) {
    if (s.kind === 'scheduling' && s.project === repo) s.status = 'closed';
  }
  startHook = async () => { throw new SchedulingSessionError('调度通道暂时不可用', { status: 502 }); };
  const failRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-design-1/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(failRes.status, 502);
  const stillReadyList = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  assert.equal(stillReadyList.find(s => s.id === 'sess-design-1').designDispatch.ready, true);
  assert.equal(stillReadyList.find(s => s.id === 'sess-design-1').designDispatch.dispatched, false);
});

test('mobile designSessionActions: single slot toggle (approve-plan vs dispatch-plan), five states, and legacy compatibility', () => {
  // Unapproved -> only approve-plan
  const unapproved = designSessionActions({
    kind: 'design',
    planApproved: false,
    designDispatch: { status: 'unapproved', ready: false, color: 'grey', reason: '还不能派发：尚未放行' },
  });
  assert.deepEqual(unapproved.map(a => a.id), ['approve-plan']);

  // Approved without designDispatch -> legacy compatibility stays empty
  assert.deepEqual(designSessionActions({ kind: 'design', planApproved: true }), []);

  // Approved + gray
  const gray = designSessionActions({
    kind: 'design',
    planApproved: true,
    designDispatch: { status: 'blocked', ready: false, color: 'grey', reason: '还不能派发：计划文件还没标记为已确认' },
  });
  assert.deepEqual(gray.map(a => a.id), ['dispatch-plan']);
  assert.equal(gray[0].label, '派发调度会话');
  assert.equal(gray[0].color, 'grey');
  assert.equal(gray[0].state, 'dispatch-gray');
  assert.equal(gray[0].disabled, true);
  assert.match(gray[0].reason, /^还不能派发：/);

  // Approved + green
  const green = designSessionActions({
    kind: 'design',
    planApproved: true,
    designDispatch: { status: 'ready', ready: true, color: 'green' },
  });
  assert.deepEqual(green.map(a => a.id), ['dispatch-plan']);
  assert.equal(green[0].color, 'green');
  assert.equal(green[0].state, 'dispatch-green');
  assert.equal(green[0].disabled, false);

  // Dispatching
  const dispatching = designSessionActions(
    { kind: 'design', planApproved: true, designDispatch: { status: 'ready', ready: true, color: 'green' } },
    { dispatchUi: { dispatching: true, error: '' } },
  );
  assert.equal(dispatching[0].label, '正在派发…');
  assert.equal(dispatching[0].state, 'dispatching');
  assert.equal(dispatching[0].disabled, true);

  // Dispatched
  const dispatched = designSessionActions({
    kind: 'design',
    planApproved: true,
    designDispatch: { status: 'dispatched', dispatched: true, ready: false, color: 'grey', targetSessionId: 'sched-9', targetSessionTitle: '主项目调度' },
  });
  assert.equal(dispatched[0].label, '已派发');
  assert.equal(dispatched[0].state, 'dispatched');
  assert.equal(dispatched[0].disabled, true);
  assert.equal(dispatched[0].targetSessionId, 'sched-9');

  // Failed -> recovers green & enabled
  const failed = designSessionActions(
    { kind: 'design', planApproved: true, designDispatch: { status: 'ready', ready: true, color: 'green' } },
    { dispatchUi: { dispatching: false, error: '新建失败' } },
  );
  assert.equal(failed[0].label, '派发调度会话');
  assert.equal(failed[0].color, 'green');
  assert.equal(failed[0].state, 'dispatch-failed');
  assert.equal(failed[0].disabled, false);
  assert.equal(failed[0].error, '新建失败');
});

test('mobile write client dispatchPlan & Mac desktopDevicePath whitelist', async () => {
  const calls = [];
  const write = createSessionsWrite(
    { origin: 'http://127.0.0.1:50761', tokenStore: { async get() { return 'dev-token'; } } },
    {
      fetchImpl: async (url, init) => {
        calls.push([new URL(url).pathname, init.method]);
        return { ok: true, status: 200, async json() { return { ok: true, dispatched: true }; } };
      },
    },
  );
  await write.dispatchPlan('sess-design-1');
  assert.deepEqual(calls, [['/api/mobile/sessions/sess-design-1/dispatch-plan', 'POST']]);

  assert.equal(
    desktopDevicePath('POST', '/api/scheduling-sessions/sess-design-1/dispatch-plan'),
    '/api/mobile/sessions/sess-design-1/dispatch-plan',
  );
  assert.equal(
    desktopDevicePath('GET', '/api/scheduling-sessions/sess-design-1/dispatch-plan'),
    null,
  );
});

test('design dispatch does not fall back to unrelated latest confirmed plan in docs/dag-plans or unconfirmed designConfirm', async t => {
  const root = mkdtempSync(path.resolve('.design-dispatch-no-fallback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1,
    totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  // Unrelated confirmed plan written in docs/dag-plans by another session
  const unrelatedPlanId = '2026-12-03-unrelated-confirmed';
  writePlan(repo, unrelatedPlanId, { status: 'confirmed', title: '他会话已确认计划' });

  const sentCalls = [];
  const startCalls = [];
  const designSess = makeSession({
    id: 'sess-design-unlinked',
    project: repo,
    planApproved: true,
    artifacts: [],
    messages: [{ role: 'agent', text: '本会话只讨论需求，尚未落盘计划文件。', at: '2026-12-15T05:01:00Z' }],
  });
  const schedExisting = makeSession({
    id: 'sess-sched-existing',
    kind: 'scheduling',
    project: repo,
    title: 'demo-project 调度',
    status: 'idle',
  });
  const liveSessions = [designSess, schedExisting];

  let designConfirmView = null;
  const designConfirm = {
    annotate(list) {
      return list.map(s => (s.id === designSess.id && designConfirmView ? { ...s, designConfirm: designConfirmView } : s));
    },
  };

  const sessions = {
    async list() { return liveSessions; },
    async listArchived() { return []; },
    async send(id, text) { sentCalls.push({ id, text }); return schedExisting; },
    async start(opts) { startCalls.push(opts); return schedExisting; },
    async restoreFromHub() {},
    dispose() {},
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret-test',
    root,
    rulesFile,
    projectRoots: [root],
    designConfirm,
    optEnvironment: () => ({ platforms: [], settings: {}, detours: [] }),
  }, sessions);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  // 1. No session-scoped plan reference: unrelated latest confirmed plan in docs/dag-plans must stay grey & reject dispatch
  const list1 = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const item1 = list1.find(s => s.id === designSess.id);
  assert.equal(item1.designDispatch.ready, false);
  assert.equal(item1.designDispatch.color, 'grey');
  assert.equal(item1.designDispatch.code, 'PLAN_MISSING');
  assert.equal(item1.designDispatch.planId, null);
  assert.match(item1.designDispatch.reason, /^还不能派发：/);

  const post1 = await fetch(`${baseUrl}/api/scheduling-sessions/${designSess.id}/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(post1.status, 409);
  assert.equal(sentCalls.length, 0);
  assert.equal(startCalls.length, 0);

  // 2. Pending (auto-scanned, unconfirmed) designConfirm pointing at unrelated plan must ALSO stay grey & reject dispatch
  designConfirmView = { status: 'pending', planId: unrelatedPlanId, digest: 'abc123' };
  const list2 = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const item2 = list2.find(s => s.id === designSess.id);
  assert.equal(item2.designDispatch.ready, false);
  assert.equal(item2.designDispatch.color, 'grey');
  assert.equal(item2.designDispatch.planId, null);

  const post2 = await fetch(`${baseUrl}/api/scheduling-sessions/${designSess.id}/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(post2.status, 409);
  assert.equal(sentCalls.length, 0);
  assert.equal(startCalls.length, 0);

  // 3. Explicitly confirmed designConfirm on THIS session makes GET and POST agree and dispatch cleanly
  const ownPlanId = '2026-12-15-own-confirmed';
  writePlan(repo, ownPlanId, { status: 'confirmed', title: '本会话设计稿对应计划' });
  designConfirmView = { status: 'confirmed', planId: ownPlanId, digest: 'def456' };
  const list3 = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const item3 = list3.find(s => s.id === designSess.id);
  assert.equal(item3.designDispatch.ready, true);
  assert.equal(item3.designDispatch.color, 'green');
  assert.equal(item3.designDispatch.planId, ownPlanId);

  const post3 = await fetch(`${baseUrl}/api/scheduling-sessions/${designSess.id}/dispatch-plan`, {
    method: 'POST', headers: WEB_HEADERS, body: '{}',
  });
  assert.equal(post3.status, 200);
  const body3 = await post3.json();
  assert.equal(body3.planId, ownPlanId);
  assert.equal(sentCalls.length, 1);
  assert.equal(parseDispatchPassphrase(sentCalls[0].text).planId, ownPlanId);
});
