// 管理后台 · 平台与模型 浏览器回归：临时运行目录 + 假 Hub + 临时浏览器 profile，不调用真实模型、不碰真实规则。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const root = mkdtempSync(path.join(tmpdir(), 'console-admin-data-'));
writeFileSync(path.join(root, 'config.json'), JSON.stringify({ keep: true }));
const repo = path.join(root, 'auto'); mkdirSync(path.join(repo, '.git'), { recursive: true });
const cliBin = path.join(root, 'bin'); mkdirSync(cliBin);
const previousPath = process.env.PATH;
const previousHome = process.env.HOME;
for (const name of ['codex', 'claude', 'easycode']) { const file = path.join(cliBin, name); writeFileSync(file, '#!/bin/sh\nexit 0\n'); chmodSync(file, 0o755); }
const agy = path.join(cliBin, 'agy');
writeFileSync(agy, `#!${process.execPath}
if (process.argv.includes('--version')) process.exit(0);
let buffer = '';
process.stdin.on('data', chunk => {
  buffer += chunk;
  while (buffer.includes('\\n')) {
    const end = buffer.indexOf('\\n'); const request = JSON.parse(buffer.slice(0, end)); buffer = buffer.slice(end + 1);
    const result = request.method === 'initialize'
      ? { protocolVersion: 1 }
      : { sessionId: 'probe-session', models: { availableModels: [{ modelId: 'gemini-exact', name: 'Gemini Exact' }] }, configOptions: [
        { id: 'model', category: 'model', currentValue: 'gemini-exact', options: [{ value: 'gemini-exact', name: 'Gemini Exact' }] },
        { id: 'mode', category: 'mode', currentValue: 'default', options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'plan', name: 'Plan' }] },
      ] };
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }) + '\\n');
  }
});
setInterval(() => {}, 1000);
`); chmodSync(agy, 0o755);
process.env.PATH = `${cliBin}${path.delimiter}/usr/bin:/bin`;
// 隔离本机真实平台配置（~/.codex provider、~/.claude 凭据、API key），探查结论只由本测试的夹具决定（#501）。
process.env.HOME = root;
for (const key of ['CODEX_HOME', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete process.env[key];
const profile = mkdtempSync(path.join(tmpdir(), 'console-admin-profile-'));
const output = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rulesFile = path.join(root, 'rules.json');
const rawRules = {
  sources: { local: { name: '本机' } },
  agents: {
    codex: { name: 'Codex', worker: 'w', use: 'codex', access: 'read' },
    'liuxue-heal': { name: '留学辅导自愈', worker: 'w', use: 'codex', access: 'full' },
    workbuddy: { name: 'WorkBuddy AI', worker: 'w', use: 'acp', command: ['/bin/wb.sh', '--acp', '--permission-mode', 'plan'], access: 'read', model: 'hy4-preview' },
    claude: { name: 'Claude Code', worker: 'w', use: 'claude', access: 'full', model: 'claude-sonnet-5-5' },
    'codex-full': { name: 'Codex 可写调度', worker: 'w', use: 'codex', access: 'full' },
    gemini: { name: 'Gemini CLI', worker: 'w', use: 'gemini', access: 'full' },
    scan: { name: '巡检脚本', worker: 'w', use: 'command', command: ['/bin/scan'] },
  },
  rules: [
    { name: 'DAG自动开发', when: { source: 'local', types: ['dag.auto.dev'] }, to: 'workbuddy', cwd: repo, prompt: 'dev', parallel: 5, resume: false },
    { name: 'DAG自动审阅', when: { source: 'local', types: ['dag.auto.review'] }, to: 'claude', cwd: repo, prompt: 'review', resume: false },
    { name: '调度会话执行', when: { source: 'local', types: ['scheduling.message'] }, to: 'codex-full', cwd: repo, prompt: 's', resume: true },
  ],
  elsewhere: [],
};
writeFileSync(rulesFile, JSON.stringify(rawRules, null, 2));
const catalog = {
  acp: () => [{ id: 'hy3', label: 'Hy3', credits: 'x0.00' }, { id: 'hy4-preview', label: 'Hy4 Preview with a very long metadata model name and detailed availability information', credits: 'x0.29' }],
  codex: () => ['deepseek-v4.1-flash', 'k3.2-flash', 'k3.1-pro'],
  claude: () => [{ id: 'haiku', label: 'Haiku5.5' }, { id: 'sonnet', label: 'Sonnet5.5' }, { id: 'opus', label: 'Opus5.5' }, { id: 'claude-sonnet-5-5', label: 'Sonnet5.5 exact' }],
};
const snapshot = { seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 }, spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
const sessions = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };
const consoleServer = createConsoleServer({ hubUrl: hub.url, ownerKey: 'not-returned', rulesFile, cliPath: '/nonexistent', root, projectRoots: [root], platformCatalog: catalog, platformCheck: async () => {} }, sessions);
const url = await listen(consoleServer);
let context;
let interactiveBuddy = false;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 1000 } });
  const page = await context.newPage(); const errors = [];
  await page.route('**/api/admin/platform-models', async route => {
    if (route.request().method() !== 'GET') return route.continue();
    const response = await route.fetch(); const data = await response.json();
    for (const platform of data.platforms) if (platform.unavailableReason) platform.unavailableReason += ' · Authentication and adapter metadata have not yet been independently verified for this locally registered platform';
    if (interactiveBuddy) {
      const buddy = data.platforms.find(p => p.id === 'workbuddy');
      Object.assign(buddy, { use: 'console-acp', access: 'edit', sessionCapable: true, sessionSelectable: true, availability: 'unknown', authStatus: 'unknown', runtimeValidation: { models: {
        hy3: { status: 'recent-success', source: 'server-acp-prompt', requestedModel: 'hy3', reportedModel: 'hy3', verifiedAt: '2026-12-02T09:00:00Z', expiresAt: '2026-12-02T15:00:00Z' },
        'hy4-preview': { status: 'unverified', requestedModel: 'hy4-preview' },
      } } });
    }
    await route.fulfill({ response, json: data });
  });
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.getByRole('heading', { name: '管理后台' }).waitFor();
  await page.getByRole('heading', { name: '平台分档模型' }).waitFor();
  await page.locator('[data-admin-pane="admin-environment"]').click();
  const closeoutSwitch = page.getByRole('switch', { name: '会话收口自检' });
  await closeoutSwitch.waitFor();
  await page.waitForFunction(() => document.querySelector('[aria-label="会话收口自检"]')?.getAttribute('aria-checked') === 'true');
  await closeoutSwitch.click();
  await page.waitForFunction(() => document.querySelector('[aria-label="会话收口自检"]')?.getAttribute('aria-checked') === 'false');
  assert.equal(JSON.parse(readFileSync(path.join(root, 'config.json'), 'utf8')).sessionCloseoutEnabled, false);
  await page.locator('[data-admin-pane="admin-platform-models"]').click();
  await page.getByRole('heading', { name: '平台计费方式' }).waitFor();
  assert.equal(await page.getByLabel('Claude Code 计费方式').inputValue(), 'unknown');
  await page.evaluate(() => { const node = document.querySelector('[aria-label="Claude Code 计费方式"]'); node.value = 'pay-as-you-go'; node.dispatchEvent(new Event('change', { bubbles: true })); });

  // 平台 = 宿主程序：Codex 上三个执行者只算一个「Codex」平台；脚本不算平台；读不到清单的 Gemini 改手填
  const platformNames = await page.locator('tr[data-platform] .admin-name').evaluateAll(nodes => nodes.map(n => n.firstChild.textContent.trim()));
  assert.deepEqual(platformNames.sort(), ['Antigravity', 'Claude Code', 'Codex', 'Easy Code', 'Gemini CLI', 'WorkBuddy AI']);
  const antigravitySwitch = page.getByRole('switch', { name: 'Antigravity完全访问' });
  assert.equal(await antigravitySwitch.getAttribute('aria-checked'), 'true', 'verified adapter defaults to full access');
  for (const name of ['Codex', 'Claude Code']) assert.equal(await page.getByRole('switch', { name: `${name}完全访问` }).getAttribute('aria-checked'), 'true');
  assert.match(await page.locator('tr[data-platform="codex-full"]').textContent(), /执行前由控制台许可桥裁定/);
  await page.getByText('工具权限仍由控制台权限矩阵检查并记录', { exact: false }).waitFor();
  assert.equal(await page.locator('tr[data-platform="codex-full"]').count(), 1, 'Codex 平台以可写的 codex-full 为模板');
  assert.equal(await page.locator('tr[data-platform] .admin-name', { hasText: /留学辅导自愈|Codex 可写调度/ }).count(), 0, '执行者名不当平台显示');
  assert.equal(await page.locator('tr[data-platform="gemini"] input').count(), 4, 'Gemini 读不到模型清单 → 三档必填 + 专家档选填手填');
  // 首次进入：开关显示真实状态（关闭），表中预填建议值
  await page.locator('.pill.off', { hasText: '已关闭' }).waitFor();
  assert.equal(await page.getByLabel('WorkBuddy AI 便宜档').inputValue(), 'hy3');
  assert.equal(await page.getByLabel('Claude Code 高档').inputValue(), 'opus');
  assert.equal(await page.getByLabel('Codex 中档').inputValue(), 'k3.2-flash');
  assert.equal(await page.getByLabel('Claude Code 中档').inputValue(), 'claude-sonnet-5-5');
  assert.equal(await page.getByText('（不可用）').count(), 0, '预填值都必须是可选项');
  const buddyChoices = await page.getByLabel('WorkBuddy AI 便宜档').locator('option').evaluateAll(nodes => nodes.map(n => n.textContent));
  assert.ok(buddyChoices.some(text => text.includes('Hy4 Preview') && text.includes('x0.29')));
  assert.ok(buddyChoices.some(text => text.includes('Hy3') && text.includes('x0.00')));
  assert.equal(buddyChoices.some(text => /hy4flash-free|免费/.test(text)), false);
  await page.setViewportSize({ width: 390, height: 700 });
  const adminPosition = await page.evaluate(() => {
    const input = document.querySelector('[aria-label="WorkBuddy AI 高档"]');
    input.scrollIntoView({ block: 'center' });
    input.focus({ preventScroll: true });
    const scrolls = [];
    window.__adminScrollParents = [];
    for (let parent = input.parentElement; parent; parent = parent.parentElement) {
      if (parent.scrollTop > 0) { window.__adminScrollParents.push(parent); scrolls.push(parent.scrollTop); }
    }
    const before = { y: window.scrollY, scrolls };
    input.value = 'hy3';
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return before;
  });
  const adminAfter = await page.evaluate(() => ({
    focus: document.activeElement?.getAttribute('aria-label'),
    y: window.scrollY,
    scrolls: window.__adminScrollParents.map(node => node.scrollTop),
  }));
  assert.equal(adminAfter.focus, 'WorkBuddy AI 高档', 'changing a model retains the focused control');
  assert.equal(adminAfter.y, adminPosition.y, 'changing a model retains page scroll');
  assert.deepEqual(adminAfter.scrolls, adminPosition.scrolls, 'changing a model retains ancestor scroll');
  assert.equal(await page.evaluate(() => {
    const input = document.querySelector('[aria-label="WorkBuddy AI 高档"]');
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return input === document.querySelector('[aria-label="WorkBuddy AI 高档"]');
  }), true, 'an unchanged form is not rebuilt');
  for (const width of [1104, 1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    const clipped = await page.evaluate(() => {
      const failures = [];
      for (const node of document.querySelectorAll('.admin-grid select,.admin-grid input,.admin-grid th')) {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height) continue;
        if (rect.left < 0 || rect.right > innerWidth + 1) failures.push(`${node.getAttribute('aria-label') || node.textContent}: viewport`);
        for (let parent = node.parentElement; parent; parent = parent.parentElement) {
          if (!/(hidden|clip|auto|scroll)/.test(getComputedStyle(parent).overflowX)) continue;
          const bound = parent.getBoundingClientRect();
          if (rect.left < bound.left - 1 || rect.right > bound.right + 1) failures.push(`${node.getAttribute('aria-label') || node.textContent}: ${parent.className}`);
        }
      }
      return failures;
    });
    assert.deepEqual(clipped, [], `${width}: every control and visible header must fit all clipping ancestors`);
    for (const tier of ['便宜档', '中档', '高档']) {
      await page.getByLabel(`WorkBuddy AI ${tier}`, { exact: true }).selectOption('hy4-preview');
      assert.equal(await page.getByLabel(`WorkBuddy AI ${tier}`, { exact: true }).inputValue(), 'hy4-preview');
    }
    assert.match(await page.getByLabel('WorkBuddy AI 高档').getAttribute('title'), /very long metadata/);
    if (width === 390) assert.equal(await page.evaluate(() => [...document.querySelectorAll('.admin-grid td:has(select),.admin-grid td:has(input)')].every(td => td.dataset.label && getComputedStyle(td, '::before').content !== 'none')), true, 'stacked controls retain visible column labels');
    await page.screenshot({ path: path.join(output, `console-admin-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByLabel('WorkBuddy AI 便宜档').selectOption('hy3');
  await page.getByLabel('Claude Code 中档').selectOption('sonnet');
  assert.equal(await page.getByLabel('Claude Code 中档').inputValue(), 'sonnet');
  assert.match(await page.getByLabel('Claude Code 中档').locator('option:checked').textContent(), /Sonnet5.5/);
  await page.getByLabel('Claude Code 中档').selectOption('claude-sonnet-5-5');
  for (const label of ['开发主平台', '调度会话主平台', '设计会话平台', '普通会话平台']) {
    const options = await page.getByLabel(label, { exact: true }).locator('option').evaluateAll(nodes => nodes.map(n => ({ value: n.value, text: n.textContent, disabled: n.disabled })));
    assert.ok(options.some(o => o.value === 'workbuddy' && o.disabled && /只读/.test(o.text)), label);
  }
  await page.getByLabel('开发主平台', { exact: true }).selectOption('codex-full');
  await page.getByLabel('WorkBuddy AI 中档').selectOption('');
  const incomplete = await page.getByLabel('审阅主平台', { exact: true }).locator('option').evaluateAll(nodes => nodes.map(n => ({ value: n.value, text: n.textContent, disabled: n.disabled })));
  assert.ok(incomplete.some(o => o.value === 'workbuddy' && o.disabled && /三档/.test(o.text)));
  await page.getByLabel('WorkBuddy AI 中档').selectOption('hy4-preview');
  await page.getByLabel('审阅主平台', { exact: true }).selectOption('workbuddy');

  // #501 三级判定：broken（装不上/起不来/显式未登录）禁用；unknown 可选，但带警示徽标与原因文案。
  const designOptions = await page.getByLabel('设计会话平台').locator('option').evaluateAll(nodes => nodes.map(n => ({ text: n.textContent, disabled: n.disabled, selected: n.selected })));
  assert.ok(designOptions.some(o => o.text.includes('Gemini CLI') && o.disabled));
  assert.ok(designOptions.some(o => o.text.includes('WorkBuddy AI') && o.disabled), 'WorkBuddy with a broken ACP command remains unavailable');
  assert.ok(designOptions.some(o => o.text.includes('Claude Code') && !o.disabled && /状态未知/.test(o.text)), 'Claude with unknown evidence is selectable and carries a warning');
  assert.ok(designOptions.some(o => o.text.includes('Codex') && !o.disabled && o.selected && /状态未知/.test(o.text)), 'unverified Codex stays visible as the saved default and remains selectable with a warning');
  // 判定依据透出到平台行
  await page.locator('tr[data-platform="claude"] .admin-name', { hasText: /判定依据/ }).waitFor();

  // 打开开关 → 改调度会话档位 → 预览实时变化
  await page.getByRole('switch', { name: '按档位选模型' }).click();
  await page.locator('.pill.on', { hasText: '已开启' }).waitFor();
  await page.getByLabel('调度会话档位').selectOption('heavy');
  await page.locator('#admin-preview', { hasText: '调度会话 → Codex · K3.1 Pro' }).waitFor();

  // 校验失败：Gemini 只填一档 → 服务端拒绝并在页面上说明，rules.json 不变
  await page.getByLabel('Gemini CLI 便宜档').fill('gemini-flash');
  await page.getByLabel('Gemini CLI 便宜档').press('Tab');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('#admin-error', { hasText: '三档要么都填，要么都不填' }).waitFor();
  assert.deepEqual(JSON.parse(readFileSync(rulesFile, 'utf8')), rawRules);
  await page.getByLabel('Gemini CLI 便宜档').fill('');
  await page.getByLabel('Gemini CLI 便宜档').press('Tab');

  // 保存：生成分档执行者与规则、备份、最近保存信息
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.getByText(/^最近保存：/).waitFor();
  const saved = JSON.parse(readFileSync(rulesFile, 'utf8'));
  assert.equal(saved.agents['claude-tier-heavy'].model, 'opus');
  assert.equal(saved.agents['claude-tier-standard'].model, 'claude-sonnet-5-5');
  assert.deepEqual(saved.agents['workbuddy-tier-light'].command, ['/bin/wb.sh', '--acp', '--permission-mode', 'plan', '--model', 'hy3']);
  assert.equal(saved.agents['workbuddy-tier-standard'].access, 'read');
  assert.equal(saved.rules.find(r => r.when.types?.includes('dag.auto.dev.light')).to, 'coord-acp-codex-full-tier-light');
  assert.equal(saved.rules.find(r => r.when.types?.includes('dag.auto.review.standard')).to, 'workbuddy-tier-standard');
  assert.equal(saved.rules.find(r => r.when.types?.includes('scheduling.message')).to, 'coord-acp-codex-full-tier-heavy');
  assert.ok(readdirSync(root).some(f => /^rules\.json\.bak-.*platform-models$/.test(f)));
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8')).fullAccessByPlatform, { antigravity: true, 'codex-full': true, claude: true });
  assert.equal(JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8')).billingByPlatform.claude, 'pay-as-you-go');
  // 已保存后，没配三档的 Gemini 标「新发现」
  await page.locator('tr[data-platform="gemini"] .pill', { hasText: '新发现' }).waitFor();
  await page.screenshot({ path: path.join(output, 'console-admin.png'), fullPage: true });

  // 关闭开关 → 生成物清掉，调度会话回到主平台
  await page.getByRole('switch', { name: '按档位选模型' }).click();
  await page.getByRole('switch', { name: 'Antigravity完全访问' }).click();
  await page.getByRole('switch', { name: 'Codex完全访问' }).click();
  await page.getByRole('switch', { name: 'Claude Code完全访问' }).click();
  await page.locator('#admin-preview', { hasText: '分档已关闭' }).waitFor();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await page.locator('.pill.off', { hasText: '已关闭' }).waitFor();
  await page.waitForFunction(() => document.querySelector('#admin-save')?.textContent === '保存');
  const off = JSON.parse(readFileSync(rulesFile, 'utf8'));
  assert.ok(!Object.keys(off.agents).some(id => /-tier-/.test(id)));
  assert.equal(off.rules.find(r => r.when.types?.includes('scheduling.message')).to, 'coord-acp-codex-full');
  assert.deepEqual(JSON.parse(readFileSync(path.join(root, 'platform-models.json'), 'utf8')).fullAccessByPlatform, { antigravity: false, 'codex-full': false, claude: false });
  await page.reload();
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  assert.equal(await page.getByRole('switch', { name: 'Antigravity完全访问' }).getAttribute('aria-checked'), 'false', 'explicit off survives reload');
  for (const name of ['Codex', 'Claude Code']) assert.equal(await page.getByRole('switch', { name: `${name}完全访问` }).getAttribute('aria-checked'), 'false');

  interactiveBuddy = true;
  await page.reload();
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  for (const label of ['设计会话平台', '普通会话平台']) {
    assert.equal(await page.getByLabel(label).locator('option[value="workbuddy"]').isDisabled(), false);
    await page.getByLabel(label).selectOption('workbuddy');
  }
  assert.match(await page.locator('tr[data-platform="workbuddy"]').textContent(), /近期成功/);
  assert.match(await page.locator('tr[data-platform="workbuddy"]').textContent(), /服务端 ACP prompt/);
  assert.match(await page.locator('tr[data-platform="workbuddy"]').textContent(), /未验证/);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 1000 });
    assert.equal(await page.evaluate(() => [...document.querySelectorAll('.runtime-validation')].every(node => {
      const bounds = node.getBoundingClientRect(); return bounds.left >= 0 && bounds.right <= innerWidth && node.scrollWidth <= node.clientWidth + 1;
    })), true, `${width}: runtime evidence text must fit`);
    await page.screenshot({ path: path.join(output, `console-admin-runtime-${width}.png`), fullPage: true });
  }

  // 窄屏不横向溢出
  await page.setViewportSize({ width: 390, height: 900 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, '窄屏不得横向溢出（表格自身可横滚）');
  const expected400 = errors.filter(text => /status of 400/.test(text));
  assert.equal(expected400.length, 1, '只有故意触发的那次校验失败返回 400');
  assert.deepEqual(errors.filter(text => !/status of 400/.test(text)), []);
  console.log('PASS browser-admin: platform discovery, prefill, session platform gating, preview, validation error, save, disable, narrow layout');
} finally {
  if (context) await context.close(); await close(consoleServer); await close(hub.server); if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; if (previousHome === undefined) delete process.env.HOME; else process.env.HOME = previousHome; rmSync(root, { recursive: true, force: true }); rmSync(profile, { recursive: true, force: true });
}
