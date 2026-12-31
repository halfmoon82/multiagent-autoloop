// 套餐余量浏览器回归：网页与手机 390px 同屏一致、不横向溢出、刷新与失败保留、按量后整块消失。
// 运行：node test/browser-plan-quota.spec.mjs。上游数据为模拟，未用官方套餐账号实测；不访问真实服务商。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'browser-plan-quota-'));
const write = (file, value) => { mkdirSync(path.dirname(path.join(root, file)), { recursive: true }); writeFileSync(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
const setBilling = mode => write('platform-models.json', { billingByPlatform: { codex: mode, claude: mode, workbuddy: mode, antigravity: 'pay-as-you-go' } });
let used = 65; let failing = false;
const upstream = await fakeHub(async (req, res) => { const snapshotUsed = used; const snapshotFailing = failing; await new Promise(resolve => setTimeout(resolve, 150)); return (snapshotFailing ? json(res, {}, 500) : json(res, { code: 0, data: { usages: [
  { period: '5h', used_percent: snapshotUsed, reset_at: new Date(Date.now() + 3_600_000).toISOString() }, { period: 'weekly', used_percent: 30, reset_at: new Date(Date.now() + 3 * 86_400_000).toISOString() },
] } })); });
const saved = { ...process.env };
for (const key of Object.keys(process.env)) if (/^AUTOLOOP_QUOTA_|_API_KEY$/.test(key)) delete process.env[key];
Object.assign(process.env, { HOME: root, CODEX_HOME: path.join(root, '.codex'), PATH: '/usr/bin:/bin', TOOL_KEY: 'sk-browser-secret', AUTOLOOP_QUOTA_KIMI_URL: `${upstream.url}/kimi` });
for (const id of ['OPENAI', 'GOOGLE', 'ALIYUN', 'VOLCENGINE']) process.env[`AUTOLOOP_QUOTA_${id}_CMD`] = '/nonexistent/quota-cli';
write('.codex/config.toml', `model_provider = "kimi"\n[model_providers.kimi]\nbase_url = "${upstream.url}/kimi/v1"\nenv_key = "TOOL_KEY"\n`);
write('.claude/settings.json', { env: { ANTHROPIC_BASE_URL: `${upstream.url}/kimi`, ANTHROPIC_AUTH_TOKEN: 'sk-browser-secret' } });
write('rules.json', { sources: { local: { name: '本机' } }, rules: [], agents: {
  codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'edit' }, claude: { name: 'Claude', worker: 'w', use: 'claude', access: 'edit' },
  workbuddy: { name: 'WorkBuddy AI', worker: 'w', use: 'acp', command: ['codebuddy', '--acp'], access: 'edit' },
} });
const hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, spending: { today: {} }, runs: [], lines: [], cards: [], agents: [], channels: [], timers: [] }));
const deviceAuth = createDeviceStore();
const server = createConsoleServer({ root, rulesFile: path.join(root, 'rules.json'), projectRoots: [root], hubUrl: hub.url, ownerKey: 'fixture', deviceAuth, sessionPlugins: false }, { list: async () => [], listArchived: async () => [], async restoreFromHub() {}, dispose() {} });
const url = await listen(server);
// 一次性读取整块，避免跨两次调用撞上局部替换。
const read = page => page.evaluate(() => {
  const block = document.querySelector('#plan-quota');
  if (!block) return null;
  const billing = [...document.querySelectorAll('h2,h3')].find(node => node.textContent === '平台计费方式');
  const row = block.querySelector('[data-provider-id="kimi"]');
  const bar = row?.querySelector('[role="progressbar"]');
  return {
    above: Boolean(billing && block.compareDocumentPosition(billing) & Node.DOCUMENT_POSITION_FOLLOWING),
    rows: [...block.querySelectorAll('[data-plan-quota-account]')].map(node => node.querySelector('.plan-quota-info').innerText.replace(/\s+/g, ' ').trim()),
    remaining: [...(row?.querySelectorAll('[data-plan-quota-remaining]') || [])].map(node => node.textContent),
    ratio: bar ? bar.firstElementChild.getBoundingClientRect().width / bar.getBoundingClientRect().width : 0,
    official: block.querySelector('[data-provider-id="workbuddy"] [data-plan-quota-official]')?.textContent,
    status: block.querySelector('[data-provider-id="workbuddy"] [data-plan-quota-status]')?.textContent,
    fits: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
    leaked: document.documentElement.outerHTML.includes('sk-browser-secret'),
  };
});
const waitRemaining = (page, text) => page.waitForFunction(value => document.querySelector('#plan-quota [data-provider-id="kimi"] [data-plan-quota-remaining]')?.textContent === value, text);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome' });
  const seen = {};
  for (const surface of ['web', 'app']) {
    used = 65; failing = false; setBilling('subscription');
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    page.setDefaultTimeout(5000);
    if (surface === 'web') {
      await page.goto(url);
      await page.getByRole('button', { name: '管理后台', exact: true }).click();
    } else {
      const binding = deviceAuth.createBinding('admin', { origin: url });
      await page.addInitScript(() => {
        let credential = null;
        window.AutoloopSecureStorage = { get: async () => credential, set: async value => { credential = value; }, remove: async () => { credential = null; } };
        window.AutoloopBiometric = { verify: async () => true };
      });
      await page.goto(`${url}/mobile/`);
      await page.locator('#bind-payload').fill(await officialMobilePayload(page, binding.qrPayload));
      await page.locator('#bind-submit').click();
      await page.waitForFunction(() => document.getElementById('bind-status')?.textContent.includes('绑定成功'));
      await page.locator('#unlock').click();
      await page.locator('[data-tab="admin"]').click();
    }
    const refresh = async () => {
      await page.evaluate(() => document.querySelector('[data-plan-quota-refresh]').click());
      await page.waitForFunction(() => {
        const button = document.querySelector('[data-plan-quota-refresh]');
        return !button || button.getAttribute('aria-busy') !== 'true';
      });
    };
    await page.waitForFunction(() => document.querySelector('#plan-quota'));
    await refresh();
    await waitRemaining(page, '35%');
    const first = await read(page);
    assert.deepEqual([first.above, first.fits, first.leaked], [true, true, false], `${surface} 位置、宽度与密钥`);
    assert.deepEqual(first.remaining, ['35%', '70%']);
    assert.ok(Math.abs(first.ratio - 0.35) < 0.03, `${surface} 进度条宽度 ${first.ratio}`);
    assert.deepEqual([first.status, first.official], ['暂不支持', '打开官网']);
    seen[surface] = first.rows;
    used = 10; await refresh(); await waitRemaining(page, '90%');
    failing = true; await refresh();
    await page.waitForFunction(() => document.querySelector('#plan-quota')?.textContent.includes('刷新失败'));
    assert.equal((await read(page)).remaining[0], '90%', '失败时保留上次数值');
    setBilling('pay-as-you-go'); await refresh();
    await page.waitForFunction(() => !document.querySelector('#plan-quota'));
    await page.close();
  }
  assert.deepEqual(seen.app, seen.web, '网页与手机显示一致');
  console.log('PASS browser-plan-quota: 网页与手机 390px 一致、无横向溢出、刷新、失败保留、按量隐藏');
} finally {
  await browser?.close();
  server.closeAllConnections?.();
  await Promise.all([close(server), close(hub.server), close(upstream.server)]);
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  rmSync(root, { recursive: true, force: true });
}
