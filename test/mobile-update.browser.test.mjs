import { officialMobilePayload } from './mobile-binding-fixture.mjs';
// App 管理后台「软件更新」与新建项目 AGENTS.md 选项的浏览器回归：假 Hub + 假 GitHub + 假 gh + 假原生桥，不联网、不装机。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const skip = existsSync(chromium.executablePath()) ? false : '未安装 Playwright Chromium';
const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));

test('App：软件更新三态 + 下载安装桥 + 新建项目 AGENTS.md 选项', { skip }, async t => {
  const root = tmp('mu-data-'); const projectsRoot = tmp('mu-proj-'); const remotes = tmp('mu-remote-');
  const rulesFile = path.join(root, 'rules.json'); writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  let mode = 'new';
  const asset = (name, tag) => ({ name, browser_download_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/download/${tag}/${name}`, size: 5243120 });
  const rel = (tag, assets = []) => ({ tag_name: tag, html_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/${tag}`, body: 'App 新版本说明', draft: false, prerelease: false, assets });
  const updateFetch = async () => {
    if (mode === 'fail') throw new Error('offline');
    if (mode === 'latest') return { ok: true, json: async () => [rel('app-v1.5.0')] };
    const assets = mode === 'no-sha' ? [asset('nomoto-v999.0.0.apk', 'app-v999.0.0')] : [asset('nomoto-v999.0.0.apk', 'app-v999.0.0'), asset('nomoto-v999.0.0.apk.sha256', 'app-v999.0.0')];
    return { ok: true, json: async () => [rel('v999.0.0'), rel('app-v999.0.0', assets)] };
  };
  const fakeGh = async args => {
    if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
    const name = args[2]; const bare = path.join(remotes, `${name}.git`);
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: args[args.indexOf('--source') + 1] });
    return `https://github.com/tester/${name}\n`;
  };
  const sessions = { async list() { return []; }, async listArchived() { return []; } };
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {}, totals: {} } : { ok: true }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, deviceAuth, projectRoots: [projectsRoot], projectsRoot, projectCreateGh: fakeGh, updateFetch }, sessions);
  const url = await listen(server); const browser = await chromium.launch({ headless: true });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); for (const dir of [root, projectsRoot, remotes]) rmSync(dir, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  const installCalls = [];
  await page.addInitScript(() => {
    let stored = null;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });
  // 包内版本文件：浏览器预览服务端没有它，这里按真机的形态注入 1.5.0
  await page.route('**/mobile/app-version.json', route => route.fulfill({ json: { version: '1.5.0' } }));
  await page.exposeFunction('recordInstall', arg => { installCalls.push(arg); });
  await page.goto(`${url}/mobile/`);
  await page.locator('#bind-payload').fill(await officialMobilePayload(page, deviceAuth.createBinding().qrPayload));
  await page.locator('#bind-submit').click(); await page.locator('#unlock').click();

  // ---- 软件更新 ----
  await page.locator('[data-tab="admin"]').click();
  await page.locator('[data-admin-pane="admin-pane-updates"]').click();
  await page.locator('.admin-update-check').waitFor();
  assert.match(await page.locator('.admin-update-sub').innerText(), /nomoto 当前版本 v1\.5\.0.*app-v\*/);
  assert.equal(await page.locator('.admin-update-badge').innerText(), '未检查');

  // 桥缺失（浏览器）：有新版本也只给 release 链接，不假装能安装
  await page.locator('.admin-update-check').click();
  await page.locator('.admin-update-result[data-tone="new"]').waitFor();
  assert.match(await page.locator('.admin-update-title').innerText(), /app-v999\.0\.0/);
  assert.equal(await page.getByRole('button', { name: '下载并安装' }).count(), 0, '无原生桥不显示安装按钮');
  assert.match(await page.locator('.admin-update-hint').innerText(), /不支持应用内安装/);
  assert.equal(await page.getByRole('link', { name: '查看 release' }).getAttribute('href'), 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/app-v999.0.0');

  // 注入假原生桥后：可安装；成功只提示去系统安装界面点「安装」
  await page.evaluate(() => { window.Capacitor = { Plugins: { AutoloopUpdate: { async downloadAndInstall(arg) { await window.recordInstall(arg); return { started: true }; } } } }; });
  await page.locator('.admin-update-check').click();
  await page.getByRole('button', { name: '下载并安装' }).waitFor();
  await page.getByRole('button', { name: '下载并安装' }).click();
  await page.locator('.admin-update-state').filter({ hasText: '系统安装界面' }).waitFor();
  assert.deepEqual(installCalls, [{ url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v999.0.0/nomoto-v999.0.0.apk', sha256Url: 'https://github.com/halfmoon82/multiagent-autoloop/releases/download/app-v999.0.0/nomoto-v999.0.0.apk.sha256', name: 'nomoto-v999.0.0.apk' }]);

  // 缺 sha256：不可安装并说明原因
  mode = 'no-sha';
  await page.locator('.admin-update-check').click();
  await page.locator('.admin-update-hint').filter({ hasText: '缺少 sha256' }).waitFor();
  assert.equal(await page.getByRole('button', { name: '下载并安装' }).count(), 0);

  // 权限未开：给出具体指引
  mode = 'new';
  await page.evaluate(() => { window.Capacitor.Plugins.AutoloopUpdate.downloadAndInstall = async () => { const e = new Error('x'); e.code = 'UPDATE_NEED_PERMISSION'; throw e; }; });
  await page.locator('.admin-update-check').click();
  await page.getByRole('button', { name: '下载并安装' }).click();
  await page.locator('.admin-update-state').filter({ hasText: '安装未知应用' }).waitFor();

  mode = 'latest';
  await page.locator('.admin-update-check').click();
  await page.locator('.admin-update-result[data-tone="ok"]').waitFor();
  assert.equal(await page.locator('.admin-update-badge').innerText(), '已是最新');
  mode = 'fail';
  await page.locator('.admin-update-check').click();
  await page.locator('.admin-update-result[data-tone="err"]').waitFor();
  assert.equal(await page.locator('.admin-update-badge').innerText(), '检查失败');

  // ---- 新建项目 · AGENTS.md ----
  await page.locator('[data-tab="sessions"]').click();
  await page.locator('.sessions-project-create-btn').click();
  assert.equal(await page.locator('.project-create-deploy').isHidden(), true, '未勾选时不显示子选项');
  assert.equal(await page.locator('#project-create-agents').isChecked(), false);
  await page.locator('#project-create-agents').check();
  assert.equal(await page.locator('.project-create-deploy').isVisible(), true);
  assert.match(await page.locator('.project-create-deploy .hint').innerText(), /须主人批准/);
  await page.locator('#project-create-deploy').check();
  assert.match(await page.locator('.project-create-deploy .hint').innerText(), /直接部署/);
  await page.locator('#project-create-agents').uncheck();
  assert.equal(await page.locator('#project-create-deploy').isChecked(), false, '取消父选项后子选项复位');
  await page.locator('#project-create-agents').check();
  await page.locator('#project-create-deploy').check();
  await page.locator('#project-create-name').fill('app-rules-app');
  await page.locator('.project-create-submit').click();
  await page.locator('.project-create-ok').waitFor();
  const agentsFile = path.join(projectsRoot, 'app-rules-app', 'AGENTS.md');
  assert.equal(existsSync(agentsFile), true);
  assert.match(readFileSync(agentsFile, 'utf8'), /主人已同意直接部署/);

  assert.deepEqual(errors, [], `页面不应有错误：${errors.join(' | ')}`);
});
