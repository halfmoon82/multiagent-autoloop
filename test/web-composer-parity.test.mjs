// parity-composer（dual-composer）：网页附件上传 + 乐观上屏 + steer 口径守门。
// 施工单：docs/parity-audit-2026-12.md §5.2 n8 + §5.6 R1（网页路由必须透传 attachments）。
// 口径权威：App mobile/app/www/pages/sessions.mjs composer（限制 4 个/单个 5MB/accept 列表一致）；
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
    const otherRoute = await fetch(`${url}/api/scheduling-sessions`, {
      method: 'POST', headers: writeHeaders, body: JSON.stringify({ project: 'x'.repeat(70 * 1024) }),
    });
    assert.equal(otherRoute.status, 413, '非消息写路由仍必须拒绝超过 64KB 的请求体');
  } finally { await close(server); }
});

test('网页附件口径与 App 一致：accept 列表、≤4 个、单个 5MB 客户端预检（服务端仍为唯一权威）', () => {
  const app = read('mobile/app/www/pages/sessions.mjs');
  const views = read('public/views.mjs');
  const appAccept = app.match(/accept: '([^']+)'/);
  const webAccept = views.match(/SESSION_ATTACHMENT_ACCEPT = '([^']+)'/);
  assert.ok(appAccept, 'App composer 必须保留 accept 列表');
  assert.ok(webAccept, '网页 composer 必须声明与 App 相同的 accept 列表');
  assert.equal(webAccept[1], appAccept[1], '网页 accept 列表必须逐字等于 App（口径一致）');
  // 客户端预检在 app.mjs（change 处理器）：≤4 个、单个 5MB，与 App 同口径
  const appJs = read('public/app.mjs');
  assert.match(appJs, /最多添加 4 个附件/, '网页客户端必须预检附件数量 ≤4（与 App 同口径）');
  assert.match(appJs, /5 \* 1024 \* 1024/, '网页客户端必须预检单个附件 5MB（与 App 同口径）');
  assert.match(appJs, /readAsDataURL/, '网页附件读取必须与 App 同协议（dataURL → dataBase64）');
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
  // 乐观发送的请求体只允许 text/attachments，不得出现 interrupt
  const deliver = appJs.match(/async function deliverSessionMessage[\s\S]*?\n\}/);
  assert.ok(deliver);
  assert.doesNotMatch(deliver[0], /interrupt/, '默认发送（含重试）不得携带 interrupt —— 显式打断才 steer');
  // 显式打断仍是空文本 + interrupt:true（纯停止，Codex 原生 Stop 语义）
  const interruptAction = appJs.match(/action === 'interrupt-session'[\s\S]{0,400}/);
  assert.ok(interruptAction, '打断动作必须保留');
  assert.match(interruptAction[0], /interrupt: true/, '打断必须透传 interrupt:true');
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
  assert.match(deliver(appJs), /entry\.attachments|attachments: entry\.attachments|const \{ sessionId, text, attachments \} = entry/, '重试必须复用同一份附件，不得丢弃');
});

function deliver(source) {
  return source.match(/async function deliverSessionMessage[\s\S]*?\n\}/)?.[0] || '';
}
