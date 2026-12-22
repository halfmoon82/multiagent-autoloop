import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'billing-view-'));
const output = path.resolve('test-results/cost-view');
mkdirSync(output, { recursive: true });
const modes = ['subscription', 'pay-as-you-go', 'pay-as-you-go', 'unknown'];
const runs = modes.map((mode, i) => {
  const id = i + 1;
  const dir = path.join(root, 'worker', 'runs', id + '-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'billing-snapshot.json'), JSON.stringify({ platform: 'codex', mode }));
  if (id === 2) writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify({ type: 'result', billingUsage: {
    version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol', usage: { input_tokens: 100000, output_tokens: 10000, cached_input_tokens: 25000, cache_write_input_tokens: 0 } }],
  } }));
  if (id === 3) writeFileSync(path.join(dir, 'stdout-1.log'), JSON.stringify({ type: 'result', billingUsage: {
    version: 1, provider: 'openai', rows: [{ model: 'gpt-6.1-sol-alias', usage: { input_tokens: 10000, output_tokens: 1000, cached_input_tokens: 0, cache_write_input_tokens: 0 } }],
  } }));
  const at = new Date().toISOString();
  return { id, state: 'done', claimedAt: at, finishedAt: at, createdAt: at, attempts: 1, rule: '费用核对', agent: 'fixture', summary: '费用示例 ' + id, usage: { cost: 2, input: 10 }, events: [] };
});
const rulesFile = path.join(root, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({ agents: { fixture: { use: 'codex' } }, rules: [{ name: '费用核对', when: { cron: '* * * * *' }, to: 'fixture', cwd: root }] }));
const hub = await fakeHub((req, res) => json(res, { totals: { doneToday: 4 }, spending: { today: { cost: 8, rounds: 4, tokens: 40 } }, runs, lines: [], cards: [], agents: [], channels: [], timers: [] }));
const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const server = createConsoleServer({ root, rulesFile, projectRoots: [], hubUrl: hub.url, ownerKey: 'fixture', deviceAuth }, { list: async () => [], listArchived: async () => [], dispose() {} });
const url = await listen(server);
let browser;
try {
  browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage();
  const labels = ['实报 $8.00', '套餐用量', '官价估算 $0.25', '1 轮无法估算（模型别名 gpt-6.1-sol-alias 无官价），实际更高', '计费方式未确定'];
  for (const surface of ['web', 'app']) {
    if (surface === 'web') await page.goto(url);
    else {
      const binding = deviceAuth.createBinding('admin', { origin: url });
      await page.addInitScript(() => {
        let credential = null;
        window.AutoloopSecureStorage = { get: async () => credential, set: async v => { credential = v; }, remove: async () => { credential = null; } };
        window.AutoloopBiometric = { verify: async () => true };
      });
      await page.goto(url + '/mobile/');

      await page.locator('#bind-payload').fill(await officialMobilePayload(page, binding.qrPayload));
      await page.locator('#bind-submit').click();
      await page.waitForFunction(() => document.getElementById('bind-status')?.textContent.includes('绑定成功'));
      await page.locator('#unlock').click();
    }
    const selector = surface === 'web' ? '#summary .metric:nth-child(3) .metric-note' : '[data-overview-cost]';
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width, height });
      try {
        await page.waitForFunction(({ selector, labels }) => labels.every(label => document.querySelector(selector)?.innerText.includes(label)), { selector, labels });
      } catch (error) {
        const actual = await page.evaluate(selector => document.querySelector(selector)?.innerText, selector);
        throw new Error(`${surface} billing text at ${width}px: ${JSON.stringify(actual)}`, { cause: error });
      }
      const fits = await page.evaluate(selector => {
        const el = document.querySelector(selector);
        const range = document.createRange(); range.selectNodeContents(el);
        const bounds = el.getBoundingClientRect();
        return document.documentElement.scrollWidth <= innerWidth && [...range.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1 && rect.bottom <= bounds.bottom + 1);
      }, selector);
      assert.ok(fits, surface + ' billing text must fit at ' + width);
      await page.screenshot({ path: path.join(output, surface + '-' + width + '.png') });
    }
  }
  console.log('PASS browser-cost-view: fake Hub, Web and App four states, raw cost and text fit at 1440x900 and 390x844');
} finally {
  await browser?.close();
  await close(server); await close(hub.server);
  rmSync(root, { recursive: true, force: true });
}
