// 套餐余量视图：文案、时区、五种状态与刷新节奏。数据均为模拟，未用官方套餐账号实测。
import assert from 'node:assert/strict';
import test from 'node:test';
import { createPlanQuotaController, formatClock, formatQuotaTime, quotaAccountText, renderPlanQuota } from '../mobile/src/core/plan-quota.mjs';

const NOW = new Date('2026-12-25T11:20:00Z');
const SHANGHAI = { now: NOW, timeZone: 'Asia/Shanghai' };
const account = overrides => ({
  providerId: 'kimi', providerName: 'Kimi 套餐', status: 'ok', tools: ['codex'], sharedAccount: false, mergedTools: [], serviceHost: 'api.kimi.com', officialUrl: null,
  periods: [{ id: '5h', label: '5 小时剩余', remaining: 35, used: 65, total: null, unit: null, resetAt: '2026-12-25T13:40:00Z' }, { id: 'weekly', label: '本周剩余', remaining: 70, used: 30, total: null, unit: null, resetAt: null }],
  stale: false, lastSuccessAt: '2026-12-25T11:12:00Z', error: null, ...overrides,
});

// 极简 DOM：只实现渲染用到的接口；没有 innerHTML，误用会直接得到空文本而失败。
class Node {
  constructor(tag) { Object.assign(this, { tag, children: [], attributes: {}, style: {}, listeners: {}, text: '' }); }
  set textContent(value) { this.text = String(value); this.children = []; }
  get textContent() { return this.text + this.children.map(child => child.textContent).join(''); }
  append(...nodes) { this.children.push(...nodes); }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  addEventListener(name, listener) { this.listeners[name] = listener; }
  all(name) { return [...(name in this.attributes ? [this] : []), ...this.children.flatMap(child => child.all?.(name) || [])]; }
}
const document = { createElement: tag => new Node(tag), createTextNode: text => ({ textContent: text }) };
const render = (accounts, options = {}) => renderPlanQuota({ generatedAt: NOW.toISOString(), accounts }, { document, ...SHANGHAI, ...options });

test('重置时间按所在时区显示：今天 / 周X / M月D日，午夜为 00 点', () => {
  assert.equal(formatQuotaTime('2026-12-25T13:40:00Z', SHANGHAI), '今天 21:40');
  assert.equal(formatQuotaTime('2026-12-25T16:05:00Z', SHANGHAI), '周六 00:05');
  assert.equal(formatQuotaTime('2026-12-25T16:05:00Z', { now: NOW, timeZone: 'UTC' }), '今天 16:05');
  assert.equal(formatQuotaTime('2027-01-09T16:05:00Z', SHANGHAI), '1月10日 00:05');
  assert.equal(formatQuotaTime('2026-12-20T00:00:00Z', SHANGHAI), '12月20日 08:00');
  assert.equal(formatQuotaTime('bad', SHANGHAI), '');
  assert.equal(formatClock('2026-12-25T16:00:00Z', SHANGHAI), '00:00');
});

test('有余量：多个周期各一条进度条、百分比与重置时间；点刷新触发回调', () => {
  let clicks = 0;
  const section = render([account({ tools: ['codex', 'claude'] })], { onRefresh: () => { clicks += 1; } });
  assert.equal(section.attributes.id, 'plan-quota');
  assert.equal(section.all('data-plan-quota-updated')[0].textContent, '19:20 更新，每分钟刷新');
  assert.match(section.textContent, /Codex CLI、Claude CodeKimi 套餐 · 两个工具共用/);
  assert.deepEqual(section.all('data-plan-quota-remaining').map(node => node.textContent), ['35%', '70%']);
  assert.deepEqual(section.all('role').map(node => node.children[0].style.width), ['35%', '70%']);
  assert.deepEqual(section.all('data-plan-quota-reset').map(node => node.textContent), ['今天 21:40', '重置时间未提供']);
  assert.equal(section.all('data-plan-quota-status').length, 0);
  section.all('data-plan-quota-refresh')[0].listeners.click();
  assert.equal(clicks, 1);
});

test('查不到时写明原因，不显示任何数字；仅有官网的暂不支持才给入口', () => {
  const cases = [
    [{ providerId: 'openai', status: 'needs-login' }, '需要登录', /请在控制台所在电脑上登录 ChatGPT 账号 · 按命令行登录的账号查询/],
    [{ providerId: 'volcengine', status: 'needs-install' }, '需要安装', /安装方舟命令行/],
    [{ providerId: null, providerName: null, status: 'unsupported', serviceHost: 'api.example.com' }, '暂不支持', /接的是 api\.example\.com，还不能查询它的余量/],
    [{ providerId: 'workbuddy', status: 'unsupported', tools: ['workbuddy'], officialUrl: 'https://www.codebuddy.ai' }, '暂不支持', /没有查询命令，请到官网“套餐与用量”查看/],
    [{ status: 'no-credential' }, '找不到密钥', /没有找到这个工具的密钥/],
    [{ status: 'error', error: { code: 'timeout', message: '查询超时' } }, '查询失败', /Kimi 套餐 · 查询超时/],
  ];
  for (const [overrides, label, note] of cases) {
    const section = render([account({ periods: [], ...overrides })]);
    assert.equal(section.all('data-plan-quota-status')[0].textContent, label);
    assert.match(section.textContent, note);
    assert.equal(section.all('data-plan-quota-remaining').length, 0);
    assert.equal(section.all('data-plan-quota-official').length, overrides.officialUrl ? 1 : 0);
    assert.equal(section.all('data-provider-id')[0].attributes['data-provider-id'], (overrides.providerId === undefined ? 'kimi' : overrides.providerId) || 'unknown');
  }
  assert.equal(render([account({ status: 'unsupported', periods: [], officialUrl: 'javascript:alert(1)' })]).all('data-plan-quota-official').length, 0);
});

test('刷新失败保留上次数值并标明时间；没有账号时整块不出现', () => {
  const stale = account({ stale: true, error: { code: 'timeout', message: '查询超时' } });
  assert.match(quotaAccountText(stale, SHANGHAI).note, /刷新失败（查询超时），显示的是 19:12 的结果/);
  assert.equal(render([stale]).all('data-plan-quota-remaining')[0].textContent, '35%');
  assert.equal(render([]), null);
  assert.equal(renderPlanQuota(null, { document }), null);
});

test('控制器：打开即查、满 60 秒且页面可见才自动查、手动强制、失败保留、401 清空', async () => {
  let time = 0; let tick; let active = true; let failure = null; const calls = [];
  const controller = createPlanQuotaController({
    now: () => time, setTimer: callback => { tick = callback; return 1; }, clearTimer() {}, onChange() {}, isActive: () => active,
    fetchQuota: async force => { calls.push(force); if (failure) throw failure; return { round: calls.length }; },
  });
  const settle = () => new Promise(resolve => setImmediate(resolve));
  await controller.start();
  time = 59_999; tick(); await settle();
  assert.deepEqual(calls, [false]);
  time = 60_000; active = false; tick(); await settle();
  assert.equal(calls.length, 1, '离开页面不查询');
  active = true; tick(); await settle();
  assert.equal(calls.length, 2);
  const auto = controller.refresh(false);
  await Promise.all([auto, controller.refresh(true), controller.refresh(true)]);
  assert.deepEqual(calls.slice(2), [false, true], '手动刷新排在自动查询之后且只补发一次');
  failure = new Error('offline'); await controller.refresh(true);
  assert.deepEqual(controller.payload(), { round: 4 });
  failure = Object.assign(new Error('unauthorized'), { status: 401 }); await controller.refresh(true);
  assert.equal(controller.payload(), null);
  controller.stop();
});
