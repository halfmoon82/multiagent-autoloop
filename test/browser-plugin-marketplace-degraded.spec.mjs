import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { officialMobilePayload } from './mobile-binding-fixture.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const reason = '<img src=x onerror="window.reasonExecuted=true">代理健康检查失败';
const warning = '代理异常·已自动跳过直连';

async function click(page, selector) {
  await page.waitForFunction(sel => {
    const button = document.querySelector(sel);
    if (!button || button.disabled) return false;
    button.click();
    return true;
  }, selector);
}

for (const shell of ['mobile', 'harmony']) {
  test(`${shell}: degraded proxy explains direct fallback and restart refreshes health`, async () => {
    const cache = path.resolve('.tmp');
    mkdirSync(cache, { recursive: true });
    const root = mkdtempSync(path.join(cache, 'marketplace-degraded-'));
    const repo = path.join(root, 'project');
    mkdirSync(path.join(repo, '.git'), { recursive: true });
    const rulesFile = path.join(root, 'rules.json');
    writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
    const records = [{
      id: 'sess-degraded', sessionId: 'acp-degraded', kind: 'normal',
      agent: 'Codex ACP', model: 'test', project: repo, cwd: repo,
      title: 'Proxy health regression', status: 'idle', statusText: '待命',
      prompt: 'test', messages: [], busy: false, liveText: '',
      queued: [], queuedCount: 0, pendingPermissions: [], decisions: [], decisionRejects: [],
      createdAt: '2026-12-28T04:00:00Z', updatedAt: '2026-12-28T04:00:00Z',
    }];
    const sessions = {
      async list() { return records; }, async listArchived() { return []; },
      async listSessionArtifacts() { return []; }, dispose() {},
    };
    const hub = await fakeHub((_req, res) => json(res, { cards: [], runs: [], lines: [], spending: {} }));
    const deviceAuth = createDeviceStore({ file: path.join(root, 'devices.json') });
    const server = createConsoleServer({
      root, rulesFile, hubUrl: hub.url, ownerKey: 'test-owner', sourceKey: 'test-source',
      host: '127.0.0.1', projectRoots: [repo], deviceAuth,
    }, sessions);
    let browser;
    try {
      const url = await listen(server);
      browser = await chromium.launch({ channel: 'chrome', headless: true });
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      let health = { status: 'degraded', reason };
      const restarts = [];
      const prefix = shell === 'mobile' ? '/api/mobile/session-plugins' : '/api/session-plugins';
      await page.route(`**${prefix}/**`, async route => {
        const request = route.request();
        const pathname = new URL(request.url()).pathname;
        const fulfill = value => route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
        if (pathname.endsWith('/marketplace')) return fulfill({ plugins: [{
          id: 'billion-context', name: 'billion-context', kind: 'runtime-proxy',
          installed: true, enabled: true, applyToUserSessions: true, applyToBackgroundTasks: true,
          proxyHealth: health, stats: null, supportedHosts: ['codex'],
        }] });
        if (pathname.endsWith('/restart')) {
          restarts.push({ method: request.method(), body: request.postDataJSON() });
          health = { status: 'healthy' };
          return fulfill({ ok: true, proxyHealth: health });
        }
        return fulfill({ plugins: [] });
      });
      await page.route(`**${prefix}`, route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ plugins: [] }),
      }));

      let card;
      let restart;
      if (shell === 'mobile') {
        await page.addInitScript(() => {
          let stored = null;
          window.AutoloopSecureStorage = {
            async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; },
          };
          window.AutoloopBiometric = { async verify() { return true; } };
        });
        const binding = deviceAuth.createBinding();
        await page.goto(`${url}/mobile/`);
        await page.waitForFunction(() => Boolean(window.AutoloopHooks));
        await page.locator('#bind-payload').fill(await officialMobilePayload(page, binding.qrPayload));
        await click(page, '#bind-submit');
        await page.waitForFunction(() => document.getElementById('bind-status')?.textContent.includes('绑定成功'));
        await click(page, '#unlock');
        await page.locator('#app-main').waitFor({ state: 'visible' });
        await click(page, '[data-tab="sessions"]');
        await click(page, '.sessions-item[data-session-id="sess-degraded"]');
        await click(page, '.sessions-plugin-entry');
        await click(page, '.sessions-plugin-dialog [data-tab="marketplace"]');
        card = '.sessions-plugin-dialog [data-plugin-card="billion-context"]';
        restart = `${card} [data-plugin-restart="billion-context"]`;
      } else {
        await page.goto(`${url}/?shell=harmony`);
        await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
        await click(page, '.navigation [data-view="sessions"]');
        await click(page, '#session-plugins-entry');
        await click(page, '[data-harmony-plugin-tab="marketplace"]');
        card = '[data-harmony-plugin-card="billion-context"]';
        restart = `${card} [data-harmony-market-action="billion-restart"]`;
      }
      await page.waitForFunction(sel => Boolean(document.querySelector(`${sel} button`)), card);
      const before = await page.evaluate(sel => {
        const card = document.querySelector(sel);
        return {
          text: card.textContent, hasImage: Boolean(card.querySelector('img')),
          executed: Boolean(window.reasonExecuted),
        };
      }, card);
      assert.ok(before.text.includes(warning), `${shell} must explain automatic direct fallback`);
      assert.ok(before.text.includes(reason), `${shell} must show the reported reason as literal text`);
      assert.equal(before.hasImage, false, 'reason must not create HTML elements');
      assert.equal(before.executed, false, 'reason must not execute HTML');
      await page.screenshot({ path: path.join(cache, `marketplace-degraded-${shell}.png`) });
      await click(page, restart);
      await page.waitForFunction(([sel, warning, reason]) => {
        const card = document.querySelector(sel);
        return card && card.textContent.includes('运行中')
          && !card.textContent.includes(warning) && !card.textContent.includes(reason);
      }, [card, warning, reason]);
      assert.deepEqual(restarts, [{ method: 'POST', body: {} }]);
      assert.deepEqual(errors, []);
    } finally {
      if (browser) await browser.close();
      await close(server);
      await close(hub.server);
      rmSync(root, { recursive: true, force: true });
    }
  });
}
