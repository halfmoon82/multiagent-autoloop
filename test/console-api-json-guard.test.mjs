// 控制台 api() 非 JSON 守卫与 refresh() 核心接口 HTML 容错回归（#1242）：
// 2026-12-20 Pura X Max 真机「公司」（自有域名直连）标签返回 HTML 时，
// api() 直接 response.json() 抛 Unexpected token '<'，refresh() Promise.all 整体失败致总览空白反复报错。
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

process.env.HUB_SNAPSHOT_ENABLED = '0';
process.env.HUB_STATE_CACHE_MS = '0';

const makeTmp = prefix => mkdtempSync(path.join(tmpdir(), prefix));
const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const hasBundledChromium = () => { try { return existsSync(chromium.executablePath()); } catch { return false; } };
const browserSkip = hasBundledChromium() || existsSync(CHROME_PATH) ? false : '未安装 Playwright Chromium，跳过浏览器回归';

let sharedBrowserPromise = null;
const getBrowser = () => {
  if (!sharedBrowserPromise) {
    sharedBrowserPromise = chromium.launch({ headless: true, ...(hasBundledChromium() ? {} : { executablePath: CHROME_PATH }) });
  }
  return sharedBrowserPromise;
};
after(async () => {
  if (sharedBrowserPromise) await (await sharedBrowserPromise).close().catch(() => {});
});

const HTML_BODY = '<!doctype html><html lang="zh-CN"><head><title>域名停放页</title></head><body>请完成域名配置</body></html>';

async function startFixture() {
  const root = makeTmp('console-json-guard-');
  const repo = path.join(root, 'demo-repo');
  mkdirSync(path.join(repo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex', access: 'full' } },
    rules: [{ name: '巡检', when: { source: 'local', types: ['demo.*'] }, to: 'codex', cwd: repo, prompt: 'test', resume: false }],
    elsewhere: [],
  }));
  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ maxSessions: 6 }));

  let hubSeq = 1;
  const hub = await fakeHub((req, res) => {
    if (req.url.startsWith('/v1/state')) {
      return json(res, {
        seq: hubSeq,
        totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: hubSeq },
        spending: { today: { rounds: 1, tokens: 100, cost: 0.01, missingCost: 0 } },
        cards: [],
        agents: [{ id: 'codex', name: 'Codex', worker: 'w', online: true }],
        channels: [],
        lines: [],
        runs: Array.from({ length: hubSeq }, (_, index) => ({ id: index + 1, rule: '巡检', agent: 'codex', state: 'done', finishedAt: new Date().toISOString(), summary: `第 ${hubSeq} 次同步` })),
        timers: [],
        hasMore: false,
      });
    }
    return json(res, {});
  });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [root],
    sessionPlugins: false,
    platformCatalog: { acp: () => [], codex: () => ['gpt-5'], claude: () => [] },
    platformCheck: async () => {},
  }, { async list() { return []; }, async listArchived() { return []; } });
  const url = await listen(server);
  return {
    url,
    setHubSeq(seq) { hubSeq = seq; },
    async closeAll() {
      server.closeAllConnections?.();
      hub.server.closeAllConnections?.();
      await close(server);
      await close(hub.server);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test('api() 对 HTML 与非 JSON 响应给出可读中文错误，不抛 Unexpected token', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });
  const page = await context.newPage();
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#connection')?.textContent?.includes('已连接'));

  const results = await page.evaluate(async html => {
    const { api } = await import('/app.mjs');
    const origFetch = window.fetch;
    const probe = async response => {
      window.fetch = async () => response;
      try {
        await api('/api/state');
        return { rejected: false };
      } catch (err) {
        return { rejected: true, code: err.code, status: err.status, message: err.message };
      }
    };
    try {
      const html200 = await probe(new Response(html, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }));
      const html502 = await probe(new Response(html, { status: 502, headers: { 'content-type': 'text/html' } }));
      const badJson = await probe(new Response('{broken', { status: 200, headers: { 'content-type': 'application/json' } }));
      return { html200, html502, badJson };
    } finally {
      window.fetch = origFetch;
    }
  }, HTML_BODY);

  for (const item of [results.html200, results.html502, results.badJson]) {
    assert.equal(item.rejected, true);
    assert.doesNotMatch(item.message, /Unexpected token|not valid JSON/i);
    assert.match(item.message, /\/api\/state/);
  }
  assert.equal(results.html200.code, 'NON_JSON_HTML_RESPONSE');
  assert.match(results.html200.message, /网页|HTML/);
  assert.equal(results.html502.code, 'NON_JSON_HTML_RESPONSE');
  assert.equal(results.html502.status, 502);
  assert.equal(results.badJson.code, 'INVALID_JSON_RESPONSE');
  assert.match(results.badJson.message, /数据|JSON/);
});

test('refresh() 核心接口返回 HTML 时保留已有总览内容、提示明确且不因轮询反复重建提示', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('1'));

  await page.route('**/api/state{,?*}', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML_BODY }));
  await page.evaluate(() => {
    window.__noticeMutations = 0;
    new MutationObserver(() => { window.__noticeMutations += 1; })
      .observe(document.getElementById('notice'), { childList: true, subtree: true, characterData: true, attributes: true });
  });

  await page.evaluate(async () => {
    const { refresh } = await import('/app.mjs');
    await refresh({ background: true });
  });
  const first = await page.evaluate(() => ({
    summary: document.getElementById('summary').textContent,
    notice: document.getElementById('notice').textContent,
    noticeHidden: document.getElementById('notice').hidden,
    mutations: window.__noticeMutations,
  }));
  assert.match(first.summary, /1/, '核心接口返回 HTML 时不得清空上次成功的总览内容');
  assert.equal(first.noticeHidden, false);
  assert.match(first.notice, /无法更新：.*(网页|HTML)/);
  assert.doesNotMatch(first.notice, /Unexpected token/);

  await page.evaluate(async () => {
    const { refresh } = await import('/app.mjs');
    await refresh({ background: true });
  });
  const second = await page.evaluate(() => ({
    summary: document.getElementById('summary').textContent,
    notice: document.getElementById('notice').textContent,
    mutations: window.__noticeMutations,
  }));
  assert.match(second.summary, /1/);
  assert.equal(second.notice, first.notice);
  assert.equal(second.mutations, first.mutations, '同一错误反复轮询失败不得反复改写提示 DOM');
  assert.deepEqual(errors, []);
});

test('refresh() 次要核心接口返回 HTML 时仍应用 /api/state 最新快照；首屏全 HTML 时总览有明确提示不空白', { skip: browserSkip }, async t => {
  const fixture = await startFixture();
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  t.after(async () => {
    await context.close().catch(() => {});
    await fixture.closeAll();
  });
  const page = await context.newPage();
  await page.goto(fixture.url);
  await page.waitForFunction(() => document.querySelector('#summary')?.textContent?.includes('1'));

  fixture.setHubSeq(2);
  await page.route('**/api/rules', route => route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML_BODY }));
  await page.evaluate(async () => {
    const { refresh } = await import('/app.mjs');
    await refresh({ background: true, force: true });
  });
  const afterRulesHtml = await page.evaluate(() => ({
    summary: document.getElementById('summary').textContent,
    notice: document.getElementById('notice').textContent,
  }));
  assert.match(afterRulesHtml.summary, /2/, '/api/rules 返回 HTML 不应丢弃已成功的 /api/state 快照');
  assert.match(afterRulesHtml.notice, /无法更新：.*(网页|HTML)/);

  {
    const page = await context.newPage();
    await page.route('**/api/**', route => {
      const p = new URL(route.request().url()).pathname;
      if (p === '/api/state' || p === '/api/rules' || p === '/api/projects') {
        return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: HTML_BODY });
      }
      return route.continue();
    });
    await page.goto(fixture.url);
    await page.waitForFunction(() => !document.getElementById('notice')?.hidden && document.getElementById('notice')?.textContent?.includes('无法更新'), null, { timeout: 7000 });
    const initialHtml = await page.evaluate(() => ({
      summary: document.getElementById('summary').textContent.trim(),
      notice: document.getElementById('notice').textContent,
    }));
    assert.notEqual(initialHtml.summary, '', '首屏接口返回 HTML 时总览区应展示明确状态而非空白');
    assert.match(initialHtml.notice, /无法更新：.*(网页|HTML)/);
    assert.doesNotMatch(initialHtml.notice, /Unexpected token/);
  }
});
