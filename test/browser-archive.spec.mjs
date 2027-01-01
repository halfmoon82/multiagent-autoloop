// 底部归档区浏览器回归：折叠/展开、按项目分组、跟随顶部项目筛选、桌面与移动无横向溢出。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'archive-browser-'));
const projA = path.join(root, 'alpha'); const projB = path.join(root, 'beta');
for (const dir of [projA, projB]) mkdirSync(path.join(dir, '.git'), { recursive: true });

const chain = (project, title, statuses) => JSON.stringify({
  project, title, plan: Object.keys(statuses), lastEventAt: '2026-11-18T02:00:00Z',
  nodes: Object.fromEntries(Object.entries(statuses).map(([id, status]) => [id, { status }])),
});
writeFileSync(path.join(root, 'done-a-serial.json.done-20261118'), chain(projA, 'Alpha 全完成任务', { a: 'done', b: 'done' }));
writeFileSync(path.join(root, 'abandoned-b-serial.json.done-20261117'), chain(projB, 'Beta 中途放弃任务', { a: 'done', b: 'pending' }));
writeFileSync(path.join(root, 'live-serial.json'), chain(projA, 'Alpha 进行中任务', { a: 'done', b: 'in_progress' }));
mkdirSync(path.join(projA, 'docs', 'dag-plans'), { recursive: true });
writeFileSync(path.join(projA, 'docs', 'report.md'), '# 交付报告\n\n演示产物。\n');
writeFileSync(path.join(projA, 'docs', 'dag-plans', 'plan-a.json'), JSON.stringify({ plan_id: 'plan-a', title: 'Alpha DAG 任务', nodes: [{ id: 'a', contract: { files: ['docs/report.md'] } }, { id: 'b' }] }));
mkdirSync(path.join(root, 'dag-runs'), { recursive: true });
writeFileSync(path.join(root, 'dag-runs', 'dagrun-cancel.json'), JSON.stringify({
  runId: 'dagrun-cancel', planId: 'plan-a', nodeId: '__root__', project: projA, status: 'cancelled',
  createdAt: '2026-11-18T01:00:00Z', updatedAt: '2026-11-18T06:00:00Z',
  nodes: [{ id: 'a' }, { id: 'b' }], publish: { nodes: { a: { state: 'cancelled' }, b: { state: 'cancelled' } } },
}));

writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
  sources: { local: { name: '本机' } },
  rules: [
    { name: 'alpha 巡检', when: { cron: '0 9 * * *' }, to: 'fake', cwd: projA, prompt: '只验证控制台', resume: false },
    { name: 'beta 巡检', when: { cron: '0 9 * * *' }, to: 'fake', cwd: projB, prompt: '只验证控制台', resume: false },
  ],
  elsewhere: [],
}));
const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state'
  ? { seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [] }
  : { ok: true }));
const consoleServer = createConsoleServer({
  hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [root],
}, { async list() { return []; }, async listArchived() { return []; }, dispose() {} });
const url = await listen(consoleServer);
const profile = mkdtempSync(path.join(tmpdir(), 'archive-browser-profile-'));
let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(url, { waitUntil: 'load' });
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  const section = page.locator('#archive-section');
  await section.locator('details.arch-section').waitFor();
  assert.equal(await section.locator('summary .arch-title').innerText(), '已归档的任务环');
  assert.equal(await section.locator('summary .status').innerText(), '3', 'three archived rings must be counted (serial completed, serial abandoned, DAG cancelled)');
  assert.ok((await section.locator('summary .arch-sub').innerText()).includes('全部完成 1'), 'reason summary must be truthful');
  assert.ok((await section.locator('summary .arch-sub').innerText()).includes('已取消 2'), 'abandoned and DAG cancelled both count as cancelled');
  assert.equal(await section.locator('.arch-body').isVisible(), false, 'archive body is collapsed by default');

  await section.locator('summary').click();
  assert.equal(await section.locator('.arch-group-name').count(), 2, 'unfiltered archive groups by project');
  assert.ok((await section.innerText()).includes('Alpha DAG 任务'), 'DAG task uses the plan title');
  assert.ok((await section.innerText()).includes('plan-a · 2 节点'), 'DAG task shows its source and node count');
  assert.ok((await section.innerText()).includes('Alpha 全完成任务'));
  assert.ok((await section.innerText()).includes('Beta 中途放弃任务'));
  assert.ok(!(await section.innerText()).includes('Alpha 进行中任务'), 'in-progress task must not appear in archive');

  const options = await page.locator('#project-filter option').evaluateAll(list => list.map(option => ({ value: option.value, text: option.textContent || '' })));
  const alphaOption = options.find(option => option.text.includes('alpha'));
  assert.ok(alphaOption, `project filter must offer alpha (got ${JSON.stringify(options)})`);
  await page.locator('#project-filter').selectOption(alphaOption.value);
  await page.waitForTimeout(150);
  assert.equal(await section.locator('.arch-row').count(), 2, 'project filter must narrow the archive');
  assert.equal(await section.locator('.arch-group-name').count(), 0, 'filtered archive drops group headings');
  assert.ok((await section.locator('summary .arch-scope').innerText()).includes('alpha'), 'filter scope must be visible');
  const alphaRows = await section.locator('.arch-row').allInnerTexts();
  assert.equal(alphaRows.length, 2, 'alpha must keep exactly its own two archived rings');
  assert.ok(alphaRows.some(text => text.includes('Alpha DAG 任务')), 'alpha DAG task row must be shown');
  assert.ok(alphaRows.some(text => text.includes('Alpha 全完成任务')), 'alpha serial task row must be shown');
  assert.ok(alphaRows.every(text => !text.includes('Beta')), 'beta rows must be filtered out');

  // 产物入口：展开列出真实存在的交付文件，预览走通用对话框
  const dagItem = section.locator('.arch-item', { hasText: 'Alpha DAG 任务' });
  await dagItem.locator('button[data-action="archive-artifacts"]').click();
  await dagItem.locator('.arch-art-row').first().waitFor();
  assert.equal(await dagItem.locator('.arch-art-row').count(), 1, '产物列表只列真实存在的计划文件');
  assert.ok((await dagItem.locator('.arch-art-row').first().innerText()).includes('docs/report.md'));
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.waitForFunction(() => document.querySelector('.arch-art-row button[data-action="archive-artifact-view"]')?.textContent === 'Preview', null, { timeout: 5000 });
  assert.match(await section.innerText(), /Alpha DAG 任务/);
  assert.match(await section.innerText(), /docs\/report\.md/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  await dagItem.locator('.arch-art-row button[data-action="archive-artifact-view"]').click();
  await page.locator('#artifact-dialog[open]').waitFor();
  assert.equal(await page.locator('#artifact-title').innerText(), 'report.md');
  assert.ok((await page.locator('#artifact-body').innerText()).includes('交付报告'));
  await page.locator('#artifact-dialog button[data-action="artifact-close"]').click();

  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(overflow, 0, 'desktop must not overflow horizontally');

  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(250);
  const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.equal(mobileOverflow, 0, 'mobile must not overflow horizontally');
  assert.equal(errors.length, 0, errors.join('; '));
  console.log('PASS browser-archive: collapsed/expanded, grouping, project filter, artifacts panel, desktop+mobile overflow');
} finally {
  if (context) await context.close();
  await close(consoleServer);
  await close(hub.server);
}
