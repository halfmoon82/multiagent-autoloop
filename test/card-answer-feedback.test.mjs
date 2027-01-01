import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// card-answer-feedback 节点回归（#931 / #936）：
// 覆盖三端（网页 / Mac / 手机）点卡即时「已提交，等会话接手」、decided 未 closed 显示「已回答：<选项>」并即时扣减待作答角标、
// closed 收起、失败回滚保留原因、重复提交提示「这张卡已经回答过了」、成功刷新或手动关闭清除顶部旧报错、
// 控制面规则下卡片项目字段解析真实业务项目（不误取安装目录），以及冻结设计基线 verifier 核验。
import test, { after } from 'node:test';

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { loadDesignManifest } from '../src/design-baseline.mjs';
import { validateDesignEvidence } from '../src/design-verify.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

process.env.HUB_SNAPSHOT_ENABLED = '0'; // 本文件验证 30s 快照上线前的实时读取路径；快照路径见 test/hub-snapshot.test.mjs

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const makeTmp = prefix => realpathSync.native(mkdtempSync(path.join(tmpdir(), prefix)));
const writeHeaders = { 'x-console-request': '1', 'content-type': 'application/json' };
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

test('服务端 /api/state 与 /api/mobile/api/state：控制面规则卡片解析真实业务项目，不误取控制台安装目录；重复回答幂等不覆盖原答案', async t => {
  const base = makeTmp('card-feedback-srv-');
  const root = path.join(base, 'autoloop-home');
  mkdirSync(root, { recursive: true });
  const projectsDir = path.join(base, 'projects');
  const fdeRepo = path.join(projectsDir, 'FDE');
  const installDir = path.join(base, 'releases', 'nomoto-install');
  mkdirSync(path.join(fdeRepo, '.git'), { recursive: true });
  mkdirSync(installDir, { recursive: true });
  writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'multiagent-autoloop' }));

  const runDir = path.join(root, 'worker', 'runs', '501-1');
  mkdirSync(runDir, { recursive: true });
  writeFileSync(path.join(runDir, 'context.json'), JSON.stringify({
    events: [{ id: 'ev-1', type: 'scheduling.message', detail: JSON.stringify({ project: fdeRepo }) }],
  }));

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { sched: { name: '调度器', use: 'acp', access: 'edit' } },
    rules: [
      {
        name: '调度会话执行',
        when: { source: 'local', types: ['scheduling.message'] },
        to: 'sched',
        cwd: installDir,
        prompt: '控制面规则',
      },
    ],
  }));

  const cards = [
    {
      id: 301,
      state: 'open',
      title: '正式版现在发布，还是先完成验收？',
      text: '本机安装已完成。',
      options: ['先完成验收', '现在发布'],
      rule: '调度会话执行',
      lane: 'scheduling:sess-fde',
      createdAt: '2026-12-12T08:00:00Z',
    },
    {
      id: 302,
      state: 'open',
      title: '通过源 run 事件归属项目',
      text: '无会话记录但有 run context。',
      options: ['继续', '暂停'],
      rule: '调度会话执行',
      run_id: 501,
      createdAt: '2026-12-12T08:01:00Z',
    },
  ];
  const answerCalls = [];
  const wakeCalls = [];

  const hub = await fakeHub((req, res, body) => {
    if (req.url.startsWith('/v1/state')) return json(res, { cards, runs: [], lines: [] });
    const m = /^\/v1\/cards\/(\d+)\/answer$/.exec(req.url);
    if (m) {
      const id = Number(m[1]);
      const payload = JSON.parse(body || '{}');
      answerCalls.push({ id, payload });
      const target = cards.find(c => c.id === id);
      if (target) {
        target.state = 'decided';
        target.choice = payload.choice;
        target.answer = target.options?.[payload.choice] ?? payload.text ?? '';
      }
      return json(res, { changed: true, id, state: 'decided' });
    }
    return json(res, { ok: true });
  });

  const sessionsStub = {
    async list() {
      return [{ id: 'sess-fde', kind: 'scheduling', project: fdeRepo, hubSubject: 'scheduling:sess-fde', status: 'idle', messages: [] }];
    },
    async listArchived() { return []; },
    async notifyCardAnswered(payload) {
      wakeCalls.push(payload);
      return { id: 'sess-fde' };
    },
  };
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'secret',
    host: '127.0.0.1',
    root,
    rulesFile,
    projectRoots: [projectsDir],
    deviceAuth,
    sessionPlugins: false,
  }, sessionsStub);
  const url = await listen(server);
  t.after(async () => {
    server.closeAllConnections?.();
    hub.server.closeAllConnections?.();
    await close(server);
    await close(hub.server);
    rmSync(base, { recursive: true, force: true });
  });

  const stateRes = await fetch(`${url}/api/state`);
  assert.equal(stateRes.status, 200);
  const stateJson = await stateRes.json();
  const card301 = stateJson.cards.find(c => c.id === 301);
  const card302 = stateJson.cards.find(c => c.id === 302);
  assert.equal(card301.project, fdeRepo, '按会话 lane 还原真实项目 FDE，绝不落回安装目录');
  assert.equal(card302.project, fdeRepo, '按源 run 触发事件还原真实项目 FDE');

  const bound = deviceAuth.bindDevice({ token: deviceAuth.createBinding().token, name: 'Mac', platform: 'macOS' });
  const mobileStateRes = await fetch(`${url}/api/mobile/api/state`, {
    headers: { 'x-device-token': bound.deviceToken, 'x-forwarded-proto': 'https' },
  });
  assert.equal(mobileStateRes.status, 200);
  const mobileState = await mobileStateRes.json();
  assert.equal(mobileState.cards.find(c => c.id === 301).project, fdeRepo, 'Mac/手机端接口同样拿到真实项目');

  const firstAns = await fetch(`${url}/api/cards/301/answer`, {
    method: 'POST',
    headers: { ...writeHeaders, origin: new URL(url).origin },
    body: JSON.stringify({ choice: 0 }),
  });
  assert.equal(firstAns.status, 200);
  assert.equal(answerCalls.length, 1);
  assert.equal(wakeCalls.length, 1);

  const dupAns = await fetch(`${url}/api/cards/301/answer`, {
    method: 'POST',
    headers: { ...writeHeaders, origin: new URL(url).origin },
    body: JSON.stringify({ choice: 1 }),
  });
  assert.equal(dupAns.status, 200);
  const dupBody = await dupAns.json();
  assert.equal(dupBody.alreadyAnswered, true);
  assert.equal(dupBody.message, '这张卡已经回答过了');
  assert.equal(answerCalls.length, 1, '重复提交不得覆盖已定答案');
  assert.equal(wakeCalls.length, 1, '重复提交不得二次唤醒调度会话');
  assert.equal(cards[0].choice, 0, '原答案保持「先完成验收」');

  const mobileDupAns = await fetch(`${url}/api/mobile/cards/301/answer`, {
    method: 'POST',
    headers: { ...writeHeaders, 'x-device-token': bound.deviceToken, 'x-forwarded-proto': 'https', origin: new URL(url).origin },
    body: JSON.stringify({ choice: 1 }),
  });
  assert.equal(mobileDupAns.status, 200);
  const mobileDupBody = await mobileDupAns.json();
  assert.equal(mobileDupBody.idempotent, true);
  assert.equal(mobileDupBody.alreadyAnswered, true);
  assert.equal(mobileDupBody.message, '这张卡已经回答过了');
  assert.equal(answerCalls.length, 1, 'Mac/手机端重复提交同样不得覆盖已定答案');
});

test('网页/Mac 浏览器：点击即显「已提交，等会话接手」、确认后「已回答：<选项>」并扣减角标、重复点击提示、失败回滚、旧报错关闭与刷新清除', { skip: browserSkip }, async t => {
  const root = makeTmp('card-feedback-web-');
  const projectsDir = path.join(root, 'projects');
  const fdeRepo = path.join(projectsDir, 'FDE');
  mkdirSync(path.join(fdeRepo, '.git'), { recursive: true });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { sched: { name: '调度器', use: 'acp', access: 'edit' } },
    rules: [{ name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'sched', cwd: root, prompt: '控制面' }],
  }));

  const cards = [
    {
      id: 401,
      state: 'open',
      title: '正式版现在发布，还是先完成验收？',
      text: '本机安装已完成，真实业务连接还没有完成验收。',
      options: ['先完成验收', '现在发布'],
      rule: '调度会话执行',
      lane: 'scheduling:sess-fde',
      createdAt: '2026-12-12T08:00:00Z',
    },
    {
      id: 402,
      state: 'open',
      title: '失败回滚验证卡',
      text: '模拟断连回滚。',
      options: ['重试项A', '重试项B'],
      project: fdeRepo,
      createdAt: '2026-12-12T08:02:00Z',
    },
  ];

  let release401 = null;
  let fail402 = true;
  const hub = await fakeHub(async (req, res, body) => {
    if (req.url.startsWith('/v1/state')) return json(res, { cards, runs: [], lines: [] });
    if (req.url === '/v1/cards/401/answer') {
      await new Promise(resolve => { release401 = resolve; });
      const payload = JSON.parse(body || '{}');
      cards[0].state = 'decided';
      cards[0].choice = payload.choice;
      cards[0].answer = cards[0].options[payload.choice];
      return json(res, { changed: true, id: 401, state: 'decided' });
    }
    if (req.url === '/v1/cards/402/answer') {
      if (fail402) return json(res, { error: '连接中断，请重试' }, 502);
      const payload = JSON.parse(body || '{}');
      cards[1].state = 'decided';
      cards[1].choice = payload.choice;
      return json(res, { changed: true, id: 402, state: 'decided' });
    }
    return json(res, { ok: true });
  });

  const sessionsStub = {
    async list() { return [{ id: 'sess-fde', kind: 'scheduling', project: fdeRepo, hubSubject: 'scheduling:sess-fde', status: 'idle', messages: [] }]; },
    async listArchived() { return []; },
    async notifyCardAnswered() { return { id: 'sess-fde' }; },
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, projectRoots: [projectsDir], sessionPlugins: false,
  }, sessionsStub);
  const url = await listen(server);
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  t.after(async () => {
    release401?.();
    await context.close().catch(() => {});
    server.closeAllConnections?.();
    hub.server.closeAllConnections?.();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
  await page.goto(url);
  await page.locator('.nav-item[data-view="cards"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#cards-list .decision-card').length === 2);

  // 初始待作答角标 = 2，项目名为真实项目 FDE
  const initSnap = await page.evaluate(() => ({
    badge: document.getElementById('card-count')?.textContent,
    cardText: document.querySelector('#cards-list .decision-card[data-card="401"]')?.textContent || '',
  }));
  assert.equal(initSnap.badge, '2');
  assert.match(initSnap.cardText, /项目 · FDE/);

  // 1. 点击选项立即显示「已提交，等会话接手」（无需等服务端返回）
  await page.evaluate(() => {
    document.querySelector('#cards-list .decision-card[data-card="401"] button[data-action="answer-choice"][data-id="401:0"]').click();
  });
  await page.waitForFunction(() => document.querySelector('#cards-list .decision-card[data-card="401"]')?.textContent?.includes('已提交，等会话接手'));

  // 在途重复点另一选项：提示「这张卡已经回答过了」，原选择不被覆盖
  await page.evaluate(() => {
    document.querySelector('#cards-list .decision-card[data-card="401"] button[data-action="answer-choice"][data-id="401:1"]').click();
  });
  await page.waitForFunction(() => document.getElementById('toast')?.textContent?.includes('这张卡已经回答过了'));

  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.evaluate(() => document.querySelector('#cards-list .decision-card[data-card="401"] button[data-action="answer-choice"][data-id="401:1"]').click());
  await page.waitForFunction(() => document.getElementById('toast')?.textContent?.includes('This card has already been answered'));
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // 2. 请求落定（decided 未 closed）：显示「已回答：先完成验收」，待作答角标立即从 2 扣减到 1
  await page.waitForFunction(() => true); // 确保 release401 已挂载
  for (let i = 0; i < 30 && !release401; i++) await new Promise(r => setTimeout(r, 20));
  release401();
  await page.waitForFunction(() => {
    const text = document.querySelector('#cards-list .decision-card[data-card="401"]')?.textContent || '';
    const count = document.getElementById('card-count')?.textContent;
    return text.includes('已回答：先完成验收') && count === '1';
  });

  // 已回答状态下再次点击：同样提示「这张卡已经回答过了」
  await page.evaluate(() => {
    const btn = document.querySelector('#cards-list .decision-card[data-card="401"] button[data-action="answer-choice"]');
    btn?.click();
  });
  await page.waitForFunction(() => document.getElementById('toast')?.textContent?.includes('这张卡已经回答过了'));

  // 3. 会话接手结案（closed）：卡片收起
  cards[0].state = 'closed';
  await page.evaluate(() => document.getElementById('refresh').click());
  await page.waitForFunction(() => !document.querySelector('#cards-list .decision-card[data-card="401"]'));

  // 4. 失败回滚带原因，顶部旧报错支持手动关闭与成功刷新清除
  await page.evaluate(() => {
    document.querySelector('#cards-list .decision-card[data-card="402"] button[data-action="answer-choice"][data-id="402:0"]').click();
  });
  await page.waitForFunction(() => {
    const notice = document.getElementById('notice');
    const card = document.querySelector('#cards-list .decision-card[data-card="402"]');
    return notice && !notice.hidden && notice.classList.contains('error') && card?.textContent?.includes('失败');
  });

  // 手动关闭顶部旧报错
  await page.evaluate(() => document.querySelector('#notice [data-action="dismiss-notice"]')?.click());
  await page.waitForFunction(() => document.getElementById('notice')?.hidden === true);

  // 再次触发一次报错后，点顶栏「刷新」成功即可清除旧报错
  await page.evaluate(() => {
    document.querySelector('#cards-list .decision-card[data-card="402"] button[data-action="answer-choice"][data-id="402:0"]').click();
  });
  await page.waitForFunction(() => document.getElementById('notice')?.hidden === false);
  await page.evaluate(() => document.getElementById('refresh').click());
  await page.waitForFunction(() => document.getElementById('notice')?.hidden === true);

  // 恢复网络后可正常重试成功
  fail402 = false;
  await page.evaluate(() => {
    document.querySelector('#cards-list .decision-card[data-card="402"] button[data-action="answer-choice"][data-id="402:1"]').click();
  });
  await page.waitForFunction(() => {
    const card = document.querySelector('#cards-list .decision-card[data-card="402"]');
    const badge = document.getElementById('card-count');
    return card?.textContent?.includes('已回答：重试项B') && badge?.hidden === true;
  });
  assert.deepEqual(pageErrors, []);
});

test('手机端浏览器：提交即显「已提交，等会话接手」、decided 扣减角标并显示「已回答：<选项>」、closed 收起、重复提示与报错手动关闭', { skip: browserSkip }, async t => {
  const root = makeTmp('card-feedback-mobile-');
  const projectsDir = path.join(root, 'projects');
  const fdeRepo = path.join(projectsDir, 'FDE');
  mkdirSync(path.join(fdeRepo, '.git'), { recursive: true });
  const cards = [
    {
      id: 501,
      state: 'open',
      title: '手机端发布确认',
      text: '先完成验收还是现在发布？',
      options: ['先完成验收', '现在发布'],
      project: fdeRepo,
      createdAt: '2026-12-12T08:10:00Z',
    },
    {
      id: 502,
      state: 'open',
      title: '跨端已回答防覆盖卡',
      text: '另一端已答后本端迟到点击。',
      options: ['先完成验收', '现在发布'],
      project: fdeRepo,
      createdAt: '2026-12-12T08:11:00Z',
    },
  ];
  let release501 = null;
  let failState = false;
  const hub = await fakeHub(async (req, res, body) => {
    if (req.url.startsWith('/v1/state')) {
      if (failState) return json(res, { error: '上游状态暂不可用' }, 502);
      return json(res, { cards, runs: [], lines: [], spending: {} });
    }
    if (req.url === '/v1/cards/501/answer') {
      await new Promise(resolve => { release501 = resolve; });
      const payload = JSON.parse(body || '{}');
      cards[0].state = 'decided';
      cards[0].choice = payload.choice;
      cards[0].answer = cards[0].options[payload.choice];
      return json(res, { changed: true, id: 501, state: 'decided' });
    }
    return json(res, { ok: true });
  });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, deviceAuth, projectRoots: [projectsDir], sessionPlugins: false,
  }, false);
  const url = await listen(server);
  const browser = await getBrowser();
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(async () => {
    release501?.();
    await context.close().catch(() => {});
    server.closeAllConnections?.();
    hub.server.closeAllConnections?.();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', err => pageErrors.push(err.message));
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
  await page.locator('[data-tab="todos"]').click();
  await page.waitForFunction(() => document.querySelector('[data-card-id="501"]')?.textContent?.includes('FDE'));

  // 点击选项 + 提交：在途即显「已提交，等会话接手」，且在途期间后台 tab 刷新不得擦除该反馈
  await page.evaluate(() => {
    const box = document.querySelector('[data-card-id="501"]');
    box.querySelector('[data-card-option="0"]').click();
    box.querySelector('[data-card-submit]').click();
  });
  await page.waitForFunction(() => document.querySelector('[data-card-id="501"]')?.textContent?.includes('已提交，等会话接手'));
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'timer' } }));
  });
  await page.waitForTimeout(150);
  await page.waitForFunction(() => document.querySelector('[data-card-id="501"]')?.textContent?.includes('已提交，等会话接手'));

  // 在途再次点另一选项提示「这张卡已经回答过了」
  await page.evaluate(() => {
    document.querySelector('[data-card-id="501"] [data-card-option="1"]')?.click();
  });
  await page.waitForFunction(() => document.getElementById('toast')?.textContent?.includes('这张卡已经回答过了'));

  for (let i = 0; i < 30 && !release501; i++) await new Promise(r => setTimeout(r, 20));
  release501();

  // decided 未 closed：开放卡从待办角标扣减（剩 502 共 1 张），decided 反馈卡显示「已回答：先完成验收」
  await page.waitForFunction(() => {
    const openEl = document.querySelector('[data-card-id="501"]');
    const decidedEl = document.querySelector('[data-decided-card="501"]');
    const badge = document.querySelector('[data-tab-badge="todos"]');
    return !openEl && decidedEl?.textContent?.includes('已回答：先完成验收') && badge?.textContent === '1';
  });

  // 另一端已将 502 回答为「先完成验收」，手机端在下次轮询前点「现在发布」提交：提示已回答且保留原答案「先完成验收」
  cards[1].state = 'decided';
  cards[1].choice = 0;
  cards[1].answer = '先完成验收';
  await page.evaluate(() => {
    const box = document.querySelector('[data-card-id="502"]');
    box.querySelector('[data-card-option="1"]').click();
    box.querySelector('[data-card-submit]').click();
  });
  await page.waitForFunction(() => {
    const toast = document.getElementById('toast')?.textContent || '';
    const decided502 = document.querySelector('[data-decided-card="502"]')?.textContent || '';
    const badge = document.querySelector('[data-tab-badge="todos"]');
    return toast.includes('这张卡已经回答过了') && decided502.includes('已回答：先完成验收') && badge?.hidden === true;
  });

  // closed 后收起
  cards[0].state = 'closed';
  cards[1].state = 'closed';
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'pull' } }));
  });
  await page.waitForFunction(() => !document.querySelector('[data-decided-card="501"]') && !document.querySelector('[data-decided-card="502"]'));

  // 触发读取报错条（即使附属 project-usage 晚归触发 core banner.clear 也不得吞掉报错）：支持手动点 × 关闭，或下次刷新成功自动清除
  await page.route('**/api/mobile/api/project-usage**', async route => {
    await new Promise(r => setTimeout(r, 60));
    await route.continue();
  });
  failState = true;
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'pull' } }));
  });
  await page.waitForTimeout(120);
  await page.waitForFunction(() => {
    const banner = document.querySelector('#page-todos .core-banner');
    return banner && !banner.hidden && Boolean(banner.querySelector('[data-dismiss-banner]'));
  });
  await page.evaluate(() => document.querySelector('#page-todos .core-banner [data-dismiss-banner]')?.click());
  await page.waitForFunction(() => document.querySelector('#page-todos .core-banner')?.hidden === true);

  // 再次报错后，下次成功刷新自动清除旧报错条
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'pull' } }));
  });
  await page.waitForTimeout(120);
  await page.waitForFunction(() => document.querySelector('#page-todos .core-banner')?.hidden === false);
  failState = false;
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('autoloop:tab-refresh', { detail: { tab: 'todos', source: 'pull' } }));
  });
  await page.waitForFunction(() => document.querySelector('#page-todos .core-banner')?.hidden === true);
  assert.deepEqual(pageErrors, []);
});

test('设计基线 885506c1… verifier 对 card-answer-feedback 源码与全状态维度校验通过', async t => {
  const planId = '2026-12-12-opt-chain-frozen-snapshot';
  const manifestPath = `docs/design/${planId}/design-manifest.json`;
  const designBaseline = loadDesignManifest({ projectRoot: REPO_ROOT, manifestPath });
  assert.equal(designBaseline.designDigest, '885506c1e7e8a26e8365e8664bfc0a9e1af792576699ad770458af90aca02aee');
  const { verify } = await import(pathToFileURL(path.join(REPO_ROOT, designBaseline.manifest.verifierPath)).href);
  const evidenceDir = makeTmp('card-feedback-evidence-');
  t.after(() => rmSync(evidenceDir, { recursive: true, force: true }));
  const contract = { surfaceIds: ['card-answer-feedback'] };
  const result = await verify({ worktree: REPO_ROOT, designBaseline, contract, evidenceDir });
  assert.equal(result.ok, true, JSON.stringify(result.checks.filter(c => !c.ok)));
  const validated = validateDesignEvidence({ evidence: result, designBaseline, contract, evidenceDir });
  assert.equal(validated.coverage.complete, true);
});
