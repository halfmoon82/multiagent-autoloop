// #1009：源码体检批准撞设计门禁（DESIGN_BASELINE_MISSING）服务端 designHandoff 与脱敏边界测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createConsoleServer } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createRunStore } from '../src/dag-run.mjs';
import { createOptChainSweeper } from '../src/opt-chain-sweep.mjs';
import { optKey } from '../src/opt-chain.mjs';
import { fakeHub, json, listen, close } from './helpers.mjs';

const PLATFORMS = [
  { id: 'agy-base', name: 'Antigravity', use: 'acp', acpCommand: ['/opt/agy', 'acp'], defaultModel: 'gemini-large', verdict: 'verified' },
  { id: 'claude-base', name: 'Claude', use: 'claude', defaultModel: 'claude-large', verdict: 'verified' },
  { id: 'codex-base', name: 'Codex', use: 'codex', defaultModel: 'gpt-large', verdict: 'verified' },
];

const WEB_HEADERS = {
  'content-type': 'application/json',
  'x-console-request': '1',
};

function initGitRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'README.md'), '# demo\n');
  const git = (...args) => execFileSync('git', args, {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('add', '.');
  git('commit', '-qm', 'init');
}

test('DESIGN_BASELINE_MISSING returns sanitized designHandoff on web & mobile, keeps gate strict, and omits handoff on other errors', async t => {
  const root = mkdtempSync(path.resolve('.source-audit-design-gate-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const repo = path.join(root, 'demo-ui-project');
  initGitRepo(repo);

  const rulesFile = path.join(root, 'rules.json');
  writeFileSync(rulesFile, JSON.stringify({
    sources: { local: { name: '本机' } },
    agents: { codex: { name: 'Codex', use: 'codex' } },
    rules: [{ name: 'demo-rule', cwd: repo, to: 'codex', when: { cron: '0 0 * * *' }, prompt: 'demo' }],
  }));

  const hub = await fakeHub((_req, res) => json(res, {
    seq: 1,
    totals: { running: 0, queued: 0, retrying: 0, unknown: 0, doneToday: 0 },
    spending: { today: { rounds: 0, tokens: 0, cost: 0, missingCost: 0 } },
    cards: [], agents: [], channels: [], lines: [], runs: [], timers: [], hasMore: false,
  }));
  t.after(() => close(hub.server));

  const events = [];
  const runs = new Map();
  const sweeper = createOptChainSweeper({
    root,
    readEnvironment: async () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
    snapshot: async () => 'clean-hash',
    postEvent: async event => { events.push(event); return { event: events.length }; },
    readEvent: async id => ({ runs: runs.get(id) || [] }),
    wake: async () => {},
  });

  const dagService = createDagService({ root, store: createRunStore({ directory: path.join(root, 'dag-runs') }), log() {} });
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const qr = deviceAuth.createBinding();
  const bound = deviceAuth.bindDevice({ token: qr.token, name: 'Test Phone', platform: 'android' });
  const mobileToken = bound.deviceToken;

  const sessions = {
    async list() { return []; },
    async listArchived() { return []; },
    async start(opts) { return { id: 'sess-created-1', ...opts }; },
    async restoreFromHub() {},
    dispose() {},
  };

  const server = createConsoleServer({
    hubUrl: hub.url,
    ownerKey: 'owner-secret-test',
    root,
    rulesFile,
    projectRoots: [root],
    dagService,
    deviceAuth,
    optChainSweeper: sweeper,
    optEnvironment: () => ({ platforms: PLATFORMS, settings: {}, detours: [] }),
  }, sessions);
  const baseUrl = await listen(server);
  t.after(() => close(server));

  // Start and finish a source-audit with 2 UI findings (containing credentials + personal path) + 1 non-UI finding.
  const startRes = await fetch(`${baseUrl}/api/source-audits`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ project: repo, directions: ['perf'], note: '检查界面与缓存' }),
  });
  assert.equal(startRes.status, 201);
  const started = await startRes.json();
  const chainId = started.audit.id;

  const summaries = [
    '发现 3 处可优化项',
    'OPT-VERDICT: CONVERGED\n全部存活',
    'OPT-AUDIT-STATUS: FINDINGS\n```opt-audit-findings\n' + JSON.stringify({
      rejectedCount: 0,
      findings: [
        {
          title: '拆分归档摘要渲染 /Users/alice/private/repo Bearer my_secret_token_999 sk-secret1234567890abcd',
          benefit: '首屏渲染降耗 60%',
          risk: '低',
          files: ['public/app.mjs', 'public/views.mjs', '/Users/alice/private/secret.env'],
        },
        {
          title: '移动端待办卡片按需更新 C:\\Users\\bob\\work\\app',
          benefit: '减少重绘',
          risk: '低',
          files: ['mobile/app/www/pages/core.mjs'],
        },
        {
          title: '后端规则缓存复用',
          benefit: '减少磁盘读',
          risk: '低',
          files: ['src/cache.mjs'],
        },
      ],
    }) + '\n```',
  ];
  for (const summary of summaries) {
    const ev = events.at(-1);
    const det = JSON.parse(ev.detail);
    writeFileSync(
      path.join(root, 'opt-chains', `${optKey(ev.id)}.result.json`),
      JSON.stringify({ eventId: ev.id, platform: det.platform, model: det.model, summary }),
    );
    runs.set(events.length, [{ run: events.length, state: 'done', summary: summary.split('\n')[0] }]);
    await sweeper.sweep();
  }

  // 1. Web approve hits DESIGN_BASELINE_MISSING (400) with sanitized designHandoff
  const webRes = await fetch(`${baseUrl}/api/source-audits/${encodeURIComponent(chainId)}/decision`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ action: 'approve' }),
  });
  const webBody = await webRes.json();
  assert.equal(webRes.status, 400, JSON.stringify(webBody));
  assert.equal(webBody.code, 'DESIGN_BASELINE_MISSING', JSON.stringify(webBody));
  assert.ok(webBody.designHandoff && typeof webBody.designHandoff === 'object', 'must attach designHandoff');
  assert.equal(webBody.designHandoff.project, repo);
  assert.equal(webBody.designHandoff.auditChainId, chainId);
  assert.deepEqual(webBody.designHandoff.files, ['public/app.mjs', 'public/views.mjs', 'mobile/app/www/pages/core.mjs']);
  assert.equal(webBody.designHandoff.items.length, 2, 'only UI findings should be in designHandoff.items');
  assert.equal(webBody.designHandoff.titles.length, 2);

  // Sanitization checks: no credentials, no personal paths in titles / files / prompt
  const sanitizedSurface = JSON.stringify({
    titles: webBody.designHandoff.titles,
    items: webBody.designHandoff.items,
    files: webBody.designHandoff.files,
    prompt: webBody.designHandoff.prompt,
  });
  assert.doesNotMatch(sanitizedSurface, /\/Users\/alice/);
  assert.doesNotMatch(sanitizedSurface, /C:\\\\Users\\\\bob|C:\/Users\/bob/i);
  assert.doesNotMatch(sanitizedSurface, /my_secret_token_999/);
  assert.doesNotMatch(sanitizedSurface, /sk-secret1234567890abcd/);
  assert.doesNotMatch(sanitizedSurface, /src\/cache\.mjs/);
  assert.match(webBody.designHandoff.prompt, new RegExp(chainId));
  assert.match(webBody.designHandoff.prompt, /public\/app\.mjs/);
  assert.match(webBody.designHandoff.prompt, /确认后回到体检卡片再次批准/);

  // Design gate must NOT be relaxed: no DAG run created and card stays pending
  assert.equal(dagService.list().length, 0);
  const audits = await (await fetch(`${baseUrl}/api/source-audits`)).json();
  assert.equal(audits.pendingCards.find(item => item.id === chainId)?.approvalState, 'pending');

  // 2. Mobile approve returns identical code + designHandoff
  const mobileRes = await fetch(`${baseUrl}/api/mobile/source-audits/${encodeURIComponent(chainId)}/decision`, {
    method: 'POST',
    headers: { ...WEB_HEADERS, 'x-device-token': mobileToken },
    body: JSON.stringify({ action: 'approve' }),
  });
  const mobileBody = await mobileRes.json();
  assert.equal(mobileRes.status, 400);
  assert.equal(mobileBody.code, 'DESIGN_BASELINE_MISSING');
  assert.deepEqual(mobileBody.designHandoff, webBody.designHandoff);

  // 3. Other errors (e.g. non-existent chain) must NOT include DESIGN_BASELINE_MISSING or designHandoff
  const otherRes = await fetch(`${baseUrl}/api/source-audits/opt-missing-chain/decision`, {
    method: 'POST',
    headers: WEB_HEADERS,
    body: JSON.stringify({ action: 'approve' }),
  });
  const otherBody = await otherRes.json();
  assert.equal(otherRes.status, 400);
  assert.notEqual(otherBody.code, 'DESIGN_BASELINE_MISSING');
  assert.equal(otherBody.designHandoff, undefined);
});
