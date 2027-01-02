import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// 双端会话复制回归（Chromium）：覆盖短口令、围栏原文以及剪贴板降级反馈。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium, expect } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

const stubClipboard = () => {
  window.__copied = [];
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async text => { window.__copied.push(String(text)); } },
  });
};

const blockText = '请作为调度会话接手：\r\n  ' + '保留原文'.repeat(20) + '\n\t「内文」 <b>纯文本</b>  ';
const blockReply = `前文「同意」\n\`\`\`custom-lang\n${blockText}\n\`\`\`\n后文，普通引用和 \`inline\`\n> \`\`\`text\n> 这是一段引用\n> \`\`\``;
const blockUser = `我粘贴的内容\n\`\`\`text\n${blockText}\n\`\`\``;

async function boot(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'passphrase-copy-'));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'server-secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [root] });
  const url = await listen(server);
  let browser;
  t.after(async () => { await browser?.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  browser = await chromium.launch({ headless: true });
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

async function openApp({ page, url, deviceAuth }, messages) {
  await page.route('**/api/mobile/api/sessions', route => route.fulfill({ json: { sessions: [{
    id: 's1', title: '口令测试会话', project: '/work/p', status: 'running', busy: false, kind: 'normal',
    messages,
    queue: [], createdAt: '2026-12-09T00:00:00Z', updatedAt: '2026-12-09T00:01:00Z',
  }] } }));
  await page.route('**/api/mobile/api/session-archives', route => route.fulfill({ json: { sessions: [] } }));
  await page.goto(`${url}/mobile/`);
  await page.waitForFunction(() => Boolean(window.AutoloopHooks));
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').first().click();
  await page.locator('.sessions-bubble').first().waitFor({ state: 'visible' });
}

test('App 会话页：agent 回复里的口令带「复制」，点一下复制内文并提示已复制', { skip: browserSkip }, async t => {
  const app = await boot(t);
  const { page, errors } = app;
  await openApp(app, [
    { role: 'assistant', text: '请回复「同意」以继续', at: '2026-12-09T00:00:00Z' },
    { role: 'user', text: '我原本粘的「同意」', at: '2026-12-09T00:01:00Z' },
  ]);
  const chips = page.locator('.copy-phrase');
  assert.equal(await chips.count(), 1, '只有 agent 消息的口令生成按钮');
  await chips.first().click();
  await page.waitForFunction(() => window.__copied.length > 0);
  assert.deepEqual(await page.evaluate(() => window.__copied), ['同意']);
  assert.equal(await chips.first().textContent(), '已复制');
  assert.deepEqual(errors, []);
});

for (const surface of ['网页', 'App']) {
  test(`${surface}会话回复：围栏框逐字复制，降级失败时如实反馈`, { skip: browserSkip }, async t => {
    const app = await boot(t);
    const { page, url, errors } = app;
    const messages = [
      { role: surface === '网页' ? 'agent' : 'assistant', text: blockReply, at: '2026-12-09T00:00:00Z' },
      { role: 'user', text: blockUser, at: '2026-12-09T00:01:00Z' },
    ];
    const bubble = surface === '网页' ? '.bubble-text' : '.sessions-bubble';
    if (surface === 'App') await openApp(app, messages);
    else {
      await page.goto(url);
      await page.evaluate(async messages => {
        const { renderSessionCard } = await import('/views.mjs');
        document.body.append(renderSessionCard({ id: 'copy-test', kind: 'scheduling', status: 'idle', messages }, {}));
      }, messages);
    }

    const box = page.locator(`${bubble} .copy-block`);
    assert.equal(await box.count(), 1, '用户消息与引用不生成复制框');
    assert.equal(await page.locator(`${bubble} .copy-phrase`).count(), 1, '块外短口令仍可复制');
    await expect(box).toContainText('custom-lang');
    const rendered = await page.evaluate(selector => {
      const pre = document.querySelector(`${selector} .copy-block pre`);
      return { text: pre.textContent, children: pre.childElementCount };
    }, bubble);
    assert.deepEqual(rendered, { text: blockText, children: 0 });
    const button = box.locator('button');
    await button.click();
    await expect(button).toHaveText('已复制');
    assert.deepEqual(await page.evaluate(() => window.__copied), [blockText]);
    await expect(button).toHaveText('复制');

    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error('denied'); };
      document.execCommand = command => {
        if (command !== 'copy') return false;
        const clipboardData = new DataTransfer();
        const event = new ClipboardEvent('copy', { bubbles: true, cancelable: true, clipboardData });
        document.activeElement.dispatchEvent(event);
        window.__copied.push(event.defaultPrevented ? clipboardData.getData('text/plain') : document.activeElement.value);
        return true;
      };
    });
    await button.click();
    await expect(button).toHaveText('已复制');
    assert.deepEqual(await page.evaluate(() => window.__copied), [blockText, blockText]);
    await expect(button).toHaveText('复制');

    await page.evaluate(() => { document.execCommand = () => { throw new Error('denied'); }; });
    await button.click();
    await expect(button).toHaveText('复制失败');
    await expect(box).toHaveClass(/\bcopy-block-failed\b/);
    await expect(button).toHaveText('复制');
    await expect(box).not.toHaveClass(/\bcopy-block-failed\b/);
    assert.deepEqual(await page.evaluate(() => window.__copied), [blockText, blockText]);
    assert.deepEqual(errors, []);
  });
}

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
