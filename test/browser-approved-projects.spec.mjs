// #1064 项目显式登记表三端浏览器回归（网页 1440×900 + Mac deviceMode + 手机 App 402×874）：
// 覆盖顶栏「＋」保留与「管理项目」弹窗、Agent 临时仓库不混入下拉、添加已有项目勾选加入与无候选空态、
// 在途 DAG/会话移出琥珀色确认且移出后不删磁盘文件/刷新不重现、手机 App 远程候选管理与 401 授权失效提示。
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

delete process.env.AGENT_AUTOLOOP_HOME;

const hasBundledChromium = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();
const hasSystemChrome = process.platform === 'darwin'
  && existsSync('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
const channel = process.env.AUTOLOOP_TEST_BROWSER_CHANNEL || (!hasBundledChromium && hasSystemChrome ? 'chrome' : undefined);

const tmp = prefix => realpathSync(mkdtempSync(path.join(tmpdir(), prefix)));
const dataDir = tmp('browser-ap-data-');
const projectsRoot = tmp('browser-ap-proj-');
const profileDir = tmp('browser-ap-profile-');

function initRepo(dir, markerText = 'safe') {
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  writeFileSync(path.join(dir, 'KEEP.txt'), markerText, 'utf8');
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'add', '.'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'], { cwd: dir });
}

const repoMain = path.join(projectsRoot, 'multiagent-autoloop');
const repoLocal = path.join(projectsRoot, 'local');
initRepo(repoMain, 'main-must-survive');
initRepo(repoLocal, 'local-must-survive');

const rulesFile = path.join(dataDir, 'rules.json');
writeFileSync(rulesFile, JSON.stringify({ sources: {}, agents: {}, rules: [] }));

const deviceAuth = createDeviceStore({ file: path.join(dataDir, 'device-auth.json') });
const bound = deviceAuth.bindDevice({
  token: deviceAuth.createBinding('admin').token,
  name: 'Test Phone',
  platform: 'android',
});

const sessionsFake = {
  records: [
    {
      id: 'sess-active-1',
      sessionId: 'acp-1',
      kind: 'scheduling',
      project: repoMain,
      cwd: repoMain,
      status: 'running',
      statusText: '运行中',
      prompt: '调度任务',
      messages: [{ role: 'user', text: '调度任务', at: '2026-12-15T00:00:00Z' }],
      busy: true,
      queue: [],
      queued: [],
      queuedCount: 0,
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
    },
  ],
  async list() { return this.records; },
  async listArchived() { return []; },
};

const dagServiceFake = {
  runs: [{ runId: 'dagrun-active-main', project: repoMain, planId: 'demo', status: 'claimed', createdAt: '2026-12-15T00:00:00Z' }],
  list() { return this.runs; },
  listSlim() { return this.runs; },
  creations() { return []; },
};

const hub = await fakeHub((req, res) => json(res, {
  seq: 1, totals: {}, spending: { today: {} }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [],
}));

const server = createConsoleServer({
  hubUrl: hub.url,
  ownerKey: 'owner-secret',
  host: '127.0.0.1',
  root: dataDir,
  rulesFile,
  projectRoots: [projectsRoot],
  projectsRoot,
  deviceAuth,
  dagService: dagServiceFake,
}, sessionsFake);

const url = await listen(server);
let context;
try {
  context = await chromium.launchPersistentContext(profileDir, {
    ...(channel ? { channel } : {}),
    headless: true,
    viewport: { width: 1440, height: 900 },
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.goto(url);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  // 1. 首次升级已迁移 repoMain 与 repoLocal；此后新 git init 的临时仓库不出现在顶栏下拉与新建会话下拉
  const repoCandidate = path.join(projectsRoot, 'open-factory-demo');
  initRepo(repoCandidate, 'candidate-repo');

  await page.locator('#refresh').click();
  const beforeOptions = await page.evaluate(() => ({
    hasNewBtn: Boolean(document.getElementById('new-project-entry')),
    hasManageBtn: Boolean(document.getElementById('manage-projects-entry')),
    filterNames: [...document.querySelectorAll('#project-filter option')].map(o => o.textContent.trim()),
    sessionNames: [...document.querySelectorAll('#new-session-project option')].map(o => o.textContent.trim()),
  }));
  assert.equal(beforeOptions.hasNewBtn, true, '必须保留顶栏 ＋ 新建项目按钮');
  assert.equal(beforeOptions.hasManageBtn, true, '必须新增顶栏管理项目入口');
  assert.equal(beforeOptions.filterNames.includes('open-factory-demo'), false, '未批准仓库不得进入顶栏项目下拉');
  assert.equal(beforeOptions.sessionNames.includes('open-factory-demo'), false, '未批准仓库不得进入新建会话项目下拉');

  // 2. 打开「管理项目」→「添加已有项目」：无任意路径输入框，勾选 open-factory-demo 加入后进入空态且下拉立即可见
  await page.locator('#manage-projects-entry').click();
  await page.locator('#project-manage-dialog').waitFor({ state: 'visible' });
  assert.match(await page.locator('#project-manage-dialog').innerText(), /已登记项目/);

  await page.locator('#project-manage-dialog [data-action="pm-open-candidates"]').click();
  await page.waitForFunction(() => document.getElementById('project-manage-dialog')?.innerText?.includes('open-factory-demo'));
  const hasTextInput = await page.evaluate(() => Boolean(document.querySelector('#project-manage-dialog input[type="text"]')));
  assert.equal(hasTextInput, false, '候选勾选视图不得提供任意路径文本输入框');

  await page.evaluate(() => {
    const box = [...document.querySelectorAll('#project-manage-dialog input[type="checkbox"][data-candidate-key]')]
      .find(el => !el.disabled);
    box?.click();
  });
  await page.locator('#project-manage-dialog [data-action="pm-import-selected"]').click();
  await page.waitForFunction(() => [...document.querySelectorAll('#project-filter option')].some(o => o.textContent.trim() === 'open-factory-demo'));

  // 再次切到「添加已有项目」验证无未登记候选空态（add-existing-empty）
  await page.locator('#project-manage-dialog [data-action="pm-open-candidates"]').click();
  await page.waitForFunction(() => document.getElementById('project-manage-dialog')?.innerText?.includes('未发现尚未加入的已有 Git 仓库'));
  await page.locator('#project-manage-dialog [data-action="pm-back-list"]').click();

  // 3. 移出有在途 DAG + 会话的 multiagent-autoloop：弹出在途琥珀色提醒与不删文件说明，确认后消失且磁盘文件完好、刷新不重现
  await page.evaluate(target => {
    const btn = [...document.querySelectorAll('#project-manage-dialog [data-action="pm-ask-remove"]')]
      .find(el => el.getAttribute('data-project') === target);
    btn?.click();
  }, repoMain);
  await page.waitForFunction(() => document.getElementById('project-manage-dialog')?.innerText?.includes('在途'));
  const confirmText = await page.locator('#project-manage-dialog').innerText();
  assert.match(confirmText, /不会删除本地文件夹|不删/);
  assert.match(confirmText, /1 条在途 DAG/);

  await page.locator('#project-manage-dialog [data-action="pm-confirm-remove"]').click();
  await page.waitForFunction(target => ![...document.querySelectorAll('#project-filter option')].some(o => o.value === target), repoMain);
  assert.equal(existsSync(path.join(repoMain, 'KEEP.txt')), true, '移出列表后本地文件必须完好');
  assert.equal(existsSync(path.join(repoMain, '.git')), true, '移出列表后 .git 必须完好');

  await page.locator('#project-manage-dialog .js-close-project-manage').first().click();
  await page.locator('#refresh').click();
  await page.waitForTimeout(400);
  const afterRefresh = await page.evaluate(target => ({
    inFilter: [...document.querySelectorAll('#project-filter option')].some(o => o.value === target),
    inNewSession: [...document.querySelectorAll('#new-session-project option')].some(o => o.value === target),
  }), repoMain);
  assert.equal(afterRefresh.inFilter, false, '刷新后已移出项目不得通过会话/规则旧记录自动回流到顶栏筛选');
  assert.equal(afterRefresh.inNewSession, false, '刷新后已移出项目不得出现在新建会话下拉');

  // 3.5 规则路径带末尾斜杠、未登记仓库与无 .git 旧目录：顶栏下拉不重复、不复活幽灵项目
  const staleTry = path.join(dataDir, 'state', 'try');
  mkdirSync(staleTry, { recursive: true });
  writeFileSync(rulesFile, JSON.stringify({
    sources: {}, agents: {},
    rules: [
      { name: 'slash-local', cwd: repoLocal + '/' },
      { name: 'unregistered-main', cwd: repoMain },
      { name: 'stale-try', cwd: staleTry },
    ],
  }));
  await page.goto(url);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  await page.waitForFunction(target => [...document.querySelectorAll('#project-filter option')].some(o => o.value === target), repoLocal);
  const cleanedFilter = await page.evaluate(() => [...document.querySelectorAll('#project-filter option')].map(o => ({ value: o.value, text: o.textContent.trim() })));
  assert.equal(cleanedFilter.filter(o => o.value === repoLocal).length, 1, '带末尾斜杠的规则不得让同一项目在下拉里出现两次');
  assert.equal(cleanedFilter.some(o => o.text.includes(' · ')), false, '单一项目不得因路径写法差异被加上父目录后缀');
  assert.equal(cleanedFilter.some(o => o.value === repoMain), false, '已移出/未登记仓库不得经规则回流');
  assert.equal(cleanedFilter.some(o => o.value === staleTry), false, '无 .git 的旧规则目录不得进入顶栏下拉');

  // 4. 手机 App（402×874）：远程项目管理面板可扫描候选加回 multiagent-autoloop、无路径输入框、设备令牌吊销后 401 提示
  await page.setViewportSize({ width: 402, height: 874 });
  await page.addInitScript(() => {
    let stored;
    window.AutoloopSecureStorage = { async get() { return stored; }, async set(v) { stored = v; }, async remove() { stored = null; } };
    window.AutoloopBiometric = { async verify() { return true; } };
  });

  await page.goto(`${url}/mobile/`);
  const mobileBinding = deviceAuth.createBinding('admin');
  await page.locator('#bind-payload').fill(mobileBinding.qrPayload);
  await page.locator('#bind-submit').click();
  await page.waitForFunction(() => document.getElementById('bind-status')?.textContent?.includes('绑定成功'));
  await page.locator('#unlock').click();
  await page.waitForFunction(() => {
    const main = document.getElementById('app-main');
    return main && !main.hidden && Boolean(document.querySelector('[data-action="open-project-manage"]'));
  });
  await page.evaluate(() => document.querySelector('[data-action="open-project-manage"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('.project-manage-sheet:not([hidden])')));

  const mobileHasPathInput = await page.evaluate(() => Boolean(document.querySelector('.project-manage-sheet input[type="text"]')));
  assert.equal(mobileHasPathInput, false, '手机 App 项目管理面板绝不提供任意路径输入框');

  // 切到候选列表加回刚才移出的 multiagent-autoloop
  await page.evaluate(() => document.querySelector('.project-manage-sheet [data-action="mpm-open-candidates"]')?.click());
  await page.waitForFunction(() => document.querySelector('.project-manage-sheet')?.innerText?.includes('multiagent-autoloop'));
  await page.evaluate(() => {
    const box = [...document.querySelectorAll('.project-manage-sheet input[type="checkbox"][data-candidate-key]')]
      .find(el => !el.disabled);
    box?.click();
  });
  await page.evaluate(() => document.querySelector('.project-manage-sheet [data-action="mpm-import-selected"]')?.click());
  await page.waitForFunction(() => [...document.querySelectorAll('#project-filter option')].some(o => o.textContent.trim() === 'multiagent-autoloop'));

  // 吊销全部设备令牌后重新扫描触发 401 设备授权失效提示
  for (const dev of deviceAuth.listDevices()) {
    if (dev.status === 'authorized') deviceAuth.revokeDevice(dev.id, { type: 'admin' });
  }
  await page.evaluate(() => document.querySelector('.project-manage-sheet [data-action="mpm-rescan"], .project-manage-sheet [data-action="mpm-open-candidates"]')?.click());
  await page.waitForFunction(() => document.querySelector('.project-manage-sheet')?.innerText?.includes('授权已失效'));

  assert.deepEqual(errors, []);
  console.log('PASS browser-approved-projects');
} finally {
  await context?.close().catch(() => {});
  await close(server).catch(() => {});
  await close(hub.server).catch(() => {});
  for (const d of [dataDir, projectsRoot, profileDir]) rmSync(d, { recursive: true, force: true });
}
