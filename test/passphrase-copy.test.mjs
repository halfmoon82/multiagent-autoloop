// 口令一键复制双端回归（真实 Chromium）：App 会话页与网页会话卡片都渲染「复制」按钮，
// 点击复制引号内文（不含引号），反馈「已复制」；用户自己的消息不生成按钮。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const CHROME_PATH = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) || existsSync(CHROME_PATH) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return existsSync(CHROME_PATH) ? false : '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const stubClipboard = () => {
  window.__copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { window.__copied.push(String(text)); } },
  });
};

async function boot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'passphrase-copy-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  const hasBundled = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();
  const browser = await chromium.launch({ headless: true, ...(hasBundled ? {} : { executablePath: CHROME_PATH }) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await (await browser.newContext({ viewport: { width: 390, height: 800 } })).newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(stubClipboard);
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(value) { stored = value; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  return { page, url, errors, deviceAuth };
}

test('App 会话页：agent 回复里的口令带「复制」，点一下复制内文并提示已复制', { skip: browserSkip }, async t => {
  const { page, url, errors, deviceAuth } = await boot(t);
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: [{
    id: 's1', title: '口令测试会话', project: '/work/p', status: 'running', busy: false, kind: 'normal',
    messages: [
      { role: 'assistant', text: '请回复「同意」以继续', at: '2026-12-09T00:00:00Z' },
      { role: 'user', text: '我原本粘的「同意」', at: '2026-12-09T00:01:00Z' },
    ],
    queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:01:00Z',
  }] } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  const deviceAuthOk = await page.evaluate(() => true);
  assert.ok(deviceAuthOk);
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-bubble').first().waitFor({ state: 'visible' });
  const chips = page.locator('.copy-phrase');
  assert.equal(await chips.count(), 1, '只有 agent 消息的口令生成按钮');
  await chips.first().click();
  await page.waitForFunction(() => window.__copied.length > 0);
  assert.deepEqual(await page.evaluate(() => window.__copied), ['同意']);
  assert.equal(await chips.first().textContent(), '已复制');
  assert.deepEqual(errors, []);
});

test('网页会话卡片：口令段带「复制」，点击复制内文（不含引号）', { skip: browserSkip }, async t => {
  const { page, url, errors } = await boot(t);
  await page.goto(url);
  const result = await page.evaluate(async () => {
    const { renderSessionCard } = await import('/views.mjs');
    const card = renderSessionCard({
      id: 'web1', kind: 'scheduling', project: '/work/p', status: 'idle', busy: false,
      messages: [{ role: 'agent', text: '确认后回复「按这个执行」即可', at: '2026-12-09T00:00:00Z' }],
      queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:00:00Z', prompt: '口令测试',
    }, {});
    document.body.append(card);
    const chip = card.querySelector('.copy-phrase');
    if (!chip) return { found: false };
    chip.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    return { found: true, copied: window.__copied.slice(), label: chip.textContent };
  });
  assert.equal(result.found, true, '网页气泡必须渲染复制按钮');
  assert.deepEqual(result.copied, ['按这个执行']);
  assert.equal(result.label, '已复制');
  assert.deepEqual(errors, []);
});

test('网页与 App：Agent 围栏文本块渲染 .copy-block 并逐字复制原文，用户消息/引用不出框，剪贴板失败显示复制失败', { skip: browserSkip }, async t => {
  const { page, url, errors, deviceAuth } = await boot(t);
  const blockText = '请作为调度会话接手：\n  planId 2026-12-13-example\n  授权：worktree、run-tests、create-pr（保留缩进与超过六十字的长文本内容）\n  <img src=x onerror="window.__xss=1">';
  const agentReply = `说明文字，含短口令「同意」。\n\`\`\`text\n${blockText}\n\`\`\`\n> 普通引用与 \`行内代码\` 不出框`;
  const userMsg = `我自己发的代码块：\n\`\`\`text\n不应生成复制框\n\`\`\``;

  // 1) 网页端校验：成功复制、纯文本防 XSS、用户消息不出框、短口令保留、剪贴板失败如实提示
  await page.goto(url);
  const webResult = await page.evaluate(async ({ agentReply, userMsg }) => {
    const { renderSessionCard } = await import('/views.mjs');
    const card = renderSessionCard({
      id: 'web-block', kind: 'scheduling', project: '/work/p', status: 'idle', busy: false,
      messages: [
        { role: 'agent', text: agentReply, at: '2026-12-13T00:00:00Z' },
        { role: 'user', text: userMsg, at: '2026-12-13T00:01:00Z' },
      ],
      queue: [], createdAt: '2026-12-13T00:00:00Z', updatedAt: '2026-12-13T00:01:00Z', prompt: '复制框测试',
    }, {});
    document.body.append(card);
    const agentBlocks = card.querySelectorAll('.bubble.agent .copy-block');
    const userBlocks = card.querySelectorAll('.bubble.user .copy-block');
    const phrases = card.querySelectorAll('.bubble.agent .copy-phrase');
    const block = agentBlocks[0];
    if (!block) return { found: false };
    const lang = block.querySelector('.bar span')?.textContent || '';
    const preText = block.querySelector('pre')?.textContent || '';
    const injectedImg = block.querySelector('img') !== null;
    const btn = block.querySelector('button');
    btn.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    const okCopied = window.__copied.slice();
    const okLabel = btn.textContent;
    const okFailedClass = block.classList.contains('copy-block-failed');

    // 模拟剪贴板与 execCommand 均失败
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('denied'); } },
    });
    const origExec = document.execCommand;
    document.execCommand = () => false;
    btn.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    const failLabel = btn.textContent;
    const failClass = block.classList.contains('copy-block-failed');
    document.execCommand = origExec;

    return {
      found: true,
      agentBlockCount: agentBlocks.length,
      userBlockCount: userBlocks.length,
      phraseCount: phrases.length,
      lang,
      preText,
      injectedImg,
      xss: Boolean(window.__xss),
      okCopied,
      okLabel,
      okFailedClass,
      failLabel,
      failClass,
    };
  }, { agentReply, userMsg });

  assert.equal(webResult.found, true, '网页 Agent 回复必须渲染 .copy-block');
  assert.equal(webResult.agentBlockCount, 1);
  assert.equal(webResult.userBlockCount, 0, '用户消息不生成复制框');
  assert.equal(webResult.phraseCount, 1, '块外引号短口令复制保留');
  assert.equal(webResult.lang, 'text');
  assert.equal(webResult.preText, blockText);
  assert.equal(webResult.injectedImg, false, 'pre 内必须纯文本渲染');
  assert.equal(webResult.xss, false);
  assert.deepEqual(webResult.okCopied, [blockText]);
  assert.equal(webResult.okLabel, '已复制');
  assert.equal(webResult.okFailedClass, false);
  assert.equal(webResult.failLabel, '复制失败');
  assert.equal(webResult.failClass, true);

  // 2) App 端校验
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: [{
    id: 's-copy', title: '复制框测试会话', project: '/work/p', status: 'running', busy: false, kind: 'scheduling',
    messages: [
      { role: 'assistant', text: agentReply, at: '2026-12-13T00:00:00Z' },
      { role: 'user', text: userMsg, at: '2026-12-13T00:01:00Z' },
    ],
    queue: [], createdAt: '2026-12-13T00:00:00Z', updatedAt: '2026-12-13T00:01:00Z',
  }] } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(deviceAuth.createBinding().qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-bubble .copy-block').first().waitFor({ state: 'visible' });

  const appResult = await page.evaluate(async () => {
    window.__copied = [];
    const agentBlocks = document.querySelectorAll('.sessions-message:not(.user) .copy-block');
    const userBlocks = document.querySelectorAll('.sessions-message.user .copy-block');
    const phrases = document.querySelectorAll('.sessions-message:not(.user) .copy-phrase');
    const block = agentBlocks[0];
    const lang = block.querySelector('.bar span')?.textContent || '';
    const preText = block.querySelector('pre')?.textContent || '';
    const btn = block.querySelector('button');
    btn.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    const okCopied = window.__copied.slice();
    const okLabel = btn.textContent;

    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: async () => { throw new Error('denied'); } },
    });
    const origExec = document.execCommand;
    document.execCommand = () => false;
    btn.click();
    await new Promise(resolve => setTimeout(resolve, 50));
    const failLabel = btn.textContent;
    const failClass = block.classList.contains('copy-block-failed');
    document.execCommand = origExec;

    return {
      agentBlockCount: agentBlocks.length,
      userBlockCount: userBlocks.length,
      phraseCount: phrases.length,
      lang,
      preText,
      okCopied,
      okLabel,
      failLabel,
      failClass,
    };
  });

  assert.equal(appResult.agentBlockCount, 1);
  assert.equal(appResult.userBlockCount, 0, 'App 用户消息不生成复制框');
  assert.equal(appResult.phraseCount, 1, 'App 块外引号短口令保留');
  assert.equal(appResult.lang, 'text');
  assert.equal(appResult.preText, blockText);
  assert.deepEqual(appResult.okCopied, [blockText]);
  assert.equal(appResult.okLabel, '已复制');
  assert.equal(appResult.failLabel, '复制失败');
  assert.equal(appResult.failClass, true);
  assert.deepEqual(errors, []);
});
