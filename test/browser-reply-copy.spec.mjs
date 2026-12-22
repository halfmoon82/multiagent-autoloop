import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// 浏览器回归（#842）：网页与 App 端 Agent 回复围栏文本块一键复制框。
// 覆盖：1440x900 网页端与 402x874 App 端完整渲染、逐字复制（多行/缩进/>60 字）、块外引号口令共存、
// 用户消息/普通引用/行内代码/未闭合围栏不出框、纯文本防 XSS、剪贴板降级成功与双失败「复制失败」态。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const blockText = [
  '请作为调度会话接手：',
  '  planId 2026-12-13-mac-console-batch',
  '  授权：worktree、run-tests、create-pr（保留多行缩进且长度超过六十个字符）',
  '  <script>window.__xss = true</script>',
].join('\n');

const secondBlock = 'npm test\n  && npm run test:browser';

const agentReply = [
  '说明文字照常显示，可先回复「同意」。下面是要你复制的口令：',
  '```text',
  blockText,
  '```',
  '第二段命令：',
  '```bash',
  secondBlock,
  '```',
  '> 普通引用与 `行内代码` 不出复制框',
  '未闭合围栏也不出框：',
  '```text',
  '未闭合内容',
].join('\n');

const userReply = '我自己发送的围栏：\n```text\n用户消息不生成复制框\n```';

const mockSessions = [{
  id: 'sess-reply-copy',
  title: '复制框回归会话',
  kind: 'scheduling',
  project: '/work/demo',
  status: 'idle',
  busy: false,
  prompt: '复制框浏览器回归',
  messages: [
    { role: 'agent', text: agentReply, at: '2026-12-13T07:00:00Z' },
    { role: 'user', text: userReply, at: '2026-12-13T07:01:00Z' },
  ],
  queue: [],
  queued: [],
  createdAt: '2026-12-13T07:00:00Z',
  updatedAt: '2026-12-13T07:01:00Z',
}];

const root = mkdtempSync(path.join(tmpdir(), 'reply-copy-browser-'));
const hub = await fakeHub((req, res) => json(res, {
  runs: [], cards: [], lines: [], agents: [], channels: [], timers: [], spending: {},
}));
const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
const server = createConsoleServer(
  { hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] },
  {
    list: async () => mockSessions,
    listArchived: async () => [],
    dispose() {},
  },
);
const url = await listen(server);

let browser;
try {
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { browser = await chromium.launch({ headless: true }); }

  const installStubs = () => {
    window.__copied = [];
    window.__clipMode = 'ok';
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async text => {
          if (window.__clipMode !== 'ok') throw new Error('clipboard unavailable');
          window.__copied.push(String(text));
        },
      },
    });
  };

  // 1) 网页端（1440x900）
  {
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(installStubs);
    await page.goto(url);
    await page.locator('[data-view="sessions"]').click();
    await page.locator('.bubble.agent .copy-block').first().waitFor({ state: 'visible' });

    const web = await page.evaluate(async () => {
      const agentBlocks = [...document.querySelectorAll('.bubble.agent .copy-block')];
      const userBlocks = [...document.querySelectorAll('.bubble.user .copy-block')];
      const phrases = [...document.querySelectorAll('.bubble.agent .copy-phrase')];
      const langs = agentBlocks.map(b => b.querySelector('.copy-block-language')?.textContent || '');
      const pres = agentBlocks.map(b => b.querySelector('pre')?.textContent || '');
      const hasScriptTag = agentBlocks.some(b => b.querySelector('script') !== null);

      const btn0 = agentBlocks[0].querySelector('.copy-block-button');
      btn0.click();
      await new Promise(r => setTimeout(r, 50));
      const copied0 = window.__copied.slice();
      const labelOk = btn0.textContent;

      // 降级 execCommand 成功
      window.__clipMode = 'fail';
      const origExec = document.execCommand;
      let fallbackUsed = false;
      document.execCommand = cmd => { if (cmd === 'copy') { fallbackUsed = true; return true; } return false; };
      const btn1 = agentBlocks[1].querySelector('.copy-block-button');
      btn1.click();
      await new Promise(r => setTimeout(r, 50));
      const labelFallback = btn1.textContent;
      const failedAfterFallback = agentBlocks[1].classList.contains('copy-block-failed');

      // 降级也失败 -> 如实显示「复制失败」+ copy-block-failed
      document.execCommand = () => false;
      btn0.click();
      await new Promise(r => setTimeout(r, 50));
      const labelFail = btn0.textContent;
      const failedClass = agentBlocks[0].classList.contains('copy-block-failed');
      document.execCommand = origExec;

      return {
        agentBlockCount: agentBlocks.length,
        userBlockCount: userBlocks.length,
        phraseCount: phrases.length,
        langs,
        pres,
        hasScriptTag,
        xss: Boolean(window.__xss),
        copied0,
        labelOk,
        fallbackUsed,
        labelFallback,
        failedAfterFallback,
        labelFail,
        failedClass,
      };
    });

    assert.equal(web.agentBlockCount, 2, '网页端应渲染 2 个独立复制框（未闭合与引用不渲染）');
    assert.equal(web.userBlockCount, 0, '网页端用户消息不生成复制框');
    assert.equal(web.phraseCount, 1, '网页端块外引号短口令保留');
    assert.deepEqual(web.langs, ['text', 'bash']);
    assert.deepEqual(web.pres, [blockText, secondBlock]);
    assert.equal(web.hasScriptTag, false, 'pre 必须纯文本渲染，禁止 HTML 注入');
    assert.equal(web.xss, false);
    assert.deepEqual(web.copied0, [blockText]);
    assert.equal(web.labelOk, '已复制');
    assert.equal(web.fallbackUsed, true);
    assert.equal(web.labelFallback, '已复制');
    assert.equal(web.failedAfterFallback, false);
    assert.equal(web.labelFail, '复制失败');
    assert.equal(web.failedClass, true);
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 2) App 端（402x874）
  {
    const context = await browser.newContext({ viewport: { width: 402, height: 874 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.addInitScript(installStubs);
    await page.addInitScript(() => {
      let stored = null;
      window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
      window.AutoloopBiometric = { async verify() { return true; } };
    });
    await page.goto(`${url}/mobile/`);
    await page.waitForFunction(() => Boolean(window.AutoloopHooks));

    await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
    await page.locator('#bind-submit').click();
    await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
    await page.locator('#unlock').click();
    await page.locator('#app-main').waitFor({ state: 'visible' });
    await page.locator('[data-tab="sessions"]').click();
    await page.locator('.sessions-item').first().click();
    await page.locator('.sessions-bubble .copy-block').first().waitFor({ state: 'visible' });

    const app = await page.evaluate(async () => {
      const agentBlocks = [...document.querySelectorAll('.sessions-message:not(.user) .copy-block')];
      const userBlocks = [...document.querySelectorAll('.sessions-message.user .copy-block')];
      const phrases = [...document.querySelectorAll('.sessions-message:not(.user) .copy-phrase')];
      const langs = agentBlocks.map(b => b.querySelector('.copy-block-language')?.textContent || '');
      const pres = agentBlocks.map(b => b.querySelector('pre')?.textContent || '');
      const hasScriptTag = agentBlocks.some(b => b.querySelector('script') !== null);

      const btn0 = agentBlocks[0].querySelector('.copy-block-button');
      btn0.click();
      await new Promise(r => setTimeout(r, 50));
      const copied0 = window.__copied.slice();
      const labelOk = btn0.textContent;

      window.__clipMode = 'fail';
      const origExec = document.execCommand;
      document.execCommand = () => false;
      btn0.click();
      await new Promise(r => setTimeout(r, 50));
      const labelFail = btn0.textContent;
      const failedClass = agentBlocks[0].classList.contains('copy-block-failed');
      document.execCommand = origExec;

      return {
        agentBlockCount: agentBlocks.length,
        userBlockCount: userBlocks.length,
        phraseCount: phrases.length,
        langs,
        pres,
        hasScriptTag,
        xss: Boolean(window.__xss),
        copied0,
        labelOk,
        labelFail,
        failedClass,
        overflowsViewport: document.documentElement.scrollWidth > window.innerWidth,
      };
    });

    assert.equal(app.agentBlockCount, 2, 'App 端应渲染 2 个独立复制框');
    assert.equal(app.userBlockCount, 0, 'App 端用户消息不生成复制框');
    assert.equal(app.phraseCount, 1, 'App 端块外引号短口令保留');
    assert.deepEqual(app.langs, ['text', 'bash']);
    assert.deepEqual(app.pres, [blockText, secondBlock]);
    assert.equal(app.hasScriptTag, false);
    assert.equal(app.xss, false);
    assert.deepEqual(app.copied0, [blockText]);
    assert.equal(app.labelOk, '已复制');
    assert.equal(app.labelFail, '复制失败');
    assert.equal(app.failedClass, true);
    assert.equal(app.overflowsViewport, false, 'App 402x874 下复制框不得撑破视口');
    assert.deepEqual(errors, []);
    await context.close();
  }

  console.log('PASS browser-reply-copy: Web (1440x900) and App (402x874) copy-block render, copy, fallback, fail state, and XSS safety');
} finally {
  await browser?.close();
  await close(server);
  await close(hub.server);
  rmSync(root, { recursive: true, force: true });
}
