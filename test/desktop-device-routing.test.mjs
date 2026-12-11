import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { mobileDagSummaries } from '../src/dag-service.mjs';

const run = {
  runId: 'desktop-target-run', project: '/work/target', planId: 'target-plan',
  status: 'done', createdAt: '2026-12-11T00:00:00Z',
  nodes: [{ id: 'target-node', title: 'Target node', depends_on: [], contract: {} }],
  publish: { nodes: { 'target-node': { state: 'accepted' } } },
};
const runs = [{ ...run, mobileSummary: mobileDagSummaries([run])[0] }];

// Run the shipped desktop adapter and DAG page together; only boot and API data are fixtures.
const bootModule = `
import { mount } from '/pages/dag.mjs';
let filter = window.cold ? { isAll: true, selectedId: 'all' }
  : { isAll: false, selectedId: '/work/other', selectedLabel: 'Other' };
let onFilter;
const ctx = {
  client: { api: async () => ({ runs: window.fixtureRuns }) },
  hooks: { projectFilter: {
    current: () => filter,
    onChange: fn => { onFilter = fn; },
    selectAll: () => { filter = { isAll: true, selectedId: 'all' }; onFilter?.(filter); },
  } },
};
window.mountDag = () => mount(ctx);
window.AutoloopNav = { selectTab: tab => { window.selectedTab = tab; } };
document.getElementById('unlock').onclick = () => {
  document.getElementById('unlock-card').hidden = true;
  document.getElementById('app-main').hidden = false;
};
if (!window.cold) mount(ctx);
window.booted = true;
`;

test('desktop DAG notifications select their archived run and node in open and cold pages', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  for (const cold of [false, true]) {
    for (const nodeId of ['target-node', null]) {
      await t.test(`${cold ? 'cold' : 'open'} ${nodeId ? 'node' : 'chain'} notification`, async () => {
        const page = await browser.newPage();
        page.setDefaultTimeout(5000);
        try {
          const route = { page: 'node-delivery', runId: 'desktop-target-run', ...(nodeId ? { nodeId } : {}) };
          await page.addInitScript(({ cold, runs, route }) => {
            window.cold = cold;
            window.fixtureRuns = runs;
            if (cold) window.__nomotoPendingNotificationRoute = { route };
          }, { cold, runs, route });
          await page.route('http://device.test/**', async request => {
            const pathname = new URL(request.request().url()).pathname;
            if (pathname === '/') return request.fulfill({ contentType: 'text/html', body: `
              <div id="unlock-card" hidden><button id="unlock"></button></div>
              <main id="app-main" ${cold ? 'hidden' : ''}><div id="page-dag"></div></main>
              <script type="module" src="/device-ui.mjs"></script>` });
            if (pathname === '/app.mjs') return request.fulfill({ contentType: 'text/javascript', body: bootModule });
            const file = pathname === '/device-ui.mjs' ? '../desktop/src/device-ui.mjs'
              : pathname.startsWith('/src/') ? `../mobile${pathname}` : `../mobile/app/www${pathname}`;
            await request.fulfill({ contentType: 'text/javascript', body: await readFile(new URL(file, import.meta.url), 'utf8') });
          });
          await page.goto('http://device.test/');
          await page.waitForFunction(() => window.booted);
          if (cold) {
            await page.evaluate(() => { document.getElementById('app-main').hidden = false; });
            await page.waitForFunction(() => !window.__nomotoPendingNotificationRoute);
            assert.equal(await page.evaluate(() => window.AutoloopPendingNode?.runId), 'desktop-target-run');
            await page.evaluate(() => window.mountDag());
          } else {
            await page.waitForFunction(() => document.querySelector('.dag-rings')?.textContent.includes('Other'));
            await page.evaluate(route => window.dispatchEvent(new CustomEvent('nomoto:notification-click', { detail: { route } })), route);
          }
          await page.waitForFunction(() => document.querySelector('[data-dag-archived-ring][aria-pressed="true"]'));
          assert.equal(await page.evaluate(() => window.selectedTab), 'dag');
          assert.equal(await page.evaluate(() => document.querySelector('[data-dag-archived-toggle]').getAttribute('aria-expanded')), 'true');
          assert.equal(await page.evaluate(() => document.querySelector('.dag-archived-body').hidden), false);
          assert.equal(await page.evaluate(() => document.querySelector('[data-node-id="target-node"]').getAttribute('aria-pressed')), nodeId ? 'true' : 'false');
        } finally {
          await page.close();
        }
      });
    }
  }
});
