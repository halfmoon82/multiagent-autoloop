import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { ALLOWED_ACTIONS, ROOT_NODE, createRunStore } from '../src/dag-run.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createPlanDigest } from '../src/vibe-plan.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const nodeId = process.argv[2];
const evidenceDir = process.argv[3];
const viewports = [{ name: '1440x900', width: 1440, height: 900 }, { name: '390x844', width: 390, height: 844 }];

// 服务端诊断日志一律转向 stderr，保证 stdout 仅输出供 verifier.mjs 解析的纯 JSON。
const writeLog = (...args) => process.stderr.write(args.map(String).join(' ') + '\n');
console.log = writeLog;
console.info = writeLog;
console.warn = writeLog;

function fail(message) {
  process.stderr.write(String(message) + '\n');
  process.exitCode = 1;
}

async function runCapacityUiEvidence(targetDir) {
  const tempRoot = mkdtempSync(path.join(process.cwd(), '.tmp-capacity-design-'));
  const captures = [];
  const checks = [];
  const states = [
    { id: 'active', expected: ['正在执行', '1', '可立即派发', '待核验', '已配置容量', '8', '有 1 个排队任务，原因待核验'], state: { seq: 1, runs: [{ id: 1, state: 'claimed' }, { id: 2, state: 'queued' }], cards: [], lines: [], spending: {} }, snapshot: false },
    { id: 'serial-wait', expected: ['正在执行', '1', '暂无排队任务'], state: { seq: 2, runs: [{ id: 3, state: 'claimed' }], cards: [], lines: [], spending: {} }, snapshot: false },
    { id: 'unknown', expected: ['正在执行', '待核验', '可立即派发', '调度状态待核验'], state: { seq: 3, runs: null, cards: [], lines: [], spending: {} }, snapshot: true },
  ];
  let browser;
  try {
    mkdirSync(targetDir, { recursive: true });
    browser = await chromium.launch({ channel: 'chrome', headless: true });
    for (const definition of states) {
      const stateRoot = path.join(tempRoot, definition.id);
      mkdirSync(stateRoot, { recursive: true });
      writeFileSync(path.join(stateRoot, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
      const hub = await fakeHub((_req, res) => json(res, definition.state));
      const server = createConsoleServer({
        hubUrl: hub.url,
        ownerKey: 'design-evidence',
        host: '127.0.0.1',
        root: stateRoot,
        rulesFile: path.join(stateRoot, 'rules.json'),
        workerCapacity: 8,
        sessionPlugins: false,
        ...(definition.snapshot ? {} : { hubSnapshot: false }),
      }, false);
      const url = await listen(server);
      try {
        for (const viewport of viewports) {
          const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
          const page = await context.newPage();
          await page.goto(url, { waitUntil: 'networkidle' });
          // atomic-ok: the panel is rebuilt by background refresh; query all required facts in one page evaluation.
          const panel = await page.evaluate(() => {
            const node = document.querySelector('#capacity-status [data-capacity-status]');
            return node ? { state: node.getAttribute('data-capacity-status'), text: node.textContent || '' } : null;
          });
          if (!panel || !definition.expected.every(text => panel.text.includes(text))) {
            throw new Error(definition.id + '/' + viewport.name + ' capacity panel did not show expected factual state');
          }
          const file = path.join(targetDir, 'capacity-and-mission-' + viewport.name + '-' + definition.id + '.png');
          // atomic-ok: capture the current rendered document after the single atomic panel check above.
          await page.screenshot({ path: file, fullPage: true });
          captures.push({ path: file, surfaceId: 'capacity-and-mission', viewport: viewport.name, state: definition.id });
          checks.push({ ok: true, surfaceId: 'capacity-and-mission', state: definition.id, viewport: viewport.name, detail: 'Rendered ' + panel.state + ' capacity facts from the local console service.' });
          await context.close();
        }
      } finally {
        await close(server);
        await close(hub.server);
      }
    }
    return { ok: true, checks, captures };
  } finally {
    await browser?.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function createRemoteFixture(rootDir, projectPath, planId) {
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(path.join(rootDir, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(rootDir, 'device-auth.json') });
  const qr = deviceAuth.createBinding();
  const bound = deviceAuth.bindDevice({ token: qr.token, name: 'Mac 远端客户端', platform: 'macOS' });
  const dagStore = createRunStore({ directory: path.join(rootDir, 'dag-runs') });
  const nodes = [
    {
      id: 'remote-connectivity',
      title: '远端客户端功能与 DAG 操作接线',
      depends_on: [],
      contract: { input: 'PRD R7', output: '远端取消与不可用报告', error_behavior: '保留设备认证与审计', acceptance_example: 'npm test', files: ['desktop/src/device-view.mjs'] },
    },
    {
      id: 'integration-review',
      title: '整合审阅',
      depends_on: ['remote-connectivity'],
      integration_review: true,
      contract: { input: '全部业务节点', output: '只读审阅结论', error_behavior: '阻断问题不放行', acceptance_example: 'npm test', files: [] },
    },
  ];
  const planDigest = createPlanDigest({ productSpec: { decisions: [] }, plan: { plan_id: planId, decisions: [] }, nodes });
  const rootRun = dagStore.createRun({
    project: projectPath,
    planId,
    planDigest,
    nodeId: ROOT_NODE,
    role: 'dev',
    nodes,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  const dagService = createDagService({ root: rootDir, store: dagStore });
  const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: [], cards: [], lines: [], spending: {} }));
  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'design-evidence-remote',
    host: '127.0.0.1',
    root: rootDir,
    rulesFile: path.join(rootDir, 'rules.json'),
    deviceAuth,
    dagService,
    hubSnapshot: false,
    sessionPlugins: false,
  }, false);
  const url = await listen(server);
  const view = createDeviceView({
    consoleId: 'mac-remote-evidence',
    canAccess: () => true,
    bindingStore: {
      getConsole: () => ({ id: 'mac-remote-evidence', origin: url }),
      getDeviceToken: () => bound.deviceToken,
    },
    fetchImpl: fetch,
  });
  return {
    url,
    view,
    deviceAuth,
    deviceId: bound.device.id,
    deviceToken: bound.deviceToken,
    dagStore,
    runId: rootRun.runId,
    auditFile: path.join(rootDir, 'device-auth.json'),
    async dispose() {
      await close(server);
      await close(hub.server);
    },
  };
}

async function mountDeviceView(page, view) {
  await page.route('http://device.test/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    const headers = req.headers();
    const postData = req.postDataBuffer();
    const init = {
      method,
      headers,
      ...(postData && method !== 'GET' && method !== 'HEAD' ? { body: postData } : {}),
    };
    const response = await view(new Request(`nomoto://console${url.pathname}${url.search}`, init));
    const body = Buffer.from(await response.arrayBuffer());
    await route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers.entries()),
      body,
    });
  });
}

async function openActiveDagDetail(page, runId) {
  await page.goto('http://device.test/', { waitUntil: 'networkidle' });
  await page.waitForFunction(id => Boolean(document.querySelector(`[data-dag-open="${id}"]`)), runId, { timeout: 10000 });
  await page.evaluate(id => {
    const btn = document.querySelector(`[data-dag-open="${id}"]`);
    if (btn) btn.click();
  }, runId);
  await page.waitForFunction(id => {
    const view = document.querySelector('#view-dag');
    const cancelBtn = document.querySelector(`#dag-detail [data-dag-cancel="${id}"]`);
    return Boolean(view && !view.hidden && cancelBtn && !cancelBtn.disabled);
  }, runId, { timeout: 10000 });
}

async function runRemoteConnectivityEvidence(targetDir) {
  const tempRoot = mkdtempSync(path.join(process.cwd(), '.tmp-remote-design-'));
  const captures = [];
  const checks = [];
  const planId = '2026-12-30-scheduling-reliability';
  let browser;
  try {
    mkdirSync(targetDir, { recursive: true });
    browser = await chromium.launch({ channel: 'chrome', headless: true });

    for (const viewport of viewports) {
      // 1. ready 状态 + cancel-run 真实交互（Mac device-view -> /api/mobile/dag-runs/:id/cancel -> 真实服务端）
      const readyFixture = await createRemoteFixture(
        path.join(tempRoot, `ready-${viewport.name}`),
        path.join(tempRoot, `proj-ready-${viewport.name}`),
        planId,
      );
      try {
        const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await mountDeviceView(page, readyFixture.view);
        await openActiveDagDetail(page, readyFixture.runId);

        const readyState = await page.evaluate(id => {
          const detail = document.querySelector('#dag-detail');
          const cancelBtn = document.querySelector(`#dag-detail [data-dag-cancel="${id}"]`);
          return {
            detailText: detail?.textContent || '',
            cancelText: cancelBtn?.textContent?.trim() || '',
          };
        }, readyFixture.runId);
        if (!readyState.detailText.includes(planId) || !readyState.cancelText.includes('取消')) {
          throw new Error(`ready/${viewport.name} did not render expected DAG detail and cancel action`);
        }

        const readyFile = path.join(targetDir, `remote-operations-${viewport.name}-ready.png`);
        await page.screenshot({ path: readyFile, fullPage: true });
        captures.push({ path: readyFile, surfaceId: 'remote-operations', viewport: viewport.name, state: 'ready' });
        checks.push({
          ok: true,
          surfaceId: 'remote-operations',
          state: 'ready',
          viewport: viewport.name,
          detail: 'Rendered active DAG detail and cancel control through real Mac device-view and console server.',
        });

        page.once('dialog', dialog => dialog.accept());
        await page.evaluate(id => {
          const cancelBtn = document.querySelector(`#dag-detail [data-dag-cancel="${id}"]`);
          if (cancelBtn) cancelBtn.click();
        }, readyFixture.runId);
        await page.waitForFunction(() => {
          const detail = document.querySelector('#dag-detail');
          return Boolean(detail && detail.textContent?.includes('取消中'));
        }, null, { timeout: 10000 });

        const serverRun = readyFixture.dagStore.getRun(readyFixture.runId);
        const audit = JSON.parse(readFileSync(readyFixture.auditFile, 'utf8')).audit || [];
        const hasAudit = audit.some(entry => entry.action === 'dag.cancel' && entry.result === 'ok' && entry.runId === readyFixture.runId && entry.sourceDeviceId === readyFixture.deviceId);
        if (!serverRun?.publish?.cancelRequested || !hasAudit) {
          throw new Error(`cancel-run/${viewport.name} did not persist server cancelRequested state and dag.cancel audit`);
        }
        checks.push({
          ok: true,
          kind: 'interaction',
          id: 'cancel-run',
          surfaceId: 'remote-operations',
          viewport: viewport.name,
          detail: 'Clicked real DAG cancel action through device-view; UI transitioned to 取消中 and server persisted cancelRequested + dag.cancel audit.',
        });
        await context.close();
      } finally {
        await readyFixture.dispose();
      }

      // 2. failure 状态：设备授权被吊销后点击取消，真实返回 401 并在页面展示可读错误提示，不篡改运行状态
      const failureFixture = await createRemoteFixture(
        path.join(tempRoot, `failure-${viewport.name}`),
        path.join(tempRoot, `proj-failure-${viewport.name}`),
        planId,
      );
      try {
        const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height } });
        const page = await context.newPage();
        page.setDefaultTimeout(10000);
        await mountDeviceView(page, failureFixture.view);
        await openActiveDagDetail(page, failureFixture.runId);

        failureFixture.deviceAuth.revokeDevice(failureFixture.deviceId, {
          type: 'device',
          deviceId: failureFixture.deviceId,
          token: failureFixture.deviceToken,
        });

        page.once('dialog', dialog => dialog.accept());
        await page.evaluate(id => {
          const cancelBtn = document.querySelector(`#dag-detail [data-dag-cancel="${id}"]`);
          if (cancelBtn) cancelBtn.click();
        }, failureFixture.runId);
        await page.waitForFunction(() => {
          const notice = document.querySelector('#notice');
          const toast = document.querySelector('#toast');
          const text = `${notice?.textContent || ''} ${toast?.textContent || ''}`;
          return text.includes('设备未授权') || text.includes('授权已失效') || text.includes('重新绑定');
        }, null, { timeout: 10000 });

        if (failureFixture.dagStore.getRun(failureFixture.runId)?.publish?.cancelRequested) {
          throw new Error(`failure/${viewport.name} must not mutate server cancelRequested on revoked token`);
        }

        const failureFile = path.join(targetDir, `remote-operations-${viewport.name}-failure.png`);
        await page.screenshot({ path: failureFile, fullPage: true });
        captures.push({ path: failureFile, surfaceId: 'remote-operations', viewport: viewport.name, state: 'failure' });
        checks.push({
          ok: true,
          surfaceId: 'remote-operations',
          state: 'failure',
          viewport: viewport.name,
          detail: 'Revoked remote device cancel returned 401 with visible user-facing failure notice and left run state unchanged.',
        });
        await context.close();
      } finally {
        await failureFixture.dispose();
      }
    }
    return { ok: true, checks, captures };
  } finally {
    await browser?.close();
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

if (!nodeId || !evidenceDir) {
  fail('Usage: node test/scheduling-design-evidence.mjs <nodeId> <evidenceDir>');
} else if (nodeId === 'capacity-ui') {
  try {
    const result = await runCapacityUiEvidence(evidenceDir);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack || error) + '\n');
    process.exitCode = 1;
  }
} else if (nodeId === 'remote-connectivity') {
  try {
    const result = await runRemoteConnectivityEvidence(evidenceDir);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    process.stderr.write(String(error?.stack || error) + '\n');
    process.exitCode = 1;
  }
} else {
  fail('Unsupported design-evidence node: ' + nodeId);
}
