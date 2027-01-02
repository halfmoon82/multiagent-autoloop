import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { setup, mkNode } from './dag-fakes.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const output = path.resolve('.tmp/scheduling-rework-browser');
mkdirSync(output, { recursive: true });
const browser = await chromium.launch({ channel: 'chrome', headless: true });
let checks = 0;
try {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    const s = setup([mkNode('a'), mkNode('b', ['a'])]);
    await s.ctl.tick();
    s.claimAll();
    await s.ctl.tick();
    const runtimeRoot = path.join(s.directory, 'runtime');
    mkdirSync(runtimeRoot);
    writeFileSync(path.join(runtimeRoot, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
    const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: [{ id: 1, state: 'claimed', rule: 'fixture' }], cards: [], lines: [] }));
    const server = createConsoleServer({ root: runtimeRoot, hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1',
      rulesFile: path.join(runtimeRoot, 'rules.json'), projectRoots: [], workerCapacity: 8, sessionPlugins: false, hubSnapshot: false,
      dagService: createDagService({ root: runtimeRoot, store: s.store }) }, false);
    const url = await listen(server);
    const context = await browser.newContext({ viewport });
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    try {
      await page.goto(url, { waitUntil: 'networkidle' });
      const initial = await (await fetch(url + '/api/state')).json();
      assert.equal(initial.capacityStatus?.waitingReason, 'dependency-wait', JSON.stringify(initial));
      await page.waitForFunction(() => document.querySelector('#capacity-status [data-capacity-status]')?.dataset.capacityStatus === 'dependency-wait');
      const api = await (await fetch(url + '/api/state')).json();
      assert.equal(api.capacityStatus.dags[0].dispatchStatus.nodes.b.reason, 'dependency_waiting');
      assert.equal(api.capacityStatus.dispatchable, null);
      const serial = await page.evaluate(() => ({
        text: document.querySelector('#capacity-status')?.textContent,
        overflow: document.documentElement.scrollWidth > innerWidth,
      }));
      assert.match(serial.text, /串行\/依赖等待/);
      assert.match(serial.text, /有效并行上限 5/);
      assert.equal(serial.overflow, false);
      await page.screenshot({ path: path.join(output, `${viewport.width}-dependency.png`), fullPage: true });
      checks++;

      await s.blockNow('a');
      await s.ctl.tick();
      await page.waitForFunction(() => document.querySelector('#capacity-status [data-capacity-status]')?.dataset.capacityStatus === 'failure-blocked');
      const blocked = await page.evaluate(() => document.querySelector('#capacity-status')?.textContent);
      assert.match(blocked, /失败任务阻塞/);
      await page.screenshot({ path: path.join(output, `${viewport.width}-blocked.png`), fullPage: true });
      checks++;
      await page.evaluate(() => document.querySelector('[data-view="runs"]').click());
      await page.waitForFunction(() => Boolean(document.querySelector('#view-runs [data-action="cancel"]')));
      assert.deepEqual(errors, []);
      checks++;
    } catch (error) {
      await page.screenshot({ path: path.join(output, `${viewport.width}-failure.png`), fullPage: true });
      console.error(await page.evaluate(() => ({ capacity: document.querySelector('#capacity-status')?.textContent, notice: document.querySelector('#notice')?.textContent })));
      throw error;
    } finally {
      await context.close();
      await close(server);
      await close(hub.server);
      rmSync(s.directory, { recursive: true, force: true });
    }
  }
  console.log(`PASS scheduling-rework browser: ${checks} checks, real controller -> store -> API -> UI, desktop/mobile`);
} finally { await browser.close(); }
