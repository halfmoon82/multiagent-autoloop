// 华为 Pura X Max 双面 √2:1 阔屏自适应工作台与常规网页零回归浏览器验收：
// ① ?shell=harmony 在 1264×1848 与 440×640 下：data-fold-mode="outer"、5 栏底栏、零可见 .voice-mic、
//    多活跃 DAG [data-harmony-dag-capsule] 秒切 RING_BULGE 扇区膨出环与归档折叠、外屏会话列表↔详情与插件/产物可用；
// ② 在 2584×1828 与 1828×2584 下：data-fold-mode="inner"、左侧 54px 竖向 7 工作区图标轨、
//    会话左栏 212px（收起 28px）、会话顶栏 38px nowrap 单行不折行、右侧 276px 副栏默认收起、
//    点 [data-harmony-progress-toggle] 展开/收起『项目任务进度』；
// ③ 从 2584×1828 动态切至 1264×1848 再切至 440×640：会话 DOM 零销毁重建，未发草稿、滚动锚点与卡片选项 100% 保留；
// ④ 无 ?shell=harmony 默认桌面页面：6 项基线导航与 .voice-mic 原样保留零回归。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { createConsoleServer } from '../src/server.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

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
  page.on('dialog', dialog => dialog.accept());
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

  // =========================================================================
  // ① 外屏与 <600vp 分屏窄窗（?shell=harmony @ 1264×1848 与 440×640）
  // =========================================================================
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.goto(`${url}/?shell=harmony`);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();

  for (const vp of [{ width: 1264, height: 1848, label: 'outer-1264x1848' }, { width: 440, height: 640, label: 'split-440x640' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer');
    const outerMeta = await page.evaluate(() => {
      const html = document.documentElement;
      const isVisible = el => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const navButtons = [...document.querySelectorAll('.navigation [data-view]')].filter(isVisible);
      const visibleMics = [...document.querySelectorAll('.voice-mic')].filter(isVisible);
      const navRect = document.querySelector('.navigation')?.getBoundingClientRect();
      return {
        shell: html.dataset.shell,
        foldMode: html.dataset.foldMode,
        visibleViews: navButtons.map(btn => btn.dataset.view),
        visibleLabels: navButtons.map(btn => btn.textContent.replace(/\s+/g, ' ').trim()),
        visibleMicCount: visibleMics.length,
        navBottomAnchored: Boolean(navRect && Math.abs(navRect.bottom - window.innerHeight) <= 2),
      };
    });
    assert.equal(outerMeta.shell, 'harmony', `${vp.label}: data-shell 应为 harmony`);
    assert.equal(outerMeta.foldMode, 'outer', `${vp.label}: data-fold-mode 应为 outer`);
    assert.deepEqual(outerMeta.visibleViews, ['overview', 'sessions', 'dag', 'cards', 'admin'], `${vp.label}: 外屏底栏应固定精简为 5 栏`);
    assert.equal(outerMeta.visibleLabels.some(t => t.includes('产物')), false, `${vp.label}: 不得存在独立产物主导航 Tab`);
    assert.equal(outerMeta.visibleMicCount, 0, `${vp.label}: 鸿蒙端全界面必须零可见 .voice-mic`);
    assert.equal(outerMeta.navBottomAnchored, true, `${vp.label}: 外屏 5 栏导航应固定于底部`);
    await assertNoOverflow(vp.label);
  }

  // 外屏多活跃 DAG 粘性胶囊秒切 + RING_BULGE 扇区膨出 SVG 圆环 + 下方节点详情 + 底部归档折叠
  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.evaluate(() => document.querySelector('.navigation [data-view="dag"]')?.click());
  await page.waitForFunction(() => document.querySelectorAll('#view-dag [data-harmony-dag-capsule]').length >= 2);
  // 胶囊来自 run 列表，扇区要等 DAG 详情异步到达后才渲染；只等胶囊会在详情未到时读到空环。
  await page.waitForFunction(() => {
    const segs = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')];
    return segs.some(s => s.classList.contains('selected')) && segs.some(s => !s.classList.contains('selected'));
  });

  const dagBeforeSwitch = await page.evaluate(() => {
    const capsules = [...document.querySelectorAll('#view-dag [data-harmony-dag-capsule]')];
    const segs = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')];
    const selected = segs.find(s => s.classList.contains('selected'));
    const unselected = segs.find(s => !s.classList.contains('selected'));
    return {
      capsuleIds: capsules.map(c => c.dataset.harmonyDagCapsule),
      activeCapsuleId: capsules.find(c => c.classList.contains('active'))?.dataset.harmonyDagCapsule || '',
      segCount: segs.length,
      bulgeDiff: selected && unselected ? Number(selected.getAttribute('stroke-width')) - Number(unselected.getAttribute('stroke-width')) : 0,
      detailText: document.querySelector('#harmony-dag-stage .overview-node')?.textContent || '',
    };
  });
  assert.ok(dagBeforeSwitch.capsuleIds.length >= 2, '应渲染至少 2 枚在途 DAG 切换胶囊');
  assert.equal(dagBeforeSwitch.bulgeDiff, 12, '选中扇区向外膨出宽度应精确等于 RING_BULGE=12');

  // 点击同一环内另一扇区：膨出扇区与紧邻下方的节点详情联动更新
  const pickedNodeResult = await page.evaluate(() => {
    const targetSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => !s.classList.contains('selected'));
    const targetId = targetSeg?.dataset.ringNode || '';
    targetSeg?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    const afterSeg = document.querySelector(`#harmony-dag-stage .ring-seg[data-ring-node="${CSS.escape(targetId)}"]`);
    const otherSeg = [...document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]')].find(s => s.dataset.ringNode !== targetId);
    const ringRect = document.querySelector('#harmony-dag-stage .overview-ring')?.getBoundingClientRect();
    const detailRect = document.querySelector('#harmony-dag-stage .overview-node')?.getBoundingClientRect();
    return {
      targetId,
      isSelected: Boolean(afterSeg?.classList.contains('selected')),
      bulgeDiff: afterSeg && otherSeg ? Number(afterSeg.getAttribute('stroke-width')) - Number(otherSeg.getAttribute('stroke-width')) : 0,
      detailBelowRing: Boolean(ringRect && detailRect && detailRect.top >= ringRect.bottom - 4),
    };
  });
  assert.equal(pickedNodeResult.isSelected, true, '点击扇区后该扇区应进入膨出选中态');
  assert.equal(pickedNodeResult.bulgeDiff, 12, '新选中扇区膨出厚度应保持 RING_BULGE=12');
  assert.equal(pickedNodeResult.detailBelowRing, true, '外屏节点详情应紧邻圆环正下方展示');

  // 点击另一枚活跃 DAG 胶囊：原地秒切主舞台圆环与节点详情，且底部已归档任务环支持折叠展开
  const switchedDag = await page.evaluate(() => {
    const otherCap = [...document.querySelectorAll('#view-dag [data-harmony-dag-capsule]')].find(c => !c.classList.contains('active'));
    const nextRunId = otherCap?.dataset.harmonyDagCapsule || '';
    otherCap?.click();
    const archToggle = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-toggle]');
    const archListBefore = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]')?.hidden;
    archToggle?.click();
    const archListEl = document.querySelector('#harmony-dag-stage [data-harmony-dag-archive-list]');
    return {
      nextRunId,
      activeAfter: document.querySelector('#view-dag [data-harmony-dag-capsule].active')?.dataset.harmonyDagCapsule || '',
      stageRunId: document.querySelector('#harmony-dag-stage [data-harmony-active-run]')?.dataset.harmonyActiveRun || '',
      segCountAfter: document.querySelectorAll('#harmony-dag-stage .ring-seg[data-ring-node]').length,
      archCollapsedInitially: archListBefore === true,
      archExpandedAfterClick: archListEl ? !archListEl.hidden : false,
      archText: archListEl?.textContent || '',
    };
  });
  assert.equal(switchedDag.activeAfter, switchedDag.nextRunId, '点击胶囊后应立即激活目标 DAG 胶囊');
  assert.equal(switchedDag.stageRunId, switchedDag.nextRunId, '主舞台圆环应原地秒切至目标在途 DAG');
  assert.notEqual(switchedDag.segCountAfter, dagBeforeSwitch.segCount, '切换不同节点数的活跃 DAG 后圆环扇区数应即时变化');
  assert.equal(switchedDag.archCollapsedInitially, true, '外屏底部已归档任务环默认应折叠');
  assert.equal(switchedDag.archExpandedAfterClick, true, '点击已归档任务环折叠条应展开历史归档项');
  assert.match(switchedDag.archText, /mac-notify-reliability/, '已归档列表应显示终态归档 DAG');

  // 外屏会话列表 ↔ 会话详情切换，且保留三类筛选、归档、会话插件（一键导入与无源沙箱）与本会话产物
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());
  await page.waitForFunction(() => !document.getElementById('view-sessions')?.hidden);
  await page.evaluate(() => document.querySelector('.session-kind-tabs [data-kind="design"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#session-items .session-item[data-session="sess-pura-design"]')));

  // 点击会话进入外屏详情页，再点返回回到会话列表，再点回详情页
  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-pura-design"] .session-select')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');
  const outerSessionCheck = await page.evaluate(() => {
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().height > 0);
    return {
      sidebarHiddenInDetail: !isVisible(document.getElementById('session-sidebar')),
      workspaceVisibleInDetail: isVisible(document.getElementById('session-workspace')),
      visibleMicInComposer: [...document.querySelectorAll('#session-workspace .voice-mic')].filter(isVisible).length,
      hasChallengeBtn: Boolean(document.querySelector('#session-workspace [data-action="design-challenge"]')),
      hasApproveBtn: Boolean(document.querySelector('#session-workspace [data-action="approve-plan"]')),
    };
  });
  assert.equal(outerSessionCheck.sidebarHiddenInDetail, true, '外屏进入会话详情后应隐藏列表栏');
  assert.equal(outerSessionCheck.workspaceVisibleInDetail, true, '外屏进入会话详情后应展示会话工作区');
  assert.equal(outerSessionCheck.visibleMicInComposer, 0, '外屏会话输入栏必须零可见语音按钮');
  assert.equal(outerSessionCheck.hasChallengeBtn, true, '外屏会话详情应保留 100 倍挑战入口');
  assert.equal(outerSessionCheck.hasApproveBtn, true, '外屏设计会话应保留放行落盘入口');

  for (const viewport of [{ width: 1264, height: 1848 }, { width: 2584, height: 1828 }]) {
    await page.setViewportSize(viewport);
    const focusResult = await page.evaluate(async () => {
      const { refreshSessions } = await import('/app.mjs');
      const input = document.querySelector('#session-workspace textarea[name="message"]');
      input.focus();
      input.value = '';
      const originalFocus = HTMLElement.prototype.focus;
      let focusCalls = 0;
      HTMLElement.prototype.focus = function (...args) {
        if (this.matches('textarea[name="message"]')) focusCalls++;
        return originalFocus.apply(this, args);
      };
      try {
        await refreshSessions({ force: true });
        const sameInput = input === document.querySelector('#session-workspace textarea[name="message"]');
        const stillFocused = document.activeElement === input;
        document.activeElement.blur();
        await refreshSessions({ force: true });
        return { sameInput, stillFocused, focusCalls, blurred: document.activeElement.tagName !== 'TEXTAREA' };
      } finally { HTMLElement.prototype.focus = originalFocus; }
    });
    assert.equal(focusResult.sameInput, true, 'polling retains the focused empty composer node');
    assert.equal(focusResult.stillFocused, true, 'polling retains existing focus without requesting the keyboard');
    assert.equal(focusResult.focusCalls, 0, 'polling never calls focus on a mobile composer, including after blur');
    assert.equal(focusResult.blurred, true, 'keyboard dismissal is not undone by polling');
  }
  await page.setViewportSize({ width: 1264, height: 1848 });

  // 返回列表验证新建会话、三类筛选与已归档入口仍在，再重新点进会话详情
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'list');
  const outerListCheck = await page.evaluate(() => ({
    hasNewBtn: Boolean(document.getElementById('session-new')),
    kindCount: document.querySelectorAll('.session-kind-tabs [data-kind]').length,
    hasArchiveToggle: Boolean(document.getElementById('archived-toggle')),
  }));
  assert.equal(outerListCheck.hasNewBtn, true);
  assert.equal(outerListCheck.kindCount, 3);
  assert.equal(outerListCheck.hasArchiveToggle, true);

  // Native click completion can arrive after pointer capture was lost to the shell.
  await page.evaluate(() => {
    const button = document.querySelector('#session-items [data-session="sess-pura-design"] .session-select');
    button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch', pointerId: 7 }));
    button.dispatchEvent(new PointerEvent('lostpointercapture', { bubbles: true, pointerType: 'touch', pointerId: 7 }));
    button.click();
  });
  designSession.title = '外屏轮询更新后的会话';
  const newOuterSession = { ...designSession, id: 'sess-outer-new', title: '外屏新增会话' };
  sessionsFake.records.push(newOuterSession);
  await page.evaluate(async () => { await (await import('/app.mjs')).refreshSessions({ force: true }); });
  const outerPoll = await page.evaluate(() => ({
    title: document.querySelector('#session-items [data-session="sess-pura-design"] strong')?.textContent,
    added: Boolean(document.querySelector('#session-items [data-session="sess-outer-new"]')),
  }));
  assert.equal(outerPoll.title, designSession.title, 'outer list updates after native click completion even while hidden');
  assert.equal(outerPoll.added, true, 'outer polling mounts newly discovered sessions');
  designSession.title = '外屏手动刷新后的会话';
  await page.evaluate(async () => {
    document.querySelector('#session-workspace [data-action="harmony-back-sessions"]')?.click();
    await (await import('/app.mjs')).manualRefresh();
  });
  assert.equal(await page.locator('#session-items [data-session="sess-pura-design"] strong').textContent(), designSession.title, 'manual refresh updates the visible outer list');
  sessionsFake.records.splice(sessionsFake.records.indexOf(newOuterSession), 1);

  await page.evaluate(() => document.querySelector('#session-items .session-item[data-session="sess-pura-design"] .session-select')?.click());
  await page.waitForFunction(() => document.getElementById('view-sessions')?.dataset.outerSessionPane === 'detail');

  // 外屏本会话产物展开核验
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-artifacts"]')?.click());
  await page.waitForFunction(() => (document.getElementById('session-workspace')?.textContent || '').includes('2026-12-18-harmony-pura-x-max-design.html'));

  // 外屏会话插件管理、一键只读扫描本机导入（禁手工命令输入）与 [对话 | 插件] 无源沙箱面板切换核验
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-plugins"]')?.click());
  await page.waitForFunction(() => {
    const pane = document.getElementById('session-plugin-pane');
    return Boolean(pane && !pane.hidden && pane.textContent.includes('双屏画布插件'));
  });
  const pluginDeviceBoundary = await page.evaluate(() => ({
    hasLocalImportBtn: Boolean(document.querySelector('#session-plugin-pane [data-plugin-import-open="1"]')),
    hasManualCommandAddBtn: Boolean(document.querySelector('#session-plugin-pane [data-plugin-add-open]')),
    hasOuterSegbar: !document.getElementById('harmony-outer-segbar')?.hidden,
  }));
  assert.equal(pluginDeviceBoundary.hasLocalImportBtn, true, '外屏插件面板应提供一键只读扫描导入入口');
  assert.equal(pluginDeviceBoundary.hasManualCommandAddBtn, false, '鸿蒙端不得开放手工输入命令添加插件');
  assert.equal(pluginDeviceBoundary.hasOuterSegbar, true, '外屏开启插件面板后应显示 [对话 | 插件] 分段切换');

  // 点击一键导入本机配置 → 扫描到 pura_local_helper 并执行导入
  await page.evaluate(() => document.querySelector('#session-plugin-pane [data-plugin-import-open="1"]')?.click());
  await page.waitForFunction(() => {
    const btn = document.getElementById('plugin-import-submit');
    return Boolean(btn && !btn.disabled);
  });
  await page.evaluate(() => document.getElementById('plugin-import-submit')?.click());
  await page.waitForFunction(() => (document.getElementById('session-plugin-pane')?.textContent || '').includes('pura'));

  // 打开无源沙箱面板并测试外屏 [对话 | 插件] 无缝切换
  await page.evaluate(() => {
    const openPanelBtn = [...document.querySelectorAll('#session-plugin-pane button')].find(b => b.textContent.includes('打开面板'));
    openPanelBtn?.click();
  });
  await page.waitForFunction(() => {
    const frame = document.querySelector('#session-plugin-pane iframe.plugin-sandbox-frame');
    return Boolean(frame && frame.getAttribute('sandbox') === 'allow-scripts');
  });
  await page.evaluate(() => document.querySelector('#harmony-outer-segbar [data-action="harmony-outer-pview"][data-id="chat"]')?.click());
  assert.equal(await page.evaluate(() => document.getElementById('session-workspace')?.dataset.outerPview), 'chat');
  await page.evaluate(() => document.querySelector('#harmony-outer-segbar [data-action="harmony-outer-pview"][data-id="plugin"]')?.click());
  assert.equal(await page.evaluate(() => document.getElementById('session-workspace')?.dataset.outerPview), 'plugin');

  // 关闭插件面板恢复干净态进入内屏测试
  await page.evaluate(() => document.querySelector('#session-workspace [data-action="harmony-toggle-plugins"]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('session-plugin-pane')?.hidden));

  // =========================================================================
  // ② 7.7 英寸 √2:1 展开阔内屏（?shell=harmony @ 2584×1828 横阔与 1828×2584 竖阔）
  // =========================================================================
  for (const vp of [{ width: 2584, height: 1828, label: 'inner-2584x1828' }, { width: 1828, height: 2584, label: 'inner-1828x2584' }]) {
    await page.setViewportSize({ width: vp.width, height: vp.height });
    await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'inner');
    const innerLayout = await page.evaluate(() => {
      const isVisible = el => {
        if (!el || el.hidden) return false;
        const cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const nav = document.querySelector('.navigation');
      const navRect = nav?.getBoundingClientRect();
      const navItems = [...document.querySelectorAll('.navigation [data-view]')].filter(isVisible);
      const sidebar = document.getElementById('session-sidebar');
      const sidebarRect = sidebar?.getBoundingClientRect();
      const topbar = document.querySelector('#session-workspace .harmony-session-topbar');
      const topRect = topbar?.getBoundingClientRect();
      const topWrap = topbar ? getComputedStyle(topbar).flexWrap : '';
      const actionBtns = [...document.querySelectorAll('#session-workspace .harmony-session-topbar .harmony-ws-actions button')].filter(isVisible);
      const btnRects = actionBtns.map(b => b.getBoundingClientRect());
      const firstTop = btnRects[0]?.top ?? 0;
      const singleLineBtns = btnRects.length >= 5 && btnRects.every(r => Math.abs(r.top - firstTop) <= 4 && r.bottom <= (topRect?.bottom ?? 0) + 1 && r.right <= (topRect?.right ?? 0) + 1);
      const subpane = document.getElementById('harmony-session-subpane');
      const pluginPane = document.getElementById('session-plugin-pane');
      return {
        foldMode: document.documentElement.dataset.foldMode,
        navWidth: Math.round(navRect?.width || 0),
        navLeft: Math.round(navRect?.left ?? -1),
        visibleViews: navItems.map(b => b.dataset.view),
        sidebarWidth: Math.round(sidebarRect?.width || 0),
        topbarHeight: Math.round(topRect?.height || 0),
        topWrap,
        actionCount: actionBtns.length,
        hasProgressToggle: Boolean(document.querySelector('#session-workspace .harmony-session-topbar [data-harmony-progress-toggle]')),
        singleLineBtns,
        defaultSubpaneCollapsed: Boolean((!subpane || subpane.hidden) && (!pluginPane || pluginPane.hidden)),
      };
    });
    assert.equal(innerLayout.foldMode, 'inner', `${vp.label}: data-fold-mode 应为 inner`);
    assert.equal(innerLayout.navWidth, 54, `${vp.label}: 内屏左侧竖向图标轨定宽应为 54px`);
    assert.equal(innerLayout.navLeft, 0, `${vp.label}: 内屏竖向图标轨应贴左展示`);
    assert.equal(innerLayout.visibleViews.length, 7, `${vp.label}: 内屏竖轨应完整承载 7 大工作区`);
    for (const expected of ['overview', 'sessions', 'dag', 'runs', 'rules', 'cards', 'admin']) {
      assert.equal(innerLayout.visibleViews.includes(expected), true, `${vp.label}: 内屏竖轨缺少工作区 ${expected}`);
    }
    assert.equal(innerLayout.sidebarWidth, 212, `${vp.label}: 内屏会话列表左栏定宽应为 212px`);
    assert.equal(innerLayout.topbarHeight, 38, `${vp.label}: 内屏会话顶栏高度必须硬锁 38px`);
    assert.equal(innerLayout.topWrap, 'nowrap', `${vp.label}: 内屏会话顶栏 flex-wrap 必须为 nowrap`);
    assert.equal(innerLayout.hasProgressToggle, true, `${vp.label}: 会话顶栏必须提供波次环按钮 [data-harmony-progress-toggle]`);
    assert.equal(innerLayout.singleLineBtns, true, `${vp.label}: 会话顶栏右侧按钮必须单行紧凑并列绝不掉行`);
    assert.equal(innerLayout.defaultSubpaneCollapsed, true, `${vp.label}: 内屏会话右侧 276px 副栏默认必须收起`);
    await assertNoOverflow(vp.label);
  }

  // 内屏左栏 212px ↔ 28px 窄条收折恢复 + 波次环按钮展开/收起 276px『项目任务进度』
  await page.setViewportSize({ width: 2584, height: 1828 });
  const sidebarCollapseCheck = await page.evaluate(() => {
    document.getElementById('session-sidebar-toggle')?.click();
    const railWidth = Math.round(document.getElementById('session-sidebar-rail')?.getBoundingClientRect().width || 0);
    document.getElementById('session-sidebar-rail')?.click();
    const restoredWidth = Math.round(document.getElementById('session-sidebar')?.getBoundingClientRect().width || 0);
    return { railWidth, restoredWidth };
  });
  assert.equal(sidebarCollapseCheck.railWidth, 28, '内屏会话左栏收起后窄条定宽应为 28px');
  assert.equal(sidebarCollapseCheck.restoredWidth, 212, '点击窄条展开后会话左栏应恢复 212px');

  // 点击 [data-harmony-progress-toggle] 展开右侧 276px『项目任务进度』，核对标题、膨出环与四组动态，再点即收起
  await page.evaluate(() => document.querySelector('#session-workspace [data-harmony-progress-toggle]')?.click());
  await page.waitForFunction(() => {
    const sub = document.getElementById('harmony-session-subpane');
    return Boolean(sub && !sub.hidden);
  });
  const progressDrawerOpen = await page.evaluate(() => {
    const sub = document.getElementById('harmony-session-subpane');
    const rect = sub?.getBoundingClientRect();
    const title = sub?.querySelector('.harmony-subpane-title')?.textContent?.trim() || '';
    const hasRing = Boolean(sub?.querySelector('.overview-ring-svg .ring-seg'));
    const text = sub?.textContent || '';
    return {
      width: Math.round(rect?.width || 0),
      title,
      hasRing,
      hasFourGroups: ['正在运行', '等待重试', '今日完成', '待调度处理'].every(label => text.includes(label)),
    };
  });
  assert.equal(progressDrawerOpen.width, 276, '右侧副栏展开定宽应为 276px');
  assert.equal(progressDrawerOpen.title, '项目任务进度', '右侧进度面板标题必须严格为『项目任务进度』');
  assert.equal(progressDrawerOpen.hasRing, true, '『项目任务进度』副栏内应渲染实时 RING_BULGE 任务环');
  assert.equal(progressDrawerOpen.hasFourGroups, true, '『项目任务进度』副栏内应展示四组动态面板');

  await page.evaluate(() => document.querySelector('#session-workspace [data-harmony-progress-toggle]')?.click());
  await page.waitForFunction(() => Boolean(document.getElementById('harmony-session-subpane')?.hidden));

  // =========================================================================
  // ③ 双屏开合连续性（2584×1828 → 1264×1848 → 440×640 零销毁重建 DOM，保留草稿、滚动与卡片输入/选项）
  // =========================================================================
  const seededState = await page.evaluate(() => {
    const composer = document.querySelector('#session-workspace form[data-action="session-message"] textarea[name="message"]');
    const decisionInput = document.querySelector('#session-workspace form[data-action="decision-other"] textarea[name="answer"]');
    const chatLog = document.querySelector('#session-workspace .chat-log');
    if (!composer || !decisionInput || !chatLog) return { ok: false };
    window.__puraComposerRef = composer;
    window.__puraDecisionInputRef = decisionInput;
    composer.focus();
    composer.value = 'Pura X Max 双屏开合未发草稿 100% 保活';
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    decisionInput.value = '保留 600vp 折叠窗口阈值并默认收起副栏';
    decisionInput.dispatchEvent(new Event('input', { bubbles: true }));
    chatLog.scrollTop = 96;
    return { ok: true, initialScroll: chatLog.scrollTop };
  });
  assert.equal(seededState.ok, true, '应定位到会话输入框、问题卡输入框与聊天滚动容器');

  // 同时在待我处理页取消勾选源码跃迁卡第 2 项并给问题卡 #42 填入未发草稿，切回会话页跨后台轮询与折叠切换验证双处均不丢失
  await page.evaluate(() => document.querySelector('.navigation [data-view="cards"]')?.click());
  await page.waitForFunction(() => Boolean(document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]')));
  await page.evaluate(() => {
    const secondOpt = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]');
    if (secondOpt && secondOpt.checked) secondOpt.click();
    const cardInput = document.querySelector('#cards-list form[data-action="answer-text"][data-id="42"] textarea[name="answer"]');
    if (cardInput) {
      cardInput.value = '真机 UDID 登记后立即触发首次签名构建';
      cardInput.dispatchEvent(new Event('input', { bubbles: true }));
    }
  });
  await page.evaluate(() => document.querySelector('.navigation [data-view="sessions"]')?.click());

  await page.setViewportSize({ width: 1264, height: 1848 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer');
  // 跨越一次 2s 全站后台轮询周期，验证轮询 + 再次缩窄至 440×640 分屏窄窗均零销毁重建
  await page.waitForTimeout(2150);
  await page.setViewportSize({ width: 440, height: 640 });
  await page.waitForFunction(() => document.documentElement.getAttribute('data-fold-mode') === 'outer' && window.innerWidth === 440);

  const continuityAfterFold = await page.evaluate(() => {
    const composer = document.querySelector('#session-workspace form[data-action="session-message"] textarea[name="message"]');
    const decisionInput = document.querySelector('#session-workspace form[data-action="decision-other"] textarea[name="answer"]');
    const chatLog = document.querySelector('#session-workspace .chat-log');
    const cardInput = document.querySelector('#cards-list form[data-action="answer-text"][data-id="42"] textarea[name="answer"]');
    const opt1 = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-fold-cache"]');
    const opt2 = document.querySelector('#cards-list input[data-audit-finding-checkbox="leap-ring-gpu"]');
    return {
      sameComposerNode: composer === window.__puraComposerRef,
      sameDecisionNode: decisionInput === window.__puraDecisionInputRef,
      composerValue: composer?.value || '',
      decisionValue: decisionInput?.value || '',
      cardAnswerValue: cardInput?.value || '',
      opt1Checked: Boolean(opt1?.checked),
      opt2Checked: Boolean(opt2?.checked),
      scrollPreserved: (chatLog?.scrollTop || 0) > 0,
      selectedSessionStillActive: Boolean(document.querySelector('#session-workspace .session-card[data-session="sess-pura-design"]')),
    };
  });
  assert.equal(continuityAfterFold.sameComposerNode, true, '2584→1264→440 动态折叠切换与后台轮询不得销毁重建会话输入框 DOM 节点');
  assert.equal(continuityAfterFold.sameDecisionNode, true, '动态折叠切换与后台轮询不得销毁重建会话内决策卡 DOM 节点');
  assert.equal(continuityAfterFold.composerValue, 'Pura X Max 双屏开合未发草稿 100% 保活');
  assert.equal(continuityAfterFold.decisionValue, '保留 600vp 折叠窗口阈值并默认收起副栏');
  assert.equal(continuityAfterFold.cardAnswerValue, '真机 UDID 登记后立即触发首次签名构建');
  assert.equal(continuityAfterFold.opt1Checked, true, '卡片已勾选选项在跨折叠态后应保持勾选');
  assert.equal(continuityAfterFold.opt2Checked, false, '卡片已取消勾选选项在跨折叠态与轮询后不得被重置');
  assert.equal(continuityAfterFold.scrollPreserved, true, '动态折叠切换期间会话滚动位置应保留');
  assert.equal(continuityAfterFold.selectedSessionStillActive, true);

  // =========================================================================
  // ④ 无 ?shell=harmony 的默认桌面页面 100% 零回归（1440×900）
  // =========================================================================
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(url);
  await page.getByRole('heading', { name: '今天的自动化' }).waitFor();
  const baselineDesktop = await page.evaluate(() => {
    document.querySelector('.navigation .nav-item[data-view="sessions"]')?.click();
    const isVisible = el => Boolean(el && !el.hidden && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0);
    return {
      shell: document.documentElement.dataset.shell || '',
      foldMode: document.documentElement.dataset.foldMode || '',
      navTexts: [...document.querySelectorAll('.navigation .nav-item')].map(n => n.innerText.replace(/\s+\d+$/, '').replace(/\s+/g, ' ').trim()),
      dagNavHidden: document.querySelector('.navigation [data-view="dag"]')?.hidden !== false,
      visibleMicCount: [...document.querySelectorAll('#session-workspace button.voice-mic')].filter(isVisible).length,
    };
  });
  assert.equal(baselineDesktop.shell, '', '常规桌面页不得带 data-shell');
  assert.equal(baselineDesktop.foldMode, '', '常规桌面页不得带 data-fold-mode');
  assert.deepEqual(baselineDesktop.navTexts, ['总览', '调度规则', '会话管理', '执行轮次', '待我处理', '管理后台'], '常规桌面页必须保持 6 项基线导航零变化');
  assert.equal(baselineDesktop.dagNavHidden, true, '常规桌面页不得显示鸿蒙专属 DAG 顶级导航项');
  assert.ok(baselineDesktop.visibleMicCount >= 1, '常规桌面页会话输入栏必须原样保留可见 .voice-mic');
  await page.evaluate(() => {
    const input = document.querySelector('#session-workspace textarea[name="message"]');
    input.focus(); input.value = 'desktop Enter focus regression';
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('#session-workspace')?.textContent.includes('收到：desktop Enter focus regression'));
  assert.equal(await page.evaluate(async () => {
    await (await import('/app.mjs')).refreshSessions({ force: true });
    return document.activeElement === document.querySelector('#session-workspace textarea[name="message"]');
  }), true, 'desktop Enter send retains focus through polling');
  await page.keyboard.type('continued typing');
  assert.equal(await page.locator('#session-workspace textarea[name="message"]').inputValue(), 'continued typing', 'desktop users can continue typing without clicking again');
  assert.deepEqual(pageErrors, [], `浏览器运行期不得抛出未捕获异常：${pageErrors.join('; ')}`);
} finally {
  if (context) await context.close().catch(() => {});
  await close(server).catch(() => {});
  await close(hub.server).catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(profile, { recursive: true, force: true });
}
