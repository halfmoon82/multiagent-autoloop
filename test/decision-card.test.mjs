import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDecisionState, ingestReply, publicDecisions, pendingDecisions, pickOption, matchSpokenChoices,
  validateDecision, writebackText, rejectText, spokenNote, readDecisionState, writeDecisionState, DecisionCardError,
} from '../src/decision-card.mjs';
import { SchedulingSessionManager, buildDesignPrompt } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

const AT = new Date('2026-12-03T10:05:00+08:00');
const now = () => AT;
const STAR = {
  id: 'star-click',
  question: '星标点击后怎么上星？',
  impact: '不决定的后果：顶栏星标先不上线。',
  options: [
    { label: '打开仓库页', benefit: '无需任何授权，行为可预期。', cost: '使用者多点一步。' },
    { label: '使用者授权后一键上星', benefit: '一步完成。', cost: '要新增登录授权流程。' },
  ],
  recommendation: '打开仓库页',
  recommendationReason: '不持有任何凭据，也不会以他人账号替使用者操作。',
};
const block = decisions => `需求整理如下。\n\n\`\`\`json\n${JSON.stringify({ decisions })}\n\`\`\`\n`;

test('待决：合格的 decisions 条目成卡，带标题、收益代价与推荐理由', () => {
  const state = createDecisionState();
  const result = ingestReply(state, block([STAR]), { now });
  assert.equal(result.added.length, 1);
  assert.equal(result.rejects.length, 0);
  const view = publicDecisions(state);
  assert.equal(view.decisions.length, 1);
  const [card] = view.decisions;
  assert.equal(card.status, 'pending');
  assert.equal(card.question, '星标点击后怎么上星？');
  assert.equal(card.recommendation, '打开仓库页');
  assert.match(card.reason, /不持有任何凭据/);
  assert.deepEqual(card.options.map(o => o.label), ['打开仓库页', '使用者授权后一键上星']);
  assert.ok(card.options.every(o => o.benefit && o.cost));
  assert.equal(pendingDecisions(state).length, 1);
});

test('不合格卡：选项不足两个、推荐不在选项内都退回重写且不展示', () => {
  const state = createDecisionState();
  const single = { ...STAR, id: 'one', options: [STAR.options[0]] };
  const offList = { ...STAR, id: 'off', recommendation: '直接替用户上星' };
  const result = ingestReply(state, block([single, offList]), { now });
  assert.equal(result.added.length, 0);
  assert.deepEqual(result.rejects.map(r => r.id).sort(), ['off', 'one']);
  assert.ok(result.rejects.find(r => r.id === 'one').errors.some(e => e.code === 'OPTIONS_TOO_FEW'));
  assert.ok(result.rejects.find(r => r.id === 'off').errors.some(e => e.code === 'RECOMMENDATION_NOT_IN_OPTIONS'));
  const view = publicDecisions(state);
  assert.equal(view.decisions.length, 0, '不合格卡不展示');
  assert.deepEqual(view.rejected.map(r => r.id).sort(), ['off', 'one']);
  assert.ok(!JSON.stringify(view.rejected).includes('打开仓库页'), '退回记录不带卡片内容');
  assert.equal(pendingDecisions(state).length, 0);
  const text = rejectText(result.rejects);
  assert.match(text, /退回/);
  assert.match(text, /至少两个选项/);
  // 同一不合格内容重复输出不再重复退回（防循环）
  assert.equal(ingestReply(state, block([single, offList]), { now }).rejects.length, 0);
  // 重写合格后同 id 变成待决卡，退回记录撤下
  ingestReply(state, block([{ ...STAR, id: 'one' }]), { now });
  assert.deepEqual(publicDecisions(state).decisions.map(d => d.id), ['one']);
  assert.deepEqual(publicDecisions(state).rejected.map(r => r.id), ['off']);
});

test('不合格卡：缺收益或代价、缺推荐理由同样退回', () => {
  const noCost = validateDecision({ ...STAR, options: [{ label: 'A', benefit: '快' }, { label: 'B', benefit: '稳', cost: '慢' }] });
  assert.equal(noCost.ok, false);
  assert.ok(noCost.errors.some(e => e.code === 'OPTION_COST_MISSING'));
  const noReason = validateDecision({ ...STAR, recommendationReason: '' });
  assert.ok(noReason.errors.some(e => e.code === 'RECOMMENDATION_REASON_MISSING'));
  const dup = validateDecision({ ...STAR, options: [STAR.options[0], STAR.options[0]] });
  assert.ok(dup.errors.some(e => e.code === 'OPTIONS_DUPLICATE'));
  assert.equal(validateDecision(STAR).ok, true);
});

test('已选定：点选记录所选、选择人、时间，选后不可再改', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  const card = pickOption(state, 'star-click', '打开仓库页', { by: '主人', source: 'web', now });
  assert.equal(card.status, 'chosen');
  assert.deepEqual(card.chosen, { option: '打开仓库页', by: '主人', source: 'web', at: AT.toISOString() });
  assert.equal(pendingDecisions(state).length, 0);
  assert.throws(() => pickOption(state, 'star-click', '使用者授权后一键上星', { by: '主人', source: 'app', now }),
    error => error instanceof DecisionCardError && error.status === 409);
  assert.throws(() => pickOption(state, 'nope', '打开仓库页', { now }), error => error.status === 404);
  // 设计会话之后再输出同 id 的不同内容，已选定不被覆盖
  ingestReply(state, block([{ ...STAR, options: [...STAR.options, { label: '第三种', benefit: 'x', cost: 'y' }] }]), { now });
  const [after] = publicDecisions(state).decisions;
  assert.equal(after.status, 'chosen');
  assert.equal(after.chosen.option, '打开仓库页');
  assert.equal(after.options.length, 2);
  assert.match(writebackText(card), /chosen/);
  assert.match(writebackText(card), /打开仓库页/);
});

test('点选不在选项内的值被拒绝', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  assert.throws(() => pickOption(state, 'star-click', '随便', { now }), error => error.status === 400);
  assert.equal(pendingDecisions(state).length, 1);
});

test('其他想法必须明确提交非空内容，完整记录并解除待决', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  assert.throws(() => pickOption(state, 'star-click', '  ', { other: true, now }), error => error.status === 400);
  assert.equal(pendingDecisions(state).length, 1);
  const idea = '我希望先讨论其他方案。\n'.repeat(20).trim();
  const card = pickOption(state, 'star-click', idea, { other: true, now });
  assert.equal(card.chosen.option, idea);
  assert.equal(pendingDecisions(state).length, 0);
  assert.ok(writebackText(card).includes(idea));
});

test('口头回答：会话里说选哪个等同点卡；含糊或否定不记录', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  assert.deepEqual(matchSpokenChoices(state, '今天天气不错'), []);
  assert.deepEqual(matchSpokenChoices(state, '不要打开仓库页'), [], '否定不算选择');
  assert.deepEqual(matchSpokenChoices(state, '打开仓库页和使用者授权后一键上星都行'), [], '两个都提到算含糊');
  assert.deepEqual(matchSpokenChoices(state, '就打开仓库页吧'), [{ id: 'star-click', option: '打开仓库页' }]);
  assert.deepEqual(matchSpokenChoices(state, '选第二个'), [{ id: 'star-click', option: '使用者授权后一键上星' }]);
  assert.deepEqual(matchSpokenChoices(state, '按推荐的来'), [{ id: 'star-click', option: '打开仓库页' }]);
  pickOption(state, 'star-click', '打开仓库页', { by: '主人', source: 'word', now });
  assert.deepEqual(matchSpokenChoices(state, '选第二个'), [], '已选定的不再匹配');
  assert.match(spokenNote([publicDecisions(state).decisions[0]]), /口头/);
});

test('口头回答：讨论、不带问号的疑问、迟疑和宽泛否定都不记为选定（审阅 P1 回归）', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  for (const said of [
    '我在想打开仓库页会不会太慢',
    '打开仓库页那个方案再展开讲讲',
    '先说说使用者授权后一键上星的缺点',
    '不太想打开仓库页',
    '我不太想要打开仓库页',
    '第一个问题我还没想好',
    '推荐的那个就行吗我再想想',
    '打开仓库页是不是更稳妥',
    '选打开仓库页呢',
    '打开仓库页',
    '打开仓库页和授权哪个好',
    '要不要选第二个',
    '我觉得按推荐的来也许可以，再考虑一下',
    '别按推荐的来，选第二个',
    '先别选打开仓库页',
    '就打开仓库页吧，不过还得再比较一下',
    '选第二个还是第一个',
  ]) {
    assert.deepEqual(matchSpokenChoices(state, said), [], said);
  }
  assert.equal(pendingDecisions(state).length, 1, '误判说法不改变待决状态');
});

test('口头回答：明确的确认句式才记录', () => {
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  const first = [{ id: 'star-click', option: '打开仓库页' }];
  const second = [{ id: 'star-click', option: '使用者授权后一键上星' }];
  for (const said of ['就打开仓库页吧', '选打开仓库页', '定打开仓库页', '就选打开仓库页。', '我选「打开仓库页」', '打开仓库页吧', '打开仓库页就行', '按推荐的来', '就按推荐吧', '同意推荐', '选第一个']) {
    assert.deepEqual(matchSpokenChoices(state, said), first, said);
  }
  for (const said of ['选第二个', '就第二个吧', '选项2', '用使用者授权后一键上星']) {
    assert.deepEqual(matchSpokenChoices(state, said), second, said);
  }
});

test('口头回答：选项名自带否定字时按选项名识别，不误当否定', () => {
  const state = createDecisionState();
  const quiet = { ...STAR, id: 'quiet', options: [
    { label: '不上线', benefit: '零风险。', cost: '功能晚到。' },
    { label: '灰度上线', benefit: '早拿反馈。', cost: '要盯指标。' },
  ], recommendation: '灰度上线' };
  ingestReply(state, block([quiet]), { now });
  assert.deepEqual(matchSpokenChoices(state, '就不上线吧'), [{ id: 'quiet', option: '不上线' }]);
  assert.deepEqual(matchSpokenChoices(state, '别选不上线'), []);
});

test('决策状态旁车读写：损坏或缺失按空状态', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'decision-'));
  assert.deepEqual(publicDecisions(readDecisionState(dir, 'abc')), { decisions: [], rejected: [] });
  const state = createDecisionState();
  ingestReply(state, block([STAR]), { now });
  pickOption(state, 'star-click', '打开仓库页', { by: '主人', source: 'web', now });
  writeDecisionState(dir, 'abc', state);
  assert.equal(publicDecisions(readDecisionState(dir, 'abc')).decisions[0].chosen.option, '打开仓库页');
  writeFileSync(path.join(dir, 'bad.decisions.json'), '{oops');
  assert.deepEqual(publicDecisions(readDecisionState(dir, 'bad')).decisions, []);
  assert.deepEqual(publicDecisions(readDecisionState(dir, '../x')).decisions, [], '非法 id 不读盘');
});

// ---- 会话管理器集成 ----
function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'decision-mgr-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  return { home, scripts, project, userCodex };
}
const reply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const managerFor = (e, fake) => new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex, now, settleMs: 5 });
const prompts = fake => fake.requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join('\n'));

test('设计会话提示词要求产品取舍走 decisions 块、未决不拆解', () => {
  const prompt = buildDesignPrompt({ project: 'demo' });
  assert.match(prompt, /决策卡/);
  assert.match(prompt, /未决.{0,12}不进入拆解|不进入拆解/);
});

test('设计会话：回复出 decisions 即出卡；未决期间不能放行拆解；点选回写设计会话', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.decisions?.length === 1);
  const view = m.list().find(s => s.id === started.id);
  assert.equal(view.decisions[0].status, 'pending');
  await assert.rejects(() => m.approvePlan(started.id), error => error.status === 409 && /待你决定/.test(error.message));
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle');
  const picked = await m.pickDecision(started.id, 'star-click', '打开仓库页', { by: '主人', source: 'web' });
  assert.equal(picked.decisions[0].status, 'chosen');
  assert.equal(picked.decisions[0].chosen.by, '主人');
  await waitFor(() => prompts(fake).some(text => text.startsWith('【决策卡已选定】')));
  assert.ok(prompts(fake).find(text => text.startsWith('【决策卡已选定】')).includes('打开仓库页'));
  await assert.rejects(() => m.pickDecision(started.id, 'star-click', '使用者授权后一键上星', { source: 'app' }), error => error.status === 409);
  m.dispose();
});

test('设计会话：口头回答记录选定并随消息回写', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle' && m.list()[0].decisions?.length === 1);
  const after = await m.send(started.id, '就打开仓库页吧');
  assert.equal(after.decisions[0].status, 'chosen');
  assert.equal(after.decisions[0].chosen.source, 'word');
  await waitFor(() => prompts(fake).some(text => text.startsWith('就打开仓库页吧') && text.includes('【决策已记录】')));
  m.dispose();
});

test('设计会话：其他想法完整存档并回写，卡片解除待决', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle' && m.list()[0].decisions?.length === 1);
  const idea = '先试行\n然后复核';
  const result = await m.pickDecision(started.id, 'star-click', idea, { source: 'app', other: true });
  assert.equal(result.decisions[0].chosen.option, idea);
  assert.equal(readDecisionState(m.archive.root, started.id).decisions['star-click'].chosen.option, idea);
  await waitFor(() => prompts(fake).some(text => text.startsWith('【决策卡已选定】') && text.includes(idea)));
  m.dispose();
});

test('设计会话：存档失败不记录决定', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle' && m.list()[0].decisions?.length === 1);
  const originalRoot = m.archive.root;
  m.archive.root = path.join(originalRoot, 'missing', 'file');
  mkdirSync(path.dirname(m.archive.root), { recursive: true });
  writeFileSync(m.archive.root, 'not a directory');
  await assert.rejects(m.pickDecision(started.id, 'star-click', '其他想法', { other: true }), /保存失败/);
  assert.equal(m.list().find(s => s.id === started.id).decisions[0].status, 'pending');
  m.archive.root = originalRoot;
  m.dispose();
});

test('设计会话：讨论句不记为选定，原样转给设计会话', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle' && m.list()[0].decisions?.length === 1);
  const after = await m.send(started.id, '我在想打开仓库页会不会太慢');
  assert.equal(after.decisions[0].status, 'pending');
  await waitFor(() => prompts(fake).some(text => text.startsWith('我在想打开仓库页会不会太慢')));
  assert.ok(!prompts(fake).some(text => text.startsWith('我在想打开仓库页') && text.includes('【决策已记录】')));
  m.dispose();
});

test('设计会话：连续续跑两次后待决卡仍在、放行仍 409、已选定记录仍在（审阅 P1 回归）', async () => {
  const e = env();
  const SECOND = { ...STAR, id: 'star-count', question: '星标旁要不要显示星数？' };
  const fake1 = fakeAcp({ updates: [reply(block([STAR, SECOND]))] }); const m1 = managerFor(e, fake1);
  const s1 = await m1.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m1.list().find(s => s.id === s1.id)?.status === 'idle' && m1.list()[0].decisions?.length === 2);
  await m1.pickDecision(s1.id, 'star-click', '打开仓库页', { by: '主人', source: 'web' });
  await waitFor(() => m1.list().find(s => s.id === s1.id)?.status === 'idle');
  await m1.close(s1.id);

  // 续跑一次：不出新卡、也不选定，直接关闭。
  const fake2 = fakeAcp({ updates: [reply('上次停在星标取舍，等你决定星数。')] }); const m2 = managerFor(e, fake2);
  const s2 = await m2.continueSession(s1.id);
  await waitFor(() => m2.list().find(s => s.id === s2.id)?.status === 'idle');
  assert.equal(m2.list().find(s => s.id === s2.id).decisions.length, 2);
  await m2.close(s2.id);

  // 再续跑一次：决策状态必须沿续跑链接上。
  const fake3 = fakeAcp({ updates: [reply('继续。')] }); const m3 = managerFor(e, fake3);
  const s3 = await m3.continueSession(s2.id);
  await waitFor(() => m3.list().find(s => s.id === s3.id)?.status === 'idle');
  const view = m3.list().find(s => s.id === s3.id);
  assert.equal(view.decisions.length, 2);
  const chosen = view.decisions.find(d => d.id === 'star-click');
  assert.equal(chosen.status, 'chosen');
  assert.equal(chosen.chosen.option, '打开仓库页');
  assert.equal(chosen.chosen.by, '主人');
  assert.equal(chosen.chosen.source, 'web');
  assert.ok(chosen.chosen.at);
  assert.equal(view.decisions.find(d => d.id === 'star-count').status, 'pending');
  await assert.rejects(() => m3.approvePlan(s3.id), error => error.status === 409);
  await assert.rejects(() => m3.pickDecision(s3.id, 'star-click', '使用者授权后一键上星'), error => error.status === 409);
  m3.dispose();
});

test('设计会话：会话异常时点卡被拒，不留下回写不了的选定', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle' && m.list()[0].decisions?.length === 1);
  m.sessions.get(started.id).status = 'error';
  await assert.rejects(() => m.pickDecision(started.id, 'star-click', '打开仓库页'), error => error.status === 409);
  assert.equal(m.list().find(s => s.id === started.id).decisions[0].status, 'pending');
  m.dispose();
});

test('设计会话：不合格卡自动退回设计会话重写，界面只见退回提示', async () => {
  const e = env(); const bad = { ...STAR, options: [STAR.options[0]] };
  const fake = fakeAcp({ updates: [reply(block([bad]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'design', project: e.project, prompt: '设计星标' });
  await waitFor(() => prompts(fake).some(text => text.startsWith('【决策卡退回重写】')));
  const view = m.list().find(s => s.id === started.id);
  assert.equal(view.decisions.length, 0);
  assert.equal(view.decisionRejects.length, 1);
  assert.ok(!view.messages.some(message => message.text.startsWith('【决策卡退回重写】')), '退回消息不进主人转录');
  assert.equal(view.queuedCount, 0, '代发轮次不算主人排队消息');
  m.dispose();
});

test('非设计会话不解析决策卡', async () => {
  const e = env(); const fake = fakeAcp({ updates: [reply(block([STAR]))] }); const m = managerFor(e, fake);
  const started = await m.start({ kind: 'normal', project: e.project, prompt: 'hi' });
  await waitFor(() => m.list().find(s => s.id === started.id)?.status === 'idle');
  assert.deepEqual(m.list().find(s => s.id === started.id).decisions, []);
  await assert.rejects(() => m.pickDecision(started.id, 'star-click', '打开仓库页'), error => error.status === 400);
  m.dispose();
});

// ---- 网页与 App 点卡路由 ----
async function serverSetup(t) {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { SchedulingSessionError } = await import('../src/scheduling-session.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'decision-api-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: '测试手机', platform: 'Android' });
  const calls = [];
  const sessions = {
    async list() { return []; },
    async pickDecision(id, decisionId, option, meta) {
      calls.push([id, decisionId, option, meta]);
      if (decisionId === 'done') throw new SchedulingSessionError('这张决策卡已选定，不能再改', { status: 409 });
      return { id, decisions: [{ id: decisionId, status: 'chosen', chosen: { option, ...meta } }] };
    },
  };
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, rulesFile, projectRoots: [root], deviceAuth: store }, sessions);
  const url = await listen(server);
  t.after(() => close(server));
  return { url, calls, token: bound.deviceToken };
}

test('网页点卡：POST /api/scheduling-sessions/:id/decisions/:did 记录来源 web，已选定返回 409', async t => {
  const ctx = await serverSetup(t);
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };
  const ok = await fetch(`${ctx.url}/api/scheduling-sessions/s1/decisions/star-click`, { method: 'POST', headers, body: JSON.stringify({ option: '打开仓库页' }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).decisions[0].chosen.option, '打开仓库页');
  assert.deepEqual(ctx.calls[0], ['s1', 'star-click', '打开仓库页', { by: '主人', source: 'web', other: false }]);
  const other = await fetch(`${ctx.url}/api/scheduling-sessions/s1/decisions/star-click`, { method: 'POST', headers, body: JSON.stringify({ option: '其他想法', other: true }) });
  assert.equal(other.status, 200);
  assert.equal(ctx.calls[1][3].other, true);
  const again = await fetch(`${ctx.url}/api/scheduling-sessions/s1/decisions/done`, { method: 'POST', headers, body: JSON.stringify({ option: '打开仓库页' }) });
  assert.equal(again.status, 409);
  const noMarker = await fetch(`${ctx.url}/api/scheduling-sessions/s1/decisions/star-click`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noMarker.status, 403);
  assert.equal(ctx.calls.length, 3);
});

test('App 点卡：POST /api/mobile/sessions/:id/decisions/:did 需设备凭据，来源记 app', async t => {
  const ctx = await serverSetup(t);
  const origin = new URL(ctx.url).origin;
  const headers = token => ({ 'content-type': 'application/json', 'x-console-request': '1', 'x-forwarded-proto': 'https', origin, ...(token ? { 'x-device-token': token } : {}) });
  const route = `${ctx.url}/api/mobile/sessions/s1/decisions/star-click`;
  assert.equal((await fetch(route, { method: 'POST', headers: headers(), body: '{"option":"打开仓库页"}' })).status, 401);
  assert.equal((await fetch(route, { method: 'POST', headers: { ...headers(ctx.token), 'x-console-request': '0' }, body: '{"option":"打开仓库页"}' })).status, 403);
  assert.equal(ctx.calls.length, 0, '鉴权失败不触达会话');
  const ok = await fetch(route, { method: 'POST', headers: headers(ctx.token), body: '{"option":"打开仓库页"}' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ctx.calls[0], ['s1', 'star-click', '打开仓库页', { by: '主人', source: 'app', other: false }]);
  const other = await fetch(route, { method: 'POST', headers: headers(ctx.token), body: JSON.stringify({ option: '其他想法', other: true }) });
  assert.equal(other.status, 200);
  assert.equal(ctx.calls[1][3].other, true);
});

// ---- 两端渲染：待决 / 已选定 / 不合格卡（设计稿 ⑨ A/B/C） ----
const pendingCard = () => { const s = createDecisionState(); ingestReply(s, block([STAR]), { now }); return publicDecisions(s); };
const chosenCard = () => { const s = createDecisionState(); ingestReply(s, block([STAR]), { now }); pickOption(s, 'star-click', '打开仓库页', { by: '主人', source: 'web', now }); return publicDecisions(s); };
const rejectedCard = () => { const s = createDecisionState(); ingestReply(s, block([{ ...STAR, options: [STAR.options[0]] }]), { now }); return publicDecisions(s); };

async function withDom() {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  return dom;
}

test('网页决策卡：待决显示收益代价、推荐与理由、每个选项一颗「选这个」', async () => {
  const { textOf } = await withDom();
  const { renderDecisionCards } = await import('../public/views.mjs');
  const view = pendingCard();
  const [card] = renderDecisionCards({ id: 's1', decisions: view.decisions, decisionRejects: view.rejected });
  const text = textOf(card);
  for (const clause of ['星标点击后怎么上星？', '不决定的后果', '打开仓库页（推荐）', '收益：无需任何授权', '代价：使用者多点一步', '推荐理由：不持有任何凭据']) assert.ok(text.includes(clause), clause);
  const all = (function collect(el, out = []) { if (el?.dataset?.action === 'pick-decision') out.push(el); for (const c of el?.children || []) collect(c, out); return out; })(card);
  assert.equal(all.length, 2);
  assert.equal(all[0].dataset.id, 's1|star-click|打开仓库页');
  assert.equal(all[0].textContent, '选这个');
  assert.ok(text.includes('我有其他想法'));
  assert.ok(text.includes('提交想法'));
});

test('网页决策卡：已选定只显示所选·选择人·时间；不合格卡只显示退回提示', async () => {
  const { textOf } = await withDom();
  const { renderDecisionCards } = await import('../public/views.mjs');
  const chosen = chosenCard();
  const [card] = renderDecisionCards({ id: 's1', decisions: chosen.decisions, decisionRejects: [] });
  const text = textOf(card);
  assert.match(text, /已选：打开仓库页 · 主人 · /);
  assert.ok(!text.includes('选这个'), '已选定不可再改');
  const rejected = rejectedCard();
  const nodes = renderDecisionCards({ id: 's1', decisions: rejected.decisions, decisionRejects: rejected.rejected });
  assert.equal(nodes.length, 1);
  assert.equal(textOf(nodes[0]), '这张卡不合格，已退回设计会话重写，不会展示给你');
  assert.deepEqual(renderDecisionCards({ id: 's1' }), []);
});

test('App 决策卡：三态与网页同文案，点选回调带决策编号与选项', async () => {
  const { textOf } = await withDom();
  const { decisionCardNodes } = await import('../mobile/app/www/pages/sessions.mjs');
  const picks = [];
  const pending = pendingCard();
  const [card] = decisionCardNodes({ decisions: pending.decisions, decisionRejects: [] }, (id, option, button, other) => picks.push([id, option, other]));
  const text = textOf(card);
  for (const clause of ['星标点击后怎么上星？', '打开仓库页（推荐）', '收益：一步完成。', '代价：要新增登录授权流程。', '推荐理由：']) assert.ok(text.includes(clause), clause);
  const buttons = (function collect(el, out = []) { if (el?.attrs?.['data-action'] === 'decision-pick') out.push(el); for (const c of el?.children || []) collect(c, out); return out; })(card);
  assert.equal(buttons.length, 2);
  buttons[1].click();
  assert.deepEqual(picks, [['star-click', '使用者授权后一键上星', undefined]]);
  const find = (el, pred) => pred(el) ? el : (el.children || []).map(child => find(child, pred)).find(Boolean);
  const input = find(card, el => el.tag === 'textarea');
  const submit = find(card, el => el.textContent === '提交想法');
  input.value = '其他决定'; submit.click();
  assert.deepEqual(picks.at(-1), ['star-click', '其他决定', true]);
  const chosen = chosenCard();
  assert.match(textOf(decisionCardNodes({ decisions: chosen.decisions }, () => {})[0]), /已选：打开仓库页 · 主人 · /);
  const rejected = rejectedCard();
  assert.equal(textOf(decisionCardNodes({ decisions: [], decisionRejects: rejected.rejected }, () => {})[0]), '这张卡不合格，已退回设计会话重写，不会展示给你');
});

test('两端都带设计交互标记', () => {
  const read = rel => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', rel), 'utf8');
  for (const rel of ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs']) assert.ok(read(rel).includes('design:decision-pick-option'), rel);
  for (const marker of ['design:decision-pick-by-word', 'design:decision-writeback']) assert.ok(read('src/decision-card.mjs').includes(marker), marker);
});
