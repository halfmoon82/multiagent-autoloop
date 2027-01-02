import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';

const chrome = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const skip = existsSync(chromium.executablePath()) || existsSync(chrome) ? false : '未安装 Playwright Chromium';

// 回归（2026-12-06 主人反馈）：
// ① App 推荐项绿色「选这个」被全局 button.primary{width:100%} 撑宽，挤窄选项文字；
// ② App 详情顶部区封顶 42% 且自带滚动，决策卡下半截被消息窗盖住，非推荐项按钮点下去落在消息窗上；
// ③ 网页每 1–2 秒重建会话卡，按下未松开的按钮被换成新节点，click 丢失。
async function setup(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'decision-press-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const record = {
    id: 'design-1', sessionId: 'design-1', kind: 'design', title: '决策卡验收', project: '/work/demo',
    status: 'running', statusText: '运行中', agent: 'Codex', model: 'GPT', prompt: '设计',
    messages: [{ role: 'agent', text: '请选择方案。', at: '2026-12-06T09:00:00Z' }],
    queue: [], queued: [], queuedCount: 0, liveText: '', busy: true, turnStartedAt: '2026-12-06T09:00:00Z',
    createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:00:00Z',
    decisions: [{ id: 'd1', status: 'pending', question: '用哪种存储？', impact: '影响迁移成本', reason: '更稳',
      options: [
        { label: '沿用 SQLite', benefit: '零迁移，现有备份脚本直接可用，运维成本最低', cost: '并发写入受限，后续扩容需要再迁移', recommended: true },
        { label: '换 Postgres', benefit: '并发写入能力强，生态成熟', cost: '需要迁移数据并新增运维', recommended: false },
      ] }],
    decisionRejects: [],
  };
  const picks = [];
  let listCalls = 0;
  const sessions = {
    async list() { listCalls += 1; return [record]; },
    async listArchived() { return []; },
    async pickDecision(id, decisionId, option, meta) { picks.push([id, decisionId, option, meta?.source]); return { id: decisionId, status: 'chosen' }; },
  };
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [] }, sessions);
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true, ...(existsSync(chromium.executablePath()) ? {} : { executablePath: chrome }) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  return { url, browser, deviceAuth, picks, record, listCount: () => listCalls };
}

// 页面每 1–2 秒重建：定位与读取在同一个 page.evaluate 内完成（browser-atomic-lint）。
// 不经 Playwright 自动滚动：按钮中心点必须真的命中按钮本身（没有被别的区域盖住）
const hitsItself = (page, selector, index) => page.evaluate(([sel, i]) => {
  const el = document.querySelectorAll(sel)[i];
  const box = el.getBoundingClientRect();
  return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2) === el;
}, [selector, index]);
const centerOf = (page, selector, index) => page.evaluate(([sel, i]) => {
  const box = document.querySelectorAll(sel)[i].getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}, [selector, index]);

// 按下 → 等至少一次后台刷新 → 松开：修复前网页重建卡片，click 丢失
async function pressAcrossRefresh(page, selector, index, listCount, trigger) {
  const { x, y } = await centerOf(page, selector, index);
  await page.mouse.move(x, y);
  await page.mouse.down();
  const before = listCount();
  if (trigger) await trigger();
  for (let i = 0; i < 60 && listCount() === before; i += 1) await page.waitForTimeout(100);
  assert.ok(listCount() > before, '按住期间应发生过后台刷新');
  await page.waitForTimeout(150);
  await page.mouse.up();
  await page.waitForTimeout(300);
}

test('App 决策卡：推荐项按钮不撑宽，非推荐项不被消息窗盖住，按住跨过刷新仍能选中', { skip }, async t => {
  const { url, browser, deviceAuth, picks, listCount } = await setup(t);
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => { let stored = null; window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } }; window.AutoloopBiometric = { async verify() { return true; } }; });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').click();
  const appButtons = '.sessions-decision-option .sessions-design-btn';
  await page.locator(appButtons).first().waitFor({ state: 'visible' });
  const decision = page.locator('[data-decision="d1"]');
  await decision.locator('textarea').fill('用户决定草稿');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('en'));
  assert.match(await decision.textContent(), /用哪种存储.*沿用 SQLite.*recommended/is);
  assert.match(await decision.textContent(), /Benefit: 零迁移/);
  assert.equal(await decision.locator('[data-action="decision-pick"]').first().textContent(), 'Choose this');
  assert.equal(await decision.locator('textarea').inputValue(), '用户决定草稿');
  await page.evaluate(async () => (await import('/mobile/i18n.mjs')).setLang('zh'));
  assert.equal(await decision.locator('textarea').inputValue(), '用户决定草稿');
  await page.evaluate(() => { document.activeElement?.blur(); document.querySelector('.sessions-detail-top').scrollTop = 0; });
  const layout = await page.evaluate(() => [...document.querySelectorAll('.sessions-decision-option')].map(row => ({
    row: row.getBoundingClientRect().width,
    text: row.querySelector('.sessions-decision-text').getBoundingClientRect().width,
    button: row.querySelector('.sessions-design-btn').getBoundingClientRect().width,
  })));
  assert.equal(layout.length, 2);
  assert.ok(Math.abs(layout[0].button - layout[1].button) < 4, `推荐与非推荐按钮应同宽：${JSON.stringify(layout)}`);
  assert.ok(layout[0].text > layout[0].row * 0.55, `推荐项文字不应被挤窄：${JSON.stringify(layout)}`);
  assert.ok(await hitsItself(page, appButtons, 1), '非推荐项按钮不得被消息窗盖住（不滚动即可点中）');

  await pressAcrossRefresh(page, appButtons, 1, listCount, () => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange'))));
  assert.deepEqual(picks, [['design-1', 'd1', '换 Postgres', 'app']], '按住跨过刷新后松开，必须选中非推荐项');
  assert.deepEqual(errors, []);
});

test('网页决策卡：按住跨过轮询重建仍能选中非推荐项', { skip }, async t => {
  const { url, browser, picks, listCount } = await setup(t);
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  await page.goto(url);
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.locator('.session-kind-tabs [data-kind="design"]').click();
  const webButtons = '.decision-option button[data-action="pick-decision"]';
  await page.locator(webButtons).nth(1).waitFor({ state: 'visible', timeout: 10000 });
  await page.evaluate(sel => document.querySelectorAll(sel)[1].scrollIntoView({ block: 'center' }), webButtons);
  assert.ok(await hitsItself(page, webButtons, 1), '非推荐项按钮应可直接点中');
  await pressAcrossRefresh(page, webButtons, 1, listCount); // 有进行中的轮次：网页每秒轮询重建
  assert.deepEqual(picks, [['design-1', 'd1', '换 Postgres', 'web']], '按住跨过轮询后松开，必须选中非推荐项');
  assert.deepEqual(errors, []);
});

test('Mac 决策卡在慢刷新期间只提交一次，收到回执立即显示已选', { skip }, async t => {
  const { url, browser, deviceAuth, record } = await setup(t);
  const { deviceToken } = deviceAuth.bindDevice({
    token: deviceAuth.createBinding().token, name: '测试 Mac', platform: 'macOS',
  });
  const requestArrived = Promise.withResolvers();
  const decisionReply = Promise.withResolvers();
  const refreshReply = Promise.withResolvers();
  t.after(() => { decisionReply.resolve(); refreshReply.resolve(); });
  let holdRefresh = false;
  let writes = 0;
  const proxy = createDeviceView({
    consoleId: 'test', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: url }), getDeviceToken: () => deviceToken },
    fetchImpl: async (target, options) => {
      if (target.pathname.endsWith('/sessions/design-1/decisions/d1')) {
        writes += 1;
        requestArrived.resolve();
        await decisionReply.promise;
        return Response.json({ ...record, decisions: [{
          ...record.decisions[0], status: 'chosen',
          chosen: { option: '沿用 SQLite', by: '主人', at: '2026-12-06T09:00:00Z' },
        }] });
      }
      if (holdRefresh && target.pathname.endsWith('/api/state')) await refreshReply.promise;
      return fetch(target, options);
    },
  });
  const page = await browser.newPage();
  await page.route('http://device.test/**', async route => {
    const request = route.request();
    const url = new URL(request.url());
    const response = await proxy(new Request(`nomoto://console${url.pathname}${url.search}`, {
      method: request.method(), headers: request.headers(), body: request.postDataBuffer(),
    }));
    await route.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.goto('http://device.test/');
  await page.locator('.nav-item[data-view="sessions"]').click();
  await page.locator('.session-kind-tabs [data-kind="design"]').click();
  const buttons = page.locator('[data-decision="d1"] button[data-action="pick-decision"]');
  await buttons.first().click();
  await requestArrived.promise;
  await page.waitForFunction(() => [...document.querySelectorAll('[data-decision="d1"] button')].every(button => button.disabled), null, { timeout: 3500 });
  holdRefresh = true;
  decisionReply.resolve();
  await page.locator('[data-decision="d1"].chosen .decision-banner').waitFor({ timeout: 3500 });
  assert.match(await page.locator('[data-decision="d1"] .decision-banner').innerText(), /沿用 SQLite/);
  assert.equal(writes, 1);
});


test('App 已选择卡片默认折叠，长标题不挤占回复区，详情可展开', { skip }, async t => {
  const { url, browser, deviceAuth, record } = await setup(t);
  record.prompt = '很长的会话标题'.repeat(30);
  record.title = record.prompt;
  record.messages = [{ role: 'agent', text: '需要阅读的完整回复。'.repeat(80), at: '2026-12-06T09:00:00Z' }];
  record.decisions = [{ id: 'd1', status: 'chosen', question: '已经选择的详细问题', chosen: { option: '方案一', by: '主人', at: '2026-12-06T09:00:00Z' } }];
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => { let stored = null; window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } }; window.AutoloopBiometric = { async verify() { return true; } }; });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click(); await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click(); await page.locator('.sessions-item').click();
  await page.locator('.sessions-decision-card.chosen').waitFor();
  const geometry = await page.evaluate(() => ({ height: document.querySelector('.sessions-message-window').getBoundingClientRect().height, expanded: document.querySelector('.sessions-decision-card.chosen').open, titleHeight: document.querySelector('.sessions-detail-title').getBoundingClientRect().height }));
  assert.equal(geometry.expanded, false);
  assert.ok(geometry.height >= 160, `回复区过小：${geometry.height}px`);
  assert.ok(geometry.titleHeight < 60, `长标题应保持紧凑：${geometry.titleHeight}px`);
  await page.locator('.sessions-decision-card.chosen summary').click();
  assert.match(await page.locator('.sessions-decision-card.chosen').innerText(), /已经选择的详细问题/);
  record.decisions.push({ id: 'd2', status: 'chosen', question: '另一项决策', chosen: { option: '方案二', by: '主人', at: '2026-12-06T09:01:00Z' } });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => document.querySelector('[data-decision="d2"]'));
  assert.equal(await page.evaluate(() => document.querySelector('[data-decision="d1"]').open), true, '刷新卡片时保留已展开的决策');
  await page.locator('.sessions-detail-title').click();
  assert.equal(await page.locator('.sessions-detail-title').getAttribute('aria-expanded'), 'true');
  assert.equal(await page.locator('.sessions-title-dialog p').innerText(), record.title, '弹层展示完整标题');
  await page.locator('.sessions-title-dialog button').click();
  await page.setViewportSize({ width: 320, height: 440 });
  await page.waitForTimeout(450);
  assert.ok(await page.evaluate(() => {
    const input = document.querySelector('.sessions-composer-input').getBoundingClientRect();
    return input.top >= 0 && input.bottom <= innerHeight;
  }), '键盘压缩视口时输入框仍可达');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(450);
  assert.ok(await page.evaluate(() => document.querySelector('.sessions-message-window').clientHeight >= 160), '恢复视口后阅读区恢复');
  await page.evaluate(() => { document.querySelector('.sessions-message-window').scrollTop = 0; });
  record.messages.push({ role: 'agent', text: '新增的回复。', at: '2026-12-06T09:01:00Z' });
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await page.waitForFunction(() => document.querySelector('.sessions-message-window')?.textContent.includes('新增的回复。'));
  assert.equal(await page.evaluate(() => document.querySelector('.sessions-message-window').scrollTop), 0, '阅读历史时新回复不能强制滚到底');
});
