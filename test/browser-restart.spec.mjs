// 管理后台「服务重启」浏览器回归：临时目录 + 假 Hub + 临时 profile；重启 API 用路由脚本模拟，不触碰真实服务。
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close, noPlanQuota } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'console-restart-data-'));
const profile = mkdtempSync(path.join(tmpdir(), 'console-restart-profile-'));
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));
const snapshot = { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] };
const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
const sessions = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };
const server = createConsoleServer({ planQuota: noPlanQuota, hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [], serviceRestart: null }, sessions);
const url = await listen(server);

// 路由脚本：POST 结果与随后的读回序列（'drop' = 模拟控制台重启期间断连）。
const script = { post: null, reads: [], posts: [] };
let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/admin/service-restart**', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      script.posts.push(JSON.parse(request.postData()));
      const [status, body] = script.post;
      return route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    }
    if (!new URL(request.url()).search) return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ supported: true, active: null }) });
    const next = script.reads.length > 1 ? script.reads.shift() : script.reads[0];
    if (next === 'drop') return route.abort('connectionreset');
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(next) });
  });
  await page.goto(url);
  await page.click('[data-view="admin"]');
  await page.click('a[data-admin-pane="admin-environment"]');
  await page.waitForSelector('#restart-console:not([disabled])');
  assert.equal(await page.textContent('#restart-console'), '重启控制台');
  assert.equal(await page.textContent('#restart-hub'), '重启 Hub 中台');

  // AC1：确认文案说明影响对象；取消零请求。
  await page.click('#restart-console');
  assert.match(await page.textContent('#restart-dialog-body'), /短暂断连.*Hub 和 worker 不会/);
  await page.click('#restart-dialog-cancel');
  await page.waitForTimeout(200);
  assert.equal(script.posts.length, 0);

  // 阻塞 → 强制重启逃生口（2026-12-07 主人授权）：列出将被中断的工作；取消不再发请求。
  script.post = [409, { operationId: null, target: 'hub', phase: 'blocked', reason: 'Hub 有 1 个 run 正在执行或排队', blockers: ['Hub run #30759（claimed）'] }];
  await page.click('#restart-hub');
  assert.match(await page.textContent('#restart-dialog-body'), /控制台不会重启.*worker/);
  await page.click('#restart-dialog-confirm');
  await page.waitForFunction(() => document.getElementById('restart-dialog-title').textContent.includes('强制重启'));
  assert.match(await page.textContent('#restart-dialog-body'), /跳过空闲检查立即重启.*不会自动恢复：Hub run #30759（claimed）/);
  assert.equal(await page.textContent('#restart-dialog-confirm'), '强制重启');
  await page.click('#restart-dialog-cancel');
  await page.waitForTimeout(200);
  assert.equal(script.posts.length, 1, '取消强制不发请求');
  // 强制重启：同样先被门禁拦下，确认强制后带 force 重发并被受理。
  await page.click('#restart-hub');
  await page.click('#restart-dialog-confirm');
  await page.waitForFunction(() => document.getElementById('restart-dialog-title').textContent.includes('强制重启'));
  script.post = [202, { operationId: 'op-force', target: 'hub', phase: 'accepted' }];
  script.reads = [{ operationId: 'op-force', target: 'hub', phase: 'succeeded', detail: 'Hub 连接正常' }];
  await page.click('#restart-dialog-confirm');
  await page.waitForFunction(() => document.getElementById('restart-status').textContent.includes('重启完成'));
  assert.equal(script.posts.at(-1).force, true, '确认后带 force 重发');
  assert.equal(script.posts.at(-1).target, 'hub');
  assert.deepEqual(Object.keys(script.posts[0]).sort(), ['requestId', 'target']);
  assert.equal(script.posts[0].target, 'hub');

  // 受理 → 断连期间显示重连、不判失败 → 恢复后关联原操作并显示完成。
  const op = '11111111-2222-3333-4444-555555555555';
  script.post = [202, { operationId: op, target: 'console', phase: 'accepted' }];
  script.reads = ['drop', 'drop', { operationId: op, target: 'console', phase: 'verifying' }, { operationId: op, target: 'console', phase: 'succeeded', detail: 'Hub 连接正常' }];
  await page.click('#restart-console');
  await page.click('#restart-dialog-confirm');
  await page.waitForFunction(() => document.getElementById('restart-status').textContent.includes('自动重连'));
  assert.equal(await page.isDisabled('#restart-hub'), true);
  await page.waitForFunction(() => document.getElementById('restart-status').textContent.includes('重启完成'), null, { timeout: 20000 });
  assert.match(await page.textContent('#restart-status'), new RegExp(`新进程与健康状态.*${op}`));
  assert.equal(await page.isDisabled('#restart-hub'), false);

  // 刷新后读回进行中的操作，失败时给出阶段、原因与终端救援入口。
  script.reads = [{ operationId: op, target: 'console', phase: 'failed', stage: 'verifying', reason: '已有界重试 3 次仍未恢复：超时' }];
  await page.evaluate(() => localStorage.setItem('service-restart-pending', JSON.stringify({ requestId: 'req-x', target: 'console' })));
  await page.reload();
  await page.click('[data-view="admin"]');
  await page.click('a[data-admin-pane="admin-environment"]');
  await page.waitForFunction(() => document.getElementById('restart-status').textContent.includes('未能确认重启成功'));
  const failed = await page.textContent('#restart-status');
  assert.match(failed, /失败阶段：验证/);
  assert.match(failed, /service-restart\.mjs restart --target console/);
  assert.equal(await page.evaluate(() => localStorage.getItem('service-restart-pending')), null);
  assert.deepEqual(errors, []);
  console.log('browser restart: ok');
} finally {
  await context?.close();
  await close(server); await close(hub.server);
  rmSync(root, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
}
