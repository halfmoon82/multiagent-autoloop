// 会话内中途切换平台浏览器回归：确认卡/顶部按钮点击切换、失败保留原会话、输入框指令跳转新会话、手机窄屏不溢出。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { SchedulingSessionError } from '../src/scheduling-session.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'switch-browser-data-'));
const repo = path.join(root, 'repo');
mkdirSync(path.join(repo, '.git'), { recursive: true });
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));

const quotaText = '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 117h40m.';
let current = null;
let archived = [];
let failNext = false;
let switchCalls = [];

function makeOrigin(id) {
  return {
    id, kind: 'design', title: '切换回归设计会话', project: repo, cwd: repo,
    status: 'idle', statusText: '待命', busy: false, agent: 'Antigravity', platform: 'antigravity', platformLabel: 'Antigravity', model: 'gemini-test',
    fallbackPlatform: 'codex-full', fallbackPlatformLabel: 'Codex', quotaNotice: true, planApproved: false,
    prompt: '补设计稿', messages: [{ role: 'user', text: '继续补设计稿', at: '2026-12-22T07:00:00Z' }, { role: 'agent', text: quotaText, at: '2026-12-22T07:01:00Z' }],
    queue: [], queued: [], createdAt: '2026-12-22T07:00:00Z', updatedAt: '2026-12-22T07:01:00Z',
  };
}

function doSwitch(id, platform) {
  switchCalls.push({ id, platform });
  if (failNext) { failNext = false; throw new SchedulingSessionError('未创建新会话、原会话未关闭：Codex 启动握手超时', { status: 502 }); }
  const origin = current;
  const next = {
    ...origin, id: `next-${id}`, platform: platform || 'codex-full', platformLabel: 'Codex', agent: 'Codex', model: 'k3.2-flash',
    fallbackPlatform: 'antigravity', fallbackPlatformLabel: 'Antigravity', quotaNotice: false, continuedFrom: id,
    messages: [
      ...origin.messages,
      { role: 'system', switchDivider: true, text: '已从 Antigravity 切换到 Codex（原会话已自动归档）', at: '2026-12-22T07:02:00Z' },
      { role: 'agent', text: '已切到 Codex 并接续刚才的设计进度。', at: '2026-12-22T07:02:05Z' },
    ],
  };
  current = next;
  archived = [{ ...origin, status: 'closed' }, ...archived];
  return next;
}

const managerStub = {
  list: async () => (current ? [current] : []),
  listArchived: async () => archived,
  listArchivedSummaries: async () => archived,
  switchPlatform: async (id, { platform } = {}) => doSwitch(id, platform),
  send: async (id, text) => {
    if (String(text).trim() === '切到 Codex') return doSwitch(id, 'codex-full');
    return current;
  },
  close: async id => ({ id, status: 'closed' }),
  dispose() {},
};

const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], agents: [], channels: [], timers: [], spending: {} }));
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'fixture', host: '127.0.0.1', root, rulesFile: path.join(root, 'rules.json'), projectRoots: [repo] }, managerStub);
const url = await listen(server);

let browser;
try {
  try { browser = await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { browser = await chromium.launch({ headless: true }); }

  // 1) 桌面：顶部按钮切换成功 → 跳新会话、历史保留、分隔条出现、确认卡消失
  {
    current = makeOrigin('sess-a1');
    archived = [];
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.goto(url);
    await page.evaluate(() => { document.querySelector('[data-view="sessions"]')?.click(); });
    await page.evaluate(() => { document.querySelector('.session-kind-tabs [data-kind="design"]')?.click(); });
    await page.evaluate(() => { document.querySelector('.session-select')?.click(); });
    await page.waitForFunction(() => Boolean(document.querySelector('[data-switch-card="quota"]')));

    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    assert.match(await page.locator('.switch-card').textContent(), /quota.*exhausted/i);
    await page.evaluate(() => { document.querySelector('.switch-card [data-action="switch-session-platform"]')?.click(); });
    await page.waitForFunction(() => document.querySelector('.session-card')?.dataset.session === 'next-sess-a1' && Boolean(document.querySelector('.switch-divider[data-switch-divider="1"]')));
    assert.match(await page.textContent('#notice'), /Switched to Codex/);
    const result = await page.evaluate(() => ({
      text: document.querySelector('.session-card')?.textContent || '',
      hasQuotaCard: Boolean(document.querySelector('[data-switch-card="quota"]')),
      dividerText: document.querySelector('.switch-divider')?.textContent || '',
      scrollWidth: document.documentElement.scrollWidth,
    }));
    assert.equal(result.hasQuotaCard, false, '切换后确认卡消失');
    assert.match(result.dividerText, /Antigravity.*Codex/s);
    assert.match(result.text, /Individual quota reached/, '切换前历史气泡保留');
    assert.match(result.text, /Codex/, '顶部平台更新为 Codex');
    assert.equal(switchCalls.at(-1).platform, 'codex-full');
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 2) 输入框纯切换指令：不在原会话排队，直接跳转到新会话
  {
    current = makeOrigin('sess-b1');
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    await page.goto(url);
    await page.evaluate(() => {
      document.querySelector('[data-view="sessions"]')?.click();
      document.querySelector('.session-kind-tabs [data-kind="design"]')?.click();
      document.querySelector('.session-select')?.click();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('form.session-message textarea[name="message"]')));
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    await page.evaluate(() => {
      const ta = document.querySelector('form.session-message textarea[name="message"]');
      ta.value = '切到 Codex';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      ta.closest('form').requestSubmit();
    });
    await page.waitForFunction(() => document.querySelector('.session-card')?.dataset.session === 'next-sess-b1' && Boolean(document.querySelector('.switch-divider')));
    assert.match(await page.locator('body').textContent(), /Switched to Codex.*original session.*archived/i);
    await context.close();
  }

  // 3) 切换失败：报错可见，原会话保留且无分隔条；手机 390px 下入口可见且无横向溢出
  {
    current = makeOrigin('sess-c1');
    failNext = true;
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const page = await context.newPage();
    await page.goto(url);
    await page.evaluate(() => {
      document.querySelector('[data-view="sessions"]')?.click();
      document.querySelector('.session-kind-tabs [data-kind="design"]')?.click();
      document.querySelector('.session-select')?.click();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('.switch-card [data-action="switch-session-platform"]')));
    const mobileLayout = await page.evaluate(() => ({
      btnText: document.querySelector('.session-card > .actions [data-action="switch-session-platform"]')?.textContent || '',
      scrollWidth: document.documentElement.scrollWidth,
    }));
    assert.match(mobileLayout.btnText, /切到 Codex 继续/);
    assert.ok(mobileLayout.scrollWidth <= 391, `手机窄屏不横向溢出（scrollWidth=${mobileLayout.scrollWidth}）`);

    await page.evaluate(() => { document.querySelector('.switch-card [data-action="switch-session-platform"]')?.click(); });
    await page.waitForFunction(() => (document.body.textContent || '').includes('原会话未关闭'));
    const after = await page.evaluate(() => ({
      stillThere: document.querySelector('.session-card')?.dataset.session,
      hasDivider: Boolean(document.querySelector('.switch-divider')),
    }));
    assert.equal(after.stillThere, 'sess-c1');
    assert.equal(after.hasDivider, false);
    await context.close();
  }

  {
    current = null;
    const archiveId = 'deadbeef-aaaa-bbbb-cccc-ddddeeee1234';
    archived = [{ id: archiveId, project: repo, agent: '用户 Agent', endStatus: 'closed', updatedAt: '2026-12-22T07:00:00Z' }];
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(url);
    await page.evaluate(() => document.querySelector('[data-view="sessions"]')?.click());
    await page.locator('#archived-toggle').click();
    await page.locator(`[data-archive="${archiveId}"] [data-action="view-archive"]`).click();
    await page.waitForFunction(() => document.querySelector('#session-workspace')?.textContent.includes('会话存档不存在或数据缺失'));
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    await page.waitForFunction(() => document.querySelector('#session-workspace')?.textContent.includes('Session archive is missing or incomplete'), null, { timeout: 5000 });
    assert.match(await page.locator('#session-workspace .run-card.archived').textContent(), /Failed to load transcript: Session archive is missing or incomplete/);
    assert.match(await page.locator(`.archived-entry[data-archive="${archiveId}"]`).textContent(), /用户 Agent.*0 transcript entries/);
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
    await page.waitForFunction(() => document.querySelector('#session-workspace')?.textContent.includes('会话存档不存在或数据缺失'));
    await context.close();
  }
  console.log('browser-session-switch: ok');
} finally {
  if (browser) await browser.close();
  await close(server);
  if (hub?.close) await hub.close(); else if (hub?.server) await close(hub.server);
  rmSync(root, { recursive: true, force: true });
}
