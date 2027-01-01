import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { CLOSEOUT_MARKER, isCloseoutReportComplete } from '../src/session-closeout.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

// closeout-ask-close：收口汇报全部处理完才发「收口已完成，是否关闭本会话」卡；关闭只由主人点；选保留同一轮不再问。
const reply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const DONE = '【收口汇报】\n- 会话主任务：已完成（所有需求已交付）\n1. 未推送提交：已处理（已推送到 feat/x）\n2. 已合并 worktree：不需要处理（本会话没建过）';
const OPEN = '【收口汇报】\n1. 未推送提交：已处理（已推送）\n2. 已合并 worktree：未处理（还在等审阅）';

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'closeout-ask-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  return { home, scripts, project, userCodex };
}
function managerFor(e, fake) {
  return new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => fake.child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex, settleMs: 5 });
}
const view = (m, id) => m.list().find(s => s.id === id);
const nudge = `${CLOSEOUT_MARKER}本会话刚结束一轮，发现 1 项未收口：`;

test('isCloseoutReportComplete：逐项已处理/不需要处理才算完成；有未完成项、无条目、无标记都不算', () => {
  assert.equal(isCloseoutReportComplete(DONE), true);
  assert.equal(isCloseoutReportComplete(OPEN), false);
  assert.equal(isCloseoutReportComplete('【收口汇报】\n都弄完了'), false, '没有逐项条目无法确认');
  assert.equal(isCloseoutReportComplete('1. 已处理'), false, '没有汇报标记');
  assert.equal(isCloseoutReportComplete('【收口汇报】\n- 某项：已处理\n- 另一项：待处理（等主人）'), false);
});


test('主线状态必须明确且唯一；缺失、未知、未完成或矛盾时不提议关闭', () => {
  const items = '【收口汇报】\n- 工作区：已处理';
  for (const state of ['', '\n- 会话主任务：未完成（费用还未实现）', '\n- 会话主任务：待核实', '\n- 会话主任务：已完成（仍有费用未完成）', '\n- 会话主任务：已完成（等待 PR 审阅）', '\n- 会话主任务：已完成（已交付）\n- 会话主任务：未完成（在途 PR）']) {
    assert.equal(isCloseoutReportComplete(items + state), false, state || '主线状态缺失');
  }
  assert.equal(isCloseoutReportComplete(items + '\n- 会话主任务：已完成（已交付）'), true);
  assert.equal(isCloseoutReportComplete(items + '\n- 会话主任务：已完成（已交付）\n仍有费用未实现'), false, '非列表正文中的未完成事项也不得忽略');
});

test('仅巡检项全绿但缺失主线状态时，真实会话不得显示关闭卡', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply('【收口汇报】\n- 工作区：已处理')] });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  assert.equal(view(m, s.id).closeoutAsk, null);
  assert.match(view(m, s.id).messages.at(-1).text, /会话主任务：待核实/, '缺失主线状态时汇报必须如实显示待核实');
  m.dispose();
});

test('已有新消息排队时，即使主线汇报已完成也不能提议关闭', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply(DONE)], promptDelayMs: 80 });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await m.send(s.id, '费用问题尚未完成');
  await waitFor(() => fake.requests.filter(r => r.method === 'session/prompt').length === 2);
  assert.notEqual(view(m, s.id)?.closeoutAsk?.status, 'pending');
  m.dispose();
});

test('主线重新推进后撤销先前的关闭卡，不能用过期结论关闭会话', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply(DONE)] });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await waitFor(() => view(m, s.id)?.closeoutAsk?.status === 'pending');
  await m.send(s.id, '继续处理还未完成的费用问题');
  await waitFor(() => view(m, s.id)?.status === 'idle');
  assert.notEqual(view(m, s.id)?.closeoutAsk?.status, 'pending');
  await assert.rejects(() => m.upgradeSession(s.id, 'closeout-close'), error => error.status === 409 || error.status === 400);
  m.dispose();
});

test('isCloseoutReportComplete：巡检项全绿但主任务行未完成 → 不算收口，不出关闭卡（2026-12-05 发布中途被问关闭实证）', () => {
  const report = `【收口汇报】
1. 回收 worktree：已处理（已 remove 并删分支）
2. 补台账：已处理（两条 fix 条目已推 main）
- 会话主任务：v1.9.0 发布未完成（还有 4 个 PR 在审阅链上）（未完成）

发布流程继续。`;
  assert.equal(isCloseoutReportComplete(report), false, '主任务行带「未完成」即拦下关闭卡');
});

test('汇报含未完成项不发卡；全部处理完发一张卡；卡待选时再汇报不重复', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply(OPEN)] });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  assert.equal(view(m, s.id).closeoutAsk, null);
  m.dispose();
  const e2 = env();
  const fake2 = fakeAcp({ updates: [reply(DONE)] });
  const m2 = managerFor(e2, fake2);
  const t = await m2.start({ kind: 'normal', project: e2.project, prompt: nudge });
  await waitFor(() => view(m2, t.id)?.closeoutAsk?.status === 'pending');
  const askedAt = view(m2, t.id).closeoutAsk.askedAt;
  await m2.send(t.id, nudge);
  await waitFor(() => fake2.requests.filter(r => r.method === 'session/prompt').length === 2 && view(m2, t.id).status === 'idle');
  assert.equal(view(m2, t.id).closeoutAsk.askedAt, askedAt, '卡待选时不重发');
  assert.equal(view(m2, t.id).status, 'idle', '汇报本身不会自动关闭会话');
  m2.dispose();
});

test('选关闭走现有关闭接口；选保留后同一轮不再问，下一次收口完成才再出卡', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply(DONE)] });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await waitFor(() => view(m, s.id)?.closeoutAsk?.status === 'pending');
  const kept = await m.upgradeSession(s.id, 'closeout-keep', { source: 'web' });
  assert.equal(kept.origin.closeoutAsk.status, 'keep');
  await assert.rejects(() => m.upgradeSession(s.id, 'closeout-close'), error => error.status === 409);
  // 同一轮（保留之后没有新的收口汇报）不再出卡；下一次收口汇报全部完成才再问。
  await m.send(s.id, '继续干活');
  await waitFor(() => fake.requests.filter(r => r.method === 'session/prompt').length === 2 && view(m, s.id).status === 'idle');
  assert.equal(view(m, s.id).closeoutAsk.status, 'keep');
  await m.send(s.id, nudge);
  await waitFor(() => view(m, s.id)?.closeoutAsk?.status === 'pending');
  const closed = await m.upgradeSession(s.id, 'closeout-close', { source: 'app' });
  assert.equal(closed.originClosed, true);
  assert.equal(view(m, s.id), undefined, '会话进归档');
  m.dispose();
});

test('关闭失败如实带回原因，卡保持待选', async () => {
  const e = env();
  const fake = fakeAcp({ updates: [reply(DONE)] });
  const m = managerFor(e, fake);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: nudge });
  await waitFor(() => view(m, s.id)?.closeoutAsk?.status === 'pending');
  const real = m.close.bind(m);
  m.close = async () => { throw new Error('关不掉'); };
  await assert.rejects(() => m.upgradeSession(s.id, 'closeout-close'), /关不掉/);
  assert.equal(view(m, s.id).closeoutAsk.status, 'pending');
  assert.match(view(m, s.id).closeoutAsk.error, /关不掉/);
  m.close = real;
  m.dispose();
});

async function withDom() {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  return dom;
}
const collect = (el, match, out = []) => { if (match(el)) out.push(el); for (const c of el?.children || []) collect(c, match, out); return out; };

test('网页与 App 的收口完成卡：待选两颗按钮、同文案；已选或无卡不渲染；失败显示原因且仍可再选', async () => {
  const { textOf } = await withDom();
  const web = await import('../public/views.mjs');
  const app = await import('../mobile/app/www/pages/sessions.mjs');
  assert.deepEqual({ ...app.CLOSEOUT_ASK_TEXT, failed: app.CLOSEOUT_ASK_TEXT.failed('x') }, { ...web.CLOSEOUT_ASK_TEXT, failed: web.CLOSEOUT_ASK_TEXT.failed('x') });
  const [card] = web.renderCloseoutAskCard({ id: 's1', status: 'idle', closeoutAsk: { status: 'pending', error: null } });
  assert.match(textOf(card), /收口已完成，是否关闭本会话/);
  assert.deepEqual(collect(card, el => el?.dataset?.action === 'session-upgrade').map(b => [b.textContent, b.dataset.id]), [['关闭会话', 's1|closeout-close'], ['保留', 's1|closeout-keep']]);
  assert.deepEqual(web.renderCloseoutAskCard({ id: 's1', status: 'idle', closeoutAsk: { status: 'keep' } }), []);
  assert.deepEqual(web.renderCloseoutAskCard({ id: 's1', status: 'idle', closeoutAsk: null }), []);
  const failed = web.renderCloseoutAskCard({ id: 's1', status: 'idle', closeoutAsk: { status: 'pending', error: '会话还在运行一轮' } });
  assert.equal(failed.length, 2);
  assert.match(textOf(failed[1]), /没能关闭会话：会话还在运行一轮。卡片保持待选/);
  const picks = [];
  const [appCard] = app.closeoutAskNodes({ status: 'pending' }, choice => picks.push(choice));
  const buttons = collect(appCard, el => String(el?.attrs?.['data-action'] || '').startsWith('closeout-'));
  assert.equal(buttons.length, 2);
  // 「关闭会话」需二次确认：第一次点只改成「确认关闭」不提交，再点一次才提交。
  buttons[0].click();
  assert.equal(buttons[0].textContent, '确认关闭');
  assert.deepEqual(picks, []);
  buttons[0].click(); buttons[1].click();
  assert.deepEqual(picks, ['closeout-close', 'closeout-keep']);
  assert.deepEqual(app.closeoutAskNodes({ status: 'keep' }, () => {}), []);
});

// 设计验证器按文件查 design:<id> 标记：card 在两端视图，keep / no-auto 在 session-closeout.mjs。
test('设计标记落在验证器要求的文件里', () => {
  const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
  for (const rel of ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs']) assert.ok(read(rel).includes('design:closeout-ask-close-card'), rel);
  for (const id of ['keep', 'no-auto']) assert.ok(read('src/session-closeout.mjs').includes(`design:closeout-ask-close-${id}`), id);
});

test('关闭/归档会话的二次确认文案：空闲说明可再查看，运行中区分中台继续与本机停止', async () => {
  const web = await import('../public/views.mjs');
  assert.match(web.closeSessionConfirmText(null), /已归档与历史/);
  assert.match(web.closeSessionConfirmText({ status: 'idle' }), /之后仍可查看或继续/);
  assert.match(web.closeSessionConfirmText({ status: 'running' }), /正在运行的一轮会被立即停止/);
  assert.match(web.closeSessionConfirmText({ status: 'running', hubSubject: 'scheduling:x' }), /中台正在跑的这一轮会继续/);
  assert.match(web.CLOSEOUT_CONFIRM_TEXT, /确认关闭本会话/);
  const { setLang, t: translate } = await import('../public/i18n.mjs');
  const storage = globalThis.localStorage;
  const document = globalThis.document;
  globalThis.localStorage = { setItem() {} };
  globalThis.document = { documentElement: {} };
  try {
    setLang('en');
    assert.match(web.closeSessionConfirmText({ status: 'running' }), /current turn will be stopped immediately/);
    assert.match(web.closeSessionConfirmText({ status: 'running', hubSubject: 'scheduling:x' }), /current turn on the hub will continue/);
    assert.match(translate(web.CLOSEOUT_CONFIRM_TEXT), /Close this session/);
  } finally { setLang('zh'); globalThis.localStorage = storage; globalThis.document = document; }
});

test('收口卡在网页和 App 中切换英文并保留原始错误', async () => {
  const web = await import('../public/views.mjs');
  const app = await import('../mobile/app/www/pages/sessions.mjs');
  const { setLang } = await import('../public/i18n.mjs');
  const storage = globalThis.localStorage;
  const doc = globalThis.document;
  globalThis.localStorage = { setItem() {} };
  globalThis.document = { documentElement: {} };
  try {
    setLang('en');
    for (const text of [web.CLOSEOUT_ASK_TEXT, app.CLOSEOUT_ASK_TEXT]) {
      assert.match(text.title, /close this session/i);
      assert.match(text.failed('原始错误'), /Couldn't close the session: 原始错误/);
    }
  } finally {
    setLang('zh');
    globalThis.localStorage = storage;
    globalThis.document = doc;
  }
});
