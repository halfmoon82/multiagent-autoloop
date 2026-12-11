import test from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { buildDagProgressView } from '../src/overview-progress.mjs';

const run = {
  runId: 'desktop-target-run', project: '/work/target', planId: 'target-plan',
  status: 'done', createdAt: '2026-12-11T00:00:00Z',
  nodes: [{ id: 'target-node', title: 'Target node', depends_on: [], contract: {} }],
};

test('desktop web view locates archived DAG targets in open and cold tabs', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const replies = new Map([
    ['/api/mobile/api/state', { cards: [], runs: [], lines: [], totals: {} }],
    ['/api/mobile/api/sessions', []],
    ['/api/mobile/api/rules', { rules: [], agents: [] }],
    ['/api/mobile/api/projects', { projects: [] }],
    ['/api/mobile/api/dag-runs', { runs: [run] }],
    ['/api/mobile/api/dag-runs/desktop-target-run', { run, nodeRuns: [] }],
  ]);
  const view = createDeviceView({
    consoleId: 'company', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://bound.example' }), getDeviceToken: () => 'test-device-token' },
    fetchImpl: async (url, options) => {
      assert.equal(url.origin, 'https://bound.example');
      assert.equal(options.headers['x-device-token'], 'test-device-token');
      assert.equal(options.redirect, 'error');
      return Response.json(replies.get(url.pathname) ?? {});
    },
  });
  for (const cold of [false, true]) {
    for (const nodeId of ['target-node', null]) {
      await t.test(`${cold ? 'cold' : 'open'} ${nodeId ? 'node' : 'chain'} notification`, async () => {
        const page = await browser.newPage();
        page.setDefaultTimeout(10000);
        try {
          const route = { page: 'node-delivery', runId: run.runId, ...(nodeId ? { nodeId } : {}) };
          if (cold) await page.addInitScript(route => { window.__nomotoPendingNotificationRoute = { route }; }, route);
          await page.route('http://device.test/**', async request => {
            const url = new URL(request.request().url());
            const response = await view(new Request(`nomoto://console${url.pathname}${url.search}`));
            await request.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
          });
          await page.goto('http://device.test/');
          if (!cold) {
            await page.locator('[data-dag-open="desktop-target-run"]').waitFor({ state: 'attached' });
            await page.evaluate(route => window.dispatchEvent(new CustomEvent('nomoto:notification-click', { detail: { route } })), route);
          }
          await page.locator('#view-dag').waitFor({ state: 'visible' });
          await page.locator('#dag-detail').getByRole('heading', { name: 'target-plan', exact: true }).waitFor({ state: 'visible' });
          if (nodeId) await page.locator('#dag-detail [data-dag-node="target-node"].selected').first().waitFor();
        } finally { await page.close(); }
      });
    }
  }
});

test('desktop overview renders active DAG rings and details through a legacy device gateway', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const active = {
    ...run, status: 'running',
    nodes: [...run.nodes, { id: 'second', title: 'Second node', depends_on: ['target-node'], contract: {} }],
  };
  const progress = buildDagProgressView(active);
  const replies = new Map([
    ['/api/mobile/api/state', { cards: [], runs: [], lines: [], totals: {} }],
    ['/api/mobile/api/sessions', []],
    ['/api/mobile/api/rules', { rules: [], agents: [] }],
    ['/api/mobile/api/projects', { projects: [] }],
    ['/api/mobile/api/serial-progress', { chains: [], dagRuns: [progress] }],
    ['/api/mobile/api/dag-runs', { runs: [active] }],
  ]);
  const view = createDeviceView({
    consoleId: 'company', canAccess: () => true,
    bindingStore: { getConsole: () => ({ origin: 'https://bound.example' }), getDeviceToken: () => 'test-device-token' },
    fetchImpl: async url => url.pathname.endsWith('/dag-runs/desktop-target-run')
      ? Response.json({ error: '没有这个控制台地址' }, { status: 404 })
      : Response.json(replies.get(url.pathname) ?? {}),
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.route('http://device.test/**', async request => {
    const url = new URL(request.request().url());
    const response = await view(new Request(`nomoto://console${url.pathname}${url.search}`));
    await request.fulfill({ status: response.status, headers: Object.fromEntries(response.headers), body: Buffer.from(await response.arrayBuffer()) });
  });
  await page.goto('http://device.test/');
  const card = page.locator('#dag-overview-list .dag-project');
  await card.waitFor();
  assert.equal(await card.count(), 1);
  assert.equal(await card.locator('.ring-seg').count(), 2);
  await page.evaluate(() => document.querySelector('#dag-overview-list [data-ring-node="second"]')
    .dispatchEvent(new MouseEvent('click', { bubbles: true })));
  assert.equal(await card.locator('.overview-node-head strong').innerText(), 'Second node');
  await card.getByRole('button', { name: '查看运行详情' }).click();
  await page.locator('#dag-detail [data-dag-node="second"]').click();
  assert.equal(await page.locator('#dag-node-detail h3').innerText(), 'Second node');
  assert.equal(await page.locator('#dag-detail [data-dag-cancel]').count(), 0);
});
