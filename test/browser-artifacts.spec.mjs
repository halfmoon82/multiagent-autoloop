// 浏览器回归（#1614）：全端产物页中文小标签双来源全覆盖（桌面 1440x900、窄屏/鸿蒙 390x844 与手机端）。
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { registerSessionArtifact, snapshotArtifacts } from '../src/artifacts.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

async function launchBrowser() {
  try { return await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { return chromium.launch({ headless: true }); }
}

export async function runBrowserArtifactsTests() {
  const root = mkdtempSync(path.join(tmpdir(), 'browser-artifacts-root-'));
  const cwd = mkdtempSync(path.join(tmpdir(), 'browser-artifacts-cwd-'));
  const rulesPath = path.join(root, 'rules.json');
  writeFileSync(rulesPath, JSON.stringify({ rules: [], agents: [] }));
  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });

  mkdirSync(path.join(cwd, 'docs'), { recursive: true });
  mkdirSync(path.join(cwd, 'assets'), { recursive: true });
  mkdirSync(path.join(cwd, 'output'), { recursive: true });
  mkdirSync(path.join(cwd, 'apk'), { recursive: true });
  writeFileSync(path.join(cwd, 'docs', 'dag-final-report-20270101.md'), '# DAG 终态交付报告\n\n全部节点已验收通过。\n');
  writeFileSync(path.join(cwd, 'docs', '2027-01-01-upgrade-plan.md'), '# 升级方案稿\n\n完整升级清单。\n');
  writeFileSync(path.join(cwd, 'docs', '2027-01-01-ui-preview.html'), '<!doctype html><h1>对照预览页</h1>');
  writeFileSync(path.join(cwd, 'assets', 'keyframe-01.png'), ONE_PX_PNG);
  writeFileSync(path.join(cwd, 'output', 'demo-cut-v2.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
  writeFileSync(path.join(cwd, 'apk', 'NoMoTo-2.6.4.apk'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

  const snap = snapshotArtifacts(cwd);
  const sessionId = 'sess-artifact-labels';
  const now = '2027-01-01T07:10:00.000Z';

  registerSessionArtifact({
    root,
    sessionId,
    cwd,
    path: 'docs/dag-final-report-20270101.md',
    source: 'dag-final-report',
    label: 'DAG 终态交付报告',
    at: '2027-01-01T07:15:00.000Z',
  });

  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root });
  manager.sessions.set(sessionId, {
    id: sessionId,
    title: '版本回归与样片验收',
    kind: 'normal',
    cwd,
    project: cwd,
    agent: 'Codex ACP',
    status: 'idle',
    busy: false,
    prompt: '把升级方案、设计稿和首帧样片整理好放进产物页。',
    messages: [
      { role: 'user', text: '把升级方案、设计稿和首帧样片整理好放进产物页。', at: now },
      { role: 'assistant', text: '已整理完成：方案文档、对比预览页、首帧样片与安装包已全部放进会话产物页，随时可预览或下载。', at: '2027-01-01T07:15:00.000Z' },
    ],
    queue: [],
    artifacts: [
      'docs/2027-01-01-upgrade-plan.md',
      'docs/2027-01-01-ui-preview.html',
      'assets/keyframe-01.png',
      'output/demo-cut-v2.mp4',
      'apk/NoMoTo-2.6.4.apk',
    ].map(rel => ({ path: rel, ...snap.get(rel) })),
    createdAt: now,
    updatedAt: '2027-01-01T07:15:00.000Z',
  });

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'server-secret',
    host: '127.0.0.1',
    root,
    rulesFile: rulesPath,
    deviceAuth: createDeviceStore({ file: path.join(root, 'device-auth.json') }),
    projectRoots: [cwd],
  }, manager);

  let browser;
  try {
    const baseUrl = await listen(server);

    // 通过真实受控登记 API 为普通会话产物补充显式中文用途说明
    for (const item of [
      { path: 'docs/2027-01-01-upgrade-plan.md', label: '升级方案稿', source: 'assistant' },
      { path: 'assets/keyframe-01.png', label: '首帧样片', source: 'assistant' },
    ]) {
      const res = await fetch(`${baseUrl}/api/scheduling-sessions/${sessionId}/artifacts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1' },
        body: JSON.stringify(item),
      });
      assert.equal(res.status, 200, `登记 ${item.path} 失败`);
    }

    const expectedLabels = {
      'docs/dag-final-report-20270101.md': 'DAG 终态交付报告',
      'docs/2027-01-01-upgrade-plan.md': '升级方案稿',
      'docs/2027-01-01-ui-preview.html': '网页预览',
      'assets/keyframe-01.png': '首帧样片',
      'output/demo-cut-v2.mp4': '视频',
      'apk/NoMoTo-2.6.4.apk': '安装包',
    };

    browser = await launchBrowser();

    // 1. 桌面 1440x900 与窄屏 390x844（常规网页）
    for (const vp of [{ name: 'desktop', width: 1440, height: 900 }, { name: 'narrow', width: 390, height: 844 }]) {
      const context = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(document.querySelector('[data-view="sessions"]')), null, { timeout: 10000 });
      await page.evaluate(() => {
        document.querySelector('[data-view="sessions"]')?.click();
        document.querySelector('.session-kind-tabs [data-kind="normal"]')?.click();
      });
      await page.waitForFunction(sid => {
        return Boolean(document.querySelector(`.session-card[data-session="${sid}"] [data-action="artifact-list"]`));
      }, sessionId, { timeout: 10000 });
      await page.evaluate(sid => {
        document.querySelector(`.session-card[data-session="${sid}"] [data-action="artifact-list"]`)?.click();
      }, sessionId);
      await page.waitForFunction(() => document.querySelectorAll('.artifact-panel .artifact-row').length === 6, null, { timeout: 10000 });

      const inspect = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.artifact-panel .artifact-row')].map(row => {
          const name = row.querySelector('.artifact-name')?.textContent?.trim() || '';
          const tagEl = row.querySelector('.artifact-tag');
          const tag = tagEl?.textContent?.trim() || '';
          const tagRect = tagEl?.getBoundingClientRect();
          const btns = [...row.querySelectorAll('button')].map(b => {
            const r = b.getBoundingClientRect();
            return { action: b.dataset.action, text: b.textContent.trim(), right: r.right, width: r.width };
          });
          return { name, tag, tagVisible: Boolean(tagRect && tagRect.width > 0 && tagRect.height > 0), btns };
        });
        return {
          rows,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });

      assert.equal(errors.length, 0, `${vp.name} 不得有 pageerror: ${errors.join('; ')}`);
      assert.ok(inspect.scrollWidth <= inspect.innerWidth + 1, `${vp.name} 不得横向溢出: ${inspect.scrollWidth} > ${inspect.innerWidth}`);
      const actualByPath = Object.fromEntries(inspect.rows.map(r => [r.name, r.tag]));
      assert.deepEqual(actualByPath, expectedLabels, `${vp.name} 所有产物行中文小标签必须一致`);
      for (const row of inspect.rows) {
        assert.equal(row.tagVisible, true, `${vp.name} ${row.name} 标签必须可见`);
        for (const btn of row.btns) {
          assert.ok(btn.right <= inspect.innerWidth + 1, `${vp.name} ${row.name} 按钮 ${btn.text} 超出屏幕右侧`);
        }
      }

      // 桌面端额外验证预览弹窗与缺失项提示不被破坏
      if (vp.name === 'desktop') {
        await page.evaluate(() => {
          document.querySelector('[data-action="artifact-view"][data-path="docs/2027-01-01-upgrade-plan.md"]')?.click();
        });
        await page.waitForFunction(() => {
          const dlg = document.querySelector('#artifact-dialog');
          return Boolean(dlg?.open && (dlg.textContent || '').includes('完整升级清单'));
        }, null, { timeout: 10000 });
        await page.evaluate(() => {
          const dlg = document.querySelector('#artifact-dialog');
          if (dlg?.open) dlg.close();
        });
      }

      await context.close();
    }

    // 2. 鸿蒙外屏 390x844（html[data-shell="harmony"][data-fold-mode="outer"]）
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      await page.route(`${baseUrl}/__harmony-artifacts-test.html`, route => route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: '<!doctype html><html lang="zh-CN" data-shell="harmony" data-fold-mode="outer"><head><meta charset="utf-8"><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/harmony-session.css"></head><body><div id="session-workspace-body"></div></body></html>',
      }));
      await page.goto(`${baseUrl}/__harmony-artifacts-test.html`, { waitUntil: 'load' });
      const hmResult = await page.evaluate(async () => {
        const { renderSessionCard } = await import('/views.mjs');
        const res = await fetch('/api/scheduling-sessions/sess-artifact-labels/artifacts');
        const data = await res.json();
        const wsBody = document.getElementById('session-workspace-body');
        const card = renderSessionCard({
          id: 'sess-artifact-labels',
          title: '版本回归与样片验收',
          kind: 'normal',
          project: '/demo',
          status: 'idle',
          busy: false,
          messages: [],
          queue: [],
          createdAt: '2027-01-01T07:10:00.000Z',
          updatedAt: '2027-01-01T07:15:00.000Z',
          prompt: '鸿蒙产物页检查',
        }, { artifactsPanel: { sessionId: 'sess-artifact-labels', files: data.files } });
        wsBody.append(card);
        const rows = [...card.querySelectorAll('.artifact-row')].map(row => ({
          name: row.querySelector('.artifact-name')?.textContent?.trim() || '',
          tag: row.querySelector('.artifact-tag')?.textContent?.trim() || '',
          maxBtnRight: Math.max(0, ...[...row.querySelectorAll('button')].map(b => b.getBoundingClientRect().right)),
        }));
        return { rows, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth };
      });
      assert.equal(errors.length, 0);
      assert.ok(hmResult.scrollWidth <= hmResult.innerWidth + 1, `鸿蒙外屏不得横向溢出: ${hmResult.scrollWidth}/${hmResult.innerWidth}`);
      assert.deepEqual(Object.fromEntries(hmResult.rows.map(r => [r.name, r.tag])), expectedLabels);
      for (const row of hmResult.rows) {
        assert.ok(row.maxBtnRight <= hmResult.innerWidth + 1, `鸿蒙外屏按钮不得挤出屏幕: ${row.name}`);
      }
      await context.close();
    }

    // 3. 手机端（mobile/app/www/pages/artifacts.mjs）390x844
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', err => errors.push(err.message));
      const pageSource = readFileSync(new URL('../mobile/app/www/pages/artifacts.mjs', import.meta.url), 'utf8');
      await page.route('**/artifacts.mjs', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: pageSource }));
      await page.route('**/i18n.mjs', route => route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(new URL('../mobile/app/www/i18n.mjs', import.meta.url), 'utf8') }));
      for (const name of ['i18n.mjs', 'i18n-en.mjs']) {
        await page.route('**/src/core/' + name, route => route.fulfill({ status: 200, contentType: 'text/javascript', body: readFileSync(new URL('../mobile/src/core/' + name, import.meta.url), 'utf8') }));
      }
      for (const name of ['index.mjs', 'browser.mjs', 'contract.mjs', 'page.mjs', 'views.mjs']) {
        await page.route('**/src/features/artifacts/' + name, route => route.fulfill({
          status: 200,
          contentType: 'text/javascript',
          body: readFileSync(new URL('../mobile/src/features/artifacts/' + name, import.meta.url), 'utf8'),
        }));
      }
      const crossFiles = (await (await fetch(`${baseUrl}/api/artifacts`)).json()).files;
      await page.setContent('<main><div id="page-artifacts" class="page" data-page="artifacts"></div></main>');
      await page.evaluate(async filesJson => {
        const mod = await import('https://test.local/artifacts.mjs');
        const F = await import('https://test.local/src/features/artifacts/index.mjs');
        const files = JSON.parse(filesJson);
        mod.mount({
          client: {},
          state: {},
          hooks: {
            artifacts: () => Promise.resolve(files),
            selectTab() {},
            pushView() {},
            popView() {},
            download: () => Promise.resolve({ started: true }),
          },
        }, { feature: F });
      }, JSON.stringify(crossFiles));
      await page.waitForFunction(() => document.querySelectorAll('.artifacts-row').length === 6, null, { timeout: 5000 });
      const mobileCheck = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.artifacts-row')].map(btn => ({
          text: btn.textContent.trim(),
          tag: btn.querySelector('.artifact-tag')?.textContent?.trim() || '',
          attr: btn.getAttribute('data-artifact-label') || '',
        }));
        return { rows, scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth };
      });
      assert.equal(errors.length, 0);
      assert.ok(mobileCheck.scrollWidth <= mobileCheck.innerWidth + 1, '手机端产物列表不得横向溢出');
      for (const [relPath, expectedTag] of Object.entries(expectedLabels)) {
        const name = path.basename(relPath);
        const found = mobileCheck.rows.find(r => r.text.includes(name));
        assert.ok(found, `手机端应展示 ${name}`);
        assert.equal(found.tag, expectedTag, `手机端 ${name} 标签应为 ${expectedTag}`);
        assert.equal(found.attr, expectedTag);
      }
      await context.close();
    }

    console.log('PASS browser-artifacts: desktop(1440x900), narrow(390x844), harmony-outer(390x844), mobile(390x844) explicit+fallback labels verified');
  } finally {
    await browser?.close();
    manager.dispose();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
}

// 直接执行时才自动跑；被 browser-dag 主链 import 时只取用导出的 runBrowserArtifactsTests()。
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBrowserArtifactsTests();
}
