// 设计证据采集脚本（Plan: 2027-01-01-post-263-regression-fix）：
// - artifact-labels-api-and-ui -> surface: artifact-labels（1440x900 / 390x844，state: explicit-and-fallback-labels，interaction: open-artifacts-panel）
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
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
} else {
  fail(`Unsupported design-evidence node: ${nodeId}`);
}
