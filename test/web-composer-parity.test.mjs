import { fixtureProject } from './session-project-fixture.mjs';
// parity-composer（dual-composer）：网页附件上传 + 乐观上屏 + steer 口径守门。
// 施工单：docs/parity-audit-2026-12.md §5.2 n8 + §5.6 R1（网页路由必须透传 attachments）。
// 口径权威：App mobile/app/www/pages/sessions.mjs composer（数量不限/单个 5MB/合计 30MB/accept 列表一致）；
// 服务端校验（src/session-attachments.mjs）为唯一权威，网页不造第二套协议。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleServer } from '../src/server.mjs';
import { listen, close } from './helpers.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => readFileSync(path.join(ROOT, rel), 'utf8');
const writeHeaders = { 'content-type': 'application/json', 'x-console-request': '1' };
const APP_ACCEPT = "accept: 'image/*,text/*,.md,.json,.mjs,.js,.ts,.css,.html,.csv,.yaml,.yml,.xml,.log,.pdf'";

test('网页消息路由透传 attachments（D-03：前端发了不能被丢弃）', async () => {
  const sendCalls = [];
  const manager = {
    async send(id, text, options = {}) { sendCalls.push({ id, text, options }); return { id, status: 'idle', statusText: '待命', messages: [], queuedCount: 0 }; },
  };
  const root = mkdtempSync(path.join(tmpdir(), 'web-composer-root-'));
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'web-composer-projects-'));
  mkdirSync(path.join(projectRoot, 'demo', '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, projectRoots: [projectRoot], rulesFile }, manager);
  const url = await listen(server);
  try {
    const withAttachments = await fetch(`${url}/api/scheduling-sessions/s1/messages`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ text: '看这个截图', attachments: [{ name: 'a.png', type: 'image/png', size: 10, dataBase64: 'aGk=' }] }),
    });
    assert.equal(withAttachments.status, 200);
    assert.equal(sendCalls.length, 1);
    assert.deepEqual(sendCalls[0].options.attachments, [{ name: 'a.png', type: 'image/png', size: 10, dataBase64: 'aGk=' }]);
    assert.equal(sendCalls[0].options.interrupt, false, '默认发送不透传 interrupt:true（steer 口径守门）');

    const withoutAttachments = await fetch(`${url}/api/scheduling-sessions/s1/messages`, {
      method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '纯文本' }),
    });
    assert.equal(withoutAttachments.status, 200);
    assert.deepEqual(sendCalls[1].options.attachments, [], '未带附件时 attachments 必须是空数组，不得传 undefined 破坏 send 契约');

    const interrupt = await fetch(`${url}/api/scheduling-sessions/s1/messages`, {
      method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '', interrupt: true }),
    });
    assert.equal(interrupt.status, 200);
    assert.equal(sendCalls[2].options.interrupt, true, '显式打断才透传 interrupt:true');
  } finally { await close(server); }
});

test('网页消息路由放宽请求体上限到 20MB（与 App session-message 同口径），其余写路由仍 64KB', async () => {
  const sendCalls = [];
  const manager = {
    async send(id, text, options = {}) { sendCalls.push({ id, text, options }); return { id, status: 'idle', statusText: '待命', messages: [], queuedCount: 0 }; },
  };
  const root = mkdtempSync(path.join(tmpdir(), 'web-composer-root-'));
  const projectRoot = mkdtempSync(path.join(tmpdir(), 'web-composer-projects-'));
  mkdirSync(path.join(projectRoot, 'demo', '.git'), { recursive: true });
  const rulesFile = path.join(projectRoot, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, projectRoots: [projectRoot], rulesFile }, manager);
  const url = await listen(server);
  try {
    // ≥1MB 真实附件走网页路由：base64 膨胀后远超旧 64KB 上限，必须放行（普通截图几百 KB，一发就失败的 P1）。
    const bigBase64 = Buffer.alloc(1024 * 1024 + 1, 7).toString('base64');
    const big = await fetch(`${url}/api/scheduling-sessions/s1/messages`, {
      method: 'POST', headers: writeHeaders,
      body: JSON.stringify({ text: '大截图', attachments: [{ name: 'big.png', type: 'image/png', size: 1024 * 1024 + 1, dataBase64: bigBase64 }] }),
    });
    assert.equal(big.status, 200, '≥1MB 附件必须能通过网页消息路由（旧 64KB 上限会 413 拒掉普通截图）');
    assert.equal(sendCalls.length, 1);
    assert.equal(sendCalls[0].options.attachments[0].dataBase64.length, bigBase64.length, '附件必须原样透传，不得截断');

    // 其余写路由仍保持 64KB 上限，放宽不外溢。
    // 新建会话（POST /api/scheduling-sessions）也可随首轮带附件，已同口径放宽；这里用关闭会话路由验证放宽不外溢。
    const otherRoute = await fetch(`${url}/api/scheduling-sessions/s1/close`, {
      method: 'POST', headers: writeHeaders, body: JSON.stringify({ project: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(otherRoute.status, 413, '非消息写路由仍必须拒绝超过 64KB 的请求体');
  } finally { await close(server); }
});

test('网页附件口径与 App 一致：accept 列表、数量不限、单个 5MB 只跳过超限文件（session-composer）', () => {
  const app = read('mobile/app/www/pages/sessions.mjs');
  const views = read('public/views.mjs');
  const appAccept = app.match(/accept: '([^']+)'/);
  const webAccept = views.match(/SESSION_ATTACHMENT_ACCEPT = '([^']+)'/);
  assert.ok(appAccept, 'App composer 必须保留 accept 列表');
  assert.ok(webAccept, '网页 composer 必须声明与 App 相同的 accept 列表');
  assert.equal(webAccept[1], appAccept[1], '网页 accept 列表必须逐字等于 App（口径一致）');
  // 设计稿 ② D/F：一次多选、数量不设上限；单个 >5MB 只提示该文件，其余照常添加（两端同口径）
  const appJs = read('public/app.mjs');
  for (const [name, src] of [['网页', appJs], ['App', app]]) {
    assert.doesNotMatch(src, /最多添加 \d+ 个附件/, `${name}客户端不得再限制附件数量`);
    assert.match(src, /5 \* 1024 \* 1024/, `${name}客户端必须预检单个附件 5MB`);
    assert.match(src, /超过 5MB，未添加；其他附件不受影响/, `${name}超限只提示该文件，不中断其余附件`);
    assert.match(src, /readAsDataURL/, `${name}附件读取同协议（dataURL → dataBase64）`);
    assert.match(src, /total \+ file\.size > 30 \* 1024 \* 1024/, `${name}客户端合计预检与服务端 30MB 同口径`);
    assert.match(src, /加入后附件合计超过 30MB，未添加；其他附件不受影响/, `${name}合计越界只提示该文件`);
  }
  const server = read('src/session-attachments.mjs');
  assert.match(server, /MAX_ATTACHMENT_TOTAL_BYTES = 30 \* 1024 \* 1024/, '客户端合计预检必须与服务端上限一致');
  assert.doesNotMatch(server, /附件最多/, '服务端不得再限制附件数量');
});

test('设计标记：两端实现处都写 design:composer-* 五个标记（verifier 口径）', () => {
  const ids = ['composer-attach-multi', 'composer-interrupt', 'composer-steer-now', 'composer-status-line', 'composer-queue-edit-stable'];
  for (const rel of ['public/app.mjs', 'mobile/app/www/pages/sessions.mjs']) {
    const src = read(rel);
    for (const id of ids) assert.ok(src.includes(`design:${id}`), `${rel} 缺少 design:${id}`);
  }
});

test('网页乐观上屏：点发送立即清空输入、插入「发送中」气泡，不等回包（D-04）', () => {
  const appJs = read('public/app.mjs');
  const views = read('public/views.mjs');
  // 提交路径：乐观上屏结构存在（outbox + pending 气泡 + 立即清空）
  assert.match(appJs, /sendOutbox\.set\(/, '发送必须登记本地 outbox（失败重试复用同一 localId）');
  assert.match(appJs, /state\.pendingMessages/, '乐观气泡必须进 state（跨 2s 后台刷新存活）');
  assert.match(appJs, /sendState: 'sending'/, '乐观气泡初始为「发送中」');
  assert.match(appJs, /sendState = 'failed'/, '失败必须回滚为 failed 气泡');
  assert.match(appJs, /retry-send/, '失败气泡必须提供重试入口');
  // 失败重试复用同一 localId，不重复入账
  const deliver = appJs.match(/async function deliverSessionMessage[\s\S]*?\n\}/);
  assert.ok(deliver, '必须有 deliverSessionMessage 投递函数');
  assert.match(deliver[0], /sendOutbox\.get\(localId\)/, '重试必须复用 outbox 里同一条原文与附件');
  assert.doesNotMatch(deliver[0], /localId: |localId = `local-\$\{/, '投递不得生成新 localId（重复入账）');
  // views：pending 气泡渲染 + 失败态文案
  assert.match(views, /pendingMessageBubble|sendState === 'failed'/, 'views 必须渲染乐观/失败气泡');
  assert.match(views, /发送失败/, '失败气泡必须可见标注「发送失败」');
  assert.match(views, /重试/, '失败气泡必须带「重试」按钮');
});

test('网页空输入回车/点击静默无操作：不发请求、不弹错（D-05 empty-enter-noop）', () => {
  const appJs = read('public/app.mjs');
  const views = read('public/views.mjs');
  // 会话输入框不再用 required（原生校验气泡就是「弹错」）；非空校验交给静默早退 + 服务端
  const sessionInput = views.match(/input\.name = 'message';[^\n]*/);
  assert.ok(sessionInput, '未找到会话输入框');
  assert.doesNotMatch(sessionInput[0], /input\.required = true/, '会话输入框不得再用 required（空输入回车会弹浏览器原生气泡）');
  // keydown：session-message 空输入早退（在 requestSubmit 之前）
  const keydown = appJs.match(/document\.addEventListener\('keydown'[\s\S]*?\n\}\);/);
  assert.ok(keydown, '未找到 Enter 处理器');
  const body = keydown[0];
  const guardIdx = body.indexOf("form.dataset.action === 'session-message'");
  const submitIdx = body.indexOf('requestSubmit');
  assert.ok(guardIdx > -1, 'Enter 处理器缺 session-message 空输入守卫');
  assert.ok(submitIdx > guardIdx, '空输入守卫必须先于 requestSubmit');
  assert.match(body.slice(guardIdx, submitIdx), /return/, '空输入守卫必须早退（静默无操作）');
  // submit：空文本早退，不发请求
  const submit = appJs.match(/const chatForm = event\.target\.closest\('form\[data-action="session-message"\]'\);[\s\S]*?\n\}\);/);
  assert.ok(submit, '未找到 session-message submit 处理器');
  const guard = submit[0].match(/if \(!text\) return;/);
  assert.ok(guard, 'submit 处理器空文本必须早退，不得发起网络请求');
});

test('steer 口径守门：默认发送不得携带 interrupt:true，只有显式打断走 interrupt（D-06）', () => {
  const appJs = read('public/app.mjs');
  // 乐观发送的请求体：interrupt 只来自 outbox 条目里显式记下的打断意图，默认发送与其重试都不带
  const body = deliver(appJs);
  assert.ok(body);
  assert.match(body, /\.\.\.\(interrupt \? \{ interrupt: true \} : \{\}\)/, 'interrupt 只能由显式打断条目带上');
  assert.doesNotMatch(body.replace(/\.\.\.\(interrupt \? \{ interrupt: true \} : \{\}\)/, ''), /interrupt: true/, '除显式打断外不得出现 interrupt:true');
  assert.match(appJs, /function sendSessionMessage\(sessionId, text, \{ interrupt = false \} = \{\}\)/, '默认发送 interrupt=false');
  // 打断（设计稿 ② G/H）：输入为空 = 纯停止（空文本 + interrupt:true）；有内容 = 停止并立即发送
  const interruptAction = appJs.match(/action === 'interrupt-session'[\s\S]{0,1200}?\n    \}/);
  assert.ok(interruptAction, '打断动作必须保留');
  assert.match(interruptAction[0], /text: '', interrupt: true/, '空输入打断必须是纯停止');
  assert.match(interruptAction[0], /sendSessionMessage\(id, text, \{ interrupt: true \}\)/, '有内容打断必须停止并发送');
  assert.doesNotMatch(interruptAction[0], /confirm\(/, '打断与 App 一致，不再弹确认框');
});

test('网页附件 UI：可选文件、待发清单可移除、随消息上送、失败保留原文（D-03/D-04）', () => {
  const views = read('public/views.mjs');
  const appJs = read('public/app.mjs');
  // views：文件入口 + 待发清单容器
  assert.match(views, /type = 'file'/, '会话卡必须有文件选择入口');
  assert.match(views, /multiple = true|multiple/, '必须支持多选（与 App 一致）');
  assert.match(views, /session-attachments/, '必须有待发附件清单容器');
  assert.match(views, /renderSessionAttachmentChips/, '附件芯片渲染必须可复用（渲染路径与命令式刷新同源）');
  assert.match(views, /移除附件/, '每个附件必须可移除');
  // app.mjs：附件随消息上送，发送成功即清空；失败重试复用 outbox 里的附件副本
  assert.match(appJs, /attachments\.length \? \{ attachments \}/, '发送体必须携带 attachments');
  assert.match(appJs, /state\.attachments\[sessionId\] = \[\]/, '发送后必须清空待发附件');
  assert.match(deliver(appJs), /entry\.attachments|attachments: entry\.attachments|const \{ sessionId, text, attachments(, interrupt)? \} = entry/, '重试必须复用同一份附件，不得丢弃');
});

// ---- session-composer（设计稿 ②，网页与 App 同一套）：真实页面验收 ----
import { existsSync, rmSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { fakeHub, json } from './helpers.mjs';

const browserSkip = (() => {
  try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium，跳过浏览器回归'; }
  catch { return '无法探测 Playwright Chromium，跳过浏览器回归'; }
})();

async function openWebSession(t, record, overrides = () => ({})) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-composer-browser-'));
  const repo = path.join(root, 'alpha'); mkdirSync(path.join(repo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ sources: { local: { name: '本机' } }, rules: [], elsewhere: [] }));
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
    ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] } : { ok: true }));
  const calls = [];
  const sync = () => { record.queued = record.queue; record.queuedCount = record.queue.length; };
  const sessions = {
    async list() { return [structuredClone({ ...record, cwd: repo, project: repo })]; },
    async listArchived() { return []; },
    async send(id, text, options) { calls.push(['send', text, options]); return { ...record, queuedCount: record.queue.length }; },
    async steerQueued(id, itemId) { calls.push(['steerQueued', itemId]); record.queue = record.queue.filter(item => item.id !== itemId); sync(); return record; },
    async updateQueued(id, itemId, text) { calls.push(['updateQueued', itemId, text]); record.queue = record.queue.map(item => item.id === itemId ? { ...item, text } : item); sync(); return record; },
    dispose() {},
    ...overrides(calls, sync),
  };
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root] }, sessions);
  const url = await listen(server);
  const profile = mkdtempSync(path.join(tmpdir(), 'web-composer-profile-'));
  const context = await chromium.launchPersistentContext(profile, { headless: true, viewport: { width: 1440, height: 900 } });
  t.after(async () => { await context.close(); await close(server); await close(hub.server); rmSync(profile, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); });
  const page = await context.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.on('dialog', dialog => { errors.push(`unexpected dialog: ${dialog.message()}`); void dialog.dismiss(); });
  await page.goto(url, { waitUntil: 'load' });
  await page.locator('[data-view="sessions"]').click();
  await page.locator(`form[data-action="session-message"][data-id="${record.id}"]`).waitFor();
  return { page, calls, errors, record, sync };
}

const webRecord = over => ({
  id: 'w1', sessionId: 'acp-w1', kind: 'scheduling', agent: 'Codex ACP', status: 'idle', statusText: '待命', prompt: '继续',
  messages: [{ role: 'user', text: '继续', at: '2026-12-03T00:00:00Z' }, { role: 'agent', text: '好的，我先读代码。', at: '2026-12-03T00:00:01Z' }],
  liveText: '', busy: false, queue: [], queued: [], queuedCount: 0, createdAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z', ...over,
});

test('网页浏览器：有「＋ 添加附件」按钮，一次多选 5 个全部显示不截断，超 5MB 只提示该文件（红色）', { skip: browserSkip }, async t => {
  const { page, calls, errors } = await openWebSession(t, webRecord());
  const attach = page.getByRole('button', { name: '添加附件', exact: true });
  assert.equal(await attach.isVisible(), true, '网页必须有「添加附件」按钮');
  const input = page.locator('input.session-attachment-input[data-id="w1"]');
  assert.equal(await input.getAttribute('multiple'), '', '系统选择器可多选');
  await input.setInputFiles([1, 2, 3, 4, 5].map(i => ({ name: `附件${i}.jpg`, mimeType: 'image/jpeg', buffer: Buffer.from([i, i]) })));
  await page.waitForFunction(() => document.querySelectorAll('.session-attachment-chip').length === 5);
  const chips = await page.evaluate(() => {
    const box = document.querySelector('.session-attachments').getBoundingClientRect();
    return [...document.querySelectorAll('.session-attachment-chip')].map(chip => {
      const r = chip.getBoundingClientRect(); const label = [...chip.querySelectorAll('span')].at(-1);
      return { text: label.textContent, inside: r.left >= box.left - 1 && r.right <= box.right + 1, full: label.scrollWidth <= label.clientWidth + 1, visible: r.width > 0 };
    });
  });
  assert.equal(chips.length, 5);
  assert.ok(chips.every(chip => chip.inside && chip.full && chip.visible), `5 个附件都完整可见：${JSON.stringify(chips)}`);
  await input.setInputFiles([{ name: 'photo.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(5 * 1024 * 1024 + 1, 1) }]);
  await page.waitForFunction(() => /photo\.jpg 超过 5MB，未添加/.test(document.querySelector('#notice')?.textContent || ''));
  assert.equal(await page.locator('.session-attachment-chip').count(), 5, '超限文件不影响已选附件');
  assert.equal(await page.locator('#notice').evaluate(node => node.classList.contains('error')), true, '超限提示是红色');
  await page.getByLabel('发消息给会话 w1').fill('看这些图');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.session-attachment-chip').length === 0);
  assert.equal(calls.at(-1)[2].attachments.length, 5, '5 个附件随消息上送（数量不限）');
  assert.deepEqual(errors, []);
});

test('网页浏览器：状态行一行小字无胶囊无圆点，空闲隐藏；打断两用；队列为空时立即引导禁用', { skip: browserSkip }, async t => {
  const record = webRecord({ status: 'running', statusText: '运行中', busy: true, turnStartedAt: new Date(Date.now() - 42000).toISOString(), activity: '正在调用工具：Read' });
  const { page, calls, errors } = await openWebSession(t, record);
  await page.locator('.composer-status-line').waitFor();
  const line = await page.evaluate(() => {
    const row = document.querySelector('.composer-status-line');
    const card = row.closest('.session-card');
    const style = getComputedStyle(row);
    const content = row.getBoundingClientRect().height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
    return { text: row.querySelector('.composer-status-text').textContent, srOnly: [...row.querySelectorAll('.sr-only')].every(node => node.getBoundingClientRect().width <= 1), lines: Math.round(content / (parseFloat(style.fontSize) * 1.25)), dots: card.querySelectorAll('.working-dot, .status-pill, .composer-status-line .status').length };
  });
  assert.match(line.text, /^正在调用工具：Read · 已运行 00:4\d$/);
  assert.doesNotMatch(line.text, /正在运行|Agent 正在响应/);
  assert.equal(line.dots, 0, '无胶囊、无圆点');
  assert.equal(line.srOnly, true, '「Agent 正在响应」只给读屏，视觉上不出现');
  assert.equal(line.lines, 1, `只占一行（实测 ${line.lines} 行）`);
  assert.equal(await page.getByRole('button', { name: '排队', exact: true }).count(), 1, '运行中发送变「排队」');
  const steerEmpty = page.locator('.queue-head .queue-steer-now');
  assert.equal(await steerEmpty.isDisabled(), true, '队列为空时立即引导不可用');
  assert.match(await page.locator('.queue-empty-hint').innerText(), /队列里没有消息，无需引导/);
  // 打断（输入为空）= 纯停止，不弹确认、不上屏
  await page.getByRole('button', { name: '打断', exact: true }).click();
  await page.waitForFunction(() => /已停止当前轮/.test(document.querySelector('#notice')?.textContent || ''));
  assert.deepEqual(calls.at(-1), ['send', '', { interrupt: true, attachments: [] }]);
  // 打断（有内容）= 停止并立即发送，消息立刻上屏
  await page.getByLabel('发消息给会话 w1').fill('换个思路');
  await page.getByRole('button', { name: '打断', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#session-workspace').innerText.includes('换个思路'));
  await page.waitForFunction(() => document.querySelector('form[data-action="session-message"][data-id="w1"] textarea').value === '');
  assert.deepEqual(calls.at(-1), ['send', '换个思路', { interrupt: true, attachments: [], ownerMessage: true }]);
  // 空闲：状态行整行隐藏
  Object.assign(record, { status: 'idle', busy: false, turnStartedAt: null, activity: '' });
  await page.waitForFunction(() => !document.querySelector('.composer-status-line'), null, { timeout: 5000 });
  assert.equal(await page.getByRole('button', { name: '打断', exact: true }).count(), 0, '空闲没有打断按钮');
  assert.deepEqual(errors, []);
});

// 回归（PR #695 第 2 轮审阅）：按住钉卡（pressedTarget）在 pointerup 后延一拍才清，
// click 处理器里同步触发的 render 不得被「按住」判定冻结——打断带内容必须立即上屏。
// pointerdown→pointerup→click 在同一个任务里同步派发，排除 setTimeout 抢先清掉的偶然通过。
test('网页浏览器：按下-松开-点击同拍派发时，打断带内容仍立即上屏（按住钉卡不冻结乐观上屏）', { skip: browserSkip }, async t => {
  const record = webRecord({ status: 'running', statusText: '运行中', busy: true, turnStartedAt: new Date().toISOString() });
  let release;
  const { page, calls, errors } = await openWebSession(t, record, calls => ({
    async send(id, text, options) { calls.push(['send', text, options]); await new Promise(resolve => { release = resolve; }); return { ...record }; },
  }));
  await page.getByLabel('发消息给会话 w1').fill('换个思路');
  const shown = await page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find(node => node.textContent.trim() === '打断');
    for (const type of ['pointerdown', 'pointerup']) button.dispatchEvent(new PointerEvent(type, { bubbles: true, composed: true }));
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, composed: true }));
    return document.querySelector('#session-workspace').innerText.includes('换个思路');
  });
  assert.equal(shown, true, 'click 同步渲染后乐观气泡必须已在页面上');
  await page.waitForFunction(() => document.querySelector('#session-workspace').innerText.includes('换个思路'), null, { timeout: 3000 });
  assert.deepEqual(calls.at(-1), ['send', '换个思路', { interrupt: true, attachments: [], ownerMessage: true }]);
  release?.();
  assert.deepEqual(errors, []);
});

test('网页浏览器：立即引导排队消息；编辑排队消息时轮询刷新不打断输入', { skip: browserSkip }, async t => {
  const record = webRecord({ status: 'running', statusText: '运行中', busy: true, turnStartedAt: new Date().toISOString(), queue: [{ id: 'q1', text: '改成两列', at: '' }, { id: 'q2', text: '再加一张图', at: '' }] });
  record.queued = record.queue; record.queuedCount = 2;
  const { page, calls, errors } = await openWebSession(t, record);
  await page.getByRole('button', { name: '立即引导排队消息 再加一张图' }).click();
  await page.waitForFunction(() => !document.querySelector('#session-workspace').innerText.includes('再加一张图'), null, { timeout: 5000 });
  assert.deepEqual(calls.at(-1), ['steerQueued', 'q2']);
  // 编辑：清空编辑框（空值也不能被刷新销毁），跨两轮 2s 刷新后同一节点、焦点与草稿都在
  await page.getByRole('button', { name: /编辑排队消息 改成两列/ }).click();
  await page.locator('.queue-editor').waitFor();
  await page.evaluate(() => { const node = document.querySelector('.queue-editor'); node.focus(); node.value = ''; node.dispatchEvent(new Event('input', { bubbles: true })); node.__keep = true; });
  await page.waitForTimeout(4500);
  assert.deepEqual(await page.evaluate(() => { const node = document.querySelector('.queue-editor'); return { kept: node?.__keep === true, focused: document.activeElement === node, value: node?.value }; }), { kept: true, focused: true, value: '' });
  await page.keyboard.type('改成三列');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.querySelector('.queue-editor'), null, { timeout: 5000 });
  assert.deepEqual(calls.at(-1), ['updateQueued', 'q1', '改成三列']);
  // 队列清空后队列头的立即引导变为禁用
  await page.locator('.queue-head .queue-steer-now:not([disabled])').click();
  await page.waitForFunction(() => document.querySelector('.queue-head .queue-steer-now')?.disabled === true, null, { timeout: 5000 });
  assert.deepEqual(calls.at(-1), ['steerQueued', 'q1']);
  assert.deepEqual(errors, []);
});

test('网页浏览器：发送失败显示红色提示并保留原文，可重试', { skip: browserSkip }, async t => {
  const { page, errors } = await openWebSession(t, webRecord(), () => ({ async send() { const error = new Error('会话处于异常状态'); error.status = 409; throw error; } }));
  await page.getByLabel('发消息给会话 w1').fill('这条要失败');
  await page.getByRole('button', { name: '发送', exact: true }).click();
  await page.waitForFunction(() => /发送失败/.test(document.querySelector('#notice')?.textContent || ''));
  assert.equal(await page.locator('#notice').evaluate(node => node.classList.contains('error')), true, '失败提示是红色');
  assert.match(await page.locator('#session-workspace').innerText(), /这条要失败[\s\S]*发送失败/);
  assert.equal(await page.getByRole('button', { name: '用原文重发这条消息' }).count(), 1);
  assert.deepEqual(errors, []);
});

function deliver(source) {
  return source.match(/async function deliverSessionMessage[\s\S]*?\n\}/)?.[0] || '';
}

// ---- 审阅 P1 回归（PR #563）：经真实服务端（SchedulingSessionManager + session-attachments）发送 ----
// 旧测试用假 send 绕过了服务端校验，前端放开数量后服务端仍限 4 个 / 合计 12MB，5 个附件必然发送失败。
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { fakeAcp, waitFor as waitForAcp } from './fake-acp.mjs';

async function realSessionServer(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'web-composer-real-'));
  const fake = fakeAcp({});
  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: root, cwd: root, adapterPath: '/fixed/codex-acp.js', spawnFn: () => fake.child, settleMs: 0 });
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [], elsewhere: [] }));
  const server = createConsoleServer({ hubUrl: 'http://127.0.0.1:1', ownerKey: 'k', host: '127.0.0.1', root, projectRoots: [root], rulesFile }, manager);
  const url = await listen(server);
  t.after(async () => { manager.dispose(); await close(server); rmSync(root, { recursive: true, force: true }); });
  const started = await manager.start({ project: fixtureProject('demo'), prompt: '开始' });
  await waitForAcp(() => manager.list().find(item => item.id === started.id)?.status === 'idle', 3000);
  const prompts = () => fake.requests.filter(request => request.method === 'session/prompt').map(request => request.params.prompt[0].text);
  return { url, manager, id: started.id, prompts };
}
const file = (name, bytes, fill = 7, type = 'image/jpeg') => ({ name, type, size: bytes, dataBase64: Buffer.alloc(bytes, fill).toString('base64') });

test('真实服务端：网页一次发 6 个附件（含 3 个 4.5MB）能发出去，提示词列出全部文件', async t => {
  const { url, id, prompts } = await realSessionServer(t);
  const before = prompts().length;
  const big = Math.floor(4.5 * 1024 * 1024);
  const attachments = [file('大图1.jpg', big), file('大图2.jpg', big), file('大图3.jpg', big), file('图4.jpg', 3), file('图5.jpg', 3), file('图6.jpg', 3)];
  const response = await fetch(`${url}/api/scheduling-sessions/${id}/messages`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '看这些图', attachments }) });
  const body = await response.json();
  assert.equal(response.status, 200, `数量不限：6 个附件（合计约 13.5MB）必须能发出去，实际：${body.error || response.status}`);
  await waitForAcp(() => prompts().length > before, 3000);
  const prompt = prompts().at(-1);
  for (const item of attachments) assert.ok(prompt.includes(item.name), `提示词必须列出 ${item.name}`);
});

test('真实服务端：12 个文本附件不会把提示词撑过上限，单个超过 5MB 仍被拒', async t => {
  const { url, id, prompts } = await realSessionServer(t);
  const before = prompts().length;
  const texts = Array.from({ length: 12 }, (_, i) => ({ name: `说明${i + 1}.md`, type: 'text/markdown', dataBase64: Buffer.from('正文'.repeat(1000)).toString('base64') }));
  const ok = await fetch(`${url}/api/scheduling-sessions/${id}/messages`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '看这些文档', attachments: texts }) });
  const okBody = await ok.json();
  assert.equal(ok.status, 200, `12 个文本附件必须能发出去，实际：${okBody.error || ok.status}`);
  await waitForAcp(() => prompts().length > before, 3000);
  for (const item of texts) assert.ok(prompts().at(-1).includes(item.name), `提示词必须列出 ${item.name}`);
  const tooBig = await fetch(`${url}/api/scheduling-sessions/${id}/messages`, { method: 'POST', headers: writeHeaders, body: JSON.stringify({ text: '大文件', attachments: [file('photo.jpg', 5 * 1024 * 1024 + 1)] }) });
  assert.equal(tooBig.status, 400, '单个超过 5MB 仍由服务端拒绝');
  assert.match((await tooBig.json()).error, /photo\.jpg/);
});

test('网页浏览器：空会话输入框聚焦时，2s 后台轮询不得替换节点或打断输入焦点（防手机端软键盘被收起）', { skip: browserSkip }, async t => {
  const { page, errors } = await openWebSession(t, webRecord());
  const selector = 'form[data-action="session-message"][data-id="w1"] textarea';
  await page.locator(selector).click();
  await page.keyboard.type('a');
  await page.keyboard.press('Backspace'); // 输入后又删空：仍是用户正在交互的空输入框
  await page.evaluate(sel => {
    window.__composerBefore = document.querySelector(sel);
  }, selector);
  await page.waitForTimeout(2600);
  const sameNode = await page.evaluate(sel => {
    const now = document.querySelector(sel);
    return { same: now === window.__composerBefore, focused: document.activeElement === now };
  }, selector);
  assert.equal(sameNode.same, true, '空输入框聚焦时也被 2s 轮询替换重建，手机端会收起软键盘导致无法正常输入');
  assert.equal(sameNode.focused, true, '轮询后输入框焦点丢失');
  assert.deepEqual(errors, []);
});

test('网页浏览器：阅读会话历史（未在底部）时，后台刷新输出不得把聊天区滚回顶部', { skip: browserSkip }, async t => {
  const longMessages = Array.from({ length: 20 }, (_, i) => ({ role: i % 2 ? 'agent' : 'user', text: `第 ${i + 1} 条历史消息\n`.repeat(4), at: '2026-12-03T00:00:01Z' }));
  const record = webRecord({ messages: longMessages });
  const { page, errors } = await openWebSession(t, record);
  await page.locator('form[data-action="session-message"][data-id="w1"] textarea').click(); // 聚焦使卡片进入钉住局部更新分支
  const pos = await page.evaluate(() => {
    const log = document.querySelector('.session-card[data-session="w1"] .chat-log');
    log.scrollTop = 60; // 停在历史中间，不在底部
    return log.scrollTop;
  });
  assert.ok(pos > 0, '聊天区应可滚动');
  record.messages = [...record.messages, { role: 'agent', text: '新输出的一段内容', at: '2026-12-03T00:01:00Z' }];
  await page.waitForTimeout(2600);
  const after = await page.evaluate(() => document.querySelector('.session-card[data-session="w1"] .chat-log').scrollTop);
  assert.ok(after > 0, `阅读历史时后台刷新把聊天区滚回了顶部（scrollTop=${after}）`);
  assert.deepEqual(errors, []);
});
