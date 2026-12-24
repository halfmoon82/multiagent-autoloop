import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const bundled = existsSync(chromium.executablePath());
const installedChrome = process.platform === 'darwin' && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const skip = bundled || installedChrome ? false : '未安装 Chromium 或 Chrome';

// 假 gh：本地裸仓库充当远端，不联网、不碰真实 GitHub 账号。mode 可切换 ok / not-logged-in。
function makeGh(base, state) {
  return async (args, { cwd } = {}) => {
    state.calls.push(args);
    if (state.mode === 'not-logged-in') { const error = new Error('gh auth login'); error.stderr = 'To get started with GitHub CLI, please run: gh auth login'; throw error; }
    if (args[0] === 'repo' && args[1] === 'view') return JSON.stringify({ visibility: state.visibility || 'PRIVATE' });
    state.visibility = args.includes('--public') ? 'PUBLIC' : 'PRIVATE';
    const name = args[2]; const bare = path.join(base, `${name}.git`);
    execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
    execFileSync('git', ['remote', 'add', 'origin', bare], { cwd });
    return `https://github.com/tester/${name}\n`;
  };
}

test('新建项目：打开面板 → 输入 → 实时预览 → 创建 → 就地选中；远端失败给出重试', { skip }, async t => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pc-browser-data-')));
  const projectsRoot = realpathSync(mkdtempSync(path.join(tmpdir(), 'pc-browser-proj-')));
  const remotes = realpathSync(mkdtempSync(path.join(tmpdir(), 'pc-browser-remote-')));
  const rulesFile = path.join(root, 'rules.json'); writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));
  writeFileSync(path.join(root, 'config.json'), '{}');
  const ghState = { mode: 'ok', calls: [] };
  const sessions = { async list() { return []; }, async listArchived() { return []; } };
  const hub = await fakeHub((req, res) => json(res, req.url === '/v1/state' ? { runs: [], cards: [], lines: [], spending: {}, totals: {} } : { ok: true }));
  const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'secret', host: '127.0.0.1', root, rulesFile, projectRoots: [projectsRoot], projectsRoot, projectCreateGh: makeGh(remotes, ghState) }, sessions);
  const url = await listen(server); const browser = await chromium.launch({ headless: true, ...(bundled ? {} : { channel: 'chrome' }) });
  t.after(async () => { await browser.close(); await close(server); await close(hub.server); for (const dir of [root, projectsRoot, remotes]) rmSync(dir, { recursive: true, force: true }); });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error' && /content security policy/i.test(msg.text())) errors.push(msg.text()); });
  await page.goto(url);
  await page.waitForSelector('#new-project-entry');

  // 入口是纯图标按钮：无文字标签，只有 aria-label/title
  const entry = await page.evaluate(() => { const button = document.getElementById('new-project-entry'); return { text: button.textContent.trim(), aria: button.getAttribute('aria-label'), title: button.title }; });
  assert.equal(entry.text, '＋'); assert.equal(entry.aria, '新建项目'); assert.equal(entry.title, '新建项目');

  await page.locator('#new-project-entry').click();
  assert.equal(await page.evaluate(() => document.getElementById('project-create-dialog').open), true);
  assert.equal(await page.locator('#project-create-submit').isDisabled(), true, '空名称不可提交');

  // 实时 kebab-case 校验
  await page.locator('#project-create-name').fill('Bad_Name');
  assert.match(await page.locator('#project-create-preview').innerText(), /字母、数字/);
  assert.equal(await page.locator('#project-create-submit').isDisabled(), true);

  // 合法名称：本地路径与远端地址实时预览
  await page.locator('#project-create-name').fill('fresh-tool');
  await page.waitForFunction(rootPath => document.getElementById('project-create-preview')?.innerText?.includes(rootPath), projectsRoot);
  const preview = await page.locator('#project-create-preview').innerText();
  assert.ok(preview.includes(`将创建：${projectsRoot}/fresh-tool`), preview);
  assert.ok(preview.includes('GitHub 私有仓库 fresh-tool'), preview);
  assert.equal(await page.locator('#project-create-submit').isDisabled(), false);

  await page.locator('#project-create-name').press('Enter');
  assert.equal(existsSync(path.join(projectsRoot, 'fresh-tool')), false, '回车不得触发创建');

  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-ok').waitFor({ state: 'visible' });
  assert.match(await page.locator('#project-create-ok').innerText(), /创建成功.*fresh-tool/);
  assert.ok(existsSync(path.join(projectsRoot, 'fresh-tool', '.git')));
  assert.ok(existsSync(path.join(remotes, 'fresh-tool.git')));
  // 就地插入下拉并选中（单次 evaluate，避开 2 秒整块重建）。筛选值是项目规范路径（#460 起同名项目靠路径区分），显示文本才是项目名。
  const freshPath = path.join(projectsRoot, 'fresh-tool');
  await page.waitForFunction(expected => { const select = document.getElementById('project-filter'); return select.value === expected && [...select.options].some(option => option.value === expected && option.textContent === 'fresh-tool'); }, freshPath);
  // 成功后面板自动关闭，再次刷新轮询后选中仍保持
  await page.waitForFunction(() => !document.getElementById('project-create-dialog').open, null, { timeout: 5000 });
  await page.waitForTimeout(2500);
  assert.equal(await page.evaluate(() => document.getElementById('project-filter').value), freshPath);

  await page.locator('#new-project-entry').click();
  assert.equal(await page.locator('input[name="project-create-visibility"][value="private"]').isChecked(), true, '每次打开默认私有');
  await page.locator('#project-create-name').fill('我的Project');
  assert.equal(await page.locator('#project-create-submit').isDisabled(), true, '中文本地名称未填合法远端名时不可提交');
  await page.locator('#project-create-repo-name').fill('MyProject');
  await page.locator('input[name="project-create-visibility"][value="public"]').check();
  assert.match(await page.locator('#project-create-preview').innerText(), /GitHub 公开仓库 MyProject/);
  await page.locator('#project-create-repo-name').press('Enter');
  assert.equal(existsSync(path.join(projectsRoot, '我的Project')), false, '远端名称框回车不得触发创建');
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-ok').waitFor({ state: 'visible' });
  assert.ok(existsSync(path.join(remotes, 'MyProject.git')));
  assert.equal(ghState.visibility, 'PUBLIC');
  await page.waitForFunction(() => !document.getElementById('project-create-dialog').open, null, { timeout: 5000 });

  // 同名：就地提示，不产生半截目录
  await page.locator('#new-project-entry').click();
  await page.locator('#project-create-name').fill('fresh-tool');
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#project-create-error').innerText(), /同名文件夹已存在/);
  assert.equal(await page.locator('#project-create-retry').isHidden(), true, '本地失败不给重试入口');

  // 远端失败：保留本地、显示重试入口；修复后重试成功
  ghState.mode = 'not-logged-in';
  await page.locator('#project-create-name').fill('remote-later');
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-error').waitFor({ state: 'visible' });
  assert.match(await page.locator('#project-create-error').innerText(), /gh 未登录.*本地仓库已建好并保留/s);
  assert.ok(existsSync(path.join(projectsRoot, 'remote-later', '.git')));
  await page.locator('#project-create-retry').waitFor({ state: 'visible' });
  ghState.mode = 'ok';
  await page.locator('#project-create-retry').click();
  await page.locator('#project-create-ok').waitFor({ state: 'visible' });
  assert.ok(existsSync(path.join(remotes, 'remote-later.git')));
  const remoteLaterPath = path.join(projectsRoot, 'remote-later');
  await page.waitForFunction(expected => document.getElementById('project-filter').value === expected, remoteLaterPath);

  await page.waitForFunction(() => !document.getElementById('project-create-dialog').open);
  const ghCalls = ghState.calls.length;
  const secondTab = await browser.newPage();
  await secondTab.goto(url);
  await secondTab.waitForFunction(() => Array.from(document.querySelectorAll('#project-filter option')).some(option => option.textContent === 'fresh-tool'));
  await page.locator('[data-view="admin"]').click();
  await page.locator('[data-admin-pane="admin-environment"]').click();
  await page.getByRole('switch', { name: '仅使用本地 Git' }).click();
  await page.waitForFunction(() => document.getElementById('project-local-only').getAttribute('aria-checked') === 'true');
  await page.locator('#new-project-entry').click();
  await page.locator('#project-create-name').fill('本地新项目');
  assert.equal(await page.locator('#project-create-repo-name').isHidden(), true);
  assert.doesNotMatch(await page.locator('#project-create-preview').innerText(), /GitHub/);
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-ok').waitFor({ state: 'visible' });
  assert.match(await page.locator('#project-create-ok').innerText(), /本地 Git 仓库已创建/);
  const localPath = path.join(projectsRoot, '本地新项目');
  assert.equal(execFileSync('git', ['remote'], { cwd: localPath, encoding: 'utf8' }).trim(), '');
  assert.equal(ghState.calls.length, ghCalls);
  await secondTab.locator('#new-project-entry').click();
  await secondTab.locator('#project-create-repo-name').waitFor({ state: 'hidden' });
  await secondTab.locator('#project-create-name').fill('另一页本地项目');
  assert.equal(await secondTab.locator('#project-create-submit').isEnabled(), true);
  await secondTab.close();

  // 页面里的项目名只以文本渲染：名称校验保证无法注入标记
  assert.deepEqual(errors, []);
});
