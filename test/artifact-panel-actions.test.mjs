// 网页会话产物面板的操作对齐（真实 Chromium）：任何产物都能下载；文档/图片/PDF 额外可预览；
// apk/zip 等无法在网页内渲染的类型只给下载，不假装能预览。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

test('网页产物面板：文档/图片可预览且可下载，apk 只给下载', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'artifact-panel-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root,
    deviceAuth: createDeviceStore({ file: path.join(root, 'device-auth.json') }), projectRoots: [root],
  });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext()).newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url);
  const rows = await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    const at = '2026-12-09T00:00:00Z';
    const card = renderSessionCard({
      id: 'panel1', kind: 'scheduling', project: '/work/p', status: 'idle', busy: false,
      messages: [], queue: [], createdAt: at, updatedAt: at, prompt: '产物面板测试',
    }, {
      artifactsPanel: {
        sessionId: 'panel1',
        files: [
          { path: 'docs/report.md', name: 'report.md', size: 10, at, kind: 'doc' },
          { path: 'docs/pic.png', name: 'pic.png', size: 10, at, kind: 'file' },
          { path: 'docs/方案.pdf', name: '方案.pdf', size: 10, at, kind: 'file' },
          { path: 'work/app.apk', name: 'app.apk', size: 10, at, kind: 'file' },
        ],
      },
    });
    document.body.append(card);
    return [...card.querySelectorAll('.artifact-row')].map(row => ({
      path: row.querySelector('.artifact-name').textContent,
      actions: [...row.querySelectorAll('button')].map(button => button.dataset.action),
    }));
  });
  assert.deepEqual(rows, [
    { path: 'docs/report.md', actions: ['artifact-view', 'artifact-download'] },
    { path: 'docs/pic.png', actions: ['artifact-view', 'artifact-download'] },
    { path: 'docs/方案.pdf', actions: ['artifact-view', 'artifact-download'] },
    { path: 'work/app.apk', actions: ['artifact-download'] },
  ]);
  assert.deepEqual(errors, []);
});

test('鸿蒙壳内点下载：直接调用原生 downloadArtifact 并提示已保存，不依赖 <a download>', { skip: browserSkip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'artifact-hm-dl-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root,
    deviceAuth: createDeviceStore({ file: path.join(root, 'device-auth.json') }), projectRoots: [root],
  });
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext()).newPage();
  await page.addInitScript(() => {
    window.__hmCalls = [];
    window.nomotoHarmonyShell = {
      getActiveConsoleId: () => 'c-home',
      downloadArtifact: async (cid, input) => {
        window.__hmCalls.push([cid, input]);
        return { ok: true, saved: true, fileName: input.path.split('/').pop() };
      },
    };
  });
  await page.route('**/api/scheduling-sessions/panel1/download?*', route => {
    if (route.request().method() === 'HEAD') return route.fulfill({ status: 200, headers: { 'content-length': '10' } });
    return route.fulfill({ status: 200, body: '0123456789' });
  });
  await page.goto(url);
  await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    const card = renderSessionCard({
      id: 'panel1', kind: 'scheduling', project: '/work/p', status: 'idle', busy: false,
      messages: [], queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z', prompt: '鸿蒙下载',
    }, { artifactsPanel: { sessionId: 'panel1', files: [{ path: 'docs/report.md', name: 'report.md', size: 10, kind: 'doc' }] } });
    document.body.append(card);
  });
  await page.locator('[data-action="artifact-download"][data-path="docs/report.md"]').click();
  await page.waitForFunction(() => window.__hmCalls.length === 1);
  const calls = await page.evaluate(() => window.__hmCalls);
  assert.deepEqual(calls, [['c-home', { sessionId: 'panel1', path: 'docs/report.md' }]]);
  await page.waitForFunction(() => document.body.innerText.includes('已保存：report.md'));
});
