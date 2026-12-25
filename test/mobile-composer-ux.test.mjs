import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// composer-ux 节点：自适应轮询、乐观上屏、输入区结构（纯逻辑 + 源码结构断言）。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  pollIntervalMs, isResponding, optimisticMessage, settleMessage, computeAutogrow,
  POLL_BUSY_MS, POLL_IDLE_MS, RESPONDING_TTL_MS, COMPOSER_MAX_ROWS, AUTOGROW_MAX_ROWS,
} from '../mobile/src/features/composer-autogrow/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');

test('轮询：busy/turnStartedAt/本地响应态 1 秒，空闲 5 秒', () => {
  assert.equal(POLL_BUSY_MS, 1000); assert.equal(POLL_IDLE_MS, 5000);
  assert.equal(pollIntervalMs({ busy: true }), 1000);
  assert.equal(pollIntervalMs({ turnStartedAt: '2026-11-24T00:00:00Z' }), 1000);
  assert.equal(pollIntervalMs({ responding: true }), 1000);
  assert.equal(pollIntervalMs({}), 5000);
  assert.equal(pollIntervalMs({ busy: false, turnStartedAt: null }), 5000);
});

test('轮询：页面隐藏时不轮询（null）', () => {
  assert.equal(pollIntervalMs({ hidden: true, busy: true }), null);
  assert.equal(pollIntervalMs({ hidden: true }), null);
});

test('本地响应态：TTL 内有效，过期/无效失效', () => {
  assert.equal(isResponding(1000, 1000 + RESPONDING_TTL_MS - 1), true);
  assert.equal(isResponding(1000, 1000 + RESPONDING_TTL_MS), false);
  assert.equal(isResponding(0, 5), false);
  assert.equal(isResponding(undefined), false);
});

test('乐观上屏：发送中 → 成功/失败，按 localId 精确更新且不重复入账', () => {
  const m = optimisticMessage('你好', 'local-1');
  assert.deepEqual([m.role, m.text, m.sendState, m.localId], ['主人', '你好', 'sending', 'local-1']);
  const list = [{ role: '会话', text: 'x', at: '' }, m];
  const failed = settleMessage(list, 'local-1', 'failed');
  assert.equal(failed[1].sendState, 'failed'); assert.equal(failed.length, 2);
  const retried = settleMessage(failed, 'local-1', 'sending');
  assert.equal(retried.length, 2, '重发复用同一条，不新增');
  assert.equal(settleMessage(list, 'nope', 'sent'), list);
});

test('输入框上限约 4 行，且小于通用上限', () => {
  assert.equal(COMPOSER_MAX_ROWS, 4); assert.ok(COMPOSER_MAX_ROWS < AUTOGROW_MAX_ROWS);
  const r = computeAutogrow({ contentHeight: 9 * 24, lineHeight: 24, maxRows: COMPOSER_MAX_ROWS });
  assert.equal(r.rows, 4); assert.equal(r.height, 96); assert.equal(r.overflow, true);
});

test('页面接线：工具行独立、自适应轮询、乐观上屏、隐藏不轮询', () => {
  const js = read('mobile/app/www/pages/sessions.mjs');
  const css = read('mobile/app/www/pages/sessions.css');
  assert.match(js, /sessions-composer-tools/);
  assert.match(js, /sendMode, composerInput, attachmentList, composerTools/, '输入框 → 附件芯片 → 工具行（设计稿 ② D）');
  assert.doesNotMatch(js, /setInterval\(\(\) => \{\s*if \(state\.view === 'detail'/, '不再写死 5 秒 setInterval');
  assert.match(js, /buildComposerView/); assert.match(js, /visibilitychange/);
  assert.match(js, /optimisticMessage/); assert.match(js, /sessions-retry/);
  assert.match(js, /maxRows: 4/);
  assert.match(css, /\.sessions-composer-tools\s*\{[^}]*height:\s*2\.75rem/);
  assert.match(css, /\.sessions-composer\s*\{[^}]*flex-direction:\s*column/);
});

// ---- 设计偏差返工：会话视图模型（sessions/views.mjs）承载发送/流式/隐藏暂停 ----
import { buildComposerView, mergeLiveText } from '../mobile/src/features/sessions/index.mjs';

test('视图模型：发送后立即进入响应态，隐藏页暂停轮询', () => {
  const now = 100000;
  const sent = buildComposerView({ session: { busy: false }, respondingSince: now - 500, hidden: false, now });
  assert.equal(sent.responding, true);
  assert.equal(sent.pollMs, 1000);
  const idle = buildComposerView({ session: { busy: false }, respondingSince: 0, hidden: false, now });
  assert.equal(idle.responding, false);
  assert.equal(idle.pollMs, 5000);
  const hidden = buildComposerView({ session: { busy: true }, respondingSince: now, hidden: true, now });
  assert.equal(hidden.paused, true);
  assert.equal(hidden.pollMs, null);
});

test('视图模型：liveText 作为「正在输出…」流式气泡，空文本无气泡', () => {
  assert.equal(buildComposerView({ session: { busy: true, liveText: '' } }).stream, null);
  const view = buildComposerView({ session: { busy: true, liveText: '你好' } });
  assert.deepEqual(view.stream, { role: '会话', text: '你好', at: '', streaming: true });
  assert.equal(mergeLiveText(['你', '好']), '你好');
});

test('sessions.mjs 用视图模型：rAF 合帧渲染与 visibilitychange 接线', () => {
  const src = read('mobile/app/www/pages/sessions.mjs');
  assert.match(src, /buildComposerView/);
  assert.match(src, /requestAnimationFrame/);
  assert.match(src, /visibilitychange/);
});

// 空输入回车守卫（2026-12-02 主人真机反馈）：点推送深链进会话时，Android IME 在输入连接
// 关闭/焦点恢复时会补发合成 Enter keydown，撞上「Enter 即发送」处理器、空文本走到
// sendComposer 的「请先输入消息内容」错误横幅。发送按钮在空输入时本就 disabled（canSend 口径），
// 键盘路径必须与按钮同口径：空输入回车 = 静默无操作，不得弹错误横幅。
test('接线：会话输入框 Enter 处理器空输入守卫——与发送按钮同用 canSend 口径，空输入不触发 sendComposer', () => {
  const js = read('mobile/app/www/pages/sessions.mjs');
  const handler = js.match(/composerInput\.addEventListener\('keydown',[\s\S]{0,600}?\n  \}\);/);
  assert.ok(handler, '未找到 composer keydown 处理器');
  const body = handler[0];
  const guardIdx = body.search(/canSend\(composerInput\.value\)|!composerInput\.value\.trim\(\)/);
  const sendIdx = body.indexOf('sendComposer(false)');
  assert.ok(sendIdx > -1, '处理器应保留 Enter 发送路径');
  assert.ok(guardIdx > -1, 'Enter 处理器缺空输入守卫（canSend/trim 判空）——合成 Enter 会误弹「请先输入消息内容」');
  assert.ok(guardIdx < sendIdx, '空输入守卫必须先于 sendComposer(false)');
  assert.match(body, /return/, '空输入守卫必须是早退（静默无操作），不得落到错误横幅');
});

// ---- session-composer（设计稿 ②，App 与网页同一套）：真实页面验收 ----
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

async function openAppSession(t, record, sessionsImpl = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-composer-'));
  const rulesFile = path.join(root, 'rules.json'); writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const calls = [];
  const sync = () => { record.queued = record.queue; record.queuedCount = record.queue.length; };
  const sessions = {
    async list() { return [structuredClone(record)]; },
    async listArchived() { return []; },
    async send(id, text, opts) { calls.push(['send', text, opts]); return record; },
    async steerQueued(id, itemId) { calls.push(['steerQueued', itemId]); record.queue = record.queue.filter(item => item.id !== itemId); sync(); return record; },
    ...sessionsImpl(calls, sync),
  };
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [] }, sessions);
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 402, height: 874 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { let stored = null; window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } }; window.AutoloopBiometric = { async verify() { return true; } }; });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.locator('#unlock').click();
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-item').click();
  await page.locator('.sessions-composer-input').waitFor({ state: 'visible' });
  return { page, calls, errors };
}

const baseRecord = over => ({
  id: 's1', sessionId: 's1', kind: 'normal', title: '对话框验收', project: '/work/p', status: 'idle', statusText: '待命', agent: 'Codex', model: 'GPT', prompt: 'x',
  messages: [{ role: 'agent', text: '好的，我先读代码。', at: '2026-12-03T00:00:00Z' }], queue: [], queued: [], queuedCount: 0, liveText: '', busy: false,
  createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z', ...over,
});

test('App 浏览器：一次多选 5 个附件全部显示不截断，超 5MB 只提示该文件（attach-multi / file-too-large）', { skip: browserSkip }, async t => {
  const { page, calls, errors } = await openAppSession(t, baseRecord(), () => ({}));
  assert.equal(await page.locator('.sessions-attach-btn').getAttribute('aria-label'), '添加附件');
  const files = [1, 2, 3, 4, 5].map(i => ({ name: `附件${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from([i, i, i]) }));
  await page.locator('.sessions-attachment-input').setInputFiles(files);
  await page.waitForFunction(() => document.querySelectorAll('.sessions-attachment-chip').length === 5);
  const layout = await page.evaluate(() => {
    const box = document.querySelector('.sessions-attachments').getBoundingClientRect();
    return [...document.querySelectorAll('.sessions-attachment-chip')].map(chip => {
      const r = chip.getBoundingClientRect(); const label = chip.querySelector('span');
      return { inside: r.left >= box.left - 1 && r.right <= box.right + 1 && r.right <= innerWidth, full: label.scrollWidth <= label.clientWidth + 1, visible: r.width > 0 && r.height > 0 };
    });
  });
  assert.equal(layout.length, 5, '5 个附件都在（无数量上限）');
  assert.ok(layout.every(item => item.inside && item.full && item.visible), `5 个附件芯片都完整可见、不被截断：${JSON.stringify(layout)}`);
  // 超限：单个 >5MB 只提示该文件，已选附件不受影响
  await page.locator('.sessions-attachment-input').setInputFiles([{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 1) }, { name: '附件6.jpg', mimeType: 'image/jpeg', buffer: Buffer.from([6]) }]);
  await page.waitForFunction(() => document.querySelectorAll('.sessions-attachment-chip').length === 6);
  const banner = await page.evaluate(() => { const node = document.querySelector('.sessions-banner'); return { text: node.textContent, color: getComputedStyle(node).color }; });
  assert.match(banner.text, /photo\.jpg 超过 5MB，未添加；其他附件不受影响/);
  const [r, g, b] = banner.color.match(/\d+/g).map(Number);
  assert.ok(r > 120 && r > g + 40 && r > b + 40, `超限提示必须是红色（实测 rgb(${r}, ${g}, ${b})）`);
  await page.locator('.sessions-composer-input').fill('看这些图');
  await page.locator('.sessions-send').click();
  await page.waitForFunction(() => document.querySelectorAll('.sessions-attachment-chip').length === 0);
  assert.equal(calls.at(-1)[2].attachments.length, 6, '6 个附件全部随消息上送');
  assert.deepEqual(errors, []);
});

test('App 浏览器：运行中状态行只剩一行小字，打断两用，队列为空时立即引导禁用并提示', { skip: browserSkip }, async t => {
  const record = baseRecord({ status: 'running', statusText: '运行中', busy: true, turnStartedAt: new Date(Date.now() - 42000).toISOString(), activity: '正在调用工具：Read' });
  const { page, calls, errors } = await openAppSession(t, record, () => ({}));
  await page.locator('.sessions-steer-btn').waitFor({ state: 'visible' });
  // 状态行：一行小字，无胶囊、无圆点、看不到「正在运行」
  const line = await page.evaluate(() => {
    const row = document.querySelector('.sessions-run-status');
    const r = row.getBoundingClientRect();
    // 可见文字：排除只给读屏的 1px 裁剪节点
    const visible = [...row.children].filter(child => !child.hidden && child.getBoundingClientRect().width > 1).map(child => child.textContent).join(' ');
    return { text: visible, height: r.height, lineHeight: parseFloat(getComputedStyle(row).fontSize) * 2.2, pills: row.querySelectorAll('.status-pill, .working-dot').length, radius: getComputedStyle(row).borderRadius };
  });
  assert.match(line.text, /正在调用工具：Read/);
  assert.match(line.text, /已运行 00:4\d/);
  assert.doesNotMatch(line.text, /正在运行/, '可见文字不出现「正在运行」');
  assert.equal(line.pills, 0, '无胶囊、无圆点');
  assert.ok(line.height <= line.lineHeight, `只占一行（${line.height}px）`);
  // 发送键变「排队」
  assert.equal(await page.locator('.sessions-send').getAttribute('aria-label'), '排队');
  // 队列为空：立即引导禁用 + 提示
  await page.locator('.sessions-queue-toggle').click();
  const steerFirst = page.locator('.sessions-queue-steer-first');
  assert.equal(await steerFirst.isDisabled(), true, '队列为空时立即引导不可用');
  assert.match(await page.locator('.sessions-queue-panel').innerText(), /队列里没有消息，无需引导/);
  // 打断（输入为空）= 纯停止：不上屏
  const before = await page.locator('.sessions-message').count();
  await page.locator('.sessions-steer-btn').click();
  await page.waitForFunction(() => /已停止当前轮/.test(document.querySelector('.sessions-composer-note')?.textContent || ''));
  assert.deepEqual(calls.at(-1), ['send', '', { interrupt: true }]);
  assert.equal(await page.locator('.sessions-message').count(), before, '纯停止不上屏气泡');
  // 打断（有内容）= 停止并立即发送，消息立刻上屏
  await page.locator('.sessions-composer-input').fill('换个思路');
  await page.locator('.sessions-steer-btn').click();
  await page.waitForFunction(() => document.querySelector('.sessions-composer-input').value === '');
  assert.deepEqual(calls.at(-1), ['send', '换个思路', { interrupt: true, ownerMessage: true }]);
  assert.match(await page.locator('.sessions-message-window').innerText(), /换个思路/);
  assert.deepEqual(errors, []);
});

test('App 浏览器：打断失败显示红色提示并保留输入，不静默失败', { skip: browserSkip }, async t => {
  const record = baseRecord({ status: 'running', statusText: '运行中', busy: true, turnStartedAt: new Date().toISOString() });
  const { page, errors } = await openAppSession(t, record, () => ({ async send() { const error = new Error('会话初始化中，请稍候再试'); error.status = 409; throw error; } }));
  await page.locator('.sessions-steer-btn').waitFor({ state: 'visible' });
  await page.locator('.sessions-steer-btn').click();
  await page.locator('.sessions-banner').waitFor({ state: 'visible' });
  assert.match(await page.locator('.sessions-banner').innerText(), /停止失败/);
  await page.locator('.sessions-composer-input').fill('换个思路');
  await page.locator('.sessions-steer-btn').click();
  await page.waitForFunction(() => /发送失败/.test(document.querySelector('.sessions-banner')?.textContent || ''));
  assert.match(await page.locator('.sessions-message-window').innerText(), /换个思路/, '失败的消息保留原文（可重试）');
  assert.equal(await page.locator('.sessions-retry').filter({ hasText: '重试' }).count() >= 1, true);
  assert.deepEqual(errors, []);
});
