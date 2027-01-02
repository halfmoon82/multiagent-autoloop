import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConsoleServer, createPrFactsReconciler } from '../src/server.mjs';
import { createDeviceStore } from '../src/device-auth.mjs';
import { createRunStore, ALLOWED_ACTIONS, ROOT_NODE } from '../src/dag-run.mjs';
import { createDagService } from '../src/dag-service.mjs';
import { createDeviceView } from '../desktop/src/device-view.mjs';
import { createAuthorizeClient } from '../mobile/src/features/design-authorize/browser.mjs';
import { compileArkTsSource } from '../scripts/build-harmony.mjs';
import { close, fakeHub, json, listen } from './helpers.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

function makeWorktreeTemp(t, prefix) {
  const base = path.join(REPO_ROOT, '.tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, `${prefix}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function initProjectWithPlan(baseDir, planId = '2026-12-30-remote-demo') {
  const bareDir = path.join(baseDir, 'remote-demo.git');
  const repoDir = path.join(baseDir, 'remote-demo');
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '--bare', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['init', '-b', 'main', repoDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  mkdirSync(path.join(repoDir, 'docs', 'dag-plans'), { recursive: true });
  mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  writeFileSync(path.join(repoDir, 'src', 'index.mjs'), 'export const demo = true;\n');
  writeFileSync(path.join(repoDir, 'docs', `${planId}-prd.md`), '# Demo PRD\n\n状态：已确认\n');
  writeFileSync(path.join(repoDir, 'docs', `${planId}-spec.md`), '# Demo Spec\n\n状态：已确认\n');
  writeFileSync(path.join(repoDir, 'docs', `${planId}-issues.md`), '# Demo Issues\n\n状态：已确认\n');
  const plan = {
    plan_id: planId,
    status: 'confirmed',
    source: {
      prd: `docs/${planId}-prd.md`,
      spec: `docs/${planId}-spec.md`,
      issues: `docs/${planId}-issues.md`,
    },
    decisions: [{ id: 'D1', summary: '允许受控远端创建与取消' }],
    nodes: [{
      id: 'demo-node',
      title: '演示节点',
      depends_on: [],
      contract: {
        input: '已确认计划',
        output: '远端创建与取消校验',
        error_behavior: '保留鉴权、审计与高风险写边界',
        acceptance_example: 'node --test test/mobile-dag-actions.test.mjs',
        files: ['src/index.mjs'],
      },
    }],
  };
  writeFileSync(path.join(repoDir, 'docs', 'dag-plans', `${planId}.json`), JSON.stringify(plan, null, 2));
  execFileSync('git', ['-C', repoDir, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'commit', '-m', 'init remote demo plan'], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'remote', 'add', 'origin', bareDir], { stdio: 'ignore' });
  execFileSync('git', ['-C', repoDir, 'push', '-u', 'origin', 'main'], { stdio: 'ignore' });
  return { bareDir: realpathSync(bareDir), repoDir: realpathSync(repoDir), planId };
}

async function importHarmonyScheme(tempDir) {
  const etsDir = path.join(REPO_ROOT, 'harmony/entry/src/main/ets');
  const outDir = path.join(tempDir, 'harmony-compiled');
  mkdirSync(outDir, { recursive: true });
  const modules = ['ConsoleTabPool.ets', 'HarmonyTunnelClient.ets', 'NativeCapabilities.ets', 'NomotoSchemeHandler.ets'];
  const shim = 'export const webview = {}; export const cryptoFramework = {}; export const util = {}; export const http = {}; export const userAuth = {}; export const vibrator = {}; export const systemShare = {}; export const uniformTypeDescriptor = {}; export const fileUri = {}; export const common = {}; export const preferences = {};\n';
  for (const name of modules) {
    const raw = readFileSync(path.join(etsDir, name), 'utf8');
    let js = compileArkTsSource(raw, name);
    js = js
      .replace(/from\s+['"]@kit\.[^'"]+['"]/g, "from './kit-shim.mjs'")
      .replace(/from\s+['"]\.\/([A-Za-z0-9_-]+)['"]/g, "from './$1.mjs'");
    writeFileSync(path.join(outDir, name.replace(/\.ets$/, '.mjs')), js);
  }
  writeFileSync(path.join(outDir, 'kit-shim.mjs'), shim);
  return import(`file://${path.join(outDir, 'NomotoSchemeHandler.mjs')}?t=${Date.now()}`);
}

async function setupFixture(t, { sessionCount = 1 } = {}) {
  const base = makeWorktreeTemp(t, 'mobile-dag-actions');
  const root = path.join(base, 'runtime');
  const projectsRoot = path.join(base, 'projects');
  mkdirSync(root, { recursive: true });
  mkdirSync(projectsRoot, { recursive: true });
  const { bareDir, repoDir, planId } = initProjectWithPlan(projectsRoot);
  writeFileSync(path.join(root, 'rules.json'), JSON.stringify({ rules: [], agents: {} }));
  const deviceAuth = createDeviceStore({ file: path.join(root, 'device-auth.json') });
  const bind = (name, platform) => {
    const qr = deviceAuth.createBinding();
    const paired = deviceAuth.bindDevice({ token: qr.token, name, platform });
    return { deviceId: paired.device.id, token: paired.deviceToken };
  };
  const macDevice = bind('Mac Client', 'macOS');
  const harmonyDevice = bind('Harmony Client', 'HarmonyOS');
  const androidDevice = bind('Android Client', 'Android');

  const dagStore = createRunStore({ directory: path.join(root, 'dag-runs') });
  const dagService = createDagService({
    root,
    store: dagStore,
    ensureMirror: () => ({ remoteUrl: bareDir, baseRef: 'origin/main', baseCommit: execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() }),
  });

  const hub = await fakeHub((_req, res) => json(res, { seq: 1, runs: [], cards: [], lines: [], spending: {} }));
  const config = {
    hubUrl: hub.url,
    ownerKey: 'remote-dag-test',
    host: '127.0.0.1',
    root,
    rulesFile: path.join(root, 'rules.json'),
    projectRoots: [projectsRoot],
    deviceAuth,
    dagService,
    hubSnapshot: false,
    sessionPlugins: false,
    schedulingSessions: { list: () => Array.from({ length: sessionCount }, (_, i) => ({ id: i ? `remote-scheduler-${i}` : 'remote-scheduler', kind: 'scheduling', project: repoDir, status: 'idle' })), dispose() {} },
  };
  const server = createConsoleServer(config, config.schedulingSessions);
  const url = await listen(server);
  t.after(async () => {
    await close(server);
    await close(hub.server);
  });

  const readAudit = () => JSON.parse(readFileSync(path.join(root, 'device-auth.json'), 'utf8')).audit || [];
  return { base, root, repoDir, planId, url, server, config, deviceAuth, dagStore, dagService, macDevice, harmonyDevice, androidDevice, readAudit };
}

for (const sessionCount of [0, 2]) test(`remote DAG creation with ${sessionCount} schedulers preserves device provenance without guessing an owner`, async t => {
  const ctx = await setupFixture(t, { sessionCount });
  const view = createDeviceView({
    consoleId: 'mac-c1', canAccess: () => true,
    bindingStore: { getConsole: () => ({ id: 'mac-c1', origin: ctx.url }), getDeviceToken: () => ctx.macDevice.token },
    fetchImpl: fetch,
  });
  const query = `project=${encodeURIComponent(ctx.repoDir)}&planId=${encodeURIComponent(ctx.planId)}`;
  const plan = await (await view(new Request(`nomoto://console/api/dag-plan?${query}`))).json();
  const response = await view(new Request('nomoto://console/api/dag-runs', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: ctx.repoDir, planId: ctx.planId, planDigest: plan.planDigest,
      confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
      authorizationBasis: { sessionId: 'forged-owner', sessionKind: 'scheduling' } }),
  }));
  assert.equal(response.status, 201);
  const created = await response.json();
  assert.deepEqual(ctx.dagStore.getRun(created.runId).publish.authorizationBasis, {
    mode: 'mobile-api', project: ctx.repoDir, sourceDeviceId: ctx.macDevice.deviceId,
  });
});

test('Mac 真实客户端调用链（createDeviceView -> 控制台服务端）：创建、取消、幂等、高风险拒绝、认证失效与网络超时', async t => {
  const ctx = await setupFixture(t);
  let unlocked = true;
  let activeToken = ctx.macDevice.token;
  const view = createDeviceView({
    consoleId: 'mac-c1',
    canAccess: () => unlocked,
    bindingStore: {
      getConsole: () => ({ id: 'mac-c1', origin: ctx.url }),
      getDeviceToken: () => activeToken,
    },
    fetchImpl: fetch,
  });

  // 1. 计划预读与预检
  const q = `project=${encodeURIComponent(ctx.repoDir)}&planId=${encodeURIComponent(ctx.planId)}`;
  const planRes = await view(new Request(`nomoto://console/api/dag-plan?${q}`));
  assert.equal(planRes.status, 200);
  const plan = await planRes.json();
  assert.equal(plan.planId, ctx.planId);
  assert.ok(plan.planDigest);

  const preRes = await view(new Request(`nomoto://console/api/dag-preflight?${q}`));
  assert.equal(preRes.status, 200);

  // 2. 未勾选 confirm 或摘要不符被服务端拒绝
  const unconfirmed = await view(new Request('nomoto://console/api/dag-runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: ctx.repoDir, planId: ctx.planId, planDigest: plan.planDigest, confirm: false, confirmedActionIds: [...ALLOWED_ACTIONS] }),
  }));
  assert.equal(unconfirmed.status, 400);

  const badDigest = await view(new Request('nomoto://console/api/dag-runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ project: ctx.repoDir, planId: ctx.planId, planDigest: '0'.repeat(64), confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] }),
  }));
  assert.equal(badDigest.status, 400);
  assert.match((await badDigest.json()).error, /planDigest|摘要/);

  // 3. 合法创建 DAG -> 201 + sourceDeviceId + dag.create 审计
  const createRes = await view(new Request('nomoto://console/api/dag-runs', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      project: ctx.repoDir,
      planId: ctx.planId,
      planDigest: plan.planDigest,
      confirm: true,
      confirmedActionIds: [...ALLOWED_ACTIONS],
      authorizationBasis: { mode: 'forged', sessionKind: 'scheduling', sessionId: 'forged-owner', sourceDeviceId: 'forged-device' },
    }),
  }));
  assert.equal(createRes.status, 201);
  const created = await createRes.json();
  assert.ok(created.runId);
  assert.equal(created.sourceDeviceId, ctx.macDevice.deviceId);
  assert.deepEqual(ctx.dagStore.getRun(created.runId).publish.authorizationBasis, {
    mode: 'mobile-api', project: ctx.repoDir, sourceDeviceId: ctx.macDevice.deviceId,
    sessionKind: 'scheduling', sessionId: 'remote-scheduler',
  });
  assert.ok(ctx.readAudit().some(e => e.action === 'dag.create' && e.result === 'ok' && e.sourceDeviceId === ctx.macDevice.deviceId));

  // 4. 取消 DAG -> 200 + publish.cancelRequested + 幂等重复取消
  const cancelRes = await view(new Request(`nomoto://console/api/dag-runs/${created.runId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }));
  assert.equal(cancelRes.status, 200);
  const cancelled = await cancelRes.json();
  assert.equal(cancelled.runId, created.runId);
  assert.equal(cancelled.publish?.cancelRequested, true);
  assert.equal(cancelled.sourceDeviceId, ctx.macDevice.deviceId);
  assert.equal(ctx.dagStore.getRun(created.runId).publish?.cancelRequested, true);
  assert.ok(ctx.readAudit().some(e => e.action === 'dag.cancel' && e.result === 'ok' && e.runId === created.runId && e.sourceDeviceId === ctx.macDevice.deviceId));

  const repeatCancel = await view(new Request(`nomoto://console/api/dag-runs/${created.runId}/cancel`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  }));
  assert.equal(repeatCancel.status, 200);
  assert.equal((await repeatCancel.json()).publish?.cancelRequested, true);

  // 5. 高风险与不可用操作明确 403 REMOTE_OPERATION_UNAVAILABLE，绝不放开代理
  for (const [method, pathname] of [
    ['POST', `/api/dag-runs/${created.runId}/slots/1/slot-release`],
    ['POST', `/api/dag-runs/${created.runId}/revive`],
    ['POST', `/api/dag-runs/${created.runId}/reconcile-delivery`],
    ['GET', '/api/devices'],
  ]) {
    const blocked = await view(new Request(`nomoto://console${pathname}`, {
      method,
      ...(method === 'POST' ? { headers: { 'content-type': 'application/json' }, body: '{}' } : {}),
    }));
    assert.equal(blocked.status, 403);
    const body = await blocked.json();
    assert.equal(body.code, 'REMOTE_OPERATION_UNAVAILABLE');
    assert.match(body.error, /控制台浏览器/);
  }

  // 6. 锁定与吊销认证拒绝，不影响未取消的运行
  const secondRun = ctx.dagStore.createRun({
    project: path.join(ctx.base, 'second-project'), planId: ctx.planId, planDigest: plan.planDigest,
    nodeId: ROOT_NODE, role: 'dev', confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS],
    nodes: [{ id: 'n1', depends_on: [], contract: { input: 'i', output: 'o', error_behavior: 'e', acceptance_example: 'a', files: ['src/index.mjs'] } }],
  });
  unlocked = false;
  assert.equal((await view(new Request(`nomoto://console/api/dag-runs/${secondRun.runId}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }))).status, 403);
  unlocked = true;
  ctx.deviceAuth.revokeDevice(ctx.macDevice.deviceId, { type: 'device', deviceId: ctx.macDevice.deviceId, token: ctx.macDevice.token });
  const revokedRes = await view(new Request(`nomoto://console/api/dag-runs/${secondRun.runId}/cancel`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(revokedRes.status, 401);
  assert.equal(ctx.dagStore.getRun(secondRun.runId).publish?.cancelRequested, undefined);
  assert.ok(ctx.readAudit().some(e => e.action === 'dag.cancel.denied' && e.result === 'denied'));

  // 7. 网络故障与超时返回 502 且不误报成功
  const offlineView = createDeviceView({
    consoleId: 'mac-c1',
    canAccess: () => true,
    bindingStore: { getConsole: () => ({ id: 'mac-c1', origin: 'http://127.0.0.1:1' }), getDeviceToken: () => activeToken },
    fetchImpl: async () => { throw new TypeError('connect ECONNREFUSED'); },
  });
  const offlineRes = await offlineView(new Request(`nomoto://console/api/dag-runs/${secondRun.runId}/cancel`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
  }));
  assert.equal(offlineRes.status, 502);
  assert.equal(ctx.dagStore.getRun(secondRun.runId).publish?.cancelRequested, undefined);
});

test('Harmony 真实客户端调用链（NomotoSchemeHandler -> 控制台服务端）：创建、操作级认证取消、高风险拒绝与网络失败', async t => {
  const ctx = await setupFixture(t);
  const scheme = await importHarmonyScheme(ctx.base);
  let allowBiometric = false;
  let simulateOffline = false;
  const haptics = [];

  const handler = scheme.createNomotoSchemeHandler({
    consoleId: 'hm-c1',
    getFoldMode: () => 'outer',
    canAccess: () => true,
    getDeviceToken: () => ctx.harmonyDevice.token,
    readStaticAsset: () => null,
    verifyOperationAuth: async () => (allowBiometric
      ? { ok: true, method: 'FINGERPRINT' }
      : { ok: false, method: 'FINGERPRINT', error: 'USER_AUTH_CANCELLED' }),
    triggerHaptic: async pattern => { haptics.push(pattern); return { ok: true, pattern, pulses: pattern === 'error' ? 2 : 1 }; },
    forwardApi: async (targetPath, init) => {
      if (simulateOffline) throw new Error('network unreachable');
      const res = await fetch(new URL(targetPath, ctx.url), {
        method: init.method,
        headers: init.headers,
        ...(init.body != null ? { body: init.body } : {}),
      });
      return {
        status: res.status,
        headers: Object.fromEntries(res.headers.entries()),
        body: await res.text(),
      };
    },
  });

  // 1. 读计划 + 创建 DAG
  const q = `project=${encodeURIComponent(ctx.repoDir)}&planId=${encodeURIComponent(ctx.planId)}`;
  const planRes = await handler({ url: `nomoto://console/api/dag-plan?${q}`, method: 'GET' });
  assert.equal(planRes.status, 200);
  const plan = JSON.parse(planRes.body);

  const createRes = await handler({
    url: 'nomoto://console/api/dag-runs',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      project: ctx.repoDir,
      planId: ctx.planId,
      planDigest: plan.planDigest,
      confirm: true,
      confirmedActionIds: [...ALLOWED_ACTIONS],
    }),
  });
  assert.equal(createRes.status, 201);
  const created = JSON.parse(createRes.body);
  assert.equal(created.sourceDeviceId, ctx.harmonyDevice.deviceId);

  // 2. 生物认证拒绝 -> 403 且运行未被取消
  const deniedCancel = await handler({
    url: `nomoto://console/api/dag-runs/${created.runId}/cancel`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(deniedCancel.status, 403);
  assert.equal(JSON.parse(deniedCancel.body).code, 'OPERATION_AUTH_FAILED');
  assert.equal(ctx.dagStore.getRun(created.runId).publish?.cancelRequested, undefined);

  // 3. 生物认证通过 -> 200 且服务端状态更新 + dag.cancel 审计
  allowBiometric = true;
  const okCancel = await handler({
    url: `nomoto://console/api/dag-runs/${created.runId}/cancel`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(okCancel.status, 200);
  assert.equal(JSON.parse(okCancel.body).publish?.cancelRequested, true);
  assert.equal(ctx.dagStore.getRun(created.runId).publish?.cancelRequested, true);
  assert.ok(ctx.readAudit().some(e => e.action === 'dag.cancel' && e.result === 'ok' && e.sourceDeviceId === ctx.harmonyDevice.deviceId));

  // 4. 高风险写硬拦截
  const blockedSlot = await handler({
    url: `nomoto://console/api/dag-runs/${created.runId}/slots/1/slot-release`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(blockedSlot.status, 403);
  assert.equal(JSON.parse(blockedSlot.body).code, 'REMOTE_OPERATION_UNAVAILABLE');

  // 5. 网络中断返回 502 + 错误触觉反馈
  simulateOffline = true;
  const netFail = await handler({
    url: `nomoto://console/api/dag-runs/${created.runId}/cancel`,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(netFail.status, 502);
  assert.ok(haptics.includes('error'));
});

test('Android / 移动端调用链（createAuthorizeClient + /api/mobile/* -> 控制台服务端）：创建、取消、认证拒绝、高风险 404 与网络失败', async t => {
  const ctx = await setupFixture(t);
  let token = ctx.androidDevice.token;
  const authorize = createAuthorizeClient({
    origin: ctx.url,
    tokenStore: { get: async () => token },
  }, { fetchImpl: fetch });

  // 1. 计划读取与授权创建
  const loaded = await authorize.loadPlan(ctx.repoDir, ctx.planId);
  assert.equal(loaded.plan.planId, ctx.planId);
  assert.ok(loaded.preflight);
  const created = await authorize.createRun({
    project: ctx.repoDir,
    planId: ctx.planId,
    planDigest: loaded.plan.planDigest,
    confirm: true,
    confirmedActionIds: [...ALLOWED_ACTIONS],
  });
  assert.ok(created.runId);
  assert.equal(created.sourceDeviceId, ctx.androidDevice.deviceId);
  assert.ok(ctx.readAudit().some(e => e.action === 'dag.create' && e.result === 'ok' && e.sourceDeviceId === ctx.androidDevice.deviceId));

  // 2. 移动端直接调用受控取消路由 + 高风险写维持 404
  const cancelRes = await fetch(`${ctx.url}/api/mobile/dag-runs/${created.runId}/cancel`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-console-request': '1',
      'x-device-token': token,
      origin: ctx.url,
    },
    body: '{}',
  });
  assert.equal(cancelRes.status, 200);
  assert.equal((await cancelRes.json()).publish?.cancelRequested, true);

  for (const blockedPath of [
    `/api/mobile/dag-runs/${created.runId}/slots/1/slot-release`,
    `/api/mobile/dag-runs/${created.runId}/slot-release`,
    `/api/mobile/dag-runs/${created.runId}/revive`,
    `/api/mobile/dag-runs/${created.runId}/reconcile-delivery`,
  ]) {
    const res = await fetch(`${ctx.url}${blockedPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-console-request': '1',
        'x-device-token': token,
        origin: ctx.url,
      },
      body: '{}',
    });
    assert.equal(res.status, 404, blockedPath);
  }

  // 3. 认证失效与网络失败
  token = '';
  await assert.rejects(() => authorize.loadPlan(ctx.repoDir, ctx.planId), /尚未绑定设备/);
  const offlineAuthorize = createAuthorizeClient({
    origin: ctx.url,
    tokenStore: { get: async () => ctx.androidDevice.token },
  }, { fetchImpl: async () => { throw new TypeError('network down'); } });
  await assert.rejects(() => offlineAuthorize.loadPlan(ctx.repoDir, ctx.planId), /无法连接控制台/);
});

test('server.mjs（create/cancel/revive）与 mobile-write.mjs（create/cancel）触发控制器即时唤醒，/mission/reconcile 与 createPrFactsReconciler 仅转发已核验 MERGED 到 notifyPrMerged', async t => {
  const ctx = await setupFixture(t);
  const wakeCalls = [];
  const mergedCalls = [];
  const fakeControllers = {
    wake(signal) { wakeCalls.push(signal); },
    notifyPrMerged(signal) { mergedCalls.push(signal); return { matched: [], woken: false }; },
  };
  ctx.server.setDagControllers(fakeControllers);
  assert.equal(ctx.config._dagControllers, fakeControllers, 'setDagControllers 必须同步原始 config 引用以供 dag-stall 延迟读取');

  const webHeaders = { 'content-type': 'application/json', 'x-console-request': '1', origin: ctx.url };
  const planRes = await fetch(`${ctx.url}/api/dag-plan?project=${encodeURIComponent(ctx.repoDir)}&planId=${encodeURIComponent(ctx.planId)}`);
  const plan = await planRes.json();

  // 1) Web create → wake(create)
  const webCreate = await fetch(`${ctx.url}/api/dag-runs`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ project: ctx.repoDir, planId: ctx.planId, planDigest: plan.planDigest, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] }),
  });
  assert.equal(webCreate.status, 201);
  const webRun = await webCreate.json();
  assert.deepEqual(wakeCalls.at(-1), { reason: 'create', rootRunId: webRun.runId });

  // 2) Web revive → wake(revive)
  ctx.dagStore.updateRun(webRun.runId, { publish: { nodes: { 'demo-node': { state: 'blocked', blockedRole: 'dev', slot: null, todo: null } } } });
  const webRevive = await fetch(`${ctx.url}/api/dag-runs/${webRun.runId}/revive`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({ nodeId: 'demo-node', reason: 'blocked-resolved', evidence: 'test' }),
  });
  assert.equal(webRevive.status, 200);
  assert.deepEqual(wakeCalls.at(-1), { reason: 'revive', rootRunId: webRun.runId, nodeId: 'demo-node' });

  // 3) Web cancel → wake(cancel)
  const webCancel = await fetch(`${ctx.url}/api/dag-runs/${webRun.runId}/cancel`, {
    method: 'POST', headers: webHeaders, body: '{}',
  });
  assert.equal(webCancel.status, 200);
  assert.deepEqual(wakeCalls.at(-1), { reason: 'cancel', rootRunId: webRun.runId });
  ctx.dagStore.finishRoot(webRun.runId, 'cancelled');

  // 4) Mobile create & cancel → wake(mobile-create / mobile-cancel)
  const mobileHeaders = { ...webHeaders, 'x-device-token': ctx.androidDevice.token };
  const mobCreate = await fetch(`${ctx.url}/api/mobile/dag-runs`, {
    method: 'POST', headers: mobileHeaders,
    body: JSON.stringify({ project: ctx.repoDir, planId: ctx.planId, planDigest: plan.planDigest, confirm: true, confirmedActionIds: [...ALLOWED_ACTIONS] }),
  });
  assert.equal(mobCreate.status, 201);
  const mobRun = await mobCreate.json();
  assert.deepEqual(wakeCalls.at(-1), { reason: 'mobile-create', rootRunId: mobRun.runId });

  const mobCancel = await fetch(`${ctx.url}/api/mobile/dag-runs/${mobRun.runId}/cancel`, {
    method: 'POST', headers: mobileHeaders, body: '{}',
  });
  assert.equal(mobCancel.status, 200);
  assert.deepEqual(wakeCalls.at(-1), { reason: 'mobile-cancel', rootRunId: mobRun.runId });

  // 5) /mission/reconcile 仅将已核验 MERGED 事实转发给 notifyPrMerged（忽略 CLOSED 与未核验事实）
  ctx.config.schedulingSessions.reconcileMissionPrFacts = (id, facts) => ({ targetSessionId: id, reconciled: facts.length });
  const recRes = await fetch(`${ctx.url}/api/scheduling-sessions/remote-scheduler/mission/reconcile`, {
    method: 'POST', headers: webHeaders,
    body: JSON.stringify({
      project: ctx.repoDir,
      facts: [
        { number: 55, repo: 'owner/repo', state: 'CLOSED', verified: true },
        { number: 56, repo: 'owner/repo', state: 'MERGED', verified: false },
        { number: 57, repo: 'owner/repo', state: 'MERGED', verified: true },
      ],
    }),
  });
  assert.equal(recRes.status, 200);
  assert.deepEqual(mergedCalls, [{ repo: 'owner/repo', prNumber: 57, state: 'MERGED', verified: true }]);

  // 6) createPrFactsReconciler onMergedPr 回调仅在已核验 MERGED 时触发
  const directMerged = [];
  const reconciler = createPrFactsReconciler(() => null, { onMergedPr: fact => directMerged.push(fact) });
  reconciler({ number: 60, repo: 'owner/repo', state: 'CLOSED', verified: true });
  reconciler({ number: 61, repo: 'owner/repo', state: 'MERGED', verified: false });
  reconciler({ number: 62, repo: 'owner/repo', state: 'MERGED', verified: true });
  assert.equal(directMerged.length, 1);
  assert.equal(directMerged[0].number, 62);
});
