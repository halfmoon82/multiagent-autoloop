import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// app-session-refresh-fix 节点回归：
// 1) 回前台刷新：visibilitychange / resume / pageshow 统一触发；在途闸挂死后可被接管，旧拍迟到收尾不放开新拍的闸；
// 2) 单请求短超时：挂起的 fetch（不响应 abort）也必须在 ≤ 超时内落定为网络失败；
// 3) 启动计时线：各阶段耗时有记录、地址脱敏、不含凭证；
// 4) 源码接线（静态口径）：会话页回前台强制拉取、定时器唯一、首屏三路并行；app 壳登记各启动阶段。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';
import {
  REQUEST_TIMEOUT_MS, FILE_REQUEST_TIMEOUT_MS, fetchWithTimeout, redactAddress, createStartupTimeline, createInflightGate,
  attachForegroundResume, createMobileClient, createTokenStore,
} from '../mobile/app/www/shell.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(REPO, rel), 'utf8');

function fakeTarget() {
  const handlers = new Map();
  return {
    visibilityState: 'visible', hidden: false,
    addEventListener(type, fn) { handlers.set(type, [...(handlers.get(type) || []), fn]); },
    removeEventListener(type, fn) { handlers.set(type, (handlers.get(type) || []).filter(item => item !== fn)); },
    fire(type) { for (const fn of handlers.get(type) || []) fn(); },
    count(type) { return (handlers.get(type) || []).length; },
  };
}

test('回前台：visibilitychange 可见 / resume / pageshow 都触发；隐藏态不触发；可解绑', () => {
  const doc = fakeTarget(); const win = fakeTarget();
  let n = 0; let t = 0;
  const off = attachForegroundResume({ win, doc, now: () => t, onForeground: () => { n += 1; } });
  doc.hidden = true; doc.visibilityState = 'hidden'; doc.fire('visibilitychange');
  assert.equal(n, 0, '切到后台不触发');
  doc.hidden = false; doc.visibilityState = 'visible'; doc.fire('visibilitychange');
  t += 2000; win.fire('resume');
  t += 2000; doc.fire('resume');
  t += 2000; win.fire('pageshow');
  assert.equal(n, 4);
  t += 2000;
  off();
  doc.fire('visibilitychange'); win.fire('resume'); win.fire('pageshow');
  assert.equal(n, 4, '解绑后不再触发');
  assert.equal(doc.count('visibilitychange') + win.count('resume') + win.count('pageshow'), 0);
});

test('在途闸：占用期间拒绝新拍；挂死超时后可接管；force 直接接管；旧拍迟到收尾不放开新拍的闸', () => {
  let t = 1000;
  const gate = createInflightGate({ staleMs: 5000, now: () => t });
  const a = gate.begin();
  assert.ok(a);
  assert.equal(gate.begin(), null, '上一拍未回，不发下一拍');
  t += 6000;
  const b = gate.begin();
  assert.ok(b, '挂死超过 staleMs 后允许接管');
  gate.end(a); // 旧拍迟到收尾
  assert.equal(gate.busy(), true, '旧拍收尾不得放开新拍的闸');
  assert.equal(gate.begin(), null);
  const c = gate.begin({ force: true });
  assert.ok(c, '回前台 force 直接接管');
  gate.end(c);
  assert.equal(gate.busy(), false);
});

test('单请求超时：挂起且不响应 abort 的 fetch 也在超时内落定为失败，signal 被中止', async () => {
  let seenSignal = null;
  const hang = (_url, init) => { seenSignal = init.signal; return new Promise(() => {}); };
  const started = Date.now();
  await assert.rejects(fetchWithTimeout(hang, 60)('https://x.test/'), /timeout/);
  assert.ok(Date.now() - started < 1000);
  assert.equal(seenSignal.aborted, true);
  assert.equal(REQUEST_TIMEOUT_MS <= 8000, true, '默认超时 ≤ 8s');
  const ok = await fetchWithTimeout(async () => ({ ok: true }), 60)('https://x.test/');
  assert.equal(ok.ok, true);
});

test('客户端：请求挂起超时后按网络失败处理并通知重连；计时线记录脱敏地址且不含凭证', async () => {
  const timeline = createStartupTimeline();
  let transport = 0;
  const tokenStore = createTokenStore(); await tokenStore.set('secret-device-token');
  const hang = () => new Promise(() => {});
  const slow = createMobileClient({ base: 'https://192.168.31.7:50761', tokenStore, fetchImpl: hang, timeoutMs: 50, timeline, onTransportError: () => { transport += 1; } });
  await assert.rejects(slow.api('state'), error => error.code === 'NETWORK');
  assert.equal(transport, 1);
  const fine = createMobileClient({ base: 'https://console.example.com', tokenStore, timeline,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ runs: [] }) }) });
  await fine.api('state');
  const entries = timeline.entries().filter(item => item.stage === 'request');
  assert.equal(entries.length, 2);
  assert.equal(entries[0].ok, false);
  assert.equal(entries[0].addr, '192.168.*.*');
  assert.equal(entries[1].ok, true);
  assert.equal(entries[1].addr, '*.example.com');
  assert.ok(entries.every(item => typeof item.ms === 'number'));
  assert.ok(!JSON.stringify(timeline.entries()).includes('secret-device-token'), '计时线不含凭证');
  assert.ok(!JSON.stringify(timeline.entries()).includes('50761'), '计时线不含端口/路径');
});

test('地址脱敏：IPv4 保留前两段、域名保留末两段、非法/IPv6 不泄露', () => {
  assert.equal(redactAddress('https://10.1.2.3:8443/mobile/api/state?x=1'), '10.1.*.*');
  assert.equal(redactAddress('https://a.b.tunnel.example.com/x'), '*.example.com');
  assert.equal(redactAddress('https://[::1]:1/'), 'ipv6');
  assert.equal(redactAddress('not a url'), 'addr');
});

test('启动计时线：mark/span 记录阶段、耗时与成败，条数有上限，sink 异常不影响启动', async () => {
  let t = 0; const seen = [];
  const tl = createStartupTimeline({ now: () => t, sink: e => { seen.push(e.stage); throw new Error('sink boom'); }, limit: 3 });
  t = 10; tl.mark('boot');
  await tl.span('storage-load', async () => { t = 40; });
  await assert.rejects(tl.span('connect-probe', async () => { t = 100; throw new Error('x'); }));
  t = 120; tl.mark('first-render');
  const list = tl.entries();
  // 审阅 P3-1：只留启动早期的前 limit 条，之后停止记录与打日志（持续轮询不刷屏）。
  assert.equal(list.length, 3, '达到上限后不再记录');
  assert.deepEqual(list.map(e => e.stage), ['boot', 'storage-load', 'connect-probe']);
  assert.equal(list[1].ms, 30); assert.equal(list[1].ok, true);
  assert.equal(list[2].ok, false);
  assert.equal(list[0].at, 10);
  assert.deepEqual(seen, ['boot', 'storage-load', 'connect-probe'], '超限后 sink 不再被调用');
  assert.equal(tl.full(), true);
});

test('审阅 P3-1：轮询期大量请求不会持续打计时日志', async () => {
  let logged = 0;
  const timeline = createStartupTimeline({ sink: () => { logged += 1; }, limit: 5 });
  const tokenStore = createTokenStore(); await tokenStore.set('t');
  const client = createMobileClient({ base: 'https://console.example.com', tokenStore, timeline,
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({}) }) });
  for (let i = 0; i < 50; i += 1) await client.api('state');
  assert.equal(logged, 5);
  assert.equal(timeline.entries().length, 5);
});

test('审阅 P3-2：一次回前台同时到达的 visibilitychange/resume/pageshow 合并为一次拉取', () => {
  const doc = fakeTarget(); const win = fakeTarget();
  let t = 0; let n = 0;
  attachForegroundResume({ win, doc, now: () => t, onForeground: () => { n += 1; } });
  doc.fire('visibilitychange'); win.fire('resume'); doc.fire('resume'); win.fire('pageshow');
  assert.equal(n, 1, '同一次回前台只拉一次');
  t += 5000;
  win.fire('resume');
  assert.equal(n, 2, '间隔足够的下一次回前台照常触发');
});

test('审阅 P3-3：产物文件读取不受 8s 短超时约束（大文件慢网不误报连不上）', async () => {
  const tokenStore = createTokenStore(); await tokenStore.set('t');
  const slowFile = () => new Promise(resolve => setTimeout(() => resolve({ ok: true, status: 200, json: async () => ({ content: 'big' }) }), 120));
  const client = createMobileClient({ base: 'https://console.example.com', tokenStore, fetchImpl: slowFile, timeoutMs: 50, fileTimeoutMs: 1000 });
  const file = await client.sessionArtifactFile('s1', 'a.txt');
  assert.equal(file.content, 'big');
  await assert.rejects(client.api('state'), error => error.code === 'NETWORK', '普通 API 仍走短超时');
  assert.ok(FILE_REQUEST_TIMEOUT_MS > REQUEST_TIMEOUT_MS);
});

test('源码接线：会话页回前台强制拉取且定时器唯一、首屏并行、读取带超时', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.match(src, /attachForegroundResume\(\{[\s\S]*?startDetailPolling\(\);\s*void refreshDetail\(\{ force: true \}\)/);
  assert.match(src, /function startDetailPolling\(\) \{\s*stopDetailPolling\(\);/, '重排前先停旧定时器');
  // 首屏三路同时发出；会话列表只等 reader.load，不等 projects/state（审阅 P3-4：挂死的旁路请求不再拖住列表）。
  assert.match(src, /const projectsP = ctx\.client\.api\('projects'\)/);
  assert.match(src, /const stateP = ctx\.client\.api\('state'\)/);
  const loadBody = src.slice(src.indexOf('async function load('), src.indexOf('reload = load;'));
  assert.ok(loadBody.indexOf('applyFilters();') < loadBody.indexOf('await projectsP'), '列表渲染须先于等待 projects');
  assert.ok(loadBody.indexOf('applyFilters();') < loadBody.indexOf('await stateP'), '列表渲染须先于等待 state');
  assert.match(src, /fetchImpl: fetchWithTimeout\(null\)/);
  assert.doesNotMatch(src, /let refreshing = false/, '裸布尔闸已换成可接管的在途闸');
});

test('源码接线：app 壳登记启动各阶段并暴露读取口', () => {
  const src = read('mobile/app/www/app.mjs');
  for (const stage of ['boot', 'unlock-verify', 'storage-load', 'token-read', 'connect-probe', 'first-render']) {
    assert.ok(src.includes(`'${stage}'`), `缺少阶段 ${stage}`);
  }
  assert.match(src, /window\.__autoloopStartup = /);
  assert.match(src, /createMobileClient\(\{[^}]*timeline: startup/);
});

// ---------------------------------------------------------------------------
// 浏览器 smoke（本机无安卓模拟器时的替代验收）：真实 App 页面 + 假 Hub，量化两条验收数字。
// ①冷启动：首屏的 projects 与 state 两路请求挂死（模拟不可达地址/挂起隧道），解锁后会话列表须 10 秒内可用
//   ——旧实现串行且无超时，会永远卡住；串行有超时也要 ≥16 秒。
// ②回前台：详情页有一拍挂死的在途请求时切后台，期间出现新回复；切回前台 3 秒内新回复自动显示
//   ——旧实现在途闸被挂死请求占住，只能退回列表重进。
const browserSkip = (() => {
  try {
    return existsSync(chromium.executablePath())
      ? false
      : 'npm test 阶段未安装 Playwright Chromium，跳过浏览器回归（安装浏览器后本地会真实执行）';
  } catch {
    return '无法探测 Playwright Chromium，跳过浏览器回归';
  }
})();

test('浏览器 smoke：首屏两路挂死时冷启动 10 秒内可用；回前台 3 秒内新回复自动显示；启动计时线有记录', { skip: browserSkip, timeout: 60000 }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'resume-refresh-'));
  const hub = await fakeHub((req, res) => json(res, { runs: [], cards: [], lines: [], spending: {} }));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const now = () => new Date().toISOString();
  const record = {
    id: 'sess-resume', kind: 'scheduling', project: '/work/x', cwd: root, title: '回前台会话',
    status: 'idle', prompt: '看一下进度', createdAt: now(), updatedAt: now(),
    messages: [{ role: 'user', text: '看一下进度', at: now() }, { role: 'agent', text: '第一条回复', at: now() }],
    queue: [],
  };
  const sessions = {
    async list() { return [{ ...record, messages: record.messages.map(m => ({ ...m })) }]; },
    async listArchived() { return []; },
  };
  const server = createConsoleServer({
    hubUrl: hub.url, ownerKey: 'k', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [root],
  }, sessions);
  const url = await listen(server);
  let browser;
  t.after(async () => {
    if (browser) await browser.close();
    await close(server); await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  });

  const qr = deviceAuth.createBinding();
  browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 402, height: 874 } });
  const pageErrors = [];
  page.on('pageerror', e => pageErrors.push(e.message));
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
    // 可控的前后台：测试改 __hidden 后派发 visibilitychange。
    window.__hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.__hidden });
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (window.__hidden ? 'hidden' : 'visible') });
  });
  // 挂死开关：命中的请求永不返回（不 continue/fulfill），由客户端超时兜底。
  const hang = { firstScreen: true, sessions: false, hungSessions: 0 };
  await page.route(/\/api\/mobile\/api\/(projects|state)(\?|$)/, route => { if (hang.firstScreen) return; return route.continue(); });
  await page.route(/\/api\/mobile\/api\/sessions(\?|$)/, route => {
    if (hang.sessions) { hang.hungSessions += 1; return; }
    return route.continue();
  });

  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, qr.qrPayload));
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));

  // ① 冷启动：解锁 → 进会话页 → 列表出现目标会话（首屏 projects/state 挂死）。
  const t0 = Date.now();
  await page.locator('#unlock').click();
  await page.locator('#app-main').waitFor({ state: 'visible' });
  await page.evaluate(() => document.querySelector('[data-tab="sessions"]')?.click());
  await page.waitForFunction(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-resume"]'), null, { timeout: 15000 });
  const coldMs = Date.now() - t0;
  hang.firstScreen = false;
  console.info(`[smoke] cold-start unlock→sessions usable: ${coldMs}ms`);
  assert.ok(coldMs < 10000, `冷启动解锁后会话列表须 10 秒内可用，实测 ${coldMs}ms`);
  // 审阅 P3-4：列表不再等挂死的 projects/state 超时，留足余量（原 8.2s 只剩 1.8s）。
  assert.ok(coldMs < 5000, `首屏旁路请求挂死不应拖住会话列表，实测 ${coldMs}ms`);

  const timeline = await page.evaluate(() => (typeof window.__autoloopStartup === 'function' ? window.__autoloopStartup() : null));
  assert.ok(Array.isArray(timeline) && timeline.length > 0, '启动计时线须可在页面读取');
  const stages = new Set(timeline.map(item => item.stage));
  for (const stage of ['boot', 'unlock-verify', 'connect-probe', 'request', 'first-render']) assert.ok(stages.has(stage), `计时线缺阶段 ${stage}：${[...stages].join(',')}`);
  assert.ok(!JSON.stringify(timeline).includes('127.0.0.1'), '计时线地址须脱敏');
  console.info(`[smoke] startup timeline: ${JSON.stringify(timeline.filter(e => e.stage !== 'request'))}`);

  // ② 回前台：打开详情 → 让下一拍刷新挂死 → 切后台 → 出新回复 → 切回前台。
  await page.evaluate(() => document.querySelector('#page-sessions .sessions-item[data-session-id="sess-resume"]')?.click());
  await page.waitForFunction(() => document.querySelector('#page-sessions')?.innerText?.includes('第一条回复'), null, { timeout: 8000 });
  hang.sessions = true;
  const hungDeadline = Date.now() + 12000;
  while (hang.hungSessions === 0 && Date.now() < hungDeadline) await new Promise(r => setTimeout(r, 100));
  assert.ok(hang.hungSessions > 0, '应已有一拍挂死的在途刷新（制造旧实现卡死的前提）');
  await page.evaluate(() => { window.__hidden = true; document.dispatchEvent(new Event('visibilitychange')); });
  record.messages.push({ role: 'agent', text: '切后台期间产生的新回复', at: now() });
  record.updatedAt = now();
  hang.sessions = false;
  const t1 = Date.now();
  await page.evaluate(() => { window.__hidden = false; document.dispatchEvent(new Event('visibilitychange')); });
  await page.waitForFunction(() => document.querySelector('#page-sessions')?.innerText?.includes('切后台期间产生的新回复'), null, { timeout: 6000 });
  const resumeMs = Date.now() - t1;
  console.info(`[smoke] resume foreground→new reply shown: ${resumeMs}ms`);
  assert.ok(resumeMs < 3000, `回前台 3 秒内新回复须自动显示，实测 ${resumeMs}ms`);
  const detailOpen = await page.evaluate(() => document.querySelector('#page-sessions')?.innerText?.includes('第一条回复'));
  assert.ok(detailOpen, '回前台后仍停留在会话详情，不需退回列表');
  assert.deepEqual(pageErrors, []);
});
