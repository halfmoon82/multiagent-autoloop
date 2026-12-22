// 华为 Pura X Max 双面 √2:1 阔屏自适应工作台共享测试夹具与总入口：
// 拆为三份按模块隔离的浏览器回归：
// - test/browser-harmony-topbar.spec.mjs（顶栏、折叠态导航、常规桌面页零回归）
// - test/browser-harmony-dag.spec.mjs（DAG 舞台、RING_BULGE 扇区与归档折叠）
// - test/browser-harmony-session.spec.mjs（会话层级、插件/产物、副栏与双屏开合连续性）
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

export async function withHarmonyPuraEnv(fn) {
  const root = mkdtempSync(path.join(tmpdir(), 'harmony-pura-data-'));
  const profile = mkdtempSync(path.join(tmpdir(), 'harmony-pura-profile-'));
  const fakeHome = path.join(root, 'home');
  const codexDir = path.join(fakeHome, '.codex');
  const repoA = path.join(root, 'multiagent-autoloop');
  const repoB = path.join(root, 'nomoto-harmony');
  mkdirSync(path.join(repoA, '.git'), { recursive: true });
  mkdirSync(path.join(repoB, '.git'), { recursive: true });
  mkdirSync(codexDir, { recursive: true });

  writeFileSync(path.join(root, 'config.json'), JSON.stringify({ projectRoots: [root], approvedProjects: [repoA, repoB] }));
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { fake: { name: 'Codex ACP', use: 'command', access: 'read' } },
    rules: [{ name: 'pura 巡检', when: { cron: '0 9 * * *' }, to: 'fake', cwd: repoA, prompt: '巡检', resume: false }],
  }));

  // 标准 MCP Apps 隔离沙箱面板插件夹具 + 本机只读导入配置
  const panelFixture = path.join(root, 'pura-mcp-panel.mjs');
  const panelHtml = '<!doctype html><html lang="zh-CN"><body><div id="pura-sandbox-ok">PURA_PLUGIN_SANDBOX_OK</div></body></html>';
  writeFileSync(panelFixture, `
const html = ${JSON.stringify(panelHtml)};
let buf = '';
process.stdin.on('data', chunk => {
  buf += chunk.toString();
  let idx;
  while ((idx = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.id == null) continue;
    const reply = result => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
    if (msg.method === 'initialize') reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'pura-canvas', version: '1.0.0' } });
    else if (msg.method === 'tools/list') reply({ tools: [{ name: 'inspect_fold', description: '双屏检查', inputSchema: { type: 'object', properties: {} }, _meta: { ui: { resourceUri: 'ui://pura-canvas/panel' } } }] });
    else if (msg.method === 'resources/list') reply({ resources: [{ uri: 'ui://pura-canvas/panel', name: '双屏画布', mimeType: 'text/html;profile=mcp-app' }] });
    else if (msg.method === 'resources/read') reply({ contents: [{ uri: 'ui://pura-canvas/panel', mimeType: 'text/html;profile=mcp-app', text: html }] });
  }
});
`);

  writeFileSync(path.join(codexDir, 'config.toml'), `
[mcp_servers.pura_local_helper]
command = "${process.execPath}"
args = ["-e", "/* local helper */"]
`);

  const store = createRunStore({ directory: path.join(root, 'dag-runs') });
  const nodesVpn = [
    { id: 'vpn-core', title: '内嵌隧道核心', depends_on: [], contract: { input: 'i', output: '隧道核心', error_behavior: 'e', acceptance_example: 'a', files: ['src/vpn.mjs'] } },
    { id: 'vpn-pair', title: '六位对位码绑定', depends_on: ['vpn-core'], contract: { input: 'i', output: '对位码握手', error_behavior: 'e', acceptance_example: 'a', files: ['src/pair.mjs'] } },
    { id: 'integration-review', title: '整合审阅', depends_on: ['vpn-pair'], contract: { input: 'i', output: '只读审阅', error_behavior: 'e', acceptance_example: 'a', files: [] } },
  ];
  const nodesHarmony = [
    { id: 'hm-push', title: '鸿蒙推送分流', depends_on: [], contract: { input: 'i', output: 'Push v3', error_behavior: 'e', acceptance_example: 'a', files: ['src/push.mjs'] } },
    { id: 'hm-shell', title: '原生鸿蒙舞台壳', depends_on: [], contract: { input: 'i', output: 'Stage 壳', error_behavior: 'e', acceptance_example: 'a', files: ['harmony/app.json5'] } },
    { id: 'pura-workbench', title: '双屏自适应工作台', depends_on: [], contract: { input: 'i', output: '双屏工作台', error_behavior: 'e', acceptance_example: 'a', files: ['public/app.mjs'] } },
    { id: 'integration-review', title: '双端整合审阅', depends_on: ['hm-push', 'hm-shell', 'pura-workbench'], contract: { input: 'i', output: '整合审阅', error_behavior: 'e', acceptance_example: 'a', files: [] } },
  ];

  // 1 条已归档终态 DAG + 2 条活跃在途 DAG
  const archivedDag = store.createRun({
    project: repoA, planId: 'mac-notify-reliability', planDigest: '1'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: nodesVpn,
  });
  store.cancel(archivedDag.runId);

  const activeDagA = store.createRun({
    project: repoA, planId: 'app-vpn-channel', planDigest: '2'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: nodesVpn,
  });
  store.updateRun(activeDagA.runId, {
    publish: {
      nodes: {
        'vpn-core': { state: 'merged', mergeCommit: 'abc1234' },
        'vpn-pair': { state: 'in_progress', slot: 1, branch: 'feat/vpn-pair' },
        'integration-review': { state: 'pending' },
      },
    },
  });

  const activeDagB = store.createRun({
    project: repoB, planId: 'harmony-pura-x-max', planDigest: '3'.repeat(64),
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS], nodes: nodesHarmony,
  });
  store.updateRun(activeDagB.runId, {
    publish: {
      nodes: {
        'hm-push': { state: 'merged', mergeCommit: 'def5678' },
        'hm-shell': { state: 'in_review', slot: 2, branch: 'feat/hm-shell' },
        'pura-workbench': { state: 'in_progress', slot: 3, branch: 'feat/pura-workbench' },
        'integration-review': { state: 'pending' },
      },
    },
  });

  const dagService = createDagService({ root, store, log() {} });

  const snapshot = {
    seq: 1,
    totals: { running: 2, queued: 0, retrying: 1, unknown: 0, doneToday: 5 },
    spending: { today: { rounds: 5, tokens: 24000, cost: 0.86, missingCost: 0 } },
    cards: [
      {
        id: 42,
        state: 'open',
        title: '真机 UDID 到手后是否立即启用自动打包？',
        text: 'Pura X Max 到手登记 .p7b 后可一键生成签名包。',
        options: ['立即生成签名包', '仅保留手动触发'],
        rule: 'pura 巡检',
        createdAt: '2026-12-18T04:00:00Z',
      },
    ],
    agents: [{ id: 'fake', name: 'Codex ACP', worker: 'test', online: true }],
    channels: [{ id: 'desktop', name: '桌面通知', online: true }],
    lines: [{ name: 'pura 巡检', paused: null, totals: { running: 1, queued: 0, retrying: 0, unknown: 0, done: 5, nothing: 0, doneToday: 5 }, usage: { input: 1000, output: 500, cost: 0.25 } }],
    runs: [
      { id: 101, rule: 'pura 巡检', agent: 'fake', state: 'claimed', attempts: 0, createdAt: '2026-12-18T04:10:00Z', summary: '正在执行双屏节点' },
      { id: 102, rule: 'pura 巡检', agent: 'fake', state: 'queued', attempts: 2, createdAt: '2026-12-18T04:05:00Z', summary: '等待重试核实' },
      { id: 103, rule: 'pura 巡检', agent: 'fake', state: 'done', finishedAt: new Date().toISOString(), usage: { input: 600, output: 400, cost: 0.18 }, summary: '完成服务端推送适配' },
    ],
    timers: [],
    hasMore: false,
  };

  const hub = await fakeHub((_req, res) => json(res, snapshot));

  const longMessages = Array.from({ length: 18 }, (_, i) => ([
    { role: 'user', text: `第 ${i + 1} 轮双屏审稿意见：请核对 Pura X Max 内外屏布局与零语音隔离细节。`, at: '2026-12-18T03:00:00Z' },
    { role: 'agent', text: `第 ${i + 1} 轮定案反馈：已完成 html[data-shell="harmony"] 隔离、外屏 5 栏多 DAG 胶囊与内屏 38px 顶栏核对。`, at: '2026-12-18T03:01:00Z' },
  ])).flat();

  const designSession = {
    id: 'sess-pura-design',
    kind: 'design',
    sessionId: 'acp-pura-design',
    agent: 'Codex ACP',
    model: 'gpt-5.4',
    project: repoA,
    cwd: repoA,
    title: '原生鸿蒙 Pura X Max 双屏工作台设计',
    status: 'idle',
    statusText: '待命',
    prompt: '设计 Pura X Max 原生鸿蒙独立客户端与双面阔屏工作台',
    planApproved: false,
    designChallenge: { status: 'ready', phase: 'full-plan', reason: '' },
    messages: longMessages,
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [
      {
        id: 'dec-fold-threshold',
        status: 'pending',
        question: '分屏窄窗切换外屏布局采用哪个窗口阈值？',
        impact: '决定鸿蒙 1/2 分屏与合盖外屏的导航栏形态。',
        reason: '对齐 HarmonyOS 600vp 标准折叠断点。',
        options: [
          { label: '采用 600vp 标准断点', benefit: '外屏与 1/2 分屏统一清爽 5 栏', cost: '需同步监听窗口变化', recommended: true },
          { label: '固定物理像素阈值', benefit: '实现简单', cost: '分屏小窗可能挤压双栏', recommended: false },
        ],
      },
    ],
    decisionRejects: [],
    createdAt: '2026-12-18T02:00:00Z',
    updatedAt: '2026-12-18T04:15:00Z',
  };

  const schedulingSession = {
    id: 'sess-pura-sched',
    kind: 'scheduling',
    sessionId: 'acp-pura-sched',
    agent: 'Codex ACP',
    model: 'gpt-5.4',
    project: repoA,
    cwd: repoA,
    title: '主仓 DAG 调度监工',
    status: 'idle',
    statusText: '待命',
    prompt: '监控 Wave 1 三节点并行进度',
    messages: [{ role: 'agent', text: 'Wave 1 三个节点均已进入独立槽位推进。', at: '2026-12-18T04:12:00Z' }],
    liveText: '',
    busy: false,
    queued: [],
    queuedCount: 0,
    pendingPermissions: [],
    decisions: [],
    decisionRejects: [],
    createdAt: '2026-12-18T02:10:00Z',
    updatedAt: '2026-12-18T04:12:00Z',
  };

  const sessionsFake = {
    records: [schedulingSession, designSession],
    archived: [
      {
        id: 'arch-pura-prev-0001',
        project: repoA,
        agent: 'Codex ACP',
        prompt: '上一轮 VPN 绑定归档会话',
        messages: [{ role: 'user', text: '归档记录核对', at: '2026-12-17T01:00:00Z' }],
        createdAt: '2026-12-17T01:00:00Z',
        updatedAt: '2026-12-17T01:05:00Z',
        endStatus: 'completed',
      },
    ],
    async list() { return this.records; },
    async listArchived() { return this.archived; },
    async close(id) {
      const idx = this.records.findIndex(item => item.id === id);
      if (idx < 0) { const err = new Error('调度会话不存在'); err.status = 404; throw err; }
      const [removed] = this.records.splice(idx, 1);
      const archived = {
        ...removed,
        status: 'closed',
        endStatus: 'closed',
        updatedAt: new Date().toISOString(),
      };
      this.archived.unshift(archived);
      return archived;
    },
    async send(id, text) {
      const session = this.records.find(item => item.id === id);
      session.messages.push({ role: 'user', text }, { role: 'agent', text: `收到：${text}` });
      return session;
    },
    async listSessionArtifacts(id) {
      if (!this.records.some(s => s.id === id)) { const err = new Error('会话不存在'); err.status = 404; throw err; }
      return [
        { path: 'docs/2026-12-18-harmony-pura-x-max-design.html', name: '2026-12-18-harmony-pura-x-max-design.html', size: 4200, at: '2026-12-18T04:00:00Z', kind: 'doc' },
        { path: 'docs/2026-12-18-harmony-pura-x-max-prd.md', name: '2026-12-18-harmony-pura-x-max-prd.md', size: 2100, at: '2026-12-18T04:00:00Z', kind: 'doc' },
      ];
    },
    async readSessionArtifact(_id, relPath) {
      return { path: relPath, name: path.basename(relPath), content: '# Pura X Max 产物预览\n\n双屏工作台已就绪。' };
    },
    async resolveSessionDownload(_id, relPath) {
      const target = path.join(root, path.basename(relPath));
      writeFileSync(target, 'pura-artifact-bytes');
      return { real: target, name: path.basename(relPath), size: 19 };
    },
    dispose() {},
  };

  const sourceAuditsPayload = {
    active: [],
    history: [],
    pendingCards: [
      {
        id: 'audit-pura-1',
        project: repoA,
        projectLabel: 'multiagent-autoloop',
        filteredMinorCount: 2,
        findings: [
          { id: 'leap-fold-cache', title: '双屏折叠零重排缓存', benefit: '切换耗时降低 10x', risk: '低', evidenceRef: 'public/app.mjs' },
          { id: 'leap-ring-gpu', title: '膨出环 SVG 合成层复用', benefit: '减少重绘', risk: '低', evidenceRef: 'public/progress-view.mjs' },
        ],
      },
    ],
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'pura-owner-key',
    rulesFile: path.join(root, 'rules.json'),
    root,
    projectRoots: [root],
    pluginScanHome: fakeHome,
    pluginScanCodexHome: codexDir,
    dagService,
  }, sessionsFake);

  const url = await listen(server);
  await fetch(`${url}/api/session-plugins`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-console-request': '1' },
    body: JSON.stringify({
      id: 'pura-canvas',
      name: '双屏画布插件',
      transport: 'stdio',
      command: process.execPath,
      args: [panelFixture],
      hasPanel: true,
      panelUri: 'ui://pura-canvas/panel',
    }),
  });

  let context;
  try {
    context = await chromium.launchPersistentContext(profile, {
      channel: 'chrome',
      headless: true,
      viewport: { width: 1264, height: 1848 },
    });
    const page = await context.newPage();
    const pageErrors = [];
    const dialogs = [];
    page.on('dialog', dialog => {
      dialogs.push(dialog.message());
      void dialog.accept();
    });
    page.on('pageerror', err => pageErrors.push(err.message));
    await page.route('**/api/source-audits', route => route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(sourceAuditsPayload),
    }));

    const assertNoOverflow = async label => {
      const ok = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
      assert.equal(ok, true, `${label}: 页面不得横向溢出`);
    };

    await fn({ page, url, root, repoA, repoB, designSession, schedulingSession, sessionsFake, assertNoOverflow, pageErrors, dialogs });
  } finally {
    if (context) await context.close().catch(() => {});
    await close(server).catch(() => {});
    await close(hub.server).catch(() => {});
    rmSync(root, { recursive: true, force: true });
    rmSync(profile, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [{ runHarmonyTopbarSpec }, { runHarmonyDagSpec }, { runHarmonySessionSpec }] = await Promise.all([
    import('./browser-harmony-topbar.spec.mjs'),
    import('./browser-harmony-dag.spec.mjs'),
    import('./browser-harmony-session.spec.mjs'),
  ]);
  await withHarmonyPuraEnv(async env => {
    await runHarmonyDagSpec(env);
    await runHarmonySessionSpec(env);
    await runHarmonyTopbarSpec(env);
  });
}
