// #1626 新建/替换会话冲突文案、错误边界分离与不确定态自动刷新核对浏览器回归：
// 1. 冲突提示文案改为「已有未关闭的（含空闲 / 初始化中 / 出错）」，不再写「已有一个进行中的」；
// 2. SESSION_CREATE_UNCERTAIN / 502 时自动强刷列表按同项目+同类型+创建时间核对：
//    - 后台已建成 -> 自动关闭弹窗并选中切入新会话；
//    - 后台未建成（含早于点击前的旧时间戳反例）-> 保留输入，显示中性核对提示，不报「新会话没建成」；
// 3. 拆分创建与刷新错误边界：POST 成功但随后 refresh() 报错时仍立即关闭弹窗并提示「会话已创建，列表刷新失败请下拉刷新」，不误报「新会话没建成」；
// 4. 覆盖「关闭旧会话并新建（#conflict-replace）」的上述全部边界路径。
// 原子纪律：所有对 2s 轮询区域的 DOM 读写在单个 page.evaluate 内完成（test/browser-atomic-lint 守门）。
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

async function launchBrowser() {
  try { return await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { return chromium.launch({ headless: true }); }
}

export async function runBrowserSessionCreateTests() {
  const root = mkdtempSync(path.join(tmpdir(), 'session-create-ui-'));
  const demoRepo = path.join(root, 'demo-workspace');
  mkdirSync(path.join(demoRepo, '.git'), { recursive: true });
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [] }));

  let seq = 1;
  const makeSession = ({ id, kind = 'normal', project = demoRepo, status = 'idle', prompt = '首轮提示', createdAt = new Date().toISOString() }) => ({
    id,
    sessionId: `acp-${id}`,
    kind,
    agent: 'Codex ACP',
    cwd: project,
    project,
    status,
    statusText: status === 'idle' ? '待命' : '运行中',
    prompt,
    messages: [{ role: 'user', text: prompt, at: createdAt }],
    liveText: '',
    busy: false,
    queue: [],
    queued: [],
    queuedCount: 0,
    createdAt,
    updatedAt: createdAt,
  });

  const sessionsStore = {
    records: [
      makeSession({
        id: 'idle-old-1',
        kind: 'normal',
        status: 'idle',
        prompt: '旧空闲普通会话',
        createdAt: '2026-12-01T00:00:00.000Z',
      }),
    ],
    archived: [],
    closeCalls: [],
    startCalls: [],
    async list() { return this.records; },
    async listArchived() { return this.archived; },
    async close(id) {
      this.closeCalls.push(id);
      const idx = this.records.findIndex(item => item.id === id);
      if (idx >= 0) {
        const [removed] = this.records.splice(idx, 1);
        this.archived.unshift({ ...removed, status: 'closed', closedAt: new Date().toISOString() });
      }
      return { ok: true, id };
    },
    async start({ prompt, project, kind } = {}) {
      this.startCalls.push({ prompt, project, kind });
      const created = makeSession({
        id: `sess-new-${seq++}`,
        kind: kind || 'normal',
        project: project || demoRepo,
        prompt: prompt || '新会话',
      });
      this.records.push(created);
      return created;
    },
    dispose() {},
  };

  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'k',
    rulesFile: path.join(root, 'rules.json'),
    root,
    projectRoots: [root],
  }, sessionsStore);

  let browser;
  try {
    const url = await listen(server);
    browser = await launchBrowser();
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await context.newPage();
    const pageErrors = [];
    page.on('dialog', dialog => dialog.accept());
    page.on('pageerror', err => pageErrors.push(err.message));

    let interceptCreate = null; // null | 'uncertain-created' | 'uncertain-missing' | 'uncertain-stale-only' | 'plain-502-created' | 'network-abort-created' | 'network-abort-missing' | '502-business-error'
    let failRefresh = false;
    let delayRefreshMs = 0;

    await page.route('**/api/scheduling-sessions', async route => {
      const req = route.request();
      if (req.method() === 'POST' && interceptCreate) {
        const mode = interceptCreate;
        interceptCreate = null;
        if (mode === 'network-abort-created' || mode === 'network-abort-missing') {
          if (mode === 'network-abort-created') {
            const payload = JSON.parse(req.postData() || '{}');
            sessionsStore.records.push(makeSession({
              id: 'sess-reconciled-disconnect',
              kind: payload.kind || 'normal',
              project: payload.project || demoRepo,
              prompt: payload.prompt || '断连但后台已建好',
              createdAt: new Date().toISOString(),
            }));
          }
          return route.abort('connectionreset');
        }
        if (mode === '502-business-error') {
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Codex 启动失败：未检测到有效凭据' }),
          });
        }
        if (mode === '502-empty') return route.fulfill({ status: 502, contentType: 'application/json', body: '{}' });
        if (mode === 'uncertain-created' || mode === 'plain-502-created') {
          const payload = JSON.parse(req.postData() || '{}');
          sessionsStore.records.push(makeSession({
            id: mode === 'uncertain-created' ? 'sess-reconciled-1' : 'sess-reconciled-502',
            kind: payload.kind || 'normal',
            project: payload.project || demoRepo,
            prompt: payload.prompt || '不确定态但后台已建好',
            createdAt: new Date().toISOString(),
          }));
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify(mode === 'uncertain-created'
              ? { error: '控制台响应超时或连接中断，会话可能已在后台创建，请先刷新会话列表确认，避免重复创建', code: 'SESSION_CREATE_UNCERTAIN' }
              : { error: 'Bad Gateway' }),
          });
        }
        if (mode === 'uncertain-stale-only') {
          // 列表里出现一条创建时间明显早于点击前的历史遗留会话：不得误当成刚刚新建成功。
          const payload = JSON.parse(req.postData() || '{}');
          sessionsStore.records.push(makeSession({
            id: 'sess-stale-ancient',
            kind: payload.kind || 'normal',
            project: payload.project || demoRepo,
            prompt: '多年前的老会话',
            createdAt: '2025-01-01T00:00:00.000Z',
          }));
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: '连接超时', code: 'SESSION_CREATE_UNCERTAIN' }),
          });
        }
        if (mode === 'uncertain-missing') {
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({ error: '控制台响应超时或连接中断', code: 'SESSION_CREATE_UNCERTAIN' }),
          });
        }
      }
      if (req.method() === 'GET' && failRefresh) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟列表刷新失败' }) });
      }
      return route.continue();
    });
    await page.route('**/api/state', async route => {
      if (delayRefreshMs > 0) {
        const waitMs = delayRefreshMs;
        await new Promise(resolve => setTimeout(resolve, waitMs));
      }
      if (failRefresh) {
        return route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: '模拟状态刷新失败' }) });
      }
      return route.continue();
    });

    await page.goto(url, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => Boolean(document.querySelector('[data-view="sessions"]')), null, { timeout: 10000 });
    await page.evaluate(() => {
      document.querySelector('[data-view="sessions"]')?.click();
      document.querySelector('.session-kind-tabs [data-kind="normal"]')?.click();
    });
    await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="idle-old-1"]')), null, { timeout: 10000 });

    const openDialogAndFill = async ({ prompt, kind = 'normal' }) => {
      await page.evaluate(() => document.getElementById('session-new')?.click());
      await page.waitForFunction(() => Boolean(document.getElementById('new-session-dialog')?.open), null, { timeout: 5000 });
      await page.evaluate(({ repo, text, k }) => {
        const select = document.getElementById('new-session-project');
        select.value = repo;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        const input = document.getElementById('new-session-request');
        input.value = text;
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector(`[data-type-override="${k}"]`)?.click();
      }, { repo: demoRepo, text: prompt, k: kind });
    };

    // 1) 冲突文案：必须明确「已有未关闭的（含空闲 / 初始化中 / 出错）」，不再写「已有一个进行中的」。
    await openDialogAndFill({ prompt: '核对 2.6.3 回归问题', kind: 'normal' });
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => {
      const box = document.getElementById('new-session-conflict');
      return Boolean(box && !box.hidden);
    }, null, { timeout: 5000 });
    const conflictText = await page.evaluate(() => document.getElementById('new-session-conflict-text')?.textContent || '');
    assert.ok(conflictText.includes('已有未关闭的普通会话'), `冲突文案应包含「已有未关闭的普通会话」，实际：${conflictText}`);
    assert.ok(conflictText.includes('空闲') && conflictText.includes('初始化中') && conflictText.includes('出错'), `冲突文案应说明空闲/初始化中/出错，实际：${conflictText}`);
    assert.equal(conflictText.includes('已有一个进行中的'), false, `冲突文案不得再写「已有一个进行中的」：${conflictText}`);
    await page.evaluate(async () => { (await import('/i18n.mjs')).setLang('en'); document.getElementById('create-session')?.click(); });
    assert.match(await page.evaluate(() => document.getElementById('new-session-conflict-text')?.textContent || ''), /already has an open.*including idle, initializing, or error states/);
    await page.evaluate(async () => { (await import('/i18n.mjs')).setLang('zh'); document.getElementById('create-session')?.click(); });

    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('en'));
    interceptCreate = '502-empty';
    await page.evaluate(() => document.getElementById('conflict-replace')?.click());
    await page.waitForFunction(() => Boolean(document.getElementById('new-session-error')?.textContent?.includes('creation is unconfirmed')), null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => document.getElementById('new-session-request').value), '核对 2.6.3 回归问题');
    await page.evaluate(async () => (await import('/i18n.mjs')).setLang('zh'));

    // 2) 冲突替换遇到 SESSION_CREATE_UNCERTAIN 且刷新后未见新会话 -> 保留弹窗与输入，显示中性核对提示，不误报「新会话没建成」。
    interceptCreate = 'uncertain-missing';
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => {
      const err = document.getElementById('new-session-error');
      return Boolean(err && !err.hidden && err.textContent.includes('创建结果暂未确认'));
    }, null, { timeout: 10000 });
    const uncertainMissing = await page.evaluate(() => ({
      dialogOpen: Boolean(document.getElementById('new-session-dialog')?.open),
      errorText: document.getElementById('new-session-error')?.textContent || '',
      promptValue: document.getElementById('new-session-request')?.value || '',
    }));
    assert.equal(uncertainMissing.dialogOpen, true, '结果未确认且列表未查到新会话时弹窗应保持打开');
    assert.equal(uncertainMissing.promptValue, '核对 2.6.3 回归问题', '弹窗应保留用户输入草稿');
    assert.ok(uncertainMissing.errorText.includes('创建结果暂未确认'), `应显示中性核对提示，实际：${uncertainMissing.errorText}`);
    assert.ok(uncertainMissing.errorText.includes('已自动刷新') && uncertainMissing.errorText.includes('核实'), `应告知已自动刷新并请先核实：${uncertainMissing.errorText}`);
    assert.equal(uncertainMissing.errorText.includes('新会话没建成'), false, `不确定态严禁误报「新会话没建成」：${uncertainMissing.errorText}`);

    // 3) 反例：不确定态刷新后列表里只有早于点击前的旧时间戳会话 -> 不得误判为刚建好的新会话。
    interceptCreate = 'uncertain-stale-only';
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-stale-ancient"]')), null, { timeout: 10000 });
    await page.waitForFunction(() => {
      const err = document.getElementById('new-session-error');
      return Boolean(err && !err.hidden && err.textContent.includes('创建结果暂未确认'));
    }, null, { timeout: 10000 });
    assert.equal(await page.evaluate(() => Boolean(document.getElementById('new-session-dialog')?.open)), true, '早于点击前的旧时间戳会话不得触发自动关窗切入');
    // 清掉旧时间戳反例，并同步刷新前端状态避免残留本地冲突拦截步骤 4。
    sessionsStore.records = sessionsStore.records.filter(item => item.id !== 'sess-stale-ancient');
    await page.evaluate(() => document.querySelector('#new-session-dialog .js-close-new-session')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 5000 });
    await page.evaluate(() => document.getElementById('refresh')?.click());
    await page.waitForFunction(() => !document.querySelector('#session-items .session-item[data-session="sess-stale-ancient"]'), null, { timeout: 10000 });

    // 4) 新建遇到 SESSION_CREATE_UNCERTAIN 且刷新后新会话已存在 -> 自动关闭弹窗并切入选中新会话。
    await openDialogAndFill({ prompt: '不确定态自动切入核对', kind: 'normal' });
    interceptCreate = 'uncertain-created';
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('#session-items .session-item.active')?.dataset.session === 'sess-reconciled-1', null, { timeout: 10000 });

    // 5) 冲突替换遇到普通 502 且后台已建好 -> 同样自动刷新核对并关窗切入新会话。
    await openDialogAndFill({ prompt: '普通 502 冲突替换自动切入', kind: 'normal' });
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => Boolean(document.getElementById('new-session-conflict') && !document.getElementById('new-session-conflict').hidden), null, { timeout: 5000 });
    interceptCreate = 'plain-502-created';
    await page.evaluate(() => document.getElementById('conflict-replace')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('#session-items .session-item.active')?.dataset.session === 'sess-reconciled-502', null, { timeout: 10000 });

    // 6) POST 成功但随后的 refresh() 报错 -> 仍立即关闭弹窗，提示「会话已创建，列表刷新失败请下拉刷新」，绝不误报「新会话没建成」。
    await openDialogAndFill({ prompt: '创建成功但刷新失败测试', kind: 'normal' });
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => Boolean(document.getElementById('new-session-conflict') && !document.getElementById('new-session-conflict').hidden), null, { timeout: 5000 });
    failRefresh = true;
    await page.evaluate(() => document.getElementById('conflict-replace')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 10000 });
    await page.waitForFunction(() => {
      const toast = document.getElementById('toast');
      return Boolean(toast && !toast.hidden && toast.textContent.includes('列表刷新失败'));
    }, null, { timeout: 10000 });
    const afterRefreshFail = await page.evaluate(() => ({
      dialogOpen: Boolean(document.getElementById('new-session-dialog')?.open),
      toast: document.getElementById('toast')?.textContent || '',
      dialogError: document.getElementById('new-session-error')?.textContent || '',
    }));
    assert.equal(afterRefreshFail.dialogOpen, false, 'POST 成功后即使 refresh 抛错也必须关闭弹窗');
    assert.ok(afterRefreshFail.toast.includes('会话已创建') && afterRefreshFail.toast.includes('列表刷新失败'), `应提示列表刷新失败请下拉刷新，实际：${afterRefreshFail.toast}`);
    assert.equal(afterRefreshFail.dialogError.includes('新会话没建成'), false, '绝不可误报新会话没建成');
    failRefresh = false;

    // 7) P1-2 回归：网络断连 TypeError（无 status/code，如 Failed to fetch）且后台未建好 -> 走自动核对并显示中性核对提示，绝不误报「新会话没建成」。
    await openDialogAndFill({ prompt: '网络断连核对-未建成', kind: 'normal' });
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => Boolean(document.getElementById('new-session-conflict') && !document.getElementById('new-session-conflict').hidden), null, { timeout: 5000 });
    interceptCreate = 'network-abort-missing';
    await page.evaluate(() => document.getElementById('conflict-replace')?.click());
    await page.waitForFunction(() => {
      const err = document.getElementById('new-session-error');
      return Boolean(err && !err.hidden && err.textContent.trim().length > 0);
    }, null, { timeout: 10000 });
    const disconnectMissing = await page.evaluate(() => ({
      dialogOpen: Boolean(document.getElementById('new-session-dialog')?.open),
      errorText: document.getElementById('new-session-error')?.textContent || '',
      promptValue: document.getElementById('new-session-request')?.value || '',
    }));
    assert.equal(disconnectMissing.dialogOpen, true, '网络断连未查到新会话时弹窗应保持打开');
    assert.equal(disconnectMissing.promptValue, '网络断连核对-未建成', '网络断连后应保留用户输入草稿');
    assert.ok(disconnectMissing.errorText.includes('创建结果暂未确认'), `网络断连 TypeError 应走不确定态中性核对提示，实际：${disconnectMissing.errorText}`);
    assert.equal(disconnectMissing.errorText.includes('新会话没建成'), false, `网络断连绝不可误报「新会话没建成」：${disconnectMissing.errorText}`);

    // 8) P1-2 回归：网络断连 TypeError（无 status/code）但后台已建好 -> 自动刷新核对并关窗切入新会话。
    interceptCreate = 'network-abort-created';
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 10000 });
    await page.waitForFunction(() => document.querySelector('#session-items .session-item.active')?.dataset.session === 'sess-reconciled-disconnect', null, { timeout: 10000 });

    // 9) P1-2 反例回归：502 返回明确业务 JSON 错误（如 Codex 启动失败）且后台未建成 -> 如实展示具体业务错误，不掩盖为不确定态。
    await openDialogAndFill({ prompt: '502 明确业务错误反例', kind: 'normal' });
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => Boolean(document.getElementById('new-session-conflict') && !document.getElementById('new-session-conflict').hidden), null, { timeout: 5000 });
    interceptCreate = '502-business-error';
    await page.evaluate(() => document.getElementById('conflict-replace')?.click());
    await page.waitForFunction(() => {
      const err = document.getElementById('new-session-error');
      return Boolean(err && !err.hidden && err.textContent.trim().length > 0);
    }, null, { timeout: 10000 });
    const biz502 = await page.evaluate(() => ({
      dialogOpen: Boolean(document.getElementById('new-session-dialog')?.open),
      errorText: document.getElementById('new-session-error')?.textContent || '',
    }));
    assert.equal(biz502.dialogOpen, true, '502 明确业务失败时弹窗应保持打开');
    assert.ok(biz502.errorText.includes('Codex 启动失败：未检测到有效凭据'), `502 明确业务 JSON 错误应如实透出，实际：${biz502.errorText}`);
    assert.equal(biz502.errorText.includes('创建结果暂未确认'), false, `502 明确业务 JSON 错误不应伪装为不确定态：${biz502.errorText}`);

    // 10) 回归：POST 成功后在 refresh() 尚未返回前关闭弹窗时，#toast 必须已同步可见（避免关窗与刷新之间出现无反馈空窗 / browser.spec.mjs 竞态）。
    await page.evaluate(() => document.querySelector('#new-session-dialog .js-close-new-session')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 5000 });
    await openDialogAndFill({ prompt: '慢刷新下立即展示创建成功 toast', kind: 'scheduling' });
    await page.evaluate(() => {
      const toast = document.getElementById('toast');
      if (toast) { toast.hidden = true; toast.textContent = ''; }
    });
    delayRefreshMs = 600;
    await page.evaluate(() => document.getElementById('create-session')?.click());
    await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 5000 });
    const immediateToast = await page.evaluate(() => {
      const toast = document.getElementById('toast');
      return {
        visible: Boolean(toast && !toast.hidden),
        text: toast?.textContent || '',
      };
    });
    delayRefreshMs = 0;
    assert.equal(immediateToast.visible, true, 'POST 成功后关闭弹窗瞬间必须立即展示创建确认 toast，不得等待 refresh 完成');
    assert.ok(immediateToast.text.includes('调度会话已创建'), `关窗瞬间 toast 必须包含「调度会话已创建」，实际：${immediateToast.text}`);
    await page.waitForFunction(() => document.querySelector('.session-kind-tabs [data-kind="scheduling"]')?.getAttribute('aria-selected') === 'true', null, { timeout: 10000 });

    assert.deepEqual(pageErrors, [], `不得产生页面错误：${pageErrors.join('; ')}`);
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await context.close();
    console.log('PASS browser-session-create: 冲突文案(未关闭/空闲/初始化中/出错) + SESSION_CREATE_UNCERTAIN/502 自动核对切入/中性提示 + POST 成功刷新失败仍关窗');
  } finally {
    await browser?.close();
    await close(server);
    await close(hub.server);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runBrowserSessionCreateTests();
}
