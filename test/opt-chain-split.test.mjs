// 双模式挑战编排拆分（challenge-and-source-audit）：
// 覆盖 evaluateDesignChallengeReadiness 完整灰/绿矩阵、双模式提示词边界、
// 高价值存活发卡 + 批准建 DAG、无发现静默归档、以及网页/移动端 HTTP API 与口头兼容触发。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  buildOptStagePrompt,
  buildSourceAuditDagPlan,
  evaluateDesignChallengeReadiness,
  optKey,
  parseSourceAuditOutcome,
  selectOptChainRoster,
} from '../src/opt-chain.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { validateDag } from '../src/dag.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];

function mkSession(overrides = {}) {
  return {
    id: 'sess-design-1',
    kind: 'design',
    status: 'idle',
    planApproved: false,
    project: process.cwd(),
    cwd: process.cwd(),
    decisions: [
      { id: 'd1', question: '运行方式？', status: 'chosen', chosen: { option: '后台体检' } },
    ],
    messages: [
      { role: 'user', text: '设计一个双模式挑战编排方案' },
      {
        role: 'agent',
        text: '# PRD 方案草案\n\n## 目标\n拆分为设计挑战与后台源码体检。\n\n## 成功标准\n1. 按钮按条件灰/绿。\n\n```json\n{"product-spec":{"goal":"dual-mode","acceptance":"npm test"}}\n```',
      },
    ],
    ...overrides,
  };
}

function fixture(t) {
  const root = mkdtempSync(path.resolve('.opt-chain-split-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('evaluateDesignChallengeReadiness covers full grey/green matrix and digest refresh', () => {
  const env = { platforms: PLATFORMS, chains: [] };

  // 1. All conditions met -> green
  const ready = evaluateDesignChallengeReadiness(mkSession(), env);
  assert.equal(ready.ready, true);
  assert.equal(ready.color, 'green');
  assert.equal(ready.status, 'ready');
  assert.equal(ready.platformMode, 'tri-platform');
  assert.ok(ready.digest && ready.digest.length >= 16);
  assert.match(ready.reason, /适合|就绪/);

  // 2. Non-design session -> grey
  const nonDesign = evaluateDesignChallengeReadiness(mkSession({ kind: 'normal' }), env);
  assert.equal(nonDesign.ready, false);
  assert.equal(nonDesign.color, 'grey');
  assert.match(nonDesign.reason, /设计会话/);

  // 3. Closed / error session -> grey
  const closed = evaluateDesignChallengeReadiness(mkSession({ status: 'closed' }), env);
  assert.equal(closed.ready, false);
  assert.equal(closed.color, 'grey');
  assert.match(closed.reason, /关闭|异常/);

  // 4. Plan not yet formed -> grey
  const draft = evaluateDesignChallengeReadiness(mkSession({
    messages: [
      { role: 'user', text: '先随便聊聊想法' },
      { role: 'agent', text: '好的，请告诉我你的核心诉求是什么？' },
    ],
  }), env);
  assert.equal(draft.ready, false);
  assert.equal(draft.color, 'grey');
  assert.match(draft.reason, /未成型|PRD|设计稿/);

  // 5. Unresolved decision cards -> grey
  const pendingDecision = evaluateDesignChallengeReadiness(mkSession({
    decisions: [{ id: 'd2', question: '是否上线？', status: 'pending' }],
  }), env);
  assert.equal(pendingDecision.ready, false);
  assert.equal(pendingDecision.color, 'grey');
  assert.match(pendingDecision.reason, /未决.*决策卡/);

  // 6. Active challenge running -> grey + running steps
  const running = evaluateDesignChallengeReadiness(mkSession(), {
    platforms: PLATFORMS,
    chains: [{
      id: 'opt-111111111111111111111111',
      mode: 'design-challenge',
      session: 'sess-design-1',
      status: 'active',
      stage: 'falsify',
      round: 1,
      planDigest: ready.digest,
      roster: selectOptChainRoster({ platforms: PLATFORMS }),
      evidence: [{ stage: 'explore', round: 1, summary: '提出 4 条漏项' }],
    }],
  });
  assert.equal(running.ready, false);
  assert.equal(running.color, 'grey');
  assert.equal(running.status, 'running');
  assert.equal(running.stage, 'falsify');
  assert.equal(running.round, 1);
  assert.equal(running.steps.length, 3);
  assert.equal(running.steps[0].state, 'done');
  assert.equal(running.steps[1].state, 'now');
  assert.equal(running.steps[2].state, 'pending');
  assert.match(running.reason, /运行中/);

  // 7. Same plan version already challenged -> grey + done
  const doneChains = [{
    id: 'opt-222222222222222222222222',
    mode: 'design-challenge',
    session: 'sess-design-1',
    status: 'done',
    stage: 'verify',
    round: 1,
    planDigest: ready.digest,
    roster: selectOptChainRoster({ platforms: PLATFORMS }),
    evidence: [
      { stage: 'explore', round: 1, summary: '质疑' },
      { stage: 'falsify', round: 1, summary: 'OPT-VERDICT: CONVERGED' },
      { stage: 'verify', round: 1, summary: '复核完成' },
    ],
  }];
  const alreadyDone = evaluateDesignChallengeReadiness(mkSession(), { platforms: PLATFORMS, chains: doneChains });
  assert.equal(alreadyDone.ready, false);
  assert.equal(alreadyDone.color, 'grey');
  assert.equal(alreadyDone.status, 'done');
  assert.match(alreadyDone.reason, /已.*挑战/);

  // 8. After plan revision -> digest changes -> turns green again
  const revisedSession = mkSession({
    messages: [
      ...mkSession().messages,
      { role: 'agent', text: '# PRD 方案草案 v2\n\n## 目标\n补充异常处理与性能预算。\n\n## 成功标准\n全部通过。' },
    ],
  });
  const afterRevision = evaluateDesignChallengeReadiness(revisedSession, { platforms: PLATFORMS, chains: doneChains });
  assert.notEqual(afterRevision.digest, ready.digest);
  assert.equal(afterRevision.ready, true);
  assert.equal(afterRevision.color, 'green');
  assert.equal(afterRevision.status, 'ready');

  // 9. Plan already approved -> grey
  const approved = evaluateDesignChallengeReadiness(mkSession({ planApproved: true }), env);
  assert.equal(approved.ready, false);
  assert.equal(approved.color, 'grey');
  assert.match(approved.reason, /已放行/);

  // 10. No usable platform -> grey
  const noPlatform = evaluateDesignChallengeReadiness(mkSession(), {
    platforms: PLATFORMS.map(p => ({ ...p, verdict: 'broken' })),
    chains: [],
  });
  assert.equal(noPlatform.ready, false);
  assert.equal(noPlatform.color, 'grey');
  assert.equal(noPlatform.platformMode, 'unavailable');
  assert.match(noPlatform.reason, /无可用平台|暂无可用/);

  // 11. Single platform -> green with honest single-platform mode
  const single = evaluateDesignChallengeReadiness(mkSession(), { platforms: [PLATFORMS[2]], chains: [] });
  assert.equal(single.ready, true);
  assert.equal(single.color, 'green');
  assert.equal(single.platformMode, 'single-platform');
});

test('dual-mode buildOptStagePrompt enforces strict boundaries for design-challenge vs source-audit', () => {
  const roster = selectOptChainRoster({ platforms: PLATFORMS });
  const designChain = {
    id: 'opt-aaaaaaaaaaaaaaaaaaaaaaaa',
    mode: 'design-challenge',
    session: 'sess-1',
    project: process.cwd(),
    stage: 'explore',
    round: 1,
    request: { mode: 'design-challenge', goal: '挑战当前 PRD 与交互方案' },
    roster,
    evidence: [],
  };
  const designExplore = buildOptStagePrompt(designChain);
  assert.match(designExplore, /设计.*挑战|需求边界|交互漏项/);
  assert.match(designExplore, /禁止写业务代码/);
  assert.match(designExplore, /放行/);
  assert.doesNotMatch(designExplore, /【产品决策卡】|product-spec/);

  const designVerify = buildOptStagePrompt({ ...designChain, stage: 'verify' });
  assert.match(designVerify, /拆解粒度|可测试性/);

  const auditChain = {
    id: 'opt-bbbbbbbbbbbbbbbbbbbbbbbb',
    mode: 'source-audit',
    backgroundAudit: true,
    session: null,
    project: process.cwd(),
    stage: 'verify',
    round: 1,
    directions: ['speed', 'cost'],
    request: { mode: 'source-audit', goal: '全量代码提速与降本排查', directions: ['speed', 'cost'] },
    roster,
    evidence: [],
  };
  const auditVerify = buildOptStagePrompt(auditChain);
  assert.match(auditVerify, /源码.*体检|高价值存活/);
  assert.match(auditVerify, /OPT-AUDIT-STATUS/);
  assert.match(auditVerify, /绝不.*建 DAG|禁止写业务代码/);
  assert.doesNotMatch(auditVerify, /【产品决策卡】|product-spec/);
});

test('parseSourceAuditOutcome and buildSourceAuditDagPlan produce valid DAG plan with integration-review', () => {
  const withFindings = parseSourceAuditOutcome({
    status: 'done',
    evidence: [{
      stage: 'verify',
      round: 1,
      summary: [
        'OPT-AUDIT-STATUS: FINDINGS',
        '```opt-audit-findings',
        JSON.stringify({
          rejectedCount: 3,
          findings: [
            { title: '按干净提交缓存已通过的测试结果', benefit: '重复验测耗时下降 70%', risk: '低', files: ['src/test-cache.mjs'] },
            { title: '轮询热点改为增量游标读取', benefit: 'I/O 减半', risk: '低', files: ['src/poller.mjs'] },
          ],
        }),
        '```',
      ].join('\n'),
    }],
  });
  assert.equal(withFindings.hasHighValue, true);
  assert.equal(withFindings.findings.length, 2);
  assert.equal(withFindings.rejectedCount, 3);

  const plan = buildSourceAuditDagPlan({ id: 'opt-abcdef1234567890abcdef12', project: '/work/demo' }, withFindings);
  assert.equal(plan.nodes.length, 3, '2 findings + 1 integration-review');
  assert.equal(plan.nodes[2].id, 'integration-review');
  assert.equal(plan.nodes[2].integration_review, true);
  assert.deepEqual(plan.nodes[2].contract.files, []);
  const dagCheck = validateDag(plan.nodes);
  assert.equal(dagCheck.valid, true, dagCheck.errors.join('; '));

  const noneOutcome = parseSourceAuditOutcome({
    status: 'done',
    evidence: [{ stage: 'verify', round: 1, summary: 'OPT-AUDIT-STATUS: NONE\n所有假设均被证伪，无高价值存活项。' }],
  });
  assert.equal(noneOutcome.hasHighValue, false);
  assert.deepEqual(noneOutcome.findings, []);
});

test('sweeper source-audit: high-value findings emit pending card without auto-DAG; approval creates DAG; no findings silently archive', async t => {
  const root = fixture(t);
  const events = [];
  const runs = new Map();
  const wakes = [];
  const cards = [];
  const createdDags = [];
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-baseline',
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async (id, text) => wakes.push({ id, text }),
    postCard: async card => { cards.push(card); return { id: `audit-card-${cards.length}` }; },
  });

  const finishStage = summary => {
    const event = events.at(-1);
    const detail = JSON.parse(event.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(event.id)}.result.json`),
      JSON.stringify({ eventId: event.id, platform: detail.platform, model: detail.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
  };

  // Flow A: High-value surviving findings -> pending approval card, NO auto DAG, owner approves -> DAG created
  const chainA = await sweeper.register({
    session: null,
    project: process.cwd(),
    mode: 'source-audit',
    backgroundAudit: true,
    directions: ['speed', 'cost'],
    request: { mode: 'source-audit', goal: '全面源码提速与降本体检', directions: ['speed', 'cost'] },
  });
  assert.equal(chainA.mode, 'source-audit');
  assert.equal(chainA.session, null);
  assert.equal(events.length, 1);

  finishStage('候选 1：增量游标读取\n候选 2：干净快照测试缓存');
  await sweeper.sweep();
  finishStage('OPT-VERDICT: CONVERGED\n存活 2 项，证伪 1 项');
  await sweeper.sweep();
  finishStage([
    'OPT-AUDIT-STATUS: FINDINGS',
    '```opt-audit-findings',
    JSON.stringify({
      rejectedCount: 1,
      findings: [
        { title: '增量游标读取', benefit: '后台 I/O 减半', risk: '低', files: ['src/cursor.mjs'] },
      ],
    }),
    '```',
  ].join('\n'));
  await sweeper.sweep();

  assert.equal(cards.length, 1, 'high-value surviving items must emit confirmation card');
  assert.equal(createdDags.length, 0, 'must NOT create DAG before owner clicks approve');
  assert.equal(wakes.length, 0, 'session-less background audit should not wake any session');

  const afterAudit = sweeper.list();
  const auditA = afterAudit.find(c => c.id === chainA.id);
  assert.equal(auditA.approvalState, 'pending');
  assert.equal(auditA.archivedSilent, false);
  assert.equal(auditA.auditOutcome.findings.length, 1);

  // Owner clicks approve -> creates DAG once (idempotent on repeat)
  const approved = await sweeper.approveSourceAudit(chainA.id, {
    approve: true,
    by: '主人',
    source: 'web',
    createDag: async (chain, plan) => {
      createdDags.push({ chainId: chain.id, plan });
      return { runId: 'dagrun-opt-1', planId: plan.plan_id };
    },
  });
  assert.equal(approved.approvalState, 'approved');
  assert.equal(approved.dagRunId, 'dagrun-opt-1');
  assert.equal(createdDags.length, 1);

  const repeatApprove = await sweeper.approveSourceAudit(chainA.id, {
    approve: true,
    createDag: async () => { createdDags.push({ duplicate: true }); return { runId: 'dagrun-dup' }; },
  });
  assert.equal(repeatApprove.dagRunId, 'dagrun-opt-1');
  assert.equal(createdDags.length, 1, 'repeat approval must be idempotent');

  // Flow B: No high-value findings -> silent archive, NO card, NO DAG
  const chainB = await sweeper.register({
    session: null,
    project: process.cwd(),
    mode: 'source-audit',
    backgroundAudit: true,
    directions: ['slim'],
    request: { mode: 'source-audit', goal: '代码瘦身体检', directions: ['slim'] },
  });
  finishStage('初步检查 2 处疑似冗余');
  await sweeper.sweep();
  finishStage('OPT-VERDICT: CONVERGED\n2 处均为边界保护，已全部证伪');
  await sweeper.sweep();
  finishStage('OPT-AUDIT-STATUS: NONE\n所有候选均被证伪，无高价值存活项。');
  await sweeper.sweep();

  assert.equal(cards.length, 1, 'no-finding audit must NOT emit confirmation card');
  const auditB = sweeper.list().find(c => c.id === chainB.id);
  assert.equal(auditB.status, 'done');
  assert.equal(auditB.archivedSilent, true);
  assert.equal(auditB.approvalState, 'archived-silent');
  assert.equal(auditB.reported, true);
  assert.ok(existsSync(auditB.evidencePath), 'full read-only report preserved in history');
});

test('HTTP API (web + mobile): readiness annotation, design-challenge trigger, source-audit lifecycle and verbal compatibility', async t => {
  const root = fixture(t);
  const repo = path.join(root, 'demo-project');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: {},
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(async () => { await close(hub.server); });

  const sentMessages = [];
  const designReady = mkSession({ id: 'sess-ready', project: repo, cwd: repo });
  const designGrey = mkSession({
    id: 'sess-grey',
    project: repo,
    cwd: repo,
    decisions: [{ id: 'd-open', question: '待决策', status: 'pending' }],
  });
  const normalSess = { id: 'sess-normal', kind: 'normal', status: 'idle', project: repo, cwd: repo, messages: [] };
  const sessions = {
    async list() { return [designReady, designGrey, normalSess]; },
    async listArchived() { return []; },
    async send(id, text) { sentMessages.push({ id, text }); return { id }; },
    async restoreFromHub() {},
    dispose() {},
  };

  const events = [];
  const runs = new Map();
  const createdDags = [];
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-hash',
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async () => {},
  });

  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const binding = deviceAuth.createBinding('admin', { origin: 'http://127.0.0.1' });
  const bound = deviceAuth.bindDevice({ token: binding.token, name: 'Test Phone', platform: 'android' });
  const deviceToken = bound.deviceToken;

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret-owner',
    root,
    rulesFile,
    projectRoots: [root],
    deviceAuth,
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    sourceAuditCreateDag: async (chain, plan) => {
      createdDags.push({ chainId: chain.id, project: chain.project, planId: plan.plan_id });
      return { runId: 'dagrun-approved-99', planId: plan.plan_id };
    },
  }, sessions);
  const baseUrl = await listen(server);
  t.after(async () => { await close(server); });

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
  const mobileHeaders = { 'content-type': 'application/json', 'x-console-request': '1', 'x-device-token': deviceToken };

  // 1. GET /api/scheduling-sessions annotates designChallenge on design sessions
  const listRes = await fetch(`${baseUrl}/api/scheduling-sessions`);
  const list = await listRes.json();
  const readyView = list.find(s => s.id === 'sess-ready');
  const greyView = list.find(s => s.id === 'sess-grey');
  const normalView = list.find(s => s.id === 'sess-normal');
  assert.equal(readyView.designChallenge.ready, true);
  assert.equal(readyView.designChallenge.color, 'green');
  assert.equal(greyView.designChallenge.ready, false);
  assert.equal(greyView.designChallenge.color, 'grey');
  assert.equal(normalView.designChallenge, undefined);

  // 2. Reject starting design challenge on grey session (409)
  const badStart = await fetch(`${baseUrl}/api/scheduling-sessions/sess-grey/design-challenge`, {
    method: 'POST', headers: webHeaders, body: '{}',
  });
  assert.equal(badStart.status, 409);

  // 3. Start design challenge on green session (201) -> switches to running (grey), planApproved stays false
  const okStart = await fetch(`${baseUrl}/api/scheduling-sessions/sess-ready/design-challenge`, {
    method: 'POST', headers: webHeaders, body: '{}',
  });
  assert.equal(okStart.status, 201);
  const started = await okStart.json();
  assert.equal(started.chain.mode, 'design-challenge');
  assert.equal(designReady.planApproved, false, 'design challenge must NEVER auto-approve plan');

  const afterStartList = await (await fetch(`${baseUrl}/api/scheduling-sessions`)).json();
  const runningView = afterStartList.find(s => s.id === 'sess-ready');
  assert.equal(runningView.designChallenge.ready, false);
  assert.equal(runningView.designChallenge.status, 'running');

  // 4. Start background source audit from Overview (web) & check GET /api/source-audits
  const badProject = await fetch(`${baseUrl}/api/source-audits`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ project: '/nonexistent/repo' }),
  });
  assert.equal(badProject.status, 400);

  const auditRes = await fetch(`${baseUrl}/api/source-audits`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ project: repo, directions: ['speed', 'slim'], note: '查构建耗时' }),
  });
  assert.equal(auditRes.status, 201);
  const auditStarted = await auditRes.json();
  assert.equal(auditStarted.audit.mode, 'source-audit');
  assert.equal(auditStarted.audit.status, 'active');

  const auditsJson = await (await fetch(`${baseUrl}/api/source-audits`)).json();
  assert.equal(auditsJson.active.length, 1);

  // Complete the 3 stages of this source audit with high-value surviving item
  for (const summary of [
    '发现测试重复执行',
    'OPT-VERDICT: CONVERGED\n存活 1 项',
    'OPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n{"rejectedCount":2,"findings":[{"title":"复用测试缓存","benefit":"耗时减半","risk":"低","files":["src/cache.mjs"]}]}\n```',
  ]) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }

  // Mobile relay sees the pending approval card
  const mobileAudits = await (await fetch(`${baseUrl}/api/mobile/api/source-audits`, {
    headers: { 'x-device-token': deviceToken },
  })).json();
  assert.equal(mobileAudits.pendingCards.length, 1);
  assert.equal(createdDags.length, 0);

  // Mobile owner approves the card -> DAG created!
  const approveRes = await fetch(`${baseUrl}/api/mobile/source-audits/${encodeURIComponent(auditStarted.audit.id)}/decision`, {
    method: 'POST', headers: mobileHeaders, body: JSON.stringify({ action: 'approve' }),
  });
  assert.equal(approveRes.status, 200);
  const approveBody = await approveRes.json();
  assert.equal(approveBody.audit.approvalState, 'approved');
  assert.equal(approveBody.dagRun.runId, 'dagrun-approved-99');
  assert.equal(createdDags.length, 1);

  // 5. Verbal compatibility: sending spoken source audit phrase in a session triggers background source audit
  const verbalRes = await fetch(`${baseUrl}/api/scheduling-sessions/sess-normal/messages`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ text: '帮我发起源码优化体检，重点提速和降本' }),
  });
  assert.equal(verbalRes.status, 200);
  assert.match(sentMessages.at(-1).text, /已转入项目级后台源码优化体检/);
  const afterVerbal = await (await fetch(`${baseUrl}/api/source-audits`)).json();
  assert.equal(afterVerbal.active.length, 1);
  assert.equal(afterVerbal.active[0].triggerSource, 'session-verbal');
});

test('failed design-challenge can be retried for the same planDigest while active/done remain idempotent', async t => {
  const root = fixture(t);
  let available = false;
  const events = [];
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: available ? PLATFORMS : [], settings: {}, detours: [] }),
    snapshot: async () => 'clean-baseline',
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async () => ({ runs: [] }),
    wake: async () => {},
  });
  const input = {
    session: 'sess-retry-1',
    project: process.cwd(),
    mode: 'design-challenge',
    planDigest: 'digest-v1-1234567890abcd',
    request: { mode: 'design-challenge', goal: '挑战当前方案', digest: 'digest-v1-1234567890abcd' },
  };
  // First attempt fails immediately (no usable platform)
  const failedChain = await sweeper.register(input);
  assert.equal(failedChain.status, 'failed');

  // Platform recovers -> retry for the EXACT same planDigest must create a fresh active chain
  available = true;
  const retried = await sweeper.register(input);
  assert.notEqual(retried.id, failedChain.id, 'retrying after failure must not return stale failed chain');
  assert.equal(retried.status, 'active');
  assert.equal(events.length, 1);

  // Double-click while active stays idempotent
  const dup = await sweeper.register(input);
  assert.equal(dup.id, retried.id);
  assert.equal(events.length, 1);
});

test('single-platform completed design-challenge reports honest reason without claiming cross-platform', () => {
  const singleEnv = { platforms: [PLATFORMS[2]], chains: [] };
  const ready = evaluateDesignChallengeReadiness(mkSession(), singleEnv);
  const doneSingle = evaluateDesignChallengeReadiness(mkSession(), {
    platforms: [PLATFORMS[2]],
    chains: [{
      id: 'opt-single1111111111111111',
      mode: 'design-challenge',
      session: 'sess-design-1',
      status: 'done',
      stage: 'falsify',
      round: 1,
      planDigest: ready.digest,
      roster: selectOptChainRoster({ platforms: [PLATFORMS[2]] }),
      evidence: [
        { stage: 'explore', round: 1, summary: '质疑' },
        { stage: 'falsify', round: 1, summary: 'OPT-VERDICT: CONVERGED' },
      ],
    }],
  });
  assert.equal(doneSingle.status, 'done');
  assert.doesNotMatch(doneSingle.reason, /跨平台/);
  assert.match(doneSingle.reason, /单平台/);
});

test('server design-challenge aligns designConfirm digest, rejects unwired platforms honestly, fails loud on register failure, and cleans orphan plan on DAG error', async t => {
  const root = fixture(t);
  const repo = path.join(root, 'demo-project');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  // Deliberately configure an agent WITHOUT opt-chain stage wiring rules
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(async () => { await close(hub.server); });

  // Session whose plan ONLY comes from designConfirm (no PRD markdown in messages)
  const confirmOnlyDesign = {
    id: 'sess-confirm-only',
    kind: 'design',
    status: 'idle',
    planApproved: false,
    project: repo,
    cwd: repo,
    decisions: [],
    messages: [
      { role: 'user', text: '做个界面设计稿' },
      { role: 'agent', text: '已生成设计预览，请查看上方卡片。' },
    ],
  };
  const fakeDesignConfirm = {
    annotate: list => list.map(s => (s.id === 'sess-confirm-only'
      ? { ...s, designConfirm: { status: 'confirmed', digest: 'design-digest-abc123', previewPath: 'docs/design/preview.html' } }
      : s)),
  };
  const sessions = {
    async list() { return [confirmOnlyDesign]; },
    async listArchived() { return []; },
    async send() { return { ok: true }; },
    async restoreFromHub() {},
    dispose() {},
  };

  // 1. Without optEnvironment override and without opt-chain stage wiring, GET must show grey (unavailable)
  const unwiredServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret-owner',
    root,
    rulesFile,
    projectRoots: [root],
    designConfirm: fakeDesignConfirm,
  }, sessions);
  const unwiredUrl = await listen(unwiredServer);
  t.after(async () => { await close(unwiredServer); });
  const unwiredList = await (await fetch(`${unwiredUrl}/api/scheduling-sessions`)).json();
  assert.equal(unwiredList[0].designChallenge.ready, false);
  assert.equal(unwiredList[0].designChallenge.color, 'grey');
  assert.equal(unwiredList[0].designChallenge.platformMode, 'unavailable');

  // 2. With optEnvironment platforms available, designConfirm-only session is green on GET AND succeeds on POST with matching digest
  const events = [];
  const runs = new Map();
  let failSnapshot = false;
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => {
      if (failSnapshot) throw new Error('无法读取 HEAD 提交');
      return 'clean-hash';
    },
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async () => {},
  });
  const fakeDagService = {
    async preview() { throw new Error('模拟 DAG 预览失败'); },
  };
  const wiredServer = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret-owner',
    root,
    rulesFile,
    projectRoots: [root],
    designConfirm: fakeDesignConfirm,
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    dagService: fakeDagService,
  }, sessions);
  const wiredUrl = await listen(wiredServer);
  t.after(async () => { await close(wiredServer); });
  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

  const wiredList = await (await fetch(`${wiredUrl}/api/scheduling-sessions`)).json();
  assert.equal(wiredList[0].designChallenge.ready, true);
  assert.equal(wiredList[0].designChallenge.color, 'green');
  const expectedDigest = wiredList[0].designChallenge.digest;

  // Immediate register failure (snapshot error) must NOT return 201
  failSnapshot = true;
  const failAuditRes = await fetch(`${wiredUrl}/api/source-audits`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ project: repo }),
  });
  assert.ok(failAuditRes.status >= 400, `immediate audit failure must return 4xx/5xx, got ${failAuditRes.status}`);
  const failChallengeRes = await fetch(`${wiredUrl}/api/scheduling-sessions/sess-confirm-only/design-challenge`, {
    method: 'POST', headers: webHeaders, body: '{}',
  });
  assert.ok(failChallengeRes.status >= 400, `immediate challenge failure must return 4xx/5xx, got ${failChallengeRes.status}`);

  // Snapshot succeeds -> POST design-challenge succeeds with exact matching digest
  failSnapshot = false;
  const okChallenge = await fetch(`${wiredUrl}/api/scheduling-sessions/sess-confirm-only/design-challenge`, {
    method: 'POST', headers: webHeaders, body: '{}',
  });
  assert.equal(okChallenge.status, 201);
  const okBody = await okChallenge.json();
  assert.equal(okBody.chain.planDigest, expectedDigest, 'POST must compute exact same digest including designConfirm');

  // 3. Approve source audit when dagService.preview fails -> must NOT leave orphan docs/dag-plans/source-audit-*.json
  const auditStart = await fetch(`${wiredUrl}/api/source-audits`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ project: repo }),
  });
  assert.equal(auditStart.status, 201);
  const auditId = (await auditStart.json()).audit.id;
  for (const summary of [
    '发现 1 处瓶颈',
    'OPT-VERDICT: CONVERGED\n存活 1 项',
    'OPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n{"rejectedCount":0,"findings":[{"title":"缓存读取","benefit":"提速","risk":"低","files":["src/a.mjs"]}]}\n```',
  ]) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }
  const failApprove = await fetch(`${wiredUrl}/api/source-audits/${encodeURIComponent(auditId)}/decision`, {
    method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'approve' }),
  });
  assert.ok(failApprove.status >= 400);
  const planSuffix = auditId.replace(/^opt-/, '').slice(0, 12);
  assert.equal(existsSync(path.join(repo, 'docs', 'dag-plans', `source-audit-${planSuffix}.json`)), false, 'failed DAG creation must clean up newly written plan file');
});
