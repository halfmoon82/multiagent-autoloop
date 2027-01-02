// design-confirm-card 节点（设计稿 ⑥）：点卡 / 口头 / 摘要变化三条路径，两端渲染，网页与 App 路由。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createDesignConfirmState, observeDesign, confirmDesign, requestRevision, isSpokenConfirm, publicDesignConfirm,
  readSessionDesign, createDesignConfirmService, readDesignConfirmState, writeDesignConfirmState, DesignConfirmError,
} from '../src/design-confirm.mjs';

const AT = new Date('2026-12-03T09:40:00+08:00');
const now = () => AT;
const DESIGN = { planId: 'p1', digest: 'a'.repeat(64), title: 'App 与网页回归修复', surfaceCount: 9, previewPath: 'docs/design/x/refs/a.html', summary: 'App 与网页回归修复 · 9 个设计面' };

function project() {
  const root = mkdtempSync(path.join(tmpdir(), 'design-confirm-'));
  mkdirSync(path.join(root, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(root, 'docs', 'design', 'x', 'refs'), { recursive: true });
  writeFileSync(path.join(root, 'docs/design/x/refs/a.html'), '<html>v1</html>');
  writeFileSync(path.join(root, 'docs/design/x/design-manifest.json'), JSON.stringify({
    schema: 1, designId: 'x', artifacts: [{ path: 'docs/design/x/refs/a.html', sha256: 'f'.repeat(64) }],
    surfaces: [{ id: 's1', route: 'r', viewports: ['1x1'], states: ['a'], interactions: [], referencePaths: ['docs/design/x/refs/a.html'] }],
  }));
  writeFileSync(path.join(root, 'docs/dag-plans/p1.json'), JSON.stringify({ title: '回归修复', design: { manifestPath: 'docs/design/x/design-manifest.json', approvalPath: 'a.json' }, nodes: [] }));
  return root;
}

// ---- 摘要 ----
test('读取项目设计稿：摘要含清单与产物字节，改产物后摘要变；无设计稿的项目返回 null', () => {
  const root = project();
  const first = readSessionDesign(root);
  assert.equal(first.surfaceCount, 1);
  assert.equal(first.planId, 'p1');
  assert.match(first.digest, /^[0-9a-f]{64}$/);
  assert.equal(first.previewPath, 'docs/design/x/refs/a.html');
  assert.equal(readSessionDesign(root).digest, first.digest, '内容不变摘要稳定');
  writeFileSync(path.join(root, 'docs/design/x/refs/a.html'), '<html>v2</html>');
  assert.notEqual(readSessionDesign(root).digest, first.digest);
  assert.equal(readSessionDesign(mkdtempSync(path.join(tmpdir(), 'design-confirm-empty-'))), null);
  assert.equal(readSessionDesign(''), null);
});

test('摘要缓存：产物未变复用，改动后重算', () => {
  const root = project();
  const cache = new Map();
  const a = readSessionDesign(root, cache);
  assert.equal(readSessionDesign(root, cache), a, '未变化返回同一对象');
  writeFileSync(path.join(root, 'docs/design/x/refs/a.html'), '<html>changed-longer-content</html>');
  assert.notEqual(readSessionDesign(root, cache).digest, a.digest);
});

test('同一项目的新设计会话不继承旧计划，当前会话引用计划后才出卡', () => {
  const root = project();
  const service = createDesignConfirmService({ now });
  const fresh = { id: 'new-session', kind: 'design', cwd: root, messages: [], artifacts: [] };
  assert.equal(service.view(fresh), null);
  assert.throws(() => service.confirm(fresh, 'a'.repeat(64)), error => error instanceof DesignConfirmError && error.status === 404);
  assert.equal(service.spoken(fresh, '确认设计稿'), false);
  fresh.messages.push({ role: 'agent', text: '本轮计划见 docs/dag-plans/p1.json' });
  const current = service.view(fresh);
  assert.equal(current.planId, 'p1');
  assert.equal(current.status, 'pending');
  service.confirm(fresh, current.digest);
  writeFileSync(path.join(root, 'docs/design/x/refs/a.html'), '<html>当前稿变化</html>');
  assert.equal(service.view(fresh).status, 'invalidated');
  assert.equal(service.view({ ...fresh, id: 'other-session', messages: [] }), null);
});

test('并行设计会话按自己的计划选择并隔离缓存，旧误认旁车不能复活且支持归档 project 回退', () => {
  const root = project();
  const store = mkdtempSync(path.join(tmpdir(), 'design-confirm-store-'));
  writeFileSync(path.join(root, 'docs/dag-plans/p2.json'), JSON.stringify({ title: '另一计划', design: { manifestPath: 'docs/design/x/design-manifest.json' }, nodes: [] }));
  const service = createDesignConfirmService({ root: store, now });
  const first = { id: 's1', kind: 'design', cwd: root, messages: [{ text: 'docs/dag-plans/p1.json' }] };
  const second = { id: 's2', kind: 'design', cwd: root, artifacts: [{ path: 'docs/dag-plans/p2.json' }] };
  assert.equal(service.view(first).planId, 'p1');
  assert.equal(service.view(second).planId, 'p2');
  assert.equal(service.view(first).planId, 'p1');
  writeDesignConfirmState(store, 'stale', { ...createDesignConfirmState(), planId: 'p1', digest: 'a'.repeat(64) });
  const staleSession = { id: 'stale', kind: 'design', cwd: root, messages: [] };
  assert.equal(service.view(staleSession), null);
  assert.throws(() => service.confirm(staleSession, 'a'.repeat(64)), error => error instanceof DesignConfirmError && error.status === 404);
  assert.equal(service.view({ id: 'arch-ok', kind: 'design', project: root, messages: [{ role: 'agent', text: 'docs/dag-plans/p1.json' }] }).planId, 'p1');
  assert.equal(service.view({ id: 'arch-empty', kind: 'design', project: root, messages: [] }), null);
});

// ---- 路径一：点卡（design:confirm-by-click） ----
test('点卡确认：记录确认人、时间、设计稿摘要，来源为卡片', () => {
  const state = createDesignConfirmState();
  assert.equal(observeDesign(state, DESIGN, { now }), true);
  assert.equal(state.status, 'pending');
  const confirmation = confirmDesign(state, DESIGN.digest, { by: '主人', source: 'web', now });
  assert.deepEqual(confirmation, { by: '主人', at: AT.toISOString(), digest: DESIGN.digest, summary: DESIGN.summary, source: 'web' });
  assert.equal(state.status, 'confirmed');
  assert.equal(publicDesignConfirm(state).confirmation.sourceLabel, '网页卡片');
  assert.equal(confirmDesign(state, DESIGN.digest, { by: '别人', source: 'app', now }).by, '主人', '重复确认不覆盖首次记录');
});

test('摘要不匹配时拒绝记录确认', () => {
  const state = createDesignConfirmState();
  observeDesign(state, DESIGN, { now });
  assert.throws(() => confirmDesign(state, 'b'.repeat(64), { now }), error => error instanceof DesignConfirmError && error.status === 409 && /已更新/.test(error.message));
  assert.throws(() => confirmDesign(state, undefined, { now }), error => error.status === 409);
  assert.equal(state.status, 'pending');
  assert.equal(state.confirmation, null);
  assert.throws(() => confirmDesign(createDesignConfirmState(), DESIGN.digest, { now }), error => error.status === 404);
});

test('需要修改：作废确认并记录意见，空意见拒绝', () => {
  const state = createDesignConfirmState();
  observeDesign(state, DESIGN, { now });
  confirmDesign(state, DESIGN.digest, { now });
  assert.throws(() => requestRevision(state, DESIGN.digest, '  ', { now }), error => error.status === 400);
  const revision = requestRevision(state, DESIGN.digest, '按钮再大一点', { source: 'app', now });
  assert.equal(revision.note, '按钮再大一点');
  assert.equal(state.status, 'revise');
  assert.equal(state.confirmation, null);
  assert.throws(() => requestRevision(state, 'c'.repeat(64), '改', { now }), error => error.status === 409);
});

// ---- 路径二：口头（design:confirm-by-word） ----
test('口头确认只认明确句式：疑问、讨论、否定、迟疑都不记录', () => {
  for (const said of ['确认设计稿', '我确认设计稿', '好的，确认这份设计稿', '设计稿没问题', '设计稿我同意了', '同意设计稿。', '这份设计稿确认了', 'ok 设计稿可以']) assert.equal(isSpokenConfirm(said), true, said);
  for (const said of ['确认设计稿了吗？', '设计稿是不是可以确认', '我还没想好要不要确认设计稿', '不确认设计稿', '设计稿先别确认', '确认设计稿，但是按钮要改', '设计稿要修改', '确认', '好的', '', '随便聊聊设计稿', '我确认一下设计稿有没有问题']) assert.equal(isSpokenConfirm(said), false, said);
});

test('口头确认服务：待确认时记录来源为会话口头确认，已确认后不再重复记录', () => {
  const service = createDesignConfirmService({ now, readDesign: () => DESIGN });
  const session = { id: 's1', kind: 'design', cwd: '/x' };
  assert.equal(service.spoken(session, '随便聊聊'), false);
  assert.equal(service.view(session).status, 'pending');
  assert.equal(service.spoken(session, '确认设计稿'), true);
  const view = service.view(session);
  assert.equal(view.status, 'confirmed');
  assert.equal(view.confirmation.source, 'word');
  assert.equal(view.confirmation.sourceLabel, '会话口头确认');
  assert.equal(view.confirmation.digest, DESIGN.digest);
  assert.equal(service.spoken(session, '确认设计稿'), false);
  assert.equal(service.spoken({ id: 's2', kind: 'normal', cwd: '/x' }, '确认设计稿'), false, '非设计会话不记录');
});

test('点卡与口头等效：任一产生即确认，系统自身不会确认', () => {
  const byClick = createDesignConfirmService({ now, readDesign: () => DESIGN });
  const byWord = createDesignConfirmService({ now, readDesign: () => DESIGN });
  const session = { id: 's1', kind: 'design', cwd: '/x' };
  assert.equal(byClick.view(session).status, 'pending', '读取视图不会自动确认');
  byClick.confirm(session, DESIGN.digest, { source: 'app' });
  byWord.spoken(session, '确认设计稿');
  const a = byClick.view(session); const b = byWord.view(session);
  assert.equal(a.status, 'confirmed'); assert.equal(b.status, 'confirmed');
  assert.equal(a.confirmation.by, '主人'); assert.equal(b.confirmation.by, '主人');
  assert.equal(a.confirmation.digest, b.confirmation.digest);
  assert.equal(a.confirmation.sourceLabel, 'App 卡片');
});

// ---- 路径三：摘要变化（design:confirm-digest-invalidate） ----
test('设计稿改动后摘要变化：已有确认失效并提示重新确认，新摘要可重新确认', () => {
  const state = createDesignConfirmState();
  observeDesign(state, DESIGN, { now });
  confirmDesign(state, DESIGN.digest, { now });
  assert.equal(observeDesign(state, DESIGN, { now }), false, '摘要不变不动状态');
  assert.equal(state.status, 'confirmed');
  const changed = { ...DESIGN, digest: 'd'.repeat(64) };
  assert.equal(observeDesign(state, changed, { now }), true);
  assert.equal(state.status, 'invalidated');
  assert.equal(state.confirmation, null);
  assert.equal(publicDesignConfirm(state).invalidated.at, AT.toISOString());
  assert.throws(() => confirmDesign(state, DESIGN.digest, { now }), error => error.status === 409, '旧摘要不能再确认');
  confirmDesign(state, changed.digest, { now });
  assert.equal(state.status, 'confirmed');
  assert.equal(state.confirmation.digest, changed.digest);
});

test('未确认时设计稿改动：摘要更新、仍待确认；需要修改后设计稿改动回到待确认', () => {
  const state = createDesignConfirmState();
  observeDesign(state, DESIGN, { now });
  observeDesign(state, { ...DESIGN, digest: 'e'.repeat(64) }, { now });
  assert.equal(state.status, 'pending');
  requestRevision(state, state.digest, '改一下', { now });
  observeDesign(state, { ...DESIGN, digest: 'f'.repeat(64) }, { now });
  assert.equal(state.status, 'pending');
});

test('真实文件：确认后改设计稿产物，下一次读取即失效；重启后确认记录不丢', () => {
  const root = project();
  const store = mkdtempSync(path.join(tmpdir(), 'design-confirm-store-'));
  const session = { id: 's1', kind: 'design', cwd: root, messages: [{ role: 'agent', text: 'docs/dag-plans/p1.json' }] };
  const service = createDesignConfirmService({ root: store, now });
  const first = service.view(session);
  service.confirm(session, first.digest, { source: 'web' });
  const restarted = createDesignConfirmService({ root: store, now });
  assert.equal(restarted.view(session).status, 'confirmed', '旁车恢复');
  writeFileSync(path.join(root, 'docs/design/x/refs/a.html'), '<html>改过了</html>');
  const after = restarted.view(session);
  assert.equal(after.status, 'invalidated');
  assert.notEqual(after.digest, first.digest);
  assert.throws(() => restarted.confirm(session, first.digest), error => error.status === 409);
  assert.equal(JSON.parse(readFileSync(path.join(store, 's1.design-confirm.json'), 'utf8')).status, 'invalidated');
});

test('旁车损坏或缺失按空状态；非法会话 id 不落盘', () => {
  const store = mkdtempSync(path.join(tmpdir(), 'design-confirm-bad-'));
  writeFileSync(path.join(store, 's1.design-confirm.json'), '{坏的');
  assert.equal(readDesignConfirmState(store, 's1').digest, null);
  assert.equal(readDesignConfirmState(store, '../x').digest, null);
  writeDesignConfirmState(store, '../x', createDesignConfirmState());
  assert.equal(readDesignConfirmState(null, 's1').digest, null);
});

test('没有设计稿的设计会话与非设计会话不出卡', () => {
  const service = createDesignConfirmService({ now, readDesign: () => null });
  assert.equal(service.view({ id: 's1', kind: 'design', cwd: '/x' }), null);
  assert.equal(createDesignConfirmService({ now, readDesign: () => DESIGN }).view({ id: 's2', kind: 'normal', cwd: '/x' }), null);
  const annotated = createDesignConfirmService({ now, readDesign: () => DESIGN }).annotate([{ id: 'a', kind: 'design', cwd: '/x' }, { id: 'b', kind: 'normal' }]);
  assert.ok(annotated[0].designConfirm); assert.equal(annotated[1].designConfirm, undefined);
});

// ---- 网页与 App 路由 + 口头确认接线 ----
async function serverSetup(t, { design = DESIGN } = {}) {
  const { createConsoleServer } = await import('../src/server.mjs');
  const { createDeviceStore } = await import('../src/device-auth.mjs');
  const { listen, close } = await import('./helpers.mjs');
  const root = mkdtempSync(path.join(tmpdir(), 'design-confirm-api-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ rules: [], agents: {}, sources: {} }));
  const store = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bound = store.bindDevice({ token: store.createBinding().token, name: '测试手机', platform: 'Android' });
  const sent = [];
  const sessions = {
    async list() { return [{ id: 's1', kind: 'design', cwd: '/x', status: 'idle' }, { id: 'n1', kind: 'normal', cwd: '/x', status: 'idle' }]; },
    async send(id, text, options) { sent.push([id, text, options]); return { id }; },
  };
  const designConfirm = createDesignConfirmService({ root, now, readDesign: () => design });
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, rulesFile, projectRoots: [root], deviceAuth: store, designConfirm }, sessions);
  const url = await listen(server);
  t.after(() => close(server));
  return { url, sent, sessions, token: bound.deviceToken, designConfirm, store };
}
const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };

test('网页：会话列表带 designConfirm；点卡确认记来源 web，摘要过期 409，缺请求标记 403', async t => {
  const ctx = await serverSetup(t);
  const list = await (await fetch(`${ctx.url}/api/scheduling-sessions`)).json();
  assert.equal(list[0].designConfirm.status, 'pending');
  assert.equal(list[0].designConfirm.digest, DESIGN.digest);
  assert.equal(list[1].designConfirm, undefined);
  const route = `${ctx.url}/api/scheduling-sessions/s1/design-confirm`;
  assert.equal((await fetch(route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 403);
  const stale = await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'confirm', digest: 'z'.repeat(64) }) });
  assert.equal(stale.status, 409);
  assert.equal(ctx.designConfirm.view({ id: 's1', kind: 'design', cwd: '/x' }).status, 'pending');
  const bad = await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'nuke', digest: DESIGN.digest }) });
  assert.equal(bad.status, 400);
  const ok = await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'confirm', digest: DESIGN.digest }) });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.confirmation.source, 'web');
  assert.equal(body.designConfirm.status, 'confirmed');
  assert.equal((await fetch(`${ctx.url}/api/scheduling-sessions/nope/design-confirm`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'confirm', digest: DESIGN.digest }) })).status, 404);
  assert.equal((await fetch(`${ctx.url}/api/scheduling-sessions/n1/design-confirm`, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'confirm', digest: DESIGN.digest }) })).status, 400);
});

test('网页：需要修改把意见发给设计会话并作废确认', async t => {
  const ctx = await serverSetup(t);
  const route = `${ctx.url}/api/scheduling-sessions/s1/design-confirm`;
  await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'confirm', digest: DESIGN.digest }) });
  const res = await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'revise', digest: DESIGN.digest, note: '按钮太小' }) });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.designConfirm.status, 'revise');
  assert.equal(body.notified, true);
  assert.equal(ctx.sent.length, 1);
  assert.match(ctx.sent[0][1], /按钮太小/);
  assert.equal((await fetch(route, { method: 'POST', headers: webHeaders, body: JSON.stringify({ action: 'revise', digest: DESIGN.digest, note: '' }) })).status, 400);
});

test('App：POST /api/mobile/sessions/:id/design-confirm 需设备凭据，来源记 app 并留审计', async t => {
  const ctx = await serverSetup(t);
  const origin = new URL(ctx.url).origin;
  const headers = token => ({ 'content-type': 'application/json', 'x-console-request': '1', 'x-forwarded-proto': 'https', origin, ...(token ? { 'x-device-token': token } : {}) });
  const route = `${ctx.url}/api/mobile/sessions/s1/design-confirm`;
  const payload = JSON.stringify({ action: 'confirm', digest: DESIGN.digest });
  assert.equal((await fetch(route, { method: 'POST', headers: headers(), body: payload })).status, 401);
  assert.equal((await fetch(route, { method: 'POST', headers: { ...headers(ctx.token), 'x-console-request': '0' }, body: payload })).status, 403);
  assert.equal((await fetch(route, { method: 'POST', headers: { ...headers(ctx.token), 'content-type': 'text/plain' }, body: payload })).status, 415);
  assert.equal(ctx.designConfirm.view({ id: 's1', kind: 'design', cwd: '/x' }).status, 'pending', '鉴权失败不记录');
  assert.equal((await fetch(route, { method: 'POST', headers: headers(ctx.token), body: JSON.stringify({ action: 'confirm', digest: 'q' }) })).status, 409);
  const ok = await fetch(route, { method: 'POST', headers: headers(ctx.token), body: payload });
  assert.equal(ok.status, 200);
  assert.equal((await ok.json()).confirmation.source, 'app');
  const audit = ctx.store.listAudit().map(item => item.action);
  assert.ok(audit.includes('session.design.confirm'), JSON.stringify(audit));
});

test('口头确认接线：设计会话里说「确认设计稿」即记录并照常发送，打断与普通会话不记录', async t => {
  const ctx = await serverSetup(t);
  const probe = { id: 's1', kind: 'design', cwd: '/x' };
  await ctx.sessions.send('s1', '设计稿还没想好要不要确认');
  assert.equal(ctx.designConfirm.view(probe).status, 'pending');
  await ctx.sessions.send('s1', '确认设计稿', { interrupt: true });
  assert.equal(ctx.designConfirm.view(probe).status, 'pending', '打断不记录');
  await ctx.sessions.send('n1', '确认设计稿');
  assert.equal(ctx.designConfirm.view(probe).status, 'pending', '普通会话不记录');
  await ctx.sessions.send('s1', '确认设计稿');
  const view = ctx.designConfirm.view(probe);
  assert.equal(view.status, 'confirmed');
  assert.equal(view.confirmation.source, 'word');
  const last = ctx.sent.at(-1);
  assert.equal(last[0], 's1');
  assert.match(last[1], /^确认设计稿\n\n【设计稿已确认】/);
});

// ---- 两端渲染（设计稿 ⑥ 四态） ----
const viewOf = (status, extra = {}) => ({ ...DESIGN, status, confirmation: null, invalidated: null, revision: null, ...extra });
async function withDom() {
  const dom = await import('./mobile-dag-ring-fake-dom.test.mjs');
  dom.installFakeDom();
  return dom;
}

test('网页确认卡：待确认带打开预览/确认设计稿/需要修改，摘要随按钮 id 带回', async () => {
  const { textOf, walk } = await withDom();
  const { renderDesignConfirmCards, renderCards } = await import('../public/views.mjs');
  const [card] = renderDesignConfirmCards([{ id: 's1', kind: 'design', designConfirm: viewOf('pending') }]);
  const text = textOf(card);
  for (const clause of ['设计稿待确认', 'App 与网页回归修复 · 9 个设计面', '打开预览', '确认设计稿', '需要修改']) assert.ok(text.includes(clause), clause);
  const buttons = walk(card).filter(node => node.dataset?.action);
  assert.deepEqual(buttons.map(node => node.dataset.action), ['artifact-view', 'design-confirm', 'design-revise']);
  assert.equal(buttons[0].dataset.path, DESIGN.previewPath);
  assert.equal(buttons[1].dataset.id, `s1|${DESIGN.digest}`);
  assert.deepEqual(renderDesignConfirmCards([{ id: 'n', kind: 'normal', designConfirm: viewOf('pending') }, { id: 'd', kind: 'design' }]), []);
  const withCards = renderCards({ cards: [] }, [], [{ id: 's1', kind: 'design', designConfirm: viewOf('pending') }]);
  assert.equal(withCards.length, 1);
  assert.equal(textOf(renderCards({ cards: [] }, [], [])[0]), '没有等待您回答的卡片。');
});

test('网页确认卡：已确认只显示确认人·时间·来源；失效与需要修改显示提示', async () => {
  const { textOf, walk } = await withDom();
  const { renderDesignConfirmCards } = await import('../public/views.mjs');
  const confirmed = renderDesignConfirmCards([{ id: 's1', kind: 'design', designConfirm: viewOf('confirmed', { confirmation: { by: '主人', at: AT.toISOString(), digest: DESIGN.digest, sourceLabel: '会话口头确认' } }) }])[0];
  assert.match(textOf(confirmed), /已确认 · 确认人：主人 · .*会话口头确认/);
  assert.equal(walk(confirmed).filter(node => node.dataset?.action).length, 0, '已确认不再有按钮');
  const invalid = renderDesignConfirmCards([{ id: 's1', kind: 'design', designConfirm: viewOf('invalidated', { invalidated: { at: AT.toISOString() } }) }])[0];
  assert.ok(textOf(invalid).includes('设计稿已更新，之前的确认失效，需重新确认'));
  assert.ok(walk(invalid).some(node => node.dataset?.action === 'design-confirm'), '失效后可重新确认');
  const revise = renderDesignConfirmCards([{ id: 's1', kind: 'design', designConfirm: viewOf('revise') }])[0];
  assert.ok(textOf(revise).includes('请输入修改意见（回到设计会话，旧确认作废）'));
});

function appSetup({ sessions, fetchImpl, api } = {}) {
  return import('./mobile-dag-ring-fake-dom.test.mjs').then(async dom => {
    dom.installFakeDom();
    const { mount } = await import('../mobile/app/www/pages/notify.mjs');
    const notifyIndex = await import('../mobile/src/features/notifications/index.mjs');
    const page = dom.makeNode('div');
    const root = dom.makeNode('div');
    const opened = [];
    const doc = { body: dom.makeNode('body'), createElement: dom.makeNode, getElementById: id => (id === 'notify-root' ? root : id === 'page-todos' ? page : null), querySelectorAll: () => [] };
    const win = { location: { origin: 'https://auto.example' }, open: (...args) => opened.push(args), addEventListener() {}, removeEventListener() {} };
    const ctx = {
      state: { phase: 'unlocked', connection: 'online', needsBind: false, canShowMain: () => true },
      hooks: { notify: {} },
      client: {
        origin: 'https://auto.example', tokenStore: { get: async () => 'tok' },
        api: api || (async name => (name === 'sessions' ? sessions : { cards: [], nodeEvents: [] })),
        sessionPreviewTicket: async (id, p) => ({ url: `/mobile/preview?ticket=${id}-${p}` }),
      },
    };
    const unmount = mount(ctx, { doc, win, feature: notifyIndex, setTimer: () => 1, clearTimer() {}, fetchImpl });
    return { dom, page, opened, unmount };
  });
}
const flush = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms));

test('App 确认卡：待办页顶部出卡，点「确认设计稿」带摘要与设备凭据 POST，成功后重读', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push([url, init]); return { ok: true, status: 200, json: async () => ({}) }; };
  const { dom, page, unmount } = await appSetup({ sessions: [{ id: 's1', kind: 'design', designConfirm: viewOf('pending') }], fetchImpl });
  await flush();
  const box = page.children[0];
  assert.ok(box, '待办页有确认卡容器');
  const text = dom.textOf(box);
  for (const clause of ['设计稿待确认', 'App 与网页回归修复 · 9 个设计面', '打开预览', '确认设计稿', '需要修改']) assert.ok(text.includes(clause), clause);
  const confirm = dom.walk(box).find(node => node.textContent === '确认设计稿' && node.tag === 'button');
  confirm.click();
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'https://auto.example/api/mobile/sessions/s1/design-confirm');
  assert.deepEqual(JSON.parse(calls[0][1].body), { action: 'confirm', digest: DESIGN.digest });
  assert.equal(calls[0][1].headers['x-device-token'], 'tok');
  assert.equal(calls[0][1].headers['x-console-request'], '1');
  unmount();
});

test('App 确认卡：摘要过期时就地提示重新确认；已确认只显示确认记录；失效显示提示', async () => {
  const fetchImpl = async () => ({ ok: false, status: 409, json: async () => ({ error: '设计稿已更新，卡片上的摘要已过期，请刷新后重新确认' }) });
  const stale = await appSetup({ sessions: [{ id: 's1', kind: 'design', designConfirm: viewOf('invalidated', { invalidated: { at: AT.toISOString() } }) }], fetchImpl });
  await flush();
  assert.ok(stale.dom.textOf(stale.page.children[0]).includes('设计稿已更新，之前的确认失效，需重新确认'));
  stale.dom.walk(stale.page.children[0]).find(node => node.textContent === '确认设计稿').click();
  await flush();
  assert.match(stale.dom.textOf(stale.page.children[0]), /请刷新后重新确认/);
  stale.unmount();
  const done = await appSetup({ sessions: [{ id: 's1', kind: 'design', designConfirm: viewOf('confirmed', { confirmation: { by: '主人', at: AT.toISOString(), digest: DESIGN.digest, sourceLabel: 'App 卡片' } }) }] });
  await flush();
  const text = done.dom.textOf(done.page.children[0]);
  assert.match(text, /已确认 · 确认人：主人 · .*App 卡片/);
  assert.ok(!text.includes('需要修改'));
  done.unmount();
});

test('App 确认卡：需要修改展开输入框，空意见不提交，有意见带 note 提交；打开预览走票据', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => { calls.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({}) }; };
  const { dom, page, opened, unmount } = await appSetup({ sessions: [{ id: 's1', kind: 'design', designConfirm: viewOf('pending') }], fetchImpl });
  await flush();
  const box = page.children[0];
  const button = text => dom.walk(box).find(node => node.tag === 'button' && node.textContent === text);
  button('需要修改').click();
  button('发送修改意见').click();
  await flush();
  assert.equal(calls.length, 0);
  const input = dom.walk(box).find(node => node.tag === 'input');
  input.value = '按钮再大一点';
  button('发送修改意见').click();
  await flush();
  assert.deepEqual(calls, [{ action: 'revise', note: '按钮再大一点', digest: DESIGN.digest }]);
  button('打开预览').click();
  await flush();
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], `https://auto.example/mobile/preview?ticket=s1-${DESIGN.previewPath}`);
  unmount();
});

test('两端与服务端都带设计交互标记', () => {
  const read = rel => readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', rel), 'utf8');
  for (const rel of ['public/views.mjs', 'mobile/app/www/pages/notify.mjs']) assert.ok(read(rel).includes('design:confirm-by-click'), rel);
  for (const marker of ['design:confirm-by-word', 'design:confirm-digest-invalidate']) assert.ok(read('src/design-confirm.mjs').includes(marker), marker);
});
