// 设计证据采集脚本（Plan: 2027-01-01-post-263-regression-fix）：
// - artifact-labels-api-and-ui -> surface: artifact-labels（1440x900 / 390x844，state: explicit-and-fallback-labels，interaction: open-artifacts-panel）
// - session-create-and-harmony-dag-ui ->
//   - surface: session-create-dialog（1440x900 / 390x844，states: conflict-unclosed / create-uncertain，interaction: conflict-replace）
//   - surface: harmony-dag-capacity（390x844，states: harmony-overview-tab / harmony-dag-tab）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore } from '../src/dag-run.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { SchedulingSessionManager } from '../src/scheduling-session.mjs';
import { registerSessionArtifact, snapshotArtifacts } from '../src/artifacts.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const nodeId = process.argv[2];
const evidenceDir = process.argv[3] ? path.resolve(process.argv[3]) : '';

// 诊断日志一律输出到 stderr，保证 stdout 只输出供 verifier.mjs 解析的纯 JSON。
const writeLog = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');
console.log = writeLog;
console.info = writeLog;
console.warn = writeLog;

const ONE_PX_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);

function fail(message) {
  process.stderr.write(String(message) + '\n');
  process.exitCode = 1;
}

async function launchBrowser() {
  try { return await chromium.launch({ channel: 'chrome', headless: true }); }
  catch { return chromium.launch({ headless: true }); }
}

async function runArtifactLabelsEvidence(targetDir) {
  mkdirSync(targetDir, { recursive: true });
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'post-263-artifact-labels-'));
  const runtimeRoot = path.join(tempRoot, 'runtime');
  const projectDir = path.join(tempRoot, 'demo-workspace');
  mkdirSync(runtimeRoot, { recursive: true });
  const rulesPath = path.join(runtimeRoot, 'rules.json');
  writeFileSync(rulesPath, JSON.stringify({ rules: [], agents: [] }));
  mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  mkdirSync(path.join(projectDir, 'assets'), { recursive: true });
  mkdirSync(path.join(projectDir, 'output'), { recursive: true });
  mkdirSync(path.join(projectDir, 'apk'), { recursive: true });

  writeFileSync(path.join(projectDir, 'docs', 'dag-final-report-20270101.md'), '# DAG 终态交付报告\n\n验收结论：通过。\n');
  writeFileSync(path.join(projectDir, 'docs', '2027-01-01-upgrade-plan.md'), '# 升级方案稿\n\n版本回归与产物标签升级清单。\n');
  writeFileSync(path.join(projectDir, 'docs', '2027-01-01-ui-preview.html'), '<!doctype html><h1>网页预览</h1>');
  writeFileSync(path.join(projectDir, 'assets', 'keyframe-01.png'), ONE_PX_PNG);
  writeFileSync(path.join(projectDir, 'output', 'demo-cut-v2.mp4'), Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
  writeFileSync(path.join(projectDir, 'apk', 'NoMoTo-2.6.4.apk'), Buffer.from([0x50, 0x4b, 0x03, 0x04]));

  const snap = snapshotArtifacts(projectDir);
  const sessionId = 'design-evidence-artifact-labels';
  const createdAt = '2027-01-01T07:10:00.000Z';
  const updatedAt = '2027-01-01T07:15:00.000Z';

  registerSessionArtifact({
    root: runtimeRoot,
    sessionId,
    cwd: projectDir,
    path: 'docs/dag-final-report-20270101.md',
    source: 'dag-final-report',
    label: 'DAG 终态交付报告',
    at: updatedAt,
  });

  const manager = new SchedulingSessionManager({ hubScheduling: false, archiveRoot: runtimeRoot });
  manager.sessions.set(sessionId, {
    id: sessionId,
    title: '版本回归与样片验收',
    kind: 'normal',
    cwd: projectDir,
    project: projectDir,
    agent: 'Codex ACP',
    status: 'idle',
    busy: false,
    prompt: '把升级方案、设计稿和首帧样片整理好放进产物页。',
    messages: [
      { role: 'user', text: '把升级方案、设计稿和首帧样片整理好放进产物页。', at: createdAt },
      { role: 'assistant', text: '已整理完成：方案文档、对比预览页、首帧样片与安装包已全部放进会话产物页，随时可预览或下载。', at: updatedAt },
    ],
    queue: [],
    artifacts: [
      'docs/2027-01-01-upgrade-plan.md',
      'docs/2027-01-01-ui-preview.html',
      'assets/keyframe-01.png',
      'output/demo-cut-v2.mp4',
      'apk/NoMoTo-2.6.4.apk',
    ].map(rel => ({ path: rel, ...snap.get(rel) })),
    createdAt,
    updatedAt,
  });

  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'server-secret',
    host: '127.0.0.1',
    root: runtimeRoot,
    rulesFile: rulesPath,
    deviceAuth: createDeviceStore({ file: path.join(runtimeRoot, 'device-auth.json') }),
    projectRoots: [projectDir],
  }, manager);

  const expectedLabels = {
    'docs/dag-final-report-20270101.md': 'DAG 终态交付报告',
    'docs/2027-01-01-upgrade-plan.md': '升级方案稿',
    'docs/2027-01-01-ui-preview.html': '网页预览',
    'assets/keyframe-01.png': '首帧样片',
    'output/demo-cut-v2.mp4': '视频',
    'apk/NoMoTo-2.6.4.apk': '安装包',
  };

  let browser;
  try {
    const baseUrl = await listen(server);
    for (const item of [
      { path: 'docs/2027-01-01-upgrade-plan.md', label: '升级方案稿', source: 'assistant' },
      { path: 'assets/keyframe-01.png', label: '首帧样片', source: 'assistant' },
    ]) {
      const res = await fetch(`${baseUrl}/api/scheduling-sessions/${sessionId}/artifacts/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-request': '1' },
        body: JSON.stringify(item),
      });
      if (res.status !== 200) throw new Error(`Explicit register failed for ${item.path}: HTTP ${res.status}`);
    }

    browser = await launchBrowser();
    const viewports = [
      { name: '1440x900', width: 1440, height: 900 },
      { name: '390x844', width: 390, height: 844 },
    ];
    const captures = [];
    const checks = [];
    let interactionVerified = false;

    for (const viewport of viewports) {
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const pageErrors = [];
      page.on('pageerror', err => pageErrors.push(err.message));

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(document.querySelector('[data-view="sessions"]')), null, { timeout: 10000 });
      await page.evaluate(() => {
        document.querySelector('[data-view="sessions"]')?.click();
        document.querySelector('.session-kind-tabs [data-kind="normal"]')?.click();
      });
      await page.waitForFunction(sid => {
        return Boolean(document.querySelector(`.session-card[data-session="${sid}"] [data-action="artifact-list"]`));
      }, sessionId, { timeout: 10000 });
      await page.evaluate(sid => {
        document.querySelector(`.session-card[data-session="${sid}"] [data-action="artifact-list"]`)?.click();
      }, sessionId);
      await page.waitForFunction(() => document.querySelectorAll('.artifact-panel .artifact-row').length === 6, null, { timeout: 10000 });

      const metrics = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.artifact-panel .artifact-row')].map(row => {
          const name = row.querySelector('.artifact-name')?.textContent?.trim() || '';
          const tagEl = row.querySelector('.artifact-tag');
          const tag = tagEl?.textContent?.trim() || '';
          const tagRect = tagEl?.getBoundingClientRect();
          const maxBtnRight = Math.max(0, ...[...row.querySelectorAll('button')].map(b => b.getBoundingClientRect().right));
          return {
            name,
            tag,
            tagVisible: Boolean(tagRect && tagRect.width > 0 && tagRect.height > 0),
            maxBtnRight,
          };
        });
        return {
          rows,
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });

      if (pageErrors.length) throw new Error(`pageerror at ${viewport.name}: ${pageErrors.join('; ')}`);
      if (metrics.scrollWidth > metrics.innerWidth + 1) {
        throw new Error(`Horizontal overflow at ${viewport.name}: ${metrics.scrollWidth} > ${metrics.innerWidth}`);
      }
      const actual = Object.fromEntries(metrics.rows.map(r => [r.name, r.tag]));
      for (const [relPath, expectedTag] of Object.entries(expectedLabels)) {
        if (actual[relPath] !== expectedTag) {
          throw new Error(`Label mismatch at ${viewport.name} for ${relPath}: got "${actual[relPath] || ''}", expected "${expectedTag}"`);
        }
      }
      for (const row of metrics.rows) {
        if (!row.tagVisible) throw new Error(`Tag not visible at ${viewport.name} for ${row.name}`);
        if (row.maxBtnRight > metrics.innerWidth + 1) {
          throw new Error(`Action button clipped at ${viewport.name} for ${row.name}: ${row.maxBtnRight} > ${metrics.innerWidth}`);
        }
      }

      interactionVerified = true;
      const outPath = path.join(targetDir, `artifact-labels-${viewport.name}-explicit-and-fallback-labels.png`);
      await page.screenshot({ path: outPath, fullPage: true });
      captures.push({
        path: outPath,
        surfaceId: 'artifact-labels',
        viewport: viewport.name,
        state: 'explicit-and-fallback-labels',
      });
      checks.push({
        ok: true,
        surfaceId: 'artifact-labels',
        viewport: viewport.name,
        state: 'explicit-and-fallback-labels',
        detail: `Verified all 6 explicit and fallback Chinese artifact labels with zero horizontal overflow at ${viewport.name}.`,
      });
      await context.close();
    }

    checks.push({
      ok: interactionVerified,
      surfaceId: 'artifact-labels',
      kind: 'interaction',
      id: 'open-artifacts-panel',
      detail: 'Clicked session artifact-list toggle and verified live rendered artifact panel rows and labels across both viewports.',
    });

    return { ok: true, checks, captures };
  } finally {
    await browser?.close();
    manager.dispose();
    await close(server);
    await close(hub.server);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function runSessionCreateAndHarmonyDagEvidence(targetDir) {
  mkdirSync(targetDir, { recursive: true });
  const tempRoot = mkdtempSync(path.join(tmpdir(), 'post-263-session-harmony-'));
  const runtimeRoot = path.join(tempRoot, 'runtime');
  const projectDir = path.join(tempRoot, 'demo-workspace');
  mkdirSync(runtimeRoot, { recursive: true });
  mkdirSync(path.join(projectDir, '.git'), { recursive: true });
  const rulesPath = path.join(runtimeRoot, 'rules.json');
  writeFileSync(rulesPath, JSON.stringify({ rules: [], agents: [] }));

  const makeSession = ({ id, prompt, createdAt = new Date().toISOString() }) => ({
    id,
    sessionId: `acp-${id}`,
    kind: 'normal',
    agent: 'Codex ACP',
    cwd: projectDir,
    project: projectDir,
    status: 'idle',
    statusText: '待命',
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
    records: [],
    archived: [],
    async list() { return this.records; },
    async listArchived() { return this.archived; },
    async close(id) {
      const idx = this.records.findIndex(item => item.id === id);
      if (idx >= 0) {
        const [removed] = this.records.splice(idx, 1);
        this.archived.unshift({ ...removed, status: 'closed', closedAt: new Date().toISOString() });
      }
      return { ok: true, id };
    },
    async start({ prompt, project } = {}) {
      const created = makeSession({ id: `sess-${Date.now()}`, prompt: prompt || '新会话' });
      created.project = project || projectDir;
      this.records.push(created);
      return created;
    },
    dispose() {},
  };

  const dagStore = createRunStore({ directory: path.join(runtimeRoot, 'dag-runs') });
  const dagService = createDagService({ root: runtimeRoot, store: dagStore });

  const hub = await fakeHub((req, res) => {
    if (req.url === '/v1/state') return json(res, { runs: [], cards: [], lines: [], spending: {} });
    return json(res, { ok: true });
  });
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'server-secret',
    host: '127.0.0.1',
    root: runtimeRoot,
    rulesFile: rulesPath,
    deviceAuth: createDeviceStore({ file: path.join(runtimeRoot, 'device-auth.json') }),
    projectRoots: [tempRoot],
    dagService,
  }, sessionsStore);

  let browser;
  try {
    const baseUrl = await listen(server);
    browser = await launchBrowser();
    const captures = [];
    const checks = [];
    let replaceInteractionVerified = false;

    // 1) Surface: session-create-dialog（1440x900 & 390x844；states: conflict-unclosed, create-uncertain；interaction: conflict-replace）
    const dialogViewports = [
      { name: '1440x900', width: 1440, height: 900 },
      { name: '390x844', width: 390, height: 844 },
    ];
    for (const viewport of dialogViewports) {
      sessionsStore.records = [
        makeSession({
          id: 'demo-nor-idle-1',
          prompt: '既有空闲普通会话',
          createdAt: '2026-12-30T08:00:00.000Z',
        }),
      ];
      const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const pageErrors = [];
      const unexpectedServerErrors = [];
      page.on('dialog', dialog => dialog.accept());
      page.on('pageerror', err => pageErrors.push(err.message));
      page.on('response', res => {
        if (res.status() >= 500 && !(res.request().method() === 'POST' && res.url().includes('/api/scheduling-sessions'))) {
          unexpectedServerErrors.push(`${res.status()} ${res.url()}`);
        }
      });

      let createMode = 'uncertain-missing';
      await page.route('**/api/scheduling-sessions', async route => {
        const req = route.request();
        if (req.method() === 'POST' && createMode) {
          const currentMode = createMode;
          createMode = null;
          if (currentMode === 'uncertain-created') {
            sessionsStore.records.push(makeSession({
              id: `demo-reconciled-${viewport.name}`,
              prompt: '帮我核对 2.6.3 回归问题并整理清单',
              createdAt: new Date().toISOString(),
            }));
          }
          return route.fulfill({
            status: 502,
            contentType: 'application/json',
            body: JSON.stringify({
              error: '控制台响应超时或连接中断，会话可能已在后台创建，请先刷新会话列表确认，避免重复创建',
              code: 'SESSION_CREATE_UNCERTAIN',
            }),
          });
        }
        return route.continue();
      });

      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.waitForFunction(() => Boolean(document.querySelector('[data-view="sessions"]')), null, { timeout: 10000 });
      await page.evaluate(() => {
        document.querySelector('[data-view="sessions"]')?.click();
        document.querySelector('.session-kind-tabs [data-kind="normal"]')?.click();
      });
      await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="demo-nor-idle-1"]')), null, { timeout: 10000 });

      await page.evaluate(() => document.getElementById('session-new')?.click());
      await page.waitForFunction(() => Boolean(document.getElementById('new-session-dialog')?.open), null, { timeout: 5000 });
      await page.evaluate(repo => {
        const select = document.getElementById('new-session-project');
        select.value = repo;
        select.dispatchEvent(new Event('change', { bubbles: true }));
        const input = document.getElementById('new-session-request');
        input.value = '帮我核对 2.6.3 回归问题并整理清单';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        document.querySelector('[data-type-override="normal"]')?.click();
        document.getElementById('create-session')?.click();
      }, projectDir);
      await page.waitForFunction(() => {
        const box = document.getElementById('new-session-conflict');
        return Boolean(box && !box.hidden);
      }, null, { timeout: 5000 });

      const conflictMetrics = await page.evaluate(() => {
        const dialog = document.getElementById('new-session-dialog');
        const box = document.getElementById('new-session-conflict');
        if (box && typeof box.scrollIntoView === 'function') box.scrollIntoView({ block: 'end' });
        if (dialog && dialog.scrollHeight > dialog.clientHeight) dialog.scrollTop = dialog.scrollHeight;
        const boxRect = box?.getBoundingClientRect();
        const notice = document.getElementById('notice');
        return {
          text: document.getElementById('new-session-conflict-text')?.textContent || '',
          continueVisible: Boolean(document.getElementById('conflict-continue')?.getBoundingClientRect().height > 0),
          replaceVisible: Boolean(document.getElementById('conflict-replace')?.getBoundingClientRect().height > 0),
          boxInViewport: Boolean(boxRect && boxRect.height > 0 && boxRect.top >= 0 && boxRect.bottom <= window.innerHeight + 1),
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      if (pageErrors.length) throw new Error(`pageerror at ${viewport.name} conflict-unclosed: ${pageErrors.join('; ')}`);
      if (unexpectedServerErrors.length) throw new Error(`5xx response at ${viewport.name} conflict-unclosed: ${unexpectedServerErrors.join('; ')}`);
      if (!conflictMetrics.noticeHidden) throw new Error(`Unexpected #notice banner at ${viewport.name} conflict-unclosed: ${conflictMetrics.noticeText}`);
      if (!conflictMetrics.text.includes('已有未关闭的普通会话') || !conflictMetrics.text.includes('空闲') || !conflictMetrics.text.includes('初始化中') || !conflictMetrics.text.includes('出错')) {
        throw new Error(`Conflict text mismatch at ${viewport.name}: ${conflictMetrics.text}`);
      }
      if (!conflictMetrics.continueVisible || !conflictMetrics.replaceVisible) {
        throw new Error(`Conflict action buttons missing at ${viewport.name}`);
      }
      if (!conflictMetrics.boxInViewport) {
        throw new Error(`Conflict prompt area clipped outside viewport at ${viewport.name}`);
      }
      if (conflictMetrics.scrollWidth > conflictMetrics.innerWidth + 1) {
        throw new Error(`Horizontal overflow at ${viewport.name} conflict-unclosed: ${conflictMetrics.scrollWidth} > ${conflictMetrics.innerWidth}`);
      }

      const conflictOut = path.join(targetDir, `session-create-dialog-${viewport.name}-conflict-unclosed.png`);
      await page.screenshot({ path: conflictOut, fullPage: true });
      captures.push({
        path: conflictOut,
        surfaceId: 'session-create-dialog',
        viewport: viewport.name,
        state: 'conflict-unclosed',
      });
      checks.push({
        ok: true,
        surfaceId: 'session-create-dialog',
        viewport: viewport.name,
        state: 'conflict-unclosed',
        detail: `Verified unclosed conflict copy (空闲 / 初始化中 / 出错), scrolled prompt area visibility, and zero #notice errors at ${viewport.name}.`,
      });

      // 触发 conflict-replace：模拟 SESSION_CREATE_UNCERTAIN 且刷新未见新会话 -> 中性核对提示
      await page.evaluate(() => document.getElementById('conflict-replace')?.click());
      await page.waitForFunction(() => {
        const err = document.getElementById('new-session-error');
        return Boolean(err && !err.hidden && err.textContent.includes('创建结果暂未确认'));
      }, null, { timeout: 10000 });

      const uncertainMetrics = await page.evaluate(() => {
        const dialog = document.getElementById('new-session-dialog');
        const errBox = document.getElementById('new-session-error');
        if (errBox && typeof errBox.scrollIntoView === 'function') errBox.scrollIntoView({ block: 'end' });
        if (dialog && dialog.scrollHeight > dialog.clientHeight) dialog.scrollTop = dialog.scrollHeight;
        const errRect = errBox?.getBoundingClientRect();
        const notice = document.getElementById('notice');
        return {
          dialogOpen: Boolean(dialog?.open),
          errorText: errBox?.textContent || '',
          errInViewport: Boolean(errRect && errRect.height > 0 && errRect.top >= 0 && errRect.bottom <= window.innerHeight + 1),
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      if (pageErrors.length) throw new Error(`pageerror at ${viewport.name} create-uncertain: ${pageErrors.join('; ')}`);
      if (unexpectedServerErrors.length) throw new Error(`5xx response at ${viewport.name} create-uncertain: ${unexpectedServerErrors.join('; ')}`);
      if (!uncertainMetrics.noticeHidden) throw new Error(`Unexpected #notice banner at ${viewport.name} create-uncertain: ${uncertainMetrics.noticeText}`);
      if (!uncertainMetrics.dialogOpen || !uncertainMetrics.errorText.includes('创建结果暂未确认') || uncertainMetrics.errorText.includes('新会话没建成')) {
        throw new Error(`Uncertain state mismatch at ${viewport.name}: ${JSON.stringify(uncertainMetrics)}`);
      }
      if (!uncertainMetrics.errInViewport) {
        throw new Error(`Uncertain prompt area clipped outside viewport at ${viewport.name}`);
      }
      if (uncertainMetrics.scrollWidth > uncertainMetrics.innerWidth + 1) {
        throw new Error(`Horizontal overflow at ${viewport.name} create-uncertain: ${uncertainMetrics.scrollWidth} > ${uncertainMetrics.innerWidth}`);
      }

      const uncertainOut = path.join(targetDir, `session-create-dialog-${viewport.name}-create-uncertain.png`);
      await page.screenshot({ path: uncertainOut, fullPage: true });
      captures.push({
        path: uncertainOut,
        surfaceId: 'session-create-dialog',
        viewport: viewport.name,
        state: 'create-uncertain',
      });
      checks.push({
        ok: true,
        surfaceId: 'session-create-dialog',
        viewport: viewport.name,
        state: 'create-uncertain',
        detail: `Verified neutral reconciliation prompt on SESSION_CREATE_UNCERTAIN without misreporting failure at ${viewport.name}.`,
      });

      // 进一步核验自动刷新核对：后台已建好时自动关窗并切入新会话
      createMode = 'uncertain-created';
      await page.evaluate(() => document.getElementById('create-session')?.click());
      await page.waitForFunction(() => !document.getElementById('new-session-dialog')?.open, null, { timeout: 10000 });
      await page.waitForFunction(expectedId => {
        return document.querySelector('#session-items .session-item.active')?.dataset.session === expectedId;
      }, `demo-reconciled-${viewport.name}`, { timeout: 10000 });
      replaceInteractionVerified = true;

      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }

    checks.push({
      ok: replaceInteractionVerified,
      surfaceId: 'session-create-dialog',
      kind: 'interaction',
      id: 'conflict-replace',
      detail: 'Triggered conflict-replace under SESSION_CREATE_UNCERTAIN: verified neutral prompt when absent and auto-close/select when created on backend.',
    });

    // 2) Surface: harmony-dag-capacity（390x844；states: harmony-overview-tab, harmony-dag-tab）
    {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
      const page = await context.newPage();
      page.setDefaultTimeout(15000);
      const pageErrors = [];
      const serverErrors = [];
      page.on('pageerror', err => pageErrors.push(err.message));
      page.on('response', res => { if (res.status() >= 500) serverErrors.push(`${res.status()} ${res.url()}`); });

      const capacityScenario = { running: 2, queued: 0, configuredCapacity: 5, dispatchable: null, waitingReason: 'none' };
      await page.route(u => u.pathname.endsWith('/api/state'), async route => {
        try {
          const upstream = await route.fetch();
          const body = await upstream.json();
          body.capacityStatus = capacityScenario;
          await route.fulfill({ status: upstream.status(), contentType: 'application/json', body: JSON.stringify(body) });
        } catch {
          try { await route.abort(); } catch { /* closing */ }
        }
      });

      const dagRunsLoaded = page.waitForResponse(res => res.url().includes('/api/dag-runs'));
      await page.goto(`${baseUrl}/?shell=harmony`, { waitUntil: 'domcontentloaded' });
      const dagRunsRes = await dagRunsLoaded;
      if (dagRunsRes.status() !== 200) throw new Error(`GET /api/dag-runs failed: HTTP ${dagRunsRes.status()}`);
      await page.waitForFunction(() => Boolean(document.querySelector('#capacity-status [data-capacity-status]')), null, { timeout: 10000 });

      const overviewMetrics = await page.evaluate(() => {
        const panel = document.querySelector('#capacity-status [data-capacity-status]');
        const rect = panel?.getBoundingClientRect();
        const notice = document.getElementById('notice');
        return {
          shell: document.documentElement.dataset.shell || '',
          visible: Boolean(panel && getComputedStyle(panel).display !== 'none' && rect && rect.height > 0),
          text: panel?.textContent || '',
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      if (pageErrors.length) throw new Error(`pageerror at harmony-overview-tab: ${pageErrors.join('; ')}`);
      if (serverErrors.length) throw new Error(`5xx response at harmony-overview-tab: ${serverErrors.join('; ')}`);
      if (!overviewMetrics.noticeHidden) throw new Error(`Unexpected #notice banner at harmony-overview-tab: ${overviewMetrics.noticeText}`);
      if (overviewMetrics.shell !== 'harmony' || !overviewMetrics.visible || !overviewMetrics.text.includes('调度状态')) {
        throw new Error(`Harmony overview capacity panel missing: ${JSON.stringify(overviewMetrics)}`);
      }
      if (overviewMetrics.scrollWidth > overviewMetrics.innerWidth + 1) {
        throw new Error(`Horizontal overflow at harmony-overview-tab: ${overviewMetrics.scrollWidth} > ${overviewMetrics.innerWidth}`);
      }

      const overviewOut = path.join(targetDir, 'harmony-dag-capacity-390x844-harmony-overview-tab.png');
      await page.screenshot({ path: overviewOut, fullPage: true });
      captures.push({
        path: overviewOut,
        surfaceId: 'harmony-dag-capacity',
        viewport: '390x844',
        state: 'harmony-overview-tab',
      });
      checks.push({
        ok: true,
        surfaceId: 'harmony-dag-capacity',
        viewport: '390x844',
        state: 'harmony-overview-tab',
        detail: 'Verified Harmony overview tab retains #capacity-status with zero #notice errors and zero horizontal overflow at 390x844.',
      });

      await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
      await page.waitForFunction(() => document.getElementById('view-dag')?.hidden === false, null, { timeout: 10000 });
      await page.waitForFunction(() => Boolean(document.getElementById('dag-capacity-status')), null, { timeout: 10000 });

      const dagMetrics = await page.evaluate(() => {
        const cap = document.getElementById('dag-capacity-status');
        const capRect = cap?.getBoundingClientRect();
        const newDag = document.getElementById('dag-new');
        const auditBtn = document.getElementById('harmony-dag-source-audit');
        const notice = document.getElementById('notice');
        return {
          capDisplay: cap ? getComputedStyle(cap).display : '',
          capHeight: capRect?.height ?? -1,
          newDagVisible: Boolean(newDag && getComputedStyle(newDag).display !== 'none' && newDag.getBoundingClientRect().height > 0),
          auditVisible: Boolean(auditBtn && !auditBtn.hidden && getComputedStyle(auditBtn).display !== 'none' && auditBtn.getBoundingClientRect().height > 0),
          noticeHidden: Boolean(!notice || notice.hidden),
          noticeText: document.getElementById('notice-text')?.textContent?.trim() || '',
          scrollWidth: document.documentElement.scrollWidth,
          innerWidth: window.innerWidth,
        };
      });
      if (pageErrors.length) throw new Error(`pageerror at harmony-dag-tab: ${pageErrors.join('; ')}`);
      if (serverErrors.length) throw new Error(`5xx response at harmony-dag-tab: ${serverErrors.join('; ')}`);
      if (!dagMetrics.noticeHidden) throw new Error(`Unexpected #notice banner at harmony-dag-tab: ${dagMetrics.noticeText}`);
      if (dagMetrics.capDisplay !== 'none' || dagMetrics.capHeight !== 0) {
        throw new Error(`Harmony DAG tab still renders #dag-capacity-status: ${JSON.stringify(dagMetrics)}`);
      }
      if (!dagMetrics.newDagVisible || !dagMetrics.auditVisible) {
        throw new Error(`Harmony DAG toolbar missing actions: ${JSON.stringify(dagMetrics)}`);
      }
      if (dagMetrics.scrollWidth > dagMetrics.innerWidth + 1) {
        throw new Error(`Horizontal overflow at harmony-dag-tab: ${dagMetrics.scrollWidth} > ${dagMetrics.innerWidth}`);
      }

      const dagOut = path.join(targetDir, 'harmony-dag-capacity-390x844-harmony-dag-tab.png');
      await page.screenshot({ path: dagOut, fullPage: true });
      captures.push({
        path: dagOut,
        surfaceId: 'harmony-dag-capacity',
        viewport: '390x844',
        state: 'harmony-dag-tab',
      });
      checks.push({
        ok: true,
        surfaceId: 'harmony-dag-capacity',
        viewport: '390x844',
        state: 'harmony-dag-tab',
        detail: 'Verified Harmony DAG tab hides duplicate #dag-capacity-status (display:none, height:0) while keeping toolbar and stage intact at 390x844.',
      });

      await page.unrouteAll({ behavior: 'ignoreErrors' });
      await context.close();
    }

    return { ok: true, checks, captures };
  } finally {
    await browser?.close();
    await close(server);
    await close(hub.server);
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (!nodeId || !evidenceDir) {
  fail('Usage: node test/post-263-design-evidence.mjs <nodeId> <evidenceDir>');
} else if (nodeId === 'artifact-labels-api-and-ui') {
  try {
    const result = await runArtifactLabelsEvidence(evidenceDir);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack || error) + '\n');
    process.exitCode = 1;
  }
} else if (nodeId === 'session-create-and-harmony-dag-ui') {
  try {
    const result = await runSessionCreateAndHarmonyDagEvidence(evidenceDir);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack || error) + '\n');
    process.exitCode = 1;
  }
} else {
  fail(`Unsupported design-evidence node: ${nodeId}`);
}
