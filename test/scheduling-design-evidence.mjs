import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const nodeId = process.argv[2];
const evidenceDir = process.argv[3];
const viewports = [{ name: '1440x900', width: 1440, height: 900 }, { name: '390x844', width: 390, height: 844 }];

function fail(message) {
  process.stderr.write(String(message) + '\n');
  process.exitCode = 1;
}

if (!nodeId || !evidenceDir) {
  fail('Usage: node test/scheduling-design-evidence.mjs <nodeId> <evidenceDir>');
} else if (nodeId !== 'capacity-ui') {
  fail('Unsupported design-evidence node: ' + nodeId);
} else {
  const tempRoot = mkdtempSync(path.join(process.cwd(), '.tmp-capacity-design-'));
  const captures = [];
  const checks = [];
  const states = [
    { id: 'active', expected: ['正在执行', '1', '可立即派发', '待核验', '已配置容量', '8', '有 1 个排队任务，原因待核验'], state: { seq: 1, runs: [{ id: 1, state: 'claimed' }, { id: 2, state: 'queued' }], cards: [], lines: [], spending: {} }, snapshot: false },
    { id: 'serial-wait', expected: ['正在执行', '1', '暂无排队任务'], state: { seq: 2, runs: [{ id: 3, state: 'claimed' }], cards: [], lines: [], spending: {} }, snapshot: false },
    { id: 'unknown', expected: ['正在执行', '待核验', '可立即派发', '调度状态待核验'], state: { seq: 3, runs: null, cards: [], lines: [], spending: {} }, snapshot: true },
  ];
  let browser;
  try {
    mkdirSync(evidenceDir, { recursive: true });
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    for (const definition of states) {
      const stateRoot = path.join(tempRoot, definition.id);
      mkdirSync(stateRoot, { recursive: true });
      writeFileSync(path.join(stateRoot, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
      const hub = await fakeHub((_req, res) => json(res, definition.state));
      const server = createConsoleServer({
        hubUrl: hub.url,
        ownerKey: 'design-evidence',
        host: '127.0.0.1',
        root: stateRoot,
        rulesFile: path.join(stateRoot, 'rules.json'),
        workerCapacity: 8,
        sessionPlugins: false,
        ...(definition.snapshot ? {} : { hubSnapshot: false }),
      }, false);
      const url = await listen(server);
      try {
        for (const viewport of viewports) {
          const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
          const page = await context.newPage();
          await page.goto(url, { waitUntil: 'networkidle' });
          // atomic-ok: the panel is rebuilt by background refresh; query all required facts in one page evaluation.
          const panel = await page.evaluate(() => {
            const node = document.querySelector('#capacity-status [data-capacity-status]');
            return node ? { state: node.getAttribute('data-capacity-status'), text: node.textContent || '' } : null;
          });
          if (!panel || !definition.expected.every(text => panel.text.includes(text))) {
            throw new Error(definition.id + '/' + viewport.name + ' capacity panel did not show expected factual state');
          }
          const file = path.join(evidenceDir, 'capacity-and-mission-' + viewport.name + '-' + definition.id + '.png');
          // atomic-ok: capture the current rendered document after the single atomic panel check above.
          await page.screenshot({ path: file, fullPage: true });
          captures.push({ path: file, surfaceId: 'capacity-and-mission', viewport: viewport.name, state: definition.id });
          checks.push({ ok: true, surfaceId: 'capacity-and-mission', state: definition.id, viewport: viewport.name, detail: 'Rendered ' + panel.state + ' capacity facts from the local console service.' });
          await context.close();
        }
      } finally {
        await close(server);
        await close(hub.server);
      }
    }
    process.stdout.write(JSON.stringify({ ok: true, checks, captures }) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack || error) + '\n');
    process.exitCode = 1;
  } finally {
    await browser?.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}
