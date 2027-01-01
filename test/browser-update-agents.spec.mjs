// 网页端「软件更新」与「新建项目 · AGENTS.md 初始化」浏览器回归：假 Hub + 假 GitHub + 假 gh，不联网、不碰真实仓库。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
const root = tmp('upd-data-');
const projectsRoot = tmp('upd-proj-');
const remotes = tmp('upd-remote-');
const profile = tmp('upd-profile-');
writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {}, sources: {} }));
mkdirSync(path.join(projectsRoot, 'seed', '.git'), { recursive: true });
const kernel = path.join(root, 'app'); mkdirSync(kernel);
const kgit = (...args) => execFileSync('git', args, { cwd: kernel, stdio: 'ignore' });
kgit('init'); kgit('config', 'user.name', 'Test'); kgit('config', 'user.email', 'test@example.test');
writeFileSync(path.join(kernel, 'file'), 'test'); kgit('add', 'file'); kgit('commit', '-m', 'init'); kgit('tag', 'v1.0.0'); kgit('remote', 'add', 'origin', 'https://github.com/KKKKhazix/agent-autoloop.git');
const snapshot = { seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 }, spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
const hub = await fakeHub((req, res) => json(res, req.url.startsWith('/v1/state') ? snapshot : {}));
const sessions = { async list() { return []; }, async listArchived() { return []; }, async restoreFromHub() {}, dispose() {} };
const fakeGh = async args => {
  if (args[0] === 'repo' && args[1] === 'view') return '{"visibility":"PRIVATE"}\n';
  const name = args[2]; const bare = path.join(remotes, `${name}.git`);
  execFileSync('git', ['init', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['remote', 'add', 'origin', bare], { cwd: args[args.indexOf('--source') + 1] });
  return `https://github.com/tester/${name}\n`;
};
let mode = 'new';
const rel = tag => ({ tag_name: tag, html_url: `https://github.com/halfmoon82/multiagent-autoloop/releases/tag/${tag}`, body: '修复若干问题', draft: false, prerelease: false, assets: [] });
const updateFetch = async url => {
  if (mode === 'fail') throw new Error('offline');
  if (String(url).includes('KKKKhazix')) return { ok: true, json: async () => [rel(mode === 'new' ? 'v2.0.0' : 'v1.0.0')] };
  return { ok: true, json: async () => (mode === 'new' ? [rel('v999.0.0'), rel('app-v999.0.0')] : [rel('v0.0.1')]) };
};
const server = createConsoleServer({ hubUrl: hub.url, ownerKey: 'k', rulesFile: path.join(root, 'rules.json'), root, projectRoots: [projectsRoot], projectsRoot, projectCreateGh: fakeGh, updateFetch }, sessions);
const url = await listen(server);
let context;
try {
  context = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, viewport: { width: 1440, height: 1000 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: url });
  const page = await context.newPage(); const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.goto(url);

  // ---- 软件更新 ----
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('.admin-subnav a[data-admin-pane="admin-updates"]').click();
  assert.equal(await page.locator('#admin-updates').isVisible(), true);
  assert.equal(await page.locator('#update-badge').textContent(), '未检查');

  await page.locator('#update-check').click();
  await page.locator('#update-result.new').waitFor();
  assert.equal(await page.locator('#update-badge').textContent(), '有新版本');
  assert.match(await page.locator('.update-title').textContent(), /v999\.0\.0/);
  assert.match(await page.locator('.update-command').textContent(), /git merge --ff-only v999\.0\.0/);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.waitForFunction(() => document.querySelector('#update-badge')?.textContent === 'New version available', null, { timeout: 5000 });
  assert.match(await page.locator('.update-title').textContent(), /v999\.0\.0/);
  assert.equal(await page.getByRole('button', { name: 'Hand to a session' }).count(), 1);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  for (const name of ['复制更新命令', '交给会话处理', '查看 release']) assert.equal(await page.getByText(name, { exact: true }).count(), 1, name);
  assert.equal(await page.getByRole('link', { name: '查看 release' }).getAttribute('href'), 'https://github.com/halfmoon82/multiagent-autoloop/releases/tag/v999.0.0');
  await page.getByRole('button', { name: '复制更新命令' }).click();
  await page.getByRole('button', { name: '已复制' }).waitFor();
  assert.equal(
    await page.evaluate(() => navigator.clipboard.readText()),
    'git fetch https://github.com/halfmoon82/multiagent-autoloop.git main --tags\ngit checkout main\ngit merge --ff-only v999.0.0\nnpm install',
  );

  // 交给会话处理：只打开新建会话对话框并预填，不创建会话
  const before = (await (await fetch(`${url}/api/scheduling-sessions`)).json());
  await page.getByRole('button', { name: '交给会话处理' }).click();
  await page.locator('#new-session-dialog[open]').waitFor();
  const prompt = await page.locator('#new-session-request').inputValue();
  assert.match(prompt, /更新到 v999\.0\.0 并重启/);
  assert.match(prompt, /https:\/\/github\.com\/halfmoon82\/multiagent-autoloop\/releases\/tag\/v999\.0\.0/);
  assert.match(prompt, /重启前先向我确认/);
  assert.equal(await page.locator('[data-type-override="normal"]').getAttribute('aria-pressed'), 'true', '预选普通会话');
  assert.match(await page.locator('#classification-title').textContent(), /普通会话 · 手动指定/);
  const after = (await (await fetch(`${url}/api/scheduling-sessions`)).json());
  assert.deepEqual(after, before, '点按钮不得自动创建会话');
  await page.locator('#new-session-dialog .js-close-new-session').first().click();

  // 打开新建会话会切到「会话」视图（与现有入口一致）；回到管理后台继续验证其余状态
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('.admin-subnav a[data-admin-pane="admin-updates"]').click();
  mode = 'latest';
  await page.locator('#update-check').click();
  await page.locator('#update-result.ok').waitFor();
  assert.equal(await page.locator('#update-badge').textContent(), '已是最新');
  mode = 'fail';
  await page.locator('#update-check').click();
  await page.locator('#update-result.err').waitFor();
  assert.equal(await page.locator('#update-badge').textContent(), '检查失败');
  assert.equal(await page.locator('#update-result').getByRole('button', { name: '重试' }).count(), 1);

  // Hub 检查：只读，交给会话预填维护要求，不创建会话。
  mode = 'new';
  await page.locator('#hub-update-check').click();
  await page.locator('#hub-update-result.new').waitFor();
  assert.equal(await page.locator('#hub-update-badge').textContent(), '有新版本');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  assert.match(await page.locator('#hub-update-result').textContent(), /Hub version.*v2\.0\.0.*current/i);
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));
  await page.locator('#hub-update-result').getByRole('button', { name: '交给会话处理' }).click();
  await page.locator('#new-session-dialog[open]').waitFor();
  const hubPrompt = await page.locator('#new-session-request').inputValue();
  for (const text of ['v2.0.0', '接线', '备份', '回退', '活跃', '授权']) assert.ok(hubPrompt.includes(text), text);
  assert.deepEqual(await (await fetch(`${url}/api/scheduling-sessions`)).json(), before);
  await page.locator('#new-session-dialog .js-close-new-session').first().click();
  await page.getByRole('button', { name: '管理后台', exact: true }).click();
  await page.locator('.admin-subnav a[data-admin-pane="admin-updates"]').click();
  mode = 'latest'; await page.locator('#hub-update-check').click(); await page.locator('#hub-update-result.ok').waitFor();
  mode = 'fail'; await page.locator('#hub-update-check').click(); await page.locator('#hub-update-result.err').waitFor();
  await page.route('**/api/hub-update-check', route => route.fulfill({ status: 200, contentType: 'application/json', body: '{' }));
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('#hub-update-check').click();
  await page.waitForFunction(() => document.querySelector('#hub-update-result')?.textContent.includes('Cannot reach the console'));
  assert.match(await page.locator('#hub-update-result').textContent(), /Cannot reach the console/i);
  await page.unroute('**/api/hub-update-check');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

  // ---- 新建项目 · AGENTS.md ----
  await page.locator('#new-project-entry').click();
  assert.equal(await page.locator('#project-create-deploy-box').isHidden(), true, '未勾选时不显示子选项');
  assert.equal(await page.locator('#project-create-agents').isChecked(), false);
  await page.locator('#project-create-agents').check();
  assert.equal(await page.locator('#project-create-deploy-box').isVisible(), true);
  assert.match(await page.locator('#project-create-deploy-hint').textContent(), /须主人批准/);
  await page.locator('#project-create-deploy').check();
  assert.match(await page.locator('#project-create-deploy-hint').textContent(), /直接部署/);
  await page.locator('#project-create-agents').uncheck();
  assert.equal(await page.locator('#project-create-deploy').isChecked(), false, '取消父选项后子选项复位');
  await page.locator('#project-create-agents').check();
  await page.locator('#project-create-name').fill('ui-rules-app');
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-ok').waitFor();
  const agentsFile = path.join(projectsRoot, 'ui-rules-app', 'AGENTS.md');
  assert.equal(existsSync(agentsFile), true);
  assert.match(readFileSync(agentsFile, 'utf8'), /部署须主人批准/);

  // 不勾选：行为与现状一致
  await page.waitForFunction(() => !document.querySelector('#project-create-dialog[open]'), null, { timeout: 5000 }).catch(() => {});
  await page.locator('#new-project-entry').click();
  assert.equal(await page.locator('#project-create-agents').isChecked(), false, '再次打开恢复未勾选');
  await page.locator('#project-create-name').fill('ui-plain-app');
  await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
  await page.locator('#project-create-submit').click();
  await page.locator('#project-create-ok').waitFor();
  assert.match(await page.locator('#project-create-ok').textContent(), /Created.*private.*ui-plain-app/i);
  assert.equal(existsSync(path.join(projectsRoot, 'ui-plain-app', 'AGENTS.md')), false);

  assert.deepEqual(errors, [], `页面不应有控制台错误：${errors.join(' | ')}`);
  console.log('browser-update-agents: ok');
} finally {
  await context?.close();
  await close(server); await close(hub.server);
}
