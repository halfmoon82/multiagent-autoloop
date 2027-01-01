import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SchedulingSessionManager, parseUpgradeSuggestion } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor } from './fake-acp.mjs';

// session-type-first-turn ②：普通会话首轮按 S1 建议升级 → 「建议改开设计会话」卡 → 开设计会话 / 留在本会话。
const SUGGEST = '这件事涉及多个模块，需要先把需求、验收和拆分定下来。\nS1：17→建议设计会话（可同时开工的节点约 4 个；预计跨天；失败代价高）';
const reply = text => ({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

function env() {
  const root = mkdtempSync(path.join(tmpdir(), 'upgrade-mgr-'));
  const home = path.join(root, 'home'); const scripts = path.join(home, 'scripts');
  const project = path.join(root, 'project'); const userCodex = path.join(root, 'user-codex');
  mkdirSync(scripts, { recursive: true }); mkdirSync(path.join(project, '.git'), { recursive: true }); mkdirSync(userCodex);
  return { home, scripts, project, userCodex };
}
// 每次 spawn 取下一个假适配器：原普通会话与升级出的设计会话各用各的进程。
function managerFor(e, fakes) {
  const queue = [...fakes];
  return new SchedulingSessionManager({ cwd: e.project, adapterPath: '/fixed/acp.js', spawnFn: () => queue.shift().child, writableDir: e.scripts, archiveRoot: e.home, userCodexHome: e.userCodex, settleMs: 5 });
}
const prompts = fake => fake.requests.filter(r => r.method === 'session/prompt').map(r => r.params.prompt.map(p => p.text).join('\n'));
const view = (m, id) => m.list().find(s => s.id === id);

test('parseUpgradeSuggestion 只认固定格式的评分行', () => {
  assert.deepEqual(parseUpgradeSuggestion(SUGGEST), { score: 17, reason: '可同时开工的节点约 4 个；预计跨天；失败代价高' });
  assert.deepEqual(parseUpgradeSuggestion('S1: 18 -> 建议设计会话(跨天)'), { score: 18, reason: '跨天' });
  assert.equal(parseUpgradeSuggestion('改好了，测试全绿。'), null);
  assert.equal(parseUpgradeSuggestion('S1：12→轻规划'), null, '不建议升级的评分行不出卡');
});

test('普通会话回复带 S1 建议行即出卡；日常回复不出卡', async () => {
  const e = env();
  const quiet = fakeAcp({ updates: [reply('改好了。')] });
  const loud = fakeAcp({ updates: [reply(SUGGEST)] });
  const m = managerFor(e, [quiet]);
  const a = await m.start({ kind: 'normal', project: e.project, prompt: '把报错改成中文' });
  await waitFor(() => view(m, a.id)?.status === 'idle');
  assert.equal(view(m, a.id).upgrade, null);
  m.dispose();
  const m2 = managerFor(e, [loud]);
  const b = await m2.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统，从 PRD 开始' });
  await waitFor(() => view(m2, b.id)?.upgrade?.status === 'pending');
  assert.equal(view(m2, b.id).upgrade.score, 17);
  assert.match(view(m2, b.id).upgrade.reason, /预计跨天/);
  m2.dispose();
});

test('开设计会话：新建设计会话带设计提示词与原会话摘要，成功后自动关闭原普通会话', async () => {
  const e = env();
  const origin = fakeAcp({ updates: [reply(SUGGEST)] });
  const design = fakeAcp({ updates: [reply('先确认需求。')] });
  const m = managerFor(e, [origin, design]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统，从 PRD 开始' });
  await waitFor(() => view(m, s.id)?.upgrade?.status === 'pending' && view(m, s.id).status === 'idle');
  const result = await m.upgradeSession(s.id, 'design', { by: '主人', source: 'web' });
  assert.equal(result.session.kind, 'design');
  assert.equal(result.session.continuedFrom, s.id);
  assert.equal(result.originClosed, true);
  assert.equal(result.closePending, false);
  assert.equal(result.origin.upgrade.status, 'design');
  assert.equal(result.origin.upgrade.designSessionId, result.session.id);
  assert.equal(view(m, s.id), undefined, '原普通会话已关闭（进归档）');
  await waitFor(() => prompts(design).length > 0);
  const first = prompts(design)[0];
  assert.match(first, /设计会话/);
  assert.match(first, /做一个多租户的计费系统/, '带上原会话摘要');
  assert.match(first, /S1：17/);
  const archived = await m.listArchived();
  assert.ok(archived.some(item => item.id === s.id), '原会话转录保留在归档');
  m.dispose();
});

test('留在本会话：卡变为已选定、不可再改，之后不再就此提醒', async () => {
  const e = env();
  const origin = fakeAcp({ updates: [reply(SUGGEST)] });
  const m = managerFor(e, [origin]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统' });
  await waitFor(() => view(m, s.id)?.upgrade?.status === 'pending' && view(m, s.id).status === 'idle');
  const stayed = await m.upgradeSession(s.id, 'stay', { by: '主人', source: 'app' });
  assert.equal(stayed.origin.upgrade.status, 'stay');
  assert.equal(stayed.origin.upgrade.source, 'app');
  await assert.rejects(() => m.upgradeSession(s.id, 'design'), error => error.status === 409);
  // 下一轮 agent 又输出建议行：不再出卡。
  await m.send(s.id, '继续');
  await waitFor(() => prompts(origin).length === 2 && view(m, s.id).status === 'idle');
  assert.equal(view(m, s.id).upgrade.status, 'stay');
  await assert.rejects(() => m.upgradeSession(s.id, 'nope'), error => error.status === 400);
  m.dispose();
});

test('新建设计会话失败（409）：如实报原因，原会话不关、卡仍可再选', async () => {
  const e = env();
  const blocker = fakeAcp({ updates: [reply('已有设计会话。')] });
  const origin = fakeAcp({ updates: [reply(SUGGEST)] });
  const design = fakeAcp({ updates: [reply('好的。')] });
  const m = managerFor(e, [blocker, origin, design]);
  const existing = await m.start({ kind: 'design', project: e.project, prompt: '另一个设计' });
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统' });
  await waitFor(() => view(m, s.id)?.upgrade?.status === 'pending' && view(m, s.id).status === 'idle' && view(m, existing.id)?.status === 'idle');
  await assert.rejects(() => m.upgradeSession(s.id, 'design'), error => error.status === 409 && /已有进行中的设计会话/.test(error.message));
  const kept = view(m, s.id);
  assert.equal(kept.status, 'idle', '原会话保持不变');
  assert.equal(kept.upgrade.status, 'pending', '卡仍可再选');
  assert.match(kept.upgrade.error, /已有进行中的设计会话/);
  await m.close(existing.id);
  const retried = await m.upgradeSession(s.id, 'design');
  assert.equal(retried.session.kind, 'design');
  assert.equal(retried.originClosed, true);
  m.dispose();
});

test('原会话正在运行一轮：不打断，等该轮结束再关', async () => {
  const e = env();
  const origin = fakeAcp({ updates: [reply(SUGGEST)], promptDelayMs: 120 });
  const design = fakeAcp({ updates: [reply('好的。')] });
  const m = managerFor(e, [origin, design]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统' });
  await waitFor(() => view(m, s.id)?.upgrade?.status === 'pending' && view(m, s.id).status === 'idle');
  await m.send(s.id, '顺便看下现状');
  assert.equal(view(m, s.id).status, 'running');
  const result = await m.upgradeSession(s.id, 'design');
  assert.equal(result.originClosed, false);
  assert.equal(result.closePending, true);
  assert.equal(view(m, s.id).status, 'running', '不打断当前轮');
  assert.ok(!origin.requests.some(r => r.method === 'session/cancel'), '没有发取消');
  await waitFor(() => view(m, s.id) === undefined, 3000);
  m.dispose();
});

test('关闭原会话失败不影响已建好的设计会话', async () => {
  const e = env();
  const origin = fakeAcp({ updates: [reply(SUGGEST)] });
  const design = fakeAcp({ updates: [reply('好的。')] });
  const m = managerFor(e, [origin, design]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '做一个多租户的计费系统' });
  await waitFor(() => view(m, s.id)?.upgrade?.status === 'pending' && view(m, s.id).status === 'idle');
  const realClose = m.close.bind(m);
  m.close = async id => { if (id === s.id) throw new Error('关不掉'); return realClose(id); };
  const result = await m.upgradeSession(s.id, 'design');
  assert.equal(result.session.kind, 'design');
  assert.equal(result.originClosed, false);
  assert.match(result.closeError, /关不掉/);
  assert.equal(view(m, result.session.id).kind, 'design');
  m.dispose();
});

test('continueSession 可选 kind：换类型续接，按新类型注入设计提示词', async () => {
  const e = env();
  const origin = fakeAcp({ updates: [reply('普通回复。')] });
  const design = fakeAcp({ updates: [reply('设计回复。')] });
  const m = managerFor(e, [origin, design]);
  const s = await m.start({ kind: 'normal', project: e.project, prompt: '先聊聊计费' });
  await waitFor(() => view(m, s.id)?.status === 'idle');
  await m.close(s.id);
  const continued = await m.continueSession(s.id, { kind: 'design' });
  assert.equal(continued.kind, 'design');
  await waitFor(() => prompts(design).length > 0);
  assert.match(prompts(design)[0], /设计会话/);
  m.dispose();
});

// ---- 两端渲染：待选 / 已选开设计会话 / 已选留在本会话 / 新建失败（设计稿 ② A–D） ----
async function withDom() {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  return dom;
}

test('App 升级卡英文界面保留原始理由和错误', async () => {
  const { textOf } = await withDom();
  const { upgradeCardNodes } = await import('../mobile/app/www/pages/sessions.mjs');
  const { setLang } = await import('../public/i18n.mjs');
  const doc = globalThis.document;
  const storage = globalThis.localStorage;
  globalThis.localStorage = { setItem() {} };
  globalThis.document = { documentElement: {} };
  try {
    setLang('en');
    globalThis.document = doc;
    const nodes = upgradeCardNodes({ ...PENDING, reason: '用户理由', error: '用户错误' }, () => {});
    assert.match(textOf(nodes[0]), /Suggest opening a design session.*S1: 17.*Reason: 用户理由/s);
    assert.match(textOf(nodes[1]), /Could not create a design session: 用户错误/);
  } finally {
    globalThis.document = { documentElement: {} };
    setLang('zh');
    globalThis.document = doc;
    globalThis.localStorage = storage;
  }
});
const collect = (el, match, out = []) => { if (match(el)) out.push(el); for (const c of el?.children || []) collect(c, match, out); return out; };
const PENDING = { score: 17, reason: '可同时开工的节点约 4 个；预计跨天；失败代价高', status: 'pending', error: null };

test('网页「建议改开设计会话」卡：待选两颗按钮；选定后只显示结果；失败如实显示原因且仍可再选', async () => {
  const { textOf } = await withDom();
  const { renderUpgradeCard } = await import('../public/views.mjs');
  const [card] = renderUpgradeCard({ id: 's1', kind: 'normal', upgrade: PENDING });
  const text = textOf(card);
  for (const clause of ['建议改开设计会话', 'S1：17 → 建议设计会话', '理由：可同时开工的节点约 4 个']) assert.ok(text.includes(clause), clause);
  const buttons = collect(card, el => el?.dataset?.action === 'session-upgrade');
  assert.deepEqual(buttons.map(b => [b.textContent, b.dataset.id]), [['开设计会话', 's1|design'], ['留在本会话', 's1|stay']]);
  const [design] = renderUpgradeCard({ id: 's1', kind: 'normal', upgrade: { ...PENDING, status: 'design' } });
  assert.equal(collect(design, el => el?.dataset?.action === 'session-upgrade').length, 0);
  assert.match(textOf(design), /已选：开设计会话/);
  const [stay] = renderUpgradeCard({ id: 's1', kind: 'normal', upgrade: { ...PENDING, status: 'stay' } });
  assert.match(textOf(stay), /已选：留在本会话。本会话不再就此提醒。/);
  const failed = renderUpgradeCard({ id: 's1', kind: 'normal', upgrade: { ...PENDING, error: '项目 x 已有进行中的设计会话（a1b2c3d4），请先关闭再开启' } });
  assert.equal(failed.length, 2);
  assert.equal(collect(failed[0], el => el?.dataset?.action === 'session-upgrade').length, 2, '失败后卡仍可再选');
  assert.match(textOf(failed[1]), /没能新建设计会话：.*已有进行中的设计会话.*本会话保持不变，不会关闭。/);
  assert.deepEqual(renderUpgradeCard({ id: 's1', kind: 'normal', upgrade: null }), []);
  assert.deepEqual(renderUpgradeCard({ id: 's1', kind: 'design', upgrade: PENDING }), [], '只属于普通会话');
});

test('App「建议改开设计会话」卡：与网页同文案，点选回调带 design / stay', async () => {
  const { textOf } = await withDom();
  const { upgradeCardNodes, UPGRADE_TEXT } = await import('../mobile/app/www/pages/sessions.mjs');
  const web = await import('../public/views.mjs');
  assert.deepEqual({ ...UPGRADE_TEXT, failed: UPGRADE_TEXT.failed('x') }, { ...web.UPGRADE_TEXT, failed: web.UPGRADE_TEXT.failed('x') }, '两端同一份文案');
  const choices = [];
  const [card] = upgradeCardNodes(PENDING, choice => choices.push(choice));
  assert.match(textOf(card), /S1：17 → 建议设计会话/);
  const buttons = collect(card, el => String(el?.attrs?.['data-action'] || '').startsWith('upgrade-'));
  assert.equal(buttons.length, 2);
  buttons[0].click(); buttons[1].click();
  assert.deepEqual(choices, ['design', 'stay']);
  const [chosen] = upgradeCardNodes({ ...PENDING, status: 'design' }, () => {});
  assert.equal(collect(chosen, el => String(el?.attrs?.['data-action'] || '').startsWith('upgrade-')).length, 0);
  assert.match(textOf(chosen), /已选：开设计会话/);
  const failed = upgradeCardNodes({ ...PENDING, error: '已有进行中的设计会话（a1b2c3d4）' }, () => {});
  assert.match(textOf(failed[1]), /本会话保持不变，不会关闭/);
  assert.deepEqual(upgradeCardNodes(null, () => {}), []);
});

test('网页卡点选路由：POST /api/scheduling-sessions/:id/upgrade 来源记 web，失败如实透传', async t => {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { SchedulingSessionError } = await import('../src/scheduling-session.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const { writeFileSync } = await import('node:fs');
  const root = mkdtempSync(path.join(tmpdir(), 'upgrade-api-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const calls = [];
  const sessions = {
    async list() { return []; },
    async upgradeSession(id, choice, meta) {
      calls.push([id, choice, meta]);
      if (id === 'busy') throw new SchedulingSessionError('项目 x 已有进行中的设计会话（a1b2c3d4），请先关闭再开启', { status: 409 });
      return { origin: { id }, session: { id: 'd1', kind: 'design' }, originClosed: true, closePending: false, closeError: null };
    },
  };
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, rulesFile, projectRoots: [root] }, sessions);
  const url = await listen(server);
  t.after(() => close(server));
  const headers = { 'content-type': 'application/json', 'x-console-request': '1' };
  const ok = await fetch(`${url}/api/scheduling-sessions/s1/upgrade`, { method: 'POST', headers, body: JSON.stringify({ choice: 'design' }) });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).session.kind, 'design');
  assert.deepEqual(calls[0], ['s1', 'design', { by: '主人', source: 'web' }]);
  const busy = await fetch(`${url}/api/scheduling-sessions/busy/upgrade`, { method: 'POST', headers, body: JSON.stringify({ choice: 'design' }) });
  assert.equal(busy.status, 409);
  assert.match((await busy.json()).error, /已有进行中的设计会话/);
  const noMarker = await fetch(`${url}/api/scheduling-sessions/s1/upgrade`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"choice":"stay"}' });
  assert.equal(noMarker.status, 403);
  assert.equal(calls.length, 2);
});

test('App 新建页：默认普通会话、没有「推荐」后缀、手动选择优先', async () => {
  const { buildNewSessionForm } = await import('../mobile/src/features/sessions/index.mjs');
  const form = buildNewSessionForm({ projects: [{ id: '/p', label: 'P' }], prompt: '做一个多租户的计费系统，从 PRD 开始', selectedKind: 'normal' });
  assert.equal(form.selectedKind, 'normal');
  assert.ok(form.kindOptions.every(option => !option.recommended));
  const manual = buildNewSessionForm({ projects: [{ id: '/p', label: 'P' }], prompt: 'x', selectedKind: 'design' });
  assert.equal(manual.selectedKind, 'design');
  const { readFileSync } = await import('node:fs');
  const page = readFileSync(new URL('../mobile/app/www/pages/sessions.mjs', import.meta.url), 'utf8');
  assert.ok(!page.includes("' · 推荐'"), 'App 类型芯片不再带「· 推荐」');
  assert.ok(!page.includes('write.classify('), 'App 新建页不再请求首句分类');
  const web = readFileSync(new URL('../public/app.mjs', import.meta.url), 'utf8');
  assert.ok(!web.includes("' · 推荐'"), '网页不再带「· 推荐」');
  assert.ok(!web.includes('/api/session-classify'), '网页新建页不再请求首句分类');
});

test('设计交互标记：verifier 要求的文件里都有 design:<交互id>', async () => {
  const { readFileSync } = await import('node:fs');
  const read = rel => readFileSync(new URL(`../${rel}`, import.meta.url), 'utf8');
  const BOTH = ['public/app.mjs', 'mobile/app/www/pages/sessions.mjs'];
  const MARKERS = {
    'newsession-default-normal': ['src/server.mjs', ...BOTH],
    'newsession-no-recommend': BOTH,
    'newsession-manual-wins': BOTH,
    'upgrade-card-suggest': ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs'],
    'upgrade-open-design': ['src/scheduling-session.mjs'],
    'upgrade-stay': ['public/views.mjs', 'mobile/app/www/pages/sessions.mjs'],
    'upgrade-auto-close-origin': ['src/scheduling-session.mjs'],
    'upgrade-failure-keeps-origin': ['src/scheduling-session.mjs'],
  };
  for (const [id, files] of Object.entries(MARKERS)) for (const rel of files) assert.ok(read(rel).includes(`design:${id}`), `${rel} 缺 design:${id}`);
});
