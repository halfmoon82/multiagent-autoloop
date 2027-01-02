// NotebookLM 插件浏览器回归：
// 1) 用插件自带原生 CDP 客户端 + BrowserManager 驱动无头 Chrome 在本地假 Notebook 页面上跑真实 DOM 流程；
// 2) 在真实控制台 UI 的严格沙箱 iframe 中验证内置卡添加、握手、知情同意、5 开关、jobs 状态与填入输入框。
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { NotebookBrowserManager, findChromeExecutable } from '../src/plugins/notebooklm/browser-manager.mjs';
import { CdpSession, createTarget } from '../src/plugins/notebooklm/cdp-client.mjs';
import {
  addSource,
  askQuestion,
  assertLoggedIn,
  createPageJobRunner,
  openNotebook,
  runDeepResearch,
  runFastResearch,
  runStudioMindmap,
  studioReport,
  STUDIO_REPORT_ANCHORS,
} from '../src/plugins/notebooklm/notebook-page.mjs';
import { JobStore } from '../src/plugins/notebooklm/jobs.mjs';
import { loadSettings, saveSettings } from '../src/plugins/notebooklm/policy.mjs';
import { createConsoleServer } from '../src/server.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const repoRoot = process.cwd();
mkdirSync(path.join(repoRoot, '.tmp'), { recursive: true });
const workDir = mkdtempSync(path.join(repoRoot, '.tmp', 'nb-browser-test-'));

function mockNotebookHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
  body{font-family:sans-serif;margin:16px} .row{display:flex;gap:8px;margin:8px 0}
  textarea{display:block;margin:6px 0;width:360px;height:54px} [hidden]{display:none!important}
  </style></head><body>
  <input class="title-input" value="未命名笔记本" style="width:280px">
  <div class="row">
    <button id="add-source-btn">添加来源</button>
    <button id="mode-btn">Fast Research</button>
  </div>
  <div id="source-tiles" hidden><button id="tile-web">网站</button><button id="tile-text">复制的文字</button><input type="file" id="file-input" style="display:none"></div>
  <div role="dialog" id="stale-dialog">${'历史残留弹窗内容不属于本次深度报告。'.repeat(30)}</div>
  <div id="mode-menu" hidden><div role="menuitem" id="mi-fast">Fast Research</div><div role="menuitem" id="mi-deep">Deep Research</div></div>
  <div id="url-form" hidden><textarea aria-label="输入网址"></textarea><button class="insert-btn" data-kind="url">插入</button></div>
  <div id="text-form" hidden><textarea aria-label="粘贴的文字" class="copied-text-input-textarea"></textarea><button class="insert-btn" data-kind="text">插入</button></div>
  <textarea id="search-box" aria-label="基于输入的查询发现来源"></textarea>
  <button id="search-submit">arrow_forward</button>
  <div id="search-results"></div>
  <div id="sources" class="source-list"></div>
  <textarea class="query-box-input" aria-label="查询框" placeholder="查询框"></textarea>
  <div id="ready-flag"></div>
  <div id="answers"></div>
  <div class="studio-row"><button id="studio-mm">思维导图</button><button id="studio-report">报告</button></div>
  <div id="studio-area"></div>
  <script>
    window.__deleted = false;
    window.__reportConfirmClicked = false;
    window.__uploadedFiles = [];
    const $ = s => document.querySelector(s);
    $('#file-input').addEventListener('change', e => {
      for (const f of e.target.files || []) window.__uploadedFiles.push(f.name);
      const item = document.createElement('div'); item.className = 'source-list-item';
      item.textContent = '本地文件 ' + (e.target.files?.[0]?.name || '');
      $('#sources').append(item);
    });
    $('#add-source-btn').onclick = () => { $('#source-tiles').hidden = false; };
    const openTextTile = () => { $('#source-tiles').hidden = false; };
    $('#tile-web').onclick = () => { $('#url-form').hidden = false; };
    $('#tile-text').onclick = () => { $('#text-form').hidden = false; };
    document.querySelectorAll('.insert-btn').forEach(btn => btn.onclick = () => {
      const item = document.createElement('div'); item.className = 'source-list-item'; item.textContent = '来源 ' + (document.querySelectorAll('.source-list-item').length + 1);
      $('#sources').append(item);
      $('#url-form').hidden = true; $('#text-form').hidden = true;
    });
    $('#mode-btn').onclick = () => { $('#mode-menu').hidden = false; };
    $('#mi-fast').onclick = () => { $('#mode-btn').textContent = 'Fast Research'; $('#mode-menu').hidden = true; };
    $('#mi-deep').onclick = () => { $('#mode-btn').textContent = 'Deep Research'; $('#mode-menu').hidden = true; };
    $('#search-submit').onclick = () => {
      if ($('#mode-btn').textContent.includes('Deep Research')) {
        $('#search-results').innerHTML = '<div id="deep-progress">正在规划…随时可以离开 / 正在研究网站…</div>';
        setTimeout(() => { const p = $('#deep-progress'); if (p) p.textContent = '正在研究网站…'; }, 300);
        setTimeout(() => {
          const box = $('#search-results'); box.innerHTML = '';
          const card = document.createElement('div'); card.className = 'deep-card';
          card.innerHTML = '<strong>Deep Research 深度研究已完成！</strong> <button class="expand-btn">expand_content</button> <button class="del-btn">删除</button>';
          card.querySelector('.del-btn').onclick = () => { window.__deleted = true; };
          card.querySelector('.expand-btn').onclick = () => {
            const dlg = document.createElement('div'); dlg.setAttribute('role', 'dialog');
            dlg.textContent = '深度研究完整报告\\n' + ('第一章 行业格局与核心结论 [1]\\n'.repeat(900));
            const close = document.createElement('button'); close.textContent = '关闭'; close.onclick = () => dlg.remove(); dlg.append(close);
            document.body.append(dlg);
          };
          box.append(card);
        }, 900);
      } else {
        $('#search-results').innerHTML = '<div class="fast-res">公开资料 1 <button class="fast-import">导入</button></div>';
        $('.fast-import').onclick = () => {
          for (let i = 0; i < 3; i++) { const s = document.createElement('div'); s.className = 'source-list-item'; s.textContent = '检索来源 ' + i; $('#sources').append(s); }
          $('#search-results').innerHTML = '';
        };
      }
    };
    document.querySelector('.query-box-input').addEventListener('keydown', e => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const q = e.target.value; e.target.value = '';
      $('#ready-flag').textContent = '回复中…';
      setTimeout(() => {
        const wrap = document.createElement('div'); wrap.className = 'answer-block';
        const inner = document.createElement('div'); inner.className = 'to-user-message-inner';
        inner.textContent = '带引用回答：针对「' + q + '」的结论要点 [1][2]，另有第三条延伸建议。';
        const save = document.createElement('button'); save.textContent = '保存到笔记';
        wrap.append(inner, save); $('#answers').append(wrap);
        $('#ready-flag').textContent = '回复已就绪';
      }, 450);
    });
    $('#studio-mm').onclick = () => {
      const box = $('#studio-area'); box.innerHTML = '';
      const dlg = document.createElement('div'); dlg.setAttribute('role', 'dialog'); dlg.id = 'mm-dialog';
      dlg.innerHTML = '思维导图配置 · AI 用量 <button id="mm-later">稍后生成</button> <button id="mm-now">立即生成</button>';
      box.append(dlg);
      $('#mm-now').onclick = () => {
        $('#mm-dialog').remove();
        box.innerHTML = '<div class="mm-progress">正在生成思维导图…</div>';
        setTimeout(() => {
          box.innerHTML = '<div class="card"><strong>移动端导航结构导图</strong><div>3 个来源 · 2 分钟前</div><span>未读</span></div><svg><text>底部标签栏</text><text>顶部导航</text><text>手势返回</text></svg>';
        }, 600);
      };
    };
    $('#studio-report').onclick = () => {
      const cfg = document.createElement('div'); cfg.id = 'report-config'; cfg.setAttribute('role', 'dialog');
      cfg.innerHTML = '<h4>创建报告</h4><button id="report-start">立即生成</button>';
      $('#studio-area').append(cfg);
      $('#report-start').onclick = () => {
        window.__reportConfirmClicked = true;
        cfg.remove();
        const st = document.createElement('div'); st.id = 'report-progress'; st.textContent = '正在生成报告章节'; $('#studio-area').append(st);
        setTimeout(() => {
          st.remove();
          const item = document.createElement('artifact-library-item'); item.className = 'has-unseen-dot';
          item.innerHTML = '<button class="artifact-stretched-button" type="button"></button><span class="artifact-title">移动端合成测试报告</span><span>互动式学习概览 · 2 个来源 · 1 分钟前</span>';
          item.querySelector('button.artifact-stretched-button').onclick = () => {
            item.classList.remove('has-unseen-dot');
            const box = document.createElement('div'); box.className = 'artifact-viewer-container-dialog'; box.setAttribute('role', 'dialog');
            const close = document.createElement('button'); close.setAttribute('aria-label', '关闭'); close.textContent = 'close'; close.onclick = () => box.remove();
            const body = document.createElement('main'); body.className = 'document-stream';
            body.textContent = '导言：移动端合成测试报告正文\\n' + ('第一节 核心发现与引用来源 [1]\\n'.repeat(30));
            box.append(close, body); document.body.append(box);
          };
          $('#studio-area').prepend(item);
        }, 600);
      };
    };
  </script></body></html>`;
}

async function runCdpPart() {
  const httpServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('content-type', 'text/html; charset=utf-8');
    if (u.pathname === '/') {
      res.end(`<!doctype html><meta charset="utf-8"><button onclick="location.href='/notebook/${crypto.randomUUID()}'">新建笔记本</button>`);
      return;
    }
    if (u.pathname === '/stream-existing') {
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body>
        <input class="title-input" value="主人原有多轮笔记本" style="width:280px">
        <textarea class="query-box-input"></textarea>
        <div id="ready-flag">回复已就绪</div>
        <div id="answers">
          <div class="answer-block">
            <div class="to-user-message-inner">第一轮旧回答：旧结论要点汇总 [1]</div>
            <button type="button">保存到笔记</button>
          </div>
        </div>
        <script>
          document.querySelector('.query-box-input').addEventListener('keydown', e => {
            if (e.key !== 'Enter') return;
            e.preventDefault();
            const wrap = document.createElement('div'); wrap.className = 'answer-block';
            const inner = document.createElement('div'); inner.className = 'to-user-message-inner';
            wrap.append(inner);
            document.getElementById('answers').append(wrap);
            // 新回答先流式写出前 28 字，但页面上旧「保存到笔记」按钮与旧「回复已就绪」字样都还在。
            setTimeout(() => { inner.textContent = '第二轮回答：先流出的半截内容约二十字'; }, 120);
            // 延迟 1.5 秒后才写全正文并出现本轮自己的「保存到笔记」按钮。
            setTimeout(() => {
              inner.textContent = '第二轮回答：先流出的半截内容约二十字，随后补齐完整结论与引用来源 [1][2]。';
              const save = document.createElement('button'); save.type = 'button'; save.textContent = '保存到笔记';
              wrap.append(save);
            }, 1500);
          });
        </script>
      </body></html>`);
      return;
    }
    if (u.pathname === '/login-wall') {
      res.end('<!doctype html><meta charset="utf-8"><form><input type="password" name="pw"></form>');
      return;
    }
    if (u.pathname.startsWith('/landing-signin')) {
      res.end('<!doctype html><meta charset="utf-8"><body><h1>您的研究与思考好帮手</h1><a href="/accounts">登录 Gemini Notebook</a></body>');
      return;
    }
    if (u.pathname === '/slow-existing') {
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><script>setTimeout(() => { document.body.innerHTML = '<input class="title-input" value="主人原有标题" style="width:280px">'; }, 1500);</script></body></html>`);
      return;
    }
    if (u.pathname.startsWith('/slow-home')) {
      res.end(`<!doctype html><html><head><meta charset="utf-8"></head><body><script>setTimeout(() => { const b = document.createElement('button'); b.textContent = '新建笔记本'; b.onclick = () => { location.href = '/notebook/slow-' + crypto.randomUUID(); }; document.body.append(b); }, 1500);</script></body></html>`);
      return;
    }
    res.end(mockNotebookHtml());
  });
  await new Promise(r => httpServer.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
  const browserDataDir = path.join(workDir, 'cdp-profile-data');
  const manager = new NotebookBrowserManager(browserDataDir, {
    chromePath: findChromeExecutable(),
    headlessTasks: true,
    idleMs: 30000,
    extraArgs: process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : [],
  });
  try {
    console.log('[cdp] open initial page');
    const page = await manager.openPage(`${baseUrl}/`, { background: true });
    try {
      const { cdp } = page;
      // 原生 CDP 握手与 Runtime.evaluate 直接验证
      assert.equal(await cdp.evaluate('1 + 41'), 42); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator

      // 登录墙识别
      console.log('[cdp] login wall');
      await cdp.navigate(`${baseUrl}/login-wall`);
      await new Promise(r => setTimeout(r, 300));
      await assert.rejects(assertLoggedIn(cdp), e => e.code === 'LOGIN_REQUIRED');

      console.log('[cdp] open notebook');
      const tOpen = Date.now();
      // 新建 + 重命名 + URL/文字双来源 + 提问引用回答（防半截答案误判）
      const opened = await openNotebook(cdp, { title: 'CDP 自动化验证笔记本', baseUrl });
      console.log('[cdp] notebook opened in', Date.now() - tOpen, 'ms', opened.notebookUrl);
      assert.match(opened.notebookUrl, /\/notebook\/[0-9a-z-]+/i);
      console.log('[cdp] add sources');
      await addSource(cdp, { type: 'text', value: '公开会议记录文字段落' });
      await addSource(cdp, { type: 'url', value: 'https://www.youtube.com/watch?v=demo123' });
      // F1: type=file 本机文件导入走真实 DOM.getDocument + DOM.setFileInputFiles
      const sampleFile = path.join(workDir, 'local-import-notes.txt');
      writeFileSync(sampleFile, '本地文件导入测试内容');
      const countAfterFile = await addSource(cdp, { type: 'file', value: sampleFile });
      assert.ok(countAfterFile >= 3, `file source should add a source tile, got ${countAfterFile}`);
      assert.ok((await cdp.evaluate('window.__uploadedFiles')).includes('local-import-notes.txt')); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator
      console.log('[cdp] ask question');
      const ans = await askQuestion(cdp, '请总结两个来源的异同');
      assert.match(ans.answer, /带引用回答/);
      const ans2 = await askQuestion(cdp, '第二个追问新观点');
      assert.ok(ans2.answer.includes('第二个追问新观点') && ans2.answer !== ans.answer);
      // Fast Research 模式与导入
      console.log('[cdp] fast research');
      const fast = await runFastResearch(cdp, 'Material Design 3 导航规范', { sourceTimeoutMs: 5000 });
      assert.equal(fast.imported, true);
      assert.ok(fast.sourceCount >= 5);

      // Deep Research：展开卡片（绝不能点删除）并取回长全文
      console.log('[cdp] deep research');
      const deep = await runDeepResearch(cdp, '个人版自动化深度研究', { deepTimeoutMs: 15000, reloadMs: 0, pollMs: 300 });
      assert.ok(deep.report.includes('第一章 行业格局'), `deep report len=${deep.report.length}`);
      assert.ok(deep.report.includes('深度研究完整报告'));
      assert.ok(!deep.report.includes('历史残留弹窗'), 'deep report must not read pre-existing dialog');
      assert.ok(!deep.report.includes('添加来源') && !deep.report.includes('arrow_forward') && !deep.report.includes('Fast Research'), 'deep report must not mix page nav buttons');
      assert.equal(await cdp.evaluate('window.__deleted'), false, 'must never click 删除 button'); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator

      // Studio 思维导图：显式点「立即生成」并等待完成卡片
      console.log('[cdp] mindmap');
      const mm = await runStudioMindmap(cdp, { mindmapTimeoutMs: 8000, pollMs: 200 });
      assert.match(mm.summaryText, /底部标签栏/);

      console.log('[cdp] studio report');
      // Studio 研究报告：未标定拒绝盲猜；注入标定配置后可走独立确认按钮与完成标志
      await assert.rejects(studioReport(cdp, { notebookUrl: opened.notebookUrl, baseUrl, anchors: { ...STUDIO_REPORT_ANCHORS, calibrated: false } }), e => e.code === 'STUDIO_REPORT_CALIBRATION_REQUIRED');
      assert.equal(await cdp.evaluate('window.__reportConfirmClicked'), false, 'uncalibrated report must not guess confirm'); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator
      const rep = await studioReport(cdp, { notebookUrl: opened.notebookUrl, baseUrl, pollMs: 200 });
      assert.ok(rep.markdown.includes('核心发现与引用来源'));

      // 通过 createPageJobRunner 跑完整 sourceQa 任务（持久 profile 下复用浏览器实例）
      const runner = createPageJobRunner(manager, {
        baseUrl,
        timeouts: { sourceIndexMs: 50, sourceTimeoutMs: 5000, answerTimeoutMs: 8000, researchTimeoutMs: 8000, longPollMs: 200 },
      });
      console.log('[cdp] full job runner');
      const jobOut = await runner({ jobId: 'job_cdp_smoke', capability: 'sourceQa', params: { sources: [{ type: 'text', value: '来源内容 A' }], question: '总结 A' } }, { signal: new AbortController().signal });
      assert.ok(jobOut.markdown.includes('带引用回答'));
      assert.match(jobOut.notebookUrl, /\/notebook\//);

      // F4: 慢加载 SPA（>1s 挂载）轮询等待，复用已有 notebookUrl 默认不改原标题、显式 title 才改
      const slowExistingUrl = `${baseUrl}/slow-existing`;
      const openedExisting = await openNotebook(cdp, { notebookUrl: slowExistingUrl, title: '', autoTitle: '自动推导不应覆盖原标题' });
      assert.equal(openedExisting.notebookUrl, slowExistingUrl);
      assert.equal(await cdp.evaluate(`document.querySelector('input.title-input')?.value`), '主人原有标题'); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator
      await openNotebook(cdp, { notebookUrl: slowExistingUrl, title: '显式新标题' });
      assert.equal(await cdp.evaluate(`document.querySelector('input.title-input')?.value`), '显式新标题'); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator
      const slowHomeOpened = await openNotebook(cdp, { baseUrl: `${baseUrl}/slow-home`, autoTitle: '慢加载自动标题', title: '慢加载首页命名' });
      assert.match(slowHomeOpened.notebookUrl, /\/notebook\/slow-/);
      // F4 追问防半截：已有旧保存按钮与旧「回复已就绪」字样时，新回答流式输出中不得提前截断
      await openNotebook(cdp, { notebookUrl: `${baseUrl}/stream-existing`, title: '', autoTitle: '' });
      const streamed = await askQuestion(cdp, '继续追问第二轮流式问题', { answerTimeoutMs: 15000, stableMs: 700 });
      assert.ok(streamed.answer.includes('随后补齐完整结论与引用来源'), `expected full final answer, got: ${streamed.answer}`);

      // F4 登录墙立即报错（不被 SPA 轮询吞掉成超时）
      await assert.rejects(openNotebook(cdp, { notebookUrl: `${baseUrl}/login-wall` }), e => e.code === 'LOGIN_REQUIRED');
      // 未跳 accounts.google.com 的真实落地登录页：新建路径有界重载后报 LOGIN_REQUIRED，已有 notebookUrl 路径立即命中 assertLoggedIn。
      await assert.rejects(openNotebook(cdp, { baseUrl: `${baseUrl}/landing-signin` }), e => e.code === 'LOGIN_REQUIRED');
      await assert.rejects(openNotebook(cdp, { notebookUrl: `${baseUrl}/landing-signin/notebook/abc12345` }), e => e.code === 'LOGIN_REQUIRED');
    } finally {
      await page.close();
    }

    // Browser 级 createTarget / closeTarget 与空闲清理冒烟
    const info = await createTarget(manager.port, 'about:blank', { background: true });
    const { webSocketDebuggerUrl } = info;
    const extra = await CdpSession.connect(webSocketDebuggerUrl);
    assert.ok(await extra.evaluate('location.href')); // atomic-ok: 自研 CDP 客户端 Runtime.evaluate，非 Playwright Locator
    extra.close();
    await manager.stop();
  } finally {
    await manager.stop();
    await new Promise(r => httpServer.close(r));
  }
}

async function runSandboxPart() {
  const root = path.join(workDir, 'console-root');
  mkdirSync(root, { recursive: true });
  const dataDir = path.join(workDir, 'panel-private-data');
  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({ sources: { local: { name: '本机' } }, agents: {}, rules: [] }));
  const snapshot = { seq: 1, totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 }, spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } }, cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false };
  const hub = await fakeHub((_req, res) => json(res, snapshot));

  const fakeSession = {
    id: 'sess-nb-panel',
    kind: 'normal',
    sessionId: 'acp-nb-panel',
    agent: 'Claude Code',
    model: 'claude-sonnet',
    project: repoRoot,
    cwd: repoRoot,
    title: 'NotebookLM 面板验收会话',
    status: 'idle',
    statusText: '待命',
    prompt: '',
    messages: [{ role: 'user', text: '帮我整理设计要点', at: new Date().toISOString() }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    createdAt: '2026-12-26T10:00:00Z',
    updatedAt: '2026-12-26T10:00:05Z',
  };
  const sentMessages = [];
  const sessions = {
    async list() { return [fakeSession]; },
    async send(id, text, opts) { sentMessages.push({ id, text, opts }); return fakeSession; },
    async listArchived() { return []; },
    async restoreFromHub() {},
    dispose() {},
  };
  const server = createConsoleServer({
    hubUrl: hub.url,
    root,
    rulesFile,
    projectRoots: [root],
    notebooklmDataDir: dataDir,
    notebooklmDeliveryIntervalMs: 60000,
  }, sessions);
  const url = await listen(server);

  // 预置一条已完成任务，面板可查看并填入输入框
  const seedStore = new JobStore(dataDir);
  const seedJob = seedStore.enqueue({ capability: 'fastResearch', originSessionId: fakeSession.id, title: 'Material Design 3 调研', params: { topic: 'MD3' } });
  seedStore.completeSuccess(seedJob.jobId, { markdown: '# 完整调研报告\n详细正文', summaryText: '已整理 5 条重点结论，含引用来源。' });

  const context = await chromium.launchPersistentContext(path.join(workDir, 'ui-profile'), { channel: 'chrome', headless: true, viewport: { width: 1440, height: 900 } });
  try {
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', err => pageErrors.push(err.message));

    // 拦截真实外网登录/检测按钮的后端工具调用（其余面板工具继续走真实 stdio MCP 服务）
    await page.route(`**/api/session-plugins/notebooklm/call`, async route => {
      const body = JSON.parse(route.request().postData() || '{}');
      if (body.name === 'notebooklm_open_login' || body.name === 'notebooklm_check_login') {
        if (body.name === 'notebooklm_check_login') {
          const st = loadSettings(dataDir); st.loginStatus = 'ok'; st.loginPro = true; saveSettings(dataDir, st);
        }
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, loginStatus: body.name === 'notebooklm_check_login' ? 'ok' : undefined, message: '模拟：已在面板打开登录窗口' }) }], structuredContent: { ok: true, loginStatus: body.name === 'notebooklm_check_login' ? 'ok' : undefined, message: '模拟：已在本机打开登录窗口' } } }),
        });
      }
      return route.continue();
    });

    console.log('[panel] goto console');
  await page.goto(url);
    await page.getByRole('button', { name: /会话管理/ }).click();
    await page.locator('.session-kind-tabs [data-kind="normal"]').click();
    await page.locator('.session-card[data-session="sess-nb-panel"]').waitFor();
    await page.locator('.session-card[data-session="sess-nb-panel"]').click();
    const composer = page.locator('form[data-action="session-message"] textarea[name="message"]');
    await composer.waitFor();
    await composer.fill('保留我的原草稿');

    await page.locator('.session-plugin-trigger').first().click();
    await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();

    // Surface 1：未安装时「已安装」页签不展示 NotebookLM 内置卡，迁入「插件市场」页签后在 1440x900 与 390x844 均无横向溢出
    const installedEmptyCheck = await page.evaluate(() => ({
      hasBuiltinRow: Boolean(document.querySelector('[data-builtin-row="notebooklm"]')),
      hasInstalledNotebooklm: Boolean(document.querySelector('#session-plugin-pane [data-plugin-id="notebooklm"]')),
      emptyVisible: Boolean(document.querySelector('.plugin-empty')),
    }));
    assert.equal(installedEmptyCheck.hasBuiltinRow, false, '未安装时已安装页签不得出现旧内置卡');
    assert.equal(installedEmptyCheck.hasInstalledNotebooklm, false);
    assert.equal(installedEmptyCheck.emptyVisible, true);

    await page.locator('[data-plugin-tab="marketplace"]').click();
    for (const [w, h] of [[1440, 900], [390, 844]]) {
      await page.setViewportSize({ width: w, height: h });
      await page.locator('[data-plugin-marketplace-id="notebooklm"]').waitFor();
      const check = await page.evaluate(() => {
        const row = document.querySelector('[data-plugin-marketplace-id="notebooklm"]');
        return {
          text: row?.textContent || '',
          addText: row?.querySelector('[data-plugin-builtin-add="notebooklm"]')?.textContent,
          addDisabled: Boolean(row?.querySelector('[data-plugin-builtin-add="notebooklm"]')?.disabled),
          overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
        };
      });
      assert.match(check.text, /官方内置/);
      assert.equal(check.addText, '添加并配置');
      assert.equal(check.addDisabled, false);
      assert.equal(check.overflow, false, `${w} marketplace notebooklm card overflow`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    console.log('[panel] click add builtin');
    // 点击「添加并配置」→ 服务端 builtin 安装 → 自动打开沙箱面板
    await page.locator('[data-plugin-marketplace-id="notebooklm"] [data-plugin-builtin-add="notebooklm"]').click();
    await page.locator('#session-plugin-pane[data-plugin-state="panel-open"]').waitFor({ timeout: 15000 });
    const builtinRowCount = await page.locator('[data-builtin-row="notebooklm"]').count();
    assert.equal(builtinRowCount, 0, 'installed plugin must not also show builtin uninstalled card');

    const frame = page.frameLocator('#session-plugin-pane iframe.plugin-sandbox-frame');
    await frame.locator('#iso-check', { hasText: 'SANDBOX_ISOLATED_OK' }).waitFor({ state: 'attached', timeout: 15000 });
    await frame.locator('#root[data-panel-state="consent-locked"]').waitFor();

    console.log('[panel] loaded consent-locked');
    // 未同意：5 个开关灰色关闭禁用，模型专用工具不能通过面板调用
    for (const cap of ['sourceQa', 'fastResearch', 'deepResearch', 'studioMindmap', 'studioReport']) {
      const sw = frame.locator(`.cap-switch[data-cap="${cap}"]`);
      assert.equal(await sw.getAttribute('aria-checked'), 'false');
      assert.equal(await sw.isDisabled(), true);
    }
    const modelBlocked = await page.evaluate(async () => {
      const r = await fetch('/api/session-plugins/notebooklm/call', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1' },
        body: JSON.stringify({ name: 'notebooklm_fast_research', arguments: { topic: '越权测试', originSessionId: 's' } }),
      });
      return r.status;
    });
    assert.equal(modelBlocked, 403);

    // 登录窗口交互（走 route 拦截模拟返回）
    await frame.locator('#btn-open-login').click();
    await frame.locator('#btn-check-login').click();
    await frame.locator('#login-pill').filter({ hasText: '已登录' }).waitFor();

    // 知情同意：先勾复选框再点保存
    await frame.locator('#consent-check').check();
    await frame.locator('#btn-save-consent').click();
    await frame.locator('#root[data-panel-state="ready"]').waitFor();
    assert.equal(await frame.locator('.cap-switch').count(), 5);

    // jobs-running 状态：先置一条运行中任务，验证面板识别后台执行中
    const runningSeed = seedStore.enqueue({ capability: 'deepResearch', originSessionId: fakeSession.id, title: '后台长研究进行中', params: { topic: 't' } });
    seedStore.update(runningSeed.jobId, { status: 'running', startedAt: new Date().toISOString() });
    await frame.locator('#root[data-panel-state="jobs-running"]').waitFor({ timeout: 10000 });
    seedStore.update(runningSeed.jobId, { status: 'cancelled', finishedAt: new Date().toISOString() });

    // 关闭 Studio 研究报告开关 -> partial-disabled，且 plugins.json updatedAt 不变
    const beforeUpdatedAt = (await (await fetch(`${url}/api/session-plugins`)).json()).plugins.find(p => p.id === 'notebooklm').updatedAt;
    await frame.locator('.cap-switch[data-cap="studioReport"]').click();
    await frame.locator('#root[data-panel-state="partial-disabled"]').waitFor();
    assert.equal(await frame.locator('.cap-switch[data-cap="studioReport"]').getAttribute('aria-checked'), 'false');
    const afterUpdatedAt = (await (await fetch(`${url}/api/session-plugins`)).json()).plugins.find(p => p.id === 'notebooklm').updatedAt;
    assert.equal(afterUpdatedAt, beforeUpdatedAt, 'panel toggle must not change plugins.json updatedAt');

    // 手机视口下沙箱面板也不横向溢出
    await page.setViewportSize({ width: 390, height: 844 });
    const mobileOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 2);
    assert.equal(mobileOverflow, false);
    await page.setViewportSize({ width: 1440, height: 900 });

    // jobs-running 与 login-required 状态展示
    const settings = loadSettings(dataDir);
    const s2 = { ...settings, loginStatus: 'login_required' };
    saveSettings(dataDir, s2);
    await frame.locator('#root[data-panel-state="login-required"]').waitFor({ timeout: 10000 });

    // 恢复为无登录墙（部分开关关闭）+ 找到已完成任务点「填入当前会话输入框」
    saveSettings(dataDir, settings);
    await frame.locator('#root[data-panel-state="partial-disabled"]').waitFor({ timeout: 10000 });
    const fillBtn = frame.locator(`.job-card[data-job-id="${seedJob.jobId}"] [data-action="fill-input"]`);
    await fillBtn.waitFor();
    await fillBtn.click();
    await page.waitForFunction(() => {
      const v = document.querySelector('form[data-action="session-message"] textarea[name="message"]')?.value || '';
      return v.includes('【NotebookLM 研究结果】Material Design 3 调研') && v.includes('保留我的原草稿');
    });
    assert.equal(sentMessages.length, 0, 'ui/message must fill composer only, never auto-send');

    // F6: 展开「查看详情」后跨 DOM 重建与 4s 自动轮询周期保持展开，不被收起或清空
    await frame.locator(`.job-card[data-job-id="${seedJob.jobId}"] [data-action="view-detail"]`).click();
    const detailBox = frame.locator(`.job-card[data-job-id="${seedJob.jobId}"] .detail`);
    await detailBox.waitFor({ state: 'visible' });
    seedStore.update(seedJob.jobId, { summaryText: '已整理 5 条重点结论（详情更新标记），含引用来源。' });
    await page.waitForTimeout(4600);
    assert.equal(await detailBox.isVisible(), true, 'expanded detail must remain visible across rebuild and 4s polling');
    assert.ok((await detailBox.textContent()).includes('详情更新标记'));

    // Surface 1：返回列表后正常行显示「内置插件」、可打开面板与切换总开关
    await page.locator('#session-plugin-pane button', { hasText: '列表' }).click();
    await page.locator('#session-plugin-pane[data-plugin-state="plugin-list"]').waitFor();
    const installedText = await page.locator('.plugin-row[data-plugin-id="notebooklm"]').textContent();
    assert.match(installedText, /内置插件/);
    assert.match(installedText, /打开面板/);
    // toggle-plugin 总开关（插件主开关改 plugins.json 是预期行为）
    await page.locator('[data-plugin-toggle="notebooklm"]').click();
    await page.waitForFunction(() => document.querySelector('[data-plugin-toggle="notebooklm"]')?.getAttribute('aria-checked') === 'false');
    await page.locator('[data-plugin-toggle="notebooklm"]').click();
    await page.waitForFunction(() => document.querySelector('[data-plugin-toggle="notebooklm"]')?.getAttribute('aria-checked') === 'true');

    assert.deepEqual(pageErrors, [], `console page errors: ${pageErrors.join('; ')}`);
  } finally {
    await context.close();
    await close(server);
    await close(hub.server);
  }
}

process.on('SIGINT', () => process.exit(130));
try {
  await runCdpPart();
  console.log('browser-notebooklm CDP part: OK');
  await runSandboxPart();
  console.log('browser-notebooklm.spec.mjs: ALL PASSED');
} catch (err) {
  console.error('BROWSER TEST FAILED:', err?.stack || err);
  process.exitCode = 1;
} finally {
  try { rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); } catch {}
}
