// review-via-chain：普通会话成功执行 gh pr create 后，控制台登记一条「待审阅 PR」事件投给 Hub，
// 由调度链按现有「PR独立审阅」规则派发 reviewer；会话自己不派发审阅、不挂 Hub MCP。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager, BRANCH_DISCIPLINE_PROMPT } from '../src/scheduling-session.mjs';
import { detectPrCreated } from '../src/session-permission.mjs';
import { postReviewRequestEvent } from '../src/hub.mjs';
import { generatedPrRules, prChainEventType, reviewRequestId } from '../src/pr-review-chain.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const REPO = 'halfmoon82/multiagent-autoloop';
const URL = `https://github.com/${REPO}/pull/77`;
const CMD = 'git push -u origin fix/x && gh pr create --head fix/x --base main --title "fix x"';
const start = (id, command = CMD) => ({ sessionUpdate: 'tool_call', toolCallId: id, kind: 'execute', title: command, rawInput: { command }, status: 'pending' });
const done = (id, output = `${URL}\n`, extra = {}) => ({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', rawOutput: { stdout: output, exit_code: 0 }, ...extra });
const reply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'review-dispatch-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  return { home, scripts, project, userCodex };
}

function harness({ updates, post, lookupPr, projectRepo = REPO, rules } = {}) {
  const e = env();
  const fake = fakeAcp({ updates: updates ?? [start('t1'), done('t1'), reply('PR 已开。')] });
  const posted = []; const lookups = [];
  const reviewDispatch = {
    // 会话项目 e.project 的远端是 projectRepo，沿用本仓库的 chain.pr.review 规则
    readRules: async () => rules || [{ name: 'PR独立审阅', cwd: e.project, when: { source: 'local', types: ['chain.pr.review'] } }],
    repoOf: async project => (realpathSync(project) === realpathSync(e.project) ? projectRepo : null),
    lookupPr: lookupPr || (async query => { lookups.push(query); return { number: 77, headSha: 'abc123', headRefName: 'fix/x', title: 'fix x', repo: REPO }; }),
    post: post || (async event => { posted.push(event); return { duplicate: false }; }),
  };
  const manager = new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex, settleMs: 5, reviewDispatch });
  return { e, fake, manager, posted, lookups };
}
const view = (m, id) => m.list().find(s => s.id === id);

test('detectPrCreated：只认执行成功的 gh pr create，并从输出里读出仓库与 PR 号', () => {
  const call = { kind: 'execute', rawInput: { command: CMD }, status: 'completed', rawOutput: { stdout: `${URL}\n` } };
  assert.deepEqual(detectPrCreated(call), { head: 'fix/x', repo: REPO, base: 'main', pr: 77, url: URL });
  assert.equal(detectPrCreated({ ...call, status: 'failed' }), null, '失败的命令不算');
  assert.equal(detectPrCreated({ ...call, status: 'in_progress' }), null, '未结束不算');
  assert.equal(detectPrCreated({ ...call, rawOutput: { stdout: 'a pull request already exists', exit_code: 1 } }), null, '退出码非 0 不算');
  assert.equal(detectPrCreated({ ...call, kind: 'edit' }), null);
  assert.equal(detectPrCreated({ ...call, rawInput: { command: 'echo "gh pr create later"' } }), null, '引号里提到不算');
  const claudeShape = { kind: 'execute', rawInput: { command: ['bash', '-lc', 'gh pr create --title t'] }, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: `\`\`\`\n${URL}\n\`\`\`` } }] };
  assert.deepEqual(detectPrCreated(claudeShape), { head: null, repo: REPO, base: null, pr: 77, url: URL }, '数组命令与 content 文本输出同样识别');
  const noUrl = detectPrCreated({ ...call, rawOutput: null });
  assert.deepEqual(noUrl, { head: 'fix/x', repo: null, base: 'main', pr: null, url: null }, '读不到输出时仍识别，PR 号交给查询');
});

test('普通会话开 PR → 控制台向 Hub 投一条审阅事件，事件 id 与巡检同口径（Hub 按 id 去重）', async () => {
  const h = harness();
  const s = await h.manager.start({ kind: 'normal', project: h.e.project, prompt: '修 x 并开 PR' });
  await waitFor(() => h.posted.length === 1 && view(h.manager, s.id)?.status === 'idle');
  const event = h.posted[0];
  assert.equal(event.type, 'chain.pr.review');
  assert.equal(event.subject, 'pr-77');
  assert.equal(event.id, reviewRequestId({ repo: REPO, pr: 77, head: 'abc123' }), '与 pr-review-sweep 登记同一 id，两条通道不会派两次审阅');
  const detail = JSON.parse(event.detail);
  assert.equal(detail.authorSession, s.id, '审阅结论按 authorSession 回到本会话');
  assert.equal(detail.round, 1);
  assert.equal(h.lookups[0].target, URL, '用输出里的 PR 链接查提交');
  const newSession = h.fake.requests.find(r => r.method === 'session/new');
  assert.deepEqual(newSession.params.mcpServers, [], '普通会话不挂 Hub MCP');
  h.manager.dispose();
});

test('同一 PR 重复事件去重：同一工具调用多次 completed、另一次调用再开同一 PR，都只投一次', async () => {
  const h = harness({ updates: [start('t1'), done('t1'), done('t1'), start('t2', 'gh pr create --head fix/x --title again'), done('t2'), reply('好了')] });
  const s = await h.manager.start({ kind: 'normal', project: h.e.project, prompt: '开 PR' });
  await waitFor(() => view(h.manager, s.id)?.status === 'idle' && h.posted.length >= 1);
  await sleep(30);
  assert.equal(h.posted.length, 1);
  h.manager.dispose();
});

test('登记失败只记错误并在会话内提示，不阻断会话', async () => {
  const h = harness({ post: async () => { throw new Error('连不上 Autoloop 中台'); } });
  const s = await h.manager.start({ kind: 'normal', project: h.e.project, prompt: '开 PR' });
  await waitFor(() => (view(h.manager, s.id)?.messages || []).some(m => /审阅登记失败/.test(m.text)));
  const note = view(h.manager, s.id).messages.find(m => /审阅登记失败/.test(m.text));
  assert.match(note.text, /PR #77/);
  assert.match(note.text, /不要自己派发审阅/);
  await waitFor(() => view(h.manager, s.id)?.status === 'idle');
  h.manager.dispose();
});

test('查不到 PR 也只在会话内提示，不投事件', async () => {
  const h = harness({ lookupPr: async () => { throw new Error('gh: not found'); } });
  const s = await h.manager.start({ kind: 'normal', project: h.e.project, prompt: '开 PR' });
  await waitFor(() => (view(h.manager, s.id)?.messages || []).some(m => /审阅登记失败/.test(m.text)));
  assert.equal(h.posted.length, 0);
  h.manager.dispose();
});

test('不登记：命令失败、PR 不是会话项目的仓库、[skip-review]、设计会话、派发 worker 会话', async () => {
  const failed = harness({ updates: [start('t1'), { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'failed' }, reply('失败')] });
  const a = await failed.manager.start({ kind: 'normal', project: failed.e.project, prompt: 'x' });
  await waitFor(() => view(failed.manager, a.id)?.status === 'idle');
  await sleep(30);
  assert.equal(failed.posted.length, 0, '命令失败');
  failed.manager.dispose();

  const other = harness({ updates: [start('t1'), done('t1', 'https://github.com/ramanger/app/pull/5\n'), reply('ok')], lookupPr: async () => ({ number: 5, headSha: 's', headRefName: 'fix/x', title: 't', repo: 'ramanger/app' }) });
  const b = await other.manager.start({ kind: 'normal', project: other.e.project, prompt: 'x' });
  await waitFor(() => view(other.manager, b.id)?.status === 'idle');
  await sleep(30);
  assert.equal(other.posted.length, 0, 'PR 仓库与会话项目远端不符（防拿错仓库审阅），不投');
  assert.ok(!view(other.manager, b.id).messages.some(m => /审阅登记失败/.test(m.text)), '不符不是失败，不提示');
  other.manager.dispose();

  const skip = harness({ lookupPr: async () => ({ number: 77, headSha: 's', headRefName: 'fix/x', title: '[skip-review] 补台账', repo: REPO }) });
  const c = await skip.manager.start({ kind: 'normal', project: skip.e.project, prompt: 'x' });
  await waitFor(() => view(skip.manager, c.id)?.status === 'idle');
  await sleep(30);
  assert.equal(skip.posted.length, 0, '[skip-review]');
  skip.manager.dispose();

  const design = harness();
  const d = await design.manager.start({ kind: 'design', project: design.e.project, prompt: 'x' });
  await waitFor(() => view(design.manager, d.id)?.status === 'idle');
  await sleep(30);
  assert.equal(design.posted.length, 0, '只登记普通会话');
  design.manager.dispose();

  const worker = harness();
  const w = await worker.manager.start({ kind: 'normal', project: worker.e.project, prompt: 'x', workerLaunch: { use: 'codex' } });
  await waitFor(() => view(worker.manager, w.id)?.status === 'idle');
  await sleep(30);
  assert.equal(worker.posted.length, 0, 'DAG worker 的 PR 由控制器的审阅节点负责');
  worker.manager.dispose();
});

test('按项目路由：别的项目（如 ramanger）的 PR 投该项目自己的审阅事件', async () => {
  const h = harness({ projectRepo: 'ramanger/app', rules: [], updates: [start('t1'), done('t1', 'https://github.com/ramanger/app/pull/5\n'), reply('ok')], lookupPr: async () => ({ number: 5, headSha: 's', headRefName: 'fix/x', title: 't', repo: 'ramanger/app' }) });
  const generated = generatedPrRules({ project: h.e.project, source: 'local', reviewTo: 'claude', reworkTo: 'claude' });
  h.manager.reviewDispatch.readRules = async () => generated;
  await h.manager.start({ kind: 'normal', project: h.e.project, prompt: 'x' });
  await waitFor(() => h.posted.length === 1);
  assert.equal(h.posted[0].type, prChainEventType(h.e.project, 'review'));
  assert.equal(h.posted[0].subject, 'pr-5');
  assert.equal(JSON.parse(h.posted[0].detail).repo, 'ramanger/app');
  h.manager.dispose();
});

test('普通会话首轮提示：开 PR 后不要自己派发审阅或等待结果；合并授权口径不变', () => {
  assert.match(BRANCH_DISCIPLINE_PROMPT, /开 PR 后不要自己派发审阅或等待结果，控制台会派发，结论出来后会回到本会话/);
  assert.match(BRANCH_DISCIPLINE_PROMPT, /独立审阅 P0–P2 清零且验证绿即视为已获合并授权/);
  assert.match(BRANCH_DISCIPLINE_PROMPT, /scripts\/review-claim\.mjs merge/);
});

test('postReviewRequestEvent：用事件来源密钥 POST /v1/events，返回中台的去重结果', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return new Response(JSON.stringify({ event: 9, duplicate: true }), { status: 200 }); };
  try {
    const result = await postReviewRequestEvent({ hubUrl: 'http://hub.test', ownerKey: 'owner-k', sourceKey: 'source-k' }, { id: 'e1', type: 'chain.pr.review' });
    assert.equal(result.duplicate, true);
    assert.equal(calls[0].url, 'http://hub.test/v1/events');
    assert.equal(calls[0].opts.method, 'POST');
    assert.equal(calls[0].opts.headers.authorization, 'Bearer source-k');
    assert.equal(JSON.parse(calls[0].opts.body).type, 'chain.pr.review');
  } finally { globalThis.fetch = original; }
});
