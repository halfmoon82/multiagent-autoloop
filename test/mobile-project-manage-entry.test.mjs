import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// 2026-12-16 真机反馈：App「管理项目」入口只在顶部全局出现一次；顶部右侧为网格——
// 绿点独立一列，选项目与设置同高一行，管理项目在第二行拉通，宽度等于上行两列合计。
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const skip = (() => { try { return existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium'; } catch { return '无法探测 Chromium'; } })();

test('App 顶部管理项目入口唯一，且与选项目/设置对齐', { skip }, async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'mobile-manage-entry-'));
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  const sessions = { async list() { return []; }, async listArchived() { return []; } };
  const hub = await fakeHub((req, res) => json(res, { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [] }, sessions);
  const url = await listen(server);
  const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); rmSync(root, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click();
  await page.locator('#unlock').click();
  await page.waitForTimeout(800);

  const geometry = await page.evaluate(() => {
    const box = el => el ? el.getBoundingClientRect().toJSON() : null;
    const manage = [...document.querySelectorAll('.header-meta [data-action="open-project-manage"]')];
    return {
      manageCount: manage.length,
      inHeaderMeta: manage.length === 1 && manage[0].closest('.header-meta') !== null,
      bar: box(document.querySelector('#project-filter-root .project-filter-bar')),
      gear: box(document.querySelector('#open-settings')),
      manage: box(manage[0]),
      dot: box(document.querySelector('#connection-status')),
    };
  });
  assert.equal(geometry.manageCount, 1, '顶部只能有一个管理项目入口');
  assert.equal(geometry.inHeaderMeta, true, '管理项目必须在顶部 header-meta 内');
  assert.ok(geometry.bar && geometry.gear && geometry.manage && geometry.dot);
  assert.ok(Math.abs(geometry.bar.height - geometry.gear.height) <= 1, '选项目与设置同高');
  assert.ok(geometry.manage.height < geometry.bar.height, '管理项目行比选项目矮，不撑高头部');
  const gap = geometry.manage; // 上行两列合计：从选项目左沿到设置右沿
  const combined = geometry.gear.right - geometry.bar.left;
  assert.ok(Math.abs(combined - gap.width) <= 2, '管理项目宽度等于选项目+设置合计宽度');
  assert.ok(geometry.dot.right <= geometry.bar.left + 1, '绿点在选项目左侧独立，不计入合计宽度');

  await page.locator('[data-tab="sessions"]').click();
  await page.waitForTimeout(400);
  assert.equal(await page.locator('.sessions-project-manage-btn').count(), 0, '会话页不再重复管理入口');
  assert.equal(await page.locator('.sessions-new-manage-projects-btn').count(), 0, '新建会话弹窗不再重复管理入口');
});
