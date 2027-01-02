import test from 'node:test';
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { mkdtempSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SessionArchive, ArchiveError, CONTINUATION_TURNS, resumeArchivedSession, toArchiveSummary } from '../src/session-archive.mjs';

const root = () => mkdtempSync(path.join(tmpdir(), 'archive-home-'));

test('save and load round-trips session records with transcripts', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const record = {
    id: '11111111-2222-3333-4444-555555555555',
    project: '/workspace/demo',
    agent: 'Codex ACP',
    prompt: '首轮调度说明',
    continuedFrom: null,
    messages: [{ role: 'user', text: '看看状态', at: '2026-11-15T01:00:00Z' }, { role: 'agent', text: '正在看', at: '2026-11-15T01:01:00Z' }],
    createdAt: '2026-11-15T01:00:00Z',
    updatedAt: '2026-11-15T01:01:00Z',
    closedAt: null,
    endStatus: 'active',
  };
  await archive.save(record);
  const loaded = await archive.read(record.id);
  assert.equal(loaded.project, '/workspace/demo');
  assert.equal(loaded.kind, 'scheduling', 'legacy archives default to scheduling');
  assert.equal(loaded.messages.length, 2);
  assert.equal(loaded.endStatus, 'active');
});

test('loading marks still-active sessions as interrupted and persists the flag', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  await archive.save({ id: 'aaaaaaaa-0000-0000-0000-000000000001', project: '/p/a', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'active' });
  await archive.save({ id: 'aaaaaaaa-0000-0000-0000-000000000002', project: '/p/b', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: '2026-11-15T02:00:00Z', endStatus: 'closed' });
  const { sessions: list } = await archive.loadAllDetailed({ markActive: true });
  const interrupted = list.find(item => item.id.endsWith('1'));
  const closed = list.find(item => item.id.endsWith('2'));
  assert.equal(interrupted.endStatus, 'interrupted', 'a session left active is evidence of a restart');
  assert.equal(closed.endStatus, 'closed', 'explicitly closed sessions stay closed');
  const onDisk = JSON.parse(readFileSync(path.join(home, 'console-sessions', 'aaaaaaaa-0000-0000-0000-000000000001.json'), 'utf8'));
  assert.equal(onDisk.endStatus, 'interrupted', 'the flag is written back');
});

test('archive rejects ids outside the uuid whitelist', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  await assert.rejects(() => archive.read('../escape'), ArchiveError);
  await assert.rejects(() => archive.read('plain-name'), ArchiveError);
});

test('oversized transcripts drop the oldest messages and flag truncation', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const big = '字'.repeat(4000);
  const messages = Array.from({ length: 400 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', text: big, at: '2026-11-15T01:00:00Z' }));
  const record = { id: 'bbbbbbbb-0000-0000-0000-000000000001', project: '/p/big', messages, createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'active' };
  await archive.save(record);
  const loaded = await archive.read(record.id);
  assert.ok(loaded.truncated, 'truncation must be flagged');
  assert.ok(loaded.messages.length < 400, 'oldest messages are dropped');
  assert.equal(loaded.messages.at(-1).text, big, 'the newest message survives');
});

test('corrupt archive files are skipped with a note instead of crashing the list', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  await archive.save({ id: 'cccccccc-0000-0000-0000-000000000001', project: '/p/ok', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'closed' });
  writeFileSync(path.join(home, 'console-sessions', 'dddddddd-0000-0000-0000-000000000009.json'), '{broken');
  let reads = 0;
  const hook = createHook({ init(_id, type) { if (type === 'FSREQPROMISE') reads += 1; } }).enable();
  let result;
  try { result = await archive.loadAllDetailed(); }
  finally { hook.disable(); }
  const { sessions, errors } = result;
  assert.ok(reads > 0, 'Listing history must use asynchronous filesystem reads');
  assert.equal(sessions.length, 1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /dddddddd/);
});

test('completed history is retained and never pruned automatically', async () => {
  const home = root();
  const archive = new SessionArchive(home, { retention: 3 });
  for (let i = 0; i < 5; i++) {
    const id = `eeeeeeee-0000-0000-0000-00000000000${i}`;
    await archive.save({ id, project: `/p/${i}`, messages: [], createdAt: `2026-11-1${i}T01:00:00Z`, updatedAt: `2026-11-1${i}T01:00:00Z`, closedAt: null, endStatus: 'closed' });
  }
  const files = readdirSync(path.join(home, 'console-sessions')).filter(name => name.endsWith('.json') && name !== 'index.json');
  assert.equal(files.length, 5, 'completed sessions remain available even beyond the old retention count');
});

test('continuation prompt carries the last turns and a resume instruction', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const messages = Array.from({ length: 14 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', text: `消息${i}`, at: '2026-11-15T01:00:00Z' }));
  const record = { id: 'ffffffff-0000-0000-0000-000000000001', project: '/p/demo', agent: 'Codex ACP', prompt: '首轮', continuedFrom: null, messages, createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'interrupted' };
  await archive.save(record);
  const prompt = await archive.buildContinuation(record.id);
  assert.match(prompt, /会话续跑/);
  assert.match(prompt, /先简要汇报上次中断时的状态/);
  assert.ok(!prompt.includes('消息0') && !prompt.includes('消息3'), 'older turns are left out');
  assert.ok(prompt.includes('消息4') && prompt.includes('消息13'), `the last ${CONTINUATION_TURNS} turns are included`);
});

// design:resume-platform-dropdown / design:resume-no-fallback
const resumeFixture = async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const id = 'abababab-0000-0000-0000-000000000001';
  await archive.save({ id, kind: 'design', project: '/p/demo', agent: 'Codex ACP', platform: 'old-platform', prompt: '首轮', messages: [{ role: 'user', text: '继续', at: '2026-11-15T01:00:00Z' }], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'interrupted' });
  const starts = [];
  const manager = { archive, async start(options) { starts.push(options); if (options.platform === 'dead') { const e = new Error('所选平台 ACP 握手失败，未启动会话'); e.status = 502; throw e; } return { id: 'new-session' }; } };
  return { id, starts, manager };
};

test('resume: 默认平台 = 管理后台平台，不带旧存档平台', async () => {
  const { id, starts, manager } = await resumeFixture();
  const result = await resumeArchivedSession(manager, id, { tieringEnabled: true });
  assert.equal(result.id, 'new-session');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].platform, null, '不回退存档里的旧平台');
  assert.equal(starts[0].continuedFrom, id);
});

test('resume: 分档未开启且没选平台 → 提示并且不创建会话', async () => {
  const { id, starts, manager } = await resumeFixture();
  await assert.rejects(() => resumeArchivedSession(manager, id, { tieringEnabled: false }), /管理后台未开启平台分档，请先开启/);
  assert.equal(starts.length, 0);
});

test('resume: 显式改选以选的为准，即使分档未开启', async () => {
  const { id, starts, manager } = await resumeFixture();
  await resumeArchivedSession(manager, id, { platform: ' codebuddy ', tieringEnabled: false });
  assert.equal(starts[0].platform, 'codebuddy');
});

test('resume: 调度会话走 Hub 不按平台启动，分档未开启也不拦截', async () => {
  const { starts, manager } = await resumeFixture();
  const sid = 'abababab-0000-0000-0000-000000000002';
  await manager.archive.save({ id: sid, kind: 'scheduling', project: '/p/demo', agent: 'Codex ACP', prompt: '首轮', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'closed' });
  await resumeArchivedSession(manager, sid, { tieringEnabled: false });
  assert.equal(starts.length, 1);
  assert.equal(starts[0].kind, 'scheduling');
  assert.equal(starts[0].platform, null);
});

test('resume: 调度会话指定平台 → 拒绝，不静默忽略所选平台', async () => {
  const { starts, manager } = await resumeFixture();
  const sid = 'abababab-0000-0000-0000-000000000003';
  await manager.archive.save({ id: sid, kind: 'scheduling', project: '/p/demo', agent: 'Codex ACP', prompt: '首轮', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'closed' });
  await assert.rejects(() => resumeArchivedSession(manager, sid, { platform: 'claude', tieringEnabled: true }), error => error instanceof ArchiveError && error.status === 400 && /不能指定平台/.test(error.message));
  assert.equal(starts.length, 0);
});

test('resume: 失败提示写明未创建会话、不回退旧平台；同项目冲突原样上抛', async () => {
  const { id, manager } = await resumeFixture();
  await assert.rejects(() => resumeArchivedSession(manager, id, { tieringEnabled: false }), error => error.status === 409 && /未创建会话，不回退旧平台/.test(error.message));
  await assert.rejects(() => resumeArchivedSession(manager, id, { platform: 'dead' }), error => error.status === 502 && /握手失败.*。未创建会话，不回退旧平台/.test(error.message));
  const conflict = { sessionId: 'x', kind: 'design', project: '/p/demo' };
  manager.start = async () => { const e = new Error('项目已有进行中的设计会话'); e.status = 409; e.conflict = conflict; throw e; };
  await assert.rejects(() => resumeArchivedSession(manager, id, { tieringEnabled: true }), error => error.conflict === conflict);
});

test('resume: 所选平台握手失败 → 原样报错，不换平台重试', async () => {
  const { id, starts, manager } = await resumeFixture();
  await assert.rejects(() => resumeArchivedSession(manager, id, { platform: 'dead', tieringEnabled: true }), /握手失败/);
  assert.equal(starts.length, 1, '只尝试一次，不回退');
  assert.equal(starts[0].platform, 'dead');
});

// 路由层：网页 /api/scheduling-sessions/:id/continue 与 App /api/mobile/sessions/:id/continue 共用同一平台决策。
// design:resume-platform-dropdown（两端）/ design:resume-no-fallback
const routeFixture = async (t, { tiering = true } = {}) => {
  const { mkdirSync, rmSync } = await import('node:fs');
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const home = root();
  const project = path.join(home, 'demo');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  const rulesFile = path.join(home, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  writeFileSync(path.join(home, 'platform-models.json'), JSON.stringify({ enabled: tiering }));
  const archive = new SessionArchive(path.join(home, 'archive'));
  const id = 'cdcdcdcd-0000-0000-0000-000000000001';
  await archive.save({ id, kind: 'design', project, agent: 'Codex ACP', platform: 'old-platform', prompt: '首轮', messages: [{ role: 'user', text: '继续', at: '2026-11-15T01:00:00Z' }], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', closedAt: null, endStatus: 'interrupted' });
  const starts = [];
  const sessions = {
    archive,
    async listArchived() { return [await archive.read(id)]; },
    async continueSession() { throw new Error('旧 continueSession 会回退存档平台，不应被调用'); },
    async start(options) {
      starts.push(options);
      if (options.platform === 'dead') { const e = new Error('所选平台 ACP 握手失败，未启动会话'); e.status = 502; throw e; }
      return { id: 'new-session', kind: options.kind, platform: options.platform || 'admin-default' };
    },
    async list() { return []; },
  };
  const store = createDeviceStore({ file: path.join(home, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: '测试手机', platform: 'Android' });
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:9', ownerKey: 'k', sourceKey: 's', host: '127.0.0.1', root: home, rulesFile, projectRoots: [home], deviceAuth: store }, sessions);
  const url = await listen(server);
  t.after(async () => { await close(server); rmSync(home, { recursive: true, force: true }); });
  const post = (pathname, body, extra = {}) => fetch(url + pathname, { method: 'POST', headers: { 'content-type': 'application/json', 'x-console-request': '1', origin: url, ...extra }, body: JSON.stringify(body), signal: AbortSignal.timeout(6000) });
  return {
    id, starts,
    web: body => post(`/api/scheduling-sessions/${id}/continue`, body),
    app: (body, extra = {}) => post(`/api/mobile/sessions/${id}/continue`, body, { 'x-forwarded-proto': 'https', 'x-device-token': bound.deviceToken, ...extra }),
  };
};

for (const side of ['web', 'app']) {
  test(`resume route (${side}): 默认 = 管理后台平台，不回退存档旧平台`, async t => {
    const ctx = await routeFixture(t);
    const response = await ctx[side]({});
    assert.equal(response.status, 201);
    assert.equal(ctx.starts.length, 1);
    assert.equal(ctx.starts[0].platform, null);
    assert.equal(ctx.starts[0].continuedFrom, ctx.id);
  });
  test(`resume route (${side}): 显式改选以选的为准`, async t => {
    const ctx = await routeFixture(t);
    assert.equal((await ctx[side]({ platform: 'claude' })).status, 201);
    assert.equal(ctx.starts[0].platform, 'claude');
  });
  test(`resume route (${side}): 分档未开启 → 409 提示，不创建会话`, async t => {
    const ctx = await routeFixture(t, { tiering: false });
    const response = await ctx[side]({});
    assert.equal(response.status, 409);
    assert.match((await response.json()).error, /管理后台未开启平台分档，请先开启/);
    assert.equal(ctx.starts.length, 0);
  });
  test(`resume route (${side}): 所选平台握手失败 → 报错，只尝试一次`, async t => {
    const ctx = await routeFixture(t);
    const response = await ctx[side]({ platform: 'dead' });
    assert.equal(response.status, 502);
    assert.match((await response.json()).error, /握手失败.*不回退旧平台/);
    assert.equal(ctx.starts.length, 1);
  });
}

test('resume route (app): 未绑定 401、缺控制台标记 403、平台非字符串 400', async t => {
  const ctx = await routeFixture(t);
  assert.equal((await ctx.app({}, { 'x-device-token': '' })).status, 401);
  assert.equal((await ctx.app({}, { 'x-console-request': '' })).status, 403);
  assert.equal((await ctx.app({ platform: 42 })).status, 400);
  assert.equal(ctx.starts.length, 0);
});

// App 端：继续调度旁的平台下拉与请求（mobile/app/www/pages/sessions.mjs）。
test('App resume: 下拉默认 = 管理后台平台，调度会话置灰', async () => {
  const { resumePlatformOptions, RESUME_DEFAULT_LABEL } = await import('../mobile/app/www/pages/sessions.mjs');
  const design = resumePlatformOptions([{ id: 'claude', name: 'Claude Code', defaultModel: 'm1' }, { id: '' }, null], 'design');
  assert.equal(design.disabled, false);
  assert.deepEqual(design.options.map(item => item.id), ['', 'claude']);
  assert.equal(design.options[0].label, RESUME_DEFAULT_LABEL);
  assert.equal(design.options[1].label, 'Claude Code · m1');
  const sched = resumePlatformOptions([{ id: 'claude', name: 'Claude Code' }], 'scheduling');
  assert.equal(sched.disabled, true);
  assert.deepEqual(sched.options.map(item => item.id), ['']);
});

test('App resume platform labels translate and preserve platform names and reasons', async () => {
  const { resumePlatformOptions } = await import('../mobile/app/www/pages/sessions.mjs');
  const { setLang } = await import('../mobile/app/www/i18n.mjs');
  globalThis.localStorage = { setItem() {} };
  try {
    setLang('en');
    const result = resumePlatformOptions([{ id: 'demo', name: '用户平台', availability: 'unknown', unavailableReason: '用户说明' }], 'normal');
    assert.match(result.options[0].label, /Default/);
    assert.match(result.options[1].label, /用户平台.*Status unknown.*用户说明/i);
    assert.match(resumePlatformOptions([], 'scheduling').hint, /Scheduling sessions/);
  } finally {
    setLang('zh');
    delete globalThis.localStorage;
  }
});

test('App resume: 带所选平台请求；失败抛服务端原文且只请求一次', async () => {
  const { requestResume } = await import('../mobile/app/www/pages/sessions.mjs');
  const client = { origin: 'https://console.example', tokenStore: { get: async () => 'dev-token' } };
  const calls = [];
  const reply = (status, body) => async (url, init) => { calls.push([url, init]); return { ok: status < 400, status, json: async () => body }; };
  assert.equal((await requestResume(client, 'abc', 'claude', { fetchImpl: reply(201, { id: 'new' }) })).id, 'new');
  assert.equal(new URL(calls[0][0]).pathname, '/api/mobile/sessions/abc/continue');
  assert.deepEqual(JSON.parse(calls[0][1].body), { platform: 'claude' });
  assert.equal(calls[0][1].headers['x-device-token'], 'dev-token');
  await requestResume(client, 'abc', '', { fetchImpl: reply(201, { id: 'new' }) });
  assert.deepEqual(JSON.parse(calls[1][1].body), {}, '没选 = 管理后台平台，不带旧平台');
  await assert.rejects(() => requestResume(client, 'abc', '', { fetchImpl: reply(409, { error: '管理后台未开启平台分档，请先开启。未创建会话，不回退旧平台' }) }), /管理后台未开启平台分档，请先开启/);
  await assert.rejects(() => requestResume(client, 'abc', 'dead', { fetchImpl: reply(502, { error: '所选平台 ACP 握手失败，未启动会话。未创建会话，不回退旧平台' }) }), /握手失败/);
  assert.equal(calls.length, 4, '失败不换平台重试');
});

// 网页端：存档卡「继续调度」旁的平台下拉渲染（public/views.mjs renderArchivedSessions）。
test('web resume: 下拉默认 = 管理后台平台，列出可选平台；调度会话置灰；项目不可用时禁用', async t => {
  const saved = { document: globalThis.document, Option: globalThis.Option };
  t.after(() => { globalThis.document = saved.document; globalThis.Option = saved.Option; });
  const makeNode = tag => ({ tag, className: '', textContent: '', dataset: {}, children: [], attrs: {},
    append(...items) { this.children.push(...items); }, prepend(...items) { this.children.unshift(...items); },
    appendChild(item) { this.children.push(item); return item; },
    setAttribute(key, value) { this.attrs[key] = value; }, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
  globalThis.document = { createElement: makeNode, createTextNode: text => ({ textContent: String(text) }) };
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value; } };
  const { renderArchivedSessions } = await import('../public/views.mjs');
  const record = (id, kind) => ({ id, kind, project: '/p/demo', platform: 'old-platform', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', endStatus: 'closed' });
  const find = (node, match) => match(node) ? node : (node.children || []).map(child => find(child, match)).find(Boolean);
  const selectOf = card => find(card, node => node.tag === 'select');
  const platforms = [{ id: 'claude', name: 'Claude Code', defaultModel: 'm1' }];

  const [design] = renderArchivedSessions([record('aaaaaaaa-1', 'design')], [{ path: '/p/demo' }], platforms);
  const select = selectOf(design);
  assert.equal(select.dataset.resumePlatform, 'aaaaaaaa-1');
  assert.equal(select.disabled, false);
  assert.deepEqual(select.children.map(option => option.value), ['', 'claude'], '首项留空 = 管理后台平台，不出现存档旧平台');
  assert.equal(select.children[0].text, '默认（管理后台设置）');
  assert.equal(select.children[1].text, 'Claude Code · m1');

  const sched = selectOf(renderArchivedSessions([record('bbbbbbbb-1', 'scheduling')], [{ path: '/p/demo' }], platforms)[0]);
  assert.equal(sched.disabled, true);
  assert.deepEqual(sched.children.map(option => option.value), ['']);

  const gone = selectOf(renderArchivedSessions([record('cccccccc-1', 'design')], [], platforms)[0]);
  assert.equal(gone.disabled, true, '项目不可用时下拉随按钮一起禁用');
});

// 返工 P1：轮询每 1–2 秒重建存档卡，下拉选中值不得被冲回「默认」，否则点继续调度会静默改用管理后台平台。
test('web resume: 选定平台后重新渲染不丢值；所选平台已不在清单时保留原选择、不静默换回默认', async t => {
  const saved = { document: globalThis.document, Option: globalThis.Option };
  t.after(() => { globalThis.document = saved.document; globalThis.Option = saved.Option; });
  const makeNode = tag => ({ tag, className: '', textContent: '', dataset: {}, children: [], attrs: {},
    append(...items) { this.children.push(...items); }, prepend(...items) { this.children.unshift(...items); },
    appendChild(item) { this.children.push(item); return item; },
    setAttribute(key, value) { this.attrs[key] = value; }, addEventListener() {}, classList: { add() {}, remove() {}, toggle() {} } });
  globalThis.document = { createElement: makeNode, createTextNode: text => ({ textContent: String(text) }) };
  globalThis.Option = class { constructor(text, value, defaultSelected = false, selected = false) { this.text = text; this.value = value; this.defaultSelected = defaultSelected; this.selected = selected; } };
  const { renderArchivedSessions } = await import('../public/views.mjs');
  const record = { id: 'dddddddd-1', kind: 'normal', project: '/p/demo', platform: 'old-platform', messages: [], createdAt: '2026-11-15T01:00:00Z', updatedAt: '2026-11-15T01:00:00Z', endStatus: 'closed' };
  const find = (node, match) => match(node) ? node : (node.children || []).map(child => find(child, match)).find(Boolean);
  const selectOf = card => find(card, node => node.tag === 'select');
  const chosenOf = select => select.children.filter(option => option.selected).map(option => option.value);
  const platforms = [{ id: 'claude', name: 'Claude Code' }, { id: 'codex', name: 'Codex' }];

  // 显式改选 codex 后的下一轮重建：仍选中 codex
  const kept = selectOf(renderArchivedSessions([record], [{ path: '/p/demo' }], platforms, { 'dddddddd-1': 'codex' })[0]);
  assert.deepEqual(chosenOf(kept), ['codex']);
  assert.equal(kept.value, 'codex');
  // 没改选：默认项选中
  const fresh = selectOf(renderArchivedSessions([record], [{ path: '/p/demo' }], platforms, {})[0]);
  assert.deepEqual(chosenOf(fresh), ['']);
  // 所选平台从清单消失：保留该选择（服务端会报不可用），不退回默认、不回退存档旧平台
  const vanished = selectOf(renderArchivedSessions([record], [{ path: '/p/demo' }], [platforms[0]], { 'dddddddd-1': 'codex' })[0]);
  assert.deepEqual(chosenOf(vanished), ['codex']);
  assert.ok(!vanished.children.some(option => option.value === 'old-platform'));
});

test('web resume: app.mjs 把下拉改选记进 state，重建时传回，继续调度按 state 取平台', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../public/app.mjs', import.meta.url), 'utf8');
  assert.match(source, /resumePlatformChoice\s*:\s*\{\}/, 'state 里有每个存档的平台选择');
  assert.match(source, /renderArchivedSessions\(\[archive\], state\.projects, state\.sessionPlatforms, state\.resumePlatformChoice, state\.artifactsPanel\)/);
  assert.match(source, /dataset\.resumePlatform[\s\S]{0,300}state\.resumePlatformChoice\[[^\]]+\]\s*=/, 'change 事件写回 state');
  assert.match(source, /const platform = state\.resumePlatformChoice\[id\] \|\| undefined/, '继续调度只认 state 里的选择');
});

test('#935 SessionArchive.save 临时文件包含进程号与 randomUUID()，防止同进程并发覆盖', async () => {
  const home = root();
  const seen = [];
  const archive = new SessionArchive(home, { onTempFile: file => seen.push(path.basename(file)) });
  const id = '99999999-8888-4777-8666-555555555555';
  await archive.save({ id, project: '/p/a', messages: [], createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', closedAt: null, endStatus: 'active' });
  await archive.save({ id, project: '/p/a', messages: [{ role: 'user', text: 'hi', at: '2026-12-12T00:00:01Z' }], createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:01Z', closedAt: null, endStatus: 'active' });
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  assert.match(seen[0], new RegExp(`^${id}\\.json\\.${process.pid}\\.[0-9a-f-]{36}\\.tmp$`));
});

test('R7: SessionArchive 持久化往返保留 artifacts 清单（路径、大小、时间、所属轮次）并兼容旧存档', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const id = '12121212-3434-4565-8787-909090909090';
  await archive.save({
    id,
    project: '/workspace/demo',
    agent: 'Codex ACP',
    messages: [],
    artifacts: [
      {
        path: 'docs/report.md',
        name: 'report.md',
        size: 128,
        mtimeMs: 1734864000000,
        at: '2026-12-22T01:00:00.000Z',
        turn: 2,
        kind: 'doc',
      },
      {
        path: 'data/big.bin',
        size: 310 * 1024 * 1024,
        at: '2026-12-22T01:05:00.000Z',
        turn: 3,
        kind: 'file',
        overDownloadLimit: true,
      },
      { path: '', size: 10 },
      null,
    ],
    createdAt: '2026-12-22T00:50:00.000Z',
    updatedAt: '2026-12-22T01:05:00.000Z',
    closedAt: '2026-12-22T01:06:00.000Z',
    endStatus: 'closed',
  });
  const loaded = await archive.read(id);
  assert.equal(Array.isArray(loaded.artifacts), true);
  assert.equal(loaded.artifacts.length, 2, '非法空路径条目应被过滤');
  assert.deepEqual(loaded.artifacts[0], {
    path: 'docs/report.md',
    name: 'report.md',
    size: 128,
    mtimeMs: 1734864000000,
    at: '2026-12-22T01:00:00.000Z',
    turn: 2,
    kind: 'doc',
  });
  assert.equal(loaded.artifacts[1].path, 'data/big.bin');
  assert.equal(loaded.artifacts[1].name, 'big.bin');
  assert.equal(loaded.artifacts[1].turn, 3);
  assert.equal(loaded.artifacts[1].overDownloadLimit, true);

  const summary = toArchiveSummary(loaded);
  assert.equal('messages' in summary, false);
  assert.equal(summary.artifacts.length, 2, 'toArchiveSummary 须保留 artifacts 清单');

  const legacyId = '12121212-3434-4565-8787-909090909091';
  writeFileSync(path.join(home, 'console-sessions', `${legacyId}.json`), JSON.stringify({
    version: 1,
    id: legacyId,
    project: '/workspace/legacy',
    messages: [],
    createdAt: '2026-12-20T00:00:00.000Z',
    updatedAt: '2026-12-20T00:01:00.000Z',
    closedAt: '2026-12-20T00:02:00.000Z',
    endStatus: 'closed',
  }));
  const legacy = await archive.read(legacyId);
  assert.deepEqual(legacy.artifacts, []);
});

test('R7: loadAllDetailed({ markActive: true }) 写回 interrupted 时保留原 artifacts 清单', async () => {
  const home = root();
  const archive = new SessionArchive(home);
  const id = '13131313-3434-4565-8787-909090909090';
  await archive.save({
    id,
    project: '/workspace/demo',
    messages: [],
    artifacts: [{ path: 'docs/turn-1.md', size: 64, at: '2026-12-22T02:00:00.000Z', turn: 1, kind: 'doc' }],
    createdAt: '2026-12-22T02:00:00.000Z',
    updatedAt: '2026-12-22T02:00:00.000Z',
    closedAt: null,
    endStatus: 'active',
  });
  await archive.loadAllDetailed({ markActive: true });
  const reloaded = await archive.read(id);
  assert.equal(reloaded.endStatus, 'interrupted');
  assert.equal(reloaded.artifacts.length, 1);
  assert.equal(reloaded.artifacts[0].path, 'docs/turn-1.md');
  assert.equal(reloaded.artifacts[0].turn, 1);
});
