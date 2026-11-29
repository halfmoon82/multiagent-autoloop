import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { searchSessions, SEARCH_SCOPE_TEXT } from '../public/views.mjs';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { archiveSearchSummary, SessionArchive } from '../src/session-archive.mjs';

const active = [
  { id: 'aaaa1111', kind: 'scheduling', project: '/x/alpha', prompt: '修复登录页', messages: [{ role: 'user', text: '请检查支付回调' }] },
  { id: 'bbbb2222', kind: 'design', project: '/x/beta', prompt: '设计看板', messages: [] },
];
const archived = [
  { id: 'cccc3333-0000-0000-0000-000000000000', project: '/x/alpha', prompt: '历史调度', searchSummary: { title: '迁移数据库', summary: '已完成索引重建' }, messages: [] },
  { id: 'dddd4444-0000-0000-0000-000000000000', project: '/x/gamma', prompt: '归档提示词 hello', summaryError: true, messages: [] },
];

test('空关键词不产生搜索结果', () => {
  assert.equal(searchSessions({ query: '  ', active, archived }), null);
});
test('进行中按首轮提示词/最新标题/项目名/会话 ID 匹配并标注来源', () => {
  const byPrompt = searchSessions({ query: '登录', active, archived });
  assert.deepEqual(byPrompt.active.map(hit => hit.session.id), ['aaaa1111']);
  assert.deepEqual(byPrompt.active[0].sources, ['首轮提示词']);
  assert.deepEqual(searchSessions({ query: '支付', active, archived }).active[0].sources, ['标题']);
  assert.deepEqual(searchSessions({ query: 'beta', active, archived }).active[0].sources, ['项目名']);
  assert.deepEqual(searchSessions({ query: 'bbbb', active, archived }).active[0].sources, ['会话 ID']);
});
test('已归档按标题/摘要/项目名匹配，分组各有条数', () => {
  const result = searchSessions({ query: '索引', active, archived });
  assert.equal(result.active.length, 0);
  assert.deepEqual(result.archived.map(hit => hit.session.id.slice(0, 4)), ['cccc']);
  assert.deepEqual(result.archived[0].sources, ['归档摘要']);
  const byProject = searchSessions({ query: 'alpha', active, archived });
  assert.equal(byProject.active.length, 1); assert.equal(byProject.archived.length, 1);
  assert.deepEqual(searchSessions({ query: '迁移', active, archived }).archived[0].sources, ['标题']);
});
test('摘要读取失败降级为首轮提示词/项目名匹配并标注', () => {
  const result = searchSessions({ query: 'hello', active, archived });
  assert.equal(result.archived.length, 1);
  assert.equal(result.archived[0].degraded, true);
  assert.deepEqual(result.archived[0].sources, ['首轮提示词']);
  assert.equal(searchSessions({ query: '索引', active, archived: [archived[1]] }).archived.length, 0);
});
test('摘要缺失（旧接口无 searchSummary）也降级而不是报错', () => {
  const result = searchSessions({ query: '提示词', active: [], archived: [{ id: 'e1', project: '/p/z', prompt: '归档提示词', messages: [] }] });
  assert.equal(result.archived[0].degraded, true);
});
test('无结果时给出覆盖范围说明', () => {
  const result = searchSessions({ query: '不存在的词', active, archived });
  assert.equal(result.active.length + result.archived.length, 0);
  assert.match(SEARCH_SCOPE_TEXT, /标题.*首轮提示词.*项目名.*归档摘要/);
});
test('关键词大小写不敏感', () => {
  assert.equal(searchSessions({ query: 'HELLO', active, archived }).archived.length, 1);
});

test('archiveSearchSummary 只取既有元数据，不读全文', () => {
  const record = { prompt: 'p', messages: [{ role: 'user', text: ' 第一句\n问题 ' }, { role: 'agent', text: 'x'.repeat(500) }, { role: 'agent', text: '结论 OK' }] };
  const summary = archiveSearchSummary(record);
  assert.equal(summary.title, '第一句 问题');
  assert.equal(summary.summary, '结论 OK');
  assert.deepEqual(archiveSearchSummary({ prompt: '仅提示词', messages: [] }), { title: '仅提示词', summary: '' });
  assert.deepEqual(archiveSearchSummary(null), { title: '', summary: '' });
});
test('SessionArchive 往返后摘要可用', async () => {
  const archive = new SessionArchive(mkdtempSync(path.join(tmpdir(), 'ss-')));
  const id = '11111111-2222-3333-4444-555555555555';
  await archive.save({ id, project: '/x/p', prompt: 'hi', messages: [{ role: 'agent', text: '收尾' }] });
  assert.equal(archiveSearchSummary(await archive.read(id)).summary, '收尾');
});

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('浏览器：搜索→分组→点击归档结果→只读归档视图；无结果提示覆盖范围', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'session-search-browser-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = path.join(root, 'alpha'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const sessions = {
    async list() { return [{ id: 'live-1', kind: 'scheduling', agent: 'Codex ACP', cwd: repo, project: repo, status: 'idle', statusText: '待命', prompt: '巡检支付回调', messages: [{ role: 'user', text: '巡检支付回调', at: '2026-11-14T00:00:00Z' }], liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: '2026-11-14T00:00:00Z', updatedAt: '2026-11-14T00:00:00Z' }]; },
    async listArchived() { return [{ id: 'deadbeef-aaaa-bbbb-cccc-ddddeeee0001', project: repo, agent: 'Codex ACP', prompt: '旧首轮', continuedFrom: null, messages: [{ role: 'user', text: '迁移支付数据库', at: '2026-11-15T00:00:00Z' }, { role: 'agent', text: '支付索引重建完成', at: '2026-11-15T00:01:00Z' }], createdAt: '2026-11-15T00:00:00Z', updatedAt: '2026-11-15T00:01:00Z', closedAt: null, endStatus: 'closed', truncated: false }]; },
    dispose() {},
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'session-search-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 1000 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator('#session-search').fill('支付');
  await page.waitForFunction(() => document.querySelectorAll('#session-items .search-group-head').length === 2);
  const snapshot = () => page.evaluate(() => ({
    heads: [...document.querySelectorAll('#session-items .search-group-head')].map(node => node.textContent),
    active: document.querySelectorAll('#session-items .search-hit:not(.archived-hit)').length,
    archived: document.querySelectorAll('#session-items .archived-hit').length,
    marks: [...document.querySelectorAll('#session-items mark')].map(node => node.textContent),
    sources: [...document.querySelectorAll('#session-items .search-source')].map(node => node.textContent),
  }));
  const found = await snapshot();
  assert.deepEqual(found.heads, ['进行中 1 条', '已归档 1 条']);
  assert.equal(found.active, 1); assert.equal(found.archived, 1);
  assert.ok(found.marks.length >= 2 && found.marks.every(text => text === '支付'), '命中关键词高亮');
  assert.ok(found.sources.some(text => text.includes('首轮提示词')) && found.sources.some(text => text.includes('标题')));
  await page.evaluate(() => document.querySelector('#session-items .archived-hit [data-action="view-archive"]').click()); // atomic-ok: 单次页内定位并点击
  await page.waitForFunction(() => !!document.querySelector('#session-workspace-body .run-card.archived'));
  const view = await page.evaluate(() => ({ text: document.querySelector('#session-workspace-body .run-card.archived').textContent, readonly: !document.querySelector('#session-workspace-body textarea') }));
  assert.ok(view.text.includes('支付索引重建完成'), '归档只读视图展示转录');
  assert.ok(view.readonly, '归档视图无输入框');
  await page.locator('#session-search').fill('完全不存在');
  await page.waitForFunction(() => document.querySelector('#session-items .empty')?.textContent.includes('搜索范围'));
  const empty = await page.evaluate(() => document.querySelector('#session-items .empty').textContent);
  assert.match(empty, /没有找到匹配“完全不存在”/);
  assert.match(empty, /标题、首轮提示词、项目名、归档摘要/);
  assert.deepEqual(errors, []);
});
