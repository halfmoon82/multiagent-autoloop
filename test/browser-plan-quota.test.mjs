// 套餐余量页面：网页「平台与模型」与手机 App 的真实渲染、状态文案、刷新、时区与 390px 不溢出。
// 余量接口全部用模拟快照拦截，不读本机账号、不访问任何服务商（返回数据未经官方套餐账号核实）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createPlanQuotaPanel, describePlanAccount, formatQuotaTime, renderPlanQuota } from '../mobile/src/features/plan-quota/index.mjs';
import { MOBILE_API_KEYS } from '../mobile/app/www/shell.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  if (process.env.TEST_BROWSER_CHANNEL === 'chrome') return false;
  try { return existsSync(chromium.executablePath()) ? false : 'npm test 阶段未安装 Playwright Chromium，跳过浏览器回归'; } catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const NOW = new Date('2026-12-25T11:20:00.000Z');
const period = (id, label, remaining, resetAt) => ({ id, label, remaining, used: 100 - remaining, total: null, unit: null, resetAt });
const account = (providerId, providerName, status, tools, extra = {}) => ({
  providerId, providerName, status, tools, sharedAccount: tools.length > 1, mergedTools: tools.length > 1 ? tools : [],
  serviceHost: null, officialUrl: null, periods: [], stale: false, lastSuccessAt: null, error: null, ...extra,
});
const SNAPSHOT = {
  generatedAt: NOW.toISOString(),
  accounts: [
    account('kimi', 'Kimi 套餐', 'ok', ['codex', 'claude'], { serviceHost: 'api.kimi.com', periods: [period('5h', '5 小时剩余', 35, '2026-12-25T13:40:00.000Z'), period('weekly', '本周剩余', 71, '2026-12-28T00:00:00.000Z')] }),
    account('google', 'Google Antigravity 套餐', 'ok', ['antigravity'], { periods: [period('weekly', '本周剩余', 71, '2027-01-08T00:00:00.000Z')], stale: true, lastSuccessAt: '2026-12-25T11:12:00.000Z', error: { code: 'timeout', message: '查询超时' } }),
    account('openai', 'ChatGPT 套餐', 'needs-login', ['codex'], { error: { code: 'needs_login', message: '命令行还没有登录' } }),
    account('volcengine', '火山方舟套餐', 'needs-install', ['volcengine-ark'], { error: { code: 'needs_install', message: '没有安装' } }),
    account('zhipu', '智谱 GLM Coding Plan', 'no-credential', ['claude'], { error: { code: 'no_credential', message: 'x' } }),
    account('stepfun', '阶跃星辰 Step Plan', 'error', [], { error: { code: 'timeout', message: '查询超时' } }),
    account('workbuddy', 'WorkBuddy 套餐', 'unsupported', ['workbuddy'], { officialUrl: 'https://www.codebuddy.ai' }),
    account(null, null, 'unsupported', ['claude'], { serviceHost: `${'very-long-relay-host-name.'.repeat(4)}example.com<img src=x>` }),
  ],
};

test('重置时间按客户端时区：今天 / 7 天内 / 更远', () => {
  const at = (iso, zone = 'Asia/Shanghai') => formatQuotaTime(iso, NOW, zone);
  assert.equal(at('2026-12-25T13:40:00.000Z'), '今天 21:40');
  assert.equal(at('2026-12-25T13:40:00.000Z', 'America/New_York'), '今天 08:40');
  assert.equal(at('2026-12-25T16:05:00.000Z'), '周六 00:05', '按当地日期判断是否当天');
  assert.equal(at('2026-12-28T00:00:00.000Z'), '周一 08:00');
  assert.equal(at('2027-01-08T00:00:00.000Z'), '1月8日 08:00');
  assert.equal(at('2026-12-24T01:00:00.000Z'), '12月24日 09:00', '已经过去的日期不写成将来的周几');
  assert.deepEqual([at(null), at('bad')], ['', '']);
});

test('说明文案：共用、命令行账号、暂不支持、旧数据', () => {
  const [kimi, google, openai, , , , buddy, unknown] = SNAPSHOT.accounts;
  const notes = item => describePlanAccount(item, { now: NOW, timeZone: 'Asia/Shanghai' }).notes.join('|');
  assert.equal(describePlanAccount(kimi).title, 'Codex CLI、Claude Code');
  assert.equal(notes(kimi), 'Kimi 套餐 · 两个工具共用');
  assert.match(notes(google), /刷新失败（查询超时），显示的是今天 19:12 的结果/);
  assert.match(notes(openai), /请在控制台所在电脑上登录 ChatGPT 账号\|按命令行登录的账号查询/);
  assert.match(notes(buddy), /没有查询命令，请到官网/);
  assert.match(notes({ ...unknown, serviceHost: 'api.example.com' }), /接的是 api\.example\.com，还不能查询它的余量/);
  assert.equal(describePlanAccount({ ...buddy, officialUrl: 'javascript:alert(1)' }).officialUrl, '');
  assert.ok(MOBILE_API_KEYS.includes('plan-quota'));
});

// 没有浏览器时也守住 DOM 契约与刷新控制器：只实现本模块用到的最小节点接口。
class FakeNode {
  constructor(tag) { this.tagName = tag; this.children = []; this.attrs = {}; this.style = {}; this.parent = null; this.listeners = {}; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(type, handler) { this.listeners[type] = handler; }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceWith(node) { const { parent } = this; node.parent = parent; parent.children[parent.children.indexOf(this)] = node; this.parent = null; }
  remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = null; }
  get isConnected() { return Boolean(this.parent); }
  contains() { return false; }
  all(name) { return [...(name in this.attrs ? [this] : []), ...this.children.flatMap(child => child.all(name))]; }
  get text() { return this.textContent ?? this.children.map(child => child.text).join(''); }
}
const fakeDocument = { createElement: tag => new FakeNode(tag), addEventListener() {}, removeEventListener() {} };

test('DOM 契约：定位属性、数字、徽标与官网入口；没有账号返回 null', () => {
  assert.equal(renderPlanQuota({ accounts: [] }, { document: fakeDocument }), null);
  const section = renderPlanQuota(SNAPSHOT, { document: fakeDocument, now: NOW });
  assert.deepEqual([section.tagName, section.id, section.all('data-plan-quota').length], ['section', 'plan-quota', 1]);
  assert.match(section.all('data-plan-quota-updated')[0].text, /^\d\d:\d\d 更新，每分钟刷新$/);
  assert.equal(section.all('data-plan-quota-refresh')[0].text, '刷新');
  assert.deepEqual(section.all('data-plan-quota-account').map(row => row.attrs['data-provider-id']), ['kimi', 'google', 'openai', 'volcengine', 'zhipu', 'stepfun', 'workbuddy', 'unknown']);
  assert.deepEqual(section.all('data-plan-quota-status').map(node => node.text), ['需要登录', '需要安装', '找不到密钥', '查询失败', '暂不支持', '暂不支持']);
  assert.deepEqual(section.all('data-plan-quota-remaining').map(node => node.text), ['35%', '71%', '71%']);
  assert.equal(section.all('data-plan-quota-reset').length, 3);
  assert.deepEqual(section.all('data-plan-quota-official').map(node => [node.text, node.href]), [['打开官网', 'https://www.codebuddy.ai']]);
});

test('刷新控制器：60 秒一次、手动 refresh=1、旧响应不覆盖新结果、换控制台先清旧值', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const previous = globalThis.document; globalThis.document = fakeDocument;
  const page = new FakeNode('main'); const calls = []; let visible = true; let origin = 'https://a';
  const kimi = remaining => ({ generatedAt: NOW.toISOString(), accounts: [{ ...SNAPSHOT.accounts[0], periods: [period('5h', '5 小时剩余', remaining, null)] }] });
  const panel = createPlanQuotaPanel({ fetchQuota: refresh => new Promise((resolve, reject) => { calls.push({ refresh, resolve, reject }); }), isVisible: () => visible, place: section => page.append(section), sourceKey: () => origin });
  t.after(() => { panel.dispose(); globalThis.document = previous; });
  const settle = async (index, value) => { calls[index].resolve(value); await new Promise(resolve => setImmediate(resolve)); };
  const shown = () => page.all('data-plan-quota-remaining').map(node => node.text);
  void panel.open(); await settle(0, kimi(50));
  assert.deepEqual([shown(), calls[0].refresh], [['50%'], false]);
  t.mock.timers.tick(60_000); assert.equal(calls.length, 2);
  page.all('data-plan-quota-refresh')[0].listeners.click(); assert.equal(calls[2].refresh, true);
  await settle(2, kimi(20)); await settle(1, kimi(50));
  assert.deepEqual(shown(), ['20%']);
  visible = false; t.mock.timers.tick(60_000); assert.equal(calls.length, 3, '不在看时不查询');
  visible = true; origin = 'https://b'; void panel.open();
  assert.deepEqual(shown(), [], '另一台控制台的数值不能沿用');
  calls[3].reject(new Error('offline')); await new Promise(resolve => setImmediate(resolve));
  assert.equal(page.children.length, 0);
  void panel.open(); await settle(4, kimi(9)); assert.deepEqual(shown(), ['9%']);
  void panel.open(); await settle(5, { generatedAt: NOW.toISOString(), accounts: [] });
  assert.equal(page.children.length, 0, '没有可显示的账号时整块移除');
});

const readBlock = page => page.evaluate(() => {
  const block = document.querySelector('#plan-quota');
  if (!block) return null;
  const all = (root, selector) => [...root.querySelectorAll(selector)];
  return {
    tag: block.tagName, marked: block.hasAttribute('data-plan-quota'), next: block.nextElementSibling?.textContent.includes('平台计费方式'),
    updated: block.querySelector('[data-plan-quota-updated]').textContent, refresh: block.querySelector('button[data-plan-quota-refresh]').textContent,
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, images: all(block, 'img').length,
    clipped: all(block, '*').filter(node => node.getBoundingClientRect().right > block.getBoundingClientRect().right + 1).length,
    rows: all(block, '[data-plan-quota-account]').map(row => ({
      provider: row.dataset.providerId, text: row.innerText,
      remaining: all(row, '[data-plan-quota-remaining]').map(node => node.textContent), resets: all(row, '[data-plan-quota-reset]').map(node => node.textContent),
      bars: all(row, '.plan-quota-bar').map(bar => Math.round(bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width * 100)),
      status: row.querySelector('[data-plan-quota-status]')?.textContent || null, official: row.querySelector('a[data-plan-quota-official]')?.href || null,
    })),
  };
});

function checkBlock(block) {
  assert.deepEqual([block.tag, block.marked, block.next, block.updated, block.refresh], ['SECTION', true, true, '19:20 更新，每分钟刷新', '刷新']);
  assert.deepEqual([block.overflow, block.clipped, block.images], [0, 0, 0], '不横向溢出、不解析上游 HTML');
  assert.deepEqual(block.rows.map(row => [row.provider, row.status]), [
    ['kimi', null], ['google', null], ['openai', '需要登录'], ['volcengine', '需要安装'], ['zhipu', '找不到密钥'], ['stepfun', '查询失败'], ['workbuddy', '暂不支持'], ['unknown', '暂不支持'],
  ]);
  assert.deepEqual([block.rows[0].remaining, block.rows[0].bars, block.rows[0].resets], [['35%', '71%'], [35, 71], ['今天 21:40', '周一 08:00']]);
  assert.deepEqual(block.rows[1].resets, ['1月8日 08:00']);
  assert.deepEqual(block.rows.slice(2).flatMap(row => row.remaining), [], '查不到时不显示数字');
  assert.deepEqual(block.rows.map(row => row.official).filter(Boolean), ['https://www.codebuddy.ai/']);
}

async function setup(t, { mobile = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'plan-quota-ui-'));
  writeFileSync(path.join(root, 'config.json'), '{}');
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: { name: '本机' } }, elsewhere: [],
    agents: { 'codex-full': { name: 'Codex', worker: 'w', use: 'codex', access: 'full' }, workbuddy: { name: 'WorkBuddy', worker: 'w', use: 'acp', command: ['/bin/wb.sh', '--acp'], access: 'edit' }, claude: { name: 'Claude', worker: 'w', use: 'claude', access: 'full' } },
    rules: [['DAG自动开发', 'dag.auto.dev', 'workbuddy'], ['DAG自动审阅', 'dag.auto.review', 'claude'], ['调度会话执行', 'scheduling.message', 'codex-full']].map(([name, type, to]) => ({ name, when: { source: 'local', types: [type] }, to, cwd: root, prompt: 'p' })),
  }));
  const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? { runs: [], cards: [], lines: [], agents: [], channels: [], timers: [], totals: {} } : {}));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  // 真实路由 + 可替换快照：同时验证网页与手机带的鉴权头确实能过服务端。
  const state = { snapshot: SNAPSHOT, refreshes: [], fail: false };
  const planQuota = { async snapshot({ refresh }) { state.refreshes.push(refresh); if (state.fail) throw new Error('boom'); return state.snapshot; } };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', root, rulesFile: path.join(root, 'rules.json'), deviceAuth, projectRoots: [root], planQuota, platformCheck: async () => {}, platformCatalog: { codex: () => ['m1', 'm2', 'm3'], acp: () => [], claude: () => ['c1', 'c2', 'c3'] } });
  const url = await listen(server);
  let browser;
  t.after(async () => { if (browser) await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  browser = await chromium.launch({ headless: true, ...(process.env.TEST_BROWSER_CHANNEL === 'chrome' ? { channel: 'chrome' } : {}) });
  const context = await browser.newContext({ timezoneId: 'Asia/Shanghai', viewport: { width: mobile ? 390 : 1280, height: 900 } });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8_000);
  await page.clock.setFixedTime(NOW);
  return { root, url, page, state, errors, deviceAuth };
}

test('网页：块在计费方式上方，各状态文案、刷新、失败保留、没有账号时整块不出现', { skip: browserSkip }, async t => {
  const { root, url, page, state, errors } = await setup(t);
  await page.goto(url);
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('#plan-quota').waitFor();
  await page.locator('#admin-billing').waitFor();
  checkBlock(await readBlock(page));
  await page.setViewportSize({ width: 390, height: 900 });
  const narrow = await readBlock(page);
  assert.deepEqual([narrow.overflow, narrow.clipped], [0, 0], '390px 不横向溢出');
  if (process.env.PLAN_QUOTA_SHOTS) await page.locator('#plan-quota').screenshot({ path: `${process.env.PLAN_QUOTA_SHOTS}/web-390.png` }); // atomic-ok: 仅手动出图，默认不执行
  await page.setViewportSize({ width: 1280, height: 900 });
  if (process.env.PLAN_QUOTA_SHOTS) await page.locator('#plan-quota').screenshot({ path: `${process.env.PLAN_QUOTA_SHOTS}/web.png` }); // atomic-ok: 仅手动出图，默认不执行

  const click = () => page.evaluate(() => document.querySelector('[data-plan-quota-refresh]').click());
  state.snapshot = { ...SNAPSHOT, accounts: [{ ...SNAPSHOT.accounts[0], periods: [period('5h', '5 小时剩余', 12, null)] }] };
  assert.equal(state.refreshes.includes(true), false, '打开页面不强制刷新，共用服务端缓存');
  await click();
  await page.waitForFunction(() => document.querySelector('[data-plan-quota-remaining]')?.textContent === '12%');
  assert.equal(state.refreshes.at(-1), true);

  // 余量接口失败：旧数值保留、页面其余部分照常保存。
  state.fail = true; await click();
  await page.waitForFunction(() => document.querySelector('#plan-quota')?.textContent.includes('连接控制台失败'));
  assert.equal((await readBlock(page)).rows[0].remaining[0], '12%');
  await page.evaluate(() => { const node = document.querySelector('[aria-label^="Codex"][aria-label$="计费方式"]'); node.value = 'pay-as-you-go'; node.dispatchEvent(new Event('change', { bubbles: true })); });
  state.fail = false; state.snapshot = { generatedAt: NOW.toISOString(), accounts: [] };
  await page.evaluate(() => document.getElementById('admin-save').click());
  await page.waitForFunction(() => !document.querySelector('#plan-quota') || document.getElementById('admin-error'));
  assert.equal(await page.evaluate(() => document.getElementById('admin-error')?.textContent || ''), '');
  assert.equal(JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8')).billingByPlatform['codex-full'], 'pay-as-you-go');
  assert.equal(await page.evaluate(() => document.body.textContent.includes('套餐余量')), false, '不留空壳或标题');
  assert.deepEqual(errors, []);
});

test('网页：停留期间每 60 秒自动刷新，离开后台页不再查询', { skip: browserSkip }, async t => {
  const { url, page, state } = await setup(t);
  await page.clock.install({ time: NOW });
  await page.goto(url);
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('#plan-quota').waitFor();
  const opened = state.refreshes.length;
  state.snapshot = { ...SNAPSHOT, accounts: [{ ...SNAPSHOT.accounts[0], periods: [period('5h', '5 小时剩余', 9, null)] }] };
  await page.clock.runFor(60_000);
  await page.waitForFunction(() => document.querySelector('[data-plan-quota-remaining]')?.textContent === '9%');
  assert.deepEqual(state.refreshes.slice(opened), [false]);
  await page.getByRole('button', { name: '总览', exact: true }).click();
  await page.clock.runFor(60_000);
  assert.equal(state.refreshes.length, opened + 1);
});

test('手机 App：经设备中继显示同一份内容，390px 不溢出，手动刷新带 refresh=1', { skip: browserSkip }, async t => {
  const { url, page, state, errors, deviceAuth } = await setup(t, { mobile: true });
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="admin"]').click();
  await page.locator('#plan-quota').waitFor();
  checkBlock(await readBlock(page));
  if (process.env.PLAN_QUOTA_SHOTS) await page.locator('#plan-quota').screenshot({ path: `${process.env.PLAN_QUOTA_SHOTS}/mobile.png` }); // atomic-ok: 仅手动出图，默认不执行
  state.snapshot = { ...SNAPSHOT, accounts: [{ ...SNAPSHOT.accounts[0], periods: [period('5h', '5 小时剩余', 12, null)] }] };
  await page.evaluate(() => document.querySelector('[data-plan-quota-refresh]').click());
  await page.waitForFunction(() => document.querySelector('[data-plan-quota-remaining]')?.textContent === '12%');
  assert.equal(state.refreshes.at(-1), true);
  assert.deepEqual(errors, []);
});
