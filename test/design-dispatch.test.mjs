// #1010：设计会话放行后同位「派发调度会话」服务端动作、幂等、新建回退、移动端视图模型与 Mac 白名单回归。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import {
  SchedulingSessionError,
  SchedulingSessionManager,
  createDesignDispatchStore,
  dispatchDesignPlan,
  evaluateDesignDispatchReadiness,
  PLAN_APPROVED_NOTIFY_TEXT,
} from '../src/scheduling-session.mjs';
import { PRD_GUIDE_PROMPT } from '../src/prd-guide.mjs';
import { createDagService, parseDispatchPassphrase } from '../src/dag-service.mjs';
import { createRunStore, ROOT_NODE } from '../src/dag-run.mjs';
import { dagEventType } from '../src/dag-runtime.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { designSessionActions } from '../mobile/src/features/sessions/views.mjs';
import { createSessionsWrite } from '../mobile/src/features/sessions/browser.mjs';
import { desktopDevicePath } from '../desktop/src/device-view.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { fakeAcp } from './fake-acp.mjs';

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

function writeDagRulesForDispatch(root, project, { consoleDir = root } = {}) {
  const rulesFile = path.join(root, 'rules.json');
  const rules = [
    {
      name: '调度会话执行',
      when: { source: 'local', types: ['scheduling.message'] },
      to: 'coord-acp',
      cwd: consoleDir,
      resume: true,
      emits: { source: 'local', types: ['sched.command'] },
    },
  ];
  for (const role of ['dev', 'review']) {
    rules.push({
      name: `DAG·${path.basename(project)}·${role}`,
      when: { source: 'local', types: [dagEventType(project, role)] },
      to: role === 'dev' ? 'dev-acp' : 'review-acp',
      cwd: project,
      emits: { source: 'local', types: ['dag.node.advance'] },
    });
  }
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: {} },
    agents: {
      'coord-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'dev-acp': { use: 'hub-acp', access: 'edit', worker: 'local', command: ['hub-session', 'codex'] },
      'review-acp': { use: 'claude', access: 'read', worker: 'local', model: 'claude-sonnet' },
    },
    rules,
  }, null, 2));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ source: { name: 'local', key: 'src-secret' }, worker: { name: 'local', capacity: 4 } }));
  return rulesFile;
}

test('#1146: prompts require status:confirmed + integration-review, latest plan wins, explicit planId & approved unmarked plan compat', t => {
  // 1) 提示词契约：PRD_GUIDE_PROMPT 与 PLAN_APPROVED_NOTIFY_TEXT 均显式要求 status: "confirmed" 与 integration-review
  for (const [label, promptText] of [['PRD_GUIDE_PROMPT', PRD_GUIDE_PROMPT], ['PLAN_APPROVED_NOTIFY_TEXT', PLAN_APPROVED_NOTIFY_TEXT]]) {
    assert.equal(typeof promptText, 'string', `${label} 必须导出为字符串`);
    assert.match(promptText, /"status"\s*:\s*"confirmed"/, `${label} 必须显式写明 "status": "confirmed"`);
    assert.match(promptText, /integration-review/, `${label} 必须显式写明 integration-review`);
    assert.match(promptText, /integration_review.*true/, `${label} 必须写明 integration_review: true`);
    assert.match(promptText, /files.*\[\]/, `${label} 必须写明 files: []`);
  }

  const root = mkdtempSync(path.resolve('.design-dispatch-1146-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);

  const oldPlanId = '2026-12-16-old-plan';
  const newPlanId = '2026-12-17-new-plan';
  writePlan(repo, oldPlanId, { status: 'confirmed', title: '旧计划' });
  writePlan(repo, newPlanId, { status: 'confirmed', title: '新计划' });

  // artifacts 按最新在前排序（#finishArtifactTurn 的实际排序口径）：必须命中最新计划
  const session = makeSession({
    id: 'sess-design-multi',
    project: repo,
    planApproved: true,
    artifacts: [
      { path: `docs/dag-plans/${newPlanId}.json`, at: '2026-12-17T10:00:00Z' },
      { path: `docs/dag-plans/${oldPlanId}.json`, at: '2026-12-16T10:00:00Z' },
    ],
  });

  const readiness = evaluateDesignDispatchReadiness(session);
  assert.equal(readiness.ready, true);
  assert.equal(readiness.planId, newPlanId, '多份计划时必须默认命中最新计划而非最旧计划');
  assert.deepEqual(readiness.availablePlanIds, [newPlanId, oldPlanId]);
  assert.equal(readiness.existingRunId, null);
  assert.equal(readiness.deliveryPending, false);

  // 支持显式传入 planId 精确定位旧计划
  const explicit = evaluateDesignDispatchReadiness(session, { planId: oldPlanId });
  assert.equal(explicit.ready, true);
  assert.equal(explicit.planId, oldPlanId);
  assert.deepEqual(explicit.availablePlanIds, [newPlanId, oldPlanId]);

  // 2) 兼容放行：session.planApproved === true 且计划未标 draft/cancelled 并通过 loadNativePlan 预检时正常点亮
  const unmarkedPlanId = '2026-12-17-unmarked-plan';
  const unmarkedDir = path.join(repo, 'docs', 'dag-plans');
  writeFileSync(path.join(unmarkedDir, `${unmarkedPlanId}.json`), JSON.stringify({
    plan_id: unmarkedPlanId,
    title: '未写 status 字段的已放行计划',
    nodes: [
      {
        id: 'backend-node',
        title: '后端改动',
        depends_on: [],
        contract: {
          input: '需求输入',
          output: '完成实现',
          error_behavior: '失败报错',
          acceptance_example: 'npm test 通过',
          files: ['src/demo.mjs'],
        },
      },
    ],
  }, null, 2));

  const approvedUnmarked = makeSession({
    id: 'sess-design-unmarked',
    project: repo,
    planApproved: true,
    artifacts: [{ path: `docs/dag-plans/${unmarkedPlanId}.json`, at: '2026-12-17T11:00:00Z' }],
  });
  const compatReadiness = evaluateDesignDispatchReadiness(approvedUnmarked);
  assert.equal(compatReadiness.ready, true, '已放行且通过 loadNativePlan 预检、未标 draft/cancelled 的最新计划应兼容点亮');
  assert.equal(compatReadiness.planId, unmarkedPlanId);
  assert.equal(compatReadiness.color, 'green');

  // 显式标 cancelled 仍必须拦截，未放行时也必须拦截
  writePlan(repo, unmarkedPlanId, { status: 'cancelled', title: '已取消计划' });
  const cancelledReadiness = evaluateDesignDispatchReadiness(approvedUnmarked);
  assert.equal(cancelledReadiness.ready, false);
  assert.equal(cancelledReadiness.code, 'PLAN_NOT_CONFIRMED');

  writeFileSync(path.join(unmarkedDir, `${unmarkedPlanId}.json`), JSON.stringify({
    plan_id: unmarkedPlanId,
    title: '未放行且未写 status',
    nodes: [
      {
        id: 'backend-node',
        title: '后端改动',
        depends_on: [],
        contract: {
          input: '需求输入',
          output: '完成实现',
          error_behavior: '失败报错',
          acceptance_example: 'npm test 通过',
          files: ['src/demo.mjs'],
        },
      },
    ],
  }, null, 2));
  const unapprovedReadiness = evaluateDesignDispatchReadiness({ ...approvedUnmarked, planApproved: false });
  assert.equal(unapprovedReadiness.ready, false);
  assert.equal(unapprovedReadiness.planReady, false);
});

test('#1147: skips closed Hub session (.hub.json closed:true), persists main archive before postTurn, delivers once', async t => {
  const root = realpathSync.native(mkdtempSync(path.resolve('.design-dispatch-1147-closed-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);
  const planId = '2026-12-17-closed-hub-check';
  writePlan(repo, planId, { status: 'confirmed', title: '防双投验证计划' });
  const rulesFile = writeDagRulesForDispatch(root, repo, { consoleDir: root });
  const runStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: runStore });

  const postedTurns = [];
  const archiveExistsDuringPost = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [root], consoleDir: root, dagService },
    async postTurn(turn) {
      const archivePath = path.join(root, 'console-sessions', `${turn.sessionId}.json`);
      archiveExistsDuringPost.push({
        sessionId: turn.sessionId,
        exists: existsSync(archivePath),
        archive: existsSync(archivePath) ? JSON.parse(readFileSync(archivePath, 'utf8')) : null,
      });
      postedTurns.push(turn);
      return { event: 100 + postedTurns.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 500 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards: [], lines: [] };
    },
    async cancelRun() {},
  };

  const fakeDesign = fakeAcp({ permissions: [] });
  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    dagService,
    rulesFile,
    projectRoots: [root],
    consoleDir: root,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeDesign.child,
  });
  t.after(() => manager.dispose());

  // 1. 先建一个同项目旧 Hub 调度会话
  const oldSched = await manager.start({ kind: 'scheduling', project: repo, prompt: '旧调度任务' });
  assert.equal(postedTurns.length, 1);
  // 2. 模拟旧会话刚关闭（.hub.json 已落盘 closed:true，即使内存列表尚未摘除或残留引用）
  const oldHubFile = path.join(root, 'console-sessions', `${oldSched.id}.hub.json`);
  const oldHub = JSON.parse(readFileSync(oldHubFile, 'utf8'));
  writeFileSync(oldHubFile, JSON.stringify({ ...oldHub, closed: true }));

  // 3. 准备已放行设计会话
  const designSess = await manager.start({ kind: 'design', project: repo, prompt: '设计防双投' });
  await manager.approvePlan(designSess.id);
  const designRecord = manager.sessions.get(designSess.id);
  designRecord.artifacts = [{ path: `docs/dag-plans/${planId}.json`, at: '2026-12-17T10:00:00Z' }];

  const dispatchStore = createDesignDispatchStore({ root });
  const beforeCount = postedTurns.length;
  const result = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dispatched, true);
  assert.equal(result.created, true, '旧会话 .hub.json closed:true 时必须新建调度会话');
  assert.notEqual(result.targetSessionId, oldSched.id, '绝不能向已关闭旧会话投递');
  const newDeliveries = postedTurns.slice(beforeCount);
  assert.equal(newDeliveries.length, 1, '只投递 1 次，不向旧会话投递也不双投');
  assert.equal(newDeliveries[0].sessionId, result.targetSessionId);
  assert.ok(!newDeliveries.some(turn => turn.sessionId === oldSched.id), '严禁向 .hub.json closed:true 的旧会话发任何消息');

  const postCheck = archiveExistsDuringPost.at(-1);
  assert.equal(postCheck.sessionId, result.targetSessionId);
  assert.equal(postCheck.exists, true, '#startHubSession 必须在 postTurn 前先把主存档 <id>.json 持久化写穿磁盘');
  assert.equal(postCheck.archive.id, result.targetSessionId);
  assert.equal(postCheck.archive.kind, 'scheduling');
  assert.equal(postCheck.archive.endStatus, 'active');
});

test('#1147: two-phase persistence on postTurn failure records runId & deliveryPending:true; retry re-delivers with DAG create count === 1', async t => {
  const root = realpathSync.native(mkdtempSync(path.resolve('.design-dispatch-1147-retry-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);
  const planId = '2026-12-17-postturn-retry';
  writePlan(repo, planId, { status: 'confirmed', title: '投递失败幂等补投验证' });
  const rulesFile = writeDagRulesForDispatch(root, repo, { consoleDir: root });
  const runStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rawDagService = createDagService({ root, store: runStore });

  let dagCreateCalls = 0;
  const dagService = {
    ...rawDagService,
    async create(...args) {
      dagCreateCalls += 1;
      return rawDagService.create(...args);
    },
    async createOrStart(...args) {
      dagCreateCalls += 1;
      return rawDagService.createOrStart(...args);
    },
  };

  let postAttempts = 0;
  let failNextPost = true;
  const postedTurns = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [root], consoleDir: root, dagService },
    async postTurn(turn) {
      postAttempts += 1;
      if (failNextPost) {
        failNextPost = false;
        const err = new Error('Hub gateway temporary ECONNRESET');
        err.status = 502;
        throw err;
      }
      postedTurns.push(turn);
      return { event: 200 + postedTurns.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 600 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards: [], lines: [] };
    },
    async cancelRun() {},
  };

  const fakeDesign = fakeAcp({ permissions: [] });
  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    dagService,
    rulesFile,
    projectRoots: [root],
    consoleDir: root,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeDesign.child,
  });
  t.after(() => manager.dispose());

  const designSess = await manager.start({ kind: 'design', project: repo, prompt: '设计幂等补投' });
  await manager.approvePlan(designSess.id);
  const designRecord = manager.sessions.get(designSess.id);
  designRecord.artifacts = [{ path: `docs/dag-plans/${planId}.json`, at: '2026-12-17T10:00:00Z' }];

  const dispatchStore = createDesignDispatchStore({ root });

  // 第一次点击：建链成功，但首次 postTurn 失败
  const first = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });

  assert.equal(postAttempts, 1);
  assert.equal(dagCreateCalls, 1, '首次派发创建 1 条 DAG');
  assert.equal(runStore.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
  assert.equal(first.dispatched, false);
  assert.equal(first.recoverable, true, '首次 postTurn 失败必须返回明确可恢复状态');
  assert.equal(first.deliveryPending, true);
  assert.ok(first.runId, '可恢复状态必须携带已建 runId');
  assert.ok(first.targetSessionId, '可恢复状态必须携带 targetSessionId');
  assert.equal(first.designDispatch.deliveryPending, true);
  assert.equal(first.designDispatch.existingRunId, first.runId);
  assert.equal(first.designDispatch.ready, true, '投递待重试时按钮保持可点击补投');

  // 核验 design-dispatches.json 已落盘 pending 记录与 runId
  const persistedPending = JSON.parse(readFileSync(path.join(root, 'design-dispatches.json'), 'utf8'));
  const pendingEntries = Object.values(persistedPending.byKey || {});
  assert.equal(pendingEntries.length, 1);
  assert.equal(pendingEntries[0].planId, planId);
  assert.equal(pendingEntries[0].runId, first.runId);
  assert.equal(pendingEntries[0].targetSessionId, first.targetSessionId);
  assert.equal(pendingEntries[0].deliveryStatus, 'pending');
  assert.ok(pendingEntries[0].updatedAt);

  // 主存档 <targetSessionId>.json 即使首轮 postTurn 失败也已在磁盘可见
  const mainArchivePath = path.join(root, 'console-sessions', `${first.targetSessionId}.json`);
  assert.equal(existsSync(mainArchivePath), true, '首轮 postTurn 失败后主存档依然已在磁盘可见');

  // 第二次点击：仅幂等补投口令，绝不重复创建第二条 DAG
  const second = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });

  assert.equal(second.ok, true);
  assert.equal(second.dispatched, true);
  assert.equal(second.deliveryPending, false);
  assert.equal(second.runId, first.runId);
  assert.equal(second.targetSessionId, first.targetSessionId);
  assert.equal(second.designDispatch.dispatched, true);
  assert.equal(second.designDispatch.deliveryPending, false);
  assert.equal(second.designDispatch.existingRunId, first.runId);
  assert.equal(dagCreateCalls, 1, '二次点击仅补投口令，DAG 创建计数必须严格保持 1');
  assert.equal(runStore.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
  assert.equal(postedTurns.length, 1, '补投成功仅实际送达 1 条启动通知');

  // 核验 design-dispatches.json 已更新为 delivered
  const persistedDelivered = JSON.parse(readFileSync(path.join(root, 'design-dispatches.json'), 'utf8'));
  const deliveredEntries = Object.values(persistedDelivered.byKey || {});
  assert.equal(deliveredEntries.length, 1);
  assert.equal(deliveredEntries[0].deliveryStatus, 'delivered');
  assert.equal(deliveredEntries[0].runId, first.runId);

  // 第三次点击：已 delivered 走幂等返回，不再发消息也不再建链
  const third = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });
  assert.equal(third.ok, true);
  assert.equal(third.idempotent, true);
  assert.equal(third.dispatched, true);
  assert.equal(dagCreateCalls, 1);
  assert.equal(postedTurns.length, 1);
});

test('#1147: pending delivery falls back to new scheduling session if original target closed, without creating second DAG', async t => {
  const root = realpathSync.native(mkdtempSync(path.resolve('.design-dispatch-1147-retarget-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);
  const planId = '2026-12-17-retarget-closed';
  writePlan(repo, planId, { status: 'confirmed', title: '目标已关转投新会话验证' });
  const rulesFile = writeDagRulesForDispatch(root, repo, { consoleDir: root });
  const runStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rawDagService = createDagService({ root, store: runStore });

  let dagCreateCalls = 0;
  const dagService = {
    ...rawDagService,
    async create(...args) {
      dagCreateCalls += 1;
      return rawDagService.create(...args);
    },
    async createOrStart(...args) {
      dagCreateCalls += 1;
      return rawDagService.createOrStart(...args);
    },
  };

  let failTurn2 = true;
  const postedTurns = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [root], consoleDir: root, dagService },
    async postTurn(turn) {
      if (turn.turn === 2 && failTurn2) {
        failTurn2 = false;
        const err = new Error('Hub transient error on turn 2');
        err.status = 502;
        throw err;
      }
      postedTurns.push(turn);
      return { event: 300 + postedTurns.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 700 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards: [], lines: [] };
    },
    async cancelRun() {},
  };

  const fakeDesign = fakeAcp({ permissions: [] });
  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    dagService,
    rulesFile,
    projectRoots: [root],
    consoleDir: root,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeDesign.child,
  });
  t.after(() => manager.dispose());

  // 1. 启动活跃调度会话 S1 与已放行设计会话
  const s1 = await manager.start({ kind: 'scheduling', project: repo, prompt: '已有调度会话' });
  const designSess = await manager.start({ kind: 'design', project: repo, prompt: '设计转投' });
  await manager.approvePlan(designSess.id);
  manager.sessions.get(designSess.id).artifacts = [{ path: `docs/dag-plans/${planId}.json`, at: '2026-12-17T10:00:00Z' }];

  const dispatchStore = createDesignDispatchStore({ root });
  // 2. 首次派发命中 S1：建链成功，但 S1 的 turn 2 postTurn 失败
  const first = await dispatchDesignPlan({ sessions: manager, sessionId: designSess.id, store: dispatchStore, planId });
  assert.equal(first.dispatched, false);
  assert.equal(first.recoverable, true);
  assert.equal(first.deliveryPending, true);
  assert.equal(first.targetSessionId, s1.id);
  assert.equal(dagCreateCalls, 1);

  // 3. 在二次点击前关闭 S1
  await manager.close(s1.id);

  // 4. 二次点击：S1 已关闭 → 转投新开调度会话 S2，且绝不重复创建第二条 DAG
  const second = await dispatchDesignPlan({ sessions: manager, sessionId: designSess.id, store: dispatchStore, planId });
  assert.equal(second.ok, true);
  assert.equal(second.dispatched, true);
  assert.equal(second.deliveryPending, false);
  assert.equal(second.created, true);
  assert.notEqual(second.targetSessionId, s1.id);
  assert.equal(second.runId, first.runId);
  assert.equal(dagCreateCalls, 1, '转投新开会话补投时绝不创建第二条 DAG');
  assert.equal(runStore.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
  assert.equal(postedTurns.at(-1).sessionId, second.targetSessionId);
});

test('#1146 rework: dispatching approved unmarked plan creates real DAG run; manual passphrase on unmarked plan still rejected', async t => {
  const root = realpathSync.native(mkdtempSync(path.resolve('.design-dispatch-1146-real-dag-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);
  const planId = '2026-12-17-unmarked-dispatch';
  mkdirSync(path.join(repo, 'docs', 'dag-plans'), { recursive: true });
  writeFileSync(path.join(repo, 'docs', 'dag-plans', `${planId}.json`), JSON.stringify({
    plan_id: planId,
    title: '未写 status 字段但已放行的真实派发计划',
    nodes: [
      {
        id: 'backend-node',
        title: '后端改动',
        depends_on: [],
        contract: {
          input: '需求输入',
          output: '完成实现',
          error_behavior: '失败报错',
          acceptance_example: 'npm test 通过',
          files: ['src/demo.mjs'],
        },
      },
    ],
  }, null, 2));

  const rulesFile = writeDagRulesForDispatch(root, repo, { consoleDir: root });
  const runStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const rawDagService = createDagService({ root, store: runStore });

  let dagCreateCalls = 0;
  const dagService = {
    ...rawDagService,
    async create(...args) {
      dagCreateCalls += 1;
      return rawDagService.create(...args);
    },
  };

  const postedTurns = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [root], consoleDir: root, dagService },
    async postTurn(turn) {
      postedTurns.push(turn);
      return { event: 400 + postedTurns.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 800 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards: [], lines: [] };
    },
    async cancelRun() {},
  };

  const fakeDesign = fakeAcp({ permissions: [] });
  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    dagService,
    rulesFile,
    projectRoots: [root],
    consoleDir: root,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeDesign.child,
  });
  t.after(() => manager.dispose());

  // 1) 未经放行设计会话、在普通调度会话手输口令仍必须因 PLAN_NOT_CONFIRMED 拒建链
  const manualSched = await manager.start({
    kind: 'scheduling',
    project: repo,
    prompt: `按已确认计划 docs/dag-plans/${planId}.json 建链派发。`,
  });
  assert.equal(manualSched.passphraseDag?.ok, false);
  assert.equal(manualSched.passphraseDag?.code, 'PLAN_NOT_CONFIRMED');
  assert.equal(dagCreateCalls, 0);
  assert.equal(runStore.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 0);

  // 2) 已放行设计会话点击派发：真实建链、runId 非空、写入 delivered 且不发预检失败提示
  const designSess = await manager.start({ kind: 'design', project: repo, prompt: '设计未标状态计划' });
  await manager.approvePlan(designSess.id);
  manager.sessions.get(designSess.id).artifacts = [{ path: `docs/dag-plans/${planId}.json`, at: '2026-12-17T10:00:00Z' }];

  const dispatchStore = createDesignDispatchStore({ root });
  const beforeTurns = postedTurns.length;
  const result = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });

  assert.equal(result.ok, true);
  assert.equal(result.dispatched, true);
  assert.equal(result.deliveryStatus, 'delivered');
  assert.equal(result.deliveryPending, false);
  assert.ok(result.runId, '兼容计划实际派发必须产出真实 runId，绝不能是 null');
  assert.equal(result.existingRunId, result.runId);
  assert.equal(dagCreateCalls, 1, '兼容计划必须真实调用 dagService.create 建链');
  const rootRuns = runStore.listRuns().filter(r => r.nodeId === ROOT_NODE);
  assert.equal(rootRuns.length, 1);
  assert.equal(rootRuns[0].runId, result.runId);
  assert.equal(rootRuns[0].planId, planId);

  const dispatchTurn = postedTurns[beforeTurns];
  assert.ok(dispatchTurn, '应向目标调度会话投递启动通知');
  const ctxMatch = dispatchTurn.text.match(/本轮完整资料（[^）]+）：([^\n；]+\.md)/);
  assert.ok(ctxMatch, '启动通知应附带本轮资料文件路径');
  const ctxText = readFileSync(ctxMatch[1], 'utf8');
  assert.doesNotMatch(ctxText, /口令预检未自动建链/, '已成功建链不应注入预检失败上下文');
  assert.match(ctxText, /口令预检已自动建链/, '本轮资料应包含已自动建链提示');
  assert.match(ctxText, new RegExp(result.runId), '本轮资料应包含真实 runId');

  const persisted = JSON.parse(readFileSync(path.join(root, 'design-dispatches.json'), 'utf8'));
  const entries = Object.values(persisted.byKey || {});
  assert.equal(entries.length, 1);
  assert.equal(entries[0].deliveryStatus, 'delivered');
  assert.equal(entries[0].runId, result.runId);

  // 3) 再次派发走幂等，不重复建链也不重复发消息
  const dup = await dispatchDesignPlan({
    sessions: manager,
    sessionId: designSess.id,
    store: dispatchStore,
    planId,
  });
  assert.equal(dup.idempotent, true);
  assert.equal(dup.runId, result.runId);
  assert.equal(dagCreateCalls, 1);
  assert.equal(postedTurns.length, beforeTurns + 1);
});

test('#1146 rework: passphraseDag.ok === false rejects dispatch without persisting delivered, allowing retry once blocker is cleared', async t => {
  const root = realpathSync.native(mkdtempSync(path.resolve('.design-dispatch-reject-fail-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-project');
  initGitRepo(repo);
  const planId = '2026-12-17-precheck-reject';
  writePlan(repo, planId, { status: 'confirmed', title: '预检失败不得落 delivered 验证' });

  // 故意先写缺 DAG 消费者规则的 rules.json，触发 DAG_WIRING_REQUIRED（passphraseDag.ok === false）
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [],
  }));

  const runStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({ root, store: runStore });

  const postedTurns = [];
  const hubAdapter = {
    hubConfig: { root, rulesFile, sourceKey: 'src-secret', sourceName: 'local', projectRoots: [root], consoleDir: root, dagService },
    async postTurn(turn) {
      postedTurns.push(turn);
      return { event: 500 + postedTurns.length, duplicate: false, routed: ['调度会话执行'], paused: [] };
    },
    async readStatus({ eventId }) {
      return { event: eventId, routed: ['调度会话执行'], paused: [], runs: [{ run: 900 + eventId, rule: '调度会话执行', state: 'claimed', attempts: 1, error: null }] };
    },
    async readState() {
      return { runs: [], cards: [], lines: [] };
    },
    async cancelRun() {},
  };

  const fakeDesign = fakeAcp({ permissions: [] });
  const manager = new SchedulingSessionManager({
    cwd: root,
    archiveRoot: root,
    hubScheduling: hubAdapter,
    dagService,
    rulesFile,
    projectRoots: [root],
    consoleDir: root,
    adapterPath: '/fixed/acp.js',
    spawnFn: () => fakeDesign.child,
  });
  t.after(() => manager.dispose());

  const sched = await manager.start({ kind: 'scheduling', project: repo, prompt: '已有调度会话' });
  const designSess = await manager.start({ kind: 'design', project: repo, prompt: '设计预检失败场景' });
  await manager.approvePlan(designSess.id);
  manager.sessions.get(designSess.id).artifacts = [{ path: `docs/dag-plans/${planId}.json`, at: '2026-12-17T10:00:00Z' }];

  const dispatchStore = createDesignDispatchStore({ root });
  const beforeTurns = postedTurns.length;

  // 1) 建链预检失败（DAG_WIRING_REQUIRED）：必须明确拒绝，绝不写入 delivered，也不向调度会话发误导消息
  await assert.rejects(
    () => dispatchDesignPlan({ sessions: manager, sessionId: designSess.id, store: dispatchStore, planId }),
    err => {
      assert.equal(err.status, 409);
      assert.match(err.message, /DAG_WIRING_REQUIRED|派发建链失败/);
      return true;
    },
  );
  assert.equal(postedTurns.length, beforeTurns, '建链预检被拒时不得向调度会话投递启动通知');
  assert.equal(existsSync(path.join(root, 'design-dispatches.json')), false, '建链失败不得写入 design-dispatches.json');

  const readinessAfterFail = evaluateDesignDispatchReadiness(manager.sessions.get(designSess.id), { store: dispatchStore, planId });
  assert.equal(readinessAfterFail.ready, true, '预检失败未落 delivered，修复阻塞后必须仍可再次点击派发');
  assert.equal(readinessAfterFail.dispatched, false);

  // 2) 补齐 DAG 消费者规则后重试：同一计划可重新派发并真实建链
  writeDagRulesForDispatch(root, repo, { consoleDir: root });
  const retried = await dispatchDesignPlan({ sessions: manager, sessionId: designSess.id, store: dispatchStore, planId });
  assert.equal(retried.ok, true);
  assert.equal(retried.dispatched, true);
  assert.equal(retried.targetSessionId, sched.id);
  assert.ok(retried.runId, '修复阻塞后重试必须建出真实 runId');
  assert.equal(runStore.listRuns().filter(r => r.nodeId === ROOT_NODE).length, 1);
  assert.equal(postedTurns.length, beforeTurns + 1);

  // 3) 无在途调度会话（走 #startHubSession 路径）且预检失败（如项目已有另一条活跃 DAG → CONFLICT）：
  // 同样必须拒绝且不发 Hub 消息、不落 delivered、不留 active 幽灵会话
  await manager.close(sched.id);
  const planId2 = '2026-12-17-precheck-conflict';
  writePlan(repo, planId2, { status: 'confirmed', title: '冲突计划不得落 delivered' });
  manager.sessions.get(designSess.id).artifacts = [{ path: `docs/dag-plans/${planId2}.json`, at: '2026-12-17T11:00:00Z' }];
  const turnsBeforeConflict = postedTurns.length;
  await assert.rejects(
    () => dispatchDesignPlan({ sessions: manager, sessionId: designSess.id, store: dispatchStore, planId: planId2 }),
    err => {
      assert.equal(err.status, 409);
      assert.match(err.message, /CONFLICT|派发建链失败/);
      return true;
    },
  );
  assert.equal(postedTurns.length, turnsBeforeConflict, '新建调度会话路径预检被拒时不得发 Hub 消息');
  const conflictReadiness = evaluateDesignDispatchReadiness(manager.sessions.get(designSess.id), { store: dispatchStore, planId: planId2 });
  assert.equal(conflictReadiness.ready, true, 'CONFLICT 拒绝后未落 delivered，仍可稍后重试');
  assert.equal(conflictReadiness.dispatched, false);
});
