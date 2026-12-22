import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SWEEP_STATE_FILE, createConsoleReviewDispatch, createPrReviewSweeper, recordRegisteredPr, registerPrForReview,
} from '../src/pr-review-sweep.mjs';
import { buildReviewRequest } from '../src/pr-review-chain.mjs';
import { loadConsoleConfig, readSessionCloseoutSetting, saveSessionCloseoutSetting } from '../src/config.mjs';
import { reconcileSessionCloseoutRule } from '../src/session-closeout.mjs';
import { pauseHubRule, resumeHubRule } from '../src/opt-chain.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { buildOptChainWiring } from '../src/opt-chain-wiring.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const T0 = Date.parse('2026-12-22T12:00:00Z');
const REVIEW_RULE = 'PR独立审阅';
const REWORK_RULE = 'PR返工';
const CLOSEOUT_RULE = '会话收口扫描';
const OPT_RULE = '优化编排巡检';
const enc = encodeURIComponent;

function makeRoot(t, { rules = [], configExtra = {}, hubUrl = 'http://127.0.0.1:1' } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'review-sweep-slim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ url: hubUrl, owner: 'owner-key', source: { name: 'local', key: 'source-key' }, ...configExtra }, null, 2));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules, agents: {} }, null, 2));
  return root;
}

const prRules = project => [
  { name: REVIEW_RULE, cwd: project, prompt: '审阅', to: 'reviewer', when: { source: 'local', types: ['chain.pr.review'] } },
  { name: REWORK_RULE, cwd: project, prompt: '返工', to: 'worker', when: { source: 'local', types: ['chain.pr.rework'] } },
];

// 贴近真实 Hub 的内存模型：事件来源密钥鉴权、resume 只收空对象、规则暂停表、规则维度 /v1/runs 查询。
async function makeHub(t, { rules = [], reviewRules = [REVIEW_RULE, REWORK_RULE] } = {}) {
  const state = {
    nextEvent: 7000,
    events: new Map(), // numeric id -> { id, body, runIds: [] }
    runs: new Map(), // run id -> run object
    eventPosts: [],
    ruleRuns: new Map(), // rule name -> run id 数组（按新到旧）
    paused: new Map(), // rule name -> { name, reason, until }
    ruleDefs: new Map(rules.map(r => [r.name, { ...r }])),
    requestedUrls: [],
  };
  const hub = await fakeHub((req, res, rawBody) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    state.requestedUrls.push(`${req.method} ${req.url}`);
    const parsedBody = rawBody ? JSON.parse(rawBody) : {};
    if (url.pathname === '/v1/events' && req.method === 'POST') {
      if (req.headers.authorization !== 'Bearer source-key') return json(res, { error: 'bad source key' }, 401);
      state.eventPosts.push(parsedBody);
      const dup = [...state.events.values()].find(e => e.body.id === parsedBody.id);
      if (dup) return json(res, { event: dup.id, duplicate: true, routed: [{ rule: REVIEW_RULE }] });
      const id = state.nextEvent++;
      state.events.set(id, { id, body: parsedBody, runIds: [] });
      return json(res, { event: id, duplicate: false, routed: [{ rule: REVIEW_RULE }] });
    }
    const evMatch = /^\/v1\/events\/(\d+)$/.exec(url.pathname);
    if (evMatch && req.method === 'GET') {
      if (req.headers.authorization !== 'Bearer source-key') return json(res, { error: 'bad source key' }, 401);
      const ev = state.events.get(Number(evMatch[1]));
      if (!ev) return json(res, { error: '没有这条事件' }, 404);
      const runs = ev.runIds.map(id => state.runs.get(id)).filter(Boolean).map(r => ({
        run: r.id, rule: r.rule, state: r.state, summary: r.summary, finishedAt: r.finishedAt || null, error: r.error || '',
      }));
      return json(res, { event: ev.id, routed: true, runs });
    }
    if (url.pathname === '/v1/runs' && req.method === 'GET') {
      const rule = url.searchParams.get('rule');
      const before = url.searchParams.get('before');
      let ids = rule ? (state.ruleRuns.get(rule) || []) : [];
      if (before) ids = ids.filter(id => id < Number(before));
      return json(res, { now: new Date(T0).toISOString(), runs: ids.map(id => state.runs.get(id)).filter(Boolean).slice(0, 20), nextBefore: null });
    }
    if (url.pathname === '/v1/state' && req.method === 'GET') {
      return json(res, {
        now: new Date(T0).toISOString(), runs: [], cards: [],
        pauses: [...state.paused.values()],
        lines: [...state.ruleDefs.keys()].map(name => ({ name, paused: state.paused.get(name) || null })),
      });
    }
    const ruleMatch = /^\/v1\/rules\/([^/]+)\/(pause|resume)$/.exec(url.pathname);
    if (ruleMatch && req.method === 'POST') {
      const name = decodeURIComponent(ruleMatch[1]);
      const action = ruleMatch[2];
      if (action === 'pause') {
        for (const key of Object.keys(parsedBody)) if (!['reason', 'until'].includes(key)) return json(res, { error: `不认识的字段：${key}` }, 400);
        if (!state.ruleDefs.has(name)) return json(res, { error: '规则不存在' }, 404);
        state.paused.set(name, { name, reason: parsedBody.reason || 'pause', until: parsedBody.until ?? null });
        return json(res, { changed: true, rule: name, paused: state.paused.get(name) });
      }
      if (Object.keys(parsedBody).length) return json(res, { error: '不认识的字段' }, 400);
      const had = state.paused.has(name);
      state.paused.delete(name);
      return json(res, { changed: had, rule: name });
    }
    return json(res, { error: `unhandled ${req.method} ${req.url}` }, 404);
  });
  t.after(() => close(hub.server));
  return { hub, state, reviewRules };
}

function addReviewRun(h, { id, rule = REVIEW_RULE, eventId = null, summary, pr, branch = 'feat/x', headSha = 'abc1234', state: runState = 'done' }) {
  const run = { id, rule, agent: 'reviewer', state: runState, summary, createdAt: new Date(T0).toISOString(), finishedAt: runState === 'done' ? new Date(T0 + 90_000).toISOString() : null, events: [{ type: 'chain.pr.review', subject: `pr-${pr}`, detail: JSON.stringify({ pr, branch, headSha }) }] };
  h.state.runs.set(id, run);
  const ruleList = h.state.ruleRuns.get(rule) || [];
  if (!ruleList.includes(id)) h.state.ruleRuns.set(rule, [id, ...ruleList]);
  if (eventId) h.state.events.get(eventId)?.runIds.push(id);
  return run;
}

const routingFor = (rules, repo = 'o/r') => ({
  readRules: async () => rules,
  repoOf: async () => repo,
  rootOf: async project => project,
});

const readTracking = root => JSON.parse(readFileSync(path.join(root, SWEEP_STATE_FILE), 'utf8'));

test('统一追踪表写入：直接送审与 recordRegisteredPr 同步记录 head/事件单号/轮次且同 PR+head 幂等', async t => {
  const h = await makeHub(t);
  const root = makeRoot(t, { rules: prRules('/p'), hubUrl: h.hub.url });
  const config = loadConsoleConfig(root);
  const dispatch = createConsoleReviewDispatch(config);
  const request = buildReviewRequest({ repo: 'o/r', pr: 88, branch: 'feat/fast', headSha: 'f'.repeat(40), session: 'sess-author', project: '/p', round: 1 });
  const posted = await dispatch.post(request);
  assert.equal(typeof posted.event, 'number');
  // post 一返回，追踪表必须已经同步写好（不等下一次巡检）
  const tracked = Object.values(readTracking(root).prs).filter(item => item.number === 88);
  assert.equal(tracked.length, 1);
  const item = tracked[0];
  assert.equal(item.repo, 'o/r');
  assert.equal(item.session, 'sess-author');
  assert.equal(item.reviewHead, 'f'.repeat(40));
  assert.equal(item.head, 'f'.repeat(40));
  assert.equal(item.eventId, request.id);
  assert.equal(item.hubEventId, posted.event);
  assert.equal(item.round, 1);

  // 重复登记同 PR+head 不新增条目、不清掉审阅进度
  writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify({ ...readTracking(root), prs: { ...readTracking(root).prs } }));
  assert.equal(recordRegisteredPr(root, { repo: 'o/r', pr: 88, branch: 'feat/fast', session: 'sess-author', project: '/p', round: 1, headSha: 'f'.repeat(40), eventId: request.id, hubEventId: posted.event }), true);
  assert.equal(Object.values(readTracking(root).prs).filter(entry => entry.number === 88).length, 1);

  const reg = await registerPrForReview({
    repo: 'o/r', pr: 88, session: 'sess-author', project: '/p', round: 1, rules: prRules('/p'),
    repoOf: async () => 'o/r', rootOf: async () => '/p',
    lookupPr: async () => ({ number: 88, state: 'OPEN', title: 'fast', headRefName: 'feat/fast', headSha: 'f'.repeat(40), repo: 'o/r' }),
    postEvent: async () => ({ event: 9999 }),
  });
  assert.equal(reg.registered, true);
  assert.equal(reg.headSha, 'f'.repeat(40));
  assert.equal(reg.hubEventId, 9999);
});

test('90 秒快合并 + 150 条高频 cron 冲刷快照：凭同步写入的事件单号精准查回且只唤醒一次', async t => {
  const h = await makeHub(t);
  const root = makeRoot(t, { rules: prRules('/p'), hubUrl: h.hub.url });
  const config = loadConsoleConfig(root);
  const dispatch = createConsoleReviewDispatch(config);
  const posted = await dispatch.post(buildReviewRequest({ repo: 'o/r', pr: 101, branch: 'feat/fast-merge', headSha: 'a'.repeat(40), session: 'sess-fast-author', project: '/p', round: 1 }));

  // PR 90 秒审完合并：审阅 run 不在最近快照里，快照塞满 150 条更新的高频 cron run
  const cronNoise = Array.from({ length: 150 }, (_, i) => ({ id: 80000 + i, rule: '每分钟心跳巡检', state: 'done', summary: 'ok', finishedAt: new Date(T0 + 90_000 + i * 1000).toISOString(), events: [] }));
  addReviewRun(h, { id: 70001, eventId: posted.event, summary: 'MERGED: #101', pr: 101, branch: 'feat/fast-merge', headSha: 'a'.repeat(40) });

  const woken = [];
  const makeSweep = () => createPrReviewSweeper({
    root, now: () => T0 + 120_000, log: () => {},
    ...routingFor(prRules('/p')),
    readAudit: async () => [],
    lookupPr: async () => ({ number: 101, state: 'MERGED', headSha: 'a'.repeat(40) }),
    lookupPrState: async () => ({ number: 101, state: 'MERGED', headSha: 'a'.repeat(40) }),
    postEvent: async ev => { h.state.eventPosts.push(ev); return { event: 99999 }; },
    readRuns: async () => cronNoise,
    findRun: async id => h.state.runs.get(Number(id)) || null,
    wake: async (sessionId, text, opts) => { woken.push({ sessionId, text, opts }); },
  });
  const r1 = await makeSweep().sweep();
  assert.deepEqual(r1.reported, [101]);
  assert.equal(woken.length, 1);
  assert.equal(woken[0].sessionId, 'sess-fast-author');
  assert.match(woken[0].text, /已合并|MERGED|合并/);
  await makeSweep().sweep();
  assert.equal(woken.length, 1, '同一 PR+head+结论重复巡检不得重复唤醒');
});

test('25 分钟慢审结论按登记事件单号查回；历史无单号条目走该仓专属规则最近 30 轮兜底且不串别的 PR', async t => {
  const h = await makeHub(t);
  const rules = prRules('/p');
  const root = makeRoot(t, { rules, hubUrl: h.hub.url });
  // 条目 A：直接送审同步写入（带事件单号 hubEventId=事件的数字 ID）
  recordRegisteredPr(root, { repo: 'o/r', pr: 201, branch: 'feat/slow-a', session: 'sess-slow-a', project: '/p', round: 1, headSha: 'a'.repeat(40) });
  const prAState = readTracking(root);
  const keyA = Object.keys(prAState.prs)[0];
  // 模拟一次已投递审阅事件的数字单号关联（无即时 runId）
  h.state.events.set(7788, { id: 7788, body: { id: 'legacy-ev-a' }, runIds: [] });
  prAState.prs[keyA].hubEventId = 7788;
  writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify(prAState));
  addReviewRun(h, { id: 71001, eventId: 7788, summary: 'VERDICT: APPROVE-PENDING-CONFIRM', pr: 201, branch: 'feat/slow-a', headSha: 'a'.repeat(40) });

  // 条目 B：历史遗留无事件单号，结论只在规则维度最近轮次里（快照窗口冲掉了），另有别的 PR 的同规则 run 不得误回传
  recordRegisteredPr(root, { repo: 'o/r', pr: 202, branch: 'feat/slow-b', session: 'sess-slow-b', project: '/p', round: 1, headSha: 'b'.repeat(40) });
  addReviewRun(h, { id: 71500, summary: 'VERDICT: APPROVE-PENDING-CONFIRM', pr: 202, branch: 'feat/slow-b', headSha: 'b'.repeat(40) });
  addReviewRun(h, { id: 71600, summary: 'VERDICT: APPROVE-PENDING-CONFIRM', pr: 999, branch: 'feat/other', headSha: 'c'.repeat(40) });

  const cronNoise = Array.from({ length: 150 }, (_, i) => ({ id: 90000 + i, rule: '高频统计', state: 'done', summary: 'ok', finishedAt: new Date(T0 + 1_600_000).toISOString(), events: [] }));
  const woken = [];
  const sweeper = createPrReviewSweeper({
    root, now: () => T0 + 25 * 60_000, log: () => {},
    ...routingFor(rules),
    readAudit: async () => [],
    lookupPr: async ({ pr }) => (pr ? { number: pr, state: 'OPEN', headSha: pr === 201 ? 'a'.repeat(40) : 'b'.repeat(40) } : null),
    lookupPrState: async ({ pr }) => ({ number: pr, state: 'OPEN' }),
    postEvent: async () => ({ event: 1 }),
    readRuns: async () => cronNoise,
    findRun: async id => h.state.runs.get(Number(id)) || null,
    wake: async (sessionId, text) => { woken.push({ sessionId, text }); },
  });
  await sweeper.sweep();
  assert.equal(woken.filter(w => w.sessionId === 'sess-slow-a').length, 1, '25 分钟慢审按单号查回并唤醒作者 A');
  assert.equal(woken.filter(w => w.sessionId === 'sess-slow-b').length, 1, '规则维度最近 30 轮兜底找回 PR 202 结论');
  assert.ok(woken.every(w => !w.text.includes('PR #999')), '不串其他 PR 的审阅结论');
  assert.ok(h.state.requestedUrls.some(u => u.startsWith('GET /v1/runs?rule=')), '兜底走规则维度查询而非全机滚动窗口');

  const secondWakes = woken.length;
  await createPrReviewSweeper({
    root, now: () => T0 + 26 * 60_000, log: () => {},
    ...routingFor(rules), readAudit: async () => [],
    lookupPr: async ({ pr }) => ({ number: pr, state: 'OPEN', headSha: 'a'.repeat(40) }),
    lookupPrState: async ({ pr }) => ({ number: pr, state: 'OPEN' }),
    postEvent: async () => ({ event: 1 }), readRuns: async () => cronNoise,
    findRun: async id => h.state.runs.get(Number(id)) || null,
    wake: async (sessionId, text) => { woken.push({ sessionId, text }); },
  }).sweep();
  assert.equal(woken.length, secondWakes, '同一结论跨轮次去重');
});

test('同一条审阅 run 同时在快照、事件查回与规则兜底里只处理一次', async t => {
  const h = await makeHub(t);
  const rules = prRules('/p');
  const root = makeRoot(t, { rules, hubUrl: h.hub.url });
  recordRegisteredPr(root, { repo: 'o/r', pr: 301, branch: 'feat/dup', session: 'sess-dup', project: '/p', round: 1, headSha: 'd'.repeat(40), hubEventId: 6666 });
  h.state.events.set(6666, { id: 6666, body: { id: 'ev-dup' }, runIds: [] });
  const sharedRun = addReviewRun(h, { id: 72001, eventId: 6666, summary: 'VERDICT: APPROVE-PENDING-CONFIRM', pr: 301, branch: 'feat/dup', headSha: 'd'.repeat(40) });
  const woken = [];
  const sweeper = createPrReviewSweeper({
    root, now: () => T0 + 600_000, log: () => {}, ...routingFor(rules),
    readAudit: async () => [], lookupPr: async () => ({ number: 301, state: 'OPEN', headSha: 'd'.repeat(40) }),
    postEvent: async () => ({ event: 1 }), readRuns: async () => [sharedRun],
    findRun: async () => sharedRun,
    wake: async (sessionId, text) => { woken.push(text); },
  });
  await sweeper.sweep();
  assert.equal(woken.length, 1);
});

test('会话收口开关：关闭调 Hub pause；开启对齐 */15 * * * * 并 resume；启动对账修正历史不一致', async t => {
  const h = await makeHub(t, { rules: [{ name: CLOSEOUT_RULE, when: { cron: '*/5 * * * *' }, prompt: '保留提示词', to: 'sweeper', cwd: '/console' }] });
  h.state.paused.set(CLOSEOUT_RULE, { name: CLOSEOUT_RULE, reason: '初始暂停', until: null });
  const root = makeRoot(t, {
    rules: [{ name: CLOSEOUT_RULE, when: { cron: '*/5 * * * *' }, prompt: '保留提示词', to: 'sweeper', cwd: '/console' }, { name: '别的规则', when: { cron: '0 * * * *' }, to: 'other', cwd: '/x' }],
    hubUrl: h.hub.url,
  });
  const config = loadConsoleConfig(root);

  await saveSessionCloseoutSetting(config, false);
  assert.equal(readSessionCloseoutSetting(root), false);
  assert.ok(h.state.paused.has(CLOSEOUT_RULE), '关闭后 Hub 规则被暂停');
  const pauseReq = h.hub.requests.find(r => r.url === `/v1/rules/${enc(CLOSEOUT_RULE)}/pause` && r.method === 'POST');
  assert.ok(pauseReq, '假 Hub 收到编码后的 pause 请求');

  await saveSessionCloseoutSetting(config, true);
  assert.equal(readSessionCloseoutSetting(root), true);
  assert.equal(h.state.paused.has(CLOSEOUT_RULE), false, '开启后 Hub 规则恢复');
  const afterRules = JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8'));
  const closeoutDef = afterRules.rules.find(r => r.name === CLOSEOUT_RULE);
  assert.equal(closeoutDef.when.cron, '*/15 * * * *');
  assert.equal(closeoutDef.prompt, '保留提示词');
  assert.equal(afterRules.rules.find(r => r.name === '别的规则').when.cron, '0 * * * *');
  const resumeReq = h.hub.requests.find(r => r.url === `/v1/rules/${enc(CLOSEOUT_RULE)}/resume` && r.method === 'POST');
  assert.ok(resumeReq);
  assert.deepEqual(JSON.parse(resumeReq.body || '{}'), {});

  // 模拟重启前历史不一致：本地 false 但 Hub 仍在跑 → 启动对账补暂停
  await saveSessionCloseoutSetting(config, false);
  h.state.paused.delete(CLOSEOUT_RULE);
  await reconcileSessionCloseoutRule(config);
  assert.ok(h.state.paused.has(CLOSEOUT_RULE), '启动对账把不一致的未暂停规则补暂停');
});

test('Hub 不可达不阻塞本地收口开关保存；CLI 关闭时空跑保护保持有效', async t => {
  const root = makeRoot(t, { rules: [{ name: CLOSEOUT_RULE, when: { cron: '*/5 * * * *' }, prompt: 'x', to: 'a', cwd: '/x' }] });
  const config = loadConsoleConfig(root);
  await saveSessionCloseoutSetting(config, false);
  assert.equal(readSessionCloseoutSetting(root), false);
  await saveSessionCloseoutSetting(config, true);
  assert.equal(readSessionCloseoutSetting(root), true);
  assert.equal(JSON.parse(readFileSync(path.join(root, 'rules.json'), 'utf8')).rules[0].when.cron, '*/15 * * * *');
});

test('控制台服务 listen 后自动执行一次收口规则对账', async t => {
  const h = await makeHub(t, { rules: [{ name: CLOSEOUT_RULE, when: { cron: '*/5 * * * *' }, prompt: 'x', to: 'a', cwd: '/x' }] });
  const root = makeRoot(t, {
    rules: [{ name: CLOSEOUT_RULE, when: { cron: '*/5 * * * *' }, prompt: 'x', to: 'a', cwd: '/x' }],
    configExtra: { sessionCloseoutEnabled: false },
    hubUrl: h.hub.url,
  });
  const server = createConsoleServer(loadConsoleConfig(root), false);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await listen(server);
  const deadline = Date.now() + 3000;
  while (!h.state.paused.has(CLOSEOUT_RULE) && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  assert.ok(h.state.paused.has(CLOSEOUT_RULE), '服务启动对账自动暂停了关闭状态对应的收口规则');
});

test('opt-chain 通用 resume/pause 包装发送合法请求体（resume 不带 reason）', async t => {
  const h = await makeHub(t, { rules: [{ name: OPT_RULE, when: { cron: '*/2 * * * *' }, prompt: 'x', to: 'a', cwd: '/x' }] });
  const root = makeRoot(t, { hubUrl: h.hub.url });
  const config = loadConsoleConfig(root);
  h.state.paused.set(OPT_RULE, { name: OPT_RULE, reason: 'idle', until: null });
  await pauseHubRule(config, OPT_RULE, '无在途');
  assert.ok(h.state.paused.has(OPT_RULE));
  await resumeHubRule(config, OPT_RULE);
  assert.equal(h.state.paused.has(OPT_RULE), false);
});

test('优化编排巡检：无在途终态后自动 pause 且幂等不重复，出现新在途自动 resume', async t => {
  const root = makeRoot(t);
  const project = mkdtempSync(path.join(tmpdir(), 'opt-slim-proj-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'opt-chains'), { recursive: true });
  writeFileSync(path.join(root, 'opt-chain-state.json'), JSON.stringify({
    chains: { 'opt-done': { id: 'opt-done', mode: 'source-audit', status: 'done', reported: true } },
  }));
  let hubPaused = false;
  const pauses = [];
  const resumes = [];
  const sweeper = createOptChainSweeper({
    root,
    postEvent: async () => ({}), readEvent: async () => ({ runs: [] }), wake: async () => {},
    readHubState: async () => ({ pauses: hubPaused ? [{ name: OPT_RULE, until: null }] : [] }),
    pauseRule: async (name, reason) => { pauses.push({ name, reason }); hubPaused = true; return { ok: true }; },
    resumeRule: async (name) => { resumes.push(name); hubPaused = false; return { ok: true }; },
  });
  await sweeper.sweep();
  assert.equal(pauses.length, 1, '无在途时 sweeper 自动暂停优化编排巡检');
  assert.equal(pauses[0].name, OPT_RULE);
  await sweeper.sweep();
  assert.equal(pauses.length, 1, '已暂停时不重复调用 pause');

  // 写入一条在途链（reported=true 避免真实投棒，仅检验规则休眠/唤醒状态机）
  writeFileSync(path.join(root, 'opt-chain-state.json'), JSON.stringify({
    chains: { 'opt-live': { id: 'opt-live', mode: 'design-challenge', status: 'active', reported: true } },
  }));
  await sweeper.sweep();
  assert.equal(hubPaused, false, '有在途链时规则恢复非暂停');
  assert.ok(resumes.length >= 1, '在途时调用 resume 恢复');
});

test('opt-chain-wiring 默认规则按当前有无在途对齐 paused 且不写入 rules.json 非法字段', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'opt-wiring-paused-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const raw = { sources: { local: {} }, agents: {}, rules: [] };
  const opts = { root, source: 'local', worker: 'w' };
  const idleWired = buildOptChainWiring(raw, opts);
  const idleRule = idleWired.rules.find(r => r.name === OPT_RULE);
  assert.equal(idleRule.paused, true, '无在途新建默认规则 paused=true');
  assert.equal(JSON.parse(JSON.stringify(idleWired)).rules.find(r => r.name === OPT_RULE).paused, undefined, '落盘 rules.json 不携带 Hub 不认识的 paused 字段');

  writeFileSync(path.join(root, 'opt-chain-state.json'), JSON.stringify({ chains: { a: { id: 'a', status: 'active' } } }));
  const busyWired = buildOptChainWiring(raw, opts);
  assert.equal(busyWired.rules.find(r => r.name === OPT_RULE).paused, false, '有在途默认规则 paused=false');
});

test('server 设计挑战首棒启动登记后立即恢复「优化编排巡检」规则', async t => {
  const h = await makeHub(t, { rules: [{ name: OPT_RULE, when: { cron: '*/2 * * * *' }, prompt: 'x', to: 'opt-chain-sweep', cwd: '/console' }] });
  h.state.paused.set(OPT_RULE, { name: OPT_RULE, reason: 'idle', until: null });
  const project = mkdtempSync(path.join(tmpdir(), 'opt-challenge-proj-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const root = makeRoot(t, {
    rules: [{ name: OPT_RULE, when: { cron: '*/2 * * * *' }, prompt: 'x', to: 'opt-chain-sweep', cwd: '/console' }],
    hubUrl: h.hub.url,
  });
  const config = loadConsoleConfig(root);
  config.schedulingSessions = {
    async list() {
      return [{
        id: 'sess-design-1', kind: 'design', title: '测试设计会话', status: 'idle', planApproved: false, project, cwd: project,
        messages: [
          { role: 'user', text: '我们希望做一套能够让家庭多设备之间免扫码自动发现并且安全加密配对共享相册的完整方案与体验流程' },
          { role: 'agent', text: '好的，先梳理方案。' },
        ],
      }];
    },
  };
  config.optChainSweeper = {
    async register() { return { id: 'opt-chal-1', mode: 'design-challenge', status: 'active', createdAt: Date.now() }; },
    list() { return [{ id: 'opt-chal-1', mode: 'design-challenge', status: 'active' }]; },
  };
  config.optEnvironment = {
    platforms: [
      { id: 'agy-base', name: 'Antigravity', use: 'acp', defaultModel: 'gemini-large', verdict: 'verified' },
      { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
      { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
    ], settings: {}, detours: [],
  };
  const server = createConsoleServer(config, config.schedulingSessions);
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = await listen(server);
  const res = await fetch(`${base}/api/scheduling-sessions/sess-design-1/design-challenge`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: base }, body: '{}',
  });
  assert.equal(res.status, 201, JSON.stringify(await res.clone().json().catch(() => ({}))));
  assert.equal(h.state.paused.has(OPT_RULE), false, '设计挑战首棒登记后规则恢复推进');
});

function makeOptRuleSweeper(t, { root, wake, postCard, readHubState, extraState = {} }) {
  const pauses = [];
  const resumes = [];
  let hubPaused = false;
  const readState = () => JSON.parse(readFileSync(path.join(root, 'opt-chain-state.json'), 'utf8'));
  const writeChains = chains => writeFileSync(path.join(root, 'opt-chain-state.json'), JSON.stringify({ ...extraState, chains }));
  return {
    pauses, resumes,
    isPaused: () => hubPaused,
    writeChains,
    readState,
    sweeper: createOptChainSweeper({
      root,
      postEvent: async () => ({}), readEvent: async () => ({ runs: [] }),
      wake: wake || (async () => {}),
      ...(postCard ? { postCard } : {}),
      readHubState: readHubState || (async () => ({ pauses: hubPaused ? [{ name: OPT_RULE, until: null }] : [] })),
      pauseRule: async (name, reason) => { pauses.push({ name, reason }); hubPaused = true; return { ok: true }; },
      resumeRule: async (name) => { resumes.push(name); hubPaused = false; return { ok: true }; },
    }),
  };
}

const baseRoster = { mode: 'single-platform', note: '单平台核验', stages: { explore: { id: 'p1', name: '平台甲' } } };

test('设计挑战结果唤醒失败时巡检不暂停，下一轮补送成功后才暂停', async t => {
  const root = makeRoot(t);
  mkdirSync(path.join(root, 'opt-chains'), { recursive: true });
  let failWake = true;
  let wakeAttempts = 0;
  const rig = makeOptRuleSweeper(t, {
    root,
    wake: async () => { wakeAttempts += 1; if (failWake) throw new Error('控制台正在重启'); },
  });
  const chain = {
    id: 'opt-dc-retry', mode: 'design-challenge', status: 'done', reported: false, session: 'sess-design',
    project: '/p', request: { goal: '优化方案' }, roster: baseRoster, evidence: [{ stage: 'verify', round: 1, summary: '结论摘要' }],
    evidencePath: path.join(root, 'opt-chains', 'opt-dc-retry-evidence.json'),
  };
  rig.writeChains({ [chain.id]: chain });
  rig.sweeper; // 初次暂停模拟：规则原本在跑
  await rig.sweeper.sweep();
  assert.equal(wakeAttempts, 1);
  assert.equal(rig.pauses.length, 0, '存在未送达终态链时不暂停巡检规则');
  assert.equal(rig.isPaused(), false);
  assert.equal(rig.readState().chains[chain.id].reported, false);

  failWake = false;
  await rig.sweeper.sweep();
  assert.equal(wakeAttempts, 2, '下一轮巡检补送结果');
  assert.equal(rig.readState().chains[chain.id].reported, true);
  assert.equal(rig.pauses.length, 1, '结果送达后才允许休眠巡检规则');
  assert.equal(rig.isPaused(), true);
});

test('体检确认卡投递失败时巡检不暂停，下一轮补投成功后才暂停', async t => {
  const root = makeRoot(t);
  mkdirSync(path.join(root, 'opt-chains'), { recursive: true });
  let failCard = true;
  let cardAttempts = 0;
  const rig = makeOptRuleSweeper(t, {
    root,
    postCard: async () => { cardAttempts += 1; if (failCard) throw new Error('发卡超时'); return { id: 555 }; },
  });
  const summary = [
    'OPT-AUDIT-STATUS: FINDINGS', '```opt-audit-findings',
    JSON.stringify({ findings: [{ title: '缓存测试结果', benefit: '省时', risk: '低', files: ['src/a.mjs'] }] }),
    '```',
  ].join('\n');
  const chain = {
    id: 'opt-audit-retry', mode: 'source-audit', backgroundAudit: true, status: 'done', reported: false, session: null,
    project: '/p', request: { goal: '体检' }, roster: baseRoster, evidence: [{ stage: 'verify', round: 1, summary }],
    evidencePath: path.join(root, 'opt-chains', 'opt-audit-retry-evidence.json'),
  };
  rig.writeChains({ [chain.id]: chain });
  await rig.sweeper.sweep();
  assert.equal(cardAttempts, 1);
  assert.equal(rig.pauses.length, 0, '确认卡未投递成功时不暂停巡检规则');
  assert.equal(rig.isPaused(), false);

  failCard = false;
  await rig.sweeper.sweep();
  assert.equal(cardAttempts, 2);
  assert.equal(rig.readState().chains[chain.id].reported, true);
  assert.equal(rig.pauses.length, 1, '确认卡投递成功后才休眠巡检规则');
  assert.equal(rig.isPaused(), true);
});

test('存在在途链时不信旧快照跳过 resume，恢复成功后清掉本地暂停/待恢复标记', async t => {
  const root = makeRoot(t);
  const staleReadHubState = async () => ({ pauses: [] }); // 旧快照尚未反映已暂停
  const rig = makeOptRuleSweeper(t, { root, readHubState: staleReadHubState, extraState: { sweepRulePaused: true, sweepResumePending: true } });
  rig.writeChains({
    'opt-live-stale': { id: 'opt-live-stale', mode: 'design-challenge', status: 'active', reported: true, project: '/p' },
  });
  await rig.sweeper.sweep();
  assert.equal(rig.resumes.length, 1, '即使快照显示未暂停也直接调用幂等 resume');
  const state = rig.readState();
  assert.equal(state.sweepRulePaused, false);
  assert.equal(state.sweepResumePending, undefined, '恢复成功不误写 sweepResumePending=true');
});

test('定向查回拿到不带事件的本地 run 时保留快照 events，不误判无在途审阅而释放旧占位', async t => {
  const h = await makeHub(t);
  const rules = prRules('/p');
  const root = makeRoot(t, { rules, hubUrl: h.hub.url });
  const oldHead = 'a'.repeat(40);
  recordRegisteredPr(root, { repo: 'o/r', pr: 401, branch: 'feat/inflight', session: 'sess-inflight', project: '/p', round: 1, headSha: oldHead, hubEventId: 6699 });
  const key = Object.keys(readTracking(root).prs)[0];
  const saved = readTracking(root);
  saved.prs[key].releaseLegacyClaim = true;
  writeFileSync(path.join(root, SWEEP_STATE_FILE), JSON.stringify(saved));

  h.state.events.set(6699, { id: 6699, body: { id: 'ev-inflight' }, runIds: [] });
  const claimed = addReviewRun(h, { id: 73001, eventId: 6699, summary: '', pr: 401, branch: 'feat/inflight', headSha: oldHead, state: 'claimed' });
  const localWithoutEvents = { ...claimed, events: undefined };
  let released = 0;
  const sweeper = createPrReviewSweeper({
    root, now: () => T0 + 5 * 60_000, log: () => {}, ...routingFor(rules),
    readAudit: async () => [],
    lookupPr: async () => ({ number: 401, state: 'OPEN', headSha: 'b'.repeat(40) }),
    lookupPrState: async () => ({ number: 401, state: 'OPEN' }),
    postEvent: async () => ({ event: 1 }),
    readRuns: async () => [claimed],
    findRun: async id => (id === 73001 ? localWithoutEvents : null),
    releaseClaim: async () => { released += 1; return { ok: true }; },
    inspectClaim: async () => ({ active: { holder: 'hub-pr-review-401' }, live: [{ holder: 'hub-pr-review-401' }] }),
    wake: async () => {},
  });
  await sweeper.sweep();
  assert.equal(released, 0, '快照里的 events 被保留并识别为在途审阅，不释放旧式占位');
});
